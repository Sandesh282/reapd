#!/usr/bin/env bash
# infra/scripts/prod-up.sh
# Enforced production startup wrapper for `infra/docker-compose.prod.yml`.
#
# Docker Compose cannot apply or persist host `iptables` rules on its own.
# This script validates required TLS/key files, boots core infrastructure
# (`socket-proxy`, `traefik`, `postgres`, `redis`), ensures the DB schema is present,
# applies and verifies `infra/scripts/apply-network-isolation.sh` (failing closed if the
# firewall is not active), and ONLY THEN starts `api`, `worker`, `reconciler`, and `web`.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
COMPOSE_FILE="$ROOT/infra/docker-compose.prod.yml"
ENV_FILE="${REAPD_ENV_FILE:-$ROOT/.env}"
CERT_DIR="$ROOT/infra/traefik/certs"

if [[ ! -f "$ENV_FILE" ]]; then
  echo "❌ [prod-up] Env file '$ENV_FILE' not found. Create it (e.g. via npm run env:init) first." >&2
  exit 1
fi

for cert_file in preview.localhost.pem preview.localhost-key.pem rootCA.pem; do
  if [[ ! -f "$CERT_DIR/$cert_file" ]]; then
    echo "❌ [prod-up] Missing TLS certificate file '$CERT_DIR/$cert_file'." >&2
    echo "   Run 'npm run certs:gen' (or provision production TLS certs + rootCA.pem) before starting." >&2
    exit 1
  fi
done

# Validate GITHUB_PRIVATE_KEY_PATH when configured so Docker never auto-creates a directory
# or misresolves a path relative to infra/.
KEY_PATH_RAW="$(
  awk -F= '/^[[:space:]]*GITHUB_PRIVATE_KEY_PATH[[:space:]]*=/ {
    sub(/^[^=]*=/, "")
    gsub(/^[[:space:]"'\'']+|[[:space:]"'\'']+$/, "")
    val = $0
  } END { print val }' "$ENV_FILE"
)"
if [[ -n "$KEY_PATH_RAW" ]]; then
  if [[ "$KEY_PATH_RAW" != /* ]]; then
    echo "❌ [prod-up] GITHUB_PRIVATE_KEY_PATH ('$KEY_PATH_RAW') must be an absolute path in production." >&2
    exit 1
  fi
  if [[ ! -f "$KEY_PATH_RAW" ]]; then
    echo "❌ [prod-up] GITHUB_PRIVATE_KEY_PATH ('$KEY_PATH_RAW') does not exist or is not a regular file." >&2
    exit 1
  fi
fi

echo "🚀 [prod-up] Starting core infrastructure (socket-proxy, traefik, postgres, redis)..."
docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" up -d --wait socket-proxy traefik postgres redis

# Ensure initial schema exists even if postgres_data was created prior to initdb mount
if [[ "$(docker exec reapd-postgres psql -U reapd -d reapd -tAc "SELECT to_regclass('public.deployments');" 2>/dev/null || true)" != "deployments" ]]; then
  echo "🗄️  [prod-up] Initializing PostgreSQL schema (0001_initial_schema.sql)..."
  docker exec -i reapd-postgres psql -v ON_ERROR_STOP=1 -U reapd -d reapd < "$ROOT/packages/db/src/migrations/0001_initial_schema.sql"
fi

echo "🔒 [prod-up] Applying and verifying host network isolation..."
bash "$ROOT/infra/scripts/apply-network-isolation.sh" --apply
bash "$ROOT/infra/scripts/apply-network-isolation.sh" --check

echo "🚀 [prod-up] Starting control-plane and execution-plane services..."
docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" up -d "$@"

echo "✅ [prod-up] Production stack is up with verified host firewall isolation."
