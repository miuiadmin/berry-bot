#!/usr/bin/env bash
# 构建 Berry Rust 发布产物（release 二进制 + web-next 静态包）
#
# 用法：
#   bash rust/deploy/scripts/build-release.sh [选项]
# 选项：
#   --host            仅构建本机平台（默认）
#   --linux-x64       交叉构建 x86_64-unknown-linux-musl（需 cargo-zigbuild + zig）
#   --linux-arm64     交叉构建 aarch64-unknown-linux-musl
#   --all             本机 + 两个 Linux musl 目标
#   --out <dir>       输出目录（默认 rust/dist）
#   --no-web          不打 web 包
#   --skip-build      不编译，只收集已存在的产物
#   --allow-dirty     工作树有未提交改动也照常构建（默认拒绝；线上构建只从提交过的 tip 出）
#   -h, --help
# 环境变量：
#   BERRY_BUILD_ALLOW_DIRTY=1  等同于 --allow-dirty
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUST_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
REPO_DIR="$(cd "$RUST_DIR/.." && pwd)"
# 构建标签（提交的短哈希）编进 runner：hub 和页面据此认出机器上跑的是哪一次构建；
# 可用环境变量 BERRY_BUILD_LABEL 覆盖。
export BERRY_BUILD_LABEL="${BERRY_BUILD_LABEL:-$(cd "$RUST_DIR" && git rev-parse --short HEAD 2>/dev/null || true)}"
[ -n "$BERRY_BUILD_LABEL" ] || export BERRY_BUILD_LABEL=unknown
export BERRY_BUILD_GIT_SHA="${BERRY_BUILD_GIT_SHA:-$BERRY_BUILD_LABEL}"
export BERRY_BUILD_NUMBER="${BERRY_BUILD_NUMBER:-$(cd "$REPO_DIR" && git rev-list --count HEAD 2>/dev/null || true)}"
export BERRY_BUILD_DATE="${BERRY_BUILD_DATE:-$(date -u +%Y-%m-%dT%H:%M:%SZ)}"
export BERRY_BUILD_CHANNEL="${BERRY_BUILD_CHANNEL:-prod}"
OUT_DIR="$RUST_DIR/dist"
sha_cmd() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$@"; else shasum -a 256 "$@"; fi; }
BUILD_HOST=0; BUILD_X64=0; BUILD_ARM64=0; WANT_ANY=0
BUILD_WEB=0; SKIP_BUILD=0; ALLOW_DIRTY="${BERRY_BUILD_ALLOW_DIRTY:-0}"

while [ $# -gt 0 ]; do
  case "$1" in
    --host) BUILD_HOST=1; WANT_ANY=1; shift ;;
    --linux|--linux-x64) BUILD_X64=1; WANT_ANY=1; shift ;;
    --linux-arm64) BUILD_ARM64=1; WANT_ANY=1; shift ;;
    --all) BUILD_HOST=1; BUILD_X64=1; BUILD_ARM64=1; WANT_ANY=1; shift ;;
    --out) OUT_DIR="${2:?}"; shift 2 ;;
    --out=*) OUT_DIR="${1#*=}"; shift ;;
    --no-web) BUILD_WEB=0; shift ;;
    --skip-build) SKIP_BUILD=1; shift ;;
    --allow-dirty) ALLOW_DIRTY=1; shift ;;
    -h|--help) sed -n '2,20p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "未知参数：$1" >&2; exit 2 ;;
  esac
done
[ "$WANT_ANY" = "0" ] && BUILD_HOST=1

case "$ALLOW_DIRTY" in
  1|true|TRUE|yes|YES) ;;
  *)
    DIRTY="$(git -C "$REPO_DIR" status --short -- rust 2>/dev/null || true)"
    if [ -n "$DIRTY" ]; then
      echo "✗ 工作树有未提交的改动（rust/），默认拒绝构建：发布产物必须来自提交过的 tip。" >&2
      echo "$DIRTY" | head -20 >&2
      echo "  把改动提交/收走，或确实只是本地冒烟时加 --allow-dirty（或 BERRY_BUILD_ALLOW_DIRTY=1）。" >&2
      exit 4
    fi
    ;;
esac

HOST_TARGET="$(rustc -vV | awk '/^host:/{print $2}')"
TARGET_DIR="$(cd "$RUST_DIR" && cargo metadata --no-deps --format-version 1 | python3 -c 'import sys,json; print(json.load(sys.stdin)["target_directory"])')"
mkdir -p "$OUT_DIR"

copy_bins() {
  local src_dir="$1" dest_dir="$2" label="$3"
  mkdir -p "$dest_dir"
  local found=0
  for b in berry-bot berry-hub berry-runner berry-importer berry berry-shim; do
    if [ -x "$src_dir/$b" ]; then
      cp "$src_dir/$b" "$dest_dir/$b"
      chmod +x "$dest_dir/$b"
      found=$((found+1))
    else
      echo "  ⚠ 缺少 $src_dir/$b" >&2
    fi
  done
  [ "$found" -gt 0 ] || return 1
  ( cd "$dest_dir" && for b in berry-bot berry-hub berry-runner berry-importer berry berry-shim; do
      [ -f "$b" ] && sha_cmd "$b"
    done > SHA256SUMS )
  echo "  → $dest_dir ($(du -sh "$dest_dir" | awk '{print $1}'))"
}

build_host() {
  local dest="$OUT_DIR/host-$HOST_TARGET"
  if [ "$SKIP_BUILD" != "1" ]; then
    echo "== 构建本机 release ($HOST_TARGET) =="
    (cd "$RUST_DIR" && cargo build --locked --release -p berry-bot -p berry-hub -p berry-runner -p berry-importer -p berry-cli -p berry-shim --bins)
  fi
  if [ "$(uname -s)" = "Darwin" ] && [ -n "${BERRY_MACOS_SIGN_IDENTITY:-}" ] && [ -x "$RUST_DIR/deploy/scripts/sign-macos.sh" ]; then
    for b in berry-bot berry-runner berry berry-shim; do
      [ -f "$TARGET_DIR/release/$b" ] && bash "$RUST_DIR/deploy/scripts/sign-macos.sh" "$TARGET_DIR/release/$b"
    done
  fi
  copy_bins "$TARGET_DIR/release" "$dest" "host"
}

build_cross() {
  local triple="$1" name="$2"
  local dest="$OUT_DIR/$name"
  if ! command -v cargo-zigbuild >/dev/null 2>&1; then
    echo "✗ 缺少 cargo-zigbuild（cargo install cargo-zigbuild；并安装 zig）" >&2
    return 1
  fi
  if [ "$SKIP_BUILD" != "1" ]; then
    echo "== 交叉构建 release ($triple) =="
    (cd "$RUST_DIR" && cargo zigbuild --locked --release --target "$triple" -p berry-bot -p berry-hub -p berry-runner -p berry-importer -p berry-cli -p berry-shim --bins)
  fi
  copy_bins "$TARGET_DIR/$triple/release" "$dest" "$name"
}

build_web() {
  echo "note: web-next/ 已在 Berry 2.1 移除；生产 Web 构建与换装请使用 rust/deploy/scripts/deploy-web.sh。"
}

[ "$BUILD_HOST" = "1" ] && build_host
[ "$BUILD_X64" = "1" ] && build_cross "x86_64-unknown-linux-musl" "linux-x64"
[ "$BUILD_ARM64" = "1" ] && build_cross "aarch64-unknown-linux-musl" "linux-arm64"
[ "$BUILD_WEB" = "1" ] && build_web

echo "✔ 产物目录：$OUT_DIR"
ls -1 "$OUT_DIR"
