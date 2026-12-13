# 文档索引（Berry Bot）

上游 HAPI 的文档仍在各自位置（`docs/guide/`、`docs/api/`、`android/README.md` 等）。下面只列
本分叉自己会变的那部分。

| 文档 | 内容 |
|---|---|
| [UPSTREAM.md](UPSTREAM.md) | 与 `tiann/hapi` 的关系：怎么同步、什么留在这里、什么值得提 PR 回上游、发布与签名身份。 |
| [VERSIONING.md](VERSIONING.md) | API v1 的版本与兼容约定。 |
| [DESIGN.md](DESIGN.md) | 设计定位与交互总则（手机优先：能力对齐、交互不照搬）。 |
| [../android/docs/BERRY_DESIGN_SPEC.md](../android/docs/BERRY_DESIGN_SPEC.md) | **Berry Design 正式规范**：圆角/色彩/动效/组件分层与右对齐不变量。DESIGN.md 是它的总则版。 |
| [RELEASE.md](RELEASE.md) | 版本号、签名、GitHub Release 与更新检查、门禁命令。 |
| [ROADMAP.md](ROADMAP.md) | 做什么、明确不做什么、后续候选。 |
| [android-chat-render-pipeline-v2.md](android-chat-render-pipeline-v2.md) | 安卓聊天渲染与同步管线的 RFC（源码复核 + 实施设计）。 |

## 一条分支

`main` 同时承载 hub / CLI / relay / shared / web / iOS 与我们的安卓客户端；发布从它出，
上游同步也合进它（`scripts/sync-upstream.sh`，`android/` 永远取我们自己的）。
