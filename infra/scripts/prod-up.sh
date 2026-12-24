#!/usr/bin/env bash
# infra/scripts/prod-up.sh
# Enforced production startup wrapper for `infra/docker-compose.prod.yml`.
#
# Docker Compose cannot apply or persist host `iptables` rules on its own.
# This script validates required TLS/key files, boots core infrastructure
# (`socket-proxy`, `traefik`, `postgres`, `redis`), reconciles the Postgres role password
# and verifies full schema completeness, applies and verifies `apply-network-isolation.sh`
# (failing closed if the firewall is not active), and ONLY THEN starts `api`, `worker`,
# `reconciler`, and `web`.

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

read_env_file_var() {
  local var_name="$1"
  awk -v key="$var_name" '
    $0 ~ "^[[:space:]]*" key "[[:space:]]*=" {
      sub(/^[^=]*=/, "")
      gsub(/^[[:space:]"'\'']+|[[:space:]"'\'']+$/, "")
      val = $0
    }
    END { print val }
  ' "$ENV_FILE"
}

# Match Docker Compose variable precedence (exported shell environment overrides ENV_FILE)
# and worker credential precedence (`apps/worker/src/github/auth.ts` prefers inline
# GITHUB_PRIVATE_KEY over GITHUB_PRIVATE_KEY_PATH).
if [[ -n "${GITHUB_PRIVATE_KEY+x}" ]]; then
  EFFECTIVE_INLINE_KEY="$GITHUB_PRIVATE_KEY"
else
  EFFECTIVE_INLINE_KEY="$(read_env_file_var GITHUB_PRIVATE_KEY)"
fi

if [[ -n "${GITHUB_PRIVATE_KEY_PATH+x}" ]]; then
  EFFECTIVE_KEY_PATH="$GITHUB_PRIVATE_KEY_PATH"
else
  EFFECTIVE_KEY_PATH="$(read_env_file_var GITHUB_PRIVATE_KEY_PATH)"
fi

if [[ -n "$EFFECTIVE_INLINE_KEY" ]]; then
  # Inline key is authoritative in auth.ts; neutralize any stale file path from ENV_FILE so
  # Compose mounts `/dev/null` instead of failing or creating a directory at an unused path.
  export GITHUB_PRIVATE_KEY_PATH=""
elif [[ -n "$EFFECTIVE_KEY_PATH" ]]; then
  if [[ "$EFFECTIVE_KEY_PATH" != /* ]]; then
    echo "❌ [prod-up] GITHUB_PRIVATE_KEY_PATH ('$EFFECTIVE_KEY_PATH') must be an absolute path in production." >&2
    exit 1
  fi
  if [[ ! -f "$EFFECTIVE_KEY_PATH" ]]; then
    echo "❌ [prod-up] GITHUB_PRIVATE_KEY_PATH ('$EFFECTIVE_KEY_PATH') does not exist or is not a regular file." >&2
    exit 1
  fi
fi

echo "🚀 [prod-up] Starting core infrastructure (socket-proxy, traefik, postgres, redis)..."
docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" up -d --wait socket-proxy traefik postgres redis

# Reconcile Postgres role password on kept volumes before starting apps
bash "$ROOT/infra/scripts/sync-postgres-password.sh"

# Verify complete initial schema (all 6 tables + 2 enum types = 8 objects).
# `0001_initial_schema.sql` runs inside BEGIN...COMMIT, so a fresh or rolled-back DB has 0 objects
# and an initialized DB has 8. Any partial count (1..7) fails closed rather than starting on broken state.
SCHEMA_COUNT="$(
  docker exec reapd-postgres psql -U reapd -d reapd -tAqc "
    SELECT
      (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'r'
          AND c.relname IN ('repositories','pull_requests','deployments','deployment_events','test_runs','webhook_deliveries'))
      +
      (SELECT count(*) FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
        WHERE n.nspname = 'public'
          AND t.typname IN ('deployment_status','test_run_status'));
  "
)"

if [[ "$SCHEMA_COUNT" == "0" ]]; then
  echo "🗄️  [prod-up] Initializing PostgreSQL schema (0001_initial_schema.sql)..."
  docker exec -i reapd-postgres psql -v ON_ERROR_STOP=1 -U reapd -d reapd < "$ROOT/packages/db/src/migrations/0001_initial_schema.sql"
elif [[ "$SCHEMA_COUNT" != "8" ]]; then
  echo "❌ [prod-up] Incomplete PostgreSQL schema detected ($SCHEMA_COUNT/8 expected objects present); refusing to start on partial state." >&2
  exit 1
fi

echo "🔒 [prod-up] Applying and verifying host network isolation..."
bash "$ROOT/infra/scripts/apply-network-isolation.sh" --apply
bash "$ROOT/infra/scripts/apply-network-isolation.sh" --check

echo "🚀 [prod-up] Starting control-plane and execution-plane services..."
docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" up -d "$@"

echo "✅ [prod-up] Production stack is up with verified host firewall isolation."
