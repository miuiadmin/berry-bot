#!/usr/bin/env bash
# Build the host libberry_client_uniffi and run the Android JVM suites that
# drive the real Rust core/presenters through UniFFI (W3-03).
#
# Usage: bash android/scripts/test-rust-ffi.sh
# Env:   CARGO_TARGET_DIR (default: rust/target)
#        JAVA_HOME / ANDROID_HOME / ANDROID_SDK_ROOT as for any Gradle run.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"   # android/
REPO="$(cd "$ROOT/.." && pwd)"
TARGET_DIR="${CARGO_TARGET_DIR:-$REPO/rust/target}"
GRADLE_FLAGS="${GRADLE_FLAGS:---offline}"

echo "==> building host berry-client-uniffi ($TARGET_DIR)"
(cd "$REPO/rust" && CARGO_TARGET_DIR="$TARGET_DIR" cargo build -p berry-client-uniffi --lib)

echo "==> running Android JVM FFI suites"
(cd "$ROOT" && ./gradlew $GRADLE_FLAGS \
  :core:protocol:test \
  :core:uniffi:testDebugUnitTest \
  :core:data:testDebugUnitTest \
  -PberryUniffiHostLibDir="$TARGET_DIR/debug" "$@")
