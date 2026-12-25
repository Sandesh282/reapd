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
  bash "$ROOT/infra/scripts/apply-network-isolation.sh" --remove >/dev/null 2>&1 || true
  docker rm -f -v "$PR1_CONTAINER" "$PR2_CONTAINER" >/dev/null 2>&1 || true
  docker rmi -f "$IMAGE_TAG" "$API_PROD_IMAGE" "$WORKER_PROD_IMAGE" >/dev/null 2>&1 || true
  if [[ -n "$TMP_APP_DIR" && -d "$TMP_APP_DIR" ]]; then
    rm -rf "$TMP_APP_DIR"
  fi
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

for (const internalSvc of ['postgres', 'redis', 'socket-proxy']) {
  const svc = cfg.services?.[internalSvc];
  assert.ok(svc, `Expected service ${internalSvc} in docker-compose.prod.yml`);
  const ports = svc.ports ?? [];
  assert.equal(
    ports.length,
    0,
    `Expected ${internalSvc} to publish 0 host ports in docker-compose.prod.yml, found ${JSON.stringify(ports)}`
  );
}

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
docker run --rm --entrypoint sh "$WORKER_PROD_IMAGE" -c "git --version >/dev/null && docker --version >/dev/null && docker buildx version >/dev/null && test -d /var/lib/reapd-build && test -w /var/lib/reapd-build"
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
    const srv = net.createServer((s) => s.end('ok'));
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

  # Prove both targets ARE reachable before isolation so the post-isolation assertions aren't vacuous
  assert_reachable_from_preview "sibling preview container ($PR2_CONTAINER)" "$PR2_IP" 3000
  assert_reachable_from_preview "host gateway listener" "$EDGE_GW_IP" "$HOST_PROBE_PORT"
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
fi

echo "✅ PASS: Phase 7a verification gate complete (prod Dockerfiles + compose + gVisor runsc + DOCKER-USER network isolation)"

