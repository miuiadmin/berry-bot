#!/usr/bin/env bash
# Berry Rust 历史数据迁移：旧 Berry SQLite → MySQL，以及 Claude / Codex / OpenCode / Pi / Cursor 本地会话导入
#
# 默认 dry-run（只扫描/计数，不写 MySQL）。加 --apply 才会真正导入。
# MySQL 目标默认取 quickstart 的 quick.env（~/.berry-rust/quick.env）里的 DSN；也可 --mysql 指定。
#
# 用法：
#   bash rust/deploy/scripts/migrate.sh                 # dry-run 全部（legacy 若存在 + 各本地 agent 默认目录）
#   bash rust/deploy/scripts/migrate.sh --apply         # 真正导入（legacy 会先备份旧 SQLite 副本）
#   bash rust/deploy/scripts/migrate.sh --legacy /path/berry.db --apply
#   bash rust/deploy/scripts/migrate.sh --claude --codex --dry-run
#   bash rust/deploy/scripts/migrate.sh --claude-root ~/.claude/projects --apply
#
# 选项：
#   --mysql <url>          目标 MySQL DSN（默认 quick.env 的 MYSQL_DSN 或 $BERRY_IMPORTER_MYSQL）
#   --legacy <sqlite>      旧 Berry/Hapi SQLite 路径（默认 $BERRY_HOME/berry.db，BERRY_HOME 默认 ~/.berry-bot）；
#                          显式传 --legacy 时默认只选 legacy（可再叠加 --claude/--codex/... 选其它来源）
#   --claude-root <dir>    默认 ~/.claude/projects
#   --codex-root <dir>     默认 ~/.codex/sessions
#   --opencode-root <dir>  默认 $OPENCODE_HOME / $XDG_DATA_HOME/opencode / ~/.local/share/opencode
#   --pi-root <dir>        默认 $PI_CODING_AGENT_SESSION_DIR / $PI_CODING_AGENT_DIR/sessions / ~/.pi/agent/sessions
#   --cursor-root <dir>    默认 ~/.cursor（或 macOS Application Support/Cursor/User）
#   --claude | --codex | --opencode | --pi | --cursor   只选指定来源（可多次；legacy 用 --legacy <path>）；不选 = 全部
#   --apply                真正写入 MySQL；缺省 = --dry-run
#   --dry-run              只扫描/计数
#   --bin <path>           berry-importer 二进制路径
#   --release              使用/查找 release 二进制
#   --backup-dir <dir>     旧 SQLite 备份目录（默认 ~/.berry-rust/backups）
#   --yes                  跳过“源目录过大”确认（默认 apply 遇到 > BERRY_IMPORT_MAX_TOTAL_MB=500MB 会拒绝）
#   --max-total-mb <n>     源目录总大小阈值（默认 500；0=不检查）
#   -h, --help
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUST_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
QUICK_HOME="${BERRY_QUICK_HOME:-$HOME/.berry-rust}"
ENV_FILE="$QUICK_HOME/quick.env"

APPLY=0
LEGACY_ARG=""
LEGACY_EXPLICIT=0
CLAUDE_ROOT=""
CODEX_ROOT=""
OPENCODE_ROOT=""
PI_ROOT=""
CURSOR_ROOT=""
MYSQL_ARG="${BERRY_IMPORTER_MYSQL:-}"
BIN_ARG=""
RELEASE="${BERRY_IMPORTER_RELEASE:-0}"
BACKUP_DIR=""
ALLOW_LARGE=0
MAX_TOTAL_MB="${BERRY_IMPORT_MAX_TOTAL_MB:-500}"
SELECTED=()
SELECTED_EXPLICIT=0
EXP_CLAUDE=0; EXP_CODEX=0; EXP_OPENCODE=0; EXP_PI=0; EXP_CURSOR=0

help() { sed -n '2,31p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

while [ $# -gt 0 ]; do
  case "$1" in
    --mysql) MYSQL_ARG="${2:?--mysql 需要参数}"; shift 2 ;;
    --mysql=*) MYSQL_ARG="${1#*=}"; shift ;;
    --legacy) LEGACY_ARG="${2:?--legacy 需要参数}"; LEGACY_EXPLICIT=1; shift 2 ;;
    --legacy=*) LEGACY_ARG="${1#*=}"; LEGACY_EXPLICIT=1; shift ;;
    --claude-root) CLAUDE_ROOT="${2:?--claude-root 需要参数}"; EXP_CLAUDE=1; shift 2 ;;
    --claude-root=*) CLAUDE_ROOT="${1#*=}"; EXP_CLAUDE=1; shift ;;
    --codex-root) CODEX_ROOT="${2:?--codex-root 需要参数}"; EXP_CODEX=1; shift 2 ;;
    --codex-root=*) CODEX_ROOT="${1#*=}"; EXP_CODEX=1; shift ;;
    --opencode-root) OPENCODE_ROOT="${2:?--opencode-root 需要参数}"; EXP_OPENCODE=1; shift 2 ;;
    --opencode-root=*) OPENCODE_ROOT="${1#*=}"; EXP_OPENCODE=1; shift ;;
    --pi-root) PI_ROOT="${2:?--pi-root 需要参数}"; EXP_PI=1; shift 2 ;;
    --pi-root=*) PI_ROOT="${1#*=}"; EXP_PI=1; shift ;;
    --cursor-root) CURSOR_ROOT="${2:?--cursor-root 需要参数}"; EXP_CURSOR=1; shift 2 ;;
    --cursor-root=*) CURSOR_ROOT="${1#*=}"; EXP_CURSOR=1; shift ;;
    --legacy-select) : ;;
    --apply) APPLY=1; shift ;;
    --dry-run) APPLY=0; shift ;;
    --bin) BIN_ARG="${2:?--bin 需要参数}"; shift 2 ;;
    --bin=*) BIN_ARG="${1#*=}"; shift ;;
    --release) RELEASE=1; shift ;;
    --backup-dir) BACKUP_DIR="${2:?--backup-dir 需要参数}"; shift 2 ;;
    --backup-dir=*) BACKUP_DIR="${1#*=}"; shift ;;
    --yes) ALLOW_LARGE=1; shift ;;
    --max-total-mb) MAX_TOTAL_MB="${2:?}"; shift 2 ;;
    --max-total-mb=*) MAX_TOTAL_MB="${1#*=}"; shift ;;
    --claude) SELECTED+=("claude"); SELECTED_EXPLICIT=1; shift ;;
    --codex) SELECTED+=("codex"); SELECTED_EXPLICIT=1; shift ;;
    --opencode) SELECTED+=("opencode"); SELECTED_EXPLICIT=1; shift ;;
    --pi) SELECTED+=("pi"); SELECTED_EXPLICIT=1; shift ;;
    --cursor) SELECTED+=("cursor"); SELECTED_EXPLICIT=1; shift ;;
    --all) SELECTED=("legacy" "claude" "codex" "opencode" "pi" "cursor"); SELECTED_EXPLICIT=1; shift ;;
    -h|--help) help; exit 0 ;;
    *) echo "未知参数：$1（--help 查看用法）" >&2; exit 2 ;;
  esac
done
is_selected() {
  local n="$1" s
  for s in ${SELECTED[@]+"${SELECTED[@]}"}; do [ "$s" = "$n" ] && return 0; done
  return 1
}
# 来源选择：显式传 --legacy <path> 时默认只选 legacy（避免误把本机 Claude/Codex 转录一起导入）；
# 显式 --legacy + --claude 等则两者都选；完全不传来源选择器 = 全部来源。
if [ "${#SELECTED[@]}" -eq 0 ]; then
  if [ "$LEGACY_EXPLICIT" = "1" ]; then
    SELECTED=("legacy")
  else
    SELECTED=("legacy" "claude" "codex" "opencode" "pi" "cursor")
  fi
elif [ "$LEGACY_EXPLICIT" = "1" ] && ! is_selected legacy; then
  SELECTED=("legacy" ${SELECTED[@]+"${SELECTED[@]}"})
fi

# 读取 quick.env（DSN、HOME_DIR、备份目录默认值）
if [ -f "$ENV_FILE" ]; then
  # shellcheck disable=SC1090
  . "$ENV_FILE"
fi
if [ -z "$MYSQL_ARG" ] && [ -n "${MYSQL_DSN:-}" ]; then MYSQL_ARG="$MYSQL_DSN"; fi
if [ -z "$BACKUP_DIR" ]; then BACKUP_DIR="${HOME_DIR:-$QUICK_HOME}/backups"; fi

if [ -z "$MYSQL_ARG" ]; then
  echo "✗ 未指定 MySQL 目标：先运行 quickstart.sh up（生成 ~/.berry-rust/quick.env），或传 --mysql mysql://user:pass@host:3306/db" >&2
  exit 2
fi

# 定位 berry-importer
find_bin() {
  if [ -n "$BIN_ARG" ]; then echo "$BIN_ARG"; return 0; fi
  local target
  target="$(cd "$RUST_DIR" && cargo metadata --no-deps --format-version 1 2>/dev/null | python3 -c 'import sys,json; print(json.load(sys.stdin)["target_directory"])' 2>/dev/null || true)"
  local prof="debug"; [ "$RELEASE" = "1" ] && prof="release"
  if [ -n "$target" ] && [ -x "$target/$prof/berry-importer" ]; then echo "$target/$prof/berry-importer"; return 0; fi
  if [ -x "$target/debug/berry-importer" ]; then echo "$target/debug/berry-importer"; return 0; fi
  if [ -x "$HOME/.cargo-target/debug/berry-importer" ]; then echo "$HOME/.cargo-target/debug/berry-importer"; return 0; fi
  return 1
}
BIN="$(find_bin || true)"
if [ -z "${BIN:-}" ] || [ ! -x "$BIN" ]; then
  echo "• 构建 berry-importer…"
  (cd "$RUST_DIR" && cargo build $([ "$RELEASE" = "1" ] && echo --release) -p berry-importer --bin berry-importer) || { echo "✗ 构建 berry-importer 失败" >&2; exit 1; }
  BIN="$(find_bin || true)"
fi
[ -n "${BIN:-}" ] && [ -x "$BIN" ] || { echo "✗ 找不到 berry-importer 二进制（可用 --bin 指定）" >&2; exit 1; }

# 默认根目录
LEGACY="${LEGACY_ARG:-${DB_PATH:-${BERRY_HOME:-$HOME/.berry-bot}/berry.db}}"
CLAUDE_ROOT="${CLAUDE_ROOT:-${BERRY_IMPORTER_CLAUDE_ROOT:-$HOME/.claude/projects}}"
CODEX_ROOT="${CODEX_ROOT:-${BERRY_IMPORTER_CODEX_ROOT:-$HOME/.codex/sessions}}"
OPENCODE_ROOT="${OPENCODE_ROOT:-${BERRY_IMPORTER_OPENCODE_ROOT:-${OPENCODE_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/opencode}}}"
if [ -z "$PI_ROOT" ]; then
  PI_ROOT="${BERRY_IMPORTER_PI_ROOT:-${PI_CODING_AGENT_SESSION_DIR:-${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/sessions}}"
fi
if [ -z "$CURSOR_ROOT" ]; then
  CURSOR_ROOT="${BERRY_IMPORTER_CURSOR_ROOT:-}"
  if [ -z "$CURSOR_ROOT" ]; then
    if [ -d "$HOME/.cursor" ]; then CURSOR_ROOT="$HOME/.cursor"
    elif [ -d "$HOME/Library/Application Support/Cursor/User" ]; then CURSOR_ROOT="$HOME/Library/Application Support/Cursor/User"
    else CURSOR_ROOT="$HOME/.cursor"; fi
  fi
fi

MODE_LABEL="DRY-RUN（不写 MySQL）"
[ "$APPLY" = "1" ] && MODE_LABEL="APPLY（写入 MySQL）"
echo "== Berry 历史迁移 =="
echo "  模式:   $MODE_LABEL"
echo "  MySQL:  ${MYSQL_ARG%%\?*}"
echo "  Importer: $BIN"
[ "$APPLY" = "1" ] && mkdir -p "$BACKUP_DIR"

# 源大小防护：Claude/Codex 项目转录可能单个几百 MB（tool 输出/日志极多），全量导入很慢且膨胀 MySQL。
TOTAL_SRC_MB=0
SIZE_LINES=""
add_size_check() {
  local label="$1" root="$2"
  [ -e "$root" ] || return 0
  local sz
  sz="$(du -sm "$root" 2>/dev/null | awk '{print $1}' | tail -1)"
  case "$sz" in ''|*[!0-9]*) sz=0 ;; esac
  TOTAL_SRC_MB=$((TOTAL_SRC_MB + sz))
  local extra=""
  if [ "$sz" -ge 50 ]; then
    local big
    big="$(find "$root" -type f -size +50M 2>/dev/null | head -3)"
    if [ -n "$big" ]; then
      extra="
$(printf '%s\n' "$big" | sed 's/^/      big: /')"
    fi
  fi
  SIZE_LINES="${SIZE_LINES}  [$label] ${root} ≈ ${sz} MB${extra}
"
}
if is_selected claude; then add_size_check claude "$CLAUDE_ROOT"; fi
if is_selected codex; then add_size_check codex "$CODEX_ROOT"; fi
if is_selected opencode; then add_size_check opencode "$OPENCODE_ROOT"; fi
if is_selected pi; then add_size_check pi "$PI_ROOT"; fi
if is_selected cursor; then add_size_check cursor "$CURSOR_ROOT"; fi
if [ -n "$SIZE_LINES" ]; then printf '%s' "$SIZE_LINES"; fi
if [ "$APPLY" = "1" ] && [ "$ALLOW_LARGE" != "1" ] && [ "$MAX_TOTAL_MB" -gt 0 ] && [ "$TOTAL_SRC_MB" -gt "$MAX_TOTAL_MB" ]; then
  echo "✗ 待导入本地转录总计约 ${TOTAL_SRC_MB} MB，超过阈值 ${MAX_TOTAL_MB} MB。" >&2
  echo "  大文件多半是巨型会话/工具输出；全量导入耗时长且占磁盘。建议：" >&2
  echo "  1) 只导入指定项目目录：--claude-root ~/.claude/projects/<project>（同理 codex-root/pi-root）" >&2
  echo "  2) 调高阈值：--max-total-mb 2000；或确认后加 --yes 强行全量" >&2
  exit 2
fi

RUN_TS="$(date +%Y%m%d-%H%M%S)"
SUMMARY_FILE="$BACKUP_DIR/import-report-$RUN_TS.json"
if [ "$APPLY" = "1" ]; then
  echo "[" > "$SUMMARY_FILE"
fi
FIRST_REPORT=1
TOTAL_IMPORTED=0
FAILURES=0

record_summary() {
  local source="$1" report="$2"
  if [ "$APPLY" = "1" ]; then
    [ "$FIRST_REPORT" = "1" ] || echo "," >> "$SUMMARY_FILE"
    FIRST_REPORT=0
    python3 - "$source" "$report" >> "$SUMMARY_FILE" <<'PY'
import json, sys
source, raw = sys.argv[1], sys.argv[2]
try:
    d = json.loads(raw)
except Exception:
    d = {"raw": raw}
print(json.dumps({"source": source, "report": d}, ensure_ascii=False))
PY
  fi
}

print_report() {
  local source="$1" raw="$2" mode="$3"
  python3 - "$source" "$raw" "$mode" <<'PY'
import json, sys
source, raw, mode = sys.argv[1], sys.argv[2], sys.argv[3]
try:
    d = json.loads(raw)
except Exception:
    print(f"  [{source}] 输出不是 JSON：{raw[:400]}")
    sys.exit(0)
def g(*names):
    for n in names:
        if n in d:
            return d[n]
    return "?"
files = g("files_total", "filesTotal")
files_s = f" files={files}" if files != "?" else ""
print(f"  [{source}] {mode} sessions: total={g('sessions_total','sessionsTotal')} created={g('sessions_created','sessionsCreated')} existing={g('sessions_existing','sessionsExisting')}"
      f" | messages: total={g('messages_total','messagesTotal')} imported={g('messages_imported','messagesImported')} skipped={g('messages_skipped','messagesSkipped')}"
      f" | events: created={g('events_created','eventsCreated')} dedup={g('events_deduplicated','eventsDeduplicated')}{files_s}"
      f" | {g('duration_ms','durationMs')}ms")
warns = d.get("warnings") or []
for w in warns[:5]:
    print(f"      warn: {w}")
if len(warns) > 5:
    print(f"      … 另有 {len(warns) - 5} 条 warning")
PY
}

run_import() {
  local source="$1"; shift
  local label="$1"; shift
  local out rc
  set +e
  out="$("$@" 2>/tmp/berry-import-stderr.$$)"
  rc=$?
  set -e
  if [ $rc -ne 0 ]; then
    echo "  [$source] ✗ 失败 (exit $rc)"
    sed 's/^/      /' /tmp/berry-import-stderr.$$ | head -20
    FAILURES=$((FAILURES + 1))
  else
    print_report "$source" "$out" "$label"
    record_summary "$source" "$out"
    if [ "${BERRY_IMPORT_VERBOSE:-0}" = "1" ]; then echo "$out"; fi
  fi
  rm -f /tmp/berry-import-stderr.$$
}

DRY_FLAG=()
[ "$APPLY" = "0" ] && DRY_FLAG=(--dry-run)

# --- legacy SQLite ---
if is_selected legacy; then
  if [ -f "$LEGACY" ]; then
    if [ "$APPLY" = "1" ]; then
      cp -p "$LEGACY" "$BACKUP_DIR/legacy-$RUN_TS-$(basename "$LEGACY")" || { echo "✗ 备份旧 SQLite 失败，终止" >&2; exit 1; }
      echo "• 已备份旧 SQLite → $BACKUP_DIR/legacy-$RUN_TS-$(basename "$LEGACY")"
    fi
    echo "• legacy SQLite: $LEGACY"
    run_import legacy "$([ "$APPLY" = "1" ] && echo apply || echo dry-run)" \
      "$BIN" legacy --sqlite "$LEGACY" --mysql "$MYSQL_ARG" ${DRY_FLAG[@]+"${DRY_FLAG[@]}"}
  elif [ -n "$LEGACY_ARG" ]; then
    echo "  [legacy] ✗ 指定的 SQLite 不存在：$LEGACY"
    FAILURES=$((FAILURES + 1))
  else
    echo "  [legacy] 跳过（未找到默认旧库 $LEGACY；如旧库在别处用 --legacy <path>）"
  fi
fi

# --- 本地 agent transcripts ---
import_local() {
  local source="$1" root="$2" explicit="$3"; shift 3
  if [ ! -e "$root" ]; then
    if [ "$explicit" = "1" ]; then
      echo "  [$source] ✗ 指定的目录不存在：$root"
      FAILURES=$((FAILURES + 1))
    else
      echo "  [$source] 跳过（未找到 $root）"
    fi
    return
  fi
  echo "• $source: $root"
  local cmd_args=("$@")
  # 每个子命令参数里已带 root 选项名；由调用处传入
  local label="dry-run"; [ "$APPLY" = "1" ] && label="apply"
  if [ "$source" = "cursor" ]; then
    run_import cursor "$label" "$BIN" cursor --store "$root" --mysql "$MYSQL_ARG" ${DRY_FLAG[@]+"${DRY_FLAG[@]}"}
  else
    run_import "$source" "$label" "$BIN" "$source" ${cmd_args[@]+"${cmd_args[@]}"} --root "$root" --mysql "$MYSQL_ARG" ${DRY_FLAG[@]+"${DRY_FLAG[@]}"}
  fi
}

if is_selected claude; then
  exp="$EXP_CLAUDE"; [ -n "${BERRY_IMPORTER_CLAUDE_ROOT:-}" ] && exp="1"
  import_local claude "$CLAUDE_ROOT" "$exp"
fi
if is_selected codex; then
  exp="$EXP_CODEX"; [ -n "${BERRY_IMPORTER_CODEX_ROOT:-}" ] && exp="1"
  import_local codex "$CODEX_ROOT" "$exp"
fi
if is_selected opencode; then
  exp="$EXP_OPENCODE"; [ -n "${BERRY_IMPORTER_OPENCODE_ROOT:-}" ] && exp="1"
  import_local opencode "$OPENCODE_ROOT" "$exp"
fi
if is_selected pi; then
  exp="$EXP_PI"; [ -n "${BERRY_IMPORTER_PI_ROOT:-}" ] && exp="1"
  import_local pi "$PI_ROOT" "$exp"
fi
if is_selected cursor; then
  exp="$EXP_CURSOR"; [ -n "${BERRY_IMPORTER_CURSOR_ROOT:-}" ] && exp="1"
  import_local cursor "$CURSOR_ROOT" "$exp"
fi

if [ "$APPLY" = "1" ]; then
  echo "]" >> "$SUMMARY_FILE"
  echo "• 导入报告：$SUMMARY_FILE"
  echo "• 旧数据已存在的会话/事件会自动跳过（幂等；重复运行安全）"
else
  echo "• 以上为 dry-run；确认无误后加 --apply 真正导入（旧 SQLite 会先备份到 $BACKUP_DIR）"
fi

if [ "$FAILURES" -gt 0 ]; then
  echo "✗ 有 $FAILURES 个来源失败" >&2
  exit 1
fi
echo "✔ 完成"
