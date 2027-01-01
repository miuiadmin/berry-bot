#!/usr/bin/env bash
# berry-hub-watch — 让中枢「随时能起来、起来过的记得住」，每分钟一次：
#   1. /dev/null 必须是字符设备。它一旦被普通文件顶掉（install/cp/mv 的目标写成 /dev/null 就会这样），
#      所有带 PrivateDevices 的服务都起不来（status=226/NAMESPACE），中枢下一次重启就是停机
#      （2026-12-28 14:34 出过一次）——不是设备就当场重建；
#   2. 记下「跑稳了」的构建：同一个进程连续服务满 BERRY_HUB_SOAK_SECS 且 /health 正常，
#      就把它的字节存成 berry-hub.last-good（berry-hub-rescue 回退用的就是它）。
# 由 berry-rust-hub-watch.timer 每分钟跑一次；任何一步不满足就静默退出，等下一分钟。
#
# 取的是正在运行的进程的字节（/proc/<pid>/exe），不是磁盘上的文件：换装之后磁盘上已经是新构建，
# 而跑稳的仍是旧进程——这时 last-good 必须还是旧的那个。
#
# 环境：BERRY_HUB_BIN_DIR、BERRY_HUB_UNIT、BERRY_HUB_HEALTH_URL、BERRY_HUB_SOAK_SECS（测试时覆盖）
set -u
BIN_DIR="${BERRY_HUB_BIN_DIR:-/opt/berry-rust/bin}"
UNIT="${BERRY_HUB_UNIT:-berry-rust-hub.service}"
HEALTH_URL="${BERRY_HUB_HEALTH_URL:-http://127.0.0.1:8787/health}"
SOAK="${BERRY_HUB_SOAK_SECS:-120}"
DEVNULL="${BERRY_HUB_DEVNULL:-/dev/null}"   # 测试时指到别处
LIVE="$BIN_DIR/berry-hub"
GOOD="$BIN_DIR/berry-hub.last-good"
FAIL_FILE="${BERRY_HUB_WATCH_FAIL_FILE:-/run/berry-hub-watch.fails}"
RESTART_LOG="${BERRY_HUB_WATCH_RESTART_LOG:-/run/berry-hub-watch.restarts}"
FAIL_THRESHOLD="${BERRY_HUB_WATCH_FAIL_THRESHOLD:-3}"
RESTART_WINDOW_SECS="${BERRY_HUB_WATCH_RESTART_WINDOW_SECS:-600}"
MAX_RESTARTS_IN_WINDOW="${BERRY_HUB_WATCH_MAX_RESTARTS:-2}"
ALERT_BIN="${BERRY_HUB_ALERT_BIN:-/usr/local/sbin/berry-hub-alert}"
EVIDENCE_DIR="${BERRY_HUB_EVIDENCE_DIR:-/var/log}"

say() { echo "berry-hub-watch: $*"; logger -t berry-hub-watch "$*" 2>/dev/null || true; }
sha12() { sha256sum "$1" 2>/dev/null | cut -c1-12; }

mysql_is_alive() {
  systemctl is-active --quiet berry-mysql 2>/dev/null && return 0
  if command -v mysqladmin >/dev/null 2>&1; then
    mysqladmin --connect-timeout=2 ping >/dev/null 2>&1 && return 0
  fi
  systemctl is-active --quiet mysql 2>/dev/null && return 0
  systemctl is-active --quiet mariadb 2>/dev/null && return 0
  return 1
}

capture_evidence() {
  local out="$EVIDENCE_DIR/berry-watchdog-evidence-$(date +%Y%m%d-%H%M%S).log"
  {
    echo "=== berry-hub-watch evidence $(date -Iseconds) unit=$UNIT pid=${pid:-?} ==="
    echo "--- /health raw ---"
    curl -sS -m 3 -w '\nHTTP %{http_code}\n' "$HEALTH_URL" 2>&1 || true
    echo "--- mysql processlist ---"
    mysql -e 'SHOW FULL PROCESSLIST;' 2>&1 || true
    echo "--- journal tail ---"
    journalctl -u "$UNIT" -n 60 --no-pager -o short-iso 2>&1 || true
  } > "$out" 2>/dev/null || true
  echo "$out"
}

can_self_heal_restart() {
  local now recent
  now=$(date +%s)
  touch "$RESTART_LOG" 2>/dev/null || return 0
  recent=$(awk -v cutoff=$((now - RESTART_WINDOW_SECS)) '$1 >= cutoff {c++} END {print c+0}' "$RESTART_LOG" 2>/dev/null || echo 0)
  [ "$recent" -lt "$MAX_RESTARTS_IN_WINDOW" ]
}

record_self_heal_restart() {
  local now tmp
  now=$(date +%s)
  tmp="${RESTART_LOG}.tmp.$$"
  {
    awk -v cutoff=$((now - RESTART_WINDOW_SECS)) '$1 >= cutoff {print}' "$RESTART_LOG" 2>/dev/null || true
    echo "$now"
  } > "$tmp" 2>/dev/null && mv -f "$tmp" "$RESTART_LOG" 2>/dev/null || rm -f "$tmp"
}

notify_alert() {
  local msg="$1"
  if [ -x "$ALERT_BIN" ]; then
    "$ALERT_BIN" --message "$msg" >/dev/null 2>&1 || true
  fi
}

if [ ! -c "$DEVNULL" ]; then
  if rm -f "$DEVNULL" && mknod -m 666 "$DEVNULL" c 1 3 && chmod 666 "$DEVNULL"; then
    say "$DEVNULL was not a device (a file had taken its place) and has been recreated (c 1 3)"
  else
    say "$DEVNULL is not a device and could not be recreated — no sandboxed service can start until it is: rm -f $DEVNULL && mknod -m 666 $DEVNULL c 1 3"
  fi
fi

[ "$(systemctl show "$UNIT" -p ActiveState --value 2>/dev/null)" = active ] || exit 0
pid=$(systemctl show "$UNIT" -p MainPID --value 2>/dev/null)
case "$pid" in ''|*[!0-9]*|0) exit 0 ;; esac
start_ticks=$(awk '{print $22}' "/proc/$pid/stat" 2>/dev/null) || exit 0
[ -n "$start_ticks" ] || exit 0
age=$(( $(awk '{print int($1)}' /proc/uptime) - start_ticks / $(getconf CLK_TCK) ))

# Active liveness self-heal: probe local /health (which now returns HTTP 503 on
# any write/read pool degradation). After FAIL_THRESHOLD consecutive failures
# while MySQL itself is healthy, capture evidence, perform a rate-limited
# restart, and immediately push an alert.
health_body=""
health_code="000"
health_body=$(curl -sS -m 4 -w $'\n%{http_code}' "$HEALTH_URL" 2>/dev/null || printf '\n000')
health_code=$(printf '%s' "$health_body" | tail -n 1)
if [ "$health_code" != "200" ] || ! printf '%s' "$health_body" | grep -q '"status":"ok"'; then
  fails=0
  [ -f "$FAIL_FILE" ] && fails=$(tr -dc '0-9' < "$FAIL_FILE" 2>/dev/null)
  fails=$(( ${fails:-0} + 1 ))
  echo "$fails" > "$FAIL_FILE" 2>/dev/null || true
  say "health probe failed (code=$health_code, consecutive=$fails/$FAIL_THRESHOLD)"
  if [ "$fails" -ge "$FAIL_THRESHOLD" ]; then
    if mysql_is_alive; then
      ev=$(capture_evidence)
      if can_self_heal_restart; then
        record_self_heal_restart
        rm -f "$FAIL_FILE"
        say "hub appears wedged while MySQL is alive (code=$health_code); restarting $UNIT (evidence: $ev)"
        systemctl restart "$UNIT" 2>/dev/null || true
        sleep 2
        post_code=$(curl -sS -m 4 -o /dev/null -w '%{http_code}' "$HEALTH_URL" 2>/dev/null || echo 000)
        notify_alert "🟠 自愈触发：$UNIT 连续 ${fails} 次本地 /health 异常（HTTP ${health_code}），MySQL 本身存活，看门狗已留证（${ev}）并自动重启。重启后 /health HTTP=${post_code}。"
      else
        say "self-heal restart budget exhausted (${MAX_RESTARTS_IN_WINDOW}/${RESTART_WINDOW_SECS}s); alerting operator"
        notify_alert "🔴 自愈限频：$UNIT 连续 ${fails} 次 /health 异常（HTTP ${health_code}），但 ${RESTART_WINDOW_SECS}s 内已达重启上限 ${MAX_RESTARTS_IN_WINDOW} 次，请人工介入（证据：${ev}）。"
      fi
    else
      say "health probe failed but MySQL is NOT alive; skipping hub restart to avoid crash loop"
    fi
  fi
  exit 0
fi

rm -f "$FAIL_FILE" 2>/dev/null || true
[ "$age" -ge "$SOAK" ] || exit 0

tmp="$BIN_DIR/.last-good.new.$$"
cp "/proc/$pid/exe" "$tmp" 2>/dev/null || { rm -f "$tmp"; exit 0; }
if [ -x "$GOOD" ] && cmp -s "$tmp" "$GOOD"; then rm -f "$tmp"; exit 0; fi
if chmod 755 "$tmp" && mv -f "$tmp" "$GOOD"; then
  say "last-good is now $(sha12 "$GOOD") (serving for ${age}s)"
else
  rm -f "$tmp"
fi
