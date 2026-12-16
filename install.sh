#!/usr/bin/env bash
# install.sh — one-click installer for the stripped berry-bot build.
#
# Downloads the scanner-clean berry-bot binary (embedded tunwg/WireGuard tunnel removed)
# for your platform, installs it, and sets it up as a runner connected to YOUR
# self-hosted berry-bot hub.
#
# No secrets are baked in. The hub URL and CLI API token are read interactively
# from /dev/tty (so this works under `curl ... | bash`).
#
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/miuiadmin/berry-bot/main/install.sh | bash
#
# Non-interactive (CI / pre-seeded):
#   export BERRY_API_URL=https://hub.example.com CLI_API_TOKEN=xxxx
#   curl -fsSL .../install.sh | bash
set -euo pipefail

REPO="miuiadmin/berry-bot"
BASE="https://github.com/${REPO}/releases/latest/download"
WORKSPACE_ROOT="${BERRY_WORKSPACE_ROOT:-${HAPI_WORKSPACE_ROOT:-$HOME}}"
BERRY_API_URL="${BERRY_API_URL:-${HAPI_API_URL:-}}"
if [ -z "${BERRY_HOME:-}${HAPI_HOME:-}" ] && [ ! -e "$HOME/.berry-bot" ] && [ -d "$HOME/.hapi" ]; then
  BERRY_HOME="$HOME/.hapi"
fi
export BERRY_HOME="${BERRY_HOME:-${HAPI_HOME:-$HOME/.berry-bot}}"

# ── helpers ──────────────────────────────────────────────────────────────────
say()  { printf '\033[1;36m==>\033[0m %s\n' "$*" >&2; }
note() { printf '    %s\n' "$*" >&2; }
die()  { printf '\033[1;31merror:\033[0m %s\n' "$*" >&2; exit 1; }

# read from /dev/tty so prompts work when the script body comes through a pipe
ask() {  # $1=prompt  $2=varname  $3=hidden(y/n)
  local prompt="$1" var="$2" hidden="${3:-n}" val
  printf '\033[1;36m==>\033[0m %s' "$prompt" >/dev/tty
  if [ "$hidden" = "y" ]; then read -rs val </dev/tty; echo >/dev/tty
  else read -r val </dev/tty; fi
  printf -v "$var" '%s' "$val"
}

sha256() {  # portable: shasum (macOS) or sha256sum (linux)
  if command -v shasum   >/dev/null 2>&1; then shasum -a 256 "$1" | awk '{print $1}'
  elif command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}'
  else die "neither shasum nor sha256sum found"; fi
}

# ── 1. detect platform ───────────────────────────────────────────────────────
case "$(uname -s)/$(uname -m)" in
  Darwin/arm64)   PLATFORM=darwin-arm64 ;;
  Darwin/x86_64)  PLATFORM=darwin-x64 ;;
  Linux/aarch64)  PLATFORM=linux-arm64 ;;
  Linux/x86_64)   PLATFORM=linux-x64 ;;
  *) die "unsupported platform: $(uname -s) $(uname -m)" ;;
esac
ASSET="berry-bot-${PLATFORM}"
[ "$PLATFORM" = "linux-x64" ] && ASSET="berry-bot-linux-x64-baseline"   # keep explicit
say "platform: $PLATFORM  (asset: $ASSET)"

# ── 2. download ──────────────────────────────────────────────────────────────
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
say "downloading latest stripped build…"
curl -fL --retry 3 -o "$TMP/$ASSET"       "${BASE}/${ASSET}"
curl -fsL --retry 3 -o "$TMP/checksums.sha256" "${BASE}/checksums.sha256" || true

# ── 3. verify checksum (if manifest present) ─────────────────────────────────
if [ -s "$TMP/checksums.sha256" ]; then
  exp="$(awk -v a="$ASSET" '$2==a{print $1}' "$TMP/checksums.sha256" | head -1)"
  if [ -n "$exp" ]; then
    got="$(sha256 "$TMP/$ASSET")"
    [ "$exp" = "$got" ] || die "checksum mismatch for $ASSET (expected $exp got $got)"
    note "checksum OK"
  fi
fi

# ── 4. prepare executable ────────────────────────────────────────────────────
chmod +x "$TMP/$ASSET"
if [ "$(uname -s)" = "Darwin" ]; then
  say "ad-hoc codesign + clear quarantine (Apple Silicon requirement)…"
  codesign --force --sign - "$TMP/$ASSET" 2>/dev/null || true
  xattr -c "$TMP/$ASSET" 2>/dev/null || true
fi

# ── 5. install into PATH ─────────────────────────────────────────────────────
if [ -w /usr/local/bin ]; then INSTALL_DIR=/usr/local/bin
else
  INSTALL_DIR="$HOME/.local/bin"; mkdir -p "$INSTALL_DIR"
fi
mv "$TMP/$ASSET" "$INSTALL_DIR/berry-bot"
note "installed → $INSTALL_DIR/berry-bot"
case ":$PATH:" in *":$INSTALL_DIR:"*) ;; *) note "add $INSTALL_DIR to your PATH" ;; esac
BERRY="$INSTALL_DIR/berry-bot"

# ── 6. version check ─────────────────────────────────────────────────────────
say "installed: $("$BERRY" --version 2>&1 || echo 'failed to run')"
if ! ("$BERRY" --version >/dev/null 2>&1); then
  die "binary won't execute. On macOS run: codesign --force --sign - $BERRY && xattr -c $BERRY"
fi

# ── 7. hub URL + token (interactive unless pre-seeded) ───────────────────────
if [ -z "${BERRY_API_URL:-}" ]; then
  ask "berry-bot hub URL (e.g. https://hub.example.com): " BERRY_API_URL n
fi
if [ -z "${CLI_API_TOKEN:-}" ]; then
  ask "CLI API token (input hidden): " CLI_API_TOKEN y
fi
[ -n "$BERRY_API_URL" ] || die "no hub URL provided"
[ -n "$CLI_API_TOKEN" ] || die "no token provided"

# ── 8. persist env (shell rc + guard env.sh) ─────────────────────────────────
GUARD_DIR="$HOME/.berry-bot-guard"; mkdir -p "$GUARD_DIR"
cat > "$GUARD_DIR/env.sh" <<EOF
# sourced by guard.sh and written by berry-bot install.sh
export BERRY_API_URL="$BERRY_API_URL"
export CLI_API_TOKEN="$CLI_API_TOKEN"
export BERRY_HOME="$BERRY_HOME"
export BERRY_CLI_BIN="$BERRY"
export BERRY_WORKSPACE_ROOT="$WORKSPACE_ROOT"
export PATH="$INSTALL_DIR:/usr/local/bin:/usr/bin:/bin:\$PATH"
export HOME="$HOME"
EOF
chmod 600 "$GUARD_DIR/env.sh"

write_rc() {  # append once
  local rc="$1"
  [ -f "$rc" ] || return 0
  grep -q 'BERRY_API_URL' "$rc" 2>/dev/null && return 0
  {
    echo ''
    echo '# berry-bot runner env (added by install.sh)'
    echo "export BERRY_API_URL=\"$BERRY_API_URL\""
    echo 'export CLI_API_TOKEN="'"$CLI_API_TOKEN"'"'
  } >> "$rc"
}
case "$(uname -s)" in
  Darwin) write_rc "$HOME/.zshrc" ;;
  Linux)  write_rc "$HOME/.bashrc"; write_rc "$HOME/.profile" ;;
esac
note "env written → $GUARD_DIR/env.sh (+ shell rc)"
export BERRY_API_URL CLI_API_TOKEN

# ── 9. start runner ──────────────────────────────────────────────────────────
say "starting runner (workspace root: $WORKSPACE_ROOT)…"
"$BERRY" runner stop >/dev/null 2>&1 || true
"$BERRY" runner start --workspace-root "$WORKSPACE_ROOT" >/dev/null 2>&1 || \
  die "runner start failed. Run: $BERRY runner start --workspace-root $WORKSPACE_ROOT"
sleep 3

MACHINE_ID=""
STATE="$BERRY_HOME/runner.state.json"
if [ -f "$STATE" ]; then
  MACHINE_ID="$(grep -oE '"(machineId|startedWithMachineId)"[[:space:]]*:[[:space:]]*"[^"]+"' "$STATE" \
    | head -1 | sed -E 's/.*"(machineId|startedWithMachineId)"[[:space:]]*:[[:space:]]*"//; s/"$//')"
fi
note "machineId: ${MACHINE_ID:-(not found yet)}"

# ── 10. launchd guard (macOS) — keep runner alive + re-register on hub restart ─
if [ "$(uname -s)" = "Darwin" ]; then
  say "installing launchd guard…"
  cat > "$GUARD_DIR/guard.sh" <<'GUARD'
#!/usr/bin/env bash
set -u
source "$(dirname "$0")/env.sh" || exit 1
BERRY="${BERRY_CLI_BIN:-berry-bot}"
WS="${BERRY_WORKSPACE_ROOT:-$HOME}"
ID="$(grep -oE '"(machineId|startedWithMachineId)"[[:space:]]*:[[:space:]]*"[^"]+"' "$BERRY_HOME/runner.state.json" 2>/dev/null | head -1 | sed -E 's/.*"(machineId|startedWithMachineId)"[[:space:]]*:[[:space:]]*"//; s/"$//')"
COOL=1800; LAST=0
while true; do
  local_ok=0
  "$BERRY" runner status 2>/dev/null | grep -q 'is running' && local_ok=1
  hub_ok=0
  if [ -n "$ID" ]; then
    resp="$(curl -sf -m 10 -H "Authorization: Bearer $CLI_API_TOKEN" "$BERRY_API_URL/cli/machines/$ID" 2>/dev/null || true)"
    echo "$resp" | grep -q '"active"[[:space:]]*:[[:space:]]*true' && \
    echo "$resp" | grep -q '"status"[[:space:]]*:[[:space:]]*"running"' && hub_ok=1
  fi
  now="$(date +%s)"
  if [ "$local_ok" != "1" ] || [ "$hub_ok" != "1" ]; then
    if [ $((now - LAST)) -gt "$COOL" ]; then
      echo "$(date) re-registering runner (local=$local_ok hub=$hub_ok)"
      "$BERRY" runner start --workspace-root "$WS" >/dev/null 2>&1 &
      LAST="$now"
    fi
  fi
  sleep 60
done
GUARD
  chmod 755 "$GUARD_DIR/guard.sh"

  PLIST="$HOME/Library/LaunchAgents/com.user.berry-bot-guard.plist"
  cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.user.berry-bot-guard</string>
  <key>ProgramArguments</key>
  <array><string>/bin/bash</string><string>$GUARD_DIR/guard.sh</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <!-- One sink for everything a supervisor starts, and it is capped: a page of launchd stdout once grew to 376 MB
       because the runner wrote to a descriptor launchd had opened once and appended to forever. The runner caps it
       itself at start and on every heartbeat (cli/src/ui/stdioCap.ts); the guard's own log stays beside its script. -->
  <key>StandardOutPath</key><string>$GUARD_DIR/guard.log</string>
  <key>StandardErrorPath</key><string>$GUARD_DIR/guard.log</string>
</dict></plist>
EOF
  launchctl bootout "gui/$(id -u)/com.user.berry-bot-guard" >/dev/null 2>&1 || true
  launchctl bootstrap "gui/$(id -u)" "$PLIST" >/dev/null 2>&1 || true
  note "guard → $GUARD_DIR/guard.sh (logs: $GUARD_DIR/guard.log)"
fi

# ── 11. summary ──────────────────────────────────────────────────────────────
say "done."
note "binary : $BERRY  ($("$BERRY" --version 2>&1))"
note "hub    : $BERRY_API_URL"
note "control: open $BERRY_API_URL in a browser and sign in with the token"
note "stop   : $BERRY runner stop"
note "logs   : $BERRY_HOME/logs/  (guard: $GUARD_DIR/guard.log)"
