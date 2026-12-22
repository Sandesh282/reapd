#!/usr/bin/env bash
# infra/scripts/prod-up.sh
# Enforced production startup wrapper for `infra/docker-compose.prod.yml`.
#
# Docker Compose cannot apply or persist host `iptables` rules on its own.
# This script boots core infrastructure (`socket-proxy`, `traefik`, `postgres`, `redis`),
# applies and verifies `infra/scripts/apply-network-isolation.sh` (failing closed if the
# firewall is not active), and ONLY THEN starts `api`, `worker`, `reconciler`, and `web`
# so the platform never accepts builds while preview containers are unisolated.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
COMPOSE_FILE="$ROOT/infra/docker-compose.prod.yml"
ENV_FILE="${REAPD_ENV_FILE:-$ROOT/.env}"

if [[ ! -f "$ENV_FILE" ]]; then
  echo "❌ [prod-up] Env file '$ENV_FILE' not found. Create it (e.g. via npm run env:init) first." >&2
  exit 1
fi

echo "🚀 [prod-up] Starting core infrastructure (socket-proxy, traefik, postgres, redis)..."
docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" up -d --wait socket-proxy traefik postgres redis

echo "🔒 [prod-up] Applying and verifying host network isolation..."
bash "$ROOT/infra/scripts/apply-network-isolation.sh" --apply
bash "$ROOT/infra/scripts/apply-network-isolation.sh" --check

echo "🚀 [prod-up] Starting control-plane and execution-plane services..."
docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" up -d "$@"

echo "✅ [prod-up] Production stack is up with verified host firewall isolation."
