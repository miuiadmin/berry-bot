# Berry 2.0 架构宪法与黄金准则

> 最后核对：2026-12-29 · 快照 `rust-rewrite` `c2666813`
> 上位产品宪法：[`../../docs/ARCHITECTURE_CONSTITUTION.md`](../../docs/ARCHITECTURE_CONSTITUTION.md)（十条铁律 + 跨端连续性 C1–C8）
> 本文是 **Berry Rust + Web 2.0 工程实现层的架构宪法**：把“不重复踩坑、不靠补丁续命”固化为 **12 条黄金准则** 与 **三层强制核验机制**。

---

## 0. 为什么必须分层核验（而不是只写纸面文档）

纯纸面宪法 3 天就会沦为废纸；把 30 条软原则全塞进 commit 拦截又会变成形式主义摩擦。
Berry 2.0 采用 **三层核验金字塔**：

| 层级 | 时机 | 核验对象 | 失败动作 |
|---|---|---|---|
| **L1 · 机械强核验** | `pre-commit`（秒级）+ `rust/scripts/check.sh` + CI | 依赖方向、禁入反模式、迁移只增不改、密钥零入库、Schema 新鲜度、巨石文件棘轮、文档死链 | **直接阻断（exit 1）** |
| **L2 · 行为契约强核验** | PR 合入 + 部署前/后门禁 | 带真实 MySQL 的全量集成测试（禁止静默 skip）、真实协议抓包夹具（Claude/Codex/DSH）、wasm32 编译与 pkg diff、Web typecheck + vitest | **红灯禁发版** |
| **L3 · 6 问架构自检** | 触碰高危路径时（协议/状态机/权限/迁移/升级/同步） | 评审与设计确认，只查 6 个要害问题，不做官僚填表 | **未回答清晰不写代码** |

优先级铁律（取舍冲突时按序服从）：
**数据正确性与安全 → 消息/执行不重不漏 → 故障可恢复 → 跨端一致 → 性能与可观测 → 命名与形式美感**。

---

## 1. 十二条架构黄金准则（G1–G12）

### G1 · 单一真源，消除一切平行状态源
- 每类事实在全栈**只允许一个权威写入方**：
  - **事件事实**（对话内容、工具执行、思考流、回合起止、权限/提问、审批结果、用量）：唯一真相是 `session_events` 追加日志（hub 唯一分配 `(epoch, seq)`）。
  - **控制面与用户意图事实**（命令幂等账本 `commands`、队列租约、异步 `outbox`、用户读态 `session_read_state`、会话元数据/pin/归档、`seedHistory`、定时任务、Bot 配置、模型目录）：以对应权威表为准，**明确不伪装成事件日志**，也不允许在内存私藏第二套权威副本。
- 派生视图（投影表、`SessionDto`、Wasm `SessionView`、Web 渲染状态）必须可重建、可丢弃；**禁止在任何端为了修一个 UI 症状再造第 N 套缓存/派生布尔值**。

### G2 · 用类型系统封死非法组合态
- 禁止用多个互相关联的可空/字符串字段表达互斥状态（如 `status: "running"` 与 `outcome: "completed"` 并存——`2b0cd4d7` 教训）。
- 核心生命周期必须用 **Rust 代数类型（enum）** 建模，使非法组合态**无法通过编译**：
  - `TurnLifecycle::Queued | Dispatched { command_id, lease_until } | Running { phase, started_at } | Terminal { outcome, ended_at }`
  - 增量更新与完整快照区分类型（`Patch<T>` / `Option<T>` 表达 presence），严禁拿 `T::default()` 当“未提供”（`e6bc6839` 教训）。
- 任何业务布尔判据（`is_running`、`is_terminal`、`is_content_event`）在全栈只有一个权威函数，前端禁止二次拼装（如 `session.thinking || hasRunningChildAgent`——`43f34d73` 教训）。

### G3 · 显式状态机替代超时与回调补丁
- **严禁用固定超时或静默等待猜生命周期终态**（Claude 120s 尾巴与误杀后台——`386eb3c1`/`10db730d` 教训）。
- 两条核心状态机必须显式建表（状态 × 事件 → 下一状态 + 动作）：
  1. **回合活动轴状态机**：主模型流、活跃后台任务集、挂起交互（权限/提问/计划）独立计轴，全轴归零且收到明确终态信号才关闭进程/回合。
  2. **连接交接状态机**：`Connecting → HelloAcked → ReconcilingTurns → DrainingSpool → Ready`，消除 `hello` / `spool_drained` / `resume_upgrade` 各自打特判的竞态循环（`2a10f91c` → `e55e568d` → `580898e6` → `01e3b754` 四连补教训）。
- 定时器只允许发出观测信号（`StallSuspected`）或发起显式 `Cancel` 命令，**无权直接篡改终态**。

### G4 · 热路径零业务副作用、零阻塞 await、有界背压
- **WS/SSE 读循环、事件 Ingest 热路径**只做：解帧 → 校验 → 落盘/入有界队列 → 回执。
- 一切派生业务（Bot 摘要、通知推送、告警、Web resync snapshot fetch）必须物理隔离到独立异步 task 或 `outbox`：
  - 单条派生逻辑 panic、慢响应或超时，**绝不能打断连接或阻塞其他会话**（`ef38f064` 中文切片 panic 断连、`k2k3-2` resync 冻住读循环教训）。
- 所有跨进程通道强制使用**有界队列 + 单写任务 + 写失败联动断读**（`65e93f12`/`cb8a4c5b` 教训）。
- 所有字符串截断、脱敏必须走公共 UTF-8 字符边界原语，严禁对可能含非 ASCII 文本做裸字节切片 `&s[..n]`。

### G5 · 增量 Effect + Checkpoint + 轻快照，不靠整包深拷贝
- 共享领域核心（`berry-domain`）必须输出**细粒度增量变更（`DomainEffects` / `StatePatch`）**，而不是每次把整份 `SessionState` JSON 整读整写（`UsageThinking` 重写整表与 `k2k3-1` 每事件深克隆整会话教训）。
- 支持事件裁剪与百万 seq 大会话（如 90 万 seq 生产会话）：投影重建走 **Checkpoint 基线 + 增量 replay**，不假设“永远从 `seq=0` 全量回放”。
- 首屏 `/snapshot` 必须保持**轻状态头（目标 < 50 KB）**：只含 session 元数据、当前活跃回合、挂起交互与轻量摘要；大输出/图片外置 blob 引用，时间线按页独立拉取（解决 1.79 MB snapshot 导致手机卡顿 1.4–5.0s）。

### G6 · 声明式单一注册表，消灭按 flavor 复制粘贴
- 工具定义（`berry-mcp`）、能力鉴权、参数校验、事件分类表（`event_class`）、记录合并（`merge_from`）全部单一注册、统一装配。
- **禁止按 Claude / Codex / DSH / Pi 或 Session / Bot 各自维护平行工具清单与鉴权分支**（`28a186c7`/`d0981772`/`dd10abe2`/`5a8f683e` 一夜四补教训）。
- 协议层区分两层契约：
  - **Tool Surface**（`berry-mcp` 统一注册表，仅区分执行位点 `Hub` / `Local`）；
  - **Interaction Protocol**（权限/提问/计划审批，native-first，不与普通 MCP 工具混为一谈；若 Hub 侧需要异步审批，必须避开 Agent CLI 工具调用硬超时）。

### G7 · 顺序无关、幂等收据、单账本裁决
- 所有写操作携带稳定身份（`idempotency_key` / `client_message_id` / `turn_id` / `event_id`）：同键同义返回同收据，同键异义 409；迟到/旧 `turn_id` 事件由围栏直接丢弃。
- **入站命令权威账本唯一归属 Hub**：Runner 本地只做**出站事件 spool** 与 **已执行 `command_id/turn_id` 去重表**，禁止在 Runner 本地再建第二套会自主重放旧命令的入站持久化队列（防重复执行）。
- 业务判据尽可能满足**交换律（顺序无关）**（例如“本轮是否有正文回复”记布尔标记，不依赖 `ThinkingSettled` 与 `MessageSettled` 谁后发——`f7547f83` 教训）。

### G8 · 协议加法演进与宽松解码
- wire 契约以 `berry-protocol` + 生成的 `schema/berry-protocol.schema.json` 为唯一真源；只增可选字段与新变体，不改旧字段语义。
- 所有会增长的 wire 枚举默认带 `#[serde(other)] Unknown`（未知字段保留），批处理按单事件隔离失败、不因 1 条坏事件整批拒收。
- 数据库字段容量覆盖协议最宽合法 ID（如复合子代理 `call_id`、`correlation_id`——`c2666813` 教训）。
- 混合版本滚动顺序固定：**Hub + 兼容迁移 → Web/Wasm → Runner**；大改表必须明确双写期与回滚窗口。

### G9 · 安全默认 Fail-Closed，权限永不静默放大
- `always-allow` 规则**只允许记住用户精确看过并批准的请求**（完整精确 argv / 规范化精确文件路径 / 同权限模式 / 同会话范围）；解释器、破坏性工具、含复杂 shell 语法、不可解析路径或敏感路径一律 fail-closed，只能一次放行。
- 敏感路径校验必须先完成词法规范化（`.`/`..`/重斜杠）+ 符号链接解析（失败即拒绝）+ 相对路径绑定会话 `cwd`。
- 所有内部 HTTP/MCP loopback 端点强制 per-turn/per-session bearer 鉴权；公开仓库严禁出现任何密钥/内部主机凭据。

### G10 · 前端壳只做 UI 与平台 I/O，逐步消灭影子状态
- Web 壳不复制协议分类、排序、未读计数、回合运行态与权限规则，所有名单与语义直接从 `berry-client-core` / wasm 导出。
- 2.0 必须给出 `web/src/lib/message-window-store.ts`（4,624 行）与 `web/src/chat/reducerTimeline.ts`（1,234 行）的**明确退场计划**，严禁再往旧缓存层叠加业务兜底逻辑。
- 客户端状态灯（`Thinking`、未读、停止按钮）遥测必须同时上报权威源值与最终渲染值，偏差即告警。

### G11 · 运维与部署必须两阶段原子 + 业务感知
- 任何发布/换装脚本实行**两阶段提交**：Stage 1 完成文件存在性、sha256、迁移 SHA-384 预检、健康条件校验前，**严禁停止或触碰活服务**（`89a61578` 教训）。
- 数据库迁移**只增不改、编号唯一、先扩展后收缩**；回滚只换二进制不碰库。
- Runner 升级支持 **`drain-then-upgrade`**（停派新 turn、等在途 turn 结束即换盘），打破“强制重启砍活回合 vs 等全空闲永远切不过去”的僵局。
- 告警必须走完“信号存在 → 通道独立配额 → 发送成功才置位和记冷却”三段闭环。

### G12 · 真实夹具硬门禁 + 物理隔离并行开发 + 巨石文件棘轮
- 适配器与协议测试必须使用**真实录制抓包夹具**（Claude / Codex / DSH），禁止只测理想化假 CLI；带库测试在门禁中强制 `BERRY_TEST_REQUIRE_DB=1`，**零静默 skip**。
- 多人/多 AI 会话并行开发必须使用**独立 `git worktree` + 私有 `CARGO_TARGET_DIR`**，禁止多人共写同一工作树 index。
- **模块化优先于碎 Crate**：优先把 2,000–6,000 行巨石文件拆成 crate 内清晰子目录，只把真正跨端复用的核心（`berry-domain`、`berry-mcp`）拆成独立 crate；所有新生产源码文件受单文件行数棘轮约束，既有巨石文件只降不升。

---

## 2. 机械强核验清单（由 `rust/scripts/check-architecture.sh` 执行）

每次 `bash rust/scripts/check.sh`（全量）与 `.githooks/pre-commit`（提交前极速模式）自动执行以下硬检查：

| 检查项 | 对应准则 | 检查内容 |
|---|---|---|
| **A1 · Crate 依赖红线** | G1 / G4 / G12 | `berry-protocol` 零 I/O（禁 tokio/sqlx/axum/reqwest/rusqlite）；`berry-domain`（若存在）零 I/O；`berry-store` 不依赖 hub/runner/axum；`berry-client-core` 不依赖 hub/store/runner/sqlx/axum；`berry-runner` 不依赖 store/hub/sqlx/rusqlite |
| **A2 · 前端回退防呆** | G2 / G10 | `web/src/components/SessionChat.tsx` 禁重新引入 `hasAbortableAgentRun` / `hasRunningChildAgent`；`web/src/` 禁重新引入 `BEFORE_ANY_SEQ`；`web/src/core-bridge/transcript.ts` 禁手写旧正则近似 |
| **A3 · 巨石文件棘轮** | G12 | 新增 Rust/TS 非测试生产文件超过 **1,500 行** 直接报错；既有超标文件受 `rust/scripts/architecture-limits.json` 棘轮上限约束（允许下降、禁止继续膨胀） |
| **A4 · 文档相对链接** | 单一真源 | 校验 `AGENTS.md` 与 `rust/docs/{README,architecture-constitution,development,pitfalls}.md` 及 `rust/docs/plans/*.md` 中所有仓库内相对链接真实存在 |
| **A5 · 单一真源补强** | G1 / G2 / G6 | `berry-testkit` 只允许出现在 `[dev-dependencies]`（不污染生产二进制）；禁止任何 crate 本地重定义 `is_terminal_tool_status`（统一用 `ToolStatus::is_terminal`）。 |
| **A6 · Runner 适配器布局** | G6 / G12 | 四适配器必须位于 `berry-runner/src/adapters/{claude,codex,acp,pi}/mod.rs`；共用基座在 `berry-runner/src/kit/mod.rs`；根目录同名 `*.rs` 不得回流。 |
| **A5b · 既有基建守门** | G8 / G9 / G11 | `check-secrets.sh`（密钥零入库）+ `check-migrations.sh`（迁移只增不改/唯一编号）+ `berry-schema` 新鲜度 + `check-env-docs.sh`（`BERRY_*` 环境变量必须在文档登记）+ `rustfmt` |

运行方式：
```bash
# 全量架构核验（开发/CI/check.sh 自动跑）
bash rust/scripts/check-architecture.sh

# 仅核验本次暂存改动（pre-commit 自动跑，毫秒级）
bash rust/scripts/check-architecture.sh --staged
```

---

## 3. L3 · 高危路径 6 问架构自检（写代码前 1 分钟）

凡触碰 **协议事件 / 状态机与队列 / 权限安全 / 数据库迁移 / 升级部署 / 客户端同步**，动手前必须能用一句话答出这 6 个问题（答不出就先补设计，不写补丁）：

1. **单一真源**：这项事实谁是唯一权威写入方？有没有新增平行缓存或第二个布尔判定？
2. **非法态封堵**：新状态字段用 enum 封死了非法组合吗？还是留了可互相矛盾的两个字段？
3. **热路径隔离**：这段逻辑会跑在 WS/Ingest 读循环里吗？如果慢了或 panic 了会不会带崩整条连接？
4. **幂等与顺序**：重复投递、乱序到达、中途断连或进程重启后，结果是否完全一致？
5. **混合版本与回滚**：先升 Hub 再升 Web 再升 Runner 时旧端会崩吗？只回滚二进制不碰库还能读吗？
6. **真实证据与防呆**：准备用什么真实夹具/带库测试锁死它？能否加进 `check-architecture.sh` 让以后永不再犯？

---

## 4. 宪法修订规则

- 本宪法只规定**长期工程不变量**，不写某天的临时待办。
- 新增一条黄金准则或调整棘轮上限，必须附带真实事故/提交证据，并在同一提交内同步更新 `rust/scripts/check-architecture.sh`（凡能机械化的，不留给人肉记忆）。
- 详细历史事故与避坑案例见 [`pitfalls.md`](pitfalls.md)；日常开发 SOP 见 [`development.md`](development.md)；Berry 2.0 演进路线见 [`plans/berry-2.0-rust-redesign.md`](plans/berry-2.0-rust-redesign.md)。
