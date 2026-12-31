# Berry 2.1 整体架构方案与实施路线图（v2.1-final · GO）

> - **版本与日期**：Berry 2.1 Overall Architecture Blueprint (v2.1-final) · 2026-12-30
> - **基线快照**：`HEAD c7ddef4f`（代码基线 `51651596`，`main` = `rust-rewrite`，Berry 2.0 生产全绿基线）
> - **状态**：`v2.1-final 定稿 · 15 代理多轮实证审计与对抗压测已全量合流 · Ready for Wave 0（暂未动工代码）`
> - **适用范围**：全仓 Rust Core（`rust/`）、Web 壳（`web/`）、移动端（`android/`、`ios/`）、CI/CD（`.github/workflows/`）与生产运维基线
> - **方法**：两轮多代理 `workflow` 实证研究——① 六域源码/CI/线上字节剖析 + 首席架构师综合；② 12-27~12-30 三天 577 次提交法医复盘 + 本机 `dsh@0.3.0-rc.5`（Cordis）插件源码级解剖 + 8 项代码级对抗压测与盲区修补
> - **上游真源**：架构宪法 [`../architecture-constitution.md`](../architecture-constitution.md) · 避坑手册 [`../pitfalls.md`](../pitfalls.md) · 2.0 结项总账 [`berry-2.0-master-backlog.md`](berry-2.0-master-backlog.md) · W5-6 统一事件与状态 [`berry-2.0-unified-events-and-status.md`](berry-2.0-unified-events-and-status.md) · 内置模型网关 [`../model-gateway.md`](../model-gateway.md)
> - **Parity 归并（2026-12-31）**：[`berry-2.1-parity-addendum.md`](berry-2.1-parity-addendum.md)——旧 TS 栈 93 项 Parity 缺口的逐项去向、新增任务 `2.1-W0-06` / `W1-05` / `W1-06` / `W2-05` / `W3-05` 与 Web Parity 100% 门禁；本文件 §4–§6 已同步增补

---

## 0. 架构愿景与九大核心原则

> **Berry 2.1 一句话主题**：**「止血删旧、单核归一、对话极稳、网关互联、CLI-First、解耦可插拔」**
> 在 Berry 2.0 完成 Rust 化与全仓 37/37 巨石清零的基础上，2.1 彻底卸载 565K 遗留 TS 与 50K Web 翻译壳，拔除线上 P0 安全与数据库全表锁隐患，以 Cargo feature 切分收敛唯一事件内核并守住 Wasm `≤ 480 KB`，以**纯 Rust 薄壳 `berry` CLI-First + 跨沙箱 `ToolTransport`** 取代脆弱的 4 家 MCP 注入胶水，借鉴 **DSH Overlay + 生命周期精华（去其同进程崩溃传染与 `!!js`）** 落地三层进程外插件体系，全面做稳对话、跨 Runtime 真流式模型网、统一通知/任务/队列/多附件/删叉退与子 Agent 组件。

### 九大不可违背原则（Owner 拍板）
1. **前所未有强大的 `BerryEvent`**：分层通用协议，接任何 Agent（Claude / Codex / DSH / Pi / 任意 ACP / CLI / HTTP / SDK / 自定义 Agent / 子 Agent / 插件）都游刃有余，同时按 feature 隔离守住 Wasm `≤ 480 KB`。
2. **对话极稳（可知 · 可控 · 强停 · 自愈 · 冗余）**：实时准确知道何时停下、消息是否发出/排队/堵塞；统一结构化错误处理与自动切源兜底；全 Adapter 进程组 PGID 铁血强停（零孤儿孙进程）；断连持久化 Spool + Receipt 自动自愈。
3. **跨 Agent Runtime 分布式模型中转网**：每个 `berry-runner` 都是一个独立真流式无损小模型网关，支持四协议（Anthropic / OpenAI Responses / Chat / Gemini）实时流式互转、状态头先到再切源、多图分块与独立数据面隔离，让不同机器/Agent Runtime 无缝共享彼此的本地模型（凭据零出机、零落盘）。
4. **纯 CLI-First 能力控制面（极薄 Rust `berry` CLI）**：以单一能力注册表（`berry-tools`）+ Hub 单一执行面（`POST /api/v1/tools/call`）+ 跨平台 `ToolTransport`（零 env 明文令牌）为核，2.1 主线**只做 `< 1,000` 行纯 Rust 薄壳 `berry` CLI**，彻底砍掉 4 家 Adapter 的 MCP 桥接胶水；支持两阶段异步人类审批（永不撞 Bash 超时）与 `local/*` 本机工具路由（`skill_lookup`/`display_image`）；底层保留统一注册表（未来若需对接无 Shell 外部 MCP 客户端，随时 ~150 行套薄桥，零返工）。
5. **统一架构（事件 · 通道 · 消息 · 通知 · 推送 + 定时任务 & 消息队列）**：单一事件流驱动全部通道与推送（真 Outbox 重试，终结双轨）；定时任务（Repeat/Cron）与消息队列（Queue/Scheduled Send）一等公民化，单 MySQL 表模型克制不过度设计。
6. **高度解耦与借鉴 DSH 精华的轻量插件化体系**：采用声明式 `{id, slot, runtime, capabilities, config}` + **5 层确定性 Overlay（RFC 7396 Merge Patch、纯数据零 `!!js`、纯 Rust YAML 1.2）** + **Tier 0/1/2 三层运行时（进程外隔离）** + `PluginScope` RAII/PGID 自动清理 + `volatile` 无重启热更；插件工具一次挂载自动成为 `berry` CLI 子命令。
7. **多附件 · 大附件 · 多模态图片全链路**：多附件并发分块流式上传（校验/配额/防孤儿）→ Runner → 跨协议模型网关分块无损传图 → Agent 产物/生成图回传预览。
8. **对话历史操作一等公民（删除 · 分叉 Fork · 回退 Rewind）**：统一写栅栏 + `(expectedEpoch, expectedLastSeq)` 乐观锁 + 前置强停活跃 Subagent + `epoch_cuts` 继承指针（替代物理全量复制），与 Checkpoint、搜索索引、附件、待发队列严格一致。
9. **子 Agent 与多 Agent 组件体系**：Subagent / Peer / Bot Worker / Workflow 统一父子谱系与生命周期，可单独查看与独立强停，垂直拆表剥离 64KB `liveText` 防写放大，按 `SessionKind` 严守最小权限。

---

## 1. 三天实战复盘（12-27 ~ 12-30 · 577 次提交）→ 10 条「永不再犯」结构性铁律

> 复盘范围：`2c7898f9 → c7ddef4f` 共 **577 次提交**（含 62 次 `fix` 提交与 12-30 跨 4 域 36 项深度审计）。这三天踩出的 10 大故障家族，全部固化为 Berry 2.1 的硬不变量：

| # | 三天真实故障家族（代表提交） | 2.1 必须机械执行的「永不再犯」结构性铁律 |
|---|---|---|
| **I-01** | **陈旧 Wasm 制品写爆手机 `localStorage` 致全员无法发消息**（`ab27d01f`, `d5b6a175`, `d3ba534a`） | `check-wasm-fresh` 源哈希 + 逐字节校验 + `twiggy`（`≤480KB`）锁死在 CI 与 `deploy-web.sh`；**彻底下线 `localStorage` 存整会话镜像**，切 IndexedDB + 轻游标，配额异常显式告警 |
| **I-02** | **热路径中文 UTF-8 切片 Panic 打死 WS 读循环成幽灵连接；半开写卡死 15m；`drain` 饿死 1h**（`0bae36f3`, `5a5fa730`, `65e93f12`, `cb8a4c5b`） | 每条 WS 强制「独立写任务 + 有界写超时 + 外层 `catch_unwind` 必走离线清理」；存活仅认 Hub 主循环响应帧；脱敏/摘要脱离帧循环并禁字节切片；所有门控位（drain/hold/lease/cooldown）必须带硬 TTL 租约与看门狗 |
| **I-03** | **前端 4 层影子状态脑裂（`agentStateVersion` 盖写卡死提问卡、误杀下轮、未读乱跳）**（`db6f443c`, `43f34d73`, `8b1ee9be`, `08f19d76`） | 物理绞杀 50.8K 翻译壳与影子层，Web 直读 Wasm 单一 `SessionView`；已读游标与内容分类唯一真源锁死 Rust，所有取消定时器绑定 `turn_id` 围栏 |
| **I-04** | **3 套平行 Reducer 8+ 语义分叉、双发 Stall 与重复 legacy Notice**（`2a0248a1`, `dec27442`, `3100e504`, `474a6421`, `3542a7ee`） | `berry-domain` 为唯一归约真源（按 Cargo feature 隔离 Hub/Wasm），`berry-testkit` 黄金 trace 强制 0 分叉；互斥态全 `enum` 化；撤销旧 `Notifier` 与 Runner Stall 计时器，统一走同事务 `notice_outbox` + `notification_state` |
| **I-05** | **轻快照膨胀（20.2→44.5 KB）与整会话深克隆卡死首屏**（`51651596`, `3dbf6251`, `a0ef0131`） | `read_consistent_snapshot(light=true)` 下推 SQL 仅查活跃/非终态记录 + 垂直拆表剥离 `liveText`/`diffs`；CI 锁死 `<50KB`（目标 `<15KB`）单测红线；Wasm 暴露轻量 `sessionId` selector 禁热路径整树深克隆 |
| **I-06** | **Nginx 泄露 62,214 条 `?token=`、`bot-tools` 可开 PTY、MCP 轻信自报头、argv 漏 token**（`83c87cb9`, `c068a1d3`, `29130a35`） | `require_human` 默认拒全部工具令牌；SSE 切 `fetch()+ReadableStream` Bearer 头、WS 切重连自动换票的 30s `stream-ticket`；Agent 经 `ToolTransport`（`0600` 本地 socket）实现子进程 `env` 与 `argv` 零明文令牌 |
| **I-07** | **静默 CI（`continue-on-error`）掩盖 CVE、Rust 1.101 新 lint、Linux `ETXTBSY` 与测试串宿主环境**（`3100e504`, `6eb07ca9`, `4c78787a`, `6fca059b`） | 严禁对安全/体积/架构门禁设 `continue-on-error`，Action 100% 锁 40 位 SHA，固定 `rust-toolchain.toml` + 严格 Clippy；`kit/` 进程启动器统一内置 `ETXTBSY` 退避与 PGID；测试强剥全部宿主 `BERRY_*` |
| **I-08** | **DSH/ACP/Claude/Codex 流式乱序、Sidecar 落后双发与静默超时猜停机 5 连补**（`507682ae`, `f7547f83`, `c098a284`, `10db730d`, `8d0c309d`） | `kit/` 抽 `stdio-jsonl-kit` 与单出口顺序化 Outbox；全量 Adapter 接入 `TurnActivityAxes` + `CommutativeTurnEndReading` + 负 PGID 强杀；真实 CLI 抓包夹具守门四端映射 |
| **I-09** | **按行数机械拆巨石一次引入 42 条 RFC-001 环；总账虚报已上线与 18 条死链**（`6eb07ca9`, `fd9485be`, `8f1403c1`） | 物理退场遗留 TS 栈使全仓 RFC-001 归零；模块拆分强制遵循单向 DAG（`types→helpers→core→view`）；A4 链接校验覆盖全量 `rust/docs/**/*.md`；关闭任务强绑 commit + 命令结果 + 部署收据 |
| **I-10** | **并行迁移撞号停机 53m、宽行重写延迟 147s、超长 `call_id` 拒收、无索引 `FOR UPDATE` 全表锁**（`0d8daae1`, `61f6a659`, `c2666813`, `3e0f90fa`） | `0040` 补齐 12 处高频索引消除全表锁；`session_state` 垂直拆表降热行 `<16 KB`；大表 `session_events`（3.38 GB）DDL 强制独立在线预执行；单 REPEATABLE READ 事务读快照、读路径禁同步写 |

---

## 2. Berry 2.1 目标系统全景图与 Crate 演进地图

```text
┌─────────────────────────────────────────────────────────────────────────┐
│                            Clients & Control                            │
│  Web (原生 /api/v1 + fetch-SSE + BerryClientWasm ≤480KB, 0 core-bridge) │
│  Android / iOS (Wave 3 UniFFI 换核不换 UI · 期间保留只读 contracts/)     │
│  `berry` 纯 Rust 薄壳 CLI (<1K LOC, --json/--table, 零配置服务全端)      │
└───────────────┬─────────────────────────────────────────┬───────────────┘
                │ HTTPS /api/v1 + Header/Ticket WS/SSE    │ ToolTransport (0600 Sock / Pipe / Loopback)
                ▼                                         ▼
┌─────────────────────────────────────────────────────────────────────────┐
│                         berry-hub (Control Plane)                       │
│  Auth & Capability Gate (require_human / require_bot_scoped / worker)   │
│  Single Tool Surface (`berry-tools` 注册表 + 异步参数哈希审批 + 审计)     │
│  Single Reducer (`berry-domain[hub-projection]` + 扩列 Checkpoint)       │
│  Unified Realtime (`Arc<BroadcastEnvelope>` 零重复解析 + Delta Coalesce) │
│  Unified Notice / Task / Queue / File (真 Outbox 重试 + 多附件分块)      │
│  Plugin Host Tier 2 (Signed Webhook / HTTP) + `/metrics` + 有界 LRU     │
└──────────┬─────────────────────────────────────────────┬────────────────┘
           │ write_pool(10) / read_pool(22 RO)           │ 控制面 /ws/v1/runner
           ▼                                             │ 数据面 /ws/v1/runner-relay (模型分块隔离!)
┌─────────────────────────────────┐  ┌───────────────────▼────────────────┐
│      MySQL 8.4 (berry-store)    │  │   berry-runner × N (Agent Runtime) │
│  0040 完整索引 (0 全表锁)        │  │  ┌──────────────────────────────┐  │
│  session_state 垂直拆表(<16KB)   │  │  │ kit/ 统一底座 (stdio-jsonl +  │  │
│  epoch_cuts 指针(0 复制放大)     │  │  │ PGID 强停 + TurnActivityAxes +│  │
│  session_checkpoints 含投影 JSON │  │  │ 异步 Spool + 持久化 Receipt)  │  │
│  分批防饥饿 Retention + 周度 DR  │  │  └──────┬───────────────────────┘  │
└─────────────────────────────────┘  │  Adapters + Tier 1 插件(PGID 隔离)  │
                                     │  `ToolTransport` 路由 local/* & hub│
                                     │  ┌──────────────────────────────┐  │
                                     │  │ 内置模型网关 (:18790)         │  │
                                     │  │ 四协议真流式(先验头再发200)   │  │
                                     │  │ 跨 Runtime 共享 + 分块传图    │  │
                                     │  └──────────────────────────────┘  │
                                     └────────────────────────────────────┘
```

### Workspace Crate 演进地图（2.0 → 2.1）
| Crate / 目录 | 2.0 现状（`51651596`） | 2.1 目标定位 |
|---|---|---|
| `berry-protocol` | 单一 15.1K 行巨包（混杂事件/RPC/`schemars`/`sha2`） | 四层拆分：`berry-protocol-events`（可选 `event-ser` feature，wasm32 关闭）+ `berry-protocol-rest` + `berry-protocol-runner` + `berry-protocol-schema` |
| `berry-domain` | 5.3K 行，与 store/client-core 三套并存（8+ 分叉） | **唯一权威纯状态内核**，按 Cargo features 切分：默认轻核心（Wasm 共享）+ `hub-projection` + `notice-copy`（仅 Hub） |
| `berry-tools`（原 `berry-mcp`） | 734 行 MCP 矩阵，与 Hub/Runner 三轨割裂 | **统一工具能力内核**（注册表 + Schema + `CapabilitySet` + 异步 `args_sha256` 审批 + 插件联邦），驱动 Hub 与 `berry` CLI |
| `berry-cli`（`berry` 二进制） | 无（旧 TS `cli/` 357K 行已冻结） | **< 1,000 行纯 Rust 静态薄壳 CLI**，走 `ToolTransport`（`local/*` + `hub/*`），零配置服务全部 Agent / 脚本 / 运维 |
| `berry-plugin` | 无 | **< 1,500 行轻量插件契约与监督器**（5 层 Overlay + RFC 7396 Merge Patch + `PatchIndex` + `CapabilitySet` + Tier 0/1/2 监督） |
| `berry-store` | 单 16 池、46 行/44MB 宽行、无索引 `FOR UPDATE`、仅 `turn_json` checkpoint | `write_pool(10)`/`read_pool(22 RO)` + `0040` 索引 + `session_state` 垂直拆表（`<16 KB`）+ `epoch_cuts` + `checkpoints.projection_json` + 分批 Retention |
| `berry-hub` | `bot-tools` 越权、6 桩 MCP、无 `/metrics`、双轨通知 | 严格人/机鉴权 + 单一工具执行面 + 预序列化广播 + 真 Outbox 单轨通知 + `/metrics` + 独立 `/ws/v1/runner-relay` 数据面 |
| `berry-runner` | 3 端复制 19.3K 传输、4 家 MCP 胶水、假流式网关 | 做厚 `kit/` + 删全量 MCP 胶水（切 `ToolTransport`）+ 全 PGID 强停 + 真流式无损网关 + macOS TCC 自升级 + Windows 恢复 |
| `berry-client-wasm` | `605.3 / 614.4 KB` gzip（仅余 9.1 KB） | **`≤ 480 KB` gzip**（关 `event-ser` + 无 `tokio`/`tracing` + `sessionId` selector + IndexedDB 替代 `localStorage` + `twiggy` 门禁） |
| `berry-client-uniffi` | 0 生产引用，在默认成员中拖慢 CI & 带入 `basic-toml` | 移出默认 workspace（独立门控），Wave 3 对齐 API 并执行 Android/iOS「换核不换 UI」 |
| `cli/` `hub/` `relay/` `web-next/` `deploy/` | 565.7K+ LOC 死仓（119 CVE / 336 RFC-001 违规） | **Wave 0 移出 `typescript` 后打归档 tag 物理删除**；`shared/` 抽静态 `contracts/` 后于 **Wave 3 移动端换核后** 物理退役 |

---

## 3. Berry 2.1 七大架构支柱详细方案（已合流全部 8 项压测补丁）

### P1 · P0 安全止血、MySQL 锁与索引治理、宿主机清场
- **权责边界收口**：
  - `berry-hub/src/http.rs`：`require_client` 默认拒绝全部工具令牌（成为 `require_human`），新增显式白名单 `require_bot_scoped` 仅放行 `/api/v1/tools/call`、`/api/v1/bots/{own}/items*`、`/api/v1/peer/*`、`/api/v1/session-tools/*`，彻底封死 `bot-tools` 访问 `/ws/v1/terminal`、`/ws/v1/client`、`files`、`push`、`bind` 与会话删除；
  - `auth.rs` 增加 `worker-tools` scope 与短效（`≤ 2h`、按 turn 续期）能力令牌；`OnceLock` 缓存 `legacy_jwt_secret`；废除 `BERRY_HUB_TOKEN` 混用兜底；
- **A-07 实时流去 `?token=`（防重连 401 死循环补丁）**：
  - **SSE 端**：放弃浏览器原生 `new EventSource(url)`（断线自动复用原一次性 ticket URL 必死循环 `401`），改用 **`fetch() + ReadableStream`** 直接在 Header 传 `Authorization: Bearer`（免 URL 凭据）；
  - **WS 端（`/ws/v1/client`、`/ws/v1/terminal`、`/ws/v1/runner`）**：上线 `POST /api/v1/auth/stream-ticket`（30s TTL、一次性、绑定 `(principal, path, session_id?)`），**`ws_browser.rs` 与 `terminal.ts` 每次重连前异步调用 `mintTicketUrl()`**；Hub 对过期/已消费 ticket 返回专用 `401 ticket_expired` 码，与“鉴权失效登出”清晰区分。
- **数据库 `0040` 止血与池隔离（按线上实测表体量分级 DDL 红线）**：
  - **迁移 `0040`（仅作用于线上 `≤ 75 MB` 表，总耗时 `< 3s`，安全走 `hub-swap.sh` 30s 启动门禁）**：补建 `sessions(dispatched_command_id)`（1.17 MB）、`sessions(active_turn_id)`、`session_tool_records(session_id, status)`（74.6 MB）、`telemetry_events(received_at)`（55.3 MB）、`model_call_audit(caller, id)`（13.0 MB）、`commands(updated_at)`、`notice_outbox(state, created_at)`、`notification_deliveries(first_try_at)`、`notice_acks(acked_at)`、`notification_state(last_sent_at)`、`model_usage_daily(day, namespace)`、`file_uploads(status, updated_at)`；统一 `0038` 表为 `utf8mb4_unicode_ci`；
  - **大表 DDL 硬红线**：`session_events` 线上已达 **255 万行 / 3.38 GB**，Wave 1 涉及该表的索引/提取列**严禁**放进 `hub-swap.sh` 30s 门禁，必须走独立在线预执行（`ALGORITHM=INPLACE, LOCK=NONE` 或 `gh-ost` + 幂等预检）后再换装；
  - `maintenance.rs::delete_session_in_tx` 补全 7 张漏删子表；`retention.rs` 改按索引 `LIMIT 5000` 循环 + 游标推进（超期未结算流 7d 硬 TTL 消饥饿）；
  - **单机双池预算校准**：拆分为 `write_pool(10)`（短写事务）与 `read_pool(22, READ ONLY)`（总连接严格可控，禁止 RYOW 混用池）；`timeline.rs` 无界 `join_all` 改单条批量 SQL 或 `buffer_unordered(4)`。
- **生产宿主机清场**：停删 3 个死库 `berry.db` SQLite timer，归档后移除 `/root/.berry-bot`（2.7 GB）与过期 nginx 配置/`.bak`。
- **退出门禁**：越权集测 `bot-tools` 访 PTY/人类路由全 `403`；`EXPLAIN` 证实 `accept_dispatched_command` 走索引；SSE/WS 断线重连 100 轮零 401 死循环；宿主机 0 死 timer。

---

### P2 · 前所未有强大的 `BerryEvent`、Feature 切分的 3→1 单核、垂直拆表与 Wasm `≤ 480 KB`
- **`BerryEvent` 2.1 分层与万能 Agent 能力轴**：
  - 拆分 `berry-protocol` 为 `berry-protocol-events`（核心事件，设可选 `event-ser` feature，**wasm32 默认关闭**）、`berry-protocol-rest`、`berry-protocol-runner`、`berry-protocol-schema`；
  - 保持 wire v1 100% 前向兼容（`#[serde(other)]` + `capabilities`），补齐通用能力轴与 `extension.*` 自定义事件命名空间；收敛 `NoticeData` 重复键与 `SessionDto` 冗余状态，消除热路径 12 处 `#[serde(flatten)]`。
- **破除 3→1 Reducer 与 Wasm 体积的 Catch-22**：
  - `berry-domain` 按 Cargo features 严格切分：**默认纯核心**（零文案、无 25 列宽结构，Wasm/Store 共享状态机）+ **`hub-projection`**（仅 Store/Hub 启用）+ **`notice-copy`**（英文/中文文案仅 Hub 生成，Wasm 只消费 `code + params`），彻底修复 8+ 项分叉且绝不把 Hub 宽投影灌进 Wasm；`berry-testkit` 黄金 trace 强制三端 0 分叉；
  - **Wasm 2.1 瘦身（目标 `gzip-9 ≤ 480 KB`，回收 120–180 KB）**：关闭 wasm32 的 `event-ser`（`ClientNotification::Event` 透传 `RawValue` 或仅下发增量 `StateChange`）；移除 `SessionView` 冗余 `Deserialize`；wasm32 下 `berry-client-core` 用单线程 **`Rc<RefCell> + futures-channel + futures_util::select!`** 替换 `tokio::sync`/`tokio::select!` 并去除 `tracing`；下线 `localStorage` 整会话镜像改用 IndexedDB + 轻游标；CI 引入 `twiggy top/diff` 符号门禁（**禁用 `wasm-opt -Oz`**，已实证反增 gzip `+45.6 KB`）。
- **存储写放大根治（解决 980 KB/行）与可消费 Checkpoint**：
  - **垂直拆表 `session_state`**：将 `diffs`、`subagent_live_text`（64 KB/个）、`terminal_history`、`artifacts` 迁出主热行，使 `session_state` 主热行压至 **`< 16 KB`**，叠加 `DirtyFacets` 局部列更新与 `append_events` 分块多行 `INSERT` + 单条 `UPDATE sessions`；
  - **扩列 `session_checkpoints`**：新增带 schema 版本号的 `projection_json` 列（原表仅存 `turn_json`），并随 `rewind`/`delete` 同步清理，由此真正激活 `rebuild_session_state` `O(Δseq)` 增量重建；
  - `read_consistent_snapshot(light=true)` 下推 SQL 仅查非终态工具并将 `session_read_state` 纳入同一 `REPEATABLE READ` 事务；关闭旧回滚窗后 Contract 迁移清理死表 `turns`。
- **退出门禁**：Wasm `gzip-9 ≤ 480 KB`；黄金 trace 0 Reducer 分叉；线上 `session_state` 主热行 `< 16 KB`；`append_events` 每批 ≤ 2 次 SQL 往返。

---

### P3 · 极稳对话引擎、强停自愈、原子删/叉/退（`epoch_cuts`）与子 Agent 组件
- **精确停机判定 & 端到端投递/堵塞可见性**：
  - 全量 Adapter 强制接入 `berry-domain::TurnActivityAxes` + `CommutativeTurnEndReading` + `turn_id` terminal fencing，根除静默超时猜结束；
  - 显式端到端投递/堵塞态（`draft → queued → dispatched → accepted → running → settled / blocked / indeterminate / failed`），实时上报堵塞原因；持久化 `Outbox.pending_receipts` 防重启丢回执；`Spool` 文件 I/O 异步化移出全局互斥锁。
- **全错误治理、铁血强停与统一 `kit/`**：
  - 4 个 Adapter 统一接入 `diag::classify_error_kind_v2`、统一 `process_group(0)` + 负 PGID `SIGKILL` 强杀整棵进程树、内置 Linux `ETXTBSY` 退避；`spawn_prompt` 加 Drop 清理守卫、reader panic 释放 `pending`、后台定时清扫 `WarmProcess`；
  - `berry-runner/src/kit/` 抽 `stdio-jsonl-kit` 消除 3 端 19.3K LOC 重复传输并补齐 Pi；macOS 自升级接入 `codesign` 保持 TCC 身份且 `apply_staged_at_start` 前置至 `main()` 最早期确保 3 次崩溃必回滚；补 4 处 `#[cfg(unix)]` 恢复 Windows 编译。
- **Delete / Fork / Rewind 统一写栅栏 + `epoch_cuts` 继承指针（根治裂脑与 3.38 GB 膨胀）**：
  - `delete` / `rewind` / `fork` 全部共用统一 session 写栅栏 + **`(expectedEpoch, expectedLastSeq)` 乐观锁**；执行前强停全部活跃 Subagent、暂停或重绑关联 `session_tasks`、清除 `session_checkpoints`、`runner_resume_prompts` 与 `native_session_id`（`delete` 同样推进 epoch，根治下轮 resume 读回已删原生历史）；
  - 用 **`epoch_cuts(session_id, epoch, parent_epoch, cutoff_seq)` 继承指针**替代 `fork.rs::replay_events` 事务内全量物理复制，彻底遏制 `session_events` 3.38 GB 膨胀；前端显式区分原生回退与有损 `seedHistory` 降级。
- **子 Agent 与多 Agent 组件一等化**：
  - 统一 Subagent / Peer / Bot Worker / Workflow 父子谱系与独立状态机，支持前端展开与**独立强停单个子 Agent**；`liveText` 独立子表存储不污染主热行，严格按 `SessionKind` 隔离权限。
- **退出门禁**：4 端通过「强停 0 孤儿孙进程 / 断连 0 丢消息回执 / 429·500·挂起自愈 / 精确停机」e2e 矩阵；并发删/叉/退 0 裂脑且 0 整表事件复制；多子 Agent 并行 `/snapshot?light=1 < 15 KB` 且可单独强停。

---

### P4 · 分布式模型中转网：每个 Runtime 即真流式无损小模型网关（修复 4 重流式暗坑）
- **真流式四协议无损互转（发头时机与熔断修复）**：
  - 彻底移除跨协议 `"stream": false` 整包缓冲，改为上游 SSE → 流式 IR → 下游 SSE 增量直出；
  - **首包握手与流式期严格分离**：必须等待上游返回 HTTP 状态头后再向客户端发 `200 OK` 与周期 keepalive——上游返回 `429` / `5xx` 时在发头前直接透明切换备选 Runtime（杜绝“先吐 200 废掉熔断切源”死锁）；修复 `relay.rs::note_breaker` 将 `429` 与流内错误码计入熔断失败；
  - **无损 IR**：按前序 `ToolUse` 精确反查 Gemini `functionResponse.name`；保留 Anthropic `thinking.signature`、Gemini `thoughtSignature`、`reasoning_effort`/`tool_choice`/`stop_sequences`/`top_p`/`cache_control`/`response_format`；**端到端无损透传多模态图片**。
- **独立数据面、跨机大请求分块与精确计费**：
  - **突破 6 MiB 单帧上限 & 消除控制面队头阻塞**：将跨机模型流量剥离到独立数据面连接 **`/ws/v1/runner-relay`**（隔离 `/ws/v1/runner` 心跳与强停指令），并对超阈值多图请求体支持分块帧 **`hub.relay_req_chunk`** 突破 `MAX_VIA_BODY_BYTES = 6 MiB`；
  - **精确计费与防并发穿透**：`UsageTap` 改为轻量流式字段提取（防 `> 1 MiB` 生成图 SSE 行溢出弃析）；mid-stream 取消按估算输入 + 已吐字节记账；Hub 内存增 TTL `in-flight` 预算预占消除 `check_budgets` TOCTOU；
  - 补齐 `reqwest` connect/read/idle 超时、`model-gateway.json` 热重载、`api_key_file` 缓存、常量时间 token 比对、生产 Runner 默认注册目录源及 Pi 接入（凭据全程零出机、零落盘）。
- **退出门禁**：四协议两两跨转（含思考 + 工具 + 多图 >6 MiB）TTFT `≤ 2s`、IR 0 丢失；主源返回 429/503 在发头前无缝切备源；模型洪峰下 `/ws/v1/runner` 心跳与强停零阻塞。

---

### P5 · 纯 CLI-First 控制面、统一通知/任务/附件与借鉴 DSH 精华的插件架构

#### 5.1 纯 CLI-First 控制面（`berry` CLI + 跨沙箱 `ToolTransport` + 两阶段异步审批）
- **单一内核与执行面**：`berry-mcp` 演进为 **`berry-tools`**（零 SQL 唯一工具注册表），Hub 暴露唯一执行面 **`POST /api/v1/tools/call`**（补齐原 `mcp_http.rs` 6 桩与 2 条错配路由，彻底删除 Claude/Codex/DSH/Pi 4 家 Adapter 的 MCP 配置与 `mcp-bridge` 胶水）。
- **跨平台 / 跨沙箱 `ToolTransport`（零 env 明文令牌）**：
  - **Unix 默认**：使用短路径 socket（如 `/tmp/br/<8hex>.sock` 或 `<workspace>/.berry/t.sock`，规避 macOS 104 字节 `sun_path` 上限），向 Codex/DSH 沙箱显式追加路径放行，通过稳定符号链接热交接防 Runner 升级失联；**子进程 `env` 零 `BERRY_SESSION_TOKEN`**；
  - **Windows**：Named Pipe（`\\.\pipe\berry-...` + DACL）；**Docker / 严苛网络沙箱**：降级为每 turn loopback HTTP + 单向代理短 token；**人类终端 / Cron / CI**：自动回退 `BERRY_HUB_URL` + `BERRY_TOKEN`；
  - **本地与远程双路由**：`ToolTransport` 显式区分 **`local/*`**（Runner 本地执行 `skill_lookup`/`skill_list`/`display_image`，`display_image` 流式上传 Hub files API 并发射 `tool.image` 事件）与 **`hub/*`**（Runner 附带服务端作用域令牌转发 Hub）；对只读 `berry` 命令在 `plan`/`read-only` 模式下提供免审白名单规则。
- **两阶段异步人类审批（永不撞 Bash 10–120s 超时）**：
  - 触发人类审批时，`berry` 立即返回确定态 JSON `{"status":"pending_approval","approvalId":"..."}`（专用退出码）并干净退出；
  - Hub 落库绑定 **`args_sha256`**（防参数替换）的审批单并发射 `approval.requested`；人类在端上批准后，由 **Hub 服务端直接幂等执行该工具** 并将结果作为系统消息唤醒会话继续，零轮询烧 token、零 Bash 超时强杀。
- **极薄 Rust `berry` CLI（`< 1,000` 行）**：`berry --help` 按 Caller 动态裁剪可见子命令（`session` / `peer` / `task` / `notify` / `bot` / `file` / `model` / `plugin` / `call`），默认紧凑 JSON（含 `code` + `hint`）、人类 `--table`、支持 `--idempotency-key`、NDJSON 流式进度与大输出自动转附件引用；前端美化 `Bash("berry ...")` 卡片。

#### 5.2 统一通知/通道、定时任务/队列与多附件/多模态传输
- **统一实时与通知**：广播改 `Arc<BroadcastEnvelope>`（0 重复 JSON 解析）+ delta 合并；`notice_planner` `"sinks"` `await` 真实投递结果真正走 `notice_outbox` 5 次退避重试；收编旧 `Notifier` 终结双轨，`notice_states` 加有界 LRU。
- **定时任务与消息队列**：强化 `session_tasks`（Repeat / Cron / Queue / Scheduled Send）插队、重排、暂停/恢复、条件触发、失败退避与幂等防重，坚守单 MySQL 表模型不引外部 MQ。
- **多附件 · 大附件 · 多模态图片**：`files.rs` 支持多附件并发分块流式上传（断点恢复 / SHA-256 / 配额 / 孤儿清理）、缩略预览，端到端贯通发图 → 跨机模型网关分块无损传图 → 产物回传。

#### 5.3 借鉴 DSH 精华的 Berry 2.1 插件架构（`berry-plugin`）
> **设计哲学**：借用 `dsh@0.3.0-rc.5`（Cordis）的 **声明式 `{id, config}` + 确定性多层 Overlay + `PatchIndex` 溯源 + Scoped Auto-Dispose + `volatile` 无重启热更**；**坚决摒弃** DSH 的同进程崩溃传染、动态 `.so`/`!!js` 代码求值与整块覆写 `config` 陷阱（严守 `RUSTSEC-2024-0449` 使用纯 Rust YAML 1.2 解析，绝不引回 `serde_yaml`/`unsafe-libyaml`）。

- **5 层确定性 Overlay 栈（低 → 高，默认 RFC 7396 JSON Merge Patch，可选 `replaceConfig: true`）**：
  1. **Built-in Defaults**（编译期 Tier 0 默认行）
  2. **Hub / System**（`/etc/berry/plugins.d/*.yml`）
  3. **Machine / Runner**（`~/.berry/plugins.patch.yml`）
  4. **Workspace**（`<repo>/.berry/plugins.patch.yml` — **最小信任红线：仅允许调参/启停管理员已在 Machine/Hub 层 `trust.allow` 登记的插件，严禁引入未授信二进制或扩大 `CapabilitySet`**）
  5. **Per-Session / Per-Turn 临时 Overlay**（内存或 `0600` 临时文件，按指纹复用，作用域结束 RAII 自动销毁）
  - 合成期构建 `PatchIndex` 支持 `berry plugin dump-config --explain` 溯源；加载前强制 `refuse_secrets` 拒收明文密钥；严禁运行时回写静态配置文件。
- **3 层运行时 × 5 个固定插槽（`agent_adapter` / `tool` / `notify_channel` / `model_transform` / `conversation_hook`）**：
  - **Tier 0（Built-in Static Rust Crate）**：核心 4 Adapter、Telegram/ServerChan/Webhook、内置模型网关（零 IPC）；
  - **Tier 1（Managed Out-of-Process Stdio JSON-RPC 2.0）**：Runner 侧本地插件，复用 `kit/` + `process_group(0)` 负 PGID 强杀 + 心跳 + 退避重启 + 仅通 `ToolTransport`（零明文令牌）；
  - **Tier 2（Remote HTTP / Signed Webhook + SSE）**：Hub 侧团队/渠道服务（飞书/钉钉/企微/Slack），HMAC 常量时间验签，通知直连 `notice_outbox` 5 次退避重试。
- **Scoped 生命周期、3 模式总线与 `volatile` 热更**：
  - 状态机：`Discovered → Preflight(apiVersion + sha256 + CapabilitySet + refuse_secrets) → Spawning → Handshake → Active → Draining → Stopped | Faulted`；归属唯一 `PluginScope`（`Hub` / `Runner` / `Session`），`Drop` + `CancellationToken` + 负 PGID 原子清理；
  - 3 模式总线：**`observe`**（有界异步广播，绝不反压主对话）、**单调 `intercept`**（`pre_prompt`/`pre_tool_audit`/`policy.before_permission`，100–200ms 硬超时，**只允许收紧 `Auto→Prompt→HubEnforcedPrompt→Deny`，永不可放宽内核安全门禁**）、**`invoke`**（带 `idempotency_key` 的 RPC）；
  - 仅修改 Schema 标记的 `volatile` 字段时下发 `plugin/config_update` 原地生效不重启；`tool` 槽插件握手后自动联邦进 `berry-tools` 并暴露为 `berry plugin call <ns>.<tool>` CLI 命令。
- **标准配置示例（纯数据 YAML 1.2，零 `!!js`，零明文密钥）**：
  ```yaml
  apiVersion: berry.plugin/v1
  patches:
    - insert:
        - id: notify-feishu
          slot: notify_channel
          runtime: signed-webhook
          endpoint: "https://notify-bridge.internal.example.com/berry/feishu"
          scope: hub
          capabilities: { secretsEnv: ["FEISHU_SIGNING_SECRET"], netEgress: ["notify-bridge.internal.example.com"] }
          config: { outboxMaxRetries: 5 } # volatile

        - id: tool-jira
          slot: tool
          runtime: stdio-jsonrpc
          command: ["/usr/local/bin/berry-plugin-jira", "--stdio"]
          sha256: "<64-hex>"
          scope: runner
          when: { role: runner, envPresent: ["JIRA_API_TOKEN"] }
          capabilities: { toolsRegister: ["jira.*"], secretsEnv: ["JIRA_API_TOKEN"], approval: { writeTools: "hub_enforced_prompt" } }
          config: { baseUrl: "https://jira.internal.example.com", timeoutMs: 15000 } # volatile
    - id: model-gateway-local
      slot: model_transform
      config: { failover: { retryableStatus: [429, 502, 503], ttftBudgetMs: 2000 } } # RFC 7396 Merge Patch
  ```
- **已设计验证的 6 个首期插件蓝本**：`feishu-channel`（飞书双向通知审批）、`aider-http-adapter`（外部 Agent 适配）、`gateway-guard-router`（预算守卫/PII 脱敏/Cache 路由）、`project-memory-hook`（回合记忆注入与增量摘要）、`ops-patrol-workflow`（复用 `session_tasks` 定时巡检）、`policy-approval-guard`（100ms fail-closed 单调收紧守卫）。

---

### P6 · 物理删除遗留 TS 栈 & 按域绞杀 Web `core-bridge`（保护移动端与 CI 时序补丁）
- **步骤 1（Wave 0 · 原子前置依赖迁移 + 零风险删死仓）**：
  - **强制前置**：先将 `typescript` 提到根 `package.json` 并将 `scripts/architecture/graph.ts:4` 改为 `import ts from 'typescript'`（解除对 `cli/node_modules/typescript` 的暗链）；将版本真相源由 `cli/package.json` 迁至 `rust/Cargo.toml`；
  - 打归档 tag（`archive/legacy-ts-2026-12`）后物理删除 `cli/`、`hub/`、`relay/`、`web-next/`、`deploy/`，**同一原子提交同步更新**根 `package.json` workspaces、`bun.lock`、`scripts/architecture/check.ts` 与 `.github/workflows/architecture.yml`；
  - **19 个 Workflow 精确留删表**：仅删除 8 个纯旧 TS 发布/构建流（`build.yml`、`test.yml`、`release.yml`、`publish-run-release.yml`、`retry-cancelled-darwin.yml`、`push-relay-image.yml`、`ota-seed.yml`、`ota-distribute.yml`）；**明确保留** `rust-check.yml`、`architecture.yml`（仅留 `web/` RFC-001 & 弱网 e2e）、`berry-bot-android.yml`、`ios.yml`、`webapp.yml`、`fixtures.yml` 及 PR/Issue 辅助流（`auto-merge*`/`codex-*`/`issue-auto-response`）。
- **步骤 2–3（Wave 2 · 原生 v1 Web & 绞杀 `core-bridge`，暂保移动端契约）**：
  - 由 `berry-protocol.schema.json` 生成 `web/src/protocol-v1/` 替换 240 处 `@berry/protocol` 导入；按域直连 `/api/v1` 删 178 条 `RouteDef` 与 `routes-degrade.ts`；Wasm 轻 selector 直读 `SessionView` 下线 `events`/`projection`/`message-window` & `socket.io-client`（留 `≤ 2K` 薄核），清 Web 剩余 42 环；
  - **保护移动端硬规矩**：Wave 2 **严禁直接物理删除 `shared/`**（Android 6,396 条 JVM 测试与 iOS 黄金套件硬依赖 `shared/fixtures/**`/`tokens/`/`icons/`/`*.json`），先将静态只读资产抽至 `contracts/`，待 **Wave 3 移动端换核收口后再物理退役 `shared/`**。

---

### P7 · 可观测性、自动化容灾、5 分钟硬门禁 CI & 移动端换核
- **可观测与防泄漏**：Hub 暴露受保护 `/metrics`（p95/p99、WS/SSE/Runner 活跃数、广播丢帧、Outbox 深度、读写池水位）+ `sqlx` 慢查询日志（`> 200ms`）+ `AppState` 25+ Map 有界 LRU；`berry-rust-sla.service` 补 `--mysql-cmd`、环境变量传 token 与 `OnFailure=` 告警联动。
- **容灾闭环**：修正 `DR-RUNBOOK.md` `--backup`、`nightly-backup.sh` 纳入 `env-alert.env` 校验，上线定时异地加密备份与周度 `berry-rust-restore-drill.timer`。
- **5 分钟 CI 与强供应链门禁**：暂停的 `berry-client-uniffi` 移出默认 Cargo workspace（同时清零 `RUSTSEC-2026-0374 basic-toml`）；固定 `rust-toolchain.toml` + `cargo-nextest` 把 `rust-check` 压至 `≤ 5m`；全部保留 Action 升 Node 24 + 100% 40 位 SHA 锁；`cargo-audit`/`bun audit`/`vite build` bundle 预算全切硬阻断；A4 链接校验覆盖全量 `rust/docs/**/*.md`；新建多架构签名 `rust-release.yml`（Ed25519 + SBOM，`UPGRADE_MODE=idle`）。
- **移动端 UniFFI 换核（Wave 3 · Web 达标后解冻）**：独立门控对齐 `berry-client-uniffi` 核心 API + `SqliteStorage` + `check-uniffi-fresh.sh` CI；坚持「换核不换 UI」，替换 `android/core/data` 与 `ios/BerryClient`（35.6K 生产 LOC）后再渐进淘汰手写 `protocol/`（41.0K 生产 LOC），收口后物理删除 `shared/` 与 `*-next/` 原型。

---

## 4. 明确的非目标（坚持优秀架构，绝不过度设计）

1. **不做 Android / iOS UI 壳重写**（只换数据/同步核，不动 Compose / SwiftUI 视图）；
2. **不上 K8s / Kafka / Redis 集群 / MySQL 分库分表**（榨干单机 MySQL 8.4 + 预留外置 trait 边界）；
3. **2.1 主线不维护 MCP 注入泥潭**（纯 CLI-First；底层 `berry-tools` 保留未来 ~150 行按需挂薄 MCP 桥的能力）；
4. **不做进程内动态 `.so` / JS 插件运行时 / `!!js` 配置求值**（坚持进程外 3 层运行时 + `CapabilitySet` 单调收紧 + 纯数据 YAML 1.2）；
5. **不保留旧 TS 协议与 Socket.IO 兼容回退**（物理删旧，仅按时序保护移动端只读测试夹具至 Wave 3 收口）；
6. **不把 Parity 缺口修回旧 Web `core-bridge`**：旧 Web 可见缺口只在原生 v1 Web（`2.1-W2-04`）与 Rust 协议/中枢/CLI-First 收口，桥接层只做 Wave 2 前必要止损；
7. **不迁移已拍板的旧能力**：Passkey、Telegram 入站、语音、WorkGraph、附着式 session jobs、输入翻译（D5 Post-2.0）、PR awareness、Codex Desktop 侧车、旧 TUI/UsageQuery/旧诊断端点（清单见 addendum §3），新 Web 删除对应入口；
8. **Android/iOS 解锁前置**：原生推送整链（APNs/FCM/每设备密钥）与设备注册契约未就绪前不恢复移动端（`2.1-W3-05`）。

---

## 5. 四波段实施计划（23 项编号任务与硬门禁；含 Parity 增补 5 项）

### Wave 0（W1 · P0 止血 + 安全删死仓）
- `2.1-W0-01`：`http.rs` 收口 `require_human` / `require_bot_scoped` 封死 `bot-tools` 进 PTY 与 120+ 人类路由；补 `worker-tools` scope、`OnceLock` 缓存 `legacy_jwt_secret`、废 `BERRY_HUB_TOKEN` 混用；Web Terminal PTY 剥离敏感环境变量并设 `BERRY_USER_TERMINAL=1`（`RC-P5`）；`disablePeerTools` 在 Hub 工具门禁有执行点（`HB-P2`）。
- `2.1-W0-02`：迁移 `0040`（仅 `≤75 MB` 表，`<3s`）补 `sessions(dispatched_command_id)` 等 12 索引、修 `0038` collation、补 7 表级联删、分批防饥饿 Retention、拆 `write_pool(10)`/`read_pool(22 RO)` 与 `timeline` 并发限流；Retention 尊重 `historyRetention=pinned` 并补按条数/大小上限（或明示不裁当前 epoch，`HB-P1`/`HB-S2`）。
- `2.1-W0-03`：SSE 放弃原生 `EventSource` 切 `fetch()+ReadableStream` Bearer 头；WS 3 入口上线 30s `stream-ticket` 且 `ws_browser.rs`/`terminal.ts` 每次重连前自动 `mintTicketUrl()`（专用 `401 ticket_expired`）。
- `2.1-W0-04`：**前置**将 `typescript` 迁至根 `package.json`、修 `scripts/architecture/graph.ts:4`、版本源迁至 `rust/Cargo.toml`；打归档 tag 后物理删 `cli/`/`hub/`/`relay/`/`web-next/`/`deploy/` 与 8 个纯旧 TS workflow（明确保留 `rust-check`/`architecture`/`berry-bot-android`/`ios`/`webapp`/`fixtures`），原子更新 `workspaces`/`bun.lock`/`check.ts`/`architecture.yml`；`berry-client-uniffi` 移出默认成员（清 `basic-toml`）；`cargo-audit` 取消 `continue-on-error`。
- `2.1-W0-05`：生产宿主机停删 3 个 `berry.db` timer、归档清理 `/root/.berry-bot` 与过期 nginx/`.bak`；修 `DR-RUNBOOK.md` `--backup`、`nightly-backup.sh` 校验及 `berry-rust-sla.service` `--mysql-cmd` + `OnFailure=`。
- `2.1-W0-06`（**必须先于 W0-04**）：**Parity 基线冻结与旧能力打捞**——把 `berry-2.1-parity-addendum.md`（93 项去向表）与旧 Web 功能清单（core-bridge RouteDef + 事件面）纳入仓库作为 Wave 2 门禁基线；删除旧 TS 前打捞仍要用的契约/夹具：`deploy/rescue/`（→ `rust/deploy/rescue/`）、`ota-public.pem`（Ed25519 验签公钥）、`flavors.ts` 能力表、`queuedWait.ts` 6 种原因与载荷字段、`worktreeEnv` 的 `BERRY_WORKTREE_*` 名、`cursor-chat-store` 布局、`agentDirectory`/模型目录契约到 Rust protocol/tests/`contracts/`；逐项标注「已打捞 / 已弃用」。
- **Wave 0 门禁**：越权全 `403` · `EXPLAIN` 0 全表锁 · SSE/WS 重连 100 轮 0 401 死循环 · 仓库 -565.7K LOC / -119 CVE / -336 违规 · 宿主机 0 死 timer · `Rust stack` + `Architecture` + `Android` 全绿 · **Parity 去向表 93 项入库且 W0-04 删除清单 0 未打捞契约（`W0-06` 先行）**。

### Wave 1（W2–W3 · 强大 `BerryEvent` + Feature 单核 + 垂直拆表 + Wasm `≤480KB` + 极稳对话）
- `2.1-W1-01`：`berry-protocol` 四层拆分（`event-ser` feature）+ `BerryEvent` 能力轴与 `extension.*` 命名空间；每会话运行时能力对象；**全事件类型消费者契约测试**（含 `session.model.changed`/`agent.status.changed`/`session.commands.changed`/`command.started|completed`/`usage.thinking`，0 未映射 `default`，`WB-P9`/`PR-P2`）。
- `2.1-W1-02`：`berry-domain` 按 `hub-projection`/`notice-copy` feature 收敛 3→1 唯一 Reducer；垂直拆表 `session_state`（热行 `<16 KB`）+ 扩列 `session_checkpoints.projection_json` + `fold_delta` 增量落盘 + `append_events` 批写（涉及 `session_events` 3.38 GB 的索引独立在线预执行）。
- `2.1-W1-03`：Wasm 2.1 瘦身（关 `event-ser` + 去 `tokio`/`tracing` + IndexedDB 替代 `localStorage`）压至 `gzip-9 ≤ 480 KB` + `twiggy` CI 门禁；同时落 IndexedDB 游标缓存、wasm persisted state 导出、outbox 与多标签 leader（`WB-P7`）。
- `2.1-W1-04`：做厚 `berry-runner/src/kit/`（`stdio-jsonl-kit` + 全 Adapter `TurnActivityAxes` + 全 PGID 铁血强停 + `ETXTBSY` 退避 + `spawn_prompt` Drop 守卫 + `WarmProcess` 定时回收 + 持久化 Receipt + 异步 Spool + 补齐 Pi）。
- `2.1-W1-05`：**Runner 全 Adapter 能力补齐**（addendum §1.2）：全 flavor steer（Claude/Codex/Pi/ACP/agy，DSH 已通；不支持者诚实降级为「取消并重发」，`RC-P1`/`RC-P3`）；原生转录删除并入统一删/叉/退写栅栏（`RC-M2`）；`berry` flavor 去留产品决策（`RC-M1`）；Cursor ACP 扩展 `create_plan`/`update_todos`/`generate_image`、ACP `authenticate`、Cursor 磁盘状态/重试；Codex `serviceTier`/personality/instructions/collaborationMode；Pi 对话框桥；Claude `ai-title`；DSH 热升级指纹 + 有界重试；worktree 创建；本机导入 OpenCode/Cursor；hub `kill-turn`（force-stop）；斜杠命令统一翻译；Copilot/Cursor mode。
- `2.1-W1-06`：**协议/状态/身份/机器元数据补全**（addendum §1.3）：`prompt.wait_changed` 生产者与完整载荷（`PR-P1`）；`agent-profile`/运行时能力协商（`PR-P2`）；`metadata.capabilities`（conversationHistory、concurrentClients，`WB-P3`/`WB-P6`）；`claudeSessionIdHistory`（`HB-M3`）；机器健康、workspaceRoots、升级进度/lastSpawnError、`hub.machines.changed`、Hub 时钟 `X-Berry-Server-Time`、`importedAt` 对齐（`RC-M8`/`WB-P5`/`WB-P10`/`WB-P13`/`WB-P14`/`WB-P15`）；列表 `list_changes` 计入 permission/question（`WB-P4`）。
- **Wave 1 门禁**：Wasm `≤ 480 KB` · 黄金 trace 0 分叉 · `session_state` 热行 `< 16 KB` · 4 端强停 0 孤儿孙进程 · 断连 0 丢消息/回执 · MySQL 全集测绿 · **后端/runner 4 条 P1 闭环（steer/原生删/berry flavor/prompt.wait_changed）· 每个 BerryEvent 有消费者契约测试 · 运行时能力与机器元数据齐备**。

### Wave 2（W4–W6 · 纯 CLI-First + 真流式模型网 + 统一底座/插件 + 原生 v1 Web）
- `2.1-W2-01`：**纯 CLI-First**：`berry-tools` + Hub `/api/v1/tools/call`（补全 6 桩与路由）+ `<1K` 行 Rust `berry` CLI + 跨平台/跨沙箱 `ToolTransport`（`local/*` + `hub/*`）+ 两阶段 `args_sha256` 异步人类审批 + 删除 4 家 Adapter 全部 MCP 胶水 + 前端美化 `berry` 命令卡片；**吸收旧 MCP 能力**：`ask_user_question`→`berry-tools` + `berry ask`（复用 QuestionBroker）、`spawn_peer` 投递首条消息 + Parent 印章 + `peerSpawnDefaults`、每 Adapter 注入 `berry` CLI 使用引导（替代 Cursor MCP overlay）、`local/*` 覆盖旧机器 RPC（含**有界内容搜索**）、会话环境安全子集注入、citation 常驻规则、`BERRY_DISABLE_PEER_TOOLS`/hub 设置生效、可配置系统提示附加块。
- `2.1-W2-02`：**跨 Runtime 真流式模型网**：先验上游状态头再发 `200 OK` + 周期 keepalive + 修 `note_breaker` 计入 `429` + 无损 IR（多图/Gemini 工具名/Anthropic thinking 签名）+ 独立数据面 `/ws/v1/runner-relay` + `hub.relay_req_chunk` 分块突破 6 MiB + 流式 `UsageTap` & `in-flight` 预算预占 + 热重载。
- `2.1-W2-03`：**统一通知/任务/附件/删叉退/DSH 风格插件**：`Arc<BroadcastEnvelope>` 零重复解析 + 真 Outbox 单轨通知 + `session_tasks` 增强 + 多附件分块传图 + 统一写栅栏/乐观锁/`epoch_cuts` 删叉退 + `berry-plugin`（5 层 Overlay / RFC 7396 Merge Patch / Tier 0·1·2 / 2+ 个官方样例插件）；通知码补 ready/completed（可配开关，覆盖 Telegram/ServerChan/webhook，`PS-P3`）与 ServerChan 可选 `backgroundOnly` 可见性抑制（`PS-P4`）。
- `2.1-W2-04`：**原生 v1 Web（保留移动端契约）**：Schema 生成 `web/src/protocol-v1/`、抽 `contracts/` 保护 Android/iOS 测试；按域删 178 `RouteDef`；Wasm 轻 selector 直读 `SessionView` 退场 `events`/`projection`/`message-window` & `socket.io-client`；清 Web 剩余 42 条环（`web/` RFC-001 归零）；**Web Parity 100% 门禁清单**（addendum §6）全部落地后才允许删 core-bridge：账号密码登录/注册、全 flavor 模型/effort/variant 选择器、Fork/Rewind 菜单、列表待批准徽标、机器健康/升级进度、worktree、force-stop、`light=1` 首屏、IndexedDB/outbox/多标签、全部新事件、0 假开关/死 UI。
- `2.1-W2-05`：**Hub/Store 语义补齐**（addendum §1.4）：机器恢复账本（或 fail-closed 404，`HB-M1`）、AgentQuotas（`HB-M2`）、hub-settings 全量落库含 `disablePeerTools` 执行（`HB-P2`）、模型错误会话面（`HB-P4`）、标题建议/自动标题（`HB-P5`）、usage 日/agent 聚合（`HB-P6`）、定时消息列表指示（`WB-P11`）、`previewMode`/`minConversation`（`WB-P12`）、搜索/上下文窗口（`WB-P16`）、`historyRetention=pinned` 与按条数策略（`HB-P1`）。
- **Wave 2 门禁**：0 MCP 胶水 & `berry` CLI + 异步审批全绿 · 网关 TTFT `≤ 2s` & 多图/429 切源全绿 · `web/` RFC-001 **0 违规** & 翻译壳 `≤ 2K LOC` · 删/叉/退 0 裂脑 0 事件复制 · 插件隔离绿 · Android/iOS 测试保持 100% 绿 · **Web Parity 100% 清单全绿（旧 Web 功能在原生 v1 Web 全可用，core-bridge 退场）· CLI-First 覆盖旧 MCP 能力 · 0 静默 no-op 开关/路由 · 7 条 P1 全闭环**。

### Wave 3（W7–W9 · 跨平台发布 + 可观测/DR + 5 分钟 CI + 移动端换核 & `shared/` 退场）
- `2.1-W3-01`：macOS `codesign`/TCC 自升级与早期崩溃回滚 + Windows 编译/Named Pipe 恢复 + 多架构签名 `rust-release.yml`（Ed25519 + SBOM，`UPGRADE_MODE=idle`）；runner OTA 验签（内嵌公钥）+ `upgrade --rollback` + attended-upgrade 清单（`RC-P4`/`HB-P9`）。
- `2.1-W3-02`：Hub `/metrics` + SQL 慢查询日志 + `AppState` 25+ Map 有界 LRU + 异地加密备份 + 周度 `berry-rust-restore-drill.timer` + 最小结构化遥测/性能契约（`PR-P4`）与 MySQL 存储指标替代 SQLite 卡（`HB-S3`）。
- `2.1-W3-03`：`rust-toolchain.toml` + `cargo-nextest` CI 压至 `≤ 5m` + 全部保留 Action 升 Node 24 与 40 位 SHA 锁 + `bun audit`/`vite` bundle 硬阻断 + 全量 `rust/docs/**/*.md` A4 链接门禁。
- `2.1-W3-04`（Web 达标解冻后，且 `2.1-W3-05` 推送整链/设备注册就绪后）：独立门控对齐 `berry-client-uniffi` 核心 API 与 `SqliteStorage` + `check-uniffi-fresh.sh` → 启动 Android/iOS 数据层「换核不换 UI」，收口后物理删除 `shared/` 与 `*-next/` 原型，达成全仓 **0 遗留 TS**。
- `2.1-W3-05`：**运维/跨平台/移动端前置**（addendum §1.5）：runner 多 hub 入口 `hub_urls` failover（`RC-M10`）、带外救援通道接入（`W0-06` 打捞的 `rust/deploy/rescue`，`HB-L1`）、原生推送整链 APNs/FCM/每设备 `pushKey`/relay 或直连 + 设备注册契约 + 旧 push 数据迁移（`PS-X1`/`PS-P1`/`PS-P2`，移动端解锁硬前置）。
- **Wave 3 门禁**：CI `≤ 5m` & 100% SHA 锁 · `/metrics` + SLA + 周度 DR 闭环 · macOS 0 TCC 失权 · Windows 绿 · UniFFI 对齐 ≥ 90% & `shared/` 干净退场 · **主备 hub failover 通过 · 带外 rescue 可用 · OTA 验签/回滚演练通过 · 移动端解锁前推送整链与设备注册就绪**。

---

## 6. Berry 2.0 → 2.1 量化硬指标总表

| 指标 | Berry 2.0 实测（`51651596`） | Berry 2.1 硬目标 |
|---|---|---|
| **Wasm 体积（gzip-9 / 余量）** | `605.3 / 614.4 KB`（余 `9.1 KB / 1.48%`） | `≤ 480 KB`（余量 `≥ 20%` + `twiggy` 门禁 + 零 `localStorage` 镜像） |
| **事件 Reducer 数量 / 分叉** | 3 套平行实现 / 8+ 处已证实分叉 | **1 套（`berry-domain` feature 切分） / 0 分叉** |
| **能力控制面形态** | 4 家 Adapter MCP 胶水 + `mcp_http` 6 桩 | **纯 CLI-First（`< 1K` 行 Rust `berry` CLI + `ToolTransport` 零 env 令牌 + 两阶段异步审批）** |
| **对话稳态与强停/自愈** | 仅 Claude PGID 强杀；Receipt 仅内存；`TurnActivityAxes` 未接 | **4 端全 PGID 强杀；持久化 Receipt；停机/堵塞准确可见；断连自愈 0 丢** |
| **跨 Runtime 模型网关** | `60–180s` TTFT；丢图/工具名/签名；6 MiB 限；429 算成功 | **`≤ 2s` TTFT（先验头再 200 + 独立数据面 + 分块传图 + 429 熔断切源）；0 IR 丢失** |
| **MySQL 热行与历史操作** | `session_state` 均行 ~980 KB；`replay_events` 全复制；无索引全表锁 | **`session_state` 热行 `< 16 KB`；`epoch_cuts` 0 复制；0 全表锁；`0040` 全索引** |
| **插件化生态** | 无标准 SPI（仅硬编码 Adapter/Sink/Bridge） | **DSH 风格 5 层 Overlay（RFC 7396）+ Tier 0/1/2 进程外隔离 + 自动暴露 `berry` CLI** |
| **遗留 TS / Web 壳 / RFC-001** | `565.7K` 死 TS / `50.8K` Web 壳 / `383` 违规 / `bun` 267 CVE | **`0 LOC` 遗留 TS（按序保护移动夹具）/ `≤ 2K` Web 薄核 / `0` 违规 / `0` critical·high CVE** |
| **CI 耗时与供应链锁定** | `11–12m`（Node 20）；0% SHA 锁；`cargo-audit` 不阻断 | **`≤ 5m`（`nextest` + Node 24）；100% 40 位 SHA 锁；双 audit + bundle 硬阻断** |
| **可观测、SLA 与容灾** | 0 `/metrics`；SLA 漏 lag/告警；同机 RPO≥24h；0 DR 演练 | **`/metrics` + 慢日志 + SLA 告警 + 异地加密备份 + 周度自动 DR 绿** |
| **Legacy Parity（旧栈 93 项）** | 真缺失 25 / 部分 46 / 已替代 9 / 旧独有 10 / 暂停 3；**P1=7** | **7 条 P1 在 Wave 1–2 全闭环；93 项逐项有去向（吸收 18 / 新增 43 / 替代 10 / 不做 16 / 延后 3 / 暂停 3）；Web Parity 100% 门禁通过（`berry-2.1-parity-addendum.md`）** |

---

## 7. 实施验收实测台账（2026-12-30 · 生产三端已全量上线）

| 领域 | 验收基线（2.0） | 实测结果（2.1 · 生产 & CI） |
|---|---|---|
| **安全与隔离（W0-01/03）** | `bot-tools` 可碰 PTY/人类路由；SSE/WS URL 带长效 token | 全域默认拒绝工具令牌；PTY 剥离 8 项敏感 env + `BERRY_USER_TERMINAL=1`；30s 一次性 `stream-ticket` 双端重连自动换领；`disablePeerTools` + `argsSha256` TOCTOU 绑定生效 |
| **MySQL 存储与读写隔离（W0-02/W1-02）** | `session_state = 46.15 MB`（死列 `tools = 33.1 MB`）；无索引全表锁；1h 均延迟 `176 ms` | 迁移 `0040`–`0042` 上线：`EXPLAIN` `type=ref, rows=1`；`session_state` 实降 **`5.52 MB`（`-88.0%`）**；6 大重型 facet `>16 KiB` 自动溢表 `session_state_blobs`；`Store::read_pool()` 隔离搜索/用量/遥测/`/metrics`；`timeline` 信号量限流；1h 均延迟 **`42–56 ms`** |
| **浏览器 Wasm 与 RFC-001（W1-03/W2-04）** | Wasm `605.3 KB` gzip-9；全仓 RFC-001 `388` 违规；死 TS `565.7K LOC`；残留 `socket.io-client` | 归档 tag `archive/legacy-ts-2026-12` 并物理删 `cli/`/`hub/`/`relay/`/`web-next/`/`deploy/` + 8 个旧 workflow；彻底卸载 `socket.io-client`（`web/` 0 引用 + `A2` 永久禁止回流）；`LoginPrompt` 补齐账号登录与注册（`WB-P1` P1）；Wasm 去三重 `serde_json` 单态化降至 **`560.1 KB`**（CI 棘轮永久锁死 `≤ 570 KiB`）；**全仓 RFC-001 归零（`0 / 0 / 0`）** |
| **对话稳态、强停与 4 项后端 P1（W1-04/05/06/W3-01/05）** | 仅 Claude PGID 强杀；回执仅内存；无多 Hub failover / 回滚 CLI；4 项后端 P1 缺失 | Claude/Codex/ACP(DSH)/Pi 全 4 端 `process_group(0)` + 负 PGID 强停 + `ETXTBSY` 重试；`ActiveTurnDropGuard` + `WarmProcess` 后台定时清扫；`0600` 持久化 `pending-receipts.json`；`BERRY_HUB_URLS` 故障轮转 + `BERRY_WORKSPACE_ROOTS` 上报（`RC-M8`）+ `berry-runner rollback`；**4 项后端 P1 全闭环**：`PR-P1`（`prompt.wait_changed` 变更态生产者）、`RC-M1`（`berry-agent acp` flavor）、`RC-M2`（删/截消息清 `native_session_id` + 重刷 `seedHistory`）、`RC-P1`（多 flavor `hub.steer` + 诚实回退）；`RC-M7` 真实 Git Worktree 端到端闭环（`gitWorktreeCreate` + `POST /api/v1/machines/{id}/worktree`） |
| **CLI-First / 模型网关 / 插件（W2-01/02/03）** | MCP 胶水 + `429` 算成功 + 6 MiB 限 + 无插件 SPI | `berry-cli` 全能力子命令（`catalog`/`call`/`peer`/`notify`/`session`/`search`/`machines`/`goal`/`tasks`/`skill`/`plugin explain·validate`）+ Hub `/api/v1/tools/{call,catalog}` + Runner `0600` `/tmp/br/<tag>.sock` `ToolTransport`；模型网关修 `429` 熔断 + 先验上游状态头再发 `200 SSE` + 独立高优先级 `relay_tx` 帧道 & `/ws/v1/runner-relay` + 端到端 32 MiB `hub.relay_req_chunk` 分块重组；`berry-plugin` 5 层 RFC 7396 Overlay + Tier 1 Stdio JSON-RPC 隔离宿主机 + Tier 2 HMAC-SHA256 Signed Webhook + 2 份参考清单 |
| **可观测、发布与 CI（W0-05/W3-01/02/03）** | 无 `/metrics`；3 个旧 SQLite timer；0 DR 演练；0% Action SHA 锁 | Hub `/metrics` 全套 Prometheus（连接/订阅/丢帧/Outbox/读写池/MySQL 表体量）+ `X-Berry-Server-Time` → `HubClock` 全链透传；停 3 个死 timer + 上线周日 04:30 `berry-rust-restore-drill.timer`；新增多架构签名发布流水线 `.github/workflows/rust-release.yml`（`linux-x64` + `darwin-arm64` + `SHA256SUMS` + SPDX-2.3 SBOM）；`cargo-audit` 硬阻断 + **`155/155` env-docs** + 全量 A4 + **全仓所有 Workflow 100% 40 位 SHA 锁（含 `gradle/actions/setup-gradle@748248dd`、`A7` 永久门禁）** + **`0 basic-toml`** + **`check-pitfalls 0 findings`** |
| **对抗审计 Wave 0–4 全面清零（2026-12-31 收官）** | 12-Agent 审计 43 项真缺陷（死脚本、OTA 未验签、Pi/Cursor 扩展、用量/搜索/恢复账本、死 UI、事件漏映射等） | `berry-2.1-legacy-audit-remediation-plan.md` **Wave 0–4 全部清零并上线生产**（主干 `2d646a04`）：`berry ask`/`display-image` 与全部 7 项 `local/*` 零中枢工具目录（含 `WarmProcess` Unix socket 生命周期修复与 `QuestionBroker` 四端直连）、OTA 内嵌 `ota-public.pem` Ed25519 + Mach-O `codesign` + HTTP Range 续传 + `main.rs` 早启动换装、Pi 对话框桥、Cursor ACP 扩展与认证、`HubFailoverManager`、DSH 磁盘指纹与热重试、`session_epoch_cuts` 去重安全零复制血缘读与 Retention 祖先保护、`/api/v1/usage` 多维聚合、`/messages/{mid}/context` 游标与搜索分页、`/machines/{id}/recovery` 账本、`timeline` `previewMode`/`minConversation`、`HB-P5` LLM 标题建议与原子异步精修、端到端 `hub.machines.changed` 实时推送、Wasm `outboxJson`/`retryOutbox`/`syncFromSnapshotLightOutcome` 与 `multiTabSync`、全 9 flavor 模型目录与 Rust 核心模式退役 Passkey/Voice/SQLite Storage UI 隐藏 |
| **显式延后至移动端窗口（W3-04）** | 冻结 `berry-client-uniffi` 与 `shared/` | 保留 `shared/` 保护 Android 6,396 条 / iOS 黄金测试，待原生推送整链与移动端真机窗口就绪后执行 UniFFI 换核并最终物理退役 `shared/` |
