#!/usr/bin/env bash
# Seed the Berry Bot Runtime A/B slot layout (single berry-bot per slot) and
# optionally switch the systemd supervisor to the immutable berry-shim.
#
# Usage:
#   bash rust/deploy/scripts/install-runtime-ab.sh            # only seed slot-a + state
#   bash rust/deploy/scripts/install-runtime-ab.sh --switch-unit  # also enable berry-bot-runtime-ab.service
#
# Environment:
#   BERRY_RUNTIME_ROOT       default: ${BERRY_RUNTIME_STATE_DIR:-/var/lib/berry}/runtime
#   BERRY_RUNTIME_BIN        default: /opt/berry/bin/berry-bot
#   BERRY_SHIM_BIN           default: /opt/berry/bin/berry-shim
set -euo pipefail

SWITCH_UNIT=0
while [ $# -gt 0 ]; do
  case "$1" in
    --switch-unit) SWITCH_UNIT=1; shift ;;
    -h|--help) sed -n '2,13p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
UNIT_SRC="$SCRIPT_DIR/../systemd/berry-bot-runtime-ab.service"
STATE_DIR="${BERRY_RUNTIME_STATE_DIR:-/var/lib/berry}"
RUNTIME_ROOT="${BERRY_RUNTIME_ROOT:-$STATE_DIR/runtime}"
BOT_BIN="${BERRY_RUNTIME_BIN:-/opt/berry/bin/berry-bot}"
SHIM_BIN="${BERRY_SHIM_BIN:-/opt/berry/bin/berry-shim}"

[ -x "$BOT_BIN" ] || { echo "missing berry-bot binary: $BOT_BIN" >&2; exit 1; }
[ -x "$SHIM_BIN" ] || { echo "missing berry-shim binary: $SHIM_BIN (build release includes it)" >&2; exit 1; }

mkdir -p "$RUNTIME_ROOT"
"$SHIM_BIN" install "$BOT_BIN" --root "$RUNTIME_ROOT"

# The service runs as `berry`; make sure the seeded slots and state are readable
# and writable by that user when this script runs as root.
if [ "$(id -u)" = 0 ] && id berry >/dev/null 2>&1; then
  chown -R berry:berry "$RUNTIME_ROOT"
fi

if [ "$SWITCH_UNIT" = 1 ]; then
  [ -f "$UNIT_SRC" ] || { echo "missing unit template: $UNIT_SRC" >&2; exit 1; }
  install -m 0644 "$UNIT_SRC" /etc/systemd/system/berry-bot-runtime-ab.service
  systemctl daemon-reload
  systemctl enable berry-bot-runtime-ab.service
  # Retire the pre-rename units during the migration window.
  for old in berry-bot-runtime.service berry-runner-ab.service berry-runner.service; do
    if systemctl is-active --quiet "$old" 2>/dev/null; then
      systemctl stop "$old" || true
    fi
    systemctl disable "$old" 2>/dev/null || true
  done
  systemctl start berry-bot-runtime-ab.service
  echo "✔ berry-bot-runtime-ab.service is active; slot-a seeded at $RUNTIME_ROOT"
else
  echo "✔ slot-a seeded at $RUNTIME_ROOT (pass --switch-unit to hand supervision to berry-shim)"
fi
