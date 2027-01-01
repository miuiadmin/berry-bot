#!/usr/bin/env bash
# 把旧 Web 壳（web/）换成分支 tip 的构建——与 deploy-hub.sh 同一套规矩，多个会话并行开发时用。
#
#   1. 只从 refs/heads/rust-rewrite 的当前 tip 开干净工作树构建；主工作树里 web/、shared/ 有未提交的改动就不部署
#      （线上只能来自提交过的 tip；shared/ 经 node_modules 里的 workspace 链接取自主工作树）；
#   2. 记下构建前线上的入口文件名（assets/index-<hash>.js），主机侧换装时线上入口必须还是它，否则不换——
#      这中间有人部署过，再换就是把别人的上线顶掉（2026-12-28 03:40 这样丢过一次修复）；
#   3. 主机侧 host/web-swap.sh：换目录 → 经 nginx 核对（首页引用新入口、入口文件 200、404.html）→ 不过就回滚 → 台账；
#   4. wasm 产物（crates/berry-client-wasm/pkg/，提交在仓库里、部署不重建）须与提交的源码同步（check-wasm-fresh.sh）：
#      不过就先 bash rust/scripts/build-wasm-pkg.sh 重建，把 pkg/ 与 pkg.source-hash 一起提交，再部署。
#
# 用法：
#   bash rust/deploy/scripts/deploy-web.sh [选项]
# 选项：
#   --label <标签>     回滚件与台账用的名字（默认 tip 的短哈希）
#   --build-only       只构建，不部署
#   --skip-typecheck   跳过 tsc --noEmit（只跑 vite build）
#   --allow-stale      构建期间 tip 动了也照常部署
#   -h, --help
# 已打开的页面由 service worker 自己更新到新壳（1d26a1d5 起），不需要用户刷新。
set -euo pipefail
export PATH="${CARGO_HOME:-$HOME/.cargo}/bin:/opt/homebrew/bin:$PATH"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUST_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
REPO_DIR="$(cd "$RUST_DIR/.." && pwd)"
# shellcheck source=lib/hub-ssh.sh
. "$SCRIPT_DIR/lib/hub-ssh.sh"

LABEL=; BUILD_ONLY=0; ALLOW_STALE=0; SKIP_TYPECHECK=0
while [ $# -gt 0 ]; do
  case "$1" in
    --label) LABEL="${2:?}"; shift 2 ;;
    --build-only) BUILD_ONLY=1; shift ;;
    --skip-typecheck) SKIP_TYPECHECK=1; shift ;;
    --allow-stale) ALLOW_STALE=1; shift ;;
    -h|--help) sed -n '2,21p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "未知参数：$1" >&2; exit 2 ;;
  esac
done
die() { echo "✗ $*" >&2; exit "${2:-5}"; }
entry_of() { grep -oE 'assets/index-[A-Za-z0-9_-]+\.js' "$1" | head -1; }   # 与主机侧 web-swap.sh 同一种写法：站点根下的相对路径

TIP=$(hub_tip "$REPO_DIR") || die "在 $REPO_DIR 里找不到分支 rust-rewrite"
[ -n "$LABEL" ] || LABEL=$(git -C "$REPO_DIR" rev-parse --short "$TIP")
STAMP=$(date +%Y%m%d-%H%M%S)
OUT=$(mktemp -d "${TMPDIR:-/tmp}/berry-webdeploy-$LABEL-XXXXXX")
WT=/tmp/berry-wt-webdeploy-$$-$LABEL
cleanup() { git -C "$REPO_DIR" worktree remove --force "$WT" >/dev/null 2>&1 || true; hub_ssh_close; }
trap cleanup EXIT

DIRTY=$(git -C "$REPO_DIR" status --short -- VERSION web shared)
[ -z "$DIRTY" ] || die "主工作树的 VERSION/web/shared 有未提交的改动——线上只能来自提交过的 tip，先提交或收走再部署：
$DIRTY"
[ -d "$REPO_DIR/web/node_modules" ] || die "主工作树里没有 web/node_modules（先在 $REPO_DIR 跑 bun install）"

hub_ssh_setup
EXPECT_ENTRY=$("${HUB_SSH[@]}" "grep -oE 'assets/index-[A-Za-z0-9_-]+\.js' /opt/berry/web/index.html | head -1")
echo "== tip：$TIP（$LABEL）；线上入口：${EXPECT_ENTRY:-<读不到>}"

echo "== 构建 web（工作树 $WT）"
git -C "$REPO_DIR" worktree add --detach "$WT" "$TIP" >/dev/null 2>&1 || die "开工作树失败：$WT"
bash "$WT/rust/scripts/check-wasm-fresh.sh" || die "browser wasm 产物与它的源码不同步（pkg/ 落后或超前于提交的源码）：bash rust/scripts/build-wasm-pkg.sh 重建，把 pkg/ 与 pkg.source-hash 一起提交，再部署——2026-12-30 手机 localStorage 被旧 wasm 写满、消息发不出去，就是从这里发出去的"
bash "$WT/rust/scripts/check-wasm-size.sh" || die "browser wasm 产物未通过 D10 体积门禁（见 rust/scripts/check-wasm-size.sh）"
ln -s "$REPO_DIR/web/node_modules" "$WT/web/node_modules"
WEB_BUILD_NUMBER=$(git -C "$WT" rev-list --count HEAD 2>/dev/null || true)
WEB_BUILD_DATE=$(date -u +%Y-%m-%dT%H:%M:%SZ)
build() { ( cd "$WT/web" && { [ "$SKIP_TYPECHECK" = 1 ] || ./node_modules/.bin/tsc --noEmit; } && BERRY_BUILD_NUMBER="$WEB_BUILD_NUMBER" BERRY_BUILD_GIT_SHA="$LABEL" BERRY_BUILD_DATE="$WEB_BUILD_DATE" BERRY_BUILD_CHANNEL=prod VITE_BERRY_CORE_MODE=rust ./node_modules/.bin/vite build ); }
if ! build > "$OUT/build.log" 2>&1; then tail -40 "$OUT/build.log"; die "构建失败（完整日志 $OUT/build.log）"; fi
grep -E 'dist/index-[A-Za-z0-9_-]+\.js' "$OUT/build.log" | sed 's/^/  /' || true
cp "$WT/web/dist/index.html" "$WT/web/dist/404.html"
NEW_ENTRY=$(entry_of "$WT/web/dist/index.html")
[ -n "$NEW_ENTRY" ] || { tail -20 "$OUT/build.log"; die "产物 index.html 里找不到入口脚本"; }
rm -f "$WT/web/node_modules"   # 工作树里只留这一条链接，先拿掉再删工作树
if [ "$BUILD_ONLY" = 1 ]; then
  rm -rf "$OUT/dist"; cp -R "$WT/web/dist" "$OUT/dist"
  echo "✔ 只构建：$OUT/dist（入口 $NEW_ENTRY）"; trap - EXIT; cleanup; exit 0
fi

NOW_TIP=$(hub_tip "$REPO_DIR")
if [ "$NOW_TIP" != "$TIP" ]; then
  [ "$ALLOW_STALE" = 1 ] || die "构建期间分支 tip 动了（$TIP → $NOW_TIP）：重新运行，从新的 tip 构建"
  echo "  ⚠ 分支 tip 已是 $NOW_TIP，按 --allow-stale 仍部署 $TIP"
fi

STAGE="/root/berry-stage/web-$LABEL-$STAMP"
echo "== 上传到 $STAGE 并换装"
hub_tar_to "$WT/web/dist" "$STAGE/dist"
mkdir -p "$OUT/ws"; cp "$SCRIPT_DIR/host/web-swap.sh" "$SCRIPT_DIR/host/hub-prune.sh" "$OUT/ws/"
hub_tar_to "$OUT/ws" "$STAGE/host"
set +e
"${HUB_SSH[@]}" "bash '$STAGE/host/web-swap.sh' --dir '$STAGE/dist' --label '$LABEL' --commit '$TIP' --expect-entry '$EXPECT_ENTRY'"
rc=$?
set -e
"${HUB_SSH[@]}" "rm -rf '$STAGE'" >/dev/null 2>&1 || true
case "$rc" in
  0) rm -rf "$OUT" ;;
  1) echo "✗ 新的 Web 没通过核对，已回滚。修好后重新运行。" ;;
  3) echo "✗ 没有换：线上入口在构建期间变了，重新运行（从新的 tip 构建）。" ;;
  *) echo "✗ 退出码 $rc，需要人看主机：ls -d /opt/berry/web*" ;;
esac
exit "$rc"
