// packages/types/src/schemas/reapd-config.ts
// Pure Zod schema and host-ceiling clamping for per-repository `reapd.json` manifests.
// Zero I/O dependencies (Domain Layer invariant).

import { z } from 'zod';

// ── Defaults & Safe Bounds ────────────────────────────────────────────────────

export const REAPD_DEFAULT_CONTEXT = '.';
export const REAPD_DEFAULT_PORT = 3000;
export const REAPD_DEFAULT_HEALTH_PATH = '/health';
export const REAPD_DEFAULT_HEALTH_TIMEOUT_SEC = 30;
export const REAPD_DEFAULT_BUILD_TIMEOUT_SEC = 300;
export const REAPD_DEFAULT_MEMORY_MB = 512;
export const REAPD_DEFAULT_CPUS = 0.5;
export const REAPD_DEFAULT_PIDS = 100;
export const REAPD_DEFAULT_SMOKE_PATH = '/';

export const REAPD_MIN_MEMORY_MB = 64;
export const REAPD_MIN_CPUS = 0.1;
export const REAPD_MIN_PIDS = 16;
export const REAPD_MIN_BUILD_TIMEOUT_SEC = 10;
export const REAPD_MIN_HEALTH_TIMEOUT_SEC = 5;
export const REAPD_DEFAULT_STUCK_BUILD_MINUTES = 20;
/** Margin reserved inside the reconciler stuck-build window for clone + health + smoke phases */
export const REAPD_BUILD_TIMEOUT_MARGIN_SEC = 180;

const BYTES_PER_MB = 1024 * 1024;
const NANOCPUS_PER_CPU = 1_000_000_000;
const MAX_PATH_LENGTH = 256;

export interface ReapdHostCeilings {
  maxMemoryMb: number;
  maxCpus: number;
  maxPids: number;
  maxBuildTimeoutSec: number;
  maxHealthTimeoutSec: number;
}

export const DEFAULT_REAPD_HOST_CEILINGS: Readonly<ReapdHostCeilings> = Object.freeze({
  maxMemoryMb: 2048,
  maxCpus: 2,
  maxPids: 512,
  maxBuildTimeoutSec: 900,
  maxHealthTimeoutSec: 120,
});

// ── Field Schemas ─────────────────────────────────────────────────────────────

/**
 * Validates a repository-relative file or directory path:
 *   - No leading `/` or `~` (no absolute or home-relative paths)
 *   - No backslashes or control characters (`\0`..`\x1f`)
 *   - No `..` traversal segments
 *   - Normalizes redundant `/` and leading `./` (preserving `'.'` for root context)
 */
function normalizeSafeRepoRelativePath(raw: string, allowDotRoot: boolean): string | null {
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_PATH_LENGTH ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('~') ||
    // eslint-disable-next-line no-control-regex
    /[\x00-\x1f\\]/.test(trimmed)
  ) {
    return null;
  }

  const segments = trimmed.split('/');
  const normalized: string[] = [];

  for (const seg of segments) {
    if (seg === '' || seg === '.') {
      continue;
    }
    if (seg === '..') {
      return null;
    }
    normalized.push(seg);
  }

  if (normalized.length === 0) {
    return allowDotRoot ? '.' : null;
  }

  return normalized.join('/');
}

const RelativeFilePathSchema = z
  .string()
  .max(MAX_PATH_LENGTH)
  .transform((val, ctx) => {
    const clean = normalizeSafeRepoRelativePath(val, false);
    if (clean === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Must be a safe repository-relative file path without ".." or leading "/"',
      });
      return z.NEVER;
    }
    return clean;
  });

const RelativeContextPathSchema = z
  .string()
  .max(MAX_PATH_LENGTH)
  .transform((val, ctx) => {
    const clean = normalizeSafeRepoRelativePath(val, true);
    if (clean === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Must be a safe repository-relative directory path without ".." or leading "/"',
      });
      return z.NEVER;
    }
    return clean;
  });

/**
 * Validates an origin-relative HTTP path (e.g. `/health`, `/api/readyz`, `/app`):
 *   - Must begin with a single `/`
 *   - Must NOT begin with `//` or `/\` (prevents protocol-relative cross-origin URL resolution)
 *   - Must contain no whitespace, backslashes, or control characters
 */
const HttpOriginPathSchema = z
  .string()
  .min(1)
  .max(MAX_PATH_LENGTH)
  .refine(
    // eslint-disable-next-line no-control-regex
    (p) => p.startsWith('/') && !p.startsWith('//') && !/[\s\x00-\x1f\\|`<>]/.test(p),
    {
      message:
        'Must start with a single "/" and must not contain whitespace, backslashes, control characters, pipe/backtick/angle brackets, or protocol-relative "//"',
    },
  );

export const ReapdResourcesSchema = z
  .object({
    memoryMb: z.number().int().min(REAPD_MIN_MEMORY_MB).optional(),
    cpus: z.number().finite().min(REAPD_MIN_CPUS).optional(),
    pids: z.number().int().min(REAPD_MIN_PIDS).optional(),
  })
  .strict();

export const ReapdSmokeConfigSchema = z
  .object({
    path: HttpOriginPathSchema.optional(),
  })
  .strict();

export const ReapdConfigSchema = z
  .object({
    $schema: z.string().min(1).max(512).optional(),
    dockerfile: RelativeFilePathSchema.optional(),
    context: RelativeContextPathSchema.optional(),
    port: z.number().int().min(1).max(65535).optional(),
    healthPath: HttpOriginPathSchema.optional(),
    healthTimeoutSec: z.number().int().min(REAPD_MIN_HEALTH_TIMEOUT_SEC).optional(),
    buildTimeoutSec: z.number().int().min(REAPD_MIN_BUILD_TIMEOUT_SEC).optional(),
    resources: ReapdResourcesSchema.optional(),
    smoke: ReapdSmokeConfigSchema.optional(),
  })
  .strict();

export type ReapdConfigInput = z.input<typeof ReapdConfigSchema>;
export type ReapdConfig = z.output<typeof ReapdConfigSchema>;

// ── Resolved Runtime Config & Host Ceiling Clamping ───────────────────────────

export interface ResolvedReapdConfig {
  /** Optional explicit Dockerfile path relative to repository root (e.g. 'docker/Dockerfile.web') */
  dockerfile?: string;
  /** Build context directory relative to repository root (default: '.') */
  context: string;
  /** Internal container HTTP port (default: 3000) */
  port: number;
  /** HTTP readiness probe path starting with '/' (default: '/health') */
  healthPath: string;
  /** Readiness poll deadline in milliseconds (default: 30_000) */
  healthTimeoutMs: number;
  /** BuildKit build deadline in milliseconds (default: 300_000) */
  buildTimeoutMs: number;
  /** Container memory limit in bytes (default: 512 MB) */
  memoryBytes: number;
  /** Container CPU limit in Docker NanoCPUs (1e9 = 1 vCPU; default: 500_000_000) */
  nanoCpus: number;
  /** Container max processes/threads (default: 100) */
  pidsLimit: number;
  /** Playwright smoke check path starting with '/' (default: '/') */
  smokePath: string;
}

export interface ClampedReapdConfigResult {
  config: ResolvedReapdConfig;
  /** Human-readable descriptions of any fields clamped to operator host ceilings */
  clampedFields: string[];
}

function parseCeilingNumber(
  envName: string,
  raw: string | undefined,
  fallback: number,
  floor: number,
  integer: boolean,
): number {
  const trimmed = raw?.trim();
  if (!trimmed) return fallback;
  const parsed = Number(trimmed);
  if (
    !Number.isFinite(parsed) ||
    parsed < floor ||
    (integer && !Number.isInteger(parsed))
  ) {
    throw new Error(
      `Invalid ${envName}="${trimmed}": expected ${integer ? 'an integer' : 'a number'} >= ${floor}`,
    );
  }
  return parsed;
}

/**
 * Parses the reconciler stuck-deployment fence threshold in minutes from environment
 * variables (`REAPD_STUCK_THRESHOLD_MINUTES`, falling back to `REAPD_STUCK_BUILD_MINUTES`).
 * Shared by both the worker ceiling validator and the desired-state reconciler so split-role
 * services agree on the exact phase fence window.
 */
export function parseReapdStuckThresholdMinutes(
  env: Record<string, string | undefined>,
): number {
  const primary = env['REAPD_STUCK_THRESHOLD_MINUTES']?.trim();
  const legacy = env['REAPD_STUCK_BUILD_MINUTES']?.trim();
  const envName = primary
    ? 'REAPD_STUCK_THRESHOLD_MINUTES'
    : legacy
      ? 'REAPD_STUCK_BUILD_MINUTES'
      : null;
  const raw = primary || legacy;
  if (!raw) return REAPD_DEFAULT_STUCK_BUILD_MINUTES;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Invalid ${envName}="${raw}": expected a number > 0`);
  }
  return parsed;
}

/**
 * Parses operator-defined host maximums from an environment map (`REAPD_MAX_*`).
 * Unset or blank variables use `DEFAULT_REAPD_HOST_CEILINGS`; set but invalid values
 * throw immediately so an operator typo (`REAPD_MAX_MEMORY_MB=1G` or `REAPD_MAX_CPUS=0,5`)
 * never silently widens container limits to defaults.
 */
export function parseReapdHostCeilings(
  env: Record<string, string | undefined>,
): ReapdHostCeilings {
  const stuckMinutes = parseReapdStuckThresholdMinutes(env);
  const windowMinusMarginSec = Math.floor(stuckMinutes * 60) - REAPD_BUILD_TIMEOUT_MARGIN_SEC;

  // The reconciler fences BUILDING and STARTING independently using `stuckMinutes`,
  // so both build and health readiness ceilings must fit inside the fence window.
  const parseTimeoutCeiling = (envName: string, fallback: number, floor: number): number => {
    const maxAllowedSec = Math.max(floor, windowMinusMarginSec);
    const raw = env[envName];
    if (!raw?.trim()) {
      return Math.min(fallback, maxAllowedSec);
    }
    const value = parseCeilingNumber(envName, raw, fallback, floor, true);
    if (value > maxAllowedSec) {
      throw new Error(
        `Invalid ${envName}="${raw.trim()}": must not exceed ${maxAllowedSec}s (reconciler stuck-build threshold ${stuckMinutes}m minus ${REAPD_BUILD_TIMEOUT_MARGIN_SEC}s lifecycle margin; raise REAPD_STUCK_THRESHOLD_MINUTES first)`,
      );
    }
    return value;
  };

  return {
    maxMemoryMb: parseCeilingNumber(
      'REAPD_MAX_MEMORY_MB',
      env['REAPD_MAX_MEMORY_MB'],
      DEFAULT_REAPD_HOST_CEILINGS.maxMemoryMb,
      REAPD_MIN_MEMORY_MB,
      true,
    ),
    maxCpus: parseCeilingNumber(
      'REAPD_MAX_CPUS',
      env['REAPD_MAX_CPUS'],
      DEFAULT_REAPD_HOST_CEILINGS.maxCpus,
      REAPD_MIN_CPUS,
      false,
    ),
    maxPids: parseCeilingNumber(
      'REAPD_MAX_PIDS',
      env['REAPD_MAX_PIDS'],
      DEFAULT_REAPD_HOST_CEILINGS.maxPids,
      REAPD_MIN_PIDS,
      true,
    ),
    maxBuildTimeoutSec: parseTimeoutCeiling(
      'REAPD_MAX_BUILD_TIMEOUT_SEC',
      DEFAULT_REAPD_HOST_CEILINGS.maxBuildTimeoutSec,
      REAPD_MIN_BUILD_TIMEOUT_SEC,
    ),
    maxHealthTimeoutSec: parseTimeoutCeiling(
      'REAPD_MAX_HEALTH_TIMEOUT_SEC',
      DEFAULT_REAPD_HOST_CEILINGS.maxHealthTimeoutSec,
      REAPD_MIN_HEALTH_TIMEOUT_SEC,
    ),
  };
}

/**
 * Applies defaults to a validated `ReapdConfig` and clamps every resource and timeout
 * value against operator-configured `hostCeilings` so untrusted PR manifests can never
 * exceed host capacity budgets.
 */
export function clampReapdConfig(
  parsed: ReapdConfig,
  hostCeilings: ReapdHostCeilings = DEFAULT_REAPD_HOST_CEILINGS,
): ClampedReapdConfigResult {
  const clampedFields: string[] = [];

  const effectiveMaxMemoryMb = Math.max(REAPD_MIN_MEMORY_MB, Math.floor(hostCeilings.maxMemoryMb));
  const effectiveMaxCpus = Math.max(REAPD_MIN_CPUS, hostCeilings.maxCpus);
  const effectiveMaxPids = Math.max(REAPD_MIN_PIDS, Math.floor(hostCeilings.maxPids));
  const effectiveMaxBuildSec = Math.max(
    REAPD_MIN_BUILD_TIMEOUT_SEC,
    Math.floor(hostCeilings.maxBuildTimeoutSec),
  );
  const effectiveMaxHealthSec = Math.max(
    REAPD_MIN_HEALTH_TIMEOUT_SEC,
    Math.floor(hostCeilings.maxHealthTimeoutSec),
  );

  const requestedMemoryMb = parsed.resources?.memoryMb ?? Math.min(REAPD_DEFAULT_MEMORY_MB, effectiveMaxMemoryMb);
  let memoryMb = requestedMemoryMb;
  if (memoryMb > effectiveMaxMemoryMb) {
    clampedFields.push(`resources.memoryMb (${memoryMb} -> ${effectiveMaxMemoryMb})`);
    memoryMb = effectiveMaxMemoryMb;
  }

  const requestedCpus = parsed.resources?.cpus ?? Math.min(REAPD_DEFAULT_CPUS, effectiveMaxCpus);
  let cpus = requestedCpus;
  if (cpus > effectiveMaxCpus) {
    clampedFields.push(`resources.cpus (${cpus} -> ${effectiveMaxCpus})`);
    cpus = effectiveMaxCpus;
  }

  const requestedPids = parsed.resources?.pids ?? Math.min(REAPD_DEFAULT_PIDS, effectiveMaxPids);
  let pids = requestedPids;
  if (pids > effectiveMaxPids) {
    clampedFields.push(`resources.pids (${pids} -> ${effectiveMaxPids})`);
    pids = effectiveMaxPids;
  }

  const requestedBuildSec =
    parsed.buildTimeoutSec ?? Math.min(REAPD_DEFAULT_BUILD_TIMEOUT_SEC, effectiveMaxBuildSec);
  let buildTimeoutSec = requestedBuildSec;
  if (buildTimeoutSec > effectiveMaxBuildSec) {
    clampedFields.push(`buildTimeoutSec (${buildTimeoutSec}s -> ${effectiveMaxBuildSec}s)`);
    buildTimeoutSec = effectiveMaxBuildSec;
  }

  const requestedHealthSec =
    parsed.healthTimeoutSec ?? Math.min(REAPD_DEFAULT_HEALTH_TIMEOUT_SEC, effectiveMaxHealthSec);
  let healthTimeoutSec = requestedHealthSec;
  if (healthTimeoutSec > effectiveMaxHealthSec) {
    clampedFields.push(`healthTimeoutSec (${healthTimeoutSec}s -> ${effectiveMaxHealthSec}s)`);
    healthTimeoutSec = effectiveMaxHealthSec;
  }

  const config: ResolvedReapdConfig = {
    ...(parsed.dockerfile !== undefined ? { dockerfile: parsed.dockerfile } : {}),
    context: parsed.context ?? REAPD_DEFAULT_CONTEXT,
    port: parsed.port ?? REAPD_DEFAULT_PORT,
    healthPath: parsed.healthPath ?? REAPD_DEFAULT_HEALTH_PATH,
    healthTimeoutMs: healthTimeoutSec * 1000,
    buildTimeoutMs: buildTimeoutSec * 1000,
    memoryBytes: memoryMb * BYTES_PER_MB,
    nanoCpus: Math.round(cpus * NANOCPUS_PER_CPU),
    pidsLimit: pids,
    smokePath: parsed.smoke?.path ?? REAPD_DEFAULT_SMOKE_PATH,
  };

  return { config, clampedFields };
}
