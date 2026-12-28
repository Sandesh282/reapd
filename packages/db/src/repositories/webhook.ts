// packages/db/src/repositories/webhook.ts
// Idempotent webhook ingestion — the entry point for every pull_request event.
// All DB writes for a single delivery happen in one transaction.

import { sql } from 'drizzle-orm';
import type { VerifiedPrWebhook } from '@reapd/types';
import type { DrizzleClient } from '../client.js';

export interface IngestResult {
  duplicate: boolean;
  newDeploymentId?: string;
  supersededIds: string[];
  expiredIds?: string[];
}

/**
 * Processes a verified pull_request webhook delivery.
 *
 * Idempotency: the delivery_id (X-GitHub-Delivery UUID) is inserted with
 * ON CONFLICT DO NOTHING. A duplicate delivery returns immediately without
 * touching any other table.
 *
 * Within a single transaction:
 *  - For `opened` / `synchronize` / `reopened`:
 *    1. Gate on delivery_id uniqueness
 *    2. Upsert the PR row, incrementing latest_generation and setting is_open = TRUE
 *    3. Supersede all in-flight deployments (QUEUED/BUILDING/STARTING/TESTING)
 *    4. Insert a new QUEUED deployment + its initial audit event
 *  - For `closed`:
 *    1. Gate on delivery_id uniqueness
 *    2. Upsert/lock the PR row, incrementing latest_generation (fences any in-flight workers) and setting is_open = FALSE
 *    3. Supersede all in-flight deployments (QUEUED/BUILDING/STARTING/TESTING)
 *    4. Expire all LIVE deployments on this PR (LIVE → EXPIRED)
 *
 * After the transaction commits, the caller is responsible for:
 *  - Publishing cancel signals to Redis for each supersededId
 *  - Enqueuing the new deployment to BullMQ (when newDeploymentId is present)
 */
export async function ingestPullRequestWebhook(
  db: DrizzleClient,
  payload: VerifiedPrWebhook
): Promise<IngestResult> {
  return db.transaction(async (tx) => {

    // ── Step 1: Atomic idempotency gate ────────────────────────────────────
    const delivered = await tx.execute<{ delivery_id: string }>(sql`
      INSERT INTO webhook_deliveries (delivery_id, event_type)
      VALUES (${payload.deliveryId}, ${payload.eventType})
      ON CONFLICT (delivery_id) DO NOTHING
      RETURNING delivery_id
    `);

    if (delivered.length === 0) {
      return { duplicate: true, supersededIds: [] };
    }

    const isClose = payload.action === 'closed';

    // ── Step 2: Upsert PR, increment generation ─────────────────────────────
    const prs = await tx.execute<{ id: string; latest_generation: number }>(sql`
      INSERT INTO pull_requests (repo_id, pr_number, branch_name, latest_generation, is_open)
      VALUES (${payload.repoId}, ${payload.prNumber}, ${payload.branchName}, 1, ${!isClose})
      ON CONFLICT (repo_id, pr_number) DO UPDATE
        SET branch_name       = EXCLUDED.branch_name,
            latest_generation = pull_requests.latest_generation + 1,
            is_open           = ${!isClose}
      RETURNING id, latest_generation
    `);

    const pr = prs[0]!;

    // ── Step 3: Supersede all in-flight deployments ─────────────────────────
    const supersedeFailureReason = isClose
      ? `Superseded by PR #${payload.prNumber} close (gen ${pr.latest_generation})`
      : `Superseded by commit ${payload.commitSha.slice(0, 7)} (gen ${pr.latest_generation})`;
    const supersedeEventReason = isClose
      ? `Pull request closed (generation ${pr.latest_generation})`
      : `Superseded by generation ${pr.latest_generation}`;

    const superseded = await tx.execute<{ id: string; prior_status: string }>(sql`
      WITH prior AS (
        SELECT id, status
        FROM deployments
        WHERE pull_request_id = ${pr.id}
          AND status IN ('QUEUED', 'BUILDING', 'STARTING', 'TESTING')
        FOR UPDATE
      ),
      updated AS (
        UPDATE deployments d
        SET
          status         = 'SUPERSEDED',
          failure_reason = ${supersedeFailureReason},
          updated_at     = NOW()
        FROM prior p
        WHERE d.id = p.id
        RETURNING d.id, p.status AS prior_status
      )
      SELECT id, prior_status FROM updated
    `);

    for (const old of superseded) {
      await tx.execute(sql`
        INSERT INTO deployment_events (deployment_id, from_status, to_status, reason)
        VALUES (
          ${old.id},
          ${old.prior_status}::deployment_status,
          'SUPERSEDED',
          ${supersedeEventReason}
        )
      `);
    }

    // ── Step 4a: On PR close, expire any LIVE deployments and return ────────
    if (isClose) {
      const expired = await tx.execute<{ id: string }>(sql`
        UPDATE deployments
        SET status     = 'EXPIRED',
            updated_at = NOW()
        WHERE pull_request_id = ${pr.id}
          AND status = 'LIVE'
        RETURNING id
      `);

      for (const exp of expired) {
        await tx.execute(sql`
          INSERT INTO deployment_events (deployment_id, from_status, to_status, reason)
          VALUES (
            ${exp.id},
            'LIVE'::deployment_status,
            'EXPIRED'::deployment_status,
            'Pull request closed'
          )
        `);
      }

      return {
        duplicate: false,
        supersededIds: superseded.map((r) => r.id),
        expiredIds: expired.map((r) => r.id),
      };
    }

    // ── Step 4b: Insert new QUEUED deployment + initial audit event ──────────
    const isFork = payload.isFork ?? false;
    const newDeploys = await tx.execute<{ id: string }>(sql`
      INSERT INTO deployments (
        pull_request_id, commit_sha, generation, subdomain, is_fork, status, expires_at
      )
      VALUES (
        ${pr.id},
        ${payload.commitSha},
        ${pr.latest_generation},
        ${'pr-' + payload.prNumber},
        ${isFork},
        'QUEUED',
        NOW() + (${payload.ttlSeconds} * INTERVAL '1 second')
      )
      RETURNING id
    `);

    const newDeploy = newDeploys[0]!;
    const queueReason = isFork
      ? 'Fork preview approved by maintainer comment'
      : 'Webhook received and verified';

    await tx.execute(sql`
      INSERT INTO deployment_events (deployment_id, from_status, to_status, reason)
      VALUES (${newDeploy.id}, NULL, 'QUEUED', ${queueReason})
    `);

    return {
      duplicate: false,
      newDeploymentId: newDeploy.id,
      supersededIds: superseded.map((r) => r.id),
    };
  });
}

export interface SupersedeForkPrInput {
  deliveryId: string;
  repoId: string;
  prNumber: number;
  commitSha: string;
  branchName: string;
}

export interface SupersedeForkPrResult {
  duplicate: boolean;
  supersededIds: string[];
  expiredIds: string[];
}

/**
 * Handles `pull_request.synchronize` for an external fork PR without enqueuing a build.
 *
 * Atomically:
 *  1. Gates on `delivery_id` uniqueness in `webhook_deliveries`
 *  2. Locks the existing `pull_requests` row (returns a no-op if the fork PR was never approved)
 *  3. Supersedes in-flight deployments and expires `LIVE` deployments ONLY where
 *     `commit_sha` differs from the event's head SHA (so a late-delivered `synchronize`
 *     for an already-approved SHA never cancels or expires that approved deployment)
 *  4. Increments `pull_requests.latest_generation` whenever any deployment was revoked so
 *     racing workers are fenced from transitioning to `STARTING`/`TESTING`/`LIVE`.
 */
export async function supersedeForkPullRequestDeployments(
  db: DrizzleClient,
  input: SupersedeForkPrInput
): Promise<SupersedeForkPrResult> {
  return db.transaction(async (tx) => {
    const delivered = await tx.execute<{ delivery_id: string }>(sql`
      INSERT INTO webhook_deliveries (delivery_id, event_type)
      VALUES (${input.deliveryId}, 'pull_request')
      ON CONFLICT (delivery_id) DO NOTHING
      RETURNING delivery_id
    `);

    if (delivered.length === 0) {
      return { duplicate: true, supersededIds: [], expiredIds: [] };
    }

    const prs = await tx.execute<{ id: string; latest_generation: number }>(sql`
      SELECT id, latest_generation
      FROM pull_requests
      WHERE repo_id = ${input.repoId}
        AND pr_number = ${input.prNumber}
      FOR UPDATE
    `);

    const pr = prs[0];
    if (!pr) {
      return { duplicate: false, supersededIds: [], expiredIds: [] };
    }

    const targetSha = input.commitSha.trim().toLowerCase();

    // Check if an active deployment for the event's head SHA is being kept (e.g. a maintainer
    // already approved the new SHA before this late `synchronize` webhook arrived). If so, we
    // must NOT bump `latest_generation`, otherwise that kept deployment would be falsely fenced.
    const keptMatching = await tx.execute<{ id: string }>(sql`
      SELECT id
      FROM deployments
      WHERE pull_request_id = ${pr.id}
        AND status IN ('QUEUED', 'BUILDING', 'STARTING', 'TESTING', 'LIVE')
        AND LOWER(TRIM(commit_sha)) = ${targetSha}
      LIMIT 1
    `);

    const bumpGeneration = keptMatching.length === 0;
    const effectiveGen = bumpGeneration ? pr.latest_generation + 1 : pr.latest_generation;
    const supersedeReason = `Fork PR #${input.prNumber} pushed new commit ${targetSha.slice(0, 7)} (approval revoked, gen ${effectiveGen})`;
    const expireReason = `Fork PR #${input.prNumber} pushed new commit ${targetSha.slice(0, 7)} (approval revoked)`;

    const superseded = await tx.execute<{ id: string; prior_status: string }>(sql`
      WITH prior AS (
        SELECT id, status
        FROM deployments
        WHERE pull_request_id = ${pr.id}
          AND status IN ('QUEUED', 'BUILDING', 'STARTING', 'TESTING')
          AND LOWER(TRIM(commit_sha)) <> ${targetSha}
        FOR UPDATE
      ),
      updated AS (
        UPDATE deployments d
        SET
          status         = 'SUPERSEDED',
          failure_reason = ${supersedeReason},
          updated_at     = NOW()
        FROM prior p
        WHERE d.id = p.id
        RETURNING d.id, p.status AS prior_status
      )
      SELECT id, prior_status FROM updated
    `);

    const expired = await tx.execute<{ id: string }>(sql`
      UPDATE deployments
      SET
        status     = 'EXPIRED',
        updated_at = NOW()
      WHERE pull_request_id = ${pr.id}
        AND status = 'LIVE'
        AND LOWER(TRIM(commit_sha)) <> ${targetSha}
      RETURNING id
    `);

    if (superseded.length > 0 || expired.length > 0) {
      if (bumpGeneration) {
        await tx.execute(sql`
          UPDATE pull_requests
          SET latest_generation = ${effectiveGen},
              branch_name       = ${input.branchName}
          WHERE id = ${pr.id}
        `);
      } else {
        await tx.execute(sql`
          UPDATE pull_requests
          SET branch_name = ${input.branchName}
          WHERE id = ${pr.id}
        `);
      }

      for (const old of superseded) {
        await tx.execute(sql`
          INSERT INTO deployment_events (deployment_id, from_status, to_status, reason)
          VALUES (
            ${old.id},
            ${old.prior_status}::deployment_status,
            'SUPERSEDED',
            ${supersedeReason}
          )
        `);
      }

      for (const exp of expired) {
        await tx.execute(sql`
          INSERT INTO deployment_events (deployment_id, from_status, to_status, reason)
          VALUES (
            ${exp.id},
            'LIVE'::deployment_status,
            'EXPIRED'::deployment_status,
            ${expireReason}
          )
        `);
      }
    }

    return {
      duplicate: false,
      supersededIds: superseded.map((r) => r.id),
      expiredIds: expired.map((r) => r.id),
    };
  });
}

/**
 * Looks up a repository row by its GitHub repo ID.
 * Returns null if the app hasn't been installed on this repo yet.
 */
export async function findRepositoryByGithubId(
  db: DrizzleClient,
  githubRepoId: number
): Promise<{ id: string; defaultTtlSec: number; installationId: number } | null> {
  const rows = await db.execute<{
    id: string;
    default_ttl_sec: number;
    installation_id: number;
  }>(sql`
    SELECT id, default_ttl_sec, installation_id
    FROM repositories
    WHERE github_repo_id = ${githubRepoId}
    LIMIT 1
  `);

  const row = rows[0];
  if (!row) return null;
  return {
    id: row.id,
    defaultTtlSec: Number(row.default_ttl_sec),
    installationId: Number(row.installation_id),
  };
}

/**
 * Upserts a repository row when the GitHub App is installed.
 * Called by the `installation` webhook handler.
 */
export async function upsertRepository(
  db: DrizzleClient,
  repo: {
    githubRepoId: number;
    owner: string;
    name: string;
    installationId: number;
  }
): Promise<{ id: string; defaultTtlSec: number; installationId: number }> {
  const rows = await db.execute<{
    id: string;
    default_ttl_sec: number;
    installation_id: number;
  }>(sql`
    INSERT INTO repositories (github_repo_id, owner, name, installation_id)
    VALUES (${repo.githubRepoId}, ${repo.owner}, ${repo.name}, ${repo.installationId})
    ON CONFLICT (github_repo_id) DO UPDATE
      SET installation_id = EXCLUDED.installation_id,
          owner           = EXCLUDED.owner,
          name            = EXCLUDED.name
    RETURNING id, default_ttl_sec, installation_id
  `);
  const row = rows[0]!;
  return {
    id: row.id,
    defaultTtlSec: Number(row.default_ttl_sec),
    installationId: Number(row.installation_id),
  };
}

/**
 * Deletes a repository row by its GitHub repo ID and installation ID (cascades to PRs and deployments).
 * Returns the IDs of any in-flight deployments (`QUEUED`/`BUILDING`/`STARTING`/`TESTING`) that belonged
 * to that repository so the caller can publish `cancel:deploy:<id>` signals immediately.
 */
export async function deleteRepositoryByGithubId(
  db: DrizzleClient,
  githubRepoId: number,
  installationId: number
): Promise<string[]> {
  return db.transaction(async (tx) => {
    const active = await tx.execute<{ id: string }>(sql`
      SELECT d.id
      FROM deployments d
      JOIN pull_requests pr ON pr.id = d.pull_request_id
      JOIN repositories  r  ON r.id  = pr.repo_id
      WHERE r.github_repo_id = ${githubRepoId}
        AND r.installation_id = ${installationId}
        AND d.status IN ('QUEUED', 'BUILDING', 'STARTING', 'TESTING')
    `);

    await tx.execute(sql`
      DELETE FROM repositories
      WHERE github_repo_id = ${githubRepoId}
        AND installation_id = ${installationId}
    `);

    return active.map((r) => r.id);
  });
}

/**
 * Deletes all repository rows belonging to an uninstalled GitHub App installation.
 * Returns the IDs of any in-flight deployments so the caller can publish cancel signals.
 */
export async function deleteRepositoriesByInstallationId(
  db: DrizzleClient,
  installationId: number
): Promise<string[]> {
  return db.transaction(async (tx) => {
    const active = await tx.execute<{ id: string }>(sql`
      SELECT d.id
      FROM deployments d
      JOIN pull_requests pr ON pr.id = d.pull_request_id
      JOIN repositories  r  ON r.id  = pr.repo_id
      WHERE r.installation_id = ${installationId}
        AND d.status IN ('QUEUED', 'BUILDING', 'STARTING', 'TESTING')
    `);

    await tx.execute(sql`
      DELETE FROM repositories WHERE installation_id = ${installationId}
    `);

    return active.map((r) => r.id);
  });
}


