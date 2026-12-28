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

say() { echo "berry-hub-watch: $*"; logger -t berry-hub-watch "$*" 2>/dev/null || true; }
sha12() { sha256sum "$1" 2>/dev/null | cut -c1-12; }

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
