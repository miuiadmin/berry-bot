# 打捞契约一览（Legacy Shared Contracts，2.1-W0-06）

> 最后核对：2026-12-31 · 快照 `1075af33`（`rust-rewrite`；并行线在动，状态列以该快照为准）。
> 这里把旧 TS 栈里**被 Rust 任务还要引用**的契约逐条落成 fixture（同目录 `fixtures/`），并记录 Rust 当前缺口。契约本身是**冻结事实**（源见各 fixture 头部与归档 tag `archive/legacy-ts-2026-12` = 最后含旧栈提交 `a15f4b42`）；Rust 缺口以 [`../plans/berry-2.1-parity-addendum.md`](../plans/berry-2.1-parity-addendum.md) 为准，修复后在这里把状态改成「已由 `<任务/提交>` 收口」。

## 1. Flavor 能力表（→ `PR-P2` / `WB-P2` / `W1-05`）

- **fixture**：[`fixtures/legacy-flavors.json`](fixtures/legacy-flavors.json)（生成自 `shared/src/flavors.ts`，`bun rust/scripts/gen-legacy-flavors-fixture.ts`）
- **旧契约要点**：14 个 flavor（`AGENT_FLAVORS`：agy/berry/claude/codex/dsh/copilot/cursor/gemini/grok/hermes/kimi/opencode/pi/zcode）；其中 `gemini` `creatable:false`（已死，不迁移）；13 个可创建。
  - `steering` 非空仅 6 个：`agy`（仅 `agyProtocol==='acp'` 会话）、`claude`、`codex`、`cursor`（仅 Cursor ACP 会话）、`opencode`、`pi`（`activeTurnState:'thinking'`）；**DSH 旧栈是 `steering: null`**（与 Rust 早期只让 DSH steer 相反）。
  - `capabilities`：多数 flavor `model-change`（+ `effort-change` 当 `effort.wireField==='effort'`）；`berry` 两项都没有（只有 spawn 期 `BERRY_AGENT_MODEL`，无运行时切模型）。
  - 每 flavor 的 `permissionModes` / `permissionReplyStyle`（`decision|allowTools|generic`）/ `effort{wireField,valueSource,displayWireField,defaultWhenUnset,withModelChange}` / `permissionCreateFormModeSource`（`shared|separate|managed|yolo-toggle`）/ `yoloPermissionMode`。
- **Rust 现状（`1075af33`）**：`rust/crates/berry-runner/src/flavors.rs` 的 `FLAVORS` 是**启动配方表**（10 个 ACP flavor：agy、berry、copilot、cursor、dsh、grok、hermes、kimi、opencode、zcode；`berry` 已按 W1-05 `RC-M1` 回归，默认 `berry-agent acp`，另有独立 adapter 的 `claude`/`codex`/`pi` = `BASE_AGENTS`）。**能力轴**（`steering` / `effort` / `permissionModes` / `model-change` / `permissionReplyStyle`）尚无 Rust 统一静态表 —— `2.1-W1-06`（`PR-P2`）建 `agent-profile` 时以本 fixture 为初始表。

## 2. `prompt.wait_changed` 等待原因（→ `PR-P1` 收口 / `W1-06`）

- **fixture**：[`fixtures/legacy-queued-wait.json`](fixtures/legacy-queued-wait.json)（源 `shared/src/queuedWait.ts`）
- **旧契约**：6 种 reason = `agent_turn` / `awaiting_user` / `agent_starting` / `agent_offline` / `session_archived` / `dispatching`；载荷 `reason`（必）+ `since`（必，epoch ms，最早排队 prompt 到达时刻）+ `turnStartedAt?` + `lastProgressAt?`（可 null）+ `attempts?`（dispatching 用）。语义「stated, never inferred from age」。
- **Rust 现状（`1075af33`，W1-06 `PR-P1` 首版已落）**：`rust/crates/berry-hub/src/queue_wait.rs` 已在队列状态机里**变更才发** `PromptWaitChanged{session_id, waiting, reason}`；reason 只有 `turn_active | runner_offline | queue` 三个内部值，**缺** 6 个旧 reason 名与 `since/turnStartedAt/lastProgressAt/attempts`。旧 Web 消费者（`web/src/lib/promptWait.ts` / `useSSE.ts` `prompt-wait-changed`）仍按旧契约读。→ `W1-06` 收口或旧 Web 随 W2-04 删除时同步。

## 3. Worktree 创建 / 环境契约（→ `W1-05` `RC-M7`）

- **fixture**：[`fixtures/legacy-worktree.json`](fixtures/legacy-worktree.json)（源 `archive/legacy-ts-2026-12:cli/src/runner/{worktree.ts,utils/worktreeEnv.ts}`）
- **旧契约**：5 个 env（`BERRY_WORKTREE_BASE_PATH` / `_BRANCH` / `_NAME` / `_PATH` / `_CREATED_AT`，缺一或 `CREATED_AT` 非有限数即忽略）；根 = `<repo 父目录>/<repo 名>-worktrees`；分支 `berry-bot-<name>`；`git worktree add -b <branch> <path>`（cwd=repoRoot），重试 5 次（后缀 `-<4hex>`）；默认名 `<MMDD>-<4hex>`；nameHint slug 化；删除 `git worktree remove --force`。
- **Rust 现状（`1075af33`）**：**未实现**（`rg -i worktree rust/crates` 仅注释/敏感路径/工具提示）；桥接只把 `sessionType/worktreeName` 写进 metadata，会话静默在原 cwd 跑（`RC-M7`）。

## 4. Cursor chat store 探测（→ `W1-05` `RC-M9`）

- **fixture**：[`fixtures/legacy-cursor-chat-store.json`](fixtures/legacy-cursor-chat-store.json)（源 `archive/legacy-ts-2026-12:cli/src/cursor/cursorChatStoreStatus.ts`）
- **旧契约**：输入 `{home, workspacePath, cursorSessionId}`（id 须匹配 `^[A-Za-z0-9][A-Za-z0-9._-]*$`）；依次探 `~/.cursor/acp-sessions/<id>/store.db` → `acp`；`~/.cursor/chats/<md5(workspacePath)>/<id>/store.db` → `legacy`；全 chats 目录唯一匹配 → `legacy`；`~/.cursor/acp-sessions/<id>/meta.json` → `empty`；否则 `{onDisk:false, store:null}`。
- **Rust 现状（`1075af33`）**：runner `local.rs` 无该探测 op，桥接固定 `{onDisk:false, store:null}` → 非活跃 Cursor 会话无法从 Web 重开；`berry-importer` 的 `cursor_transcript` 有可复用的磁盘读取逻辑。

## 5. OTA 签名与公钥（→ `W3-01` `RC-P4`）

- **fixture**：[`fixtures/legacy-ota-signing.json`](fixtures/legacy-ota-signing.json)；**公钥打捞件**：[`../../crates/berry-runner/ota-public.pem`](../../crates/berry-runner/ota-public.pem)（源 `archive/legacy-ts-2026-12:cli/src/runner/ota-public.pem`，sha256 `13f77491d785e57711649e6b3298481e6a47b6fead0c7d8a53a585c3d2cfa041`；与仍在 `shared/src/otaManifest.ts` 的 `OTA_KEY` 同一把，密钥轮换须先由旧钥签一次发布）。
- **旧契约**：Ed25519 SPKI；manifest = `{"payload": "<UTF-8 字符串>", "signature": "<64B base64 (86+==)>"}`，签名覆盖 payload 原字节；payload `{version: X.Y.Z, assets: {<target>: {size, sha256}}}`，必需 5 targets（darwin-arm64/darwin-x64/linux-x64-baseline/linux-arm64/windows-x64），`maxManifest=16384`、`maxArchive=512MiB`；双源（hub `/gh` 代理 + GitHub）竞速，同版本不同摘要 → 拒绝；下载后验 sha256+size；Darwin 换盘保留 codesign 身份。
- **Rust 现状（`1075af33`）**：`berry-runner/src/upgrade.rs` 只验 hub 下发构建的 `sha256 + size`；**无** Ed25519 验签 / 多源 Range 续传 / Darwin codesign 保真（rollback CLI 已由 `436a5b5f` 落地：`berry-runner rollback`）。

## 6. AgentDirectory / ModelCatalog 形状（→ `PR-P2` / `WB-P2` / `HB-P5`）

- **fixture**：[`fixtures/legacy-shared-shapes.json`](fixtures/legacy-shared-shapes.json)（生成自 `shared/src/agentDirectory.ts` + `shared/src/modelCatalog.ts`，`bun rust/scripts/gen-legacy-shared-shapes.ts`）
- **旧契约**：
  - `AgentCapabilities`：`modelChange / effort / reasoningEffort / combinedEffort / steer / active? / remote? / activeSteer? / label? / permissionModes?`（只作 UI 呈现提示，不是授权策略）。
  - `AgentProfile`：`contract: 1, flavor, capabilities, sessionId`；`AgentDirectory`：`contract, flavor, capabilities, scope(session|machine), id, section(models|efforts|variants), success, hasItems, items[{id,label?,extra}], meta`；`directoryFields(flavor, section) -> [listKey, valueKey, nameKey]`（如 claude models=`availableModels/value/displayName`，codex models=`models/id/displayName`，其余=`availableModels/modelId/name`，variants 无 list）；`restoreAgentDirectory` 还原旧 picker 载荷。
  - `ModelCatalog`：`revision, updatedAt, sources[], models[], machines[], forgotten`；id 形 `src_<8hex>` / `m_<8hex>`；DSH 路由前缀 `berry-`、key env `BERRY_DSH_KEY_<8hex>`；agents `claude|dsh`；protocols `anthropic-messages|openai-responses|openai-completions|google-generative-ai`（默认 anthropic-messages）；`MODEL_CATALOG_READ_VERSION=3`；schema 字段见 fixture。
- **Rust 现状（`1075af33`）**：模型目录/中继已有（`berry-hub/src/model_catalog*.rs`、`model_catalog_http.rs`；`berry-protocol/src/model_launch.rs`、`model_records.rs`）；`agent-profile` / 每会话运行时 `capabilities` 对象**尚无**（`W1-06`）。`shared/src/agentDirectory.ts` 与 `modelCatalog.ts` 仍在 `shared/`（W2-04 前供旧 Web 用），本 fixture 保证 `shared/` 退役后形状不丢。

## 7. 仍留在 `shared/` 的旧契约（不是 W0-06 打捞范围）

`shared/` 仍是被旧 Web 与移动端测试夹具依赖的 `@berry/protocol` workspace 包，**Wave 2 收官前不删**（`2.1-W0-04`/addendum §2.1：先抽 `contracts/` 静态资产，Wave 3 移动端换核后再退役）。本目录只打捞「旧 TS 栈被删除后无法再读」的契约；`shared/` 里仍在树上的模块（`schemas.ts`、`sse.ts`、`apiTypes.ts`、`flavors.ts` 等）继续由 `shared/` 持有，直到其退役任务处理。

---

**相关**：[`README.md`](README.md)（本目录文件表与再生成命令） · [`../plans/berry-2.1-w0-06-salvage-ledger.md`](../plans/berry-2.1-w0-06-salvage-ledger.md)（打捞台账） · [`../plans/berry-2.1-parity-addendum.md`](../plans/berry-2.1-parity-addendum.md)（93 项去向）