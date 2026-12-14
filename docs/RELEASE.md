# 发布流程

本仓库（Berry Bot / `miuiadmin/berry-bot`）用一条 `main` 分支同时发布服务端与安卓客户端。

## 版本

安卓：

- `-PberryVersionName=<x.y.z>`（与[统一应用版本](VERSIONING.md)一致）
- `-PberryVersionCode=<epoch seconds>`（必须大于上一版；Android 用它判断升级，见
  `android/core/data/.../update/UpdateReleaseNames.kt`）
- 资产：`berry-bot-android-<versionName>-<versionCode>.apk` + `checksums.sha256`
- 应用内更新读 `GET /repos/miuiadmin/berry-bot/releases/latest`；release **不要**是
  draft / prerelease，客户端会把它们当成“没有更新”

服务端（hub / CLI）与客户端统一使用 `v<major>.<minor>.<patch>`，由 `build.yml` 产出二进制，
`deploy/scripts/swap-hub.sh` 上线。

## 连续性放行条件

按[架构宪法](ARCHITECTURE_CONSTITUTION.md) C1–C8 和[自愈计划](ARCHITECTURE_RFC_002.md)逐项记录通过、失败、未验证或不适用及原因。以下为发布评审要求，不代表已有 CI 全部覆盖。

- [ ] 核验版本组合、恢复清单和回滚点。区分文件安装、运行进程就绪、原会话可用与任务实际结果。
- [ ] 两端同时审批、提交后丢回执、网络恢复和恢复期间人工停止：核对最终记录与下游真实调用次数。
- [ ] 新建链路变更时，Android 和 iOS 分别在无桌面窗口、无原会话时独立新建并首发，Web 接续；丢创建响应后仍只有一个目标会话，首条消息不丢、不重、不错投。
- [ ] 桌面发行前核实安装包内置同源 Berry Agent，无需二次安装；验证首次未启用、停本机仍可控制远端、关窗后手机仍可续聊。
- [ ] 按 [RFC 003](ARCHITECTURE_RFC_003.md) 演练 Headless 与 Desktop 双向交接、更新中断、卸载保留服务和全部卸载。核对设备身份、实际运行构建、单一服务和唯一更新管理者。失败时不移除可回退原件。
- [ ] 桌面发行前，实测关窗、窗口崩溃、旧 CLI 共存、后台升级和回滚；完成[桌面与手机双向接力](ARCHITECTURE_RFC_003.md)。桌面尚未实现时单列未验证，不宣称支持。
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
见 [UPSTREAM.md](UPSTREAM.md) §5。

## 手工发布（当前使用的路径）

```bash
VC=$(date +%s)
cd android && ./gradlew :app:assembleRelease -PberryVersionName=… -PberryVersionCode=$VC
name="berry-bot-android-<versionName>-$VC.apk"
shasum -a 256 "$name" > checksums.sha256
gh release create "v<versionName>" "$name" checksums.sha256 --repo miuiadmin/berry-bot --target main
```

发布后回拉一次校验：

```bash
gh release download <tag> --repo miuiadmin/berry-bot --dir /tmp/verify
(cd /tmp/verify && shasum -a 256 -c checksums.sha256)
```

## 签名铁律

签名证书与历史版本必须一致（`dc202da560c233bfe0338d877877feedd9a67dcca4152b33721c201978f57905`），
否则已安装的 Berry Bot 只能卸载重装。密钥不进仓库，只进 secrets 与本机安全目录。
