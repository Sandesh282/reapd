#!/usr/bin/env bash
# infra/scripts/apply-network-isolation.sh
# Phase 7 network isolation for `reapd-preview-edge` (Issue #17).
#
# Modes:
#   --apply   (default) Idempotently installs/replaces `REAPD-EDGE-FWD` (DOCKER-USER)
#             and `REAPD-EDGE-IN` (INPUT) rules and purges pre-existing preview conntrack flows.
#   --check   Verifies the chains are installed and match the current bridge + Traefik IP.
#             Exits non-zero if firewall isolation is missing or stale (fail-closed gate).
#   --remove  Cleanly removes `REAPD-EDGE-FWD` and `REAPD-EDGE-IN` chains.
#
# Policy enforced on Linux hosts (`DOCKER-USER` + `INPUT` + `br_netfilter`):
#   1. Allows `reapd-traefik` -> preview containers on `reapd-preview-edge`
#   2. Allows `RELATED,ESTABLISHED` replies strictly from preview -> `reapd-traefik`
#   3. Drops ALL other preview <-> preview lateral traffic (`-i $BRIDGE_IF -o $BRIDGE_IF`)
#      BEFORE any generic ESTABLISHED,RELATED return so pre-existing flows are cut off too
#   4. Drops ALL preview -> private/internal networks (`reapd-control-internal`, RFC1918,
#      CGNAT, and cloud metadata `169.254.0.0/16`) BEFORE any generic ESTABLISHED,RELATED return
#   5. Allows `RELATED,ESTABLISHED` return traffic for legitimate public internet egress
#   6. Drops ALL preview -> host traffic on the bridge interface (`INPUT` chain)

set -euo pipefail

NETWORK_NAME="${REAPD_PREVIEW_NETWORK:-reapd-preview-edge}"
TRAEFIK_CONTAINER="${REAPD_TRAEFIK_CONTAINER:-reapd-traefik}"
MODE="${1:---apply}"

case "$MODE" in
  --apply|--check|--remove) ;;
  *)
    echo "Usage: $0 [--apply|--check|--remove]" >&2
    exit 2
    ;;
esac

if [[ "$(uname -s)" != "Linux" ]]; then
  echo "⚠️  [network-isolation] Skipping iptables ($MODE): host OS is $(uname -s) (Linux DOCKER-USER required)"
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

if [[ "$MODE" == "--check" ]]; then
  $SUDO iptables -C DOCKER-USER -j "$FWD_CHAIN" 2>/dev/null \
    || { echo "❌ [network-isolation] $FWD_CHAIN is not hooked into DOCKER-USER"; exit 1; }
  $SUDO iptables -C INPUT -j "$IN_CHAIN" 2>/dev/null \
    || { echo "❌ [network-isolation] $IN_CHAIN is not hooked into INPUT"; exit 1; }
  $SUDO iptables -C "$FWD_CHAIN" -i "$BRIDGE_IF" -o "$BRIDGE_IF" -s "$TRAEFIK_EDGE_IP" -j RETURN 2>/dev/null \
    || { echo "❌ [network-isolation] Missing or stale Traefik allow rule for $TRAEFIK_EDGE_IP on $BRIDGE_IF"; exit 1; }
  $SUDO iptables -C "$FWD_CHAIN" -i "$BRIDGE_IF" -o "$BRIDGE_IF" -j DROP 2>/dev/null \
    || { echo "❌ [network-isolation] Missing lateral DROP rule on $BRIDGE_IF"; exit 1; }
  $SUDO iptables -C "$IN_CHAIN" -i "$BRIDGE_IF" -j DROP 2>/dev/null \
    || { echo "❌ [network-isolation] Missing host INPUT DROP rule on $BRIDGE_IF"; exit 1; }
  echo "✅ [network-isolation] Verified active DOCKER-USER + INPUT isolation on $BRIDGE_IF (Traefik $TRAEFIK_EDGE_IP)"
  exit 0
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
# 1. Allow Traefik to initiate connections to preview containers on reapd-preview-edge
$SUDO iptables -A "$FWD_CHAIN" -i "$BRIDGE_IF" -o "$BRIDGE_IF" -s "$TRAEFIK_EDGE_IP" -j RETURN

# 2. Allow established replies strictly from preview containers back to Traefik
$SUDO iptables -A "$FWD_CHAIN" -i "$BRIDGE_IF" -o "$BRIDGE_IF" -d "$TRAEFIK_EDGE_IP" -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN

# 3. Drop ALL other preview <-> preview lateral movement (placed BEFORE generic
#    ESTABLISHED,RELATED so flows opened prior to policy application are also severed)
$SUDO iptables -A "$FWD_CHAIN" -i "$BRIDGE_IF" -o "$BRIDGE_IF" -j DROP

# 4. Drop ALL preview -> internal/private networks (control-internal, RFC1918, CGNAT,
#    link-local metadata), also BEFORE generic ESTABLISHED,RELATED
$SUDO iptables -A "$FWD_CHAIN" -i "$BRIDGE_IF" -d 10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,100.64.0.0/10,169.254.0.0/16 -j DROP

# 5. Allow return traffic for legitimate public internet egress
$SUDO iptables -A "$FWD_CHAIN" -i "$BRIDGE_IF" -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN
$SUDO iptables -A "$FWD_CHAIN" -o "$BRIDGE_IF" -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN

$SUDO iptables -A "$FWD_CHAIN" -j RETURN

# ── Host input chain (blocks ALL preview -> host traffic on bridge interface) ─
$SUDO iptables -A "$IN_CHAIN" -i "$BRIDGE_IF" -j DROP
$SUDO iptables -A "$IN_CHAIN" -j RETURN

# Ensure DOCKER-USER exists and jump at position 1
$SUDO iptables -L DOCKER-USER -n >/dev/null 2>&1 || $SUDO iptables -N DOCKER-USER
$SUDO iptables -I DOCKER-USER 1 -j "$FWD_CHAIN"
$SUDO iptables -I INPUT 1 -j "$IN_CHAIN"

# Purge any pre-existing conntrack flows originating from preview containers on this subnet
# (best-effort when conntrack CLI is installed; the drop-before-established rule order above
# already blocks stale preview->sibling / preview->private / preview->host packets regardless).
if command -v conntrack >/dev/null 2>&1; then
  EDGE_SUBNET="$(docker network inspect "$NETWORK_NAME" --format '{{(index .IPAM.Config 0).Subnet}}' 2>/dev/null || true)"
  if [[ -n "$EDGE_SUBNET" ]]; then
    $SUDO conntrack -D -s "$EDGE_SUBNET" >/dev/null 2>&1 || true
  fi
fi

echo "🔒 [network-isolation] Applied DOCKER-USER + INPUT isolation on $BRIDGE_IF (Traefik $TRAEFIK_EDGE_IP allowed; preview<->preview and preview->host/private blocked)"
