// apps/api/src/routes/fork-approval.test.ts
import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import type { VerifiedPrWebhook } from '@reapd/types';
import { verifyForkPreviewApproval } from '../github/approval.js';
import { buildApp } from '../index.js';

const WEBHOOK_SECRET = 'test-fork-approval-secret';
const SHA_1 = '1111111111111111111111111111111111111111';
const SHA_2 = '2222222222222222222222222222222222222222';
const BASE_REPO_ID = 1001;
const FORK_REPO_ID = 2002;
const REPO_UUID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function signBody(body: string): string {
  return `sha256=${createHmac('sha256', WEBHOOK_SECRET).update(body).digest('hex')}`;
}

void test('verifyForkPreviewApproval fails closed on missing credentials, API errors, non-write perms, closed/non-fork PRs, and SHA mismatch', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();

  let mockPermissionStatus = 200;
  let mockPermission = 'write';
  let mockPrState: 'open' | 'closed' = 'open';
  let mockPrHeadSha = SHA_1;
  let mockPrHeadRepoId: number | null = FORK_REPO_ID;
  let lastTokenPermissions: Record<string, string> | undefined;

  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += String(chunk);
    });
    req.on('end', () => {
      const url = req.url ?? '/';
      if (req.method === 'POST' && url === '/app/installations/77/access_tokens') {
        const body = JSON.parse(raw) as { permissions?: Record<string, string> };
        lastTokenPermissions = body.permissions;
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ token: 'ghs_mock_token_1234567890' }));
        return;
      }
      if (req.method === 'GET' && url.includes('/collaborators/')) {
        res.writeHead(mockPermissionStatus, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ permission: mockPermission }));
        return;
      }
      if (req.method === 'GET' && url === '/repos/org/repo/pulls/42') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            state: mockPrState,
            title: 'External fork PR',
            user: { login: 'fork-author' },
            head: {
              sha: mockPrHeadSha,
              ref: 'fix-bug',
              repo: mockPrHeadRepoId === null ? null : { id: mockPrHeadRepoId },
            },
            base: { repo: { id: BASE_REPO_ID } },
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const apiBaseUrl = `http://127.0.0.1:${port}`;

  const prevAppId = process.env['GITHUB_APP_ID'];
  const prevKey = process.env['GITHUB_PRIVATE_KEY'];
  const prevKeyPath = process.env['GITHUB_PRIVATE_KEY_PATH'];

  try {
    // 1. Missing credentials -> fail closed
    delete process.env['GITHUB_APP_ID'];
    delete process.env['GITHUB_PRIVATE_KEY'];
    delete process.env['GITHUB_PRIVATE_KEY_PATH'];
    const noCreds = await verifyForkPreviewApproval({
      installationId: 77,
      owner: 'org',
      repo: 'repo',
      baseRepoId: BASE_REPO_ID,
      prNumber: 42,
      username: 'maintainer',
      approvedSha: SHA_1,
      apiBaseUrl,
    });
    assert.equal(noCreds.approved, false);
    if (!noCreds.approved) assert.equal(noCreds.reason, 'credentials_missing');

    // Configure credentials
    process.env['GITHUB_APP_ID'] = '9001';
    process.env['GITHUB_PRIVATE_KEY'] = pem;

    // 2. Non-write permissions (read, none, 404) -> denied
    for (const [status, perm] of [
      [200, 'read'],
      [200, 'none'],
      [404, 'none'],
    ] as const) {
      mockPermissionStatus = status;
      mockPermission = perm;
      const denied = await verifyForkPreviewApproval({
        installationId: 77,
        owner: 'org',
        repo: 'repo',
        baseRepoId: BASE_REPO_ID,
        prNumber: 42,
        username: 'outsider',
        approvedSha: SHA_1,
        apiBaseUrl,
      });
      assert.equal(denied.approved, false);
      if (!denied.approved) assert.equal(denied.reason, 'permission_denied');
    }

    // 3. GitHub API 500 -> fail closed
    mockPermissionStatus = 500;
    const apiErr = await verifyForkPreviewApproval({
      installationId: 77,
      owner: 'org',
      repo: 'repo',
      baseRepoId: BASE_REPO_ID,
      prNumber: 42,
      username: 'maintainer',
      approvedSha: SHA_1,
      apiBaseUrl,
    });
    assert.equal(apiErr.approved, false);
    if (!apiErr.approved) assert.equal(apiErr.reason, 'github_api_error');

    // 4. Write permission but SHA mismatch -> rejected
    mockPermissionStatus = 200;
    mockPermission = 'write';
    mockPrHeadSha = SHA_2;
    const mismatch = await verifyForkPreviewApproval({
      installationId: 77,
      owner: 'org',
      repo: 'repo',
      baseRepoId: BASE_REPO_ID,
      prNumber: 42,
      username: 'maintainer',
      approvedSha: SHA_1,
      apiBaseUrl,
    });
    assert.equal(mismatch.approved, false);
    if (!mismatch.approved) assert.equal(mismatch.reason, 'sha_mismatch');

    // 5. Same-repo PR (not a fork) -> rejected
    mockPrHeadSha = SHA_1;
    mockPrHeadRepoId = BASE_REPO_ID;
    const sameRepo = await verifyForkPreviewApproval({
      installationId: 77,
      owner: 'org',
      repo: 'repo',
      baseRepoId: BASE_REPO_ID,
      prNumber: 42,
      username: 'maintainer',
      approvedSha: SHA_1,
      apiBaseUrl,
    });
    assert.equal(sameRepo.approved, false);
    if (!sameRepo.approved) assert.equal(sameRepo.reason, 'not_a_fork');

    // 6. Closed PR -> rejected
    mockPrHeadRepoId = FORK_REPO_ID;
    mockPrState = 'closed';
    const closed = await verifyForkPreviewApproval({
      installationId: 77,
      owner: 'org',
      repo: 'repo',
      baseRepoId: BASE_REPO_ID,
      prNumber: 42,
      username: 'maintainer',
      approvedSha: SHA_1,
      apiBaseUrl,
    });
    assert.equal(closed.approved, false);
    if (!closed.approved) assert.equal(closed.reason, 'pr_not_open');

    // 7. Valid write & admin approval on open fork PR -> approved (token strictly metadata:read + pull_requests:read)
    mockPrState = 'open';
    for (const allowedPerm of ['write', 'admin'] as const) {
      mockPermission = allowedPerm;
      const ok = await verifyForkPreviewApproval({
        installationId: 77,
        owner: 'org',
        repo: 'repo',
        baseRepoId: BASE_REPO_ID,
        prNumber: 42,
        username: 'maintainer',
        approvedSha: SHA_1,
        apiBaseUrl,
      });
      assert.equal(ok.approved, true);
      if (ok.approved) {
        assert.equal(ok.headSha, SHA_1);
        assert.equal(ok.branchName, 'fix-bug');
        assert.equal(ok.authorLogin, 'fork-author');
      }
      assert.deepEqual(lastTokenPermissions, { metadata: 'read', pull_requests: 'read' });
    }
  } finally {
    if (prevAppId === undefined) delete process.env['GITHUB_APP_ID'];
    else process.env['GITHUB_APP_ID'] = prevAppId;
    if (prevKey === undefined) delete process.env['GITHUB_PRIVATE_KEY'];
    else process.env['GITHUB_PRIVATE_KEY'] = prevKey;
    if (prevKeyPath === undefined) delete process.env['GITHUB_PRIVATE_KEY_PATH'];
    else process.env['GITHUB_PRIVATE_KEY_PATH'] = prevKeyPath;
    server.closeAllConnections();
    server.close();
  }
});

void test('POST /webhooks/github enforces comment-only fork approval, rejects bots/labels, and revokes on fork synchronize', async () => {
  const enqueued: string[] = [];
  const cancelled: string[] = [];
  const ingested: VerifiedPrWebhook[] = [];
  let verifyResult: Awaited<ReturnType<typeof verifyForkPreviewApproval>> = {
    approved: true,
    prTitle: 'Fork PR',
    headSha: SHA_1,
    branchName: 'fork/branch',
    authorLogin: 'fork-author',
  };
  let nextSupersedeResult = { duplicate: false, supersededIds: ['dep-inflight'], expiredIds: ['dep-live'] };

  const app = await buildApp({
    logger: false,
    webhookSecret: WEBHOOK_SECRET,
    enqueueBuildJob: async (id) => {
      enqueued.push(id);
    },
    publishCancel: async (id) => {
      cancelled.push(id);
    },
    webhookDeps: {
      findRepoByGithubId: async () => ({ id: REPO_UUID, defaultTtlSec: 3600, installationId: 77 }),
      upsertRepo: async () => ({ id: REPO_UUID, defaultTtlSec: 3600, installationId: 77 }),
      verifyForkApproval: async () => verifyResult,
      ingestPrWebhook: async (w) => {
        ingested.push(w);
        return { duplicate: false, newDeploymentId: `dep-${ingested.length}`, supersededIds: [] };
      },
      supersedeForkPr: async () => nextSupersedeResult,
    },
  });

  const postWebhook = async (event: string, payload: unknown) => {
    const raw = JSON.stringify(payload);
    return app.inject({
      method: 'POST',
      url: '/webhooks/github',
      headers: {
        'content-type': 'application/json',
        'x-github-event': event,
        'x-github-delivery': randomUUID(),
        'x-hub-signature-256': signBody(raw),
      },
      payload: raw,
    });
  };

  try {
    // 1. pull_request.labeled (labels are NOT an approval mechanism) -> ignored, nothing enqueued
    const labeledRes = await postWebhook('pull_request', {
      action: 'labeled',
      number: 42,
      pull_request: {
        number: 42,
        title: 'Fork PR',
        state: 'open',
        user: { login: 'fork-author', id: 2 },
        head: { sha: SHA_1, ref: 'fork/branch', repo: { id: FORK_REPO_ID } },
        base: { sha: SHA_2, ref: 'main', repo: { id: BASE_REPO_ID } },
      },
      repository: { id: BASE_REPO_ID, name: 'repo', full_name: 'org/repo', owner: { login: 'org', id: 1 }, private: false },
      sender: { login: 'maintainer', id: 3 },
    });
    assert.equal(labeledRes.statusCode, 200);
    assert.equal(enqueued.length, 0);

    // 2. issue_comment from a Bot -> rejected, nothing enqueued
    const botRes = await postWebhook('issue_comment', {
      action: 'created',
      issue: { number: 42, title: 'Fork PR', state: 'open', pull_request: {} },
      comment: { id: 1, body: `/reapd preview ${SHA_1}`, user: { login: 'some-bot[bot]', id: 9, type: 'Bot' } },
      repository: { id: BASE_REPO_ID, name: 'repo', full_name: 'org/repo', owner: { login: 'org', id: 1 }, private: false },
      installation: { id: 77 },
      sender: { login: 'some-bot[bot]', id: 9, type: 'Bot' },
    });
    assert.equal(botRes.statusCode, 200);
    assert.equal(enqueued.length, 0);

    // 3. Valid maintainer /reapd preview <40-char sha> -> enqueues with isFork: true
    const approveRes = await postWebhook('issue_comment', {
      action: 'created',
      issue: { number: 42, title: 'Fork PR', state: 'open', pull_request: {} },
      comment: { id: 2, body: `/reapd preview ${SHA_1}`, user: { login: 'maintainer', id: 3, type: 'User' } },
      repository: { id: BASE_REPO_ID, name: 'repo', full_name: 'org/repo', owner: { login: 'org', id: 1 }, private: false },
      installation: { id: 77 },
      sender: { login: 'maintainer', id: 3, type: 'User' },
    });
    assert.equal(approveRes.statusCode, 200);
    assert.deepEqual(enqueued, ['dep-1']);
    assert.equal(ingested[0]?.isFork, true);
    assert.equal(ingested[0]?.commitSha, SHA_1);
    assert.equal(ingested[0]?.eventType, 'issue_comment');

    // 4. Verifier denies (permission_denied) -> enqueues nothing
    verifyResult = { approved: false, reason: 'permission_denied', detail: 'no write perm' };
    await postWebhook('issue_comment', {
      action: 'created',
      issue: { number: 42, title: 'Fork PR', state: 'open', pull_request: {} },
      comment: { id: 3, body: `/reapd preview ${SHA_1}`, user: { login: 'outsider', id: 4, type: 'User' } },
      repository: { id: BASE_REPO_ID, name: 'repo', full_name: 'org/repo', owner: { login: 'org', id: 1 }, private: false },
      installation: { id: 77 },
      sender: { login: 'outsider', id: 4, type: 'User' },
    });
    assert.deepEqual(enqueued, ['dep-1']);

    // 5. Fork synchronize with a NEW commit -> supersedes in-flight, expires LIVE, publishes cancels for BOTH, enqueues NOTHING
    const syncRes = await postWebhook('pull_request', {
      action: 'synchronize',
      number: 42,
      pull_request: {
        number: 42,
        title: 'Fork PR',
        state: 'open',
        user: { login: 'fork-author', id: 2 },
        head: { sha: SHA_2, ref: 'fork/branch', repo: { id: FORK_REPO_ID } },
        base: { sha: SHA_1, ref: 'main', repo: { id: BASE_REPO_ID } },
      },
      repository: { id: BASE_REPO_ID, name: 'repo', full_name: 'org/repo', owner: { login: 'org', id: 1 }, private: false },
      installation: { id: 77 },
      sender: { login: 'fork-author', id: 2 },
    });
    assert.equal(syncRes.statusCode, 200);
    assert.deepEqual(enqueued, ['dep-1']);
    assert.deepEqual(cancelled, ['dep-inflight', 'dep-live']);

    // 6. Late synchronize matching already-approved SHA (no rows revoked) -> publishes no cancels, enqueues nothing
    nextSupersedeResult = { duplicate: false, supersededIds: [], expiredIds: [] };
    await postWebhook('pull_request', {
      action: 'synchronize',
      number: 42,
      pull_request: {
        number: 42,
        title: 'Fork PR',
        state: 'open',
        user: { login: 'fork-author', id: 2 },
        head: { sha: SHA_1, ref: 'fork/branch', repo: { id: FORK_REPO_ID } },
        base: { sha: SHA_2, ref: 'main', repo: { id: BASE_REPO_ID } },
      },
      repository: { id: BASE_REPO_ID, name: 'repo', full_name: 'org/repo', owner: { login: 'org', id: 1 }, private: false },
      installation: { id: 77 },
      sender: { login: 'fork-author', id: 2 },
    });
    assert.deepEqual(enqueued, ['dep-1']);
    assert.deepEqual(cancelled, ['dep-inflight', 'dep-live']);
  } finally {
    await app.close();
  }
});
