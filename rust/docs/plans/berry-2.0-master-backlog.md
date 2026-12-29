# Berry 2.0 统一总账（Master Backlog · 5 条战线）

> **定位：全仓库唯一的未完成事项总控真相源（Single Master Backlog）。**
> 最后核对：2026-12-30 · 基线 `rust-rewrite` / `main` `2da70774`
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
| **T0-5** | W0-ops 告警与通知闭环（D1/D12 定案） | **代码已落地** (`39e5650d`，待配生产 Telegram 凭据) | ① `ws_runner` 标 `Origin::Replay` + `alerts` 只测 `origin='live'` 拆分 `live_ingest_lag` vs `replay_lag`；② `prompts_never_taken` 覆盖 accepted 无 `turn.started`；③ `mark_all_machines_offline` 启动对账；④ `model_catalog_http` 5s 短超时降级；⑤ `ServerChan` 默认 cap=2；⑥ `hub-alert.sh` `curl -f` + 仅 `SENT=1` 后置位与冷却 + 26h 备份线 | `alerts` + `prompt_taken` 20/20 MySQL 集成测试绿 |
| **T0-6** | W2 / W4 现役适配收尾 | 待做 | W2：ExitPlanMode、subagent `task_id` 单一镜像、auto-compact 窗口推导、多 result；W4：DSH warm `config_options` 保留、Cordis `subagent/end`、idle 顺序与 0.3.0-rc.5 字段路径 | 真实夹具单测绿 |
| **T0-7** | 宿主与资产卫生 | 待做 | ① 清理本机已合入的孤儿 `/tmp/berry-wt-*`；② 处理 Narwhal `$0.11` 余额与 SG 2027-01-08 自动续费；③ 确认两台生产 Mac 完成切换 `20261230-w1-w4`（含 W1 权限安全） | `git worktree list` ≤ 4；两台机器均为最新 sha |

---

## Track 1 · 安全与加固债清零

| ID | 任务 | 状态 | 来源 | 验收门 |
|---|---|---|---|---|
| **T1-1** | 12-26 安全审计剩余 P1（M-05/08/09/10/11/13） | 待做 | 《Rust 安全审计与压测报告》§5/§7：① **M-05** Hub 终端数量上限/idle timeout/`terminal.input` 限速；② **M-08** 全站限流中间件 + 每 token 配额；③ **M-09** `usage` SQL 聚合索引 + 强制/默认时间窗；④ **M-10** 每会话队列上限 + fork 限流/大小上限；⑤ **M-11** `runner.event` 批量事务 + 按 machine 限速；⑥ **M-13** `notifier` 有界队列/信号量先去重后 spawn | 对应安全/负载集成测试全绿 |
| **T1-2** | 12-26 安全审计剩余 P2（L-01/03/07/09/11/12/14） | 待做 | token revoke-all 与过期清理、SSE/WS 减少 query token（短期 ticket/header）、devices 归属校验、search 索引与限流、回答 payload 大小限制、精简 `/health`、CI 接 `cargo-audit` | 安全回归测试 + CI `cargo-audit` 绿 |
| **T1-3** | **12-27 模型目录与中继独立安全复审与前置修补**（阻塞 Track 3） | **核心已落地** (`89c273c1`) | `relay.rs` `validate_relay_tail` 白名单归一化（拒 `../admin`/`%2e`）、剥离全部 `x-berry-*` 头、改源 URL 自动清 `sealed_key`、Codex OpenAI 错误信封 | `relay::tests` 10/10 + `model_relay` 8/8 绿 |
| **T1-4** | **MCP 权限闭环（封 4 个特权洞）** | **核心已落地** (`89c273c1`, `a29d6c27`) | `PATCH /sessions/{id}` 补 `BOT_AGENT_FLAVORS` 守卫；`berry-mcp` 统一策略封死 peer 读审批、自调度受控、`spawn_peer` Hub 强制审批与 worker 最小权限 | `berry-mcp` 策略完备性测试绿 |

---

## Track 2 · Berry 2.0 内核重做主线（Wave 1 → Wave 6）

> 详细设计规格见 [`berry-2.0-rust-redesign.md`](berry-2.0-rust-redesign.md)，并吸收原 `berry-2.0-architecture-plan.md` 中 W5-1/4/5 与 W6-1..9（不在旧结构上返工两遍）。

| 波次 | 归并后的完整内容 | 核心退出门 |
|---|---|---|
| **Wave 0** | 架构宪法（G1–G12）+ `check-architecture.sh` L1 机械门禁 + CI `wasm32` + `web-check` | **已完成**（`5aea96e7`、`2da70774`） |
| **Wave 1** | 新建零 I/O **`berry-domain`**：代数类型 `TurnLifecycle` / `HandshakeState`、增量 `fold_delta -> DomainEffects / StatePatch`、`SessionCheckpoint`、顺序无关 `CommutativeTurnEndReading`；`berry-protocol` `ToolKind::Other` `#[serde(other)]`、`ToolStatus::is_terminal()` 单真源、`AwaitingApproval` 合并保护；`berry-runner` `TurnEndReading` 保序修补 | **已落地** (`d9853410`，wasm32 + strict clippy 绿；待继续扩充真实夹具库与全量接线) |
| **Wave 2** | 轻 **`/snapshot?light=1`（< 50 KB）** + **`rust/deploy/DR-RUNBOOK.md`**（RPO≤24h/RTO≤30m）已落地（`e0978a24`）；待续：MySQL Checkpoint 周期落盘表、Bot/Task/Workflow 统一 Prompt 账本、全表容量自动裁剪 | **核心已落地** (`e0978a24`，其余增量演进) |
| **Wave 3** | **`drain-then-upgrade`** 全链（Hub + `deploy-runner.sh` + `publish-runner-build.sh`）与零 C 依赖 **`PromptDedup`**（`berry-runner/src/prompt_dedup.rs`）已落地（`e0978a24`）；待续：拆 `berry-runner` 巨石文件进 `src/{kit,adapters}/` 并收紧棘轮、`berry-importer` 共享帧解码、下线 Runner 平行 stall 计时器 | **核心已落地** (`e0978a24`，拆巨石分批推进) |
| **Wave 4** | 新建零 SQL **`berry-mcp`** crate（单一 `ToolSpec` 目录 + `tool → route → capability` 矩阵 + `INTENTIONALLY_UNEXPOSED_ROUTES` 守卫）已落地（`a29d6c27`）；待续：Hub `/api/v1/mcp` 网关接线、Pi `PiExtensionUiHandler` 对话框桥、异步审批防 CLI 超时 | **地基已落地** (`a29d6c27`，待接 Hub/Runner 运行时) |
| **Wave 5** | 消除 **`berry-client-core`** 在无存储或流式 delta（`MessageDelta`/`ThinkingDelta`/`UsageThinking`）热路径上的整会话深克隆（`k2k3-1`）；待续：删死导出重建 wasm pkg、下沉 K1-2 列表排序搜索、下线 `message-window-store` & `reducerTimeline` 影子归约、上翻 fling 测试 | **热路径止血已落地**，影子退场分批推进 |
| **Wave 6** | 新增 **`rust/deploy/scripts/hub-sla.py`** 一键 SLA 巡检脚本（含 `/snapshot?light=1` 体积门禁与按 `origin` 拆分的 lag 报表）；待续：EXPLAIN/负载基准、旧栈 5 步 Phase-Out 清退、`architecture-limits.json` 全面收紧 | **SLA 巡检已落地**，旧栈待观察窗口后清退 |

---

## Track 3 · 共享模型网关与 Codex 中继（独立业务线）

> 详细研究见本地知识库 `~/code/test/文档/技术调研/Berry-共享模型网关与Codex中继设计研究-2026-12-28.md`。**必须等 Track 1 `T1-3` 中继安全前置完成后再动工。**

| 阶段 | 内容 | 验收门 |
|---|---|---|
| **T3-A · Codex 模型接入 Hub 中继** | `RELAY_AGENTS += codex`、`CodexLaunch`、`codex_plan`、`codex_picker_rows`；`codex.rs` 优先通过 `thread/start\|resume` `modelProvider/config` + per-turn env key 注入（不动用户 `~/.codex/config.toml` 与 `auth.json`）；Web 选择器同步 | 真实 Codex 0.180 经 Hub 走公司 Responses 网关多轮+工具+resume 成功；`~/.codex` 哈希不变；审计落 `agent=codex` |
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
