# Berry Core 升级：两种模式与写闸门

2026-12-16（"两种升级模式"）：Core 的升级从服务器上的手工脚本变成仓库内机制，
`idle`（空闲窗口）与 `forced`（强制中断）两种模式都走同一条受保护的换装路径。

## 模式

| 模式 | 行为 |
|------|------|
| `idle`（默认，字段可省略，老客户端等价） | 不打断任何对话；开放轮次与待答请求清零后连续三次轮询确认安静窗口，才换装。等待中可取消。 |
| `forced` | 先通过与用户手动停止相同的路径停止进行中的对话（保留停止回执与恢复标记），有界排空后立即换装。 |

两种模式都由 `POST /api/maintenance/hub-upgrade`（仅属主）发起，`GET` 查询进度，
`POST /hub-upgrade/cancel` 取消一个还在等待的 idle 升级。设备（Agent）的升级
`upgrade-runner` 同样新增可选 `mode` 字段，语义相同。

## 执行器

实际换装由 `berry-bot hub-upgrade-exec <plan.json>` 完成 —— hub 通过
`systemd-run`（失败则 `setsid`）拉起的**脱离进程**执行，因为它要替换的正是
调用它的 hub。执行器负责：

1. 写闸门（若部署配置了闸门文件）；
2. 备份 `settings.json` 与数据库；
3. `systemctl stop` → 原子替换二进制 → `systemctl start`；
4. 健康检查（新 Core 必须自报目标版本）；
5. **写通道断言**：未鉴权的 `POST /api/sessions/…` 必须由 Core 返回 401，
   绝不允许是代理的 503 —— 2026-12-16 那次"维护闸门没撤、写请求被 503 一小时"
   的事故，在此结构性不可复发：闸门在 `finally` 里撤，且断言失败即判失败；
6. 任一步失败自动回滚到原二进制并重启；收据落在
   `BERRY_HOME/hub-upgrade/`（`last-receipt.json`）。

目标版本来自签名 OTA 清单（`shared/src/otaManifest.ts` 的同一信任根），
下载归档校验摘要后解包出二进制，执行器再次校验其摘要。

## 部署闸门（可选但强烈建议）

换装期间写请求返回干净的 503，而不是连接被拒。在反向代理中加：

```nginx
# /api/ location 或 server 块内
set $berry_write_gate 0;
if ($request_method ~ ^(POST|PUT|PATCH|DELETE)$) { set $berry_write_gate 1; }
if (!-f /run/berry-write-gate) { set $berry_write_gate 0; }
if ($berry_write_gate = 1) { return 503; }
```

然后给 Core 的 systemd 单元加环境：

```ini
[Service]
Environment=BERRY_HUB_UPGRADE_GATE_FILE=/run/berry-write-gate
Environment=BERRY_HUB_UPGRADE_SERVICE=berry-hub
```

未配置闸门文件时执行器跳过闸门步骤并照常换装（收据如实记录
`gate.opened=false`）；配置后，闸门的存在性由 `finally` 与 401 断言共同保证。
