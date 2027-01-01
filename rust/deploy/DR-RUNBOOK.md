# Berry 2.0 生产容灾与整机重建手册（DR Runbook · A-08 / S-11）

> 适用范围：Berry Rust Hub + MySQL 8 + Blob 存储 + systemd/nginx 生产主机（`121.205.88.108`）
> 当前 RPO / RTO 基线：
> - **RPO ≤ 24 小时**（每日 03:30 `berry-rust-backup.timer` 跑 `nightly-backup.sh`；换装前 `hub-swap.sh` 另留 7 份全量备份）；
> - **RTO ≤ 15 分钟**（已实测 `restore-drill.sh` 还原 MySQL + blobs + 校验 11 项耗时 55s；空主机重装含 MySQL/nginx/TLS 约 10–15 分钟）。

---

## 1. 备份目录结构与校验（与 `backup.sh` / `nightly-backup.sh` 精确对齐）

`backup.sh` 在 `/root/berry-backups-nightly/berry-<YYYYMMDD-HHMMSS>/`（及 `/root/berry-backups/`）产出以下文件：

| 文件名 | 内容 | 权限 |
|---|---|---|
| `mysql-berry.sql.gz` | `mysqldump --single-transaction --routines --triggers` 全库压缩包 | `0600` |
| `blobs.tar.gz` | `BERRY_BLOB_DIR` 附件/图片归档 | `0600` |
| `env-hub.env` | `/etc/berry/hub.env` 快照 | `0600` |
| `env-alert.env` | `/etc/berry/alert.env` 快照（`nightly-backup.sh` 自动归档） | `0600` |
| `MANIFEST.txt` | 数据库名、行数、迁移版本、备份时间 | `0644` |
| `SHA256SUMS` | 上述核心文件的 SHA-256 校验清单 | `0644` |

### 异地加密归档命令（每周 / 重大变更后执行）

```bash
BACKUP_DIR="$(ls -1dt /root/berry-backups-nightly/berry-* | head -1)"
tar -czf - -C "$(dirname "$BACKUP_DIR")" "$(basename "$BACKUP_DIR")" \
  | openssl enc -aes-256-cbc -pbkdf2 -iter 600000 -salt -out "/tmp/$(basename "$BACKUP_DIR").tar.gz.enc"
# 推送至本机或异地冷备机（勿留明文在公共对象存储）
```

---

## 2. 同主机快速恢复流程（先还原 env，再导库）

```bash
BACKUP_DIR="/root/berry-backups-nightly/berry-<YYYYMMDD-HHMMSS>"

# Step 1: 校验备份完整性
(cd "$BACKUP_DIR" && sha256sum -c SHA256SUMS)

# Step 2: 停止 Hub 防止还原期间写入
systemctl stop berry-rust-hub

# Step 3: 先还原配置文件（确保凭据环境变量可读）
install -d -m 0700 /etc/berry
install -m 0600 "$BACKUP_DIR/env-hub.env" /etc/berry/hub.env
[ -f "$BACKUP_DIR/env-alert.env" ] && install -m 0600 "$BACKUP_DIR/env-alert.env" /etc/berry/alert.env
set -a && source /etc/berry/hub.env && set +a

# Step 4: 还原 MySQL 全库（从 BERRY_HUB_MYSQL_URL 解析连接或显式指定 root）
gunzip -c "$BACKUP_DIR/mysql-berry.sql.gz" | mysql -h127.0.0.1 -uberry -p"${BERRY_DB_PASS:?set BERRY_DB_PASS}" berry

# Step 5: 还原 Blob 附件目录
rm -rf "${BERRY_BLOB_DIR:?}" && mkdir -p "$BERRY_BLOB_DIR"
tar -xzf "$BACKUP_DIR/blobs.tar.gz" -C "$(dirname "$BERRY_BLOB_DIR")"

# Step 6: 启动 Hub 并跑健康 + SLA 门禁
systemctl start berry-rust-hub
curl -fsS http://127.0.0.1:8787/health
python3 /usr/local/sbin/berry-hub-sla --hub http://127.0.0.1:8787 --token "$BERRY_CLIENT_TOKEN"
```

---

## 3. 空主机整机重建清单（Empty-Host Rebuild Checklist）

当原生产宿主机彻底不可用、需在新 Debian 12 主机从零拉起时，按顺序执行：

1. **基础环境**：安装 MySQL 8、nginx（含 HTTP/2 + HTTP/3）、`python3`、`curl`、`rsync`；创建 `/opt/berry-rust/{bin,scripts,web}` 与 `/etc/berry`（`0700`）；
2. **还原配置与证书**：
   - 解密并拷贝 `env-hub.env` → `/etc/berry/hub.env`、`env-alert.env` → `/etc/berry/alert.env`（均为 `0600`）；
   - 恢复 nginx 站点配置（`berry.ucyy.cn` / `agent.supertoken.lol:8443`）与 LE ECC TLS 证书（`/etc/nginx/ssl/`），执行 `nginx -t && systemctl reload nginx`；
3. **初始化 MySQL 与还原数据**：
   - 创建 `berry` 数据库与 `berry` 账号（密码与 `BERRY_HUB_MYSQL_URL` 一致）；
   - 执行第 2 节 Step 4 & Step 5 还原 `mysql-berry.sql.gz` 与 `blobs.tar.gz`；
4. **安装 Hub 二进制、前端静态与自愈组件**：
   - 部署最新 `berry-hub` 至 `/opt/berry-rust/bin/berry-hub` 及最新 `web/dist` 至 `/opt/berry-rust/web`；
   - 执行 `bash rust/deploy/scripts/install-self-heal.sh` 装齐 `berry-rust-hub.service`、watch/rescue、每日备份 `berry-rust-backup.timer` 与主机告警 `berry-hub-alert`；
5. **切换 DNS 与验活两台 Mac Runner**：
   - 更新 `berry.ucyy.cn` / `agent.supertoken.lol` A 记录指向新 IP；
   - 确认 `GET /api/v1/machines` 显示全部已注册主机（主机 A / 主机 B）均为 `online`；
   - 跑通 `/usr/local/sbin/berry-hub-sla` 与端到端对话发收测试。

---

## 4. 定期恢复演练（Restore Drill）

在不触碰生产库的临时库上执行，并把耗时与校验结果记入运维台账：

```bash
bash /opt/berry-rust/scripts/restore-drill.sh \
  --backup "$(ls -1dt /root/berry-backups-nightly/berry-* | head -1)"
```
