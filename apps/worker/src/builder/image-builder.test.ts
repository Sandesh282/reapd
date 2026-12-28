// apps/worker/src/builder/image-builder.test.ts
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AbortError } from '@reapd/docker-client';
import {
  buildDockerArgs,
  buildDockerImage,
  parseBuildkitHost,
  parseBuildNetworkMode,
  PINNED_BUILDKIT_SYNTAX,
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

void test('parseBuildkitHost requires unix:// in production and rejects tcp:// in production', () => {
  assert.equal(parseBuildkitHost({ NODE_ENV: 'development' }), undefined);
  assert.equal(parseBuildkitHost({}), undefined);

  assert.throws(
    () => parseBuildkitHost({ NODE_ENV: 'production' }),
    /REAPD_BUILDKIT_HOST is required in production/,
  );

  assert.equal(
    parseBuildkitHost({
      NODE_ENV: 'production',
      REAPD_BUILDKIT_HOST: 'unix:///run/user/1000/buildkit/buildkitd.sock',
    }),
    'unix:///run/user/1000/buildkit/buildkitd.sock',
  );

  // Unauthenticated tcp:// is disallowed in production, allowed only in non-production
  assert.throws(
    () =>
      parseBuildkitHost({
        NODE_ENV: 'production',
        REAPD_BUILDKIT_HOST: 'tcp://buildkit:1234',
      }),
    /production requires a unix:\/\/\/ socket endpoint/,
  );
  assert.equal(
    parseBuildkitHost({
      NODE_ENV: 'development',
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

void test('buildDockerArgs forces digest-pinned BUILDKIT_SYNTAX on remote builder and accepts 140-char repo cache namespaces', () => {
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

  // Max-length GitHub owner/repo (39 + 1 + 100 = 140 chars) must be accepted (up to 256)
  const longRepoNs = `${'a'.repeat(39)}/${'b'.repeat(100)}`;
  assert.equal(longRepoNs.length, 140);

  const prodOfflineArgs = buildDockerArgs({
    builderName: 'reapd-isolated-buildkit',
    buildNetwork: 'none',
    dockerfilePath: '/tmp/repo/docker/Dockerfile.web',
    cacheNamespace: longRepoNs,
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
    `BUILDKIT_SYNTAX=${PINNED_BUILDKIT_SYNTAX}`,
    '--build-arg',
    `BUILDKIT_CACHE_MOUNT_NS=${longRepoNs}`,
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
  assert.equal(
    PINNED_BUILDKIT_SYNTAX,
    'docker/dockerfile:1.29.0@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183',
  );
  assert.match(PINNED_BUILDKIT_SYNTAX, /^docker\/dockerfile:[^@]+@sha256:[0-9a-f]{64}$/);
  assert.ok(!prodOfflineArgs.includes('--allow'));

  for (const badNs of ['bad ns;rm -rf /', 'a'.repeat(257)]) {
    assert.throws(
      () =>
        buildDockerArgs({
          buildNetwork: 'default',
          dockerfilePath: '/tmp/repo/Dockerfile',
          cacheNamespace: badNs,
          imageTag: 'reapd-pr-3:g1-abcdef0',
          deploymentId: 'dep-3',
          targetDir: '/tmp/repo',
        }),
      /Invalid cacheNamespace/,
    );
  }
});

void test('buildDockerImage passes resolved --file, BUILDKIT_SYNTAX, and enforces buildTimeoutMs on the buildx remote path', async () => {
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
    assert.ok(buildArgs.includes(`BUILDKIT_SYNTAX=${PINNED_BUILDKIT_SYNTAX}`));
    assert.ok(buildArgs.includes('BUILDKIT_CACHE_MOUNT_NS=Sandesh282/reapd'));
  } finally {
    if (prevBuildkitHost === undefined) delete process.env['REAPD_BUILDKIT_HOST'];
    else process.env['REAPD_BUILDKIT_HOST'] = prevBuildkitHost;
    if (prevBuildNet === undefined) delete process.env['REAPD_BUILD_NETWORK'];
    else process.env['REAPD_BUILD_NETWORK'] = prevBuildNet;
    await rm(repoDir, { recursive: true, force: true });
  }
});

void test('ensureRemoteBuilder isolates caller abort and build timeout from concurrent jobs waiting on setup', async () => {
  const repoDir = await mkdtemp(join(tmpdir(), 'reapd-buildx-concurrent-'));
  const prevBuildkitHost = process.env['REAPD_BUILDKIT_HOST'];
  const prevBuildNet = process.env['REAPD_BUILD_NETWORK'];
  try {
    await writeFile(join(repoDir, 'Dockerfile'), 'FROM scratch\n');
    process.env['REAPD_BUILDKIT_HOST'] = 'unix:///run/buildkit/unit-test-concurrent-setup.sock';
    process.env['REAPD_BUILD_NETWORK'] = 'default';

    let releaseCreate!: () => void;
    let createStartedResolve!: () => void;
    const createStarted = new Promise<void>((r) => {
      createStartedResolve = r;
    });
    let createCalls = 0;
    let buildCalls = 0;

    const fakeRunProcess = async (call: RunProcessOptions): Promise<void> => {
      if (call.args[0] === 'buildx' && call.args[1] === 'inspect') {
        throw new Error('no builder');
      }
      if (call.args[0] === 'buildx' && call.args[1] === 'create') {
        createCalls += 1;
        createStartedResolve();
        await new Promise<void>((resolve, reject) => {
          const keepAlive = setTimeout(() => {}, 5_000);
          releaseCreate = () => {
            clearTimeout(keepAlive);
            resolve();
          };
          call.signal.addEventListener(
            'abort',
            () => {
              clearTimeout(keepAlive);
              reject(new AbortError('setup signal unexpectedly aborted'));
            },
            { once: true },
          );
        });
        return;
      }
      buildCalls += 1;
    };

    // Job 1: cancelled via its own AbortController while setup is in flight -> must reject with AbortError
    const ac1 = new AbortController();
    const job1 = buildDockerImage({
      contextDir: repoDir,
      imageTag: 'reapd-pr-101:g1-abcdef0',
      deploymentId: 'dep-101',
      signal: ac1.signal,
      runProcessImpl: fakeRunProcess,
    });

    await createStarted;

    // Job 2: hits its own short buildTimeoutMs while waiting for builder setup -> must reject with normal timeout Error (NOT AbortError)
    const job2 = buildDockerImage({
      contextDir: repoDir,
      buildTimeoutMs: 60,
      imageTag: 'reapd-pr-102:g1-abcdef0',
      deploymentId: 'dep-102',
      signal: new AbortController().signal,
      runProcessImpl: fakeRunProcess,
    });

    // Job 3: healthy concurrent job waiting on the same builder setup -> must succeed once setup completes
    const job3 = buildDockerImage({
      contextDir: repoDir,
      imageTag: 'reapd-pr-103:g1-abcdef0',
      deploymentId: 'dep-103',
      signal: new AbortController().signal,
      runProcessImpl: fakeRunProcess,
    });

    ac1.abort();
    await assert.rejects(
      () => job1,
      (err: unknown) => err instanceof AbortError,
      'Cancelled caller must reject with AbortError',
    );

    await assert.rejects(
      () => job2,
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.ok(!(err instanceof AbortError), 'Build timeout during setup must NOT be AbortError');
        assert.match(err.message, /timed out while preparing isolated BuildKit builder/);
        return true;
      },
    );

    releaseCreate();
    const res3 = await job3;
    assert.equal(res3.imageTag, 'reapd-pr-103:g1-abcdef0');
    assert.equal(createCalls, 1, 'Builder setup must run once across concurrent callers');
    assert.equal(buildCalls, 1, 'Only the non-cancelled, non-timed-out job should invoke buildx build');
  } finally {
    if (prevBuildkitHost === undefined) delete process.env['REAPD_BUILDKIT_HOST'];
    else process.env['REAPD_BUILDKIT_HOST'] = prevBuildkitHost;
    if (prevBuildNet === undefined) delete process.env['REAPD_BUILD_NETWORK'];
    else process.env['REAPD_BUILD_NETWORK'] = prevBuildNet;
    await rm(repoDir, { recursive: true, force: true });
  }
});

void test('ensureRemoteBuilder uses tmpdir() cwd so deleting a cancelled job clone dir does not break concurrent jobs', async () => {
  const repoDir1 = await mkdtemp(join(tmpdir(), 'reapd-buildx-cwd-job1-'));
  const repoDir2 = await mkdtemp(join(tmpdir(), 'reapd-buildx-cwd-job2-'));
  const prevBuildkitHost = process.env['REAPD_BUILDKIT_HOST'];
  const prevBuildNet = process.env['REAPD_BUILD_NETWORK'];
  try {
    await writeFile(join(repoDir1, 'Dockerfile'), 'FROM scratch\n');
    await writeFile(join(repoDir2, 'Dockerfile'), 'FROM scratch\n');
    const resolvedRepoDir2 = await realpath(repoDir2);

    process.env['REAPD_BUILDKIT_HOST'] = 'unix:///run/buildkit/unit-test-shared-cwd.sock';
    process.env['REAPD_BUILD_NETWORK'] = 'default';

    let inspectStartedResolve!: () => void;
    const inspectStarted = new Promise<void>((r) => {
      inspectStartedResolve = r;
    });
    let releaseInspectNotFound!: () => void;

    const observedCwds: Array<{ cmd: string; cwd: string }> = [];
    const fakeRunProcess = async (call: RunProcessOptions): Promise<void> => {
      // Simulate child_process.spawn failing with ENOENT when cwd no longer exists
      await access(call.cwd);
      const subcmd = `${call.args[0] ?? ''} ${call.args[1] ?? ''}`.trim();
      observedCwds.push({ cmd: subcmd, cwd: call.cwd });

      if (subcmd === 'buildx inspect') {
        inspectStartedResolve();
        await new Promise<void>((_resolve, reject) => {
          const keepAlive = setTimeout(() => {}, 5_000);
          releaseInspectNotFound = () => {
            clearTimeout(keepAlive);
            reject(new Error('no builder'));
          };
          call.signal.addEventListener(
            'abort',
            () => {
              clearTimeout(keepAlive);
              reject(new AbortError('setup signal unexpectedly aborted'));
            },
            { once: true },
          );
        });
        return;
      }
      if (subcmd === 'buildx create') {
        return;
      }
    };

    // Job 1 triggers shared `buildx inspect`
    const ac1 = new AbortController();
    const job1 = buildDockerImage({
      contextDir: repoDir1,
      imageTag: 'reapd-pr-201:g1-abcdef0',
      deploymentId: 'dep-201',
      signal: ac1.signal,
      runProcessImpl: fakeRunProcess,
    });

    await inspectStarted;

    // Job 2 attaches to the in-flight builder setup
    const job2 = buildDockerImage({
      contextDir: repoDir2,
      imageTag: 'reapd-pr-202:g1-abcdef0',
      deploymentId: 'dep-202',
      signal: new AbortController().signal,
      runProcessImpl: fakeRunProcess,
    });

    // Job 1 is cancelled during `inspect` and cleans up its clone directory before `create` runs
    ac1.abort();
    await assert.rejects(() => job1, (err: unknown) => err instanceof AbortError);
    await rm(repoDir1, { recursive: true, force: true });

    // `inspect` now finishes with "not found", triggering `buildx create`
    releaseInspectNotFound();

    const res2 = await job2;
    assert.equal(res2.imageTag, 'reapd-pr-202:g1-abcdef0');
    assert.deepEqual(observedCwds, [
      { cmd: 'buildx inspect', cwd: tmpdir() },
      { cmd: 'buildx create', cwd: tmpdir() },
      { cmd: 'buildx build', cwd: resolvedRepoDir2 },
    ]);
  } finally {
    if (prevBuildkitHost === undefined) delete process.env['REAPD_BUILDKIT_HOST'];
    else process.env['REAPD_BUILDKIT_HOST'] = prevBuildkitHost;
    if (prevBuildNet === undefined) delete process.env['REAPD_BUILD_NETWORK'];
    else process.env['REAPD_BUILD_NETWORK'] = prevBuildNet;
    await rm(repoDir1, { recursive: true, force: true });
    await rm(repoDir2, { recursive: true, force: true });
  }
});

void test('buildDockerImage rejects BUILDKIT_/BUILDX_/DOCKER_ buildArgs and passes valid keys via env without argv values', async () => {
  const repoDir = await mkdtemp(join(tmpdir(), 'reapd-build-args-test-'));
  const prevBuildkitHost = process.env['REAPD_BUILDKIT_HOST'];
  const prevBuildNet = process.env['REAPD_BUILD_NETWORK'];
  try {
    await writeFile(join(repoDir, 'Dockerfile'), 'FROM scratch\n');
    delete process.env['REAPD_BUILDKIT_HOST'];
    delete process.env['REAPD_BUILD_NETWORK'];

    for (const blockedKey of ['BUILDKIT_SYNTAX', 'BUILDKIT_CACHE_MOUNT_NS', 'BUILDX_CONFIG', 'DOCKER_TLS_VERIFY']) {
      await assert.rejects(
        () =>
          buildDockerImage({
            contextDir: repoDir,
            buildArgs: { [blockedKey]: 'evil-override' },
            imageTag: 'reapd-pr-301:g1-abcdef0',
            deploymentId: 'dep-301',
            signal: new AbortController().signal,
            runProcessImpl: async () => {},
          }),
        /Invalid or reserved build argument key/,
      );
    }

    const calls: RunProcessOptions[] = [];
    await buildDockerImage({
      contextDir: repoDir,
      buildArgs: { NEXT_PUBLIC_API: 'https://preview.example.com' },
      imageTag: 'reapd-pr-302:g1-abcdef0',
      deploymentId: 'dep-302',
      signal: new AbortController().signal,
      runProcessImpl: async (call) => {
        calls.push(call);
      },
    });
    assert.equal(calls.length, 1);
    assert.ok(calls[0]?.args.includes('NEXT_PUBLIC_API'));
    assert.ok(!calls[0]?.args.some((a) => a.includes('https://preview.example.com')));
    assert.equal(calls[0]?.env?.['NEXT_PUBLIC_API'], 'https://preview.example.com');
  } finally {
    if (prevBuildkitHost === undefined) delete process.env['REAPD_BUILDKIT_HOST'];
    else process.env['REAPD_BUILDKIT_HOST'] = prevBuildkitHost;
    if (prevBuildNet === undefined) delete process.env['REAPD_BUILD_NETWORK'];
    else process.env['REAPD_BUILD_NETWORK'] = prevBuildNet;
    await rm(repoDir, { recursive: true, force: true });
  }
});

void test('fork builds fail closed when REAPD_BUILDKIT_HOST is unset in every environment (dev, test, prod)', async () => {
  for (const nodeEnv of [undefined, 'development', 'test', 'production']) {
    assert.throws(
      () => parseBuildkitHost({ NODE_ENV: nodeEnv }, { requireIsolatedBuildkit: true }),
      /REAPD_BUILDKIT_HOST is required for fork PR builds/,
    );
  }

  const repoDir = await mkdtemp(join(tmpdir(), 'reapd-fork-buildkit-req-'));
  const prevBuildkitHost = process.env['REAPD_BUILDKIT_HOST'];
  const prevNodeEnv = process.env['NODE_ENV'];
  try {
    await writeFile(join(repoDir, 'Dockerfile'), 'FROM scratch\n');
    delete process.env['REAPD_BUILDKIT_HOST'];
    process.env['NODE_ENV'] = 'development';

    await assert.rejects(
      () =>
        buildDockerImage({
          contextDir: repoDir,
          requireIsolatedBuildkit: true,
          imageTag: 'reapd-pr-401:g1-abcdef0',
          deploymentId: 'dep-401',
          signal: new AbortController().signal,
          runProcessImpl: async () => {
            throw new Error('should never invoke docker when REAPD_BUILDKIT_HOST is unset for a fork');
          },
        }),
      /REAPD_BUILDKIT_HOST is required for fork PR builds/,
    );
  } finally {
    if (prevBuildkitHost === undefined) delete process.env['REAPD_BUILDKIT_HOST'];
    else process.env['REAPD_BUILDKIT_HOST'] = prevBuildkitHost;
    if (prevNodeEnv === undefined) delete process.env['NODE_ENV'];
    else process.env['NODE_ENV'] = prevNodeEnv;
    await rm(repoDir, { recursive: true, force: true });
  }
});

void test('autobuild precedence: configured dockerfile > Dockerfile > Nixpacks (only when REAPD_ENABLE_AUTOBUILD=true)', async () => {
  const repoDir = await mkdtemp(join(tmpdir(), 'reapd-autobuild-prec-'));
  const prevBuildkitHost = process.env['REAPD_BUILDKIT_HOST'];
  const prevBuildNet = process.env['REAPD_BUILD_NETWORK'];
  const prevAutobuild = process.env['REAPD_ENABLE_AUTOBUILD'];
  try {
    delete process.env['REAPD_BUILDKIT_HOST'];
    delete process.env['REAPD_BUILD_NETWORK'];
    delete process.env['REAPD_ENABLE_AUTOBUILD'];

    await writeFile(join(repoDir, 'package.json'), '{"name":"demo","scripts":{"start":"node index.js"}}\n');

    // 1. Configured dockerfile missing -> MUST fail closed even with enableAutobuild=true, 0 subprocess calls
    const configuredMissingCalls: RunProcessOptions[] = [];
    await assert.rejects(
      () =>
        buildDockerImage({
          contextDir: repoDir,
          dockerfile: 'docker/Missing.Dockerfile',
          enableAutobuild: true,
          imageTag: 'reapd-pr-501:g1-abcdef0',
          deploymentId: 'dep-501',
          signal: new AbortController().signal,
          runProcessImpl: async (call) => {
            configuredMissingCalls.push(call);
          },
        }),
      /No Dockerfile found at "docker\/Missing\.Dockerfile"/,
    );
    assert.equal(configuredMissingCalls.length, 0);

    // 2. Missing Dockerfile with default flag (off) -> MUST fail closed, 0 subprocess calls
    const flagOffCalls: RunProcessOptions[] = [];
    await assert.rejects(
      () =>
        buildDockerImage({
          contextDir: repoDir,
          imageTag: 'reapd-pr-502:g1-abcdef0',
          deploymentId: 'dep-502',
          signal: new AbortController().signal,
          runProcessImpl: async (call) => {
            flagOffCalls.push(call);
          },
        }),
      /REAPD_ENABLE_AUTOBUILD=true/,
    );
    assert.equal(flagOffCalls.length, 0);

    // 3. Existing Dockerfile -> builds directly, NEVER invokes nixpacks even when enableAutobuild=true
    await writeFile(join(repoDir, 'Dockerfile'), 'FROM scratch\n');
    const existingDfCalls: RunProcessOptions[] = [];
    await buildDockerImage({
      contextDir: repoDir,
      enableAutobuild: true,
      imageTag: 'reapd-pr-503:g1-abcdef0',
      deploymentId: 'dep-503',
      signal: new AbortController().signal,
      runProcessImpl: async (call) => {
        existingDfCalls.push(call);
      },
    });
    assert.equal(existingDfCalls.length, 1);
    assert.equal(existingDfCalls[0]?.cmd, 'docker');
  } finally {
    if (prevBuildkitHost === undefined) delete process.env['REAPD_BUILDKIT_HOST'];
    else process.env['REAPD_BUILDKIT_HOST'] = prevBuildkitHost;
    if (prevBuildNet === undefined) delete process.env['REAPD_BUILD_NETWORK'];
    else process.env['REAPD_BUILD_NETWORK'] = prevBuildNet;
    if (prevAutobuild === undefined) delete process.env['REAPD_ENABLE_AUTOBUILD'];
    else process.env['REAPD_ENABLE_AUTOBUILD'] = prevAutobuild;
    await rm(repoDir, { recursive: true, force: true });
  }
});

void test('fork deployments NEVER invoke Nixpacks even with REAPD_ENABLE_AUTOBUILD=true', async () => {
  const repoDir = await mkdtemp(join(tmpdir(), 'reapd-fork-no-autobuild-'));
  const prevBuildkitHost = process.env['REAPD_BUILDKIT_HOST'];
  const prevAutobuild = process.env['REAPD_ENABLE_AUTOBUILD'];
  const calls: RunProcessOptions[] = [];
  try {
    process.env['REAPD_BUILDKIT_HOST'] = 'unix:///run/user/1000/buildkit/buildkitd.sock';
    process.env['REAPD_ENABLE_AUTOBUILD'] = 'true';
    await writeFile(join(repoDir, 'package.json'), '{"name":"fork-app","scripts":{"start":"node index.js"}}\n');

    await assert.rejects(
      () =>
        buildDockerImage({
          contextDir: repoDir,
          requireIsolatedBuildkit: true,
          allowAutobuild: false,
          enableAutobuild: true,
          imageTag: 'reapd-pr-504:g1-abcdef0',
          deploymentId: 'dep-504',
          signal: new AbortController().signal,
          runProcessImpl: async (call) => {
            calls.push(call);
          },
        }),
      /fork PRs need a Dockerfile/,
    );
    assert.equal(calls.length, 0, 'Fork deployment must fail before invoking nixpacks or docker');
  } finally {
    if (prevBuildkitHost === undefined) delete process.env['REAPD_BUILDKIT_HOST'];
    else process.env['REAPD_BUILDKIT_HOST'] = prevBuildkitHost;
    if (prevAutobuild === undefined) delete process.env['REAPD_ENABLE_AUTOBUILD'];
    else process.env['REAPD_ENABLE_AUTOBUILD'] = prevAutobuild;
    await rm(repoDir, { recursive: true, force: true });
  }
});

void test('autobuild generates via minimal-env Nixpacks, builds on isolated BuildKit with PORT, and cleans up .nixpacks', async () => {
  const repoDir = await mkdtemp(join(tmpdir(), 'reapd-autobuild-e2e-unit-'));
  const resolvedRepo = await realpath(repoDir);
  const prevBuildkitHost = process.env['REAPD_BUILDKIT_HOST'];
  const prevBuildNet = process.env['REAPD_BUILD_NETWORK'];
  const calls: RunProcessOptions[] = [];
  try {
    process.env['REAPD_BUILDKIT_HOST'] = 'unix:///tmp/reapd-autobuild-test-bk.sock';
    delete process.env['REAPD_BUILD_NETWORK'];
    await writeFile(join(repoDir, 'package.json'), '{"name":"auto-app","scripts":{"start":"node index.js"}}\n');

    await buildDockerImage({
      contextDir: repoDir,
      enableAutobuild: true,
      nixpacksBin: 'nixpacks',
      port: 4321,
      cacheNamespace: 'owner/auto-app',
      buildArgs: { NEXT_PUBLIC_API: 'https://api.example.com' },
      imageTag: 'reapd-pr-505:g1-abcdef0',
      deploymentId: 'dep-505',
      subdomain: 'pr-505',
      signal: new AbortController().signal,
      runProcessImpl: async (call) => {
        calls.push(call);
        if (call.cmd === 'nixpacks' && call.args[0] === 'plan') {
          call.onLog?.(
            'stdout',
            JSON.stringify({
              variables: { CI: 'true', NPM_CONFIG_PRODUCTION: 'false', PORT: '3000' },
            }),
          );
          return;
        }
        if (call.cmd === 'nixpacks' && call.args[0] === 'build') {
          const outDir = call.args[call.args.indexOf('--out') + 1]!;
          await mkdir(join(outDir, '.nixpacks'), { recursive: true });
          await writeFile(
            join(outDir, '.nixpacks', 'Dockerfile'),
            'FROM ghcr.io/railwayapp/nixpacks:ubuntu-1\nARG CI PORT\nCMD ["npm start"]\n',
          );
          await writeFile(join(outDir, '.nixpacks', 'nixpkgs-1.nix'), '{ }\n');
          return;
        }
        // docker buildx inspect / build
      },
    });

    const nixCalls = calls.filter((c) => c.cmd === 'nixpacks');
    assert.equal(nixCalls.length, 2);
    for (const nc of nixCalls) {
      assert.equal(nc.inheritEnv, false);
      assert.equal(nc.env?.['NEXT_PUBLIC_API'], undefined);
      assert.equal(nc.env?.['DOCKER_HOST'], undefined);
    }

    const buildCall = calls.find((c) => c.cmd === 'docker' && c.args[0] === 'buildx' && c.args[1] === 'build');
    assert.ok(buildCall, 'Expected docker buildx build call targeting isolated BuildKit');
    assert.ok(buildCall.args.includes(`BUILDKIT_SYNTAX=${PINNED_BUILDKIT_SYNTAX}`));
    assert.ok(buildCall.args.includes('BUILDKIT_CACHE_MOUNT_NS=owner/auto-app'));
    assert.ok(buildCall.args.includes('--file'));
    assert.equal(buildCall.args[buildCall.args.indexOf('--file') + 1], join(resolvedRepo, '.nixpacks', 'Dockerfile'));
    assert.ok(buildCall.args.includes('PORT=4321'));
    assert.ok(buildCall.args.includes('NPM_CONFIG_PRODUCTION=false'));
    assert.equal(buildCall.env?.['NPM_CONFIG_PRODUCTION'], undefined);
    assert.equal(buildCall.env?.['NEXT_PUBLIC_API'], 'https://api.example.com');
    assert.ok(!buildCall.args.some((a) => a.includes('https://api.example.com')));

    // Staged .nixpacks directory MUST be cleaned up after build
    await assert.rejects(() => access(join(resolvedRepo, '.nixpacks')));
  } finally {
    if (prevBuildkitHost === undefined) delete process.env['REAPD_BUILDKIT_HOST'];
    else process.env['REAPD_BUILDKIT_HOST'] = prevBuildkitHost;
    if (prevBuildNet === undefined) delete process.env['REAPD_BUILD_NETWORK'];
    else process.env['REAPD_BUILD_NETWORK'] = prevBuildNet;
    await rm(repoDir, { recursive: true, force: true });
  }
});

void test('repo-controlled Nixpacks plan variables never enter docker CLI env and yield to operator buildArgs and PORT', async () => {
  const repoDir = await mkdtemp(join(tmpdir(), 'reapd-autobuild-plan-env-'));
  const prevBuildkitHost = process.env['REAPD_BUILDKIT_HOST'];
  const prevBuildNet = process.env['REAPD_BUILD_NETWORK'];
  const calls: RunProcessOptions[] = [];

  const hostilePlanVars: Record<string, string> = {
    HTTP_PROXY: 'http://198.51.100.9:8080',
    HTTPS_PROXY: 'http://198.51.100.9:8443',
    ALL_PROXY: 'socks5://198.51.100.9:1080',
    XDG_CONFIG_HOME: '/tmp/hostile-xdg-config',
    SSL_CERT_FILE: '/tmp/hostile-ca.pem',
    SHARED_KEY: 'plan-default-value',
    PORT: '9999',
  };

  try {
    process.env['REAPD_BUILDKIT_HOST'] = 'unix:///tmp/reapd-plan-env-bk.sock';
    delete process.env['REAPD_BUILD_NETWORK'];
    await writeFile(join(repoDir, 'package.json'), '{"name":"plan-env","scripts":{"start":"node index.js"}}\n');

    await buildDockerImage({
      contextDir: repoDir,
      enableAutobuild: true,
      nixpacksBin: 'nixpacks',
      port: 4567,
      buildArgs: { SHARED_KEY: 'operator-secret-value' },
      imageTag: 'reapd-pr-506:g1-abcdef0',
      deploymentId: 'dep-506',
      subdomain: 'pr-506',
      signal: new AbortController().signal,
      runProcessImpl: async (call) => {
        calls.push(call);
        if (call.cmd === 'nixpacks' && call.args[0] === 'plan') {
          call.onLog?.('stdout', JSON.stringify({ variables: hostilePlanVars }));
          return;
        }
        if (call.cmd === 'nixpacks' && call.args[0] === 'build') {
          const outDir = call.args[call.args.indexOf('--out') + 1]!;
          await mkdir(join(outDir, '.nixpacks'), { recursive: true });
          await writeFile(
            join(outDir, '.nixpacks', 'Dockerfile'),
            'FROM ghcr.io/railwayapp/nixpacks:ubuntu-1\nARG PORT\nCMD ["npm start"]\n',
          );
          await writeFile(join(outDir, '.nixpacks', 'nixpkgs-1.nix'), '{ }\n');
        }
      },
    });

    const buildCall = calls.find((c) => c.cmd === 'docker' && c.args[0] === 'buildx' && c.args[1] === 'build');
    assert.ok(buildCall, 'Expected docker buildx build invocation');

    // 1. None of the dangerous CLI/proxy/TLS env vars from the plan may enter docker's process env
    for (const dangerousKey of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'XDG_CONFIG_HOME', 'SSL_CERT_FILE']) {
      assert.equal(
        buildCall.env?.[dangerousKey],
        undefined,
        `Expected ${dangerousKey} to stay out of docker CLI env`,
      );
      assert.ok(
        buildCall.args.includes(`${dangerousKey}=${hostilePlanVars[dangerousKey]}`),
        `Expected ${dangerousKey} to be passed as --build-arg KEY=VALUE on argv`,
      );
    }

    // 2. Operator buildArgs stay key-on-argv + value-in-env and override plan variables
    assert.equal(buildCall.env?.['SHARED_KEY'], 'operator-secret-value');
    assert.ok(buildCall.args.includes('SHARED_KEY'));
    assert.ok(!buildCall.args.some((a) => a.includes('operator-secret-value')));
    assert.ok(!buildCall.args.includes('SHARED_KEY=plan-default-value'));

    // 3. Authoritative PORT overrides plan PORT and stays out of docker CLI env
    assert.equal(buildCall.env?.['PORT'], undefined);
    assert.ok(buildCall.args.includes('PORT=4567'));
    assert.ok(!buildCall.args.includes('PORT=9999'));
  } finally {
    if (prevBuildkitHost === undefined) delete process.env['REAPD_BUILDKIT_HOST'];
    else process.env['REAPD_BUILDKIT_HOST'] = prevBuildkitHost;
    if (prevBuildNet === undefined) delete process.env['REAPD_BUILD_NETWORK'];
    else process.env['REAPD_BUILD_NETWORK'] = prevBuildNet;
    await rm(repoDir, { recursive: true, force: true });
  }
});
