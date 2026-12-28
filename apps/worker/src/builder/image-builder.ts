// apps/worker/src/builder/image-builder.ts
// Builds a Docker image from a checked-out directory using BuildKit (`DOCKER_BUILDKIT=1`),
// streaming stdout/stderr lines in real time and aborting immediately if superseded.

import { access, realpath, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, sep } from 'node:path';
import { AbortError } from '@reapd/docker-client';
import { isReservedEnvVarKey } from '@reapd/types';
import { redactSecrets } from '../logs/log-sink.js';
import {
  generateNixpacksBuild,
  parseEnableAutobuild,
  type GeneratedNixpacksBuild,
} from './nixpacks.js';
import { runProcess } from './run-process.js';

const DEFAULT_BUILD_TIMEOUT_MS = 5 * 60 * 1000;
const BUILD_ARG_KEY_REGEX = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

export type BuildNetworkMode = 'default' | 'none';

const VALID_BUILDKIT_UNIX_PATTERN = /^unix:\/\/\/[a-zA-Z0-9._/@-]+$/;
const VALID_BUILDKIT_TCP_PATTERN = /^tcp:\/\/[a-zA-Z0-9._-]+:\d{1,5}$/;

/**
 * Digest-pinned official Dockerfile frontend forced via `--build-arg BUILDKIT_SYNTAX` on the
 * isolated remote builder so untrusted PR `# syntax=` lines cannot load arbitrary frontends or
 * bypass `BUILDKIT_CACHE_MOUNT_NS`. Paired with `[frontend."gateway.v0"] allowedRepositories`
 * in `infra/buildkit/buildkitd.toml`.
 *
 * Operational notes:
 * - A cold `buildkit_cache` volume needs Docker Hub access on the first build to fetch this image.
 * - Bump this tag and digest when adopting `docker/dockerfile` frontend security fixes.
 */
export const PINNED_BUILDKIT_SYNTAX =
  'docker/dockerfile:1.29.0@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183';

const ISOLATED_BUILDER_NAME = 'reapd-isolated-buildkit';
const BUILDER_SETUP_TIMEOUT_MS = 30_000;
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
 * Parses and validates `REAPD_BUILDKIT_HOST` (e.g. `unix:///run/user/1000/buildkit/buildkitd.sock`).
 * In production (`NODE_ENV=production`), fails closed when unset and requires a `unix://`
 * socket endpoint (unauthenticated `tcp://` is disallowed in production).
 * When `opts.requireIsolatedBuildkit` is true (e.g. external fork PR builds), fails closed
 * if `REAPD_BUILDKIT_HOST` is unset in EVERY environment.
 */
export function parseBuildkitHost(
  env: Record<string, string | undefined> = process.env,
  opts?: { requireIsolatedBuildkit?: boolean },
): string | undefined {
  const raw = env['REAPD_BUILDKIT_HOST']?.trim();
  const isProd = (env['NODE_ENV'] ?? '').trim().toLowerCase() === 'production';

  if (!raw) {
    if (opts?.requireIsolatedBuildkit) {
      throw new Error(
        'REAPD_BUILDKIT_HOST is required for fork PR builds in every environment so untrusted Dockerfile RUN steps execute in the isolated BuildKit daemon',
      );
    }
    if (isProd) {
      throw new Error(
        'REAPD_BUILDKIT_HOST is required in production so Dockerfile RUN steps execute in the isolated BuildKit daemon',
      );
    }
    return undefined;
  }

  if (VALID_BUILDKIT_UNIX_PATTERN.test(raw)) {
    return raw;
  }
  if (!isProd && VALID_BUILDKIT_TCP_PATTERN.test(raw)) {
    return raw;
  }
  if (isProd && VALID_BUILDKIT_TCP_PATTERN.test(raw)) {
    throw new Error(
      `Invalid REAPD_BUILDKIT_HOST="${raw}": production requires a unix:/// socket endpoint (unauthenticated tcp:// is disallowed)`,
    );
  }
  throw new Error(
    `Invalid REAPD_BUILDKIT_HOST="${raw}": expected a unix:///path${isProd ? '' : ' or tcp://host:port'} endpoint`,
  );
}

const VALID_CACHE_NAMESPACE_PATTERN = /^[a-zA-Z0-9._/-]{1,256}$/;

/**
 * Builds the argv array for `docker build` (local dev) or `docker buildx build --load`
 * (isolated remote BuildKit daemon). Never emits `--allow` entitlements.
 *
 * On the isolated remote builder (`builderName` set), forces
 * `--build-arg BUILDKIT_SYNTAX=<PINNED_BUILDKIT_SYNTAX>` (digest-pinned official
 * `docker/dockerfile` frontend) so untrusted PR `# syntax=` frontends are overridden and
 * `BUILDKIT_CACHE_MOUNT_NS` is enforced.
 */
export function buildDockerArgs(opts: {
  builderName?: string;
  buildNetwork: BuildNetworkMode;
  dockerfilePath: string;
  cacheNamespace?: string;
  /**
   * Non-secret build args passed directly on argv as `--build-arg KEY=VALUE`
   * (used for repo-controlled Nixpacks plan variables and autobuild `PORT` so they
   * never enter the `docker` CLI's own OS process environment).
   */
  inlineBuildArgs?: Readonly<Record<string, string>>;
  /**
   * Operator-configured build-arg keys passed on argv as `--build-arg KEY` (without `=VALUE`),
   * with their secret-capable values supplied via the `docker` subprocess environment.
   */
  buildArgKeys?: readonly string[];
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

  const syntaxArgs = opts.builderName
    ? ['--build-arg', `BUILDKIT_SYNTAX=${PINNED_BUILDKIT_SYNTAX}`]
    : [];

  const inlineBuildArgFlags: string[] = [];
  for (const [key, val] of Object.entries(opts.inlineBuildArgs ?? {})) {
    if (!BUILD_ARG_KEY_REGEX.test(key) || isReservedEnvVarKey(key)) {
      throw new Error(`Invalid or reserved inline build argument key "${key}"`);
    }
    if (val.includes('\0')) {
      throw new Error(`Inline build argument "${key}" contains a NUL byte`);
    }
    inlineBuildArgFlags.push('--build-arg', `${key}=${val}`);
  }

  const userBuildArgFlags: string[] = [];
  for (const key of opts.buildArgKeys ?? []) {
    userBuildArgFlags.push('--build-arg', key);
  }

  const commonFlags = [
    '--progress=plain',
    ...(opts.buildNetwork === 'none' ? ['--network', 'none'] : []),
    '--file',
    opts.dockerfilePath,
    ...syntaxArgs,
    ...cacheNsArgs,
    ...inlineBuildArgFlags,
    ...userBuildArgFlags,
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
 * Awaits a shared builder-setup promise while respecting this caller's cancellation signal
 * (`AbortError`) and build timeout signal (normal timeout `Error`) independently, without
 * cancelling the underlying setup for other concurrent jobs.
 */
function awaitBuilderSetup<T>(
  pending: Promise<T>,
  callerSignal: AbortSignal,
  buildTimeoutSignal: AbortSignal,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const cleanup = (): void => {
      callerSignal.removeEventListener('abort', onCancel);
      buildTimeoutSignal.removeEventListener('abort', onTimeout);
    };
    const onCancel = (): void => {
      cleanup();
      reject(new AbortError('Image build aborted while preparing isolated BuildKit builder'));
    };
    const onTimeout = (): void => {
      cleanup();
      reject(new Error('Image build timed out while preparing isolated BuildKit builder'));
    };

    if (callerSignal.aborted) {
      pending.catch(() => {});
      onCancel();
      return;
    }
    if (buildTimeoutSignal.aborted) {
      pending.catch(() => {});
      onTimeout();
      return;
    }

    callerSignal.addEventListener('abort', onCancel, { once: true });
    buildTimeoutSignal.addEventListener('abort', onTimeout, { once: true });

    pending.then(
      (val) => {
        cleanup();
        resolve(val);
      },
      (err: unknown) => {
        cleanup();
        reject(err);
      },
    );
  });
}

/**
 * Ensures the named `docker buildx` remote builder pointing at `buildkitHost` exists.
 * Serialized per `buildkitHost` via a shared in-flight promise under its own dedicated
 * setup timeout (`BUILDER_SETUP_TIMEOUT_MS`), while each caller honors its own abort/timeout
 * signal independently so cancelling one job never aborts another job waiting on setup.
 */
async function ensureRemoteBuilder(
  buildkitHost: string,
  dockerHost: string,
  callerSignal: AbortSignal,
  buildTimeoutSignal: AbortSignal,
  runProcessFn: typeof runProcess = runProcess,
): Promise<string> {
  let initPromise = registeredBuilders.get(buildkitHost);
  if (!initPromise) {
    const setupSignal = AbortSignal.timeout(BUILDER_SETUP_TIMEOUT_MS);
    const setupCwd = tmpdir();
    initPromise = (async () => {
      const env = { DOCKER_HOST: dockerHost };
      try {
        await runProcessFn({
          cmd: 'docker',
          args: ['buildx', 'inspect', ISOLATED_BUILDER_NAME],
          cwd: setupCwd,
          env,
          signal: setupSignal,
          onLog: undefined,
        });
        return ISOLATED_BUILDER_NAME;
      } catch (inspectErr) {
        if (setupSignal.aborted) {
          throw inspectErr;
        }
        // Builder does not exist yet — register the remote driver endpoint
        await runProcessFn({
          cmd: 'docker',
          args: ['buildx', 'create', '--driver', 'remote', '--name', ISOLATED_BUILDER_NAME, buildkitHost],
          cwd: setupCwd,
          env,
          signal: setupSignal,
          onLog: undefined,
        });
        return ISOLATED_BUILDER_NAME;
      }
    })().catch((err) => {
      registeredBuilders.delete(buildkitHost);
      throw err;
    });

    registeredBuilders.set(buildkitHost, initPromise);
  }

  return awaitBuilderSetup(initPromise, callerSignal, buildTimeoutSignal);
}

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
  /**
   * Optional per-repository cache mount namespace (`BUILDKIT_CACHE_MOUNT_NS`, e.g. `owner/repo`).
   * Scopes standard `docker/dockerfile` `RUN --mount=type=cache` IDs on the shared BuildKit daemon.
   */
  cacheNamespace?: string;
  /**
   * Optional BuildKit build arguments (`ARG`). Passed to `docker build` as `--build-arg <KEY>`
   * without `=VALUE` on the command line so values are read from the subprocess environment
   * and never appear in host `ps` process listings.
   */
  buildArgs?: Record<string, string>;
  /** Optional dynamic secret values scrubbed from stderr lines before tail truncation. */
  secretValues?: readonly string[];
  /**
   * When true (external fork PR builds), fails closed if `REAPD_BUILDKIT_HOST` is unset
   * in EVERY environment so fork `Dockerfile` `RUN` steps never fall back to the host engine.
   */
  requireIsolatedBuildkit?: boolean;
  /**
   * Application port passed to Nixpacks (`--env PORT=<port>`, final-stage `ENV PORT=<port>`,
   * and Docker `--build-arg PORT`) when autobuild generates a Dockerfile. Defaults to 3000.
   */
  port?: number;
  /**
   * Optional override for `REAPD_ENABLE_AUTOBUILD`. When omitted, parsed via
   * `parseEnableAutobuild(process.env['REAPD_ENABLE_AUTOBUILD'])` (default: false).
   */
  enableAutobuild?: boolean;
  /**
   * Whether autobuild is permitted for this deployment (default: true).
   * Fork PR deployments set this to `false` so forks NEVER invoke Nixpacks even when
   * `REAPD_ENABLE_AUTOBUILD=true`.
   */
  allowAutobuild?: boolean;
  /** Optional Nixpacks binary path override for unit tests; defaults to `REAPD_NIXPACKS_BIN` / `nixpacks`. */
  nixpacksBin?: string;
  /** Cancellation signal */
  signal: AbortSignal;
  /** Callback invoked for every build log line */
  onLog?: (stream: 'stdout' | 'stderr', line: string) => void;
  /** Optional process runner override for unit tests; defaults to `runProcess`. */
  runProcessImpl?: typeof runProcess;
}

export interface BuildImageResult {
  imageTag: string;
  buildDurationMs: number;
}

export interface ResolvedBuildTargets {
  targetDir: string;
  dockerfilePath: string;
}

/**
 * Thrown by `resolveBuildTargets` ONLY when no explicit `dockerfile` was configured and
 * neither `<targetDir>/Dockerfile` nor the non-prod `sample-app/Dockerfile` exists.
 * Allows `buildDockerImage` to enforce strict precedence:
 *   configured dockerfile -> Dockerfile -> autobuild (when enabled and allowed).
 */
export class MissingDockerfileError extends Error {
  readonly targetDir: string;
  readonly resolvedContext: string;
  readonly candidateDockerfile: string;

  constructor(targetDir: string, resolvedContext: string, candidateDockerfile: string) {
    super(`No Dockerfile found at ${candidateDockerfile}`);
    this.name = 'MissingDockerfileError';
    this.targetDir = targetDir;
    this.resolvedContext = resolvedContext;
    this.candidateDockerfile = candidateDockerfile;
  }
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
        throw new MissingDockerfileError(targetDir, resolvedContext, candidateDockerfile);
      }
    } else {
      throw new MissingDockerfileError(targetDir, resolvedContext, candidateDockerfile);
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

  const startedAt = Date.now();
  const dockerHost =
    process.env['DOCKER_HOST'] ??
    `tcp://${process.env['DOCKER_PROXY_HOST'] ?? '127.0.0.1'}:${process.env['DOCKER_PROXY_PORT'] ?? '2375'}`;

  const buildNetwork = parseBuildNetworkMode(process.env['REAPD_BUILD_NETWORK']);
  const buildkitHost = parseBuildkitHost(process.env, {
    ...(opts.requireIsolatedBuildkit ? { requireIsolatedBuildkit: true } : {}),
  });

  const userBuildArgKeys: string[] = [];
  const userBuildArgEnv: Record<string, string> = {};
  for (const [key, val] of Object.entries(opts.buildArgs ?? {})) {
    if (!BUILD_ARG_KEY_REGEX.test(key) || isReservedEnvVarKey(key)) {
      throw new Error(`Invalid or reserved build argument key "${key}"`);
    }
    userBuildArgKeys.push(key);
    userBuildArgEnv[key] = val;
  }

  const runProcessFn = opts.runProcessImpl ?? runProcess;
  let targetDir: string;
  let dockerfilePath: string;
  let generatedAutobuild: GeneratedNixpacksBuild | null = null;
  const inlineBuildArgs: Record<string, string> = {};

  try {
    const resolved = await resolveBuildTargets({
      contextDir: opts.contextDir,
      ...(opts.subpath !== undefined ? { subpath: opts.subpath } : {}),
      ...(opts.dockerfile !== undefined ? { dockerfile: opts.dockerfile } : {}),
    });
    targetDir = resolved.targetDir;
    dockerfilePath = resolved.dockerfilePath;
  } catch (resolveErr: unknown) {
    if (!(resolveErr instanceof MissingDockerfileError)) {
      throw resolveErr;
    }

    // Fork deployments NEVER run Nixpacks, even with REAPD_ENABLE_AUTOBUILD=true.
    if (opts.allowAutobuild === false) {
      throw new Error(
        `${resolveErr.message}: fork PRs need a Dockerfile (Nixpacks autobuild is disabled for fork deployments)`,
      );
    }

    const enableAutobuild =
      opts.enableAutobuild ?? parseEnableAutobuild(process.env['REAPD_ENABLE_AUTOBUILD']);
    if (!enableAutobuild) {
      throw new Error(
        `${resolveErr.message} (set REAPD_ENABLE_AUTOBUILD=true to enable zero-Dockerfile Nixpacks autobuild)`,
      );
    }

    const effectivePort = opts.port ?? 3000;
    opts.onLog?.(
      'stdout',
      `[reapd] No Dockerfile found in ${resolveErr.targetDir}; generating build plan with Nixpacks (PORT=${effectivePort})...`,
    );

    generatedAutobuild = await generateNixpacksBuild({
      targetDir: resolveErr.targetDir,
      resolvedRepoRoot: resolveErr.resolvedContext,
      port: effectivePort,
      ...(userBuildArgKeys.length > 0 ? { extraBuildArgKeys: userBuildArgKeys } : {}),
      signal: opts.signal,
      ...(opts.onLog ? { onLog: opts.onLog } : {}),
      runProcessImpl: runProcessFn,
      ...(opts.nixpacksBin !== undefined ? { nixpacksBin: opts.nixpacksBin } : {}),
    });

    targetDir = resolveErr.targetDir;
    dockerfilePath = generatedAutobuild.dockerfilePath;

    // Repo-controlled Nixpacks plan variables NEVER enter `docker`'s OS process env
    // (where HTTP_PROXY / HTTPS_PROXY / ALL_PROXY / SSL_CERT_FILE / XDG_CONFIG_HOME could
    // affect the docker CLI itself on control-internal). Pass them on argv as
    // `--build-arg KEY=VALUE`, yielding to operator `buildArgs` and `PORT`.
    for (const [k, v] of Object.entries(generatedAutobuild.planBuildArgs)) {
      if (!(k in userBuildArgEnv) && k !== 'PORT') {
        inlineBuildArgs[k] = v;
      }
    }
    if (!('PORT' in userBuildArgEnv)) {
      inlineBuildArgs['PORT'] = String(effectivePort);
    }
  }

  try {
    const hasInlineBuildArgs = Object.keys(inlineBuildArgs).length > 0;
    const timeoutMs = opts.buildTimeoutMs ?? DEFAULT_BUILD_TIMEOUT_MS;
    const buildTimeout = AbortSignal.timeout(timeoutMs);
    const combined = AbortSignal.any([opts.signal, buildTimeout]);

    const builderName = buildkitHost
      ? await ensureRemoteBuilder(buildkitHost, dockerHost, opts.signal, buildTimeout, runProcessFn)
      : undefined;

    // We shell out to the `docker` CLI rather than going through dockerode because
    // dockerode has no native BuildKit support — it speaks the old Image Build API
    // which doesn't support cache mounts, multi-stage progress, or the /grpc control
    // plane that BuildKit requires. In production (`REAPD_BUILDKIT_HOST` set), builds
    // target the isolated `reapd-buildkit` daemon via `docker buildx build --load`.
    const args = buildDockerArgs({
      ...(builderName ? { builderName } : {}),
      buildNetwork,
      dockerfilePath,
      ...(opts.cacheNamespace ? { cacheNamespace: opts.cacheNamespace } : {}),
      ...(hasInlineBuildArgs ? { inlineBuildArgs } : {}),
      ...(userBuildArgKeys.length > 0 ? { buildArgKeys: userBuildArgKeys } : {}),
      imageTag: opts.imageTag,
      deploymentId: opts.deploymentId,
      ...(opts.subdomain ? { subdomain: opts.subdomain } : {}),
      targetDir,
    });

    await runProcessFn({
      cmd: 'docker',
      args,
      cwd: targetDir,
      env: {
        ...userBuildArgEnv,
        DOCKER_BUILDKIT: '1',
        DOCKER_HOST: dockerHost,
      },
      signal: combined,
      onLog: opts.onLog,
      redactLine: (line) => redactSecrets(line, opts.secretValues),
    });

    return {
      imageTag: opts.imageTag,
      buildDurationMs: Date.now() - startedAt,
    };
  } finally {
    if (generatedAutobuild) {
      await generatedAutobuild.cleanup();
    }
  }
}
