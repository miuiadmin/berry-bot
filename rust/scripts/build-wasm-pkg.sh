#!/usr/bin/env bash
# 重建浏览器 wasm 产物：rust/crates/berry-client-wasm/README.md「构建」的三步做成一个命令，
# 并写下产物对应的源码指纹（pkg.source-hash）——check-wasm-fresh.sh 靠它判断产物是否落后于源码
# （check.sh 与 deploy-web.sh 都过这一道）。之后把 pkg/ 与 pkg.source-hash 一起提交。
#
#   bash rust/scripts/build-wasm-pkg.sh            # 重建 pkg/，写指纹，过体积门禁
#   bash rust/scripts/build-wasm-pkg.sh --verify   # 不动 pkg/：按当前源码重建到临时目录，与 pkg/ 逐字节比对
#
# wasm-bindgen CLI 的版本必须与 crates/berry-client-wasm/Cargo.toml 的 pin 一致（README）；
# 需要 rustup target wasm32-unknown-unknown 与 wasm-bindgen（~/.cargo/bin）。
# CARGO_TARGET_DIR 照常生效；构建走哪个 cargo/rustc 也照常（PATH、RUSTC）。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
RUST="$ROOT/rust"
CRATE="$RUST/crates/berry-client-wasm"
PKG="$CRATE/pkg"
MODE=build
case "${1:-}" in
  "") MODE=build ;;
  --verify) MODE=verify ;;
  -h|--help) sed -n '2,13p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
  *) echo "未知参数：$1" >&2; exit 2 ;;
esac
die() { echo "✗ $*" >&2; exit "${2:-5}"; }

PIN="$(sed -nE 's/^wasm-bindgen = "=([0-9.]+)".*/\1/p' "$CRATE/Cargo.toml" | head -1)"
BINDGEN="$(command -v wasm-bindgen || true)"
[ -n "$BINDGEN" ] || die "找不到 wasm-bindgen（README：wasm-bindgen CLI $PIN，装在 ~/.cargo/bin）"
HAVE="$("$BINDGEN" --version | awk '{print $2}')"
[ "$HAVE" = "$PIN" ] || die "wasm-bindgen $HAVE 与 Cargo.toml 的 pin = $PIN 不一致——换回 $PIN 再重建"

cd "$RUST"
cargo build -p berry-client-wasm --target wasm32-unknown-unknown --profile wasm-release
TARGET_DIR="$(cargo metadata --format-version 1 --no-deps | python3 -c 'import json,sys; print(json.load(sys.stdin)["target_directory"])')"
WASM="$TARGET_DIR/wasm32-unknown-unknown/wasm-release/berry_client_wasm.wasm"
[ -f "$WASM" ] || die "构建后找不到 $WASM"

OUT="$PKG"
if [ "$MODE" = verify ]; then
  OUT="$(mktemp -d "${TMPDIR:-/tmp}/berry-wasm-verify-XXXXXX")"
  trap 'rm -rf "$OUT"' EXIT
fi
"$BINDGEN" --target web --remove-name-section --remove-producers-section --out-dir "$OUT" "$WASM"

if [ "$MODE" = verify ]; then
  rc=0
  for f in berry_client_wasm_bg.wasm berry_client_wasm.js berry_client_wasm.d.ts berry_client_wasm_bg.wasm.d.ts; do
    if cmp -s "$OUT/$f" "$PKG/$f"; then echo "  同 $f"; else echo "  异 $f"; rc=1; fi
  done
  if [ "$rc" = 0 ]; then echo "✔ pkg/ 与当前源码重建的结果逐字节一致"; else echo "✗ pkg/ 与当前源码重建的结果不一致（见上）"; fi
  exit "$rc"
fi

bash "$ROOT/rust/scripts/check-wasm-size.sh"
printf 'sha256:%s\n' "$(bash "$ROOT/rust/scripts/check-wasm-fresh.sh" --print)" > "$CRATE/pkg.source-hash"
bash "$ROOT/rust/scripts/check-wasm-fresh.sh"
