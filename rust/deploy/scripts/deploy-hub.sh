#!/usr/bin/env bash
# 把中枢换成分支 tip 的构建——多个会话并行开发时的部署入口。
#
# 为什么要有这个脚本：2026-12-28 一天里生产中枢因换装停机三次（一次 53 分钟），都是会话各自从
# 自己的工作树出构建、手工 install + restart、换完不看日志：构建落后于数据库、带重复的迁移编号、
# 或者从落后于 tip 的树出构建把别人的改动顶掉。这个脚本把这件事收成一条命令：
#   1. 只从 refs/heads/main 的当前 tip 开一个干净的工作树构建（不带任何未提交改动）；
#   2. tip 动了就停（构建之后、上传之后各看一次；除非 --allow-stale），并且线上的构建必须是这次要上的提交的
#      祖先、换装时主机侧拿到锁后再核对一次线上没被别人换过（hub-swap.sh --expect-live）——
#      别人刚部署的东西不能被旧构建顶掉；
#   3. 主机侧 hub-swap.sh：迁移预检（对生产库逐条比 SHA-384，不过就不换）→ 锁 → 备份 →
#      留回滚件 → 换 → 健康门禁（本机 /health、公网 /health、401、库里的迁移号）→ API 冒烟（机器回连、
#      WebSocket 握手、会话列表、建一个临时会话再删掉；不调用模型）→ 不过就回滚 → 台账。
# 退出码就是结果；回滚件、台账和 berry-hub.bad-<label> 都在主机上留着。
#
# 用法：
#   bash rust/deploy/scripts/deploy-hub.sh [选项]
# 选项：
#   --label <标签>    回滚件与台账用的名字（默认 tip 的短哈希）
#   --check-only      不构建：只把 tip 的迁移目录送去主机做预检，告诉你这个 tip 能不能上生产
#   --build-only      只构建，不部署（产物目录会打印出来）
#   --no-backup       跳过换装前的 MySQL + blobs 备份
#   --no-smoke        跳过换装后的 API 冒烟
#   --allow-stale     构建期间 tip 动了也照常部署（明知会顶掉别人的改动时才用）
#   --rollback        回滚：不构建，把主机上的中枢换回一个已有构建（主机侧 host/hub-rollback.sh）
#   --to <目标>       配合 --rollback：prev（默认，最近的回滚件）| last-good | prev-<label>
#   --list            配合 --rollback：列出可回滚的构建与最近台账（不换）
#   --dry-run         配合 --rollback：只校验（目标存在、迁移对账），不换不重启
#   --note <原因>     配合 --rollback：写进台账的说明
#   -h, --help
# 环境变量：
#   CARGO_TARGET_DIR  默认 ~/.cargo-target-deploy（私有，不和别的会话的构建抢锁）
#   BERRY_HUB_SSH_HOST / BERRY_HUB_SSH_JUMP / BERRY_HUB_SSH_KEY   见 lib/hub-ssh.sh
#   BERRY_HUB_PUBLIC_URL   读线上构建用的站点地址（默认 https://berry.ucyy.cn）
set -euo pipefail
export PATH="${CARGO_HOME:-$HOME/.cargo}/bin:/opt/homebrew/bin:$PATH"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUST_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
REPO_DIR="$(cd "$RUST_DIR/.." && pwd)"
# shellcheck source=lib/hub-ssh.sh
. "$SCRIPT_DIR/lib/hub-ssh.sh"
# shellcheck source=lib/deploy-guard.sh
. "$SCRIPT_DIR/lib/deploy-guard.sh"

LABEL=; CHECK_ONLY=0; BUILD_ONLY=0; BACKUP=1; SMOKE=1; ALLOW_STALE=0; PROD_SMOKE=0; WINDOW_OVERRIDE=""
ROLLBACK=0; TO=""; LIST=0; DRY_RUN=0; NOTE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --label) LABEL="${2:?}"; shift 2 ;;
    --check-only) CHECK_ONLY=1; shift ;;
    --build-only) BUILD_ONLY=1; shift ;;
    --no-backup) BACKUP=0; shift ;;
    --no-smoke) SMOKE=0; shift ;;
    --prod-smoke) PROD_SMOKE=1; shift ;;
    --window-override) WINDOW_OVERRIDE="${2:?}"; shift 2 ;;
    --window-override=*) WINDOW_OVERRIDE="${1#*=}"; shift ;;
    --allow-stale) ALLOW_STALE=1; shift ;;
    --rollback) ROLLBACK=1; shift ;;
    --to) TO="${2:?}"; shift 2 ;;
    --to=*) TO="${1#*=}"; shift ;;
    --list) LIST=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    --note) NOTE="${2:?}"; shift 2 ;;
    --note=*) NOTE="${1#*=}"; shift ;;
    -h|--help) sed -n '2,34p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "未知参数：$1" >&2; exit 2 ;;
  esac
done
die() { echo "✗ $*" >&2; exit "${2:-5}"; }

TIP=$(hub_tip "$REPO_DIR") || die "在 $REPO_DIR 里找不到分支 main"
[ -n "$LABEL" ] || LABEL=$(git -C "$REPO_DIR" rev-parse --short "$TIP")
STAMP=$(date +%Y%m%d-%H%M%S)
OUT=$(mktemp -d "${TMPDIR:-/tmp}/berry-deploy-$LABEL-XXXXXX")
WT=/tmp/berry-wt-deploy-$$-$LABEL
cleanup() { git -C "$REPO_DIR" worktree remove --force "$WT" >/dev/null 2>&1 || true; hub_ssh_close; }
trap cleanup EXIT

# ---------- --rollback：把主机上的中枢换回一个已有构建（只换二进制，不碰数据库） ----------
if [ "$ROLLBACK" = 1 ]; then
  hub_ssh_setup
  STAGE="/root/berry-stage/rollback-${TO:-list}-$STAMP"
  mkdir -p "$OUT/host"
  cp "$SCRIPT_DIR/host/hub-rollback.sh" "$OUT/host/hub-rollback.sh"
  [ -f "$SCRIPT_DIR/host/hub-smoke.py" ] && cp "$SCRIPT_DIR/host/hub-smoke.py" "$OUT/host/hub-smoke.py"
  hub_tar_to "$OUT/host" "$STAGE"
  RARGS=()
  if [ "$LIST" = 1 ]; then
    RARGS+=(--list)
  else
    RARGS+=(--to "${TO:-prev}")
    [ "$DRY_RUN" = 1 ] && RARGS+=(--dry-run)
    [ "$SMOKE" = 1 ] || RARGS+=(--no-smoke)
    [ -n "$NOTE" ] && RARGS+=(--note "$NOTE")
  fi
  CMD="bash '$STAGE/hub-rollback.sh'"
  for a in "${RARGS[@]}"; do CMD="$CMD $(printf '%q' "$a")"; done
  set +e
  "${HUB_SSH[@]}" "$CMD"
  rc=$?
  set -e
  "${HUB_SSH[@]}" "rm -rf '$STAGE'" >/dev/null 2>&1 || true
  case "$rc" in
    0)
      if [ "$LIST" = 1 ]; then echo "✔ 已列出可回滚的构建（没有换）"
      elif [ "$DRY_RUN" = 1 ]; then echo "✔ 回滚校验通过（dry-run，没有换）"
      else echo "✔ 回滚完成（台账 /opt/berry-rust/deploys.log）"; fi ;;
    1) echo "✗ 目标构建没过门禁，已把回滚前的构建放回去；见上面日志" ;;
    3) echo "✗ 拒绝回滚：目标不对或迁移对账不过（没有换）" ;;
    4) echo "✗ 另一个换装/回滚正在进行，稍后再试" ;;
    *) echo "✗ 退出码 $rc，需要人看主机：journalctl -u berry-rust-hub -n 50" ;;
  esac
  exit "$rc"
fi

# ---------- --check-only：只看 tip 的迁移能不能上生产 ----------
if [ "$CHECK_ONLY" = 1 ]; then
  git -C "$REPO_DIR" worktree add --detach "$WT" "$TIP" >/dev/null 2>&1
  case "$LABEL" in *-dirty*) die "dirty build rejected: label=$LABEL（拒绝 -dirty 构建部署）" ;; esac
  if [ -n "$(git -C "$WT" status --porcelain 2>/dev/null)" ]; then die "dirty build rejected: 构建工作树 $WT 有未提交改动"; fi
  hub_ssh_setup
  STAGE="/root/berry-stage/check-$LABEL-$STAMP"
  hub_tar_to "$WT/rust/crates/berry-store/migrations" "$STAGE/migrations"
  hub_tar_to "$SCRIPT_DIR/host" "$STAGE/host"
  echo "tip $LABEL 的迁移预检（没有构建、没有换）："
  set +e
  "${HUB_SSH[@]}" "bash '$STAGE/host/hub-swap.sh' --dir '$STAGE' --label 'check-$LABEL' --commit '$TIP' --dry-run"
  rc=$?
  set -e
  "${HUB_SSH[@]}" "rm -rf '$STAGE'" >/dev/null 2>&1 || true
  rmdir "$OUT" 2>/dev/null || true
  [ "$rc" = 0 ] && echo "✔ 这个 tip 可以上生产（只说明迁移对得上；构建和门禁是部署时的事）" || echo "✗ 这个 tip 现在不能上生产：先修迁移目录（上面的那一行说了是哪一条）。"
  exit "$rc"
fi

# ---------- 构建只从 tip 的干净工作树出 ----------
echo "== tip：$TIP（$LABEL）"
git -C "$REPO_DIR" worktree add --detach "$WT" "$TIP" >/dev/null 2>&1 || die "开工作树失败：$WT"
case "$LABEL" in *-dirty*) die "dirty build rejected: label=$LABEL（拒绝 -dirty 构建部署）" ;; esac
if [ -n "$(git -C "$WT" status --porcelain 2>/dev/null)" ]; then die "dirty build rejected: 构建工作树 $WT 有未提交改动"; fi
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$HOME/.cargo-target-deploy}"
echo "== 构建 x86_64-unknown-linux-musl（工作树 $WT，产物 $OUT/dist，CARGO_TARGET_DIR=$CARGO_TARGET_DIR）"
build() { ( cd "$WT" && bash rust/deploy/scripts/build-release.sh --linux-x64 --no-web --out "$OUT/dist" ); }
if ! build > "$OUT/build.log" 2>&1; then
  if grep -qiE 'sccache' "$OUT/build.log" && grep -qiE 'temp dir|Failed to create' "$OUT/build.log"; then
    echo "  sccache 的临时目录失效了（它的守护进程握着一个已不存在的 TMPDIR），绕开 sccache 重试一次"
    RUSTC_WRAPPER= TMPDIR=/tmp build > "$OUT/build.log" 2>&1 || { tail -40 "$OUT/build.log"; die "构建失败（完整日志 $OUT/build.log）"; }
  else
    tail -40 "$OUT/build.log"; die "构建失败（完整日志 $OUT/build.log）"
  fi
fi
grep -E '→|✔' "$OUT/build.log" | sed 's/^/  /' || true
D="$OUT/dist/linux-x64"
[ -x "$D/berry-bot" ] && [ -f "$D/SHA256SUMS" ] || { tail -20 "$OUT/build.log"; die "产物里没有 berry-bot / SHA256SUMS"; }
# 迁移文件与二进制出自同一个提交：主机上的预检就是拿它们逐条对生产库的
mkdir -p "$D/migrations"
cp "$WT"/rust/crates/berry-store/migrations/*.sql "$D/migrations/"
printf 'commit=%s\nlabel=%s\nbuilt=%s\n' "$TIP" "$LABEL" "$(date '+%F %T')" > "$D/BUILD_INFO"
# 中枢主机的现有 unit/脚本仍按 berry-hub 路径与 argv0 调用；同一个
# berry-bot 二进制以相对符号链接暴露为 berry-hub（argv0 alias 进入 hub），
# 不再构建独立 berry-hub 产物。远端 hub-swap.sh 按 SHA256SUMS 校验该别名。
ln -sf berry-bot "$D/berry-hub"
printf '%s  berry-hub\n' "$( (command -v sha256sum >/dev/null 2>&1 && sha256sum "$D/berry-bot" || shasum -a 256 "$D/berry-bot") | awk '{print $1}')" >> "$D/SHA256SUMS"
if [ "$BUILD_ONLY" = 1 ]; then
  echo "✔ 只构建：$D（berry-bot、migrations/、BUILD_INFO）"; trap - EXIT; cleanup; exit 0
fi

# ---------- tip 动了？（构建之后、上传之后各看一次：上传要一分钟，还断过） ----------
tip_moved() {  # tip_moved <哪一步之后>
  local now_tip; now_tip=$(hub_tip "$REPO_DIR")
  [ "$now_tip" = "$TIP" ] && return 0
  [ "$ALLOW_STALE" = 1 ] || die "$1分支 tip 动了（$TIP → $now_tip）：重新运行，从新的 tip 构建；明知会顶掉别人的改动才用 --allow-stale"
  echo "  ⚠ $1分支 tip 已是 $now_tip，按 --allow-stale 仍部署 $TIP"
}
tip_moved "构建期间"

# ---------- 线上的构建必须是这次要上的提交的祖先（上传之前读 /health，换装时主机侧再核对一次） ----------
LIVE_BUILD=$(live_build "${BERRY_HUB_PUBLIC_URL:-https://berry.ucyy.cn}")
live_build_is_ancestor "$REPO_DIR" "$LIVE_BUILD" "$TIP" || die "没有上传、没有换：先把线上构建的来历看清楚（上面说了怎么看）"

# ---------- 上传 + 换装 ----------
hub_ssh_setup
STAGE="/root/berry-stage/deploy-$LABEL-$STAMP"
echo "== 上传到 $STAGE"
hub_tar_to "$D" "$STAGE"
# 主机侧脚本和备份脚本与构建一起走：换装用的永远是这次提交（tip 工作树）里的那一份，不是运行这个脚本的目录里的
TIP_SCRIPTS="$WT/rust/deploy/scripts"
mkdir -p "$OUT/scripts/host"; cp "$TIP_SCRIPTS/host/hub-swap.sh" "$TIP_SCRIPTS/host/hub-smoke.py" "$TIP_SCRIPTS/host/hub-prune.sh" "$OUT/scripts/host/"; cp "$TIP_SCRIPTS/backup.sh" "$OUT/scripts/"
hub_tar_to "$OUT/scripts" "$STAGE"
FLAGS=(); [ "$BACKUP" = 1 ] || FLAGS+=(--no-backup); [ "$SMOKE" = 1 ] || FLAGS+=(--no-smoke)
[ -z "$WINDOW_OVERRIDE" ] || FLAGS+=(--window-override "$WINDOW_OVERRIDE")
if [ -n "$LIVE_BUILD" ]; then FLAGS+=(--expect-live "$LIVE_BUILD"); fi
tip_moved "上传期间"
echo "== 换装（主机侧 hub-swap.sh；线上现在是 ${LIVE_BUILD:-不回答 /health}）"
set +e
"${HUB_SSH[@]}" "bash '$STAGE/host/hub-swap.sh' --dir '$STAGE' --label '$LABEL' --commit '$TIP' ${FLAGS[*]:-}"
rc=$?
set -e
"${HUB_SSH[@]}" "rm -rf '$STAGE'" >/dev/null 2>&1 || true
case "$rc" in
  0)
    echo "✔ 中枢已是 $LABEL（$TIP）。回滚件 berry-hub.prev-$LABEL，台账 /opt/berry-rust/deploys.log"
    rm -rf "$OUT"
    if [ "$PROD_SMOKE" = 1 ] && [ -f "$SCRIPT_DIR/prod-smoke.py" ]; then
      echo "== 运行生产端到端探针（prod-smoke.py，D4 / A-03）"
      set +e
      python3 "$SCRIPT_DIR/prod-smoke.py"
      prc=$?
      set -e
      case "$prc" in
        0) echo "✔ prod-smoke 通过" ;;
        2) echo "⚠ prod-smoke 跳过（exit 2：目标机离线或忙碌 409）" ;;
        *) echo "✗ prod-smoke 失败（exit $prc）" >&2; exit "$prc" ;;
      esac
    fi
    ;;
  1) echo "✗ 新构建没有过门禁，已回滚；中枢日志见上。修好后重新运行。" ;;
  3) echo "✗ 主机侧拒绝换装、没有换：迁移预检不过（迁移只增不改：不改内容、不换编号、不删文件），或上传期间线上构建被别人换了（重新运行，从新的 tip 构建）。原因见上面那一行。" ;;
  4) echo "✗ 另一个换装正在进行，稍后再试。" ;;
  5) echo "✗ 上传的目录或参数不对，没有换。" ;;
  *) echo "✗ 退出码 $rc，需要人看主机：journalctl -u berry-rust-hub -n 50" ;;
esac
exit "$rc"
