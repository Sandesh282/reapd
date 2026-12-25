// apps/worker/src/builder/image-builder.test.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildDockerArgs,
  parseBuildkitHost,
  parseBuildNetworkMode,
} from './image-builder.js';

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

void test('buildDockerArgs constructs isolated buildx remote args and --network none without --allow', () => {
  const devArgs = buildDockerArgs({
    buildNetwork: 'default',
    imageTag: 'reapd-pr-1:g1-abcdef0',
    deploymentId: 'dep-1',
    subdomain: 'pr-1',
    targetDir: '/tmp/repo',
  });
  assert.deepEqual(devArgs, [
    'build',
    '--progress=plain',
    '--tag',
    'reapd-pr-1:g1-abcdef0',
    '--label',
    'reapd.managed=true',
    '--label',
    'reapd.deployment_id=dep-1',
    '--label',
    'reapd.subdomain=pr-1',
    '/tmp/repo',
  ]);
  assert.ok(!devArgs.includes('--allow'));

  const prodOfflineArgs = buildDockerArgs({
    builderName: 'reapd-isolated-buildkit',
    buildNetwork: 'none',
    cacheNamespace: 'Sandesh282/reapd',
    imageTag: 'reapd-pr-2:g1-abcdef0',
    deploymentId: 'dep-2',
    subdomain: 'pr-2',
    targetDir: '/tmp/repo',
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
    '/tmp/repo',
  ]);
  assert.ok(!prodOfflineArgs.includes('--allow'));

  assert.throws(
    () =>
      buildDockerArgs({
        buildNetwork: 'default',
        cacheNamespace: 'bad ns;rm -rf /',
        imageTag: 'reapd-pr-3:g1-abcdef0',
        deploymentId: 'dep-3',
        targetDir: '/tmp/repo',
      }),
    /Invalid cacheNamespace/,
  );
});
