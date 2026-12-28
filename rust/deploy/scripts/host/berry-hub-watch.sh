#!/usr/bin/env bash
# berry-hub-watch — 记下「跑稳了」的中枢构建：同一个进程连续服务满 BERRY_HUB_SOAK_SECS 且 /health 正常，
# 就把它的字节存成 berry-hub.last-good（berry-hub-rescue 回退用的就是它）。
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
LIVE="$BIN_DIR/berry-hub"
GOOD="$BIN_DIR/berry-hub.last-good"

say() { echo "berry-hub-watch: $*"; logger -t berry-hub-watch "$*" 2>/dev/null || true; }
sha12() { sha256sum "$1" 2>/dev/null | cut -c1-12; }

[ "$(systemctl show "$UNIT" -p ActiveState --value 2>/dev/null)" = active ] || exit 0
pid=$(systemctl show "$UNIT" -p MainPID --value 2>/dev/null)
case "$pid" in ''|*[!0-9]*|0) exit 0 ;; esac
start_ticks=$(awk '{print $22}' "/proc/$pid/stat" 2>/dev/null) || exit 0
[ -n "$start_ticks" ] || exit 0
age=$(( $(awk '{print int($1)}' /proc/uptime) - start_ticks / $(getconf CLK_TCK) ))
[ "$age" -ge "$SOAK" ] || exit 0
curl -fsS -m 3 "$HEALTH_URL" 2>/dev/null | grep -q '"status":"ok"' || exit 0

tmp="$BIN_DIR/.last-good.new.$$"
cp "/proc/$pid/exe" "$tmp" 2>/dev/null || { rm -f "$tmp"; exit 0; }
if [ -x "$GOOD" ] && cmp -s "$tmp" "$GOOD"; then rm -f "$tmp"; exit 0; fi
if chmod 755 "$tmp" && mv -f "$tmp" "$GOOD"; then
  say "last-good is now $(sha12 "$GOOD") (serving for ${age}s)"
else
  rm -f "$tmp"
fi
