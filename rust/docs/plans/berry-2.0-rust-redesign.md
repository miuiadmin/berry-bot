# Berry 2.0 架构计划 · Rust 架构重做方案（2026-12-29）

> 定位：在 Rust 栈上**重做内核架构**，不是继续给现有实现打补丁；目标是更简洁、更强大、更复用、更优雅的实现——统一 Berry MCP、稳定对话、BerryEvent 事件、统一链路、数据库、性能、Agent 基座、插件化、模块化。
> 配套宪法与基建：[`../architecture-constitution.md`](../architecture-constitution.md)（12 条黄金准则 + 三层强制核验）、[`../pitfalls.md`](../pitfalls.md)（452 提交避坑反推）、[`../development.md`](../development.md)（Worktree 并行与 SOP）、[`berry-2.0-architecture-plan.md`](berry-2.0-architecture-plan.md)（现役止血清单 W0–W7）。
> 基线：`berry-bot` `rust-rewrite` `c2666813`（2026-12-29 23:00）；已吸收 2026-12-29 晚间架构审查的全部修正（增量 Effect、Checkpoint、连接握手状态机、`drain-then-upgrade`、Web 四层影子状态退场、务实 Crate 粒度、Runner 零 C 依赖出站 Spool）。
>
> **★2026-12-30 审计修订（完整报告：[`berry-2.0-plan-audit-2026-12-30.md`](berry-2.0-plan-audit-2026-12-30.md)；审计锚点 `0864e23a`，复核 `40264a2f`）**：
> - **实现状态**：`berry-domain`/`fold_delta` 尚无生产调用方（仅 testkit/测试）；`SessionCheckpoint` 仅 turn+content_revision，`rebuild_session_state` 仍全 epoch 扫描且无生产调用；无 outbox 表（迁移止于 0035）；即时用户 prompt 不进事件日志；Handshake FSM 只写不读（无 `ReconcilingTurns`、`HelloAcked` 不可达、`Closed` 无法重连）；`/snapshot`+`/timeline` 无统一读事务；MCP 网关有 **P0 fail-open**（自报 header/审批、bot-tools、未 scope），仅 8/14 Hub 工具且与 runner 注册表 schema/route 分歧；light snapshot 仅 opt-in 无字节上限未被 Web 使用，`?core=` 实现为 `rust|on|old|off`；wasm pkg 4.80MB/0.95MB 陈旧且超 D10；适配器目录化已于 `2feb1188` 落地但 acp/codex/claude/pi 仍 6006/5350/3540/2001 行、kit 为 17 行 re-export、无共享帧解码器。
> - **设计/决策冲突**：D3 的 `drain-then-upgrade` 默认与对话不稳复盘 §9.1 owner 决策「默认 idle-only」冲突，需裁决；`A1–A6` 与宪法 L1 门禁编号同名，决策改称 **DEC-A1..A6**；D1 Telegram 与 12-28 记录矛盾；D8 DB 错误仍 seq gap；D9 停写 outbox 与 `load_outbox` 矛盾；D10 预算待重定；D11/0033 回滚对账未做、`call_id` 加宽应占 **0036**；§12.5 退场清单漏 `sessionLastSeen.ts`/`sendOutbox` 等 live 路径。
> - **规格偏差**：`event_id` 是 per-session 唯一（非全局）；`PromptQueued`/`PromptConsumed` 无 `turn_id`（attempt 仅在部分事件/ErrorRetry）；`serde(other)` 仅 3 个枚举、整批解码失败仍拒、`schema_version` 未持久化、`source_seq` 未去重；MCP 工具清单 17（14 Hub + 3 Local），`session_waiting` 已砍；`UsageRecord::merge_update` cost-only 清零 token，`StateChange::ToolUpdated` 无 record。
> - **缺失章节**：安全/隐私/威胁模型（prompt-injection/外泄/通知脱敏/限流/撤销）、DR（单机未加密无异地/空主机/runbook 对齐）、容量 §6.3 任务、时钟偏斜/NTP、可观测 SLO/metrics、供应链（cargo-audit 阻断/Action pin/SBOM/Ed25519）、Relay 成本预算/熔断、CLI 版本探测与 ACP v2 watch、真实 CLI 抓包刷新 owner、queue lease/HA 声明（单活 hub 或补 fencing）。
> - 执行前按 Master Backlog「2026-12-30 审计修订与证据缺口」A-01..A-17 与审计 §5.3 修订本文；本文件不再是“已完成证据”。

---

## 0. 一句话

**一个事件真相、一个增量 domain 核、一条有界统一链路、一套声明式注册表、三层强制核验。**
核心不变量与 12 条黄金准则已固化为仓库宪法 [`../architecture-constitution.md`](../architecture-constitution.md) 并由 `rust/scripts/check-architecture.sh` 机械守门。

**命名与务实边界（2026-12-29 审查定案）**：
- **对外产品/架构名**称 **Berry Agent Runtime**；
- **代码内部符号、协议前缀、环境变量、脚本**（`berry-runner`、`/ws/v1/runner`、`runner.*`、`BERRY_RUNNER_*`、`deploy-runner.sh`）**保持稳定不强推全栈改名**，避免在高速演进期引入全链路双别名噪音与双分支回归。

---

## 1. 设计宪法（摘要，全文见 [`architecture-constitution.md`](../architecture-constitution.md)）

1. **事实分层与单一真源（G1）**：明确区分两类权威事实——
   - **事件事实**（对话内容、工具执行、思考、回合起止、权限/提问、用量）：唯一真相是 `session_events` 追加日志；
   - **控制面与用户意图事实**（命令幂等账本 `commands`、队列租约、`outbox`、用户读态 `session_read_state`、会话元数据/pin/归档、`seedHistory`、定时任务、Bot 配置、模型目录）：以各自权威 CRUD 表为准，**不伪装成事件日志**，内存绝不私藏第二套权威状态。
2. **代数类型封死非法态 + 增量纯核（G2 / G5）**：用 Rust `enum` 让 `status="running"` 与 `outcome="completed"` 共存这类非法态不可编译；`berry-domain` 输出细粒度 **`DomainEffects` / `StatePatch`**（而非整包深克隆 `SessionState`），同时支持 Hub SQL 增量落库与 Client-Core/Wasm 增量 UI 订阅。
3. **显式状态机替代超时，热路径零业务副作用（G3 / G4）**：补齐**回合活动轴状态机**与**连接交接状态机**（`Connecting → HelloAcked → ReconcilingTurns → DrainingSpool → Ready`）；WS/Ingest 读循环零业务副作用、零阻塞 await、有界单写任务，bot 摘要/推送/告警/resync 物理隔离。
4. **单账本裁决与顺序无关（G7）**：入站命令权威账本唯一归属 Hub；Runner 本地保持**零 C 依赖**，只做**出站事件 `events.jsonl` spool** + **已执行 `command_id/turn_id` 去重表**，禁止在 Runner 本地建会自主重放旧命令的第二套入站持久化队列。
5. **声明式单一注册表 + 安全默认 Fail-Closed（G6 / G9）**：工具与鉴权统一进 `berry-mcp`（仅区分执行位点 `Hub` / `Local`）；权限/提问/计划审批归为独立 **Interaction Protocol**（native-first），不与普通 MCP 工具混为一谈；always-allow 只记精确展示且规范化后的非敏感请求。
6. **轻快照 + Checkpoint + Web 影子状态退场（G5 / G10）**：`/snapshot` 瘦身为 < 50 KB 轻状态头；大内容外置 blob；投影重建走 **Checkpoint + 增量 replay**（兼容流裁剪与百万 seq 大会话）；明确 `message-window-store.ts` 与 `reducerTimeline.ts` 的退场路径。
7. **务实模块化 + 两阶段原子运维（G11 / G12）**：先拆 2,000–6,000 行巨石文件为 crate 内清晰子目录，只拆真正跨端复用的 `berry-domain` 与 `berry-mcp`（不盲拆 18 个碎 crate）；部署两阶段原子校验；Runner 升级补齐 **`drain-then-upgrade`**。

---

## 2. 目标架构总览

```text
 前端壳（web/ 旧 React、Android、iOS）—— 只做 UI 与平台 I/O
        │  wasm-bindgen / UniFFI
 berry-client-core —— 唯一 BerryClient
   传输(REST/WS/SSE 可注入) · 重连退避/心跳 · 订阅与游标 · 快照/resync
   · 持久 outbox · storage trait · 由共享 reducer 派生的规范视图/selectors
        │  光标协议：snapshot(epoch,seq) + subscribe(since) + command(idempotencyKey)
        ▼
 berry-hub —— 薄组合层（axum 路由只做协议适配，业务在 service）
   auth/namespace · query API · command API · MCP Gateway
   · WS/SSE 传输/重放 · dispatcher · reconciler · notify/push/relay/tasks/workflows
        ├─ berry-protocol    wire 契约 / BerryEvent / ID / schema / capabilities / errors
        ├─ berry-domain      纯状态机与 reducer（全部语义，一份代码）
        ├─ berry-mcp         工具注册表 / 能力策略 / MCP JSON-RPC 网关 / bridge 协议
        └─ berry-store       MySQL：事件日志 · 命令账本 · outbox · 可重建投影 · 迁移/重建
        │  Runner WS（有界单写任务 / 批量 ack / lease / drain-then-upgrade）
        ▼
 berry-runner —— Berry Agent Runtime（Agent 宿主，保持零 C 依赖）
   SessionDriver（回合活动轴状态机/围栏）· 出站 durable spool(jsonl) + 已执行去重表 · MCP bridge
        ├─ src/kit/          AgentAdapter/AgentSession trait、进程监管、流合并、一致性测试
        ├─ src/adapters/     claude / codex / acp(DSH/Copilot) / pi（crate 内模块化子目录，共享解析）
        └─ berry-mcp bridge  stdio + loopback HTTP（强制 per-turn bearer）同一注册表

 berry-importer —— 复用 src/adapters 共享原生帧解码（不再维护平行解析器）
 berry-testkit（dev）: fake clock/transport/storage/agent、真实抓包夹具回放、故障注入
 berry-probe / berry-e2e 保留
```

**Hub 核心外围子系统契约（此前遗漏，2.0 必须纳入同一边界）**：
- **Bot / SessionTask / Workflow**：所有触发 prompt 的路径必须统一写入同一个 `commands` / `Prompt` 账本并遵守相同 `idempotency_key` 与排队/抢占仲裁规则，不再各写一套私下派发逻辑。
- **Model Catalog / Relay**：作为独立无状态/版本化配置服务层挂载；Hub graceful shutdown 时对在途 LLM relay 流执行显式 drain 窗口并标明中止原因。
- **Terminal PTY**：定义为 Runner 的独立 `terminal.*` 子协议（隔离于 `BerryEvent` 回合状态机，不污染对话未读和回合生命周期）。
- **MCP 异步审批与 CLI 硬超时**：凡需要人工审批的 Hub MCP 工具（如 `spawn_peer`），当底层 CLI 有 60–120s 硬超时限制时，采用“创建挂起审批单 + turn phase 切入 `awaiting_approval`（暂停 stall-watch）+ 审批后回调/续跑”机制，绝不在 HTTP tool call 里盲目长挂直到 CLI 超时报错。

**Web 端四层影子状态退场路径（Wave 5 硬要求）**：
1. **现状**：`berry-client-wasm` → `core-bridge`（24K 行）→ `useSSE` + React Query → `message-window-store.ts`（4.6K 行 + IndexedDB）→ `reducerTimeline.ts`（1.2K 行）→ `SessionChat.tsx`。
2. **退场步骤**：
   - Step 1：`/snapshot` 瘦身为 < 50 KB 轻状态头，时间线按页走单游标 `/timeline`；
   - Step 2：把窗口裁剪、stream 合并、subagent 归属、工具卡片折叠迁入 `berry-domain` / `berry-client-core` 增量视图（带结构共享 selector）；
   - Step 3：下线 `reducerTimeline.ts` 与 `message-window-store.ts` 的二次归约与 pinned 缓存，`web/` 仅保留轻量展示适配和 IndexedDB 只读快开缓存（且以游标版本号严格校验失效）。

**升级与回滚硬补齐**：
- **Runner 并发宿主机升级**：在 `idle` 与 `forced/resume` 之间新增 **`drain-then-upgrade`**（Hub 置机器为 `draining`，停派新 turn、新 prompt 暂存队列，等在途 turn 结束立即换盘重启）。
- **双向回滚窗口**：每个涉及新表/新格式的 Wave 必须定义 `Expand（双写旧表+新表）→ Verify → Switch Read → Contract（下个发布窗口才停旧写）`，确保“回滚只换二进制不碰库”在数据层真正成立。
- **百万 seq 大会话**：`session_events` 配合周期性 **Checkpoint 基线** 落盘；投影重建与历史冷迁基于最近 Checkpoint + 增量 replay，保证大历史会话 O(增量) 恢复。

**模块归属（硬边界）**

| 模块 | 拥有 | 绝不接触 |
|---|---|---|
| `berry-protocol` | 事件信封、DTO、ID 类型、错误码、能力位、schema/JSON/golden | I/O、tokio、sqlx、axum、rusqlite |
| `berry-domain`（新） | 增量纯状态机 `fold_delta -> DomainEffects / StatePatch`、代数类型不变量、派生视图语义 | 网络、数据库、时间读取（时间由参数传入） |
| `berry-store` | MySQL 表/迁移、事件追加/去重/游标/epoch、Checkpoint、账本、outbox、增量投影与重建 | HTTP/WS、业务路由 |
| `berry-mcp`（新） | `ToolSpec` 注册表、能力集合、审批注解、JSON-RPC 网关/bridge 协议、`ToolBackend` trait | 直接写 hub SQL；工具逻辑调 service |
| `berry-hub` | 鉴权/namespace、应用服务、路由适配、调度/对账、通知/推送/中转/任务/Bot/Workflow 组合 | 在内存里私藏权威状态；业务规则不在路由里重复 |
| `berry-runner`（`src/kit/` + `src/adapters/`） | Berry Agent Runtime 宿主：每会话驱动、回合活动轴、出站 jsonl spool + 已执行去重、进程监管、4 适配器子目录（Claude/Codex/ACP/Pi）、MCP 薄 bridge | hub 表、前端逻辑、`sqlx`/`rusqlite`（保持零 C 依赖）、私建入站重放队列 |
| `berry-client-core` | 唯一客户端内核：传输/存储/时钟 trait、订阅游标、轻快照/resync、outbox、增量规范视图 | UI 渲染、平台生命周期 |
| `berry-client-wasm`/`uniffi` | 薄绑定 | 第二套传输/重连/状态机 |
| `berry-testkit`（dev） | 确定性测试基座（假时钟/传输/存储/agent）、真实协议抓包夹具回放、故障注入 | 生产依赖 |

**约束**：共享文件（protocol、migrations、domain、client-core state）同一天只允许一条线改；Hub 路由只有协议适配，不允许在 handler 里堆业务状态；配置文件由入口一次性读取为类型化 `Config`，禁止模块内散落读 env。

---

## 3. BerryEvent 与统一事件模型

### 3.1 信封（v1 加法演进，字段只增不改）

```text
BerryEvent {
  event_id          // 全局唯一；重放幂等键
  schema_version    // 事件 payload 版本（不是 API 版本）
  session_id, epoch, seq        // hub 唯一分配；seq 在 epoch 内严格递增
  event_type        // 单注册表（event_class）+ payload 变体
  payload           // 类型化；未知字段保留、未知枚举 serde(other) 兜底
  turn_id?, prompt_id?, client_message_id?     // 生命周期围栏与因果
  causation_id?, correlation_id?               // 链路/重试/命令回执关联
  source { kind: hub|agent_runtime|agent|client, instance_id, agent_id? }
  origin_ts?, accepted_ts                      // 原发时间 vs hub 接收时间
  stream?           // 增量流身份（message/thinking/tool）
}
```

规则：
- hub 是 `epoch/seq` 的唯一分配者；Agent Runtime 只能带 `event_id`/本端 `source_seq` 上报，去重由 hub 做。
- 大内容（图片/base64/长输出）走 blob 引用或截断+可拉取，不进事件主表；单条大小上限与超限可观测。
- `event_class` 是内容/工具/思考/notice/控制/运维分类的唯一真源，store SQL、时间线、未读、旧 web 投影全部从它派生。
- 事件分类、ID 生成、`entity_id`/provenance、typed usage/error 集中在 protocol，不在适配器和壳里各写一套。

### 3.2 增量纯核（`berry-domain`）

- `berry-domain` 导出细粒度增量函数：`fold_delta(slice, &BerryEvent) -> DomainEffects / StatePatch`——Hub 端直接翻译为定向 SQL 增量写（单行 `session_tool_records`/`messages`/`sessions` 热列/`outbox`，绝不整包反序列化重写 `session_state`），Client-Core / Wasm 端结构共享并局部通知订阅者（消除 `k2k3-1` 整会话深克隆）。
- hub 投影、store 重建、client-core 状态、wasm 视图共用同一份纯语义代码；旧 web 桥只做薄适配。
- golden trace：同一串真实录制事件序列（含重复/乱序/迟到/重连/epoch reset/升级）在 hub projection、client-core、wasm 得到相同终态/phase/未读/时间线行。
- store 提供基于 **最近 Checkpoint 基线 + 增量 replay** 的 `rebuild` 对账校验（兼容流裁剪与百万 seq 大会话）。

### 3.3 统一 Notice / 状态变化模型（2026-12-30 新增，W5-6）

> 完整设计、缺口证据、schema、注册表、场景验收与实施任务见 [`berry-2.0-unified-events-and-status.md`](berry-2.0-unified-events-and-status.md)。本节只钉总纲不变量。

- **三块合一**：类型化 `BerryEvent` 是唯一持久事实；`berry-domain` 从任意来源事件纯派生：
  1. **`NoticeRecord`**：统一通知/时间线/未读/外发记录（稳定 `noticeId`、registry `code`、lifecycle、model/links/data/i18n/公开投影）；
  2. **`SessionStatus`**：统一会话状态读模型（活动/phase、目标进度、任务完成数、后台任务/等待、子代理/工作流、等待处理、活跃通知与摘要行 `summary.line`）——**聚合状态是纯派生，不新增持久事件**；顶部摘要条+弹出面板、会话列表 spinner/tooltip、移动端共用。
- **一个注册表**：`berry-protocol::notice_codes` 是 code 的 family/topic/severity/lifecycle/inTranscript/通道/去重/i18n/敏感级/来源事件的唯一元数据源；`event_class` 只管内容/工具/思考分类（D8 改为 payload-aware）。
- **一个 planner**：`NotificationPlanner` 是唯一路由策略；transcript/inline/toast/Web Push/Webhook/Telegram/ServerChan/Bot/audit 全走它；事件事务内写 outbox（`notice_outbox/notification_deliveries/notification_state/notice_acks`，迁移 0038+），worker 异步重试；持久去重/冷却；`spool replay` 不外发、live 事件照常一次（不能按 `Origin::Replay` 一刀切）。
- **状态变化必须有事件**：新增 `session.model.changed`（`ModelTransitionRecord`: from/to `ModelRefRecord`、switchId、phase、cause、reason、triggerErrorId，错误驱动切换文案 `Model {from} failed: {kind} (HTTP {status}) — switched from {from} to {to}` 与错误终态合并为一条行）、`agent.status.changed`、typed `ErrorRecord`/分类器 v2（504→`gateway_timeout` 等）、compaction/rate-limit/title/turn-end 扩展；手动切模型/PATCH/标题、spawn fallback、Codex reroute、Claude fallback、DSH selection、智能体退出全部落事件；错误链/切换/压缩互链由 `errorChainId`/`switchId`/`noticeId` 保证。
- **对外文案铁律**：NoticeRecord/外发只暴露模型显示名/错误类/HTTP 状态等公开字段，不含 `source_id/gateway/provider` 内部源、原始 provider body 或号池/渠道信息；脱敏在构建与 planner 双点。
- **已拍板**：事件+派生Record+Outbox；暂不做 Berry 运行时自动回退；错误+切换合并一条终态行；上下文 80/95/100% + 跳变提示（100% 不自动压缩）；顶部为信息丰富的一行摘要（目标 x/y、任务 x/y、后台/等待/子代理/工作流等）+ 弹出面板；失败/等待推送、成功静默；手动切模型/标题 toast/状态不进转录；后台计数只数通用任务并与 subagent/workflow 镜像去重。

---

## 4. 对话稳定：Prompt / Turn / Queue 单一状态机

### 4.1 实体与状态

- **Prompt（命令账本里的持久意图）**：`id, session_id, client_message_id, idempotency_key, content, state, attempt, lease_owner, lease_until, next_attempt_at, created/updated`。
  `state: queued → dispatched → accepted → running → terminal{completed|failed|cancelled|rejected|interrupted}`（取消/失败保留终态与原因）。
- **Turn（hub 派发时分配）**：`turn_id, prompt_id, attempt, state + phase + terminal{reason, code}?`；
  `running.phase: thinking | generating_text | tool_running | awaiting_approval | awaiting_answer | retrying | compacting | background_working`。
- 所有 `prompt.*`/`turn.*`/`command.*` 事件带 `turn_id`/`attempt`；迟到或旧 attempt 的事件被 reducer 围栏丢弃并计数，不改终态。
- **终态幂等**：同一 turn 第一次合法 terminal 生效，其余只记录/忽略；**不允许任何定时器直接裁决终态**——超时只产生 notice/alert/取消指令。

### 4.2 队列与派发闭环

- 队列行状态与 lease 在 DB，可重建；dispatcher 按 lease/fencing 认领，`accepted` 回执后才算 dispatched，`turn.started` 才 invoked。
- 离线/升级窗口 prompt 接受为 durable queue（202 `{state:"queued"}`），Agent Runtime 回来 hello 后按 turn/prompt 去重派发；不 `take_back` 在途。
- 30s reconciler 覆盖：崩溃窗口、过期 lease、卡死 pending、Agent Runtime 消失后的未配对 turn、离线窗口；语义按 phase/可见进展，不误杀真实长回合与后台。
- 取消：命令带目标 `turn_id`，Agent Runtime 只取消匹配回合并回 receipt；已终态则返回权威终态；取消/超时清理 waiter/工具/进程组并落终态。
- 运维动作（升级/重启/踢连接）有 busy gate：活跃回合、pending prompt、后台任务、spool/outbox 未排空；自动升级默认 idle；forced/resume 是显式管理员动作，resume 保存被切 prompt 按新 build 重发；优雅 drain 不 `process::exit`。

### 4.3 适配器生命周期（Claude/Codex/DSH/Pi 共用规范）

- 回合开始：hub 派发 → Agent Runtime 接受并登记 → adapter 启动/resume → 首个原生信号/响应确认 → 发 phase；
- 实时内容：delta/settled 归一、去重与合批；缺帧可由快照兜住；
- 回合结束：**adapter 的明确终态信号**（Claude `result` 且不是进程退出；Codex `turn/completed`；DSH `turn/end{reason}`+prompt 结算；Pi 结束消息）→ 映射统一 reason；空 result/后台/重试/压缩按显式 phase 处理；后台任务/子代理/工作流独立活动轴，不误杀；
- 原生 resume/seedHistory 生命周期显式（clear/delete/truncate/rewind 清 seed 与 native id）；
- 每个适配器有同一套一致性场景夹具；**语义靠测试钉住，不靠分支补丁**。

---

## 5. 统一链路（写入与事件投递）

**命令链**：HTTP/WS/MCP → 鉴权/能力 → 幂等账本（同 key 同义返回同收据，异义 409）→ 应用服务 → 单事务写事件+outbox → 返回收据/状态。

**事件/回合链**：
1. **入站命令权威账本唯一归属 Hub**（`commands` + `lease`）；Runner 收到命令后仅查本地**已执行 `command_id/turn_id` 去重表**防重复执行，绝不自建第二套会重启自主重放的入站持久化队列；
2. adapter 产出的规范化事件先写入本地**零 C 依赖出站 durable spool（`events.jsonl`）**，按事件生成序以有界小批（20–50ms / 最多 64 条 / 字节上限保护）随 ack 上送 hub；
3. hub ingest：校验信封/权限/大小 → 去重（event_id/`source_seq`）→ 单事务 [分配 `(epoch,seq)`、追加事件、按 `berry-domain` 增量 patch 更新投影与热列、写 outbox、审计] → commit 后才回 ack；**热路径读循环零业务副作用、零阻塞 await**；
4. hub 广播：先落库再通知；WS 订阅从游标 `(epoch,seq)` 从日志重放再转实时；SSE 同契约；内存 ring 只是优化，慢消费者丢包发 `snapshot_required`/resync；所有缓存/查询层收同一 gap 信号；
5. outbox 异步发通知/推送/bot 摘要/任务调度/排队派发/Web Push，按 outbox id 幂等、退避重试、状态可查，单条异常/panic 物理隔离绝不打断主连接；**通知投递具体表/重试/去重/公开投影见 [`berry-2.0-unified-events-and-status.md`](berry-2.0-unified-events-and-status.md) §4.6**（`notice_outbox/notification_deliveries/notification_state/notice_acks`，0038+）；`NoticeRecord`/`SessionStatus` 派生与 `session.model.changed`/`agent.status.changed` 等事件由同一事务内 domain fold 产生；
6. Runner 只删被 ack 的出站 spool 行；断连按连接交接状态机（`Connecting → HelloAcked → ReconcilingTurns → DrainingSpool → Ready`）重放；终态事件永不淘汰。

**单事务/一致快照**：一个 HTTP 响应不等于一致快照；snapshot/timeline 读在**同一短读事务**里物化（或等价的一致性读），不在事务里 await 网络/Agent Runtime；跨表权限在出口复核。事件批次一事务完成，避免逐事件提交。

---

## 6. 读模型、同步、数据库与性能

### 6.1 读/同步协议（比旧 v2.0 计划更简）

不再引入独立的 `timeline/query + rowHash + 不透明句柄 + sync/check + preview` 五套机制；用事件游标统一收口：

- **轻快照**：`GET /api/v1/sessions/{id}/snapshot` 返回单读事务下的**轻状态头（目标 < 50 KB）**：session DTO + 权威活跃回合/挂起交互/轻量摘要 + `cursor(epoch,seq)` + `lastEventAt`；**严禁把 200 条历史工具全量或完整时间线塞进 `/snapshot`**（消除 1.79 MB 首屏下载与手机 1.4–5s 卡顿）。
- **时间线分页**：`GET /api/v1/sessions/{id}/timeline?before=&after=&limit=` 单游标独立拉取首屏与翻页，与 `/snapshot` 解耦并行；行携带 `seq`，客户端按 `berry-domain` 增量维护；无第二套 seq、永久禁止 `BEFORE_ANY_SEQ`。
- **增量**：`subscribe(session, since=epoch:seq)`（WS，SSE 兜底）从事件日志重放 `seq>c` 再转实时；返回批次带 `nextCursor`/`hasMore`；客户端按序应用并原子推进游标。
- **重置**：epoch 不符/游标过旧/日志裁剪 → hub 明确 `reset{reason}` + 新快照；客户端作废旧基线、广播 reset（React Query/旧窗口/未读/outbox 一起），不是只在内部静默重拉。
- **判等/省字节**：`unchanged` 就是头部游标相等（可批量 `POST /api/v1/sessions/sync {items:[{id,cursor}]}` 供列表/预览用，先不实现复杂 patch）；只有实测证明收益才加预览批/差量。
- **时间线**：`GET /api/v1/sessions/{id}/timeline?before=&after=&limit=` 单游标跨消息/工具/思考/notice；页读取同事务；行携带 `seq`，客户端按事件 reducer 增量维护；不再有第二套 seq 或 `BEFORE_ANY_SEQ`。
- **已读**：读态是内容游标（权威不透明版本 + CAS）；未读由内容事件派生；快照/列表/预览不得伪造版本或推进已读。
- **写入**：`clientMessageId`/幂等键 + outbox 持久意图；重试同 key；不确定状态可查；本地乐观行按 `localId/clientMessageId` 对账。

### 6.2 数据库表（MySQL 8）

- **源表**：`session_events`（追加；唯一 `event_id`；索引 `(session_id,epoch,seq)`、`(turn_id)`、`(event_type, ts)`）、`commands`（幂等账本 + 收据）、`outbox`、`sessions`（身份与快照热列，版本化）、`session_read_state`、配置/用户/机器/设备等。
- **派生/可重建**：`messages`、`session_tool_records`、`session_state`（或拆 `turns`/`goals`/`plans`/... 小表）、unread 计数/列表索引、搜索索引、队列索引（从命令账本派生）、告警/审计视图。写入都从 reducer 增量在同事务落库；`rebuild` 对账。
- **blob**：文件/大媒体只存引用，不放事件/投影；上传与权限分离。
- **性能与可观测**：
  - 预算：**`live_ingest_lag` p99 < 1s**（必须与断连补发的 `replay_lag` 拆开度量与告警，消灭 spool 重放导致的 188s 假滞后告警）；`last content → turn.ended` p95 ≤ 2s；`ended → UI 清 loading` ≤ 2s；任何 2xx prompt ≤ 15s 有可见状态；轻 `/snapshot` 体积 < 50 KB；每事件内存/分配受控。
  - 手段：事件批量事务、Runner 出站 spool 批量 ack、Drop-safe 流合并、单飞/版本化缓存、覆盖索引、消除 N+1、有界通道/背压、wasm 增量视图不深克隆整会话；`model_catalog_http` 机器探测加短超时（≤ 5s）+ 上次成功缓存降级，单机探测失败不影响列表。
  - 一键 SLA 巡检：新增 `rust/deploy/scripts/hub-sla.py`（与 Web 侧 `web-ux.py` 配套），直接输出当日 6 项 SLA 达标率与慢查询 EXPLAIN。
- **迁移**：只增不改、编号唯一、部署按 SHA-384 checksum 对账；每个改表 Wave 必须定义 `Expand（双写）→ Verify → Switch Read → Contract（下个窗口清理）`，确保回滚只换二进制不碰库数据不丢不错。

### 6.3 清理、容量治理与灾备（DR）

- **全表容量上限与自动裁剪**：
  - `session_events`：内容/终态永久保留或配合 Checkpoint 冷迁，已结算中间 delta 与过期旧 epoch 按有界批裁剪；
  - `blobs`（工具/助手图片及上传文件）：引用计数 + 孤儿 TTL 清理 + 磁盘硬上限告警（80% WARN / 90% 停止写入非关键附件）；
  - `telemetry_events`、`model_call_audit`、`commands`、`outbox`：按天分批保留窗口（如 14d/30d）定期有界清理，绝不在 Hub 启动时做全表 prune 风暴。
- **灾备（DR）目标与演练**：RPO ≤ 24h（每晚 MySQL 备份 + 校验），RTO ≤ 30 min；补齐《空库还原 + 重连 Runner 恢复 runbook》，并每季度在隔离实例做一次真还原校验。

---

## 7. Agent 基座与模块化（务实边界）

- **`berry-runner/src/kit/`**（crate 内公共基座，保持零 C 依赖，不盲拆 18 个碎 crate）：
  - `AgentAdapter` trait：`capabilities / prepare / spawn|resume / send_prompt / cancel / respond_permission / respond_question / respond_plan / shutdown`；事件流出 `AgentOutput`（规范化事件 + 交互控制请求）。
  - `AgentSessionDriver`：每会话串行 inbox，持有代数类型 `TurnLifecycle` + 活动轴（主模型流 / 后台任务 / 挂起交互），终态幂等，无业务定时器。
  - **出站 Spool + 去重表**：零 C 依赖本地 `events.jsonl` 出站缓冲（按事件生成序发送、ack 截断、delta 优先淘汰、终态永不丢）+ 轻量本地已执行 `command_id/turn_id` 去重表（入站权威账本唯一归属 Hub）。
  - 进程监管：进程组、cwd/env 净化、有界 stdout/stderr、graceful stop、Drop-safe 流合并、统一结构化错误分类、usage 归一、seedHistory 清理。
  - 一致性测试套件：同一组**真实抓包夹具**（首 token/中文/工具/权限/提问/取消/失败/重试/压缩/后台/断连重连/升级）跑全部 4 适配器。
- **内置适配器子目录与外部扩展**：
  - `berry-runner/src/adapters/{claude,codex,acp,pi}/`（按职责拆小文件，受 `architecture-limits.json` 棘轮约束），其中 `acp/` 数据驱动 DSH/Copilot/generic 等 flavor；**抽共享原生帧解码器供 `berry-importer` 复用**。
  - `AgentRegistry`：flavor → manifest（能力、模型启动、审批策略、注入 profile）；hub/client 不写 flavor 分支。
  - 外部/第三方 agent（后续按需）：子进程说版本化 JSON-RPC 协议，不做动态库 ABI。

---

## 8. 统一 Berry MCP

- **一个 crate `berry-mcp`**：
  - `ToolSpec { name, description, input_schema, output_schema, annotations(readOnly/destructive/idempotent/openWorld), required_capabilities, backend }`；
  - 一个注册表同时服务 stdio（Claude/Codex/ACP）和 loopback HTTP（Pi），`tools/list` 按调用者能力生成，`structuredContent`/分页/进度/取消；
  - 同一名字一个 schema 一个语义，测试钉死。
- **能力模型**：hub 按**会话**签发细粒度 capability token（`self.read/title/notify/waiting/tasks`, `peer.read/message/spawn/answer`, `bot.ledger/schedule`, `files`, `search`, `session.ops`, `goal/mode`, …），取代 session-tools/bot-tools 二元拆分；hub 在每工具/网关校验；namespace 钉死、跨 owner 一律 404 不泄露。
- **一个网关，业务一份**：hub 暴露统一 MCP JSON-RPC 网关（`/api/v1/mcp`，HTTP/WS streamable），工具直接调 hub 应用服务/domain，不每个工具再写一条平行 REST 路由；客户端 UI 仍用普通 REST（同一 service 层）。Agent Runtime bridge 是薄传输：转发 + 本地工具（skill_lookup/display_image 等，本地策略/敏感路径限制）。
- **全 agent 同款注入**：所有 flavor 拿到同一注册表与能力集（按会话类型）；flavor 只差传输绑定与原生标题通道。统一 env：`BERRY_API_URL/BERRY_SESSION_ID/BERRY_SESSION_TOKEN/BERRY_CAPABILITIES/...`。
- **审批策略单一来源**：annotations + capability policy → auto/prompt；spawn/destructive 等 **hub 强制审批**（不能只靠各 agent 客户端）；ask_user 仅无原生提问的 flavor 兜底且永不自动放行；权限/提问/计划执行保持 native broker。
- **工具目录按需**：P0 已有/收口（change_title、notify、list/inspect/ping/spawn_peer、session_job/session_task、skill_lookup、display_image）；P1（session_waiting、search、read_session/goal、list_machines、display_media、structuredContent/pagination/progress）；P2（session_ops、set_mode/model、queue_control、bot_attention、plan_respond；workflow_control 等 hub 编排 API）；旧清单按真实调用数据决定，不投机移植。
- 外部第三方 MCP server 作为可选 `ToolProvider` 插件，独立 namespace/凭据隔离，不混入核心能力令牌，后续按需。

---

## 9. 客户端内核与前端边界

- **唯一 `BerryClient`**：REST/WS/SSE 传输 trait（native reqwest+tungstenite / wasm fetch+WebSocket）、Clock、Storage trait（native SQLite / wasm IndexedDB+localStorage），重连退避/心跳/订阅游标/快照 resync/outbox/规范视图全在 core；wasm/uniffi 只薄导出。
- **状态与视图**：client-core 用共享 reducer 维护 `ClientStore`（规范化实体 + 会话时间线缓存 + 未读/读态/列表语义）；壳通过 selectors/视图读；事件热路径增量更新（结构共享、批通知），不每事件深克隆整会话。
- **持久化**：wasm 存储读写闭环（读回 hydrate、outbox 落盘、配额清理、多标签 leader/write coalesce），native SQLite 用同一 trait 测试对等；失败降级内存并可见。
- **旧壳/桥**：`web/` 保留壳与 `?core=old` 验证期；桥只剩 I/O 垫片与旧组件形状适配；业务规则/排序/未读/分页语义全部来自 Rust/wasm；`BEFORE_ANY_SEQ`、双 seq、投影近似逐个删。
- **兼容/发布**：wire 协议 v1 加法演进 + 显式 capability；hub → web/wasm → Agent Runtime 顺序滚动；新内核对旧能力默认回退；canary + 回滚件。

---

## 10. 可观测性与门禁（“架构是否真的变好”的判据）

- **指标**：ingest lag p99、batch tx/大小、queue age/lease expired、dispatch→accepted、turn phase 时长、last content→ended、ended→UI、snapshot/timeline p95 + SQL 计数 + 扫描行、WS reconnect、MCP 工具延迟/拒绝、5xx、慢 SQL、磁盘/WAL。
- **测试基座**：`berry-testkit` 假时钟/假传输/假存储/假 agent + golden trace + 故障注入；所有 reducer/协议/适配器/网关共用一个确定性环境。
- **故障注入**：杀 Agent Runtime/hub、半开 socket、dispatch 崩溃窗口、spool ack 丢失、重复/乱序/迟到事件、快照读跨 epoch、回放溢出、>2MiB 事件、迁移回滚重升、权限撤回、跨 namespace。
- **CI/部署门禁**：fmt/clippy/迁移唯一与 checksum/schema freshness/wasm32 编译+pkg diff/全量带库测试（无静默 skip）/web typecheck+vitest/e2e 真实夹具/架构依赖检查；只从 tip 干净树部署，单入口，带健康门禁与回滚。
- **架构 fitness**：`berry-domain` 无 I/O 依赖；hub 路由无业务状态；client-core 不依赖 hub；store 不被 hub 以外的业务绕写；单文件/模块规模警戒；重复语义 lint。

---

## 11. 实施波次（重做路线，不搞一夜切换）

> 预计单人专注 20–30 人日，可并行拆分（每条线用独立 `git worktree`）。**双轨收口原则**：`berry-2.0-architecture-plan.md` 中的 **W1–W4 作为现役止血**快速完成（多数已起跑）；**W5-1/4/5 与 W6-1..6 不在旧结构上重复做一遍，直接并入下方 Wave 1–5 一次落地**。重做期间持续执行 `rust/scripts/check-architecture.sh` 守住依赖边界与文件棘轮。

| 波次 | 内容 | 交付/验收 | 粗估 |
|---|---|---|---|
| **Wave 0 宪法与测试基座** | 冻结基线；落地 [`architecture-constitution.md`](../architecture-constitution.md) + `check-architecture.sh` 棘轮门禁（已完成）；搭 `berry-testkit` 真实抓包夹具库（Claude/Codex/DSH）与确定性假时钟/假传输 | `check.sh` 含架构核验全绿；真实夹具入库；不空写冗长纸面 ADR | 1d |
| **Wave 1 `berry-domain` 增量纯核 + 协议收口** | 新建零 I/O `berry-domain`：代数类型 `TurnLifecycle` / `HandshakeState`、增量 `DomainEffects` / `StatePatch`、全字段 `merge_from`、顺序无关 `TurnEndReading`；`berry-protocol` 补 `serde(other)`、typed usage/error、唯一 `event_class` 导出（吸收原 W5-1、W6-1..4） | 同一真实 trace 在 hub/store/client-core/wasm 得到一致增量结果；非法组合态无法编译 | 3–4d |
| **Wave 2 事件管线 + Checkpoint + DB 单一真相** | 单事务（事件 + 增量投影 + 热列 + outbox）；`commands` 账本/幂等与队列 lease/reconciler；Connection Handshake 状态机；Checkpoint 基线 + 增量 rebuild；轻 `/snapshot`（<50KB）与单读事务 `/timeline`；Bot/Task/Workflow 接入同一 Prompt 账本（吸收原 W5-4） | 故障注入（崩溃/重连/乱序/重复/租约过期/双写回滚窗口）全绿；百万 seq 增量重建达标；手机 `/snapshot` < 50KB | 4–6d |
| **Wave 2.5 统一事件 / 通知 / 会话状态（W5-6）** | 新增 [`berry-2.0-unified-events-and-status.md`](berry-2.0-unified-events-and-status.md)：`session.model.changed`/`agent.status.changed`/typed error/compaction/rate-limit/title + 分类器 v2；`notice_codes` 注册表 + `NoticeRecord` + `SessionStatus`（含后台任务/子代理/工作流/目标/任务摘要）；`NotificationPlanner` + outbox/delivery/state/ack（0038+）；顶部摘要条+弹出面板、底部去背景文案、timeline Notice 行、i18n/脱敏/公开投影、replay 精确抑制 | 9+ 场景端到端（报错/504/限流/切换 from→to/压缩/过长/溢出/标题/智能体退出/后台状态）；四端 NoticeRecord+SessionStatus golden；outbox 故障注入；混版矩阵；回滚演练 | E0–E5（约 8–13 人日，按 §9 拆分） |
| **Wave 3 Runner 模块化基座 + `drain-then-upgrade`** | 在 `berry-runner` 内拆出 `src/kit/`（SessionDriver/有界传输/出站 jsonl spool + 已执行去重表/进程监管/Drop-flush 流合并）与 `src/adapters/{claude,codex,acp,pi}/`；按一致性套件统一四适配器；抽共享原生帧解码供 `berry-importer` 复用；落地 **`drain-then-upgrade`** 升级模式 | 6000 行巨石文件拆解达标（棘轮收紧）；四适配器过真实夹具一致性矩阵；并发宿主机可优雅 drain 换盘 | 4–6d |
| **Wave 4 `berry-mcp` 统一网关** | 新建 `berry-mcp` 注册表/能力模型/审批注解/JSON-RPC 网关；统一 Hub/Local 工具执行位点，与 Interaction Protocol 分层；全 flavor 同装配同 per-turn bearer；解决 Hub 强制审批与 CLI 工具超时的异步挂起机制（吸收原 W6-6） | 同一工具在 4 flavor 同 schema 同鉴权同参数名；越权/审批超时矩阵全 fail-closed | 3–4d |
| **Wave 5 `BerryClient` + Web 四层影子状态退场** | 完善 Wasm `BerryClient`（增量视图不深克隆整会话、超时/独立 resync、多标签存储协调）；下线 `reducerTimeline.ts` 与 `message-window-store.ts` 二次归约与 pinned 缓存；桥业务规则清零、状态灯遥测对比权威源（吸收原 W5-5、W6-5） | 前端无影子状态脑裂；首屏与滚动帧率达预算；Web 全量 vitest + 真机验收绿 | 4–6d |
| **Wave 6 性能、双写收缩与清理** | N+1/覆盖索引/EXPLAIN 门禁、负载均衡与故障基准；混合版本矩阵与灰度切流；完成 Expand-Contract 旧列/旧桥/旧路径清理与文档收口（吸收原 W7） | 指标达预算；双写回滚演练通过；`architecture-limits.json` 棘轮全面收紧 | 2–4d |

**兼容策略**：wire 保持 v1 端点/字段加法演进 + capability 声明；新内核在 `?core=next`/服务端开关后灰度，旧 `core=old` 保留到 Web parity 100%；不做 API v2 flag-day 大爆炸；旧 TS 代码只做参照，不移植。

---

## 12. 架构决策定案（A1–A6，2026-12-29 全部拍板）

| # | 决策 | **最终定案** |
|---|---|---|
| A1 | 协议版本 | **v1 加法演进 + 显式 capability**；所有可扩展枚举带 `#[serde(other)] Unknown`，不做 `/api/v2` 大爆炸 |
| A2 | 重做方式与命名 | **同仓 `rust/` 渐进 Strangler 替换**；对外产品名 Berry Agent Runtime，内部代码/协议/env 保持 `runner` 不推全栈双别名；只拆跨端复用的 `berry-domain` 与 `berry-mcp`，四适配器先在 `berry-runner/src/adapters/` 做模块化拆分 |
| A3 | 落地顺序 | **Wave 0（宪法 + L1 门禁，已落地）→ Wave 1（`berry-domain` 增量 Effect + 代数类型 + 真实夹具）→ Wave 2（Checkpoint + 轻 `/snapshot` + Connection Handshake 状态机）**；现役 W1–W4 止血收尾，W5/W6 直接并入 Wave 1–5 |
| A4 | `berry-mcp` 与交互分层 | **Hub 统一 MCP 网关（会话能力令牌）+ Runner 薄 bridge（仅区分 `Hub`/`Local` 执行位点）**；权限/提问/计划归为独立 **Interaction Protocol**（native-first），Hub 异步审批避开 CLI 工具硬超时 |
| A5 | 旧栈清退（Phase-Out） | 保留旧壳 `web/` 与 `?core=old` 到 Wave 5 验收后退场；下方 §12.5 明确所有旧 TS 目录与遗留路由的清退退出条件 |
| A6 | 性能/SLA 与监控 | 拆分 **`live_ingest_lag`（p99 < 1s）** 与 **`replay_lag`**；`last content→ended` p95 ≤ 2s；`ended→UI` ≤ 2s；2xx prompt ≤ 15s 有可见状态；轻 `/snapshot` < 50 KB；配套 `hub-sla.py` 每日巡检 |

### 12.5 旧栈清退清单（Phase-Out，Wave 5–6 执行）

| 待清退对象 | 退出条件 | 执行时机 |
|---|---|---|
| `web/src/lib/message-window-store.ts`（二次归约与 pinned 缓存）& `web/src/chat/reducerTimeline.ts` | Wave 5 `BerryClient` 增量视图 + IndexedDB 游标缓存上线观察 7 天零回归 | Wave 5 尾 |
| `web/src/core-bridge/` 旧 `?core=old` 分支与近似层 | Wave 5 新核 Web Parity 100% 且真机验证通过 | Wave 6 |
| 旧 TS 目录 `hub/`、`cli/`、`shared/`、`relay/`、`web-next/`、`android-next/`、`ios-next/` 及 `.github/workflows/architecture.yml` | 确认无任何 CI/部署脚本引用，打归档 tag 后从主干删除 | Wave 6 |
| nginx 遗留 `/socket.io/`、旧 `/api/v1/sessions/{id}/messages` & `/transcript` 兼容路由 | 访问日志 14 天 0 命中后下线 | Wave 6 |
| `berry-store` `session_state.tools` 旧 JSON 列（0033 过渡列） | 新 `session_tool_records` 稳定运行且无回滚需求后发 Contract 迁移删除 | Wave 6 |

---

## 13. 2.0 完成定义（Definition of Done）

- 事件事实与 CRUD 元数据边界清晰；`session_events` 配合 Checkpoint 基线可增量重建并对账通过；6 套状态源收口完成。
- 增量 `berry-domain` 与真实抓包 golden trace 在 hub/store/client-core/wasm 得到同一结果；非法状态组合无法通过编译。
- 故障注入矩阵全绿：无丢/无重/无神奇终态/无永久 queued；长回合与后台不被误杀；支持 `drain-then-upgrade` 优雅换盘与双写回滚窗口。
- 4 个适配器在 `berry-runner/src/{kit,adapters}/` 共享零 C 依赖出站 spool + 一致性套件，并与 `berry-importer` 复用原生帧解码；`berry-mcp` 统一注册表覆盖全 flavor 同 schema/同鉴权。
- `BerryClient` 单一内核驱动 Web；轻 `/snapshot` (<50KB) + 单游标 `/timeline`；`message-window-store` / `reducerTimeline` 影子归约退场。
- 性能预算达标并有 `hub-sla.py` + `web-ux.py` 可复算读数；CI 覆盖 Rust 带库测试 + `check-architecture.sh` + `wasm32` + Web `tsc/vitest`；DR 备份还原演练通过。
- 旧栈按 §12.5 清单删除，`architecture-limits.json` 巨石棘轮全面收紧，文档与代码同批收口。
- **统一事件/通知/状态（W5-6）**：所有用户可见状态变化（模型报错/切换、压缩、限流、上下文、标题、智能体异常/退出、后台/子代理/工作流）均可从事件重建；`NoticeRecord` 与 `SessionStatus` 在 domain/store/client-core/wasm 四端一致；通知全经 planner/outbox（故障注入/重发去重/公开投影/脱敏/i18n 测试绿）；顶部摘要+面板以 `SessionStatus` 为唯一数据源、底部不再出现后台任务文案。

---

## 14. 参考与边界

- **统一事件/通知/会话状态（2026-12-30 追加）**：[`berry-2.0-unified-events-and-status.md`](berry-2.0-unified-events-and-status.md)（W5-6 / Wave 2.5：结论、schema、注册表、planner/outbox、SessionStatus、场景验收、决策台账）。
- Berry 2.0 架构计划 · 缺口/修复清单：[`berry-2.0-architecture-plan.md`](berry-2.0-architecture-plan.md)（W0–W7、D1–D13、ID 映射）。
- 对话不稳与状态机：`Berry-对话不稳全面复盘-2026-12-29.md` §4/§6/§9。
- MCP：`Berry-MCP统一强工具面设计-2026-12-29.md`（35 工具/能力/审批）、`Berry-MCP地基与工具面方案-2026-12-29.md`。
- 内核强化与总体方案：`Berry-内核强化规划-2026-12-28.md`、`Berry-Rust全面改造总方案-2026-12-26.md`。
- 统一 API v2.0 仅借其**不变量**（E1–E4、T01–T30、单一可信读/提交前验证/幂等收据/能力协商/测量门禁）；其 SQLite 触发器、持久哈希句柄、批量预热调度等重机制**不照搬**，由事件日志游标与实测驱动替代。