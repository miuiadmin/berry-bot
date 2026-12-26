> **⚠ 原型/非产品 · 冻结（v0.4 纠偏 2026-12-26）**
>
> - **处置：冻结（非产品）**——本项目是早期误建的新前端原型，**不是交付前端**；**不部署、不发布、不宣传、不用于生产/迁移**，不再投入新功能。
> - **正式路线**：保留旧 `web/`（以及旧 `android/`、`ios/`）做壳，底层接 Rust Berry Core（Web 走 wasm，原生后续 UniFFI）。旧 `web/` 壳的改造在 `web/src/core-bridge/`，**不参与本目录、不 import 本目录**。
> - **后续处理**：保留作 Rust 协议调试夹具 / wasm 用法参考，待旧 Web 改造 W4 完成后删除（见复盘计划 §2.2）；最终处置以 v0.4 复盘计划为准。`quickstart.sh` 默认不启动本原型，仅本地调试显式 `--prototype-web`；生产模板（`berry-web.service`/`web.env.example`/`nginx/berry.conf`）均不把 web-next 作为部署目标。
> - **技术文档价值保留**：以下协议细节、端点/字段、交互与测试记录仍作参考资料保留；若与 v0.4 计划冲突，以 v0.4 复盘计划为准。详见 `~/code/test/文档/技术调研/Berry-Rust全面复盘与旧Web改造计划-2026-12-26.md` 与 `~/code/test/文档/技术调研/Berry-旧Web改造-W1桥接设计.md`。

# web-next — Berry Web 薄前端原型 (M2/M3/M4/M5)

浏览器端薄前端：纯浏览器 ESM（无需构建、无框架、零依赖），状态机来自 **wasm Berry Core**
（`rust/crates/berry-client-wasm/pkg`），传输走 **Berry Protocol v1**（REST `/api/v1/*`
+ WebSocket `/ws/v1/client`）。M3 起支持 **多用户账号登录/注册/登出**、**管理员静态 token**（兼容旧流程）、
**搜索 UI**（会话/消息全文搜索、单会话范围搜索）、**提问/elicitation 交互卡片**
（`POST /api/v1/sessions/{id}/questions/{requestId}`）与 **终端面板**（`/ws/v1/terminal` PTY 通道）。
M4 增加 **队列面板**（排队 prompt 取消 / steer）、**Fork / Rewind 按钮**、
**新建会话模型 / agent 选择**（`GET /api/v1/models`）与 **usage 用量摘要**（防御性，端点缺失时静默隐藏）。
M5（B6f）增加 **snapshot `state` 投影消费**（`GET .../snapshot` 的 `state` → core
`applySnapshotStateJson`，goal/plan/mode/workflows/background/subagents/compactions/… 在无事件窗口时也不丢）、
**会话模式控件**（`POST .../mode`）、**Goal 控件与命令历史**（`POST .../goal`）与
**Plan 审批控件**（`POST .../plan/approve`）。

```
web-next/
  serve.ts          Bun.serve 开发服务器：静态文件 + /pkg/* + /api/*、/health 同源代理 + /config
  index.html        页面骨架（顶部鉴权条+连接条+「终端」按钮 / 左侧搜索+机器+会话（新建区含机器/agent/模型） /
                    右侧会话头+模式条(mode-bar)+会话操作(fork/rewind)+状态（goal/plan/…）+时间线+终端面板+权限卡+提问卡+队列面板+输入框）
  styles.css        样式（无构建）
  src/core-client.js  wasm 封装（BerryCoreWasm）+ WS（hello/subscribe/ingest/resync/重连）+ REST 会话操作
                     （含 respondQuestion / queue / fork / rewind / models / usage /
                     setSessionMode / goalCommand / respondPlan；snapshot state 投影 overlay）
  src/render.js      SessionView / ClientSnapshot / REST messages / 搜索结果 / 提问卡片 / 队列面板 / usage /
                     goal 控件+历史 / plan 审批控件 的 DOM 渲染（无框架、无 innerHTML 拼接）
  src/terminal.js    终端面板（/ws/v1/terminal WS 客户端 + DOM 同步；base64/UTF-8、ANSI 粗略剥离、200KB 截断）
  src/main.js        页面装配：鉴权（账号/静态 token）、localStorage、会话/机器/新建（agent/模型）、发送 prompt、
                     权限、提问、搜索、终端生命周期、队列轮询、fork/rewind、usage 摘要、mode/goal/plan 控件
  package.json      只有 scripts.dev = bun serve.ts（零依赖、不装包）
```

## 凭据模式与鉴权（M3）

顶部鉴权条有两个可切换的 tab（`#tab-account` / `#tab-token`），状态栏 `#identity-badge` 始终显示当前身份：

| 模式 | 说明 |
|---|---|
| **账号登录**（默认） | 用户名 + 密码 +「登录」→ `POST /api/v1/auth/login` → `{accessToken, expiresAt, user:{id,username,namespace,createdAt}}`。`accessToken` 存 localStorage `berry_next_auth`，同时作为所有 REST 的 `Authorization: Bearer` 与 WS 的 `?token=`。随后 `GET /api/v1/auth/me` → `{user, scopes:"client", namespace}`，显示 `用户名 @ namespace`。 |
| **静态 Token（管理员）** | 旧流程：`BERRY_CLIENT_TOKEN` 填在 `#client-token` 输入框，点「连接 / 重连」。`GET /api/v1/auth/me` 返回 `{user:null, scopes:"admin"}` → 身份显示 `admin（管理员）`。`?token=` URL 参数会强制进入本模式。 |

- **首个用户注册引导**：账号登录面板里的「注册首个用户」按钮 → `POST /api/v1/auth/register {username, password, namespace?}`（namespace 省略 = `default`）。
  hub 只在**没有任何用户**时允许无 token 注册；成功后自动调用登录。
  已有用户后再点会得到 **403 `forbidden`**，界面提示「需要管理员 token」：
  先在「静态 Token（管理员）」tab 填管理员 token 并保存（输入即写 localStorage），再切回「账号登录」点「注册首个用户」
  —— web-next 会把已保存的静态 token 一并作为 `Authorization: Bearer` 发给 `/auth/register`（管理员可继续建用户）。
- **登录失败**：401 `invalid_credentials`（用户名或密码错误）显示在 `#auth-error`，不改变当前身份。
  若已保存的账号 token 失效/过期（reload 后 `/auth/me` 401），会清掉 `berry_next_auth` 并提示「登录已失效，请重新登录」。
- **登出**：「登出」→ `POST /api/v1/auth/logout`（用户 token → 204 吊销；admin 静态 token 为 no-op）→ 清 `berry_next_auth`、断开 WS、清空会话/机器/搜索，回到登录表单。
- **身份切换**：切换 tab / 登录 / 登出都是「先清掉旧身份作用域的状态（会话/机器/打开会话/搜索/WS）再按当前有效 token 重连」；
  WS URL 里若已带 `?token=` 会被替换成当前有效 token（`wsUrlWithToken`）。
- **localStorage 键**：
  - `berry_next_auth`：`{accessToken, expiresAt, username, namespace, userId}`（账号登录态，reload 恢复）
  - `berry.webnext.authMode`：`"account" | "token"`（上次使用的 tab）
  - `berry.webnext.token`：静态管理员 token（仅 token 模式）
  - `berry.webnext.wsUrl` / `berry.webnext.machineId` / `berry.webnext.agent`
- **URL 参数兼容**：`?token=<static>&ws=<ws-url>&machine=m1&agent=mock&session=<sid>`。
  `?token=` 出现即用静态 token 模式（并覆盖已存的静态 token）；不带 `?token=` 时按 `authMode` → 已存账号 → 已存静态 token 的顺序恢复。
  `?session=` 深链在身份激活后打开该会话。
- **namespace**：User 的 `GET /sessions`、`GET /machines`、`POST /sessions` 被 hub 钉在自身 namespace；新建会话无需传 namespace（自动生效），机器列表只显示同 namespace 的机器。Admin 看到全部。

## 搜索 UI（M3）

左侧栏顶部「搜索」块：输入 `q` 后 Enter 或点「搜索」。

- 全局搜索：`GET /api/v1/search?q=<q>&limit=20`（同源代理 + 当前有效 Bearer）→ `{sessions:[SessionDto], messages:[{sessionId,messageId,seq,role,snippet,createdAt,sessionTag?,sessionTitle?}]}`。
- 打开某个会话后，搜索框下方出现「仅当前会话」勾选；勾选后搜索走
  `GET /api/v1/sessions/{id}/messages/search?q=<q>&limit=20`（返回 `sessions: []`，只搜该会话消息）。
- 结果面板 `#search-panel` 替换会话列表显示（`#sessions-list` 隐藏），包含：
  - **命中会话**（`.search-session-btn`）：标题 / tag / machine / agent / status / 会话 id，点击 `openSession` 打开；
  - **命中消息**（`.search-msg-btn`）：role 徽标、sessionTitle / tag、`#seq`、时间、snippet（命中词用 `<mark>` 高亮）、sessionId / messageId，点击跳到该会话。
  - 状态行 `#search-status`：`搜索「q」· 会话 N · 消息 M`（范围搜索带 `· 仅当前会话`）。
  - 无结果：`.search-empty` 显示「没有找到匹配「q」的会话或消息」；错误（含 401）：状态行红字显示；账号模式遇 401 会清登录态并提示重新登录。
- **清空**：点「清空」、清空输入再搜、或输入框按 Esc → 恢复会话列表（`.session-item`），清空输入并取消「仅当前会话」勾选。
- **高亮是 XSS 安全的**：`renderHighlightedText` 只拆分文本节点并用 `h("mark", {}, ...)` 包裹，**从不使用 innerHTML**；
  snippet 里的原始 HTML（如 `<img onerror=...>`）按字面文本显示。
- 搜索是全文索引（MySQL ngram FULLTEXT，中文 ≥2 字词；用户消息在 prompt 投影时即写入索引），也支持会话 tag / title 子串匹配。

## 提问 / elicitation 交互卡片（M3）

底部输入框上方出现吸底卡片 `#questions-panel`（与 `#permissions-panel` 并列，二者可同时存在、互不遮挡），
数据源是 core `SessionView.questions: QuestionRecord[]`（serde camelCase）：
`{requestId, sessionId?, turnId?, toolCallId?, prompt?, fields?}`。
提问由 runner 的 ACP 适配器 `elicitation/create` 或 `cursor/ask_question` 产生
（`question.requested` → 卡片出现；`question.resolved` / `question.cancelled` → 卡片消失 + 结果状态行）。

**`fields` 形状 → 表单与提交的 `answers` 形状**：

| `fields` 形状 | 渲染 | 提交的 `answers`（POST body `{answers: …}`） |
|---|---|---|
| JSON Schema 对象：`{type:"object", properties:{…}, required:[…]}`（elicitation `requestedSchema`，如 mock agent 的 `{properties:{choice:{type:"string",title:"Pick one",oneOf:[{const:"A",title:"A"},{const:"B",title:"B"}]}}, required:["choice"]}`） | 每个属性一个控件，多属性可组合：`oneOf`/`anyOf`/`enum` → 选项按钮（选 `const`/值）；`type:"string"` → 文本输入；`boolean` → checkbox；`number`/`integer` → 数字输入；`type:"array"`（`items.oneOf/enum`）→ 多选按钮。`required` 标 `*`，未填点「提交回答」→ 卡片内提示「请填写必填项：…」且不发请求 | `{ choice: "A", … }`（按属性名；返回 `const` 原始值；未填的可选属性省略；boolean 为 true/false，数字为 Number） |
| Cursor `cursor/ask_question`：`fields.questions = [{id, prompt|question|title, options:[{id,label}], multiSelect?, required?}]` | 逐题渲染：有 `options` → 单选按钮（`multiSelect`/`allowMultiple`/`multiple` → 多选）；无 `options` → 文本输入。每题为必填，除非 `required:false`/`optional:true` | 裸映射 `{ [questionId]: ["selectedOptionId", …] }`（单选也是一个元素的数组）；文本题为 `{ [questionId]: "文本" }`。`berry-runner/src/acp.rs` 同时接受此裸映射与 `{answers:{…}}` 信封 |
| 纯 `fields.options: [...]`（elicitation 无 schema 但有 options）；或顶层 `oneOf`/`enum` | 单选选项按钮 | `{ answer: <选中值> }`（`const`/`value`/`id`） |
| 无 `fields`（简单 prompt） | 单个文本输入 | `{ answer: text }` |

**端点与语义**（`core-client.js::respondQuestion`）：

- `POST /api/v1/sessions/{sid}/questions/{requestId}`，body `{commandId?, answers?}` → `202 {commandId, state:"dispatched"}`；
  走同源代理 `/api/` + 当前有效 `Authorization: Bearer`（账号 token 或静态 admin token）。
- **提交**：`{answers: <上表对象>}` → runner 回 `{"action":"accept","content":<answers>}` 并 emit `question.resolved{requestId, answers}`。
- **「拒绝 / 跳过」**：发 `{answers: null}` → hub `RespondQuestionBody.answers: Option<Value>` 为 `None` → runner 回
  `{"action":"decline"}` 并 emit `question.cancelled{reason:"declined"}`。
  ⚠️ **不要用 `{}` 当拒绝**：空对象是非空 `Some({})`，会被当成 accept（空 content）。mock agent 的返回消息会变成 `answer:accept:{}` 而不是 `answer:decline`。
- 超时（默认 300s）/ turn 取消由 runner 分别 emit `question.cancelled{reason:"timeout"|"cancelled"}`。
- 错误（`409 runner_unavailable`、`404 session_not_found`、`401`、网络错误）：显示在卡片内 `.question-validation`
  （文案带「卡片保留，可重试」），卡片保留且按钮恢复可点；再次点提交/拒绝会重发。
- 202 之后卡片按钮进入「已收到 202，等待 question.resolved / question.cancelled 事件…」锁定态，直到 core 视图
  移除该问题（或 resync 后问题消失）。
- **结果状态行** `.question-outcome[data-resolution="resolved|cancelled|closed"]` 显示在卡片下方（保留最近 8 条）：
  含 requestId、prompt、`answers: {…}`（answer 时）与 `reason: declined/timeout/…`（cancelled 时）。
  来源：core `StateChange` 的 `question_resolved` / `question_cancelled`（只带 requestId，answers 取提交时本地快照）；
  若重新同步后问题直接从视图消失而没有事件，则回退记一行 `closed · reason: removed`。
- **requestId 跨 turn 可能重复**（mock agent 每轮都用 `q-req-1`）：同一个 pending 问题再次出现时会开启新 episode，
  清掉上一轮的 outcome 去重 / submitted / awaiting 状态，所以第二轮不会被上一轮锁住。
- 输入草稿按 `sessionId:requestId` 存在模块级 Map（`render.js::questionDrafts`），流式事件频繁重渲染不会清掉已输入内容；
  问题离开 pending 列表后草稿自动清理。
- 旧的 `#status-panel` 里「Questions（展示 only）」卡片已移除，提问只在这块可交互区域展示。

## 终端面板（/ws/v1/terminal，M3）

顶部连接条新增「终端」按钮 `#terminal-toggle-btn`，主区底部是 `#terminal-panel`（`hidden` 控制显示）：

- 结构：`pre#terminal-output`（输出区，等宽、可滚动）、`#terminal-input` + `#terminal-send-btn`（输入行，Enter 发送）、
  `#terminal-status`（状态徽标：未连接 / 连接中… / 已连接 / 已退出 / 已关闭 / 错误）、`#terminal-exit`（退出码/信号）、
  `#terminal-error`（错误横幅）、`#terminal-close-btn`（「关闭终端」）。
- 会话与凭据：总是用**当前打开的会话** `state.selectedSessionId` + **当前有效 token**（账号模式 accessToken / 静态 token）。
  没有会话或没有 token 时点「终端」只给 toast 提示，不发 WS。
- **WS URL 推导**（`terminal.js::deriveTerminalWsUrl` / `buildTerminalWsUrl`）：从顶部连接条的 WS URL（`state.wsUrl`，
  默认来自 `/config`）出发，把 `/ws/v1/client` 换成 `/ws/v1/terminal`（其它 `/ws/v1/<x>` 路径同法替换；
  没有 `/ws/v1/` 路径则用同 host 拼 `/ws/v1/terminal`），再附 `?token=<有效 token>&sessionId=<sid>`：

  ```
  ws://127.0.0.1:18897/ws/v1/terminal?token=ct&sessionId=sess_...
  ```

- **帧流**（协议见 `rust/docs/protocol-v1.md` §10；帧为 `{method, params}` JSON）：
  1. WS `open` → 发 `terminal.open {terminalId: crypto.randomUUID(), sessionId, cols: 120, rows: 30}`；
  2. 收 `terminal.opened {terminalId, sessionId, cols, rows, shell?}` → 状态 `已连接`，启用输入并 focus；
  3. 收 `terminal.output {terminalId, data}` → `atob(data)` → `Uint8Array` → `TextDecoder`（流式 UTF-8）解码 →
     粗略剥 ANSI 后追加到 `pre#terminal-output`（自动滚到底）；
  4. 输入行 Enter（或点「发送」）→ 发 `terminal.input {terminalId, data}`，其中 **`data = base64(UTF-8 bytes of (行内容 + "\n"))`**
     （base64 是 RFC 4648 标准带 padding、无换行；换行在 base64 之前，不是拼在 base64 字符串后面）；
  5. 收 `terminal.exit {terminalId, exitCode?, signal?}` → 输出区追加 `[exited code=<exitCode|"null"> signal=<signal|"null">]`，
     状态变 `已退出`、禁用输入；
  6. 收 `terminal.error {terminalId?, code, message}`（如 `runner_unavailable` / `session_not_found` / `terminal_exists`）→
     输出区追加 `[terminal.error …]`、显示 `#terminal-error`、toast、状态 `错误` 并关闭 WS；
  7. 点「关闭终端」→ 发 `terminal.close {terminalId}`，等 hub 的 `terminal.exit{exitCode:null,signal:null}`（≤600ms 兜底）→
     输出区留下 `[exited code=null signal=null]`（若事件没来则 `[closed]`）、状态 `已关闭`、禁用输入、清掉 `terminalId`；
     面板保持显示（可看到关闭提示与残留输出），再点顶部「终端」按钮会开一个全新 shell。
- 「终端」按钮语义：面板隐藏 → 显示并连接新终端；面板显示且终端连接中/已连接 → 发 `terminal.close` 并关闭 WS + 隐藏面板；
  面板显示但已关闭/已退出/错误 → 重连新终端。
- **自动关闭旧终端**：
  - 切换会话（`openSession` 到不同 sessionId）→ 关闭旧终端 WS + 清空状态 + 隐藏面板；
  - 登出 / 切换身份 / 身份失效（`resetIdentityScopedState`）→ 同上；
  - 客户端主 WS 断开/重连（`conn-status` 不再是 `已连接`）→ 同上（hub 在 client 断开时会清理其 terminals 并通知 runner close）。
- **WS 断开**：非主动关闭（握手失败 / 网络断 / hub 挂了）→ 状态 `错误` + `#terminal-error` 显示「终端 WS 已断开（…）」+
  输出区追加 `[disconnected …]`，禁用输入。
- 输出上限 **200,000 字符**（~200KB ASCII）；超出保留尾部并在开头写一行 `[…输出过大，已截断…]`。
- **ANSI 处理与局限**（不做 xterm 完整解析）：`stripAnsi` 只剥常见转义——OSC（`ESC ] … BEL/ST`）、CSI（`ESC [ … m/K/H/J` 等）、
  charset select（`ESC ( X`）与其它 2 字节 ESC。**不渲染颜色 / 光标移动 / 全屏 TUI（vim、htop、less 等）**，不模拟
  `\r` 进度条覆写与退格（`zsh` 的 `\r \r\r` 之类会原样以控制字符/空格留在输出里，但命令输出行可读）。
  固定尺寸 120×30（不发 `terminal.resize`）；**无滚动回放、无重连 reattach**（协议本身不实现：WS 断=PTY 关，重开就是新 shell）。
  多字节 UTF-8 被拆到相邻 `terminal.output` 帧时由流式 `TextDecoder` 拼接（正常）；帧损坏/非法 base64 静默忽略。

## M4：队列面板 · Fork/Rewind · 新建会话模型/agent · usage 摘要

所有端点与前文相同：浏览器走同源 `/api/v1/...`（`serve.ts` 代理到 `HUB_URL`），带当前有效 `Authorization: Bearer`。

### 1. 新建会话（机器 / agent / 模型选择）

新建会话区（左侧栏 `.new-session`）现在是三行：

| 控件 | 说明 |
|---|---|
| `#new-session-machine`（`<select>`） | 来自 `GET /api/v1/machines`（`state.machines`，**online 优先排序**）；选择后同步 `state.machineId`（与左侧机器列表/顶部 Machine ID 一致）。 |
| `#new-session-agent`（`<input list="new-session-agent-options">`） | 默认 `mock`，可编辑下拉/自由文本（datalist 预置 `mock/acp/claude/codex/pi/dsh/gemini/cursor/opencode`）。与顶部连接条 `#agent` 双向同步并写入 localStorage `berry.webnext.agent`。 |
| `#new-session-model`（`<select>`） | 首项固定「默认（不指定）」（value `""`）。其余选项来自 `GET /api/v1/models?agent=<agent>`：`{models:[{id,name,provider?,group?,description?,agents?,contextWindow?,...}],source,updatedAt?}`（hub 已按 `agent` 过滤：该 agent 显式列出的模型 + 通用 `agents:null` 模型；未知 agent 返回空列表 200）。选项 value = 模型 `id`。 |
| `#tag` + `#new-session-btn` | 沿用；`POST /api/v1/sessions` body = `{machineId, agent, model?, tag?}`（只有选了模型才带 `model`）。成功后刷新会话列表 + 机器列表并打开新会话。 |

- **模型拉取时机**：登录/鉴权激活后（`activateIdentity`）、以及切换 agent 输入时（防抖 250ms）。请求失败（401/5xx/网络）**静默退化**为仅「默认（不指定）」，不弹错误；切换 agent 时保留仍存在的已选模型，否则重置为空。
- 注意：内置目录 `mock` 不是任何模型的 `agents`，所以 `GET /models?agent=mock` 合法返回 `{models:[]}`——只有「默认（不指定）」；切到 `claude`/`codex`/`gemini` 等才有模型项。

### 2. 队列面板 `#queue-panel`（输入框上方，当前会话时显示）

- 数据源：`GET /api/v1/sessions/{sid}/queue` → `{items:[{clientMessageId, commandId?, prompt?, enqueuedAt}]}`（FIFO，持久化 MySQL 队列）。
- 刷新时机：
  - 打开会话完成后（`openSession`）；
  - 每次发送 prompt 成功后（`POST /prompt` 返回 `state:"queued"` 时还会 toast 提示「prompt 已排队」）；
  - core 状态变更里出现 `prompt_*` / `turn_started` / `turn_ended` 时防抖 ~200ms；
  - 面板「刷新队列」按钮 `#queue-refresh-btn`；
  - 当前会话期间 **2s 轮询兜底**；`document.hidden` 时轮询跳过（页面隐藏时不打请求）；切换会话/登出/身份切换时清空并作废旧请求（`requestSeq`）。
- 每项渲染：`prompt` 截断 80 字符（`title` 保留全文）、`clientMessageId`（`li.queue-item[data-client-message-id]`）、`commandId`、`enqueuedAt` 时间；按钮：
  - **「取消排队」**（`.queue-cancel-btn`）→ `POST .../queue/{clientMessageId}/cancel` → 200 `{clientMessageId, state:"cancelled"}` → 刷新队列（项消失）；
  - **「插队(steer)」**（`.queue-steer-btn`）→ `POST .../queue/{clientMessageId}/steer` → 200 `{clientMessageId, state:"steered"}`（有活跃 turn 时 hub 先 cancel 当前 turn 再立即派发该项）→ 刷新队列 + core 后续收到 `prompt.steered`/`prompt.consumed`；
  - 错误（`409 not_queued` / `404 queued_prompt_not_found` / `401` / 网络）：行内 `.queue-row-error` + 面板级 `#queue-error` 显示错误文案（`formatApiError`）并刷新队列；成功/失败都不会让页面崩溃。
- 空队列时仍显示面板头 `排队中的 prompt (0)` 与说明行（便于确认面板在工作）。

### 3. Fork / Rewind `#session-actions`（会话头下方的操作条，当前会话打开时显示）

- **Fork** `#fork-btn`：`POST /api/v1/sessions/{sid}/fork` body `{}` → 200 `{session}`（新会话 `id` 不同，带 `metadata.forkedFrom`/`forkedAtSeq`，历史事件/消息/工具/plan 被复制）。
  成功后 `refreshSessions()` 并自动 `openSession(newId)`（新会话 id 进地址状态、时间线显示复制的消息/工具卡/plan、侧栏出现新会话）。请求进行中按钮禁用并显示「Fork 中…」，防重复点击并发。
- **Rewind** `#rewind-seq`（`<input type="number" min=0>` 默认值 = 当前 core `cursor.seq`（退化 `view.lastSeq` / `sessionMeta.lastSeq`，没有则 `0`）；用户编辑后 `dirty=true` 不再被默认值覆盖；切换/成功后恢复默认）+ `#rewind-btn`：
  `POST /api/v1/sessions/{sid}/rewind` body `{toSeq}` → 200 `{session}`（`epoch+1`、`lastSeq:0`）。
  - 成功后 hub 向订阅者广播 `hub.snapshot-required{sessionId, reason:"epoch_changed"}`；`core-client.js` 走既有 resync
    （`resetSessionForResync` → 重新拉 `snapshot` + `messages` → 重新 `subscribe`），UI 不报错；
    `sessionMeta`/`refreshSessions()` 更新，会话头与状态区 `epoch N` 优先显示 REST `sessionMeta.epoch`（新 epoch 暂无事件时 core view 可能仍是 epoch 0 / 未重建前）；
  - 活跃 turn 时返回 **409 `turn_active`** → `#session-action-error` 显示 `Rewind 失败: 409 turn_active: ...`（同时 toast 错误）；
  - 非负整数校验在本地先做（`toSeq` 空/非整数/负 → 本地错误提示，不发请求）；非法越界由 hub 返回 400 `invalid_request` 行内显示。
- 操作条右侧 `#session-action-note` 显示「已 Rewind 到 seq N → epoch E」「已 Fork 自 old → new」等提示；`#session-action-error` 仅在出错时显示。

### 4. usage 用量摘要 `#usage-summary`（防御性）

- 打开会话后（以及 core 收到 `usage_changed` / `message_settled` / `turn_ended` 后防抖 ~700ms）请求
  `GET /api/v1/usage?sessionId=<sid>`（Bearer）。
- 200 且响应含数字字段时，在状态区 meta 行下方显示一行：
  `Usage: in <inputTokens> / out <outputTokens> / cache <cacheReadTokens> / total <totalTokens> · <events> events`
  （`title` 为 `byModel` 的逐模型明细）。渲染实现 `render.js::renderUsageSummaryEl`。
- **404 / 5xx / 网络错误一律静默**：清掉摘要并隐藏，不 toast、不写 `#composer-error` / `#session-action-error`、无 pageerror（端点未上线时页面其他功能不受影响）。
- 注：当前 mock agent 不 emit `usage.updated`，所以测试堆栈里 usage 端点返回 200 但各计数为 0（`in 0 / out 0 / ... · 0 events`）；有真实 usage 事件时显示实际数字。

## M5：模式 / Goal / Plan 审批控件 + snapshot `state` 投影（B6f/B6h）

所有端点与前文相同：浏览器走同源 `/api/v1/...`（`serve.ts` 代理到 `HUB_URL`），带当前有效 `Authorization: Bearer`；
失败统一用 `formatApiError`（含 hub `{error:{code,message}}` 的 `status code: message`）显示行内错误 + toast。

### 1. snapshot `state` 投影消费

- `GET /api/v1/sessions/{id}/snapshot` 响应新增 `state` 字段（store `SessionStateProjection`，camelCase，
  字段对齐 `SessionView`：`state/mode/goal/goalCommands/plan/workflows/background/subagents/
  pendingPermissions/questions/usage/usageRoundSummaries/rateLimit/activeTurn/turns/errors/notices/
  compactions/prompts/waiting/tools/images/diffs`）。
- `core-client.js::_loadSnapshot`：先逐条喂 `recentEvents`（派生 `messages`/`streams`），再调用 wasm
  `applySnapshotStateJson(sessionId, JSON.stringify(snap.state))` 把投影作为 snapshot 游标处的**权威基线**覆盖
  派生字段；时间线（`messages`/`streams`）来自 `recentEvents` 重放，保留不动。之后按 `cursor` 订阅，
  游标之后的实时事件在原基线之上正常折叠。
- 旧 hub 无 `state` 字段时跳过 overlay（向后兼容）；`state` 为空对象/默认投影时也安全。
- `SessionView` 新增 `goalCommands`、`usageRoundSummaries`、`rateLimit` 字段（供 goal 历史/用量展示）。

### 2. 会话模式条 `#mode-bar`（会话头下方，当前会话时显示）

- 控件：`#mode-permission`（权限模式下拉）、`#mode-interaction`（交互模式下拉）、`#mode-apply-btn`（应用模式）、
  `#mode-note`（成功提示）、`#mode-error`（行内错误）。
- 下拉选项 = 规范模式词表（`default/acceptEdits/auto/bypassPermissions/plan/ask/debug/autoReview/read-only/
  safe-yolo/yolo/request-review/always-proceed`，与 hub `modes.rs` 一致）+ 当前值（若不在词表里也保留）；
  当前值为空时显示「（未设置）」占位。初始值取 `view.mode.permissionMode/interactionMode`，退化
  `sessionMeta.permissionMode/interactionMode`。
- 点击「应用模式」→ `POST /api/v1/sessions/{id}/mode`，body 只带**与当前值不同**的轴
  （`{permissionMode?, interactionMode?}`）；请求中下拉与按钮禁用。
- 成功：用响应 `{session, mode, dispatched, commandId}` 更新 `sessionMeta` / `client.sessionMeta`，清空草稿，
  显示 `已更新模式（已下发 runner / 仅记录到会话）`；hub 广播的 `session.mode.changed` 事件（core
  `StateChange.session_mode_changed`）也会同步 `sessionMeta` + `view.mode` 并清除草稿。
- 失败（400 `invalid_request`/`invalid_permission_mode`/`invalid_interaction_mode`、401、404、409
  `machine_capability_mismatch`）：`#mode-error` 行内显示 `设置模式失败: 400 invalid_permission_mode: ...` + toast，
  `state.modeAction.error` 保留到下次操作/切换会话。
- 状态区 meta 行同时继续显示 `mode/perm/interaction` 文本。

### 3. Goal 区 `#goal-card`（状态区顶部卡片）

- 数据源：`view.goal`（`GoalRecord`：objective/status/tokensUsed/tokenBudget/timeUsedSeconds/iterations/
  checks/confidence/origin/lastReason/goalId）→ 沿用 `goal-banner` 横幅；`view.goalCommands`（最近 5 条倒序，
  可折叠 `<details>`：action/executedLocally/objective/timestamp/seq#）。
- 控件（无当前 goal 时也显示，便于设置/刷新）：
  - `#goal-objective-input`（objective，必填 ≤4000）、`#goal-budget-input`（tokenBudget，可选非负整数）、
    `#goal-set-btn`「设置目标」→ `POST /goal {command:"set", objective, tokenBudget?}`；
  - `#goal-show-btn`「刷新 (show)」→ `POST /goal {command:"show"}`（hub 本地执行 `locally_executed`，不需要 runner）；
    成功后 toast 并 `client.requestResync("goal_show")` 刷新快照；
  - `#goal-pause-btn`「暂停」/ `#goal-resume-btn`「恢复」/ `#goal-clear-btn`「清除」→
    `POST /goal {command:"pause"|"resume"|"clear"}`（无当前 goal 时禁用）。
- 本地校验：objective 为空/超长、tokenBudget 非整数或 <0 → `state.goalAction.error` 行内显示（不发请求）。
- 成功：`set` 清空 objective/budget 草稿；toast `goal set 已提交（dispatched），等待 goal.updated / goal.cleared 事件…`；
  UI 以 `goal.command` / `goal.updated` / `goal.cleared` 事件（`view.goal`/`view.goalCommands`）为准更新。
- 失败（409 `turn_active`/`goal_conflict`/`goal_not_found`/`runner_unavailable`，400，401，404）：`#goal-error` 行内
  `Goal <command> 失败: 409 turn_active: ...` + toast，卡片保持可重试。
- 输入草稿存在 `render.js::goalDrafts`（按 sessionId），流式重渲染不丢。

### 4. Plan 审批（`card-plan` 内）

- 当 `view.plan` 是待决提案（`kind` 为空或 `proposed_plan`，且 `status` 为空/`pending`/`proposed`；与 hub
  `respond_plan` 的 `plan_not_proposed` / `plan_resolved` 判定一致）时，在 entries / markdown 下方渲染：
  `#plan-approve-btn`「批准 (Approve)」、`#plan-feedback-input`（拒绝反馈，可选 ≤4000）、
  `#plan-reject-btn`「拒绝 (Reject)」。
- Approve → `POST /api/v1/sessions/{id}/plan/approve {planId, decision:"approve"}`；
  Reject → `{planId, decision:"reject", feedback?}`（feedback 非空才带）；202 后 toast
  `已提交 plan 批准/拒绝（202 dispatched），等待 plan.updated 事件…`，状态由 `plan.updated{status:"approved"|"rejected"}`
  事件（`view.plan`）驱动；已决议（approved/rejected）或非提案（`todo_list` 等）不再显示按钮。
- 失败（409 `stale_plan`/`plan_not_proposed`/`plan_resolved`/`runner_unavailable`，400，401，404）：
  `#plan-error` 行内显示 + toast；拒绝反馈草稿保留可重试。
- 草稿 `render.js::planFeedbackDrafts`（按 `sessionId:planId`），提交成功后清空。

### 5. 状态区渲染补缺（`renderStatusPanel`）

- Workflow 卡（name/status/background/jobId/phases/agents/returnValue/error）；
  Background 列表（label/kind/status/awaited/needsUserAction/exitCode/command/description/outputPath）；
  Subagents 列表（新增显示 parentAgentId / origin / driver，连同 agentType/model/status/tokens/result/error）；
  Compactions；Errors（含 resolved/retry）；Notices；prompt 投递状态；usage——均来自 `SessionView`。
- 已知未做：`view.images` / `view.diffs` 仍未在薄前端展示（字段在 view/state 投影里保留）。

## 为什么需要同源代理

`berry-hub` **不发 CORS 头**，浏览器从 `http://127.0.0.1:3000` 直接 `fetch(http://127.0.0.1:8787/api/...)`
会被浏览器拦下。所以：

- 浏览器所有 REST 调同源 `/api/v1/...`（以及 `/health`），`serve.ts` 转发到 `HUB_URL`，
  透传 method / `Authorization` / body，回传 status / `content-type` / body。
- 浏览器 WebSocket 直连 hub：`ws://127.0.0.1:8787/ws/v1/client?token=<有效 token>`；
  `serve.ts` 也提供 **`/ws/*` WebSocket 透传代理**（client/runner/terminal），所以 `wsUrl` 可以指向 web 自身
  同源 `/ws/v1/client`（本地 `BERRY_PUBLIC_URL=http://127.0.0.1:3000` 或反代后 `https://域名` → `wss://域名/ws/v1/client`），
  由 serve.ts 转发到 `HUB_URL` 对应 WS。
- `serve.ts` 还提供 `GET /config`（`{hubUrl, wsUrl}`）：`wsUrl` 优先 `BERRY_PUBLIC_URL`
  （`http→ws`/`https→wss`）、其次 `X-Forwarded-Proto`+`Host`（nginx TLS 后生成 `wss://公网域名/ws/v1/client`）、
  最后由 `HUB_URL` 推出；页面默认把顶部 WS URL 填成它；没有 `/config` 时回落到 `ws://127.0.0.1:8787/ws/v1/client`。
- 浏览器 REST 走同源 `/api/*`、`/health` 代理，`Authorization` 原样透传；独立打包时可用 `BERRY_WEB_PKG_DIR`
  指定 wasm `pkg` 目录（默认 `../rust/crates/berry-client-wasm/pkg`，若不存在则用同目录 `./pkg`，
  对应 `build-release.sh --host` 产出的 `dist/web/` 结构）。

## 启动步骤（仅原型本地调试 → 非产品、不部署）

> 默认 `quickstart.sh up` **不会**启动本原型（`WEB_ENABLED=0`）；仅在本地验证 Rust 协议时显式 `--prototype-web` 或按下面步骤手动起 hub/runner/serve.ts。生产/迁移路径不使用本目录。

### 1. 临时 MySQL 库

```sh
docker exec berry-mysql8-test mysql -uroot -proot -e \
  "DROP DATABASE IF EXISTS berry_test_web_1; CREATE DATABASE berry_test_web_1 CHARACTER SET utf8mb4;"
```

（测试库 `berry_test_web_<n>` 用完后 `DROP DATABASE berry_test_web_<n>;` 清理。首用户注册依赖空库 —— 库里有用户后
`POST /auth/register` 无 token 会 403，需要重建库或带管理员 token。）

### 2. 起 hub（默认端口 8787，可换空闲端口）

```sh
BERRY_HUB_BIND=127.0.0.1:8787 \
BERRY_HUB_MYSQL_URL='mysql://root:root@127.0.0.1:33307/berry_test_web_1' \
BERRY_RUNNER_TOKEN=rt \
BERRY_CLIENT_TOKEN=ct \
/Users/murongcheng/.cargo-target/debug/berry-hub
```

- runner token = `rt`，**client token = `ct`**（静态 Token 模式填 `ct`）。
- 账号 token TTL 默认 30 天，可用 `BERRY_AUTH_TOKEN_TTL_DAYS` 调整。
- 验证：`curl -s http://127.0.0.1:8787/health` → `{"status":"ok","version":...,"protocolVersion":1,"apiVersion":1,"dbOk":true}`。
- 鉴权接口（同源代理下把 host 换成 `http://127.0.0.1:3000` 即可）：
  ```sh
  # 首个用户注册（仅无用户时无需 token；返回 201 {user}）
  curl -s -X POST http://127.0.0.1:8787/api/v1/auth/register \
    -H 'content-type: application/json' -d '{"username":"u1","password":"password123"}'
  # 登录（返回 200 {accessToken, expiresAt, user}；错密码/不存在 → 401 invalid_credentials）
  curl -s -X POST http://127.0.0.1:8787/api/v1/auth/login \
    -H 'content-type: application/json' -d '{"username":"u1","password":"password123"}'
  # 当前身份（用户 → {user, scopes:"client", namespace}；静态 admin token → {user:null, scopes:"admin"}）
  curl -s http://127.0.0.1:8787/api/v1/auth/me -H "Authorization: Bearer <accessToken 或 ct>"
  # 登出（用户 token 吊销 → 204）
  curl -s -o /dev/null -w '%{http_code}\n' -X POST http://127.0.0.1:8787/api/v1/auth/logout \
    -H "Authorization: Bearer <accessToken>"
  # 搜索（需 client 鉴权；q 必填 1-200 字符）
  curl -s 'http://127.0.0.1:8787/api/v1/search?q=zebra&limit=20' -H "Authorization: Bearer <accessToken>"
  curl -s 'http://127.0.0.1:8787/api/v1/sessions/<sid>/messages/search?q=zebra&limit=20' -H "Authorization: Bearer <accessToken>"
  ```

### 3. 起 runner（mock agent）

```sh
/Users/murongcheng/.cargo-target/debug/berry-runner run \
  --hub ws://127.0.0.1:8787/ws/v1/runner \
  --token rt \
  --machine-id m1 \
  --namespace default \
  --agent "mock:/Users/murongcheng/.cargo-target/debug/berry-test-mock-agent --permission --delay-ms 60" \
  --permissions defer
```

- `--namespace default`：machine `m1` 属于 `default` namespace（账号用户 `u1` 默认也在 `default` 才能看到它）。
- `--permissions defer`：mock agent 带 `--permission` 时先发 `session/request_permission`，runner 发
  `permission.requested` 事件并在 300s 内等客户端回答；页面「需要审批」按钮会
  `POST /api/v1/sessions/{sid}/permissions/{requestId} {optionId}`（走同源代理 + Bearer）。
- `--question`：mock agent 在 message chunks 之后、第一个 tool_call 之前发 `elicitation/create`
  （schema 见「提问 / elicitation 交互卡片」），runner 发 `question.requested` 并等 `hub.command.respond_question`
  （默认 300s 超时，`BERRY_RUNNER_QUESTION_TIMEOUT_MS` 可覆盖）。
- 不要权限审批/提问时把 `--permission`/`--question` 去掉即可。
- 机器 `m1` 上线后 `GET /api/v1/machines` 里能看到（`onlineState: "online"`，`capabilities.terminal: true`；User 只看到同 namespace 的机器）。

### 4. 起 serve.ts

```sh
cd /Users/murongcheng/code/berry-bot/web-next
WEB_PORT=3000 HUB_URL=http://127.0.0.1:8787 bun serve.ts
# 或：WEB_PORT=3000 HUB_URL=http://127.0.0.1:8787 bun run dev
```

env：

| 变量 | 默认 | 说明 |
|---|---|---|
| `WEB_PORT` | `3000` | 监听端口 |
| `WEB_HOST` | `127.0.0.1` | 监听地址（`0.0.0.0` 可对外） |
| `HUB_URL` | `http://127.0.0.1:8787` | `/api/*` 与 `/health` 的代理目标，也决定页面默认 WS URL |

### 5. 浏览器操作流程

**A. 首次使用 / 账号登录（多用户流程）**

1. 打开 `http://127.0.0.1:3000/`：默认「账号登录」tab（`#tab-account` 激活），身份徽标 `未登录`，
   表单：用户名 `#login-username`、密码 `#login-password`、Namespace `#register-namespace`（注册可选，默认 `default`）、
   「登录」`#login-btn`、「注册首个用户」`#register-btn`。
2. 测试账号步骤（新库）：填用户名 `u1`、密码 `password123`（≥8 位）→ 点「注册首个用户」
   → `POST /auth/register`（201）→ 自动 `POST /auth/login`（200）→ `GET /auth/me` → 身份徽标与 `#account-who` 显示 `u1 @ default`，
   WS 自动连接（`#conn-status` = `已连接`），机器列表出现 `m1`，会话列表加载。
   - 不点注册、直接点「登录」：无用户时 401 → `#auth-error` 显示错误并提示可点「注册首个用户」。
   - 已有用户时点「注册首个用户」：403 → 提示需要管理员 token 注册。
3. 点「新建会话」（可填 `#tag`）：`POST /api/v1/sessions {machineId, agent, tag?}`，自动打开新会话。
4. 输入 prompt，Enter（Shift+Enter 换行）或点「发送」：
   - 立即本地乐观追加用户消息 + 清空输入框；
   - `POST /api/v1/sessions/{sid}/prompt {prompt, clientMessageId: crypto.randomUUID()}`（同源代理 + Bearer）；
   - 失败（如 `409 runner_unavailable`）回滚乐观消息、恢复输入内容并在输入框上方显示错误；
   - 成功后 WS 推进事件（`turn.started`、`message.delta/settled`、`tool.*`、`plan.updated`...），流式文本、工具卡、计划实时更新。
5. 若出现审批请求（`permission.requested`）：底部输入框上方出现 **需要审批** 卡片：title/kind/toolCallId + 选项按钮
   （`allow_*` 绿色、`reject_*` 红色）。点击 → `POST /api/v1/sessions/{sid}/permissions/{requestId} {optionId}`；
   `permission.resolved` 事件把卡片移除。mock agent 随后产出 assistant `Hello world`、thinking、`read_file` 工具卡与 Plan。
6. 「登出」→ `POST /auth/logout`（204）→ 清 `berry_next_auth`、断开 WS、清空列表/搜索，回到登录表单（`未登录`）。
   - 错误密码登录：`#auth-error` 显示 `401 invalid_credentials` 提示，身份不变。
   - 正确密码登录（点击或在密码框按 Enter）：恢复 `u1 @ default`、自动连接、会话列表恢复。
   - 刷新页面（不带 URL 参数）：localStorage 恢复登录态并自动连接。
7. **提问卡片**：mock agent 加 `--question` 时，一轮里会在权限请求之后发 `elicitation/create`
   （schema `{ properties: { choice: { type:"string", title:"Pick one", oneOf:[{const:"A",title:"A"},{const:"B",title:"B"}] } }, required:["choice"] }`）：
   底部出现「需要回答」卡片（prompt「Pick one」+ A/B 选项按钮 +「提交回答」/「拒绝 / 跳过」）。
   未选先点提交 → 卡片内提示「请填写必填项：Pick one」；选 A 点「提交回答」→ `POST .../questions/q-q-req-1 {answers:{choice:"A"}}`（202）
   → 卡片消失 + 结果行 `resolved … answers: {"choice":"A"}`，mock agent 把 `answer:accept:{"choice":"A"}` 接在
   `Hello world` 后面，随后工具卡/Plan 完成。点「拒绝 / 跳过」→ `{answers:null}` → `question.cancelled{reason:"declined"}`，
   消息里出现 `answer:decline`。详见「提问 / elicitation 交互卡片」。
8. **终端面板**：点顶部连接条「终端」按钮 → 主区底部出现终端面板 → 输入行敲 `echo BERRY_TERM_OK` 回车 →
   `pre#terminal-output` 出现该行；`pwd` → 出现 shell 当前路径；点「关闭终端」→ 状态 `已关闭` + 输出 `[exited code=null signal=null]`。
   切换会话/登出/断开重连会自动关掉旧终端。详见「终端面板」。

**B. 管理员静态 Token（兼容旧流程）**

1. 点顶部「静态 Token（管理员）」tab（或直接打开 `/?token=ct`）。
2. `#client-token` 填 `ct`（`BERRY_CLIENT_TOKEN`）→ 点「连接 / 重连」。
3. `GET /auth/me` 返回 admin → 身份徽标 `admin（管理员）`，已连接，会话列表显示全部 namespace 的会话（可打开 u1 的会话）。
4. 该模式下「登出」按钮不显示（静态 token 无状态、无吊销概念）；切回「账号登录」tab 时若账号仍登录则自动以其 token 重连。

**C. 搜索**

1. 左侧栏「搜索」框（`#search-input`）输入词，Enter 或「搜索」。
2. 结果面板替换会话列表：命中会话（标题/tag/id）+ 命中消息（role、snippet 高亮 `<mark>`、#seq、时间、sessionId），点击任一条打开对应会话。
3. 会话打开后可勾选「仅当前会话」（`#search-current-session`）再做范围搜索。
4. 搜无结果词 → 空态「没有找到匹配「q」的会话或消息」；点「清空」（或清空输入再搜 / Esc）恢复会话列表。

## 数据流（core-client.js）

- wasm 初始化：`import init, { BerryCoreWasm, protocolVersion, apiVersion, coreVersion } from '/pkg/berry_client_wasm.js'; await init();`
  （默认 init 从同目录 `/pkg/berry_client_wasm_bg.wasm` 取 wasm，`serve.ts` 以 `application/wasm` 提供）。
- `openSession(sessionId)`：
  1. `GET /api/v1/sessions/{id}/snapshot` → **逐条** `recentEvents[i]` 调 `applyEventJson(JSON.stringify(event))`；
     若响应带 `state` 投影再调 `applySnapshotStateJson(sessionId, JSON.stringify(state))` 覆盖派生字段
     （`messages`/`streams` 保留）；保存 `snapshot.cursor` 作为订阅游标。注意 hub 的 snapshot 响应是
     `{session, cursor, recentEvents, state?}`，**不是** `applySnapshotJson` 期望的派生 `SessionSnapshot` 形状，
     所以 web 端不用 `applySnapshotJson`，而是喂事件 + `state` overlay 让 core 派生 `SessionView`。
  2. `GET /api/v1/sessions/{id}/messages` → 存 `restMessages`（只渲染 role=user 的行）。
  3. 连接 WS（若未连）：`client.hello {protocolVersion, apiVersion, clientKind:"client", clientVersion, capabilities}`
     → `hub.welcome` → `client.subscribe {sessionId, after: {epoch, seq}}`（hub 先 replay 后注册实时订阅）。
  4. 每收到一条 WS 文本帧：
     - `hub.event` → `ingestHubFrameJson(text)`；core 产生 state changes 就回调 UI 刷新；
     - `hub.snapshot-required` / `hub.event-gap` → core 标记 `needs_resync`（`ingestHubFrameJson`）→ 触发 resync；
     - `hub.subscribed` → 更新 cursor；`hub.welcome` → 连接就绪；`hub.error` / RPC error → 顶部「最近错误」。
  5. **resync**（core 报 `needs_resync`（如 seq 缺口/stream 偏移不匹配）或收到 snapshot-required/gap）：
     `core.resetSessionForResync(sid, reason)`（清派生状态 + seen ids）→ 重新拉 snapshot + messages →
     重新喂 `recentEvents` → 重新 `client.subscribe {after: 最新 cursor}`；resync 期间到达的 `hub.event`
     先缓冲，结束后回放（core 按 `eventId` 幂等去重）。
     ⚠️ 同理，**拉取并喂 snapshot 期间（`openSession` 与 resync）到达的 `hub.event` 也必须缓冲**：
     否则实时事件会先把 core 的 cursor 推到高 seq，随后 snapshot 里更旧的 `recentEvents` 会被
     core 以 `seq <= cursor.seq` 跳过，派生视图就只剩那一条实时事件（`_bufferingSnapshot` 标志）。
  6. **断线**：任何非主动关闭 → 状态显示「重连中」+ 原因，**2 秒后自动重连**；重连 welcome 后
     重新拉当前会话 snapshot + messages 并重新 subscribe（`_needsReconnectResync`）。
  7. **身份切换**：`CoreClient.clearSession()` 丢掉当前会话/游标/REST 消息/缓冲帧；`disconnect()` 停掉重连循环。
     切换/登录/登出时 `main.js` 先 `disconnect()` + `clearSession()` 再按新 token `configure({wsUrl, token})` + `connectNow()`；
     `wsUrlWithToken` 会**替换** URL 里已有的 `?token=`，保证 WS 用的是当前有效 token。
- `respondQuestion(sid, requestId, answers)`：`POST /api/v1/sessions/{sid}/questions/{requestId}`，body `{answers}`；
  `answers: null`（拒绝/跳过，发 `{answers: null}`）或答案对象（接受）。202 后靠 core `StateChange`
  `question_resolved` / `question_cancelled` 推进 UI（`main.js::handleCoreChanges` 记结果状态行）。
- 终端面板不经过 CoreClient：`src/terminal.js::TerminalPanel` 自己开 `/ws/v1/terminal` WS（见「终端面板」）。
- 注意：wasm 的 `setListener` 回调里**不能**再调同一个 `BerryCoreWasm` 实例的方法（wasm-bindgen 借用检查），
  所以回调只 `queueMicrotask` 通知 UI，下次 rAF 渲染时再读 `sessionViewJson` / `snapshotJson`。

## 渲染数据来源与去重（render.js）

- `sessionViewJson(sid)` → `SessionView`（真实 serde camelCase 字段）：`sessionId, epoch, cursor,
  lastSeq, title, state, mode, needsResync, resyncReason, messages, streams, tools,
  pendingPermissions, questions, plan, goal, goalCommands, workflows, background, subagents, usage,
  usageRoundSummaries, rateLimit, activeTurn, turns, errors, notices, compactions, prompts, waiting, images, diffs`。
  - `questions: QuestionRecord[]`（`requestId, sessionId, turnId, toolCallId, prompt, fields`）现在渲染为可交互的吸底
    卡片：`renderQuestions(el, {sessionId, questions, busyRequestId, awaiting, errors, outcomes, onSubmit, onDecline})`；
    结果状态行来自 main.js 的 `questionOutcomes`（core `StateChange` 的 `question_resolved` / `question_cancelled` 驱动）。
  - `core-client.js::respondQuestion(sessionId, requestId, answers)`：`answers === null/undefined` 发 `{answers: null}`（拒绝），
    否则发 `{answers: <对象>}`（接受）。
- `snapshotJson()` → `ClientSnapshot { connection, sessions }`，**`sessions` 是数组**
  （`Vec<SessionView>`，按 sessionId 排序），不是 map。
- 时间线：
  - **assistant / thinking settled 文本只来自 core `view.messages`**（`message.settled` /
    `thinking.settled` 事件），**不再从 REST 取 assistant 行**，避免重复（注释在
    `buildTimelineModel`）。
  - **用户消息**来自 REST `GET .../messages` 的 `role=user` 行（`content` 形如
    `{type:"text",text}`）；若 core `view.messages` 里已有 user 项（如 `prompt.queued` 带 text）
    或 REST 已含对应 `localId`/`id`，按 `localId`/`id` 去重（只显示一条）；本地乐观消息在看到
    REST 或 core 前后会被去重掉。
  - 活跃 streams（`view.streams`：`kind=text|reasoning`）、工具卡（`view.tools` 首见顺序，
    name/title/status 徽标/input 摘要/output 截断可展开/error/changes/exitCode）、
    plan 条目、goal 横幅（objective/status/tokenBudget/tokensUsed/…）、workflow 卡
    （name/status/phases/agents）、background 列表（label/kind/status/awaited/needsUserAction）、
    subagents、usage、errors/notices/compactions、prompts 投递状态、pending permissions 全部来自 `SessionView`；
    `view.questions` 由 `renderQuestions` 渲染为可交互的吸底提问卡片（与 permissions 并列，不再是状态面板里的只读列表）。
- 会话/机器列表字段来自 REST：`GET /api/v1/sessions` → `{sessions: [SessionDto]}`；
  `GET /api/v1/machines` → `{machines: [{id, namespace, name, runnerVersion, capabilities,
  onlineState, lastSeenAt, createdAt, updatedAt}]}`。
- 搜索面板：`renderSearchResults(statusEl, resultsEl, {search, selectedSessionId, onOpenSession})`
  + `renderHighlightedText(text, query)`（纯 DOM 文本节点 + `<mark>`，零 innerHTML）。

## 日常使用体验（标题 / 置顶 / 已读 / 归档 / 删除）

- **会话标题（B-07）**：会话头下方 `#session-title-bar` 的输入框 + 「保存标题」（Enter 也可保存）→ `PATCH /api/v1/sessions/{id} {title}`。
  - 非空（trim 后 ≤200 字符）→ 设置并锁定 `titleLocked=true`（自动标题不再覆盖）；留空保存 → `title=null` 且解锁。
  - 自动标题：未命名且未锁定的会话在首条 prompt 到达后由 hub 生成（≤60 字符，slash 命令跳过），hub 广播 `session.title.changed` 事件；
    web-next 在 `handleCoreChanges` 收到 `session_title_changed` 时同步 `state.sessions` / `sessionMeta` 并更新输入框（未编辑时）。
  - 列表与头部显示「锁定」/「标题已锁」徽标；会话列表标题来自 `session.title` / REST `SessionDto.title`。
- **置顶（B-10）**：会话列表每行「置顶 / 取消置顶」按钮、会话操作条「置顶 / 取消置顶」按钮 → `PATCH {pinned}`；
  置顶会话徽标「置顶」，列表顺序由 hub 按 `pinned DESC, updated_at DESC, id ASC` 返回。
- **未读 / 已读（B-09）**：列表行显示未读徽标（`unreadCount > 0` 显示数字，title 含 `lastSeq - lastReadSeq` 口径说明）；
  打开会话（`openSession` 成功后）立即 `POST /api/v1/sessions/{id}/read {}`，收到选中会话的新事件后经 1.2s 节流再标记已读
  （`noteCoreChanges` → `scheduleMarkRead`）；成功后本地更新 `unreadCount` / `lastReadSeq`。User/Admin 各自身份独立计数。
- **归档 / 恢复 / 删除（B-08）**：会话列表每行「归档 / 恢复」按钮、会话操作条「归档 / 恢复会话」按钮 → `PATCH {status:"archived"|"active"}`；
  侧栏「归档筛选」下拉（`all` / `exclude` / `archived` → `GET /api/v1/sessions?archived=`）；归档行有「已归档」徽标并弱化显示。
  已归档会话显示「删除」按钮（确认后 `DELETE /api/v1/sessions/{id}`，仅归档且无排队/活跃 turn 可删；成功清除选择并刷新列表）。
- **消息删除（B-04）**：hub 已提供 `DELETE /api/v1/sessions/{id}/messages/{messageId}` 与 `POST /api/v1/sessions/{id}/messages/truncate`
  （删除投影 + 搜索索引 + 墓碑；事件日志不可变），**web-next 的删除入口延后**（事件回放的 assistant 消息无法仅靠投影删除从 core 撤回；
  待 `message.deleted` 事件语义定型后再接 UI）。

## 已知局限（M2/M3 薄前端）

- 时间线只显示 `snapshot?limit=200` 窗口内的事件（`recentEvents` 里的 settled message）
  与 `messages?limit=100` 里的用户消息；**更早的 assistant settled 历史不在 core 里也不从 REST 补**。
- 消息不按 turn 归属分块，只按时间戳/序号全局排序（core `tools`/`streams` 不与消息交错排序）。
- 提问：`question.resolved` 的 `answers` 在 core `StateChange` 里不携带，结果行的 answers 取提交时的本地快照
  （别的客户端代答/超时则只显示 `cancelled` 与 reason，没有 answers）。卡片表单只覆盖常见 JSON Schema 子集
  （oneOf/anyOf/enum/string/boolean/number/array-of-enum），复杂嵌套 object/`$ref` 会退化为普通文本输入。
  是否 required 默认：schema 看 `required[]`，cursor `questions[]` 看 `required:false`/`optional:true`（其余必填）。
- 终端：不做 xterm 完整 ANSI 解析（只剥 CSI/OSC 等常见转义，颜色/光标移动/全屏 TUI/`\r` 覆写/退格不模拟）；
  固定 120×30 不发 resize；无滚动回放/重连 reattach；输出 200KB 截断。详见「终端面板」小节。
- 会话列表/机器列表不自动轮询（需要点「刷新」或「连接 / 重连」）。
- `image`/`diff` artifact 字段在 view 里保留但本薄前端不渲染。
- 搜索无分页/「加载更多」（固定 `limit=20`）；点命中消息只打开会话，不自动滚动定位到该消息。
- 无 passkey / 2FA / refresh token（hub 侧扩展点保留）；「注册首个用户」以外的建用户需管理员 token（可走静态 token 模式保存后再点注册）。
- 账号/静态 token 两个凭据互不覆盖地存在 localStorage 里；切换 tab 不会登出另一模式。
- 队列面板：`GET .../queue` 全量快照（无分页）；面板轮询固定 2s（页面隐藏时跳过）；只展示 prompt/clientMessageId/commandId/enqueuedAt；不做拖拽排序。
- Fork：UI 固定 body `{}`（不带 `uptoSeq`/`tag`/`newId` 输入，新会话沿用源 tag，id 由 hub 生成）；Fork 后自动打开新会话并刷新列表。
- Rewind：仅提供数字 `toSeq` 输入（不做时间线点选）；`toSeq` 越界由 hub 400 拒绝并显示行内错误；活跃 turn 时 hub 返回 409 `turn_active`（先取消当前 turn 再 rewind）；rewind 成功后新 epoch 从空事件开始（旧 epoch 事件留审计），UI 显示 `sessionMeta.epoch`。
- 已知 **core/hub 侧**行为（非前端）：mock ACP agent 每个会话都从 `turn_1` 起编号，fork 出的会话再发新 prompt 时新事件 turn id 与复制历史相同（同 `msg-turn_1`），core view 的 `messages` 不新增 assistant 文本（`activeTurn`/`lastSeq`/事件流照常推进；真实 agent 的 turn id 通常唯一）。前端按 core view 渲染，未在 web-next 侧绕过。
- usage 摘要：仅在 `GET /api/v1/usage` 返回 200 且有数字字段时显示；404/5xx/网络错误静默隐藏；不展示 `firstTimestamp`/`lastTimestamp`；mock agent 不 emit `usage.updated`，测试堆栈里显示 0。
- 模式/Goal/Plan 控件（M5）：模式下拉列出完整规范词表，不按 agent flavor / 机器能力预过滤——不支持的组合由 hub 返回 400 `invalid_permission_mode` / 409 `machine_capability_mismatch` 并在 `#mode-error` 显示；模式成功后若 WS 未连通，`view.mode` 要等 `session.mode.changed` 事件才更新（`sessionMeta` 已即时更新）。Goal 的 set/pause/resume/clear 需要在线 runner（离线时 409 `runner_unavailable` 行内显示）；`show` 为本地执行并会触发一次全量 resync。Plan 审批 202 后不本地改 `view.plan`，状态完全由 `plan.updated` 事件驱动。三者都不做命令幂等 `commandId` 输入（由 hub 生成）。

## 静态检查 / 冒烟

```sh
# 纯 JS 语法 / 浏览器目标 bundling 检查（不产出到仓库）
# 注意：src/core-client.js 静态 import 的是站点根绝对路径 '/pkg/berry_client_wasm.js'
#（浏览器里由 serve.ts 的 /pkg/* 提供），bundler 检查时需要 --external 跳过解析：
cd /Users/murongcheng/code/berry-bot/web-next
mkdir -p /tmp/webnext-build
for f in src/*.js; do bun build "$f" --outdir /tmp/webnext-build --target browser --external '/pkg/berry_client_wasm.js'; done
bun build serve.ts --outdir /tmp/webnext-build --target bun

# serve.ts 冒烟（hub 已起）：
curl -i http://127.0.0.1:3000/                     # 200 index.html
curl -i http://127.0.0.1:3000/pkg/berry_client_wasm.js   # 200 text/javascript
curl -i http://127.0.0.1:3000/pkg/berry_client_wasm_bg.wasm  # 200 application/wasm
curl -i http://127.0.0.1:3000/health               # 200 JSON（代理）
curl -s -X POST http://127.0.0.1:3000/api/v1/auth/register \
  -H 'content-type: application/json' -d '{"username":"u1","password":"password123"}'   # 201（仅空库）
curl -s -X POST http://127.0.0.1:3000/api/v1/auth/login \
  -H 'content-type: application/json' -d '{"username":"u1","password":"password123"}'   # 200 {accessToken,...}
curl -s -X POST http://127.0.0.1:3000/api/v1/sessions \
  -H 'Authorization: Bearer ct' -H 'content-type: application/json' \
  -d '{"machineId":"m1","agent":"mock"}'           # 200 {session}（静态 admin token）
```
