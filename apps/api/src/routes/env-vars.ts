// apps/api/src/routes/env-vars.ts
// Operator-authenticated per-repository preview environment variable routes (#32):
//   GET    /api/repositories/:id/env       → Lists metadata (`key`, `isBuildArg`, `updatedAt`) only
//   PUT    /api/repositories/:id/env       → Encrypts (AES-256-GCM) and upserts 1..100 env vars
//   DELETE /api/repositories/:id/env/:key  → Removes a single env var
//
// Architectural boundary: delegates all SQL and AES-256-GCM storage to `@reapd/db`.

import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  db as defaultDb,
  deleteRepositoryEnvVar as defaultDeleteRepositoryEnvVar,
  EnvEncryptionConfigError,
  listRepositoryEnvVarMetadata as defaultListRepositoryEnvVarMetadata,
  parseEnvEncryptionKey,
  RepoEnvLimitExceededError,
  upsertRepositoryEnvVars as defaultUpsertRepositoryEnvVars,
} from '@reapd/db';
import {
  type RepoEnvVarInput,
  type RepoEnvVarMetadata,
  UpsertRepoEnvVarsRequestSchema,
} from '@reapd/types';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const POSIX_KEY_SYNTAX_REGEX = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

export interface EnvVarRoutesDeps {
  /** Override admin bearer token (defaults to `process.env.REAPD_ADMIN_TOKEN`) */
  adminToken?: string;
  /** Override encryption key resolver (defaults to `parseEnvEncryptionKey(process.env.REAPD_ENV_ENCRYPTION_KEY)`) */
  resolveEncryptionKey?: () => Buffer;
  listRepoEnvVars?: (repoId: string) => Promise<RepoEnvVarMetadata[] | null>;
  upsertRepoEnvVars?: (
    repoId: string,
    variables: readonly RepoEnvVarInput[],
    encryptionKey: Buffer,
  ) => Promise<RepoEnvVarMetadata[] | null>;
  deleteRepoEnvVar?: (
    repoId: string,
    key: string,
  ) => Promise<{ repoFound: boolean; deleted: boolean }>;
}

export function isAdminTokenConfigured(raw: string | undefined): raw is string {
  const trimmed = raw?.trim() ?? '';
  return trimmed.length > 0 && !trimmed.includes('change-me');
}

/**
 * Verifies `Authorization: Bearer <token>` against `configuredToken` in constant time.
 * Hashes both inputs with SHA-256 before `timingSafeEqual` so neither character prefixes
 * nor the configured token's byte length leak through timing differences.
 */
export function verifyAdminBearerToken(
  authHeader: string | undefined,
  configuredToken: string,
): boolean {
  if (!isAdminTokenConfigured(configuredToken) || !authHeader) {
    return false;
  }
  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  const candidate = match?.[1];
  if (!candidate) {
    return false;
  }
  const expectedHash = createHash('sha256').update(configuredToken.trim(), 'utf8').digest();
  const actualHash = createHash('sha256').update(candidate, 'utf8').digest();
  return timingSafeEqual(expectedHash, actualHash);
}

export async function registerEnvVarRoutes(
  app: FastifyInstance,
  deps?: EnvVarRoutesDeps,
): Promise<void> {
  const getConfiguredAdminToken = (): string | undefined =>
    deps?.adminToken !== undefined ? deps.adminToken : process.env['REAPD_ADMIN_TOKEN'];

  const resolveEncryptionKey =
    deps?.resolveEncryptionKey ?? (() => parseEnvEncryptionKey(process.env['REAPD_ENV_ENCRYPTION_KEY']));

  const listRepoEnvVars =
    deps?.listRepoEnvVars ?? ((repoId: string) => defaultListRepositoryEnvVarMetadata(defaultDb, repoId));

  const upsertRepoEnvVars =
    deps?.upsertRepoEnvVars ??
    ((repoId: string, variables: readonly RepoEnvVarInput[], encryptionKey: Buffer) =>
      defaultUpsertRepositoryEnvVars(defaultDb, { repoId, variables, encryptionKey }));

  const deleteRepoEnvVar =
    deps?.deleteRepoEnvVar ??
    ((repoId: string, key: string) => defaultDeleteRepositoryEnvVar(defaultDb, { repoId, key }));

  async function enforceAdminAuth(req: FastifyRequest, reply: FastifyReply): Promise<boolean> {
    const adminToken = getConfiguredAdminToken();
    if (!isAdminTokenConfigured(adminToken)) {
      await reply.status(503).send({
        error: 'Repository environment management is disabled (REAPD_ADMIN_TOKEN is not configured)',
      });
      return false;
    }

    const authHeader = req.headers['authorization'];
    const headerStr = Array.isArray(authHeader) ? authHeader[0] : authHeader;
    if (!verifyAdminBearerToken(headerStr, adminToken)) {
      await reply
        .header('WWW-Authenticate', 'Bearer')
        .status(401)
        .send({ error: 'Invalid or missing operator bearer token' });
      return false;
    }
    return true;
  }

  app.get('/api/repositories/:id/env', async (req, reply) => {
    if (!(await enforceAdminAuth(req, reply))) return;

    const { id } = req.params as { id: string };
    if (!UUID_REGEX.test(id)) {
      return reply.status(400).send({ error: 'Invalid repository ID (expected UUID)' });
    }

    const variables = await listRepoEnvVars(id);
    if (variables === null) {
      return reply.status(404).send({ error: 'Repository not found' });
    }

    return reply.send({ repoId: id, variables });
  });

  app.put('/api/repositories/:id/env', async (req, reply) => {
    if (!(await enforceAdminAuth(req, reply))) return;

    const { id } = req.params as { id: string };
    if (!UUID_REGEX.test(id)) {
      return reply.status(400).send({ error: 'Invalid repository ID (expected UUID)' });
    }

    const parsed = UpsertRepoEnvVarsRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      const details = parsed.error.issues
        .slice(0, 5)
        .map((issue) => {
          const p = issue.path.length > 0 ? issue.path.join('.') : 'body';
          return `${p}: ${issue.message}`;
        })
        .join('; ');
      return reply.status(400).send({ error: `Invalid request payload: ${details}` });
    }

    let keyBytes: Buffer;
    try {
      keyBytes = resolveEncryptionKey();
    } catch (err) {
      if (err instanceof EnvEncryptionConfigError) {
        return reply.status(503).send({ error: err.message });
      }
      throw err;
    }

    try {
      const updated = await upsertRepoEnvVars(id, parsed.data, keyBytes);
      if (updated === null) {
        return reply.status(404).send({ error: 'Repository not found' });
      }
      return reply.send({ repoId: id, variables: updated });
    } catch (err) {
      if (err instanceof RepoEnvLimitExceededError) {
        return reply.status(422).send({ error: err.message });
      }
      throw err;
    }
  });

  app.delete('/api/repositories/:id/env/:key', async (req, reply) => {
    if (!(await enforceAdminAuth(req, reply))) return;

    const { id, key } = req.params as { id: string; key: string };
    if (!UUID_REGEX.test(id)) {
      return reply.status(400).send({ error: 'Invalid repository ID (expected UUID)' });
    }
    if (!POSIX_KEY_SYNTAX_REGEX.test(key)) {
      return reply.status(400).send({ error: 'Invalid environment variable key syntax' });
    }

    const res = await deleteRepoEnvVar(id, key);
    if (!res.repoFound) {
      return reply.status(404).send({ error: 'Repository not found' });
    }
    if (!res.deleted) {
      return reply.status(404).send({ error: `Environment variable "${key}" not found` });
    }

    return reply.send({ repoId: id, key, deleted: true });
  });
}
