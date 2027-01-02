# Berry Rust 快速上手 · 迁移 · 部署手册

> **⚠ v0.4 纠偏（2026-12-26 晚）**：**正式前端 = 旧 `web/` 壳改造接 Rust Berry Core（进行中）**，**不新建前端**。`web-next/`、`android-next/`、`ios-next/` 仅**本地协议原型，非产品、不部署、不用于生产/迁移**。本套件当前只提供 **Rust 底层（hub/runner/store/importer/client-core）+ 迁移/部署**：`quickstart.sh` 默认只起 hub+runner+MySQL，**不启动 web-next**（仅本地调试显式 `--prototype-web`）；生产切流必须等「旧 Web 接 Rust Core」完成（W4，见 `~/code/test/文档/技术调研/Berry-Rust全面复盘与旧Web改造计划-2026-12-26.md`）。Rust hub/runner/MySQL/importer/迁移演练等后端部分仍然有效。

> 目标：本地 3 分钟跑起来（Berry Core `berry-bot hub` + Berry Bot Runtime `berry-bot runtime` + MySQL；前端口径见上），
> 把旧数据/本地 agent 历史导进来，然后按同一套 Rust 资产部署到服务器长期使用（生产前端待旧 Web 改造完成）。
> 产品术语：**Berry Core**（服务端 `berry-bot hub`）/ **Berry Bot Runtime**（`berry-bot runtime`，原 runner）/
> 三端共享 **Berry Core 客户端核心**（`berry-client-core`，Rust → wasm 给旧 Web 壳 / UniFFI 给旧 Android、iOS 壳）。

---

## 0. 你需要什么

| 依赖 | 本地快速开始 | 生产服务器 |
|---|---|---|
| Rust | 1.85+ / cargo 1.97（编译 `rust/`） | 只跑发布二进制则不需要 |
| Docker | 可选：跑本地 MySQL 容器（或 `--mysql-url` 用外部 MySQL 8） | 不需要（用现成 MySQL 8） |
| Bun | 可选：**仅**本地协议原型 `--prototype-web` 时跑 web-next（`bun serve.ts`）；默认不需要 | 不需要（生产不部署 web-next；本套件不部署前端） |
| Agent CLI | 至少装一个：`claude` / `codex` / `pi`（`mock` 无需） | 与 runner 同用户已登录 |
| 反向代理 | 不需要 | nginx + TLS（HTTPS/WSS）；W4 目标：旧 Web 静态 + 同源反代到 Rust hub |

---

## 1. 本地一键跑起来（3 分钟）

在 `berry-bot/` 仓库根目录执行：

```bash
# 默认：内置 mock agent + 本地 MySQL 容器(berry-mysql-local:33308) + hub(8787) + runtime
# 不启动 web-next（NO_WEB=1 / quick.env WEB_ENABLED=0）——旧 Web 改造完成前不启动新前端原型
bash rust/deploy/scripts/quickstart.sh up
```

看到 `✔ Berry Rust 已启动` 后：

- Hub API 在 **http://127.0.0.1:8787**（健康检查 `/health`）；`quick.env` 记录 `WEB_ENABLED=0`；
  启动输出提示「Web: 未启动（旧 Web 改造完成前不启动新前端原型；本地调试可加 --prototype-web）」。
- 用静态管理员 token（`quickstart.sh env` 查看 `CLIENT_TOKEN`）直接调 API，或脚本冒烟（默认跳过 web 检查）：

```bash
bash rust/deploy/scripts/smoke.sh --prompt
```

- 正式前端 = **旧 `web/` 壳改造接 Rust Core**（进行中，见 v0.4 复盘计划）；W1–W3 完成前旧 Web 仍接旧 hub，不接本 Rust 栈。

### `berry` CLI 快捷子命令（CLI-First）

会话内的 `berry` CLI 由 Runner 经 `BERRY_TOOL_SOCK` 自动鉴权（子进程无明文令牌）；独立终端用 `berry --hub <url> --token <token> ...` 或环境变量 `BERRY_HUB_URL` / `BERRY_TOKEN`。`berry catalog` 列当前调用者可见的工具，`berry call <tool> --args '<json>'` 调任意工具；常用快捷子命令（`berry <cmd> --help` 看全部参数与别名）：

```bash
berry peer list | inspect <id-prefix> | ping <id-prefix> "<msg>" | spawn "<msg>" [--name ...] [--agent ...] [--cwd ...] [--machine ...]
berry session title "<title>"; berry session jobs
berry tasks --action list; berry goal --action show; berry search "<query>"; berry machines
berry notify "<message>" [--title ...]; berry ask "<question>" [--option ...]
berry skill list; berry skill lookup <name>; berry find <query>; berry grep <query>
berry send-file <path>; berry display-image <path>; berry file put <path>; berry file get <id>; berry file ls
berry bot-item --action list|show|add|set|done|ask|comment [--item-id ...] [--title ...] [--detail ...] [--status ...] [--ask '<json>'] [--text ...] [--all]
berry bot-task --action list|add|pause|resume|delete [--task-id ...] [--text ...] [--prompt ...] [--every 90m|--at "in 30m"] [--max-runs N]
berry machine-local-read --kind directory|files|git_diff [--path ...] [--session-id-prefix ...] [--session-id ...] [--query ...] [--limit N] [--staged]
```

`bot-item`/`bot_task` 只对 BotHome 的 `bot-tools` 令牌开放；`machine_local_read` 经中枢 → 会话机器的 `hub.local` 安全通道只读检查目录/文件/git diff，机器侧 W0-09 凭据黑名单会拒绝凭据路径（`permission_denied`）。需要主人批准的工具退出码为 `2` 并输出 `pending_approval`（附 `approvalId` 与 `argsSha256`），不要循环重试。协议细节见 [`protocol-v1.md`](protocol-v1.md) §29。

### 本地协议原型（仅调试：`--prototype-web`，非产品）

> `web-next/` 是早期误建的新前端原型，**不是产品、不部署、不用于生产/迁移**。仅在需要验证 Rust 协议/UI 时于本地启用；其 README 的技术记录仍作参考保留。

```bash
bash rust/deploy/scripts/quickstart.sh up --prototype-web   # 显式启用 web-next 原型；quick.env WEB_ENABLED=1
```

启用后（**仅本地调试，非产品路径**）：

1. 浏览器打开 **http://127.0.0.1:3000**（web-next 原型）
2. 「账号登录」→ 填用户名（≥1 字符）+ 密码（≥8 位）→ 点 **注册首个用户**
   （首个用户固定落在 `default` namespace；之后匿名注册关闭，管理员可用静态 token 创建用户）
3. 点左侧「新建会话」→ 机器选本机 → Agent 填与 runner 一致的 agent 名（mock 模式填 `mock`）→ 发送 prompt。
   即可验证流式消息、工具卡、权限审批、终端、Goal/Plan、队列、Fork/Rewind、搜索等 Rust 协议能力。

也可以「静态 Token」页填 `CLIENT_TOKEN` 连接；`--no-web` 可显式关闭（默认即关闭）。`smoke.sh` 默认跳过 web 检查，显式 `--web http://127.0.0.1:3000` 才检查原型（会额外查 `/config`、`/pkg`）。

### 局域网 / 手机端接入（`--lan`；原型验证）

```bash
bash rust/deploy/scripts/quickstart.sh restart --lan --agent claude
```

- hub 改为监听 `0.0.0.0`（默认只监听 127.0.0.1）；web-next 原型仅在 `--prototype-web` 时随 `--lan` 监听 `0.0.0.0`；启动输出会打印局域网地址（例如 `手机 App/客户端服务器地址 http://192.168.x.x:8787`）。macOS 首次会弹防火墙放行，请允许。
- 手机浏览器访问原型：`--prototype-web --lan` 后打开 `http://<电脑IP>:3000`（页面 `/config` 按请求 Host 生成同源 `ws://.../ws/v1/client`，经 `serve.ts` 的 `/ws/*` 代理到 hub）。
- Android：`android-next/` 仅是**原型**（APK 不发布、不用于生产/迁移），只可本地验证；正式客户端仍是旧 `android/` 壳（后续 UniFFI 改造）。本地验证原型时登录页「服务器地址」填 `http://<电脑IP>:8787`；原型验证同样需要 runner 在线。

常用管理命令：

```bash
bash rust/deploy/scripts/quickstart.sh status
bash rust/deploy/scripts/quickstart.sh logs hub|runtime|web [--follow]
bash rust/deploy/scripts/quickstart.sh restart --agent claude   # 切真实 agent（见下）
bash rust/deploy/scripts/quickstart.sh stop                    # 停 hub/runtime（及在跑的原型 web；MySQL/数据保留）
bash rust/deploy/scripts/quickstart.sh reset --yes             # 彻底清空本地数据 + MySQL 容器
```

数据/配置/日志全部在 `~/.berry/`（`quick.env` 权限 600 含 token，并记录 `WEB_ENABLED=0/1`；`data/blobs`、`runtime-state`、`runtime-spool`、`logs/`、`backups/`）。

### 用真实 agent（Claude / Codex / Pi / ACP）

runner 进程启动时选定一个 agent 适配器；切换后重启即可：

```bash
# Claude Code CLI（需本机 `claude` 已登录）
bash rust/deploy/scripts/quickstart.sh restart --agent claude
# Codex app-server（需本机 `codex` 已登录/配置）
bash rust/deploy/scripts/quickstart.sh restart --agent codex
# Pi
bash rust/deploy/scripts/quickstart.sh restart --agent pi
# 任意 ACP 命令 / 声明式 flavor（opencode|cursor|dsh|agy|kimi|hermes|grok|zcode|copilot）
bash rust/deploy/scripts/quickstart.sh restart --agent "acp:/path/to/agent --flag"
bash rust/deploy/scripts/quickstart.sh restart --agent opencode
```

说明：
- 权限默认 `--permissions defer`：工具调用前会在客户端显示审批卡片（Allow/Reject；当前可用 `--prototype-web` 原型页面验证，正式旧 Web 壳改造中），也可用 `BERRY_RUNTIME_PERMISSIONS=auto`（在 quick.env 改 `AGENT_SPEC` 或直接传环境）自动批准；默认建议先 defer。
- 会话内模型可在 runner 启动参数/env 指定默认（`BERRY_RUNTIME_MODEL`），或由 hub `session_config` 下发（客户端模式/模型入口，旧 Web 改造完成后暴露）。
- Claude 的 `--permission-mode`、Codex 的 sandbox/collaborationMode 会按客户端「权限/交互模式」在**下一个 turn**生效。
- 终端：客户端「终端」入口（原型页面顶部按钮）打开 PTY（服务端固定 shell、cwd=会话 cwd；受空闲超时/数量上限保护）。
- 如果你是在 **Claude Code 会话里**运行 quickstart：脚本会自动给 runner 进程剥离 `ANTHROPIC_*`/`CLAUDE*` 会话注入变量
  （否则嵌套 `claude` CLI 会继承当前会话的 `ANTHROPIC_MODEL` 等导致模型报错）；在普通终端启动则原样继承你的环境。
- 已实测真实 agent 闭环：Claude Code CLI（`BERRY_REAL_OK`，turn completed 8.7s）与 Codex app-server（turn completed，模型/回复由本机 Codex provider 配置决定）。

---

## 2. 迁移历史数据（旧 SQLite + 本地 agent 会话）

`berry-importer` 支持 6 个来源，全部**幂等**（重复跑安全）、支持 `--dry-run`：

| 来源 | 默认路径 | 说明 |
|---|---|---|
| 旧 Berry/Hapi SQLite | `$BERRY_HOME/berry.db`（`BERRY_HOME` 默认 `~/.berry-bot`，`DB_PATH` 可覆盖；或 `--legacy <path>`） | 旧 sessions/messages 解码成 BerryEvent 历史（origin=replay）；apply 前自动备份旧库副本 |
| Claude Code | `~/.claude/projects` | `**/*.jsonl` 转录 → 会话/消息/事件（sidechain 子代理跳过） |
| Codex | `~/.codex/sessions` | rollouts `**/*.jsonl` |
| OpenCode | `~/.local/share/opencode`（或 `$OPENCODE_HOME`） | `opencode.db` + `storage/` |
| Pi | `~/.pi/agent/sessions` | `**/*.jsonl` |
| Cursor | `~/.cursor` 或 `~/Library/Application Support/Cursor/User` | 旧 chats/acp-sessions + `state.vscdb` |

### 2.1 先演练：独立临时库 + 临时 hub 全链路校验（推荐）

正式切流前先在隔离环境跑一遍完整演练（默认自动起专用 MySQL 容器 `berry-mysql-rehearsal`：`127.0.0.1:33309`、无持久卷、随容器删除；临时 `berry-bot hub` 随机端口；**不碰** `~/.berry`、`berry-mysql-local`(33308)、`berry-mysql8-test`(33307)）：

```bash
bash rust/deploy/scripts/rehearse-legacy-import.sh
# 想保留现场调试可加 --keep（结束会打印清理命令）
bash rust/deploy/scripts/rehearse-legacy-import.sh --keep
# 把 fixture/日志/报告/校验 JSON 复制出来留档（容器与临时 hub 仍会自动清理）
bash rust/deploy/scripts/rehearse-legacy-import.sh --evidence-dir /tmp/berry-m4-evidence
```

脚本做的事：生成旧 schema 样例库（`rust/deploy/scripts/make-legacy-fixture.sh`，3 会话 / 32 消息 / 1 条 zstd BLOB，覆盖 `output`/`codex`/`event` 三家族 + 工具调用/thinking/plan/goal/error/compaction/未知 shape/纯文本兜底）→ `berry-importer legacy --dry-run` 与 `migrate.sh --dry-run` 核对计数 → `migrate.sh --apply`（自动备份旧库 + 写 `import-report-*.json`）→ 再 `--apply` 一次验证幂等 → 起临时 `berry-hub` → 用 curl 校验：

- `/health`（`status=ok, dbOk=true`）；
- 静态 Admin token `/api/v1/auth/me`（`scopes=admin`）；首用户注册 + 登录换 token + `/auth/me`（`scopes=client, namespace=default`）与跨 namespace 隔离（用户访问 `team-b` 会话 → 404，Admin → 200）；
- `GET /api/v1/sessions`：全部导入会话可见，`title/tag/agent/model/cwd/createdAt/updatedAt/lastSeq` 与旧库一致；
- 每会话 `GET .../snapshot`：`session/cursor/state` 齐全，`recentEvents` 非空、`origin=replay`、`source.agent=legacy`、`source.backend=legacy-sqlite`、`epoch=0`、`seq` 连续；
- `GET .../messages` 条数与旧库一致（含 tool_result 原始兜底、zstd BLOB 解压文本）；`GET .../events` 时间线顺序与 snapshot 一致、`hasMore=false`；
- 搜索：`GET /api/v1/search?q=` 会话元数据命中（tag/title）、CJK ngram（`迁移`）、assistant 文本（`kestrel-42`）、zstd BLOB 解压文本（`zephyr-99`）、codex event 文本（`nebula-55`）、带 `sessionId` 的会话内搜索、空 `q` 返回 400。

全绿（`结果：N 通过 / 0 失败`）再进入正式导入。常用选项：

| 选项 | 作用 |
|---|---|
| `--keep` | 保留容器/hub/临时目录供调试（结束打印清理命令；调试后记得 `docker rm -f berry-mysql-rehearsal` 与 `kill <pid>`） |
| `--evidence-dir <dir>` | 结束时把 fixture、dry-run/apply 报告、日志、校验 JSON 复制到该目录（默认清理临时目录） |
| `--fixture <旧库副本>` `[--search-term <词>]` | 用真实旧库的副本演练（复制到临时目录、原文件只读不动；不跑样例专用断言，搜索需 `--search-term`） |
| `--mysql <url> --yes` | 用外部一次性临时库（**必须显式 `--yes`**；会写入该库且脚本不清理；脚本拒绝 33307/33308 与当前运行栈 `~/.berry/quick.env` 的 DSN） |
| `--port <p>` / `--hub-port <p>` | 覆盖 MySQL 容器宿主端口（默认 33309）/ 临时 hub 端口（默认自动选空闲；拒绝 8787） |
| `--importer-bin <path>` / `--hub-bin <path>` | 指定二进制（默认查 cargo target / `~/.cargo-target/debug` / `rust/dist/host-*`） |

也可单独生成样例库（例如喂给其它测试）：`bash rust/deploy/scripts/make-legacy-fixture.sh /tmp/berry-legacy.db`。

### 2.2 旧库定位（正式导入前）

- 旧 TS hub 的数据目录 = `BERRY_HOME`（默认 `~/.berry-bot`），SQLite 默认 `$BERRY_HOME/berry.db`；设了 `DB_PATH` 时以它为准（`~` 会展开）。
- 在旧服务器上找 DB：
  ```bash
  ls -la "${BERRY_HOME:-$HOME/.berry-bot}"/berry.db*
  systemctl cat <旧 hub 服务名> | grep -E 'BERRY_HOME|DB_PATH'     # 或 docker inspect 挂载卷
  ps eww -p <旧 hub pid> | tr ' ' '\n' | grep -E '^(BERRY_HOME|DB_PATH)='
  find /home /root /opt /var/lib /srv -maxdepth 4 -name 'berry.db' 2>/dev/null
  ```
- 旧库通常为 WAL 模式：**在旧服务停写/停服后拷贝** `berry.db`（若同目录有 `berry.db-wal` / `berry.db-shm` 一并拷贝），再对副本校验：
  ```bash
  sqlite3 /path/to/berry.db.copy "PRAGMA integrity_check;"   # 期望输出 ok
  ```
  `berry-importer` 只读打开旧库；`migrate.sh --apply` 还会先把旧库备份到备份目录。不要拿唯一的生产副本直接做实验；先拷贝副本。
- 把副本带到新机演练一次：`bash rust/deploy/scripts/rehearse-legacy-import.sh --fixture /path/berry.db.copy --search-term <能命中的词>`。

### 2.3 正式导入（dry-run → apply）与迁移校验清单

先看计数（不写库）。显式传 `--legacy <path>` 时默认**只选旧库来源**（不会夹带本机 Claude/Codex 转录；要叠加其它来源再一起传 `--claude`/`--codex` 等；完全不传来源选择器才是全部来源）：

```bash
bash rust/deploy/scripts/migrate.sh --legacy /path/berry.db --dry-run
# 目标库取 ~/.berry-rust/quick.env 时可省略 --mysql；只看默认旧库用 --legacy 指向它（或 DB_PATH）
bash rust/deploy/scripts/migrate.sh --legacy "${BERRY_HOME:-$HOME/.berry-bot}/berry.db" --dry-run
# 不传来源选择器 = 全部来源（旧库若在默认路径也会一起算）
bash rust/deploy/scripts/migrate.sh --dry-run
```

确认后真正导入（自动先备份旧 SQLite 到 `~/.berry-rust/backups`，并生成 `import-report-<ts>.json`；`--backup-dir` 可改位置）：

```bash
bash rust/deploy/scripts/migrate.sh --legacy /path/berry.db --apply
```

**共存期只登记机器**：新旧 hub 并行、旧 hub 仍在写旧库时，全量增量导入会把 02:xx 之后的新消息一并带进新库（旧会话重新出现未读）。此时只登记旧库的机器行即可——`legacy` 全量导入也会一并带上机器，这里是单独执行的入口：

```bash
berry-importer legacy-machines --sqlite /path/berry.db --mysql "$MYSQL_DSN" --dry-run   # 先看 machines_total
berry-importer legacy-machines --sqlite /path/berry.db --mysql "$MYSQL_DSN"           # 登记为离线机器（幂等）
# 旧中枢的模型目录（网关、模型、各机器用什么）：从旧 settings.json 导入；先 dry-run 看计数。
# 旧设置里没有 key（key 在各机器上）——Rust runner 连上后由中枢向上采集。可重跑：只补缺的行；--replace 用旧记录覆盖已有行（key 不动）。
berry-importer catalog --settings /root/.berry-bot/settings.json --mysql "$MYSQL_DSN" --dry-run
berry-importer catalog --settings /root/.berry-bot/settings.json --mysql "$MYSQL_DSN"
```

机器行以离线状态落库，保留旧名称（`metadata.displayName`，否则 `host`）与 namespace；已有行（其 Runner 可能已连上）只补空的名称/版本，不动在线状态。这样已导入会话的 `availability` 从 `no_machine` 变为如实的 `machine_offline`，等该机器的 Runner 以**同一个机器 ID** 连上新 hub 即变 `ready`（Rust runner 未配置 `BERRY_MACHINE_ID` 时会自动沿用本机旧安装的机器 ID）。

> ⚠ **大转录警告**：`~/.claude/projects` 等目录里可能有单个几百 MB 的会话（日志/工具输出极多），
> 全量导入既慢又占磁盘。脚本在待导入本地转录总计 > 500 MB 时会拒绝 `--apply`（提示源大小与前 3 大文件）；
> 建议只导入需要的项目子目录，例如：
> ```bash
> bash rust/deploy/scripts/migrate.sh --claude-root ~/.claude/projects/<project-dir> --apply
> ```
> 确认要全量再 `--max-total-mb 0`（或 `--yes`）。`--dry-run` 不做此限制。
> 该阈值**只统计本地转录目录**，旧 SQLite 不计入（旧库再大也不会触发；但仍会先备份，确保备份目录空间足够）。

**迁移校验清单**（按顺序打勾；演练脚本自动覆盖大部分）：

- [ ] **dry-run 计数**：`sessions_total` / `messages_total` 等于旧库 `SELECT COUNT(*) FROM sessions; SELECT COUNT(*) FROM messages;`；缺失列 warning 为空（或已逐条确认可接受）
- [ ] **apply 报告 vs dry-run**：`sessions_created` = dry-run `sessions_total`、`messages_imported` = `messages_total`、`messages_skipped=0`、`events_created>0`；`warnings` 仅预期类别（raw JSON fallback / non-zero `message_epochs`）
- [ ] **旧库只读备份**：`backups/legacy-<ts>-berry.db` 存在、`sha256` 与原件一致、原件未被修改；备份长期保留（不要只留一份在工作盘）
- [ ] **hub 会话列表**（Admin `GET /api/v1/sessions`）：全部导入会话可见，`tag/title/agent/model/cwd/createdAt/updatedAt/lastSeq` 与旧库/元数据一致；用户 token 只能看到自己 namespace
- [ ] **打开会话 / 快照**：`GET /api/v1/sessions/<id>/snapshot` 返回 `recentEvents`（非空且与预期事件数一致；`origin=replay`、`source.agent=legacy`、`source.backend=legacy-sqlite`、`epoch=0`、`seq` 连续）与 `state`
- [ ] **消息与时间线**：`GET .../messages` 条数与旧库一致（含原始兜底与 zstd 解压）；`GET .../events` 与 snapshot 一致、`hasMore=false`
- [ ] **搜索**：`GET /api/v1/search?q=<命中词>` 命中会话元数据与消息（中文 2 字以上走 ngram）；带 `sessionId` 的会话内搜索正常；客户端搜索框可用（W4 后的旧 Web 壳；本地可用 `--prototype-web` 原型验证）
- [ ] **重复导入幂等**：再跑一次 `--apply`，报告应为 `sessions_created=0`、`sessions_existing=sessions_total`、`events_created=0`、`events_deduplicated` = 首次 `events_created`，消息/事件总数不变
- [ ] **客户端手工验收**：登录、会话列表、打开历史会话看到消息/工具卡/thinking/plan 等、时间线顺序正常（旧 Web 壳改造完成后；本地可先用 `--prototype-web` 原型验证协议链路）

- 目标 MySQL 默认取 `~/.berry/quick.env` 的 `MYSQL_DSN`；也可 `--mysql mysql://user:pass@host:3306/db`；导入器会自动建表/迁移。
- 导入后的历史会话会出现在读取新 hub 的客户端左侧会话列表（W4 后的旧 `web/` 壳；本地可用 `--prototype-web` 的 web-next 原型验证；`origin=replay` 的历史消息，仅作浏览/参考；继续对话请新建会话）。
- 旧 TS 的其它资产（bots/推送/语音/relay 等）不在导入范围；旧库保持只读备份，不会修改。

### 2.4 迁移失败 / 切流后回滚

- **导入阶段失败**：旧 SQLite 只读、未被修改；新 MySQL 可保留脏数据重跑（导入幂等：会话/消息按 id upsert、事件按确定性 `eventId` 去重），或删库重建后重来。先看 `import-report-*.json` 与 `migrate.sh` 输出定位。
- **切流后回退到旧中枢（已不是常规手段）**：2026-12-27 02:32 切流后两套库各自增长、没有双向同步，旧中枢已于 2026-12-28 09:50 停用。回退到旧中枢等于丢掉切流后写进新库的全部数据——自 2026-12-27 12:54 起这一步在数据上不可逆。只有新中枢彻底起不来、又没有任何更新的可用构建时才考虑，动手前先把新库 `mysqldump` 一份留档。步骤：停新栈 → 旧 TS 服务拉回（旧 SQLite 在原处；若被误动用 `backups/legacy-<ts>-berry.db` 恢复并处理 `-wal`/`-shm`）→ runner 的 `BERRY_HUB_URL`、nginx、客户端入口指回旧 hub。
- **Rust 栈内部的回滚才是常规手段**：换回上一个构建，不碰数据库——`deploy-hub.sh` 的健康门禁不过会自动退回；手工步骤与带迁移时的注意事项见 §3.5。
- **新库保留不删**：新 MySQL / blobs / 导入报告留在原处，供排查与再次切流（导入幂等，可重跑，不产生重复）；确认放弃新栈后再归档清理。旧 SQLite 备份不要随回退删除。

---

## 3. 生产部署（Linux 服务器）

> **v0.4 口径**：本套件当前只部署 **Rust 底层**（`berry-hub` + `berry-runner` + MySQL + importer）。**正式前端 = 旧 `web/` 壳改造接 Rust Core（进行中；W4 才切流）**；生产**不要**部署 `web-next`（`rust/dist/web/`、`berry-web.service`、`web.env.example` 均 **prototype-only / NOT for production**，仅本地原型调试用）。在旧 Web 改造完成前，生产前端与 nginx 保持旧 hub + 旧 Web 不动（见 v0.4 复盘计划 §3/§5）。

### 3.1 构建发布产物

本机直接构建（或交叉构建 Linux 静态 musl 二进制，服务器无需 Rust）：

```bash
# 本机 release → rust/dist/host-<target>/（不需要原型 web 包时可加 --no-web）
bash rust/deploy/scripts/build-release.sh --host --no-web
# Linux x64 / arm64（需要 cargo-zigbuild + zig）
bash rust/deploy/scripts/build-release.sh --linux-x64 --linux-arm64 --no-web
```

产物：
- `rust/dist/host-<target>/` 或 `rust/dist/linux-x64/`、`linux-arm64/`：`berry-hub`、`berry-runner`、`berry-importer` + `SHA256SUMS`
- `rust/dist/web/`（若未加 `--no-web`）：**web-next 原型打包（非产品，不部署）**——静态文件 + `pkg/`（wasm）+ `serve.ts` + `SHA256SUMS`；勿拷入生产

### 3.2 服务器目录与用户

```bash
sudo useradd -r -m -d /home/berry -s /bin/bash berry
sudo mkdir -p /opt/berry/{bin,docs} /etc/berry /var/lib/berry /var/lib/berry-runner
sudo cp rust/dist/linux-x64/berry-{hub,runner,importer} /opt/berry/bin/   # 按架构选择
sudo cp rust/deploy/env/{hub,runner}.env.example /etc/berry/               # 改名为 hub.env / runner.env
sudo chown -R berry:berry /opt/berry /var/lib/berry /var/lib/berry-runner
sudo chmod 600 /etc/berry/*.env
```

准备 MySQL 8（示例）：

```sql
CREATE DATABASE berry CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER 'berry'@'127.0.0.1' IDENTIFIED BY 'CHANGE_ME_DB_PASSWORD';
GRANT ALL PRIVILEGES ON berry.* TO 'berry'@'127.0.0.1';
FLUSH PRIVILEGES;
```

填好 `hub.env` 与 `runner.env`（模板逐项注释；必改项：`BERRY_HUB_MYSQL_URL`、`BERRY_RUNNER_TOKEN`、`BERRY_CLIENT_TOKEN`、
`BERRY_PUBLIC_URL`、`BERRY_ALLOWED_ORIGINS`、`BERRY_SECRET_KEY`（封存网关 key，`openssl rand -base64 32`，只生成一次），以及 runner 的 `BERRY_HUB_URL`、`BERRY_RUNNER_TOKEN`、`BERRY_MACHINE_ID`、`BERRY_AGENT_SPEC`）。

> **模型目录要在中枢里可用，需要三样**：`BERRY_SECRET_KEY`（中枢才能封存 runner 交上来的 key）、`BERRY_PUBLIC_URL`（会话的中继地址）、以及导入或在设置页读出目录。缺密钥时会话仍能跑，但只能用机器自己持 key 的网关，设置页会说明目录为何 `broken`。
token 生成：`openssl rand -hex 24`。

> **不要**把 `rust/deploy/env/web.env.example` / `systemd/berry-web.service` 拷到生产：它们只服务 `web-next` 本地协议原型（prototype-only / NOT for production）。生产不需要 bun。

### 3.3 systemd + nginx（当前只部署 Rust 后端；前端/nginx 待 W4）

```bash
sudo cp rust/deploy/systemd/berry-{hub,runner}.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now berry-hub berry-runner
sudo systemctl status berry-hub berry-runner
```

> **旧 Web 改造完成（W4）后的目标**：`rust/deploy/nginx/berry.conf` 是目标模板——nginx 直接托管旧 Web 静态产物（`/opt/berry/web`）+ 同源反代 `/api/v1`、`/ws/v1`、`/health` 到 `127.0.0.1:8787`。**当前生产不要用该模板替换旧 nginx**，`berry.ucyy.cn` 保持旧 hub + 旧 Web 不动，直到 W2/W3 完成并 W4 切流（见 §4 与 v0.4 复盘计划 §5）。

- hub 只监听 `127.0.0.1:8787`；公网只开 nginx 443（+80 跳转）。**web-next 原型不是生产服务、不部署**（`berry-web.service` 勿 enable）。
- runner 可在同机或另一台机器（`BERRY_HUB_URL=wss://berry.example.com/ws/v1/runner`）。远程 runner 需装对应 agent CLI 并以 `berry` 用户登录（HOME=/home/berry）。
- 远程 runner 的文件/终端在 runner 机器上执行；hub 只存事件/元数据/blob。
- 首个用户：Rust API 直接注册（W4 同源反代后由旧 Web 壳调用；当前可用 curl）：
  `curl -X POST https://berry.example.com/api/v1/auth/register -H 'content-type: application/json' -d '{"username":"admin","password":"..."}'`
  （注：W4 前公网入口仍由旧 hub 提供。）

### 3.4 上线冒烟与备份

```bash
# 本地直接跑（服务器上；默认不检查 web-next 原型）：
bash rust/deploy/scripts/smoke.sh --hub http://127.0.0.1:8787 \
  --token "$CLIENT_TOKEN" --machine-id "$MACHINE_ID"
# W4 后检查旧 Web 壳：显式加 --web https://berry.example.com
# 仅本地原型调试（非产品）：smoke.sh --web http://127.0.0.1:3000（额外检查 /config、/pkg）

# 备份（MySQL dump + blob tar + env + SHA256SUMS；默认保留 7 份）
BERRY_QUICK_HOME=... # 或直接传 --mysql/--blob-dir/--env-file/--backup-dir
# 服务器上（quick.env 不存在时）示例：
bash rust/deploy/scripts/backup.sh \
  --mysql "mysql://berry:pass@127.0.0.1:3306/berry" \
  --mysql-container none --blob-dir /var/lib/berry/blobs \
  --env-file /etc/berry/hub.env --backup-dir /var/backups/berry --keep 14
```

cron 示例：`17 4 * * * /opt/berry/scripts/backup.sh --mysql ... --backup-dir /var/backups/berry --keep 14 >> /var/log/berry-backup.log 2>&1`
（把 `rust/deploy/scripts/backup.sh` 拷到 `/opt/berry/scripts/`）。

裁剪只删备份目录下 `berry-<时间>/` 这样的子目录，按份数留新的（`--keep 0` 一份不留，只在本来就要清空时用）。12-27 之前的脚本在根目录名本身带 `berry-` 时（如 `/root/berry-backups`）会把根目录也当成最旧的一份，第七次备份把当天全部备份连根删掉；已修（`8162d8ab`），老脚本拷贝务必换新。**升级前那次备份之后看一眼备份目录还在、新的一份也在，再换二进制。**

恢复（**先演练、再动手**）：`bash rust/deploy/scripts/restore-drill.sh --backup <备份目录> [--hub-bin ~/.cargo-target-deploy/release/berry-hub]`——把一份备份按下面的步骤还原到一次性 MySQL 容器 + 临时 blob 目录，验 SHA256SUMS、迁移账本、表行数、blobs 与 `files.sha256` 一一对应，并可起一个临时 hub 验 `/health`，结束自动清理；只读备份目录，不碰运行栈。演练通过后真恢复的步骤同上：停 `berry-hub` → `gunzip -c mysql-berry.sql.gz | docker exec -i ... mysql -uroot -proot berry`（或 `mysql berry < ...`）→ blob `tar -xzf blobs.tar.gz -C /var/lib/berry` → 启动 `berry-hub` → `/health` + `smoke.sh` 验收。2026-12-28 18:45 对生产 `berry-20261228-162726` 演练通过（见切流记录 §47）。

### 3.5 升级与回滚

- 升级：只用 `bash rust/deploy/scripts/deploy-hub.sh`（从 `main` 的 tip 构建 → 迁移预检 → 备份 → 换装 → 健康门禁 → 台账；细则见 [`../deploy/README.md`](../deploy/README.md)）。不要手工 `install`/`mv` 中枢二进制。MySQL 迁移由新 hub 启动时自动执行，必须「只增不改、让上一个构建还能跑」（只加表、加可空列）。
- 回滚：**常规是只换二进制、不碰数据库。** `deploy-hub.sh` 门禁不过会自动退回上一个构建；手工回滚走一个入口：`bash rust/deploy/scripts/deploy-hub.sh --rollback [--to prev|last-good|prev-<label>]`（`--list` 看可回滚的构建、`--dry-run` 只校验；`--to prev` 是最近一次换装留下的回滚件）。它若找到目标构建的迁移快照（`/opt/berry-rust/migrations/<sha12>/`）会逐条对生产库 `_sqlx_migrations`，对不上就拒绝（退出码 3），换完过健康门禁与冒烟，不过就把回滚前的构建放回去。对 98437059 之后的构建，中枢启动时容忍库里多出的迁移，所以带「只增」迁移的版本回滚不需要动 `_sqlx_migrations`——**也不要删它的行**：库里的结构已经变了，让旧构建对着新结构起来只会静默写错。
  - 新版本带了不兼容的迁移（删列、改名、改类型、改约束）时，旧构建会起不来（日志 `migration … previously applied but is missing / has been modified`，主机的自愈会把 last-good 换回去）。此时先往前修：出一个不带该迁移的新构建。
  - **按备份恢复 MySQL 与 blobs 是最后手段**：会丢掉备份之后的所有数据。只有确认可以接受时才做，做之前先把当前库 `mysqldump` 一份留档。每次升级前必须先有当天的备份（`deploy-hub.sh` 换装前会做）。

---

## 4. M4 切流演练清单（从旧 TS / 旧部署切到 Berry Rust）

> 2026-12-28 注：本清单已于 12-27 02:32 执行（共存切流；当时 W2/W3 未完成）。第 5 条的「切换前停旧 hub 做最终 delta 导入」没有照做，实际是在线一致快照加分次增量导入；第 7 条「回滚到旧中枢」自此不再是可用手段（见 §2.4）——现在说的回滚是 Rust 栈内部换回上一个构建（§3.5）。

1. **先演练（隔离环境）**：`bash rust/deploy/scripts/rehearse-legacy-import.sh --evidence-dir /tmp/berry-m4-evidence` 全绿（自动起 `berry-mysql-rehearsal:33309` 与临时 hub、自动清理；不碰运行栈）。拿到真实旧库副本后再 `--fixture /path/berry.db.copy --search-term <词>` 演练一遍；有失败先查 `--evidence-dir` 与上面 §2.4。
2. 旧服务保持在线；先起新 hub + 一个 runner（不同端口/临时域名）；**前端仍为旧 Web（W4 后同一份 `web/` 构建产物经 Rust Core 接新 hub）**；不要以 web-next 原型作为切流/交付前端。
3. **正式导入**（旧库定位见 §2.2）：`migrate.sh --legacy <旧库副本> --dry-run` 核对计数 → `--apply` → 逐项过 §2.3「迁移校验清单」（dry-run vs apply 报告、hub 会话列表/打开会话/snapshot/messages/events 时间线、搜索、**二次 `--apply` 幂等** = `sessions_created=0` 且 `events_created=0`/`events_deduplicated` 全量；`backups/legacy-<ts>-berry.db` sha 与原件一致且旧库只读备份保留）。
4. 新栈备份与冒烟：`backup.sh` 备份新 MySQL + blobs；`smoke.sh --prompt`（默认跳过 web；本地协议验证可加 `--prototype-web`）；W4 后浏览器手工验收（旧 Web 壳）：登录/多用户隔离/会话/prompt/权限/提问/终止/终端/搜索/队列/fork/rewind/Goal/Plan/文件上传，并打开导入的历史会话核对消息/工具卡/时间线。
5. **切换（W4）**：runner 的 `BERRY_HUB_URL` 指向新 hub 域名（wss）；切换前停旧 hub 做最终 delta 导入；nginx 改为同源反代 `/api/v1`、`/ws/v1`、`/health` 到新 hub（`deploy/nginx/berry.conf` 目标模板）并托管同一份旧 `web/` 构建产物；旧 TS hub 停写或只读留档。**在 W2/W3 完成前，`berry.ucyy.cn` 保持旧 hub + 旧 Web 不动。**
6. 观察：`/health`、`journalctl -u berry-hub -u berry-runner`、`/api/v1/maintenance/status`（Admin）。
7. **回滚**（切换后异常）：先停新栈（`systemctl stop berry-runner berry-hub`；若曾启用原型 `berry-web` 也一并停；或 `quickstart.sh stop`）→ 旧 TS 服务原样拉回（旧 SQLite 未被修改，直接启动；若旧库需恢复则用 `backups/legacy-<ts>-berry.db` 并处理 `-wal`/`-shm`）→ runner 的 `BERRY_HUB_URL`、nginx/旧 Web、客户端指回旧入口 → 观察旧服务 `/health` 与日志。**新 MySQL 与新库保留不删**（供排查/再次切流，导入幂等可重跑）；确认放弃新栈后再归档清理，旧 SQLite 备份长期保留。

未搬迁/未 parity 的旧功能（切换前确认不影响使用）：推送发送（FCM/APNs/WebPush）、Telegram 入站命令/bots/relay/voice/codexDesktop/git·GitHub 代理、
部分 runner H 项（真实 agent 联调、usageQuery 外发模板）、终端回放、原生 Android/iOS 运行时联调。详见
`文档/技术调研/Berry-Rust改造Parity清单-2026-12-26.md` 的状态更新节。

---

## 5. 安全与运维检查表

- [ ] 两个 token 换强随机（32+ 字节 hex）；`hub.env`/`runner.env`/`quick.env` 权限 600；不入库不提交。
- [ ] 生产设置 `BERRY_ALLOWED_ORIGINS=https://你的域名`；hub 只绑 `127.0.0.1:8787`；公网只开 443（web-next 原型仅本地调试、不部署、不暴露公网）。
- [ ] 按需设置 `BERRY_DIRECTORY_ROOTS`（默认关闭目录浏览）；`BERRY_TERMINAL_SHELL` 固定 shell。
- [ ] runner 设 `BERRY_RUNNER_TERMINAL_ALLOWED_ROOTS` 限制终端/agent cwd 根目录（可选但推荐）。
- [ ] 定期备份（MySQL + blobs），并演练一次恢复：`bash rust/deploy/scripts/restore-drill.sh --backup <最新备份目录> --hub-bin <berry-hub>`。
- [ ] `BERRY_RETENTION_DAYS=90`（或按需）启用老数据清理；`BERRY_QUEUE_MAX_PER_SESSION`/`FORK_MAX_EVENTS`/上传上限按团队规模调整。
- [ ] 通知（webhook/Telegram/ServerChan）按需开启（`permission.requested`/`question.requested`/失败的 turn）。

## 6. 常见问题

| 现象 | 处理 |
|---|---|
| `quickstart.sh up` 报 MySQL 未就绪 | 首次拉镜像/初始化慢：看 `docker logs berry-mysql-local`；重跑 `up` 会复用容器 |
| 默认没起 web-next / 3000 端口无服务 | **预期**：`WEB_ENABLED=0`（旧 Web 改造完成前不启动新前端原型）。仅本地协议调试时加 `--prototype-web`（非产品） |
| 原型 Web（`--prototype-web`）打开正常但点“连接”失败 | 检查 `quickstart.sh status` hub /health；确认 `web-next/serve.ts` 的 HUB_URL 是 `http://127.0.0.1:8787`；确认启动时带了 `--prototype-web` |
| 没有在线机器 | runner 未连上：`quickstart.sh logs runner`；首次启动真实 agent 看 spec/CLI 是否在 PATH |
| prompt 一直 409 runner_unavailable | 机器不在线或 session 的 namespace 与 runner namespace 不一致（默认都应为 `default`） |
| Claude 返回「selected model ... may not exist」 | 通常是在 Claude Code 会话里直接手工起 runner 导致继承 `ANTHROPIC_MODEL`；用 `quickstart.sh restart --agent claude`（会自动剥离）或换普通终端重启 |
| 权限请求不弹出 | runner 用了 `--permissions auto`（看 runner.env `BERRY_RUNNER_PERMISSIONS`，推荐 `defer`） |
| 导入很慢/文件多 | 先 `--dry-run` 看规模；`--apply` 幂等可重跑；大库用 `BERRY_IMPORT_VERBOSE=1` 看逐条报告 |
| 反向代理后 WebSocket 连不上 | nginx 需 `Upgrade`/`Connection` 透传与长 `proxy_read_timeout`（见 `deploy/nginx/berry.conf` W4 目标模板的 `/ws/v1/`）；旧 Web 同源反代后 WS 为 `wss://公网域名/ws/v1/client`（原型 `/config` 的 wsUrl 同理） |
| 端口冲突 | `quickstart.sh up --hub-port 8787 --web-port 3000 --mysql-port 33308 --prototype-web`（`--web-port` 仅原型用） |
