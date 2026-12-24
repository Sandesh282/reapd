#!/usr/bin/env bash
# Reconciles the Postgres role password with the container's effective POSTGRES_PASSWORD after `compose up`.
#
# Postgres only applies POSTGRES_PASSWORD when the data volume is first created, so a kept volume
# (stack stopped, then restarted after `npm run env:init` generated new credentials) would otherwise
# reject every app connection. Inside the container, pg_hba trusts loopback and the local socket but
# requires scram-sha-256 for any other address, so we authenticate against the container's own
# non-loopback IP to test whether the password is already correct. If not, ALTER USER is run over
# the trusted socket using psql's `\getenv` + SQL literal quoting (`:'pw'`), reading the effective
# POSTGRES_PASSWORD directly inside the container so custom `--env-file` paths and exported overrides
# work identically and the secret never appears in host `ps` output.
set -euo pipefail

CONTAINER="${REAPD_POSTGRES_CONTAINER:-reapd-postgres}"

# Wait (up to ~60s) for Postgres to accept connections over the local socket.
# Note: when invoked via `npm run infra:up`, `prod-up.sh`, or CI (`docker compose up -d --wait`),
# the container's healthcheck has already waited for the temporary init server to finish.
ready=false
for _ in $(seq 1 30); do
  if docker exec "$CONTAINER" pg_isready -U reapd -d reapd -q 2>/dev/null; then
    ready=true
    break
  fi
  sleep 2
done
$ready || { echo "❌ $CONTAINER did not become ready" >&2; exit 1; }

if ! docker exec "$CONTAINER" sh -c '[ -n "${POSTGRES_PASSWORD:-}" ]'; then
  echo "❌ POSTGRES_PASSWORD is empty inside $CONTAINER" >&2
  exit 1
fi

# Authenticate using the effective POSTGRES_PASSWORD inside the container (`awk '{print $1}'` selects
# the first IP when the container is attached to multiple networks).
if docker exec "$CONTAINER" sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" psql -h "$(hostname -i | awk "{print \$1}")" -U reapd -d reapd -tAq -c "SELECT 1"' >/dev/null 2>&1; then
  echo "✅ Postgres password already matches running container configuration"
  exit 0
fi

printf '%s\n' '\getenv pw POSTGRES_PASSWORD' "ALTER USER reapd PASSWORD :'pw';" \
  | docker exec -i "$CONTAINER" psql -U reapd -d reapd -q -v ON_ERROR_STOP=1 >/dev/null
echo "🔁 Updated Postgres role password to match running container configuration (existing volume)"
