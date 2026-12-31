# 2.1-W0-06 打捞台账（Parity Freeze & Legacy Salvage Ledger）

> - **日期**：2026-12-31 · **快照**：`1075af33`（Rust 现状核对），已 rebase 到 `9ce11e2b`（仅 web 提交，Rust 状态不变）；并行线继续推进时以本文件 git 提交为基线
> - **任务**：[`berry-2.1-parity-addendum.md`](berry-2.1-parity-addendum.md) §1.1 `2.1-W0-06`
> - **范围**：W0-06 的「文档 + fixture + 模板」部分（代码侧收口仍属 `W1-05`/`W1-06`/`W3-01`/`W3-05`）
> - **重要顺序偏差**：`2.1-W0-04`（commit `3d63cce9`，退役旧 TS 栈）**先于** W0-06 执行（addendum 原定 W0-06 必须先于 W0-04）。删除已发生（`cli/` `hub/` `relay/` `web-next/` `deploy/` 与 8 条纯旧 TS workflow 已物理移除，2008 files / -620K LOC）。本台账的打捞因此改从 **归档 tag `archive/legacy-ts-2026-12`**（= 删除前最后提交 `a15f4b42`，即 `3d63cce9^`）以及仍在树的 `shared/` 与 `web/src/core-bridge/` 完成——**不恢复旧代码，只落契约**。

---

## 1. 打捞物清单（每项一个去向）

| # | 打捞项 | 源（删除前路径 / 归档 tag） | 落点（本仓） | 状态 | 接手任务 / 说明 |
|---|---|---|---|---|---|
| 1 | 93 项 Parity 去向表 | `~/code/test/文档/技术调研/Berry-Rust重构未移植功能清单-2026-12-30.md`（快照 `51651596`） | [`berry-2.1-parity-addendum.md`](berry-2.1-parity-addendum.md)（`812716c1` 入库） | **已入库** | 唯一 Parity 记录；93 项逐项有去向（脚本核对 93/93） |
| 2 | 旧 Web 功能面（旧 `/api/*` 路由 + 旧 SSE 事件面） | `web/src/core-bridge/routes-*.ts`（13 模块）、`shared/src/schemas.ts#SyncEventSchema`、`shared/src/sse.ts`、`web/src/hooks/{useSSE,sseHelpers}.ts` | [`../parity/web-parity-baseline.md`](../parity/web-parity-baseline.md)、[`legacy-web-routes.json`](../parity/legacy-web-routes.json)、[`legacy-web-events.json`](../parity/legacy-web-events.json)、生成器 [`../../scripts/gen-web-parity-baseline.py`](../../scripts/gen-web-parity-baseline.py) | **已生成基线**（148 routes = 131 bridge + 17 degrade；21 SyncEvents + 3 stream events + useSSE 分支列表） | `2.1-W2-04` 的 **Web Parity 100% 门禁**（addendum §6）。⚠ `core-bridge` 正被 W2-04 逐域迁走：删除前可随时 `python3 rust/scripts/gen-web-parity-baseline.py` 重生成（`--check` 查漂移）；删除后 JSON/MD 冻结只读，历史留 git |
| 3 | `deploy/rescue/` 带外救援模板（5 文件） | `archive/legacy-ts-2026-12:deploy/rescue/{README.md,rescue.sh,enqueue-rescue-cmd.sh,com.berry.rescue.plist,nginx-rescue.conf.snippet}` | [`../../deploy/rescue/`](../../deploy/rescue/)（同样 5 文件，`README.md`/脚本头加打捞注记；旧主机 IP 替换为 `<legacy-hub>`，路径改 `rust/deploy/rescue/`） | **已打捞（模板，未接线；0 真实密钥/URL）** | `2.1-W3-05`（`HB-L1`）：接入 Rust 部署时把 hub 侧从旧 1Panel openresty 迁到 Rust hub nginx、机器侧从旧 `berry-bot runner start` 迁到 Rust `berry-runner` 进程管理；保留 HMAC 规范串 `cmd\|nonce\|ts`、600s 窗、nonce 去重、白名单 `restart-runner\|kill-agents\|runner-status` |
| 4 | OTA Ed25519 公钥 + 签名清单契约 | `archive/legacy-ts-2026-12:cli/src/runner/ota-public.pem`、`cli/src/runner/signedOta.ts`、`shared/src/otaManifest.ts`（仍在树） | [`../../crates/berry-runner/ota-public.pem`](../../crates/berry-runner/ota-public.pem)（sha256 `13f77491d785e57711649e6b3298481e6a47b6fead0c7d8a53a585c3d2cfa041`，与 `shared/src/otaManifest.ts` `OTA_KEY` 同一把）+ [`../parity/fixtures/legacy-ota-signing.json`](../parity/fixtures/legacy-ota-signing.json) | **已打捞（fixture + 公钥文件）**；Rust 验签未实现 | `2.1-W3-01`（`RC-P4`）：内嵌公钥做 manifest 验签（Ed25519、`{payload,signature}`、5 targets、16384B 上限）；rollback CLI 已由 `436a5b5f` 落地；多源 Range 续传 / Darwin codesign 保真仍未做 |
| 5 | `shared/src/flavors.ts` flavor 能力表 | `shared/src/flavors.ts`（仍在树）+ 生成器 | [`../parity/fixtures/legacy-flavors.json`](../parity/fixtures/legacy-flavors.json)（`bun rust/scripts/gen-legacy-flavors-fixture.ts`）+ [`../../scripts/gen-legacy-flavors-fixture.ts`](../../scripts/gen-legacy-flavors-fixture.ts) | **已生成 fixture**（14 flavor / 13 creatable / 6 steering-supported） | `2.1-W1-06`（`PR-P2` agent-profile 初始静态表）+ `2.1-W1-05`（`RC-P1` steering / `WB-P2` 选择器）。Rust 现有 `flavors.rs` 只有启动配方（10 ACP flavor，`berry` 已按 `RC-M1` 回归）——无能力轴 |
| 6 | `queuedWait` 等待原因契约 | `shared/src/queuedWait.ts`（仍在树） | [`../parity/fixtures/legacy-queued-wait.json`](../parity/fixtures/legacy-queued-wait.json) | **已落 fixture** | `2.1-W1-06`（`PR-P1`）：Rust 首版 `queue_wait.rs` 只发 `{waiting, reason∈{turn_active,runner_offline,queue}}`；缺 6 个旧 reason 名与 `since/turnStartedAt/lastProgressAt/attempts` 字段（见 fixture `rustCurrentGap`） |
| 7 | worktree 创建 / `BERRY_WORKTREE_*` 环境契约 | `archive/legacy-ts-2026-12:cli/src/runner/worktree.ts`、`cli/src/utils/worktreeEnv.ts` | [`../parity/fixtures/legacy-worktree.json`](../parity/fixtures/legacy-worktree.json) | **已落 fixture**；Rust 未实现 | `2.1-W1-05`（`RC-M7`）：workspace 选项当前静默失效；fixture 记全 5 个 env 变量、`<repo>-worktrees` 根、`berry-bot-<name>` 分支、重试/清理规则 |
| 8 | Cursor chat store 探测契约 | `archive/legacy-ts-2026-12:cli/src/cursor/cursorChatStoreStatus.ts` | [`../parity/fixtures/legacy-cursor-chat-store.json`](../parity/fixtures/legacy-cursor-chat-store.json) | **已落 fixture**；Rust 未实现 | `2.1-W1-05`（`RC-M9`）：acp → md5(workspace) legacy → 全局唯一 legacy → acp meta `empty` → false；桥接目前恒 `{onDisk:false}` 导致非活跃 Cursor 会话不可重开 |
| 9 | AgentDirectory / ModelCatalog 形状契约 | `shared/src/agentDirectory.ts`、`shared/src/modelCatalog.ts`（仍在树）+ 生成器 | [`../parity/fixtures/legacy-shared-shapes.json`](../parity/fixtures/legacy-shared-shapes.json)（`bun rust/scripts/gen-legacy-shared-shapes.ts`）+ [`../../scripts/gen-legacy-shared-shapes.ts`](../../scripts/gen-legacy-shared-shapes.ts) | **已生成 fixture** | `2.1-W1-06`（`PR-P2`）与 `2.1-W1-05`/`W2-04`（`WB-P2` 全 flavor 目录、`HB-P5` 标题通道）。schema 字段、`directoryFields`、id 形、协议枚举已固化 |
| 10 | 会话/worker 环境变量名（`BERRY_SESSION_ID` / `BERRY_BOT_ID` / `BERRY_BOT_NAME`） | `archive/legacy-ts-2026-12:cli/src/agent/berrySessionEnv.ts`（另见 `cli/src/bot/...`） | 已在 Rust：`berry-runner/src/bot_launch.rs`、`session_tools.rs`、`adapters/claude/mod.rs`（bot 会话注入路径）；契约以 `RC-P6` + addendum §2 `W2-01` 吸收条款为准 | **已弃用旧机制 / Rust 部分有** | `2.1-W2-01`（`RC-P6`）：普通会话尚不注入——`ToolTransport` 落地时按安全子集注入，不暴露 `BERRY_*TOKEN*` |
| 11 | `shared/` 移动端静态资产 | `shared/`（仍在树，未删除） | 计划：Wave 2 抽 `contracts/`；Wave 3 移动端换核后退役 | **未动（按计划）** | 非 W0-06 范围：`W0-04` 刻意保留 `shared/`（Android 6,396 JVM 测试 + iOS 黄金套件依赖 fixtures/tokens/icons/*.json），由 `2.1-W2-04` 抽 `contracts/` 保护、`2.1-W3-04` 退役 |

**未打捞（有意）**：旧 `cli/` `hub/` `relay/` `web-next/` 全部实现代码与其余共享源码——归档 tag `archive/legacy-ts-2026-12` 与 `3d63cce9^` 永久保留，按 addendum §3 的 superseded / 不做清单不再进 Rust。

---

## 2. `2.1-W0-04` 删除清单逐项处置（已打捞 / 已明确弃用）

| 删除对象（`3d63cce9`） | 处置 | 去向 |
|---|---|---|
| `deploy/rescue/` | **已打捞** | `rust/deploy/rescue/` + 本台账 #3 |
| `cli/src/runner/ota-public.pem` | **已打捞** | `rust/crates/berry-runner/ota-public.pem` + fixture #4 |
| `cli/src/runner/{worktree.ts,utils/worktreeEnv.ts}` | **已打捞为契约 fixture** | `rust/docs/parity/fixtures/legacy-worktree.json` + `W1-05` |
| `cli/src/cursor/cursorChatStoreStatus.ts` | **已打捞为契约 fixture** | `legacy-cursor-chat-store.json` + `W1-05` |
| `cli/src/runner/signedOta.ts` + `shared/src/otaManifest.ts` | **契约已入 fixture**（`shared/` 仍在树） | `legacy-ota-signing.json` + `W3-01` |
| `deploy/rescue` 之外的 `deploy/` | **已弃用**（superseded） | `rust/deploy/**`（部署/回滚/自愈/备份）取代；见 addendum §3.1 `HB-S1` |
| `hub/`（旧 TS 中枢） | **已弃用** | Rust `berry-hub`；未迁项在 addendum §3（superseded / 不做 / 延后 / 暂停）逐条登记 |
| `relay/` + `hub/src/{fcm,push-ios,push-native}` | **暂停** | addendum `PS-X1`/`PS-P1`/`PS-P2` → `2.1-W3-05` 移动端解锁前置 |
| `cli/`（旧 TS runner） | **已弃用** | Rust `berry-runner`；能力缺口进 `W1-05`，旧本地 TUI/诊断等为 legacy-only（addendum `RC-L2/L3/L4`） |
| `web-next/` | **已弃用**（冻结原型） | addendum `WB-X1`；随 `W2-04`/`W3-04` 清理 |
| 8 条纯旧 TS workflow（`build.yml`、`test.yml`、`release.yml`、`publish-run-release.yml`、`retry-cancelled-darwin.yml`、`push-relay-image.yml`、`ota-seed.yml`、`ota-distribute.yml`） | **已弃用** | Rust 2.1 CI（`rust-check.yml`、`rust-release.yml` 等）；保留 `architecture`/`berry-bot-android`/`ios`/`webapp`/`fixtures`/PR 辅助流 |
| `shared/` | **保留**（未删） | `2.1-W2-04` 抽 `contracts/`、`2.1-W3-04` 退役 |

---

## 3. 退出门禁对照（W0-06）

| 门禁 | 状态 |
|---|---|
| 本文件链接有效（相对链接全部可解析；`check-architecture.sh` 的 A4 覆盖本目录与 2.1 计划文档） | 见提交核验（A4 通过） |
| 93 项去向表 0 未分配 | ✅（脚本核对 93/93；`berry-2.1-parity-addendum.md` §4） |
| W0-04 删除清单每项有「已打捞 / 已明确弃用」记录 | ✅（本文件 §2） |
| fixture/脚本可再生成（`--check` 可验漂移） | ✅ `gen-web-parity-baseline.py --check`；flavors/shapes 两个 bun 脚本跑一次即可 |
| 公钥/模板不含密钥 | ✅ `ota-public.pem` 只含公钥；`rust/deploy/rescue/` 只有 `<RANDOM_PATH>`/`<HOME>` 占位符 |

**架构落法**：各打捞契约在 2.1 里归哪层/哪个 crate/守哪些 G1–G12/禁止什么，见 [`../parity/implementation-map.md`](../parity/implementation-map.md)（含截至快照的并行实现核对）。

**遗留（保留给对应任务，不在 W0-06）**：`W1-05`（worktree、cursor store、flavors/steer/原生删）、`W1-06`（agent-profile、prompt.wait_changed 完整载荷、capabilities）、`W3-01`（OTA Ed25519 验签/续传/codesign）、`W3-05`（rescue 接线、hub failover、移动推送）、`W2-04`（用本基线做 Web Parity 100% 门禁并删 `core-bridge`）。