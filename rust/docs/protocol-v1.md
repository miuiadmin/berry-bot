# Berry Protocol v1

> 全套新协议：不兼容旧 Socket.IO / REST / SSE 线格式。类型以 `crates/berry-protocol` 为唯一真相源。
> `PROTOCOL_VERSION = 1`，`API_VERSION = 1`。
>
> **术语缩写**：本文中的 `hub` = **Berry Core**（服务端，crate `berry-hub`）；`runner` = **Berry Agent**（runner / agent 宿主，crate `berry-runner`）；`client` = Berry Core 客户端（`berry-client-core` + 薄前端壳）。协议方法/字段前缀（`hub.*`、`runner.*`、`client.*`）与 `machineId` 保持代码名不变；完整术语见 [`architecture.md`](architecture.md)。

## 1. 传输

| 场景 | 通道 |
|---|---|
| 客户端查询 / 命令 / 快照 / 文件 | HTTPS REST `/api/v1/*`（JSON） |
| 客户端实时（主） | WSS `/ws/v1/client`（双向 JSON 文本帧） |
| 客户端实时（备/降级） | SSE `GET /api/v1/sessions/:id/events/stream?after=epoch:seq`（同一 `BerryEvent`、同一游标，`Last-Event-ID` 续传） |
| runner ↔ hub | WSS `/ws/v1/runner`（长连接） |
| 附件/文件 | HTTPS 上传下载（引用 `fileId`） |
| 离线通知 | 推送（FCM/APNs/WebPush）与 Telegram/ServerChan 等（只发提示） |

- 鉴权：`Authorization: Bearer <token>`；WS 也接受 `?token=<token>`。token 分 runner / client 两类。
- WS 帧皆为 JSON 对象，三种形态：
  - 请求：`{"id":"<str>","method":"<name>","params": <any>}` → 响应 `{"id":"<str>","result": <any>}` 或 `{"id":"<str>","error":{"code","message","detail?","retryable?"}}`
  - 通知：`{"method":"<name>","params": <any>}`（无 `id`，不需响应）
- 不认识的 `method` 回 `error.code = "method_not_found"`（不崩溃）；不认识的 `BerryEvent.payload.type` 解码为 `Unknown`，客户端忽略并前进游标。
- 单帧上限（显式设置）：一个 WebSocket 帧 ≤ **1 MiB**（`WS_MAX_FRAME_BYTES = 1_048_576`），一条（可分片的）WebSocket 消息 ≤ **8 MiB**（`WS_MAX_MESSAGE_BYTES = 8_388_608`）；`/ws/v1/runner`、`/ws/v1/client`、`/ws/v1/terminal` 三个入口一致，超限由服务端拒绝并关闭连接。大字段截断/走 REST；HTTP JSON body 上限沿用 axum 默认 2 MiB。

## 2. 握手与版本协商

连接建立后第一帧为 hello（方向按端点）：

- 客户端：`client.hello` params = `HubHello{protocolVersion, apiVersion, clientKind:"client", clientVersion?, capabilities?, token?}` → hub 回 `hub.welcome` params = `HubWelcome{hubVersion, protocolVersion, apiVersion, limits?, capabilities?}`。
- runner：`runner.hello` params = `RunnerHello{machineId, runnerVersion?, capabilities?, namespace?, activeTurns?, backgroundSessions?}` → 响应 `{hubVersion, protocolVersion, apiVersion}`。新 runner 恒发 `activeTurns`（空数组合法：当前没有回合在跑；**只报已拿到 session 锁与机器许可、即将/已经发出 `turn.started` 的回合**，不报还在等许可的 prompt）与 `backgroundSessions`（暖进程里仍有后台任务在跑的会话，§28），并声明 `capabilities.spoolDrained: true`，在离线 spool 重放完成后发 `runner.spool_drained` 通知；`capabilities.maxConcurrentTurns`（>0）声明本机同时执行的回合上限，hub 据此独占机器级准入：槽位满时 prompt 留在 hub 持久队列（`prompt.wait_changed` 报 `machine_capacity`），槽位空出才按「交互 prompt 优先于定时任务 prompt、同类队列序」派发，runner 不再持有看不见的等待队列；未声明该字段的旧 runner 仍走旧的盲派发/runner 内 FIFO。hub 收到后立即结束 hello 未认领的回合并把未在 `activeTurns` / `backgroundSessions` 里报活的会话的后台任务标记丢失（无此能力的旧 runner 仍走 10 s 固定等待）。`capabilities.acceptedReceipt` 已类型化（旧 runner 的同名 JSON 字段仍可解出，旧 hub 从 extra 仍读到新 runner 的字段）。`capabilities.steer` 与 `steeringAgents`（`2.1-W1-05` 起）：runner 只把适配器真的实现 `hub.steer` 的 flavor 列在 `steeringAgents`（claude stream-json stdin 注入、codex `turn/steer`、pi `steer`、dsh 的 ACP steer 端点）；`steer` = 该列表非空。未声明 `steeringAgents` 的旧 runner 按「仅 dsh」对待（历史上只有 dsh 的 steer 端点能用）。
- 版本不兼容：`error.code = "protocol_version_unsupported"` / 关闭连接。
- 能力位 `capabilities` 由两端声明（agents、streaming、goal、workflow、background、terminal、attachments、voice 等）；服务端按能力下发/裁剪。未知能力忽略。

## 3. 统一事件 `BerryEvent`

完整字段见 `crates/berry-protocol/src/event.rs`。JSON 键为 camelCase：

```jsonc
{
  "schemaVersion": 1,
  "eventId": "evt_<32hex>",     // 原生身份确定性派生（derive_event_id），幂等键
  "sessionId": "sess_...",
  "turnId": "turn_...",          // 可为 null
  "epoch": 0, "seq": 42,         // 仅 hub 分配；CLI/runner 发出时缺省
  "timestamp": 1790000000000,    // 事件发生时刻(ms)
  "sourceSeq": 17,               // 生产者连接内单调序号
  "ingestedAt": 1790000000005,   // hub 落库时刻(ms)
  "source": {
    "kind": "agent",             // agent | hub | system | user | plugin
    "agent": "claude", "backend": "claude-stream-json",
    "nativeSessionId": null, "nativeTurnId": null, "nativeItemId": null,
    "agentId": null, "parentAgentId": null, "producerKind": null, "attempt": null,
    // 2026-12-28 打磨新增（全部可选，旧事件缺失即可解码）：
    "nativeType": "system/init",  // 原生帧/事件名（诊断与溯源）
    "model": "glm-5.4",           // 该事件所用模型（原生帧给出时）
    "provider": null,             // 上游网关/提供方标签
    "phase": null                 // 原生子阶段（Codex agentMessage commentary/final_answer）
  },
  "parentEventId": null, "correlationId": null,
  "channel": "transcript",       // transcript | state | control | diagnostic
  "origin": "live",              // live | replay
  "payload": { "type": "message.delta", "stream": {"streamId":"s1","kind":"text"}, "offset": 0, "delta": "hi" }
}
```

### 3.1 事件类型 taxonomy（payload.type）

- lifecycle：`turn.started` `turn.updated` `turn.ended` `session.state.changed` `session.mode.changed` `session.config.changed` `session.commands.changed` `session.title.changed` `command.started` `command.completed`
- message / thinking：`message.snapshot|delta|settled`、`thinking.snapshot|delta|settled`
- tool：`tool.started|updated|output|diff|completed|failed|cancelled`（统一携带完整或增量 `ToolCallRecord`，按 `callId` 合并）
- permission / question：`permission.requested|resolved|cancelled`、`question.requested|resolved|cancelled`
- plan：`plan.updated` `plan.removed`
- goal：`goal.command` `goal.updated` `goal.cleared`（`goal_status{met:true}` 语义 = `goal.updated{status:"complete"} + goal.cleared` 或 `goal.updated{status:"complete"}` 先到）
- subagent：`subagent.started|updated|completed|failed|cancelled`
- workflow：`workflow.started|updated|backgrounded|completed|failed|cancelled|removed`
- background：`background.started|updated|finished|snapshot|lost|attention`
- usage：`usage.updated` `usage.round_summary` `usage.rate_limit` `usage.thinking`（仅更新思考 token 估计，不覆盖其它 usage 字段）
- error / notice：`error.occurred|retry|resolved` `notice`
- context：`context.compaction.started|summary|completed|failed`
- artifact：`artifact.image` `artifact.diff`
- prompt：`prompt.queued|consumed|steered|cancelled|requeued|indeterminate|delivery_verified|wait_changed`

### 3.2 语义铁律

1. **顺序**：hub 在单事务内为 `(sessionId, epoch)` 分配单调 `seq`（`session_event_heads` 行 `SELECT … FOR UPDATE` + `UPDATE`）；`epoch` 来自 `sessions.epoch`（rewind/fork/恢复时递增）。
2. **幂等**：`UNIQUE(session_id, event_id)`。重复提交同 `eventId` 返回原 `(epoch, seq)` 且 `deduplicated=true`（不新增 seq、不重复广播）。
3. **流式**：`snapshot` 权威、`delta` 优化、`settled` 终态；`StreamRef{streamId, kind}` 标识流，`offset` 为已发长度，单位是 **Unicode 标量值（`chars().count()`，不是 UTF-8 字节）**，客户端按 `offset` 与累积字符串长度（同样按标量值计）校验；`revision` 单调。跳号/乱序 → 客户端重拉快照（`snapshot_required`）。
4. **终态结算**：turn 结束前须结算所有未完成 tool/subagent/background/permission；hub 投影/客户端对缺失终态可墓碑化。
5. **回放**：`origin:"replay"` 的帧不驱动 live 状态/提醒。
6. **状态投影（B-11 / D-04..D-12）**：hub 在 `Store::append_event*` 的同一事务内把每个事件折进 `session_state` 投影（`GET /sessions/{id}/snapshot` 的 `state` 字段返回同一份数据）；`goal.updated` 到达即反映（`status:"complete"` 立即完成），`goal.cleared` 对不匹配的 `goalId` 视为陈旧并忽略；`background.finished{exitCode!=0}` 隐含 `failed`、`background.attention` 隐含 `needsUserAction:true`+`status:"waiting"`；重复的 `error.occurred`（同 id 或同 `kind+message+code`）/内容相同的 `notice` 在投影里折叠为一条（事件日志仍保留全部原始事件），列表有上限（errors/notices/compactions≤50，turns≤100，goalCommands≤50）。
7. **`background.lost` 判定**：`turn.ended` **不会**把后台任务判 lost（后台任务会话级、跨 turn 存活）。runner 显式 `background.lost{taskId, reason}` 由投影移除；runner 断线时 hub 为其名下会话中非终态（非 `completed|failed|cancelled|lost`）的后台任务各追加一条 `background.lost{taskId, reason:"runner_offline"}`（source `hub`）并广播。
8. **统一分类函数（2026-12-28 打磨）**：`BerryEventPayload` 自带 `default_channel()` / `durable_while_idle()` / `affects_transcript()` / `entity_id()`，runner、hub、store、client 共用同一份规则，不再各自按字符串前缀维护名单。`source.backend` 是具体后端身份（`claude-stream-json` / `codex-app-server` / `dsh-acp` / `pi-rpc` / `<flavor>-acp`），不再复制 `agent`；`source.nativeType` 记原生帧名；`correlationId` 默认取实体 id（tool/子代理/权限/提问）。
9. **新增/扩展记录（全部可选字段，旧事件兼容）**：
   - `session.config.changed{config: SessionConfigRecord}`：部分快照（`model/previousModel/reasoningEffort/permissionMode/interactionMode/provider/cwd/outputStyle/nativeVersion/apiKeySource/fastModeState/contextWindow/sandboxMode/approvalPolicy/reason/extra`）；投影按字段合并进 `session_state.config`、`mode` 并更新 `sessions.model`。
   - `session.commands.changed{catalog: SessionCatalogRecord}`：`commands[{name,description,kind,argumentHint}]`、`tools[]`、`skills[]`、`agents[]`、`mcpServers[]`、`models[]`；投影到 `session_state.catalog`。
   - `command.started{commandId,name,args?,source?}` / `command.completed{commandId,name?,outcome,output?,sourceEventSeq?}`：斜杠/宿主命令的统一轴；投影到 `session_state.commands`（最多 100 条）。`command.completed` 计入 `transcript_seq`。
   - `ToolCallRecord` 新字段：`statusDetail/locations[{path,line,column}]/parentItemId/agentId/ordinal/processId/durationMs/startedAt/completedAt/commandActions/source/pluginId/scriptPath/server/environmentId/namespace/readOnlyHint/outputOffset/structuredOutput/meta`；`FileChange` 新字段 `movePath/kind/applyStatus`；`ToolKind` 新增 `question` / `mcp`。
   - `PermissionRequestRecord` 新字段：`approvalId/environmentId/commandActions/networkApprovalContext/proposedPolicyAmendments/permissions/grantScope/nativeRequestRef`；`PermissionOption` 新增 `description`。`QuestionRecord` 新字段：`title/mode/serverName/elicitationId/isBlocking`。
   - `PlanRecord` 新字段 `explanation/nativeItemId/turnId/updatedAt`；`GoalRecord` 新字段 `nativeRef/roundsStarted/maxRounds/revision/blockedCode`；`SubagentRecord` 新字段 `toolCallId/childThreadId/nativeTaskRef/reasoningEffort/agentPath/startedAt/completedAt/provenance/confidence/name/mode/stopReason/structured/elapsedMs/progress`；`WorkflowRecord` 新字段 `completedAt/provenance/confidence/scriptTruncated`；`BackgroundTaskRecord` 新字段 `runId/tokens/lastOutputAt/nativeKind/progress/result/cause`。
   - `UsageRecord` 新字段 `costUsd/durationApiMs/basis/modelUsage[]/cumulative/estimated/provider/messageId/step`；`ErrorRecord` 新字段 `httpStatusCode/origin/additionalDetails/nativeInfo/willRetry/misalignment`；`Notice` 新字段 `code/source/data`；`CompactionStarted` 新增 `tokensBefore`，`CompactionCompleted` 新增 `trigger/durationMs`；`ArtifactImage` 新增 `path/status`。
   - `session_state` 投影新增列 `config/catalog/commands`（迁移 `0027`），snapshot `state` 与 client `SessionView` 同步携带。
10. **三后端映射要点（2026-12-28）**：
    - **Claude**：`system/init` → `session.config.changed + session.mode.changed + session.commands.changed`；`system/api_retry` → `error.retry`；`system/thinking_tokens` → `usage.thinking`；`system/task_*`（`system` 信封内）→ `background.* + subagent.*`；按 assistant 消息（`message.id`）分段 `message.settled`；`result` 产出带成本/模型分解的 `usage.updated` + `usage.round_summary`（旧 Web 兼容的 snake_case 字段 + `permission_denials` notice）；`assistant.thinking` 块在无流式增量时兜底；`tool_progress` → `tool.updated.progress`；`tool_use_summary` → `notice{code:"tool_summary"}`。
    - **Codex**：三类审批逆向请求（`item/commandExecution|fileChange|permissions/requestApproval`）→ `permission.requested/resolved/cancelled`，显式会话权限模式映射 `on-request`/`never`；`thread/name/updated` → `session.title.changed`；`thread/settings/updated` 与 `model/rerouted` → `session.config.changed`；警告/弃用/模型校验/安全缓冲/认证恢复/钩子等 → `notice{code}`；`webSearch/imageView/imageGeneration/dynamicToolCall/subAgentActivity/collabAgentToolCall` → `tool.*` / `artifact.image` / `subagent.*`；`fileChange/patchUpdated`、`mcpToolCall/progress`、`terminalInteraction` → `tool.diff/tool.updated`；`thread/tokenUsage/updated` 保留 `last` + `cumulative`；`account/rateLimits/updated` → 类型化 `RateLimitRecord`（原载荷保留在 `extra`）；`thread/compacted` 生成稳定 `threadId:turnId` 配对事件，`/compact` 等通知到终态。
    - **DSH/ACP**：ACP 通用更新补齐 `config_option_update`（保持 warm 进程配置新鲜）、`plan_update/plan_removed`、`compaction_update/compaction_summary_chunk`、`session_info_update`、`available_commands_update`、`user_message_chunk`、`usage_update.cost`（`estimated` 标记）；工具内容 `{type:"content",content:{...}}` 统一解包、DSH 工具名映射 canonical `ToolKind`；streamer 桥新增 `usage` / `retry-started` / `compaction-summary` / `subagent-start|progress|end` / `subagent-snapshot` / `injected-message` / `tool-result-meta` / `turn-end` / `command-start|done` 结构化通知，分别落为对应统一事件（`turn/end.reason` 决定 `turn.ended.stopReason`）；`subagent-snapshot` 是子代理子会话的累计文本快照（§27）。

## 4. 游标与恢复

- 客户端记录 `cursor = {epoch, seq}`，支持 `after=epoch:seq`。
- `list_events`：`after` 的 epoch ≠ 当前 epoch → `snapshot_required(reason=epoch_changed)`；`seq` 越界（> max 或 < 0）→ `snapshot_required(cursor_out_of_range)`。返回 `EventBatchResponse{kind, events, nextCursor, hasMore, reason?}`。
- 恢复流程：收到 `hub.snapshot-required` 或 `snapshot_required` → 拉 `GET /api/v1/sessions/:id/snapshot`（REST）得到状态与游标 → 重新 `subscribe`。
- REST 端点：`GET /api/v1/sessions/:id/events?after=epoch:seq&limit=`；SSE `GET /api/v1/sessions/:id/events/stream?after=epoch:seq`。

## 5. WS 方法

### 5.1 runner ↔ hub（`/ws/v1/runner`）

| 方向 | method | params |
|---|---|---|
| runner→hub | `runner.hello` | `RunnerHello{machineId, runnerVersion?, capabilities?, namespace?}`（请求，需响应） |
| runner→hub | `runner.heartbeat` | `{machineId}` |
| runner→hub | `runner.event` | `RunnerEventBatch{events: [BerryEvent]}` |
| runner→hub | `runner.command.receipt` | `RunnerCommandReceipt{commandId, state, error?}` |
| runner→hub | `runner.session.state` | `RunnerSessionStateParams{sessionId, nativeSessionId?, reasoningEffort?}`（H-08 / H-12）。带 `id` 发送即为一问，二者至少其一：`nativeSessionId` 让中枢把 agent 自己的会话 ID 存进会话元数据（键名沿用旧中枢的 `<agent>SessionId`，如 `dshSessionId`、`claudeSessionId`；agent 名不是单个词时为 `nativeSessionId`）；`reasoningEffort` 是这一轮实际生效的推理档位（会话要的档位模型没有、被夹到它最高档时上报），存为 `metadata.modelReasoningEffort`，下一条 prompt 交代的就是它。答 `{ok: true, key?}`（`key` 仅在存了原生会话 ID 时有）；拒绝：`invalid_params`（两者都没有）、`session_not_found`、`session_not_yours`（不是本机本命名空间的会话）、`store_error`。不带 `id` 只上报、同样保存、不回答（旧 runner 的通知）。runner 在 ACP 会话的第一条消息发出前等原生会话 ID 的回答——存不下去就不发；档位的回答不影响发消息。 |
- runner→hub | `runner.spool_drained` | `{}`（通知）：离线事件 spool 已重放并全部被 hub 接受；hub 据此结算 hello 未认领的回合（`runner_restarted`）与后台丢失。 |
| hub→runner | `hub.command.prompt` | `PromptCommandParams{commandId, sessionId, prompt, clientMessageId?, cwd?, attachments?, session?}`（`attachments[]` 每项带中枢给的 `downloadToken`，见 §13.5）；`session`（H-12 / E-08）为中枢对这条 prompt 的全部交代：`{agent?, model?, permissionMode?, interactionMode?, reasoningEffort?, modelLaunch?, relay?, nativeSessionId?, history?}`（`history` 见 §16.3）——`nativeSessionId` 是中枢为该会话保存的 agent 原生会话 ID（runner 据此恢复，不再重复上交；缺失时用 runner 自己留的，并在发消息前上交）；`modelLaunch` 是目录算出的启动计划（Claude：`{sourceId, baseUrl, model, env{座席}, keyHere}`；dsh：`{own?, fixed?, routes[], ownRoutes[]}`；不带 key），`relay` 是会话的中继授权 `{urlBase, token, sources["claude:src_…"], expiresAt}`，只在计划里有需要经中枢的网关时才有 |
| hub→runner | `hub.command.cancel` | `CancelCommandParams{commandId, sessionId, reason?}` |
| hub→runner | `hub.command.respond_permission` | `RespondPermissionParams{commandId, sessionId, requestId, optionId?, payload?}` |
| hub→runner | `hub.command.respond_question` | `RespondQuestionParams{commandId, sessionId, requestId, answers?}` |
| hub→runner | `hub.command.session_config` | `SessionConfigCommandParams{commandId, sessionId, permissionMode?, interactionMode?}`（D-03，见 §12） |
| hub→runner | `hub.command.goal` | `GoalCommandParams{commandId, sessionId, command, objective?, tokenBudget?}`（D-05，见 §12） |
| hub→runner | `hub.command.plan_response` | `PlanResponseCommandParams{commandId, sessionId, planId, decision, feedback?}`（D-06，见 §12） |
| hub→runner | `hub.ping` | `{}` |
| hub→runner | `hub.collect` | `CollectModelSetupRequest{claude, keyEnvNames[]}`（请求，需响应；E-07）：读这台机器的 agent 设置——`claude` 为真时读 Claude Code 的设置（`$CLAUDE_CONFIG_DIR/settings.json` 的 `env`：网关地址、key、座席），`keyEnvNames` 为目录从这台机器自己的 dsh 路由里知道的 key 变量名。响应 `CollectModelSetupResponse{claude?: CollectedClaudeSetup{status, baseUrl?, authEnvName?, key?, seats, note?}, keyRefs{名→值}}`——key 只在这一向上方向流动，中枢封存后从不回传。runner 能力 `capabilities.modelSetup: true` 表示支持；旧 runner 回 unknown method，中枢不再问。 |
| hub→runner | `hub.probe` | `ProbeModelSourcesRequest{sources:[{id, baseUrl, protocol?, probeModel?, dshKeyEnv?}]}`（请求，需响应）：让这台机器用**自己的** key 试这些网关（请求不带 key）。响应 `ProbeModelSourcesResponse{results:[{id, claude: ProbeResult, dsh: ProbeResult}]}`，`ProbeResult{state: reachable\|unauthorized\|unreachable\|skipped, reasonCode, httpStatus?, latencyMs?, listedModelIds?}`。无 key 的网关 `skipped/no-key`。 |
| hub→runner | `hub.relay_open` | `RunnerRelayOpenParams{callId, method, url, headers, body?\|bodyB64?\|bodyZstdB64?}`（请求，需响应 → `RunnerRelayHead{status, headers}`）：让这台机器代中枢调一个它连得上的网关（E-08）。答案随后以 `runner.relay_chunk{callId, data(base64)}` 帧回来，到 `runner.relay_end{callId}` 为止；中途断掉是 `runner.relay_failed{callId, message}`。请求体三种形状只来一种：文本 `body`，非文本 `bodyB64`；runner 在 `capabilities.relayBodyZstd` 里说它能收压缩体时，超过 32 KiB 的体改走 `bodyZstdB64`（zstd 再 base64）——模型调用的体是几 MB 的对话文本，能压好几倍，而到机器这一跳最慢（2026-12-28 实测 4.75 MB 的请求体光被网关拒回就要 12–34 秒）。小体与中枢自己的小请求（探测、收集）照旧不压。 |
| hub→runner | `hub.relay_abort` / `hub.relay_pause` / `hub.relay_resume` | 通知 `{callId}`。abort：调用方走了，丢弃这次调用。pause：中枢为调用方持有的答案已到 8MiB，机器暂停读网关（连接保留，网关随之等待）；resume：降到 2MiB，继续读。不认识 pause/resume 的旧 runner 照常读，中枢最多替它持有 32MiB，超过才以 `machine-buffer-full` 断开。 |

- hub 对 `runner.event`（M-11）：
  - **批与字段校验（先于任何落库）**：单批最多 **256** 条事件（`RUNNER_EVENT_MAX_BATCH`），超出整批拒绝 `error.code = "too_large"`；逐事件要求 `schemaVersion == 1`、`eventId` 非空且 ≤128 字符、`sessionId` 非空且 ≤64 字符、`turnId`（若提供）≤128、`parentEventId`/`correlationId`（若提供）≤128；序列化后的 `payload` ≤ **262144** 字节（256 KiB，超出 `too_large`）；其余非法字段 `error.code = "invalid_params"`。任何一条不合规 → **整批拒绝且不落库/不广播**（有 `id` 回 RPC error；无 `id` 的通知形式回 `hub.error{code, message}`）。
  - 归属校验（M-03）：逐事件校验 session **存在**且归属匹配：`session.machine_id` 必须为 `Some` 且等于连接绑定 machineId（`machine_id` 为空的 session 不接受任何 runner 事件），且连接 `runner.hello.namespace`（缺省 `"default"`）必须等于 `session.namespace`；任何一条不符（含未知 session）拒绝整批、不落库/不广播，发 `hub.error{code:"session_not_owned", sessionId}`。
  - **持久化**：按 `sessionId` 分组，每组调用 `Store::append_events`（**每组一个事务**，组内保持原批顺序、幂等/seq 分配语义不变）；组间按首次出现顺序依次提交。落库成功后的广播 / `message.settled`→`messages` 投影 / 通知器 / `turn.started|turn.ended` 活跃 turn 更新仍按**原批顺序**逐事件执行（跨 session 的原相对顺序保留，去重事件计入 `duplicates` 不广播/不通知）。
  - 回响应 `{accepted, duplicates}`（有 `id` 时）；响应帧入队后再处理 turn 生命周期切换（可能派发队首 prompt）。
- runner 下发命令（prompt / cancel / respond_permission / respond_question / queue 派发 / terminal.open）共用同一 runner 解析：要求 `session.machine_id` 非空、有在线 runner、且该 runner 连接 `runner.hello.namespace` 等于 session namespace；否则一律 409 `runner_unavailable`（terminal 通道报 `terminal.error{code:"runner_unavailable"}`，不泄露 namespace 细节）。
- runner 离线：hub 的命令路由返回 409 `runner_unavailable`（REST）。
- **权限审批**：runner 的 ACP 适配器 `--permissions auto|defer`（env `BERRY_RUNNER_PERMISSIONS`，默认 `defer`）。`defer`：收到 agent 的 `session/request_permission` → 发 `permission.requested`（`requestId = perm-<JSON-RPC id>`）并等待 `hub.command.respond_permission`（按 `requestId` 匹配）→ 合法 `optionId` 回 JSON-RPC `selected` + `permission.resolved{resolvedBy:"client"}`；缺失/非法/超时(300s)/取消 → 回 `cancelled` + `permission.cancelled{reason}`。`auto`：选首个 `allow_once|allow_always`（否则首个）并回 `permission.resolved{resolvedBy:"runner_auto"}`。
- **提问 / elicitation**：runner 的 ACP 适配器 `initialize` 声明 `clientCapabilities.elicitation = {form:{}}`，并处理 agent 的逆向请求 `elicitation/create`（ACP form elicitation，OpenCode/agy/JetBrains 等）与 `cursor/ask_question`（Cursor ACP 扩展）：发 `question.requested{question: QuestionRecord{requestId:"q-<JSON-RPC id>", sessionId, turnId, toolCallId?, prompt, fields?}}`（`prompt` 取 params `message`/`prompt`/`title`；`fields` 为 `requestedSchema`，或 `schema`/`fields`，无 schema 而有 `options` 时为 `{options}`；Cursor 为 `{questions}`）并等 `hub.command.respond_question`（按 `requestId` 匹配）→ `answers` 非空：回 `{"action":"accept","content":<answers>}` + `question.resolved{requestId, answers}`；`answers` 缺省/null：回 `{"action":"decline"}` + `question.cancelled{reason:"declined"}`；超时（默认 300s，env `BERRY_RUNNER_QUESTION_TIMEOUT_MS` 可覆盖）：回 `{"action":"decline"}` + `question.cancelled{reason:"timeout"}`；turn 取消：回 `{"action":"cancel"}` + `question.cancelled{reason:"cancelled"}`；无 broker：回 `{"action":"cancel"}` + `question.cancelled{reason:"unavailable"}`。`cursor/ask_question` 响应为嵌套包裹形状：`{outcome:{outcome:"answered", answers:[{questionId, selectedOptionIds}]}}` / `{outcome:{outcome:"skipped"}}` / `{outcome:{outcome:"cancelled"}}`。其余逆向方法仍回 JSON-RPC `-32601`。**Codex app-server 适配器**：处理 `item/tool/requestUserInput`（`requestId=q-<id>`；`fields` 映射为 web-next 支持的 Cursor `{questions:[{id,prompt,options:[{id,label}]}]}` 形状并保留 header/isOther/isSecret/isBlocking；接受响应 `{"answers":{"<id>":{"answers":[...]}}}`，拒绝/超时/取消/无 broker 回 `{"answers":{}}`）与 `mcpServer/elicitation/request`（`requestedSchema` 直接进 `fields`；响应 `{"action":"accept","content":<coerced>}` / `{"action":"decline"}` / `{"action":"cancel"}`）；**Codex 审批桥（2026-12-28）**：`item/commandExecution/requestApproval`、`item/fileChange/requestApproval`、`item/permissions/requestApproval` 走同一 `PermissionBroker` → `permission.requested{requestId:"perm-<JSON-RPC id>", request: PermissionRequestRecord{...}}`，客户端 `hub.command.respond_permission` 选项映射回 Codex decision（`accept`/`acceptForSession`/`acceptWithExecpolicyAmendment`/`decline`/`cancel`；permissions 为 `{permissions, scope}`）；显式会话权限模式映射 `on-request`（default/acceptEdits/plan/ask/autoReview/read-only 等）或 `never`（yolo/bypassPermissions），未指定模式时保留 granular 仅 `mcp_elicitations:true`。其余逆向请求 `-32601`。

### 5.2 client ↔ hub（`/ws/v1/client`）

| 方向 | method | params |
|---|---|---|
| client→hub | `client.hello` | `HubHello` |
| client→hub | `client.subscribe` | `ClientSubscribeParams{sessionId, after?}`；或 `ClientSubscribeScopeParams{scope:"namespace", namespace?}` |
| client→hub | `client.unsubscribe` | `{sessionId}`；或 `{scope:"namespace"}` |
| client→hub | `client.ping` | `{}` |
| client→hub | `client.visibility` | `ClientVisibilityParams{visible}`（2026-12-28）：这条连接的页面在屏上（`true`）或被隐藏（`false`）。中枢只向**没有页面在屏上**的命名空间发 Web Push；管理员连接（全部命名空间）对每个命名空间都算。连接断开即忘。建议页面一连上就发当前状态，并在 `visibilitychange` 时再发 |
| hub→client | `hub.welcome` | `HubWelcome` |
| hub→client | `hub.event` | `HubEventNotification{sessionId, event}` |
| hub→client | `hub.subscribed` | `{sessionId, cursor}`；或 `{scope:"namespace", namespace}` |
| hub→client | `hub.snapshot-required` | `HubSnapshotRequired{sessionId, reason}` |
| hub→client | `hub.event-gap` | `{sessionId, ...}` |
| hub→client | `hub.sessions.changed` | `HubSessionsChanged{sessions:[{sessionId, reasons}]}` |
| hub→client | `hub.pong` | `{}` |
| hub→client | `hub.error` | `{code, message}` |

- `client.subscribe`：先 replay（分页 `list_events(after, 500)` 至 `hasMore=false`）；游标失效则只发 `hub.snapshot-required` 不注册订阅；replay 完成后注册实时订阅（有界队列，满则发 `snapshot-required` 并移除订阅）。每连接最多同时订阅 **64** 个不同 session（重新 subscribe 已订阅的 session 视为替换，不占新名额）；超过时立即回 `hub.error{code:"too_many_subscriptions", sessionId}` 且不 replay。`client.prompt` 的 `cwd` 字段被忽略（一律使用 session 的 `cwd`；prompt ≤ 256 KiB UTF-8 字节，`clientMessageId` ≤ 64 字符，见 §6）。
- **Web Push 的规则**（`push.rs`，2026-12-28）：runner 事件里，`permission.requested`（"Permission requested"，正文是会话名与所问的事）、`question.requested`（"<Agent> needs your input"，正文是问题）、`turn.ended{outcome:"completed"}`（"Ready for input"）只在该会话的命名空间**没有页面在屏上**时推送；`error.occurred`（按 kind 取标题："Rate limited" / "Quota exhausted" / "Model error"…，从不带 provider 原文）无论谁在屏上都推。载荷 `{title, body, tag, data:{type, sessionId, url, requestId?}}`（与旧中枢、旧 `sw.ts` 相同），按浏览器的 p256dh/auth 加密（aes128gcm）并由中枢的 VAPID 私钥签名（RFC 8292），TTL 24 h。推送是在事件路径之外异步做的，不阻塞持久化与广播。
- `client.subscribe{scope:"namespace"}`（订阅一个范围的**列表变化**，2026-12-28）：`namespace` 省略时取调用者自己的命名空间（管理员的客户端令牌即全部命名空间）；给了别的命名空间则回 `hub.error{code:"forbidden_namespace"}`。中枢确认回 `hub.subscribed{scope:"namespace", namespace}`（给了请求 id 时另回 RPC 结果），此后约 300 ms 汇总一次推 `hub.sessions.changed`：`sessions[]` 列出列表一行看得出变化的会话——回合开始/结束（`turn`）、回答落定（`answer`）、标题/置顶/模式等会话字段（`session`）、prompt 排队与状态（`prompt`）、已读（`read`）、会话建立/删除/分叉/回溯（`session`）、机器上线/下线（`machine`）。流式增量与工具事件**不算**列表变化。客户端收到后重新读列表（`GET /api/v1/sessions`），通知只说"变了"不带行。订阅随连接：断线重连后需重新订阅；连接的发送队列满到放不下通知时该条通知丢弃，由客户端的兜底轮询补齐。每连接最多 4 个范围订阅（重新订阅同一范围视为替换）。建议客户端以 **notification**（不带 id）发送范围订阅，这样不认识 `scope` 的旧中枢静默忽略、不回错误。

### 5.3 SSE（客户端降级通道）

- `GET /api/v1/sessions/:id/events/stream?after=epoch:seq`（`Accept: text/event-stream`），`event:` 为事件类型（`berry-event`/`snapshot-required`），`data:` 为 JSON（`BerryEvent` 或 `{sessionId, reason}`）。与 WS 同游标语义；`Last-Event-ID` 头可作 `after`。

## 6. REST 端点（v1）

已实现（M1/M2）：

| 方法/路径 | 说明 |
|---|---|
| `GET /health` | `HealthResponse`（无需鉴权） |
| `POST /api/v1/sessions` | 创建/获取会话（`CreateSessionRequest`，body 字段 camelCase：`sessionId?`, `namespace?`, `machineId?`, `tag?`, `agent?`, `model?`, `cwd?`, `metadata?`, `workspace?`）→ `{session: SessionDto}`；客户端提供的 `sessionId` 必须为 1–64 字符且仅含 `[A-Za-z0-9_.:-]`，否则 400 `invalid_request`（省略则由服务端生成含 8 随机字节的 id）。`workspace`（`2.1-W1-05` / RC-M7）：`{type:"simple"}`（缺省）或 `{type:"worktree", nameHint?}`——后者要求 `cwd` 为仓库目录且 `machineId` 的 runner 在线并声明 `localReads`：中枢先发 `hub.local gitWorktreeCreate` 建兄弟 worktree，成功后把 worktree 路径写为会话 `cwd`、`WorktreeInfo{worktreePath, branch, basePath, name, createdAt}` 写入 `metadata.worktree`；同 `sessionId` 已存在（get-or-create）不重复建；缺 `cwd`/`machineId` 400 `invalid_request`，机器离线 409 `runner_unavailable`，旧 runner 501 `method_not_found`。删除会话时（`DELETE /api/v1/sessions/{id}` 级联前）中枢对该 `metadata.worktree` 尽力发 `hub.local gitWorktreeRemove`（runner 离线/失败只记 WARN，不阻断删除） |
| `GET /api/v1/sessions?namespace=&limit=&archived=&pinned=` | `{sessions, nextCursor?}`。排序：`pinned DESC, updated_at DESC, id ASC`（置顶优先；**项目置顶**是 `sessions.pinned` 列，**全局置顶**是 `metadata.globalPinned=true`——两者都排前、`?pinned=` 过滤时都算置顶，列表行不把全局置顶显示成项目置顶）。`archived=all`（缺省/`false`/`0`，全部状态）、`true`/`only`/`archived`（仅 `status='archived'`）、`exclude`/`active`/`not_archived`（排除归档）；其它值 400 `invalid_query`。`pinned=true`/`1`/`only`（仅置顶）、`false`/`0`（仅未置顶）；其它值 400 `invalid_query`。每个 `SessionDto` 附调用者视角的 `unreadCount = max(0, transcriptSeq - lastReadSeq)` 与 `lastReadSeq`（见 §15.3），以及列表行的运行状态 `thinking` / `activeTurnId?` / `activeTurnStatus?` / `activeTurnStartedAt?` / `availability?` / `activeTaskCount?` / `nextTaskRunAt?`（见 §19.3） |
| `GET /api/v1/sessions/{id}` | `{session}`（含 `unreadCount` / `lastReadSeq` / `transcriptSeq` / `manualUnread` / `readStateVersion` 及 `titleLocked` / `pinned` / `pinnedAt` / `lastUserMessageAt`；运行状态字段同列表）；404 `session_not_found` |
| `GET /api/v1/sessions/{id}/agent-profile` | client 鉴权且调用者须可读该会话（跨 namespace 404 `session_not_found`）→ 200 `AgentProfile{contract:1, flavor, capabilities{modelChange, effort, reasoningEffort, combinedEffort, steer, active?, remote?, activeSteer?, label?, permissionModes?}, sessionId}`，响应头 `Cache-Control: private, no-store`；**派生值不落库**：flavor 取 `sessions.agent` → `metadata.flavor` → `claude`（未知 flavor 400 `unsupported_flavor`）；能力 = `berry-protocol::flavors` 单一注册表 ∩ 会话事实（runner 在线且支持该 agent 才 `active`；`steer` 须 **runner 的 `capabilities.steeringAgents` 含该 flavor**（旧 runner 仅 dsh）且通过 agy `agyProtocol=="acp"` / cursor ACP 会话的 metadata 门控——能力诚实，不按静态表吹；`activeSteer` 需活跃 turn）。旧 hub 的目录路由（`agent-directory`、`clientCapabilities.agentDirectory`）待 `W1-05`/`W2-04` 落地，不在此宣告 |
| `PATCH /api/v1/sessions/{id}` | `{title?, model?, agent?, status?, epoch?, metadata?, metadataPatch?, pinned?}` → `{session}`。`status` 白名单 `active \| archived \| completed \| failed \| cancelled`，其它值 400 `invalid_status`；`title` trim 后 ≤200 字符（否则 400 `invalid_title`）：非空设置并 `titleLocked=true`（自动标题不再覆盖），空/空白清除为 `null` 并解锁；`pinned` 置顶/取消（置顶写 `pinnedAt=now`，取消清 `null`）。`epoch` 服务端所有（客户端传入忽略，L-04）。`metadata` 与 `metadataPatch` 都是**合并**（RFC 7396，库内原子执行；2026-12-28 起 `metadata` 也是合并，此前整体替换）：点名的键取送来的值，没点名的键保持不变，`null` 删键；`metadataPatch` 在 `metadata` 之后应用；不是对象则 400 `invalid_metadata`。校验先于任何字段更新（见 §15.1/§15.2） |
| `DELETE /api/v1/sessions/{id}` | 仅允许删除 `status='archived'` 的会话（否则 409 `session_not_archived`）；有排队 prompt 或活跃 turn → 409 `session_busy`；支持查询参数 `?expectedEpoch=&expectedLastSeq=`（统一写栅栏，不符 409 `session_changed`）；成功 204，级联删除该会话的事件/heads/messages/搜索/state/scratchlist/队列/read state/tombstones/turns/commands/files/observations 与会话行（见 §15.4） |
| `GET /api/v1/sessions/{id}/events?after=epoch:seq&limit=` | `EventBatchResponse`（`kind: events`；游标失效 `kind: snapshot_required` + `reason`） |
| `GET /api/v1/sessions/{id}/events/stream?after=epoch:seq` | **SSE**：`text/event-stream`；replay 分页（500/页，≤10 页）后实时推送；每条 `event: berry-event` + `data: <BerryEvent JSON>`；游标不可服务/超页 → `event: snapshot-required` + `data: {"sessionId","reason"}` 并结束流；每 15s `: ping` 心跳；未传 `after` 时读 `Last-Event-ID` 头；`?token=` 可用于鉴权 |
| `GET /api/v1/sessions/{id}/snapshot?limit=200` | `{session, cursor:{epoch,seq}, recentEvents:[BerryEvent], state: SessionStateProjection}`（cursor 始终非空：无事件时为 `{epoch, seq:0}`；limit clamp 1..500，取当前 epoch 末尾事件；`state` 为持久化的 `session_state` 投影，见 §12：`state/mode/goal/goalCommands/plan/workflows/background/subagents/pendingPermissions/questions/usage/usageRoundSummaries/rateLimit/activeTurn/turns/errors/notices/compactions/prompts/waiting/tools/images/diffs`，与事件日志可重建一致） |
| `GET /api/v1/sessions/{id}` / 列表 | `SessionDto` 新增 `permissionMode?` / `interactionMode?`（D-03 会话级模式，见 §12）以及 `titleLocked` / `pinned` / `pinnedAt` / `unreadCount?` / `lastReadSeq?` / `manualUnread?` / `readStateVersion?` / `transcriptSeq` / `lastUserMessageAt?` / `availability?` / `activeTaskCount?` / `nextTaskRunAt?` / `thinking?` / `activeTurnId?` / `activeTurnStatus?` / `activeTurnStartedAt?`（见 §15 / §19） |
| `POST /api/v1/sessions/{id}/mode` | body `SetSessionModeRequest{permissionMode?, interactionMode?, commandId?}` → 200 `SetSessionModeResponse{session, mode, dispatched, commandId}`（D-03，见 §12） |
| `PUT /api/v1/sessions/{id}/title` | body `{title}` → 200 `{title, locked, changed}`（§26）：会话自己的工具改名用的。带会话令牌的调用只能改自己（别的会话 → 403 `not_your_session`）；标题被用户锁定 → 409 `title_locked`，什么都不写；空/超长 → 400 `invalid_title`；与现有标题相同 → `changed:false`，不写。成功时追加并广播 `session.title.changed`（source `hub`），**不**加锁 |
| `POST /api/v1/sessions/{id}/goal` | body `GoalCommandRequest{command:"set"\|"show"\|"clear"\|"pause"\|"resume", objective?, tokenBudget?（别名 budget）, commandId?}` → 200 `GoalCommandResponse{commandId, command, state, goal?, eventIds}`（D-05，见 §12） |
| `POST /api/v1/sessions/{id}/plan/approve` | body `PlanResponseRequest{planId, decision:"approve"\|"reject", feedback?, commandId?}` → 202 `PlanResponseResponse{commandId, planId, decision, state, plan?, eventIds}`（D-06，见 §12） |
| `GET /api/v1/sessions/{id}/transcript?since=&until=&maxTools=&maxReasoning=` | **工具调用与思考块**（`messages` 行里没有的部分，读自 `session_events`）：`{tools:[{callId, startedAt, completedAt?, tool}], reasoning:[{id, streamId, itemId?, startedAt, settledAt, text}], toolsTruncated, oldestToolAt?}`，各按时间升序。`since`（含）/`until`（不含）是毫秒时间戳（缺省 `since=0`、`until` 开区间；负/非整数 → 400 `invalid_request`）；`maxTools` 默认 150、`maxReasoning` 默认 100，clamp 1..2000，取窗口内**最新**的 N 条，超出时 `toolsTruncated=true` 且 `oldestToolAt` 是返回的最旧一条的开始时刻（更老的一页从它之前读）。同一调用跨窗口时整条记录折叠（按 `callId`，与客户端 `apply_tool_record` 同规则）；同一 `streamId` 在重启后的 runner 上会复用，只有该流最新一条的 `reasoning.id` 等于 `streamId`，更早的带 `#<seq>` 后缀（见 §19.1） |
| `GET /api/v1/sessions/{id}/messages?limit=&before=&after=` | `{messages:[{id,sessionId,seq,localId,role,content,createdAt,invokedAt,deliveryState}]}`。**按 `seq` 分页**（默认）：`before=<seq>` 取 `seq < before` 的最新 `limit` 条（升序）；`after=<seq>`（别名 `afterSeq`，页面补齐用）只给 `after` 时取 `seq > after` 的最早 `limit` 条，与 `before` 同给时取开区间内最新 `limit` 条；都不给取最新 `limit` 条（尾窗）；`seq` 是投影时分配的单调序号，前后翻页每行恰好访问一次。**`order=position`**（旧 Web 消息窗口用）：按旧时间线位置 `(createdAt, seq)` 排序分页，`beforeAt` / `afterAt` 是位置游标的时间戳部分（`before` / `after` 是其中 `seq` 部分），还可用 `untilAt` + `until`（含端点）截断上界；非整数 → 400 `invalid_before` / `invalid_after` / `invalid_until`（见 §19.2） |
| `DELETE /api/v1/sessions/{id}/messages/{messageId}` | 查询参数 `?expectedEpoch=&expectedLastSeq=`（统一写栅栏，不符 409 `session_changed`；活跃 turn 409 `turn_active`）；删除消息投影并执行闭包（同 `seq` / 同 `localId` 行 + 对应 `message_search` + 匹配的排队 prompt），写 `deleted_messages` 墓碑 → 200 `MessageDeleteResponse{deletedMessageIds, deletedCount, expandedReason?}`；消息不存在 → 404 `message_not_found`。删除后同 truncate 结算边状态（见 §16.5）；事件日志（`session_events`）不可变、不重写（见 §15.5） |
| `POST /api/v1/sessions/{id}/messages/truncate` | body `{fromSeq, expectedEpoch?, expectedLastSeq?}`（≥0，否则 400 `invalid_request`）→ 200 `MessageDeleteResponse`：删除该会话投影中 `seq >= fromSeq` 的全部消息及搜索索引/匹配队列，写墓碑；统一写栅栏：活跃 turn → 409 `turn_active`，期望不符 → 409 `session_changed`，删除后清 native session / checkpoint / resume prompts、暂停 `session_tasks` 并重算 `seedHistory`（见 §16.5） |
| `POST /api/v1/sessions/{id}/read` | body `{lastReadSeq?}`（缺省=当前 `lastSeq`；须 `0 <= lastReadSeq <= lastSeq`，否则 400 `invalid_request`）→ 200 `SessionReadStateResponse{lastReadSeq, lastReadAt?, unreadCount, manualUnread, version}`（按调用者隔离，见 §15.3） |
| `GET /api/v1/sessions/{id}/read-state` | → 200 `SessionReadStateResponse`（无记录时 `lastReadSeq:0`, `lastReadAt:null`, `unreadCount:transcriptSeq`, `manualUnread:false`, `version:initial_read_version(epoch)`） |
| `PUT /api/v1/sessions/{id}/read-state` | body `SetSessionReadStateRequest{type:"read"\|"unread", readRevision?（别名 lastReadSeq）, expectedVersion?}` → 200 `SessionReadStateResponse`。`unread` 设置手动未读标记、不动水位，是 compare-and-set：给了 `expectedVersion` 且不等于当前 `version` → 409 `read_state_conflict`，错误体 `details.readState = {readRevision, manualUnread, version}` 供客户端合并（见 §19.4）。`read` 是单调确认、**永不冲突**：水位推进到 `max(旧水位, readRevision)`（缺省=当前 `lastSeq`；须 `0 <= readRevision <= lastSeq` 否则 400 `invalid_request`）；手动未读标记仅在 `expectedVersion` 等于当前 `version`（即调用方确实见过那个手动标记）时清除——陈旧版本号的自动已读不能抹掉别处更新的手动未读，但仍推进已读水位并返 200 |
| `POST /api/v1/sessions/{id}/prompt` | body `{prompt, commandId?, clientMessageId?}`（客户端 `cwd` 字段被忽略，`hub.command.prompt.cwd` 恒为 session 的 `cwd`，空则 `null`；H-01）→ 202 `{commandId, state:"dispatched"}`（无活跃 turn：立即派发）或 202 `{commandId, state:"queued"}`（会话有活跃 turn、会话队列已有更早的 prompt、或机器 `maxConcurrentTurns` 槽位已满：入队 + `prompt.queued` 事件 + 消息投影 `queued`；同 `clientMessageId` 在队列中幂等返回原 commandId，即使队列已满也不报错）；`prompt` 超过 256 KiB（262144 UTF-8 字节）→ 400 `invalid_request`；`clientMessageId` 超过 64 字符 → 400 `invalid_client_message_id`；无在线 runner/无 `machine_id`/runner namespace 与 session 不符 → 409 `runner_unavailable`；**队列已满（`BERRY_QUEUE_MAX_PER_SESSION`，默认 100）→ 409 `queue_full`，不插入队列行/消息/`prompt.queued` 事件**；`turn.ended` 后由 hub 机器级准入按剩余槽位与公平顺序派发（`prompt.consumed` + 消息投影 `dispatched`）；runner 断线清 active、重连 `runner.hello` 自动重试派发 |
| `POST /api/v1/sessions/{id}/cancel` | body `{commandId?, reason?}` → 202；无在线 runner → 409 |
| `POST /api/v1/sessions/{id}/fork` | body `ForkSessionRequest{uptoSeq?, tag?, newId?, expectedEpoch?, expectedLastSeq?}`（`expected*` 是统一写栅栏乐观锁：在 `queue_gate` 内比对源会话的 `epoch`/`lastSeq`，不符 → 409 `session_changed`，details + 顶层给 `{epoch, lastSeq}`）→ 200 `{"session": SessionDto}`；`newId`（若提供）同 `sessionId` 校验：1–64 字符 `[A-Za-z0-9_.:-]`，非法 400 `invalid_request`；事务内克隆源会话（namespace/machine/agent/model/cwd/元数据 + `forkedFrom`/`forkedAtSeq` lineage；tag 参数覆盖或沿用源 tag；新会话 epoch 0）当前 epoch 事件至 `uptoSeq`（缺省 lastSeq；越界 400 `invalid_request`）；**将复制的事件数超过 `BERRY_FORK_MAX_EVENTS`（默认 100000——2026-12-27 深夜从 2000 调高：长会话动辄几万个事件（每个流式增量都是一个），旧中枢任何会话都能 fork，2000 让它们全都 fork 不了；`0` 不限）→ 400 `fork_too_large`，不写入任何数据**；复制事件保留原 `event_id/seq/timestamp/payload`，`origin="replay"`、`ingested_at=now`；复制对应 messages 投影（新 id、同步 message_search）→ 新会话可独立追加事件不影响源；新 id 冲突 409；不存在/跨 namespace 404 |
| `POST /api/v1/sessions/{id}/rewind` | body `RewindSessionRequest{toSeq?, beforeMessageId?, expectedEpoch?, expectedLastSeq?}`（统一写栅栏：`queue_gate` 内比对期望，不符 409 `session_changed`；二者必居其一，都不给 400 `invalid_request`——2026-12-27 深夜补上，此前空请求体会被读成 `toSeq: 0`）→ 200 `{"session": SessionDto}`；校验 `0 ≤ toSeq ≤ lastSeq`（否则 400）；`epoch+1`、保留的事件以 `origin=replay` 重放进新 epoch 所以 `lastSeq = toSeq`（按消息回退时为该消息所属回合之前，见 §16.3）、旧 epoch 事件行保留审计（`list_events` 只读当前 epoch）；`toSeq` 回退同时把 `messages` 投影裁到最后一个保留事件时间（`toSeq: 0` 清空），两种回退都忘掉原生会话 id、让 runner 丢弃缓存并把保留对话写入 `metadata.seedHistory`（见 §16.3）；有活跃 turn → 409 `turn_active`；成功后向 WS/SSE 订阅者广播 `hub.snapshot-required{sessionId, reason:"epoch_changed"}`（SSE 流结束）；旧 epoch 游标 → `snapshot_required(epoch_changed)`；新事件从 `(new epoch, seq 1)` 开始 |
| `GET /api/v1/sessions/{id}/queue` | 当前排队中的 prompt 列表 → `{items: QueuedPromptDto[]}`（client 鉴权 + namespace 校验）；队列**持久化**于 MySQL `session_prompt_queue`（按自增 queue_id FIFO；`(session_id, client_message_id)` 唯一幂等）；hub 重启保留队列，runner 重新 `hello` 后自动派发队首；peek→delete→派发在进程内串行（单实例 hub） |
| `POST /api/v1/sessions/{id}/queue/{clientMessageId}/cancel` | 取消排队项：200 `{clientMessageId, state:"cancelled"}` + `prompt.cancelled{reason:"user"}` 事件；不在队列但消息存在且已非 queued → 409 `not_queued`；不存在 → 404 `queued_prompt_not_found` |
| `POST /api/v1/sessions/{id}/queue/{clientMessageId}/steer` | 立即派发排队项：200 `{clientMessageId, state:"steered"}`；有活跃 turn 时：**仅当** runner 的 `can_steer_for(flavor)`（`steer` + `steeringAgents` 含该 flavor，旧 runner 仅 dsh）且会话 flavor 通过 metadata 门控时先试 `hub.steer`（失败再回落）；否则/回落后发 `hub.command.cancel{reason:"steer"}` 再发 `hub.command.prompt`（沿用队列项 commandId）；发 `prompt.steered` 事件；旧 turn 的迟到 `turn.ended` 被忽略（stale turn 防误派发） |
| `POST /api/v1/sessions/{id}/messages/{messageId}/retry` | 重发一条没到 agent 手里的 prompt：一律 200 `{status, localId?, invokedAt?}`——`retried`（放回队首并发 `prompt.requeued{reason:"retry"}`，会话空闲当场派发）/ `queued`（本就在排队，当场派发）/ `invoked`（agent 已接走）/ `not_now`（正在交给 agent，或任务的 prompt）/ `not_found`（没这行或已取消） |
| `POST /api/v1/sessions/{id}/permissions/{requestId}` | body `{commandId?, optionId?, payload?}` → 202 `{commandId, state:"dispatched"}`，向 session 所属 runner 下发 `hub.command.respond_permission`（`RespondPermissionParams{commandId, sessionId, requestId, optionId?, payload?}`）；**`payload` 序列化 JSON > 64 KiB（65536 字节）→ 400 `invalid_payload`（不下发）**；session 不存在 404 `session_not_found`；无在线 runner → 409 `runner_unavailable` |
| `POST /api/v1/sessions/{id}/questions/{requestId}` | body `{commandId?, answers?}` → 202 `{commandId, state:"dispatched"}`，向 session 所属 runner 下发 `hub.command.respond_question`（`RespondQuestionParams{commandId, sessionId, requestId, answers?}`）；**`answers` 序列化 JSON > 64 KiB（65536 字节）→ 400 `invalid_payload`（不下发）**；`requestId` 空/空白 → 400 `invalid_request_id`；session 不存在/跨 namespace → 404 `session_not_found`；无在线 runner / 无 `machine_id` → 409 `runner_unavailable`；`answers` 缺省 = 拒绝/取消该问题 |
| `GET /api/v1/search?q=&limit=&sessionId=` | 搜索（client 鉴权；q 必填 1–200 字符否则 400 `invalid_query`；limit 默认 20 clamp 1..100）→ `SearchResponse{sessions:[SessionDto], messages:[MessageSearchHit]}`；User 限自身 namespace，Admin 全量；带 `sessionId` 时先做会话授权（跨 namespace 404）且只搜该会话消息（`sessions:[]`）。MySQL 侧 `message_search` 表用 ngram FULLTEXT（中文 ≥2 字词；`COLLATE utf8mb4_unicode_ci`），snippet 在服务端生成（命中词前后各 40 字符） |
| `GET /api/v1/sessions/{id}/messages/search?q=&limit=` | 限定某会话的消息搜索（同上授权与校验） |
| `GET /api/v1/usage?sessionId=&from=&to=&namespace=` | 用量聚合（client 鉴权）：从 `session_events` 的 `usage.updated` 聚合 → 顶层 `UsageSummaryResponse{inputTokens,outputTokens,cacheReadTokens,cacheCreationTokens,thoughtTokens,totalTokens,events,firstTimestamp?,lastTimestamp?,byModel:[{model,inputTokens,outputTokens,cacheReadTokens,cacheCreationTokens,thoughtTokens,totalTokens,events}]}`；User 强制自身 namespace（忽略 query namespace）；Admin 可用 `namespace` 过滤或全量；带 `sessionId` 先做会话授权（跨 namespace 404）并覆盖 namespace；`from`/`to` 可选整数 ms，非整数或 from>to → 400 `invalid_query`；totalTokens 缺省回退 input+output，model 缺失归 `unknown`，畸形 payload 行跳过；byModel 按 model 升序 |
| `GET /api/v1/models[?agent=&machine=&session=]` | 模型目录（client 鉴权，Admin/User 均可）。目录服务 claude/dsh/codex 且目录里有该 agent 的网关时由**模型目录**作答（`source:"catalog"`，`updatedAt` = 目录戳）：带 `machine` 每行说该机器现在能否用（`available` / `unavailableReason`）、所在网关（`sourceId` / `sourceName`）；带 `session` 取会话的机器，并标 `isCurrent`，dsh 另给 `currentEffortId`（会话当前档位）。否则返回静态目录：`ModelCatalogResponse{models:[ModelInfo], source:"builtin"\|"file:<path>", updatedAt?}`；`agent` 过滤 = 显式列出该 agent 的模型 + 通用模型（`agents:null`）；未知 agent → `{models:[]}`；目录来源：env `BERRY_MODEL_CATALOG_FILE`（`{"models":[...]}` 或裸数组；非法/缺失/重复 id 启动即失败）否则内置默认 11 条（claude opus/fable/sonnet/haiku、codex gpt-5.5、通用 gpt-5.2、gemini 5 条） |
| `POST /api/v1/devices` | 推送设备登记（client 鉴权）：body `RegisterDeviceRequest{platform(1–32), pushToken(1–512), deviceId?(≤128)}` → 200 `{device: DeviceDto}`；按 `(platform, sha256(pushToken))` 幂等 upsert（沿用原 id、更新 deviceId/updatedAt）；User → userId=本人，Admin → null；**归属锁定（L-07）：已属某用户的设备不允许改绑其他用户 → 409 `device_owned_by_other`；Admin 刷新保留原 owner；无主设备（userId=null）可被用户首次认领**；违规 400 `invalid_device` |
| `GET /api/v1/devices` | → `DeviceListResponse{devices}`；User 仅自己的，Admin 全部（createdAt ASC, id ASC） |
| `DELETE /api/v1/devices/{id}` | 成功 204；不存在/不属于当前 User → 404 `device_not_found`；Admin 可删任意 |
| `GET /api/v1/push/key` | Web Push（2026-12-28，client 鉴权）→ `{publicKey}`：中枢的 VAPID 公钥（65 字节，base64url 无填充），浏览器以它订阅。中枢没有 `BERRY_VAPID_PRIVATE_KEY` → 404 `push_not_configured` |
| `PUT /api/v1/push/subscriptions` | body `PutPushSubscriptionRequest{endpoint(1–4096), keys:{p256dh, auth}}`（即浏览器 `PushSubscription.toJSON()`）→ 200 `{ok}`。按 `sha256(endpoint)` 幂等 upsert，记在调用者的命名空间下（User 自己的；Admin 为 `default`）。密钥不是能用的公钥 / 16 字节 auth → 400 `invalid_push_subscription`；未配置 → 404 `push_not_configured` |
| `DELETE /api/v1/push/subscriptions` | body `DeletePushSubscriptionRequest{endpoint}` → 200 `{ok, removed}`；User 只能删自己命名空间的 |
| `POST /api/v1/push/test` | 向调用者的全部订阅（Admin：全部命名空间）推一条测试通知 → `PushSendResult{sent, failed, subscriptions}`；推送服务答 404/410 的订阅被删除并计入 `failed` |
| `GET /api/v1/notify/status` | Admin 鉴权 → `NotifyStatus`（§21）：每条通知通道配没配（不写任何密钥）、自启动以来的收下/拒收/失败/留存计数、上次结果与时间；ServerChan 另带 `dailyCap` / `takenToday` / `stoppedBy`，Web Push 另带订阅数、送达过的订阅数、最近一次送达时间 |
| `GET /api/v1/machines?namespace=` | `{machines:[{id, namespace, name, runnerVersion, capabilities, onlineState, lastSeenAt, createdAt, updatedAt, runnerBuild?}]}`；`runnerBuild`（2026-12-29）= 连着的 runner 在 hello 里说的 `buildSha256` 对到 `runner-builds` 里的一行 `{id, platform, version, sha256}`——semver 每个构建都一样，看它在哪个构建上要靠这个；runner 不在线、没说、或跑的是中枢已不留的构建时没有这个字段 |
| `GET /api/v1/machines/{id}` | `{machine}`；404 `machine_not_found` |
| `POST /api/v1/sessions/{id}/model` | body `SetSessionModelRequest{model?: string\|{provider,modelId}\|null, effort?: string\|null}`（E-08）：`model` 缺省保留会话现有模型，`null` 回到默认；`effort` 同理，存 `metadata.modelReasoningEffort`。选模型按**切换**语义过一遍目录：这台机器用不了的模型 → 409 `{error:{code:"model_unavailable", message, reasonCode, model}, reasonCode, model}`（`reasonCode` ∈ `machine-offline` / `no-key` / `machine-local` / `not-mounted` / `model-missing`…）。成功 200 `{ok, model, sourceId, fallback?, session}`。 |
| `/api/v1/model-catalog…` | **模型目录管理**（仅 owner：`Caller::Admin`，用户 token 403 `owner_only`）：`GET` 状态 `{disabled, broken?, unreadable, catalog?:{revision, updatedAt, sources, models}, machines:[{machineId, name, online, capable, collectedAt, lastReadError?, gone?, relayConnected（按 runner 实际 relays 连接计算，不是 online）, claude{status,note?}, dsh{…}, reachability:{sourceId→{claude, dsh, codex?, checkedAt}}, holds{claude, dsh[]}, groups?}]}`；`DELETE` 关闭目录（清空并撤销所有令牌）；`GET /calls?machineId=`（审计行，7 天；`machineId` 只看一台机器的）；`POST /sources`（Track 3-C owner 建源：`claude`/`dsh`/`codex` facet 至少一个、`models` 初始勾选、`key` 只写封存；`relayMachineId?` 把该源的机器代发固定到那台机器——用于把某台机器 loopback 上的共享模型网关（内置引擎）开放给其他机器的会话；固定源从不由 hub 直连，pinned 机离线/不能代发即 502 `pinned-machine-offline`；同地址但 `relayMachineId` 不同的源可并存）；`PATCH\|DELETE /sources/{id}`（改名/改址（改址清 sealed key）/`relayMachineId`（改目标清 sealed key）/`fastModel`/`context1m`/`disabled` 单源启停/facets 替换或清除；重名 409 `name-taken`、同址同 `relayMachineId` 409 `gateway-exists`+`sourceId`、机器持 key 409 `gateway-in-use`+`machines`）；`POST /sources/{id}/discover`；`GET /usage?days=`（Track 3-D 日聚合用量/成本）、`GET\|PUT /budgets` + `DELETE /budgets/{id}`（预算 scopeKind `session|namespace|source|model|agent`、windowKind `day|month`、soft/hard 微美元）、`GET /health`（每源熔断状态）；`/calls` 行现带 tokens/cost/usageSource。`POST /models`（已存在则重新勾选并返回同一行）；`POST /models/shown{ids, shown}`；`PATCH\|DELETE /models/{id}`（机器在用 409 `model-in-use`+`machines`）；`POST /collect`、`POST /machines/{id}/collect`、`POST /machines/{id}/probe`（先重读再**立刻**重探，不看上次探测的时间；runner 未连 503 `runner-not-connected`）、`DELETE /machines/{id}`（忘记：离开期间不列出，回来即重读）、`POST /unreadable/acknowledge`。每个写操作都应答整份状态。目录 `broken`（如密钥不对）时写操作 503 `catalog-unavailable`。 |
| `ANY /api/v1/relay/{claude\|dsh\|codex}/{sourceId}/{tail}` | **模型中继**（E-08）：agent 进程带会话令牌调上游网关。鉴权取 `Authorization: Bearer` 或 `x-api-key`（与 key 的两种放法一致，中枢把真 key 放回原位）；令牌绑定会话、机器与一组网关 `agent:srcId`，空闲 12h 过期、会话归档/删除即撤销（归档时仍在跑的 turn 先被取消——`PATCH /api/v1/sessions/{id} {"status":"archived"}` 发 `hub.command.cancel{reason:"archived"}`——这样 agent 不会在令牌撤销后撞上 401）。限流：匿名 50/s（burst 100）、按地址 100/s（burst 200）、按会话 30/s（burst 60）。超时：首字节 60s（`BERRY_RELAY_FIRST_BYTE_TIMEOUT_MS`）、流空闲 300s（`BERRY_RELAY_STREAM_IDLE_TIMEOUT_MS`）、单次 30 分钟、换盘 drain 窗口 `BERRY_RELAY_DRAIN_MS`（0=立即）；body ≤ 32MiB。错误体按 agent：claude/dsh 为 `{"type":"error","error":{"type","message","reasonCode"}}`，codex 为 OpenAI `{"error":{"message","type","code"}}`；都带头 `x-berry-relay-reason`：401 `no-token` / `token-unknown`、403 `origin-refused` / `gateway-not-given` / `gateway-disabled`、404 `unknown-agent` / `gateway-unknown` / `model-unknown`、413 `body-too-large`、429 `rate-limit-*` / `budget-exceeded`（带 `Retry-After`）、502 `gateway-address` / `gateway-unreachable` / `gateway-stream-failed` / `pinned-machine-offline`、503 `gateway-no-key` / `gateway-offline` / `gateway-circuit-open` / `budget-check-failed`、504 `gateway-first-byte-timeout` / `gateway-stream-idle-timeout` / `hub-time-limit`。每次调用（或拒绝）写 `model_call_audit`（Track 3-D：旁路读 provider usage、`usage_source`、按价目表算 `cost_usd_micros`；非拒绝对另入 `model_usage_daily`），不含 key、令牌与内容。调用前查熔断与预算；4xx/5xx 小 JSON 错误体按配置脱敏 `projects/<id>`/`aiplatform.googleapis.com`。 | 所有模型调用都由机器执行，中枢不直连上游（`2.2-W1-08` 收尾已删 `send_direct`）：服务 Runtime 声明 `gatewayRoutes` 时把调用交给它的内置回环网关（`127.0.0.1:18790`，带派生 relay token 与 `x-berry-source-id`）；固定源只经 `relayMachineId` 机器；其余旧 Runtime 由可代发机器（`relaysModelCalls`）经 `hub.relay_open` 原样代发（见 hub→runner 方法表；审计行 `provider` 记那台机器）。无可用机器 / 服务 Runtime 离线回 503 `gateway-offline`；机器代发失败另有 502 `gateway-unreachable` / `machine-went-away` 与 `machine-buffer-full`（调用方完全不读、中枢已为它持有 32MiB）。

规划（M2–M4，全量 P0）：auth（login/refresh）、passkey、devices、files、models、bots / telegram / serverchan / relay / voice / telemetry / jobs / search / fork / rewind 等。

错误响应形状：`{"error":{"code":"...","message":"..."}}`，常见 code：`unauthorized`（401）、`not_found` / `session_not_found` / `machine_not_found` / `queued_prompt_not_found`（404）、`invalid_request` / `invalid_cursor` / `invalid_status` / `invalid_namespace` / `invalid_client_message_id` / `invalid_payload`（400）、`invalid_permission_mode` / `invalid_interaction_mode`（400，D-03）、`fork_too_large`（400）、`origin_not_allowed`（403）、`runner_unavailable` / `queue_full` / `device_owned_by_other` / `turn_active` / `session_changed`（统一写栅栏乐观锁冲突，details 含 `{sessionId, epoch, lastSeq}`）/ `machine_capability_mismatch` / `goal_conflict` / `goal_not_found` / `stale_plan` / `plan_not_proposed` / `plan_resolved`（409）、`too_many_requests`（429，带 `Retry-After`）、`session_not_owned`、`too_many_subscriptions`、`method_not_found`、`internal_error`（500）。

**全局 HTTP 限流（M-08）**：除 `/health` 外所有请求（含 SSE / 三个 WS upgrade）经过进程内固定窗口限流——每调用者每 60s 窗口最多 `BERRY_HTTP_RATE_LIMIT_PER_MIN`（默认 600，0 禁用）次请求，并有每 1s 突发上限 `BERRY_HTTP_RATE_LIMIT_BURST`（默认 100，0 不设）。调用者键 = bearer token（`Authorization: Bearer` 或 `?token=` 任一）的 SHA-256 前 16 位十六进制；请求不带 token 时取 `X-Forwarded-For` 首段，否则共享 `anonymous` 桶。超限返回 `429 {"error":{"code":"too_many_requests","message":"..."}}` + `Retry-After`（秒）。login/register 仍保留按 username 的更严限流（见 §9）。

**Origin 白名单（L-15）**：设置 `BERRY_ALLOWED_ORIGINS`（逗号分隔，大小写与尾斜杠不敏感）后，`/api/*` 与 `/ws/v1/{client,runner,terminal}` 携带不匹配的 `Origin` → `403 {"error":{"code":"origin_not_allowed",...}}`；无 `Origin` 头的非浏览器请求放行；`/health` 豁免。未设置时不做校验。

## 7. 命令与幂等

- 命令带 `commandId`（客户端生成 UUID），重复提交同 id 幂等；prompt 另带 `clientMessageId` 与用户消息行绑定（乐观发送 → `prompt.*` 投递状态）。
- runner 按 `commandId` 幂等执行后发 `runner.command.receipt{commandId, state, error?}`；state：`accepted|applied|rejected|failed`。hub 侧校验（L-10）：`state` 必须属上述枚举、`commandId` 非空且 ≤128 字符，否则 `error.code = "invalid_params"` 且不落库；**未知 `commandId`（hub 内存无该命令记录）的 receipt 只记日志、ack `{ok:true}`，不新建 `commands` 行**；已知命令更新既有行的 `state/error/updated_at`（`UPDATE`，不插入）。

## 8. 版本与演进

- `protocolVersion`/`apiVersion` 只在 hello 协商；破坏性变更升 `protocolVersion`。
- 事件 payload 新增字段必须可选；删除/改名视为破坏性。
- 未知事件类型必须可容忍（`BerryEventPayload::Unknown`）。

## 9. 鉴权与多用户 / namespace（M3 B1）

- **静态管理员 token**：`BERRY_CLIENT_TOKEN`（或 `BERRY_HUB_TOKEN` 回退）→ `Caller::Admin`，可访问所有 namespace（兼容现有工具链/测试）。
- **用户 token**：`POST /api/v1/auth/login` 签发（32 字节随机 hex；库中只存 sha256 hex；记录 `subject_kind="user"`, `subject_id`, `namespace`, `scopes="client"`, `expires_at` 默认 30 天，env `BERRY_AUTH_TOKEN_TTL_DAYS`）→ `Caller::User{user_id, namespace}`，仅可访问自己 namespace 的会话/机器。
- **runner**：`/ws/v1/runner` 用 `BERRY_RUNNER_TOKEN`（或 `BERRY_HUB_TOKEN`）；`runner.hello.namespace`（runner CLI `--namespace` / env `BERRY_RUNNER_NAMESPACE`，缺省 `default`）决定 machine 的 namespace。
- **token 卫生（L-01）**：`POST /api/v1/auth/login` 成功后（best effort）删除已过期 `auth_tokens`（`expires_at IS NOT NULL AND expires_at < now`），并按 `BERRY_AUTH_MAX_TOKENS_PER_USER`（默认 20，0 不限）只保留该用户最新的 N 个 token（更旧的删除；同一登录窗口内仍以 3ms 级 created_at 排序，并列按 id 降序）。过期的 token 也会被保留策略 sweep 删除（见下）。
- **认证端点**（login / register 均按「action + 用户名」维度做进程内固定窗口限流：默认 20 次 / 5 分钟，env `BERRY_AUTH_RATE_LIMIT_MAX` / `BERRY_AUTH_RATE_LIMIT_WINDOW_MS`；成功与失败都计数，用户名按大小写不敏感归一；超限 429 `too_many_requests` + `Retry-After` 秒头；全局 HTTP 限流见 §6）：
  - `POST /api/v1/auth/register`：body `{username, password, namespace?}`；两条路径：
    - **匿名 bootstrap**：仅当没有任何用户时允许，且首个用户**强制**落在 `default` namespace（请求其它 namespace → 400 `invalid_namespace`）；check-then-insert 由 MySQL 命名锁 `berry_auth_bootstrap` 原子化（`COUNT(*)==0` 才 INSERT），并发匿名请求恰一个 201、其余 403 `forbidden`。已有任何用户后匿名注册一律 403 `forbidden`。
    - **Admin token**（`BERRY_CLIENT_TOKEN` / `BERRY_HUB_TOKEN`）：可指定 namespace，必须匹配 `^[A-Za-z0-9_.-]{1,64}$`，否则 400 `invalid_namespace`；缺省 `default`。
    - 201 `{user}`；重名 409 `username_taken`；密码 8–256 / 用户名非法 400 `invalid_password`/`invalid_username`。
  - `POST /api/v1/auth/login`：body `{username, password}` → `LoginResponse{accessToken, expiresAt?, user}`；失败一律 401 `invalid_credentials`；未知用户名（或用户无密码哈希）也会执行一次 dummy Argon2 校验以抹平与错误密码的时延差（无用户名存在性时序 oracle）。
  - `GET /api/v1/auth/me`：用户 → `{user, scopes:"client", namespace}`；Admin → `{user:null, scopes:"admin"}`。
  - `POST /api/v1/auth/logout`：吊销当前用户 token；Admin 为 204 no-op。
  - 密码哈希：argon2（default + 随机盐）。
  - passkey / 2FA / refresh：扩展点保留（未实现）。
- **namespace 隔离语义**：
  - 跨 namespace 的 session / machine 按**不存在**处理：REST 404 `session_not_found` / `machine_not_found`；WS client 订阅 → `hub.error{code:"session_not_found"}` 且不订阅/不回放；WS `client.prompt/cancel` 同语义。
  - 列表强制钉在调用者 namespace（`GET /sessions`、`GET /machines` 忽略 `?namespace=` 的其它值）。
  - `POST /api/v1/sessions`：用户强制自身 namespace；body 显式给不同 namespace → 403 `namespace_forbidden`；带 `machineId` 且该 machine 已存在但 namespace 不符 → 403 `machine_namespace_mismatch`；get-or-create 命中其它 namespace 的 sessionId → 404。
  - Admin 不受限。

## 10. 终端 / PTY 通道（M3 B8d）

- **客户端 WS**：`GET /ws/v1/terminal?token=<client token>&sessionId=<sid>`（`Authorization: Bearer` 优先；无效凭据升级前 401）。`sessionId` query 仅兼容提示，**以 `terminal.open` 参数为准**。
- client→hub（`{id?, method, params}`；带 `id` 时额外回 RpcResponse ack）：
  - `terminal.open` `TerminalOpenParams{terminalId?, sessionId, cols, rows, cwd?, shell?, reattach?}`（cols/rows ≥1）。`reattach: true`（E-10）：回到本调用方在同一 session 上留下的、当前没有页面连着的终端（见下"回到终端"）；没有可回的则照常新开。**H-01 / L-06（服务端固定）**：客户端传入的 `terminalId`、`shell`、`cwd` 一律被**忽略**——`terminalId` 恒由 hub 生成（`term_` + 8 随机字节随机段，无法预测/抢占，故客户端不再能触发 `terminal_exists`）；下发给 runner 与回显 `terminal.opened` 的 `shell` = 服务端配置 `BERRY_TERMINAL_SHELL`（未设则 `null`，runner 回退自身 `$SHELL`/`/bin/sh`）；`cwd` = session 的 `cwd`（为空则 `null`，runner 回退自身配置 cwd）。hub 会记录一条 `terminal.open` 审计日志（terminalId/sessionId/machineId/namespace/shell/cwd）。
  - `terminal.input` `TerminalInputParams{terminalId, data}`（RFC 4648 标准 base64 带 padding 无换行；解码后 ≤64 KiB）
  - `terminal.resize` `TerminalResizeParams{terminalId, cols, rows}`
  - `terminal.close` `TerminalCloseParams{terminalId}`
- hub→client 通知：`terminal.opened{terminalId, sessionId, cols, rows, shell?, reattached}`（`reattached: true` = 回到了已有终端，其后先回放它这段时间的输出）、`terminal.output{terminalId, data(base64)}`、`terminal.exit{terminalId, exitCode?, signal?}`、`terminal.error{terminalId?, code, message}`（code：`invalid_frame` / `session_not_found` / `runner_unavailable` / `terminal_exists` / `terminal_not_found` / `terminal_failed` / `too_many_terminals` / `internal_error`；可选字段序列化为 `null`）。
- **终端数量上限（M-05）**：`terminal.open` 在登记 registry 前原子检查——每连接 `BERRY_TERMINAL_MAX_PER_CONN`（默认 4）、每 session `BERRY_TERMINAL_MAX_PER_SESSION`（默认 4）、每 machine/runner `BERRY_TERMINAL_MAX_PER_MACHINE`（默认 16）；任一超限回 `terminal.error{terminalId, code:"too_many_terminals", message}`（带 `id` 时同时回 RPC error 同 code），**不向 runner 下发 `hub.command.terminal_open`**。
- **终端 idle timeout（M-05）**：hub 记录每个终端 `last_activity_ms`，由 `terminal.open` / `terminal.input`（成功转发）/ `terminal.resize` / `runner.terminal_output` 刷新；周期 sweeper（间隔 = 超时一半，夹在 25ms..=60s）把 `now - last_activity >= BERRY_TERMINAL_IDLE_TIMEOUT_MS`（默认 900000 = 15 分钟；`0` 禁用）的终端从 registry 移除、尽力向 runner 发 `hub.command.terminal_close`、并给 client 发 `terminal.exit{terminalId, exitCode:null, signal:null}`。
- hub→runner：`hub.command.terminal_open` `RunnerTerminalOpenParams{terminalId, sessionId, cols, rows, cwd?, shell?}`（`terminalId` 服务端生成；`cwd` = session.cwd 或 `null`；`shell` = `BERRY_TERMINAL_SHELL` 或 `null`；客户端值不下发）、`hub.command.terminal_input`、`hub.command.terminal_resize`、`hub.command.terminal_close`。
- runner→hub：`runner.terminal_output{terminalId, data(base64)}`（原始字节 ≤16 KiB/帧）、`runner.terminal_exit{terminalId, exitCode?, signal?}`、`runner.terminal_error{terminalId, message}`。
- **回到终端（E-10）**：终端属于打开它的调用方（admin 令牌 / 某个用户——该用户的任一令牌都算），不属于某一条连接。hub 为每个终端留最近 256 KiB 输出（环形，最旧的先丢）。页面连接断开 ≠ 页面关闭终端：PTY 保留、标记 detached；同一调用方对同一 session 发 `terminal.open{reattach:true}` 时，回到**最近活跃的 detached 终端**（id 不变；别的页面正连着的终端不会交出去），回 `terminal.opened{reattached:true}`、让 runner 按页面当前尺寸 resize、再把环形缓冲按 ≤12 KiB 字节一块回放成 `terminal.output`（字节流，不保证按原帧切分）。`terminal.input/resize/close` 对"本连接正连着的终端"生效（多页同连一个终端时任一页都可写、都可关，关闭对所有页面生效）。
- **detached timeout（E-10）**：没有页面连着的终端保留 `BERRY_TERMINAL_DETACHED_TIMEOUT_MS`（默认 600000 = 10 分钟；`0` = 只受 idle timeout 约束）后被 sweeper 关闭（同 idle：移除 registry、尽力 runner close、给连着的页面发 `terminal.exit(null)`）。sweeper 在两个超时任一开启时运行，节奏取较短者。
- 语义：`terminal.open` 立即回 `terminal.opened`（不等 runner ack）；`terminal.close` 立即移除 registry、尽力发 runner close、并回 `terminal.exit{exitCode:null,signal:null}`（迟到的 exit 丢弃）；runner 断线 → 其连接名下 terminals 逐个 `terminal.exit(null)` 并清理；client 断线 → 只解除连接，PTY 保留给回来的页面（E-10）；某页面出站队列满/已关闭 → 只解除该页面（PTY 不为此关闭，其它连着的页面不受影响）；namespace 隔离同 §9（跨 namespace 报 `session_not_found`）；runner 解析同 §5.1（`session.machine_id` 非空、在线 runner、runner namespace == session namespace，否则 `terminal.error{code:"runner_unavailable"}`）。
- runner 能力：`runner.hello.capabilities.terminal = true`；hub 下发 `shell` 仅取服务端配置 `BERRY_TERMINAL_SHELL`（缺省 `null` → runner 自身 `$SHELL` > `/bin/sh`），`cwd` 仅取 session.cwd（缺省 `null` → runner 配置 cwd > 进程 cwd）；客户端不再能指定 shell/cwd/id（H-01）。
- 未实现（后续）：hub 侧输出速率限流；超过 256 KiB 的回放（更早的输出不保留）。

## 11. 保留 / 裁剪（M-10）

- store `Store::prune_old_data(older_than_ms)` 删除：① **旧 epoch** `session_events`（`epoch < sessions.epoch` 且事件 `timestamp < older_than_ms`；当前 epoch 永不删）；② `commands`（`updated_at < older_than_ms`）；③ 过期 `auth_tokens`（`expires_at IS NOT NULL AND expires_at < now`）；④ 过期 `bind_codes`（`expires_at < older_than_ms`）；⑤ `telemetry_events`（`received_at < older_than_ms`）。返回 `PruneReport{events, commands, authTokens, bindCodes, telemetryEvents}`。未完成的 `session_prompt_queue`、sessions、messages、当前 epoch 事件不动。手动维护入口见 §14.5 `POST /api/v1/maintenance/prune`。
- hub 在 `BERRY_RETENTION_DAYS > 0`（默认 0 = 禁用）时随启动 spawn 周期任务（`BERRY_RETENTION_SWEEP_MS`，默认 3600000 = 1h）：启动即跑一次，cutoff = `now - days*86400000`。
- 队列/ fork 上限与 runner.event 校验分别见 §6 / §5.1。

## 12. 会话模式 / goal / 计划审批 / 状态投影（M3 B6h）

### 12.1 权限模式与交互模式（D-03）

- 存储：迁移 `0007_modes_state_projection.sql` 给 `sessions` 加 `permission_mode` / `interaction_mode`（`VARCHAR(32) NULL`）；`SessionDto` 暴露 `permissionMode?` / `interactionMode?`（只增字段）。
- **规范词表**（旧 `shared/src/modes.ts`）：`default`、`acceptEdits`、`auto`、`bypassPermissions`、`plan`、`ask`、`debug`、`autoReview`、`read-only`、`safe-yolo`、`yolo`、`request-review`、`always-proceed`。两个轴共用该词表；`permissionMode` 另受 flavor/agent 允许表约束（旧 `shared/src/flavors.ts` 的 `permissionModes`：claude=`default/acceptEdits/auto/bypassPermissions/plan`，codex=`default/read-only/autoReview/yolo`，dsh/copilot/gemini/kimi/berry/zcode=`default/read-only/safe-yolo/yolo`，cursor=`default/plan/ask/debug/autoReview/yolo`，agy=`request-review/acceptEdits/plan/always-proceed`，grok=`default/auto/plan/bypassPermissions`，opencode=`default/plan/yolo`，hermes=`default/safe-yolo/yolo`，pi=空（不支持设置），未知/缺省 flavor 回落 claude 表）。flavor 取值：`session.metadata.flavor` → `session.agent` → `claude`。
- 端点：`POST /api/v1/sessions/{id}/mode`（**不**在 `PATCH /sessions/{id}` 上，保持旧 body 形状不变）。
  - body 至少给一个字段；`permissionMode` 未知/不被 flavor 允许 → 400 `invalid_permission_mode`；`interactionMode` 未知 → 400 `invalid_interaction_mode`；`commandId` 可选（≤128 字符，缺省生成）。
  - 机器能力约束：若 session 的 machine 在 `capabilities.permissionModes`（或 `permission_modes`）/ `capabilities.interactionModes`（或 `interaction_modes`）声明了数组（空数组也算声明），所请求模式不在其中 → 409 `machine_capability_mismatch`。
  - 成功：更新 `sessions.permission_mode` / `interaction_mode` → 追加并广播 `session.mode.changed{permissionMode?, interactionMode?}`（`source.kind="hub"`, `channel="state"`）→ 若 session 所属 runner 在线，下发 `hub.command.session_config`（`SessionConfigCommandParams`）并 `dispatched:true`，离线则仅持久化 `dispatched:false`（恢复时由后续/runner 应用）。
  - 读取：`GET /sessions/{id}` / 列表的 `SessionDto` 与 `GET /sessions/{id}/snapshot` 的 `state.mode{permissionMode,interactionMode}`。
  - 事件同步：`session.mode.changed` 经 runner `runner.event` 到达时，append 事务同样把其中的 `permissionMode`/`interactionMode` 写回 `sessions` 列并投影到 `state.mode`。

### 12.2 goal.command（D-04 / D-05）

- 端点：`POST /api/v1/sessions/{id}/goal`，body `{command:"set"|"show"|"clear"|"pause"|"resume", objective?, tokenBudget?（别名 budget）, commandId?}`。
  - `set` 必须有非空 `objective`（≤4000 字符，旧 `MAX_CODEX_GOAL_OBJECTIVE_CHARS`）；`tokenBudget`（若给）须 ≥0；其他非法 body → 400 `invalid_request`。
  - `show`：纯本地，不要求 runner、活跃 turn 时也允许；追加 `goal.command{action:"show", executedLocally:true}`，返回投影中的当前 `goal`（无则 null），`state:"locally_executed"`。
  - `set/clear/pause/resume`：需要无活跃 turn（否则 409 `turn_active`）且 runner 在线（否则 409 `runner_unavailable`）；与当前 goal 冲突 → 409：已有 active/paused goal 时 `set` → `goal_conflict`；`pause` 非 active / `resume` 非 paused → `goal_conflict`；无 goal 时 `pause/resume/clear` → `goal_not_found`。
  - 成功顺序：下发 `hub.command.goal`（`GoalCommandParams{commandId, sessionId, command, objective?, tokenBudget?}`）→ 追加并广播 `goal.command{action, objective?, executedLocally:false}`（`channel:"control"`）→ 追加并广播规范化状态事件：`set`/`pause`/`resume` → `goal.updated`（`set` 生成 `goalId="goal_..."`, `status:"active"`, `origin:"synthesized"`, `tokenBudget`, `tokensUsed:0`, `createdAt/updatedAt=now`；`pause` → `status:"paused"`；`resume` → `status:"active"`），`clear` → `goal.cleared{goalId, reason:"user"}`。
  - **runner 契约**：`hub.command.goal` 只对 `set`/`pause`/`resume`/`clear` 下发（`show` 纯 hub 本地，不下发）。runner 收到后只执行/跟踪本地状态并发 `runner.command.receipt`，**不得**为 hub 下发的 goal 命令重复发 `goal.command`/`goal.updated`/`goal.cleared`（canonical 事件恒由 hub 追加）；仅当 provider 自行报告 goal 变化（如 `thread/goal/updated`、`thread/goal/cleared` 的 usage/blocked/complete 迁移）时才发 `goal.updated`/`goal.cleared`，其到达按 seq 覆盖 hub 的 canonical goal 作为权威。
  - `GoalCommandResponse{commandId, command, state:"dispatched"|"locally_executed", goal?, eventIds}`。
  - 状态机（D-04）：`goal.updated{status:"complete"}` 立即投影为 complete（不延迟）；`goal.cleared` 若给出非空 `goalId` 且与当前 goal 不一致则忽略（陈旧），否则清空。`goal.command` 历史保存在 `state.goalCommands`（≤50 条）。

### 12.3 计划审批（D-06）

- 端点：`POST /api/v1/sessions/{id}/plan/approve`，body `{planId, decision:"approve"|"reject", feedback?, commandId?}`。
  - 校验：`planId` 非空、`decision` 为 approve/reject、`feedback` ≤4000 字符，否则 400 `invalid_request`。
  - 投影中无 plan 或 `planId` 与当前 plan 不一致 → 409 `stale_plan`；plan 的 `kind` 存在且非 `"proposed_plan"`（如 `todo_list`）→ 409 `plan_not_proposed`；plan 已是 `approved`/`rejected` → 409 `plan_resolved`；无在线 runner → 409 `runner_unavailable`。
  - 成功：下发 `hub.command.plan_response`（`PlanResponseCommandParams{commandId, sessionId, planId, decision, feedback?}`）→ 追加并广播 `plan.updated{plan}`（保留原 entries/markdown/kind/source，`status` 设为 `"approved"`/`"rejected"`，`source.kind="hub"`）→ 202 `PlanResponseResponse{commandId, planId, decision, state:"dispatched", plan, eventIds}`。
  - 说明：拒绝不改写为 `plan.removed`；计划保留在投影中带 `status:"rejected"` 供下一轮修改。**runner 契约**：收到 `hub.command.plan_response` 后按 decision 推进（如 Codex `implementCodexPlan`/继续 turn、或把 feedback 回给模型）并发 `runner.command.receipt`，**不得**为审批决定重复发 `plan.updated`（`status:"approved"|"rejected"` 恒由 hub 追加广播）；之后模型产出新 plan / 新 todo 的 `plan.updated` 照常由 runner 发。当前 runner 尚未处理该 method（忽略未知帧，见 §5.1「其余」），由 B6d/后续补齐。

### 12.4 workflow 解析上移 hub（D-07）

- 纯函数入口 `berry_hub::workflow`（无状态、无 DB，已从旧 `web/src/components/ToolCard/workflowParse.ts` 241 行移植）：
  - `strip_workflow_truncation_markers(&str) -> (String, bool)`（`[berry: truncated N chars]`，大小写不敏感、可省 `s`/空白）；
  - `parse_workflow_input(&Value) -> Option<WorkflowPlan>`（`meta.name/description/phases`、`run_in_background`、无 meta phases 时回落脚本 `phase('X')`；`label:` opts 1..=60 字符配对最近 `{...}` 内 `phase:` sibling，未声明 phase 追加、无 phase 归 `strayAgents`）；
  - `parse_workflow_result(&Value) -> Option<WorkflowOutcome>`（`Completed{name, agents, returnValue}` 支持 fenced/bare JSON 与截断标记清理、`Background{name, jobId}` 从 `workflow "N" started in the background as job workflow-<hex>`、`Error{message}` 从 `Error:` 前缀；外层仅解包文档化容器 content/text/output/error/message/result）；
  - `normalize_workflow_record(workflow_id, plan?, outcome?) -> WorkflowRecord`（phases→`WorkflowPhase{index,title,detail,status}`，agents→`WorkflowAgent{index,label,phaseIndex,state}`，状态 running/backgrounded/completed/failed，完成时 phases 全 completed，background 时首 phase in_progress）；
  - `normalize_workflow_started(workflow_id, &Value)` / `normalize_workflow_outcome(workflow_id, plan?, &Value)`；
  - `workflow_event_for_tool(&ToolCallRecord) -> Option<BerryEventPayload>`：工具名 `workflow` / `*.workflow` / `*:workflow` 时，进行中→`workflow.started`（`run_in_background` 为 `workflow.backgrounded`），完成→按结果 `workflow.completed` / `workflow.backgrounded` / `workflow.failed`，失败→`workflow.failed`，取消/中断→`workflow.cancelled`。
- hub 自身投影消费结构化的 `workflow.*` 事件（见 §12.5）；**不**会从 `tool.*` 事件自动合成 `workflow.*`（避免与 runner adapter 双发导致 seq 分歧）——runner/适配器可在收到 `workflow` 工具记录时调用 `workflow_event_for_tool` 产出事件。该契约由 B6d/后续在 runner 侧接线；无需 runner 传额外字段（`ToolCallRecord.input/output` 已携带原始文本）。

### 12.5 session_state 投影（B-11）

- 持久化：`session_state` 表（迁移 0007 扩列）单行/会话；每次 `append_event*`（含 runner 事件、hub 事件、队列事件）在同一事务内 `projection.apply(event)` 后 upsert；`fork_session` 在克隆事务内折叠被复制事件生成投影；`rewind_session` 删除投影（新 epoch 从空开始，session 级 mode 列保留）。`Store::get_session_state(id)` / `Store::rebuild_session_state(id)`（从当前 epoch 事件全量重建，与增量投影序列化一致）。
- 快照：`GET /api/v1/sessions/{id}/snapshot` 的 `state` 字段 = 投影（camelCase，字段对齐 client-core `SessionView`）：`state, mode{mode,permissionMode,interactionMode}, goal, goalCommands[], plan, workflows[], background[], subagents[], pendingPermissions[], questions[], usage, usageRoundSummaries[], rateLimit, activeTurn, turns[], errors[], notices[], compactions[], prompts[], waiting, tools[], images[], diffs[]`。快照的 `state.mode` 以 `sessions` 列为准。
- 事件族映射：`permission.*`/`question.*` 增删 pending 列表；`plan.updated/removed`；`goal.*`；`workflow.started/updated/backgrounded/completed/failed/cancelled/removed`（合并字段、按 `(startedAt, workflowId)` 排序）；`background.started/updated/finished/snapshot/lost/attention`（snapshot 整体替换）；`subagent.started/updated/completed/failed/cancelled`；`usage.updated/round_summary/rate_limit`；`error.occurred/retry/resolved` 与 `notice`（**D-12 折叠**，见 §3.2.6）；`context.compaction.started/summary/completed/failed`（按 `compactionId` 合并，缺省用最后进行中的槽位）；`turn.started/updated/ended`（`activeTurn` + `turns[]`）；`session.state.changed`/`session.mode.changed`；`prompt.*`/`prompt.wait_changed`；`artifact.image/diff`；`tool.*`（按 `callId` 合并）。
- **排队等待 `prompt.wait_changed`（Berry 2.1 `2.1-W1-06` / PR-P1）**：payload `{sessionId, waiting, reason?, since?, turnStartedAt?, lastProgressAt?, attempts?, machineBusy?, machineCapacity?}`（camelCase）。`reason` 为 `PromptWaitReason` 七个值：`agent_turn | awaiting_user | agent_starting | agent_offline | session_archived | dispatching | machine_capacity`（未知值 decode 为 `unknown`；旧 Rust 内部值 `turn_active` / `queue` / `runner_offline` 作为 serde alias 仍可读，序列化只用规范值）。语义沿用旧契约（`shared/src/queuedWait.ts`）：**由 hub 显式陈述、绝不按等待时长推断**——`!active`（runner 不在/agent 不支持/会话归档/正在恢复）时 `agent_starting`（lifecycle `resuming`、runner 正在重放离线 spool、或机器正在做 `drain-then-upgrade`）优先于 `session_archived`，否则 `agent_offline`；会话已持有回合（已开始 `turn.started`，或刚派发尚未开始的短暂 hand-off placeholder——此时 `turnStartedAt` 为 null，不伪造开始时刻）时 `awaiting_user`（有 pending 权限或提问）或 `agent_turn`（`turnStartedAt` 仅在已开始时给出，`lastProgressAt` 为最后一次可见进展、可 null）；会话空闲、runner 在线且上报了 `maxConcurrentTurns` 而其槽位已满时 `machine_capacity`（带 `machineBusy` / `machineCapacity`）；其余（runner 在线且空闲，prompt 正被交付）`dispatching`（`attempts` = hub 因无人接手重交次数，>0 才出现）。`since` = 队列中最老一条 prompt 的到达时间（epoch ms，不是事件时间戳）。**仅当整组字段变化才发**（change-only，比较基准是持久 `session_state.waiting`）；唯一生产者在 hub 队列状态机（`berry-hub/src/queue_wait.rs`），runner 事件 ingest 在响应后 spawn 重算（热路径不做 DB 查询），30s 队列清扫兜底；runner 上线/下线/spool-drained 也触发。`PromptWaitView` 与 `SessionView.waiting`（`PromptWaitState`）携带同名字段（另含 `sessionId`、`timestamp`、`seq`）。
- 上限：`errors/notices/compactions ≤ 50`、`usageRoundSummaries/turns ≤ 100`、`workflows/background/subagents/tools ≤ 200`、`images/diffs ≤ 100`、`goalCommands ≤ 50`；超出丢最旧（errors/notices 先丢已 resolved）。
- 未做（remaining）：`GET /sessions/{id}` 详情仍只返回 `session`（summary 状态在 snapshot `state` 里）；client-core 尚未消费 `state`（它继续用 `recentEvents` 重建，字段形状已对齐）；`messages/streams` 不写入 `session_state`（消息在 `messages` 表/事件流）；`workflow_event_for_tool` 尚未在 runner 侧接线。

## 13. 文件 / 附件 / 图片 / Blob 存储（F-01..F-05）

> 实现：迁移 `0008_files_attachments.sql`；hub `src/blobs.rs`（磁盘 blob 后端）+ `src/files.rs`（REST 处理）；store `src/files.rs`（元数据仓储）；协议 DTO 见 `crates/berry-protocol/src/protocol.rs` 的 `FileDto` / `AttachmentRef` / `InitFileUploadRequest` / `InitFileUploadResponse` / `UploadChunkResponse` / `CompleteFileUploadRequest` / `AbortFileUploadResponse` / `ScratchlistDto` / `ScratchlistResponse` / `PutScratchlistRequest`。

### 13.1 Blob 存储后端（F-04，本地磁盘、内容寻址）

- 根目录 = `BERRY_BLOB_DIR`（默认 `./data/blobs`，相对 hub 进程 cwd；构造时不碰盘，首次读写惰性 `create_dir_all`）。
- 布局：
  - 内容块：`<root>/<sha256[..2]>/<sha256>`（完整 64 位小写 hex）。写入 = 写 `<root>/tmp/<唯一名>.tmp`（Unix 权限 `0600`）→ `rename` 原子落位（同文件系统）；同内容只存一份（去重）。
  - 分块暂存：`<root>/uploads/<uploadId>/<index>.part`（同样 tmp+rename 原子写，重传同 index 覆盖幂等）。
- 路径安全：只有校验通过的 SHA-256（`^[0-9a-f]{64}$`）与 uploadId（`^[A-Za-z0-9_-]{1,64}$`，hub 生成 `upl_...`）才成为路径分量。**filename 只存 `files.name` 元数据，永不作为路径**；上传时拒绝控制字符、`/`、`\`、`.`、`..`。
- 元数据：`files` 表 = 单条记录（`id=file_...`、`namespace`、`user_id`、`session_id?`、`name`、`mime`、`size`、`sha256`、`storage_key`=sha256、`status=complete`、`metadata?`、`created_at`、`updated_at`）；`storage_key`/`sha256` 指向 blob。`files` 不存 uploading 状态（未完成上传在 `file_uploads` / `file_upload_chunks`）。
- 删除清理（F-04 最小实现）：`DELETE /api/v1/files/{id}` 删元数据后按 `COUNT(*) WHERE sha256=?` 引用计数：为 0 才删 blob 文件（best-effort）。孤儿 blob / 过期未完成上传（`file_uploads` 长期 `uploading`/`aborted` 与 `uploads/` 残留）/ 临时文件清理由 §14.5 `POST /api/v1/maintenance/prune` 完成（保守阈值：仅删除 mtime / `updated_at` 早于 cutoff 的条目，任何 `files` 行引用的 sha 永不删）。
- 磁盘硬帽（`2.2-W2-07`）：写入新 blob 前在共享配额锁内检查 `BERRY_BLOB_MAX_TOTAL_BYTES`（已存在同 sha 去重不计增量）；超限先轻量回收 `files.pinned=0 AND expires_at <= now` 的过期文件及其无引用 blob，仍超限返回 **507 `blob_quota_exceeded`**（`error.limitBytes`/`usedBytes`/`neededBytes`）。`/metrics` 暴露 `berry_hub_blob_bytes_total` 与 `berry_hub_file_transfers_total{kind="upload|chunk|complete|download|deliver"}`。

### 13.2 配置（env）

| 变量 | 默认 | 说明 |
|---|---|---|
| `BERRY_BLOB_DIR` | `./data/blobs` | blob 根目录（相对 hub cwd） |
| `BERRY_MAX_UPLOAD_BYTES` | `26214400`（25 MiB） | 单文件大小上限；简单上传与分块上传总量共用。超限 413 `file_too_large` |
| `BERRY_BLOB_MAX_TOTAL_BYTES` | `0`（不限） | blob 目录内容块总字节硬帽；生产建议 `16106127360`（15 GiB）；超限先清过期，仍超 → 507 `blob_quota_exceeded` |
| `BERRY_UPLOAD_CHUNK_BYTES` | `4194304`（4 MiB） | 分块上传 chunkSize；上限夹到 8 MiB（`8388608`），值 ≥1；测试可设小值 |
| `BERRY_UPLOAD_MIME_ALLOWLIST` | 常见安全集（见下） | 逗号分隔 `type/subtype` 或 `type/*` 通配；`*` = 允许任何语法合法 MIME；未设/空 = 默认集 |
| `BERRY_MAX_ATTACHMENTS_PER_PROMPT` | `10` | 单条 prompt 的附件引用数上限；`0` = 不限；超限 400 `too_many_attachments` |
| `BERRY_MAX_ATTACHMENT_BYTES_PER_PROMPT` | `104857600`（100 MiB） | 单条 prompt（及 scratchlist 条目）附件大小总和上限；`0` = 不限；超限 400 `attachments_too_large` |
| `BERRY_MAX_SCRATCHLIST_ATTACHMENTS` | `20` | 单条 scratchlist 附件引用数上限；`0` = 不限 |

默认 MIME 白名单：`image/png`、`image/jpeg`、`image/gif`、`image/webp`、`image/avif`、`application/pdf`、`text/plain`、`text/markdown`、`text/csv`、`application/json`、`application/zip`、`application/octet-stream`、`audio/*`、`video/*`（不含 `image/svg+xml`、`text/html` 等可带脚本类型；需要时用 `BERRY_UPLOAD_MIME_ALLOWLIST` 显式放开）。`Content-Type` 缺省按 `application/octet-stream`（随后仍受白名单约束）；参数（`; charset=...`）被剥离、转小写；语法非法/超 128 字符 → 400 `invalid_mime`；不在白名单 → **415 `unsupported_media_type`**。

### 13.3 权限与 namespace

- 所有 `/api/v1/files*` 与 `/api/v1/sessions/{id}/scratchlist` 均需 client 鉴权（`Authorization: Bearer`；缺失/无效 401 `unauthorized`）。
- 与 session/machine 同一可见性约定：**User 钉在自己 namespace（同 namespace 用户彼此可见），Admin 跨 namespace**。跨 namespace 的 file / upload / session 一律按**不存在**：404 `file_not_found` / `upload_not_found` / `session_not_found`（不返回 403 泄露存在性）。
- 写入目标 namespace：User = 自身 namespace（显式 `?namespace=` 不同 → 403 `namespace_forbidden`）；Admin = `?namespace=`（须 `^[A-Za-z0-9_.-]{1,64}$`，否则 400 `invalid_namespace`）或 `default`。若给了 `?sessionId=`（或分块 init body 的 `sessionId`），会话须可访问且其 namespace 为准（Admin 显式 namespace 冲突 → 400 `invalid_request`；User 冲突 → 403）。
- 归属记录：`files.user_id` 上传者（Admin 上传为 null），`files.session_id` 可选绑定；列表对 User 强制本 namespace（忽略 `?namespace=`），Admin 可过滤或全量。

### 13.4 REST 端点

| 方法/路径 | 说明 |
|---|---|
| `POST /api/v1/files?sessionId=&namespace=&filename=` | **简单直传**：raw body 字节；`Content-Type` = MIME（白名单校验）；文件名取 `?filename=` 优先，否则 `X-Berry-Filename` 头（支持百分号编码 UTF-8；先解码再校验：1–255 字符、无控制字符/`/`/`\`、非 `.`/`..`，否则 400 `invalid_filename`）。body 上限 `BERRY_MAX_UPLOAD_BYTES`（预检 `Content-Length` + `axum::body::to_bytes` 流式封顶，超限 413 `file_too_large`；注意全局 JSON body 2 MiB 限制不适用于本路由，因直接读 `Body`）。同 sha256 复用 blob（去重）但生成独立 file 记录。成功 **201 `FileDto`**（顶层对象）；可选 `?sessionId=` 绑定 |
| `GET /api/v1/files/{id}` | `{"file": FileDto}`；未知/非法 id/跨 ns → 404 `file_not_found` |
| `GET /api/v1/files?sessionId=&namespace=&limit=` | `FileListResponse{files:[FileDto]}`（`limit` 默认 50，夹 1..500；新→旧 `createdAt DESC, id DESC`；`sessionId` 若给先做会话授权，跨 ns 404 `session_not_found`） |
| `GET /api/v1/files/{id}/content?inline=1` | 下载字节（流式；支持单段 `Range: bytes=start-end` → 206 + `Content-Range`，越界 416 + `bytes */len`，`Accept-Ranges: bytes`；也支持 120s 短效 `download-ticket`）：`Content-Type` = 存储 MIME（默认 `application/octet-stream`）、`Content-Length`、`Content-Disposition: attachment; filename="<ASCII 回退>"; filename*=UTF-8''<RFC5987>`（`?inline=1` 改为 `inline`）、`X-Content-Type-Options: nosniff`、`ETag: "<sha256>"`、`Cache-Control: private, max-age=0`。blob 缺失 → 404 `file_not_found` |
| `DELETE /api/v1/files/{id}` | 成功 204；删元数据 + sha 引用计数为 0 时删 blob（best-effort）；未知/跨 ns → 404 `file_not_found` |
| `POST /api/v1/files/uploads[?sessionId=&namespace=]` | **分块上传 init**：body `InitFileUploadRequest{filename, mime?, size?, sha256?, sessionId?}`（`mime` 亦接受别名 `mimeType`；`mime` 缺省 `application/octet-stream`；`sha256` 可选，须 64 位 hex，作为整文件期望校验和）。校验 filename / MIME 白名单 / `size`（负数 400 `invalid_request`；`size > BERRY_MAX_UPLOAD_BYTES` → 413 `file_too_large`；chunk 数 > 10000 → 400 `invalid_request`）。`size` 可省略 = 未知总大小模式。成功 **201 `InitFileUploadResponse{uploadId, chunkSize, totalChunks?, maxUploadBytes, status:"uploading"}`**（`totalChunks`：`ceil(size/chunkSize)`；size=0 时为 0；未知大小时省略） |
| `PUT /api/v1/files/uploads/{id}/chunks/{index}` | 上传第 `index` 块（raw body；`index` 为非负十进制整数 < `totalChunks`（已知大小）或 < 10000（未知大小），否则 400 `upload_invalid_chunk`）。块大小：已知大小 = `min(chunkSize, size - index*chunkSize)` 必须精确相等（过大 → 413 `upload_chunk_too_large`；偏小 → 400 `upload_invalid_chunk`）；未知大小 = `1..=chunkSize`（非末块必须 = chunkSize，在 complete 校验）。body 上限 chunkSize（超限 413 `upload_chunk_too_large`）。同 index 可重传覆盖（幂等）。成功 200 `UploadChunkResponse{uploadId, chunkIndex, size, receivedChunks, receivedBytes, totalChunks?}`（计数按不同 index 累计）。上传非 `uploading`：已 abort → 409 `upload_aborted`，已完成 → 409 `upload_conflict` |
| `POST /api/v1/files/uploads/{id}/complete` | 可选 body `CompleteFileUploadRequest{sha256?}`（空 body / `{}` 均可；若 init 已给 `sha256` 且 body 不同 → 400 `invalid_request`）。校验：已知大小要求块数 == `totalChunks`、index 连续 0..n-1、每块大小正确（缺块 409 `upload_incomplete`，大小不符 409 `upload_size_mismatch`）；未知大小要求至少 1 块、index 连续、非末块 = chunkSize（否则 400 `upload_invalid_chunk`）。按序拼接（逐块校验 size+sha256）→ 期望 sha256 不符 → 409 `upload_checksum_mismatch`（**暂存块保留**，可重传后重试）；通过则提交 blob（内容寻址，去重）→ 单事务写 `files` 行 + 删 chunk 行 + `file_uploads.status='completed'` → 删 `uploads/<id>/` → **201 `FileDto`**。已 abort → 409 `upload_aborted`；已完成 → 409 `upload_conflict` |
| `DELETE /api/v1/files/uploads/{id}` | 中止上传：删暂存块 + `status='aborted'`；200 `AbortFileUploadResponse{uploadId, state:"aborted"}`（已 abort 幂等 200）；未知/跨 ns → 404 `upload_not_found`；已完成 → 409 `upload_conflict`；已 abort 后再 chunk/complete → 409 `upload_aborted` |
| `POST /api/v1/files/{id}/share` | **限时外链创建（Phase 3 / 2.2-W2-07，迁移 `0052_file_share_links.sql`）**：client 鉴权 + 同 namespace（跨 ns 404 `file_not_found`）。body 可空或 `CreateFileShareRequest{expiresInSeconds?, maxDownloads?}`（别名 `ttlSeconds`）。默认 24h、上限 7d（`expiresInSeconds` ≤0 或 >604800 → 400 `invalid_share_ttl`）；`maxDownloads` ∈ 1..=100000 否则 400 `invalid_max_downloads`；链接寿命被夹到文件自身 `expires_at` 以内（文件已过期 → 404 `file_not_found`）。成功 200 `CreateFileShareResponse{share: FileShareLinkDto, token, url:"/s/<token>"}`：明文 `token`（`shr_` 前缀）仅本次返回，库内 `file_share_links.token_hash` 只存 `sha256(token)`。`FileShareLinkDto.status` = `active｜revoked｜expired｜exhausted`。写 `hub_audit` action=`file.share.create` |
| `GET /api/v1/files/{id}/shares?limit=` | 同 namespace client：200 `FileShareListResponse{shares:[FileShareLinkDto]}`（按 `created_at DESC, id DESC`，limit 夹 1..200）；**不含** `token` / `token_hash` |
| `DELETE /api/v1/files/{id}/share/{shareId}` | 同 namespace client：撤销链接（写 `hub_audit` action=`file.share.revoke`）；200 `FileShareLinkResponse{share}`（已撤销幂等，保留首次 `revokedAt`）；未知/跨 ns/不属于该文件 → 404 `share_not_found`（文件本身跨 ns → 404 `file_not_found`） |
| `GET /api/v1/files/{id}/share-audit?limit=` | 同 namespace client：200 `FileShareAuditResponse{entries:[HubAuditDto]}`，返回 `hub_audit` 中 `target="file:<id>"` 且 `action LIKE 'file.share.%'` 的审计行（新→旧，limit 夹 1..500；`file.share.create` / `file.share.revoke` / `file.share.download`，detail 带 `shareId`/`namespace`/`expiresAt`/`maxDownloads` 或 `downloadCount`，**绝不含 token/hash**） |
| `GET /s/{token}` | **公开外链下载（免 `Authorization`）**：`token` 须 `shr_` 前缀且 ≤128 字符；未知/篡改 → 404 `share_not_found`；已撤销 → 410 `share_revoked`；过期 → 410 `share_expired`；次数耗尽 → 410 `share_exhausted`；底层文件被删/已过期 → 404 `file_not_found`。每次成功请求原子 `download_count+1`（条件 `revoked_at IS NULL AND expires_at > now AND (max_downloads IS NULL OR download_count < max_downloads)`，并发安全），写 `hub_audit` action=`file.share.download`（actor=`public`），并复用文件内容响应（流式 64 KiB、HTTP Range 206/416、`Accept-Ranges`、`ETag`、`Content-Disposition`；`?inline=1` / `?download=1` 可用） |
| `GET /api/v1/sessions/{id}/scratchlist` | 会话草稿（F-03 单例）：200 `ScratchlistResponse{scratchlist: ScratchlistDto \| null}`；会话不存在/跨 ns → 404 `session_not_found` |
| `PUT /api/v1/sessions/{id}/scratchlist` | body `PutScratchlistRequest{content, attachments?}`（`content` ≤ 256 KiB UTF-8 字节，否则 400 `invalid_request`）→ upsert 单例，返回 200 `ScratchlistResponse{scratchlist}`；`attachments` 按 §13.5 规则校验（上限 `BERRY_MAX_SCRATCHLIST_ATTACHMENTS`、总大小 `BERRY_MAX_ATTACHMENT_BYTES_PER_PROMPT`、同 ns、同/未绑定会话）并绑定未绑定文件 |

错误响应形状沿用 `{"error":{"code","message"}}`。文件/上传相关新增 code：`invalid_filename`(400)、`invalid_mime`(400)、`unsupported_media_type`(415)、`file_too_large`(413)、`blob_quota_exceeded`(507)、`upload_chunk_too_large`(413)、`upload_invalid_chunk`(400)、`upload_not_found`(404)、`upload_conflict`(409)、`upload_aborted`(409)、`upload_incomplete`(409)、`upload_size_mismatch`(409)、`upload_checksum_mismatch`(409)、`file_not_found`(404)、`invalid_attachment`(400)、`too_many_attachments`(400)、`attachments_too_large`(400)、`invalid_namespace`(400)、`namespace_forbidden`(403)、`invalid_share_ttl`(400)、`invalid_max_downloads`(400)、`share_not_found`(404)、`share_revoked`(410)、`share_expired`(410)、`share_exhausted`(410)。

### 13.5 附件在 prompt 与事件中的引用（F-05）

- **`AttachmentRef{fileId, filename?, mime?, size?}`**：客户端只需给 `fileId`；hub 从 `files` 记录回填（覆盖）`filename`/`mime`/`size`（权威值）。
- **`POST /api/v1/sessions/{id}/prompt`** body 增可选 `attachments: [AttachmentRef]`；client WS `client.prompt` params 同样接受可选 `attachments`。校验顺序/规则（校验全部通过前**不产生任何绑定副作用**）：
  1. 数量 ≤ `BERRY_MAX_ATTACHMENTS_PER_PROMPT`（超限 400 `too_many_attachments`；`0` 不限）。
  2. 每个 `fileId` 格式合法（`file_...`）、存在、`status=complete` 且 `namespace == session.namespace`；否则 404 `file_not_found`（跨 ns 不泄露存在性）。
  3. `files.session_id` 为空 → 随后绑定到该 session（`bind_file_session`）；若已绑定到**其它** session → 400 `invalid_attachment`。
  4. 附件 `size` 总和 ≤ `BERRY_MAX_ATTACHMENT_BYTES_PER_PROMPT`（超限 400 `attachments_too_large`；`0` 不限）。
- **下发 runner**：`hub.command.prompt` 的 `PromptCommandParams` 新增可选字段 `attachments`（`Vec<AttachmentRef>`；无附件时**省略键**，旧帧不变；老客户端/runner 反序列化忽略未知字段）。
- **下载授权（grant）**：中枢在**每次派发**（直接派发、steer、`turn.ended` 自动派发队首）时给每个附件填 `AttachmentRef.downloadToken`（仅在此处出现）：随机 bearer token，只对这一个 `fileId` 有效、15 分钟过期，中枢内存里只存它的 sha256（上限 2 万条，满了先清过期的）。runner 用 `GET /api/v1/files/{fileId}/content` + `Authorization: Bearer <downloadToken>` 取字节（不需要客户端身份）；同一端点对其它调用者仍按客户端身份与 namespace 判权。`downloadToken` **不落库**（队列行、消息投影、事件 payload 里都没有）、不下发给客户端（客户端读到的 `AttachmentRef` 没有这个键）。旧 runner 忽略该键（`AttachmentRef`/`PromptCommandParams` 不拒未知字段），行为同之前。
- **runner 消费**：runner 收到 prompt 后、回合开始前，用授权把附件取到本机 `<stateDir>/uploads/<sessionId>/<turnId>/NN-<filename>`（单文件上限：中枢给的 `size`，未给则 64 MiB；单个取 60 秒超时）；回合结束后删该目录，runner 启动时清整个 `uploads/`。agent 得到附件的方式：Claude / Codex / Pi / dsh 等——在提示文本**前面**加 `@<绝对路径>` 引用（每附件一个）；ACP agent 声明 `agentCapabilities.promptCapabilities.image` 时，png/jpeg/webp/gif 另外以 `session/prompt` 的 `{type:"image", data:<base64>, mimeType}` 内容块给出（此时不再重复 `@路径`）。取不到的附件不阻断回合：在会话里发一条 `notice`（`severity: warning`，`message: attachment <文件名>: <原因>`），回合照常进行。
- **消息投影**：追加/入队的 `USER_MESSAGE`（`messages` 表 `content` JSON）在无附件时保持 `{"type":"text","text":...}`；有附件时为 `{"type":"text","text":...,"attachments":[AttachmentRef...]}`（仅增可选字段）。
- **排队**：`session_prompt_queue.attachments`（LONGTEXT，迁移 0008）持久化已校验的附件引用；steer / `turn.ended` 自动派发队首时 `hub.command.prompt` 带上同一 `attachments`。`prompt.queued` / `prompt.consumed` / `prompt.steered` 事件 payload 形状**未改**（为兼容既有事件匹配，不新增字段）；附件元数据在消息投影 `content.attachments` 与下发的 prompt 命令里。
- **F-02 图像/媒体内联引用契约**：上传后 `FileDto.url` = `/api/v1/files/{fileId}/content`；展示图片请用 `?inline=1` 取 `inline` disposition。内联媒体引用统一形状（写在自由结构里，如 `artifact.image.source` 这个已有 `Value?` 字段）：
  ```jsonc
  { "kind": "file", "fileId": "file_...", "url": "/api/v1/files/file_.../content",
    "filename": "pic.png", "mime": "image/png", "size": 1234 }
  ```
  `artifact.image` payload 本身（`imageId, fileName?, mimeType?, source?`）**未加字段**（避免破坏已消费该 payload 的客户端匹配）；`imageId` 可直接等于 `fileId`，或在 `source` 放上述 file 引用（`source: {"kind":"file","fileId":...}`）；`source` 也可保留既有内联 base64/data 形式（`{"kind":"data","mimeType":...,"data":...}` 等由 producer 定义）。
- **scratchlist**：`GET/PUT /api/v1/sessions/{id}/scratchlist` 的 `attachments` 使用同一 `AttachmentRef` 校验/绑定规则（数量上限 `BERRY_MAX_SCRATCHLIST_ATTACHMENTS`；总大小用 `BERRY_MAX_ATTACHMENT_BYTES_PER_PROMPT`）。

### 13.6 未实现 / remaining

- `artifact.image` 的 file 源渲染。
- HTTP Range 下载 / 分块流式响应（当前下载一次性读入内存）。
- blob 孤儿清扫 / 过期未完成上传清理 / 生命周期维护任务；`files` 行与 blob 在极端失败下的补偿清理。
- prompt 队列项入队后文件被删除时派发不再校验（已入队即按元数据下发；runner 取不到时会话里收到 `notice`）。
- F-02 的 `generated_image` / `inlineMediaSource` 归一化逻辑（旧 TS `shared`/normalize）未移植成 hub 侧归一化器，仅建立存储与引用契约。
- scratchlist 与旧 TS v2 多条目 + 每条目上传/限流/SSE `scratchlistUpdatedAt` 的完整 parity（当前为单例 `content + attachments` 最小集）。

## 14. 辅助路由（G-10..G-15）

> 实现：迁移 `0009_auxiliary_routes.sql`（`hub_settings` / `hub_audit` / `bind_codes` / `observations` / `telemetry_events`）；store `src/{settings,bind,observations,telemetry,maintenance}.rs`；hub `src/{bootstrap,directory,bind,maintenance,activity,telemetry}.rs`；DTO 见 `crates/berry-protocol/src/protocol.rs`（§14.7 所列类型，全部只增）。除 `GET /api/v1/bootstrap` 与 `POST /api/v1/bind/complete` 外均需 client Bearer 鉴权（401 `unauthorized`）；标 **Admin** 的端点对用户 token 返回 403 `forbidden`。所有路径受 §6 全局 HTTP 限流与 §6 Origin 白名单约束。

### 14.1 引导与能力发现（G-10）

| 方法/路径 | 说明 |
|---|---|
| `GET /api/v1/bootstrap` | **无需鉴权**（登录前/后冷启动）。200 `BootstrapResponse{hubVersion, protocolVersion, apiVersion, needsBootstrap, loginMethods, features, settings, clientCapabilities?}`；`clientCapabilities`（`2.1-W1-06` / PR-P2）只声明 Rust hub 真正提供的子集（数值版本 `1` = 支持，缺省 = 未协商，不猜）：当前只宣告 `timelineRead: 1`（单游标时间线读）；`agentDirectory` / `sessionCommands` / `timelineRange` / `previewBatch` / `changeCheck` 未实现前**不宣告**；`needsBootstrap = users==0`（匿名首用户注册开放）；`loginMethods` 仅列机制名（`"password"`，配置了静态 Admin token 时追加 `"adminToken"`）；`features` 为 `FeatureFlagDto[]`；`settings` 为公开子集 `PublicHubSettingsDto{siteName?, registrationEnabled, defaultModel?, telemetryEnabled}`。**绝不返回任何凭据/DSN/token** |
| `GET /api/v1/features` | client 鉴权（Admin/User）。200 `FeaturesResponse{features:[FeatureFlagDto{name, enabled}]}`，静态/由配置推导：`auth, registration, files, terminal, permissions, questions, goal, plan, workflow, queue, notifications(配置了任一通知 sink), bind, directory(BERRY_DIRECTORY_ROOTS 非空), activity, telemetry(设置 telemetryEnabled), git:false, codexDesktop:false, voice:false, githubProxy:false`（后四项为未实现占位，恒 `false`） |

### 14.2 Hub 设置与审计（G-10）

- 存储：`hub_settings(setting_key PK, value_json, updated_by, updated_at)`；白名单键（**不存任何秘密凭据**）：
  - `siteName`：字符串，trim 后 1..=64 字符；
  - `registrationEnabled`：bool（默认 `true`）；仅影响「已有用户时的匿名注册」——`users==0` 时匿名首用户注册始终允许（首用户规则优先），Admin token 注册始终允许；
  - `defaultModel`：字符串，trim 后 1..=191 字符；
  - `telemetryEnabled`：bool（默认 `true`，仅作能力开关与摘要，不影响 ingest 存储）；
  - `featureFlags`：对象，≤32 项，键 `[A-Za-z0-9_.-]{1,40}`，值 bool。
- `GET /api/v1/hub/settings`（client 鉴权）→ 200 `HubSettingsResponse{settings: HubSettingsDto{siteName?, registrationEnabled, defaultModel?, telemetryEnabled, featureFlags}, updatedAt?, restricted}`。Admin 得全量（`restricted:false`，`updatedAt` = 最新行 `updated_at`）；User 得公开子集（`restricted:true`，`featureFlags:{}`，`updatedAt:null`）。
- `PUT /api/v1/hub/settings`（**Admin**）→ 200 同上全量视图。body 为 JSON 对象，键必须全部在白名单内（任一未知键 → 400 `unknown_setting`；空对象 → 400 `invalid_request`）；值非法 → 400 `invalid_setting`；所有键一次性校验通过后单事务 upsert 并写 `hub_audit`（`action="hub.settings.update"`，`actor="admin"`，`target`=键名逗号连接，`detail={"changes":{...}}`）。
- `GET /api/v1/hub/audit?limit=`（**Admin**）→ 200 `HubAuditResponse{entries:[HubAuditDto{id, actor, action, target, detail?, createdAt}]}`，新→旧（`created_at DESC, id DESC`），`limit` 默认 50 夹 1..=500。审计动作：`hub.settings.update`、`maintenance.prune`。
- 相关错误码：`unknown_setting`(400)、`invalid_setting`(400)、`forbidden`(403)。

### 14.3 Agent 目录浏览（G-11）

- `GET /api/v1/agent/directory?path=&machineId=&includeHidden=`（**Admin**）→ 200 `AgentDirectoryResponse{path, parent?, entries:[DirectoryEntryDto{name, path, isDir, isSymlink, hidden, size?}], truncated, maxEntries}`。
- 配置：`BERRY_DIRECTORY_ROOTS`（`:` 分隔的目录根；**默认空 = 端点禁用**，请求返回 403 `directory_disabled`）。`BERRY_DIRECTORY_MAX_ENTRIES`（默认 500，夹 1..=10000）。
- 安全限制：
  1. 每次请求对配置根与请求路径做 `canonicalize`（解析 `..` 与符号链接）；规范化后的路径必须等于或位于某个规范化根之下，否则 403 `directory_forbidden`（不泄露存在性）。
  2. 列目录用 `symlink_metadata`：指向任何根之外的符号链接**整条省略**；指向根内的符号链接照常列出（`isSymlink:true`，`isDir` 取目标类型），直接导航到外链 symlink 同样被规范化检查拒绝 403。非 UTF-8 文件名跳过。
  3. 只返回目录条目（路径非目录 → 400 `not_a_directory`；不存在 → 404 `directory_not_found`；相对路径 → 400 `invalid_path`）。
  4. 条目排序：目录优先（含指向目录的根内 symlink），随后按名称忽略大小写升序；超过 `maxEntries` 截断并置 `truncated:true`。
  5. `includeHidden` 默认 `true`；`false`/`0` 省略 `.` 开头的条目。`hidden` 字段标记点文件。
  6. `parent`：父目录仍在某根内时给出，否则 `null`（根自身、或父目录越界）。
  7. `machineId` 非空 → **501 `machine_directory_unsupported`**（runner 侧目录浏览未实现，见 remaining）；省略时仅列 hub 本机。
- 示例：`GET /api/v1/agent/directory` 缺省列出第一个配置根。

### 14.4 设备绑定码（G-12）

| 方法/路径 | 说明 |
|---|---|
| `POST /api/v1/bind/codes` | **用户 token**（Admin 静态 token → 403 `forbidden`）。201 `BindCodeResponse{code, expiresAt, bindUri}`。`code` = 8 位、32 符号无歧义大写字母表（约 40 bit，随机 `OsRng`），仅存 SHA-256 hex；`expiresAt = now + BERRY_BIND_CODE_TTL_MS`（默认 300000 = 5 分钟）；`bindUri = berry://bind?hub=<percent-encoded BERRY_PUBLIC_URL>&code=<code>`（`BERRY_PUBLIC_URL` 未设时 `berry://bind?code=<code>`）。hub 不生成二维码图像（客户端自行渲染 URI） |
| `POST /api/v1/bind/complete` | **无需鉴权**（新设备兑换）。body `CompleteBindRequest{code}`（大小写不敏感、trim）。单事务 `SELECT ... FOR UPDATE` 校验→标记 used→插入新 `auth_tokens` 行（`subject_kind="user"`, `scopes="client"`, TTL `BERRY_AUTH_TOKEN_TTL_DAYS`）→ 200 `CompleteBindResponse{accessToken, expiresAt, user, namespace}`。未知/格式非法（非 8 位合法字母）→ 404 `bind_code_not_found`；已用 → 409 `bind_code_used`；过期 → 400 `bind_code_expired`；原账号已不存在 → 409 `bind_user_missing`。成功后同 login 做 L-01 token 清理（回收过期 token、按 `BERRY_AUTH_MAX_TOKENS_PER_USER` 裁旧） |
| `GET /api/v1/bind/codes/{code}` | client 鉴权；仅创建者或 Admin 可见（其它用户/跨 namespace → 404 `bind_code_not_found`）。200 `BindCodeStatusResponse{status:"valid"\|"used"\|"expired", expiresAt, usedAt?}` |

- 隔离：绑定码归属于创建者的 `user_id` + `namespace`；兑换得到的新 token 即该账号身份与 namespace。**一次性**由事务保证（并发兑换恰一个成功）。
- 相关错误码：`bind_code_not_found`(404)、`bind_code_used`(409)、`bind_code_expired`(400)、`bind_user_missing`(409)、`forbidden`(403)。

### 14.5 维护：修剪与状态（G-13）

- `POST /api/v1/maintenance/prune`（**Admin**）body `MaintenancePruneRequest{olderThanMs?, days?}`（均可选；两者同时给 → 400 `invalid_request`）。`olderThanMs` = 年龄毫秒（`cutoff = now - olderThanMs`）；`days` = 年龄天数；都不给时 `BERRY_RETENTION_DAYS>0` 用其值，否则 `BERRY_MAINTENANCE_DEFAULT_DAYS`（默认 30）→ `cutoff = now - age`。执行（顺序）：
  1. `Store::prune_old_data(cutoff)`（见 §11，含 bind_codes / telemetry_events）；
  2. 过期未完成分块上传：`file_uploads` 中 `status IN ('uploading','aborted') AND updated_at < cutoff` 的行及其 `file_upload_chunks` 删除，并尽力删除对应 `uploads/<uploadId>/` 暂存目录；
  3. 孤儿 blob：扫描 `<BERRY_BLOB_DIR>/<2hex>/<sha>`，仅删除「不在任何 `files.sha256` 引用集合」且 mtime ≤ cutoff 的文件（被引用内容永不删；空前缀目录 best-effort 清理）；
  4. 孤儿上传目录：`<BERRY_BLOB_DIR>/uploads/<id>` 不在 `file_uploads` 任何行且目录 mtime ≤ cutoff；
  5. 陈旧临时文件：`<BERRY_BLOB_DIR>/tmp/*` 且 mtime ≤ cutoff。
  6. 写入 `hub_audit`：`action="maintenance.prune"`, `actor="admin"`, `target="prune"`, `detail={"source","ageMs","cutoffMs","report"}`。
  → 200 `MaintenancePruneResponse{cutoffMs, events, commands, authTokens, bindCodes, telemetryEvents, archivedSessions, archivedSessionEvents, archivedSessionMessages, expiredUploads, expiredUploadChunks, expiredUploadDirs, orphanBlobs, orphanUploadDirs, tmpFiles}`（`archivedSessions*` 为 B-08 归档会话清理：仅清理 `status='archived' AND updated_at < cutoff` 且无排队 prompt / 无活跃 turn 的会话，级联删除见 §15.4）。
- `GET /api/v1/maintenance/status`（**Admin**）→ 200 `MaintenanceStatusResponse{sessions, events, messages, machines, devices, files, fileUploads, authTokens, bindCodes, observations, telemetryEvents, hubSettings, blobFiles, blobBytes}`（表行数 + blob 根下合法内容块计数/字节和）。
- 说明：`olderThanMs: 0` 表示 cutoff=now（几乎删除所有孤儿/陈旧项，含刚创建的未完成上传）——生产应使用保守的 `days`。

### 14.6 活动 / 观察流（G-15）

- 存储：`observations(seq BIGINT AUTO_INCREMENT PK, id, namespace, session_id?, machine_id?, kind, summary?, payload?, created_at)`。Hub 在关键点 best-effort 记录（失败仅 warn，不影响主请求）：
  - `session.created`：`POST /api/v1/sessions` 创建/命中会话（summary = tag/title/agent 优先序；payload `{machineId, agent, model}`）；
  - `turn.started` / `turn.ended`：`runner.event` 新落库（非重复）的对应事件（summary = `turnId`；payload `{eventId, turnId}`）；
  - `machine.online`：`runner.hello` 成功（payload `{runnerVersion}`）；
  - `machine.offline`：当前 runner 连接断开并标离线；
  - `file.uploaded`：简单上传成功（summary = filename；payload `{fileId, size, mime}`）。
- `GET /api/v1/activity?namespace=&sessionId=&machineId=&kind=&since=&before=&limit=`（client 鉴权）→ 200 `ActivityResponse{items:[ObservationDto{seq, id, namespace, sessionId?, machineId?, kind, summary?, payload?, createdAt}], nextCursor?}`。新→旧（`seq DESC`）。User 强制自身 namespace（忽略 `namespace` 参数）；Admin 可按合法 `namespace` 过滤或看全量。`since` 为 `created_at > since`（epoch ms）；`before` 为排他 `seq` 游标（用上一页 `nextCursor`）；`limit` 默认 50 夹 1..=200。返回满页时 `nextCursor` = 本页最后一条 `seq` 的十进制字符串（下一页无数据时返回空 `items`）。`since`/`before` 非整数 → 400 `invalid_query`；`kind` >64 字符 → 400 `invalid_query`；Admin 非法 `namespace` → 400 `invalid_namespace`。
- `GET /api/v1/sessions/{id}/observations?kind=&since=&before=&limit=`（client 鉴权）：先做会话授权（不存在/跨 namespace → 404 `session_not_found`），固定该会话 + 其 namespace，分页语义同上。
- **liveTail**：复用既有 `GET /api/v1/sessions/{id}/events/stream`（SSE）与 WS `client.subscribe`；本批次不新增 activity SSE。

### 14.7 遥测（G-14）

- `POST /api/v1/telemetry/events[?namespace=]`（client 鉴权）body `TelemetryIngestRequest{events:[TelemetryEventInput{type, name, value?, ts?, attributes?}]}` → **202** `TelemetryIngestResponse{accepted}`。校验（先全量校验后单事务插入，任一失败整批拒绝不落库）：
  - `events` 非空（空 → 400 `invalid_request`）；数量 ≤ `BERRY_TELEMETRY_MAX_BATCH`（默认 100，夹 1..=500；超限 → 400 `too_many_events`）；
  - `type` 1..=64、`name` 1..=128 字符且仅 `[A-Za-z0-9_.:-]`；`value` 若给须有限浮点数；`ts` 若给须 `0 ≤ ts ≤ now + 300000`（缺省 `now`）；`attributes` 若给须为 JSON 对象且序列化 ≤4096 字节。违规 → 400 `invalid_event`（消息含 `events[i]`）；
  - namespace：User 钉在自身 namespace（`?namespace=` 不同 → 403 `namespace_forbidden`）；Admin 用 `?namespace=`（须合法）或 `default`。
- `GET /api/v1/telemetry/summary?from=&to=&namespace=`（**Admin**）→ 200 `TelemetrySummaryResponse{from?, to?, total, byType:[TelemetryBucketDto{key, count, sum?, avg?, min?, max?}], byName:[...]}`。`from`/`to` 为 `ts` 的闭区间（epoch ms）；非法整数或 `from > to` → 400 `invalid_query`；Admin `?namespace=` 非法 → 400 `invalid_namespace`。聚合 `SUM/AVG/MIN/MAX(value)` 忽略 NULL `value`（全 NULL 桶的统计字段为 `null`），桶按键升序。
- `GET /api/v1/telemetry/events?namespace=&type=&name=&from=&to=&limit=`（**Admin**）→ 200 `TelemetryEventsResponse{events:[TelemetryEventDto{id, namespace, userId?, type, name, value?, ts, attributes?, receivedAt}]}`，新→旧（`received_at DESC, id DESC`），`limit` 默认 50 夹 1..=500。JSON 键 `type` 对应 Rust 字段 `event_type`。
- 保留：`prune_old_data` 删除 `received_at < cutoff` 的 `telemetry_events`（见 §11/§14.5）。

### 14.8 新增错误码摘要

`unknown_setting`(400)、`invalid_setting`(400)、`directory_disabled`(403)、`directory_forbidden`(403)、`directory_not_found`(404)、`invalid_path`(400)、`not_a_directory`(400)、`machine_directory_unsupported`(501)、`bind_code_not_found`(404)、`bind_code_used`(409)、`bind_code_expired`(400)、`bind_user_missing`(409)、`invalid_query`(400)、`invalid_event`(400)、`too_many_events`(400)、`forbidden`(403)、`invalid_namespace`(400)、`namespace_forbidden`(403)。

### 14.9 未做（remaining）

- G-09 git / GitHub 代理与 PR 感知：`routes/git.ts`、`routes/githubProxy.ts` 未移植（git 状态在 runner 会话 cwd，属 runner 侧只读能力；外发代理与安全策略另批）。
- G-08 codexDesktop、G-06 relay、G-07 voice、G-03 Telegram、G-05 bots 等旧辅助路由不在本批（`features` 中 `codexDesktop/voice/githubProxy/git` 恒 `false` 占位）。
- 目录浏览的 `machineId`（runner 侧列目录）未实现 → 501 `machine_directory_unsupported`。
- 活动流 live SSE（`/activity/stream`）未做（复用会话事件 SSE/WS）；旧 `observations` 的完整历史回填未迁移（仅新事件记录）。


## 15. 日常使用体验：标题 / 置顶 / 已读 / 归档删除 / 消息删除（B-07/B-10/B-09/B-08/B-04）

> 迁移：`crates/berry-store/migrations/0010_daily_ux.sql`（`sessions.pinned` / `pinned_at` / `title_locked`、`session_read_state`、`deleted_messages`）。全部为只增字段/端点；既有事件类型与顺序语义不变。

### 15.1 会话标题（B-07）

- **自动标题**：创建后 title 为空且 `titleLocked=false` 的会话，在**首个被接受的 prompt**（REST `/prompt` 或 WS `client.prompt`，直接派发或入队路径均适用）落库后自动生成标题：取 prompt 文本，空白折叠为单个空格并 trim；空文本或 `/` 开头的 slash 命令跳过；超过 60 字符截断为前 59 字符 + `…`（总长 ≤60）。条件更新 `UPDATE sessions SET title=? WHERE id=? AND title_locked=0 AND (title IS NULL OR TRIM(title)='')`，成功时追加并广播 `session.title.changed{title}`（`source.kind="hub"`, `channel="state"`）事件（会占用一个 seq 并进入事件日志）。失败/title 非空/已锁均静默跳过，不影响 prompt 接收。
- **手动改名**：`PATCH /api/v1/sessions/{id}` `{title}`（trim；>200 字符 → 400 `invalid_title`，校验先于任何字段写入）。非空 → 写库并 `titleLocked=true`；空/空白 → `title=null`、`titleLocked=false`（解锁，允许下次自动标题）。手动改名直接更新行并返回 `{session: SessionDto}`，**不**追加事件（保持既有事件 seq 语义）。
- **锁语义**：`titleLocked=true` 时自动标题与 runner/导入的 `session.title.changed` 事件都不会覆盖会话标题；未锁定时 `session.title.changed` 事件（非空 title）会在 append 事务内同步写入 `sessions.title`。
- **DTO**：`SessionDto.titleLocked: bool`；`SessionDto.title` 为 `null` 表示未命名。

### 15.2 置顶（B-10）

- `sessions.pinned`（0/1）+ `sessions.pinned_at`（置顶时 now，取消置顶清 `NULL`）。
- `PATCH /api/v1/sessions/{id}` `{pinned: bool}` → 200 `{session}`，`SessionDto.pinned` / `pinnedAt` 反映结果。
- `GET /api/v1/sessions` 排序改为 `pinned DESC, updated_at DESC, id ASC`；`?pinned=true|1|only` 仅置顶、`?pinned=false|0` 仅未置顶、缺省不过滤，非法值 400 `invalid_query`。
- Fork 出的会话默认 `pinned=false`、`titleLocked` 沿用源会话。

### 15.3 已读 / 未读（B-09）

- 存储 `session_read_state(session_id, namespace, reader, user_id?, last_read_seq, last_read_at)`，主键 `(session_id, reader)`。调用者键：`Caller::User` → `user:<userId>`，静态 Admin token → `admin`；不同用户/管理员互不影响，跨 namespace 会话访问仍为 404 `session_not_found`。
- 未读口径：`unreadCount = max(0, transcriptSeq - last_read_seq)`；无读取记录视 `last_read_seq = 0`（即 `transcriptSeq` 全为未读）。`sessions.transcript_seq` 是**最新一条让可见对话变化的事件的 seq**（消息行、plan/goal/error/notice、权限/问题卡片；流式 thinking/tool/usage 增量不推它）——与 `last_seq`、水位同一套 seq 空间，所以流式输出不会让未读冒出来，页面上新的话是新的未读。**读水位 `last_read_seq` / `readRevision` 是内容修订（content revision）**，即与 `transcriptSeq` 同一口径（会话 DTO 的 `transcriptSeq`、消息行的 `contentRevision`、时间线 `readThroughRevision` 都取它）；`last_seq` 仍是事件日志高水位（think/tool/delta 也计入），**不是**内容修订，也不能被读水位超越。
- `POST /api/v1/sessions/{id}/read` body `{lastReadSeq?}`：缺省读到当前内容修订 `transcriptSeq`；`lastReadSeq` 必须 `0 <= lastReadSeq <= lastSeq`，否则 400 `invalid_request`，其中超过 `transcriptSeq` 的值（旧客户端按日志高水位发的）截到 `transcriptSeq`；返回 `SessionReadStateResponse{lastReadSeq, lastReadAt, unreadCount, manualUnread, version}`。
- `GET /api/v1/sessions/{id}/read-state` → 同形状（无记录：`lastReadSeq:0`, `lastReadAt:null`, `unreadCount:transcriptSeq`, `manualUnread:false`, `version:initial_read_version(epoch)`）。
- `PUT /api/v1/sessions/{id}/read-state` body `SetSessionReadStateRequest{type:"read"|"unread", readRevision?（别名 lastReadSeq）, expectedVersion?}`：旧 Web 的已读/未读写入——`unread` 只置 `manualUnread=true`（不推水位），`expectedVersion` 不匹配 → 409 `read_state_conflict`（`details.readState` 带当前 `{readRevision, manualUnread, version}`）；`read` 永不冲突：`readRevision`（缺省=当前 `transcriptSeq`；须 `0 <= readRevision <= lastSeq`，超过 `transcriptSeq` 的截到 `transcriptSeq`）单调推进水位到最大，手动未读仅当 `expectedVersion` 等于当前 `version` 时清除，否则保留并仍返 200。
- `SessionReadStateResponse.manualUnread` / `version` 是每次读写的字段：`version` 是不透明单调计数器，每次状态变化 +1（无记录时 `initial_read_version(epoch) = epoch*1e9+1`；首次写入为 `epoch*1e9+2`；rewind 换 epoch 时抬到 `new_epoch*1e9+2`），**不把水位编进版本号**——否则一次大跳读会让版本跳好几步，客户端无法按 `expectedVersion + 1` 对齐；列表/详情 DTO 上对应 `manualUnread?` / `readStateVersion?`。
- `GET /api/v1/sessions` 与 `GET /api/v1/sessions/{id}` 的 `SessionDto` 附 `unreadCount`、`lastReadSeq`、`transcriptSeq`（按调用者计算）；新事件推高 `transcriptSeq` 才令 `unreadCount` 变大。`lastUserMessageAt` 是用户最后发消息的时刻（只有 user 角色消息推进；agent 输出/活跃/已读都不动它），用于列表排序，不改未读。
- **客户端看到的 metadata（2026-12-28）**：`SessionDto.metadata` 不含只属于 agent 工具链与旧中枢记账的键（`conversationHistoryEntryIds`、`conversationHistoryTurns`、`conversationHistoryIndexes`、`opencodeHistoryCheckpoint`、`opencodeWorkerProcess`、`happyToolsDir`、`happyLibDir`、`happyHomeDir`、`hostStartMarker`、`titleSuggestionTurn`、`titleSuggestionAutoAttemptedAt`、`jobsAcceptedFromSessionIds`、`jobKeyRedirects`——旧中枢的客户端路由同样不给）；**列表的行**另不含只有会话自己的页面才读的键（`conversationHistoryPoints`、`tools`、`slashCommands`），`GET /api/v1/sessions/{id}` 与 `snapshot` 仍带这三项。规则在 `berry-hub/src/session_view.rs`。背景：73 个会话的列表 572 KB，92% 是 metadata。

### 15.4 归档 / 恢复 / 清理（B-08）

- 归档/恢复沿用 `PATCH /api/v1/sessions/{id}` `{status:"archived"|"active"}`；列表用 `?archived=all|true|only|exclude|active` 筛选（见 §6）。
- `DELETE /api/v1/sessions/{id}`：仅 `status='archived'` 可删（否则 409 `session_not_archived`）；若存在排队 prompt（`session_prompt_queue`）或活跃 turn（hub 内存）→ 409 `session_busy`；成功 204 并在单事务内级联删除：`session_events`、`session_event_heads`、`messages`、`message_search`、`session_state`、`session_scratchlist`、`session_prompt_queue`、`session_read_state`、`deleted_messages`、`turns`、`commands`、`observations`、`files`/`file_upload_chunks`/`file_uploads`（文件行删除后 blob 由维护孤儿清理）；被删文件引用的 blob 不在此处直接删除磁盘文件。
- `Store::delete_archived_sessions(older_than_ms)` / `purge_archived_sessions(older_than_ms, exclude)`：清理 `status='archived' AND updated_at < cutoff` 且无排队 prompt 的会话（hub 还排除活跃 turn 的 session），返回 `ArchivedSessionPurge` 各表计数；已接入 `POST /api/v1/maintenance/prune`（报告 `archivedSessions` / `archivedSessionEvents` / `archivedSessionMessages`）。
- 归档但未超过 cutoff 的会话保留；`active`/其它状态永不自动清理。

### 15.5 消息删除 / 截断（B-04）

- `DELETE /api/v1/sessions/{id}/messages/{messageId}`：对 `messages` 投影执行闭包删除——目标行 + 同 `seq` 的投影重复行 + 同非空 `local_id` 行（`local_id` 唯一键下通常仅目标），并删除对应 `message_search` 行；若被删行携带 `local_id`，同时删除 `session_prompt_queue` 中匹配的排队项；每行写入 `deleted_messages(session_id, message_id, seq, deleted_at)` 墓碑。返回 `MessageDeleteResponse{deletedMessageIds, deletedCount, expandedReason?}`（扩展时 `expandedReason="projection_group"`；否则 `null`）。未知消息 404 `message_not_found`；跨 namespace 会话 404 `session_not_found`。
- `POST /api/v1/sessions/{id}/messages/truncate` body `{fromSeq}`：删除该会话投影中 `seq >= fromSeq` 的全部消息（含搜索索引、匹配排队项、墓碑），`fromSeq<0` → 400 `invalid_request`。
- **口径与限制**：事件日志（`session_events`）只追加、不重写；供聚合/公开 API 的只读事件类型固定，当前无 `message.deleted` 事件类型，因此删除仅作用于 `messages`/`message_search` 投影与墓碑（`deleted_messages` 供后续扩展使用）。fork 复制 `messages` 投影时自然不会复制已删行；已经通过事件回放重建到客户端内存的 assistant 时间线不会因删除被撤回（web-next 的删除入口延后，见 remaining）。


## 16. 旧 Web 壳补齐：会话操作与机器本地读取（2026-12-27 晚）

> 口径：先把旧 `web/` 壳在 Rust 栈上做到功能齐全（见根目录 `AGENTS.md`「Rust 架构重构」）。本节全部是只增的新面：新的 hub→runner 方法、新的 REST 端点、既有端点上的新字段。`hub.local` 由中枢发起：runner 在 `runner.hello` 的 `capabilities.localReads` 里说自己会答，没说的 runner 中枢不问、也不等，直接答 501 `method_not_found`，其余功能不受影响，所以中枢与 runner 可以分先后升级。

### 16.1 `hub.local`（hub → runner）

- **请求** `{op, sessionId?, cwd?, agent?, path?, query?, limit?, staged?, nativeSessionId?}`；**答复** `LocalResponse{dropped?, entries?, skills?, commands?, exists?, file?, paths?, git?, agentSessions?, agentMessages?, path?, seeded?, cursorStore?}`，按 op 只带其中一项。失败是普通 RPC error，码：`local_not_found`、`local_not_a_file`、`local_outside_root`、`local_not_a_repository`、`invalid_params`、`permission_denied`、`symlink_loop`、`local_timeout`、`local_failed`、`local_unsupported`。
- **ops**：

  | op | 做什么 | 边界 |
  | --- | --- | --- |
  | `session.drop` | 丢弃 runner 为该会话缓存的原生进程/句柄，下一个 prompt 重新起会话 | 只认 `sessionId` |
  | `skills` | 会话 agent 在 `cwd` 下能用的 skills | 见下「发现规则」 |
  | `slashCommands` | 同一 agent 的 slash 命令（不含 agent 内置） | 同上 |
  | `listDirectory` | 一台机器的一个目录（缺省为会话 `cwd`） | 条目 `{name, path, isDir, size, modifiedAt, isSymlink, isGitRepo}`；W0-09 凭据黑名单：凭据目录拒绝（`permission_denied`），凭据条目（`.ssh`/`.env`/…）隐藏 |
  | `pathExists` | 一个路径在不在 | |
  | `readFile` | 读一个文本文件 | 任意非凭据路径可读（W0-09）；`sensitive_paths::is_credential_sensitive_resolved` 命中的凭据/密钥/agent 配置拒绝（`permission_denied`）；上限 1 MiB（`truncated`）；非 UTF-8 以 `encoding:"base64"` |
  | `searchFiles` | 按名字找 `cwd` 下的文件，贴近者优先 | 跳过隐藏目录与依赖/构建目录；凭据路径不入结果（W0-09）；8 s 预算、最多 40 万条 |
  | `gitStatus` | `git status --porcelain=v2 --branch` | 结构化 `files[{path,status,additions,deletions}]` + 原文 `output`；凭据路径条目/行被过滤（W0-09） |
  | `gitDiffNumstat` | `git diff --numstat`（`staged` 时 `--cached`） | 原文 `output`；凭据路径行被过滤（W0-09） |
  | `gitDiffFile` | 一个文件的 unified diff（对 HEAD / `--cached` / 工作区；未跟踪文件对 `/dev/null`） | 原文 `diff`；凭据路径在跑 git 前拒绝（`permission_denied`，W0-09） |
  | `runner.restart` | runner 答复后结束自己的进程，由启动它的东西（launchd）再拉起；它正在跑的回合随之结束 | 答复带 `restarted: true` |
  | `agentSessions` | 某 agent 在这台机器上自己记的会话，新的在前：`agentSessions:[{nativeSessionId, title, lastUserMessage?, cwd?, file, modifiedAt, messageCount?}]` | 见 §16.6；读 agent 自己的存储，只读 |
  | `agentSessionTranscript` | 读其中一个：`agentSessions:[这一条]` + `agentMessages:[{role, text, at}]`（按说的顺序） | 中枢等 30 s；大日志只读到上限 |
  | `gitWorktreeCreate` | 在仓库 `cwd` 的兄弟目录 `<repo>-worktrees/<name>` 从 `HEAD` 建 git worktree 与新分支 `berry-bot-<name>` | 写操作；名字按旧 runner 归一化（小写、非 `[a-z0-9]` 连续段→`-`、去首尾 `-`，空则 `<MMDD>-<4hex>`）；撞路径/分支最多 5 次重试（重试名 `<base>-<4hex>`）；失败清理半成品 |
  | `gitWorktreeRemove` | 删除会话时移除 `gitWorktreeCreate` 建的 worktree（`cwd` 为仓库、`path` 为 worktree 路径） | 写操作；只允许 `<repo>-worktrees/` 之下的路径（canonical 判定），已不存在视为成功（幂等）；返回 `{path}` |
  | `cursorChatStore` | 探测机器的 Cursor 原生存储：`{cwd: workspacePath, nativeSessionId: cursorSessionId}` → `cursorStore: CursorChatStoreStatus{onDisk, store: "acp"\|"legacy"\|"empty"\|null}` | 只读；顺序 acp-sessions → `chats/<md5(cwd)>` → 唯一 legacy → meta.json → absent；id 须为安全路径段（`[A-Za-z0-9][A-Za-z0-9._-]*`） |

- **Git 传原文**：旧页面自己读 Git 的文本（`web/src/lib/gitParsers.ts`），所以中枢与壳都不替它解析，`output` / `diff` 原样到页面。
- **发现规则（外部事实，照旧）**：用户级 `~/.agents/skills` 与 `<configDir>/skills`（claude `~/.claude`、codex `~/.codex` 或 `$CODEX_HOME`、grok、dsh `$DSH_HOME`、hermes、berry、copilot、agy `~/.gemini/config`）；项目级沿 `cwd` 向上到 `.git` 根，取 `.agents/skills` 与 `.<flavor>/skills`；Claude 插件取 `installed_plugins.json` 里最近安装的；codex 另有 `/etc/codex/skills`。`SKILL.md` 只认 frontmatter 的 `name` / `description`，同名先到先得（项目 → 用户 → 插件 → 管理）。Slash 命令读 `<config>/commands`（claude）、`prompts`（codex）、opencode 的 `command`、grok 的 `~/.agents/commands`，以及项目里的 `.claude/commands` 等；递归收 `*.md`，目录层级以 `:` 连接，插件的带 `plugin:` 前缀；优先级 项目 > 插件 > 用户。

### 16.2 REST

- **会话的机器替页面做事**（鉴权同会话读；中枢等机器最多 20 s）：
  - `GET /api/v1/sessions/{id}/skills` → `{skills:[{name, description, path, source, content}]}`
  - `GET /api/v1/sessions/{id}/slash-commands` → `{commands:[{name, description, path, source, pluginName, content}]}`
  - `GET /api/v1/sessions/{id}/directory[?path]` → `{path, entries}`（缺省为会话 `cwd`）
  - `GET /api/v1/sessions/{id}/files?query=&limit=` → `{paths}`
  - `GET /api/v1/sessions/{id}/file?path=` → `{file}`；目录外的文件 403 `local_outside_root`
  - `GET /api/v1/sessions/{id}/git` → `{git}`；`…/git/numstat[?staged=true|false]` → `{git:{output}}`；`…/git/diff?path=[&staged=]` → `{git:{diff}}`；不在仓库里 409 `local_not_a_repository`
  - `GET /api/v1/sessions/{id}/cursor-chat-store` → `CursorChatStoreStatus{onDisk, store}`（`2.1-W1-05` / RC-M9）：向机器 runner 发 `hub.local cursorChatStore {cwd: metadata.path 或会话 cwd, nativeSessionId: metadata.cursorSessionId 或会话 native id}`；非 cursor 会话或缺少 Cursor 续聊元数据 409 `resume_unavailable`，机器无在线 runner 409 `runner_unavailable`，旧 runner（未声明 `localReads`）501 `method_not_found`，runner 不回 `cursorStore` 503 `probe_failed`——绝不伪造 `{onDisk:false}`
  - `POST /api/v1/machines/{id}/worktree` body `{directory, name?}` → `WorktreeInfo{worktreePath, branch, basePath, name, createdAt}`（`2.1-W1-05` / RC-M7）：中枢发 `hub.local gitWorktreeCreate {cwd: directory, query: name?}`，建 `<repo>-worktrees/<name>` 兄弟 worktree 与新分支 `berry-bot-<name>`（对旧 runner 的 `{path, git}` 回复也补齐类型化字段）；机器离线 409 `runner_unavailable`、旧 runner 501 `method_not_found`
  - **工作树会话环境**（`RC-M7`）：`hub.command.prompt` 的 `session.worktree = WorktreeInfo?` 声明会话的工作树（来自 `metadata.worktree`，`createdAt` 缺省回退会话 `createdAt`）；runner 在子 Agent 进程环境里注入旧契约的五个变量 `BERRY_WORKTREE_BASE_PATH` / `BERRY_WORKTREE_BRANCH` / `BERRY_WORKTREE_NAME` / `BERRY_WORKTREE_PATH` / `BERRY_WORKTREE_CREATED_AT`（仅这五个，不含任何令牌），无工作树时不注入
  - 机器的拒绝映射：不在 → 404，不许读 → 403，请求说不通 → 400，机器不认得这个 op → 501，其余 → 409 并带机器自己的码（如 `runner_unavailable`）。
- **机器**：`GET /api/v1/machines/{id}/directory[?path]`（缺省 `~`，给新会话挑工作目录）、`GET /api/v1/machines/{id}/paths/exists?path=` → `{exists}`。
- **机器改名**：`PATCH /api/v1/machines/{id}` `{name}`（仅 owner/admin）→ `{machine}`。名字是所有者给机器起的，留在 `metadata.nameLocked` 下，runner 再连上时带来的主机名不覆盖它（主机名另记在 `metadata.hostname`）；不带 `name` 则什么都不改，空白清除名字、解锁并把主机名放回去。超过 191 字符 400 `invalid_name`；别的 namespace 的机器 404 `machine_not_found`。
- **命令回执**：`GET /api/v1/commands/{commandId}` → `{command:{commandId, sessionId, kind, state, error, createdAt, updatedAt}}`；`state` 是 `dispatched` 直到 runner 的 `runner.command.receipt` 到达，之后 `accepted` / `applied` / `rejected` / `failed`，`error` 是 runner 给的原因。没人发过的命令或看不见的会话的命令 404 `command_not_found`。
- **重启**：`POST /api/v1/sessions/{id}/restart` → `{session}`。有活跃回合先取消，再让机器的 runner `session.drop`，下一个 prompt 重新起 agent；对话与原生会话 id 都保留（agent 在自己的会话上续）。机器没有 runner 时中枢这头照常算重启。
- **清空**：`POST /api/v1/sessions/{id}/clear` → `{session, deletedMessageIds, deletedCount, expandedReason}`。有活跃回合或排队 prompt 时 409 `turn_active` / `session_busy`；否则删除全部 `messages` 投影、进入一个新的空 epoch（旧 epoch 的事件留作审计）、忘掉原生会话 id（下一个 prompt 开新的原生会话）、runner 丢弃缓存，并广播 `hub.snapshot-required`（`epoch_changed`）。
- **标题锁**：`PATCH /api/v1/sessions/{id}` 新增 `titleLocked: bool`，在 `title` 之后应用——只改锁不改名时单独发它。

### 16.3 在一条消息处切：fork 与 rewind

- **边界是这条消息本身**，与旧中枢一致：它和它之后的内容不留，之前的是保留的部分。
  - `POST /api/v1/sessions/{id}/fork {beforeMessageId}`：fork 带走这条消息**之前**的内容——消息行按 `seq` 之前的复制，尚未执行的 prompt（`invokedAt` 为空的 user 行）不复制；事件日志保留到这条消息所属回合**之前**。会话里没有这条消息 404 `message_not_found`。给了它就不再读 `uptoSeq`。
  - `POST /api/v1/sessions/{id}/rewind {beforeMessageId}`：从这条消息起的行删除（同 `messages/truncate`，含搜索索引、匹配的排队项、墓碑），日志保留其回合之前的事件；原生会话 id 忘掉、runner 丢弃缓存，下一个 prompt 开新的原生会话。
- **回合起点怎么找**（`Store::cut_before_message` + `Store::prompt_turn_first_seq`）：消息是 prompt 时取它自己，是回答时取它之前最近的一条 prompt；日志里该回合的第一个事件，先按「agent 接手的那一刻」精确找——行的 `invokedAt` 就是 runner 那条 `turn.started` 自己的时间戳；找不到（迁移来的历史、别的时钟）再按时间找：早于 `min(createdAt, invokedAt)` 的事件，因为行记的是中枢的钟、runner 的事件记的是 runner 的钟；按时间落在边界之前的 `turn.started` 属于这条 prompt（runner 的钟慢了），这条 prompt 的 `prompt.consumed` 标记也是它的，一并算进被切掉的部分。
- **rewind 保留历史**：新 epoch 以「历史」的形式重放所保留的事件——`seq`、时间戳、payload 原样，`origin = replay`，事件 id 改为原 id 加 `:r<epoch>`（超过 128 字符则截到能放下的长度再加整段 id 的摘要，保证唯一）；`lastSeq` 变为 `toSeq`，实时日志从它接着走。原 `POST …/rewind {toSeq}` 的语义随之更新为同一规则（`toSeq: 0` 即清空日志）。旧 epoch 的事件行不删、留作审计，`list_events` 只读当前 epoch；持有旧游标的客户端收到 `snapshot-required(epoch_changed)`。`toSeq` 回退的 `messages` 投影按最后一个保留事件的时间裁剪（`created_at` 不晚于它的保留，`toSeq: 0` 全清，连同搜索索引、排队项和墓碑）——与同边界 fork 复制消息的规则一致；之后与按消息回退一样清掉原生会话 id、让 runner 丢缓存并写入 `seedHistory`。
- **保留的对话带给 agent**（B1b，2026-12-27 深夜）：fork 之后、rewind 回一条消息之后，agent 开的是新的原生会话，不知道之前保留的对话。中枢在切的时候把保留下来的消息做成会话 `metadata.seedHistory`（最多 40 条、每条最多 3,000 字符、合计最多 60,000 字符，先丢最旧的；只取 agent 接手过的 prompt——`invokedAt` 非空的 user 行——和 assistant 的文本），下一条 prompt 的 `session.history[{role, text}]` 带上它，runner 把它放在提示文本**之前**（一段「The conversation so far, for context — it is not a request to answer to」的 `<conversation>` 块，然后 `Now the request:` 和 prompt；四种 agent 都这样，附件引用照旧在提示前）。规则：只在会话还没有原生会话 id 时带（有的话 agent 自己知道）；`turn.started` 到达时把 `seedHistory` 清掉（只在第一条 prompt 上带）。清空会话（clear）不带（没有保留的对话）；导入的本地会话不带（它续的是 agent 自己的会话）。各 agent 的原生 fork（例如 ACP 的 `session/fork`）没有用——那是按 agent 定制的路，这里是通用的。
- **已知限制**：带过去的只是文本（工具调用与结果不带），而且受上面的界；很长的保留对话会只带最后一段。

### 16.5 统一写栅栏（Delete / Fork / Rewind / Clear，`2.1-W2-03` / `RC-M2`）

- **一条门**：`DELETE /sessions/{id}`、`POST /sessions/{id}/rewind`、`/clear`、`/fork`、`DELETE /sessions/{id}/messages/{messageId}`、`POST /sessions/{id}/messages/truncate` 全部在 `AppState::queue_gate`（与 prompt 派发同一把门）内执行，请求在门内重读会话行再判定，不能与派发/另一破坏性写并发交错。
- **乐观锁**：可选 `expectedEpoch` / `expectedLastSeq`（JSON 字段或查询参数，负数 400 `invalid_request`）；任一与门内会话行不符 → **409 `session_changed`**，`details` 与响应顶层都给出权威 `{sessionId, epoch, lastSeq}`，且不修改任何数据。两个携带相同期望的并发 rewind 只有一个成功，另一个 409。
- **活跃回合**：rewind / clear / 消息删除与截断在门内遇到活跃 turn → 409 `turn_active`；delete 在门外等归档后的 turn 收尾（最多 3s，超时在门内 `abandon_active_turn`）。
- **结算旧历史**（rewind / clear / 消息删除与截断命中行后，在门内）：`session_checkpoints` 缓存删除、`runner_resume_prompts` 丢弃、`native_session_id` 与各 flavor 原生 metadata 键清空（`RC-M2`：下一回合重建原生会话，resume 读不回已删内容）、该会话 active `session_tasks` 置 `paused`、`stale_turns` 清除；rewind 之后重算 `seedHistory`，clear 忘掉 seed，delete 级联清全部行。门释放后再做 best-effort 的 runner `hub.local session.drop` / worktree 移除。
- **事件日志**：消息删除/截断仍不改写 `session_events`（只删 messages/search 投影与排队项）；rewind/clear 推进 epoch 并记录 `session_epoch_cuts`。

### 16.4 会话草稿（2026-12-27 晚，迁移 `0015_session_drafts`）

旧页面的 composer 给每个会话存若干条草稿（每条可带附件）。以前桥接把多条草稿硬塞进单例 `session_scratchlist`（只剩最后一条）；现在中枢按会话存多条。`session_scratchlist` 原样保留，不再被旧页面使用。

- **表** `session_drafts(id, session_id, content, attachments JSON, created_at, updated_at)`，随会话级联删除。
- `GET /api/v1/drafts/sessions` → `{sessionIds}`：有草稿的会话（按调用者的 namespace）。
- `GET /api/v1/sessions/{id}/drafts` → `{drafts:[DraftDto]}`，**新的在前**（旧中枢的顺序）。`DraftDto{id, sessionId, text, attachments:[AttachmentRef], createdAt, updatedAt}`。
- `POST /api/v1/sessions/{id}/drafts` `{text, id?, createdAt?, attachments?}` → 201 `{draft}`。`id` 是页面自己的条目 id（1–64 个 `[A-Za-z0-9_.:-]`，缺省生成）；**同一会话已有同 id 的草稿时直接答它（200）**——页面迁移本地草稿时按 id 重试是幂等的；别的会话占了才是 409 `conflict`。`createdAt` 不晚于现在。正文 ≤ 10,000 字符（页面上限），每会话 ≤ 200 条（409 `draft_limit_reached`）；附件按 prompt 附件的规则校验（文件存在、同 namespace、绑定本会话）。
- `PATCH /api/v1/sessions/{id}/drafts/{draftId}` `{text?, attachments?}` → `{draft}`；没给的字段不动。`DELETE` 同路径 → 204。不存在的草稿 404 `draft_not_found`。
- **回滚**：回到本批之前的中枢要先 `DELETE FROM _sqlx_migrations WHERE version = 15`（表留着无害）。

### 16.5 维护：全部会话重启、重启某台机器的 runner

- **重启某台机器的 runner**：`POST /api/v1/machines/{id}/restart-runner`（仅 owner/admin）→ `{ok, message}`。中枢发 `hub.local runner.restart`，runner 答复后退出进程，由 launchd 再拉起；它正在跑的回合随之结束。没声明 `localReads` 的旧 runner 答不了：501 `method_not_found`。
- **全部会话重启**（旧页面维护页的「重启所有会话」）：`/api/v1/maintenance/session-restarts`（仅 owner/admin）
  - `POST {machineIds?, sessionIds?, includeBusy?=true, dryRun?}`：`dryRun` → `{plan:{sessions:[{sessionId, machineId, flavor, busy, wouldRestart}]}, counts:{total, queued, skipped, byReason}}`；否则起一个 run，202 `{runId, status:"running"}`；同一时刻只有一个 run（409 `restart_run_active`）。
  - run 在答复之后在后台逐个会话做：有回合在跑且 `includeBusy` → 取消回合；再让机器的 runner 丢弃该会话（`session.drop`）→ `restarted`；机器没有（会答的）runner → `skipped/machine_offline`；`includeBusy=false` 而回合在跑 → `skipped/turn_active`；取消失败 → `failed`。
  - `GET` → `{current: run|null}`（调用者 namespace 里最新的一个）；`GET …/{runId}` → `{run}`（404 `run_not_found`）；`POST …/{runId}/cancel` → `{cancelling:true}`：在手上的做完，不再开始新的。
  - `run{runId, state: running|done|cancelled, total, done, startedAt, finishedAt?, results:[{sessionId, machineId, flavor, status, reason?, code?, ms}]}`。run 只在内存里：中枢重启即忘；结束一小时后不可再读。
- **旧页面里没有对应能力、桥接照实作答的**：按消息条数清理数据库（Rust 中枢按保留期清理：`POST /api/v1/maintenance/prune`）、中枢在线升级。runner 在线升级见 §17。

### 16.6 agent 自己记的会话：发现与导入（2026-12-27 晚）

旧页面「新建会话」里每个 agent 都有「导入本地会话」：先列出该 agent 在这台机器上自己记的会话，勾选后导入 Berry。移植为「机器读、中枢收」：

- **机器读**（`hub.local`，见 §16.1）：`agentSessions {agent, cwd?}` 与 `agentSessionTranscript {agent, nativeSessionId}`。读的是 agent 自己的存储，照各自的约定、只读：
  - Claude：`~/.claude/projects/<工作目录 slug>/<会话 id>.jsonl`。标题取 `custom-title` / `ai-title` / `summary`，没有就取第一句用户的话；`cwd` 取消息行上的 `cwd`；用户的话取顶层（非 sidechain、非 meta）`user` 行的文本，跳过 tool_result 和 Claude 自己写进去的 `<command-…>`、`<local-command-…>`、`<task-notification>`；助手的话取 `assistant` 行的 text 块。
  - dsh：`$DSH_HOME/sessions/<工作目录 slug>/<会话 id>/session.v4.jsonl.zstd`（zstd 流式解压）。标题取 `session/title`；用户的话取 `user/message` 里 `source.kind` 为 `user` 的 text 块（`runtime-context` 的不算）；助手的话取 `assistant/message` 的 text 块（reasoning 不算）。会话的 `cwd` 必须用日志头里的那个——dsh 的 `session/resume` 按它比对。
  - Codex：`$CODEX_HOME/sessions/<年>/<月>/<日>/rollout-<时间>-<会话 id>.jsonl`，会话 id 与 `cwd` 读第一行 `session_meta`；用户/助手的话取 `event_msg` 的 `user_message` / `agent_message`。
  - Pi：`$PI_CODING_AGENT_DIR`（缺省 `~/.pi/agent`）`/sessions/<工作目录 slug>/<时间>_<会话 id>.jsonl`，读 `session` 头与 `message` 行的 text 块。
  - OpenCode、Cursor 的存储还没有读：`local_unsupported`，页面照实说该 agent 不支持。
  - 边界：每个日志只读头部 128 KiB 和尾部 256 KiB（压缩的从头读），不超过 8 MiB（压缩后）的日志整读并给出 `messageCount`；最多列 400 个、最新的在前；`cwd` 给了就只留在那个目录里的（agent 没说目录的保留）。整读一份日志（导入用）最多读 192 MiB、取 2000 条。`nativeSessionId` 只允许字母数字和 `-_.`，不能以 `.` 开头。
- **中枢收**（客户端鉴权；机器须有声明 `localReads` 的 runner，否则 501）：
  - `GET /api/v1/machines/{id}/agent-sessions?agent=&cwd=` → `{agent, machineId, sessions}`，形状同机器的答复；已在 Berry 里的那条带 `berrySessionId`（这台机器上、同一 agent、未归档、`metadata.<agent>SessionId` 等于它的 Berry 会话），页面不再提供第二次。`agent` 不在 claude / dsh / codex / pi / opencode / cursor 里 → 400。
  - `POST /api/v1/machines/{id}/agent-sessions/import` `{agent, sessionIds, model?, reasoningEffort?, permissionMode?}`（camelCase，不认识的字段 400；一次最多 50 个）→ 200 `{agent, machineId, results:[{nativeSessionId, berrySessionId?, action?, appended?, error?}]}`。对每一个：机器读整份日志（`agentSessionTranscript`），中枢建一个会话——在这台机器上、`cwd` 用日志里的工作目录、标题用 agent 自己的并锁住（`set_session_title_manual`）、`metadata` 记 `{flavor, machineId, <agent>SessionId, importedFrom, importedAt}`（下一个 prompt 按 `nativeSessionId` 续 agent 自己的会话）、`model` / `modelReasoningEffort` / `permissionMode` 照请求——再把 `agentMessages` 按顺序写成它的消息（`messages` 表，`local_id` 为 `import:<agent>:<id>:<序号>`，一个事务，连带全文检索行）。`action` 为 `created`（`appended` = 写入条数，最多 2000，每条最多 64,000 字符）；已在 Berry 里的为 `unchanged`、不再建第二个；机器读不了的带 `error{code, message}`，其余照收。`model` 为 `"auto"` 当作不指定。
  - 导入的会话没有事件（`session_events` 为空、`lastSeq` 为 0）：页面读的是消息投影；之后的回合照常写事件。
- **桥接**（`web/src/core-bridge/routes-agent-sessions.ts`）：`GET /api/<agent>/sessions?cwd&machineId`（claude / dsh / codex / pi / opencode / cursor）→ `{success, sessions:[{id, title, lastUserMessage, cwd, file, modifiedAt, messageCount?, berrySessionId?}], machineId}`；`POST /api/<agent>/import-sessions` → `{success, results:[{<agent>SessionId, berrySessionId?, action?, appended?, error?}], machineId}`。Codex 的桌面应用那组路由走同一个导入：`POST /api/codex/sync-session`（`yolo` → `permissionMode: "yolo"`）→ `{success, syncedCount, sessionIds, berrySessionIds}`，`duplicate-sessions` / `merge-duplicate-sessions` 答空（中枢不会建重复的），`GET /api/codex/status` 答桌面应用不在 Rust 栈里，`restart-desktop` / `archive-session` 答不支持。机器：页面给了就用它给的（须在线），没给就取第一台在线的。

- **还没做的**：OpenCode、Cursor 的存储；导入后再导入时把 agent 那边新增的回合补进来（旧中枢的 `updated` / 内容前缀匹配那一套，这里不做过期判断——导入一次之后在 Berry 里继续）；`berry`、`grok`、`copilot`、`agy` 等其余 agent 的本地会话。

## 17. runner 在线升级（2026-12-27 深夜，迁移 `0016_runner_builds`）

旧页面机器设置里每台机器有「升级 Agent」。Rust 栈没有发布流水线，所以中枢自己存 runner 的构建，机器自己换上：

- **构建放上去**：`POST /api/v1/runner-builds?platform=&version=`（仅 owner/admin），请求体就是 runner 的可执行文件——不是压缩包（不是可执行文件的 415 `not_an_executable`），上限 256 MiB（超了 413 `build_too_large`）→ 201 `{id, platform, version, sha256, size, createdAt}`。字节存 blob（按内容寻址），另在 `runner_builds` 记一行。`platform` 是 `<系统>-<架构>`（`darwin-arm64`、`linux-x64`、`linux-arm64`，与 runner 在 hello 里报的 `buildPlatform` 一致）；`version` 是这份构建的名字（构建脚本把提交短哈希编进 runner）。同平台最新的一份就是机器被升级到的目标。仓库里的 `rust/deploy/scripts/publish-runner-build.sh` 在中枢主机上做这一步（直接打 `127.0.0.1:8787`，不经 nginx）。
  - `GET /api/v1/runner-builds`（客户端鉴权）→ `{builds:[…最新的在前], latest:{<platform>: build}}`；`DELETE /api/v1/runner-builds/{id}`（仅 owner/admin）→ 204（在跑它的机器照跑，只是不再提供）；`GET /api/v1/runner-builds/{id}/content` → 可执行文件的字节：带着下面那个授权的 runner，或 owner/admin。
- **runner 说自己是哪一份**（`runner.hello.capabilities`）：`buildPlatform`（`darwin-arm64`）、`buildSha256`（自己可执行文件的 SHA-256，十六进制）、`buildLabel`（构建的名字，`BERRY_BUILD_LABEL` 编进去的）。没有这些的 runner 是不会升级的旧构建。
- **让一台机器升级**：`POST /api/v1/machines/{id}/upgrade-runner`（仅 owner/admin）。中枢按这台机器的 `buildPlatform` 取最新的构建；runner 已经就是它（`buildSha256` 相同）→ `{ok, state:"current", build, message}`；否则发 `runner.upgrade`，带一个下载授权，并把它的话照实答成 `{ok, state, build, previousSha256?, message}`，`state`：
  - `restarting`：构建已换上，runner 答复后结束进程，launchd / systemd 拉起新的；
  - `staged`：机器上有回合在跑。构建放在可执行文件旁边（`<exe>.next`，`<exe>.next.sha256` 记它必须哈希成的值），等没有回合时换上（每 3 秒看一次，连续 1.5 秒空闲才动），或在下次启动时换上。
  - 没有这台机器平台的构建：409 `no_build`；机器没连 runner：409 `runner_unavailable`；runner 是不会升级的旧构建：501 `runner_too_old`；runner 答不了的 → 409 带它的错码（`upgrade_fetch_failed`、`upgrade_corrupt`、`upgrade_timeout`、`upgrade_write_failed`、`upgrade_swap_failed`、`upgrade_not_applied`）。中枢最多等 170 秒。
  - 请求体 `{mode?}`：`idle` 是上面的样子（等空闲）；`forced` 先把这台机器上在跑的回合取消掉（同归档那一套 `hub.command.cancel`，答复里带 `cancelledTurns`），再发升级，runner 没有可等的就立刻换；`resume` 与 `forced` 一样先取消，同时把被切回合的 prompt 记进 `runner_resume_prompts`，等机器在新构建上 hello 后把它们重新派发（续跑）；`stalled` 只取消没人驱动的回合——已开始、不是在等人、按中枢自己那口「可见进展」钟（`last_visible_progress`，与 stall 提示同一口径：纯 thinking 增量和 usage 计时不算进展；中枢重启后改读该回合最后一条非 notice 事件，宁可不切）沉默超过 `BERRY_HUB_UPGRADE_CUT_QUIET_MS`（默认 600000；`0` 等于 `idle`）——其中还没答过（本轮没有 `usage.round_summary`）的照 `resume` 记下 prompt 重发，答过的只取消（重发就是第二遍回答）；其余在跑的回合不动，构建 staged 等空闲。**省略 `mode` 默认 `stalled`**（12-30 改；此前是 `resume`，会把正在作答的回合也切掉）。`drain`：先把这台机器标成排空中（不派新 prompt，见 `queue::dispatch_next_queued_locked`），再发升级；租约最多 3 分钟（runner 答 `restarting` 时 30 秒，答 `current` 即解除），到期自动解除并立刻把该机器排队中的 prompt 派出去；runner 下一次 hello 也解除。
- **`runner.upgrade`**（hub → runner）：`{buildId, version?, sha256, size, downloadToken}` → `{state, previousSha256?, sha256?}`。runner 从 `<hub 的 http origin>/api/v1/runner-builds/{buildId}/content` 取（`Authorization: Bearer <downloadToken>`；授权只在内存里、半小时、只发给这台机器），边取边算 SHA-256、不超过 `size`，写进 `<exe>.download`；哈希对不上就删掉并答 `upgrade_corrupt`。对上了：设成可执行、改名成 `<exe>.next`、写下 `.next.sha256`。换上时先把现在的可执行文件复制成 `<exe>.prev`（回滚用），再把 `.next` 改名成可执行文件（同一文件系统、原子）。
- **桥接**（`web/src/core-bridge/routes-maintenance.ts`）：`POST /api/machines/{id}/upgrade-runner` → 页面的形状：`current` → `{status:"up-to-date", currentVersion, targetVersion, message}`；`restarting` → `{status:"upgraded", handoffTriggered:true, phase:"installed", …}`；`staged` → `{status:"upgraded", handoffTriggered:false, phase:"pending", …}`；`currentVersion` 是机器的 `buildLabel`（没有就 `runnerVersion`），`targetVersion` 是构建的 `version`。机器投影（`projectMachine`）：`metadata.happyCliVersion` = `buildLabel`（没有就 `runnerVersion`）；报了 `buildSha256` 的机器加 `upgrade-runner` 能力（页面才出「升级」按钮）。页面「有没有更新的 Agent」那个提示在 Rust 栈上问的是中枢最新的构建（`coreRunnerReleaseVersion`），不是公开的发布索引。
- **中枢自己把机器带上去**（`bring_runners_to_builds`）：放上一份构建时立刻、之后每 `BERRY_RUNNER_UPGRADE_TICK_MS`（默认 120 秒，`0` 关掉）看一遍——每台连着的、会升级自己的、不在它那个平台最新构建上的 runner，发 `runner.upgrade`（只等空闲、不打断在跑的回合）；runner 因为有回合在跑而停在旧构建上的，隔 10 分钟再问一次，不是每一轮都问；不会升级的旧构建留给管理员；日志里记 `a runner brought to the newest build kept for it` / `could not be brought`。runner 那边：要的构建已经在可执行文件旁边且完整，就不再取一遍（`upgrade.rs` 的 `staged_hash`）。
- **不做**：旧栈那套发布流水线（GitHub Release、签名清单）。页面「升级 Agent」在设置→设备卡片与版本偏差横幅上各有模式选择（只切卡住的回合并恢复 / 空闲更新 / 强制更新（不恢复） / 强制更新且恢复），**默认「只切卡住的回合并恢复」**（12-30 改；桥接把页面说的模式原样交给中枢，省略即中枢默认）；`deploy-runner.sh` / `publish-runner-build.sh` 发布构建后默认对同平台在线机器发 `{mode:"stalled"}`（`--upgrade-mode drain|resume|forced|idle|none` 可改）。
- **回滚**：回到本批之前的中枢要先 `DELETE FROM _sqlx_migrations WHERE version = 16`（表留着无害）。机器上的 runner 回滚：把 `<exe>.prev` 改回去再重启。

## 18. Bots：主聊天、台账、回执与工具（G-05 / H-15，2026-12-28，迁移 `0020_bots`）

一个 bot 是**一个主聊天会话**加上一条说"哪个会话是它的主聊天"的记录；它的工具随每一条 prompt 下发给 runner。业务规则都在中枢：谁能替 bot 写台账、哪一步算结案、回执在什么证据下才算结算，都在中枢；runner 只负责把工具服务给 agent、把 token 交给它。

- **表**（`0020_bots`，列是旧中枢的，旧 bot 原样迁入）：`bots`（`home_chat_session_id` 唯一；`state` = `creating` / `active` / `paused` / `archived` / `failed`；`paused_tasks` 是暂停时主聊天的日程快照）、`bot_items`（台账：一个交付物 / 一个决定一条，`number` 每个 bot 从 1 数；`status` = `planned` / `working` / `waiting` / `needs_you` / `done` / `canceled`）、`bot_item_events`（台账的流水，与变更同事务写入）、`session_receipts`（回执）。
- **REST**（客户端鉴权 Admin/User；会话令牌见下）：
  - `GET /api/v1/bots` → `{bots:[BotSummary]}`；`POST /api/v1/bots` `{name, purpose?, machineId, homeDir?, agent?, model?, permissionMode?}` → 201 `{bot}`。建 bot：先在机器上准备主目录（`hub.local` 的 `prepareBotHome`，见 §5.1），再开主聊天会话、发第一条消息（`clientMessageId = berry-bot-kickoff:<botId>`，带 bot 的身份和工具用的 token）。名字在活着的 bot（`creating` / `active` / `paused`）之间不分大小写唯一（409 `name_taken`）；bot 只能是 `claude`（400 `unknown_agent`）；机器不在线 503 `machine_offline`；目录准备不了 502 `home_prepare_failed`。
  - `GET/PATCH/DELETE /api/v1/bots/{botId}`：`PATCH {purpose?, paused?}`——暂停 = 记下主聊天的日程并停掉它们，恢复 = 把没被改过的日程按原时间放回去（409 `bot_not_pausable`）；`DELETE` = 归档（主聊天与 worker 会话保留）。
  - `GET/POST /api/v1/bots/{botId}/items`、`PATCH /api/v1/bots/{botId}/items/{itemId}`（`itemId` 是编号或 id）、`POST …/items/{itemId}/ask`、`POST …/items/{itemId}/comments`、`GET …/items/{itemId}/events`。写入带 `fromSessionId`：等于主聊天 → 记为 bot 写的（`actor: "bot"`）；不带 → 主人写的；别的会话 403 `not_bot_home_chat`。`ask` 只能是 bot 发（403 `bot_only`）；`needs_you` 不能用 PATCH 直接设（400）；已结案的不能再开（409 `item_closed`）。主人对 `needs_you` / `waiting` 条目的评论会把条目放回 `working`，并以一条新消息（`berry-item-comment:<eventId>`）转述进主聊天。
  - `GET /api/v1/bots/{botId}/needs-you` → `{entries}`（先 worker 的请求，后 bot 的提问）；`GET /api/v1/bots/{botId}/workers`。
  - `POST /api/v1/machines/{machineId}/bot-home` `{path, name}`：只在机器上准备目录（页面预览用）。
- **通知**：`hub.bots.changed` `HubBotsChanged{changes:[{botId, sessionId, itemIds}]}`，走 §5.2 的列表范围订阅（`client.subscribe{scope:"namespace"}`），约 300 ms 汇总一次。旧 Web 桥接把它翻成 `bots-changed{botId}` 与 `bot-items-changed{botId, sessionId, itemId?}`。
- **会话令牌**：主聊天的每条 prompt 都带 `PromptSession.bot = {id, name, toolToken}`。`toolToken` 是 `auth_tokens` 里 subject kind 为 `session` 的一枚令牌（scope `bot-tools`，7 天，换新时旧的作废）：REST 鉴权把它认成 `Caller::User{user_id: "session:<id>", scopes}`，于是 bot 的工具写台账时中枢分得出是 bot 写的还是主人写的；它只能替自己这个会话登记回执（`parentSessionId` 必须是自己）。
- **回执**：`POST /api/v1/sessions/{childId}/receipts` `{parentSessionId, taskLocalId, kind: "turn_end"}` → 200 `{receipt}`，同一 `(child, parent, message)` 幂等，一个父会话最多 50 条在等（409 `too_many_pending_receipts`）。**中枢**在 child 的 `turn.ended` 之后（先做完回合切换、记下 prompt 已被取走）看它这一轮写了什么，把最后一条回答引用进父会话，消息 id 是 `berry-receipt:<receiptId>`。定时看一眼（60 s）本身不下结论，只认证据：child 的机器离线满 30 分钟、那条消息已被取消、或 child 取走消息后空闲满 2 分钟。暂停的 bot 不被回执叫醒，恢复时补送；7 天没送到就 `expired`；会话删除时它的回执两头都关掉。
- **worker 的请求**：worker 会话发出 `permission.requested` / `question.requested` 时，等着它的每个 bot（台账里挂着它的条目，或主聊天在等它的回执）都被告知一次（消息 id `berry-worker-request:<hash>`，内容带工具名和一行脱敏过的摘要——旧 `redactSecrets` 的规则）；同时给主人推 `hub.bots.changed`。暂停的 bot 不被叫醒，请求留在「Needs you」。
- **runner**（`2.2-W3-01` 起 CLI-First）：主聊天会话的子 Agent 进程只拿到 `BERRY_TOOL_SOCK`（回合内 `ToolTransport` 短路径本地 socket）与 `BERRY_SESSION_ID`，以及注入系统提示的 `berry` CLI 引导；会话令牌留在 runner 进程内，由 `ToolTransport` 以 Bearer 调中枢 `POST /api/v1/tools/call`（→ MCP 网关）。工具：`bot_item`、`bot_task`、`list_peers`、`inspect_peer`、`ping_peer`、`spawn_peer`、`answer_peer` 等由 `berry catalog` / `berry call <tool> --args '<json>'` 或快捷子命令调用（如 `berry bot-item --action list`（别名 `bot_item`）、`berry bot-task --action add --every 90m --text ...`（别名 `bot_task`）、`berry peer spawn ...`、`berry machine-local-read --kind directory`）；等待回复只有"中枢回执"一种（没有旧栈的进程内等待）。`spawn_peer` 只开 `simple` 会话（worktree 由 worker 自己开）。
- **旧 bot 迁入**：`berry-importer legacy-bots --sqlite … --mysql …`（`--dry-run` 先看）。主聊天没迁过来的 bot 标成 `failed`；只迁还在等的那部分回执。
- **回滚**：回到本批之前的中枢要先 `DELETE FROM _sqlx_migrations WHERE version = 20`（表留着无害）。

## 19. 旧 Web 壳补齐（2026-12-28）：工具/思考分页、位置游标、行状态、已读版本

> 迁移：`0017_session_transcript_seq`（`sessions.transcript_seq`）、`0018_session_manual_unread`（`session_read_state.manual_unread` / `version`）、`0021_session_last_user_message`（`sessions.last_user_message_at`）。只增字段/端点，旧事件与游标语义不变。

### 19.1 工具调用与思考块：`GET /api/v1/sessions/{id}/transcript`

旧 Web 以前从 `snapshot` 的最后 200 条事件里捞工具/思考，长会话里一 reconcile 就换成别的切片（工具丢失、思考不见、翻页时列表跳变）。现在它们按**一页消息覆盖的时间段**单独读：`?since=<ms>&until=<ms>&maxTools=&maxReasoning=` → `TranscriptResponse{tools, reasoning, toolsTruncated, oldestToolAt?}`（字段与语义见 §6）。要点：
- `tools[]` 按 `callId` 折叠该时段内的 `tool.*` 事件（与 `berry-client-core` 的 `apply_tool_record` 同规则：新记录没写的字段保留，状态取声明它的事件），`startedAt` 是该调用在日志里的第一条事件、`completedAt` 是终态事件；按 `startedAt` 升序。
- `reasoning[]` 是时段内**落定**的思考块（来源 `thinking.*` 事件，按流聚合）：`startedAt` 是该流第一段文本出现的事件时间（按流缓存，每个 hub 进程内只读一次）、`settledAt` 是终态事件时间；`id` 是行的主键——同一 `streamId` 在 runner 重启后可能被复用，所以只有该流最新一块的 `id == streamId`，更早的为 `<streamId>#<seq>`（`seq` 是它落定事件的 seq），两轮思考不会互相顶掉。
- 超出上限时返回窗口内**最新**的 N 条并置 `toolsTruncated=true`，`oldestToolAt` 给出返回的最旧一条的开始时间，旧一页按 `until=oldestToolAt` 取。
- 工具返回的图片在此时落到文件（`tool_images::keep_in_tool`）并写进调用的记录。

### 19.2 消息分页：`order=position`

`GET /api/v1/sessions/{id}/messages` 默认按投影 `seq` 分页（见 §6）。旧 Web 的消息窗口按旧时间线位置 `(createdAt, seq)` 分页（排队的 prompt 的 `createdAt` 与插入顺序可以不同）：传 `order=position`，游标 `beforeAt` / `afterAt` 是位置的时间戳部分、`before` / `after` 是同一条的 `seq` 部分；`untilAt`+`until`（含端点）给上界。非整数分别 400 `invalid_before` / `invalid_after` / `invalid_until`。

### 19.3 列表行的运行状态与可用性

`GET /api/v1/sessions` 与详情的每行 `SessionDto`：
- `thinking: bool` — 有活跃 turn 或刚派发、等待 runner 发出 `turn.started` 的 hand-off placeholder（很短）；**在机器槽位满、prompt 留在持久队列等待时不是活跃 turn**，列表用 `prompt.wait_changed` 的 `machine_capacity` 表达等待。
- `activeTurnId?` / `activeTurnStatus?` / `activeTurnStartedAt?` — 活跃 turn 的身份与状态：`starting`（已派发、runner 尚未报 `turn.started`；无开始时刻，`activeTurnStartedAt` 缺省）或 `running`（已见 `turn.started`，`activeTurnStartedAt` 是真实开始时刻）；没有活跃 turn 时缺省。派发时刻绝不冒充开始时刻。
- `availability?: {state:"ready"|"unavailable", reason?}` — 中枢此刻能否把 prompt 路由到这个会话；不能时 `reason` 说为什么。
- `activeTaskCount?` / `nextTaskRunAt?` — 会话的活跃任务（loop 与 queue）数量和最近一次到期时间。
- `lastUserMessageAt?` — 用户最后发消息的时刻：只有 user 角色消息推进，对删除/回溯单调；agent 输出、活跃、已读都不动它。旧的 `updatedAt` 近似已被它取代。
- 列表变化订阅 `client.subscribe{scope:"namespace"}` 的 `hub.sessions.changed` reasons 里这些改变归 `turn`（回合开始/结束）、`session`（会话字段）、`prompt`（排队）、`read`（已读）、`session`（建立/删除/分叉/回溯）、`machine`（机器上下线）；流式增量与工具事件不算（见 §5.2）。

### 19.4 已读 / 未读的版本与手动未读

见 §15.3：`SessionReadStateResponse{lastReadSeq, lastReadAt?, unreadCount, manualUnread, version}`；`unreadCount = max(0, transcriptSeq - lastReadSeq)`，`transcriptSeq` 只在可见对话变化时推进（流式增量不算）。`PUT /api/v1/sessions/{id}/read-state` 的 `type:"unread"` 只置 `manualUnread` 不动水位，`expectedVersion` 不匹配 → 409 `read_state_conflict`（`details.readState = {readRevision, manualUnread, version}`）；`type:"read"` 单调推进水位且永不冲突，只有 `expectedVersion` 等于当前 `version` 时清除 `manualUnread`（否则保留手动未读、仍返 200）。`version` 是不透明计数器：每次状态变化 +1（插入 / rewind 换 epoch 时以 `epoch*1e9+1` 为底、首次写入 `+2`），绝不按水位大小跳步——客户端必须原样采用响应/409 里的 `version`，不得假定 `expectedVersion + 1` 等于新版本。列表/详情的 `SessionDto` 带 `manualUnread?` / `readStateVersion?`（`version` 的全名）与 `transcriptSeq`，客户端回写时带 `expectedVersion`。**同一套已读规则在 Rust 里只有一份**：`berry-protocol::read_state`（`merge_read_state` / `effective_read_state` / `rebase_queued_intent` / `read_intent_after_conflict` / `ack_read_state`），harness 侧的 JSON 导出由 `berry-client-wasm` 提供（`mergeReadStateJson` 等），Web 壳在 wasm 未加载时用 TS 兜底；`rust/schema/read-state-golden.json` 钉住两侧必须一致的全部用例。

## 20. 时间线单游标（M7.4，2026-12-28；迁移 `0024_session_message_event_seq`）

`GET /api/v1/sessions/{id}/timeline?limit=&before=epoch:seq&after=epoch:seq` 把一条会话的**消息、工具调用/结果、思考块**排进同一个日志 `(epoch, seq)` 顺序里，用**一个游标**分页；旧的 `/messages`（投影 seq + `(createdAt, seq)` 位置）与 `/transcript`（按时间窗口）两个时钟留给过渡，桥接下一步改为只读这个端点。

- **行的 `seq` 是该行所属事件的日志 seq**（与 `lastSeq` / `transcriptSeq` / 已读水位同一套）：
  - 回答（assistant 行）→ 它的 `message.settled` 事件；
  - 被 runner 接下的 prompt（user 行）→ 使其 `invoked_at` 落下的那个 `turn.started` 事件（排队 prompt 在派发时从 `prompt.queued` 挪到这里，与投影的 `resequence_queued_prompt` 同步）；
  - 仍排队的 prompt → 它的 `prompt.queued` 事件；
  - 工具调用 → 该调用第一条 `tool.*` 事件（通常是 `tool.started`）；工具结果 → 终态事件（`tool.completed|failed|cancelled`）；
  - 思考块 → 它的 `thinking.settled` 事件，`id` 规则同 `/transcript`（同 `streamId` 只有最新一块用裸 id，更早的带 `#<seq>` 后缀）。
  - 行的来源：`messages.event_seq` 列（`0024`）记着事件 seq；**没有 `event_seq` 的旧行**（迁入历史/回滚期间旧构建写的行）在首次读时按「时间戳不晚于它的最后一个可见事件（工具/思考/消息落定/回合边界/队列事件）」定 seq 并写回该列；没有更早事件时为 `0`。同 seq 的行按 `(createdAt, rank, id)` 排（rank：message 0 / toolCall 1 / toolResult 2 / reasoning 3）。
- **响应**（camelCase；类型在 `berry-hub/src/timeline.rs`，与 `/transcript` 同属中枢输出，不入 protocol schema）：
  `{kind:"timeline", epoch, rows:[TimelineRow], nextBefore?, nextAfter?, hasMoreBefore, hasMoreAfter, head?:{seq,at}, lastSeq, lastEventAt?, transcriptSeq}`。
  `TimelineRow` 是按 `kind` 区分的 tagged union：
  - `{kind:"message", seq, id, localId, role, content, createdAt, invokedAt, deliveryState}`；
  - `{kind:"toolCall", seq, callId, startedAt, tool:ToolCallRecord}`；
  - `{kind:"toolResult", seq, callId, completedAt, tool:ToolCallRecord}`（图片等由客户端从 `tool.output` 展开）；
  - `{kind:"reasoning", seq, id, streamId, itemId?, startedAt, settledAt, text}`；
  - `{kind:"notice", seq, id, at, severity?, title?, message}`（2026-12-29 起 runner 留在会话里的行，见 §25；`id` 为 `notice:<epoch>:<seq>`，与客户端给同一条 live notice 的行 id 相同）。
- **游标**：`before` / `after` 是 `epoch:seq` 字符串，**互斥边界**（不含 seq 等于该值，除非同 seq 组内按 tie 排序的语义——当前端点以整组 seq 为页边界）。两个都不给 → 最新 `limit` 行（行数，工具调用与思考块都算；整组 seq 不拆页，所以一页可能略多于 `limit`）；只给 `before` → 该 seq 之前最新 `limit` 行；只给 `after` → 该 seq 之后最早 `limit` 行；两个都给 → 开区间内最新 `limit` 行。`limit` 默认 50，clamp 1..500。
  - `nextBefore` 是所返回页最旧行的 `epoch:seq`（下次 `before=` 它读到更旧的行）；`nextAfter` 是最新行的 `epoch:seq`（下次 `after=` 它读到更新的行）；`hasMoreBefore` / `hasMoreAfter` 说该方向是否还有行。
  - `head` 是当前 epoch 最新 **message** 行的 `{seq: event_seq, at: createdAt}`（供客户端头部用）；`lastSeq` 是日志头（含 tool/thinking 行），`lastEventAt` 是其时间戳——旧壳的 `snapshotHead` 必须取 `(lastEventAt, lastSeq)`（并覆盖本页游标/行），不能只取 `head`，否则活跃回合的 tool 行会让 `nextAfter > snapshotHead` 被窗口判成越界而反复报「没能加载最新消息」。
  - 游标的 epoch ≠ 会话当前 epoch → 200 `{kind:"snapshot_required", reason:"epoch_changed", epoch, rows:[], …}`（回溯/分叉/清空换 epoch 后调用方应重建窗口）；游标格式非法 → 400 `invalid_cursor`。
- 鉴权/namespace 同 `/messages`（跨 namespace 404 `session_not_found`）。
- 旧客户端兼容：`/messages`（含 `order=position`）与 `/transcript` 继续服务。**桥接 `getMessages` 已改为只读本端点**（`836132c1`）：一次请求，行映射回旧壳的行（message 原样；toolCall→`tool-call:<id>`；toolResult→`tool-result:<id>` + `image:<call>:<img>`；reasoning→`live-stream:<id>`），游标/`head`/`hasMore` 直取响应；`BEFORE_ANY_SEQ`、transcript 预算、300 行截断、「没有 transcript 就给消息」均已删；`snapshot_required` → 空 `reset` 页（取新 epoch）；游标时间 clamp 到请求的 `beforeAt`/`afterAt` 使旧窗口的 `(at, seq)` 比较随日志 seq 单调。旧窗口缓存版本已 bump（旧投影 seq 游标一次性丢弃）。

## 21. 通知通道（2026-12-28 晚）

中枢告诉「人」的事情只有三类事件：权限请求、提问、没有完成的回合（`turn.ended` 且 `outcome != "completed"`），加上中枢自己起的告警（`alerts.rs`）。它们走哪些通道由配置决定，**同一个决定对所有通道一致**：

- **要不要说没完成的回合**只由 `BERRY_NOTIFY_TURN_END` 决定（`failed` 默认：失败和取消都说；`all`；`off`）。决定了要说，就进每一条已配置的通道——Web Push 也在内（此前只有 Server酱 / Telegram / webhook，而 Server酱 一天只有 5 条）。
- **客户端自己要求停下的回合不说**（2026-12-29 起）。`POST /api/v1/sessions/{id}/cancel`，以及 steer 里那次取消（`reason=steer`），都是客户端发的——发的人就在会话里，知道。中枢记下被要求停的是哪一回合（按回合 id，记 10 分钟），这一回合以取消或失败结束时，所有通道都不发；没有这条记录的取消——升级 runner、机器掉线、中枢重启打断的——照旧说。起因：2026-12-29 0 点后的 18 分钟里 6 条推送全是用户在运行中的回合里追加消息（旧壳先取消当前回合再发新的），手机响了 6 次，Server酱 一天 2 条的额度 17 分钟就没了。
- Web Push 载荷 `data.type` 多一种 `turn-ended`：`{title:"Turn failed"|"Turn cancelled"|…, body:"<agent> — <会话>[\n<错误>]", tag:"turn-ended-<sessionId>", data:{type, sessionId, url}}`；和 `model-error` 一样页面可见时也推（这是用户明确要被告知的事）。`ready`（回合完成）不受 `turn_end` 影响。
- Server酱：每发出一条中枢日志一行 `serverchan took the push`；到了每日上限（`BERRY_SERVERCHAN_DAILY_CAP`）或 Server酱 自己回 `code 40001`「发送次数」之后当天不再试。**当天的计数跨中枢重启**：每次变化写进库（`hub_settings` 里的内部键 `internal.notify.serverchanBudget`，`GET`/`PUT /api/v1/hub/settings` 既看不到也改不了），启动时在任何推送发出之前读回——此前计数只在内存里，每换一次装就再把上限发一遍。中枢自己的告警永远不走 Server酱。
- Telegram：中枢主机连不上 Bot API 时，交给一台在线 runner 原样代发（和 Web Push 经机器发 FCM 同一条路），逐台试到成功为止；机器的失败原因不进日志（地址里带着 bot token）。
- `GET /api/v1/notify/status`（Admin）是「通道到底通没通」的答案：

  ```json
  {
    "turnEnd": "failed",
    "webhook":   {"configured": false, "taken": 0, "refused": 0, "failed": 0, "held": 0, "last": null, "lastAt": null},
    "telegram":  {"configured": false, "taken": 0, "refused": 0, "failed": 0, "held": 0, "last": null, "lastAt": null},
    "serverChan": {"configured": true, "taken": 0, "refused": 0, "failed": 0, "held": 0, "last": null, "lastAt": null,
                   "dailyCap": 2, "takenToday": 0, "stoppedBy": null},
    "webPush":   {"enabled": true, "subscriptions": 1, "subscriptionsDelivered": 1, "lastSuccessAt": 1798459183468,
                  "sent": 12, "failed": 0, "lastAt": 1798459183468, "lastKind": "model-error"}
  }
  ```

  `taken` = 通道收下；`refused` = 通道答了但不收（密钥错、额度用完、4xx）；`failed` = 请求本身失败；`held` = 没试（当天上限或额度）。各通道的计数自中枢启动起；`takenToday` 按北京时间日，并且跨中枢重启——它是上一个进程写下的数。

## 22. 定时发送（2026-12-29 凌晨，迁移 `0028_session_task_client_local_id`）

旧 Web 的「定时发送」在 Rust 栈上不是第二个调度器：**一条要晚些再发的消息，就是中枢的一个一次性任务**。旧壳只换数据层（`web/src/core-bridge/scheduled-send.ts`），页面的「待处理」面板、它的 定时发送 分区、✎ / ✕ 都是原样。

- **建**：旧 `POST /api/sessions/{id}/messages {text, localId, scheduledAt}` → `POST /api/v1/sessions/{id}/tasks {kind:"repeat", text, intervalMs:60000, maxRuns:1, startAt:scheduledAt, clientLocalId:localId}`。`scheduledAt` 的规矩同旧 schema：整数毫秒、最多一周之后、带 `localId`、不带附件、不是 steer；不合规是 400 `invalid_request`。
- **`clientLocalId`**（协议新增，可选，1–128 字符、无控制字符；`SessionTaskDto.clientLocalId` 同名回显，循环任务没有）：这条消息是页面用哪个客户端 id 发的。**同一个会话里、同一个 `clientLocalId`、还在等时间的一次性任务（active、`runCount 0`、`pendingLocalId null`）已经存在时，再建就是那一个**——和 prompt 的 `localId` 让重发成为同一条消息是一个道理。页面丢了建任务的应答（弱网）时，`messages/queued-state` 按这个 id 问中枢，得到「还在」，就不会再发一遍。
- **待发行的身份**：行的 `id` 是它发出去之后那一行的 id `berry-task:<task>:1`——每页、刷新后都一样；到点发出的那一行原位替换它。`localId` 为 null：旧壳把 `id === localId` 的行当作「还只是页面自己的副本」（没被中枢确认、不许取消），而这一行从第一刻起就是中枢的。页面发完消息时，数据层发 `message-cancelled {messageId: 页面的 localId}`（撤掉页面自己的乐观副本）和 `message-received {message: 待发行}`（面板立刻显示）。`localId` 不再依赖页面内存。
- **`messages/queued-state` 的答案来自任务列表**：行 id 或 `clientLocalId` 命中一个仍在等时间的任务 → `queuedLocalIds`；任务没了（别处取消）→ 什么都不报，旧壳的 connect 对账（`reconcileQueuedStateAfterConnect`）就把这行丢掉；任务已发（`runCount 1`）→ 走那一行自己的状态。此前按 id 形状直接答「在队列里」，被取消的任务在页面里留下幽灵行——2026-12-29 02:10 线上复现，三行。
- **任务列表不把定时发送列两遍**：旧 `GET /api/sessions/{id}/tasks` 不列出 active 的一次性任务（它是 定时发送 分区的那一行，不是「循环 · 每分钟 · 已发送 0/1」）；暂停的一次性任务照列（只有那里能恢复或删它）。中枢的 `session_task_summaries`（会话列表的 `activeTaskCount` / `nextTaskRunAt`）同样不计带 `client_local_id` 的任务。
- **别处取消、当场撤行**：数据层记住每个会话上次被 served 的定时行 id（`ServedSchedules`，存浏览器 `localStorage`，刷新后仍知道）；之后的任务列表 / 最新页里少了的 id，向 `POST …/messages/states` 问一次——没有行、或行是 `cancelled` → 发 `message-cancelled`，旧壳按自己的词丢掉每一份；有一行在路上（已发）→ 不说，等那一行原位替换。states 读不到时不答、下次再问。之所以不靠旧壳的 connect 对账（`reconcileQueuedStateAfterConnect`）：02:35 线上复现，打开页面 8 秒内它一次都没跑，幽灵行照样在。

## 23. 「总是允许」跨轮 + 敏感路径阀（2026-12-29 凌晨，runner）

旧栈里 Claude / Codex 的「总是允许」只管当轮：Berry 每轮起一个新进程，agent 自己记的规则随进程消失；ACP agent 的「本会话允许」也一样。现在由 runner 记（`berry-runner/src/permission_rules.rs`，文件 `permission-rules.json` 在 runner 状态目录下，跨进程重启），三个适配器（Claude `can_use_tool`、ACP `session/request_permission`、Codex approval）都走同一套：

- **请求是什么**（`subject_of`，读统一记录的 title + input）：有 `command`/`cmd` → 命令；有 `path`/`file_path`/`filePath`/`notebook_path`/`filename`/`file`/`uri`/`grantRoot` → 文件；否则按工具名。
- **规则**（`Rule {scope, prefix}`）：命令 → 首词，`git`/`npm`/`cargo`/`docker`/`kubectl`… 这类带子命令的取两词（`git commit`、`npm run`、`cargo test`）；复合命令（`&&`、`||`、`|`、`;`、换行分隔）**每一段都要有规则**才自动放行，记的时候也按段各记一条；文件 → 所在目录（其下都算）；其余 → 工具名。匹配是前缀相等，不是 `starts_with`。
- **答「总是允许」时记规则**：选项 `kind == "allow_always"`（Claude 的 `allow_always`、Codex 的 `accept_for_session`/`accept_session`、ACP agent 自己的 allow_always）。当次照旧放行（Claude 仍带 `updatedPermissions`），同时 runner 记下。
- **后来的请求先查规则**：命中且不在阀内 → 不问，直接答允许，只发 `permission.resolved {resolvedBy: "rule", optionId: 当次的 allow_once}`，**不发** `permission.requested`（不推送、不打扰）。
- **敏感路径阀**（`sensitive_paths.rs`，问的人每次都问，规则记不下、也匹配不上）：
  - 目录段 `.ssh`、`.aws`、`.gnupg`、`.kube`、`.docker`、`.berry-bot`、`.berry-runner`、`.config/gcloud`、`.config/gh`、`Library/Keychains`、`Library/LaunchAgents`、`Library/LaunchDaemons`；`.git` 目录本身及其 `config`/`HEAD`/`index`/`hooks`（`.git/objects` 不算，git 命令天天碰）。
  - 文件名：`id_rsa*`/`id_ed25519*`/`id_sk*`…、`.env*`、`.netrc`、`.git-credentials`、`credentials(.json/.yaml/.yml)`、`.gitconfig`、`.npmrc`、`.pypirc`、`.zshrc`/`.bashrc`/`.bash_profile`/`.profile`、`.claude.json`、`hub.env`、`alert.env`、`authorized_keys`、`known_hosts`；后缀 `.pem`/`.key`/`.p12`/`.pfx`/`.keystore`；`.claude/`、`.berry*`、`.dsh/`、`.codex/`、`.cursor/`、`.config/` 下的 `settings.json`/`config.json`。
  - **家目录之外**（知道 `$HOME` 时，不在家目录下的绝对路径都算）——**临时目录除外**：`/tmp`、`/private/tmp`、`/var/folders`、`/dev/shm`、`$TMPDIR`（agent 整天在里面干活）。不知道家目录时按系统目录表（`/etc`、`/System`、`/usr`、`/var`、`/Library`、`/bin`、`/sbin`、`/boot`、`/proc`、`/sys`、`/dev`、`/root`、`/opt`、`/Applications`…）。
  - 命令按文本判：按空白切词，每个像路径的词和每个词的文件名都过一遍（`cat ~/.ssh/id_rsa`、`cp .env .env.backup`、`echo x >> /etc/hosts` 都算）；带 `sudo` 的命令一律算。
- **ACP `auto` 模式也过阀**：不在阀内的照旧自动放行（`resolvedBy: "runner_auto"`），阀内的改为问人。
- 每个会话最多 300 条规则（旧的先去）；`PermissionBroker::with_state_dir` 才落盘（线上 runner 的 ws 路径），`new()` 只在内存里（测试、裸 TurnRunner）。
- 规则跟着机器走：会话在哪台机器跑，规则就在哪台机器的 runner 里；换机器（交接）不带走。

## 24. 调用审计记首字节（2026-12-29 凌晨，迁移 `0029_model_call_first_byte`）

`model_call_audit` 多一列 `first_byte_ms`（`ModelCallAuditRow.firstByteMs`，`GET /api/v1/model-catalog/calls` 原样带出）：从中枢转发开始，到网关回第一个 body 字节（流式就是首 token）的毫秒数；没等到任何字节的调用（拒转、没答出来就断）为空。`ms` 仍是整次调用的时长——此前分不出「网关首 token 慢」和「流本身长」。不足 1 ms 就答完的调用记 0（内部用 -1 表示「还没来」）。空的 200/404（`count_tokens` 的 optional-miss）没有字节，也为空。residual-latency-9 到此关掉。

## 25. 留在会话里的行：沉默与无文本回复（2026-12-29 凌晨，runner + 中枢 + 旧壳桥接）

**背景**：旧栈有两句由系统自己说的话——cli `TurnStallWatch`（回合开着但 agent 沉默：3 分钟说一次，之后每 5 分钟，最多 6 次）与中枢 `turnNotices`（回合以思考块或工具调用结束、没有文本回复时说一句「结束在哪样东西上」）。它们都是**存下来的行**，打开页面就能看到。Rust 栈上：runner 的 `with_turn_stall` 默认关着，`notice` 事件在旧壳只弹一次 toast、不落行——于是 2026-12-29 02:40 一个 Claude 回合挂在本机 TUN 的连接上 54 分钟零事件，页面上只有一个转圈的按钮。

**协议**：`notice` payload 多一个可选字段 `inTranscript: bool`（schema 已更新）。`true` 表示这是**会话里的一行**：中枢把它当 timeline 行带着，客户端把它落进页面；其它 notice 照旧是「过一下的话」（旧壳弹 toast）。旧 runner 不带这个字段 → 行为与之前完全一样，两端分头升级兼容。

**runner**（`berry-runner/src/turn_notices.rs`，`turn.rs` 的回合循环里）：
- **等并发槽位**：hub 槽位准入后，prompt 正常留在持久队列并以 `prompt.wait_changed{machine_capacity}` 出现在用户消息行上；若已下发到 runner 却迟迟没有 `turn.started`（例如 runner 正在准备或 runner 未上报容量），20 秒后中枢仍会每 5 分钟最多 3 次往会话里追加 `notice`（`code:"turn.queued"`、`inTranscript:true`）。
- **沉默**：默认开。`BERRY_RUNNER_TURN_STALL_MS`（`--turn-stall-ms`）未设 = 3 分钟；之后每 5 分钟一次；一个回合最多 6 次，最后一次说明「这是最后一次说，直到 agent 再说话」。`0` 关掉；设了值则首次阈值用它、重复间隔不短于 5 分钟。会话有权限请求或提问在等人回答时**不算沉默**，也不计时，从人回答的那一刻重新数。`code:"turn.stalled"`，`severity:"warning"`，`source:"runner"`，`inTranscript:true`；措辞照旧：`<Agent> has sent nothing for N minutes and the turn is still open. It may be waiting on the model or running a long tool call. If this goes on for far longer than usual, stop the turn and send the message again.`（Agent 名照旧 `getFlavorLabel`：claude→Claude、codex→Codex、dsh→DeepSeek Harness、pi→Pi… 见 `berry_protocol::turn_notices::agent_label`）。
- **回合结束**：回合正常结束（`completed`、无 error、不是人停的、不是超时）而最后一段输出不是文本——是思考块或工具调用——就在 `turn.ended` 之前说一行：`<Agent> ended this turn without a text reply. Its last output was a thinking block (N characters).` / `…was the tool call <name>[, which failed].` + `Send a message to continue.`。`code:"turn.ended_without_reply"`，`severity:"info"`。**不说**的情况：有文本回复；agent 什么都没产出；runner 自己在最后一段输出之后说过话（notice / error / 权限 / 提问卡）；回合停在一个等人回答的工具上（`ToolKind::Question | SwitchMode`）；人停的；失败的；超时的。
- 两句都只陈述、不决定任何事：不重发、不停止、不改动回合。

**中枢也有一张表**（`berry-hub/src/turn_notices.rs`，旧 hub `turnNotices.sweep` 的移植）：runner 自己三分钟会说，但**没自带表或还没换上新构建的 runner 不会**——2026-12-29 那个挂着的回合跑的就是旧构建。所以中枢每 15 秒看一遍连着的 runner 开着的回合：`turn.started` 之后、没有权限/提问在等人、从**最后一个到达中枢的事件**算起沉默满 `BERRY_HUB_TURN_STALL_MS`（默认 360000 = runner 的两倍，`0` 关掉）就自己说一行，之后每 5 分钟一次、最多 6 次；两边的行同一个 `code`，互相计入，同一段沉默不说两遍。runner 断开时回合离开 `active_turns`，没人驾驭的回合不在此列（会话本来就显示离线）。措辞与 agent 名在 `berry_protocol::turn_notices`，两边共用。

**中枢**：`GET /api/v1/sessions/{id}/timeline` 多一种行 `{kind:"notice", seq, id:"notice:<epoch>:<seq>", at, severity?, title?, message}`（§20），来自 `session_events` 里 `inTranscript = true` 的 `notice`（`TranscriptKinds::Notices`）；其它 notice 不是行。`transcript_seq` / 未读的算法不变（`notice` 本来就算内容事件）。

**旧壳桥接**（`web/src/core-bridge`）：timeline 的 `notice` 行 → 旧壳的 agent 事件行（`{role:'agent', content:{type:'event', data:{type:'message', message}}}`，旧壳按文本气泡渲染，与旧栈存的行同形），`projectNoticeLine`；live 的 `notice{inTranscript:true}` 走同一条投影落行（`noticeLineId(epoch, seq)` 给出同一个 id），不弹 toast。分页、重开都由 timeline 给出，所以行不会时有时无。

## 26. 会话自己的工具：`change_title`（2026-12-29 凌晨，B-07，runner + 中枢，无迁移）

**背景**：旧栈每个 Claude 会话都由旧 runner 起一个 Berry MCP 服务（`startHappyServer.ts`），里面有 `change_title`；系统提示里加一句指引（`buildTitleSteer`），旧中枢设置 `autoTitlePerTurn=true` 时是「每轮结束前把标题改成当前任务」。旧库 90 天取证：**307 次真实调用，全部来自 Claude 会话**（20 个会话，一个长会话 225 次）；`display_media` / `ask_user_question` / `session_waiting` / `display_video` / `link_pr` / `session_job` 都是 0 次。切到 Rust 栈后 Claude 会话只剩中枢按首条 prompt 截出的标题——列表里看不出对话在做什么。

**能力面（中枢，`berry-hub/src/session_tools.rs`）**：普通会话的 prompt 多带 `PromptSession.tools = {toolToken, titlePerTurn}`（schema 已更新）。
- `toolToken` 是 `auth_tokens` 里 subject kind `session` 的一枚令牌，scope **`session-tools`**（与 bot 的 `bot-tools` 分开）：它只开**一条**路由——`PUT /api/v1/sessions/{id}/title`。其它所有入口（REST、client WS、terminal WS）见到这个 scope 一律 403 `session_tools_only`，等同没带凭证（`auth::refuse_session_tools`：默认拒绝）。与 bot 的令牌一样 7 天、在用就沿用、换新时旧的作废、会话归档即失效（`bots::tool_token`，缓存按 scope + 会话分开：不再当 bot 主聊的会话不会被交回当 bot 时的令牌）。
- 哪些会话拿：agent 是 `claude` 的普通会话（Claude 自己没有标题）。codex / pi / ACP 系自己把标题交上来（`session.title.changed`）；bot 主聊的标题是 bot 的名字、主人锁定，不拿（它的令牌在 `bot` 里）。老 hub 不带这个字段、老 runner 忽略它——两端分头升级兼容。
- `titlePerTurn` 来自中枢配置 `BERRY_HUB_AUTO_TITLE_PER_TURN`（默认**开**，与旧中枢当时的设置一致；`0/false/off/no` 关）：开 = 每轮结束前改写标题；关 = 只在目标明显变化时改一次。

**路由** `PUT /api/v1/sessions/{id}/title` body `{title}` → 200 `{title, locked, changed}`：
- 谁能调：主人（任意自己的会话）；带会话令牌的会话**只能改自己**（别的 → 403 `not_your_session`；bot 的 `bot-tools` 令牌同理）。
- 规则就是旧工具的那套，且在库里**一个事务**里成立（`Store::append_agent_rename`）：标题被用户改过（`title_locked`）→ 409 `title_locked`，**什么都不写**——「锁定正好在路上」也不会留下一条说错标题的事件；要的标题已是现在的 → `changed:false`，不写；否则追加并广播 `session.title.changed`（source `hub`，与 agent 自己交上来的标题同一条路），行由 store 在追加时应用。改名**不是**加锁：下一次 agent 的改名、用户的改名照常生效。空/空白、超过 200 字符 → 400 `invalid_title`。
- 旧壳不用改：它已经处理 `session.title.changed`。

**runner**（`berry-runner/src/tool_guidance.rs`、`tool_transport.rs`、`adapters/*`，`2.2-W3-01` 起无 MCP bridge）：
- `change_title` 与全部工具统一走 `berry` CLI：`berry session title "<title>"`（等价 `berry call change_title --args '{"title":"..."}'`）经回合内 `BERRY_TOOL_SOCK` 到达中枢 `/api/v1/tools/call` → `PUT …/title`（MCP 网关同一实现）。工具描述与指引来自单一 `berry-tools`（`CHANGE_TITLE` / `CHANGE_TITLE_PER_TURN`、`title_steer`），按中枢下发的 `titlePerTurn` 选。
- 四家 Adapter 统一注入 `berry` CLI 系统引导：Claude 用 `--append-system-prompt`（操作者自己的 `--system-prompt` / `--append-system-prompt` 优先，runner 不再追加）并加 `--allowedTools Bash(berry:*)`（改名等工具免 Claude 侧再确认，审批仍由中枢守）；Codex 写入 `turn/start.developerInstructions`；ACP 在首轮 `session/prompt` 文本前置引导（`session/new|resume` 的 `mcpServers` 为空数组）；Pi 的 extension 在 `before_agent_start` 追加引导并保留自己的 `berry_change_title` 原生工具。没有 `tools`（老 hub、非 Claude、bot 主聊）→ 无引导、无 token；dsh 自己交标题的路径不变。

**测试**：`berry-hub/tests/session_tools.rs`（prompt 带令牌、scope 记录、别的路由 403、改名 / 同题不写 / 锁定 409 / 释放 / 主人改名 / 空与超长 400 / 归档 401）、`berry-runner/tests/claude_session_tools.rs` 与 `tests/cli_guidance.rs`（四端 CLI 引导、无 MCP 配置/令牌、操作者覆盖、无工具不变）、两边的单元测试。

## 27. 子代理实时流（2026-12-29，runner + 中枢投影 + 协议 + 旧壳桥接，无迁移）

**背景**：DSH 的子代理在同一个进程里跑自己的会话并发出自己的 `agent/assistant-stream`。旧实现只把子代理的文本截成 500 字符、每 8 秒一条的 `subagent-progress` notice 塞进父会话（且旧壳桥接不读 `progress`，页面上其实看不到）；`subagent-snapshot` 按父会话 `sessionId` 送还会被桥接按「不是这个 ACP 会话」400 拒掉。子代理完全不出现在对话里，直到结束给一句结果。

**协议（`SubagentRecord`）**：新增可选字段 `liveText` / `liveReasoning`（camelCase，schema 已更新）——子代理运行中的累计回答文本与推理，语义与主会话的 live stream 相同。终态（`completed` / `failed` / `cancelled`）不再带这两个字段，文本落在 `result`。合并规则收成 `SubagentRecord::merge_from(incoming, impliedStatus)` 一处（`berry-protocol`）：后来事件说到的可选字段覆盖，没带（`None`）的保持旧值；此前中枢投影与客户端状态机各有一份手写的字段白名单，只认识少数几个字段，其余（`progress` / `mode` / `startedAt` / `completedAt` / `provenance` / `confidence` / `name` / `stopReason` / `structured` / `elapsedMs` / `toolCallId` / `childThreadId` / `nativeTaskRef` / `reasoningEffort` / `agentPath`）在 `subagent.updated` 后都会丢；新字段也一并由这一处合并。终态合并时清掉 live 字段。

**DSH streamer 桥**（`dsh_bridges/streamer.mjs` + `dsh_bridges.rs`）：
- 插件把 `subagent/catalog` / `tool-workflow/agent-start` 里的 `childId` 与其父会话记下来；子会话的 `agent/assistant-stream` 帧不再只发稀疏 notice，而是按主会话同样的规则节流、发新的帧类型 `subagent-snapshot`：`{type:"subagent-snapshot", sessionId:<父会话>, childId:<子会话>, attemptId, text?, reasoning?}`（累计文本；父会话 `sessionId` 走既有桥接鉴权，所以不再被拒；子会话标识只作元数据）。队列尾部的同 key 快照合并；每字段上限 `SUBAGENT_SNAPSHOT_MAX = 64K` UTF-16 单元（与插件的 `SUBAGENT_MAX_CHARS` 一致），小于父会话的 256K——子代理 live 字段要随记录进投影。
- 子会话 `end`：先发最后一帧快照，再发 `subagent-end` notice（同前）。
- 解析：`StreamEvent::SubagentSnapshot { session_id, child_id, attempt_id, reasoning, text }`；`session_id()` 仍返回父会话。

**runner**（`subagent.rs`、`acp.rs`）：`StreamEvent::SubagentSnapshot` → `SubagentState::update_live(child_id, text, reasoning)`，只在该子代理仍在跑时把累计值写入 `SubagentRecord.liveText/liveReasoning`，有变化才发 `subagent.updated`。`SubagentState` 记 `terminal` 集合：已结束的子代理不会被迟到的快照重新打开（重复 `subagent-end` 也不会重新 `started`）。DSH 子代理记录的首次建档收成 `AcpTurnState::start_dsh_subagent`（catalog 缺失时由 progress/snapshot/end 补建，带驱动/会话/时间等共同字段）。结束时 `finish_by_id` 优先把 live 文本作为 `result`（比 notice 里 2K 上限的尾部更完整），再清 live 字段；回合结束 `flush` 把未完成的 live 文本保留进 `result` 并取消。

**旧壳桥接**（`web/src/core-bridge/events.ts`）：运行中的子代理若带 `liveText` / `liveReasoning`，另发稳定 id 的合成消息 `subagent:<agentId>:live` / `:thinking`，内容是 `agent-run-trace`（旧壳在 `CodexAgent` 卡片里按子对话文本/推理块渲染）；每次更新原地替换（`emitSyntheticMessage` 指纹去重），终态时 `message-cancelled` 撤掉这两行（全文转到卡片的 `result`）。`agent-run-update` 的 `activity` 带 live 文本最后一行，卡片标题行能看到在写什么。快照重放（`syncHistoricalSynthetic`）对运行中的子代理同样补这两行。

**测试**：`dsh_bridges` 单测（`subagent-snapshot` 解析、64K 上限）、`acp_polish` / `subagent` 相关 runner 测试（live 更新/终态清 live/终态后迟到快照不重开）、`berry-protocol` 与 store projection / client-core 的 `merge_from` 字段合并（`progress` 等不再被丢）、旧壳 `events.test.ts`（live 行替换与终态取消）。

## 28. 重连时保活暖进程的后台任务（2026-12-29，runner + 中枢，无迁移）

**背景**：DSH 暖进程把后台 job 跨回合保留在 `BackgroundState`（`carry_running`），回合结束后 job 仍在跑。但 `runner.hello` 只报 `activeTurns`，中枢在重连时用「有活跃回合的会话」当后台任务存活名单（`mark_runner_background_lost`），于是没有活跃回合、却有暖进程 job 在跑的会话被误判为 `background.lost`——job 明明还活着。

**协议**：`RunnerHello` 新增可选字段 `backgroundSessions: string[]`（`#[serde(default, skip_serializing_if = "Option::is_none")]`；schema 已更新）——该 runner 上仍有活后台任务的会话 id（尤其暖进程跨回合的）。新 runner 恒发（空数组合法）；旧 runner 不发，旧 hub 忽略未知字段。`activeTurns` 的语义不变（只决定回合是否仍在跑/等 10 s 收尾）。

**runner**：`AgentAdapter` 加默认空实现的 `background_sessions()`；`AcpAdapter` 遍历暖进程表，`AcpTurnState.background.has_live()`（`BackgroundState` 新增，含 running/monitoring/waiting/blocked/unknown）为真的会话 id 返回；`AgentRegistry::background_sessions()` 汇总去重排序；`ws.rs` 构造 hello 时带上（总是 `Some`）。

**中枢**（`ws_runner.rs`、`state.rs`）：hello 时 `alive` 仍只来自 `activeTurns`（用于 `end_turns_the_runner_no_longer_runs`、10 s 收尾定时器）；`background_alive = alive ∪ backgroundSessions`，`mark_runner_background_lost` 用 `background_alive`：直接路径（无 spoolDrained/旧 runner）在 hello 时判定，spoolDrained 新路径存进 `PendingSpoolDrain.background_alive`，在 `runner.spool_drained` 时判定。断连路径不变（`keeps_turns` 为真先不判，等下一次 hello；否者全部 `runner_offline`）。

**测试**：`berry-hub/tests/modes_goal_plan_projection.rs` 新增 `a_warm_runners_background_task_survives_a_reconnect_its_hello_names`（hello 带 `backgroundSessions:[sid]` 而 `activeTurns:[]` → 任务仍活；再次 hello 不带 → `background.lost{reason:"runner_reconnected"}`）；原有「保回合者 hello 前不判、无回合则丢」用例照旧通过（8/8）。runner `spool_reconnect` 6/6（断言 hello 带 `backgroundSessions` 数组）、`background` 单测 10/10；hub `prompt_taken` 11/11；`cargo fmt --check` 过。

### 27.1 子代理工具卡（2026-12-29，同 §27 收尾）

DSH 子会话的 `tool/call` / `tool/result` 事件由 streamer 插件转发为 `subagent-tool` / `subagent-tool-result`（`sessionId` 仍是父会话、`childId` 为子会话，`input` 解析自 `arguments` 并限 8 KB，`output` 限 8K UTF-16 单元）。runner 把它们落成主会话的 `ToolCallRecord`：`agentId = childId`、`callId = "subagent:<childId>:<callId>"`（避免和父会话调用撞号）、`nativeCallId` 保留原值；`ToolStarted` / `ToolCompleted|Failed` 照常发出，中枢投影与客户端按现有 `ToolCallRecord.agentId` 合并规则处理（无新字段/迁移）。旧壳桥接看到带 `agentId` 的工具记录时，不发顶层工具卡，而是发 `agent-run-trace` 的 `tool-call` / `tool-call-result` 行（稳定 id `subagent:<agentId>:tool:<callId>` / `:tool-result:<callId>`），归到该子代理的 `CodexAgent` 卡片 trace 里；快照重放同样路由。

## 29. 工具目录与 `berry` CLI 快捷子命令（2.2-W2-01，MCP 网关 + Runner + CLI）

**单一工具源**：`berry-tools` 的 26 项 `ToolSpec`（15 Hub + 11 Local）是 MCP 网关、`/api/v1/tools/{call,catalog}`、Runner `ToolTransport` 与 `berry` CLI 的唯一 Schema/描述/能力/审批/路由真源；`GET /api/v1/tools/catalog` 按调用者 `SessionKind` 与 `CapabilitySet` 裁剪并给出 `executionSite`/`approval`/`inputSchema`/`localAlias`/`scopedRoute`。审批在 `/api/v1/tools/call` 是两阶段的：未批准的 `Prompt`/`HubEnforcedPrompt` 工具先答 202 `{status:"pending_approval", approvalId, sessionId, argsSha256}`，人类令牌调 `POST /api/v1/mcp/approvals` 绑定 `(sessionId, toolName, argsSha256?)` 后，带同一 `args` 重试才执行（参数被换则继续 202）；MCP 直接调用未批准答 `-32004 approval_required`。agent 工具令牌（`session-tools`/`bot-tools`/`worker-tools`）不能自批，也不能进人类路由、WS/PTY。

**写工具契约**：
- `bot_task`（`action`: `add|list|pause|resume|delete`）：只接受 BotHome 会话的 `bot-tools` 令牌（其它会话 403 或 `permission_denied`），经 `mcp_tasks::execute_task_tool(..., allow_run_now=false)` 落 `session_tasks`；`add` 与 `every`（重复/队列）或 `at`（一次性）二选一。
- `bot_item`（`action`: `add|list|show|set|ask|comment|done`）：只接受 BotHome 的 `bot-tools` 令牌；`add` 写台账（`actor:"bot"`），`show` 读条目与流水，`set`/`done` 改状态/细节/worker/snooze，`comment` 记评论，`ask` 把条目置 `needs_you` 并保存问题（`options` 里 schema 的字符串数组或 `{label}` 对象都归一成 `{label}`）。
- `spawn_peer`：`ordinary` 需 `HubEnforcedPrompt` 审批；新会话继承父会话 namespace/machine/cwd/agent（`machine` 若显式指定且属于别的 namespace → `machine_namespace_mismatch`），`name` 写入会话标题并广播 `session.title.changed`，第一条消息**必须**非空并经 `dispatch_prompt_in` 派发到机器 runner（`hub.command.prompt`）；返回 `{sessionId, name, commandId, state}`。

**`machine_local_read`**（`kind`: `directory|files|git_diff`，可选 `sessionIdPrefix`/`path`/`query`/`limit`/`staged`）：Hub 侧只认 `bound session identity` 或 `sessionIdPrefix` 在调用者 namespace 内唯一解析出的会话（完整 id 优先，其次唯一非归档前缀；歧义 `ambiguous_prefix`、不可见/不存在 `session_not_found`），确认会话机器可访问后经 `hub.local` 安全通道读取：`directory` → `listDirectory`（缺省会话 `cwd`）；`files` 带 `path` → `readFile`，不带 `path` → `searchFiles`；`git_diff` 带 `path` → `gitDiffFile`（`staged` 透传），不带 `path` → `gitDiffNumstat`。返回 `structuredContent` 为 `{machineId, sessionId, kind, ...}`（目录带 `path`/`entries`，文件带 `path`/`file` 或 `paths`/`files`，diff 带 `git` 与 `diff`/`output` 别名）；`sessionIdPrefix` 越 namespace → `session_not_found`，无机器 `machine_unbound`，离线 `runner_unavailable`，旧 runner `method_not_found`。机器侧 W0-09 凭据黑名单对目录列表、文件搜索、读文件与 git 全部生效，凭据读取 `permission_denied` 且 hub 不回传内容。

**`berry` CLI 快捷子命令**（`berry-cli`，经 `BERRY_TOOL_SOCK` 或 `--hub --token`；退出码 `0` ok / `2` pending_approval / `3` 403 / `1` 其它）：
- 新增 `berry bot-item`（别名 `bot_item`）：`--action list|show|add|set|done|ask|comment`、`--item-id/--item`、`--title`、`--detail`、`--status`、`--ask '<json>'`、`--text`、`--worker-session-id`、`--snooze-until <ms>`、`--all`；
- 新增 `berry bot-task`（别名 `bot_task`）：`--action list|add|pause|resume|delete`、`--task-id/--task`、`--text`、`--prompt <text>`（可重复）、`--every`、`--at`、`--start-at`、`--max-runs`；
- 新增 `berry machine-local-read`（别名 `machine_local_read`/`local-read`）：位置参数或 `--kind directory|files|git_diff`、`--path`、`--session-id-prefix/--session`、`--session-id`（tools/call 顶层 sessionId）、`--query`、`--limit`、`--staged`；
- 既有快捷子命令：`berry peer list|inspect|ping|spawn`、`berry notify`、`berry session title|jobs`、`berry tasks`、`berry goal`、`berry skill list|lookup`、`berry ask`、`berry display-image`、`berry send-file`、`berry file put|get|ls`、`berry find`、`berry grep`、`berry search`、`berry machines`；仍可用 `berry catalog` 与 `berry call <tool> --args '<json>'` 调任意工具（含 `answer_peer` 等）。所有快捷子命令的字段与 `berry-tools` schema 对齐，`--help` 列出别名与参数。

**测试**：`berry-hub/tests/machine_local_read.rs`（directory/files/git_diff 经 `hub.local`、审批、目录/文件/搜索/git 凭据拒绝、prefix 跨 namespace/歧义/同名、离线/旧 runner/machine_unbound/invalid_kind）、`berry-hub/tests/mcp_write_tools.rs`（BotHome `bot_item`/`bot_task` 全动作 + `spawn_peer` 审批后真实派发首消息、普通令牌 403）、`berry-cli` 单测（三组快捷子命令与别名/帮助、工具名对齐）、Runner `local.rs` 单测（W0-09 凭据黑名单对 listDirectory/searchFiles/gitDiffFile）。
