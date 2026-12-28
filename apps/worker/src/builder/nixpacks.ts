// apps/worker/src/builder/nixpacks.ts
// Zero-Dockerfile autobuild support powered by Nixpacks (Issue #34).
//
// Security invariants:
//   - Disabled by default; gated behind `REAPD_ENABLE_AUTOBUILD=true` (fail closed on invalid values).
//   - Never invoked for fork deployments (enforced before calling this module).
//   - Runs `nixpacks` with `inheritEnv: false` and a strict minimal env allowlist
//     (PATH, HOME, TMPDIR, NO_COLOR) — zero GitHub tokens, DB/Redis URLs, encryption keys,
//     `DOCKER_HOST`, or repository secrets.
//   - Never executes Nixpacks's generated `build.sh` and never talks to Docker/socket-proxy;
//     Nixpacks only emits `.nixpacks/` files into a worker-owned temp dir, which are validated
//     (rejecting symlinks and pre-existing `.nixpacks` in the repo), staged into the build context,
//     and built by `image-builder.ts` on the isolated BuildKit daemon.

import { constants } from 'node:fs';
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { AbortError } from '@reapd/docker-client';
import { isReservedEnvVarKey } from '@reapd/types';
import { runProcess, type LogHandler } from './run-process.js';

const BUILD_ARG_KEY_REGEX = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const NIXPACKS_GENERATE_TIMEOUT_MS = 30_000;
const MAX_NIXPACKS_PLAN_BYTES = 1_048_576; // 1 MiB cap on `nixpacks plan` stdout

/**
 * Parses `REAPD_ENABLE_AUTOBUILD` (default: `false`).
 * Fails closed on any unrecognized operator value so a typo can never silently toggle autobuild.
 */
export function parseEnableAutobuild(
  raw: string | undefined = process.env['REAPD_ENABLE_AUTOBUILD'],
): boolean {
  const normalized = (raw ?? '').trim().toLowerCase();
  if (!normalized || normalized === 'false' || normalized === '0') {
    return false;
  }
  if (normalized === 'true' || normalized === '1') {
    return true;
  }
  throw new Error(
    `Invalid REAPD_ENABLE_AUTOBUILD="${raw}": expected "true" or "false"`,
  );
}

/**
 * Constructs the minimal, secret-free environment passed to `nixpacks` (`inheritEnv: false`).
 * Exposes only PATH (for locating nixpacks / basic system binaries), isolated HOME/TMPDIR,
 * and NO_COLOR=1 — never worker credentials, tokens, DOCKER_HOST, or repository secrets.
 */
export function buildMinimalNixpacksEnv(
  workDir: string,
  hostEnv: Record<string, string | undefined> = process.env,
): Record<string, string> {
  return {
    PATH: hostEnv['PATH']?.trim() || '/usr/local/bin:/usr/bin:/bin',
    HOME: workDir,
    TMPDIR: workDir,
    NO_COLOR: '1',
  };
}

function isUnsafeStaticAssetKey(key: string): boolean {
  if (key.length === 0 || key.trim().length === 0) return true;
  if (key.includes('\0') || key.includes('\\') || key.includes('..')) return true;
  if (key.startsWith('/') || isAbsolute(key)) return true;
  return key.split('/').some((seg) => seg === '' || seg === '.' || seg === '..');
}

/**
 * Parses `nixpacks plan` JSON, rejects any unsafe `staticAssets` keys before `nixpacks build --out`
 * writes files, and extracts non-reserved build-arg defaults (such as `CGO_ENABLED=0`,
 * `NPM_CONFIG_PRODUCTION=false`, `PYTHONUNBUFFERED=1`).
 *
 * Fails closed if a hostile `nixpacks.toml` emits:
 * - an empty, absolute, `..`, `\`, or NUL `staticAssets` key (`nixpacks v1.41.0` does not
 *   sanitize `staticAssets` paths when writing `<out>/.nixpacks/assets/<key>`); or
 * - a reserved or malformed variable key (e.g. `BUILDKIT_SYNTAX`, `DOCKER_HOST`, `REAPD_*`,
 *   `LD_PRELOAD`). `PORT` is omitted because reapd supplies the authoritative `PORT`.
 */
export function extractSafePlanBuildArgs(planJson: string): Record<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(planJson);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Nixpacks plan returned invalid JSON: ${msg}`);
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Nixpacks plan output must be a JSON object');
  }

  const rawStaticAssets = (parsed as { staticAssets?: unknown }).staticAssets;
  if (rawStaticAssets !== undefined && rawStaticAssets !== null) {
    if (typeof rawStaticAssets !== 'object' || Array.isArray(rawStaticAssets)) {
      throw new Error('Nixpacks plan "staticAssets" field must be an object');
    }
    for (const [assetKey, assetVal] of Object.entries(rawStaticAssets as Record<string, unknown>)) {
      if (typeof assetVal !== 'string') {
        throw new Error(
          `Nixpacks plan staticAssets entry ${JSON.stringify(assetKey)} must have a string value`,
        );
      }
      if (isUnsafeStaticAssetKey(assetKey)) {
        throw new Error(
          `Nixpacks plan emitted unsafe staticAssets key ${JSON.stringify(assetKey)}`,
        );
      }
    }
  }

  const rawVariables = (parsed as { variables?: unknown }).variables;
  if (rawVariables === undefined || rawVariables === null) {
    return {};
  }
  if (typeof rawVariables !== 'object' || Array.isArray(rawVariables)) {
    throw new Error('Nixpacks plan "variables" field must be an object');
  }

  const safe: Record<string, string> = {};
  for (const [key, val] of Object.entries(rawVariables as Record<string, unknown>)) {
    if (typeof val !== 'string') continue;
    if (!BUILD_ARG_KEY_REGEX.test(key) || isReservedEnvVarKey(key)) {
      throw new Error(
        `Nixpacks plan emitted invalid or reserved build variable "${key}"`,
      );
    }
    if (val.includes('\0')) {
      throw new Error(
        `Nixpacks plan variable "${key}" contains a NUL byte`,
      );
    }
    if (key === 'PORT') continue;
    safe[key] = val;
  }
  return safe;
}

/**
 * Patches a Nixpacks-generated Dockerfile so that:
 * 1. Any validated same-repo `extraBuildArgKeys` (e.g. `NEXT_PUBLIC_*`) not already declared
 *    in an `ARG` instruction are declared immediately after the first `FROM` line (build stage),
 *    without ever passing secret values to the Nixpacks CLI.
 * 2. The final stage always sets `ENV PORT=<port>` so multi-stage builds (e.g. Go's `ubuntu:noble`
 *    runtime stage) and direct image runs carry the configured port in image `Config.Env`.
 */
export function patchGeneratedNixpacksDockerfile(
  dockerfileContent: string,
  opts: {
    port: number;
    extraBuildArgKeys?: readonly string[];
  },
): string {
  if (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535) {
    throw new Error(`Invalid port (${opts.port}): must be an integer between 1 and 65535`);
  }

  const lines = dockerfileContent.split(/\r?\n/);
  const declaredArgs = new Set<string>();
  let firstFromIdx = -1;

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (firstFromIdx === -1 && /^FROM\s+/i.test(trimmed)) {
      firstFromIdx = i;
    }
    const argMatch = /^ARG\s+(.+)$/i.exec(trimmed);
    if (argMatch?.[1]) {
      for (const token of argMatch[1].trim().split(/\s+/)) {
        const name = token.split('=')[0]?.trim();
        if (name) declaredArgs.add(name);
      }
    }
  }

  if (firstFromIdx === -1) {
    throw new Error('Generated Nixpacks Dockerfile is missing a FROM instruction');
  }

  const extraArgLines: string[] = [];
  for (const key of opts.extraBuildArgKeys ?? []) {
    if (!BUILD_ARG_KEY_REGEX.test(key) || isReservedEnvVarKey(key)) {
      throw new Error(`Invalid or reserved build argument key "${key}"`);
    }
    if (!declaredArgs.has(key)) {
      declaredArgs.add(key);
      extraArgLines.push(`ARG ${key}`);
    }
  }

  if (extraArgLines.length > 0) {
    lines.splice(firstFromIdx + 1, 0, ...extraArgLines);
  }

  // Ensure the final stage always has ENV PORT=<port> in its image Config.Env
  // (Nixpacks's Go provider uses a multi-stage `FROM ubuntu:noble` stage that omits ENV PORT).
  while (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  lines.push('', `ENV PORT=${opts.port}`, '');

  return lines.join('\n');
}

function isStrictlyInside(candidate: string, root: string): boolean {
  return candidate.startsWith(`${root}${sep}`);
}

/**
 * Recursively scans the repository working tree before ANY `nixpacks` invocation and fails
 * closed if any symlink is dangling/unresolvable or resolves outside `resolvedRepoRoot`.
 * Because `nixpacks` runs unsandboxed in the worker's mount/PID namespace, an unchecked
 * committed symlink (e.g. `Procfile -> /run/secrets/github-app.pem` or `/proc/1/environ`)
 * could otherwise be read by `nixpacks` and echoed into the generated plan or Dockerfile.
 */
export async function assertNoUnsafeRepoSymlinks(
  currentDir: string,
  resolvedRepoRoot: string,
): Promise<void> {
  const entries = await readdir(currentDir);
  for (const name of entries) {
    const entryPath = join(currentDir, name);
    const relPath = relative(resolvedRepoRoot, entryPath) || name;
    const st = await lstat(entryPath);

    if (st.isSymbolicLink()) {
      let resolvedTarget: string;
      try {
        resolvedTarget = await realpath(entryPath);
      } catch {
        throw new Error(
          `Refusing Nixpacks autobuild: repository contains dangling or unresolvable symlink "${relPath}"`,
        );
      }
      if (
        resolvedTarget !== resolvedRepoRoot &&
        !isStrictlyInside(resolvedTarget, resolvedRepoRoot)
      ) {
        throw new Error(
          `Refusing Nixpacks autobuild: symlink "${relPath}" resolves outside repository root`,
        );
      }
      continue;
    }

    if (currentDir === resolvedRepoRoot && name === '.git') {
      continue;
    }

    if (st.isDirectory()) {
      await assertNoUnsafeRepoSymlinks(entryPath, resolvedRepoRoot);
    } else if (!st.isFile()) {
      throw new Error(
        `Refusing Nixpacks autobuild: unsupported special file "${relPath}"`,
      );
    }
  }
}

async function copyRegularTreeNoSymlinks(
  srcDir: string,
  destDir: string,
  resolvedSrcRoot: string,
): Promise<void> {
  const entries = await readdir(srcDir);
  for (const name of entries) {
    // Never copy Nixpacks's generated build.sh into the build context
    if (srcDir === resolvedSrcRoot && name === 'build.sh') {
      continue;
    }
    const srcPath = join(srcDir, name);
    const destPath = join(destDir, name);
    const st = await lstat(srcPath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to stage symlink in Nixpacks output: "${name}"`);
    }
    const resolvedSrc = await realpath(srcPath);
    if (!isStrictlyInside(resolvedSrc, resolvedSrcRoot)) {
      throw new Error(`Refusing to stage Nixpacks path outside output directory: "${name}"`);
    }
    if (st.isDirectory()) {
      await mkdir(destPath);
      await copyRegularTreeNoSymlinks(srcPath, destPath, resolvedSrcRoot);
    } else if (st.isFile()) {
      await copyFile(srcPath, destPath, constants.COPYFILE_EXCL);
    } else {
      throw new Error(`Refusing to stage non-regular file in Nixpacks output: "${name}"`);
    }
  }
}

/**
 * Stages generated `.nixpacks/` files from a worker-owned temp directory into `<targetDir>/.nixpacks`.
 * Fails closed if `<targetDir>/.nixpacks` already exists (file, directory, or symlink) or if
 * any generated path escapes containment.
 */
export async function stageNixpacksDirSafely(opts: {
  srcNixpacksDir: string;
  targetDir: string;
  resolvedRepoRoot: string;
}): Promise<string> {
  const destDir = join(opts.targetDir, '.nixpacks');

  // Fail closed if the repository already contains `.nixpacks` (including dangling symlinks)
  let alreadyExists = false;
  try {
    await lstat(destDir);
    alreadyExists = true;
  } catch (err: unknown) {
    const code = (err as { code?: string })?.code;
    if (code !== 'ENOENT') throw err;
  }
  if (alreadyExists) {
    throw new Error(
      'Refusing Nixpacks autobuild: repository already contains a ".nixpacks" path',
    );
  }

  const resolvedSrcRoot = await realpath(opts.srcNixpacksDir);
  await mkdir(destDir);
  try {
    await copyRegularTreeNoSymlinks(resolvedSrcRoot, destDir, resolvedSrcRoot);

    const dockerfilePath = join(destDir, 'Dockerfile');
    const dfLstat = await lstat(dockerfilePath);
    if (dfLstat.isSymbolicLink() || !dfLstat.isFile()) {
      throw new Error('Generated Nixpacks Dockerfile is not a regular file');
    }
    const resolvedDockerfile = await realpath(dockerfilePath);
    if (!isStrictlyInside(resolvedDockerfile, opts.resolvedRepoRoot)) {
      throw new Error('Generated Nixpacks Dockerfile resolves outside repository context directory');
    }
    return resolvedDockerfile;
  } catch (err) {
    await rm(destDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

export interface GenerateNixpacksOptions {
  targetDir: string;
  resolvedRepoRoot: string;
  port: number;
  extraBuildArgKeys?: readonly string[];
  signal: AbortSignal;
  onLog?: LogHandler;
  runProcessImpl?: typeof runProcess;
  nixpacksBin?: string;
}

export interface GeneratedNixpacksBuild {
  dockerfilePath: string;
  planBuildArgs: Record<string, string>;
  cleanup: () => Promise<void>;
}

/**
 * Generates a Dockerfile and supporting `.nixpacks/` files via `nixpacks plan` and
 * `nixpacks build <targetDir> --out <tmpOutDir>`, patches in final-stage `ENV PORT=<port>`
 * and any extra `ARG` declarations, and safely stages `.nixpacks/` into `targetDir`.
 *
 * The caller MUST invoke `cleanup()` in a `finally` block.
 */
export async function generateNixpacksBuild(
  opts: GenerateNixpacksOptions,
): Promise<GeneratedNixpacksBuild> {
  if (opts.signal.aborted) {
    throw new AbortError('Nixpacks generation aborted before start');
  }

  if (
    opts.targetDir !== opts.resolvedRepoRoot &&
    !isStrictlyInside(opts.targetDir, opts.resolvedRepoRoot)
  ) {
    throw new Error('Invalid targetDir: resolves outside repository context directory');
  }

  // Must run BEFORE any nixpacks subprocess call so Nixpacks never follows dangling or
  // external symlinks inside the worker container's filesystem.
  await assertNoUnsafeRepoSymlinks(opts.resolvedRepoRoot, opts.resolvedRepoRoot);

  const nixpacksBin =
    opts.nixpacksBin ?? process.env['REAPD_NIXPACKS_BIN']?.trim() ?? 'nixpacks';
  const runProcessFn = opts.runProcessImpl ?? runProcess;
  const tmpOutDir = await mkdtemp(join(tmpdir(), 'reapd-nixpacks-'));
  const stagedDir = join(opts.targetDir, '.nixpacks');
  let stagedCreated = false;

  const cleanup = async (): Promise<void> => {
    if (stagedCreated) {
      await rm(stagedDir, { recursive: true, force: true }).catch(() => {});
    }
    await rm(tmpOutDir, { recursive: true, force: true }).catch(() => {});
  };

  try {
    const minimalEnv = buildMinimalNixpacksEnv(tmpOutDir);
    const portArg = `PORT=${opts.port}`;

    // 1. Run `nixpacks plan` with a bounded timeout and 1 MiB stdout cap to read safe build defaults
    const planAbort = new AbortController();
    const planTimeout = AbortSignal.timeout(NIXPACKS_GENERATE_TIMEOUT_MS);
    const planSignal = AbortSignal.any([opts.signal, planTimeout, planAbort.signal]);
    const planChunks: string[] = [];
    let planBytes = 0;
    let planOversized = false;

    try {
      await runProcessFn({
        cmd: nixpacksBin,
        args: ['plan', opts.targetDir, '--env', portArg],
        cwd: tmpOutDir,
        env: minimalEnv,
        inheritEnv: false,
        signal: planSignal,
        onLog: (stream, line) => {
          if (stream === 'stdout') {
            planBytes += Buffer.byteLength(line, 'utf8') + 1;
            if (planBytes > MAX_NIXPACKS_PLAN_BYTES) {
              planOversized = true;
              planAbort.abort();
              return;
            }
            planChunks.push(line);
          } else {
            opts.onLog?.(stream, line);
          }
        },
      });
    } catch (err: unknown) {
      if (planOversized) {
        throw new Error(
          `Nixpacks plan output exceeded ${MAX_NIXPACKS_PLAN_BYTES} bytes limit`,
        );
      }
      if ((err as { code?: string })?.code === 'ENOENT') {
        throw new Error(
          `Nixpacks binary "${nixpacksBin}" not found (install nixpacks or disable REAPD_ENABLE_AUTOBUILD)`,
        );
      }
      throw err;
    }

    const planBuildArgs = extractSafePlanBuildArgs(planChunks.join('\n'));

    // 2. Run `nixpacks build <targetDir> --out <tmpOutDir> --env PORT=<port>`
    const buildTimeout = AbortSignal.timeout(NIXPACKS_GENERATE_TIMEOUT_MS);
    const buildSignal = AbortSignal.any([opts.signal, buildTimeout]);

    try {
      await runProcessFn({
        cmd: nixpacksBin,
        args: ['build', opts.targetDir, '--out', tmpOutDir, '--env', portArg],
        cwd: tmpOutDir,
        env: minimalEnv,
        inheritEnv: false,
        signal: buildSignal,
        onLog: opts.onLog,
      });
    } catch (err: unknown) {
      if ((err as { code?: string })?.code === 'ENOENT') {
        throw new Error(
          `Nixpacks binary "${nixpacksBin}" not found (install nixpacks or disable REAPD_ENABLE_AUTOBUILD)`,
        );
      }
      throw err;
    }

    // 3. Patch generated Dockerfile (add extra same-repo ARG declarations + final-stage ENV PORT)
    const rawDockerfilePath = join(tmpOutDir, '.nixpacks', 'Dockerfile');
    const rawDockerfile = await readFile(rawDockerfilePath, 'utf8');
    const patchedDockerfile = patchGeneratedNixpacksDockerfile(rawDockerfile, {
      port: opts.port,
      ...(opts.extraBuildArgKeys ? { extraBuildArgKeys: opts.extraBuildArgKeys } : {}),
    });
    await writeFile(rawDockerfilePath, patchedDockerfile, 'utf8');

    // 4. Safely stage `.nixpacks/` into `targetDir` (rejecting symlinks or pre-existing `.nixpacks`)
    const dockerfilePath = await stageNixpacksDirSafely({
      srcNixpacksDir: join(tmpOutDir, '.nixpacks'),
      targetDir: opts.targetDir,
      resolvedRepoRoot: opts.resolvedRepoRoot,
    });
    stagedCreated = true;

    return {
      dockerfilePath,
      planBuildArgs,
      cleanup,
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
}
