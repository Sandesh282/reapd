// packages/docker-client/src/client.test.ts
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import type Dockerode from 'dockerode';
import {
  createPreviewContainer,
  isContainerRunning,
  pollUntilHealthy,
  resolveContainerRuntime,
  resolvePreviewIngressTarget,
} from './client.js';

test('resolvePreviewIngressTarget maps *.localhost to loopback by default and to REAPD_TRAEFIK_HOST in containers', () => {
  // Default (host-run worker): loopback
  assert.deepEqual(resolvePreviewIngressTarget('pr-1.preview.localhost', {}), { address: '127.0.0.1' });
  assert.deepEqual(resolvePreviewIngressTarget('localhost', {}), { address: '127.0.0.1' });

  // Containerized worker: resolve via the Traefik compose service name
  assert.deepEqual(
    resolvePreviewIngressTarget('pr-1.preview.localhost', { REAPD_TRAEFIK_HOST: ' traefik ' }),
    { hostname: 'traefik' }
  );

  // Loopback-equivalent or blank overrides fall back to 127.0.0.1
  for (const val of ['127.0.0.1', 'localhost', '', '   ']) {
    assert.deepEqual(
      resolvePreviewIngressTarget('pr-1.preview.localhost', { REAPD_TRAEFIK_HOST: val }),
      { address: '127.0.0.1' }
    );
  }

  // Non-localhost hostnames are never rewritten (normal DNS applies)
  assert.equal(resolvePreviewIngressTarget('github.com', { REAPD_TRAEFIK_HOST: 'traefik' }), null);
  assert.equal(resolvePreviewIngressTarget('localhost.evil.com', {}), null);
});

test('resolveContainerRuntime returns undefined when unset/blank and validates runtime names', () => {
  assert.equal(resolveContainerRuntime(undefined, {}), undefined);
  assert.equal(resolveContainerRuntime('', { REAPD_CONTAINER_RUNTIME: '   ' }), undefined);
  assert.equal(resolveContainerRuntime(undefined, { REAPD_CONTAINER_RUNTIME: 'runsc' }), 'runsc');
  assert.equal(resolveContainerRuntime('  runsc  ', { REAPD_CONTAINER_RUNTIME: 'runc' }), 'runsc');
  assert.equal(resolveContainerRuntime('io.containerd.runsc.v1', {}), 'io.containerd.runsc.v1');

  assert.throws(
    () => resolveContainerRuntime('runsc; rm -rf /', {}),
    /Invalid container runtime/
  );
});

test('createPreviewContainer omits HostConfig.Runtime by default and sets Runtime="runsc" when configured', async () => {
  const prevEnv = process.env['REAPD_CONTAINER_RUNTIME'];
  delete process.env['REAPD_CONTAINER_RUNTIME'];

  const capturedCalls: Dockerode.ContainerCreateOptions[] = [];
  const fakeDocker = {
    createContainer: async (opts: Dockerode.ContainerCreateOptions) => {
      capturedCalls.push(opts);
      return {
        id: `container-${capturedCalls.length}`,
        start: async () => {},
        remove: async () => {},
      };
    },
  } as unknown as Dockerode;

  try {
    // 1. Default (unset) -> Runtime is omitted so Docker Desktop / macOS uses default runc
    await createPreviewContainer(fakeDocker, {
      deploymentId: 'dep-1',
      imageTag: 'reapd-pr-101:g1-abcdef0',
      subdomain: 'pr-101',
    });
    assert.equal(capturedCalls.length, 1);
    assert.equal(capturedCalls[0]?.HostConfig?.Runtime, undefined);
    assert.deepEqual(capturedCalls[0]?.HostConfig?.CapDrop, ['ALL']);
    assert.equal(capturedCalls[0]?.HostConfig?.NetworkMode, 'reapd-preview-edge');

    // 2. Via REAPD_CONTAINER_RUNTIME=runsc env var
    process.env['REAPD_CONTAINER_RUNTIME'] = 'runsc';
    await createPreviewContainer(fakeDocker, {
      deploymentId: 'dep-2',
      imageTag: 'reapd-pr-102:g1-abcdef0',
      subdomain: 'pr-102',
    });
    assert.equal(capturedCalls.length, 2);
    assert.equal(capturedCalls[1]?.HostConfig?.Runtime, 'runsc');

    // 3. Explicit runtime option overrides env var
    await createPreviewContainer(fakeDocker, {
      deploymentId: 'dep-3',
      imageTag: 'reapd-pr-103:g1-abcdef0',
      subdomain: 'pr-103',
      runtime: 'runc',
    });
    assert.equal(capturedCalls.length, 3);
    assert.equal(capturedCalls[2]?.HostConfig?.Runtime, 'runc');
  } finally {
    if (prevEnv === undefined) {
      delete process.env['REAPD_CONTAINER_RUNTIME'];
    } else {
      process.env['REAPD_CONTAINER_RUNTIME'] = prevEnv;
    }
  }
});

test('createPreviewContainer force-removes container if start() throws (e.g. missing runtime)', async () => {
  let removedWith: unknown = null;
  const fakeDocker = {
    createContainer: async () => ({
      id: 'failed-start-container',
      start: async () => {
        throw new Error('Unknown runtime specified runsc');
      },
      remove: async (opts: unknown) => {
        removedWith = opts;
      },
    }),
  } as unknown as Dockerode;

  await assert.rejects(
    () =>
      createPreviewContainer(fakeDocker, {
        deploymentId: 'dep-fail',
        imageTag: 'reapd-pr-999:g1-abcdef0',
        subdomain: 'pr-999',
        runtime: 'runsc',
      }),
    /Unknown runtime specified runsc/
  );
  assert.deepEqual(removedWith, { force: true, v: true });
});

test('createPreviewContainer applies custom resource overrides with MemorySwap pinned to Memory and rejects invalid floors', async () => {
  const capturedCalls: Dockerode.ContainerCreateOptions[] = [];
  const fakeDocker = {
    createContainer: async (opts: Dockerode.ContainerCreateOptions) => {
      capturedCalls.push(opts);
      return {
        id: 'container-custom',
        start: async () => {},
        remove: async () => {},
      };
    },
  } as unknown as Dockerode;

  await createPreviewContainer(fakeDocker, {
    deploymentId: 'dep-resources',
    imageTag: 'reapd-pr-104:g1-abcdef0',
    subdomain: 'pr-104',
    appPort: 8181,
    memoryBytes: 1024 * 1024 * 1024,
    nanoCpus: 1_500_000_000,
    pidsLimit: 256,
  });

  assert.equal(capturedCalls.length, 1);
  const created = capturedCalls[0]!;
  assert.equal(created.HostConfig?.Memory, 1024 * 1024 * 1024);
  assert.equal(created.HostConfig?.MemorySwap, 1024 * 1024 * 1024);
  assert.equal(created.HostConfig?.NanoCpus, 1_500_000_000);
  assert.equal(created.HostConfig?.PidsLimit, 256);
  assert.equal(
    created.Labels?.['traefik.http.services.pr-104.loadbalancer.server.port'],
    '8181',
  );
  assert.ok(
    created.Env?.includes('PORT=8181'),
    `Expected container Env to contain PORT=8181, got ${JSON.stringify(created.Env)}`,
  );

  await assert.rejects(
    () =>
      createPreviewContainer(fakeDocker, {
        deploymentId: 'dep-bad-mem',
        imageTag: 'reapd-pr-105:g1-abcdef0',
        subdomain: 'pr-105',
        memoryBytes: 1024,
      }),
    /Invalid memoryBytes/,
  );
});

test('pollUntilHealthy never waits or accepts readiness past its deadline', async () => {
  const server = createServer((_req, res) => {
    setTimeout(() => res.end('ok'), 600);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const startedAt = Date.now();
  try {
    await assert.rejects(
      () =>
        pollUntilHealthy(`http://127.0.0.1:${port}/`, new AbortController().signal, {
          maxWaitMs: 300,
        }),
      /timed out after 300ms/,
    );
    assert.ok(Date.now() - startedAt < 550);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('pollUntilHealthy rejects readiness answered by a replacement container when verifyTarget turns false', async () => {
  let checks = 0;
  const server = createServer((_req, res) => {
    res.writeHead(200);
    res.end('ok-from-replacement');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await assert.rejects(
      () =>
        pollUntilHealthy(`http://127.0.0.1:${port}/health`, new AbortController().signal, {
          maxWaitMs: 2_000,
          verifyTarget: async () => {
            checks += 1;
            // Alive before the HTTP probe starts, then removed/replaced by the time 200 OK returns
            return checks === 1;
          },
        }),
      /preview container stopped or was replaced/,
    );
    assert.equal(checks, 2);
  } finally {
    server.closeAllConnections();
    server.close();
  }

  // Also verify isContainerRunning handles running, exited, renamed, and 404 containers
  const makeFakeDocker = (inspectImpl: () => Promise<unknown>): Dockerode =>
    ({
      getContainer: () => ({ inspect: inspectImpl }),
    }) as unknown as Dockerode;

  assert.equal(
    await isContainerRunning(
      makeFakeDocker(async () => ({ Name: '/reapd-pr-104', State: { Running: true } })),
      'cid-1',
      'reapd-pr-104',
    ),
    true,
  );
  assert.equal(
    await isContainerRunning(
      makeFakeDocker(async () => ({ Name: '/reapd-pr-104-old', State: { Running: true } })),
      'cid-1',
      'reapd-pr-104',
    ),
    false,
  );
  assert.equal(
    await isContainerRunning(
      makeFakeDocker(async () => ({ Name: '/reapd-pr-104', State: { Running: false } })),
      'cid-1',
    ),
    false,
  );
  assert.equal(
    await isContainerRunning(
      makeFakeDocker(async () => {
        throw Object.assign(new Error('No such container'), { statusCode: 404 });
      }),
      'cid-missing',
    ),
    false,
  );
});

test('pollUntilHealthy releases a hung verifyTarget on deadline and on cancellation', async () => {
  const server = createServer((_req, res) => res.end('ok'));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${port}/health`;
  const hung = (): Promise<boolean> => new Promise<boolean>(() => {});
  try {
    // Hang on the first check, then on the check after a healthy response
    for (const hangOnCall of [1, 2]) {
      let calls = 0;
      const verifyTarget = (): Promise<boolean> =>
        ++calls === hangOnCall ? hung() : Promise.resolve(true);
      await assert.rejects(
        () => pollUntilHealthy(url, new AbortController().signal, { maxWaitMs: 300, verifyTarget }),
        /timed out after 300ms/,
      );
    }

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    const startedAt = Date.now();
    await assert.rejects(
      () => pollUntilHealthy(url, ac.signal, { maxWaitMs: 10_000, verifyTarget: hung }),
      /superseded/,
    );
    assert.ok(Date.now() - startedAt < 1_000);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

