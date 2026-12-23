# 「投递结果待核验」永久悬挂：根因与彻底方案

2026-12-16。截图里的那一行：

> 投递结果待核验，Agent 可能已接收。请勿重发。若会话卡住，可在会话菜单选「重启会话」… 核验状态

它出现一次是诚实，出现一整天是缺陷：**这一行没有任何东西能让它结束**。下面按证据 → 根因 → 方案 → 验收写清楚，本轮不改代码、不发版。


> **修订（2026-12-22）——本文写成时的「任何路径都不自动重发」已不再成立，以本节为准。**
> 之后两次修订改了口径：
> 1. 0.2.57 起，`absent` 有自动出口：`deliveryStateMachine` 的 `absent → dispatching (auto)` 边；
>    `messageService.redeliverAbsentMessages` 有界（3 次）+ 退避（10s / 30s / 120s）地重投——前提始终是
>    **agent 自己证明没见过这一行**（`absent`），`held` / `unknown` / `lost` 一律不自动重投。
> 2. 0.2.65 起，清扫追加等待 ≥10 分钟的 `queued` 行核验（`listStaleQueuedLocalIds`）；`absent` 时由
>    `syncEngine.redeliverQueuedBounded` 强制重投一次（同样 3 次上限 + 退避、`stopFenced` 不投）。`invoked`
>    裁决会补发 `messages-consumed`，客户端不再停在未确认态。
> 3. 下列表格与验收条款中的「绝不自动重发」按上述语义理解：**只有可证明的 `absent` 才会自动重投，且是有界退避的**；
>    `lost` 仍然永不自动重发（见 `DELIVERY_OWNERSHIP_EPOCH_PLAN.md`）。


---

## 1. 一条 steer 的命运（evidenc）

| 阶段 | 代码 | 事实 |
|---|---|---|
| 1. 落库 | `hub/src/store/messages.ts:852` | 行以 `delivery_state='queued'` 写入 |
| 2. 预派 | CLI `ApiSessionClient.setSteerDeliveryState(localIds,'dispatching')`（`cli/src/api/apiSession.ts:2395`），ack 超时 5s | 只有拿到**正向 ACK** 才算"正在派" |
| 3. 模糊 | CLI `emitSteerIndeterminate()`（`apiSession.ts:2442`）→ socket `messages-indeterminate`（`hub/src/socket/handlers/cli/sessionHandlers.ts:628`）→ `recordMessagesIndeterminate` | 传输结果不明 → 记 indeterminate，**不声称已投递** |
| 3'. 换进程 | `SyncEngine.reconcileSteerDeliveryOwner`（`syncEngine.ts:2254`）在 `machineId/hostPid/hostStartMarker` 变化时 → `markDispatchingMessagesIndeterminate`（`:2267`） | **worker 被替换**（OTA 交接、重启、崩溃重启）时，所有 `dispatching` 行一律降级为 indeterminate |
| 4. 终点 | `hub/src/store/messages.ts:1724-1756` | 状态机只允许 `queued ⇄ dispatching ⇄ indeterminate` 之间互转；**没有任何一条边通向"已投递"或"可投递"** |
| 5. 不再投递 | `hub/src/sync/messageService.ts:1865` `shouldEmitToCli` 排除 `indeterminate` | 明确不重发（正确），但也永不复活 |
| 6. 按钮 | `web/src/hooks/mutations/useCancelQueuedMessage.ts:46-67` `checkQueuedDelivery()` → `GET /queued-state` | 读回同一个 indeterminate → 再弹同一句"待核验" |

**结论 A：这是三态死锁。** 玩家（用户）唯一的出口是「重发/删除」，而文案还叫他"请勿重发"。

**结论 B：OTA 升级批量制造这种行。** 每次交接 `hostPid`/`hostStartMarker` 都变，`reconcileSteerDeliveryOwner` 就会把当时 `dispatching` 的每一行打成 indeterminate。所以"升级越多、待核验越多"，与截图中会话里多条悬挂行吻合。

**结论 C：证据其实存在，只是没人去问。** CLI 侧有三份记录：

- `ApiSessionClient.consumedLocalIds`（`apiSession.ts:390`，容量 1024）：已消费的 localId；
- dsh `Queue`：仍在队列里的批次，且已有 `cancelByLocalId` / `releaseIndeterminateBatchLocalId`（`cli/src/dsh/runDsh.ts:284-286`）说明它知道"我手里有什么"；
- 原生 transcript：`message.localId` 写在消息体里，可反查。

**没有一个 hub→CLI 的反向询问**（`shared/src/rpcMethods.ts` 里没有 delivery 相关的查询方法；socket 只有 CLI→hub 的单向上报）。

---

## 2. 为什么"核验状态"是个假按钮

`checkQueuedDelivery` 的三种返回里，`invoked` 只会来自客户端缓存里已有 `invokedAt`；`queued`/`indeterminate` 来自服务端同一行。也就是说：**它核验的是"服务端还记不记得这条不确定"，而不是"Agent 到底收到没有"**。所以点它 100 次，结果都一样，而且每次都再弹一次警告（这本身就是噪音源）。

---

## 3. 方案：把"待核验"变成"已核验"的闭环

四块，可以分开落地；A 是地基。

### A. 一条反向询问：`verify-delivery`（协议）

- 通道：hub → CLI session socket（`/cli` 房间 `session:<id>`），带 ack，超时 5s（与 `messages-steer-state` 一致），**不是** runner RPC —— 只有会话进程自己知道。
- 报文：`{ sid, localIds: string[] }` → `{ verdicts: [{ localId, state: 'invoked' | 'held' | 'absent' | 'unknown' }] }`
- CLI 判定顺序（**永不猜测**）：
  1. `consumedLocalIds` 命中 → `invoked`；
  2. dsh/ACP 队列批次里有 → `held`（"我还押着，没交出去"）；
  3. 原生 transcript 里出现该 localId 且已生效 → `invoked`；
  4. 进程/版本无法判断（例如老 CLI、非 dsh、记录已滚出 1024 容量）→ `unknown`（**绝不返回 absent**，absent 会诱导重发）。
- 能力标记：`deliveryVerify: true`（machine capabilities + session metadata），hub 只有看到它才发问；老 CLI 直接走 D 的降级文案。

### B. 中枢的裁决与落库（`POST /api/sessions/:id/delivery/verify`）

按 verdict 收口，**一次询问给出一个终态**：

| verdict | 落库 | 客户端 |
|---|---|---|
| `invoked` | 写 `invokedAt`（`messages-consumed` 同路径，durable，emit） | 行变成"已送达"，横幅消失 |
| `held` | 保持 `dispatching`（仍归它所有） | "已在本机队列，等待执行"（不是警告色） |
| `absent` | 回到 `queued`（可投递） | 提供「重发」/「删除」，**不自动重发** |
| `unknown` | 保持 `indeterminate`，并记 `verifiedAt` + `unknownReason` | 明说"Agent 没有这条记录，无法核验"，给「重发」/「删除」 |

关键约束：**任何路径都不自动重发**。用户被承诺过"请勿重发"，自动重发会把承诺变成二次执行。

### C. 用扫描取代按钮（自愈）

- 触发点：`session-alive`（新 worker 上任）、`machine-alive`（runner 重连）、以及一条有界的定时扫描（每 60s，最多每会话 20 条，单会话退避到 10min）。
- 语义：新 worker 上任时，**先问再断言**——`reconcileSteerDeliveryOwner` 不再直接把 `dispatching` 打成 indeterminate，而是标记 `needs-verification`；拿到 `invoked` 就落 `invokedAt`，`held` 就继续持有，只有一个周期内问不到才降级 indeterminate。
- 这条路径顺带修掉「OTA 批量制造 indeterminate」：交接后一般会得到 `held`/`invoked` 的确定答案。

### D. 客户端的诚实降级

- 横幅按状态出四句话（不是一句通用警告）：核验中 / 已送达（消失）/ 仍在本机队列 / 无法核验（附「重发」「删除」）。
- **老 CLI 不显示「核验状态」**：不能答的问题不给按钮；改成"这台设备的 Agent 不能回答投递状态（版本过旧）"。
- Android 同步（`SessionTaskList` 之外新增 `DeliveryRow` 语义分支），四语言。

---

## 4. 迁移与兼容

- 存量悬挂行：上线后一次扫描逐条询问，能定则定；答 `unknown` 的保留但**只提醒一次**（`verifiedAt` 去重），不再每 30 秒闪。
- 老 CLI（无 `deliveryVerify`）：不询问、不显示按钮、文案改为"无法核验（Agent 版本不支持）"，并给重发/删除。
- 跨端契约：`DecryptedMessage` 增 `verifiedAt?`、`verdict?`（可选字段，旧端忽略即降级）。

## 5. 风险

1. **重复执行**：`absent` 若自动重发，最坏情况是两次执行。方案明确不自动重发。
2. **批量语义**：dsh 按批次结算，`held` 的粒度是批次而不是单条；裁决要按批给出，避免"批里一半 held 一半 invoked"的假精确。
3. **transcript 扫描成本**：只按 localId 反查最近 N 条，带缓存与条数上限，不整篇扫描。
4. **老 CLI 误判**：`unknown` 必须是常态而不是异常，否则就是把"不知道"包装成"没收到"。

## 6. 验收（可执行）

1. CLI 单测：consumed→invoked、queue→held、transcript→invoked、记录滚出→unknown、老版本→unknown。
2. hub：`delivery/verify` 四种裁决的落库与 emit；无能力时不发问；扫描的批量/退避上限；**断言没有任何路径自动重发**。
3. 交接演练：派发中杀掉 worker → 新 worker 上报 `held`/`invoked` → 行在 2 个心跳内定态（不再 indeterminate）。
4. Web/Android：四种横幅各自的文案与动作；老 CLI 下没有「核验状态」；点过之后不再重复弹同一句。
5. 存量迁移：一条 indeterminate 行 + 一个能回答的新 worker → 一次扫描后定态。

## 7. 已拍板（2026-12-16）

| 问题 | 决定 |
|---|---|
| `absent` 的处置 | **只给手动「重发」**：退回可投递，重发必须是人的一次动作，绝不自动重发 |
| 扫描节奏与配额 | **60s / 每会话 20 条 / 退避 10min**（问不到就退，不追着问） |
| `held` 的展示 | **普通色**："已在本机队列，等待执行"（它是正常排队，不是故障） |
| 老 Agent（无 `deliveryVerify`） | **引导升级**，文案与设备页的 attended-upgrade 入口合并（同一条命令，同一个理由） |
| 落地范围 | **A+B+C+D 四块一次做完，全平台（Web + Android + 中枢 + CLI）** |

## 8. 排期（一次交付，六步，后四步可并行）

| 步 | 内容 | 证明 | 依赖 |
|---|---|---|---|
| 1 | `shared`：`DeliveryVerifyRequest/Response` schema、`DecryptedMessage.verifiedAt/verdict` 可选字段、能力常量 `deliveryVerify` | `shared` 契约测试（含旧端忽略新字段） | — |
| 2 | CLI：`verify-delivery` 回答器（consumed → queue → transcript → `unknown`）+ 能力上报 | `cli` 单测：四种判定、记录滚出→unknown、非 dsh→unknown | 1 |
| 3 | 中枢：`POST /api/sessions/:id/delivery/verify` 裁决落库（invoked/held/absent/unknown）+ `needs-verification` 取代盲目 indeterminate | `hub` 测试：四种裁决、**断言无自动重发**、能力门禁 | 1,2 |
| 4 | 中枢：扫描（session-alive / machine-alive / 60s，20 条/会话，退避 10min）+ 存量迁移一次扫描 | `hub` 测试：批量上限、退避、交接演练（派发中杀 worker → 两个心跳定态） | 3 |
| 5 | Web：四种横幅、真「核验状态」、老 Agent 升级引导（并入 attended-upgrade）、`verifiedAt` 去重不再反复弹 | `web` 测试 + 手工演练脚本 | 3 |
| 6 | Android：`DeliveryRow` 四态与文案、老 Agent 引导、四语言 | Android `:app:testDebugUnitTest` | 3,5 |

交付顺序内的一句约束：**第 3 步合入时，第 4 步必须同时在线**——否则按钮修好了、悬挂行仍在，只是把"永远失败"换成"永远无人问"。

---

## 附：与已修问题的关系

- 循环任务的「会话暂时无法恢复，正在重试」（0.2.10）：**同源不同面** —— 都是"把'只有人能解开的原因'包装成'正在重试'"。已按"说真话 + 停止自欺"修掉。
- 本轮这件事的同类错误是"把'无法判断'包装成'正在核验'"，而核验根本没有实现。方案 A/B 就是把它真的实现出来。

## 9. 落地记录（0.2.11）

与方案的两处**有意偏离**，都是为了少一个状态、少一次迁移：

1. 不新增 `needs-verification`：`indeterminate` 本身已经是"还没问过"的状态，worker 交接时照旧先降级（安全），随后扫描来问。多一个中间态只会多一条没人读的分支。
2. 不新增数据库列：`messages.delivery_state` 是 TEXT，两个终态写在同一列（`unverified` = 问过、答不出；`absent` = 证明没收到），客户端由 `deliveryVerdict` 区分。因此**没有迁移**，存量 `indeterminate` 行由扫描直接接手。

落地内容：

- `shared/src/deliveryVerify.ts`：`DeliveryVerifyRequest/Response`、`normalizeVerdicts`（未回答的 id 一律 `unknown`）、事件名与 5s 超时；`MACHINE_CAPABILITIES.DeliveryVerify = 'delivery-verify-v1'`。
- CLI：`MessageQueue2.verifyLocalId`（只读，四态，`cancelByLocalId` 的证据但不改队列）；`ApiSessionClient` 监听 `verify-delivery` 并作答（先查自己已消费的 localId，再问 launcher 装的 verifier）；dsh 启动时安装该 verifier。
- 中枢：`SyncEngine.verifyDelivery` + `askDeliveryVerification`（只问房间内唯一的会话 socket）+ `sweepUnverifiedDeliveries`（随空闲节拍，60s/会话、20 条/次）；`POST /api/sessions/:id/messages/verify-delivery`；`Store.applyDeliveryVerdicts` 落四态；**任何路径都不自动重发**，`absent` 停在不可投递状态等人。
- Web：`api.verifyDelivery`、`markMessagesVerified`、SSE `delivery-verified`、横幅四态（`deliveryHeld/deliveryAbsent/deliveryUnknown`），「核验状态」按钮现在真的会得到答案。
- Android：`DecryptedMessage.deliveryVerdict/VerifiedAt`、`QueuedRowUi.deliveryVerdict`、`deliveryNoticeAt` 四态、`BerryApi.verifyDelivery`、四语言文案。

补完（本轮）：

- **`absent` 的一键重发**：`lookupQueuedMessage` 与 `claimIndeterminateMessage` 现在把 `unverified`/`absent` 当作"未解决、可由人释放"的行，于是既有的重发通道（先向 CLI 取消探测，证明没被持有/挪用，再重发）可以服务它们——**仍然只有人点它才会发生**。Web 行内 ↻ 在 `absent` 时改称"重新发送（Agent 从未收到）"。
- **Android 行内核验**：`ChatViewModel.checkQueuedDelivery` 先调 `api.verifyDelivery`（8s 上限），按裁决落地（invoked → 消费；held → 保持派发中；absent/unknown → 未定），Core 答 `unsupported` 或超时才退回旧的队列状态读取；`absent` 行的动作改称"重发"。

## 10. 落地记录（弱网投递，2026-12-24）

### 事故

12-22 夜里，会话「自动化」的一条任务提示在中枢保持 `queued` 三个多小时（界面显示已等待 3 小时 27 分），直到 02:51 升级重启进程才恢复。账本本身没有记错，错在两端各自的一处**误判**，断网把它们同时触发：

- **Agent 端误判**：断网时预约请求根本没发出去，Agent 却把这条提示在本机标成"结果未知"。于是中枢每次心跳重放同一条，都被它当作重复静默丢弃。往已断的 socket 上发的 `messages-indeterminate` 也一并丢了。
- **中枢端无出口**：中枢每 60 秒扫描、向 Agent 核验，Agent 答 `unknown`——但状态机里 `queued` 行没有任何由"答案"触发的边，于是中枢什么也不做，继续每拍重放。两边都在等对方先动。

### 三条规则（架构）

1. **Agent 只陈述事实**：`indeterminate` 当且仅当提示词**可能已写入 Agent 进程**。连不上中枢等于什么都没发生，不得留下任何本地标记。
2. **每一条对中枢的投递断言都要最终送达**：有界重试 + 重连补报的断言发件箱，取代"往 socket 上发了不管"。
3. **中枢不存在"只能等对端"的边**：已出示给当前连接、却被它拒收的 `queued` 行进入既有的 `unverified`，由既有时钟（30 分钟宽限 → `lost`）或人结案，任务循环自动继续。

不变量原样保留：只有人能让行回到 `queued`；`lost` / `unverified` / `indeterminate` 永不自动重投；只有 Agent 证明 `absent` 才自动重投。

### 改了什么

**Agent 端（`cli/`）**

- 新增 `src/api/deliveryAssertions.ts`：投递断言发件箱（纯逻辑，无定时器、不碰 socket）。条目两种——`queued`（把行放回可投递）与 `indeterminate`（结果未知）。中枢 `confirmed` / `denied` 即清除；`unknown` 按 `Wait` 退避重试（5s / 15s / 60s，之后保持 60s），最多发 8 次，放弃时记一条告警、由中枢自己的时钟结案；重连时补发。
- `ApiSessionClient`：`requestSteerDeliveryState()` 公开三态结果（`confirmed` / `denied` / `unknown`），`setSteerDeliveryState()` 保留布尔、旧调用方不动；新增 `restoreSteerDelivery()`；`emitSteerIndeterminate()` 改走发件箱；发件箱在 `connect` 与每次心跳（10 秒）上冲刷——复用既有节拍，不新增定时器；`verify-delivery` 处理器补上 socket 身份校验（其它处理器都有，唯独它没有）；重放被拒且裁决为 `unknown` 时记一条日志并向中枢补报（每个 id 一次，不刷屏）。
- `dshRemoteLauncher.ts` `sendPrompt` 的 `finally`：已写入未确认 → 保持 indeterminate；否则读中枢的三态——`confirmed` 放行、`denied` 保持原处理、**`unknown` 不标 indeterminate、不发通知**。断线时那一批在本机是"释放"而不是"重新入队"，所以不会空转；提示词只留在中枢的 `queued` 行上，线路恢复后由中枢重放送达。

**中枢端（`hub/`）**

- `deliveryStateMachine.ts`：新增一条边 `queued → unverified`，执行者是新设的 **`refusal`**（见下）。
- `syncEngine.ts`：记录"已把哪些 `queued` 行出示给哪个 socket"（首次投递、重放、定时到期三条路径都记）；`verifyDelivery` 对**已出示给当前连接**的行，`unknown` 才落库并发事件；未出示的按"没问到"处理（刚启动的进程对旧行答 `unknown` 属正常，不能因此停放）。清扫对已出示的行等待满 60 秒就发问（未出示的仍是 10 分钟），答 `held` 仍走既有的 5 分钟静默。
- `recordSteerDeliveryState` 改为幂等：行已处于目标状态也答 `ok:true`。原先对"本来就在 `queued` 的行放回 `queued`"答 `ok:false`，调用方会当成拒绝。

**其它启动器的 steer 路径**（Claude、Codex 及其共享 root、Cursor、agy、OpenCode）：同一规则——预约 `dispatching` 返回 `unknown` → 把消息放回本地队列，不标 indeterminate、不发通知；`denied` 保持现状；"放回 queued"一律改用 `restoreSteerDelivery()`。

**模型中转代理（`cli/src/agentModelConfig/sessionProxy.ts`）**：所有入口都连不上时不再立刻返回 502，而是按 `Wait` 退避重试入口序列，上限 5 分钟；期间取消（`abortInFlight` / 客户端放弃）立即停止。只对"没有任何入口应答"生效——入口答了错误状态码就是答了，流中途断开也不重试。

### 与方案的三处偏离（均为实现中确认的收紧）

1. **新边的执行者是 `refusal` 而不是 `verify`**。存储层有一条既有不变量："普通答案不得触碰等待中的行"——一条过期的 `unknown` 曾把可投递的提示直接变成未核验，即静默丢弃。若把新边挂在 `verify` 下，这个写入口就对所有 `queued` 行敞开。现在它有自己的执行者和专用写入方 `recordRefusedQueuedPrompts`，且只在中枢**亲眼记录到**"这一行交给了正在回答的这个连接"时才写。
2. **代理的上限由 `BERRY_SESSION_PROXY_UPSTREAM_WAIT_MS` 配置**（方案写作 `SESSION_PROXY_UPSTREAM_WAIT_MS`）：沿用本仓库环境变量的 `BERRY_` 前缀。`0` 即恢复旧行为，可不发版直接回退。
3. **代理的等待与入口数量无关**：一个入口、乃至本机自持密钥的直连网关同样适用。"连不上"说的是线路，不是入口表。

### 兼容

不改任何协议字段、不加数据库迁移、`API_VERSION` 不变、Android 不动；全部复用既有事件（`messages-steer-state`、`messages-indeterminate`、`verify-delivery`）与既有状态值。混合版本：新 Agent + 旧中枢不再产生误标；旧 Agent + 新中枢下，被拒收的行会在一两分钟内转入 `unverified`、不再无限重放（任务提示随后由到点的时钟跳过，普通提示由人重发或取消）。回滚即重新部署上一版——已进入 `unverified` 的行是旧版本来就认识的状态。

### 验证

单元测试与隔离模拟，全部通过（命令：`bun run typecheck`、`bun run test`、`bun run check:pitfalls`、`bun run gen:contracts:check`）。新增 36 条用例，要点：

- 发件箱的退避、重连补发、上限放弃、被新断言替换（7 条）。
- 事故重放：中枢侧按当晚时间线走一遍，断言提示只执行一次、下一槽照常发出、到点由时钟结案；Agent 侧断言断线时不留标记、重连后补报。
- 已出示 + `unknown` → `unverified`；未出示 → 不动；刚启动的进程不误伤旧行；满 60 秒才发问而非 10 分钟。
- 五个启动器各一条"断线时 steer"，以及共享 root 的"放回中枢"一条。
- 代理：断网时保持并重试、恢复后原样送达（请求体逐字节一致、只送达一次）、超上限仍返回原来的 502、取消即刻停止、错误状态码与中途断流不重试。

**未验证（如实标注）**：真机弱网环境与线上观测本次做不了。以下三点只有推理与单元测试支撑，上线后需看日志确认：

- 黑洞网络（丢包而非拒连）下，每一次尝试本身要等到操作系统的连接超时才返回，可能几十秒；5 分钟上限约束的是"不再发起新的尝试"，最后一次尝试允许跑完。
- Agent 自带的 HTTP 客户端超时若短于 5 分钟，它会先放弃，等待随之停止——不会更糟，但也得不到这 5 分钟。
- 流已经开始后断网仍然会中断该回合：已经送出一半的流无法重放，这是有意不重试。

## 11. 落地记录（确定性投递 · 第 1 阶段，2026-12-24）

### 标准

第 10 节修完之后还剩一处把问题交给人：进程一换（升级、重启、崩溃），中枢当场把它没法确认的提示判成 `lost`——"可能已执行，重发还是取消由你决定"——既不问接手的进程，也不去看它留下的记录。用户定的标准是确定性：不留问号给人；系统不知道就去查；用尽网络能承载的；中枢撑得住几百台会话。

### 四条规则

1. **每一跳都留痕**：Agent 端把"收进队列""即将写入 Agent"落盘；写不下去就不发（能放回去的），绝不留下假记录。
2. **先查后结案**：进程更换后先问接手的进程；`lost` 只留给查不出的，且有绝对期限。
3. **只补缺的**：Agent 心跳自报手里有哪些，中枢只重发缺的。
4. **说现状，不提问**：界面说"正在核实、会自动处理"；重发 / 取消是可选操作。

不变量原样保留：只有 `absent`（证明没收到）才自动重投；`lost` 永不自动重投。

### 改了什么

**步骤 1 · 只补缺的 + 容量实测**

- CLI 心跳带可选字段 `heldLocalIds`（本地队列 + 在途未确认，上限 200，超限就不带）；中枢**心跳触发**的重放跳过这些行；连接时与回合结束（`ready`）触发的重放保持全量；60 秒"已出示核对"保留为兜底。旧 CLI 不带字段 ⇒ 行为不变。
- 中枢"已出示给哪个连接"的记录改为按会话分开（每会话 1000、全局 50000）：原先 2048 的全局上限会把别的会话的记录挤掉。
- 新增 `hub/scripts/measure-delivery-load.ts`（第 10 节之前仓库里没有任何容量测量）。

**步骤 2 · 留痕 + 先查后结案**

- 新增 `cli/src/api/dispatchJournal.ts`：每个提示一个小文件（0600，临时文件 + 改名），只存 id、哪一跳、内容指纹、时间，不存正文；寿命 1 小时，启动时读回。
- `ApiSessionClient`：收进队列记 `received`；`notePromptWritten()` 记 `written`，写不成返回 false 并**删掉这条的全部留痕**；中枢确认消费后删记录；心跳带 `deliveryJournal: true`，从连接时的第一个心跳起。
- `verify-delivery`：留痕优先于内存，两个方向——有 `written` 的一律不答 `absent`（堵住"升级时正在派发 → 重发两遍"）；只有 `received` 的，即使提示早于本进程，也答 `absent`。
- 中枢 `observeDeliveryEpoch`：接手的进程带 `deliveryJournal`、且它接替的进程也留痕 ⇒ 不当场判死。旧进程的 `dispatching` 行走既有边转 `indeterminate`，立即问、之后每轮清扫再问；`absent` 走既有自动重投，`held` / `invoked` 照旧；答 `unknown` 的满 10 分钟（`session_epochs.inherited_settle_at`，落库，中枢重启不丢）才由时钟结案 `lost`。不留痕的进程接手 ⇒ 与改前逐字一致。
- 回滚水位 `session_epochs.unjournaled_since`：不留痕的进程每被见到一次就记下时间；早于它、且早于当前进程启动的行，不采信 `absent`。
- **`owner_epoch` 落地**（律 1 一直没实现的部分）：每条进入 `dispatching` 的行（预约、自动重投、重试、答 `held`）记下归属进程，时钟只结案"归属已死"的行。顺带修掉一个原有问题：升级前排队、升级后由新进程执行的提示，跑过一轮清扫就被判成 `lost`，跑完才翻回"已接收"。

**步骤 3 · 其余启动器接入**：Cursor（ACP 主提示、ACP 插入、旧协议）、agy（ACP 主提示、ACP 插入、旧协议无头进程）、OpenCode（主提示、ACP 插入、V2 REST 插入）、Pi（唯一发送点）。DSH 的发送点在步骤 2 接入。

**步骤 4 · 文案**：Web 四语言、Android 四语言。核实中："正在核实这条消息是否已执行，系统会自动处理。"到期未查明："没能查明这条消息是否已执行。重发或取消由你决定；重发前请确认它没有运行过。"按钮（核验 / 重发 / 取消）保留。

### 与方案的偏离（均为实现中确认的收紧）

1. **留痕写不下去时不是一律不发**。DSH 与各启动器的插入路径能把提示放回去，所以不发、退回队列。主提示在留痕那一刻已被中枢记为"已投递"或已在途——不发的结果是丢提示，比"无记录地发出"更糟；所以照发，并删掉它的留痕（之后的答案是 `unknown`，绝不会是假的 `absent`）。agy 的"放回"是中止路径（确认消费 + 把文本交还输入框），等于让人重发，同样不采用。
2. **只有"前后两个进程都留痕"才先查**。从旧版本升级上来的那次更换，新进程没有旧进程的记录可读，当场结案与改前一致。
3. **留痕按启动器 opt-in**（`WRITE_AHEAD_FLAVORS`）：只有每一个发送点都先留痕的启动器才打开它。Claude、Codex 在出队时确认，留痕对中枢暂时没有可问的东西，留到第 3 阶段。

### 兼容

- 心跳新增两个可选字段：旧 CLI + 新中枢、新 CLI + 旧中枢都退回今天的行为。
- 唯一迁移：`session_epochs` 加三列（`journaled`、`inherited_settle_at`、`unjournaled_since`），都有默认值；`messages.owner_epoch` 列早已存在，这次开始写。回滚即重新部署上一版。
- `API_VERSION`、裁决取值、Kotlin 契约不变。

### 验证

全部在 2026-12-24 完成，对应第 11–13 节的最终代码。

**门禁**

- `bun run typecheck`（relay / hub / cli / web）：0 个类型错误。
- `bun run check:pitfalls`：10 条规则无发现。`bun run gen:contracts:check`：生成物与源一致。
- `bun scripts/architecture/check.ts`（RFC 001）：0 处新增违规。**第一次推送时漏跑了这一项**：Pi 读取器引用了 `cli/src/modules/common/piSessions.ts`（模块私有），CI 的 `imports` 任务拦下了发布，`v0.2.68` 因此没有发布出来；修正后以 0.2.69 重发。已推送的标签不挪动。
- 中枢 `bun test`：4235 通过、3 跳过、0 失败（316 个文件）。shared：849 通过。relay：118 通过。
- CLI `bun run test`：526 个文件通过、10 个按设计跳过；8404 通过、42 跳过、0 失败。
- web `vitest run`：593 个文件通过；7681 通过、0 失败（1 条标记为预期失败）。

**本次新增或改写的用例**

| 范围 | 文件 | 条数 |
| --- | --- | --- |
| 留痕库（指纹 / 原生 id / 原生会话 / 区分上一个进程写的） | `cli/src/api/dispatchJournal.test.ts` | 13 |
| 对账规则（同文异次、时间容差、原生 id、完整性、覆盖起点、宽限期） | `cli/src/api/deliveryEvidence.test.ts` | 7 |
| 五个读取器（按真实格式构造的文件；DSH 用真的 zstd 多帧） | `cli/src/api/agentRecordReaders.test.ts` | 12 |
| 核实答复带证据、重放到手先查再执行、宽限期内重查 | `cli/src/api/apiSession.test.ts` | 9 |
| Claude 运行器（回显即接收、插入的回显不算、`/clear`）与启动器（确认时机、Stop、退出、挂起批次、留痕） | `claudeRemote.steer.test.ts`、`claudeRemoteLauncher.*.test.ts` | 7 |
| Codex 启动器（应答才确认、掉线后交还一次、rollout 已有则结案） | `cli/src/codex/codexRemoteLauncher.test.ts` | 3 |
| 中枢（继承行先查后结案、10 分钟时钟、回滚水位、按 Agent 记录的 `absent`） | `hub/src/sync/inheritedRows.test.ts` | 15 |
| 各启动器"发送前留痕 / 写不下去不发"（DSH、Cursor ×2、agy、OpenCode、Pi） | 各启动器测试 | 第 1 阶段已列 |

**读取器在本机真实会话文件上的只读核对**（只输出条数，不输出内容）

- Codex：4 个 rollout，读取器得到的条数与文件里 `user_message` 事件逐条相等（2/2、2/2、3/3、1/1），每个 1 ms 内。
- Claude：4 个 transcript（最大 373 MB），尾部 4 MB 读取 10–12 ms，每条都带时间与 uuid。
- DSH：3 个 zstd 压缩日志（66–145 MB）。只解到最近两小时：23–70 ms；整份读最坏 343 ms。
- Pi：4 个会话文件，最大 5.3 MB，10 ms 内。
- agy：本机没有该 Agent，未核对。

**容量**（`hub/scripts/measure-delivery-load.ts`，每条提示 2 KB；"每分钟"按每 10 秒一轮心跳折算）

| 会话 × 每会话等待提示 | 改前每分钟重放 | 改前流量 | 改后每分钟重放 | 一轮心跳 CPU（改前 → 改后） | 一轮清扫 CPU |
| --- | --- | --- | --- | --- | --- |
| 100 × 20 | 12,000 | 29.0 MB | 0 | 39 → 29 ms | 35 ms |
| 300 × 20 | 36,000 | 87.0 MB | 0 | 164 → 116 ms | 130 ms |
| 1000 × 1 | 6,000 | 14.5 MB | 0 | 568 → 305 ms | 72 ms |
| 1000 × 20 | 120,000 | 290.0 MB | 0 | 843 → 560 ms | 283 ms |

改后网络上的重复重放为零；剩下的 CPU 是心跳本身的处理（1000 台会话一轮约 0.3–0.56 秒，每 10 秒一轮，约占单核 3–6%）。

### 未验证与已知残留

- 真机弱网环境与线上观测本次做不了；Android 单测本机跑不了（没有 JDK 与 Android SDK），文案改动只有资源与断言的对应关系经过人工核对。
- 中枢与 CLI **同时**回滚、再升级，且前后都在一条留痕的寿命（1 小时）之内：中枢不记得中间跑过旧版本，水位不覆盖这一种。
- `written` 之后没有回执的，本阶段仍是"核实中 → 10 分钟后没能查明"；第 12 节（第 2 阶段）读 Agent 自己的记录来消除。
- Claude、Codex 仍在出队时确认（第 13 节挪到 Agent 接收时）。

## 12. 落地记录（确定性投递 · 第 2 阶段：读 Agent 自己的记录，2026-12-24）

### 标准

第 1 阶段之后，"写下去却没有回执"的提示仍然只能等：核实中 → 10 分钟 → 没能查明 → 由人决定。可其实答案一直在磁盘上——每个 Agent 都记下了它接收过的提示。用户定的标准是系统自己查，不把问号留给人。

### 规则

1. **留痕写下发出去的是什么**：`written` 记录除了时间，还记下**发出去那一刻的文本指纹**和**写进了 Agent 的哪个原生会话**。指纹取启动器实际交出去的形式，不是中枢的原文；不存正文。
2. **重启后去问 Agent 自己的记录**：进程接手后，对 `written` 却没有回执的提示去读 Agent 的会话文件，按时间对账。记录里有一条指纹相同（或原生 id 相同）、且不早于留痕时刻的 ⇒ `invoked`。
3. **"没收到"必须被证明**：只有同时满足三条才答 `absent`——(a) 这类记录在 Agent 开始干活之前就写下（`AgentRecord.complete`）；(b) 读的就是留痕里那个原生会话的记录；(c) 读到的部分覆盖到留痕时刻（`AgentRecord.coversSince`），且离留痕已过 15 秒（`AGENT_ABSENT_GRACE_MS`，给 Agent 把刚收到的提示落盘的时间）。其余一律 `unknown`。
4. **重放到手先查再执行**：新进程收到中枢重放的一条提示，若留痕说上一个进程已经把它写出去了，**不直接执行**——先查 Agent 的记录。已接收 ⇒ 告诉中枢"已执行"，不再跑；确证没收到 ⇒ 把留痕退回 `received` 后正常入队执行；查不出 ⇒ 既不执行也不丢弃，告诉中枢结果未知（转 `indeterminate`，中枢每轮清扫再来问）。刚写下不到 15 秒的，等宽限期过后自己再查一次。
5. **同一次发送的两条提示**：一批多条作为一条提示发出时，它们的留痕指纹相同，各自按时间都能对上同一条记录。

### 改了什么

- `cli/src/api/dispatchJournal.ts`：记录增加 `digest`（已有）、`nativeId`、`session`；区分"本进程写的"与"读回上一个进程的"（`writtenByEarlierProcess`）；`received()` 会把继承来的 `written` 退回 `received`（提示重新进了本进程的队列）。
- `cli/src/api/deliveryEvidence.ts`（新）：读取器接口 `AgentRecordSource`、结论规则 `judgeByAgentRecord`、`AGENT_RECORD_FLAVORS`。
- `cli/src/api/apiSession.ts`：`notePromptWritten(ids, text, nativeId)`；`setAgentRecordSource` / `setNativeSessionSource`（后者由 `AgentSessionBase` 统一装，取当前原生会话 id）；`verify-delivery` 的答复改为可异步——读记录可能要花时间，但远在中枢 5 秒超时之内，读超时（3 秒）就按没有记录答复；重放入队前的 `acceptByAgentRecord`；对外 `agentRecordVerdict()` 供启动器在失败路径上问。
- `cli/src/api/agentRecordFile.ts`（新）：读 JSONL 文件尾部（4 MB）、不完整的首尾行丢弃。
- 各 Agent 的读取器（见下表），装在各自的 `Session` 类里。
- 中枢：`absentWithinRecords` 对 `by: 'agent-record'` 的 `absent` 不做回滚水位折减——Agent 自己的记录对每一个进程都成立，不存在"中间跑过不留痕的旧版本"的问题。`DeliveryVerdictSchema` 加可选字段 `by`（旧中枢忽略，退回原行为）。
- DSH / agy 主提示的留痕指纹从 `JSON.stringify(内容块)` 改成文本本身，与记录里的形式一致。

**读取器**

| Agent | 读什么 | 证明力 | 本机真实文件核对 |
| --- | --- | --- | --- |
| Claude | `~/.claude/projects/<cwd>/<session>.jsonl` 里 `type:'user'` 的外部输入；字符串原样，内容块则取文本块 | 完整（回合开始时写入） | 4 个文件，最大 373 MB，10–12 ms |
| Codex | `~/.codex/sessions/…/rollout-*-<thread>.jsonl` 的 `event_msg/user_message` | 完整 | 4 个文件，条数与文件里的 `user_message` 逐条相等 |
| DSH | `~/.dsh/sessions/<project>/<session>/session.v4.jsonl.zstd` 的 `user/message`（source 为 user） | 完整（仓库自己的文档写明每次追加都 fsync） | 3 个压缩日志，66–144 MB，只解尾部 |
| Pi | Pi 自己报告的当前会话文件（`get_state` 给出的路径）里的 user 消息；同一项目的更早会话在它旁边 | 仅证明"已接收" | 4 个文件 |
| agy | `~/.gemini/antigravity-cli/brain/<session>/…/transcript.jsonl` 的 `USER_EXPLICIT/USER_INPUT`，解开 `<USER_REQUEST>` | 仅证明"已接收" | 本机未装该 Agent，按仓库已有解析器接入 |

DSH 的日志是"一次追加一帧"的 zstd：先只走帧头定位（不读内容），再从最后一帧往前逐帧解压，直到覆盖到要核对的时刻。整份解压 145 MB 要好几秒，现在整份读最坏 343 ms、只读最近两小时 23–70 ms。

### 与方案的偏离（均为实现中确认的收紧）

1. **不改中枢对账协议**。方案里是"Agent 上报已接收提示清单，中枢按顺序对自己的账本"。实际不需要：留痕里已经有指纹、时间和原生会话，Agent 端自己就能对账，中枢照旧来问。于是没有清单上报、没有参照行、没有新的请求字段。
2. **"被后面的提示越过"不再作为没收到**的证明。一条提示不在记录里而后面有，不足以证明它没执行（会话可能被 `/clear`、被压缩）。改为只认"完整记录里没有"。
3. **只读文件，不依赖 Agent 进程活着**。所以 Codex 用磁盘上的 rollout 而不是 `thread/read`（`clientId` 只在实时应答里有、rollout 里没有，因此按文本和时间对账）。
4. **OpenCode 与 Cursor 这次不接**。OpenCode 的记录只能经它的 REST 服务读，两个大版本的返回结构在本机都没核实过；Cursor 的会话库是它自己的未公开格式。对这两种，上一个进程写出去过的提示**照旧重新执行**（与第 1 阶段相同），不会被扣住。OpenCode 接入需要先在装了它的机器上核对 REST 返回结构。
5. **读不出就答未知**：记录读不到（文件不在、Agent 没装、格式不认识）一律 `unknown`，走既有的 10 分钟时钟，绝不猜。

### 兼容

- 协议只加一个可选字段（裁决项的 `by`），旧中枢忽略它 ⇒ 退回水位折减，更保守而不是更激进。
- 中枢不需要知道第 2 阶段的存在：`invoked` / `absent` 是它本来就认的裁决。
- 留痕格式向后兼容（新字段都可选）；上一版（未发布）写下的记录没有指纹 ⇒ 只能答 `unknown`。

### 未验证与已知残留

- 真机弱网、线上观测做不了；agy 读取器没有在真实文件上跑过。
- Claude Code 是否对每一条推出的提示都原样写进 transcript（尤其是带附件、`@` 引用时）只有代码阅读为据，所以 Claude 的对账有两条路：留痕里记下了提示推出时的 uuid，transcript 条目若带着同一个 uuid 就按 id 认；否则按文本认。**如果 uuid 没被保留、而文本又被改写**，对不上会被当成没收到而重发一次——目前没有见到这种情况，但没有在真实 Agent 上证实过。
- Agent 进程比 CLI 活得久、且缓冲了刚收到的提示还没落盘的：15 秒宽限覆盖常见情形，极端情况仍可能被误判为没收到而重发一次。
- 大会话只读尾部 4 MB（文本）：一小时前的提示若在尾部之前，答 `unknown`。

## 13. 落地记录（确定性投递 · 第 3 阶段：确认挪到 Agent 接收时，2026-12-24）

### 标准

第 1、2 阶段之后还剩最后一个会静默丢消息的窗口：Claude 与 Codex **一出队就告诉中枢"已执行"**，然后才去拉起或恢复 Agent 进程、把提示送进去。这中间崩溃或被升级脚本杀掉，中枢账上已经是"已执行"，提示其实没进 Agent。这就是"发了消息没响"。

### 规则

1. **Agent 说收到了，才算收到**。出队不确认；Claude 以 Agent 把提示原样回显（`--replay-user-messages`）为准，Codex 以 app-server 对 `turn/start` 的应答为准。
2. **没送到就放回去**。进程没起来、流断了、确认之前进程就退出了：这一批原样放回队列，不确认。
3. **人按停止，就到此为止**。提示已送出、尚未收到回显时用户按 Stop：按已接收结案（和改前一致），不交回去重跑。
4. **启动器退出时没送到头的，交还中枢**。切换模式、结束会话时，在途的和挂起等待重启的批次都交还，不再"确认了却从未送出"。
5. **发送前留痕**。两种启动器都接入第 1 阶段的留痕；崩溃后的对账交给第 2 阶段。

### 改了什么

**Claude**（`claudeRemote.ts`、`claudeRemoteLauncher.ts`）

- 启动器改用 `waitForDeferredBatch`（出队不确认）；新增回调 `onInputAccepted`：Agent 回显一条"是一个回合"的提示时触发（插入消息的回显不算，那是插入自己的回执），首回合位置的 `/clear` 由 CLI 自己处理时以 `null` 触发。收到即 `commitBatch` 确认，只确认一次。
- 回合有结果、到达 ready、历史回退重启、连续三次拉起失败而放弃：这些地方原本直接把在途批次置空，现在先确认（既然有了结果，Agent 一定收过）。`/clear` 的清场钩子同理。
- 流失败：没确认过的批次放回队列（原来也是放回，只是那时早已确认，放回去等于跑第二遍而中枢不知道）。
- Stop：已送出未回显的批次确认后结案。启动器因切换 / 退出而离开：在途批次放回队列，随队列交还中枢；循环外挂起的 `pending` 批次先 `releaseBatch` 再放回。
- 留痕：纯文本提示在交给运行器之前 `notePromptWritten(ids, 发出去的文本)`，推出后再用 `notePromptNativeId` 把这次留痕和提示的 uuid 对上；插入路径在 `steer()` 之前同样留痕，写不下去就不插入、留在队列。

**Codex**（`codexRemoteLauncher.ts`）

- 主循环改用 `waitForDeferredBatch`；`turn/start` 一有应答就确认（`acknowledge`，按 localId 去重，重试同一条不会确认两次）。
- CLI 自己处理的命令（goal、`/clear`、`/compact`、不认识的命令）和处理失败并已向人报告的（会话恢复失败、plan 模式不支持）出队即确认，与改前一致。
- `turn/start` 失败：
  - app-server 还连着——它是收到了请求并拒绝的：报告，确认（与改前一致）。
  - app-server 掉了——查它的 rollout：提示已在记录里 ⇒ 确认；不在 ⇒ **交还中枢**（`releaseBatch`，并放开去重记录，让中枢的下一次投递被接收）。同一条提示只交还一次，第二次同样失败就报告并确认——不让一个必然失败的提示无限重试。
  - 用户中止：确认；会话正在结束：交还。
- 启动器退出时挂着待重试、又从未被 app-server 接收的批次：交还。
- 交还后中枢重新投递时，聊天气泡里的用户提示不再出现第二遍。

### 为什么没有做"看门狗"

方案里提到"看门狗 → 不确定"。实现时确认不需要：确认之前的每一条路径都必然落到"确认"或"放回 / 交还"之一——Agent 进程死掉会走流失败或拉起失败，用户停止会走 Stop，会话结束会走退出。确认之前中枢那一行保持 `queued`，界面显示"Agent 尚未确认接收"，这正是事实；而且它在途未确认的 id 在心跳的 `heldLocalIds` 里，中枢不会重放它。

### 兼容

- 中枢不需要任何改动：它看到的只是"确认来得更晚、更准"，以及心跳里的 `deliveryJournal: true`。
- Claude 的斜杠命令（`/compact`、原生命令）**不留** `written` 留痕：Claude Code 把命令记成它展开后的 XML，不是发出去的原文，查不到。所以命令在崩溃后会照旧重发一次，而不是去对账。
- 从旧版本升级上来的那一刻：旧版本已在出队时确认，没有在途未确认的行，无迁移。

### 未验证与已知残留

- 真实 Agent 下的端到端（崩溃在发送与回显之间 → 重启 → 自动补发 / 自动结案）只有单元测试为据，本机没有做真机演练。
- Claude 依赖 `--replay-user-messages` 的回显；插入路径此前就依赖同一机制。Claude 本地模式、Codex 本地模式仍是出队时确认。
- Cursor 与 OpenCode 的确认时序未动（Cursor ACP 本就在发提示前确认；OpenCode 在收到服务端应答时确认）。崩溃后，中枢仍在重放的那一行照旧重新执行；中枢拿来问的行查不出 Agent 的记录，落到 10 分钟时钟。
