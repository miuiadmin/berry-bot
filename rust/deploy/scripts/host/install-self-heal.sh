#!/usr/bin/env bash
# 在中枢主机上安装（或卸载）自愈护栏，root 运行，可重复执行。
#   berry-hub-rescue  — 中枢撞到启动次数上限时换回 last-good
#   berry-hub-watch   — 每分钟把跑稳的构建记成 last-good
#   10-self-heal.conf — berry-rust-hub.service 的 drop-in：StartLimit + OnFailure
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
  systemctl disable --now berry-rust-hub-watch.timer 2>/dev/null || true
  rm -f "$ETC/berry-rust-hub-watch.timer" "$ETC/berry-rust-hub-watch.service" "$ETC/berry-rust-hub-rescue.service" \
         "$DROP/10-self-heal.conf" "$SBIN/berry-hub-rescue" "$SBIN/berry-hub-watch"
  rmdir "$DROP" 2>/dev/null || true
  systemctl daemon-reload
  echo "✔ 自愈护栏已卸载（berry-hub.last-good 留在 /opt/berry-rust/bin）"
  exit 0
fi

install -m 755 "$HERE/berry-hub-rescue.sh" "$SBIN/berry-hub-rescue"
install -m 755 "$HERE/berry-hub-watch.sh" "$SBIN/berry-hub-watch"
install -d "$DROP"
install -m 644 "$UNITS/berry-rust-hub.service.d/10-self-heal.conf" "$DROP/10-self-heal.conf"
install -m 644 "$UNITS/berry-rust-hub-rescue.service" "$ETC/berry-rust-hub-rescue.service"
install -m 644 "$UNITS/berry-rust-hub-watch.service" "$ETC/berry-rust-hub-watch.service"
install -m 644 "$UNITS/berry-rust-hub-watch.timer" "$ETC/berry-rust-hub-watch.timer"
systemctl daemon-reload
systemctl enable --now berry-rust-hub-watch.timer
# 正在跑的构建若已经跑稳，立刻记成 last-good，不必等下一分钟
"$SBIN/berry-hub-watch" || true

echo "✔ 自愈护栏已装："
systemctl show berry-rust-hub.service -p StartLimitBurst -p StartLimitIntervalUSec -p OnFailure --no-pager
systemctl is-active berry-rust-hub-watch.timer | sed 's/^/watch timer: /'
ls -la --time-style='+%F %T' /opt/berry-rust/bin/berry-hub.last-good 2>/dev/null || echo "（还没有 last-good：等正在跑的构建服务满两分钟）"
