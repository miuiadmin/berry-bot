# Berry 2.0 架构计划 · 统一事件、通知与会话状态（2026-12-30）

> **定位：Berry 2.0 架构计划的统一事件/状态变化核心增量篇（工作包 `W5-6` / `Wave 2.5`）。**
> 本文件把「统一事件、统一通知、统一会话状态」的研究结论与落地方案一次写全：模型报错与 504/限流、模型切换 from→to、上下文压缩/过长/爆炸、title change、智能体异常/退出、后台任务/子代理/工作流/目标/任务状态，以及顶部会话状态面板与底部状态栏的收口。
> 关联：[`berry-2.0-rust-redesign.md`](berry-2.0-rust-redesign.md)（内核重做总纲）、[`berry-2.0-architecture-plan.md`](berry-2.0-architecture-plan.md)（W0–W7 现役清单与 D1–D13）、[`berry-2.0-master-backlog.md`](berry-2.0-master-backlog.md)（唯一总账）、[`../protocol-v1.md`](../protocol-v1.md)、[`../architecture-constitution.md`](../architecture-constitution.md)、[`../architecture.md`](../architecture.md)、[`../pitfalls.md`](../pitfalls.md)。

**研究/验证快照**：`563cf7c1`（2026-12-30；域对抗验证锚点 `d3ba534a`；原审计锚点 `06490205`）。文档落笔时仓库 HEAD 已推进到 `fed1aa1f` 之后且并行线有未提交的 `model_catalog*`/`relay`/`model_launch` 改动；**本文件所有行号均属研究快照，实施前必须用当前 tip 重新取证/重锚**。
**状态**：`计划`（未实施）。研究结论为静态确认 + 外部产物核对：Claude Code 2.1.358 二进制、DSH 0.3.0-rc.5 安装包源码、Codex v2 app-server JSON Schema、Pi 适配器源码、旧 TS 参考实现。未跑构建/测试，未访问生产；阈值/文案/默认值中标注「待拍板 / 推荐」的条目见 §8。

---

## 0. 目标、原则与非目标

### 0.1 目标

1. **统一事件事实**：所有用户可见的状态变化都必须能从 `BerryEvent` 日志重建；补全模型切换、模型错误、压缩、限流、上下文、标题、智能体异常/退出、后台任务/子代理/工作流/目标/任务等语义。
2. **统一通知派生**：类型化事件是唯一持久事实；`berry-domain` 从任意来源事件派生统一 **`NoticeRecord`**；`notice_codes` 注册表是文案/严重级/通道/去重/生命周期/敏感级的唯一元数据源；**单一 `NotificationPlanner` + 事务性 outbox/投递/ack 账本**取代今天分散的 `notify.rs` / `push.rs` / `alerts.rs` / 老 Web toast。
3. **统一会话状态**：从同一事件流派生统一 **`SessionStatus`**（活动阶段 + 后台任务/子代理/工作流/目标/任务/等待/活跃通知），顶部「会话状态」面板、会话列表 spinner/tooltip、移动端与通知共用同一口径。
4. **模型切换必须说清 from→to**：手动切换、provider 原生 reroute/fallback、计划期 spawn fallback、拒绝切换全部产出 `session.model.changed`；错误驱动的切换在错误通知上写清「A 失败（HTTP 状态/错误类）→ 已切到 B」。
5. **可回滚、加法演进**：协议 v1 只增不改；旧客户端解为 `Unknown`/忽略新字段；新表只增不删；默认行为可用开关 shadow/关闭。

### 0.2 架构原则（不可违背）

- **P1 一个事实一个真源**：`BerryEvent` 是事实；`NoticeRecord`、`SessionStatus`、时间线行、未读、聚合计数都从它派生；**禁止**为「N 个后台任务运行中」这类聚合状态另写事件，也禁止把 `Notice` 当第二套状态存储。
- **P2 注册表是唯一元数据源**：一个通知码的 family/topic/severity/生命周期/是否进转录/通道/去重/i18n/敏感级/来源事件只在 `berry-protocol::notice_codes` 定义；适配器/处理器不得再按事件类型硬编码匹配或硬编码英文/中文。
- **P3 状态变化必须进事件日志**：手动切模型、手动改标题、智能体退出、压缩失败、限流、504 等不得只改 DB 或只回 HTTP 响应；控制面元数据表（如会话任务/设置）可以保留，但用户可见状态变化要有事件。
- **P4 稳定 ID 与因果链**：所有派生与通知按 `noticeId`/`errorChainId`/`switchId` 等稳定键合并；禁止按 message 文本指纹折叠（会合并不同模型的 504 / 两次不同的切换）。
- **P5 结构化优先**：错误分类先看 HTTP 状态 / 原生枚举 code / relay reasonCode，再看边界清楚的文本兜底；禁止子串吞并（504 不能落成 `provider_error` 或 `context_length`）。
- **P6 对外文案铁律**：站内公告/通知/push/webhook/TG 只讲模型显示名、错误类、状态码、分组与体验差异；**绝不暴露上游源头/渠道/号池/内部 sourceId/gateway 标识**。`ModelRefRecord` 内部分字段与公开投影分开，模板只取公开字段。
- **P7 加法演进 + 能力位**：wire v1；新 payload 老端 `Unknown`；新字段 `#[serde(default)]`；新枚举 `#[serde(other)]`；新通道能力以 `capabilities` 协商；灰度先 shadow 再开。
- **P8 Replay 不重复打扰**：断线补发/重放只更新投影/未读，不重复推送；但必须按**显式 replay 标记 / 补发水位**判定，**不能**用 `Origin::Replay` 一刀切（它会覆盖重连窗口内的实时事件）。
- **P9 异步投递不阻塞 ingest**：事件事务内只写 outbox 行；网络发送由 worker 做，重试/退避/死信/状态可查；ingest 热路径不做网络 await。
- **P10 每个场景有端到端验收**：事件 → 派生 → 时间线/状态 → 通知 → 推送文本 → 客户端显示，用 golden + 真实夹具钉住；不得以「类型加了/状态占了」当作完成。

### 0.3 非目标

- 不把所有事件替换成一个 `notice` 事件（会破坏旧客户端、丢掉 turn phase / typed 语义）。
- 不新增持久化 `session.status.changed` 事件：聚合状态是纯派生；实时推送如需派生帧，用**非持久化**的 WS/SSE 帧或客户端按事件重算。
- 不重建旧 TS 同步引擎、不在旧 Web 壳上叠加新业务规则。
- 不在此计划内实现「Berry 自己按 504/429/上下文溢出自动切换模型」的运行时策略（是否要做待拍板 U-D5/S-D?；先做事件与展示，留出 `error_fallback` cause 与 `triggerErrorId` 字段）。
- 不新建前端壳；Android/iOS 仍暂停，但协议 `SessionView.status` 直接为移动端预留同一读模型。
- 不在仓库文档中出现任何凭据、内网主机、号池/渠道内部信息。

---

## 1. 研究结论摘要

1. **事件层已有基础，但不够统一**：`BerryEvent` 已有约 75 个 typed payload，覆盖 turn/error/config/title/compaction/rate-limit/notice/permission/question/background/subagent/workflow/goal/plan，但存在三类问题：
   - **状态变化缺失或无声**：手动切模型、`PATCH` 模型/标题、spawn fallback、智能体退出、request 失败等只改 DB/HTTP 响应或不发事件；
   - **字段不保真**：`ErrorRecord` 无 model/provider/chain/status 分类；`EventSource.model` 仅 Claude 少数 delta 有、`with_provider` 零调用；DSH status 字段读错；compaction 触发词漂移、DSH 字段丢弃；`UsageRateLimit{info: Value}` 裸 JSON；
   - **通知无统一模型**：五个出口（转录行、toast、Web Push、webhook/TG/ServerChan、hub alerts）各写一套匹配/去重/文案，无 outbox、无投递账本、无持久去重；`error.occurred` 不触发外发，push 只剩一句 `"Model error"`。
2. **「会话状态」派生分裂**：后台任务/子代理/工作流/目标/任务状态在 store projection、client-core、web core-bridge legacy 投影、`SessionStatusPanel` 四处各算一遍；顶部面板从聊天工具块正则反推；底部 `StatusBar` 重复显示「N 个后台任务运行中」；计数把 waiting/blocked 和 subagent/workflow 镜像也算作运行中。
3. **目标架构**：
   - 事件事实层（`BerryEvent`）→ `berry-domain` 纯派生 → 两个读模型：**`NoticeRecord`**（通知/时间线/未读/外发）与 **`SessionStatus`**（顶部状态/列表指示/活跃通知/阶段）；
   - 注册表 `notice_codes` 统管通知码元数据；
   - 单一 `NotificationPlanner` + 事务性 outbox/delivery/ack；
   - 全部界面从同一 `NoticeRecord` / `SessionStatus` 取数。
4. **用户点名的场景都能落到唯一语义**：
   - 模型切换：`session.model.changed{ModelTransitionRecord}` → `model.route.changed`，文案 `Model switched from {from} to {to} ({reason})`；错误联动：`Model {from} failed: {errorKind} (HTTP {status}) — switched from {from} to {to}`。
   - 504：`gateway_timeout`（HTTP 504 / relay reasonCode / DSH HTTP_504 / 文本兜底）→ `model.error` 行内重试 → 终态行 + push。
   - 限流：typed `RateLimitRecord` → `model.rate_limited` 窗口生命周期（warning→exhausted→resolved）。
   - 压缩/过长/爆炸：`CompactionTrigger` 归一 + 四个 compaction payload 补字段 → `context.compaction`；`context_length` → `context.too_long`；`usage.updated` 派生 `context.overflow`（阈值可配）。
   - 标题：`session.title.changed` 补 previousTitle/actor/reason/cleared/applied/locked；所有写路径统一锁语义。
   - 智能体异常/退出：`agent.status.changed` + `ErrorRecord{agent_exited/agent_abnormal/agent_blocked/...}` + exitCode/signal/stderrTail；`turn.ended` 带 errorId/errorKind/exit。
   - 后台任务：「N 个后台任务运行中」**不是事件**，是 `SessionStatus.summary.background_running`；单任务生命周期仍在 `background.*`；只在顶部会话状态面板显示计数，底部 `StatusBar` 去掉；子代理/工作流从镜像去重、各自显示；`background.attention`/失败/异常丢失去注册表与 planner。
5. **独立完整性批评已纳入**（原 56 findings 验证 0 refuted，但指出：原生/移动 push 与 UI 缺失、队列/phase/任务/后台/peer 状态缺失、对外文案铁律冲突、各域 schema 不一致、replay 一刀切风险、阈值无依据、基线漂移）。本计划在 §4.5/§4.8/§5.10/§6.3/§7.4 补入：SessionStatus、移动端读模型、NoticeCode 公开投影、正确 replay 边界、阈值标为可配 + 待拍板、基线重锚要求。

---

## 2. 研究基线与局限

- **域报告**（全部为本地研究产物，不入库）：event taxonomy、notify pipeline、model switch/errors、unified architecture 及各自对抗验证；共 56 条发现 → 验证 0 条推翻、约 31 条确认、约 24 条修正（多为行号/表述修正），1 条确认-as-proposal。
- **外部产物核对**：Claude Code 2.1.358 二进制 help/strings；DSH 0.3.0-rc.5 安装源码（`dsh-llm`、`dsh-compaction`、`streamer.mjs`）；Codex v2 app-server JSON schema；Pi 适配器源码；旧 TS `cli/`、`hub/`、`web/` 作为 parity 参照。
- **局限（必须在实施前复查）**：
  1. 无构建、无 `cargo test`、无真实运行时抓包；Claude 2.1.358 的 504/限流帧仅有 strings 依据，实施前需真实夹具；
  2. Codex schema 的「0.180」是元数据，以 `/tmp/codex-schema` 内容为准；
  3. DSH `model/selection`/`compaction_update` 行为未跑活；
  4. 行号随 HEAD 漂移；研究快照 `563cf7c1` 之后已有 20+ 提交，并行线 `model_catalog/relay/model_launch` 未提交改动可能已部分实现 access/reach 等修复；
  5. 生产通知配置（哪些 sink 开启、VAPID 订阅数）未访问；默认策略来自代码；
  6. 阈值（80/95/100%、40pp/50% 跳变）无生产数据支撑，标为**可配默认 + 待拍板**；
  7. 旧 TS NotificationHub 的状态机（claimed-done warning、bridge/retry、supersede、watermark、rehydrate）只作参照，未整体搬入；本计划只承诺 `NoticeRecord` + planner/outbox 的核心部分；
  8. 队列/投递/阶段/任务/peer/定时任务状态在本文件只纳入 `SessionStatus` 的字段与来源约定，不重写 §4 的 Prompt/Turn/Queue 状态机。

---

## 3. 现状与缺口（研究快照 `563cf7c1`，静态确认）

> 所有 `file:line` 均为快照行号；实施前以符号名/函数名重查。本章是缺口清单（UE-xx / SS-xx），§4 给出对应设计。

### 3.1 事件信封与 payload 地形

`BerryEvent`（`berry-protocol/src/event.rs:114-142`）：`schemaVersion(v1), eventId, sessionId, turnId?, epoch?, seq?, timestamp, sourceSeq?, ingestedAt?, source: EventSource, parentEventId?, correlationId?, channel, origin?, payload: BerryEventPayload`。

`EventSource`（`event.rs:72-105`）：`kind, agent, backend, nativeSessionId, nativeTurnId, nativeItemId, agentId, parentAgentId, producerKind, attempt, nativeType, model, provider, phase`。

关键 payload 现状：

| Payload | 现状/缺口 |
|---|---|
| `turn.started/updated/ended`（`event.rs:195-224`） | `turn.started` 带 model；`turn.ended` 无 errorId/errorKind/exit；`turn.updated` 仅 status/data |
| `session.config.changed`（`:238`） | `SessionConfigRecord`（`records.rs:1241-1278`）有 `previous_model?/reason?/extra`；manual 切换完全不发 |
| `session.title.changed`（`:244`） | 仅 `{title}`；无 previous/actor/locked/applied |
| `usage.rate_limit`（`:443`） | `info: Value` 裸 JSON（`RateLimitRecord` 已存在 `records.rs:1200-1235` 但未作为 payload 类型） |
| `error.occurred/retry/resolved`（`:457-473`） | `ErrorRecord`（`records.rs:1158-1194`）无 model/provider/chain/status 分类规范；`error.retry` 的 `error?` 可缺；`error.resolved` 可缺 error_id |
| `notice`（`:475-499`） | `severity/title/description/message/code/source/data/in_transcript` 全可选；`code` 自由字符串；`data: Value` 无限定 |
| `context.compaction.started/summary/completed/failed`（`:503-535`） | trigger 用语漂移；failed 只有 `error: String`；无 tokens/window/model/duration 归一 |
| `background.*`（`:430-446`） | 六类事件齐全，但记录缺 `cwd`、`needs_user_action` 终态不清、镜像重复、`promoted` lost 被当真丢失 |
| `subagent.*`（`:403-411`）、`workflow.*`（`:414-428`）、`goal.*`、`plan.*` | 事件齐全，但与 background 镜像/status 面板存在两套来源；字段子集不一致 |
| `session.tasks.changed`（`:636-644`） | 定时/计划任务只有 refetch 提示；无 typed task record 摘要 |
| `prompt.wait_changed`（`:647-654`） | 等待状态存在，但未进统一 `SessionStatus` |
| `Unknown`（`:646-651`） | `#[serde(other)]` 单元变体，raw payload 丢失 |

`event_class::CONTENT_EVENT_TYPES`（`event_class.rs:11-33`）21 项：`message.settled, notice, command.completed, artifact.image/diff, error.occurred, 4×compaction, plan.*, goal.*, permission.*, question.*`。`notice` 不论 `inTranscript` 都算内容；`permission.resolved/cancelled`、`question.resolved/cancelled` 也算；与时间线/未读不一致。`berry-domain::fold_delta` 无生产调用方（仅 testkit/测试），`OutboxIntent` 仅 4 变体且无消费者；`DomainEffect::AppendNotice` 只带 event_id/code/in_transcript。

### 3.2 适配器映射漂移（Claude / Codex / DSH / Pi）

| 维度 | Claude | Codex | DSH（ACP + bridge） | Pi |
|---|---|---|---|---|
| 错误 id | `claude-api-error-{turn}` / `claude-api-retry-{turn}` / `claude-result-error-{turn}` | `codex-error-{turn}` | `dsh-retry-*` / `dsh-turn-error-{turn}` | `pi-error-{turn}` / `err-{turn}` |
| `origin` 语义 | `api_error_type` | `codexErrorInfo` 变体 | retry 时是 provider，turn-end 时是 DSH code | 无 |
| `http_status_code` | `api_error_status` 有采集但未传给分类器 | 有采集但分类器在填 status 之前调用 | **永远 None**：bridge 读 `failure.statusCode`，DSH 发的是 `failure.status` | 无 |
| `retryable` | kind-based | retry/terminal | `unwrap_or(true)` | `true` |
| `source` | 错误/notice 路径为 None | None | None | None |
| `EventSource.model` | 仅 message/thinking delta | 从不 | 从不 | 从不 |
| `with_provider` | 零调用（全仓） | 零调用 | 零调用 | 零调用 |
| compaction trigger | `threshold` / `auto` / `micro` | `None` | 非 manual 全 `auto`（丢掉 `pressure`/`context-overflow`） | `threshold` |
| Notice `code` | 混合 | 临时/`method.replace('/','_')` | `None` | `None` |
| warm-idle 错误 | 被 non-durable 过滤丢 | 丢 | 丢 | 丢 |

关键保真缺口（逐项，见 UE 表）：
- Claude：`system/init` 不更新 `state.model`；`<synthetic>` 可能被持久化为 `native_info.model`；`api_error_code`/`api_error_origin`/`api_error_params` 被忽略；`--fallback-model` 从未传递（2.1.358 `--help` 确认有），顶层 `warning` 与 `model_fallback`/`model_refusal_fallback`/`model_consent_fallback` subtype 落入 `_` 分支；`api_retry` 只读 `attempt`，二进制有 `retryAttempt/retryWaitMs/waitedMs`；上下文超长文案漏 `input length and max_tokens exceed context limit`、`too many total text bytes`、`input is too long for requested model`、`request_too_large`、`conversation too long`。
- Codex：`codex_error_record`（`codex/mod.rs:290-331`）先 `classify_error_kind`（`:297`）后填 `http_status_code`（`:319`）/`origin`（`:320`）；`apiKeySpendLimitExceeded`、`projectSpendLimitExceeded`、`organizationSpendLimitExceeded`、`gatewaySpendLimitExceeded`、`sessionBudgetExceeded`、`modelNotFound`、`badRequest`、`internalServerError`、`flexUnavailable`、`policyCapacityUnavailable`、`cyberPolicy`、`bioPolicy`、`tooManyDenials`、`inferenceHookDenied`、`misalignmentPolicyViolation`、`sandboxError`、`threadRollbackFailed` 等全落 `provider_error`；`model/rerouted`（`:2998-3031`）只产出 `SessionConfigChanged{previous_model, reason:"rerouted"}` + `Notice{code:"model_rerouted", message: raw reason, inTranscript:None}`，不传播 turnId；旧 TS 文案本来是 `Codex rerouted the model from {from} to {to} ({reason})`（`cli/src/codex/codexRemoteLauncher.ts:3035-3044`）；`thread/settings/updated` 不带 `previous_model` 且不更新 `state.model`；`thread/name/updated` 丢 nullable/clear；compaction 只有 id；`codex_plan.rs` 忽略 `Purpose/modelSourceId/reach/fallback`；`build_codex_injection` 返回 None 时 `thread/start.model` 直接用 `ctx.model`（可能是 `src_<id>:<model>` 选择器字符串）。
- DSH：`streamer.mjs:700-715` 读 `failure.statusCode`/`failure.retryable`，真实 `LlmFailure` 是 `{message, code, status?, providerRetryAfterMs?, requestId?}`（`dsh-llm/src/types.ts:48-66`）；`turn/end`（`streamer.mjs:674-692`）丢弃 `status/providerRetryAfterMs/requestId`；`LLM_FAILURE_CODES`（`dsh-llm/src/error.ts:15-83`）`AUTH/INVALID_CREDENTIAL/QUOTA/RATE_LIMIT/CONTEXT_WINDOW_EXCEEDED/INVALID_REQUEST/UNKNOWN_MODEL/MODEL_UNSUPPORTED/MODEL_SWITCH_COMPACTION_FAILED/EMPTY_RESPONSE/STREAM_CLOSED/TRANSPORT/SERVER/HTTP_504` 未映射；`turn/end blocked` → failed 但**无 ErrorOccurred**；`interrupted` → cancelled；`llm/retry` → `ErrorRetry` + 一条无 code 的文本 `Notice`（双报）；`model/selection` 与注入的 `[model changed: ...]` 被丢；`set_config_option`/`set_model` 成功无事件、失败只有无 code notice；compaction summary 的 `model/provider/usage/maxTokens/shadowedRange/shadowedSeqs/sourceCommandId` 被丢弃（`dsh_bridges.rs:1234-1247` 解析了 sourceCommandId 但未用），`tokens_after` 永远 None；`compaction/prune` 未桥接；通用 ACP 错误 id 是常量 `acp-error-{agent_name}`；`turn/end MODEL_SWITCH_COMPACTION_FAILED` 未被映射为 `context_length`。
- Pi：终端错误硬编码 `provider_error`；无 code 无 status；compaction trigger 固定 `threshold`；错误文本未做上下文超长归一。
- 共同：四个 adapter 的进程退出/EOF 路径都不捕获 exit code/signal/stderr tail；`emit_error` 全硬编码 `provider_error` 且 `source: None`；warm-idle `durable_while_idle` 排除 `error.*`/`turn.*`、`kit/adapter.rs:397-414` pending cap 256 会丢非持久事件（含 error）。

### 3.3 Hub / Relay / 模型目录路径

- **手动切模型**：`POST /api/v1/sessions/{id}/model` → `set_session_model`（`model_catalog_http.rs:776-990`）校验 `Purpose::Switch` 计划、更新 `sessions.model` + `metadata.modelSourceId`（`:879-930`）、向在线 runner 推 `hub.command.session_config`（`:935-968`）、返回 `FallbackView`（`:970-989`）——**不发任何事件、不通知、不更新列表**。runner `ws.rs:1770-1898` → `commands.rs:589-596` 只存 `runtime.model`。
- **`PATCH /api/v1/sessions/{id}`**：直接 `UPDATE sessions SET model = ?`（`http.rs:993-1000`），无目录校验、无 `modelSourceId`、无 runner 命令、无事件（仅调用 `list_changes::note` `:1106`）；`PATCH title` 直接写库、注释明确「no event」（`:960-975`）。
- **Spawn fallback**：`session_launch`（`model_catalog.rs:1703-1740`）调用 `plan_for(Purpose::Spawn)` 返回 `(launch, relay)`，但 `plan.fallback`/`fallback_reason`/`target_unavailable`（`plan.rs:62-78, 441-515, 1112-1119, 1394`）被丢弃；`PromptSession`（`protocol.rs:767-811`）无 transition 字段；DSH `ModelLaunchPlan.model = None`（`plan.rs:1337-1344`），ACP 发送 stale `ctx.model`；Claude fallback 用 `launch.claude.model` 但随后 `system/init` 覆盖 `sessions.model`（`store/events.rs:341-364, 442-455`）。
- **旧 metadata 侧信道**：Rust 侧零写入者：`modelFallback`、`modelPlanStale`、`lastModelError`、`modelErrorAcknowledged`、`bridgeModelError`（by grep）。旧 Web 仍在读：`SessionChat.tsx:2741/2758`、`SessionRowSummary.tsx:219-346`、`ModelErrorBanner.tsx:5-149`、`ModelFallbackNotice.tsx:28-153`；`POST /model-error/bridge` 在 core 模式返回 `{ok:false}`（`routes-degrade.ts:214-219`），`acknowledge` 写死字段（`routes-session-ops.ts:621-629`）——死代码。
- **Relay**：`relay.rs` 零 `BerryEvent`，`CallRecord::finish` 仅写 `model_call_audit`（`:398-466`）；本地 429 `rate-limit-anonymous|address|session`（`:819-891`）；超时 502/504 带 `reasonCode` `gateway-first-byte-timeout`/`gateway-stream-idle-timeout`/`hub-time-limit`（`:1234-1263, 1560, 1856, 1956`）；`error_response` 写 `reasonCode`（`:337-369`）；`relay.rs:1102-1141` 中 `send_direct` 返回 `Err`（含首字节超时，请求可能已被上游收到）仍落入 `open_via_machine` 重发，与注释矛盾；`/api/v1/model-catalog/calls` owner-only 且只按 `machineId` 过滤（`model_catalog_http.rs:46, 143-159`；`store/relay.rs:174-229`）；`model_unavailable` 409、`model_relay_unavailable`、`runner_unavailable`、`agent_unsupported` 只回 REST 响应。
- **Refusals**：`model_unavailable` 409 with details（`model_catalog_http.rs:866-873`）、`model_relay_unavailable`（`http.rs:2853`）、`runner_unavailable`、`agent_unsupported`（`:2878, 2897, 2910, 2919`）均无事件。

### 3.4 通知、时间线、读模型与客户端表面

| 表面 | 现状 | 关键位置 |
|---|---|---|
| Timeline 行 | 只渲染 message/toolCall/toolResult/reasoning/`notice{inTranscript:true}`；notice 行丢 `code/source/data/description`；无 error/compaction/route/stall/background 历史 | `timeline.rs:92-140, 326, 335, 488, 622-655` |
| Unread/content | 按 `CONTENT_EVENT_TYPES` 类型判断：`notice` 一律、4×compaction、permission/question resolved/cancelled 都算；与 timeline 行不一致 | `event_class.rs:11-33`；`store/events.rs:325-327, 435-441, 658-676`；`http.rs:717-741` |
| Snapshot/投影 | errors/notices/compactions 各 cap 50；`NoticeEntry` 缺 `inTranscript/code/source`；error 指纹忽略 model/status；`push_notice` 按 severity/title/description/message 去重并保留旧 code/data；`same_error_fingerprint` 忽略 status/origin/attempt/model | `projection.rs:30-32, 153-175, 1272-1326, 1372-1396` |
| Client core | `NoticeItem` 丢 `in_transcript`；notices 无上限；snapshot 直接覆盖数组；`background` HashMap 不清理终态；`StateChange` 无统一状态更新 | `client-core/src/state.rs:402-424, 1443-1473, 2294-2314`；`snapshot_state.rs:388-395` |
| 旧 Web bridge | errors 单槽 `error:current`；compaction 合成；notices 非 inTranscript 即 toast；`handleTitleChanged` 忽略 `applied/locked`；忽略 `previousModel/reason`；`handleBackgroundEvent` 只重算 legacy count + 硬编码英文 toast | `events.ts:1023-1036, 1119-1144, 1210-1381, 1520-1581, 1618-1736` |
| Web Push | 仅 permission/question/ready/turn-ended/error.occurred；error 标题仅 5 kind 有映射，其余 `"Model error"`；body `"{agent} — {name}"`；内存 60s dedupe；可见性为 namespace 级（非 session）；SSE 从不注册可见性；push 未脱敏 | `push.rs:103-107, 213-222, 276-317, 361-369, 424-449, 780-820`；`ws_client.rs:108-110, 213-218`；`http.rs:3474-3510` |
| Webhook/TG/ServerChan | 只匹配 permission/question/turn-ended；错误仅借 failed `turn.ended` 原文带出；内存 `BoundedSeen`；无 outbox/重试；id `hub:{kind}:{now}:{seq}` 不稳定；状态在内存 | `notify.rs:42-54, 370-458, 462-505, 931-1065, 1068-1111` |
| Hub alerts | 5 项（runner offline、prompt unpicked、turn unpaired、ingest lag、HTTP 5xx）；`AlertMemory` 内存；硬编码中文；只推 default namespace | `alerts.rs:104-132, 169-376, 381-431` |
| Stall | runner 默认 watcher off（`ws.rs:2126-2136`；`config.rs:551-555`）；hub 用 `last_visible_progress_at`（记录回退 `turn_notices.rs:185-230`）；`turn.stalled` notice + `NoServerChan`（`:241-281`）；`state.rs:650-676` 可见进展不含 compaction/retry/error/background | 见 UE-17/SS-09 |
| Agent notify | `session_tools.rs:100-134`/`mcp_http.rs:449-487` 直接发通道，不进事件日志；kind `agent` vs `mcp.notify` | 同上 |
| Replay | `ws_runner.rs:1145-1146, 1236-1266` 标记 `Origin::Replay` 的事件仍触发 notifier/push/bots；且 replay 窗口内**所有**事件（含实时）都带该 origin | 见 UE-11/§4.6.2 |

### 3.5 用户场景覆盖矩阵（当前快照 `563cf7c1`）

| 场景 | 当前行为 | 缺口 |
|---|---|---|
| **上下文压缩** | 4 个事件都在；全算未读；无 timeline 行；trigger 漂移；Codex 无细节；DSH 丢 model/provider/tokensAfter/sourceCommandId；`CompactionFailed` 无类型/未关联 error | UE-06/09/10 |
| **模型报错** | `error.occurred` kind/message/status/origin 不一致；无 model/provider/chain；push 通用 "Model error"；notify 不匹配；旧 banner 死 | UE-03/04/05/12/18 |
| **模型切换 from→to** | 仅 Codex `model/rerouted` 有 previous_model；Notice 只有 reason、`inTranscript:None`；手动切换/PATCH 无事件；spawn fallback 被丢；init/settings 覆盖；DSH selection 被丢；web 忽略 previousModel | UE-01/02 |
| **标题变化** | 自动/智能体发 `{title}`；手动 PATCH 无事件；runner 事件绕锁；客户端无条件覆盖；Codex clear 被过滤 | UE-13 |
| **模型限流** | `info: Value` 裸 JSON；Claude `allowed` 即使 `at_limit:true` 也丢；无窗口生命周期/去重/通知；Codex secondary/credits 在旧 Web 丢；DSH 双报 | UE-07 |
| **504 模型报错** | 分类器不收 status、无 504；Claude status 不传；Codex 先分类后填；DSH status 永久丢；relay reasonCode 被忽略；Pi 硬编码 | UE-04 |
| **智能体异常** | `emit_error` 全 `provider_error`；DSH blocked 无 error；interrupted 变 cancelled；warm-idle 丢 `error.*`；ACP 常量 id | UE-08 |
| **智能体退出** | exit code/signal/stderr 全丢；turn 失败当 provider_error；hub 合成只发 turn.ended；无 agent.exited 语义 | UE-08/12 |
| **上下文过长** | 有 `context_length` kind 但漏真实 Anthropic/DSH 文案；无 tokens/window/action；push 标题 "Model error" | UE-04/06 |
| **上下文爆炸/溢出** | 无事件/notice/阈值；只有 `UsageRecord.contextTokens/contextWindow`；80/95/100% 仅在 Web 状态条画 | UE-06/09 |
| **演示/停滞** | runner 默认 off；hub visible-progress 排除 compaction/retry；alert 仅 NoServerChan | UE-17 |
| **后台任务运行中** | 事件齐全但四套派生；底部 StatusBar 重复显示；顶部面板从工具块反推；计数含 waiting/blocked 与 subagent/workflow 镜像；attention 硬编码 toast；promoted lost 当丢失 | SS-01..SS-12 |
| **Replay/重启/混版** | replay 仍通知；无 outbox 持久化；缺 `serde(other)`；批解码失败整批拒；`Unknown` 丢 raw | UE-11/20 |

### 3.6 统一事件/通知缺口（UE-01..UE-20，去重排序）

| ID | P | 标题 | 关键证据（快照） | 设计归属 |
|---|---|---|---|---|
| UE-01 | P0 | 没有一等模型切换状态变化；from→to 从不进用户可见文案 | 无 model.changed payload；Codex `model/rerouted` Notice 只带 raw reason 且 `inTranscript:None`；手动/PATCH 无事件；DSH selection 丢 | §4.2.1 / §5.1 |
| UE-02 | P0 | 模型切换状态在 hub→runner→store→client 间被丢弃/覆盖 | spawn fallback 计算后丢；DSH `ModelLaunchPlan.model=None`；Claude init/Codex settings 无 previous 并覆盖；`merge_from` 使 previous_model 粘滞；Codex key_here 把 `src_x:model` 当 model 发 | §4.2.1 / §4.13 |
| UE-03 | P0 | ErrorRecord 无 model/provider/switch 关联；`source.model` 仅 Claude delta | `ErrorRecord` 字段表；`with_model` 仅 Claude delta；`with_provider` 零调用；errors/compaction/config/turn.ended 的 `source.model=None` | §4.2.3 / §4.5 |
| UE-04 | P0 | 504/5xx/provider canonical 分类坏；DSH status 丢；relay reasonCode 忽略；Pi 硬编码 | `classify_error_kind` 两参无 504；Claude status 不传；Codex 先分类；streamer 读错字段；relay body reasonCode 未读；Pi 硬编码；上下文文案漏 | §4.2.3 / §5.1 |
| UE-05 | P1 | 模型错误无结构化通知/外发；push 压成 "Model error" | notify 不匹配 error；push error 标题仅 5 种，其余 Model error；body `{agent} — {name}`；failed turn 原文带出导致重复且无模型 | §4.4 / §4.6 |
| UE-06 | P1 | 压缩/过长/溢出缺统一生命周期、payload、历史、通知、恢复提示 | 见 §3.2；无 near-limit event；trigger 漂移；`CompactionFailed{error:String}`；failed 不产生 error、不推送；无 overflow 派生 | §4.2.4 / §4.6 |
| UE-07 | P1 | 限流是裸 Value，无生命周期/窗口去重/attention/通知 | `UsageRateLimit{info:Value}`；Claude `allowed+at_limit` 丢；Codex 字段落 extra；DSH 双报；relay 429 只审计 | §4.2.5 / §4.6 |
| UE-08 | P1 | 智能体异常/退出无结构语义 | `emit_error` 全 provider_error；退出不采 exit/signal/stderr；hub 合成只 turn.ended；DSH blocked 无 error / interrupted→cancelled；warm-idle 丢 error.* | §4.2.2 / §4.2.3 |
| UE-09 | P1 | timeline/unread/content 互相打架；无 error/compaction/route 历史行 | 见 §3.4；`CONTENT_EVENT_TYPES` 与 timeline 行不一致；`fold_delta` 未接生产 | §4.7 |
| UE-10 | P1 | 无 notice-code registry / 规范 NoticeRecord；Notice 是可选垃圾袋 | Notice 全可选；code 自由；dedupe 仅按显示文本；五个出口各有片段结构 | §4.3 / §4.4 |
| UE-11 | P1 | 通知管道分裂、提交后 fire-and-forget、内存去重、无 outbox/delivery/ack | 三套独立路由；内存 BoundedSeen/ERROR_PUSHED/AlertMemory；队列满丢；状态内存；`OutboxIntent` 无消费者；无表 | §4.6 |
| UE-12 | P1 | 因果链字段未用/不一致；错误 id 不稳定；error↔switch 无链接 | `parent_event_id` 全仓不设；`correlation_id` 仅 tool/permission/question/subagent；`source.attempt` 从未设；各 adapter 多套 error id；`ModelCallAuditRow` 无 turn_id | §4.5 |
| UE-13 | P1 | 标题变化未统一：手动无事件、锁被绕、客户端覆盖锁 | 见 §3.3/§3.4；`title_locked` store 只跳 row 更新但仍存/广播事件；client 无条件 set title | §4.2.5 / §4.12 |
| UE-14 | P1 | Relay/网关失败从不成为会话事件；首字节超时可能重发 | relay 零事件；reasonCode 不读；`send_direct` Err 落入 `open_via_machine`；refusal 只回 REST | §4.8 |
| UE-15 | P1 | 2.0 计划文档缺统一 notice/状态变化模型且与代码矛盾 | redesign 无章节；architecture-plan D7/D8 与代码冲突；protocol-v1 §15.1 写手动改名无事件；迁移数/上限/stall 默认过时 | 本文件 + §7 |
| UE-16 | P2 | 文案/i18n/audience 未建模；硬编码 EN/ZH；outbound 缺会话身份 | 协议/runner/hub 硬编码句；web presentation 硬编码；alerts 中文；push 与协议 agent label 不一致（DSH vs DeepSeek Harness）；outbound 无 sessionName/URL | §4.6.4 / §4.6.5 |
| UE-17 | P2 | Push 可见性/告警/stall 残留 | namespace 级 visibility；SSE 不注册；stall 仅 NoServerChan；无 per-turn phase；visible-progress 排除 compaction/retry/error | §4.5 / §4.6 |
| UE-18 | P2 | 旧模型错误/fallback UI 侧信道在 Rust hub 下已死 | 见 §3.3；零 Rust 写入者，旧组件读不到 | §4.7.3 / §7.5 |
| UE-19 | P2 | 投影折叠丢模型切换身份/跨模型错误；store/client 分歧 | `push_notice` 按文本去重保留旧 code/data；`same_error_fingerprint` 忽略 status/origin/model；client 无 notice 折叠；无共享 reducer | §4.4 / §4.7.4 |
| UE-20 | P2 | 兼容/测试缺口 | `ToolStatus/GoalStatus/Channel/Origin` 缺 `serde(other)`；整批拒；`Unknown` 丢 raw；2MiB vs 256KiB 文档冲突；golden trace 26 事件无新场景；无 504/switch/limit/overflow/exit 测试 | §4.13 / §6.4 |

### 3.7 后台任务与会话状态缺口（SS-01..SS-12）

> 对应最近一轮对「N 个后台任务运行中 为什么在底部/不在统一事件里」的深度研究。结论：`background.*` 已经是事件；问题在派生与展示。

| ID | 缺口 | 证据（快照） | 修复归属 |
|---|---|---|---|
| SS-01 | 同一状态四套派生（store projection / client-core / web core-bridge / SessionStatusPanel） | `projection.rs:711-740,1188-1250`；`client-core/state.rs:1312-1344,2285-2314`；`web/core-bridge/projections.ts:1397-1404,1517-1526,1704-1705`；`chat/sessionStatus.ts:56-140` | §4.5 |
| SS-02 | 底部 `StatusBar` 重复显示「N 个后台任务运行中」；顶部面板无摘要 | `StatusBar.tsx:206-213, 389-394`；`SessionChat.tsx:3183`；`HappyComposer.tsx:2717`；`SessionStatusPanel.tsx:40-47` 只有静态标题「会话状态」 | §4.5.4 / §6.3 |
| SS-03 | 顶部面板从聊天工具块反推 background command/cwd/startedAt 与 subagents；完全不显示 workflow；不读 `view.subagents/workflows` | `sessionStatus.ts:35-75`（`backgroundLaunchPattern` 扫 tool result 文本）、`:91-114`（`subagentFromBlock`）；`SessionChat.tsx:2075-2086` 传 `blocks`/`props.session.backgroundTasks`/`reduced.latestGoal` | §4.5 |
| SS-04 | Legacy 投影压掉 background 完整字段且包含终态任务；`view.subagents`/`workflows` 仅被 core-bridge 归一化，未进面板 | `projections.ts:1517-1526` 只留 `{id,type,description}`；`projectBackgroundTasks` 不过滤终态；`events.ts` 有 `backgroundTasksFromView` 但 `SessionView` 的 subagents 仅用于轨迹 | §4.5 |
| SS-05 | 计数口径错：`running/monitoring/waiting/blocked` 全算运行中；subagent/workflow 与 background 镜像重复计数 | `projections.ts:725-730`、`events.ts:72` ({ACTIVE_BACKGROUND_STATUSES} 含 waiting/blocked)；`background.rs:714` `handoff_open_tools` 把 subagent/workflow 也生成 `kind=subagent|workflow` 的 background；`background.rs:768-836` workflow 镜像；`session_attention.rs:218/359`、`SessionRowSummary.tsx:260` | §4.5.2 |
| SS-06 | `needs_user_action` 在终态不清，attention 粘住；`merge_from` 只接受 `Some` | `records.rs:506-546`；`projection.rs:1236+`、`client-core/state.rs:2306-2308` | §4.5.2 / §4.2.8 |
| SS-07 | `background.attention` 仅旧 Web 硬编码英文 toast（`"Background task needs attention"`），无 hub 派生/推送/i18n/移动端 | `events.ts:1138-1146`；`notify.rs:370-458` 不匹配；`push.rs:276-317` 不匹配 | §4.3 / §4.6 |
| SS-08 | `background.lost{reason:"promoted"}` 占位任务切换被当真正丢失（状态闪烁/toast 风险） | `background.rs:368-397, 677-709`；`store/projection.rs:735` 直接 remove；`events.ts` 无过滤 | §4.5.2 |
| SS-09 | `TurnPhase::BackgroundWorking`/`TurnActivityAxes.live_background` 未接生产；hub visible-progress 排除 background 却包含 subagent/workflow，口径矛盾 | `domain/turn.rs:12-31,219-225,244-278`；`hub/state.rs:647-680` | §4.5.3 |
| SS-10 | 会话列表/移动端/顶部三处计数与 spinner 文案不一致；hub 列表 DTO 无状态摘要 | `SessionAttentionIndicator.tsx:143-152`；`SessionRowSummary.tsx:260`；`SessionList.tsx:1926`；`session_attention.rs:198-224`；`SessionDto` 无 summary | §4.5.4 / §4.5.5 |
| SS-11 | goal 来自聊天归约 `reduced.latestGoal` 而非 `view.goal`；tasks 走旧 `props.session.todos`；waiting/定时任务不进面板 | `SessionChat.tsx:2077`；`sessionStatus.ts:118-140`；`prompt.wait_changed`/`session.tasks.changed` 未纳入 | §4.5 |
| SS-12 | 无 SessionStatus golden parity；client background map 终态不清理；mobile 把 background/subagent/workflow 卡片全堆聊天流 | `client-core/state.rs:1313-1344` 不删终态；`ios-next ChatView.swift:30-60`；`android-next ChatScreen.kt:203-205` | §4.5 / §6.4 |

### 3.8 2.0 计划文档的缺口与矛盾（UE-15 细化）

- `berry-2.0-rust-redesign.md` §3 只有信封与 `berry-domain` 增量，没有 notice 注册表/`NoticeRecord`/planner/outbox/状态派生模型；§5、§6.2 承诺 outbox/retry/可查状态但无表、无迁移。
- `berry-2.0-architecture-plan.md`：D7 声称「Hub 单一 stall 权威」但 hub `ActiveTurn` 无 phase、visible-progress 排除 compaction/retry、stall 告警不走 push/planner，且 D7 与对话不稳 §9.1「默认 idle-only 升级」冲突未裁决；D8 要求严格 `CONTENT_EVENT_TYPES` 而实际常量把 `notice` 一律/compaction/permission/question 全算内容，且与时间线行不一致；W5-3 只覆盖 turn-end/stall/inTranscript；W6-4 只做 typed rate limit 归一；W6-8 夹具缺 504/429/context/reroute/compaction/exit；W0-1/W7-1 golden trace 无上述场景；文档迁移槽/上限/stall 默认/`BERRY_TEST_REQUIRE_DB` 等有旧值。
- `protocol-v1.md`：§15.1 明说手动改名 append no event；§21 仍写「通知只有三种事件」；§141 payload 上限 256KiB vs `ws_runner.rs:36` 2MiB；§822 runner stall 默认 ON vs `config.rs:555` 0。
- `architecture-constitution.md` G1 未明确「用户可见状态变化必须进事件日志」；G6 未把注册表列为通知元数据真源。
- 审计报告 `berry-2.0-plan-audit-2026-12-30.md` 未覆盖 notice registry、手动 title/model 无事件、dead `lastModelError/modelFallback`、504/错误链、compaction/rate-limit 生命周期、relay 边界、replay 外发抑制。

---

## 4. 目标架构

### 4.1 分层与决策（U-D1，已拍板）

**类型化 `BerryEvent` 是唯一持久事实；`NoticeRecord` 与 `SessionStatus` 是 `berry-domain` 的纯派生；注册表是唯一通知元数据源；`NotificationPlanner` 是唯一路由策略；outbox/投递账本保证可靠与可查。**

```
原生帧(Claude/Codex/DSH/Pi) + Hub 路由(模型/标题/队列/任务) + Relay
        │ adapters 归一 kind/origin/model/status/provider；发出 typed BerryEvent
        ▼
[1] BerryEvent 事实日志（append-only；event_id 幂等；epoch/seq hub 分配）
      state facts: session.model.changed · agent.status.changed · session.title.changed ·
                   session.config.changed · context.compaction.* · turn.* · background.* ·
                   subagent.* · workflow.* · goal.* · plan.* · permission/question · prompt.wait_changed
      diagnostics: error.occurred|retry|resolved · usage.rate_limit · usage.updated
      lines:       notice{code,...}（直接 notice 仍允许，但必须走注册表 code）
        │
        ├── berry-domain::fold_delta(event, state) ──► DomainEffects（唯一纯 reducer）
        │        ├──► NoticeRecord upsert（通知/时间线/未读/外发）
        │        ├──► SessionStatusState（活动/阶段/计数/分区/摘要）
        │        └──► store projection / read model 增量
        ▼
[2] NoticeRecord（按 noticeId 合并；registry 决定 metadata）
        │ NotificationPlanner.plan(record, policy, ctx)
        ▼
[3] outbox（与事件同一事务写）→ worker 投递/重试 → 投递账本 + ack
        ▼
[4] transcript 行 · inline 状态 · toast · Web Push/FCM/APNs · Webhook · Telegram · ServerChan · Bot · audit
    以及 SessionStatus（顶部摘要条/弹出面板 · 会话列表 · 移动端）
```

不做：
- 不新增持久化 `session.status.changed`；聚合状态纯派生（WS/SSE 如需可发非持久派生帧或由客户端对事件重算）。
- 不为每个状态变化再写一条 `notice` 事件（`notice` 仅用于直接文本 notice/agent notify/告警等没有更强 typed 来源的情况）。
- 不在 ingest 事务里发网络请求。

### 4.2 事件 payload 扩展（全部 v1 加法，`#[serde(default)]`/Option）

> 所有新字段均为 `Option<T>`/`#[serde(default)]`；旧字段语义不变；新 payload 未知于旧读者 → `Unknown`。新增枚举必须带 `#[serde(other)] Unknown`。Schema 由 `berry-schema` 重生成。

#### 4.2.1 `session.model.changed`（新 payload；模型切换的唯一状态变化）

```rust
// berry-protocol/src/records.rs
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelRefRecord {
    pub model: String,                              // 生效模型 ID（如 "gpt-5.4"、"glm-5.3-flash"）
    #[serde(default)] pub provider: Option<String>, // 上游 provider 标签（内部/公开投影分开，见 §4.6.4）
    #[serde(default)] pub source_id: Option<String>,// catalog source id（内部；不进外发文案）
    #[serde(default)] pub gateway: Option<String>,  // gateway/machine 标签（内部；不进外发文案）
    #[serde(default)] pub display_name: Option<String>, // 对外显示名（脱敏投影用）
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelSwitchReasonRecord {
    pub code: String, // user_choice | agent_command | routing_policy | spawn_fallback | error_fallback
                      // | rate_limit_fallback | model_unavailable | gateway_unavailable | context_overflow
                      // | context_length | gateway_timeout | provider_reroute | config_sync | init | unknown
    #[serde(default)] pub text: Option<String>,        // 原生 reason，截断/脱敏
    #[serde(default)] pub http_status: Option<i64>,
    #[serde(default)] pub native_code: Option<String>, // ModelRerouteReason / relay reasonCode / DSH code
    #[serde(default)] pub trigger_error_id: Option<String>, // 触发的 errorChainId
    #[serde(default)] pub trigger_switch_id: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelTransitionRecord {
    pub switch_id: String,   // 稳定：ms:{session}:{turn|hub_op}:{from}->{to}
    pub phase: String,       // requested | applied | rejected | reverted
    #[serde(default)] pub from: Option<ModelRefRecord>,
    #[serde(default)] pub to: Option<ModelRefRecord>,
    #[serde(default)] pub previous_known: Option<bool>, // 首次 init 时 false
    pub cause: String,       // user_selected | agent_command | routing_plan | spawn_fallback
                             // | error_fallback | rate_limit_fallback | model_unavailable
                             // | gateway_unavailable | context_overflow | provider_reroute
                             // | config_sync | init | unknown
    #[serde(default)] pub reason: Option<ModelSwitchReasonRecord>,
    pub trigger: String,     // user | agent | hub | relay | planner | system
    #[serde(default)] pub applies_to: Option<String>, // current_turn | next_turn | session
    #[serde(default)] pub turn_id: Option<String>,
    #[serde(default)] pub restore_to: Option<ModelRefRecord>, // fallback 后原意图模型
    pub at: i64,
}
```

Payload 变体：`#[serde(rename = "session.model.changed")] SessionModelChanged { transition: ModelTransitionRecord }`。

发射规则（**不得静默切换**）：
- **Hub 手动切换**（`POST /sessions/{id}/model`）：先/同事务写 `session.model.changed{phase:"requested", cause:"user_selected", trigger:"user", applies_to:"next_turn"}`，事务成功后再写 `phase:"applied"`（或只在 runner 确认后写 `applied`；请求被接受但未生效时 `requested` 可最先被老客户端忽略）；回显 `switchId` 到 `SessionConfigCommandParams` 与 `PromptSession`；runner 应用后确认 `applied`/`rejected`（rejected 带 reason.code）。`PATCH /sessions/{id}` 的 model 字段必须改走同一 switch service（禁止裸 UPDATE）。
- **Hub spawn fallback / launch 失败**：`plan.fallback`/`target_unavailable` 通过 `PromptSession`/`ModelLaunchPlan` 线程化（`ModelTransitionRecord` 带入 runner）；成功后写 `phase:"applied", cause:"spawn_fallback", restore_to=intended`；计划期拒绝（`model_unavailable` 409/`model_relay_unavailable`/`agent_unsupported`）写 `phase:"rejected", cause:<对应原因>` + 返回 `switchId`。
- **Codex `model/rerouted`**：写 `phase:"applied", cause:"provider_reroute", trigger:"system", from/to 来自 params, applies_to:"current_turn", turn_id 从 native 传播, reason.native_code=raw ModelRerouteReason`；保留兼容 `session.config.changed{model,previous_model}` 镜像；`model_rerouted` 旧 notice 只作为兼容投影（或删除，由 derived `model.route.changed` 取代）。
- **Codex `thread/settings/updated`**：若 model 与 `state.model` 不同 → `cause:"config_sync", phase:"applied"`，更新 `state.model`；否则只更新非模型字段。
- **Claude**：首次 `system/init` 若 `previous_known:false` 且非 hub 发起 → 只更新内部 `state.model`、不发用户可见通知（可在事件里可选发 `previous_known:false`）；后续 `message.model` 与 state 不同 → 发 `cause:"config_sync"`。若未来接入 `--fallback-model`：解析顶层 `warning{original_model,fallback_model}`、`model_fallback`/`model_refusal_fallback`/`model_consent_fallback` subtype → `cause:"error_fallback"`，并关联前序 error 的 `errorChainId`。`<synthetic>` 绝不作为 model 持久化。
- **DSH**：`config_option_update` 与 `model/selection` diff → 发 `session.model.changed`；`set_config_option` 失败 → `phase:"rejected"`；`MODEL_SWITCH_COMPACTION_FAILED` → `rejected` + `reason.code:"context_length"` 并保留原模型。
- **Pi**：无原生切换；hub 发起时由 hub 发。
- **通用**：首轮 init 无已知 previous 且非 hub 发起 → 不产生通知；`from` 未知就填未知/None，**不得编造**；`appliesTo:"next_turn"` 的切换在下一个 `turn.started` 兑现（或 at 切换时立刻 applied，按 hub 语义二选一并测试）。
- **兼容镜像**：`SessionConfigRecord` 追加 `model_source_id?/previous_model_source_id?/model_change_reason?/cause_error_id?/switch_id?/applies_to?`；`session.config.changed` 仍由 provider 发出，但 derived `model.route.changed` 只认 `session.model.changed`（或旧式 config 带 previous_model 的兼容路径），避免重复。

#### 4.2.2 `agent.status.changed`（新 payload）

```rust
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AgentStatusRecord {
    pub status: String, // running | exited | crashed | blocked | unavailable | restarting | recovered | interrupted
    pub reason: String, // exit_zero | exit_nonzero | signal | spawn_failed | transport_closed
                        // | runner_disconnected | runner_restarted | timeout | interrupted
                        // | blocked | unavailable | recovered | unknown
    #[serde(default)] pub expected: Option<bool>,
    #[serde(default)] pub phase: Option<String>,      // 发生时的 turn phase
    #[serde(default)] pub exit_code: Option<i64>,
    #[serde(default)] pub signal: Option<String>,     // "SIGTERM" / "SIGKILL" ...
    #[serde(default)] pub stderr_tail: Option<String>,// 脱敏、<=512，仅审计/诊断
    #[serde(default)] pub model: Option<String>,
    #[serde(default)] pub provider: Option<String>,
    #[serde(default)] pub last_event_at: Option<i64>,
    #[serde(default)] pub recovery: Option<String>,   // retry | requeued | none
    pub at: i64,
}
```
变体：`#[serde(rename = "agent.status.changed")] AgentStatusChanged { status: AgentStatusRecord }`。
发射：adapter 进程退出/spawn 失败/EOF → `exited|crashed`（预期内的正常结束如客户端 stop 标 expected:true）；DSH `blocked` → `blocked`；`interrupted` → `interrupted`；fail_prompt/runner unavailable → `unavailable`；hub 断线/重启 → `crashed`/`restarting` `reason: runner_disconnected|runner_restarted` `expected:false`；恢复 → `recovered`。`turn.ended` 增 `error_id?/error_kind?/exit_code?/signal?`。智能体退出**不得**再硬编码 `provider_error`。

#### 4.2.3 `ErrorRecord` 扩展、错误链与分类器 v2

`ErrorRecord`（`records.rs:1158-1194`）追加：
```rust
#[serde(default)] pub model: Option<String>,
#[serde(default)] pub provider: Option<String>,
#[serde(default)] pub model_source_id: Option<String>,
#[serde(default)] pub switch_id: Option<String>,
#[serde(default)] pub cause_error_id: Option<String>,
#[serde(default)] pub error_chain_id: Option<String>,
#[serde(default)] pub scope: Option<String>, // request | stream | turn | agent_process | runner | gateway
#[serde(default)] pub retry_after_ms: Option<i64>,
#[serde(default)] pub phase: Option<String>,
#[serde(default)] pub native_code: Option<String>,   // api_error_code / DSH code / relay reasonCode / codexErrorInfo key
#[serde(default)] pub native_origin: Option<String>, // 原 api_error_type / codexErrorInfo / DSH provider
#[serde(default)] pub exit_code: Option<i64>,
#[serde(default)] pub signal: Option<String>,
#[serde(default)] pub stderr_tail: Option<String>,
#[serde(default)] pub context: Option<ErrorContextRecord>, // tokensUsed/contextWindow/maxOutputTokens
```
- **`origin` 归一**：`provider | gateway | relay | transport | process | adapter | policy | unknown`（字符串+`serde(other)`）；原值进 `native_origin`。Rust/Web 无消费者依赖旧 origin 字符串（仅 `event.origin` 另算），兼容旧值。
- **`kind` 规范值**（字符串 + tolerant）：`auth, rate_limit, usage_limit, overloaded, gateway_timeout, provider_unavailable, timeout, model_unavailable, context_length, invalid_request, policy_blocked, provider_error, agent_unavailable, agent_exited, agent_abnormal, agent_blocked, transport_error, execution_error, max_turns, max_budget, structured_output, permission_denied, validation_error, unknown`；旧字符串保留为 alias。
- **`errorChainId`**：`modelerr:{turn_id}:{source}:{kind}`（同 turn 同 source/kind 第二链追加 `:{seq}` 或 `:{nativeCode}`）；同一链的 `error.retry`/`error.occurred`/`error.resolved` 共用；`ErrorRecord.id = errorChainId`（或保留 id 同时填 `error_chain_id` 迁移期双写）。`error.resolved` 的 `error_id` 用链 id。`error.retry` 必须带完整 `error`（model/provider/origin/status）。
- **分类器 v2**（结构化优先；`classify_error_kind_v2(message, code, http_status, native_code, origin_hint)`，首匹配）：

| 信号（任一） | kind | 默认 retryable | 默认 notice code |
|---|---|---|---|
| `401/403`, `AUTH`, `INVALID_CREDENTIAL`, `unauthorized`, `invalid_api_key`, relay `gateway-no-key`/`token-unknown`/`no-token` | `auth` | false（auth recovery 除外） | `model.auth_failed` |
| `429`, `RATE_LIMIT`, `rate_limit_exceeded`, relay `rate-limit-*`, `too_many_requests` | `rate_limit` | true | `model.rate_limited` |
| `402`, `QUOTA`, `usageLimit*`, `insufficient_*`, Codex `*SpendLimitExceeded`, `sessionBudgetExceeded`, `spendControlReached` | `usage_limit` | false | `model.quota_exhausted` |
| `503`/`529`, `overloaded`, `serverOverloaded`, `flexUnavailable`, `policyCapacityUnavailable` | `overloaded` | true | `model.error` |
| **`504`**, relay `gateway-first-byte-timeout`/`gateway-stream-idle-timeout`/`hub-time-limit`, `HTTP_504`, 文本 `timeout`/`timed out` | `gateway_timeout`（**408 → `timeout`**） | true | `model.error` |
| `500`/`502`, relay `machine-went-away`, `STREAM_CLOSED`, `TRANSPORT`, `transport_error` | `provider_unavailable` / `transport_error` | transient→true | `model.error` |
| `404`, Codex `modelNotFound`, DSH `UNKNOWN_MODEL`/`MODEL_UNSUPPORTED`, 文本 `model not found`/`does not exist` | `model_unavailable` | false | `model.error`（切换中被拒→`model.switch_refused`） |
| `413`, `400/422` 且 `badRequest`（不含 context/limit 词） | `invalid_request` | false | `model.error` |
| context 词：`contextwindow/contextlength/context_length_exceeded/promptistoolong/prompttoolong/toomanytokens/context overflow/CONTEXT_WINDOW_EXCEEDED/contextWindowExceeded/input length and max_tokens exceed context limit/too many total text bytes/input is too long for requested model/request_too_large/conversation too long`、DSH `MODEL_SWITCH_COMPACTION_FAILED`、`isContextWindowExceededError` | `context_length` | false | `context.too_long`（切换被拒另加 `model.switch_refused`） |
| Codex `cyberPolicy`/`bioPolicy`/`tooManyDenials`/`inferenceHookDenied`/`misalignmentPolicyViolation` | `policy_blocked` | false | `model.error` |
| 进程退出/spawn 失败/runner 断线/DSH blocked | `agent_exited`/`agent_abnormal`/`agent_blocked`/`agent_unavailable` | 视情况 | `agent.exited`/`agent.abnormal` |
| catch-all | `provider_error` | 按 retry hint | `model.error` |

- **喂 status 的必改点**：Claude `api_error_status` 与 `api_error_code`；Codex 先取 `httpStatusCode`/`codexErrorInfo` 再分类（不要先分类后填）；DSH `streamer.mjs` 改读 `failure.status`/`providerRetryAfterMs`/`requestId` 并在 `turn/end` 转发；relay 的 `reasonCode` 随 body/header 传给 adapter 分类；Pi 终态错误过同一分类器；`<synthetic>` 不入 model。
- **模型归属**：每条 `ErrorRecord` 填 `model/provider`；由 `TurnRunner` 在 `build_event` 集中给所有事件盖 `source.model/provider/attempt`（不再只靠 delta 的 `with_model`）。adapter 的错误发射点填 `switch_id`（若关联切换）/`cause_error_id`（错误链）；`TurnEnded` 填 `error_id/error_kind`。

#### 4.2.4 压缩/上下文 payload 扩展

```rust
pub enum CompactionTrigger { Manual, AutoPressure, AutoOverflow, ModelSwitch, Micro, Unknown } // 旧字符串 alias
// context.compaction.started
{ compaction_id?, trigger?, tokens_before?, context_window?, model?, provider?, source_command_id? }
// context.compaction.summary（summary 仍为 String）
{ compaction_id?, summary, model?, provider?, usage?, max_tokens?, shadowed_range?, shadowed_seqs?, source_command_id? }
// context.compaction.completed
{ compaction_id?, tokens_before?, tokens_after?, trigger?, duration_ms?, context_window?,
  model?, provider?, summary_model?, summary_provider?, usage?, source_command_id? }
// context.compaction.failed
{ compaction_id?, error: String, trigger?, error_kind?, error_id?, tokens_before?, model?, provider?,
  retryable?, source_command_id? }
```
- Trigger 映射：Claude `threshold|auto → auto_pressure`、`micro → micro`；DSH `pressure → auto_pressure`、`context-overflow → auto_overflow`、manual → `manual`；Pi `threshold → auto_pressure`；Codex 无细节 → `unknown`（文档说明）。`duration_ms` 缺失时由 domain 用 `completed.at - started.at` 派生。DSH：`streamer.mjs` 转发 `usage/maxTokens/shadowedRange/shadowedSeqs/sourceCommandId`，`dsh_bridges.rs` 解析，`acp/mod.rs` 保留 `model/provider`，`tokens_after` 从 usage/estimate；区分 overflow 并在恢复循环耗尽时发 `CompactionFailed` + `ErrorOccurred{context_length}` 互链。
- 链接：`CompactionFailed` ⇄ `ErrorOccurred{context_length}` 用 `compaction_id`/`error_chain_id` 互指；`session.model.changed{cause: context_length}` 带 `trigger_error_id`。
- **派生 `context.overflow`**（不新增 wire 事件；从 `usage.updated` 派生）：`context_tokens > 0 && context_window > 0` 时按 80%（info）/95%（warning）/100%（critical）出阈值通知；**“爆炸”**：单次更新跳变 >40 百分点或 token 增量 >50% 且不是刚压缩后的回落；每个 `(turn, model, threshold)` 一次。阈值由配置项（`BERRY_CONTEXT_WARN_PERCENT` 等，默认 80/95/100、40pp/50%）可覆盖，见 §8.3（已拍板采用推荐）。100% 只提示不自动压缩（已拍板）。实际 `context_length` 报错仍出 `context.too_long` 终态行。
- `UsageRecord.context_tokens/context_window` 的 adapter 提取要完整（Claude input+cache、Codex token_count/contextWindow、DSH usage_update/used/size、Pi usage/contextWindow）。

#### 4.2.5 类型化限流、标题、turn end、notice

- **`usage.rate_limit`**：`info` 类型化为 `RateLimitRecord` 或**双写** `rateLimit: RateLimitRecord` 并保留 `info` 原对象一个版本（更稳）；扩展 `RateLimitRecord`（`records.rs:1200-1235`）：`model?, provider?, scope? ("account|model|session"), limit_name?, normal_model_slug?, individual_limit?, rate_limit_reached_type?, at_limit: Option<bool>, retry_after_ms?, window_key?`；typed `primary/secondary: Option<RateLimitWindow{duration_mins?, used_percent?, resets_at?, resets_in_seconds?}>`、`credits: Option<RateLimitCredits{has_credits?, unlimited?, balance?}>`；保留 `extra` 未知字段。
  - Claude `rate_limit_event`：`allowed` 但 `at_limit==true` 或利用率达到告警阈值时不丢；后续 `allowed`（at_limit false）作为 resolved；dedupe 按状态元组不按 raw JSON；读 `api_retry.error.rateLimits`。
  - Codex 全字段归一（secondary/credits/spendControl 等），旧 Web 优先读 typed 顶层。
  - DSH：一条 `error.retry` → 生成一个 `model.rate_limited`/`model.error` 记录，不再同时发无 code 文本 notice。
  - Relay 429：`rate-limit-anonymous|address|session` 成为错误/限流记录并关联会话（若该请求属于会话）。
- **`session.title.changed`**：`{ title: String, previous_title?, actor: Option<String> (user|agent|hub_auto|plugin|system), reason?, cleared: Option<bool>, applied: Option<bool>, locked: Option<bool>, rename_id? }`。所有写入路径统一 lock-aware append/apply：手动 PATCH 发 `actor:"user"`（并更新锁定语义：非空锁定、空清除并解锁）；自动标题 `hub_auto`；agent 工具 `actor:"agent"` 且锁定时失败/返回 `applied:false`；runner 原生事件在锁定时规范化为 `applied:false` + 实际 title；Codex clear → `title:"", cleared:true`；相同标题 no-op（不发/或只更新 seq）。客户端 `applied==false` 时忽略或用当前值。
- **`turn.ended`**：追加 `error_id?/error_kind?/exit_code?/signal?`；outcome 规范 `completed|failed|cancelled|interrupted|rejected`；hub 合成结束要带 `error_id`（若同时发 error/agent status）。
- **`notice`（直接路径）**：追加 `notice_id?, category?, severity_code?, model?, links?, lifecycle?, i18n_key?, params?`；生产方必须使用注册表 code（或 `custom.<source>.<name>`）；`in_transcript` 保留给旧客户端但以注册表/生命周期为准；无 code 旧 notice 归 `diag.legacy.notice`。
- **`durable_while_idle`**：纳入 `error.*`、`turn.*`、`session.model.changed`、`agent.status.changed`、`background.*`、`context.compaction.*`（当前已含 background/subagent/workflow/goal/question/permission/compaction；缺 error/turn/model/agent）。`kit/adapter.rs` 的 pending cap 要单独保护终态/错误类不被 256 上限挤掉或明确淘汰策略。

#### 4.2.6 旧 Notice code 迁移别名

`model_rerouted → model.route.changed`；`config_warning → provider.config.warning`；`deprecation_notice → provider.deprecation`；`model_verification → model.verification`；`safety_buffering → provider.safety_buffering`；`auth_recovery_started/completed → provider.auth_recovery.*`；`hook_started/completed → hook.*`；`skills_changed → session.skills.changed`；Codex `subagent_started/completed` → `subagent.*`；`permission_denied → permission.denied`；`tool_summary → tool.summary`；`image_generation_failed → artifact.image.failed`；`guardian_warning → provider.warning.guardian`；`warning → diag.codex.warning`；其他 `method.replace('/','_') → diag.codex.<method_snake>`；无 code DSH/Pi notice → `diag.runner.notice`。别名表保留一个发布周期。

#### 4.2.7 后台任务/子代理/工作流记录与镜像语义

- `BackgroundTaskRecord` 追加 `cwd: Option<String>`（或 `workdir`）；确保 `session_id/turn_id/started_at/command/kind/status/awaited/needs_user_action/provenance/confidence` 在各 adapter 填全。
- 统一状态词：`running|monitoring|waiting|blocked|completed|failed|cancelled|lost|unknown`；`phase` 派生为 `active`（running/monitoring）、`waiting`（waiting/blocked 或 `needs_user_action==true`）、`terminal`（completed/failed/cancelled/lost 或 `settled_at.is_some()`）。
- **`needs_user_action` 生命周期**：`background.attention` → true + waiting；`background.updated` 明确回到 running/monitoring（未带 `needs_user_action:true`）或 `background.finished` → false；修复 `BackgroundTaskRecord::merge_from`/store/client 只接受 `Some` 导致无法清除的问题。
- **镜像去重**：`handoff_open_tools`/`on_workflow_event` 生成的 `kind=subagent|workflow` background 记录与 `subagent.*`/`workflow.*` 是同一实体；派生 `SessionStatus` 时按 `task_id`/`tool_call_id`/`native_task_ref`/`job_id` 匹配并**只保留一个**（优先保留 typed subagent/workflow 记录；匹配不到则保留 background 兜底）。通用后台计数排除这些镜像。
- **`background.lost{reason:"promoted"}`**（及 `promoted_*`）是 placeholder 被 native id 接管的内部切换：状态派生静默移除旧 key（不闪 lost、不通知）；`runner_offline`/`process_exit` 等才是真丢失（`background.task.lost`）。
- **`background.snapshot`**：原子替换当前 background 全集；带 seq/epoch 保护；epoch reset 清空；与事件交错时按 seq 顺序应用。
- `subagent.*`/`workflow.*` 的记录保持 typed；`SessionStatus` 统一转成 `SessionActivityItem`。workflow 状态含 `backgrounded`（视为 active）；subagent 保留 `progress/live_text/live_reasoning/model/tokens/result/error`（脱敏后对外）。

#### 4.2.8 信封与兼容前置

- `TurnRunner::build_event` 集中填 `source.model/provider`（effective model）、`source.attempt`（当前重试计数）、`correlation_id`（实体键：errorChainId/compactionId/switchId/requestId/taskId/agentId/workflowId/title session）、`parent_event_id`（触发事件：error→switch、compaction→error、agent status→error 等），不再靠各自 emit 点。
- 前置加固（E0，先于新 payload）：① 给 `ToolStatus`/`GoalStatus`/`Channel`/`Origin` 等可变枚举补齐 `#[serde(other)]`；② `ws_runner.rs` 批解码改为逐事件容错（坏事件跳过并 WARN，不整批拒）；③ 决定 `Unknown` raw 保留：建议在 `BerryEvent`/ingest 边增加可选 `payload_raw` 或 side table（仅保留未知/已知类型超字段时），至少文档化；④ `Notice.data`/`ErrorRecord.message`/`native_info` 字段上限、脱敏（§4.6.4），统一 2MiB 信封上限与 protocol-v1 文档（需决定 256KiB vs 2MiB 哪个为准，建议统一为 2MiB 并写明）。
- 新能力位：`runner.hello.capabilities` 增 `noticeRecord:true`/`notificationPolicy:1`/`sessionStatus:1`；hub 下发 `notificationPlanner:true`；老 runner 回退到现有 type-based 通知。

### 4.3 事件码注册表 `berry-protocol::notice_codes`

```rust
pub enum NoticeFamily { StateChange, Diagnostic, NoticeLine, Alert }
pub enum NoticeTopic { Model, Context, Agent, Session, Turn, Permission, Tool, Background, System, Alert }
pub enum Severity { Debug, Info, Success, Warning, Error, Critical }
pub enum TranscriptDefault { Always, Never, TerminalOnly }
pub enum LifecyclePattern { Instant, StartedResolved, Full } // Full = started/updated/resolved/terminal
pub struct NoticeCodeSpec {
    pub code: &'static str,               // canonical dotted snake
    pub aliases: &'static [&'static str],
    pub family: NoticeFamily, pub topic: NoticeTopic,
    pub default_severity: Severity,
    pub transcript_default: TranscriptDefault,
    pub lifecycle: LifecyclePattern,
    pub channels: ChannelMask,            // TRANSCRIPT|INLINE|TOAST|PUSH|WEBHOOK|TELEGRAM|SERVERCHAN|BOT|AUDIT
    pub dedupe: DedupeSpec,               // key_template, window_ms, max_occurrences, coalesce
    pub i18n_key: &'static str,           // notice.<code>.title/.line/.body
    pub sensitivity: Sensitivity,         // Public|Internal|Sensitive
    pub owner: Owner,                     // Agent|Hub|Runner|Relay|User|System
    pub source_events: &'static [&'static str],
}
pub fn spec(code: &str) -> &'static NoticeCodeSpec; // unknown => Unknown
pub fn canonical(code: &str) -> &'static str;
```
注册表是**通知元数据唯一源**；`event_class` 仍管内容/工具/思考分类（见 §4.7.1 修订）。

初始码表（★=本次用户点名场景；通道/去重为默认，可被 policy 覆盖）：

| Canonical code | 来源事件 | Sev | 生命周期 / 默认转录 | 默认通道 | 去重/合并键 | 文案模板（公开 params） |
|---|---|---|---|---|---|---|
| `session.title.changed` | `session.title.changed` | info | instant / **never**（状态补丁；按策略可选 toast） | state；agent/auto 可选 toast | `title:{session}` 保留最新 | `Title: {previousTitle} → {title} ({actor})` |
| ★`model.route.changed` | `session.model.changed`（及旧 config 带 previousModel） | info（fallback/reroute 为 warning） | instant / **user_selected=never；fallback/reroute/agent_command=terminal row**（按已拍板：手动切换 toast/状态不进转录；错误驱动的切换并入 error 行，路由行不重复） | transcript(row 仅 fallback/reroute) + inline + toast + 隐藏时 push/webhook/TG | `model-route:{session}:{switchId}`；同 turn 连续切换 2s 合并 | **`Model switched from {from} to {to} ({reason})`**；fallback：`{from} → {to}: {reason}` |
| `model.switch_refused` | `session.model.changed{phase:rejected}` / REST refusal | warning | instant / never | inline + toast；隐藏时 push | `switch-refused:{session}:{switchId}` | `Cannot switch to {to}: {reason}` |
| ★`model.error` | `error.occurred`（非 context/agent kinds）+ retry/resolved 生命周期；关联 switch 时带 from/to | error | started/updated inline only → terminal row (`TerminalOnly`) | retrying: inline；terminal: transcript + inline + push + webhook + TG | `model-error:{session}:{errorChainId}`；push 冷却 60s/(session,kind) | retrying: `{model}: {errorKind} (HTTP {httpStatus}) — retrying {attempt}/{maxAttempts} in {retryInSec}s`；terminal: **`Model {model} failed: {errorKind} (HTTP {httpStatus}) after {attempt}/{maxAttempts}`**；错误后切换合并：**`Model {from} failed: {errorKind} (HTTP {httpStatus}) — switched from {from} to {to}`**（只出这一条终态行） |
| ★`model.rate_limited` | `usage.rate_limit` warning/rejected；`error.retry{rate_limit}`；`error.resolved`；allowed→resolved | warning→error（exhausted） | started/updated/resolved/exhausted；exhausted 行 | inline；每窗口一次 toast；exhausted: transcript+push+webhook+TG | `rate:{session}:{model}:{limitType}:{resetsAt|windowStart}`；按窗合并 | `Rate limited on {model} ({limitType}); resets {resetsAt}` / exhausted: `Rate limit reached on {model} — retry after {retryInSec}s` |
| `model.quota_exhausted` | `error.occurred{kind:usage_limit}` / spend codes | error | terminal / always | transcript+inline+push+webhook+TG | `quota:{session}:{model}:{scope}` 24h | `Usage limit reached for {model} ({scope}){; resets {resetsAt}}` |
| `model.auth_failed` | `error.occurred{kind:auth}` | error | terminal / always | transcript+inline+push+webhook+TG | `model-auth:{session}:{model}:{code}` 24h | `Authentication failed for {model} ({provider}, HTTP {httpStatus})` |
| ★`context.compaction` | 4×`context.compaction.*` | info（failed 为 error） | started/summary inline；terminal row（TerminalOnly） | inline（进行中）；completed/failed transcript；failed + push+webhook+TG（NoServerChan 不涉） | `compaction:{session}:{compactionId}` | completed: `Context compacted: {tokensBefore} → {tokensAfter} tokens ({trigger}, {durationMs}ms)`；failed: `Context compaction failed: {error}` |
| ★`context.too_long` | `error.occurred{kind:context_length}`；关联 compaction failed | error | terminal / always | transcript+inline+push+webhook+TG | `context-too-long:{session}:{turn}:{model}` | `Context too long for {model}: {tokens} tokens (window {window}). Compact history or start a new session.` |
| ★`context.overflow` | 由 `usage.updated` 派生阈值/跳变（不新增 wire event） | info@80/warning@95/critical@100 | instant per threshold；仅 critical 行；never | inline；critical: transcript+push | `context-overflow:{session}:{turn}:{model}:{threshold}` | `Context {percent}% full ({tokens}/{window}) on {model}`；explosion 加 `(rapid increase)` |
| ★`agent.exited` | `agent.status.changed{exited/crashed}` + exit error + hub runner loss | info(expected)/error(unexpected) | terminal；仅 unexpected 行 | unexpected: transcript+inline+push+webhook+TG；expected: audit | `agent-exit:{session}:{turn}` | `{agent} exited (code {exitCode}{, signal signal}) during {phase}` |
| ★`agent.abnormal` | `agent.status.changed{blocked/unavailable/interrupted}` + `agent_abnormal/unavailable/blocked/execution_error` | error | terminal / always | transcript+inline+push+webhook+TG | `agent-abnormal:{session}:{turn}:{reason}` | `{agent} abnormal: {reason}{ (phase)}` |
| `background.task.attention` | `background.attention` | warning | instant；状态+toast | inline + 顶部状态徽标 + toast（可见或隐藏都按策略）；隐藏时 push/webhook/TG（推荐：等待类推送） | `bg-attention:{session}:{taskId}:{attentionAt}` | `{task} needs attention` |
| `background.task.failed` | `background.finished{status:failed}` | error | terminal row（建议）+ push | transcript+inline+push+webhook+TG | `bg-fail:{session}:{taskId}` | `Background task failed: {task} (exit {exitCode})` |
| `background.task.lost` | `background.lost` 且 reason ∉ `promoted*` | warning | terminal，异常丢失可推送 | inline + 顶部；异常丢lost时可 push | `bg-lost:{session}:{taskId}:{reason}` | `Background task lost: {task} ({reason})` |
| `background.task.finished` | `background.finished` 成功 | info | terminal / never | 仅状态（默认静默，已拍板）；`awaited` 可选 toast | `bg-finish:{session}:{taskId}` | 默认无；可选 `Background task finished: {task}` |
| `background.*` 进度 | started/updated/snapshot | info | state | 仅状态；**永不 toast/push/转录** | `{taskId}` | — |
| `subagent.completed/failed/cancelled` | `subagent.*` | info/error | terminal；failed/cancelled 行+push；completed 静默（默认） | failed: transcript+push+webhook+TG；completed: 状态 | `subagent:{session}:{agentId}` | `Subagent failed: {title}: {error}` |
| `workflow.completed/failed/cancelled/backgrounded` | `workflow.*` | info/error | terminal；failed 行+push；backgrounded 状态 | failed: transcript+push；其余状态 | `workflow:{session}:{workflowId}` | `Workflow failed: {name}: {error}` |
| `turn.stalled` | hub/runner stall notice | warning | instant per occurrence；row | transcript+push+webhook/TG（NoServerChan） | `stall:{session}:{turn}:{occurrence}` max 6 | `No visible progress on {agent} for {minutes} min (notice {occurrence})` |
| `turn.failed` / `turn.cancelled` | `turn.ended` failed/cancelled（非用户 stop） | error/info | terminal；已有 error notice 时不重复行 | push+webhook+TG（cancelled 用户主动仅状态） | `turn-end:{turn}` | `Turn {outcome}: {errorKind}` |
| `agent.notify` | session-tools/MCP notify → `Notice{code:"agent.notify", inTranscript:false}` | info | instant / never | webhook+TG+push(NoServerChan)；不转录 | `agent-notify:{session}:{sha16(title+message)}` 10min | 标题/正文 agent 文本（脱敏/截断） |
| `permission.requested` / `question.requested` (+resolved/cancelled) | 现有 typed 事件 | info | requested→resolved/cancelled；requested 行，resolved 仅状态 | push hidden + webhook+TG+bot（ServerChan 遵守 cap） | `perm:{requestId}` / `question:{requestId}` | 现有文案 + session 身份 |
| `alert.*` | alerts.rs + stall | warning/error | episode started→resolved；never row | push + webhook/TG（NoServerChan） | `alert:{key}` 30/15min 持久 | 本地化 alert 标题/正文 |
| `diag.*`（legacy/unknown） | 无 code/未知 code 的 notice | info | 按 payload inTranscript；never 默认 | toast only；不 push | `legacy:{eventId}` / `unknown:{eventId}` | 原始 message/title |

- **ErrorKind → code 映射**：`context_length→context.too_long`；`rate_limit→model.rate_limited`；`usage_limit→model.quota_exhausted`；`auth→model.auth_failed`；`agent_exited→agent.exited`；`agent_unavailable/agent_abnormal/agent_blocked/execution_error→agent.abnormal`；`gateway_timeout/timeout/overloaded/provider_unavailable/model_unavailable/invalid_request/policy_blocked/provider_error/transport_error→model.error`（非模型调用的 transport/agent 进程错误走 `agent.abnormal`）；`max_turns/max_budget→turn.failed`。
- **公开投影规则（P6）**：`NoticeRecord`/注册表对外文案只取 `display_name`/`model`/`errorKind`/`httpStatus`/`reason.code` 等白名单字段；`model` 字段只放对外模型名（不含 `src_*`、内部 gateway、provider 上游真假）；`provider` 仅在已知为公开品牌时展示（否则省略）；Webhook/TG/ServerChan 的 payload 永不带 `source_id/gateway/native_origin` 原始对象（只带 normalized `code`）。内部事件/审计可留全量，但受脱敏规则约束。
- **未知 code 策略**：`spec()` 不命中 → `diag.unknown.<code>`，沿用 payload 的 title/message 作为 fallback、severity 默认 info；`inTranscript` 默认 false；**不推送**（防刷屏），不崩溃。旧别名经 `canonical()` 归并。

### 4.4 规范 `NoticeRecord`（wire，camelCase；派生）

```rust
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct NoticeRecord {
    pub notice_id: String,        // 稳定逻辑键；也是 outbox 幂等键
    pub code: String,             // 注册表 canonical code
    pub category: NoticeFamily,
    pub topic: NoticeTopic,
    pub severity: Severity,
    pub lifecycle: NoticeLifecycle, // started | updated | resolved | terminal | instant
    pub scope: NoticeScope,         // session/turn/global + visibility
    pub actor: NoticeActor,         // user | agent | hub | runner | relay | system
    #[serde(default)] pub model: Option<NoticeModel>, // {model, displayName} 公开投影
    #[serde(default)] pub links: Option<NoticeLinks>,
    #[serde(default)] pub data: Option<NoticeData>,   // typed + bounded
    #[serde(default)] pub message: Option<String>,    // 脱敏 fallback（英文/默认语言）
    #[serde(default)] pub title: Option<String>,
    #[serde(default)] pub i18n_key: Option<String>,
    #[serde(default)] pub params: Option<Value>,
    pub in_transcript: bool,
    pub counts_as_unread: bool,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(default)] pub anchor_seq: Option<i64>,
    #[serde(default)] pub source_event_id: Option<String>,
}
```
- `NoticeLifecycle`：`started → updated → resolved | terminal`（`instant` 直接终态）；合并优先级 `terminal > resolved > updated > started`；同 noticeId 收到更弱状态时忽略；重复 event_id 幂等。
- `NoticeLinks{errorId?, switchId?, compactionId?, turnId?, requestId?, taskId?, agentId?, workflowId?, routeEventId?, switchedFromErrorId?, parentEventId?}`；`NoticeData` 按 code 类型化（如 `ModelErrorData{model, from, to, errorKind, httpStatus, attempt, maxAttempts, retryAfterMs, retryInSec, provider, scope}`、`CompactionData{tokensBefore, tokensAfter, trigger, durationMs, summary?}`、`ContextOverflowData{percent, tokens, window, threshold, explosion}`、`AgentExitData{exitCode, signal, phase, expected}`、`RateLimitData{limitType, resetsAt, retryAfterInSec}`）。对外发送前走公开投影，去除内部 sourceId/gateway。
- **稳定 ID 模板**（用于 `noticeId`/去重/幂等）：
  - `model-error:{session}:{errorChainId}`；`model-route:{session}:{switchId}`；`switch-refused:{session}:{switchId}`；
  - `rate:{session}:{model}:{limitType}:{resetsAt|windowStart}`；`quota:{session}:{model}:{scope}`；`model-auth:{session}:{model}:{code}`；
  - `compaction:{session}:{compactionId}`；`context-too-long:{session}:{turn}:{model}`；`context-overflow:{session}:{turn}:{model}:{threshold}`；
  - `agent-exit:{session}:{turn}`；`agent-abnormal:{session}:{turn}:{reason}`；`title:{session}`；
  - `bg-attention:{session}:{taskId}:{attentionAt}`；`bg-fail:{session}:{taskId}`；`bg-lost:{session}:{taskId}:{reason}`；`subagent:{session}:{agentId}`；`workflow:{session}:{workflowId}`；
  - `stall:{session}:{turn}:{occurrence}`；`perm:{requestId}`；`question:{requestId}`；`alert:{key}`；`agent-notify:{session}:{sha16(title+message)}`；直接 notice 无 id 用 `{event_id}`。
- **合并规则**：按 `noticeId` 合并，**禁止**按文本指纹折叠（修复 `push_notice` 与 `same_error_fingerprint`）；`model.error` 与 `model.route.changed` 通过 `errorChainId`/`switchId` 互链：error 先到、switch 后到时更新 error 的 `data.toModel`/`links.switchId` 并重写文案为合并版（`Model {from} failed ... — switched from {from} to {to}`）；switch 先到、error 后到时 error 直接用当前模型；不编造 from。
- **排序/展示**：Transcript 行按 `anchor_seq` 排序（终态到达时取终态 seq；实时状态 inline 不进 transcript）；同一 turn 中 error 与 switch 的合并由 domain 保证只出一条终态行（已拍板：**合并成一条终态行**，路由记录仍在状态/事件中但不另出转录行；手动切换不进转录，仅 toast/状态）。

### 4.5 统一 `SessionStatus`（会话状态读模型；聚合不是事件）

> 用户要求：顶部「会话状态」要**信息丰富、统一、强大**——一行摘要能看出阶段、目标任务计数（如 `任务 2/7`、`目标 3/5`）、后台任务数、等待等；点开看完整分区。顶部是唯一入口，底部 `StatusBar` 不再显示后台任务文案。

#### 4.5.1 结构（`berry-protocol::session_status`；派生 `berry-domain::status`）

```rust
pub struct SessionStatus {
    pub summary: SessionStatusSummary,
    pub turn: Option<TurnStatusView>,
    pub goal: Option<GoalStatusView>,
    pub plan: Option<PlanStatusView>,
    pub items: Vec<SessionActivityItem>,       // 去重后的统一活动项
    pub background: Vec<BackgroundTaskRecord>, // 原始背景任务（含终态，供详情/操作）
    pub subagents: Vec<SubagentRecord>,
    pub workflows: Vec<WorkflowRecord>,
    pub waiting: WaitingView,                  // permissions / questions / promptWait
    pub active_notices: Vec<NoticeRecord>,     // 重试/限流/压缩中/上下文/模型错误等活跃通知
    pub scheduled_tasks: Vec<ScheduledTaskView>, // session.tasks.changed 的定时/计划任务摘要（若有）
    pub updated_at: i64,
}

pub struct SessionStatusSummary {
    pub activity: SessionActivity,      // idle | foreground | background | awaiting_human
    pub phase: Option<TurnPhase>,       // 复用 berry-domain::TurnPhase（真正接到生产）
    pub foreground_running: bool,
    pub background_running: u32,        // 只数通用后台 kind 且 phase=active
    pub background_waiting: u32,        // waiting/blocked 或 needs_user_action
    pub subagents_running: u32,
    pub subagents_waiting: u32,
    pub workflows_running: u32,
    pub permissions_pending: u32,
    pub questions_pending: u32,
    pub goal_active: bool,
    pub goal_progress: Option<GoalProgress>, // 如 {current:3,total:5} / percent / 预算使用
    pub tasks_completed: u32,
    pub tasks_total: u32,
    pub scheduled_active: u32,
    pub context_percent: Option<u32>,
    pub active_notice_severity: Option<Severity>, // 最高级活跃通知（模型错误/限流/压缩失败）
    /// 一行摘要的有序段（domain 生成，客户端按 locale 渲染；不把文案写死）
    pub line: Vec<StatusLineSegment>,
}

pub struct StatusLineSegment {
    pub kind: String,          // activity | phase | goal | tasks | background | subagent | workflow | wait | context | notice
    pub count: Option<u32>,
    pub total: Option<u32>,
    pub severity: Option<Severity>,
    pub code: Option<String>,  // 活跃通知 code（如 model.rate_limited）
    pub params: Option<Value>, // 如 {current,total,percent,model}
}
```
`SessionActivityItem`：`{id, kind(command|monitor|background_task|heartbeat|subagent|workflow), title, command?, cwd?, status, phase(active|waiting|terminal), awaited, needs_user_action, started_at?, settled_at?, exit_code?, output_path?, progress?, model?, tokens?, provenance?}`。
`TurnStatusView`：`{turn_id, state(running|terminal|...), phase, started_at, last_visible_progress_at?, outcome?, error_id?, error_kind?}`。`GoalStatusView`：复用 `GoalRecord` 关键字段 + 进度分数/百分比。`PlanStatusView`：`{plan_id, kind, entries/completed/total}`。`WaitingView`：`{permissions: [...], questions: [...], prompt_wait: Option<PromptWaitState>}`。

#### 4.5.2 派生口径（唯一真源；写进 domain + golden；四处共用）

1. **状态分档**：`active` = `running|monitoring`；`waiting` = `waiting|blocked` 或 `needs_user_action==true`；`terminal` = `completed|failed|cancelled|lost` 或 `settled_at.is_some()`。
2. **计数口径（已拍板按推荐执行）**：
   - `background_running` 只数 `kind ∈ {command, monitor, background_task, heartbeat}` 且 `phase=active`；
   - `background_waiting` 单列（等待/需要人处理）；`waiting`/`blocked` **不算运行中**；
   - `subagents_running/waiting`、`workflows_running` 各自计数（`workflow` 的 `backgrounded` 视为 active）；
   - **镜像去重**：`kind=subagent` 的 background 项若能按 `task_id`/`tool_call_id`/`native_task_ref` 命中 `subagents`，只计入 subagents 并从通用 background 列表与计数中排除；`kind=workflow` 按 `job_id/workflow_id` 同理；匹配不到才作为通用项保留。
3. **`needs_user_action` 清除**：`background.finished`、或 `background.updated` 回到 running/monitoring 且未显式 `needs_user_action:true` → 置 false（不能保留 `Some(true)`）；`subagent/workflow` 进入终态后 waiting 计数归零。
4. **`promoted` lost**：`background.lost{reason:"promoted"|"promoted_*"}` 静默从旧 key 移除，不标 lost、不通知；其他 lost reason 标 `lost` 走 `background.task.lost`。
5. **快照/重置**：`background.snapshot` 原子替换 background 全集（seq/epoch 保护；旧快照不得覆盖更新事件）；epoch reset、会话清理清空所有状态、活跃项与终态缓存；`TurnEnded` 不清 background/subagents/workflows（后台跨回合存活）。
6. **终态保留**：live 项始终显示；终态通用后台项默认只保留**最近 10 分钟或当前回合**（可配），折叠在「最近完成」且不计入运行数；subagent/workflow 终态保留到会话结束/被新 snapshot 替换（上限 200/会话，与 client map 上限一致）。
7. **活动状态 `activity`（优先级）**：
   - `awaiting_human`：存在 pending permission/question、`prompt.wait_changed.waiting==true`，或任一 live 项 `needs_user_action==true`；
   - `foreground`：turn 为 `Dispatched/Running` 且 phase 不是 `BackgroundWorking`（thinking/generating_text/tool_running/retrying/compacting/awaiting_* 等）；
   - `background`：无前台工作，但存在 live 的 background/subagent/workflow（或 `awaited` 后台工作）；
   - `idle`：其余（包括会话离线但无 live 任务）。
8. **phase 与 stall（D7 修订）**：直接使用/同步 `berry-domain::TurnLifecycle`（生产接线；替换 hub 手写 `is_visible_progress_payload` 冲突逻辑）：`awaiting_human`、`background_working`（等后台）、`retrying`、`compacting` 都不是「沉默」；只有 `foreground` 且在该 phase 内无可见进展才由 hub stall 规则判定。可见进展集合明确：message delta/settled、tool events、permission/question、plan/goal、compaction completed、error terminal；不含 thinking delta、usage tick、background churn。runner 不并行发 stall（capability 协商）。
9. **goal/tasks/waiting 来源**：goal 取 `view.goal`（来自 `goal.updated/cleared`），**不再用**聊天归约 `reduced.latestGoal`；tasks 取 `view.plan`（`plan.updated/removed`），不再用旧 `props.session.todos`；subagents 取 `view.subagents`；workflows 取 `view.workflows`；waiting 取 permission/question 事件 + `prompt.wait_changed`；`scheduled_tasks` 取 `session.tasks.changed`（定时/计划任务，与运行时后台任务分开命名）。每一步派生都只消费事件记录，**不扫描聊天工具块**（删除 `sessionStatus.ts` 的 `collectToolBlocks`/`backgroundLaunchPattern`/`subagentFromBlock`）。
10. **活跃通知**：`SessionStatus.active_notices` 直接取 `NoticeRecord` 中 lifecycle 未终态/活跃的通知（model.error retrying、model.rate_limited、context.compaction started、context.overflow、stall 等），与时间线/推送共用同一记录；不另算。
11. **摘要行生成**（`summary.line`，按顺序追加，零项不显示；客户端本地化）：
    - 活动/阶段：`运行中 · 工具执行` / `思考中` / `生成中` / `重试中（2/5）` / `压缩中` / `等待你授权` / `等待你回答` / `后台工作中` / `空闲`；
    - 目标：`目标 3/5`（若 `goal_progress`）或 `目标进行中`；
    - 任务：`任务 2/7`（tasks_completed/total，来自 plan）；
    - 后台：`后台任务 1`（`background_running`），`等待处理 1`（`background_waiting`）；子代理 `子代理 1`、工作流 `工作流 1`（分别显示，避免与后台重复）；
    - 等待：`待确认 1`（permission）、`待回答 1`（question）；
    - 上下文：`上下文 85%`（存在 context_percent 时，≥80% 给 warning 色）；
    - 活跃通知：最高 severity 的 code 摘要（如 `限流中`、`上下文过长`、`模型错误`）。
    示例（中文渲染）：`运行中 · 工具执行 · 目标 3/5 · 任务 2/7 · 后台任务 1 · 等待处理 1 · 待确认 1 · 上下文 85%`。
12. **展开面板分区**（`SessionStatusPanel` 改为摘要条触发器 + 弹出 Popover/手机 Sheet；内容全部读 `SessionStatus`）：
    1. 当前状态（phase + 活跃通知：重试次数/限流倒计时/上下文百分比/压缩进度/stall）；
    2. 目标（objective/status/进度/用时/预算）；
    3. 任务（plan entries 完成数/清单）；
    4. 子代理（title/类型/模型/状态/activity 或 progress/耗时/tokens）；
    5. 后台任务（**只列活动项**；status 点（running 蓝 / waiting 琥珀 / failed 红）、label/command/kind 徽标/耗时/等待你处理/exitCode/output 路径；「最近完成」折叠区；stop 操作可选）；
    6. 工作流（name/status（含 backgrounded）/阶段/代理）；
    7. 等待处理（权限/提问/`prompt.wait_changed` 原因）；
    8. 定时任务/计划任务（若有，独立小节，不与后台任务混淆）；
    9. 可选活跃通知详情/ack。
13. **会话列表/移动端/旧 Web**：
    - Hub `SessionDto` 增加 `statusSummary: SessionStatusSummary`（list/detail 均带）；`session_attention` 用 `activity`/`background_running`/`subagents_running`/`workflows_running` 决定 background attention（waiting 不算运行中）；列表蓝色 spinner 仅 `activity == background`（无前台工作）时显示，绿色为 foreground；tooltip 用 `summary.line`/计数；working 分组/置顶/归档确认用同一 summary；
    - `SessionView.status: SessionStatus`（client-core `to_view()` 调 domain 同一函数；wasm/UniFFI 自动导出）；`StateChange::StatusChanged{summary}` 供壳订阅；`SessionSnapshot` 可带 status 或由原始记录派生；
    - 旧 Web core-bridge `events.ts` 删 `handleBackgroundEvent` 硬编码 toast；从 `vm.raw.status`/`view.status` 投影 legacy `backgroundTaskCount/backgroundTasks` 仅作旧组件输入（新 UI 用 `session.status`）；`?core=old` 保一个适配器从旧字段合成最低限度 `SessionStatus`，避免白屏；
    - 移动端（iOS/Android）后续直接消费 `SessionView.status`（顶部摘要/面板），聊天流不再把 background/subagent/workflow 卡片堆在消息前（当前 `ChatView.swift:30-60`、`ChatScreen.kt:203-205` 属于待替换实现）。
14. **实时刷新**：`SessionStatus` 随事件增量更新（domain 状态机）；状态无变化的事件（如 usage tick 仅更新时间戳）不广播整份 status；客户端按 `StateChange` 局部更新（避免整会话深克隆，接 `k2k3-1`）。`updated_at` 仅在可见字段变化时变化。

#### 4.5.3 单一 reducer 与暴露面

- `berry-domain::status::SessionStatusState`（零 I/O）：`apply(event, ts)` 更新 turn（复用 `TurnLifecycle`）、background/subagent/workflow/goal/plan/waiting/active notices；`snapshot() -> SessionStatus`；`apply_snapshot(state)` 支持 epoch reset。`fold_delta` 增加 `DomainEffect::SyncSessionStatus`/`UpsertActivity` 或在同一模块暴露 `fold_status`；**生产接线**（不使用测试专用函数）：hub ingest 在事务内更新 `status_summary`/投影；client-core `apply_event` 调同一函数；wasm `view.rs` 导出同一派生结果；`berry-testkit` golden 四端断言一致。
- **store**：`session_state` 增加紧凑 `status_summary`（可选 `session_notices` 表存活跃 notice，见 §6.2）；`projection` 只存原始记录，summary 由共享函数计算（读写同一口径）；`sessions` 热列可加 `status_activity`/`background_running` 供列表索引（可选，先算后缓存）。
- **hub 列表**：`decorate_session_dto_for_caller` 填 `statusSummary`（列表批量计算：从已加载的 session_state 或缓存）；SSE/WS list patch 带 summary；列表 endpoint 不额外 N+1（与现有 projection 同读）。
- **golden**：新增 `rust/schema/session-status-golden.json`（仿 `session-attention-golden.json`），输入事件序列 → 断言 `SessionStatus` 的 summary/line/items/waiting/active_notices；覆盖：1 个/多个后台任务、waiting(blocked/needs_user_action→finished 清除)、promoted lost、background snapshot 替换、runner_offline lost、subagent/workflow 镜像去重、goal/plan 进度、permission/question/prompt.wait、stall/phase、epoch reset、终态保留窗口。

### 4.6 NotificationPlanner、去重、脱敏、i18n 与投递账本

#### 4.6.1 通道与 policy

通道：`transcript`（持久时间线行，只给 registry 判定 terminal/inTranscript 的码）、`inline`（客户端活跃状态：重试条、限流倒计时、压缩进度、上下文表、stall）、`toast`（瞬时，按 noticeId/coalesce 合并）、`push`（Web Push / 后续 FCM/APNs）、`webhook`、`telegram`、`serverchan`（仅 alert/critical，遵守持久每日 cap=2）、`bot`（permission/question 账本）、`audit`（每条记录持久化/可查）。

```rust
pub fn plan(record: &NoticeRecord, policy: &NotifyConfig, ctx: &DeliveryCtx) -> Vec<DeliveryIntent>
// ctx: visible(namespace, sessionId), client_stopped_turn, serverchan_budget, locale, quiet_hours?
```
- 默认通道来自注册表，可按 severity/config 覆盖；`urgent`（permission/question、terminal model.error、context.too_long、context.overflow critical、unexpected agent.exited、alert.*、background/subagent/workflow 失败与等待——已拍板「失败/等待推送，成功静默」）无视可见性；`normal` 遵守**同会话级**可见性（WS+SSE 都注册 `(namespace, sessionId)` 可见性、带心跳过期；`always` 类请求不受可见性抑制）；`low` 仅可见时 toast。
- `client_stopped_turn`：所有外发抑制，但 transcript/state 照写（用户主动 stop 的 `turn.cancelled` 不推送）。
- **Replay 精确规则（修正完整性批评）**：不能按 `Origin::Replay` 一刀切。事件进入 ingest 时显式区分 `live` vs `spool_replay`/补发（或记录 replay 水位 `(epoch, seq ≤ barrier)` + 重连交接状态 `DrainingSpool`）；对 `spool_replay` 只更新投影/未读/audit，不产生 push/webhook/TG/bot 外发；**重连窗口内真正新产生的 live 事件仍通知一次**。`runner.spool_drained` 后清水位。遗留 `Origin::Replay` 仅作诊断标签，不再作为唯一判据。
- `notify.rs`、`push.rs`、`alerts.rs`、`bots.rs`、agent notify、stall 全部改为 planner 的适配器；删除所有调用点的事件类型 match。
- `alert.*`：hub 定时检查（runner offline、prompt 未取、turn 未配对、ingest lag、HTTP 5xx、stall、notify 失败）产出 `NoticeRecord{family:Alert, scope:Global}`，走 planner；cooldown/episode 持久化在 `notification_state`；NoServerChan + push；回显 `/api/v1/notify/status`。
- `agent.notify`：REST/MCP `notify` 先追加 `Notice{code:"agent.notify", inTranscript:false}`（脱敏/限长）再经 planner（NoServerChan、10min 去重、每会话速率上限、audit）；REST/MCP 返回 `{ok, noticeId?}`。
- 旧 Web `events.ts` 的 `background.attention` toast 逻辑删除，改由 hub 派生 + NoticeRecord（同一 code 在 Web/移动/推送一致本地化）。

#### 4.6.2 去重/合并（两层）

- **持久层**：`notice_outbox` 唯一 `(noticeId, channel, target)`；`notification_state(dedupe_key)` 持久 cooldown/occurrence；终态更新同一 `noticeId` 覆盖发送；重启/多 worker/切换不重复。
- **内存层**：`BoundedSeen` 仅作快路径缓存，不再单独决定是否发送。
- 去重键示例：`model.error` 60s/(session, kind) push + 链级合并；`model.rate_limited` 按 `(model, limitType, resetsAt|windowStart)` 每窗口告一次，exhausted 才转推送；`quota/auth` 24h；`model.route.changed` 按 `switchId`（同 turn 连续切换 2s 合并为最终 from→to 或保留序列，待产品微调）；`compaction` 按 compactionId；`context.too_long` 按 turn+model；`context.overflow` 按 `(turn, model, threshold)`；`title` 每 session 保留最新；agent exit/abnormal 按 turn；`stall` occurrence 1..6；permission/question 按 requestId；`agent.notify` 10min hash；alert 30/15min。

#### 4.6.3 脱敏、大小与公开投影

- 单一 `sanitize_outbound`：`berry_protocol::bots::redact_secrets`（token/`sk-`/Bearer/URL userinfo/password/query token）在 `NoticeRecord` 构建与 planner 各一次；push 现在未脱敏，必须补。
- **原始 provider body 永不外发**：transcript 只保留规范化 kind/status/model + 有界 message（≤500 字符）；push/webhook/TG 只发模板 + 规范化字段；`stderr_tail` 仅审计/诊断（≤512，脱敏）；`Notice.data` 白名单序列化 ≤8KiB；`title ≤200`，`message ≤2000`（transcript） / `≤1000`（outbound）、每个 param ≤256；UTF-8 字符边界截断（历史教训）；`ErrorRecord.message ≤2KiB`、`native_info ≤4KiB`；ingest 信封上限统一（建议 2MiB，与 `ws_runner.rs:36` 对齐并更新 protocol-v1）。
- `sensitivity`：`public|internal|sensitive`；`sensitive`（权限/提问原始字段、agent notify、文件路径、stderr）→ TG/webhook/ServerChan 只发模板摘要；transcript 已认证详情可多保留；ServerChan 永不发 raw。
- **对外文案投影**（P6）：`NoticeModel` 只带公开 `model/displayName`；`params` 白名单；`data` 不含 `source_id/gateway/native_origin`；错误文案不含上游原始响应体与渠道/号池信息。

#### 4.6.4 i18n 与 audience

- 注册表拥有 `i18n_key` 与 param 列表；Web/移动/SW 用 `t(i18nKey, params)`；`message` 保留英文 fallback 给旧客户端；hub 对外通道按 recipient/global locale 渲染（v1：en、zh-CN、现有 ja/ru locales）。
- 删除协议/runner/hub 硬编码句（`turn_notices.rs`、`dsh_bridges.rs`、`alerts.rs`、`notify.rs`、`push.rs`）；`agent_label` 统一一份（DSH → DeepSeek Harness，push 与协议一致）；所有 outbound payload 带 `session{id,title,url}`、`noticeId/code/severity/params`。
- `audience`：`all|namespace|user`，现有全局配置迁移为 `all`；push 可见性按 `(namespace, sessionId)`；alert 默认 default namespace/owner；`NoticeConfig` 保持进程级 sink 配置，但策略按受众解析。

#### 4.6.5 投递状态 DDL（方案；迁移槽在 `0037` 之后）

> 当前最新迁移：`0037_session_events_schema_version.sql`（HEAD 快照核对）。实施前先 `ls migrations` 并与其他线约定编号；建议 `0038_notice_outbox.sql`、`0039_notification_deliveries.sql`、`0040_notice_state_acks.sql`（或合并为一个迁移文件，按 §6.2 Expand/Verify/Switch/Contract）。只增不改。

```sql
CREATE TABLE notice_outbox (
  id BIGINT PRIMARY KEY AUTO_INCREMENT,
  notice_id VARCHAR(191) NOT NULL,
  dedupe_key VARCHAR(191) NOT NULL,
  session_id VARCHAR(64) NULL,
  code VARCHAR(96) NOT NULL,
  channel VARCHAR(32) NOT NULL,
  target VARCHAR(191) NOT NULL DEFAULT '',
  state VARCHAR(16) NOT NULL DEFAULT 'pending', -- pending|sent|failed|dead|suppressed|held
  attempts INT NOT NULL DEFAULT 0,
  next_attempt_at BIGINT NULL,
  last_error VARCHAR(512) NULL,
  payload_hash CHAR(64) NULL,
  created_at BIGINT NOT NULL,
  sent_at BIGINT NULL,
  acked_at BIGINT NULL,
  UNIQUE KEY uq_notice_channel_target (notice_id, channel, target),
  KEY idx_outbox_due (state, next_attempt_at),
  KEY idx_outbox_session (session_id, created_at)
);
CREATE TABLE notification_deliveries (
  id BIGINT PRIMARY KEY AUTO_INCREMENT,
  notice_id VARCHAR(191) NOT NULL,
  sink VARCHAR(32) NOT NULL,          -- transcript|inline|toast|webpush|webhook|telegram|serverchan|bot|audit
  target VARCHAR(191) NOT NULL DEFAULT '',
  status VARCHAR(16) NOT NULL,        -- pending|sent|failed|dropped|held|suppressed
  attempts INT NOT NULL DEFAULT 0,
  last_error VARCHAR(512) NULL,
  http_status INT NULL,
  first_try_at BIGINT NULL,
  sent_at BIGINT NULL,
  UNIQUE KEY uq_delivery (notice_id, sink, target),
  KEY idx_delivery_notice (notice_id)
);
CREATE TABLE notification_state (
  dedupe_key VARCHAR(191) PRIMARY KEY,
  last_sent_at BIGINT NOT NULL,
  count INT NOT NULL DEFAULT 1,
  cooldown_until BIGINT NULL
);
CREATE TABLE notice_acks (
  user_id VARCHAR(64) NOT NULL,
  notice_id VARCHAR(191) NOT NULL,
  acked_at BIGINT NOT NULL,
  PRIMARY KEY (user_id, notice_id)
);
-- 可选：session_notices（活跃 NoticeRecord 索引，避免 session_state JSON 膨胀）
-- CREATE TABLE session_notices (notice_id VARCHAR(191) PRIMARY KEY, session_id VARCHAR(64), code VARCHAR(96), state JSON, updated_at BIGINT, expires_at BIGINT, KEY(session_id, updated_at));
```
- 事件 ingest 事务：分配 seq → 追加事件 → domain fold → 更新投影/热列/`status_summary` → 投影出 `NoticeRecord` → 写 outbox 行 → commit；**commit 后才广播**；事务内绝不做网络 await。
- Worker：取到期 pending → 按 locale/公开投影渲染 → 发送 → 更新 delivery/outbox；重试阶梯 `[5s,15s,45s,120s]`，最多 5 次 → `dead` + WARN；404/410 移除失效 push 订阅；4xx（429 除外）failed 不重试；单 job panic 隔离；通知状态从 DB 出（`GET /api/v1/notify/status` 增 `byCode`、deliveries{pending/sent/failed/dead/held/lastError/oldestPendingAt/lastOkAt}、webPush 统计）。
- 新 API：`GET /api/v1/notices?sessionId=`（admin/owner）、`POST /api/v1/sessions/{id}/notices/{noticeId}/ack`（banner/inline ack；transcript 已读仍用 `session_read_state`，不造第二套未读）。
- ServerChan 预算已是持久配置（`hub_settings`）；把检查移入 planner。
- 保留：outbox sent 后 7d、deliveries 30d、acks 30d，接现有 retention 任务。

### 4.7 读模型、时间线、未读与客户端收口

#### 4.7.1 In-transcript / 未读（修订 D8）

以 **`NoticeRecord` + 注册表** 为准，类型级 `CONTENT_EVENT_TYPES` 保留一个版本给旧客户端/旧 SQL，但新路径 `is_content_event_v2(event, derived)`：

| 来源 | 算 transcript/unread 的条件 |
|---|---|
| `message.settled`、`artifact.*`、`plan.*`、`goal.*`、`command.completed` | 沿用（大项） |
| `notice` | `NoticeRecord.in_transcript == true` 且 lifecycle 为 terminal/instant（注册表决定；直接 `notice` 的 payload `in_transcript` 只对 legacy/unknown 生效） |
| `error.occurred` | terminal 且映射到 transcript code（`model.error`、`context.too_long`、`agent.*`）且未被更具体记录取代；retry 永不 |
| `context.compaction.*` | 仅 `completed`/`failed` terminal 行；`started`/`summary` 不推进未读 |
| `session.model.changed` | 仅当派生 `model.route.changed` 的 registry `inTranscript=true`（fallback/reroute/agent_command；**手动 user_selected 为 false**，按已拍板）；错误驱动合并进 `model.error` 行、路由行不重复 |
| `session.title.changed`、`session.config.changed`、`agent.status.changed{expected}`、`background.*`、`subagent/workflow` 进度 | 默认 false，除非注册表派生码明确 true |
| `permission.requested`、`question.requested` | true（该行已加入 timeline）；`resolved/cancelled` false（仅状态更新） |

- `transcript_seq`/content revision 只在 terminal/instant row 物化时推进；toast/inline-only 绝不制造隐形未读；加不变量测试：`count_content_events_after` == timeline 行数（同一游标）。
- D8 文案更新：不再仅按类型；DB 错误仍返回上次值/0，不退回 seq gap。

#### 4.7.2 Timeline

`TimelineRow` 增统一 `Notice` 变体：`{seq, id, at, category, code, severity, title?, message, data?, actions?, model?, lifecycle?, source_event_id, updated_seq?}`（可选显式 `Error/Compaction/Route` 变体；推荐统一 `Notice` 行 + `code` 区分，最小分支）。`id = notice:{epoch}:{anchor_seq}`；终态到达时在终态 seq 物化一行，v1 不做跨页改写（可选 `updated_seq` 同页更新）。`TranscriptKinds`/查询改为选 terminal+inTranscript 的派生行；历史读取优先从事件+`session_state.notice_records` 派生（必要时物化 `session_timeline_entries`，性能另题）。`notice_rows` 返回完整字段（旧客户端忽略 extra JSON）。错误/压缩/路由/后台失败/智能体退出都能在历史回看。

#### 4.7.3 客户端内核与旧 Web 桥

- **client-core**：`notices: BTreeMap<noticeId, NoticeRecord>`（有界 200/session，保留活跃+最近）；`StateChange::NoticeUpserted`；`NoticeItem` 增 `in_transcript/code/lifecycle/model/links/data/i18n_key/params`；snapshot 按 noticeId 合并而非覆盖数组；选择器：timeline 行（`in_transcript && lifecycle terminal/instant`）、inline（active 状态）、toast、unread 由 hub content revision 定；`SessionView` 增 `status: SessionStatus`；`StateChange::StatusChanged`。
- **旧 Web bridge**：保留旧事件处理一个版本；`handleSessionConfigChanged` 读 `previousModel/switchId/cause`；新增 `session.model.changed`、`agent.status.changed`、typed background 处理；停止 `error:current` 单槽（按 noticeId/errorId 多行）；`handleTitleChanged` 仅在 `applied != false` 时改 title；`snapshot replay` 消费 `session.notices`/timeline 行；旧 `ModelErrorBanner`/`ModelFallbackNotice` 改为从 `NoticeRecord` 映射（或退休，见 §7.5）；`?core=old` 保 fallback（从旧字段合成最低限度 status）。
- **Web 组件**：新增 `NoticeRow`/`SystemNotice` 渲染器（severity 图标、标题、模板消息、data 详情：from→to/tokens/status、actions：compact/switch model/open session/ack）；inline 渲染：重试条、限流倒计时、压缩进度、上下文表、stall banner；**顶部 `SessionStatusPanel` 改为摘要条+弹出面板**（§4.5）；**底部 `StatusBar` 删除 `backgroundTaskCount` 分支与 `status.backgroundTask.*` 文案**（保留连接/恢复中、语音连接、上下文用量、模型/模式/权限、待处理请求快捷入口）；toasts 按 noticeId/coalesceKey 原地替换，从 `i18nKey+params` 翻译；SW 使用服务端本地化 `title/body` 或 `code+params`，`tag=coalesceKey ?? noticeId`，不显示 raw provider 文本。
- **移动端/FFI**：`SessionView.status` + `NoticeRecord`/timeline 行自动经 UniFFI/WASM 暴露；后续 UI 用统一顶部状态（当前 iOS `ChatView.swift`/Android `ChatScreen.kt` 把卡片堆聊天流，列入替换清单）；不新增第二套传输/归约。
- **Store projection**：`session_state` 存 `notice_records`（有界 200）或 `session_notices` 表；保留旧 `errors/notices/compactions` 数组一版供旧客户端（由 NoticeRecord 派生）；按稳定 id 折叠，不按文本指纹；`sessions` 热列 = effective model + optional `model_intended`/`model_fallback` JSON/`last_error_at`；`session_attention` 增 `AttentionKind::Error`（未解决 terminal error/agent crash，优先级在 Permission/Input 之后，按需）。

### 4.8 Relay / 模型网关边界

- **禁止首字节超时重发**：`relay.rs:1102-1141` 的 machine fallback 仅限连接阶段错误（connect refused/DNS/TLS 前等）；`gateway-first-byte-timeout`/`gateway-stream-idle-timeout`/`hub-time-limit`（请求可能已到达上游）不得落入 `open_via_machine` 重发；加回归测试。若未来引入跨源重试/熔断/故障转移，**每次切换必须产出 `session.model.changed{cause:error_fallback|gateway_unavailable|..., trigger_error_id}`** 且不得静默。
- **relay 失败可观测**：在现有 `model_call_audit` 增 `turn_id/model/provider`（可空、加法）；可选 `x-berry-call-id`；`/api/v1/model-catalog/calls` 支持按 session/turn 查询（owner 授权）；relay 自己的 504/429 reasonCode（`gateway-first-byte-timeout`、`gateway-stream-idle-timeout`、`hub-time-limit`、`rate-limit-*`）经错误体/响应头（已有 `x-berry-relay-reason`）传到 runner/adapter 分类为 `gateway_timeout`/`rate_limit` + `origin:relay` + `native_code`。
- **模型错误事件关联**：若 relay 能关联 session/turn（中继请求带会话上下文或由 hub 记录 call→session 映射），产出/补全 error/switch 关联；最小版本先确保 runner 的错误记录带 relay reason 与 model/provider。REST 拒绝（`model_unavailable` 409、`model_relay_unavailable`、`runner_unavailable`、`agent_unsupported`）写 `session.model.changed{phase:rejected}` + `model.switch_refused` 并回返回 `switchId`/`reasonCode`。
- **Codex key-here 修复**：`codex_plan.rs` 处理 `Purpose/reach/held_here/fallback`；`build_codex_injection` 返回 None 时必须把 `src_<id>:<model>` 解析成原生 `thread/start.model` + gateway/provider，不把选择器字符串发给 provider。
- **Relay 审计只读**：`/api/v1/model-catalog/calls` owner-only 且只按 machine 过滤的问题补 session/turn 过滤；不在公共文档暴露内部源。

### 4.9 与现有架构组件的契合

| 组件 | 现状 | 本计划改动 |
|---|---|---|
| 事件日志 `session_events` | typed payload；信封字段半闲置 | §4.2 扩展；集中填 envelope；append-only 不变 |
| `berry-domain` `fold_delta`/`OutboxIntent` | 无生产调用；仅 3 notify 意图 | 接入生产；新增 `NoticeRecord`/`SessionStatus` 派生、`QueueOutbox`、`UpsertModelTransition/AgentStatus/Compaction/NoticeRecord`、`SetTitle` |
| `event_class` | 21 类型静态表 | 新 `is_content_event_v2`/payload-aware；旧表保留一版给旧端/SQL；golden parity |
| Outbox | 4 变体无消费者/无表 | `notice_outbox` + planner + worker（§4.6） |
| store projection | 单独 reducer；50-cap；文本指纹 | 应用 domain effects；`status_summary`/notice_records；按 id 折叠；timeline 行 |
| client-core/wasm/FFI | `NoticeItem` 缺字段、无界；snapshot 覆盖 | `NoticeRecord` map、有界、`SessionView.status`、`StateChange`、snapshot 合并、wasm 重建门禁 |
| berry-mcp / session tools | notify 不进日志；title 部分锁；模型无工具 | `notify`→Notice 事件+outbox；title 统一锁；模型变更走 switch service；工具响应带 `{ok,noticeId?,applied?,reasonCode?}` |
| hub 路由 | model/title 手动无事件；拒绝只回 REST | switch/title service 化；emit events；返回 switchId |
| relay | 无事件/只审计；首字节超时重发 | §4.8 |
| alerts | 5 项内存检查+中文 | `alert.*` NoticeRecord + planner + 持久冷却；stall 纳入 |
| 旧 Web bridge | 合成历史/单槽 | 消费 NoticeRecord/timeline/status；兼容一版后退休 |
| 旧 TS hub | 仅参考 | 不新增工作 |

### 4.10 适配器映射矩阵（目标）

| 场景 | Claude 2.1.358 | Codex v2 schema | DSH 0.3.0-rc.5 | Pi | Hub/Relay | 目标事件→NoticeRecord |
|---|---|---|---|---|---|---|
| 压缩开始 | `system/status{compacting}`→Started{trigger:auto_pressure} | `item/completed contextCompaction`→Started{id, trigger:unknown} | `compaction-start{id,sourceCommandId}` + native trigger | `compaction_start`→Started | — | `context.compaction` started（inline，不未读） |
| 压缩完成 | `compact_boundary{pre,post}`+summary→Summary+Completed（duration 派生） | `contextCompaction`/`context/compacted` 仅 id → Completed（tokens 从邻接 usage 推或 null） | summary 带 model/provider/usage/maxTokens/shadowed*→Summary；end→Completed；保留字段/推 tokensAfter | `compaction_end{summary,estimatedTokensAfter}`→Summary+Completed | — | terminal completed→行 |
| 压缩失败 | `status{compact_result:failed,compact_error}`→Failed（+error link） | 压缩失败/`/compact` error→Failed；timeout 关联 | `compaction-end{error}`→Failed；overflow 循环耗尽→Failed+`error.occurred{context_length}` | `compaction_end{error\|aborted}`→Failed | — | terminal failed→行+push |
| 限流告警 | `rate_limit_event` 保留 `allowed+at_limit`；typed RateLimitRecord（model/provider）；后续 allowed resolve；api_retry rateLimits | `account/rateLimits/updated` 全字段 → typed UsageRateLimit + extra | `llm/retry` 429：读 `failure.status/providerRetryAfterMs/requestId`；typed ErrorRetry；**不发重复 notice** | `auto_retry_start/end`→ErrorRetry | relay 429 reasonCode → rate_limit 记录 | `usage.rate_limit`→`model.rate_limited`（inline/toast；exhausted 行） |
| 504/网关超时 | `system/api_error`/`api_retry{error_status:504,retry_delay_ms}`→ErrorRetry；合成错误/result→terminal；传 api_error_status/code | `error{willRetry,codexErrorInfo:{httpStatusCode:504}}`→ErrorRetry/Occurred；传 status 给分类器；`turn/completed failed` | `llm/retry` 504 经 `failure.status`；`turn/end error` 带 status；`HTTP_504` 映射 | `auto_retry_start/end`→ErrorRetry/occurred | relay 504 reasonCode→origin:relay；禁重发 | `error.retry`/`error.occurred{gateway_timeout,status:504,model}`→`model.error`（retrying inline→terminal 行+push） |
| 模型切换（用户） | 无原生；hub `POST /model`→`session.model.changed{applied,user_selected}`+config 镜像 | 同左 | 同左；`config_option_update` diff→applied；`set_config_option` 确认 | hub only | **Hub switch service**（POST/PATCH）；catalog plan fallback 发 spawn_fallback | `session.model.changed`→`model.route.changed`（toast/状态，不进转录） |
| 模型切换（原生） | `--fallback-model`+`warning{original_model,fallback_model}`/`model_fallback*`/`message.model` diff→`error_fallback|config_sync` | `model/rerouted{fromModel,toModel,reason,turnId}`→`provider_reroute`；`thread/settings/updated` diff→`config_sync`；保留 config 镜像 | `model/selection`+注入 `[model changed...]`→`session.model.changed`；`modelSwitchNotice` 桥接；`MODEL_SWITCH_COMPACTION_FAILED`→rejected context_length | 无 | Hub spawn fallback/restore；codex_plan purpose/reach/fallback | `session.model.changed`→`model.route.changed`（fallback/reroute 行+push+外发） |
| 模型切换被拒 | — | settings/model 被拒 | `set_config_option` 失败/MODEL_SWITCH_COMPACTION_FAILED | — | Hub 409/unavailable/unsupported→`phase:rejected` + `session.launch_failed` | `model.switch_refused`（toast+inline，不进转录） |
| 标题 | `change_title` MCP→hub 锁写 | `thread/name/updated` 含 null/clear→`SessionTitleChanged` | `session_info_update.title`→事件（hub 锁检查） | `setTitle`→事件/clear | hub 自动标题；**手动 PATCH 发事件 actor:user**；MCP 锁原子 | `session.title.changed` 状态；可选 toast |
| 智能体异常/退出 | spawn 失败/非零退出/信号捕获→`agent.status.changed`+ErrorRecord{agent_exited,exitCode,signal}；不再 provider_error | EOF/exit/`thread/status systemError`→status+error；捕获 exit code | `blocked`→status blocked+ErrorRecord；`interrupted`→interrupted（非 cancelled）；EOF | 进程退出/EOF→status | hub runner 断线/重启→agent.status.changed{crashed,runner_*} + turn end reason | `agent.status.changed`→`agent.exited`/`agent.abnormal` |
| 上下文过长 | result `prompt_too_long`+更广上下文词→ErrorOccurred{context_length,model,context}；链接 compaction | `contextWindowExceeded`/badRequest prompt too long→context_length | `CONTEXT_WINDOW_EXCEEDED`/`MODEL_SWITCH_COMPACTION_FAILED`→context_length；传 status | 错误文本→context_length | — | `error.occurred{context_length}`→`context.too_long`（行+push+提示） |
| 上下文溢出/爆炸 | usage input+cache+modelUsage.contextWindow→UsageRecord | token_count{contextTokens}+modelContextWindow→UsageRecord | usage_update{used,size}+provider usage→UsageRecord | usage{contextWindow} | domain 按 usage.updated 派生 80/95/100%+跳变 | 派生 `context.overflow`（inline；critical 行+push） |
| 后台任务 | `system/background_tasks_changed` 快照/`task_started/progress/notification`/`run_in_background` 工具→`background.*`；补 cwd/状态 | 回合结束未闭合工具 handoff（weak）；补字段 | bridge job started/finished（`bash-*`/`wf-*`） + handoff | 工具后台/handoff + `flush_lost` | hub runner 断线/离线→`background.lost`；重连 hello `background_alive` 保活 | `background.*`→SessionStatus（不转录）；`background.task.attention/failed/lost` 通知 |
| 子代理/工作流 | `subagent.*`/`workflow.*`；镜像去重 | collab items→`subagent.*`；workflow 镜像 | `subagent/start|end`→`subagent.*`；workflow | 同 | hub 投影 | `SessionStatus` 分区/计数；失败→`agent/subagent/workflow` 通知 |
| 目标/任务/等待 | goal/plan 工具→`goal.*/plan.*`；权限/提问 | plan/`turn/plan/updated`、goal | session_info/goal；permission/question | 同 | `session.tasks.changed`/`prompt.wait_changed` | `SessionStatus.goal/plan/waiting/scheduled_tasks` |
| Agent notify | — | — | — | — | session-tools/MCP notify→`Notice{code:"agent.notify",inTranscript:false}` 事件 | `agent.notify`（外发 NoServerChan，无转录） |
| 停滞 | — | — | — | — | hub-only 时钟（runner 默认 off）；visible progress + phase；notice+alert | `turn.stalled`（行+push+NoServerChan） |
| 其他模型错误 | auth/overloaded/etc 分类器 | spend/policy/modelNotFound 映射 | AUTH/INVALID_CREDENTIAL/SERVER/TRANSPORT/QUOTA 映射 | terminal 过分类器 | — | `model.error` / `model.auth_failed` / `model.quota_exhausted` |

### 4.11 边界与规则（必须测试）

1. **迟到/重复/乱序**：event_id 幂等；NoticeRecord 合并优先级 `terminal > resolved > updated > started`；terminal 后的迟到 started 忽略；重复事件不重推（outbox 唯一键）。
2. **error/switch 先后**：按 `errorChainId`/`switchId` 关联；error 先到、switch 后到 → 更新 error 记录消息为合并版（`switched from A to B`）；switch 先到（用户切）→ error 用当前模型；**不编造 from**。
3. **重试后成功**：`error.resolved` 将 `model.error` 置 resolved，inline 清除；从未 terminal 不产生 transcript 行、不推送；若同 turn terminal 失败后 fallback 成功，可同时留 terminal error + route 变更（route 成功关闭）；按已拍板合并/不重复行策略处理 transcript。
4. **Claude `allowed`**：仅有活跃 warning 时才 resolve；`allowed+at_limit:true` 保持 warning/exhausted；dedupe 按状态元组非 raw JSON。
5. **缺 resetsAt / 时钟偏斜**：无 resetsAt → 固定 60s 窗口键；已过期 → now+60s；以 hub 时钟为准并记录 event timestamp vs ingestedAt 偏差。
6. **504 来源**：relay（`origin:relay`, reason）、gateway（`origin:gateway`, status 504）、upstream provider（`origin:provider`）都归 `gateway_timeout`，用 `native_code` 区分；如加 `x-berry-call-id` 可连审计。
7. **流式输出后报错**：保留已输出文本；error notice 在末尾 seq；UI 放在已有文本后；不重复 turn-failed 行。
8. **blocked/cancelled/aborted**：DSH `blocked` → `agent.abnormal` + failed；用户 cancel/steer → `turn.cancelled` 外发抑制（状态/转录按策略）；`interrupted`（runner 重启/断线）→ `agent.exited/abnormal` 且通知。
9. **compaction + context_length 同时**：共享 compactionId/errorChainId；进行中收到 context_length 则 `context.too_long.links.compactionId`；failed + too_long 不双推（合并或路由到一条）；overflow 警告在压缩中可抑制。
10. **stall 与 phase**：`awaiting_human`/`retrying`/`rate_limited`/`compacting`/`background_working` 不报 stall；只有 foreground 无可见进展才计时；可见进展集合见 §4.5.2.8。
11. **旧数据/旧 runner**：无 code notice → `diag.legacy.notice`；`inTranscript:true` 成行、不推送；旧 `usage.rate_limit` raw 对象 tolerant 解析；无 model 的旧 error 用 `session.model` 且标 `modelResolvedFrom`；旧 compaction trigger alias；旧事件无 duration 时派生。
12. **未知/未来 code**：`spec()` 未知→`diag.unknown.<code>`，用 payload title/message、severity 默认 info、inTranscript 默认 false、**不推送**；不崩溃。
13. **大小/坏数据**：信封 2MiB；字段上限 §4.6.3；UTF-8 字符边界（历史 crash 教训）；坏事件跳过并计数/记录索引，不整批拒；单事件重试/死信。
14. **多租户/namespace/bot**：namespace 从 session 行解析；`alert.*` Global（default namespace/owner）；跨 namespace 隔离；可见性 per `(namespace, sessionId)`。
15. **agent notify**：脱敏、每会话限速、大小上限、10min 去重、NoServerChan、audit event、不转录。
16. **Replay/断线重连**：spool replay 只更新投影/未读/audit，不外发；实时新事件照常一次；补发完成后重新校准终态；hub 重启恢复 outbox/state。
17. **Hub 重启**：outbox/deliveries/state 持久；visible-progress 内存可丢但记录回退（`say_if_quiet`/`silence`）；stall 不因重启误报（记录 `turn_activity` 回退）。
18. **Title 锁**：锁定标题拒绝 agent rename（409 `title_locked`）；runner title 事件在锁定时规范化为 `applied:false`+当前 title；手动用户变更可覆盖并更新锁；clear 发 `cleared:true`。
19. **运行中切换**：Claude/Codex 每回合配置下一回合生效 → `appliesTo:"next_turn"`，在下一个 `turn.started` 兑现或文案注明下回合；Codex reroute 是 `current_turn`；用户中途切模型排队并在回合开始发 applied。
20. **未知 model/window**：`context.overflow` 仅当 tokens>0 && window>0；`context.too_long` tokens 可未知（显示 `?`）；model 显示回退 canonical alias。
21. **后台任务**：`promoted` lost 静默；snapshot 原子替换；终态清 `needs_user_action`；镜像去重；等待≠运行；`background.attention` 只发一次/任务/attentionAt；后台运行中不误触发 stall，后台完成失败才通知；后端/前端计数同口径。
22. **SessionStatus**：`SessionStatusState` 纯函数；epoch reset 清空；同一事件序列四端（domain/store/client/wasm）一致；空状态 `line` 为空且 `activity=idle`；列表 DTO 的 summary 与详情 view.status 一致（同一函数）。

---

## 5. 用户场景逐条验收（场景 → 事件 → 通知 → UI）

| 用户场景 | 来源事件 | 派生 NoticeRecord / 字幕 | 默认通道与文案 | UI / 状态 | 验收测试 |
|---|---|---|---|---|---|
| **上下文压缩** | `context.compaction.started/summary/completed/failed`（补 trigger/model/tokens/duration） | `context.compaction`：started/summary=inline；completed/failed=terminal | completed 行：`Context compacted: {before} → {after} tokens ({trigger}, {durationMs}ms)`；failed：行+push `Context compaction failed: {error}` | 摘要行显示「压缩中」/完成行进时间线；顶部状态可看进度/结果；不增加未读直到 terminal | 四事件夹具+unread/timeline 行数一致性；DSH 字段保留；Codex 无 detail 标 unknown |
| **模型报错** | `error.retry/occurred/resolved`（带 model/provider/status/kind/native_code/origin） | `model.error`（按 errorChainId；retrying inline → terminal row） | retrying：`{model}: {errorKind} (HTTP {status}) — retrying {attempt}/{max} in {sec}s`；终态：`Model {model} failed: {errorKind} (HTTP {status}) after {attempt}/{max}`；push 标题由 kind+status 生成，不再一句 "Model error" | 错误行+行内重试条+顶部活跃通知+push/TG/webhook；session 列表可选 error attention | 分类矩阵（401/403/429/402/503/529/504/500/502/404/413/400/context 全文案）；error push 文本含 model/kind/status；无原始 provider body |
| **模型切换 from→to** | `session.model.changed{ModelTransitionRecord}`（手动/PATCH/spawn fallback/Codex reroute/Claude fallback/DSH selection/拒绝） | `model.route.changed` / `model.switch_refused`（绑定 errorChainId/switchId） | 手动：toast/状态 `Model switched from {from} to {to} ({reason})`（不进转录）；fallback/reroute：转录行+push+webhook/TG；拒绝：toast `Cannot switch to {to}: {reason}` | 顶部摘要/状态面板显示当前模型与切换；侧栏；时间线仅 fallback/reroute | hub 手动 POST/PATCH 发事件；spawn fallback 线程化；Codex reroute from/to；DSH selection；from 未知不编造；同 turn 连切 |
| **模型报错 + 切换**（核心诉求） | `error.occurred` + `session.model.changed{cause:error_fallback/provider_reroute, reason.trigger_error_id}` | `model.error` terminal（与 switch 互链；**合并成一条终态行**，路由行不重复进转录）；`model.route.changed` 仍存在状态/事件里 | 终态行：**`Model {from} failed: {errorKind} (HTTP {status}) — switched from {from} to {to}`** | 时间线一行含从→到；顶部显示新模型；push 同文案 | error 先到/switch 先到两种顺序；合并后只有一条 terminal 行、一次 push；`links.switchId`/`switchedFromErrorId` 存在 |
| **title change** | `session.title.changed`（+previous/actor/reason/cleared/applied/locked） | `session.title.changed` state（不进转录；按策略可选 toast） | 手动/agent/auto 更新状态，toast 可选 | 侧栏标题即时更新；锁定时 agent 改名 `applied:false` 不覆盖；清除恢复默认标题；客户端忽略 applied:false | 手动 PATCH 发事件 actor:user；runner title 绕锁被规范化为 applied:false；Codex clear；无变化不发；旧客户端仍能读 title |
| **模型限流** | `usage.rate_limit` typed（+ `error.retry{rate_limit}` / `error.resolved`） | `model.rate_limited`（warning→exhausted→resolved；per-window key） | 行内倒计时 `Rate limited on {model} ({limitType}); resets {resetsAt}`；exhausted 行+push `Rate limit reached on {model} — retry after {retryInSec}s` | 行内限流条、顶部活跃通知、exhausted 才进时间线/推送；新窗口新 key | Claude allowed+at_limit 保留/后续 allowed resolve；Codex secondary/credits；DSH 不双报；缺 resetsAt/past resetsAt 处理 |
| **504 模型报错** | `error.retry` / `error.occurred{kind:gateway_timeout, http_status_code:504, model, native_code, origin}` | `model.error`（retry inline → terminal row） | retrying/终态文案显示 `gateway_timeout (HTTP 504)`；relay 原因以 `native_code` 内部区分、对外仍只展示规范化字段（不露内部源） | 时间线错误行；顶部状态；push 标题区分 504 | 分类器 status/whole-token 边界；Claude api_error_status、Codex 先取 status、DSH failure.status、relay reasonCode、Pi；relay 首字节超时不重发回归 |
| **智能体异常** | `agent.status.changed{blocked/unavailable/interrupted/crashed}` + `ErrorRecord{agent_abnormal/unavailable/blocked/execution_error}` | `agent.abnormal`（terminal row+push） | `{agent} abnormal: {reason} (phase)`；含 exit/signal 时展示 | 时间线行+行内状态+顶部+push | DSH blocked 有 ErrorRecord+status；interrupted 不映射 cancelled；warm-idle 不丢 error/status；ACP 每 turn 独立 error id |
| **智能体退出** | `agent.status.changed{exited/crashed}` + `ErrorRecord{agent_exited, exit_code, signal}` + `turn.ended{error_id,exit_code,signal}` | `agent.exited`（expected info/审计；unexpected error row+push） | `{agent} exited (code {exitCode}, signal {signal}) during {phase}` | 时间线行（unexpected）+顶部状态+push；expected 仅审计/状态 | 退出码/signal 捕获（spawn/exit/EOF/runner 断线）；capability 区分 expected（用户 stop）与 unexpected；不再 provider_error |
| **上下文过长** | `error.occurred{kind:context_length, model, context}` + 可选关联 compaction failed | `context.too_long`（terminal always） | 行+push：`Context too long for {model}: {tokens} tokens (window {window}). Compact history or start a new session.` | 时间线行+顶部活跃通知+push；不自动压缩（已拍板） | 全文案正则（Claude/DSH/Codex/Pi）；tokens/window 缺失显示 `?`；与 compaction 互链；不双推 |
| **上下文爆炸/溢出** | 无 wire 事件；由 `usage.updated` 派生 | `context.overflow`（80/95/100% + 跳变 >40pp / 增量 >50%；可配） | 行内/顶部 `Context {percent}% full ({tokens}/{window}) on {model}`；critical 行+push；explosion 带 `(rapid increase)` | 顶部上下文表/状态；critical 进时间线+push；80/95 仅 inline/状态 | 阈值/跳变推导测试；每 `(turn,model,threshold)` 一次；tokens/window 缺失不报；压缩后回落不误报爆炸 |
| **后台任务运行中** | `background.started/updated/finished/attention/snapshot/lost` | `background.task.attention/failed/lost` 通知；`background.*` 进度仅状态；**计数是 SessionStatus 派生** | 顶部摘要照 (rich)：`运行中 · 工具执行 · 后台任务 1 · 等待处理 1`；attention：toast+push `{task} needs attention`；failed：行+push；成功静默 | **顶部摘要条+弹出面板是唯一入口**；底部 StatusBar 无后台任务文案；面板列表含 status/command/耗时/等待/exit/output；最近完成折叠；子代理/工作流独立分区；列表 spinner/tooltip 同源 | 1/多任务计数；waiting/blocked 不算运行；needs_user_action 清除；promoted 静默；snapshot/epoch reset；镜像去重；底部无 backgroundTaskCount；四端 status golden |
| **子代理/工作流** | `subagent.*`、`workflow.*` | 失败→`agent.abnormal` 类/子代理失败通知；成功静默 | 失败行+push；完成只更新状态 | 顶部摘要显示 `子代理 N`/`工作流 N`；面板分区含 title/status/model/progress/tokens/耗时；不堆聊天流 | 镜像不去重测试；终态收口；workflow backgrounded 视为 active；移动端读 SessionView.status |
| **目标/任务/等待** | `goal.updated/cleared`、`plan.updated/removed`、`permission.*`、`question.*`、`prompt.wait_changed`、`session.tasks.changed` | 状态派生（goal progress/tasks completed/total/waiting/scheduled） | 摘要：`目标 3/5 · 任务 2/7 · 待确认 1 · 待回答 1`；无项不显示 | 顶部摘要 + 面板分区；permission/question 原有交互保持；scheduled_tasks 单独小节 | 计数来自事件非聊天归约；plan/goal 更新实时；权限/提问清空归零；列表 DTO summary 一致 |
| **Replay/混版** | 任意 | 补发不重复外发；未知 payload/code 安全降级 | 不重复 push/toast；未知 code 只 toast 不推送 | 重连后状态/未读一致 | replay 窗口内 live 事件仍通知一次；旧 JSON decode；mixed-version 矩阵 |

---

## 6. 协议、迁移、UI、测试与灰度

### 6.1 协议 v1 加法演进与兼容前置

1. 新 payload（`session.model.changed`、`agent.status.changed`）保持 `schemaVersion=1`；旧读者解 `Unknown`；旧 hub 存 `Unknown`；旧客户端忽略。上线顺序 hub → web/wasm → runner。
2. 既有 payload/record 新字段均 `#[serde(default)]`/Option；旧 JSON 可解；未知字段忽略；`deny_unknown_fields` 不得用于新 struct。
3. `usage.rate_limit` 双写一版：保留 `info` 原对象 + 新 `rateLimit: RateLimitRecord`（或 type 化 `info` 并 wire 兼容）；`info` 标 deprecated 不改语义。
4. `ErrorRecord.origin` 归一 + `nativeOrigin`；旧字符串可解；无已知消费者。
5. `Notice.code` 仍 String；新可选 typed 字段；未知 code 客户端 fallback。
6. 暴露面：`SessionView` 增 `status: SessionStatus` 与 `notices`/timeline `Notice` 行；`SessionDto` 增 `statusSummary`；旧 snapshot 数组保留一版；新 WS/SSE 可选 `notice.upserted`/`status.updated` 非持久帧（若加，带 noticeId/seq 语义，老端忽略）。
7. 信封：填 `correlationId/parentEventId/source.attempt/source.model/provider`；形状不变。
8. **前置硬化**：`serde(other)` 补齐；逐事件容错解码（单坏事件跳过+报告，不整批拒）；`Unknown` raw 保留决策（建议可选 `payloadRaw` 或 side table）；ingest/planner 脱敏与字段上限；统一 payload 上限（建议 2MiB，更新 protocol-v1 与 `ws_runner.rs` 一致）。
9. **能力位**：`runner.hello.capabilities` 增 `noticeRecord/sessionStatus/notificationPolicy`；hub 下发 `notificationPlanner`；老 runner/hub 走旧路径。
10. **Schema/golden**：重生成 `rust/schema/berry-protocol.schema.json`；`berry-schema` golden 测试；`berry-testkit` fixtures 扩展；`protocol-v1.md` 增章节（§3.1 分类+通知层、§3.2 schema、§6 relay header、§15.1 手动标题事件、§21 通知章节重写、payload 上限、stall 默认；删除「只有三种事件」）。
11. **混合版本矩阵**：旧 web+新 hub；新 web+旧 hub；旧 runner+新 hub；新 runner+旧 hub；旧快照+新客户端；新快照+旧客户端；显式测未知 payload/code 与缺可选字段。

### 6.2 迁移与 schema（当前最新 `0037`；新迁移用 `0038+`）

- `berry-protocol` 增 §4.2–§4.4 schema + `notice_codes` 表生成（docs/registry parity 测试）。
- 迁移（先查 `migrations/` 与并行线约定；不改已提交文件）：
  - `0038_notice_outbox.sql` / `0039_notification_deliveries.sql` / `0040_notice_state_acks.sql`（或合并），DDL 见 §4.6.5；
  - 可选 `session_notices` 表（`notice_id PK, session_id, code, state JSON, updated_at, expires_at`，索引 `(session_id, updated_at)`）；`session_state` 保留活跃 notices 或派生；
  - `model_call_audit` 加 `turn_id VARCHAR(64) NULL`, `model VARCHAR(128) NULL`, `provider VARCHAR(64) NULL`（可空、加法）；
  - 不改旧表语义；Expand（新表/新列可空）→ Verify（双写/回填/对账）→ Switch Read → Contract（下个窗口清旧数组/旧列，如 7 天后）。
- Backfill：**不重写旧事件**；domain derivation 容忍缺 model、旧 origin、旧 notice code/无 code、旧 compaction trigger、raw rate-limit；可选一次性任务为最近 N 天（如 7 天）物化 notice_records/时间线行；旧会话按需派生前 50 条或读时派生。
- 回滚：只换二进制；新表忽略；关闭 planner flag 回退旧 type-based 通知/推送；无破坏性迁移。

### 6.3 UI 与通知渲染

**Web**
- 顶部：`SessionStatusPanel` 改为摘要条（`summary.line` 本地化渲染：活动/阶段、目标 x/y、任务 x/y、后台任务 N、等待处理 N、子代理 N、工作流 N、待确认/待回答、上下文 %、活跃通知）触发 Popover（手机 Sheet）；内容分区见 §4.5.2.12；只读 `SessionStatus`/`view.status`，删 `chat/sessionStatus.ts` 的工具块扫描/正则逻辑。
- 底部：`StatusBar.tsx` 删 `backgroundTaskCount` 分支与 `status.backgroundTask.one/other`；`HappyComposer`/`SessionChat.tsx:3183` 删 prop；只留连接/恢复、语音、上下文表、模型/模式/权限、待处理快捷入口（权限/提问仍可保留在输入区旁）。
- 时间线：`NoticeRow`/`SystemNotice` 渲染 codewise（severity 图标、标题、模板、data detail、actions）；inline 渲染器：重试条、限流倒计时、压缩进度、上下文 meter、stall banner；`error:current` 单槽删除，多 error 按 noticeId。
- 标题：`handleTitleChanged` 尊重 `applied:false`/locked；session 列表 title 更新。
- `ModelErrorBanner`/`ModelFallbackNotice`：改接 `NoticeRecord`（一版 shim）或退休；删除 `lastModelError/modelFallback/modelPlanStale` 读取与 dead metadata 写入。
- Toast：keyed by noticeId/coalesceKey；重试/限流原地替换；只用 i18n；不显示 raw provider body。
- Service Worker `sw.ts`：使用 push payload 的本地化 title/body 或 `code+params`；`tag=coalesceKey ?? noticeId`；actions；无原始错误文本。
- Locales：新增 `notice.*` key（en/zh-CN/ja/ru）；registry 每个 code 有 i18n key 或英文 fallback；parity 测试。
- `?core=old`：旧路径保留 legacy handlers 一版；从旧字段合成最低限度 status；不白屏。

**移动端/FFI（后续接入，不阻塞协议）**
- `berry-client-core`/WASM/UniFFI 暴露 `SessionView.status`、`NoticeRecord`、timeline rows、selectors；移动端以 `SessionView.status` 为顶部唯一状态；推送 payload 解析新结构且兼容旧结构；`NoticeItem` 字段补齐/有界。

**Push/外发 payload**
- push `data`: `{type:"notice"|legacy, noticeId, code, severity, sessionId, url, params}`；`tag=coalesceKey ?? noticeId`；服务端按 recipient locale 渲染 title/body；不含 secret/raw provider body；`urgent` 无视可见性、`normal` 按同会话可见性、`low` 可见时抑制。
- Webhook JSON：`{schema:"berry.notice.v1", noticeId, eventId, sessionId, sessionTitle, url, category, topic, code, severity, lifecycle, title, text, data (public projection), params, timestamp, source (sanitized)}`；保留 legacy `kind/eventId/title/text/timestamp` 一版。
- Telegram/ServerChan：severity icon + 本地化标题 + 会话名/agent + 本地化正文 + 会话 URL；ServerChan 仅 alert/critical + 持久预算；`NoServerChan` 生效。
- Ack：`POST /api/v1/sessions/{id}/notices/{noticeId}/ack`；inline/banner ack；transcript 未读仍走 `session_read_state`。

### 6.4 测试与夹具

**A. Registry/schema 单元**
- registry 唯一性、alias map、每 code 有 i18n/通道/去重/敏感级/source events；unknown code 行为；`canonical()` 旧码。
- NoticeRecord/NoticeData/NoticeLifecycle JSON roundtrip；旧 JSON fixtures 解码（旧 Notice 无 code、旧 UsageRateLimit raw、旧 ErrorRecord 无 model、旧 title、旧 config）；未知字段忽略；Unknown decode；`serde(other)` 枚举。
- schema golden diff；registry 文档表 parity；公开投影不含 source_id/gateway/native raw。

**B. Domain/store/client-core/wasm golden**
- 扩 `berry-testkit` golden trace（现 26 事件）加 9 组：
  1. model.route.changed 用户切换（init no-op、连切、appliesTo next_turn）；
  2. model.error 504 重试×2→resolved（无行/未读）与重试×2→terminal（一行一推）；error+switch 两种顺序合并；
  3. rate_limited warning→allowed resolved / warning→exhausted 行 / 新窗口新 key；
  4. compaction started/summary/completed/failed；仅 terminal 行/未读；duration 派生；
  5. context.too_long + compaction failed 互链；context.overflow 80/95/100 + 跳变；
  6. agent.status exited/crashed/blocked/unavailable/runner_disconnected；expected vs unexpected；
  7. title changed user/auto/agent/clear/locked 顺序；
  8. stall 6 次；等权限/提问/重试/压缩/后台不 stall；
  9. 后台/子代理/工作流：started/updated/attention/finished、promoted lost、snapshot 替换、镜像去重、goal/tasks/waiting 摘要、epoch reset。
- 四端 parity（`fold_delta`/store rebuild/client-core/wasm）：terminal notice state、timeline rows、unread、inline active、SessionStatus summary/line、重复/迟到/terminal-after-started、checkpoint rebuild。

**C. Hub/通知集成（MySQL）**
- policy 矩阵 code×severity×channel×visibility（同会话可见/其他会话/隐藏/admin 空 namespace）；urgent 不抑制；client_stopped_turn；spool replay 不重复外发、live 事件通知一次。
- 去重/冷却：重复事件、retry 更新、重启持久化、限流窗口、resetsAt 过期、stall cap、model-error 60s、quota 24h。
- outbox 故障注入：worker crash、队列满、超时、4xx/5xx、部分通道失败、TG 重试、dead-letter、单 job 隔离、delivery status API。
- 脱敏：error/permission/agent-notify/URL 中的 secret → webhook/TG/SC/push 不含；transcript detail policy；caps/UTF-8 边界。
- i18n：en/zh/ja/ru snapshot、fallback、agent_label 一致。
- alerts 全走 planner（5+stall）持久冷却 + NoServerChan；agent notify REST+MCP 统一、限速、去重、audit。
- 迁移 0037→新表、回滚二进制忽略新表。
- Hub 手动 model POST/PATCH、title PATCH 产生事件并返回 switchId；列表 DTO summary。

**D. Adapter 真实夹具（Claude 2.1.358 / Codex schema / DSH 0.3.0-rc.5 / Pi）**
- Claude：`api_error` 504 带 status；`api_retry` 504（`retryAttempt/retryWaitMs` 与 snake_case 两版）；`rate_limit_event` warning + allowed+at_limit；`assistant is_api_error_message` 含 `<synthetic>`（断言不持久化 `<synthetic>`）；`result prompt_too_long`；`compact_boundary`；`warning original_model/fallback_model`；非零退出/spawn 失败→agent_exited；`system/background_tasks_changed` + task_started/progress/notification。
- Codex：`error{willRetry, codexErrorInfo:{httpConnectionFailed:{httpStatusCode:504}}}`；429 `rateLimitExceeded`；spend-limit/badRequest/modelNotFound；`account/rateLimits/updated` 带 secondary/credits；`model/rerouted`；`contextCompaction`；`thread/name/updated` 含 clear；EOF；`turn/completed failed`；key_here `src_x:model` 解析回归；`thread/settings/updated` model diff。
- DSH：`llm/retry` 429/504 带 `failure.status/providerRetryAfterMs/requestId`；`turn/end error status`；`blocked`→error/status；`interrupted`；`compaction-start/summary/end` 带 model/provider/sourceCommandId/tokensAfter；`MODEL_SWITCH_COMPACTION_FAILED`；`model/selection`；bridge EOF；`set_config_option` 失败。
- Pi：`auto_retry_start/end`；`compaction_start/end`；`notify`；exit/EOF；context overflow 文案。
- 至少每 adapter 一份真实二进制捕获（现成 fixtures 目录；更新 `event_parity.rs`/`claude_parse.rs`/`codex_polish.rs`/diag tests）。
- 后台/状态夹具：Claude snapshot 增删、task_notification attention/finished、subagent mirror、workflow backgrounded/completed；Codex handoff weak；ACP `job_started`（bash-/wf-）promote lost、`carry_running`、flush_lost；runner_offline background.lost（hub 集成）。

**E. E2E**
- 假网关返回 504/429/context too long → 真 adapter → hub → timeline/snapshot → client view/status → notify/push capture；断言：from→to 合并文案、model 名、attempt 数、resetsAt、tokens、exit code、一条 unread、一次 push、delivery 状态。
- 后台任务 E2E：启动 2 个后台任务+1 个等待 → 摘要显示 `后台任务 1/2 运行中 + 等待处理 1`、底部无文案、面板状态/命令/耗时正确、attention push/toast 一次、finished 后计数回落、promoted 无闪烁。
- 混合版本矩阵与 fuzz/unknown events。

**F. Web/客户端**
- timeline rows（notice/error/compaction/route/background failure），toast 合并，inline retry/limit/compaction/context，i18n snapshot，title lock apply，ack，`?core=old` fallback。
- 顶部摘要行/弹出面板渲染；底部 StatusBar 不存在后台任务文案；session 列表 spinner/tooltip 同源；移动端 `SessionView.status` decode。
- 必需单元：分类器表全行（504/502/503/429/402/413/context 各文案/DSH codes）、error chain id、switch 文案 formatter、compaction trigger、title lock race、relay first-byte timeout no-resend、background count/mirror/promoted/needs_user_action、SessionStatus golden parity。

### 6.5 灰度与开关

| 阶段 | 范围 | 交付 | 门禁 |
|---|---|---|---|
| **E0 协议与兼容地基**（0.5–1d） | `serde(other)` 补齐；逐事件容错解码（若 A-13 已落则复核）；`Unknown` raw 方案；新字段可选；registry skeleton；schema/golden；迁移槽约定 | 协议编译；旧 JSON decode 测试；schema 重生成；混版测试骨架 | 现有测试全绿；新 decode 测试；尚无新 payload 发射 |
| **E1 生产者修复**（2–3d） | ErrorRecord/classifier v2/chain id/model 盖章；`session.model.changed`（hub/PATCH/spawn/Codex/Claude/DSH）；title 所有路径+锁；compaction 字段+DSH bridge；typed rate limit+Claude allowed；`agent.status.changed`+exit 捕获+idle 持久；`streamer.mjs` status 修复；relay reason/禁首字节超时重发；背景记录补 cwd/attention 清除/promoted | adapter 单元+夹具；hub 手动 switch/title 集成；事件日志可见 from→to/504/exit/typed rate/compaction tokens | adapter fixtures 绿；hub 集成绿；relay no-resend；无 UI 回归；不改变旧客户端 |
| **E2 Domain/读模型 + SessionStatus**（2–3d） | 接 `fold_delta` 生产；NoticeRecord 派生+store/投影；timeline Notice 行+TranscriptKinds；payload-aware content/unread；`SessionStatusState` + `SessionView.status` + `SessionDto.statusSummary`；client-core notice/status store+cap；snapshot merge；删 dead `affects_transcript`；session_attention 改口径 | golden trace+四端 parity；timeline 历史行；unread 一致性不变量；status golden（后台/镜像/promoted/attention/goal/plan） | golden/four-end 绿；timeline/unread 测试；旧客户端正常；status summary 在列表/详情一致 |
| **E3 通知管道**（2–3d） | NotificationPlanner；outbox/delivery/state/ack 迁移（0038+）；迁移 notify.rs/push.rs/alerts.rs/bots/agent-notify/stall；持久去重/冷却；per-session visibility WS+SSE；spool-replay 精确抑制；公开投影+脱敏；i18n 服务端渲染；notify/status DB | MySQL 集成、故障注入、policy 矩阵、redaction/i18n 测试；老通道回归 | policy/dedupe/fault 测试绿；重启/多 worker 不重复；replay live 不吞 |
| **E4 UI/Clients**（1–2d） | Web 顶部摘要条+弹出面板+分区；底部去 backgroundTaskCount；NoticeRow/inline；ModelErrorBanner/Notice 接线/退休；SW；locales；`?core=old` fallback；wasm pkg 重建（D10 门禁）；移动端按需接 `SessionView.status` | Web vitest/typecheck/snapshot；browser smoke 9 场景；status panel tests；wasm pkg diff | web tests 绿；old shell；wasm 体积门；摘要行含目标/任务/后台/等待 |
| **E5 灰度/清理/文档**（持续） | hub→web→runner 顺序；capability gating；`BERRY_NOTICE_PLANNER` shadow→on；7 天后移除双写/死组件/旧 `sendOutbox`?（另案）；文档同步；上线验收 | canary 会话；混版矩阵；metrics notice_*/outbox/switch/error；切流收据 | 9+ 场景端到端生产类验收；回滚演练；无回归观察 7 天 |

**开关**：`BERRY_NOTICE_PLANNER`（off→shadow→on；shadow 只计算/记录投递计划不外发）、`BERRY_MODEL_CHANGED_EVENTS`、`BERRY_NOTICE_LEGACY_MIRROR`（默认 on）、`BERRY_CONTEXT_WARN_PERCENT`/`BERRY_CONTEXT_CRITICAL_PERCENT`/`BERRY_CONTEXT_EXPLOSION_DELTA`（默认 80/95/100/40pp/50%，需登记 env 文档以满足 `check-env-docs.sh`）、`BERRY_BACKGROUND_TERMINAL_RETENTION_MS`（默认 10min）。新 env 一律在 `architecture.md §4`/`hub.env.example` 登记并通过 `check-env-docs.sh`。

**回滚**：二进制回退（新表忽略）；planner 关闭回退旧 type-based notify/push/alerts；model.changed 事件可停发（flag）但已派生记录仍可读；无破坏性迁移。上线顺序 hub → web → runner；hub 先行能解旧事件并存新 payload；runner 后行只发 hub 已认识的字段。

### 6.6 数据回填、清理与双写

- **事件**：不重写旧事件；domain 派生兼容旧形状。
- **读模型**：`session_state` 的 notice_records/status_summary 对新事件实时更新；旧会话读时派生最近 50 条或后台可选回填最近 7 天；时间线历史行可从旧 events 派生。
- **旧客户端**：`session.metadata.lastModelError/modelFallback/modelPlanStale` 不再写入（Rust 从未写过，无回归）；旧 Web 缓存 bundle 无 banner 仍是现状；新 Web 一个版本 shim 可将首/末 NoticeRecord 映射到旧 props，然后删除组件。
- **双写窗口**：`session.model.changed` + `session.config.changed`；`rateLimit` typed + `info` raw；新 timeline `Notice` 行 + 旧 `errors/notices/compactions` snapshot 数组；旧 timeline 字段保留。7 天 100% 新客户端后清 dual-write/旧数组/死组件。
- **清理**：outbox sent 7d、deliveries 30d、acks 30d、status 活跃缓存有界；旧 metadata 读取/写入删除。

---

## 7. 对 2.0 计划文档的落地修订（本批已同步）

1. **`berry-2.0-rust-redesign.md`**
   - §3 新增 `### 3.3 统一 Notice / 状态变化模型`（摘要 + 链接本文件）；说明 typed events 为事实、`NoticeRecord` 派生、registry、planner/outbox、`SessionStatus`（聚合状态不是事件）、公开投影/对外文案铁律、replay 精确抑制。
   - §5 统一链路：把 outbox 段落细化为 `notice_outbox/notification_deliveries/notification_state/notice_acks` + planner worker 重试/死信/状态可查；ingest 事务内写 outbox。
   - §6.1 读模型：加 `Notice` timeline 行（code/severity/lifecycle/model/data）、`SessionView.status`/`SessionDto.statusSummary`、D8 的 payload-aware 修订。
   - §6.2 数据库表：加 notice 表与 `model_call_audit.turn_id/model/provider`；关联迁移槽在 0037 之后。
   - §11 波次：新增 **Wave 2.5（统一事件/通知/会话状态，W5-6）** 或并入 Wave 2 行（E0–E4）；标注与 Wave 1/2 共享 `berry-domain` 接口。
   - §13 DoD：增加 9+ 场景端到端、四端 NoticeRecord/SessionStatus golden、outbox 故障注入、回滚。
   - §14/参考：链接本文件。

2. **`berry-2.0-architecture-plan.md`**
   - 头部加 `2026-12-30 统一事件/通知/会话状态计划（W5-6）` 指针。
   - §3 波次总览：W5 行增 `W5-6 统一事件/通知/会话状态（独立细节见本文件）`，粗估 +2–3d 视拆分。
   - §4 W5 末尾新增 **`W5-6 统一事件、通知与会话状态`** 摘要（E0–E5 工作包 + 指向本文件）。
   - D7 修订：明确 hub 单一 stall 权威 + 用 `SessionStatus.phase`/可见进展集合（compaction/retry/background 不算沉默、等待人暂停）；与对话不稳 §9.1 的 idle-only 升级是不同维度，不冲突；runner 只上报 phase。
   - D8 修订：改为「`NoticeRecord.in_transcript && terminal/instant` 才计内容/未读」的 payload-aware 口径（旧 `CONTENT_EVENT_TYPES` 保留一版）；DB 错误返回上次值/0。
   - D9/D10/D11 与审计一致不再重复；D1/D12 按审计收据；新加 D14–D21 见 §8。
   - §8 ID 总映射：加 `UE-01..UE-20`、`SS-01..SS-12`、`W5-6A..F` 映射。
   - §10 阅读顺序：加入本文件与统一事件/通知研究结论。
   - 修正 protocol-v1 旧值（手动标题、三种通知、payload 上限、stall 默认）在规范文档同步（见下）。

3. **`berry-2.0-master-backlog.md`**
   - Track 2 表格新增 **Wave 2.5** 行（W5-6：统一事件/通知/会话状态，状态=计划，退出条件=本文件 §7 DoD）。
   - 「仍未做」加 W5-6 初始状态（本文件所有 E0–E5 未开始）；「2026-12-30 深化收口」不写完成。
   - 审计修订表 / 决策台账：加入 D14–D21/U-D1..U-D25 与本文件决策行（状态已拍板/推荐待确认）。
   - 下次收据记录 E0–E5 的 commit + 测试命令 +（如上线）部署收据。

4. **`rust/docs/protocol-v1.md`**（实施时按 E0/E1 同步）
   - 新增统一事件/通知章节与 `session.model.changed`/`agent.status.changed`/`NoticeRecord`/`notice_codes`/`Notice` timeline 行/`SessionStatus`/`statusSummary`；ErrorKind/origin 归一表；compaction/rate-limit/title/turn-end/notice 扩展字段。
   - 改正 §15.1（手动 title 必须发事件 + 锁语义）、§21（删「只有三种事件」，改 registry/planner/outbox 描述）、payload 上限、stall 默认。
   - `x-berry-relay-reason` 已有；`x-berry-call-id` 只有实际才写；附公开投影/脱敏规则与迁移编号。

5. **`rust/docs/architecture-constitution.md`**
   - G1 补充：**用户可见状态变化（模型路由、标题、智能体状态、后台任务非内部细节）必须能从事件日志重建**；控制面元数据表可留存非可见元数据；禁止第二套通知真相。
   - G6 补充：`event_class` 内容分类 + `notice_codes` 通知元数据同为唯一真源。
   - G4/G11：outbox/planner 异步投递，不在 ingest 做网络 await；告警/关闭必须经 planner + delivery state + `/notify/status` 闭环。

6. **`rust/docs/architecture.md` / `pitfalls.md` / `development.md`**
   - architecture：§3.10–3.19 补统一事件通知/状态架构、SessionStatus、registry、outbox 表、env 变量（`check-env-docs.sh` 同步）；文档地图加本文件。
   - pitfalls：新增结构化分类原则（先 status/code 后文本、整词边界、504 不被吞）、注册表唯一、不按文本指纹折叠、replay 不用 Origin 一刀切、后台计数/镜像/attention/promoted、`needs_user_action` 清除、公开投影不泄源。
   - development：迁移槽协调（0038+）、共享文件/单 owner 提醒。

7. **本地知识库副本**（`~/code/test/文档/技术调研/`，不进仓库）：新增 `Berry-2.0-统一事件与状态架构-2026-12-30.md`（本文件同步副本，链接改写为 `../../../berry-bot/rust/docs/...`）；在三份既有本地计划头部补「2026-12-30 统一事件/通知/会话状态（W5-6）」链接；审计副本补 addendum 指针。

---

## 8. 决策台账、推荐默认与开放问题

### 8.1 已拍板（用户 2026-12-30 确认）

| # | 决策 | 结论 |
|---|---|---|
| U-D1 | 统一事件/通知形态 | **类型化 BerryEvent = 唯一持久事实；berry-domain 派生 NoticeRecord；notice_codes 注册表；单一 NotificationPlanner + 事务性 outbox/delivery/ack**；保留现有 typed 事件，不用单一 notice 事件替代 |
| U-D5 | Berry 运行时自动回退 | **暂不做 Berry 自控的运行时自动回退**（504/429/context 自动换模型不在此期）；只记录 手动切换 / provider 原生 reroute/fallback / 计划期 spawn fallback；预留 `error_fallback` cause + `triggerErrorId` 字段，未来再做需单独立项（含上限/恢复/成本护栏） |
| U-D4 | 模型报错+切换呈现 | **合并成一条终态行**：`Model {from} failed: {errorKind} (HTTP {status}) — switched from {from} to {to}`；`model.route.changed` 仍作为状态/事件存在但不另出转录行 |
| U-D7 | 上下文阈值与动作 | **80% info / 95% warning / 100% critical + 跳变阈值（单次 >40 百分点或 token 增量 >50% 视为 explosion）**，均可配；100% **不自动压缩**，只提示建议；实际 `context_length` 报错出 `context.too_long` 终态行 |
| U-D10 / U-D2 | 顶部状态面板与摘要 | **摘要条 + 弹出面板（桌面 Popover / 手机 Sheet）**；摘要行必须**信息丰富**：活动/阶段、目标 x/y、任务 x/y、后台任务/等待处理、子代理、工作流、待确认/待回答、上下文 %、活跃通知；不是只写「会话状态」 |
| U-D6 | 后台/子代理/工作流通知默认 | **失败/等待推送（toast + push/webhook/TG），成功完成静默只更新状态**；`background.*` 进度永不 toast/push/转录 |
| U-D20 | 手动切模型/标题展示 | **toast/状态更新，不进转录**；手动切模型推隐藏时推送（可选统一按状态）；标题变化只更新侧栏/状态（agent/auto 不转录） |

### 8.2 推荐默认（已写入方案；未反对即按此执行，可随时改）

| # | 决策 | 推荐/默认 | 影响 |
|---|---|---|---|
| U-D2 | `inTranscript`/未读 | registry + lifecycle：只有 `inTranscript && terminal/instant` 计内容/未读；toast/inline-only 不产生未读；invariant 测试 | 未读与 timeline 一致 |
| U-D3/U-D16 | 模型切换事件与兼容 | 新 `session.model.changed` + 旧 `session.config.changed` 镜像一个版本；alias map 一版；老客户端忽略新 payload | 兼容/降级 |
| U-D8 | 后台任务计数口径 | 按推荐：`background_running` 只数 `command/monitor/background_task/heartbeat` 且 active；`waiting/blocked/needs_user_action` 单列 `background_waiting`；子代理/工作流各自计数并从 background 镜像去重；顶部摘要分别展示（满足「信息丰富」，必要时可加合并总数） | 计数语义/UI/list spinner |
| U-D9 | Outbox 表与迁移槽 | `notice_outbox/notification_deliveries/notification_state/notice_acks`（可合并迁移）；接在 **0037** 之后（0038+），与并行线先约定；可加 `session_notices` | 迁移/回滚 |
| U-D10b | 标题默认 | 手动改名更新标题并锁定；agent 锁定时拒绝并在事件 `applied:false`；clear 解锁；自动/agent 标题不转录 | 状态/权限 |
| U-D11 | i18n 渲染 | 事件/NoticeRecord 带 key+params；客户端按 locale 渲染；hub 对外通道按 recipient/global locale（en/zh-CN/ja/ru，英文 fallback 写 message） | 多语言/测试 |
| U-D12 | Replay 外发 | spool replay 只投影/未读/audit，不外发；live 事件在重连窗口仍通知一次；按显式 replay 标记/水位而非 `Origin::Replay` | 防重/防吞 |
| U-D13 | Agent notify | 走 `Notice{code:"agent.notify",inTranscript:false}` + planner（NoServerChan、10min 去重、限速、脱敏、audit） | 安全/审计 |
| U-D14 | 旧 Web 死 metadata | 一个版本 shim 接 `NoticeRecord` 或退休 `ModelErrorBanner/ModelFallbackNotice`，清理 dead metadata 读取/写入 | 旧壳 |
| U-D15 | 模型身份 | `ModelRefRecord` 规范模型名/显示名；alias/`[1m]`/`src_x:model` 归一放 protocol；对外只显示 displayName，不露内部源 | 文案/安全 |
| U-D16 | 旧 notice code | alias 表保留一版；未知 custom 走 `diag.unknown.<code>` 不推送；新 code 需 registry 评审 | 兼容 |
| U-D17 | `Unknown` raw payload | 建议保留 raw（可选 `payload_raw` 或 side table）用于重放/诊断；若暂不做需在文档明确丢弃；前置：逐事件容错解码 | 前向兼容 |
| U-D18 | Relay call linkage | 加 `model_call_audit.turn_id/model/provider`；可选 `x-berry-call-id`；relay 限制 machine fallback 仅连接错误；暴露按 session/turn 查询（owner 权限） | 诊断/安全 |
| U-D19 | 可见性与 audience | push 可见性按 `(namespace, sessionId)`，WS+SSE 都注册；sink audience `all|namespace|user`，旧全局配置迁为 `all` | 多租户 |
| U-D21 | 后台终态保留 | live 项常显；终态背景项保留最近 10min/当前回合并折叠「最近完成」，不计运行数；subagent/workflow 终态保留到会话结束（上限 200/会话） | 面板/内存 |
| U-D22 | Push 内容与脱敏 | push/outbox 可带规范化 `model/errorKind/httpStatus/attempt/from/to`，不含原始 provider body/source_id/gateway/secret；统一 sanitize | 安全/文案 |
| U-D23 | 限流推送 | warning 仅 inline/状态；exhausted 每窗口推送一次；`overloaded(529)` 先归 `model.error`（如需独立码后续加） | 频率/噪音 |
| U-D24 | 会话状态计算归属 | `SessionStatusState` 在 `berry-domain`（零 I/O），hub/client/wasm 共用；`statusSummary` 进 SessionDto；`status` 进 SessionView；聚合状态不落事件 | 单一真源 |
| U-D25 | 上下文阈值配置/文档 | 默认 80/95/100/40pp/50% 经 env 可配并登记 env 文档；按已拍板 100% 不自动压缩；explosion 量化随生产数据再校准（见 §8.3） | 阈值/调参 |

### 8.3 仍需确认/后续拍板

1. **后台计数是否要合并总数**：按推荐分别显示「后台任务 N / 子代理 N / 工作流 N」+ 各自等待；若希望一行同时给「后台工作合计 M」，可在 summary 增加 `background_work_total`（去重后）。目前按分别计数写入方案。
2. **运行时自动回退**：已拍板暂不做；若未来启用，需重新决策：触发原因集合（504/429/context/overloaded/model_unavailable）、重试/切换上限、恢复策略 `restoreTo`、成本护栏、是否需用户确认。
3. **上下文触发后续动作**：100% 不自动压缩已定；`context.too_long` 是否自动重试一次（先压缩后重发）未定（建议先只提示）。
4. **explosion 阈值**：40pp/单轮增量 50% 为初始值，需用真实 usage 序列校准；是否区分「压缩后回落」不误报已在规则中排除。
5. **限流/配额细节**：Codex spend-limit 映射 `usage_limit` vs `rate_limit` 的边界、`overloaded` 是否独立 Notice code；每窗口推送次数（当前 exhausted 一次）。
6. **是否提供「重新切回原模型」恢复动作**：fallback 后 UI 是否给一键 restore（`restoreTo` 字段已留）；不做自动恢复。
7. **backend 「模型错误/限流/压缩」是否也要进 mobile 原生通知渠道（FCM/APNs）**：当前计划覆盖 push payload 协议与 Web Push，原生 push 接入属于移动端重启后的工作；若移动端最近要重启，需要把 FCM/APNs envelope 纳入 E3/E4 范围。
8. **`Unknown` raw 保留**：技术选择（`payload_raw` 字段 vs side table vs 丢弃）；建议保留，需定 schema/存储成本。
9. **Outbox 命名与迁移所有权**：`notice_outbox` 独立表 vs 通用 `outbox`；0038+ 槽位需与并行线协调（当前 HEAD 最新 0037）。
10. **旧 Web banner 处置**：一版 shim 还是直接退休 `ModelErrorBanner/ModelFallbackNotice`；旧缓存 bundle 的处理预期。
11. **`PATCH /sessions/{id}` model 兼容**：改成走 switch service（推荐）还是禁用改由 `/model` 接口；旧客户端依赖需验证。
12. **标题默认展示**：agent/auto 改名是否要可选 toast（当前默认只侧栏/状态，用户手动才按 toast/状态）；锁定时 agent rename 返回错误还是只 `applied:false`。
13. **i18n locales 与 locale 来源**：en/zh-CN/ja/ru 是否覆盖全部新 code；用户 locale 来源（settings/cookie/Accept-Language）。
14. **后台任务终态保留窗口**：10min/当前回合是否合适；面板是否要提供「最近完成」折叠区；是否允许 stop。
15. **Ack / 通知中心**：`notice_acks` 是否与 inline banner/未读联动；是否需要管理员 `GET /api/v1/notices` 查询页。
16. **`session.tasks.changed` 定时任务**是否要进摘要条（当前仅面板单独小节，不混入后台运行数）。

### 8.4 验证边界与实施前重锚

- 本文设计基于研究快照 `563cf7c1`/验证 `d3ba534a`；当前 HEAD 已 `fed1aa1f`+ 且有并行线未提交的 `model_catalog*`/`relay`/`model_launch` 修改。**开工前第一件事**：在干净 worktree 用当前 tip 重读 §3 所有符号/行号，确认哪些修复已落（尤其 codex_plan access/reach、relay 首字节超时、MCP/权限等），并更新本文状态。
- 无真实运行抓包：Claude 504/限流/`warning{fallback}`、Codex reroute/spend-limit、DSH `failure.status`/`model/selection`/`compaction-*` 需补真实夹具。
- 未访问生产通知配置；默认值与策略来自代码；上线前先 shadow planner 对比旧路径。
- 性能/成本：outbox 表写入/worker/MySQL 负载未实测；`NoticeRecord` 存 session_state vs 独立表需按体积/EXPLAIN 定；`SessionStatus` 批量列表计算需避免 N+1。

---

## 9. 实施任务分解与 DoD（W5-6 / Wave 2.5）

| 工作包 | 内容 | 依赖 | 交付/验收（DoD） | 粗估 |
|---|---|---|---|---|
| **W5-6A 协议与兼容地基（E0）** | `serde(other)` 补齐/逐事件容错；`Unknown` raw 方案；`berry-protocol` 新 payload/记录扩展/注册表骨架/`SessionStatus` schema；schema/golden；迁移槽约定；capability 字段 | 无（可与研究并行） | 旧 JSON decode 测试+schema freshness+schema golden；新旧混解测试；无新 payload 发射；`check-architecture.sh` | 0.5–1d |
| **W5-6B 生产者修复（E1）** | ErrorRecord v2/classifier/chain；model.changed 全路径（hub/W5-6 手动/PATCH/spawn/Codex/Claude/DSH）；title 统一+锁；compaction 字段/DSH bridge；typed rate limit/Claude allowed；agent.status/exit/idle；streamer.mjs；relay reason/禁重发；background 记录补字段/promoted/attention | W5-6A；共享 `claude/mod.rs`/`codex/mod.rs`/`acp/mod.rs`/`model_catalog_http.rs`/`http.rs`/`relay.rs` 需单 owner | adapter 夹具+unit；hub 手动/拒绝事件集成；relay no-resend；事件日志验证 from→to/504/exit/typed rate/compaction；旧客户端 decode | 2–3d |
| **W5-6C Domain/读模型 + SessionStatus（E2）** | 生产接 `fold_delta`/新 `SessionStatusState`/NoticeRecord 派生；store 投影/`status_summary`/`notice_records`；timeline `Notice` 行+payload-aware unread；`SessionView.status`/SessionDto.statusSummary；client-core notice/status store+cap/snapshot merge；删 dead `affects_transcript`；四端 golden + `session-status-golden.json` | W5-6A/B；与 Wave 1 `berry-domain`/Wave 5 `client-core` 共享文件 | golden trace 四端一致；status golden；timeline/unread invariant；旧 snapshot 兼容；list/status 一致 | 2–3d |
| **W5-6D 通知管道（E3）** | planner；`0038+` outbox/delivery/state/ack；迁移 notify/push/alerts/bots/agent-notify/stall；持久去重；per-session visibility（WS+SSE）；spool replay 精确抑制；公开投影/脱敏/大小；i18n 服务端渲染；`/notify/status` DB；`/notices`/ack API | W5-6A/C；`notify.rs`/`push.rs`/`alerts.rs`/`ws_runner.rs`/`http.rs` 单 owner；迁移槽协调 | MySQL 集成+故障注入+policy 矩阵+redaction+i18n；重启/多 worker 去重；replay/live 分离；旧通道回归；迁移回滚 | 2–3d |
| **W5-6E UI/客户端（E4）** | Web 顶部摘要条+弹出面板/分区；底部 StatusBar 删除后台文案；NoticeRow/inline；旧 banner 接线/退休；`handleTitleChanged`；SW；locales；`?core=old` fallback；wasm pkg 重建/体积门；移动端 `SessionView.status` 可解码 | W5-6C/D；`web/src/components/SessionChat.tsx`/`StatusBar.tsx`/`SessionStatusPanel.tsx`/`events.ts`/`core-bridge` 单 owner；wasm 门禁 | Web typecheck+vitest+snapshot；摘要行含目标/任务/后台/等待；底部无后台文案；面板完整分区；列表同源；WASM 门；old shell | 1–2d |
| **W5-6F 测试/灰度/文档（E5）** | 真实夹具（4 adapter+后台/状态）；E2E 假网关 504/429/context；混版矩阵；shadow→canary rollout；收据/指标/回滚演练；文档 amend；清理双写/死代码（7d） | W5-6B–E | 9+ 场景端到端通过；混版矩阵；metrics 仪表；切流/回滚收据；本文件/设计文档/规范同步 | 持续 |

**共享文件/单 owner 提醒（照开发纪律）：**
- `rust/crates/berry-protocol/src/{event.rs,records.rs,event_class.rs}` + `schema/`：单 owner，同一天只一条线改；
- `berry-domain/src/effects.rs` + `client-core/src/{state.rs,snapshot_state.rs,view.rs}`：W5-6C 与 Wave 1/5 协调；
- `berry-hub/src/{ws_runner.rs,http.rs,model_catalog_http.rs,relay.rs,session_view.rs}`：W5-6B/D 与并行模型线协调，禁止同文件并发改；
- `web/src/core-bridge/{events.ts,projections.ts}` 与 `web/src/components/{SessionChat.tsx,AssistantChat/StatusBar.tsx,SessionStatusPanel.tsx}`：W5-6E 单 owner；
- 迁移编号：0037 后先 `git fetch`/查目录再取 0038+；不改已提交迁移。

---

## 10. 附录

### 10.1 缺口 ID 索引

- **UE-01..UE-20**：见 §3.6；按用户场景映射见 §3.5。
- **SS-01..SS-12**：见 §3.7。
- **W5-6A..F**：见 §9（对应 E0..E5）。
- **U-D1..U-D25**：见 §8。
- **U-D1/U-D4/U-D5/U-D6/U-D7/U-D10/U-D20**：用户已拍板；其余为推荐默认/待确认。

### 10.2 研究工件（本地，不入库）

- 统一事件域报告：event taxonomy / notify pipeline / model switch & errors / unified architecture + 各自对抗验证 + SYNTHESIS + completeness critique（完成 56 条发现的验证，0 推翻）。
- 会话状态/后台任务研究：基于当前 `background.rs`/projection/client-core/web core-bridge/SessionStatusPanel/StatusBar/iOS/Android 的代码深读 + 结论（UE/SS 见上）。
- 原审计：`berry-2.0-plan-audit-2026-12-30.md`（36 项发现、P0 S-01/S-02、状态降级）。

### 10.3 关键文件/符号索引（实施前按当前 tip 重锚）

| 主题 | 文件 |
|---|---|
| Event/records/schema | `rust/crates/berry-protocol/src/{event.rs,records.rs,event_class.rs,session_attention.rs,session_list.rs}`、`rust/schema/` |
| Domain/状态 | `rust/crates/berry-domain/src/{turn.rs,effects.rs}`；新增 `status.rs`/`notice.rs` |
| Runner adapters/background | `rust/crates/berry-runner/src/{background.rs,subagent.rs,workflow.rs,diag.rs,compaction.rs,turn.rs,ws.rs}`；`adapters/{claude,codex,acp,pi}/`；`dsh_bridges.rs`/`streamer.mjs` |
| Hub 路由/通知 | `rust/crates/berry-hub/src/{session_ops.rs,model_catalog.rs,model_catalog_http.rs,http.rs,relay.rs,notify.rs,push.rs,alerts.rs,turn_notices.rs,session_view.rs,ws_runner.rs,queue.rs,state.rs}` |
| Store/迁移 | `rust/crates/berry-store/src/{projection.rs,events.rs}`；`migrations/`（最新 0037） |
| 客户端 | `rust/crates/berry-client-core/src/{state.rs,snapshot_state.rs,view.rs}`；`berry-client-wasm`/`berry-client-uniffi` |
| Web | `web/src/core-bridge/{events.ts,projections.ts}`；`web/src/components/{SessionChat.tsx,SessionStatusPanel.tsx,AssistantChat/StatusBar.tsx,AssistantChat/HappyComposer.tsx,SessionAttentionIndicator.tsx,SessionRowSummary.tsx}`；`web/src/chat/sessionStatus.ts`；`web/src/lib/locales/*` |
| 移动端（后续） | `ios-next/Sources/BerryApp/{ChatView.swift,ChatStatusViews.swift}`；`android-next/app/src/main/java/app/berry/next/{BerryUiModels.kt,ui/ChatScreen.kt}` |
| 文档 | `rust/docs/{protocol-v1.md,architecture.md,architecture-constitution.md,pitfalls.md,development.md,README.md}`；`rust/docs/plans/berry-2.0-{architecture-plan,rust-redesign,master-backlog,unified-events-and-status}.md` |

### 10.4 术语

- **NoticeRecord**：从事件派生的统一通知/时间线/外发记录（有稳定 id、code、lifecycle、data、links）。
- **SessionStatus**：会话状态读模型（聚合/摘要/分区/活跃通知）；**不是事件**，不落 `session_events`。
- **NoticeCodeSpec**：注册表中的通知码元数据（family/severity/channels/dedupe/i18n/sensitivity/source events）。
- **errorChainId / switchId / noticeId**：稳定因果/幂等键；分别把重试链、切换、通知生命周期串起来。
- **mirror dedup**：subagent/workflow 与其在 background 轴的镜像只计一次。







