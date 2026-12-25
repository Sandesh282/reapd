// packages/db/src/repositories/env-vars.test.ts
// PostgreSQL 17 integration tests for `repository_env_vars` (`upsertRepositoryEnvVars`,
// `listRepositoryEnvVarMetadata`, `getDecryptedRepositoryEnvVars`, `deleteRepositoryEnvVar`,
// AAD cross-repository transplant rejection, and `ON DELETE CASCADE`).

import assert from 'node:assert/strict';
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import test from 'node:test';
import { sql } from 'drizzle-orm';
import { closeDb, db } from '../client.js';
import {
  deleteRepositoryEnvVar,
  getDecryptedRepositoryEnvVars,
  listRepositoryEnvVarMetadata,
  RepoEnvLimitExceededError,
  upsertRepositoryEnvVars,
} from './env-vars.js';
import { upsertRepository } from './webhook.js';

async function isPostgresReachable(): Promise<boolean> {
  try {
    await db.execute(sql`SELECT 1`);
    return true;
  } catch (err) {
    const e = err as { code?: string; errno?: string; cause?: { code?: string } };
    const code = e.code ?? e.cause?.code ?? e.errno;
    const unreachable = new Set([
      'ECONNREFUSED',
      'ETIMEDOUT',
      'ENOTFOUND',
      'EHOSTUNREACH',
      'CONNECT_TIMEOUT',
    ]);
    if (code && unreachable.has(code)) return false;
    if (
      err instanceof AggregateError &&
      err.errors.every((x) => unreachable.has((x as { code?: string }).code ?? ''))
    ) {
      return false;
    }
    throw err;
  }
}

void test('repository_env_vars: AES-256-GCM at-rest storage, metadata-only listing, AAD binding, cap, and cascade delete', async (t) => {
  if (!(await isPostgresReachable())) {
    if (process.env['CI']) {
      assert.fail('PostgreSQL is unreachable in CI — refusing to skip DB integration tests');
    }
    t.skip('PostgreSQL is not reachable in this environment');
    return;
  }

  const ghRepoIdA = randomInt(900_000, 949_999);
  const ghRepoIdB = randomInt(950_000, 999_999);
  const keyBytes = randomBytes(32);

  try {
    const repoA = await upsertRepository(db, {
      githubRepoId: ghRepoIdA,
      owner: 'Sandesh282',
      name: 'reapd-env-a',
      installationId: 88801,
    });
    const repoB = await upsertRepository(db, {
      githubRepoId: ghRepoIdB,
      owner: 'Sandesh282',
      name: 'reapd-env-b',
      installationId: 88802,
    });

    // Unknown repo returns null
    const unknownRepoId = randomUUID();
    assert.equal(await listRepositoryEnvVarMetadata(db, unknownRepoId), null);
    assert.equal(
      await upsertRepositoryEnvVars(db, {
        repoId: unknownRepoId,
        variables: [{ key: 'FOO', value: 'bar', isBuildArg: false }],
        encryptionKey: keyBytes,
      }),
      null,
    );

    // Empty repo does NOT invoke resolveEncryptionKey
    const emptyVars = await getDecryptedRepositoryEnvVars(db, {
      repoId: repoA.id,
      resolveEncryptionKey: () => {
        throw new Error('should not be called when 0 env vars exist');
      },
    });
    assert.deepEqual(emptyVars, []);

    // Upsert 2 secrets on Repo A
    const secretDbUrl = 'postgresql://app:top_secret_pw_123@db.example:5432/prod';
    const secretBuildToken = 'npm_build_secret_token_987654';
    const meta = await upsertRepositoryEnvVars(db, {
      repoId: repoA.id,
      variables: [
        { key: 'DATABASE_URL', value: secretDbUrl, isBuildArg: false },
        { key: 'NPM_TOKEN', value: secretBuildToken, isBuildArg: true },
      ],
      encryptionKey: keyBytes,
    });
    assert.ok(meta);
    assert.deepEqual(
      meta.map((m) => ({ key: m.key, isBuildArg: m.isBuildArg })),
      [
        { key: 'DATABASE_URL', isBuildArg: false },
        { key: 'NPM_TOKEN', isBuildArg: true },
      ],
    );
    assert.ok(!JSON.stringify(meta).includes('top_secret_pw_123'));

    // Verify raw BYTEA in Postgres does NOT contain plaintext
    const rawRows = await db.execute<{ raw_hex: string }>(sql`
      SELECT encode(encrypted_value, 'hex') AS raw_hex
      FROM repository_env_vars
      WHERE repo_id = ${repoA.id}
    `);
    assert.equal(rawRows.length, 2);
    for (const r of rawRows) {
      const asText = Buffer.from(r.raw_hex, 'hex').toString('utf8');
      assert.ok(!asText.includes('top_secret_pw_123'));
      assert.ok(!asText.includes('npm_build_secret_token_987654'));
    }

    // Decrypt round-trip
    const decrypted = await getDecryptedRepositoryEnvVars(db, {
      repoId: repoA.id,
      resolveEncryptionKey: () => keyBytes,
    });
    assert.deepEqual(decrypted, [
      { key: 'DATABASE_URL', value: secretDbUrl, isBuildArg: false },
      { key: 'NPM_TOKEN', value: secretBuildToken, isBuildArg: true },
    ]);

    // Update existing key in-place
    await upsertRepositoryEnvVars(db, {
      repoId: repoA.id,
      variables: [{ key: 'DATABASE_URL', value: 'postgresql://updated', isBuildArg: true }],
      encryptionKey: keyBytes,
    });
    const afterUpdate = await getDecryptedRepositoryEnvVars(db, {
      repoId: repoA.id,
      resolveEncryptionKey: () => keyBytes,
    });
    assert.equal(afterUpdate[0]?.value, 'postgresql://updated');
    assert.equal(afterUpdate[0]?.isBuildArg, true);

    // Cap enforcement (`maxVarsPerRepo: 2`)
    await assert.rejects(
      () =>
        upsertRepositoryEnvVars(db, {
          repoId: repoA.id,
          variables: [{ key: 'THIRD_VAR', value: 'val', isBuildArg: false }],
          encryptionKey: keyBytes,
          maxVarsPerRepo: 2,
        }),
      (err: unknown) => err instanceof RepoEnvLimitExceededError,
    );

    // Cross-repo ciphertext transplant in DB MUST fail GCM AAD verification
    await db.execute(sql`
      INSERT INTO repository_env_vars (repo_id, key, encrypted_value, iv, auth_tag, is_build_arg)
      SELECT ${repoB.id}, key, encrypted_value, iv, auth_tag, is_build_arg
      FROM repository_env_vars
      WHERE repo_id = ${repoA.id} AND key = 'NPM_TOKEN'
    `);
    await assert.rejects(() =>
      getDecryptedRepositoryEnvVars(db, {
        repoId: repoB.id,
        resolveEncryptionKey: () => keyBytes,
      }),
    );

    // Delete single var
    const delRes = await deleteRepositoryEnvVar(db, { repoId: repoA.id, key: 'NPM_TOKEN' });
    assert.deepEqual(delRes, { repoFound: true, deleted: true });
    const delAgain = await deleteRepositoryEnvVar(db, { repoId: repoA.id, key: 'NPM_TOKEN' });
    assert.deepEqual(delAgain, { repoFound: true, deleted: false });

    // Deleting repository cascades to repository_env_vars
    await db.execute(sql`DELETE FROM repositories WHERE id = ${repoA.id}`);
    const remaining = await db.execute<{ cnt: string }>(sql`
      SELECT COUNT(*)::text AS cnt FROM repository_env_vars WHERE repo_id = ${repoA.id}
    `);
    assert.equal(remaining[0]?.cnt, '0');
  } finally {
    await db
      .execute(sql`DELETE FROM repositories WHERE github_repo_id IN (${ghRepoIdA}, ${ghRepoIdB})`)
      .catch(() => {});
    await closeDb().catch(() => {});
  }
});
