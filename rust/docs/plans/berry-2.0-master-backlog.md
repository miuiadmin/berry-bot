# Berry 2.0 统一总账（Master Backlog · 5 条战线）

> **定位：全仓库唯一的未完成事项总控真相源（Single Master Backlog）。**
> 最后核对：2027-01-01（2.1/2.2 并轨订正，见下）· 历史基线 2026-12-30 `563cf7c1`（含当时 P0/P1/P2 审计整改收据，见文末）；当前基线/任务以 [`berry-2.2-architecture.md`](berry-2.2-architecture.md) 为准
> 配套文档：[`../architecture-constitution.md`](../architecture-constitution.md)（12 条黄金准则与机械核验）、[`../pitfalls.md`](../pitfalls.md)（避坑手册，含坑 2.4）、[`../development.md`](../development.md)（Worktree 并行与 SOP）、[`berry-2.0-architecture-plan.md`](berry-2.0-architecture-plan.md)（W0–W7 细项）、[`berry-2.0-rust-redesign.md`](berry-2.0-rust-redesign.md)（Wave 0–6 细项）、**[`berry-2.1-architecture.md`](berry-2.1-architecture.md)（2.0 实证复盘与 2.1 整体演进蓝图）**。
>
> **聚合说明**：本总账汇总仓库 `rust/docs/`、`docs/` 与相关运维记录。**后续进度只更新本文件与对应细化计划，所有关闭项必须附 commit + 测试命令/结果 +（若标上线）部署收据。**
>
> **★2027-01-01 并轨（2.1/2.2 账实修订）**：本总账多处「仍未做」已过期。2.1 收尾、2.2 全部任务、实测基线、进度台账与延后/不做清单以 [`berry-2.2-architecture.md`](berry-2.2-architecture.md)（任务/目标/范围外 §7）与 [`berry-2.2-ledger.md`](berry-2.2-ledger.md)（§1 执行基线、§3 进度台账、§4 复盘尾巴）为准；本文件保留为 2.0 历史账与回执清单，本节只订正明确过期的声明。
>
> **★2026-12-30 审计修订**（完整报告 [`berry-2.0-plan-audit-2026-12-30.md`](berry-2.0-plan-audit-2026-12-30.md)，审计快照 `0864e23a` / 复核 `40264a2f`）：本总账下方多处“已落地并上线/全部落地/已核实闭合”**缺少部署收据、验证命令或已被代码证伪**。执行前必须先读文末「2026-12-30 审计修订与证据缺口」；状态以 `Evidence`（commit + 测试命令/结果 + 部署收据）为准，不以状态文字为准。审计共 36 项（2 P0、14 P1、18 P2、2 P3），其中 P0 为 MCP 网关 fail-open 与 Agent 工具审批/外泄模型脱节；另有 D1 Telegram 与 12-28 记录矛盾、D3 与对话不稳 §9.1 默认 idle-only 冲突、W1 部署未入账、wasm 陈旧 4.80MB、DR/容量/可观测/时钟等空白。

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
| **T0-5** | W0-ops 告警与通知闭环（D1/D12 定案） | **部分 / 生产未核实（审计修订）** | ① 生产 `/etc/berry/hub.env` 已接入 Telegram Bot 主通知通道（经在线主机 A代发，无 5 条/日上限）+ ServerChan 默认 cap=2 兜底；② `ws_runner` 标 `Origin::Replay` + `alerts` 只测 `origin='live'` 拆开 `live_ingest_lag`/`replay_lag`；③ `prompts_never_taken` 补 `accepted` 盲区；④ 启动 `mark_all_machines_offline()` 对账；⑤ `model_catalog_http` 5s 短超时降级；⑥ `hub-alert.sh` `curl -f` + 仅 `SENT=1` 置位与冷却 + 26h 备份线 | `alerts` + `prompt_taken` 20/20 MySQL 绿 + 生产 `notify/status` `telegram.configured=true` |
| **T0-6** | W2 / W4 现役适配收尾 | **部分（审计修订）** | 已核实 `claude.rs` 含 `ExitPlanMode`（`ToolKind::SwitchMode` + `PlanUpdated`）与 `claude_interactions.rs` 模块拆解；`acp.rs` 含 warm `config_options` 保留与 `Notice::SubagentEnd` 终态收口 | `claude_adapter` + `acp` 夹具测试绿 |
| **T0-7** | 宿主与资产卫生 | **部分 / 无收据（审计修订）** | ① 已 `git worktree prune` 清零 9 个孤儿 `/tmp/berry-wt-*`（`git worktree list` 降为 2）；② 主机 B 已切最新 `20261230-berry-2.0-final`，主机 A 已自动 staged 空闲即换（Narwhal 余额续费由 owner 在面板处理） | `git worktree list` ≤ 4 |

---

## Track 1 · 安全与加固债清零

| ID | 任务 | 状态 | 来源 | 验收门 |
|---|---|---|---|---|
| **T1-1** | 12-26 安全审计剩余 P1（M-05/08/09/10/11/13） | **部分（审计修订）** | `config.rs`/`terminal.rs` 已实现 M-05（per-conn/session/machine 终端上限 + idle sweeper）；`http_guard.rs` 已实现 M-08（per-caller 每分钟/每秒限流）；`usage.rs` 已实现 M-09（SQL 聚合 + 排除 `last_call`）；`queue.rs` 已实现 M-10（每会话队列帽）；`ws_runner.rs` 已实现 M-11（批量事务）；`notify.rs` 已实现 M-13（有界去重） | 全套 hub 安全/负载测试绿 |
| **T1-2** | 12-26 安全审计剩余 P2（L-01/03/07/09/11/12/14） | **部分（审计修订）** | `POST /api/v1/auth/logout-all`（L-01）、`retention.rs` 过期 token + `model_call_audit` 裁剪、`devices.rs` `user_id` 归属校验（L-07）、`http_guard::validate_answer_payload_size` 64KiB 回答上限（L-11）、CI 接 `rustsec/audit-check@v2`（L-14） | `http_guard` + `mcp_gateway` + CI 绿 |
| **T1-3** | **12-27 模型目录与中继独立安全复审与前置修补**（阻塞 Track 3） | **核心已落地** (`89c273c1`) | `relay.rs` `validate_relay_tail` 白名单归一化（拒 `../admin`/`%2e`）、剥离全部 `x-berry-*` 头、改源 URL 自动清 `sealed_key`、Codex OpenAI 错误信封 | `relay::tests` 10/10 + `model_relay` 8/8 绿 |
| **T1-4** | **MCP 权限闭环（封 4 个特权洞）** | **部分 + P0 缺陷（审计修订）** (`89c273c1`, `a29d6c27`) | `PATCH /sessions/{id}` 补 `BOT_AGENT_FLAVORS` 守卫；`berry-mcp` 统一策略封死 peer 读审批、自调度受控、`spawn_peer` Hub 强制审批与 worker 最小权限 | `berry-mcp` 策略完备性测试绿 |

---

## Track 2 · Berry 2.0 内核重做主线（Wave 1 → Wave 6）

> 详细设计规格见 [`berry-2.0-rust-redesign.md`](berry-2.0-rust-redesign.md)，并吸收原 `berry-2.0-architecture-plan.md` 中 W5-1/4/5 与 W6-1..9（不在旧结构上返工两遍）。

| 波次 | 归并后的完整内容 | 核心退出门 |
|---|---|---|
| **Wave 0** | 架构宪法（G1–G12）+ `check-architecture.sh` L1 机械门禁（A1–A5）+ CI `wasm32` + `web-check` + **`berry-testkit`**（`FakeClock` / `FaultControl` 故障注入 / 唯一 golden trace 夹具） | **已完成**（`5aea96e7`、`2da70774` + `ac6b8198`） |
| **Wave 1** | *(审计修订：实现为部分，见文末)* 新建零 I/O **`berry-domain`**：代数类型 `TurnLifecycle` / `HandshakeState`、增量 `fold_delta -> DomainEffects`（**覆盖全事件类**：turn / tool（含 output/diff/cancelled）/ subagent / workflow（含 removed）/ goal / plan / background（含 snapshot/lost）/ error / notice / usage / outbox）、`SessionCheckpoint`、顺序无关 `CommutativeTurnEndReading`；`berry-protocol` `ToolKind::Other` `#[serde(other)]`、`ToolStatus::is_terminal()` 单真源、**`tool_semantics.rs`（`tool_reading`/`merge_tool_record`/`close_tool_record` 唯一一份）**；`SessionCheckpoint` DB 重建集成测试；**golden trace 在 domain / store / client-core / wasm 四端同一终态** | **已落地**（`d9853410` + `ac6b8198`；四端 golden + 故障注入 + checkpoint 带库测试绿）|
| **Wave 2** | *(审计修订：部分)* 轻 **`/snapshot?light=1`（实测 28.8 KB < 50 KB）** + **`rust/deploy/DR-RUNBOOK.md`** + **迁移 `0035_session_checkpoints.sql`** + **`berry-store/src/checkpoints.rs`**（+ `checkpoint_test.rs` 增量重建/幂等重放/与 golden 对账带库测试）+ **`ws_runner` 每次 `TurnEnded` 后台自动推进 checkpoint** + `retention.rs` 覆盖 `model_call_audit` + `usage.rs` 排除历史 `basis='last_call'` 全部落地 | **已落地并上线** (`e0978a24`, `86a2cbc9`、`2feb1188`) |
| **Wave 2.5 · 统一事件/通知/会话状态（W5-6）** | **部分（2027-01-01 订正，原写「未实施/未开始」已过期）**：Stage 1 类型化 payload + `notice_outbox`/`notification_state`/ack 已上线（见文末回执）；冷却改为送达成功后消费（`7626d0ea`）、outbox claim 加 `FOR UPDATE SKIP LOCKED`（`31acd367`）。细项见 [`berry-2.0-unified-events-and-status.md`](berry-2.0-unified-events-and-status.md) | **部分**；余项（7 类 P0 告警同事务入 Outbox、去 256 槽 mpsc、故障注入 E2E）并入 `2.2-W0-01`，验收见 [`berry-2.2-ledger.md`](berry-2.2-ledger.md) §3 |
| **Wave 3** | *(审计修订：部分；`40264a2f` 加 drain lease)* **`drain-then-upgrade`** 全链上线实测（`cancelledTurns=0`）、**`PromptDedup`** 接入 `ws.rs` 运行时、**D7 Hub 单一 Stall 权威**（`DEFAULT_TURN_STALL_MS=0`）、新建 **`berry-runner/src/kit/mod.rs`** 基座边界、**四适配器迁入 `berry-runner/src/adapters/{claude,codex,acp,pi}/`**（根路径 `pub use` 兼容 + A6 守门）、Pi `berry_change_title` 200 字符上限对齐、已抽 `mcp_http.rs` 与 `codex_plan.rs` 并把 `http.rs` 棘轮收紧 `4750→4730` | **已落地并上线** (`e0978a24`, `c9c1e68f`、`2feb1188` 适配器目录化) |
| **Wave 4** | *(审计修订：部分 + P0 缺陷)* 零 SQL **`berry-mcp`** crate + Hub **`GET /api/v1/mcp/catalog`** + **Hub 统一 JSON-RPC 2.0 网关 `POST /api/v1/mcp`**（`initialize` / `tools/list` / `tools/call` + fail-closed `HubEnforcedPrompt` 与 `Deny` 校验）+ Runner `mcp_bridge` `skill_list` 全部落地并通过实库集成测试 `tests/mcp_gateway.rs` | **已落地并上线** (`a29d6c27`, `c9c1e68f`, `86a2cbc9` + 本批) |
| **Wave 5** | *(审计修订：部分；pkg 陈旧/超预算)* 消除 `berry-client-core` 流式热路径整会话深克隆（`k2k3-1`）、新增 **`RestClient::fetch_snapshot_light`**（`?light=1`）、Web `tsc` + 317 条 `core-bridge` 单测全绿 | **核心已落地** (`a0ef0131` + 本批) |
| **Wave 6** | *(审计修订：部分)* **`rust/deploy/scripts/hub-sla.py`** 已装至生产 `/usr/local/sbin/berry-hub-sla` 且实测全绿；CI 已接 `wasm32` + `web-check` + `cargo-audit`（L-14） | **SLA & CI 已落地**（旧 TS 清退待观察窗） |

---

## Track 3 · 共享模型网关与 Codex 中继（独立业务线）

> 详细研究见本地知识库 `~/code/test/文档/技术调研/Berry-共享模型网关与Codex中继设计研究-2026-12-28.md`（12-28 首轮）与 `Berry-2.0-共享模型网关设计研究-2026-12-30.md`（12-30 2.0 重研 + 实施）。**必须等 Track 1 `T1-3` 中继安全前置完成后再动工（`T1-3` 已落地）。**

| 阶段 | 内容 | 验收门 |
|---|---|---|
| **T3-A · Codex 模型接入 Hub 中继** | **`RELAY_AGENTS += codex`**、`CatalogSourceCodex`、`CodexLaunch`、Hub **`model_catalog/codex_plan.rs`**（生成 `CodexLaunch` + `codex:src_*` `RelayGrant`）、`relay.rs` `codex` OpenAI 错误信封与 `openai-responses` 路由、Runner **`codex_launch.rs`**（per-turn `env_key` + `thread/start\|resume` `modelProvider/config` 注入，不碰 `~/.codex`）已全链落地 | **Hub 计划+中继+Runner 注入全链落地并单测绿** |
| **T3-A2 · Codex 接到可用 + 真实 0.180 E2E**（`02ebc757`、`8d4d986e`） | `POST /api/v1/model-catalog/sources` 可建 `codex` facet（此前生产无任何路径置 `source.codex`）；`codex_catalog_value/parse_codex_catalog_value`；`codex_plan` 走统一 `reach()`（仅 Relay、不可用即 `unavailable`、不静默落本机 `~/.codex`、拒绝 disabled/非 responses）；`codex_picker_rows` 按 ticked/可用性/efforts 且保留未勾选当前项；probe 增 codex 槽（不再写进 claude 槽）、machine/probe 走协议；`add_model` 用 `RELAY_AGENTS`。真实 Codex 0.180 经真 hub+真 runner+hub relay 的 ignored 测试 `berry-e2e/tests/codex_real_e2e.rs` 本地绿（codex-cli 0.180.0）；`~/.codex` config/auth 未变、网关无 `x-berry-*`、审计 usage 10/5 | `cargo test -p berry-hub --test model_relay`（12/12 含新建源→picker→plan→relay→disable→readdress 清 key）；`BERRY_TEST_MYSQL_URL=... cargo test -p berry-e2e --test codex_real_e2e -- --ignored`（本地 1 passed）；`berry-hub` lib 166/166 |
| **T3-C · 控制面/中继硬化（2.0 Config/drain/安全）**（`02ebc757`、`16792e88`） | 单源 `disabled`（picker/plan/probe/discovery 排除，relay 403 `gateway-disabled` 不触达上游）；`PATCH` facets 替换/清除；改址清 sealed key 已有测试；`relay.rs` 全部旋钮进类型化 Config（首字节/流空闲/drain/token TTL/脱敏/熔断，含 env 文档）；显式 drain 窗口（`BERRY_RELAY_DRAIN_MS`，0=立即 `hub-shutdown`）；**已发出的调用不再回落机器**（首字节超时等不重复计费）；machine 路径响应头与 direct 同样剥 hop-by-hop/`x-berry-*`；4xx/5xx 小错误体脱敏（`projects/<id>`/`aiplatform`，≤64KiB，不动 SSE）；`logout-all` 撤销 namespace 的 relay token（DB+内存）；错误信封按 agent | `relay::tests` 14/14；`model_relay` 12/12；`relay_via_machine` 5/5；`check-env-docs` 137/137；`check-architecture` 绿 |
| **T3-D · 成本治理 S-32**（`558514c1`） | 旁路 usage tap（Anthropic/Responses/Chat/Gemini，四形态、有界行缓冲、不改字节）；迁移 0038（A-13 占了 0037）：`model_call_audit` 增 tokens/cost/usageSource，新增 `model_usage_daily`（原子 upsert 日聚合）与 `model_budgets`；`BERRY_RELAY_MODEL_PRICES_JSON` 整数微美元成本；owner API `GET /usage?days=`、`GET/PUT /budgets`、`DELETE /budgets/{id}`、`GET /health`；预算硬上限调用前 429 `budget-exceeded`+Retry-After（不触达网关），软上限每日告警一次；单源熔断（连接/超时/流错/5xx → Open→HalfOpen 探一次→Closed；4xx 不计）503 `gateway-circuit-open` | 端到端测试 `usage_cost_budgets_and_the_provider_breaker_work_end_to_end` 绿（usage→audit→daily、成本 2000 微美元、预算 429、删预算恢复、熔断 open/half-open/close、health） |
| **T3-B · 随 Agent Runtime 的内置小引擎（Rust，`berry-runner/src/model_gateway/`，`116a3571`）** | 无需外置 OSS/容器/新 VPS：`berry-runner run` 默认在 `127.0.0.1:18790` 起回环网关（`BERRY_RUNNER_MODEL_GATEWAY_BIND=off` 可关）；入站 Anthropic `/v1/messages`（`count_tokens` 本地估算）、Responses `/v1/responses`、Gemini `/v1beta/models/{m}:generateContent\|streamGenerateContent`、Chat `/v1/chat/completions` → 规范 IR → Anthropic/Responses/Gemini/Chat 出站（同协议字节透传）；`/health`、`/v1/models`；路由文件 `<state_dir>/model-gateway.json`（或 `BERRY_RUNNER_MODEL_GATEWAY_ROUTES`、`~/.berry` 回落；model 精确/`prefix*`/`*` → `upstreamProtocol/baseUrl/upstreamModel`，key 只从 `apiKeyEnv`/`apiKeyFile` 读、不出运行主机）；调用方 token=`BERRY_RUNNER_MODEL_GATEWAY_TOKEN`/路由 `token`（非回环无 token 拒启）。**注册**：hub `POST /api/v1/model-catalog/sources` 指 `http://127.0.0.1:18790` + sealed key；各机会话经 hub machine relay 调本机引擎（同机引擎自洽，单机引擎可达该主机私网网关/凭据）。v1 局限：上游按非流式调用后转成入站 SSE（Anthropic 先发 ping 保活；非逐 token 实时）；thinking 签名/encrypted_content 不跨协议回环；Gemini functionCall id 合成；图片占位 `[image]` | `cargo test -p berry-runner --lib model_gateway` 11/11 + `--test model_gateway` 7/7（Anthropic→Responses 流+强制工具+缓存 usage 拆分、Responses→Gemini 流、Gemini→Anthropic、Anthropic 透传逐字节、Codex `/responses`+Bearer → Anthropic、Chat 入站→Anthropic、2.5 MiB 大请求体、Gemini 大写 schema 归一+Responses/Gemini 流式上游错误保持 HTTP 状态+原生信封、count_tokens、auth/路由/原生信封；跨协议上游仍非流式→入站 SSE，机器代发请求体 ≤6 MiB）；请求体上限 32 MiB（与 hub relay 同）、`/v1/models` 同 token 鉴权、Gemini functionCall/Response id 配对、`anthropic-beta` 透传、路由只收 http(s) 且拒凭据；操作手册 [`../model-gateway.md`](../model-gateway.md)；`check-env-docs` 141、`check-architecture`、`wasm-fresh` 绿 |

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
| **Wave 5 · TurnEndReading 顺序无关 + domain 对账** | runner `kit::turn_notices::TurnEndReading::observe` 改为**顺序无关**（G7）：已产生的文本/图片回复与 runner 自己的 Spoke 不再被后续 thinking/tool 事件抹掉；`ArtifactImage` 计入可见回复；与 `berry-domain::CommutativeTurnEndReading` 增加 6 排列 parity 测试；修正因此暴露的 6 处假阳性 `notice` 测试期望（acp/claude/codex/pi/flavors/hub_integration/pi_parse），mock ACP agent 新增 `--no-text` 让「无文本回复」测试走真实无文本路径 | `cargo test -p berry-runner` 全绿（306 lib + 全部集成） |
| **Audit A-16 · Claude 适配器拆 parse 模块** | 把 `claude/mod.rs`（3560 行）中的纯解析层拆到 **`adapters/claude/parse.rs`**（2388 行）：`ClaudeTurnState` 及 impl、`parse_claude_line`/`parse_claude_line_at`、`flush_claude_turn`、`map_tool_name`、usage baseline 计算（`ClaudeUsageBaseline`/`ClaudeModelBaseline`/`micros`/`model_baselines`/`diff_model_usage`）、`result_is_preliminary` 及 init/task/subagent/特殊工具辅助；`mod.rs` 剩 1192 行（`pub use parse::{...}` 保持 `berry_runner::claude::*` 外部 API 不变）；`architecture-limits.json` 收紧 `claude/mod.rs` 3560→1192 并登记 `parse.rs` 2388 | `cargo test -p berry-runner` 全绿（35 个 test binary 全 ok，lib 306）；`check-architecture.sh` 通过 |
| **Audit A-10 (W1) · 权限规则边界** | `BERRY_PERMISSION_RULES=off\|0\|false\|no` kill switch（不加载/不记录规则、文件不动，切回恢复）；新增 `PermissionRules::open_with_enabled` 供测试与嵌入；并发边界测试（5 线程并发 record + 1 线程 record/forget 竞争 + 并发 forget；重开文件版本 2 有效、规则不丢）；回滚语义写入 `architecture.md §3.15`（W1 前二进制不加载 v2 文件 → 退化为逐次询问，恢复后规则自动回来）；`architecture.md §4` 登记新env | `cargo test -p berry-runner --lib permission_rules` 12 绿（新增 `disabled_rule_store_neither_remembers_nor_matches`、`concurrent_records_and_forgets_keep_the_store_consistent`）；`check-env-docs` 绿 |
| **Audit A-13 (S-17) · 协议演化** | ① `Channel` / `Origin` / `ToolStatus` / `GoalStatus` 加 `#[serde(other)] Unknown`（`schemars(skip)`；`ToolStatus::Unknown` 永不替换已知状态、`is_terminal()==false`；schema 已重生成）；② `ws_runner::handle_events` 改为**逐事件解码**——单条结构坏事件跳过并记 WARN，不再整批拒（M-11 语义校验仍整批拒）；③ 迁移 **`0037_session_events_schema_version.sql`** 持久化 `schema_version`（append 不再改写为常量；list/rebuild/fork 复制均往返保留；旧行默认 1） | `berry-protocol --test wire_evolution` 4 绿 + 全包 64/7/4；hub `runner_event_*` 4 带库绿（新 `runner_event_batch_skips_a_structurally_malformed_event`）；store `schema_version_test` 1 + `checkpoint_test` 2 + `fork_rewind_test` 7 带库绿；schema 新鲜度 diff 绿 |
| **Audit S-16 · Usage 合并保真 + ToolUpdated 带 record** | `UsageRecord::merge_update` 改为 **presence-aware**（S-16）：wire 无 Option 的 token 计数以 `0` 表示「未说」——cost-only / model-only / modelUsage-only / cumulative-only / context-only 读数不再把已有 token 计数清零；只报 `output_tokens` 的 delta 保留 `input_tokens` 并按新口径重算 `total_tokens`（`berry-protocol/tests/usage_merge.rs` 4 条）。`StateChange::ToolUpdated` 新增 `record: ToolCallRecord`（合并后的记录，含 turn 结束关闭的 Cancelled/`status_detail`），壳无需重读整份 `SessionView`；`ToolCallRecord`/`FileChange` 补 `PartialEq` 供测试比较 | `cargo test -p berry-protocol --test usage_merge` 4 绿；`cargo test -p berry-client-core` 全绿（golden trace 断言 `record`）；store `usage_test`/`projection_test` 带库绿；wasm32 check 绿 |
| **Wave 2 · Checkpoint 对账** | 新增 `berry-store::tests/checkpoint_test.rs`：半程 checkpoint → 批量追加 → 重复重放幂等 → 增量重建到 26；与 `summarize_via_domain` 逐字段对账（新会话 epoch 0） | `BERRY_TEST_MYSQL_URL=… cargo test -p berry-store --test checkpoint_test` 绿 |

### 仍未做（诚实记账，勿标完成 · 2027-01-01 并轨订正）

> 以下为 2.0 遗留未完成项；**归属与最新状态以 [`berry-2.2-architecture.md`](berry-2.2-architecture.md)（§2.1 / §7）与 [`berry-2.2-ledger.md`](berry-2.2-ledger.md) §3 台账为准**，本段只做账实订正，不再作为独立任务清单。

- **Wave 2.5 / W5-6 统一事件/通知/会话状态（部分）**：Stage 1 已上线；冷却顺序（`7626d0ea`）与 `SKIP LOCKED`（`31acd367`）已修。剩余：7 类 P0 告警同事务入 Outbox 并删除 256 槽 mpsc、`append_events` 同事务落 outbox、500→200/SIGKILL 故障注入 E2E、混版矩阵收据 → 并入 `2.2-W0-01`。
- **Audit A-16 残余（订正）**：Pi dialog bridge（`ctx.ui.confirm/select/input/editor` → QuestionBroker → `extension_ui_response`）已落（`RC-M6`，`adapters/pi/runtime.rs`）；巨石现状 `codex/mod.rs` 1,278 行 / `acp/mod.rs` 2,552 行 / `pi/mod.rs` 1,322 行（`acp` 仍超 1,500 行上限）→ 归 `2.2-W3-05`；四适配器真实抓包夹具仍缺。
- **Audit A-13 残余（决定不做）**：`source_seq` 唯一/去重约束**不做**——幂等已由 `event_id` 唯一键保证，加约束会挡 runner 重启后 `source_seq` 复用；删除此前「未做」声明。typed payload（`UsageRoundSummary`/`RateLimit`）已补（`5ac7405b`）。
- **Wave 5 Web 四层影子状态退场（仍成立）**：`web/src/lib/message-window-store.ts`、`web/src/chat/reducerTimeline.ts` 与 `core-bridge` 仍在；归 `2.2-W2-03` / `2.2-W3-02` 分阶段绞杀（`berry-2.2-architecture.md` §2.1）。
- **Wave 6 §12.5 旧栈清退（订正）**：旧 TS `hub/`、`cli/`、`relay/`、`web-next/` **已物理删除**；仍在的是 `shared/`、`android-next/`、`ios-next/`（归 `2.2-W3-04`）。`session_state.tools` 数据已由迁移 0042 清空，旧列保留供回滚（下次迁移顺手 DROP，不专项）；nginx 遗留路由下线仍未做。
- **Track 3-B（订正）**：外置 OSS 跨协议转换网关方案已放弃；改为随 runner 内置 Rust 模型网关并已上线（`116a3571` 等，见文末回执）；剩余只是各机路由/源注册收尾与 pinned relay 语义（`42e3a733`、`relayMachineId` 见 `berry-2.2-ledger.md` §2）。

---

## 2026-12-30 审计修订与证据缺口（来自 berry-2.0-plan-audit-2026-12-30.md）

> 复核：HEAD `40264a2f`；审计锚点 `0864e23a`。以下状态为**修正后的诚实账**；每项关闭须给出 commit + 验证命令/结果，标“上线”须给出切流记录里的部署收据（label/time/host）。

### 状态降级（原状态文字不再当作完成依据）

| 原项 | 原状态 | 修正状态 | 审计证据/残留 |
|---|---|---|---|
| T0-5 W0-ops | 全部落地并上线 | **部分 / 生产未核实** | agent `notify` 仍走 `Sinks::All`（会花 ServerChan）；owner-6 stuck-turn 告警缺；`silence_limit` 硬编码 45s；D12 grace 仍 2min 非 60s；Telegram `configured=true` 与 12-28 owner 记录“Telegram：不接”矛盾，回填 `GET /api/v1/notify/status` 与切流记录后再说上线 |
| T0-6 W2/W4 | 已核实闭合 | **部分** | ExitPlanMode/config_options 有代码；auto-compact 是固定 900000（可被 machine/env 覆盖），非 catalog 推导；W4-5 seedHistory 剩余（离线 forget-native、accept 后清 seed、测试）未闭合 |
| T0-7 宿主/资产 | 已完成 | **部分 / 无收据** | worktree prune 可核对；两台机最新 runner build 无切流/台账收据；Narwhal/SG 续费等 owner 项未跟踪 |
| T1-1/T1-2 | 已全部落地 | **部分** | L-03 query token 仍接受；L-09 只全局 600/min 缺分项；L-12 `/health` 泄露；L-01 `BERRY_HUB_TOKEN` 仍兜底；L-11 仅 64KiB；cargo-audit `continue-on-error`；终端输入/usage from-to 等残留 |
| T1-4 / Wave 4 | 核心已落地 | **部分 + P0** | S-01：`POST /api/v1/mcp` 信任 `x-berry-session-kind`/`x-berry-approval-granted`/`x-berry-session-id`；`require_client` 接受 `bot-tools`；session lookup 未 scope；仅 8/14 Hub 工具；测试只用 admin token。S-02：runner 各适配器 auto-allow 列表与 registry 不一致，`spawn_peer` 无 Hub 审批/配额、`display_image` 任意路径、notify 未脱敏 |
| Wave 1/2 | 已落地（并上线） | **部分 / 部分为脚手架** | `fold_delta` 无生产调用方；`SessionCheckpoint` 只有 turn+content_revision，`rebuild_session_state` 仍全 epoch 扫描；无 outbox 表；即时用户 prompt 不进事件日志；Handshake FSM 只写不读；`/snapshot`+`/timeline` 无统一读事务 |
| Wave 3 | 已落地并上线 | **部分** | runner 升级默认仍 `resume`（取消重派）；D3/D4 窗口校验/`--window-override`/`--prod-smoke` 未实现；D7 hub 用 `last_event_at` 无 phase/alert，runner 侧 watcher 默认开（双发）；`40264a2f` 给 drain 加了 3min lease，但默认模式/窗口/告警仍未对齐 |
| Wave 5 | 核心已落地 | **部分（2027-01-01 订正）** | wasm 已重建并与源码同步：2,059,938 B raw / 566,508 B gzip-9，D10 门禁 570 KiB 绿（原 4.8 MB 陈旧/超预算已解决）；`BerryCoreWasm` 已清退（`da81944f`）；IndexedDB + Web Locks/BroadcastChannel 多标签已落（`1918b9ff`）。仍在：`core-bridge` 16.4K LOC 与 TS 影子状态 23.7K LOC → `2.2-W2-03`/`W3-02` |
| Wave 6 | SLA & CI 已落地 | **部分（2027-01-01 订正）** | `hub-sla.py` 已升级为指标驱动（`80663165`）并装 timer；`session_state.tools` 已清数据（0042）；旧 TS `hub/`/`cli/`/`relay/`/`web-next/` 已删；仍在：`shared/`、`android-next/`、`ios-next/`（→ `2.2-W3-04`）与 `message-window-store`/`reducerTimeline`（→ `2.2-W2-03`/`W3-02`）；CI 门禁/`cargo-audit` 残留见 2.2 `W0-06` |
| Track 3-A/3-B | 已落地（代码）/ 部分上线 | **T3-A 已真实 Codex 0.180 E2E 并随 hub 上线；T3-B 已改内置 Rust 引擎并随 runner 上线注册源（2027-01-01 订正）** | T3-A 2026-12-30 生产 hub 已部署（`e27de98f` 起）；T3-B 内嵌网关见 [`../model-gateway.md`](../model-gateway.md) 与回执 `116a3571` 等；pinned `relayMachineId` 修复 `b42b13e2`/`42e3a733` |

### 新增/补漏 Backlog 行（审计补，原表未覆盖）

| ID | 优先级 | 任务 | 验收 |
|---|---|---|---|
| **A-01** | **P0** | MCP 网关 fail-open 修复：服务端签发 per-session capability token（session+namespace+kind+cap+短 TTL）替代可伪造 header；审批记录落服务端；所有 session 查找 scope 校验；限制/撤销 `bot-tools`；补负向测试与 MCP 版本协商（或降级 streamable HTTP 声明） | 伪造 header/自批/跨 namespace/bot-tools/session-tools 负向测试；14/14 Hub 工具或缩小 catalog |
| **A-02** | **P0** | Agent 工具审批/外泄威胁模型：由单一 registry 生成 runner+hub 策略，删除各适配器 auto-allow；`spawn_peer` Hub 审批+配额；`display_image` 走 `sensitive_paths`+cwd；通知脱敏；补 prompt-injection 威胁模型与对抗测试 | 4 flavor 策略一致；注入/越权/脱敏测试 |
| **A-03** | P1 | D3/D4 升级安全：`hub-swap.sh` 窗口校验+`--window-override`+台账；runner 升级默认 drain（确认 `40264a2f` lease 语义）、auto-upgrade 置 draining、drain 超时告警；`deploy-hub.sh --prod-smoke`（409/离线 exit 2 skip）；或 owner 正式修订决策 | idle/drain/resume/stuck-drain 集成测试；窗口模拟时钟测试；切流收据 |
| **A-04** | P1 | D7 hub 单一 stall 权威：per-turn `last_visible_progress_at`（仅在可见进展更新；权限/提问暂停）+ runner 显式 phase + hub alerts 告警（NoServerChan+Web Push）；关闭 runner 侧平行 watcher 默认；thinking-only 回归夹具 | thinking-only 仍告警；无双发；env example 修正 |
| **A-05** | P1 | D1/D12/W0-ops 收尾：agent notify 默认 `NoServerChan`（可显式 opt-in）；owner-6 stall 告警；`silence_limit` env 可覆盖+集成测试；D12 grace 60s；Telegram 决策与生产状态收据 | notify 单测/集成；`notify/status` 收据；切流记录条目 |
| **A-06** | P1 | wasm 产物与门禁：重建并提交 pkg；CI 固定 wasm-bindgen 重建 + `git diff --exit-code` + raw/gzip 大小门；`deploy-web.sh` 拒绝陈旧 pkg；评估删除 `BerryCoreWasm`；D10 重新基线或压到 ≤3.5MB/600KB；light snapshot 默认/字节上限/Web 调用与 core flag 对齐 | 大小断言；pkg diff 绿；`?core`/`?light` 测试 |
| **A-07** | P1 | 会话/工具 token 模型：缩短/轮换 TTL、禁止 Codex argv 传递（0600 per-turn config）、`logout-all` 撤销 session/bot token、禁/清 query token 日志、每路由能力校验 | 安全测试（argv 不可见 token、撤销生效） |
| **A-08** | P1 | DR：异地加密备份（或推送）、含 `alert.env`、runbook 与 `backup.sh` 对齐+空主机恢复清单、定时 restore-drill、RPO/RTO 与 binlog/PITR 决策 | 恢复演练收据；runbook 步骤可执行 |
| **A-09** | P1 | 迁移：为 `session_tool_records.call_id` 预留 **0036**（>191 字符边界/宽列或 hash）；0033 Expand/双写/启动对账或明确单向+回滚强制 reconcile；补 pre-0033/回滚→重升级测试 | 迁移测试；rollback 演练 |
| **A-10** | P1 | W1 上线收据与边界：两台生产 Mac runner build label/sha/台账；`forget_rules` 撤销/并发边界测试；v2 规则回滚影响说明；确认 kill-switch 需求 | 切流记录；并发测试 |
| **A-11** | P1 | 孤儿包与决策台账：W5-2、W5-3 剩余、W6-7..10、W7、W5-4 的 `tools_timeline-2..19`、对话不稳 R1–R7/C1–C21/D1–D18/WC-01..19/F1–F17、`sessionLastSeen.ts`、D2/D5/D6/D10/D11、§9.1 六条决策逐项给 owner/验收或显式弃置；D6 默认模型与 D5 输入翻译/ D2 演练/D11 对账落地或降级 | 每行 owner+验收；决策台账 |
| **A-12** | P2 | 客户端持久化与 D8/D9：IndexedDB 游标缓存（校验/配额/leader/hydration）或明确 localStorage 策略；per-entry outbox/配额错误可见/多标签；D9 文案（停写 session.* 但保留 outbox 读或一并移除）；D8 DB 错误返回上次值/0（非 seq gap）+测试 | 冷离线/多标签/quota 测试；`http.rs` D8 测试 |
| **A-13** | P2 | 协议演进：所有可增长枚举加 `serde(other)`；逐事件解码替代整批拒；`schema_version` 持久化/升级映射；`source_seq` 唯一/去重或删声明；typed `UsageRoundSummary`/`RateLimit`；修 `UsageRecord::merge_update` cost-only 清零 token；`StateChange::ToolUpdated` 带 record | 旧 JSON/单坏事件/成本-only 测试 |
| **A-14** | P2 | 存储/读一致性/并发模型：声明单活 hub 或补 lease/fencing/幂等收据；`/snapshot`+`/timeline` 单 REPEATABLE READ 事务并移读路径写入；outbox 表或明确降级；用户 prompt 入事件日志；checkpoint 全量/单调 CAS/接线 rebuild 与收益测试；`session_events`/blobs/容量治理 §6.3 任务 | 并发/故障注入/百万 seq EXPLAIN |
| **A-15** | P2 | 运维硬化：NTP/时钟来源用于 lag/告警（±5min skew 测试）；`/metrics`/SLO p95/p99 与 `hub-sla.py` 实质预算/定时安装；`cargo-audit` 阻断或阈值、`bun audit`、Actions pin SHA、SBOM/Ed25519 决策；Relay token/cost 记账与预算/熔断；CLI 版本探测/支持矩阵/MCP 版本协商/ACP v2 watch | 每项 gate/测试/仪表 |
| **A-16** | P2 | 真实夹具与模块化：补 Codex 0.180/DSH 0.3.0-rc.5/Claude multi-result+resume 真抓包与更新 owner；共享帧解码器/缩减 6006/5350/3540/2001 行巨石与 kit 边界（适配器目录拆分已落 `2feb1188`）；Pi dialog bridge | CI 4-adapter 矩阵；行数 ratchet |
| **A-17** | P2 | 文档同步与治理：刷新 `architecture.md`/`protocol-v1.md`/`rust/README.md`（13 crates/迁移 0001–0035 含缺 0023）/`hub.env.example`（FORK_MAX 100000、ServerChan cap 2）；本地三份副本坏链（4/8/6）改指针或修链；A4 门禁扩到所有 canonical docs 且缺失文件报错；清理“141 份”不可复现计数；统一 `A1–A6` 门禁 vs 决策编号（建议 GATE-A*/DEC-A*） | 链接/一致性门禁绿 |

### 决策台账（A-11 闭环 · `last verified at 7f77a77d`）

| 决策 / 孤儿包 | 终态 | 落地 Commit / 裁决与实测收据 |
|---|---|---|
| **D1（通知通道）** | **已落地并上线** | 生产 `/etc/berry/hub.env` 实装 Telegram 主通道（`telegram.configured=True`）+ ServerChan 默认 `dailyCap=2` 兜底；`berry-rust-sla.service` 每次巡检回填 `notify` 状态 |
| **D2（DR 与恢复演练）** | **脚本门禁已落地 + 生产备份已验** | `restore-drill.sh` 护栏纳入 `selftest.sh` 30/30；生产 `berry-rust-backup.timer` 运行中，最新全量备份 `/root/berry-backups/berry-20261230-100621`（829M：`blobs.tar.gz` + `mysql-berry.sql.gz` + `env-hub.env` + `MANIFEST.txt`）`sha256sum -c SHA256SUMS` 4/4 OK；`nightly-backup.sh` 同步归档 `alert.env`（`eafb420c`） |
| **D3 & §9.1-1（Runner 升级默认策略）** | **已对齐并上线** | 统一采用 **`--upgrade-mode idle`（默认零中断空闲换装）** + 有界 3 分钟 `draining_machines` lease 看门狗（`40264a2f`、`563cf7c1`）；生产 `deploy-runner.sh --upgrade-mode idle` 实测 `cancelledTurns=0`（主机 B `a1f13d46` 在线，主机 A `staged`） |
| **D4（部署窗口与 `--prod-smoke`）** | **已落地** | `hub-swap.sh` 接入 `BERRY_HUB_DEPLOY_WINDOW` + `--window-override`；`deploy-hub.sh` 接入 `--prod-smoke`（`563cf7c1`）；`selftest.sh` 30/30 绿 |
| **D5（输入翻译设置）** | **显式延后（Post-2.0）** | 非 Berry 2.0 架构收敛阻塞项，不阻塞切流与旧栈清退；归入后续产品迭代池（owner：Web 产品线） |
| **D6（默认模型基线）** | **已落地并上线** | 摘除 `gpt-5.5`，Codex 默认模型收敛为 `gpt-5.4`（`affe1ccc`，`models` 4/4 绿） |
| **D7（Hub 单一 Stall 权威）** | **已落地并上线** | 修复 `ws.rs` `turn_stall_ms==0` 双发 bug；Hub 按 `last_visible_progress`（`ThinkingDelta` 不重置）经 `NoServerChan` 告警（`474a6421`、`3c4002fd`） |
| **D8（DB 错降级）** | **已落地并上线** | `http.rs` DB 查询错返回 `0` 而非伪造 seq gap（`eafb420c`） |
| **D9（客户端存储与 `sessionLastSeen.ts`）** | **明确策略（Post-2.0 逐步退场）** | 停写旧 `session.*` 缓存、保留 `load_outbox` 读取直至旧 Web 壳整体清退；`sessionLastSeen.ts` 已由 Wasm `read_state` 单一真源承接规则，旧壳退场阶段一并下线 |
| **D10（Wasm 体积预算 ≤3.5MB / 600KB）** | **已达标并锁门禁** | `[profile.wasm-release]` + `wasm-bindgen 0.2.131` + 彻底移除废弃 `BerryCoreWasm`（`da81944f`）：**raw `2.09 MB ≤ 3.5 MB`、gzip `549.8 KiB ≤ 600 KiB`**；`check-wasm-fresh.sh` + `check-wasm-size.sh` 接入 `check.sh`、CI 与 `deploy-web.sh` |
| **D11（0033 回滚口径 + `0036` `call_id`）** | **已落地并上线** | `0036_widen_tool_record_call_id.sql`（`VARCHAR(512)`）已在生产落库（`affe1ccc`）；迁移目录执行只增不改门禁（`check-migration-history.sh` 纳入 CI） |
| **D12（Runner 离线宽限）** | **已落地并上线** | `RUNNER_OFFLINE_MS=60s` + `BERRY_RUNNER_SILENCE_LIMIT_SECS` 文档齐备（`474a6421`、`3c4002fd`；`check-env-docs.sh` 141/141 绿） |
| **D13（W4-5 `seedHistory`）** | **已闭环核验** | `session_ops::forget_seed` 在离线 `forget-native`（`session_ops.rs:267`）与 runner `accepted`（`ws_runner.rs:1287`）双路径清零；`http.rs:699` 注入首轮 `stated.history`；`session_ops` 3/3 绿 |
| **D14–D21 / W5-6（统一事件/通知/会话状态）** | **Stage 1 + Outbox 加固 + 全链路 Ack 已上线** | `542dad84`（`0039_notice_outbox.sql` + `NoticeRecord`/`SessionStatus`）+ `84ff378e`（崩溃 `held` 租约回收 + `0039` 裁剪 + `POST /api/v1/notices/{id}/ack`）+ `0305b19b`（MySQL `notice_ack` 集成测试）+ `97a00df3` / `7f77a77d`（Web `CoreFacade`/`ApiClient`/`SessionStatusPanel` UI 闭环 + `fork_rewind` 8/8 修复） |
| **DEC-A1..A6（原 A1–A6 决策）** | **编号消歧完成** | 宪法机械门禁固定称 **`GATE-A1..A6`**（`check-architecture.sh`，当前全仓 `"overrides": {}` 37/37 清零）；架构决策称 **`DEC-A1..A6`** |
| **§9.1 其余 5 条（离线 202 / 无硬回合上限 / DSH warm / 不做一次性清库 / 告警配额不变）** | **全部在产执行中** | 离线 prompt durable queue 202、DSH warm 池、`ServerChan dailyCap=2` 与 `retention.rs` 增量裁剪均已在生产 Hub `84ff378e` 稳定运行 |
| **孤儿遗留包（W5-2/W5-3 旧 Web 壳退场、W6-7..10、W7 最终观察窗）** | **明确归口（切流后清退池）** | `core-bridge` 已 0 巨石豁免且全量 627/627 Web 套件零红；旧 Web 影子层（`message-window-store` / `sendOutbox`）随切流观察窗到期后一次性下线（owner：Web Core） |

### 证据与治理规则（审计新增）

1. “已落地” = commit + 对应测试命令与结果（可复跑）；“已上线” = 切流记录里的部署 label/时间/主机 + 健康/冒烟收据。缺任一只能写“部分/未验证”。
2. 每次更新在文件头 pin `last verified at <sha>`；`141 份文档` 要么给可复现清单要么删除。
3. 每行必须有单一 owner 与验收命令；无 owner 不得标落地；决策必须有 ledger 行（状态/commit/验证/owner/残留）。
4. 本地三份计划副本应与本仓库 canonical `rust/docs/plans/` 同步或改为指针；当前本地相对链接坏 4/8/6 条。

---

## 2026-12-30 P0/P1/P2 审计整改收据（`c068a1d3`..`563cf7c1`，全部可复跑验证）

| 审计项 | 状态 | Commit | 可复跑验证与线上收据 |
|---|---|---|---|
| **A-01 (P0 S-01)** MCP 网关 fail-open + `bot-tools` 隔离 | **已闭环并上线** | `c068a1d3` | 彻底移除 `x-berry-session-kind`/`x-berry-session-id`/`x-berry-approval-granted` 信任；新增人类专属 `POST /api/v1/mcp/approvals` 服务端审批；MySQL `mcp_gateway` 对抗矩阵 + `auth` 9/9 + `bots` 5/5 + `devices` 3/3 绿；线上探针伪造 `x-berry-approval-granted: true` 返 `-32004 approval_required` |
| **A-02 (P0 S-02) & A-05 (S-07)** 工具外泄/审批/脱敏/NoServerChan | **已闭环并上线** | `29130a35`, `efbc9e9d` | `display_image` 接入 `sensitive_paths` + `cwd`/tmp 围栏；`Notifier::enqueue` 全通道 `redact_secrets`；agent `notify` 切 `Sinks::NoServerChan`；`spawn_peer` Hub 5/h 配额；Claude & Codex auto-allow 与 `berry-mcp` 对齐；`mcp_bridge` 7/7 + `session_tools` 7/7 + `notify` 26/26 + MySQL `session_tools` 3/3 绿 |
| **A-03 (D3/D4)** 有界 drain lease + `--window-override` + `--prod-smoke` | **已闭环并上线** | `40264a2f`, `563cf7c1` + 本提交 | `draining_machines` 改为 3 分钟有界 lease + 到期看门狗自动刷队列（记录 `pitfalls.md` 坑 2.4）；`hub-swap.sh` 支持 `BERRY_HUB_DEPLOY_WINDOW` + `--window-override`；`deploy-hub.sh` 支持 `--prod-smoke`；`machine_build` 3/3 + `selftest.sh` 30/30 绿 |
| **A-04 (D7 / S-06) & D12** 单一 Stall 权威 + 60s 宽限 + `silence_limit` | **已闭环并上线** | `474a6421`, `3c4002fd` | 修掉 `ws.rs` `turn_stall_ms==0` 未关闭默认 180s watcher 的 bug；Hub 追踪 `last_visible_progress`（`ThinkingDelta`/`UsageThinking` 不重置）并走 `NoServerChan` 发停滞告警；`RUNNER_OFFLINE_MS=60s`；`BERRY_RUNNER_SILENCE_LIMIT_SECS` 登记文档；`alerts` 3/3 + `drain_lease_tests` 2/2 + `check-env-docs.sh` 130/130 绿 |
| **A-06 (D10)** Wasm 重建（体积 -61%）+ CI/部署门禁 | **已闭环并上线** | `75f27ca2`, `d3ba534a`, `563cf7c1` | `[profile.wasm-release]` + `wasm-bindgen 0.2.131 --remove-name-section`：**raw `4.80MB → 1.86MB`（1,860,194 B ≤ 3.5 MB）**，**gzip `952KB → 501KB`（501,045 B ≤ 600 KiB）**；`check-wasm-size.sh` 接入 CI 与 `deploy-web.sh`；Web `tsc` + `core-bridge` 17 文件 319/319 绿；线上 Web `20261230-berry-2.0-d3ba` (`assets/index-BI0eYY-u.js`) 已换装 |
| **A-07 (S-10)** Codex argv 脱密 + `logout-all` 吊销会话令牌 | **已闭环并上线** | `efbc9e9d` | Codex `BERRY_SESSION_TOKEN` 改走 `env_vars` + `cmd.env`（`mcp_config_tests` 3/3 断言不入 argv）；`logout-all` 同步吊销命名空间活跃 `session-tools`/`bot-tools` 令牌 |
| **A-08 (S-11)** DR 手册与 `alert.env` 备份 | **已闭环并上线** | `eafb420c` | `nightly-backup.sh` 同步备份 `alert.env`（`0600`，已更新生产 `/opt/berry-rust/scripts/nightly-backup.sh`）；`DR-RUNBOOK.md` 对齐 `backup.sh` 产物名与空主机整机重建清单 |
| **A-09 (0036) & D6** `call_id VARCHAR(512)` + 摘除 `gpt-5.5` | **已闭环并上线** | `affe1ccc` | 生产 MySQL 已打上 `0036_widen_tool_record_call_id.sql`（实查 `call_id varchar(512) NOT NULL PRI`）；`catalog.rs` 默认 Codex 改为 `gpt-5.4`；`tool_records_test` 4/4 + `models` 4/4 绿 |
| **A-14 / A-15 / A-17 & D8** 单调 CAS + SLA timer + 环境变量/文档对齐 | **已闭环并上线** | `eafb420c`, `563cf7c1` + 本提交 | `checkpoints.rs` 单调 `(epoch, through_seq)` CAS（`checkpoint_test` 2/2 绿）；`http.rs` D8 DB 错返 `0`；`hub-sla.py` 加 `--max-live-avg-lag-ms 2000` 并装入生产 `berry-rust-sla.timer`（每 15 分钟）；`rust/README.md` 与 `hub.env.example` 对齐 13 crates / 0036；生产 Hub `20261230-berry-2.0-563c`（sha `bb4c878c087d`，9s 换装），`berry-hub-sla` 绿（`live avg=255ms`，`snapshot?light=1 = 28.8KB`，`telegram.configured=True`） |


## 2026-12-30 后续补漏（A-13 残余 typed payload + Wave 5 类型合并，本线 48536b）

| 项 | 落地内容 | 验收 |
|---|---|---|
| **Audit A-13 残余 · typed usage payloads** | `usage.round_summary.summary` 改为 `UsageRoundSummaryRecord`（按 CLI 实际线形：snake_case 键、`modelUsage` 对象、`result_index`/`permission_denials`/`subagent_stats`/`safety_stops`，未知字段进 `extra`，缺字段不写 null）；`usage.rate_limit.info` 改为 `RateLimitRecord`（`RateLimitRecord::from_json` 宽容读取：装不下 typed 字段的负载原样留在 `extra`）；Claude result 在 `adapters/claude/parse/summary.rs` 构造（`parse.rs` 棘轮 2388 → 2376），Codex 直接返回记录，ACP 与 Claude 诊断走 `from_json`；store/client-core 序列化回 `Value` 视图字段（线形不变）；schema 重生成；wasm pkg 按当前 tip 重建（指纹随提交） | `5ac7405b`：`cargo test -p berry-protocol`（wire_evolution 新用例：旧存储 JSON 往返、装不下 typed 字段的负载原样保留；schema test 校验两个字模型字段）、`-p berry-runner --test claude_parse --test codex_polish --lib diag`、`-p berry-store --test projection_test`、`-p berry-hub --test machine_build`、`-p berry-client-core -p berry-domain -p berry-testkit -p berry-client-wasm` 绿；`check-wasm-fresh.sh` / `check-wasm-size.sh` 绿；门禁步骤 0–5（含 4c wasm）过 |
| **Wave 5 · `CommutativeTurnEndReading` 类型合并** | runner 的 `TurnEndReading` 即 `berry_domain::CommutativeTurnEndReading`（枚举 `Nothing`/`Spoke`/`Text`/`Thinking{characters}`/`Tool{name,failed,kind}`，`observe` 顺序无关、`mark_runner_spoke`、`ends_on_a_wait`、`needs_silent_end_notice`），domain 旧布尔结构删除；runner `turn_notices` 改为 re-export，`turn_end_notice` 与 turn 循环不变 | `dbb7c2aa`：`cargo test -p berry-domain`、`cargo test -p berry-runner --lib -- turn_notices`（六排列 + 等待人的工具 Question/SwitchMode）绿 |

注：本批改动在 `d5b6a175` 上跑过完整 `check.sh`：152 个测试目标 150 过；红的 2 个是负载相关（本机同时在跑别的线的编译/门禁，测试 MySQL 容器 1GB 内存上限下全新库迁 36 个迁移约 24 秒）：`berry-e2e` 7 条 `hub did not become healthy after 30s`、`berry-hub::hub::prompt_routing` 断线清理（DB 已标 offline 到注册表摘除之间）的 409 竞态——单独跑均过（e2e 单条 30.28s 擦线过、prompt_routing 有改动 4/4 过与清 tip 4/4 过），与本批无交集。之后 rebase 到 `b5b78900` 合入，受影响各 crate 的测试重跑绿。

---

## 2026-12-30 全仓巨石清零 + 收尾闭环收据（`88e95927`..`42f72f8a`+）

| 项目 | 终态 | Commits | 可复跑验证与线上收据 |
|---|---|---|---|
| **A-16 全仓巨石棘轮清零（37 / 37 永久除名）** | **100% 闭环（`"overrides": {}`）** | `88e95927`, `19361061`, `45e6a5b0`, `f498a687`, `a6f0c332`, `3fa49688`, `8ed97299`, `42f72f8a` | **`rust/scripts/architecture-limits.json` 彻底清空为 `"overrides": {}`**——全部 **13 个 Rust Crate 共 23 项**（`berry-hub`/`berry-store`/`berry-importer`/`berry-runner`/`berry-protocol`/`berry-client-core`）+ 全部 **Web TypeScript/React 共 14 项**（含 `api/client.ts`、`message-window-store.ts`、`core-bridge/*`、`HappyComposer`/`SessionChat`/`NewSession`/`HappyThread`/`SessionList`）100% 跌破默认 1,500 行 A3 红线；`cargo check --locked --workspace --all-targets` 0 warning、`web tsc --noEmit` 0 error、`check-architecture.sh`（A1–A6）全绿 |
| **T0-6 / D13 (`W4-5 seedHistory`)** | **已核验闭环** | `session_ops.rs`, `ws_runner.rs`, `http.rs` | `session_ops::forget_seed` 在离线 `forget-native`（`session_ops.rs:267`）与 runner `accepted` 确认（`ws_runner.rs:1287`）双路径清零 `seedHistory`，`http.rs:699` 注入首轮 `stated.history`；`cargo test -p berry-hub --lib session_ops` 绿 |
| **W5-6 统一事件/通知/状态 Stage 1 & 生产迁移 `0039`** | **Stage 1 已上线** | `542dad84`, `3fa49688` | 生产 Hub 已部署 `20261230-berry-2.0-3fa49688`（sha `89648540f225`，10s 换装），落库 **`0039_notice_outbox.sql`**，API 冒烟 7/7 绿，`berry-rust-sla.service` 实测 `OK: Berry 2.0 Hub SLA check passed`（`/snapshot?light=1` = 31.0 KB ≤ 50 KB） |
| **Track 3-B 内嵌 Rust 模型网关** | **已合入并随 Runner 发布** | `116a3571`, `14d84cb9`, `9110fd27`, `35554256` | Anthropic/OpenAI/Gemini 协议转换 + `anthropic-beta` 透传 + Gemini tool schema 规范化与原生流错误保留；经 `deploy-runner.sh --upgrade-mode idle` 上架生产中枢并空闲换装 |
| **Web 全量单测零红（修 `SessionChat.dsh-fork.test.tsx` + 图标真源）** | **100% 全绿** | `a1f13d46` | 为 jsdom 视口补齐 `clientHeight = 800` 与 `setModelReasoningEffort` mock，`SessionChat.dsh-fork.test.tsx` **11/11 PASS**；`bun run gen:icons` 同步 107 icons / 274 shapes 到 `berry-icons.json` 与 Android `BerryIcons.kt`（`designIcons.test.ts` **9/9 PASS**），全量 Web Vitest **626 / 626 文件 · 8,091 用例零失败** |
| **Wave 5 `BerryCoreWasm` 清退 + D10 Wasm 瘦身** | **已闭环并上线** | `da81944f` | 移除零调用方的 `BerryCoreWasm` / `loadBerryCore` / `createWasmCoreHandle` / `FakeCoreHandle`（净删 `-1,003` 行），浏览器 Wasm 收敛为唯一入口 `BerryClientWasm`；`build-wasm-pkg.sh --verify` 4/4 逐字节一致：**raw `2,197KB → 2,097KB`（-100 KB）**、**gzip `592.9KB → 563.0KB`（549.8 KiB ≤ 600 KiB，-30 KB）**；生产 Web 已上线 |
| **W5-6 `notice_outbox` 生产加固 + 人类确认全链路** | **已闭环并上线** | `84ff378e`, `0305b19b` + 本提交 | `Store::reclaim_stale_held_notice_outbox` 启动与 5m 租约回收防换装孤儿行；`retention.rs` 裁剪终态 `notice_outbox`/`notification_deliveries`/`notice_acks`；人类专属 `POST /api/v1/notices/{id}/ack`（`refuse_tool_tokens`）+ Web `facadeRoutes`/`ApiClient.ackNotice` 贯通；MySQL `notice_outbox_test` + `notice_ack` 全绿；生产 Hub `20261230-berry-2.0-84ff378e` 已上线 |
| **13-Crate Clippy `-D warnings` 全零警告 + CI 永久锁定** | **已闭环并入 CI** | `0305b19b`, `97a00df3` | 清零全部 72 条工作区 clippy 告警，`cargo clippy --locked --workspace --all-targets -- -D warnings` **0 warning**；`.github/workflows/rust-check.yml` 永久启用 `BERRY_CHECK_STRICT_CLIPPY: "1"` |
| **A-14 读一致性 & 分页重建 + L-09 分类限流** | **已闭环并上线** | `e2b6e91f`, `3e0f90fa`, `0546b10e` | ① `rebuild_session_state` 500 行分页 + 同事务 `SessionCheckpoint`（`fold_delta` 进生产，MySQL `checkpoint_test` 3/3 绿）；② `http_guard` `Read/Write/Upload` 独立限流桶（5/5 绿）；③ `GET /snapshot` 收进单一 InnoDB `REPEATABLE READ` 事务（`snapshot_consistency_test` 1/1 + `hub` 30/30 绿）；④ `GET /timeline` 零读路径同步写（`timeline` 5/5 绿）；生产 Hub `0546b10e` 已上线 |
| **A-07 生产 nginx `?token=` 日志脱敏与历史清扫** | **已闭环并上线** | `83c87cb9` + `121.205.88.108` 全量清扫 | 生产 `/etc/nginx/nginx.conf` + `20-berry-ucyy.conf` 实装 `$berry_redacted_request` 映射与 `main` 日志格式，清扫全部 28 个在役/轮转/`.gz` nginx 日志共 **62,214 条**历史明文 `token=`；实测探针 `GET /health?token=REDACTED`、`remaining_unredacted_tokens = 0`；模板归档 `rust/deploy/nginx/01-berry-log-redact.conf` |
| **GitHub Actions 双工作流（`Architecture` + `Rust stack`）100% 转绿** | **CI 实证全绿** | `6eb07ca9`, `69bc485e`, `d42e60a9`, `f035ecd5` | 清零全部 42 条 RFC-001 Web 循环依赖（`383 < 388` 基线，净减少 5 条）+ 修复 Rust 1.101 严格 Clippy 全部 4 处新增 lint + 移除 `berry-mcp` 冗余依赖 `berry-protocol`；GitHub Actions **`Architecture`** 与 **`Rust stack`**（`main` & `rust-rewrite`，含 MySQL 8.0 全套集成测试与 627/627 Web 套件）持续全绿 |
| **W5-6 `notification_state` 冷却防风暴 + L-14 RustSec 零 CVE 零 `unsafe-libyaml`** | **已闭环并上线** | `3100e504`, `3e4e89fd`, `77e71cee` | ① 接通 `0039` 第四张表 `notification_state`（`Store::check_and_record_notice_cooldown` + `notice_planner` 按 `dedupe.window_ms` 抑制风暴 + `retention.rs` 裁剪，MySQL `notice_outbox_test` 绿，生产 Hub `3100e504` 已上线）；② 修复 CI `rustsec/audit-check@v2` `working-directory: rust` + `checks: write`，升级 `rusqlite 0.32.1 → 0.41.1`（`libsqlite3-sys 0.39.1` / SQLite 3.54.1）根除 `CVE-2026-119375`（`RUSTSEC-2026-0459`），移除 `serde_yaml`/`unsafe-libyaml`（`RUSTSEC-2024-0449`）；CI `52730006848` 实测 446 个依赖 **`0 vulnerabilities`** |
