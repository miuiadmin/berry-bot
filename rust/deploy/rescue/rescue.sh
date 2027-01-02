#!/bin/bash
# rescue.sh — machine-side out-of-band rescue poller for the Rust `berry-runner`.
#
# Berry 2.1 `2.1-W3-05` / `HB-L1`：从 W0-06 打捞件接线到 Rust 栈（`berry-runner run`、
# launchd `com.berry.runner` / systemd `berry-runner.service`、日志 `~/.berry-rust/logs`）。
#
# Purpose:
#   Poll the hub over HTTPS for a signed rescue command and execute it.
#   The whole loop is plain bash + curl + python3 + openssl (all in the
#   macOS baseline): ZERO dependency on the runner binary, so it keeps
#   working even when the runner's event loop is starved to death
#   (2026-11-11 incident: runner process alive, zero heartbeat/log for 39
#   minutes under a load-39 storm; remote repair impossible, manual
#   on-site intervention required — this channel exists so that never
#   repeats).
#
# Security model (full SOP in rust/deploy/rescue/README.md):
#   - Secret random URL path (knowledge of it is one shared secret)
#   - HMAC-SHA256 signature over "cmd|nonce|ts" with a shared secret
#   - 600s freshness window on ts (both directions, tolerates clock skew)
#   - nonce dedup against ~/.berry-rescue/executed.nonces (last 100 entries)
#     => each signed command executes at most once per machine, even while
#     the same file keeps being served on every poll
#   - Strict whitelist: restart-runner | kill-agents | runner-status.
#     No arbitrary execution, no argument pass-through.
#   - Secret files installed with chmod 600 (~/.berry-rescue/env.sh here,
#     /root/.berry-rescue/secret on the hub)
#
# Install (summary — full steps in README.md):
#   ~/.berry-rescue/env.sh                          RESCUE_URL / RESCUE_SECRET / RUNNER_WORKSPACE_ROOT (chmod 600;
#                                                   optional BERRY_RUNNER_BIN / BERRY_RUNNER_ENV / RESCUE_LAUNCHD_LABEL)
#   ~/.berry-rescue/rescue.sh                       this file (chmod 700)
#   ~/Library/LaunchAgents/com.berry.rescue.plist   RunAtLoad + StartInterval 60
#   （Linux 机器可改用 systemd timer 每分钟跑同一脚本）
#
# Silence policy: a machine with no config, an empty hub response, a fetch
# failure, or an expired/duplicate command exits 0 without output — the
# poller must never spam launchd logs during normal operation. Only real
# events (executions, unknown commands, bad signatures) are logged.

set -u

# --- Static paths ----------------------------------------------------------
CONF_DIR="$HOME/.berry-rescue"
ENV_FILE="$CONF_DIR/env.sh"
NONCE_FILE="$CONF_DIR/executed.nonces"
LOG_DIR="${RESCUE_LOG_DIR:-$HOME/.berry-rust/logs}"
LOG_FILE="$LOG_DIR/rescue.log"
UA="berry-rescue/1.0"

# launchd runs us with a minimal PATH (/usr/bin:/bin:/usr/sbin:/sbin) that
# does not include the user-local install dir of the berry-runner binary; add
# the common locations before "berry-runner run" is invoked below.
export PATH="$HOME/.local/bin:/usr/local/bin:/opt/homebrew/bin:$PATH"

# --- Config ----------------------------------------------------------------
# Missing config = machine not enrolled: silent exit by design.
[ -f "$ENV_FILE" ] || exit 0
. "$ENV_FILE"
[ -n "${RESCUE_URL:-}" ] && [ -n "${RESCUE_SECRET:-}" ] || exit 0

log() {
  printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >> "$LOG_FILE"
}

mkdir -p "$LOG_DIR"

# --- Fetch ------------------------------------------------------------------
# -s silent, -m 10 hard timeout: a hung fetch must never block the poller.
# Empty body (204 / no pending command) or fetch failure => nothing to do.
body="$(curl -sm 10 -A "$UA" "$RESCUE_URL" 2>/dev/null)" || exit 0
[ -n "$body" ] || exit 0

# --- Parse -------------------------------------------------------------------
# Extract cmd/nonce/ts/sig as four lines. python3 only (no jq dependency,
# python3 is part of the macOS baseline). Any non-JSON body (CDN error page,
# garbage) makes python exit non-zero => silent exit.
if ! parsed="$(printf '%s' "$body" | python3 -c '
import json, sys
try:
    d = json.load(sys.stdin)
    print(d["cmd"])
    print(d["nonce"])
    print(d["ts"])
    print(d["sig"])
except Exception:
    sys.exit(1)
' 2>/dev/null)"; then
  exit 0
fi
cmd="$(printf '%s' "$parsed" | sed -n 1p)"
nonce="$(printf '%s' "$parsed" | sed -n 2p)"
ts="$(printf '%s' "$parsed" | sed -n 3p)"
sig="$(printf '%s' "$parsed" | sed -n 4p)"

# Defensive: all four fields must be present, ts must be decimal epoch
# seconds (enqueue sends every field as a string).
[ -n "$cmd" ] && [ -n "$nonce" ] && [ -n "$ts" ] && [ -n "$sig" ] || exit 0
case "$ts" in *[!0-9]*|"") exit 0 ;; esac

# --- Verify signature ---------------------------------------------------------
# Canonical string is exactly "cmd|nonce|ts". Plain string compare is fine
# for this threat model (timing leakage of a digest comparison is
# irrelevant: without the secret an attacker cannot forge any valid digest).
calc="$(printf '%s' "$cmd|$nonce|$ts" | openssl dgst -sha256 -hmac "$RESCUE_SECRET" 2>/dev/null | awk '{print $NF}')"
if [ -z "$calc" ] || [ "$calc" != "$sig" ]; then
  # Abnormal (wrong secret or tampering): never execute, leave an audit line.
  log "rejected bad signature (cmd=$cmd)"
  exit 0
fi

# --- Verify freshness (600s window) --------------------------------------------
now="$(date +%s)"
age=$((now - ts))
if [ "$age" -gt 600 ] || [ "$age" -lt -600 ]; then
  # An expired command sitting on the hub is the steady state until the
  # operator clears it; silent to avoid one log line per poll.
  exit 0
fi

# --- Verify nonce (anti-replay) --------------------------------------------------
# The hub keeps serving the same signed file on every poll until it is
# cleared or overwritten; the nonce store makes it execute exactly once.
if [ -f "$NONCE_FILE" ] && grep -qxF "$nonce" "$NONCE_FILE" 2>/dev/null; then
  # Already consumed: silent (normal steady state, avoids log spam).
  exit 0
fi

# Consume the nonce BEFORE dispatch: a validly signed command is spent at
# most once even if the dispatch itself later fails.
touch "$NONCE_FILE"
chmod 600 "$NONCE_FILE"
echo "$nonce" >> "$NONCE_FILE"
# Keep only the last 100 entries (600s validity / 60s poll => 100 covers
# the dedup window with a wide margin).
tail -n 100 "$NONCE_FILE" > "$NONCE_FILE.tmp" 2>/dev/null && mv "$NONCE_FILE.tmp" "$NONCE_FILE"
# The rename above brings in a temp file created with the default umask;
# re-assert 600 so the nonce store never widens permissions.
chmod 600 "$NONCE_FILE"

# --- Dispatch (strict whitelist) -------------------------------------------------
case "$cmd" in
  restart-runner)
    # Berry 2.1 (`HB-L1`): restart Rust `berry-runner` via launchd / systemd
    # when supervised, falling back to a clean restart of `berry-runner run`.
    log "action=restart-runner: restarting Rust berry-runner/berry-shim"
    if [ "$(uname -s)" = "Darwin" ] && launchctl list "${RESCUE_SHIM_LAUNCHD_LABEL:-${RESCUE_LAUNCHD_LABEL:-com.berry.runner}}" >/dev/null 2>&1; then
      launchctl kickstart -k "gui/$(id -u)/${RESCUE_SHIM_LAUNCHD_LABEL:-${RESCUE_LAUNCHD_LABEL:-com.berry.runner}}" || true
    elif [ "$(uname -s)" = "Darwin" ] && launchctl list "${RESCUE_LAUNCHD_LABEL:-com.berry.runner}" >/dev/null 2>&1; then
      launchctl kickstart -k "gui/$(id -u)/${RESCUE_LAUNCHD_LABEL:-com.berry.runner}" || true
    elif command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet berry-runner-ab.service 2>/dev/null; then
      systemctl restart berry-runner-ab.service || true
    elif command -v systemctl >/dev/null 2>&1 && systemctl is-enabled berry-runner.service >/dev/null 2>&1; then
      systemctl restart berry-runner.service || true
    else
      pkill -9 -f 'berry-runne[r]' || true
      pkill -9 -f 'berry-shi[m] run' || true
      sleep 2
      RUNNER_ENV="${BERRY_RUNNER_ENV:-$HOME/.berry-rust/runner.env}"
      if [ -f "$RUNNER_ENV" ]; then
        set -a
        # shellcheck disable=SC1090
        . "$RUNNER_ENV"
        set +a
      fi
      RUNTIME_ROOT="${BERRY_RUNTIME_ROOT:-$HOME/.berry-rust/runtime}"
      SHIM_BIN="${BERRY_SHIM_BIN:-}"
      if [ -z "$SHIM_BIN" ]; then
        for candidate in /opt/berry/bin/berry-shim "$HOME/.local/bin/berry-shim"; do
          if [ -x "$candidate" ]; then SHIM_BIN="$candidate"; break; fi
        done
      fi
      if [ -n "$SHIM_BIN" ] && [ -x "$SHIM_BIN" ] && [ -f "$RUNTIME_ROOT/slot-state.json" ]; then
        # 2.2-W2-02/W3-05: A/B layout initialized — supervise through the immutable shim.
        nohup "$SHIM_BIN" run \
          >> "$LOG_DIR/runner-start.log" 2>&1 &
        log "action=restart-runner: started pid $! via $SHIM_BIN run (A/B shim)"
      else
        RUNNER_BIN="${BERRY_RUNNER_BIN:-berry-runner}"
        # 2.2-W0-09: no directory whitelist; start without --cwd.
        nohup "$RUNNER_BIN" run \
          >> "$LOG_DIR/runner-start.log" 2>&1 &
        log "action=restart-runner: started pid $! via $RUNNER_BIN run"
      fi
    fi
    ;;
  kill-agents)
    # Nuke runaway agent child processes (claude / dsh / codex / pi / opencode / cursor).
    log "action=kill-agents: killing runaway agent processes"
    pkill -9 -f 'claude --res[u]me' || true
    pkill -9 -f 'claude --output-forma[t]' || true
    pkill -9 -f 'dsh ac[p]' || true
    pkill -9 -f 'codex app-serve[r]' || true
    log "action=kill-agents: done"
    ;;
  runner-status)
    log "action=runner-status: snapshot begin"
    {
      echo "runner processes (pgrep -fl 'berry-runne[r]'):"
      pgrep -fl 'berry-runne[r]' || echo "(none)"
      echo "runner binary: ${BERRY_RUNNER_BIN:-berry-runner}  workspace: ${RUNNER_WORKSPACE_ROOT:-(unrestricted)}"
      echo "shim socket: ${BERRY_RUNNER_SHIM_SOCK:-${BERRY_RUNTIME_ROOT:-$HOME/.berry-rust/runtime}/shim.sock}"
      slot_state="${BERRY_RUNTIME_ROOT:-$HOME/.berry-rust/runtime}/slot-state.json"
      if [ -f "$slot_state" ]; then echo "slot-state: $(tr -d '\n' < "$slot_state" | cut -c1-400)"; else echo "slot-state: (not initialized)"; fi
      echo "claude processes: $(pgrep -f 'claude --output-forma[t]' | wc -l | tr -d ' ')"
      echo "dsh acp processes: $(pgrep -f 'dsh ac[p]' | wc -l | tr -d ' ')"
      echo "codex processes: $(pgrep -f 'codex app-serve[r]' | wc -l | tr -d ' ')"
      echo "uptime/load: $(uptime)"
    } >> "$LOG_FILE"
    log "action=runner-status: snapshot end"
    ;;
  *)
    # Anything outside the whitelist is never executed; recorded for audit.
    log "rejected unknown cmd: $cmd"
    ;;
esac

exit 0
