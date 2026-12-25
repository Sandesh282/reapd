#!/usr/bin/env bash
# Phase 3 verification gate:
# 1. Creates a temporary Git fixture repo with a Dockerfile + server.js
# 2. Boots the Fastify API server on an isolated test port
# 3. Verifies HMAC rejection (401) on a tampered signature
# 4. Sends a signed `installation` webhook to register the repository
# 5. Sends a signed `pull_request` webhook (PR #301) and asserts { received: true, duplicate: false }
# 6. Replays the exact same X-GitHub-Delivery UUID and asserts { duplicate: true } (idempotency gate)
# 7. Boots the BullMQ worker and waits for the deployment to reach LIVE in PostgreSQL
# 8. Verifies https://pr-301.preview.localhost/ serves the expected payload and audit events are recorded
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TMP_REPO="$(mktemp -d /tmp/reapd-phase3-repo-XXXXXX)"
API_LOG="$(mktemp /tmp/reapd-phase3-api-XXXXXX.log)"
WORKER_LOG="$(mktemp /tmp/reapd-phase3-worker-XXXXXX.log)"
API_PORT=3031
TEST_SECRET="phase3-smoke-webhook-secret"
TEST_QUEUE="build-smoke-$$"
TEST_REPO_ID=999301
TEST_PR_NUMBER=301
DELIVERY_INSTALL="$(node -e 'console.log(crypto.randomUUID())')"
DELIVERY_PR="$(node -e 'console.log(crypto.randomUUID())')"
DELIVERY_PR_MANIFEST="$(node -e 'console.log(crypto.randomUUID())')"
API_PID=""
WORKER_PID=""

cleanup() {
  if [[ -n "$API_PID" ]] && kill -0 "$API_PID" 2>/dev/null; then
    kill "$API_PID" 2>/dev/null || true
    wait "$API_PID" 2>/dev/null || true
  fi
  if [[ -n "$WORKER_PID" ]] && kill -0 "$WORKER_PID" 2>/dev/null; then
    kill "$WORKER_PID" 2>/dev/null || true
    wait "$WORKER_PID" 2>/dev/null || true
  fi
  rm -rf "$TMP_REPO" "$API_LOG" "$WORKER_LOG"
  (cd "$ROOT" && npm run reapd -- down --pr "$TEST_PR_NUMBER" >/dev/null 2>&1) || true
  DEPLOY_IDS="$(docker exec -i reapd-postgres psql -U reapd -d reapd -tAq -c \
    "SELECT d.id FROM deployments d JOIN pull_requests pr ON pr.id = d.pull_request_id JOIN repositories r ON r.id = pr.repo_id WHERE r.github_repo_id = $TEST_REPO_ID;" 2>/dev/null || true)"
  for did in $DEPLOY_IDS; do
    docker exec -i reapd-redis redis-cli del "logs:build:$did" >/dev/null 2>&1 || true
  done
  docker exec -i reapd-redis sh -c "redis-cli --scan --pattern 'bull:$TEST_QUEUE*' | xargs -r redis-cli del" >/dev/null 2>&1 || true
  docker exec -i reapd-postgres psql -U reapd -d reapd -q <<SQL >/dev/null 2>&1 || true
DELETE FROM webhook_deliveries WHERE delivery_id IN ('$DELIVERY_INSTALL', '$DELIVERY_PR', '$DELIVERY_PR_MANIFEST');
DELETE FROM repositories WHERE github_repo_id = $TEST_REPO_ID;
SQL
}
trap cleanup EXIT

# ── 1. Create fixture Git repo ───────────────────────────────────────────────
cat > "$TMP_REPO/server.js" <<'EOF'
const http = require('node:http');
const port = Number(process.env.PORT || 3000);
http.createServer((req, res) => {
  if (req.url === '/health') { res.writeHead(200); return res.end('ok'); }
  res.writeHead(200, { 'content-type': 'text/plain' });
  res.end('reapd-phase3-live');
}).listen(port, '0.0.0.0');
EOF

cp "$ROOT/sample-app/Dockerfile" "$TMP_REPO/"

git -C "$TMP_REPO" init --quiet
git -C "$TMP_REPO" config user.email "smoke@reapd.local"
git -C "$TMP_REPO" config user.name "reapd-smoke"
git -C "$TMP_REPO" config commit.gpgsign false
git -C "$TMP_REPO" config uploadpack.allowReachableSHA1InWant true
git -C "$TMP_REPO" add Dockerfile server.js
git -C "$TMP_REPO" commit -q -m "phase3 smoke fixture"
TARGET_SHA="$(git -C "$TMP_REPO" rev-parse HEAD)"

cd "$ROOT"
MKCERT_CAROOT="$(mkcert -CAROOT)"
export NODE_EXTRA_CA_CERTS="$MKCERT_CAROOT/rootCA.pem"

# ── 2. Start API server ──────────────────────────────────────────────────────
echo "🚀 Starting API server on :$API_PORT..."
PORT="$API_PORT" GITHUB_WEBHOOK_SECRET="$TEST_SECRET" REAPD_BUILD_QUEUE="$TEST_QUEUE" \
  node --import tsx "$ROOT/apps/api/src/index.ts" >"$API_LOG" 2>&1 &
API_PID=$!

for _ in {1..30}; do
  if curl -fsS "http://127.0.0.1:$API_PORT/health" >/dev/null 2>&1; then
    break
  fi
  sleep 0.3
done

if ! curl -fsS "http://127.0.0.1:$API_PORT/health" >/dev/null 2>&1; then
  echo "❌ FAIL: API server did not become healthy"
  cat "$API_LOG"
  exit 1
fi

sign_payload() {
  local payload="$1"
  printf '%s' "$payload" | openssl dgst -sha256 -hmac "$TEST_SECRET" | awk '{print "sha256="$NF}'
}

# ── 3. Verify invalid HMAC is rejected with 401 ──────────────────────────────
echo "🔒 Verifying tampered HMAC is rejected with 401..."
HTTP_CODE="$(curl -s -o /dev/null -w '%{http_code}' \
  -X POST "http://127.0.0.1:$API_PORT/webhooks/github" \
  -H "Content-Type: application/json" \
  -H "X-GitHub-Event: ping" \
  -H "X-GitHub-Delivery: $DELIVERY_INSTALL" \
  -H "X-Hub-Signature-256: sha256=0000000000000000000000000000000000000000000000000000000000000000" \
  -d '{"zen":"keep it logically awesome"}')"

if [[ "$HTTP_CODE" != "401" ]]; then
  echo "❌ FAIL: expected HTTP 401 on invalid HMAC, got $HTTP_CODE"
  exit 1
fi

# ── 4. Send signed installation webhook ──────────────────────────────────────
echo "📦 Registering test repository via signed installation webhook..."
INSTALL_PAYLOAD="$(cat <<JSON
{
  "action": "created",
  "installation": { "id": 55501 },
  "repositories": [
    { "id": $TEST_REPO_ID, "name": "reapd", "full_name": "Sandesh282/reapd" }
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

# ── 5. Send signed pull_request webhook ──────────────────────────────────────
echo "📨 Sending signed pull_request webhook (delivery $DELIVERY_PR)..."
PR_PAYLOAD="$(cat <<JSON
{
  "action": "opened",
  "number": $TEST_PR_NUMBER,
  "pull_request": {
    "number": $TEST_PR_NUMBER,
    "title": "Phase 3 smoke PR",
    "state": "open",
    "user": { "login": "Sandesh282", "id": 1 },
    "head": { "sha": "$TARGET_SHA", "ref": "phase/3-smoke", "repo": { "id": $TEST_REPO_ID, "full_name": "Sandesh282/reapd" } },
    "base": { "sha": "$TARGET_SHA", "ref": "main", "repo": { "id": $TEST_REPO_ID, "full_name": "Sandesh282/reapd" } },
    "merged": false,
    "draft": false
  },
  "repository": {
    "id": $TEST_REPO_ID,
    "name": "reapd",
    "full_name": "Sandesh282/reapd",
    "owner": { "login": "Sandesh282", "id": 1 },
    "private": false,
    "default_branch": "main"
  },
  "installation": { "id": 55501 },
  "sender": { "login": "Sandesh282", "id": 1 }
}
JSON
)"
PR_SIG="$(sign_payload "$PR_PAYLOAD")"

RESP1="$(curl -fsS -X POST "http://127.0.0.1:$API_PORT/webhooks/github" \
  -H "Content-Type: application/json" \
  -H "X-GitHub-Event: pull_request" \
  -H "X-GitHub-Delivery: $DELIVERY_PR" \
  -H "X-Hub-Signature-256: $PR_SIG" \
  -d "$PR_PAYLOAD")"
echo "   First delivery response: $RESP1"
if [[ "$RESP1" != *'"duplicate":false'* ]]; then
  echo "❌ FAIL: expected duplicate:false on first delivery, got $RESP1"
  exit 1
fi

# ── 6. Replay identical delivery ID (idempotency gate) ───────────────────────
echo "🔁 Replaying identical X-GitHub-Delivery UUID..."
RESP2="$(curl -fsS -X POST "http://127.0.0.1:$API_PORT/webhooks/github" \
  -H "Content-Type: application/json" \
  -H "X-GitHub-Event: pull_request" \
  -H "X-GitHub-Delivery: $DELIVERY_PR" \
  -H "X-Hub-Signature-256: $PR_SIG" \
  -d "$PR_PAYLOAD")"
echo "   Replay response: $RESP2"
if [[ "$RESP2" != *'"duplicate":true'* ]]; then
  echo "❌ FAIL: expected duplicate:true on replay, got $RESP2"
  exit 1
fi

DEPLOY_COUNT="$(docker exec -i reapd-postgres psql -U reapd -d reapd -tAq -c \
  "SELECT COUNT(*) FROM deployments WHERE subdomain = 'pr-$TEST_PR_NUMBER';")"
if [[ "$DEPLOY_COUNT" != "1" ]]; then
  echo "❌ FAIL: expected exactly 1 deployment row after duplicate replay, got $DEPLOY_COUNT"
  exit 1
fi

# ── 7. Start BullMQ worker and wait for LIVE ─────────────────────────────────
echo "👷 Starting BullMQ worker to process the queued build..."
REAPD_REPO_URL_OVERRIDE="$TMP_REPO" REAPD_BUILD_QUEUE="$TEST_QUEUE" REAPD_MAX_MEMORY_MB=768 \
  node --import tsx "$ROOT/apps/worker/src/index.ts" >"$WORKER_LOG" 2>&1 &
WORKER_PID=$!

STATUS=""
for _ in {1..120}; do
  STATUS="$(docker exec -i reapd-postgres psql -U reapd -d reapd -tAq -c \
    "SELECT status FROM deployments WHERE subdomain = 'pr-$TEST_PR_NUMBER' LIMIT 1;")"
  if [[ "$STATUS" == "LIVE" || "$STATUS" == "FAILED" || "$STATUS" == "SUPERSEDED" ]]; then
    break
  fi
  sleep 1
done

if [[ "$STATUS" != "LIVE" ]]; then
  echo "❌ FAIL: expected deployment to reach LIVE, got '$STATUS'"
  echo "--- API LOG ---"
  cat "$API_LOG"
  echo "--- WORKER LOG ---"
  cat "$WORKER_LOG"
  exit 1
fi

# ── 8. Verify live route + audit trail ───────────────────────────────────────
echo "🔎 Verifying https://pr-$TEST_PR_NUMBER.preview.localhost/ returns 'reapd-phase3-live'"
BODY="$(curl -fsSL "https://pr-$TEST_PR_NUMBER.preview.localhost/")"
if [[ "$BODY" != "reapd-phase3-live" ]]; then
  echo "❌ FAIL: expected 'reapd-phase3-live', got '$BODY'"
  exit 1
fi

EVENTS="$(docker exec -i reapd-postgres psql -U reapd -d reapd -tAq -c \
  "SELECT string_agg(de.to_status::text, '->' ORDER BY de.created_at) FROM deployment_events de JOIN deployments d ON d.id = de.deployment_id WHERE d.subdomain = 'pr-$TEST_PR_NUMBER';")"
echo "📜 Recorded audit trail: $EVENTS"
if [[ "$EVENTS" != "QUEUED->BUILDING->STARTING->TESTING->LIVE" ]]; then
  echo "❌ FAIL: unexpected audit trail: $EVENTS"
  exit 1
fi

DEPLOY_ID="$(docker exec -i reapd-postgres psql -U reapd -d reapd -tAq -c \
  "SELECT id FROM deployments WHERE subdomain = 'pr-$TEST_PR_NUMBER' LIMIT 1;")"
STREAM_KEY="logs:build:$DEPLOY_ID"

# Poll up to 10s for `finally` block's `sink.end('LIVE')` marker to land after the DB commit
LAST_ENTRY=""
for _ in {1..20}; do
  LAST_ENTRY="$(docker exec -i reapd-redis redis-cli XREVRANGE "$STREAM_KEY" + - COUNT 1)"
  if [[ "$LAST_ENTRY" == *"end:LIVE"* ]]; then
    break
  fi
  sleep 0.5
done

FIRST_ENTRY="$(docker exec -i reapd-redis redis-cli XRANGE "$STREAM_KEY" - + COUNT 1)"
STREAM_LEN="$(docker exec -i reapd-redis redis-cli XLEN "$STREAM_KEY")"
STREAM_TTL="$(docker exec -i reapd-redis redis-cli TTL "$STREAM_KEY")"
STREAM_MEM="$(docker exec -i reapd-redis redis-cli MEMORY USAGE "$STREAM_KEY")"
if [[ "$STREAM_LEN" -lt 4 ]] || [[ "$STREAM_TTL" -le 21600 ]] || [[ "$FIRST_ENTRY" != *"-> BUILDING"* ]] || [[ "$LAST_ENTRY" != *"end:LIVE"* ]]; then
  echo "❌ FAIL: expected Redis build stream $STREAM_KEY to preserve first '-> BUILDING' line ($FIRST_ENTRY), have ttl > 21600 ($STREAM_TTL), and end with 'end:LIVE' ($LAST_ENTRY)"
  exit 1
fi
if grep -q '\[log-sink\]' "$WORKER_LOG"; then
  echo "❌ FAIL: unexpected [log-sink] warning in worker log during healthy build"
  cat "$WORKER_LOG"
  exit 1
fi
echo "📡 Redis stream $STREAM_KEY verified (len=$STREAM_LEN, mem=${STREAM_MEM}B, ttl=${STREAM_TTL}s, first='-> BUILDING', tail='end:LIVE')"

# ── 9. Verify per-repo reapd.json manifest (non-root Dockerfile, port 8181, /readyz, clamping, smoke.path)
echo "📋 Committing reapd.json manifest fixture (docker/Dockerfile.app, context=services/web, port=8181, /readyz, memoryMb=4096 clamped to 768)..."
git -C "$TMP_REPO" rm -q Dockerfile server.js
mkdir -p "$TMP_REPO/docker" "$TMP_REPO/services/web"

cat > "$TMP_REPO/docker/Dockerfile.app" <<'EOF'
FROM node:22-alpine
WORKDIR /app
COPY server.js ./
EXPOSE 8181
CMD ["node", "server.js"]
EOF

cat > "$TMP_REPO/services/web/server.js" <<'EOF'
const http = require('node:http');
http.createServer((req, res) => {
  if (req.url === '/readyz') {
    res.writeHead(200, { 'content-type': 'text/plain' });
    return res.end('ready');
  }
  if (req.url === '/app') {
    res.writeHead(200, { 'content-type': 'text/html' });
    return res.end('<!doctype html><html><body><h1>reapd-phase3-manifest-8181</h1></body></html>');
  }
  if (req.url === '/') {
    // Deliberately emits a console.error on '/' so if smoke.path ('/app') were ignored, Playwright smoke would FAIL
    res.writeHead(200, { 'content-type': 'text/html' });
    return res.end('<!doctype html><html><body><h1>wrong-root</h1><script>console.error("root-probed-instead-of-smoke-path");</script></body></html>');
  }
  res.writeHead(404, { 'content-type': 'text/plain' });
  res.end('not found');
}).listen(8181, '0.0.0.0');
EOF

cat > "$TMP_REPO/reapd.json" <<'EOF'
{
  "dockerfile": "docker/Dockerfile.app",
  "context": "services/web",
  "port": 8181,
  "healthPath": "/readyz",
  "healthTimeoutSec": 45,
  "buildTimeoutSec": 180,
  "resources": {
    "memoryMb": 4096,
    "cpus": 0.75,
    "pids": 128
  },
  "smoke": {
    "path": "/app"
  }
}
EOF

git -C "$TMP_REPO" add -A
git -C "$TMP_REPO" commit -q -m "phase3 reapd.json manifest fixture"
MANIFEST_SHA="$(git -C "$TMP_REPO" rev-parse HEAD)"

MANIFEST_PAYLOAD="$(cat <<JSON
{
  "action": "synchronize",
  "number": $TEST_PR_NUMBER,
  "pull_request": {
    "number": $TEST_PR_NUMBER,
    "title": "Phase 3 smoke PR",
    "state": "open",
    "user": { "login": "Sandesh282", "id": 1 },
    "head": { "sha": "$MANIFEST_SHA", "ref": "phase/3-smoke", "repo": { "id": $TEST_REPO_ID, "full_name": "Sandesh282/reapd" } },
    "base": { "sha": "$TARGET_SHA", "ref": "main", "repo": { "id": $TEST_REPO_ID, "full_name": "Sandesh282/reapd" } },
    "merged": false,
    "draft": false
  },
  "repository": {
    "id": $TEST_REPO_ID,
    "name": "reapd",
    "full_name": "Sandesh282/reapd",
    "owner": { "login": "Sandesh282", "id": 1 },
    "private": false,
    "default_branch": "main"
  },
  "installation": { "id": 55501 },
  "sender": { "login": "Sandesh282", "id": 1 }
}
JSON
)"
MANIFEST_SIG="$(sign_payload "$MANIFEST_PAYLOAD")"

curl -fsS -X POST "http://127.0.0.1:$API_PORT/webhooks/github" \
  -H "Content-Type: application/json" \
  -H "X-GitHub-Event: pull_request" \
  -H "X-GitHub-Delivery: $DELIVERY_PR_MANIFEST" \
  -H "X-Hub-Signature-256: $MANIFEST_SIG" \
  -d "$MANIFEST_PAYLOAD" >/dev/null

GEN2_STATUS=""
for _ in {1..120}; do
  GEN2_STATUS="$(docker exec -i reapd-postgres psql -U reapd -d reapd -tAq -c \
    "SELECT status FROM deployments WHERE subdomain = 'pr-$TEST_PR_NUMBER' AND generation = 2 LIMIT 1;")"
  if [[ "$GEN2_STATUS" == "LIVE" || "$GEN2_STATUS" == "FAILED" || "$GEN2_STATUS" == "SUPERSEDED" ]]; then
    break
  fi
  sleep 1
done

if [[ "$GEN2_STATUS" != "LIVE" ]]; then
  echo "❌ FAIL: expected Generation 2 (reapd.json manifest) deployment to reach LIVE, got '$GEN2_STATUS'"
  cat "$WORKER_LOG"
  exit 1
fi

MANIFEST_BODY="$(curl -fsSL "https://pr-$TEST_PR_NUMBER.preview.localhost/app")"
if [[ "$MANIFEST_BODY" != *"reapd-phase3-manifest-8181"* ]]; then
  echo "❌ FAIL: expected '/app' on port 8181 to serve 'reapd-phase3-manifest-8181', got '$MANIFEST_BODY'"
  exit 1
fi

INSPECT_LIMITS="$(docker inspect "reapd-pr-$TEST_PR_NUMBER" --format '{{.HostConfig.Memory}}:{{.HostConfig.MemorySwap}}:{{.HostConfig.NanoCpus}}:{{.HostConfig.PidsLimit}}')"
EXPECTED_BYTES=$((768 * 1024 * 1024))
if [[ "$INSPECT_LIMITS" != "$EXPECTED_BYTES:$EXPECTED_BYTES:750000000:128" ]]; then
  echo "❌ FAIL: expected clamped container limits '$EXPECTED_BYTES:$EXPECTED_BYTES:750000000:128', got '$INSPECT_LIMITS'"
  exit 1
fi

GEN2_ID="$(docker exec -i reapd-postgres psql -U reapd -d reapd -tAq -c \
  "SELECT id FROM deployments WHERE subdomain = 'pr-$TEST_PR_NUMBER' AND generation = 2 LIMIT 1;")"
GEN2_SMOKE_STATUS="$(docker exec -i reapd-postgres psql -U reapd -d reapd -tAqc \
  "SELECT t.status FROM test_runs t JOIN deployments d ON d.id = t.deployment_id WHERE d.subdomain = 'pr-$TEST_PR_NUMBER' AND d.generation = 2;")"
if [[ "$GEN2_SMOKE_STATUS" != "PASSED" ]]; then
  echo "❌ FAIL: expected Generation 2 smoke.path ('/app') check to record PASSED, got '$GEN2_SMOKE_STATUS'"
  cat "$WORKER_LOG"
  exit 1
fi
GEN2_API_DETAIL="$(curl -fsSL "http://127.0.0.1:$API_PORT/api/deployments/$GEN2_ID")"
node -e '
  const assert = require("node:assert/strict");
  const { deployment } = JSON.parse(process.argv[1]);
  assert.equal(deployment.previewUrl, "https://pr-301.preview.localhost/app");
  assert.equal(deployment.testRun?.testedPath, "/app");
' "$GEN2_API_DETAIL"
for _ in {1..20}; do
  GEN2_LAST="$(docker exec -i reapd-redis redis-cli XREVRANGE "logs:build:$GEN2_ID" + - COUNT 1)"
  if [[ "$GEN2_LAST" == *"end:LIVE"* ]]; then
    break
  fi
  sleep 0.5
done
GEN2_STREAM="$(docker exec -i reapd-redis redis-cli XRANGE "logs:build:$GEN2_ID" - +)"
if [[ "$GEN2_STREAM" != *"Loaded reapd.json"* ]] || [[ "$GEN2_STREAM" != *"Clamped reapd.json resources.memoryMb (4096 -> 768)"* ]]; then
  echo "❌ FAIL: expected Generation 2 build stream to log reapd.json load and memory clamping notice"
  echo "$GEN2_STREAM"
  exit 1
fi
echo "✅ Verified reapd.json manifest E2E (docker/Dockerfile.app + context=services/web + port 8181 + /readyz + smoke.path=/app + 768MB clamp)"

echo "✅ PASS: Phase 3 verification gate complete (HMAC -> idempotency -> BullMQ -> BuildKit -> Traefik LIVE -> audit trail -> reapd.json manifest)"
