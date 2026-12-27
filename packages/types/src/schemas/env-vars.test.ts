// packages/types/src/schemas/env-vars.test.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isReservedEnvVarKey,
  RepoEnvVarKeySchema,
  UpsertRepoEnvVarsRequestSchema,
} from './env-vars.js';

void test('RepoEnvVarKeySchema accepts valid POSIX names and blocks reserved/REAPD_*/invalid keys', () => {
  assert.equal(RepoEnvVarKeySchema.parse('DATABASE_URL'), 'DATABASE_URL');
  assert.equal(RepoEnvVarKeySchema.parse('NEXT_PUBLIC_API_URL'), 'NEXT_PUBLIC_API_URL');
  assert.equal(RepoEnvVarKeySchema.parse('_CUSTOM_FLAG_1'), '_CUSTOM_FLAG_1');

  for (const blocked of [
    'PATH',
    'path',
    'LD_PRELOAD',
    'NODE_OPTIONS',
    'NODE_EXTRA_CA_CERTS',
    'DOCKER_HOST',
    'DOCKER_TLS_VERIFY',
    'docker_custom',
    'BUILDKIT_SYNTAX',
    'BUILDKIT_CACHE_MOUNT_NS',
    'buildkit_inline_cache',
    'BUILDX_CONFIG',
    'buildx_builder',
    'TMPDIR',
    'REAPD_PREVIEW',
    'REAPD_ISOLATION_MARKER',
    'reapd_custom',
    '1INVALID_START',
    'BAD-HYPHEN',
    'SPACE IN KEY',
    '',
  ]) {
    assert.equal(
      RepoEnvVarKeySchema.safeParse(blocked).success,
      false,
      `Expected key ${JSON.stringify(blocked)} to be rejected`,
    );
  }

  assert.equal(isReservedEnvVarKey('LD_PRELOAD'), true);
  assert.equal(isReservedEnvVarKey('REAPD_PR_NUMBER'), true);
  assert.equal(isReservedEnvVarKey('BUILDKIT_SYNTAX'), true);
  assert.equal(isReservedEnvVarKey('BUILDX_CONFIG'), true);
  assert.equal(isReservedEnvVarKey('DOCKER_CERT_PATH'), true);
  assert.equal(isReservedEnvVarKey('STRIPE_SECRET_KEY'), false);
});

void test('UpsertRepoEnvVarsRequestSchema normalizes single and batch payloads and rejects duplicates/NUL/unknown fields', () => {
  const single = UpsertRepoEnvVarsRequestSchema.parse({
    key: 'API_KEY',
    value: 'sk_test_1234567890',
  });
  assert.deepEqual(single, [
    { key: 'API_KEY', value: 'sk_test_1234567890', isBuildArg: false },
  ]);

  const batch = UpsertRepoEnvVarsRequestSchema.parse({
    variables: [
      { key: 'DATABASE_URL', value: 'postgres://u:p@db:5432/app' },
      { key: 'NEXT_PUBLIC_URL', value: 'https://api.example.com', isBuildArg: true },
    ],
  });
  assert.equal(batch.length, 2);
  assert.equal(batch[0]?.isBuildArg, false);
  assert.equal(batch[1]?.isBuildArg, true);

  // Duplicate keys in batch -> rejected
  assert.equal(
    UpsertRepoEnvVarsRequestSchema.safeParse({
      variables: [
        { key: 'DUP_KEY', value: 'one' },
        { key: 'DUP_KEY', value: 'two' },
      ],
    }).success,
    false,
  );

  // NUL byte in value -> rejected
  assert.equal(
    UpsertRepoEnvVarsRequestSchema.safeParse({
      key: 'BAD_VAL',
      value: 'abc\0def',
    }).success,
    false,
  );

  // Short non-secret config values (<8 chars) remain allowed (documented as unmasked in logs)
  const shortCfg = UpsertRepoEnvVarsRequestSchema.parse({
    variables: [
      { key: 'PORT', value: '8080' },
      { key: 'DEBUG', value: '1' },
    ],
  });
  assert.equal(shortCfg.length, 2);

  // Unknown property (.strict()) -> rejected
  assert.equal(
    UpsertRepoEnvVarsRequestSchema.safeParse({
      key: 'API_KEY',
      value: 'val',
      extra: true,
    }).success,
    false,
  );
});
