// apps/worker/src/builder/image-builder.test.ts
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildDockerArgs,
  buildDockerImage,
  parseBuildkitHost,
  parseBuildNetworkMode,
} from './image-builder.js';
import type { RunProcessOptions } from './run-process.js';

void test('parseBuildNetworkMode allows default/none and fails closed on host or invalid values', () => {
  assert.equal(parseBuildNetworkMode(undefined), 'default');
  assert.equal(parseBuildNetworkMode(''), 'default');
  assert.equal(parseBuildNetworkMode('  default  '), 'default');
  assert.equal(parseBuildNetworkMode('none'), 'none');
  assert.equal(parseBuildNetworkMode('NONE'), 'none');

  for (const invalid of ['host', 'bridge', 'reapd-build-net', 'none;id']) {
    assert.throws(
      () => parseBuildNetworkMode(invalid),
      /Invalid REAPD_BUILD_NETWORK/,
      `Expected REAPD_BUILD_NETWORK=${JSON.stringify(invalid)} to fail closed`,
    );
  }
});

void test('parseBuildkitHost requires an isolated endpoint in production and validates endpoint format', () => {
  assert.equal(parseBuildkitHost({ NODE_ENV: 'development' }), undefined);
  assert.equal(parseBuildkitHost({}), undefined);

  assert.throws(
    () => parseBuildkitHost({ NODE_ENV: 'production' }),
    /REAPD_BUILDKIT_HOST is required in production/,
  );

  assert.equal(
    parseBuildkitHost({
      NODE_ENV: 'production',
      REAPD_BUILDKIT_HOST: 'unix:///run/buildkit/buildkitd.sock',
    }),
    'unix:///run/buildkit/buildkitd.sock',
  );
  assert.equal(
    parseBuildkitHost({
      NODE_ENV: 'production',
      REAPD_BUILDKIT_HOST: 'tcp://buildkit:1234',
    }),
    'tcp://buildkit:1234',
  );

  for (const bad of [
    'http://buildkit:1234',
    'unix://relative/sock',
    'unix:///run/buildkit/sock;rm -rf /',
    'tcp://buildkit',
  ]) {
    assert.throws(
      () => parseBuildkitHost({ NODE_ENV: 'production', REAPD_BUILDKIT_HOST: bad }),
      /Invalid REAPD_BUILDKIT_HOST/,
      `Expected REAPD_BUILDKIT_HOST=${JSON.stringify(bad)} to be rejected`,
    );
  }
});

void test('buildDockerArgs passes --file on both docker build and buildx remote paths without --allow', () => {
  const devArgs = buildDockerArgs({
    buildNetwork: 'default',
    dockerfilePath: '/tmp/repo/docker/Dockerfile.web',
    imageTag: 'reapd-pr-1:g1-abcdef0',
    deploymentId: 'dep-1',
    subdomain: 'pr-1',
    targetDir: '/tmp/repo/services/web',
  });
  assert.deepEqual(devArgs, [
    'build',
    '--progress=plain',
    '--file',
    '/tmp/repo/docker/Dockerfile.web',
    '--tag',
    'reapd-pr-1:g1-abcdef0',
    '--label',
    'reapd.managed=true',
    '--label',
    'reapd.deployment_id=dep-1',
    '--label',
    'reapd.subdomain=pr-1',
    '/tmp/repo/services/web',
  ]);
  assert.ok(!devArgs.includes('--allow'));

  const prodOfflineArgs = buildDockerArgs({
    builderName: 'reapd-isolated-buildkit',
    buildNetwork: 'none',
    dockerfilePath: '/tmp/repo/docker/Dockerfile.web',
    cacheNamespace: 'Sandesh282/reapd',
    imageTag: 'reapd-pr-2:g1-abcdef0',
    deploymentId: 'dep-2',
    subdomain: 'pr-2',
    targetDir: '/tmp/repo/services/web',
  });
  assert.deepEqual(prodOfflineArgs, [
    'buildx',
    'build',
    '--builder',
    'reapd-isolated-buildkit',
    '--load',
    '--progress=plain',
    '--network',
    'none',
    '--file',
    '/tmp/repo/docker/Dockerfile.web',
    '--build-arg',
    'BUILDKIT_CACHE_MOUNT_NS=Sandesh282/reapd',
    '--tag',
    'reapd-pr-2:g1-abcdef0',
    '--label',
    'reapd.managed=true',
    '--label',
    'reapd.deployment_id=dep-2',
    '--label',
    'reapd.subdomain=pr-2',
    '/tmp/repo/services/web',
  ]);
  assert.ok(!prodOfflineArgs.includes('--allow'));

  assert.throws(
    () =>
      buildDockerArgs({
        buildNetwork: 'default',
        dockerfilePath: '/tmp/repo/Dockerfile',
        cacheNamespace: 'bad ns;rm -rf /',
        imageTag: 'reapd-pr-3:g1-abcdef0',
        deploymentId: 'dep-3',
        targetDir: '/tmp/repo',
      }),
    /Invalid cacheNamespace/,
  );
});

void test('buildDockerImage passes resolved --file and enforces buildTimeoutMs on the buildx remote path', async () => {
  const repoDir = await mkdtemp(join(tmpdir(), 'reapd-buildx-test-'));
  const prevBuildkitHost = process.env['REAPD_BUILDKIT_HOST'];
  const prevBuildNet = process.env['REAPD_BUILD_NETWORK'];
  try {
    await mkdir(join(repoDir, 'docker'), { recursive: true });
    await mkdir(join(repoDir, 'services', 'web'), { recursive: true });
    await writeFile(join(repoDir, 'docker', 'Dockerfile.custom'), 'FROM scratch\n');
    const resolvedDockerfile = await realpath(join(repoDir, 'docker', 'Dockerfile.custom'));
    const resolvedContextDir = await realpath(join(repoDir, 'services', 'web'));

    process.env['REAPD_BUILDKIT_HOST'] = 'unix:///run/buildkit/unit-test-buildx.sock';
    process.env['REAPD_BUILD_NETWORK'] = 'none';

    const recordedCalls: RunProcessOptions[] = [];
    const fakeRunProcess = async (call: RunProcessOptions): Promise<void> => {
      recordedCalls.push(call);
      if (call.args[0] === 'buildx' && call.args[1] === 'inspect') {
        throw new Error('no builder');
      }
      if (call.args[0] === 'buildx' && call.args[1] === 'create') {
        return;
      }
      // On buildx build, hold a ref'd timer representing the running child process handle
      // (in Node 22, AbortSignal.timeout() is unref'd, so without an active handle the
      // isolated test subprocess would exit before buildTimeoutMs fires).
      await new Promise<void>((_resolve, reject) => {
        if (call.signal.aborted) {
          reject(new Error(`timed out: ${String(call.signal.reason)}`));
          return;
        }
        const keepAlive = setTimeout(() => {}, 5_000);
        call.signal.addEventListener(
          'abort',
          () => {
            clearTimeout(keepAlive);
            reject(new Error(`timed out: ${String(call.signal.reason)}`));
          },
          { once: true },
        );
      });
    };

    const startedAt = Date.now();
    await assert.rejects(
      () =>
        buildDockerImage({
          contextDir: repoDir,
          subpath: 'services/web',
          dockerfile: 'docker/Dockerfile.custom',
          buildTimeoutMs: 80,
          cacheNamespace: 'Sandesh282/reapd',
          imageTag: 'reapd-pr-99:g1-abcdef0',
          deploymentId: 'dep-99',
          subdomain: 'pr-99',
          signal: new AbortController().signal,
          runProcessImpl: fakeRunProcess,
        }),
      /timed out:.*TimeoutError/,
    );
    assert.ok(Date.now() - startedAt < 1_000, 'buildTimeoutMs must abort buildx build promptly');

    // Verify inspect -> create --driver remote -> buildx build --file <resolved> --network none
    assert.equal(recordedCalls.length, 3);
    assert.deepEqual(recordedCalls[0]?.args, ['buildx', 'inspect', 'reapd-isolated-buildkit']);
    assert.deepEqual(recordedCalls[1]?.args, [
      'buildx',
      'create',
      '--driver',
      'remote',
      '--name',
      'reapd-isolated-buildkit',
      'unix:///run/buildkit/unit-test-buildx.sock',
    ]);

    const buildArgs = recordedCalls[2]?.args ?? [];
    assert.equal(buildArgs[0], 'buildx');
    assert.equal(buildArgs[1], 'build');
    const fileIdx = buildArgs.indexOf('--file');
    assert.ok(fileIdx !== -1, 'buildx build must include --file');
    assert.equal(buildArgs[fileIdx + 1], resolvedDockerfile);
    assert.equal(buildArgs[buildArgs.length - 1], resolvedContextDir);
    assert.ok(buildArgs.includes('--network'));
    assert.equal(buildArgs[buildArgs.indexOf('--network') + 1], 'none');
    assert.ok(buildArgs.includes('BUILDKIT_CACHE_MOUNT_NS=Sandesh282/reapd'));
  } finally {
    if (prevBuildkitHost === undefined) delete process.env['REAPD_BUILDKIT_HOST'];
    else process.env['REAPD_BUILDKIT_HOST'] = prevBuildkitHost;
    if (prevBuildNet === undefined) delete process.env['REAPD_BUILD_NETWORK'];
    else process.env['REAPD_BUILD_NETWORK'] = prevBuildNet;
    await rm(repoDir, { recursive: true, force: true });
  }
});
