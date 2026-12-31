#!/usr/bin/env bash
# UniFFI bindings for berry-client-uniffi (Kotlin + Swift): regenerate,
# freshness-check, and compile-check the generated bindings.
#
# Usage:
#   bash rust/scripts/uniffi-bindings.sh            # regenerate generated/ + compile checks
#   bash rust/scripts/uniffi-bindings.sh --check    # fail if generated/ is stale; compile checks
#   SKIP_COMPILE=1 bash rust/scripts/uniffi-bindings.sh
#
# Compile checks:
#   * Kotlin — `kotlinc` on PATH (or $KOTLINC), with JNA + kotlinx-coroutines
#     on the classpath ($UNIFFI_KOTLIN_DEPS, colon separated, or found in the
#     Gradle cache / $UNIFFI_JNA_JAR + $UNIFFI_COROUTINES_JAR). Without a
#     compiler the check is skipped with a warning unless STRICT=1.
#   * Swift — `swiftc -typecheck` over the generated Swift file with the
#     module map in an include directory. Skipped with a warning when
#     swiftc is unavailable unless STRICT=1.
#
# The Kotlin binding is post-processed for Kotlin 2.x: the generated
# `ClientFfiException.Client` declares `message` twice (property + override);
# the patch collapses it into a single `override val message` (idempotent).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"   # rust/
CRATE="berry-client-uniffi"
GEN="$ROOT/crates/$CRATE/generated"
KOTLIN_DIR="$GEN/kotlin"
SWIFT_DIR="$GEN/swift"
KOTLIN_REL="uniffi/berry_client_uniffi/berry_client_uniffi.kt"

MODE="generate"
for arg in "$@"; do
  case "$arg" in
    --check) MODE="check" ;;
    -h|--help) sed -n '2,22p' "$0"; exit 0 ;;
    *) echo "uniffi-bindings.sh: unknown argument: $arg" >&2; exit 2 ;;
  esac
done

cd "$ROOT"

if ! command -v cargo >/dev/null 2>&1; then
  echo "uniffi-bindings.sh: cargo not found" >&2
  exit 1
fi

patch_kotlin() {
  python3 - "$1" <<'PY'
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

host_lib() {
  local dir="${CARGO_TARGET_DIR:-$ROOT/target}/debug"
  for name in libberry_client_uniffi.dylib libberry_client_uniffi.so libberry_client_uniffi.dll; do
    if [ -f "$dir/$name" ]; then
      echo "$dir/$name"
      return 0
    fi
  done
  return 1
}

echo "==> building host library ($CRATE)"
cargo build -p "$CRATE" --lib
LIB="$(host_lib || true)"
if [ -z "$LIB" ]; then
  echo "uniffi-bindings.sh: host libberry_client_uniffi not found in ${CARGO_TARGET_DIR:-$ROOT/target}/debug" >&2
  exit 1
fi
echo "    library: $LIB"

generate_into() {
  local kotlin_out="$1" swift_out="$2"
  mkdir -p "$kotlin_out" "$swift_out"
  cargo run -q -p "$CRATE" --bin uniffi-bindgen -- \
    generate --library "$LIB" --language kotlin --out-dir "$kotlin_out" >/dev/null 2>&1
  cargo run -q -p "$CRATE" --bin uniffi-bindgen -- \
    generate --library "$LIB" --language swift --out-dir "$swift_out" >/dev/null 2>&1
  patch_kotlin "$kotlin_out/$KOTLIN_REL"
}

if [ "$MODE" = "check" ]; then
  TMP="$(mktemp -d)"
  trap 'rm -rf "$TMP"' EXIT
  generate_into "$TMP/kotlin" "$TMP/swift"
  stale=0
  for rel in "$KOTLIN_REL" "berry_client_uniffi.swift" "berry_client_uniffiFFI.h" "berry_client_uniffiFFI.modulemap"; do
    if [[ "$rel" == *.kt ]]; then
      committed="$KOTLIN_DIR/$rel"; fresh="$TMP/kotlin/$rel"
    else
      committed="$SWIFT_DIR/$rel"; fresh="$TMP/swift/$rel"
    fi
    if [ ! -f "$committed" ]; then
      echo "    MISSING: $committed" >&2
      stale=1
    elif ! diff -q "$committed" "$fresh" >/dev/null 2>&1; then
      echo "    STALE: $committed differs from fresh bindgen output" >&2
      stale=1
    fi
  done
  if [ "$stale" = "1" ]; then
    echo "uniffi-bindings.sh: generated bindings are stale; run: bash rust/scripts/uniffi-bindings.sh" >&2
    exit 1
  fi
  echo "    bindings are fresh"
else
  echo "==> generating Kotlin + Swift bindings"
  generate_into "$KOTLIN_DIR" "$SWIFT_DIR"
  echo "    -> $KOTLIN_DIR/$KOTLIN_REL"
  echo "    -> $SWIFT_DIR/berry_client_uniffi.swift"
fi

if [ "${SKIP_COMPILE:-0}" = "1" ]; then
  echo "==> compile checks skipped (SKIP_COMPILE=1)"
  exit 0
fi

# ---------------------------------------------------------------------------
# Kotlin compile check
# ---------------------------------------------------------------------------
find_in_gradle() {
  local pattern="$1"
  ls $HOME/.gradle/caches/modules-2/files-2.1/$pattern 2>/dev/null | sort -V | tail -1 || true
}

kotlinc_bin="${KOTLINC:-$(command -v kotlinc || true)}"
deps="${UNIFFI_KOTLIN_DEPS:-}"
jna="${UNIFFI_JNA_JAR:-}"
coroutines="${UNIFFI_COROUTINES_JAR:-}"
if [ -z "$jna" ]; then
  jna="$(find_in_gradle 'net.java.dev.jna/jna/5.14.0/*/jna-5.14.0.jar')"
fi
if [ -z "$jna" ]; then
  jna="$(ls $HOME/.gradle/caches/*/transforms/*/transformed/jna-5.14.0-runtime.jar 2>/dev/null | head -1 || true)"
fi
if [ -z "$coroutines" ]; then
  coroutines="$(find_in_gradle 'org.jetbrains.kotlinx/kotlinx-coroutines-core-jvm/1.10.2/*/kotlinx-coroutines-core-jvm-1.10.2.jar')"
fi

kotlin_compiled=0
if [ -n "$kotlinc_bin" ] && [ -x "$kotlinc_bin" ]; then
  if [ -z "$deps" ]; then
    deps="$jna:$coroutines"
  fi
  echo "==> kotlinc type-check ($kotlinc_bin)"
  if [ -z "$jna" ] && [ -z "$coroutines" ] && [ -z "${UNIFFI_KOTLIN_DEPS:-}" ]; then
    echo "    warning: JNA / kotlinx-coroutines jars not found; set UNIFFI_KOTLIN_DEPS" >&2
  fi
  OUT="$(mktemp -d)"
  if ! "$kotlinc_bin" -no-reflect -classpath "$deps" -d "$OUT" "$KOTLIN_DIR/$KOTLIN_REL" 2>&1 | tail -20; then
    echo "uniffi-bindings.sh: kotlinc failed on the generated Kotlin binding" >&2
    rm -rf "$OUT"
    exit 1
  fi
  if [ -z "$(find "$OUT" -name '*.class' -print -quit)" ]; then
    echo "uniffi-bindings.sh: kotlinc produced no classes (compile failed)" >&2
    rm -rf "$OUT"
    exit 1
  fi
  rm -rf "$OUT"
  echo "    kotlin binding compiles"
  kotlin_compiled=1
fi

if [ "$kotlin_compiled" = "0" ]; then
  # Local fallback: the Kotlin compiler embedded in the Gradle cache.
  KC="${KOTLIN_COMPILER_JAR:-$(find_in_gradle 'org.jetbrains.kotlin/kotlin-compiler-embeddable/2.1.21/*/kotlin-compiler-embeddable-2.1.21.jar')}"
  STD="$(find_in_gradle 'org.jetbrains.kotlin/kotlin-stdlib/2.1.21/*/kotlin-stdlib-2.1.21.jar')"
  SCRIPT_RT="$(find_in_gradle 'org.jetbrains.kotlin/kotlin-script-runtime/2.1.21/*/kotlin-script-runtime-2.1.21.jar')"
  TROVE="$(find_in_gradle 'org.jetbrains.intellij.deps/trove4j/*/*/trove4j-*.jar')"
  DAEMON="$(find_in_gradle 'org.jetbrains.kotlin/kotlin-daemon-embeddable/2.1.21/*/kotlin-daemon-embeddable-2.1.21.jar')"
  ANN="$(find_in_gradle 'org.jetbrains/annotations/*/*/annotations-*.jar')"
  JAVA_BIN="${JAVA_HOME:+$JAVA_HOME/bin/}java"
  if [ -n "$KC" ] && [ -n "$STD" ] && command -v "$JAVA_BIN" >/dev/null 2>&1; then
    echo "==> Kotlin type-check (embedded compiler: $(basename "$KC"))"
    deps="$STD:$jna:$coroutines:$ANN"
    OUT="$(mktemp -d)"
    if ! "$JAVA_BIN" -cp "$KC:$STD:$deps:$SCRIPT_RT:$TROVE:$DAEMON:$ANN" \
        org.jetbrains.kotlin.cli.jvm.K2JVMCompiler -no-stdlib -no-reflect \
        -classpath "$deps" -d "$OUT" "$KOTLIN_DIR/$KOTLIN_REL" 2>&1 | tail -20; then
      echo "uniffi-bindings.sh: embedded kotlinc failed on the generated Kotlin binding" >&2
      rm -rf "$OUT"
      exit 1
    fi
    if [ -z "$(find "$OUT" -name '*.class' -print -quit)" ]; then
      echo "uniffi-bindings.sh: embedded kotlinc produced no classes (compile failed)" >&2
      rm -rf "$OUT"
      exit 1
    fi
    rm -rf "$OUT"
    echo "    kotlin binding compiles"
    kotlin_compiled=1
  fi
fi

if [ "$kotlin_compiled" = "0" ]; then
  if [ "${STRICT:-0}" = "1" ]; then
    echo "uniffi-bindings.sh: kotlinc not found and STRICT=1" >&2
    exit 1
  fi
  echo "==> kotlinc not found; skipping Kotlin compile check (set KOTLINC or STRICT=1 to require)"
fi

# ---------------------------------------------------------------------------
# Swift type-check
# ---------------------------------------------------------------------------
if command -v swiftc >/dev/null 2>&1; then
  echo "==> swiftc type-check"
  TMP_SWIFT="$(mktemp -d)"
  cp "$SWIFT_DIR/berry_client_uniffiFFI.modulemap" "$TMP_SWIFT/module.modulemap"
  cp "$SWIFT_DIR/berry_client_uniffiFFI.h" "$TMP_SWIFT/berry_client_uniffiFFI.h"
  if ! swiftc -typecheck -I "$TMP_SWIFT" -module-cache-path "$TMP_SWIFT/module-cache" \
      "$SWIFT_DIR/berry_client_uniffi.swift" 2>&1 | tail -20; then
    echo "uniffi-bindings.sh: swiftc failed on the generated Swift binding" >&2
    rm -rf "$TMP_SWIFT"
    exit 1
  fi
  rm -rf "$TMP_SWIFT"
  echo "    swift binding type-checks"
else
  if [ "${STRICT:-0}" = "1" ]; then
    echo "uniffi-bindings.sh: swiftc not found and STRICT=1" >&2
    exit 1
  fi
  echo "==> swiftc not found; skipping Swift compile check"
fi

echo "==> ok"
