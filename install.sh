#!/usr/bin/env bash
# install.sh — one-click installer for Berry Bot (single `berry-bot` binary).
#
# Downloads the official `berry-bot` (and immutable `berry-shim`) binary
# produced by `.github/workflows/rust-release.yml`, verifies SHA-256 against
# the release manifest, and writes a starter runtime env config pointing at
# your self-hosted Hub.
#
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/miuiadmin/berry-bot/main/install.sh | bash
#
# Non-interactive:
#   export BERRY_HUB_URL=https://hub.example.com BERRY_RUNTIME_TOKEN=xxxx
#   (legacy BERRY_RUNNER_TOKEN is still accepted during migration)
#   curl -fsSL .../install.sh | bash
set -euo pipefail

REPO="miuiadmin/berry-bot"
BASE="https://github.com/${REPO}/releases/latest/download"
BERRY_HUB_URL="${BERRY_HUB_URL:-${BERRY_API_URL:-}}"
BERRY_RUNTIME_TOKEN="${BERRY_RUNTIME_TOKEN:-${BERRY_RUNNER_TOKEN:-${CLI_API_TOKEN:-}}}"
export BERRY_HOME="${BERRY_HOME:-$HOME/.berry}"

say()  { printf '\033[1;36m==>\033[0m %s\n' "$*" >&2; }
note() { printf '    %s\n' "$*" >&2; }
die()  { printf '\033[1;31merror:\033[0m %s\n' "$*" >&2; exit 1; }

ask() {
  local prompt="$1" var="$2" hidden="${3:-n}" val
  printf '\033[1;36m==>\033[0m %s' "$prompt" >/dev/tty
  if [ "$hidden" = "y" ]; then read -rs val </dev/tty; echo >/dev/tty
  else read -r val </dev/tty; fi
  printf -v "$var" '%s' "$val"
}

sha256() {
  if command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | awk '{print $1}'
  elif command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}'
  else die "neither shasum nor sha256sum found"; fi
}

case "$(uname -s)/$(uname -m)" in
  Darwin/arm64)  PLATFORM=darwin-arm64 ;;
  Linux/x86_64)  PLATFORM=linux-x64 ;;
  Linux/aarch64) PLATFORM=linux-arm64 ;;
  MINGW*/x86_64|MSYS*/x86_64|CYGWIN*/x86_64)
    die "Windows: use the PowerShell installer rust/deploy/windows/install-runtime-ab.ps1 (see rust/deploy/windows/README.md)" ;;
  *) die "unsupported platform: $(uname -s) $(uname -m)" ;;
esac

BOT_ASSET="berry-bot-${PLATFORM}"
SHIM_ASSET="berry-shim-${PLATFORM}"
SUMS_ASSET="SHA256SUMS-${PLATFORM}.txt"
say "platform: $PLATFORM (assets: $BOT_ASSET, $SHIM_ASSET)"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

say "downloading latest release binaries…"
curl -fL --retry 3 -o "$TMP/$BOT_ASSET" "${BASE}/${BOT_ASSET}"
curl -fL --retry 3 -o "$TMP/$SHIM_ASSET" "${BASE}/${SHIM_ASSET}" || true
curl -fsL --retry 3 -o "$TMP/$SUMS_ASSET"  "${BASE}/${SUMS_ASSET}" || \
  curl -fsL --retry 3 -o "$TMP/$SUMS_ASSET" "${BASE}/SHA256SUMS.txt" || true

verify_asset() {
  local file="$1"
  [ -s "$TMP/$SUMS_ASSET" ] || return 0
  local exp got
  exp="$(awk -v a="$file" '$2==a || $2==("./" a){print $1}' "$TMP/$SUMS_ASSET" | head -1)"
  [ -n "$exp" ] || return 0
  got="$(sha256 "$TMP/$file")"
  [ "$exp" = "$got" ] || die "checksum mismatch for $file (expected $exp got $got)"
  note "checksum OK: $file"
}

verify_asset "$BOT_ASSET"
[ -s "$TMP/$SHIM_ASSET" ] && verify_asset "$SHIM_ASSET"

if [ -w /usr/local/bin ]; then INSTALL_DIR=/usr/local/bin
else INSTALL_DIR="$HOME/.local/bin"; mkdir -p "$INSTALL_DIR"; fi

install_bin() {
  local src="$1" name="$2"
  chmod +x "$src"
  if [ "$(uname -s)" = "Darwin" ]; then
    xattr -c "$src" 2>/dev/null || true
    # Preserve the release's stable certificate signature; never re-sign
    # ad-hoc (that resets macOS TCC grants on every update, 2.2-W0-12).
    if [ -n "${BERRY_MACOS_SIGN_IDENTITY:-}" ]; then
      codesign --force --sign "$BERRY_MACOS_SIGN_IDENTITY" \
        --identifier "${BERRY_MACOS_SIGN_IDENTIFIER:-berry-bot}" "$src"
    fi
    codesign --verify --no-strict "$src" 2>/dev/null || \
      note "warning: $name is not signed; macOS will ask for file permissions after updates"
  fi
  mv "$src" "$INSTALL_DIR/$name"
  note "installed → $INSTALL_DIR/$name"
}

install_bin "$TMP/$BOT_ASSET" "berry-bot"
[ -s "$TMP/$SHIM_ASSET" ] && install_bin "$TMP/$SHIM_ASSET" "berry-shim"

case ":$PATH:" in *":$INSTALL_DIR:"*) ;; *) note "add $INSTALL_DIR to your PATH" ;; esac

if [ -z "$BERRY_HUB_URL" ]; then
  [ -e /dev/tty ] || die "set BERRY_HUB_URL in non-interactive mode"
  ask "Berry Hub URL (e.g. https://hub.example.com): " BERRY_HUB_URL
fi
BERRY_HUB_URL="${BERRY_HUB_URL%/}"

if [ -z "$BERRY_RUNTIME_TOKEN" ]; then
  [ -e /dev/tty ] || die "set BERRY_RUNTIME_TOKEN in non-interactive mode"
  ask "Runtime token: " BERRY_RUNTIME_TOKEN y
fi

mkdir -p "$BERRY_HOME"
chmod 700 "$BERRY_HOME"
ENV_FILE="$BERRY_HOME/runtime.env"
umask 077
cat > "$ENV_FILE" <<EOF
BERRY_HUB_URL=${BERRY_HUB_URL}
BERRY_RUNTIME_TOKEN=${BERRY_RUNTIME_TOKEN}
BERRY_RUNTIME_STATE_DIR=${BERRY_HOME}
EOF
note "wrote starter config → $ENV_FILE"

if curl -sf -m 10 -H "Authorization: Bearer ${BERRY_RUNTIME_TOKEN}" "${BERRY_HUB_URL}/api/v1/machines" >/dev/null 2>&1; then
  note "verified Hub API reachability (${BERRY_HUB_URL}/api/v1/machines)"
else
  note "Hub API check skipped or unauthorized — verify BERRY_HUB_URL / BERRY_RUNTIME_TOKEN before starting"
fi

say "done! Start the runtime with:"
note "set -a && source \"$ENV_FILE\" && set +a && \"$INSTALL_DIR/berry-bot\" runtime run"
