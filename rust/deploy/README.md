# Berry Rust 部署 / 迁移套件

> **⚠ v0.4 纠偏（2026-12-26）**：**正式前端 = 旧 `web/` 壳改造接 Rust Core（进行中）**；本套件当前只提供 Rust 底层与迁移/部署。`web-next/` 仅本地协议原型（`quickstart.sh --prototype-web` 显式启用），**不是产品、不部署、不用于生产/迁移**。详见 `~/code/test/文档/技术调研/Berry-Rust全面复盘与旧Web改造计划-2026-12-26.md`。

完整说明见 [`../docs/quickstart.md`](../docs/quickstart.md)。

- `scripts/quickstart.sh` — 本地一键启动/停止/查看 hub + runner + 本地 MySQL 容器（`~/.berry-rust/`）；**web-next 原型默认不启动**（`NO_WEB=1` / quick.env `WEB_ENABLED=0`），仅本地协议调试时用 `--prototype-web` 显式启用
- `scripts/make-legacy-fixture.sh` — 生成旧 Berry/Hapi SQLite 样例库（3 会话 / 32 消息，覆盖 output·codex·event 三家族、工具调用、zstd BLOB；供演练/测试）
- `scripts/rehearse-legacy-import.sh` — M4 迁移演练：样例/真实旧库副本 → 独立 MySQL 容器 `berry-mysql-rehearsal`(33309) → `migrate.sh` dry-run/apply/二次 apply 幂等 → 临时 `berry-hub` 校验登录/会话/快照/消息/时间线/搜索 → 清理（支持 `--keep`/`--evidence-dir`/`--fixture`/`--mysql ... --yes`）
- `scripts/migrate.sh` — 旧 Berry SQLite + Claude/Codex/OpenCode/Pi/Cursor 本地会话 → MySQL（默认 dry-run，`--apply` 写入；显式 `--legacy <path>` 默认只选旧库来源）
- `scripts/smoke.sh` — 已运行栈的 API 冒烟检查；`quick.env` 的 `WEB_ENABLED=0`/未设时默认跳过 web 检查（显式 `--web <url>` 仍检查；显式传 `--web` 时 web-next 原型额外查 `/config`、`/pkg`，旧 Web 壳只查首页）
- `scripts/backup.sh` — MySQL dump + blobs + env + SHA256SUMS 备份（保留最近 N 份）
- `scripts/build-release.sh` — release 构建本机或 Linux musl 交叉产物（→ `rust/dist/`）；其 `rust/dist/web/` 是 web-next 原型打包，**不用于生产**（只发布 Rust 侧可加 `--no-web`）
- `env/hub.env.example`、`env/runner.env.example` — hub / runner **生产**环境变量模板；`env/web.env.example` 为 **prototype-only（NOT for production）**，仅 web-next 原型调试用
- `systemd/berry-hub.service`、`systemd/berry-runner.service` — 生产 systemd 单元；`systemd/berry-web.service` 为 **prototype-only（NOT for production）**，生产勿 enable
- `nginx/berry.conf` — **W4 目标模板**（旧 Web 改造完成后）：nginx 托管旧 Web 静态 + 同源反代 `/api/v1`、`/ws/v1`、`/health` 到 `berry-hub`；当前生产/原型都不部署 web-next 到生产路径

最短路径（本地默认只起 hub + runner + MySQL；不启动 web-next 原型）：

```bash
bash rust/deploy/scripts/quickstart.sh up        # 本地起 hub(8787)+runner+MySQL；WEB_ENABLED=0（web-next 原型不启动）
bash rust/deploy/scripts/smoke.sh --prompt       # 冒烟（默认跳过 web 检查）
bash rust/deploy/scripts/quickstart.sh up --prototype-web   # 仅本地协议调试：显式启用 web-next 原型（非产品）
bash rust/deploy/scripts/rehearse-legacy-import.sh   # 迁移演练（独立临时容器/hub，自动清理）
bash rust/deploy/scripts/migrate.sh --dry-run    # 看可导入历史
bash rust/deploy/scripts/migrate.sh --apply      # 导入
```

生产切流（W4）以 v0.4 复盘计划为准：旧 Web 壳改造完成后用同一份 `web/` 构建产物替换静态，nginx 同源反代到 Rust hub；在 W2/W3 完成前 `berry.ucyy.cn` 保持旧 hub + 旧 Web 不动。详见 [`../docs/quickstart.md`](../docs/quickstart.md) §3–§4。