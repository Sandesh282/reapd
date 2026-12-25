// packages/types/src/schemas/reapd-config.test.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clampReapdConfig,
  DEFAULT_REAPD_HOST_CEILINGS,
  parseReapdHostCeilings,
  parseReapdStuckThresholdMinutes,
  ReapdConfigSchema,
} from './reapd-config.js';

void test('ReapdConfigSchema parses valid full and minimal manifests and normalizes relative paths', () => {
  const empty = ReapdConfigSchema.parse({});
  assert.deepEqual(empty, {});

  const full = ReapdConfigSchema.parse({
    $schema: 'https://reapd.sh/schemas/reapd.json',
    dockerfile: './docker/Dockerfile.web',
    context: './services/web/',
    port: 8181,
    healthPath: '/readyz?probe=1',
    healthTimeoutSec: 90,
    buildTimeoutSec: 900,
    resources: {
      memoryMb: 2048,
      cpus: 1.5,
      pids: 256,
    },
    smoke: {
      path: '/app/dashboard',
    },
  });

  assert.equal(full.dockerfile, 'docker/Dockerfile.web');
  assert.equal(full.context, 'services/web');
  assert.equal(full.port, 8181);
  assert.equal(full.healthPath, '/readyz?probe=1');
  assert.equal(full.smoke?.path, '/app/dashboard');

  const rootCtx = ReapdConfigSchema.parse({ context: './' });
  assert.equal(rootCtx.context, '.');
});

void test('ReapdConfigSchema rejects unknown keys, path traversal, protocol-relative paths, and invalid bounds', () => {
  // Unknown keys (.strict())
  assert.equal(ReapdConfigSchema.safeParse({ unknownKey: true }).success, false);
  assert.equal(ReapdConfigSchema.safeParse({ resources: { gpu: 1 } }).success, false);
  assert.equal(ReapdConfigSchema.safeParse({ smoke: { url: 'https://evil.com' } }).success, false);

  // Path traversal / absolute / backslash / dot-only dockerfile
  for (const badDockerfile of [
    '',
    '.',
    './',
    '/etc/passwd',
    '../Dockerfile',
    'docker/../../Dockerfile',
    '~root/Dockerfile',
    'docker\\Dockerfile',
    'docker/Dockerfile\0',
  ]) {
    assert.equal(
      ReapdConfigSchema.safeParse({ dockerfile: badDockerfile }).success,
      false,
      `Expected dockerfile=${JSON.stringify(badDockerfile)} to fail`,
    );
  }

  for (const badContext of ['', '/abs/path', '../escape', 'a/../../b', 'win\\dir', '~']) {
    assert.equal(
      ReapdConfigSchema.safeParse({ context: badContext }).success,
      false,
      `Expected context=${JSON.stringify(badContext)} to fail`,
    );
  }

  // HTTP paths: reject missing leading '/', protocol-relative '//evil.com', '/\evil.com', whitespace/CRLF
  for (const badHttpPath of [
    '',
    'health',
    '//evil.com/health',
    '/\\evil.com',
    '/health\r\nX-Injected: 1',
    '/health path',
  ]) {
    assert.equal(
      ReapdConfigSchema.safeParse({ healthPath: badHttpPath }).success,
      false,
      `Expected healthPath=${JSON.stringify(badHttpPath)} to fail`,
    );
    assert.equal(
      ReapdConfigSchema.safeParse({ smoke: { path: badHttpPath } }).success,
      false,
      `Expected smoke.path=${JSON.stringify(badHttpPath)} to fail`,
    );
  }

  // Port and numeric floors
  assert.equal(ReapdConfigSchema.safeParse({ port: 0 }).success, false);
  assert.equal(ReapdConfigSchema.safeParse({ port: 65536 }).success, false);
  assert.equal(ReapdConfigSchema.safeParse({ port: 3000.5 }).success, false);
  assert.equal(ReapdConfigSchema.safeParse({ resources: { memoryMb: 16 } }).success, false);
  assert.equal(ReapdConfigSchema.safeParse({ resources: { cpus: 0.01 } }).success, false);
  assert.equal(ReapdConfigSchema.safeParse({ resources: { pids: 2 } }).success, false);
  assert.equal(ReapdConfigSchema.safeParse({ buildTimeoutSec: 2 }).success, false);
  assert.equal(ReapdConfigSchema.safeParse({ healthTimeoutSec: 1 }).success, false);
});

void test('clampReapdConfig applies defaults and clamps over-budget values to operator ceilings', () => {
  const defaults = clampReapdConfig({});
  assert.deepEqual(defaults, {
    config: {
      context: '.',
      port: 3000,
      healthPath: '/health',
      healthTimeoutMs: 30_000,
      buildTimeoutMs: 300_000,
      memoryBytes: 512 * 1024 * 1024,
      nanoCpus: 500_000_000,
      pidsLimit: 100,
      smokePath: '/',
    },
    clampedFields: [],
  });

  const ceilings = parseReapdHostCeilings({
    REAPD_MAX_MEMORY_MB: '1024',
    REAPD_MAX_CPUS: '1.25',
    REAPD_MAX_PIDS: '200',
    REAPD_MAX_BUILD_TIMEOUT_SEC: '600',
    REAPD_MAX_HEALTH_TIMEOUT_SEC: '60',
  });

  const parsed = ReapdConfigSchema.parse({
    dockerfile: 'docker/Dockerfile.app',
    context: 'apps/web',
    port: 8080,
    healthPath: '/readyz',
    healthTimeoutSec: 180,
    buildTimeoutSec: 1800,
    resources: {
      memoryMb: 8192,
      cpus: 4,
      pids: 1000,
    },
    smoke: {
      path: '/welcome',
    },
  });

  const clamped = clampReapdConfig(parsed, ceilings);
  assert.equal(clamped.config.dockerfile, 'docker/Dockerfile.app');
  assert.equal(clamped.config.context, 'apps/web');
  assert.equal(clamped.config.port, 8080);
  assert.equal(clamped.config.healthPath, '/readyz');
  assert.equal(clamped.config.healthTimeoutMs, 60_000);
  assert.equal(clamped.config.buildTimeoutMs, 600_000);
  assert.equal(clamped.config.memoryBytes, 1024 * 1024 * 1024);
  assert.equal(clamped.config.nanoCpus, 1_250_000_000);
  assert.equal(clamped.config.pidsLimit, 200);
  assert.equal(clamped.config.smokePath, '/welcome');
  assert.equal(clamped.clampedFields.length, 5);

  // Unset or blank env vars use DEFAULT_REAPD_HOST_CEILINGS
  assert.deepEqual(
    parseReapdHostCeilings({ REAPD_MAX_MEMORY_MB: '   ' }),
    DEFAULT_REAPD_HOST_CEILINGS,
  );

  // Set but malformed, below-floor, or non-integer values throw explicitly (never silently widen)
  assert.throws(
    () => parseReapdHostCeilings({ REAPD_MAX_MEMORY_MB: '1G' }),
    /Invalid REAPD_MAX_MEMORY_MB="1G"/,
  );
  assert.throws(
    () => parseReapdHostCeilings({ REAPD_MAX_CPUS: '0,5' }),
    /Invalid REAPD_MAX_CPUS="0,5"/,
  );
  assert.throws(
    () => parseReapdHostCeilings({ REAPD_MAX_PIDS: '100.5' }),
    /Invalid REAPD_MAX_PIDS="100.5"/,
  );
  assert.throws(
    () => parseReapdHostCeilings({ REAPD_MAX_MEMORY_MB: '-10' }),
    /Invalid REAPD_MAX_MEMORY_MB="-10"/,
  );

  // Build timeout ceiling must stay below the reconciler stuck-build threshold (default 20m - 180s = 1020s)
  assert.throws(
    () => parseReapdHostCeilings({ REAPD_MAX_BUILD_TIMEOUT_SEC: '3600' }),
    /Invalid REAPD_MAX_BUILD_TIMEOUT_SEC="3600": must not exceed 1020s/,
  );
  const raisedStuckCeilings = parseReapdHostCeilings({
    REAPD_STUCK_THRESHOLD_MINUTES: '70',
    REAPD_MAX_BUILD_TIMEOUT_SEC: '3600',
  });
  assert.equal(raisedStuckCeilings.maxBuildTimeoutSec, 3600);
});

void test('health timeout ceiling and stuck threshold are validated against the reconciler window', () => {
  assert.throws(
    () => parseReapdHostCeilings({ REAPD_MAX_HEALTH_TIMEOUT_SEC: '1800' }),
    /Invalid REAPD_MAX_HEALTH_TIMEOUT_SEC="1800": must not exceed 1020s/,
  );
  const short = parseReapdHostCeilings({ REAPD_STUCK_THRESHOLD_MINUTES: '4' });
  assert.equal(short.maxBuildTimeoutSec, 60);
  assert.equal(short.maxHealthTimeoutSec, 60);

  // Blank REAPD_STUCK_THRESHOLD_MINUTES falls back to REAPD_STUCK_BUILD_MINUTES alias
  assert.equal(
    parseReapdStuckThresholdMinutes({
      REAPD_STUCK_THRESHOLD_MINUTES: '  ',
      REAPD_STUCK_BUILD_MINUTES: '30',
    }),
    30,
  );
  assert.throws(
    () => parseReapdStuckThresholdMinutes({ REAPD_STUCK_THRESHOLD_MINUTES: '20m' }),
    /Invalid REAPD_STUCK_THRESHOLD_MINUTES="20m"/,
  );
});
