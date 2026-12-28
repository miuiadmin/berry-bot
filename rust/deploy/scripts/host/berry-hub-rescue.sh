#!/usr/bin/env bash
# berry-hub-rescue — 中枢连续启动失败、撞到 systemd 的启动次数上限之后要做的事：
# 把上一个跑稳的构建（berry-hub.last-good，由 berry-hub-watch 记下）换回去；
# 没有可退的构建时，隔一阵再拉起一次，让它继续等数据库或磁盘恢复。
# 由 berry-rust-hub.service 的 OnFailure= 启动（见 systemd/self-heal/，安装脚本 install-self-heal.sh）。
#
# 用法：berry-hub-rescue [--dry-run]
# 环境：BERRY_HUB_BIN_DIR、BERRY_HUB_UNIT、BERRY_HUB_RETRY_SECS（测试时覆盖）
set -u
BIN_DIR="${BERRY_HUB_BIN_DIR:-/opt/berry-rust/bin}"
UNIT="${BERRY_HUB_UNIT:-berry-rust-hub.service}"
RETRY_SECS="${BERRY_HUB_RETRY_SECS:-30}"
LIVE="$BIN_DIR/berry-hub"
GOOD="$BIN_DIR/berry-hub.last-good"

say() { echo "berry-hub-rescue: $*"; logger -t berry-hub-rescue "$*" 2>/dev/null || true; }
sha12() { sha256sum "$1" 2>/dev/null | cut -c1-12; }

live_sha=$(sha12 "$LIVE")
good_sha=$(sha12 "$GOOD")
dry=0; [ "${1:-}" = "--dry-run" ] && dry=1

if [ -z "$good_sha" ] || [ "$live_sha" = "$good_sha" ]; then
  if [ -z "$good_sha" ]; then why="there is no $GOOD"; else why="the live build already is the last-good one ($live_sha)"; fi
  say "$why and the hub does not start — nothing to fall back to, a person must look (journalctl -u $UNIT -n 30); retrying in ${RETRY_SECS}s"
  [ "$dry" = 1 ] && exit 1
  sleep "$RETRY_SECS"
  systemctl reset-failed "$UNIT" 2>/dev/null
  systemctl start "$UNIT" 2>/dev/null || true
  exit 1
fi

if [ "$dry" = 1 ]; then
  say "would keep $live_sha as berry-hub.bad-<time> and put back last-good $good_sha"
  exit 0
fi
ts=$(date +%Y%m%d-%H%M%S)
cp -p "$LIVE" "$BIN_DIR/berry-hub.bad-$ts" 2>/dev/null || say "could not keep a copy of the failing build"
if install -m 755 "$GOOD" "$LIVE.new" && mv -f "$LIVE.new" "$LIVE"; then
  say "the hub kept failing at start; that build is kept as berry-hub.bad-$ts and last-good $good_sha is back on"
else
  say "could not put last-good $good_sha back on"
  exit 1
fi
systemctl reset-failed "$UNIT" 2>/dev/null
systemctl start "$UNIT" 2>/dev/null || say "the start of $UNIT was refused"
