# 文档索引（Berry Bot）

> **Berry 已全面迁往 Rust（2026-12-26）。** 现行架构、协议与开发文档见 [`rust/README.md`](../rust/README.md)、[`rust/docs/architecture.md`](../rust/docs/architecture.md)、[`rust/docs/protocol-v1.md`](../rust/docs/protocol-v1.md)、[`rust/docs/adr/`](../rust/docs/adr/)。旧 TS 时代的 RFC / 交付 / 升级文档已归档至 [`docs/archive/`](archive/README.md)，仅作历史参照。

Berry Bot 独立仓库（`miuiadmin/berry-bot`）的开发与架构文档索引。用户使用指南与接口参考位于 `docs/guide/`、`docs/api/` 及各子包 `README.md`；以下为核心工程与协作规范文档：

## 现行文档

| 文档 | 内容 |
|---|---|
| [`../rust/README.md`](../rust/README.md) | **Rust workspace 首页**：产品命名（Berry Core = hub / Berry Agent = runner）、crate 状态、构建与测试、环境变量。 |
| [`../rust/docs/architecture.md`](../rust/docs/architecture.md) | **Rust 架构总览**：术语表、crate 地图与依赖方向、数据流、MySQL 表概览、环境变量总表、测试与门禁。 |
| [`../rust/docs/protocol-v1.md`](../rust/docs/protocol-v1.md) | **Berry Protocol v1 规范**：REST + WS + SSE、BerryEvent、游标与幂等。 |
| [`../rust/docs/adr/0001-drop-legacy.md`](../rust/docs/adr/0001-drop-legacy.md) | **ADR 0001** — 趁 Rust 重写彻底丢掉历史遗留（SQLite / 旧消息家族 / 旧 env 等）。 |
| [`../rust/docs/adr/0002-client-core-ffi.md`](../rust/docs/adr/0002-client-core-ffi.md) | **ADR 0002** — 客户端 Berry Core 的 FFI 形态（UniFFI + wasm-bindgen）。 |
| [架构宪法](ARCHITECTURE_CONSTITUTION.md) | 产品纲领、十条铁律、跨端连续性条款 C1–C8、双向接力验收与发布阻断条件（保留原地）。 |
| [../AGENTS.md](../AGENTS.md) | **AI Agent 与贡献者协作总纲**：仓库定位、Android/Web 设计分叉与功能同步原则、跨模块不变量与验证门禁。 |
| [DEVELOPMENT.md](DEVELOPMENT.md) | **开发者总手册**：Monorepo 架构分工、Web 与 Android 协作规范、本地开发/测试/构建与线上部署 SOP。 |
| [VERSIONING.md](VERSIONING.md) | 统一应用版本号（`0.1.0`）与独立 `API 版本`（`v1` / `X-Berry-Api-Version`）契约规范。 |
| [DESIGN.md](DESIGN.md) | Android 客户端设计定位与交互总则（明确 **Android 与 Web 设计语言分叉不同步，但功能必须同步**）。 |
| [../android/docs/BERRY_DESIGN_SPEC.md](../android/docs/BERRY_DESIGN_SPEC.md) | **Berry Design 正式规范（Android 专属）**：圆角/色彩/动效/组件分层与右对齐不变量。 |
| [RELEASE.md](RELEASE.md) | 统一发版、签名身份、GitHub Release 产物与构建门禁。 |
| [ROADMAP.md](ROADMAP.md) | 当前阶段目标、明确边界与后续候选方向。 |
| [android-chat-render-pipeline-v2.md](android-chat-render-pipeline-v2.md) | Android 聊天渲染与双游标同步管线 RFC 与实施设计。 |

## 归档文档（旧 TS 时代 · 仅历史参照）

见 [`archive/README.md`](archive/README.md)（归档原因、每份文件说明、链接失效提示）。`docs/archive/` 下为原样移动的历史文档，不再作为现行架构依据：

| 文档 | 内容 |
|---|---|
| [UPSTREAM.md](archive/UPSTREAM.md) | Berry Bot 与上游（fork / upstream 同步、下游专有内容、版本与签名）。 |
| [架构重塑 · RFC 001](archive/ARCHITECTURE_RFC_001.md) | Berry Core 与多 Agent 协作提案：模块边界、数据归属、可靠投递与迁移顺序。 |
| [自愈与升级连续性 · RFC 002](archive/ARCHITECTURE_RFC_002.md) | 网络恢复、版本协商、升级后会话续接、任务核对与回滚验收。 |
| [桌面工作台 · RFC 003](archive/ARCHITECTURE_RFC_003.md) | 桌面多 Agent 聚合、手机双向续聊、Headless / Desktop 双形态及安装、升级与卸载交接。 |
| [UPGRADE_MODES.md](archive/UPGRADE_MODES.md) | Core 升级的 idle / forced 两种模式、脱离执行器与部署写闸门。 |
| [CONTINUITY_OTA_ROADMAP.md](archive/CONTINUITY_OTA_ROADMAP.md) | 连续性与 OTA 收口路线图（五缺口方案与验收）。 |
| [DELIVERY_OWNERSHIP_EPOCH_PLAN.md](archive/DELIVERY_OWNERSHIP_EPOCH_PLAN.md) | 投递所有权与纪元：升级为何卡死循环任务。 |
| [DELIVERY_ARCHITECTURE_RETROSPECTIVE.md](archive/DELIVERY_ARCHITECTURE_RETROSPECTIVE.md) | 0.2.9→0.2.18 架构复盘：这些坑到底有没有被结构性解决。 |
| [DELIVERY_VERIFICATION_PLAN.md](archive/DELIVERY_VERIFICATION_PLAN.md) | 「投递结果待核验」永久悬挂：根因与彻底方案。 |

## 主分支模型

`main` 为唯一主开发与发布分支，统一承载 `shared` / `hub` / `cli` / `web` / `android` / `android-web` / `ios` / `relay` 与 `docs`；正式版本统一从 `main` 打语义化标签 `vX.Y.Z` 发布。