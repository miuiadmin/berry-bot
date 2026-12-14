# Berry Bot 版本与 API 契约规范

Berry Bot 采用**双轨版本模型**：所有终端与服务端共享同一套**应用版本号（App Version）**，而通信兼容性由独立的**API 版本（API Version）**定义。

---

## 1. 统一应用版本（App Version）

Web、Android、Runner/CLI、Hub、iOS 与共享协议包全部使用统一的语义化版本号（起始版本：`0.1.0`，发布标签：`v0.1.0`）：

| 组件 | 版本真相源 | 说明 |
|---|---|---|
| Shared (`@hapi/protocol`) | `shared/src/buildInfo.ts` (`APP_VERSION`) | 单一代码真相源，Web 构建期自动注入为 `__APP_VERSION__` |
| Hub | `HAPI_BUILD_TAG` / `hub/package.json` | `/health` 返回 `version` 字段；部署脚本写入 `v0.1.0` |
| Runner / CLI | `cli/package.json` | `hapi --version` 输出 `hapi version: 0.1.0 (api v1)` |
| Web UI | `shared/src/buildInfo.ts` (`__APP_VERSION__`) | 与 Hub 打包为单二进制内嵌静态资源 |
| Berry Bot Android 客户端 | `android/gradle.properties` & CI `-PberryVersionName` | `versionName = 0.1.0`；`versionCode` 采用构建 Unix 时间戳（单调递增，保障覆盖升级） |
| Android Web Shell | `android-web/app/build.gradle.kts` | `versionName = 0.1.0` |
| iOS | `ios/Hapi.xcodeproj/project.pbxproj` | `MARKETING_VERSION = 0.1.0` |

### 版本号语义（SemVer）
- `MAJOR.MINOR.PATCH`（如 `0.1.0` → `0.2.0` → `1.0.0`）
- 每次发版以统一标签 `vX.Y.Z` 同时产出全平台二进制与 Android 签名安装包，不再使用各端分裂版本号或 `-stack` 后缀。

---

## 2. API 版本（API Version）

**API 版本（`API_VERSION`）** 是独立于应用发布版本的**兼容契约编号**，目前为 **`v1`**（整数 `1`）：

- **定义位置**：
  - TypeScript：`shared/src/version.ts` → `export const API_VERSION = 1`、`API_VERSION_HEADER = 'X-Berry-Api-Version'`
  - Kotlin / Android：`android/core/protocol/.../ProtocolVersion.kt` → `const val SUPPORTED_API_VERSION: Int = 1`
- **对外暴露**：
  - `GET /health` 返回 `{ "status": "ok", "apiVersion": 1, "protocolVersion": 1, "version": "v0.1.0", "capabilities": { ... } }`
  - HTTP 响应头：`X-Berry-Api-Version: 1`
  - CLI：`hapi --version` 同时打印应用版本与 `(api v1)`
  - Web 与 Android「设置 → 关于」均独立展示「应用版本 / Hub 构建 / API 版本」
- **升级规则**：
  - **新增可选字段、新路由、新 capability 标志**：保持 `API_VERSION` 不变（向后兼容，旧客户端自动忽略未知字段）。
  - **破坏性 HTTP / SSE / RPC 契约变更**：递增 `API_VERSION`（`1 → 2`），使客户端、Runner 与 Hub 能明确识别并协商兼容边界，不再与应用发布版本号耦合。
