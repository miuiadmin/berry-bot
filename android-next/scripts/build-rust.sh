#!/usr/bin/env bash
# Build libberry_client_uniffi.so for Android (jniLibs) and sync the Kotlin binding.
#
# Prerequisites:
#   * Rust toolchain + Android targets:
#       rustup target add aarch64-linux-android armv7-linux-androideabi \
#                         x86_64-linux-android i686-linux-android
#   * Android NDK (ANDROID_NDK_HOME, or ANDROID_HOME/ndk/<version>)
#   * cargo-ndk:  cargo install cargo-ndk   (optional — if absent the script
#     falls back to setting the NDK clang/ar env vars per target itself)
#
# Usage:
#   ./scripts/build-rust.sh                     # all 4 ABIs
#   ./scripts/build-rust.sh arm64-v8a x86_64    # subset (cargo-ndk ABI names)
#   SKIP_BINDGEN=1 ./scripts/build-rust.sh      # skip Kotlin binding sync
#   ANDROID_API_LEVEL=26 ./scripts/build-rust.sh  # NDK API level for fallback (default 26)
#
# Outputs:
#   app/src/main/jniLibs/<abi>/libberry_client_uniffi.so
#   app/src/main/java/uniffi/berry_client_uniffi/berry_client_uniffi.kt  (synced binding)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"   # android-next/
REPO="$(cd "$ROOT/.." && pwd)"
RUST_DIR="$REPO/rust"
JNI_DIR="$ROOT/app/src/main/jniLibs"
KOTLIN_OUT="$ROOT/app/src/main/java"
CRATE="berry-client-uniffi"

ABIS=("$@")
if [ "${#ABIS[@]}" -eq 0 ]; then
  ABIS=(arm64-v8a armeabi-v7a x86_64 x86)
fi

if ! command -v cargo >/dev/null 2>&1; then
  echo "error: cargo not found" >&2
  exit 1
fi
HAVE_CARGO_NDK=0
if command -v cargo-ndk >/dev/null 2>&1; then
  HAVE_CARGO_NDK=1
fi

find_host_lib() {
  local dirs=("${CARGO_TARGET_DIR:-$HOME/.cargo-target}/debug" "$RUST_DIR/target/debug")
  local name
  for dir in "${dirs[@]}"; do
    for name in libberry_client_uniffi.dylib libberry_client_uniffi.so; do
      if [ -f "$dir/$name" ]; then
        echo "$dir/$name"
        return 0
      fi
    done
  done
  return 1
}

# The generated Kotlin error class does not compile under Kotlin 2.x:
#   class Client(val `message`: String) : ClientFfiException() {
#       override val message get() = "message=${ `message` }"
#   }
# declares `message` twice. Replace with a single `override val message` (idempotent).
patch_kotlin_binding() {
  local binding="$KOTLIN_OUT/uniffi/berry_client_uniffi/berry_client_uniffi.kt"
  python3 - "$binding" <<'PY'
import pathlib, re, sys

path = pathlib.Path(sys.argv[1])
src = path.read_text()
pattern = re.compile(
    r"val `message`: kotlin\.String\s*\)\s*:\s*ClientFfiException\(\)\s*\{\s*"
    r"override val message\s*get\(\)\s*=\s*\"message=\$\{ `message` \}\"\s*\}"
)
replacement = "override val `message`: kotlin.String\n        ) : ClientFfiException()"
if pattern.search(src):
    path.write_text(pattern.sub(replacement, src, count=1))
    print("    patched ClientFfiException.Client for Kotlin 2.x")
elif "override val `message`: kotlin.String" in src:
    print("    Kotlin binding already patched")
else:
    print("    warning: ClientFfiException.Client shape changed; check Kotlin compile", file=sys.stderr)
PY
}

# 1) Sync the generated Kotlin binding from the host cdylib metadata.
if [ "${SKIP_BINDGEN:-0}" != "1" ]; then
  echo "==> syncing Kotlin binding (uniffi-bindgen)"
  HOST_LIB="$(find_host_lib || true)"
  if [ -z "$HOST_LIB" ]; then
    (cd "$RUST_DIR" && cargo build -p "$CRATE")
    HOST_LIB="$(find_host_lib || true)"
  fi
  if [ -z "$HOST_LIB" ]; then
    echo "error: host libberry_client_uniffi not found; set CARGO_TARGET_DIR and rebuild" >&2
    exit 1
  fi
  echo "    library: $HOST_LIB"
  (cd "$RUST_DIR" && cargo run -p "$CRATE" --bin uniffi-bindgen -- \
      generate --library "$HOST_LIB" --language kotlin --out-dir "$KOTLIN_OUT")
  echo "    -> $KOTLIN_OUT/uniffi/berry_client_uniffi/berry_client_uniffi.kt"
  patch_kotlin_binding
fi

# 2) Cross-compile for each ABI. cargo-ndk sets the NDK linker env per triple and
#    copies the resulting .so into the jniLibs layout (`<abi>/lib*.so`).
echo "==> building ${ABIS[*]} -> $JNI_DIR"
if [ "$HAVE_CARGO_NDK" = "1" ]; then
  NDK_ARGS=()
  for abi in "${ABIS[@]}"; do
    NDK_ARGS+=(-t "$abi")
  done
  (cd "$RUST_DIR" && cargo ndk "${NDK_ARGS[@]}" -o "$JNI_DIR" build --release -p "$CRATE")
else
  # Fallback without cargo-ndk: locate the NDK and drive the per-target env
  # vars (cc / ar / linker) ourselves. Same output layout as cargo-ndk.
  echo "    cargo-ndk not found — using manual NDK toolchain env"
  NDK="${ANDROID_NDK_HOME:-}"
  if [ -z "$NDK" ] && [ -n "${ANDROID_HOME:-}" ] && [ -d "$ANDROID_HOME/ndk" ]; then
    NDK="$(ls -d "$ANDROID_HOME"/ndk/* 2>/dev/null | sort -V | tail -1 || true)"
  fi
  if [ -z "$NDK" ] || [ ! -d "$NDK" ]; then
    echo "error: cargo-ndk not found and no Android NDK (set ANDROID_NDK_HOME or ANDROID_HOME/ndk/<version>)" >&2
    exit 1
  fi
  HOST_TAG="$(ls "$NDK/toolchains/llvm/prebuilt" 2>/dev/null | head -1)"
  TC="$NDK/toolchains/llvm/prebuilt/$HOST_TAG/bin"
  API="${ANDROID_API_LEVEL:-26}"
  TARGET_DIR="${CARGO_TARGET_DIR:-$HOME/.cargo-target}"
  for abi in "${ABIS[@]}"; do
    case "$abi" in
      arm64-v8a)   TRIPLE=aarch64-linux-android;   CC_BIN="$TC/aarch64-linux-android${API}-clang";   ENV_PFX=aarch64_linux_android ;;
      armeabi-v7a) TRIPLE=armv7-linux-androideabi; CC_BIN="$TC/armv7a-linux-androideabi${API}-clang"; ENV_PFX=armv7_linux_androideabi ;;
      x86_64)      TRIPLE=x86_64-linux-android;    CC_BIN="$TC/x86_64-linux-android${API}-clang";    ENV_PFX=x86_64_linux_android ;;
      x86)         TRIPLE=i686-linux-android;      CC_BIN="$TC/i686-linux-android${API}-clang";      ENV_PFX=i686_linux_android ;;
      *) echo "error: unknown ABI '$abi' (expected arm64-v8a | armeabi-v7a | x86_64 | x86)" >&2; exit 1 ;;
    esac
    if [ ! -x "$CC_BIN" ]; then
      echo "error: NDK clang not found: $CC_BIN" >&2
      exit 1
    fi
    ENV_TRIPLE="$(echo "$TRIPLE" | tr 'a-z-' 'A-Z_')"
    echo "    $abi ($TRIPLE, API $API)"
    (cd "$RUST_DIR" && env \
      "CC_${ENV_PFX}=$CC_BIN" \
      "CXX_${ENV_PFX}=${CC_BIN}++" \
      "AR_${ENV_PFX}=$TC/llvm-ar" \
      "RANLIB_${ENV_PFX}=$TC/llvm-ranlib" \
      "CARGO_TARGET_${ENV_TRIPLE}_LINKER=$CC_BIN" \
      cargo build --release -p "$CRATE" --target "$TRIPLE")
    SO="$TARGET_DIR/$TRIPLE/release/libberry_client_uniffi.so"
    if [ ! -f "$SO" ]; then
      SO="$RUST_DIR/target/$TRIPLE/release/libberry_client_uniffi.so"
    fi
    mkdir -p "$JNI_DIR/$abi"
    cp "$SO" "$JNI_DIR/$abi/libberry_client_uniffi.so"
    if [ -x "$TC/llvm-strip" ]; then
      "$TC/llvm-strip" --strip-unneeded "$JNI_DIR/$abi/libberry_client_uniffi.so" || true
    fi
  done
fi

echo "==> done:"
find "$JNI_DIR" -name 'libberry_client_uniffi.so' -print
