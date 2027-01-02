#!/usr/bin/env bash
# Sign a macOS Berry binary with a STABLE certificate identity so TCC grants
# survive updates and A/B slot switches (`2.2-W0-12`).
#
# Why: an ad-hoc / linker-signed Mach-O has a designated requirement of
# `cdhash H"..."`; every rebuild changes the hash and macOS TCC re-prompts for
# Desktop/Documents/Downloads/etc. Signing with a fixed certificate and fixed
# identifier gives `identifier "berry-bot" and certificate leaf = H"..."`,
# which stays valid across builds and slots.
#
# Usage:
#   BERRY_MACOS_SIGN_IDENTITY="Developer ID Application: ..." \
#     rust/deploy/scripts/sign-macos.sh <binary> [--identifier berry-bot]
#
# Env:
#   BERRY_MACOS_SIGN_IDENTITY   keychain codesigning identity (required)
#   BERRY_MACOS_SIGN_IDENTIFIER identifier embedded in the code requirement (default: berry-bot)
set -euo pipefail

die() { echo "sign-macos: $*" >&2; exit 1; }
[ "$#" -ge 1 ] || die "usage: sign-macos.sh <binary> [--identifier <id>]"
BIN="$1"; shift
IDENTITY="${BERRY_MACOS_SIGN_IDENTITY:-}"
IDENTIFIER="${BERRY_MACOS_SIGN_IDENTIFIER:-berry-bot}"
while [ "$#" -gt 0 ]; do
  case "$1" in
    --identity) IDENTITY="${2:?}"; shift 2 ;;
    --identifier) IDENTIFIER="${2:?}"; shift 2 ;;
    *) die "unknown argument: $1" ;;
  esac
done
[ -f "$BIN" ] || die "binary not found: $BIN"
[ "$(uname -s)" = "Darwin" ] || die "sign-macos.sh only runs on macOS"
[ -n "$IDENTITY" ] || die "BERRY_MACOS_SIGN_IDENTITY is required (fixed codesigning certificate identity)"
security find-identity -v -p codesigning 2>/dev/null | grep -q "\"$IDENTITY\"" \
  || die "codesigning identity not found in keychain: $IDENTITY"

codesign --force --sign "$IDENTITY" --identifier "$IDENTIFIER" "$BIN" \
  || die "codesign failed for $BIN"
codesign --verify --strict "$BIN" || die "codesign verification failed: $BIN"
req="$(codesign -d -r- "$BIN" 2>&1 || true)"
case "$req" in
  *"identifier \"$IDENTIFIER\""*"certificate leaf"*|*"identifier $IDENTIFIER "*"certificate leaf"*) ;;
  *) die "signed requirement is not the stable identifier+certificate requirement: $req" ;;
esac
case "$req" in
  *cdhash*) die "refusing ad-hoc cdhash requirement: $req" ;;
esac
echo "signed: $BIN"
echo "  requirement: $(printf '%s\n' "$req" | grep 'designated =>' | head -1)"
echo "  cdhash:      $(codesign -dvvv "$BIN" 2>&1 | sed -n 's/^CDHash=//p')"
