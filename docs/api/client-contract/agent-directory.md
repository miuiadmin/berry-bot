# Agent directory v1 · 模型、能力与工具展示

`BERRY_AGENT_DIRECTORY=1` 和 `BERRY_TOOL_SEMANTICS=1` 独立启用，默认关闭。Web 从 `/api/bootstrap` 的 `clientCapabilities.agentDirectory`、Android 从 `/health` 的 `capabilities.agentDirectory` 协商目录。仅数字 `1` 有效。旧客户端继续使用原 25 条读取路径。目录是既有 runner 和 Hub 模型数据的统一视图，不替代网关管理或[模型写接口](./session-commands.md)。

## 三个只读入口

均需 Bearer JWT，身份由服务端解析。客户端不跨身份、会话或机器复用结果。

| 路径 | 用途 |
|---|---|
| `GET /api/sessions/:id/agent-profile` | 当前会话的控制能力。只读会话，不探测 runner，支持未启动的会话和没有枚举 RPC 的代理 |
| `GET /api/sessions/:id/agent-directory?flavor=dsh&section=models` | 活跃会话的模型列表或推理选项 |
| `GET /api/machines/:id/agent-directory?flavor=opencode&section=models&cwd=%2Fproject` | 新建会话时的机器模型列表或模型变体 |

目录请求必须指定 `flavor` 和 `section`，重复参数或额外查询键返回 400。`cwd` 为 URL 编码的工作目录。`refresh=true` 用于机器端 Agy 主动刷新。

| scope | section | flavor |
|---|---|---|
| session | models | codex、opencode、grok、dsh、hermes、zcode、copilot、kimi、cursor、pi |
| session | efforts | opencode、grok、copilot、kimi |
| machine | models | agy、dsh、pi、claude、codex、cursor，以及要求非空 cwd 的 opencode、grok、kimi、copilot |
| machine | variants | opencode，cwd 可省略 |

Hub 在调用 RPC 前、得到结果后分别校验可见性；新路径不跟随合并会话 ID。相同引擎、主体、作用域、目标、代理、区段、cwd 和刷新参数的并发读取可共享在途 RPC，完成后移除。每个作用域最多保留 256 个共享键，超过上限不再合并。这不是结果缓存。响应 `no-store`。

## 模型与能力

会话画像为 `{contract:1, sessionId, flavor, capabilities}`。目录示意（省略可选能力）：

```json
{
  "contract": 1, "scope": "session", "id": "s", "flavor": "dsh", "section": "models",
  "capabilities": {"modelChange":true,"effort":false,"reasoningEffort":true,"combinedEffort":false,"steer":true},
  "success": true, "hasItems": true,
  "items": [{"id":"[\"provider\", \"model\"]","label":"My model","extra":{"available":false,"unavailableReason":"offline"}}],
  "meta": {"catalogRevision":7,"currentModelId":null}
}
```

- `modelChange`、`effort`、`reasoningEffort`、`combinedEffort`、`steer` 分别描述切换模型、普通强度、模型推理强度、联合调整和引导能力。`activeSteer` 是快照，不代替 SSE 的实时判断。还可包含 `active`、`remote`、`label`、`permissionModes`。机器查询给出类型能力，不承诺会话控制权。会话按活跃状态、终端控制、并发客户端及实际传输能力收窄。所有写操作仍在 Hub 独立鉴权。
- `items[].id` 是原始选择值，不要拆分再拼接 DSH 的 JSON 字符串。Codex 原生为 `id/displayName`，Claude 为 `value/displayName`，其余模型为 `modelId/name`，推理选项为 `value/name`。Pi 同一 id 可以对应多个 provider。`extra` 保留每行的可用性、来源、强度、快速通道等属性；`meta` 保留其余顶层数据，包括变体表、Cursor SKU、当前模型及默认值。`hasItems` 区分缺少列表与空列表。顺序、重复行和显式 null 保留。
- 只接受匹配目标和版本的目录。`success:false` 是可传递的业务结果。畸形成功或 `409` 且 JSON `code` 为 `agent_directory_unavailable` 可直接回到原读取一次。权限错误、会话不活跃、网络异常、取消及 `502 agent_directory_invalid_response` 都不当成能力撤回。

## 工具调用展示

由 `/api/bootstrap` 的 `features.toolSemantics` 和 `/api/features` 返回 `{version:1,tools:[{canonicalName,category,aliases}]}`。开关变化使 bootstrap ETag 失效。当前包括 `shell`、`file-read`、`file-change`、`search`、`web`、`agent`、`plan` 七类。

双端使用 `shared/src/toolSemantics.v1.json` 验证下发规则，仅应用双方均支持的映射。例如 `functions.read_file` 以 `Read` 的样式显示。原始消息规范化后生成 `callId/rawName/canonicalName/category` 展示信息。工具 ID、原名、输入结果、授权判断和存储内容均不替换，REST、SSE 和缓存使用同一展示逻辑，不改变 `rowHash`。未知名称、坏映射和旧 Hub 保留既有样式。

## 回归

```bash
bun hub/scripts/generate-agent-directory-fixture.ts --check
bun run --cwd hub test src/web/agentDirectory.test.ts src/web/routes/agentDirectoryRoutes.test.ts
bun run --cwd web test src/api/client.agentDirectory.test.ts
bun run --cwd web e2e/agent-directory.mjs
(cd android && ./gradlew :core:protocol:test :core:data:testDebugUnitTest)
```

`bun hub/scripts/generate-agent-directory-fixture.ts` 从生产投影生成 `shared/src/agentDirectory.fixtures.json`，Kotlin 对照还原结果。集成测试运行本地 Hub、真实鉴权和 Web API 客户端，在 runner 边界替换模型 RPC，不启动实际推理任务。
