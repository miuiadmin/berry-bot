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
公司网络不通 → 那句提示继续出现。**修的是路径，没修的是路径什么时候被决定。**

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
| `no-infinite-wait` | `nextAt/deadlineAt/expiresAt/retryAt/waitUntil: Infinity` | 一次"已接受"变成永久（`nextAt: Infinity`），公司设备停在 0.2.19 |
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
