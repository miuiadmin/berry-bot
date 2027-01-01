# Rust 文档导航与写作规范

> 最后整理：2026-12-29 · 快照 HEAD `c2666813`（`rust-rewrite`）。
> 这份文档回答两个问题：**遇到一件事该改哪份文档**、**文档该怎么写才不漂移**。
> 约定：规范/架构以本目录为准；`~/code/test/文档/` 是本地运维知识库（研究、复盘、计划、切流记录），不进仓库。

## 1. 文档地图（单一真源）

| 文档 | 管什么 | 什么时候必须改 | 不放在这里的内容 |
|---|---|---|---|
| [`../../AGENTS.md`](../../AGENTS.md) | **给 AI/开发者的操作手册**：当前主线、硬约束、协作/部署/测试纪律、文档入口 | 流程/红线/阶段目标变化时；保持短、可执行、无历史叙事 | 长篇事故复盘、完整协议字段、环境全表 |
| [`architecture-constitution.md`](architecture-constitution.md) | **Berry 2.0 架构宪法与黄金准则（G1–G12）**：工程不变量、三层强制核验、6 问自检 | 新增长期工程红线或机械门禁规则变化时（同步改 `rust/scripts/check-architecture.sh`） | 临时待办、具体某次事故流水 |
| [`pitfalls.md`](pitfalls.md) | **工程避坑手册**：按 8 类结构性病根归档真实坑、提交证据与防呆位置 | 踩出跨会话/高复发结构坑并修完根因时 | 未经核实的猜测 |
| [`development.md`](development.md) | **开发者与 AI 工程基建指南**：Worktree 并行隔离、高频改动 SOP、模块拆分、常用命令 | 开发流程、门禁命令、拆分红线变化时 | 协议字段细则 |
| `docs/README.md`（本文件） | **文档导航与写作规范** | 新增/迁移文档类型或目录时 | 架构细节、协议正文 |
| [`architecture.md`](architecture.md) | **整体架构总览**：术语、crate 地图、数据流、状态归属、存储、环境变量、测试门禁 | 模块边界/数据流/新子系统/关键表/配置变化时 | 逐字段协议定义（去 protocol-v1）、带日期的研究结论 |
| [`model-gateway.md`](model-gateway.md) | **随 Agent Runtime 的内置模型网关**（2.2 P10 / `2.2-W1-08` 定位 + 2.1 现状）：启动/环境、路由文件、hub 目录注册、上线步骤与 v1 边界 | 引擎行为、路由字段、注册/上线流程变化时 | 目录/中继协议全文（去 architecture/protocol-v1）、带日期的实施记录 |
| [`protocol-v1.md`](protocol-v1.md) | **规范**：REST/WS/SSE/帧/事件/游标/鉴权/语义 | 任何线上协议行为变化；与 `berry-protocol` + `schema/` 同步 | 实现状态/待办/事故故事 |
| [`quickstart.md`](quickstart.md) | 本地构建/运行/测试/常见任务指南 | 构建命令、依赖、开发环境变化时 | 架构决策 |
| [`adr/NNNN-*.md`](adr/) | **架构决策记录**：不可逆/有取舍的决定（如 drop legacy、FFI 形态、seedHistory 架构） | 新增重大取舍时；一旦接受只追加/标 superseded，不改历史 | 日常小改动 |
| [`../deploy/README.md`](../deploy/README.md) | **部署/迁移/回滚 runbook** | 部署脚本/入口/窗口/回滚规则变化时 | 未经核验的命令 |
| [`../README.md`](../README.md) | Rust workspace 首页：crate 状态、构建、环境变量摘要 | workspace 结构/入口变化时 | 重复架构全文 |
| [`plans/berry-2.1-architecture.md`](plans/berry-2.1-architecture.md) | **Berry 2.1 架构蓝图与路线图**：2.0 实证复盘、7 大结构硬债、P1–P6 支柱、Wave 0–3 实施计划与量化门禁 | 2.1 决策拍板或各波段收口验收时 | 日常流水与凭据 |
| [`plans/berry-2.1-parity-addendum.md`](plans/berry-2.1-parity-addendum.md) | **Berry 2.1 Legacy Parity 归并**：旧 TS 栈 93 项未移植缺口的逐项去向（吸收/新增/替代/不做/延后/暂停）、5 个新增任务、Web Parity 100% 门禁 | 缺口去向/优先级/状态变化时；W2-04 门禁验收时 |
| [`plans/berry-2.1-w0-06-salvage-ledger.md`](plans/berry-2.1-w0-06-salvage-ledger.md) | **2.1-W0-06 打捞台账**：旧栈删除后哪些契约/fixture/模板被打捞到本仓、W0-04 删除清单逐项处置 | 打捞新增/收口时 |
| [`plans/berry-2.2-architecture.md`](plans/berry-2.2-architecture.md) | **Berry 2.2 架构演进总纲**：目标 G0–G8、17 条铁律、12 大支柱 P1–P12、33 任务与 2.2/2.3/2.4 发布火车、兼容窗、27 项硬指标、11 条 Owner 决策 | 2.2 决策/实施/验收总入口 | 逐条进度与生产对账（看 ledger） |
| [`plans/berry-2.2-ledger.md`](plans/berry-2.2-ledger.md) | **Berry 2.2 执行基线与进度台账**（append-only）：仓库/生产快照、迁移水位、已交付提交、33 任务逐条剩余门禁、复盘尾巴与重整记录 | 对账/划完成/查剩余门禁时 | 任务定义（看总纲 §4） |
| [`plans/berry-2.2-web-layout-zcode.md`](plans/berry-2.2-web-layout-zcode.md) | **Web 布局原理 × ZCode 对齐专项**（原 §8）：P0/P1/P2、已对齐清单、W0–W5、D1–D17；**主体排 Berry 2.3 极薄壳换核后实施** | Web 布局/工作台/路由/滚动/终端保活改动前 | 2.2 内只做纯 CSS/路由小修 |
| [`plans/berry-2.2-runtime-ab-upgrade.md`](plans/berry-2.2-runtime-ab-upgrade.md) | **Agent Runtime A/B 槽位与双活排水零停机升级（P12）**：`berry-shim`、五阶段 FSM、双代际协议 + 6 条分布式契约；Phase 1 并入 `W2-02`，Phase 2/3 排 Berry 2.3 | Agent Runtime 升级/双活/网关端口/PTY 交接改动前 | 不做活子进程热迁移 |
| [`plans/berry-2.2-file-relay-and-delivery.md`](plans/berry-2.2-file-relay-and-delivery.md) | **P11 统一文件中转与下载交付平面详设**（`2.2-W2-07`；主体已交付 `e8899978`） | 文件流式/206/票据/跨机附件改动前 | 迁移 0044 已上线，新迁移 ≥0047 |
| [`parity/README.md`](parity/README.md) | **Parity 冻结基线**：旧 Web 功能面清单（148 路由 / 旧 SSE 事件面）+ 6 份旧契约 fixture + 再生成命令 | W2-04 删 core-bridge 前重生成；之后只读冻结 |
| `~/code/test/文档/技术调研/*.md` | **带日期的研究/复盘/计划/避坑**（本地知识库） | 每次大复盘/方案产出；必须写快照 SHA 与证据 | 作为产品规范真源（应由 architecture/protocol 吸收） |
| `~/code/test/文档/运维状态/*.md` | 切流记录、未完成事项聚合、服务器/运维状态 | 每次部署/运维事件；进度对账 | 代码设计细节 |
| `.agents/skills/*/SKILL.md` | 某类重复操作的专项 SOP（如通知通道接入） | 流程变化 | 通用规范 |
| `rust/docs/README.md`（本文件） | 文档体系说明 | 文档治理变化 | — |

**新信息去哪写（决策树）**
1. 改了一条线上协议/事件/字段？→ `protocol-v1.md` + `berry-protocol` + 重新生成 schema。
2. 改了模块边界/数据流/存储表/子系统？→ `architecture.md`（必要时加 ADR）。
3. 改了部署/回滚/运维步骤？→ `rust/deploy/README.md`（窗口/告警策略同时在本地计划 track）。
4. 做了一次研究/复盘/计划/事故分析？→ `~/code/test/文档/技术调研/日期化文档`，带快照 SHA、证据、未验证项；规范层只吸收结论。
5. 给代理/开发者的红线或流程？→ `AGENTS.md`；细节链接到上述文档，不复制正文。
6. 本地运维事实/进度？→ `~/code/test/文档/运维状态/`。

## 2. 写作规则

**单一真源与链接**
- 一个事实只在一个地方拥有；别处用**相对链接**指向（仓库内用相对路径；本地知识库用 `~/code/test/文档/...` 并标明 local-only）。
- **禁止复制整段**协议字段/环境表/命令到别的文档；需要摘要时写明“以 X 为准”。
- 机器可生成的东西（JSON Schema、wasm pkg、迁移清单）不要手填；注明生成命令。

**规范 vs 快照**
- **规范文档**（`architecture.md`、`protocol-v1.md`、`AGENTS.md`、`deploy/README.md`）写“现在是什么 / 必须怎样”，不写“某天发生了什么”；需要历史就链接 dated 报告。
- **带日期文档**（研究/复盘/计划/事故）开头必须写：日期、快照 commit、范围、方法（读/跑/线上）、局限。结论带证据（文件:行/提交/查询），区分**已验证/静态推断/未验证/需 owner 拍板**。
- 计划必须有：目标/非目标、快照、状态表（已修/部分/待做）、优先级、任务 ID、依赖、验收（DoD）、决策点、回滚/开关。状态变化时更新同一份或在新文档写“取代 X”。

**代码与文档同步**
- 改行为 → 同一批提交更新对应规范/说明；`cargo` 相关改动跑 schema freshness/迁移检查/文档门禁。
- 文档中引用的 `file:line` 易漂移：优先引用**符号名/函数/crate/迁移编号/提交哈希**；必须写行号时带上快照 SHA。
- 公开仓库不含秘密：token、SendKey、VAPID 私钥、内部主机/IP 凭据只放主机 env；示例用 `*.example`。本地知识库内容若含运维细节不要贴进仓库。
- 中英混排保持既有风格：默认中文；协议字段/代码符号/命令保留英文原文。

**状态词表（别混用）**
- `已落地（代码）`：commit 存在且在快照可读到；未跑测试不能写“验证通过”。
- `已验证`：写明验证环境/命令/结果（构建、测试、真实夹具、线上读数）。
- `静态确认`：只读了代码/数据；`未验证/待证`：缺实验或运行证据。
- `已定案`：有明确决策/ADR（如 DSH 0.3 无原生 fork/rewind → seedHistory）；`待 owner 拍板`：列出选项与影响。
- `计划`：未开始；不要写成“已修”。事故复盘里用 `已修/仍在/潜在回归`。

**格式建议**
- 标题层级稳定（`#` 标题 / `##` 大节 / `###` 子节）；导航用表格；命令用代码块标注工作目录/cwd（`rust/`、仓库根、`web/`）。
- 每份规范文档顶部留一行“最后核对：日期 · 快照 commit”。
- 链接检查：相对链接不要写死绝对路径（除 `~/code/test/文档/` 这一本地约定）。
- 重大架构决定单独 ADR；不要把所有内容塞进 architecture.md。

## 3. 必须检查（文档 PR/提交前）
- [ ] 我改的是**唯一的真源**吗？别处是否需要链接/同步？
- [ ] 规范文档有没有混入带日期的故事/未验证结论？
- [ ] dated 文档有没有写日期、快照 SHA、方法、局限、证据？
- [ ] 代码行为已改时，`protocol-v1.md`/`architecture.md`/`AGENTS.md`/`deploy/README.md` 是否同步？schema 是否重生成？
- [ ] 有没有秘密/内部主机凭据进入公开仓库？
- [ ] 有没有把带病状态写成“已验证/已完成”？（尤其 tracker 与 allow_always 的教训）
- [ ] 本地链接/各级标题/命令 cwd 是否正确？
- [ ] 改动是否只包含自己的文件（共享工作树：不动别人未提交的文件）？

## 4. 当前有效入口（2026-12-29）
- 协作红线与操作流程：[`../../AGENTS.md`](../../AGENTS.md)
- **Berry 2.0 架构宪法与黄金准则**：[`architecture-constitution.md`](architecture-constitution.md)（机械核验：`rust/scripts/check-architecture.sh`）
- **工程避坑手册**：[`pitfalls.md`](pitfalls.md)
- **开发与并行基建指南**：[`development.md`](development.md)
- 架构总览：[`architecture.md`](architecture.md)
- 协议规范：[`protocol-v1.md`](protocol-v1.md)
- **Berry 2.0 统一总账（唯一 Backlog）**：[`plans/berry-2.0-master-backlog.md`](plans/berry-2.0-master-backlog.md)（Track 0–4）
- Berry 2.0 架构计划：[`plans/berry-2.0-architecture-plan.md`](plans/berry-2.0-architecture-plan.md)（W0–W7 现役止血清单 + D1–D21 定案）、[`plans/berry-2.0-rust-redesign.md`](plans/berry-2.0-rust-redesign.md)（Rust 内核重做方案 Wave 0–6 + A1–A6 定案）、[`plans/berry-2.0-unified-events-and-status.md`](plans/berry-2.0-unified-events-and-status.md)（W5-6 / Wave 2.5 统一事件、通知与会话状态：研究结论、缺口 UE/SS、schema/注册表/planner/outbox/SessionStatus、场景验收、决策台账）
- 本地研究/计划（不进仓库）：
  - `~/code/test/文档/技术调研/Berry-近两日提交复盘与避坑-2026-12-29.md`
  - `~/code/test/文档/技术调研/Berry-对话不稳全面复盘-2026-12-29.md`
- 旧 TS 时代 docs/ 与 `docs/archive/` 仅历史参考，不是 Rust 现行规范。
