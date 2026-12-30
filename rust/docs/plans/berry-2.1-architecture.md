# Berry 2.1 整体架构方案与实施路线图（定稿蓝图）

> - **版本与日期**：Berry 2.1 Overall Architecture Blueprint · 2026-12-30
> - **基线快照**：`HEAD 51651596`（`main` = `rust-rewrite`，Berry 2.0 生产全绿基线）
> - **状态**：`整体方案定稿 · 纯 CLI-First 底座已拍板 · 待确认开工 Wave 0`
> - **适用范围**：全仓 Rust Core（`rust/`）、Web 壳（`web/`）、移动端（`android/`、`ios/`）、CI/CD（`.github/workflows/`）与生产运维基线
> - **上游真源**：架构宪法 [`../architecture-constitution.md`](../architecture-constitution.md) · 2.0 结项总账 [`berry-2.0-master-backlog.md`](berry-2.0-master-backlog.md) · W5-6 统一事件与状态 [`berry-2.0-unified-events-and-status.md`](berry-2.0-unified-events-and-status.md) · 内置模型网关 [`../model-gateway.md`](../model-gateway.md)

---

## 0. 架构愿景与九大核心原则

> **Berry 2.1 一句话主题**：**「止血删旧、单核归一、对话极稳、网关互联、CLI-First、解耦可插拔」**
> 在 Berry 2.0 完成 Rust 化与巨石清零的基础上，2.1 彻底卸载 565K 遗留 TS 与 50K Web 翻译壳，拔除线上 P0 安全与数据库锁隐患，收敛唯一事件引擎，以**纯 Rust 薄壳 `berry` CLI-First 能力底座**取代脆弱的跨 Adapter MCP 注入胶水，并将对话可靠性、跨 Runtime 真流式模型网、统一通知/任务/队列/附件/历史编辑/子 Agent 与轻量进程外插件体系做成真正持久、克制、优秀的长期架构。

### 九大不可违背原则（Owner 拍板）
1. **前所未有强大的 `BerryEvent`**：分层通用协议，接任何 Agent（Claude / Codex / DSH / Pi / 任意 ACP / CLI / HTTP / SDK / 自定义 Agent / 子 Agent / 插件）都游刃有余，同时守住 Wasm `≤ 480 KB` 轻量化。
2. **对话极稳（可知 · 可控 · 强停 · 自愈 · 冗余）**：实时准确知道何时停下、消息是否发出/排队/堵塞；统一结构化错误处理与自动切源兜底；全 Adapter 进程组 PGID 铁血强停（零孤儿孙进程）；断连持久化 Spool + Receipt 自动自愈。
3. **跨 Agent Runtime 分布式模型中转网**：每个 `berry-runner` 都是一个独立真流式无损小模型网关，支持四协议（Anthropic / OpenAI Responses / Chat / Gemini）实时流式互转与多源冗余，让不同机器/Agent Runtime 无缝共享彼此的本地模型（凭据零出机、零落盘）。
4. **纯 CLI-First 能力控制面（极薄 Rust `berry` CLI）**：以单一能力注册表（`berry-tools`）+ Hub 单一执行面（`POST /api/v1/tools/call`）为核，2.1 主线**只做 `< 1,000` 行纯 Rust 薄壳 `berry` CLI**，彻底砍掉 4 家 Adapter 各自维护的 MCP 配置/bridge/extension 胶水代码；仅靠 `BERRY_HUB_URL` + `BERRY_SESSION_TOKEN` 环境变量零配置可用、零常驻子进程、零常驻 Token 浪费；服务端强鉴权 + Berry 原生人类审批 + 全量审计（未来若需给无 Shell 外部端挂 MCP，随时 ~150 行套薄桥，零返工）。
5. **统一架构（事件 · 通道 · 消息 · 通知 · 推送 + 定时任务 & 消息队列）**：单一事件流驱动全部通道与推送（真 Outbox 重试，终结双轨）；定时任务（Repeat/Cron）与消息队列（Queue/Scheduled Send）一等公民化，单 MySQL 表模型克制不过度设计。
6. **高度解耦与轻量进程外插件化**：核心严格分层，预留 5 类进程外标准插件槽（Agent Adapter / Tool / Notify Channel / Model Provider-Transform / Conversation Hook-Workflow）+ `CapabilitySet` 最小权限 + 故障完全隔离；插件工具一次挂载自动成为 `berry` CLI 子命令。
7. **多附件 · 大附件 · 多模态图片全链路**：多附件并发分块流式上传（校验/配额/防孤儿）→ Runner → 跨协议模型网关无损传图 → Agent 产物/生成图回传预览。
8. **对话历史操作一等公民（删除 · 分叉 Fork · 回退 Rewind）**：原子推进 `(epoch, seq)` 单游标，带预览确认与边界 token 防竞态，与 Checkpoint、搜索索引、附件、待发队列严格一致。
9. **子 Agent 与多 Agent 组件体系**：Subagent / Peer / Bot Worker / Workflow 统一父子谱系与生命周期，可单独查看与独立强停，剥离 64KB `liveText` 防写放大，按 `SessionKind` 严守最小权限。

---

## 1. Berry 2.1 目标系统全景图

```text
┌─────────────────────────────────────────────────────────────────────────┐
│                            Clients & Control                            │
│  Web (原生 /api/v1 + BerryClientWasm ≤480KB, 0 core-bridge)             │
│  Android / iOS (Web 达标后 UniFFI 换核不换 UI)                           │
│  `berry` Rust 薄壳 CLI (<1K LOC, --json/--table, 供所有 Agent/脚本/运维)  │
└───────────────┬─────────────────────────────────────────┬───────────────┘
                │ HTTPS /api/v1 + 30s stream-ticket WS/SSE│ POST /api/v1/tools/call
                ▼                                         ▼
┌─────────────────────────────────────────────────────────────────────────┐
│                         berry-hub (Control Plane)                       │
│  Auth & Capability Gate (require_human / require_bot_scoped / worker)   │
│  Single Tool Surface (berry-tools 注册表 + 人类审批 + 审计 + 插件联邦)    │
│  Single Reducer Core (berry-domain 唯一投影 + 增量 SessionCheckpoint)    │
│  Unified Realtime (Arc<BroadcastEnvelope> 零重复解析 + Delta Coalesce)   │
│  Unified Notice / Task / Queue / File (真 Outbox 重试 + 流式分块附件)     │
│  Observability (/metrics Prometheus + 慢查询日志 + 有界 LRU AppState)    │
└──────────┬─────────────────────────────────────────────┬────────────────┘
           │ write_pool / read_pool 隔离                 │ WS /ws/v1/runner
           ▼                                             ▼
┌─────────────────────────────────┐  ┌────────────────────────────────────┐
│      MySQL 8.4 (berry-store)    │  │   berry-runner × N (Agent Runtime) │
│  0040 完整索引 (0 全表锁)        │  │  ┌──────────────────────────────┐  │
│  批写 INSERT + session_state 脏列│  │  │ kit/ 统一底座 (stdio-jsonl +  │  │
│  session_tool_records / subagent│  │  │ PGID 强停 + TurnActivityAxes +│  │
│  SessionCheckpoint 增量基线      │  │  │ 异步 Spool + 持久化 Receipt)  │  │
│  分批防饥饿 Retention + 周度 DR  │  │  └──────┬───────────────────────┘  │
└─────────────────────────────────┘  │  Adapters: Claude/Codex/ACP/Pi/插件 │
                                     │  注入 env → 自动可用 `berry` CLI    │
                                     │  ┌──────────────────────────────┐  │
                                     │  │ 内置模型网关 (:18790)         │  │
                                     │  │ 四协议真流式无损互转(含图片)   │  │
                                     │  │ 跨 Runtime 共享网 + 多源冗余  │  │
                                     │  └──────────────────────────────┘  │
                                     └────────────────────────────────────┘
```

### Workspace Crate 演进地图（2.0 → 2.1）
| Crate / 目录 | 2.0 现状 | 2.1 目标定位 |
|---|---|---|
| `berry-protocol` | 单一 15.1K 行巨包（混杂事件/RPC/`schemars`/`sha2`） | 拆层：`berry-protocol-events`（零重依赖核心事件）+ `berry-protocol-rest` + `berry-protocol-runner` + `berry-protocol-schema` |
| `berry-domain` | 5.3K 行，与 store/client-core 三套并存（8+ 分叉） | **唯一权威纯状态内核**（`SessionProjection` + `TurnActivityAxes` + `NoticeState` + `SessionStatusState` + `fold_delta`） |
| `berry-tools`（原 `berry-mcp`） | 734 行 MCP 矩阵，与 Hub/Runner 三轨割裂 | **统一工具能力内核**（注册表 + Schema + `CapabilitySet` + 审批策略 + 插件联邦），直接驱动 Hub 执行面与 `berry` CLI |
| `berry-cli`（或 `berry` 二进制） | 无（旧 TS `cli/` 357K 行已冻结） | **< 1,000 行纯 Rust 静态薄壳 CLI**，直调 `/api/v1/tools/call`，零配置服务全部 Agent / 脚本 / 运维 |
| `berry-plugin` | 无 | **轻量进程外插件契约**（Manifest + `CapabilitySet` + stdio JSON-RPC / HTTP / Signed Webhook SPI） |
| `berry-store` | 单 16 池、整行 25 列写、无索引 `FOR UPDATE`、死表 | 读写池隔离 + `0040` 索引 + 批写/脏列更新 + `SessionCheckpoint` 激活 + 子 Agent `liveText` 剥离 + 分批 Retention |
| `berry-hub` | `bot-tools` 越权、6 桩 MCP、无 `/metrics`、双轨通知 | 严格人/机鉴权 + 单一工具执行面 + 预序列化广播 + 真 Outbox 单轨通知 + `/metrics` + 30s `stream-ticket` |
| `berry-runner` | 3 端复制 19.3K 传输、4 家 MCP 胶水、假流式网关 | 做厚 `kit/` + 删全量 MCP 胶水（只注 `berry` CLI env）+ 全 PGID 强停 + 真流式无损模型网关 + macOS TCC 自升级 + Windows 恢复 |
| `berry-client-wasm` | `605.3 / 614.4 KB` gzip（仅余 9.1 KB） | **`≤ 480 KB` gzip**（无双向 Event Serialize + 单 Reducer + 轻量 `sessionId` selector + `twiggy` 门禁） |
| `berry-client-uniffi` | 0 生产引用，在默认成员中拖慢 CI & 带入 `basic-toml` | 移出默认 workspace（独立门控），Web 达标后基于唯一内核对齐 API 并做 Android/iOS「换核不换 UI」 |
| `cli/` `hub/` `shared/` `relay/` `web-next/` `deploy/` | 590K+ LOC 死仓（119 CVE / 341 RFC-001 违规） | **打归档 tag 后物理删除**；`web/` 切 `protocol-v1` + 直读 `SessionView`，翻译壳 `50.8K → ≤ 2K LOC` |

---

## 2. 2.0 实证揪出的 7 大硬债（基线 `51651596`）

| # | 级别 | 硬债摘要 | 关键实证 |
|---|---|---|---|
| **D-01** | **P0** | `bot-tools` 令牌可进宿主机 PTY 与 120+ 人类路由；工具执行面三轨割裂 | `http.rs` `require_client` 放行 7d `bot-tools`（可连 `/ws/v1/terminal`）；`mcp_http.rs` 6 个桩、`registry.rs` 2 条错配路由、`Worker` 不可达 |
| **D-02** | **P0** | **`sessions.dispatched_command_id` 缺索引 + `FOR UPDATE` 全表锁**；单 16 连接池、`session_state` 均行 980 KB 写放大与 `session_events` 3.38 GB 膨胀 | `sessions.rs::accept_dispatched_command` 每次回执无索引 `FOR UPDATE` 锁全表阻塞并发 `append_events`；线上实测 `session_state` 仅 46 行即达 **44.02 MB（均行 ~980 KB！）**、`session_events` 达 **255 万行 / 3.38 GB**；`timeline.rs` 无界 `join_all` 争抢 16 连接池；`delete_session_in_tx` 漏 7 表；`0038` 漏 collation |
| **D-03** | **P0** | Wasm D10 悬崖（仅余 `9.1 KB / 1.48%`） | `605.3 / 614.4 KB` gzip-9；`code` 占 95%（78 变体双向 serde + 3 套镜像状态 + 4.2K 领域文案 + `tokio`/`tracing`）；`wasm-opt -Oz` 反增 `+45.6 KB` |
| **D-04** | **P0** | 3 套平行 Reducer 存在 8+ 处语义漂移；`SessionCheckpoint` 只写不读 | `domain` / `store::projection` / `client-core::state` 8 处实证分叉；`fold_delta` 未进写入主链，`rebuild` 仍 O(N) 全扫 |
| **D-05** | **P0** | 模型网关假流式（60–180s TTFT）+ IR 丢图/工具名/思考签名；强停与自愈漂移 | 跨协议 `"stream": false` 整包缓冲；Gemini `functionResponse.name` 错、Anthropic 缺 `signature`、图片变 `"[image]"` 或丢弃；仅 Claude 杀 PGID；Receipt 仅内存；macOS 缺 TCC 签名保持；Windows 编译失败 |
| **D-06** | **P1** | 565.7K 冻结 TS 死仓 + 50.8K Web 翻译税；移动端 76.7K 手写重复 | `cli/+hub/` 独占 119 条 `bun` CVE 与 336/383（87.7%）RFC-001 违规；`web` 维护 178 条旧 `RouteDef` 与 49 种 `SyncEvent`；移动端 UniFFI 引用 = 0 |
| **D-07** | **P1** | 运维盲飞、DR 失配、宿主机旧定时空转与 12 分钟串行 CI | 无 `/metrics`/慢日志；`notice_planner` `"sinks"` 绕过 Outbox 重试；SLA 漏 `--mysql-cmd` 与告警；`DR-RUNBOOK.md` 参数拼错、`env-alert.env` 漏校验；3 个死 `berry.db` timer 空跑；CI 11–12m、Action 0% SHA 锁 |

---

## 3. Berry 2.1 七大架构支柱详细方案（P1–P7）

### P1 · P0 安全止血、MySQL 锁与索引治理、宿主机清场
- **权责边界收口**：
  - `berry-hub/src/http.rs`：`require_client` 默认拒绝所有 agent 工具令牌（成为 `require_human`），新增显式白名单 `require_bot_scoped` 仅放行 `/api/v1/tools/call`、`/api/v1/bots/{own}/items*`、`/api/v1/peer/*`、`/api/v1/session-tools/*`，彻底封死 `bot-tools` 访问 `/ws/v1/terminal`、`/ws/v1/client`、`files`、`push`、`bind` 与会话删除；
  - `auth.rs` 增加 `worker-tools` scope 与短效（`≤ 2h`、按 turn 续期）能力令牌，使 `SessionKind::Worker` 生效；`OnceLock` 缓存 `legacy_jwt_secret`；废除 `BERRY_HUB_TOKEN` 混用兜底；
  - 新增 `POST /api/v1/auth/stream-ticket`（30s TTL、一次性消费、绑定 `(principal, path, session_id?)`），4 个实时流入口切 ticket（保留限期 `?token=` 兼容与告警计数）。
- **数据库 `0040` 止血与池隔离（已按线上实测表体量分级 DDL 安全边界）**：
  - 迁移 `0040`（仅作用于线上 `≤ 75 MB` 中小表：`sessions` 1.17 MB、`session_tool_records` 74.6 MB、`telemetry_events` 55.3 MB、`model_call_audit` 13.0 MB、`commands`/`notice_outbox`/`model_usage_daily` 均 `< 1 MB`，全量总耗时 `< 3s`，可安全随 `hub-swap.sh` 30s 健康门禁在线执行）：补建 `sessions(dispatched_command_id)`、`sessions(active_turn_id)`、`session_tool_records(session_id, status)`、`telemetry_events(received_at)`、`commands(updated_at)`、`notice_outbox(state, created_at)`、`notification_deliveries(first_try_at)`、`notice_acks(acked_at)`、`notification_state(last_sent_at)`、`model_call_audit(caller, id)`、`model_usage_daily(day, namespace)`、`file_uploads(status, updated_at)`；统一 `0038` 表为 `utf8mb4_unicode_ci`；
  - **大表 DDL 硬红线**：`session_events` 线上已达 **255 万行 / 3.38 GB**，Wave 1 涉及该表的新索引/提取列**严禁**裸放进 `hub-swap.sh` 30s 启动门禁，必须走独立在线预执行（`ALGORITHM=INPLACE, LOCK=NONE` 或 `gh-ost` + 幂等检查）后再换装；
  - `maintenance.rs::delete_session_in_tx` 补全 `session_checkpoints`/`session_turn_counters`/`session_tasks`/`session_task_runs`/`runner_resume_prompts`/`notice_outbox`/`relay_tokens` 7 表级联删；
  - `retention.rs` 全部 DELETE 改按索引 `LIMIT 5000` 循环 + 游标推进（并给超期未结算流加 7d 硬 TTL 消饥饿，遏制 `session_events` 3.38 GB 持续膨胀）；
  - `berry-store/src/store.rs` 拆分为 `write_pool` 与 `read_pool`（暴露 `BERRY_DB_MAX_CONNECTIONS`），`timeline.rs` 无界 `join_all` 改单条批量 SQL 或 `buffer_unordered(4)`。
- **生产宿主机清场**：停删 3 个死库 `berry.db` SQLite timer，归档后移除 `/root/.berry-bot`（2.7 GB）与过期 nginx 配置/`.bak`。
- **退出门禁**：越权集测 `bot-tools` 访 PTY/人类路由全 `403`；`EXPLAIN` 证实 `accept_dispatched_command` 走索引；实时流支持 ticket；宿主机 0 遗留 SQLite timer。

---

### P2 · 前所未有强大的 `BerryEvent`、3→1 单一归约内核与 Wasm 瘦身
- **`BerryEvent` 2.1 分层与万能 Agent 接入**：
  - 将 `berry-protocol` 拆为 4 层：`berry-protocol-events`（零 `schemars`/`sha2` 最小事件与记录）、`berry-protocol-rest`、`berry-protocol-runner`、`berry-protocol-schema`；
  - 在 100% 保持 wire v1 兼容（`#[serde(other)]` + `capabilities`）前提下，完善**标准能力轴**（流式文本/思考、工具调用、权限/提问、计划/目标、后台任务、子 Agent 谱系、上下文压缩、用量/限流、结构化错误与重试、附件/多模态、消息删/叉/退、定时/队列状态、自定义扩展 `extension.*` 命名空间），任何外部 Agent 或插件只需发标准事件即可零改前端获得完整渲染与状态治理；
  - 收敛 `NoticeData` 重复键与 `SessionDto` 冗余状态字段，消除热路径 12 处 `#[serde(flatten)]`。
- **唯一 `berry-domain` Reducer + 存储写放大根治**：
  - 统一 `berry-domain::SessionProjection` 修复全部 8+ 项分叉，删除 `berry-store::projection` 与 `berry-client-core::state` 平行手写代码，`berry-testkit` 黄金 trace 锁死三端 0 分叉；
  - `append_events_in_tx` 改分块多行 `INSERT` + 单条 `UPDATE sessions` + `session_state` `DirtyFacets` 脏列局部更新；激活可消费 `SessionCheckpoint` 使 `rebuild_session_state` 降为 `O(Δseq)`；`read_consistent_snapshot(light=true)` 下推 SQL 仅查非终态工具并将 `session_read_state` 纳入同一 `REPEATABLE READ` 事务；关闭旧回滚窗后 Contract 迁移清理死表 `turns` 与死列。
- **Wasm 2.1 瘦身（回收 120–180 KB gzip → `≤ 480 KB`）**：
  - 消除 wasm32 对 `BerryEventPayload` 78 变体的反向 `Serialize`（透传 `RawValue` 或增量 `StateChanges`）；合并三套镜像状态 DTO；W5-6 文案与静态表由 Hub 下发；wasm32 去除 `tokio`/`tracing` 并加 `--remap-path-prefix`；CI 引入 `twiggy top/diff` 符号门禁（**禁用 `wasm-opt -Oz`**）。
- **退出门禁**：Wasm `gzip-9 ≤ 480 KB`（余量 ≥ 20%）；3→1 Reducer 0 分叉；`append_events` 每批 ≤ 2 次 SQL 往返。

---

### P3 · 极稳对话引擎、强停自愈、消息删/叉/退与子 Agent 组件
- **精确停机判定 & 端到端投递/堵塞可见性**：
  - 全量 Adapter 接入 `berry-domain::TurnActivityAxes` + `TurnLifecycle`（`turn_id` terminal fencing），综合进程、活跃流、待决权限/提问、在途工具与子 Agent 精确判定停机；
  - 显式端到端投递与堵塞态（`draft → queued → dispatched → accepted → running → settled / blocked / indeterminate / failed`），实时展示堵塞原因（队列积压 / 等审批 / 限流重试 / Runner 断连缓冲 / 写超时）；
  - 持久化 `Outbox.pending_receipts` 防重启丢回执；`Spool` 文件 I/O 异步化移出全局互斥锁；断连重连自动续传与对账。
- **全错误治理、铁血强停与自愈冗余**：
  - 4 个 Adapter 统一接入 `diag::classify_error_kind_v2` + `error.occurred/retry/resolved` 生命周期，支持指数退避重试、故障自动切备选模型源、人机接管；
  - 全量 Adapter 启用 `process_group(0)` + 负 PGID `SIGKILL` 强杀整棵子进程/孙进程/MCP 树；`spawn_prompt` 加 Drop 清理守卫、reader panic 即刻释放 `pending`、后台定时回收闲置 `WarmProcess`；
  - 做厚 `berry-runner/src/kit/` 抽 `stdio-jsonl-kit` 消除 3 端 19.3K LOC 重复传输并补齐 Pi 能力；macOS 自升级接入 `codesign` 保持 TCC 身份且 `apply_staged_at_start` 前置至 `main()` 最早期确保 3 次崩溃自动回滚；补 4 处 `#[cfg(unix)]` 恢复 Windows 编译。
- **消息删除 · 分叉（Fork）· 回退（Rewind）一等公民**：
  - 在协议、MySQL 与时间线单游标 `(epoch, seq)` 层统一 `delete`/`fork`/`rewind` 原子原语：预览确认 + 边界 token 防并发竞态、同步维护 `SessionCheckpoint`/`session_state`/`message_search`/附件引用/待发队列；Adapter 通过能力位声明原生支持或可靠 `seedHistory` 降级。
- **子 Agent 与多 Agent 组件体系**：
  - 统一 Subagent / Peer / Bot Worker / Workflow 父子谱系（`parent_event_id`/`agent_id`/`sidechain`）与独立状态机，支持 UI 展开观测与**独立强停单个子 Agent**；
  - 将 64KB `SubagentRecord.liveText` 剥离出 `session_state` 宽行（独立子表或轻摘要）防写放大，严格按 `SessionKind` 隔离权限。
- **退出门禁**：4 端通过「强停 0 孤儿孙进程 / 断连重连 0 丢消息回执 / 模拟 429·500·挂起自愈 / 精确停机」e2e 矩阵；并发下删/叉/退 100% 一致；多子 Agent 并行 `/snapshot?light=1 < 15 KB` 且可单独强停。

---

### P4 · 分布式模型中转网：每个 Agent Runtime 即真流式小模型网关
- **四协议真流式无损互转（Anthropic / OpenAI Responses / OpenAI Chat / Gemini）**：
  - 彻底取消跨协议 `"stream": false` 整包缓冲，改为上游 SSE → 流式 IR → 下游 SSE 实时直出 + 即时响应头 + 周期 keepalive（TTFT 从 60–180s 压至 `≤ 2s`）；
  - 补齐无损 IR：按前序 `ToolUse` 精确反查 Gemini `functionResponse.name`；完整保留 Anthropic `thinking.signature`、Gemini `thoughtSignature`、`reasoning_effort`/thinking budget、`tool_choice`、`stop_sequences`、`top_p`、`cache_control`、`response_format`；**端到端无损透传多模态图片**（Base64/URL/附件引用，根除 `"[image]"` 降级与丢弃）。
- **网关硬化、热重载与跨机冗余**：
  - 配齐 `reqwest` connect/read/idle 超时、`model-gateway.json` 热重载、`api_key_file` 缓存、常量时间 token 校验；
  - 结合 Hub 目录探活与熔断器实现多 Runtime 冗余路由（主 Runtime 不可达或限流/5xx 时按策略切备选 Runtime，本地凭据零出机、零落盘）；
  - 生产 Runner 默认注册内置网关目录源；补齐 Pi 的 `ModelLaunchPlan` + `RelayGrant` 接入，让所有原生与插件 Agent 共享同一张跨机模型网。
- **退出门禁**：四协议两两跨转（思考 + 工具 + 图片）TTFT `≤ 2s`、IR 0 丢失；A 机器 Agent 跨 Hub 流式调用 B 机器模型且主源故障自动切备源；凭据 0 落盘。

---

### P5 · 纯 CLI-First 控制面、统一通知/任务/队列、多附件与轻量插件化体系

#### 5.1 纯 CLI-First 能力控制面（极薄 Rust `berry` CLI）
- **单一内核与执行面**：将 `berry-mcp` 演进为 **`berry-tools`**（零 SQL 唯一工具注册表：名称、参数 Schema、`CapabilitySet`、审批策略、错误码规范）；Hub 暴露唯一执行面 **`POST /api/v1/tools/call`**（同步补齐原 `mcp_http.rs` 6 个桩工具与 2 条错配路由，并把 `berry-runner` 全量切流至此）。
- **彻底瘦身 Runner & 零令牌泄露的本机 Unix Socket 代理（`BERRY_TOOL_SOCK`）**：
  - **砍掉 Claude / Codex / DSH / Pi 四套 Adapter 各自的 MCP 配置文件注入、HTTP extension 与 `mcp-bridge` 长连接子进程胶水**；
  - **会话内零明文令牌暴露（防提示词注入 `env` 窃取 & 沙箱友好）**：`berry-runner` 为每个活跃会话暴露一个 `0600` 权限的本地 Unix Domain Socket（环境变量仅注入 `BERRY_TOOL_SOCK=/tmp/berry-...sock` 并把 `berry` 所在目录前置进子进程 `PATH`，**子进程 `env` 中不出现任何 `BERRY_SESSION_TOKEN`**）；`berry` CLI 通过该 socket 请求 `berry-runner`，由 `berry-runner` 附带服务端作用域令牌经已有长连接转发至 Hub `POST /api/v1/tools/call`——既防 Agent `printenv` 漏令牌，又在断外网的受限沙箱（如 Codex/DSH `workspace-write`/`read-only`）里稳定工作；
  - **独立模式（人类终端 / Cron / CI）**：在非会话环境中，`berry` 自动回退到 `BERRY_HUB_URL` + `BERRY_TOKEN`（或 `~/.berry/auth.json`），同样走 `/api/v1/tools/call`。
- **极薄 Rust `berry` CLI 规格（`< 1,000` 行，静态单二进制）**：
  ```text
  berry --help                                  # 动态列出当前 Caller 有权可见的命令（最小权限裁剪）
  berry session list|get|title|stop|fork|rewind # 会话查询、改名、强停、分叉、回退
  berry peer    list|inspect|ping|spawn         # 跨会话协作（高危 spawn 触发 Hub 原生人类审批）
  berry task    list|add|pause|resume|delete    # 定时任务 Repeat/Cron 与消息队列管理
  berry notify  send|ack                        # 统一通知发送与确认
  berry bot     items|update|receipt            # Bot Home 工作项治理（仅 bot-tools/human 可见）
  berry file    upload|download|list            # 多附件/图片分块上传与读取
  berry model   list|route|status               # 跨 Runtime 模型目录与状态查询
  berry plugin  list|call <plugin.tool>         # 自动挂载的进程外插件工具
  berry call    <tool_name> --json '{...}'      # 通用直调入口（--idempotency-key / --table / --json）
  ```
  - 默认输出紧凑 JSON（含明确 `code` + `hint` 自愈建议），人类加 `--table` 友好展示；大结果自动落盘/转附件引用避免撑爆 Agent 上下文；需要人类审批的写操作直接对接 Hub `HubEnforcedPrompt`（阻塞等审批或返回 `approval_required` + `approvalId`）；
  - 前端对话流对 `Bash("berry ...")` 做轻量卡片美化识别；未来万一需对接无 Shell 外部 MCP 客户端，基于同一 `berry-tools` 注册表 ~150 行可随时挂薄 JSON-RPC 桥，零返工。

#### 5.2 统一通知/通道、定时任务/队列、多附件与插件化
- **统一实时与通知**：广播改 `Arc<BroadcastEnvelope>`（0 重复 JSON 解析）+ delta 合并；`notice_planner` `"sinks"` `await` 真实投递结果真正接入 Outbox 5 次指数退避重试，收编旧 `Notifier` 剩余事件终结双轨，`notice_states` 加有界 LRU。
- **强大的定时任务与消息队列**：强化 `session_tasks`（Repeat / Cron / Queue / Scheduled Send），支持队列插队、重排、暂停/恢复、空闲条件触发、失败退避、超期可见与运行历史追溯，坚守单 MySQL 表模型不引外部 MQ。
- **多附件 · 大附件 · 多模态图片**：`files.rs` 与客户端支持多附件并发分块流式上传（断点恢复 / SHA-256 / 大小配额 / 孤儿自动回收）、图片缩略预览，端到端贯通「发图 → Hub → Runner → 跨协议模型网关无损传图 → 生成图回传」。
- **轻量进程外插件化体系（`berry-plugin`）**：Manifest + `CapabilitySet` 最小权限 + 超时与崩溃隔离，采用进程外标准协议（**stdio JSON-RPC / HTTP / Signed Webhook**，拒绝脆弱动态 `.so`），预留 5 类标准扩展槽：
  1. **Agent Adapter 插件**（任意新 Agent 即插即用）；
  2. **Tool 插件**（挂入 `berry-tools` 后自动成为 `berry` CLI 命令并继承审批/审计）；
  3. **Notify Channel 插件**（Telegram / ServerChan / Webhook / 飞书 / 钉钉 / 企微 / Slack 统一契约）；
  4. **Model Provider / Transform 插件**（挂载到 Runtime 模型网关）；
  5. **Conversation Hook / Workflow 插件**（订阅 `BerryEvent`、斜杠命令、记忆/审批/定时工作流）。
- **退出门禁**：Runner 清除全部 4 家 MCP 桥接胶水；`berry` CLI 覆盖 100% 现役工具且鉴权/审批/审计集测全绿；双轨通知收口为 1 条真 Outbox 线；定时/队列不丢不重；多图大附件跨网关传图 e2e 绿；跑通 ≥ 2 个样例插件（含崩溃隔离与权限拦截验证）。

---

### P6 · 物理删除遗留 TS 栈 & 按域绞杀 Web `core-bridge`
- **步骤 1（W1 · 零运行时风险剪枝）**：打归档 tag（`archive/legacy-ts-2026-12`）后物理删除 `cli/`、`hub/`、`relay/`、`web-next/`、`deploy/` 与 18 个旧 TS workflow，清除 `web/package.json` `socket.io-client` 与 `old` 双路径（单步减 **565.7K LOC / 119 CVE / 336 RFC-001 违规**）。
- **步骤 2（单一契约源退场 `shared/`）**：由 `berry-protocol.schema.json` 自动生成 `web/src/protocol-v1/` 替换 240 处 `@berry/protocol` 导入，迁出静态 `tokens`/`icons` 后物理删除 `shared/`（-24.8K LOC / -5 环）。
- **步骤 3–4（按域绞杀 `core-bridge`）**：保持现有 React 页面不动，分 4 批将 `web/src/api/client*.ts` 直连 `/api/v1` SDK 并删除 178 条 `RouteDef` 与 `routes-degrade.ts`；`berry-client-wasm` 提供轻量 `sessionId` selector 让 UI 直读 `SessionView` 与单游标时间线，退场 `events*.ts`/`projection*.ts`/`message-window-*.ts`（留 `≤ 2K` 薄核），拆清 `web/` 剩余 42 条环实现全仓 RFC-001 归零。
- **退出门禁**：物理清空 `cli/`/`hub/`/`shared/`；全仓 RFC-001 `383 → 0`；`bun audit` 0 critical/high；Web 翻译层 `≤ 2K LOC`。

---

### P7 · 可观测性、自动化容灾、5 分钟硬门禁 CI & 移动端换核
- **可观测与防泄漏**：Hub 暴露受保护 `/metrics`（p95/p99 延迟、WS/SSE/Runner 活跃数、广播丢帧、Outbox 深度、读写池水位）+ `sqlx` 慢查询日志（`> 200ms`）+ `AppState` 25+ Map 有界 LRU；`berry-rust-sla.service` 补 `--mysql-cmd`、环境变量传 token 与 `OnFailure=` 告警联动。
- **容灾闭环**：修正 `DR-RUNBOOK.md` `--backup`、`nightly-backup.sh` 纳入 `env-alert.env` 校验，上线定时异地加密备份与周度 `berry-rust-restore-drill.timer`。
- **5 分钟 CI 与强供应链门禁**：暂停的 `berry-client-uniffi` 移出默认 Cargo workspace（同时清零 `RUSTSEC-2026-0374 basic-toml`）；接入 `cargo-nextest` 把 `rust-check` 压至 `≤ 5m`；96 处 Action 升 Node 24 + 100% 40 位 SHA 锁；`cargo-audit`/`bun audit`/`vite build` bundle 预算全切硬阻断；A4 链接校验覆盖全量 `rust/docs/**/*.md`；建设多架构签名 `rust-release.yml`（Ed25519 + SBOM，默认 `UPGRADE_MODE=idle`）。
- **移动端 UniFFI 换核（Web 达标后解冻）**：独立门控下基于唯一 Reducer 对齐 `berry-client-uniffi` 核心 API + `SqliteStorage` + 绑定新鲜度 CI；坚持「换核不换 UI」，在现有 `android/app` 与 `ios/Berry` UI 壳下先替换 `data`/`BerryClient`（35.6K 生产 LOC），再按视图淘汰手写 `protocol/`（41.0K 生产 LOC）并清理 `*-next/` 原型。

---

## 4. 明确的非目标（保持优秀架构，绝不过度设计）

1. **不做 Android / iOS UI 壳重写**（只换数据/同步核，不动 Compose / SwiftUI 视图）；
2. **不上 K8s / Kafka / Redis 集群 / MySQL 分库分表**（榨干单机 MySQL 8.4 + 预留外置 trait 边界）；
3. **2.1 主线不做 MCP 维护泥潭**（纯 CLI-First；底层统一能力注册表天然保留未来 ~150 行按需挂薄 MCP 桥的能力）；
4. **不搞进程内动态 `.so` 重型插件内核**（坚持进程外标准协议 + `CapabilitySet` 隔离）；
5. **不保留旧 TS 协议与 Socket.IO 兼容回退**（物理删旧，不背双代债）。

---

## 5. 四波段实施计划（带任务编号与硬门禁）

### Wave 0（W1 · P0 止血 + 物理删死仓）
- `2.1-W0-01`：`berry-hub/src/http.rs` 收口 `require_human` / `require_bot_scoped` 封死 `bot-tools` 进 PTY 与 120+ 人类路由；补 `worker-tools` scope 与 `OnceLock` 缓存 `legacy_jwt_secret`。
- `2.1-W0-02`：迁移 `0040` 补 `sessions(dispatched_command_id)` 及全部 retention/audit 索引、修 `0038` collation、补 `delete_session_in_tx` 7 表级联删、分批防饥饿 Retention、拆读写 `MySqlPool` 与 `timeline` 并发限流。
- `2.1-W0-03`：上线 `POST /api/v1/auth/stream-ticket`（30s 一次性 ticket）覆盖 4 个实时流入口。
- `2.1-W0-04`：打归档 tag 后物理删除 `cli/`、`hub/`、`relay/`、`web-next/`、`deploy/` 与 18 旧 workflow，**并在同一原子提交中同步更新**根 `package.json` workspaces、`bun.lock`、`scripts/architecture/check.ts` 与 `.github/workflows/architecture.yml`（保留 `web/` RFC-001 检查与 `web/e2e/unified-weak-network.mjs`，退场已被 `rust/deploy/scripts/selftest.sh` 与 `berry-e2e` 取代的旧 TS `cli/hub` 连续性腿，防止破坏 `Architecture` CI）；移出默认成员中的 `berry-client-uniffi`（清 `basic-toml`）；`cargo-audit` 取消 `continue-on-error`。
- `2.1-W0-05`：生产宿主机停删 3 个 `berry.db` timer、归档清理 `/root/.berry-bot` 与过期 nginx/`.bak`；修 `DR-RUNBOOK.md` `--backup`、`nightly-backup.sh` 校验及 `berry-rust-sla.service` `--mysql-cmd` + `OnFailure=`。
- **Wave 0 门禁**：越权全 `403` · `EXPLAIN` 0 全表锁 · 仓库 -565.7K LOC / -119 CVE / -336 违规 · 宿主机 0 死 timer · CI 全绿。

### Wave 1（W2–W3 · 强大 `BerryEvent` + 单一引擎 + Wasm 瘦身 + 极稳对话）
- `2.1-W1-01`：`berry-protocol` 四层拆分 + `BerryEvent` 能力轴与 `extension.*` 命名空间。
- `2.1-W1-02`：`berry-domain` 收敛 3→1 唯一 `SessionProjection` Reducer，接入 `fold_delta` + 可消费 `SessionCheckpoint` + `append_events` 批写 + `session_state` 脏列写 + 剥离 Subagent `liveText`。
- `2.1-W1-03`：Wasm 2.1 瘦身至 `gzip-9 ≤ 480 KB` + 接入 `twiggy` CI 符号门禁。
- `2.1-W1-04`：做厚 `berry-runner/src/kit/`（`stdio-jsonl-kit` + 全 Adapter `TurnActivityAxes` + 全 PGID 铁血强停 + `spawn_prompt` Drop 守卫 + `WarmProcess` 定时回收 + 持久化 Receipt + 异步 Spool + 补齐 Pi）。
- **Wave 1 门禁**：Wasm `≤ 480 KB` · 黄金 trace 0 Reducer 分叉 · 4 端强停 0 孤儿孙进程 · 断连重连 0 丢消息/回执 · MySQL 全集测绿。

### Wave 2（W4–W6 · 纯 CLI-First + 真流式模型网 + 统一通知/任务/附件/插件 + 原生 v1 Web）
- `2.1-W2-01`：**纯 CLI-First 落地**：`berry-tools` + Hub `POST /api/v1/tools/call`（补全全部 6 桩与路由）+ `< 1,000` 行极薄 Rust `berry` CLI + 彻底删除 4 家 Adapter 的 MCP 桥接/配置胶水；前端识别美化 `berry` 命令卡片。
- `2.1-W2-02`：**跨 Runtime 真流式模型网关**：四协议真流式 SSE + keepalive + 无损 IR（图片 / Gemini 工具名 / Anthropic thinking 签名）+ 超时/热重载/多源冗余切换。
- `2.1-W2-03`：**统一通知/任务/附件/删叉退/插件**：`Arc<BroadcastEnvelope>` 零重复解析 + 真 Outbox 单轨通知 + `session_tasks` 队列/定时增强 + 多附件/大附件分块传图全链路 + 消息删除/分叉/回退原子语义 + 轻量进程外 `berry-plugin` SPI 与 2 个官方样例插件。
- `2.1-W2-04`：**原生 v1 Web & 删 `shared/`**：Schema 生成 `web/src/protocol-v1/` 删 `shared/`；按域直连 `/api/v1` 删 178 `RouteDef`；Wasm 轻 selector 直读 `SessionView` 退场 `events`/`projection`/`message-window` & `socket.io-client`；清 Web 剩余 42 条环（RFC-001 归零）。
- **Wave 2 门禁**：Runner 0 MCP 胶水 & `berry` CLI 全绿 · 模型网关 TTFT `≤ 2s` 且传图全通 · 全仓 RFC-001 **0 违规** · Web 翻译壳 `≤ 2K LOC` · 删/叉/退并发 100% 一致 · 插件隔离绿。

### Wave 3（W7–W9 · 跨平台发布 + 可观测/DR + 5 分钟 CI + 移动端换核）
- `2.1-W3-01`：macOS `codesign`/TCC 自升级与早期崩溃回滚 + Windows 编译恢复 + 多架构签名 `rust-release.yml`（Ed25519 + SBOM，`UPGRADE_MODE=idle`）。
- `2.1-W3-02`：Hub Prometheus `/metrics` + SQL 慢查询日志 + `AppState` 25+ Map 有界 LRU + 异地加密备份 + 周度 `berry-rust-restore-drill.timer`。
- `2.1-W3-03`：`cargo-nextest` CI 压至 `≤ 5m` + 96 处 Action 升 Node 24 与 40 位 SHA 锁 + `bun audit`/`vite` bundle 硬阻断 + 全量 `rust/docs/**/*.md` A4 链接门禁。
- `2.1-W3-04`（Web 达标解冻后）：独立门控对齐 `berry-client-uniffi` 核心 API 与 `SqliteStorage` + 绑定新鲜度 CI → 启动 Android/iOS 数据层「换核不换 UI」并清理 `*-next/` 原型。
- **Wave 3 门禁**：CI `≤ 5m` & 100% SHA 锁 · `/metrics` + SLA + 周度 DR 闭环 · macOS 0 TCC 失权 · Windows 绿 · UniFFI 对齐 ≥ 90%。

---

## 6. Berry 2.0 → 2.1 量化硬指标总表

| 指标 | Berry 2.0 实测（`51651596`） | Berry 2.1 硬目标 |
|---|---|---|
| **Wasm 体积（gzip-9 / 余量）** | `605.3 / 614.4 KB`（余 `9.1 KB / 1.48%`） | `≤ 480 KB`（余量 `≥ 20%` + `twiggy` 门禁） |
| **事件 Reducer 数量 / 分叉** | 3 套平行实现 / 8+ 处已证实分叉 | **1 套（`berry-domain`） / 0 分叉**（启用 `fold_delta`） |
| **能力控制面形态** | 4 家 Adapter 维护 MCP 胶水 + `mcp_http` 6 桩 | **纯 CLI-First（`< 1K` 行 Rust `berry` CLI + `/api/v1/tools/call`，0 MCP 胶水）** |
| **对话稳态与强停/自愈** | 仅 Claude PGID 强杀；Receipt 仅内存；`TurnActivityAxes` 未接 | **4 端全 PGID 强杀；持久化 Receipt；停机/堵塞准确可见；断连自愈 0 丢** |
| **跨 Runtime 模型网关** | `60–180s` TTFT（整包缓冲）；丢图/thinking 签名/Gemini 名 | **`≤ 2s` TTFT（真流式+keepalive）；多模态与 IR 0 丢失；多源冗余** |
| **附件 / 删叉退 / 子 Agent / 插件** | 网关丢图；Subagent `liveText` 进宽行；无插件 SPI | **分块多附件传图；原子删/叉/退；子 Agent 独立强停；5 类进程外插件槽** |
| **线上 P0 安全与锁隐患** | `bot-tools` 可开 PTY；`sessions` 无索引全表锁；4 端点 `?token=` | **0 越权；0 全表锁；100% 30s `stream-ticket`** |
| **遗留 TS / Web 壳 / RFC-001** | `565.7K` 死 TS / `50.8K` Web 壳 / `383` 违规 / `bun` 267 CVE | **`0 LOC` 遗留 TS / `≤ 2K` Web 薄核 / `0` 违规 / `0` critical·high CVE** |
| **CI 耗时与供应链锁定** | `11–12m`（Node 20）；0% SHA 锁；`cargo-audit` 不阻断 | **`≤ 5m`（Node 24）；100% 40 位 SHA 锁；双 audit + bundle 硬阻断** |
| **可观测、SLA 与容灾** | 0 `/metrics`；SLA 漏 lag/告警；同机 RPO≥24h；0 DR 演练 | **`/metrics` + 慢日志 + SLA 告警 + 异地加密备份 + 周度自动 DR 绿** |
