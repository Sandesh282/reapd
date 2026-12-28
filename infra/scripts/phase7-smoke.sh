#!/usr/bin/env bash
# infra/scripts/phase7-smoke.sh
# Phase 7a End-to-End Verification Gate:
#   1. Validates `infra/docker-compose.prod.yml` (zero host ports on postgres/redis/socket-proxy)
#   2. Builds production `apps/api/Dockerfile` and `apps/worker/Dockerfile` images and verifies
#      non-root user (`uid=1000(node)`) + `git` + `docker buildx` inside the worker image
#   3. Provisions gVisor (`runsc`) on Linux and creates hardened preview containers (`pr-701`, `pr-702`)
#      via `@reapd/docker-client` with `REAPD_CONTAINER_RUNTIME=runsc`
#   4. Applies `infra/scripts/apply-network-isolation.sh` (`DOCKER-USER` + `INPUT` chains) and verifies:
#      - Traefik -> preview container HTTPS routing succeeds (HTTP 200)
#      - Preview -> sibling preview container lateral traffic is BLOCKED
#      - Preview -> control-plane (`postgres:5432`, `socket-proxy:2375`) is BLOCKED
#      - Preview -> host gateway ports (`:5432`, `:6379`, `:2375`) are BLOCKED

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

if [[ -f "$ROOT/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "$ROOT/.env"
  set +a
fi

CA_CERT="$ROOT/infra/traefik/certs/rootCA.pem"
if [[ ! -f "$CA_CERT" ]] && command -v mkcert >/dev/null 2>&1; then
  CA_CERT="$(mkcert -CAROOT)/rootCA.pem"
fi
export NODE_EXTRA_CA_CERTS="$CA_CERT"

PR1_SUBDOMAIN="pr-701"
PR2_SUBDOMAIN="pr-702"
PR1_CONTAINER="reapd-$PR1_SUBDOMAIN"
PR2_CONTAINER="reapd-$PR2_SUBDOMAIN"
IMAGE_TAG="reapd-pr-701:g1-phase7a"
API_PROD_IMAGE="reapd-api:phase7-smoke"
WORKER_PROD_IMAGE="reapd-worker:phase7-smoke"
TMP_APP_DIR=""
TMP_BUILD_PROBE_DIR=""
BUILDKIT_SMOKE_CTR="reapd-buildkit"
BK_COMPOSE_PROJECT="reapd-phase7-bk"
BUILD_SMOKE_NET="reapd-build-net"
BUILD_NET_CREATED="0"
BUILD_PROBE_IMAGE="reapd-phase7-build-probe:smoke"
HOST_PROBE_PID=""
HOST_PROBE_PORT_FILE=""

cleanup() {
  echo "🧹 Cleaning up Phase 7 smoke resources..."
  if [[ -n "$HOST_PROBE_PID" ]]; then
    kill "$HOST_PROBE_PID" >/dev/null 2>&1 || true
  fi
  if [[ -n "$HOST_PROBE_PORT_FILE" && -f "$HOST_PROBE_PORT_FILE" ]]; then
    rm -f "$HOST_PROBE_PORT_FILE"
  fi
  docker rm -f -v "${BUILDKIT_SMOKE_CTR}-denied" >/dev/null 2>&1 || true
  docker compose --env-file .env.example -p "$BK_COMPOSE_PROJECT" -f "$ROOT/infra/docker-compose.prod.yml" down -v --remove-orphans >/dev/null 2>&1 || true
  bash "$ROOT/infra/scripts/apply-network-isolation.sh" --remove >/dev/null 2>&1 || true
  if [[ "$BUILD_NET_CREATED" == "1" ]]; then
    docker network rm "$BUILD_SMOKE_NET" >/dev/null 2>&1 || true
  fi
  docker rm -f -v "$PR1_CONTAINER" "$PR2_CONTAINER" >/dev/null 2>&1 || true
  docker rmi -f "$IMAGE_TAG" "$BUILD_PROBE_IMAGE" "$API_PROD_IMAGE" "$WORKER_PROD_IMAGE" >/dev/null 2>&1 || true
  for d in "$TMP_APP_DIR" "$TMP_BUILD_PROBE_DIR"; do
    if [[ -n "$d" && -d "$d" ]]; then
      rm -rf "$d"
    fi
  done
}
trap cleanup EXIT

# ── 1. Validate production compose config (zero host ports on internal infra) ─
echo "🔍 Validating infra/docker-compose.prod.yml security posture..."
PROD_CFG="$(docker compose --env-file .env.example -f infra/docker-compose.prod.yml config --format json)"
node - "$PROD_CFG" <<'NODE_EOF'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const cfg = JSON.parse(process.argv[2]);
const rawCompose = fs.readFileSync('infra/docker-compose.prod.yml', 'utf8');

for (const internalSvc of ['postgres', 'redis', 'socket-proxy', 'buildkit']) {
  const svc = cfg.services?.[internalSvc];
  assert.ok(svc, `Expected service ${internalSvc} in docker-compose.prod.yml`);
  const ports = svc.ports ?? [];
  assert.equal(
    ports.length,
    0,
    `Expected ${internalSvc} to publish 0 host ports in docker-compose.prod.yml, found ${JSON.stringify(ports)}`
  );
}

const BUILDKIT_IMAGE_REF =
  'moby/buildkit:v0.35.2-rootless@sha256:0d706fe3ed5604c894881c3c2b15a15f786f90520c3e40d3954b93c03db52585';
assert.equal(
  cfg.services?.buildkit?.image,
  BUILDKIT_IMAGE_REF,
  `Expected buildkit to use digest-pinned ${BUILDKIT_IMAGE_REF}`
);
const buildkitNets = Object.keys(cfg.services?.buildkit?.networks ?? {});
assert.deepEqual(
  buildkitNets,
  ['build-net'],
  `Expected buildkit to attach ONLY to build-net, found ${JSON.stringify(buildkitNets)}`
);
assert.notEqual(
  cfg.services?.buildkit?.privileged,
  true,
  'Expected rootless buildkit to run without privileged: true'
);
const buildkitSecOpts = cfg.services?.buildkit?.security_opt ?? [];
for (const reqOpt of ['seccomp=unconfined', 'systempaths=unconfined', 'apparmor=reapd-buildkit']) {
  assert.ok(
    buildkitSecOpts.includes(reqOpt),
    `Expected buildkit security_opt to include ${reqOpt}, got ${JSON.stringify(buildkitSecOpts)}`
  );
}
const buildkitCmd = cfg.services?.buildkit?.command ?? [];
assert.ok(
  !buildkitCmd.some((arg) => String(arg).includes('oci-worker-no-process-sandbox')),
  `Expected buildkit command to never pass --oci-worker-no-process-sandbox, got ${JSON.stringify(buildkitCmd)}`
);
assert.equal(
  cfg.services?.worker?.environment?.REAPD_BUILDKIT_HOST,
  'unix:///run/user/1000/buildkit/buildkitd.sock',
  'Expected worker to target isolated buildkit over unix:///run/user/1000/buildkit/buildkitd.sock'
);
assert.equal(
  cfg.networks?.['build-net']?.ipam?.config?.[0]?.subnet,
  '172.30.1.0/24',
  'Expected build-net default subnet to be 172.30.1.0/24 (avoiding AWS default VPC 172.31.0.0/16)'
);

// Verify Postgres mounts 0001_initial_schema.sql into /docker-entrypoint-initdb.d and Redis persists AOF to redis_data
const pgVolumes = cfg.services?.postgres?.volumes ?? [];
assert.ok(
  pgVolumes.some((v) => String(v.target ?? '').startsWith('/docker-entrypoint-initdb.d/') && v.read_only),
  'Expected postgres in docker-compose.prod.yml to mount 0001_initial_schema.sql read-only into /docker-entrypoint-initdb.d/'
);
const redisCmd = cfg.services?.redis?.command ?? [];
const redisVols = cfg.services?.redis?.volumes ?? [];
assert.ok(
  Array.isArray(redisCmd) && redisCmd.includes('--appendonly') && redisCmd.includes('yes'),
  'Expected redis in docker-compose.prod.yml to enable AOF persistence (--appendonly yes)'
);
assert.ok(
  redisVols.some((v) => v.source === 'redis_data' && v.target === '/data'),
  'Expected redis in docker-compose.prod.yml to mount persistent redis_data volume at /data'
);

// Verify worker & reconciler share build_tmp on /var/lib/reapd-build and worker enforces CA + isolation marker
const workerEnv = cfg.services?.worker?.environment ?? {};
const reconcilerEnv = cfg.services?.reconciler?.environment ?? {};
assert.equal(workerEnv.TMPDIR, '/var/lib/reapd-build');
assert.equal(reconcilerEnv.TMPDIR, '/var/lib/reapd-build');
assert.equal(workerEnv.NODE_EXTRA_CA_CERTS, '/etc/reapd/rootCA.pem');
assert.equal(workerEnv.REAPD_ISOLATION_MARKER, '/run/reapd/isolation-ok');
assert.ok('REAPD_SMOKE_REQUIRED' in workerEnv, 'Expected worker to forward REAPD_SMOKE_REQUIRED');

for (const roleSvc of ['worker', 'reconciler']) {
  const vols = cfg.services?.[roleSvc]?.volumes ?? [];
  assert.ok(
    vols.some((v) => v.source === 'build_tmp' && v.target === '/var/lib/reapd-build'),
    `Expected ${roleSvc} to mount shared build_tmp volume at /var/lib/reapd-build`
  );
}
const workerVols = cfg.services?.worker?.volumes ?? [];
// Note: older compose-go versions declare `CreateHostPath bool` with `json:"create_host_path,omitempty"`,
// which omits `create_host_path` from JSON when `false` (emitting `true` only when enabled), whereas
// newer compose-go emits `"create_host_path": false`. Check both JSON (`!== true`) and YAML declaration.
assert.ok(
  workerVols.some(
    (v) =>
      v.type === 'bind' &&
      v.target === '/etc/reapd/rootCA.pem' &&
      v.read_only === true &&
      v.bind?.create_host_path !== true
  ) && /target:\s*\/etc\/reapd\/rootCA\.pem[\s\S]{0,160}?create_host_path:\s*false/.test(rawCompose),
  'Expected worker to bind-mount rootCA.pem read-only with create_host_path: false'
);
assert.ok(
  workerVols.some((v) => v.target === '/run/reapd' && v.read_only),
  'Expected worker to bind-mount /run/reapd read-only for isolation marker checks'
);

console.log('✅ docker-compose.prod.yml exposes zero internal host ports and wires schema init, shared build_tmp, CA trust, and isolation marker');
NODE_EOF

# ── 2. Build production Dockerfiles & verify non-root runtime ────────────────
echo "🐳 Building production API & Worker images (apps/api/Dockerfile, apps/worker/Dockerfile)..."
docker build -q -f apps/api/Dockerfile -t "$API_PROD_IMAGE" . >/dev/null
docker build -q -f apps/worker/Dockerfile -t "$WORKER_PROD_IMAGE" . >/dev/null

API_UID="$(docker run --rm --entrypoint id "$API_PROD_IMAGE" -u)"
WORKER_UID="$(docker run --rm --entrypoint id "$WORKER_PROD_IMAGE" -u)"
if [[ "$API_UID" == "0" || "$WORKER_UID" == "0" ]]; then
  echo "❌ FAIL: production images must run as non-root user (got api=$API_UID, worker=$WORKER_UID)"
  exit 1
fi
docker run --rm --entrypoint sh "$WORKER_PROD_IMAGE" -c "git --version >/dev/null && docker --version >/dev/null && docker buildx version >/dev/null && nixpacks --version >/dev/null && test -d /var/lib/reapd-build && test -w /var/lib/reapd-build"
# The CMD is `node --import tsx ...`; prove tsx resolves inside both images (it's a devDependency,
# so an `npm ci` that omits dev deps under NODE_ENV=production would crash the container on start).
for img in "$API_PROD_IMAGE" "$WORKER_PROD_IMAGE"; do
  if ! docker run --rm --entrypoint node "$img" --import tsx --eval "process.exit(0)"; then
    echo "❌ FAIL: 'node --import tsx' cannot resolve tsx inside $img"
    exit 1
  fi
done
echo "✅ Production images built and verified (non-root uid=$WORKER_UID, tsx resolvable, git + docker buildx present)"

# ── 3. Install & register gVisor (`runsc`) on Linux if not already registered ─
RUNTIME_TO_USE=""
if [[ "$(uname -s)" == "Linux" ]]; then
  if ! docker info --format '{{json .Runtimes}}' 2>/dev/null | grep -q '"runsc"'; then
    echo "🛡️  Installing gVisor (runsc) on Linux host..."
    ARCH="$(uname -m)"
    URL="https://storage.googleapis.com/gvisor/releases/release/latest/${ARCH}"
    TMP_GVISOR="$(mktemp -d)"
    # gVisor no longer publishes a bare `runsc` binary (that URL 404s). Releases ship as a tarball
    # containing `runsc`, `containerd-shim-runsc-v1`, and the `gvisor-bin/` sidecar dir that
    # `runsc` expects next to itself at runtime.
    curl -fsSL "${URL}/gvisor.tar.zstd" -o "${TMP_GVISOR}/gvisor.tar.zstd"
    curl -fsSL "${URL}/gvisor.tar.zstd.sha512" -o "${TMP_GVISOR}/gvisor.tar.zstd.sha512"
    (cd "$TMP_GVISOR" && sha512sum -c gvisor.tar.zstd.sha512)
    sudo tar --zstd -xf "${TMP_GVISOR}/gvisor.tar.zstd" -C /usr/local/bin
    rm -rf "$TMP_GVISOR"

    DAEMON_JSON="/etc/docker/daemon.json"
    if [[ -f "$DAEMON_JSON" ]]; then
      EXISTING="$(cat "$DAEMON_JSON")"
    else
      EXISTING="{}"
    fi
    UPDATED="$(jq '.runtimes = (.runtimes // {}) + {"runsc": {"path": "/usr/local/bin/runsc", "runtimeArgs": ["--platform=systrap"]}}' <<<"$EXISTING")"
    echo "$UPDATED" | sudo tee "$DAEMON_JSON" >/dev/null

    if sudo systemctl reload docker 2>/dev/null; then
      true
    elif pidof dockerd >/dev/null 2>&1; then
      sudo kill -SIGHUP "$(pidof dockerd)"
    fi

    for _ in {1..20}; do
      if docker info --format '{{json .Runtimes}}' 2>/dev/null | grep -q '"runsc"'; then
        break
      fi
      sleep 0.5
    done
  fi

  if ! docker info --format '{{json .Runtimes}}' 2>/dev/null | grep -q '"runsc"'; then
    echo "❌ FAIL: runsc runtime is not registered in docker info on Linux"
    docker info || true
    exit 1
  fi
  RUNTIME_TO_USE="runsc"
  echo "✅ gVisor (runsc) runtime registered with Docker Engine"
else
  echo "ℹ️  Non-Linux host ($(uname -s)): using default runtime (gVisor runsc requires Linux kernel)"
fi

# ── 4. Build fixture preview image & launch 2 preview containers ──────────────
TMP_APP_DIR="$(mktemp -d /tmp/reapd-phase7-app-XXXXXX)"
cat >"$TMP_APP_DIR/server.js" <<'EOF'
const http = require('node:http');
const label = process.env.PREVIEW_LABEL || 'reapd-phase7-ok';
const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end(label);
});
server.listen(3000, '0.0.0.0');
EOF

cat >"$TMP_APP_DIR/Dockerfile" <<'EOF'
FROM node:22-alpine
WORKDIR /app
COPY server.js ./
EXPOSE 3000
CMD ["node", "server.js"]
EOF

docker build -q -t "$IMAGE_TAG" "$TMP_APP_DIR" >/dev/null

docker rm -f -v "$PR1_CONTAINER" "$PR2_CONTAINER" >/dev/null 2>&1 || true

echo "🚀 Creating hardened preview containers ($PR1_CONTAINER, $PR2_CONTAINER)..."
REAPD_CONTAINER_RUNTIME="$RUNTIME_TO_USE" node --import tsx - "$IMAGE_TAG" "$PR1_SUBDOMAIN" "$PR2_SUBDOMAIN" <<'NODE_EOF'
const {
  createDockerClient,
  createPreviewContainer,
  pollUntilHealthy,
} = require('./packages/docker-client/src/index.ts');

const [imageTag, sub1, sub2] = process.argv.slice(2);
const docker = createDockerClient();

(async () => {
  await createPreviewContainer(docker, {
    deploymentId: '00000000-0000-0000-0000-000000000701',
    imageTag,
    subdomain: sub1,
    env: { PREVIEW_LABEL: 'reapd-phase7-pr701' },
  });
  await createPreviewContainer(docker, {
    deploymentId: '00000000-0000-0000-0000-000000000702',
    imageTag,
    subdomain: sub2,
    env: { PREVIEW_LABEL: 'reapd-phase7-pr702' },
  });

  const ac = new AbortController();
  await pollUntilHealthy(`https://${sub1}.preview.localhost/health`, ac.signal, { maxWaitMs: 30_000 });
  await pollUntilHealthy(`https://${sub2}.preview.localhost/health`, ac.signal, { maxWaitMs: 30_000 });
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
NODE_EOF

if [[ "$RUNTIME_TO_USE" == "runsc" ]]; then
  ACTUAL_RUNTIME="$(docker inspect "$PR1_CONTAINER" --format '{{.HostConfig.Runtime}}')"
  if [[ "$ACTUAL_RUNTIME" != "runsc" ]]; then
    echo "❌ FAIL: expected $PR1_CONTAINER HostConfig.Runtime='runsc', got '$ACTUAL_RUNTIME'"
    exit 1
  fi
  # gVisor's emulated kernel prints a "gVisor" boot banner in dmesg and reports a fixed
  # synthetic kernel version (4.4.0) in /proc/version; either proves we're not on the host kernel.
  DMESG_OUT="$(docker exec "$PR1_CONTAINER" dmesg 2>&1 || true)"
  PROC_VERSION="$(docker exec "$PR1_CONTAINER" cat /proc/version 2>&1 || true)"
  HOST_KERNEL="$(uname -r)"
  if [[ "$DMESG_OUT" != *"gVisor"* && "$PROC_VERSION" == *"$HOST_KERNEL"* ]]; then
    echo "❌ FAIL: $PR1_CONTAINER appears to share the host kernel ($HOST_KERNEL)"
    echo "   dmesg: $DMESG_OUT"
    echo "   /proc/version: $PROC_VERSION"
    exit 1
  fi
  echo "✅ Verified $PR1_CONTAINER is sandboxed under gVisor (runsc)"
fi

# ── 5. Apply DOCKER-USER + INPUT network isolation & verify enforcement ───────
echo "🔒 Testing pre-isolation baseline and applying DOCKER-USER + INPUT isolation..."

# Helper that runs an outbound TCP probe from inside PR1_CONTAINER:
#   exit 0  -> TCP connected
#   exit 42 -> TCP blocked / timed out / refused
#   other   -> docker exec / harness error (never mistaken for "blocked")
probe_from_preview() {
  local host="$1"
  local port="$2"
  local rc=0
  docker exec "$PR1_CONTAINER" node -e "
    const net = require('node:net');
    const sock = net.connect({ host: '$host', port: $port, timeout: 1500 });
    sock.on('connect', () => { sock.destroy(); process.exit(0); });
    sock.on('timeout', () => { sock.destroy(); process.exit(42); });
    sock.on('error', () => { process.exit(42); });
  " >/dev/null 2>&1 || rc=$?
  return "$rc"
}

assert_reachable_from_preview() {
  local label="$1"
  local host="$2"
  local port="$3"
  local rc=0
  probe_from_preview "$host" "$port" || rc=$?
  if [[ "$rc" -ne 0 ]]; then
    echo "❌ FAIL: expected $PR1_CONTAINER to reach $label ($host:$port) BEFORE isolation (exit=$rc)"
    exit 1
  fi
  echo "   🔓 Pre-isolation baseline confirmed reachable: $PR1_CONTAINER -> $label ($host:$port)"
}

assert_blocked_from_preview() {
  local label="$1"
  local host="$2"
  local port="$3"
  local rc=0
  probe_from_preview "$host" "$port" || rc=$?
  if [[ "$rc" -eq 0 ]]; then
    echo "❌ FAIL: preview container $PR1_CONTAINER was able to reach $label ($host:$port) — isolation breach!"
    exit 1
  fi
  if [[ "$rc" -ne 42 ]]; then
    echo "❌ FAIL: probe $PR1_CONTAINER -> $label ($host:$port) errored unexpectedly (exit=$rc, expected 42)"
    exit 1
  fi
  echo "   🛡️  Blocked $PR1_CONTAINER -> $label ($host:$port)"
}

HOST_PROBE_PORT=""
if [[ "$(uname -s)" == "Linux" ]]; then
  # Ensure no stale rules from a prior run skew the baseline check
  bash "$ROOT/infra/scripts/apply-network-isolation.sh" --remove >/dev/null 2>&1 || true

  PR2_IP="$(docker inspect "$PR2_CONTAINER" --format '{{with index .NetworkSettings.Networks "reapd-preview-edge"}}{{.IPAddress}}{{end}}')"
  EDGE_GW_IP="$(docker network inspect reapd-preview-edge --format '{{(index .IPAM.Config 0).Gateway}}')"
  PG_CTRL_IP="$(docker inspect reapd-postgres --format '{{with index .NetworkSettings.Networks "reapd-control-internal"}}{{.IPAddress}}{{end}}')"
  SP_CTRL_IP="$(docker inspect reapd-socket-proxy --format '{{with index .NetworkSettings.Networks "reapd-control-internal"}}{{.IPAddress}}{{end}}')"

  # Start a temporary host TCP listener on 0.0.0.0 so the bridge gateway port is genuinely
  # reachable before applying the INPUT rule (proving the firewall, not loopback binding, blocks it).
  HOST_PROBE_PORT_FILE="$(mktemp /tmp/reapd-phase7-port-XXXXXX)"
  node -e "
    const fs = require('node:fs');
    const net = require('node:net');
    const srv = net.createServer((s) => {
      s.on('error', () => {});
      s.end('ok');
    });
    srv.on('error', () => {});
    srv.listen(0, '0.0.0.0', () => {
      fs.writeFileSync(process.argv[1], String(srv.address().port));
    });
  " "$HOST_PROBE_PORT_FILE" &
  HOST_PROBE_PID=$!

  for _ in {1..30}; do
    if [[ -s "$HOST_PROBE_PORT_FILE" ]]; then
      HOST_PROBE_PORT="$(cat "$HOST_PROBE_PORT_FILE")"
      break
    fi
    sleep 0.1
  done
  if [[ -z "$HOST_PROBE_PORT" ]]; then
    echo "❌ FAIL: temporary host TCP probe listener did not bind a port"
    exit 1
  fi

  # Ensure isolated build network exists before applying firewall rules (mandatory in apply-network-isolation.sh).
  # Tag with Compose project/network labels so `docker compose -p "$BK_COMPOSE_PROJECT" -f infra/docker-compose.prod.yml up -d --wait --no-deps buildkit`
  # adopts it cleanly without a label conflict.
  if ! docker network inspect "$BUILD_SMOKE_NET" >/dev/null 2>&1; then
    docker network create \
      --driver bridge \
      -o com.docker.network.bridge.name=br-reapd-build \
      --subnet 172.30.1.0/24 \
      --gateway 172.30.1.1 \
      --label "com.docker.compose.project=$BK_COMPOSE_PROJECT" \
      --label "com.docker.compose.network=build-net" \
      "$BUILD_SMOKE_NET" >/dev/null
    BUILD_NET_CREATED="1"
  fi
  BUILD_GW_IP="$(docker network inspect "$BUILD_SMOKE_NET" --format '{{(index .IPAM.Config 0).Gateway}}')"
  if [[ -z "$BUILD_GW_IP" ]]; then
    BUILD_GW_IP="$(ip -4 -o addr show dev br-reapd-build 2>/dev/null | awk '{split($4,a,"/"); print a[1]; exit}')"
  fi
  if [[ -z "$BUILD_GW_IP" ]]; then
    echo "❌ FAIL: could not determine gateway IP for $BUILD_SMOKE_NET"
    exit 1
  fi

  # Prove targets ARE reachable before isolation so post-isolation assertions are non-vacuous:
  # 1. Preview baselines (on reapd-preview-edge)
  assert_reachable_from_preview "sibling preview container ($PR2_CONTAINER)" "$PR2_IP" 3000
  assert_reachable_from_preview "host gateway listener" "$EDGE_GW_IP" "$HOST_PROBE_PORT"
  # 2. Build baselines: confirm postgres & socket-proxy listeners are up on reapd-control-internal,
  #    and confirm the br-reapd-build host gateway listener is reachable from reapd-build-net before --apply.
  docker run --rm --network reapd-control-internal node:22-alpine node -e "
    const net = require('node:net');
    const targets = [['postgres', '$PG_CTRL_IP', 5432], ['socket-proxy', '$SP_CTRL_IP', 2375]];
    Promise.all(targets.map(([name, host, port]) => new Promise((resolve, reject) => {
      const s = net.connect({ host, port, timeout: 1500 });
      s.on('connect', () => { s.destroy(); resolve(); });
      s.on('timeout', () => { s.destroy(); reject(new Error(name + ' timed out from control-internal')); });
      s.on('error', (e) => reject(new Error(name + ' error from control-internal: ' + (e.code || e.message || String(e)))));
    }))).catch((e) => { console.error(e.message); process.exit(1); });
  "
  echo "   🔓 Pre-isolation baseline confirmed listeners up on control-internal: postgres ($PG_CTRL_IP:5432), socket-proxy ($SP_CTRL_IP:2375)"
  docker run --rm --network "$BUILD_SMOKE_NET" node:22-alpine node -e "
    const net = require('node:net');
    const s = net.connect({ host: '$BUILD_GW_IP', port: $HOST_PROBE_PORT, timeout: 1500 });
    s.on('connect', () => { s.destroy(); process.exit(0); });
    s.on('timeout', () => { s.destroy(); console.error('build host-gateway ($BUILD_GW_IP:$HOST_PROBE_PORT) timed out before --apply'); process.exit(1); });
    s.on('error', (e) => { console.error('build host-gateway ($BUILD_GW_IP:$HOST_PROBE_PORT) error before --apply: ' + (e.code || e.message || String(e))); process.exit(1); });
  "
  echo "   🔓 Pre-isolation baseline confirmed reachable from $BUILD_SMOKE_NET: host gateway ($BUILD_GW_IP:$HOST_PROBE_PORT)"
fi

bash "$ROOT/infra/scripts/apply-network-isolation.sh" --apply
bash "$ROOT/infra/scripts/apply-network-isolation.sh" --check

# 5a. Traefik -> Preview MUST still succeed
BODY1="$(curl -fsSL --cacert "$CA_CERT" --resolve "$PR1_SUBDOMAIN.preview.localhost:443:127.0.0.1" "https://$PR1_SUBDOMAIN.preview.localhost/")"
if [[ "$BODY1" != "reapd-phase7-pr701" ]]; then
  echo "❌ FAIL: expected 'reapd-phase7-pr701' through Traefik after network isolation, got '$BODY1'"
  exit 1
fi
echo "✅ Traefik -> preview ingress allowed ($BODY1)"

if [[ "$(uname -s)" == "Linux" ]]; then
  # 5b. Preview <-> Preview lateral movement MUST now be blocked
  assert_blocked_from_preview "sibling preview container ($PR2_CONTAINER)" "$PR2_IP" 3000

  # 5c. Preview -> Control-internal services MUST be blocked
  assert_blocked_from_preview "control-plane postgres" "$PG_CTRL_IP" 5432
  assert_blocked_from_preview "control-plane socket-proxy" "$SP_CTRL_IP" 2375

  # 5d. Preview -> Host gateway listener (proven reachable before --apply) MUST now be blocked
  assert_blocked_from_preview "host gateway listener" "$EDGE_GW_IP" "$HOST_PROBE_PORT"

  # 5e. Marker creation, rule-order tamper detection, and atomic self-healing
  if [[ ! -r /run/reapd/isolation-ok ]]; then
    echo "❌ FAIL: expected /run/reapd/isolation-ok to exist and be world-readable after --apply"
    exit 1
  fi
  # Insert a no-op RFC 5737 TEST-NET-2 rule ahead of REAPD-EDGE-FWD at DOCKER-USER position 1
  # (uses built-in IP match + RETURN so no optional xt_comment kernel module is required)
  sudo iptables -w 10 -I DOCKER-USER 1 -s 198.51.100.254/32 -j RETURN
  if bash "$ROOT/infra/scripts/apply-network-isolation.sh" --check >/dev/null 2>&1; then
    sudo iptables -w 10 -D DOCKER-USER -s 198.51.100.254/32 -j RETURN 2>/dev/null || true
    echo "❌ FAIL: expected apply-network-isolation.sh --check to fail when REAPD-EDGE-FWD is displaced from rule #1"
    exit 1
  fi
  if [[ -e /run/reapd/isolation-ok ]]; then
    sudo iptables -w 10 -D DOCKER-USER -s 198.51.100.254/32 -j RETURN 2>/dev/null || true
    echo "❌ FAIL: expected failed --check to delete /run/reapd/isolation-ok"
    exit 1
  fi
  # Clean up probe rule, re-apply, and confirm --check succeeds with no duplicate jump rules
  sudo iptables -w 10 -D DOCKER-USER -s 198.51.100.254/32 -j RETURN 2>/dev/null || true
  bash "$ROOT/infra/scripts/apply-network-isolation.sh" --apply
  bash "$ROOT/infra/scripts/apply-network-isolation.sh" --check
  JUMP_COUNT="$(sudo iptables -w 10 -S DOCKER-USER | grep -c '^[-]A DOCKER-USER -j REAPD-EDGE-FWD$' || true)"
  if [[ "$JUMP_COUNT" != "1" || ! -r /run/reapd/isolation-ok ]]; then
    echo "❌ FAIL: expected exactly 1 REAPD-EDGE-FWD jump and restored /run/reapd/isolation-ok (got jumps=$JUMP_COUNT)"
    exit 1
  fi

  # Verify --revoke withdraws the intake marker while keeping firewall isolation active
  bash "$ROOT/infra/scripts/apply-network-isolation.sh" --revoke
  if [[ -e /run/reapd/isolation-ok ]]; then
    echo "❌ FAIL: expected --revoke to delete /run/reapd/isolation-ok"
    exit 1
  fi
  assert_blocked_from_preview "sibling preview container during --revoke" "$PR2_IP" 3000
  bash "$ROOT/infra/scripts/apply-network-isolation.sh" --check
  if [[ ! -r /run/reapd/isolation-ok ]]; then
    echo "❌ FAIL: expected --check after --revoke to restore /run/reapd/isolation-ok"
    exit 1
  fi
  echo "   🔒 Verified /run/reapd/isolation-ok marker lifecycle, --revoke behavior, and DOCKER-USER tamper detection"

  # 5f. BuildKit build-time RUN isolation + Ubuntu 24.04 AppArmor userns proof (Issue #36)
  echo "🧱 Verifying Ubuntu 24.04 AppArmor userns profile and BuildKit build-time RUN isolation on $BUILD_SMOKE_NET..."
  BUILDKIT_IMAGE="moby/buildkit:v0.35.2-rootless@sha256:0d706fe3ed5604c894881c3c2b15a15f786f90520c3e40d3954b93c03db52585"

  # Explicitly enforce host-wide unprivileged userns restriction (do NOT assume it is set)
  sudo sysctl -q -w kernel.apparmor_restrict_unprivileged_userns=1
  if [[ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns)" != "1" ]]; then
    echo "❌ FAIL: could not enforce kernel.apparmor_restrict_unprivileged_userns=1"
    exit 1
  fi

  # Proof 1: Without the named `reapd-buildkit` AppArmor profile (using Docker's default AppArmor profile),
  # rootless BuildKit MUST fail specifically with a userns/permission error (not any unrelated failure).
  docker rm -f -v "$BUILDKIT_SMOKE_CTR" "${BUILDKIT_SMOKE_CTR}-denied" >/dev/null 2>&1 || true
  DENIED_OUT=""
  DENIED_RC=0
  DENIED_OUT="$(
    docker run --rm \
      --name "${BUILDKIT_SMOKE_CTR}-denied" \
      --network "$BUILD_SMOKE_NET" \
      --security-opt seccomp=unconfined \
      --security-opt systempaths=unconfined \
      "$BUILDKIT_IMAGE" --version 2>&1
  )" || DENIED_RC=$?
  if [[ "$DENIED_RC" -eq 0 ]]; then
    echo "❌ FAIL: expected rootless BuildKit to fail without the reapd-buildkit AppArmor profile when apparmor_restrict_unprivileged_userns=1"
    exit 1
  fi
  if ! grep -Eiq 'operation not permitted|permission denied|unshare|user namespace|newuidmap|clone' <<<"$DENIED_OUT"; then
    echo "❌ FAIL: rootless BuildKit failed without reapd-buildkit profile, but error was not a userns/permission denial (rc=$DENIED_RC):"
    echo "$DENIED_OUT"
    exit 1
  fi
  echo "   🔒 Confirmed rootless BuildKit is blocked with userns/permission error without reapd-buildkit profile (apparmor_restrict_unprivileged_userns=1)"

  # Proof 2: Load the named `reapd-buildkit` AppArmor profile (keeping userns restriction = 1)
  # and boot `buildkit` directly from `infra/docker-compose.prod.yml` so the real digest-pinned
  # image, security_opt, buildkit_sock volume, resource limits, and healthcheck are verified.
  bash "$ROOT/infra/scripts/load-buildkit-apparmor.sh" --apply
  bash "$ROOT/infra/scripts/load-buildkit-apparmor.sh" --check
  if [[ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns)" != "1" ]]; then
    echo "❌ FAIL: kernel.apparmor_restrict_unprivileged_userns is no longer 1 after loading profile"
    exit 1
  fi

  docker compose --env-file .env.example -p "$BK_COMPOSE_PROJECT" -f "$ROOT/infra/docker-compose.prod.yml" up -d --wait --no-deps buildkit
  BUILDKIT_SOCK_VOL="$(docker inspect "$BUILDKIT_SMOKE_CTR" --format '{{range .Mounts}}{{if eq .Destination "/run/user/1000"}}{{.Name}}{{end}}{{end}}')"
  if [[ -z "$BUILDKIT_SOCK_VOL" ]]; then
    echo "❌ FAIL: expected $BUILDKIT_SMOKE_CTR to mount a named socket volume at /run/user/1000"
    docker inspect "$BUILDKIT_SMOKE_CTR" --format '{{json .Mounts}}' || true
    exit 1
  fi
  echo "   ✅ Confirmed Compose prod buildkit ($BUILDKIT_SMOKE_CTR, vol=$BUILDKIT_SOCK_VOL) is healthy under apparmor=reapd-buildkit with apparmor_restrict_unprivileged_userns=1"

  # Verify BuildKit GC policy is parsed from buildkitd.toml (`reservedSpace = "2GB"`, `maxUsedSpace = "10GB"`).
  # BuildKit parses GB as binary GiB (1024^3) while `buildctl debug workers -v` displays SI decimal GB (1000^3),
  # so 2 GiB renders as 2.147483648GB and 10 GiB renders as 10.73741824GB on the catch-all (`All: true`) rule.
  BK_WORKERS_VERBOSE="$(docker exec "$BUILDKIT_SMOKE_CTR" buildctl --addr unix:///run/user/1000/buildkit/buildkitd.sock debug workers -v)"
  BK_ALL_GC_RULE="$(awk '
    /^GC Policy rule#/ {
      if (in_rule && is_all) exit
      in_rule = 1; is_all = 0; block = $0 "\n"; next
    }
    in_rule && /^[^[:space:]]/ {
      if (is_all) exit
      in_rule = 0; next
    }
    in_rule {
      block = block $0 "\n"
      if ($0 ~ /^[[:space:]]+All:[[:space:]]+true([[:space:]]|$)/) is_all = 1
    }
    END { if (is_all) printf "%s", block }
  ' <<<"$BK_WORKERS_VERBOSE")"
  if ! grep -Eq 'Reserved space:[[:space:]]+2\.147483648GB([[:space:]]|$)' <<<"$BK_ALL_GC_RULE" \
    || ! grep -Eq 'Maximum used space:[[:space:]]+10\.73741824GB([[:space:]]|$)' <<<"$BK_ALL_GC_RULE"; then
    echo "❌ FAIL: expected buildctl debug workers -v All: true GC rule to report Reserved space: 2.147483648GB and Maximum used space: 10.73741824GB"
    echo "$BK_WORKERS_VERBOSE"
    exit 1
  fi
  echo "   🧹 Confirmed BuildKit GC policy on All: true rule (Reserved space: 2.147483648GB, Maximum used space: 10.73741824GB)"

  # Confirm unused 172.31.255.1 probe IP is not claimed by any Docker network or specific host route
  UNUSED_172_IP="172.31.255.1"
  DOCKER_NET_IDS="$(docker network ls -q)"
  # shellcheck disable=SC2086
  DOCKER_SUBNETS="$(docker network inspect $DOCKER_NET_IDS --format '{{range .IPAM.Config}}{{.Subnet}} {{end}}')"
  node - "$UNUSED_172_IP" "$DOCKER_SUBNETS" <<'NODE_EOF'
const [ip, subnetsRaw] = process.argv.slice(2);
const toInt = (addr) => addr.split('.').reduce((acc, o) => ((acc << 8) | Number(o)) >>> 0, 0);
const ipInt = toInt(ip);
for (const cidr of subnetsRaw.trim().split(/\s+/).filter(Boolean)) {
  const [net, prefixStr] = cidr.split('/');
  if (!net || !prefixStr || net.includes(':')) continue;
  const prefix = Number(prefixStr);
  const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
  if ((ipInt & mask) === (toInt(net) & mask)) {
    console.error(`❌ FAIL: ${ip} overlaps Docker network subnet ${cidr}`);
    process.exit(1);
  }
}
NODE_EOF
  ROUTE_172="$(ip -o route get "$UNUSED_172_IP" 2>/dev/null || true)"
  ALL_HOST_ROUTES="$(ip -o route show)"
  if [[ -z "$ROUTE_172" ]] || grep -Eq 'dev (br-|docker0|lo)\b' <<<"$ROUTE_172" || grep -qE '^172\.31\.255\.' <<<"$ALL_HOST_ROUTES"; then
    echo "❌ FAIL: $UNUSED_172_IP is routed to a local/Docker interface or specific host route: $ROUTE_172"
    exit 1
  fi
  echo "   🔎 Confirmed $UNUSED_172_IP is unused by Docker networks and host routes ($ROUTE_172)"

  # Read exact packet counters via `iptables-save -c -t filter` (identical format on iptables-nft and iptables-legacy)
  rule_drop_pkts() {
    local rule_exact="$1"
    sudo iptables-save -c -t filter \
      | awk -v target="$rule_exact" '
          $0 ~ /^\[[0-9]+:[0-9]+\] / {
            rule = substr($0, index($0, " ") + 1)
            if (rule == target) {
              cnt = $1
              sub(/^\[/, "", cnt)
              sub(/:.*$/, "", cnt)
              sum += cnt + 0
            }
          }
          END { print sum + 0 }
        '
  }

  PKTS_10_BEFORE="$(rule_drop_pkts "-A REAPD-EDGE-FWD -d 10.0.0.0/8 -i br-reapd-build -j DROP")"
  PKTS_172_BEFORE="$(rule_drop_pkts "-A REAPD-EDGE-FWD -d 172.16.0.0/12 -i br-reapd-build -j DROP")"
  PKTS_192_BEFORE="$(rule_drop_pkts "-A REAPD-EDGE-FWD -d 192.168.0.0/16 -i br-reapd-build -j DROP")"
  PKTS_100_BEFORE="$(rule_drop_pkts "-A REAPD-EDGE-FWD -d 100.64.0.0/10 -i br-reapd-build -j DROP")"
  PKTS_169_BEFORE="$(rule_drop_pkts "-A REAPD-EDGE-FWD -d 169.254.0.0/16 -i br-reapd-build -j DROP")"
  PKTS_IN_BEFORE="$(rule_drop_pkts "-A REAPD-EDGE-IN -i br-reapd-build -j DROP")"

  # Probe directory and Dockerfiles must be readable by uid=1000 inside $WORKER_PROD_IMAGE
  TMP_BUILD_PROBE_DIR="$(mktemp -d /tmp/reapd-phase7-build-probe-XXXXXX)"
  chmod 0755 "$TMP_BUILD_PROBE_DIR"
  cat >"$TMP_BUILD_PROBE_DIR/Dockerfile" <<EOF
# syntax=invalid.example.invalid/attacker/bogus-frontend:latest
FROM node:22-alpine
RUN --mount=type=cache,id=phase7-smoke-cache,target=/tmp/reapd-smoke-cache sh -eu -c 'touch /tmp/reapd-smoke-cache/ok && test -f /tmp/reapd-smoke-cache/ok'
RUN node -e ' \
  const net = require("node:net"); \
  const targets = [ \
    ["postgres", "$PG_CTRL_IP", 5432], \
    ["socket-proxy", "$SP_CTRL_IP", 2375], \
    ["unused-10", "10.255.255.1", 80], \
    ["unused-172", "$UNUSED_172_IP", 80], \
    ["unused-192", "192.168.255.1", 80], \
    ["unused-cgnat", "100.64.0.1", 80], \
    ["host-gateway", "$BUILD_GW_IP", $HOST_PROBE_PORT], \
    ["metadata", "169.254.169.254", 80] \
  ]; \
  (async () => { \
    await Promise.all(targets.map(([name, host, port]) => new Promise((resolve, reject) => { \
      const s = net.connect({ host, port, timeout: 1500 }); \
      s.on("connect", () => { s.destroy(); reject(new Error("BREACH: build RUN reached " + name + " (" + host + ":" + port + ")")); }); \
      s.on("timeout", () => { s.destroy(); resolve(); }); \
      s.on("error", () => { resolve(); }); \
    }))); \
    const res = await fetch("https://registry.npmjs.org/-/ping", { signal: AbortSignal.timeout(10000) }); \
    if (!res.ok) throw new Error("Expected public registry HTTPS fetch to succeed, got HTTP " + res.status); \
    console.log("BUILD_ISOLATION_AND_PUBLIC_EGRESS_OK"); \
  })().catch((e) => { console.error(e.message); process.exit(1); });'
EOF
  cat >"$TMP_BUILD_PROBE_DIR/Dockerfile.offline" <<'EOF'
FROM node:22-alpine
RUN node -e 'console.log("OFFLINE_BUILD_OK")'
EOF
  chmod 0644 "$TMP_BUILD_PROBE_DIR/Dockerfile" "$TMP_BUILD_PROBE_DIR/Dockerfile.offline"

  # Read PINNED_BUILDKIT_SYNTAX directly from image-builder.ts so smoke and worker cannot drift
  PINNED_BUILDKIT_SYNTAX="$(node -e '
    const fs = require("node:fs");
    const src = fs.readFileSync("apps/worker/src/builder/image-builder.ts", "utf8");
    const m = src.match(/export\s+const\s+PINNED_BUILDKIT_SYNTAX\s*=\s*["\x27]([^"\x27]+)["\x27]/);
    if (!m || !/^docker\/dockerfile:[^@]+@sha256:[0-9a-f]{64}$/.test(m[1])) {
      console.error("Failed to extract digest-pinned PINNED_BUILDKIT_SYNTAX from image-builder.ts");
      process.exit(1);
    }
    process.stdout.write(m[1]);
  ')"
  echo "   📌 Extracted PINNED_BUILDKIT_SYNTAX=$PINNED_BUILDKIT_SYNTAX"

  # Run buildx create + gateway.v0 rejection proof + isolated/offline builds inside the SAME production
  # worker container (uid=1000), matching the exact production topology:
  #   worker (uid=1000) -> buildkit_sock (/run/user/1000) -> reapd-buildkit (uid=1000) -> socket-proxy (--load)
  docker run --rm \
    --network reapd-control-internal \
    -e DOCKER_HOST=tcp://reapd-socket-proxy:2375 \
    -e PINNED_BUILDKIT_SYNTAX="$PINNED_BUILDKIT_SYNTAX" \
    -v "$BUILDKIT_SOCK_VOL:/run/user/1000" \
    -v "$TMP_BUILD_PROBE_DIR:/probe:ro" \
    --entrypoint sh \
    "$WORKER_PROD_IMAGE" \
    -eu -c "
      docker buildx create --driver remote --name reapd-isolated-buildkit unix:///run/user/1000/buildkit/buildkitd.sock >/dev/null
      # Daemon defense-in-depth: WITHOUT BUILDKIT_SYNTAX, bogus '# syntax=' must be rejected by gateway.v0 allowlist
      set +e
      DENIED_SYNTAX_OUT=\$(docker buildx build \
        --builder reapd-isolated-buildkit \
        --progress=plain \
        --no-cache \
        --output type=cacheonly \
        /probe 2>&1)
      DENIED_SYNTAX_RC=\$?
      set -e
      if [ \"\$DENIED_SYNTAX_RC\" -eq 0 ]; then
        echo '❌ FAIL: expected bogus # syntax= Dockerfile without BUILDKIT_SYNTAX to be rejected by gateway.v0 allowlist' >&2
        exit 1
      fi
      if ! printf '%s' \"\$DENIED_SYNTAX_OUT\" | grep -Fq 'not an allowed gateway source'; then
        echo \"❌ FAIL: expected 'not an allowed gateway source' error (rc=\$DENIED_SYNTAX_RC):\" >&2
        printf '%s\n' \"\$DENIED_SYNTAX_OUT\" >&2
        exit 1
      fi
      echo '   🔒 Confirmed daemon gateway.v0 allowlist rejected bogus # syntax= without BUILDKIT_SYNTAX'
      # WITH pinned BUILDKIT_SYNTAX, the bogus '# syntax=' line is overridden and RUN --mount=type=cache + isolation build succeeds
      docker buildx build \
        --builder reapd-isolated-buildkit \
        --build-arg \"BUILDKIT_SYNTAX=\$PINNED_BUILDKIT_SYNTAX\" \
        --build-arg BUILDKIT_CACHE_MOUNT_NS=Sandesh282/reapd \
        --progress=plain \
        --no-cache \
        --load \
        --tag '$BUILD_PROBE_IMAGE' \
        /probe
      docker buildx build \
        --builder reapd-isolated-buildkit \
        --build-arg \"BUILDKIT_SYNTAX=\$PINNED_BUILDKIT_SYNTAX\" \
        --progress=plain \
        --no-cache \
        --network none \
        --file /probe/Dockerfile.offline \
        --load \
        --tag '$BUILD_PROBE_IMAGE' \
        /probe
    "

  # Confirm temporary host probe listener stayed alive through all post-isolation probes (non-vacuous check)
  if ! kill -0 "$HOST_PROBE_PID" 2>/dev/null; then
    echo "❌ FAIL: temporary host TCP probe listener exited prematurely before post-isolation checks completed"
    exit 1
  fi

  PKTS_10_AFTER="$(rule_drop_pkts "-A REAPD-EDGE-FWD -d 10.0.0.0/8 -i br-reapd-build -j DROP")"
  PKTS_172_AFTER="$(rule_drop_pkts "-A REAPD-EDGE-FWD -d 172.16.0.0/12 -i br-reapd-build -j DROP")"
  PKTS_192_AFTER="$(rule_drop_pkts "-A REAPD-EDGE-FWD -d 192.168.0.0/16 -i br-reapd-build -j DROP")"
  PKTS_100_AFTER="$(rule_drop_pkts "-A REAPD-EDGE-FWD -d 100.64.0.0/10 -i br-reapd-build -j DROP")"
  PKTS_169_AFTER="$(rule_drop_pkts "-A REAPD-EDGE-FWD -d 169.254.0.0/16 -i br-reapd-build -j DROP")"
  PKTS_IN_AFTER="$(rule_drop_pkts "-A REAPD-EDGE-IN -i br-reapd-build -j DROP")"

  assert_counter_inc() {
    local label="$1"
    local before="$2"
    local after="$3"
    if [[ "$after" -le "$before" ]]; then
      echo "❌ FAIL: expected br-reapd-build DROP counter for $label to increase (before=$before, after=$after)"
      exit 1
    fi
  }
  assert_counter_inc "10.0.0.0/8" "$PKTS_10_BEFORE" "$PKTS_10_AFTER"
  assert_counter_inc "172.16.0.0/12" "$PKTS_172_BEFORE" "$PKTS_172_AFTER"
  assert_counter_inc "192.168.0.0/16" "$PKTS_192_BEFORE" "$PKTS_192_AFTER"
  assert_counter_inc "100.64.0.0/10" "$PKTS_100_BEFORE" "$PKTS_100_AFTER"
  assert_counter_inc "169.254.0.0/16" "$PKTS_169_BEFORE" "$PKTS_169_AFTER"
  assert_counter_inc "REAPD-EDGE-IN (host gateway)" "$PKTS_IN_BEFORE" "$PKTS_IN_AFTER"

  echo "   🛡️  DROP counters increased on br-reapd-build: 10/8 ($PKTS_10_BEFORE->$PKTS_10_AFTER), 172.16/12 ($PKTS_172_BEFORE->$PKTS_172_AFTER), 192.168/16 ($PKTS_192_BEFORE->$PKTS_192_AFTER), 100.64/10 ($PKTS_100_BEFORE->$PKTS_100_AFTER), 169.254/16 ($PKTS_169_BEFORE->$PKTS_169_AFTER), INPUT ($PKTS_IN_BEFORE->$PKTS_IN_AFTER)"

  # Restart persistence check: `/run/user/1000` is persisted in `$BUILDKIT_SOCK_VOL`; prove
  # restarting `reapd-buildkit` succeeds cleanly despite leftover runtime files and serves a fresh build.
  echo "🔄 Restarting $BUILDKIT_SMOKE_CTR to verify clean restart with persisted runtime volume..."
  docker restart "$BUILDKIT_SMOKE_CTR" >/dev/null
  BK_RESTART_HEALTHY="0"
  for _ in {1..30}; do
    if [[ "$(docker inspect "$BUILDKIT_SMOKE_CTR" --format '{{.State.Health.Status}}' 2>/dev/null || true)" == "healthy" ]]; then
      BK_RESTART_HEALTHY="1"
      break
    fi
    sleep 1
  done
  if [[ "$BK_RESTART_HEALTHY" != "1" ]]; then
    echo "❌ FAIL: $BUILDKIT_SMOKE_CTR did not become healthy after restart with persisted /run/user/1000 volume"
    docker logs "$BUILDKIT_SMOKE_CTR" || true
    exit 1
  fi
  docker run --rm \
    --network reapd-control-internal \
    -e DOCKER_HOST=tcp://reapd-socket-proxy:2375 \
    -e PINNED_BUILDKIT_SYNTAX="$PINNED_BUILDKIT_SYNTAX" \
    -v "$BUILDKIT_SOCK_VOL:/run/user/1000" \
    -v "$TMP_BUILD_PROBE_DIR:/probe:ro" \
    --entrypoint sh \
    "$WORKER_PROD_IMAGE" \
    -eu -c "
      docker buildx create --driver remote --name reapd-isolated-buildkit unix:///run/user/1000/buildkit/buildkitd.sock >/dev/null
      docker buildx build \
        --builder reapd-isolated-buildkit \
        --build-arg \"BUILDKIT_SYNTAX=\$PINNED_BUILDKIT_SYNTAX\" \
        --progress=plain \
        --no-cache \
        --network none \
        --file /probe/Dockerfile.offline \
        --load \
        --tag '$BUILD_PROBE_IMAGE' \
        /probe
    "
  echo "✅ Verified BuildKit build-time RUN isolation (Compose prod buildkit + GC policy + pinned BUILDKIT_SYNTAX & gateway.v0 allowlist + restart persistence + AppArmor userns proof + all DROP counters + public registry HTTPS + --network=none)"
fi

echo "✅ PASS: Phase 7a verification gate complete (prod Dockerfiles + compose + gVisor runsc + DOCKER-USER network isolation)"

