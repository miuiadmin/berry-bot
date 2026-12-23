# 投递所有权与纪元：为什么升级会永久卡死一个循环任务

2026-12-17。现象：一个挂了循环任务的会话，中途经历了一次版本升级，之后
「取消未确认」「核验状态」都点不动，任务不再发新消息，`来自任务` 的那条消息永远挂着
「Agent 无法确认是否收到」。

这不是一次运气不好的偶发，而是**三个"等待"都没有到期结算**的必然结果。下面按
证据 → 死锁链 → 架构级修法 → 验收 写清楚。


> **修订（2026-12-22）：** 本文的 `lost` 语义不变——`lost` 永不自动重发，只有人点重发才走探测路径。
> 但「任何路径都不自动重发」只对 `queued`/`indeterminate`/`unverified`/`lost` 成立：自 0.2.57 起，agent 明确
> 证明自己没收到（`absent`）的行由 `auto` 边有界退避地自动重投；0.2.65 起，等待 ≥10 分钟仍 `queued` 且被
> 证明 `absent` 的行也会被强制重投（`syncEngine.redeliverQueuedBounded`，同样有上限与退避，`stopFenced` 不投）。
> 详见 `docs/DELIVERY_VERIFICATION_PLAN.md` 头部修订。


---

## 1. 现场证据（生产库里的真实状态）

| 会话 | 任务状态 | `lastError` | `pendingLocalId` | `runCount` | `nextRunAt` |
|---|---|---|---|---|---|
| `c7e1e627`（自动化） | active | `prompt_indeterminate` | `null` | **522** | 已排到未来槽位 |
| `d65b95d2`（内核） | active | `prompt_indeterminate` | `null` | **544** | 已排到未来槽位 |

两个任务都"活着、有下一个槽位、却不发消息"；`lastRunAt` 停在升级前后的那一刻。UI 上那条
`来自任务` 的消息是 `indeterminate`，唯一动作是「跳过这条消息」——而这个动作本身也走取消，
于是同样卡住。

## 2. 死锁链（每一环都在代码里）

```
① 升级替换 CLI 进程（pid / hostStartMarker 变化）
        ↓  SyncEngine.reconcileSteerDeliveryOwner（syncEngine.ts:2254）
② 当时 dispatching 的行被降级为 indeterminate   ← 正确：不声称已投递
        ↓
③ settle() 看到 indeterminate → 记 prompt_indeterminate（sessionTaskRunner.ts:270）
   ⚠ 同一函数里的唤醒只在 status === 'queued' 时发生（:318）
   ⇒ 该行永远不会再触发一次 resume：中枢在等一个它从不请求启动的进程
        ↓
④ 人点「跳过」或「取消」→ 取消跟进入队（syncEngine.ts:3296），
   promptHeld(localId) 从此为真（:3306）
        ↓
⑤ 任务的下一轮在 sessionTaskRunner.ts:235 直接返回：
   if (this.deps.promptHeld?.(buildSessionTaskMessageLocalId(task.id, task.runCount + 1))) return
   ⇒ 循环停摆，且不留任何新日志（看起来"什么都没发生"）
        ↓
⑥ 取消跟进只在 "见过 CLI（cliSeenAt !== null）" 之后才会计时放弃：
   syncEngine.ts:3328-3329、3392
   ⚠ 会话没有再起来 ⇒ cliSeenAt 永远是 null ⇒ **永不放弃**
   ⇒ promptHeld 永远为真 ⇒ 自动化和人一起被锁死
        ↓
⑦ 新跑的 verify-delivery 只能答 unknown（新进程没有这条记录），
   而 unknown 按设计不重发、不结案 ⇒ 行仍是 unsettled
   ⇒ 「核验状态」按到天荒地老也只有一句"无法确认"
```

**唯一现实的逃脱方式是重启中枢**（`cancelFollowUps` 是内存里的数组），这不是设计，
是漏洞。

## 3. 三个结构性缺口（不是三个 bug）

1. **所有权没有届期。** 一条行的"正在投递"绑定在一个进程上，但那个进程的死亡没有被当成
   一个可判定的事实：行只被降级成"不确定"，而没有变成"原所有者已不存在"。
2. **所有等待都没有终止条件。**
   - 取消确认：计时起点是"见过 CLI"，不是"取消请求发出"。
   - 待发提示：`pendingSince` 不存在，任务只能靠"槽位跳过后重试"。
   - 唤醒：只对 `queued` 行发生，`indeterminate` 行连"请把会话拉起来"都不会说。
3. **不确定会阻塞活性。** 一次不可证明的投递，可以把一条循环任务永久停在地板上——而它
   本来只需要记一笔账然后继续。

## 4. 架构级修法：五条律

### 律 1 — 投递所有权有纪元（epoch），纪元可判死

- 每条进入 `dispatching` 的行记录 `owner_epoch = {pid, startMarker, startedAt}`；
  CLI 每个心跳带 `epoch`。
- **判死规则**：epoch 的心跳超过 `EPOCH_STALE_MS`（建议 = 会话心跳超时）未到，
  该 epoch 即死亡。属于死亡 epoch 的 `dispatching/indeterminate` 行**不可能仍在那个进程的队列里**，
  只剩两种命运：已被旧进程交给 Agent（风险窗口），或随进程消失。
- 由此"不确定"从"永久"变成"限定在一个纪元"，可批量结案。
- **2026-12-24 修订（先查后结案）**：纪元更换时，若接手的进程在每次发送前落盘留痕（心跳
  `deliveryJournal: true`），且它接替的那个进程也留痕，则不再当场判死：旧进程留下的 `dispatching` 行
  走既有边转 `indeterminate`，立即向新进程发问、之后每轮清扫再问。新进程读得到旧进程写下的留痕——
  "收进队列、从未写出"即答 `absent`，中枢自动重投；答 `unknown` 的满 10 分钟
  （`session_epochs.inherited_settle_at`，落库，中枢重启不丢）才由时钟结案 `lost`。
  不留痕的进程接手（旧版本、回滚）仍当场结案，与修订前逐字一致。
  详见 `DELIVERY_VERIFICATION_PLAN.md` 第 11 节。

### 律 2 — 等待必须有绝对到期（不看对端是否出现）

| 等待 | 现在的到期条件 | 改成 |
|---|---|---|
| 取消确认 `cancelFollowUps` | 见过 CLI 后 2 分钟 | **从入队起 5 分钟**（无论 CLI 是否出现），到期结案 `lost` 并释放 `promptHeld` |
| 待发提示 `pendingLocalId` | 无 | 新增 `pending_since`；超过 `SESSION_IDLE_TIMEOUT + 1 心跳` → 记一条 `skipped: delivery_unresolved`，清 pending，继续下一槽 |
| 唤醒复活 | 3 次尝试 | 保留，到期落 `session_unavailable`（已有） |

关键点：**到期不依赖任何对端动作**。对端永不出现，也只是"到期后按最保守方式结案"。

### 律 3 — 新纪元自证（claimed-set），把"我问你答"换成"你自报"

- CLI 启动/重连时上报 `claimedLocalIds`（队列 + 已消费窗口，限量、按纪元排序）。
- 中枢收到后与自己的 unsettled 集合求差：差集里的行**在该纪元内不可能被投递**，
  直接结案（`lost` 或 `retry` 二选一，见律 4）。
- 好处：不依赖"会话恰好活着可以逐条询问"，天然幂等、可重放；`verify-delivery` 退化为
  单条复核工具，而不是唯一出路。

### 律 4 — 不确定不得阻塞活性，且终态必须可审计

- 新终态 `lost`：**可能已执行，不再自动重发**。行上留一条可见的记录，
  任务历史留一条 `skipped: delivery_unresolved`。
- 语义三分：`delivered`（已送到）/ `lost`（可能执行过，不重发，人要重发才发）/ `retry`（证明没收到）。
- 循环任务的活性由调度器保证：一次异常 → 记账 → 推进下一槽。**自动化永远不因为一条
  不可证明的投递而停摆**。

### 律 5 — 状态机闭合，且每个状态都写清"谁能让它离开"

| 状态 | 谁能让它离开 |
|---|---|
| `queued` | CLI 消费；人取消；纪元判定 |
| `dispatching` | CLI 消费；纪元死亡 |
| `indeterminate` | 人核验；新纪元自报差集；纪元死亡到期；人强制结案 |
| `unverified` | 人结案（重发/删除） |
| `absent` | 人重发；人删除 |
| **`lost`（新增）** | 人重发（走探测重发，不自动） |

规则：**没有一条边是"必须等某个进程"**。只要一条边只能靠对端，就必须再给一条只能靠时钟或人的边。

### 律 6（副产品）— 客户端不许只给一个人做不到的动作

- 任何 unsettled 行必须至少有一个"人可结案"的动作，并写明代价（可能重复执行）。
- 当前「跳过」依赖同一个不在场的进程，属于反例。

## 4.5 现场复核：四个缺口里有两个是我上一轮漏掉的（已用生产库确认）

拿到真实数据后，上一版的"取消跟进"推断只对了一半。真正让循环停摆的是另外两条：

**(a) 会话根本没有进程，而没有任何东西负责把它叫起来。**
`c7e1e627` 在生产库里 `sessions.active = 0`、`metadata.hostPid = 49350`（升级前的进程，已死）、
没有 CLI socket。而 `settle()` 的唤醒只在 `lookup.status === 'queued'` 时发生
（`sessionTaskRunner.ts:318`）；待核验的行不是 `queued`，于是**没有任何组件会为它启动会话**。
任务每个槽位只是在跳过，历史一行一小时。

**(b) 推进证据是一个自指循环。**
`canAdvanceIndeterminate` 要求"本进程上报过 idle"（`hasConfirmedIdleAfter`，且 `hostPid`/`hostStartMarker`
必须与 metadata 一致），`repeatIdleBoundary` 还要求最近一轮 turn 的 `end_reason='idle'` 且其结束时间
晚于卡住那行的创建时间（`hub/src/store/index.ts:288`）。升级后 `d65b95d2` 最近一轮的 `end_reason` 是
**`expired`**，此后没有新 prompt 投递 → 没有新 turn → 永远不会有"晚于该行的 idle" → 永远不能推进。
**"卡住"与"证据"互为前提，谁都不先动。**

**(c) 我自己上一轮引入的一个错误语义。**
CLI 对"记录里没有这个 id"直接答 `absent`。但升级后的新进程天然什么都没有；于是**一行从未被它经手过的
消息被判为"证明没收到"**，而 `absent` 正是允许人重发的那个终态 —— 方向危险。
已修：`verifyLocalIdCovered` 只在"行创建时本进程已经在服务"时才允许说 `absent`，否则 `unknown`；
中枢把 `createdAt` 随询问一起下发（`MessageRequest.createdAtByLocalId` → `verify-delivery` 事件）。

## 4.6 解锁验证（同一晚的现场实验）

- 04:5x 部署 `0.2.15`（清掉内存里的取消跟进）+ 对**没有进程的** `c7e1e627` 手动 `resume`；
- **05:03 两个循环同时恢复**：`runCount` 522→523、544→545，`lastRunAt` 更新，`lastError` 清空；
- 之后 `nextRunAt` 每 10 分钟继续推进。

这条实验同时证明了两件事：

1. 卡死不是数据坏了——**只要"有进程"且"有新的 idle 证据"，它自己就能走**；
2. 系统**不会自己制造这两个前提**：没有进程时没人叫，没有新 prompt 时没有新 turn。
   这就是为什么它必须等到人手点一次「重启会话」——也正是律 1/2/4 要补的部分。

## 5. 落地切分（按依赖排序，每步都可独立验收）

0. **（已落地，0.2.16）`absent` 必须可证明**：CLI 用进程启动时刻判断覆盖度，中枢下发 `createdAtByLocalId`。
   这一条单独就消除了"升级后每条旧消息都变成可重发"的错误。
1. **数据**：`messages.owner_epoch`、`delivery_state` 增 `lost`、`session_tasks.pending_since`、
   `session_metadata.delivery_epoch`。无需历史回填。
2. **中枢：时钟边**（律 2）——`cancelFollowUps` 绝对到期、`promptHeld` 随到期释放、
   `pending_since` 超时跳过。**这一步单独的止血价值最大**：今天的死锁里 ⑥ 和 ⑤ 立刻解开。
3. **中枢：纪元判死 + 自报差集**（律 1、3）——CLI 心跳带 epoch，启动自报 claimed-set，
   差集批量结案。
4. **中枢：唤醒补洞**——`indeterminate` / `unverified` / `absent` 行也要能触发一次 resume（当前 :318 只放行
   `queued`），因为"行在等进程，而没人叫进程"是最荒诞的一环。
4b. **中枢：推进证据不再自指**——`repeatIdleBoundary` 在"最近一轮 turn 以 `expired`/`agent` 结束"时不得
   把整个任务判死；缺的证据改由"时钟 + 人"补：`SESSION_TASK_ADVANCE_GRACE_MS`（如 2×间隔，最少 30 分钟）
   到期即允许推进，并记一行 `skipped: evidence_unavailable`。
4c. **turn 泄漏清理**——升级杀死进程会留下 `session_turns.ended_at IS NULL` 或 `end_reason='expired'` 的
   尾巴；纪元死亡时必须把这些 turn 收口（`end_reason='epoch_died'`），否则它会永久否决后续推进。
5. **客户端**（Web + Android）：`lost` 的文案与动作、任务面板显示"本槽未确认已跳过"、
   强制结案按钮；四语言。
6. **迁移**：上线后第一次扫描按差集批量结案存量 unsettled 行。

## 6. 验收矩阵（对照宪法 C1–C8）

| 场景 | 断言 |
|---|---|
| 派发中 `kill -9`，新进程起来 | 行在 1 个心跳内由自报差集结案；任务下一槽照常发送 |
| 会话再也不启动 | 取消在 5 分钟内结案；任务在预算内跳过该槽并继续（不需要人） |
| 取消失败（CLI 不响应） | 到期结案 `lost`，`promptHeld` 释放，下一次运行不被 :235 挡住 |
| 人点「强制结案」 | 行立即 `lost`，任务当拍解除阻塞，历史留一行审计 |
| `lost` 行 | 永不自动重发；只有人点重发才走探测重发路径 |
| 双向一致性 | `shared` 与 `android/core/protocol` 同步字段；Web/Android 四态 + 结案动作对等 |
| 混合版本 | 老 CLI 无 epoch 自报 ⇒ 按"纪元不可判死"处理，退化到时钟边（律 2），仍不阻塞活性 |

## 6.5 与并行发布 0.2.15 的边界（核实过，别重复劳动）

`0.2.15`（`cc43284`）已解决的部分：

- `lookupQueuedMessage` 现在区分 `verifiedVerdict`（`unknown`/`absent`），取消时对**已定案**的行
  `allowSettledDiscard`，不再死等 ACK —— 这解开了"已核验过、取消仍不确认"的那一半。
- 扫描只问 `indeterminate`，已定案的行不反复问。

**本轮诊断的三个结构性缺口在 0.2.15 里仍然成立**（已按行号核对当前 `main`）：

| 缺口 | 证据 |
|---|---|
| 取消跟进的计时起点仍是"见过 CLI" | `syncEngine.ts:3329-3330`、`:3393` —— `cliSeenAt === null` 时不计时、不放弃 |
| `promptHeld` 无到期 | `sessionTaskRunner.ts:238` 直接返回，永不再发 |
| `indeterminate` 行不触发唤醒 | `sessionTaskRunner.ts:318` 只放行 `queued` |

所以在"升级后会话再没起来"这一类里，0.2.15 之后依旧会卡；律 1、律 2、律 4 正是补这一块。

## 7. 与已完成工作的关系

- `0.2.9` 修的是"把只有人能解开的原因包装成正在重试"（`session_stopped`）。
- `0.2.11–0.2.14` 修的是"把无法判断包装成正在核验"，并真的做出了核验（`verify-delivery`）。
- 本轮暴露的是第三层：**核验问不到人时，系统没有任何别的出路**。律 1–4 就是给"问不到"
  补上时钟、自报与审计三条边，让自动化与人都能继续走。

一句话：**投递的不确定性必须被记账，不能被继承成阻塞。**
## 8. 落地记录（0.2.16，与方案的对齐）

已落地（每一条都在代码里，不是文档承诺）：

| 律 | 实现 | 证据 |
|---|---|---|
| 1 纪元可判死 | `sessions_epochs` 表（`ensureDeliveryOwnership`，幂等加列/建表，无版本门）；`observeDeliveryEpoch` 在每次心跳记录 `pid/marker`，变化即结案 | `hub/src/sync/syncEngine.ts`、`hub/src/store/messages.ts` |
| 2 绝对到期 | 取消跟进 `requestedAt` + `SESSION_TASK_CANCEL_FOLLOW_UP_MAX_MS = 5min`；待发提示 `pending_since` + 宽限 `advanceGraceFor(interval) = max(30min, 2×interval)` → `releaseUnresolved` | `syncEngine.ts`、`sessionTaskRunner.ts:releaseUnresolved` |
| 3 自报差集 | 以纪元代替逐条询问：旧于当前纪元且未 invoked 的行 **不可能** 被任何活着的进程持有 → `settleAbandonedDeliveries` 批量结案 | `store/messages.ts:settleAbandonedDeliveries` |
| 4 不阻塞活性 | 新终态 `lost`；任务记 `skipped: delivery_unresolved` 并取下一槽；**任何路径都不自动重发** | `sessionTaskRunner.ts`、`sessionTasks.releaseUnresolved` |
| 5 闭合状态机 | `getQueuedState` 不再把 `unverified/absent/lost` 当作"可投递"；`lost` 只能由人重发（走探测重发） | `messageService.getQueuedState` |
| 5 客户端 | Web `queuedMessages.deliveryLost` / `tasks.run.skippedWith`；Android `queued_delivery_lost`；四语言 | 两端文案 + 测试 |

未做（明确记账）：CLI 主动 push `claimedLocalIds`（当前用"纪元 + 时间"等价替代，少一条事件、少一处可能不同步的推送）；Android 任务历史里 `delivery_unresolved` 的专有措辞（现在落到通用 skipped 文案）。

## 9. 验收

- `hub/src/sync/deliveryClock.test.ts`：宽限按容量取大、宽限到期释放并继续、纪元变化结案（3 例）。
- 既有 4103 例全部通过，其中包括被本轮改写为"新契约"的用例：
  - 取消跟进的计时改为绝对时钟（`syncEngine.sessionTasks.test.ts`）；
  - 纪元替换后行由 `indeterminate` 变 `lost`（`steerDeliveryLifecycle.test.ts`）；
  - 未定行现在会唤醒会话一次（`sessionTaskRunner.test.ts`）。
- Web 7666、Android protocol/data/app 全绿。
