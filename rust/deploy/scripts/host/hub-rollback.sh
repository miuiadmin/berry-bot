#!/usr/bin/env bash
# hub-rollback.sh — 在主机上把中枢换回一个已有构建（**只换二进制，不碰数据库**）。
#
# 与 hub-swap.sh 的分工：hub-swap 是「把新构建换上去，预检/门禁不过自动退回」；这是「手动退回一个
# 旧构建」的单一入口——AGENTS.md 部署纪律要求生产机只接受部署脚本，不手工 install/mv。
# 迁移只增不改 + 中枢启动容忍库里多出的迁移（Store::migrate ignore_missing），所以带「只增」迁移
# 的版本回滚只换二进制、不动 _sqlx_migrations；删除/改名/改类型这类不兼容迁移回滚时，目标构建一
# 般起不来，本脚本的健康门禁会把它换回去并叫人往前修。
#
# 用法：
#   hub-rollback.sh --to <prev|last-good|prev-<label>> [--dry-run] [--no-smoke] [--note <原因>]
#   hub-rollback.sh --list         可回滚的构建、在跑的构建、最近台账
# --to prev       最近一次换装留下的回滚件 berry-hub.prev-*（按修改时间；=上一次在跑的构建）
# --to last-good   berry-hub.last-good（主机护栏记下的跑稳的构建）
# --to prev-<l>    berry-hub.prev-<l>（部署 <l> 时被换下来的那个构建；--to <l> 也按 prev-<l> 找）
# --dry-run        只做校验与打印计划，不换、不重启
# --no-smoke       跳过换完后的 API 冒烟（默认跑 host/hub-smoke.py，若在脚本旁）
#
# 迁移兼容性：换装时 hub-swap.sh 把每个构建自己的迁移文件快照在 $MIG_ROOT/<构建 sha12>/；回滚前
# 若找到目标构建的快照，就逐条比它和生产库 _sqlx_migrations（该构建有的版本：库里必须已应用且
# SHA-384 相同；库里比它新的版本不拦——ignore_missing）。没有快照（更早的构建）则打印提示继续。
#
# 退出码：0 回滚成功且健康；1 回滚后门禁不过（已把回滚前的构建放回去）；3 拒绝（目标不对/迁移对不上）；
#         4 另一个换装/回滚正在进行；5 参数或文件不对。
set -euo pipefail

BIN_DIR="${BERRY_HUB_BIN_DIR:-/opt/berry-rust/bin}"
UNIT="${BERRY_HUB_UNIT:-berry-rust-hub.service}"
ENV_FILE="${BERRY_HUB_ENV_FILE:-/etc/berry/hub.env}"
HEALTH_URL="${BERRY_HUB_HEALTH_URL:-http://127.0.0.1:8787/health}"
PUBLIC_URL="${BERRY_HUB_PUBLIC_URL:-https://berry.ucyy.cn}"
MYSQL="${BERRY_HUB_MYSQL:-/opt/mysql-berry/bin/mysql}"
LEDGER="${BERRY_HUB_LEDGER:-/opt/berry-rust/deploys.log}"
LOCK="${BERRY_HUB_LOCK:-/run/berry-hub-swap.lock}"
MIG_ROOT="${BERRY_HUB_MIGRATIONS_ROOT:-/opt/berry-rust/migrations}"
GATE_SECS="${BERRY_HUB_GATE_SECS:-30}"
GATE_SOAK="${BERRY_HUB_GATE_SOAK:-8}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REDACT='s/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/<jwt>/g; s/(token=)[A-Za-z0-9._-]+/\1<redacted>/g; s/(BERRY_[A-Z_]*(KEY|SECRET|PASSWORD|TOKEN|URL)=).*/\1<redacted>/g'

fail() { echo "✗ $2"; exit "$1"; }
sha12() { sha256sum "$1" 2>/dev/null | cut -c1-12; }
envval() { grep -E "^$1=" "$ENV_FILE" 2>/dev/null | head -1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//"; }
ledger() {  # ledger <result> [note]
  mkdir -p "$(dirname "$LEDGER")"
  printf '%s op=rollback label=%s from=%s to=%s result=%s%s\n' "$(date '+%F %T')" "${TARGET_LABEL:-?}" "${FROM_SHA:-unknown}" "${TARGET_SHA:-unknown}" "$1" "${2:+ $2}" >> "$LEDGER"
}
hub_log() {
  journalctl -u "$UNIT" --no-pager -o short-iso -n "${1:-12}" 2>/dev/null | sed -E "$REDACT" \
    | grep -vE 'outbound notification sinks|relay: what the hub' | cut -c1-230
}
healthy() {
  [ "$(systemctl is-active "$UNIT" 2>/dev/null)" = active ] || return 1
  local body; body=$(curl -fsS -m 3 "$HEALTH_URL" 2>/dev/null) || return 1
  grep -q '"status":"ok"' <<< "$body" && grep -q '"dbOk":true' <<< "$body"
}
wait_healthy() {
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

# ---------- --list ----------
if [ "${1:-}" = "--list" ]; then
  echo "在跑：       $(sha12 "$BIN_DIR/berry-hub")  $(date -r "$BIN_DIR/berry-hub" '+%F %T' 2>/dev/null)"
  echo "last-good：  $(sha12 "$BIN_DIR/berry-hub.last-good" 2>/dev/null || echo 无)"
  echo "回滚件（新→旧）："
  for f in $(ls -t "$BIN_DIR"/berry-hub.prev-* 2>/dev/null || true); do
    printf '  %-34s %s  %s\n' "$(basename "$f")" "$(sha12 "$f")" "$(date -r "$f" '+%F %T' 2>/dev/null)"
  done
  echo "迁移快照：   $MIG_ROOT/（$(ls "$MIG_ROOT" 2>/dev/null | wc -l | tr -d ' ') 个构建）"
  echo "最近台账："
  [ -f "$LEDGER" ] && tail -5 "$LEDGER" | sed 's/^/  /' || echo "  （无）"
  exit 0
fi

# ---------- arguments ----------
TO=""; DRY=0; SMOKE=1; NOTE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --to) TO="${2:?}"; shift 2 ;;
    --to=*) TO="${1#*=}"; shift ;;
    --dry-run) DRY=1; shift ;;
    --no-smoke) SMOKE=0; shift ;;
    --note) NOTE="${2:?}"; shift 2 ;;
    --note=*) NOTE="${1#*=}"; shift ;;
    -h|--help) sed -n '2,25p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) fail 5 "未知参数：$1" ;;
  esac
done
[ -n "$TO" ] || fail 5 "用法：hub-rollback.sh --to <prev|last-good|prev-<label>> [--dry-run] [--no-smoke] [--note <原因>] | --list"

# ---------- resolve target ----------
TARGET_FILE=""; TARGET_LABEL=""
case "$TO" in
  prev)
    TARGET_FILE=$(ls -t "$BIN_DIR"/berry-hub.prev-* 2>/dev/null | head -1 || true)
    [ -n "$TARGET_FILE" ] || fail 3 "$BIN_DIR 里没有 berry-hub.prev-* 回滚件"
    TARGET_LABEL="$(basename "$TARGET_FILE" | sed 's/^berry-hub\.prev-//')"
    ;;
  last-good)
    TARGET_FILE="$BIN_DIR/berry-hub.last-good"
    TARGET_LABEL="last-good"
    ;;
  *)
    TARGET_LABEL="$TO"
    case "$TARGET_LABEL" in *[!A-Za-z0-9._-]*) fail 5 "--to 只能用字母、数字、. _ -：$TARGET_LABEL" ;; esac
    TARGET_FILE="$BIN_DIR/berry-hub.prev-$TARGET_LABEL"
    [ -f "$TARGET_FILE" ] || fail 3 "没有 $TARGET_FILE（--list 看可回滚的构建）"
    ;;
esac
[ -f "$TARGET_FILE" ] || fail 3 "目标构建不存在：$TARGET_FILE"
[ -x "$BIN_DIR/berry-hub" ] || fail 5 "$BIN_DIR/berry-hub 不在（中枢主机上？）"
FROM_SHA=$(sha12 "$BIN_DIR/berry-hub")
TARGET_SHA=$(sha12 "$TARGET_FILE")
[ -n "$TARGET_SHA" ] || fail 5 "读不了目标构建：$TARGET_FILE"
[ "$FROM_SHA" != "$TARGET_SHA" ] || fail 3 "在跑的构建已经是 $TARGET_SHA（$TARGET_LABEL）——不用回滚"
echo "在跑：$FROM_SHA → 回滚到：$TARGET_SHA（$TARGET_LABEL，$TARGET_FILE）"

# ---------- lock ----------
exec 9>"$LOCK" || fail 5 "打不开锁 $LOCK"
flock -n 9 || fail 4 "另一个换装/回滚正在进行（$LOCK）"

# ---------- migration compatibility ----------
MIG_DIR="$MIG_ROOT/$TARGET_SHA"
mig_check() {
  [ -d "$MIG_DIR" ] || { echo "  ⚠ 没有这个构建的迁移快照（$MIG_DIR）——跳过迁移对账，按「迁移只增不改」假设库结构兼容"; return 0; }
  local url; url=$(envval BERRY_HUB_MYSQL_URL); [ -n "$url" ] || fail 5 "$ENV_FILE 里没有 BERRY_HUB_MYSQL_URL"
  local DBV=()
  mapfile -d '' -t DBV < <(python3 -c '
import sys, urllib.parse as p
u = p.urlsplit(sys.argv[1])
print("\0".join([u.hostname or "127.0.0.1", str(u.port or 3306), p.unquote(u.username or ""), p.unquote(u.password or ""), u.path.lstrip("/")]), end="")' "$url")
  local H=${DBV[0]:-127.0.0.1} P=${DBV[1]:-3306} U=${DBV[2]:-} W=${DBV[3]:-} N=${DBV[4]:-berry}
  local applied; applied=$(MYSQL_PWD="$W" "$MYSQL" --protocol=TCP -N -B -h"$H" -P"$P" -u"$U" "$N" -e "select version, LOWER(HEX(checksum)) from _sqlx_migrations where success=1" 2>/dev/null) || fail 5 "连不上数据库，做不了迁移对账"
  local f base v hx mism=0 newer=0
  for f in "$MIG_DIR"/*.sql; do
    [ -e "$f" ] || continue
    base=$(basename "$f"); v=${base%%_*}; v=$((10#$v))
    hx=$(sha384sum "$f" | awk '{print tolower($1)}')
    local row; row=$(printf '%s\n' "$applied" | awk -F'\t' -v v="$v" '$1==v {print $2; exit}')
    if [ -z "$row" ]; then echo "  ✗ 迁移 $v（$base）这个构建有，库里没应用过——换回去它起不来（除非是尚未部署的中间状态）"; mism=1
    elif [ "$row" != "$hx" ]; then echo "  ✗ 迁移 $v（$base）与库里的 SHA-384 不一致——迁移被改过，拒绝"; mism=1; fi
  done
  [ "$mism" = 0 ] || fail 3 "迁移对账不过：这个构建对着当前库起不来/会写错，先往前修一个新构建（不要手删 _sqlx_migrations）"
  echo "  迁移对账通过：目标构建的 $(ls "$MIG_DIR"/*.sql | wc -l | tr -d ' ') 个迁移都在库里且 SHA-384 一致（库里更新的迁移由 ignore_missing 容忍）"
}
echo "-- 迁移对账（目标构建的迁移快照 vs 生产库 _sqlx_migrations）"
mig_check

if [ "$DRY" = 1 ]; then
  echo "（--dry-run：校验通过，不换、不重启）"
  exit 0
fi

# ---------- swap + gate ----------
cd "$BIN_DIR"
TS=$(date +%Y%m%d-%H%M%S)
cp -p berry-hub "berry-hub.rollback-from-$TS"
install -m 755 "$TARGET_FILE" berry-hub.new && mv -f berry-hub.new berry-hub
systemctl stop "$UNIT" 2>/dev/null || true
systemctl reset-failed "$UNIT" 2>/dev/null || true
systemctl start "$UNIT"
RESTARTS_AFTER=$(systemctl show "$UNIT" -p NRestarts --value 2>/dev/null || echo 0)
echo "已换上并启动，等健康门禁（最多 ${GATE_SECS}s，连续健康 ${GATE_SOAK}s）…"
wait_healthy "$GATE_SECS" || true

REASONS=()
[ "$(sha12 "$BIN_DIR/berry-hub")" = "$TARGET_SHA" ] || REASONS+=("磁盘上的构建已经不是本次换上的")
[ "$(systemctl is-active "$UNIT" 2>/dev/null)" = active ] || REASONS+=("中枢不是 active 状态")
[ "$(systemctl show "$UNIT" -p NRestarts --value 2>/dev/null || echo 0)" = "$RESTARTS_AFTER" ] || REASONS+=("启动之后又重启过")
healthy || REASONS+=("/health 不正常")
PUB_CODE=$(curl -sS -o /dev/null -m 10 -w '%{http_code}' "$PUBLIC_URL/health" 2>/dev/null || echo 000)
[ "$PUB_CODE" = 200 ] || REASONS+=("公网 $PUBLIC_URL/health 回 $PUB_CODE")
AUTH_CODE=$(curl -sS -o /dev/null -m 10 -w '%{http_code}' -X POST "$PUBLIC_URL/api/v1/sessions" 2>/dev/null || echo 000)
[ "$AUTH_CODE" = 401 ] || REASONS+=("公网未登录 POST /api/v1/sessions 回 $AUTH_CODE（应为 401）")

SMOKE_NOTE="未做"
if [ ${#REASONS[@]} -eq 0 ] && [ "$SMOKE" = 1 ]; then
  if [ -f "$HERE/hub-smoke.py" ]; then
    echo "API 冒烟…"
    set +e
    BERRY_CLIENT_TOKEN="$(envval BERRY_CLIENT_TOKEN)" python3 "$HERE/hub-smoke.py" --base "${HEALTH_URL%/health}" 2>&1 | sed -E "$REDACT" | sed 's/^/  /'
    SMOKE_RC=${PIPESTATUS[0]}
    set -e
    case "$SMOKE_RC" in 0) SMOKE_NOTE="冒烟通过" ;; 2) SMOKE_NOTE="冒烟通过（有警告）" ;; *) REASONS+=("API 冒烟不过（见上）"); SMOKE_NOTE="冒烟不过" ;; esac
  else
    echo "  ⚠ $HERE/hub-smoke.py 不在，没有做 API 冒烟"
  fi
fi

if [ ${#REASONS[@]} -eq 0 ]; then
  ledger rollback "from=$FROM_SHA${NOTE:+ note=$NOTE}"
  echo "✔ 已回滚并通过门禁：$FROM_SHA → $TARGET_SHA（$TARGET_LABEL）；$SMOKE_NOTE。回滚前的构建留作 berry-hub.rollback-from-$TS"
  exit 0
fi

# ---------- rollback of the rollback: put the previous build back ----------
echo "✗ 回滚后的构建没有过门禁：${REASONS[*]}"
echo "—— 中枢日志最后几行（令牌已抹去）——"; hub_log 15 | sed 's/^/  /'
if [ "$(sha12 "$BIN_DIR/berry-hub")" = "$TARGET_SHA" ]; then
  install -m 755 "berry-hub.rollback-from-$TS" berry-hub.new && mv -f berry-hub.new berry-hub
  echo "  已把回滚前的构建 $FROM_SHA 放回"
fi
systemctl stop "$UNIT" 2>/dev/null || true
systemctl reset-failed "$UNIT" 2>/dev/null || true
systemctl start "$UNIT" 2>/dev/null || true
if wait_healthy "$GATE_SECS"; then
  ledger rollback-reverted "reason=${REASONS[0]// /_}"
  echo "↩ 已放回回滚前的构建 $FROM_SHA，中枢恢复健康。目标构建 $TARGET_SHA（$TARGET_LABEL）起不来的问题见上面的日志。"
  exit 1
fi
ledger rollback-unhealthy "reason=${REASONS[0]// /_}"
hub_log 20 | sed 's/^/  /'
fail 2 "回滚后的构建起不来、放回原构建也起不来——需要人看：journalctl -u $UNIT -n 50"
