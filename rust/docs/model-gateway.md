# 内置模型网关（Berry Agent Runtime 随行引擎）

> 最后核对：2027-01-01 · 快照 `55b38903`（`main`）。
> 实现：`rust/crates/berry-runner/src/model_gateway/`（`mod.rs` / `server.rs` / `requests.rs` / `responses.rs` / `ir.rs`）。
> 相关：`architecture.md` §3.1（目录、中继与机器代发）、`protocol-v1.md`（hub 侧 `/api/v1/relay/*` 与目录 REST）、`plans/berry-2.2-architecture.md` **P10 / `2.2-W1-08`**。

## 0. 2.2 产品定位（Owner 2027-01-01 拍板 · `2.2-W1-08`）

> **本文件 §1–§4 记录的是 2.1 现状实现**（手写路由文件、hub 目录发现/探测模型、hub 直连/代发）。以下为目标定位，实现改造以 `2.2-W1-08` 为准，完成后 §1–§4 随实现更新。

- **每个 Agent Runtime 自带一个属于自己的小模型网关**：`berry-runner` 内置，本机回环 HTTP（单进程默认 `127.0.0.1:18790`；**A/B 双活升级期间按代际动态分配回环端口并通过 env 注入本代 Agent 子进程，见 `plans/berry-2.2-runtime-ab-upgrade.md` §9.4**），四协议互转；**Agent 进程只连本机小网关**。
- **全平台自动采集 → 全部上报 hub**：Runtime 自动读取本机所有支持平台（Claude Code / Codex / DSH / 其他 ACP 系：Pi、Cursor、OpenCode、Copilot、Agy 等）**自己配置的**模型渠道（地址、协议、密钥/令牌、配置的模型清单），全部上报 hub；**不调 `/v1/models` 发现/补模型**（平台配置声明什么就是什么），保留连通性探活（不列模型）。
- **Hub 统一保管与分发**：所有密钥/令牌上收 hub 密封保存（`BERRY_SECRET_KEY`）；hub 按「渠道绑定的 Runtime」（默认=上报机，owner 可改绑）把 routes + key 经 WSS 下发到该 Runtime 的小网关（启动/变更/改绑即同步，推新撤旧）；手工源保留（需选服务 Runtime）。
- **本机连接 + Hub 中继统一管理**：渠道绑定本机 → 本机网关直接出上游；渠道绑定别的 Runtime → 本机网关发起 → hub 中继（鉴权/审计/预算/熔断）→ 目标 Runtime 小网关 → 本机出上游。**上游连接永远由 Runtime 本机发起，hub 不直连上游。**
- **模型全平台通用**：采集到的模型进统一清单，四协议转换在网关做，任何平台会话可选任何模型。
- **Hub 模型设置**：按 `Runtime × 渠道 × 模型` 展示；**默认全部打开**；开关按条（Runtime×渠道×模型）独立 + 按模型名批量快捷 + 同名多源主源优先级/自动切换；每渠道可选服务 Runtime；平台配置为采集源唯一真相（重报刷新地址/模型/密钥），显示名/开关/服务 Runtime/优先级在 hub 调；手工源可自由编辑；清理旧 `origin=discovered` 模型。
- **Web/Android**：修复 core 模式（不透明 bearer token）owner 判定让「模型设置」恢复可见；页面按新模型重做；Android 补 model-catalog 兼容路由。

## 0.1 落地状态（2027-01-01 · 已合入 `main`）

- **采集**：`hub.collect` 现自动读取 OpenCode（`opencode.json/jsonc` `provider` 声明，JSONC 注释可解析）、Claude Code（`settings.json` env + `modelSettings`/`model`/席位）、Codex（`config.toml` providers + `auth.json`）、DSH（全局与在用 profile 的 `cordis.patch.yml` `llm-pi-ai` provider，key 从 env→`.credentials.yaml` `refs`，备份 profile 跳过）与 Pi（`~/.pi/agent/models.json`，`$PI_CODING_AGENT_DIR` 可覆盖；`$ENV`/`${ENV}` key 引用解析）；全部上报为 `CollectedGateway`，不调用 `/v1/models`。Hub 按地址+平台 facet 合并、默认全开、密封 key、首报机为 `servingRuntimeId`；ACP 系（pi/opencode/cursor/copilot/agy）以通用 facet + `collectedPlatform` 落源。
- **分发与热载**：`hub.gateway.configure` 把「绑定到该 Runtime」的渠道 routes+key（+ 派生 relay token）经 WSS 推给该 Runtime 的内置网关；Runner 网关路由表锁内原子替换、支持内存 `apiKey`、`x-berry-source-id` 精确选路、hub relay token 鉴权。Hub 在 runner 上线、采集、改源/改 key/改绑定/增删模型后自动重推。
- **本机网关单入口**：Claude Code / Codex / DSH 的启动配置（`ANTHROPIC_BASE_URL`、per-turn provider `base_url`、DSH overlay `baseURL`）全部指向本机 `http://127.0.0.1:18790/s/{sourceId}`（固定 DSH 路由指向 `http://127.0.0.1:18790`）；凭据仍是会话 relay token。Runner 网关按 `/s/{sourceId}/...` 路径（或 hub 的 `x-berry-source-id` 头）精确选渠道。
- **中继**：hub 给每台 Runtime 下发两类路由：绑定给它的直连路由（带地址+密封 key，排前）+ 由别的 Runtime 服务的模型中转路由（无 key、`relayViaHub`、agent facet）；本机网关收到中转路由时把原请求（方法/头/体/query，保留 Agent 会话 token）转发到 hub relay `/api/v1/relay/{agent}/{sourceId}/{tail}`，由 hub 鉴权/审计/预算/熔断后交目标 Runtime 小网关出上游；hub 永不自连上游（旧 `send_direct` 直连回退已删）。旧 Runtime（未声明 `gatewayRoutes`）由可代发机器（`relaysModelCalls`）经 `hub.relay_open` 原样代发；旧回环引擎源按原 key 直呼该网关。无可用机器或服务 Runtime 离线回 503 `gateway-offline`，机器连不上网关回 502 `gateway-unreachable`。
- **只砍发现、保留探活**：`discover` / `absorb_listing` / `/sources/{id}/discover` 已删；`berry-probe` 只做一 token 请求连通性探活（无声明模型时 `skipped/no-model`）；迁移 `0046_purge_discovered_models.sql` 清 `origin=discovered`、把剩余隐藏模型设为显示、bump catalog revision。
- **Web**：模型设置网关卡新增「服务 Runtime」选择器并移除「读取网关模型列表」按钮；模型弹窗首屏只显示当前渠道全部模型并按组展开；切换渠道页面按渠道分组可点击选中/展开，组头显示 (a) 服务 Runtime 机器 (b) 模型协议 (c) 渠道名；`/api/v1/models` 行新增 `sourceRuntime`/`sourceProtocol` 并透传到选项。
- **Android**：模型设置网关卡新增「服务 Runtime」选择（清除/改绑）并移除「读取网关模型列表」按钮；wire/catalog option 透传 `sourceRuntime`/`sourceProtocol`（含 Pi 行）。模型选择器按 P10 交互：带渠道元数据时首屏只展开当前渠道全部模型并显示 `Runtime · … / 协议 · …` 头，点击头进入「切换渠道」页——渠道分组可点击选中/展开到模型，组头显示 Runtime 机器、协议、渠道名；旧数据（无元数据）保持原分组列表兼容。
- **ACP 系**：Pi / OpenCode 已专用解析；Cursor / Copilot / Agy 走通用 JSON/JSONC `providers`/`provider` 表解析（`~/.cursor/cli-config.json`、`~/.cursor/config.json`、`$XDG_CONFIG_HOME/github-copilot/config.json(c)`、`~/.agy/config.json` / `$XDG_CONFIG_HOME/agy/config.json`，有则采、无则空）。
- **仍待**：Web/Android 产物与 hub/runner 新构建的部署上线（注意：其他线的 `a1e850ed` 已手工部署到生产且未在 `origin/main`，合入前需先对账）。

## 1. 它是什么（2.1 现状实现）

一个**随 Agent Runtime 走的小型 Rust 协议转换引擎**：任何跑 `berry-runner` 的主机都有它（除非显式关掉），不另起容器、不另加 crate、不依赖外部网关软件。默认只监听回环 `127.0.0.1:18790`，随 runner 进程启动与退出。

它做四件事：

- **入站**：Anthropic Messages（`/v1/messages`、`/messages`，含 `/v1/messages/count_tokens` 本地估算）、OpenAI Responses（`/v1/responses`、`/responses`）、Google Gemini（`/v1beta/models/{model}:generateContent` / `:streamGenerateContent`）、OpenAI Chat Completions（`/v1/chat/completions`、`/chat/completions`、`/v1/completions`）。
- **转换**：统一到规范 IR，再按路由的上游协议编码成 Anthropic / Responses / Gemini / Chat 的请求；**同协议 = 字节透传**（只改 `model` 字段若路由配了 `upstreamModel`）。
- **回写**：上游响应转回调用方的协议；流式请求在下游以调用方的原生 SSE 事件形状输出（Anthropic `message_start`/`content_block_*`/`message_stop`、Responses `response.created`/`output_text.delta`/`response.completed`、Chat chunks + `[DONE]`、Gemini 单帧 `data:`；非流式则原生 JSON）。
- **路由与密钥**：按模型名把请求送到配置的上游；上游 key 只从本机 env 或 0600 文件读取，**不写进路由文件、不出运行主机**。

## 2. 启动与配置

`berry-runner` 的 `run_forever` 在 `startup_cleanup` 之后调用 `model_gateway::spawn_in_background`：默认启，监听失败/路由无效只告警，不影响 runner 主流程。

| 环境变量 | 默认 | 含义 |
|---|---|---|
| `BERRY_RUNNER_MODEL_GATEWAY_BIND` | `127.0.0.1:18790`（A/B 双活时按代际传 `127.0.0.1:0` 动态分配） | 监听地址；`off`/`0`/`false`/`no` 关闭；非回环绑定**必须**同时有调用方 token，否则拒启。 |
| `BERRY_RUNNER_MODEL_GATEWAY_ROUTES` | `<state_dir>/model-gateway.json`，否则 `~/.berry/model-gateway.json` | 路由文件路径。文件缺失或无效时以**零路由**启动并打 WARN（模型调用返回 404 `model-route-not-found`）。改文件后需重启 runner 生效。 |
| `BERRY_RUNNER_MODEL_GATEWAY_TOKEN` | 路由文件的 `token` | 调用方令牌；优先于文件。`/health` 不鉴权，其余接口（含 `/v1/models`、`count_tokens`、全部推理路由）在配置了 token 时要求 `Authorization: Bearer <token>`、`x-api-key`、`x-goog-api-key` 或 Gemini 的 `?key=` 之一；未配置 token 时只在回环上工作。 |

### 2.1 路由文件

示例见 `rust/deploy/env/model-gateway.routes.example.json`。字段（JSON camelCase 或 snake_case 都接受）：

```json
{
  "token": "调用方令牌（可与 hub source key 相同；也可改用环境变量）",
  "routes": [
    {
      "model": "gemini-*",
      "upstream_protocol": "google-generative-ai",
      "base_url": "https://llm-gateway.example.com/v1beta",
      "upstream_model": "gemini-4-hydrogen",
      "api_key_env": "BERRY_UPSTREAM_KEY"
    },
    {
      "model": "claude-*",
      "upstream_protocol": "anthropic-messages",
      "base_url": "https://llm-gateway.example.com/v1",
      "api_key_file": "/etc/berry/upstream.key"
    },
    {
      "model": "*",
      "upstream_protocol": "openai-responses",
      "base_url": "https://llm-gateway.example.com/v1",
      "api_key_env": "BERRY_UPSTREAM_KEY"
    }
  ]
}
```

- `model`：精确 id、以 `*` 结尾的前缀（如 `gemini-4-*`），或通配 `*`。匹配顺序：精确 → 最长前缀 → `*`。
- `upstream_protocol`（别名 `upstreamProtocol`）：`anthropic-messages`（`anthropic`）、`openai-responses`（`responses`）、`google-generative-ai`（`gemini`/`google`）、`openai-completions`（`openai-chat`/`chat`/`chat-completions`）。
- `base_url`（别名 `baseUrl`）：上游网关根，可带/不带 `/v1`（Gemini 可带/不带 `/v1beta`）；不要在根里混入其他版本路径（`/api/paas/v4` 之类不会被识别）。
- `upstream_model`（别名 `upstreamModel`，可选）：发给上游的模型名，缺省用入站模型名。
- `api_key_env` / `api_key_file`（别名 `apiKeyEnv` / `apiKeyFile`）：上游 key 来源，先 env 后文件（trim 后非空才用）；两者都没有时该路由调用返回 500 `route-key-missing`，启动时打 WARN。文件建议 `chmod 600`。
- 上游鉴权头按协议标准：Anthropic 用 `x-api-key` + `anthropic-version`（沿用入站头或 `2023-06-01`），并透传入站的 `anthropic-beta` 头（Claude Code 的 1M 上下文、交错思考、缓存等 beta 开关靠它）；Responses/Chat 用 `Authorization: Bearer`，Gemini 用 `x-goog-api-key`。
- `base_url` 启动/加载时校验只接受 `http(s)` 且不得内嵌用户名密码；非 http(s) 或带凭据的 URL 会被拒绝。`/v1/completions`（旧文本补全，不是 Chat Completions）不提供，返回 404。

## 3. 接入 hub 目录（共享模型网关）

hub 里把它登记成一个普通目录源，`baseUrl` 写回环地址，`key` 写引擎的调用方令牌（hub 封存、只写不读）：

```bash
curl -sS -X POST "$HUB/api/v1/model-catalog/sources" \
  -H "Authorization: Bearer $OWNER_TOKEN" \
  -H "content-type: application/json" \
  -d '{
    "name": "agent-runtime-engine",
    "baseUrl": "http://127.0.0.1:18790",
    "claude": {"authEnvName": "ANTHROPIC_AUTH_TOKEN"},
    "dsh": {"protocol": "anthropic-messages"},
    "codex": {"protocol": "openai-responses"},
    "models": ["gemini-4-hydrogen", "claude-sonnet-5-5"],
    "key": "<与引擎 token 相同的值>"
  }'
```

要点：

- 三个 facet 至少给一个；`codex.protocol` 只能是 `openai-responses`；`dsh.protocol` 缺省 `anthropic-messages`（可选四个 dsh 协议）。`models` 填**具体模型 id**（picker/目录按这些名字展示；引擎里 `prefix*` 是路由匹配，不是目录里的模型名）。
- 手工建的源 `machineId` 为空：目录的 `reach` 对任何会话机器都算 `Relay`（因为 hub 持有封存 key），Claude / dsh / Codex 的计划都会把调用指向 hub 中继。
- hub 从不自己直连该源：绑定到 Runtime（`servingRuntimeId`，默认=上报机）且该 Runtime 声明 `gatewayRoutes` 时，hub 把调用交回这台 Runtime 的内置回环网关（`hub.relay_open` 到 `127.0.0.1:18790/...`，带 hub 派生 relay token 与 `x-berry-source-id`）；该 Runtime 自己的小网关按推送的路由出上游，所以每个部署了 Agent Runtime 的主机都自然拥有这个引擎。服务 Runtime 离线或没有可代发机器时回 503 `gateway-offline`（不再回退为 hub 直连）。
- 源 key 与各机路由文件的 `token`（或 `BERRY_RUNNER_MODEL_GATEWAY_TOKEN`）必须一致，否则引擎回 401 `gateway-unauthorized`。
- **把某台机器的引擎共享给所有机器**（例如主机 A 的 Claude Code 调用主机 B 引擎后面的私有上游 Gemini 模型）：建源时带 `"relayMachineId": "<那台机器的 machineId>"`，`baseUrl` 写那台机器引擎的 loopback 地址；hub 中继对这个源**固定**经那台机器的 runner 代发（`hub.relay_open`），即使调用来自别的机器也如此；那台机器离线/未声明 `relaysModelCalls` 时调用失败（502，`x-berry-relay-reason: pinned-machine-offline`；hub 不会先直连该地址，也不会偷偷改用调用方自己的引擎）。pin 源的 picker 可用性按 pinned 机器的 `relaysModelCalls` 判断；hub 自己的探测跳过 pin 源（其 reachability 标 `skipped/pinned-machine`），`relayConnected` 按 runner 实际 `relays` 能力计算。同 `baseUrl` 但不同 `relayMachineId` 的源可以并存（无 `relayMachineId` = 调用方本机引擎）。引擎路由是各机本地的：要让主机 B 的引擎服务 Gemini 模型，主机 B 的 `model-gateway.json` 里要有对应路由（例如 `gemini-*` → `https://gateway.example.internal/v1beta` `google-generative-ai`，key 取该主机 `~/.dsh/.credentials.yaml` 的对应凭据写成 0600 文件）；路由文件在启动时读一次，改后要重启那台机器的 runner（或将独立引擎进程带新路由重启）。
- 路径拼接约定（hub 中继 → 引擎）：`claude` 尾段是 `v1/messages?beta=true` → 引擎 `/v1/messages`；`codex` 尾段是 `responses` → 引擎 `/responses`；`dsh` 的 Anthropic 尾段去掉 `baseUrl` 尾部 `/v1` 后拼 `v1/messages`，其余协议尾段自带 `v1/...`/`v1beta/models/...`；因此 `baseUrl` 写 `http://127.0.0.1:18790` 对三种 agent 都成立。

### 3.1 上线顺序（每台要参与的主机）

1. 升级 runner 到含 `model_gateway` 的构建（`deploy/scripts/deploy-runner.sh` 发布到 hub `runner_builds` 后由 runner 自动升级；需要先跑完金丝雀与 soak）。
2. 在目标机器放路由文件（建议 `<state_dir>/model-gateway.json`，权限 600），或用 `BERRY_RUNNER_MODEL_GATEWAY_ROUTES` 指向它；确保对应上游 key 的 env / 文件在本机可用；重启 runner。看日志 `embedded model gateway listening`（有路由）或 `has no routes`（警告）。
3. 本机自检：`curl -s http://127.0.0.1:18790/health`；带 token 调 `GET /v1/models`；用 `model-gateway-probe.py` 或真实 CLI 打一发。
4. 在 hub 注册上面的源；用 `GET /api/v1/model-catalog` 确认源与模型进了 picker；`GET /api/v1/model-catalog/health` 看源状态。
5. 用一台会话实跑 Claude Code / dsh / Codex，确认 `GET /api/v1/model-catalog/calls` 的审计行 `provider` 是会话机器、状态 200、usage/cost 被旁路计入。

## 4. 已知边界（v1，写下来防止误以为全能）

- **模型与路由是每台机器各自的**：hub 里的源/模型列表是全局的，但路由文件与上游 key 是各机本地的。想让所有机器都能用某个模型，所有目标机器都必须有同一模型的路由且能连到上游；某台缺路由时会从 hub 中继拿到引擎的 404 `model-route-not-found`。跨机共享单台机器后面的模型（例如主机 B 后面的私有上游 Gemini）用 `relayMachineId` 把源固定到那台机器（见 §3）；仍没有按机器分别展示可用模型的机制（值得下一轮做：engine `/v1/models` 上报或每机 facet）。
- **跨协议不是逐 token 实时**：协议需要转换时，引擎向流式上游发流式请求（Anthropic/Responses/Chat `stream:true`，Gemini `:streamGenerateContent?alt=sse`），等上游响应头一到就回调用方 200 SSE（所以 hub 的首字节超时不再等于整段生成完成），再把上游流正文收齐后转成调用方原生 SSE 事件一次发出；等待期间每 10 秒发 keepalive（Anthropic `ping`，其他协议 SSE `: keepalive` 注释）。同协议仍是字节透传的真流式。**首字延迟仍等于上游完整回答**，尚未做到逐 token 边读边发。
  - 上游 HTTP 4xx/5xx 在回 SSE 之前保留真实状态码与调用方原生 JSON 错误信封；已回 200 SSE 后流内错误是 SSE `error` 事件。上游若忽略 `stream:true` 返回普通 JSON，引擎按 JSON 读取。
  - 入站 Gemini 工具 schema 的 `OBJECT`/`STRING` 等大写类型会在转给 Anthropic/OpenAI 上游前递归归一成小写 JSON Schema（Gemini 出站仍按 Gemini 要求转大写并裁剪 OpenAPI 子集）。
  - Gemini 的 `functionResponse` 没有 id、按函数名配对：转 Gemini 时从本请求内的 `tool_use id → name`（含 Gemini 合成 id `gemini_call_N`）反查真实函数名，不再拿 tool id 当函数名。
- **无法保真的内容**：thinking 签名/`encrypted_content` 不跨协议回环；图片占位成 `[image]` 文本；Gemini `functionCall` 没有 id 时合成 `gemini_<n>_<name>` 并与 `functionResponse` 配对（仅在单次请求内自洽）；内置/服务端工具（web_search 等）不转换。
- **请求体上限**：引擎与 hub 中继直连都是 32 MiB；但 hub 经机器代发的单帧请求体上限是 **6 MiB**（`MAX_VIA_BODY_BYTES`），超过 6 MiB 的请求对“hub 连不上、只能机器代发”的源（包括本引擎的回环源）无法送达。常规对话几 MB 以内正常，超大上下文/附件会 413/失败。
- **token 与 TLS**：默认只循环回环；非回环必须配 token，但引擎自身不终结 TLS——要跨机暴露必须放在 TLS 反代/隧道后面。
- **端口占用重试**：`127.0.0.1:18790` 被占（例如 runner 交接瞬间旧进程尚未放端口）时，引擎每 2 秒重试 bind 并在日志说明，端口释放后自动接上，不会整段进程生命周期放弃（`serve_waits_for_a_busy_port_to_free` 测试）。
- **路由热更新**：路由文件只在 runner 启动时读一次，改完重启 runner。
- **审计/治理仍走 hub**：engine 自己不记审计、不做预算/熔断；这些在 hub 中继层（T3-C/T3-D）统一做。hub 探测器不会去探回环源（`probe_sessions` 跳过 loopback），健康看 `/api/v1/model-catalog/health` 的熔断快照与调用审计。
