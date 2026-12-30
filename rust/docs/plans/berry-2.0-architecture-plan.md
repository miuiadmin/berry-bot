# Berry 2.0 架构计划（2026-12-29）

> **定位：Berry 2.0 架构计划 · 现役缺口与止血清单（W0–W7）。**
> 配套核心文档：[`../architecture-constitution.md`](../architecture-constitution.md)（架构宪法与强制核验）、[`../pitfalls.md`](../pitfalls.md)（452 提交避坑手册）、[`../development.md`](../development.md)（开发与并行规范）、[`berry-2.0-rust-redesign.md`](berry-2.0-rust-redesign.md)（Rust 内核重做方案 Wave 0–6）。
> **最新锚点**：2026-12-29 23:00 `rust-rewrite` HEAD `c2666813`（在 18:53 `10db730d` 后已合入：`ef38f064` UTF-8 脱敏与热路径隔离、`65e93f12`/`cb8a4c5b` 有界 WS、`e55e568d`/`580898e6`/`01e3b754` 重连/spool 派发、`2b0cd4d7` turn.status 终态、`43f34d73` Web Thinking 止血、`f7547f83` ACP 流收口序、`c4170cda` W1 权限、`c7862ebe` W2 错误分类、`ba36a041` W3 Codex、`355b2cee` W4-5 seedHistory、`89a61578` hub-swap 前置校验、`c2666813` 超长 correlation_id）。
> **双轨收口原则（2026-12-29 审查定案）**：为避免把同一批代码在旧结构上改一遍又在 2.0 重写一遍，本清单中 **W0–W4 作为现役止血**快速收尾；**W5-1/4/5 与 W6-1..6 直接并入 `berry-2.0-rust-redesign.md` Wave 1–5 一次性落地**，不再在旧壳/旧投影上重复返工。

> 命名约定：对外产品/架构名称 **Berry Agent Runtime**；代码内部符号、协议前缀（`runner.*`、`/ws/v1/runner`、`BERRY_RUNNER_*`、`deploy-runner.sh`）保持稳定不强推全栈改名，避免双别名噪音。
>
> **★2026-12-30 统一事件/通知/会话状态计划（W5-6 / Wave 2.5）**：本次新增独立核心计划 [`berry-2.0-unified-events-and-status.md`](berry-2.0-unified-events-and-status.md)，把「统一事件事实 → `berry-domain` 派生 `NoticeRecord` + `SessionStatus` → `notice_codes` 注册表 → `NotificationPlanner` + 事务性 outbox/投递账本」全部写全；覆盖模型报错/504/限流、模型切换 from→to、压缩/上下文过长/爆炸、title、智能体异常/退出、后台任务/子代理/工作流/目标/任务与顶部会话状态面板。已拍板：事件+派生 Record+Outbox；暂不做 Berry 运行时自动回退；错误+切换合并一条终态行；上下文 80/95/100%+跳变提示（100% 不自动压缩）；顶部为信息丰富一行摘要（目标/任务/后台/等待等）+弹出面板；失败/等待推送、成功静默；手动切模型/标题 toast/状态不进转录。本文 W5 行与 D7/D8/D14–D21 已同步修订；**执行状态以 Master Backlog 与最新代码为准**。
>
> **★2026-12-30 审计修订（完整报告：[`berry-2.0-plan-audit-2026-12-30.md`](berry-2.0-plan-audit-2026-12-30.md)）**：
> - 本文是 12-29 23:00 前的历史快照（锚点 `c2666813`/`5aea96e7` 已过期，现状看 Master Backlog 与代码）。W5-1/4/5/W6-1..9 已按双轨原则并入 redesign（合并范围以 Master Backlog 的 W6-1..9 为准；本文 §3 仍写 W6-1..6，保留为历史）。
> - 更正：W1 权限规则已由 `c4170cda` 落地；`ws.rs:192` 已传 `with_state_dir(config.rules_dir())`（旧注“传 None”作废）；但缺两台生产机部署收据与撤销/并发边界测试。计划 `:202` 的迁移 `0035` 槽已被 `0035_session_checkpoints.sql` 占用，`session_tool_records.call_id` 加宽改为 **0036**。验收环境变量为 `BERRY_TEST_REQUIRE_DB`（不是 `BERRY_TEST_REQUIRED_DB`）。本地知识库副本里的 `../architecture-constitution.md` 等相对链接失效，权威副本在 `rust/docs/`。
> - 审计新增必须补入的缺口（详见 Master Backlog「审计修订」）：**P0** MCP 网关 fail-open（header 自报身份/审批/会话、bot-tools token 放行、未 scope session）；**P0** Agent 工具审批/外泄模型脱节（多适配器 auto-allow、`spawn_peer` 无 Hub 审批、`display_image` 任意路径、notify 未脱敏、无 prompt-injection 威胁模型）；D7 实际未按 per-turn 可见进展实现且 runner watcher 默认开；D3/D4 未实现且 D3 与对话不稳 §9.1「默认 idle-only」冲突；D1 Telegram 与 12-28 决定矛盾；D8 fallback / D9 outbox 矛盾 / D10 wasm 4.80MB 未重建 / D11 未落地；DR 单机未加密无异地、容量/时钟/可观测/供应链/Relay 成本/真实抓包夹具空白；W5-2/W5-3/W6-7..10/W7/W5-4 的 tools_timeline 细项与对话不稳 ID 集未分派（见 A-01..A-17）。
> - 执行状态请以 **Master Backlog + 审计修订表** 为准；本文件不再作为“当前状态”来源。

---

## 0. 目标、原则与非目标

**目标**：把 Berry Rust 栈在 12-28~12-29 两天高速扩张后留下的安全、正确性、一致性和可运维性缺口收口；形成一套“协议—存储—中枢—适配器—客户端内核—运维”统一口径，使后续功能开发不再靠补丁长出来。

**原则**
1. **先止血 P0，再修事实 P1，再做统一性与兼容**；不把 K2/K3 或 timeline 的优化排在 R-01 权限安全之前。
2. **先取证后归因，修根因不叠兼容层**：禁止用新超时掩旧超时、禁止在旧同步引擎上继续堆兜底。
3. **一个事实一个真源**：协议/事件、turn 状态、读态/未读、工具记录都以 Rust 侧模型/存储为准，TS/Kotlin/Swift 只做薄投影或与 Rust 共享语义导出。
4. **加法演进**：协议只增不改；迁移只新增不修改；混合版本按 `hub → 新 web/wasm → runner` 上线；旧客户端严格解码需兼容（`serde(other)`/能力位）。
5. **每个修复带测试**：真实协议夹具 + 边界/取消/重复/乱序 + 混合版本；MySQL 测试必须带库、不得静默 skip。
6. **共享工作树纪律**：只 stage 自己的文件；开工/提交前看 HEAD/脏文件；一次一个部署者；干净工作树从 tip 构建；文档与代码同批更新。
7. **可回滚**：行为变更带开关/默认 fail-closed；发布有回滚件与迁移对账；回滚不碰数据库。

**非目标 / 不做**
- 不再追 DSH 原生 fork/rewind：0.3.0-rc.5 没有，**seedHistory 是定案架构**（只修其生命周期 bug）。
- 不重建旧 TS 协议/同步引擎；不在旧 Web 壳叠新业务规则。
- 不新建前端壳；Android/iOS 暂停（除非用户明确点名）。
- 不因为压 wasm 体积而破坏可用性；先删死导出再谈预算。

---

## 1. 目标架构检查表（“非常好的架构”长什么样）

| 层 | 必须满足的不变量 | 当前差距（指向工作包） |
|---|---|---|
| **协议/事件** `berry-protocol` | 文件/schema 是唯一契约；分类/语义表单一来源（`event_class`/semantics）；枚举增长可容忍；payload 只做加法；record 合并集中在 `merge_from`；错误/用量/权限/通知字段语义统一 | R-01、R-04、R-16..R-19、R-22、W5-1、W6-1/2/3/4 |
| **存储** `berry-store` | 事件日志 `(epoch,seq)` 为真相；投影可重建；工具记录成行；读态/未读按内容游标；migration 只增不改、回滚可对账；不丢新字段/不乱序 | R-04、R-17、W5-4、W6-7、tools_timeline-9..19 |
| **中枢** `berry-hub` | turn/queue 有 `turn_id` 围栏与单一状态机；dispatch/ack/lease/reconciler 闭环；无“永久 pending”；告警信号覆盖全盲区；部署/升级遵循 busy gate 与窗口；通知/推送有结果可查 | W0-ops、R-21、R-22、W6-9、W7、owner-1..13 |
| **执行器** `berry-runner` | 回合终止是显式状态机（result/后台/权限/取消/超时）；不误杀后台；权限 always 只限精确展示；API 错误保真；Claude/Codex/DSH 统一事件语义且与真实协议一致；seedHistory 生命周期正确 | R-01、R-02、R-03、R-06..R-15（W1/W2/W3/W4） |
| **客户端内核** `berry-client-core`/`wasm`/`uniffi` | 同一 `BerryClient`（传输/重连/订阅/游标/outbox/存储）；事件热路径不深克隆整会话；fetch/WS 有超时/abort；resync 不阻塞读循环；持久化有读路径或明确不写；语义从 Rust 导出 | W5-4、W5-5（k2k3-1..15）、R-21、W6-10 |
| **Web 壳** `web/` | 只做 I/O 垫片 + 视图适配；不各自近似协议字段；性能按测量分层（挂载/渲染/网络）；旧壳兼容与 `?core=old` 可验证 | W5-5、W5-4、W6-9/10、missed-1/2 |
| **运维/部署** `rust/deploy` | 只从 tip 干净构建；单一部署入口；迁移预检/健康门禁/回滚；部署窗口检查与记录；prod-smoke 可选挂接；告警演练本地 sink；secret 不进仓库 | W0-ops、W7-3/4/5、owner-3/8/9/10 |
| **文档** | `AGENTS.md` 是代理手册、`rust/docs/README.md` 是文档规范与地图、`architecture.md` 是架构总览、`protocol-v1.md` 是规范、dated 报告在 `文档/技术调研/`；链接不复制；规范文档随代码更新 | 本轮已完成文档整理（见 `rust/docs/README.md`） |

---

## 2. 当前状态锚点（HEAD `5aea96e7`，2026-12-29 23:30）

**已在代码中落地（需统一发布最新 Runner 构建并跑冻结 SHA 全量门禁）**
- **架构宪法与 L1 机械门禁（Wave 0）**：`5aea96e7` 落地 `architecture-constitution.md`、`pitfalls.md`、`development.md`、`check-architecture.sh` + `architecture-limits.json`（已接 `check.sh` 与 `pre-commit`）。
- **W1 权限规则安全重写（P0）**：`c4170cda` 已落地精确权限规则与 fail-closed 敏感路径阀（**待随最新 Runner 构建推到生产两台机**，并复核剩余边界测试）。
- **W2–W4 已起跑**：`c7862ebe`（W2 part 1：结构化错误分类词边界与 id 重置）、`ba36a041`（W3：Codex 子线程过滤、compact outcome、approvals/amendment 保真）、`355b2cee`（W4-5 part 1：seedHistory 生命周期）。
- **12-29 晚间线上关键修复**：`ef38f064`（UTF-8 脱敏与热路径隔离）、`65e93f12`/`cb8a4c5b`（有界 WS 单写任务）、`e55e568d`/`580898e6`/`01e3b754`（重连/spool 派发防重与 resume 续发）、`2b0cd4d7`（`TurnEnded` 同步 turn.status 终态）、`43f34d73`（Web `• Thinking` 假常亮止血 + 跳过终态 subagent 孤儿 trace）、`f7547f83`（ACP 先结算 thinking 再结算 message 消除误报）、`89a61578`（`hub-swap.sh` 前置校验不先停活服务）、`c2666813`（超长 `correlation_id` 容错）、`28a186c7`/`d0981772`/`dd10abe2`/`5a8f683e`（Pi MCP bearer 与 bot/peer 工具对齐）。
- **既有基础**：MF-01/02/04/05/06/07/08、`e6bc6839`（goal 恢复）、`08f19d76`（旧 Web contentRevision）、`10db730d`（Claude 后台排空）、K2 `BerryClient` 进 wasm、0033 `session_tool_records`、timeline 单游标并行、DSH `seedHistory` 定案。

**仍开放（按双轨收口原则分配：W0–W4 现役收尾，W5/W6 并入 Wave 1–5）**
| 优先 | 项 | 现状与归属 |
|---|---|---|
| **P0** | 发布最新 Runner 构建（把 `c4170cda` W1 权限安全 + W2/W3/W4-5 + `f7547f83` 送到两台生产机）+ 补齐 W1 剩余撤销/并发边界 | **代码已落地、待上线生效** |
| P1 | W0-ops（S-09 告警盲区 + `live_ingest_lag`/`replay_lag` 拆分 + `model_catalog_http` 探测容错 + Telegram 主告警通道接入） | 现役收尾（W0-ops） |
| P1 | W2 余项（ExitPlanMode、subagent 镜像、auto-compact 窗口、多 result）、W4 余项（DSH warm config_options、Cordis `subagent/end`、idle 顺序、字段路径） | 现役收尾（W2/W4） |
| P1 | W5-1/4/5（增量 `berry-domain`、Checkpoint、轻 `/snapshot` < 50KB、Web 四层影子状态退场、消除 Wasm 深克隆） | **并入 Redesign Wave 1/2/5** |
| P2 | W6-1..9（枚举 `serde(other)`、统一 `berry-mcp`、真实抓包夹具、DR 灾备、容量治理、旧栈清退） | **并入 Redesign Wave 1/3/4/6** |

> ⚠️ 与 reanalysis 快照相比，最新提交可能已改变个别发现（尤其是 Claude 生命周期与 contentRevision）；**每个工作包开工前用冻结 SHA 重读当前代码并跑对应测试**。

---

## 3. 波次总览

| 波次 | 内容 | 主 IDs | 退出条件 | 粗估 |
|---|---|---|---|---|
| **W0 基线与立即修复** | 冻结 SHA/全量基线（含 wasm32 检查）；旧 Web contentRevision 收口确认；S-09 告警盲区 & host alert 修复 | W0-1、W0-web（tools_timeline-1 已由 08f19d76 落）、W0-ops（owner-1/2/6/7/13、owner-4/5 部分） | 基线全绿并记录；告警 MySQL 测试（accepted-not-started、offline-on-restart、stuck-turn）绿；host alert 只在 SENT 后置位；旧 Web regex parity 测试绿 | 1–2d |
| **W1 权限规则安全重写（P0）** | always-allow 规则模型/匹配/敏感路径/生命周期/攻击矩阵 | R-01a/b | 全部攻击向量 fail-closed；仅精确展示请求可记住；跨模式/跨会话/跨适配器不泄漏 | 2–3d |
| **W2 Claude 生命周期与保真** | 复核 10db730d 后的 post-result；错误分类清理；ExitPlanMode/AskUserQuestion 真探针；task/subagent 镜像；900000 窗口；事件遗留 | R-02、R-03、R-13、R-14、R-24、R-26 | 假 CLI + 真 2.1.358 夹具覆盖 result 后后台/权限/空 result/多 result/resume；结构化错误分类词边界测试；ExitPlanMode 流程明确并接线；无 120s 尾巴回归 | 2–3d |
| **W3 Codex P1 批** | 子线程过滤、compact outcome、approvalsReviewer/read-only/settings、amendment 顺序/校验/不记规则 | R-06、R-07、R-08、R-09（+R-20 部分） | 两线程、compact、schema-valid approvals/settings、amendment option 测试全绿 | 1.5–2d |
| **W4 DSH P1 + seedHistory** | warm config_options、subagent 生命周期、idle/自主顺序、字段路径；**seedHistory 生命周期**；warm retirement/后台 job/寻址 | R-10、R-11、R-12、R-15；W4-5（dsh-2..6）；W4-6（dsh-11/13/14） | clear/delete/truncate 清 seed；rewind/clear 清 runner native id；两轮 warm 配置；真实 DSH 事件对象；字段路径按 0.3.0-rc.5 | 2–3d |
| **W5 记录/图片/提示/时间线/内核** | merge 剩余缺陷、图片剥离/上限、turn-notice/stall；工具记录与时间线全批；K2/K3 内核性能健壮性；stream_hold 取消安全；post-snapshot web 复核；**W5-6 统一事件/通知/会话状态（独立细节见统一事件计划）** | W5-1（R-04 + C-02/03/08/09）、W5-2（R-05）、W5-3（R-22）、W5-4（tools_timeline-2..19）、W5-5（k2k3-1..15 + missed-1/2）、**W5-6（UE-01..UE-20 + SS-01..SS-12）** | 全字段 fold 测试；all tool status 状态机一致；图片不绕过上限；TurnEndReading 顺序无关；timeline agentId/重复 terminal 修复；wasm 无整会话克隆/有超时/resync 脱离读循环；stream_hold cancel flush；**W5-6：9+ 场景端到端、NoticeRecord/SessionStatus 四端 golden、outbox 故障注入/去重/回滚** | 3–4d（+ W5-6 约 8–13 人日） |
| **W6 模型/兼容/测试/文档-gates** | 枚举/批拒绝、分类表、身份/provenance、typed usage、old-web、MCP bridge（鉴权/敏感路径/flavor）、Codex 剩余、测试夹具、cleanup、wasm32/node/env 文档门禁 | R-16..R-21、R-23、R-25、R-27；W6-10 | 新枚举带 `serde(other)`；单事件坏不整批拒；old-web 不漏关键事件；MCP HTTP 鉴权 + display_image 策略；真实夹具 + parity；wasm32 编译/测试 CI；node 测试不静默跳过；`hub.env.example` 修正 | 2–3d |
| **W7 验证/上线/运维收口** | 冻结 SHA 全量门禁、混合版本矩阵、schema/wasm 重建、部署窗口 guard/override、prod-smoke opt-in、演练与 tracker 对账、收据/观察期 | W7-1..5、owner-3/8/9/10/14、dsh-15 | 全量门禁绿；混合版本测试过；按 hub→web/wasm→runner 演练；窗口审计脚本；收据与回滚命令；tracker 与真相一致 | 1–2d |

---

## 4. 工作包详细任务

### W0 — 基线与止血

**W0-1 冻结与基线（每个执行线开工前）**
- 选定并记录目标 SHA（建议当前最新 tip；如 `10db730d` 或其后）；不把并行线脏文件纳入提交。
- 基线命令：`cargo fmt --all -- --check`、迁移检查（`rust/scripts/check-migrations.sh`）、schema freshness、`cargo clippy --workspace --all-targets`、`bash rust/scripts/check.sh`（自动探测/要求 MySQL，`BERRY_TEST_REQUIRE_DB=1` 或 `BERRY_TEST_MYSQL_URL`）；**新增** `cargo check --target wasm32-unknown-unknown -p berry-client-core -p berry-client-wasm`（若本机已装 target）与 wasm pkg 重建 diff（`RUSTFLAGS`/wasm-bindgen 版本需固定并写入脚本）；Web `bun run --cwd web typecheck` + `vitest run`。
- 记录既有失败（若有）到计划/收据；用冻结 SHA 重锚 critic 指出过时行号。

**W0-web 旧 Web 内容分类收口**
- `08f19d76` 已把 `web/src/core-bridge/transcript.ts` 的 `TRANSCRIPT_EVENT_TYPE` 改为等于 `berry_protocol::event_class::CONTENT_EVENT_TYPES`（含 `command.completed`、去掉 background/subagent/workflow/error）并加 `transcript.test.ts`。**复核**：`?core=old` 路径、`projections.ts`/`events.ts` 是否还有第二份手写名单；确认后关闭 `tools_timeline-1` 并保留 parity 测试（从 wasm 导出常量或 golden 文件，避免再次手抄）。

**W0-ops S-09 告警盲区 + host alert bug（多数不需 owner）**
- `owner-1`：`alerts.rs::prompts_never_taken` 覆盖“runner 已 accepted 但无 `turn.started`”的情况（`accept_dispatched_command` 已清 `dispatched_command_id`；用 `active_turn_id`/commands accepted 状态 + 2 分钟阈值，独立于 `dispatched_command_id`）；加 MySQL 集成测试。
- `owner-2`：hub 启动时对账机器在线状态（启动把机器标 offline 或 `offline_runners` 对 `online_state=online` 但 `state.runners` 无活连接在 grace 后按 offline 处理），加测试。
- `owner-6`：对 active turn 永久沉默按同一 `turn_notices::due` 规则发 hub 告警（`Sinks::NoServerChan` + Web Push），一次 per turn/notice，冷却 `STALL_REPEAT`；与 W5-3/R-22 的 stall 单一权威决策绑定（见 D7）。
- `owner-7`：`hub-alert.sh` 仅在 `SENT=1` 后写 `alerted=1`；冷却只在成功发送后更新；备份阈值 30h→26h（或更新需求文档）；webhook `curl` 加 `--fail`；补测试。
- `owner-4`（部分）：`alerts::notify` 在 subscriptions==0 或 sent==0/failed>0 时打 WARN 并把结果暴露到 `/api/v1/notify/status`（已有）；host 周期检查 notify/status 可用性（可作为 W7 运维）。
- `owner-5`（安全默认）：`BERRY_SERVERCHAN_DAILY_CAP` 在设了 SendKey 但未设 cap 时默认 2；agent `notify` 默认 `Sinks::NoServerChan`（owner 可配置打开）；测试“无 cap env → 2”“agent notify 不打 ServerChan”。
- `owner-13`：把 45s half-open `silence_limit` 做成 env 可覆盖，加集成测试（半开 socket 触发 drop → machine offline → turn 处理）。
- 验收：新增 alert 单测/集成测试；`hub-alert.sh` refuse-then-accept 案例：无成功通道不置位、成功后才记冷却、webhook 4xx 不当成功。

### W1 — R-01 权限规则引擎安全重写（P0）

涉及 `permission_rules.rs`、`sensitive_paths.rs`、`claude.rs`、`codex.rs`、`acp.rs`、`permission.rs`、`ws.rs`、`config.rs`。

1. **立即收口（W1a，可先单独提交）**
   - 停止记录/匹配：`Subject::Tool` 回退、来自 Codex/网络 amendment 的规则、含未解析 shell 语法/多段/重定向的规则、非规范化路径规则、跨权限模式规则。
   - 最小安全态：always-allow 只接受“同模式 + 精确 argv（单段、无操作符）+ 精确规范路径 + 非敏感”的规则；其余降级 allow-once；提供环境开关 `BERRY_PERMISSION_RULES=off` 默认关闭直到 W1b 完成（或默认仅精确规则，按 D1 决策）。
   - `ws.rs` 把 `--state-dir` 真传给 `PermissionRules`（当前传 `None` 走默认目录）。
2. **规则模型**
   - 字段：`kind`（ExactArgv/ExactFile/ExplicitDir）、`mode`（权限模式）、`adapter`、`cwd`、`scope`（session/workspace，显式选择）、`created_at`、source（user explicit only）。
   - 不得无 scope 的全局工具规则；持久化到 state-dir，原子写+文件锁；上限淘汰策略可配置；支持 list/revoke；`forget` 在会话删除/归档/重置时调用。
3. **记录规则**
   - 按完整 argv 精确匹配；对 `SUBCOMMAND_TOOLS` 不再取第二个 token（`git -C` 例子）；`bash/sh/zsh/python/node/rm/mv/cp/chmod/find/xargs/env/npx/cat` 等解释器/破坏性/长尾工具永不做前缀规则。
   - paths 默认精确文件（规范化后）；目录只由用户显式选；不用 `parent_dir` 自动放宽。
   - Codex amendment 不生成 session rule；只回放精确 amendment（与 W3-4 联动）。
4. **路径与命令解析**
   - `sensitive_paths`：支持 `~`/`$HOME`/`${HOME}`；检查前词法规范化（`.`/`..`/重复斜杠/尾斜杠）+ realpath/best-effort canonicalize（symlink；失败 fail closed）；相对路径基于会话 cwd；`path_within` 按规范化组件边界；平台大小写规则；去掉 `joined.contains` 子串匹配，按路径段精确匹配；`command_touches_sensitive` 补贴连重定向（`>>`/`<`/`2>`）与相对路径。
   - shell lexer：引号/转义/操作符（`;`、`&&`、`||`、`|`、单 `&`、换行、`$(...)`、反引号、子 shell、重定向）；未解析算子 fail closed；`sudo/doas/env/command/exec/xargs` 按 basename/任意包装层检测；引号/转义绕过无效。
   - 外部工作目录策略可配置（不默认把所有绝对路径都当敏感导致规则全失效）。
5. **模式/生命周期**
   - 规则只在同模式或更严格模式有效；auto 走同一敏感路径阀，决策记录 `resolvedBy: rule|auto`；评估 Claude 2.1.358 `--permission-mode auto` 与 runner 侧 auto 的取舍并文档化。
   - 生命周期：state-dir 生效；锁/并发；上限淘汰；`forget` 接线；提供撤销入口。
6. **攻击矩阵测试**（Claude/Codex/ACP/DSH 共享规则单元 + 适配器集成）：
   - 首词扩权：`rm -rf build`→`rm`；`git -C repo commit`→`git -C repo push --force`；`bash x`；`python3 a.py`。
   - 工具回退：Codex `FileChange` 无 grantRoot、`Permissions`、空 command；DSH `apply_patch`。
   - shell：`git commit -m don't && rm -rf foo`；`ls & rm -rf x`；`$(...)`/反引号/子 shell；`"sudo"`、`\sudo`、`env sudo`、xargs。
   - 路径：`/tmp/../etc/hosts`、`/Users/x/../etc/hosts`、`proj/../other/x`、出租父目录、symlink、相对路径、大小写、`~/.[s]sh/config`、`~/.ss"h"/config`、`echo x>>/etc/hosts`、`cat</etc/hosts`、`$HOME` 外 cwd。
   - 生命周期：模式切换失效、state-dir、会话删除后不可用、并发写。
- 验收：全部 fail closed；合法的精确重复自动放行；无 `Subject::Tool` 持久化规则；跨适配器/跨会话不泄漏；开关可回退。

### W2 — Claude 生命周期与协议保真

- **W2-1 R-02 post-result 复核/收尾**（先读 `10db730d`/`a6677c5b`/`0788dbe7`/`386eb3c1` 当前实现）
  - 已修（声明）：有 live 后台任务/工作流/子代理时不启 120s 静默杀，等排空才起退出 grace；空 result `num_turns=0` 不设 outcome、5s 窗口且新 turn 帧会解除；取消/超时杀进程组；结束后仍开 workflow 置 cancelled；2s EOF bound。
  - 仍需确认/补：post-result 晚到 `control_request` 的显式响应（不能静默丢）；后台 > grace 的合法长任务策略；pending permission/question 在流结束时取消并 emit `*.cancelled`；单 `ClaudeTurnState` 多 result 覆盖（按 result 存记录/映射 Berry turn）；`result_index` 与 resume。
  - 测试：fake CLI 断言“result 后等 stdin”（防退回）；result+慢权限；result+后台 >15s；永挂后台；多 result；`--resume` 两轮；真实 2.1.358 夹具。
- **W2-2 R-03 / C-05 错误分类**
  - 清理 `diag::classify_error_kind` 的裸数字子串（`contains("400")`/`"401"`）：结构化字段优先；文本匹配加词边界并先查 timeout 再查状态码；映射 401/403/429/529/400/context-length。
  - 成功/终态后清 `last_error_id`，防跨 result 覆盖旧错误 id。`f0456a9c` 已做“provider 结构化错误优先于文本”，补测试与词边界。
  - 真实 400/401/429 fixture；断言一条去重 error + retry 条目关闭/复用。
- **W2-3 R-13 ExitPlanMode / AskUserQuestion / plan_response**
  - 核实 2.1.358 计划文件流程（`<config>/plans/<slug>.md`）是否走 `can_use_tool`；把 plan 审批接到权限/计划状态并更新 `PlanRecord`；`commands.rs` `plan_response` 接线到 ws 或以未使用清除。
  - 真实二进制/mock 验证 `updatedInput.answers` 键与 web footer 一致；保留 fake CLI 测试；补 abort/cancel 测试。
- **W2-4 R-14 subagent 镜像遗留**
  - `task_id` 单一记录（`task_started` 时从 tool-call keyed 记录迁移并关联 `tool_call_id`）；`agent_type = subagent_type`（+`task_type` 另存）；携带 `run_id`/`is_backgrounded`/`spawn_depth`/`parent_task_id`/`start_time`；`task_notification` 的 `summary`/`output_file`/`usage` 写入 background/subagent；`needs_user_action`/`waiting`/`blocked` 映射 attention 而非 completed；`task_updated` 与快照一致；sidechain 用 `agent_id`。
- **W2-5 R-24 auto-compact 900000 窗口**
  - 从模型目录上下文窗口/模型配置推导；`CLAUDE_CODE_AUTO_COMPACT_WINDOW` 仅对已知 1M 模型或显式配置生效；尊重 `modelSettings.autoCompactWindow` 与 machine settings；可被 runner/hub 覆盖；测试 200k/1M/按模型配置。
- **W2-6 R-26 事件保真遗留**
  - `command_lifecycle` 回执；`mcp_tool_use`/`mcp_tool_result`/通用 `*_tool_result`/`redacted_thinking`；server tool 状态闭环；`ToolKind` 补 `AskUserQuestion`/`EnterPlanMode`/`mcp__*`；init 读 `terminal_slash_commands`/`plugins`/`capabilities`；stderr 有界捕获；native ids 与 `local_command` 关联。

### W3 — Codex P1 批

- **W3-1 R-07 线程过滤**（`codex.rs`）：`apply_scope`/`handle_frame`/通知派发提取 `threadId`（及 `turnId`），非 `state.thread_id` 路由到子状态或丢弃+计数，绝不改主回合 `terminal`/`outcome`/items；两线程测试。
- **W3-2 R-06 `/compact` outcome**：`contextCompaction` item/completed 与 `thread/compacted` 在 `state.compacting` 下设 `outcome=Completed`/`stop_reason=compact`（或等有界 drain 的 `turn/completed`）；`outcome_from_state` 断言；两路径测试。
- **W3-3 R-08 approvalsReviewer / read-only / settings schema**：`thread/start`/`resume`/settings 发送 `approvalsReviewer`（默认/read-only/yolo→`user`；autoReview→`auto_review`）；`read-only`→`approvalPolicy:"never"`；解析对象 `collaborationMode.mode`、`approvalsReviewer`、granular policy；把 `codex_polish.rs` fixture 改 schema-valid。
- **W3-4 R-09 amendment 顺序/校验/规则放大**：`accept_for_session` 保持第一个 `allow_always` 或 amendment 独立 kind；校验 `option_id ∈ offered options`；缺参数回退 accept/decline；多网络 amendment 全应用或拒绝；独立权限超时（不复用 question timeout）；**不从 amendment 写 session rule**；humanCommand 选项集合按 schema。
- **W3-5 R-20 部分（可并入 W3 或 W6）**：`serverRequest/resolved`、`subAgentActivity` 字段、collab 状态、`cancelled`/`interrupted` tool 状态、async `agentMessage` 问题、`rawResponse/completed` usage、`thread/resume` `excludeTurns`；动态工具/config/MCP/developerInstructions/serviceTier/personality 视范围进 W6。

### W4 — DSH P1 批 + seedHistory

- **W4-1 R-10 warm `config_options`**（`acp.rs`）：`run_warm_turn` 的 `next` 携带 `state.config_options` 或 `WarmProcess` 持有且每次 `set_config_option`/`config_option_update` 更新；`effective_new` 读当前有效值；两轮 warm 测试改配置。
- **W4-2 R-11 subagent 生命周期**（`streamer.mjs`、`acp.rs`）：注册 `ctx.on('subagent/start'|'subagent/end')` 读 `SubagentRunEndInfo{runId,provider,parentSessionId,id,stopReason,lastAssistantMessage}`；删除 `session/event` 内 dead 分支与 `SubagentProgress`；不把子 `agent/assistant-stream` attempt end 当完成；`subagent.rs` terminal guard 不吞重试快照；Rust 按 stopReason 映射 completed/cancelled/failed；真实 DSH 对象 + abandoned-retry harness 测试。
- **W4-3 R-12 idle/自主与顺序**：持久 collector 保留 idle 状态事件（config/commands/plan/title/usage/artifact）并带原时间戳；自主活动能起 Berry turn/边界；prompt 返回后有界 drain 或从 `turn/end`/stopReason 取 outcome，bridge notices 与 ACP stdout 单一队列/排序；`Notice::TurnEnd` 尊重 `turn` 字段；usage 两到达顺序测试；保留 `background_sessions` hello 测试。注意：“detach 保留 TurnEnd”机制已证伪——`AcpTurnState::new` 每轮重置 `turn_end_*`；残余风险是上一/自主 TurnEnd 在本轮 reset 后到达，turn 字段被忽略。
- **W4-4 R-15 字段路径批量**：按安装的 DSH 0.3.0-rc.5 真实形状：`message.source.model`；goal `roundsStarted/createdAt/updatedAt` 在 `GoalSnapshotChangeMeta` 顶层；`JobSettledData` 无 `exitCode/result`；`LlmFailure` 用 `status`、无 `retryable`/`statusCode`；ACP `usage_update` 只 `{used,size}`、cost `{amount,currency}`（`{amount,currency}` 归一）；Err 分支（`acp.rs:5051-5054`）用 `turn_end_kind/code/message` 结构化分类而非硬编码 provider_error；injected-message 白名单（`d214e923` 已收窄部分，按最新核对）；DSH 0.3 不发 unstable plan/compaction updates 标 latent。
- **W4-5 seedHistory 生命周期（新 P1，先于任何 rewind/clear 信任）**
  - `dsh-2`：`clear_session`、消息 delete、truncate 调 `forget_seed` 或重算 `seed_history`；下次 prompt 不再灌已删内容；测试 fork→clear、delete/truncate、clear DTO。
  - `dsh-4`：rewind/clear 显式 `forget_native_session` 信号清 runner 缓存+持久化 native id（`turn.rs`/`state.rs`/`ws.rs`/`acp.rs`）；不带 history 时不 resume 旧 id；`session.drop` 清 runner state；测试持久化 state dir、缓存 runner、离线重连、rewind-to-zero/clear。注意 `history.is_some()` 不能当 forget 依据（rewind-to-zero 两者皆 None）。
  - `dsh-5`：seed 清除改到“prompt 成功被代理交付/accept”之后，首次失败保留 seed 并清掉新绑定的空 native id；cwd 校验在 `TurnStarted` 前或失败不消费 seed。
  - `dsh-3`：`seedHistory` 加 `METADATA_INTERNAL_KEYS`；fork/rewind/clear 返回重新读取后的行。
  - `dsh-6`：补 fork seeding / prompt `session.history` / TurnStarted 清 seed / clear/delete/truncate / `</conversation>` 转义 / token 预算文档；协议 §16.3 说明 60k 字符上限与 compaction 风险。
- **W4-6 DSH warm retirement/后台/寻址**：`dsh-11` 温进程退场/驱逐不静默丢活 job（`background.lost` 或跳过带活 job 的驱逐，idle settlement 待 turn 或新增 turn-less 路径）；`dsh-13` 嵌套/无 catalog 子代理寻址与 `parent_agent_id`、pre-bind 缓冲；`dsh-14` node 必需（CI 不静默 skip）、扩展 harness、surrogate 安全 tail（`streamer.mjs:444`）。
- **定案**：`dsh-1` 原生 fork/rewind 不存在——所有 tracker 标 settled，不再开任务。

### W5 — 记录/图片/提示/时间线/客户端内核

- **W5-1 R-04 + critic C-02/03/08/09 记录合并**
  - Goal：`GoalStatus::default()=Active` 问题已由 `e6bc6839` 处理；复核 `records.rs` `merge_from` 是否仍用默认值比较，补 paused→active、provider phase=None 不从 paused 变 active 测试。
  - Tool：去掉 rank `>=` 同 rank 覆盖；`InProgress`/`AwaitingApproval` 同 rank 时以状态机为准（AwaitingApproval 不被滞后 InProgress 抹掉；终态替换规则明确）；`ToolKind::Other` 视为显式值；补 `ToolCallRecord::merge_from` 测试矩阵。
  - 终态谓词统一：`Interrupted`/`Unverifiable` 在 merge rank 与 `is_terminal`/`close_tool_record`/transcript/client 保持一致（tools_timeline-6）；ACP/Codex 发正确 terminal 事件。
  - `UsageRecord::merge_update`：`input_tokens`/`output_tokens`/`total_tokens` 改为 presence-aware，cost-only/estimate/context 更新不清零 token；`cost_usd`/`model_usage`/`cumulative` 独立合并；测试 output-only Claude、DSH context-only、cost-only、两到达顺序。
  - `TurnEnded` 关闭开放工具：范围限该 turn/adapter 打开的工具，或三端一致；`statusDetail`/`completedAt` 后续 fold 保留；`background.lost{promoted}` workflow 对齐。
  - `StateChange::ToolUpdated` 携带 tool record/delta（`k2k3-13`），避免每事件读整 `SessionView`。
  - 全字段 fold 测试覆盖 store projection、client state/snapshot、hub transcript（当前 Subagent 之外多为旧字段子集）。
- **W5-2 R-05 图片与 payload 上限**
  - `tool_images.rs`/`ws_runner.rs`：图像检测/剥离/大小上限扩展到 `structured_output`、`meta`、MCP `{content,structuredContent,_meta}`、Codex `contentItems`/`dynamicToolCall`；递归规范化 image block；inline base64 超 allowance 剥离/外置；`claude.rs` 存 `toolUseResult` 时剥离/限制。
  - `Notice.data` 大小/脱敏；权限记录不重复完整 tool input；DSH `meta` 不双写且有上限；测试大图/8MiB/Notice 上限。
- **W5-3 R-22 turn-end notice / stall 集群**
  - `TurnEndReading::observe` 顺序无关：`Text` 不被 `ThinkingSettled` 覆盖；`Notice`/`ErrorRetry`/adapter-only notice 不计 `Spoke`；补 DSH/ACP `message→thinking` 顺序、Claude/Codex 对应测试。
  - 单一 stall 权威或明确互斥/去重（建议 hub-only 或 runner-only + capability；与 D7 一起拍板）；hub 用 per-turn last-event 而非 `session.last_event_at`；pending 来自 live 冲突；`BERRY_*_TURN_STALL_MS=0` 语义一致。
  - `TurnEnded`/session 结束取消 pending permission/question；`PermissionResolved` 配对 `PermissionRequested` 或新增 auto-resolved 事件并更新 store/client/old-web。
  - `inTranscript` notice 的 source allowlist/长度上限；store/client/snapshot/timeline fold 携带 `inTranscript`/code/source。
- **W5-4 tools 状态记录 + 时间线（tools_timeline-2..19，1 已由 08f19d76 修）**
  - `-2`：`/timeline` 页面路径（`facade.ts` `legacyRowsFromTimeline`/`/timeline`）按 `agentId` 路由到子代理 trace 或从顶层过滤；`timeline.rs` 折叠按 agent 过滤；facade/timeline 测试。
  - `-3`：重复 terminal 不重写 `ended_seq` 或 `ToolResult` 用全局最后 terminal seq；分页重复 terminal 测试。
  - `-4`：边界 span 查询必须包含仍 open 的调用（按 status 或非 terminal starts 查）。
  - `-5`：`call_id VARCHAR(191)` → 新迁移 0035 宽度/哈希键（接受最长 266 字符复合 id）；不改 0033。
  - `-6/-7/-8/-17` 与 W5-1 合并；`-9` 0033 回滚重升级对账/回填测试，后续迁移回收旧 `tools` 列；`-10` unread 粒度按 D8，错误 fallback 改 0/上次值而非 seq 差；`-11` 列表 unread 改为分组查询/维护计数 + ETag 在装饰前 + 覆盖索引（生产 limit=500、archived=all、只 `transcript_seq>last_read_seq` 行进 DB，需 EXPLAIN）；`-12` lookback per-call DESC LIMIT + 有界/日志，`/transcript` N+1 复用；`-13` 只统计会出行 calls + 覆盖索引 + span 测试；`-14` 并发有界 + 错误日志 + 缓存上限（必要时一致性读）；`-15` 批量写/按批清理/元数据专用读/DESC+reverse；`-16` client tool map 200 上限与 hub 一致；`-18` 文档；`-19` MySQL 测试 + EXPLAIN/bench。
- **W5-5 K2/K3 内核与 Web 性能/健壮性（k2k3-1..15 + critic missed-1/2）**
  - `k2k3-1`：消除每事件整会话深克隆/持久化克隆/broadcast 克隆；重复/空 change 事件跳过 persist/notify；event by value；`receiver_count()` 保护；持久化按 id/dirty；测试内存/分配/延迟。
  - `k2k3-2`：wasm `fetch` 加 25s/30s 超时 + `AbortController` + `cache:'no-store'`；自动 resync 改 detached per-session task（有界重试/退避）不阻塞读循环；失败后重新订阅；透传或移除桥的 `signal`。
  - `k2k3-3/4`：按 D9 决定“补完 wasm hydrate+outbox 导出并测试”或“停写 session/outbox、依赖壳 sendOutbox、清旧前缀”；无论如何修 QuotaExceeded、>2MB 不序列化丢弃、listener 清理、storage 不可用降级到内存。
  - `k2k3-5`：wasm 不发/不序列化 `HubFrame`（或 opt-in）。
  - `k2k3-6`：单长心跳 timer 不泄漏；`Instant` 用 `performance.now()` 单调时钟。
  - `k2k3-7`：订阅本地 forget 无条件执行、`hub.error` 清订阅、初始连接 resubscribe、explicit disconnect 清。
  - `k2k3-8`：`inSnapshotCall` 作用域化为 per-request/session 或缓冲；`snapshot_required`/`event_gap` 恢复为 live gap 信号；修现有 live consumer 回归测试。
  - `k2k3-9`：W6-10 加 wasm32 编译/clippy/测试 + 固定版本 wasm-bindgen 重建 pkg diff + browser/node smoke。
  - `k2k3-10/11/12`：D10 决定体积预算/删死导出（`BerryCoreWasm` 等确认无外部消费者后）；reconnect options/jitter/hidden pause；修契约/文档/d.ts 注释。
  - `k2k3-13/14/15`：ToolUpdated 带 record 降低 view 读取；core vs web 新事件 parity（见 W6-5）；记录 cfg-gated 架构偏离或引入 Transport trait（决定）。
  - **missed-1 `stream_hold`**：cancel/drop 时 flush；drain 分支更新 `first_live_ms`/`last_activity`；stall notice 前释放 held 保序；补集成/e2e（非零 hold）与取消测试；上线后量 delta 数与延迟。
  - **missed-2 最后 3 个 web 提交复核**：joined-card 尾部 16 parts 渲染/展开/搜索/分享；`berry-expand-all-parts` 非冒泡路径单测真实路径；reasoning/tool/streaming re-expansion 测试；核对 `nodes`/`thread_render` 线上样本；K2-1 验收项（core-bridge 传输代码 −50%、`?core=old` 复查、K2-4 冷离线行为）补记录或明确接受残余。

- **W5-6 统一事件、通知与会话状态（2026-12-30 新增；完整方案见 [`berry-2.0-unified-events-and-status.md`](berry-2.0-unified-events-and-status.md)）**
  - 目标：类型化 `BerryEvent` 唯一持久事实；`berry-domain` 纯派生 `NoticeRecord`（通知/时间线/未读/外发）与 `SessionStatus`（顶部/列表/移动端状态）；`notice_codes` 注册表；`NotificationPlanner` + `notice_outbox/notification_deliveries/notification_state/notice_acks`（0038+）；公开投影/脱敏/i18n；replay 精确抑制（非 `Origin::Replay` 一刀切）。
  - 事件补齐：`session.model.changed`（from/to、switchId、phase、cause、reason、triggerErrorId；手动/PATCH/spawn fallback/Codex reroute/Claude fallback/DSH selection/拒绝全发）；`agent.status.changed`（exitCode/signal/blocked/unavailable/runner 断线）；`ErrorRecord` 扩展 + `errorChainId` + 分类器 v2（504→`gateway_timeout`、429/402/503/529/404/413、context 全文案、DSH `failure.status`、relay reasonCode、Pi）；compaction 字段/trigger 归一；typed `RateLimitRecord` + Claude `allowed+at_limit`；title 所有路径+锁；turn.ended error/exit；background 记录补 cwd/attention 清除/promoted 静默/镜像去重。
  - 场景与文案：`Model switched from {from} to {to} ({reason})`；**错误驱动切换合并一条终态行 `Model {from} failed: {errorKind} (HTTP {status}) — switched from {from} to {to}`**；`context.too_long`、`context.overflow`（80/95/100% + 跳变，可配，100% 不自动压缩）、`model.rate_limited`、`agent.exited/abnormal`、`background.task.attention/failed/lost`、`context.compaction`、`session.title.changed`。
  - 会话状态：顶部摘要条必须信息丰富（活动/阶段 · 目标 x/y · 任务 x/y · 后台任务/等待 · 子代理/工作流 · 待确认/待回答 · 上下文 % · 活跃通知）+ 弹出 Popover/Sheet 全部分区；**底部 StatusBar 删除后台任务文案**；后台计数只数通用 `command/monitor/background_task/heartbeat` 且 active，waiting 单列，subagent/workflow 镜像去重；goal/tasks/subagents/workflows/waiting 只来自事件记录（不再扫工具块/聊天归约）；`SessionView.status` + `SessionDto.statusSummary` + `session-status-golden.json`；stall/phase 接 `TurnLifecycle`。
  - 任务包：**W5-6A** 协议与兼容地基（E0）；**W5-6B** 生产者修复（E1）；**W5-6C** Domain/读模型 + SessionStatus（E2）；**W5-6D** 通知管道 planner/outbox（E3）；**W5-6E** UI/客户端（E4）；**W5-6F** 测试/灰度/文档（E5）。DoD/边界/测试矩阵见统一事件计划 §6/§9。
  - 决策：D14–D21（见 §7 修订）；U-D1..U-D25 与开放问题见统一事件计划 §8。

### W6 — 模型、兼容、测试、文档门禁

- **W6-1 R-16 枚举增长/批拒绝**：`Channel`/`Origin`/`ToolKind`/`ToolStatus`/`GoalStatus` 加 `#[serde(other)] Unknown/Other`；未知 payload 原样保留不丢；`ws_runner.rs` 批解码失败逐事件跳过/报错；文档写 hub-first/capability gate。
- **W6-2 R-17 分类表**：`event_class` 作为 Rust 唯一常量表（21 类已存在）；`list_changes`、old-web、store SQL 从它派生；`protocol-v1.md` §93 声明更新；75 变体 parity 测试。`tools_timeline-1` 已修但保留生成式防再次漂移。
- **W6-3 R-18 身份/provenance**：`entity_id`/correlation/`parent_event_id` 接入；resolved/cancelled payload 带 `tool_call_id`；`EventSource` timestamp/清理死字段；`native_turn_id` 不用 hub id；hub 确定性幂等 id（`queue.rs`、`session_tools.rs`）；provenance 在单一站点填充。
- **W6-4 R-19 / C-07 typed usage / rate_limit**：typed payload 与 `extra`/别名双写一版；Claude snake_case + object `modelUsage` 兼容；Codex 不再 raw `extra` 覆盖 typed；ACP cost `{amount,currency}` 归一；`usage.basis` 枚举/常量进协议（含 `live`/`cumulative`），store SQL 不再独占规则；测试 old-web 读取。
- **W6-5 R-21 old-web / 生命周期 / config**：old-web bridge 补 5 类新事件与 config/catalog/commands 视图；请求 id 加 session/turn/process scope；Codex archived/deleted/closed 映射 `sessions.status`；仅 cwd settings 不丢；store/client mode/active_turn.model 规则统一；ACP catalog 空/部分更新语义；core 已处理的新事件在 web 侧 parity。
- **W6-6 R-23 MCP bridge（先等并行线落盘）**：`skill_lookup` flavor 参数化（`99918bab` 已修，复核其余）；`display_image` 走敏感路径/cwd 策略；检测 `--system-prompt-file`/`--append-system-prompt-file`，`--settings` 顺序；**MCP HTTP loopback 加鉴权/生命周期绑定（C-06）**；工具调用并发不阻塞 `tools/list`；TTL/文档；meta 语义；端到端 MCP 测试。
- **W6-7 R-20 Codex 剩余**：`serverRequest/resolved`、动态工具（`item/tool/call`+`dynamicTools`）、config/MCP/developerInstructions/serviceTier/personality、`rawResponse/completed`、multi-agent raw v2、async `agentMessage` 问题、`thread/resume excludeTurns` 等；schema-valid fixtures。
- **W6-8 R-25 测试架构**：提交真实捕获夹具（Claude 2.1.358 400/401/429、multi-result/resume、AskUserQuestion roundtrip、command_lifecycle；Codex 0.180 两线程/compact/approvals；DSH 0.3.0-rc.5 subagent lifecycle/warm config/顺序/seedHistory）；CI schema 校验；fold/usage/攻击向量/混合版本 parity；node 必需。
- **W6-9 R-27 状态/性能/文档清理**：`UsageThinking` 不触发整份 session_state 重写或节流；snapshot overlay/epoch reset 对称；client notice 去重/上限；compaction duration；legacy `/transcript` 复用 lookback；resume-upgrade 残留 prompt 快照；scheduled `clientLocalId` 唯一约束/事务（0028）；WS 批量按字节切分（含 live 64-batch，dsh-12，防 256K snapshot/8MiB 图超 16MiB 帧）；web diagnostics 开关/隐私；`hub.env.example` 修正（FORK_MAX 2000→100000、ServerChan cap 2）；architecture §4 环境变量审计脚本（`check-env-docs`）；DSH surrogate/eviction/pre-bind；docs/README 对齐。
- **W6-10 门禁/文档**：CI `cargo check/clippy --target wasm32-unknown-unknown -p berry-client-core -p berry-client-wasm` + 固定 wasm-bindgen 重建 pkg diff；web 测试/typecheck 门；node 测试不静默 skip；`check-pitfalls` 旧 TS 门不动；pre-commit rustfmt（已有 `6ac073ca`）；新增 env-doc/分类 parity 检查；文档体系按 `rust/docs/README.md` 维护。

### W7 — 验证、上线与运维收口

- **W7-1 冻结 SHA 全量门禁**：fmt、迁移检查、schema freshness、clippy、`check.sh`（带库）、wasm32 编译/clippy + pkg diff、Web typecheck + vitest、e2e/真实夹具；记录结果。
- **W7-2 混合版本矩阵**：新 hub+旧 runner / 新 runner+旧 hub（`inTranscript`、`background_sessions`、新枚举、`basis`、新通知）；旧 web/wasm+新 hub（严格解码不崩、未知事件忽略）；新 web+旧 hub 降级；旧存储事件反序列化（旧 `round_summary`/`basis:"last_call"`）与 `/api/v1/usage` 聚合；必要时回填或 SQL 排除历史双计。
- **W7-3 发布顺序/回滚**：hub + migrations（只加列/表）→ web/wasm（严格解码同步更新）→ runner（新事件/规则/auto）；每步备份、回滚件、健康门禁；`deploy-hub.sh --rollback` 只换二进制；迁移回滚限制写清； `?core=old` 保留验证。
- **W7-4 运维/部署窗口（owner 决策后）**：`hub-swap.sh` 加 `TZ=Asia/Shanghai` 窗口 guard（10:00–12:00/15:00–18:00）+ `--window-override <reason>` + 台账 `window=in|out`; rollback 豁免；`deploys.log` 7 天窗口外审计脚本；明确 Web/runner（含 `742557c8` 默认 resume 自动升级）是否在 scope。`deploy-hub.sh --prod-smoke` 可选：从 dev Mac 发起、自动选在线 claude 机器、409/离线 exit 2 skip、模型慢不触发回滚；是否默认 on 由 owner 定。`owner-9` 生产 runner 停机演练需 owner 批准（替代：第三 runner/CI 阈值注入）；`owner-8` 409 fast-path；`owner-13` 半开测试已在 W0-ops。
- **W7-5 Tracker/文档/收据**：更新 `未完成事项聚合输入`、切流记录、Parity：标 DSH fork/rewind settled；移除已完成项（FCM relay、image、subagent streaming、streamer 测试、tool-call-preparing、relay_calls、MCP 旧工具面、carry_running、Node closure、disk 等）；**不要把 allow_always 标 done**；加 gpt-5.5 gateway pollution；记录 input translation decision；收据记录冻结 SHA、提交号、测试结果、部署/回滚演练、残余风险；观察期指标（规则命中/拒绝、stall 双发、未知事件/枚举、usage 差异、MCP 调用来源）。

---

## 5. 依赖关系与并行/文件所有权

**排序**
1. **W1 R-01 P0 第一**，不被其他工作拖后（文件主要是 `permission_rules.rs`/`sensitive_paths.rs`/adapter 权限入口）。
2. **Phase A 并行快修（不同文件，可与 W1 并行）**：
   - W0-web（已由 `08f19d76` 落地，做验证/关闭）
   - W0-ops alerts（`alerts.rs`、`main.rs`/`state.rs`、`hub-alert.sh`；注意 `ws_runner.rs` 与 W4 seed 工作重叠）
   - W5-5 的 `k2k3-1/2`（`client-core/{client,rest,runtime}.rs`、wasm storage）
   - W5-4 的 `tools_timeline-2/3`（`facade.ts`/`timeline.rs`/`transcript.rs`）
3. **Phase B seedHistory + DSH**：W4-5（dsh-2/4/5/3/6）先落，才谈 rewind/clear 可信；W4-1..4 与 W0-ops 共享 `ws_runner.rs`/`acp.rs`/`http.rs` 的需 rebase/分 hunk。
4. **Phase C 记录/时间线/内核**：W5-1/W5-4/W5-5 共享 `berry-client-core/src/{state,snapshot_state}.rs`、`web/core-bridge/{index,events}.ts`，需单一 owner 或严格 hunk 拆分；`tools_timeline-5` 用新迁移（不改 0033）；0033 回滚对账走迁移/启动任务。
5. **Phase D gates/docs/rollout**：W6-10 先于发布；W7-4 依赖 owner 决策；W7-5 可随时做文档对账。

**文件冲突提醒（共享工作树）**
- `rust/crates/berry-hub/src/ws_runner.rs`：W0-ops(owner-2/6 相关)、W4 seed、W4-3 顺序、W5-4 timeline 读。
- `rust/crates/berry-runner/src/acp.rs`：W4 全部。
- `rust/crates/berry-runner/src/claude.rs`：W1 权限、W2 R-02/03/13/14/24/26。
- `rust/crates/berry-client-core/src/state.rs`、`web/src/core-bridge/events.ts`：W5-4 与 W5-5。
- `rust/crates/berry-runner/src/mcp_bridge.rs`/`mcp_http.rs`/`session_tools.rs`、`berry-hub/src/session_tools.rs`：当前有并行线脏改动，**等落盘后**再做 W6-6。
- 所有迁移：不能编辑已提交文件（校验和），只能新文件；并发线同时写迁移前先约定编号（先 `git fetch`/查目录）。

---

## 6. 测试与门禁矩阵

| 改动类型 | 必需验证 |
|---|---|
| 文档/计划 | 本地链接、`git diff`、与代码快照一致 |
| 协议/`berry-protocol` | `cargo test -p berry-protocol`；`berry-schema` 重生成 + diff；schema freshness；新枚举/字段的旧 JSON 反序列化测试；75 变体 parity |
| Store/SQL/迁移 | MySQL 8 带库测试（`BERRY_TEST_REQUIRED_DB=1` / `BERRY_TEST_MYSQL_URL`）；迁移编号/只增不改检查；pre-0033/rollback fixture；EXPLAIN（涉及查询性能）；真实 MySQL 语义测试 |
| Runner/适配器 | 各 adapter 单测 + 真实夹具（Claude 2.1.358 / Codex 0.180 / DSH 0.3.0-rc.5）；控制通道/取消/超时/权限/多 result/resume/两线程/warm 配置/字段路径；弹窗与后台生命周期 fake CLI |
| Hub/通道 | 队列/投递/重连/spool-drained/hello/ack/取消/告警/通知/混合版本测试；graceful shutdown/canary/upgrade 测试 |
| client-core/wasm/Web | `cargo test -p berry-client-core`；wasm32 `cargo check/clippy` + 固定 wasm-bindgen pkg 重建 diff；browser/node smoke（真实 BerryClientWasm 对假 hub）；Web `bun run --cwd web typecheck` + `vitest run`；`?core=old` 测试 |
| 部署/脚本 | `c7c57781` 式沙箱自测；模拟时钟/窗口 guard；`prod-smoke` dry-run/409/退出码；`check-env-docs` |
| 全量门禁 | `bash rust/scripts/check.sh`（无 skip；独立工作树、私有 `CARGO_TARGET_DIR`）；CI `rust-check` 绿；日志/结果写收据 |

---

## 7. 架构与运维决策定案（D1–D13，2026-12-29 全部拍板）

| # | 决策 | 关联 | **最终定案（不再挂空挡）** |
|---|---|---|---|
| D1 | 告警通道 & ServerChan 策略 | owner-4/5/15、W0-ops | **Telegram Bot（复用主机/机器中继能力，不限 5 条/日）为主告警与完成通知通道 + Web Push**；ServerChan 退为紧急兜底（`BERRY_SERVERCHAN_DAILY_CAP=2`，agent `notify` 默认 `NoServerChan`）；0 订阅/发送失败必打 WARN 并上报 `/api/v1/notify/status` |
| D2 | Runner 停机告警演练 | owner-9 | **用隔离测试 Runner + CI 短阈值注入演练**，不人为停生产活跃机器 |
| D3 | S-11 部署窗口 & Runner 升级策略 | owner-3、742557c8 | **`hub-swap.sh` 强制校验 10:00–12:00 / 15:00–18:00 北京窗口**，紧急用 `--window-override "<reason>"` 并落 `deploys.log` 台账（rollback 永远豁免）；Runner 升级落地 **`drain-then-upgrade`** 为默认模式（停派新 turn、等在途 turn 结束即换盘） |
| D4 | `prod-smoke.py` 接入方式 | owner-8 | **`deploy-hub.sh --prod-smoke` 显式 opt-in**（常规/canary 跑，不因上游模型慢误触发紧急热修回滚；离线/409 exit 2 skip） |
| D5 | 输入翻译模型 | owner-12 | **Hub 显式可配（默认 `off`）**，开启时选用 model catalog 低延迟 flash 模型 |
| D6 | `gpt-5.5` 污染渠道 | owner-14 | **直接从默认 Codex 模型/上游目录禁用或摘除该异常渠道**，不写内容过滤补丁 |
| D7 | stuck-turn 告警 + stall-watch 权威 | owner-6 + R-22 | **Hub 单一权威**（按每 turn `last_visible_progress_at` 计算，等待权限/提问时暂停，默认 6min / 重复 5min × 6）；**取消 Runner 侧平行 stall 计时器**，Runner 只上报显式 `phase`，根除双发。**2026-12-30 修订（W5-6）**：phase/可见进展统一接 `berry-domain::TurnLifecycle`/`SessionStatus`；`awaiting_human`/`retrying`/`compacting`/`background_working` 不算沉默；可见进展=message/tool/permission/question/plan/goal/compaction completed/error terminal（不含 thinking delta、usage tick、background churn）；stall 告警走 planner（push+NoServerChan）；与对话不稳 §9.1「idle-only 升级」是不同维度，不冲突 |
| D8 | unread 粒度 | tools_timeline-10、owner-15 | **唯一口径改为 payload-aware：`NoticeRecord.in_transcript && lifecycle terminal/instant` 才计内容/未读**（`CONTENT_EVENT_TYPES` 仅保留一版给旧客户端/SQL 派生）；旧规则「notice 一律、compaction 全部、permission/question resolved/cancelled」废止；DB 异常时保持上次值/0，绝不退回 `seq` 差值；不变量测试：content 计数 == timeline 行数 |
| D9 | K2-3 Wasm 持久化 | k2k3-3 | **立即停写无读路径的 `localStorage` session/outbox 影子副本并清旧前缀**；在 Wave 5 由 `BerryClient` 完整接管 IndexedDB 游标缓存后统一读写 |
| D10 | Wasm 体积预算 | k2k3-10 | **删除无消费者死导出（`BerryCoreWasm` 等）后以实测值定新基线**（目标 ≤ 3.5 MB raw / ≤ 600 KB gzip），纳入 CI 监控 |
| D11 | Migration 0033 回滚策略 | tools_timeline-9 | **保留启动/迁移无损回填对账**；待 Wave 6 全面稳定后发 Contract 迁移回收旧 `session_state.tools` 列 |
| D12 | Hub 启动机器在线态对账 | owner-2 | **Hub 启动时统一置所有机器为 `offline`**（配 60s hello grace 抑制重启期误告警），Runner 重连 hello 立即翻 `online` |
| D13 | DSH 原生 fork/rewind | dsh-1、owner-11 | **定案采用 `seedHistory`**（已关闭原生 fork/rewind 追踪，只收尾生命周期与转义测试） |
| **D14** | **统一事件/通知架构（W5-6，2026-12-30 已拍板）** | 统一事件计划 §4/§8 | **类型化 BerryEvent 唯一事实；`berry-domain` 派生 `NoticeRecord` + `SessionStatus`；`notice_codes` 注册表唯一元数据源；单一 `NotificationPlanner` + 事务性 outbox/delivery/ack（0038+）；不用单一 notice 事件替代 typed 事件；replay 按显式标记/水位抑制，不按 `Origin::Replay` 一刀切** |
| **D15** | **模型切换事件与错误联动** | UE-01/02/03/04 | 新增 `session.model.changed{ModelTransitionRecord}`（from/to ModelRef、switchId、phase、cause、reason、triggerErrorId）；手动/PATCH/spawn fallback/Codex reroute/Claude fallback/DSH selection/拒绝全发射；`ErrorRecord` 增 model/provider/chain/status 分类；**错误驱动切换合并一条终态行 `Model {from} failed: {kind} (HTTP {status}) — switched from {from} to {to}`** |
| **D16** | **运行时自动回退范围（已拍板）** | U-D5 | **暂不做 Berry 自控运行时自动回退**（504/429/context 自动切模型不在此期）；只记录手动/Provider 原生 reroute/计划期 fallback；预留 `error_fallback` cause 与 `triggerErrorId`，未来启用单独立项（上限/恢复/成本护栏/不静默） |
| **D17** | **错误分类与 504/限流（已拍板）** | UE-04/07 | 结构化优先 `classify_error_kind_v2`：504/relay timeout→`gateway_timeout`；429→`rate_limit`；402/spend→`usage_limit`；503/529→`overloaded`；500/502→`provider_unavailable`；404/UNKNOWN_MODEL→`model_unavailable`；context 全文案→`context_length`；各 adapter 喂 status/code；relay reasonCode 透传；**限流 warning 仅 inline，exhausted 每窗口推送一次** |
| **D18** | **上下文阈值与动作（已拍板）** | U-D7 | **80% info / 95% warning / 100% critical + 爆炸跳变（单次 >40pp 或 token 增量 >50%）**，由 `usage.updated` 派生 `context.overflow`（阈值 env 可配并登记文档）；**100% 不自动压缩只提示**；实际 `context_length` 报错出 `context.too_long` 终态行；`CompactionTrigger` 归一（manual/auto_pressure/auto_overflow/model_switch/micro/unknown） |
| **D19** | **后台任务/会话状态统一（已拍板规格）** | SS-01..SS-12 | 聚合不是事件：`SessionStatus` 纯派生（turn phase/活动/goal 进度/任务 x-y/后台运行+等待/子代理/工作流/等待/活跃通知/摘要行）；**顶部摘要条必须信息丰富（如 `运行中 · 工具执行 · 目标 3/5 · 任务 2/7 · 后台任务 1 · 等待处理 1`）+ 弹出 Popover/Sheet，底部 StatusBar 去掉后台任务文案**；计数只数通用后台且 active，waiting/blocked 单列；subagent/workflow 镜像去重；`promoted` lost 静默；`needs_user_action` 终态清；goal/tasks/subagents/workflows/waiting 只来自事件记录；`SessionView.status`+`SessionDto.statusSummary` 四端 golden |
| **D20** | **手动切换/标题展示与默认通知（已拍板）** | U-D6/U-D20 | **手动切模型/标题：toast/状态更新，不进转录**；标题变化只更新侧栏/状态（agent/auto 不转录）；**后台/子代理/工作流：失败/等待推送（toast+push/webhook/TG），成功完成静默只更新状态；进度事件永不 toast/push/转录**；手动切模型在会话不可见时可按策略推送 |
| **D21** | **对外文案与公开投影（铁律）** | P6 / U-D15/U-D22 | NoticeRecord/外发只带模型显示名/错误类/HTTP 状态/attempt/from→to 等公开字段；**绝不暴露 source_id/gateway/provider 内部源、号池/渠道信息或原始 provider body**；敏感字段仅审计；脱敏在构建与 planner 双点 |

---

## 8. ID 总映射（便于追踪）

| 来源 | 覆盖工作包 |
|---|---|
| `REANALYSIS` MF-01..MF-30 | 已修：01/02/04/05/06/07/08(部分)/03(部分)；W2 收尾 03/08/09/10；W3 12..15；W4 16..19；W5 04/05/22；W6 20/21/23..27；W7 29/30 |
| `REANALYSIS` R-01..R-27 | W1 R-01；W2 R-02/03/13/14/24/26；W3 R-06..09；W4 R-10..12/15；W5 R-04/05/22/23；W6 R-16..21/25/27 |
| 第二轮 `k2k3-1..15` | W5-5（1..15）+ W6-10（9 门禁）+ D9/D10（3/10）+ R-21 联动（14） |
| 第二轮 `tools_timeline-1..19` | 1 已交 08f19d76（W0-web 关闭）；2..19 → W5-4，其中 6/7/8/17 与 W5-1 合并 |
| 第二轮 `owner-1..15` | owner-1/2/6/7/13/4/5 → W0-ops；owner-3/8/9 → W7-4；owner-10/14/15、dsh-15 → W6/W7-5；owner-11/12 → D13/D5 |
| 第二轮 `dsh-1..15` | dsh-1 settled；dsh-2..6 → W4-5；dsh-7..10 → W4-1..4；dsh-11/13/14 → W4-6；dsh-12 → W6-9；dsh-15 → W7-5 |
| Critic C-01..C-10 | C-01 已由 `e6bc6839` 复核；C-02/03/08/09 → W5-1；C-04 → W0-1/W7-1；C-05 → W2-2；C-06 → W6-6；C-07 → W6-4；C-10 → 信息/回归测试 |
| Critic missed-1..8 | missed-1/2 → W5-5；missed-3 → W5-5 验收记录；missed-4 → W1/tracker 警告；missed-5 → W7-4（升级默认 resume 窗口范围）；missed-6 → W6/W7（K3-2 残留核对）；missed-7 → W6-8 uniffi 通知测试；missed-8 → W7-5 tracker 清理 |
| 统一事件/状态（2026-12-30） | UE-01..UE-20 → W5-6B/C/D/E；SS-01..SS-12 → W5-6C/E；U-D1..U-D25 → D14–D21 + 统一事件计划 §8；E0–E5 → W5-6A–F |

---

## 9. 每包 DoD（完成定义）

- 改动只含本包文件；提交带任务 ID/清晰说明；不把并行线脏文件带进提交。
- 新增/更新测试：单元 + 集成/真实夹具；攻击/边界/取消/重复/混合版本至少各一条；原先“没有测试的修复”（MF-02/04/05/06/07/08、merge、usage）全部补测。
- 本包相关测试 + `cargo check`/fmt/schema freshness 绿；不引入新 clippy 回归；wasm 改动重建 pkg 且 diff 有据。
- 兼容性：旧事件/旧客户端 decode 测试仍绿；如影响 old-web/旧移动端，附测试或明确降级说明；发布顺序与回滚命令写清。
- 文档同步：`rust/docs/architecture.md`/`protocol-v1.md`/`rust/docs/README.md`/`AGENTS.md`/部署 README 按影响更新；dated 报告写冻结 SHA。
- 验收证据：测试输出、关键 fixture/EXPLAIN/测量数据、残余风险与未验证项写入收据；未验证不得标“完成”。

---

## 10. 结果来源与阅读顺序

1. 先看 `Berry-近两日提交复盘与避坑-2026-12-29.md`（两天改了什么/坑）
2. 本计划（Berry 2.0 架构计划）
3. **统一事件/通知/会话状态（W5-6）**：[`berry-2.0-unified-events-and-status.md`](berry-2.0-unified-events-and-status.md)（研究结论、缺口 UE/SS、schema/注册表/planner/outbox/SessionStatus、场景验收、决策台账）
4. `Berry-对话不稳全面复盘-2026-12-29.md`（线上症状/根因）
5. 研究细节：
   - BerryEvent 深挖复盘（REANALYSIS / completeness-critique / claude / codex_dsh / model_pipeline / new_commits）
   - 第二轮四域研究（SYNTHESIS / completeness-critique / k2k3 / tools_timeline / owner_items / dsh_fork）
   - 原研究 SYNTHESIS
   - 以上均为本地研究笔记，未入库；仓库正文见本文件与 `berry-2.0-rust-redesign.md`。
5. 规范/运维：`AGENTS.md`、`rust/docs/README.md`、`rust/docs/architecture.md`、`rust/docs/protocol-v1.md`、`rust/deploy/README.md`、`文档/运维状态/Berry-Rust切流记录-2026-12-27.md`、`文档/运维状态/未完成事项聚合输入-2026-12-28.md`。
