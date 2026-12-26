#!/usr/bin/env bash
# M4 迁移演练：生成旧 Berry/Hapi SQLite 样例库 → 走 migrate.sh / berry-importer legacy
# 完整导入独立临时 MySQL → 验证幂等 → 起临时 berry-hub 验证登录/会话/快照/事件/消息/搜索
# → 输出 PASS/FAIL 摘要与抽样 → 清理（默认不留容器/进程/临时文件）。
#
# 绝不触碰 ~/.berry-rust、berry-mysql-local(33308)、berry-mysql8-test(33307)；
# 默认使用专用 Docker 容器 berry-mysql-rehearsal（127.0.0.1:33309，无卷，随容器删除）。
#
# 用法：
#   bash rust/deploy/scripts/rehearse-legacy-import.sh [选项]
# 选项：
#   --keep                    保留容器/hub/临时目录供调试（结束打印清理命令）
#   --mysql <url>             使用外部临时 MySQL（必须同时加 --yes；不会清理该库）
#   --yes                     确认写入 --mysql 指定的外部库（拒绝 33307/33308/运行栈 DSN）
#   --port <p>                Docker MySQL 宿主端口（默认 33309；拒绝 33307/33308）
#   --hub-port <p>            临时 berry-hub 端口（默认自动选空闲端口）
#   --fixture <sqlite>        使用已有旧 SQLite 副本代替生成样例（原文件只读不动）
#   --search-term <q>         外部 fixture 的搜索词（生成样例时内置多组检查）
#   --evidence-dir <dir>      结束时把 fixture/日志/报告/校验输出复制到该目录（仍会清理）
#   --importer-bin <path>     berry-importer 二进制（默认 cargo target / ~/.cargo-target / dist）
#   --hub-bin <path>          berry-hub 二进制（同上）
#   -h, --help
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUST_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"

KEEP=0
MYSQL_MODE="docker"
MYSQL_ARG=""
ALLOW_EXTERNAL=0
MYSQL_PORT="33309"
HUB_PORT_ARG=""
FIXTURE_ARG=""
SEARCH_TERM=""
EVIDENCE_DIR=""
IMPORTER_ARG="${BERRY_IMPORTER_BIN:-}"
HUB_ARG="${BERRY_HUB_BIN:-}"
CONTAINER="berry-mysql-rehearsal"
DB_NAME="berry_rehearsal"
PROTECTED_CONTAINERS=" berry-mysql-local berry-mysql8-test "

usage() { sed -n '2,22p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

while [ $# -gt 0 ]; do
  case "$1" in
    --keep) KEEP=1; shift ;;
    --mysql) MYSQL_MODE="external"; MYSQL_ARG="${2:?--mysql 需要参数}"; shift 2 ;;
    --mysql=*) MYSQL_MODE="external"; MYSQL_ARG="${1#*=}"; shift ;;
    --yes) ALLOW_EXTERNAL=1; shift ;;
    --port) MYSQL_PORT="${2:?--port 需要参数}"; shift 2 ;;
    --port=*) MYSQL_PORT="${1#*=}"; shift ;;
    --hub-port) HUB_PORT_ARG="${2:?--hub-port 需要参数}"; shift 2 ;;
    --hub-port=*) HUB_PORT_ARG="${1#*=}"; shift ;;
    --fixture) FIXTURE_ARG="${2:?--fixture 需要参数}"; shift 2 ;;
    --fixture=*) FIXTURE_ARG="${1#*=}"; shift ;;
    --search-term) SEARCH_TERM="${2:?--search-term 需要参数}"; shift 2 ;;
    --search-term=*) SEARCH_TERM="${1#*=}"; shift ;;
    --evidence-dir) EVIDENCE_DIR="${2:?--evidence-dir 需要参数}"; shift 2 ;;
    --evidence-dir=*) EVIDENCE_DIR="${1#*=}"; shift ;;
    --importer-bin) IMPORTER_ARG="${2:?--importer-bin 需要参数}"; shift 2 ;;
    --importer-bin=*) IMPORTER_ARG="${1#*=}"; shift ;;
    --hub-bin) HUB_ARG="${2:?--hub-bin 需要参数}"; shift 2 ;;
    --hub-bin=*) HUB_ARG="${1#*=}"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "未知参数：$1（--help 查看用法）" >&2; exit 2 ;;
  esac
done

# ---- 基础工具检查 ------------------------------------------------------------
for tool in curl python3 sqlite3; do
  command -v "$tool" >/dev/null 2>&1 || { echo "✗ 缺少依赖：$tool" >&2; exit 2; }
done
if [ "$MYSQL_MODE" = "docker" ]; then
  command -v docker >/dev/null 2>&1 || { echo "✗ 默认模式需要 docker（或 --mysql <url> --yes 用外部临时库）" >&2; exit 2; }
fi

case "$PROTECTED_CONTAINERS" in
  *" $CONTAINER "*) echo "✗ 内部错误：演练容器名与受保护容器冲突" >&2; exit 2 ;;
esac

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}'
  else shasum -a 256 "$1" | awk '{print $1}'; fi
}

WORK="$(mktemp -d "${TMPDIR:-/tmp}/berry-rehearsal.XXXXXX")"
V="$WORK/verify"
mkdir -p "$V" "$WORK/legacy"
if [ -n "$EVIDENCE_DIR" ]; then
  mkdir -p "$EVIDENCE_DIR"
  EVIDENCE_DIR="$(cd "$EVIDENCE_DIR" && pwd)"
fi

HUB_PID=""
HUB_PORT=""
HUB=""
ADMIN_TOKEN=""
RUNNER_TOKEN=""
USER_TOKEN=""
DSN=""
HUB_BIN=""
IMPORTER_BIN=""
FIXTURE=""
FIXTURE_SHA=""
CUSTOM_FIXTURE=0
CONTAINER_STARTED=0
EVIDENCE_PERSISTED=0
PASS=0
FAIL=0
SKIP=0

ok()   { PASS=$((PASS+1)); echo "  ✓ $*"; }
bad()  { FAIL=$((FAIL+1)); echo "  ✗ $*"; }
skip() { SKIP=$((SKIP+1)); echo "  - SKIP $*"; }
die()  { echo "✗ $*" >&2; exit 2; }

persist_evidence() {
  [ -n "$EVIDENCE_DIR" ] || return 0
  [ "$EVIDENCE_PERSISTED" = "1" ] && return 0
  mkdir -p "$EVIDENCE_DIR"
  cp -R "$WORK/." "$EVIDENCE_DIR/" 2>/dev/null || true
  EVIDENCE_PERSISTED=1
}

cleanup() {
  local rc=$?
  trap - EXIT INT TERM
  if [ "$KEEP" = "1" ]; then
    persist_evidence || true
    echo
    echo "== --keep：保留现场（调试后用下面的命令清理）=="
    echo "  临时目录:  $WORK"
    echo "  MySQL:     ${DSN:-（未开始）}"
    if [ "$MYSQL_MODE" = "docker" ] && [ "$CONTAINER_STARTED" = "1" ]; then
      echo "  清理容器:  docker rm -f $CONTAINER"
    fi
    if [ -n "$HUB_PID" ]; then
      echo "  临时 hub:  http://127.0.0.1:${HUB_PORT}  pid=$HUB_PID  清理: kill $HUB_PID"
      echo "  管理员 token 等见: $WORK/keep.env"
    fi
    exit $rc
  fi
  # 默认清理：先停 hub，再删容器，最后删临时目录
  if [ -n "$HUB_PID" ] && kill -0 "$HUB_PID" 2>/dev/null; then
    kill "$HUB_PID" 2>/dev/null || true
    local i
    for i in 1 2 3 4 5 6 7 8 9 10; do
      kill -0 "$HUB_PID" 2>/dev/null || break
      sleep 0.1
    done
    kill -9 "$HUB_PID" 2>/dev/null || true
  fi
  if [ "$MYSQL_MODE" = "docker" ] && [ "$CONTAINER_STARTED" = "1" ]; then
    docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  fi
  persist_evidence || true
  if [ -n "$WORK" ] && [ -d "$WORK" ]; then rm -rf "$WORK"; fi
  exit $rc
}
trap 'exit 130' INT
trap 'exit 143' TERM
trap cleanup EXIT

if [ -n "$HUB_PORT_ARG" ] && [ "$HUB_PORT_ARG" = "8787" ]; then
  die "拒绝使用 8787（本地运行栈 hub 端口，请换 --hub-port）"
fi

resolve_bin() {
  local name="$1" explicit="$2" envval="$3"
  if [ -n "$explicit" ]; then
    [ -x "$explicit" ] || die "$name 不可执行：$explicit"
    echo "$explicit"; return 0
  fi
  if [ -n "$envval" ]; then
    [ -x "$envval" ] || die "$name（来自环境）不可执行：$envval"
    echo "$envval"; return 0
  fi
  local target="" cand
  if command -v cargo >/dev/null 2>&1; then
    target="$(cd "$RUST_DIR" && cargo metadata --no-deps --format-version 1 2>/dev/null | python3 -c 'import sys,json; print(json.load(sys.stdin)["target_directory"])' 2>/dev/null || true)"
  fi
  if [ -n "$target" ] && [ -x "$target/debug/$name" ]; then echo "$target/debug/$name"; return 0; fi
  if [ -x "$HOME/.cargo-target/debug/$name" ]; then echo "$HOME/.cargo-target/debug/$name"; return 0; fi
  if [ -x "$RUST_DIR/target/debug/$name" ]; then echo "$RUST_DIR/target/debug/$name"; return 0; fi
  for cand in "$RUST_DIR"/dist/host-*/"$name"; do
    if [ -x "$cand" ]; then echo "$cand"; return 0; fi
  done
  die "找不到 $name（先 cargo build -p berry-importer -p berry-hub --bins，或用 --importer-bin/--hub-bin 指定）"
}

wait_mysql_docker() {
  local i ok=0
  for i in $(seq 1 120); do
    if python3 - "$MYSQL_PORT" <<'PY' 2>/dev/null
import socket, sys
s = socket.socket(); s.settimeout(0.5)
try:
    s.connect(("127.0.0.1", int(sys.argv[1]))); sys.exit(0)
except Exception:
    sys.exit(1)
PY
    then
      if docker exec "$CONTAINER" mysql -h127.0.0.1 -uroot -proot -N -e 'SELECT 1' >/dev/null 2>&1; then
        if docker exec "$CONTAINER" mysql -h127.0.0.1 -uroot -proot -e "CREATE DATABASE IF NOT EXISTS \`${DB_NAME}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;" >/dev/null 2>&1; then
          ok=1; break
        fi
      fi
    fi
    if [ "$(docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null || echo false)" != "true" ]; then
      docker logs --tail 40 "$CONTAINER" >&2 || true
      die "MySQL 容器已退出（$CONTAINER）"
    fi
    sleep 1
  done
  if [ "$ok" != "1" ]; then
    docker logs --tail 40 "$CONTAINER" >&2 || true
    die "MySQL 容器 120s 内未就绪（$CONTAINER）"
  fi
  echo "  • MySQL 就绪（127.0.0.1:$MYSQL_PORT/$DB_NAME，约 ${i}s）"
}

# ---- 1. 定位二进制 ------------------------------------------------------------
echo "== Berry M4 迁移演练 =="
echo "  工作目录: $WORK"
IMPORTER_BIN="$(resolve_bin berry-importer "$IMPORTER_ARG" "${BERRY_IMPORTER_BIN:-}")"
HUB_BIN="$(resolve_bin berry-hub "$HUB_ARG" "${BERRY_HUB_BIN:-}")"
echo "  importer: $IMPORTER_BIN"
echo "  hub:      $HUB_BIN"

# ---- 2. 准备隔离 MySQL --------------------------------------------------------
if [ "$MYSQL_MODE" = "docker" ]; then
  case "$MYSQL_PORT" in
    33307|33308) die "拒绝使用受保护端口 $MYSQL_PORT（berry-mysql8-test=33307 / berry-mysql-local=33308）" ;;
  esac
  case "$MYSQL_PORT" in ''|*[!0-9]*) die "--port 必须是数字：$MYSQL_PORT" ;; esac
  if python3 - "$MYSQL_PORT" <<'PY' 2>/dev/null
import socket, sys
s = socket.socket(); s.settimeout(0.3)
try:
    s.connect(("127.0.0.1", int(sys.argv[1]))); sys.exit(0)
except Exception:
    sys.exit(1)
PY
  then
    die "端口 $MYSQL_PORT 已被占用（换 --port）"
  fi
  if docker ps -a --format '{{.Names}}' | grep -qx "$CONTAINER"; then
    echo "  • 清理同名残留演练容器 $CONTAINER"
    docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  fi
  echo "  • 启动演练 MySQL 容器 $CONTAINER（mysql:8.4，无持久卷，127.0.0.1:$MYSQL_PORT）"
  docker run -d --name "$CONTAINER" \
    --label berry.rehearsal=1 \
    -e MYSQL_ROOT_PASSWORD=root -e MYSQL_DATABASE="$DB_NAME" \
    -p "127.0.0.1:${MYSQL_PORT}:3306" \
    mysql:8.4 --character-set-server=utf8mb4 --collation-server=utf8mb4_unicode_ci >/dev/null
  CONTAINER_STARTED=1
  wait_mysql_docker
  DSN="mysql://root:root@127.0.0.1:${MYSQL_PORT}/${DB_NAME}"
else
  [ -n "$MYSQL_ARG" ] || die "--mysql 需要 DSN"
  [ "$ALLOW_EXTERNAL" = "1" ] || die "外部 --mysql 会写入该库，必须显式加 --yes 确认（建议用一次性临时库）"
  parsed="$(python3 - "$MYSQL_ARG" <<'PY'
import re, sys
u = sys.argv[1]
m = re.match(r'^mysql://(?:[^@/]+@)?([^/:?]+)(?::(\d+))?/([^/?]+)', u)
if not m:
    print("INVALID")
else:
    print(m.group(1), m.group(2) or "3306", m.group(3))
PY
)"
  [ "$parsed" != "INVALID" ] || die "无法解析 --mysql DSN（应为 mysql://user:pass@host:port/db）"
  DSN_HOST="$(printf '%s' "$parsed" | awk '{print $1}')"
  DSN_PORT="$(printf '%s' "$parsed" | awk '{print $2}')"
  DSN_DB="$(printf '%s' "$parsed" | awk '{print $3}')"
  case "$DSN_PORT" in
    33307|33308) die "拒绝 --mysql 指向受保护端口 $DSN_PORT（berry-mysql8-test / berry-mysql-local）" ;;
  esac
  case "$DSN_DB" in
    mysql|sys|information_schema|performance_schema) die "拒绝 --mysql 指向系统库 $DSN_DB" ;;
  esac
  # 与当前运行栈 quick.env 的 DSN 相同则拒绝（防误写 ~/.berry-rust 正在跑的库）
  if [ -f "$HOME/.berry-rust/quick.env" ]; then
    if python3 - "$HOME/.berry-rust/quick.env" "$MYSQL_ARG" <<'PY'
import sys
try:
    for line in open(sys.argv[1], encoding="utf-8", errors="replace"):
        if line.startswith("MYSQL_DSN="):
            val = line.split("=", 1)[1].strip().strip("'\"")
            sys.exit(0 if val and val == sys.argv[2] else 1)
except Exception:
    pass
sys.exit(1)
PY
    then
      die "拒绝：--mysql 与当前运行栈 ~/.berry-rust/quick.env 的 MYSQL_DSN 相同"
    fi
  fi
  # 可达性探测（DB 需事先建好，演练脚本不 DDL 外部库）
  reach=0
  for i in $(seq 1 10); do
    if python3 - "$DSN_HOST" "$DSN_PORT" <<'PY' 2>/dev/null
import socket, sys
s = socket.socket(); s.settimeout(1)
try:
    s.connect((sys.argv[1], int(sys.argv[2]))); sys.exit(0)
except Exception:
    sys.exit(1)
PY
    then reach=1; break; fi
    sleep 0.5
  done
  [ "$reach" = "1" ] || die "外部 MySQL 不可达：$DSN_HOST:$DSN_PORT"
  DSN="$MYSQL_ARG"
  echo "  • 使用外部临时库：$DSN_HOST:$DSN_PORT/$DSN_DB（结束后不清理该库）"
fi

# ---- 3. 生成 / 复制旧 SQLite fixture -----------------------------------------
if [ -n "$FIXTURE_ARG" ]; then
  [ -f "$FIXTURE_ARG" ] || die "找不到 --fixture 文件：$FIXTURE_ARG"
  cp "$FIXTURE_ARG" "$WORK/legacy/berry.db"
  FIXTURE="$WORK/legacy/berry.db"
  CUSTOM_FIXTURE=1
  echo "  • 使用外部旧库副本：$FIXTURE_ARG（复制到临时目录；原文件只读不动）"
else
  bash "$SCRIPT_DIR/make-legacy-fixture.sh" "$WORK/legacy/berry.db" > "$WORK/fixture.log"
  FIXTURE="$WORK/legacy/berry.db"
  sed 's/^/  /' "$WORK/fixture.log"
fi
FIXTURE_SHA="$(sha256_file "$FIXTURE")"
echo "  • fixture: $FIXTURE"
echo "    sha256=$FIXTURE_SHA size=$(wc -c < "$FIXTURE" | tr -d ' ')B"
{
  echo "fixture=$FIXTURE"
  echo "fixture_sha256=$FIXTURE_SHA"
  echo "fixture_size=$(wc -c < "$FIXTURE" | tr -d ' ')"
  echo "custom_fixture=$CUSTOM_FIXTURE"
} > "$WORK/fixture-info.txt"

HAS_MESSAGES_TABLE="$(sqlite3 "$FIXTURE" "SELECT COUNT(*) FROM sqlite_master WHERE type IN ('table','view') AND name='messages';")"
HAS_CREATED_AT="$(sqlite3 "$FIXTURE" "SELECT COUNT(*) FROM pragma_table_info('sessions') WHERE name='created_at';")"
HAS_UPDATED_AT="$(sqlite3 "$FIXTURE" "SELECT COUNT(*) FROM pragma_table_info('sessions') WHERE name='updated_at';")"
SESSIONS_SQL="$(sqlite3 "$FIXTURE" "SELECT COUNT(*) FROM sessions;")"
if [ "$HAS_MESSAGES_TABLE" = "1" ]; then
  MESSAGES_SQL="$(sqlite3 "$FIXTURE" "SELECT COUNT(*) FROM messages;")"
else
  MESSAGES_SQL="0"
fi
echo "  • SQLite 计数：sessions=$SESSIONS_SQL messages=$MESSAGES_SQL"

# 预期导入的会话 id（合法 id：非空且 ≤64 字符；与 importer 一致按 created_at,id 排序）
if [ "$HAS_CREATED_AT" = "1" ]; then SID_ORDER="created_at, id"; else SID_ORDER="id"; fi
sqlite3 "$FIXTURE" "SELECT id FROM sessions WHERE id IS NOT NULL AND id != '' AND length(id) <= 64 ORDER BY $SID_ORDER;" > "$V/expected-ids.txt"
if [ "$HAS_CREATED_AT" = "1" ] && [ "$HAS_UPDATED_AT" = "1" ]; then
  sqlite3 "$FIXTURE" "SELECT id, created_at, CASE WHEN updated_at IS NULL OR updated_at = 0 THEN created_at ELSE updated_at END FROM sessions WHERE id IS NOT NULL AND id != '' AND length(id) <= 64 ORDER BY $SID_ORDER;" > "$V/expected-session-times.txt"
else
  : > "$V/expected-session-times.txt"
fi

# ---- 4. dry-run（直接 importer + migrate.sh 包装）-----------------------------
echo
echo "== [1/6] dry-run 计数 =="
"$IMPORTER_BIN" legacy --sqlite "$FIXTURE" --mysql "$DSN" --dry-run > "$WORK/dry-run.json" 2> "$WORK/dry-run.err" || {
  sed 's/^/    /' "$WORK/dry-run.err" >&2 || true
  die "berry-importer legacy --dry-run 失败"
}
DRY_SESSIONS="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["sessions_total"])' "$WORK/dry-run.json")"
DRY_MESSAGES="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["messages_total"])' "$WORK/dry-run.json")"
DRY_WARNINGS="$(python3 -c 'import json,sys; print(len(json.load(open(sys.argv[1])).get("warnings",[])))' "$WORK/dry-run.json")"
if out="$(python3 - "$WORK/dry-run.json" "$SESSIONS_SQL" "$MESSAGES_SQL" "$CUSTOM_FIXTURE" <<'PY' 2>&1
import json, sys
rep = json.load(open(sys.argv[1]))
exp_s, exp_m, custom = int(sys.argv[2]), int(sys.argv[3]), sys.argv[4] == "1"
assert rep.get("dry_run") is True, rep
assert rep.get("sessions_total") == exp_s, f"sessions_total={rep.get('sessions_total')} vs sqlite={exp_s}"
assert rep.get("messages_total") == exp_m, f"messages_total={rep.get('messages_total')} vs sqlite={exp_m}"
assert rep.get("sessions_created") == 0 and rep.get("messages_imported") == 0, "dry-run wrote counters"
if not custom:
    assert rep.get("warnings") == [], f"unexpected schema warnings: {rep.get('warnings')}"
print(f"sessions_total={rep['sessions_total']} messages_total={rep['messages_total']} warnings={len(rep.get('warnings', []))}")
PY
)"; then
  ok "berry-importer legacy --dry-run（$out）"
else
  bad "berry-importer legacy --dry-run 校验失败 — $out"
  die "dry-run 报告与 SQLite 不一致，停止演练"
fi

BERRY_QUICK_HOME="$WORK/quick-home" bash "$SCRIPT_DIR/migrate.sh" \
  --legacy "$FIXTURE" --mysql "$DSN" --bin "$IMPORTER_BIN" \
  --backup-dir "$WORK/backups" --dry-run > "$WORK/migrate-dry.log" 2>&1 || {
    sed 's/^/    /' "$WORK/migrate-dry.log" >&2 || true
    die "migrate.sh --dry-run 失败"
  }
if grep -Eq "^  \[legacy\] dry-run sessions: total=${DRY_SESSIONS} .*messages: total=${DRY_MESSAGES} " "$WORK/migrate-dry.log" \
   && ! grep -Eq '^• (claude|codex|opencode|pi|cursor):' "$WORK/migrate-dry.log"; then
  ok "migrate.sh --dry-run（仅 legacy 来源、计数与 importer 一致：sessions=$DRY_SESSIONS messages=$DRY_MESSAGES）"
else
  bad "migrate.sh --dry-run 输出不符合预期（应只选 legacy 且计数一致）"
  sed 's/^/      /' "$WORK/migrate-dry.log" | head -20 >&2 || true
fi

# ---- 5. apply #1 + 备份校验 ---------------------------------------------------
echo
echo "== [2/6] apply 首次导入（migrate.sh --apply，旧库自动备份）=="
mkdir -p "$WORK/backups"
BERRY_QUICK_HOME="$WORK/quick-home" bash "$SCRIPT_DIR/migrate.sh" \
  --legacy "$FIXTURE" --mysql "$DSN" --bin "$IMPORTER_BIN" \
  --backup-dir "$WORK/backups" --apply > "$WORK/apply1.log" 2>&1 || {
    sed 's/^/    /' "$WORK/apply1.log" >&2 || true
    die "migrate.sh --apply（第 1 次）失败"
  }
sed 's/^/  /' "$WORK/apply1.log" | grep -E '已备份|\[legacy\]|导入报告|warn:|✗' || true

list_reports() { ls -t "$WORK/backups"/import-report-*.json 2>/dev/null || true; }
REPORT_APPLY1="$(list_reports | head -1)"
[ -n "$REPORT_APPLY1" ] || die "migrate.sh --apply 未生成 import-report JSON"
python3 - "$REPORT_APPLY1" "$WORK/report-apply1.json" <<'PY'
import json, sys
arr = json.load(open(sys.argv[1]))
rep = None
for x in arr:
    if isinstance(x, dict) and x.get("source") == "legacy":
        rep = x.get("report")
if rep is None and arr:
    rep = arr[0].get("report", arr[0])
assert rep is not None, "no legacy report in import-report JSON"
json.dump(rep, open(sys.argv[2], "w"), ensure_ascii=False, indent=2)
PY

# 备份文件 sha 与 fixture 一致，且原 fixture 未被修改
BACKUP_FILE="$(ls -t "$WORK/backups"/legacy-* 2>/dev/null | head -1 || true)"
if [ -n "$BACKUP_FILE" ] && [ "$(sha256_file "$BACKUP_FILE")" = "$FIXTURE_SHA" ] && [ "$(sha256_file "$FIXTURE")" = "$FIXTURE_SHA" ]; then
  ok "旧 SQLite 已备份且与原件 sha 一致（$(basename "$BACKUP_FILE")），原 fixture 未改动"
else
  bad "旧 SQLite 备份校验失败（backup=${BACKUP_FILE:-无}）"
fi

if out="$(python3 - "$WORK/report-apply1.json" "$DRY_SESSIONS" "$DRY_MESSAGES" "$CUSTOM_FIXTURE" "$V/expected-ids.txt" <<'PY' 2>&1
import json, sys
rep = json.load(open(sys.argv[1]))
ds, dm, custom = int(sys.argv[2]), int(sys.argv[3]), sys.argv[4] == "1"
expected_valid = [l.strip() for l in open(sys.argv[5], encoding="utf-8") if l.strip()]
assert rep.get("dry_run") is False, rep
assert rep.get("sessions_total") == ds, f"sessions_total {rep.get('sessions_total')} != dry-run {ds}"
assert rep.get("messages_total") == dm, f"messages_total {rep.get('messages_total')} != dry-run {dm}"
if not custom:
    assert rep.get("sessions_created") == ds, f"sessions_created {rep.get('sessions_created')} != {ds}"
    assert rep.get("sessions_existing") == 0, f"sessions_existing {rep.get('sessions_existing')} != 0"
    assert rep.get("messages_imported") == dm, f"messages_imported {rep.get('messages_imported')} != {dm}"
    assert rep.get("messages_skipped") == 0, f"messages_skipped={rep.get('messages_skipped')} warnings={rep.get('warnings')}"
    assert rep.get("events_created") == 26, f"expected 26 replay events, got {rep.get('events_created')}"
    assert rep.get("events_deduplicated") == 0, f"events_deduplicated={rep.get('events_deduplicated')}"
    ws = " ".join(rep.get("warnings", []))
    assert "non-zero legacy message_epochs" in ws, f"missing epoch warning: {ws}"
    assert "raw JSON fallback" in ws, f"missing raw-fallback warning: {ws}"
else:
    # 真实旧库副本：允许 importer 按规则跳过非法/孤儿消息；只做对账
    assert rep.get("sessions_existing") == 0, f"目标库非空？sessions_existing={rep.get('sessions_existing')}"
    assert rep.get("sessions_created", 0) >= len(expected_valid), f"sessions_created={rep.get('sessions_created')} < valid={len(expected_valid)}"
    assert rep.get("messages_imported", 0) + rep.get("messages_skipped", 0) == dm, f"messages_imported={rep.get('messages_imported')} + skipped={rep.get('messages_skipped')} != {dm}"
    assert rep.get("events_deduplicated") == 0, f"events_deduplicated={rep.get('events_deduplicated')}"
print(f"sessions_created={rep['sessions_created']}/{rep['sessions_total']} messages_imported={rep['messages_imported']}/{rep['messages_total']} messages_skipped={rep['messages_skipped']} events_created={rep['events_created']} events_dedup={rep['events_deduplicated']} warnings={len(rep.get('warnings', []))}")
PY
)"; then
  ok "apply #1 报告与 dry-run 计数一致（$out）"
else
  bad "apply #1 报告校验失败 — $out"
fi

# ---- 6. apply #2 幂等 ---------------------------------------------------------
echo
echo "== [3/6] apply 二次导入（幂等检查）=="
sleep 2
BERRY_QUICK_HOME="$WORK/quick-home" bash "$SCRIPT_DIR/migrate.sh" \
  --legacy "$FIXTURE" --mysql "$DSN" --bin "$IMPORTER_BIN" \
  --backup-dir "$WORK/backups" --apply > "$WORK/apply2.log" 2>&1 || {
    sed 's/^/    /' "$WORK/apply2.log" >&2 || true
    die "migrate.sh --apply（第 2 次）失败"
  }
sed 's/^/  /' "$WORK/apply2.log" | grep -E '\[legacy\]|导入报告|✗' || true
REPORT_APPLY2="$(list_reports | head -1)"
[ -n "$REPORT_APPLY2" ] || die "二次 apply 未生成 import-report JSON"
[ "$REPORT_APPLY2" != "$REPORT_APPLY1" ] || die "两次 apply 报告文件相同（时间戳碰撞）：$REPORT_APPLY2"
python3 - "$REPORT_APPLY2" "$WORK/report-apply2.json" <<'PY'
import json, sys
arr = json.load(open(sys.argv[1]))
rep = None
for x in arr:
    if isinstance(x, dict) and x.get("source") == "legacy":
        rep = x.get("report")
if rep is None and arr:
    rep = arr[0].get("report", arr[0])
assert rep is not None, "no legacy report in import-report JSON"
json.dump(rep, open(sys.argv[2], "w"), ensure_ascii=False, indent=2)
PY

if out="$(python3 - "$WORK/report-apply1.json" "$WORK/report-apply2.json" "$CUSTOM_FIXTURE" <<'PY' 2>&1
import json, sys
r1 = json.load(open(sys.argv[1]))
r2 = json.load(open(sys.argv[2]))
custom = sys.argv[3] == "1"
assert r2.get("dry_run") is False, r2
assert r2.get("sessions_created") == 0, f"sessions_created={r2.get('sessions_created')} (应为 0)"
assert r2.get("events_created") == 0, f"events_created={r2.get('events_created')} (应为 0)"
assert r2.get("events_deduplicated") == r1.get("events_created"), f"events_deduplicated={r2.get('events_deduplicated')} vs first created={r1.get('events_created')}"
if not custom:
    assert r2.get("sessions_existing") == r2.get("sessions_total"), f"sessions_existing={r2.get('sessions_existing')} total={r2.get('sessions_total')}"
    assert r2.get("messages_imported") == r2.get("messages_total"), f"messages_imported={r2.get('messages_imported')}"
    assert r2.get("messages_skipped") == 0, f"messages_skipped={r2.get('messages_skipped')}"
else:
    assert r2.get("messages_imported") == r1.get("messages_imported"), f"messages_imported={r2.get('messages_imported')} vs first={r1.get('messages_imported')}"
print(f"sessions_created=0 existing={r2['sessions_existing']}/{r2['sessions_total']} events_created=0 dedup={r2['events_deduplicated']} messages_imported={r2['messages_imported']}")
PY
)"; then
  ok "第二次 apply 幂等（$out）"
else
  bad "第二次 apply 幂等校验失败 — $out"
fi

# ---- 7. 起临时 hub -----------------------------------------------------------
echo
echo "== [4/6] 启动临时 berry-hub（隔离端口 + 静态 Admin token）=="
if [ -n "$HUB_PORT_ARG" ]; then
  HUB_PORT="$HUB_PORT_ARG"
  case "$HUB_PORT" in ''|*[!0-9]*) die "--hub-port 必须是数字" ;; esac
  if python3 - "$HUB_PORT" <<'PY' 2>/dev/null
import socket, sys
s = socket.socket(); s.settimeout(0.3)
try:
    s.connect(("127.0.0.1", int(sys.argv[1]))); sys.exit(0)
except Exception:
    sys.exit(1)
PY
  then die "端口 $HUB_PORT 已被占用（换 --hub-port）"; fi
else
  HUB_PORT="$(python3 - <<'PY'
import socket
s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()
PY
)"
fi
[ "$HUB_PORT" != "8787" ] || die "拒绝使用 8787（本地运行栈 hub 端口，请换 --hub-port）"
ADMIN_TOKEN="$(python3 -c 'import secrets; print("rehearsal-admin-" + secrets.token_hex(16))')"
RUNNER_TOKEN="$(python3 -c 'import secrets; print("rehearsal-runner-" + secrets.token_hex(16))')"
mkdir -p "$WORK/blobs"
if [ "$KEEP" = "1" ]; then
  {
    echo "WORK=$WORK"
    echo "DSN=$DSN"
    echo "HUB=http://127.0.0.1:$HUB_PORT"
    echo "HUB_PORT=$HUB_PORT"
    echo "ADMIN_TOKEN=$ADMIN_TOKEN"
    echo "RUNNER_TOKEN=$RUNNER_TOKEN"
    echo "CONTAINER=$CONTAINER"
  } > "$WORK/keep.env"
  chmod 600 "$WORK/keep.env"
fi
HUB="http://127.0.0.1:$HUB_PORT"
BERRY_HUB_BIND="127.0.0.1:$HUB_PORT" \
BERRY_HUB_MYSQL_URL="$DSN" \
BERRY_CLIENT_TOKEN="$ADMIN_TOKEN" \
BERRY_RUNNER_TOKEN="$RUNNER_TOKEN" \
BERRY_BLOB_DIR="$WORK/blobs" \
BERRY_PUBLIC_URL="$HUB" \
RUST_LOG="${RUST_LOG:-warn}" \
  nohup "$HUB_BIN" > "$WORK/hub.log" 2>&1 &
HUB_PID=$!
disown "$HUB_PID" 2>/dev/null || true
echo "$HUB_PID" > "$WORK/hub.pid"
echo "$HUB_PORT" > "$WORK/hub.port"
hub_up=0
for i in $(seq 1 60); do
  if ! kill -0 "$HUB_PID" 2>/dev/null; then
    tail -n 40 "$WORK/hub.log" >&2 || true
    die "临时 berry-hub 启动后退出（见日志）"
  fi
  if curl -fsS --max-time 2 "$HUB/health" > "$V/health.json" 2>/dev/null; then hub_up=1; break; fi
  sleep 0.5
done
[ "$hub_up" = "1" ] || { tail -n 40 "$WORK/hub.log" >&2 || true; die "临时 berry-hub 30s 内未健康"; }
echo "  • hub 就绪：$HUB（pid $HUB_PID，admin token: ***${ADMIN_TOKEN: -6}）"

# ---- 8. API 校验 --------------------------------------------------------------
echo
echo "== [5/6] hub API 校验（健康/登录/会话/快照/时间线/搜索）=="

# 8.1 health
code="$(curl -sS --max-time 10 -o "$V/health.json" -w '%{http_code}' "$HUB/health" || echo 000)"
if [ "$code" = "200" ] && out="$(python3 - "$V/health.json" <<'PY' 2>&1
import json, sys
d = json.load(open(sys.argv[1]))
assert d.get("status") == "ok" and d.get("dbOk") is True, d
print(f"status=ok dbOk=true version={d.get('version')} protocol={d.get('protocolVersion')}")
PY
)"; then ok "GET /health 200（$out）"; else bad "GET /health 失败（code=$code）$out"; fi

# 8.2 静态 Admin token
code="$(curl -sS --max-time 10 -o "$V/me-admin.json" -w '%{http_code}' -H "Authorization: Bearer $ADMIN_TOKEN" "$HUB/api/v1/auth/me" || echo 000)"
if [ "$code" = "200" ] && out="$(python3 - "$V/me-admin.json" <<'PY' 2>&1
import json, sys
d = json.load(open(sys.argv[1]))
assert d.get("scopes") == "admin" and d.get("user") is None, d
print("scopes=admin user=null")
PY
)"; then ok "静态 Admin token：GET /api/v1/auth/me 200（$out）"; else bad "静态 Admin token /auth/me 失败（code=$code）$out"; fi

# 8.3 注册首用户 + 登录（仅全新库 needsBootstrap=true；外部已有用户的库跳过）
code="$(curl -sS --max-time 10 -o "$V/bootstrap.json" -w '%{http_code}' "$HUB/api/v1/bootstrap" || echo 000)"
NEEDS_BOOT="$(python3 -c 'import json,sys; print("1" if json.load(open(sys.argv[1])).get("needsBootstrap") else "0")' "$V/bootstrap.json" 2>/dev/null || echo 0)"
if [ "$code" = "200" ] && [ "$NEEDS_BOOT" = "1" ]; then
  reg_code="$(curl -sS --max-time 10 -o "$V/register.json" -w '%{http_code}' -X POST -H 'content-type: application/json' \
    --data-binary '{"username":"rehearsal_admin","password":"rehearsal-pass-12345"}' "$HUB/api/v1/auth/register" || echo 000)"
  login_code="$(curl -sS --max-time 10 -o "$V/login.json" -w '%{http_code}' -X POST -H 'content-type: application/json' \
    --data-binary '{"username":"rehearsal_admin","password":"rehearsal-pass-12345"}' "$HUB/api/v1/auth/login" || echo 000)"
  USER_TOKEN="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("accessToken",""))' "$V/login.json" 2>/dev/null || true)"
  me_code="000"
  if [ -n "$USER_TOKEN" ]; then
    me_code="$(curl -sS --max-time 10 -o "$V/me-user.json" -w '%{http_code}' -H "Authorization: Bearer $USER_TOKEN" "$HUB/api/v1/auth/me" || echo 000)"
  fi
  if { [ "$reg_code" = "201" ] || [ "$reg_code" = "200" ]; } && [ "$login_code" = "200" ] && [ -n "$USER_TOKEN" ] && [ "$me_code" = "200" ] \
     && out="$(python3 - "$V/me-user.json" <<'PY' 2>&1
import json, sys
d = json.load(open(sys.argv[1]))
assert d.get("scopes") == "client" and (d.get("user") or {}).get("username") == "rehearsal_admin", d
assert d.get("namespace") == "default", d
print(f"user={(d.get('user') or {}).get('username')} namespace={d.get('namespace')} scopes={d.get('scopes')} token_len=64")
PY
)"; then
    ok "注册首用户（$reg_code）+ 登录换 token（$login_code）+ /auth/me（$out）"
  else
    bad "注册/登录校验失败（register=$reg_code login=$login_code me=$me_code）$out"
  fi
else
  if [ "$code" = "200" ]; then
    skip "注册/登录（外部库已有用户，needsBootstrap=false）"
  else
    bad "GET /api/v1/bootstrap 失败（code=$code）"
  fi
fi

# 8.4 会话列表（Admin 全 namespace）
code="$(curl -sS --max-time 15 -o "$V/sessions.json" -w '%{http_code}' -H "Authorization: Bearer $ADMIN_TOKEN" "$HUB/api/v1/sessions?limit=500" || echo 000)"
if [ "$code" = "200" ] && out="$(python3 - "$V/sessions.json" "$V/expected-ids.txt" "$V/expected-session-times.txt" "$CUSTOM_FIXTURE" <<'PY' 2>&1
import json, sys
d = json.load(open(sys.argv[1]))
sessions = d.get("sessions") or []
by_id = {s["id"]: s for s in sessions}
expected = [l.strip() for l in open(sys.argv[2], encoding="utf-8") if l.strip()]
missing = [e for e in expected if e not in by_id]
assert not missing, f"missing sessions: {missing}"
custom = sys.argv[4] == "1"
# 时间戳保留（有 created_at/updated_at 列时）
for line in open(sys.argv[3], encoding="utf-8"):
    parts = line.strip().split("|")
    if len(parts) < 3:
        continue
    sid, created, updated = parts[0], int(parts[1]), int(parts[2])
    s = by_id.get(sid)
    if s is not None:
        assert int(s.get("createdAt", -1)) == created, f"{sid} createdAt={s.get('createdAt')} != {created}"
        assert int(s.get("updatedAt", -1)) == updated, f"{sid} updatedAt={s.get('updatedAt')} != {updated}"
if not custom:
    assert len(sessions) == 3 and set(by_id) == set(expected), f"sessions={sorted(by_id)} expected={sorted(expected)}"
    prof = {
        "11111111-1111-4111-8111-111111111111": ("Alpha 迁移演练", "alpha", "default", "claude", "claude-sonnet-5", "/work/alpha", 14),
        "33333333-3333-4333-8333-333333333333": ("Beta 会话", "beta", "team-b", "codex", None, "/work/beta", 10),
        "55555555-5555-4555-8555-555555555555": ("Gamma 长内容", "gamma", "default", "claude", "glm-5.4", "/work/gamma", 2),
    }
    for sid, (title, tag, ns, agent, model, cwd, last_seq) in prof.items():
        s = by_id[sid]
        assert s.get("title") == title, (sid, "title", s.get("title"))
        assert s.get("tag") == tag, (sid, "tag", s.get("tag"))
        assert s.get("namespace") == ns, (sid, "namespace", s.get("namespace"))
        assert s.get("agent") == agent, (sid, "agent", s.get("agent"))
        assert s.get("model") == model, (sid, "model", s.get("model"))
        assert s.get("cwd") == cwd, (sid, "cwd", s.get("cwd"))
        assert int(s.get("lastSeq", -1)) == last_seq, (sid, "lastSeq", s.get("lastSeq"), last_seq)
for sid in expected:
    s = by_id[sid]
    print(f"sample: {sid[:8]}… tag={s.get('tag')} ns={s.get('namespace')} title={s.get('title')} agent={s.get('agent')} model={s.get('model')} lastSeq={s.get('lastSeq')}")
print(f"count={len(sessions)}")
PY
)"; then
  ok "会话列表：全部导入会话可见且元数据/时间戳/事件序一致（$out）"
else
  bad "会话列表校验失败（code=$code）— $out"
fi

# 8.5 用户 namespace 隔离（有用户 token 时）
NONDEFAULT_ID="$(sqlite3 "$FIXTURE" "SELECT id FROM sessions WHERE namespace IS NOT NULL AND namespace != 'default' AND length(id) <= 64 LIMIT 1;" 2>/dev/null || true)"
if [ -n "$USER_TOKEN" ]; then
  ucode="$(curl -sS --max-time 10 -o "$V/user-sessions.json" -w '%{http_code}' -H "Authorization: Bearer $USER_TOKEN" "$HUB/api/v1/sessions?limit=500" || echo 000)"
  if [ "$ucode" = "200" ] && out="$(python3 - "$V/user-sessions.json" "$CUSTOM_FIXTURE" <<'PY' 2>&1
import json, sys
d = json.load(open(sys.argv[1]))
ss = d.get("sessions") or []
assert ss, "user sees no sessions"
assert all(s.get("namespace") == "default" for s in ss), [(s.get("id"), s.get("namespace")) for s in ss]
if sys.argv[2] != "1":
    ids = {s["id"] for s in ss}
    assert ids == {"11111111-1111-4111-8111-111111111111", "55555555-5555-4555-8555-555555555555"}, ids
print(f"user sees {len(ss)} default session(s): {[s.get('tag') for s in ss]}")
PY
  )"; then ok "用户 token 仅见 default namespace 会话（$out）"; else bad "用户 namespace 隔离校验失败（code=$ucode）— $out"; fi
  if [ -n "$NONDEFAULT_ID" ]; then
    u404="$(curl -sS --max-time 10 -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $USER_TOKEN" "$HUB/api/v1/sessions/$NONDEFAULT_ID/snapshot" || echo 000)"
    a200="$(curl -sS --max-time 10 -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $ADMIN_TOKEN" "$HUB/api/v1/sessions/$NONDEFAULT_ID/snapshot" || echo 000)"
    if [ "$u404" = "404" ] && [ "$a200" = "200" ]; then
      ok "跨 namespace 会话隔离（用户访问 ${NONDEFAULT_ID:0:8}… → 404；Admin → 200）"
    else
      bad "跨 namespace 隔离异常（user=$u404 admin=$a200）"
    fi
  else
    skip "跨 namespace 隔离（fixture 没有非 default 会话）"
  fi
else
  skip "用户 namespace 隔离（无用户 token）"
fi

# 8.6 逐会话：快照 / 消息投影 / 时间线事件
custom_checked=0
while IFS= read -r sid; do
  [ -n "$sid" ] || continue
  if [ "$CUSTOM_FIXTURE" = "1" ] && [ "$custom_checked" -ge 20 ]; then
    echo "  - 外部 fixture 会话较多，仅校验前 20 个"
    break
  fi
  custom_checked=$((custom_checked+1))
  short="${sid:0:8}"
  snap_code="$(curl -sS --max-time 20 -o "$V/snap-$sid.json" -w '%{http_code}' -H "Authorization: Bearer $ADMIN_TOKEN" "$HUB/api/v1/sessions/$sid/snapshot?limit=200" || echo 000)"
  ev_code="$(curl -sS --max-time 20 -o "$V/events-$sid.json" -w '%{http_code}' -H "Authorization: Bearer $ADMIN_TOKEN" "$HUB/api/v1/sessions/$sid/events?limit=500" || echo 000)"
  msg_code="$(curl -sS --max-time 20 -o "$V/msgs-$sid.json" -w '%{http_code}' -H "Authorization: Bearer $ADMIN_TOKEN" "$HUB/api/v1/sessions/$sid/messages?limit=500" || echo 000)"
  if [ "$HAS_MESSAGES_TABLE" = "1" ]; then
    sql_msgs="$(sqlite3 "$FIXTURE" "SELECT COUNT(*) FROM messages WHERE session_id='$sid';")"
  else
    sql_msgs="0"
  fi

  # 快照
  if [ "$snap_code" = "200" ] && out="$(python3 - "$V/snap-$sid.json" "$sid" "$CUSTOM_FIXTURE" <<'PY' 2>&1
import json, sys
d = json.load(open(sys.argv[1]))
sid, custom = sys.argv[2], sys.argv[3] == "1"
assert (d.get("session") or {}).get("id") == sid, f"session.id mismatch: {(d.get('session') or {}).get('id')}"
assert isinstance(d.get("cursor"), dict) and "epoch" in d["cursor"] and "seq" in d["cursor"], d.get("cursor")
assert isinstance(d.get("recentEvents"), list), "recentEvents missing"
assert isinstance(d.get("state"), dict), "state missing"
evs = d["recentEvents"]
for i, e in enumerate(evs):
    assert e.get("sessionId") == sid, f"event[{i}].sessionId={e.get('sessionId')}"
    assert e.get("epoch") == 0, f"event[{i}].epoch={e.get('epoch')}"
    assert e.get("origin") == "replay", f"event[{i}].origin={e.get('origin')}"
    assert e.get("seq") == i + 1, f"event[{i}].seq={e.get('seq')} (expected {i + 1})"
    src = e.get("source") or {}
    assert src.get("kind") == "agent" and src.get("agent") == "legacy" and src.get("backend") == "legacy-sqlite", src
    assert (e.get("payload") or {}).get("type"), f"event[{i}] missing payload.type"
types = [(e.get("payload") or {}).get("type") for e in evs]
prof = {
    "11111111-1111-4111-8111-111111111111": ["message.settled", "thinking.settled", "tool.started", "tool.completed", "tool.failed", "message.settled", "error.occurred", "error.occurred", "message.settled", "thinking.settled", "tool.started", "tool.completed", "plan.updated", "message.settled"],
    "33333333-3333-4333-8333-333333333333": ["message.settled", "context.compaction.summary", "context.compaction.summary", "tool.completed", "error.occurred", "goal.updated", "goal.cleared", "message.settled", "message.settled", "error.occurred"],
    "55555555-5555-4555-8555-555555555555": ["message.settled", "message.settled"],
}
if not custom:
    assert types == prof[sid], f"event types mismatch: {types}"
    assert int((d.get("session") or {}).get("lastSeq", -1)) == len(prof[sid]), f"lastSeq={(d.get('session') or {}).get('lastSeq')}"
    assert d["cursor"] == {"epoch": 0, "seq": len(prof[sid])}, f"cursor={d['cursor']}"
    assert "mode" in d["state"] and "tools" in d["state"], f"state keys={list(d['state'])[:8]}"
print(f"events={len(evs)} seq=1..{len(evs)} origin=replay epoch=0 cursor={d['cursor']['epoch']}:{d['cursor']['seq']} types={types}")
PY
  )"; then
    ok "会话 $short 快照（session/cursor/state + replay 事件不变量）— $out"
  else
    bad "会话 $short 快照校验失败（code=$snap_code）— $out"
  fi

  # 时间线 GET /events
  if [ "$ev_code" = "200" ] && out="$(python3 - "$V/events-$sid.json" "$V/snap-$sid.json" "$sid" "$CUSTOM_FIXTURE" <<'PY' 2>&1
import json, sys
d = json.load(open(sys.argv[1]))
snap = json.load(open(sys.argv[2]))
custom = sys.argv[4] == "1"
assert d.get("kind") == "events", f"kind={d.get('kind')}"
evs = d.get("events")
assert isinstance(evs, list), "events missing"
if not custom:
    assert len(evs) == len(snap["recentEvents"]), f"events={len(evs)} vs snapshot={len(snap['recentEvents'])}"
    assert [e.get("eventId") for e in evs] == [e.get("eventId") for e in snap["recentEvents"]], "event ids differ from snapshot"
    assert d.get("hasMore") is False, f"hasMore={d.get('hasMore')}"
    assert [e.get("seq") for e in evs] == list(range(1, len(evs) + 1)), "seq not 1..N"
    print(f"timeline events={len(evs)} seq=1..{len(evs)} hasMore=false types={[e['payload']['type'] for e in evs][:4]}…")
else:
    print(f"timeline events={len(evs)} kind=events")
PY
  )"; then
    ok "会话 $short 时间线 GET /events — $out"
  else
    bad "会话 $short 时间线校验失败（code=$ev_code）— $out"
  fi

  # 消息投影 GET /messages
  if [ "$msg_code" = "200" ] && out="$(python3 - "$V/msgs-$sid.json" "$sid" "$sql_msgs" "$CUSTOM_FIXTURE" <<'PY' 2>&1
import json, sys
d = json.load(open(sys.argv[1]))
sid, exp_n, custom = sys.argv[2], int(sys.argv[3]), sys.argv[4] == "1"
msgs = d.get("messages")
assert isinstance(msgs, list), "messages missing"
if exp_n <= 500:
    assert len(msgs) == exp_n, f"hub messages={len(msgs)} vs sqlite={exp_n}"
else:
    assert len(msgs) == 500, f"hub messages={len(msgs)} (limit 500, sqlite={exp_n})"
seqs = [m.get("seq") for m in msgs]
assert seqs == sorted(seqs) and len(set(seqs)) == len(seqs), f"seqs not ascending/unique: {seqs[:10]}"
assert all(m.get("sessionId") == sid for m in msgs), "sessionId mismatch"
by_seq = {m.get("seq"): m for m in msgs}
def text_of(m):
    c = m.get("content") or {}
    return c.get("text") if c.get("type") == "text" else None
if not custom:
    if sid == "11111111-1111-4111-8111-111111111111":
        assert by_seq[1]["role"] == "user" and "hello alpha" in (text_of(by_seq[1]) or ""), by_seq[1]
        assert by_seq[1].get("localId") == "local-a1", f"localId={by_seq[1].get('localId')}"
        assert by_seq[2]["role"] == "assistant" and "kestrel-42" in (text_of(by_seq[2]) or ""), by_seq[2]
        assert (by_seq[3].get("content") or {}).get("type") == "legacy", "msg-a3 should be raw legacy"
        assert "kiwi-88" in (text_of(by_seq[5]) or ""), by_seq[5]
        assert text_of(by_seq[13]) == "System notice from event", by_seq[13]
        assert (by_seq[14].get("content") or {}).get("type") == "legacy", "msg-a14 should be raw legacy"
        assert (by_seq[14].get("content") or {}).get("raw") == {"unexpected": "shape", "value": 1}, by_seq[14]
    elif sid == "33333333-3333-4333-8333-333333333333":
        assert text_of(by_seq[1]) == "hello beta 你好", by_seq[1]
        assert text_of(by_seq[2]) == "Beta answer 迁移完成", by_seq[2]
        assert text_of(by_seq[9]) == "Alt event text 备用包装", by_seq[9]
        assert text_of(by_seq[10]) == "Wrapped event text AgentEvent 包装", by_seq[10]
        assert (by_seq[7].get("content") or {}).get("type") == "legacy", "msg-b7 should be raw legacy"
        assert (by_seq[11].get("content") or {}).get("type") == "legacy", "msg-b11 should be raw legacy"
    elif sid == "55555555-5555-4555-8555-555555555555":
        c2 = text_of(by_seq[2]) or ""
        assert "zephyr-99" in c2 and "zstd" in c2 and len(c2) > 300, f"zstd blob content len={len(c2)}: {c2[:80]}"
        assert text_of(by_seq[3]) == "agy reply 来自 agy", by_seq[3]
        assert (by_seq[4].get("content") or {}).get("type") == "legacy", "msg-c4 should be raw legacy"
        c5 = by_seq[5].get("content") or {}
        assert c5.get("type") == "legacy" and c5.get("raw") == "legacy plain text row not json", c5
roles = {}
for m in msgs:
    roles[m.get("role")] = roles.get(m.get("role"), 0) + 1
sample = ""
if msgs:
    m0 = msgs[0]
    sample = f" sample_seq1={(text_of(m0) or str((m0.get('content') or {}).get('type')))[:44]!r}"
print(f"messages={len(msgs)} roles={roles}{sample}")
PY
  )"; then
    ok "会话 $short 消息投影 — $out"
  else
    bad "会话 $short 消息投影校验失败（code=$msg_code）— $out"
  fi
done < "$V/expected-ids.txt"

# 8.7 搜索（message_search FULLTEXT + 会话元数据）
echo "  · 搜索验证"
search_req() { # name q [sessionId] -> echoes HTTP code
  local name="$1" q="$2" sid="${3:-}"
  if [ -n "$sid" ]; then
    curl -sS --max-time 20 -G -o "$V/search-$name.json" -w '%{http_code}' \
      -H "Authorization: Bearer $ADMIN_TOKEN" --data-urlencode "q=$q" --data-urlencode "sessionId=$sid" "$HUB/api/v1/search" || echo 000
  else
    curl -sS --max-time 20 -G -o "$V/search-$name.json" -w '%{http_code}' \
      -H "Authorization: Bearer $ADMIN_TOKEN" --data-urlencode "q=$q" "$HUB/api/v1/search" || echo 000
  fi
}
search_check() { # desc code file q want_session want_msg want_substr
  local desc="$1" code="$2" file="$3" q="$4" ws="${5:-}" wm="${6:-}" wsub="${7:-}" out
  if [ "$code" = "200" ] && out="$(python3 - "$file" "$q" "$ws" "$wm" "$wsub" <<'PY' 2>&1
import json, sys
d = json.load(open(sys.argv[1]))
q, ws, wm, wsub = sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5]
ss = d.get("sessions") or []
mm = d.get("messages") or []
if ws:
    assert any(s.get("id") == ws for s in ss), f"session {ws} not in {[(s.get('id'), s.get('tag')) for s in ss]}"
if wm:
    hits = [m for m in mm if m.get("messageId") == wm]
    assert hits, f"message {wm} not in {[m.get('messageId') for m in mm]}"
    if wsub:
        assert any(wsub in (h.get("snippet") or "") for h in hits), f"snippet for {wm} lacks {wsub!r}: {[h.get('snippet') for h in hits]}"
print(f"q={q!r} sessions={[s.get('tag') for s in ss][:3]} messages={len(mm)} hit={wm or '-'}")
PY
)"; then
    ok "$desc — $out"
  else
    bad "$desc（code=$code）— $out"
  fi
}

if [ "$CUSTOM_FIXTURE" = "0" ]; then
  ID_A="11111111-1111-4111-8111-111111111111"
  ID_C="55555555-5555-4555-8555-555555555555"
  code="$(search_req alpha "alpha")";                 search_check "搜索会话元数据 q=alpha（sessions 命中 + 消息命中）" "$code" "$V/search-alpha.json" "alpha" "$ID_A" "msg-a1" ""
  code="$(search_req cjk "迁移")";                    search_check "搜索 CJK 消息 q=迁移（ngram）" "$code" "$V/search-cjk.json" "迁移" "$ID_A" "msg-a1" ""
  code="$(search_req kestrel "kestrel-42")";          search_check "搜索 assistant 文本 q=kestrel-42" "$code" "$V/search-kestrel.json" "kestrel-42" "" "msg-a2" "kestrel-42"
  code="$(search_req zephyr "zephyr-99")";            search_check "搜索 zstd BLOB 解压文本 q=zephyr-99" "$code" "$V/search-zephyr.json" "zephyr-99" "" "msg-c2" "zephyr-99"
  code="$(search_req nebula "nebula-55")";            search_check "搜索 codex event 文本 q=nebula-55" "$code" "$V/search-nebula.json" "nebula-55" "" "msg-a8" ""
  code="$(search_req scoped "迁移" "$ID_A")"
  if [ "$code" = "200" ] && out="$(python3 - "$V/search-scoped.json" "$ID_A" <<'PY' 2>&1
import json, sys
d = json.load(open(sys.argv[1]))
sid = sys.argv[2]
assert d.get("sessions") == [], f"expected sessions=[] for scoped search, got {d.get('sessions')}"
mm = d.get("messages") or []
assert mm, "scoped search returned no messages"
assert all(m.get("sessionId") == sid for m in mm), [(m.get("sessionId"), m.get("messageId")) for m in mm]
ids = {m.get("messageId") for m in mm}
assert {"msg-a1", "msg-a3"} <= ids, ids
print(f"q='迁移' sessionId={sid[:8]}… messages={[(m.get('messageId'), m.get('seq')) for m in mm]}")
PY
  )"; then
    ok "会话内搜索 q=迁移&sessionId=… — $out"
  else
    bad "会话内搜索失败（code=$code）— $out"
  fi
  # 搜索参数校验（空 q -> 400）
  bad_code="$(curl -sS --max-time 10 -G -o "$V/search-empty.json" -w '%{http_code}' -H "Authorization: Bearer $ADMIN_TOKEN" --data-urlencode "q=   " "$HUB/api/v1/search" || echo 000)"
  if [ "$bad_code" = "400" ]; then ok "搜索空 q 返回 400"; else bad "搜索空 q 期望 400 实际 $bad_code"; fi
elif [ -n "$SEARCH_TERM" ]; then
  code="$(search_req custom "$SEARCH_TERM")"
  if [ "$code" = "200" ] && out="$(python3 - "$V/search-custom.json" <<'PY' 2>&1
import json, sys
d = json.load(open(sys.argv[1]))
ss = d.get("sessions") or []; mm = d.get("messages") or []
print(f"sessions={len(ss)} messages={len(mm)}")
PY
)"; then ok "外部 fixture 搜索 q=$SEARCH_TERM — $out"; else bad "外部 fixture 搜索失败（code=$code）— $out"; fi
else
  skip "搜索（外部 fixture 未提供 --search-term；可加 --search-term <词>）"
fi

# ---- 9. 汇总 + 证据 -----------------------------------------------------------
echo
echo "== [6/6] 汇总 =="
{
  echo "rehearsal legacy import summary"
  echo "fixture_sha256=$FIXTURE_SHA custom=$CUSTOM_FIXTURE sessions=$SESSIONS_SQL messages=$MESSAGES_SQL"
  echo "dry_run: sessions_total=$DRY_SESSIONS messages_total=$DRY_MESSAGES warnings=$DRY_WARNINGS"
  python3 - "$WORK/report-apply1.json" "$WORK/report-apply2.json" <<'PY'
import json, sys
try:
    r1 = json.load(open(sys.argv[1]))
    print("apply1: sessions_created=%s messages_imported=%s events_created=%s events_dedup=%s" % (
        r1.get("sessions_created"), r1.get("messages_imported"), r1.get("events_created"), r1.get("events_deduplicated")))
except Exception:
    print("apply1: n/a")
try:
    r2 = json.load(open(sys.argv[2]))
    print("apply2: sessions_created=%s sessions_existing=%s events_created=%s events_dedup=%s messages_imported=%s" % (
        r2.get("sessions_created"), r2.get("sessions_existing"), r2.get("events_created"), r2.get("events_deduplicated"), r2.get("messages_imported")))
except Exception:
    print("apply2: n/a")
PY
  echo "checks: PASS=$PASS FAIL=$FAIL SKIP=$SKIP"
} > "$WORK/evidence-summary.txt"
cat "$WORK/evidence-summary.txt" | sed 's/^/  /'
if [ -n "$EVIDENCE_DIR" ]; then
  persist_evidence
  echo "  • 证据已复制到：$EVIDENCE_DIR"
elif [ "$KEEP" = "1" ]; then
  echo "  • 现场保留在：$WORK"
fi
echo "== 结果：$PASS 通过 / $FAIL 失败 / $SKIP 跳过 =="
[ "$FAIL" -eq 0 ]
