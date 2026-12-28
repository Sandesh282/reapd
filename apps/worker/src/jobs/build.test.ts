// apps/worker/src/jobs/build.test.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import { createSanitizedBuildError, resolveBuildIsolationPolicy } from './build.js';

void test('createSanitizedBuildError strips raw message, original stack frames, and cause from rethrown errors', () => {
  const secret = 'super_secret_repo_token_987654';
  const innerCause = new Error(`inner cause leaking ${secret}`);
  const original = new Error(`docker build failed with ${secret} and ghs_OriginalToken12345678`, {
    cause: innerCause,
  });

  const { reason, error } = createSanitizedBuildError(original, [secret]);

  assert.notEqual(error, original);
  assert.equal(error.name, 'BuildJobError');
  assert.equal(error.message, reason);
  assert.ok(!error.message.includes(secret), 'sanitized message must not contain repo secret');
  assert.ok(!error.message.includes('ghs_OriginalToken12345678'), 'sanitized message must not contain GitHub token');
  assert.match(error.message, /\[REDACTED\]/);
  assert.match(error.message, /\[REDACTED_GITHUB_TOKEN\]/);

  // Original stack frames and cause must be completely stripped
  assert.equal(error.stack, `BuildJobError: ${reason}`);
  assert.ok(!error.stack?.includes('build.test.ts'), 'sanitized stack must not retain original stack frames');
  assert.equal('cause' in error, false, 'sanitized error must not carry original cause');
  assert.equal(error.cause, undefined);

  // Redacts BEFORE 512-char truncation so a secret at the boundary never leaks its prefix
  const boundaryErr = new Error(`${'a'.repeat(505)}${secret}`);
  const boundaryResult = createSanitizedBuildError(boundaryErr, [secret]);
  assert.equal(boundaryResult.reason, `${'a'.repeat(505)}[REDACTED]`.slice(0, 512));
});

void test('resolveBuildIsolationPolicy withholds repo env vars, disables autobuild, isolates cache per PR, fetches pull ref, and requires isolated BuildKit on forks', () => {
  const forkPolicy = resolveBuildIsolationPolicy({
    owner: 'org',
    name: 'repo',
    prNumber: 42,
    isFork: true,
  });
  assert.deepEqual(forkPolicy, {
    loadRepoEnvVars: false,
    requireIsolatedBuildkit: true,
    allowAutobuild: false,
    cacheNamespace: 'org/repo/pr-42',
    fetchRef: 'refs/pull/42/head',
  });

  const sameRepoPolicy = resolveBuildIsolationPolicy({
    owner: 'org',
    name: 'repo',
    prNumber: 42,
    isFork: false,
  });
  assert.deepEqual(sameRepoPolicy, {
    loadRepoEnvVars: true,
    requireIsolatedBuildkit: false,
    allowAutobuild: true,
    cacheNamespace: 'org/repo',
  });
});
