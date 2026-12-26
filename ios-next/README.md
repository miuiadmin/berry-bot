> **⚠ 原型/非产品 · 冻结（v0.4 纠偏 2026-12-26）**
>
> - **处置：冻结（非产品）**——本目录是早期误建的新 iOS 壳原型，**不是交付客户端**；**不部署、不发布、不宣传、不用于生产/迁移**，不再投入新功能。
> - **正式路线**：旧 `ios/` 保留为客户端壳（UI 保留，后续用 `berry-client-uniffi` 替换网络/状态层，延续只写代码不测试约定）；旧 `android/` 同理；`web-next/`、`android-next/` 也只是原型。详见 `~/code/test/文档/技术调研/Berry-Rust全面复盘与旧Web改造计划-2026-12-26.md` §2.2。
> - **后续处理**：保留作 UniFFI Swift 绑定验证夹具 / 协议调试参考；M4 后按 v0.4 计划删除或归档（以计划为准）。
> - **技术文档价值保留**：以下架构、构建步骤、绑定同步与验证记录仍作参考资料保留；若与 v0.4 计划冲突，以 v0.4 复盘计划为准。

# Berry Next · iOS 薄前端壳（原型，非产品）

接 Rust **Berry Core**（`rust/crates/berry-client-uniffi` 的 UniFFI Swift 绑定）的 SwiftUI 薄壳。
状态机、REST / WS / SSE、重连、游标恢复、outbox 全在 Rust `berry-client-core`；本目录只做
UI、JSON 解码与平台胶水。**只写代码、不写测试**（按用户要求）。

## 架构

```
Sources/
  berry_client_uniffiFFI/include/         SwiftPM Clang target「berry_client_uniffiFFI」
    berry_client_uniffiFFI.h                （生成头原样）
    module.modulemap                        module berry_client_uniffiFFI（Darwin 版，见下）
  BerryCore/
    Generated/berry_client_uniffi.swift     生成绑定（原样复制，勿手改）
    Generated/berry_client_uniffiFFI.h      生成头副本（与 include/ 中的一致，供 diff 同步）
    Generated/berry_client_uniffiFFI.modulemap  生成 modulemap 原样副本（参考用）
    BerryCoreClient.swift                   BerryConfig / BerryCoreClient(actor) / BerryAuthClient
    BerryModels.swift                       SessionView / SessionSnapshot / SessionDto / MachineDto / 通知 JSON 模型
  BerryApp/
    BerryApp.swift                          @main BerryApp + BerryRootView
    BerryAppModel.swift                     @MainActor ObservableObject：连接、通知、动作
    BerryViewSupport.swift                  跨平台小修饰符（iOS 键盘提示 / 行内标题）
    LoginView.swift                         服务器 + Token（/auth/me 验证）/ 账号密码（/auth/login）
    SessionListView.swift                   连接状态 + 新建会话/刷新机器 + 会话列表（listSessionsJson）
    NewSessionView.swift                    新建会话 sheet（机器 Picker 默认在线 + agent/model/cwd/tag）
    ChatView.swift                          消息 / 流式 / 工具卡 / 授权按钮 / 提问卡片 / 模式·goal·plan·状态卡
    ChatStatusViews.swift                   ModeStatusBar/ModeEditSheet、GoalCardView、PlanCardView、
                                            Workflow/Background/Subagent 卡、Errors/Notices 折叠、Compactions
    TerminalView.swift                      终端占位（FFI 尚未导出终端通道）
```

数据流：

- `BerryCoreClient`（`actor`）包住 `BerryClientFfi`，`BerryNotificationListener`（实现
  `ClientListener`）把 `onNotification(kind, payloadJson)` 写入 `AsyncStream<BerryNotification>`。
- `BerryAppModel` 消费 `client.notifications`：`connected` / `disconnected` / `error` 更新连接状态；
  `state_changes` 时重新读 `sessionViewJson(sessionId:)` 解码 `BerrySessionView` 渲染
  （`session.mode.changed`、`goal.command` / `goal.updated` / `goal.cleared`、`plan.updated`
  都由核心应用后作为 `state_changes` 到达这里触发刷新）。
  `view.needsResync == true` → `syncFromSnapshot` 后重新 `subscribe`。
- 打开会话：`syncFromSnapshot`（REST 追平，座位游标）→ `subscribe`（`openSession` → WS
  `client.subscribe`）→ 失败时 `subscribeSse`（`connectSseWithReconnect` 降级）。
- 发送 prompt：`sendPrompt(sessionId:prompt:clientMessageId:)`；停止：`cancel`；
  授权：`respondPermission`；提问：`respondQuestion`（`answersJson` 为 `{"answer":"..."}`，`nil` 即拒绝）。
- 模式：`applySessionMode(permissionMode:interactionMode:)` 只提交与当前值不同的轴 →
  `setSessionMode`（`POST /api/v1/sessions/{id}/mode`）；成功/错误（含 hub `code`）显示在状态条。
- Goal：`issueGoalCommand(_:objective:tokenBudget:)`（`set|show|clear|pause|resume`）→
  `goalCommand`（`POST .../goal`）；`show` 本地执行后 `syncFromSnapshot` 刷新。
- Plan 审批：`respondPlan(planId:decision:feedback:)` → `respondPlan`（`POST .../plan/approve`）；
  响应 plan / `plan.updated{status:"approved"|"rejected"}` 事件刷新后审批控件消失。
- **B10c 机器 + 新建会话**：`refreshMachines()` → `listMachines()`（`GET /api/v1/machines` →
  `BerryMachineListResponse.machines`）→ `BerryAppModel.machines`（连接成功后自动拉一次；
  `SessionListView` 有「刷新机器」/「新建会话」与「机器 n/m 在线」摘要）。`NewSessionView` sheet：
  机器 Picker（默认第一台在线机，`BerryMachineDto.dropdownLabel` 显示 name/id·状态·runner 版本）、
  agent（默认 `claude`）、可选 model/cwd/tag；提交调 `createSession(machineId:agent:cwd:tag:model:)`
  （`POST /api/v1/sessions`，空白可选字段传 `nil`）→ `BerrySessionDto` → 插入列表 → `refreshSessions`
  → `openSession(created.id)` 进入 Chat；409 `runner_unavailable` / 400 `invalid_request` 等错误文案
  显示在 `newSessionError`，sheet 保持打开。
- **登录持久化**：`serverUrl` 与 `token` 存 `UserDefaults`（key `berry.serverUrl` / `berry.token`，
  **明文**，生产建议换 Keychain）；`BerryRootView.task { await model.restoreSessionIfNeeded() }`
  启动时用保存的 token 自动 `/auth/me` 校验并重连；`signOut` 清 token 保留 server。

`SessionView` 字段名与 `berry-client-core/src/view.rs`（serde camelCase）逐项对齐：
`sessionId/epoch/lastSeq/title/state/mode/needsResync/resyncReason/messages[]/streams[]/tools[]/
pendingPermissions[]/questions[]/plan/goal/goalCommands[]/workflows[]/background[]/subagents[]/
usage/errors[]/notices[]/compactions[]/activeTurn`；`TimelineMessage`：
`id/role/kind/text/...`；`StreamBuffer`：`streamId/kind/text`；`PermissionRequestRecord`：
`requestId/title/description/input/options[{optionId,name,kind}]`；`QuestionRecord`：
`requestId/prompt/toolCallId/fields`。`mode` 为 `{mode, permissionMode, interactionMode}`；
`SessionDto` 也带 `permissionMode/interactionMode`，视图优先 `SessionView.mode`、缺失时回退列表行。

## 生成绑定同步

生成物来自 `rust/crates/berry-client-uniffi/generated/`，改了 Rust FFI 面之后重跑：

```sh
cd rust
cargo build -p berry-client-uniffi
# 注意：本机全局 ~/.cargo/config.toml 把 target-dir 指到 ~/.cargo-target；
# 若没有该配置，路径是 rust/target/debug/libberry_client_uniffi.dylib
cargo run -p berry-client-uniffi --bin uniffi-bindgen -- generate \
  --library "${CARGO_TARGET_DIR:-$HOME/.cargo-target}/debug/libberry_client_uniffi.dylib" \
  --language swift --out-dir crates/berry-client-uniffi/generated/swift
```

然后同步到本目录（原样复制）：

```sh
cd /path/to/berry-bot
cp rust/crates/berry-client-uniffi/generated/swift/berry_client_uniffi.swift \
   ios-next/Sources/BerryCore/Generated/berry_client_uniffi.swift
cp rust/crates/berry-client-uniffi/generated/swift/berry_client_uniffiFFI.h \
   ios-next/Sources/BerryCore/Generated/berry_client_uniffiFFI.h
cp rust/crates/berry-client-uniffi/generated/swift/berry_client_uniffiFFI.modulemap \
   ios-next/Sources/BerryCore/Generated/berry_client_uniffiFFI.modulemap
cp rust/crates/berry-client-uniffi/generated/swift/berry_client_uniffiFFI.h \
   ios-next/Sources/berry_client_uniffiFFI/include/berry_client_uniffiFFI.h
```

`Sources/berry_client_uniffiFFI/include/module.modulemap` 是手写的 Darwin 版 modulemap（模块名与
生成 Swift 的 `#if canImport(berry_client_uniffiFFI)` 一致）。生成的
`berry_client_uniffiFFI.modulemap` 带 `use "_Builtin_stdbool"` / `use "_Builtin_stdint"`（仅
Windows 需要，Darwin clang 会报找不到模块），所以不直接用于 SwiftPM；`Generated/` 里的副本只作
同步对比。若生成物模块名变化，同步更新这里。

## 构建步骤

### 0. 前置工具

- Xcode 15+（Swift 5.9+，iOS 16+ SDK；`xcodebuild` / `xcrun` 可用）
- Rust + 三个 iOS target：

```sh
rustup target add aarch64-apple-ios aarch64-apple-ios-sim x86_64-apple-ios
```

### 1. 编译 Rust 静态库（每个 triple 一份）

```sh
cd rust
cargo build -p berry-client-uniffi --release --target aarch64-apple-ios
cargo build -p berry-client-uniffi --release --target aarch64-apple-ios-sim
cargo build -p berry-client-uniffi --release --target x86_64-apple-ios
```

产物是 `libberry_client_uniffi.a`（`crate-type = ["cdylib", "staticlib", "lib"]`）：

- 默认：`rust/target/<triple>/release/libberry_client_uniffi.a`
- 本机全局 `~/.cargo/config.toml` 配了 `target-dir = "/Users/.../.cargo-target"` 时：
  `~/.cargo-target/<triple>/release/libberry_client_uniffi.a`

（`$(cargo metadata --format-version 1 --no-deps | ...)` 或直接 `ls` 确认实际路径。）

模拟器两架构合并（若只跑 Apple Silicon 模拟器可跳过，直接用 `aarch64-apple-ios-sim` 的 `.a`）：

```sh
mkdir -p build/sim
libtool -static -o build/sim/libberry_client_uniffi.a \
  "$TARGET_DIR/aarch64-apple-ios-sim/release/libberry_client_uniffi.a" \
  "$TARGET_DIR/x86_64-apple-ios/release/libberry_client_uniffi.a"
```

### 2. 打 xcframework（推荐给 Xcode App target）

```sh
mkdir -p build/headers
cp ios-next/Sources/berry_client_uniffiFFI/include/berry_client_uniffiFFI.h build/headers/
cp ios-next/Sources/berry_client_uniffiFFI/include/module.modulemap build/headers/
xcodebuild -create-xcframework \
  -library "$TARGET_DIR/aarch64-apple-ios/release/libberry_client_uniffi.a" -headers build/headers \
  -library build/sim/libberry_client_uniffi.a -headers build/headers \
  -output build/BerryClientUniffi.xcframework
```

### 3. 接到 Xcode App target

1. Xcode → New Project → iOS → App（Interface: **SwiftUI**，Language: Swift，Deployment Target **16.0**）。
2. 删除模板生成的 `App.swift`（`BerryApp` 已在 `Sources/BerryApp/BerryApp.swift` 提供 `@main`；
   Swift 静态库里的 `@main` 会随 `_main` 符号从归档中被拉入）。`BerryApp` target 还导出了
   `BerryRootView`（不依赖 `@main` 的根视图），如需在别处嵌入可自行包一层 `WindowGroup`。
3. Package Dependencies → Add Local… → 选 `ios-next/`，链接 products `BerryApp`（传递依赖 `BerryCore`
   与 C target `berry_client_uniffiFFI`）。
4. 把 `build/BerryClientUniffi.xcframework` 拖进 App target → **Frameworks, Libraries, and
   Embedded Content**（Embed: Do Not Embed，静态库）。
5. Build Settings：
   - `iOS Deployment Target` = 16.0
   - `Other Linker Flags` 无需手写 `-lberry_client_uniffi`（xcframework 已带静态库）；
     若不走 xcframework 而直接链接 `.a`，加：`-L$(PROJECT_DIR)/../build/ios -lberry_client_uniffi`
   - `Swift Language Version` ≥ 5.9；`Strict Concurrency Checking` 可按需 Minimal/Targeted。
6. Info.plist：连 `http://`/`ws://` 本机 hub 时需 `NSAppTransportSecurity → NSAllowsArbitraryLoads`
   （**仅调试**）；生产走 `https://` / `wss://` 不需要。

### 备选：不用 Xcode 工程，SwiftPM 命令行（仅 macOS 宿主 / 验证用）

i、iOS 目标不能用裸 `swift build` 链接，必须经 `xcodebuild`（Xcode 工程或 `xcodebuild -scheme <pkg>`）。
在 macOS SDK 上只验证类型检查：

```sh
swiftc -typecheck -sdk "$(xcrun --show-sdk-path)" -target arm64-apple-macos14.0 \
  -I ios-next/Sources/berry_client_uniffiFFI/include \
  ios-next/Sources/BerryCore/Generated/berry_client_uniffi.swift \
  ios-next/Sources/BerryCore/BerryModels.swift \
  ios-next/Sources/BerryCore/BerryCoreClient.swift
```

## 已做 / 未做

已做（核心闭环）：
- 登录：服务器 + 直接填 token（`GET /api/v1/auth/me` 校验）；账号密码（`POST /api/v1/auth/login` 换 token）。
- 连接：`connectWsWithReconnect`（WS 自动重连 + 心跳），通知 `connected` / `disconnected` / `error` / `state_changes`。
- 会话列表：`listSessionsJson(limit: 50)` 解码 `SessionListResponse`。
- 打开会话：`syncFromSnapshot` → `openSession`（WS `client.subscribe`），WS 失败降级 `connectSseWithReconnect`；
  `needsResync` 自动 `syncFromSnapshot` + 再订阅。
- 聊天渲染：`messages`（user/assistant/thinking）、`streams`（text/reasoning 流式）、`tools`（工具卡：
  标题/状态/入参/结果/错误）、`usage`、`needsResync`。
- **B10b 新能力 UI**：
  - 模式状态条（`ModeStatusBar`）：显示当前 `permissionMode`/`interactionMode`（`SessionView.mode`，
    回退 `SessionDto`）；`ModeEditSheet`（sheet）双 Picker（词表 `default/acceptEdits/auto/
    bypassPermissions/plan/ask/debug/autoReview/read-only/safe-yolo/yolo/request-review/always-proceed`，
    当前值不在词表时保留）+ 「应用模式」只提交变更轴；成功/错误（错误码文本）/busy 显示在状态条。
  - Goal 区（`GoalCardView`）：goal banner（objective/status/tokensUsed/tokenBudget/iterations/
    timeUsedSeconds/confidence/origin/lastReason）；无 goal 显示 `none`；设置表单（objective +
    可选 tokenBudget）+ `设置目标`/`刷新 (show)`/`暂停`/`恢复`/`清除`；最近 5 条 `goalCommands`
    历史（action/local/objective/#seq）；本地校验与错误/成功提示。
  - Plan 审批（`PlanCardView`）：`kind` 为空或 `proposed_plan` 且 `status` 为空/`pending`/`proposed`
    时显示 entries/markdown + feedback 输入 + `批准 (Approve)` / `拒绝 (Reject)`；提交后用响应 plan /
    `plan.updated` 事件/snapshot 刷新（`approved`/`rejected` 后审批控件消失）。
  - 渲染增强：`workflows`（name/status/background/phases/agents/returnValue/error）、`background`
    （label/kind/status/awaited/needsUserAction/exitCode/command/description/outputPath）、`subagents`
    （title/type/model/status/parent/origin/tokens/result/error）、`errors` 折叠列表（`DisclosureGroup`：
    resolved/retryable/kind/code/message/retry）、`notices` 折叠列表（severity/title/message）、
    `compactions`（status/trigger/tokensBefore→tokensAfter/summary/error）。
- 交互：发送 prompt（`sendPrompt` + `clientMessageId`）、停止（`cancel`）、权限选项按钮
  （`respondPermission`）、提问回答/拒绝（`respondQuestion`；`answers = {"answer": "..."}`，拒绝 `nil`）。
- `BerryCoreClient` 对其余 FFI 方法提供薄封装：`setSessionMode` / `goalCommand` / `respondPlan` /
  `applySnapshotStateJson`、`search` / `listModels` / `getQueue` / `cancelQueued` /
  `steerQueued` / `forkSession` / `rewindSession` / `replaySession` / `outboxJson` / `retryPrompt` /
  `retryOutbox` / `registerDevice` / `listDevices` / `deleteDevice` / `listMachinesJson` /
  `listMachines` / `createSessionJson` / `createSession`。
- **B10c 机器 + 新建会话**：`SessionListView` 的「新建会话」/「刷新机器」+ 在线机数摘要；
  `NewSessionView` sheet（机器 Picker 默认在线、agent 默认 `claude`、可选 model/cwd/tag、错误显示、
  busy 态）；创建成功后刷新会话列表并 `openSession` 进入 Chat。`BerryMachineDto` /
  `BerryMachineListResponse` / `BerryCreateSessionResponse` 在 `BerryModels.swift`。登录后自动拉机器。
  server/token 存 `UserDefaults` 并在 `BerryRootView.task` 里自动重连。

未做（TODO，后续）：
- 搜索页、队列页（cancel/steer）、fork / rewind UI、模型 Picker（新建会话里 model 是手输文本）、
  设备推送注册 UI、outbox 重试 UI。
- 结构化提问 `fields`（Cursor `ask_question` 多选、JSON Schema 表单、多字段）——当前只有单文本回答。
- 终端（PTY，`WS /ws/v1/terminal`）：FFI 尚未导出终端帧；`TerminalView` 仅占位。
- 图片 / diff 卡片（模型尚未解析 `images`/`diffs`）、prompt 投递状态 / waiting / turns 面板。
- token 存 UserDefaults 为明文（生产建议迁 Keychain）、多服务器切换、深链、推送。
- `applySnapshotStateJson` 仅提供 wrapper（UI 当前走核心 `syncFromSnapshot` 自带 overlay，未单独调用）。
- **未做任何测试、未链接 Rust 静态库、未在模拟器/真机运行**（详见下）。

## 本机验证记录

**2026-12-26（B10c：机器列表 + 新建会话 + 登录持久化）**：仅编译器类型检查（**按用户要求 iOS 不做任何测试**）：

- 真实 **iPhoneSimulator SDK**（Xcode 26.6，`-target arm64-apple-ios16.0-simulator`，
  `-I Sources/berry_client_uniffiFFI/include`）：
  - `BerryCore` emit-module（新生成的 `berry_client_uniffi.swift` + `BerryModels.swift` + `BerryCoreClient.swift`）：**exit 0，0 error / 0 warning**。
  - `BerryApp` typecheck（全部 9 个文件，含新增 `NewSessionView.swift`）：**exit 0，0 error / 0 warning**。
- 变更：重新生成并同步 `Generated/berry_client_uniffi.swift` / `FFI.h` / `FFI.modulemap`（新增
  `listMachinesJson` / `createSessionJson`；`include/module.modulemap` Darwin 版保留未动）；
  `BerryModels.swift` 新增 `BerryMachineDto` / `BerryMachineListResponse` / `BerryCreateSessionResponse`；
  `BerryCoreClient.swift` 新增 `listMachinesJson` / `listMachines` / `createSessionJson` / `createSession`；
  `BerryAppModel.swift` 新增 machines/new-session 状态与动作 + UserDefaults token 持久化 +
  `restoreSessionIfNeeded()`；`SessionListView.swift` 加「新建会话/刷新机器/机器在线摘要」+ `.sheet`；
  新增 `NewSessionView.swift`；`BerryApp.swift` 挂 `.task { restoreSessionIfNeeded() }`。
- 未验证：Rust iOS 静态库编译 / xcframework 链接 / 模拟器或真机运行 / 连真实 hub 联调。

**2026-12-26（B10b）**：仅用编译器做语法/类型检查（**按用户要求 iOS 不做任何测试**）：

- 真实 **iPhoneSimulator SDK**（Xcode 26.6 `swiftc 6.3.3`，
  `/Applications/Xcode.app/Contents/Developer/Platforms/iPhoneSimulator.platform/Developer/SDKs/iPhoneSimulator.sdk`，
  `-target arm64-apple-ios16.0-simulator`，`-I Sources/berry_client_uniffiFFI/include`）：
  - `BerryCore` emit-module（生成绑定 + `BerryModels.swift` + `BerryCoreClient.swift`）：**exit 0，0 error / 0 warning**。
  - `BerryApp` typecheck（全部 8 个文件，含新增 `ChatStatusViews.swift`）：**exit 0，0 error / 0 warning**。
- 变更：`BerryCoreClient.swift` 新增 4 个 wrapper；`BerryModels.swift` 扩展 SessionView/SessionDto
  模型与解析（mode/goalCommands/workflows/background/subagents/errors/notices/compactions + 响应 DTO）；
  `BerryAppModel.swift` 新增 section 状态与 3 个动作；`ChatView.swift` 接入新模式/goal/plan/状态卡；
  新增 `ChatStatusViews.swift`。
- 未验证：Rust 静态库编译与 `xcodebuild -create-xcframework` 链接、模拟器/真机启动、连真实 Berry Core
  的端到端联调（需要装 iOS Rust target 与完整 Xcode 工程）。

此前记录：源码与类型检查已通过；**未链接 Rust 静态库、未在模拟器/真机运行**（本机未安装 Rust 的 iOS
target：`rustup target list --installed` 只有 darwin 目标）：

- `swiftc -parse`：此前 10 个 Swift 文件（现 11 个）通过（0 error）。
- macOS SDK（CLT，`swiftc 6.2.3`，`-target arm64-apple-macos14.0`）：
  - `BerryCore`（生成绑定 + `BerryModels.swift` + `BerryCoreClient.swift`，
    `-I Sources/berry_client_uniffiFFI/include` 解析 `berry_client_uniffiFFI` Clang 模块）：**通过**。
  - `BerryApp`（先 `-emit-module` 出 BerryCore，再 typecheck `Sources/BerryApp/*.swift`）：**通过**，
    仅 2 条 `onChange(of:perform:)` 在 macOS 14 已废弃的警告（保留单参数版本是为兼容 iOS 16）。
- 真实 **iPhoneSimulator SDK**（Xcode 26.6 自带 `iPhoneSimulator.sdk`；直接调用 Xcode toolchain 的
  `swiftc -sdk <iPhoneSimulator.sdk> -target arm64-apple-ios16.0-simulator`，因本机 `xcrun` 被
  Xcode 许可协议拦下）：`BerryCore` emit-module **0 error**；`BerryApp` typecheck **0 error / 0 warning**
  （覆盖 `#if os(iOS)` 分支：`textInputAutocapitalization` / `keyboardType` /
  `navigationBarTitleDisplayMode`）。
- `swift package dump-package` / `swift package describe`：`Package.swift` 解析通过（tools 5.9，
  iOS 16.0，targets `berry_client_uniffiFFI` / `BerryCore` / `BerryApp`）。

## 参考

- FFI 契约：`rust/crates/berry-client-uniffi/README.md` 与 `generated/swift/berry_client_uniffi.swift`
- 核心视图：`rust/crates/berry-client-core/src/view.rs`、`state.rs`
- 协议：`rust/docs/protocol-v1.md`、`rust/docs/architecture.md`
- 参考实现（仅原型参考，非产品）：`web-next/src/{core-client.js,render.js,main.js}`
