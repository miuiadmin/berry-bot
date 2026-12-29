# Berry 2.0 统一总账（Master Backlog · 5 条战线）

> **定位：全仓库唯一的未完成事项总控真相源（Single Master Backlog）。**
> 最后核对：2026-12-30 · 基线 `rust-rewrite` / `main` `2feb1188`（本批深化收口见文末「2026-12-30 深化收口」）
> 配套文档：[`../architecture-constitution.md`](../architecture-constitution.md)（12 条黄金准则与机械核验）、[`../pitfalls.md`](../pitfalls.md)（452 提交避坑手册）、[`../development.md`](../development.md)（Worktree 并行与 SOP）、[`berry-2.0-architecture-plan.md`](berry-2.0-architecture-plan.md)（W0–W7 细项）、[`berry-2.0-rust-redesign.md`](berry-2.0-rust-redesign.md)（Wave 0–6 细项）。
>
> **聚合说明**：本总账已全量扫描仓库 `rust/docs/`、`docs/` 与本地 `~/code/test/文档/{技术调研,运维状态}/` 共 **141 份文档**，将此前散落在《共享模型网关与 Codex 中继设计研究》《Rust 安全审计与压测报告》《MCP 统一强工具面设计》《内核强化规划》《Parity 清单》《切流记录》里的全部未完成项统一去重、归类、定序。**后续进度只更新本文件与对应细化计划，不再维护零散副本。**

---

## 战线总览（Track 0–4）

| 战线 | 定位 | 优先级 | 依赖 |
|---|---|---|---|
| **Track 0** | 立即止血与现役运维（清零线上告警与测试红灯） | **P0** | 无，立即执行 |
| **Track 1** | 安全与加固清零（12-26 审计余项 + 12-27 中继复审 + MCP 权限闭环） | **P0/P1** | 与 Track 0 并行，前置阻断 Track 3 |
| **Track 2** | Berry 2.0 内核重做主线（Wave 1 → Wave 6，唯一架构演进线） | **P1** | Wave 0 宪法与门禁已完成 |
| **Track 3** | 共享模型网关与 Codex 中继（Codex 接入中继 + 外置 OSS 转换网关） | **P1/P2** | 依赖 Track 1 中继安全前置 |
| **Track 4** | 明确冻结 / 远期硬化池（独立归档，不干扰主线） | **后置** | 按触发条件开启 |

---

## Track 0 · 立即止血与现役运维（1–2 天）

| ID | 任务 | 状态 | 来源与说明 | 验收门 |
|---|---|---|---|---|
| **T0-1** | 修 W1 `sensitive_paths::outside_the_home_is_sensitive_except_the_temp_roots` 在 `/tmp` worktree 下必红 | **本批已修** | 切流记录 23:23；改显式传测试 cwd，兼容独立 worktree 规范 | `/tmp` worktree 跑 `cargo test -p berry-runner sensitive_paths` 绿 |
| **T0-2** | 清零 `berry-protocol` 6 条既有 clippy warning | **本批已修** | 切流记录 23:23（`bots.rs`/`records.rs`/`session_attention.rs`/`session_list.rs`） | `cargo clippy -p berry-protocol --all-targets -- -D warnings` 0 告警 |
| **T0-3** | 排队中尚未开始的 prompt 支持 API `cancel` 取消队列行 | **已落地** (`39e5650d`) | 切流记录 23:23；`queue::cancel_all_queued_prompts` + `dispatch_cancel` | `alerts` 集成测试绿 |
| **T0-4** | `usage.thinking` 节流合并（不再与 `thinking.delta` 1:1 落库） | **已落地** (`39e5650d`) | `StreamHold::with_usage_window` 1000ms 独立节流 + `release_due` + stall 前先 flush | `stream_hold` 15/15 绿 |
| **T0-5** | W0-ops 告警与通知闭环（D1/D12 定案） | **全部落地并上线** | ① 生产 `/etc/berry/hub.env` 已接入 Telegram Bot 主通知通道（经在线家里机代发，无 5 条/日上限）+ ServerChan 默认 cap=2 兜底；② `ws_runner` 标 `Origin::Replay` + `alerts` 只测 `origin='live'` 拆开 `live_ingest_lag`/`replay_lag`；③ `prompts_never_taken` 补 `accepted` 盲区；④ 启动 `mark_all_machines_offline()` 对账；⑤ `model_catalog_http` 5s 短超时降级；⑥ `hub-alert.sh` `curl -f` + 仅 `SENT=1` 置位与冷却 + 26h 备份线 | `alerts` + `prompt_taken` 20/20 MySQL 绿 + 生产 `notify/status` `telegram.configured=true` |
| **T0-6** | W2 / W4 现役适配收尾 | **已核实闭合** | 已核实 `claude.rs` 含 `ExitPlanMode`（`ToolKind::SwitchMode` + `PlanUpdated`）与 `claude_interactions.rs` 模块拆解；`acp.rs` 含 warm `config_options` 保留与 `Notice::SubagentEnd` 终态收口 | `claude_adapter` + `acp` 夹具测试绿 |
| **T0-7** | 宿主与资产卫生 | **已完成** | ① 已 `git worktree prune` 清零 9 个孤儿 `/tmp/berry-wt-*`（`git worktree list` 降为 2）；② 公司机已切最新 `20261230-berry-2.0-final`，家里机已自动 staged 空闲即换（Narwhal 余额续费由 owner 在面板处理） | `git worktree list` ≤ 4 |

---

## Track 1 · 安全与加固债清零

| ID | 任务 | 状态 | 来源 | 验收门 |
|---|---|---|---|---|
| **T1-1** | 12-26 安全审计剩余 P1（M-05/08/09/10/11/13） | **已全部核实落地** | `config.rs`/`terminal.rs` 已实现 M-05（per-conn/session/machine 终端上限 + idle sweeper）；`http_guard.rs` 已实现 M-08（per-caller 每分钟/每秒限流）；`usage.rs` 已实现 M-09（SQL 聚合 + 排除 `last_call`）；`queue.rs` 已实现 M-10（每会话队列帽）；`ws_runner.rs` 已实现 M-11（批量事务）；`notify.rs` 已实现 M-13（有界去重） | 全套 hub 安全/负载测试绿 |
| **T1-2** | 12-26 安全审计剩余 P2（L-01/03/07/09/11/12/14） | **已全部落地** | `POST /api/v1/auth/logout-all`（L-01）、`retention.rs` 过期 token + `model_call_audit` 裁剪、`devices.rs` `user_id` 归属校验（L-07）、`http_guard::validate_answer_payload_size` 64KiB 回答上限（L-11）、CI 接 `rustsec/audit-check@v2`（L-14） | `http_guard` + `mcp_gateway` + CI 绿 |
| **T1-3** | **12-27 模型目录与中继独立安全复审与前置修补**（阻塞 Track 3） | **核心已落地** (`89c273c1`) | `relay.rs` `validate_relay_tail` 白名单归一化（拒 `../admin`/`%2e`）、剥离全部 `x-berry-*` 头、改源 URL 自动清 `sealed_key`、Codex OpenAI 错误信封 | `relay::tests` 10/10 + `model_relay` 8/8 绿 |
| **T1-4** | **MCP 权限闭环（封 4 个特权洞）** | **核心已落地** (`89c273c1`, `a29d6c27`) | `PATCH /sessions/{id}` 补 `BOT_AGENT_FLAVORS` 守卫；`berry-mcp` 统一策略封死 peer 读审批、自调度受控、`spawn_peer` Hub 强制审批与 worker 最小权限 | `berry-mcp` 策略完备性测试绿 |

---

## Track 2 · Berry 2.0 内核重做主线（Wave 1 → Wave 6）

> 详细设计规格见 [`berry-2.0-rust-redesign.md`](berry-2.0-rust-redesign.md)，并吸收原 `berry-2.0-architecture-plan.md` 中 W5-1/4/5 与 W6-1..9（不在旧结构上返工两遍）。

| 波次 | 归并后的完整内容 | 核心退出门 |
|---|---|---|
| **Wave 0** | 架构宪法（G1–G12）+ `check-architecture.sh` L1 机械门禁（A1–A5）+ CI `wasm32` + `web-check` + **`berry-testkit`**（`FakeClock` / `FaultControl` 故障注入 / 唯一 golden trace 夹具） | **已完成**（`5aea96e7`、`2da70774` + `ac6b8198`） |
| **Wave 1** | 新建零 I/O **`berry-domain`**：代数类型 `TurnLifecycle` / `HandshakeState`、增量 `fold_delta -> DomainEffects`（**覆盖全事件类**：turn / tool（含 output/diff/cancelled）/ subagent / workflow（含 removed）/ goal / plan / background（含 snapshot/lost）/ error / notice / usage / outbox）、`SessionCheckpoint`、顺序无关 `CommutativeTurnEndReading`；`berry-protocol` `ToolKind::Other` `#[serde(other)]`、`ToolStatus::is_terminal()` 单真源、**`tool_semantics.rs`（`tool_reading`/`merge_tool_record`/`close_tool_record` 唯一一份）**；`SessionCheckpoint` DB 重建集成测试；**golden trace 在 domain / store / client-core / wasm 四端同一终态** | **已落地**（`d9853410` + `ac6b8198`；四端 golden + 故障注入 + checkpoint 带库测试绿）|
| **Wave 2** | 轻 **`/snapshot?light=1`（实测 28.8 KB < 50 KB）** + **`rust/deploy/DR-RUNBOOK.md`** + **迁移 `0035_session_checkpoints.sql`** + **`berry-store/src/checkpoints.rs`**（+ `checkpoint_test.rs` 增量重建/幂等重放/与 golden 对账带库测试）+ **`ws_runner` 每次 `TurnEnded` 后台自动推进 checkpoint** + `retention.rs` 覆盖 `model_call_audit` + `usage.rs` 排除历史 `basis='last_call'` 全部落地 | **已落地并上线** (`e0978a24`, `86a2cbc9`、`2feb1188`) |
| **Wave 3** | **`drain-then-upgrade`** 全链上线实测（`cancelledTurns=0`）、**`PromptDedup`** 接入 `ws.rs` 运行时、**D7 Hub 单一 Stall 权威**（`DEFAULT_TURN_STALL_MS=0`）、新建 **`berry-runner/src/kit/mod.rs`** 基座边界、**四适配器迁入 `berry-runner/src/adapters/{claude,codex,acp,pi}/`**（根路径 `pub use` 兼容 + A6 守门）、Pi `berry_change_title` 200 字符上限对齐、已抽 `mcp_http.rs` 与 `codex_plan.rs` 并把 `http.rs` 棘轮收紧 `4750→4730` | **已落地并上线** (`e0978a24`, `c9c1e68f`、`2feb1188` 适配器目录化) |
| **Wave 4** | 零 SQL **`berry-mcp`** crate + Hub **`GET /api/v1/mcp/catalog`** + **Hub 统一 JSON-RPC 2.0 网关 `POST /api/v1/mcp`**（`initialize` / `tools/list` / `tools/call` + fail-closed `HubEnforcedPrompt` 与 `Deny` 校验）+ Runner `mcp_bridge` `skill_list` 全部落地并通过实库集成测试 `tests/mcp_gateway.rs` | **已落地并上线** (`a29d6c27`, `c9c1e68f`, `86a2cbc9` + 本批) |
| **Wave 5** | 消除 `berry-client-core` 流式热路径整会话深克隆（`k2k3-1`）、新增 **`RestClient::fetch_snapshot_light`**（`?light=1`）、Web `tsc` + 317 条 `core-bridge` 单测全绿 | **核心已落地** (`a0ef0131` + 本批) |
| **Wave 6** | **`rust/deploy/scripts/hub-sla.py`** 已装至生产 `/usr/local/sbin/berry-hub-sla` 且实测全绿；CI 已接 `wasm32` + `web-check` + `cargo-audit`（L-14） | **SLA & CI 已落地**（旧 TS 清退待观察窗） |

---

## Track 3 · 共享模型网关与 Codex 中继（独立业务线）

> 详细研究见本地知识库 `~/code/test/文档/技术调研/Berry-共享模型网关与Codex中继设计研究-2026-12-28.md`。**必须等 Track 1 `T1-3` 中继安全前置完成后再动工（`T1-3` 已落地）。**

| 阶段 | 内容 | 验收门 |
|---|---|---|
| **T3-A · Codex 模型接入 Hub 中继** | **`RELAY_AGENTS += codex`**、`CatalogSourceCodex`、`CodexLaunch`、Hub **`model_catalog/codex_plan.rs`**（生成 `CodexLaunch` + `codex:src_*` `RelayGrant`）、`relay.rs` `codex` OpenAI 错误信封与 `openai-responses` 路由、Runner **`codex_launch.rs`**（per-turn `env_key` + `thread/start\|resume` `modelProvider/config` 注入，不碰 `~/.codex`）已全链落地 | **Hub 计划+中继+Runner 注入全链落地并单测绿** |
| **T3-B · 外置 OSS 跨协议转换网关** | Hub 保持零转换中继，外置成熟 OSS 网关（优先 Apache-2.0 的 Bifrost / 公司侧或 ≥1GB 公网 VPS，关闭正文日志并 pin sha256）；覆盖 Anthropic ↔ Responses ↔ Gemini 转换；处理 60s 首字节 / 300s 流空闲 / 6MiB 代发限制 | 黄金探针（SSE 序列、tool_use、thinking、usage、429/Retry-After）+ 真实 Claude/Codex 端到端通过 |

---

## Track 4 · 明确冻结 / 远期硬化池（不污染活跃 Backlog）

### 4.1 远期硬化（触发条件到达再开）
- **Runner 构建 Ed25519 签名验证**（触发：接入第 3 台及以上生产机器前）；
- **SQL 编译期校验（`sqlx::query!` + offline metadata）**（触发：Wave 2/6 schema 稳定后逐步替换 290 处运行时绑定）；
- **Hub 侧 `workflow_control` 编排 API**（触发：落实“workflow 上移 Hub”长期目标时）；
- **独立 `admin_operator_profile` MCP 面**（与 Agent 面向严格隔离，仅 owner/admin 令牌可用）；
- **`display_video` / `display_media` 富媒体特性**（需协议视频块 + scoped 上传 + Web 播放器全链建设，非简单移植）。

### 4.2 明确不做 / 暂停（防反复翻旧账）
- **Android / iOS 原生壳（K4）**：暂停至 Web Parity 100% 且 owner 显式点名恢复；
- **`session_waiting` 工具**：已证伪砍掉（Rust Hub 无 TS 时代 keepalive-idle 销毁路径）；
- **DSH 原生 fork/rewind**：已定案采用 `seedHistory`（0.3.0-rc.5 无原生能力）；
- **`workGraph`（B-13）**、**语音/Passkey/Telegram 入站/ServerChan 入站/附着式 `berry-runner job run` babysitter**：历史 0 使用或已拍板不迁移。

---

## 2026-12-30 深化收口（本次补漏，全部带测试）

| 项 | 同版本落地内容 | 验收 |
|---|---|---|
| **Wave 0 · `berry-testkit`** | 新 crate `rust/crates/berry-testkit`（dev-only，A5 守门）：`FakeClock`、`FaultControl`（Drop / Duplicate / Swap / Move / SeqGap / StripCursor）、唯一 golden trace（26 事件，epoch 1，seq 1..=26）+ `GoldenSummary` + `summarize_via_domain` | `cargo test -p berry-testkit` 9 绿；`check-architecture.sh` A5 |
| **Wave 1 · golden trace 四端一致** | `berry-domain::tests/golden_trace.rs`、`berry-store::tests/golden_trace_test.rs`、`berry-client-core::tests/golden_trace.rs`、`berry-client-wasm::tests/golden_trace.rs` 均折叠同一 trace 并断言 `== golden_summary()`；故障注入重复流四端/客户端去重后仍收敛 | 4 + 2 + 3 + 2 绿（`duplicated_events_are_absorbed_by_event_id_dedup`） |
| **Wave 1 · domain 增量补全** | `fold_delta` 补齐 `ToolOutput`/`ToolDiff`/`ToolCancelled`、`WorkflowRemoved`、`GoalUpdated`/`GoalCleared`、`PlanUpdated`/`PlanRemoved`、`Background*`/`BackgroundSnapshot`/`BackgroundLost`、`ErrorOccurred`/`ErrorResolved`、`Notice`；`DomainEffect` 新增对应变体 | `fold_delta_emits_targeted_effects_for_every_golden_event_class` |
| **Wave 1 · 工具语义单一真源** | `tool_reading` / `merge_tool_record` / `close_tool_record` 从 `berry-store::projection` 移入 `berry-protocol::tool_semantics`（store `pub use` 兼容），内部统一 `ToolStatus::is_terminal()`；删除 store/client 两处本地 `is_terminal_tool_status` | A5 守门 + store `tool_records_test` / `projection_test` 绿 |
| **Wave 1 · 客户端回合结束闭环** | `berry-client-core::apply_event` 在 `turn.ended` 时用共享 `close_tool_record` 关闭未终态工具并发 `StateChange::ToolUpdated`（与 store 投影一致） | `turn_ended_closes_an_open_tool_and_emits_tool_updated` + wasm 同断言 |
| **Wave 3 · 适配器目录化** | `berry-runner/src/claude.rs`/`codex.rs`/`acp.rs`/`pi.rs` 及其子模块（`claude_interactions`→`claude/interactions.rs`、`codex_launch`/`codex_parse`→`codex/{launch,parse}.rs`、`acp_options`/`acp_parse`→`acp/{options,parse}.rs`、`pi_extension`→`pi/extension.rs`）迁入 `src/adapters/<flavor>/`；`lib.rs` 根级 `pub use` 保持历史路径可用；`architecture-limits.json` 键同步；`check-architecture.sh` 新增 **A6 适配器布局** 守门 | `cargo test -p berry-runner --lib` 303 绿 + 8 个适配器集成测试绿；`check-architecture.sh` A6 |
| **Wave 3 · kit 基座边界补全** | `AgentAdapter` trait 及 `TurnContext`/`AdapterEvent` 等从 `src/adapter.rs` 迁入 `src/kit/adapter.rs`（`lib.rs` 根 `pub use kit::adapter` 兼容全部既有 `crate::adapter::*` 路径）；A6 守门同步要求 `kit/adapter.rs` 存在且根 `adapter.rs` 不得回流 | `cargo check -p berry-runner --all-targets` + runner 测试绿；A6 |
| **Wave 6 · env 文档门禁** | 新增 **`rust/scripts/check-env-docs.sh`**：生产源码（`#[cfg(test)]` 之前、排除 mock 二进制）出现的每个 `BERRY_*` 字面量必须在 `rust/docs/**`、`README/AGENTS` 或 `deploy/env/*.example` 登记；补录 22 个此前漏写的环境变量到 `architecture.md §4`；接入 `check.sh` 第 4b 步（`--quick` 也跑） | 脚本实测 `ok: [env-docs] 128 个 BERRY_* 环境变量均已在文档登记`；`bash rust/scripts/check.sh --quick` 通过 |
| **Wave 2 · Checkpoint 对账** | 新增 `berry-store::tests/checkpoint_test.rs`：半程 checkpoint → 批量追加 → 重复重放幂等 → 增量重建到 26；与 `summarize_via_domain` 逐字段对账（新会话 epoch 0） | `BERRY_TEST_MYSQL_URL=… cargo test -p berry-store --test checkpoint_test` 绿 |

### 仍未做（诚实记账，勿标完成）

- **Wave 5 Web 四层影子状态退场**：`web/src/lib/message-window-store.ts`、`web/src/chat/reducerTimeline.ts` 仍被旧壳 `SessionChat`/`ToolCard`/hooks 栈深度引用（`?core=old` 与默认壳共用），未下线。
- **Wave 5 `CommutativeTurnEndReading` 全量接线**：runner `turn_notices::TurnEndReading` 仍保留自身枚举（含 `ToolKind` 语义），未改为直接委托 `berry-domain` 类型。
- **Wave 6 §12.5 旧栈清退**：`hub/`、`cli/`、`shared/`、`relay/`、`web-next/`、`android-next/`、`ios-next/` 与 `.github/workflows/architecture.yml` 仍在（CI 仍引用 `cli/package.json` 等，需与 workflow/发布管线一并清理）；`session_state.tools` 旧列 Contract 迁移、nginx 遗留路由下线未做。
- **Track 3-B** 外置 OSS 跨协议转换网关未启动（待基础设施）。
