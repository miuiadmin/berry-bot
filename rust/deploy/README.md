# Berry Rust 部署 / 迁移套件

> **⚠ v0.4 纠偏（2026-12-26）**：**正式前端 = 旧 `web/` 壳改造接 Rust Core（进行中）**；本套件当前只提供 Rust 底层与迁移/部署。`web-next/` 仅本地协议原型（`quickstart.sh --prototype-web` 显式启用），**不是产品、不部署、不用于生产/迁移**。详见 `~/code/test/文档/技术调研/Berry-Rust全面复盘与旧Web改造计划-2026-12-26.md`。

完整说明见 [`../docs/quickstart.md`](../docs/quickstart.md)。

- `scripts/quickstart.sh` — 本地一键启动/停止/查看 hub + runner + 本地 MySQL 容器（`~/.berry-rust/`）；**web-next 原型默认不启动**（`NO_WEB=1` / quick.env `WEB_ENABLED=0`），仅本地协议调试时用 `--prototype-web` 显式启用
- `scripts/make-legacy-fixture.sh` — 生成旧 Berry/Hapi SQLite 样例库（3 会话 / 32 消息，覆盖 output·codex·event 三家族、工具调用、zstd BLOB；供演练/测试）
- `scripts/rehearse-legacy-import.sh` — M4 迁移演练：样例/真实旧库副本 → 独立 MySQL 容器 `berry-mysql-rehearsal`(33309) → `migrate.sh` dry-run/apply/二次 apply 幂等 → 临时 `berry-hub` 校验登录/会话/快照/消息/时间线/搜索 → 清理（支持 `--keep`/`--evidence-dir`/`--fixture`/`--mysql ... --yes`）
- `scripts/reconcile-legacy-import.ts` — **旧库导入逐列对账**（W5 第 8 项）：对旧库副本跑 `berry-importer legacy --dry-run`，把报告的 `legacy_states`（投递状态、归档与否+理由、有无读水位、有无机器、两种置顶）与脚本对同一 SQLite 的独立 SQL 分组逐项比对——必须差异 0；再给 `--mysql <临时库 URL>`（完整导入同一快照的库）时按旧行为对照表 C 的规则对照导入后状态（归档=旧库非中枢自身归档 17；全局置顶随 `metadata.globalPinned`；读水位一行只告知）
- `scripts/migrate.sh` — 旧 Berry SQLite + Claude/Codex/OpenCode/Pi/Cursor 本地会话 → MySQL（默认 dry-run，`--apply` 写入；显式 `--legacy <path>` 默认只选旧库来源）
- `scripts/smoke.sh` — 已运行栈的 API 冒烟检查；`quick.env` 的 `WEB_ENABLED=0`/未设时默认跳过 web 检查（显式 `--web <url>` 仍检查；显式传 `--web` 时 web-next 原型额外查 `/config`、`/pkg`，旧 Web 壳只查首页）
- `scripts/backup.sh` — MySQL dump + blobs + env + SHA256SUMS 备份（保留最近 N 份）
- `scripts/deploy-hub.sh` — **生产中枢的换装入口**：从 `main` 的 tip 开干净工作树交叉构建 → 上传 → 主机侧 `host/hub-swap.sh`（迁移预检、锁、备份、换、健康门禁、不过就回滚、台账）。换装前三道闸：构建之后、上传之后各核对一次分支 tip 动没动（动了就停，`--allow-stale` 才继续）；线上 `/health` 报的构建必须是待上提交的祖先（`lib/deploy-guard.sh`：线上跑着别的分支上的构建时拒绝上传）；主机侧拿到锁后再核对线上构建还是上传前读到的那个（`--expect-live`，变了就不换，退出码 3）。主机侧脚本取自 tip 的工作树，不是运行这个脚本的目录。`--check-only` 只做迁移预检；`--rollback [--to prev|last-good|prev-<label>]`（`--list` / `--dry-run` / `--no-smoke` / `--note <原因>`）退回一个已有构建（只换二进制，迁移快照对账）
- `scripts/host/hub-swap.sh` — 主机侧换装脚本（`deploy-hub.sh` 调用，也可对一个已上传的目录直接调；`--status` 看现状，`--dry-run` 只预检，`--expect-live <构建>` 拿到锁后核对线上构建、对不上不换）；换装时把该构建的迁移文件快照到 `/opt/berry-rust/migrations/<构建 sha12>/` 供回滚对账
- `scripts/host/hub-rollback.sh` — 主机侧回滚脚本（`deploy-hub.sh --rollback` 调用）：把中枢换回 `berry-hub.prev-*` / `berry-hub.last-good`（只换二进制、不碰 `_sqlx_migrations`）；若目标构建有迁移快照就逐条比生产库 `_sqlx_migrations`（缺/改 → 拒绝，退出码 3），库里更新迁移由 ignore_missing 容忍；换完过同一套健康门禁 + API 冒烟，不过就把回滚前的构建放回去（退出码 1）；回滚前的构建留作 `berry-hub.rollback-from-<时间>`；台账 `op=rollback`
- `scripts/selftest.sh` — 部署/迁移脚本的**沙盒自测**（临时目录 + 假 systemctl/curl/mysql/mysqldump，不碰生产、不需要 docker；`check.sh` 之后的 CI 步骤同跑）：backup 裁剪不删根 + SHA256SUMS 可验；hub-swap 迁移预检的四种拒绝（重号 / 改内容 / VersionMissing / 同内容换号）与放行，真换一遍（`--expect-live` 一致换好、上传期间线上构建变了拒绝 3 且台账 `refused`、同一个提交先被上了不拦、中枢不回答不拦）；lib/deploy-guard 的祖先核对（祖先放行、别的分支拒绝、对不上提交只提示）；web-swap 换装/入口变了拒绝/核对不过回滚；hub-rollback 迁移快照对账拒收与回滚成功写台账；restore-drill 参数护栏
- `rescue/` — **带外救援通道（`2.1-W3-05` / `HB-L1` 已接线 Rust 栈）**：机器侧 60s 轮询器 + HMAC-SHA256 签名 + 白名单（`restart-runner|kill-agents|runner-status`）、hub 侧投递脚本（写 `/opt/berry/rescue/rescue.cmd`）与 Rust hub nginx location 片段；`restart-runner` 优先 launchd `com.berry.runner` / systemd `berry-runner.service`，兜底 `berry-runner run --cwd`；不含真实密钥/URL，见 [`rescue/README.md`](rescue/README.md)
- `scripts/restore-drill.sh` — **恢复演练**（W5 第 7 项）：把一份备份（`backup.sh` / `nightly-backup.sh` 产出的 `berry-<时间>` 目录）按 quickstart §3.4 还原到一次性 MySQL 容器（默认 `berry-mysql-restore-drill` :33311）+ 临时 blob 目录：验 SHA256SUMS → 还原 dump 与 blobs → 核对迁移账本/表行数/blob 与 `files.sha256` 一一对应 → 可选 `--hub-bin` 起临时 hub 验 `/health` ok+dbOk → 清理（`--keep` 保留）。只读备份目录，不碰生产/本地运行栈
- `scripts/host/hub-smoke.py` — 换装门禁的第二半：中枢起来了还要能用——机器回连、WebSocket 握手、会话列表、建一个临时会话再删掉（不调用模型）；`hub-swap.sh` 换装后自动跑，`hub-swap.sh --smoke` 随时可单独跑
- `scripts/host/hub-prune.sh` — **回滚件的保留策略**：每类（`berry-hub.prev-*`、`berry-importer.prev-*`、`web.prev-*`、`/root/berry-stage` 下的暂存目录）只留复制时间最近的 N 份（默认 10，`BERRY_DEPLOY_KEEP_ROLLBACK`；0 = 不清理），其余删掉——删的都只是能由提交重新构建出来的东西。`hub-swap.sh` / `web-swap.sh` 换好之后自动跑；单独跑默认是**干跑**（只列不删），`--apply` 才删。永远不碰在跑的、`last-good`、`bad.*`、换装备份和每日备份、复制不到 60 分钟的（可能是正在进行的换装）、放着 env 备份 / `*.pre-*` / `*.bak*` / `*.sql*` 的暂存目录，以及 `/root/berry-stage` 下散放的文件。2026-12-28 一天留下 103 个 `.prev-*`（2.1 GB）、71 个 `web.prev-*`（1.1 GB）、64 个暂存目录（1.7 GB），此前没有任何东西清理。
- `scripts/prod-smoke.py` — **真 agent 生产冒烟**（换完中枢 / runner 后像用户那样走一遍）：在一台真机器（默认「主机 A」的 claude）上建临时会话 → 发一条中文 prompt 要求用 Read 工具读文件并用中文回答 → 等 `turn.ended` completed，确认出现 `tool.started` 与 `message.settled` → 归档并删除会话。需要 `BERRY_CLIENT_TOKEN`；默认对 `https://berry.ucyy.cn`、超时 180 秒
- `scripts/deploy-runner.sh` — **Runner 构建的发布入口**：从 `main` 的 tip 开干净工作树构建本机 runner（标签 = tip 短哈希）→ 经跳板上传 → 主机 `publish-runner-build.sh` 放到中枢 `runner_builds`；各机器在升级循环空闲时自动换上。`--build-only` 只构建
- `scripts/deploy-web.sh` — **旧 Web 壳的换装入口**：从 tip 的干净工作树构建（主工作树的 `web/`、`shared/` 有未提交改动就不部署）→ 主机侧 `host/web-swap.sh`（线上入口仍是构建时看到的那个才换；经 nginx 核对，不过就回滚）
- `scripts/host/hub-alert.sh` — 每分钟看 `/health` 通不通（连续 2 分钟不通才推、恢复再推）、根分区剩余、最近一份备份的新旧；通道在 `/etc/berry/alert.env`（Server酱 SendKey、webhook 或 Telegram，模板 `env/alert.env.example`；都没配只记日志，退出码 0 = 至少一条发出去了）。主机在大陆，**Telegram 直连不通**（要经 `BERRY_ALERT_TELEGRAM_API_BASE` 指到的入口），Server酱通。`hub-alert.sh --test` 发一条测试。**Server酱免费档每天 5 条、按 SendKey 计**，和中枢自己的 `BERRY_SERVERCHAN_SENDKEY`（`notify.rs`，推权限请求/提问/回合失败）共用——所以中枢那边启用时必须设 `BERRY_SERVERCHAN_DAILY_CAP`（生产上是 2，给告警留 3 条）。Server酱和 Telegram 拒收时也回 HTTP 200，两处都按返回 JSON 里的 `code`/`ok` 判成败，被拒收的不占额度；Server酱 说额度用完（`code 40001`）后中枢当天不再试。额度没有查询接口：主机这边今天发了几条记在 `/var/lib/berry-hub-alert/`、每发一条写一行日志，中枢那边看 `serverchan took the push`。中枢的 Telegram 通知在自己发不出去时交给一台在线 runner 代发（同 Web Push 经机器发 FCM 的路）；中枢自己起的告警（`alerts.rs`）走 Web Push 和 webhook/Telegram，不走 Server酱。接通道的做法见 `.agents/skills/berry-notify-channel/SKILL.md`
- `scripts/host/nightly-backup.sh` — 每日 03:30 备份 Rust 栈的 MySQL、blobs、hub.env 到 `/root/berry-backups-nightly`（留 7 份；换装时的备份只留 7 份，单独放才不会被挤掉）；`berry-rust-backup.timer`
- `scripts/host/install-self-heal.sh` — 在主机上装自愈护栏（`host/berry-hub-rescue.sh`、`host/berry-hub-watch.sh`、`systemd/self-heal/`）：中枢连续起不来就换回 last-good
- `scripts/build-release.sh` — release 构建本机或 Linux musl 交叉产物（→ `rust/dist/`）；其 `rust/dist/web/` 是 web-next 原型打包，**不用于生产**（只发布 Rust 侧可加 `--no-web`）
- `env/hub.env.example`、`env/runtime.env.example` — hub / Berry Bot Runtime **生产**环境变量模板（新名 `BERRY_RUNTIME_*`；旧 `BERRY_RUNNER_*` 迁移期别名）
- `systemd/berry-bot-hub.service`、`systemd/berry-bot-runtime.service` — 生产 systemd 单元（`berry-bot hub` / `berry-bot runtime run`）；`launchd/com.berry.bot.runtime.plist` — macOS LaunchAgent 模板（`com.berry.bot.runtime`，由 `berry-shim` 守护 `~/.berry/runtime`）

**macOS 稳定签名（`2.2-W0-12`）**：默认使用 `~/.berry/signing/berry-signing.keychain-db` 里的固定证书身份 `berry-bot-signer`（`sign-macos.sh` 默认 identity/ keychain；密码文件 `~/.berry/signing/keychain-pass.txt` 600，或 `BERRY_MACOS_SIGN_KEYCHAIN_PASSWORD`）。CI `.github/workflows/rust-release.yml` 从仓库 secrets `BERRY_MACOS_SIGN_CERT_P12_BASE64` / `BERRY_MACOS_SIGN_CERT_PASSWORD` / `BERRY_MACOS_SIGN_IDENTITY` 导入临时 keychain 并签 `berry-bot`/`berry-shim`；requirement 必须是 `identifier "berry-bot" and certificate leaf = H"…"`，拒 ad-hoc `cdhash`。
- `systemd/berry-bot-runtime-ab.service`、`scripts/install-runtime-ab.sh` — Berry Bot Runtime A/B 槽位守护：`berry-shim` 常驻、`slot-a`（单二进制 `berry-bot` + `berry` 兼容 symlink）初始化与把 systemd 监督切到 `berry-shim`（`--switch-unit`）；macOS launchd 同理把 `ProgramArguments` 指向 `berry-shim run`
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

## 生产换装（多个会话并行开发）

2026-12-28 一天里生产中枢因换装停机三次（最长 53 分钟）：会话各自从自己的工作树出构建、手工 `install` + `restart`、换完不看日志。自那之后换中枢只走一条命令：

```bash
bash rust/deploy/scripts/deploy-hub.sh                 # 从 main 的 tip 构建并换上；退出码就是结果
bash rust/deploy/scripts/deploy-hub.sh --check-only    # 不构建：只看 tip 的迁移目录能不能上生产
bash rust/deploy/scripts/deploy-hub.sh --build-only    # 只构建
```

它在换之前停下的事（退出码 3，什么都没动）：构建里有生产库没有的旧迁移（VersionMissing）、已提交的迁移内容变了（VersionMismatch）、编号重复、已打过的内容换个编号再放一遍、构建期间分支 tip 动了。换之后门禁不过（本机 `/health`、公网 `/health`、未登录 401、库里的迁移号、启动后没有再重启，以及一轮不调用模型的 API 冒烟：机器回连、WebSocket 握手、会话列表、建一个临时会话再删掉）就自动退回上一个构建，退出码 1。

主机上另有两道不依赖任何会话守规矩的东西（`scripts/host/install-self-heal.sh` 装，幂等）：

- `berry-rust-hub-watch.timer` 每分钟把「连续服务满两分钟且 `/health` 正常」的构建存成 `/opt/berry-rust/bin/berry-hub.last-good`，并在 `/dev/null` 被普通文件顶掉时把它重建成字符设备（`install`/`cp`/`mv` 的目标写成 `/dev/null` 就会这样；之后所有带 `PrivateDevices` 的服务都起不来，`status=226/NAMESPACE`）；
- `berry-rust-hub.service` 带 `StartLimitBurst=5`/`StartLimitIntervalSec=90` 和 `OnFailure=berry-rust-hub-rescue.service`：中枢约 15 秒内连失败 5 次，rescue 把 last-good 换回去、失败构建留作 `berry-hub.bad-<时间>`（`journalctl -t berry-hub-rescue`）；
- `berry-rust-alert.timer` 每分钟跑 `hub-alert.sh`（见上）——三道里唯一会主动找到人的：前两道只保证中枢活着，盘要满、备份停了，只有它会说。

**密钥不进仓库。** 仓库是公开的，密钥进了提交只能去服务商那边作废重发。密钥只放主机上的 `/etc/berry/alert.env`、`/etc/berry/hub.env`（mode 600），仓库里只有 `*.example` 模板（`.gitignore` 挡 `hub.env`/`alert.env`）。机械防线是 `rust/scripts/check-secrets.sh`：`check.sh` 第一步查全部已跟踪文件，`.githooks/pre-commit` 在提交前查暂存区——只报位置不打印内容，自带自检。钩子每个 clone 开一次：`git config core.hooksPath .githooks`。

**runner 有金丝雀**（hub 自 `canary` 这次提交起）：中枢的自动升级循环不再把最新构建同时发给每台机器——先只发给一台（`BERRY_RUNNER_CANARY_MACHINES` 指定的；不填就是连接最久的那台），等它在目标构建上跑满 `BERRY_RUNNER_UPGRADE_SOAK_MS`（默认 30 分钟）再发给其余机器。会把 runner 弄坏的构建到不了第二台机器。管理员在页面上点「升级这台」不受此限。发布用 `deploy-runner.sh`。

**Agent Runtime A/B 切换（P12 / `2.2-W2-02` + `2.2-W2-08` 首切片）**：机器侧把监督进程换成不可变 `berry-shim` 后，`runner.upgrade` 把新构建写入非活跃槽（`<runtime_root>/slots/slot-b`）并拉起候选；候选通过 Hub 首轮 `hub.gateway.configure` ACK 与 `hub.cutover` 后接管新会话/新 prompt/模型中继，旧代收到 `hub.drain` 跑完在途长回合再退出；候选确认窗内失败由 shim 回滚 `lastGoodSlot`，Hub 在旧代仍存活时通过 `hub.resume` 回切。落地顺序：先用 `install-runtime-ab.sh` 建 `slot-a`（服务可继续由旧单元运行），再在维护窗口 `--switch-unit` 切到 `berry-bot-runtime-ab.service`（或 macOS 改 launchd 指向 `berry-shim run`）；随后 Hub 下发的新 runner 构建会自动走 A/B 候选切流。

**Windows（`2.2-W2-06`）**：复用同一套磁盘 A/B 槽位（`%LOCALAPPDATA%\Berry\runtime\slots\slot-{a,b}\berry-bot.exe` + `berry.exe` 硬链接别名 + `current` 指针文件 + `slot-state.json`），运行中 `.exe` 永不被覆盖；`current` 指针文件替代符号链接，`berry-shim` 控制通道改为命名管道 `\\.\pipe\berry-shim-<fnv64(root)>`（`BERRY_RUNTIME_SHIM_SOCK` 携带端点），工具传输 `BERRY_TOOL_SOCK` 为命名管道 `\\.\pipe\berry-tool-gen-<N>-<tag>`（与 Unix socket 同 JSON-line 协议）；适配器子进程挂 Job Object（`KILL_ON_JOB_CLOSE`）整树强杀，孤儿回收用 `GetProcessTimes` 创建时间标记；`host_health` 走 `GetSystemTimes`/`GlobalMemoryStatusEx`/`GetDiskFreeSpaceExW`/`GetTickCount64`；`permission_denied` 携带 `path`/`osCode`/`guidance`/`requiresElevation`（Windows `windows_uac`）。配置/状态目录在 Windows 取 `%LOCALAPPDATA%\Berry`（回退 `%APPDATA%\Berry`、`%USERPROFILE%\.berry`）；单槽原地升级（非 A/B）遇运行中 `.exe` 锁时走 `rename-aside`（`*.old-<stamp>`）→ `pending-replace\` 延迟替换（下次启动 drain；Windows 上再回退 `MoveFileExW` 重启后替换）；Authenticode 以 `BERRY_WINDOWS_AUTHENTICODE=off|warn|require`（默认 `warn`）校验 PE 签名，Ed25519 清单校验始终生效。安装/服务/自启与签名脚本见 `deploy/windows/README.md`、`install-runtime-ab.ps1`、`run-runtime.ps1`、`sign-windows.ps1`；服务注册用 `sc.exe create BerryBotRuntime`，自启可用启动文件夹/Task Scheduler。

迁移的规矩（`AGENTS.md`「部署与迁移纪律」）：提交过的迁移不改内容、不换编号、不删除；新变更是新文件、更大的编号；只加表、加可空列，让上一个构建还能跑——中枢启动时容忍库里多出的迁移，回滚才退得回去。

**回滚是一个入口，不是手工 `mv`**：

```bash
bash rust/deploy/scripts/deploy-hub.sh --rollback --list                 # 可回滚的构建（在跑/last-good/prev-*）
bash rust/deploy/scripts/deploy-hub.sh --rollback --to prev --dry-run    # 只校验：目标存在 + 迁移快照对账，不换
bash rust/deploy/scripts/deploy-hub.sh --rollback --to prev --note "…"   # 换回上一个构建（只换二进制，不碰库）
bash rust/deploy/scripts/deploy-hub.sh --rollback --to last-good          # 换回护栏记下的跑稳构建
```

回滚成功与否都写台账（`op=rollback … result=rollback|rollback-reverted|rollback-unhealthy`）；换不回去的情况（回滚后的构建也起不来）退出码 1/2，日志末几行已抹令牌。

**迁移账本 `_sqlx_migrations` 与目录对不上时的手工对账（runbook，O7：数据修复走脚本/文档）**

12-28 13:10–14:33 两个会话各建了一个 `0020_*.sql`（`0020_bots.sql` 与 `0020_session_last_user_message.sql`），sqlx 报 `migration 20 was previously applied but has been modified`，生产中枢 crash-loop 53 分钟；14:33 是手工改 `_sqlx_migrations` 对上的。

- **先查、别先改**：`deploy-hub.sh --check-only`（或主机 `hub-swap.sh --dir <迁移目录> --dry-run`）会逐条告诉你哪一条缺（VersionMissing）、哪一条内容变了（VersionMismatch）、哪两条同号；正常路径是**修迁移目录/发新构建**，不是动库。
- **只有库本身已经对不上、又必须立刻恢复**才做手工对账，且一个人做：
  1. 先留档：对库 `mysqldump`（`backup.sh` 一份），并把 `SELECT version, description, success, LOWER(HEX(checksum)) FROM _sqlx_migrations ORDER BY version;` 的输出存成文件。
  2. 事实是**文件字节的 SHA-384**（sqlx 按 `sha384sum <file>.sql` / `shasum -a 384` 小写 hex 记；列是二进制，比较用 `LOWER(HEX(checksum))`）。
  3. 以「与实际要跑的构建一致的迁移目录」为准改账本：缺的行按 sqlx 的列补（先 `SHOW CREATE TABLE _sqlx_migrations` 看列类型——12-28 是 `version/description/installed_on/success/checksum/execution_time`，checksum 用 `UNHEX('<sha384>')` 写）；内容不符的行只在该迁移**确实是同一个文件**（同名、同号、只是被重新生成过校验和不同）时改 checksum；**永不删除别的版本行、永不改号**。
  4. 改完立刻 `deploy-hub.sh --check-only` 复核；不过就从第 1 步的备份恢复账本，再回去修构建。最后按正常入口 `deploy-hub.sh` 换装并看 `/health` 的 `build` 与台账。

**部署窗口与部署后核对（W5 第 11 项）**：

- 默认窗口：每天 **10:00–12:00、15:00–18:00（北京时间）**；窗口外只回滚（`--rollback`）与止血，不前进新构建（紧急缺陷由 owner 当场放行）。
- 每次部署后按 owner 的环境核对五项，结果写进切流记录：①持久 profile（带旧 Service Worker 的壳）打开旧会话；②发一条带工具调用的中文并等回答；③未读清掉；④列表 5 秒内变化；⑤上翻一页不甩飞。必要时另跑 `python3 rust/deploy/scripts/prod-smoke.py`（真 agent 中文+工具）。

```bash
# 主机上
bash <上传目录>/host/hub-swap.sh --status                                   # 现状：在跑的构建、last-good、库里最大的迁移、台账
tail -5 /opt/berry-rust/deploys.log                                          # 每次换装一行
```

生产切流（W4）以 v0.4 复盘计划为准：旧 Web 壳改造完成后用同一份 `web/` 构建产物替换静态，nginx 同源反代到 Rust hub；在 W2/W3 完成前 `berry.ucyy.cn` 保持旧 hub + 旧 Web 不动。详见 [`../docs/quickstart.md`](../docs/quickstart.md) §3–§4。
