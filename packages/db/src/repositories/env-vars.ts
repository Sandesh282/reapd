// packages/db/src/repositories/env-vars.ts
// Encrypted repository environment variable storage & retrieval (#32).
//
// Design invariants:
//   1. `upsertRepositoryEnvVars` locks the parent `repositories` row (`FOR UPDATE`) so concurrent
//      `PUT` requests serialize cleanly and cannot exceed `MAX_ENV_VARS_PER_REPO`.
//   2. `listRepositoryEnvVarMetadata` selects ONLY `(key, is_build_arg, updated_at)` — ciphertext,
//      IV, and authTag never leave PostgreSQL on metadata reads.
//   3. `getDecryptedRepositoryEnvVars` short-circuits immediately when a repository has 0 configured
//      rows so repositories without custom env vars never require `REAPD_ENV_ENCRYPTION_KEY` to build.
//   4. `BYTEA` columns are written with `decode(hex, 'hex')` and read with `encode(col, 'hex')`
//      for deterministic binary round-trips across Drizzle / postgres-js drivers.

import { sql } from 'drizzle-orm';
import {
  isReservedEnvVarKey,
  MAX_ENV_VARS_PER_REPO,
  type RepoEnvVarInput,
  type RepoEnvVarMetadata,
} from '@reapd/types';
import type { DrizzleClient } from '../client.js';
import {
  decryptRepoEnvValue,
  encryptRepoEnvValue,
} from '../crypto/env-crypto.js';

export class RepoEnvLimitExceededError extends Error {
  constructor(limit: number = MAX_ENV_VARS_PER_REPO) {
    super(`Repository cannot exceed ${limit} environment variables`);
    this.name = 'RepoEnvLimitExceededError';
  }
}

export interface DecryptedRepoEnvVar {
  key: string;
  value: string;
  isBuildArg: boolean;
}

function toIsoTimestamp(val: Date | string): string {
  return val instanceof Date ? val.toISOString() : new Date(val).toISOString();
}

/**
 * Atomically encrypts and upserts one or more environment variables for `repoId`,
 * returning the updated full metadata list for the repository (ordered by `key`),
 * or `null` if the repository does not exist.
 */
export async function upsertRepositoryEnvVars(
  db: DrizzleClient,
  params: {
    repoId: string;
    variables: readonly RepoEnvVarInput[];
    encryptionKey: Buffer;
    maxVarsPerRepo?: number;
  },
): Promise<RepoEnvVarMetadata[] | null> {
  const { repoId, variables, encryptionKey } = params;
  const maxVars = params.maxVarsPerRepo ?? MAX_ENV_VARS_PER_REPO;

  for (const item of variables) {
    if (isReservedEnvVarKey(item.key)) {
      throw new Error(`Reserved environment variable key "${item.key}" cannot be configured`);
    }
  }

  return db.transaction(async (tx) => {
    const repoRows = await tx.execute<{ id: string }>(sql`
      SELECT id
      FROM repositories
      WHERE id = ${repoId}
      FOR UPDATE
    `);
    if (repoRows.length === 0) {
      return null;
    }

    const existingRows = await tx.execute<{ key: string }>(sql`
      SELECT key
      FROM repository_env_vars
      WHERE repo_id = ${repoId}
    `);
    const mergedKeys = new Set(existingRows.map((r) => r.key));
    for (const item of variables) {
      mergedKeys.add(item.key);
    }
    if (mergedKeys.size > maxVars) {
      throw new RepoEnvLimitExceededError(maxVars);
    }

    for (const item of variables) {
      const encrypted = encryptRepoEnvValue({
        keyBytes: encryptionKey,
        repoId,
        envKey: item.key,
        plaintext: item.value,
      });

      const encHex = encrypted.encryptedValue.toString('hex');
      const ivHex = encrypted.iv.toString('hex');
      const tagHex = encrypted.authTag.toString('hex');

      await tx.execute(sql`
        INSERT INTO repository_env_vars (
          repo_id, key, encrypted_value, iv, auth_tag, is_build_arg, updated_at
        )
        VALUES (
          ${repoId},
          ${item.key},
          decode(${encHex}, 'hex'),
          decode(${ivHex}, 'hex'),
          decode(${tagHex}, 'hex'),
          ${item.isBuildArg},
          NOW()
        )
        ON CONFLICT (repo_id, key) DO UPDATE
          SET encrypted_value = EXCLUDED.encrypted_value,
              iv              = EXCLUDED.iv,
              auth_tag        = EXCLUDED.auth_tag,
              is_build_arg    = EXCLUDED.is_build_arg,
              updated_at      = NOW()
      `);
    }

    const allMeta = await tx.execute<{
      key: string;
      is_build_arg: boolean;
      updated_at: Date | string;
    }>(sql`
      SELECT key, is_build_arg, updated_at
      FROM repository_env_vars
      WHERE repo_id = ${repoId}
      ORDER BY key ASC
    `);

    return allMeta.map((row) => ({
      key: row.key,
      isBuildArg: Boolean(row.is_build_arg),
      updatedAt: toIsoTimestamp(row.updated_at),
    }));
  });
}

/**
 * Lists metadata (`key`, `isBuildArg`, `updatedAt`) for all environment variables configured
 * on `repoId`, or returns `null` if the repository does not exist.
 */
export async function listRepositoryEnvVarMetadata(
  db: DrizzleClient,
  repoId: string,
): Promise<RepoEnvVarMetadata[] | null> {
  const repoRows = await db.execute<{ id: string }>(sql`
    SELECT id FROM repositories WHERE id = ${repoId} LIMIT 1
  `);
  if (repoRows.length === 0) {
    return null;
  }

  const rows = await db.execute<{
    key: string;
    is_build_arg: boolean;
    updated_at: Date | string;
  }>(sql`
    SELECT key, is_build_arg, updated_at
    FROM repository_env_vars
    WHERE repo_id = ${repoId}
    ORDER BY key ASC
  `);

  return rows.map((row) => ({
    key: row.key,
    isBuildArg: Boolean(row.is_build_arg),
    updatedAt: toIsoTimestamp(row.updated_at),
  }));
}

/**
 * Deletes a single environment variable `(repoId, key)`.
 * Returns `{ repoFound: false, deleted: false }` when `repoId` does not exist.
 */
export async function deleteRepositoryEnvVar(
  db: DrizzleClient,
  params: { repoId: string; key: string },
): Promise<{ repoFound: boolean; deleted: boolean }> {
  const { repoId, key } = params;
  return db.transaction(async (tx) => {
    const repoRows = await tx.execute<{ id: string }>(sql`
      SELECT id FROM repositories WHERE id = ${repoId} LIMIT 1
    `);
    if (repoRows.length === 0) {
      return { repoFound: false, deleted: false };
    }

    const deleted = await tx.execute<{ id: string }>(sql`
      DELETE FROM repository_env_vars
      WHERE repo_id = ${repoId} AND key = ${key}
      RETURNING id
    `);
    return { repoFound: true, deleted: deleted.length > 0 };
  });
}

/**
 * Reads and decrypts all environment variables configured for `repoId` (ordered by `key`).
 * `resolveEncryptionKey` is invoked lazily ONLY when at least one row exists so repositories
 * without stored secrets continue building without `REAPD_ENV_ENCRYPTION_KEY`.
 */
export async function getDecryptedRepositoryEnvVars(
  db: DrizzleClient,
  params: {
    repoId: string;
    resolveEncryptionKey: () => Buffer;
  },
): Promise<DecryptedRepoEnvVar[]> {
  const rows = await db.execute<{
    key: string;
    encrypted_hex: string;
    iv_hex: string;
    auth_tag_hex: string;
    is_build_arg: boolean;
  }>(sql`
    SELECT
      key,
      encode(encrypted_value, 'hex') AS encrypted_hex,
      encode(iv, 'hex')              AS iv_hex,
      encode(auth_tag, 'hex')        AS auth_tag_hex,
      is_build_arg
    FROM repository_env_vars
    WHERE repo_id = ${params.repoId}
    ORDER BY key ASC
  `);

  if (rows.length === 0) {
    return [];
  }

  const keyBytes = params.resolveEncryptionKey();

  return rows.map((row) => {
    if (isReservedEnvVarKey(row.key)) {
      throw new Error(`Refusing to load reserved environment variable key "${row.key}" from database`);
    }
    const value = decryptRepoEnvValue({
      keyBytes,
      repoId: params.repoId,
      envKey: row.key,
      encryptedValue: Buffer.from(row.encrypted_hex, 'hex'),
      iv: Buffer.from(row.iv_hex, 'hex'),
      authTag: Buffer.from(row.auth_tag_hex, 'hex'),
    });
    return {
      key: row.key,
      value,
      isBuildArg: Boolean(row.is_build_arg),
    };
  });
}
