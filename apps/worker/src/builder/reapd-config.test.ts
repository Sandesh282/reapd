// apps/worker/src/builder/reapd-config.test.ts
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveBuildTargets } from './image-builder.js';
import { loadRepoReapdConfig, MAX_REAPD_CONFIG_BYTES } from './reapd-config.js';

void test('loadRepoReapdConfig returns defaults when reapd.json is absent and parses + clamps when present', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'reapd-cfg-test-'));
  try {
    const missing = await loadRepoReapdConfig(workDir, {});
    assert.equal(missing.found, false);
    assert.equal(missing.config.port, 3000);
    assert.equal(missing.config.healthPath, '/health');
    assert.equal(missing.config.smokePath, '/');
    assert.equal(missing.config.memoryBytes, 512 * 1024 * 1024);

    await writeFile(
      join(workDir, 'reapd.json'),
      `\uFEFF${JSON.stringify({
        $schema: 'https://reapd.sh/schemas/reapd.json',
        dockerfile: 'docker/Dockerfile.web',
        context: 'services/web',
        port: 8181,
        healthPath: '/readyz',
        healthTimeoutSec: 90,
        buildTimeoutSec: 1200,
        resources: {
          memoryMb: 4096,
          cpus: 3,
          pids: 600,
        },
        smoke: {
          path: '/app',
        },
      })}`,
    );

    const loaded = await loadRepoReapdConfig(
      workDir,
      {
        REAPD_MAX_MEMORY_MB: '1024',
        REAPD_MAX_CPUS: '1.5',
        REAPD_MAX_PIDS: '256',
        REAPD_MAX_BUILD_TIMEOUT_SEC: '600',
        REAPD_MAX_HEALTH_TIMEOUT_SEC: '60',
      },
      4,
    );

    assert.equal(loaded.found, true);
    assert.equal(loaded.config.dockerfile, 'docker/Dockerfile.web');
    assert.equal(loaded.config.context, 'services/web');
    assert.equal(loaded.config.port, 8181);
    assert.equal(loaded.config.healthPath, '/readyz');
    assert.equal(loaded.config.healthTimeoutMs, 60_000);
    assert.equal(loaded.config.buildTimeoutMs, 600_000);
    assert.equal(loaded.config.memoryBytes, 1024 * 1024 * 1024);
    assert.equal(loaded.config.nanoCpus, 1_500_000_000);
    assert.equal(loaded.config.pidsLimit, 256);
    assert.equal(loaded.config.smokePath, '/app');
    assert.equal(loaded.clampedFields.length, 5);

    // On a 1-vCPU host, maxCpus is further capped to hostCpus=1 even when REAPD_MAX_CPUS=2
    const singleCore = await loadRepoReapdConfig(workDir, { REAPD_MAX_CPUS: '2' }, 1);
    assert.equal(singleCore.config.nanoCpus, 1_000_000_000);
    assert.ok(singleCore.clampedFields.some((f) => f.includes('resources.cpus (3 -> 1)')));
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

void test('loadRepoReapdConfig rejects symlinked, oversized, malformed, and schema-invalid reapd.json files safely', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'reapd-cfg-sec-'));
  const outsideDir = await mkdtemp(join(tmpdir(), 'reapd-cfg-outside-'));
  try {
    const secretFile = join(outsideDir, 'secret.pem');
    await writeFile(secretFile, '-----BEGIN RSA PRIVATE KEY-----\nTOP_SECRET_KEY_MATERIAL\n');

    // 1. Symlinked reapd.json -> rejected before opening/reading
    await symlink(secretFile, join(workDir, 'reapd.json'));
    await assert.rejects(
      () => loadRepoReapdConfig(workDir, {}),
      /symlinks and directories are not allowed/,
    );
    await rm(join(workDir, 'reapd.json'));

    // 2. Malformed JSON -> rejected without echoing raw file contents
    await writeFile(join(workDir, 'reapd.json'), 'TOP_SECRET_RAW_SNIPPET { not json');
    await assert.rejects(
      () => loadRepoReapdConfig(workDir, {}),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /malformed JSON syntax/);
        assert.ok(!err.message.includes('TOP_SECRET_RAW_SNIPPET'));
        return true;
      },
    );

    // 3. Oversized reapd.json -> rejected
    await writeFile(join(workDir, 'reapd.json'), ' '.repeat(MAX_REAPD_CONFIG_BYTES + 10));
    await assert.rejects(
      () => loadRepoReapdConfig(workDir, {}),
      /exceeds 65536-byte limit/,
    );

    // 4. Schema-invalid reapd.json -> rejected with field path
    await writeFile(
      join(workDir, 'reapd.json'),
      JSON.stringify({ port: 99999, dockerfile: '../Dockerfile' }),
    );
    await assert.rejects(
      () => loadRepoReapdConfig(workDir, {}),
      /Invalid reapd\.json: .*dockerfile/,
    );
  } finally {
    await rm(workDir, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  }
});

void test('resolveBuildTargets supports separate context + dockerfile and blocks symlink escapes', async () => {
  const repoDir = await mkdtemp(join(tmpdir(), 'reapd-targets-repo-'));
  const outsideDir = await mkdtemp(join(tmpdir(), 'reapd-targets-outside-'));
  try {
    await mkdir(join(repoDir, 'docker'), { recursive: true });
    await mkdir(join(repoDir, 'services', 'web'), { recursive: true });
    await writeFile(join(repoDir, 'docker', 'Dockerfile.app'), 'FROM scratch\n');
    await writeFile(join(outsideDir, 'Dockerfile.leak'), 'FROM scratch\n');

    // Valid separate dockerfile + context
    const resolved = await resolveBuildTargets({
      contextDir: repoDir,
      subpath: 'services/web',
      dockerfile: 'docker/Dockerfile.app',
      nodeEnv: 'production',
    });
    assert.ok(resolved.targetDir.endsWith(join('services', 'web')));
    assert.ok(resolved.dockerfilePath.endsWith(join('docker', 'Dockerfile.app')));

    // Symlinked dockerfile escaping repo -> blocked
    await symlink(join(outsideDir, 'Dockerfile.leak'), join(repoDir, 'docker', 'Dockerfile.escape'));
    await assert.rejects(
      () =>
        resolveBuildTargets({
          contextDir: repoDir,
          subpath: 'services/web',
          dockerfile: 'docker/Dockerfile.escape',
          nodeEnv: 'production',
        }),
      /resolves outside repository context directory/,
    );

    // Symlinked subpath escaping repo -> blocked
    await symlink(outsideDir, join(repoDir, 'services', 'escape-ctx'));
    await assert.rejects(
      () =>
        resolveBuildTargets({
          contextDir: repoDir,
          subpath: 'services/escape-ctx',
          dockerfile: 'docker/Dockerfile.app',
          nodeEnv: 'production',
        }),
      /resolves outside repository context directory/,
    );
  } finally {
    await rm(repoDir, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  }
});

void test('resolveBuildTargets falls back to sample-app only when no subpath was given', async () => {
  const repoDir = await mkdtemp(join(tmpdir(), 'reapd-fallback-'));
  try {
    await mkdir(join(repoDir, 'sample-app'));
    await writeFile(join(repoDir, 'sample-app', 'Dockerfile'), 'FROM scratch\n');
    const fallback = await resolveBuildTargets({ contextDir: repoDir, nodeEnv: 'test' });
    assert.ok(fallback.targetDir.endsWith('sample-app'));
    await assert.rejects(
      () => resolveBuildTargets({ contextDir: repoDir, subpath: '.', nodeEnv: 'test' }),
      /No Dockerfile found/,
    );
  } finally {
    await rm(repoDir, { recursive: true, force: true });
  }
});
