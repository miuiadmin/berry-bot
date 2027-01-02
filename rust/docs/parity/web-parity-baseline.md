# 旧 Web 功能面基线（Legacy Web Parity Baseline，2.1-W0-06 冻结）

> - **生成**：`python3 rust/scripts/gen-web-parity-baseline.py`（由 `web/src/core-bridge/routes-*.ts`、`shared/src/schemas.ts`、`shared/src/sse.ts`、`web/src/hooks/useSSE.ts` 解析）
> - **源快照**：`b50d8bae`（最后触及上述源码的提交）· 生成时间见 JSON（`generatedAt`）
> - **用途**：Wave 2 `2.1-W2-04` 原生 v1 Web 的 **Web Parity 100% 门禁**（[`../plans/berry-2.1-parity-addendum.md`](../plans/berry-2.1-parity-addendum.md) §6）的旧面清单；`core-bridge` 被删除后本文件与两份 JSON 即冻结基线，**不要手改 JSON**（历史保留在 git）。
> - **口径**：RouteDef 是旧 Web 经 `core-bridge` 打到 hub 的旧 `/api/*` 路由；`degrade` 模块 = 现在用安全空形状/占位答复的降级路由，其余 `bridge` = 转发/适配 Rust `/api/v1`（部分为桥接合成）。分类是**按模块**的静态口径，逐路由的「真生效 / 降级 / 待迁」以 parity addendum 的 `WB-*` 条目为准。

## 1. 总览

- 路由模块 4 个，静态可枚举 RouteDef **44** 条（其中 `degrade` 0 条 / `bridge` 44 条）
- 动态路由族：原 `routes-agent-sessions.ts` 的 `GET /api/<flavor>/sessions` / `POST /api/<flavor>/import-sessions` 已迁至 ApiClient 原生 `coreAgentSessions` 适配器（W2-03/W3-02 切片）
- 旧 SSE 事件契约：`SyncEventSchema` 21 种 + 流事件 3 种（见 §3 与 [`legacy-web-events.json`](legacy-web-events.json)）
- 旧 Socket.IO 面：见 [`../plans/berry-2.1-parity-addendum.md`](../plans/berry-2.1-parity-addendum.md)——旧 `/socket.io` 终端通道与 `socket.io-client` 已由 `2.1-W2-04` 迁走；保留的终端走 `/ws/v1/terminal`。

## 2. 路由清单（按模块）

| 模块 | 条数 | 性质 | 路由（`METHOD pattern` — `name`） |
|---|---:|---|---|
| `routes-search.ts` | 4 | bridge | `GET ^/api/sessions/${SESSION_ID}/content-search$` — `searchSessionContentMatches`; `GET ^/api/sessions/${SESSION_ID}/messages/${MESSAGE_ID}$` — `getMessage`; `GET ^/api/sessions/content-search$` — `searchSessionContentGet`; `POST ^/api/sessions/content-search$` — `searchSessionContentPost` |
| `routes-session-ops.ts` | 23 | bridge | `PATCH ^/api/machines/:id$` — `renameMachine`; `POST ^/api/sessions/:id/branch$` — `branchConversation`; `POST ^/api/sessions/:id/clear$` — `clearConversation`; `GET ^/api/sessions/:id/commands/([A-Za-z0-9_-]+)$` — `getCommandReceipt`; `GET ^/api/sessions/:id/export$` — `getSessionExport`; `PUT ^/api/sessions/:id/external-refs$` — `setSessionExternalRefs`; `POST ^/api/sessions/:id/external-refs/(upsert|remove-primary)$` — `upsertSessionExternalRef`; `POST ^/api/sessions/:id/fork$` — `forkConversation`; `POST ^/api/sessions/:id/fork-preview$` — `forkPreview`; `DELETE ^/api/sessions/:id/jobs/:id$` — `deleteSessionJob`; `POST ^/api/sessions/:id/jobs/:id/clear-stale$` — `clearStaleSessionJob`; `GET ^/api/sessions/:id/messages/:id/context$` — `getMessageContext`; `POST ^/api/sessions/:id/messages/:id/deliver-now$` — `deliverQueuedMessageNow`; `POST ^/api/sessions/:id/messages/:id/retry$` — `retryIndeterminateMessage`; `POST ^/api/sessions/:id/messages/verify-delivery$` — `verifyDelivery`; `POST ^/api/sessions/:id/model-error/acknowledge$` — `acknowledgeModelError`; `POST ^/api/sessions/:id/model-error/auto-bridge-setting$` — `setModelErrorAutoBridge`; `POST ^/api/sessions/:id/reopen$` — `reopenSession`; `POST ^/api/sessions/:id/restart$` — `restartSession`; `PATCH ^/api/sessions/:id/retention$` — `setSessionHistoryRetention`; `POST ^/api/sessions/:id/rewind$` — `rewindConversation`; `POST ^/api/sessions/:id/switch$` — `switchSession`; `POST ^/api/sessions/:id/title-suggestion$` — `suggestSessionTitle` |
| `routes-sessions.ts` | 11 | bridge | `GET ^/api/(machines|sessions)/:id/(:flavor)-(models|reasoning-effort-options|model-variants)$` — `getFlavorModels`; `GET ^/api/machines/:id/agent-availability$` — `getMachineAgentAvailability`; `POST ^/api/machines/:id/spawn$` — `spawnSession`; `GET ^/api/machines/:id/spawn/:id$` — `getSpawnReceipt`; `POST ^/api/sessions/:id/codex/plan/implement$` — `implementCodexPlan`; `POST ^/api/sessions/:id/collaboration-mode$` — `setSessionCollaborationMode`; `POST ^/api/sessions/:id/copilot-agent-mode$` — `setSessionCopilotAgentMode`; `POST ^/api/sessions/:id/model$` — `setSessionModel`; `POST ^/api/sessions/:id/model-reasoning-effort$` — `setSessionModelReasoningEffort`; `POST ^/api/sessions/:id/permission-mode$` — `setSessionPermissionMode`; `POST ^/api/sessions/:id/service-tier$` — `setSessionServiceTier` |
| `routes-tasks.ts` | 6 | bridge | `GET ^/api/sessions/:id/tasks$` — `listSessionTasks`; `POST ^/api/sessions/:id/tasks$` — `createSessionTask`; `DELETE ^/api/sessions/:id/tasks/:id$` — `deleteSessionTask`; `PATCH ^/api/sessions/:id/tasks/:id$` — `updateSessionTask`; `POST ^/api/sessions/:id/tasks/:id/run$` — `runSessionTask`; `GET ^/api/sessions/:id/tasks/history$` — `listSessionTaskRuns` |

> 说明：`pattern` 中 `:id` = `([^/]+)`、`:flavor` = flavor 名（`FLAVOR_PATTERN`）；模板写法被归一化成符号名，可读优先。

## 3. 旧 SSE 事件面（旧 Web 消费的 `SyncEvent`）

- **`SyncEventSchema`（`shared/src/schemas.ts`）**：`session-added`, `session-updated`, `session-removed`, `message-received`, `messages-invalidated`, `scheduled-matured`, `session-tasks-changed`, `prompt-wait-changed`, `bots-changed`, `bot-items-changed`, `session-ended`, `machine-updated`, `machine-agy-models-updated`, `toast`, `messages-consumed`, `messages-indeterminate`, `messages-requeued`, `delivery-verified`, `message-cancelled`, `heartbeat`, `connection-changed`
- **流事件（`shared/src/sse.ts`）**：`stream-delta`, `stream-baseline`, `stream-end`
- **`useSSE.ts` 直接分支的 `event.type`**：`bot-items-changed`, `bots-changed`, `connection-changed`, `delivery-verified`, `heartbeat`, `machine-agy-models-updated`, `machine-updated`, `message-cancelled`, `message-received`, `messages-consumed`, `messages-indeterminate`, `messages-requeued`, `prompt-wait-changed`, `scheduled-matured`, `session-added`, `session-removed`, `session-tasks-changed`, `session-updated`, `stream-baseline`, `stream-delta`, `stream-end`, `toast`
- **`MESSAGE_STREAM_EVENT_TYPES`**：`delivery-verified`, `message-cancelled`, `message-received`, `messages-consumed`, `messages-indeterminate`, `messages-requeued`, `scheduled-matured`

> 这些是**旧页面的 SSE 事件名**（`session-updated`/`stream-delta`/`prompt-wait-changed` 等），不是 Rust `/ws/v1` 的 `BerryEvent` 线名。原生 v1 Web 直接消费 BerryEvent + `SessionView`，这些旧事件名随 `core-bridge` 退场；`WB-P9`/`2.1-W1-01` 的「全事件消费者契约」以 `berry-protocol` 为准。

## 4. 使用方式（W2-04 门禁）

1. 逐条对照 [`../plans/berry-2.1-parity-addendum.md`](../plans/berry-2.1-parity-addendum.md) §6 清单：旧 Web 的每个**已上线功能**在原生 v1 Web 有对等入口（或按 §3 明确删除并返回 4xx/404，不留假成功）；
2. `routes-degrade.ts` 里已拍板不迁移的区段（passkey/telegram/voice/attached jobs/agent terminal 等）在新 Web 删除入口，不搬降级壳；
3. 删除 `core-bridge` 前用本清单核对 0 遗漏；删除后本目录为只读基线，`W0-04` 已把 `routes-*.ts` 历史留在 git。
