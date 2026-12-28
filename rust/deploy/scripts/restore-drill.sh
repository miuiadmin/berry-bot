#!/usr/bin/env bash
# Berry Rust 恢复演练：把一份备份（backup.sh / nightly-backup.sh 产出的 berry-<时间> 目录）
# 按 docs/quickstart.md §3.4「恢复」的步骤还原到一次性 MySQL 容器 + 临时 blob 目录，
# 核对数据可用（迁移账本、表行数、blob 与 files.sha256 一一对应），可选起一个临时 hub
# 对恢复库验 /health，然后清理。**绝不触碰生产/本地运行栈**（只读备份目录）。
#
# 用法：
#   bash rust/deploy/scripts/restore-drill.sh --backup <备份目录> [选项]
# 选项：
#   --backup <dir>        备份目录（含 mysql-*.sql.gz、blobs.tar.gz、MANIFEST.txt、SHA256SUMS）
#   --port <p>            一次性 MySQL 容器宿主端口（默认 33311；拒绝 3306/33306/33307/33308/33309/33310）
#   --container <name>    一次性容器名（默认 berry-mysql-restore-drill）
#   --mysql-image <img>   MySQL 镜像（默认 mysql:8.4）
#   --hub-bin <path>      给上则用恢复库起一个临时 hub（随机空闲端口）验 /health ok+dbOk，再关掉
#   --work-dir <dir>      临时工作目录（默认 mktemp -d；结束删除，--keep 时保留）
#   --keep                保留容器 / 恢复目录供检查（结束打印清理命令）
#   --skip-hub            与 --hub-bin 同义（不验 hub）
#   -h, --help
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/../../.." && pwd)"

BACKUP=""; PORT=33311; CONTAINER="berry-mysql-restore-drill"; IMAGE="mysql:8.4"
HUB_BIN=""; WORK_ARG=""; KEEP=0
while [ $# -gt 0 ]; do
  case "$1" in
    --backup) BACKUP="${2:?}"; shift 2 ;;
    --backup=*) BACKUP="${1#*=}"; shift ;;
    --port) PORT="${2:?}"; shift 2 ;;
    --port=*) PORT="${1#*=}"; shift ;;
    --container) CONTAINER="${2:?}"; shift 2 ;;
    --container=*) CONTAINER="${1#*=}"; shift ;;
    --mysql-image) IMAGE="${2:?}"; shift 2 ;;
    --mysql-image=*) IMAGE="${1#*=}"; shift ;;
    --hub-bin) HUB_BIN="${2:?}"; shift 2 ;;
    --hub-bin=*) HUB_BIN="${1#*=}"; shift ;;
    --work-dir) WORK_ARG="${2:?}"; shift 2 ;;
    --work-dir=*) WORK_ARG="${1#*=}"; shift ;;
    --keep) KEEP=1; shift ;;
    --skip-hub) HUB_BIN=""; shift ;;
    -h|--help) sed -n '2,18p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "restore-drill: 未知参数 $1" >&2; exit 2 ;;
  esac
done

usage_fail() { echo "restore-drill: $*" >&2; exit 2; }
[ -n "$BACKUP" ] || { sed -n '2,18p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; echo "" >&2; echo "restore-drill: 缺少 --backup <备份目录>" >&2; exit 2; }
[ -d "$BACKUP" ] || usage_fail "没有备份目录 $BACKUP"
case "$PORT" in 3306|33306|33307|33308|33309|33310) usage_fail "--port $PORT 是运行栈/测试/演练/对账在用端口，拒绝" ;; esac

SQL_GZ=$(ls "$BACKUP"/mysql-*.sql.gz 2>/dev/null | head -1 || true)
[ -n "$SQL_GZ" ] || usage_fail "备份目录里没有 mysql-*.sql.gz"
[ -f "$BACKUP/MANIFEST.txt" ] || usage_fail "备份目录里没有 MANIFEST.txt"
DB=$(sed -n 's/^mysql_dsn_db=//p' "$BACKUP/MANIFEST.txt" | head -1)
DB="${DB:-berry}"
case "$DB" in *[!A-Za-z0-9_]*) usage_fail "MANIFEST 里的库名不合规：$DB" ;; esac

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}'
  else shasum -a 256 "$1" | awk '{print $1}'; fi
}

command -v docker >/dev/null 2>&1 || usage_fail "没有 docker"
if docker ps -a --format '{{.Names}}' 2>/dev/null | grep -qx "$CONTAINER"; then
  usage_fail "容器 $CONTAINER 已存在——上一次演练留着？先 docker rm -f $CONTAINER"
fi
if (exec 3<>"/dev/tcp/127.0.0.1/$PORT") 2>/dev/null; then
  usage_fail "127.0.0.1:$PORT 已被占用"
fi

if [ -n "$WORK_ARG" ]; then WORK="$WORK_ARG"; mkdir -p "$WORK"; else WORK="$(mktemp -d "${TMPDIR:-/tmp}/berry-restore-drill.XXXXXX")"; fi
chmod 700 "$WORK"
CONTAINER_STARTED=0
HUB_PID=""
cleanup() {
  local rc=$?
  if [ -n "$HUB_PID" ]; then kill "$HUB_PID" 2>/dev/null || true; wait "$HUB_PID" 2>/dev/null || true; fi
  if [ "$KEEP" = 1 ]; then
    echo ""
    echo "（--keep）保留：容器 $CONTAINER（端口 $PORT）、工作目录 $WORK"
    echo "  清理：docker rm -f $CONTAINER; rm -rf '$WORK'"
  else
    if [ "$CONTAINER_STARTED" = 1 ]; then docker rm -f "$CONTAINER" >/dev/null 2>&1 || true; fi
    rm -rf "$WORK"
  fi
  exit $rc
}
trap cleanup EXIT

PASS=0; FAIL=0
ok() { PASS=$((PASS+1)); echo "  ✔ $*"; }
bad() { FAIL=$((FAIL+1)); echo "  ✘ $*" >&2; }

echo "== Berry Rust 恢复演练 =="
echo "备份：$BACKUP"
echo "库：$DB  容器：$CONTAINER（$IMAGE，127.0.0.1:$PORT）  工作目录：$WORK"

# ---------- 1) 校验备份完整性 ----------
echo "-- 1) 校验 SHA256SUMS"
if [ -f "$BACKUP/SHA256SUMS" ]; then
  if ( cd "$BACKUP" && while read -r sum name; do
        [ -n "${name:-}" ] || continue
        [ "$(sha256_of "$name")" = "$sum" ] || { echo "校验和不对：$name" >&2; exit 1; }
      done < SHA256SUMS ); then
    ok "SHA256SUMS 里 $(grep -c . "$BACKUP/SHA256SUMS") 个文件全部对得上"
  else
    bad "SHA256SUMS 校验失败——备份不完整/被改过，不演练"
    exit 1
  fi
else
  bad "没有 SHA256SUMS（backup.sh 应会写）"
fi

# ---------- 2) 一次性 MySQL 容器 ----------
echo "-- 2) 起一次性 MySQL 容器 $CONTAINER"
docker run --rm -d --name "$CONTAINER" -p "127.0.0.1:$PORT:3306" -e MYSQL_ROOT_PASSWORD=root "$IMAGE" >/dev/null
CONTAINER_STARTED=1
READY=0
for i in $(seq 1 90); do
  if docker exec "$CONTAINER" mysqladmin ping -h 127.0.0.1 -uroot -proot --silent >/dev/null 2>&1; then READY=1; echo "  就绪（${i}s）"; break; fi
  sleep 1
done
[ "$READY" = 1 ] || { bad "MySQL 90s 内没就绪"; docker logs --tail 20 "$CONTAINER" >&2 || true; exit 1; }
docker exec "$CONTAINER" mysql -uroot -proot -e "CREATE DATABASE IF NOT EXISTS \`$DB\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci" >/dev/null 2>&1
ok "容器起来了，建了库 $DB（utf8mb4 / utf8mb4_unicode_ci，与生产一致）"

# ---------- 3) 还原 MySQL（quickstart §3.4：gunzip -c … | mysql） ----------
echo "-- 3) 还原 MySQL dump（$SQL_GZ → $DB）"
T0=$(date +%s)
if gunzip -c "$SQL_GZ" | docker exec -i "$CONTAINER" mysql -uroot -proot "$DB" 2>"$WORK/mysql-restore.err"; then
  T1=$(date +%s)
  ok "MySQL dump 还原完成（$((T1 - T0))s）"
else
  bad "MySQL dump 还原失败"; tail -20 "$WORK/mysql-restore.err" >&2 || true; exit 1
fi

# ---------- 4) 还原 blobs ----------
BLOB_DIR=""
if [ -f "$BACKUP/blobs.tar.gz" ]; then
  echo "-- 4) 还原 blobs（blobs.tar.gz）"
  mkdir -p "$WORK/data"
  if tar -xzf "$BACKUP/blobs.tar.gz" -C "$WORK/data" 2>"$WORK/blobs-restore.err"; then
    BLOB_DIR="$WORK/data/blobs"
    if [ -d "$BLOB_DIR" ]; then
      ok "blobs 解开到 $BLOB_DIR（$(find "$BLOB_DIR" -type f | wc -l | tr -d ' ') 个文件，$(du -sh "$BLOB_DIR" | awk '{print $1}')）"
    else
      # 备份里也可能直接是 blob 根（tar -czf "$DEST/blobs.tar.gz" "$BLOB_DIR" 的回退形状）
      CAND=$(find "$WORK/data" -maxdepth 1 -mindepth 1 -type d | head -1)
      [ -n "$CAND" ] && BLOB_DIR="$CAND" && ok "blobs 解开到 $BLOB_DIR"
      [ -d "$BLOB_DIR" ] || { bad "解开的 blobs 里没有目录"; exit 1; }
    fi
  else
    bad "blobs.tar.gz 解开失败"; tail -10 "$WORK/blobs-restore.err" >&2 || true; exit 1
  fi
else
  echo "-- 4) 备份里没有 blobs.tar.gz，跳过 blobs"
fi

# ---------- 5) 数据核对 ----------
echo "-- 5) 数据核对（恢复库）"
q() { docker exec "$CONTAINER" mysql -uroot -proot --batch -N "$DB" -e "$1" 2>/dev/null; }
num() { q "$1" | head -1 | tr -d '[:space:]'; }

MIG_TOTAL=$(num "SELECT COUNT(*) FROM _sqlx_migrations")
MIG_FAILED=$(num "SELECT COUNT(*) FROM _sqlx_migrations WHERE success = 0")
MIG_MAX=$(num "SELECT COALESCE(MAX(version), 0) FROM _sqlx_migrations WHERE success = 1")
[ "${MIG_FAILED:-1}" = 0 ] && ok "_sqlx_migrations：$MIG_TOTAL 条全部 success=1，最大版本 $MIG_MAX" || bad "_sqlx_migrations 有失败记录（$MIG_FAILED 条）"
[ "${MIG_MAX:-0}" -gt 0 ] || bad "恢复库里没有迁移账本（_sqlx_migrations 空）—— dump 不完整？"

SESSIONS=$(num "SELECT COUNT(*) FROM sessions")
MESSAGES=$(num "SELECT COUNT(*) FROM messages")
EVENTS=$(num "SELECT COUNT(*) FROM session_events")
MACHINES=$(num "SELECT COUNT(*) FROM machines")
USERS=$(num "SELECT COUNT(*) FROM users")
FILES=$(num "SELECT COUNT(*) FROM files")
SEARCH=$(num "SELECT COUNT(*) FROM message_search")
echo "  sessions=$SESSIONS messages=$MESSAGES session_events=$EVENTS machines=$MACHINES users=$USERS files=$FILES message_search=$SEARCH"
[ "${SESSIONS:-0}" -gt 0 ] && ok "会话表非空（$SESSIONS）" || bad "sessions 为空"
[ "${MESSAGES:-0}" -gt 0 ] && ok "消息表非空（$MESSAGES）" || bad "messages 为空"
[ "${EVENTS:-0}" -gt 0 ] && ok "事件表非空（$EVENTS）" || bad "session_events 为空"
[ "${SEARCH:-0}" -gt 0 ] && ok "搜索索引非空（$SEARCH）" || echo "  （message_search 为空：不算失败，可能是新库还没消息）"

# blob ↔ files.sha256 一一对应（content-addressed `<root>/<sha[..2]>/<sha>`）
if [ -n "$BLOB_DIR" ]; then
  SHAS=$(q "SELECT DISTINCT sha256 FROM files WHERE sha256 IS NOT NULL AND LENGTH(sha256) = 64")
  N_SHA=0; N_MISS=0; FIRST_MISS=""
  while IFS= read -r sha; do
    [ -n "${sha:-}" ] || continue
    N_SHA=$((N_SHA+1))
    if [ ! -f "$BLOB_DIR/${sha:0:2}/$sha" ]; then N_MISS=$((N_MISS+1)); [ -n "$FIRST_MISS" ] || FIRST_MISS="$sha"; fi
  done <<< "$SHAS"
  if [ "$N_MISS" = 0 ]; then
    ok "blobs 与 files.sha256 对得上：$N_SHA/$N_SHA 个内容都存在"
  else
    bad "blobs 缺 $N_MISS/$N_SHA 个（首个 $FIRST_MISS）——blobs.tar.gz 与 dump 不是同一时刻？"
  fi
fi

# ---------- 6) 可选：临时 hub 对着恢复库验 /health ----------
if [ -n "$HUB_BIN" ]; then
  echo "-- 6) 临时 hub 启动验 /health（$HUB_BIN）"
  if [ ! -x "$HUB_BIN" ]; then
    bad "--hub-bin 不存在或不可执行：$HUB_BIN"
  else
    HUB_PORT=$(python3 - <<'PY'
import socket
s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()
PY
)
    HUB_LOG="$WORK/drill-hub.log"
    (
      export BERRY_HUB_BIND="127.0.0.1:$HUB_PORT"
      export BERRY_HUB_MYSQL_URL="mysql://root:root@127.0.0.1:$PORT/$DB"
      export BERRY_BLOB_DIR="${BLOB_DIR:-$WORK/data/blobs}"
      export BERRY_CLIENT_TOKEN="drill-client-token"
      export BERRY_RUNNER_TOKEN="drill-runner-token"
      export BERRY_ALERTS_DISABLED=1
      export BERRY_NOTIFY_TURN_END=off
      exec "$HUB_BIN"
    ) >"$HUB_LOG" 2>&1 &
    HUB_PID=$!
    HUB_OK=0
    for i in $(seq 1 40); do
      if ! kill -0 "$HUB_PID" 2>/dev/null; then break; fi
      BODY=$(curl -fsS -m 2 "http://127.0.0.1:$HUB_PORT/health" 2>/dev/null || true)
      if [ -n "$BODY" ]; then
        if printf '%s' "$BODY" | python3 -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if d.get("status")=="ok" and d.get("dbOk") is True else 1)' 2>/dev/null; then
          HUB_OK=1
          echo "  /health: $(printf '%s' "$BODY" | python3 -c 'import json,sys; d=json.load(sys.stdin); print("status=%s version=%s build=%s dbOk=%s" % (d.get("status"), d.get("version"), d.get("build"), d.get("dbOk")))' 2>/dev/null)"
          break
        fi
      fi
      sleep 0.5
    done
    kill "$HUB_PID" 2>/dev/null || true
    wait "$HUB_PID" 2>/dev/null || true
    HUB_PID=""
    if [ "$HUB_OK" = 1 ]; then
      ok "hub 对着恢复库起来且 /health ok（dbOk=true）"
    else
      bad "hub 没能在恢复库上给出 /health ok —— 看日志末 20 行："
      tail -20 "$HUB_LOG" >&2 || true
    fi
  fi
fi

# ---------- 7) 汇总 ----------
echo ""
if [ "$FAIL" = 0 ]; then
  echo "PASS: 恢复演练通过（$PASS 项）；备份：$(basename "$BACKUP")"
  exit 0
fi
echo "FAIL: 恢复演练 $FAIL 项失败（$PASS 项通过）" >&2
exit 1
