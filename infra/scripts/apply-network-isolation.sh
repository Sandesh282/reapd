#!/usr/bin/env bash
# infra/scripts/apply-network-isolation.sh
# Phase 7 network isolation for `reapd-preview-edge` (Issue #17).
#
# Modes:
#   --apply   (default) Atomically installs/replaces `REAPD-EDGE-FWD` (DOCKER-USER)
#             and `REAPD-EDGE-IN` (INPUT) via `iptables-restore --noflush`, purges
#             pre-existing preview conntrack flows, verifies exact chain state, and
#             writes `/run/reapd/isolation-ok`.
#   --check   Verifies `bridge-nf-call-iptables=1`, first-rule jumps in `FORWARD`,
#             `DOCKER-USER`, and `INPUT`, and exact rule order/content in both chains.
#             Atomically writes the isolation marker on success; deletes it and exits
#             non-zero on mismatch.
#   --revoke  Deletes `/run/reapd/isolation-ok` to stop worker intake while keeping
#             `DOCKER-USER` and `INPUT` firewall rules active for any running previews.
#   --remove  Deletes the isolation marker and cleanly removes `REAPD-EDGE-FWD` and
#             `REAPD-EDGE-IN` chains.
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
BUILD_NETWORK_NAME="${REAPD_BUILD_NETWORK_NAME:-reapd-build-net}"
REQUIRE_BUILD_NETWORK="${REAPD_REQUIRE_BUILD_NETWORK:-0}"
TRAEFIK_CONTAINER="${REAPD_TRAEFIK_CONTAINER:-reapd-traefik}"
MODE="${1:---apply}"

case "$MODE" in
  --apply|--check|--revoke|--remove) ;;
  *)
    echo "Usage: $0 [--apply|--check|--revoke|--remove]" >&2
    exit 2
    ;;
esac

if [[ "$(uname -s)" != "Linux" ]]; then
  echo "⚠️  [network-isolation] Skipping iptables ($MODE): host OS is $(uname -s) (Linux DOCKER-USER required)"
  exit 0
fi

if ! command -v iptables >/dev/null 2>&1 || ! command -v iptables-restore >/dev/null 2>&1; then
  echo "❌ [network-isolation] iptables and iptables-restore are required on Linux hosts" >&2
  exit 1
fi

SUDO=""
if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  SUDO="sudo"
fi

ipt() {
  $SUDO iptables -w 10 "$@"
}

FWD_CHAIN="REAPD-EDGE-FWD"
IN_CHAIN="REAPD-EDGE-IN"
# Exists only while isolation is verified. /run is tmpfs, so a host reboot always clears it.
MARKER_DIR="${REAPD_ISOLATION_DIR:-/run/reapd}"
MARKER="$MARKER_DIR/isolation-ok"
BRIDGE_NF="${REAPD_BRIDGE_NF_PATH:-/proc/sys/net/bridge/bridge-nf-call-iptables}"

# Serialize concurrent runs (prod-up.sh, systemd boot unit, 30s check timer).
exec 9<"${BASH_SOURCE[0]}"
flock -w 60 9 || {
  echo "❌ [network-isolation] Timed out waiting for lock" >&2
  exit 1
}

fail() {
  $SUDO rm -f "$MARKER" 2>/dev/null || true
  echo "❌ [network-isolation] $*" >&2
  exit 1
}

cleanup_chains() {
  if ipt -L DOCKER-USER -n >/dev/null 2>&1; then
    while ipt -C DOCKER-USER -j "$FWD_CHAIN" 2>/dev/null; do
      ipt -D DOCKER-USER -j "$FWD_CHAIN"
    done
  fi
  while ipt -C INPUT -j "$IN_CHAIN" 2>/dev/null; do
    ipt -D INPUT -j "$IN_CHAIN"
  done

  if ipt -L "$FWD_CHAIN" -n >/dev/null 2>&1; then
    ipt -F "$FWD_CHAIN"
    ipt -X "$FWD_CHAIN"
  fi
  if ipt -L "$IN_CHAIN" -n >/dev/null 2>&1; then
    ipt -F "$IN_CHAIN"
    ipt -X "$IN_CHAIN"
  fi
}

# Revoke worker intake marker without tearing down active firewall rules (used by systemd ExecStop
# so any still-running preview containers remain isolated while the service stops).
if [[ "$MODE" == "--revoke" ]]; then
  $SUDO rm -f "$MARKER" 2>/dev/null || true
  echo "🔒 [network-isolation] Revoked $MARKER (firewall rules kept active)"
  exit 0
fi

if [[ "$MODE" == "--remove" ]]; then
  $SUDO rm -f "$MARKER" 2>/dev/null || true
  cleanup_chains
  echo "🧹 [network-isolation] Removed $FWD_CHAIN and $IN_CHAIN iptables chains"
  exit 0
fi

NET_ID="$(docker network inspect "$NETWORK_NAME" --format '{{.Id}}' 2>/dev/null || true)"
if [[ -z "$NET_ID" ]]; then
  fail "Docker network '$NETWORK_NAME' not found. Start the stack first."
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
  fail "Could not determine IP of '$TRAEFIK_CONTAINER' on '$NETWORK_NAME'"
fi

BUILD_BRIDGE_IF=""
BUILD_NET_ID="$(docker network inspect "$BUILD_NETWORK_NAME" --format '{{.Id}}' 2>/dev/null || true)"
if [[ -n "$BUILD_NET_ID" ]]; then
  CUSTOM_BUILD_BRIDGE="$(docker network inspect "$BUILD_NETWORK_NAME" --format '{{index .Options "com.docker.network.bridge.name"}}' 2>/dev/null || true)"
  if [[ -n "$CUSTOM_BUILD_BRIDGE" && "$CUSTOM_BUILD_BRIDGE" != "<no value>" ]]; then
    BUILD_BRIDGE_IF="$CUSTOM_BUILD_BRIDGE"
  else
    BUILD_BRIDGE_IF="br-${BUILD_NET_ID:0:12}"
  fi
elif [[ "$REQUIRE_BUILD_NETWORK" == "1" ]]; then
  fail "Docker network '$BUILD_NETWORK_NAME' not found. Start buildkit before applying isolation."
fi

# Single source of truth for both --apply and --check. Formatted identically to
# `iptables -S` so --check compares complete chains (exact rules AND order).
fwd_rules() {
  local cidr
  echo "-A $FWD_CHAIN -s $TRAEFIK_EDGE_IP/32 -i $BRIDGE_IF -o $BRIDGE_IF -j RETURN"
  echo "-A $FWD_CHAIN -d $TRAEFIK_EDGE_IP/32 -i $BRIDGE_IF -o $BRIDGE_IF -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN"
  echo "-A $FWD_CHAIN -i $BRIDGE_IF -o $BRIDGE_IF -j DROP"
  for cidr in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10 169.254.0.0/16; do
    echo "-A $FWD_CHAIN -d $cidr -i $BRIDGE_IF -j DROP"
  done
  echo "-A $FWD_CHAIN -i $BRIDGE_IF -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN"
  echo "-A $FWD_CHAIN -o $BRIDGE_IF -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN"

  if [[ -n "$BUILD_BRIDGE_IF" ]]; then
    echo "-A $FWD_CHAIN -i $BUILD_BRIDGE_IF -o $BUILD_BRIDGE_IF -j DROP"
    for cidr in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10 169.254.0.0/16; do
      echo "-A $FWD_CHAIN -d $cidr -i $BUILD_BRIDGE_IF -j DROP"
    done
    echo "-A $FWD_CHAIN -i $BUILD_BRIDGE_IF -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN"
    echo "-A $FWD_CHAIN -o $BUILD_BRIDGE_IF -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN"
  fi
  echo "-A $FWD_CHAIN -j RETURN"
}

in_rules() {
  echo "-A $IN_CHAIN -i $BRIDGE_IF -j DROP"
  if [[ -n "$BUILD_BRIDGE_IF" ]]; then
    echo "-A $IN_CHAIN -i $BUILD_BRIDGE_IF -j DROP"
  fi
  echo "-A $IN_CHAIN -j RETURN"
}

first_rule() {
  ipt -S "$1" 2>/dev/null | awk '/^-A/ && !n++'
}

chain_rules() {
  ipt -S "$1" 2>/dev/null | awk '/^-A/'
}

# Ensures `parent_chain` jumps to `target_chain` at rule #1 without ever leaving an
# unhooked gap, and prunes any trailing duplicate jumps at positions > 1.
ensure_first_hook() {
  local parent_chain="$1"
  local target_chain="$2"
  local dup_nums num

  if [[ "$(first_rule "$parent_chain")" != "-A $parent_chain -j $target_chain" ]]; then
    ipt -I "$parent_chain" 1 -j "$target_chain"
  fi

  # Remove any duplicate jump rules beyond rule #1 in descending line-number order
  # so rule #1 stays active throughout.
  dup_nums="$(
    ipt -L "$parent_chain" --line-numbers -n 2>/dev/null \
      | awk -v target="$target_chain" '$1 ~ /^[0-9]+$/ && ($1 + 0) > 1 && $2 == target { print $1 }' \
      | sort -rn
  )"
  for num in $dup_nums; do
    ipt -D "$parent_chain" "$num" 2>/dev/null || true
  done
}

verify() {
  [[ "$(cat "$BRIDGE_NF" 2>/dev/null || true)" == "1" ]] \
    || fail "bridge-nf-call-iptables is not 1: same-bridge lateral traffic bypasses iptables"
  [[ "$(first_rule FORWARD)" == "-A FORWARD -j DOCKER-USER" ]] \
    || fail "DOCKER-USER is not the first rule in FORWARD"
  [[ "$(first_rule DOCKER-USER)" == "-A DOCKER-USER -j $FWD_CHAIN" ]] \
    || fail "$FWD_CHAIN is not the first rule in DOCKER-USER"
  [[ "$(first_rule INPUT)" == "-A INPUT -j $IN_CHAIN" ]] \
    || fail "$IN_CHAIN is not the first rule in INPUT"
  [[ "$(chain_rules "$FWD_CHAIN")" == "$(fwd_rules)" ]] \
    || fail "$FWD_CHAIN rules are missing, stale, or out of order"
  [[ "$(chain_rules "$IN_CHAIN")" == "$(in_rules)" ]] \
    || fail "$IN_CHAIN rules are missing, stale, or out of order"

  # Explicit permissions (0755 dir, 0644 file) so non-root uid=1000(node) inside
  # reapd-worker can stat the marker even when root runs with a restrictive umask (077).
  # Install to a sibling temp file and rename(2) over $MARKER so concurrent readers never
  # observe a transient ENOENT during periodic 30s --check runs (GNU install unlinks first).
  $SUDO install -d -m 0755 "$MARKER_DIR"
  local tmp_marker="$MARKER_DIR/.isolation-ok.$$.tmp"
  $SUDO install -m 0644 /dev/null "$tmp_marker"
  $SUDO mv -f "$tmp_marker" "$MARKER"
  echo "✅ [network-isolation] Verified active DOCKER-USER + INPUT isolation on $BRIDGE_IF (Traefik $TRAEFIK_EDGE_IP)"
}

if [[ "$MODE" == "--check" ]]; then
  verify
  exit 0
fi

# Same-bridge L2 frames only traverse iptables FORWARD / DOCKER-USER when br_netfilter is enabled.
$SUDO modprobe br_netfilter 2>/dev/null || true
$SUDO sysctl -q -w net.bridge.bridge-nf-call-iptables=1 >/dev/null 2>&1 || true
[[ "$(cat "$BRIDGE_NF" 2>/dev/null || true)" == "1" ]] \
  || fail "Cannot enable net.bridge.bridge-nf-call-iptables=1; refusing to start unisolated"

# Atomic replace: with --noflush, only REAPD-EDGE-FWD and REAPD-EDGE-IN are flushed and
# refilled in a single netfilter commit. Existing jump hooks stay live with zero gap.
{
  echo "*filter"
  echo ":$FWD_CHAIN - [0:0]"
  echo ":$IN_CHAIN - [0:0]"
  fwd_rules
  in_rules
  echo "COMMIT"
} | $SUDO iptables-restore -w 10 --noflush || fail "iptables-restore failed; previous rules kept"

ipt -L DOCKER-USER -n >/dev/null 2>&1 || ipt -N DOCKER-USER
ensure_first_hook FORWARD DOCKER-USER
ensure_first_hook DOCKER-USER "$FWD_CHAIN"
ensure_first_hook INPUT "$IN_CHAIN"

# Purge any pre-existing conntrack flows originating from preview containers on this subnet
# (best-effort when conntrack CLI is installed; the drop-before-established rule order above
# already blocks stale preview->sibling / preview->private / preview->host packets regardless).
if command -v conntrack >/dev/null 2>&1; then
  EDGE_SUBNET="$(docker network inspect "$NETWORK_NAME" --format '{{(index .IPAM.Config 0).Subnet}}' 2>/dev/null || true)"
  if [[ -n "$EDGE_SUBNET" ]]; then
    $SUDO conntrack -D -s "$EDGE_SUBNET" >/dev/null 2>&1 || true
  fi
  if [[ -n "$BUILD_BRIDGE_IF" ]]; then
    BUILD_SUBNET="$(docker network inspect "$BUILD_NETWORK_NAME" --format '{{(index .IPAM.Config 0).Subnet}}' 2>/dev/null || true)"
    if [[ -n "$BUILD_SUBNET" ]]; then
      $SUDO conntrack -D -s "$BUILD_SUBNET" >/dev/null 2>&1 || true
    fi
  fi
fi

verify
echo "🔒 [network-isolation] Applied DOCKER-USER + INPUT isolation on $BRIDGE_IF (Traefik $TRAEFIK_EDGE_IP allowed; preview<->preview and preview->host/private blocked)"
