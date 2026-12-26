> **⚠ 原型/非产品 · 冻结（v0.4 纠偏 2026-12-26）**
>
> - **处置：冻结（非产品）**——本目录是早期误建的新 Android 壳原型，**不是交付客户端**；**不部署、不发布（`dist/*.apk` 仅本地留档）、不宣传、不用于生产/迁移**，不再投入新功能。
> - **正式路线**：旧 `android/` 保留为客户端壳（UI 保留，后续用 `berry-client-uniffi` 替换网络/状态层）；旧 `ios/` 同理；`web-next/`、`ios-next/` 也只是原型。详见 `~/code/test/文档/技术调研/Berry-Rust全面复盘与旧Web改造计划-2026-12-26.md` §2.2。
> - **后续处理**：保留作 UniFFI Kotlin 绑定验证夹具 / 协议调试参考；M4 后按 v0.4 计划删除或归档（以计划为准）。
> - **技术文档价值保留**：以下架构、构建步骤、绑定同步与验证记录仍作参考资料保留；若与 v0.4 计划冲突，以 v0.4 复盘计划为准。

# Berry Next · Android 薄前端壳（原型，非产品）

接 Rust **Berry Core**（`rust/crates/berry-client-uniffi` 的 UniFFI Kotlin 绑定）的 Jetpack Compose
薄壳。状态机、REST / WS / SSE、重连、游标恢复、outbox 全在 Rust `berry-client-core`；本目录只做
Compose UI、JSON 解析与平台胶水。

本机实测 `:app:compileDebugKotlin` 与 `:app:assembleDebug` 均 **BUILD SUCCESSFUL**（见文末「验证记录」）；
**未编译 Rust `.so`、未在模拟器/真机运行**（详见文末）。

## 架构

```
android-next/
  settings.gradle.kts / build.gradle.kts / gradle.properties
  app/build.gradle.kts                    namespace app.berry.next, minSdk 26, compileSdk 35, Compose BOM
  app/src/main/AndroidManifest.xml        INTERNET + usesCleartextTraffic=true（仅调试）
  app/src/main/java/
    uniffi/berry_client_uniffi/berry_client_uniffi.kt   生成绑定（原样复制，勿手改）
    app/berry/next/
      BerryCoreClient.kt                  BerryConfig / BerryNotification / BerryCoreClient
      BerryAuthClient.kt                  /api/v1/auth/login、/auth/me（HttpURLConnection + org.json）
      BerryUiModels.kt                    SessionList / SessionView / MachineInfo 解析（org.json）
      BerryApp.kt                         BerryScreen、BerryUiState、BerryAppModel、@Composable BerryApp
      MainActivity.kt                     ComponentActivity + setContent { BerryApp(model) }
      ui/LoginScreen.kt                   服务器 + Token / 账号密码
      ui/SessionListScreen.kt             连接状态 + 新建会话/刷新机器 + 会话列表
      ui/NewSessionDialog.kt              新建会话弹窗（机器下拉默认在线 + agent/model/cwd/tag）
      ui/ChatScreen.kt                    消息 / 流式 / 工具卡 / 授权按钮 / 提问卡片 / 模式·goal·plan·状态卡
      ui/ChatStatusSections.kt            ModeStatusCard/ModeDialog、GoalSection、PlanSection、
                                          Workflow/Background/Subagent 卡、Errors/Notices 折叠列表、Compactions
  scripts/build-rust.sh                   编译 .so 到 jniLibs + 同步 Kotlin 绑定
  app/src/main/jniLibs/<abi>/libberry_client_uniffi.so   （脚本产物，未提交）
  dist/                                   本地构建 APK 留档（gitignore；见「验证记录」）
```

数据流：

- `BerryCoreClient` 包装 `BerryClientFfi`（构造时传入 `BerryClientConfigFfi(httpUrl, wsUrl,
  clientToken, clientVersion)`）。它实现 `ClientListener.onNotification(kind, payloadJson)`
  （Rust tokio worker 线程回调）：写入 `MutableSharedFlow<BerryNotification>`（`tryEmit`）与
  `MutableStateFlow<String> connectionStatus`，线程安全。
- 所有 FFI 调用都在 `Dispatchers.IO`（`withContext`）：生成的绑定用 **JNA 直接映射**
  （`com.sun.jna.Native.register`），加载 `.so` 与网络 I/O 都是阻塞的；连同步的
  `snapshotJson` / `sessionViewJson` 也包成 `suspend` 避免主线程。
- `BerryAppModel`（`BerryApp.kt`）持有 `BerryUiState`（`MutableStateFlow`）与单个 `BerryCoreClient`：
  在 `scope`（`rememberCoroutineScope()`，主线程）里 `collect` 通知：
  `connected` / `disconnected` / `error` 更新连接状态；`state_changes` 重新读
  `sessionViewJson(sessionId)` → `parseSessionView` → 刷新 `currentView`（`session.mode.changed`、
  `goal.command` / `goal.updated` / `goal.cleared`、`plan.updated` 都由核心应用后作为 `state_changes`
  到达这里触发刷新）；`needsResync == true` → `syncFromSnapshot` 后重新 `subscribe`。
- 打开会话：`syncFromSnapshot`（REST 追平）→ `subscribe`（`openSession` → WS `client.subscribe`）→
  失败时 `subscribeSse`（`connectSseWithReconnect` 降级）。
- 发送 prompt：`sendPrompt(sessionId, prompt, clientMessageId)`；停止：`cancel`；
  授权：`respondPermission`；提问：`respondQuestion`（`answersJson = {"answer":"..."}`，`null` 即拒绝）。
- 模式：`applySessionMode(permissionMode?, interactionMode?)` 只提交与当前值不同的轴 →
  `setSessionMode`（`POST /api/v1/sessions/{id}/mode`）；成功/错误（含 hub `code`）显示在模式状态条。
- Goal：`goalCommand(command, objective?, tokenBudget?, onSuccess)`（`set|show|clear|pause|resume`）→
  `goalCommand`（`POST .../goal`）；`show` 本地执行后用 `syncFromSnapshot` 刷新。
- Plan 审批：`respondPlan(planId, decision, feedback?, onSuccess)` → `respondPlan`
  （`POST .../plan/approve`）；`plan.updated{status:"approved"|"rejected"}` 事件刷新后审批控件消失。
- **B10c 机器 + 新建会话**：`refreshMachines()` → `listMachinesJson()`（`GET /api/v1/machines`）→
  `parseMachineList` → `BerryUiState.machines`（连接成功后自动拉一次；`SessionListScreen` 的
  「刷新机器」与弹窗内按钮都可手动刷新，显示在线/总数）。「新建会话」弹 `NewSessionDialog`：
  机器下拉（默认第一台在线机，`MachineInfo.dropdownLabel` 显示 name/id·状态·runner 版本）、
  agent 输入（默认 `claude`）、可选 model/cwd/tag；确认调 `createSessionJson(machineId, agent, cwd, tag, model)`
  （`POST /api/v1/sessions`，空白可选字段传 `null`），返回 `SessionDto` → `parseCreatedSession`
  → 插入列表 → `doRefreshSessions` → `doOpenSession(created.id)` 直接进 Chat。
  409 `runner_unavailable` / 400 `invalid_request` 等错误文案（含 hub `code`）显示在弹窗 `newSessionError`。
- **登录持久化**：`MainActivity` 传 `SharedPreferences("berry_next")` 给 `BerryAppModel`；连接成功后
  存 `berry.serverUrl` + `berry.token`（**明文**，仅调试/自用；生产应换加密存储），下次启动自动
  `doSignInWithToken` 重连；`signOut` 清 token 保留 server。

`SessionView` 字段名与 `berry-client-core/src/view.rs`（serde camelCase）逐项对齐：
`sessionId/title/state/mode/messages[]/streams[]/tools[]/pendingPermissions[]/questions[]/
goal/goalCommands[]/plan/workflows[]/background[]/subagents[]/usage/errors[]/notices[]/
compactions[]/activeTurn`。`mode` 为 `{mode, permissionMode, interactionMode}`；`SessionDto`
（会话列表）也带 `permissionMode/interactionMode`，视图优先用 `SessionView.mode`、缺失时回退
列表行。`org.json` 是 Android 平台内置，不额外引依赖；数值/字符串按
`optJSONObject`/`optJSONArray`/`optString` 读取，未知字段忽略。

## 前置工具

- JDK 17、Android Studio（Ladybug 或更新；Android SDK **35** + Build-Tools + 一个 API 34/35 模拟器）
- Android NDK（`ANDROID_NDK_HOME`，或 `ANDROID_HOME/ndk/<version>`）
- Rust 工具链 + Android targets：

```sh
rustup target add aarch64-linux-android armv7-linux-androideabi \
                  x86_64-linux-android i686-linux-android
```

- cargo-ndk：`cargo install cargo-ndk`（**可选**：未安装时 `scripts/build-rust.sh` 自动走
  手动 NDK 工具链 fallback，见下）
- 生成绑定：`cargo run -p berry-client-uniffi --bin uniffi-bindgen -- generate --library ... --language kotlin`

## 构建步骤

### 1. 编译 Rust `.so` 到 `jniLibs`（并同步绑定）

```sh
cd android-next
./scripts/build-rust.sh                    # 4 个 ABI 全编（arm64-v8a armeabi-v7a x86_64 x86）
./scripts/build-rust.sh arm64-v8a x86_64   # 只编子集
SKIP_BINDGEN=1 ./scripts/build-rust.sh     # 跳过绑定同步
```

脚本做两件事：

1. （可选）用 host dylib 重新生成 Kotlin 绑定到 `app/src/main/java`：
   `uniffi-bindgen generate --library <host libberry_client_uniffi.dylib|.so> --language kotlin --out-dir app/src/main/java`
   —— 产出 `app/src/main/java/uniffi/berry_client_uniffi/berry_client_uniffi.kt`。
2. `cargo ndk -t <abi>... -o app/src/main/jniLibs build --release -p berry-client-uniffi`
   → `app/src/main/jniLibs/<abi>/libberry_client_uniffi.so`。

不用 `cargo-ndk` 的手动方式（等价）：给每个 triple 设
`CARGO_TARGET_<TRIPLE>_LINKER=<ndk>/toolchains/llvm/prebuilt/<host>/bin/<triple><api>-clang`，
`cargo build -p berry-client-uniffi --release --target <triple>`，再把
`libberry_client_uniffi.so` 拷到 `jniLibs/<abi>/`（映射：`aarch64-linux-android`→`arm64-v8a`、
`armv7-linux-androideabi`→`armeabi-v7a`、`x86_64-linux-android`→`x86_64`、`i686-linux-android`→`x86`）。

### 2. 构建 APK

本仓库未提交 Gradle wrapper 的 jar。两种方式：

- **Android Studio**：直接 Open `android-next/`，等 Gradle Sync，Run 到模拟器/真机。
- **命令行**：在有 Gradle 的机器上先生成 wrapper 再构建：

```sh
cd android-next
gradle wrapper --gradle-version 8.9     # 生成 gradlew + gradle-wrapper.jar
./gradlew :app:assembleDebug
```

（本机验证时用的是缓存里的 Gradle 8.14.2 + JDK 21 + `ANDROID_HOME`，直接
`gradle :app:assembleDebug --project-cache-dir /tmp/...`，未在仓库里留下 wrapper；见文末。）

### 3. 运行

- 默认服务器地址 `https://berry.ucyy.cn`；连本机 hub（如 `http://127.0.0.1:8787`）时，
  Android 模拟器里宿主机是 **`http://10.0.2.2:8787`**。
- 登录页支持：服务器 + 直接粘贴 token（`GET /api/v1/auth/me` 验证）或展开账号密码
  （`POST /api/v1/auth/login` 换 `accessToken`）。
- `AndroidManifest.xml` 的 `android:usesCleartextTraffic="true"` **仅用于调试**（允许 http/ws 本机
  hub）；发布请走 https/wss 并改为 `networkSecurityConfig` 只放行调试域名。

## 依赖说明

- `net.java.dev.jna:jna:5.14.0@aar`：生成的 Kotlin 绑定用 `com.sun.jna.Native.register`（直接映射）
  和 `com.sun.jna.Structure`，必须带 Android 原生库的 `@aar`。
- `kotlinx-coroutines-android`：生成的绑定 `suspend fun` 与 `CancellableContinuation` 需要
  `kotlinx-coroutines-core`；本壳用 `Dispatchers.IO` / `MutableStateFlow` / `MutableSharedFlow`。
- Compose BOM `2024.10.01`（Material3 1.3.x）+ `activity-compose` + `core-ktx`；Kotlin 2.0.21 +
  `org.jetbrains.kotlin.plugin.compose`（Kotlin 2.0 起 Compose 编译器是独立 Kotlin 插件）。
- JSON：Android 内置 `org.json`（无额外依赖）。

## 已做 / 未做

已做（核心闭环）：
- 登录：服务器 + token（`/auth/me` 校验）；账号密码（`/auth/login`）。
- 连接：`connectWsWithReconnect`；通知 `connected` / `disconnected` / `error` / `state_changes`。
- 会话列表：`listSessionsJson(50u)` → `parseSessionList`。
- 打开会话：`syncFromSnapshot` → `subscribe`（WS），失败降级 `subscribeSse`；`needsResync` 自动重同步。
- 聊天渲染：`messages`（user/assistant/thinking）、`streams`（text/reasoning）、`tools`（标题/状态/入参/结果/错误）、
  `usage`、`needsResync`。
- **B10b 新能力 UI**：
  - 模式状态条（`ModeStatusCard`）：显示当前 `permissionMode`/`interactionMode`（`SessionView.mode`，
    回退 `SessionDto`），「修改」弹 `AlertDialog` 双下拉（词表 `default/acceptEdits/auto/bypassPermissions/
    plan/ask/debug/autoReview/read-only/safe-yolo/yolo/request-review/always-proceed`，当前值不在词表时保留），
    只提交变更轴；成功/错误（错误码文本）/busy 显示在状态条。
  - Goal 区（`GoalSection`）：goal banner（objective/status/tokensUsed/tokenBudget/iterations/
    timeUsedSeconds/confidence/origin/lastReason）；无 goal 显示 `none`；设置表单（objective + 可选
    tokenBudget）+ 按钮 `设置目标`/`刷新 (show)`/`暂停`/`恢复`/`清除`；最近 5 条 `goalCommands` 历史
    （action/local/objective/#seq）；本地校验与错误/成功提示。
  - Plan 审批（`PlanSection`）：`kind` 为空或 `proposed_plan` 且 `status` 为空/`pending`/`proposed`
    时显示 entries/markdown + feedback 输入 + `批准 (Approve)` / `拒绝 (Reject)`；提交后用响应 plan /
    `plan.updated` 事件/snapshot 刷新（`approved`/`rejected` 后审批控件消失）。
  - 渲染增强：`workflows`（name/status/background/phases/agents/returnValue/error）、`background`
    （label/kind/status/awaited/needsUserAction/exitCode/command/description/outputPath）、`subagents`
    （title/type/model/status/parent/origin/tokens/result/error）、`errors` 折叠列表（resolved/
    retryable/kind/code/message/retry）、`notices` 折叠列表（severity/title/message）、`compactions`
    （status/trigger/tokensBefore→tokensAfter/summary/error）。
- 交互：发送 prompt（`sendPrompt` + `clientMessageId`）、停止（`cancel`）、权限按钮（`respondPermission`）、
  提问提交/拒绝（`respondQuestion`）。
- `BerryCoreClient` 对其余 FFI 方法提供薄封装：`setSessionMode` / `goalCommand` / `respondPlan` /
  `applySnapshotStateJson`、`searchJson` / `listModelsJson` / `getQueueJson` /
  `cancelQueued` / `steerQueued` / `forkSession` / `rewindSession` / `replaySessionJson` / `outboxJson` /
  `retryPrompt` / `retryOutboxJson` / `registerDevice` / `listDevicesJson` / `deleteDevice` /
  `listMachinesJson` / `createSessionJson`。
- **B10c 机器 + 新建会话**：`SessionListScreen` 的「新建会话」/「刷新机器」+ 在线机数摘要；
  `NewSessionDialog`（机器下拉默认在线、agent 默认 `claude`、可选 model/cwd/tag、错误显示、busy 态）；
  创建成功后刷新会话列表并直接 `doOpenSession` 进入 Chat。`MachineInfo` / `parseMachineList` /
  `parseCreatedSession` 在 `BerryUiModels.kt`。登录后自动拉机器。token/server 存
  `SharedPreferences("berry_next")` 并在下次启动自动重连。

未做（TODO，后续）：
- 终端 PTY（`/ws/v1/terminal`：FFI 尚未导出终端帧，Android 侧无终端页）。
- 搜索页、队列页（cancel/steer）、fork / rewind UI、模型下拉选择（新建会话里 model 是手输文本）、
  设备推送注册、outbox 重试 UI。
- 结构化提问 `fields`（Cursor `ask_question` 多选、JSON Schema 表单）——当前仅单文本回答。
- 图片 / diff 卡片（模型尚未解析 `images`/`diffs`）、prompt 投递状态 / waiting / turns 面板。
- 多服务器、推送（FCM）、token 加密存储（当前 SharedPreferences 明文）。
- `usesCleartextTraffic` 的 release 收紧（networkSecurityConfig）。
- `applySnapshotStateJson` 仅提供 wrapper（UI 当前走核心 `syncFromSnapshot` 自带 overlay，未单独调用）。
- 未在模拟器/真机运行、未连真 hub 端到端联调（仅本机编译 + 打进 APK，见文末）。

## 生成绑定同步与 API 对照

同步命令（生成物在 `rust/crates/berry-client-uniffi/generated/kotlin/`）：

```sh
cd rust
cargo build -p berry-client-uniffi
cargo run -p berry-client-uniffi --bin uniffi-bindgen -- generate \
  --library "${CARGO_TARGET_DIR:-$HOME/.cargo-target}/debug/libberry_client_uniffi.dylib" \
  --language kotlin --out-dir crates/berry-client-uniffi/generated/kotlin
cd ..
cp rust/crates/berry-client-uniffi/generated/kotlin/uniffi/berry_client_uniffi/berry_client_uniffi.kt \
   android-next/app/src/main/java/uniffi/berry_client_uniffi/berry_client_uniffi.kt
```

**⚠️ 副本带一处 Kotlin 2.x 兼容修补（上游生成物在 Kotlin 2.0.21 下编译不过）**：UniFFI 0.33 生成的
`ClientFfiException.Client` 同时声明了主构造 `val message: String` 和 body 里的
`override val message get() = "message=${message}"`，kotlinc 报
`'message' hides member of supertype 'Throwable' and needs an 'override' modifier` /
`Overloading resolution ambiguity`。本目录副本改成单一属性：

```kotlin
sealed class ClientFfiException: kotlin.Exception() {
    class Client(
        override val `message`: kotlin.String
        ) : ClientFfiException()
    ...
```

`scripts/build-rust.sh` 的 `patch_kotlin_binding` 在每次 `uniffi-bindgen` 输出之后**幂等**套用同一替换
（若上游生成器修复了形状，脚本打印 warning 提示人工检查）。`rust/crates/berry-client-uniffi/` 的生成物
本身未改（超出本任务范围）；建议上游修 `ErrorTemplate` 后去掉该修补。

已对照 `berry_client_uniffi.kt` 逐方法核对（全部为 `suspend fun`，参数/返回类型一致）：

| 类别 | 调用的生成绑定方法 |
|---|---|
| 连接 | `BerryClientFfi(BerryClientConfigFfi(httpUrl, wsUrl, clientToken, clientVersion))`、`setListener`、`connectWsWithReconnect`、`connectWs`、`disconnectWs`、`shutdown`、`close`、`clearListener` |
| 状态 | `snapshotJson(): String`、`sessionViewJson(sessionId): String?`、`applyEventJson`（未用） |
| 会话 | `listSessionsJson(limit: UInt?)`、`listMachinesJson()`、`createSessionJson(machineId, agent, cwd?, tag?, model?)`、`syncFromSnapshot(sessionId): UInt`、`openSession(sessionId, afterEpoch: Long?, afterSeq: Long?)`、`connectSseWithReconnect(sessionId, afterEpoch, afterSeq)`、`disconnectSse(sessionId)` |
| 交互 | `sendPrompt(sessionId, prompt, clientMessageId: String?)`、`cancel(sessionId, reason: String?)`、`respondPermission(sessionId, requestId, optionId, payloadJson)`、`respondQuestion(sessionId, requestId, answersJson, commandId)` |
| 模式 / goal / plan | `setSessionMode(sessionId, permissionMode?, interactionMode?, commandId?)`、`goalCommand(sessionId, command, objective?, tokenBudget?, commandId?)`、`respondPlan(sessionId, planId, decision, feedback?, commandId?)`、`applySnapshotStateJson(sessionId, stateJson)` |
| 扩展 | `searchJson(q, limit: UInt?, sessionId)`、`listModelsJson(agent)`、`getQueueJson(sessionId)`、`cancelQueued(sessionId, clientMessageId)`、`steerQueued(sessionId, clientMessageId)`、`forkSession(sessionId, uptoSeq: Long?, tag, newId)`、`rewindSession(sessionId, toSeq: Long)`、`replaySessionJson(sessionId, afterEpoch, afterSeq, maxPages: UInt?)`、`outboxJson()`、`retryPrompt(clientMessageId)`、`retryOutboxJson()`、`registerDevice(platform, pushToken, deviceId)`、`listDevicesJson()`、`deleteDevice(id)` |

回调 listener：`ClientListener.onNotification(kind: String, payloadJson: String)`；
错误类型：`ClientFfiException.Client(message: String)`。

## 验证记录

**2026-12-26（B10c：机器列表 + 新建会话 + 带 Rust 核心的真 APK）**：

- Rust Android 目标：`rustup target add aarch64-linux-android x86_64-linux-android`（网络可用，已装）。
  本机**没有 cargo-ndk**；`scripts/build-rust.sh` 已加 fallback（无 cargo-ndk 时自动找 NDK
  28.2.13676358，设 `CC_*/CXX_*/AR_*/RANLIB_*` 与 `CARGO_TARGET_<TRIPLE>_LINKER` 调
  `cargo build --release --target <triple>`，再 `llvm-strip` 拷进 `jniLibs/<abi>/`）。
  - `SKIP_BINDGEN=1 ./scripts/build-rust.sh arm64-v8a`：**成功** →
    `app/src/main/jniLibs/arm64-v8a/libberry_client_uniffi.so`（9,176,096 B，stripped，ELF aarch64；
    `llvm-nm -D` 可见 `UNIFFI_META_..._CREATE_SESSION_JSON` / `..._LIST_MACHINES_JSON` 与 137 个导出符号）。
  - 同样方法编了 `x86_64`（模拟器）：`app/src/main/jniLibs/x86_64/libberry_client_uniffi.so`
    （10,906,288 B，stripped）。
  - 未编 `armeabi-v7a` / `x86`（`rustup target add armv7-linux-androideabi` 已装 target，未跑构建）。
- `gradle --no-daemon --project-cache-dir /tmp/berry-android-gradle-cache`：
  - `:app:compileDebugKotlin`：**BUILD SUCCESSFUL**（新绑定 + `listMachinesJson` / `createSessionJson`
    wrapper、`MachineInfo`/`parseMachineList`/`parseCreatedSession`、`NewSessionDialog`、`SessionListScreen`
    按钮、`BerryAppModel` 新动作、SharedPreferences 持久化）。
  - `:app:assembleDebug`：**BUILD SUCCESSFUL**，APK **30,958,699 B**（约 29.5 MB），内含
    `lib/arm64-v8a/libberry_client_uniffi.so`（9,176,096 B）与 `lib/x86_64/libberry_client_uniffi.so`
    （10,906,288 B）——**这是首个带 Rust 核心、可装真机（arm64）的 debug APK**。
  - 留档：`android-next/dist/berry-next-b10c-debug.apk`
    sha256 `cec5997321e6eb5f54785b4e76780ca585e501fbe30c6dd0fe251e15fe352dc9`
    （`dist/` 已加入 `.gitignore`；Gradle 提示无法 strip `libberry_client_uniffi.so` 已按原样打包，
    脚本已用 NDK `llvm-strip --strip-unneeded` 预剥）。
  - 构建中间产物 `app/build` / `build` / `.kotlin` 可清理（APK 已复制到 `dist/`）；`jniLibs/` 保留
    （gitignore，本地再 `assembleDebug` 可直接复用）。
- **未做**：未在模拟器/真机运行、未连真 hub 端到端联调（只做了真实交叉编译 + 打包）。
- 另：并发协议改动给 `PatchSessionRequest` 加了 `pinned` 字段，顺手给
  `tests/transport_fake.rs` 的 `patch_session` 构造补了 `pinned: None`（否则 clippy/test 编译失败）。

**2026-12-26（B10b：mode / goal / plan 审批 + snapshot state 渲染增强）** 在本机重跑真实 Gradle：

- 环境：`JAVA_HOME=/opt/homebrew/opt/openjdk@21`、`ANDROID_HOME=/Users/murongcheng/android-sdk`，
  `gradle --no-daemon --project-cache-dir /tmp/berry-android-gradle-cache`：
  - `:app:compileDebugKotlin`：**BUILD SUCCESSFUL**（`BerryCoreClient.kt` 新增 4 个 wrapper、
    `BerryUiModels.kt` 扩展模型/解析、`BerryApp.kt` 新增 section action、`ui/ChatScreen.kt` 接入
    模式/goal/plan/状态卡、新增 `ui/ChatStatusSections.kt`）。
  - `:app:assembleDebug`：**BUILD SUCCESSFUL**（产出 `app/build/outputs/apk/debug/app-debug.apk`）。
- 构建产物已清理（`app/build`、`build`、`.kotlin`）。
- **未做**：未编译 Rust Android `.so`（无 Android target），未在模拟器/真机运行、未连真 hub；
  APK 里没有 `jniLibs/<abi>/libberry_client_uniffi.so`，运行时 `BerryCoreClient` 构造会因缺少本地库失败。

初始说明说本机没有 Android 工具链，但实际在非 PATH 路径找到了：JDK 21
（`/opt/homebrew/opt/openjdk@21`）、Gradle 8.14.2（`~/.gradle/wrapper/dists/gradle-8.14.2-bin/...`）、
Android SDK（`/Users/murongcheng/android-sdk`，含 build-tools 35/36、NDK 28.2.13676358）以及网络。
因此对 **Kotlin 源码做了真实编译**：

- 环境：`JAVA_HOME=/opt/homebrew/opt/openjdk@21`、`ANDROID_HOME=/Users/murongcheng/android-sdk`，
  `gradle --no-daemon --project-cache-dir /tmp/berry-android-gradle-cache :app:compileDebugKotlin`：
  **BUILD SUCCESSFUL**（AGP 8.7.3 / Kotlin 2.0.21 / Compose BOM 2024.10.01 / JNA 5.14.0@aar；
  AGP 自动往 SDK 装了 `platforms/android-35`）。
- `:app:assembleDebug`：**BUILD SUCCESSFUL**，产出 `app/build/outputs/apk/debug/app-debug.apk`（约 10.7 MB）。
- `bash -n scripts/build-rust.sh` 通过；`patch_kotlin_binding` 的 python 片段对原始生成物验证过
  「首次修补 / 再次幂等 / 非空行与仓库副本一致」。
- 编译期间修掉的两处真实问题：① 注释里的 `/api/v1/auth/*` 触发 Kotlin 嵌套块注释（`/*`）导致
  “Unclosed comment”，改为 `/api/v1/auth/...`；② 上述 UniFFI 生成错误类的 `message` 冲突（修补见上）。

**未做**（需要后续环境）：
- 未编译 Rust Android `.so`：`rustup target list --installed` 无 Android target，`cargo-ndk` 未安装；
  因此 APK 里**没有** `jniLibs/<abi>/libberry_client_uniffi.so`，真机/模拟器运行时
  `BerryCoreClient` 构造会因缺少本地库失败（错误会被 `connect()` 的 catch 显示在登录页）。
  先跑 `./scripts/build-rust.sh`（或手动 cargo-ndk）再装 APK。
- 未在模拟器/真机运行，未连真实 Berry Core 做端到端联调；JNA 在 Android 上的 `Native.register`
  加载路径需真机确认（已加 `System.loadLibrary("berry_client_uniffi")` 预加载兜底）。

## 参考

- FFI 契约：`rust/crates/berry-client-uniffi/README.md` 与 `generated/kotlin/.../berry_client_uniffi.kt`
- 核心视图：`rust/crates/berry-client-core/src/view.rs`、`state.rs`
- 协议：`rust/docs/protocol-v1.md`、`rust/docs/architecture.md`
- 参考实现（仅原型参考，非产品）：`web-next/src/{core-client.js,render.js,main.js}`
