// packages/db/src/repositories/deployments.test.ts
// Database integration tests for `transitionDeploymentStatus` and `ingestPullRequestWebhook`:
//  1. Stale generation is forced to SUPERSEDED
//  2. Terminal state early-exit returns { transitioned: false } without throwing
//  3. Prior LIVE deployment is atomically superseded when a newer generation reaches LIVE
//  4. Concurrent webhook ingestion + worker transition do not deadlock (lock hierarchy: pr -> d)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomInt, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { db, closeDb } from '../client.js';
import {
  expireDueDeployments,
  fenceStuckDeployments,
  getActiveDeploymentIds,
  getDeploymentByIdWithEvents,
  getDeploymentWithRepo,
  getPullRequestStickyCommentState,
  listRecentDeployments,
  setPullRequestStickyCommentId,
  transitionDeploymentStatus,
  upsertTestRun,
} from './deployments.js';
import {
  deleteRepositoriesByInstallationId,
  deleteRepositoryByGithubId,
  ingestPullRequestWebhook,
  supersedeForkPullRequestDeployments,
  upsertRepository,
} from './webhook.js';

const SHA_1 = 'a'.repeat(40);
const SHA_2 = 'b'.repeat(40);
const SHA_3 = 'c'.repeat(40);

/**
 * Returns false only when Postgres is genuinely unreachable (connection refused / timeout / DNS).
 * Any other failure — notably `28P01` invalid password or `28000` auth errors — is rethrown so a
 * stale local credential fails the run loudly instead of silently skipping DB coverage.
 */
async function isPostgresReachable(): Promise<boolean> {
  try {
    await db.execute(sql`SELECT 1`);
    return true;
  } catch (err) {
    const e = err as { code?: string; errno?: string; cause?: { code?: string } };
    const code = e.code ?? e.cause?.code ?? e.errno;
    const unreachable = new Set(['ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EHOSTUNREACH', 'CONNECT_TIMEOUT']);
    if (code && unreachable.has(code)) return false;
    // postgres-js wraps connection failures in an AggregateError for dual-stack localhost
    if (err instanceof AggregateError && err.errors.every((x) => unreachable.has((x as { code?: string }).code ?? ''))) {
      return false;
    }
    throw err;
  }
}

test('transitionDeploymentStatus: stale generation, terminal early-exit, LIVE replacement, and lock order', async (t) => {
  if (!(await isPostgresReachable())) {
    if (process.env['CI']) {
      assert.fail('PostgreSQL is unreachable in CI — refusing to skip DB integration tests');
    }
    t.skip('PostgreSQL is not reachable in this environment');
    return;
  }

  const testGithubRepoId = randomInt(800_000, 899_999);
  const TEST_PR_NUMBER = randomInt(10_000, 99_999);
  const deliveries: string[] = [];

  try {
    const repo = await upsertRepository(db, {
      githubRepoId: testGithubRepoId,
      owner: 'Sandesh282',
      name: 'reapd-db-test',
      installationId: 77701,
    });

    // ── 1. Ingest Gen 1 and walk it to LIVE ─────────────────────────────────
    const d1 = randomUUID();
    deliveries.push(d1);
    const gen1 = await ingestPullRequestWebhook(db, {
      deliveryId: d1,
      eventType: 'pull_request',
      action: 'opened',
      prNumber: TEST_PR_NUMBER,
      prTitle: 'DB test PR',
      commitSha: SHA_1,
      branchName: 'test/db',
      authorLogin: 'Sandesh282',
      repoId: repo.id,
      installationId: 77701,
      ttlSeconds: 3600,
    });
    assert.equal(gen1.duplicate, false);
    const gen1Id = gen1.newDeploymentId!;

    await transitionDeploymentStatus(db, { deploymentId: gen1Id, toStatus: 'BUILDING' });
    await transitionDeploymentStatus(db, { deploymentId: gen1Id, toStatus: 'STARTING' });
    await transitionDeploymentStatus(db, { deploymentId: gen1Id, toStatus: 'TESTING' });
    const live1 = await transitionDeploymentStatus(db, { deploymentId: gen1Id, toStatus: 'LIVE' });
    assert.equal(live1.transitioned, true);
    assert.equal(live1.finalStatus, 'LIVE');

    // ── 2. Ingest Gen 2, start BUILDING, then ingest Gen 3 concurrently ─────
    const d2 = randomUUID();
    deliveries.push(d2);
    const gen2 = await ingestPullRequestWebhook(db, {
      deliveryId: d2,
      eventType: 'pull_request',
      action: 'synchronize',
      prNumber: TEST_PR_NUMBER,
      prTitle: 'DB test PR',
      commitSha: SHA_2,
      branchName: 'test/db',
      authorLogin: 'Sandesh282',
      repoId: repo.id,
      installationId: 77701,
      ttlSeconds: 3600,
    });
    const gen2Id = gen2.newDeploymentId!;

    await transitionDeploymentStatus(db, { deploymentId: gen2Id, toStatus: 'BUILDING' });

    // Run Gen 3 webhook ingestion concurrently with Gen 2 transitioning to STARTING
    // to verify lock ordering (pull_requests -> deployments) never deadlocks.
    const d3 = randomUUID();
    deliveries.push(d3);
    const [gen3, gen2Trans] = await Promise.all([
      ingestPullRequestWebhook(db, {
        deliveryId: d3,
        eventType: 'pull_request',
        action: 'synchronize',
        prNumber: TEST_PR_NUMBER,
        prTitle: 'DB test PR',
        commitSha: SHA_3,
        branchName: 'test/db',
        authorLogin: 'Sandesh282',
        repoId: repo.id,
        installationId: 77701,
        ttlSeconds: 3600,
      }),
      transitionDeploymentStatus(db, { deploymentId: gen2Id, toStatus: 'STARTING' }),
    ]);

    const gen3Id = gen3.newDeploymentId!;

    // Whether Gen 2's STARTING ran before or after Gen 3's ingest, calling a
    // subsequent transition on Gen 2 now that Gen 3 is committed must either
    // force SUPERSEDED (if Gen 2 was still STARTING) or return early (if already SUPERSEDED).
    const gen2After = await transitionDeploymentStatus(db, {
      deploymentId: gen2Id,
      toStatus: 'TESTING',
    });
    assert.equal(gen2After.transitioned, false);
    assert.equal(gen2After.finalStatus, 'SUPERSEDED');
    void gen2Trans;

    // ── 3. Terminal early-exit: calling transition again on SUPERSEDED is a no-op
    const gen2Noop = await transitionDeploymentStatus(db, {
      deploymentId: gen2Id,
      toStatus: 'SUPERSEDED',
    });
    assert.equal(gen2Noop.transitioned, false);
    assert.equal(gen2Noop.finalStatus, 'SUPERSEDED');

    // ── 4. Walk Gen 3 to LIVE and assert Gen 1 (previously LIVE) is now SUPERSEDED
    await transitionDeploymentStatus(db, { deploymentId: gen3Id, toStatus: 'BUILDING' });
    await transitionDeploymentStatus(db, { deploymentId: gen3Id, toStatus: 'STARTING' });
    await transitionDeploymentStatus(db, { deploymentId: gen3Id, toStatus: 'TESTING' });
    const live3 = await transitionDeploymentStatus(db, { deploymentId: gen3Id, toStatus: 'LIVE' });
    assert.equal(live3.transitioned, true);
    assert.equal(live3.finalStatus, 'LIVE');

    const statusRows = await db.execute<{ id: string; status: string }>(sql`
      SELECT id, status FROM deployments WHERE id IN (${gen1Id}, ${gen3Id})
    `);
    const byId = new Map(statusRows.map((r) => [r.id, r.status]));
    assert.equal(byId.get(gen1Id), 'EXPIRED', 'prior LIVE deployment should be EXPIRED');
    assert.equal(byId.get(gen3Id), 'LIVE', 'new deployment should be LIVE');

    // ── 5. Stress lock hierarchy over 20 concurrent iterations (no 40P01 deadlock)
    let activeDeployId = gen3Id;
    for (let i = 0; i < 20; i++) {
      const deliv = randomUUID();
      deliveries.push(deliv);
      const [nextIngest] = await Promise.all([
        ingestPullRequestWebhook(db, {
          deliveryId: deliv,
          eventType: 'pull_request',
          action: 'synchronize',
          prNumber: TEST_PR_NUMBER,
          prTitle: 'DB test PR',
          commitSha: SHA_1,
          branchName: 'test/db',
          authorLogin: 'Sandesh282',
          repoId: repo.id,
          installationId: 77701,
          ttlSeconds: 3600,
        }),
        transitionDeploymentStatus(db, {
          deploymentId: activeDeployId,
          toStatus: i === 0 ? 'EXPIRED' : 'STARTING',
        }),
      ]);
      activeDeployId = nextIngest.newDeploymentId!;
      await transitionDeploymentStatus(db, { deploymentId: activeDeployId, toStatus: 'BUILDING' });
    }

    // ── 6. Reconciler DB queries: fenceStuckDeployments, expireDueDeployments, getActiveDeploymentIds
    // Backdate `activeDeployId` (currently BUILDING) by 25 minutes and verify fenceStuckDeployments marks it FAILED
    await db.execute(sql`
      UPDATE deployments
      SET updated_at = NOW() - INTERVAL '25 minutes'
      WHERE id = ${activeDeployId}
    `);
    const fenced = await fenceStuckDeployments(db, 20, { repoId: repo.id });
    assert.ok(fenced.includes(activeDeployId), 'stuck BUILDING row should be fenced to FAILED');

    // Ingest a new deployment, walk it to LIVE with an already-elapsed TTL, and verify expireDueDeployments
    const dTtl = randomUUID();
    deliveries.push(dTtl);
    const ttlIngest = await ingestPullRequestWebhook(db, {
      deliveryId: dTtl,
      eventType: 'pull_request',
      action: 'synchronize',
      prNumber: TEST_PR_NUMBER,
      prTitle: 'DB test PR',
      commitSha: SHA_2,
      branchName: 'test/db',
      authorLogin: 'Sandesh282',
      repoId: repo.id,
      installationId: 77701,
      ttlSeconds: -10, // already expired
    });
    const ttlDeployId = ttlIngest.newDeploymentId!;
    await transitionDeploymentStatus(db, { deploymentId: ttlDeployId, toStatus: 'BUILDING' });
    await transitionDeploymentStatus(db, { deploymentId: ttlDeployId, toStatus: 'STARTING' });
    await transitionDeploymentStatus(db, { deploymentId: ttlDeployId, toStatus: 'TESTING' });
    await transitionDeploymentStatus(db, { deploymentId: ttlDeployId, toStatus: 'LIVE' });

    const activeBeforeExpire = await getActiveDeploymentIds(db);
    assert.ok(activeBeforeExpire.activeContainerIds.has(ttlDeployId));

    const expiredDue = await expireDueDeployments(db, { repoId: repo.id });
    assert.ok(expiredDue.includes(ttlDeployId), 'TTL-elapsed LIVE row should be expired');

    const activeAfterExpire = await getActiveDeploymentIds(db);
    assert.ok(!activeAfterExpire.activeContainerIds.has(ttlDeployId));

    // ── 7. PR closed webhook: expires LIVE deployment and marks is_open = false
    const dReopen = randomUUID();
    deliveries.push(dReopen);
    const reopenIngest = await ingestPullRequestWebhook(db, {
      deliveryId: dReopen,
      eventType: 'pull_request',
      action: 'reopened',
      prNumber: TEST_PR_NUMBER,
      prTitle: 'DB test PR',
      commitSha: SHA_3,
      branchName: 'test/db',
      authorLogin: 'Sandesh282',
      repoId: repo.id,
      installationId: 77701,
      ttlSeconds: 3600,
    });
    const reopenDeployId = reopenIngest.newDeploymentId!;
    await transitionDeploymentStatus(db, { deploymentId: reopenDeployId, toStatus: 'BUILDING' });
    await transitionDeploymentStatus(db, { deploymentId: reopenDeployId, toStatus: 'STARTING' });
    await transitionDeploymentStatus(db, {
      deploymentId: reopenDeployId,
      toStatus: 'TESTING',
      reason: 'Smoke check path: /app',
    });
    await transitionDeploymentStatus(db, { deploymentId: reopenDeployId, toStatus: 'LIVE' });

    const dClose = randomUUID();
    deliveries.push(dClose);
    const closeRes = await ingestPullRequestWebhook(db, {
      deliveryId: dClose,
      eventType: 'pull_request',
      action: 'closed',
      prNumber: TEST_PR_NUMBER,
      prTitle: 'DB test PR',
      commitSha: SHA_3,
      branchName: 'test/db',
      authorLogin: 'Sandesh282',
      repoId: repo.id,
      installationId: 77701,
      ttlSeconds: 3600,
    });
    assert.equal(closeRes.duplicate, false);
    assert.equal(closeRes.newDeploymentId, undefined);
    assert.deepEqual(closeRes.expiredIds, [reopenDeployId]);

    // ── 8. Read queries: listRecentDeployments & getDeploymentByIdWithEvents ───
    const recentForPr = await listRecentDeployments(db, {
      repo: 'Sandesh282/reapd-db-test',
      prNumber: TEST_PR_NUMBER,
      limit: 5,
    });
    assert.ok(recentForPr.length >= 1, 'listRecentDeployments should return deployments for repo + pr');
    assert.equal(recentForPr[0]?.prNumber, TEST_PR_NUMBER);
    assert.equal(recentForPr[0]?.repoFullName, 'Sandesh282/reapd-db-test');
    const recentReopen = recentForPr.find((d) => d.id === reopenDeployId);
    assert.equal(recentReopen?.previewUrl, `https://pr-${TEST_PR_NUMBER}.preview.localhost/app`);

    const detail = await getDeploymentByIdWithEvents(db, reopenDeployId);
    assert.ok(detail, 'getDeploymentByIdWithEvents should find reopenDeployId');
    assert.equal(detail.id, reopenDeployId);
    assert.equal(detail.previewUrl, `https://pr-${TEST_PR_NUMBER}.preview.localhost/app`);
    assert.equal(detail.status, 'EXPIRED');
    assert.equal(detail.testRun, null);
    assert.ok(detail.events.length >= 5, 'events timeline should include QUEUED->BUILDING->STARTING->TESTING->LIVE->EXPIRED');
    assert.equal(detail.events[0]?.toStatus, 'QUEUED');
    assert.equal(detail.events.at(-1)?.toStatus, 'EXPIRED');

    // Verify upsertTestRun inserts and updates on conflict (UNIQUE deployment_id)
    const run1 = await upsertTestRun(db, {
      deploymentId: reopenDeployId,
      status: 'FAILED',
      durationMs: 420,
      consoleErrorCount: 2,
      failureMessage: 'Console error: boom',
    });
    assert.equal(run1.status, 'FAILED');
    assert.equal(run1.consoleErrorCount, 2);

    const run2 = await upsertTestRun(db, {
      deploymentId: reopenDeployId,
      status: 'PASSED',
      durationMs: 310,
      consoleErrorCount: 0,
      failureMessage: null,
    });
    assert.equal(run2.id, run1.id, 'upsertTestRun must overwrite in-place on UNIQUE (deployment_id)');
    assert.equal(run2.status, 'PASSED');
    assert.equal(run2.consoleErrorCount, 0);
    assert.equal(run2.failureMessage, null);

    const detailWithTest = await getDeploymentByIdWithEvents(db, reopenDeployId);
    assert.ok(detailWithTest?.testRun);
    assert.equal(detailWithTest.testRun.status, 'PASSED');
    assert.equal(detailWithTest.testRun.durationMs, 310);
    assert.equal(detailWithTest.testRun.testedPath, '/app');

    // Also verify TIMED_OUT and SKIPPED enum values round-trip cleanly in PostgreSQL
    for (const status of ['TIMED_OUT', 'SKIPPED'] as const) {
      const r = await upsertTestRun(db, {
        deploymentId: reopenDeployId,
        status,
        durationMs: 15,
        consoleErrorCount: 0,
        failureMessage: `status=${status}`,
      });
      assert.equal(r.status, status);
    }

    const missingDetail = await getDeploymentByIdWithEvents(db, '00000000-0000-0000-0000-000000000000');
    assert.equal(missingDetail, null);

    // ── 8b. Sticky PR comment state & generation-guarded update ──────────────
    const deployWithRepo = await getDeploymentWithRepo(db, reopenDeployId);
    assert.ok(deployWithRepo);
    assert.ok(deployWithRepo.pullRequestId);

    const initialSticky = await getPullRequestStickyCommentState(db, deployWithRepo.pullRequestId);
    assert.ok(initialSticky);
    assert.equal(initialSticky.stickyCommentId, null);
    // `closeRes` incremented `latest_generation` by +1 when closing the PR
    assert.equal(initialSticky.latestGeneration, deployWithRepo.generation + 1);

    // Setting sticky_comment_id at current latest_generation succeeds (use > 2^31 to verify BIGINT)
    const bigGitHubCommentId = 3_000_000_001;
    const setOk = await setPullRequestStickyCommentId(
      db,
      deployWithRepo.pullRequestId,
      bigGitHubCommentId,
      initialSticky.latestGeneration,
    );
    assert.equal(setOk, true);

    const afterSet = await getPullRequestStickyCommentState(db, deployWithRepo.pullRequestId);
    assert.equal(afterSet?.stickyCommentId, bigGitHubCommentId);

    // Attempting to overwrite with a stale expectedGeneration (< latest_generation) is rejected
    const staleSet = await setPullRequestStickyCommentId(
      db,
      deployWithRepo.pullRequestId,
      99999,
      initialSticky.latestGeneration - 1,
    );
    assert.equal(staleSet, false);
    const afterStale = await getPullRequestStickyCommentState(db, deployWithRepo.pullRequestId);
    assert.equal(
      afterStale?.stickyCommentId,
      bigGitHubCommentId,
      'Stale generation must not overwrite sticky_comment_id',
    );

    // ── 9. Installation / repo removal: returns in-flight IDs and guards by installationId
    const dUninstall = randomUUID();
    deliveries.push(dUninstall);
    const uninstallIngest = await ingestPullRequestWebhook(db, {
      deliveryId: dUninstall,
      eventType: 'pull_request',
      action: 'reopened',
      prNumber: TEST_PR_NUMBER,
      prTitle: 'DB test PR',
      commitSha: SHA_1,
      branchName: 'test/db',
      authorLogin: 'Sandesh282',
      repoId: repo.id,
      installationId: 77701,
      ttlSeconds: 3600,
    });
    const inFlightUninstallId = uninstallIngest.newDeploymentId!;

    // Wrong installationId should NOT delete the repo
    const wrongInstallDeleted = await deleteRepositoryByGithubId(db, testGithubRepoId, 99999);
    assert.deepEqual(wrongInstallDeleted, []);

    // Matching installationId deletes the repo and returns the in-flight deployment ID
    const rightInstallDeleted = await deleteRepositoryByGithubId(db, testGithubRepoId, 77701);
    assert.deepEqual(rightInstallDeleted, [inFlightUninstallId]);

    // Also verify deleteRepositoriesByInstallationId
    const repo2 = await upsertRepository(db, {
      githubRepoId: testGithubRepoId,
      owner: 'Sandesh282',
      name: 'reapd-db-test',
      installationId: 77702,
    });
    const dUninstall2 = randomUUID();
    deliveries.push(dUninstall2);
    const uninstallIngest2 = await ingestPullRequestWebhook(db, {
      deliveryId: dUninstall2,
      eventType: 'pull_request',
      action: 'opened',
      prNumber: TEST_PR_NUMBER,
      prTitle: 'DB test PR',
      commitSha: SHA_2,
      branchName: 'test/db',
      authorLogin: 'Sandesh282',
      repoId: repo2.id,
      installationId: 77702,
      ttlSeconds: 3600,
    });
    const inFlightByInstall = await deleteRepositoriesByInstallationId(db, 77702);
    assert.deepEqual(inFlightByInstall, [uninstallIngest2.newDeploymentId!]);

    // ── 8. Fork PR is_fork persistence & SHA-aware supersedeForkPullRequestDeployments ──
    const repo3 = await upsertRepository(db, {
      githubRepoId: testGithubRepoId,
      owner: 'Sandesh282',
      name: 'reapd-db-test',
      installationId: 77703,
    });
    const FORK_PR = TEST_PR_NUMBER + 10;

    // 8a. Synchronize on an unapproved fork PR is a no-op (no PR row or deployment created)
    const dForkUnapproved = randomUUID();
    deliveries.push(dForkUnapproved);
    const unapprovedSync = await supersedeForkPullRequestDeployments(db, {
      deliveryId: dForkUnapproved,
      repoId: repo3.id,
      prNumber: FORK_PR,
      commitSha: SHA_1,
      branchName: 'fork/feature',
    });
    assert.equal(unapprovedSync.duplicate, false);
    assert.deepEqual(unapprovedSync.supersededIds, []);
    assert.deepEqual(unapprovedSync.expiredIds, []);

    // 8b. Maintainer approves SHA_1 -> persisted with is_fork = true
    const dForkApprove1 = randomUUID();
    deliveries.push(dForkApprove1);
    const forkApprove1 = await ingestPullRequestWebhook(db, {
      deliveryId: dForkApprove1,
      eventType: 'issue_comment',
      action: 'approved',
      prNumber: FORK_PR,
      prTitle: 'External fork PR',
      commitSha: SHA_1,
      branchName: 'fork/feature',
      authorLogin: 'contributor',
      repoId: repo3.id,
      installationId: 77703,
      ttlSeconds: 3600,
      isFork: true,
    });
    assert.ok(forkApprove1.newDeploymentId);
    const forkMeta = await getDeploymentWithRepo(db, forkApprove1.newDeploymentId);
    assert.equal(forkMeta?.isFork, true);

    // 8c. Late synchronize for the ALREADY approved SHA_1 must NOT supersede or fence it
    const dForkLateSync = randomUUID();
    deliveries.push(dForkLateSync);
    const lateSync = await supersedeForkPullRequestDeployments(db, {
      deliveryId: dForkLateSync,
      repoId: repo3.id,
      prNumber: FORK_PR,
      commitSha: SHA_1,
      branchName: 'fork/feature',
    });
    assert.equal(lateSync.duplicate, false);
    assert.deepEqual(lateSync.supersededIds, []);
    assert.deepEqual(lateSync.expiredIds, []);
    // Approved SHA_1 can still transition all the way to LIVE (generation was not bumped)
    assert.equal((await transitionDeploymentStatus(db, { deploymentId: forkApprove1.newDeploymentId, toStatus: 'BUILDING' })).transitioned, true);
    assert.equal((await transitionDeploymentStatus(db, { deploymentId: forkApprove1.newDeploymentId, toStatus: 'STARTING' })).transitioned, true);
    assert.equal((await transitionDeploymentStatus(db, { deploymentId: forkApprove1.newDeploymentId, toStatus: 'TESTING' })).transitioned, true);
    assert.equal((await transitionDeploymentStatus(db, { deploymentId: forkApprove1.newDeploymentId, toStatus: 'LIVE' })).transitioned, true);

    // 8d. Synchronize with a NEW commit SHA_2 expires the LIVE SHA_1 deployment and enqueues nothing
    const dForkSync2 = randomUUID();
    deliveries.push(dForkSync2);
    const syncNewSha = await supersedeForkPullRequestDeployments(db, {
      deliveryId: dForkSync2,
      repoId: repo3.id,
      prNumber: FORK_PR,
      commitSha: SHA_2,
      branchName: 'fork/feature',
    });
    assert.deepEqual(syncNewSha.supersededIds, []);
    assert.deepEqual(syncNewSha.expiredIds, [forkApprove1.newDeploymentId]);

    // 8e. Approve SHA_2 (stays QUEUED/BUILDING), then synchronize with SHA_3 -> supersedes SHA_2
    const dForkApprove2 = randomUUID();
    deliveries.push(dForkApprove2);
    const forkApprove2 = await ingestPullRequestWebhook(db, {
      deliveryId: dForkApprove2,
      eventType: 'issue_comment',
      action: 'approved',
      prNumber: FORK_PR,
      prTitle: 'External fork PR',
      commitSha: SHA_2,
      branchName: 'fork/feature',
      authorLogin: 'contributor',
      repoId: repo3.id,
      installationId: 77703,
      ttlSeconds: 3600,
      isFork: true,
    });
    assert.ok(forkApprove2.newDeploymentId);
    const dForkSync3 = randomUUID();
    deliveries.push(dForkSync3);
    const syncNewSha3 = await supersedeForkPullRequestDeployments(db, {
      deliveryId: dForkSync3,
      repoId: repo3.id,
      prNumber: FORK_PR,
      commitSha: SHA_3,
      branchName: 'fork/feature',
    });
    assert.deepEqual(syncNewSha3.supersededIds, [forkApprove2.newDeploymentId]);
    assert.deepEqual(syncNewSha3.expiredIds, []);

    // Verify SUPERSEDED audit event recorded the TRUE prior status ('QUEUED'), not 'SUPERSEDED'
    const fork2Detail = await getDeploymentByIdWithEvents(db, forkApprove2.newDeploymentId);
    const fork2SupEvent = fork2Detail?.events.find((e) => e.toStatus === 'SUPERSEDED');
    assert.equal(fork2SupEvent?.fromStatus, 'QUEUED');

    // Also verify ingestPullRequestWebhook records TRUE prior status ('BUILDING') on supersede
    const dIngestPrior1 = randomUUID();
    const dIngestPrior2 = randomUUID();
    deliveries.push(dIngestPrior1, dIngestPrior2);
    const sameRepoPriorPr = FORK_PR + 1;
    const ingPrior1 = await ingestPullRequestWebhook(db, {
      deliveryId: dIngestPrior1,
      eventType: 'pull_request',
      action: 'opened',
      prNumber: sameRepoPriorPr,
      prTitle: 'Prior status test',
      commitSha: SHA_1,
      branchName: 'feat/prior',
      authorLogin: 'Sandesh282',
      repoId: repo3.id,
      installationId: 77703,
      ttlSeconds: 3600,
    });
    assert.ok(ingPrior1.newDeploymentId);
    await transitionDeploymentStatus(db, { deploymentId: ingPrior1.newDeploymentId, toStatus: 'BUILDING' });
    await ingestPullRequestWebhook(db, {
      deliveryId: dIngestPrior2,
      eventType: 'pull_request',
      action: 'synchronize',
      prNumber: sameRepoPriorPr,
      prTitle: 'Prior status test',
      commitSha: SHA_2,
      branchName: 'feat/prior',
      authorLogin: 'Sandesh282',
      repoId: repo3.id,
      installationId: 77703,
      ttlSeconds: 3600,
    });
    const ingPrior1Detail = await getDeploymentByIdWithEvents(db, ingPrior1.newDeploymentId);
    const ingPrior1SupEvent = ingPrior1Detail?.events.find((e) => e.toStatus === 'SUPERSEDED');
    assert.equal(ingPrior1SupEvent?.fromStatus, 'BUILDING');

    // 8f. Old SHA is LIVE, new SHA is approved & QUEUED, then late synchronize for the new SHA arrives:
    //     old SHA must be EXPIRED, but latest_generation must NOT be bumped so the new SHA still reaches LIVE.
    const FORK_PR_MIXED = FORK_PR + 2;
    const dMixApprove1 = randomUUID();
    const dMixApprove2 = randomUUID();
    const dMixSync2 = randomUUID();
    deliveries.push(dMixApprove1, dMixApprove2, dMixSync2);

    const mix1 = await ingestPullRequestWebhook(db, {
      deliveryId: dMixApprove1,
      eventType: 'issue_comment',
      action: 'approved',
      prNumber: FORK_PR_MIXED,
      prTitle: 'Fork mixed SHA test',
      commitSha: SHA_1,
      branchName: 'fork/mixed',
      authorLogin: 'contributor',
      repoId: repo3.id,
      installationId: 77703,
      ttlSeconds: 3600,
      isFork: true,
    });
    assert.ok(mix1.newDeploymentId);
    for (const st of ['BUILDING', 'STARTING', 'TESTING', 'LIVE'] as const) {
      assert.equal((await transitionDeploymentStatus(db, { deploymentId: mix1.newDeploymentId, toStatus: st })).transitioned, true);
    }

    const mix2 = await ingestPullRequestWebhook(db, {
      deliveryId: dMixApprove2,
      eventType: 'issue_comment',
      action: 'approved',
      prNumber: FORK_PR_MIXED,
      prTitle: 'Fork mixed SHA test',
      commitSha: SHA_2,
      branchName: 'fork/mixed',
      authorLogin: 'contributor',
      repoId: repo3.id,
      installationId: 77703,
      ttlSeconds: 3600,
      isFork: true,
    });
    assert.ok(mix2.newDeploymentId);

    const mixSync = await supersedeForkPullRequestDeployments(db, {
      deliveryId: dMixSync2,
      repoId: repo3.id,
      prNumber: FORK_PR_MIXED,
      commitSha: SHA_2,
      branchName: 'fork/mixed',
    });
    assert.deepEqual(mixSync.supersededIds, []);
    assert.deepEqual(mixSync.expiredIds, [mix1.newDeploymentId]);

    // Kept SHA_2 deployment must NOT have been fenced by a generation bump -> reaches LIVE
    for (const st of ['BUILDING', 'STARTING', 'TESTING', 'LIVE'] as const) {
      assert.equal(
        (await transitionDeploymentStatus(db, { deploymentId: mix2.newDeploymentId, toStatus: st })).transitioned,
        true,
        `Expected kept SHA_2 deployment to transition to ${st} without being fenced`,
      );
    }
  } finally {
    for (const deliv of deliveries) {
      await db.execute(sql`DELETE FROM webhook_deliveries WHERE delivery_id = ${deliv}`).catch(() => {});
    }
    await db.execute(sql`DELETE FROM repositories WHERE github_repo_id = ${testGithubRepoId}`).catch(() => {});
    await closeDb().catch(() => {});
  }
});
