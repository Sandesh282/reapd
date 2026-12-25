// apps/api/src/routes/env-vars.test.ts
// Unit tests for operator-authenticated repository environment variable endpoints
// (`GET/PUT/DELETE /api/repositories/:id/env`).

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { EnvEncryptionConfigError, RepoEnvLimitExceededError } from '@reapd/db';
import type { RepoEnvVarInput, RepoEnvVarMetadata } from '@reapd/types';
import { buildApp } from '../index.js';
import { verifyAdminBearerToken } from './env-vars.js';

const REPO_ID = '11111111-1111-4111-8111-111111111111';
const MISSING_REPO_ID = '99999999-9999-4999-8999-999999999999';
const ADMIN_TOKEN = 'adm_test_operator_token_abcdef123456';

void test('verifyAdminBearerToken rejects placeholders, missing headers, wrong schemes, and verifies matching tokens', () => {
  assert.equal(verifyAdminBearerToken(`Bearer ${ADMIN_TOKEN}`, ''), false);
  assert.equal(verifyAdminBearerToken('Bearer change-me', 'change-me'), false);
  assert.equal(verifyAdminBearerToken(undefined, ADMIN_TOKEN), false);
  assert.equal(verifyAdminBearerToken(`Basic ${ADMIN_TOKEN}`, ADMIN_TOKEN), false);
  assert.equal(verifyAdminBearerToken('Bearer wrong_token_len', ADMIN_TOKEN), false);
  assert.equal(verifyAdminBearerToken(`Bearer ${ADMIN_TOKEN}`, ADMIN_TOKEN), true);
  assert.equal(verifyAdminBearerToken(`bearer   ${ADMIN_TOKEN}  `, ADMIN_TOKEN), true);
});

void test('PUT/GET/DELETE /api/repositories/:id/env enforce bearer auth, block reserved keys, and never return secret values', async () => {
  const keyBytes = randomBytes(32);
  const store = new Map<string, { value: string; isBuildArg: boolean; updatedAt: string }>();

  const toMetadataList = (): RepoEnvVarMetadata[] =>
    Array.from(store.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => ({
        key,
        isBuildArg: item.isBuildArg,
        updatedAt: item.updatedAt,
      }));

  const app = await buildApp({
    logger: false,
    webhookSecret: 'wh-secret',
    envVarRoutesDeps: {
      adminToken: ADMIN_TOKEN,
      resolveEncryptionKey: () => keyBytes,
      listRepoEnvVars: async (repoId) => (repoId === REPO_ID ? toMetadataList() : null),
      upsertRepoEnvVars: async (repoId, variables: readonly RepoEnvVarInput[], encKey) => {
        assert.deepEqual(encKey, keyBytes);
        if (repoId !== REPO_ID) return null;
        if (variables.some((v) => v.key === 'OVER_CAP')) {
          throw new RepoEnvLimitExceededError(100);
        }
        const now = '2026-12-25T00:00:00.000Z';
        for (const v of variables) {
          store.set(v.key, { value: v.value, isBuildArg: v.isBuildArg, updatedAt: now });
        }
        return toMetadataList();
      },
      deleteRepoEnvVar: async (repoId, key) => {
        if (repoId !== REPO_ID) return { repoFound: false, deleted: false };
        return { repoFound: true, deleted: store.delete(key) };
      },
    },
  });

  try {
    // 1. Missing/invalid bearer token -> 401
    const unauth = await app.inject({
      method: 'GET',
      url: `/api/repositories/${REPO_ID}/env`,
    });
    assert.equal(unauth.statusCode, 401);
    assert.equal(unauth.headers['www-authenticate'], 'Bearer');

    const badToken = await app.inject({
      method: 'GET',
      url: `/api/repositories/${REPO_ID}/env`,
      headers: { authorization: 'Bearer wrong-token' },
    });
    assert.equal(badToken.statusCode, 401);

    // 2. Invalid repository UUID -> 400
    const badUuid = await app.inject({
      method: 'GET',
      url: '/api/repositories/not-a-uuid/env',
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    assert.equal(badUuid.statusCode, 400);

    // 3. Reserved key (`LD_PRELOAD`, `REAPD_PREVIEW`) -> 400
    for (const reservedKey of ['LD_PRELOAD', 'PATH', 'NODE_OPTIONS', 'REAPD_PREVIEW']) {
      const badKey = await app.inject({
        method: 'PUT',
        url: `/api/repositories/${REPO_ID}/env`,
        headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
        payload: { key: reservedKey, value: 'malicious' },
      });
      assert.equal(badKey.statusCode, 400);
    }

    // 4. Valid batch PUT -> 200 with metadata ONLY (zero plaintext leakage)
    const putRes = await app.inject({
      method: 'PUT',
      url: `/api/repositories/${REPO_ID}/env`,
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
      payload: {
        variables: [
          { key: 'DATABASE_URL', value: 'postgres://u:super_secret_pw@db:5432/app' },
          { key: 'BUILD_TOKEN', value: 'npm_secret_token_999', isBuildArg: true },
        ],
      },
    });
    assert.equal(putRes.statusCode, 200);
    assert.ok(!putRes.body.includes('super_secret_pw'));
    assert.ok(!putRes.body.includes('npm_secret_token_999'));
    const putBody = putRes.json<{ repoId: string; variables: RepoEnvVarMetadata[] }>();
    assert.equal(putBody.repoId, REPO_ID);
    assert.deepEqual(putBody.variables, [
      { key: 'BUILD_TOKEN', isBuildArg: true, updatedAt: '2026-12-25T00:00:00.000Z' },
      { key: 'DATABASE_URL', isBuildArg: false, updatedAt: '2026-12-25T00:00:00.000Z' },
    ]);

    // 5. GET returns metadata only; 404 on unknown repo
    const getRes = await app.inject({
      method: 'GET',
      url: `/api/repositories/${REPO_ID}/env`,
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    assert.equal(getRes.statusCode, 200);
    assert.ok(!getRes.body.includes('super_secret_pw'));

    const missingRepo = await app.inject({
      method: 'GET',
      url: `/api/repositories/${MISSING_REPO_ID}/env`,
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    assert.equal(missingRepo.statusCode, 404);

    // 6. Per-repo variable cap -> 422
    const overCap = await app.inject({
      method: 'PUT',
      url: `/api/repositories/${REPO_ID}/env`,
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
      payload: { key: 'OVER_CAP', value: 'x' },
    });
    assert.equal(overCap.statusCode, 422);

    // 7. DELETE existing -> 200; DELETE missing -> 404
    const delOk = await app.inject({
      method: 'DELETE',
      url: `/api/repositories/${REPO_ID}/env/BUILD_TOKEN`,
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    assert.equal(delOk.statusCode, 200);

    const delMissing = await app.inject({
      method: 'DELETE',
      url: `/api/repositories/${REPO_ID}/env/BUILD_TOKEN`,
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    assert.equal(delMissing.statusCode, 404);
  } finally {
    await app.close();
  }
});

void test('env routes return 503 when REAPD_ADMIN_TOKEN or REAPD_ENV_ENCRYPTION_KEY is unconfigured', async () => {
  const disabledApp = await buildApp({
    logger: false,
    envVarRoutesDeps: {
      adminToken: '',
    },
  });
  try {
    const res = await disabledApp.inject({
      method: 'GET',
      url: `/api/repositories/${REPO_ID}/env`,
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    assert.equal(res.statusCode, 503);
  } finally {
    await disabledApp.close();
  }

  const missingKeyApp = await buildApp({
    logger: false,
    envVarRoutesDeps: {
      adminToken: ADMIN_TOKEN,
      resolveEncryptionKey: () => {
        throw new EnvEncryptionConfigError('REAPD_ENV_ENCRYPTION_KEY is not configured');
      },
    },
  });
  try {
    const res = await missingKeyApp.inject({
      method: 'PUT',
      url: `/api/repositories/${REPO_ID}/env`,
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
      payload: { key: 'API_KEY', value: 'secret' },
    });
    assert.equal(res.statusCode, 503);
  } finally {
    await missingKeyApp.close();
  }
});
