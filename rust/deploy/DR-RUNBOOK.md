# Berry Hub 灾备还原手册（DR Runbook）

> **目标 SLA（Berry 2.0 §6.3）**：**RPO ≤ 24 小时**（每晚 `berry-rust-backup.timer` 全量备份 + SHA-256 校验）、**RTO ≤ 30 分钟**（空机 / 空库完整恢复并重连全部 Mac Runner）。

---

## 1. 备份产物位置与结构

每晚自动备份位于中枢主机 `/root/berry-backups-nightly/berry-<YYYYMMDD-HHMMSS>/`：
- `berry.sql.zst`（或 `berry.sql.gz`）：MySQL `berry` 全库逻辑备份（`--single-transaction --routines --triggers`）
- `blobs.tar.zst`（如有）：`/var/lib/berry/blobs` 附件与工具图片内容寻址存储
- `SHA256SUMS`：备份完整性校验清单

## 2. 灾备还原步骤（空库 / 新主机）

```bash
# 1) 选择最新校验通过的备份目录
BACKUP_DIR=$(ls -1dt /root/berry-backups-nightly/berry-* | head -1)
cd "$BACKUP_DIR" && sha256sum -c SHA256SUMS

# 2) 停中枢写流量（若原机仍活）
systemctl stop berry-rust-hub

# 3) 建库并导入（支持 .sql.zst / .sql.gz / .sql）
mysql -h127.0.0.1 -uroot -e "CREATE DATABASE IF NOT EXISTS berry CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;"
if [ -f berry.sql.zst ]; then
  zstd -dc berry.sql.zst | mysql -h127.0.0.1 -uberry -p"${BERRY_DB_PASS:?}" berry
elif [ -f berry.sql.gz ]; then
  gzip -dc berry.sql.gz | mysql -h127.0.0.1 -uberry -p"${BERRY_DB_PASS:?}" berry
else
  mysql -h127.0.0.1 -uberry -p"${BERRY_DB_PASS:?}" berry < berry.sql
fi

# 4) 恢复 /etc/berry/hub.env、/etc/berry/alert.env 与 blobs（若有）
[ -f blobs.tar.zst ] && tar --zstd -xf blobs.tar.zst -C /

# 5) 启动中枢（启动时自动执行 D12 机器在线态对账，把陈旧 online 置为 offline）
systemctl start berry-rust-hub
curl -fsS http://127.0.0.1:8787/health
```

## 3. 还原后验收门（必须全部通过）

1. `/health` 返回 `{"status":"ok","dbOk":true,...}`；
2. 60 秒内所有在线 Mac Runner 自动重连 `runner.hello`，`GET /api/v1/machines` 全部显示 `online`；
3. 核对关键表行数与最新会话：`SELECT COUNT(*) FROM sessions; SELECT COUNT(*) FROM session_events; SELECT COUNT(*) FROM messages;`；
4. 跑一次只读 SLA 巡检：`python3 rust/deploy/scripts/hub-sla.py`（全绿）。

## 4. 季度演练纪律

每季度在隔离 MySQL 实例（如本机 `127.0.0.1:33307` 的临时库 `berry_dr_drill`）按第 2 节真实导入一次最新备份，实测耗时并记录在运维日志，确认 **RTO ≤ 30 min** 且 `berry-hub` 可正常启动通过 `/health`。
