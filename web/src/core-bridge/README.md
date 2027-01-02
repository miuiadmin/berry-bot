# `web/src/core-bridge` — 旧 Web → Rust Berry Core (wasm) 桥接（W1 + W1.5 接线 + W1.6 实时事件/工具卡/终端）

> 状态：**W1.6 已落代码（实时事件完整性、工具卡/消息历史、终端 `/ws/v1/terminal` 接入、snapshot 原子落座）**；feature flag 默认 `old`，旧链路零破坏。W1.5-C 真烟测与 Gaps 12 的 hub 跨会话消息 id 阻断缺陷沿用其记录（另见 hub migration `0011_messages_session_scoped_pk`）。
>
> **2027-01-02（2.2-W2-03 / W3-02 退场切片）**：原生核心不在 `core-bridge` 里了 —— 模式/地址解析、`/api/v1` REST 与 stream-ticket 传输、Rust wasm core 加载器、`/ws/v1/terminal` 原生终端、多标签存储协调与旧存储回收已迁到 **`web/src/core/`**（`mode.ts`、`transport.ts`、`wasm.ts`、`terminal.ts`、`multiTabSync.ts`、`clientStorage.ts`，生产代码 ≤ 2K LOC，且不得反向依赖本目录，门禁 `no-core-depends-on-bridge`）。Web Push（`/api/v1/push*`）、Bots（`/api/v1/bots*`）与模型目录（`/api/v1/model-catalog*`）的 31 条旧 RouteDef 已从桥中删除，核心模式由 `ApiClient` 直连原生 `/api/v1` REST；`web-parity-baseline` 只剩 102 条待迁旧路由。
> 设计依据：`/Users/murongcheng/code/test/文档/技术调研/Berry-旧Web改造-W1桥接设计.md`（§2 config/auth、§3 数据分流点、§5 实时/SSE/重连、§6 W1 第一片 + W1.5 接线）。
> 协议真源：`rust/docs/protocol-v1.md`、`rust/crates/berry-hub/src/*`、`rust/crates/berry-client-core/src/*`、`rust/crates/berry-client-wasm/pkg/*.d.ts`。
> 投影契约（K1-3）：[`PROJECTION_CONTRACT.md`](./PROJECTION_CONTRACT.md) — 每个旧壳字段对应哪个协议字段 / 测试；桥接不得自行近似协议字段（lint：`scripts/check-pitfalls.ts` 的 `no-bridge-protocol-approximation`）。

> **W1.5-C 小修（真实烟测驱动，仅 `core-bridge/**`）**：① `projections.ts`：hub 把 user prompt 存成 `id === localId` 且 `invokedAt: null` → 旧窗口当成「乐观/等待 pickup」行（渲染在底部 pending 区并报「正在核实这条消息是否已执行」、顺序错乱）→ `dispatched/sent` 的 user 行投影为已结算行（置 `invokedAt=createdAt`，`id===localId` 时去掉 `localId`；`cancelled`→`failed`）。② `events.ts` 新增 `publishBridgeEvent` / `CoreEventHub.publish`：门面为**直接 dispatch** 的 prompt 合成 `messages-consumed`（真实 hub 只对排队 prompt 发 `prompt.consumed`）→ 发送后用户气泡立刻进入时间线。③ `facade.ts`：`POST /api/sessions/:id/effort` 与 `GET /api/voice/backend` 改为安全 no-op（此前开任何会话都因自动补最高 effort 而弹「更改尚未确认」501 toast / console error）。

## 开关与启用方式

- 模式优先级（`config.ts`）：`?core=rust|on|old|off`（写入本标签页 `sessionStorage['berry_core_mode']`）> `sessionStorage['berry_core_mode']` > `VITE_BERRY_CORE_MODE` > `localStorage['berry_core_mode']` > 默认 `old`。
- Hub 基址：`?coreHub=<http(s) origin>` > `VITE_CORE_HUB_URL` > `localStorage['berry_core_hub_url']` > `window.location.origin`（只保留 origin，拒绝 `javascript:`/带 userinfo）。
- 其他：`?coreNamespace=all` 取消 `?namespace=` 过滤；`?coreTransport=sse` 记录偏好（SSE 退化未实现）；`?coreDiagnostics=1` 只存开关，不打 token。
- 启用：`?core=rust`（或 `VITE_BERRY_CORE_MODE=rust` / `localStorage.berry_core_mode='rust'`）。**`old` 模式下不动态 import 桥接/events/facade，wasm 不下载**；`client.ts` 只在 flag 判定后走旧 fetch（同步时序不变）。
- 存储键与旧键物理隔离：`berry_core_mode`、`berry_core_access_token::<origin>`、`berry_core_auth_kind::<origin>`、`berry_core_user`、`berry_core_hub_url`；不写旧 `berry_access_token::*` / `berry_hub_url` / passkey 键（失败迁移探测时仅在旧键与输入 token 相同的情况下清掉旧键）。

## 模块

| 文件 | 阶段 | 职责 |
|---|---|---|
| `index.ts` / `transport.ts` / `projections.ts` / `wasm.ts` | W1 | 既有骨架：懒加载 wasm、REST/WS 传输、快照固定顺序、重同步、纯投影。W1.5 增补：`onBerryEvent`（live `hub.event` 原始载荷订阅，仅实时帧，不含快照 recentEvents）、`sendPrompt` 可选 `attachments/commandId` + `appendLocalUserMessage` 乐观行、`rememberSessionDto/patchSessionDto/cachedSessionDtos`；`CoreHandle` 类型补上 wasm 新导出（可选）。**W1.6**：`loadSnapshot` 优先走 wasm 原子导出 `applyRemoteSnapshotJson(sessionId, snapshotJson)`（一次 reset+recentEvents+state+title/cursor；无该导出才回落旧三步）；新增 `toolTimings(sessionId)` 记录 `tool.*` 首末事件时间；`projections.ts` 增补 `projectToolCallMessage/projectToolResultMessage/projectToolMessages`、`projectThreadGoal`、legacy raw 三家族角色/信封归一化、`projectMessages` 稳定排序。 |
| `config.ts` | W1.5 | flag/URL/env/storage 解析、origin 规范化、存储键常量。 |
| `auth.ts` | W1.5 | `parseLegacyAccessToken`（定义在 `web/src/lib/authConnection.ts` 并重导出）、`CoreAuth`（`/api/v1/auth/me` 探测静态/用户 token、`POST /api/v1/auth/login`、logout、core 键存取、旧键迁移探测/清理）、`fnv1a32`、`projectAuthUser`、`namespaceFilterForToken`。`{initData}`/`{passkeySession}` → 501 `core_auth_unsupported`。 |
| `events.ts` | W1.5 + W1.6 | `CoreEventHub`：live BerryEvent → 旧 `SyncEvent`。W1.6 增补：`goal.command/goal.updated/goal.cleared` → 旧 `thread-goal-updated/cleared` 事件行；`error.*` 折叠为单一 `error:current` 行（occurred→retry→resolved 删除）；`context.compaction.*` → `compact-summary`/error；`usage.updated` → codex `token_count`（喂旧 latestUsage）、`usage.rate_limit` → `limit-reached/warning`、`usage.round_summary` → `turn-summary`；`subagent.*` → `agent-run-start/update`；`workflow.*` → 文本事件行 + `workflow.removed` 删除；`artifact.image/diff` → 文本事件行；`notice` → `toast`（global 订阅也会转发 `toast`）；`session.settings.changed` → 白名单 patch；`background.attention` → patch + toast；`tool.*` → 旧 `tool_use`/`tool_result` 行（稳定 id `tool-call:<callId>`/`tool-result:<callId>`，call 不变时去重、result 在终态出现）；`markOpen`/`snapshot_applied` 从 `SessionView.tools/goal/errors/compactions/images/subagents/workflows/usage/rateLimit` 重放历史合成行（resync 先 `messages-invalidated`）；`turn.ended` 结算未关闭 stream；同 `epoch+seq+type` 事件去重、settled 后迟到 delta 丢弃；`diagnostics.noopEventTypes` 记录有意静默的已知事件。 |
| `facade.ts` | W1.5 | `CoreFacade`：rust 模式单例 bridge（`ensureBridge`）、`authenticate`、旧 REST 路由表（P0）与 `501 core_route_unmapped` 计数；W1.5-C：直接 dispatch 的 `POST /messages` 成功后合成 `messages-consumed`；`GET /api/voice/backend` 为空后端（`POST /sessions/:id/effort` 自 W2.3 起转 hub `/model`，见 `routes-sessions.ts`）；`isRustCoreEnabled`、`activeBridge`、`ensureSingletonBridge`、`dispose`、`toFetchResponse`、`projectHealth/Features/Machine`。 |
| `routes-catalog.ts` | W2.3 | 模型目录（设置页「模型」）：`GET /api/model-catalog`、`/calls?machineId=` 与全部写路由（网关改名/改地址/删除/发现模型、模型增改勾选删、全量/单机重读、探测、忘记机器、确认不可读、关闭目录）→ hub `/api/v1/model-catalog/...` 同名路由，body 原样、应答为 hub 的整份 status（页面据此替换缓存）；hub 的 `broken` 句子映射为页面的 `migration-failed` 并附 `brokenReason`；拒绝（409 `gateway-in-use`/`name-taken`/`model-in-use`、503 runner 未连）原码透传。 |
| `routes-tasks.ts` | 阶段 5（C-06/H-14） | 会话任务（循环/队列任务）不再降级为空表：`GET/POST /api/sessions/:id/tasks`、`GET …/tasks/history?limit=`、`PATCH/DELETE …/tasks/:taskId`、`POST …/tasks/:taskId/run` 原样转 hub `/api/v1/sessions/:id/tasks…`（同名同形状，调度与运行记录都在中枢）；hub 的拒绝原码透传（400 `invalid_request`、409 `prompt_pending`/`session_archived`、404 `task_not_found`）。hub 事件 `session.tasks.changed` → 旧 `session-tasks-changed {sessionId}`（网页据此重取任务与会话列表）；会话上的 `activeTaskCount`/`nextTaskRunAt` 取自 hub 的会话 DTO。 |
| `routes-bots.ts` | G-05 / H-15 | Bots 不再降级为空表：`GET/POST /api/bots`、`GET/PATCH/DELETE /api/bots/:botId`、`GET/POST …/items`、`PATCH …/items/:itemId`、`POST …/items/:itemId/ask|comments`、`GET …/items/:itemId/events`、`GET …/needs-you`、`GET …/workers` 原样转 hub `/api/v1/bots…`（契约就是 `shared/src/bots.ts`，字段一一对应）；hub 的拒绝以旧 Web 的错误体回来（`{code, error, message}`）。hub 通知 `hub.bots.changed`（随列表范围订阅）→ 旧 `bots-changed {botId}` 与 `bot-items-changed {botId, sessionId, itemId?}`。 |
| `terminal.ts` | W1.6 | 新协议终端轻客户端：`GET /ws/v1/terminal?sessionId=&ticket=`（Bearer 换取 30s 单次 stream ticket），`terminal.open/input/resize/close` ↔ `terminal.opened/output/exit/error`；输入 UTF-8→base64、输出 base64→UTF-8（`TextDecoder` streaming，跨帧多字节安全）；服务端生成 `terminalId`（旧 hook 传的 id 仅示意）；指数退避重连（1000ms×2→30s，1000 次上限）、隐藏暂停/恢复、token 更新、`close()` 发 `terminal.close`；无 scrollback/reattach，重连打开新 PTY。 |
| `__fixtures__/test-doubles.ts` + `__fixtures__/protocol-events.ts` + `*.test.ts(x)` | W1/W1.5/W1.6 | 注入 fake core/fetch/WS；不加载真 wasm、不触网。W1.6 fixture 覆盖新协议 `message.settled`/stream delta/工具调用（tool.started/updated/completed/failed 与 message 内容块）、legacy 三家族 raw 形状（output/codex/event）、扩展事件（goal/error/compaction/usage/subagent/workflow/artifact/notice/settings/background）。 |

## 旧 Web 数据层接线（仅允许的 choke points）

- `web/src/api/client.ts`：
  - `ApiClientOptions.legacyTransport` + 模块级 `setDefaultLegacyTransport`；
  - `request()` 在旧 fetch 前同步判定 transport（`old` 模式无 await、行为不变），命中则把旧 method/path/body/token/signal/timeoutMs 交给 `handleLegacy`，再按旧错误体/401 refresh/AbortTimeout 规则解析；
  - `authenticate()` 在 transport 存在时转调 `transport.authenticate`，错误包成 `ApiError`（`useAuth` 的 rejected/transient 分类不变）。
- `web/src/lib/authConnection.ts`：新增纯函数 `parseLegacyAccessToken` / `legacyAccessTokenToBearer`（旧 `CLI_API_TOKEN[:namespace]` → Bearer base token），旧导出与文案不变。
- `web/src/hooks/useSSE.ts`：`coreModeEnabled` 时主 effect 不再建 `EventSource`，动态 import `facade` + `events`，通过 `subscribeCoreEvents` 把旧 `SyncEvent` 喂进同一个 `handleSyncEvent` 管线（流式窗口/React Query cache 修补/onConnect/onDisconnect 逻辑不变）；旧模式代码路径零改动。
- `App.tsx`、`useAuth.ts`、`useAuthSource.ts`、`useServerUrl.ts`、`vite.config.ts` 均未改（见 gaps）；两个终端 hook 仅加了 TODO 注释，逻辑未改。

## P0 路由表（`facade.ts`）

已桥接到 Rust hub `/api/v1/*`：
- 读：`GET /health`、`GET /api/features`、`GET /api/bootstrap`（sessions+machines+features 组合，不宣告 `clientCapabilities`）、`GET /api/sessions`（`limit=500&archived=all` + namespace）、`GET /api/sessions/:id`（详情 + 无 view 时加载 snapshot）、`GET /api/sessions/:id/messages`（latest/before 合成旧 `page`，`limit+1` 判 `hasMore`）、`GET /api/machines`。
- 写：`POST /api/sessions/:id/messages` → `/prompt`（text/localId/attachments；scheduledAt 400；`state:'dispatched'` 时合成 `messages-consumed`）、`DELETE /messages/:mid`（队列 cancel）、`POST /messages/:mid/steer`、`POST /messages/queued-state`（queue + view prompts 对账）、`POST /abort` → `/cancel`、`POST /force-stop` → `/cancel`（返回 `outcome:'aborted'`）、`POST /resume`（no-op）、`POST /sessions/:id/effort` 与 `/model-reasoning-effort`（W2.3：→ `POST /api/v1/sessions/:id/model` `{effort}`，模型不变）、`POST /sessions/:id/model`（W2.3：→ 同一 hub 路由，`{model, effort?}` 原样——字符串/`{provider,modelId}`/null；hub 对该机器用不了的模型答 409 `model_unavailable`，桥接把 `reasonCode` 原样放进旧错误体）、`GET /api/(machines|sessions)/:id/(claude|dsh)-models`（W2.3：带 `machine`/`session` 问 hub，行上透传 `sourceId/sourceName/available/unavailableReason/isCurrent`；dsh 会话列表给 `currentModelId/effortOptions/currentEffortId`）、模型目录全部路由（见 `routes-catalog.ts`）、`GET /api/voice/backend`（W1.5-C：`{backend:null, backends:[]}`）、`POST /permissions/:rid/approve|deny`（ACP optionId 选择 + answers→`/questions`）、`PUT /read-state`（read→`/read` 夹到 lastSeq；unread 计数 no-op）、`PATCH /sessions/:id`（rename）、`PATCH /sessions/:id/summary`、`PUT /sessions/:id/pin`、`POST /sessions/:id/archive`、`DELETE /sessions/:id`（遇 409 `session_not_archived` 自动先 archive）、`POST /api/visibility`（→ 桥接连接上的 `client.visibility{visible}`：中枢据此决定是否发 Web Push）、Web Push 三条路由（`GET /api/push/vapid-public-key` → `GET /api/v1/push/key`；`POST` / `DELETE /api/push/subscribe` → `PUT` / `DELETE /api/v1/push/subscriptions`，见 `routes-push.ts`；未配 VAPID 的中枢答 404 `push_not_configured`，页面照旧显示不可用）。
- 未覆盖一律 `501 {code:'core_route_unmapped', error, message}` + `facade.diagnostics.unmappedLegacyRoutes` 计数；**rust 模式下不回落旧 hub**。

## 运行测试 / 校验

```sh
cd /Users/murongcheng/code/berry-bot/web
npx vitest run src/core-bridge                      # 10 files / 188 tests，纯 fakes（W1.5-C 后）
bun run typecheck                                   # tsc --noEmit
./node_modules/.bin/vite build --outDir /tmp/berry-w15-build --emptyOutDir   # 验证后删除；不写 web/dist
npx vitest run src/api src/hooks/useSSE.test.ts src/hooks/useSSE.telemetry.test.ts \
  src/hooks/useAuth.test.tsx src/hooks/useAuthSource.test.ts src/components/LoginPrompt.test.tsx \
  src/components/LoginPrompt.reconnect.test.tsx src/lib/authConnection.test.ts \
  src/lib/appSseSubscriptions.test.ts src/lib/globalSseLeader.test.ts src/lib/sseResync.test.ts
```

构建产物：`facade-*.js` 独立 chunk；`berry_client_wasm*.js` + 2.38MB `.wasm` 独立 asset（old 模式不下载）；入口 chunk 只含 `config.ts` 的 flag 判定。

## 已知限制 / Gaps（W1.5 如实记录，不夸大）

1. **dev 同源代理未接**：`vite.config.ts` 不在本次允许改动清单。`?core=rust` 默认 `hubOrigin=window.location.origin`；dev 下需要另加 `/api/v1`、`/ws/v1`（ws:true）、`/health` 代理到 `127.0.0.1:8787`（放在 `/api` 之前），或用同源反代。新 hub 无 CORS 头，`?coreHub=` 跨源在浏览器会被 CORS 拦。**W1.5-C 真实烟测用 `/tmp` 里的临时同源反代（静态 dist + `/api/`、`/ws/`、`/health` 转发到 8787）绕过；仓库内未改 `vite.config.ts`。**
2. **认证面**：静态 token 与已签发 user token 贴入可用；`LoginPrompt` 无账号登录表单（W2b）；`{initData}`/`{passkeySession}` 返回 501；账号 user token 无 refresh token，过期需重贴；`useAuthSource` 未改 → 登出只清旧键、不清 `berry_core_*` 键；`persistAuthHint` 因 opaque token `expMs=null` 不写离线 auth hint（R-12/G-14），且 `tok:ns` 的离线缓存 scope 落入 `default`（`useAuth`/`offlineCache` 不在允许文件）。**W1.5-C 实测**：登录后 token 同时落在 `berry_core_access_token::<origin>`（CoreAuth 写）与旧的 `berry_access_token::<origin>`（旧 `useAuthSource` 写，原有行为）；console/DOM 无 token 泄漏。WS/终端先用 Bearer 换取 30s 单次 `stream-ticket` 再以 `?ticket=` 连接（2.2-W0-02；网络面板不再出现长期 token）。
3. **终端（W1.6 已接）**：`useTerminalSocket.ts` 在 `?core=rust` 下改走 `core-bridge/terminal.ts` 的 `/ws/v1/terminal`（`terminal.open/input/resize/close` ↔ `opened/output/exit/error`；输入 base64、输出 UTF-8 decode；服务端生成 terminalId；重连打开新 PTY、无 scrollback/reattach；隐藏暂停/可见恢复、token 更新、401 走 `onAuthError` 重连）。`useAgentTerminalSocket.ts` 在 core 模式下**不连旧 Socket.IO / 也不连 hub**：`connect()` 返回 `{status:'error', error:'Agent terminal is unavailable in Rust core mode.'}`，其余操作 no-op（Rust hub 无 agent-PTY attach 通道，G-11，W3）。旧分支在无 flag 时零改动。未做真实浏览器终端 echo（仅 fake WS + hook 单测）。
4. **未映射 P1/P2**：tasks、slash commands、skills、scratchlist、files/upload、bots、maintenance、passkey、bind、commands 合约、`getMessageContext`、`prefetchReconcileManifest`/`checkSessions`、model-error、`service-tier` 等 → 501 错误；rust 模式下这些入口会显示错误或空态，可能伴随一次性 console error（不崩溃）。W1.5-C 真实烟测打开会话时实测只剩 `GET /api/voice/backend` 与 `POST /sessions/:id/effort` 两个 501，**已分别改为空后端与 no-op**；`/api/bots` 仍 501 → 侧栏「机器人列表没能加载出来」红字（可重试，不阻塞会话）。另有绕过 `request()` 的直连 fetch 点（session export、uploadFile/chunked upload、generated image blob、passkey、voice 转写、`/api/bind`）未接 hook，仍打旧基址/W2。
5. **列表/未读语义**：未打开会话的 `active/thinking/pending/background/todos` 默认值；`lastUserMessageAt=updatedAt` 近似（列表排序/红点仅在打开过或全局 diff 后更准）；无 `manualUnread`；pin 只有布尔；attachedJob/sessionTasks 恒空（R-01/R-02/G-01/G-12/G-13）。
6. **消息分页/顺序**：hub 只有 `limit`/`before`（G-03/R-03）。`beforeSeq` 正常翻页；仅 `beforeAt` 无法映射 → 返回空 before 页停住翻页；`after*` catch-up 退回 latest 页（旧窗口按权威尾部刷新，`diagnostics.messagesAfterFallback` 计数）；`withRowHashes/epoch/rowHashes` 忽略（无 fingerprint，旧窗口按老 hub 路径处理）；**hub 的 user prompt 用高位 seq 带（1M + now%1G）、assistant 用事件 seq（从 1 起），`list_messages` 按 seq DESC 取页 → 会话超过 limit 条时最新页可能只含 user 行、assistant 历史被漏掉**（W2-2）；用户消息 `invokedAt` 恒为 null（hub 不写），W1.5-C 在 `projectMessageRow` 对 `dispatched/sent` 用 `createdAt` 补 `invokedAt` 以适配旧时间线（仅投影层近似，非 hub 真值）。
7. **实时投影（W1.6 已补）**：`goal.*/goal.command`、`error.*`（折叠单槽 `error:current`）、`context.compaction.*`、`usage.*/usage.rate_limit`、`subagent.*`、`workflow.*`、`background.*`、`artifact.image/diff`、`notice`、`session.settings.changed` 均已映射为旧 `message-received` 事件行 / `session-updated` patch / `toast`；工具 `tool.*` 合成旧 `tool_use`/`tool_result` 行，并在 open/resync 时由 `SessionView.tools` 重放。**剩余缺口**：`artifact.image` 已投影为旧 UI 的 generated-image 行（按 imageId 取图；core 模式走 `GET /api/v1/files/{id}/content?inline=1`，见 `client.ts` `fetchGeneratedImageBlob`）；`workflow.*` 为文本事件行而非旧 ToolCard 的 workflow view；`error.*` 全折叠为一个槽位（多个并发 error 只显示最新）；`usage.updated` 借 codex `token_count` 形状喂旧 latestUsage（可能附带 codex roundSummary）；`usage.round_summary` 历史不从 `SessionView.usageRoundSummaries` 重放；`notice` 历史不重放（仅实时 toast）；`subagent`/`workflow`/无事件时间戳的工具历史用 `session.updatedAt` 近似排序；从 `SessionView.tools` 重放的历史工具行与旧导入里**纯 tool_use 的 legacy raw 行**可能同时出现（同一工具卡两次；混合 text+tool_use 的旧行只保留文本、需靠合成补回，暂未做跨来源去重）；reasoning settled 仍只发 `stream-end`；`session.settings.changed` 无新协议 producer（仅容错映射）。
8. **重连/心跳**：固定 15s 合成 heartbeat（无 watchdog 依赖）；WS 自动重连由 bridge 退避；full 重连后走 `resyncSession('reconnect')`（pending→snapshot_applied→`messages-invalidated`→connection-changed resume ok）；global 无 `all` 订阅，靠 15s 列表 diff + App 原有 5/15s useSessions 轮询（R-17/G-15）。旧 `?lastEventId`/SSE 退化（`?coreTransport=sse` 仅记偏好）未实现；token 更换（重贴/刷新）不会原地重建 core bridge（需刷新页面）；`global` 首次连接后若缓存为空，首个 poll 仅作 baseline。
9. **wasm 新导出**：`applyRemoteSnapshotJson`/`setConnectionJson` 已在 `CoreHandle` 类型声明但 `loadSnapshot` 仍走既有 `applyEventJson×N + applySnapshotStateJson` 顺序（保持已有测试与行为）；`appendLocalUserMessage` 在 `sendPrompt` 成功后、且会话已有快照时调用。
10. **Vite 构建 + 真实浏览器烟测**：构建验证过 `facade`/`events`/wasm 各自成 chunk、wasm 不进入口。**W1.5-C 真烟测（headless Chrome + `vite build` 产物 + 临时同源反代 + 127.0.0.1:8787 + 真 wasm + 真实 claude runner）结果**：
    - PASS：`?core=rust` 登录屏 → 贴 token 登录（`/api/v1/auth/me`）→ 会话列表 → 点开 smoke 会话（`/messages` + `/snapshot` + `/ws/v1/client`）→ 旧 composer 发 prompt（`POST /prompt` 202）→ 用户气泡进入时间线 → 约 10s 收到真实 assistant 回复 "42"、顺序正确、无「正在核实」/「正在发送」→ 重载后 user 行仍在时间线且无 pending 提示；打开会话无 501 toast/console error；console/DOM 无 token。
    - PASS（old 零回归）：`?core=old` 与无 flag 都**不加载** facade/events/wasm chunk，登录走旧 `POST /api/auth`，无 `/api/v1/*` 请求，`sessionStorage.berry_core_mode='old'` 或无值。
    - FAIL（**hub/store 缺陷，非 web 修改范围**）：见 Gaps 12。
    - 证据：截图 `/tmp/berry-w15-smoke-shots/{10-list,11-open,12-live-roundtrip,13-reload-history,14-history-sess1}.png`；报告 `/tmp/berry-w15-final-report.json`、`/tmp/berry-w15-final-smoke.out`。
11. **旧 Web 既有布局缺陷（与 W1.5 无关，未改）**：`src/index.css` 用 `div[style*="--sidebar-w"]` 设侧栏宽，但 `router.tsx` 已把 `<nav style={{'--sidebar-w':…}}>` 渲染成 `<nav>` → 1280px 下侧栏 `w-full` 占满、主区宽 0，截图几乎空白。烟测只在浏览器端临时注入 `nav[style*="--sidebar-w"]{width:min(var(--sidebar-w),calc(100vw - 424px))!important}` 绕过，**仓库 CSS/组件未改**；修法应为把选择器扩到 `nav[style*="--sidebar-w"]`（需单独批准）。
12. **★阻断缺陷：hub `messages.id` 跨会话冲突（真实烟测抓出）**：`rust/crates/berry-store/migrations/0001_init.sql:107` `PRIMARY KEY (id)`，而 runner 的 TurnRunner 每会话独立 `turn_counter`（`rust/crates/berry-runner/src/turn.rs:295` 注释即 “for this session”）生成 `turn_1`，assistant 消息 id 固定为 `msg-turn_1`（`claude.rs:879`/`acp.rs:250`）；`berry-store/src/messages.rs:121-125` 的 `INSERT … ON DUPLICATE KEY UPDATE` **无条件覆盖**（不改 `session_id`）。实测：会话 A 首条 assistant 原为 `W15C_SMOKE_OK`，会话 B 首轮（同为 `msg-turn_1`，文本 `42`）结束后，A 的 `msg-turn_1` 变成 `42`、`created_at` 被改，B 的 `/messages` 只剩 user 行（assistant 历史消失）。**任何多会话使用都会互相覆盖 assistant 历史**；须改 PK 为 `(session_id, id)` 或消息 id 按会话加前缀（hub/store/runner 改动，超出本次只改 `web/src/core-bridge/**` 的范围）。
13. **会话可见性/状态投影缺口**：新建未命名、无内容且非 active 的会话被旧侧栏 `isSidebarEmptySessionStub` 隐藏（需先有 title/内容才出现）；`goal/usage/tool cards` 等未映射同 #7。**在线状态**：旧 `active`（header 的在线/离线、composer 是否可发）以中枢在 `SessionDto.availability` 给出的结论为准——`ready` 即在线，`unavailable`（`session_archived` / `no_machine` / `machine_offline` / `agent_unsupported`）即离线，view 里残留的 activeTurn 不再把它顶成在线；中枢未给该字段（旧版中枢）时才退回"有机器 ID 且在在线集合里"的推断。列表轮询的指纹含 `availability`，所以 Runner 上线/掉线会发 `session-updated`。原因码已随 DTO 进来，但旧 UI 组件不改，header 仍只有在线/离线两种显示（细分原因待 W3 解除 UI 降级时接上）。
14. **`effort`（W2.3 已桥接）**：`POST /sessions/:id/effort`、`/model-reasoning-effort` 与 `POST /sessions/:id/model` 都走 hub `POST /api/v1/sessions/:id/model`，effort 存在会话 `metadata.modelReasoningEffort`，随每条 prompt 下发给 runner（Claude `--effort`；dsh 档位待 W2 dsh 启动移植）。`service-tier` 仍为 no-op。

## 下一步清单

1. **P0（阻断）**：修 hub/store 跨会话 `messages.id` 冲突（PK `(session_id, id)` 或 `msg-<session>-<turn>`；查 messages/search/deleted_messages/fork 的按键与 upsert 语义）；修后重跑真实多会话烟测。
2. `vite.config.ts`：`/api/v1`、`/ws/v1`（ws）、`/health` 同源代理（放在 `/api` 之前）；W4 nginx 同理。
3. ~~终端 `terminal.ts` + 两个 hook flag 分支~~（W1.6 已完成；agent-terminal core 模式为安全降级）。
4. `useAuth`/`useAuthSource`：core 键读写、离线 hint、登出清 core 键、不再写旧 `berry_access_token::*`（当前文件未在允许范围）。
5. 按出现频率补映射：bots（侧栏红字）、tasks/skills/search/getMessageContext/文件域/effort 持久化；W2-1/W2-2 hub 补 summary 字段、统一 seq 空间与 `after` 分页契约。
6. 浏览器可观测量：`facade.diagnostics` 暴露到 `window.__BERRY_CORE_DIAGNOSTICS__`（仅在 `?coreDiagnostics=1` 时，脱敏）。
7. 顺带修旧 Web 侧栏宽选择器（`nav[style*="--sidebar-w"]`，见 Gaps 11；单独批准）。

## W1.6 备注（接口边界）

- 本切片改动的文件：`events.ts`、`projections.ts`、`index.ts`、`terminal.ts`（新）、`README.md`、`__fixtures__/*` 及对应 tests，`hooks/useTerminalSocket.ts`、`hooks/useAgentTerminalSocket.ts`。**未改** `config.ts`、`auth.ts`、`facade.ts`、`transport.ts`、`wasm.ts`（另一路并发修改中）。
- 因此历史分页的 **page 游标字段（`nextBeforeSeq/nextBeforeAt/hasMore` 取首行、`beforeAt`-only 停止条件）仍在 `facade.ts`**；本切片只在 `projections.ts` 里保证一页 `messages` 按 `(createdAt, seq, id)` 稳定升序输出，并依赖另一 agent 的 hub seq 统一 + facade 翻页修正。
- 已知限制：终端输出按 UTF-8 `TextDecoder` 解码，二进制输出不保真；`terminal.exit` 后 socket 保持打开以支持重试开新 PTY；重连后无 scrollback（新 PTY）；`terminal.error` 的 `session_not_found/runner_unavailable/terminal_failed/terminal_not_found/terminal_exists/too_many_terminals` 会清掉当前 terminalId。
