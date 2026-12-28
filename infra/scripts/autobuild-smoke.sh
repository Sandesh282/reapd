#!/usr/bin/env bash
# Zero-Dockerfile Nixpacks autobuild E2E smoke test (Issue #34):
#   1. Provisions pinned, SHA-256-verified Nixpacks v1.41.0 into a temp bin dir if not on PATH
#   2. Creates a temporary Dockerfile-less Node git repository (package.json + server.js only)
#   3. Verifies REAPD_ENABLE_AUTOBUILD=false (default) fails closed on the Dockerfile-less repo
#   4. Boots API + Worker (with REAPD_ENABLE_AUTOBUILD=true), delivers a signed PR webhook
#      for PR #801, and verifies the deployment reaches LIVE behind Traefik HTTPS
#   5. Verifies HTTP 200 body at https://pr-801.preview.localhost/, PORT=3000 in image & container
#      env, and cleans up all test state (container, image, DB rows, Redis keys, temp dirs)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

if [[ -f "$ROOT/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "$ROOT/.env"
  set +a
fi

: "${DATABASE_URL:?DATABASE_URL not set — run npm run env:init}"
: "${REDIS_URL:?REDIS_URL not set — run npm run env:init}"

MKCERT_CAROOT="$(mkcert -CAROOT)"
export NODE_EXTRA_CA_CERTS="$MKCERT_CAROOT/rootCA.pem"

NIXPACKS_VERSION="v1.41.0"
TEST_PR_NUMBER=801
TEST_REPO_ID=999801
TEST_REPO_OWNER="Sandesh282"
TEST_REPO_NAME="reapd-autobuild-smoke"
TEST_WEBHOOK_SECRET="autobuild-smoke-secret-34"
API_PORT=3801
BUILD_QUEUE="build-autobuild-smoke-$$"
DELIVERY_INSTALL="$(node -e 'console.log(crypto.randomUUID())')"
DELIVERY_PR="$(node -e 'console.log(crypto.randomUUID())')"

TMP_DIR="$(mktemp -d /tmp/reapd-autobuild-smoke-XXXXXX)"
TMP_REPO="$TMP_DIR/repo"
API_LOG="$TMP_DIR/api.log"
WORKER_LOG="$TMP_DIR/worker.log"
API_PID=""
WORKER_PID=""

cleanup() {
  echo "🧹 Cleaning up autobuild smoke resources..."
  if [[ -n "$API_PID" ]]; then
    kill "$API_PID" >/dev/null 2>&1 || true
  fi
  if [[ -n "$WORKER_PID" ]]; then
    kill "$WORKER_PID" >/dev/null 2>&1 || true
  fi
  docker rm -f -v "reapd-pr-$TEST_PR_NUMBER" >/dev/null 2>&1 || true
  for img in $(docker images --format '{{.Repository}}:{{.Tag}}' | grep "^reapd-pr-$TEST_PR_NUMBER:" || true); do
    docker rmi -f "$img" >/dev/null 2>&1 || true
  done
  DEPLOY_IDS="$(docker exec -i reapd-postgres psql -U reapd -d reapd -tAq -c \
    "SELECT d.id FROM deployments d JOIN pull_requests pr ON pr.id = d.pull_request_id JOIN repositories r ON r.id = pr.repo_id WHERE r.github_repo_id = $TEST_REPO_ID;" 2>/dev/null || true)"
  for did in $DEPLOY_IDS; do
    docker exec -i reapd-redis redis-cli DEL "logs:build:$did" >/dev/null 2>&1 || true
  done
  docker exec -i reapd-postgres psql -U reapd -d reapd -q -c \
    "DELETE FROM repositories WHERE github_repo_id = $TEST_REPO_ID;" \
    >/dev/null 2>&1 || true
  docker exec -i reapd-postgres psql -U reapd -d reapd -q -c \
    "DELETE FROM webhook_deliveries WHERE delivery_id IN ('$DELIVERY_INSTALL', '$DELIVERY_PR');" \
    >/dev/null 2>&1 || true
  docker exec -i reapd-redis redis-cli --scan --pattern "bull:${BUILD_QUEUE}:*" \
    | xargs -r docker exec -i reapd-redis redis-cli DEL >/dev/null 2>&1 || true
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

# ── 1. Ensure pinned, checksum-verified Nixpacks binary is available ──────────
ensure_nixpacks() {
  if [[ -n "${REAPD_NIXPACKS_BIN:-}" && -x "${REAPD_NIXPACKS_BIN}" ]]; then
    echo "ℹ️  Using configured REAPD_NIXPACKS_BIN=$REAPD_NIXPACKS_BIN"
    return 0
  fi
  if command -v nixpacks >/dev/null 2>&1; then
    REAPD_NIXPACKS_BIN="$(command -v nixpacks)"
    export REAPD_NIXPACKS_BIN
    echo "ℹ️  Using system nixpacks: $REAPD_NIXPACKS_BIN ($("$REAPD_NIXPACKS_BIN" --version))"
    return 0
  fi

  local os arch target sha
  os="$(uname -s)"
  arch="$(uname -m)"
  case "${os}:${arch}" in
    Linux:x86_64)
      target="x86_64-unknown-linux-musl"
      sha="0f55de7874507b9cf7502113120bd96f2ab6979f78d10eaf2eb2ade9207b3af6"
      ;;
    Linux:aarch64|Linux:arm64)
      target="aarch64-unknown-linux-musl"
      sha="912bd02dd2bb6f9c3a9ed965fe8a68b4aa318dc7a2546e2eca6f2806a894ba39"
      ;;
    Darwin:arm64|Darwin:aarch64)
      target="aarch64-apple-darwin"
      sha="0c6799690ad0b7328691fe3e457ec93ddc250ab229b7422fe8d8cb6ecc72a70c"
      ;;
    Darwin:x86_64)
      target="x86_64-apple-darwin"
      sha="56bf48d4defe652368eaa39573e8d09fc1dd518ad414d63f8d30d3df05c6e421"
      ;;
    *)
      echo "❌ Unsupported platform for Nixpacks download: ${os}:${arch}" >&2
      exit 1
      ;;
  esac

  mkdir -p "$TMP_DIR/bin"
  local archive="$TMP_DIR/nixpacks.tar.gz"
  local url="https://github.com/railwayapp/nixpacks/releases/download/${NIXPACKS_VERSION}/nixpacks-${NIXPACKS_VERSION}-${target}.tar.gz"
  echo "⬇️  Downloading pinned Nixpacks ${NIXPACKS_VERSION} (${target})..."
  curl -fsSL "$url" -o "$archive"
  if command -v sha256sum >/dev/null 2>&1; then
    echo "${sha}  ${archive}" | sha256sum -c -
  else
    echo "${sha}  ${archive}" | shasum -a 256 -c -
  fi
  tar -xzf "$archive" -C "$TMP_DIR/bin" nixpacks
  chmod +x "$TMP_DIR/bin/nixpacks"
  REAPD_NIXPACKS_BIN="$TMP_DIR/bin/nixpacks"
  export REAPD_NIXPACKS_BIN
  echo "✅ Verified Nixpacks binary: $("$REAPD_NIXPACKS_BIN" --version)"
}

ensure_nixpacks

# ── 2. Create Dockerfile-less Node git repository ─────────────────────────────
mkdir -p "$TMP_REPO"
cat > "$TMP_REPO/package.json" <<'EOF'
{
  "name": "reapd-autobuild-smoke-node",
  "version": "1.0.0",
  "engines": {
    "node": ">=20"
  },
  "scripts": {
    "start": "node server.js"
  }
}
EOF

cat > "$TMP_REPO/server.js" <<'EOF'
const http = require('node:http');
const port = Number(process.env.PORT || 3000);
http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><html><body><h1>reapd-autobuild-live-ok</h1><p>port=${port}</p></body></html>`);
}).listen(port, '0.0.0.0');
EOF

git -C "$TMP_REPO" init --quiet
git -C "$TMP_REPO" config user.email "smoke@reapd.local"
git -C "$TMP_REPO" config user.name "reapd-smoke"
git -C "$TMP_REPO" config commit.gpgsign false
git -C "$TMP_REPO" config uploadpack.allowReachableSHA1InWant true
git -C "$TMP_REPO" add package.json server.js
git -C "$TMP_REPO" commit -q -m "feat: Dockerfile-less Node app"
HEAD_SHA="$(git -C "$TMP_REPO" rev-parse HEAD)"

# ── 3. Verify REAPD_ENABLE_AUTOBUILD=false fails closed ───────────────────────
echo "🔒 Verifying Dockerfile-less repo fails closed when REAPD_ENABLE_AUTOBUILD=false..."
OFF_ERR="$(REAPD_ENABLE_AUTOBUILD=false npm run reapd -- up --repo "$TMP_REPO" --sha "$HEAD_SHA" --pr "$TEST_PR_NUMBER" 2>&1 || true)"
if [[ "$OFF_ERR" != *"REAPD_ENABLE_AUTOBUILD=true"* ]]; then
  echo "❌ FAIL: expected fail-closed error mentioning REAPD_ENABLE_AUTOBUILD=true, got:"
  echo "$OFF_ERR"
  exit 1
fi
echo "✅ Confirmed fail-closed default when REAPD_ENABLE_AUTOBUILD=false"

# ── 4. Start API + Worker (with REAPD_ENABLE_AUTOBUILD=true) ──────────────────
echo "🚀 Starting API (:$API_PORT) and Worker (REAPD_ENABLE_AUTOBUILD=true)..."
REAPD_API_HOST=127.0.0.1 \
  PORT="$API_PORT" \
  GITHUB_WEBHOOK_SECRET="$TEST_WEBHOOK_SECRET" \
  REAPD_BUILD_QUEUE="$BUILD_QUEUE" \
  node --import tsx apps/api/src/index.ts >"$API_LOG" 2>&1 &
API_PID=$!

REAPD_ROLE=worker \
  REAPD_BUILD_QUEUE="$BUILD_QUEUE" \
  REAPD_REPO_URL_OVERRIDE="$TMP_REPO" \
  REAPD_ENABLE_AUTOBUILD=true \
  REAPD_NIXPACKS_BIN="$REAPD_NIXPACKS_BIN" \
  REAPD_WORKER_METRICS_PORT=19801 \
  node --import tsx apps/worker/src/index.ts >"$WORKER_LOG" 2>&1 &
WORKER_PID=$!

for _ in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:$API_PORT/health" >/dev/null 2>&1; then
    break
  fi
  sleep 0.5
done
curl -fsS "http://127.0.0.1:$API_PORT/health" >/dev/null

# ── 5. Deliver signed installation + pull_request webhooks for PR #801 ────────
sign_payload() {
  node -e '
    const crypto = require("node:crypto");
    const secret = process.argv[1];
    const body = process.argv[2];
    process.stdout.write("sha256=" + crypto.createHmac("sha256", secret).update(body).digest("hex"));
  ' "$TEST_WEBHOOK_SECRET" "$1"
}

INSTALL_PAYLOAD="$(cat <<JSON
{
  "action": "created",
  "installation": { "id": 55801 },
  "repositories": [
    { "id": $TEST_REPO_ID, "name": "$TEST_REPO_NAME", "full_name": "$TEST_REPO_OWNER/$TEST_REPO_NAME" }
  ]
}
JSON
)"
INSTALL_SIG="$(sign_payload "$INSTALL_PAYLOAD")"
curl -fsS -X POST "http://127.0.0.1:$API_PORT/webhooks/github" \
  -H "Content-Type: application/json" \
  -H "X-GitHub-Event: installation" \
  -H "X-GitHub-Delivery: $DELIVERY_INSTALL" \
  -H "X-Hub-Signature-256: $INSTALL_SIG" \
  -d "$INSTALL_PAYLOAD" >/dev/null

PAYLOAD="$(cat <<JSON
{
  "action": "opened",
  "number": $TEST_PR_NUMBER,
  "pull_request": {
    "number": $TEST_PR_NUMBER,
    "title": "Zero-Dockerfile Node autobuild smoke",
    "state": "open",
    "user": { "login": "$TEST_REPO_OWNER", "id": 1 },
    "head": {
      "sha": "$HEAD_SHA",
      "ref": "feat/autobuild-smoke",
      "repo": { "id": $TEST_REPO_ID, "full_name": "$TEST_REPO_OWNER/$TEST_REPO_NAME" }
    },
    "base": {
      "sha": "$HEAD_SHA",
      "ref": "main",
      "repo": { "id": $TEST_REPO_ID, "full_name": "$TEST_REPO_OWNER/$TEST_REPO_NAME" }
    },
    "merged": false,
    "draft": false
  },
  "repository": {
    "id": $TEST_REPO_ID,
    "full_name": "$TEST_REPO_OWNER/$TEST_REPO_NAME",
    "name": "$TEST_REPO_NAME",
    "owner": { "login": "$TEST_REPO_OWNER", "id": 1 },
    "private": false,
    "default_branch": "main"
  },
  "installation": { "id": 55801 },
  "sender": { "login": "$TEST_REPO_OWNER", "id": 1 }
}
JSON
)"

SIG="$(sign_payload "$PAYLOAD")"
curl -fsS -X POST "http://127.0.0.1:$API_PORT/webhooks/github" \
  -H "Content-Type: application/json" \
  -H "X-GitHub-Event: pull_request" \
  -H "X-GitHub-Delivery: $DELIVERY_PR" \
  -H "X-Hub-Signature-256: $SIG" \
  -d "$PAYLOAD" >/dev/null

echo "⏳ Waiting for Dockerfile-less Node deployment PR #$TEST_PR_NUMBER to reach LIVE..."
STATUS=""
for _ in $(seq 1 300); do
  STATUS="$(docker exec -i reapd-postgres psql -U reapd -d reapd -tAq -c \
    "SELECT status FROM deployments WHERE subdomain = 'pr-$TEST_PR_NUMBER' ORDER BY generation DESC LIMIT 1;")"
  if [[ "$STATUS" == "LIVE" || "$STATUS" == "FAILED" || "$STATUS" == "SUPERSEDED" ]]; then
    break
  fi
  sleep 1
done

if [[ "$STATUS" != "LIVE" ]]; then
  echo "❌ FAIL: expected Dockerfile-less Node deployment to reach LIVE, got '$STATUS'"
  echo "=== Worker log ==="
  cat "$WORKER_LOG"
  echo "=== API log ==="
  cat "$API_LOG"
  exit 1
fi

# ── 6. Assert HTTPS body, image Config.Env PORT, and container Env PORT ───────
BODY="$(curl -fsSL "https://pr-$TEST_PR_NUMBER.preview.localhost/")"
echo "   HTTPS response: $BODY"
if [[ "$BODY" != *"reapd-autobuild-live-ok"* ]] || [[ "$BODY" != *"port=3000"* ]]; then
  echo "❌ FAIL: unexpected HTTPS response body: $BODY"
  exit 1
fi

IMAGE_TAG="reapd-pr-$TEST_PR_NUMBER:g1-${HEAD_SHA:0:7}"
IMAGE_ENV="$(docker inspect "$IMAGE_TAG" --format '{{json .Config.Env}}')"
CONTAINER_ENV="$(docker inspect "reapd-pr-$TEST_PR_NUMBER" --format '{{json .Config.Env}}')"
if [[ "$IMAGE_ENV" != *'"PORT=3000"'* ]]; then
  echo "❌ FAIL: expected built image Config.Env to contain PORT=3000, got: $IMAGE_ENV"
  exit 1
fi
if [[ "$CONTAINER_ENV" != *'"PORT=3000"'* ]]; then
  echo "❌ FAIL: expected running container Env to contain PORT=3000, got: $CONTAINER_ENV"
  exit 1
fi

echo "✅ PASS: Zero-Dockerfile Node app built with Nixpacks and reached LIVE (https://pr-$TEST_PR_NUMBER.preview.localhost/)"
