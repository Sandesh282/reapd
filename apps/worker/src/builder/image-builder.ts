// apps/worker/src/builder/image-builder.ts
// Builds a Docker image from a checked-out directory using BuildKit (`DOCKER_BUILDKIT=1`),
// streaming stdout/stderr lines in real time and aborting immediately if superseded.

import { access, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, sep } from 'node:path';
import { AbortError } from '@reapd/docker-client';
import { runProcess } from './run-process.js';

const DEFAULT_BUILD_TIMEOUT_MS = 5 * 60 * 1000;

export interface BuildImageOptions {
  /** Absolute path to the cloned repository root directory */
  contextDir: string;
  /** Optional relative subdirectory inside contextDir used as the Docker build context (default: '.') */
  subpath?: string;
  /** Optional explicit Dockerfile path relative to contextDir (e.g. 'docker/Dockerfile.web') */
  dockerfile?: string;
  /** Optional hard build timeout in milliseconds (default: 5 minutes) */
  buildTimeoutMs?: number;
  /** Target image tag, e.g. 'reapd-pr-104:g1-a1b2c3d' */
  imageTag: string;
  /** Deployment ID applied as an image label for orphan reconciliation */
  deploymentId: string;
  /**
   * PR subdomain (e.g. 'pr-104') applied as `reapd.subdomain` label so the
   * reconciler and `reapd down` can locate the image even after the container
   * has been removed.
   */
  subdomain?: string;
  /** Cancellation signal */
  signal: AbortSignal;
  /** Callback invoked for every build log line */
  onLog?: (stream: 'stdout' | 'stderr', line: string) => void;
}

export interface BuildImageResult {
  imageTag: string;
  buildDurationMs: number;
}

export interface ResolvedBuildTargets {
  targetDir: string;
  dockerfilePath: string;
}

function isStrictlyInsideRepo(resolvedCandidate: string, resolvedRoot: string): boolean {
  return resolvedCandidate.startsWith(`${resolvedRoot}${sep}`);
}

/**
 * Resolves and validates the Docker build context directory and Dockerfile path,
 * enforcing `realpath` containment within `contextDir` so symlinks or `..` segments
 * can never escape the cloned repository directory on the worker filesystem.
 */
export async function resolveBuildTargets(opts: {
  contextDir: string;
  subpath?: string;
  dockerfile?: string;
  nodeEnv?: string;
}): Promise<ResolvedBuildTargets> {
  const resolvedContext = await realpath(opts.contextDir);
  if (opts.subpath && isAbsolute(opts.subpath)) {
    throw new Error(`Invalid subpath "${opts.subpath}": must be a relative path`);
  }
  if (opts.dockerfile && isAbsolute(opts.dockerfile)) {
    throw new Error(`Invalid dockerfile "${opts.dockerfile}": must be a relative path`);
  }
  const normalizedSubpath = opts.subpath && opts.subpath !== '.' ? opts.subpath : undefined;
  const candidateDir = normalizedSubpath
    ? join(resolvedContext, normalizedSubpath)
    : resolvedContext;

  let targetDir: string;
  try {
    targetDir = await realpath(candidateDir);
  } catch {
    throw new Error(
      `Invalid subpath "${opts.subpath}": target directory does not exist`,
    );
  }

  if (
    targetDir !== resolvedContext &&
    !isStrictlyInsideRepo(targetDir, resolvedContext)
  ) {
    throw new Error(
      `Invalid subpath "${opts.subpath}": resolves outside repository context directory`,
    );
  }

  const targetStat = await stat(targetDir);
  if (!targetStat.isDirectory()) {
    throw new Error(
      `Invalid subpath "${opts.subpath ?? '.'}": target path is not a directory`,
    );
  }

  if (opts.dockerfile) {
    const candidateDockerfile = join(resolvedContext, opts.dockerfile);
    try {
      await access(candidateDockerfile);
    } catch {
      throw new Error(`No Dockerfile found at "${opts.dockerfile}"`);
    }

    const resolvedDockerfile = await realpath(candidateDockerfile);
    if (!isStrictlyInsideRepo(resolvedDockerfile, resolvedContext)) {
      throw new Error(
        `Invalid dockerfile "${opts.dockerfile}": resolves outside repository context directory`,
      );
    }
    const dfStat = await stat(resolvedDockerfile);
    if (!dfStat.isFile()) {
      throw new Error(`Invalid dockerfile "${opts.dockerfile}": path is not a regular file`);
    }
    return { targetDir, dockerfilePath: resolvedDockerfile };
  }

  let candidateDockerfile = join(targetDir, 'Dockerfile');

  try {
    await access(candidateDockerfile);
  } catch {
    // Dogfooding fallback (non-production): when testing against Sandesh282/reapd
    // itself without an explicit subpath or dockerfile, build `sample-app/Dockerfile`.
    // An explicit `--subpath .` means "the root", so it must not fall back to sample-app.
    const effectiveEnv = opts.nodeEnv ?? process.env['NODE_ENV'];
    if (opts.subpath === undefined && effectiveEnv !== 'production') {
      const sampleDir = join(resolvedContext, 'sample-app');
      const sampleDockerfile = join(sampleDir, 'Dockerfile');
      try {
        await access(sampleDockerfile);
        targetDir = await realpath(sampleDir);
        if (!isStrictlyInsideRepo(targetDir, resolvedContext)) {
          throw new Error(`Invalid sample-app directory: resolves outside repository context directory`);
        }
        candidateDockerfile = sampleDockerfile;
      } catch (fallbackErr: unknown) {
        if (
          fallbackErr instanceof Error &&
          fallbackErr.message.includes('resolves outside repository')
        ) {
          throw fallbackErr;
        }
        throw new Error(`No Dockerfile found at ${candidateDockerfile}`);
      }
    } else {
      throw new Error(`No Dockerfile found at ${candidateDockerfile}`);
    }
  }

  const resolvedDockerfile = await realpath(candidateDockerfile);
  if (!isStrictlyInsideRepo(resolvedDockerfile, resolvedContext)) {
    throw new Error(`Invalid Dockerfile: resolves outside repository context directory`);
  }
  const dfStat = await stat(resolvedDockerfile);
  if (!dfStat.isFile()) {
    throw new Error(`Invalid Dockerfile: path is not a regular file`);
  }

  return { targetDir, dockerfilePath: resolvedDockerfile };
}

/**
 * Invokes `docker build` with BuildKit enabled (`--progress=plain`) against `contextDir`.
 * Rejects with `AbortError` if `signal` aborts mid-build (waits for the subprocess to
 * exit cleanly before throwing so tmp directories are safe to remove).
 *
 * A hard build timeout (default 5 minutes, overridable via `buildTimeoutMs` from clamped
 * `reapd.json`) is layered on top of the caller-supplied signal via `AbortSignal.any`.
 */
export async function buildDockerImage(
  opts: BuildImageOptions
): Promise<BuildImageResult> {
  if (opts.signal.aborted) {
    throw new AbortError('Image build aborted before start');
  }

  const { targetDir, dockerfilePath } = await resolveBuildTargets({
    contextDir: opts.contextDir,
    ...(opts.subpath !== undefined ? { subpath: opts.subpath } : {}),
    ...(opts.dockerfile !== undefined ? { dockerfile: opts.dockerfile } : {}),
  });

  const startedAt = Date.now();
  const dockerHost =
    process.env['DOCKER_HOST'] ??
    `tcp://${process.env['DOCKER_PROXY_HOST'] ?? '127.0.0.1'}:${process.env['DOCKER_PROXY_PORT'] ?? '2375'}`;

  // We shell out to the `docker` CLI rather than going through dockerode because
  // dockerode has no native BuildKit support — it speaks the old Image Build API
  // which doesn't support cache mounts, multi-stage progress, or the /grpc control
  // plane that BuildKit requires. The `docker` CLI must therefore be present on the
  // worker host (documented in infra/README.md and the Phase 7 worker Dockerfile).
  const args = [
    'build',
    '--progress=plain',
    '--file',
    dockerfilePath,
    '--tag',
    opts.imageTag,
    '--label',
    'reapd.managed=true',
    '--label',
    `reapd.deployment_id=${opts.deploymentId}`,
    ...(opts.subdomain ? ['--label', `reapd.subdomain=${opts.subdomain}`] : []),
    targetDir,
  ];

  const timeoutMs = opts.buildTimeoutMs ?? DEFAULT_BUILD_TIMEOUT_MS;
  const buildTimeout = AbortSignal.timeout(timeoutMs);
  const combined = AbortSignal.any([opts.signal, buildTimeout]);

  await runProcess({
    cmd: 'docker',
    args,
    cwd: targetDir,
    env: {
      DOCKER_BUILDKIT: '1',
      DOCKER_HOST: dockerHost,
    },
    signal: combined,
    onLog: opts.onLog,
  });

  return {
    imageTag: opts.imageTag,
    buildDurationMs: Date.now() - startedAt,
  };
}
