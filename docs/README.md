# 文档索引（Berry Bot）

Berry Bot 独立仓库（`miuiadmin/berry-bot`）的开发与架构文档索引。用户使用指南与接口参考位于 `docs/guide/`、`docs/api/` 及各子包 `README.md`；以下为核心工程与协作规范文档：

| 文档 | 内容 |
|---|---|
| [架构宪法](ARCHITECTURE_CONSTITUTION.md) | 产品纲领、十条铁律、跨端连续性条款 C1–C8、双向接力验收与发布阻断条件。 |
| [架构重塑 · RFC 001](ARCHITECTURE_RFC_001.md) | Berry Core 与多 Agent 协作提案：模块边界、数据归属、可靠投递与迁移顺序。 |
| [自愈与升级连续性 · RFC 002](ARCHITECTURE_RFC_002.md) | 网络恢复、版本协商、升级后会话续接、任务核对与回滚验收。 |
| [桌面工作台 · RFC 003](ARCHITECTURE_RFC_003.md) | 桌面多 Agent 聚合、手机双向续聊、Headless / Desktop 双形态及安装、升级与卸载交接。 |
| [../AGENTS.md](../AGENTS.md) | **AI Agent 与贡献者协作总纲**：仓库定位、Android/Web 设计分叉与功能同步原则、跨模块不变量与验证门禁。 |
| [DEVELOPMENT.md](DEVELOPMENT.md) | **开发者总手册**：Monorepo 架构分工、Web 与 Android 协作规范、本地开发/测试/构建与线上部署 SOP。 |
| [VERSIONING.md](VERSIONING.md) | 统一应用版本号（`0.1.0`）与独立 `API 版本`（`v1` / `X-Berry-Api-Version`）契约规范。 |
| [DESIGN.md](DESIGN.md) | Android 客户端设计定位与交互总则（明确 **Android 与 Web 设计语言分叉不同步，但功能必须同步**）。 |
| [../android/docs/BERRY_DESIGN_SPEC.md](../android/docs/BERRY_DESIGN_SPEC.md) | **Berry Design 正式规范（Android 专属）**：圆角/色彩/动效/组件分层与右对齐不变量。 |
| [RELEASE.md](RELEASE.md) | 统一发版、签名身份、GitHub Release 产物与构建门禁。 |
| [UPGRADE_MODES.md](UPGRADE_MODES.md) | Core 升级的 idle / forced 两种模式、脱离执行器与部署写闸门。 |
| [ROADMAP.md](ROADMAP.md) | 当前阶段目标、明确边界与后续候选方向。 |
| [android-chat-render-pipeline-v2.md](android-chat-render-pipeline-v2.md) | Android 聊天渲染与双游标同步管线 RFC 与实施设计。 |
| 连续性与 OTA 收口路线图（五缺口方案与验收） | [CONTINUITY_OTA_ROADMAP.md](CONTINUITY_OTA_ROADMAP.md) |
| 投递所有权与纪元：升级为何卡死循环任务 | [DELIVERY_OWNERSHIP_EPOCH_PLAN.md](DELIVERY_OWNERSHIP_EPOCH_PLAN.md) |
| 0.2.9→0.2.18 架构复盘：这些坑到底有没有被结构性解决 | [DELIVERY_ARCHITECTURE_RETROSPECTIVE.md](DELIVERY_ARCHITECTURE_RETROSPECTIVE.md) |

## 主分支模型

`main` 为唯一主开发与发布分支，统一承载 `shared` / `hub` / `cli` / `web` / `android` / `android-web` / `ios` / `relay` 与 `docs`；正式版本统一从 `main` 打语义化标签 `vX.Y.Z` 发布。
