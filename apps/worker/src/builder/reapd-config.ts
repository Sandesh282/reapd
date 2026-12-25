// apps/worker/src/builder/reapd-config.ts
// Loads, validates, and clamps an optional `reapd.json` manifest from a checked-out repository.
//
// Security invariants:
//   1. Symlink & special-file rejection: `lstat` + `O_NOFOLLOW` reject symlinks, FIFOs, and
//      directories before reading any bytes, so a committed `reapd.json -> /etc/shadow` or
//      `reapd.json -> /dev/zero` cannot leak worker files or hang the worker slot.
//   2. Bounded size (`MAX_REAPD_CONFIG_BYTES = 64 KB`): oversized manifests are rejected before
//      allocating buffers.
//   3. Sanitized parse errors: JSON syntax errors never echo raw file contents into
//      `deployments.failure_reason` or public PR comments.
//   4. Host ceiling clamping: all resources and timeouts are clamped via `clampReapdConfig` against
//      operator `REAPD_MAX_*` environment variables.

import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import {
  clampReapdConfig,
  parseReapdHostCeilings,
  REAPD_MIN_CPUS,
  ReapdConfigSchema,
  type ResolvedReapdConfig,
} from '@reapd/types';

export const REAPD_CONFIG_FILENAME = 'reapd.json';
export const MAX_REAPD_CONFIG_BYTES = 64 * 1024;

export interface LoadedRepoReapdConfig {
  /** True when a `reapd.json` manifest existed at the repository root */
  found: boolean;
  /** Effective deployment configuration with defaults applied and values clamped to host ceilings */
  config: ResolvedReapdConfig;
  /** Human-readable descriptions of fields that were clamped to host ceilings */
  clampedFields: string[];
}

export async function loadRepoReapdConfig(
  workDir: string,
  env: NodeJS.ProcessEnv = process.env,
  hostCpus: number = availableParallelism(),
): Promise<LoadedRepoReapdConfig> {
  const ceilings = parseReapdHostCeilings(env);
  // Cap CPU ceiling to the physical/virtual CPUs actually available on the Docker host so
  // Docker Engine never rejects container creation on a 1-vCPU machine after tearing down a prior preview.
  const effectiveHostCpus =
    Number.isFinite(hostCpus) && hostCpus > 0
      ? Math.max(REAPD_MIN_CPUS, hostCpus)
      : ceilings.maxCpus;
  ceilings.maxCpus = Math.min(ceilings.maxCpus, effectiveHostCpus);

  const resolvedRoot = await realpath(workDir);
  const candidatePath = join(resolvedRoot, REAPD_CONFIG_FILENAME);

  let st;
  try {
    st = await lstat(candidatePath);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      const defaults = clampReapdConfig({}, ceilings);
      return {
        found: false,
        config: defaults.config,
        clampedFields: [],
      };
    }
    throw err;
  }

  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(
      `Invalid ${REAPD_CONFIG_FILENAME}: must be a regular file (symlinks and directories are not allowed)`,
    );
  }

  if (st.size > MAX_REAPD_CONFIG_BYTES) {
    throw new Error(
      `Invalid ${REAPD_CONFIG_FILENAME}: file size (${st.size} bytes) exceeds ${MAX_REAPD_CONFIG_BYTES}-byte limit`,
    );
  }

  // O_NOFOLLOW prevents a TOCTOU swap between lstat() and open()
  const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  const fh = await open(candidatePath, openFlags);
  let rawText: string;
  try {
    const openedStat = await fh.stat();
    if (!openedStat.isFile()) {
      throw new Error(`Invalid ${REAPD_CONFIG_FILENAME}: must be a regular file`);
    }
    if (openedStat.size > MAX_REAPD_CONFIG_BYTES) {
      throw new Error(
        `Invalid ${REAPD_CONFIG_FILENAME}: file size (${openedStat.size} bytes) exceeds ${MAX_REAPD_CONFIG_BYTES}-byte limit`,
      );
    }
    const buf = await fh.readFile();
    if (buf.byteLength > MAX_REAPD_CONFIG_BYTES) {
      throw new Error(
        `Invalid ${REAPD_CONFIG_FILENAME}: content exceeds ${MAX_REAPD_CONFIG_BYTES}-byte limit`,
      );
    }
    rawText = buf.toString('utf8');
  } finally {
    await fh.close();
  }

  let rawJson: unknown;
  try {
    // Strip an optional leading UTF-8 BOM added by some editors before parsing JSON
    rawJson = JSON.parse(rawText.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error(`Invalid ${REAPD_CONFIG_FILENAME}: malformed JSON syntax`);
  }

  const parsed = ReapdConfigSchema.safeParse(rawJson);
  if (!parsed.success) {
    const details = parsed.error.issues
      .slice(0, 5)
      .map((issue) => {
        const pathLabel = issue.path.length > 0 ? issue.path.join('.') : 'root';
        return `${pathLabel}: ${issue.message}`;
      })
      .join('; ');
    throw new Error(`Invalid ${REAPD_CONFIG_FILENAME}: ${details}`);
  }

  const clamped = clampReapdConfig(parsed.data, ceilings);
  return {
    found: true,
    config: clamped.config,
    clampedFields: clamped.clampedFields,
  };
}
