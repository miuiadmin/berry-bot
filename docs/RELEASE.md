# 发布流程

本仓库（Berry Bot / `miuiadmin/berry-bot`）用一条 `main` 分支同时发布服务端与安卓客户端。

## 版本

安卓：

- `-PberryVersionName=<x.y.z>[-v<stack-version>]`（例 `0.0.17-v29.282-stack`）
- `-PberryVersionCode=<epoch seconds>`（必须大于上一版；Android 用它判断升级，见
  `android/core/data/.../update/UpdateReleaseNames.kt`）
- 资产：`berry-hapi-android-<versionName>-<versionCode>.apk` + `checksums.sha256`
- 应用内更新读 `GET /repos/miuiadmin/berry-bot/releases/latest`；release **不要**是
  draft / prerelease，客户端会把它们当成“没有更新”

服务端（hub / CLI）版本沿用上游的 `v<major>.<minor>.<patch>`，由 `build.yml` 产出二进制，
`deploy/scripts/swap-hub.sh` 上线。

## 本地检查

```bash
cd android
./gradlew :core:protocol:test :core:data:testDebugUnitTest :app:testDebugUnitTest
./gradlew :app:lintDebug          # 0 错误
./gradlew :app:assembleDebug
```

发布前再跑一次签名构建：

```bash
export HAPI_UPLOAD_KEYSTORE=<keystore 路径>
source <keystore.pwd>            # HAPI_UPLOAD_KEYSTORE_PASSWORD / HAPI_UPLOAD_KEY_ALIAS
export HAPI_UPLOAD_KEY_PASSWORD="$HAPI_UPLOAD_KEYSTORE_PASSWORD"
./gradlew :app:assembleRelease -PberryVersionName=… -PberryVersionCode=…
```

## GitHub Actions

- `.github/workflows/berry-hapi-android.yml`（原 `android.yml`）：push / PR 门禁，跑三模块 JVM
  测试 + `assembleDebug` + `lintDebug`，不需要任何 secret。
- `.github/workflows/build.yml` 的 `android` 任务：release 线签名构建，产出 APK 与 `android-web`
  的 WebView shell APK。需要 secrets：

| secret | 内容 |
|---|---|
| `HAPI_UPLOAD_KEYSTORE_BASE64` | Berry 上传 keystore 的 base64 |
| `HAPI_UPLOAD_KEYSTORE_PASSWORD` | keystore 口令 |
| `HAPI_UPLOAD_KEY_ALIAS` | `berry` |

任务末尾用 **证书摘要**（`dc202da5…`）校验签名身份，不看 subject；换密钥会让已有安装无法覆盖升级，
见 [UPSTREAM.md](UPSTREAM.md) §5。

## 手工发布（当前使用的路径）

```bash
VC=$(date +%s)
cd android && ./gradlew :app:assembleRelease -PberryVersionName=… -PberryVersionCode=$VC
name="berry-hapi-android-<versionName>-$VC.apk"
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
否则已安装的 Berry-HAPI 只能卸载重装。密钥不进仓库，只进 secrets 与本机安全目录。
