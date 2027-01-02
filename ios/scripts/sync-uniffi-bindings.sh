#!/usr/bin/env bash
# Sync / freshness-check the generated UniFFI Swift binding used by BerryKit's
# `BerryCore` target from the canonical Rust generated artifact.
#
#   bash ios/scripts/sync-uniffi-bindings.sh          # copy generated swift + header
#   bash ios/scripts/sync-uniffi-bindings.sh --check  # fail when the Swift copies are stale
#
# The C modulemap is SwiftPM-specific: the generated one uses
# `_Builtin_stdbool` / `_Builtin_stdint`, which clang on Darwin rejects, so the
# committed modulemap is the Darwin-safe subset (module name / header lines
# must match the generated artifact).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
GEN="$ROOT/rust/crates/berry-client-uniffi/generated/swift"
IOS_FFI="$ROOT/ios/Packages/BerryKit/Sources/berry_client_uniffiFFI/include"
IOS_CORE="$ROOT/ios/Packages/BerryKit/Sources/BerryCore/Generated"

SWIFT_REL="berry_client_uniffi.swift"
HEADER_REL="berry_client_uniffiFFI.h"

MODE="sync"
for arg in "$@"; do
  case "$arg" in
    --check) MODE="check" ;;
    -h|--help) sed -n '2,14p' "$0"; exit 0 ;;
    *) echo "sync-uniffi-bindings.sh: unknown argument: $arg" >&2; exit 2 ;;
  esac
done

for rel in "$SWIFT_REL" "$HEADER_REL"; do
  if [ ! -f "$GEN/$rel" ]; then
    echo "sync-uniffi-bindings.sh: missing generated artifact: $GEN/$rel" >&2
    echo "run: bash rust/scripts/uniffi-bindings.sh" >&2
    exit 1
  fi
done

if [ "$MODE" = "sync" ]; then
  mkdir -p "$IOS_FFI" "$IOS_CORE"
  cp "$GEN/$SWIFT_REL" "$IOS_CORE/$SWIFT_REL"
  cp "$GEN/$HEADER_REL" "$IOS_FFI/$HEADER_REL"
  cat > "$IOS_FFI/module.modulemap" <<'EOF'
// SwiftPM Clang target module map for the generated UniFFI C header.
// Derived from rust/crates/berry-client-uniffi/generated/swift/berry_client_uniffiFFI.modulemap
// with the non-Darwin `_Builtin_stdbool` / `_Builtin_stdint` module uses dropped.
// Keep in sync with the generated Swift binding's `#if canImport(berry_client_uniffiFFI)`.
module berry_client_uniffiFFI {
    header "berry_client_uniffiFFI.h"
    export *
}
EOF
  echo "synced UniFFI Swift bindings into ios/Packages/BerryKit"
  exit 0
fi

stale=0
if ! diff -q "$GEN/$SWIFT_REL" "$IOS_CORE/$SWIFT_REL" >/dev/null 2>&1; then
  echo "STALE: ios/Packages/BerryKit/Sources/BerryCore/Generated/$SWIFT_REL differs from $GEN/$SWIFT_REL" >&2
  stale=1
fi
if ! diff -q "$GEN/$HEADER_REL" "$IOS_FFI/$HEADER_REL" >/dev/null 2>&1; then
  echo "STALE: ios/Packages/BerryKit/Sources/berry_client_uniffiFFI/include/$HEADER_REL differs from $GEN/$HEADER_REL" >&2
  stale=1
fi
if ! grep -q '^module berry_client_uniffiFFI {' "$IOS_FFI/module.modulemap" \
    || ! grep -q 'header "berry_client_uniffiFFI.h"' "$IOS_FFI/module.modulemap" \
    || grep -Eq '^[[:space:]]*use "' "$IOS_FFI/module.modulemap"; then
  echo "STALE: ios/Packages/BerryKit/Sources/berry_client_uniffiFFI/include/module.modulemap is not the Darwin-safe module" >&2
  stale=1
fi
if [ "$stale" = "1" ]; then
  echo "run: bash ios/scripts/sync-uniffi-bindings.sh" >&2
  exit 1
fi
echo "ok: iOS UniFFI Swift bindings match rust/crates/berry-client-uniffi/generated/swift"
