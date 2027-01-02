#!/usr/bin/env bash
# 按内容寻址缓存生成浏览器 wasm 产物（Berry 2.2 `2.2-W0-07`）。
#
# pkg/ 与 pkg.source-hash 不再进 git：源码指纹（进 wasm 的四个 crate 源码 +
# Cargo.toml/Cargo.lock）就是缓存键。构建链按当前源码指纹查本地缓存；命中则
# 直接把 pkg/ 物化到 crate 目录，未命中才编译并写入缓存。CI 用同一目录配合
# actions/cache 传递复用，保证 0 二进制入库、0 无关空刷。
#
#   bash rust/scripts/build-wasm-pkg.sh            # 重建/命中缓存并物化 pkg/
#   bash rust/scripts/build-wasm-pkg.sh --ensure   # 已有 pkg/ 且指纹一致则直接返回，否则缓存命中或重建
#   bash rust/scripts/build-wasm-pkg.sh --verify   # 不动 pkg/：按当前源码重建到临时目录，与 pkg/ 逐字节比对
#   BERRY_WASM_CACHE_DIR=/path bash rust/scripts/build-wasm-pkg.sh --ensure
#
# wasm-bindgen CLI 的版本必须与 crates/berry-client-wasm/Cargo.toml 的 pin 一致（README）；
# 需要 rustup target wasm32-unknown-unknown 与 wasm-bindgen（~/.cargo/bin）。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
RUST="$ROOT/rust"
CRATE="$RUST/crates/berry-client-wasm"
PKG="$CRATE/pkg"
STAMP="$CRATE/pkg.source-hash"
MODE=build
case "${1:-}" in
  "") MODE=build ;;
  --ensure) MODE=ensure ;;
  --verify) MODE=verify ;;
  -h|--help) sed -n '2,18p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
  *) echo "未知参数：$1" >&2; exit 2 ;;
esac
die() { echo "✗ $*" >&2; exit "${2:-5}"; }

HASH="$(bash "$ROOT/rust/scripts/check-wasm-fresh.sh" --print)"
CACHE_ROOT="${BERRY_WASM_CACHE_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/berry/wasm}"
CACHE_DIR="$CACHE_ROOT/$HASH"
STAMP_VALUE="sha256:$HASH"

pkg_complete() {
  [ -f "$PKG/berry_client_wasm_bg.wasm" ] \
    && [ -f "$PKG/berry_client_wasm.js" ] \
    && [ -f "$PKG/berry_client_wasm.d.ts" ] \
    && [ -f "$PKG/berry_client_wasm_bg.wasm.d.ts" ]
}

stamp_matches() {
  [ -f "$STAMP" ] && [ "$(tr -d '[:space:]' < "$STAMP")" = "$STAMP_VALUE" ]
}

cache_complete() {
  [ -f "$CACHE_DIR/complete" ] && [ -f "$CACHE_DIR/pkg/berry_client_wasm_bg.wasm" ]
}

materialize_from_cache() {
  cache_complete || return 1
  rm -rf "$PKG"
  mkdir -p "$PKG"
  cp -R "$CACHE_DIR/pkg/." "$PKG/"
  printf '%s\n' "$STAMP_VALUE" > "$STAMP"
  bash "$ROOT/rust/scripts/check-wasm-size.sh" >/dev/null
  return 0
}

check_size_and_fresh() {
  bash "$ROOT/rust/scripts/check-wasm-size.sh"
  bash "$ROOT/rust/scripts/check-wasm-fresh.sh"
}

if [ "$MODE" = ensure ] && pkg_complete && stamp_matches; then
  check_size_and_fresh
  exit 0
fi

if [ "$MODE" = build ] && materialize_from_cache; then
  echo "ok: [wasm-cache] 命中 $CACHE_DIR"
  check_size_and_fresh
  exit 0
fi
if [ "$MODE" = ensure ] && materialize_from_cache; then
  echo "ok: [wasm-cache] 命中 $CACHE_DIR，已物化 pkg/"
  check_size_and_fresh
  exit 0
fi

# Cache miss (or --verify): needs the wasm-bindgen CLI pinned in Cargo.toml.
PIN="$(sed -nE 's/^wasm-bindgen = "=([0-9.]+)".*/\1/p' "$CRATE/Cargo.toml" | head -1)"
BINDGEN="$(command -v wasm-bindgen || true)"
if [ -z "$BINDGEN" ] && [ -x "$HOME/.cargo/bin/wasm-bindgen" ]; then BINDGEN="$HOME/.cargo/bin/wasm-bindgen"; fi
[ -n "$BINDGEN" ] || die "找不到 wasm-bindgen（README：wasm-bindgen CLI $PIN，装在 ~/.cargo/bin）"
HAVE="$("$BINDGEN" --version | awk '{print $2}')"
[ "$HAVE" = "$PIN" ] || die "wasm-bindgen $HAVE 与 Cargo.toml 的 pin = $PIN 不一致——换回 $PIN 再重建"

cd "$RUST"
cargo build -p berry-client-wasm --target wasm32-unknown-unknown --profile wasm-release
TARGET_DIR="$(cargo metadata --format-version 1 --no-deps | python3 -c 'import json,sys; print(json.load(sys.stdin)["target_directory"])')"
WASM="$TARGET_DIR/wasm32-unknown-unknown/wasm-release/berry_client_wasm.wasm"
[ -f "$WASM" ] || die "构建后找不到 $WASM"
# W1-02/W1-07 符号预算（ContentDeserializer=0 / 无 SessionView+StateChange 反序列化 /
# 无 PushDecoder / 单 Presenter 预算）在 bindgen 前去 name 段之前核验。
bash "$ROOT/rust/scripts/check-wasm-symbols.sh" --wasm "$WASM"

if [ "$MODE" = verify ]; then
  OUT="$(mktemp -d "${TMPDIR:-/tmp}/berry-wasm-verify-XXXXXX")"
  trap 'rm -rf "$OUT"' EXIT
  "$BINDGEN" --target web --remove-name-section --remove-producers-section --out-dir "$OUT" "$WASM"
  rc=0
  for f in berry_client_wasm_bg.wasm berry_client_wasm.js berry_client_wasm.d.ts berry_client_wasm_bg.wasm.d.ts; do
    if cmp -s "$OUT/$f" "$PKG/$f"; then echo "  同 $f"; else echo "  异 $f"; rc=1; fi
  done
  if [ "$rc" = 0 ]; then echo "✔ pkg/ 与当前源码重建的结果逐字节一致"; else echo "✗ pkg/ 与当前源码重建的结果不一致（见上）"; fi
  exit "$rc"
fi

STAGE="$(mktemp -d "${TMPDIR:-/tmp}/berry-wasm-build-XXXXXX")"
trap 'rm -rf "$STAGE"' EXIT
"$BINDGEN" --target web --remove-name-section --remove-producers-section --out-dir "$STAGE" "$WASM"
for f in berry_client_wasm_bg.wasm berry_client_wasm.js berry_client_wasm.d.ts berry_client_wasm_bg.wasm.d.ts; do
  [ -f "$STAGE/$f" ] || die "wasm-bindgen 没生成 $f"
done

mkdir -p "$CACHE_ROOT"
TMP_CACHE="$(mktemp -d "$CACHE_ROOT/.tmp-XXXXXX")"
mkdir -p "$TMP_CACHE/pkg"
cp -R "$STAGE/." "$TMP_CACHE/pkg/"
: > "$TMP_CACHE/complete"
rm -rf "$CACHE_DIR"
mv "$TMP_CACHE" "$CACHE_DIR"

# 先从缓存物化并过体积/指纹门禁，再报错（若体积超限缓存不会留在 pkg/）。
rm -rf "$PKG"
mkdir -p "$PKG"
cp -R "$CACHE_DIR/pkg/." "$PKG/"
printf '%s\n' "$STAMP_VALUE" > "$STAMP"
check_size_and_fresh
echo "ok: [wasm-cache] 已构建并缓存 $CACHE_DIR"
