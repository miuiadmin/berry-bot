#!/usr/bin/env bash
# 把一份 Berry Bot Runtime 构建（单一 berry-bot）放到中枢——从分支 tip 的干净工作树出构建，多个会话并行开发时用这一条。
#
# 为什么和 deploy-hub.sh 一样只从 tip 构建：中枢按平台只保留最新一份 runner 构建，而每台机器在
# 空闲时自动升到它。从落后于 tip 的工作树发布，会把别的会话刚发布的新 runner 顶回去；带未提交
# 改动的树出构建则会把半成品发到所有机器。这个脚本：
#   1. 只从 refs/heads/main 的当前 tip 开干净工作树构建本机 runner（BERRY_BUILD_LABEL=tip 短哈希）；
#   2. 构建期间 tip 动了就停（除非 --allow-stale）；
#   3. 经跳板把二进制送到中枢主机，调用主机上的 publish-runner-build.sh 放上中枢
#      （platform 由构建机 Rust host triple 推出，version = 标签）；
#   4. 各机器在下一次升级循环（2 分钟节拍）空闲时自动换上，不打断正在跑的回合。
#
# 用法：
#   bash rust/deploy/scripts/deploy-runner.sh [选项]
# 选项：
#   --label <标签>    发布用的版本名（默认 tip 的短哈希）
#   --build-only      只构建，不发布（产物目录会打印出来）
#   --allow-stale     构建期间 tip 动了也照常发布
#   --upgrade-mode <m>  发布后请求同平台在线机器升级：stalled（默认：只切没人驱动的回合——沉默十分钟以上、不是在等人——
#                       并在新构建上把它们重发；正在作答的回合不动，等空闲再换）/ drain（最多扣三分钟新派发，等在途回合结束）/
#                       resume（强制更新：切掉所有在跑的回合并恢复）/ forced（强制更新但不恢复）/
#                       idle（等空闲）/ none（只发布不请求）
#   -h, --help
# 环境变量：
#   CARGO_TARGET_DIR  默认 ~/.cargo-target-deploy（私有，不和别的会话的构建抢锁）
#   BERRY_HUB_SSH_HOST / BERRY_HUB_SSH_JUMP / BERRY_HUB_SSH_KEY   见 lib/hub-ssh.sh
set -euo pipefail
export PATH="${CARGO_HOME:-$HOME/.cargo}/bin:/opt/homebrew/bin:$PATH"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUST_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
REPO_DIR="$(cd "$RUST_DIR/.." && pwd)"
# shellcheck source=lib/hub-ssh.sh
. "$SCRIPT_DIR/lib/hub-ssh.sh"

LABEL=; BUILD_ONLY=0; ALLOW_STALE=0; UPGRADE_MODE=stalled
while [ $# -gt 0 ]; do
  case "$1" in
    --label) LABEL="${2:?}"; shift 2 ;;
    --build-only) BUILD_ONLY=1; shift ;;
    --allow-stale) ALLOW_STALE=1; shift ;;
    --upgrade-mode) UPGRADE_MODE="${2:?--upgrade-mode 需要 stalled|drain|resume|forced|idle|none}"; shift 2 ;;
    --upgrade-mode=*) UPGRADE_MODE="${1#*=}"; shift ;;
    -h|--help) sed -n '2,26p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "未知参数：$1" >&2; exit 2 ;;
  esac
done
die() { echo "✗ $*" >&2; exit "${2:-5}"; }
case "$UPGRADE_MODE" in stalled|drain|resume|forced|idle|none) ;; *) die "--upgrade-mode 只能是 stalled、drain、resume、forced、idle 或 none" 2 ;; esac

TIP=$(hub_tip "$REPO_DIR") || die "在 $REPO_DIR 里找不到分支 main"
SHORT=$(git -C "$REPO_DIR" rev-parse --short "$TIP")
[ -n "$LABEL" ] || LABEL="$SHORT"
STAMP=$(date +%Y%m%d-%H%M%S)
OUT=$(mktemp -d "${TMPDIR:-/tmp}/berry-deploy-runner-$LABEL-XXXXXX")
WT=/tmp/berry-wt-deploy-runner-$$-$LABEL
cleanup() { git -C "$REPO_DIR" worktree remove --force "$WT" >/dev/null 2>&1 || true; hub_ssh_close; }
trap cleanup EXIT

HOST_TRIPLE="$(rustc -vV | awk '/^host:/{print $2}')"
case "$HOST_TRIPLE" in
  aarch64-apple-darwin) PLATFORM=darwin-arm64 ;;
  x86_64-apple-darwin) PLATFORM=darwin-x64 ;;
  x86_64-unknown-linux-gnu|aarch64-unknown-linux-gnu)
    PLATFORM=linux-$(uname -m | sed 's/x86_64/x64/') ;;
  *) die "不认识的构建平台：$HOST_TRIPLE" ;;
esac

echo "== tip：$TIP（$LABEL，平台 $PLATFORM）"
git -C "$REPO_DIR" worktree add --detach "$WT" "$TIP" >/dev/null 2>&1 || die "开工作树失败：$WT"
case "$LABEL" in *-dirty*) die "dirty build rejected: label=$LABEL（拒绝 -dirty 构建部署）" ;; esac
if [ -n "$(git -C "$WT" status --porcelain 2>/dev/null)" ]; then die "dirty build rejected: 构建工作树 $WT 有未提交改动"; fi
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$HOME/.cargo-target-deploy}"
echo "== 构建 host runner（工作树 $WT，产物 $OUT/dist，CARGO_TARGET_DIR=$CARGO_TARGET_DIR）"
if ! ( cd "$WT" && BERRY_BUILD_LABEL="$LABEL" bash rust/deploy/scripts/build-release.sh --host --no-web --out "$OUT/dist" ) > "$OUT/build.log" 2>&1; then
  if grep -qiE 'sccache' "$OUT/build.log" && grep -qiE 'temp dir|Failed to create' "$OUT/build.log"; then
    echo "  sccache 的临时目录失效了，绕开 sccache 重试一次"
    ( cd "$WT" && RUSTC_WRAPPER= TMPDIR=/tmp BERRY_BUILD_LABEL="$LABEL" bash rust/deploy/scripts/build-release.sh --host --no-web --out "$OUT/dist" ) > "$OUT/build.log" 2>&1 \
      || { tail -40 "$OUT/build.log"; die "构建失败（完整日志 $OUT/build.log）"; }
  else
    tail -40 "$OUT/build.log"; die "构建失败（完整日志 $OUT/build.log）"
  fi
fi
grep -E '→|✔' "$OUT/build.log" | sed 's/^/  /' || true
BIN="$OUT/dist/host-$HOST_TRIPLE/berry-bot"
[ -x "$BIN" ] || { tail -20 "$OUT/build.log"; die "产物里没有 berry-bot"; }
if [ "$(uname -s)" = "Darwin" ]; then
  # Fixed certificate identity keeps the macOS TCC designated requirement
  # stable across updates (ad-hoc cdhash changes every build -> re-prompt).
  bash "$WT/rust/deploy/scripts/sign-macos.sh" "$BIN" \
    || die "macOS runtime signing failed (configure ~/.berry/signing keychain or BERRY_MACOS_SIGN_IDENTITY; see 2.2-W0-12)"
fi
SHA=$( (command -v sha256sum >/dev/null 2>&1 && sha256sum "$BIN" || shasum -a 256 "$BIN") | awk '{print $1}')
SIZE=$( (command -v stat >/dev/null 2>&1 && { stat -c%s "$BIN" 2>/dev/null || stat -f%z "$BIN"; }) || wc -c < "$BIN" | tr -d ' ')
printf 'commit=%s\nlabel=%s\nplatform=%s\nsha256=%s\nsize=%s\nbuilt=%s\n' \
  "$TIP" "$LABEL" "$PLATFORM" "$SHA" "$SIZE" "$(date '+%F %T')" > "$OUT/BUILD_INFO"
if [ "$BUILD_ONLY" = 1 ]; then
  echo "✔ 只构建：$BIN（sha256 $SHA，$SIZE 字节）"; cat "$OUT/BUILD_INFO"; trap - EXIT; cleanup; exit 0
fi

# ---------- 构建期间 tip 动了？ ----------
NOW_TIP=$(hub_tip "$REPO_DIR")
if [ "$NOW_TIP" != "$TIP" ]; then
  [ "$ALLOW_STALE" = 1 ] || die "构建期间分支 tip 动了（$TIP → $NOW_TIP）：重新运行，从新的 tip 构建；明知会顶掉别人的改动才用 --allow-stale"
  echo "  ⚠ 分支 tip 已是 $NOW_TIP，按 --allow-stale 仍发布 $TIP"
fi

# ---------- 上传 + 放上中枢 ----------
hub_ssh_setup
STAGE="/root/berry-stage/runner-$LABEL-$STAMP"
mkdir -p "$OUT/upload"
cp "$BIN" "$OUT/upload/berry-bot"
cp "$SCRIPT_DIR/publish-runner-build.sh" "$OUT/upload/publish-runner-build.sh"
printf 'commit=%s\nlabel=%s\nplatform=%s\nsha256=%s\n' "$TIP" "$LABEL" "$PLATFORM" "$SHA" > "$OUT/upload/BUILD_INFO"
echo "== 上传到 $STAGE"
hub_tar_to "$OUT/upload" "$STAGE"
echo "== 放到中枢（platform=$PLATFORM version=$LABEL）"
set +e
"${HUB_SSH[@]}" "bash '$STAGE/publish-runner-build.sh' '$STAGE/berry-bot' '$PLATFORM' '$LABEL' http://127.0.0.1:8787 --env-file /etc/berry/hub.env --upgrade-mode '$UPGRADE_MODE'"
rc=$?
set -e
"${HUB_SSH[@]}" "rm -rf '$STAGE'" >/dev/null 2>&1 || true
rm -rf "$OUT"
if [ "$rc" = 0 ]; then
  if [ "$UPGRADE_MODE" = "none" ]; then
    echo "✔ runtime 构建 $LABEL（$PLATFORM，sha256 $SHA）已放到中枢；各机器在下一次升级循环空闲时自动换上"
  else
    echo "✔ runtime 构建 $LABEL（$PLATFORM，sha256 $SHA）已放到中枢，并已请求同平台在线机器升级（mode=$UPGRADE_MODE）"
  fi
else
  echo "✗ 发布或升级请求失败（退出码 $rc）"
fi
exit "$rc"
