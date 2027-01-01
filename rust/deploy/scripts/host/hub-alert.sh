#!/usr/bin/env bash
# berry-hub-alert — 每分钟从主机自己看一眼：站点通不通、盘满不满、备份新不新；不对就推一条到手机。
# 自愈护栏管的是「中枢起不来」；这里管的是剩下的那些也没人知道——2026-12-28 那次 53 分钟的停机，
# 是用户第 49 分钟在手机上自己发现的。
#
# 推送走哪条由 /etc/berry/alert.env 决定（都不设 = 只记日志；设了几条就各发一份）：
#   BERRY_ALERT_SERVERCHAN_SENDKEY=…   Server酱 Turbo（推到微信）。主机在大陆：Telegram 不通，这个通。
#                                      免费档每天 5 条、按 SendKey 计，和中枢自己的 BERRY_SERVERCHAN_SENDKEY 共用这份额度。
#   BERRY_ALERT_HUB_URL=…               本机 Hub 地址（默认 http://127.0.0.1:8787）；配好后告警也走
#                                       Hub 已配置的非 ServerChan 通道（Telegram/webhook），并读取
#                                       /etc/berry/hub.env 的 BERRY_CLIENT_TOKEN 鉴权（不打印 token）。
#   BERRY_ALERT_WEBHOOK_URL=…          任何接收 POST {"text": "…"} 的地址
#   BERRY_ALERT_TELEGRAM_BOT_TOKEN=…   Telegram Bot API，和 BERRY_ALERT_TELEGRAM_CHAT_ID 一起设。
#                                      主机直连 api.telegram.org 不通，要再把 BERRY_ALERT_TELEGRAM_API_BASE
#                                      指向一个通的 Bot API 入口；不配就只是每次推送多一行「没发出去」。
# Server酱和 Telegram 拒收时（密钥错、超额度）也回 HTTP 200、结果在返回的 JSON 里，所以两条都看 JSON 不看状态行。
# Server酱没有查额度的接口：这台主机今天发出去几条，记在 /var/lib/berry-hub-alert/ 下（按北京时间的日期，被拒收的不算），
# 每发一条就随日志说一遍——这是那 5 条里唯一看得见的一半；另一半是中枢自己的（看中枢日志里的 serverchan）。
# 密钥只在本脚本里读入环境，从不打印——curl 的报错里带着 URL、URL 里有密钥，所以 curl 的输出一律不外露。
# 由 berry-rust-alert.timer 每分钟跑；`hub-alert.sh --test` 发一条测试，退出码 0 = 发出去了。
#
# 规则：/health 连续 BERRY_ALERT_AFTER_SECS（默认 120）秒不通 → 推一条（带 nginx、中枢、护栏、磁盘的现状），
#       恢复时再推一条；根分区剩余不足 5 GB、最近一份备份超过 30 小时 → 各自 12 小时内最多推一条。
set -u
URL="${BERRY_HUB_PUBLIC_URL:-https://berry.ucyy.cn}"
ENV_FILE=/etc/berry/alert.env
STATE="${BERRY_ALERT_STATE:-/run/berry-hub-alert.state}"      # 「down 自 <epoch>」「已推送 0/1」
COUNT_DIR="${BERRY_ALERT_COUNT_DIR:-/var/lib/berry-hub-alert}"  # serverchan.<YYYYMMDD>：这一天从这台主机发出去几条
COOL_DISK="${BERRY_ALERT_STATE:-/run/berry-hub-alert.state}.cool.disk"
COOL_BACKUP="${BERRY_ALERT_STATE:-/run/berry-hub-alert.state}.cool.backup"
COOL_UNIT_DIR="${BERRY_ALERT_UNIT_COOL_DIR:-/run/berry-hub-alert-unit-cool}"
UNIT_COOLDOWN_SECS="${BERRY_ALERT_UNIT_COOLDOWN_SECS:-3600}"
FAIL_WINDOW_FILE="${BERRY_ALERT_STATE:-/run/berry-hub-alert.state}.window"
FAIL_WINDOW_SECS="${BERRY_ALERT_WINDOW_SECS:-300}"
FAIL_WINDOW_THRESHOLD="${BERRY_ALERT_WINDOW_THRESHOLD:-3}"
ALERT_AFTER_SECS="${BERRY_ALERT_AFTER_SECS:-120}"
[ -f "$ENV_FILE" ] && . "$ENV_FILE"
hub_token="${BERRY_ALERT_HUB_TOKEN:-}"
if [ -z "$hub_token" ] && [ -r /etc/berry/hub.env ]; then
  hub_token="$(sed -n 's/^BERRY_CLIENT_TOKEN=//p' /etc/berry/hub.env | tail -1 | tr -d '\r')"
fi

say() { logger -t berry-hub-alert -- "$*" 2>/dev/null || true; echo "berry-hub-alert: $*"; }
serverchan_today() {  # 今天（北京时间）这台主机发出去几条；serverchan_today inc 再记一条
  local f="$COUNT_DIR/serverchan.$(TZ=Asia/Shanghai date +%Y%m%d)" n=0
  [ -f "$f" ] && n=$(tr -dc '0-9' < "$f" 2>/dev/null)
  n=${n:-0}
  if [ "${1:-}" = inc ]; then
    n=$((n + 1))
    if mkdir -p "$COUNT_DIR" 2>/dev/null && echo "$n" > "$f"; then
      find "$COUNT_DIR" -maxdepth 1 -name 'serverchan.*' -mtime +2 -delete 2>/dev/null || true
    fi
  fi
  echo "$n"
}
send_serverchan() {  # send_serverchan <text>：0 = Server酱收下了
  local body
  body="$(curl -fsS --max-time 10 -X POST \
    "${BERRY_ALERT_SERVERCHAN_API_BASE:-https://sctapi.ftqq.com}/${BERRY_ALERT_SERVERCHAN_SENDKEY}.send" \
    --data-urlencode "title=Berry 中枢" --data-urlencode "desp=$1" 2>/dev/null)" || return 1
  python3 -c '
import json, sys
try:
    reply = json.loads(sys.stdin.read())
except ValueError:
    sys.exit(1)
code = reply.get("code", 0)
if code:
    sys.stderr.write("Server酱拒收：code %s %s\n" % (code, reply.get("message", "")))
    sys.exit(1)' <<<"$body"
}
send_hub() {  # send_hub <text>：经本机 Hub 的非 ServerChan 通道发（Token 从 hub.env 读，不打印）
  [ -n "${hub_token:-}" ] || return 1
  local payload
  payload="$(python3 -c 'import json,sys; print(json.dumps({"title":"Berry 中枢","text":sys.argv[1]}))' "$1")" || return 1
  curl -fsS --max-time 25 -X POST "${BERRY_ALERT_HUB_URL:-http://127.0.0.1:8787}/api/v1/notify/host-alert" \
    -H "Authorization: Bearer $hub_token" -H 'content-type: application/json' \
    -d "$payload" >/dev/null 2>&1
}
send_telegram() {  # send_telegram <text>：0 = Telegram 收下了
  local body
  body="$(curl -fsS --max-time 10 -X POST \
    "${BERRY_ALERT_TELEGRAM_API_BASE:-https://api.telegram.org}/bot${BERRY_ALERT_TELEGRAM_BOT_TOKEN}/sendMessage" \
    --data-urlencode "chat_id=$BERRY_ALERT_TELEGRAM_CHAT_ID" --data-urlencode "text=$1" 2>/dev/null)" || return 1
  python3 -c '
import json, sys
try:
    reply = json.loads(sys.stdin.read())
except ValueError:
    sys.exit(1)
if not reply.get("ok"):
    sys.stderr.write("Telegram拒收：%s\n" % reply.get("description", ""))
    sys.exit(1)' <<<"$body"
}
SENT=0
send() {  # send <text>：各通道各发一份；SENT = 1 表示至少有一条发出去了
  local text="$1" sent=0
  if [ -n "${hub_token:-}" ]; then
    send_hub "$text" && sent=1 || say "Hub 告警通道没发出去（$ENV_FILE / /etc/berry/hub.env）"
  fi
  if [ -n "${BERRY_ALERT_SERVERCHAN_SENDKEY:-}" ]; then
    if send_serverchan "$text"; then
      sent=1
      say "Server酱收下了（今天这台主机发出 $(serverchan_today inc) 条；免费档一天 5 条，中枢自己的另计）"
    else
      say "Server酱推送没发出去"
    fi
  fi
  if [ -n "${BERRY_ALERT_TELEGRAM_BOT_TOKEN:-}" ] && [ -n "${BERRY_ALERT_TELEGRAM_CHAT_ID:-}" ]; then
    send_telegram "$text" && sent=1 || say "Telegram 推送没发出去（主机直连 api.telegram.org 不通，要配 BERRY_ALERT_TELEGRAM_API_BASE）"
  fi
  if [ -n "${BERRY_ALERT_WEBHOOK_URL:-}" ]; then
    curl -fsS --max-time 10 -X POST "$BERRY_ALERT_WEBHOOK_URL" -H 'content-type: application/json' \
      -d "$(python3 -c 'import json,sys; print(json.dumps({"text": sys.argv[1]}))' "$text")" >/dev/null 2>&1 && sent=1 || say "webhook 推送没发出去"
  fi
  SENT=$sent
  [ "$sent" = 1 ] || say "这条没有从任何通道发出去（$ENV_FILE：BERRY_ALERT_SERVERCHAN_SENDKEY / BERRY_ALERT_WEBHOOK_URL / BERRY_ALERT_TELEGRAM_*）：$text"
  return 0
}
is_cooled() {  # is_cooled <冷却文件> <秒>：距上次足够久返回 0（只读，不提前消费冷却）
  local last=0; [ -f "$1" ] && last=$(stat -c %Y "$1" 2>/dev/null || echo 0)
  [ $(( $(date +%s) - last )) -ge "$2" ]
}

if [ "${1:-}" = "--test" ]; then
  send "🔔 测试：Berry 中枢的告警通道是通的。$(date '+%F %T')"
  [ "$SENT" = 1 ] && exit 0 || exit 1
fi

if [ "${1:-}" = "--message" ]; then
  MSG="${2:-}"
  [ -n "$MSG" ] || { echo "berry-hub-alert: --message requires text" >&2; exit 2; }
  send "$MSG"
  [ "$SENT" = 1 ] && exit 0 || exit 1
fi

if [ "${1:-}" = "--unit" ]; then
  UNIT="${2:-}"
  case "$UNIT" in
    ""|*[!A-Za-z0-9_.@-]*)
      echo "berry-hub-alert: invalid unit name: ${UNIT:-<missing>}" >&2
      exit 2
      ;;
  esac
  case "$UNIT" in
    *.service|*.timer|*.target|*.socket) ;;
    *) UNIT="$UNIT.service" ;;
  esac
  mkdir -p "$COOL_UNIT_DIR" 2>/dev/null || true
  unit_cool="$COOL_UNIT_DIR/$UNIT"
  if ! is_cooled "$unit_cool" "$UNIT_COOLDOWN_SECS"; then
    say "unit alert suppressed by ${UNIT_COOLDOWN_SECS}s cooldown: $UNIT"
    exit 0
  fi
  detail="$(systemctl show "$UNIT" -p ActiveState -p Result -p ExecMainStatus -p NRestarts --no-pager 2>/dev/null | tr '\n' ' ')"
  tail_log="$(journalctl -u "$UNIT" -n 8 --no-pager -o short-iso 2>/dev/null | cut -c1-220)"
  send "🔴 单元失败：$UNIT
${detail:-systemctl show returned no detail}
${tail_log:-journalctl returned no log}"
  if [ "$SENT" = 1 ]; then
    touch "$unit_cool" 2>/dev/null || true
    exit 0
  fi
  exit 1
fi

now=$(date +%s)
health_resp=$(curl -sS -m 6 -w $'\n%{http_code}' "$URL/health" 2>/dev/null || printf '\n000')
health_code=$(printf '%s' "$health_resp" | tail -n 1)
health_body=$(printf '%s' "$health_resp" | sed '$d')
if [ "$health_code" = "200" ] && printf '%s' "$health_body" | grep -q '"status":"ok"'; then
  if [ -f "$STATE" ]; then
    read -r since alerted < "$STATE"
    mins=$(( (now - since) / 60 ))
    [ "$alerted" = 1 ] && send "✅ 恢复：$URL/health 又通了，中断约 $mins 分钟。"
    rm -f "$STATE" "$FAIL_WINDOW_FILE"; say "recovered after ${mins} min"
  fi
else
  # Sliding 5-minute failure window so intermittent pool saturation / fluke 200s
  # cannot erase an active outage incident.
  tmp_win="${FAIL_WINDOW_FILE}.tmp.$$"
  {
    awk -v cutoff=$((now - FAIL_WINDOW_SECS)) '$1 >= cutoff {print}' "$FAIL_WINDOW_FILE" 2>/dev/null || true
    echo "$now"
  } > "$tmp_win" 2>/dev/null && mv -f "$tmp_win" "$FAIL_WINDOW_FILE" 2>/dev/null || rm -f "$tmp_win"
  win_fails=$(wc -l < "$FAIL_WINDOW_FILE" 2>/dev/null | tr -dc '0-9')
  win_fails=${win_fails:-1}
  if [ ! -f "$STATE" ]; then
    echo "$now 0" > "$STATE"; say "$URL/health degraded/unreachable (HTTP $health_code); window_fails=$win_fails"
  fi
  read -r since alerted < "$STATE"
  if [ "$alerted" != 1 ] && { [ $(( now - since )) -ge "$ALERT_AFTER_SECS" ] || [ "$win_fails" -ge "$FAIL_WINDOW_THRESHOLD" ]; }; then
    mysql_state="$(mysqladmin --connect-timeout=2 ping >/dev/null 2>&1 && echo alive || echo down)"
    send "🔴 不通：$URL/health 异常（HTTP ${health_code}，${FAIL_WINDOW_SECS}s 内失败 ${win_fails} 次，持续 $(( (now - since) / 60 )) 分钟）。
nginx=$(systemctl is-active nginx)　中枢=$(systemctl is-active berry-rust-hub)（重启 $(systemctl show berry-rust-hub -p NRestarts --value) 次）　MySQL=${mysql_state}　根分区剩余 $(df -h / | awk 'NR==2{print $4}')
健康摘要：$(printf '%s' "$health_body" | tr '\n' ' ' | cut -c1-220)
$(journalctl -t berry-hub-watch -t berry-hub-rescue --no-pager -o short-iso -n 4 2>/dev/null | cut -c1-170)"
    mins=$(( (now - since) / 60 ))
    if [ "$SENT" = 1 ]; then
      echo "$since 1" > "$STATE"
      say "alert pushed: HTTP $health_code, window_fails=$win_fails, down ${mins}m"
    else
      say "alert NOT pushed — no channel took it, will retry next tick: HTTP $health_code"
    fi
  fi
fi

avail_gb=$(df -BG --output=avail / | tail -1 | tr -dc '0-9')
if [ "${avail_gb:-99}" -lt 5 ] && is_cooled "$COOL_DISK" 43200; then
  send "🔴 磁盘：根分区只剩 ${avail_gb} GB。/root/berry-backups*、/opt/berry-rust/bin/berry-hub.prev-*、/opt/berry/web.prev-* 是常占地方的三处。"
  [ "$SENT" = 1 ] && touch "$COOL_DISK"
fi
backup_max_hours="${BERRY_ALERT_BACKUP_MAX_HOURS:-26}"
newest=$(find /root/berry-backups-nightly -maxdepth 1 -type d -name 'berry-*' -printf '%T@\n' 2>/dev/null | sort -n | tail -1 | cut -d. -f1)
if [ -z "${newest:-}" ] || [ $(( now - newest )) -gt $(( backup_max_hours * 3600 )) ]; then
  if is_cooled "$COOL_BACKUP" 43200; then
    send "🔴 备份：/root/berry-backups-nightly 里最近一份已经超过 ${backup_max_hours} 小时（或还没有）。systemctl status berry-rust-backup.service"
    [ "$SENT" = 1 ] && touch "$COOL_BACKUP"
  fi
fi
exit 0
