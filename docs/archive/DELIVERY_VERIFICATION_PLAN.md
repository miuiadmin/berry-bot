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
3. **留痕按启动器 opt-in**（`WRITE_AHEAD_FLAVORS`）：只有每一个发送点都先留痕的启动器才打开它。Claude、Codex 在出队时确认，留痕对中枢暂时没有可问的东西，留到第 3 阶段。（第 14 节更正：本地模式从不投递排队中的提示，不存在"出队时确认"。）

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
- Claude、Codex 仍在出队时确认（第 13 节挪到 Agent 接收时）。本地模式从不投递排队中的提示——提示一到就切到远程模式，所以本地模式没有这个窗口（第 14 节更正）。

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
- Claude 依赖 `--replay-user-messages` 的回显；插入路径此前就依赖同一机制。~~Claude 本地模式、Codex 本地模式仍是出队时确认~~（更正见第 14 节：本地模式从不投递排队中的提示）。斜杠命令**现在也留痕**（按推送 uuid 对账），见第 14 节。
- Cursor 与 OpenCode 的确认时序未动（Cursor ACP 本就在发提示前确认；OpenCode 在收到服务端应答时确认）。崩溃后，中枢仍在重放的那一行照旧重新执行；中枢拿来问的行查不出 Agent 的记录，落到 10 分钟时钟。

## 14. 落地记录（确定性投递 · 收尾：实机核实与端到端演练，2026-12-24）

前三个阶段之后，剩的是三类没做完的事：规则只在单元测试里成立、没在真实 Agent 上对过；文档里有几处说法与实际不符；以及从没在真实进程之间演练过"崩溃之后到底怎样"。这一节是把它们做掉的记录。标准不变：不知道就去查，不把问号留给人。

### 用真实 Agent 核实（本机，对着本地假模型端点，不联网、不花钱）

| Agent | 版本 | 核实了什么 |
| --- | --- | --- |
| Claude Code | 2.1.357 | stdin 带的 `uuid` 被原样记为会话条目的 `uuid`；纯文本原样入账；条目在推出后约 60 ms 建立、**在模型第一次输出前后才落盘**；回合进行中推出的提示在自己的回合开始时才入账；斜杠命令记成 XML，但带同一个 uuid |
| Codex CLI | 0.175.0 | 提示在 rollout 里有**三种形态**（见下）；`turn/start` 应答比 rollout 写入早 5–13 ms，模型请求在写入之后；resume 追加到同一个文件 |
| Pi | 1.8.0 | 开启回合的提示**在问模型之前**就原样落盘（内容是文本块数组）。回合中途送进去的提示（`steer`，Pi 应答 `queued`）那时**只在 Pi 的内存里**：到回合边界 Pi 才把它写成一条用户消息、再问模型；回合被中止，它就留在内存里，磁盘上没有。（这一格原先写的是"会被执行，但从不写进会话文件"，是错的——见第 15 节的更正。） |
| DSH | 0.2.2-rc.5 | 会话日志里提示文本原样（上一阶段已核实，本节未改） |

另外对本机已有的真实会话文件做了只读核对（只统计条数，不看内容）：Claude 39 个大会话文件共 2185 条提示，只读末尾 ≤ 11 ms、整读 ≤ 809 ms，其中 14 条早于 512 MB 的回读上限 ⇒ `unknown`，没有一条被误判成"没到"；Codex 33 个真实 rollout 共 407 条提示全部读到，自检全部通过，最慢一次 38 ms。（整读当时是一次同步读、最长占住进程约 1 秒；第 15 节改成了分块异步读。）

**这一轮抓到并修掉的真实缺陷：**

1. **Codex 读取器认错格式（0.2.69 带出去的）**。0.175.0 的 rollout 不再写 `event_msg/user_message`，改写 `event_msg/item_completed`（item 为 `UserMessage`，带 `client_id`）和一条 `response_item`。旧读取器只认第一种，读到新文件时一条提示都找不到，却把记录判成"完整"——也就是会把上一个进程**已经发出去的提示判成"没到"、让中枢重发**。现在三种形态都读，并且加了自检：rollout 说开始过的每个回合（`task_started`）都得在记录里找到它的提示，否则这份记录不算数（答 `unknown`）。提示命名文件时 Codex 会把它拆成几段文本，留痕记下各种拼法的指纹。
2. **"读尾部就能证明没收到"是错的**。Claude 的会话文件**不是按时间排序的**（记事行各有各的时间戳，最大的倒退 4 小时），按时间定位会漏掉提示。规则改为：只读末尾（4 MB）只能证明"已执行"；要证明"没到"必须读全（最多 512 MB，分块流式读、按文件和大小缓存）。读不到那么早的提示 ⇒ `unknown`，绝不猜。
3. **会话启动时第一条提示会在一个回合里跑两遍**（端到端演练第一次跑就复现，4 次里 4 次）。成因在交接窗口：提示从客户端收下到进入启动器的消息队列之间，要经过启动器的"待处理"阶段（Claude 在等 Agent 的工具清单，Pi / OpenCode / Copilot 在准备附件、解析命令）。中枢对同一条提示发了两次（入库时一次、会话上线时一次，相隔 2 ms），第二次被去重过滤器正确拒绝，但之后的"再判断"去问消息队列"手里有这条吗"——队列还没拿到，答"没见过"，于是被当成"本进程早先见过但不持有"的真正投递放了进来。现在客户端记着"已收下、还没进队列"的提示（自己缓冲的，加上启动器登记的待处理清单）：队列说没见过时不算数，回答中枢"在手里"，重放照旧丢弃；心跳的"已持有"名单也带上它们，中枢不再一遍遍重发正文。这是 12-22 那段逻辑原有的缺口，不是这轮引入的。
4. **靠核实结案后留痕没人清**。崩溃后新进程靠 Agent 记录证明"已执行"、中枢据此结案——但 `verify-delivery` 的回答没有回执，磁盘上那条 `written` 记录要等一小时才过期。现在中枢在落库之后给回答的那个进程发 `delivery-settled`（列出这次结案的提示），进程据此清掉留痕。丢了也无所谓：记录只是多留一会儿，下次照样答得出来。
5. **进程死了，会话却等人来开**。这是产品原有的行为：进程无声无息消失后，中枢先把它当作还在运行，之后显示为已停止；恢复机制对"还有提示没送到"的会话和"执行中死掉"的会话都不自动恢复。可"确认进程已死、且有未结案提示"的会话，等的不只是一个点击——提示等的是一个能把它结案的进程。现在这件事由系统自己做：
   - **runner 启动时清点**上一个 runner 留在登记里的进程（`resume-processes.json`），逐个核对是不是原来的那个进程（pid、启动标记、开机号）；已经不在的，上线后如实报给中枢（走现有的 `session-child-exited` 通知）。以前这种进程没人看着它走，中枢要等心跳超时才知道。
   - **中枢自己重新打开会话**：收到"进程已死"的通知、且这个会话的进程会写留痕（`session_epochs.journaled`）、且有未结案的提示（排队中或送出后没有下文；`lost` 不算，定时提示没到点不算）——两秒后自动拉起，不等下一次清扫。**每台机器一次只开一个**，一个结束立刻开下一个（一台刚重启的机器不会一下子被几百个进程压住）；只在原机器上开（或同一台主机上重新登记的 runner），不挪到别的机器——能结案这些提示的留痕只在那台机器上。失败了的隔 5 秒、15 秒、30 秒、1 分钟、2 分钟再试，之后保持每 2 分钟一次；**机器离线不算失败**，等它回来（合盖一小时、其间有排队提示的会话，开机后自己回来）。**主人手动停止的会话照旧只由人打开**，不会被自动重开。拉起来的进程一分钟内又死了，算同一次事故接着数，越拉越慢；连续失败一整天，才交还给人。
   - **这份名单中枢启动时从数据库里重建**，不只靠内存。中枢自己重启（每次升级中枢都会）之后，"进程不在、提示没结案"的会话会在启动三分钟后被重新接管——三分钟是给活着的进程重新报到的（升级中枢时它们都还活着，只是要重连）。
6. **会话刚被拉起的那一瞬间发消息会被拒收**（端到端循环 6 次里 2 次复现）。会话的新进程一上线，中枢就把它标成"运行中"，但拉起动作还有一小段收尾；这段时间里发来的消息被中枢以 `409 transcript_busy` 拒收，网页端会把文字退回输入框报错——而用户看到的会话明明是正常的。重启流程早就有"让消息等一等，而不是拒收"的处理（12-11 审计加的），拉起流程没有。现在 `sendMessage` 在拉起收尾期间等它结束再发；会话若被别的历史操作（回溯、分叉）占着，照旧拒收。
7. **"有没有未结案提示"的查询永远答"有"**（补单测时抓到，未发版）。SQLite 查不到行时返回 `null`，而判断写的是 `!== undefined`。后果是没有待办提示的会话也会被反复拉起。已改为按真值判断，并补了"已结案 / 已判 lost / 定时未到点 / 无提示"四种不触发的用例。
8. **"已消费"回执最多等 3 秒，在 Agent 记录读不到时是白等**（发版流水线的连续性门禁抓到；标签 `v0.2.70` 因此没有发布任何产物，修复后作为 0.2.71 发出）。这一轮新加的机制：启动器说"已接收"之后，给中枢的"已消费"回执等 Agent 自己的记录里出现这条提示再发（最多 3 秒），为的是盖住"Agent 刚接收、还没落盘"的那几十毫秒崩溃窗口。但记录**根本读不到**时（门禁用的是桩 Agent，没有会话文件；真实场景是新会话的第一条提示、文件还没建），这 3 秒就是白等——回合都结束了，中枢那行还停在"送出中"。门禁断言的正是"会话空闲 ⇒ 每条提示都已执行"，于是失败。真实场景里更糟：这 3 秒内进程若死掉，一条已经执行完的提示会变成"查不出"。现在只在记录**此刻读得到**时才等，读不到就照旧立刻确认（`readableByTheAgentRecord`）。
   - 教训：发版流水线的门禁不只有类型检查和单元测试，还有一套用桩 Agent 的连续性演练（`e2e/continuity/run.mjs`、`web/e2e/unified-weak-network.mjs`、`approval-race.mjs`、换装脚本的自测）。这次发版前只跑了后者，前者是打完标签在 CI 里才跑的。以后打标签前按 `.github/workflows/architecture.yml` 逐步在本地跑一遍。

### 这一轮改了什么

- `cli/src/api/agentRecordFile.ts`：`readJsonlRecord`（整读 / 读末尾 / 带上限回读，流式分块、缓存），去掉按时间定位的 `readJsonlTail`。
- `cli/src/api/deliveryEvidence.ts`：`coversSince` 改成三态（未给 = 覆盖全程，`null` = 只读了一部分）。
- `cli/src/codex/agentRecord.ts`：重写，三种形态 + 自检；`codexPromptForms`。
- `cli/src/claude/agentRecord.ts`、`claudeRemote.ts`、`claudeRemoteLauncher.ts`：按推送 uuid 对账（含斜杠命令）；命令回显入账；新会话在拿到 Agent 会话号时补记到留痕里。
- `cli/src/api/apiSession.ts`：
  - 客户端统一把关：启动器说"已接收"之后，`messages-consumed` 最多等 3 秒，直到 Agent 自己的记录里有这条提示再发（没有记录来源的启动器照旧立刻发）；
  - 并发的核实请求等同一个在途判定；
  - "已消费"回执等 Agent 记录里的这条提示（最多 3 秒），且只在记录读得到时才等：`sendConsumedOnceTheAgentHasIt`、`readableByTheAgentRecord`；
  - 交接窗口：`setHandoffHeldSource`、`inHand`、`heldForHeartbeat`；
  - `delivery-settled` 的处理 `retireSettledPrompts`。
- `cli/src/claude/runClaude.ts`、`pi/runPi.ts`、`opencode/runOpencode.ts`、`copilot/runCopilot.ts`：各接一行，把启动器自己的待处理清单交给客户端。
- `hub/src/sync/syncEngine.ts`：`verifyDelivery` 落库后向回答方发 `delivery-settled`；`shared/src/socket.ts`、`deliveryVerify.ts` 加这个事件。
- **进程已死、提示未结案，中枢自己重开会话**：
  - `cli/src/runner/run.ts`：启动时清点登记里的进程（`sortProcessesFoundAtStart`：还是原进程的 / 已经不在的 / 活着但证明不了的），已经不在的等中枢线路通了再报（`exitsFoundAtStart`）。
  - `hub/src/sync/syncEngine.ts`：`handleSessionChildExited` 收下通知后登记 `wantReopenForUnsettledPrompts`；中枢启动时 `wantReopensForWhatWasLeft` 从数据库重建名单；`pumpReopens` 每台机器一次开一个、一个结束立刻开下一个；`reopenTried` 按结果决定放弃 / 等待 / 退避；`reopenStreak` 把"拉起来又马上死"算作同一次事故；`reopenTimer` 让第一次尝试不必等下一次清扫；`sendMessage` 在拉起收尾期间等待。
  - `hub/src/store/messages.ts`、`messageStore.ts`：`hasUnsettledLocalMessages`。
- `cli/src/claude/catalogCache.ts`（新）、`cli/src/claude/sdk/metadataExtractor.ts`：清单探测的跨进程缓存，见下文"优化"。
- `e2e/continuity/delivery.mjs`（新）：端到端演练，见下。
- 单测：`hub/src/sync/sessionReopenUnsettled.test.ts`（自动重开的 15 种情形、中枢重启后的重建 2 种、拉起期间的消息 3 种）、`cli/src/runner/run.processesFoundAtStart.test.ts`、`cli/src/claude/catalogCache.test.ts`、`metadataExtractor.test.ts`。

### 端到端演练

`node e2e/continuity/delivery.mjs <claude 二进制>`：源码启动中枢与 runner，真实 Claude Code 执行，模型接口是演练里的本地假端点；中枢放在一层可剪断的 TCP 转发后面，剪断的瞬间其上所有连接断开、在途字节丢弃。每个场景对照三处记录（预写留痕、Agent 会话记录、中枢的行）和模型被问了几次。**全程没有任何一步由人来做**：进程被杀之后，演练只等中枢自己把会话重新打开（打开的动作是断言的对象，不是演练做的）。

| 场景 | 结果 |
| --- | --- |
| 正常投递 | 执行一次、告知一次、无遗留 |
| Agent 已接收，回执未到中枢时断网并强杀进程 | 中枢自己重开会话；新进程按 Agent 记录判"已执行"，中枢结案，留痕清掉，模型没有被再问 |
| 提示还在进程队列里时强杀 | 中枢自己重开会话；留痕证明"没到"，中枢补发，模型被问一次 |
| 写下"即将发送"的一瞬间强杀 | 中枢自己重开会话；提示在 Agent 记录里一次、结案一次。落点若在"已问模型、尚未落盘"的几毫秒窗口里，会补发一次：前一次尝试还没有任何输出就被杀了，不留痕迹 |

中断网 + 强杀之后的重开全部由中枢自己完成，演练里没有任何一步人工操作。改成自动重开之后连续 6 轮全过（每轮 42–43 秒，退出码 0）；改之前同样的循环 6 轮里有 2 轮死在"刚拉起就发消息被拒收"上（上面第 6 条）。第 4 个场景大多落在"已问模型、尚未落盘"的窗口里；"Agent 完全没拿到"的那一侧很难命中（进程热着的时候那几毫秒打不中），由单元测试覆盖。

### 优化：会话启动时不再每个会话都问一遍清单

每个 Claude 会话启动时，启动器都会**另起一个 Claude 进程**问"你有哪些工具、技能、斜杠命令"（`extractSDKMetadata`，为了让 `/` 在第一条消息之前就能补全）。这是原有行为：每个会话一次进程启动、一次模型请求、一个只写着 `hello` 的空会话文件；而会话的**第一条消息要等这份清单到手才被受理**（`messagePipelineReady`），所以它也在投递的关键路径上。自动重开会让会话启动成批出现，几百个会话就是几百次。

这份清单不取决于会话，只取决于项目、影响清单的启动参数、装的哪个 Claude、以及清单从哪些文件读出来。现在加了一层跨进程的缓存（`cli/src/claude/catalogCache.ts`，文件在 `<BERRY_HOME>/claude-catalog-cache/`）：

- 十分钟内同项目的会话共用一次探测；**同时启动的会话只探测一次**（文件锁），其余等它的结果；
- 缓存键只包含"变了就意味着清单不同"的东西：项目目录、参数、Claude 二进制、项目与用户目录下的 `commands` / `skills` 目录（一层）、已安装插件清单、`--add-dir` / `--plugin-dir` / `--settings` 指到的地方。**刻意不含 Claude 运行时自己会写的目录**（它的插件仓库每次启动都变——实测时正是这个让缓存键每次都不同，缓存一次都命不中）；
- 文件里改一个字（比如改命令的说明）缓存键看不到，十分钟内沿用它——所以有效期定得短；
- 缓存读不了、锁不上、写不进，一律照旧探测，不影响会话；等别的进程探测**最多等 5 秒**（一次探测约半秒），不让第一条消息卡在一个慢探测上；只缓存完整的结果。

真实 Claude Code 2.1.357 实测（对着本地计数的假模型端点，10 次会话启动、2 个项目）：模型请求 **10 次 → 2 次**，空会话文件 **10 个 → 2 个**，命中缓存的启动从 400–1100 毫秒降到 **0–1 毫秒**；4 个会话同时启动只探测 1 次。

**整读会话文件曾经占住进程约 1 秒**（这一版改掉了，见第 15 节）：读 Agent 记录证明"没到"时要整读会话文件，读是同步分块的，373 MB 的文件最长约 1 秒。它发生在会话自己的进程里（每个会话一个进程），不占中枢、不影响别的会话，并且按"文件 + 大小"缓存，同一个文件只整读一次。

### 规则的最终表述（按 Agent）

| Agent | 证明"已执行" | 证明"没到" |
| --- | --- | --- |
| Claude Code | 记录里有同一 uuid 的条目，或任一文本形态的指纹 | 读全之后没有，且过了 15 秒宽限。读不到那么早 ⇒ `unknown` |
| Codex | 记录里有同一 client id，或文本的任一拼法 | 读全之后没有、自检通过、过了宽限 |
| DSH | 同上 | 同上（日志每次追加都 fsync） |
| Pi | 记录里有同一文本的指纹（开启回合的提示，或 Pi 在回合边界写进去的插入提示） | 读全之后没有、过了宽限。Pi 1.8.0 的每一条路径都是先写文件再问模型，所以"没到"是查得出来的。命令可能被展开成别的文本 ⇒ 找不到时 `unknown` |
| OpenCode | 记录里有同一文本的指纹（含"实际发出去的文本"的形态） | 会话在数据库里、读全之后没有、过了宽限（对着 1.19.6 的真实数据库核实）。较新的表结构（`session_v2`）只认"找到"，不说"没到" |
| Cursor、agy | 未接读取器 | 未接。写出去过而没回执的提示 ⇒ `unknown`，走 10 分钟时钟 |

### 仍未验证与已知边界

- Cursor、agy 本机没装，读取器没有盲接——Codex 那次的教训是格式会在版本之间变，没对过真实文件的读取器宁可不要。OpenCode 本轮用隔离的数据目录加本地假模型端点造出了真实会话（1.19.6），对着真实数据库接了读取器；更新版本的 OpenCode（`session_v2` 表结构）本机没有真实数据，那种结构下只认"找到"。
- Claude Code 的记录在模型第一次输出前后才落盘：进程若恰好死在"请求已发、尚未落盘"之间，提示会被再问一次模型（没有副作用）。
- Cursor、agy、OpenCode 的启动器仍在发送时确认（OpenCode 有记录来源，已被客户端把关覆盖；丢失窗口是"确认"到 OpenCode 落库之间的几毫秒）。Pi 从这一版起在 Pi 写进会话文件时才确认。
- 启动器自己处理的命令（`/compact`、`/clear`、`/plan`）和未加 `--disable-slash-commands` 时的原生命令不留 `written` 留痕，崩溃后照旧重发一次；个别不记日志的内建命令也可能重发一次。
- 新会话的第一条提示：Agent 会话号要等初始化后才知道，在那之前崩溃 ⇒ `unknown`。
- 自动重开只对"进程会写留痕"的会话生效（本版及之后的 CLI）；旧版 CLI 的会话、以及主人手动停止的会话，仍然只由人打开。机器离线时一直等；同一台机器上连续失败一整天，才交还给人。拉起来的进程一分钟内又死，按同一次事故累计，最快也要两分钟才再拉一次——这是有意的（Agent 一启动就崩时不该不停地拉）。
- 每个会话启动时的清单探测现在十分钟内同项目共用一次；文件里就地修改（不改命令名）十分钟内不会被看到。
- 真机弱网、线上观测做不了；Android 单测本机跑不了，只在 CI 里跑。

## 15. 落地记录（确定性投递 · 第五轮：Pi 的插入提示、不阻塞的整读、OpenCode 的记录，2026-12-24）

上一轮之后剩三处没做完：Pi 的"插入提示"账算错了；整读大会话文件时会占住进程约 1 秒；OpenCode 有自己的记录却没接读取器。这一节是把它们做掉的记录。

### Pi 的插入提示（steer）：按实测重做

**实测（pi 1.8.0，读它的回合循环源码，再用真实 Pi 对着本地假模型端点做实验）：**

- `steer` 请求被接受时 Pi 只应答 `queued`，那时这条提示**只在 Pi 的内存里**，磁盘上没有；
- 回合每跑完一轮（`turn_end`），Pi 把队列里的插入提示取出，**先写进会话文件**（一条角色为 user 的消息，文本与发出的一致），再拿它去问模型；
- 模型出错时 Pi 自己重试或带着队列里的插入提示继续，哪条路径都是先写文件再问模型；
- **只有中止（abort）会让插入提示留在内存里**：之后发来的下一条提示会排在它前面被执行。`clear_queue` 能把还在内存里的提示交回来；
- 斜杠命令 Pi 会先展开再存，存下的文本与发出的不同。

**规则（现在的）：**

1. 发送前留痕（`written`），写不下来就不发。
2. **Pi 把它写进会话文件才算已消费**；以前是 Pi 应答 `queued` 就算，于是"显示已送达、其实还只在 Pi 内存里"。
3. 回合停下来（中止、出错）时还在 Pi 内存里的插入提示，用 `clear_queue` 问回来，作为一条普通提示重新发送——只跑一次。以前这种提示就此丢失：界面显示已送达，Pi 永远不会再执行它。
4. Pi 会话装上了核实的回答器与"在手里"名单（之前 Pi 是唯一不回答中枢核实的启动器），并且从 `get_state` 记下自己的会话文件——崩溃后新进程才知道去哪里查。
5. 斜杠命令不做插入（照旧排队），并且留痕标成"可能被改写"：找不到时判 `unknown`，绝不判"没到"。

**真实 Pi 演练抓到并修掉的两个旧缺陷**（单元测试都没覆盖到）：

1. **接手时中枢的重复投递被误判成拒收。** 中枢对同一条提示会发两次（入库一次、会话上线一次，相隔几毫秒）。第一次已在"对照 Agent 记录"的宽限里等着，第二次落到"没被接受"的分支，Pi 的核实器答 `unknown`，于是客户端向中枢报"拒收"，中枢把这行判成 `unverified`，记录也被忘掉。现在"正在判定 / 正在重试记录"也算"在手里"：重放照旧丢弃，核实答 `held`。
2. **普通会话从不记 Pi 的会话文件位置。** 留痕里的"会话"字段只由历史操作（回溯、分叉）填，普通会话永远是空的，于是 Pi 的记录来源一律读不到，**每一条 Pi 提示在崩溃后都是 `unknown`**。现在 `get_state` 一说出会话文件就记下。

### 整读会话文件不再占住进程

整读是证明"没到"的唯一办法，而它原来是同步分块的：211–604 MB 的真实会话文件（本机，只统计条数、不看内容）一次读要 0.42–0.97 秒，这期间会话自己的进程什么都不做。现在长的那一段按 1 MB 一片在线程池里读，片与片之间让出事件循环：

| | 改前 | 改后 |
| --- | --- | --- |
| 最长一次占住进程 | 420–970 ms（整段读就是一次占住） | 2–12 ms |
| 整读耗时 | 0.42–0.97 s | 0.47–1.05 s（相近） |
| 读一个 400 MB 文件时进程多占的内存 | 约 390 MB | ≤ 64 MB |
| 读到的条目 | — | 与改前逐个相同 |

内存降下来是因为读取器只留"能是提示的行"：Claude 的记录里工具结果是 `user` 行，占了大半；Codex 只留"回合开始 / 提示 / 用户消息"，Pi 只留用户消息。末尾（4 MB 以内）照旧同步读，≤ 13 ms。同步读中途文件变短时现在答"读不到"，不再把半截当成整份。

### OpenCode 的记录

对着真实 opencode 1.19.6（`opencode acp` 与 HTTP 接口各试一遍，隔离的数据目录，本地假模型端点）量到的事实：

- 提示被接收后**先写进它的数据库**（`message` 表一行、角色 user，文本在 `part` 表的 text 行里，与发出的一致），然后才问模型；会话一创建，`session` 表里就有它的行；
- 回合进行中送进去的提示（并发的 `session/prompt`，也就是插入提示）**立刻**写进数据库，并加入正在跑的那个回合；
- 强杀 OpenCode 之后，另一个进程只读打开数据库，写下去的提示都读得到；
- 这个版本还会建 `session_input`、`session_message` 两张表，但实测全程是空的。

规则：记录里找得到 ⇒ 已执行；会话在数据库里、整份读过后找不到、过了宽限 ⇒ 没到。两点不能让记录自己说：OpenCode 存的是**实际发出去的文本**，而每个会话的第一条提示前面带了一段工具说明；斜杠命令 OpenCode 可能在存之前展开。启动器现在把这两件事写进留痕（"实际发出的文本"的指纹、`rewritten`），找不到时只有没被改写的提示才判"没到"。

只对核实过的表结构担保"没到"。更晚的表结构（`session_v2` + `session_message`，本机没有真实数据）只用来找，找不到不判。打不开数据库（没有 `bun:sqlite`、OpenCode 刚被强杀后只读连接无法整理日志）一律答"读不到"，中枢下一轮再问。

### 这一轮改了什么

- `cli/src/pi/steerDispatcher.ts`、`loop.ts`、`runPi.ts`、`session.ts`、`promptQueue.ts`、`agentRecord.ts`：Pi 插入提示的五条规则；`takeBack`；核实回答器；会话文件位置；Pi 记录可证明"没到"。
- `cli/src/api/apiSession.ts`、`dispatchJournal.ts`、`deliveryEvidence.ts`：`rewritten` 留痕与"可能被改写的提示不判没到"；`notePromptForm`、`notePromptHeld`；"在手里"涵盖正在判定的提示；核实回答里的"在手里"兜底。
- `cli/src/api/agentRecordFile.ts`：`readJsonlRecordAsync`（分片异步读，与同步读同一份答案）。
- `cli/src/claude/agentRecord.ts`、`codex/agentRecord.ts`、`pi/agentRecord.ts`：读取器拆成"读到的行 → 记录"的纯函数加同步 / 异步两个入口；各会话的记录来源改用异步入口；只留能是提示的行。
- `cli/src/opencode/agentRecord.ts`（新）、`opencode/session.ts`、`opencodeRemoteLauncher.ts`：OpenCode 记录读取器与来源；留痕补上"实际发出的文本"与 `rewritten`。
- `e2e/continuity/pi-steer.mjs`（新）：真实 Pi 的端到端演练。

### 验证

- 单测：`cli/src/pi/*`（`steerDispatcher` 19 条、`loop`、`runPi`）、`cli/src/api/agentRecordReaders.test.ts`（27 条，含异步读与同步读同一答案、读长记录时让出事件循环）、`apiSession`、`deliveryEvidence`、`dispatchJournal`、`cli/src/opencode/agentRecord.test.ts`（7 条，在真实的 SQLite 库上建 1.19.6 的表）、`opencodeRemoteLauncher.test.ts`。
- 真实 Pi 演练 `node e2e/continuity/pi-steer.mjs`，五个场景：回合空闲时投递；回合进行中插入；回合中止时插入提示还在 Pi 内存里（问回来、单独发送、只问一次模型）；进程死时 Pi 还握着插入提示（中枢自己重开会话，Pi 的文件证明没开始，补发一次）；模型拒绝时 Pi 带着插入提示继续。连跑 5 轮全过（1 轮 + 后台 4 轮），每轮 9 条提示、模型被问 9 次、中枢 9 行全部 `invoked`。
- 真实大会话文件复测（只统计条数）：见上表。

### 已知边界

- 命令（`/skill:…`、模板）在"留痕已写、Pi 还没存下来"之间崩溃：判 `unknown`（10 分钟后 `lost`），不自动补发——窗口只有几毫秒，而补发可能把一个技能跑两遍。
- 被崩溃打断的那个回合不会在恢复后重新问一次（所有 Agent 都如此，产品决定）。
- 插入提示只有经用户扩展的 `input` 处理器改写文本时才会以别的文本送达，这一种靠"未匹配计数"兜底。
- Pi 与 OpenCode 都只在 1.8.0 / 1.19.6 上核实过；旧版 Pi 没有 `clear_queue`，插入提示会留在 Pi 那里直到下一条提示。
- OpenCode 的"已消费"仍在发送时确认（丢失窗口是几毫秒），这一步的细案另行再出。

## 16. 落地记录（确定性投递 · 第六轮：十种 Agent 一条规则、Berry 的记录、中枢不再误报，2026-12-24）

第五轮留下的账里有三条：OpenCode 的"已消费"还在发送时确认；其余启动器各写各的；线上有一条提示一直显示"服务端已收到，Agent 尚未确认接收"。这一轮把十三个启动器逐个对过代码，收成一条规则，并查清了线上那一条。架构结论与教训见 `DELIVERY_ARCHITECTURE_RETROSPECTIVE.md` 的"彻底（十）"。

### 线上那一条提示：查明

一条提示在 DSH 会话里排队很久，界面显示"服务端已收到，Agent 尚未确认接收"，中枢每分钟记一次 `prompt_not_taken`。

- 提示没丢：它一直在中枢与启动器各自的队列里，等前面的回合结束。
- Agent 活着，回合没关——它停在一个工具调用上。
- 中枢的规则是"活跃会话上一条提示排队 60 秒还没被取走就报 `prompt_not_taken`"，它只看排队了多久，不看 Agent 是不是正忙。于是Agent 越忙，报得越勤。

修的是中枢这一侧，不改协议（`hub/src/sync/sessionTaskRunner.ts`）：会话的回合开着时（`live.thinking`，或 `activeTurnStartedAt` 还在）不报，并把这一分钟的起点挪到会话空闲的那一刻；之前记下的 `prompt_not_taken` 错误与等待原因一并清掉。Agent 进程崩了仍然是另一条路：进程一退，连接断开，中枢照旧把会话重新打开。

### 另一条：一轮在 33 739 字的思考之后结束、没有正文（2026-12-24 23:26–23:27，线上一个 DSH 会话）

主人在安卓上看到一个 DSH 会话停在一段折叠的思考上，问"到底是断了还是没断"。只读查中枢的数据库与日志（在中枢服务器上解压后只取类型、长度、状态与时间，不看内容）。

**第一次答错了，这里记的是复核后的事实。** 第一次只看到"23:27 之后没有新行"，就断定回合开着、Agent 二十多分钟没输出、多半是卡住，还建议停止后重发。其实那一轮在 23:27:23 就结束了。

| 要确认的事 | 事实 |
|---|---|
| 提示送到了吗 | 送到了。23:26:00.6 那条在中枢记为 `invoked`（已被 Agent 取走） |
| Agent 干活了吗 | 干了，83 秒走完一轮 |

这一轮存下来的每一行（上一轮作对照，它的结尾是正常的）：

| 时间 | 这一行 | 上一轮的结尾 |
|---|---|---|
| 23:26:00.6 | 用户消息（4 个字） | 23:19:32 用户消息 |
| 23:26:13.1 | 思考 3 243 字 | 思考 625 / 1 719 / 3 093 / 1 675 字 |
| 23:26:13.1 | **正文 100 字** | **正文 1 309 字（最终回答）** |
| 23:26:13.1–.3 | 3 次工具调用，全部 `completed`、都有结果 | 6 次工具调用 |
| 23:27:23.2 | **思考 33 739 字**（一段，约 70 秒，末尾是完整句子） | — |
| 23:27:23.5 | 回合结束标记（`ready`） | 回合结束标记 |

| 之后 | 没有任何新行，也没有新的用户提示。结束标记是在 DSH 的这一轮请求返回**之后**才发的，所以之后不会有"迟到的输出" |
|---|---|
| 连接 | 没断。会话进程每 20 秒刷新一次心跳（`session_epochs.unjournaled_since`），00:25 仍在刷新 |
| 失败、截断 | 都没有。启动器在失败时写一行失败说明，在输出超限时写一行截断提示；这一轮两种行都没有 → 是 DSH 自己正常结束了这一轮 |
| 结束原因 | 中枢看不出来：那台机器的 DSH 不经过中枢的模型转发（转发审计里没有这个会话）。只有那台机器上 DSH 自己的记录能回答 |
| 进程版本 | 12 月 22 日 16:26 启动，`journaled = 0`：跑的是旧代码（当天的最新版是 0.2.65，上面的"失败会写一行、截断会写一行"是按那一版的启动器代码核对的） |

结论：投递没断，连接没断，输出也没丢——它确实有输出，而且是很大一段。问题是两层：模型在那一大段思考之后没有给正文就结束了这一轮（Agent 一侧，从这里分不清原因）；以及**一轮结束了，界面上没有任何东西说明"它停了、没给回答"**（产品一侧，要修）。

查库时踩的两个坑，记下来免得再踩：

- **256 字以上的行是压缩的。** `contentCodec.ts`：达到 256 字的 JSON 一律压缩成二进制存（行首 `28 B5 2F FD`），SQLite 的 JSON 函数读不了。第一次我把这些行当成"格式不明"，又按长度去猜内容。要在服务器上解压后分类，只输出类型与长度。
- **行是原地更新的。** 同一段文字的流式快照并进同一行（同一个 id 整行替换），所以一行的 `created_at` 是最后一次更新的时间，不是它第一次出现的时间；`content_revision` 是那一刻会话的已读版本号，不是这行被改了几次。

### 审计：改之前每种 Agent 在哪里说"已消费"

| 启动器 | 改之前 | 发失败时 | 留痕 |
|---|---|---|---|
| Claude、Codex、Pi | 各自的账本（第 3–5 轮） | 各自处理 | 有 |
| Copilot、Kimi、Grok | 出队后、提示还没构造（"派发提交点"） | 日志一行 | 有 |
| Berry、ZCode、Hermes | 出队那一刻（普通出队） | 日志一行 | 没有 |
| OpenCode、Cursor | 出队后、发送前；插入提示在发送时 | 日志一行 | 有 |
| DSH | 留痕写成功后、发送前 | 重启 Agent；是否重发只看传输层标记，而批次已提交 | 有 |
| agy | 请求写进 stdin 时 | 日志一行 | 有 |

### 一条规则与一个原语

原语在 `cli/src/api/promptDelivery.ts`，十个 ACP 系启动器共用（Copilot、Kimi、Grok、Berry、ZCode、Hermes、OpenCode、Cursor、agy、DSH）：

1. **先写下，再发出。** `shouldSend` 是字节出去之前的最后一道闸：留痕写不下来的提示不发（`PROMPT_NOT_RECORDED_NOTICE` 说原因），留在队列里等能写的时候。
2. **Agent 表示它拿到了，才算收下。** `AcpSdkBackend.prompt` 多了一个 `timing.onTaken`：第一条表示 Agent 在处理这条提示的更新（回显用户文本、开始思考或回答、调用工具、给出计划），或 `session/prompt` 应答，先到者为准。那一刻才 `commitBatch`、向中枢报"已消费"。会话簿记类更新不算（`promptTakingUpdate.ts`）。
3. **没发成只有三种**（`PromptSendOutcome`，由 `PromptSendSettler` 落实）：

| 结果 | 判据 | 处理 |
|---|---|---|
| `not-sent` | 没派发 / 留痕失败 / 发出前被 Stop / 传输层已关闭 | 交回**启动器自己的队列**（提示原样、localId 不变），1 秒起退避再发（翻倍，封顶 60 秒，Stop 可打断）；启动器要退出或队列已关时交回中枢。每分钟最多说一次 |
| `unknown` | 字节已写向 Agent，线路在 Agent 没有任何表示前断了 | `markIndeterminate` + `messages-indeterminate`；**不重发**，由中枢核实、Agent 自己的记录裁决 |
| `failed` | Agent 对请求回了错，且没有拿到提示的迹象 | 算已收下，作为这一回合自己的失败上报 |
| `taken` | `onTaken` 已触发 | 提交；之后的成败照常上报 |

"拿到"之前，这一批一直在"本进程持有"的名单上：出队改用延迟出队（`waitForDeferredBatch`），留痕写下的那一刻再标成"已派发"。于是中枢心跳触发的重放会跳过它（不再每 10 秒把正文重发一遍），核实答"在手里"而不是"没到"。结果未知的提示也进这份名单（`heldLocalIds`）：中枢还没听到结果时若重放了它，会被客户端的重复过滤挡下。

### 每种 Agent 现在的规则

| Agent | 留痕 | "已消费"的时刻 | 发失败 | 崩溃后能否由自己的记录裁决 |
|---|---|---|---|---|
| Claude | 有 | Claude 收下输入时（`onInputSubmitted`） | 自己的账本 | 能（会话 jsonl） |
| Codex | 有 | `turn/start` 应答 | 自己的账本 | 能（`thread/read` 的 clientId） |
| Pi | 有 | Pi 把它写进会话文件时 | 自己的账本；中止时还在内存里的用 `clear_queue` 问回来 | 能（会话文件） |
| DSH | 有 | Agent 表示拿到 | 统一规则；预约两步不变；一批最多重启一次 | 能（会话日志） |
| agy | 有 | Agent 表示拿到 | 统一规则 | 能（transcript） |
| OpenCode | 有 | 一批提示：Agent 表示拿到（0.2.72 的"发送时"已改）；插入提示：发送时（未动） | 统一规则 | 能（`opencode.db`；这一轮才列进 `AGENT_RECORD_FLAVORS`） |
| Berry | 有（这一轮新加） | Agent 表示拿到 | 统一规则 | 能（`sessions.db`，这一轮新加） |
| Cursor | 有 | 一批提示：Agent 表示拿到；插入提示：发送时（未动） | 统一规则 | **不能**：`unknown` 10 分钟后 `lost` |
| Copilot、Kimi、Grok、Hermes、ZCode | 有（后三种这一轮新加） | Agent 表示拿到 | 统一规则 | **不能**：`unknown` 10 分钟后 `lost` |

Stop 是人自己的裁决，不是失败：发出前被 Stop 的提示不发。agy 的回到输入框（`abort-restore`，同时报已消费）；DSH 的交回中枢、这一轮不再切会话。

### Berry 的记录（实测）

对着真实 Berry 0.1.1-alpha.29（`berry acp`，隔离的数据目录，里面没有配模型）量到：

- 数据库是数据目录下的 `sessions.db`（`BERRY_AGENT_DATA_DIR`，或 Berry Bot 给每个会话的目录），WAL 模式；
- 提示在 Berry **收下的那一刻**就写进 `events` 表（`type = 'user/message'`，文本在 `data.content`，与发出的一致，`source = "channel:sdk"`），早于 `turn/start`、早于问模型——回合因为没配模型立刻失败，行照样在；
- `events.session_id` 就是 ACP 的会话 id；进程被强杀后行还在；
- `sessions` 表的行随第一条消息写入。数据库里没有这个会话的行，记录就不替它说话；
- **Berry 正常退出后会删掉 `-wal` / `-shm`**，此后只读连接在第一条查询上失败（`SQLITE_CANTOPEN`）。读取器先试只读，首个查询失败就改读写打开（只执行 SELECT）。这正是新进程启动时最常见到的状态。

规则与其它记录一致：找得到 ⇒ 已执行；整份读过后找不到、过了宽限 ⇒ 没到。

### 回合内静默：把"什么都没在发生"说出来

`AcpSdkBackend.prompt` 多了一个 `timing.onStall`，由 `TurnStallWatch`（`cli/src/agent/backends/acp/turnStall.ts`）计量：

- 从请求发给 Agent 那一刻起算；Agent 发来的**任何** `session/update`（推理片段、正文片段、工具调用，乃至用量上报）都把计时归零；
- 连续 **3 分钟**没有任何更新，第一次说明；之后每 **5 分钟**再一次，每次带当时的沉默时长；
- 请求一应答就停；没发出去的提示不计。

说明只是一行状态消息（`turnStalledNotice`），不改协议，网页与安卓照常显示：

> DSH has sent nothing for 8 minutes and the turn is still open. It may be waiting on the model or running a long tool call. If this goes on for far longer than usual, stop the turn and send the message again.

它不裁决、不重发、不停止回合——一个长的沉默可能是模型在算一个大上下文，也可能是一个跑了几分钟的工具，停不停由人决定。十个 ACP 系启动器都通过 `PromptSendSettler.onStall` 接上了；agy 的内部唤醒提示（Berry Bot 自己发的）不说。与其它说明一样按分钟限速。

它要会话进程跑到新代码才生效。旧进程（如上面那个 12 月 22 日启动的）由中枢来说——见下一节。

### 中枢说两句话：一轮结束却不是正文；回合开着却没动静（0.2.76）

上面那一轮暴露的真正缺口不是投递，是**"结束"不可见**：结束标记到了中枢，界面最后一样东西却是一段折叠的思考。0.2.73 的
回合内静默说明管不到它（回合已经关了）。`hub/src/sync/turnNotices.ts`（0.2.74 带着这两句话发了版但没有行数上限，没有部署到中枢；上限在 0.2.76，0.2.75 的标签因 CI 作废）：

**一轮结束了，最后却不是正文。** 启动器的 `ready` 行存进中枢时，回看本轮最后的输出：

| 最后一条输出 | 结果 |
|---|---|
| 正文 | 不说话 |
| 思考 | `X ended this turn without a text reply. Its last output was a thinking block (33,739 characters). Send a message to continue.` |
| 工具调用 / 工具结果（不是提问、请批准的那种） | 写一行，点名工具、说明成败 |
| 提问 / 请批准计划的工具；启动器自己在这轮说过话；Agent 自己报了错；人按的停止；没有任何输出；认不出的形状 | 不说话 |

行形状与启动器的说明相同（所有端照常显示），不计为 Agent 的产出，同一个结束只说一次。

**回合开着却没动静。** 每 5 秒的不活动巡检定时器里：Agent 自己打开的回合、连续 6 分钟没有任何产出、进程心跳在 90 秒内、没有在等人
回答 → 写一行，之后这一轮里每再沉默 5 分钟一次，**一轮最多 6 行**，最后一行说明是最后一次。6 分钟是为了不出两行：0.2.73 起的启动器
3 分钟自己会说，那一行会把中枢的计时归零。Agent 一侧的说明（0.2.73 起）改成同一条上限：一轮最多 6 行，第一条之后新的沉默按 5 分钟算。

验证：`turnNotices.test.ts` 27 条、`turnNotices.engine.test.ts` 3 条（真 `SyncEngine`），cli `turnStall.test.ts` 与
`promptDelivery.test.ts` 的上限用例，四个包 typecheck，架构检查无新增违规。
未验证：线上真实会话——中枢已于 2026-12-25 部署 0.2.76，待在下一次"没有正文的回合"上核对。

### agy 的文件监听：装上之后头一两毫秒是盲区

agy 的后台唤醒靠监听会话记录文件所在目录发现。每次重新装上监听（每次回合结束、每次唤醒结束之后），头一两毫秒里写入的内容监听报不出来。实测（macOS，2026-12-24，`fs.watch` 对一个目录，装监听后向目录内文件追加）：

| 追加发生在装监听之后 | 40 次里漏掉的次数 |
|---|---|
| 同一个 tick | 5 |
| 1 毫秒后 | 1 |
| 0 / 2 / 5 / 20 毫秒后 | 0 |

而监听装上之后的兜底轮询是 30 秒一次，所以漏一次的代价是唤醒晚 30 秒。这也是 `agyReactiveWakeup.test.ts` 两条用例间歇失败的根因（改动前后都能复现，只是概率小）：用例在看到 `ready` 的同一个 tick 里追加，正好落在盲区。

修法在 `waitForNextBatchOrWakeup`：每次装上监听，启动器自己在之后补读 4 次（间隔取轮询间隔，封顶 50 毫秒）。回归用例用假定时器、让监听一件也不报，在装监听的同一个 tick 写入——修复前必红。

### 这一轮改了什么

- `cli/src/api/promptDelivery.ts`（新）、`promptDelivery.test.ts`（新）：`PromptDelivery`、`PromptSendSettler`、`guardPromptIds`、三种通知文案。
- `cli/src/agent/backends/acp/AcpSdkBackend.ts`、`promptTakingUpdate.ts`（新）：`timing.onTaken`。
- `cli/src/utils/MessageQueue2.ts`：`settleBatchIndeterminate`；`heldLocalIds` 含结果未知的提示。
- 十个启动器及其入口：`copilot`、`kimi`、`grok`、`berry`、`zcode`、`hermes`、`opencode`、`cursor`、`agy`、`dsh` 的 `*RemoteLauncher.ts` 与 `run*.ts`。
- `cli/src/api/dispatchJournal.ts`：`WRITE_AHEAD_FLAVORS` 加上后接入的六种。
- `cli/src/api/agentRecordSqlite.ts`（新）、`cli/src/berry/agentRecord.ts`（新）、`cli/src/berry/agentRecord.test.ts`（新）、`cli/src/berry/session.ts`；`cli/src/opencode/agentRecord.ts` 改用共享的打开与读取函数。
- `cli/src/api/deliveryEvidence.ts`：`AGENT_RECORD_FLAVORS` 加上 `opencode`、`berry`。
- `hub/src/sync/sessionTaskRunner.ts`、`syncEngine.ts`：`turnOpen`。
- `cli/src/agent/backends/acp/turnStall.ts`（新）、`turnStall.test.ts`（新）、`AcpSdkBackend.ts`：`timing.onStall`；`promptDelivery.ts` 的 `turnStalledNotice`、`PromptSendSettler.onStall`、`PromptDelivery` 的 `onStall`；十个启动器的接线；DSH 与 Berry 的启动器用例各一条。
- `cli/src/agy/agyAcpRemoteLauncher.ts`：装监听后的补读（`WATCHER_FALLBACK_POLL_MS`、`FRESH_WATCHER_CHECKS`）；`agyReactiveWakeup.test.ts` 的回归用例，"静默监听"两条用例改为在补读窗口之后写入。

### 验证

全部闸门按 `build.yml` 与 `architecture.yml` 的顺序在本地各跑一遍（2026-12-24 23:56 – 12-25 00:05）：

| 闸门 | 结果 |
|---|---|
| cli 全量单测 | 533 个文件、8581 条通过，0 失败 |
| hub | 4261 条：4258 通过、3 跳过、0 失败 |
| web | 593 个文件、7681 条通过（另有 1 条标明"预期失败"） |
| shared / relay | 849 条通过 / 通过 |
| 类型检查（cli、web、hub、relay） | 通过 |
| pitfalls 门禁与自测、跨端契约、架构图与架构检查 | 通过，10 条规则 0 命中 |
| 时间线与目录契约、fixtures 一致性 | 通过 |
| 弱网演练（100 轮丢回执）、连续性演练、审批竞争演练 | 通过 |
| 部署脚本自测（check-cutover、swap-hub、acceptance-restart） | 通过 |
| 真实 Claude（`delivery.mjs`） | 6 条提示，中枢 6 行全部 `invoked` |
| 真实 Pi（`pi-steer.mjs`） | 9 条消息，中枢 9 行全部 `invoked` |
| agy 唤醒用例（监听盲区修复后） | 整个文件连跑 12 次，全过 |

web 第一遍有 1 条失败：`PendingPanel.test.tsx` 在一天的最后五分钟里跑会失败（"5 分钟后"已是第二天，标签页显示星期而不是时刻）。这是用例自己的时钟问题，与这一轮改动无关，已改成两种情况都断言，重跑全过。

没在本机验证的：Android 单测与instrumentation（本机没有 JDK / SDK，只在 CI 里跑）、iOS。真机弱网与线上观测也做不了。

### 已知边界

- 没有自己记录的六种（Cursor、Copilot、Kimi、Grok、Hermes、ZCode）：`unknown` 等中枢 10 分钟后判 `lost`，由人决定重发或取消。
- 中枢还没有"Agent 忙，提示在等"的协议位：这一轮只做到不误报，界面仍是通用的等待文案。加协议位要 Web 与 Android 同步，另行安排。
- OpenCode 的"运行前先查记录"这一轮才启用，没在真实 OpenCode 上演练。
- Berry 只在 0.1.1-alpha.29 上核实过表结构；表对不上、数据库里没有这个会话的行、读取失败，一律答"读不到"，不下结论。
- 退避重发期间界面每分钟最多看到一行说明；Agent 一直起不来时提示不会丢，也不会无限刷屏。

## 17. 落地记录（确定性投递 · 第七轮：排队的提示说清在等什么；发布是一条命令，2026-12-25）

第十六轮"已知边界"里的第二条——"中枢还没有「Agent 忙，提示在等」的协议位……界面仍是通用的等待文案"——在这一轮关上。
同一天的两张截图指向同一个毛病：系统知道的事没有说出来，于是有人去猜。架构结论与教训见
`DELIVERY_ARCHITECTURE_RETROSPECTIVE.md` 的"彻底（十二）"。

### 一、排队的提示：中枢说，客户端只翻译

2026-12-25 01:24，安卓上的自动化会话：一条定时任务的提示排在一个一直在干活的回合后面 19 分钟，界面写着
"服务端已收到，Agent 尚未确认接收。请勿重发。若会话卡住，可在会话菜单选「重启会话」"，任务卡写着"已发送，但代理尚未接走这条消息"。
那是客户端按年龄猜的：过了 60 秒，所有等着的提示都是这一句。

| 中枢说的原因（`reason`） | 随行的事实 | Web / Android 说的话 |
|---|---|---|
| `agent_turn` | `turnStartedAt`、`lastProgressAt` | "等当前回合结束"；回合已满 3 分钟没有产出才补"已 N 分钟没有输出" |
| `awaiting_user` | 同上 | "Agent 在等你回答" |
| `agent_starting` | — | "Agent 正在启动" |
| `agent_offline` | — | "这台机器上的 Agent 不在线，上线后自动发送" |
| `session_archived` | — | "会话已归档，重新打开后才会执行"（0.2.80 补） |
| `dispatching` | `attempts` | "正在交给 Agent"；满 60 秒说"正在重试"；重试 3 次用尽说"卡在派发" |
| 认不出 | — | 不说话，退回按年龄（旧中枢） |

- 事件 `prompt-wait-changed { sessionId, wait }` 只在变化时发（`PromptWaitTracker`，中枢启动时先扫一遍，之后每 5 秒的巡检里扫，
  并在提示入队、回合结束、行被取走、进程挂上或离开时刷新）。
- `Session.promptWait` / `SessionSummary.promptWait` 随详情与列表行走，永不进 `session-updated` 的 patch；列表与详情的 ETag 随它变。
- （十一）的盲区：中枢重启前就开着、之后没动静的回合——`turnStartedAt` 取自回合行，`lastProgressAt` 从库里最新一行播种，没有行就为 `null`。
- 门禁第 12 条 `no-else-on-prompt-wait-reason`：Kotlin 的 `when (promptWaitReason)` 必须先点名全部五个常量。

### 二、发布是一条命令

那一夜五处失败的根子与对策、三处直接教出来的设计（先读 `/health` 再碰 nginx、公网入口不能答 503、正式运行一律在 `nohup` 下）
都写在复盘（十二）与 `deploy/scripts/README.md`，这里只列这一轮交付的东西：

| 东西 | 位置 |
|---|---|
| 中枢启动时发布内嵌网页（`<目录>/<构建号>` + `current`，最新 3 个构建留着，权限与 umask 无关） | `hub/src/web/publishEmbeddedWeb.ts` |
| `/health` 的 `build` 与 `webBuild` | `hub/src/web/server.ts`、`shared/src/buildInfo.ts`、`cli/scripts/build-executable.ts` |
| nginx 一次性跟随 `current`，经公网逐文件校验，链上最多 6 个 root | `deploy/scripts/swap-web.sh` |
| 本机：下载、校验、来历、上传 | `deploy/scripts/stage-release.sh` |
| 主机：一条命令完成整次发布 | `deploy/scripts/deploy-release.sh` |
| 主机积压（默认只列） | `deploy/scripts/prune-hub.sh` |
| 空闲检查不再数 `lost` 行 | `deploy/scripts/check-cutover.py` |
| 版本脚本的偏移量 bug | `cli/scripts/release-version.ts` |

### 这一轮还改了什么

- `shared/src/queuedWait.ts`（新）、`schemas.ts`、`sessionSummary.ts`、`index.ts`；`scripts/generate-contracts.ts` 与生成的 Kotlin 契约。
- `hub/src/sync/promptWait.ts`（新）、`syncEngine.ts`、`sessionCache.ts`、`store/turns.ts`、`store/turnStore.ts`；REST：`routes/sessions.ts`、
  `routes/bootstrap.ts`、`clientSession.ts`。
- Web：`lib/promptWait.ts`（新）、`DeliveryNotice.tsx`、`queuedMessageActions.tsx`、`useSSE.ts`、`sessionDetailRead.ts`、`sessionTasks.ts`、
  `SessionTaskList.tsx`、`UserSendState.tsx`、`SessionChat.tsx`，四语言各 8 条。
- Android：`wire/PromptWait.kt`（新）、`Session.kt`、`SessionSummary.kt`、`SyncEvent.kt`、`SessionJobVerdict.kt`；`SessionStore.applyPromptWait`、
  `SyncEventRouter`、`StoreSyncTargets`；`ChatViewModel`、`UserSendLine`、`PendingPanel`、`ChatHost`、`SessionTaskList`，四语言各 8 条。
- 文档：`docs/api/client-contract/sse.md`、`rest.md`、`deploy/scripts/README.md`、`docs/RELEASE.md`、`docs/DEVELOPMENT.md`。
- CI：`architecture.yml` 的 `imports` 一步多跑四个脚本自测。

### 验证

全部闸门按 `build.yml` 与 `architecture.yml` 的顺序在本地跑了三遍（2026-12-25 12:16 – 12:48 两遍，第二遍只重跑后改动能碰到的；
13:16 – 13:24 第三遍，是推上 `main` 的那棵树，全表重跑，数字与下表相同，架构检查对两个基线各跑一遍：`4c6589cb` 是 CI 这次的基线，
`7c217cbf` 是上一版——两边都没有新增违规，388 处原样）：

| 闸门 | 结果 |
|---|---|
| cli 全量单测 | 533 个文件通过、10 个跳过；8578 条通过、42 条跳过、0 失败 |
| hub | 4319 条：4316 通过、3 跳过、0 失败 |
| web | 593 个文件、7691 条通过（另有 1 条标明"预期失败"） |
| shared / relay | 849 条通过 / 118 条通过 |
| 类型检查（cli、web、hub、relay）、版本一致性 | 通过 |
| pitfalls 门禁与自测、跨端契约、架构图与架构检查 | 通过 |
| 部署脚本自测（check-cutover、swap-hub、swap-web、acceptance-restart、prune-hub、deploy-release、stage-release） | 通过 |
| 审批竞争、连续性演练、弱网演练（100 轮丢回执） | 通过 |
| 时间线与目录契约、fixtures 一致性 | 通过 |
| 真实 Claude（`delivery.mjs`） | 第一遍在第 4 种情形超时一次；之后本提交 7 次全过（其中 2 次压着 8 个忙循环），基线提交 `7c217cbf` 6 次全过（其中 2 次同样压着） |
| 真实 Pi（`pi-steer.mjs`） | 9 条消息，中枢 9 行全部 `invoked` |
| 真实构建（`build:web` → 内嵌 → `build:exe`） | 第一遍 `/health.build` 是 `null / unknown`（见下）；改后 macOS 的那个报出这次的提交、`ci`、构建时间；`webBuild.published` 为真，279 个文件，`current` 指向它，与中枢自己发的首页逐字节一致；Linux `x64-baseline` 与 Windows 的二进制交叉编译成功，按字节找得到提交号 |

第一遍的三处失败：

- **真实构建里构建身份是空的——这一轮自己的缺陷。** 构建脚本打印了正确的身份，编出来的二进制在 `/health` 上答
  `commit: null, source: unknown`：`bun build --define` 和 `--compile` 一起用时不生效（1.3.14），而单元测试、类型检查、
  4316 条中枢测试全绿，因为它们跑的都是源码。改走 `Bun.build({ define, compile })`，并让每次构建自己按字节找构建时间、找不到就失败。
  没有这一步，发出去的 0.2.79 会在 `deploy-release.sh` 的第 4 步（核对 `/health.build.commit`）上停下——发现得比那更早。
- cli 全量里 `compactSummaryLookup.test.ts` 一条用例失败，单独连跑 25 次全过。用例的假 `sleep` 立即返回，满负载时剩下四次尝试会在
  写入落盘前跑完。改成第一次等待之后才写文件、写完才放行等待。第二遍全量 8578 条通过。
- 真实 Claude 演练第一遍在第 4 种情形超时（见下面"已知边界"），之后 13 次里没有再出现。

第二遍里门禁自己拦下一次：`prune-hub.sh` 为了认出改名前的数据库备份写出了旧名字，`no-new-legacy-hapi-identifier` 不许——
改成不认名字的 `*.db.bak.*`，新旧备份算同一种、共用保留数。

**第三处失败在 CI 上，标签 `v0.2.78` 因此作废，本版改为 0.2.79。** `release-continuity / imports` 在 ubuntu 上跑
`prune-hub.test.sh`：夹具里 `touch -t 2025122300` 这样的 8 位时间戳，BSD 的 `touch` 接受，GNU 的拒绝，那些文件于是还是
"刚改过"，脚本按规则不删它们。本机的全套门禁都绿，是因为本机是 macOS。时间戳全部改成 12 位；之后的规矩：改过
`deploy/scripts/` 先推 `main`，等 `Architecture` 在 ubuntu 上跑绿，再打标签。同一次运行里五个平台的二进制都用新的构建接口
编了出来（`binaries` 通过）。

**第四处也在 CI 上**——推 `main` 的那一次，不在标签上：`berry-bot-android` 的 `:core:protocol:compileTestKotlin` 倒在
`PromptWaitDecodingTest.kt` 第 63、66 行。普通字符串字面量里直接夹着 JSON 的双引号，字面量在第一个引号处就结束了，编译器报的
是 `promptWait` 找不到。改成三引号原始字符串。

**安卓在本机跑了一遍 CI 的完整清单。** 此前记的"本机没有 JDK / Android SDK"只对标准路径成立：JDK 21 在 `~/.gradle/jdks/`
（Gradle 的工具链自动下载的），SDK 在 `~/android-sdk`。用它们跑 CI 的那一条命令——
`./gradlew :core:protocol:test :core:data:testDebugUnitTest :app:testDebugUnitTest :app:assembleDebug :app:lintDebug`
（另加 `--max-workers=4`）：`BUILD SUCCESSFUL in 3m 19s`，`:core:protocol:test` 1049 条、`:core:data:testDebugUnitTest` 813 条、
`:app:testDebugUnitTest` 5203 条，0 失败 0 错误——其中有 `PromptWaitDecodingTest` 4 条、`PromptWaitRoutingTest` 2 条、
`SessionStoreTest` 46 条、`PendingRowUnsettledWordsTest` 13 条、`ContractCoverageTest` 7 条；debug APK 产出，lint 通过。
跑的是修过第四处之后、也就是要打标签的这棵树。

**第五处，还是那一步。** 推上 `main`（`c2391b0a`）之后 `imports` 又倒在 `deploy-release.test.sh` 的两条锁用例上：锁的年龄用
`stat -f %m` 读、失败了退到 `stat -c %Y`，而 GNU 的 `-f` 是"文件系统模式"——它打印一整段摘要再返回 1，摘要和回退的结果一起进了
减法。`stage-release.test.sh` 里取权限位的 `stat -f %Lp` 是同一个错；只是那一步在第一个倒下的自测处就停了，它在 Linux 上一次都
没跑过。改法：年龄改问 `find -mmin`（两边同一个意思），权限位改问 python3；CI 那一步改成七个全跑完再判。顺手把
`stage-release.sh` 下载时可能带的 GitHub token 从参数列表里拿掉——先匿名取，取不到再用 token，而且走 curl 的配置走标准输入，
`ps` 看不到（自测里加了一条"私有仓库"的场景；把 token 放回参数的写法验过，确实会倒）。这些改动之后本机七个自测重跑通过。

### 上线（0.2.79，2026-12-25）

`v0.2.79` 的 `build` 一次通过（`release-source`、`prepare-web`、五个平台的 `binaries`、`release-continuity` 四项、`tests` 三项、
`darwin-agent-signatures`、`android`），13:43 发布。上线用的是这一轮写的流程，也是它第一次真用——又倒下五处，好在每一处都停在
"什么都没动"或"能接着做"的位置上：

- `stage-release.sh` 从 `origin` 推仓库名时带上了 `.git`（404，退出 3，没发任何东西）；归档名找的是 `…-v0.2.79.tar.gz`，而 CI
  发的是 `…-0.2.79.tar.gz`（同样 404）。两处都是自测的夹具照着脚本自己的假设写的，所以自测全过。修了推导和名字，自测改成与
  `build.yml` 的命名对账，并加了"不带 `--repo`，`origin` 以 `.git` 结尾 / 是 ssh 地址 / 是别的站"三个场景；上传的 tar 不再带
  macOS 的扩展属性（GNU tar 报了 11 条警告）。
- 主机上 `deploy-release.sh --dry-run` 全过（候选两次启动、`swap-hub.sh` 自己的演练、积压列表）。正式运行：13:54:07 换装成功，
  `/health` 报 `v0.2.79`、`ci`、`dfef3e7f…`、网页已发布；第 5 步 `swap-web.sh --adopt-core` 改写 include、`nginx -t` 通过，重载之后
  立刻逐个文件校验，279 个里 6 个回来 500。nginx 的错误日志说这些请求走进的是旧链（`@berry_assets_berry_web_053…`）：
  `systemctl reload` 返回之后，带旧配置的 worker 还会接一小段时间的新连接。脚本按设计回滚了 include，线上于是成了"中枢新、
  nginx 旧"——新首页引用的入口脚本经公网 500，**13:54–13:58 这四分钟里新加载的页面是坏的**（已打开的标签页不受影响）。
  修法：重载后先等入口脚本经公网回到 200 再校验；没回来的文件逐个再问一次；采用中枢自己的页面时校验失败**不再回滚**
  （旧 include 一个新文件都没有，回滚只会保证页面是坏的）。自测加了"重载后前六个请求由旧配置应答"和"一次请求没完成"两个
  场景，各自把修法拿掉验过会倒。
- 再跑一遍 `deploy-release.sh`，它在中枢已是这个版本时直接退出（"already live"），第 5–7 步没有人做。改成可续跑：记录没说做完，
  就从换装之后接着做。另外外层进程在 `nohup` 子进程结束后没有退出，会把整个流程自己再跑一遍——今天两次都恰好落进"已是这个
  版本"的分支。补了显式退出，自测钉住"发起的那一个不再自己走一遍流程"。
- 13:58 打过补丁的 `swap-web.sh` 采用成功：279 个文件经公网全部 200，入口脚本字节数与发布文件一致。14:02 续跑的
  `deploy-release.sh` 做完剩下的事：写入口探测 401，验收 `pass=6 fail=0 skip=2`，`/root/deploy/CURRENT` 写下这次发布。
  主机上的脚本在提交之前先换成了修好的版本（各留了 `.bak-<时间>`），CI 通过之后再换成提交里的那一份。

换装前的只读检查：没有等待中的审批请求、没有在途派发、2 个打开的回合。库里 `delivery_state='queued'` 的 35,031 行里 35,028 行
其实早已执行（`invoked_at` 有值）；按中枢"可投递的等待提示"的定义，真正在等的只有 3 条——都在今天，都在**已归档**的会话里。
这一处 0.2.79 说得不对：这些行会显示"等待这台机器上的 Agent 回来"，而归档的会话不会自己回来。两端的聊天页本来就有
"会话已归档 / 重新打开"，任务行也有"会话已归档，重新打开后才会执行"；等待行应当用这同一句。`v0.2.79` 已经发布，改不进去，
作为下一个补丁版本修。

`prune-hub.sh` 只列不删：按"每类保留最新 5 个"的规则，主机上有 438 项、35.6 GB 可清（数据库备份 139、drop-in 备份 92、
旧二进制 49、网页目录 43、include 备份 42、网页收据 40、暂存目录 25、二进制备份 6、脚本备份 2）。删不删没有定，什么都没删。

没在本机验证的：Android 的 instrumentation（`connectedDebugAndroidTest`，要模拟器，只在 CI 里跑）、iOS；真机弱网与线上观测。
nginx 上真实的 `adopt` 第一次在真 nginx 上跑了——倒在一次重载的过渡上（见上），修后 279 个文件全部经公网核对。

### 0.2.80：已归档会话里等待的提示（2026-12-25）

改动：`QUEUED_PROMPT_WAIT_REASONS` 多一个 `session_archived`（在 `agent_offline` 之后、`dispatching` 之前）；中枢 `readPromptWait`
在"进程不在"时先分辨 `resuming`（正在启动）、`archived`（等人重新打开），剩下的才是 `agent_offline`；Web 与 Android 各一句
（四种语言）：已发送。会话已归档，重新打开后才会执行。`GeneratedContracts.kt` 重新生成，契约文档两处跟上；pitfalls 第 12 条规则
的自测多一条"清单变了、少写一个原因会倒"；两端的覆盖测试把新原因写进清单。

| 闸门 | 结果 |
|---|---|
| cli 全量 | 533 个文件通过、10 个跳过；8578 条通过、42 条跳过、0 失败 |
| hub | 4321 条：4318 通过、3 跳过、0 失败（新增两条：已归档 → `session_archived`；引擎里归档的会话说等人重新打开，重新打开后回到 `agent_offline`） |
| web | 593 个文件、7691 条通过（另有 1 条标明"预期失败"） |
| shared / relay | 849 条通过 / 118 条通过 |
| 类型检查、版本一致性（0.2.80）、pitfalls 与自测、契约、架构图与架构检查（基线 `a96d0b97` 与 `dfef3e7f`，无新增违规） | 通过 |
| 部署脚本自测（七个）、审批竞争、连续性演练、弱网演练（100 轮）、fixtures | 通过 |
| 真实 Claude（`delivery.mjs`）/ 真实 Pi（`pi-steer.mjs`） | 通过：每条提示在 Agent 的记录上恰好一次、结算恰好一次 |
| 安卓（本机，CI 的完整 Gradle 清单） | `BUILD SUCCESSFUL in 3m 43s`：`:core:protocol:test` 1049 条、`:core:data:testDebugUnitTest` 813 条、`:app:testDebugUnitTest` 5203 条，0 失败；debug APK 与 lint 通过 |

推上 `main` 之后（`2e9e9a8b`，14:41）：`berry-bot-android` 全绿（build 与 4 个 instrumentation 分片）。`Architecture` 的 `imports`
在 ubuntu 上把 `swap-web.test.sh` 的"重载后头几个请求由旧 worker 回答"判红一次——同一份文件一小时前在 ubuntu 上是绿的，脚本自
`a96d0b97` 起没改过。查明的是自测自己的竞态：假 nginx 的"reload 后的请求数"是读文件、加一、清空重写；`verify_all` 并发的三个
请求里有一个读到另一个"已清空、未写入"的空文件，当成 0 再写回 1，计数从 7 倒退到 1，脚本串行重试的请求全被当作旧 worker
（复盘"教训"里有全文）。改成只追加一行、数行数；自测失败时打印脚本的完整输出。核对：强制交错下旧写法读成 0、写回 1，新写法
读到 8；修后本机 12 遍、ubuntu 容器（一个 CPU）15 遍全过；去掉 `settle_after_reload` 的变异体仍然倒。自然复现没有做到（旧写法
在本机 12 遍、容器 8 遍、1900 轮压测里都没再出现）。`3b4b7446` 的 `Architecture` 在 ubuntu 上四个 job 全过，`v0.2.80` 打在它上面。

同一次看见的还有 iOS：`ios.yml` 的 `package-tests` 自 `0e2cc605`（03:48）起在 `main` 上是红的——`BindLinkTests` 的参数还写着
`HAPICOMPANION`，而 `legacyScheme`、安卓、`Info.plist` 都是 `berrycompanion`。测试参数改了（`3b4b7446`）；本机没有 Xcode，这条
只能在 CI 上验——`ios.yml` 在 `3b4b7446` 上四个 job（`package-tests`、`ios-simulator`、`mac-catalyst`、`app-build`）全过。

上线（15:12–15:28）：`build.yml` 在 `v0.2.80` 上 12 分钟跑完（这次 macOS 签名没有排队），发布 9 个产物，发布说明已追加。
`stage-release.sh --version 0.2.80`（不带 `--repo`）两分钟跑完：归档 `e66e9b52…` 与可执行文件 `f2a3dac0…` 都与
`checksums.sha256` 对上，token 走 curl 的 stdin 配置，没有 GNU tar 的警告。主机上 `--dry-run` 通过（候选启动两次、9.3 GB
可用、积压列表 441 项 35.6 GB）。换装前只读检查：等待中的审批 0、在途派发 0、打开的回合 4、25 个会话在线。正式运行
15:27:13–15:27:58 **一次跑完、没有人工介入**——修好的流程第一次从头到尾真跑：预检 → 候选两次 → 备份库与设置 → 换装
（15:27:40 起，pid 113014，重启 0 次）→ `/health` 报 `v0.2.80`、`ci`、`3b4b7446…`、页面已发布 → `swap-web.sh --adopt-core`
（include 本来就指向 `current`；`nginx -t` 通过、重载、等入口脚本回来，279 个文件经公网全部 200）→ 写入口探测 401 →
验收 `pass=6 fail=0 skip=2` → 积压列表 447 项 36.0 GB（没删）→ `CURRENT`（`acceptance=passed`）。之后的只读核对：公网
`/health` 与本机一致；入口脚本 794,092 字节、首页 5,459 字节，都与发布目录里的文件逐字节相同；发布目录
`current -> v0.2.80`，`v0.2.79`、`v0.2.80` 两版在盘上；nginx 链 6 个 root、首根是 `current`；写闸文件不在；换装之后中枢
日志里 0 条错误。

各机器的 runner：主节点（主机 A）15:30:28 升到 0.2.80（`[AUTO-UPGRADE] 0.2.79 → 0.2.80 accepted`）。次节点（主机 B）15:29:45
**拒绝了一次**——`No complete OTA archive matched the signed digest; original installation preserved`：三个来源都没在各自的
预算内拿全 62 MB 的包（中枢的 GitHub 反代当天多数是 502，主机自己到 github.com 都不稳），中枢 30 分钟后再试（1/3）。
0.2.79 那次两台都是一分钟内升上的。这是发布分发的结构性问题，见复盘“还没关上的（十二）”。
半小时后的第二次尝试没有等到：15:48 另一个会话把 0.2.81（`a1bf225d`，建在 `3b4b7446` 之上）按同一条流程上了线
（只读核对过：`/health` 是 `v0.2.81`、`ci`、`a1bf225d…`，`CURRENT` 写着 `acceptance=passed`，279 个文件、入口脚本与发布目录
逐字节一致），那一轮里次节点（主机 B）`0.2.79 → 0.2.81 accepted`（15:51:23），本机也在 0.2.81。各机器的 runner 于是都在 0.2.81。

这次上线也第一次让“一版发布的页面被下一版顶掉”真的发生：停在 0.2.79 页面上的标签页再要它没加载过的块，经公网是 404
（`v0.2.79` 的入口脚本 `index-CybpEsZ_.js` → 404）。nginx 的链里只有 `current`；上一版其实还在盘上（保留 3 版），却不在链
里。前端遇到块的 404 会整页重载（`lazyWithRetry.ts`，草稿有持久化），所以会自己好，但那是靠重载。`--tag/--dist` 那条路
一直是“上一版作为兜底，旧标签页的块还能加载”，`--adopt-core` 这条路把它丢了。

修在 `main` 上（随下一次发布才到主机）：`--adopt-core` 每次把中枢还留在盘上的前几版页面放到链的最前面，中枢删掉的随之出链，
include 整理成同一个样子、没变就不写；校验时对这些页面各要一个“只有它才有”的文件，结果写进收据，没回来的说出来、不判失败。
**先在真 nginx 上跑过才推**：ubuntu 容器里装 nginx，include 照主机上的样子写，连升两版——升级后上一版的入口脚本 200、被中枢
删掉的那版 404、静态兜底仍 200、链 6 个 root、再跑一遍 include 不变。第一次跑就抓到一条：第二次升级时入口脚本本来就已经是
200（`current` 一转旧配置也答得出），脚本以为重载结束、马上问上一版页面的文件，那一刻旧配置里还没有它——误报"没有服务"。
于是等的是“只有新配置才会答 200 的那个文件”；假 nginx 也改成按“上一次重载时装进去的那份”回答、过渡期按“再上一次的那份”
回答，自测里多了这一条。核对：自测 58 条全过（本机 8 遍、ubuntu 容器里 8 遍，都 0 倒；容器里其余六个部署自测也都过）；七个变异体各自把一处修法拿掉
都倒（不写上一版页面、校验不真问、每次都重写 include、把当前页也当成留下的页面、链不截断、只等入口脚本、重载后什么都不等），
第八个（旧配置本来就会答的文件也去等）不倒——它只多打一行字，行为一样。

### 已知边界

- **真实 Claude 演练那一次超时没有查明。** 当时的现场：超时那一刻中枢那一行还是 `queued`，留痕还是 `written`，模型被问过一次，
  Agent 的记录里没有这条提示，会话进程一个也不在；那是在门禁脚本里、旁边有我自己的 vitest 循环在跑的时候。之后在本提交上
  7 次、基线上 6 次都没有再出现，其中各 2 次是压着 8 个忙循环跑的。这一轮没有动 CLI 的运行时代码，所以没有证据说它由这一轮引入，
  也没有证据说不是。再出现时用 `BERRY_E2E_KEEP=1` 跑，现场会留着。
- nginx 上真实的 `adopt`（57 个 root 的链收到 6 个、`current` 软链、兜底块）在 0.2.79 部署时第一次在真 nginx 上跑了：倒在一次
  重载的过渡上（见上），修后 279 个文件全部经公网核对。还没见过的：一版发布的页面被下一版顶掉之后，停在旧页面上的标签页
  （入口脚本加载失败时前端自己整页重载，`lazyWithRetry.ts`）——0.2.80 的部署是第一次。
- `deploy-local.sh` 仍从本机的树编译上传；它的产物在 `/health` 上是 `local`。
- OTA 镜像的暂存要不要清，取决于 CI 的增量以什么为基准——没有核对，`prune-hub.sh` 只在 `--ota-staging` 时才列它。
