# Berry 2.2 架构演进计划（基于 7 域法证复盘）

> - **实测基线快照**：`db87af0a`（2026-12-31 生产 Hub `08e57b97` / Web `db87af0a` / Runner `db87af0a` 三端在线实测）——**§2 与 §5 的审计/量化数字均以此为准**。
> - **执行基线（2027-01-01 红队复核快照）**：`origin/main = rust-rewrite`（动态追踪最新 tip；生产 Hub `dbaf8283`、Web `41eb3e60`、Runner 主机 B `1affae58` / 主机 A `20261230-berry-2.1-aa60a75c`，详见 §0.1；基线指针不重写 §5 实测列）。
> - **评审方式**：四轮 `workflow` 多维法证复盘——① **7 域静态/运行时架构审计**（8-Agent）；② **近三天 415 次提交尸检**（4-Agent，沉淀机械铁律，现累计 **17 条** L-01–L-17 见 §1）；③ **2.2 计划红队查漏补缺**（4-Agent 对抗核查，修复 10 处 DAG/零停机切换/回滚/安全/缓存陷阱）与 **2027-01-01 日间实战/Workflow 复盘**（§1.3 / §4.3）；④ **Web 布局原理 × ZCode 对齐专项**（10-Agent：3 路 ZCode 原理提取 + 5 路 Berry 现状审计并行 → 综合路线 → 对抗核验，见 §8）；⑤ **Agent Runtime A/B 零停机双活排水架构定稿**（Owner 2027-01-01 拍板，见 §9）。当前规模：**12 大架构支柱（P1–P12）/ 33 项编号任务（Wave 0–3）/ 25 项硬指标（§5）/ 11 条已确认 Owner 决策（§6）**。
> - **前序文档**：[`berry-2.1-architecture.md`](berry-2.1-architecture.md) · [`berry-2.1-parity-addendum.md`](berry-2.1-parity-addendum.md) · [`../architecture-constitution.md`](../architecture-constitution.md)
> - **首要目标（Owner 2027-01-01 指定 · G0 零踩坑复发）**：把 12-29~01-01 全部弯路与铁律固化为 2.2 所有任务共用的验收前提（证据化闭环 / 基线单一 / 契约单一 / 计划可实施），详见 §0.0 与 §4.4 机械门禁。
>
> **★2.2 总纲（Owner 2027-01-01 拍板 · 已确认）**：Berry 2.2 = **彻底全面转 Rust、彻底淘汰旧栈、全面迁移**。终态定义：协议/事件/状态机/存储/调度/通知/模型网关/中继/鉴权/CLI/工具/Runner/Web 数据层/移动端数据内核 **100% 为 Rust（含 Wasm/UniFFI 产物）**；旧 TS 栈与旧实现（`web/src/core-bridge`、TS 影子状态、`shared/` TS、`android-next/`、`ios-next/`、旧 MCP 胶水、Bun 运行时路径、旧 TS 工作流/脚本）**物理删除至 0 文件/0 引用**。不保留双轨、不保留“旧实现回退”、不把新逻辑写回 TS/Bun；Web 与移动端只允许保留**无业务逻辑的原生呈现 UI 薄壳**（React/TS、Compose、SwiftUI）。

---

## 0. 复盘总判：Berry 2.1 做对了什么，以及 2.2 必须解决的 6 大结构性断层

### 0.0 2.2 目标体系（验收终态；含 Owner 2027-01-01 指定的 **目标 G0 · 零踩坑复发**）

**目标 G0 · 零踩坑复发（Zero-Regression / Evidence-First Delivery）**：把 12-29~01-01 实战中踩过的全部弯路（D-01–D-17）与铁律（L-01–L-17）制度化，成为 2.2 所有任务共用的验收前提——**同一类坑不在 2.2 实施中复发；没有证据不得宣布完成**。G0 不是“去写文档”，而是四个可判定目标：
1. **证据化闭环**：任何任务/条目只有同时具备「代码提交 + 门禁实跑结果 +（涉及运行面）部署收据/BuildStamp」才可标 `完成`；缺一项只能记 `部分` 并在 §4.1 台账列出剩余门禁。计划、README、协议/Env 文档与实现同提交；过期声明与假闭环按缺陷处理。
2. **基线单一**：`main = origin/main = origin/rust-rewrite`；hub / web / runner / CLI 的 `/health`、`/version`、`/version.json` 与 `runner.hello.runtimeBuild` 指向同一提交；部署只从干净 tip 构建、拒 `-dirty`；落后机器/未部署组件在 §0.1 显式标红。
3. **契约与状态单一**：一个业务事实只有一个 Rust 类型/枚举/状态机来源，经生成或严格校验贯通 schema → shared zod → Web/移动端 UI → CLI → 测试；破坏性历史操作只有一条写栅栏；禁止“改一处漏三处”和“半修复当闭环”。
4. **计划可实施**：2.2 文档只有一份单一真相源，结构/计数/依赖/兼容矩阵/台账/决策/范围外清单自洽，文档随交付滚动整合（CI 校验计数、链接与台账提交可达），不堆积重复账或互相矛盾的目标。

| 目标 | 终态成功标准（验收口径） | 主责支柱 / 任务 |
|---|---|---|
| **G0 零踩坑复发** | 上述四条的机械门禁（§4.4）全绿；0 假闭环 / 0 分支分叉 / 0 脏构建 / 0 契约漂移；每个 `完成` 有提交+实跑+收据 | 全部任务；`W0-06`/`W0-08`/`W0-10` |
| **G1 零静默失效与零信任** | Outbox 同事务+全部 P0 告警可重试；per-machine 凭据、去 `?token=`/旧 Admin/子进程密钥；宿主告警 100% 送达 | P1；`W0-01`/`W0-02`/`W0-04` |
| **G2 唯一状态机与极薄端壳** | `berry-domain` 78/78 唯一 reducer；Wasm 达标；Web/移动端业务状态/协议/存储 100% Rust（Wasm/UniFFI），旧栈物理 0 | P2/P6/P7；`W1-01`/`W1-02`/`W1-07`/`W2-03`/`W3-02`/`W3-04` |
| **G3 真零复制与破坏性写正确** | 50K 事件 fork/rewind ≤5 行写；删/叉/退统一写栅栏 + 乐观锁 + 边状态结算，0 裂脑/0 死锁/0 残留 | P3；`W1-03` + 已交付 RC-M2 `34048ba2` |
| **G4 控制/数据隔离与随行网关** | 独立 relay WS 不再饿死控制帧；分片 `chunk_count+sha256`；Runtime 本机网关直连上游 + hub 中继鉴权/预算/熔断，hub 不直连上游 | P4/P10；`W0-03`/`W1-04`/`W1-05`/`W1-08` |
| **G5 CLI-First、统一版本与供应链** | 旧 MCP/明文 Token 清零；`berry-tools` 单一源；Ed25519+206+双二进制原子 OTA+4 架构；全端 BuildStamp 可观测 | P5/P9；`W2-01`/`W2-02`/`W2-06`/`W3-01` + `W0-10` |
| **G6 全栈纯 Rust 与旧栈清零** | 业务核心/状态/协议/存储/数据层/CLI/Runtime 100% Rust；`core-bridge`/旧 TS 影子/`shared/`/`*-next`/旧 TS 栈/兼容壳物理 0 文件 0 引用 | `#7` 总纲；`W2-03`/`W3-01`/`W3-02`/`W3-04`/`W3-06` |
| **G7 机器级 Runtime、任意目录与可观测/DR** | 一次启动无运行目录限制，任意目录可开工作区，权限不足走 OS 提权；健康/指标可观测；异地加密备份 RPO≤24h | P8 + `W0-09`/`W0-11`/`W1-06`/`W0-04`/`W2-07` |
| **G8 零停机与可回滚** | 混版本双读矩阵（§4.2）逐条过闸；回滚有数据兼容窗与演练收据，不回滚出裂脑 | P1/P3/P4/P5；`W0-02`/`W1-03`/`W1-04`/`W2-02`/`W3-06` |

Berry 2.1 完成了从双栈 TS 遗留仓到 Rust 单一运行时的历史性跨越（物理清退 620K+ LOC 旧 TS 栈、全仓 RFC-001 归零、MySQL 读写池与 `0040–0042` 索引上线、`session_state` 体积降 88%、四端 PGID 强停、20 工具 CLI-First 原型落地、生产三端稳定承载 16K+ 实时事件/小时）。

但 7 域法证审计揭示：**Berry 2.1 留下了 6 条跨模块结构性断层与 4 处「代码在库但线上静默失效」的 P0 隐患**。Berry 2.2 的核心主题不再是「加新功能」，而是 **「零静默失效、彻底去重与物理隔离、收官 Web/Mobile 换核」**：

| 编号 | 跨切结构断层 | 涉及域 | 法证硬证据 | 2.2 根治方向 |
|---|---|---|---|---|
| **T1** | **状态机与契约多源分裂** | D1 / D5 / D6 | 3 套 Rust Reducer（`projection.rs` 1,939 LOC、`client-core/state` 4,053 LOC、`berry-domain::fold_delta` 仅 38/78 且未接线）存在 **6 处线上行为漂移**；Web 叠加 `16.4K LOC` `core-bridge` + `23.7K LOC` TS 影子状态 + `shared/`（58.9K LOC）；`berry-client-uniffi` 被 workspace 排除且因 `MachinesChanged` 编译报错 `E0004`。 | `berry-domain` 升格 78/78 唯一确定性状态机；Store/Wasm/UniFFI 全量委派；抽取无 TS `contracts/` 后绞杀 `core-bridge` 并彻底删除 `shared/`。 |
| **T2** | **Wasm / Web 体积预算与序列化方式正面冲突** | D1 / D5 / D7 | Wasm 现 **566.5 KB（553.2 KiB）gzip-9**（距 570 KiB 封顶仅余 16.8 KiB，`wasm-opt -Oz` 反增 +38.3 KiB）：78 变体内嵌标签 `BerryEventPayload` 触发 `ContentDeserializer` 吃掉 **428 KB（19.1%）** + `StrRead` 450 KB + 死 `ClientState` vtable serde + `NoticeState::apply_event` 71.9 KB + 单线程 `tokio/futures` 68.3 KB；478/508（94.1%）`Option` 缺 `skip_serializing_if` 致最小 `MessageDelta` **46.9% 为 null**；Web `agentUpdate.ts:3` 静态引入 `facade` 拖入 Zod v4（292 KB）致 `index-*.js` 达 **1,097 KB** + 废弃 `vendor-voice` **488 KB**。 | 手写两阶段 `RawValue` type-tag 分发（清零 `ContentDeserializer`）、去 Wasm `Serialize`/`tokio`/死 serde、批量补 `skip_serializing_if`；Web 斩断入口静态链并物理删除 6.1K LOC 死 Voice/Passkey；CI 增 `twiggy` + Vite 门禁。 |
| **T3** | **控制面与数据面复用单连接 + 全局锁互相绞杀** | D2 / D4 | `/ws/v1/runner-relay` 是未连接的死别名（`http.rs:184-187` 绑到同一 `runner_ws_handler`，Runner 0 处引用）；100% 2 MiB 中继分片挤占 `/ws/v1/runner` 且 `ws_runner.rs:200-241` `biased;` 让 `relay_rx` 饿死控制帧；入站内联 `append_events` 引发队头阻塞；Hub 全局仅 1 把 `queue_gate` 覆盖 28 处调用（含完整物理复制 `rewind_session`）。 | 独立 `relay_conns` 与并行 `/ws/v1/runner-relay` 连接；反转优先级保证控制帧抢占；解耦入站写库；per-session 分段锁 + 真逻辑 `epoch_cuts` 替代全局锁与物理复制。 |
| **T4** | **CLI-First 半途切换与 OTA 供应链断链相互卡死** | D3 / D7 | 4 个 Adapter 仍挂 **4,616 LOC 旧 MCP 胶水与明文 `BERRY_SESSION_TOKEN`**（因 Hub `mcp_http` 缺 `bot_task` 与写操作、`display_image` 未上传文件、温态 ACP 冻结 `turn_id`、Windows 缺 Named Pipe）；同时 OTA（`upgrade.rs:486`、`runner_builds.rs:153`）只换 `berry-runner` 不换同目录 `berry` CLI，Ed25519 签名与 HTTP 206 在 CI/Hub 侧均未接通，且 Hub 缺每机升级锁引发 409 竞态。 | 统一 `berry-tools` 22+ 工具单一源并补齐 Hub/Runner/Windows 能力；交付全链 Ed25519 + HTTP 206 + Hub 每机锁 + `tar.zst` 原子协同换装（`berry-runner` + `berry` CLI），再清零 4,616 LOC 旧 MCP 与 `BERRY_SESSION_TOKEN`。 |
| **T5** | **「半成品基础设施」掩盖 4 大 P0 静默失效** | D2 / D4 / D6 / D7 | ① **Notice Outbox 致命 Bug**：`process_due_once` 在 `deliver_one` 前写冷却，致第 2 次重试将**未发送行误标 `sent`**，且 7 类 P0 告警绕过 Outbox 走易失 256 槽 mpsc；② `devices` 表只写不读，**0 APNs/FCM/E2E 发送器**；③ `model_gateway` 跨协议 **100% 假流式**（`stream:false` 整包缓冲）且 `hub.relay_req_chunk` 失败静默发空 POST；④ `nightly-backup.sh` 仅同机明文备份（异地 RPO=∞），`OnFailure=berry-rust-alert.service` 静默吞掉 SLA/DR 失败，`restore-drill` 漏 `--hub-bin`。 | Wave 0 立为「零静默失效」硬门禁：修冷却时序与同事务入队、强制 `chunk_count+body_sha256`、上异地加密备份与精准 unit 失败告警，每项须带故障注入 E2E 证据。 |
| **T6** | **零信任多租户边界落后于分布式扩展** | D2 / D3 / D4 | 单一静态 `BERRY_RUNNER_TOKEN` + `runner.hello` 自报 `machine_id/namespace`（冲突仅 warn 并踢掉合法 Runner）；`handle_command_receipt` 不校验机器归属；`BERRY_LEGACY_JWT_SECRET_FILE` 无视 `ns/uid` 直接提权为 `Caller::Admin`；`?token=` 查询串仍在；`model_keys.rs` 单静态密钥无 `kid`/AAD/轮换/`zeroize`；`berry-plugin`（1,157 LOC）零运行时接入。 | DB 绑定 `(machine_id, namespace)` 独立凭据与全量归属校验；废旧 HS256 Admin 提权与 `?token=`；DB RBAC + 吊销表；`v1||kid` + AAD 密钥环（`Zeroizing`）；隔离接入 `berry-plugin`。 |

---

### 0.1 执行基线与已交付（2027-01-01 08:30 CST 快照 · 后续滚动对账见 §4.1/§4.3）

> 本节只记**当前执行基线、已交付项与部署对账**（后续提交已滚动到 §4.1/§4.3，不回溯改写本快照）；§2/§5 的量化实测仍按 `db87af0a` 冻结，不随本节移动。基线/发布纪律：每次部署必须从 `origin/rust-rewrite` 干净 tip 构建（`deploy-hub.sh`/`deploy-runner.sh`），台账落 `/opt/berry-rust/deploys.log`；hub/runner/web 版本不一致必须在此显式标红，不得口头视为同步。

**当前生产对账**（2027-01-01 08:30 CST 实测）：

| 组件 | 构建 | 说明 |
|---|---|---|
| 仓库基线 | `eb396355` | `main = origin/main = origin/rust-rewrite`（`dbaf8283` 2.2 计划发布后又有 `41eb3e60`、`eb396355` 两个 web/docs 提交） |
| 生产 Hub | `dbaf8283` | 08:29 部署，迁移 max=43（`0043_native_push.sql`），冒烟通过；备份 `/root/berry-backups/berry-20270101-082543` |
| 生产 Web | `41eb3e60` | 08:24 部署（`workspace-container-guard`） |
| Runner 主机 B | `1affae58` | 已升级；sha `a3947642c70e…` |
| Runner 主机 A | `20261230-berry-2.1-aa60a75c` | **落后（标红）**：`fbc8a573` 等更新已 staged，但因有活动会话未空闲未切换；下次空闲自动换装，换装后核对此行 |

**已交付（2.1 收尾，进基线，不占 2.2 任务号）**：

| 项 | 提交 | 说明 |
|---|---|---|
| RC-M7 worktree | `4dcfeea3`, `4f5a5d7c` | `workspace: {type:"worktree"}` 建兄弟 worktree、`BERRY_WORKTREE_*` 注入 4 适配器、删会话 best-effort `gitWorktreeRemove`、命名对齐旧 runner（`berry-bot-<name>` / `<MMDD>-<4hex>`）；hub `tests/worktree.rs` 3 条 + runner 单测 |
| RC-M2 统一写栅栏 | `34048ba2` | `session_fence.rs`：fork/rewind/clear/会话删除/消息删除/截断共用 `queue_gate` + `(expectedEpoch, expectedLastSeq)`（409 `session_changed`），结算 checkpoints/resume prompts/native id/session_tasks；`tests/session_fence.rs` 3 条 |
| HB-L1 rescue 接线 | `0c3032b8` | `rescue.sh` 调 Rust `berry-runner run --cwd`（launchd/systemd 优先）、日志 `~/.berry-rust/logs`；hub 侧写 `/opt/berry/rescue/rescue.cmd`；临时 HOME 冒烟通过 |
| Web 样式/交互尾项 | `e7bdca73`, `9b6ede85`, `a83f6c28`, `8917eba3` | composer/menus/model picker/header/side-pane 修复与测试 |
| `relayMachineId` 表单 | `fbc8a573` | shared zod 补字段（视图 + 更新请求，空串归一 `null`）；网关卡片加「经指定机器代发」下拉与提示；四语言 + 页面 79 条测试/typecheck 绿 |
| 共享模型网关收尾 | `b42b13e2`, `42e3a733`, `ead34927`, `1affae58`, `ba12f387` | pin 固定代发、清密钥持久化、真实 `relayConnected`、上游 `stream:true` + 工具名配对 + 慢回合保活（注：跨协议入站仍整包缓冲，真增量 SSE 归 `2.2-W1-05`）、三 agent catalog 与类型修复 |

## 1. 实战复盘（12-29 ~ 01-01）→ 17 大真实弯路与 17 条「永不再犯」2.2 铁律

在 `2026-12-29 00:00` 至 `2027-01-01 02:50`（`062d07ff..a83f6c28`）短短 75 小时内，团队完成了 **415 次线性提交**（`12-29: 166` / `12-30: 124` / `12-31: 110` / `01-01: 15`，69% 触及 Rust）。高速交付的同时，最高频搅动文件精确暴露了系统的架构摩擦磁铁：`http.rs`（45 次）、`state.rs`（35 次）、`architecture.md`（33 次）、`pkg.source-hash`（31 次）、`ws_runner.rs`（28 次）、`ws.rs`（27 次）、`berry_client_wasm_bg.wasm`（27 次，累计写入 **71.1 MB** 未压缩 git blob）、`architecture-limits.json`（26 次）与 4 份 ~3K 行 Locale（各 17 次 = 68 文件次）。

### 1.1 真实踩过的 8 条大弯路（附提交链与返工账单）

| ID | 弯路名称 | 真实提交链证据 | 付出的真实代价 | 根因诊断 |
|---|---|---|---|---|
| **D-01** | **「半成品上架（Shelfware）」式分段交付** | `ToolTransport` 9 笔/22h（`237ea4e1→aa60a75c→9708f9ae→19a5bc4d→e14dd6bf`）；`epoch_cuts` 5 笔/22h（`753de52b→08e57b97`）；`ota_verify` 3 笔/10h（`9d3f010c→08e57b97`）；`berry-cli` 共打包拖 21h（`4903b8b5→4a0a5603`）；`Notice Outbox` 6 笔/28h（`542dad84→8dbfa3a7`） | 6 项核心能力返工 **25+ 提交**、潜伏 **9.5h–38h 未接主链**：热 `dsh` 首轮结束即 unlink Unix socket；`ota_verify`/`list_events_with_lineage` 写完闲置 10h；`berry-cli` 漏进发布包 21h；`/metrics` 查不存在列 `status` 吞错返 0。 | Wave 验收以「子模块 + 局部单测绿」替代「生产主入口端到端契约」，未查非测试 `dead_code` 与跨进程生命周期。 |
| **D-02** | **分层存储水合失序 7 连失血** | `753de52b`(0041 建表) → `a2280f56`(溢表) → `8dbfa3a7`(9h 后修写路径漏 rehydrate) → `ec03110d`(修 `projection_json` 恒 NULL) → `7c6d9e6d` → `339a36a5`(reconcile 跑在 rehydrate 前致线上回潮) → `b672a3a7`(4 分钟后再修 `?light=1` 5-turn 裁剪漏网) | 20h 内 `projection.rs`(17)、`session_state.rs`(13) 连爆 5 次连锁事故：P0 溢表 facet 被下次写入静默清空潜伏 **9h**，线上 `wcs1b0m0r/turn_51` 幽灵子任务两度回潮。 | 热行、溢表、checkpoint、`?light=1` 4 层各自拼装读写顺序，缺少类型层强制的唯一水合管线。 |
| **D-03** | **Hub↔Runner 控制面 17 连补丁乒乓** | 重连/派发 7 连修（`97219821→e55e568d→01e3b754`）；升级默认模式 24h 4 连翻（`60206e2d→e0978a24→a76173c4`：`idle→resume→drain→stalled`）；D7 时钟 4 连修（`c9c1e68f→3c4002fd`）；UTF-8 切片 panic（`5a5fa730→ef722d9f`） | CI 5 并发 **111/161 次双跑**、离线 prompt 70ms 后 100% 双跑、线上 resume 静默丢 **7 个中断 turn**、Hub 重启清内存钟误判 stall、中文切片 panic 致线上幽灵卡死 **11 分钟**。 | 控制面靠十余个零散内存 Map 打条件补丁而非显式 FSM；读循环缺全量 `catch_unwind`；liveness 误把下行队列当活体。 |
| **D-04** | **Model Relay & Gateway 16 连返工** | 优雅切服 3 连修；Codex 404 2 连修；Breaker 误判 429（`bd31d3d2→05692113`）；内嵌 Gateway 18h 8 连修（`116a3571` 3,855 行 → `14d84cb9→35554256→8fb8569f→638036ef`） | 429 误判成功潜伏 **18h**；Anthropic 早发 200 SSE 吞 429/5xx 15h 后重写；默认 2 MiB 砍断大 turn；`/v1/models` 漏鉴权；切服端口 `AddrInUse` 永久罢工。 | 3,855 行 4×4 网关上线时只测 mock 200 正常路径，未在首日建四象限失败契约（4xx/429/5xx 透传、大包、首字节前取消、热切端口）。 |
| **D-05** | **浏览器 Wasm 二进制入库 + 全仓粗指纹** | `a788cf79`(漏编旧包) → **[12-30 07:38 线上事故]** → `ab27d01f`(加宽指纹) → `f035ecd5/4903b8b5/756ddeff`(14–15 次零变动空刷) → `db87af0a` | `pkg.source-hash` 31 次（**48% 零字节变化空刷**）、`.wasm` 27 次写入 **71.1 MB** git blob；漏编旧包发线上 **4h 致手机 `localStorage` 写爆全员拒发**；体积失控至 4.91 MB 触发 4 轮救火。 | `deploy-web.sh` 不编 Wasm 逼使 `pkg/` 入 git；指纹锁了全仓根 `Cargo.lock` 把 14 个后端 crate 与 rustfmt 空白耦进前端发布门禁。 |
| **D-06** | **A3 机械拆巨石造 42 环 + 并行 worktree 吞提交 + UniFFI 坏死** | A3 拆巨石（`5aea96e7→6eb07ca9` 29 文件 +3211/-3095）；`plan.rs` 40m 6 连乒乓（`b7455ec3→19361061`）；吞提交（`2a80e4de→a8f18a54` -240 行 → `b42b13e2`）；迁移撞号（`3ce10953+bd31d3d2→434356d7`）；UniFFI（`756ddeff→1527ea40`） | 1h 机械拆巨石新造 **42 条 RFC-001 环**；1 行 import 40m 红 CI 6 次；`relayMachineId` 240 行合入 **12 分钟即被静默覆写消失 10.5h**；`berry-client-uniffi` 移出 workspace 2h 即因 `MachinesChanged` 编不过（`E0004`）。 | `check-architecture.sh` 只数行数不跑 RFC-001 与 `--all-targets`；并行 worktree 缺防静默回滚检查；冻结 crate 失 CI 编译哨兵。 |
| **D-07** | **权限「先放行后堵洞」、Map 三轮补帽与旧栈乱序删 23h 余震** | 权限 7 连补（`c068a1d3→6707092d→cd5b6d93→ccf8a6a5`）；Map 3 轮补帽；旧栈乱序删（`3d63cce9` 早于 `262af62f` 7.5h → `bed34ffc`）；`architecture.md` 33 次改表；Rust 1.101 clippy 4 连红 | 曾现 bot-tools token 直连宿主 PTY 与 4 适配器漏 8 宿主密钥 env；`check-pitfalls.test.ts` 坏 **10.5h**；7 笔死引用善后；`architecture.md` 成全仓第 2 冲突热点。 | 鉴权与内存靠人工黑名单而非默认拒绝类型系统；未锁死「先冻结清引用再删目录」；本地/CI 工具链漂移；Env 文档手工维护。 |
| **D-08** | **Web 滚动/Style 1.0 盲调连环返工 + `core-bridge` 漏水 + Locale 68 次双写** | `HappyThread` 8h 6 档盲调 + 44h 全删（`94c23782→c317e4c5`）；Style 1.0 25h 15 连急救（`0cc4ddf4→a83f6c28`）；`core-bridge` 53 笔修复；4 份 Locale 68 文件次 | 自造 2 起手机 800 行全挂回归；Composer 5 坑（early-return Hook 整页白屏、10s **206 次 POST `/model` 洪泛**、4 浮层被 `overflow-hidden` 全裁、unlayered CSS 破气泡）；`core-bridge` 吞 Blob 致 400 死循环。 | 瓶颈未测即上线且留旧监听；jsdom 看不见 CSS `@layer`/视口裁切且缺 `react-hooks` lint；16.4K 垫片与 4 份无 fallback 大翻译表双轨税。 |

### 1.2 消化为 Berry 2.2 的 17 条「永不再犯」工程与架构铁律（全焊机械门禁）

| 铁律 ID | 铁律内容 | 封堵弯路 | 机械化 CI / 编译 / 测试门禁 |
|---|---|---|---|
| **L-01** | **主路径接线即交付（Zero Shelfware）**：任何能力未接通真实生产入口且未通过跨边界生命周期验证，禁止标记完成或拆「先落壳后接线」提交。 | `D-01` | `cargo check --workspace --lib --bins` 强制 `-D dead_code`（禁无生产调用者的 `#[allow(dead_code)]`）；CI 新增跨边界接线集测（温态 dsh 2 轮 `BERRY_TOOL_SOCK`、OTA 拒伪签、Outbox 500→200、`selftest.sh` 验包同含 `berry` CLI）。 |
| **L-02** | **分层存储唯一水合管线**：热行、溢表、checkpoint、`?light=1` 必须经唯一类型安全路径（`RawProjectionRow → HydratedProjection`）顺序执行，编译期禁止旁路。 | `D-02` | 私有化 `row_to_projection`，强制 `load_hydrated_projection_in_tx()`；MySQL 8.4 固化全链闭环测试（`>24KiB` 溢表 → 无关事件追加零清空 → checkpoint 非 NULL → `runner_restarted` + `?light=1` 裁剪零残留）。 |
| **L-03** | **控制面显式 FSM 与持久化时钟**：重连/spool/队列/升级/stall 建模为显式 Rust `enum` FSM；跨重启计时落 DB；连接循环全量 `catch_unwind`；liveness 仅认对端活体心跳。 | `D-03` | `berry-hub` 控制面 FSM 矩阵测试穷举 `(hello, spool_drained, offline, resume, cancel, hub_restart, panic, concurrent_upgrade)`；非 ASCII panic 注入验证立即拆连零幽灵连接；无单飞锁与并发压测禁止切默认升级模式。 |
| **L-04** | **网关四象限失败契约（No Early 200 SSE）**：先获上游真实状态码再发 SSE 200（429/5xx 必透传触发熔断）；禁止无超时默认 client 与 2 MiB 默认体限；分片强制 `chunk_count+body_sha256`。 | `D-04` | `model_gateway`/`relay` 四象限契约测试（4×4 × `{200,401,429,500}` × `{>6MiB, 首字节取消, AddrInUse}`）；`check-architecture.sh` 禁业务 crate 直调 `reqwest::Client::new()` 或漏配共享 32 MiB body limit。 |
| **L-05** | **零二进制 Wasm 入库与闭环依赖指纹**：严禁 `.wasm` 常驻 git；由构建/部署按 `wasm32` 传递依赖闭环键命中内容寻址缓存自动产出，体积首日硬顶。 | `D-05` | 从 git 移除 `berry-client-wasm/pkg/` 与粗粒度 `pkg.source-hash`，改为 `build-wasm-pkg.sh` + `cargo metadata --filter-platform wasm32-unknown-unknown` 缓存键；CI 强制 `check-wasm-size.sh` + `twiggy`（`≤ 420 KiB`、单 PR 净增 `> 20 KiB` 阻断）。 |
| **L-06** | **依赖分层拆巨石与零环同体**：拆单体必须按单向依赖（`types → core → adapters`）一次拆清，禁止为凑行数机械竖切；拆分/清告警必过全目标编译与零环门禁。 | `D-06` | 将 `bun scripts/architecture/check.ts`（0 cycles）+ `cargo clippy --workspace --all-targets -- -D warnings` + `architecture-limits.json` 单调只减棘轮（1,200 预警 / 1,500 硬阻断、禁新增 `overrides`）焊死在同一脚本与 pre-commit。 |
| **L-07** | **多 Agent 防吞没与冻结 Crate 编译哨兵**：锁死本地/CI 工具链；迁移号 rebase 后统一分配；合流拦截静默删新代码；被排除/冻结 crate 保留 CI 编译哨兵。 | `D-06` | 根 `rust-toolchain.toml` 钉死精确 Rust 版本；`scripts/next-migration.sh` 分配迁移号；合流脚本检测无 `Revert` 声明却净删近 24h 新文件/字段即阻断；协议公共枚举加 `#[non_exhaustive]`，CI 必编 `berry-client-uniffi`。 |
| **L-08** | **类型层 Default-Deny 鉴权与封装有界内存**：认证边界靠独立 Axum Extractor 类型默认拒绝；子进程 spawn 默认剥离宿主密钥；`AppState` 禁止裸无界 Map。 | `D-07` | 拆 `HumanCaller / RunnerCaller / BotToolCaller / SessionToolCaller` 独立 Extractor + 全路由遍历 403 集测；4 适配器 + PTY spawn 断言 0 命中 `BERRY_*_TOKEN`/`DATABASE_URL`；`check-architecture.sh` 禁 `AppState` 新增裸 `HashMap`。 |
| **L-09** | **先冻结清引用再删目录 + 代码生成 Env 文档**：目录退役严格串行「打捞 → 0 引用 → 物理删除」；规则脚本必跑自测；Env 文档由代码注册表自动派生。 | `D-07` | `architecture.yml` 强制 `bun test scripts/check-pitfalls.test.ts` + `gen-web-parity-baseline.py --check` + 退役目录 0 引用扫描；`config_schema.rs` 经 `check-env-docs.sh --generate` 自动生成 `rust/docs/env-vars.gen.md`（忽略 `env_remove` 字面量），消灭 `architecture.md` 热点。 |
| **L-10** | **Web 单源语义 + 实机 393px 几何/Hook 门禁 + 分片 Fallback i18n**：跨端规则只留 Rust 单源；视觉/性能大改必先测并过真移动端视口检查；Locale 分片允许回落 `en`。 | `D-08` | Web CI 启用 `eslint-plugin-react-hooks` + CSS `@layer` lint；Playwright 393px 冒烟验 4 浮层不裁切、气泡不溢出、ThoughtSlider 防洪泛、HappyThread 哨兵几何；`routes-*` 0 shadowed route & Blob 契约测试；Locale 分片 + 自动格式化 pre-commit。 |
| **L-11** | **证据化闭环与账实同源**：完成必须同时有「代码提交 + 门禁实跑 + 部署/版本收据」；计划文档的基线、实测冻结值、台账、完成状态与真实提交可达；过期声明/假闭环按缺陷修复；Owner 未确认的决策不得写成已锁定。 | `D-10` | `check-architecture.sh` A4 文档链接 + 计划台账 lint（P/任务/指标计数与正文一致、`完成` 行必须含可解析提交号与门禁名、引用 commit 必须在历史中）；CI 禁止删除「未做/剩余」验收行；每次发布写台账收据。 |
| **L-12** | **交付基线单一与同源 BuildStamp**：分支/构建/部署三者同源；只从干净 tip 构建、拒 `-dirty`；hub / web / runner / CLI 的 `/health`、`/version`、`/version.json`、`runnerBuild` 必须一致；落后机器必须显式标红并触发升级。 | `D-09`, `D-17` | pre-commit + CI 校验 `main = origin/main = origin/rust-rewrite` 或明确 rebase 队列；`deploy-hub.sh`/`deploy-web.sh`/`deploy-runner.sh` 强制 BuildStamp 注入与脏树拒绝；发布后验收脚本比对 4 处 BuildStamp，不一致 exit≠0；机器列表 `runtimeBuild` 落后即标红。 |
| **L-13** | **破坏性历史操作统一写栅栏 + 锁序纪律**：delete/fork/rewind/clear/消息删截共用一把写栅栏与 `(expectedEpoch, expectedLastSeq)` 乐观锁；门内结算 checkpoints/resume prompts/native id/session_tasks/seed；禁止持锁期间调用会重入同一锁的结束回合路径；活跃回合统一拒绝或门外等待。 | `D-11` | `session_fence` 并发测试（同期望仅一个成功）、死锁超时测试（持栅栏结束 turn 必须回归红）、边状态残留断言（checkpoint/resume/native metadata/tasks 清零）、活跃 turn 409 测试。 |
| **L-14** | **契约单源 + 端到端接线 + 路由/鉴权/缓存/密钥四同步**：一个字段/开关必须贯通 Rust 类型 → schema → shared zod/严格解析 → UI/CLI/移动端 → 测试；改路由/绑定/权限/地址必须同时失效路由缓存并持久化密钥清除，不得只改一处或伪造健康为绿。 | `D-12` | `berry-schema` 生成与 TS/zod 差异校验；strict schema golden 解析（含 `relayMachineId`/三 agent 等）；UI 表单与 API 集成测试；配置变更清除 `relay_routes`/sealed key 的集成测试与“pin 离线→明确失败非假绿”测试。 |
| **L-15** | **局部修复≠任务闭环（不伪造部分完成）**：任何只修了症状/一部分路径的改动只能标 `部分` 并保留在 §4.1 台账；所有剩余门禁（如全 P0 告警入 Outbox、同事务、故障注入、真实入口）全部满足才可标 `完成`；健康/缺失/未知值不得伪造为 0/绿。 | `D-13` | 台账状态机：`未开始→部分→完成` 只能由门禁清单全绿推进；CI/评审抽查 `完成` 行逐条附件；outbox 500→200/SIGKILL/同事务故障注入 E2E；health metrics 缺项显示 null/未知不显示 0。 |
| **L-16** | **文档/部署脚本即可执行契约**：迁移文档、README、部署/救援脚本与代码同 PR 更新；路径/命令/二进制名必须指向当前栈；shell 脚本除语法检查外须有临时 HOME/假依赖干跑验证；禁止保留旧 1Panel/openresty/Bun/berry-bot 路径假装可用。 | `D-14` | `check-architecture` A4；`bash -n` 全脚本；关键脚本（rescue/backup/swap）在 selftest 的隔离 HOME/假 curl 等夹具下执行并断言退出码与日志；退役路径 0 命中扫描。 |
| **L-17** | **并行实施纪律与计划整合**：持久工作树不在 `/tmp` 留未提交改动；小步提交+私有 target；部署/门禁必须在回合内等到结束行；冻结兼容壳禁止继续扩写；单一 2.2 计划按 §0 基线 / §4.1 台账 / §6 决策 / §7 范围外整合，计数与引用随改随校，不堆积重复账。 | `D-15`, `D-16` | 工作树位于持久目录且 `git status` 干净开/收；CI 计划 lint（§4.4）校验标题计数、任务/指标数量、链接与台账提交；合流检查拒绝未声明删除与 compat 目录净增。 |

### 1.3 2027-01-01 日间踩坑复盘（02:50 之后 · 实施期新增）

| ID | 弯路/事故 | 现场证据 | 根因 | 对应铁律 |
|---|---|---|---|---|
| **D-09** | **分支分叉 + 生产部署漂移** | 本地 `rust-rewrite=f5c50c37` 与 `origin/main=0c3032b8` 分叉（web 提交未推、hub 4 提交未进本地主线）；生产 Hub 仍是 `08e57b97`/随后 `a83f6c28`，缺 RC-M7/RC-M2/HB-L1；两台 Runner 各自旧构建；修复靠 `8917eba3`/`fbc8a573` 合并 + `deploy-hub.sh`/`deploy-runner.sh` 到 `fbc8a573` | 无强制的“主线同步→干净 tip 构建→同源 BuildStamp→落后机器告警”闭环；并行会话各自引用本地分支 | L-12 |
| **D-10** | **账实不符 / 假闭环 / 过期总账** | 2.1 宣称闭环项实测部分完成（3 reducer、core-bridge 仍在、W5-6 冷却/全 P0 绕 Outbox、`?token=` 仍收）；2.0 总账「W5-6 未开始 / 旧栈仍在 / Track 3-B 未启动 / Pi bridge 未做」均已过期；2.2 草稿把未确认的 Owner 决策写成“已锁定”；文档计数一度出现「十大支柱」但实际 P1–P11 | 完成只看状态文字不看 commit+门禁+收据；计划没有基线/台账/账实修订/未决标记；多份账互相抄写 | L-11 / L-15 |
| **D-11** | **破坏性写栅栏的死锁与边状态** | 统一写栅栏（`34048ba2`）落地时发现：持 `queue_gate` 调用 `abandon_active_turn` → `end_turns` → `dispatch_next_queued` 再次申请 `queue_gate` 造成挂死；边状态（`session_checkpoints`/`runner_resume_prompts`/`native_session_id`/active `session_tasks`/`seedHistory`）若不随删/截/回退结算会污染下轮 | 全局锁策略没有锁序表；破坏性操作副作用分散在路由级补丁 | L-13 |
| **D-12** | **契约漂移：字段静默丢失 / 旧命名 / 三端 schema 不同步** | `SessionWorkspace` 漏 `rename_all_fields` 致 `nameHint` 反序列化为 None；worktree 命名 `wt-<hex>` 对不上旧契约 `berry-bot-<name>`/`<MMDD>-<4hex>`；`relayMachineId` 在 Rust 已加但 shared zod strict 缺字段被剥离、Web 无表单，`a8f18a54` 还曾覆盖整文件丢失；三 agent catalog 与健康视图假绿随后逐条修（`fbc8a573`/`1affae58`/`42e3a733`/`ba12f387`） | 没有单一类型源到各端的契约校验与字段级 golden；只改单端/单层 | L-14 |
| **D-13** | **局部修复被当闭环 / 假绿告警** | Outbox 只修冷却（`7626d0ea`）+`SKIP LOCKED`（`31acd367`）+两条告警迁 Outbox（`88677575`），其余 P0 告警仍走 256 槽 mpsc、`agent.notify` REST/MCP 仍 legacy；`relayMachineId` 只在一处生效、清 key 只清内存、健康视图假绿；Hub host alert 因 ServerChan 额度耗尽全丢（后 `bceee92e` 补通道） | 只验证单一症状不验证整条契约；告警/健康路径无失败注入；完成定义缺少全门禁清单 | L-15 |
| **D-14** | **部署/救援脚本与文档仍写旧栈路径** | rescue 文档/脚本残留 1Panel/openresty/`hapi.supertoken.lol`/`berry-bot runner start`/`.berry-bot/logs`，与 Rust stack（`/opt/berry/rescue`、`berry-runner run`、`~/.berry-rust/logs`）不符；旧 2.0 总账/计划声明未随实现更新 | 文档/脚本不算交付物、无真实执行烟测；迁移只改代码 | L-16 / L-11 |
| **D-15** | **临时工作树丢未提交改动 + 长任务随回合被杀** | `/tmp/berry-wt-wt` 被清理丢失未提交的 worktree 改动，被迫在持久 `/Users/.../berry-wt-105wt` 重做；后台长任务/部署在回合结束后被终止，须回合内跑到结束行并读结果 | 用 `/tmp` 放持久工作；未先 commit 再长跑；对后台任务生命周期误判 | L-17 |
| **D-16** | **兼容壳回潮 / 计划膨胀不整合** | Android 侧出现 5,953 LOC `compat` 兼容路由，被红队 `FIX-02` 立即冻结（只许删不许扩）；2.2 文档一天内增补 P8–P11 / W0-10/W1-07/W1-08/W2-07 / §8 后，标题“十大支柱（P1–P10）”“三轮复盘”“20 项指标”与实际不符，需人工发现 | 旧套路“先留兼容壳再换核”回潮；新增内容只追加不回扫结构/计数/引用 | L-17 / L-14 |
| **D-17** | **版本号/构建身份不可观测，反复部署却看不见变化** | 全端写死 `0.2.87`、无构建号/构建日期/短 SHA；`/version.json` 缺失或返回 SPA HTML；Web 无更新感知，部署多次版本号仍不变（P9 / `2.2-W0-10` 因此立项） | 版本只在编译期常量/手写 package.json，三端独立发布无同源 BuildStamp；缺部署后一致性校验 | L-12 |

---

## 2. 七大域法证核查关键发现摘要（精确落点）

### 域 1 · 协议、领域 Reducer 与浏览器 Wasm
- **实测基线**：`berry_client_wasm_bg.wasm` 原始 `2,059,938 B` / gzip-9 `566,508 B`（553.2 KiB，超 480 KiB 目标 73.2 KiB）；`berry-protocol` `16,691 LOC`（326 struct / 30 enum）；`berry-domain` `5,325 LOC`；`berry-client-core` `10,157 LOC`。
- **关键 P0/P1 隐患**：
  - `D1-G1`：`BerryEventPayload` 内嵌标签引发 `serde::__private::de::content` `428,206 B`（19.1%，1,021 函数）+ `StrRead` `449,821 B`（20.1%）+ `berry-domain/src/notice.rs:1221` 残留 `serde_json::from_value` `17,622 B` → 单 serde 反序列化即占全部代码 40.0%。
  - `D1-G2`：3 套平行 Reducer 实测 6 处分叉（`Notice` 过滤/折叠/封顶、`ErrorResolved Some("")`、`SessionConfigChanged` model 回填、客户端活集合无界、`status_summary` Idle vs Terminal、`SessionStatusState` 10 Map 双份存储）。
  - `D1-G3`：`BrowserLocalStorage`（`berry-client-wasm/src/storage.rs:48,155`）在 vtable 中保留已废弃的 `ClientState` serde（`SessionState` visitor 占 18.9 KB）；Wasm 编译进 `BerryEvent::serialize/clone`（55.3 KB）、`NoticeState::apply_event`（71.9 KB，全二进制最大单函数）与单线程 `tokio/futures`（68.3 KB）。
  - `D1-G4/G5`：478/508（94.1%）`Option` 缺 `skip_serializing_if`；`BerryEventPayload::affects_transcript()`（`event.rs:1006`）与 `CONTENT_EVENT_TYPES`（`event_class.rs:11`）直接矛盾；`HubHello/HubWelcome` 能力字段为无类型 `Value`；`schemars`/`sha2` 无条件参与 Wasm 编译。

### 域 2 · 中枢后端、安全并发与 MySQL 存储
- **实测基线**：`berry-hub/src` 78 文件 `53,417 LOC`，`berry-store/src` 36 文件 `16,381 LOC`；**6 个生产文件已突破 A3 1,500 行上限**（`relay.rs` 2,753、`notify.rs` 2,389、`model_catalog/plan.rs` 1,931、`projection.rs` 1,608、`ws_runner.rs` 1,520、`state.rs` 1,509），另 5 个在 1,411–1,498 行边缘。
- **关键 P0/P1 隐患**：
  - `D2-G1`：共享 `BERRY_RUNNER_TOKEN` + `runner.hello` 跨租户抢占（`ws_runner.rs:767-776`）、`handle_command_receipt` 无归属校验（`ws_runner_state.rs:169`）、旧 HS256 JWT 无条件升 Admin（`auth.rs:489`）、`?token=` 查询串仍在。
  - `D2-G2`：`fork.rs` 仍 100% 物理复制 `session_events` + 循环逐行写 `messages`/`message_search`；`checkpoints.rs:307` 在 `copied_prefix != 0` 时停走、`events.rs:579` 仅在 `after.is_none()` 走血缘读；8 条读路径、`prune_old_data` 与 `delete_session_in_tx` 均无视 `session_epoch_cuts`。
  - `D2-G3`：单次脏批触发 27 列 UPSERT + 6 次无条件 blob UPSERT/DELETE；**线上数据 Bug**：`session_status_summaries`（`session_state.rs:828-866`）未回填 `session_state_blobs`，超过 16 KiB 溢表的会话列表状态为空；每 `TurnEnded` 全量重序列化 `session_checkpoints.projection_json`；`MessageSettled` 在事务外二次写 `messages`/`message_search`。
  - `D2-G4`：**P0 丢通知 Bug**：`notice_planner.rs:509-589` 先记冷却再发送，致重试全部被冷却吞掉并误标 `sent`；7 类 P0 告警（权限/提问/回合失败/卡死）绕过 Outbox；无 `FOR UPDATE SKIP LOCKED`。
  - `D2-G5/G6`：单一全局 `queue_gate` 锁住 28 处跨会话 DB I/O；`session_namespaces`/`turn_prompt_at` 无界增长、6 个 Map `>=4096` 悬崖清空；`ws_client.rs:526` 对每订阅者每条实时帧全量 `serde_json::from_str` 重解析。

### 域 3 · Runner、四端适配器、CLI-First 与 Plugin SPI
- **实测基线**：`berry-runner/src` `69,058 LOC`（29 文件 ≥ 1,000 LOC，最大 `adapters/acp/mod.rs` 2,552、`turn.rs` 2,064、`dsh_bridges.rs` 2,018）；4 家 Adapter 共 `20,004 LOC`；`berry-mcp` `786 LOC`（20 工具）；`berry-cli` `774 LOC`；`berry-plugin` `1,157 LOC`。
- **关键 P0/P1 隐患**：
  - `D3-G1`：6 个旧 MCP 文件（`4,616 LOC`）与明文 `BERRY_SESSION_TOKEN` 仍在 4 家 Adapter 现役；`local/display_image` 未上传 `/api/v1/files` 或发 `tool.image`；Hub `mcp_http` 缺 `bot_task` 与 `spawn_peer` 首消息派发；0 个 Adapter 注入 `berry` CLI 使用引导。
  - `D3-G2`：OTA Ed25519 验签在 Hub（`runner_builds.rs:263`）与 CI（`rust-release.yml`）均未产出签名头，默认 `BERRY_OTA_REQUIRE_SIGNATURE=0`；`upgrade.rs:486` 只换 `berry-runner` 不换同目录 `berry` CLI。
  - `D3-G3/G4/G5`：`berry-plugin` 仅被 `berry-cli` 用于离线校验，Hub/Runner 0 依赖；Windows 下 `ToolTransport`/OTA/PGID/`host_health` 全桩且发布矩阵缺 `windows-x64` & `linux-arm64`；**温态 ACP Bug**：`WarmProcess._tool_transport`（`adapters/acp/runtime.rs:581`）冻结 `turn_id` 为第 1 轮，致第 2+ 轮 `berry ask` 归因错位。

### 域 4 · 分布式模型网关与中继平面
- **实测基线**：核心 `16,982 LOC`（Hub `10,813` + Runner `6,169`）。
- **关键 P0/P1 隐患**：
  - `D4-01`：`/ws/v1/runner-relay` 未接线，全部中继流量走 `/ws/v1/runner` 并经 `biased;` 饿死控制帧与心跳。
  - `D4-02/03`：`model_gateway`（`requests.rs:547,615,817`、`server.rs:410,457,761`）对 12 组跨协议转换全部硬编码 `stream:false` 整包缓冲（TTFT 10–180s）、仅发 1 次 t=0 Anthropic ping、配置不支持热载；IR（`ir.rs:36-74`）无 `Image` 变体（图片退化为 `"[image]"`）、无 `Thinking.signature`（硬编码 `""`）、无 `ToolResult.tool_name`（Gemini 误传 `tool_use_id`）。
  - `D4-04/05/06`：`hub.relay_req_chunk` 分片失败仅打日志后静默发出**空 POST**，且 `req_chunks` 无 TTL/清理（单次可漏 32 MiB）；`budget.rs` 无在途预占且每请求查库；`RelayBreaker` 熔断无备源切换；`model_keys.rs` 单静态密钥无 `kid`/AAD/轮换且派生 `Debug`、明文未 `Zeroizing`。

### 域 5 · Web 前端、`core-bridge` 绞杀与包体
- **实测基线**：`web/src` 生产代码 `187,550 LOC`；`core-bridge` 36 生产文件 `16,364 LOC` + **170 条静态 Legacy RouteDef**（143 在 `routes-*.ts` + 27 条 P0 在 `facadeRoutes.ts`）；外部 TS 影子状态 `23,668 LOC`（`message-window-*` 4,988、`useSSE` 2,659、`chat/` 7,101、`outbox/send` 2,962、`api/client*` 5,958）；产物 `index-*.js` `1,097 KB`、`SessionChat-*.js` `795 KB`、`vendor-voice` `488 KB`。
- **关键 P0/P1 隐患**：
  - `W5-01/02/03`：`agentUpdate.ts:3` 静态 import `coreRunnerReleaseVersion` 拖入全部 `core-bridge`（~220 KB）与 `@berry/protocol` 顶层 Zod v4（~292 KB）进入口块；每条实时帧穿越 4 层冗余投影；`web-parity-baseline.md` 漏计 `facadeRoutes.ts` 27 条 P0 路由。
  - `W5-04/05/06`：38 个废弃 Voice/Dictation/Passkey 文件（`6,146 LOC`）+ 3 个死依赖（`@elevenlabs/*`、`@simplewebauthn/browser`）仍打包输出 `488 KB` `vendor-voice` 块；13 个非语言包生产文件卡在 `1,300–1,498 LOC`（机械横切规避 A3）。

### 域 6 · 移动端（Android/iOS）、UniFFI、原生推送与 `shared/` 退役
- **实测基线**：`android/` `392,181 LOC`、`ios/` `87,129 LOC`（UniFFI 采用率 0%）；冻结原型 `android-next/` `3,590 LOC`、`ios-next/` `3,365 LOC`；`shared/` 250 文件 `58.9K LOC`（被 Web 244 生产文件 / 26 子路径 + Android `toolSemantics.v1.json` + Android/iOS 黄金夹具强耦合）；`berry-client-uniffi` `1,184 LOC`（40 函数 vs core 73 + wasm 50）。
- **关键 P0/P1 隐患**：
  - `D6-01/02`：`rust/Cargo.toml:21` 排除 `berry-client-uniffi` 且因 `ClientNotification::MachinesChanged` 编译报错 `E0004`；未暴露 `SqliteStorage`（杀进程丢游标与 Outbox）、缺 ~33 核心方法与 22 `berry-domain` 辅助、同步 getter 用 `thread::park` 阻塞主线程；`OutboxEntry` 丢弃附件且缺删清接口。
  - `D6-03`：`push.rs`（1,411 LOC）100% 为 Web Push VAPID；`devices` 表只写不读且缺 `push_key`/`namespace` 列，0 APNs/FCM/E2E 发送器。

### 域 7 · 可观测性、CI/CD、供应链与生产 DR
- **实测基线**：12 个 Workflow；`rust-check.yml` 单一串行 45m Rust 任务 + `mysql:8.0`（生产与演练均为 `mysql:8.4`）；`/metrics` 仅含 15 gauge + 1 counter + HTTP 路由直方图；`nightly-backup.sh` 仅同机明文备份。
- **关键 P0/P1 隐患**：
  - `D7-G1/G2`：Ed25519 签名与 HTTP 206 在 CI/Hub 均未接通；异地备份 RPO=∞；`berry-rust-sla/restore-drill.service` 的 `OnFailure=berry-rust-alert.service` 静默吞掉故障；`restore-drill.service:8` 漏 `--hub-bin`。
  - `D7-G3/G4/G5`：`runner_builds.rs` 缺每机升级锁致自动推送与显式 API 竞态 409；无 SQL/ingest/RPC/relay 直方图与 JSON/OTLP 日志，`hub-sla.py` 不采 `/metrics`；缺 `rust-toolchain.toml`、`nextest.toml`、`bun audit`、Vite 体积门禁、`twiggy` 门禁，A7 正则漏 3 段 Action（`gradle/actions/setup-gradle`）；`rust/deploy/rescue/rescue.sh` 仍调用旧 `berry-bot runner start`。

---

### 2.1 2.1「已闭环」项的账实修订（2.1 → 2.2 责任迁移）

> 2.1 文档/旧总账中以下项曾写「已闭环」，在 `db87af0a` 法证实测为**部分完成或未发生**。不另开新任务：逐条转入既有 2.2 任务，2.2 验收以本表为准。

| 2.1 曾记「已闭环」 | 实测（`db87af0a` 基线） | 转入 2.2 任务 | 截至 2027-01-01 08:30 |
|---|---|---|---|
| 唯一 reducer（W1-01/02） | 3 套 reducer，6 处分叉；`berry-domain::fold_delta` 38/78 且无生产调用；无 `event-ser` 类 feature | `2.2-W1-01` | 未开工 |
| Wasm ≤ 480 KiB | gzip-9 566,508 B（553.2 KiB），门禁已放宽到 570 KiB | `2.2-W1-02` | 未开工（另有 `2.2-W0-07` 去 git 二进制） |
| Web Parity 100% / `core-bridge` 退场（W2-04） | `core-bridge` 16.4K LOC、170 RouteDef（另 27 条在 `facadeRoutes.ts`）；TS 影子状态 23.7K LOC；`vendor-voice` 488 KB | `2.2-W0-05` + `W2-03` + `W3-02` | 仅零散 UI 修复，绞杀未开工 |
| P3 删叉退零复制 `epoch_cuts` | fork/rewind 仍 `replay_events` 全量物理复制；读血缘只覆盖首次 replay | `2.2-W1-03` | 统一写栅栏已落（`34048ba2`），零复制未开工 |
| W5-6 通知管线 | outbox 不在事件同事务；7 类 P0 告警走内存 mpsc；冷却顺序缺陷 | `2.2-W0-01` | **部分**：冷却顺序与 SKIP LOCKED 已修（见 §4.1） |
| P0 缺陷群（auth/relay/MCP/OTA/uniffi） | `?token=` 仍接受；旧 HS256 JWT 默认变 Admin；`/ws/v1/runner-relay` 仍绑同一 handler；旧 MCP 胶水 4,616 LOC + `BERRY_SESSION_TOKEN` 5 文件；`berry-client-uniffi` 被 workspace 排除 | `2.2-W0-02` / `W0-03` / `W0-06` / `W2-02` / `W3-01` | UniFFI 恢复已部分落（`21402a2c`，见 §4.1），其余未开工 |

## 3. Berry 2.2 十二大架构支柱（P1–P12）

### P1 · 零静默失效与零信任多租户底座
- **目标设计**：
  1. **可靠 Outbox 单轨通知**：将冷却写入移至 `DeliveryResult::Sent` 之后（按 `notice_id` 豁免重试）；在 `append_events_in_tx` 同事务落库 `notice_outbox`；将全部 7 类 P0 告警（权限/提问/回合失败/卡死等）迁入 Outbox 并删除易失 256 槽 mpsc；消费端升级 `SELECT ... FOR UPDATE SKIP LOCKED` + 按 sink 有界并发。
  2. **零信任多租户鉴权**：以 MySQL 哈希存储的 per-machine 凭据（不可变绑定 `machine_id + namespace`，单机可吊销）替换全局静态 `BERRY_RUNNER_TOKEN`；`runner.hello` 冲突拒连 403、`handle_command_receipt` 校验机器归属；废弃旧 HS256 JWT Admin 提权与 `?token=` 查询串；引入 DB RBAC（`admin/owner/editor/viewer` + 审计 `user_id` + 令牌吊销表）。
  3. **真实可恢复 DR 与精准告警**：`nightly-backup.sh` 接入 `age`/KMS 加密 + 异地对象存储/异机同步（RPO ≤ 24h）；新增 `berry-rust-alert-unit@.service` 精准上报失败 unit 名与日志尾；`restore-drill.service` 补 `--hub-bin` 验证真实 `/health 200`；`rescue.sh` 切换至 `berry-runner` 平台服务重启并纳入 `selftest.sh`。
- **硬指标**：故障注入下通知重试存活率 **100%**；跨租户伪造/提权/旧查询串 **0 通行**；异地加密备份 RPO **≤ 24h**；周度 DR 含 Hub 启服验证 **100% 绿**。
- **明确非目标**：不引入外部消息中间件（Kafka/RabbitMQ），继续用 MySQL InnoDB 事务表保证单栈极简。

### P2 · 唯一状态机（`berry-domain` 78/78）与 Wasm `≤ 420 KiB`
- **目标设计**：
  1. **3 → 1 唯一确定性 Reducer**：将 `SessionProjection` 与 78/78 变体 `apply_event` 升格进零 I/O `berry-domain`；统一 10+ 对重复 DTO；`berry-store` 仅做 SQL 持久化/封顶包装，`berry-client-core` 仅叠客户端时间线与乐观发送并直接从单一投影推导 `SessionStatus`（删除 `SessionStatusState` 双份 Map）；修正 `affects_transcript()` 统一委派 `is_content_event()`。
  2. **浏览器 Wasm 深度瘦身（553.2 → ≤ 420 KiB gzip-9）**：
     - 手写 `BerryEventPayload` 两阶段 `RawValue` type-tag 分发（**直接清零 428 KB `ContentDeserializer`**，wire 格式 100% 不变）；
     - 清除 `notice.rs:1221` `serde_json::from_value`（-17.6 KB）及 `BrowserLocalStorage` 死 `ClientState` vtable serde（-19+ KB）；
     - feature-gate `event-ser`（Wasm 关闭 `BerryEvent: Serialize`，传 `Arc<BerryEvent>`，-55.3 KB）、`schema`（`schemars`）、`event-id`（`sha2`/`hex`）；表驱动瘦身 `NoticeState::apply_event`（71.9 KB → ≤ 15 KB）；`wasm32` 去 `tokio/futures` 改轻量单线程原语（-68.3 KB）。
  3. **Wire 载荷降噪与强类型握手**：全量补齐 478 处 `skip_serializing_if = "Option::is_none"`（最小 `MessageDelta` `636 B → ≤ 300 B`）；`HubHello/HubWelcome` 能力与限额全部强类型化；`berry-protocol.schema.json` 共享 `$defs` 体积 `< 400 KiB`。
  4. **厚 Rust Core 双层切片 + 6 大跨端 Presenter + 增量 Patch（Web/Android/iOS 极致变薄）**：
     - **双层切片防 Wasm 膨胀**：`berry-client-kernel`（Web Wasm + Mobile UniFFI 共用，零 `tokio`/`reqwest`/`ContentDeserializer`）承接全部纯呈现模型；`berry-client-native`（仅 Android/iOS UniFFI + CLI，不进 Wasm）承接 `SqliteStorage`、`reqwest`、`berry-push-v1` E2E 解密、PTY `/ws/v1/terminal` 与多线程 `tokio`。
     - **6 大业务 Presenter 统一收口至 Rust**：① `TimelineRenderModel`（`toolGroup` 折叠、连续 thinking/tool 合并、子代理/工作流嵌套卡片、稳定 `rowKey`/`rowHash` 与窗口去重）；② `SidebarViewModel`（置顶/归档/分组/未读/注意力优先级/搜索高亮）；③ `ComposerCapabilityModel`（9 种 Agent model/effort/mode/reasoning 联动与 Context Window 预算格式化）；④ `InteractionPresenter`（权限/提问/计划卡摘要、ACP `optionId` 匹配与 allow-always 推导）；⑤ `Drafts & Outbox`（草稿、排队对账、附件与退避重试）；⑥ `PushDecoder`（`berry-push-v1` E2E 解密 + DeepLink 路由）。
     - **增量 Patch 过边界**：实时帧只跨 Wasm/UniFFI 传 `TimelinePatch { upsertItems, removeKeys, headSeq }`（单次流式增量只传 1 条变动卡片），严禁每次事件整树序列化。
     - **5 条端侧物理红线（严禁塞进 Rust）**：60–120fps 滚动/手势/IME 光标输入态；重型渲染引擎（`shiki`/`katex`/`mermaid`/`xterm.js`）；OS 原生服务（FCM/APNs/Keychain/Service Worker/文件选择器）；i18n 多语言字典（Rust 只吐 `code + params`）；React/Compose/SwiftUI 视觉组件。
- **硬指标**：Store / Client-Core / Wasm 78 事件交叉回放 **0 差异**；两阶段 Wasm 单口径：**`W1-02` 裸核 `≤ 420 KiB`** → **`W1-07` 含 6 大 Presenter 终态 `≤ 450 KiB` gzip-9**（单 Presenter PR 净增 `≤ 15 KiB`，CI `twiggy` 确认 `ContentDeserializer = 0 B`）；最小 `MessageDelta` **`≤ 300 B`**；`TimelinePatch` 拆分 `AppendText`（16–32ms 合并）+ `UpsertItem` 杜绝 `O(N²)` 拷贝，UniFFI 热路径用强类型 `uniffi::Record` + `ArcSwap` 清零 `block_on`/`thread::park`。
- **明确非目标**：不引入二进制协议（Protobuf/FlatBuffers）破坏 HTTP/WS 调试可读性；不把高频滚动/IME/代码高亮/i18n 字典塞进 Rust Core。

### P3 · 真零复制 `epoch_cuts`、4x 写放大止血与分段锁高并发中枢
- **目标设计**：
  1. **真零复制 Fork / Rewind**：引入统一 `LineageResolver`（逻辑复合游标）打通全部 8 条事件读路径 + 分页 `after=Some`；子会话 `session_state` 直接从父 checkpoint O(Δ) 初始化；消息与搜索索引改血缘感知或异步派生；`delete_session_in_tx` 与 `prune_old_data` 实施 `session_epoch_cuts` 引用计数 GC，彻底删除 `fork.rs::replay_events` 物理复制。
  2. **止血 4x 写放大与修复溢表 Bug**：`SessionStateProjection` 增 per-facet 脏位掩码，仅更新变更列/溢表（7 条 SQL → 1–2 条），并将 `session_status_summaries` 关键摘要计数内联常驻 `session_state` 彻底修复溢表空状态 Bug；`session_checkpoints` 剥离 200 条 tool 与溢表载荷改低频异步落盘；`MessageSettled` 投影迁入 `append_events_in_tx` 单事务。
  3. **高并发中枢与 A3 巨石清零**：以 64-stripe `per-session` 分段锁取代全局 `queue_gate`；所有 `>=4096` 悬崖清空 Map 与无界 Map 切换为有界 LRU/TTL（`moka`/`lru`）；`ws_client` 改 `Arc<BroadcastFrame { epoch, seq, json: Arc<str> }>` 实现 **0 次广播 JSON 重解析**；按高内聚边界拆分全部 6 个超 1,500 行生产文件并将 CI 硬红线钉死在 `≤ 1,500 LOC`。
- **硬指标**：50K 事件会话 Fork/Rewind 写行数 **≤ 5 行、p99 < 50 ms**；单事件批 SQL 数 **降 ≥ 70%**；无关联会话并发阻塞 **0 ms**；生产 `.rs` 文件 **0 个 > 1,500 LOC**。
- **明确非目标**：不分库分表、不引入 Redis 缓存层，充分发挥单 MySQL 8.4 InnoDB 事务与内存 LRU 极限。

### P4 · 物理隔离 `/ws/v1/runner-relay`、4×4 真流式无损模型网关与密钥环轮换
- **目标设计**：
  1. **控制面 / 数据面物理双轨**：拆分 `/ws/v1/runner-relay` 至独立 `state.relay_conns` 注册表，Runner 建立独立并行中继 WS；控制通道反转 `biased;` 为加权公平调度保证 `hub.ping`/取消/ACK 永远优先；入站 `ws_runner` 解耦非顺序帧（`relay`/`terminal`/`heartbeat`/RPC）免受 `append_events` 队头阻塞。
  2. **完整性分片协议**：`RunnerRelayOpenParams` 显式携带 `chunk_count + body_sha256`，缺片/校验失败直接拒返 502（根绝静默空 POST）；客户端断连自动发 `hub.relay_abort`，`req_chunks` 强制 30s TTL 与 64 MiB 总上限。
  3. **4×4 真流式无损 `model_gateway`**：全部 16 组（Anthropic / OpenAI Chat / Responses / Gemini）切换真增量上游流式（`stream:true` + 15s 周期保活 + `ArcSwap` 配置热载）；扩展 IR 支持 `Part::Image`、`Thinking.signature/redacted_thinking`、`ToolResult.tool_name` 及完整生成参数（`tool_choice`/`stop`/`top_p`/`reasoning_effort`/`cache_control`）。
  4. **预算预占、备源切换与密钥环**：引入 `InFlightBudgetLedger` 内存预占防并发超支 + 本地缓存预算规则免每请求查库；`RelayBreaker` 熔断时按目录优先级自动故障转移备源；`model_keys.rs` 升级 `v1||kid||nonce||ct||tag` + `source_id` AAD 绑定 + 多版本解密密钥环 + `/keys/rotate` 在线重加密 + `Zeroizing` 与手动脱敏 `Debug`。
- **硬指标**：跨协议流式 TTFT **`≤ 500 ms`**（原 10–180s）；4×4 无损 Golden Codec **16/16 PASS**；并发突刺硬预算超支 **0 次**；密钥在线轮换 **0 中断**。
- **明确非目标**：不自建模型计费账单平台（仅做微美元限额与审计聚合）。

### P5 · 彻底 CLI-First（清空旧 MCP）、全链 Ed25519 协同 OTA 与 Plugin/Windows 运行时
- **目标设计**：
  1. **单一工具真源与 100% 清除旧 MCP**：`berry-mcp` 重构为 `berry-tools`（22+ 工具单一 Schema 真源，含 `bot_task`、`local/ping`）；补齐 Hub `mcp_http` 完整写能力与 `spawn_peer` 首消息派发、补齐 `local/display_image` 文件上传 + `tool.image` 事件、修复温态 ACP `ToolTransportConfig.turn_id` 为 `Arc<Mutex<String>>`；4 家 Adapter 统一注入 `berry` CLI 系统引导后，**物理删除 6 个旧 MCP 文件（4,616 LOC）与全部明文 `BERRY_SESSION_TOKEN`**。
  2. **端到端 Ed25519 签名 + 协同 OTA**：`rust-release.yml` 扩展 4 架构（`linux-x64`/`linux-arm64`/`darwin-arm64`/`windows-x64`）并接入 CI Secret 离线 Ed25519 签名输出签名清单与 `tar.zst` 协同包（同捆 `berry-runner` + `berry` CLI）；Hub `runner_builds.rs` 存储并下发 `X-Berry-Ota-Manifest` + HTTP `206 Partial Content` + 每机原子升级锁（消除 409 竞态）；Runner 默认开启 `BERRY_OTA_REQUIRE_SIGNATURE=1` 原子双换装与双回滚。
  3. **Plugin 与 Windows 正式运行**：将 `berry-plugin` 接入 `berry-hub`（Tier 2 Signed Webhook）与 `berry-runner`（Tier 1 隔离 Stdio 进程插件 + 5 层 RFC 7396 Overlay + 工作区防提权）；补齐 Windows Named Pipe `ToolTransport`、Job Object 进程树强杀、Windows OTA 换装与 `host_health`。
- **硬指标**：`berry-runner/src` 残留 `BERRY_SESSION_TOKEN` **= 0**、旧 MCP 胶水 **= 0 LOC**；OTA 签名 + 206 + 双二进制原子换装 CI 全绿；4 架构发布全绿。
- **明确非目标**：不开发第三方插件商店 UI，插件管理以声明式 TOML/JSON + `berry plugin` CLI 为主。

### P6 · Web `core-bridge` 清零与极薄 React 呈现壳（非 UI `105K → 5–8K LOC` · `index-*.js ≤ 350 KB`）
- **目标设计**：
  1. **Wave 0 零风险快赢**：物理删除 38 个死 Voice/Dictation/Passkey 文件（6,146 LOC）及 `@elevenlabs/*`、`@simplewebauthn/browser`（**立减 `488 KB` `vendor-voice` 块**）；斩断 `agentUpdate.ts:3` 对 `facade` 的静态导入与入口层 Zod v4 拖曳（`index-*.js` 先砍半）。
  2. **4 阶段按域绞杀 170 条 Legacy RouteDef**：补全 `web-parity-baseline`（纳入 `facadeRoutes.ts` 27 条 P0），由 `berry-protocol` 生成零 Zod 运行时负担的轻量 TS 契约；按「Stage 1 78 条 CRUD → Stage 2 37 条核心读 → Stage 3 38 条会话操作 → Stage 4 切 `BerryClientWasm` 轻 selector 直读 `SessionView`」依次物理删除 `web/src/core-bridge` 全部文件、`routes-*.ts`、`events*.ts`、`projections*.ts`、`useSSE.ts` 与 `message-window-store`/`reducerTimeline` 等 23.7K LOC TS 影子状态，只留 **`≤ 2,000 LOC` 无业务逻辑的原生 v1 呈现薄壳**（所有状态/协议/请求/持久化在 Rust/Wasm）。
  3. **直消费 Rust Presenter 彻底压薄 `chat/`、`hooks/` 与 `lib/`**：Web 时间线直接订阅 `TimelinePatch` 渲染 `RenderItem[]`，侧栏/模型选择器/权限与提问卡直接绑定 Rust Presenter 输出，整体非 UI 代码从现 `~105K LOC` 压降至 **`~5–8K LOC`**（仅留 React 绑定、滚动/IME 交互与 IndexedDB 极薄适配器）。
  4. **Bundle 与可观测门禁**：拆分 `SessionChat` 与 13 个贴 1,500 行边界的组件，清理语言包死 key（-30%）；CI 增加 `bun audit` + Vite 分块体积硬阻断。
- **硬指标**：`web/src/core-bridge` **0 文件 / 0 LOC / 0 Legacy RouteDef**；旧 TS 影子状态 **0 LOC**；Web 全部非 UI 逻辑层压降至 **`~5–8K LOC`**（原 `~105K LOC`，消减 `~90%`）；`index-*.js ≤ 350 KB` raw（`≤ 110 KiB` gz）；`SessionChat ≤ 350 KB` raw；`vendor-voice = 0 KB`。
- **明确非目标**：不重写 React UI 视觉层，只换数据与传输底盘。
- **布局原理子计划**：Web 工作台/会话的拓扑、路由、滚动、Tab 生命周期、终端保活与 ZCode 对齐见 **§8**（P6 子计划，独立 P0–P2 / W0–W5 路线，不占 §4 的 30 项任务号）。

### P7 · 移动端极薄壳换核（UniFFI + Rust Presenter）、原生推送与 `shared/` 退役
- **目标设计**：
  1. **UniFFI 回归主干与能力 100% 对齐**：恢复 `berry-client-uniffi` 进 `rust/Cargo.toml` 默认 CI 校验（修 `MachinesChanged` E0004、解决 Kotlin 2.x 异常签名）；暴露 `SqliteStorage`、`load/save_persisted_state`、33 个缺失核心方法、22 个 `berry-domain` 辅助、Outbox 附件与删除、stream-ticket、`/ws/v1/terminal` PTY；用无锁快照读替代 `thread::park` 阻塞调用；CI 自动运行 `kotlinc`/`swiftc` 绑定编译检查。
  2. **直消费 Rust 6 大 Presenter + `PushDecoder`**：Android 废弃 `core/protocol`（26.8K）+ `core/data`（23.2K）+ App 层重复 ViewModel 投影（~35K），非 UI 压降至 **`~5–10K LOC`**；iOS 同步压降至 **`~4–6K LOC`**；Compose/SwiftUI 直接渲染 Rust `RenderItem[]` 与 `TimelinePatch`，推送密文直接调 UniFFI `PushDecoder` 解密。
  3. **Hub 原生推送平面**：迁移 `devices` 表增 `push_key`、`namespace`、`platform`、`device_id` 列；在 `notice_planner.rs` 增 `native_push` 通道实现 APNs HTTP/2 + FCM v1（含经海外 Runner 中继穿透 GFW 的可选出口）+ `berry-push-v1` E2E 载荷加密，复用现有 `POST /api/v1/devices` 契约。
  4. **抽离 `contracts/` → 换核 → 物理退役 `shared/`**：将 `toolSemantics.v1.json`、`fixtures/`、`tokens/`、`icons/` 抽至纯静态、无 TS 源码的 `contracts/`，完成 Android/iOS 数据层换核与真机验证后，**物理删除 `shared/`、`android-next/`、`ios-next/`**，达成 **0 遗留旧栈 TS**（仅 `web`/`website`/`docs` 的呈现 UI 可为 TS/React，不含业务逻辑）。
- **硬指标**：Android 非 UI 逻辑压降至 **`~5–10K LOC`**（消减 `~70–85K LOC`）、iOS 压降至 **`~4–6K LOC`**；杀进程重启后 SQLite 游标与含附件 Outbox 100% 恢复；真机 APNs/FCM + UniFFI `PushDecoder` E2E 送达；全仓 `shared/` + `android-next/` + `ios-next/` = **0 文件 / 0 引用**。
- **明确非目标**：不重做 Android Compose / iOS SwiftUI 界面，严格坚持「换核不换 UI」。

### P8 · 机器级常驻 Agent Runtime 与任意目录访问（Owner 2027-01-01 拍板）

- **目标设计**：
  1. **一次启动，机器级 Runtime**：`berry-runner` 作为该电脑的用户级常驻服务一次启动（launchd/systemd 登录自启），不再要求配置 `--cwd`/“运行目录”/`BERRY_WORKSPACE_ROOTS` 才能工作；会话的 `cwd` 在运行时按会话选择，Runtime 自身没有工作区根。
  2. **无应用层目录白名单**：取消“会话 / 终端 / 文件读写 / 目录浏览必须落在允许根内”的限制（`BERRY_RUNNER_TERMINAL_ALLOWED_ROOTS` 与 `workspaceRoots` 的 allowedRoots 语义废弃；`workspaceRoots` 至多作为 UI 初始快捷入口，可为空，可浏览整机）。用户可在该机任意绝对路径（家目录、`/`、外接盘、项目目录、其他用户目录）打开工作区、浏览文件、新建会话；Hub/Runner 只校验路径合法性（非空、绝对、无控制字符/空字节）与存在性，不做根白名单拒绝。
  3. **权限模型 = 操作系统权限 + 提权引导**：文件访问以 OS 用户/ACL 为准；权限不足返回类型化 `permission_denied{path, osCode}`，客户端提供系统授权/提权入口（macOS：TCC「完全磁盘访问」系统设置引导/系统授权弹窗；Linux：polkit/sudo 认证；Windows：UAC/ACL 引导），绝不静默绕过 OS 安全边界；服务若以受限账户运行导致权限不足，安装/诊断向导给出以当前用户运行或授予所需权限的修复路径。
  4. **多租户边界在机器不在目录**：每台机器通过 per-machine 凭据绑定 namespace/owner（`2.2-W0-02`）；能使用该机器即拥有该机全部目录访问能力，跨 namespace 不能绑定或借用同机。
- **硬指标**：单台 macOS/Linux 启动一次 runner（不带任何目录限制 env）后，Web 可浏览整机任意目录并以其为 `cwd` 新建会话成功；`BERRY_WORKSPACE_ROOTS` 未设/为空时工作区浏览器无「无根可用」死路；`permission_denied` 在 macOS/Linux/Windows 各有单测或真机验证且 UI 出现授权引导；跨 namespace 伪造机器绑定 403。
- **明确非目标**：不引入容器/沙箱目录映射或每会话 chroot；不把应用层「允许根」配置作为默认安全手段（安全靠 OS 账户与机器归属）。本条取代 2.1 `W1-06`/`RC-M8` 中「`workspaceRoots` = `allowedRoots` 子集」的口径。

### P9 · 全栈统一版本与构建身份管理体系（Owner 2027-01-01 拍板）

- **问题根因**：当前 `rust/Cargo.toml` 与 `web/package.json` 长期写死静态 `0.2.87`，`vite.config.ts` 只注入静态 `__APP_VERSION__`，Rust 各端也缺少统一的编译期构建号与构建时间字段——导致连续数天高频修复并部署上线后，设置页与机器列表仍一直显示 `0.2.87`，无法一眼分辨前端、中枢 API、每台 Agent Runtime 实际在线的构建新旧与是否缓存陈旧。
- **目标设计**：
  1. **单一语义版本真源 + 统一 6 元组 `BuildStamp`（`berry-protocol/src/version.rs`）**：仓库根 `VERSION` 文件作为唯一语义版本真源（CI `check-version-sync.sh` 守门）；所有编译产物在构建期（Rust `build.rs` / Vite `define` / Mobile Gradle·Xcode）自动注入同一结构化 `BuildStamp`（**0 手动维护，每次提交/构建必变**）：
     - `version`（语义版本，如 `2.2.0`）
     - `buildNumber`（单调递增构建号 = `git rev-list --count HEAD`，每次提交必 +1，本地与 CI 完全一致）
     - `gitSha`（8 位短 SHA，工作树脏时附 `-dirty` 且部署脚本直接拒发）
     - `builtAt`（RFC 3339 UTC 构建时间戳，如 `2027-01-01T01:30:00Z`，UI 按本地时区展示日期时间）
     - `channel`（`prod` / `canary` / `dev`）与 `target`（如 `darwin-arm64` / `linux-x64` / `browser-wasm`）
     - 标准展示格式：`v2.2.0+#4812 (d5b473f7 · 2027-01-01 09:30)`。
  2. **四端全覆盖（API / Hub / Agent Runtime / 前端 / 移动端）**：
     - **API & Hub 版本**：`GET /health`、`GET /api/v1/version`、`GET /api/v1/bootstrap` 与 WS `hub.welcome` 统一返回 `api: { apiVersion, protocolVersion, eventSchemaVersion, minClientBuildNumber, minRunnerBuildNumber }` 与 `hub: BuildStamp`。
     - **Agent Runtime 版本**：`berry-runner --version`、`berry --version`、`runner.hello` 与 `GET /api/v1/machines` 统一上报 `runtime: BuildStamp` + 伴生 `cli: BuildStamp`（校验 runner ↔ CLI 构建号一致）；在线升级与「有新版」提示一律按单调 `buildNumber` + `gitSha` 判定，彻底消灭静态版本号不变导致的升级盲区。
     - **前端 Web 版本**：`web/vite.config.ts` 编译期注入 `__WEB_BUILD__`（含前端 `version`/`buildNumber`/`gitSha`/`builtAt` 及内嵌 `wasm` 的 `buildNumber`/`gitSha`），并同步输出无缓存 **`/version.json`**（`Cache-Control: no-store`）；浏览器切回前台或收到新 `hub.welcome` 时轻量比对 `/version.json`，发现线上 `buildNumber` 更新即提示一键刷新。
     - **移动端版本**：Android `versionCode` / iOS `CFBundleVersion` 绑定同一单调 `buildNumber` 并透出 `berry-client-uniffi` 编译期 `BuildStamp`。
  3. **全栈版本总览 UI 与部署闭环**：设置 →「关于」与机器列表同屏展示 **前端（版本 / 构建号 / 构建日期）**、**中枢 & API（API 版本 / 协议版本 / 中枢版本 / 构建号 / 构建日期）**、**每台 Agent Runtime（版本 / 构建号 / 构建日期 / CLI 构建号）** 及 **Wasm 内核构建号**，支持一键复制完整版本诊断块；`deploy-{hub,web,runner}.sh` 拒发 `-dirty` 构建并在换装台账自动记录旧→新 `version+#buildNumber (gitSha · builtAt)`。
- **硬指标**：任意一次代码提交并部署后，前端、Hub API、Runtime 至少对应侧的 `buildNumber` / `gitSha` / `builtAt` 在 UI 与 `/health`/`/version.json`/`/api/v1/machines` **100% 实时可见变化**；0 硬编码版本漂移；部署脚本拦截 `-dirty` 构建 100% 生效。
- **明确非目标**：不引入外部构建号数据库或中心发号服务，以 Git 提交拓扑单调计数 `git rev-list --count HEAD` + 短 SHA + 编译时间戳实现离线确定性、零外部依赖。

### P10 · Agent Runtime 随行模型网关与跨 Runtime 中转网（Owner 2027-01-01 拍板 · `2.2-W1-08`）

- **产品定位（Owner 2027-01-01 拍板）**：每个 Agent Runtime 自带一个属于自己的**小模型网关**（`berry-runner` 内置，回环 `127.0.0.1:18790`）；Runtime 自动读取本机所有支持平台（Claude Code / Codex / DSH / ACP 系）**自己配置的**模型渠道（地址、协议、密钥/令牌、配置的模型清单），**全部上报 hub 统一保管并由 hub 统一分发**；上游连接永远由 Runtime 本机发起（每台机器的网络绑定不同，hub 不能代连），调用经 hub 中继统一管理；模型全平台通用，hub 里按 Runtime × 渠道 × 模型做显示/隐藏与路由管理。**不探测/不发现额外模型**（平台配置声明什么就是什么）。
- **现状差距（2.1 实现，2027-01-01 核查）**：`hub.collect` 只自动读 Claude Code 的 `settings.json` env（baseUrl/token/模型席位），DSH 只按 hub 已知 env 名读 `.credentials.yaml` refs、不读 DSH 渠道/模型，Codex/ACP 系未接；内置网关路由来自手写静态 `model-gateway.json`（启动读一次、不热载）；hub 目录靠 `discover`/`probe`/`absorb_listing` 调上游 `/v1/models` 填模型（生产 221 个模型中大量 `origin: discovered`）；目录源是 hub 全局按地址归一化、没有「属于某 Runtime 的小网关」实体与按渠道选 Runtime；hub 会替机器直连上游/探测并密封存一份 Claude key；Web/Android 在 core 模式不透明 token 下 owner 判定失效，把「模型设置」入口隐藏。
- **目标设计**：
  1. **全平台自动采集（Runtime 侧）**：读取 Claude Code（`~/.claude/settings.json` env）、Codex（`~/.codex/config.toml` 的 model/model_provider/`[model_providers.*]`）、DSH（渠道/路由 + 模型清单 + `.credentials.yaml` refs）、其他 ACP 系（Pi/Cursor/OpenCode/Copilot/Agy 等各自配置）→ 规范化为渠道（名称、协议、baseUrl、声明的模型清单、key/token）→ **全部上报 hub**；不调 `/v1/models` 枚举模型。
  2. **Hub 统一保管与分发**：所有密钥/令牌上收 hub 密封保存（`BERRY_SECRET_KEY`），按「渠道绑定的 Runtime」经 WSS 下发 routes + key 给该 Runtime 的小网关（启动/配置变更/改绑即同步；改绑推新机、撤旧机）；手工源同理。页面/日志永不回显明文 key。
  3. **本机连接 + Hub 中继统一管理**：Agent 进程只连本机小网关；渠道绑定本机 → 本机网关直接出上游；渠道绑定别的 Runtime → 本机网关发起 → hub 中继（鉴权、审计、预算、熔断）→ 目标 Runtime 小网关 → 本机出上游；**hub 不再替任何 Runtime 直连上游**（删除 hub 直连/探测上游路径）。
  4. **全平台通用**：采集到的渠道/模型进统一清单，小网关做四协议（Anthropic Messages / OpenAI Responses / Chat / Gemini）转换，任何平台的会话可选任何模型。
  5. **模型目录与控制面**：按 `Runtime × 渠道 × 模型` 展示；**默认全部打开**（`shownInPicker=true`）；开关按条（Runtime×渠道×模型）独立 + 按模型名聚合的批量开/关快捷 + 同名多源**主源优先级**（owner 可指定；未指定时调用方本机渠道优先 → 探活健康/最近成功 → 其他；探活失败/熔断自动切源）；每个渠道可选「服务 Runtime」；保留手工口子（hub 手工新建/编辑渠道、添加/删除模型，需选服务 Runtime）；显示名可在 hub 覆盖。
  6. **只砍模型发现、保留探活**：删除 `discover`/`absorb_listing` 模型发现链路与 UI「读取网关模型列表」；保留连通性探活（不列模型，只标「连不上 / 钥匙不对 / 不可用」）与调用审计（7 天）。
  7. **刷新/冲突/迁移**：Runtime 启动全量上报、平台配置指纹变化自动重报、owner「重新读取」立即重报，hub 按「平台 + 渠道指纹」去重合并；采集源以平台配置为唯一真相（重报刷新地址/模型/密钥，hub 侧只改显示开关、服务 Runtime、显示名、主源优先级），手工源可自由编辑；清理现存 `origin=discovered` 模型并默认全开，现有手工源按 key 持有/`relayMachineId` 映射到服务 Runtime。
  8. **Web/Android 同步**：修 core 模式 owner 判定（不透明 bearer token 下用 `/api/v1/auth/me` / 核心身份判定 owner），恢复「模型设置」入口；页面按新模型重做；Android 补齐 model-catalog 兼容路由并接入 UniFFI 换核。
  9. **模型选择 / 渠道切换交互（Owner 2027-01-01 追加 · 重点要求）**：
     - **切换模型弹窗**：不在弹窗内做渠道切换（渠道在顶部/别处切换）；弹窗第一屏直接分组展开，列出**当前渠道的全部模型**即可。
     - **切换渠道页面**：真正的改造在「切换渠道」页面——按**渠道分组**展示，分组可点击选中并展开，展开后包含该渠道下的多个模型；每个分组头必须显示三类信息：**(a) 该渠道服务的 Agent Runtime 是哪台机器**（`servingRuntimeId` 对应机器名）、**(b) 模型协议**（渠道的上游协议）、**(c) 渠道名字**。
     - Web 与 Android 两端按同一交互落地。
- **硬指标**：Claude Code / Codex / DSH / 至少 1 个 ACP 平台在真机上改配置后 ≤1 次重报即进入 hub 目录且本机小网关可调；0 次 `/v1/models` 发现调用；0 次 hub 直连上游（全部 runtime 本机 + 中继）；owner 改绑渠道后旧 Runtime 撤销、新 Runtime 生效；旧 `discovered` 模型 0 残留；模型开关按条/按名/主源全部生效；Web & Android 在 admin 不透明 token 下能看到并操作模型设置；跨 Runtime 调用审计 `provider` 为实际出上游的 Runtime。
- **明确非目标**：不保留「凭据零出机」旧约束（Owner 明确改为全部上收 hub）；不保留模型发现/自动补模型；不在 hub 侧代连上游；不自建计费账单平台（仅微美元限额与审计聚合）。

### P11 · 统一文件中转与下载交付平面（File Relay & Delivery · Owner 2027-01-01 新增 · `2.2-W2-07`）

- **详设文档**：`rust/docs/plans/berry-2.2-file-relay-and-delivery.md`（迁移 `0044_file_relay_and_delivery.sql`、API/事件/CLI 契约与三阶段验收清单）。
- **目标设计**：
  1. **全链流式传输 + 短效下载票据**：拆分现 1,449 行 `berry-hub/src/files.rs` 为子模块目录 `files/`（满足 A3 ≤ 1,500 LOC）；`GET /api/v1/files/{id}/content` 彻底改真流式（`ReaderStream` + HTTP 206 `Range` 断点续传，消灭 `tokio::fs::read` 整文件 OOM 风险）；新增 `POST /api/v1/files/{id}/download-ticket`（120s 短效单文件票据，供浏览器/手机原生下载零 `?token=` 泄露）；Runner 侧同步将 `attachments.rs` 升级为流式写盘 + SHA-256 校验 + 空闲超时。
  2. **Agent → 人原生文件交付（`send_file` + `artifact.file`）**：新增 `BerryEventPayload::ArtifactFile` 与 `RenderItem::FileCard`；Runner 提供 `local/send_file`（`berry send-file`，强过 `sensitive_paths` 防外泄围栏 + 流式分块上传），在 Web/iOS/Android 对话流渲染原生文件卡片（一键下载/预览/系统分享/永久保留钉住）。
  3. **跨 Runtime / 跨机器文件中转**：在 `berry-tools` + `berry` CLI 注册 `file_put` / `file_get` / `file_ls`（4 家 Runtime 通用），并扩展 `ping_peer` / `spawn_peer` 携带 `attachments` 自动投递至目标机器工作区，天然穿透内网/隧道。
  4. **生命周期与容量治理**：`files` 增 `purpose`（`user_upload`/`agent_deliver`/`peer_relay`）、`expires_at`（默认交付 30 天 / 中转 7 天）与 `pinned`，接入 `maintenance/prune` 自动回收与 `BERRY_BLOB_MAX_TOTAL_BYTES` 磁盘硬帽；Phase 3 补齐可撤销限时分享外链 `file_share_links` 与 `trait BlobBackend`（预留 R2/S3）。
- **硬指标**：并发 5 路下载 200 MiB 文件 Hub RSS 增量 `< 30 MiB`；手机端点击文件卡片一键原生下载中文名完整、支持 Range 206；跨机器 `ping_peer` 附件投递与 `berry file put/get` SHA-256 100% 一致；`sensitive_paths` 越权路径 100% 阻断；`0044` 迁移可兼容老 Hub 二进制无损回滚。
- **明确非目标**：不搭建网盘目录树 UI，也不复用无鉴权静态目录（如 `/var/www/hapi-diag/dl-*`）。

### P12 · Agent Runtime A/B 槽位与双活排水零停机升级架构（Owner 2027-01-01 新增 · `2.2-W2-08` · 详设见 §9）

- **问题根源**：现有 `upgrade.rs` 采用单进程原地覆盖 + 等待全机空闲 1.5s 后自杀重启，导致只要机器上挂着 1 个长回合或 bot 就长期卡在 `staged` 切不上去（如 §0.1 主机 A 滞后）；强切又会腰斩在途任务，且新构建启动失败期间存在离线黑窗。
- **目标设计**（借鉴 Android A/B 分区思想，适配有状态 Agent 子进程物理边界，完整契约见 §9）：
  1. **磁盘 A/B 双槽 + 不可变引导壳 `berry-shim`**：运行时目录分为 `slot-a/`、`slot-b/`（每槽同含 `berry-runner` + `berry` CLI + `manifest.json`）与 `current` 原子符号链接 + `slot-state.json`；OS 服务（`launchd`/`systemd`/Windows Service）只常驻守护极薄零业务 `berry-shim`（一次安装、终身不改配置）。
  2. **进程双活排水切流（Blue-Green Drain & Cutover）**：升级写入非活跃槽 B → 预拉 B 进程完成自检并连上 Hub → Hub 校验健康后将 `(machine_id)` 的 `active_runner` 原子切到 B、旧进程 A 转入 `draining`（只出不进）→ A 释放温态空闲会话、优雅跑完手中在途忙回合后自动退出；**绝不强做活子进程/管道热迁移**。
  3. **健康确认窗与自动回滚**：类似 Android `markBootSuccessful`，B 在确认窗内稳定在线并保活才写 `confirmed: true`；若 B 启动握手失败或确认窗内崩溃超阈值，流量不切换或自动回退 `slot-a`，实现升级全程零停机、零腰斩、秒级自愈回滚。
- **硬指标**：A 进程正在运行长回合期间触发 OTA 升级，新会话/新 prompt ≤ 2s 切入 B 进程，A 名下在途回合 0 中断且完成后自动退场；注入损坏/拒绝握手/秒崩 B 构建时，A 零断流且自动回退至 `slot-a`；`model_gateway`/spool/`BERRY_TOOL_SOCK` 0 端口与锁冲突；`reap_orphans` 0 误杀 A 名下活子进程。
- **明确非目标**：不做跨进程活子进程/PTY/匿名管道/流式状态机热迁移（不引入 CRIU 或 `SCM_RIGHTS` 接管黑魔法）。

---

## 4. 四波段 33 项编号实施路线图（Wave 0 → Wave 3 · 已吸收 3 天复盘护栏）

### Wave 0 · P0 止血、安全边界与零静默失效（1–2 周）

| 任务 ID | 优先级 | 标题 | 依赖 | 机械退出门禁 |
|---|---|---|---|---|
| `2.2-W0-01` | P0 | Notice Outbox 冷却时序修复与 7 类 P0 告警同事务入库 | — | 500→200 混沌重试 100% 送达不误标 `sent`；Hub SIGKILL 后 P0 告警 100% 恢复；`/metrics` 列名实查验证 |
| `2.2-W0-02` | P0 | 零信任多租户加固（Expand→Observe→Contract 零停机）：先迁 `hub-smoke.py`/`load-smoke.ts`/`terminal.ts` 走 `Bearer`/`stream-ticket` + `BERRY_ALLOW_QUERY_TOKEN=warn→deny`；`BERRY_RUNNER_AUTH_MODE=dual→per_machine` 热切换每机凭据；4 类类型安全 Extractor；去 Legacy Admin 与子进程密钥白名单 | — | 先迁冒烟/终端客户端防 `hub-swap` 回滚；`warn` 观测 24h 归零后切 `deny`；主机 A/B `auth enroll` 100% 切 `per_machine` 后关共享 token；4 类 Extractor 全路由 403 遍历集测绿；4 适配器+PTY 0 宿主密钥泄露 |
| `2.2-W0-03` | P0 | 控制帧抢占修复与 Relay Chunk `chunk_count+sha256` 完整性握手 | — | 注入丢片拒发空 POST（502）且 `req_chunks` 归零；满载中继下 `hub.ping` p99 ≤ 50ms |
| `2.2-W0-04` | P0 | 异地加密备份（AWS 备机 `age` + `rsync`）、`OnFailure` 精准告警与 Restore-Drill `--hub-bin` | — | `selftest.sh` 验证加密异地同步、unit 失败 100% 告警、`restore-drill` 验 `/health 200` |
| `2.2-W0-05` | P0 | Web 入口瘦身快赢：断静态 Facade 链 + 删 6.1K LOC 死 Voice/Passkey | — | `vendor-voice = 0 KB`、`index-*.js ≤ 550 KB` raw、0 `@elevenlabs`/`@simplewebauthn` |
| `2.2-W0-06` | P0 | 恢复 `berry-client-uniffi` 编译 + 四合一架构门禁（零环/`--all-targets`/`-D dead_code`/单调 A3）+ 并行 CI `mysql:8.4` + 修 A7 | — | `rust-check.yml` 含 uniffi + `cargo-audit` + `mysql:8.4` 墙钟 ≤ 5m 全绿；协议公共枚举加 `#[non_exhaustive]`；`architecture-limits.json` 禁新增 `overrides`；A7 捕获 3 段 Action |
| `2.2-W0-07` | P0 | **（3 天复盘新增）** 彻底移除 git 中 `.wasm` 二进制与粗指纹，同步改造 4 条构建链（`rust-check.yml`/`webapp.yml`/`deploy-web.sh`/`check.sh`）改 `wasm32` 传递闭环内容寻址缓存构建 | — | 4 条构建链全量按需缓存生成 `pkg/` 后再从 git 移除 `pkg/`（0 MB 未来污染）；过渡期保持 `≤ 570 KiB` 棘轮 + `twiggy` 门禁生效 |
| `2.2-W0-08` | P1 | **（3 天复盘新增）** 工程底座加固：`rust-toolchain.toml`、迁移号分配器、合流防吞没检查、`env-vars.gen.md` 代码生成与规则自测 CI | — | 本地与 CI 锁死同一 Rust 版本；`config_schema.rs` 自动生成 `env-vars.gen.md`（忽略 `env_remove`）；`architecture.yml` 强制 `check-pitfalls.test.ts` + `gen-web-parity-baseline --check` + 退役目录 0 引用扫描 + 计划文档 SHA 可达校验 |
| `2.2-W0-09` | P0 | **（Owner 2027-01-01 新增）机器级 Runtime 无运行目录 + 防 DoS/提权隔离**：取消目录白名单；`local.rs` 补 `permission_denied`(403)/`symlink_loop`(400)、分页(`limit=500`)/5s 预算/`(dev,ino)` 防环/`Semaphore(4)`；子进程 `SUDO_ASKPASS=/bin/false` 且**严禁远程代执行 sudo RPC**；清 `WorkspaceBrowser` 空 roots 死路与 `rescue.sh --cwd` | `W0-02` | **必须待 `W0-02` Per-Machine 隔离生效后再放开白名单**；无 `--cwd`/`BERRY_WORKSPACE_ROOTS` 启动可浏览 `/` 及任意路径建会话；macOS/Linux `permission_denied` 引导测试绿（Windows 归 `W2-06`）；`PermissionMode::Auto` 永不触发 OS 提权 |
| `2.2-W0-10` | P0 | **（Owner 2027-01-01 新增）全栈统一版本与构建身份系统（防缓存雪崩版）**：根 `VERSION` + `berry-protocol/src/version.rs` 纯结构（**禁 `build.rs`**）；仅 5 叶产物 crate `build.rs` 监听 `BERRY_BUILD_STAMP`；保 `/health` 顶层 `"build"` 兼容；Android `versionCode` 守 epoch 下界；`/version.json`（nginx `no-store`）仅触发 `swRegistration.update()` | — | 仅改 `BERRY_BUILD_STAMP` 不触发 `berry-protocol` 重编；`/health`（保留 `"build"`）、`/api/v1/version`、`/api/v1/machines`、`berry-runner --version` 与 `/version.json` 一致返回 `BuildStamp`；`check-version-sync.sh` 绿；部署脚本全仓拒 `-dirty` |
| `2.2-W0-11` | P1 | **（Owner 2027-01-01 追加）设置 →「设备」页面展示每个 Agent Runtime 的实时健康信息**：runner `hostHealth`（CPU 使用率/核数/load1、内存已用/总量/%、磁盘已用/总量/%、uptime、collectedAt）经 `runner.hello` / `runner.heartbeat` 上报 → Hub `MachineDto.health` 下发 → Web 设置 → 设备（`/settings/machines`）每个 runtime 卡片展示 CPU/内存/磁盘占用条与数值、运行时长、更新时间；离线/无数据/过期有明确状态；约 20s 自动刷新 + 手动刷新；移动端设备页同源消费 `MachineDto.health` | `W0-10` | `GET /api/v1/machines` 含每台 `health`（缺项为 null 不伪造 0）；Web 设备页 `machines.test.tsx` 覆盖在线/离线/无数据/过期与 CPU/内存/磁盘渲染；runner `host_health` 解析测试 + Hub heartbeat 合并测试绿；macOS/Linux 实测采样，不新增重依赖、不阻塞心跳；保有现有 Settings → 机器状态页兼容 |

### Wave 1 · 统一核心平面（3–4 周）

| 任务 ID | 优先级 | 标题 | 依赖 | 机械退出门禁 |
|---|---|---|---|---|
| `2.2-W1-01` | P0 | `berry-domain` 78/78 唯一状态机收口 + 强类型握手 + 修 `affects_transcript` | `W0-06` | 78 事件 Store/Client-Core/Wasm 交叉回放 0 差异；6 项历史分叉回归全绿 |
| `2.2-W1-02` | P0 | Wasm `≤ 420 KiB` 深度瘦身（清 `ContentDeserializer`/死 serde/`tokio`）+ Wire Null 压缩 | `W0-07`, `W1-01` | 裸核 Wasm `≤ 420 KiB` gz-9；`twiggy` 中 `ContentDeserializer = 0 B`；最小 `MessageDelta ≤ 300 B` |
| `2.2-W1-03` | P0 | 真零复制 `epoch_cuts`、唯一水合管线（`RawProjectionRow→HydratedProjection`）、控制面显式 FSM + 持久化时钟、分段锁、封装 `BoundedMap` 与零重解析广播 | `W0-01`, `W1-01` | 50K Fork/Rewind 写 ≤ 5 行 p99 < 50ms；单批 SQL 降 ≥ 70%；MySQL 8.4 全链溢表+`?light=1` 测试绿；控制面 FSM 矩阵与非 ASCII panic 拆连 100% 绿；`AppState` 0 裸无界 Map |
| `2.2-W1-04` | P0 | 独立 `/ws/v1/runner-relay`、在途预算预占、熔断备源切换与 `v1||kid` 密钥环轮换 | `W0-03` | 并发突刺 0 超支；主源 429/503 自动切备源；在线轮换 0 中断且 Debug 无明文 |
| `2.2-W1-05` | P0 | 4×4 真流式无损模型网关 + 失败语义四象限契约（先状态码再 200 SSE / 共享超时与 32 MiB 构造器 / `AddrInUse` 热切） | `W1-04` | 16 组 Golden Codec + 4×4×`{200,401,429,500}`×`{>6MiB,首字节取消,AddrInUse}` 100% PASS；跨协议 TTFT ≤ 500ms |
| `2.2-W1-06` | P1 | 可观测性补齐：SQL/Ingest/RPC 直方图、JSON+OTLP 日志与指标驱动 SLA | `W0-04` | `/metrics` 暴露全部新指标且基数有界；`hub-sla.py` 注入高延迟必报警退出非零 |
| `2.2-W1-07` | P0 | **（Owner 2027-01-01 新增）双层厚 Rust Core + 6 大 Presenter + 增量 `TimelinePatch`**：拆 `berry-client-kernel`（Wasm+UniFFI）与 `berry-client-native`（SQLite/E2E/PTY 仅原生），统一实现 `TimelineRenderModel`/`SidebarViewModel`/`ComposerCapabilityModel`/`InteractionPresenter`/`Drafts&Outbox`/`PushDecoder` | `W1-01`, `W1-02` | 6 大 Presenter Golden 测试 100% PASS；含 Presenter 后 Wasm `≤ 450 KiB` gz-9；流式增量跨界仅传单条 `TimelinePatch`；Web/Android/iOS 共用同一 `RenderItem[]` 契约 |
| `2.2-W1-08` | P0 | **（Owner 2027-01-01 新增 · P10）Agent Runtime 随行模型网关重构**：全平台配置自动采集（Claude Code/Codex/DSH/ACP 系）→ 全部上报 hub 密封保管 → 按渠道绑定的 Runtime 统一下发 routes+key → 本机小网关出上游 + 跨 Runtime 经 hub 中继统一管理；模型全平台通用；目录按 Runtime×渠道×模型（按条 + 按名快捷 + 主源优先级、默认全开、清 `discovered`、保留手工口子）；删模型发现、保留探活；Web/Android 修 owner 判定并还原模型设置页 | `W0-06`, `W1-04`, `W1-05` | 采集上报→hub 分发→本机小网关热载端到端通（四类平台真机配置变更重报可调）；0 次 `/v1/models` 发现、0 次 hub 直连上游；改绑/撤销/跨 Runtime 中继调用审计 `provider` 正确；默认全开 + 旧 `discovered` 0 残留；admin 不透明 token 下 Web/Android 模型设置可见可操作；模型弹窗首屏分组展开当前渠道全部模型、渠道切换页分组可展开且分组头显示 Runtime 机器/模型协议/渠道名 |

### Wave 2 · 端到端业务切流（4–5 周）

| 任务 ID | 优先级 | 标题 | 依赖 | 机械退出门禁 |
|---|---|---|---|---|
| `2.2-W2-01` | P0 | `berry-tools` 22+ 单一工具源、Hub 写操作/`display_image` 上传与温态 ACP `turn_id` 修复 | `W1-01` | 22+ 工具在 Registry/Hub/ToolTransport/CLI 100% 对齐；温态第 2 轮 `berry ask` 归因准确 |
| `2.2-W2-02` | P0 | 4 架构 Ed25519 双钥过渡签名 + 两阶段 Stepping-Stone OTA（`otaFormats:["raw","tar.zst"]` + `otaPubkeys` 过渡）+ Hub HTTP 206 + 每机锁 + CLI 原子双换装/双回滚 | `W0-06`, `W0-10`, `W2-01` | 先经 `raw` 轨道推送 Stepping-Stone Runner 确认全网支持 `tar.zst` 与新公钥后再发 `tar.zst` 协同包；CI 签名/206/篡改拒装/双回滚/`selftest.sh` 双二进制 + 0 并发 409 全绿 |
| `2.2-W2-03` | P0 | Web Strangler Stages 1–3：153 条 Legacy Route 迁原生 `/api/v1` + 393px Playwright 几何/Hook/CSS `@layer` 门禁 + 分片 Fallback i18n | `W0-05`, `W1-02`, `W1-07` | §6 Web Parity 100% PASS；0 shadowed route & Blob 契约绿；393px 4 浮层/气泡/ThoughtSlider/HappyThread 回归绿；`eslint-plugin-react-hooks` + `bun audit` + Vite 门禁生效 |
| `2.2-W2-04` | P0 | Hub 原生推送平面（APNs HTTP/2 + FCM v1 + `berry-push-v1` E2E + GFW Runner 中继） | `W0-01`, `W1-04` | APNs/FCM Mock 与真机 E2E 解密全通；无直连 FCM 时经中继投递成功 |
| `2.2-W2-05` | P0 | UniFFI 全量对齐（`berry-client-native` + `SqliteStorage` + 清零 `block_on`/`thread::park` + 强类型 `TimelinePatch` + PTY + Outbox 附件）+ 真 `macos-14` iOS XCFramework CI | `W0-06`, `W0-10`, `W1-07` | `berry-client-uniffi` 回归 `default-members`；CI `kotlinc` + `macos-14` `BerryClientUniffi.xcframework` + `ios.yml` PR 路径触发编过 iOS Sim/Mac Catalyst；杀进程重启 100% 恢复 |
| `2.2-W2-06` | P1 | Windows Runner 运行时补齐（Named Pipe/Job Object/Windows OTA/`permission_denied` UAC）与 `berry-plugin` Hub/Runner 接入（`Workspace` 层仅锚定会话 `cwd` 禁向上遍历） | `W0-09`, `W2-01`, `W2-02` | `windows-x64` CI 编译与 Named Pipe/进程树/UAC 引导测试绿；Tier 1 自愈 & Tier 2 HMAC + 路径防遍历绿 |
| `2.2-W2-07` | P0 | **（Owner 2027-01-01 新增 · P10）统一文件中转与下载交付平面**：拆 `files.rs` 达标 A3；流式下载 + Range 206 + 120s `download-ticket`；迁移 `0044`；`artifact.file` + `send_file` + Web/移动端文件卡片；`berry file put/get/ls` 与 `ping_peer`/`spawn_peer` 附件跨机中转；TTL 清理与磁盘硬帽（详设 `berry-2.2-file-relay-and-delivery.md`） | `W0-02`, `W2-01`（Phase 1 可独立先行） | 5×200 MiB 并发下载 Hub RSS 增 `< 30 MiB`；HTTP 206/短效票据/越权 404 集测绿；手机一键下 PDF/XLSX 成功；跨机 `ping_peer` 附件 + `file put/get` SHA-256 100% 一致；`sensitive_paths` 100% 阻断；`0044` 兼容旧 Hub 无损回滚 |
| `2.2-W2-08` | P0 | **（Owner 2027-01-01 新增 · P12）Agent Runtime A/B 槽位与双活排水零停机升级架构**：`slot-a`/`slot-b` 磁盘双槽 + `berry-shim` 不可变引导器 + `slot-state.json` 确认窗自动回滚；Hub `ws_runner` 支持 `(machine_id, generation)` `active`+`draining` 双代际连接；`process.rs` 保护存活 `draining` owner 子进程；`model_gateway`/spool/tool-sock 按代际隔离；全自动双活排水 Cutover + 故障注入回滚 E2E（详设见 §9） | `W0-02`, `W0-10`, `W2-02` | 忙回合期间 OTA 新任务 ≤2s 切入 B 且 A 跑完自退 0 中断；坏 B 握手失败/秒崩 100% 自动回退 A 零断流；`reap_orphans` 0 误杀；`model_gateway` 0 `AddrInUse`；macOS 同签名身份 0 TCC 弹窗；Phase 1–3 全链路混沌 E2E 绿 |

### Wave 3 · 彻底拆旧、移动端切流与棘轮封箱（3–4 周）

| 任务 ID | 优先级 | 标题 | 依赖 | 机械退出门禁 |
|---|---|---|---|---|
| `2.2-W3-01` | P0 | 4 家 Adapter 注入 `berry` CLI 引导并物理删除 4,616 LOC 旧 MCP 胶水与明文 `SESSION_TOKEN` | `W2-01`, `W2-02`, `W2-06` | `berry-runner/src` 中 `BERRY_SESSION_TOKEN` = 0 命中；4 端全工具 E2E 绿 |
| `2.2-W3-02` | P0 | Web Strangler Stage 4：物理删 `core-bridge` 与 23.7K LOC TS 影子状态，收敛目录边界（`web/src/core/ ≤ 2K LOC`、全站非 UI `web/src/{core,api,hooks,lib,store} ≤ 8K LOC`）+ 拆 `SessionChat` | `W1-07`, `W2-03` | `core-bridge` = **0 文件/0 LOC（0 Legacy RouteDef）**；旧 TS 影子状态 = **0 LOC**；`web/src/core/ ≤ 2K` 且全站非 UI `≤ 8K`；`index-*.js ≤ 350 KB`、`SessionChat ≤ 350 KB`；全部 Web 测试绿 |
| `2.2-W3-03` | P0 | 抽取无 TS `contracts/` 并完成 Android / iOS 极薄壳换核（**冻结并待删 `android/.../data/compat/` 过渡壳**，直消费 `W1-07` Rust Presenter） | `W1-07`, `W2-04`, `W2-05` | Android JVM + iOS XCTest 全绿；`android/.../data/compat/` 物理删除；Android 非 UI `≤ 10K`、iOS `≤ 6K`；双端真机 E2E 绿 |
| `2.2-W3-04` | P0 | 按「冻结基线 → 全仓 0 引用 → 物理删除」严格串行退役 `shared/`、`android-next/`、`ios-next/`（及已断链的 `desktop/macos/` 若决定退役，否则纳入 `W0-09`/`W0-10` 修复并加 `macos-14` CI），达成 0 遗留旧栈 TS | `W3-02`, `W3-03`, `W0-08` | 先过 0 引用扫描再删目录；`shared/`、`*-next/` 归零；`desktop/macos/` 无断链悬空；根 `workspaces` 仅余 `web`/`website`/`docs`；全 CI 与规则自测 100% 绿 |
| `2.2-W3-05` | P1 | A3 巨石全面清零（拆 Hub/Store **7 个**含新超标 `berry-hub/src/config.rs` 1,511 LOC + Runner 顶部大文件）与 `rescue.sh` 实机演练 | `W1-03`, `W1-04`, `W3-01` | 全仓 Rust 生产文件 **0 个 > 1,500 LOC**、Web 逻辑/UI 文件 **0 个 > 800 LOC**；OOB 救援演练留账 |
| `2.2-W3-06` | P2 | Berry 2.2 全链路混沌验收（断网/杀进程/密钥轮换/DR 演练/压测）与 2.2 封版 | 全部前置 | SLA 连续 72h 绿、混沌套件 100% 绿、2.2 量化总表 25/25 达标 |

---

### 4.1 进度台账（append-only · 2027-01-01 08:30 CST 快照）

> 任务定义（上表）不改；交付进度只追加到本台账，每条须有提交号与剩余出门口禁。未列出的任务 = 尚未开工。已完成项搬入 §0.1，不再占 2.2 任务号。

| 任务 | 状态 | 已交付提交 | 剩余出门口禁 |
|---|---|---|---|
| `2.2-W0-01` | 部分 | `7626d0ea` 冷却改为送达成功后消费；`31acd367`/`08b0b0be` outbox claim 逐行主键 `FOR UPDATE SKIP LOCKED`（修正 LIMIT 锁定全表饿死并发）；`88677575` `agent.notify` 与 `turn.stalled` 走 durable Outbox；`08b0b0be` 直接 Notice outbox 与 `append_events` 同事务、sink 5xx 归 `Failed`/全 refused 记失败、500→200 与 held 租约恢复故障注入 E2E；`1b9e5be3` 修复 notice 水合提前折叠同批后续事件吞 `context.overflow` + `deliver_notice` 按本消息独立 `DeliverySummary` 判成败（去共享 tallies 竞态）；`4b83043d` 启动立即回收 held 行（去 5 分钟盲区）、直接 Notice 唤醒 worker、`native_push` 全失败判错不抑制 webpush | 其余 P0 告警（permission/question/turn.failed/turn.ended）入 Outbox 并删除 256 槽 mpsc；`DedupeSpec.key_template` 未接入；`agent.notify` 真实入口（REST/MCP）仍走 legacy；`/metrics` 列名实查 |
| `2.2-W0-03` | 部分 | `6b03fc77` `RunnerRelayOpenParams` 携带 `chunkCount+bodySha256`，Runner 校验缺片/哈希不符回 `relay_chunks_incomplete`（Hub 映射 502）；chunk 序列化失败不再静默跳过；Runner `req_chunks` 30s TTL、64 MiB 全局限额、断连清空；Runner WS writer 控制帧 `out_rx` 先于中继 `relay_rx`；7 MiB 分片 E2E 断言 502 与完整性字段；`67a2fd41`/`7843aba4` `hub.ping`→`hub.pong` RTT 信息指标 + Hub 侧控制帧发送等待直方图 `berry_hub_runner_ping_send_wait_seconds`；`hub-sla` 对发送等待 p95≤50ms 门禁 + 集成测试 | 满载中继压力下实测 p99 留账（指标与门禁已上线）；独立 `/ws/v1/runner-relay` 归 W1-04 |
| `2.2-W0-04` | 部分 | `02650706` `OnFailure=berry-rust-alert-unit@%n` 精准 unit 失败告警 + `restore-drill --hub-bin`；`bceee92e` `POST /api/v1/notify/host-alert` + `hub-alert.sh` 经 Hub 非 ServerChan 通道兜底（ServerChan 额度耗尽时 SLA/unit 告警不再全丢，生产 `--test` 通过）；`5643a521`/`e57cba97` 自愈 watchdog、精确 unit 冷却与告警窗口 | AWS `47.130.2.49` `age` 加密 `rsync` 异地备份与滚动保留；`selftest.sh` 加密同步断言；周度演练 `/health 200` 留账；restore-drill 首次实跑；夜间 mysqldump `PROCESS` 权限警告；live blob 备份 tar `file changed as we read it` 一致性方案 |
| `2.2-W0-10` | 部分（主链已通） | 本批交付：根 `VERSION` + `check-version-sync.sh`；`berry-protocol::version` 纯结构（禁 `build.rs` 0 缓存失效）；`berry-hub`/`berry-runner`/`berry-cli` 叶产物 `build.rs` 注入 `BuildStamp`；`/health`（保 `"build"`）+ `GET /api/v1/version`；`runner.hello` 上报 `runtimeBuild`；`berry version` JSON；Web `__WEB_BUILD__` + `dist/version.json` + About 页展示；nginx `/version.json`/`index.html`/`sw.js` `no-store`；`build-release.sh`/`deploy-web.sh` 自动注入 `BERRY_BUILD_*` | 机器列表展示每台 `runtimeBuild` 详情、`shellUpdate.ts` 接入 `/version.json` 探针触发 `swRegistration.update()`、`web-swap.sh` 验 `/version.json` 200/`no-store`、移动端 `BuildConfig`/`xcconfig` 接线 |
| `2.2-W0-11` | 部分 | `aae80a36` 已落数据链与独立页：runner `host_health.rs` 采样（CPU%/load/内存/磁盘/uptime）、`ws_runner_heartbeat.rs` 将 `runner.heartbeat` 的 `hostHealth` 合并进 capabilities/`/api/v1/machines`、Web 新增 Settings →「机器状态」(`/settings/health`) 页面及测试 | 按新需求把 CPU/内存/磁盘/Uptime/更新时间展示接入 Settings →「设备」(`/settings/machines`) 每个 runtime 卡片（当前设备页仅设备/升级管理，不含健康指标）；补齐离线/无数据/过期态与自动/手动刷新；移动端设备页消费同源 `MachineDto.health` |
| `2.2-W1-06` | 完成 | `80663165` 指标驱动 SLA（p95/必需族/构建匹配）；`cde5056f` HTTP route latency 直方图；`7d571ded` ingest lag + append tx 直方图；`f683e98d` relay call/first-byte 直方图；`45c9f2cb` route 直方图 128 系列上限与标签归一测试；`e39e3735` hub→runner RPC latency 直方图（有界方法/结局标签）；`--metrics-file` 离线 SLA 注入（高延迟夹具退出 1）；`8dc58e6a` `BERRY_LOG_FORMAT=json` NDJSON 日志开关（current span 字段）；`f5523ca8` SQL 查询延迟直方图 `berry_hub_sql_query_duration_seconds{query=...}`（静态有界标签 + RAII QueryTimer）；`b85339b7`/`0debe059` OTLP/HTTP JSON 日志导出（`BERRY_OTLP_LOGS_URL`，有界队列 1024 + 2s/200 条批，本地 collector 投递测试通过） | 无（OTLP 采集端接入按部署环境设置 URL 即启用） |
| `2.2-W2-04` | 部分 | `473512b9` 原生推送平面：FCM v1 / APNs / relay / `berry-push-v1` E2E + `0043_native_push.sql`（含 `push_key`） | FCM 经海外 Runner 中继真机 E2E 与生产推送收据 |
| `2.2-W2-05` | 部分 | `21402a2c` 恢复 `berry-client-uniffi` 并对齐 core（含 `SqliteStorage`、PTY 等）；`1877168b` Android `:core:uniffi` 绑定；`aed743b9` slice 1 | 移回 `default-members`、清零 `lib.rs` 中 `block_on`/`thread::park`、接 `W1-07` 强类型 `TimelinePatch`、`macos-14` XCFramework CI 与杀进程恢复测试 |
| `2.2-W3-03` | 部分（**compat 已冻结**） | `1877168b`/`aed743b9`/`e5174eaf`/`33e80ef2`；`250f52a9`（`CoreHubStream.kt`）与 `abd8370e`（`CompatSessionRoutes.kt` 等 5,953 LOC）**按红队 FIX-02 立即冻结，禁止继续扩写兼容壳，待 `W1-07` 后直切 Rust Presenter 并物理删除** | 冻结 `android/.../data/compat/`；待 `W1-07` 落地后 Android/iOS 直消费 6 大 Presenter + 物理删 compat + `contracts/` 抽离 |
| `2.2-W3-05` | 部分 | `0c3032b8` `rescue.sh` 接 Rust `berry-runner`/nginx（见 §0.1） | OOB 真机救援演练留账；A3 巨石清零（现 **7 个** Hub/Store 文件 >1,500 行，含 `berry-hub/src/config.rs` 1,511 LOC） |

- **2027-01-01 · `2.2-W1-08` P10 进行中**：已合入 ①全平台采集（Claude/Codex/DSH/Pi）；②`hub.gateway.configure` 路由+key 下发与本机网关热载；③中继经服务 Runtime 小网关（新 Runner 能力门控，hub 不再直连上游）；④删除模型发现、连通性探活改一 token、迁移清 `discovered` 并默认全开；⑤Web 网关卡服务 Runtime + 移除发现按钮、模型弹窗首屏当前渠道展开、切换渠道分组页显示 Runtime 机器/协议/渠道名；⑥Pi ACP 采集。随后：launch plan 已切换为 Agent 进程只连本机网关 `/s/{sourceId}`（中转路由回 hub relay）；Android 已落服务 Runtime 选择/移除发现按钮/分组元数据，仍待完整渠道切换页；余 OpenCode/Cursor/Copilot/Agy 采集与 Web/Android/hub/runner 上线部署。

### 4.2 混版本双读与零停机回滚兼容窗矩阵（红队 FIX-10 硬门禁）

> `hub-rollback.sh` 只回滚二进制不回滚 MySQL 数据，且常存在滞后 Runner 混跑窗口。凡涉及落库格式、鉴权协议、OTA 包格式或独立 WS 的任务，一律严格遵守**两步发版**（先双读上线晋升 `last-good` 稳跑，再切写开关）：

| 任务 | 阶段 A（双读 / 双轨兼容窗 · 默认写旧） | 切阶段 B 前置门禁 | 阶段 B（切写新格式 / 关旧轨）与无损回滚 |
|---|---|---|---|
| **`2.2-W0-02`**（鉴权） | 先迁 `hub-smoke`/`load-smoke`/`terminal.ts`；`BERRY_ALLOW_QUERY_TOKEN=warn` + `BERRY_RUNNER_AUTH_MODE=dual` | `/metrics` `?token=` 连续 24h 为 0；主机 A/B 100% 完成 `auth enroll` | 切 `deny` + `per_machine`；异常改 env 回 `warn`/`dual` 重启即无损回滚 |
| **`2.2-W1-03`**（零复制） | 全 8 读路径上线 `LineageResolver`，默认 `BERRY_ZERO_COPY_FORK=0`（仍写物理前缀） | `hub-swap` 晋升 `last-good` 且零复制读回放测试 100% 绿 | 切 `=1` 停写物理复制（老二进制不会再被回滚到无 `LineageResolver` 版本） |
| **`2.2-W1-04`**（密钥环 + Relay WS） | `KeyCipher::open` 双格式解密（旧裸密文 + `v1||kid` AAD），默认 `BERRY_KEYRING_WRITE_V1=0`；`/ws/v1/runner-relay` 按 `separateRelayWs` 能力自动回落 | `last-good` 稳跑 48h；全网在线 Runner 均声明 `separateRelayWs` | 切 `=1` 并调 `/keys/rotate`；未升 Runner 自动回落 `/ws/v1/runner` 不断服 |
| **`2.2-W2-02`**（协同 OTA） | `runner.hello` 上报 `otaFormats:["raw","tar.zst"]` 与 `otaPubkeys`；先走 `raw` 轨道推 Stepping-Stone Runner | 全网活跃 Runner 均声明支持 `tar.zst` 与新公钥 | 发布 `tar.zst` 双二进制包 + 开默认 `BERRY_OTA_REQUIRE_SIGNATURE=1` + 原子双回滚 |

### 4.3 Workflow 全面复盘补充项（2027-01-01 · 只读审计 + 已修项）

> 来源：`workflow` 5 路只读审计（代码正确性、测试/门禁/台账、生产部署、计划完整性、风险/性能）+ 直接只读复核。以下均为关联任务下的**实现缺陷、运行风险或门禁缺口补项**，不新设计划号；状态随 §4.1 同步。

| 关联任务 | 复盘发现与已落地修复 | 仍需完成 / 出门口禁 |
|---|---|---|
| `2.2-W0-01` / `W1-06` | ① notice 水合把同批后续事件先折叠再重放，`UsageUpdated` 的 80/95/100% `context.overflow` 告警被吞 → `1b9e5be3` 只折叠 `seq < current.seq` 历史并补 MySQL 回归测试；② `deliver_notice` 用全局 tallies 差值判成败，legacy 并发通知可掩蔽失败 → `1b9e5be3` 改 `DeliverySummary` 按本条消息判；③ held 租约 300s 重启盲区、直接 Notice 不唤醒 worker、native_push 全失败误标 Sent → `4b83043d` 启动全量回收 / 唤醒 / 全失败 Err | 仍见 §4.1 W0-01 剩余：4 类 legacy 告警、256 槽 mpsc、真实 `agent.notify` 入口、`key_template` 去重；另：hub-sla 对 ping 指标缺样本未判失败、聚合计数无时间窗 |
| `2.2-W0-03` | `67a2fd41`/`7843aba4` 增加 Hub 侧 `hub.ping` 发送等待直方图 `berry_hub_runner_ping_send_wait_seconds` 并纳入 `hub-sla` p95≤50ms 门禁；生产实测 1,809 样本 p95≤10ms，RTT 慢样本归 runner 侧 | 满载中继压测下 p99 实测留账；`ping_enqueued` 单槽在积压时覆盖、try_send 失败无样本的盲区；旧 runner 混跑仍忽略完整性新字段（当前台两台已对齐 d4604ed7） |
| `2.2-W0-04` | `bceee92e`/`5643a521` Hub host-alert 兜底通道 + host 告警/自愈脚本安装；修复 SLA 失败告警因 ServerChan 5 条/日额度耗尽全丢的问题 | AWS 异地 `age` 备份、restore drill 实跑、mysqldump PROCESS 警告、live blob tar 竞争（`file changed as we read it` 已实际阻断一次备份换装） |
| `2.2-W0-06` / `W3-05` / 架构门禁 | **A3 检查器计数 bug**：`rust_prod_lines()` 只截到文件首个 `#[cfg(test)]` 行，`relay.rs:833` 的 `#[cfg(test)] fn machine_held` 使 2,517 行生产代码被计 832 行放行；按真实 `mod tests` 口径当前超限文件至少 `relay.rs` 2517、`turn.rs` 2073、`projection.rs` 1634、`client-uniffi/lib.rs` 1537、`ws_runner.rs` 1528、`state.rs` 1525；`wasm-pkg` 新鲜度门禁曾红（上游已 sync `pkg.source-hash`） | 修检查器 + 单独基线/拆分方案（不得静默放行）；`ws_runner.rs` 零余量；CI 纳入 wasm 新鲜度与 A3 真计数 |
| `2.2-W1-03` / `W1-06` | 生产 SLA 连续失败（12:23–14:09）根因：`list_tool_call_events_before_many` 无 LIMIT 全 epoch `JSON_EXTRACT` 扫写池（35k 行/9.7s）；`bceee92e` 改为 `tool.started` 类型索引找起点 + 主键 `[start,bound)` 限额读 `read_pool` + SQL timer，迁移 0045 补 `(session_id,epoch,event_type,seq)` 索引；16:40 SLA 恢复 OK，重启后 RSS ~135MB→随后增长观察 | 持续观察内存与 timeline p95；仍有 `thinking.settled`/`JSON_EXTRACT` 慢查询（`events.tool_lookback` 在重加载时 0.3–3s）；旧 unbounded 查询的等价回归/压测；`hub-sla` 需独立 fixture/CI 自测 |
| `2.2-W1-06` | 复盘中 `BERRY_LOG_FORMAT=json`、OTLP 导出、SQL/RPC 直方图、`hub-sla --metrics-file` 注入验证均通过；OTLP 未启用零开销 | OTLP 自放大/丢队列无计数/退出无 flush 的加固；`# TYPE` 行前导空格；`notice_outbox_pending` 不含 held；SQL timer 嵌套重复计时 |
| 运维/验证 | 生产每周 nightly backup 成功但 restore drill 从未执行；`hub-sla` 失败告警 4 次全部未送达（现已补 Hub 兜底）；Mac Home runner 曾落后 9 构建（现两台均 d4604ed7）；`/version.json` 仍由 nginx 返回 SPA HTML（Web 资产/nginx 需按 W0-10 接线） | 生产 `web-swap.sh` 验 `/version.json`、机器列表 `runtimeBuild` 展示；真实混沌：Outbox SIGKILL/满载 relay p99/DR 还原/OTA 篡改拒装；备份备份一致性 |

### 4.4 目标 G0 的机械门禁（零踩坑复发 · 每 PR / 每部署必过）

| 门禁 | 检查内容 | 失败处理 |
|---|---|---|
| **计划自洽 lint** | `berry-2.2-architecture.md` 章节目录中的支柱/任务/指标/Owner 决策数量与正文实际数量一致；§4 任务 ID 唯一且被 §4.1 台账合法引用；§4.1 `完成` 行含可解析 commit hash 与门禁/收据；链接可达；`docs/plans/berry-2.0-master-backlog.md` 仅保留指向 2.2 的指针与历史回执 | 阻断提交；不允许用“文字改绿” |
| **主线与脏树** | `main == origin/main == origin/rust-rewrite`（或处于显式 rebase 队列）；部署构建树 `git status` 无未提交改动；`BuildStamp` 注入完整 | 部署/合流拒绝 |
| **四端同源** | 发布后 `/health`（`build` 保留）、`/api/v1/version`、`/version.json`（no-store）、`runner.hello.runtimeBuild` 的 `gitSha/buildNumber` 一致；机器列表落后机器标红 | 自动回滚/阻断验收 |
| **证据化完成** | GitHub/本地门禁脚本实跑输出（非仅状态文案）；涉及生产必须附部署收据（`/opt/berry-rust/deploys.log`、BuildStamp、验收脚本输出）；涉及 UI/契约必须附件对应的 strict schema/golden/E2E | 任务退回 `部分` 并重开剩余行 |
| **契约漂移** | Rust schema 生成物、shared zod、Web/移动端类型、CLI/ToolTransport 接口字段 100% 对齐；新增/修改字段必须有 golden 解析用例 | 阻断合并 |
| **旧栈零回潮** | `core-bridge`/旧 TS 影子/`shared/`/`*-next`/旧 TS 工作流/旧 MCP/`BERRY_SESSION_TOKEN` 0 文件或 0 引用；compat 壳只减不增 | 阻断合并 |
| **台账诚实** | 每次事故/部分修复在 §4.1 或 §1.3/§4.3 记录；事故未被「口头闭环」；`未开始→部分→完成` 只能按门禁推进 | 评审打回 |

## 5. Berry 2.1（实测）→ Berry 2.2（硬目标）量化总表（25 项硬指标）

> 实测列冻结于 `db87af0a`（见页首）；当前执行基线 `eb396355` 与生产对账见 §0.1，不改写本表。

| 指标 | Berry 2.1 实测（`db87af0a`） | Berry 2.2 硬目标 | 机械门禁 |
|---|---|---|---|
| **浏览器 Wasm 体积（gzip-9）** | `566.5 KB`（553.2 KiB，余量 2.9%） | **两阶段单口径：`W1-02` 裸核 `≤ 420 KiB` → `W1-07` 含 Presenter `≤ 450 KiB`**（`ContentDeserializer = 0 B`） | `check-wasm-size.sh` + `twiggy` CI |
| **最小 `MessageDelta` 帧大小** | `636 B`（46.9% `null` 键） | **`≤ 300 B`**（0 冗余 `null`） | `berry-protocol` wire 体积单测 |
| **事件 Reducer 数量 / 分叉** | 3 套实现 / 6 处实测分叉 | **1 套（`berry-domain` 78/78）/ 0 分叉** | 78 变体跨层交叉回放测试 |
| **Fork / Rewind（50K 事件）** | 物理全复制 `O(N)` + 全局锁阻塞 | **逻辑 `epoch_cuts` `≤ 5` 行写 / p99 `< 50 ms`** | MySQL 8.4 集测 + 延迟断言 |
| **Notice Outbox 重试可靠性** | 冷却前置吞全部重试 + 7 类 P0 绕过 | **100% 事务入库 + 100% 500→200 重试送达** | Outbox 故障注入 E2E |
| **跨协议模型网关 TTFT / IR** | `10–180s` 假流式；丢图/签名/工具名 | **`≤ 500 ms` 真流式；16/16 无损 IR** | 4×4 Golden Codec + 流式延时测试 |
| **Runner 旧 MCP / 明文 Token** | `4,616 LOC` + 4 端明文 `SESSION_TOKEN` | **`0 LOC` 旧 MCP / `0` 明文 Token** | `grep` 硬门禁 + 4 端 CLI E2E |
| **OTA 供应链与协同换装** | 无签名 / 无 206 / 漏 `berry` CLI / 2 架构 | **全链 Ed25519 + 206 + 双二进制 + 4 架构** | CI 签名篡改拒装与双回滚演练 |
| **Web 入口块 / `core-bridge` / 废弃 Voice** | `1,097 KB` / `16.4K LOC` / `488 KB` | **`≤ 350 KB` / `0 LOC`（0 文件）/ `0 KB`** | Vite 体积门禁 + `check-architecture` |
| **Web TS 影子状态 & 遗留 `shared/`** | `23.7K LOC` 影子 + `58.9K LOC` `shared/` | **旧 TS 影子 `0 LOC`（`web/src/core/ ≤ 2K`、全站非 UI `≤ 8K`）/ `shared/` = `0 文件` / `*-next` = `0 文件`** | 目录存在性、0 引用与目录级 LOC 门禁 |
| **移动端 UniFFI 与原生推送** | 编译报错 `E0004`；0 `SqliteStorage`；0 APNs/FCM | **100% 核心对齐 + SQLite + APNs/FCM E2E** | `kotlinc`/`swiftc` CI + 真机 E2E |
| **多租户鉴权与密钥管理** | 单静态 Runner Token + 单静态模型密钥 | **Per-Machine DB 凭据 + RBAC + `v1||kid` 轮换** | 越权/伪造 403 集测 + 轮换测试 |
| **生产 DR 异地 RPO 与告警** | 同机明文（异地 RPO=∞）；OnFailure 静默 | **异地加密 RPO `≤ 24h`；100% 失败精准告警** | `selftest.sh` + 周度 `--hub-bin` 演练 |
| **CI 墙钟与 A3 巨石合规** | 45m 串行（`mysql:8.0`）；6 生产文件 > 1,500 行 | **`≤ 5m` 并行（`mysql:8.4`）；0 文件 > 1,500 行** | `rust-check.yml` + A3 硬阻断 |
| **Git 二进制 Wasm 污染与空刷** | 3 天 27 次提交写 **71.1 MB**；31 次 hash 48% 空刷 | **`0 MB` 二进制入库 / `0` 次无关 hash 空刷** | `build-wasm-pkg.sh` 闭环缓存 + gitignore |
| **工程防回归（接线/Env/防吞没/UI 视口）** | 6 项半成品潜伏；`architecture.md` 33 次冲突；4 浮层被裁 | **0 死代码未接线 / 自动生成 Env 文档 / 393px E2E 绿** | `-D dead_code` + `env-vars.gen.md` + Playwright 393px |
| **机器级 Runtime 目录访问与提权（P8 / #6）** | 强绑 `--workspace-root`/`BERRY_ALLOWED_ROOTS`；无权报错卡死 | **0 运行目录限制，一次启动全盘任意目录建会话 + 无权走 OS 提权** | 零 root 启动 E2E + `permission_denied` 提权引导测试 |
| **全栈纯 Rust 化与旧栈物理清零（#7）** | 残留 `core-bridge`/旧 MCP/`shared/`/`*-next/`/旧鉴权兼容 | **全栈业务核心 100% 纯 Rust；0 旧兼容壳 / 0 遗留旧栈** | 退役目录 0 文件 + 旧路由/旧 Token 0 命中门禁 |
| **全栈版本与构建可观测性（P9 / #8）** | 全端写死 `0.2.87`；无构建号/无构建日期/无前端更新感知 | **全端自动 `version+#buildNumber (gitSha·builtAt)` + API 版本 + `/version.json`** | `check-version-sync.sh` + 部署拒 `-dirty` + E2E 验 4 端展示 |
| **厚 Rust Core / 极薄端壳占比（P2/P6/P7 / #9）** | Web 非 UI `~105K` / Android `~85K+` / iOS `~35K` | **Web `~5–8K` / Android `~5–10K` / iOS `~4–6K`；含 Presenter Wasm `≤ 450 KiB`** | `berry-client-kernel`+`native` 分层 + 端侧非 UI LOC 与 Wasm 体积门禁 |
| **零踩坑复发 / 证据化交付（G0）** | 多处假闭环、过期总账、未决决策误标锁定、计划计数不一致 | **完成项 100% 有提交+门禁实跑+收据；计划计数/链接/台账 0 漂移；G0 门禁全绿** | 计划 lint（§4.4）+ A4 链接 + 台账提交可达校验 |
| **交付基线一致（G0 / L-12）** | 分支分叉 + 生产 Hub 落后 4 提交 + 两台 Runner 各代旧构建 | **`main=origin/main=origin/rust-rewrite`；hub/web/runner BuildStamp 同提交；0 脏构建；落后机器标红** | `check-version-sync.sh` + 部署拒 `-dirty` + 发布后四端 BuildStamp 校验 |
| **破坏性写栅栏正确性（G3 / L-13）** | 删/叉/退缺统一栅栏、活跃回合竞态、边状态残留 | **统一 `queue_gate` 写栅栏 + 乐观锁；并发 0 裂脑、0 死锁；checkpoints/resume/native/tasks 残留 0** | `session_fence` 并发/死锁/残留集成测试 |
| **契约端到端一致（G1/G2 / L-14）** | `relayMachineId`/三 agent 等 Rust↔zod↔UI 漂移、health 假绿 | **Rust 单源 → schema → TS/移动端/CLI 100% 字段对齐；配置变更清缓存/持久化清 key；无假绿** | schema 生成/差异校验 + strict zod golden + E2E 配置失效测试 |
| **Agent Runtime 零停机 A/B 升级（P12 / #11）** | 单进程覆盖需等全机空闲（主机 A 长期卡 `staged`），失败有离线黑窗 | **A/B 双槽 + `berry-shim` + Hub 双代际双活排水：新任务 ≤2s 切 B、在途忙回合 0 中断、坏 B 100% 自动回滚 A** | A/B 忙回合升级与坏 B 故障注入 E2E 门禁（§9.6） |

---

## 6. Owner 拍板定稿（11 / 11 全部已确认生效）

> 全部 **11 项** Owner 拍板均已正式确认并即刻生效（#1–#5 于 2026-12-31 逐项确认；#6–#11 于 2027-01-01 确认生效），作为全部 2.2 Wave 0–3 实施与验收的唯一约束口径。

| 决策项 | 关联任务 | Owner 拍板结论（全部已确认） | 落地约束 |
|---|---|---|---|
| **1. 旧鉴权与 `?token=` 退场** | `2.2-W0-02` | **✅ 已确认（2026-12-31）：立即切断 `?token=` 并将旧 HS256 JWT 降级为 `Caller::User`** | 生产 WS/SSE/Terminal 仅接受 `Authorization: Bearer` 与 30s `stream-ticket`；`BERRY_LEGACY_JWT_SECRET_FILE` 严禁再默认提权为 `Caller::Admin`，仅按其 `ns`/`uid` 映射至普通租户。 |
| **2. FCM 穿透国内网络出口** | `2.2-W2-04` | **✅ 已确认（2026-12-31）：复用海外 Runner / 节点中继出网** | 与现役 Telegram 中继一致，经海外节点/Runner 加密中继转发 FCM v1 请求，零新增独立代理机器。 |
| **3. 异地加密备份落点** | `2.2-W0-04` | **✅ 已确认（2026-12-31）：AWS `47.130.2.49` 备机 `age` 加密 `rsync`** | `nightly-backup.sh` 产出后先用离线公钥 `age` 加密，再通过免密 SSH `rsync` 同步至 AWS 备机并保留滚动保留期（异地 RPO `≤ 24h`）；私钥绝不落盘泉州中枢机。 |
| **4. OTA Ed25519 签名密钥策略** | `2.2-W2-02` | **✅ 已确认（2026-12-31）：生成全新 Ed25519 密钥对做双钥过渡轮换** | `ota_verify.rs` 支持 `[old_pubkey, new_pubkey]` 双钥验证窗；CI 接入新离线私钥签发过渡包携带新公钥，全网 Runner 完成换装后再退役旧 `ota-public.pem` 公钥（`13f77491…`）并开启默认 `BERRY_OTA_REQUIRE_SIGNATURE=1`。 |
| **5. Windows Runner 范围** | `2.2-W2-06` | **✅ 已确认（2026-12-31）：2.2 必选，同步交付 `windows-x64` 全套运行时** | Wave 2 必选补齐 Windows Named Pipe `ToolTransport`、Job Object 进程树强杀、Windows OTA 原子换装与 `host_health`，`rust-release.yml` 与 CI 锁死 4 架构矩阵（`linux-x64`、`linux-arm64`、`darwin-arm64`、`windows-x64`）。 |
| **6. Agent Runtime 目录与权限模型** | `2.2-W0-09` | **✅ 已确认（2027-01-01）：机器级常驻 Runtime，一次启动即可；不再需要“运行目录”，取消目录白名单，任意目录可读/可打开工作区新建会话；无权限走 OS 提权/授权** | 去掉 `--cwd`/`BERRY_WORKSPACE_ROOTS`/`BERRY_RUNNER_TERMINAL_ALLOWED_ROOTS` 作为默认限制（`workspaceRoots` 仅作 UI 快捷入口，可为空）；Hub/Runner 接受任意合法绝对路径 `cwd`；只校验路径合法性与存在性；权限不足返回 `permission_denied` + OS 授权入口（macOS TCC/FDA、Linux polkit/sudo、Windows UAC）；多租户隔离靠 per-machine 凭据绑定，不靠目录白名单 |
| **7. 彻底全面转 Rust，彻底淘汰旧栈** | 全部任务（`W2-03`/`W3-01`/`W3-02`/`W3-04`/`W3-06` 为终态门） | **✅ 已确认（2027-01-01）：全面迁移到 Rust，旧 TS 栈/旧实现全部物理淘汰；不留双轨、不留旧回退** | 终态门禁：`core-bridge` = 0 文件、旧 TS 影子状态 = 0 LOC、`shared/` = 0 文件、`android-next/ios-next` = 0 文件、旧 MCP 胶水/明文 `SESSION_TOKEN` = 0、旧 TS 栈与旧工作流 0 引用；业务逻辑/状态/协议/存储/数据层/CLI/Runtime 100% Rust（Wasm/UniFFI），仅 Web 与移动端保无业务逻辑原生呈现 UI；任何缺失功能在 Rust 层实现，禁止写回 TS/Bun/旧桥接 |
| **8. 全栈统一版本与构建身份系统** | `2.2-W0-10`（P9） | **✅ 已确认（2027-01-01）：建立 Runtime / 前端 / Hub / API 全端统一版本管理，自动追踪版本号、构建号、构建日期与短 SHA** | 根 `VERSION` 单一真源；Rust `build.rs` 与 Vite 编译期自动注入 `BuildStamp { version, buildNumber, gitSha, builtAt, channel, target }`，叠加 API/协议版本与无缓存 `/version.json`；设置「关于」与机器列表完整展示全部维度，部署脚本拒发 `-dirty`，彻底结束“反复部署但版本号一直不变”的盲区 |
| **9. 厚 Rust Core + 极薄 Web/Android/iOS 外壳** | `2.2-W1-07`（P2/P6/P7） | **✅ 已确认（2027-01-01）：双层 Rust Core（`kernel` + `native`）收编全部 6 大跨端 Presenter，Web/Android/iOS 压成极薄呈现壳** | `berry-client-kernel`（Wasm+UniFFI）输出 `TimelineRenderModel`/`SidebarViewModel`/`ComposerCapabilityModel`/`InteractionPresenter`/`Drafts&Outbox` 与增量 `TimelinePatch`，`berry-client-native`（仅原生）承接 SQLite/PTY/`PushDecoder`；严守 5 条端侧物理红线（滚动与 IME/重型渲染引擎/OS 服务/i18n 字典/视觉组件），将 Web/Android/iOS 非 UI 代码整体砍 80–90% 同时保 Wasm `≤ 450 KiB` |
| **10. Agent Runtime 随行模型网关（全平台采集 → hub 保管分发 → 本机连接 + hub 中继）** | `2.2-W1-08`（P10） | **✅ 已确认（2027-01-01）：每个 Agent Runtime 自带小模型网关；自动读取本机所有平台（Claude Code/Codex/DSH/其他 ACP 系）配置的渠道、密钥/令牌与模型清单，全部上报 hub 统一保管，由 hub 按渠道绑定的 Runtime 统一分发；真正发起上游连接永远在 Runtime 本机，调用经 hub 中继统一管理；模型全平台通用；模型在 hub 里按条/按名开关（默认全开）并可设主源优先级；只砍模型发现、保留探活；旧 discovered 模型清理** | 密钥全部上收 hub 密封（`BERRY_SECRET_KEY`）并按绑定 Runtime 下发（WSS，页面/日志不回显）；渠道绑定 Runtime 默认=上报机、owner 可改绑（推新撤旧）；Agent 只连本机 `127.0.0.1:18790`；hub 不直连上游；手工源保留（需选服务 Runtime）；采集刷新=启动/配置指纹变化/手动重读，指纹去重；平台配置是采集源唯一真相；Web/Android 先修 core 模式 owner 判定（不透明 token）让模型设置可见，Android 补 model-catalog 兼容路由 |
| **11. Agent Runtime A/B 槽位与双活排水零停机升级架构** | `2.2-W2-08`（P12） | **✅ 已确认（2027-01-01）：借鉴 Android A/B 分区思想，Agent Runtime 采用「磁盘 A/B 双槽 + 不可变引导壳 `berry-shim` + 进程双活排水切流（Drain & Cutover）」；A 进程继续跑完在途任务、B 进程升级验活后由 Hub 自动原子切流，B 异常则自动回退 A** | 坚持「磁盘 A/B + 进程双活排水、绝不强做活子进程/管道热迁移」边界；Hub 拆 `(machine_id, generation)` `active` + `draining` 双代际连接；`process.rs` 严禁误杀存活 `draining` owner 子进程；`model_gateway`/spool/`BERRY_TOOL_SOCK` 按代际物理隔离；macOS 保持固定签名身份避免切槽触发 TCC 弹窗；详设与三期验收门禁见 §9 |

---

## 7. 范围外、延后与不做清单（2027-01-01 复核）

| 项 | 处置 | 说明 / 再入条件 |
|---|---|---|
| **移动端整体**：`W2-04` 原生推送、`W2-05` UniFFI 对齐、`W3-03` 数据层换核、`W3-04` `shared/`+`*-next/` 退役 | **纳入 2.2 必达（Owner 2027-01-01 解除冻结）** | 依据 #7「彻底全面转 Rust、旧的全淘汰」：Android/iOS 数据层与内核全部经 UniFFI 迁到 Rust，原生推送落地，`shared/`、`android-next/`、`ios-next/` 物理删除；仅保留无业务逻辑的 Compose/SwiftUI 呈现 UI。§4 原 P0 门禁恢复生效。 |
| Post-2.1 三项：输入翻译、`teamState`、`agy` 专属 | **Post-2.2 / 明确非目标** | 低价值；`teamState` 若确认无人使用，连 `TeamPanel` 一并删除。 |
| `source_seq` 唯一/去重约束 | **不做（改文档删声明）** | 幂等已由 `event_id` 保证；加唯一约束会挡 runner 重启后 `source_seq` 复用。删除 2.0 总账里的「未做」声明（本批已订正）。 |
| `session_state.tools` 旧列 | **不专项；下次迁移顺手 DROP** | 0042 已清空数据（约 33 MB）；列保留是为了可回滚，不单开任务。 |
| 60s/900s 等运维细节、历史 2.0 回执 | 归各自 SOP/台账 | 不再在 2.2 计划里重复记账。 |

## 8. Web 布局原理 × ZCode 对齐专项（P6 子计划 · 2027-01-01 Workflow 对抗核验）

> **定位**：并入 2.2 计划，作为 P6「Web 极薄 React 呈现壳」的布局子计划；不改变 §3 十一大架构支柱（P1–P11）、§4 四波段 32 项编号与 §5 的 24 项硬指标。落地按 8.7 的 W0–W5 叠加进现有 Wave 0–3 验收门禁。
> **审计基线/方法**：2027-01-01 磁盘当前实现（`3e1066b7` 之后）；10-agent Workflow：3 路 ZCode 原理提取 + 5 路 Berry 现状审计并行 → 综合路线 → 对抗式核验；原始 8 份只读审计工件不随仓库提交。
> **编号说明**：本节 D1–D17 是布局专项决策编号，勿与 §2 的域 D1–D7 或 §6 的 Owner #1–#10 混淆；L-01–L10 铁律仍以 §1.2 为准。Berry 代码路径省略前缀 `web/src/`；ZCode 参考根目录为 `/Users/murongcheng/code/zcode-research/src/packages/ui/src`（文档在 `src/docs/ui`）。
> **待拍板**：8.9 的布局专项 D1–D17 尚未并入 §6 Owner 已确认 #1–#9；实施前按 §6 同一流程确认（尤其 D1/D3/D6/D7/D9/D10/D12/D15/D17）。

### 8.0 与现有 2.2 波段的挂接

| 布局专项波次 | 并入 2.2 波段 | 关联现有任务 | 说明 |
|---|---|---|---|
| W0 测基座 | Wave 0 并行准备 | `2.2-W0-05`、`2.2-W2-03` | 可控 matchMedia、真实 router/history、workspace mock 去盲区、解绑死子路由 |
| W1a 路由契约（可独立先发） | Wave 1/2 前置 | `2.2-W2-03` | P0-4 origin/search 吞键/SessionPage 误折叠/supersede 丢子路由 |
| W1b 首帧与 new-tab | Wave 2 | `2.2-W2-03` | P0-5(b) 首帧 gate、new-tab 路由 key、持久化边界 |
| W1c 历史与返回 | Wave 2 | `2.2-W2-03` | P0-5(a) push/Back/`leaveWorkspacePage`、P0-3 顶栏安全区/返回、P1-14 焦点所有权 |
| W1d LayoutMode 根因 | Wave 2 | `2.2-W2-03`、`2.2-W1-07` 边界 | P0-1 单一 mode、P1-1 宽度机制、P1-13 账本入 columns |
| W2 宿主与资源 | Wave 2/3 | `2.2-W2-03`、`2.2-W3-02` | P0-2 稳定宿主、terminal registry/`reattachKey`/释放、P0-6 余下 |
| W3 滚动 | Wave 2/3 | `2.2-W2-03` | P0-7 滚动生命周期、P0-8 自动跟随裁决、P1-6/P1-11/P1-12 |
| W4 同构 P1 | Wave 3 | `2.2-W3-02`、`2.2-W3-03` | tab strip/浮层/active 门控/ARIA/设置覆盖/nested-scroll 等 |
| W5 P2 + 决策 | Wave 3 封版前 | `2.2-W3-06` | P2 打磨与 D1–D17 落文档 |

---

### 8.1 核验裁决总览

#### 8.1.1 裁决统计

| 编号 | 原标题 | 裁决 | 一句话理由（详见 §2/§3） |
|---|---|---|---|
| P0-1 | 单一布局模式层 + 被覆盖根壳 | **采纳，修正 6 处** | 证据全部为真；但 `/sessions` 索引 main 并非可见缺陷；resolver 公式与“拖侧栏不翻转”原则自相矛盾；迁移清单混入非布局探针；DoD 的 rg 过宽；iPad vs 触屏笔电判据冲突；首帧 null 猜测会真 mount/unmount |
| P0-2 | 稳定工作台宿主 + keep-alive 所有权 | **采纳，改 2 处设计** | 证据为真；hub 身份方案应改 `reattachKey`（hub 契约“ids stay server-generated”）；unmount 不 disconnect 必须补 owner 过期/断连策略，否则 socket/PTY 无界泄漏；`closeTab` 释放需 store 事件桥 |
| P0-3 | 窄屏整页顶部 chrome 所有权 | **采纳，补 3 项遗漏** | 证据为真；补 docked aside 顶边安全区、page 模式 `SidebarShowButton` 压页、焦点所有权（拆 P1-14） |
| P0-4 | 路由↔状态对账契约 | **采纳，修正 3 处** | 证据为真（`origin=chat`、legacy 副作用、merge 丢意图、search 整体替换均已源码确认）；SessionPage 是 5 处不是 4 处；TanStack search 语义已读源码确认；建议把一次性意图迁出 URL |
| P0-5 | 历史语义 + new-tab key + 首帧 | **采纳，修正 2 处** | 证据为真（全仓 0 个 popstate 监听；但 TanStack 已处理 popstate，effect 1 已能响应 Back，不需要自建 window 监听）；首帧闪烁只在非 new-tab 时一帧且实际会 mount 后立刻 unmount（与 P0-2 叠加） |
| P0-6 | collapsed 分端 + width 单 owner + 清理 | **采纳** | 证据全部为真（含 904–964 区间任意 window resize 误收起 docked 面板；每 drag 帧 localStorage 写） |
| P0-7 | 聊天滚动状态生命周期 | **采纳，修正 4 处** | 证据为真；补：键盘 shrink 不产生 scroll（现有测试 1618 是假模拟）；路由恢复只在 `resetScroll !== false` 的导航；隐藏帧同时把 composer inset 归零；display:none 清 scrollTop 是 Blink 行为非全部引擎 |
| P0-8 | 自动跟随单一裁决 | **采纳核心，拆出 1 项降级** | pointer 边界、3 处直写 scrollTo、遮罩锁、scrollend 均成立且有效；但遮罩的 wheel/touch 说法偏重（scrim 不是 viewport 祖先，原生滚不动）；队列发送强制吸底属**行为决策**不是正确性 bug → 降为 D15 |
| P1-1 | 宽度约束机制 | **采纳** | 已核：920–1024 CSS 夹窄使 ARIA/End 失真是真问题；尾帧 holder 已核；`-748` 规则按 C1 是清理项 |
| P1-2 | Tab strip 收缩/溢出 | **采纳** | 内存编译 Tailwind v4 产物确认 `.flex-[1_1_9.75rem]`(idx 29014) 先于 `.shrink-0`(idx 29145) → shrink=0 胜出，60px 死 |
| P1-3 | 统一浮层 primitive | **采纳，修正 1 处** | overview toggle 失效（双 outside pointerdown）已核；`w-72` 被裁只在面板 <292px 才成立，真正问题是 `60vh` 非 dvh + 自动 focus 弹键盘 |
| P1-4 | 子表面按容器宽度 | **采纳** | 证据为真（TerminalTab OR 查询、composer 640、Header 可折行 + work status flex-wrap） |
| P1-5 | active 门控与激活刷新 | **采纳** | 证据为真（3 个 tab 不取 active；FileTab `enabled` 与 active 无关；iframe/Shiki 常驻） |
| P1-6 | Tab 状态入模型 + 滚动时机 | **采纳** | 证据为真（scroll key 无 mode；Changes/NewTab 无恢复；cleanup 依赖 `[sessionId]`） |
| P1-7 | Tab ARIA/焦点/触摸/16px | **采纳** | 证据为真（无 aria-controls/role=tabpanel；激活终端不 focus；hover-only 关闭；14px 输入） |
| P1-8 | 设置页覆盖保活 | **采纳（D12 条件）** | 路由 sibling 确认；补依赖：仅“从会话进入”才保活，深链直达不得强依赖 |
| P1-9 | nested-scroll 契约残留 | **采纳但缩小范围** | **剔除 DiffView:170（Radix Portal，在 `.chat-scroll-y` 外）与 ToolCard:437（3 个调用点全走 `inline scrollable`，非 inline 分支不可达）**；补：`.chat-scroll-y *` 同时隐藏了所有横向内滚动条（代码块/表格/mermaid） |
| P1-10 | 清理死路由/双实现/测试迁移 | **采纳** | 2327 行死页面 + 无 Outlet + 死 Provider 已核；补：workspace.ui.test 大量 mock（router/terminal）造成盲区 |
| P1-11 | composer 停靠带边界与安全区 | **采纳，修正 1 处** | inset 过宽/展开整屏/底安全区缺均核真；`hidden max-sm` 与“整页面板重叠”说法偏重（641–919 是 24rem 侧 sheet，且 page 打开时 chat 整体隐藏）→ 降小项 |
| P1-12 | 根壳永不滚动 | **采纳但缩窄** | **“new session/browse/share 依赖 document 滚动”不成立**（三者均已有 `app-scroll-y`）：只剩 login/错误页/索引/空态；原则仍成立，工作量小得多 |
| **P1-13（新）** | Bot ledger 第三侧表面 | **新增（重大遗漏）** | `SessionChatView.tsx:666` `sm:pr-[452px]` + `BotLedgerSheet` `sm:w-[440px]` fixed z-50：1400 视口 docked 工作台 + 账本 → chat 内容仅 ~40px，账本还盖住工作台栏；640–919 无断点适配。全 8 份报告未提 |
| **P1-14（新）** | 页面接管/面板焦点所有权 | **新增（重大遗漏）** | `overlayOpen` 置 chat `hidden+inert` 后焦点落 body，打开不迁移、关闭不还原；ZCode `RootWorkspaceContent` 明确写“exit 后恢复交互与焦点” |

#### 8.1.2 ZCode 引用勘误（原则成立，路径/行号需修）

- `WebRemoteControlMobileShell.tsx` 在 `Z: src/WebRemoteControlMobileShell.tsx`（顶层），**不是** `web-remote-control/WebRemoteControlMobileShell.tsx`；所引行号 17–57 / 114–143 / 172–196 / 190–241 均对得上。
- `docs/ui/*.md` 在 `/Users/murongcheng/code/zcode-research/src/docs/ui/`，不在 `packages/ui/src`；写作 `ZC: docs/ui/...` 更准确。
- `v4/timelineScrollAnchor.ts` 实为 306 行，`resolveFollowingAfterScroll`:57、`anchorActionAfterContentChange`:71、`reconcileFollowingForContentAnchor`:169（综合路线 写作 51-65 / 99-100 / 154-197，属行号漂移，原则无误）。
- `lib/chatSessionScrollMemory.ts` 核真：state 含 `wasPinnedToBottom`（:1-7）、LRU 200（:12）、key=`workspace::pane::session/task`（:40-66）。
- `docs/ui/chat-scroll-bottom-pinning.md:35-70`、`docs/ui/conversation-prompt-scroll-focus.md` 核真（enqueue 不触发、queue send-now 触发）。
- `styles.css:40-57` 的 `compact-web` 是 custom-variant（`width < 40rem` 且根无 desktop 平台类），不是“根节点 data 标记”；原则同向。
- `app-shell/animatedSidePanePanelModel.ts:55-115` 核真（pane min 240 / default 45% / `shouldRenderPreviewPaneHeavyContent`）。
- `terminal/sidePaneTerminalSessionRegistry.ts:151-218` 核真（registry + `attachDom/detachDom/releaseByPredicate/releaseStaleOwner`）。
- `side-pane-full-view/CONTRACT.md` 核真；且文档明确 **普通 Web/手机不提供 full-view 入口**（P2-7“本轮不做”理由更硬）。
- 未逐行复核：`lib/mobileTextInput.ts`（已抽查：767+coarse 仅管输入文本尺寸）、`workspaceSidebarResizeState.ts`、ZCode tooltip 部分（以 Berry 侧证据为准）。

---

### 8.2 已对齐原则（核验通过，保留不返工）

| # | 原则 | Berry 核验证据（已回读） |
|---|---|---|
| A1 | 会话只有一个纵向滚动根；根/文档在会话页不参与滚动链 | `HappyThreadView.tsx:855-860`；`index.css:439-445`（`:has(.chat-scroll-y)` 根锁定）；`index.css:447-452` |
| A2 | 工作台每个 Tab 唯一滚动根（`.app-scroll-y`） | `FilesTab.tsx:423`、`FileTab.tsx:445`、`ChangesTab.tsx:198`、`NewTabPage.tsx:216` |
| A3 | 用户滚动优先；被动增长不抢滚动/不杀惯性 | `HappyThreadView.tsx:181-206,250-264`；`HappyThreadEffects.tsx:114-139` |
| A4 | 离底停跟随、回底按钮、显式定位先退跟随 | `HappyThreadEffects.tsx:162-192`；`HappyThread.tsx:943-1005` |
| A5 | 前插/宽度重排锚点补偿；关闭浏览器自身 scroll anchoring | `HappyThreadView.tsx:220-243`；`HappyThreadHelpers.tsx:330-373` |
| A6 | 内层滚动盒手势豁免（`data-berry-nested-scroll` + `berry-inner-scroll` 成对） | `HappyThreadHelpers.tsx:128-136`；`ToolMessage.tsx:528-529`；`ToolCard.tsx:434-437` |
| A7 | composer 高度测量写 CSS 变量预留（方向对） | `FloatingComposerLayer.tsx:14-39` → `HappyThreadView.tsx:860` |
| A8 | 隐藏/覆盖面 `inert` + `aria-hidden`；不卸草稿/外壳 | `SidePaneHost.tsx:186-191,212-219,276-282` |
| A9 | 窄屏工作台 = 正常文档流整页（非 fixed/portal/backdrop） | `SidePaneHost.tsx:209-228`；`workspace.ui.test.tsx:351-405` |
| A10 | 动态视口高度链 + `viewport-fit=cover` + 顶部安全区单 owner（Berry 领先） | `web/index.html:5-8`；`useViewportHeight.ts:17-55`；`StatusStack.tsx:36-52` |
| A11 | 停靠宽度地板模型（`clamp(0px, calc(100% - 424px), width)`） | `SidePaneHost.tsx:195-200` |
| A12 | 停靠前容器实测 + 视口/屏幕兜底 | `SidePaneHost.tsx:249-262`；`SessionFilesPanel.tsx:66-89` |
| A13 | 侧栏拖拽 + 键盘 + ARIA + 持久化 | `useSidebarResize.ts:65-120,151-156` |
| A14 | Tab 模型（5 类、单例、new-tab 原地替换、关闭落邻居、最近关闭 8、overview 键盘） | `store.ts:416-618`；`SidePaneTabBar.tsx:103-183`；`TabOverviewPopover.tsx:121-200` |
| A15 | 终端不持久化 + host DOM 移动式保活（半套，见 P0-2） | `store.ts:210-212,255`；`terminalRegistry.ts:1-66` |
| A16 | 工作台 URL 深链/外部 Back 应用 store（Berry 领先，需补纯/互逆，见 P0-4） | `routeSync.ts:35-100,162-175` |
| A17 | NewTab 容器查询分列、工具栏 shed、聊天输入 16px、IME guard、终端紧凑键盘含底安全区 | `NewTabPage.tsx:216`；`SessionListView.tsx:890`；`HappyComposerView.tsx:817-818,1102`；`index.css:12`；`TerminalTab.tsx:525` |
| A18 | 浮动 composer 外壳指针透传；LRU 50 与持久化清洗；skip link/landmark/非 fixed 状态列 | `FloatingComposerLayer.tsx:45`；`store.ts:163-252,644-663`；`router.tsx:412-508` |

---

### 8.3 最终修正版 P0（正确性架构）

> 每条：**核验裁决 → 证据（已回读）→ 修正 → 改法与依赖 → 验收（能抓回归）**。

#### P0-1 单一布局模式决策层（LayoutMode）与被覆盖的根壳

**裁决：采纳 P0；修正 6 处（a–f）。**

**证据（已回读，全部成立）**
- 多套探针并存：`SessionFilesPanel.tsx:9-17`（1200 mql / screen≥1024 / `(hover:hover) and (pointer:fine)` / `maxTouchPoints===0` / UA 正则）、`:27-64`、`:66-89`（只订阅 mql+pointer 的 change）；`SidePaneHost.tsx:172,242-262`（再次 UA + 容器实测 + `containerWidth===null` 信任 mql）；`router.tsx:29,315-316`；`tailwind.config.ts:7-15`（split 920）；`index.css:823-832`（`100vw−424`）；`useNarrowViewport.ts:3`（640，却被 `SessionHeader.tsx:224-228` 注释成 “below the split breakpoint”）；`TerminalTab.tsx:70`（640 **OR** coarse）；`routes/settings/layout.tsx:30-47`（`lg:`=1024）；`reasoning.tsx:104`（`window.innerWidth < 768`，非响应式快照）；`useLedgerDesktop.ts:9`（640）；`ScheduleTimePicker.tsx:49,329`；`usePlatform.ts:73,86`。
- 触屏笔电/平板被否决：`SessionFilesPanel.tsx:35-38`（`maxTouchPoints===0`）+ 测试固化 `SessionFilesPanel.test.tsx:87-93`；UA 正则 `:17` 含 iPad 无 Macintosh → iPadOS 桌面站点漏判（C2 合并成立）。
- 断层：641–919px 根壳单栏（`split` 920 隐藏 nav → main flex），但 Header/作曲家/终端按 640 或桌面渲染；920–1023 会话分栏但设置 `lg` 单栏。均为真。

**修正（推翻/收缩 综合路线 的 6 点）**
- **(a) `/sessions` 索引 main 不是可见缺陷**：`router.tsx:419` nav 为 `w-full shrink-0`，main `flex-1 min-w-0`（:497）→ main 实得宽度 0，只是 DOM 里多一个空节点。从 P0-1 的“缺陷证据”里剔除，降为顺手条件清理（`mobileShell && isSessionsIndex` 时 main 不渲染）。
- **(b) resolver 公式与原则 P-3 矛盾**：P-3 写“停靠判定不被拖侧栏触发翻转”，但 P0-1 公式 `dockable = ... && mainWidth >= 744` 的 mainWidth 恰随侧栏拖拽变化：1400 视口侧栏拖过 472px 即 docked→page（并卸载 TerminalTab → 杀 PTY），拖回又回 docked。修正：**dock 判定主输入 = `shellKind + viewport + 持久化 sidebar/pane 宽度`（纯函数），拖拽期间冻结形态、pointerup 提交后再评估**；容器实测只用于“桌面站点手机/嵌入 WebView”校正（`shellKind==='mobile-web'` 时强制 single/禁 dock，容器严重不符时也可降级 single）。桌面窄容器（viewport<dock 阈值）维持 page-in-main 或自动收起面板，由 viewport+偏好决定，不随拖拽中间帧翻转。
- **(c) 迁移清单混入非布局消费者**：`ShareTurnDialog.tsx:729-733`（分享图导出宽度几何，不是页面布局）、`useTheme.ts:82`（iOS theme-color UA）移出；`ScheduleTimePicker.tsx:49,329`、`usePlatform.ts:73,86` 属**输入模态**（只决定键盘/焦点/16px），由 `inputMode` 输出消费；`reasoning.tsx:104` 的 `innerWidth<768` 是组件内部紧凑档，改为组件自身测量/`compact` 输出，不得再挂 `window.innerWidth` 快照。
- **(d) shellKind 判据要区分 iPad 与触屏笔电**：D9-A“触屏笔电允许 dock”不能顺带把 iPadOS（Macintosh+touch）判成桌面——否则 1366px iPad Pro 带触控板会 dock，与 C2“iPad 单栏”冲突。规则：Macintosh UA + `maxTouchPoints>1` → 判 **tablet-web**（single，不参与 dock；真实桌面 Windows 触屏笔电 UA 是 Windows + 触屏 → desktop-web，可 dock）。测试矩阵必须钉住这两个设备。
- **(e) 首帧必须等实测**：`SidePaneHost.tsx:262` `containerWidth===null || >=904` 在容器 800 时会**先以 docked 渲染整棵 aside（子组件挂载、effect 跑、TerminalView 可能 connect），useLayoutEffect 设 800 后同步重渲卸载**——虽不 paint，但已发生 mount+unmount（真实释放 PTY；`workspace.ui.test.tsx:407-445` 的 `waitFor` 掩盖了它）。修正：`wide` 要求 `containerWidth !== null` 且满足阈值（或 layout provider 提供同步初始测量），首帧不渲染 docked。
- **(f) DoD 的 rg 过宽**：`prefers-color-scheme`、`prefers-reduced-motion`、`display-mode: standalone`、输入模态的 coarse 查询是合法局部 matchMedia；DoD 改为：**“布局模式/停靠/单栏/断点”类 matchMedia、UA、screen、touch 否决只在 `web/src/layout/*` 命中**，白名单外 query 必须注释用途。

**改法（收敛后）**
1. 新建 `web/src/layout/`：`constants.ts`（`SINGLE=920`、`DOCK_MIN_VIEWPORT=1200`、`CHAT_MIN=420`、`HANDLE=4`、`PANE_MIN=320`、`PANE_DEFAULT=480`、`PANE_MAX=900`、`SIDEBAR_MIN=280/SIDEBAR_MAX=600/SIDEBAR_DEFAULT=420`、`COMPACT_TIER=640` 只作 resolver 子档）；`detectShellKind.ts` → `'desktop-web' | 'tablet-web' | 'mobile-web' | 'telegram'` + `inputMode` + 平台排除（compact-web 只排除桌面平台）；`resolveLayoutMode.ts`（纯函数，按上面 (b)(d) 输入输出 `{mode:'docked'|'page'|'single'|'boot'（未测量前）}`）；`LayoutModeProvider`（一次 mql 订阅 + 根壳一个 RO + `<html data-layout-mode data-shell-kind data-input data-compact>`）。
2. 消费方：`router.tsx`（SessionsLayout 只读 mode；`/settings` 用 mode 而非 `lg:`）；`SidePaneHost.tsx`（`wide = mode==='docked'`；删 `:172` UA）；`SessionFilesPanel.tsx`（导出迁 layout；删 touch 否决；screen 不参与）；`useNarrowViewport` 改读 `mode.compact`；`SessionHeader.tsx:224-242`（a11y focus 用真实单栏判据）；`HappyComposerView`（输入 16px 用 inputMode；工具栏 fit 用自身测量，见 P1-4）；`TerminalTab.tsx:70`（见 P1-4）；`useLedgerDesktop`（见 P1-13）；`ScheduleTimePicker`/`usePlatform` 读 `inputMode`。
3. 根壳 CSS 只消费 `data-layout-mode`/`data-shell-kind`；删除 `index.css:823-840` 的宽度二次夹（见 P1-1）。

**依赖/风险**：`router.tsx`、`SidePaneHost.tsx` 是并行开发热点，需先对齐在途改动；先落纯函数+表驱动测试，再逐 call site 迁；D9/D10/D11/D16 必须先拍板（阈值只能一套）。

**验收（能抓回归）**
- `layoutMode.test.ts` 表驱动：`shellKind × viewport(640/641/919/920/1023/1024/1199/1200/1327/1328/1400) × sidebarWidth(280/420/600) × paneWidth(320/480/900) × inputMode` → 断言 mode/columns/history 策略；**新增两行钉死**：Windows 触屏笔电 1440 → docked；iPad Pro 1366（Macintosh+touch）→ single；iPhone 桌面站点 980/1024（Macintosh+touch）→ single。
- 拖侧栏跨阈值：1400 视口连续 pointermove 420→600→420，断言 mode 拖拽全程不变（pointerup 后才重评），`TerminalTab` mount 次数=1。
- 首帧：容器实测 800、mql 1200 → 首 render 不得出现 `data-workspace-pane="docked"`（render 计数 spy，不靠 waitFor）。
- 真实根壳：`/sessions` 索引在 single 不渲染 main；`/settings` 在 919/920 与 1023/1024 翻转与会话一致（不 mock 路由）。
- 640–919：`SessionHeader` 的 a11y focus 生效（当前 640 断点失效）；作曲家/终端在该区间不渲染桌面形态。
- e2e：412×915、980×800 desktop-site UA、1280×800、1440×900、iPad 1366×1024；断言 `data-layout-mode` 且 `documentElement.scrollWidth <= innerWidth`。

---

#### P0-2 稳定工作台宿主 + keep-alive 资源所有权（终端身份/释放）

**裁决：采纳 P0；修正 2 处设计（hub 身份、owner 生命周期），补 1 个依赖（store→registry 桥）。**

**证据（已回读，全部成立）**
- 换根卸载：`SidePaneHost.tsx:173-205`（`<>handle, aside`）vs `:212-228`（`<div page>`）；`content`（:144-170）两分支各渲染一次 → `effectiveWide` 翻转（窗口跨 1200 mql/容器跨 904/拖侧栏/首帧测量）即整棵 Tab 子树卸载重建。`FilesTab`/`ChangesTab`/`FileTab` 的本地 state（搜索词、source、displayMode）与滚动全在子树内 → 一并清零。
- 终端资源在组件：`TerminalView.tsx:37-135`（xterm/fit/canvas 创建；`:118-126` cleanup dispose）；`TerminalTab.tsx:262-269`（unmount → `releaseTerminalHost`）、`:336-343`（unmount → `disconnect()` → `useTerminalSocket.ts:235-242` → `CoreTerminalClient.close()` → `closeSocket(true)` 发 `terminal.close`，hub 杀 PTY）；registry 仅保 host+**脱文档** stash（`terminalRegistry.ts:12-28`）。
- 隐藏终端仍 connect/误 fit：`TerminalTab.tsx:316-325`（`handleResize` 不看 active；`connectOnceRef===false` 即 connect）；`TerminalView.tsx:79-85,128-131`（RO/mount rAF 无条件 fit→onResize，0 尺寸也报 cols/rows）；`TerminalView` 挂载在 `display:none` 的 Tab body 里（`SidePaneHost.tsx:153-156`），stash 为 detached 节点也会触发 RO 0 尺寸 fit。
- 身份：`core-bridge/terminal.ts:455-473` `sendOpen` 只发 `{sessionId, cols, rows, reattach:true}`，**不带任何 id**；`terminalIdHint`（`:189`）只在 `requestedTerminalId` getter，从未发送；hub `rust/crates/berry-hub/src/terminal.rs:462-489` 在 `running && session_id== && owner==principal && detached_at_ms.is_some()` 里 `max_by_key(last_activity_ms)` 选一个——两终端并发重连/刷新恢复时可能对调 PTY。hub 文档 `:43-49` 明确“**ids stay server-generated: a page never names the terminal it comes back to**”，且断线后 PTY 保留 10 分钟（sweeper）。
- 刷新语义相反：`store.ts:210-212,254-258` terminal 不持久化；但断线 hub 留 PTY 10 分钟 → 刷新即孤儿（直到 sweeper）；而切会话/换根却主动 `terminal.close`。
- 清理：`store.ts:644-663` LRU 超 50 只 `stores.delete` 不释放；`disposeWorkspaceStore`（`:665-667`）生产无调用者（rg 仅测试）；`sessionWorkspacePaths`（`:264-271`）只增不减；`reopenClosed`（`:597-618`）不走 `findSingletonTab` → 可重复 Files/Changes/File；`parsePersistedWorkspace`（`:240`）只对 file 去重。

**修正**
- **(a) 不要“客户端指定 terminalId”**：改 **`reattachKey`**——客户端为每个 terminal Tab 生成稳定 opaque key，`terminal.open` 携带 `reattachKey`；hub entry 记录它，reattach 时 `reattachKey == && session_id == && owner == && detached` 精确匹配（无 key/找不到再回退“最近活动”或新建，保持向后兼容），`terminalId` 仍服务端生成。同时服务：同页并发重连（网络闪断两终端）、未来 D7-A（刷新恢复）。
- **(b) unmount 不 disconnect 必须配 owner 生命周期**：若 `TerminalTab` 卸载只 detach、不关 socket，则切会话 A→B 后 A 的 socket/PTY 永久活着（hub 只在**连接断开后** 10 分钟回收）→ 无界泄漏。registry entry 需带 `{owner:{sessionId, clientNamespace}, detachedAt, wsConnected}`：
  - 显式关 Tab / closeOther / closeAll / 会话删除 → 立即 `release`（发 `terminal.close`）；
  - 因会话切换或宿主换根导致的 detach → **只断开 socket**（不发 close；hub 保留 PTY 10 分钟并标 detached，按 `reattachKey` 回来）或进入 owner 闲置超时（如 10 分钟）后 release；禁止“既不断 socket 也不超时”的中间态；
  - `pagehide` 按 D7 二选一（B：显式 close；A：靠 hub 10 分钟 + 持久化 reattachKey）。
- **(c) store→registry 释放桥**：`closeTab/closeOtherTabs/closeAllTabs` 在 `store.ts`，不能直接 import registry（避免环依赖）；做成 store 变更订阅/回调（`onTabClosed` 或 workspace 层订阅 `tabs` diff → `releaseTerminalsForMissingTabs(snapshot)`），并让 LRU 淘汰、`disposeWorkspaceStore` 调同一套清理（同时删 sessionStorage key、删 `sessionWorkspacePaths` 项、释放 registry、清该会话 chatScrollMemory）。
- **(d) 首帧 docked 猜测**由 P0-1(e) 修；否则首帧已产生一次 mount/unmount。

**改法（落地顺序）**
1. `SidePaneHost` 抽 `WorkspacePaneFrame`：同一 `<aside data-workspace-pane>` 元素树位置不变，mode 只切 class/style（docked：`shrink-0` + width clamp；page：`flex-1 w-full`；chat 列 `hidden/inert` 保持）；handle 作为条件兄弟；`content` 恒定 keyed 位置。
2. `terminalRegistry` 升级为资源所有者（API 至少 `acquire(tabId,{sessionId,reattachKey}) / attachDom(tabId,wrapper,visible) / detachDom(tabId) / fit(tabId) / focus(tabId) / release(tabIds) / releaseBySession(sessionId) / releaseStaleOwner(now)`）；xterm/fit/addons/socket 创建从 `TerminalView`/`useTerminalSocket` 移入 registry；`TerminalView` 变纯渲染容器（或保留 xterm 但由 registry 持有实例）。
3. 可见性门控：`visible = active && expanded && session.active` 才 fit/onResize/focus/首次 connect；首次 connect 延后到可见且拿到非零尺寸；`attachDom` 后显式 fit 一次。
4. `reattachKey` 协议：web `sendOpen` + `store.makeTab` 生成稳定 key；hub entry + reattach 匹配 + 测试。
5. 单例规范化：`reopenClosed` 先 `findSingletonTab`（存在则激活合并）；`parsePersistedWorkspace` 对 files/changes 去重；所有入口走同一 `normalizeWorkspaceTabRequest`。
6. 上限与诊断：terminal 数量上限 + LRU 释放最久未激活；registry 暴露 counts 到诊断面；file 预览上限可选（D13）。

**验收（能抓回归）**
- `workspace.ui.test.tsx`：不要只 mock `TerminalView` 为 div 后数 mount；用带 `useEffect(()=>{mounted++},[])` 的假 TerminalTab 断言 `wide↔page` 切换和 A↔B↔A 会话切换时 `mounted` 只 +1 且 `release`/`disconnect` spy 未因换根调用；FilesTab 搜索词/滚动与 ChangesTab source 翻转后不丢。
- `terminalRegistry.test`：隐藏挂载不 connect；不可见 RO 不 fit；可见后 fit 恰一次；detach→socket 断开但不发 `terminal.close`；超时后 release；显式 closeTab 发 `terminal.close`。
- hub Rust 测试：两 terminal 同 session+owner 并发 `reattach:true` 各带不同 `reattachKey` → 各回原 PTY；无 key 时回落旧行为；不同 owner 不串。
- 清理：删除会话 / LRU>50 / notFound / merged / 关闭 tab → store+sessionStorage+registry 全清；恢复含已删 session 的持久化 tab 被丢弃；Files 关→重开→overview 再重开旧记录 → 仅 1 个 Files。
- 刷新（D7-B）：pagehide 后无孤儿 PTY（hub registry 断言）；D7-A：刷新后按 reattachKey 回原 PTY。

---

#### P0-3 窄屏整页接管的顶部 chrome 所有权（safe-area + 显式返回 + 边缘 chrome）

**裁决：采纳 P0；补 3 项遗漏（docked 顶边、page 模式 `SidebarShowButton`、焦点→P1-14）。**

**证据（已回读）**
- `overlayOpen` 时 chat 列 `hidden` + `inert`：`SidePaneHost.tsx:268,276-282`。唯一顶部安全区消费者 `SessionHeader.tsx:496` 随列隐藏；`StatusStack.tsx:36-52` 只写 `--route-safe-area-top` 不做 padding。
- page 顶栏 = `SidePaneTabBar.tsx:262-266`（`h-12 ... px-1.5`，无 `env(safe-area-inset-*)`；`index.html:7` 有 `viewport-fit=cover`）。
- 无显式返回：唯一收起入口 `SidePaneTabBar.tsx:384-396`（`h-8 w-8` `PanelCollapseIcon`，aria-label=workspace.tabs.collapse）；`SessionHeader.tsx:499-517` 返回箭头随 chat 隐藏。
- 底部安全区：仅 `TerminalTab.tsx:525`；`FilesTab.tsx:423`、`FileTab.tsx:445`、`ChangesTab.tsx:198`、`NewTabPage.tsx:216` 无；chat 作曲家 `HappyComposer.tsx:600` `pb-0`(iOS PWA)/`pb-3`、`HappyComposerView.tsx:808-809` 无 `env(safe-area-inset-bottom)`；`FloatingComposerLayer` 也无。
- **遗漏 1（docked 顶边）**：docked 分支 `aside`（`SidePaneHost.tsx:186-203`）顶边 = `main` 顶部，不消费 `--route-safe-area-top`；iPad PWA 等 `env(safe-area-inset-top)>0` 的宽屏场景，aside 的 tab 栏与 chat 的 SessionHeader 不在同一水平带。
- **遗漏 2（page 模式边缘 chrome）**：`SidebarShowButton`（`SidebarToggle.tsx` + `index.css:868-880` `absolute top:50% left:0 z-20 w-9 h-12`，类 `hidden split:flex`）在 `?sidebar=hidden` 且 viewport≥920 的 page 模式下浮在页面左中（压在文件树/代码行上）。它是 `main` 级 chrome，不受 chat `hidden` 影响。
- **遗漏 3（焦点）**：见 P1-14。

**改法**
1. `SessionWorkspaceLayout` 层单 owner：`--route-safe-area-top` 由 layout 按“当前最顶可见层”消费——chat 可见时 `SessionHeader` 消费（现状），page 时 page 顶栏消费；docked 时让 `SessionHeader` 与 aside 的 tab 栏共用同一 top 高度（例如 aside `pt-[var(--route-safe-area-top)]` 且 `SidePaneTabBar` `h-12` 不变，或两者同处一条 flex 顶带）。**不双计**：同一时刻只有一个元素消费该变量。
2. `SidePaneTabBar` 增加 `variant="page"`：显式 `ArrowLeft` 按钮（本地化 aria-label “返回会话/聊天”，调用统一 `leaveWorkspacePage()`（P0-5））；标题显示当前 session 标题（从 store/session 取，不依赖被隐藏的 SessionHeader）；折叠图标保留在 docked 语义。`SidePaneHost.tsx:107` 过时注释删。
3. 底部安全区：page 容器（scroll root **外**）统一 `pb-[env(safe-area-inset-bottom)]`，使滚动视口底边止于 home indicator 之上；composer 层在 `FloatingComposerLayer` 统一 `padding-bottom: env(safe-area-inset-bottom)`（计入 `--berry-composer-inset`，见 P1-11）。各 Tab 滚动根无需各自重复。
4. page 模式下 `SidebarShowButton` 不渲染（或并入 page 顶栏左侧，与返回按钮合并为同一导航控件）；docked/single-chat 保持现状。

**验收**
- `workspace.ui.test.tsx`：overlay 下 page 顶栏含 `--route-safe-area-top` 消费（class/style）；存在 return 按钮，点击 → `collapsed=true`、chat 移除 `hidden`/`inert`；StatusStack 有 banner 时不双计。
- docked：注入 `--route-safe-area-top: 24px` 断言 aside 内容起点与 SessionHeader 顶部对齐。
- page 模式 + `?sidebar=hidden` + viewport 1000：`SidebarShowButton` 不存在（或在顶栏内）。
- 底部安全区：page 容器/composer 层消费 env（静态 class 或 env mock）；iOS PWA 手测（刘海/home indicator）。
- 真机/PWA：page 顶栏不被状态栏覆盖；最后一行不被 home indicator 遮挡。

---

#### P0-4 路由↔工作台状态对账契约（纯解析、互逆、单义字段、search 合并）

**裁决：采纳 P0；修正 3 处（navigate 计数、意图字段迁出 URL、TanStack search 语义已核实）。**

**证据（已回读，全部成立 + 源码级确认）**
- `origin=chat` 伪造：`routeSync.ts:148`（`active.mode === 'file' || active.origin === 'chat'`）；`FilesTab.tsx:267`、`NewTabPage.tsx:88`、`ChangesTab.tsx:142-148` 只传 `mode:'file'`（不传 origin），合法 chat 来源只来自 `SessionChatView.tsx:438-444`。`useAppGoBack.ts:59-79` 据 URL `origin` 决定回 chat 还是 `/files`；`FileTab.tsx:223` 用它当 `pureBrowseMode`。
- 解析不纯/不互逆：`routeSync.ts:49-66` 无 `tab` 时读并**移除** legacy `berry-files-tab`（`store.ts:148-156`），默认 Changes；投影永远写 `tab=directories`（`:126-129`）；`SidePaneHost.tsx:71` 每次 location 变化都 `consumeLegacyPreference:true`。`parseWorkspaceLocation:69-92` 不校验 path（`isValidWorkspacePath` 只在 `store.ts:196` 恢复时用）→ 非法 path 本次可开、刷新消失；空 path 返 chat 但 URL 仍 `/file`。
- 单例合并丢意图：`store.ts:434-445` 只合并 files.query/changes.source，不更新 file 的 `mode/origin`，不清旧 query（file 同 path+staged 命中后沿用旧 mode/origin）。
- search 整体替换：已读 TanStack `router-core/dist/esm/router.js:1141-1146`：`search` 传对象时 `functionalUpdate(dest.search, search)` 直接整体替换；`SidePaneHost.tsx:90-96` 传 `search: projection.search` → 吞掉 `outline/messageId/messageQuery/pendingRequestId`（`router.tsx:818-832` schema）及 `sidebar=hidden`（后者靠 `router.tsx:317-330` 事后再补）。另：child route 的 `validateSearch`（`router.tsx:836-910`）返回 `{tab,query}` 等**不会**裁父字段（`router.js:1015-1017` Object.assign 累加）→ 不是 schema 问题，纯粹是 navigate 替换。
- SessionPage 导航：**5 处**而非 4 处——`SessionPage.tsx:453-458`（解析 session id 后 replace）+ `:712-719, :721-728, :730-741, :743-750`（4 个 consume handler：outline / pending / message / searchTargetDismissed），全部 `navigate({to:'/sessions/$sessionId', replace:true, resetScroll:false})` 不带 search → 若在 `/files` 上触发，effect 1 见 chat intent → `collapsePanel()`（`routeSync.ts:162-165`）。
- supersede/merged：`router.tsx:560-592` 只带 `sessionId` → 子路由（`/files`）与工作台 search 丢，旧 store 留缓存。
- 路由级 scrollRestoration 双轨：`router.tsx:1102-1103` + `lib/scrollRestorationKey.ts:19-40`（条件详见 P0-7）。

**修正与改法**
1. `routeSync.ts:148`：只按 `active.origin === 'chat'` 投影；`FileTab.pureBrowseMode = tab.mode === 'file'`；`useAppGoBack` file 分支继续看 URL `origin`（修后单义）或直接看 store tab；`origin` 只来自 chat 链接。
2. 解析去副作用：`consumeLegacyPreference` 从 `parseWorkspaceLocation` 删除，改为启动一次 `migrateLegacyWorkspacePreferences()`；裸 `/files` 默认与投影一致（`directories`）或路由 schema 缺省规范化并让投影同步；`path` 校验前置（非法/空 → chat intent 并 canonicalize 回 `/sessions/:id`）。
3. **一次性意图迁出 URL 共用空间（推荐）**：`messageId/messageQuery/pendingRequestId` 是“消费一次”的导航意图（ZCode `lib/settingsNavigation.ts` one-shot intent 模型），现与工作台 tab search 共用 URL；建议迁到 `SessionPage` 级一次性 state/`router.history.state`，search 只留 `outline/sidebar`。最低限度：`SidePaneHost` projection navigate 用函数式 `search: prev => ({...onlyWorkspaceKeysFrom(prev), ...projection.search})`；`SessionPage` 4 个 consume handler 只清自己消费的字段（`search: prev => omit(prev,[key])`，不改 pathname）。
4. `store.mergeSingletonRequest`：命中 file 时覆盖 `mode/origin`；files/changes 请求未带 query/source 时显式清空旧值；无法合并的差异按新的稳定 key 开新 tab（key 是否含 mode 需拍板）。
5. supersede/merged 重定向：构造目标 URL 时保留当前子路由后缀（`/files|/file|/terminal`）与工作台 search；迁移/拷贝旧 session store tabs 到新 id（或显式 dispose 旧 id 并把“切新会话默认收 panel”写进文档）。
6. `projectWorkspaceState`/`workspaceTabRouteKey` 与 parse 建立属性测试表（含 new-tab，见 P0-5）。

**验收**
- 属性测试（枚举 variants：files/changes/file diff|file、staged 有/无、origin 有/无、query 有/无、new-tab）：`normalize(parse(project(s))) === normalize(s)` 且 apply 一次后不再触发 project→navigate。
- `FilesTab` 预览 → URL 无 `origin`；`useAppGoBack` 回 `/files?tab=...&query=...`；chat 链接 → `origin=chat` → 回 `/sessions/:id`。
- 在 `/sessions/s1/files?tab=directories` 触发 messageId/outline/pending consume → URL 仍 `/files?...`、`collapsed=false`（**直接断言 navigate 的 search 合并**，不只测 handler 被调）。
- 开合工作台后 `outline`/`sidebar` search 保留；非法 path 深链被 canonicalize；supersede 后子路由保留 + 旧 store 被迁移/释放。
- legacy pref：首次启动迁移一次；之后 parse 不再 removeItem（spy `localStorage.removeItem` 次数 ≤1）。

---

#### P0-5 导航历史语义 + `new-tab` 路由 key / 首帧对账 / 持久化边界

**裁决：采纳 P0；修正 2 处（popstate 实现方式；首帧描述）。**

**证据（已回读）**
- 投影一律 `replace:true`：`SidePaneHost.tsx:84-97`；打开入口只写 store：`SessionChatView.tsx:433-447,464-466`、`useSessionWorkspacePanel.ts:14-27`、`SessionHeader.tsx:604-616`；**全仓 `rg popstate` 0 命中**（App.tsx:400 是 URL 清洗）。
- 结果：手机浏览器 Back 从 `/file` 的 history 直接离开会话（从未 push）；Telegram `App.tsx:222-238` 走 `useAppGoBack`（`useAppGoBack.ts:83-90`）→ 回 `/sessions/:id`（file 还受 P0-4 origin 误判）。
- `new-tab`：`routeSync.ts:22-23`→'chat'；`projectWorkspaceState:104-110`→chat；持久化保存 `collapsed:false` 与 new-tab（`store.ts:335-352,350`）；`setCollapsed(false)` 空 tabs 会造 new-tab（`store.ts:620-626`）；`SidePaneHost.tsx:68-69` 把 new-tab 当 `currentKey='chat'`，`parse('/sessions/id')` 同为 'chat' → `:74` 早退 → 不折叠 → `overlayOpen`（:268）成立 → 窄屏纯 `/sessions/id` 全屏 NewTabPage（逐行推演确认）。
- 首帧闪烁：非 new-tab（files/changes/file/terminal）时 store 恢复 `collapsed:false`，effect 1 是 `useEffect`（paint 后）→ 首帧 `overlayOpen=true` 渲染整页/停靠 200ms 过渡，再折叠；**且该帧内部子树已 mount**（与 P0-2 叠加）。
- 进入会话不恢复“上次展开”：URL 对账即 `collapsePanel()`；无 per-session 展开偏好。

**修正**
- **(a) 不需要自建 `window.popstate` 监听**：TanStack Router 本身监听 popstate 并更新 location；`SidePaneHost` effect 1（:62-81）对 locationKey 变化已把 chat intent 应用为 `collapsePanel()`，projection effect 2 因 `routeIntentKeyRef` 已同步而不会回写（源码推演）。push 落地后浏览器 Back 自动工作。需要补的是：push 时的 `history.state` 标记（区分“由 chat 进入”与“深链直达”）、`leaveWorkspacePage()`（栈顶由 push 而来 → `history.back()`，否则 replace 回 chat）、Telegram BackButton 改调同一 `leaveWorkspacePage()`（先关 page/折叠，再退路由）。注意 push 后默认 `resetScroll:true` → 触发路由 scroll restore（见 P0-7），影响工作台 tab 滚动 owner，需一起设计。
- **(b) 首帧对账**：`getWorkspaceStore(sessionId, initialIntent)` 构造时按当前 location 解析初始 collapsed/active；或 `SessionWorkspaceLayout` `useLayoutEffect` 对账 + gate 渲染（ready 前不渲染展开工作台）。`new-tab` 需要独立 route key：加 URL 表示（`/sessions/$id/new-tab` 子路由或 `?tab=new`），让 `project(new-tab)` 与 `parse` 互逆；或规定 active=new-tab 时持久化写 `collapsed:true`。推荐前者（可分享/可 Back）；**引入子路由时**路由表、`getScrollRestorationKey`、`useAppGoBack` 父路径、测试同步。
- **持久化边界**：sessionStorage 存 `{tabs, activeTabId, dock:{width, collapsedPreference}}`；“页面是否打开”在 page/single 由路由派生、在 docked 由偏好派生；恢复时校验 session 仍存在（P0-6）。

**验收**
- 首帧：`/sessions/s1` + sessionStorage 持久化（4 种 active × `collapsed:false`）→ 首 render 断言无 `workspace-narrow-overlay`/docked 展开（render spy，不靠 waitFor）；new-tab 独立 key round trip。
- 历史（真 TanStack memory/browser history 集成）：`/sessions/s1` → 打开 `/file` → `history.length`+1 → 浏览器 Back（popstate）→ 面板折叠、URL 回 `/sessions/s1`；工作台内切 tab 不增历史；深链直达 `/file` 后 Back 回 `/sessions` 或列表；`leaveWorkspacePage` 的 push/replace 两分支。
- Telegram BackButton 与浏览器 Back 序列一致（list→chat→file→back→chat→back→list）。
- 旋转/断点切换不丢 active tab 与历史条目。

---

#### P0-6 状态模型：collapsed 语义分端 + width 单 owner + 持久化/清理边界 + auto-collapse

**裁决：采纳 P0；维持 综合路线 写法（证据逐条复核为真）。**

**证据（已回读）**
- 单一 `collapsed` 跨两种语义：`types.ts:59-65`、`SidePaneHost.tsx:143,172-229,268`；`useSessionWorkspacePanel.ts:25` `active = !collapsed && tabs.length>0`。
- `width` 双 owner 且每帧写盘：`SidePaneHost.tsx:118`（所有形态都实例化 hook）、`:122-125` 每帧镜像 → `store.ts:631-636` `writeStoredWidth`（每次 `localStorage.setItem`）；hook 自己拖拽时不写（`useSidebarResize.ts:151-156`）→ 每帧写盘责任在 store 镜像；`store.width` 无其他消费者（rg 核过）。常量两处：`types.ts:93-95` 与 `SessionFilesPanel.tsx:19-25` 重复 320/900/480。
- auto-collapse：`SidePaneHost.tsx:129-141` 任意 `window.resize`（高/键盘/方向）立即按 `#session-workspace-chat` 宽度 `<480` 收起并 `setCollapsed(true)`（持久化）。在 docked 且 chat 被 clamp 到 420–424（container 904–964，或 pane 拖到 900）时，**任何 window resize 都把停靠面板收起**；无防抖，无 wide/overlay 守卫、无“仅宽度变化”。
- 清理：`disposeWorkspaceStore`（`store.ts:665-667`）生产 0 调用；LRU（`:657-661`）只 delete；`sessionWorkspacePaths`（`:264-271`）只增不减；`sanitizePersistedTab`（`:163-252`）不校验 session/文件存在。

**改法**
1. 状态拆分：`WorkspaceState = { tabs, activeTabId, recentClosed } + dock:{collapsed,width}（仅 docked 偏好，persist 只存偏好）+ pageOpen 由路由/历史派生`；`collapsedPreference`（可选，按 owner/session，D3）。
2. 宽度单 owner：推荐 `useSidebarResize` 持状态、由 `SidePaneHost` 把 `width` 交给 resolver；**删除 `SidePaneHost:122-125` 镜像与 `store.ts:631-636` 写盘路径**（或 `store.setWidth` 只在提交时调用一次）；仅 `mode==='docked'` 时读写 `berry-files-panel-width` 与渲染 handle；合并常量到 `layout/constants.ts`。
3. auto-collapse 移到壳层 hook：只 `wide && !overlay && !collapsed`；只响应**宽度变化** + **300ms idle 防抖**；用 resolver 的 `chatWidth` 而非全局 DOM id；不监听 chat 自身 RO；不自动恢复；阈值 480 及是否级联收 sidebar 走 D10（推荐本轮不做级联）。
4. 持久化 owner：store 统一读写 + 版本字段 + 一次旧 key 迁移；恢复时校验 session 存在；失效 tab 丢弃。
5. 清理接线：`disposeWorkspaceStore(sessionId)` = 释放 registry + 删 sessionStorage key + 删 `sessionWorkspacePaths` + 清 chatScrollMemory；调用点：会话删除（`SessionHeader` delete 路径）、`SessionDetailRoute` notFound/merged/supersede、LRU 淘汰、`__reset`；`registerSessionWorkspacePath` 在 path 变 null/变更时更新/删除。

**验收**
- 旋转/跨 904/1200：tabs/active 保留，docked 偏好与 page 可见性互不污染；page 打开/关闭不改 `dock.collapsed`。
- 拖拽 100 个 pointermove：`localStorage.setItem` ≤1（spy），`SidePaneHost` 渲染次数 ≤2（Profiler/spy）。
- auto-collapse（fake timers）：连续 resize 300ms 只触发一次；**仅高度变化不收起**（直接钉死现 bug）；窄屏/page 下不触发；docked 904–964 区间 resize 不收起；恢复宽不自动展开。
- 清理：删除/LRU/notFound/merged → store+storage+registry 全清；恢复带已删 session 的 tab 被丢弃。
- D3 若选 workspace 级：同 workspace 两会话共享 tabs、`collapsedPreference` 可配。

---

#### P0-7 聊天滚动状态生命周期（隐藏帧 / 跨会话记忆 / 键盘 / 路由 owner）

**裁决：采纳 P0；修正 4 处（键盘测试语义；路由恢复条件；隐藏帧 inset；引擎差异）。**

**证据（已回读）**
- 窄屏 `display:none`：`SidePaneHost.tsx:268,278` chat 列 `hidden`；`FloatingComposerLayer.tsx:18-33` RO 量到层高 0 → `--berry-composer-inset: 0px`（复显再量，另一处几何抖动）；Blink 下 `display:none` 的 scrollTop 读 0（WebKit 可能保留——两种引擎都必须防）。
- 隐藏帧毁锚点：`HappyThreadView.tsx:208-243`：flushResize 在 `widthChanged` 时 `restoreScrollAnchor`（0 矩形）→ `:241 captureReadingAnchor()`（`:139-143` 非 following 才捕获）→ `captureScrollAnchor` 要求矩形相交（`HappyThreadHelpers.tsx:330-343`，view→0 返回 null）→ `:242 record(null, scrollTop=0)` 覆盖锚点；`:250-264` 还可能在 0 尺寸下 `scrollToBottomInstant`。`rg scrollTop web/src/workspace` 只命中 Files/File（工作台），聊天无保存/恢复。
- 跨会话无记忆：`SessionChatView.tsx:889-894` `key=thread-${id}` 重挂；`HappyThreadEffects.tsx:195-253` 重置全部状态 + `:255-315` 初始无条件贴底。
- **键盘高度不重贴底（且现有测试是假模拟）**：`HappyThreadView.tsx:216-218` viewportDirty 只 `updateScrollbarGutter()`；`HappyThread.tsx:1042-1045` 注释期待 `resize 产生 scroll 事件`。实际：容器变矮时 scrollTop 未被 clamp（旧 scrollTop < 新 max），**不产生 scroll 事件**，跟随者停在新底之上 `Δh`，只有下次内容增长才拉回。现有测试 `HappyThread.mobile-scroll.test.tsx:1618-1636` 手动 `fireEvent.scroll(viewport)`，**不模拟真实 shrink**，抓不到。
- 路由恢复双 owner（条件已核）：`router.tsx:1102-1103` + `scroll-restoration.js:76-99`（capture 监听所有元素、按结构选择器存）、`:115-121`（onRendered；`shouldResetScroll = router.resetNextScroll`；`router.js:68,430`：`resetScroll:false` 令 `resetNextScroll=false`，**整段 restore 被跳过**）。即：带 `PRESERVE_SESSION_SIDEBAR_SCROLL`（`sessionNavigation.ts:1-7`，名为 sidebar 实为 `resetScroll:false`）的导航不竞争；**不带它的导航**（settings→会话返回 `useAppGoBack.ts`、刷新首次 onRendered（初始 `resetNextScroll=true`）、删除会话回列表）会按结构选择器恢复 `.chat-scroll-y` 旧 scrollTop，与 HappyThread 初始贴底/记忆竞争（`OnRendered` 用 root Match layout effect，晚于子组件 layout effect）。
- 其他：`PRESERVE_SESSION_SIDEBAR_SCROLL` 名/注释误导（实际关闭该次导航的全部滚动恢复）；工作台 Tab 的 `.app-scroll-y` 同样被路由恢复按结构选择器捕获（push 导航默认 resetScroll:true → 可能与 P1-6 的 tab 滚动恢复冲突）。

**改法**
1. 新建 `web/src/lib/chatScrollMemory.ts`（与 ZCode `lib/chatSessionScrollMemory.ts` 同构）：`Map<key,{scrollTop,wasPinnedToBottom,anchor?}>`，LRU 200；key 至少 `sessionId`（D3 后 `workspace::pane::session`）；写入点 = 节流滚动、active→false / overlay 翻转前、pagehide、session 切换前（before-mutation snapshot 读旧 DOM；不要只赌 unmount cleanup）；不写 localStorage（D4 A）。
2. `HappyThread` 挂载恢复：`wasPinnedToBottom` → `scrollToBottomInstant`；否则 pending restore `scrollTop`（rows 就绪后落地，用户输入立即取消）；`HappyThreadEffects:255-315` 不再无条件贴底。
3. 隐藏帧守卫：`HappyThreadView.flushResize` 开头 `if (content.clientWidth===0 || viewport.clientHeight===0) { lastWidth = content.clientWidth; return }`（不 restore/不 record/不 pin）；`HappyThread.handleScroll` 忽略 `clientHeight===0`；`FloatingComposerLayer.apply` 在 `height===0` 时不发布 0（保留旧值或跳过），复显 RO 后重测并在 `useLayoutEffect` 先恢复 inset 再恢复 scrollTop（rAF 二次校正）。
4. 窄屏 overlay：`SessionWorkspaceLayout` 在 `overlayOpen` false→true 前（layout effect / 状态切换 handler）采 scrollTop+atBottom+anchor；true→false 后按记忆恢复。D2-B（保留布局的 `visibility:hidden`）作为后续强化。
5. 键盘/视口高度：`flushResize` viewport 分支记录 `viewportHeightChanged`；若 `following && !hasUserScrollPriority && !blockingRestore` → `scrollToBottomInstant({cancelMomentum:false})`（手指/滚轮按下期间不贴底；变高不主动改变离底者）。
6. 单 owner 收口：要么全局 `scrollRestoration:false` 并在路由用 `useScrollRestoration` 白名单管理（列表/文档类），要么给所有会进入会话/工作台的导航显式 `resetScroll:false` 并由 `chatScrollMemory`/tab hook 拥有滚动；**文档写明**：`.chat-scroll-y` 与工作台 `.app-scroll-y` 的滚动 owner 是应用层，路由恢复不碰；顺手把 `PRESERVE_SESSION_SIDEBAR_SCROLL` 更名（如 `SKIP_ROUTE_SCROLL_RESET`）并修正注释。

**验收（能抓回归）**
- 窄屏 open→滚离底→close：scrollTop/`data-following`/回底按钮保留；跟随者复显首帧已贴底；隐藏期间 anchor 不被 record(null)；`--berry-composer-inset` 隐藏时不发布 0、复显后正确。
- A 离底→B→A：恢复像素（±1）；A 吸底切走并流式新增 → 回 A 贴新底；rows 晚到 pending restore 生效、用户一滚即取消。
- **键盘：真正模拟 RO 把 viewport `clientHeight` 530→280（不派发 scroll 事件）→ 断言跟随者 scrollTop 变成 scrollHeight−280**；手指按下期间不贴底；恢复高度不改变离底者。旧测试保留但补这条。
- 刷新 `/sessions/x`：带/不带 resetScroll 的两种入口，最终落点只由 `chatScrollMemory` 决定（router 集成 + 记录 scrollTop 序列）。
- 会话切换前的快速“滚动后切走”：before-mutation snapshot 读到旧 scrollTop，不被新会话 DOM 覆盖。

---

#### P0-8 自动跟随的单一裁决（scroll intent / pointer 边界 / 遮罩锁 / scrollend）

**裁决：采纳核心为 P0；将“队列发送强制吸底”拆出为 D15 行为决策（不列入 P0 缺陷）；修正遮罩锁的描述与验收方式。**

**证据（已回读）**
- 滚动意图误抓 composer：`HappyThread.tsx:1183-1205` `handleWindowPointerDown/MouseDown` 用 `isInsideViewport(clientX,clientY)`（`:1172-1178`）判定；浮动 composer 层压在视口底部 `SessionChatView.tsx:849,963`（`absolute inset-x-0 bottom-0 z-20`，坐标落在 viewport 矩形内）→ 点发送/长按/输入框拖选都 `armPointerIntent()`（`:1146-1157`，含 `noteScrollInput()` 刷 `scrollInputAtRef`）；触摸在输入框拖选触发 pointercancel → `:1215-1233` `userScrollPriorityRef.until = now + 750ms` → 流式期间不贴底。
- 3 处直写 `viewport.scrollTo` 绕过 `hasUserScrollPriority`：`HappyThread.tsx:995-1003`（初始 settling 分支）、`:1013-1028`（`Date.now()-scrollInputAt > 2000` 启发式 + click 刷新 recency）、`:1046-1061`（layout churn 回正）。`hasUserScrollPriority` 在 `HappyThread.tsx` 只被 import 未调用（rg 核过）；只在 `HappyThreadEffects.tsx:120,133`、`HappyThreadView.tsx:184,250,256,342` 使用；测试 `HappyThread.forward-scroll.test.ts:68-83` 钉的是 `scrollToBottomInstant`。
- 遮罩无声明式锁：`HappyThreadView.tsx:924-932` outline 用 `ThreadSidePanelScrim`（`ThreadSidePanel.tsx:50-62`：`absolute inset-0 z-20` 的 `<button>`，不是 viewport 祖先）+ `ConversationOutlinePanel`（`HappyThreadHelpers.tsx:999-1096`：`aside` 无 focus trap/`aria-modal`/焦点归还，打开不聚焦面板）；PendingPanel（`PendingPanel.tsx:100-160`）有聚焦+focusin 关闭+scrim，比 outline 完整。**修正**：wheel/touch 落在 scrim 上原生并不会滚被遮挡的 viewport（scrim 不是其祖先，也不是可滚元素）；真正泄漏是 ① 键盘/AT 焦点可经 Tab 进入背后 viewport 并 PageUp/PageDown 滚动它（outline 无 trap）② 流式期间 `autoScrollEnabledRef` 仍驱动 `HappyThreadView:250-264` 程序化贴底 ③ 面板打开时无声明式锁。
- scrollend 依赖：`HappyThread.tsx:1380-1394` 只有 `scrollend`/`focusout` 清 `keyboardResumeActive`（另有 :918-919/:1118 keydown 分支）；`handleScrollEnd` 清前再判一次 coverage。老 Safari/iOS WebView 无 `scrollend` 时，键盘上滚意图可能粘滞。

**改法**
1. 意图边界：`handleWindowPointerDown/MouseDown` 改 `event.target === viewport`（或 `!target.closest('[data-floating-composer],[data-berry-nested-scroll],button,a,input,textarea,[contenteditable]')`）；composer 内 pointercancel 不进入 750ms 宽限；`scrollInputAtRef` 只由 wheel/touchmove/滚动键/scrollbar（target===viewport）刷新。
2. 三处 `viewport.scrollTo` 收敛进 `scrollToBottomInstant({cancelMomentum:false, force?:boolean})` 并前置 `if (hasUserScrollPriority(...)) return`；把 `autoScrollEnabledRef+atBottomRef` 收敛为 `followingRef + source`（纯函数移植 ZCode `v4/timelineScrollAnchor.ts:57-196`：`resolveFollowingAfterScroll`/`reconcileFollowingForContentAnchor`/`anchorActionAfterContentChange`），去掉或降级 2s recency 启发式。
3. 遮罩锁（声明式）：`backgroundScrollLocked = outlineOpen || pendingOpen || shareSelectionOpen` → viewport 加 `overflow:hidden`/`data-berry-scroll-locked`（复用 `index.css:553-556` 机制或新属性），跟随逻辑 locked 时暂停（内容增长只更新几何不 `scrollTo`）；给 outline panel 补 `role="dialog" aria-modal` + focus trap + 打开聚焦、关闭还焦点（与 P1-7/P1-3 共享 primitive）。**测试三件事**：Tab 能否把焦点送进背后 viewport；流式增长时 viewport.scrollTop 变不变；焦点在 viewport 时 PageDown 是否被锁。
4. `scrollend` 兜底：`setTimeout` 300ms 静默或 `pointerup/touchend` 清理（保留 scrollend 优先）。
5. **队列发送强制吸底 → D15（需拍板）**：现状 `SessionChatView.tsx:579` 对所有非 scratchlist accepted 发送 +1 token；`messageDelivery.ts:49-62` `resolveMessageDeliveryMode` 恒 `'queue'`；`HappyThreadEffects.tsx:608-614` → `scrollToBottom()`（无条件 smooth+tail，含 `onJumpToTail`）。ZCode 文档明确 enqueue 不触发、仅显式 send-now 触发。建议默认仅显式立即发送/Steer/立即发送按钮/rewind-fork（`SessionChat.tsx:263`）触发；纯入队不改阅读位置。若选保持现状，文档写明与 ZCode 的有意分歧并去掉“缺陷”表述。

**验收**
- 离底 + 点击发送（queue）→ 按 D15 断言；离底 + 显式 Steer/立即发送 → 到底并恢复 following。
- composer 上 `pointerdown`+`pointercancel`（touch）→ 流式增长仍贴底；点击消息内复制按钮 2s 内不冻结跟随（真实 target 不在 viewport 的点击）。
- 初始 settling 期间手指按下（scrollTop 在底部附近、无向上 intent）→ 不执行 scrollTo。
- outline 打开：Tab 焦点不能进入背后线程；流式增长 viewport.scrollTop 不变；焦点在 viewport 时 PageDown 不滚（锁生效）；关闭后原位。
- 无 `scrollend` 环境 mock：300ms 静默清 intent。

---

### 8.4 最终修正版 P1（同构对齐）

#### P1-1 宽度约束机制：clamp 单源、拖拽零重渲染、CSS 双夹清理、首帧门控
**核验：采纳。** 证据：`useSidebarResize.ts:17-22,43-45,113-120,126-132,151-156`；`index.css:823-840`（`[style*="--sidebar-w"]` 920 起把渲染宽夹到 `100vw−424`；`body:has([data-session-files-panel])` 夹到 `100vw−748` 且无 `:not([data-collapsed])`）；`SidePaneHost.tsx:195-200,262`。**修正**：`-748` 规则按 C1 稳态不咬人（wide 时侧栏 ≤ viewport−908 < viewport−748），只在首帧 null/瞬时不一致生效——主问题是 920–1024 的 `-424` 夹窄 vs ARIA/键盘（存 600 → 渲染 496，`aria-valuenow` 报 600，End/ArrowLeft 成死键），`-748` 是清理项；`SidePaneHost:262` 的 null 猜测按 P0-1(e) 修。**改法**：resolver 输出 columns；`useSidebarResize` 增加动态 max（ZCode `WorkspaceShellLayout.tsx:198-207` `clampWorkspaceSidebarWidth` 已核），ARIA/键盘/持久化用 resolved 值；拖拽中 rAF 只写元素内联 CSS 变量，pointerup 一次 setState+持久化（`aria-valuenow` 可 rAF 直写 DOM 或提交后同步）；删 `SidePaneHost:122-125` 镜像与 `store.ts:631-636` 写盘；删除/收窄 `index.css:823-840`（至少加 `:not([data-collapsed])`），`tailwind.config.ts:14` 从 layout constants 导入；合并 `types.ts:93-95`。**验收**：视口 920/1024/1200/1400 × 存储 600/420/280 断言 `aria-valuenow == getBoundingClientRect().width`、ArrowLeft/End 每步产生可见变化；100 pointermove 写盘 ≤1、SidePaneHost 渲染 ≤2；collapsed 不被 `-748` 夹；拖侧栏跨阈值不翻转。

#### P1-2 Tab strip 收缩与溢出指示
**核验：采纳。** 证据：`SidePaneTabBar.tsx:332`（`min-w-[3.75rem] max-w-[9.75rem] flex-[1_1_9.75rem] shrink-0`）；Tailwind v4.1.18 内存编译：`.flex-\[1_1_9\.75rem\]`(idx 29014) 在 `.shrink-0`(idx 29145) 之前 → `flex-shrink:0` 胜出，156px 固定、60px 死；`:281-284` 无溢出预算/无 mask；`:371-397` `+`/折叠固定在外。ZCode 依据已核：`SidePaneTabTrigger.tsx:152-160`（无 shrink-0）；`sidePaneLayout.ts:4-29 resolveSidePaneTabsOverflow`（60/4/1 容差 + add 按钮宽，避免 RO 反馈环）。**改法**：去掉 `shrink-0`；移植 `resolveSidePaneTabsOverflow` 到 `web/src/workspace/tabOverflow.ts`，`SidePaneTabBar` 用 viewport/content RO+scroll 产出 `isOverflowing/canScrollLeft/Right`，溢出时 `+` 收进/让位、左右 mask 绑 `scrollLeft`；保留 1500ms tooltip 与键盘重排。**验收**：jsdom 设 clientWidth=400，3/4/5 tabs 个宽 60 且 `scrollWidth<=clientWidth`（5 tabs 阈值）；溢出且 `scrollLeft>1` 才有左 mask；390px 下 2 tabs 不滚动不截断关闭按钮。

#### P1-3 统一浮层 primitive（overview / tooltip / context menu / sort menu）
**核验：采纳，修正 1 处。** 证据：`TabOverviewPopover.tsx:95-107`（打开 rAF focus）、`:109-119`（自己的 document pointerdown，rootRef 只包弹层）与 `SidePaneTabBar.tsx:133-143`（另一 document pointerdown，豁免 wrap/button）并存 → 点 trigger 先被弹层判“外部” → `onClose()` → click 又 `setOverviewOpen(open=>!open)` 重开 → **无法用 trigger 关闭**；`:250-258` `absolute left-1 top-full z-40 mt-1 w-72` 且 `role="dialog"` 嵌在 `role="tablist"` 内（`SidePaneTabBar.tsx:262-267`）；`:278` `max-h-[min(60vh,26rem)]`（vh 非 dvh）+ `role=listbox` 无 option；`:234` 关闭按钮 `opacity-0 group-hover:opacity-100`；tooltip `SidePaneTabBar.tsx:243-251,399-407`（fixed 原始坐标、无 max-width、仅 mouseEnter/Leave）；context menu `:409-437`（fixed 原始坐标、仅 onContextMenu）；FilesTab 排序 `FilesTab.tsx:378-409`（absolute，无 outside/Escape）；现成正确实现 `useAnchoredMenu.ts:45-72,80-136`（视口夹紧+top safe-area+outside/Escape+首项 focus）。**修正**：`w-72` 被 `SidePaneHost.tsx:145` `overflow-hidden` 裁只在面板/页宽 <292px 才发生（320 页面 292 刚好不裁），真正问题是 `60vh` 在 iOS 键盘打开后超过可视高 + 自动聚焦弹键盘；按此改描述与改法（`max-h-[min(60dvh,26rem)]` 或基于 `--app-viewport-height`；`(hover:hover) and (pointer:fine)` 才自动 focus）。**改法**：抽 `useAnchoredFloating`（扩 useAnchoredMenu：portal 或 fixed+elevated、夹紧/翻转、safe-area、outside 排除 trigger、Escape、首项/搜索聚焦、关闭还焦点），overview/tooltip/context menu/FilesTab sort/FileTab more/FileActionMenu 分批迁；overview 删自有 outside handler，toggle 由 trigger 单 owner；行 role=option + aria-activedescendant，dialog 加 focus trap/aria-modal；右键菜单接 long-press；sort 菜单走 useAnchoredMenu。**验收**：overview 打开→再点 trigger 关闭；320px 不越界；Esc/外点关+焦点回 trigger；touch mock 下不自动聚焦、tap 后 2s 不出 tooltip；最左/最右 tooltip 距边≥8px 不压顶安全区；长按开 context menu 不出屏；FilesTab sort 外点/Esc/切 tab 自动关。

#### P1-4 子表面按容器宽度响应（composer fit / TerminalTab / SessionHeader）
**核验：采纳。** 证据：`TerminalTab.tsx:70-85`（`COMPACT_TERMINAL_QUERY = '(max-width:640px), (pointer:coarse)'` OR；legacy `routes/sessions/terminal.tsx:116` 同款，随 P1-10 删除）；底栏 `:525-658` `shrink-0` 无 max-h（390×844 下 toAgent+模式+编辑器+网格+页签 ≈300–380px，加 48px tab 条与键盘后终端视口趋 0）；composer `HappyComposerView.tsx:333` useNarrowViewport 控 model/effort，`:1143` 工具栏单行 `flex min-w-0 items-center gap-1` 无实测收起；`SessionHeader.tsx:496-497` 无固定高、`:555-598` 桌面元数据 `hidden flex-wrap ... sm:flex`、`SessionHeaderWorkStatus.tsx:59` 也是 `flex-wrap` → header 可长高；ZCode 依据已核：`useComposerToolbarFit.ts:3-60`（`toolbarOverflow(root)` 实测 + priority 逐档）。**改法**：TerminalTab 拆 `compactDeck = width<480（组件自身容器实测/@container） || (coarse 仅按键台)` 与 `mobileInput = width<640 && (hover:none||coarse)`；底栏 `max-h-[min(45dvh,20rem)] overflow-y-auto` 或快捷键默认收起/分页；composer 新增 `useComposerToolbarFit`（移植 ZCode priority 档位：extension→0..3→provider→thought→model→iconOnly），`useNarrowViewport` 不再管 composer；SessionHeader 内层行固定 `h-12 shrink-0 overflow-hidden`（外层保留 pt safe-area），元数据单行/按容器截断，标题 `@container` 档；`files.tsx` 复用点随删。**验收**：1440 视口 + composer 容器 420 工具栏按档收起且 `scrollWidth<=clientWidth`；TerminalTab 容器 360（桌面）compact、容器 700+coarse 只按键台紧凑，底栏有上限可内滚，390×844+键盘 400 时终端视口>0；Header 注入多条元数据高度恒定；tabs.test 增 TerminalTab 视图测试。

#### P1-5 Tab 可见性门控与激活刷新
**核验：采纳。** 证据：`SidePaneHost.tsx:143-170` 全量渲染 hidden，`:162` 只给 files/changes/file/terminal 传 active（`NewTabPage` 不传，:41）；`FilesTab.tsx:175`、`ChangesTab.tsx:129`、`FileTab.tsx:199` 均不取 active；`FileTab.tsx:229-245` 查询 `enabled` 与 active 无关、`:267-270` `useShikiHighlighter(decodedContent)` 无条件、`:469-501` `displayMode==='file'` 渲染 `HtmlFilePreview`（`HtmlFilePreview.tsx:7,34-60` sandbox iframe + inline assets，`:494` Markdown）；`FilesTab.tsx:193-196`、`ChangesTab.tsx:136` 常驻请求；`query-client.ts:3-14` staleTime 5s、不随焦点刷新；`FileTab` 无激活刷新；`store.ts:448-528` 单例命中只激活；`FileTab.tsx:36-38` scroll key 无 mode。ZCode 依据已核：`animatedSidePanePanelModel.ts:68-110` heavy content 门控；`AnimatedSidePanePanel.tsx:1380-1400` 注释。**改法**：`TabBody` 全传 active；`FileTab` active=false 裁剪 body（卸载 iframe/Shiki/Markdown，保留 header/滚动/查询缓存），active 变 true 或 `refreshNonce` 变 → invalidate `gitFileDiff`/`sessionFile`；`FilesTab/ChangesTab` 查询 `enabled`/refresh 与 active 关联（停订阅不丢缓存）；`store.openRequest` 命中已有 FileTab 递增 `refreshNonce`；scroll key 加 mode。**验收**：隐藏 FileTab 不发起请求（api spy）；隐藏 HTML 预览 iframe 不执行（卸载断言/rAF 计数）；切回触发一次 refetch 且滚动/displayMode 保留；再次点击被单例命中的文件会刷新；刷新恢复 3 个 tab 只有 active 发请求。

#### P1-6 Tab 状态入模型 + 滚动保存时机 + 最近关闭规范化
**核验：采纳。** 证据：`NewTabPage.tsx:65-66`（local query/activeIndex）；`FilesTab.tsx:181-185`（local query 不回写/showDirectories/changedOnly）；`ChangesTab.tsx:130,166`（source 不回写）；`FileTab.tsx:225-227`（displayMode 不写回 tab.mode）；全局偏好混用（`FilesTab.tsx:30`、`useCodeWrap`、`lib/file-markdown-preview.ts`）；滚动保存 `FilesTab.tsx:238-255`（`[sessionId]` cleanup，刷新不跑）、`FileTab.tsx:299-314`（cleanup 读可变 ref、恢复只随 `fileScrollKey`/loading）、`ChangesTab.tsx:198`/`NewTabPage.tsx:216` 无；`DirectoryTree.tsx:331-353` 是正确“变化即写”；`store.ts:597-618` reopen 不去重、`:240` 只 file 去重。**改法**：types 扩展 `WorkspaceNewTab.query?`、`WorkspaceFilesTab.viewState?{showDirectories,changedOnly}`、`WorkspaceFileTab.displayMode?`、`WorkspaceChangesTab.source`；store 增 `patchTab`；用户操作走它（受控/状态提升）；`routeSync` 明确哪些字段进 URL（`query`/`source` 在解析 schema 也要能读，否则别写 URL）；共享 `useTabScrollRestore(key, active, ref)`（active 变 true 恢复、false 写、滚动节流写、pagehide 写；cleanup 用闭包元素）；补 Changes/NewTab 键与 File mode；全局偏好与 Tab 状态命名分离；`reopenClosed` 先 `findSingletonTab`；`parsePersistedWorkspace` files/changes 去重。**验收**：重挂/刷新后 Files(query/showDirectories/changedOnly)、File(displayMode)、Changes(source)、NewTab(query) 保留且 URL 一致；往返切 tab 滚动保持（含 display:none 复位后恢复）；关闭 Files→重开→overview 重开旧记录仅 1 个；legacy 滚动测试迁到真实 Tabs。

#### P1-7 Tab ARIA 关联、焦点生命周期与触摸可达性
**核验：采纳。** 证据：`SidePaneTabBar.tsx:289-303` 有 role/aria-selected/roving tabIndex 但无 id/aria-controls；`SidePaneHost.tsx:151-156` tab body 无 role=tabpanel/aria-labelledby；激活不聚焦：`TerminalTab.tsx:271-281`（active 变只 attach+dispatch resize，无 focus；focus 仅在 mount 的 `:313`）、`NewTabPage.tsx:128-135`（仅 mount）；关闭不迁移焦点：`SidePaneTabBar.tsx:351-365,416-435`；overview 无 focus trap/返回值（`TabOverviewPopover.tsx:164-182,250-258`）；触摸：overview 关闭 `:234` opacity-0、tab 关闭 `:355-357` h-5 w-5、行 min-h-8、tab 条按钮 h-8 w-8、iOS 长按无 contextmenu、`title` 承载关键信息；14px 输入：`NewTabPage.tsx:233,271`、`FilesTab.tsx:351`、`ChangesTab.tsx:169`、`TabOverviewPopover.tsx:271`、`TerminalTab.tsx:570`（对比 `index.css:12 --text-mobile-input-safe:1rem`）；命令框 `TerminalTab.tsx:564,570` rows=1 h-10 resize-none。ZCode 依据：Radix Tabs/`mobileTextInput.ts`（已核：767+coarse 只输入）、`NewTabLauncher.tsx:79 compact-web:opacity-100`。**改法**：tab id+aria-controls、body role=tabpanel+aria-labelledby；关闭后 focus 邻 tab；TerminalTab active→rAF focus xterm/命令框、NewTabPage 接收 active 首次/变 active focus 搜索框；overview 走 P1-3 primitive（aria-modal/trap/还焦点）、行 role=option；触摸：`(hover:none)` 下 overview 行关闭常显、命中区 ≥40–44（视觉可小）、工具栏图标 `after:-inset-1`、长按菜单；紧凑档输入用 16px token（与 P0-1 inputMode/compact 同源）；Terminal 命令框 auto-grow（rows=1，min(3~4 行,33%) 封顶内滚）。**验收**：tab↔tabpanel 对应；关 tab 后 activeElement=邻 tab；激活 Terminal 焦点在 xterm/命令框；overview Esc 还焦点+aria-modal；hover:none 下关闭按钮可点；紧凑档输入 16px 断言；命令框增高并封顶。

#### P1-8 设置页覆盖 workspace 而非卸载（全局覆盖层保活）
**核验：采纳（D12 条件）。** 证据：`router.tsx:953-957` settingsRoute 挂 rootRoute（与 sessionsRoute 平级，routeTree `:1059-1088`）；`App.tsx:864-901` `<Outlet/>` 在 StatusStack 内 → 进 /settings 即卸载 SessionWorkspaceLayout/SessionChatView/HappyThread；`settings/layout.tsx:50` 自己有 app-scroll-y。ZCode 依据已核：`RootWorkspaceContent.tsx:114-135`（opacity-0+pointer-events-none+aria-hidden+inert，注释明确不能用 hidden/invisible）。**改法**：保留 `/settings/*` URL，但 settings 覆盖在常驻会话壳上：仅当“从会话进入”（记录 origin session id）时保活该会话壳（从列表/browse/share 进入不保活）；`<div aria-hidden inert className="pointer-events-none opacity-0">` 保活 workspace（禁止 hidden/visibility:hidden），焦点还给进入前元素；直达 /settings 正常渲染不依赖会话壳。**依赖**：路由树重构或 App 层叠加；与 P0-7 滚动记忆、P0-3 焦点共享。**验收**：`/sessions/x`→`/settings`→返回：滚动/展开工具卡/composer inset/焦点/active tab 全保留；被盖会话 inert 不响应键盘；设置 Esc/back 焦点回原按钮；直达 /settings 无会话也正常。

#### P1-9 nested-scroll 契约与内层滚动条可发现性
**核验：采纳但缩小范围。** 证据核实：
- **成立**：`index.css:501-546`（`.chat-scroll-y` 及 `.chat-scroll-y *` 隐藏滚动条，仅 `.berry-inner-scroll` 放行）；`WorkflowNoticeCard.tsx:210` `<pre class="max-h-40 overflow-auto">` 在 thread 内（`SystemMessage.tsx:166`、`ToolMessage.tsx:406`、`trace.tsx:289`）→ 滚动条被隐藏且无 `data-berry-nested-scroll`（`HappyThreadHelpers.tsx:128-136` 只认该属性）；**横向**内滚盒（`CodeBlock.tsx:178`、`markdown-text.tsx:458,934`、`shiki-highlighter.tsx:70`、`mermaid-diagram.tsx:227,232,428`、`CodexPatchView.tsx:10`）滚动条同样被 `.chat-scroll-y *` 隐藏（综合路线 未列全）；`context.tsx:64,91,124,130` 的 `onNestedScrollFollowChange` 由 `HappyThreadView.tsx:741` 提供但全仓无消费者（只测试 stub）；`HappyThread.tsx:343-366` `updateScrollbarGutter`（`scrollbar-width:none` 下 offsetWidth−clientWidth=0 + coarse 媒体用 overlay）与 `index.css:670-694` `--chat-scroll-gutter-inline` 为空转链。
- **剔除**：`DiffView.tsx:170` 在 Radix `DialogContent`（`ui/dialog.tsx:20-30` Portal 到 body）内 → **不在 `.chat-scroll-y` 内**，全局 thin scrollbar（`index.css:378-395`）正常，也不需要 `data-berry-nested-scroll` 手势标记；`ToolCard.tsx:437` 非 inline 分支不可达（3 个调用点 `ToolCard.tsx:681-687`、`ToolGroupCard.tsx:167-174,454-461` 全传 `inline scrollable` → 永远走 inline 分支）。
- **改法**：抽 `ThreadInnerScroll` 组件（`data-berry-nested-scroll="true"` + `berry-inner-scroll` 成对强制）；替换 `WorkflowNoticeCard.tsx:210`；对全仓 thread 内 `overflow-auto|overflow-y-auto|overflow-x-auto` 做清单并逐个标注；滚动条策略（D5）从“只放行纵向 berry-inner-scroll”扩到“横向内容盒有 affordance（thin 滚动条或 mask/边缘阴影）”；删 `onNestedScrollFollowChange`/`handleNestedScrollFollowChange` 或真正接线并测；清理 `updateScrollbarGutter`/`--chat-scroll-gutter-inline` 死链（除非 D5 恢复主滚动条，不做）；内层工具/思考详情补“离底停跟随、距底跟”的语义（`ToolMessage` 已有部分，补齐）。**验收**：静态清单（thread 内滚动盒全带标记或有豁免注释）；手势：内盒下滑到顶不误判外层上滚；桌面长代码/表格/HTML/Workflow 结果出现可见横向/纵向 affordance；主滚动条仍隐藏；`onNestedScrollFollowChange` 无死导出。

#### P1-10 清理双实现/死路由与测试迁移（单一渲染 owner）
**核验：采纳。** 证据：`router.tsx:64-66` lazy import Files/File/TerminalPage；`:836-910` 三条子路由绑定 `component: lazyRoute(...)`；`SessionDetailRoute`（`:621-634`）无 `<Outlet/>` → 三页永不挂载（总 2327 行：files 779/file 606/terminal 942）；`SessionFilesPanelProvider`/`useSessionFilesPanel`（`SessionFilesPanel.tsx:91-105`）无 Provider 挂载，仅 `routes/sessions/files.tsx:356` 消费；过时命名：`SidePaneHost.tsx:107`、`:215` `data-workspace-pane="overlay"`、`:214` `data-testid="workspace-narrow-overlay"`、`workspace.ui.test.tsx:380-401`；测试基线：`test/setup.ts:59-75` matchMedia 恒 false；**补**：`workspace.ui.test.tsx:15-27,53-63` 把 `@tanstack/react-router`、`useTerminalSocket`、`TerminalView` 全 mock（布局/路由/终端生命周期测试“看起来有”但测不到真实行为）；`tabs.test.tsx:85-222` 只覆盖渲染/filter/diff-first/more。**改法**：`router.tsx:836-910` 去掉 component（保留 path+validateSearch 校验 URL）并删 lazy import；先迁移有价值用例到真实组件测试（滚动恢复、搜索防抖、错误态、排序、终端 compact 矩阵、`isPureBrowseFileSearch`/`isBinaryContent`/`getSessionFilesBackSearch` 迁出），再删 routes 与旧测试；删/接 `SessionFilesPanelProvider`；`data-workspace-pane="page"`、`data-testid="workspace-page"` 同步改测试/e2e；`test/setup.ts` 提供可控 matchMedia mock；补真实 router/history 与 Terminal harness。**验收**：路由表测试只由 `SidePaneHost` 渲染一次；删除后 tsc/vitest 全绿；迁移后的用例覆盖原 legacy 覆盖点；e2e 布局项目存在。

#### P1-11 composer 停靠带边界与安全区
**核验：采纳，修正 `hidden` 子项。** 证据：`FloatingComposerLayer.tsx:14-39` 量整个 `layerRef` 高度 → `--berry-composer-inset`（`:31-33` 监听 RO+window resize）；层内容不只 composer：`SessionChatView.tsx:963-1021`（codex 错卡通知、`ScratchlistMigrationBanner`、`AsyncQuestionsPanel`、`ScratchlistDrawerHost`、`HappyComposer`）→ 任一出现都改 `scrollHeight`（`HappyThreadView.tsx:860` 当 paddingBottom）；`index.css:1577-1579` `.composer-float-layer:has([data-expanded]) { top: 0 }` → 展开时 layer 高 = 整屏 → inset = 整屏 → 线程多一整屏底留白；底安全区：`HappyComposer.tsx:600`（iOS PWA `pb-0`）+ `HappyComposerView.tsx:808-809` 无 `env(safe-area-inset-bottom)`；`FloatingComposerLayer.tsx:45` hidden 只有 `max-sm:hidden`（≤640）。**修正 `hidden` 子项**：641–919 的 outline/pending 面板是 `sm:w-[24rem]`（`ThreadSidePanel.tsx:14`），不是整页面板；且 overlayOpen（page 打开）时 chat 列整体 `hidden`，不存在“与整页面板重叠”；仅在 641–919 且 chat 可见时 composer 留在 24rem sheet 之外（z-20 同在 scrim 上），属桌面可用性小项——不作为主要理由，改随 new primitive 统管。**改法**：新增 `dockRef`/`data-composer-dock` 只包 composer 本体测高（或把 AsyncQuestions/Scratchlist/banner 移出被测量节点）；`data-expanded` 时不发布整屏 inset（保持停靠高度或 0）；layer `padding-bottom: env(safe-area-inset-bottom)`（并因此被量入 inset）；层 `hidden` 改由 overlay/模式状态决定（与 P0-8 的锁共用）；缺省拓扑按 D6-A：inset 预留与滚动视口可视底边一致（inset 写入滚动容器 margin/padding-bottom 或保留内容 padding 但保证 scrollToBottom 可视区=composer 上沿），并加底部遮罩/渐变保证滚动内容不“穿”到 composer 下。**验收**：展开编辑器 `--berry-composer-inset` ≤ dock 高度、收起不回弹；AsyncQuestions 出现/消失只改 dock 高度、线程 `scrollHeight` 不抖；composer 上滚轮不滚会话、关闭层后视口可视底边在 composer 上方；`--berry-composer-inset` 含 env；新 Tab 最后一行不被 home indicator 挡。

#### P1-12 根壳永不滚动：document 退出滚动链，路由/面板各自持有滚动容器
**核验：采纳但缩窄范围。** 证据：`index.css:403-425`（html/body 有高度链，但非 Telegram `overflow-y:auto`）、`:433-437`（#root 只 height:100%）、`:439-445`（`html:has(.chat-scroll-y)` 特例）；`useViewportHeight.ts:35-43`（iOS PWA 键盘 `window.scrollTo(0,0)` 兜底）；`router.tsx:1102` `scrollRestoration:true` 也在管 document。**修正“依赖 document 滚动”的清单**（已回读）：`router.tsx:712` NewSessionPage 有 `app-scroll-y flex-1 min-h-0`；`WorkspaceBrowser.tsx:441` 有 `app-scroll-y`；`routes/share/index.tsx:302` 有 `app-scroll-y`；`settings/layout.tsx:50` 有 `app-scroll-y`；`SessionListView.tsx:890` 有 `app-scroll-y`；聊天 `HappyThreadView.tsx:857`。真正无内层滚动容器的只有：`LoginPrompt.tsx:213`（`h-full flex items-center justify-center`，内容少）、`SessionsIndexPage`（`router.tsx:520-545` 居中）、`SessionDetailRoute` 的 loading/notFound 占位（`router.tsx:606-619`）、路由错误兜底；只有内容超过视口才会把 document 顶成滚动容器。**改法**：`html/body/#root` 固定 `height: var(--app-viewport-height,100dvh); overflow:hidden`，删 `:has` 特例；给上述少数路由套 `h-full min-h-0 app-scroll-y`（或保证内容自适高度）；`scrollRestoration` 范围与 P0-7 一起收口；保留动态视口链与 `scrollTo(0,0)` 防御。**验收**：各路由注入超长内容后 `documentElement.scrollHeight <= innerHeight` 且 `body.scrollHeight <= innerHeight`；`rg "html:has" web/src/index.css` 为空；login/error/index 键盘滚动正常；iOS PWA 键盘开合无整页位移。

#### P1-13（新增）Bot ledger 第三侧表面纳入统一布局模式/宽度预算
**裁决：新增重大遗漏，P1（bot-home 会话可达 P0 级挤压）。**
**证据（已回读）**
- `SessionChatView.tsx:663-666`：`homeBot && ledgerOpen ? ' sm:pr-[452px]' : ''` —— 在 chat 列**内部**加 452px 右内边距（注释自述 “440px + gap”）。
- `components/Bots/BotLedgerSheet.tsx:209-213`：`fixed inset-0 z-50 ... sm:inset-auto sm:right-0 sm:top-0 sm:h-[100dvh] sm:w-[440px]`（Radix Dialog portal）。
- `components/Bots/useLedgerDesktop.ts:9-13`：`LEDGER_DESKTOP_QUERY = '(min-width: 640px)'`（第二套宽度判据，与 split 920/停靠 1200 无关）。
- 组合后果（可算）：1400 视口、侧栏 420、docked 工作台（容器 976、pane 480、chat 492）时打开账本 → chat 内容宽 = 492−452 = **40px**（Header/composer/thread 全压扁），且 440px fixed 账本（z-50）**盖在 docked 工作台栏上**；1000 视口（sidebar 420、page-in-main）账本打开时 chat 宽 1000−424=576−452=124px；<640 才是全屏 modal。
- page 模式下账本仍开着（`ledgerOpen` 由 `SessionChat` 持有，与 `SidePaneHost.collapsed` 无关）→ 固定右侧 440 盖住整页工作台；`sm:pr-[452px]` 加在被 `hidden` 的 chat 上无效果。
- 与工作台 pane 无任何互斥/联动编码（`SessionChatView.tsx:211,681-682,713-718` 仅自己开关）。

**改法**
1. 把账本作为**第三侧表面**接入 `resolveLayoutMode` 的 columns：账本 docked 条件 = `mode!=='single' && 剩余宽度（viewport − sidebar − workspace pane − handles）− LEDGER_WIDTH(440) − GAP ≥ CHAT_MIN(420)`，且 **workspace pane 已 docked 时不与之并排**（二选一：账本作为工作台的一个 Tab/同栏叠加；打开账本时先收起工作台 pane；或账本改为覆盖工作台栏的 overlay 而不是挤 chat）。
2. 移除硬编码 `sm:pr-[452px]`：由布局层产出 `--ledger-dock-width`（或 flex 三栏成员）并统一测量；`useLedgerDesktop` 判据改为 resolver 的 `ledgerMode:'overlay'|'sheet'|'modal'`（在 <920/single 或宽度不足时为 modal/sheet）。
3. page 模式（`overlayOpen`）下账本不得盖工作台页：自动关闭/收起账本，或账本成为 page 内 overlay 且 z 在 page 顶栏之下。
4. ZCode 对照：ZCode 没有账本这类固定宽侧表面；其原则是“侧表面尺寸/显隐由壳层布局一次算（`WorkspaceShellLayout` clamp + auto-collapse）”——ZCode 原则推断。

**验收**
- 1400 视口 + 侧栏 420 + docked 工作台 + 账本：chat 内容宽 ≥420（或模式按规则改 overlay/互斥），账本不覆盖工作台栏（几何断言：无交叠 rect）。
- 1000 视口：账本按规则为 sheet/overlay/modal，chat 不被压到 <420。
- 640–919：与 split 行为一致（不再用 640 单点决定 440 侧栏）。
- page 模式打开账本：账本不覆盖工作台页（或自动收起）。
- `useLedgerDesktop` 不再有独立 `matchMedia('(min-width: 640px)')`（并入 layout 白名单）。

#### P1-14（新增）页面接管/工作台面板的焦点所有权与还原
**裁决：新增遗漏，P1（a11y/键盘生命周期）。**
**证据（已回读）**
- `SidePaneHost.tsx:276-282`：`overlayOpen` 时 chat 列 `hidden` + `inert`；若焦点原在 chat 内（composer、消息按钮、SessionHeader 的 workspace toggle `SessionHeader.tsx:604-616`），元素被隐藏/inert → 焦点丢到 body。
- 全仓 `web/src/workspace/**` 的 focus 调用只有：`SidePaneTabBar.tsx:152,167,174`（tab 键盘导航）、`NewTabPage.tsx:128-135`（mount 聚焦搜索框）、`TabOverviewPopover.tsx:95-107`（打开聚焦）、`TerminalTab.tsx:313,372,404-446`；**无**“进入 page 时把焦点移到 page 顶栏/面板、退出时还原到触发元素”。
- 关闭 page（`PanelCollapseIcon`，`SidePaneTabBar.tsx:384-396`）后焦点落 body（按钮随 page 卸载）；且 `SessionHeader.tsx:224-242` 的“窄屏进入会话聚焦标题”只在 ≤640 生效（641–919 单栏时也失效，与 P0-1 同源）。
- ZCode 对照：`RootWorkspaceContent.tsx:114-135`（覆盖层 inert 保活 + “等用户显式返回后再恢复交互”契约）；`WebRemoteControlMobileShell.tsx:172-196` 移动壳有常驻顶栏；ZCode 对 focus restore 是原则推断。

**改法**：加 `useSurfaceFocusOwnership`（或在 `SessionWorkspaceLayout` 内统一）：进入 page（`overlayOpen` false→true）时记录 `document.activeElement`（若在 chat 内），把焦点移到 page 顶部返回按钮/顶栏（page open 后 rAF）；退出（true→false）时聚焦回记录元素（若仍在 DOM）否则回 SessionHeader 的 workspace toggle；从 page 内点开 Tab（激活 Terminal/NewTab 的聚焦见 P1-7）沿用其规则；关闭 tab 焦点落邻 tab。与 P0-3 返回按钮、P1-7 共用焦点 primitive。

**验收**：`/sessions/s1` 焦点在 composer → 点 header toggle 打开工作台 → `document.activeElement` 在 page 顶栏（return 按钮）；点返回 → 焦点回到原 composer/触发按钮；`inert` 下 Tab 不会落到背后 chat；641–919 单栏进入会话聚焦标题（`SessionHeader` a11y 修正）；page 关闭后 activeElement 非 body。

---

### 8.5 最终修正版 P2（体验打磨，不阻塞）

- **P2-1 统一 PaneState 状态槽**：维持。证据：五 tab 裸文本状态（`FilesTab.tsx:426-466`、`ChangesTab.tsx:199-227`、`FileTab.tsx:447-531`、`NewTabPage.tsx:243-251`、`DirectoryTree.tsx:82-92,299-308`），仅 `TerminalTab.tsx:477-493` 带 Retry。抽 `components/PaneState`，补出口动作（retry/清搜索/显示目录/切回 all），统一骨架；验收同 综合路线。
- **P2-2 长内容横向溢出**：维持并扩：`FileTab.tsx:359-370` 面包屑（各段 truncate、无横滑）；`markdown-text.tsx:934` 表格 `overflow-x-auto` 且滚动条被 `.chat-scroll-y *` 隐藏；**同样适用于 `CodeBlock.tsx:178`、`shiki-highlighter.tsx:70`、`mermaid-diagram.tsx:427`**（与 P1-9/D5 合并处理）。面包屑改 `overflow-x-auto`+`min-w-max`+贴右+mask；表格加 sticky 横向滚动条/边缘阴影（可选放大 Dialog）。
- **P2-3 DirectoryTree**：维持。原报告 `DirectoryTree.tsx:210-211` 缩进无上限（未在本轮单独回读该行）；`FilesTab.tsx:423` `overflow-x-hidden`；sticky 路径条、缩进封顶 `min(depth,6)*12` 或允许横滑。
- **P2-4 展开态跨重挂 + 强制展开语义**：维持。`ToolMessage.tsx:479` 本地 `useState(false)`；`SessionChatView.tsx:894` `key=thread-${id}` 重挂；详情懒挂已做。建 renderer-local `Map<toolKey, boolean>`（有上限）+ 运行中/中断强制展开；与 chatScrollMemory 配合。
- **P2-5 触摸命中区与 hover-only 残余**：维持，与 P1-7 合并统计；`FilesTab.tsx:321,336,374,417` 等 28/32px；BotsSection 已有正确范例。
- **P2-6 能力缺口：Browser entry 由 capability 驱动**：维持（`NewTabPage.tsx:91-98,157-159,197-203` 恒渲染 Browser 卡 + toast；ZCode `NewTabSearch` 传 `supportsBrowser`——原则同向）；`supportsEmbeddedBrowser` 恒 false 预留。
- **P2-7 桌面完整视图 full-view**：维持“不做/可选”，**理由加强**：ZCode 文档明确该功能仅桌面 Electron，普通 Web/手机不提供入口（已回读 `side-pane-full-view.md` 状态行）；不进本轮路线，若将来做需 D8。
- **P2-8 “关闭当前上下文”统一解析顺序**：维持（`Z: lib/closeActiveContext.ts` 未逐行复核；Berry 侧 `SidePaneTabBar.tsx:121-125`、`TabOverviewPopover.tsx:174-200` 各管各的 Escape；新增协调器）。顺带纳入 P1-3 的 overlay primitive（Escape 顺序由 primitive 统一）。

---

### 8.6 被剔除 / 降级 / 改写的事项（不再按原表述进入路线）

| # | 原表述（来源） | 核验事实 | 处置 |
|---|---|---|---|
| R1 | P0-1 “`/sessions` 索引 main 写死 `hidden split:flex`，desktop-site 手机在 ≥920 时 nav 与空 index main 同时显示”（layout-mode-shell G2） | nav `w-full shrink-0`（`router.tsx:419`）+ main `flex-1 min-w-0`（:497）→ main 实宽 0，无可见缺陷 | 从缺陷证据移除；降为“顺手的条件渲染清理” |
| R2 | P0-2 “`terminal.open` 增加 terminalId，hub 按 id 匹配”（tab-lifecycle G9） | hub 文档 `terminal.rs:43-49` 明确 page 永不指定 terminal；前端 `tab.terminalId` 从未上送 | 改为 `reattachKey`（opaque key）方案 |
| R3 | P0-8 “遮罩：wheel/touch/拖 scrollbar 均不改 scrollTop”（zcode-scroll-viewport G3 的测试写法） | scrim 是 viewport 的兄弟按钮（非祖先），wheel/touch 落 scrim 原生就滚不到 viewport；真正漏洞是焦点逃逸 + 程序化 follow | 改写锁的实现与验收（焦点、程序化、lock 属性） |
| R4 | P0-8 “任何发送成功都强制吸底 = 缺陷”（zcode-scroll-viewport G4） | 代码属实（`SessionChatView.tsx:579` + `messageDelivery.ts:49-62` 恒 queue + `HappyThreadEffects.tsx:608-614`）；但 composer 发送本身是显式用户动作，ZCode 的分界是 enqueue vs send-now | 从 P0 缺陷降为 **D15 行为决策** |
| R5 | P1-9 “`ToolCard.tsx:437` 非 inline 分支无标记”（pane-internals/scroll-composer） | 3 个 `ToolDetailDialogContent` 调用点（`ToolCard.tsx:681`、`ToolGroupCard.tsx:168,455`）全部传 `inline scrollable` → 非 inline 分支不可达 | 从“活缺口”移除；可当死代码清理 |
| R6 | P1-9 “`DiffView.tsx:170` 可纵滚消息内盒无标记” | 在 Radix Dialog Portal（`ui/dialog.tsx:20-30`）内、`.chat-scroll-y` 外，全局 thin scrollbar 正常，无需 nested 标记 | 从清单剔除 |
| R7 | P1-12 “login / new session / browse / share 未包内层滚动容器”（zcode-scroll-viewport G8） | NewSession `router.tsx:712`、WorkspaceBrowser `:441`、Share `routes/share/index.tsx:302`、Settings `layout.tsx:50`、SessionList `SessionListView.tsx:890` 都有 `app-scroll-y` | 缩窄到 LoginPrompt/索引/错误/空态；工作量大幅缩小 |
| R8 | P0-5 “全仓无 popstate 处理（rg 只命中 App.tsx:400）” + “需监听 popstate” | 实际 0 命中；TanStack 自己处理 popstate 更新 location，`SidePaneHost` effect 1 已响应 chat intent | 删“自建 popstate 监听”；只补 push/state 标记/延迟折叠/Telegram back |
| R9 | P0-1 迁移清单含 `ShareTurnDialog.tsx:729-733`、`useTheme.ts:82`（layout-mode-shell G5 阈值分裂） | 前者是分享图导出宽度几何，后者是 iOS theme-color UA；均非页面布局 | 移出布局模式迁移清单 |
| R10 | P1-3 “`<300px` 面板会被 `overflow-hidden` 裁” | popover 宽 288+left 4=292；320 页面刚好不裁；真问题是 `60vh`（非 dvh）在键盘弹出后超可视高 + 自动 focus | 修正描述与改法 |
| R11 | P1-11 “hidden `max-sm` 使 640–904 的 mobile UA 打开 outline/pending 与整页面板重叠” | 641–919 面板是 `sm:w-[24rem]` 侧 sheet（`ThreadSidePanel.tsx:14`），且 page 打开时 chat 整列 `hidden` | 降为小项，随 P1-3/P0-8 primitive 处理 |
| R12 | P0-1 DoD `rg matchMedia\|maxTouchPoints\|... 只剩 layout/*` | 合法需保留：prefers-color-scheme / prefers-reduced-motion / display-mode / 输入模态 coarse | 收窄 DoD（P0-1(f)） |
| R13 | P0-1 首帧 “先渲染一帧展开（200ms 过渡）” | 是 `useEffect` 后折叠（约一帧可见）且 `containerWidth===null` 时先 docked 渲染再 useLayoutEffect 改 page（子树真 mount/unmount） | 归并到 P0-1(e)/P0-5(b) 的 gate 修复与 render-spy 验收 |
| R14 | P0-2 “hub 对断线保留 PTY 10 分钟”（刷新语义相反） | 核真（`terminal.rs:35-49`）；但补：unmount 不断 socket 时 hub **不会**回收（只在连接断开后 10 分钟） | 新增 owner 生命周期要求（P0-2(b)） |

---

### 8.7 落地顺序（布局专项 W0–W5）

| 波次 | 内容 | 依赖/说明 |
|---|---|---|
| **W0 测基座** | `test/setup.ts` 可控 matchMedia；`layoutMode.test.ts` 骨架；e2e 视口项目骨架；`router.tsx:836-910` 子路由 component 解绑（P1-10 第一步）；workspace 测试 harness 去 mock 化起步（真实 router/history、非假 TerminalView 的 mount spy） | 不改行为；防 W1 后假绿 |
| **W1a 路由契约（独立可先落）** | P0-4 全量（routeSync 纯度/互逆/origin/merge/search 合并/SessionPage 5 处导航/supersede 保留子路由）+ 属性测试 | 纯逻辑 + 单测；不依赖 LayoutMode；与 `router.tsx` 热点先对齐 |
| **W1b 首帧与 new-tab / 持久化边界** | P0-5(b)（首帧 gate、new-tab 路由 key、sessionStorage 拆偏）+ P0-6 可先落部分（持久化字段、dispose 接线） | 依赖 W1a 的 routeSync 形状；`/new-tab` 子路由需路由表/`getScrollRestorationKey`/`useAppGoBack` 同步 |
| **W1c 历史与返回** | P0-5(a)（mode 感知 push/state 标记、`leaveWorkspacePage`、Telegram back）+ P0-3（page 顶栏 safe-area/返回/标题、底安全区、docked 顶边、SidebarShowButton）+ P1-14（焦点所有权） | 依赖 P0-1 的 mode；P0-3 顶栏与 P1-14 同批 |
| **W1d LayoutMode 根因** | P0-1（layout/* + 迁移 router/SidePaneHost/SessionFilesPanel/Header/composer/TerminalTab/settings/useLedgerDesktop/input-mode 探针）+ P1-1（宽度机制）+ P1-13（ledger 入模型） | 最大块；W1b/W1c 需要的 mode 先以纯函数落地再迁 call site；D9/D10/D11/D16/D17 先拍板 |
| **W2 宿主与资源** | P0-2（WorkspacePaneFrame、registry 资源上移+owner 生命周期、reattachKey 协议、store→registry 桥、单例规范化、清理接线）+ P0-6 余下（collapsed 分端、auto-collapse 移壳、width 单 owner） | 依赖 W1d 的 mode 与首帧 gate；hub 协议前后端同批；并行脏文件注意 |
| **W3 滚动** | P0-7（chatScrollMemory、隐藏帧守卫、键盘重贴底、inset 隐藏归零、单 owner）+ P0-8（pointer 边界、scrollTo 收敛、遮罩锁+outline focus trap、scrollend）+ P1-6（Tab 状态入模型/滚动时机）+ P1-11（composer dock 测量/底安全区）+ P1-12（根固定） | 依赖 W2 的 page/状态模型；P0-7 与 P0-8 的锁共用；P0-7(6) 与 W1a push 一起验证 |
| **W4 同构 P1** | P1-2、P1-3、P1-4、P1-5、P1-7、P1-8（D12=A 时）、P1-9、P1-10 余下 | 可按模块并行；P1-10 删除尽量早做降回归成本；P1-2/3/7 共享 primitive |
| **W5 P2 + 决策** | P2-1..P2-8；D1–D17 拍板结果落文档 | P2 不阻塞；full-view/Browser/Review 另立项 |

**范围控制**：原 W1 把 P0-1+P0-4+P0-5 捆一起过大；拆为 W1a→W1b→W1c→W1d；W1a 可独立发版，不等 LayoutMode 先修 `origin`、search 吞键、SessionPage 自残折叠、supersede 丢子路由。

---

### 8.8 测试矩阵（修正版，重点“能抓回归”）

| 层 | 测试文件 | 覆盖（★=新增/修正） |
|---|---|---|
| 布局模式 | `web/src/layout/layoutMode.test.ts`（新） | 表驱动矩阵；★Windows 触屏笔电 1440→docked、iPad Pro 1366（Macintosh+touch）→single、iPhone 980 桌面站点→single；★拖侧栏 420→600→420 mode 不翻转；★首帧容器 800 不出 docked（render spy） |
| 根壳 | `router.hooks.test.tsx`、`router.a11y.test.tsx`、`routes/settings/*.test` | `/sessions` 索引 single 不渲 main；`/settings` 919/920、1023/1024 一致；★page 模式 `SidebarShowButton` 不渲染 |
| 路由/状态 | `workspace/routeSync.test.ts`、`store.test.ts`（改） | parse∘project 属性表；origin 单义；legacy 迁移一次无副作用；new-tab 独立 key/round-trip；★SessionPage 5 处导航 search 合并（真 navigate 断言）；supersede 保子路由；★persisted collapsed 不再驱动 page |
| 历史 | `workspace/workspace.navigation.test.tsx`（新，memory history） | 纯 URL 首帧；chat→file push；popstate（TanStack）折叠；工作台内 tab 不增历史；`leaveWorkspacePage` push/replace 分支；Telegram BackButton 序列 |
| 宿主/终端 | `workspace/workspace.ui.test.tsx`（扩）、`terminalRegistry.test.ts`（新）、`rust/crates/berry-hub/tests/terminal.rs` | ★不从 mock 侧判 mount：假 TerminalTab mount/release/disconnect spy；wide↔page、docked 折叠不重挂；★隐藏不 connect、不可见 RO 不 fit；★detach 断 socket 不发 close + 超时 release；★两终端并发 reattach 各带 `reattachKey` 回各 PTY；★pagehide 按 D7 |
| Tab 生命周期 | `workspace/tabs/tabs.test.tsx`（扩）、`workspace.tabbar.test.tsx`（新） | active 门控（api spy 无请求、iframe 卸载）；激活 refetch + 保留滚动/mode；状态入模型；★tab strip 60px/溢出/mask（jsdom clientWidth 400）；★overview trigger toggle 关闭；浮层夹紧/安全区 |
| 滚动 | `HappyThread.mobile-scroll.test.tsx`（扩）、`chatScrollMemory.test.ts`（新） | 隐藏帧不毁锚点；A↔B 记忆；★键盘：RO 改 clientHeight 且**不派发 scroll** → 重贴底；★隐藏帧 inset 不发布 0、复显先 inset 后 scroll；outline Tab 焦点不可进背后 + 流式不改 scrollTop；★pointer 只在 viewport 本体；★scrollend 缺失 300ms 兜底；★resetScroll 两种入口只由 memory 决定落点 |
| 停靠/宽度 | `SessionFilesPanel.test.tsx`（按 D9 改写 87-93）、`useSidebarResize.keyboard.test.tsx` | 触屏笔电 dock；iPad single；mql change 驱动；★aria-valuenow==渲染宽（920/1024/1200/1400 × 600/420/280）；拖拽写盘≤1；collapsed 不被 −748 夹 |
| Ledger | ★ `components/Bots/ledgerLayout.test.tsx`（新） | 1400 docked 工作台+账本 chat 内容宽 ≥420 且账本不压工作台；1000 视口规则；page 模式账本不盖工作台 |
| 清理 | `router.test.tsx` | 子路由只由 SidePaneHost 渲染；legacy 文件删除；无死 Provider；★`disposeWorkspaceStore` 有生产调用者断言 |
| e2e | `web/e2e/layout-*.spec.ts`（新） | 412×915、390×844 竖屏工作台（安全区/返回/滚动保持）、980×800 desktop-site、1280×800、1440×900、iPad 1366×1024；★根不滚（documentElement/body scrollHeight ≤ innerHeight） |

---

### 8.9 需拍板决策（布局专项 D1–D17）

| # | 决策 | 选项 | 修正后建议 |
|---|---|---|---|
| D1 | 移动工作台历史方案 | A URL push（chat→page 一次 push，页内 tab 切换 replace）；B 壳内 history.state；C 维持 replace | **A**（C 是 bug；B 与 URL 投影重复）。依赖 TanStack location + history.state 标记，不需自建 popstate 监听 |
| D2 | 窄屏隐藏聊天列实现 | A `display:none` + 显式保存/恢复（scroll/inset/anchor）；B 保留布局（visibility:hidden/opacity + inert） | **A 先行**；B 作为后续强化。两者都必须做隐藏帧守卫与 inset 不归零 |
| D3 | 工作台状态归属 | A session 级；B tabs 按 workspace 共享 + 偏好按 owner；C 混合 | **B 长期**；本轮若不做，固定 A 并删 workspace 迁移承诺 |
| D4 | 会话滚动记忆跨刷新 | A renderer 内存（ZCode）；B sessionStorage 跨刷新 | **A** 默认（刷新回底；一并消除与路由恢复冲突）；B 需用户明确要求 |
| D5 | 内层滚动条可发现性 | A 主滚动条隐藏不动；内层（纵向工具详情 + **横向代码/表格/图表**）thin 或 mask；B 全隐藏；C 恢复主滚动条 | **A**（范围扩到横向）；C 不做 |
| D6 | Composer 拓扑 | A 保留 overlay + `--berry-composer-inset`（修测量对象/展开/遮罩/底安全区）；B 改 ZCode sticky-in-viewport / 浮窗 `mb-[dock+12px]` | **A**；若 A 仍穿帮再评 B |
| D7 | 终端跨刷新语义 | A 持久化 terminal Tab + reattachKey 恢复；B `pagehide` 显式 close | **B**（无孤儿）；A 须与 reattachKey、hub 变更同批；无论 A/B，切会话/换根语义与 owner 生命周期必须统一 |
| D8 | 桌面 full-view | 不做 / 做 | **不做**（ZCode 仅桌面 Electron，普通 Web 与手机无入口） |
| D9 | 触屏笔电/二合一是否 dock | A 按主指针+容器/视口允许 dock；B `maxTouchPoints===0` 否决 | **A，但按 P0-1(d) 区分**：Windows 触屏笔电=desktop-web 允许 dock；iPadOS（Macintosh+touch）=tablet-web 单栏 |
| D10 | dock 阈值与 sidebar 自动收起 | A `CHAT_MIN 420 + HANDLE 4 + PANE_MIN 320` ⇒ 容器 ≥744（viewport≥1200）；B 保留 904；是否 360 级联 | **A + 不做级联**；选定后 JS/CSS/注释只能一套；配合 P0-1(b) 的“偏好宽度驱动 + 拖拽冻结” |
| D11 | 阈值与 compact 分档 | single 920 保留；compact 640 作 resolver 子档；compact-web 平台排除 | 保留 single 920；compact 由 resolver 输出（不得独立 matchMedia）；引入桌面平台排除 |
| D12 | 设置页覆盖保活 | A 本轮 overlay 保活；B 仅 scroll memory + 文档标注分叉 | **A**（仅从会话进入时保活；直达 /settings 不强依赖）；B 兜底 |
| D13 | 重型 Tab 数量上限 | A terminal/file 预览设上限 + LRU 关闭；B 仅诊断 | **A**（至少 terminal 上限；file 预览 LRU 或提示） |
| D14 | Terminal 进 recentClosed | A 纳入（重开=新 PTY）；B 保持排除并改文案 | **A**（与 ZCode 一致）；B 则必须改概览文案 |
| **D15（新）** | 发送后是否强制贴底（queue） | A 仅显式立即发送/Steer/立即发送按钮/rewind 触发（ZCode）；B 保持所有 accepted 发送贴底 | 建议 **A**；B 必须在文档声明有意分歧并保留现状测试 |
| **D16（新）** | shellKind 设备判据 | A 三档（desktop-web / tablet-web / mobile-web）+ 平台排除；B 仅 mobile/desktop | **A**（tablet 单栏不 dock，解决 iPad Pro 1366 冲突） |
| **D17（新）** | Bot ledger 与工作台 pane 的共存 | A 账本入布局 columns，与工作台互斥/同栏；B 打开账本自动收起工作台 pane；C 账本 always overlay 盖工作台 | 建议 **A 或 B**（禁止现状：chat 40px + 账本压工作台）；C 需产品接受覆盖 |

---

### 8.10 完成定义（修正版 DoD）

- **P0-1**：布局模式类 matchMedia/UA/screen/maxTouchPoints 否决只命中 `web/src/layout/*`（白名单 query 均注释用途）；resolver 纯函数输出 mode/columns；拖侧栏跨阈不翻转；首帧未实测不渲染 docked；Windows 触屏笔电 / iPad Pro 1366 / iPhone 桌面站点三行矩阵被测试钉住。
- **P0-2**：`wide↔page` 与 `session A↔B↔A` 下 `TerminalTab` 不 re-mount；`disposeWorkspaceStore` 有生产调用者；hub reattach 按 `reattachKey` 精确匹配且回落兼容；unmount 后 socket 断开或 owner 超时释放，无无界 PTY/socket；`pagehide` 按 D7。
- **P0-3**：page 顶栏含 `--route-safe-area-top` 与可访问返回；docked aside 顶边与 chat header 对齐；底安全区覆盖 page 容器与 composer 层；page 模式无 `SidebarShowButton` 压页。
- **P0-4**：`parse∘project` 属性测试通过；`/sessions/:id` 纯 URL 首帧不展开；`origin` 不再伪造；SessionPage 5 处导航不收起工作台、不吞 search；supersede 保子路由；legacy 迁移一次无副作用。
- **P0-5**：new-tab 有独立 route key 且 round-trip；chat→file push 可 Back 折叠；Telegram/浏览器 Back 序列一致；`leaveWorkspacePage` 两分支测试；首帧 gate（render spy）。
- **P0-6**：`collapsed` 分端（dock 偏好 vs page 路由）；width 写盘 ≤1/拖拽；`aria-valuenow==渲染宽`；auto-collapse 300ms 防抖 + 宽度守卫 + 模式守卫；清理闭环（删除/LRU/notFound/merged）。
- **P0-7/8**：隐藏帧不毁锚点、不把 inset 发布 0；A↔B 恢复阅读位置；**RO 高度 shrink（无 scroll 事件）重贴底**；`handleScroll` 无绕过优先级的直写；pointer 只在 viewport 本体；outline/pending 锁（focus trap + 暂停 follow + viewport lock）；无 `scrollend` 兜底；队列发送策略按 D15。
- **P1-13/14（新）**：账本进 columns 或互斥，任何组合下 chat 内容宽 ≥420 且不覆盖工作台；page 开关焦点迁移/还原正确。
- **回归**：既有 `workspace.ui.test.tsx`、`routeSync.test.ts`、`store.test.ts`、`HappyThread.mobile-scroll.test.tsx`、`useSidebarResize.keyboard.test.tsx`、`SessionFilesPanel.test.tsx`（按 D9 改写 87-93）、`router.a11y.test.tsx` 全绿；W0 的 matchMedia mock 与 harness 去 mock 化先落地。

---

## 9. Agent Runtime A/B 槽位与双活排水零停机升级架构（P12 / `2.2-W2-08` · Owner 2027-01-01 拍板）

> **架构定位**：本节是 Berry 2.2 **P12 / `2.2-W2-08`** 的正式设计规范，承接 `2.2-W2-02`（Ed25519 双钥签名与 `tar.zst` 协同包），将 Agent Runtime（`berry-runner` + `berry` CLI）从「单进程原地覆盖 + 等全机空闲后重启」升格为 **工业级 A/B 零停机运行时**。

### 9.1 问题根源与核心架构边界

- **现网痛点（见 §0.1 与 `berry-runner/src/upgrade.rs`）**：
  1. **永远等不到全机空闲**：单进程原地替换必须等整台机器所有会话静默 ≥ 1.5s（`QUIET_HOLD`）才能 `rename` 覆盖并自杀等 OS 守护重拉；只要有 1 个长回合或常驻 bot，节点就无限期卡在 `staged` 无法升级（如主机 A 长期滞后）。
  2. **离线黑窗与腰斩风险**：强切会中断在途回合；重启期间若新构建启动报错或握手失败，节点出现离线黑窗，直到连续崩溃 3 次才被动回滚 `.prev`。
  3. **多二进制版本撕裂**：原地覆盖单个可执行文件无法保证 `berry-runner` 与同机 `berry` CLI 原子同版。
- **核心设计边界（严格区分“切流”与“迁移”）**：
  - **做**：**磁盘 A/B 双槽隔离** + **不可变引导壳 `berry-shim`** + **A/B 进程短时双活 + Hub 原子切流 + A 优雅排水退场 + 健康确认窗自动回滚**。
  - **明确不做**：**绝不强做「把 A 进程中正在运行的 AI 子进程（Claude/Codex/DSH/Pi）热迁移进 B 进程」**。活子进程与父进程绑定匿名 stdin/stdout 管道、PTY fd、`BERRY_TOOL_SOCK`、进程组 PGID 及内存流式状态机，跨进程强行接管（CRIU / `SCM_RIGHTS`）极易丢帧且违背简单可靠原则。
- **三类会话的零中断处置矩阵**：

| 会话/请求类别 | 切流瞬间（Cutover）行为 | 用户体感与状态真相 |
|---|---|---|
| **新会话 / 新 Prompt / 模型中继 / 控制 RPC / 文件工具** | Hub 将 `(machine_id)` 的 `active_runner` 原子切到 **B**，新请求 **0ms 直接路由至 B** | 零黑窗，升级完成即享新版本 |
| **温态空闲会话（Warm Idle，无在途 turn）** | A 收到 `draining` 指令后主动释放空闲子进程；会话真相与上游原生 `session_id` 已持久化在 Hub DB | 用户下一次发消息时 Hub 直接派给 B，由 B 按原生 `session_id` 惰性 `--resume`/`session/load` 拉起（零迁移成本、秒级无缝切代） |
| **在途忙回合（Busy Turn，含审批/提问等待中）** | **留在 A 进程继续跑完本轮**，事件流与回执经 Hub `draining` 通道照常落库 | 正在执行的任务 0 中断、0 丢事件；本轮结束且 A 名下活跃数归零后 A 自动退出 |

---

### 9.2 磁盘 A/B 槽位规范与不可变引导壳 `berry-shim`

```text
~/.berry-rust/runtime/
├── bin/
│   └── berry-shim              # 极薄不可变引导器（~200 LOC Rust，零业务逻辑；launchd/systemd 终身只守护它）
├── slots/
│   ├── slot-a/
│   │   ├── berry-runner        # 本槽 Runtime 主进程
│   │   ├── berry               # 与本槽同提交配套的 CLI（根治 runner/CLI 版本撕裂）
│   │   └── manifest.json       # { buildStamp, sha256, ed25519Sig, installedAt }
│   └── slot-b/
│       ├── berry-runner
│       ├── berry
│       └── manifest.json
├── current -> slots/slot-a     # 原子 rename 切换的符号链接（供外部脚本与 PATH 上 `berry` 入口寻址）
├── slot-state.json             # 唯一槽位状态真相（0600，tmp + fsync + rename 原子写）
└── shared/                     # 跨槽共享只读/持久域（machine_id、per-machine 凭据、config）

~/.berry-rust/run/
├── gen-41/                     # A 进程专属运行目录：spool/、tool.sock、gateway.port、pid.lock
└── gen-42/                     # B 进程专属运行目录：物理隔离，杜绝双活期间任何文件/端口互踩
```

- **`slot-state.json` 最小契约**：
  ```json
  {
    "schemaVersion": 1,
    "activeSlot": "a",
    "activeGeneration": 41,
    "candidateSlot": "b",
    "candidateGeneration": 42,
    "phase": "cutover_confirming",
    "confirmed": false,
    "candidateBootAttempts": 1,
    "lastGoodSlot": "a",
    "updatedAtMs": 1798809600000
  }
  ```
- **`berry-shim` 职责硬边界**（对齐 Android Bootloader，保持极简不可变）：
  1. 由 `launchd` / `systemd` / Windows Service 常驻守护；OS 服务配置文件安装一次后**不再随升级改动**；
  2. 启动时读取 `slot-state.json`，拉起 `activeSlot` 进程，通过本地控制信道（Unix socket / Named Pipe）接收 `stage_ready` 事件并拉起 `candidateSlot` 进程 B（赋予单调递增 `generation = N+1`）；
  3. 仅负责：**拉起 B → 等待 B 汇报 `cutover_confirmed` 或健康窗到期 → 若 B 在确认窗内崩溃超阈值（默认 2 次）则自动把 `activeSlot` 翻回 `lastGoodSlot` 并保活 A**；
  4. **禁止**在 `berry-shim` 内写入任何协议解析、AI 适配器或业务路由逻辑。

---

### 9.3 五阶段显式 FSM 状态机（对齐铁律 L-03）

| 状态 | 进入条件 | 允许动作 | 正常跃迁 | 故障/回退跃迁 |
|---|---|---|---|---|
| `Idle` | 仅 `activeSlot`（A）在线且 `confirmed=true` | 接受升级指令 `runner.upgrade` | 收到合法升级包 → `Staging` | — |
| `Staging` | 目标版本 ≠ 当前版本且获取单飞锁 | 下载 `tar.zst`（HTTP 206）→ 校验 Ed25519 + SHA-256 → 解压写入非活跃槽 B（先清空临时目录再原子 rename 进 `slot-b/`） | 校验与落盘成功 → `CandidateBooting` | 下载/签名/校验任一失败 → 清理临时文件、回 `Idle`（A 零受影响） |
| `CandidateBooting` | `slot-b/` 完整就绪 | `berry-shim` 以 `--slot b --generation N+1 --candidate` 拉起 B；B 完成本地自检、启动独立代际小网关、连上 Hub 发 `runner.hello(role="candidate", generation=N+1)` | Hub 校验版本/能力/健康通过并下发 `hub.cutover` → `CutoverConfirming` | B 超过启动预算（默认 20s）未就绪或非零退出 → 终止 B、清理 `run/gen-(N+1)`、回 `Idle`（A 全程在线） |
| `CutoverConfirming` | Hub 已将 `active_runner` 切至 B、A 切至 `draining` | 原子更新 `current -> slot-b`；A 释放全部温态空闲会话、继续跑完手中忙回合；B 进入健康确认窗（默认 30s，需持续维持 Hub 心跳与 0 崩溃） | B 稳定度过确认窗 → 写 `confirmed=true, lastGoodSlot="b"` → `Draining`（若 A 已空则直达 `Idle`） | B 在确认窗内崩溃 ≥ 2 次或连续失联 → `berry-shim` 自动翻回 `lastGoodSlot`、通知 Hub 切回 A（或重启 A）→ `RolledBack → Idle` |
| `Draining` | B 已确认接管全部新流量，A 仍有在途忙回合 | A 只允许上报既有 `turn_id` 的事件/回执，拒绝任何新派发；A 周期检查在途任务与未 flush spool | A 活跃 turn 归 0 且 spool 清空 → A 优雅退出、清理 `run/gen-N` → `Idle` | A 超过最大排水告警阈值（默认 30m）→ 发 P1 运维告警（绝不静默强杀用户长任务；支持 owner 手动强制终止） |

---

### 9.4 Hub ↔ Runner 双代际协议与并发隔离契约（5 大必解硬骨头）

1. **Hub `ws_runner` 双代际连接表（消除“新连上来直接踢掉旧进程”）**：
   - 现有 `berry-hub/src/ws_runner.rs` 按单一 `machine_id` 存一条连接，新连接直接挤掉旧连接；升级改为按 `machine_id` 维护：
     - `active: RunnerConn`（唯一接收所有新会话、新 prompt、模型中继、MCP/文件 RPC）；
     - `candidate: Option<RunnerConn>`（仅允许 `hello`/`heartbeat`/自检，不接收业务派发，直到 Hub 原子执行 `cutover`）；
     - `draining: Vec<RunnerConn>`（上限 2，仅接收其名下已登记 `turn_id` 的上行事件、工具回调与回执，不接收任何下行新派发；断连或空转即回收）。
   - `runner.hello` 携带 `slot: "a" | "b"`、`generation: u64`、`role: "active" | "candidate"`；Hub 通过单调 `generation` 栅栏防止旧网络重连反杀新代际（对齐铁律 L-03）。
2. **`process.rs::reap_orphans` 保护存活 `draining` 槽位子进程**：
   - `<state_dir>/children/<pid>.json` 扩展记录 `owner_generation` 与 `owner_slot`（保留现有 `owner_pid` 与启动时间戳 `lstart`）。
   - B 启动执行 `reap_orphans` 时，**凡 `owner_pid` 仍存活且其 `owner_generation` 属于本机合法 `draining` 槽位，一律跳过不杀**；仅清理已死亡 owner 遗留的真孤儿，杜绝 B 刚起就把 A 正在跑的 Claude/Codex/DSH 任务屠杀。
3. **本机互斥端口与运行时文件按代际物理隔离（根治 `AddrInUse` 与文件互踩）**：
   - **随行模型网关（P10）**：A 与 B 双活期间不得竞争单一写死端口。Agent 子进程通过各自的启动环境变量获取本代际网关端点——采用 **动态空闲本地端口（`127.0.0.1:0`）或按代际命名的 Unix Domain Socket（`run/gen-<N>/gateway.sock`）**，A 名下子进程始终打 A 的网关、B 名下子进程始终打 B 的网关，零 `AddrInUse` 冲突。
   - **`BERRY_TOOL_SOCK` / `spool` / PID 锁**：全部落入 `~/.berry-rust/run/gen-<N>/`，按代际隔离读写；A 退出时自行回收 `gen-N` 目录；`shared/` 下凭据与配置对运行槽只读。
4. **`berry` CLI 与外部工具寻址一致性**：
   - 用户 PATH 上的 `berry` 指向 `~/.berry-rust/runtime/current/berry`（经 `current` 原子 symlink）；同时由 Runner 拉起的 Agent 子进程显式注入 `PATH=<本槽目录>:$PATH` 与 `BERRY_RUNTIME_SLOT`/`BERRY_RUNTIME_GEN`，保证 A 名下正在排水跑完的老回合依然调用 **A 槽配套的 `berry` CLI**，B 名下新回合调用 **B 槽配套的 `berry` CLI**，彻底消除跨代际 CLI/Runner 协议错配。
5. **跨平台 OS 权限与签名约束（macOS TCC / Windows 文件锁）**：
   - **macOS**：不同槽位路径（`slot-a` vs `slot-b`）若用临时 ad-hoc 签名，系统会视为新应用触发 TCC「文稿/完全磁盘访问」授权弹窗导致后台卡死。必须保证两槽二进制使用**同一固定证书与统一 signing identifier**（沿用固定证书签名规范），确保切槽 **0 TCC 弹窗**。
   - **Windows（与 `W2-06` 协同）**：Windows 禁止覆盖运行中的 `.exe`，而 A/B 双槽天然写入非活跃槽目录（`slot-a` ↔ `slot-b`）+ junction/指针文件切换，**反而天然消灭了 Windows 覆盖运行中二进制的锁文件难题**，且命名管道按 `\\.\pipe\berry-tool-gen-<N>` 隔离。

---

### 9.5 三期实施拆解（严格串行门禁，杜绝 Shelfware）

| 阶段 | 范围与核心交付 | 独立可验证出口 |
|---|---|---|
| **Phase 1 · 磁盘 A/B 槽位 + `berry-shim` 引导器** | 落地 `slots/{slot-a,slot-b}` + `current` + `slot-state.json`；新增独立薄 crate `berry-shim`（≤ 300 LOC，零业务依赖）；`upgrade.rs` 解包 `tar.zst`（`berry-runner` + `berry`）写非活跃槽；实现 `confirmed` 健康窗与启动崩溃自动翻回 `lastGoodSlot`；更新 `install.sh`/launchd/systemd 模板指向 `berry-shim`。 | 单机故障演练：注入启动即 `exit(1)` 的坏 B 构建，3 秒内自动回滚 `slot-a` 且服务恢复在线；`berry` 与 `berry-runner` 同槽原子同版。 |
| **Phase 2 · 双活资源隔离 + Hub 双代际路由** | Hub `ws_runner` 拆 `active` / `candidate` / `draining` 三槽状态表与 `generation` 单调栅栏；`process.rs::reap_orphans` 尊重存活 `draining` owner；`model_gateway`、`BERRY_TOOL_SOCK`、`spool` 迁入 `run/gen-<N>/` 按代际隔离；子进程注入本槽 `PATH` 与网关地址。 | 本地双进程并跑集测：A 与 B 同机同时在线 60s，0 `AddrInUse`、0 文件锁竞争、0 孤儿误杀；Hub 仅向 `active` 派发新会话，同时完整接收 `draining` 上报的流式事件。 |
| **Phase 3 · 全自动双活排水 Cutover + 混沌验收** | 打通完整五阶段 FSM（`Idle → Staging → CandidateBooting → CutoverConfirming → Draining → Idle`）；Web/移动端设备页展示双槽状态（当前槽位、`draining` 剩余回合数、升级/回滚回执）；接入 CI 自动化故障注入 E2E 与真实主机灰度演练。 | 4 大混沌场景 100% 绿：① 忙回合期间 OTA 升 B（新任务 ≤2s 进 B、A 跑完自退 0 丢事件）；② 坏 B 签名篡改拒装；③ 坏 B 握手超时/秒崩自动回退 A 零断流；④ 排水期间断网重连不反向抢占 `active`。 |

---

### 9.6 机械验收门禁（DoD · 对齐铁律 L-01 / L-03）

- **零停机门禁**：忙回合期间触发 `runner.upgrade`，升级全过程设备状态永不掉线（`active: true` 连续无断档），新会话首包在 Cutover 后 `≤ 2s` 由 B 承接，A 名下在途回合 100% 正常完结并自动退出。
- **自动回滚门禁**：注入 3 类故障 B 包（非法签名 / 启动即崩溃 / 拒绝握手超时），Hub 与 `berry-shim` 在预算内自动回退，A 进程全程零断流、`slot-state.json` 正确记录回退原因并上报可观测回执。
- **隔离与安全门禁**：`reap_orphans` 单测覆盖存活 `draining` owner 不误杀 + 死亡孤儿必清扫；双活并发测试覆盖 `model_gateway`、spool、tool-sock 0 冲突；macOS 同签名切槽实测 0 TCC 弹窗；`berry-shim` 保持无业务依赖（纳入 `check-architecture.sh` 依赖红线 A1）。

---
