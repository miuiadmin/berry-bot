# Session commands v1 · 统一写入和回执

Web 读取 `/api/bootstrap` 的 `clientCapabilities.sessionCommands`，Android 使用 `/health` 的 `capabilities.sessionCommands`。仅数字 `1` 开启。未协商时继续调用原接口，不改变全局 API 或配对版本。

## 提交与查询

- `POST /api/sessions/:id/commands`：鉴权 JWT，`Content-Type: application/json`，上限 68 MiB。请求严格校验，命令 ID 为 16–128 个 ASCII 字母、数字、`_` 或 `-`。不得在 JSON 里指定身份或 namespace。
- `GET /api/sessions/:id/commands/:commandId`：只读查询；关闭新写入后仍可查已有回执。没有记录返回 404。查询和重放都重新鉴权，回执不跟随合并会话跳转，`Cache-Control: private, no-store`。

```json
{"contract":1,"commandId":"c59b2344e07c7ad68f0cf52e7f1d41111c645b219dc41c825799cdf24c2717c9","kind":"send","payload":{"text":"hello","localId":"重发-🍓","deliveryMode":"queue"}}
```

`send` 有 `localId` 时，Web 与 Android 使用 `SHA-256(UTF-8("send:" + localId))` 的小写十六进制。其他新操作使用独立 UUID。一次操作的重试应保留原 key 和同一 payload；用户重新发起的新操作应有新 key。不要把现有 localId 用作另一条不同消息的身份。

| kind | payload | 业务约束 |
|---|---|---|
| `send` | `text`、可选 `localId`、`attachments`、`scheduledAt`、`deliveryMode` | 与原发送入口相同。`queue` 排队，`steer` 即时引导；定时发送要求 localId、最长七天、不带附件或 steer |
| `cancel` | `messageId`，自动取消才带 `automatic:true` | 不将页面自动清理误判为手动丢弃 |
| `retry` | `messageId` | 用户主动重试不确定投递；不是重复发送 HTTP 请求 |
| `steer` | `messageId` | 引导当前活跃轮次，仍受代理能力限制 |
| `deliver-now` | `messageId` | 对等待行立即投递，返回原 `scheduled`、`busy` 等状态 |
| `model` | `model`，可选 `effort` | 模型名、`null` 或 `{provider,modelId}`，沿用原代理和远程控制限制 |

成功响应示例：

```json
{"contract":1,"sessionId":"s","commandId":"c59b2344e07c7ad68f0cf52e7f1d41111c645b219dc41c825799cdf24c2717c9","kind":"send","state":"completed","result":{"ok":true}}
```

**completed 表示 Hub 已得到这个操作的业务结果，不等于 AI 已消费消息或完成回复。** 例如 `cancelledBeforeArrival:true` 表示 Hub 没有接收发送；`steer` 的 `result.status` 可以是 `failed`。界面继续处理旧业务字段和 SSE，不把回执当作已读证明。

## 失败与恢复

| 情况 | 响应和动作 |
|---|---|
| 同 key、同操作、同规范化载荷 | 已完成时返回原业务结果，业务处理器不再次调用。原结果引用消息时重新读取该消息，已清理则保守返回未知 |
| 同 key、不同操作或载荷 | `409 command_conflict`，不覆盖记录、不执行 |
| 已占用且进行中 | `409 command_pending`，GET `state:pending` |
| 无法确认远端执行结果 | `503 command_unknown`，GET `state:unknown` 或等待中的 `pending`；不自动抢占 |
| 明确业务校验失败 | POST 保留原 400/409；已记账的失败可查询 `state:failed`、`status`、`error` 对象 |
| 已确定未进入写入阶段 | `session_inactive` 或 `transcript_busy` 等临时冲突可释放占位，供恢复后再试 |
| 回执丢失、超时、pending 或 unknown | 双端在仍有效的操作中补查一次 GET；只接受同会话、同 ID、同 kind 的有效完成结果。否则保留原错误。取消等待不会撤销服务器已接受的命令 |
| 关闭能力 | 已记录键仍校验指纹。只有未占用键返回的 `409` 且 JSON **code** 为 `commands_unavailable` 才允许旧路径一次。401、403、404、其他 409、网络异常和坏响应都不触发旧写 |

## 持久性与上线

`BERRY_SESSION_COMMANDS=1` 开启。台账默认首次有效占位时惰性安装；`BERRY_COMMAND_LEDGER=1` 可以预装，`=0` 关闭写能力并保留已有记录查询。进程重启使配置生效。新旧客户端共存时，旧写入口没有新增的命令级去重保证。回退前暂停新写入、核对未决命令，不应删除仍需用于对账的台账。

`command_ledger` 与 bot 的 `session_receipts` 独立。唯一键是 namespace、用户、会话和命令 ID。短 SQLite 写事务先占位，释放事务后再调用处理器。只有原 owner 能完成，跨连接可读；不在事务内等待 RPC。只存规范化请求摘要、状态、有限结果（16 KiB）或消息引用，不复制请求正文。会话删除级联清理，重新创建同 ID 不继承旧记录。

**边界：** 这不是跨进程与外部 CLI 的分布式 exactly-once。占位后进程退出，或外部操作已生效但回执尚未落库，都会留下不确定窗口。超过 2 分钟的未完成占位按 `unknown` 返回，原 owner 仍可迟到完成。每 64 次新占位按索引清理最多 500 条超过七天的旧记录；低流量库可能保留更久。七天后或会话重建后，不再依赖旧 key 防重。

## 检查

```bash
bun run --cwd hub test src/store/commandLedger.test.ts src/web/routes/commands.test.ts src/web/previewPlanner.test.ts
bun run --cwd web test src/api/client.commands.test.ts
bun run --cwd web e2e/session-commands.mjs
bun hub/scripts/check-command-crash.ts  # Unix: 6 processes, one simulated crash
(cd android && ./gradlew :core:protocol:test :core:data:testDebugUnitTest)
```

共享契约：`shared/src/commands.ts`。存储：`hub/src/store/commandLedger.ts`。命令分派：`hub/src/web/routes/commands.ts`。批量预热调度见[时间线协议](./timeline-query.md)。
