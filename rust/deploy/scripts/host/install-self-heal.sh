#!/usr/bin/env bash
# 在中枢主机上安装（或卸载）自愈护栏，root 运行，可重复执行。
#   berry-hub-rescue  — 中枢撞到启动次数上限时换回 last-good
#   berry-hub-watch   — 每分钟把跑稳的构建记成 last-good
#   10-self-heal.conf — berry-rust-hub.service 的 drop-in：StartLimit + OnFailure
#   berry-rust-nightly-backup + berry-rust-backup.timer — 每天 03:30 备份 MySQL、blobs、hub.env
#     （用仓库里的 backup.sh，装到 /opt/berry-rust/scripts/；输出到 /root/berry-backups-nightly，留 7 份）
#   berry-hub-alert + berry-rust-alert.timer — 每分钟看站点通不通、盘满不满、备份新不新；
#     /etc/berry/alert.env 里配了 Server酱 SendKey 或 webhook 才推送（模板 rust/deploy/env/alert.env.example），否则只记日志
# 换 drop-in 只需 daemon-reload，不重启中枢。
#
# 用法：bash rust/deploy/scripts/host/install-self-heal.sh [--uninstall]
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
UNITS="$(cd "$HERE/../../systemd/self-heal" && pwd)"
SBIN=/usr/local/sbin
ETC=/etc/systemd/system
DROP="$ETC/berry-rust-hub.service.d"

if [ "${1:-}" = "--uninstall" ]; then
  systemctl disable --now berry-rust-hub-watch.timer berry-rust-backup.timer berry-rust-alert.timer berry-rust-sla.timer berry-rust-restore-drill.timer 2>/dev/null || true
  rm -f "$ETC/berry-rust-hub-watch.timer" "$ETC/berry-rust-hub-watch.service" "$ETC/berry-rust-hub-rescue.service" \
         "$ETC/berry-rust-backup.service" "$ETC/berry-rust-backup.timer" "$ETC/berry-rust-alert.service" "$ETC/berry-rust-alert.timer" \
         "$ETC/berry-rust-sla.service" "$ETC/berry-rust-sla.timer" \
         "$ETC/berry-rust-restore-drill.service" "$ETC/berry-rust-restore-drill.timer" \
         "$ETC/berry-rust-alert-unit@.service" \
         "$DROP/10-self-heal.conf" "$SBIN/berry-hub-rescue" "$SBIN/berry-hub-watch" "$SBIN/berry-rust-nightly-backup" "$SBIN/berry-hub-alert" "$SBIN/berry-hub-sla"
  rmdir "$DROP" 2>/dev/null || true
  systemctl daemon-reload
  echo "✔ 自愈护栏已卸载（berry-hub.last-good 留在 /opt/berry-rust/bin）"
  exit 0
fi

install -m 755 "$HERE/berry-hub-rescue.sh" "$SBIN/berry-hub-rescue"
install -m 755 "$HERE/berry-hub-watch.sh" "$SBIN/berry-hub-watch"
install -m 755 "$HERE/nightly-backup.sh" "$SBIN/berry-rust-nightly-backup"
install -m 755 "$HERE/hub-alert.sh" "$SBIN/berry-hub-alert"
install -m 755 "$HERE/../hub-sla.py" "$SBIN/berry-hub-sla"
install -d /opt/berry-rust/scripts
install -m 755 "$HERE/../backup.sh" /opt/berry-rust/scripts/backup.sh
install -m 755 "$HERE/../restore-drill.sh" /opt/berry-rust/scripts/restore-drill.sh
install -d "$DROP"
install -m 644 "$UNITS/berry-rust-hub.service.d/10-self-heal.conf" "$DROP/10-self-heal.conf"
install -m 644 "$UNITS/berry-rust-hub-rescue.service" "$ETC/berry-rust-hub-rescue.service"
install -m 644 "$UNITS/berry-rust-hub-watch.service" "$ETC/berry-rust-hub-watch.service"
install -m 644 "$UNITS/berry-rust-hub-watch.timer" "$ETC/berry-rust-hub-watch.timer"
install -m 644 "$UNITS/berry-rust-backup.service" "$ETC/berry-rust-backup.service"
install -m 644 "$UNITS/berry-rust-backup.timer" "$ETC/berry-rust-backup.timer"
install -m 644 "$UNITS/berry-rust-alert.service" "$ETC/berry-rust-alert.service"
install -m 644 "$UNITS/berry-rust-alert.timer" "$ETC/berry-rust-alert.timer"
install -m 644 "$UNITS/berry-rust-sla.service" "$ETC/berry-rust-sla.service"
install -m 644 "$UNITS/berry-rust-sla.timer" "$ETC/berry-rust-sla.timer"
install -m 644 "$UNITS/berry-rust-restore-drill.service" "$ETC/berry-rust-restore-drill.service"
install -m 644 "$UNITS/berry-rust-restore-drill.timer" "$ETC/berry-rust-restore-drill.timer"
install -m 644 "$UNITS/berry-rust-alert-unit@.service" "$ETC/berry-rust-alert-unit@.service"
systemctl daemon-reload
systemctl enable --now berry-rust-hub-watch.timer berry-rust-backup.timer berry-rust-alert.timer berry-rust-sla.timer berry-rust-restore-drill.timer
# 正在跑的构建若已经跑稳，立刻记成 last-good，不必等下一分钟
"$SBIN/berry-hub-watch" || true

echo "✔ 自愈护栏已装："
systemctl show berry-rust-hub.service -p StartLimitBurst -p StartLimitIntervalUSec -p OnFailure --no-pager
systemctl is-active berry-rust-hub-watch.timer | sed 's/^/watch timer: /'
systemctl is-active berry-rust-backup.timer | sed 's/^/backup timer: /'
systemctl is-active berry-rust-alert.timer | sed 's/^/alert timer: /'
if [ -f /etc/berry/alert.env ]; then echo "告警通道：/etc/berry/alert.env（$(grep -cE '^BERRY_ALERT_(SERVERCHAN_SENDKEY|WEBHOOK_URL|TELEGRAM_BOT_TOKEN)=' /etc/berry/alert.env) 项已配）"; else echo "告警通道：还没配（只记日志）——把 rust/deploy/env/alert.env.example 抄到 /etc/berry/alert.env 并填上 Server酱 SendKey、webhook 或 Telegram（主机直连不到 Telegram），然后 /usr/local/sbin/berry-hub-alert --test；密钥不进仓库"; fi
systemctl list-timers berry-rust-backup.timer --no-pager 2>/dev/null | sed -n '2p' | awk '{print "  下一次备份：" $1, $2, $3}'
ls -la --time-style='+%F %T' /opt/berry-rust/bin/berry-hub.last-good 2>/dev/null || echo "（还没有 last-good：等正在跑的构建服务满两分钟）"
