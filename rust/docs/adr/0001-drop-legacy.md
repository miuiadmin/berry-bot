# ADR 0001 — 趁 Rust 重写彻底丢掉历史遗留

- 日期：2026-12-26
- 状态：已采纳（用户拍板，见总方案 v0.3 §0）
- 背景：`~/code/test/文档/技术调研/Berry-历史遗留与重构精简研究-2026-12-26.md`

## 决定（删 / 合 / 留）

| 遗留 | 处置 |
|---|---|
| SQLite 与 42 级迁移阶梯（`migrateFromV1ToV2…V41ToV42`、22 个迁移测试、`adoptOwnSchema`（与上游同 `user_version` 双 DDL 的补丁）） | **删除**。MySQL 单份 `migrations/0001_init.sql`；旧数据用一次性 importer（`berry-importer`，M4）。 |
| SQLite 专属机制：PRAGMA 调优、WAL、部分/表达式索引、触发器、`changes()`、`RETURNING`、`statementCache`、`writeGate`、`lockSafetyNet`、`openWithPatience`、send-time 排序补丁 / epoch bump | **删除**。并发正确性改 MySQL 事务 + `SELECT … FOR UPDATE` + 唯一键（见 `berry-store`）。 |
| 三大家族消息模型（`output`/`codex`/`event`）与 hub 特判（`extractBackgroundTasks`、`isRedundantGoalStatusEventContent`、`getToolCallId`、`upsertToolCallMessage`、legacy 合成快照） | **删除**。统一 `BerryEvent`；legacy 解码只允许存在于旧库 importer 与测试夹具中。 |
| 逐 flavor launcher（12 个 flavor 目录 ≈8.3 万行 + ACP 共用 6.6k） | **重写**为 `berry-runner` 的 `AgentAdapter` 框架 + 声明式 spec（通用 ACP client、Claude stream-json；新 agent 只加 spec）。 |
| 三端重复 normalizer/reducer（web ~4.4k、Android ~5.4k、iOS ~3.9k 行 + 工具展示解析） | **删除**，迁入 `berry-client-core`（Rust）+ wasm / UniFFI 绑定；前端只留 UI。 |
| 工具语义/名称别名多源 | **合并**到 `berry-protocol` 单一 `ToolSemantics` 表（后续里程碑落表 + 生成）。 |
| 244 个 `BERRY_*` 环境变量（灰度/暗开关/测试钩子/旧名） | **全部重命名 + 精简**：只保留必要配置，新名见 `rust/README.md`；不保留旧名兼容。 |
| 旧导入器/第三方本地会话扫描（`cursorLegacyMigrator`、各 flavor 本地导入） | **重做**：`berry-importer` 作为独立 importer 模块（旧 Berry 历史迁移 + Cursor/Claude/Codex/OpenCode/Pi 本地会话导入）。 |
| 多代 agent 版本兼容（Cursor legacy、agy legacy stream-json、旧 Codex 等） | **不保留**：只支持当前 ACP / Claude stream-json / Codex app-server 协议；旧 agent 提示升级。 |
| `hapi.run` 身份常量（`PASSKEY_RP_ID`、push relay、app web url） | **全部换新身份/域名**（旧 passkey 需重新注册）。 |
| 旧文档 `UPSTREAM.md`、历史 RFC、`DELIVERY_*` 等 | **归档** `docs/archive/`；统一命名 Berry Core（hub）/ Berry Agent（runner）；新文档 `docs/protocol-v1.md` + `docs/adr/`。 |
| 旧 TS 代码（hub/cli/shared/web…） | **冻结保留到 M4**（只作 parity 参照/fixtures），切换验证后删除。 |
| 旧 parity 语料（`cli/src/parity` wire 录屏） | **不复用**：新协议 e2e golden 从零写；旧语料随 TS 冻结后删。 |
| 旧测试形态（`new Store(':memory:')`、SQLite 迁移测试） | **废弃**：MySQL 真库测试（`BERRY_TEST_MYSQL_URL` 临时库）或 skip；行为规格用新测试重写。 |

## 保留的历史资产

- 《架构宪法》十条铁律：幂等/回执/投递核验、`epoch+seq` 游标与 `snapshot-required`、delivery verify、ledger、recovery、write gate 原子性、fork/rewind boundary 等不变量 —— 在 Rust 设计中原样继承。
- Berry Design（Android 视觉体系）与 Web 视觉体系分叉：保留。
- 运维文档（`~/code/test/文档/`）与知识资产：保留不动。

## 后果

- 新系统不背旧 schema / 旧 wire / 旧 env / 旧域名包袱。
- 代价：旧部署升级必须走 importer 迁移与客户端升级（全新协议）；旧 passkey 失效需重新注册。
- 防复发：见总方案 §5 新铁律（单一事件协议、单一语义 owner、无历史阶梯、配置而非开关、一个 adapter 一个 spec、薄前端、模块预算、不兼容即失败、契约先行、可靠性不变量）。
