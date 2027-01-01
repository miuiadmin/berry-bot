# 复盘：0.2.9 → 0.2.18，这些坑有没有被架构级解决

2026-12-17。用 11 个只读审计代理分区检查了投递状态机、任务活性、升级链路、双端契约、可观测性、测试契约六个面，
共 40 条带文件:行号证据的结论。

## 结论先行

**40 条里 closed 3、partial 15、patch 22。** 没有——这批坑只被"按形状"修了三轮，没有被一条统一的架构收口。
但也不是原地打转：有三个面真的关死了（下表），其余的问题高度收敛成 5 个根类别，加 1 个让它们反复复发的放大器。

| 已结构性关闭 | 证据 |
|---|---|
| OTA 下载与换装脚本的每一处等待 | `cli/src/runner/otaDownload.ts:137-166`、`deploy/scripts/swap-hub.sh:341-366` 每处等待都绑 deadline |
| 会话恢复状态机 | `hub/src/sync/recoveryCoordinator.ts:303-313` 到期必转 `attention`；两端都渲染 status+reason+nextCheckAt |
| 任务待发提示的写入侧 | `hub/src/store/sessionTasks.ts:451-464` 单行 CAS + 事务回调，重启不重复投递（`sessionTaskRunner.test.ts:1285-1305`） |

## 五个根类别

### A. 等待没有到期条件（14 条，最大类）
判据：一条未定状态要离开，必须等另一个实体先变化，没有本侧时间推进的边。
- 宽限释放被 `kind==='repeat' && session?.active` 三重前置（`sessionTaskRunner.ts:332-336`）——store 层的 `releaseUnresolved` 本来与 kind 无关，缺口在 runner。
- 纪元判死只在会话重新活时触发（`syncEngine.ts:11254-11256`），机器永久离线时 `lost` 结构性不可达。
- 升级侧同形："被接受"替代"已验证"（`syncEngine.ts:4544-4560`，`status:'check'` 也算成功），随后 `nextAt = Infinity`（`agentAutoUpgrade.ts:132-138`）。

### B. 未定状态缺"所有权 + 期限 + 终态"（partial，危害最实）
- `lost` 曾被 `lookupQueuedMessage` 兜底读成 `queued` → 人的"重发"变成 no-op（**本轮已修**）。
- `markMessagesVerified` 没有 from 守卫 → 迟到的裁决能覆盖 `queued`/`dispatching`，把提示词静默丢弃（**本轮已修**）。
- 归集口径：`getQueuedState` 把 `lost` 同时排除在 queued 与 indeterminate 之外。

### C. 能力门禁与实现不在同一维度（partial）
`delivery-verify-v1` 由 runner 在机器 socket 广播（`shared/src/runnerCapabilities.ts:82-98`），应答实现在会话进程且只有 dsh
安装（`cli/src/dsh/runDsh.ts:289` 是唯一调用点）。于是 claude/codex/cursor/opencode/agy/pi 的会话被判 capable → 问 → 一律
unknown。讽刺的是握手早就带了答案（`apiSession.ts:618-625` 的 `deliveryVerify: true`），hub 从不读。

### D. 契约单源失守（7 条）
`DELIVERY_VERDICTS` 五态在 shared 定义一次，`schemas.ts:713`/`:1194` 各内联一份，Kotlin 再一份，Web 的 verify 通路是
三值 + `as` 断言。新增第六态时只有一处会变。`SessionTaskLimits` 八个数字逐字手抄，而 `shared/tokens`、`shared/icons`
早有 `gen:*-check` 门禁——同一仓库里，有门禁的没漂移，没门禁的漂了四次。

### E. 故障对外零证据（6 条）
`promptHeld` 挡住时直接 return（`sessionTaskRunner.ts:250-253`）：不 setError、不 recordRun、不发事件。dsh 重开退避是
两张内存 Map + `console.warn`，注释自认 "the wait is otherwise invisible"。`/machines` 只列在线设备，而离线设备正是恢复
报告里写 `device_offline` 的那台——唯一自述挂在走不到的路径上。

### 放大器 F. 测试钉的是"现在这样"
`deliveryClock.test.ts:7-9` 声称验证"三条不需要 agent 的边"，夹具是 `active: true`；`sessionTaskRunner.test.ts:836-837`
把不存在的边写成契约。0.2.x 期间已三次出现"测试把 bug 钉成期望"。

## 三个真 bug（复盘当场发现并已修，0.2.19）

| # | 症状 | 根因 | 修复 |
|---|---|---|---|
| 1 | 人对 `lost` 行点"重发"什么都没发生，界面却变成"排队中" | `lookupQueuedMessage` 的 `lost` 落到兜底 `queued`，`retryIndeterminateMessage` 遂返回 `already-queued` | 给 `lost` 独立分支（`verifiedVerdict:'lost'`），重发走 `claimIndeterminateMessage` |
| 2 | 迟到的裁决能覆盖正在投递的行 → 提示词静默不再送出 | `markMessagesVerified` 只有 `invoked_at IS NULL`，没有 from 集合 | 加 from 集合：`held` 只从 indeterminate/unverified/absent，其余只从 indeterminate/dispatching |
| 3 | 同一个 `lost` 行，Web 说"投递结果待核验"，Android 说"可能已执行" | Web 的 verdict 链缺 `lost`（文案早就写好、零引用），且 settled 集合是手写枚举 | 补 `lost` 分支；`settled` 改成"不是仍在提问"的补集；Android 的 settled 集合同样补 `lost` |

## 只做三件事的话

1. **把"到期"从 runner 下沉成 store 不变量**（类别 A 的正面）：`releaseUnresolved(taskId, localId, deadline)` 与 kind 无关，
   runner 只判定"有没有正面证据"。这一条同时关掉 queue 变体、离线变体、归档变体。
2. **给状态迁移写一张显式迁移表**（类别 B）：`delivery_state` 的每条边上写清 from 集合与"谁能让它离开"，`lost`/`absent`
   为终态（只接受 `invoked`）。迁移表进代码即校验，测试按矩阵跑。
3. **给跨端契约建生成门禁**（类别 D）：`DELIVERY_VERDICTS`、`SessionTaskErrorCode`、`SessionTaskLimits` 从 shared 生成到
   Kotlin / Web 类型，CI 跑 `--check`。没有门禁的枚举，第五次仍会漂。

## 一句话

坑没被彻底消灭，但被逼进了三个形状里：**等待必须有时钟、不确定必须有终态、契约必须有单源**。已经关死的三个面
（OTA 到期边、恢复状态机、待发提示 CAS）证明这三条在本仓库是能做到的；剩下的 22 条 patch 全部是"某一条边没跟上"，
不是"没有这条边"。

## 落地：三件事都做了（0.2.21）

| 提案 | 实现 | 证据 |
|---|---|---|
| 把"到期"下沉成 store 不变量 | `SessionTaskStore.releaseExpired(now, {except})`：一条 SQL 判定 `pending_since + max(2×interval, 30min) <= now`，**与 kind 无关、与会话是否存活无关、不问任何人**；只释放"仍存在且未解决（indeterminate/unverified/absent/lost）"的行——`queued` 是可投递、`dispatching` 在途、行已删是取消，都不算死锁；`held`（引擎持有）在写入前排除 | `hub/src/store/sessionTasks.ts`、`hub/src/sync/sessionTaskRunner.ts:releaseExpiredPrompts` |
| 状态迁移表 | `hub/src/store/deliveryStateMachine.ts`：21 条边，每条写明 from/to/actor/为什么；actor 分 `hub`（投递）、`verify`（核验回答）、`clock`（时钟）、`person`（人）；`setMessagesDeliveryState`、`markMessagesVerified`、`claimIndeterminateMessage`、`settleAbandonedDeliveries` 全部改为查表，**不再各自维护 `IN (...)`** | 矩阵测试 `hub/src/store/deliveryStateMachine.test.ts`：断言"只有人能回到 queued""settled 状态没有自动出口""每个状态可达""store 拒绝表外的边" |
| 跨端契约门禁 | `scripts/generate-contracts.ts` 从 `shared/` 生成 `GeneratedContracts.kt`（5 个 verdict、7 个错误码、9 个上限），`bun run gen:contracts:check` 进 CI；Android 的 `SessionTaskError`/`SessionTaskLimits` 改为生成物的别名，`UserSendLine` 的 verdict 分支改用生成常量；Web 的 verdict→文案改成 `Record<verdict, key>` 穷尽表 + 协议与文案对照测试 | `.github/workflows/build.yml` 的 cross-end contract gate；`web/src/components/AssistantChat/DeliveryNotice.verdicts.test.tsx` |

验证：hub **4118 例 0 失败**、web 7667、shared 842、Android 三个套件全绿；`gen:contracts:check` 在 CI 里拦漂移。

仍然记在账上的（下一轮）：类别 C 的"能力门禁与实现同维度"（把 `deliveryVerify` 从机器维度下沉到会话握手）、类别 E 的"故障对外零证据"（等待原因与到期时间投影到界面）、类别 A 的升级侧"接受≠验证"。

## 落地（二）：复盘里剩下的三项（0.2.22）

| 项 | 之前 | 现在 |
|---|---|---|
| 能力门禁与实现同维度 | `delivery-verify-v1` 按**机器**广播，dsh 的应答器在 socket 连接后才装；于是 dsh 会话永远"无能力"，其它启动器永远"有能力"却只会答 `unknown` | 心跳携带 `deliveryVerify`（由 `socket.data` 记录），hub 以**进程自报**为准；CLI 只在真的装了应答器时报 true，装上/卸下即发一次心跳；未装 → `unsupported`，不再假装问过 |
| 超时被当成裁决 | 5s 无应答被写成 `unknown` → `unverified`，此后不再被扫描 | `askDeliveryVerification` 返回 null 时**不落库**，行留在原地，下一轮扫描再问 |
| 故障对外零证据 | 六种等待各自返回，只有日志 | `session_tasks.waiting_reason` + `deadline_at` 两列，写等待时一起写、释放时一起清；Web「等待中 · 原因 · 到 HH:MM 自动跳过」、Android 同句四语言；`pendingError`、取消抱持两处都写 |
| 升级"接受≠验证" | `nextAt = Infinity`，一次"已接受"就永不再问 | 复核窗口 `AUTO_UPGRADE_VERIFY_MS = 15min`：窗口内不问，窗口后仍报旧版本 → 说"安装没有落地"，并把尝试预算清零重驱动 |
| 丢回执永久阻塞 | `unknown_outcome` 的 gate 条目留到 Core 重启 | `UNKNOWN_GATE_TTL_MS = 15min` 后条目过期，下一次请求重新读活证据 |
| 循环从不播报"只能人工升" | `attendedUpgradeNotice` 构造了实例，`reconcile` 从不调用 | `unsupported`/`exhausted` 两种不动作都经 reporter 播报一次（设备 + 命令） |

验收：hub **4123 例 0 失败**（新增 3 例：自动升复核/未落地播报、gate 到期、能力以心跳为准、超时不落库），web 7667，shared 842，Android 三套件全绿，`gen:contracts:check` 通过。CLI 全量里 `pingPeer` / `startHappyServer` / `codex` 桥等 250+ 失败在本轮改动前即存在于工作树（无改动时同文件同样失败），与投递/任务/升级三条线无关。

## 落地（三）：为什么"检查更新"还能报"未能核对发布版本"（0.2.23）

0.2.18 把检查改成"先问 Core"，但 **Core 的地址是在 AppGraph 构造时取的一次性字符串**。配对的 hub 是从 DataStore
异步加载的，冷启动那一刻 `hubRegistry.activeHubUrl` 还是 `null` → `coreOrigin` 永久为 null → 检查照旧去问 GitHub →
次节点网络受限 → 那句提示继续出现。**修的是路径，没修的是路径什么时候被决定。**

两处一起改：

1. `UpdateChecker` 的 Core 地址改成 **`coreOrigin: () -> String?`**，每次检查现取；
2. APK 的下载地址也过 Core：`browser_download_url` 里的 `https://github.com/<owner>/<repo>/releases/download/...`
   改写成 `<core>/gh/<owner>/<repo>/releases/download/...`（同一份字节，实时流式），否则"能查到版本"之后
   下载仍然直连 github.com，在同一个网络上照样失败。

测试：`UpdateCheckerTest` 覆盖"Core 答 200 → 不再问 GitHub""Core 404 → 回落 GitHub""下载地址改写到 Core 代理"。

## 防复发：把复盘变成门禁（0.2.24）

复盘的三条形状不再靠"记得"：

`bun run check:pitfalls`（`scripts/check-pitfalls.ts`，CI 里 `pitfalls gate` 一步，5 条规则，每条写明它拦的是哪一次事故）：

| 规则 | 拦的是什么 | 那次事故 |
|---|---|---|
| `no-infinite-wait` | `nextAt/deadlineAt/expiresAt/retryAt/waitUntil: Infinity` | 一次"已接受"变成永久（`nextAt: Infinity`），次节点设备停在 0.2.19 |
| `no-literal-delivery-states` | `delivery_state IN ('…')` 字面量（迁移表除外） | 四个写入者各写一份清单，`lost` 被读成 `queued` |
| `no-literal-capability` | `deliveryVerify: true` 字面量 | 机器级能力位对没装应答器的进程也为真 |
| `no-cached-remote-origin` | 类体/构造参数里缓存的远程地址（lambda 与函数内 `val` 放行） | Core 地址在构图时取一次，冷启动为 null，"未能核对发布版本"复活 |
| `no-else-on-delivery-verdict` | `when (deliveryVerdict)` 里的 `else ->` | Web 说"待核验"、Android 说"可能已执行" |

门禁自己有测试（`scripts/check-pitfalls.test.ts`，10 例）：每条规则既断言**抓得到**违规形状，也断言**放得过**正确写法——
只放行不拦的规则等于注释，乱拦的规则会被删掉。当前仓库 0 命中。

同时把最后两处 `delivery_state IN ('…')` 字面量收进迁移表（`messages.ts` 用 `deliveryFromStates('lost','clock')`，
`sessionTasks.ts` 用 `UNRESOLVED_STATES + 'lost'`）。

## 彻底（二）：不变量本身有测试，契约覆盖有第三条腿（0.2.25）

**活性矩阵**（`hub/src/sync/livenessMatrix.test.ts`，24 例）：`{repeat, queue} × {queued, dispatching, indeterminate,
unverified, absent, lost} × {会话运行, 会话离线}` 的每个格子都断言三件事——

1. 没人能说明的提示在宽限内**自己**被释放（不看 kind、不看会话是否运行、不问任何人）；
2. 仍可投递的 `queued` **不**被释放（等 Agent 不是死锁，释放会让同一提示执行两次）；
3. 没有任何自动路径把行写回 `queued`；释放后行是 `lost`，循环继续（repeat 取下一槽、queue 取下一条）。

顺带把 `markMessagesVerified` 的 actor 变成参数：核验回答走 `verify`，时钟关闭走 `clock` —— 矩阵里 `unverified`
单元第一次跑就红了，因为时钟用"核验"的边去关一条 `unverified` 行，迁移表拒绝了它。**这就是矩阵的意义：它抓到了
一条只靠场景用例永远走不到的边。**

**契约第三条腿**（`android/app/src/test/.../ContractCoverageTest.kt`）：`taskErrorRes(code)` 抽成可测的纯函数，
测试遍历 `SessionTaskErrorCodes.ALL`，要求每个码都有自己的句子（不再与 `send_failed` 共用）；`DeliveryVerdicts.ALL`
校验五个裁决齐全。`gen:contracts` 保证常量与 shared 一致，门禁保证 `when` 不漏，这条保证**有话说**。

**门禁扩到 6 条**：`no-infinite-wait` 现在匹配任何 `*At/*Until: Infinity`；新增 `no-else-on-task-error-code`，并且
两条 `else` 规则都改成**按协议覆盖度判定**——`when` 已点名全部取值时 `else` 只兜未知值、放行；漏一个就报。协议里
加一个码，CI 直接红，不需要谁记得。

## 彻底（三）：`Wait` 类型 + 长定时器命名 + 8 条门禁（0.2.26）

**`Wait`（`shared/src/wait.ts`）**：`{ source, deadlineAt, onExpiry }`，`onExpiry ∈ retry | settle | attention`。
`waitUntil()` 对 `Infinity`/`NaN` 直接抛错——**没有截止时间的等待无法构造**。升级循环的尝试记录和门禁条目都换成了
`wait: Wait`（原来的 `nextAt: number`），于是"为什么卡住、卡到什么时候、到点做什么"由同一个对象回答；`waitExpired`
是全项目唯一的过期判据。

**长定时器全部命名**：`setTimeout/setInterval` 里 ≥1 秒的字面量（18 处，hub+cli）改成有名字的常量——`MACHINE_KEEPALIVE_MS`、
`CODEX_SETTINGS_CONFIRM_MS`、`OBSERVATION_FLUSH_MS`、`DSH_FORK_RETRY_MS`… 每个都带一句"它是什么"的注释。

**门禁 8 条**（新增两条）：

| 新规则 | 拦的是什么 |
|---|---|
| `no-long-literal-timer` | `setTimeout(fn, 30000)` 这种匿名长等待——名字都没有，更谈不上界 |
| `no-undated-retry-record` | 带 `version:` 与 `attempts:` 的重试记录却没有 `wait:`——"重试到什么时候"没有答案 |

自测 16 例；仓库 8 规则 0 命中。

## 彻底（四）：把 12 个代理挑出的漏逐条关掉（0.2.27）

| 复盘发现 | 处理 |
|---|---|
| `TASK_COLUMNS` 没有 `waiting_reason/deadline_at`，写进去读不出来 | 读列清单补齐；`waiting_reason/deadline_at` 改名为 `wait_source/wait_expires_at`，`setWaiting` 收 **`Wait`**（source + deadline），死分支变活 |
| `pending_since` 没有回填，升级前的 pending 行永不被时钟释放 | `ensureDeliveryOwnership` 回填 `COALESCE(last_run_at, updated_at, created_at)`；**只在有需要且可写时执行**（无条件 UPDATE 曾让只读连接等写锁 20 分钟） |
| `/clear` 重定向的 prompt 永不释放 | 新列 `pending_session_id`（`markSent` 写入目标会话）；`releaseExpired` 的 EXISTS 按 `COALESCE(pending_session_id, session_id)` 匹配，释放时把命中的 session 交给 `markMessagesVerified` |
| `deadline_at` 与真实释放时刻两套算式 | 新增 `taskGraceMs()` / `graceDeadlineAt()`，SQL 与 runner 共用同一组常量、同一锚点 `pending_since` |
| `markMessagesInvoked` 硬写 `delivery_state='queued'`（自动回可投递） | 消费写成命名状态 `invoked`（列 NOT NULL），并成为迁移表里 `hub` 的边；投影与 `getLocalMessageStates` 对 `invoked` 视为无状态 |
| `absent` 同时是 UNRESOLVED 与 SETTLED | `SETTLED_STATES = ['lost']`，并把矛盾写进注释 |
| `markDispatchingMessagesIndeterminate` 自带上游字面量 | 用 `DISPATCH_WITHOUT_OWNER`（表导出）——第一次改成 `deliveryFromStates('indeterminate','hub')` 时把 `queued` 也带进来了，13 个 ownership 测试当场红 |
| `waitExpired` 不是"唯一判据" | 文档改为事实：只有升级循环与门禁采用 `Wait`，其余仍是手写比较（记在账上） |
| `Infinity` 仍有 8 处 | `desktopSync` 的 `retryAt.set(… Infinity)` 改为 30 分钟停放；`withRetry` 默认 `maxAttempts = 100`；ACP `timeoutMs: Infinity` → 24h 上限；`agyModels` 的排序哨兵改 `MAX_SAFE_INTEGER` |
| 一处匿名长定时器（`setInterval(…, 5_000)` 因回调含逗号漏过） | 命名 `INACTIVITY_SWEEP_MS`；规则改为"最后一个参数"匹配并覆盖 `web/src` |
| 门禁自测从不执行 | CI 的 pitfalls gate 步骤追加 `bun test scripts/check-pitfalls.test.ts` |
| Android `TaskHistory` 缺 `session_stopped`、`waitingReason` 用 else 兜底 | `TASK_RUN_FAILURES = SessionTaskErrorCodes.ALL`，七个码各有句子（含四语言新文案）；等待原因用生成的 `SessionTaskWaitingReasons` 常量；测试不再自带一份 6 码清单 |

同时扩展门禁到 8 条规则（`no-infinite-wait` 认 `?? Infinity` / `.set(…, Infinity)` / `Number.POSITIVE_INFINITY`；`no-long-literal-timer` 认回调内含逗号；`no-literal-delivery-states` 认列表；`no-undated-retry-record` 要求重试记录带 `wait`），仓库 8 规则 0 命中。

## 彻底（五）：等待统一为 `Wait`，并让门禁禁止裸数字等待（0.2.35）

`shared/src/wait.ts` 补了两个读端：

- `waitBlocks(wait, now)` —— **唯一的"还挡着吗"**，`undefined/null` 表示没有等待，调用方不必再记 `<` 还是 `<=`；
- `waitFor(source, ms, now, onExpiry)` —— "从现在起被挡 N 分钟"的标准构造。

已改写成 `Wait` 的等待（原先都是 `Map<string, number>` 或 `number` 字段）：

| 位置 | 原来 | 现在 |
|---|---|---|
| `sessionTaskRunner.retryAt` | `Map<string, number>`，`retryAt > now` | `Map<string, Wait>`，`waitBlocks` + `waitFor('task:send-retry')` |
| `sessionWakeGate.backoffUntil` | `Map<string, number>` | `backoff: Map<string, Wait>`，`waitBlocks` |
| `recoveryCoordinator.pausedUntil` | `number` | `pauseWait: Wait | null` |
| `dshReloadGate.candidateFailures[].retryAt` | `number` | `wait: Wait`，`waitBlocks` |
| `observationOutbox.retryAt / probeAt` | 两个 `number` | `retryWait / probeWait: Wait | null` |
| `desktopSync.retryAt` | `Map<string, number>` | `retryWait: Map<string, Wait>` |
| `agentModelConfigCoordinator.nextRetryAt` | `number | null` | `nextRetryWait: Wait | null` |

**门禁第 9 条 `no-bare-wait-field`**：`retryAt|backoffUntil|blockedUntil|pausedUntil|nextRetryAt|recycleRetryAt` 这类"时间名"的
`Map<..., number>()` 或 `: number` 字段一律报错，必须换成 `Wait`（读用 `waitBlocks`/`waitExpired`）。自测 18 例，仓库 9 规则 0 命中。

仍未收口的：`syncEngine` 的 `dshRecycleRetryAt`、`spawnDedupe`，恢复存储里 SQL 侧的 `deadlineAt > ?` 谓词，以及"缓存 TTL / 单次 RPC 超时"这一类（它们不是等待，规则也刻意不拦）。

## 彻底（六）：最后一处裸数字等待 + 存储型截止时间 + `Ttl`（0.2.36）

- `syncEngine.dshRecycleRetryAt`：`Map<string, number>` → `Map<string, Wait>`（`waitFor('dsh:recycle-backoff', …)`），
  两处 `… > now` 改 `waitBlocks`。
- `syncEngine.spawnDedupe[].expiresAt`：换成 `Ttl`（`ttlUntil('spawn-dedupe', 5min, now)`、`ttlExpired`）——缓存条目
  不是"等待"，但同样要有来源与尽头。
- `recoveryCoordinator` 里读的是**行上的 `deadline_at`**（不是 `Wait`），新增 `deadlinePassed(deadlineAt, now)` 作为
  "存储型截止时间"的唯一拼法，原来手写的 `now >= row.deadlineAt` 改用它。
- `shared/src/wait.ts` 因此有三种东西、三条判据：`Wait`（等的是别人，`waitBlocks`/`waitExpired`）、存储型
  `deadlineAt`（`deadlinePassed`）、缓存 `Ttl`（`ttlExpired`）。它们都拒绝无穷。

门禁 9 条，其中 `no-bare-wait-field` 覆盖 `retryAt/backoffUntil/blockedUntil/pausedUntil/nextRetryAt/recycleRetryAt`。
`expiresAt` 这类 TTL 字段**刻意不在门禁里**：全仓有 22 处（passkey 的一次性 store、git 缓存、会话访问缓存、relay 能力缓存、
模型目录缓存…），要么全部换 `Ttl`、要么不拦；现在只在新代码用 `Ttl`，这笔账留着。

## 彻底（七）：缓存寿命也用 `Ttl`，门禁第 10 条（0.2.37）

- 九个模型目录缓存（`claudeModels` / `codexModels` / `copilotModels` / `cursorModels` / `dshModels` / `grokModels` /
  `kimiModels` / `opencodeModels` / `piModels`）从 `expiresAt: number` 换成 `ttl: Ttl`（`ttlUntil('<name>:catalog', CACHE_TTL_MS, now)`），
  读取改 `!ttlExpired(cache.ttl, now)`；`cursorModels` 的"空缓存"哨兵从 `expiresAt: 0` 变成 `ttl: null`（`ttlExpired(null)` 为真）。
- 门禁第 10 条 `no-bare-ttl-field`：`expiresAt: number` 一律报错；**例外写在规则里、带理由**——
  `shared/src/wait.ts`（`Ttl` 自身的定义）、`workGraph.ts` / `rpcMethods.ts`（协议上的租约字段，用的是对方机器的单调时钟）、
  以及六个尚未迁移的有界 TTL 缓存（`git.ts`、`passkey.ts`、`socket/handlers/cli/index.ts`、`codexRemoteLauncher.ts`、
  `agentQuotas.ts`、`sessionProxy.ts`）。规则自测 20 例，仓库 10 规则 0 命中。

**为什么留例外而不是硬拦**：那六个是**有界** TTL（分钟级、有上限），不会像 `Infinity` 那样让等待变永远；把它们逐个换成 `Ttl`
要动六处带测试的公共接口（如 `CachedGeneratedImage.expiresAt` 被路由与测试直接断言），下一轮再收。

## 彻底（八）：门禁第 10 条再无内部例外（0.2.38）

上一轮留下的六个「未迁移缓存」全部改成 `Ttl`，规则里的那份例外名单**删掉了**：

| 文件 | 缓存 | 现在 |
|---|---|---|
| `hub/src/web/routes/git.ts` | 生成的图片 LRU | `CachedGeneratedImage.ttl`，`ttlUntil('git:generated-image', …)` |
| `hub/src/web/routes/passkey.ts` | 挑战 / 授权码 / 原生登录防重放 | `ChallengeEntry.ttl`、`CodeEntry.ttl`、`ReplayGuard.claim(key, ttl)` |
| `hub/src/socket/handlers/cli/index.ts` | 会话访问记忆表 | `ttlUntil('session-access', …)` |
| `cli/src/codex/codexRemoteLauncher.ts` | steer 对账条目 | `ttlUntil('codex:steer-reconcile', 60s, …)` |
| `cli/src/agent/agentQuotas.ts` | 配额响应缓存 | `ttlUntil('agent-quotas', …)` |
| `cli/src/agentModelConfig/sessionProxy.ts` | relay 能力缓存 | `ttlUntil('relay-caps', …)` |

规则现在只剩三个**非缓存**例外：`shared/src/wait.ts`（`Ttl` 自身的定义）、`shared/src/workGraph.ts` /
`shared/src/rpcMethods.ts`（协议上的租约，用对方机器的单调时钟）。自测 20 例，仓库 10 规则 0 命中。

## 彻底（九）：复盘 0.2.38 的 73 条结论（0.2.39）

| 复盘发现 | 处理 |
|---|---|
| `pending_since` 回填在加列那次 open 被跳过（列快照早读），`catch {}` 吞一切 | 先 ALTER 再重读列；`catch` 只忽略只读错误，其余 `console.warn` |
| `/clear` abort 只搬消息，不搬 `pending_session_id` → 永不被时钟释放 | abort 事务里把 `pending_session_id` 改回源会话 |
| `promptSessionId(task)` 现场重算，重定向后 settle 记成 cancelled；`onDeliveryLost` 发错会话 | 有 pending prompt 时读列；`onDeliveryLost` 用 `released.pendingSessionId` |
| HTTP/SSE 丢 `deliveryVerdict` → 刷新后 `absent`/`lost` 退回「再核验」 | `StoredMessage` 加 `deliveryVerdict`，序列化器拷贝 |
| Android 无 `delivery-verified` 事件、`markDeliveryVerified` 拒 `lost`、verify 分支漏 `lost` | `SyncEvent.DeliveryVerified` + 路由 + `MessageWindowStore` 处理；白名单改生成常量并含 `LOST`；`ChatViewModel` 用 `DeliveryVerdicts.*` |
| `lookupQueuedMessage` 只看 `invoked_at`，`setMessagesDeliveryState` 可写 `invoked` | 两判据都认；setter 入参 `Exclude<DeliveryState,'invoked'>` |
| `deliveryEdgeMatrix` 少 `invoked`；`lost` 注释与 `lost→invoked` 边矛盾 | 矩阵补 `invoked`；注释改为「不会回到可投递」 |
| `onlineMessagePruner` 自带字面清单，门禁只认 `IN ('` | 清单改由 `UNRESOLVED_STATES` 拼；门禁认 `NOT IN ('` |
| 门禁不在自动合并必需检查里 | `test.yml` 的 `core` job 增加 pitfalls gate + 自测 |
| 门禁名字白名单太窄（`*Until`/`*Deadline`/`cooldown`/`nextSlot` 全放过） | 扩名；`hubEntryManager` grace/wake-grace、`sessionCache` queued-thinking 等待改 `Wait`；协议投影/存储列/两个参数型 helper 列入具名例外 |
| wait 词汇不覆盖 web | `web/src` 引入 `@berry/protocol/wait`，`DeliveryNotice` 改 `waitUntil/waitExpired/waitRemainingMs` |
| 契约测试只查错误码，verdict 用 `containsAll`，waiting reason 无断言 | 改为断言顺序（`assertEquals`）、waiting reason 每个一条独立文案、未知 reason 有兜底；`SessionTaskList` 抽出 `waitingReasonRes` |

## 彻底（十）：十种 Agent 一条投递规则（0.2.73）

0.2.68–0.2.72 的五轮给"一条提示从中枢到 Agent"的每一跳都留了痕，并让 Claude、Codex、Pi、DSH、agy、OpenCode 六种 Agent
能被自己的记录证明。但"什么时候算 Agent 收下了"和"没发成怎么办"这两件事，十三个启动器各写各的。这一轮先把每一种都对过
代码，再收成一条规则、一个原语（`cli/src/api/promptDelivery.ts`）。落地细节、实测与验证在
`DELIVERY_VERIFICATION_PLAN.md` 第 16 节；这里只记架构上的结论与教训。

### 审计：改之前每种 Agent 在哪里说"已消费"

| 启动器 | 改之前"已消费"的时刻 | 发失败时 | 留痕 |
|---|---|---|---|
| Claude、Codex、Pi | 各自的账本（第 3–5 轮已做） | 各自处理 | 有 |
| Copilot、Kimi、Grok | 出队之后、提示还没构造（"派发提交点"） | 只有日志 | 有 |
| Berry、ZCode、Hermes | 出队那一刻（普通出队，队列自己确认） | 只有日志 | **没有** |
| OpenCode、Cursor | 出队之后、发送之前；插入提示在发送时 | 只有日志 | 有 |
| DSH | 留痕写成功之后、发送之前 | 重启 Agent；是否重发只看传输层的标记，而这一批已经提交 | 有 |
| agy | 请求写进 stdin 时 | 只有日志 | 有 |

三个后果，都是"没有统一规则"的直接产物：

1. **"已消费"早于 Agent 真正拿到。** 在那个窗口里崩溃、或 Agent 根本没读，中枢以为执行了，其实没有——就是"发了消息没响"。
2. **发失败只有一行日志。** 提示要么就此丢下，要么被盲目重发；后者可能让一条提示跑两遍。
3. **普通出队的四个（Berry、ZCode、Hermes、agy）**：提示出队之后、确认之前不在任何队列里。中枢的心跳每 10 秒把它的正文
   重发一遍（整个回合都如此），核实却可能答"没到"。

### 一条规则（`PromptDelivery`，十个 ACP 系启动器共用）

1. **先写下，再发出。** 发不出一个字节之前先留痕；留痕写不下来的提示不发。
2. **Agent 表示它拿到了，才算收下**——那时才提交这一批、向中枢报"已消费"。不是出队时，不是管道接受请求时。
3. **没发成只有三种，每种只有一个答案**（`PromptSendOutcome`）：

| 结果 | 含义 | 处理 |
|---|---|---|
| `not-sent` | 没发出去：没派发、留痕失败、发出前被 Stop | 交回启动器自己的队列，1 秒起退避重发（翻倍，封顶 60 秒）；启动器要退出或队列已关时交回中枢 |
| `unknown` | 字节已写向 Agent，线路在 Agent 没有任何表示前断了 | 标成"结果未知"，告诉中枢；**绝不靠猜重发**——由 Agent 自己的记录裁决 |
| `failed` | Agent 对请求回了错，且没有任何拿到提示的迹象 | 算作已收下，作为这一回合自己的失败上报 |
| `taken` | Agent 已拿到 | 提交；回合之后的成败照常上报 |

"拿到"的信号（`AcpSdkBackend.prompt` 的 `timing.onTaken`）：第一条表示 Agent 在处理这条提示的更新（回显用户文本、开始思考或
回答、调用工具、给出计划），或 `session/prompt` 应答——先到者为准。会话簿记类更新（`usage_update`、`state_update` 等）不算：
Cursor 队列空着时也一直报 `running`。

### 这轮抓到并修掉的缺陷

| # | 症状 | 根因 | 修复 |
|---|---|---|---|
| 1 | 线上一条提示一直显示"服务端已收到，Agent 尚未确认接收"，中枢每分钟报一次 `prompt_not_taken` | Agent 活着、回合没关（卡在一个工具调用上），提示本来就该等；中枢的 60 秒规则只看"排队了多久" | 中枢：回合开着时不报，并把计时的起点挪到会话空闲的那一刻（`sessionTaskRunner` 的 `turnOpen`）。不改协议 |
| 2 | agy 的提示出队后到确认前"不在任何队列里" | 普通出队 | 改成延迟出队（`waitForDeferredBatch`），与其它启动器一致 |
| 3 | DSH 起不来时，"把批次交回中枢 + 发 `ready`"变成死循环：DSH 被一次又一次拉起，每次都失败 | 中枢一收到 `ready` 就立刻把排队的行交过来；DSH 每个发出前失败的出口都自己交回并自己发 `ready`（三处条件还各不相同） | 交回启动器自己的队列并退避；只在循环末尾发一次 `ready`，且自己的队列非空时不发 |
| 4 | DSH 掉线后提示可能悄悄丢了：这一批在**发送之前**就已提交，中枢以为已消费；DSH 也许从没读到 | 提交早于发送；掉线后是否重发只看传输层的标记 | 按 `PromptSendOutcome` 裁决：`unknown` 标成结果未知、绝不重发，由 DSH 自己的记录定；`not-sent` 才重发；一批最多重启一次，再死就交回队列退避 |
| 5 | DSH 的重试循环里，每个发出前失败的出口都用 `continue` 跳到下一轮，把循环末尾的收尾（收起"思考中"、`ready`）一并跳过了，于是每个出口各自手写一遍 | "每条路径都要经过"的逻辑写在循环末尾，而 `continue` 不经过它 | 出口只做一件事（交回）；收尾留在循环末尾，只有一处 |
| 6 | Cursor 的启动器从不调用 `delivery.noteSent` | 接入时漏了一行；更严的 `outcomeOf` 一上就暴露（26 个用例失败） | 补上 `timing.onSent` |
| 7 | OpenCode 能读自己的记录，却没列进 `AGENT_RECORD_FLAVORS` | 0.2.72 的遗漏 | 补上；它的"运行前先查记录"这才真正生效 |
| 8 | Berry 的数据库被 Berry 正常关闭后，只读连接打不开（`SQLITE_CANTOPEN`） | WAL 模式的库正常退出时会删掉 `-shm`，只读连接不能重建它 | 先试只读、首个查询失败就改读写打开（只执行 SELECT） |
| 9 | Stop 落在"发出前的安静等待期"时，agy 照样把提示发了出去 | `shouldSend` 不看 `turn.aborted` | 不发，回到输入框 |
| 10 | agy 的后台唤醒有时晚 30 秒才被看到 | 每次重新装上会话记录的文件监听，头一两毫秒里写入的内容它报不出来（实测：装监听的同一刻追加，40 次漏 5 次；1 毫秒后漏 1 次；2 毫秒后不漏）；而监听装上后的兜底轮询是 30 秒一次 | 装监听后由启动器自己再读 4 次（每个轮询间隔一次），不再只靠监听 |
| 11 | 回合开着、Agent 却好几分钟没有任何输出，界面只有一个转圈的停止按钮，人只能猜是断了还是在算（本机一个 DSH 会话卡在一个工具调用上，五个小时） | 心跳在答、回合没关、中枢没有错误——系统知道的都说"没事"，唯独没说"什么都没在发生" | 请求发出后 Agent 连续 3 分钟没有任何更新，聊天里出一行说明，之后每 5 分钟一次（`AcpSdkBackend` `timing.onStall`，十个 ACP 系启动器都接了） |

### 教训

- **钩子是契约，不是可选件。** 新加的两个钩子（`onRetryQueuedMessage`、`onBeforeReuseLocalId`）一上线，九个启动器入口的测试
  假会话立刻倒下（95 个用例）。这是对的信号：如果写成 `session.onRetryQueuedMessage?.(...)`，测试会绿，而一个缺钩子的会话
  类型会在生产里悄悄失去"结果未知"的保护。**宁可让假对象补齐，不让产品代码对缺失沉默。**
- **交给后端的回调必须是不依赖 `this` 的箭头字段。** 后端是"不绑定"地调用 `timing.onSent/onTaken` 和 `shouldSend` 的。
- **循环里的 `continue` 会跳过写在循环末尾的东西。** 收尾、退避这类"每条路径都必须经过"的逻辑，要么放在循环顶部，要么让出口
  根本不 `continue`。
- **重试的间隔放在循环顶部。** 放在循环体里的某个分支，总有一条 `continue` 绕过它。
- **"交回 + 通知对方"是一对动作，单独看都对，合起来可能是热循环。** 对方一收到通知就重放，这一侧一重放就失败再交回。
- **出队方式决定提示在谁手里。** 普通出队之后，提示既不在队列也不在途；延迟出队让它一直在"本进程持有"的名单上。
- **更严的裁决会暴露一直存在的漏洞。** `outcomeOf` 收紧后 Cursor 的 26 个失败不是新 bug，是旧漏洞第一次被看见。
- **测试假 Agent 会把旧行为钉成期望。** "Stop 落在安静等待期"的用例在假 Agent 里给**每一次**模型切换都装一次 Stop；
  旧行为下只有一次切换，所以从没暴露。行为改对之后，用例要表达的是"一次 Stop"，不是"每次切模型都 Stop"。
- **只读打开不是永远可行的。** "Agent 刚被正常关闭"恰好是新进程启动时最常见到的状态。
- **"活着"不是"在干活"。** 进程在答心跳、回合还开着、日志里没有错误，这三件事都为真的时候，Agent 一样可能几个小时
  没有输出（本机一个 DSH 会话，回合卡在一次工具调用上）。投递这一侧能说的都说了（提示已取走、连接没断），剩下那个
  问号是"它在不在动"——这也要由系统来说，不能留给转圈的按钮。看门狗要分清两种沉默：通知还在到（在推理、在流式输出）
  是正常的；一个通知都没有才叫停顿。
- **"没有新行"不等于"回合还开着"，先看最后一行是什么。** 2026-12-24 夜里主人在安卓上看到一个 DSH 会话停在一段折叠的
  思考上，问"到底是断了还是没断"。我第一次答错了：只看到"23:27 之后没有新行"，就断定回合开着、Agent 二十多分钟没输出、
  多半是卡住，还建议停止后重发。复核后的事实是：那一轮在 23:27:23 **已经结束**——思考、100 字正文、三次工具调用、一段
  33 739 字的思考，然后是与之前每一轮相同的结束标记；模型在那一大段思考之后没有给正文就结束了这一轮，没有失败、没有截断。
  结束标记之后没有新行，只是因为没有新提示。两件事都得由系统说出来，不能靠人查库：回合开着却很久没有更新（#11，这一版）；
  回合结束却没有文字回复（下一版，由中枢来说）。
- **查库时先弄清行的存法。** 那次我把 256 字以上的行当成"格式不明的行"，又按长度去猜它们是什么——其实它们只是压缩存储
  （`contentCodec.ts`：达到 256 字的 JSON 一律压缩成二进制），解压之后类型一目了然。猜出来的"事实"不是事实。
- **确认的时刻变了，用例要等确认本身。** "已消费"从出队时挪到 Agent 表示拿到之后，凡是"等提示计数一变就断言已确认"的用例
  都成了竞态：本机整套跑绿，CI 上挂了一条（OpenCode 一条用例，重跑通过）。确认是一个独立的事件，用例要等它，不要等它的前一件事。
- **刚装上的监听有盲区。** `fs.watch` 对装上之后头一两毫秒的写入不保证报出来；装完监听必须自己再读几次，
  不能把"读一次 + 等监听"当成不漏。兜底轮询的间隔决定了漏一次的代价——这里是 30 秒。

### 还没关上的

- ~~回合结束了却没有文字回复，界面上没有任何东西说明它停了~~、~~中枢一侧的"回合静默"说明~~：0.2.76 由中枢来说，
  见下面"彻底（十一）"（0.2.74 带着这两句话发了版，但没有行数上限，中枢没有部署它；0.2.75 的标签因 CI 作废；中枢于 2026-12-25 部署的是 0.2.76）。
- **静默很久之后要不要自动停止并补发"继续"。** 自动恢复的代价是可能打断一个真的还在算的模型；这是产品决定，
  等主人拍板，不替他定。
- Claude、Codex、Pi 走自己的通道，不经过 `AcpSdkBackend`，Agent 一侧的静默说明没有接；它们的回合开着没动静，
  由中枢那一行来说（6 分钟）。
- 没有自己记录的六种（Cursor、Copilot、Kimi、Grok、ZCode、Hermes）：`unknown` 只能等中枢 10 分钟后判 `lost`。
- 中枢还没有"Agent 忙，提示在等"这个等待原因的协议位；这一轮只做到"不误报"，界面仍显示通用的等待文案。加协议位要
  Web 与 Android 同步。
- OpenCode 的"运行前先查记录"这一轮才启用，没在真实 OpenCode 上演练过（读取器本身在 0.2.72 对着真实 1.19.6 核实过）。
- 本机几个旧会话进程还跑在 0.2.67 / 0.2.71 的代码上，重启由主人决定。

## 彻底（十一）：中枢把回合的两种状态说出来（0.2.76）

2026-12-24 夜里那个 DSH 会话的教训（见上面"教训"一节的更正）：一轮**结束了却没有正文**，结束标记到了中枢，可界面上
最后一样东西是一段折叠的思考，看起来像断了。0.2.73 的"回合内静默"说明管不到它——那针对的是回合**开着**却没动静，
而这一轮每一步之间最长 70 秒。

两种状态都该由系统说出来，而且**由中枢来说**：它对每种 Agent、对还在跑旧代码的进程都成立，Web 与安卓不用改。

### 一轮结束了，最后却不是正文

启动器的 `ready` 行存进中枢时（`SyncEngine.handleRealtimeEvent` 里原本就在处理它的地方），中枢回看这一轮最后的输出
（`hub/src/sync/turnNotices.ts` 的 `readTurnEnd`，从 `ready` 往前读到本轮最后一条输出为止）：

| 这一轮的最后一条输出 | 中枢做什么 |
|---|---|
| 正文 | 不说话 |
| 思考 | 写一行：`X ended this turn without a text reply. Its last output was a thinking block (33,739 characters). Send a message to continue.` |
| 工具调用 / 工具结果（不是向人提问、请人批准的那种） | 写一行，点名工具、说明成败 |
| 向人提问、请人批准计划的工具（`AskUserQuestion`、`request_user_input`、`ExitPlanMode`…） | 不说话——它在等人 |
| 启动器自己在这轮里写过说明（失败、截断、中止、静默…）、或 Agent 自己报了错 | 不说话——已经有人说过了 |
| 这一轮是人按的停止（中枢的 `abortSession` / 强制停止入口记下时间） | 不说话 |
| 提示之后什么输出都没有；或 `ready` 之后已经跟着别的东西 | 不说话 |
| 认不出的行形状 | **绝不读成"没回复"**，不说话 |

写下去的行与启动器自己的说明同一个形状（`event` / `message`），所有端照常显示；它**不算 Agent 的产出**（不刷新任何
"最近在动"的计时）。同一个结束只说一次。

"认不出就说不了话"是这一条的安全边界：线上目前只有 Claude（`output` / `assistant`）与 DSH（`codex` / `message` 等，
与 Pi、agy、OpenCode、Berry、Cursor、Kimi、Copilot、Grok、Hermes、ZCode 同一套）两种存法，都在读得懂的范围内；
Codex 的正文怎么存还没对着真实数据核过，所以 Codex 的回合若以别的形状结尾，中枢不说话，而不是说错。

### 回合开着，却很久什么都没来

每 5 秒的不活动巡检（`SyncEngine` 构造时装上的定时器，`expireInactive` 与 `pumpReopens` 之后）里，对**Agent 自己打开的**回合（`SessionCache.agentTurnSilences`：`thinking` 为真，且不是
"中枢替空闲 Agent 捧着一条排队提示"的那种）：

- 连续 **6 分钟**没有任何产出（没有存下来的行，也没有流式片段）→ 写一行；之后这一轮里每再沉默 **5 分钟**一次；
- **一轮最多 6 行**，最后一行说明"这是最后一次，直到 Agent 再有产出"；Agent 中途有产出后再沉默，从最后一次产出算 5 分钟。
  不设上限的版本在 0.2.74 里发过版：中枢当下有 9 个开着没关的回合（有卡了几个小时的），每 5 分钟一行，一夜就是上百行——
  那不是"说现状"，是刷屏。所以 0.2.74 没有部署到中枢，上限放进了 0.2.76（0.2.75 的标签因 CI 两次失败作废）；
- Agent 一侧的说明（cli `TurnStallWatch`，0.2.73 起）同一轮改成同一条规则：一轮最多 6 行，第一条之后新的沉默按 5 分钟算
  （原来第一条之后再沉默要等"3+5=8 分钟"，阈值随说过几次累加，是个副作用）；
- 进程心跳必须在 90 秒内——不答心跳的会话不是"在默默干活"，它会自己显示成离线；
- 有问题或权限在等人回答 → 不说话；
- 这一行本身不算产出。

6 分钟不是 3 分钟，是为了**不出两行**：0.2.73 起 ACP 系启动器自己 3 分钟就会说，那一行是存下来的行，会把中枢的计时
重新归零——中枢永远到不了 6 分钟。旧代码的进程、以及 Claude / Codex / Pi 这些启动器没有看门狗的，才轮到中枢说。
句子与启动器的那一句相同（`turnStallNotice`）。

两句话都只说现状：不重发、不停止、不改回合。

### 核对

- `turnNotices.test.ts`（27 条）：按形状回放 2026-12-24 那一轮（读到 33 739 字的思考）、正常结尾、点名工具、提问类工具、
  启动器说过话、Agent 自己报错、没有输出、认不出的形状、Claude 的三种结尾；真库写入与分发；停止；同一个结束不重复；
  巡检的 6 分钟 / 5 分钟节奏、心跳过期、等回答、排队提示不算回合。一轮最多 6 行且最后一行说明、第一条之后再沉默按 5 分钟算。
- cli `turnStall.test.ts`：一轮最多 6 行、最后一行说明、第一条之后新的沉默按重复间隔算；`promptDelivery.test.ts`：
  最后一行的文字。
- `turnNotices.engine.test.ts`（3 条）：真的 `SyncEngine`，`ready` 事件进来 → 写一行并发出；正常结尾不写；中枢停止过的不写。
- 架构检查：第一版从 `sync` 引了 `notifications` 里的两个小函数，被检查指出成环（5 条），改用 `shared` 的 `classifyKind`
  与 `getFlavorLabel`——跨目录的小依赖，先看有没有 `shared` 里的现成判定。

### 教训

- **"结束"本身是一种要说的状态。** 系统把"开始想了"显示成转圈，却对"这一轮结束了、没给回答"不置一词——转圈停了，
  可屏幕上没有任何一行字说它为什么停。
- **两个组件都可能说同一句话时，让后说的那个等得久一点，比互相认对方的句子稳。** 不需要认版本号，也不需要匹配文字：
  先说的那一行自然会重置后说的计时。
- **新协作者挂在真实运转的路径上，不挂在被测试直接调用的方法里。** 巡检一开始放在 `expireInactive` 里，中枢全量测试
  倒了 36 条：那批用例用 `Object.create` 造出一个没跑构造函数的"半个引擎"，直接调 `expireInactive`，上面没有这个
  协作者。挪到构造函数装上的定时器回调里就对了——生产里每次巡检都会走到，测试的半个引擎根本不该走到；不用 `?.`
  把一个构造函数必设的依赖假装成可选。
- **认不出的形状要落到"不说话"这一边。** 宁可漏说一轮，不能把有回复说成没回复。
- **换完中枢不等于部署完：首页和它引用的脚本是同一次部署的两半。** 2026-12-25 部署 0.2.76 时中枢换了、网页那一步没做，
  约 35 分钟里首页是新版、它引用的 199 个脚本有 124 个回 500——首页由中枢发出，`/assets/` 却还由 nginx 上一版的目录链
  提供。这种状态下 `swap-web.sh --check` 照样通过（它只问中枢自己 `127.0.0.1:3006`），只有经公网逐个文件核对、以及
  `acceptance-restart.sh` 的 `page` 一项才看得出来；那一项过不了时要当真。

### 还没关上的（十一）

- 两句话是英文的（与启动器的说明一致），没有随界面语言变化。要本地化得把它们变成结构化事件、由 Web 与安卓各自渲染——
  这是协议改动，两端同步做。
- Codex 正文在库里的形状没对着真实数据核过；核过之前 Codex 的回合结束不触发这一行。
- **中枢重启之前就开着、之后一直没动静的回合，中枢不说。** `SessionCache.agentTurnSilences` 只量这个中枢进程见过的产出
  （`agentProgressAtBySessionId` 没有记录就跳过，不猜）。每次部署都会重启中枢：重启时开着的回合里若有卡死的，只剩 Agent 一侧的
  看门狗替它说（要会话进程跑到 0.2.73 之后的代码），旧进程与 Claude / Codex / Pi 就没有人说。补法：像 `getAgentProgressAt`
  那样，从库里这个会话最新一行播种一次，配一条"重启后沉默的回合"的用例。0.2.76 部署后的头 30 分钟线上没有触发过任何一句
  （17 次回合结束都有正文，开着的回合最长沉默 203 秒），效果尚待在真实回合上核对。
- 0.2.73 的 CI 第一遍挂在一条测试时序缺陷上（OpenCode 用例"提示计数一变就断言已确认"）。确认的时刻挪到了 Agent 表示
  拿到之后，这类断言都是竞态；已改成等确认本身（5 处，全库扫过没有别的）。标签没有动，重跑通过后发布。

## 彻底（十二）：排队的提示说清在等什么；发布是一条命令（0.2.79）

2026-12-25 的两张截图。一张是安卓上的自动化会话：一条定时任务的提示写着"服务端已收到，Agent 尚未确认接收。请勿重发。
若会话卡住，可在会话菜单选「重启会话」"，任务卡写着"已发送，但代理尚未接走这条消息"——其实它排在一个**一直在干活**的
回合后面，排了 19 分钟；那句话把人往唯一会切断这个回合的操作上引。另一张是那一夜部署留下的现场：中枢换了而网页那一步
几小时后才做，线上跑的二进制是工作站上编译的，磁盘满了。两件事同一个毛病：**系统知道的事没有说出来，于是有人去猜。**

### 一、排队的提示为什么在等，由中枢说

客户端过去拿不到任何状态，只能按年龄猜：过了 60 秒，所有等着的提示都是那一句"Agent 尚未确认接收"。可中枢一直分得清
Agent 自己开的回合和它替空闲 Agent 捧着的提示——等的原因至少有五种，每一种由不同的事情结束。

协议（`shared/src/queuedWait.ts`）：`QueuedPromptWait { reason, since, turnStartedAt?, lastProgressAt?, attempts? }`，
`reason` 是 `agent_turn | awaiting_user | agent_starting | agent_offline | session_archived | dispatching` 之一
（`session_archived` 是 0.2.80 补的，见下面“上线”一节），**由中枢判定，从不由年龄推断**；
每个原因都点名什么结束这次等待（回合结束、人回答、进程回来、中枢自己的重投）。事件 `prompt-wait-changed { sessionId, wait }`
只在变化时发（`PromptWaitTracker`）；同一份事实随会话详情与列表行走（`Session.promptWait`、`SessionSummary.promptWait`），
永不进 `session-updated` 的 patch——它是这一刻的状态，不是会话的属性；列表与详情的 ETag 随它变，所以条件请求不会把一句
过时的话留在一个开着的页面上。

（十一）留的那个盲区顺手关上：**中枢重启之前就开着、之后一直没动静的回合**，过去量不到。现在 `turnStartedAt` 取自回合行
（`session_turns` 的开始时间，重启后仍在），`lastProgressAt` 从库里这个会话最新一行播种一次（没有行就如实为 `null`），
客户端只说回合开了多久，不说沉默多久。

客户端只做一件事：**把原因翻译成一句现状**，Web 与安卓同一条规则（`web/src/lib/promptWait.ts`、安卓 `UserSendLine.promptWaitWords`）：

| 中枢说的 | 客户端说的 |
|---|---|
| `agent_turn` | 等当前回合结束（立刻说，不等 60 秒）；回合已 **3 分钟**没有产出才补一句"已 N 分钟没有输出" |
| `awaiting_user` | Agent 在等你回答一个问题 |
| `agent_starting` | Agent 正在启动 |
| `agent_offline` | 这台机器上的 Agent 不在线，上线后自动发送 |
| `session_archived` | 会话已归档，重新打开后才会执行——归档的会话不会有 Agent“回来”（0.2.80 补） |
| `dispatching` | 正在交给 Agent；**60 秒**没接走说"正在重试"；重试 **3 次**用尽说"卡在派发"，建议查看会话 |
| 认不出的原因 | 不说话，退回按年龄（旧中枢）——宁可少说一句，不说错 |

已有的裁决（已核实未执行、没能查明、未定的残留）优先于它；插入提示（steer）各行仍走自己的路。客户端记下"这句话什么时候
说过"，同一个原因不反复刷，原因一变马上换。

门禁第 12 条 `no-else-on-prompt-wait-reason`：Kotlin 里 `when (promptWaitReason)` 必须先点名全部五个常量，才允许有 `else`。
新增一个原因时，编译器会替每一个端叫一声。

### 二、发布是一条命令

那一夜五处失败，逐个找到根子：

| 失败 | 根子 | 对策 |
|---|---|---|
| 中枢换了，网页那一半 35 分钟（0.2.76）与 4 个半小时（0.2.77）之后才换；其间首页是新版，引用的脚本 124 个回 500 | 两半各做各的：首页由中枢发，`/assets/` 由 nginx 从另一份目录发，没有任何东西让它们同步 | **网页跟着中枢走。** 中枢每次启动把内嵌的网页写到 `<目录>/<构建号>/`，核对每个文件的大小，把 `current` 原子地转过去（`publishEmbeddedWeb`）；nginx 一次性 `--adopt-core` 指向 `current`。此后换中枢就是换网页 |
| `swap-web.sh --check` 通过，而 nginx 答着 500 | 它问的是中枢（`127.0.0.1:3006`，发的是内嵌的网页），不是 nginx | `--public-url` **必填**，构建里的每个文件经 nginx 要一遍，有一个不是 200 就回滚 include；没有能看见 nginx 的地址就拒绝，不盲着通过 |
| nginx include 里 57 个 root | 每换一次网页加一个 | 最多留 6 个（第一个加 5 个兜底，链尾以 `=404` 收尾） |
| 线上中枢是工作站编译的二进制，顶着发布的标签；从主机上看不出来 | `/health` 只有一个标签，标签是部署的人写的；本机的部署脚本上传自己这棵树编出来的东西 | `/health.build`（`commit` / `source` / `builtAt`，编译时用 `bun build --define` 写进二进制）；`stage-release.sh` 写 `PROVENANCE.txt`（CI 构建的提交号、两个哈希）；`deploy-release.sh` 拒绝 `local`（除非明说 `--allow-local-build`），并要求 `/health.build.commit` 等于来历里的提交号 |
| 磁盘 80 GB 用满，中枢停了两个半小时 | 没有任何东西清理：每次发布留一个暂存件、一个备份、一个网页目录、一个暂存目录、一份 drop-in 备份 | `prune-hub.sh`：认得这些东西，按修改时间保留最新 N 个；**默认只列不删**；正运行的、`CURRENT` 点名的、nginx 还引用的、最近一小时动过的不碰 |
| 没有单一的部署入口：先做哪一步、做不做检查，随人 | 一份在人脑子里的清单 | 本机 `stage-release.sh` → 主机 `deploy-release.sh`：一个锁，一步一检，哪一步不过就停在哪一步（见 `deploy/scripts/README.md` 的表） |

`deploy-release.sh` 里三处是那一夜直接教出来的：

- **先读 `/health` 再碰 nginx。** 版本、提交号、来源、网页是否发布——任何一样不对，停下来时 nginx 还是原样，
  页面还是上一个完整的版本，而不是又一次"首页新版、脚本 500"。
- **公网入口对一个未登录的 `POST` 答的不能是 503。** 升级后客户端能读、每次写都 503，是升级留下的 nginx 写闸——
  验收里原本没有一项能看见它。
- **正式运行一律在 `nohup` 下。** SSH 断线是一个 HUP：换装到一半，它触发 `swap-hub.sh` 的回滚；日志也随连接一起没了。
  此前是人手写 `nohup … & wait $!`。只在有终端时才这样做不够——`ssh host bash …` 根本没有终端可看，而那正是命令被输入的方式。

另外两件顺手的事：`check-cutover.py` 的"到期待投递"不再数 `delivery_state='lost'` 的行（那是中枢自己的裁决，不会再发，
设备也确认不了；数进去的话，有过 `lost` 行的主机 `--require-idle` 永远过不了）；`release-version.ts` 里只有一个捕获组的
正则把"偏移量"当成了后缀——`berryVersionName=0.2.77` 升出来是 `0.2.78273`，而它的测试用的是 `toContain('…=1.2.3')`。
现在回调按位置取组，测试钉住整行，并多一条"升完之后 `checkReleaseVersions` 为空"。

### 核对

- 协议与中枢：`promptWait.test.ts`、`promptWait.engine.test.ts`（真的 `SyncEngine`，事件带 `namespace`）、`sessionCache.turns.test.ts`
  （重启前后）、`turnNotices.test.ts` 的"重启前沉默的回合"、`clientSession.test.ts`（ETag 随每个事实变）、REST 三处的引擎测试；
  20 个替身引擎补 `getPromptWait`。全量见下面的"落地记录"。
- Web：`promptWait.test.ts`、`DeliveryNotice.verdict.test.tsx`（裁决优先、原因立刻说、3 分钟静默、认不出的原因不说话）、
  `useSSE.test.ts`（事件写入详情与列表行）、`sessionTasks.test.ts`（任务卡）。
- 安卓：`PromptWaitDecodingTest`、`PromptWaitRoutingTest`、`SessionStoreTest`（读取期间到达的事件不丢）、`PendingRowUnsettledWordsTest`；
  CI 的那条 Gradle 命令在本机也跑了一遍（1049 + 813 + 5203 条全过，debug APK 与 lint 也过）——JDK 与 SDK 其实在本机，
  只是不在标准路径上，见"教训"最后一条。
- 部署：`swap-web.test.sh`（假 nginx 按 include 的链回答，含"中枢答 200 而 nginx 答 500"那一夜的情形）、`prune-hub.test.sh`、
  `deploy-release.test.sh`（顺序、每一步失败停在哪、写闸、`nohup`、单飞锁）、`stage-release.test.sh`（主机那一段在带前缀的
  本机目录里真跑）、`check-cutover.test.py`（`lost` 不算到期）；七个脚本的自测都进了 CI 的 `architecture.yml`。
- 内嵌网页发布：`publishEmbeddedWeb.test.ts`（8 条：写入、`current` 翻转、保留数、半途的目录、不抛异常、与 umask 无关的可读权限）。
- 真实构建：`build:web` → 内嵌 → `build:exe`，macOS 的那个真的启动起来——`/health.build` 是这次的提交、`ci`、构建时间；
  `webBuild.published` 为真，279 个文件，`current` 指向它，与中枢自己发的首页逐字节一致，权限 755 / 644；Linux
  （`x64-baseline`，中枢用的那个）与 Windows 的二进制在本机交叉编译出来，按字节找得到提交号，Windows 的文件名没有多出一个 `.exe`。

### 教训

- **中枢知道的事，客户端不该猜。** 一句按年龄写的话，把一个在干活的回合说成了卡死，并把人引向重启。
- **校验要问真正对外提供服务的那个。** 问中枢"你的块在吗"，中枢永远说在——它发的是自己内嵌的那份。
- **"部署完了"必须能从线上自己读出来。** 一个写在 drop-in 里的标签证明不了二进制是谁、在哪、从哪棵树编的；能证明的东西
  得编进二进制里，再由发布脚本拿它对账。
- **一条命令比一份清单可靠。** 清单会随人、随夜里三点的状态而变；命令每次都一样，还会把没做的那一步说出来。
- **自测抓到的东西，上了生产才会以停机的形式出现。** `deploy-release.sh` 的计划数组里有一个命令替换在没有 `--prune` 时
  返回 1，`set -e` 让整个脚本在预检之后无声退出——自测头两遍各倒了三十多条。测试替身自己也要有护栏：ssh 替身在没有前缀时
  差一点就在本机执行 `mkdir /root/…`（被 macOS 的只读 `/root` 挡住），现在它没有前缀就拒绝执行任何东西。
- **`toContain` 不是断言一行的办法。** 版本号后面跟一个数字也能通过；要钉住整行，再让发布门禁读一遍。
- **"编进二进制了"只有真实构建能证明。** `bun build --define` 和 `--compile` 一起用时并不生效（1.3.14）：构建脚本打印了
  正确的身份，编出来的文件里一个字都没有，四千多条中枢测试和类型检查全绿——因为它们跑的都是源码。把这个二进制真的启动
  起来读 `/health`，才看见 `commit: null, source: unknown`。改走 `Bun.build` 的接口（它的 `define` 生效，跨平台目标、
  `.env` 不自动加载、特性开关都核对过），并让每一次构建自己按字节找构建时间，找不到就失败。
- **只在一种系统上跑过的自测，只在那一种系统上算数。** `prune-hub.test.sh` 的夹具用 8 位的时间戳把文件"变旧"：BSD 的
  `touch` 接受，GNU 的报 `invalid date format`——于是在 Linux 上那些文件还是"刚改过"，脚本按规则不删它们，两条断言倒下，
  发布任务被跳过，`v0.2.78` 这个标签作废（本版是 0.2.79）。当时以为本机没有 Linux 可跑（其实 OrbStack 的 Docker 在，见下面
  “并发”那一条），好在 CI 的 `Architecture` 在每次推 `main` 时就会在 ubuntu 上跑这七个自测——**改过 `deploy/scripts/` 就先推
  `main`，等它绿了再打标签。** 时间戳一律写成 12 位。
- **"试一个、失败了再退到另一个"不是可移植。** 同一天第二次在 ubuntu 上倒下：锁的年龄用 `stat -f %m` 读，失败了退到
  `stat -c %Y`；GNU 的 `-f` 是"文件系统模式"，打印一整段摘要再返回 1，摘要和回退的结果一起进了减法。
  `stage-release.test.sh` 里取权限位的是同一个错，只是没人看见——CI 那一步在第一个倒下的自测处就停了，它在 Linux 上一次都
  没跑过。两条改法：用两边同一个意思的一条命令（`find -mmin`），或者按系统明明白白地选；别用"失败就换一个"。CI 那一步也
  改成七个全跑完再判。先推 `main` 这一条规矩当天就把自己证明了：这两处是在推 `main` 时被看见的，不在标签上。
- **"本机没有"要先查再写。** 安卓这一侧一直记成"本机没有 JDK / SDK，只能靠 CI"，于是 `PromptWaitDecodingTest.kt` 里一个
  字符串字面量的错误只能等 CI 来报。其实 JDK 21 在 `~/.gradle/jdks/`（Gradle 的工具链下载的），SDK 在 `~/android-sdk`，CI 的
  整条 Gradle 命令在本机 3 分 19 秒跑完，七千条单测全过。查工具链要查它实际在的地方，不能只看 `PATH` 和 `/usr/libexec/java_home`。

- **自测的夹具照着脚本自己的假设写，自测就什么也没证明。** 归档名、仓库名的推导，都是脚本和夹具一起错的，第一次真用 404。
  夹具要和真正产物所在的地方对账（自测现在读 `build.yml` 的命名）；凡是脚本对外部事实的假设——文件叫什么、谁回答什么——
  都要有一条用例是照着那个事实写的。
- **检查失败时"回到从前"不一定是恢复。** 中枢已经是新的，它发的首页引用的文件旧 include 一个都没有；把 include 回滚回去
  不是恢复到一个好状态，而是保证坏状态。回滚的目标必须是一个完整的状态（中枢与网页同属一版），否则就不要回滚——留下新的，
  报告没被服务的文件，让下一次运行接着做。13:54–13:58 那四分钟是这样来的。
- **重载不是一瞬间的事。** `systemctl reload nginx` 返回之后，带旧配置的 worker 还会接一小段时间的新连接；校验抢在这时发出，
  就把一次过渡读成了"页面不完整"。等新配置真的生效（入口脚本回来）再问，没回来的再问一遍。假 nginx 不会重载，所以自测里
  从来没见过；现在自测里有这个场景。
- **停下之后要能接着做。** 发布在第 5 步停下，再跑一遍却被告知"已在线"而什么都不做——"已在线"只说了中枢。记录没说做完，
  就从停下的地方接着做；发起发布的那一个进程在子进程结束后要退出（那天它没退，自己又把流程跑了一遍，两次都只是碰巧无事）。
- **第一次真用就是最后一次测试。** `--dry-run` 全过，因为演练不碰 nginx；五处缺陷没有一处能在演练里看见。新流程的第一次真用
  要有人盯着、按步骤看输出，每一步失败之后线上是什么状态要事先想清楚——那天是靠这一点在四分钟里把页面修好的。
- **测试替身里的共享状态，要和它替的那个东西一样经得起并发。** 假 nginx 的“reload 后头 N 个请求由旧 worker 回答”是一个计数器：
  读文件、加一、清空重写。`verify_all` 一次并发问三个文件，其中一个恰好在另一个“已清空、还没写入”的窗口里读到空文件，当成 0，
  再把 1 写回去——计数从 7 倒退到 1，脚本自己串行重试的三个请求全被当作旧 worker，自测判红（推 0.2.80 时，CI 的 ubuntu 上一次；
  同一份文件此前在本机跑过 12 遍、在 ubuntu 容器里 8 遍，都没碰上）。计数改成只追加一行、数行数：短的追加是原子的，计数只增不减；
  修后本机 12 遍、ubuntu 容器（压到一个 CPU）15 遍全过，CI 的 ubuntu 上也过了。机理是用强制的交错证明的（旧写法读成 0、写回 1；
  新写法读到 8）；自然发生率在这台机器上太低，1900 轮压测（400 轮不限 CPU、1500 轮压到半个 CPU）里 0 次，没能自然复现。
  Linux 容器是 OrbStack 自带的 Docker（`docker --context orbstack run --rm -v <仓库>:/w:ro ubuntu:24.04`，装上 `python3` 就能跑
  这七个自测）。同时：自测失败时只打印脚本的最后一行，等于没有现场——现在失败会把脚本的完整输出连同没被服务的文件和状态码
  一起打出来（去掉 `settle_after_reload` 的变异体上核对过）。
- **"已经 200"不等于"已经生效"。** 真 nginx 上的第二次升级：`current` 一转，带旧配置的 worker 也答得出新的入口脚本，
  脚本以为重载已经结束，马上去问链里新加的上一版页面——那一刻旧配置里还没有它，答 404，被记成"没有服务"。假 nginx
  从文件里读 include，改完立刻就是新配置，从来造不出这个窗口；现在它按"上一次重载时装进去的那份"回答，过渡期按"再上一次
  的那份"回答，于是这条在自测里也会倒。规矩同 13:54 那一次：等"只有新配置才会答 200 的那个东西"回来，再去读状态。
- **一版页面被下一版顶掉时，上一版还在盘上，却不在链里。** `--tag/--dist` 一直是"上一版降为兜底，旧标签页的块还能拿到"；
  `--adopt-core` 第一次把链头换成 `current` 时也保留了原来的兜底，可之后再升级，`current` 自己转过去，被顶掉的那一版没有进
  链——中枢留着它（保留 3 版），nginx 不认。现在 `--adopt-core` 每次都把中枢还留在盘上的前几版页面放到链的最前面，中枢删掉
  的随之出链；链每次整理成同一个样子，没变就不写、不备份；校验时对这些页面各要一个"只有它才有"的文件，结果写进收据，没回来
  的说出来、不判失败。**这一次是先在真 nginx 上跑过才推的**：ubuntu 容器里装 nginx，include 照主机上的样子写（夹在兜底之间的
  注释、末尾那段缩进的旧块），连升两版——升级后上一版的入口脚本 200、被中枢删掉的那版 404、静态兜底仍 200、链 6 个 root、
  再跑一遍 include 不变。第一次跑就看见了上面那一条。
- **"保留最新 5 个"要按人理解的那样东西数。** 第一次真要用 `prune-hub.sh` 清盘（2026-12-25 夜里，盘只剩 6 GB），先看它
  打算留下什么：数据库备份最新的 5 个"文件"是 0.2.84 的主文件、`-shm`、`-wal`，加 0.2.83 的 `-shm` 和 `-wal`——照它执行，
  0.2.83 的主文件会被删掉、只留下旁文件，最后实际只剩一份完整的备份。页可能还在 `-wal` 里，一个备份集必须整体保留或整体
  删除、只占一个名额；自测的夹具里每个备份都是单个文件，所以从来没见过。同一处还有第二课：给计划行加一列之后，读它的循环
  把新的一列并进了路径，结果什么都删不掉却报成功——是自测第一幕就抓住的。预演清理时要看的不只是"删多少"，还有"留下的是
  哪些、还完不完整"。
- **不在推送路径上的检查，红了也没有人知道。** iOS 的 `BindLinkTests` 自改名那次提交（`0e2cc605`）起在 `main` 上一直是红的：
  `legacyScheme` 改成了 `berrycompanion`（与安卓、`Info.plist` 一致），测试的参数还写着 `HAPICOMPANION`。`ios.yml` 只在手动
  触发时跑，这一次是顺手触发才看见。

### 还没关上的（十二）

- 安卓的 instrumentation 测试（`connectedDebugAndroidTest`）只在 CI 里跑；弱网真机、真实 Agent 上的效果都还没有人看过。
- 已归档会话里等待的提示，0.2.79 说成“等 Agent 回来”——0.2.80 起协议有 `session_archived`，说“会话已归档，重新打开后才会执行”
  （见下面“十二·补”）。会话崩溃后提示卡死本身——归档的会话没有人重新打开，这条提示就一直在——是另一件事，这一轮没有动。
- nginx 上真实的 `adopt` 跑过了，倒在一次重载的过渡上；修后 279 个文件全部经公网核对。0.2.80 上线时看见了下一件：被顶掉
  的上一版页面不在链里，停在它上面的标签页再要没加载过的块会 404，靠前端整页重载才好（草稿有持久化）。修法（上一版页面进
  链、等它回来再校验）在容器里的真 nginx 上核对过，**主机上的真 nginx 还没跑过**——它随下一次发布才到主机上；在那之前，
  再升一次中枢，停在旧页面上的标签页仍会重载一次。
- 主机的积压：`prune-hub.sh` 列出 438 项、35.6 GB（按每类保留最新 5 个），删不删没有定，什么都没删。
- `deploy-local.sh`（另一个会话的脚本）仍从本机的树编译上传；0.2.79 起它的产物在 `/health` 上是 `local`，
  `deploy-release.sh` 不收，但 `swap-hub.sh` 直接调用时仍然会装。
- 有库结构变更的版本，"对着真库的副本启动一次"没有进脚本：那会跑定时任务，得由人决定。
- runner 的运行时目录（每台机器上按版本的目录）不在 `prune-hub.sh` 的范围内——它在每台机器上，不在主机上；主机上中枢自己的
  `runtime/<版本>/` 在。
- **runner 的升级只靠一条链路，而它是今天最不稳的一环。** runner 拿包是三个来源赛跑：中枢的 GitHub 反代（主机实时去取，
  当天多数是 502——主机自己到 github.com 都不稳）、macOS 上多一条走反代的系统读取、本机直连 GitHub（20 秒的预算）。三个都没在
  预算内拿全 62 MB，就整次拒绝、保留原安装，30 分钟后再来。次节点在 0.2.80 那一轮就是这样被拒的，到 0.2.81 那一轮才升上。
  而 CI 其实把每一版完整地暂存在主机上（`/var/www/berry-ota/.incoming-<版本>/`，21 GB），却没有任何东西对外提供它——0.2.12
  把静态镜像整体移除时就这样了，暂存却一直在写（每次发布约 350 MB，是今天盘满的一份）。要不要让中枢提供自己盘上那份、经过
  签名校验的发布包，而不只做实时反代，是要定的取舍：升级从此不依赖 GitHub 的连通，代价是恢复一个受控的镜像（只给认证过的
  runner、按版本清理）。定下来之前，`prune-hub.sh` 只在 `--ota-staging` 时才把它列进来，CI 的增量以什么为基准也没有核对过。
- 真实 Claude 演练第一遍在第 4 种情形超时过一次（当时我自己的 vitest 循环在旁边跑）：超时那一刻中枢那一行还是 `queued`，
  留痕还是 `written`，模型被问过一次，Agent 的记录里没有这条提示，会话进程一个也不在。之后在本提交上 7 次全过（其中 2 次
  压着 8 个忙循环），基线提交上 6 次全过（其中 2 次同样压着）——没能复现，原因没有查明。这一轮没有动 CLI 的运行时代码。
  再出现时用 `BERRY_E2E_KEEP=1` 跑，现场会留着。
- `ios.yml` 仍然只在手动触发时跑：它的 `package-tests` 从 `0e2cc605`（03:48）起在 `main` 上就是红的，到 13:31 有人顺手触发
  才被看见（见“教训”最后一条）——中间没有任何东西会去跑它。
  安卓的工作流是推送就跑的，iOS 的不是——要不要让它在 `ios/` 变化时跟着跑（macOS 的 runner 按 10 倍计费）没有定。

### 彻底（十二·补）：已归档的会话没有 Agent 会回来（0.2.80）

上线 0.2.79 之前在主机上数库：按中枢“可投递的等待提示”的定义，真正在等的只有 3 条，全在已归档的会话里。0.2.79 对它们说的是
`agent_offline`——“等这台机器上的 Agent 上线”，而归档的会话不会有 Agent 回来。两端的聊天页本来就显示“会话已归档 / 重新打开”，
任务行也早有“会话已归档，重新打开后才会执行”；只有等待行说的是另一回事。

按这一轮的规矩办：中枢知道的事由中枢说，客户端只翻译。协议多一个原因 `session_archived`，中枢在“进程不在”的分支里先分辨
`resuming`（正在启动，会自己好）、`archived`（等人重新打开），剩下的才是 `agent_offline`（会自己回来）。两端各一句：
“已发送。会话已归档，重新打开后才会执行。”认不出这个原因的旧客户端不说话、退回按年龄，和对着旧中枢一样。pitfalls 的第 12 条规则
（原因的 `when` 不许靠 `else` 兜）是从协议里读原因清单的：清单一变，它的自测先倒，逼着把新原因写进去。

教训是老的一条，换了个样子：**一个原因只有在“它为什么不是别的那个”上也成立时，才算说清。**“进程不在”有两种将来——自己会
回来的，和只有人才能让它回来的——0.2.79 把它们说成了一句。上线前对着真数据数一遍（每种情形各有多少条）本来就能看见；自测的夹具
里没有“已归档还留着提示”这一种。以后的规矩：一个新的“状态 → 一句话”上线前，对着生产的库数一遍每种状态各有多少条、各看一条。
