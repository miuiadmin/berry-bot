# Berry Bot 版本与 API 契约规范

Berry Bot 采用**双轨版本模型**：所有终端与服务端共享同一套**应用版本号（App Version）**，而通信兼容性由独立的**API 版本（API Version）**定义。

---

## 1. 统一应用版本（App Version）

Web、Android、Runner/CLI、Hub、iOS、Rust workspace 与共享协议包全部使用统一的语义化版本号（当前 `0.2.87`；首次发布为 `0.1.0`）：

| 组件 | 版本真相源 | 说明 |
|---|---|---|
| Shared (`@berry/protocol`) | `shared/src/buildInfo.ts` (`APP_VERSION`) | 单一代码真相源，Web 构建期自动注入为 `__APP_VERSION__` |
| Hub (`berry-hub`) | `shared/src/buildInfo.ts` (`APP_VERSION`) / `rust/Cargo.toml` | `/health` 返回统一 `version`（`BERRY_HUB_VERSION` 可覆盖）；Rust workspace 版本与 APP_VERSION 同步 |
| Runner / CLI | `shared/src/buildInfo.ts` (`APP_VERSION`) / `rust/Cargo.toml` / `cli/package.json` | 语义版本与 APP_VERSION 同步；构建身份另由 `BERRY_BUILD_LABEL`（提交短哈希，`buildLabel`/`runnerBuild`）标识，界面显示语义版本、构建名只作构建标记 |
| Web UI | `shared/src/buildInfo.ts` (`__APP_VERSION__`) | 与 Hub 打包为单二进制内嵌静态资源 |
| Berry Bot Android 客户端 | `android/gradle.properties` & CI `-PberryVersionName` | `versionName = 0.1.0`；`versionCode` 采用构建 Unix 时间戳（单调递增，保障覆盖升级） |
| iOS | `ios/Berry.xcodeproj/project.pbxproj` | `MARKETING_VERSION = 0.2.87`，随 release-version 脚本统一更新 |

> 版本门禁：`bun cli/scripts/release-version.ts --check` 会核对 `shared/src/buildInfo.ts`、`cli/shared/hub/web` 的 `package.json`、Android、iOS 以及 `rust/Cargo.toml`（及存在时的 `rust/Cargo.lock` 工作区 crate）；发版递增用 `updateReleaseVersions` 一处改全。

### 版本号语义（SemVer）
- 格式为 `MAJOR.MINOR.PATCH`。当前发布线固定为 `0.2.x`，其中 `x` 是补丁号（`PATCH`）。
- 每次发版以统一标签 `vX.Y.Z` 同时产出全平台二进制与 Android 签名安装包，不再使用各端分裂版本号或 `-stack` 后缀。

### 0.2.x 发布规则

**除非用户明确要求切换版本系列，常规发版只将补丁号加 1，保持 `0.2` 不变。** `x` 是从 `0` 到 `9999`（含）的十进制整数，不补前导零。位数增加不触发次版本或主版本进位。

| 当前正式版 | 下一正式版 |
|---|---|
| `0.2.9` | `0.2.10` |
| `0.2.99` | `0.2.100` |
| `0.2.999` | `0.2.1000` |
| `0.2.9998` | `0.2.9999` |
| `0.2.9999` | 暂停自动递增，等待用户明确指定下一版本系列。不得自行发布 `0.2.10000`、`0.3.0` 或 `1.0.0`。 |

发布脚本、OTA 和客户端比较应用版本时，先去掉标签前缀 `v`，再按主版本、次版本、补丁号的**整数值**依次比较，不按字符串排序。例如 `v0.2.100` 高于 `v0.2.99`。Android 的 `versionCode` 仍须独立单调递增，API 版本按下节的兼容性规则管理。

---

## 2. API 版本（API Version）

**统一发版不要求同时安装。** 按[架构宪法](ARCHITECTURE_CONSTITUTION.md) C5–C8 与 [RFC 002](archive/ARCHITECTURE_RFC_002.md)，分别核验客户端、Core、Berry Agent 运行构建和存量会话能力。Desktop 内置与 Headless 同源的 Berry Agent，由桌面更新协调器统一管理。分别记录安装包、窗口、磁盘代理和运行代理的版本与构建摘要；不由窗口版本推断后台版本。按共同能力开放操作，缺可靠写入保障时保留未决项，禁止换接口盲发。

**API 版本（`API_VERSION`）** 是独立于应用发布版本的**兼容契约编号**，目前为 **`v1`**（整数 `1`）：

- **定义位置**：
  - TypeScript：`shared/src/version.ts` → `export const API_VERSION = 1`、`API_VERSION_HEADER = 'X-Berry-Api-Version'`
  - Kotlin / Android：`android/core/protocol/.../ProtocolVersion.kt` → `const val SUPPORTED_API_VERSION: Int = 1`
- **对外暴露**：
  - `GET /health` 返回 `{ "status": "ok", "apiVersion": 1, "protocolVersion": 1, "version": "v0.1.0", "capabilities": { ... } }`
  - HTTP 响应头：`X-Berry-Api-Version: 1`
  - CLI：`berry-bot --version` 同时打印应用版本与 `(api v1)`
  - Web 与 Android「设置 → 关于」均独立展示「应用版本 / Hub 构建 / API 版本」
- **升级规则**：
  - **新增可选字段、新路由、新 capability 标志**：保持 `API_VERSION` 不变（向后兼容，旧客户端自动忽略未知字段）。
  - **破坏性 HTTP / SSE / RPC 契约变更**：递增 `API_VERSION`（`1 → 2`），使客户端、Runner 与 Hub 能明确识别并协商兼容边界，不再与应用发布版本号耦合。
