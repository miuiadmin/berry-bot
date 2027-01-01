#!/usr/bin/env bash
# Seed the Berry Agent Runtime A/B slot layout and optionally switch the
# systemd supervisor from berry-runner directly to the immutable berry-shim.
#
# Usage:
#   bash rust/deploy/scripts/install-runner-ab.sh            # only seed slot-a + state
#   bash rust/deploy/scripts/install-runner-ab.sh --switch-unit  # also enable berry-runner-ab.service
#
# Environment:
#   BERRY_RUNTIME_ROOT       default: ${BERRY_RUNNER_STATE_DIR:-/var/lib/berry-runner/state}/runtime
#   BERRY_RUNNER_BIN         default: /opt/berry/bin/berry-runner
#   BERRY_CLI_BIN            default: /opt/berry/bin/berry
#   BERRY_SHIM_BIN           default: /opt/berry/bin/berry-shim
set -euo pipefail

SWITCH_UNIT=0
while [ $# -gt 0 ]; do
  case "$1" in
    --switch-unit) SWITCH_UNIT=1; shift ;;
    -h|--help) sed -n '2,14p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
UNIT_SRC="$SCRIPT_DIR/../systemd/berry-runner-ab.service"
STATE_DIR="${BERRY_RUNNER_STATE_DIR:-/var/lib/berry-runner/state}"
RUNTIME_ROOT="${BERRY_RUNTIME_ROOT:-$STATE_DIR/runtime}"
RUNNER_BIN="${BERRY_RUNNER_BIN:-/opt/berry/bin/berry-runner}"
CLI_BIN="${BERRY_CLI_BIN:-/opt/berry/bin/berry}"
SHIM_BIN="${BERRY_SHIM_BIN:-/opt/berry/bin/berry-shim}"

[ -x "$RUNNER_BIN" ] || { echo "missing runner binary: $RUNNER_BIN" >&2; exit 1; }
[ -x "$SHIM_BIN" ] || { echo "missing berry-shim binary: $SHIM_BIN (build release includes it)" >&2; exit 1; }

mkdir -p "$RUNTIME_ROOT"
install_args=(install "$RUNNER_BIN" --root "$RUNTIME_ROOT")
if [ -x "$CLI_BIN" ]; then
  install_args+=(--cli "$CLI_BIN")
fi
"$SHIM_BIN" "${install_args[@]}"

# The service runs as `berry`; make sure the seeded slots and state are readable
# and writable by that user when this script runs as root.
if [ "$(id -u)" = 0 ] && id berry >/dev/null 2>&1; then
  chown -R berry:berry "$RUNTIME_ROOT"
fi

if [ "$SWITCH_UNIT" = 1 ]; then
  [ -f "$UNIT_SRC" ] || { echo "missing unit template: $UNIT_SRC" >&2; exit 1; }
  install -m 0644 "$UNIT_SRC" /etc/systemd/system/berry-runner-ab.service
  systemctl daemon-reload
  systemctl enable berry-runner-ab.service
  if systemctl is-active --quiet berry-runner.service; then
    systemctl stop berry-runner.service || true
  fi
  systemctl disable berry-runner.service 2>/dev/null || true
  systemctl start berry-runner-ab.service
  echo "✔ berry-runner-ab.service is active; slot-a seeded at $RUNTIME_ROOT"
else
  echo "✔ slot-a seeded at $RUNTIME_ROOT (pass --switch-unit to hand supervision to berry-shim)"
fi
