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
#   rust/deploy/scripts/sign-macos.sh <binary> [--identifier berry-bot]
#
# Env:
#   BERRY_MACOS_SIGN_IDENTITY      signing identity (default: berry-bot-signer)
#   BERRY_MACOS_SIGN_KEYCHAIN      keychain holding the identity (default:
#                                  ~/.berry/signing/berry-signing.keychain-db
#                                  when present, else the default search list)
#   BERRY_MACOS_SIGN_KEYCHAIN_PASSWORD  unlock password for that keychain
#                                  (default: ~/.berry/signing/keychain-pass.txt)
#   BERRY_MACOS_SIGN_IDENTIFIER    identifier embedded in the code requirement
#                                  (default: berry-bot)
set -euo pipefail

die() { echo "sign-macos: $*" >&2; exit 1; }
[ "$#" -ge 1 ] || die "usage: sign-macos.sh <binary> [--identifier <id>]"
BIN="$1"; shift
IDENTITY="${BERRY_MACOS_SIGN_IDENTITY:-berry-bot-signer}"
IDENTIFIER="${BERRY_MACOS_SIGN_IDENTIFIER:-berry-bot}"
while [ "$#" -gt 0 ]; do
  case "$1" in
    --identity) IDENTITY="${2:?}"; shift 2 ;;
    --identifier) IDENTIFIER="${2:?}"; shift 2 ;;
    --keychain) KEYCHAIN_OVERRIDE="${2:?}"; shift 2 ;;
    *) die "unknown argument: $1" ;;
  esac
done
[ -f "$BIN" ] || die "binary not found: $BIN"
[ "$(uname -s)" = "Darwin" ] || die "sign-macos.sh only runs on macOS"

KEYCHAIN="${KEYCHAIN_OVERRIDE:-${BERRY_MACOS_SIGN_KEYCHAIN:-}}"
if [ -z "$KEYCHAIN" ] && [ -f "$HOME/.berry/signing/berry-signing.keychain-db" ]; then
  KEYCHAIN="$HOME/.berry/signing/berry-signing.keychain-db"
fi
KEYCHAIN_ARGS=()
if [ -n "$KEYCHAIN" ]; then
  [ -f "$KEYCHAIN" ] || die "signing keychain not found: $KEYCHAIN"
  KC_PASS="${BERRY_MACOS_SIGN_KEYCHAIN_PASSWORD:-}"
  if [ -z "$KC_PASS" ] && [ -f "$(dirname "$KEYCHAIN")/keychain-pass.txt" ]; then
    KC_PASS="$(cat "$(dirname "$KEYCHAIN")/keychain-pass.txt")"
  fi
  if [ -n "$KC_PASS" ]; then
    security unlock-keychain -p "$KC_PASS" "$KEYCHAIN" || die "cannot unlock signing keychain: $KEYCHAIN"
  fi
  security find-identity -p codesigning "$KEYCHAIN" 2>/dev/null | grep -q "\"$IDENTITY\"" \
    || die "codesigning identity not found in keychain $KEYCHAIN: $IDENTITY"
  KEYCHAIN_ARGS=(--keychain "$KEYCHAIN")
else
  security find-identity -p codesigning 2>/dev/null | grep -q "\"$IDENTITY\"" \
    || die "codesigning identity not found in keychain: $IDENTITY"
fi

codesign --force --sign "$IDENTITY" --identifier "$IDENTIFIER" "${KEYCHAIN_ARGS[@]}" "$BIN" \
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
