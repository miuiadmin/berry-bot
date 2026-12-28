#!/usr/bin/env bash
# hub-prune.sh — 回滚件只留最近 N 份，其余删掉。默认只列不删（干跑），--apply 才删。
#
# 每次换装都留一份回滚件，从来没有东西清理：2026-12-28 一天下来 /opt/berry-rust/bin 里一百多个
# berry-hub.prev-* / berry-importer.prev-*（2.1 GB）、/opt/berry 下七十多个 web.prev-*（1.1 GB）、
# /root/berry-stage 下几十个暂存目录（1.7 GB）。12-25 那次 53 分钟的停机就是盘满。这里按类只留最近 N 份
# （按复制时间排，默认 10），删掉的都只是可以由提交重新构建出来的东西。
#
# 永远不碰：
#   - 在跑的 berry-hub / berry-importer、berry-hub.last-good（名字和 berry-hub.prev-* 不像，不会被匹配）；
#   - berry-hub.bad.*（起不来的构建，是证据）；
#   - 换装备份 /root/berry-backups（hub-swap.sh 自己留 7 份）和每日备份 /root/berry-backups-nightly；
#   - 复制不到 PRUNE_MIN_AGE_MINS 分钟的（默认 60：可能是另一个正在进行的换装留下的）；
#   - 暂存目录里放着 env 备份、*.pre-*、*.bak*、*.sql* 的那几个（它们不只是构建产物），以及 /root/berry-stage 下
#     散放的文件（手工放的脚本、笔记——只有目录才算暂存目录）。
#
# 用法：hub-prune.sh [--apply] [--keep N] [--only hub|web|all] [--quiet]
#   退出码：0 列完 / 删完；2 参数不对。
#   --keep 0 = 不清理。每类留几份也可以用 BERRY_DEPLOY_KEEP_ROLLBACK 给（hub-swap.sh / web-swap.sh 换完就是这么调的）。
# 自测用：PRUNE_BIN_DIR、PRUNE_WEB_ROOT、PRUNE_STAGE_DIR、PRUNE_MIN_AGE_MINS。
set -euo pipefail

BIN_DIR="${PRUNE_BIN_DIR:-/opt/berry-rust/bin}"
WEB_ROOT="${PRUNE_WEB_ROOT:-/opt/berry}"
STAGE_DIR="${PRUNE_STAGE_DIR:-/root/berry-stage}"
MIN_AGE_MINS="${PRUNE_MIN_AGE_MINS:-60}"

APPLY=0; QUIET=0; ONLY=all
KEEP="${BERRY_DEPLOY_KEEP_ROLLBACK:-10}"
while [ $# -gt 0 ]; do
  case "$1" in
    --apply) APPLY=1 ;;
    --keep) KEEP="${2:?--keep 后面要一个数字}"; shift ;;
    --only) ONLY="${2:?--only 后面是 hub、web 或 all}"; shift
      case "$ONLY" in hub|web|all) ;; *) echo "hub-prune.sh: --only 只认 hub、web、all（给的是 $ONLY）" >&2; exit 2 ;; esac ;;
    --quiet) QUIET=1 ;;
    -h|--help) sed -n '2,22p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "hub-prune.sh: 不认识的参数 $1" >&2; exit 2 ;;
  esac
  shift
done
case "$KEEP" in ''|*[!0-9]*) echo "hub-prune.sh: --keep 要一个数字（给的是 $KEEP）" >&2; exit 2 ;; esac
if [ "$KEEP" = 0 ]; then
  [ "$QUIET" = 1 ] || echo "回滚件：不清理（--keep 0）"
  exit 0
fi

REMOVED=0

# 复制时间不到 MIN_AGE_MINS 分钟的条目不碰（find -cmin：GNU 和 BSD 都有；stat 的写法两边不一样）
too_young() {  # too_young <path>
  [ "$MIN_AGE_MINS" = 0 ] && return 1
  ! find "$1" -maxdepth 0 -cmin +"$MIN_AGE_MINS" -print -quit 2>/dev/null | grep -q .
}

# 删之前最后一道闸：路径只能落在这三类的形状里，根目录得是绝对路径、不是 /
safe_to_remove() {  # safe_to_remove <path>
  local p="$1"
  [ -n "$p" ] && [ "${p#/}" = "$p" ] && return 1
  case "$p" in
    "$BIN_DIR"/berry-hub.prev-*|"$BIN_DIR"/berry-importer.prev-*|"$WEB_ROOT"/web.prev-*|"$STAGE_DIR"/*) ;;
    *) return 1 ;;
  esac
  local base; base="$(basename "$p")"
  [ -n "$base" ] && [ "$base" != . ] && [ "$base" != .. ] || return 1
  [ "$(dirname "$p")" != / ] || return 1
  true
}

# 一个类里按复制时间从新到旧数：前 KEEP 份留，其余删。
#   prune_class <标题> <目录> <通配> <只是目录: 0|1>（为 1 时散放的文件不碰，目录里放着受保护文件的也不碰）
prune_class() {
  local title="$1" dir="$2" glob="$3" path n=0 removed=0 kept=0
  [ -d "$dir" ] || return 0
  while IFS= read -r path; do
    [ -e "$path" ] || continue
    if [ "$4" = 1 ] && [ ! -d "$path" ]; then
      [ "$QUIET" = 1 ] || echo "  留  $path（散放的文件，不是暂存目录）"
      continue
    fi
    n=$((n + 1))
    if [ "$n" -le "$KEEP" ]; then
      kept=$((kept + 1))
      [ "$QUIET" = 1 ] || echo "  留  $path"
      continue
    fi
    if too_young "$path"; then
      kept=$((kept + 1))
      [ "$QUIET" = 1 ] || echo "  留  $path（复制不到 $MIN_AGE_MINS 分钟）"
      continue
    fi
    if [ "$4" = 1 ] && find "$path" -maxdepth 3 -type f \( -name '*.env' -o -name '*.env.*' -o -name '*.pre-*' -o -name '*.bak' -o -name '*.bak.*' -o -name '*.sql' -o -name '*.sql.*' \) -print -quit 2>/dev/null | grep -q .; then
      kept=$((kept + 1))
      [ "$QUIET" = 1 ] || echo "  留  $path（里面有 env 备份 / SQL，不只是构建产物）"
      continue
    fi
    if ! safe_to_remove "$path"; then
      kept=$((kept + 1))
      echo "  ⚠ 不删 $path：不在回滚件的形状里" >&2
      continue
    fi
    removed=$((removed + 1))
    if [ "$APPLY" = 1 ]; then
      rm -rf -- "$path"
      [ "$QUIET" = 1 ] || echo "  删  $path"
    else
      [ "$QUIET" = 1 ] || echo "  删（干跑）$path"
    fi
  done < <(ls -1dtc -- "$dir"/$glob 2>/dev/null || true)   # -d：目录本身，不是它的内容
  REMOVED=$((REMOVED + removed))
  [ "$QUIET" = 1 ] || echo "  $title：留 $kept，$([ "$APPLY" = 1 ] && echo 删 || echo 会删) $removed"
}

if [ "$QUIET" = 0 ]; then
  if [ "$APPLY" = 1 ]; then echo "== 回滚件清理：每类留最近 $KEEP 份，复制不到 $MIN_AGE_MINS 分钟的不碰"
  else echo "== 回滚件清理（干跑；不加 --apply 不删）：每类留最近 $KEEP 份，复制不到 $MIN_AGE_MINS 分钟的不碰"; fi
fi
if [ "$ONLY" = hub ] || [ "$ONLY" = all ]; then
  prune_class "中枢回滚件 $BIN_DIR/berry-hub.prev-*" "$BIN_DIR" 'berry-hub.prev-*' 0
  prune_class "导入器回滚件 $BIN_DIR/berry-importer.prev-*" "$BIN_DIR" 'berry-importer.prev-*' 0
  prune_class "暂存目录 $STAGE_DIR/*" "$STAGE_DIR" '*' 1
fi
if [ "$ONLY" = web ] || [ "$ONLY" = all ]; then
  prune_class "Web 回滚件 $WEB_ROOT/web.prev-*" "$WEB_ROOT" 'web.prev-*' 0
fi
if [ "$QUIET" = 1 ]; then
  if [ "$REMOVED" = 0 ]; then echo "回滚件：没有要清理的（每类留 $KEEP 份）"
  else echo "回滚件：$([ "$APPLY" = 1 ] && echo 删了 || echo 会删) $REMOVED 份旧的（每类留 $KEEP 份）"; fi
fi
exit 0
