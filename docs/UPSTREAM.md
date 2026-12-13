# 上游、分叉，以及我们回馈什么

本仓库是 **Berry Bot**：一条分支（`main`）同时承载 hub / CLI / relay / shared / web / iOS 与
我们自己的安卓客户端。这份文档是与上游关系的章程。

## 1. 身份

| | |
|---|---|
| **上游（架构与协议的来源）** | [`tiann/hapi`](https://github.com/tiann/hapi) |
| **本仓库** | [`miuiadmin/berry-bot`](https://github.com/miuiadmin/berry-bot) |
| **默认分支** | `main` |
| **远端布局** | `origin` = 本仓库；`upstream` = `tiann/hapi`（按需 `git remote add`，见 §3） |
| **客户端名称 / 包名** | Berry Bot · `com.berry.bot`（`0.0.18` 起；更早的包装的是 `com.berry.hapi`） |
| **Kotlin 包名（沿用上游）** | `app.hapi.companion` |

`main` 是发布分支：hub、runner、CLI、安卓 APK 与 WebView shell APK 都从它出。

## 2. 哪些是我们的、哪些是上游的

| 范围 | 状态 |
|---|---|
| `hub/` `cli/` `shared/` `relay/` `deploy/` `scripts/` | 上游代码 + 我们的补丁。这些跟着上游同步。 |
| `web/` `website/` | 上游。仅在分叉必须不同处打补丁。 |
| `android/` | **我们的。** 上游的安卓客户端不在本分支：`android/` 是 Berry Bot 客户端（`com.berry.bot`，Berry Design）。上游 `run.hapi.companion` 客户端不在这里构建，也不跟踪。 |
| `android-web/` | 分叉独有的 WebView shell APK 线，用途不变。 |
| `ios/` | 上游。 |

安卓的视觉与交互语言以
[`android/docs/BERRY_DESIGN_SPEC.md`](../android/docs/BERRY_DESIGN_SPEC.md) 为准，总则见
[`DESIGN.md`](DESIGN.md)。这两份文档是 `android/` 任何改动的设计权威。

## 3. 从上游同步

```bash
git remote add upstream https://github.com/tiann/hapi.git   # 只需一次
./scripts/sync-upstream.sh                                  # 合并上游 main，android/ 取我们的
```

脚本做的事：fetch `upstream/main` → 合并 → **把 `android/` 强制固定回本仓库的版本** →
解冲突与提交交给人工。四条规矩：

1. **`android/` 永不从上游合并。** 它是整体替换，不是补丁。同步后 `android/` 必须与本仓库
   `HEAD` 逐字节一致（脚本已经这么做）；上游若改了 `android/`，那部分改动直接丢弃。
2. **`shared/` 与 `docs/api/client-contract/` 的冲突以上游为准**，然后改我们的客户端去适配契约。
   契约是接口，客户端只是它的一种实现。
3. **记下同步到的上游提交**（提交信息里写 `sync: upstream @ <sha>`）。下一次要重做同步时，
   只有这个基点还在，重做才便宜。
4. **`.github/workflows/` 按本仓库需要维护**，不跟随上游。上游的工作流改动对我们没有意义。

## 4. 我们往上游送什么

有选择，不整体回灌。

**送：** hub / CLI 的服务端缺陷修复、协议与 client-contract 澄清、Web 修复、测试基础设施修复，
以及仍然属于上游客户端（`run.hapi.companion`，上游仍保留该代码）的安卓修复——以独立、
自包含的 PR 形式提交。

**不送：** Berry Design（视觉语言、`BerrySurfaceSpec`、关于/设置/待处理面板那一整套重做）、
我们的应用身份（`com.berry.bot`、Berry Bot 的发布源与签名身份）、部署细节（域名、hub 拓扑、
机器清单），以及任何只因我们替换了客户端才存在的安卓代码。

PR 从本仓库的分支开向 `tiann/hapi`，一个 PR 只讲一件事，并剥掉分叉上下文（不带 Berry 专属路径、
不带内部域名）。只在本仓库才成立的改动不是 PR，留在 `main`。

## 5. 发布

- **安卓（Berry Bot）**：tag `v<app-version>-v<stack-version>`，例如 `v0.0.17-v29.282-stack`；
  资产 `berry-bot-android-<versionName>-<versionCode>.apk` 与 `checksums.sha256`。
  APK 文件名末尾的整数**就是** `versionCode`，应用内更新靠它判断“是不是更新”
  （`android/core/data/.../update/UpdateReleaseNames.kt`），读
  `GET /repos/miuiadmin/berry-bot/releases/latest`。不要发 draft / prerelease。
- **Hub / CLI**：版本沿用上游的 `v<major>.<minor>.<patch>`，由 `.github/workflows/build.yml`
  产出二进制，`deploy/scripts/swap-hub.sh` 上线。

### 签名身份不可变

安卓用分叉上传密钥签名：

```
certificate SHA-256  dc202da560c233bfe0338d877877feedd9a67dcca4152b33721c201978f57905
```

`0.0.6` 之后每个已发布 APK 都带它。换掉或丢失它，等于所有已安装的 Berry Bot 都不能原地升级，
只能卸载重装。CI 从 `HAPI_UPLOAD_KEYSTORE_BASE64` / `HAPI_UPLOAD_KEYSTORE_PASSWORD` /
`HAPI_UPLOAD_KEY_ALIAS` 三个 secret 读取，keystore 本身永远不进仓库。

## 6. 已退役的仓库

`miuiadmin/berry-hapi-android`（安卓客户端曾经的独立仓库）已**归档**，由本仓库的 `android/`
取代。它的发布历史仍保留，仅供迁移前的老版本完成最后一次升级；不再有新的开发。
