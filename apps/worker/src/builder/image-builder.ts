// apps/worker/src/builder/image-builder.ts
// Builds a Docker image from a checked-out directory using BuildKit (`DOCKER_BUILDKIT=1`),
// streaming stdout/stderr lines in real time and aborting immediately if superseded.

import { access, realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { AbortError } from '@reapd/docker-client';
import { runProcess } from './run-process.js';

export type BuildNetworkMode = 'default' | 'none';

const VALID_BUILDKIT_HOST_PATTERN =
  /^(unix:\/\/\/[a-zA-Z0-9._/@-]+|tcp:\/\/[a-zA-Z0-9._-]+:\d{1,5})$/;

const ISOLATED_BUILDER_NAME = 'reapd-isolated-buildkit';
const registeredBuilders = new Map<string, Promise<string>>();

/**
 * Parses and validates `REAPD_BUILD_NETWORK` (`default` | `none`).
 * Fails closed on any other value (including `host`), so an operator typo or
 * override can never widen build-time network access.
 */
export function parseBuildNetworkMode(
  raw: string | undefined = process.env['REAPD_BUILD_NETWORK'],
): BuildNetworkMode {
  const normalized = (raw ?? '').trim().toLowerCase();
  if (!normalized || normalized === 'default') return 'default';
  if (normalized === 'none') return 'none';
  throw new Error(
    `Invalid REAPD_BUILD_NETWORK="${raw}": expected "default" or "none"`,
  );
}

/**
 * Parses and validates `REAPD_BUILDKIT_HOST` (e.g. `unix:///run/buildkit/buildkitd.sock`).
 * In production (`NODE_ENV=production`), fails closed when unset so Dockerfile `RUN` steps
 * never silently fall back to the unisolated Docker daemon builder.
 */
export function parseBuildkitHost(
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const raw = env['REAPD_BUILDKIT_HOST']?.trim();
  const isProd = (env['NODE_ENV'] ?? '').trim().toLowerCase() === 'production';

  if (!raw) {
    if (isProd) {
      throw new Error(
        'REAPD_BUILDKIT_HOST is required in production so Dockerfile RUN steps execute in the isolated BuildKit daemon',
      );
    }
    return undefined;
  }

  if (!VALID_BUILDKIT_HOST_PATTERN.test(raw)) {
    throw new Error(
      `Invalid REAPD_BUILDKIT_HOST="${raw}": expected a unix:///path or tcp://host:port endpoint`,
    );
  }
  return raw;
}

const VALID_CACHE_NAMESPACE_PATTERN = /^[a-zA-Z0-9._/-]{1,128}$/;

/**
 * Builds the argv array for `docker build` (local dev) or `docker buildx build --load`
 * (isolated remote BuildKit daemon). Never emits `--allow` entitlements.
 *
 * When `cacheNamespace` is provided (e.g. `owner/repo`), passes
 * `--build-arg BUILDKIT_CACHE_MOUNT_NS=<cacheNamespace>` to namespace `RUN --mount=type=cache`
 * IDs per repository on the shared BuildKit daemon.
 *
 * NOTE: `BUILDKIT_CACHE_MOUNT_NS` is enforced by the standard `docker/dockerfile` frontend
 * and is NOT a hard security boundary — a PR using a custom `# syntax=<image>` frontend can
 * ignore it and construct arbitrary cache IDs.
 */
export function buildDockerArgs(opts: {
  builderName?: string;
  buildNetwork: BuildNetworkMode;
  cacheNamespace?: string;
  imageTag: string;
  deploymentId: string;
  subdomain?: string;
  targetDir: string;
}): string[] {
  let cacheNsArgs: string[] = [];
  if (opts.cacheNamespace !== undefined) {
    const ns = opts.cacheNamespace.trim();
    if (!VALID_CACHE_NAMESPACE_PATTERN.test(ns)) {
      throw new Error(
        `Invalid cacheNamespace "${opts.cacheNamespace}": must match ${VALID_CACHE_NAMESPACE_PATTERN}`,
      );
    }
    cacheNsArgs = ['--build-arg', `BUILDKIT_CACHE_MOUNT_NS=${ns}`];
  }

  const commonFlags = [
    '--progress=plain',
    ...(opts.buildNetwork === 'none' ? ['--network', 'none'] : []),
    ...cacheNsArgs,
    '--tag',
    opts.imageTag,
    '--label',
    'reapd.managed=true',
    '--label',
    `reapd.deployment_id=${opts.deploymentId}`,
    ...(opts.subdomain ? ['--label', `reapd.subdomain=${opts.subdomain}`] : []),
    opts.targetDir,
  ];

  if (opts.builderName) {
    return ['buildx', 'build', '--builder', opts.builderName, '--load', ...commonFlags];
  }

  return ['build', ...commonFlags];
}

/**
 * Ensures the named `docker buildx` remote builder pointing at `buildkitHost` exists.
 * Serialized per `buildkitHost` via a shared in-flight promise so concurrent worker jobs
 * never race on `~/.docker/buildx/instances/`.
 */
async function ensureRemoteBuilder(
  buildkitHost: string,
  dockerHost: string,
  cwd: string,
  signal: AbortSignal,
): Promise<string> {
  const existing = registeredBuilders.get(buildkitHost);
  if (existing) return existing;

  const initPromise = (async () => {
    const env = { DOCKER_HOST: dockerHost };
    try {
      await runProcess({
        cmd: 'docker',
        args: ['buildx', 'inspect', ISOLATED_BUILDER_NAME],
        cwd,
        env,
        signal,
        onLog: undefined,
      });
      return ISOLATED_BUILDER_NAME;
    } catch (inspectErr) {
      if (signal.aborted || inspectErr instanceof AbortError) {
        throw inspectErr;
      }
      // Builder does not exist yet — register the remote driver endpoint
      await runProcess({
        cmd: 'docker',
        args: ['buildx', 'create', '--driver', 'remote', '--name', ISOLATED_BUILDER_NAME, buildkitHost],
        cwd,
        env,
        signal,
        onLog: undefined,
      });
      return ISOLATED_BUILDER_NAME;
    }
  })().catch((err) => {
    registeredBuilders.delete(buildkitHost);
    throw err;
  });

  registeredBuilders.set(buildkitHost, initPromise);
  return initPromise;
}

export interface BuildImageOptions {
  /** Absolute path to the cloned repository directory */
  contextDir: string;
  /** Optional relative subdirectory inside contextDir (default: '.') */
  subpath?: string;
  /** Target image tag, e.g. 'reapd-pr-104:a1b2c3d' */
  imageTag: string;
  /** Deployment ID applied as an image label for orphan reconciliation */
  deploymentId: string;
  /**
   * PR subdomain (e.g. 'pr-104') applied as `reapd.subdomain` label so the
   * reconciler and `reapd down` can locate the image even after the container
   * has been removed.
   */
  subdomain?: string;
  /**
   * Optional per-repository cache mount namespace (`BUILDKIT_CACHE_MOUNT_NS`, e.g. `owner/repo`).
   * Scopes standard `docker/dockerfile` `RUN --mount=type=cache` IDs on the shared BuildKit daemon.
   */
  cacheNamespace?: string;
  /** Cancellation signal */
  signal: AbortSignal;
  /** Callback invoked for every build log line */
  onLog?: (stream: 'stdout' | 'stderr', line: string) => void;
}

export interface BuildImageResult {
  imageTag: string;
  buildDurationMs: number;
}

/**
 * Invokes `docker build` with BuildKit enabled (`--progress=plain`) against `contextDir`.
 * Rejects with `AbortError` if `signal` aborts mid-build (waits for the subprocess to
 * exit cleanly before throwing so tmp directories are safe to remove).
 *
 * A hard 5-minute build timeout is layered on top of the caller-supplied signal via
 * `AbortSignal.any`. Individual build steps that hang (e.g. `RUN sleep infinity`) will
 * be killed after the deadline rather than blocking the worker indefinitely.
 */
export async function buildDockerImage(
  opts: BuildImageOptions
): Promise<BuildImageResult> {
  if (opts.signal.aborted) {
    throw new AbortError('Image build aborted before start');
  }

  const resolvedContext = await realpath(opts.contextDir);
  const candidateDir = opts.subpath
    ? join(resolvedContext, opts.subpath)
    : resolvedContext;

  let targetDir: string;
  try {
    targetDir = await realpath(candidateDir);
  } catch {
    throw new Error(
      `Invalid subpath "${opts.subpath}": target directory does not exist`
    );
  }

  if (
    targetDir !== resolvedContext &&
    !targetDir.startsWith(`${resolvedContext}${sep}`)
  ) {
    throw new Error(
      `Invalid subpath "${opts.subpath}": resolves outside repository context directory`
    );
  }

  let dockerfilePath = join(targetDir, 'Dockerfile');

  try {
    await access(dockerfilePath);
  } catch {
    // Dogfooding fallback (non-production): when testing against Sandesh282/reapd
    // itself without an explicit subpath, build `sample-app/Dockerfile`.
    if (!opts.subpath && process.env['NODE_ENV'] !== 'production') {
      const sampleDir = join(resolvedContext, 'sample-app');
      const sampleDockerfile = join(sampleDir, 'Dockerfile');
      try {
        await access(sampleDockerfile);
        targetDir = await realpath(sampleDir);
        dockerfilePath = sampleDockerfile;
      } catch {
        throw new Error(`No Dockerfile found at ${dockerfilePath}`);
      }
    } else {
      throw new Error(`No Dockerfile found at ${dockerfilePath}`);
    }
  }

  const startedAt = Date.now();
  const dockerHost =
    process.env['DOCKER_HOST'] ??
    `tcp://${process.env['DOCKER_PROXY_HOST'] ?? '127.0.0.1'}:${process.env['DOCKER_PROXY_PORT'] ?? '2375'}`;

  const buildNetwork = parseBuildNetworkMode(process.env['REAPD_BUILD_NETWORK']);
  const buildkitHost = parseBuildkitHost(process.env);

  // 5-minute hard cap: a stuck RUN step should never block the worker permanently
  const buildTimeout = AbortSignal.timeout(5 * 60 * 1000);
  const combined = AbortSignal.any([opts.signal, buildTimeout]);

  const builderName = buildkitHost
    ? await ensureRemoteBuilder(buildkitHost, dockerHost, targetDir, combined)
    : undefined;

  // We shell out to the `docker` CLI rather than going through dockerode because
  // dockerode has no native BuildKit support — it speaks the old Image Build API
  // which doesn't support cache mounts, multi-stage progress, or the /grpc control
  // plane that BuildKit requires. In production (`REAPD_BUILDKIT_HOST` set), builds
  // target the isolated `reapd-buildkit` daemon via `docker buildx build --load`.
  const args = buildDockerArgs({
    ...(builderName ? { builderName } : {}),
    buildNetwork,
    ...(opts.cacheNamespace ? { cacheNamespace: opts.cacheNamespace } : {}),
    imageTag: opts.imageTag,
    deploymentId: opts.deploymentId,
    ...(opts.subdomain ? { subdomain: opts.subdomain } : {}),
    targetDir,
  });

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
