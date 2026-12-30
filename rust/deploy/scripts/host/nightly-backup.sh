#!/usr/bin/env bash
# berry-rust 每日备份：MySQL + blobs + hub.env → /root/berry-backups-nightly/berry-<时间>/，保留最近 7 份。
# 由 berry-rust-backup.timer 每天 03:30 跑（install-self-heal.sh 装）。
#
# 为什么单独一个目录：换装时的备份在 /root/berry-backups，只留 7 份——一天换装十几次，前一天的就被挤掉了；
# 2026-12-28 之前 Rust 栈的 MySQL 只有换装时才备份，安静的一天一份都没有。
set -euo pipefail
export PATH=/opt/mysql-berry/bin:$PATH
export HOME=/root   # systemd 的系统服务没有 HOME，而 backup.sh 以 set -u 读它
envval() { grep -E "^$1=" /etc/berry/hub.env | head -1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//'; }
export BERRY_HUB_MYSQL_URL="$(envval BERRY_HUB_MYSQL_URL)"
[ -n "$BERRY_HUB_MYSQL_URL" ] || { echo "✗ /etc/berry/hub.env 里没有 BERRY_HUB_MYSQL_URL" >&2; exit 2; }
bash /opt/berry-rust/scripts/backup.sh --mysql-container none --blob-dir "$(envval BERRY_BLOB_DIR)" \
  --env-file /etc/berry/hub.env --backup-dir /root/berry-backups-nightly --keep 7
# S-11 / A-08: archive alert.env alongside hub.env inside the newest nightly backup (mode 0600)
LATEST_DIR="$(ls -1dt /root/berry-backups-nightly/berry-* 2>/dev/null | head -1 || true)"
if [ -n "$LATEST_DIR" ] && [ -f /etc/berry/alert.env ]; then
  install -m 0600 /etc/berry/alert.env "$LATEST_DIR/env-alert.env"
  if [ -f "$LATEST_DIR/SHA256SUMS" ]; then
    (cd "$LATEST_DIR" && grep -v ' env-alert\.env$' SHA256SUMS > SHA256SUMS.tmp && sha256sum env-alert.env >> SHA256SUMS.tmp && mv -f SHA256SUMS.tmp SHA256SUMS)
  fi
fi
