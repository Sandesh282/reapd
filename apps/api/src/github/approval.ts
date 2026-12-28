// apps/api/src/github/approval.ts
// Fail-closed GitHub REST verification for fork PR preview approvals (#33).
// Mints a single-repo installation token scoped strictly to `metadata:read` + `pull_requests:read`,
// verifies the commenter has `write` or `admin` permission (GitHub maps `maintain` -> `write`),
// and confirms the target PR is open, originates from a fork, and its live head SHA matches the
// approved 40-char SHA in the comment.

import { createSign } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';

const REPO_ROOT = resolve(import.meta.dirname, '../../../../');
const DEFAULT_GITHUB_API_BASE_URL = 'https://api.github.com';
const SAFE_GITHUB_SEGMENT_REGEX = /^[A-Za-z0-9._-]+$/;
const ALLOWED_PERMISSIONS = new Set(['write', 'admin']);

export interface VerifyForkApprovalOptions {
  installationId: number;
  owner: string;
  repo: string;
  baseRepoId: number;
  prNumber: number;
  username: string;
  approvedSha: string;
  apiBaseUrl?: string;
  signal?: AbortSignal;
}

export type ForkApprovalVerificationResult =
  | {
      approved: true;
      prTitle: string;
      headSha: string;
      branchName: string;
      authorLogin: string;
    }
  | {
      approved: false;
      reason:
        | 'credentials_missing'
        | 'permission_denied'
        | 'pr_not_open'
        | 'not_a_fork'
        | 'sha_mismatch'
        | 'github_api_error';
      detail: string;
    };

function getGitHubApiBaseUrl(override?: string): string {
  const envUrl =
    process.env['NODE_ENV'] !== 'production' ? process.env['GITHUB_API_URL'] : undefined;
  const raw = override ?? envUrl ?? DEFAULT_GITHUB_API_BASE_URL;
  return raw.replace(/\/+$/, '');
}

function base64UrlEncode(str: string): string {
  return Buffer.from(str, 'utf8').toString('base64url');
}

function signGitHubAppJwt(appId: string, privateKeyPem: string): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64UrlEncode(
    JSON.stringify({
      iat: nowSec - 60,
      exp: nowSec + 9 * 60,
      iss: appId,
    }),
  );

  const signingInput = `${header}.${payload}`;
  const signer = createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();

  const signature = signer.sign(privateKeyPem, 'base64url');
  return `${signingInput}.${signature}`;
}

async function mintReadOnlyApprovalToken(opts: {
  installationId: number;
  repoName: string;
  baseUrl: string;
  signal: AbortSignal;
}): Promise<{ ok: true; token: string } | { ok: false; reason: 'credentials_missing' | 'github_api_error'; detail: string }> {
  const appId = process.env['GITHUB_APP_ID']?.trim();
  const inlineKey = process.env['GITHUB_PRIVATE_KEY']?.trim();
  const keyPath = process.env['GITHUB_PRIVATE_KEY_PATH']?.trim();

  if (!appId || (!inlineKey && !keyPath) || opts.installationId <= 0) {
    return {
      ok: false,
      reason: 'credentials_missing',
      detail: 'GITHUB_APP_ID and GITHUB_PRIVATE_KEY (or GITHUB_PRIVATE_KEY_PATH) are required to verify fork approvals',
    };
  }

  let privateKeyPem: string;
  try {
    if (inlineKey) {
      privateKeyPem = inlineKey.replace(/\\n/g, '\n');
    } else {
      const resolvedKeyPath = isAbsolute(keyPath!) ? keyPath! : resolve(REPO_ROOT, keyPath!);
      privateKeyPem = await readFile(resolvedKeyPath, 'utf8');
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      reason: 'credentials_missing',
      detail: `Failed to read GitHub App private key: ${msg}`,
    };
  }

  let jwt: string;
  try {
    jwt = signGitHubAppJwt(appId, privateKeyPem);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      reason: 'credentials_missing',
      detail: `Failed to sign GitHub App JWT: ${msg}`,
    };
  }

  try {
    const res = await fetch(
      `${opts.baseUrl}/app/installations/${opts.installationId}/access_tokens`,
      {
        method: 'POST',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${jwt}`,
          'Content-Type': 'application/json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'reapd-api',
        },
        body: JSON.stringify({
          repositories: [opts.repoName],
          permissions: { metadata: 'read', pull_requests: 'read' },
        }),
        signal: opts.signal,
      },
    );

    if (!res.ok) {
      return {
        ok: false,
        reason: 'github_api_error',
        detail: `Failed to mint GitHub installation token (HTTP ${res.status})`,
      };
    }

    const data = (await res.json()) as { token?: unknown };
    if (typeof data.token !== 'string' || !data.token) {
      return {
        ok: false,
        reason: 'github_api_error',
        detail: 'GitHub installation token response did not contain a token',
      };
    }

    return { ok: true, token: data.token };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      reason: 'github_api_error',
      detail: `GitHub token request failed: ${msg}`,
    };
  }
}

/**
 * Verifies a maintainer's `/reapd preview <40-char sha>` approval live against GitHub's REST API.
 * Always fails closed on missing credentials, network/API errors, insufficient permission,
 * closed PRs, non-fork PRs, or SHA mismatch.
 */
export async function verifyForkPreviewApproval(
  opts: VerifyForkApprovalOptions,
): Promise<ForkApprovalVerificationResult> {
  if (
    !SAFE_GITHUB_SEGMENT_REGEX.test(opts.owner) ||
    !SAFE_GITHUB_SEGMENT_REGEX.test(opts.repo) ||
    !SAFE_GITHUB_SEGMENT_REGEX.test(opts.username)
  ) {
    return {
      approved: false,
      reason: 'permission_denied',
      detail: 'Invalid GitHub owner, repository, or username',
    };
  }

  const baseUrl = getGitHubApiBaseUrl(opts.apiBaseUrl);
  const timeoutSignal = AbortSignal.timeout(10_000);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;

  const minted = await mintReadOnlyApprovalToken({
    installationId: opts.installationId,
    repoName: opts.repo,
    baseUrl,
    signal,
  });
  if (!minted.ok) {
    return { approved: false, reason: minted.reason, detail: minted.detail };
  }

  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${minted.token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'reapd-api',
  };

  const ownerEnc = encodeURIComponent(opts.owner);
  const repoEnc = encodeURIComponent(opts.repo);
  const userEnc = encodeURIComponent(opts.username);

  // 1. Live collaborator permission check (write or admin; GitHub maps maintain -> write)
  try {
    const permRes = await fetch(
      `${baseUrl}/repos/${ownerEnc}/${repoEnc}/collaborators/${userEnc}/permission`,
      { method: 'GET', headers, signal },
    );

    if (permRes.status === 404) {
      return {
        approved: false,
        reason: 'permission_denied',
        detail: `User "${opts.username}" is not a collaborator on ${opts.owner}/${opts.repo}`,
      };
    }
    if (!permRes.ok) {
      return {
        approved: false,
        reason: 'github_api_error',
        detail: `Collaborator permission check failed (HTTP ${permRes.status})`,
      };
    }

    const permData = (await permRes.json()) as { permission?: unknown };
    const permission = typeof permData.permission === 'string' ? permData.permission.toLowerCase() : '';
    if (!ALLOWED_PERMISSIONS.has(permission)) {
      return {
        approved: false,
        reason: 'permission_denied',
        detail: `User "${opts.username}" has permission "${permission || 'unknown'}" (requires write or admin)`,
      };
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      approved: false,
      reason: 'github_api_error',
      detail: `Collaborator permission check error: ${msg}`,
    };
  }

  // 2. Live PR state, fork status, and head SHA check
  try {
    const prRes = await fetch(
      `${baseUrl}/repos/${ownerEnc}/${repoEnc}/pulls/${opts.prNumber}`,
      { method: 'GET', headers, signal },
    );
    if (!prRes.ok) {
      return {
        approved: false,
        reason: 'github_api_error',
        detail: `Pull request lookup failed (HTTP ${prRes.status})`,
      };
    }

    const pr = (await prRes.json()) as {
      state?: unknown;
      title?: unknown;
      user?: { login?: unknown };
      head?: { sha?: unknown; ref?: unknown; repo?: { id?: unknown } | null };
      base?: { repo?: { id?: unknown } | null };
    };

    if (pr.state !== 'open') {
      return {
        approved: false,
        reason: 'pr_not_open',
        detail: `PR #${opts.prNumber} is not open (state=${String(pr.state ?? 'unknown')})`,
      };
    }

    const headRepoId = typeof pr.head?.repo?.id === 'number' ? pr.head.repo.id : null;
    const baseRepoId = typeof pr.base?.repo?.id === 'number' ? pr.base.repo.id : opts.baseRepoId;
    if (headRepoId !== null && headRepoId === baseRepoId) {
      return {
        approved: false,
        reason: 'not_a_fork',
        detail: `PR #${opts.prNumber} is a same-repository PR (not an external fork)`,
      };
    }

    const liveHeadSha = typeof pr.head?.sha === 'string' ? pr.head.sha.toLowerCase() : '';
    const expectedSha = opts.approvedSha.toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(liveHeadSha) || liveHeadSha !== expectedSha) {
      return {
        approved: false,
        reason: 'sha_mismatch',
        detail: `Approved SHA ${expectedSha.slice(0, 7)} does not match PR #${opts.prNumber} current head ${liveHeadSha.slice(0, 7) || 'unknown'}`,
      };
    }

    const branchName = typeof pr.head?.ref === 'string' && pr.head.ref ? pr.head.ref : `pr-${opts.prNumber}`;
    const prTitle = typeof pr.title === 'string' ? pr.title : `PR #${opts.prNumber}`;
    const authorLogin = typeof pr.user?.login === 'string' ? pr.user.login : 'unknown';

    return {
      approved: true,
      prTitle,
      headSha: liveHeadSha,
      branchName,
      authorLogin,
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      approved: false,
      reason: 'github_api_error',
      detail: `Pull request lookup error: ${msg}`,
    };
  }
}
