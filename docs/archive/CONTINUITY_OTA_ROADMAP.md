# 连续性与 OTA 收口路线图（2026-12-15）

本文件由 5 个并行子代理调研 + 1 次交叉评审产出，落盘为可执行方案。每条都注明**已验证的代码事实**（file:line 为调研时的实际位置）与**证明测试**；不含“应该加强”这类空话。

背景：一次 OTA 交接后，会话看起来被暂停、重开请求 `499`、消息 `409`，中枢却是健康的；同时签名 OTA 镜像卡在旧版本、launchd 的输出文件涨到 376MB。这五件事是同一类问题的五个面：**证据存在于一端，却不被另一端当做证据**。

## 0. 与 0.2.6 / 0.2.7 / 0.2.8 的关系（本人核对后的现状）

**0.2.8 已把“升级过程本身”做厚**：`cli/src/runner/handoffIntent.ts`（首个安静窗口交接）、`upgradePending`（重复安装合并）、`cli/src/api/apiMachine.ts` 的实时进度上报、`hub/src/sync/agentUpgradeGate.ts` 的中枢侧门禁，以及 Android 的 `AgentUpgradeCoordinator` / `AgentUpgradeSession` / 重写的 `RunnerSkewBanner`、`MachinesScreen`（含四语言 19 条新文案）。因此本文 §3.4 里“交接期间的进度与去重”部分**已由 0.2.8 覆盖**，剩下的是“会话归属与停止原因”（`runnerEpoch` / `handoffLost`，仓库 0 命中）。

仍未落地（本轮 grep 核实 0 命中）：`attendedUpgrade`（老 Agent 的人工命令投影）、`runnerEpoch` / `handoffLost`（交接后的会话归属与停止原因）、`resumingSince`（恢复中持久化）、Android 侧 `agentAutoUpgrade` 契约字段与设备页开关（0.2.8 重写了升级 UI，但没有这个开关）。

### 0.1 更早的传输层

并行工作已在 0.2.6–0.2.7 落地了**签名分发的传输层**：`ota-distribute.yml`（workflow_run 触发、离线校验 delta 重建、按平台优先级 reconcile）、`deploy/scripts/ota-delta.py` / `ota-distribute.py`、`cli/src/runner/otaDownload.ts` 的**有界多源竞速**与首字节停滞冷却。也就是说“镜像靠 VPS 自己拉 GitHub”这条烂链路已经被替换，本文件 §2 的排期因此去掉“镜像喂包”一项——它不再是缺口。

> **2026-12-16（0.2.12）更新**：上一段所述“签名分发的传输层”里的**静态镜像已整体移除**（`ota-distribute.yml`、`ota-delta.py`、`ota-mirror.mjs`、`deploy/ota/` 服务与 Nginx include 全部删除）。hub 从此不做镜像网站，只保留**一个功能：GitHub 反向代理**（`GET <hub>/gh/<owner>/<repo>/releases/download/...`，实时代理、Range 透传、路径与重定向白名单、不落盘不缓存）。Agent 的 OTA 竞速以所在 hub 的代理为首源、GitHub 直连同赛，同一签名摘要裁决——连不上 GitHub 的机器经由 hub 照常升级。有界多源竞速与首字节冷却（`otaDownload.ts`）继续生效。

仍未落地的五个缺口（本次 grep 核实，仓库里 0 命中）：`attendedUpgrade`（老 Agent 的人工命令）、`runnerEpoch` / `handoff_lost`（交接归属）、`resumingSince`（恢复中持久化）、`stdioCap` / `launchAgent`（stdout 上限）、Android 侧 `agentAutoUpgrade` 契约字段。中枢自动升级循环（`hub/src/sync/agentAutoUpgrade.ts`）已在 0.2.5 落地并被 0.2.6–0.2.7 保留。

## 1. 缺口总表

| gap | 根因 | 工作量 | 依赖 |
|---|---|---|---|
| ~~传输层（镜像喂包）~~ | 0.2.6/0.2.7 已用 `ota-distribute.yml` + delta + 有界多源竞速替换 | — | 已完成 |
| ~~交接进度与安装去重~~ | 0.2.8 `handoffIntent` / `upgradePending` / `agentUpgradeGate` / 实时进度 | — | 已完成 |
| legacy-agents | 老 Agent 无 `upgrade-runner`，`hub/src/sync/agentAutoUpgrade.ts:70-72` 静默 `unsupported`，Hub 与客户端都不产出人工命令；`web/src/routes/settings/machines.tsx:647-651` 反而把按钮藏掉 | M | 无 |
| log-rotation | launchd 的 `StandardOutPath` 是无上限追加 fd；仓库 `install.sh:192-204` 只生成 guard plist（写 `guard.log`），`launchd-runner.out` 来自遗留 `com.berry.runner.plist`，没有任何轮转 | M | 无 |
| resuming-metadata | `resuming` 只回给发起方；`resumeTails`/`reopenTails`（`hub/src/sync/syncEngine.ts:1014`）只在内存，刷新后 `useIsMutating`（`web/src/components/SessionChat.tsx:907`）读 false | M | 无 |
| handoff-ownership | Hub 没有 runner 代际身份：`sessionCache.noteRunnerDeclaredSessions`（`:1339-1367`）只确认“活着”，缺声明退化成 45s/300s 超时（`:1302-1316`），patch 不含原因；`cli/src/runner/run.ts:586-603` 已验证死亡却只落本地墓碑 | M | resuming-metadata（同改 `shared/src/schemas.ts`） |
| android-auto-upgrade-ui | Hub 已收发 `agentAutoUpgrade`（`hub/src/web/routes/hubSettings.ts:36,162`），Android 契约 `ApiResponses.kt` 的 `HubSettings`/`UpdateHubSettingsRequest` 没有该字段 | M | legacy-agents（共用 `RunnerSkew.kt`） |

## 2. 执行顺序

1. **log-rotation**：纯 CLI/安装层，零协议耦合，先止住无界描述符（本机实测 376MB）。
2. **legacy-agents**：只加 shared/hub 投影，让“老设备”立刻可见可操作，并产出后续复用的版本比较。
3. **resuming-metadata**：独占 `MetadataSchema` 的编辑窗口，先把“正在恢复”变成持久事实。
4. **handoff-ownership**：`runnerEpoch` / `handoff_lost` 必须建立在 3 之上，否则区分不出“半死会话”。
5. **android-auto-upgrade-ui**：复用 2 的版本比较与 3 的恢复态，只改一次 `MachinesScreen`。
6. 按第 5 节一次跑完验收。

## 3. 每个缺口的具体改动

### 3.1 legacy-agents：把“远程升不了”变成可执行的一条命令（**已落地**）

落地内容：`shared/src/runnerCapabilities.ts` 的 `canUpgradeRunnerOverWire` / `attendedUpgradeCommand` / `ATTENDED_UPGRADE_COMMAND`；`shared/src/apiTypes.ts` 的 `AttendedUpgradeNotice(s)`；`hub/src/sync/attendedUpgrade.ts` 纯投影 + `AttendedUpgradeReporter`（每设备每版本只点名一次）；`GET /api/machines/attended-upgrade`（`no-store`，不并入 ETag 负载）；Web 设备行与版本横幅显示“需要一次现场升级 + 可复制命令”，Android 同步（`RunnerSkew.canUpgradeRunnerOverWire/attendedUpgradeCommand/isDeviceBehind`、行内说明、`agentAutoUpgrade` 开关）。证明：`hub/src/sync/attendedUpgrade.test.ts`、`hub/src/web/routes/machines.attendedUpgrade.test.ts`、`web/src/routes/settings/machines.test.tsx`、`shared/src/runnerCapabilities.test.ts`、`android/core/protocol/.../RunnerSkewAttendedTest.kt`。

原设计说明保留如下：

- `shared/src/runnerCapabilities.ts`：邻 `missingRequiredCapabilities` 新增 `needsAttendedUpgrade(machine, target)` 与 `attendedUpgradeCommand(version)`；把 `isNewerVersion` 从 `hub/src/sync/agentAutoUpgrade.ts:32` 移进来，Hub/Web/Android 共用一条规则。
- 新建 `hub/src/sync/attendedUpgrade.ts`：纯函数 `attendedUpgrade({id,active,metadata}, target)` → `{machineId,fromVersion,targetVersion,command} | null`，键为 `MACHINE_CAPABILITIES.UpgradeRunner`；同文件 `logAttendedUpgradeOnce(machineId,from,target)` 用模块级 `id@version` 去重，避免每轮刷日志。
- `hub/src/web/routes/machines.ts`：在 `GET /machines`（`:93`）旁加 `GET /machines/attended-upgrade`，`Cache-Control: no-store`，**不要**走 `jsonWithWeakEtag`（`:102`）——版本变化若被 304 掉，行会静默变旧。
- Web：`web/src/api/client.ts` 仿 `getMachineRecovery`（`:3926`，`cache:'no-store'`）；`web/src/routes/settings/machines.tsx` 在 `MachineRow`（`:462`）里、`canUpgradeRunner`（`:647`）为 false 时渲染 attended 行 + 可复制的 `berry-bot runner upgrade --version X`；`RunnerVersionSkewBanner.tsx` 复用同一条。
- Android：`android/core/protocol/.../wire/RunnerSkew.kt:33` 镜像 `attendedUpgrade(metadata, targetVersion)`，在 `MachinesScreen.kt` 行内与 `RunnerSkewBanner.kt` 呈现。
- 证明：`shared/src/runnerCapabilities.test.ts`（`0.2.9 < 0.2.10`、前导 `v`、不可解析输入给裸命令）、`hub/src/sync/attendedUpgrade.test.ts`、`hub/src/web/routes/machines.test.ts`（`no-store` 且改版本号不 304）、`web/src/routes/settings/machines.test.tsx`、`android/.../MachinesUpgradeTest.kt`。

### 3.2 log-rotation：让共享 fd 有上限（**已落地 2026-12-15**）

落地内容：`cli/src/ui/stdioCap.ts` 的 `adoptInheritedStdio()`（inode 比对认出 supervisor sink → 末 64KiB 搬进会话日志 → `ftruncate`）与 `enforceSinkCap()`（运行期超过 8MB 同样收敛），在 `cli/src/runner/run.ts` 启动时与每次心跳各调一次；本机遗留 `com.berry.runner.plist` 的 `StandardOutPath/StandardErrorPath` 已迁到 `~/.hapi/logs/launchd-bootstrap.out`（改动只在下次 spawn 生效，**没有重启进程**，备份 `*.bak-pre-stdio-cap-*`）；Linux 用 `deploy/systemd/berry-runner.service.d/40-log-cap.conf` 交给 journald。证明：`cli/src/ui/stdioCap.test.ts` 5 例。

原设计说明保留如下（含未采纳的可选项）：

- `cli/src/ui/stdioCap.ts`（新）：`adoptInheritedStdio()` —— `fstat` fd1/fd2，inode 与 sink 路径一致时先把末尾 64KiB 追加进当前会话日志，再 `ftruncate` 归零；超过上限后改写 `process.stdout.write/stderr.write` 转投自管日志（旧 fd 仍合法，当前会话日志不断）。
- `cli/src/runner/run.ts`：在 `ensureWatchdogInstalled()`（`:2137`）之前调用它，遗留 376MB 描述符在本次启动内回收，无需重启机器。
- `cli/src/modules/sessionJob/runSessionJob.ts:261`：`spawn` 的 `stdio:'inherit'` 改成 `openSync(jobLogPath,'a')` 的自有 fd；`cli/src/ui/logger.ts` 的 `rotateIfNeededSync`（`:333`）把该 sink 也纳入强制轮转。
- `install.sh:192-204` 与 `cli/src/runner/watchdog.ts:353`、`cli/src/commands/desktopService.ts:34`：统一指向 `$BERRY_HOME/logs/launchd-bootstrap.out`，任何 plist 都不许再指无限增长文件；Linux 侧新增 `deploy/systemd/berry-runner.service.d/40-log-cap.conf` 交给 journald。
- 证明：`cli/src/ui/stdioCap.test.ts`（真临时 fd 验 inode 校验/尾部搬迁/ftruncate）、`cli/src/runner/launchAgent.test.ts`（plist 只含 bootstrap sink）、扩展 `logger.test.ts`、`runSessionJob.test.ts`。
- 风险：launchd 打开 `StandardOutPath` 未必带 `O_APPEND`，`ftruncate` 后旧 offset 会产生稀疏空洞——所以用 inode 校验 + 超限切换自有 append fd，而不是只 truncate。

### 3.3 resuming-metadata：把“正在恢复”变成持久事实（**已落地**）

落地内容：`metadata.resumingSince` + `SESSION_LIFECYCLE_RESUMING`（纳入 `isLiveLifecycleState`，但只在原本没有生命周期值时写入、清理时还原原状）；`SessionCache.setResuming` 写并推行，`clearStaleResumingMarkers` 由中枢 idle 扫描以 10 分钟为界清理（Hub 重启不留悬挂）；`resumeSession`/`reopenSession` 开工前写入、`finally` 清除，活会话的 `session-alive` 也清除；Web `isResumeInFlight` + `session.inactive.resuming`，Android `SessionMetadata.resumingSince` + `RESUMING` 横幅分支。证明：`hub/src/sync/resumingMarker.test.ts`、`web/src/lib/sessionResume.test.ts`、`Android InactiveSessionBannerResumingTest.kt`。

原设计说明保留如下：

- `shared/src/schemas.ts:197` 加 `resumingSince: z.number().optional()`；`shared/src/sessionLifecycle.ts` 导出 `SESSION_LIFECYCLE_RESUMING = 'resuming'` 并让 `isLiveLifecycleState` 接受它（否则 `canArchive`、归档路由、`cursorLegacyMigrator.ts:737` 会把正在打开的会话当死行）。
- `hub/src/sync/syncEngine.ts`：仿 `writePtyResumeAttempt` 加 `writeResumingMarker(sessionId, namespace, since|null)`，在设 `resumeTails`/`reopenTails` 处写入、`finally` 清除；`handleSessionAlive`（`:1964`）见到 `active` 立即清；`sessionCache.clearStaleResumingMarkers` 由 `expireInactive`（`:4473`）调用，防止 Hub 重启把“恢复中”永远钉住。
- Web：`sessionResume.ts` 新增 `isResumeInFlight(metadata)`；`SessionChat.tsx:907` 的 `restoring` 改为 `useIsMutating(...) > 0 || isResumeInFlight(...)`，`inactiveSessionBannerKey` 增加 `session.inactive.resuming`。
- Android：`wire/SessionMetadata.kt` 加字段；`ChatViewModel` 的 `reopenPendingState` 由 `metadata.resumingSince` 支撑（`chatTitleStatus` 已映射 `RESTORING`）。
- 证明：`hub/src/sync/reopenResuming.test.ts`（已有，扩展持久标记）、`sessionIdle.test.ts`（超时清理）、`web/src/lib/sessionResume.test.ts`、`ChatStatusChromeTest.kt`。

### 3.4 handoff-ownership：谁的进程、为什么没了

- 契约：`shared/src/schemas.ts` 加 `processEnded {reason,evidence,at}`（**命名待定**：`syncEngine.ts:475` 已有 `ForceStopUnderWay.processEnded: boolean`，建议改用 `handoffLost` 或 `processEndedNote` 以免同名不同义）与 `MachineMetadataSchema.runnerEpoch {pid,startedAt}`；`shared/src/socket.ts` 的 exit kind 扩为 `'unexpected_exit' | 'handoff_lost'`。
- Runner 说真话：`cli/src/runner/run.ts:586-603` 已验证死亡的持久化 resume 记录改发 `handoff_lost` 通知（走 `reportChildExitToHub`，socket 未起先落 journal，`:620-624` 已有兜底）；`collectAliveSessionIds`（`:257-282`）只声明“代际已验证”的 pid，杜绝复用 pid 冒充活会话（`:1428-1437` 的 quarantine 记录）。
- Hub 归口：`sessionCache.reconcileRunnerEpoch(machineId, epoch, aliveSessions)` —— 仅在 `runnerEpoch.pid` 变化时触发（同 pid 只变 `startedAt` 是 socket 重连，`apiMachine.ts:1268-1277`），把 `active:false` 与 `processEnded` 写进**同一个版本化 patch**；`SyncEngine.handleMachineAlive`（`:4279-4315`）在 `noteRunnerDeclaredSessions` 之后调用它；`handleSessionChildExited`（`:2356-2393`）接受 `handoff_lost`，代际栅栏不动。
- 客户端：Web `inactiveSessionBannerKey`、Android `InactiveSessionBanner` 按原因分支（交接丢失 / 你手动停 / 跑完 / 超时），`resumable:false` 时明说“不能重开”。
- 证明：`sessionCache.runnerLiveness.test.ts`、`run.handoffLostNotice.test.ts`、`sessionChildExited.test.ts`（外来代际仍被拒）、`web/src/lib/sessionResume.test.ts` 的 reason×resumable 矩阵。

### 3.5 android-auto-upgrade-ui：手机也能管这张开关

- `android/core/protocol/.../wire/ApiResponses.kt`：`HubSettings` 与 `UpdateHubSettingsRequest` 双侧加 `agentAutoUpgrade: Boolean? = null`。
- `RunnerSkew.kt`：移植 `isNewerVersion` + `isDeviceBehind(runnerVersion, hubVersion)`（空/不可解析 ⇒ false，绝不猜）。
- `MachinesViewModel`：`loadAutoUpgrade()`/`setAutoUpgrade(checked)`，读 `settings.agentAutoUpgrade != false`，**一次只 PUT 一个字段**（Hub 侧单字段纪律，见 §4）。
- `MachinesScreen.kt`：`MachineListContent` 上方 owner-gated 开关（Berry Design 的 `SettingsSwitchRow`），`MachineRow` 的版本旁加 `machine-behind-badge`（仅 `isDeviceBehind && 有 upgrade-runner`）。
- 证明：`MachinesAutoUpgradeTest.kt`、`RunnerSkewDeviceBehindTest.kt`、扩充 `HubSettingsDecodingTest`、`MachinesSpecimenTest`（视觉对比）。

## 4. 操作者已拍板（2026-12-15）

1. **命名**：会话元数据里表示进程终止原因的字段用 `handoffLost`，不动 `syncEngine.ts:475` 的 `ForceStopUnderWay.processEnded`。
2. **遗留 plist**：授权迁移 —— 已迁到统一 `launchd-bootstrap.out`（下次 spawn 生效，未重启进程）。
3. **恢复中**：`resuming` 纳入 `isLiveLifecycleState`，超时清理阈值 = 会话 idle 超时。
4. **连续失败可见性**：三次失败后投影到设备页（"需人工处理 + 原因"），不只写日志。
5. **顺序**：先做 log-rotation（已完成），随后 legacy-agents → resuming-metadata → handoff-ownership → Android UI。

已修（评审发现）：`hub/src/web/routes/hubSettings.ts` 的单字段计数器漏了 `agentAutoUpgrade`，多字段请求可绕过纪律；已补进计数器并加两条测试（多字段 400 / 单字段 200）。

## 5. 端到端验收

1. 新 Hub + 一台无 `upgrade-runner` 的设备：设置→设备出现 attended 行与 `berry-bot runner upgrade --version 0.2.N`；`curl -i /api/machines/attended-upgrade` 见 `Cache-Control: no-store`。
2. 执行该命令 → 行消失；Hub 升版后等一轮自动升级：日志只出现一次 `id@version`，`GET /machines` 版本追平。
3. 该设备有活跃会话时触发 OTA 重启（跨交接）：轮询 `/sessions/<id>` 全程 `active:true`，`resumingSince` 有写入有清除，无 `handoffLost`；期间 Web 与 Android 各发一条消息都落在原会话。
4. Android：behind 标记与开关同现；关掉后下一轮不再升级（抓包确认 PUT 只带一个字段）；横幅文案与 Web 一致。
5. 日志封顶：72 小时后 `launchd-bootstrap.out` 不超上限，遗留 fd 启动即回收且末 64KiB 已进会话日志。

## 6. 循环任务「会话暂时无法恢复，正在重试」永不复原（2026-12-16，0.2.9）

**现象**：一个每 10 分钟的循环任务在会话被停止后，一直显示「会话暂时无法恢复，正在重试」，整段时间都是这一句。

**根因**（两处叠加）：
1. `hub/src/sync/sessionWakeGate.ts` 对 `session.stopped` 直接拒绝（`user_stopped`）——「主人停掉的会话只有人手能重开」，这是对的；
2. 但 `hub/src/sync/sessionTaskRunner.ts` 的 `taskErrorCodeFor` 把 `user_stopped` 折进 `session_unavailable`，而那句话是「正在重试」。于是任务每个周期都在宣告一次"正在重试"，而重试永远不会成功。

另外 `sleep` 中的暂停态会把原因藏起来（`taskStatus` 先看 `paused`），所以即便停下来也看不到为什么。

**修法**：
- 新增任务错误码 `session_stopped`（`shared/src/sessionTasks.ts`），`user_stopped` 映射到它；`session_unavailable` 只留给真正瞬时的复活失败。文案四语两端同步（Web `tasks.sessionStopped`、Android `tasks_error_session_stopped`）。
- 只能人手解开的原因（`session_stopped` / `session_archived`）连续拒绝 3 次、且该任务没有已排队待发提示时，任务**自行暂停**并带上原因（`SESSION_TASK_HAND_ONLY_PAUSE_AFTER`）——循环不再假装在重试；有排队提示的任务保持既有行为（跳过槽位、按小时记一行），不误伤。
- 暂停态也显示原因（Web `tasks.pausedWithReason`、Android `tasks_paused_with_reason`），否则「已暂停」会藏掉唯一可操作的信息。

**证明**：`hub/src/sync/sessionTaskHandOnly.test.ts`（映射 + 3 次后暂停 + 归档保留自身原因 + 未达次数仍 active）、`web/src/lib/sessionTasks.test.ts`、Android `taskErrorText` 映射。
