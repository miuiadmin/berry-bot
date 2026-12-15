#!/usr/bin/env bash
set -euo pipefail
readonly LABEL="continuity-device"
readonly HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$HERE/lib/swift-module-build.sh"
BUILD="$(mktemp -d "${TMPDIR:-/tmp}/berry-continuity.XXXXXX")"
cleanup() { [[ -n "${CORE_PID:-}" ]] && kill "$CORE_PID" 2>/dev/null || true; rm -rf "$BUILD"; }
trap cleanup EXIT
mkdir -p "$BUILD/home" "$BUILD/berry-home"
CORE_LOG="$BUILD/core.log"; JOURNAL="$BUILD/journal"; mkdir -p "$JOURNAL"
CLI_API_TOKEN="$(openssl rand -hex 32)"
HOME="$BUILD/home" BERRY_HOME="$BUILD/berry-home" CLI_API_TOKEN="$CLI_API_TOKEN" \
    DB_PATH=':memory:' BERRY_API_ROLLOUT_PERCENT=100 BERRY_COMMAND_LEDGER=1 BERRY_SESSION_COMMANDS=1 \
    BERRY_CORE_PORT=0 bun "$HERE/continuity-core.mjs" >"$CORE_LOG" 2>&1 & CORE_PID=$!
for _ in {1..100}; do grep -q '"port"' "$CORE_LOG" && break; sleep 0.05; done
PORT="$(python3 - "$CORE_LOG" <<'PY'
import json,sys
for line in open(sys.argv[1]):
 try:
  value=json.loads(line)
  if 'port' in value:
   print(value['port']); break
 except Exception: pass
PY
)"
TOKEN="$(python3 - "$CORE_LOG" <<'PY'
import json,sys
for line in open(sys.argv[1]):
 try:
  value=json.loads(line)
  if 'token' in value:
   print(value['token']); break
 except Exception: pass
PY
)"
[[ "$PORT" =~ ^[0-9]+$ && -n "$TOKEN" ]] || { echo "Core fixture did not start" >&2; exit 1; }
CORE_URL="http://127.0.0.1:$PORT"
export BERRY_CORE_URL="$CORE_URL" BERRY_CORE_TOKEN="$TOKEN" BERRY_JOURNAL_DIR="$JOURNAL" BERRY_CONTINUITY_PHASE=swift
SWIFT_OUTPUT="$(berry_run_swift_harness "$HERE/continuity-device-main.swift")"
printf '%s\n' "$SWIFT_OUTPUT"
SESSION_ID="$(printf '%s\n' "$SWIFT_OUTPUT" | sed -n 's/.*sessionId=\([^ ]*\).*/\1/p' | tail -1)"
[[ -n "$SESSION_ID" ]] || { echo "missing recovered session ID" >&2; exit 1; }
export BERRY_SESSION_ID="$SESSION_ID"
bun "$HERE/continuity-web-followup.mjs" "$CORE_URL" "$SESSION_ID"
export BERRY_CONTINUITY_PHASE=verify
berry_run_swift_harness "$HERE/continuity-device-main.swift"

kill -TERM "$CORE_PID"
wait "$CORE_PID"
unset CORE_PID
echo 'PASS Core: one launch, one creation receipt lookup, two committed message requests and no retry writes'
