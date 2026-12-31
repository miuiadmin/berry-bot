# Rust 文档 · Parity 冻结基线（Berry 2.1 `2.1-W0-06`）

> 最后核对：2026-12-31 · 快照 `origin/rust-rewrite`（以本目录 git 历史为准）。
> 本目录是 **2.1 Parity 基线**：旧 TypeScript 栈已按 `2.1-W0-04` 物理退役（`cli/` `hub/` `relay/` `deploy/`，归档 tag `archive/legacy-ts-2026-12` → 最后完整提交 `a15f4b42`），`2.1-W0-06` 从归档 tag 与仍在仓库的 `shared/` / `web/src/core-bridge/` 把仍要用的旧契约打捞成**只读 fixture / 基线**。目录里的一切**不是现行实现规范**（规范看 `../architecture.md` / `../protocol-v1.md`），而是 Wave 2–3 迁移与门禁的对照真源。

## 目录内容

| 文件 | 是什么 | 谁用 | 来源 |
|---|---|---|---|
| [`web-parity-baseline.md`](web-parity-baseline.md) | 旧 Web 功能面清单：148 条旧 `RouteDef`（按模块 / 方法 / pattern / name / degrade-bridge）+ 旧 SSE `SyncEvent` 面 | `2.1-W2-04` 的 **Web Parity 100% 门禁** | 生成自 `web/src/core-bridge/routes-*.ts`、`shared/src/schemas.ts`、`shared/src/sse.ts`、`web/src/hooks/useSSE.ts` |
| [`legacy-web-routes.json`](legacy-web-routes.json) | 上表机器可读版（148 条，含 `kind: bridge|degrade`、`dynamic`） | W2-04 门禁 / 自动化对照 | 同上 |
| [`legacy-web-events.json`](legacy-web-events.json) | 旧 SSE 事件契约（`SyncEventSchema` 21 种 + 流事件 3 种 + `useSSE` 分支）+ `MESSAGE_STREAM_EVENT_TYPES` | W2-04 / `WB-P9` | `shared/src/schemas.ts`、`shared/src/sse.ts`、`web/src/hooks/useSSE.ts`、`web/src/hooks/sseHelpers.ts` |
| [`implementation-map.md`](implementation-map.md) | **Parity 打捞件在 2.1 架构里的落法**：逐项归到 crate/协议/任务/波次、守哪条 G1–G12、禁止的捷径，以及截至快照的并行实现核对 | 动手实现 W1-05/W1-06/W2-04/W3-01/W3-05 前先对这张表 |
| [`legacy-shared-contracts.md`](legacy-shared-contracts.md) | 打捞契约一览（flavor 能力表 / queued-wait / worktree / cursor chat store / OTA 签名 / agent-directory + model-catalog 形状）与 Rust 当前差距 | `W1-05` `W1-06` `W3-01` `W3-05` | 见各 fixture 头部 |
| [`fixtures/legacy-flavors.json`](fixtures/legacy-flavors.json) | 14 个旧 flavor 的 `label/creatable/steering/capabilities/permissionModes/effort/...` 能力表 | `PR-P2`（agent-profile 静态表）、`WB-P2`、`W1-05` | `shared/src/flavors.ts`（`rust/scripts/gen-legacy-flavors-fixture.ts`） |
| [`fixtures/legacy-queued-wait.json`](fixtures/legacy-queued-wait.json) | `prompt.wait_changed` 旧契约：6 种 wait reason + `since/turnStartedAt/lastProgressAt/attempts` | `PR-P1` 收口（`2.1-W1-06`） | `shared/src/queuedWait.ts` |
| [`fixtures/legacy-worktree.json`](fixtures/legacy-worktree.json) | `BERRY_WORKTREE_*` 5 个环境变量 + `git worktree add -b berry-bot-<name>` 创建/探测契约 | `RC-M7`（`2.1-W1-05`） | `archive/legacy-ts-2026-12:cli/src/runner/worktree.ts`、`cli/src/utils/worktreeEnv.ts` |
| [`fixtures/legacy-cursor-chat-store.json`](fixtures/legacy-cursor-chat-store.json) | Cursor chat store 探测顺序与 `{onDisk, store}` 清单 | `RC-M9`（`2.1-W1-05`） | `archive/legacy-ts-2026-12:cli/src/cursor/cursorChatStoreStatus.ts` |
| [`fixtures/legacy-ota-signing.json`](fixtures/legacy-ota-signing.json) | OTA Ed25519 签名清单格式、targets、来源/冲突规则、公钥 sha256 | `RC-P4`（`2.1-W3-01`） | `archive/legacy-ts-2026-12:cli/src/runner/{ota-public.pem,signedOta.ts}`、`shared/src/otaManifest.ts` |
| [`fixtures/legacy-shared-shapes.json`](fixtures/legacy-shared-shapes.json) | `AgentProfile`/`AgentDirectory`/`ModelCatalog*` 的 schema 字段形状与 `directoryFields` | `PR-P2`、`WB-P2`、`HB-P5` | `shared/src/agentDirectory.ts`、`shared/src/modelCatalog.ts`（`rust/scripts/gen-legacy-shared-shapes.ts`） |

其他打捞件（不在本目录）：

- [`../../deploy/rescue/`](../../deploy/rescue/) — 带外救援通道模板（`HB-L1`/`W3-05`；源 `archive/legacy-ts-2026-12:deploy/rescue/`，未接线，0 真实密钥）；
- [`../../crates/berry-runner/ota-public.pem`](../../crates/berry-runner/ota-public.pem) — 旧 OTA Ed25519 公钥（sha256 `13f77491…`，与 `shared/src/otaManifest.ts` 的 `OTA_KEY` 同一把；`RC-P4` 验签用）。

逐项来源→去向→状态见 [`../plans/berry-2.1-w0-06-salvage-ledger.md`](../plans/berry-2.1-w0-06-salvage-ledger.md)。93 项 Parity 缺口的处置见 [`../plans/berry-2.1-parity-addendum.md`](../plans/berry-2.1-parity-addendum.md)。**这些打捞件在 2.1 架构里怎么落（层级/crate/禁止项/并行实现核对）见 [`implementation-map.md`](implementation-map.md)。**

## 再生成与冻结

- **仍可再生成**（`web/src/core-bridge/` 或 `shared/` 尚在时）：
  - `python3 rust/scripts/gen-web-parity-baseline.py`（`--check` 只比对不写；CI 可在 W2-04 前用）
  - `bun rust/scripts/gen-legacy-flavors-fixture.ts`（需 `shared/node_modules`，即仓库根 `bun install` 后）
  - `bun rust/scripts/gen-legacy-shared-shapes.ts`（同上）
- **已冻结**：`legacy-queued-wait.json`、`legacy-worktree.json`、`legacy-cursor-chat-store.json`、`legacy-ota-signing.json` 是从已删源码手写摘录的契约，不随代码再生成；它们的真源是归档 tag `archive/legacy-ts-2026-12`。
- **删除 `core-bridge`（`2.1-W2-04`）之后**：`legacy-web-routes.json` / `legacy-web-events.json` / `web-parity-baseline.md` 就是冻结基线，**不要手改**；改动只会来自重新生成的旧源码——但旧源码那时已不存在，所以它们只读，历史留 git。
- **禁止**把真实密钥、真实随机路径、真实主机签入本目录；`rust/deploy/rescue/` 内一律是 `<RANDOM_PATH>` / `<HOME>` 占位符。