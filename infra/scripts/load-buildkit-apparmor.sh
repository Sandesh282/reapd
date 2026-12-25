#!/usr/bin/env bash
# infra/scripts/load-buildkit-apparmor.sh
# Installs, loads, and verifies the named `reapd-buildkit` AppArmor profile on Linux hosts
# so rootless `moby/buildkit` can create user namespaces with Ubuntu 24.04's host-wide
# `kernel.apparmor_restrict_unprivileged_userns=1` restriction still enabled.
#
# Modes:
#   --apply (default) Installs `/etc/apparmor.d/reapd-buildkit` (for reboot persistence via
#                     `apparmor.service`), loads it into the kernel via `apparmor_parser -r -W`,
#                     and verifies it is active in `/sys/kernel/security/apparmor/profiles`.
#   --check           Verifies `/etc/apparmor.d/reapd-buildkit` matches the repo profile and
#                     `reapd-buildkit` is currently loaded in the kernel (fails closed if not).

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SRC_PROFILE="$ROOT/infra/apparmor/reapd-buildkit"
DST_PROFILE="/etc/apparmor.d/reapd-buildkit"
PROFILE_NAME="reapd-buildkit"
MODE="${1:---apply}"

case "$MODE" in
  --apply|--check) ;;
  *)
    echo "Usage: $0 [--apply|--check]" >&2
    exit 2
    ;;
esac

if [[ "$(uname -s)" != "Linux" ]]; then
  echo "⚠️  [buildkit-apparmor] Skipping AppArmor ($MODE): host OS is $(uname -s)"
  exit 0
fi

if [[ ! -f "$SRC_PROFILE" ]]; then
  echo "❌ [buildkit-apparmor] Source profile not found: $SRC_PROFILE" >&2
  exit 1
fi

# Fail closed if AppArmor is active on the kernel (or userns restriction is on) and the profile cannot be verified.
APPARMOR_PROFILES="/sys/kernel/security/apparmor/profiles"
USERNS_RESTRICT="/proc/sys/kernel/apparmor_restrict_unprivileged_userns"
if [[ ! -r "$APPARMOR_PROFILES" && ! -f "$USERNS_RESTRICT" ]]; then
  echo "❌ [buildkit-apparmor] AppArmor securityfs ($APPARMOR_PROFILES) is not available on this Linux host" >&2
  exit 1
fi

SUDO=""
if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  SUDO="sudo"
fi

verify_loaded() {
  if ! $SUDO test -f "$DST_PROFILE"; then
    echo "❌ [buildkit-apparmor] Installed profile missing at $DST_PROFILE" >&2
    exit 1
  fi
  if ! $SUDO cmp -s "$SRC_PROFILE" "$DST_PROFILE"; then
    echo "❌ [buildkit-apparmor] Installed profile $DST_PROFILE differs from $SRC_PROFILE" >&2
    exit 1
  fi
  if ! $SUDO grep -Eq "^${PROFILE_NAME}( |$)" "$APPARMOR_PROFILES"; then
    echo "❌ [buildkit-apparmor] Profile '$PROFILE_NAME' is not loaded in $APPARMOR_PROFILES" >&2
    exit 1
  fi
  echo "✅ [buildkit-apparmor] Verified AppArmor profile '$PROFILE_NAME' is installed and loaded"
}

if [[ "$MODE" == "--check" ]]; then
  verify_loaded
  exit 0
fi

if ! command -v apparmor_parser >/dev/null 2>&1; then
  echo "❌ [buildkit-apparmor] apparmor_parser is required to load $PROFILE_NAME" >&2
  exit 1
fi

$SUDO install -d -m 0755 /etc/apparmor.d
$SUDO install -m 0644 "$SRC_PROFILE" "$DST_PROFILE"
$SUDO apparmor_parser -r -W "$DST_PROFILE"
verify_loaded
