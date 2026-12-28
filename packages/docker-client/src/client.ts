// packages/docker-client/src/client.ts
// Hardened dockerode wrapper.
// All container operations in reapd go through this client — never raw dockerode.

import Dockerode from 'dockerode';
import * as https from 'node:https';
import * as http from 'node:http';
import { lookup as dnsLookup } from 'node:dns';

// ── Constants ─────────────────────────────────────────────────────────────────

/** 512 MB in bytes */
const MEMORY_LIMIT = 536_870_912;
const MIN_MEMORY_BYTES = 64 * 1024 * 1024;

/** 0.5 vCPU in nanocpus */
const NANO_CPU_LIMIT = 500_000_000;
const MIN_NANO_CPUS = 100_000_000;

/** Max processes/threads per container (prevents fork bombs) */
const PIDS_LIMIT = 100;
const MIN_PIDS_LIMIT = 16;

/** Max Docker JSON log file size per container */
const LOG_MAX_SIZE = '10m';

// ── Types ─────────────────────────────────────────────────────────────────────

export interface CreatePreviewContainerOptions {
  deploymentId: string;
  imageTag: string;
  subdomain: string;
  /** Internal port the application listens on (default: 3000) */
  appPort?: number;
  /** Container memory limit in bytes (default: 512 MB; MemorySwap is pinned equal to disable swap) */
  memoryBytes?: number;
  /** Container CPU limit in NanoCPUs, where 1_000_000_000 = 1 vCPU (default: 500_000_000) */
  nanoCpus?: number;
  /** Max processes/threads inside container (default: 100) */
  pidsLimit?: number;
  /** Environment variables to inject */
  env?: Record<string, string>;
  /**
   * Optional OCI runtime override (e.g. `'runsc'` for gVisor in Phase 7).
   * Defaults to `process.env.REAPD_CONTAINER_RUNTIME` when set, or Docker's
   * default runtime (`runc`) when unset/empty.
   */
  runtime?: string;
}

const VALID_RUNTIME_PATTERN = /^[a-zA-Z0-9._-]+$/;

/**
 * Resolves the OCI runtime to pass to `HostConfig.Runtime`.
 * Returns `undefined` when neither `explicitRuntime` nor `REAPD_CONTAINER_RUNTIME`
 * is set so local macOS / Docker Desktop development uses the default runtime.
 */
export function resolveContainerRuntime(
  explicitRuntime?: string,
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  const raw = (explicitRuntime ?? env['REAPD_CONTAINER_RUNTIME'] ?? '').trim();
  if (!raw) return undefined;
  if (!VALID_RUNTIME_PATTERN.test(raw)) {
    throw new Error(
      `Invalid container runtime "${raw}": must match /^[a-zA-Z0-9._-]+$/ (e.g. "runsc" or "runc")`
    );
  }
  return raw;
}

export interface ContainerInfo {
  id: string;
  name: string;
  subdomain: string;
}

// ── Client factory ────────────────────────────────────────────────────────────

/**
 * Creates a dockerode client connected to the Docker Socket Proxy.
 * In development: connects to the proxy running in docker-compose.
 * In production: same, but the proxy is network-restricted to the control plane.
 */
export function createDockerClient(options?: {
  host?: string;
  port?: number;
}): Dockerode {
  return new Dockerode({
    host: options?.host ?? process.env['DOCKER_PROXY_HOST'] ?? '127.0.0.1',
    port: options?.port ?? Number(process.env['DOCKER_PROXY_PORT'] ?? 2375),
    protocol: 'http',
  });
}

// ── Container lifecycle ───────────────────────────────────────────────────────

/**
 * Creates and starts a hardened preview container with Traefik routing labels
 * and mandatory resource constraints (PRD v2.2 §7 security table).
 *
 * The container is attached to `preview-edge` network only — never the default
 * bridge or the control-internal network.
 */
export async function createPreviewContainer(
  docker: Dockerode,
  opts: CreatePreviewContainerOptions
): Promise<ContainerInfo> {
  const appPort = opts.appPort ?? 3000;
  const memoryLimit = opts.memoryBytes ?? MEMORY_LIMIT;
  const nanoCpuLimit = opts.nanoCpus ?? NANO_CPU_LIMIT;
  const pidsLimit = opts.pidsLimit ?? PIDS_LIMIT;

  if (!Number.isInteger(memoryLimit) || memoryLimit < MIN_MEMORY_BYTES) {
    throw new Error(`Invalid memoryBytes (${memoryLimit}): must be an integer >= ${MIN_MEMORY_BYTES}`);
  }
  if (!Number.isInteger(nanoCpuLimit) || nanoCpuLimit < MIN_NANO_CPUS) {
    throw new Error(`Invalid nanoCpus (${nanoCpuLimit}): must be an integer >= ${MIN_NANO_CPUS}`);
  }
  if (!Number.isInteger(pidsLimit) || pidsLimit < MIN_PIDS_LIMIT) {
    throw new Error(`Invalid pidsLimit (${pidsLimit}): must be an integer >= ${MIN_PIDS_LIMIT}`);
  }

  const containerName = `reapd-${opts.subdomain}`; // subdomain is the bare label, e.g. "pr-104"
  const traefikRouter = opts.subdomain; // e.g. "pr-104"

  const effectiveEnv: Record<string, string> = {
    PORT: String(appPort),
    ...(opts.env ?? {}),
  };
  const envArray = Object.entries(effectiveEnv).map(
    ([k, v]) => `${k}=${v}`
  );
  const runtime = resolveContainerRuntime(opts.runtime);

  const container = await docker.createContainer({
    name: containerName,
    Image: opts.imageTag,
    Env: envArray,
    // Traefik discovers this container via these labels
    Labels: {
      'reapd.managed': 'true',
      'reapd.deployment_id': opts.deploymentId,
      'reapd.subdomain': opts.subdomain,
      'traefik.enable': 'true',
      [`traefik.http.routers.${traefikRouter}.rule`]:
        `Host(\`${opts.subdomain}.preview.localhost\`)`,
      [`traefik.http.routers.${traefikRouter}.entrypoints`]: 'websecure',
      [`traefik.http.routers.${traefikRouter}.tls`]: 'true',
      [`traefik.http.services.${traefikRouter}.loadbalancer.server.port`]:
        String(appPort),
    },
    HostConfig: {
      // ── Resource constraints (PRD v2.2 §7) ────────────────────────────
      Memory: memoryLimit,
      MemorySwap: memoryLimit,    // swap = memory → zero disk thrashing
      NanoCpus: nanoCpuLimit,
      PidsLimit: pidsLimit,
      // ── Capability & syscall hardening ─────────────────────────────────
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges:true'],
      ...(runtime ? { Runtime: runtime } : {}),
      // ── Log driver ────────────────────────────────────────────────────
      LogConfig: {
        Type: 'json-file',
        // compress must be off: Docker rejects compression with max-file=1
        Config: { 'max-size': LOG_MAX_SIZE, 'max-file': '1', compress: 'false' },
      },
      // ── Network isolation ──────────────────────────────────────────────
      // Only attached to preview-edge — never default bridge or control-internal
      NetworkMode: 'reapd-preview-edge',
    },
    NetworkingConfig: {
      EndpointsConfig: {
        'reapd-preview-edge': {},
      },
    },
  });

  try {
    await container.start();
  } catch (err) {
    await container.remove({ force: true, v: true }).catch(() => {});
    throw err;
  }

  return {
    id: container.id,
    name: containerName,
    subdomain: opts.subdomain,
  };
}

/**
 * Returns `true` iff the specific container ID still exists, its Docker state is `Running`,
 * and (when `expectedName` is provided) it still owns that container name.
 * Used during readiness polling to tie health responses on a shared `pr-<n>.preview.localhost`
 * hostname to the exact container instance created by the current invocation.
 */
export async function isContainerRunning(
  docker: Dockerode,
  containerId: string,
  expectedName?: string
): Promise<boolean> {
  try {
    const info = await docker.getContainer(containerId).inspect();
    if (!info.State?.Running) return false;
    if (expectedName) {
      const actualName = (info.Name ?? '').replace(/^\//, '');
      if (actualName && actualName !== expectedName) return false;
    }
    return true;
  } catch (err: unknown) {
    if (isDockerNotFoundError(err)) return false;
    throw err;
  }
}

/**
 * Waits for `pending` for at most `ms`, releasing the wait if `signal` aborts. The underlying
 * request is not cancelled; its eventual result or rejection is ignored.
 */
function settleWithin<T>(pending: Promise<T>, ms: number, signal: AbortSignal): Promise<T | 'timeout'> {
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      cleanup();
      reject(new AbortError('Health-check aborted: deployment superseded'));
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve('timeout');
    }, Math.max(0, ms));
    const cleanup = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    };
    // Attach handlers first so a late rejection is never unhandled
    pending.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (err: unknown) => {
        cleanup();
        reject(err);
      }
    );
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Polls a container's HTTP health endpoint with exponential backoff.
 * Used in the STARTING phase before transitioning to TESTING.
 *
 * @param internalUrl  URL to poll (e.g. https://pr-104.preview.localhost/health)
 * @param signal       AbortSignal — throws AbortError if superseded
 */
export async function pollUntilHealthy(
  internalUrl: string,
  signal: AbortSignal,
  opts?: {
    maxWaitMs?: number;
    initialDelayMs?: number;
    /**
     * Optional instance liveness/ownership probe checked before issuing a request and again
     * before accepting a healthy HTTP response on a reusable subdomain URL. Returning `false`
     * fails immediately rather than crediting a replacement container's response.
     */
    verifyTarget?: () => Promise<boolean>;
  }
): Promise<void> {
  const maxWait = opts?.maxWaitMs ?? 30_000;
  let delay = opts?.initialDelayMs ?? 250;
  const deadline = Date.now() + maxWait;

  let lastError = 'no response';

  while (Date.now() < deadline) {
    if (signal.aborted) throw new AbortError('Health-check aborted: deployment superseded');

    if (opts?.verifyTarget) {
      const alive = await settleWithin(opts.verifyTarget(), deadline - Date.now(), signal);
      if (alive === 'timeout') {
        lastError = 'target verification timed out';
        break;
      }
      if (!alive) {
        throw new Error(
          `Health-check failed for ${internalUrl}: preview container stopped or was replaced`
        );
      }
    }
    if (signal.aborted) throw new AbortError('Health-check aborted: deployment superseded');

    const remainingBeforeProbe = deadline - Date.now();
    if (remainingBeforeProbe <= 0) break;

    try {
      // Bound each attempt by 2s and by the remaining budget. The abort signal is a hard cap;
      // the request `timeout` option alone only limits socket inactivity.
      const budget = Math.max(1, Math.min(2_000, remainingBeforeProbe));
      const attempt = AbortSignal.any([signal, AbortSignal.timeout(budget)]);
      const status = await probeHttpStatus(internalUrl, attempt, budget);
      // Note: Traefik returns 404 while its Docker provider is still discovering
      // the newly started container (or 502 while the container port is booting).
      if (status >= 200 && status < 500 && status !== 404) {
        if (opts?.verifyTarget) {
          const alive = await settleWithin(opts.verifyTarget(), deadline - Date.now(), signal);
          if (alive === 'timeout') {
            lastError = 'target verification timed out';
            break;
          }
          if (!alive) {
            throw new Error(
              `Health-check failed for ${internalUrl}: preview container stopped or was replaced`
            );
          }
        }
        if (signal.aborted) throw new AbortError('Health-check aborted: deployment superseded');
        if (Date.now() <= deadline) return;
        lastError = `HTTP ${status} (exceeded deadline)`;
        break;
      }
      lastError = `HTTP ${status}`;
    } catch (err: unknown) {
      if (signal.aborted) throw new AbortError('Health-check aborted: deployment superseded');
      if (
        err instanceof Error &&
        err.message.includes('preview container stopped or was replaced')
      ) {
        throw err;
      }
      // Surface TLS certificate chain errors immediately instead of silently retrying for 30s
      const code = (err as { code?: string })?.code;
      if (
        code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
        code === 'SELF_SIGNED_CERT_IN_CHAIN' ||
        code === 'DEPTH_ZERO_SELF_SIGNED_CERT'
      ) {
        throw new Error(
          `TLS verification failed for ${internalUrl} (${code}). Set NODE_EXTRA_CA_CERTS="$(mkcert -CAROOT)/rootCA.pem" for local mkcert TLS.`
        );
      }
      lastError = code ?? (err instanceof Error ? err.message : String(err));
      // Connection refused / attempt timeout — container not ready yet
    }

    const remainingForSleep = deadline - Date.now();
    if (remainingForSleep <= 0) break;
    await sleep(Math.min(delay, remainingForSleep), signal);
    delay = Math.min(delay * 2, 4_000); // cap at 4s between retries
  }

  throw new Error(
    `Health-check timed out after ${maxWait}ms: ${internalUrl} (last error: ${lastError})`
  );
}

/**
 * Force-removes a container and its anonymous volumes.
 * Safe to call on a stopped or non-existent container.
 */
export async function forceRemoveContainer(
  docker: Dockerode,
  containerIdOrName: string
): Promise<void> {
  try {
    const container = docker.getContainer(containerIdOrName);
    await container.remove({ force: true, v: true });
  } catch (err: unknown) {
    // 404 means already removed — not an error
    if (isDockerNotFoundError(err)) return;
    throw err;
  }
}

/**
 * Removes an image tag from the Docker host.
 * Safe to call on a non-existent image (404 is ignored).
 */
export async function removeImage(
  docker: Dockerode,
  imageTag: string,
  opts?: { force?: boolean }
): Promise<void> {
  try {
    const img = docker.getImage(imageTag);
    await img.remove({ force: opts?.force ?? true, noprune: false });
  } catch (err: unknown) {
    if (isDockerNotFoundError(err)) return;
    throw err;
  }
}

export interface ManagedContainerSummary {
  id: string;
  name: string;
  subdomain: string;
  deploymentId: string;
  image: string;
  state: string;
  status: string;
}

/**
 * Lists all preview containers managed by reapd (`reapd.managed=true`).
 */
export async function listManagedContainers(
  docker: Dockerode
): Promise<ManagedContainerSummary[]> {
  const containers = await docker.listContainers({
    all: true,
    filters: { label: ['reapd.managed=true'] },
  });

  return containers.map((c) => {
    const rawName = c.Names[0] ?? '';
    return {
      id: c.Id,
      name: rawName.startsWith('/') ? rawName.slice(1) : rawName,
      subdomain: c.Labels['reapd.subdomain'] ?? '',
      deploymentId: c.Labels['reapd.deployment_id'] ?? '',
      image: c.Image,
      state: c.State,
      status: c.Status,
    };
  });
}

export interface ManagedImageSummary {
  id: string;
  /** Full repository:tag string, e.g. 'reapd-pr-104:a1b2c3d' */
  repoTag: string;
  subdomain: string;
  deploymentId: string;
}

/**
 * Lists all preview images managed by reapd (`reapd.managed=true`), optionally
 * filtered by subdomain. Used by `reapd down` to prune the image even when the
 * container has already been removed.
 */
export async function listManagedImages(
  docker: Dockerode,
  filter?: { subdomain?: string }
): Promise<ManagedImageSummary[]> {
  const labelFilters = ['reapd.managed=true'];
  if (filter?.subdomain) labelFilters.push(`reapd.subdomain=${filter.subdomain}`);

  const images = await docker.listImages({
    filters: { label: labelFilters },
  });

  return images.flatMap((img) => {
    const repoTag = img.RepoTags?.[0] ?? img.Id.slice(0, 19);
    return [{
      id: img.Id,
      repoTag,
      subdomain: img.Labels?.['reapd.subdomain'] ?? '',
      deploymentId: img.Labels?.['reapd.deployment_id'] ?? '',
    }];
  });
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Decides where a `localhost` / `*.localhost` health-check hostname should resolve.
 *
 * - Returns `{ address: '127.0.0.1' }` by default (host-run worker; Traefik publishes on loopback).
 * - Returns `{ hostname: <REAPD_TRAEFIK_HOST> }` when the worker runs inside a container, where
 *   `127.0.0.1:443` is the worker itself and Traefik must be reached by its compose service name.
 * - Returns `null` for any other hostname so normal DNS resolution applies.
 */
export function resolvePreviewIngressTarget(
  hostname: string,
  env: NodeJS.ProcessEnv = process.env
): { address: '127.0.0.1' } | { hostname: string } | null {
  if (hostname !== 'localhost' && !hostname.endsWith('.localhost')) return null;
  const traefikHost = env['REAPD_TRAEFIK_HOST']?.trim();
  if (traefikHost && traefikHost !== '127.0.0.1' && traefikHost !== 'localhost') {
    return { hostname: traefikHost };
  }
  return { address: '127.0.0.1' };
}

/**
 * Performs an HTTP(S) GET probe with RFC 6761 `*.localhost` → `127.0.0.1` resolution
 * (macOS `getaddrinfo` does not resolve `*.preview.localhost` in Node by default,
 * whereas `curl` and browsers have built-in RFC 6761 special-use domain handling).
 * When `REAPD_TRAEFIK_HOST` is set, `*.localhost` resolves to that host instead.
 */
function probeHttpStatus(
  targetUrl: string,
  signal: AbortSignal,
  timeoutMs: number
): Promise<number> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(targetUrl);
    const isHttps = parsed.protocol === 'https:';
    const requestFn = isHttps ? https.request : http.request;

    const req = requestFn(
      parsed,
      {
        method: 'GET',
        timeout: timeoutMs,
        signal,
        lookup: (hostname, options, cb) => {
          const target = resolvePreviewIngressTarget(hostname);
          if (target && 'hostname' in target) {
            dnsLookup(target.hostname, options, cb);
            return;
          }
          if (target) {
            if (typeof options === 'object' && options !== null && options.all) {
              cb(null, [{ address: target.address, family: 4 }]);
            } else {
              cb(null, target.address, 4);
            }
            return;
          }
          dnsLookup(hostname, options, cb);
        },
      },
      (res) => {
        res.resume(); // drain response body
        resolve(res.statusCode ?? 0);
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('ETIMEDOUT'));
    });

    req.on('error', reject);
    req.end();
  });
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new AbortError('Sleep interrupted'));

    const onAbort = () => {
      clearTimeout(timer);
      reject(new AbortError('Sleep interrupted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort); // don't leak a listener per poll
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function isDockerNotFoundError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'statusCode' in err &&
    (err as { statusCode: number }).statusCode === 404
  );
}

export class AbortError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AbortError';
  }
}

