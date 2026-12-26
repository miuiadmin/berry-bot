# 归档文档（旧 TS 时代 · 仅历史参照）

## 为什么归档

2026-12-26 起 Berry 全面改造为 **Rust 全栈**（总方案 v0.3，决策 #12）：hub 与 runner 推倒现有 TypeScript 实现、直接以 Rust 重写，存储改为 MySQL，协议改为全新的 Berry Protocol v1，客户端共享核心统一为 Rust 的 Berry Core，并统一命名 **Berry Core（hub）/ Berry Agent（runner）**。

本目录保存旧 TypeScript 实现时期（以及迁移前）的架构提案、交付复盘、升级/连续性方案与上游同步说明。它们描述的是旧 TS 实现与旧协议，**不再代表现行架构**，仅作历史回溯、经验教训与决策依据引用。

**现行（活）文档：**

- [`../../rust/README.md`](../../rust/README.md) — Rust workspace 首页（crate 状态、构建、测试、env）
- [`../../rust/docs/architecture.md`](../../rust/docs/architecture.md) — 术语、crate 地图、数据流、环境变量总表、测试门禁
- [`../../rust/docs/protocol-v1.md`](../../rust/docs/protocol-v1.md) — 新协议 v1 规范（REST + WS + SSE）
- [`../../rust/docs/adr/`](../../rust/docs/adr/) — 架构决策记录（ADR 0001 丢历史遗留、ADR 0002 客户端 FFI 形态）
- [`../ARCHITECTURE_CONSTITUTION.md`](../ARCHITECTURE_CONSTITUTION.md) — 架构宪法：长期不变量与十条铁律（保留原地）
- [`../README.md`](../README.md) — 全文档索引

## 归档清单

| 文件 | 原标题 / 用途 |
|---|---|
| [UPSTREAM.md](UPSTREAM.md) | 《Berry Bot 与上游》— 与 `tiann/hapi` 的 fork/upstream 同步规则、下游专有内容、版本与签名注意事项。旧 TS 仓库的上游同步说明（`scripts/sync-upstream.sh` 等冻结脚本仍引用它）。 |
| [ARCHITECTURE_RFC_001.md](ARCHITECTURE_RFC_001.md) | 《Berry Bot 架构重塑方案：Core 与多 Agent 协作》（RFC 001）— 模块边界、数据归属、可靠投递与迁移顺序提案。 |
| [ARCHITECTURE_RFC_002.md](ARCHITECTURE_RFC_002.md) | 《Berry Bot 自愈与升级连续性总计划 · RFC 002》— 网络恢复、版本协商、升级后会话续接、任务核对与回滚验收。 |
| [ARCHITECTURE_RFC_003.md](ARCHITECTURE_RFC_003.md) | 《Berry Bot 桌面工作台与跨端续聊 · RFC 003》— 桌面多 Agent 聚合、手机双向续聊、Headless / Desktop 双形态及安装、升级与卸载交接。 |
| [DELIVERY_ARCHITECTURE_RETROSPECTIVE.md](DELIVERY_ARCHITECTURE_RETROSPECTIVE.md) | 《复盘：0.2.9 → 0.2.18，这些坑有没有被架构级解决》— 11 个只读审计分区对投递状态机、任务活性、升级链路、双端契约、可观测性与测试契约的复盘。 |
| [DELIVERY_OWNERSHIP_EPOCH_PLAN.md](DELIVERY_OWNERSHIP_EPOCH_PLAN.md) | 《投递所有权与纪元：为什么升级会永久卡死一个循环任务》— 三个“等待”未到期的死锁链与架构级修法。 |
| [DELIVERY_VERIFICATION_PLAN.md](DELIVERY_VERIFICATION_PLAN.md) | 《「投递结果待核验」永久悬挂：根因与彻底方案》— 投递状态机、核验路径与验收方案的完整记录。 |
| [CONTINUITY_OTA_ROADMAP.md](CONTINUITY_OTA_ROADMAP.md) | 《连续性与 OTA 收口路线图（2026-12-15）》— 五个连续性缺口与 OTA 交接问题的收口方案。 |
| [UPGRADE_MODES.md](UPGRADE_MODES.md) | 《Berry Core 升级：两种模式与写闸门》— Core 升级的 `idle` / `forced` 模式、脱离执行器与部署写闸门。 |

## 注意

- 归档文件**按原样保留、未改内容**。它们之间的相互链接、以及指向仓库其它位置的相对链接（例如 `../desktop/...`、`../ARCHITECTURE_CONSTITUTION.md` 的同级相对路径）可能已经失效或不再指向原位置；需要查阅时请按文件名在本目录内查找。
- 归档文档中的术语仍使用旧称（Hub / Runner / Core / Device 等）；新文档统一使用 Berry Core（hub）/ Berry Agent（runner），对照见 [`../../rust/docs/architecture.md`](../../rust/docs/architecture.md) 与 [`../ARCHITECTURE_CONSTITUTION.md`](../ARCHITECTURE_CONSTITUTION.md) 顶部术语注。
- 这些文档不属于 VitePress 站点发布内容，也不作为现行实现/验收的依据。