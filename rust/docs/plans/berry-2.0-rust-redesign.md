# Berry 2.0 架构计划 · Rust 架构重做方案（2026-12-29）

> 定位：在 Rust 栈上**重做内核架构**，不是继续给现有实现打补丁；目标是更简洁、更强大、更复用、更优雅的实现——统一 Berry MCP、稳定对话、BerryEvent 事件、统一链路、数据库、性能、Agent 基座、插件化、模块化。
> 输入：[`berry-2.0-architecture-plan.md`](berry-2.0-architecture-plan.md)（**Berry 2.0 架构计划 · 缺口/修复清单**，W0–W7）、`Berry-对话不稳全面复盘-2026-12-29.md`、`Berry-MCP统一强工具面设计-2026-12-29.md`、`Berry-MCP地基与工具面方案-2026-12-29.md`、`Berry-内核强化规划-2026-12-28.md`、`Berry-Rust全面改造总方案-2026-12-26.md`；并借 `Berry-Bot-Hub-统一API完整实施计划-v2.0.zip` 的**不变量**（单一可信读、提交前验证、幂等意图/收据、能力协商、测量门禁），**不照抄**其 SQLite 触发器/不透明句柄/批量预热等重机制。
> 基线：`berry-bot` `rust-rewrite` `f7547f83`（2026-12-29 21:57）；并行线有未提交改动（W1 权限重写等）。本文是设计稿，不动运行时；可执行时先 re-anchor。

---

## 0. 一句话

**一个事件真相、一个 reducer、一条统一链路、一套能力与插件接口。**
所有状态由 `BerryEvent` 事件日志推导；所有写操作都有稳定 ID、幂等收据、可对账状态；所有 agent（Claude/Codex/DSH/Pi/…）接在同一个 **Berry Agent Runtime** 上并共用同一套 Berry MCP 工具面；所有客户端共用同一个 `BerryClient`；性能、正确性与模块边界由可机械验证的门禁守住。

**命名约定**：该组件的产品/架构名统一为 **Berry Agent Runtime**（简称 Agent Runtime），**不再用 runner 作为架构/产品名**；新 crate/binary 为 `berry-agent-runtime`（库 `berry-agent-kit` 不变），协议方法/来源类型用 `agent_runtime.*`/`agent_runtime`，环境变量前缀 `BERRY_AGENT_RUNTIME_*`。兼容期保留旧名：`berry-runner` 二进制与路径、`/ws/v1/runner`、`runner.*` 方法、`BERRY_RUNNER_*`、`deploy-runner.sh` 在迁移波次内以别名/包装存在，旧客户端与旧 Agent Runtime 不中断；完成切换后删除旧名。

---

## 1. 设计宪法（先定不变量，再谈实现）

1. **事件是唯一真相**：`session_events` 追加日志是唯一权威。投影表、内存、DTO、客户端状态都是派生；任何一方不得单独裁决回合生死、投递状态或已读。
2. **纯核与副作用分离**：状态机/reducer（回合、队列、时间线、读态、工具记录、权限/提问、goal/plan）是无 I/O 的 Rust 纯函数，hub 投影、store 重建、client-core、wasm **共用同一份**；副作用统一走 outbox/effect 在边界执行。
3. **一个事实只存一处**：合并今天 6 套互不对账的状态源（内存 `active_turns`、`sessions` 行、`session_state` 投影、`messages.delivery_state`、`session_prompt_queue`、`commands`）为三类持久事实：**事件日志、命令账本、outbox**（加用户意图类的读态/设置）。
4. **命令幂等、投递至少一次且可去重、状态可恢复**：稳定 ID（prompt/command/turn/event）、lease/fencing、Agent Runtime spool + ack、snapshot + subscribe(cursor)、周期 reconciler。**不用定时器猜生命周期**。
5. **能力默认拒绝**：所有 agent 工具/API 动作都经 hub 侧 capability 校验；权限/提问/计划审批保持 **native-first**，MCP 只做无原生能力时的薄后备；always-allow 只记精确、可重现、非敏感规则。
6. **协议加法演进 + 显式能力协商**：wire 契约由 Rust 类型生成 schema/golden；不靠 `apiVersion` 推断领域能力；旧 hub/旧 Agent Runtime/旧 web 混合运行必须不崩、可降级。
7. **插件 = trait + manifest + conformance**：核心能力编译期注册（简单、快、可测）；外部适配器走版本化进程协议（隔离、跨语言），不做不稳定的动态库 ABI。
8. **性能有预算、结构有边界**：关键路径有延迟/字节/SQL 次数预算与监控；模块依赖方向与文件规模有机械检查；壳里不复制业务规则。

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
        │  Agent Runtime WS（批量 ack / lease）
        ▼
 berry-agent-runtime —— Berry Agent Runtime（Agent 宿主）
   AgentRuntime（每会话驱动/回合围栏/phase）· durable spool · MCP bridge 宿主 · 本地工具
        ├─ berry-agent-kit    AgentAdapter/AgentSession trait、进程监管、帧解析、生命周期、一致性测试
        ├─ berry-agent-claude / -codex / -acp / -pi（内置插件，ACP 含 DSH 等 flavor）
        └─ berry-mcp bridge   stdio + loopback HTTP 同一注册表

 berry-testkit（dev）: fake clock/transport/storage/agent、golden trace 回放、故障注入
 berry-importer / berry-probe / berry-e2e 保留
```

**模块归属（硬边界）**

| 模块 | 拥有 | 绝不接触 |
|---|---|---|
| `berry-protocol` | 事件信封、DTO、ID 类型、错误码、能力位、schema/JSON/golden | I/O、tokio、sqlx、axum |
| `berry-domain`（新） | 纯 reducer/状态机/不变量/派生视图语义 | 网络、数据库、时间读取（时间由参数传入） |
| `berry-store` | MySQL 表/迁移、事件追加/去重/游标/epoch、账本、outbox、投影与重建 | HTTP/WS、业务路由 |
| `berry-mcp`（新） | `ToolSpec` 注册表、能力集合、审批注解、JSON-RPC 网关/bridge 协议、`ToolBackend` trait | 直接写 hub SQL；工具逻辑调 service |
| `berry-hub` | 鉴权/namespace、应用服务、路由适配、调度/对账、通知/推送/中转/任务等组合 | 在内存里私藏权威状态；业务规则不在路由里重复 |
| `berry-agent-kit`（新） | `AgentAdapter`/`AgentSession` trait、会话驱动、spool、进程监管、流合并、错误/usage 归一 | hub 表、前端逻辑 |
| `berry-agent-runtime` + 适配器插件 | 各 flavor 的协议翻译（原生 ↔ 规范化事件/命令）、MCP 注入 | 自己裁决回合语义、自己维护第二套业务状态 |
| `berry-client-core` | 唯一客户端内核：传输/存储/时钟 trait、订阅游标、快照/resync、outbox、规范视图 | UI 渲染、平台生命周期 |
| `berry-client-wasm`/`uniffi` | 薄绑定 | 第二套传输/重连/状态机 |
| `berry-testkit`（新） | 确定性测试基座（假时钟/传输/存储/agent）、golden trace、故障注入 | 生产依赖 |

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

### 3.2 单一 reducer

- `berry-domain` 导出纯函数：`apply(session_state, &BerryEvent) -> SessionState`（或带增量 effects）。
- hub 投影、store 重建、client-core 状态、wasm 视图**同一份代码**；旧 web 桥只做 DTO/形状适配，不再自己近似字段。
- golden trace：同一串事件序列（含重复/乱序/迟到/重连/epoch reset/升级）在 hub projection、client-core、wasm、旧 web 得到相同 terminal/phase/未读/时间线行。
- store 提供 `rebuild` 校验：事件全量回放 == 当前投影；每次迁移/投影改动跑对账。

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
1. Agent Runtime 把命令（prompt/cancel/respond）先写本地 **durable spool**（SQLite WAL），再由 adapter 执行；
2. adapter 产出的规范化事件进 spool，小批（如 20–50ms / 最多 64 条）随 ack 上送 hub；
3. hub ingest：校验信封/权限/大小 → 去重（event_id/`source_seq`）→ 单事务 [分配 `(epoch,seq)`、追加事件、按共享 reducer 更新投影与热列、写 outbox、审计] → commit 后才回 ack；
4. hub 广播：先落库再通知；WS 订阅从游标 `(epoch,seq)` 从日志重放再转实时；SSE 同契约；内存 ring 只是优化，慢消费者丢包发 `snapshot_required`/resync；所有缓存/查询层收同一 gap 信号；
5. outbox 异步发通知/推送/bot 回执/任务调度/排队派发/Web Push，按 outbox id 幂等、退避重试、状态可查；
6. Agent Runtime 只删被 ack 的 spool 行；断连重放；终态事件永不淘汰。

**单事务/一致快照**：一个 HTTP 响应不等于一致快照；snapshot/timeline 读在**同一短读事务**里物化（或等价的一致性读），不在事务里 await 网络/Agent Runtime；跨表权限在出口复核。事件批次一事务完成，避免逐事件提交。

---

## 6. 读模型、同步、数据库与性能

### 6.1 读/同步协议（比旧 v2.0 计划更简）

不再引入独立的 `timeline/query + rowHash + 不透明句柄 + sync/check + preview` 五套机制；用事件游标统一收口：

- **快照**：`GET /api/v1/sessions/{id}/snapshot` 返回单读事务下的 session DTO（按调用者装饰）+ 权威状态投影 + 时间线首屏 + 事件窗口 + `cursor(epoch,seq)` + `lastEventAt`。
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
- **性能**：
  - 预算：事件落库滞后 p99 <1s；last content→turn.ended p95 ≤2s；ended→UI 清 loading ≤2s；任何 2xx prompt ≤15s 有状态；snapshot/timeline p95 与 SQL 次数有阈值；每事件内存/分配受控。
  - 手段：事件批量事务、Agent Runtime spool 批量 ack、流合并、单飞/版本化缓存、覆盖索引、消除 N+1（未读列表/时间线 lookback）、有界通道/背压、wasm 增量状态不深克隆整会话、负载/故障基准进 CI。
  - 热查询配 EXPLAIN 断言/基准；生产慢查询/告警/metrics/tracing 有 correlation_id 贯穿。
- **迁移**：只增不改、编号唯一、部署按 SHA-384 checksum 对账；expand/contract；回滚 = 换回构建不碰数据；0033 类大表改造先回填对账再回收旧列。

### 6.3 清理/保留

- 事件保留按类别：内容/终态不轻删，旧 delta/中间流按老流驱动裁剪（已有实现保持）；blob TTL/引用计数；outbox/命令账本按承诺窗口保留；prune 走事件索引有界批，不在启动时做全表风暴。

---

## 7. Agent 基座与插件化

- **`berry-agent-kit`**（新）：
  - `AgentAdapter` trait：`capabilities / prepare / spawn|resume / send_prompt / cancel / respond_permission / respond_question / respond_plan / shutdown`；事件流出 `AgentOutput`（规范化事件+控制请求）。
  - `AgentSessionDriver`：每会话串行 inbox，持有 turn 围栏/attempt/phase，适配器信号 → 规范事件，终态幂等，命令取消清理；无业务定时器。
  - `Spool`：本地 SQLite WAL——入站命令先落盘后执行，出站事件先落盘后发送，ack 截断，重连重放，配额/淘汰告警；支持 Agent Runtime 重启恢复。
  - 进程监管：进程组、cwd/env 净化、超时/退出分类、有界 stdout/stderr、graceful stop；共享流合并、错误分类、usage 归一、标题策略、resume/native-id、seedHistory。
  - 一致性测试套件：同一场景（首 token/工具/权限/提问/取消/失败/重试/压缩/后台/断连重连/恢复）跑所有适配器，必须同语义。
- **插件**：
  - 内置 crates：`berry-agent-claude`、`berry-agent-codex`、`berry-agent-acp`（数据驱动的 DSH/Copilot/generic 等 flavor）、`berry-agent-pi`。
  - `AgentRegistry`：flavor → manifest（能力、模型启动、审批策略、注入 profile、原生工具抑制）；hub/client 不写 flavor 分支。
  - 外部/第三方 agent = 子进程说版本化 `berry-agent-protocol`（ACP 风格 JSON-RPC + Berry 扩展），不做动态库；manifest 声明能力，可独立升级/限权。
  - 插件可声明：工具提供者（MCP/local）、通知通道、模型提供者、存储/传输实现（trait 注入）；核心内置默认，外部默认不装。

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

> 预计单人专注 20–35 人日，可并行拆分；共享文件（protocol、migrations、domain、client-core state）同一天单一 owner。**现有 W0–W7 的安全修复/止血（尤其 R-01 权限）继续按 2.0 计划并行，不被架构重做拖住**；重做以新 crate/模块落地、strangler 替换旧实现。

| 波次 | 内容 | 交付/验收 | 粗估 |
|---|---|---|---|
| **Wave 0 冻结与 ADR** | 冻结 SHA/基线；6 份 ADR：事件信封/reducer 归属、命令-回合状态机、读写同步简化契约、MCP 能力/网关、Agent 插件边界、DB 投影/重建；搭 `berry-testkit` golden 壳与架构门禁 | ADR 评审通过；基线绿；不碰运行时 | 1d |
| **Wave 1 Domain + Protocol 内核** | 新 `berry-domain`：Prompt/Turn/Queue 状态机、phase、时间线、读态、工具记录 reducer；protocol 补 turn/correlation/schema_version、capability/error/typed usage；golden trace 跨 hub/client/wasm | 同一事件序列各端终态/phase 一致；hub 投影与 client-core 改接共享 reducer（双跑对账） | 2–4d |
| **Wave 2 事件管线 + DB 单一真相** | 批量 spool/ack、单事务 事件+投影+热列+outbox、命令账本/幂等、队列 lease/reconciler、turn_id 围栏、单读事务 snapshot/timeline、rebuild/verify、迁移护栏 | 故障注入（崩溃/重连/乱序/重复/租约过期）全绿；重建==现场；慢查询预算 | 4–7d |
| **Wave 3 Agent 基座 + 适配器插件** | 抽 `berry-agent-kit`（driver/spool/监管/流合并/一致性套件）；Claude→Codex→ACP/DSH→Pi 依次迁入插件；phase/取消/后台/恢复语义统一；衰亡旧分支 | 每个适配器过一致性+真实夹具；Agent Runtime 重启/升级无丢无重；无 120s 尾巴回归 | 4–7d |
| **Wave 4 Berry MCP 统一网关** | `berry-mcp` 注册表/能力/网关/bridge；能力令牌替换二元 scope；hub 强制审批；全 agent 同款注入；P0 工具收口 + structuredContent/分页 | 同一工具在各 agent 同 schema 同语义；越权/跨 owner/审批攻击矩阵全 fail-closed；MCP 测试进 CI | 3–5d |
| **Wave 5 BerryClient + Web 切换** | wasm 完整 BerryClient（传输/存储/outbox/订阅/快照/重连）；统一 snapshot+subscribe 契约与 timeline 单游标；旧桥业务规则清零、`?core=old` 对照；IndexedDB/配额 | 同 reducers/同语义测试通过；桥业务规则清零；断网/重连/resync 可观测；Web 全量绿 | 4–6d |
| **Wave 6 性能、灰度与清理** | 流合并/批量调优、N+1/索引/EXPLAIN、负载/故障基准；capability 灰度（core/next）、shadow 对比、canary、回滚演练；删旧路径/旧 TS 参照与文档收口 | 指标达预算；混合版本矩阵过；收据/回滚可执行；2.0 计划未完成项归并状态 | 3–5d |

**兼容策略**：wire 保持 v1 端点/字段加法演进 + capability 声明；新内核在 `?core=next`/服务端开关后灰度，旧 `core=old` 保留到 Web parity 100%；不做 API v2 flag-day 大爆炸；旧 TS 代码只做参照，不移植。

---

## 12. 待拍板（建议默认）

| # | 决策 | 建议默认 |
|---|---|---|
| A1 | 协议版本：保持 v1 加法演进还是另起 `/api/v2` | **v1 加法 + 显式 capability**；内部模型/信封可升，不切断旧客户端 |
| A2 | 重做范围：同仓新 crate 逐步替换，还是新建独立二进制/仓库 | **同仓 `rust/`、strangler 替换**；沿用部署/回滚/迁移纪律，不新起仓库 |
| A3 | 第一刀先做哪里 | **Wave 0+1（ADR + `berry-domain` 状态机/reducer + golden）**，随后 Wave 2 管线；安全 P0 并行不挡 |
| A4 | `berry-mcp` 定位：仅 Agent Runtime 注入工具，还是 hub 统一 MCP 网关 + 可选对外暴露 | **hub 统一网关（内部会话令牌）+ Agent Runtime 薄 bridge**；外部 MCP 客户端视需要再开 profile |
| A5 | 旧 TS `hub/` 与旧 web 客户端路径去留 | 保留旧壳 UI 与 `core=old` 到 Wave 5 验收；旧 TS 业务代码不移植，Wave 6 最后清理 |
| A6 | 性能/SLA 目标采用复盘数字 | 落库 p99<1s、结尾可见 p95≤2s、2xx prompt ≤15s 有状态；其余按 §6.2 预算进门禁 |

---

## 13. 2.0 完成定义（Definition of Done）

- 事件日志是唯一真相：所有投影可由 replay 重建且对账通过；6 套状态源合并完成。
- 一个 reducer/golden trace 在 hub/store/client-core/wasm/旧桥得到同一结果；没有第二套语义实现。
- 故障注入矩阵全绿：无丢/无重/无神奇终态/无永久 queued；长回合与后台不被误杀；升级/重启优雅。
- 所有 agent 用同一 Berry Agent Runtime + 一致性套件；同一 Berry MCP 工具在各 agent 同 schema/同权限/同审批；越权 fail-closed。
- BerryClient 单一内核进 wasm/native；同步只用 snapshot+subscribe(cursor) 与命令幂等收据；旧桥业务规则为零。
- 性能预算达到并进 CI；迁移/部署/回滚门禁可复算；混合版本矩阵通过。
- 旧路径/重复实现按清单删除，文档（architecture/protocol-v1/ADR/README）与代码同批收口。

---

## 14. 参考与边界

- Berry 2.0 架构计划 · 缺口/修复清单：[`berry-2.0-architecture-plan.md`](berry-2.0-architecture-plan.md)（W0–W7、D1–D13、ID 映射）。
- 对话不稳与状态机：`Berry-对话不稳全面复盘-2026-12-29.md` §4/§6/§9。
- MCP：`Berry-MCP统一强工具面设计-2026-12-29.md`（35 工具/能力/审批）、`Berry-MCP地基与工具面方案-2026-12-29.md`。
- 内核强化与总体方案：`Berry-内核强化规划-2026-12-28.md`、`Berry-Rust全面改造总方案-2026-12-26.md`。
- 统一 API v2.0 仅借其**不变量**（E1–E4、T01–T30、单一可信读/提交前验证/幂等收据/能力协商/测量门禁）；其 SQLite 触发器、持久哈希句柄、批量预热调度等重机制**不照搬**，由事件日志游标与实测驱动替代。