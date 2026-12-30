#!/usr/bin/env bash
# hub-swap.sh — 在中枢主机上换中枢二进制。deploy-hub.sh 上传完会调用它；对着一个已上传的目录也可以直接调。
#
# 顺序：锁 → 校验 → 迁移预检（对生产库逐条比 SHA-384）→ 备份 → 留回滚件 → 换 → 健康门禁 → API 冒烟
#       → 门禁不过就回滚 → 台账。预检不过是在换之前停下的：换上去再崩，就又是一次停机；
#       冒烟不过也是回滚：「起来了但会话建不出来」不该等用户去发现（host/hub-smoke.py，不调用模型）。
#
# 用法：
#   hub-swap.sh --dir <目录> --label <标签> [--commit <sha>] [--expect-live <构建>] [--no-backup] [--no-smoke] [--dry-run]
#   hub-swap.sh --status        现状：在跑的构建、last-good、库里最大的迁移、台账
#   hub-swap.sh --smoke         只对正在跑的中枢做一轮 API 冒烟（随时可用）
#   <目录> 里要有：berry-hub、SHA256SUMS、migrations/（与二进制同一个提交的迁移文件，deploy-hub.sh 会放进去）、
#   berry-importer（可选，有就一并换）、backup.sh（可选，缺了就不备份）、host/hub-smoke.py（可选，缺了就不做冒烟）。
#   --dry-run 只做预检：没有 berry-hub 也可以，用来在构建之前先看一份迁移目录能不能上生产。
#   --expect-live <构建>  拿到锁之后核对的线上构建（deploy-hub.sh 上传前从 /health 读到的）：对不上就不换。
# 退出码：0 换好并健康；1 新构建没过门禁、已回滚；2 回滚后仍不健康，或主机/数据库异常，需要人看；
#         3 迁移预检不过，或换装开始后线上构建变了（没有换）；4 另一个换装正在进行；5 参数或文件不对。
set -euo pipefail

# 默认值是生产主机上的路径；BERRY_HUB_* 覆盖只给 selftest.sh（沙盒）用。
BIN_DIR="${BERRY_HUB_BIN_DIR:-/opt/berry-rust/bin}"
UNIT="${BERRY_HUB_UNIT:-berry-rust-hub.service}"
RESCUE_UNIT="${BERRY_HUB_RESCUE_UNIT:-berry-rust-hub-rescue.service}"
ENV_FILE="${BERRY_HUB_ENV_FILE:-/etc/berry/hub.env}"
HEALTH_URL="${BERRY_HUB_HEALTH_URL:-http://127.0.0.1:8787/health}"
PUBLIC_URL="${BERRY_HUB_PUBLIC_URL:-https://berry.ucyy.cn}"
MYSQL="${BERRY_HUB_MYSQL:-/opt/mysql-berry/bin/mysql}"
LEDGER="${BERRY_HUB_LEDGER:-/opt/berry-rust/deploys.log}"
LOCK="${BERRY_HUB_LOCK:-/run/berry-hub-swap.lock}"
GATE_SECS="${BERRY_HUB_GATE_SECS:-30}"      # 最多等这么久看到健康
GATE_SOAK="${BERRY_HUB_GATE_SOAK:-8}"       # 并且要连续健康这么久，才算过了门禁
# 令牌先抹掉再看日志（web 的 JWT、websocket 的 token=、hub.env 里的 URL/密钥）
REDACT='s/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/<jwt>/g; s/(token=)[A-Za-z0-9._-]+/\1<redacted>/g; s/(BERRY_[A-Z_]*(KEY|SECRET|PASSWORD|TOKEN|URL)=).*/\1<redacted>/g'

fail() { echo "✗ $2"; exit "$1"; }
sha12() { sha256sum "$1" 2>/dev/null | cut -c1-12; }
envval() { grep -E "^$1=" "$ENV_FILE" | head -1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//"; }
ledger() {  # ledger <result> [note]
  mkdir -p "$(dirname "$LEDGER")"
  printf '%s label=%s commit=%s sha=%s result=%s%s\n' "$(date '+%F %T')" "${LABEL:-status}" "${COMMIT:-unknown}" \
    "${NEW_SHA:-unknown}" "$1" "${2:+ $2}" >> "$LEDGER"
}
hub_log() {  # 中枢日志，已抹掉令牌
  journalctl -u "$UNIT" --no-pager -o short-iso -n "${1:-12}" 2>/dev/null | sed -E "$REDACT" \
    | grep -vE 'outbound notification sinks|relay: what the hub' | cut -c1-230
}
healthy() {
  [ "$(systemctl is-active "$UNIT" 2>/dev/null)" = active ] || return 1
  local body; body=$(curl -fsS -m 3 "$HEALTH_URL" 2>/dev/null) || return 1
  grep -q '"status":"ok"' <<< "$body" && grep -q '"dbOk":true' <<< "$body"
}
wait_healthy() {  # 连续健康 GATE_SOAK 秒才算；单元一旦 failed（撞到启动上限）就不再等
  local deadline=$(( $(date +%s) + $1 )) ok_since=0 now
  while :; do
    now=$(date +%s)
    if healthy; then [ "$ok_since" -gt 0 ] || ok_since=$now; else ok_since=0; fi
    [ "$ok_since" -gt 0 ] && [ $(( now - ok_since )) -ge "$GATE_SOAK" ] && return 0
    [ "$(systemctl is-active "$UNIT" 2>/dev/null)" = failed ] && return 1
    [ "$now" -lt "$deadline" ] || return 1
    sleep 1
  done
}

# ---------- database access（凭据只进环境变量，从不打印） ----------
DB_HOST= DB_PORT= DB_USER= DB_PASS= DB_NAME=
load_db_env() {
  local url; url=$(envval BERRY_HUB_MYSQL_URL); [ -n "$url" ] || return 1
  local DBV=()
  mapfile -d '' -t DBV < <(python3 -c '
import sys, urllib.parse as p
u = p.urlsplit(sys.argv[1])
print("\0".join([u.hostname or "127.0.0.1", str(u.port or 3306), p.unquote(u.username or ""), p.unquote(u.password or ""), u.path.lstrip("/")]), end="")' "$url")
  DB_HOST=${DBV[0]:-127.0.0.1}; DB_PORT=${DBV[1]:-3306}; DB_USER=${DBV[2]:-}; DB_PASS=${DBV[3]:-}; DB_NAME=${DBV[4]:-berry}
}
db() { MYSQL_PWD="$DB_PASS" "$MYSQL" --protocol=TCP -N -B -h"$DB_HOST" -P"$DB_PORT" -u"$DB_USER" "$DB_NAME" -e "$1" 2> >(grep -v 'Using a password' >&2 || true); }

# ---------- status ----------
if [ "${1:-}" = "--status" ]; then
  echo "中枢：$(systemctl is-active "$UNIT")（重启计数 $(systemctl show "$UNIT" -p NRestarts --value)，自 $(systemctl show "$UNIT" -p ActiveEnterTimestamp --value)）"
  echo "/health：$(curl -fsS -m 3 "$HEALTH_URL" 2>/dev/null | head -c 300 || echo 无响应)"
  echo "磁盘上的构建：$(sha12 "$BIN_DIR/berry-hub")  $(date -r "$BIN_DIR/berry-hub" '+%F %T' 2>/dev/null)"
  echo "last-good：    $(sha12 "$BIN_DIR/berry-hub.last-good" || echo 无)"
  echo "回滚件：       $(ls -t "$BIN_DIR"/berry-hub.prev-* 2>/dev/null | head -3 | xargs -n1 basename 2>/dev/null | tr '\n' ' ')"
  echo "护栏：StartLimitBurst=$(systemctl show "$UNIT" -p StartLimitBurst --value) OnFailure=$(systemctl show "$UNIT" -p OnFailure --value) watch=$(systemctl is-active berry-rust-hub-watch.timer 2>/dev/null)"
  if load_db_env 2>/dev/null; then
    echo "库里最大的迁移：$(db 'select max(version) from _sqlx_migrations' 2>/dev/null | head -1)（$(db 'select description from _sqlx_migrations order by version desc limit 1' 2>/dev/null | head -1)）"
  fi
  echo "最近的换装："
  if [ -f "$LEDGER" ]; then tail -5 "$LEDGER" | sed 's/^/  /'; else echo "  （还没有台账）"; fi
  echo "最近的自愈："; journalctl -t berry-hub-rescue --no-pager -o short-iso -n 3 2>/dev/null | grep -v '^--' | cut -c1-200 | sed 's/^/  /' || true
  exit 0
fi

# ---------- --smoke：只做 API 冒烟 ----------
if [ "${1:-}" = "--smoke" ]; then
  HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  [ -f "$HERE/hub-smoke.py" ] || fail 5 "$HERE 里没有 hub-smoke.py"
  echo "API 冒烟（对着正在跑的中枢；会建一个临时会话再删掉）："
  set +e
  BERRY_CLIENT_TOKEN="$(envval BERRY_CLIENT_TOKEN)" python3 "$HERE/hub-smoke.py" --base "${HEALTH_URL%/health}" "${@:2}" 2>&1 | sed -E "$REDACT" | sed 's/^/  /'
  rc=${PIPESTATUS[0]}
  set -e
  case "$rc" in 0) echo "✔ 中枢能用" ;; 2) echo "✔ 中枢能用（有警告）" ;; *) echo "✗ 中枢起着，但有用不了的地方（退出码 $rc）" ;; esac
  exit "$rc"
fi

# ---------- arguments ----------
DIR=; LABEL=; COMMIT=; BACKUP=1; DRY=0; SMOKE=1; NEW_SHA=unknown; EXPECT_LIVE=
while [ $# -gt 0 ]; do
  case "$1" in
    --dir) DIR="${2:?}"; shift 2 ;;
    --label) LABEL="${2:?}"; shift 2 ;;
    --commit) COMMIT="${2:?}"; shift 2 ;;
    --expect-live) EXPECT_LIVE="${2:?}"; shift 2 ;;
    --no-backup) BACKUP=0; shift ;;
    --no-smoke) SMOKE=0; shift ;;
    --dry-run) DRY=1; shift ;;
    --window-override) WINDOW_OVERRIDE="${2:?}"; shift 2 ;;
    --window-override=*) WINDOW_OVERRIDE="${1#*=}"; shift ;;
    -h|--help) sed -n '2,19p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) fail 5 "未知参数：$1" ;;
  esac
done
[ -n "$DIR" ] && [ -n "$LABEL" ] || fail 5 "用法：hub-swap.sh --dir <目录> --label <标签> [--commit <sha>] [--no-backup] [--no-smoke] [--dry-run]；或 hub-swap.sh --status / --smoke"
case "$LABEL" in *[!A-Za-z0-9._-]*) fail 5 "标签只能用字母、数字、. _ -：$LABEL" ;; esac
[ -d "$DIR/migrations" ] && ls "$DIR"/migrations/*.sql >/dev/null 2>&1 || fail 5 "$DIR/migrations/ 里没有迁移文件——预检需要与二进制同一个提交的迁移（deploy-hub.sh 会放进去）"
[ -x "$DIR/berry-hub" ] || [ "$DRY" = 1 ] || fail 5 "$DIR 里没有可执行的 berry-hub"
if [ -x "$DIR/berry-hub" ]; then
  [ -f "$DIR/SHA256SUMS" ] || fail 5 "$DIR 里没有 SHA256SUMS"
  ( cd "$DIR" && grep -E '  berry-(hub|importer)$' SHA256SUMS | sha256sum -c --quiet ) || fail 5 "SHA256SUMS 对不上：上传不完整"
  NEW_SHA=$(sha12 "$DIR/berry-hub")
fi
[ -f "$ENV_FILE" ] || fail 2 "没有 $ENV_FILE"
[ -x "$MYSQL" ] || fail 2 "没有 $MYSQL"
T_START=$(date +%s)
# D3 / A-03: optional quiet-window guard (`BERRY_HUB_DEPLOY_WINDOW="HH:MM-HH:MM"`,
# e.g. "02:00-06:00"). When set, swaps outside the window require `--window-override <reason>`.
if [ -n "${BERRY_HUB_DEPLOY_WINDOW:-}" ] && [ "${DRY:-0}" != 1 ]; then
  W_START="${BERRY_HUB_DEPLOY_WINDOW%-*}"
  W_END="${BERRY_HUB_DEPLOY_WINDOW#*-}"
  NOW_HM="$(date '+%H:%M')"
  IN_WIN=0
  if [[ "$W_START" < "$W_END" ]]; then
    [[ ! "$NOW_HM" < "$W_START" && ! "$NOW_HM" > "$W_END" ]] && IN_WIN=1
  else
    [[ ! "$NOW_HM" < "$W_START" || ! "$NOW_HM" > "$W_END" ]] && IN_WIN=1
  fi
  if [ "$IN_WIN" = 0 ] && [ -z "${WINDOW_OVERRIDE:-}" ]; then
    fail 3 "当前时间 $NOW_HM 不在换装窗口 ${BERRY_HUB_DEPLOY_WINDOW} 内；紧急发布请显式传 --window-override <原因>"
  fi
  if [ -n "${WINDOW_OVERRIDE:-}" ]; then
    ledger "window-override" "reason=${WINDOW_OVERRIDE// /_}"
  fi
fi

# ---------- the lock: one swap at a time ----------
exec 9>"$LOCK" || fail 2 "打不开锁 $LOCK"
flock -n 9 || fail 4 "另一个换装正在进行（$LOCK）"

# ---------- the live build is the one this deploy started from ----------
# deploy-hub.sh 把上传前 /health 报的构建传进来（--expect-live）。上传要一分钟，这期间另一个换装可能已经
# 完成：那时这里带来的构建落后于线上，换上去就是把别人刚上的改动顶掉。对不上就不换。
# 中枢不回答 /health 时不拦（停机中的换装必须能走）；线上已经是这次要上的提交也不拦（走下面的「已在跑」）。
running_build() { curl -fsS -m 3 "$HEALTH_URL" 2>/dev/null | python3 -c 'import json,sys; print(json.load(sys.stdin).get("build") or "")' 2>/dev/null || echo ""; }
if [ -n "$EXPECT_LIVE" ]; then
  RUNNING_BUILD=$(running_build)
  if [ -z "$RUNNING_BUILD" ]; then
    echo "⚠ 中枢不回答 $HEALTH_URL，无法核对换装开始时的构建（$EXPECT_LIVE）"
  elif [ "$RUNNING_BUILD" != "$EXPECT_LIVE" ] && { [ -z "${COMMIT:-}" ] || case "$COMMIT" in "$RUNNING_BUILD"*) false ;; *) true ;; esac; }; then
    ledger refused "live-build-changed expected=$EXPECT_LIVE running=$RUNNING_BUILD"
    fail 3 "换装开始后线上构建变了：开始时是 $EXPECT_LIVE，现在是 $RUNNING_BUILD——另一个换装先完成了，这次带来的构建可能落后于它。没有换：重新运行 deploy-hub.sh，从新的 tip 构建。"
  fi
fi

load_db_env || fail 2 "读不到 $ENV_FILE 里的 BERRY_HUB_MYSQL_URL"
APPLIED=$(db "select version, HEX(checksum) from _sqlx_migrations where success = 1 order by version") || fail 2 "连不上数据库或读不到 _sqlx_migrations"
APPLIED_MAX=0; APPLIED_SHAS=" "

# ---------- migration pre-flight：sqlx 给每个迁移记的是文件内容的 SHA-384 ----------
declare -A FSHA=() FDESC=()
for f in "$DIR"/migrations/*.sql; do
  v=$(basename "$f"); v=${v%%_*}
  [[ $v =~ ^[0-9]+$ ]] || fail 5 "迁移文件名不以编号开头：$(basename "$f")"
  v=$((10#$v))   # 文件名带前导零（0001），库里记的是整数（1）
  [ -z "${FSHA[$v]:-}" ] || fail 3 "迁移预检不过：两个迁移同为版本 $v（${FDESC[$v]} 和 $(basename "$f")）——编号必须唯一"
  FSHA[$v]=$(sha384sum "$f" | awk '{print tolower($1)}'); FDESC[$v]=$(basename "$f")
done
while IFS=$'\t' read -r v hx; do
  [ -n "${v:-}" ] || continue
  hx=${hx,,}
  if [ -z "${FSHA[$v]:-}" ]; then
    fail 3 "迁移预检不过：库里有版本 $v，这个构建里没有（sqlx VersionMissing）——构建落后于数据库，换上去中枢起不来。从分支 tip 重新构建。"
  fi
  [ "${FSHA[$v]}" = "$hx" ] || fail 3 "迁移预检不过：版本 $v（${FDESC[$v]}）的内容与库里记下的校验和不一致（sqlx VersionMismatch）——已提交的迁移不能改内容，也不能换编号。"
  APPLIED_MAX=$v; APPLIED_SHAS="$APPLIED_SHAS$hx "
done <<< "$APPLIED"
NEW_MIGRATIONS=()
for v in $(printf '%s\n' "${!FSHA[@]}" | sort -n); do
  if ! printf '%s\n' "$APPLIED" | grep -qE "^${v}$(printf '\t')"; then
    [ "$v" -gt "$APPLIED_MAX" ] || fail 3 "迁移预检不过：版本 $v（${FDESC[$v]}）比库里最大的 $APPLIED_MAX 还小却没有打过——编号不能重排。"
    case "$APPLIED_SHAS" in *" ${FSHA[$v]} "*)
      fail 3 "迁移预检不过：版本 $v（${FDESC[$v]}）的内容和库里已打过的某个迁移一模一样——同一个迁移不能换个编号再打一遍（那段 SQL 再跑会失败，中枢起不来）。" ;;
    esac
    NEW_MIGRATIONS+=("$v ${FDESC[$v]}")
  fi
done
N_APPLIED=$(printf '%s\n' "$APPLIED" | grep -c . || true)
if [ ${#NEW_MIGRATIONS[@]} -eq 0 ]; then MIG_NOTE="无新迁移"; else MIG_NOTE="会新打：${NEW_MIGRATIONS[*]}"; fi
echo "迁移预检通过：库里 $N_APPLIED 条逐一对得上；$MIG_NOTE"
[ "$DRY" = 1 ] && [ ! -x "$DIR/berry-hub" ] && { echo "（--dry-run：只看了迁移，没有换）"; exit 0; }

LIVE_SHA=$(sha12 "$BIN_DIR/berry-hub")
echo "现在：$LIVE_SHA → 换成：$NEW_SHA（label=$LABEL commit=${COMMIT:-unknown}）"
[ "$DRY" = 1 ] && { echo "（--dry-run：预检到此为止，没有换）"; exit 0; }
# 留一份这个构建自己的迁移快照：hub-rollback.sh 回滚到它时拿它和生产库逐条对 SHA-384（缺了只能跳过对账）
MIG_ROOT="${BERRY_HUB_MIGRATIONS_ROOT:-/opt/berry-rust/migrations}"
if mkdir -p "$MIG_ROOT/$NEW_SHA" 2>/dev/null; then
  cp -a "$DIR"/migrations/*.sql "$MIG_ROOT/$NEW_SHA"/ 2>/dev/null || true
fi

if [ "$LIVE_SHA" = "$NEW_SHA" ]; then
  if healthy; then echo "✔ 这个构建已经在磁盘上并且在跑，不换。"; exit 0; fi
  echo "这个构建已经在磁盘上，重新拉起"
  systemctl stop "$UNIT" 2>/dev/null || true; systemctl reset-failed "$UNIT" 2>/dev/null || true; systemctl start "$UNIT"
  wait_healthy "$GATE_SECS" && { echo "✔ 已重新拉起并通过健康门禁"; ledger ok "restarted"; exit 0; } || { hub_log 15; fail 2 "拉起后不健康，需要人看"; }
fi

# ---------- backup ----------
BACKUP_DIR=none
if [ "$BACKUP" = 1 ] && [ -f "$DIR/backup.sh" ]; then
  echo "备份中…"
  bf=$(mktemp)
  if ! ( export PATH="$(dirname "$MYSQL"):$PATH" BERRY_HUB_MYSQL_URL="$(envval BERRY_HUB_MYSQL_URL)" BERRY_BLOB_DIR="$(envval BERRY_BLOB_DIR)"
         bash "$DIR/backup.sh" --mysql-container none --blob-dir "$(envval BERRY_BLOB_DIR)" --env-file "$ENV_FILE" --backup-dir /root/berry-backups ) > "$bf" 2>&1; then
    cat "$bf"; rm -f "$bf"; fail 2 "备份失败，不换"
  fi
  grep -E '^•|^  ' "$bf" | sed 's/^/  /' || true
  BACKUP_DIR=$(awk '/^== Berry Rust 备份 → /{print $6}' "$bf"); rm -f "$bf"
  [ -d "$BACKUP_DIR" ] || fail 2 "备份目录「$BACKUP_DIR」不存在，不换"
  [ -d /root/berry-backups ] || fail 2 "备份根目录 /root/berry-backups 不见了，不换"
else
  echo "（跳过备份）"
fi

# ---------- swap ----------
cd "$BIN_DIR"
# 上传来的构建还在，才动中枢。这里的脚本在它的 ssh 断掉之后还可能活着，而发起部署的那一头
# 一看连接断了就把上传目录清了：2026-12-29 22:48 那次构建没有换上去，中枢却被停了又在旧
# 构建上拉起，台账还记成「主机护栏回滚」（护栏没有跑过）。
[ -f "$DIR/berry-hub" ] || fail 2 "上传的构建不在了（$DIR/berry-hub）：没有动中枢"
cp -p berry-hub "berry-hub.prev-$LABEL"
if [ -x "$DIR/berry-importer" ]; then
  cp -p berry-importer "berry-importer.prev-$LABEL"
  install -m 755 "$DIR/berry-importer" berry-importer.new && mv -f berry-importer.new berry-importer
fi
install -m 755 "$DIR/berry-hub" berry-hub.new && mv -f berry-hub.new berry-hub \
  || fail 2 "构建换不到磁盘上（$DIR/berry-hub）：没有停中枢"
systemctl stop "$UNIT" 2>/dev/null || true
systemctl reset-failed "$UNIT" 2>/dev/null || true
systemctl start "$UNIT"
RESTARTS_AFTER_START=$(systemctl show "$UNIT" -p NRestarts --value)
echo "已换上并启动，等健康门禁（最多 ${GATE_SECS}s，要连续健康 ${GATE_SOAK}s）…"

# ---------- health gate ----------
wait_healthy "$GATE_SECS" || true
REASONS=()
[ "$(sha12 "$BIN_DIR/berry-hub")" = "$NEW_SHA" ] || REASONS+=("磁盘上的构建已经不是本次换上的")
[ "$(systemctl is-active "$UNIT")" = active ] || REASONS+=("中枢不是 active 状态")
[ "$(systemctl show "$UNIT" -p NRestarts --value)" = "$RESTARTS_AFTER_START" ] || REASONS+=("启动之后又重启过")
healthy || REASONS+=("/health 不正常")
PUB_CODE=$(curl -sS -o /dev/null -m 10 -w '%{http_code}' "$PUBLIC_URL/health" 2>/dev/null || echo 000)
[ "$PUB_CODE" = 200 ] || REASONS+=("公网 $PUBLIC_URL/health 回 $PUB_CODE")
AUTH_CODE=$(curl -sS -o /dev/null -m 10 -w '%{http_code}' -X POST "$PUBLIC_URL/api/v1/sessions" 2>/dev/null || echo 000)
[ "$AUTH_CODE" = 401 ] || REASONS+=("公网未登录 POST /api/v1/sessions 回 $AUTH_CODE（应为 401）")
# /health 报的构建号（hub 自 build.rs 起才有；构建号 = 构建时所在提交的短哈希）
LIVE_BUILD=$(curl -fsS -m 3 "$HEALTH_URL" 2>/dev/null | python3 -c 'import json,sys; print(json.load(sys.stdin).get("build") or "")' 2>/dev/null || echo "")
if [ -n "$LIVE_BUILD" ] && [ -n "${COMMIT:-}" ]; then
  case "$COMMIT" in "$LIVE_BUILD"*) ;; *) REASONS+=("/health 报的构建是 $LIVE_BUILD，不是这次换上的 $COMMIT") ;; esac
fi
DB_MAX=$(db "select max(version) from _sqlx_migrations" 2>/dev/null | head -1 || echo "?")
EXPECT_MAX=$APPLIED_MAX; [ ${#NEW_MIGRATIONS[@]} -gt 0 ] && EXPECT_MAX=${NEW_MIGRATIONS[-1]%% *}
[ "$DB_MAX" = "$EXPECT_MAX" ] || REASONS+=("库里最大的迁移是 $DB_MAX，应为 $EXPECT_MAX")

# ---------- API 冒烟：起来了还要能用（机器回连、WebSocket 握手、会话列表、建一个临时会话再删掉） ----------
SMOKE_NOTE="未做"
if [ ${#REASONS[@]} -eq 0 ] && [ "$SMOKE" = 1 ]; then
  if [ -f "$DIR/host/hub-smoke.py" ]; then
    echo "API 冒烟…"
    set +e
    BERRY_CLIENT_TOKEN="$(envval BERRY_CLIENT_TOKEN)" python3 "$DIR/host/hub-smoke.py" --base "${HEALTH_URL%/health}" 2>&1 | sed -E "$REDACT" | sed 's/^/  /'
    SMOKE_RC=${PIPESTATUS[0]}
    set -e
    case "$SMOKE_RC" in 0) SMOKE_NOTE="冒烟通过" ;; 2) SMOKE_NOTE="冒烟通过（有警告）" ;; *) REASONS+=("API 冒烟不过（见上）"); SMOKE_NOTE="冒烟不过" ;; esac
  else
    echo "  ⚠ $DIR/host/hub-smoke.py 不在，没有做 API 冒烟"
  fi
fi

# 回滚件只留最近 N 份（host/hub-prune.sh，和本脚本一起上传）：它只收拾旧的回滚件，成不成都不改变这次换装的结果。
# BERRY_DEPLOY_KEEP_ROLLBACK=0 关掉。
prune_rollbacks() {  # prune_rollbacks <hub|web>
  local keep="${BERRY_DEPLOY_KEEP_ROLLBACK:-10}"
  [ "$keep" = 0 ] && return 0
  if [ ! -f "$DIR/host/hub-prune.sh" ]; then
    echo "  ⚠ $DIR/host/hub-prune.sh 不在，旧回滚件没有清理"
    return 0
  fi
  bash "$DIR/host/hub-prune.sh" --apply --only "$1" --keep "$keep" --quiet 2>&1 | sed 's/^/  /' || true
}

if [ ${#REASONS[@]} -eq 0 ]; then
  ledger ok "applied_max=$DB_MAX backup=$BACKUP_DIR $MIG_NOTE $SMOKE_NOTE"
  prune_rollbacks hub
  echo "✔ 换好并通过门禁：$LIVE_SHA → $NEW_SHA，用时 $(( $(date +%s) - T_START ))s；库里最大迁移 $DB_MAX；$MIG_NOTE；$SMOKE_NOTE；备份 $BACKUP_DIR"
  exit 0
fi

# ---------- rollback ----------
echo "✗ 新构建没有过门禁：${REASONS[*]}"
echo "—— 中枢日志最后几行（令牌已抹去）——"; hub_log 15 | sed 's/^/  /'
# 中枢撞到启动上限时，主机上的 berry-hub-rescue 会自己换回 last-good：先让它做完，别和它抢
if [ "$(systemctl is-active "$UNIT" 2>/dev/null)" != active ] || [ "$(sha12 "$BIN_DIR/berry-hub")" != "$NEW_SHA" ]; then
  for _ in $(seq 1 20); do healthy && [ "$(sha12 "$BIN_DIR/berry-hub")" != "$NEW_SHA" ] && break; sleep 1; done
fi
if healthy && [ "$(sha12 "$BIN_DIR/berry-hub")" != "$NEW_SHA" ]; then
  ledger rolled-back "by=berry-hub-rescue reason=${REASONS[0]// /_}"
  echo "↩ 主机护栏已换回 $(sha12 "$BIN_DIR/berry-hub")，中枢健康。新构建的问题见上面的日志。"
  exit 1
fi
if [ "$(sha12 "$BIN_DIR/berry-hub")" = "$NEW_SHA" ]; then
  mv -f berry-hub "berry-hub.bad-$LABEL"
  cp -p "berry-hub.prev-$LABEL" berry-hub.new && chmod 755 berry-hub.new && mv -f berry-hub.new berry-hub
  echo "  换上去的构建留作 berry-hub.bad-$LABEL，磁盘上换回 $(sha12 berry-hub)"
fi
systemctl stop "$UNIT" 2>/dev/null || true
systemctl reset-failed "$UNIT" 2>/dev/null || true
systemctl start "$UNIT"
if wait_healthy "$GATE_SECS"; then
  ledger rolled-back "reason=${REASONS[0]// /_}"
  echo "↩ 已回滚到上一个构建 $(sha12 "$BIN_DIR/berry-hub")，中枢恢复健康。新构建的问题见上面的日志。"
  exit 1
fi
ledger rolled-back-unhealthy "reason=${REASONS[0]// /_}"
hub_log 20 | sed 's/^/  /'
fail 2 "回滚之后中枢仍不健康，需要人看：journalctl -u $UNIT -n 50"
