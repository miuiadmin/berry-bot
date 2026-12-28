#!/usr/bin/env bash
# berry-hub-alert — 每分钟从主机自己看一眼：站点通不通、盘满不满、备份新不新；不对就推一条到手机。
# 自愈护栏管的是「中枢起不来」；这里管的是剩下的那些也没人知道——2026-12-28 那次 53 分钟的停机，
# 是用户第 49 分钟在手机上自己发现的。
#
# 推送走哪条路由 /etc/berry/alert.env 决定（都不设 = 只记日志）：
#   BERRY_ALERT_SERVERCHAN_SENDKEY=…   Server酱 Turbo（推到微信）。主机在大陆：Telegram 不通，这个通。
#   BERRY_ALERT_WEBHOOK_URL=…          任何接收 POST {"text": "…"} 的地址
# 密钥只在本脚本里读入环境，从不打印。由 berry-rust-alert.timer 每分钟跑；`hub-alert.sh --test` 发一条测试。
#
# 规则：/health 连续 BERRY_ALERT_AFTER_SECS（默认 120）秒不通 → 推一条（带 nginx、中枢、护栏、磁盘的现状），
#       恢复时再推一条；根分区剩余不足 5 GB、最近一份备份超过 30 小时 → 各自 12 小时内最多推一条。
set -u
URL="${BERRY_HUB_PUBLIC_URL:-https://berry.ucyy.cn}"
ENV_FILE=/etc/berry/alert.env
STATE="${BERRY_ALERT_STATE:-/run/berry-hub-alert.state}"      # 「down 自 <epoch>」「已推送 0/1」
COOL_DISK="${BERRY_ALERT_STATE:-/run/berry-hub-alert.state}.cool.disk"
COOL_BACKUP="${BERRY_ALERT_STATE:-/run/berry-hub-alert.state}.cool.backup"
ALERT_AFTER_SECS="${BERRY_ALERT_AFTER_SECS:-120}"
[ -f "$ENV_FILE" ] && . "$ENV_FILE"

say() { logger -t berry-hub-alert -- "$*" 2>/dev/null || true; echo "berry-hub-alert: $*"; }
send() {  # send <text>
  local text="$1" sent=0
  if [ -n "${BERRY_ALERT_SERVERCHAN_SENDKEY:-}" ]; then
    curl -sS --max-time 10 -X POST "https://sctapi.ftqq.com/${BERRY_ALERT_SERVERCHAN_SENDKEY}.send" \
      --data-urlencode "title=Berry 中枢" --data-urlencode "desp=$text" >/dev/null 2>&1 && sent=1 || say "Server酱推送没发出去"
  fi
  if [ -n "${BERRY_ALERT_WEBHOOK_URL:-}" ]; then
    curl -sS --max-time 10 -X POST "$BERRY_ALERT_WEBHOOK_URL" -H 'content-type: application/json' \
      -d "$(python3 -c 'import json,sys; print(json.dumps({"text": sys.argv[1]}))' "$text")" >/dev/null 2>&1 && sent=1 || say "webhook 推送没发出去"
  fi
  [ "$sent" = 1 ] || say "没有配置推送通道（$ENV_FILE 里设 BERRY_ALERT_SERVERCHAN_SENDKEY 或 BERRY_ALERT_WEBHOOK_URL），只记日志：$text"
  return 0
}
cooled() {  # cooled <冷却文件> <秒>：距上次足够久返回 0，并把这次记为最近一次
  local last=0; [ -f "$1" ] && last=$(stat -c %Y "$1" 2>/dev/null || echo 0)
  [ $(( $(date +%s) - last )) -ge "$2" ] || return 1
  touch "$1"
}

if [ "${1:-}" = "--test" ]; then
  send "🔔 测试：Berry 中枢的告警通道是通的。$(date '+%F %T')"
  exit 0
fi

now=$(date +%s)
if curl -fsS -m 10 "$URL/health" 2>/dev/null | grep -q '"status":"ok"'; then
  if [ -f "$STATE" ]; then
    read -r since alerted < "$STATE"
    mins=$(( (now - since) / 60 ))
    [ "$alerted" = 1 ] && send "✅ 恢复：$URL/health 又通了，中断约 $mins 分钟。"
    rm -f "$STATE"; say "recovered after ${mins} min"
  fi
else
  if [ ! -f "$STATE" ]; then
    echo "$now 0" > "$STATE"; say "$URL/health did not answer; counting"
  else
    read -r since alerted < "$STATE"
    if [ "$alerted" != 1 ] && [ $(( now - since )) -ge "$ALERT_AFTER_SECS" ]; then
      send "🔴 不通：$URL/health 已经 $(( (now - since) / 60 )) 分钟没有应答。
nginx=$(systemctl is-active nginx)　中枢=$(systemctl is-active berry-rust-hub)（重启 $(systemctl show berry-rust-hub -p NRestarts --value) 次）　根分区剩余 $(df -h / | awk 'NR==2{print $4}')
$(journalctl -t berry-hub-rescue --no-pager -o short-iso -n 3 2>/dev/null | cut -c1-170)"
      echo "$since 1" > "$STATE"; say "alert sent: down for $(( (now - since) / 60 )) min"
    fi
  fi
fi

avail_gb=$(df -BG --output=avail / | tail -1 | tr -dc '0-9')
if [ "${avail_gb:-99}" -lt 5 ] && cooled "$COOL_DISK" 43200; then
  send "🔴 磁盘：根分区只剩 ${avail_gb} GB。/root/berry-backups*、/opt/berry-rust/bin/berry-hub.prev-*、/opt/berry/web.prev-* 是常占地方的三处。"
fi
newest=$(find /root/berry-backups-nightly -maxdepth 1 -type d -name 'berry-*' -printf '%T@\n' 2>/dev/null | sort -n | tail -1 | cut -d. -f1)
if [ -z "${newest:-}" ] || [ $(( now - newest )) -gt $(( 30 * 3600 )) ]; then
  if cooled "$COOL_BACKUP" 43200; then
    send "🔴 备份：/root/berry-backups-nightly 里最近一份已经超过 30 小时（或还没有）。systemctl status berry-rust-backup.service"
  fi
fi
exit 0
