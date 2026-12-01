#!/usr/bin/env bash
# infra/scripts/apply-network-isolation.sh
# Phase 7 network isolation for `reapd-preview-edge` (Issue #17).
#
# Enforces on Linux hosts (where Docker manages `DOCKER-USER` and `br_netfilter`):
#   1. Allows `RELATED,ESTABLISHED` return traffic
#   2. Allows `reapd-traefik` -> preview containers on `reapd-preview-edge`
#   3. Drops preview <-> preview lateral traffic (`-i $BRIDGE_IF -o $BRIDGE_IF`)
#   4. Drops preview -> private networks (`reapd-control-internal`, RFC1918, CGNAT,
#      and cloud metadata `169.254.169.254`)
#   5. Drops `NEW` connections from `reapd-preview-edge` to host-bound services on
#      the Docker bridge gateway IP (`INPUT` chain: `:3001`, `:5432`, `:6379`, `:2375`, `:9090-9092`)
#
# Idempotent: uses dedicated `REAPD-EDGE-FWD` and `REAPD-EDGE-IN` chains so repeated
# runs flush and replace rules cleanly without accumulating duplicates.

set -euo pipefail

NETWORK_NAME="${REAPD_PREVIEW_NETWORK:-reapd-preview-edge}"
TRAEFIK_CONTAINER="${REAPD_TRAEFIK_CONTAINER:-reapd-traefik}"
MODE="${1:---apply}"

if [[ "$(uname -s)" != "Linux" ]]; then
  echo "⚠️  [network-isolation] Skipping iptables rules: host OS is $(uname -s) (Linux DOCKER-USER required)"
  exit 0
fi

if ! command -v iptables >/dev/null 2>&1; then
  echo "❌ [network-isolation] iptables is required on Linux hosts"
  exit 1
fi

SUDO=""
if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  SUDO="sudo"
fi

FWD_CHAIN="REAPD-EDGE-FWD"
IN_CHAIN="REAPD-EDGE-IN"

cleanup_chains() {
  if $SUDO iptables -L DOCKER-USER -n >/dev/null 2>&1; then
    while $SUDO iptables -C DOCKER-USER -j "$FWD_CHAIN" 2>/dev/null; do
      $SUDO iptables -D DOCKER-USER -j "$FWD_CHAIN"
    done
  fi
  while $SUDO iptables -C INPUT -j "$IN_CHAIN" 2>/dev/null; do
    $SUDO iptables -D INPUT -j "$IN_CHAIN"
  done

  if $SUDO iptables -L "$FWD_CHAIN" -n >/dev/null 2>&1; then
    $SUDO iptables -F "$FWD_CHAIN"
    $SUDO iptables -X "$FWD_CHAIN"
  fi
  if $SUDO iptables -L "$IN_CHAIN" -n >/dev/null 2>&1; then
    $SUDO iptables -F "$IN_CHAIN"
    $SUDO iptables -X "$IN_CHAIN"
  fi
}

if [[ "$MODE" == "--remove" ]]; then
  cleanup_chains
  echo "🧹 [network-isolation] Removed $FWD_CHAIN and $IN_CHAIN iptables chains"
  exit 0
fi

NET_ID="$(docker network inspect "$NETWORK_NAME" --format '{{.Id}}' 2>/dev/null || true)"
if [[ -z "$NET_ID" ]]; then
  echo "❌ [network-isolation] Docker network '$NETWORK_NAME' not found. Start the stack first."
  exit 1
fi

CUSTOM_BRIDGE="$(docker network inspect "$NETWORK_NAME" --format '{{index .Options "com.docker.network.bridge.name"}}' 2>/dev/null || true)"
if [[ -n "$CUSTOM_BRIDGE" && "$CUSTOM_BRIDGE" != "<no value>" ]]; then
  BRIDGE_IF="$CUSTOM_BRIDGE"
else
  BRIDGE_IF="br-${NET_ID:0:12}"
fi

TRAEFIK_EDGE_IP="$(docker inspect "$TRAEFIK_CONTAINER" \
  --format "{{with index .NetworkSettings.Networks \"$NETWORK_NAME\"}}{{.IPAddress}}{{end}}" 2>/dev/null || true)"

if [[ -z "$TRAEFIK_EDGE_IP" ]]; then
  echo "❌ [network-isolation] Could not determine IP of '$TRAEFIK_CONTAINER' on '$NETWORK_NAME'"
  exit 1
fi

# Ensure bridge frames traverse iptables FORWARD / DOCKER-USER so same-bridge
# preview <-> preview packets are filtered even when enable_icc=true on the bridge.
$SUDO modprobe br_netfilter 2>/dev/null || true
if [[ -w /proc/sys/net/bridge/bridge-nf-call-iptables ]] || [[ -n "$SUDO" ]]; then
  $SUDO sysctl -q -w net.bridge.bridge-nf-call-iptables=1 >/dev/null 2>&1 || true
fi

cleanup_chains

$SUDO iptables -N "$FWD_CHAIN"
$SUDO iptables -N "$IN_CHAIN"

# ── Forward chain (hooked at top of DOCKER-USER) ─────────────────────────────
# 1. Allow return traffic for established connections (e.g. preview replying to Traefik)
$SUDO iptables -A "$FWD_CHAIN" -i "$BRIDGE_IF" -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN
$SUDO iptables -A "$FWD_CHAIN" -o "$BRIDGE_IF" -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN

# 2. Allow Traefik to initiate connections to preview containers on reapd-preview-edge
$SUDO iptables -A "$FWD_CHAIN" -i "$BRIDGE_IF" -o "$BRIDGE_IF" -s "$TRAEFIK_EDGE_IP" -j RETURN

# 3. Drop preview <-> preview lateral movement on the same bridge
$SUDO iptables -A "$FWD_CHAIN" -i "$BRIDGE_IF" -o "$BRIDGE_IF" -j DROP

# 4. Drop preview -> internal/private networks (control-internal, RFC1918, CGNAT, link-local metadata)
$SUDO iptables -A "$FWD_CHAIN" -i "$BRIDGE_IF" -d 10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,100.64.0.0/10,169.254.0.0/16 -j DROP

$SUDO iptables -A "$FWD_CHAIN" -j RETURN

# ── Host input chain (blocks preview -> host services on bridge gateway IP) ───
$SUDO iptables -A "$IN_CHAIN" -i "$BRIDGE_IF" -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN
$SUDO iptables -A "$IN_CHAIN" -i "$BRIDGE_IF" -m conntrack --ctstate NEW -j DROP
$SUDO iptables -A "$IN_CHAIN" -j RETURN

# Ensure DOCKER-USER exists and jump at position 1
$SUDO iptables -L DOCKER-USER -n >/dev/null 2>&1 || $SUDO iptables -N DOCKER-USER
$SUDO iptables -I DOCKER-USER 1 -j "$FWD_CHAIN"
$SUDO iptables -I INPUT 1 -j "$IN_CHAIN"

echo "🔒 [network-isolation] Applied DOCKER-USER + INPUT isolation on $BRIDGE_IF (Traefik $TRAEFIK_EDGE_IP allowed; preview<->preview and preview->host blocked)"

