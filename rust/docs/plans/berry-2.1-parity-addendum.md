# Berry 2.1 Parity 缺口归并（Legacy Parity Addendum）

> - **版本与日期**：2026-12-31 · 配套 [`berry-2.1-architecture.md`](berry-2.1-architecture.md)（v2.1-final）的 Parity 增补
> - **依据**：2026-12-30 只读审计快照 `51651596`（`origin/rust-rewrite`），报告归档 `~/code/test/文档/技术调研/Berry-Rust重构未移植功能清单-2026-12-30.md`（4 域分析 + 4 路独立复核 + 1 路汇总，9 个 agent；116 条原说法 0 条 refuted、22 条 adjusted、补 23 条漏报）
> - **规模**：经复核去重后 **93 项**——真缺失 25、部分实现 46、已被新设计替代 9、旧代码独有 10、暂停 3；优先级 **P0=0 / P1=7 / P2=31 / P3=55**
> - **结论**：**不新增第八支柱**。把 93 项按「去向」路由进既有 P1–P7 / Wave 0–3：吸收进既有任务、新增 5 个任务（`2.1-W0-06`、`2.1-W1-05`、`2.1-W1-06`、`2.1-W2-05`、`2.1-W3-05`）、明确替代/不做/延后/暂停；并加三道新硬门禁（W0 Parity 冻结、W2 Web Parity 100%、W3 移动端推送前置）。
> - **口径**：所有缺口路径/行号仍相对 `51651596` 快照；本文件是旧 TS 栈被 Wave 0 物理删除后的**唯一 Parity 记录**，93 项每一项都有唯一去向（见 §4 全量去向表）。

---

## 0. 怎么加：四条路由 + 三条硬约束

**路由规则**（§4 全量表的「去向」列；7 条 P1 加粗）：

| 去向 | 含义 | 量级 | 落点 |
|---|---|---:|---|
| **A 吸收** | 已有 2.1 任务天然覆盖，只增补验收条款 | 18 | 既有 `2.1-W*` 任务（见 §2） |
| **N 新增** | 现有任务无归属，放入 5 个新任务；其中 7 条为 `N+A` 混合（协议/中枢新增 + 新 Web 吸收，如 `WB-P3` 需 `W1-06` 写 capability + `W2-04` 渲染） | 36 纯新增 + 7 混合 = 43 | `2.1-W0-06` / `W1-05` / `W1-06` / `W2-05` / `W3-05` |
| **S 替代** | 已被 2.1 新设计取代，不移植 | 10 | §3.1；旧入口随 `2.1-W2-04` 删除 |
| **X 不做** | 已拍板不迁移 / 明确非目标 | 16 | §3.2；新 Web 删入口、旧文档清理 |
| **D 延后** | Post-2.1 再看 | 3 | §3.3 |
| **P 暂停** | 随移动端解锁（`W3-04` + `W3-05` 前置） | 3 | §3.4 |

**合计 18 + 43 + 10 + 16 + 3 + 3 = 93**（与 §4 表逐行一致；复核 93/93 无缺无重）。

**三条硬约束（不满足不得推进对应波次）**：

1. **W0 先冻结、再删除（`2.1-W0-06` 必须先于 `2.1-W0-04`）**：旧 `cli/`、`hub/`、`relay/`、`deploy/` 被删除后，缺口证据与旧契约就只在本文件里了。删除前必须把仍要用的契约/常量/夹具打捞进 Rust 侧（见 §1.1）。
2. **W2 Web Parity 100% 才能杀 `core-bridge`（`2.1-W2-04` 门禁）**：2.1 要求物理删除 50.8K 翻译壳与 4 层影子状态；旧 Web 仍是唯一生产前端（`deploy-web.sh:66` `VITE_BERRY_CORE_MODE=rust`）。**在原生 v1 Web 覆盖旧 Web 全部功能（§6 清单）前，不得删除 `web/src/core-bridge/` / 旧路由 / 影子层**；且所有 `WB-*` 缺口只在新 Web + Rust 协议/中枢里收口，**不许修回 core-bridge**。
3. **CLI-First 吸收旧 MCP 能力（`2.1-W2-01`）**：2.1 删除 4 家 Adapter 的 MCP 胶水。凡旧栈靠 MCP 桥提供的能力（`ask_user_question`、spawn_peer、skill_lookup/display_image、机器 RPC）一律改由 `berry-tools` + `berry` CLI + `ToolTransport` 提供，不按旧 MCP 形态回迁（`RC-M3` 的 Cursor overlay 改为 per-flavor CLI 引导/规则注入）。

---

## 1. 新增的 5 个 2.1 任务（写进构建计划）

### 1.1 `2.1-W0-06` Parity 基线与旧能力打捞（Wave 0；**前置，必须先于 `2.1-W0-04`**）

**归属**：P6（删旧）+ P7（运维）；无产品代码，只有文档/夹具/脚本打捞。

- 把本 addendum（93 项去向表）与旧 Web 功能清单（core-bridge 约 173–185 条 RouteDef + legacy SSE/Socket.IO 事件面）纳入仓库，作为 Wave 2 `W2-04` 的 Web Parity 100% 验收基线；
- 删除旧 TS 前打捞仍要用的契约/常量/夹具：
  - `deploy/rescue/`（60s LaunchAgent + HMAC 带外救援，`HB-L1`）→ `rust/deploy/rescue/`（采纳则 W3-05 接入）；
  - `cli/src/runner/ota-public.pem`（Ed25519 公钥，`RC-P4`）→ `rust/crates/berry-runner` 验签内嵌公钥 + 测试夹具；
  - `shared/src/flavors.ts` 能力表（steering / permission modes / creatable / 能力位）→ Rust `flavors.rs` + 协议能力集（`agent-profile` 的初始静态表）；
  - `shared/src/queuedWait.ts` 的 6 种等待原因与字段（`since/turnStartedAt/lastProgressAt/attempts`）→ `berry-protocol` `PromptWaitReason` 枚举/载荷（`PR-P1`）；
  - `cli/src/runner/worktree.ts` / `utils/worktreeEnv.ts` 的 `BERRY_WORKTREE_*` 契约、`cli/src/cursor/cursorChatStoreStatus.ts` 的 `~/.cursor/chats/<drawer>/<id>/store.db` 布局、`shared/src/agentDirectory.ts` / `modelCatalog` 的目录形状 → Rust 协议测试/fixtures（`RC-M7`/`RC-M9`/`WB-P2`）；
  - `shared/` 中移动端仍依赖的静态资产仍按原计划抽 `contracts/`（Wave 2 保全，Wave 3 退役）。
- **退出门禁**：本文件链接有效；`W0-04` 删除清单中每一项都有「已打捞 / 已明确弃用」记录；93 项去向表状态为 0 未分配。

> **状态（2026-12-31）**：**文档 / fixture / 模板部分已落**——台账 [`berry-2.1-w0-06-salvage-ledger.md`](berry-2.1-w0-06-salvage-ledger.md)、基线目录 [`../parity/README.md`](../parity/README.md)（旧 Web 148 条 RouteDef + 21 种 SyncEvent + 6 份契约 fixture）、救援模板 [`../../deploy/rescue/`](../../deploy/rescue/)、OTA 公钥 `rust/crates/berry-runner/ota-public.pem`。⚠ **顺序偏差**：`2.1-W0-04`（`3d63cce9`）已先于本任务把旧 `cli/` `hub/` `relay/` `deploy/` 物理删除，打捞改从归档 tag `archive/legacy-ts-2026-12`（= 删除前最后提交 `a15f4b42`）与仍在树的 `shared/`、`web/src/core-bridge/` 完成。代码侧收口（worktree/cursor store/prompt.wait 完整载荷/agent-profile/OTA Ed25519/rescue 接线）仍归 `W1-05`/`W1-06`/`W3-01`/`W3-05`。

### 1.2 `2.1-W1-05` Runner 全 Adapter 能力补齐（Wave 1；P3，含 4 条 P1 中的 3 条）

**归属**：P3（对话引擎/删叉退）+ P2（协议消费）；主要 crate：`berry-runner/src/adapters/{claude,codex,acp,pi}`、`kit/adapter.rs`、`local.rs`、`flavors.rs`、`berry-hub/src/session_ops.rs`。

- **Steer 全 flavor**（`RC-P1` **P1**、`RC-P3`）：Claude（stdin 追加 / queue 语义）、Codex（`turn/steer`）、Pi（`steerDispatcher` / 长驻 RPC）、Cursor/agy/opencode 等 ACP（并发 prompt/steer 语义）；`queue.rs:446` 不再只判 `agent=="dsh"`；不支持的 flavor 必须诚实显示「取消并重发」而非静默取消回合；`ws.rs` hello 的 `steer` 能力按 flavor 如实宣告。
- **原生转录删除并入统一删/叉/退**（`RC-M2` **P1**）：在 P3 统一写栅栏 + `(expectedEpoch, expectedLastSeq)` + `epoch_cuts` 下定案——`delete/rewind` 推进 epoch / 清 `native_session_id` 已覆盖会话级；**消息级删除**需内聚策略：要么 `delete_native_messages`（按 native id 链/前缀，Claude jsonl、DSH surface），要么删后强制 `seedHistory` 重建原生会话（按 flavor 能力表二选一）；禁止下回合 resume 读回已删内容。
- **Agent flavor 与适配器细节**：
  - `RC-M1` **P1**：`berry`（Berry Agent）flavor 恢复 launcher（`berry acp` + 隔离 dataDir）**或**做产品决策「退役」并给出旧会话迁移映射 + UI 标注；与 2.1 新 `berry` CLI 二进制同名冲突必须在 W1 内澄清（不要混淆两个 `berry`）；
  - `RC-M4` Cursor ACP 扩展（`create_plan`/`update_todos`/`generate_image` + 接受后继续 prompt）；`RC-M14` ACP `authenticate`/`cursor_login`；
  - `RC-P2` Codex `serviceTier`（Fast）/ `personality` / `developerInstructions` / `config` / `clientUserMessageId` / `skills`；`RC-P11` 新建会话期 `collaborationMode`（Plan）写入 `interaction_mode`；`RC-P12` Copilot agent mode / Cursor SKU 映射；
  - `RC-P7` Claude `ai-title` → `SessionTitleChanged`（遵守 title lock）；`RC-P10` DSH `warm_fingerprint` 加磁盘二进制/插件指纹 + 瞬时失败有界重发（要求未发工具调用）；`RC-M11` Cursor 自动重试/瞬时错误接入 ErrorRecord v2（规则 overlay 归 `W2-01`）；`RC-M12` 特殊斜杠命令在 hub 命令入口统一翻译（Claude `/plan`、API 直发 `/clear`、Pi TUI-only 提示）；
  - `RC-M6` Pi 扩展 UI 对话框桥（confirm/select/input/editor → QuestionBroker；spawn_peer 的 confirm 随 CLI-First 迁移后不再是主路径）。
- **会话/工作区/机器 local 能力**：
  - `RC-M7` spawn 时创建 git worktree / 分支 / `BERRY_WORKTREE_*`（hub 建会话或 runner spawn 二选一，带失败清理；新 Web 入口在 `W2-04`）；`RC-M9` Cursor chat-store 探测 op（复用 `berry-importer` 逻辑，非活跃 Cursor 会话可重开）；`HB-P3` 本机导入补 OpenCode/Cursor（复用 importer 读取函数）；
  - `WB-M1` force-stop：hub `POST /api/v1/sessions/{id}/kill-turn` → runner 杀当前 turn 进程组（PGID），替代 501。
- **退出门禁**：上述 4 条 P1（`RC-M1`/`RC-M2`/`RC-P1` 与 `W1-06` 的 `PR-P1`）全部闭环；`steer` 在 Claude/Codex/Pi/ACP 各有一条端到端测试，其余 flavor 诚实降级；消息删除后同会话 resume 读不到被删内容（真 CLI 夹具）；worktree/force-stop/Cursor 重开各一条集成测试；不引入旧 TS 代码。

### 1.3 `2.1-W1-06` 协议/状态/身份/机器元数据补全（Wave 1；P2，含 P1 `PR-P1`）

**归属**：P2（BerryEvent 2.1）+ P3（堵塞可见性）；主要 crate：`berry-protocol`、`berry-domain`、`berry-store`、`berry-hub`、`berry-runner`（hello/heartbeat/local）。

- **`PR-P1`（P1）`prompt.wait_changed` 生产者**：在 hub 队列状态机（`queue.rs`/`queue_reconcile.rs`）计算等待原因（6 种 reason），入队/原因变化/出队时发事件；payload 补齐 `since/turnStartedAt/lastProgressAt/attempts`（与旧 `shared/src/queuedWait.ts` 对齐）；黄金 trace 覆盖等待文案。
- **运行时能力协商**（`PR-P2`）：`BootstrapResponse` 声明 `clientCapabilities`（能力子集），`GET /api/v1/sessions/{id}/agent-profile` 输出每会话能力（modelChange/effort/combinedEffort/steer/permissionModes/active/remote + conversationHistory/concurrentClients）；旧的 5 条契约路由不再恢复（由原生 v1 Web 直接消费新接口），旧 Web 静态能力表退役。
- **会话/状态能力元数据**：`WB-P3` 在会话创建/更新写 `metadata.capabilities`（`conversationHistory`、`forkAtMessage`、`rewindToMessage`、`forkCurrent`、`forkLatestCompleted`）并在机器能力合入 `dsh-historical-fork-v1`；`WB-P6` 合成 `concurrentClients:true`；`HB-M3` `claudeSessionIdHistory`（native id 历史 ≤32，覆盖 `set_session_native_id` / `taken_sessions` / 导入匹配）；`WB-P4` 列表 `hub.sessions.changed` reason 计入 permission/question 事件（`statusSummary` 已在，新 Web 直接消费）；`WB-P15` `importedAt` 字段契约对齐。
- **机器元数据与事件**：`RC-M8` 机器健康指标（runner hello/heartbeat 上报 CPU/load/内存/磁盘/uptime，hub DTO 下发）；`WB-P13` `workspaceRoots`（runner hello 上报 `allowedRoots` 子集 → `MachineDto.metadata.workspaceRoots`）；`WB-P5` `MachineDto` 下发 `runnerState` 的 upgrade 进度/pid/startedAt/lastSpawnError 与 `supervisedRestart`/mtime；`WB-P10` hub 广播 `hub.machines.changed`（online/offline/upgrade/metadata 变化）；`WB-P14` hub 所有响应加 `X-Berry-Server-Time` / bootstrap `serverTime` / heartbeat timestamp。
- **事件消费者契约**（`WB-P9`）：`berry-protocol` 每个事件类型（含 `session.model.changed`、`agent.status.changed`、`session.commands.changed`、`command.started/completed`、`usage.thinking`）必须有 golden trace + 消费者声明测试，新增事件不得落未映射 `default`。
- **退出门禁**：`prompt.wait_changed` 有生产端与黄金测（`view.waiting` 不再恒空）；`agent-profile` 与 capability 元数据被 Rust 测试断言；`MachineDto` 含 health / workspaceRoots / upgrade 字段；`BerryEvent` 全类型消费者契约 0 缺失；`PR-P1` 闭环。

### 1.4 `2.1-W2-05` Hub/Store 语义补齐（Wave 2；P5/P6）

**归属**：P5（统一任务/队列/通知底座）+ P1（Retention）；主要 crate：`berry-hub`、`berry-store`（迁移编号 ≥ `0041`，只增不改）、`berry-protocol`。

- **Hub 设置与开关**（`HB-P2`）：`HubSettingsDto` 白名单扩全，9 个 legacy 开关全部落库并真正生效或删掉 UI——重点 `disablePeerTools` / `peerToolsBotsOnly` 在 `session_tools` / CLI-First 工具门禁有执行点（`W2-01` 联动），`autoBridgeTransientModelErrors`、`autoTitlePerTurn`、`agentAutoUpgrade`、`telemetryLevel` 等读写一致；禁止「保存成功、刷新即还原」。
- **恢复与额度**（`HB-M1`、`HB-M2`）：机器恢复账本（复用 `queue_reconcile`/`runner_resumes` 事件源，或桥接 fail-closed 返回 404 而非 200 `{items:[]}`）；AgentQuotas（runner 配额探测 op + hub `/api/v1/usage/quotas`、`/machines/{id}/agent-quotas` 缓存；不做则删 UI）。
- **模型错误/标题/用量**：`HB-P4` 模型错误会话面（ErrorRecord v2/NoticeRecord + 确认/重试动作；旧 Web 死组件随新 Web 重做）；`HB-P5` LLM 标题建议与自动标题回退（复用模型目录/网关低成本模型，或明确删入口）；`HB-P6` `/api/v1/usage` 补 `range/timeZone`、`daily`、`byAgent`、`requests/sessions` 计数。
- **历史与列表语义**：`HB-P1` `historyRetention=pinned` 豁免 + 按条数/大小上限（或明确「不裁当前 epoch」并修 UI 文案，含 `HB-S2` prune UI 诚实化——不再展示假 dryRun/假进度）；`WB-P11` 列表摘要计入带 `client_local_id` 的 scheduled task（`futureScheduledMessageCount`/`nextScheduledAt`）+ `scheduled-matured` 事件；`WB-P12` timeline `previewMode=1` 截断元数据 + `minConversation=1` 首屏补全；`WB-P16` 消息上下文按游标定位（脱离「最近 500 行 ±40」）、统一重复 context 路由、搜索上限/分页透出。
- **退出门禁**：所有旧 Web 设置项只有「真生效」或「已删除」两态（0 静默 no-op）；恢复页不再假报空；usage 日/agent 图有数据；定时消息徽标可见；无假 prune 面板。

### 1.5 `2.1-W3-05` 运维/跨平台/移动端前置（Wave 3；P7）

**归属**：P7（容灾/可观测/跨平台发布）；与 `W3-01`、`W3-04` 联动。

- `RC-M10` runner 多 hub 入口 failover：`hub_urls` 列表 + 健康探测/防抖切换/切回状态机（可移植旧 `hubEntryManager` 阈值/flap 逻辑）；部署文档同步；
- `HB-L1` Runner 带外救援通道：把 `W0-06` 打捞的 `rust/deploy/rescue` 接入安装脚本（60s 轮询 LaunchAgent + HMAC 白名单 `restart-runner|kill-agents|runner-status`）；
- `RC-P4` Runner OTA 签名与回滚：Ed25519 清单验签（内嵌公钥）+ 多源 Range 续传 + 沙盒/Darwin 签名保真 + `berry-runner upgrade --rollback`；与 `W3-01` 的 `rust-release.yml`（Ed25519 + SBOM）同源；
- `HB-P9` attended-upgrade：需人工升级机器清单与升级命令（与 `W3-01` 升级状态机同做）；
- `PS-X1` / `PS-P1` / `PS-P2` 原生移动推送整链（APNs / FCM / 每设备 AES-256-GCM `pushKey` / relay 或直连）+ 设备注册契约 + 旧 `push_subscriptions`/`fcm_devices` 迁移或文档化重订阅——**移动端解锁（`W3-04`）的硬前置**；
- `WB-X1` 原型与旧原生壳：`web-next/`、`android-next/`、`ios-next/` 随 `W0-04`/`W3-04` 清理；Android/iOS 旧壳继续 paused，直至 `W3-04` 换核。
- **退出门禁**：主 hub 入口故障 runner 自动切备源并切回；带外 rescue 在 runner 假死时可重启；OTA 验签 + 回滚 CLI 演练通过；移动端换核前推送整链与设备注册就绪。

---

## 2. 既有 2.1 任务的吸收点（只加验收条款，不新增任务）

| 既有任务 | 增补的 Parity 验收条款 | 来源 ID |
|---|---|---|
| `2.1-W0-01` | Web Terminal PTY 剥离敏感环境变量（`*TOKEN*`/`*KEY*`/`ANTHROPIC_API_KEY`/`OPENAI_API_KEY`/`TELEGRAM_BOT_TOKEN`/`CLAUDECODE`/`CURSOR_AGENT`…）并设 `BERRY_USER_TERMINAL=1`；`disablePeerTools` 在 hub 工具门禁有执行点 | `RC-P5`、`HB-P2` |
| `2.1-W0-02` | Retention 尊重 `historyRetention=pinned`；补按条数/大小上限策略（或明确不裁并修 UI）；`0040` 索引覆盖新查询（机器/usage/scheduled） | `HB-P1`、`HB-S2` |
| `2.1-W0-04` | 依赖 `2.1-W0-06` 完成：删除前 `deploy/rescue`、`ota-public.pem`、flavors 表、queuedWait 原因、worker env 名等已打捞；旧 Web 仅依赖 Rust hub，不受删除影响 | `W0-06` |
| `2.1-W1-01` | BerryEvent 2.1 能力轴包含每会话运行时能力对象；`extension.*` 命名空间；**全事件类型消费者契约测试**（含 6 个新事件） | `PR-P2`、`WB-P9` |
| `2.1-W1-02` | `prompt.wait_changed` 折叠/投影纳入 `berry-domain` 黄金 trace；单核 reducer 无分叉 | `PR-P1` |
| `2.1-W1-03` | Wasm 瘦身同时落 **IndexedDB 游标缓存、wasm persisted state 导出、outbox、多标签 leader（Web Locks/BroadcastChannel）**；旧 TS 影子层退场清单与 `≤480KB` 预算一起验收 | `WB-P7` |
| `2.1-W1-04` | 全 Adapter `kit/` 强制 TurnActivityAxes、PGID 强杀、ETXTBSY、Spool/Receipt——为 `W1-05` 的 steer/删除/force-stop 提供底座 | 支撑 `W1-05` |
| `2.1-W2-01` | **CLI-First 吸收旧 MCP 能力**：`ask_user_question` → `berry-tools` 注册 + `berry ask`（复用 QuestionBroker）；`spawn_peer` 必须投递首条消息并盖 Parent 印章/套 `peerSpawnDefaults`；每个 Adapter 注入 `berry` CLI 使用引导（替代 Cursor `~/.cursor/mcp.json` overlay，含 Cursor rules/Claude/Codex/Pi/ACP 指令）；`local/*` 覆盖旧机器 RPC（skills/斜杠/目录/读文件/搜索/git/会话转录/Bot home，含**有界内容搜索** `local.searchContent`）；会话环境安全子集注入（`BERRY_SESSION_ID` 等经 ToolTransport/受控 env，不暴露 `BERRY_*TOKEN*`）；citation 常驻提示写进普通会话工具描述；`BERRY_DISABLE_PEER_TOOLS`/hub 设置生效；系统提示附加块可配（Co-Authored-By 等；session-job 引导随已废 attached jobs 丢弃）；Cursor 规则 overlay | `RC-M3`、`RC-M5`、`PR-P3`、`RC-P6`、`RC-P8`、`RC-P9`、`RC-L1`、`RC-M11`（规则部分）、`HB-P2` |
| `2.1-W2-02` | 模型网关/目录为全 flavor 提供模型与 effort/variant 来源（与 `W1-05`/`W1-06` 联动），并可作为标题建议/自动标题的低成本通道 | `WB-P2`、`HB-P5` |
| `2.1-W2-03` | 统一 `notice_outbox` 增加 ready/completed 通知码（可配开关，避免刷屏），覆盖 Telegram/ServerChan/webhook；`notify_sinks` ServerChan 支持可选 `backgroundOnly` 可见性抑制；真 Outbox 重试 | `PS-P3`、`PS-P4` |
| `2.1-W2-04` | **Web Parity 100% 门禁（§6）**：原生 v1 Web 覆盖旧 Web 全部功能（账号密码登录/注册、模型/effort/variant 选择器、Fork/Rewind 菜单、待批准徽标、机器健康/升级进度、worktree、force-stop、`light=1` 首屏、IndexedDB/outbox/多标签、全部新事件、无假开关/死 UI），之后才允许删除 core-bridge/旧路由/影子层 | §6 全清单（`WB-*` 等） |
| `2.1-W3-01` | 升级状态机含 `runnerState.upgrade` 阶段/pid/startedAt/`lastSpawnError`；runner OTA Ed25519 验签 + `upgrade --rollback`；attended-upgrade 清单与命令 | `WB-P5`、`RC-P4`、`HB-P9` |
| `2.1-W3-02` | `/metrics` 之外补最小结构化遥测/性能契约（可裁剪）；SQLite 存储卡改为 MySQL 表大小或删除 | `PR-P4`、`HB-S3` |
| `2.1-W3-04` | 移动端解锁前置：`W3-05` 推送整链与设备注册就绪；`shared/` 退役前完成 `contracts/` 抽取；清理 `*-next/` 原型 | `PS-X1`、`PS-P1`、`PS-P2`、`WB-X1` |

---

## 3. 明确的「不做 / 延后 / 被替代 / 暂停」清单

### 3.1 已被 2.1 设计替代（superseded，不移植；旧入口随新 Web 删除）

| ID | 旧能力 | 2.1 的替代物 |
|---|---|---|
| `HB-S1` | 中枢自升级 over-the-wire（OTA 清单/idle·forced/detached executor） | `deploy-hub.sh` / `hub-swap.sh` / `hub-rollback.sh` / self-heal systemd |
| `HB-S2` | DB prune 按条数策略/进度/取消 | 年龄式 `maintenance/prune` + `W2-05` 诚实 UI（不再假 dryRun） |
| `HB-S3` | `/api/storage/sqlite` | MySQL 8.4；`/metrics`/表大小查询（`W3-02`） |
| `HB-S4` | `session_redirects`（mergeSessions/resume 轮换 id） | `restart` 保留原生 id、`clear` 换 epoch 不换 id，无轮换场景 |
| `HB-S5` | `agentModelConfig` 逐机模型配置 | 统一模型目录 + `model_launch` 每回合启动计划 |
| `HB-S6` | 旧命令信封 / owner_epoch / export / context / verify-delivery / scratchlist limits | `commandId` 幂等 + `(session_id, epoch)` 事件日志 + 新协议 |
| `HB-S7` | 旧时间线批量优化（`/sync/check`、`/sessions/previews`、`timeline/query`） | `light=1` 快照 + `/events` + 单游标 `/timeline` |
| `HB-L4` | Blob rendezvous 一次性票据直传 | `tool_images`/files API + `W2-03` 多附件分块 |
| `RC-S1` | 交付证据体系（DispatchJournal 等） | `(session_id, client_message_id)` 去重 + Spool/Receipt + queue_reconcile（模糊窗口观察后再议） |
| `RC-S2` | DSH 原生 fork/rewind | `seedHistory` 统一 fork/rewind（D13 定案） |

### 3.2 已拍板不迁移 / 明确不做（non-goal；新 Web 删入口，旧文档清理）

`HB-M4` Passkey、`HB-M5` Telegram 入站（仅保留出站通知）、`HB-M6` 语音子系统、`HB-M7` 附着式 session jobs、`HB-M8` Agent 终端 PTY、`HB-M9` `/api/activity` 工时（旧 `berry-bot usage` 随旧 CLI 退役；`/api/v1/activity` 是 observations 语义）、`HB-P7` PR awareness/externalRefs（默认关闭；不支持的 feature patch 返 4xx）、`HB-P8` Codex Desktop 侧车、`HB-L2` `/gh` 代理（移动恢复 `W3-04` 时改走 hub 构建源）、`HB-L3` WorkGraph、`HB-L5` 旧灰度/诊断端点、`HB-L6` UsageQuery（并入 `HB-M2` AgentQuotas 设计）、`PR-X1` 冻结池（`session_waiting`/`link_pr`/`display_video`/`display_media`）、`RC-L2` OperationObserver 细粒度诊断流（hub 已记 observations）、`RC-L3` 本地 TUI/attach/runner 服务 CLI（Web + daemon；文档说明替代）、`RC-L4` CLI 进程锁（出现 Cursor 并发 spawn 故障再补）。

> 需同步清理的文档冲突（`W2-04`/`W0` 顺手）：`AGENTS.md:145` + `docs/guide/session-jobs.md` 仍描述已废 attached jobs；`rust/deploy/README.md:100` 仍写「W2/W3 前保持旧 hub」；D3 升级默认模式多处表述不一；`flavors.rs` 注释与 `cli/src/berry/` 矛盾（`RC-M1` 一并定）。

### 3.3 延后到 Post-2.1

- `HB-M10` 输入翻译（D5 显式延后）；
- `HB-P10` `teamState`（先确认 Agent Teams 是否仍有人用，否则删 TeamPanel）；
- `RC-M13` agy 专属（`/swarm` 看板、reactive wakeup、原生标题）——按实际使用度再排。

### 3.4 暂停（随移动端解锁，`W3-04` + `W3-05` 硬前置）

- `PS-X1` 原生移动推送整链、`PS-P1` 设备注册契约（`pushKey` 32B / `phone|wear|ios` / namespace）、`PS-P2` 旧推送数据迁移；
- `WB-X1` Android/iOS 旧壳与 `*-next/` 原型（原型在 `W0-04`/`W3-04` 清理，旧壳保持 paused）。

---

## 4. 93 项全量去向表（一项不漏）

> 去向：`A` 吸收既有任务 / `N` 新增任务 / `S` 被 2.1 替代 / `X` 不做 / `D` 延后 Post-2.1 / `P` 暂停（移动端）。P1 加粗。

### 4.1 中枢后端（33）

| ID | 级别 | 功能 | 去向 | 2.1 任务 | 说明 |
|---|---|---|---|---|---|
| HB-M1 | P2 | 机器恢复计划/协调器（RFC 002） | N | `2.1-W2-05` | 最小恢复账本；否则桥接 404 fail-closed，不得返回 200 空列表 |
| HB-M2 | P2 | Agent 账号额度（AgentQuotas） | N | `2.1-W2-05` | runner 探测 op + hub 端点；不做则隐 UI |
| HB-M3 | P2 | `claudeSessionIdHistory` | N | `2.1-W1-06` | native id 历史（≤32）接入 `set_session_native_id`/导入去重 |
| HB-M4 | P3 | Passkey 登录/管理 | X | — | 已拍板不迁移；新 Web 删 Passkey 入口 |
| HB-M5 | P3 | Telegram 入站（Mini App/绑定/审批回调） | X | — | 已拍板不迁移；仅保留出站纯文本通知 |
| HB-M6 | P3 | 语音子系统（voice WS/转写/凭据） | X | — | 已拍板不迁移；删 Voice 页 |
| HB-M7 | P3 | 附着式 session jobs | X | — | 已拍板不迁移；清理 AGENTS/session-jobs 文档 |
| HB-M8 | P3 | Agent 终端 PTY（`agent-terminal:*`） | X | — | 删入口与 socket 代码 |
| HB-M9 | P3 | `/api/activity` turns 工时统计 | X | — | 旧 CLI `usage` 退役；新 `/api/v1/activity` 是 observations 分页 |
| HB-M10 | P3 | 输入翻译 | D | Post-2.1 | D5 显式延后 |
| HB-P1 | P2 | 历史按条数裁剪 + `historyRetention=pinned` | A | `2.1-W0-02` + `2.1-W2-05` | pinned 豁免 + 条数/大小策略（或明示不裁并修 UI） |
| HB-P2 | P2 | hub-settings 9 开关 + `disablePeerTools` 执行 | N | `2.1-W2-05`（+`2.1-W2-01`） | 全量落库并生效；工具门禁有执行点 |
| HB-P3 | P2 | 本机导入缺 OpenCode/Cursor | N | `2.1-W1-05` | runner `agent_sessions` 复用 importer 读取 |
| HB-P4 | P2 | 模型错误会话面（lastModelError/自动桥接） | N | `2.1-W2-05` + `2.1-W2-04` | ErrorRecord v2/NoticeRecord + 新 Web 横幅/重试 |
| HB-P5 | P2 | LLM 标题建议/自动标题回退 | N | `2.1-W2-05` | 复用模型目录/网关；或删除旧入口 |
| HB-P6 | P3 | `/api/usage/summary` 保真度 | N | `2.1-W2-05` + `2.1-W2-04` | daily/byAgent/requests/sessions + 新 Web 图表 |
| HB-P7 | P3 | PR awareness / externalRefs / `PATCH /features` no-op | X | — | 默认关闭；删 UI；不支持 feature 返 4xx |
| HB-P8 | P3 | Codex Desktop 侧车 | X | — | 不移植；删旧 UI |
| HB-P9 | P3 | Attended-upgrade 清单 | A | `2.1-W3-01` | 与升级状态机一起做 |
| HB-P10 | P3 | teamState（Agent Teams 面板） | D | Post-2.1 | 先确认使用度，否则删 TeamPanel |
| HB-S1 | P3 | 中枢自升级 over-the-wire | S | deploy scripts | 不移植；删 Hub 升级卡 |
| HB-S2 | P3 | DB prune 按条数策略/进度/取消 | S | `2.1-W0-02`/`W2-05` | 年龄式 prune + 诚实 UI |
| HB-S3 | P3 | SQLite 存储指标 | S | `2.1-W3-02` | MySQL；删卡或换 MySQL 表大小 |
| HB-S4 | P3 | `session_redirects` | S | — | id 稳定，无该场景 |
| HB-S5 | P3 | `agentModelConfig` | S | 模型目录 | 已被统一模型目录取代 |
| HB-S6 | P3 | 旧命令信封/owner_epoch/export 等 | S | — | 新幂等/epoch 模型 |
| HB-S7 | P3 | 旧时间线批量优化 | S | light snapshot/单游标 | — |
| HB-L1 | P2 | Runner 带外救援通道（rescue） | N | `2.1-W0-06` 打捞 + `2.1-W3-05` | `deploy/rescue` → `rust/deploy/rescue` |
| HB-L2 | P3 | GitHub 反向代理 `/gh/*` | X | 移动恢复时 `W3-04` | 移动端恢复再补，改走 hub 构建源 |
| HB-L3 | P3 | WorkGraph | X | — | 已拍板不迁移 |
| HB-L4 | P3 | Blob rendezvous | S | files/多附件 | `W2-03` 多附件分块取代 |
| HB-L5 | P3 | 旧灰度/诊断端点 | X | — | 移动恢复时补能力协商 |
| HB-L6 | P3 | UsageQuery HTTP 模板 | X | — | 并入 AgentQuotas 设计 |

### 4.2 Runner CLI（32）

| ID | 级别 | 功能 | 去向 | 2.1 任务 | 说明 |
|---|---|---|---|---|---|
| **RC-M1** | **P1** | `berry` flavor 不可启动 | N | `2.1-W1-05` | 先产品决策：恢复 launcher 或退役 + 迁移映射；与 `berry` CLI 同名澄清 |
| **RC-M2** | **P1** | 原生转录删除（DeleteMessages） | N | `2.1-W1-05` + P3 | 纳入统一删/叉/退：`delete_native_messages` 或删后 seedHistory 重建 |
| RC-M3 | P2 | Cursor MCP 桥 overlay | A | `2.1-W2-01` | 改为 CLI-First 每 flavor 指令/规则注入，不做 MCP overlay |
| RC-M4 | P2 | Cursor ACP 扩展（create_plan 等） | N | `2.1-W1-05` | create_plan/update_todos/generate_image |
| RC-M5 | P2 | 通用 `ask_user_question` MCP 工具 | A | `2.1-W2-01` | `berry-tools` 注册 + `berry ask` + QuestionBroker |
| RC-M6 | P2 | Pi 扩展 UI 对话框桥 | N | `2.1-W1-05` | confirm/select/input/editor → QuestionBroker |
| RC-M7 | P2 | Spawn 创建 git worktree/分支/env | N | `2.1-W1-05` + `2.1-W2-04` | hub/runner 落 worktree 创建；新 Web 入口 |
| RC-M8 | P2 | 机器健康指标 | N | `2.1-W1-06` + `2.1-W2-04` | runner hello/heartbeat + DTO + 新 Web 指示 |
| RC-M9 | P2 | Cursor 磁盘状态恒 `onDisk:false` | N | `2.1-W1-05` | runner local op（复用 importer） |
| RC-M10 | P2 | 多 hub 入口 failover | N | `2.1-W3-05` | `hub_urls` + 探测/切回 |
| RC-M11 | P3 | Cursor 重试/模型错误桥/remap/规则 overlay | N+A | `2.1-W1-05`（错误重试）+ `2.1-W2-01`（规则） | 陈旧模型 remap 可后置 |
| RC-M12 | P3 | 特殊斜杠命令拦截 | N | `2.1-W1-05` | hub 命令入口统一翻译 |
| RC-M13 | P3 | agy 专属（swarm/wakeup 等） | D | Post-2.1 | 按使用度 |
| RC-M14 | P3 | ACP `authenticate` | N | `2.1-W1-05` | initialize 后按 authMethods 调用 |
| **RC-P1** | **P1** | 回合中 steer 仅 DSH | N | `2.1-W1-05` | Claude/Codex/Pi/ACP 原生 steer；其余诚实降级 |
| RC-P2 | P2 | Codex serviceTier/personality/instructions 等 | N | `2.1-W1-05` | 2.0 W6-7 遗留 |
| RC-P3 | P2 | Pi 原生 steer/长驻 RPC | N | `2.1-W1-05` | 与 RC-P1 一起 |
| RC-P4 | P2 | Runner OTA Ed25519/续传/rollback CLI | A | `2.1-W3-01` + `2.1-W0-06` | 公钥打捞 + 验签 + rollback |
| RC-P5 | P2 | Terminal PTY 未剥敏感 env | A | `2.1-W0-01` | 安全：剥敏感 env + `BERRY_USER_TERMINAL=1` |
| RC-P6 | P3 | 会话 env 未导出到 agent 进程 | A | `2.1-W2-01` | ToolTransport + 安全子集注入 |
| RC-P7 | P3 | Claude `ai-title` 同步 | N | `2.1-W1-05` | 发 `SessionTitleChanged` |
| RC-P8 | P3 | 系统提示附加块 | A | `2.1-W2-01` | 可配；session-job 引导丢弃 |
| RC-P9 | P3 | citation 规则 + peer-tools 开关 | A | `2.1-W2-01` | 普通工具描述 + hub 设置 |
| RC-P10 | P3 | DSH 热升级 handoff/瞬时重发 | N | `2.1-W1-05` | warm 指纹 + bounded retry |
| RC-P11 | P3 | Codex 新建 `collaborationMode` 丢失 | N | `2.1-W1-05` | create_session 写 `interaction_mode` |
| RC-P12 | P3 | Copilot agent mode / Cursor SKU | N | `2.1-W1-05` | flavor 启动参数 |
| RC-S1 | P3 | 交付证据体系 | S | — | 设计取舍；模糊窗口观察后再议 |
| RC-S2 | P3 | DSH 原生 fork/rewind | S | seedHistory | D13 定案 |
| RC-L1 | P3 | 旧机器级 RPC | A | `2.1-W2-01` | `local/*` 覆盖 + 有界内容搜索 |
| RC-L2 | P3 | OperationObserver 诊断流 | X | — | hub 已记录 observations |
| RC-L3 | P3 | 本地 TUI/attach/runner 服务 CLI | X | — | Web + daemon；文档说明 |
| RC-L4 | P3 | CLI 进程锁 | X | — | 观察，出现再补 |

### 4.3 协议·共享库（5）

| ID | 级别 | 功能 | 去向 | 2.1 任务 | 说明 |
|---|---|---|---|---|---|
| **PR-P1** | **P1** | `prompt.wait_changed` 无生产者 | N | `2.1-W1-06` | hub 队列状态机发事件 + 完整载荷 + 黄金测 |
| PR-P2 | P2 | 运行时能力协商（clientCapabilities/agent-profile） | N | `2.1-W1-06` + `2.1-W2-04` | 新协议接口；不恢复旧 5 路由 |
| PR-P3 | P2 | peer spawn Parent 印章/默认值；mcp spawn 不派发消息 | N+A | `2.1-W1-06` + `2.1-W2-01` | 印章/默认值契约；CLI peer spawn 必投递首条消息 |
| PR-P4 | P3 | 结构化遥测契约 | A | `2.1-W3-02` | 最小 perf/telemetry schema |
| PR-X1 | P3 | 冻结池（session_waiting/link_pr/display_video） | X | — | 保持冻结，删旧入口 |

### 4.4 推送·relay（5）

| ID | 级别 | 功能 | 去向 | 2.1 任务 | 说明 |
|---|---|---|---|---|---|
| PS-P1 | P3 | 原生设备注册契约（pushKey/namespace） | P | `2.1-W3-05` | 移动端解锁前置 |
| PS-P2 | P3 | 旧 push_subscriptions/fcm_devices 迁移 | P | `2.1-W3-05` | 迁移或提示重新订阅/重注册 |
| PS-P3 | P3 | ready/completed 仅 Web Push | A | `2.1-W2-03` | outbox 增通知码，可配 |
| PS-P4 | P3 | ServerChan `backgroundOnly` | A | `2.1-W2-03` | notify sink 可选可见性门控 |
| PS-X1 | P3 | 原生移动推送整链（paused） | P | `2.1-W3-05` | 移动端解锁硬前置 |

### 4.5 Web 前端·客户端（18）

| ID | 级别 | 功能 | 去向 | 2.1 任务 | 说明 |
|---|---|---|---|---|---|
| WB-M1 | P2 | Force-stop 返回 501 | N | `2.1-W1-05` + `2.1-W2-04` | hub `kill-turn` → runner 杀 turn PGID |
| **WB-P1** | **P1** | 登录页无账号密码登录/注册 | A | `2.1-W2-04` | 新 Web 接 `/api/v1/auth/*`（端点已有） |
| **WB-P2** | **P1** | 非 claude/dsh/codex 模型/effort/variant 退化 | N+A | `2.1-W1-06` + `2.1-W2-04` | 全 flavor 目录/能力 + runner 探测 + 新 Web |
| **WB-P3** | **P1** | Fork/Rewind UI 入口不可见 | N+A | `2.1-W1-06` + `2.1-W2-04` | capabilities 元数据 + 新 Web 菜单 |
| WB-P4 | P2 | 列表待批准/待回答徽标只对本页有效 | N+A | `2.1-W1-06` + `2.1-W2-04` | 新 Web 直读 `statusSummary` + list_changes reason |
| WB-P5 | P2 | 机器升级进度/pid/lastSpawnError 未投影 | N+A | `2.1-W1-06` + `2.1-W3-01` + `2.1-W2-04` | MachineDto + 升级状态机 |
| WB-P6 | P2 | Codex 计划卡 Implement/Continue 不可见 | N+A | `2.1-W1-06` + `2.1-W2-04` | `capabilities.concurrentClients` + 新 Web |
| WB-P7 | P2 | 客户端持久化/多标签/outbox | A | `2.1-W1-03` + `2.1-W2-04` | IndexedDB/persisted/outbox/leader；影子层退场 |
| WB-P8 | P2 | `?light=1` 未被消费 | A | `2.1-W2-04` | 新 Web 首屏直接走 light 快照 |
| WB-P9 | P2 | 6 个新协议事件未映射 | A | `2.1-W1-01` + `2.1-W2-04` | 全事件消费者契约 + 新 Web 消费 |
| WB-P10 | P2 | `machine-updated` 不发 | N | `2.1-W1-06` | hub `hub.machines.changed` 广播 |
| WB-P11 | P3 | 列表定时消息指示恒 0 | N | `2.1-W2-05` + `2.1-W2-04` | 计入 client_local_id 排期 + 到期事件 |
| WB-P12 | P3 | previewMode/minConversation 被忽略 | N | `2.1-W2-05` + `2.1-W2-04` | timeline 截断元数据 + 首屏补全 |
| WB-P13 | P3 | workspaceRoots 未上报 | N | `2.1-W1-06` + `2.1-W2-04` | runner hello → MachineDto.metadata |
| WB-P14 | P3 | Hub 时钟无样本 | N | `2.1-W1-06` | `X-Berry-Server-Time`/bootstrap `serverTime` |
| WB-P15 | P3 | 导入时间字段错位（importedAt） | N | `2.1-W1-06` | 协议/UI 对齐 |
| WB-P16 | P3 | 搜索/上下文窗口边界 | N | `2.1-W2-05` | 游标定位 + 去重 + 搜索分页 |
| WB-X1 | P3 | 移动端/原型 paused | A | `2.1-W3-04` | 原型随 W0/W3 清理 |

**计数核对**：33 + 32 + 5 + 5 + 18 = **93**；与结论表一致。

---

## 5. 波次调整后的任务与门禁（与 2.1 架构正文同步）

| 波次 | 原任务 | Parity 增补 | 门禁增补 |
|---|---|---|---|
| **Wave 0** | W0-01…05 | **W0-06**（先于 W0-04）；W0-01 增 PTY env 剥离 + 工具门禁执行点；W0-02 增 pinned/条数 retention 与索引 | W0-06 完成、93 项去向入库、删除清单无未打捞契约 |
| **Wave 1** | W1-01…04 | **W1-05**（Runner 能力补齐）、**W1-06**（协议/状态/元数据）；W1-01 全事件消费者契约；W1-02 prompt.wait 投影；W1-03 IndexedDB/outbox/多标签；W1-04 底座支撑 | 4 条后端/runner P1 闭环（steer/原生删/berry flavor/prompt.wait_changed）；每事件有消费者契约；capability/机器元数据齐备；Wasm 仍 ≤480KB |
| **Wave 2** | W2-01…04 | **W2-05**（Hub/Store 语义补齐）；W2-01 CLI-First 吸收旧 MCP 能力；W2-02 目录/标题通道；W2-03 ready/completed 通知；W2-04 Web Parity 100% 清单 | **Web Parity 100% 门禁**（§6 全绿才可删 core-bridge/旧路由/影子层）；CLI-First 覆盖旧 MCP 能力；0 静默 no-op 开关/路由 |
| **Wave 3** | W3-01…04 | **W3-05**（运维/跨平台/移动端前置）；W3-01 Ed25519 验签/rollback/attended；W3-02 遥测/MySQL 存储；W3-04 以 W3-05 为解锁前置 | 主备 hub 故障切换通过；带外 rescue 可用；OTA 验签/回滚演练通过；移动端换核前推送整链与设备注册就绪 |

**新增优先级闭环要求**：7 条 P1 中，`RC-M1`、`RC-M2`、`RC-P1` 在 `W1-05`，`PR-P1` 在 `W1-06`，`WB-P1`、`WB-P2`、`WB-P3` 在 `W2-04`（其中 `WB-P2`/`WB-P3` 依赖 `W1-06`）。**Wave 2 结束时 P1 必须为 0。**

---

## 6. Web Parity 100% 门禁清单（`2.1-W2-04` 验收基线）

> 原则：**旧 Web 能做的事，原生 v1 Web + Rust 必须都能做；旧 Web 已死/已拍板废弃的功能，删除入口并返回 4xx/404，不保留假成功。** 以下每项须有 Playwright/单测断言，全部通过后方可删除 `web/src/core-bridge/`、旧 RouteDef 与 TS 影子层。

| 域 | 验收项（原生 v1 Web，直连 `/api/v1` + `/ws/v1` + `BerryClientWasm`） | 关联 ID |
|---|---|---|
| 登录/账号 | 账号密码登录 + 注册表单（调 `/api/v1/auth/*`），管理员 token 粘贴兜底；Passkey/Telegram 入口删除并标不支持；登出/me 正常 | `WB-P1`、`HB-M4`、`HB-M5` |
| 会话列表 | 待批准/待回答徽标对未打开会话也显示（直读 `statusSummary`）；定时消息徽标/下次时间；`imported X ago`；机器健康条；机器升级进度/上次 spawn 错误；机器上线/离线实时刷新（`machine-updated`/`hub.machines.changed`）；侧栏「浏览工作区」入口 | `WB-P4`、`WB-P11`、`WB-P15`、`RC-M8`、`WB-P5`、`WB-P10`、`WB-P13` |
| 会话内 | 模型/effort/variant 选择器对全部 served flavor 有真实选项；消息菜单 Fork/Rewind 可见可用；Codex 计划卡 Implement/Continue；Force-stop 强杀；Hub 时钟样本；`prompt.wait_changed` 等待原因显示；全部 BerryEvent（含 6 个新事件）消费；`previewMode/minConversation` 行为；搜索/历史消息跳转不丢 | `WB-P2`、`WB-P3`、`WB-P6`、`WB-M1`、`WB-P14`、`PR-P1`、`PR-P2`、`WB-P9`、`WB-P12`、`WB-P16` |
| 新建会话 | worktree/分支选择真正创建（否则不给选项）；Codex Plan 首轮即生效（`collaborationMode`）；Codex Fast/personality；Cursor 非活跃会话可重开（`onDisk` 真探测）；本机导入 OpenCode/Cursor 可用 | `RC-M7`、`RC-P11`、`RC-P2`、`RC-M9`、`HB-P3` |
| 设置/用量 | 所有 legacy 开关真落库并生效（`disablePeerTools` 必须生效）或已删；标题建议/自动标题；Usage 日/agent 图；AgentQuotas；通知设置（ready/completed、ServerChan backgroundOnly）；删除死 UI（Passkey/Telegram/语音/attachedJob/Agent 终端/SQLite 存储/假 db-prune/Hub 升级卡/agentModelConfig/PR awareness/Codex Desktop/TeamPanel/输入翻译） | `HB-P2`、`HB-P5`、`HB-P6`、`HB-M2`、`PS-P3`、`PS-P4`、§3.2 |
| 客户端内核 | IndexedDB 游标缓存（零 `localStorage` 整会话镜像）、`BerryClient` outbox/persisted state 导出、多标签 leader（Web Locks）、单游标时间线、`light=1` 首屏、旧 TS 影子层（`message-window-store`/`reducerTimeline`/`useSSE` 兜底/`sendOutbox` 影子）退场、Wasm gzip ≤480KB | `WB-P7`、`WB-P8`、`2.1-W1-03` |
| 删除条件 | `core-bridge` 178 条 `RouteDef` 清零；`routes-degrade.ts` 删除；`web/` RFC-001 归零；翻译壳 ≤2K LOC；Playwright 旧功能回归矩阵全绿 | `P6`、`W2-04` |

> 旧 Web 现已可见但未打通的「静默无效」项（各开/关按钮假成功等）同样按本表处理：**要么真生效，要么删**，禁止留 200 no-op。

---

## 7. 待拍板 / 冲突提醒（W0–W1 前需 owner 确认）

1. **`berry` flavor vs `berry` CLI**（`RC-M1`）：旧 Berry Agent（`berry acp`）与新 2.1 薄壳 `berry` CLI 同名不同物。二选一：恢复旧 flavor（隔离 dataDir）并在文档区分，或退役 flavor + 旧会话迁移映射；不论哪种，不得让用户看到 `agent_unsupported`。
2. **消息级删除的原生语义**（`RC-M2`）：在 `epoch_cuts` + `seedHistory` 统一删/叉/退框架里定案「`delete_native_messages` 协议」还是「删除即失效原生 session、下轮重建」；Claude/DSH 至少支持，其他 flavor 显示「仅删界面记录」。
3. **CLI-First 的能力发现**（`RC-M3`/`RC-M5`/`RC-L1`）：删 MCP 胶水后，agent 如何知道 `berry` CLI 与工具存在？需在 `W2-01` 明确 per-flavor 注入（Claude `--append-system-prompt`、Codex `developerInstructions`、Cursor rules overlay、Pi extension、ACP instructions）与 `PATH`/ToolTransport 可达性；先验证 Cursor 是否仍忽略 `session/new mcpServers`。
4. **Web 范围界定**：本 addendum 以「旧 Web 已上线功能」为基线（旧 Web 是当前产品前端）；`web-next/` 原型、Android/iOS 旧壳不属于 2.1 Parity 目标，不据此扩 scope。
5. **`W0-04` 删除顺序**：`2.1-W0-06` 必须先合入；尤其 `deploy/rescue/`、`ota-public.pem`、`flavors.ts` 能力表、queuedWait 原因集、`worktreeEnv` 名、cursor store 布局与 `shared/` 移动契约，删前校验清单逐项签字。
6. **Wasm 480KB 与持久化**：`WB-P7` 的 IndexedDB/outbox/多标签进入 `W1-03` 后必须实测预算；用删除旧 TS 影子层与 `event-ser` 关闭的收益对冲。
7. **文档冲突清理**：`rust/deploy/README.md:100`、`AGENTS.md:145`、`docs/guide/session-jobs.md`、`flavors.rs:14-16` 注释、D3 升级默认模式四处表述，随对应任务一并核实修正（不改生产行为）。

---

*本 addendum 与 93 项全量去向表随 `berry-2.1-architecture.md` 一起为 2.1 计划真源；审计原始报告见 `~/code/test/文档/技术调研/Berry-Rust重构未移植功能清单-2026-12-30.md`（快照 `51651596`）。*
