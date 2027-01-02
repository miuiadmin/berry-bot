#!/usr/bin/env bash
# Standalone UniFFI smoke for the iOS BerryCore wrapper: builds the host
# `libberry_client_uniffi` dylib, compiles the generated Swift binding +
# `BerryCoreClient.swift` + BerryProtocol objects with the smoke harness and
# runs against the real Rust client kernel/native SQLite/presenters.
#
# Requires: cargo + swiftc (macOS/Linux host). Not part of `swift test` because
# CI's `ios.yml` package job has no Rust build.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PKG="$ROOT/ios/Packages/BerryKit"
GEN="$ROOT/rust/crates/berry-client-uniffi/generated/swift"

command -v cargo >/dev/null 2>&1 || { echo "core-ffi-smoke: cargo not found" >&2; exit 1; }
command -v swiftc >/dev/null 2>&1 || { echo "core-ffi-smoke: swiftc not found" >&2; exit 1; }

TARGET_DIR="$(cd "$ROOT/rust" && cargo metadata --no-deps --format-version 1 \
  | python3 -c 'import json,sys; print(json.load(sys.stdin)["target_directory"])')"

echo "==> cargo build -p berry-client-uniffi --lib"
(cd "$ROOT/rust" && cargo build -p berry-client-uniffi --lib >/dev/null)

LIB=""
for name in libberry_client_uniffi.dylib libberry_client_uniffi.so; do
  if [ -f "$TARGET_DIR/debug/$name" ]; then LIB="$TARGET_DIR/debug/$name"; break; fi
done
[ -n "$LIB" ] || { echo "core-ffi-smoke: host dylib not found under $TARGET_DIR/debug" >&2; exit 1; }
LIB_DIR="$(dirname "$LIB")"

echo "==> swift build --target BerryProtocol"
swift build --package-path "$PKG" --target BerryProtocol --jobs 4 >/dev/null
BIN_PATH="$(swift build --package-path "$PKG" --show-bin-path)"

TMP="$(mktemp -d "${TMPDIR:-/tmp}/berry-core-ffi-smoke.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
cp "$GEN/berry_client_uniffiFFI.h" "$TMP/berry_client_uniffiFFI.h"
cat > "$TMP/module.modulemap" <<'EOF'
module berry_client_uniffiFFI {
    header "berry_client_uniffiFFI.h"
    export *
}
EOF
cp "$ROOT/ios/scripts/core-ffi-smoke-main.swift" "$TMP/main.swift"

echo "==> swiftc compile + run smoke"
swiftc -O -module-cache-path "$TMP/module-cache" \
  -I "$BIN_PATH/Modules" -I "$TMP" \
  -L "$LIB_DIR" -lberry_client_uniffi \
  -Xlinker -rpath -Xlinker "$LIB_DIR" \
  "$GEN/berry_client_uniffi.swift" \
  "$PKG/Sources/BerryCore/BerryCoreClient.swift" \
  "$PKG/Sources/BerryCore/BerryCoreHub.swift" \
  "$PKG/Sources/BerryCore/BerryCoreNotifications.swift" \
  "$PKG/Sources/BerryCore/BerryCoreProjection.swift" \
  "$TMP/main.swift" \
  "$BIN_PATH"/BerryProtocol.build/*.o \
  -o "$TMP/smoke"
"$TMP/smoke"
