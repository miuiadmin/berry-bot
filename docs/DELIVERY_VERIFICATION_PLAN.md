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
