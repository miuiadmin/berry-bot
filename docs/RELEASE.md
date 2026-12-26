# 发布流程

本仓库（Berry Bot / `miuiadmin/berry-bot`）用一条 `main` 分支同时发布服务端与安卓客户端。

## 版本

发版前按 [0.2.x 发布规则](VERSIONING.md#02x-发布规则) 核对版本：

- [ ] 以最新正式版为基准，只将 `0.2.x` 的 `x` 加 1，按整数比较（`0.2.99` → `0.2.100`）。核对目标标签未被占用，不覆盖既有版本。
- [ ] 上限为 `0.2.9999`。到达上限后暂停发版，等待用户明确指定下一系列；未经明确要求，不自动切到 `0.3.0` 或 `1.0.0`。

安卓：

- `-PberryVersionName=<x.y.z>`（与[统一应用版本](VERSIONING.md)一致）
- `-PberryVersionCode=<epoch seconds>`（必须大于上一版；Android 用它判断升级，见
  `android/core/data/.../update/UpdateReleaseNames.kt`）
- 资产：`berry-bot-android-<versionName>-<versionCode>.apk` + `checksums.sha256`
- 应用内更新读 `GET /repos/miuiadmin/berry-bot/releases/latest`；release **不要**是
  draft / prerelease，客户端会把它们当成“没有更新”

服务端（hub / CLI）与客户端统一使用 `v<major>.<minor>.<patch>`，由 `build.yml` 产出二进制。上线是两条命令（0.2.79 起）：
本机 `deploy/scripts/stage-release.sh --version <版本>` 下载 CI 的归档、核对哈希、写明来历后放上 hub 主机；
主机上 `deploy/scripts/deploy-release.sh --version <版本>` 按一个顺序换中枢、让 nginx 跟上内嵌的网页、核对 `/health` 的
构建身份、验收。`swap-hub.sh` / `swap-web.sh` 仍在，给 0.2.79 之前的 hub 和回滚用；详见 `deploy/scripts/README.md`。

## 当前交付范围

本轮只交付 Berry Core、独立无头 Berry Agent、Web 和 Android。macOS 的命令行二进制属于无头 Agent，不是 Desktop 应用。Desktop 暂停开发、构建和发布；iOS 只保留源码维护，不自动编译或打包。两者的专属验收不作为本轮放行条件，也不标记为已通过。重新启用对应发行时再执行下列专属验收。

## 连续性放行条件

按[架构宪法](ARCHITECTURE_CONSTITUTION.md) C1–C8 和[自愈计划](archive/ARCHITECTURE_RFC_002.md)逐项记录通过、失败、未验证或不适用及原因。以下为发布评审要求，不代表已有 CI 全部覆盖。

- [ ] 核验版本组合、恢复清单和回滚点。区分文件安装、运行进程就绪、原会话可用与任务实际结果。
- [ ] 两端同时审批、提交后丢回执、网络恢复和恢复期间人工停止：核对最终记录与下游真实调用次数。
- [ ] 新建链路变更时，Android（恢复 iOS 发行后另验 iOS）在无桌面窗口、无原会话时独立新建并首发，Web 接续；丢创建响应后仍只有一个目标会话，首条消息不丢、不重、不错投。
- [ ] 桌面发行前核实安装包内置同源 Berry Agent，无需二次安装；验证首次未启用、停本机仍可控制远端、关窗后手机仍可续聊。
- [ ] 恢复桌面发行前，按 [RFC 003](archive/ARCHITECTURE_RFC_003.md) 演练 Headless 与 Desktop 双向交接、更新中断、卸载保留服务和全部卸载。核对设备身份、实际运行构建、单一服务和唯一更新管理者。失败时不移除可回退原件。
- [ ] 桌面发行前，实测关窗、窗口崩溃、旧 CLI 共存、后台升级和回滚；完成[桌面与手机双向接力](archive/ARCHITECTURE_RFC_003.md)。桌面尚未实现时单列未验证，不宣称支持。
- [ ] 发现任务误停、重复执行、身份串用、旧授权复活或未决项无人跟进，暂停相关发布。回退前保留未决记录，不用旧快照覆盖新写入。

## 本地检查

```bash
cd android
./gradlew :core:protocol:test :core:data:testDebugUnitTest :app:testDebugUnitTest
./gradlew :app:lintDebug          # 0 错误
./gradlew :app:assembleDebug
```

发布前再跑一次签名构建：

```bash
export BERRY_UPLOAD_KEYSTORE=<keystore 路径>
source <keystore.pwd>            # BERRY_UPLOAD_KEYSTORE_PASSWORD / BERRY_UPLOAD_KEY_ALIAS
export BERRY_UPLOAD_KEY_PASSWORD="$BERRY_UPLOAD_KEYSTORE_PASSWORD"
./gradlew :app:assembleRelease -PberryVersionName=… -PberryVersionCode=…
```

## GitHub Actions

- `.github/workflows/berry-bot-android.yml`（原 `android.yml`）：push / PR 门禁，跑三模块 JVM
  测试 + `assembleDebug` + `lintDebug`，不需要任何 secret。
- `.github/workflows/build.yml` 的 `android` 任务：release 线签名构建，仅产出 Berry Bot 原生 Android APK。需要 secrets：

| secret | 内容 |
|---|---|
| `BERRY_UPLOAD_KEYSTORE_BASE64` | Berry 上传 keystore 的 base64 |
| `BERRY_UPLOAD_KEYSTORE_PASSWORD` | keystore 口令 |
| `BERRY_UPLOAD_KEY_ALIAS` | `berry` |

任务末尾用 **证书摘要**（`dc202da5…`）校验签名身份，不看 subject；换密钥会让已有安装无法覆盖升级，
见 [UPSTREAM.md](archive/UPSTREAM.md) §5。

## 正式版：单一写入入口

正式版以通过合入验收的 `main` 提交打 `vX.Y.Z` 标签，由 `.github/workflows/build.yml` 的 `release` 任务统一发布。GitHub Release 必须同时包含五个平台的版本化 tar 包、Web 包、历史签名 APK 和 `checksums.sha256`。平台文件名和 Agent OTA 契约必须一致，不能只上传裸二进制或单个 APK 就移动稳定版指针。

1. 先完成上方 C1–C8 适用场景、目标提交检查和移动签名预检。缺少仓库签名配置时先恢复既有发布环境，不更换证书、不降低签名检查。独立测试预览应明确标记 `prerelease`，且不得移动 `latest`。
2. 发布前须已存在指向本提交的 `vX.Y.Z` 标签，且该提交属于 `origin/main` 历史；手动触发也须匹配同一标签。发布流程重跑无头 Agent 监督重启、百轮回执故障、审批和换装回退验收，校验统一版本、签名摘要和资源清单。`deploy/scripts/package-platforms.sh VERSION cli/dist-exe web/dist stage` 生成 OTA 包，并反解各文件逐字节比较。`checksums.sha256` 对应压缩包和 APK，**不是**解包后运行文件的摘要。
3. 发布后下载回验；正式版本的 npm 和 Homebrew 分发是后置操作。只有 GitHub 稳定版已完成、对应版本存在且完整时，才在该 tag 上手动触发 `release.yml`。该工作流复用已经校验的二进制，不再创建第二份 Release。

```bash
TAG=vX.Y.Z
VERIFY=$(mktemp -d)
gh release download "$TAG" --repo miuiadmin/berry-bot --dir "$VERIFY"
(cd "$VERIFY" && shasum -a 256 -c checksums.sha256)
# 核对目标提交、附带的 APK 签名及实际解包版本后，在发布环境中执行：
gh workflow run release.yml --ref "$TAG"
```

生产切换遵循 [部署脚本说明](../deploy/scripts/README.md)。切换前核实当前二进制与服务名；用临时 HOME 和测试数据库执行 `python3 deploy/scripts/verify-candidate.py BINARY VERSION SHA256`，其中 SHA256 为实际解包可执行文件摘要。部署后以运行进程、健康状态、逐会话验收为准。任何失败保留未决记录，核验真实回滚结果。

## 签名铁律

签名证书与历史版本必须一致（`dc202da560c233bfe0338d877877feedd9a67dcca4152b33721c201978f57905`），
否则已安装的 Berry Bot 只能卸载重装。密钥不进仓库，只进 secrets 与本机安全目录。
