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
| **T0-3** | 排队中尚未开始的 prompt 支持 API `cancel` 取消队列行 | 待做 | 切流记录 23:23；当前 cancel 只发 runner，不撤排队行 | 新增 hub 集成测试：queued 状态 cancel → 队列行移除、不执行 |
| **T0-4** | `usage.thinking` 节流合并（不再与 `thinking.delta` 1:1 落库） | 待做 | 切流记录 23:23；可立减 ~1/3 事件写入量 | 单元+基准验证事件数下降且最终用量准确 |
| **T0-5** | W0-ops 告警与通知闭环（D1/D12 定案） | 待做 | ① 接入 Telegram Bot 主告警通道（复用机器中继），ServerChan 退紧急兜底 `dailyCap=2`；② 拆分 **`live_ingest_lag` vs `replay_lag`**（消灭 spool 重放 188s 假滞后告警）；③ `model_catalog_http` 机器探测加 ≤5s 超时与缓存降级；④ Hub 启动机器置 `offline`（60s hello grace）；⑤ `prompts_never_taken` 覆盖 accepted 无 `turn.started`；⑥ `hub-alert.sh` 仅 `SENT=1` 后置 `alerted=1` 与冷却、`curl --fail` | 带库告警集成测试绿 + `/api/v1/notify/status` 真实可达 |
| **T0-6** | W2 / W4 现役适配收尾 | 待做 | W2：ExitPlanMode、subagent `task_id` 单一镜像、auto-compact 窗口推导、多 result；W4：DSH warm `config_options` 保留、Cordis `subagent/end`、idle 顺序与 0.3.0-rc.5 字段路径 | 真实夹具单测绿 |
| **T0-7** | 宿主与资产卫生 | 待做 | ① 清理本机已合入的孤儿 `/tmp/berry-wt-*`；② 处理 Narwhal `$0.11` 余额与 SG 2027-01-08 自动续费；③ 确认两台生产 Mac 完成切换 `20261230-w1-w4`（含 W1 权限安全） | `git worktree list` ≤ 4；两台机器均为最新 sha |

---

## Track 1 · 安全与加固债清零

| ID | 任务 | 状态 | 来源 | 验收门 |
|---|---|---|---|---|
| **T1-1** | 12-26 安全审计剩余 P1（M-05/08/09/10/11/13） | 待做 | 《Rust 安全审计与压测报告》§5/§7：① **M-05** Hub 终端数量上限/idle timeout/`terminal.input` 限速；② **M-08** 全站限流中间件 + 每 token 配额；③ **M-09** `usage` SQL 聚合索引 + 强制/默认时间窗；④ **M-10** 每会话队列上限 + fork 限流/大小上限；⑤ **M-11** `runner.event` 批量事务 + 按 machine 限速；⑥ **M-13** `notifier` 有界队列/信号量先去重后 spawn | 对应安全/负载集成测试全绿 |
| **T1-2** | 12-26 安全审计剩余 P2（L-01/03/07/09/11/12/14） | 待做 | token revoke-all 与过期清理、SSE/WS 减少 query token（短期 ticket/header）、devices 归属校验、search 索引与限流、回答 payload 大小限制、精简 `/health`、CI 接 `cargo-audit` | 安全回归测试 + CI `cargo-audit` 绿 |
| **T1-3** | **12-27 模型目录与中继独立安全复审与前置修补**（阻塞 Track 3） | 待做 | 《共享模型网关与 Codex 中继设计研究》§7/§8：`relay.rs` `tail` 路径白名单 + 归一化（拒 `../admin`）、剥离内部 `x-berry-*` 头、改源 URL 自动清 key、单源 disable/delete 流程、上游错误原文脱敏（不泄露 GCP 项目号/内网 URL）、按 agent 区分错误信封（OpenAI vs Anthropic） | `tests/model_relay.rs` 负向攻击矩阵全绿 |
| **T1-4** | **MCP 权限闭环（封 4 个特权洞）** | 待做 | 《MCP 统一强工具面设计》§七：① `inspect_peer`/`read_session`/`session_search` 跨会话读不再无脑 `readOnly→auto`；② 普通会话 `session_task` 自调度必须 owner 授权或审批；③ `set_mode` 自我改模式仅允许收紧、禁止自我提权；④ `PATCH /sessions/{id}` 改 `agent` 补 bot-home flavor 守卫；⑤ Pi loopback bearer 改 `0600` 临时文件传递 | 越权与提权攻击矩阵全 fail-closed |

---

## Track 2 · Berry 2.0 内核重做主线（Wave 1 → Wave 6）

> 详细设计规格见 [`berry-2.0-rust-redesign.md`](berry-2.0-rust-redesign.md)，并吸收原 `berry-2.0-architecture-plan.md` 中 W5-1/4/5 与 W6-1..9（不在旧结构上返工两遍）。

| 波次 | 归并后的完整内容 | 核心退出门 |
|---|---|---|
| **Wave 0** | 架构宪法（G1–G12）+ `check-architecture.sh` L1 机械门禁 + CI `wasm32` + `web-check` | **已完成**（`5aea96e7`、`2da70774`） |
| **Wave 1** | 新建零 I/O **`berry-domain`**：代数类型 `TurnLifecycle` / `HandshakeState`、增量 `fold_delta -> DomainEffects / StatePatch`、全字段 `merge_from`、顺序无关 `TurnEndReading`；`berry-protocol` 全可扩展枚举加 `#[serde(other)]`、唯一 `event_class` 导出、typed usage + 排除历史 `basis:"last_call"` 双计；`berry-testkit` 固化 Claude/Codex/DSH 真实抓包夹具 | 同一真实 trace 在 Hub/Store/Client/Wasm 增量结果一致；非法态无法编译 |
| **Wave 2** | 单事务（事件 + 增量投影 + 热列 + outbox）；`commands` 幂等账本与队列 lease/reconciler；**Connection Handshake 状态机**；**Checkpoint 基线 + 增量 rebuild**（兼容流裁剪与百万 seq 大会话）；**轻 `/snapshot`（< 50 KB）** + 单读事务 `/timeline`（补齐 `tools_timeline-2..19`）；Bot/SessionTask/Workflow 统一走 Prompt 账本；全表容量治理（blobs/telemetry/audit）与 DR 还原 runbook（RPO≤24h/RTO≤30m） | 故障注入与双写回滚窗口全绿；手机 `/snapshot` < 50 KB；百万 seq 增量重建达标 |
| **Wave 3** | `berry-runner` 内模块化拆巨石为 **`src/kit/` + `src/adapters/{claude,codex,acp,pi}/`**（保持零 C 依赖）；出站 `events.jsonl` spool + 本地已执行 `command_id`/`clientMessageId` 去重表；Drop-safe 流合并；与 **`berry-importer` 共享原生帧解码**；落地 **`drain-then-upgrade`** 并发宿主机升级模式；落实 **Hub 单一 Stall 权威**（删除 Runner 平行 stall 计时器） | 四适配器过真实夹具一致性矩阵；6000 行巨石文件拆解收紧棘轮；并发宿主机可优雅 drain 换盘 |
| **Wave 4** | 新建 **`berry-mcp`** 统一注册表与单一 **`tool → route → capability`** 强校验矩阵（消除 B/F 两套矛盾机制）；工具统一区分 `Hub`/`Local` 执行位点，与 Interaction Protocol 分层；移植 **Pi 对话框桥**（`PiExtensionUiHandler`）与 Pi title 锁修复；落地高价值 P1 工具（`skill_list`/`list_machines`/`machine_local` 只读族/`session_search`/`read_session`/`goal`）；解决 Hub 强制审批与 Agent CLI 工具调用硬超时的异步挂起机制 | 全 flavor 同 schema/同鉴权完备性测试绿；session token 打任意 client 路由全拒 |
| **Wave 5** | 完善 Wasm **`BerryClient`** 增量视图（消除整会话深克隆、停写只写不读的 `localStorage` 影子副本、删死导出并定新体积基线 ≤3.5MB raw / 600KB gzip、真实 `BerryClientWasm` CI smoke）；下沉 K1-2 列表分组排序与搜索匹配；**下线 `message-window-store.ts` & `reducerTimeline.ts` 二次归约与 pinned 缓存**；补重会话上翻 fling 自动化测试；UI 状态灯遥测对比权威源 | 前端零影子状态脑裂；Web 全量 vitest + 真机验收绿 |
| **Wave 6** | 新增 **`hub-sla.py`** 一键 SLA 巡检（与 `web-ux.py` 配套）；EXPLAIN/负载基准与混合版本矩阵；执行 `berry-2.0-rust-redesign.md` §12.5 **旧栈 5 步 Phase-Out 清退**（旧 TS 目录、旧 nginx 路由、`?core=old`、0033 旧 `tools` 列）；`architecture-limits.json` 棘轮全面收紧 | 6 项 SLA 全达标；双写回滚与 DR 还原演练通过；旧栈清零 |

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
