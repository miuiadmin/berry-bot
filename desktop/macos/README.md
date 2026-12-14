# Berry Bot Desktop · macOS 开发预览

桌面版内置与 Headless 同源的 `berry-bot`，不需要另装 Agent。它连接用户指定的 Core，工作台从该 Core 加载 Web 应用，需要兼容的在线服务。关窗不会终止设备任务。非 macOS 设备仍可使用 Web 与无头代理。

## 构建与测试

在仓库根目录执行：

```sh
bun install --frozen-lockfile
swiftc -swift-version 6 -parse-as-library -typecheck desktop/macos/Sources/*.swift
swiftc -parse-as-library desktop/macos/Sources/DesktopPolicy.swift desktop/macos/Tests/*.swift -o /tmp/berry-policy
/tmp/berry-policy
desktop/macos/build.sh /tmp/berry-desktop-output
```

默认输出带 `preview` 的本地签名 ZIP；只供开发验证。正式打包要求 `BERRY_DESKTOP_RELEASE=1`、`BERRY_DESKTOP_SIGN_ID`（Developer ID Application）及 `BERRY_NOTARY_PROFILE`（预配置的 notarytool profile），签名、提交公证或 Gatekeeper 检查失败即停止。不要把临时签名包当作正式更新发布。

## 本机服务与权限

- 在工作台设置输入 HTTPS Core 地址（本机开发允许回环 HTTP），通过网页完成用户登录。远程设备对话无需启用本机代理。本地的聊天缓存及登录按站点保存，共享电脑切换账号前应先退出网页账号。
- 如需把本机作为执行设备，先在原生设置登记设备凭据。该凭据单独从私有管道交给内置程序，保存在受限的本地 Agent 配置中，不交给网页。已有独立设备配置时不要重新登记；先核对设备服务绑定的 Core。启用需另行选择工作目录、确认远程权限与登录启动。目录限制适用于管理器的选择与启动，并非 AI 的 OS 沙箱。
- 已有无头代理时先核对在途任务，显式停止原管理服务及其外部自动重启策略。确认交接后再选择目录并启动。新进程核验前保留原管理信息，失败时核对状态，不要重复开启第二个服务。手动停止桌面托管服务会取消该用户的登录启动项。
- 保留代理卸载：先停止服务，再从原生设置将管理权移交独立无头版。记录返回的独立程序路径，按需显式启动并核验原有设备和会话，再删除桌面应用。完整移除前先停止、撤销 Core 侧设备授权。移除应用不会自动删除用户工作目录或 Core 历史。
- 桌面更新由用户核对官方发布页后安装；受理检查不等于完成更新。本预览不承诺无人值守的整包更新或对第三方 AI 工具副作用自动续跑。
