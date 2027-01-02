#!/usr/bin/env bash
# Build `BerryClientUniffi.xcframework` for iOS (device arm64 + simulator
# arm64/x86_64 + Mac Catalyst arm64/x86_64).
#
# Berry 2.2 `2.2-W2-05` / `2.2-W3-04`: runs on a macOS host with full Xcode
# (`xcodebuild`) and the five iOS Rust targets installed:
#   aarch64-apple-ios          (iOS device, arm64)
#   aarch64-apple-ios-sim      (iOS simulator, arm64)
#   x86_64-apple-ios           (iOS simulator, x86_64)
#   aarch64-apple-ios-macabi   (Mac Catalyst, arm64)
#   x86_64-apple-ios-macabi    (Mac Catalyst, x86_64)
#
# Usage:
#   bash rust/scripts/build-uniffi-xcframework.sh
#   bash rust/scripts/build-uniffi-xcframework.sh --ensure  # skip if already built
#
# Environment:
#   CARGO_TARGET_DIR               cargo target dir (default: rust/target)
#   BERRY_UNIFFI_XCFRAMEWORK_OUT   output path (default: $CARGO_TARGET_DIR/BerryClientUniffi.xcframework)
#
# Strict gates (fail fast; never leave a partial framework):
#   * macOS host; cargo / rustup / xcodebuild / lipo / libtool / nm usable;
#   * the three Rust iOS targets are installed;
#   * each `libberry_client_uniffi.a` exists, is non-empty and carries the
#     expected architecture (device: arm64 only; simulator merged: arm64 + x86_64);
#   * the generated UniFFI header and the Darwin modulemap exist and end up
#     inside both slices;
#   * the xcframework has Info.plist + both slices with the UniFFI symbols.
set -euo pipefail

fail() {
    echo "build-uniffi-xcframework.sh: $*" >&2
    exit 1
}

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)" # rust/
REPO_ROOT="$(cd "$ROOT/.." && pwd)"
CRATE="berry-client-uniffi"
LIB_NAME="libberry_client_uniffi.a"
XCFRAMEWORK="BerryClientUniffi.xcframework"
DEVICE_TARGET="aarch64-apple-ios"
SIM_ARM_TARGET="aarch64-apple-ios-sim"
SIM_X86_TARGET="x86_64-apple-ios"
CAT_ARM_TARGET="aarch64-apple-ios-macabi"
CAT_X86_TARGET="x86_64-apple-ios-macabi"
TARGETS=("$DEVICE_TARGET" "$SIM_ARM_TARGET" "$SIM_X86_TARGET" "$CAT_ARM_TARGET" "$CAT_X86_TARGET")
EXPORTED_SYMBOL="uniffi_berry_client_uniffi_fn_constructor_berryclientffi_open"
ENSURE_ONLY=0
for arg in "$@"; do
    case "$arg" in
        --ensure) ENSURE_ONLY=1 ;;
        -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
        *) fail "unknown argument: $arg" ;;
    esac
done

HEADER="$ROOT/crates/$CRATE/generated/swift/berry_client_uniffiFFI.h"
MODULEMAP="$REPO_ROOT/ios/Packages/BerryKit/Sources/berry_client_uniffiFFI/include/module.modulemap"

TARGET_DIR="${CARGO_TARGET_DIR:-$ROOT/target}"
if [[ "$TARGET_DIR" != /* ]]; then
    TARGET_DIR="$ROOT/$TARGET_DIR"
fi
OUT="${BERRY_UNIFFI_XCFRAMEWORK_OUT:-$TARGET_DIR/$XCFRAMEWORK}"
if [[ "$OUT" != /* ]]; then
    OUT="$ROOT/$OUT"
fi

if [ "$ENSURE_ONLY" = "1" ] && [ -f "$OUT/Info.plist" ] \
    && [ -f "$OUT/ios-arm64/$LIB_NAME" ] \
    && [ -f "$OUT/ios-arm64_x86_64-simulator/$LIB_NAME" ] \
    && [ -f "$OUT/ios-arm64_x86_64-maccatalyst/$LIB_NAME" ]; then
    echo "==> up to date: $OUT"
    exit 0
fi

[ "$(uname -s)" = "Darwin" ] || fail "macOS (Darwin) host required, got $(uname -s)"
for cmd in cargo rustup xcodebuild lipo libtool nm; do
    command -v "$cmd" >/dev/null 2>&1 || fail "required tool not found on PATH: $cmd"
done
xcodebuild -version >/dev/null 2>&1 || fail "xcodebuild is not usable (a full Xcode install is required)"

installed="$(rustup target list --installed 2>/dev/null)" || fail "rustup target list --installed failed"
for target in "${TARGETS[@]}"; do
    if ! grep -qxF "$target" <<<"$installed"; then
        fail "Rust target $target is not installed; run: rustup target add ${TARGETS[*]}"
    fi
done

[ -s "$HEADER" ] || fail "missing generated header: $HEADER (run bash rust/scripts/uniffi-bindings.sh)"
[ -s "$MODULEMAP" ] || fail "missing Darwin modulemap: $MODULEMAP"

cd "$ROOT"
for target in "${TARGETS[@]}"; do
    echo "==> cargo build --locked -p $CRATE --release --target $target"
    cargo build --locked -p "$CRATE" --release --target "$target"
    lib="$TARGET_DIR/$target/release/$LIB_NAME"
    [ -f "$lib" ] || fail "missing staticlib after build: $lib"
    [ -s "$lib" ] || fail "staticlib is empty: $lib"
done

DEVICE_LIB="$TARGET_DIR/$DEVICE_TARGET/release/$LIB_NAME"
SIM_ARM_LIB="$TARGET_DIR/$SIM_ARM_TARGET/release/$LIB_NAME"
SIM_X86_LIB="$TARGET_DIR/$SIM_X86_TARGET/release/$LIB_NAME"
CAT_ARM_LIB="$TARGET_DIR/$CAT_ARM_TARGET/release/$LIB_NAME"
CAT_X86_LIB="$TARGET_DIR/$CAT_X86_TARGET/release/$LIB_NAME"

DEVICE_ARCHS="$(lipo -archs "$DEVICE_LIB")"
case " $DEVICE_ARCHS " in
    *" arm64 "*) ;;
    *) fail "device staticlib must contain arm64, got: '$DEVICE_ARCHS'" ;;
esac
case " $DEVICE_ARCHS " in
    *" x86_64 "*) fail "device staticlib unexpectedly contains x86_64: '$DEVICE_ARCHS'" ;;
esac

WORK="$(mktemp -d "${TMPDIR:-/tmp}/berry-uniffi-xcframework.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$WORK/sim" "$WORK/catalyst" "$WORK/headers"

SIM_LIB="$WORK/sim/$LIB_NAME"
libtool -static -o "$SIM_LIB" "$SIM_ARM_LIB" "$SIM_X86_LIB"
[ -s "$SIM_LIB" ] || fail "merged simulator staticlib is missing or empty: $SIM_LIB"
SIM_ARCHS="$(lipo -archs "$SIM_LIB")"
for arch in arm64 x86_64; do
    case " $SIM_ARCHS " in
        *" $arch "*) ;;
        *) fail "merged simulator staticlib must contain $arch, got: '$SIM_ARCHS'" ;;
    esac
done

CAT_LIB="$WORK/catalyst/$LIB_NAME"
libtool -static -o "$CAT_LIB" "$CAT_ARM_LIB" "$CAT_X86_LIB"
[ -s "$CAT_LIB" ] || fail "merged Catalyst staticlib is missing or empty: $CAT_LIB"
CAT_ARCHS="$(lipo -archs "$CAT_LIB")"
for arch in arm64 x86_64; do
    case " $CAT_ARCHS " in
        *" $arch "*) ;;
        *) fail "merged Catalyst staticlib must contain $arch, got: '$CAT_ARCHS'" ;;
    esac
done

cp "$HEADER" "$WORK/headers/berry_client_uniffiFFI.h"
cp "$MODULEMAP" "$WORK/headers/module.modulemap"

BUILD_OUT="$WORK/$XCFRAMEWORK"
echo "==> xcodebuild -create-xcframework -> $BUILD_OUT"
xcodebuild -create-xcframework \
    -library "$DEVICE_LIB" -headers "$WORK/headers" \
    -library "$SIM_LIB" -headers "$WORK/headers" \
    -library "$CAT_LIB" -headers "$WORK/headers" \
    -output "$BUILD_OUT"

[ -d "$BUILD_OUT" ] || fail "xcodebuild did not create $BUILD_OUT"
[ -s "$BUILD_OUT/Info.plist" ] || fail "xcframework is missing Info.plist: $BUILD_OUT"

verify_slice() {
    local slice="$1"
    shift
    local slice_dir="$BUILD_OUT/$slice"
    local lib_path="$slice_dir/$LIB_NAME"
    [ -f "$lib_path" ] || fail "missing slice library: $lib_path"
    [ -s "$lib_path" ] || fail "slice library is empty: $lib_path"
    [ -s "$slice_dir/Headers/berry_client_uniffiFFI.h" ] || fail "missing header in slice $slice"
    [ -s "$slice_dir/Headers/module.modulemap" ] || fail "missing modulemap in slice $slice"
    local archs
    archs="$(lipo -archs "$lib_path")"
    for expected in "$@"; do
        case " $archs " in
            *" $expected "*) ;;
            *) fail "slice $slice missing architecture $expected, got: '$archs'" ;;
        esac
    done
    nm -g "$lib_path" >"$WORK/symbols.txt" 2>/dev/null || fail "nm failed on slice $slice"
    grep -q "$EXPORTED_SYMBOL" "$WORK/symbols.txt" \
        || fail "slice $slice does not export $EXPORTED_SYMBOL"
    echo "    slice $slice: archs=$archs"
}

verify_slice "ios-arm64" arm64
verify_slice "ios-arm64_x86_64-simulator" arm64 x86_64
verify_slice "ios-arm64_x86_64-maccatalyst" arm64 x86_64

mkdir -p "$(dirname "$OUT")"
rm -rf "$OUT"
mv "$BUILD_OUT" "$OUT"
echo "==> ok: $OUT"
