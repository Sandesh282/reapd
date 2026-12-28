// apps/worker/src/builder/git-clone.ts
// Ephemeral Git shallow clone at an exact commit SHA or ref.
// Supports AbortSignal cancellation (for commit superseding) and deterministic cleanup.

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AbortError } from '@reapd/docker-client';
import { runProcess } from './run-process.js';

export interface CloneRepoOptions {
  /** Repository URL or local git path */
  repoUrl: string;
  /** Exact 40-char commit SHA (or ref/branch for local testing) */
  commitSha: string;
  /** Optional explicit remote ref to fetch (e.g. `refs/pull/42/head` for fork PRs); defaults to `commitSha` */
  fetchRef?: string;
  /** Unique deployment identifier used to namespace the temp folder */
  deploymentId: string;
  /** Optional GitHub installation token for private repos */
  authToken?: string;
  /** Cancellation signal */
  signal: AbortSignal;
  /** Optional callback for streaming stdout/stderr lines */
  onLog?: (stream: 'stdout' | 'stderr', line: string) => void;
}

export interface CloneResult {
  workDir: string;
  resolvedSha: string;
  cleanup: () => Promise<void>;
}

/**
 * Shallow-clones `repoUrl` at `commitSha` into `/tmp/reapd-build-<deploymentId>-XXXX`.
 * Uses `git init` + `git remote add origin` + `git fetch --depth 1 origin <sha>` + `git checkout FETCH_HEAD`
 * so only the exact commit tree is transferred over the wire.
 */
export async function cloneRepoAtSha(opts: CloneRepoOptions): Promise<CloneResult> {
  if (opts.signal.aborted) {
    throw new AbortError('Git clone aborted before start');
  }

  if (!opts.commitSha || opts.commitSha.startsWith('-') || /[\s\0]/.test(opts.commitSha)) {
    throw new Error(`Invalid commitSha or ref: ${JSON.stringify(opts.commitSha)}`);
  }
  if (
    opts.fetchRef !== undefined &&
    (!opts.fetchRef || opts.fetchRef.startsWith('-') || /[\s\0]/.test(opts.fetchRef))
  ) {
    throw new Error(`Invalid fetchRef: ${JSON.stringify(opts.fetchRef)}`);
  }

  const fetchTarget = opts.fetchRef ?? opts.commitSha;
  const workDir = await mkdtemp(join(tmpdir(), `reapd-build-${opts.deploymentId}-`));

  const cleanup = async (): Promise<void> => {
    await rm(workDir, { recursive: true, force: true });
  };

  try {
    const gitEnv = buildGitEnv(opts.authToken);
    // 2-minute hard cap so a hung network clone cannot block a worker slot indefinitely
    const cloneTimeout = AbortSignal.timeout(2 * 60 * 1000);
    const combinedSignal = AbortSignal.any([opts.signal, cloneTimeout]);

    const git = (args: string[]) =>
      runProcess({ cmd: 'git', args, cwd: workDir, env: gitEnv, signal: combinedSignal, onLog: opts.onLog });

    await git(['init', '--quiet']);
    await git(['remote', 'add', 'origin', '--', opts.repoUrl]);
    // '--' prevents a sha/ref that starts with '-' from being parsed as a flag
    await git(['fetch', '--depth', '1', '--no-tags', 'origin', '--', fetchTarget]);
    await git(['checkout', '--quiet', 'FETCH_HEAD']);

    let resolvedSha = '';
    await runProcess({
      cmd: 'git',
      args: ['rev-parse', 'HEAD'],
      cwd: workDir,
      env: gitEnv,
      signal: combinedSignal,
      onLog: (_stream, line) => {
        if (line.trim().length === 40) resolvedSha = line.trim();
      },
    });

    if (!resolvedSha) {
      throw new Error(
        `Could not resolve HEAD SHA after checkout (commitSha=${opts.commitSha})`
      );
    }

    // Hard TOCTOU guard: whenever an exact 40-char SHA was approved/expected (including
    // `refs/pull/<n>/head` fork clones), abort immediately if HEAD resolved to another commit.
    if (/^[0-9a-f]{40}$/i.test(opts.commitSha) && resolvedSha.toLowerCase() !== opts.commitSha.toLowerCase()) {
      throw new Error(
        `Checked-out commit SHA mismatch for ${fetchTarget}: expected ${opts.commitSha.toLowerCase()}, got ${resolvedSha.toLowerCase()}`
      );
    }

    return { workDir, resolvedSha, cleanup };
  } catch (err) {
    await cleanup().catch(() => {/* best-effort: original error takes priority */});
    throw err;
  }
}

/**
 * Builds the environment variables for `git` subprocesses.
 * If an installation authToken is provided, passes it via `GIT_CONFIG_*` env vars
 * scoped specifically to `https://github.com/` rather than embedding it in the remote URL
 * so it never appears in process args (`ps`), never persists on disk in `.git/config`,
 * and is never sent to non-GitHub redirect targets (fixes #3).
 */
export function buildGitEnv(token?: string): Record<string, string> {
  const env: Record<string, string> = {
    GIT_TERMINAL_PROMPT: '0',
    // Suppress GPG signing so a global commit.gpgsign=true doesn't hang tests
    GIT_CONFIG_COUNT: token ? '2' : '1',
    GIT_CONFIG_KEY_0: 'commit.gpgsign',
    GIT_CONFIG_VALUE_0: 'false',
  };

  if (token) {
    const basicAuth = Buffer.from(`x-access-token:${token}`).toString('base64');
    env['GIT_CONFIG_KEY_1'] = 'http.https://github.com/.extraHeader';
    env['GIT_CONFIG_VALUE_1'] = `Authorization: Basic ${basicAuth}`;
  }

  return env;
}
