// packages/types/src/schemas/env-vars.ts
// Pure Zod schemas and reserved-key policy for per-repository preview environment variables (#32).
// Zero I/O dependencies (Domain Layer invariant).

import { z } from 'zod';

export const MAX_ENV_VAR_KEY_LENGTH = 128;
export const MAX_ENV_VAR_VALUE_LENGTH = 16_384;
export const MAX_ENV_VARS_PER_REPO = 100;

const POSIX_ENV_KEY_REGEX = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/**
 * Dangerous runtime/linker/toolchain keys and internal platform prefixes that user-configured
 * repository environment variables must never override.
 */
export const RESERVED_ENV_VAR_KEYS: ReadonlySet<string> = new Set([
  'PATH',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'LD_AUDIT',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'NODE_OPTIONS',
  'NODE_EXTRA_CA_CERTS',
  'NODE_PATH',
  'DOCKER_HOST',
  'DOCKER_CONFIG',
  'DOCKER_BUILDKIT',
  'HOME',
  'USER',
  'SHELL',
  'TMPDIR',
  'IFS',
  'BASH_ENV',
  'ENV',
  'PROMPT_COMMAND',
  'PYTHONPATH',
  'PYTHONSTARTUP',
  'RUBYOPT',
  'JAVA_TOOL_OPTIONS',
  '_JAVA_OPTIONS',
]);

export const RESERVED_ENV_VAR_PREFIXES = [
  'REAPD_',
  'BUILDKIT_',
  'BUILDX_',
  'DOCKER_',
] as const;

/**
 * Returns true if `key` (case-insensitive) is reserved by the OS/runtime or the
 * `REAPD_*`, `BUILDKIT_*`, `BUILDX_*`, or `DOCKER_*` platform prefixes.
 */
export function isReservedEnvVarKey(key: string): boolean {
  const upper = key.trim().toUpperCase();
  return (
    RESERVED_ENV_VAR_PREFIXES.some((prefix) => upper.startsWith(prefix)) ||
    RESERVED_ENV_VAR_KEYS.has(upper)
  );
}

export const RepoEnvVarKeySchema = z
  .string()
  .min(1)
  .max(MAX_ENV_VAR_KEY_LENGTH)
  .regex(
    POSIX_ENV_KEY_REGEX,
    'Must be a valid POSIX identifier ([A-Za-z_][A-Za-z0-9_]*, max 128 chars)',
  )
  .refine((key) => !isReservedEnvVarKey(key), {
    message:
      'Key is reserved by the runtime/system (e.g. PATH, LD_PRELOAD, NODE_OPTIONS) or uses a reserved prefix (REAPD_*, BUILDKIT_*, BUILDX_*, DOCKER_*)',
  });

/**
 * All repository env vars share one encrypted table (no separate secret-vs-plain flag), so
 * short config values like `PORT=8080` or `DEBUG=1` are accepted; values shorter than 8
 * characters are intentionally not masked in build/runtime logs.
 */
export const RepoEnvVarValueSchema = z
  .string()
  .max(MAX_ENV_VAR_VALUE_LENGTH)
  .refine((val) => !val.includes('\0'), {
    message: 'Environment variable value must not contain NUL bytes',
  });

export const RepoEnvVarInputSchema = z
  .object({
    key: RepoEnvVarKeySchema,
    value: RepoEnvVarValueSchema,
    isBuildArg: z.boolean().optional().default(false),
  })
  .strict();

export type RepoEnvVarInput = z.output<typeof RepoEnvVarInputSchema>;

const RepoEnvVarBatchObjectSchema = z
  .object({
    variables: z
      .array(RepoEnvVarInputSchema)
      .min(1)
      .max(MAX_ENV_VARS_PER_REPO)
      .superRefine((items, ctx) => {
        const seen = new Set<string>();
        for (let i = 0; i < items.length; i += 1) {
          const k = items[i]!.key;
          if (seen.has(k)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: [i, 'key'],
              message: `Duplicate environment variable key "${k}" in request payload`,
            });
          }
          seen.add(k);
        }
      }),
  })
  .strict();

/**
 * Request body for `PUT /api/repositories/:id/env`.
 * Accepts either a single `{ key, value, isBuildArg? }` object or `{ variables: [...] }`
 * and normalizes both to a non-empty `RepoEnvVarInput[]` array.
 */
export const UpsertRepoEnvVarsRequestSchema = z
  .union([RepoEnvVarInputSchema, RepoEnvVarBatchObjectSchema])
  .transform((payload): RepoEnvVarInput[] =>
    'variables' in payload ? payload.variables : [payload],
  );

export const RepoEnvVarMetadataSchema = z.object({
  key: z.string(),
  isBuildArg: z.boolean(),
  updatedAt: z.string(),
});

export type RepoEnvVarMetadata = z.infer<typeof RepoEnvVarMetadataSchema>;
