# Berry 2.2 架构演进计划（基于 7 域法证复盘）

> - **实测基线快照**：`db87af0a`（2026-12-31 生产 Hub `08e57b97` / Web `db87af0a` / Runner `db87af0a` 三端在线实测）——**§2 与 §5 的「实测列」以此冻结为准**。
> - **执行基线（2027-01-01 计划重整快照 `4c330808`）**：仓库 `main == origin/main == origin/rust-rewrite`（生产实测与逐任务收据见 [`berry-2.2-ledger.md`](berry-2.2-ledger.md) §1；基线指针不重写 §5 实测列）。
> - **评审方式**：六轮 `workflow` 多维法证复盘——① **7 域静态/运行时架构审计**（8-Agent）；② **近三天 415 次提交尸检**（4-Agent，沉淀机械铁律，现累计 **21 条** L-01–L-21 见 §1）；③ **2.2 计划红队查漏补缺**（4-Agent 对抗核查，修复 10 处 DAG/零停机切换/回滚/安全/缓存陷阱）与 **2027-01-01 日间实战/Workflow 复盘**（§1.3）；④ **Web 布局原理 × ZCode 对齐专项**（10-Agent，独立文档 [`berry-2.2-web-layout-zcode.md`](berry-2.2-web-layout-zcode.md)，排入 Berry 2.3）；⑤ **Agent Runtime A/B 零停机双活排水架构定稿**（独立文档 [`berry-2.2-runtime-ab-upgrade.md`](berry-2.2-runtime-ab-upgrade.md)，Phase 1 并入 `W2-02`、Phase 2/3 排入 Berry 2.3）；⑥ **2027-01-01 计划重整复核**：拆 4 份文档、消 6 组硬冲突、按 2.2 / 2.3 / 2.4 发布火车重排 DAG（重整记录见 [`berry-2.2-ledger.md`](berry-2.2-ledger.md) §5）。当前规模：**12 大架构支柱（P1–P12）/ 34 项编号任务（Wave 0–3）/ 28 项硬指标（§5）/ 12 条已确认 Owner 决策（§6）**；配套文档：`berry-2.2-ledger.md`（基线+台账）、`berry-2.2-web-layout-zcode.md`（§8 布局专项）、`berry-2.2-runtime-ab-upgrade.md`（§9 A/B 升级）、`berry-2.2-file-relay-and-delivery.md`（P11 详设）。
> - **前序文档**：[`berry-2.1-architecture.md`](berry-2.1-architecture.md) · [`berry-2.1-parity-addendum.md`](berry-2.1-parity-addendum.md) · [`../architecture-constitution.md`](../architecture-constitution.md)
> - **首要目标（Owner 2027-01-01 指定 · G0 零踩坑复发）**：把 12-29~01-01 全部弯路与铁律固化为 2.2 所有任务共用的验收前提（证据化闭环 / 基线单一 / 契约单一 / 计划可实施），详见 §0.0 与 §4.4 机械门禁。
>
> **★2.2 总纲（Owner 2027-01-01 拍板 · 已确认）**：Berry 2.2 = **彻底全面转 Rust、彻底淘汰旧栈、全面迁移**。终态定义：协议/事件/状态机/存储/调度/通知/模型网关/中继/鉴权/CLI/工具/Runner/Web 数据层/移动端数据内核 **100% 为 Rust（含 Wasm/UniFFI 产物）**；旧 TS 栈与旧实现（`web/src/core-bridge`、TS 影子状态、`shared/` TS、`android-next/`、`ios-next/`、旧 MCP 胶水、Bun 运行时路径、旧 TS 工作流/脚本）**物理删除至 0 文件/0 引用**。不保留双轨、不保留“旧实现回退”、不把新逻辑写回 TS/Bun；Web 与移动端只允许保留**无业务逻辑的原生呈现 UI 薄壳**（React/TS、Compose、SwiftUI）。

---

## 0. 复盘总判：Berry 2.1 做对了什么，以及 2.2 必须解决的 6 大结构性断层

### 0.0 2.2 目标体系（验收终态；含 Owner 2027-01-01 指定的 **目标 G0 · 零踩坑复发**）

**目标 G0 · 零踩坑复发（Zero-Regression / Evidence-First Delivery）**：把 12-29~01-01 实战中踩过的全部弯路（D-01–D-23）与铁律（L-01–L-21）制度化，成为 2.2 所有任务共用的验收前提——**同一类坑不在 2.2 实施中复发；没有证据不得宣布完成**。G0 不是“去写文档”，而是四个可判定目标：
1. **证据化闭环**：任何任务/条目只有同时具备「代码提交 + 门禁实跑结果 +（涉及运行面）部署收据/BuildStamp」才可标 `完成`；缺一项只能记 `部分` 并在 [`berry-2.2-ledger.md`](berry-2.2-ledger.md) 列出剩余门禁。计划、README、协议/Env 文档与实现同提交；过期声明与假闭环按缺陷处理。
2. **基线单一**：`main = origin/main = origin/rust-rewrite`；hub / web / runner / CLI 的 `/health`、`/version`、`/version.json` 与 `runner.hello.runtimeBuild` 指向同一提交；部署只从干净 tip 构建、拒 `-dirty`；落后机器/未部署组件在 ledger §1 显式标红。
3. **契约与状态单一**：一个业务事实只有一个 Rust 类型/枚举/状态机来源；`W0–W2` 过渡期经生成或严格校验贯通 schema → `shared` zod/严格解析 → Web/移动端 UI → CLI → 测试，`W3-04` 删除 `shared/` 后改为 `berry-protocol` 生成的无 Zod 轻量 TS 契约单源；破坏性历史操作只有一条写栅栏；禁止“改一处漏三处”和“半修复当闭环”。
4. **计划可实施**：2.2 计划按「总纲（本文）+ 执行台账（`berry-2.2-ledger.md`）+ Web 布局专项（`berry-2.2-web-layout-zcode.md`）+ A/B 升级详设（`berry-2.2-runtime-ab-upgrade.md`）」四份单一职责文档组织；结构/计数/依赖/兼容矩阵/台账/决策/范围外清单自洽，文档随交付滚动整合（CI 校验计数、链接与台账提交可达），不堆积重复账或互相矛盾的目标。

| 目标 | 终态成功标准（验收口径） | 主责支柱 / 任务 |
|---|---|---|
| **G0 零踩坑复发** | 上述四条的机械门禁（§4.4）全绿；0 假闭环 / 0 分支分叉 / 0 脏构建 / 0 契约漂移；每个 `完成` 有提交+实跑+收据 | 全部任务；`W0-06`/`W0-08`/`W0-10` |
| **G1 零静默失效与零信任** | Outbox 同事务+全部 P0 告警可重试；per-machine 凭据、去 `?token=`/旧 Admin/子进程密钥；宿主告警 100% 送达 | P1；`W0-01`/`W0-02`/`W0-04` |
| **G2 唯一状态机与极薄端壳** | `berry-domain` 78/78 唯一 reducer；Wasm 达标；Web/移动端业务状态/协议/存储 100% Rust（Wasm/UniFFI），旧栈物理 0 | P2/P6/P7；`W1-01`/`W1-02`/`W1-07`/`W2-03`/`W2-05`/`W3-02`/`W3-03`/`W3-04` |
| **G3 真零复制与破坏性写正确** | 50K 事件 fork/rewind ≤5 行写；删/叉/退统一写栅栏 + 乐观锁 + 边状态结算，0 裂脑/0 死锁/0 残留 | P3；`W1-03` + 已交付 RC-M2 `34048ba2` |
| **G4 控制/数据隔离与随行网关** | 独立 relay WS 不再饿死控制帧；分片 `chunk_count+sha256`；Runtime 本机网关直连上游 + hub 中继鉴权/预算/熔断，hub 不直连上游 | P4/P10；`W0-03`/`W1-04`/`W1-05`/`W1-08` |
| **G5 CLI-First、统一版本与供应链** | 旧 MCP/明文 Token 清零；`berry-tools` 单一源；Ed25519+206+双二进制 + 磁盘 A/B 双槽原子 OTA；全端 BuildStamp 可观测 | P5/P9/P12；`W2-01`/`W2-02`（含 P12 Phase 1）/`W2-06`（2.4）/`W3-01` + `W0-10` |
| **G6 全栈纯 Rust 与旧栈清零** | 业务核心/状态/协议/存储/数据层/CLI/Runtime 100% Rust；`core-bridge`/旧 TS 影子/`shared/`/`*-next`/旧 TS 栈/兼容壳物理 0 文件 0 引用 | `#7` 总纲；`W2-03`/`W3-01`/`W3-02`/`W3-04`/`W3-06` |
| **G7 机器级 Runtime、任意目录与可观测/DR** | 一次启动无运行目录限制，任意目录可开工作区，权限不足走 OS 授权引导；健康/指标可观测；异地加密备份 RPO≤24h；文件交付平面安全可用 | P8/P11 + `W0-09`/`W0-11`/`W1-06`/`W0-04`/`W2-07` |
| **G8 零停机与可回滚** | 混版本双读矩阵（§4.2）逐条过闸；回滚有数据兼容窗与演练收据，不回滚出裂脑；Agent Runtime 磁盘 A/B 零停机升级 | P1/P3/P4/P5/P12；`W0-02`/`W1-03`/`W1-04`/`W2-02`/`W2-08`/`W3-06` |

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

### 0.1 执行基线与已交付（已迁入 [`berry-2.2-ledger.md`](berry-2.2-ledger.md)）

> 执行基线（仓库 tip / 生产 BuildStamp / 迁移水位）、2.1 收尾交付、计划外已交付（连接池重构、思考档位统一、2 档预加载秒开、滚动陷阱修复等）与 34 项任务逐条进度台账，统一见 [`berry-2.2-ledger.md`](berry-2.2-ledger.md)（append-only，避免总纲随部署滚动漂移）。基线纪律：每次部署必须从干净 tip 构建，台账落 `/opt/berry-rust/deploys.log`，hub/runner/web 版本不一致必须显式标红。

## 1. 实战复盘（12-29 ~ 01-01）→ 23 大真实弯路与 21 条「永不再犯」2.2 铁律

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

### 1.2 消化为 Berry 2.2 的 21 条「永不再犯」工程与架构铁律（全焊机械门禁）

| 铁律 ID | 铁律内容 | 封堵弯路 | 机械化 CI / 编译 / 测试门禁 |
|---|---|---|---|
| **L-01** | **主路径接线即交付（Zero Shelfware）**：任何能力未接通真实生产入口且未通过跨边界生命周期验证，禁止标记完成或拆「先落壳后接线」提交。 | `D-01` | `cargo check --workspace --lib --bins` 强制 `-D dead_code`（禁无生产调用者的 `#[allow(dead_code)]`）；CI 新增跨边界接线集测（温态 dsh 2 轮 `BERRY_TOOL_SOCK`、OTA 拒伪签、Outbox 500→200、`selftest.sh` 验包同含 `berry` CLI）。 |
| **L-02** | **分层存储唯一水合管线**：热行、溢表、checkpoint、`?light=1` 必须经唯一类型安全路径（`RawProjectionRow → HydratedProjection`）顺序执行，编译期禁止旁路。 | `D-02` | 私有化 `row_to_projection`，强制 `load_hydrated_projection_in_tx()`；MySQL 8.4 固化全链闭环测试（`>24KiB` 溢表 → 无关事件追加零清空 → checkpoint 非 NULL → `runner_restarted` + `?light=1` 裁剪零残留）。 |
| **L-03** | **控制面显式 FSM 与持久化时钟**：重连/spool/队列/升级/stall 建模为显式 Rust `enum` FSM；跨重启计时落 DB；连接循环全量 `catch_unwind`；liveness 仅认对端活体心跳。 | `D-03` | `berry-hub` 控制面 FSM 矩阵测试穷举 `(hello, spool_drained, offline, resume, cancel, hub_restart, panic, concurrent_upgrade)`；非 ASCII panic 注入验证立即拆连零幽灵连接；无单飞锁与并发压测禁止切默认升级模式。 |
| **L-04** | **网关四象限失败契约（No Early 200 SSE）**：先获上游真实状态码再发 SSE 200（429/5xx 必透传触发熔断）；禁止无超时默认 client 与 2 MiB 默认体限；分片强制 `chunk_count+body_sha256`。 | `D-04` | `model_gateway`/`relay` 四象限契约测试（4×4 × `{200,401,429,500}` × `{>6MiB, 首字节取消, AddrInUse}`）；`check-architecture.sh` 禁业务 crate 直调 `reqwest::Client::new()` 或漏配共享 32 MiB body limit。 |
| **L-05** | **零二进制 Wasm 入库与闭环依赖指纹**：严禁 `.wasm` 常驻 git；由构建/部署按 `wasm32` 传递依赖闭环键命中内容寻址缓存自动产出，体积首日硬顶。 | `D-05` | 从 git 移除 `berry-client-wasm/pkg/` 与粗粒度 `pkg.source-hash`，改为 `build-wasm-pkg.sh` + `cargo metadata --filter-platform wasm32-unknown-unknown` 缓存键；CI 强制 `check-wasm-size.sh` + `twiggy`（统一口径：**W1-02 裸核 `≤ 420 KiB` → W1-07 终态含 6 大 Presenter `≤ 520 KiB` gzip-9**；单 PR 净增 `> 20 KiB` 阻断，W1-07 拆分后**单 Presenter ≤ 15 KiB**；过渡期 `≤ 570 KiB` 棘轮）。 |
| **L-06** | **依赖分层拆巨石与零环同体**：拆单体必须按单向依赖（`types → core → adapters`）一次拆清，禁止为凑行数机械竖切；拆分/清告警必过全目标编译与零环门禁。 | `D-06` | 将 `bun scripts/architecture/check.ts`（0 cycles）+ `cargo clippy --workspace --all-targets -- -D warnings` + `architecture-limits.json` 单调只减棘轮（1,200 预警 / 1,500 硬阻断、禁新增 `overrides`）焊死在同一脚本与 pre-commit。 |
| **L-07** | **多 Agent 防吞没与冻结 Crate 编译哨兵**：锁死本地/CI 工具链；迁移号 rebase 后统一分配；合流拦截静默删新代码；被排除/冻结 crate 保留 CI 编译哨兵。 | `D-06` | 根 `rust-toolchain.toml` 钉死精确 Rust 版本；`scripts/next-migration.sh` 分配迁移号；合流脚本检测无 `Revert` 声明却净删近 24h 新文件/字段即阻断；协议公共枚举加 `#[non_exhaustive]`，CI 必编 `berry-client-uniffi`。 |
| **L-08** | **类型层 Default-Deny 鉴权与封装有界内存**：认证边界靠独立 Axum Extractor 类型默认拒绝；子进程 spawn 默认剥离宿主密钥；`AppState` 禁止裸无界 Map。 | `D-07` | 拆 `HumanCaller / RunnerCaller / BotToolCaller / SessionToolCaller` 独立 Extractor + 全路由遍历 403 集测；4 适配器 + PTY spawn 断言 0 命中 `BERRY_*_TOKEN`/`DATABASE_URL`；`check-architecture.sh` 禁 `AppState` 新增裸 `HashMap`。 |
| **L-09** | **先冻结清引用再删目录 + 代码生成 Env 文档**：目录退役严格串行「打捞 → 0 引用 → 物理删除」；规则脚本必跑自测；Env 文档由代码注册表自动派生。 | `D-07` | `architecture.yml` 强制 `bun test scripts/check-pitfalls.test.ts` + `gen-web-parity-baseline.py --check` + 退役目录 0 引用扫描；`config_schema.rs` 经 `check-env-docs.sh --generate` 自动生成 `rust/docs/env-vars.gen.md`（忽略 `env_remove` 字面量），消灭 `architecture.md` 热点。 |
| **L-10** | **Web 单源语义 + 实机 393px 几何/Hook 门禁 + 分片 Fallback i18n**：跨端规则只留 Rust 单源；视觉/性能大改必先测并过真移动端视口检查；Locale 分片允许回落 `en`。 | `D-08` | Web CI 启用 `eslint-plugin-react-hooks` + CSS `@layer` lint；Playwright 393px 冒烟验 4 浮层不裁切、气泡不溢出、ThoughtSlider 防洪泛、HappyThread 哨兵几何；`routes-*` 0 shadowed route & Blob 契约测试；Locale 分片 + 自动格式化 pre-commit。 |
| **L-11** | **证据化闭环与账实同源**：完成必须同时有「代码提交 + 门禁实跑 + 部署/版本收据」；计划文档的基线、实测冻结值、台账、完成状态与真实提交可达；过期声明/假闭环按缺陷修复；Owner 未确认的决策不得写成已锁定。 | `D-10` | `check-architecture.sh` A4 文档链接 + 计划台账 lint（P/任务/指标计数与正文一致、`完成` 行必须含可解析提交号与门禁名、引用 commit 必须在历史中）；CI 禁止删除「未做/剩余」验收行；每次发布写台账收据。 |
| **L-12** | **交付基线单一与同源 BuildStamp**：分支/构建/部署三者同源；只从干净 tip 构建、拒 `-dirty`；hub / web / runner / CLI 的 `/health`、`/version`、`/version.json`、`runnerBuild` 必须一致；落后机器必须显式标红并触发升级。 | `D-09`, `D-17` | pre-commit + CI 校验 `main = origin/main = origin/rust-rewrite` 或明确 rebase 队列；`deploy-hub.sh`/`deploy-web.sh`/`deploy-runner.sh` 强制 BuildStamp 注入与脏树拒绝；发布后验收脚本比对 4 处 BuildStamp，不一致 exit≠0；机器列表 `runtimeBuild` 落后即标红。 |
| **L-13** | **破坏性历史操作统一写栅栏 + 锁序纪律**：delete/fork/rewind/clear/消息删截共用一把写栅栏与 `(expectedEpoch, expectedLastSeq)` 乐观锁；门内结算 checkpoints/resume prompts/native id/session_tasks/seed；禁止持锁期间调用会重入同一锁的结束回合路径；活跃回合统一拒绝或门外等待。 | `D-11` | `session_fence` 并发测试（同期望仅一个成功）、死锁超时测试（持栅栏结束 turn 必须回归红）、边状态残留断言（checkpoint/resume/native metadata/tasks 清零）、活跃 turn 409 测试。 |
| **L-14** | **契约单源 + 端到端接线 + 路由/鉴权/缓存/密钥四同步**：一个字段/开关必须贯通 Rust 类型 → schema → 端侧严格解析 → UI/CLI/移动端 → 测试（**阶段口径**：`W0–W2` 过渡期 = `shared` zod/严格解析；`W3-04` 删除 `shared/` 后 = `berry-protocol` 生成的无 Zod 轻量 TS 契约 + 移动端 UniFFI 强类型）；改路由/绑定/权限/地址必须同时失效路由缓存并持久化密钥清除，不得只改一处或伪造健康为绿。 | `D-12` | `berry-schema` 生成与端侧契约差异校验；strict schema golden 解析（含 `relayMachineId`/三 agent 等）；UI 表单与 API 集成测试；配置变更清除 `relay_routes`/sealed key 的集成测试与“pin 离线→明确失败非假绿”测试。 |
| **L-15** | **局部修复≠任务闭环（不伪造部分完成）**：任何只修了症状/一部分路径的改动只能标 `部分` 并保留在 [`berry-2.2-ledger.md`](berry-2.2-ledger.md) 台账；所有剩余门禁（如全 P0 告警入 Outbox、同事务、故障注入、真实入口）全部满足才可标 `完成`；健康/缺失/未知值不得伪造为 0/绿。 | `D-13` | 台账状态机：`未开始→部分→完成` 只能由门禁清单全绿推进；CI/评审抽查 `完成` 行逐条附件；outbox 500→200/SIGKILL/同事务故障注入 E2E；health metrics 缺项显示 null/未知不显示 0。 |
| **L-16** | **文档/部署脚本即可执行契约**：迁移文档、README、部署/救援脚本与代码同 PR 更新；路径/命令/二进制名必须指向当前栈；shell 脚本除语法检查外须有临时 HOME/假依赖干跑验证；禁止保留旧 1Panel/openresty/Bun/berry-bot 路径假装可用。 | `D-14` | `check-architecture` A4；`bash -n` 全脚本；关键脚本（rescue/backup/swap）在 selftest 的隔离 HOME/假 curl 等夹具下执行并断言退出码与日志；退役路径 0 命中扫描。 |
| **L-17** | **并行实施纪律与计划整合**：持久工作树不在 `/tmp` 留未提交改动；小步提交+私有 target；部署/门禁必须在回合内等到结束行；冻结兼容壳禁止继续扩写；2.2 计划按「总纲（本文）+ `berry-2.2-ledger.md` + 两份专项文档（Web 布局 / A/B 升级）」整合，计数与引用随改随校，不堆积重复账；**全局 WIP ≤ 3**（现有 `部分` 任务未结清前不开新坑）。 | `D-15`, `D-16` | 工作树位于持久目录且 `git status` 干净开/收；CI 计划 lint（§4.4）校验标题计数、任务/指标数量、链接与台账提交；合流检查拒绝未声明删除与 compat 目录净增。 |
| **L-18** | **UI 语义单一形态 + 审计只补不删**：一段连续工作按 ZCode `ConsecutiveSummaryGroup` 语义分组——`reasoning` 与 standalone 工具行都是组内项，连续项 ≥2 时必须全部（含思考行）渲染在同一个 `WorkSummaryGroup` 的导线列表内，`<2` 项直接渲染单项（不出现“工具 1”这类冗余摘要头）；同一轮/相邻文本/工具组块/continuation 之间不得让思考行忽而裸行忽而组内。审计/重构/对齐 ZCode 时不得以“口径不严谨”为由删除已有用户可见功能/信息块，只能改准确标签、标来源/时间窗口或降级；测试锁“功能仍在 + 分组唯一”，禁止写断言某功能已删除的通过测试。 | `D-18`, `D-19`, `D-23` | `AssistantMessageContent.test.tsx` 锁连续 thinking+tools 聚成一个 `work-summary-group`（思考行在组内）、孤立单项直接渲染、单工具无冗余摘要头、continuation 每段一个组；`ContextUsagePopover.test.tsx` 锁上下文组成/缓存命中率存在；AGENTS.md §3.10 审计只补不删；UI PR 对照既有可见功能清单评审 |
| **L-19** | **单一 `berry-bot` 二进制 + 单一稳定签名身份 + 单一状态根（命名/安装/更新大一统）**：对外只有一个可执行文件与一套服务身份（原 runner 改名 Berry Bot Runtime / `berry-bot runtime`）；任何机器上不再散落旧 `berry-bot`/`berry-runner`/`berry-hub`/npm CLI/历代备份；macOS 签名必须是固定证书身份（identifier + cert leaf/TeamID），禁止每次更新换 ad-hoc CDHash；安装/OTA 换盘必须核验并保留该 requirement。 | `D-20` | `codesign -d -r-` 断言 `identifier berry-bot and certificate leaf/TeamID`（非 `cdhash`）；CI/`deploy-runner.sh` 出 mac 包前签名、`ota_verify`/`upgrade.rs` 拒收非固定身份；跨构建更新后 TCC 授权实测仍匹配；旧路径/旧 plist/28 份备份/旧名 0 残留扫描；服务单元名不含 runner |
| **L-20** | **Web 壳更新必须可证且必达（导航网络优先 + 更新可重试 + 版本溯源）**：Service Worker 的导航路由必须先于 precache 路由注册（否则 `/` 经 directoryIndex 命中旧 `index.html`，刷新永远拿不到新壳）；新壳投递对隐藏页/输入中页面不得静默放弃或永不重排，页面运行壳与 `/version.json` 不一致时必须主动提示/重载；部署版本号必须由干净 tip 注入（`BERRY_BUILD_GIT_SHA=$TIP`），构建产物与 `version.json` 同源。 | `D-02`, `D-21` | `swShellRoutes.test.ts` 锁导航路由先于 precache 路由；`shellUpdate.test.ts` 锁 `navigate` 失败改发 `SHELL_ACTIVATED`、隐藏/输入/安静等待可重试、仅冷却窗终止自动重载；`usePwaUpdate.test.ts` 锁 `/version.json` 差分触发提示与更新失败重试；部署验收核对 `/version.json` gitSha/入口哈希与构建 commit 一致 |
| **L-21** | **相邻块不得吞并/改写另一块的语义（joined 卡片边界）**：assistant-ui 合并连续 assistant 消息时 `metadata.custom` 由后块覆盖前块，任何整卡特殊渲染块（`cli-output`、`codex-review`）必须独立成卡（前后 `joinStrategy:'none'`），禁止其 `kind` 覆盖同卡推理/工具；嵌套子工具 children 不得静默丢弃 `agent-reasoning`，`CodexReasoning` 这类合成工具必须按思考行（同一 `ReasoningGroup` 形态）渲染。 | `D-22` | `joinBoundaryBlockIds` 单测 + `assistant-runtime.snapshots.test.tsx` 锁「trailing cli-output 不吞前置 reasoning」「CodexReasoning 产 reasoning part」；`ToolMessage.nestedReasoning.test.tsx` 锁嵌套 `agent-reasoning` 可见且同 `.aui-reasoning-group`/`.zcode-work-row` 形态 |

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
| **D-18** | **UI 审计把已有上下文详情删掉** | 2027-01-01 样式 1.0 审计（`e7bdca73`）把 composer 上下文弹窗的「上下文组成（缓存读取/缓存写入/新增输入 + 占比）+ 缓存命中率」整块删除，理由只是最近一次请求不是“平均命中率”；还写了断言它不存在的测试；用户发现后问“为什么审计了功能会丢掉” | 把“口径不严谨”误当成删除功能的理由；没有“审计只补不删”的硬约束，测试锁住了删减结果 | 已恢复详情并改标签为「缓存命中率」，补回归测试；写入 AGENTS.md §3.10 | L-18 |
| **D-19** | **同一个思考折叠区出现两种形态** | 2027-01-02 截图：`思考 持续了几秒` 有时直接挂在 `已工作 34 秒` 下（裸 `ReasoningGroup`），有时缩进+竖线挂在 `已执行 1 命令`/`已查阅 8 项，工具 1` 的 `WorkSummaryGroup` 里；同一轮里两种形态并存 | 两层分组叠加：`buildVisibleChatBlocks` 按 2+ 连续工具打 `ToolGroupBlock`，`renderWorkRegion` 又把「reasoning + standalone tools」整段包进 `WorkSummaryGroup`，且只在 `segTools.length > 0` 时包组 → reasoning 是否被包取决于相邻工具数量/中间文本/用户工具显示模式；现有测试只锁“混合段有 work-summary-group”没锁思考形态唯一 | 初版（`bec3d563`）误把思考行移出 `WorkSummaryGroup`，用户 20:52 截图仍不对（裸思考行与单工具摘要组交替）；按 ZCode 语义二改为连续 reasoning+工具 ≥2 进同一组、<2 单项直出（见 D-23） | L-18 |
| **D-20** | **二进制/进程/命名散落 + macOS 更新后 TCC 反复重授权** | 家里同时存在 5 个 Rust 产物 + 旧 `/opt/homebrew/bin/berry-bot`(157 MB, hapi 签名)、旧 `com.berry.bot.*` plists、npm `berry`、`~/.berry-rust/bin` 28 份备份(309 MB)；当前 runner ad-hoc 签名 requirement=`cdhash H"591034…"`；tccd 日志 07:13–07:48 每次换版后 `Failed to match existing code requirement` → `AUTHREQ_PROMPTING`（Downloads/NetworkVolumes/Photos/MediaLibrary，Desktop/Documents 同机制），子进程也被归因到 runner；Owner 明确否决 `runner` 名称，定名 `berry-bot` / runtime | 无“单一二进制 + 单一稳定签名身份 + 单一状态根”约束；发布/安装/OTA 三次都绕过证书签名，只做 ad-hoc/--verify；旧代产物不清理 | L-19 |
| **D-21** | **修复已上线但旧页仍复现两种思考形态（Web 壳更新链路失灵）** | 2027-01-02 思考形态修复（`bec3d563`）上线后用户仍见部分会话旧形态；workflow 三路审计 + 线上 Chrome DOM 实测 16 个会话：新代码下所有 reasoning 均直接挂 work-list（0 个在 work-summary-group），问题在旧页继续运行旧 bundle：① `sw.ts` 先注册 precache 路由再注册 `NavigationRoute`，`/` 经 directoryIndex 命中 precached 旧 `index.html`，network-first 永不可达；② 隐藏页激活时 `client.navigate()` 失败/返回 null 被吞，页面无 ping/无横幅永久停在旧壳；③ 可见页激活遇 composer 聚焦/composing 直接放弃空闲重载且不再重排；④ `checkForUpdate` 在“旧页 + 新 SW 已 active”时误报 Up to date；⑤ 16:27 构建版本溯源错位（`deploy-web.sh` 把 label 当 gitSha，修复 `9fb09819`→`f37863cf`） | 只测 `renderWorkRegion` 单测与新开标签，未验证“已打开的旧页如何换壳”；SW 路由顺序与 PWA 更新状态机缺行为测试；部署版本注入与构建内容未绑定 | 已修：`sw.ts` 经 `registerShellRoutes` 先注册导航路由；`shellUpdate.ts` navigate 失败改发 `SHELL_ACTIVATED`；`usePwaUpdate.ts` composing/hidden/quiet 可重试 + `/version.json` 差分主动提示 + update 失败重试；补单测并在本表 L-20 固化 | L-20 |
| **D-22** | **思考可见性仍受相邻块影响（三处周边缺陷）** | 2027-01-02 二轮审计在两种形态修复后发现：① joined 卡片 `metadata.custom` 被后块覆盖，`[reasoning, cli-output]` 整卡只渲染 CliOutputBlock，前面的思考/工具整轮被藏（F8）；② Task/Agent 嵌套子代理的 `agent-reasoning` 被 `HappyNestedBlockList` 静默丢弃（F4）；③ Codex 合成 `CodexReasoning` 作为 standalone 工具行显示 "Reasoning"，与真正思考行形态不同（F6） | 注释误以为 `joinExternalMessages` 保留第一块 `metadata.custom`，实际按后块覆盖；嵌套列表和合成工具未走同一思考语义 | 已修：`joinBoundaryBlockIds` 在 cli-output/codex-review 前后强制断卡；嵌套列表新增 `NestedReasoningRow`（同一 `.aui-reasoning-group`/`.zcode-work-row` 形态）；`CodexReasoning` 转为 reasoning part；补 4 个测试 | L-21 |
| **D-23** | **ZCode 工作摘要组语义理解反了（二改）** | 用户 2027-01-02 20:52 截图：`思考 持续了几秒` 裸行与 `已执行 1 命令`/`工具 1` 单工具摘要组交替。对照 ZCode 源码研究 §2.2：`ConsecutiveSummaryGroup` 把 `reasoning` 与 explore/run/change/session 工具一起算组内项，**≥2 项才成组且全部在带导线展开体内，<2 项直出**；首版修复把 reasoning 排除出组、又把单工具包成摘要组，恰好两头都反 | 只看 Berry 局部代码、没对照 ZCode 分组规则；测试锁死了“思考永不在组内”的错误不变量 | 已改 `renderWorkRegion`：按渲染项（连续 reasoning 段=1 项、每个 standalone 工具=1 项）聚组，≥2 项进 `WorkSummaryGroup`（tools 参与统计、思考与工具同处组内），=1 项直接 `renderRange`；测试改为锁连续序列同组、孤立单项直出、单工具无冗余摘要头 | L-18 |

---

## 2. 七大域法证核查关键发现摘要（精确落点）

> **冻结基线说明**：本章为 `db87af0a` 冻结法证快照（2026-12-31），用于追溯问题根因，**不复写历史扫描数字**；2027-01-01 之后的实际进展、真实行数/体积/迁移水位与已交付收据见 [`berry-2.2-ledger.md`](berry-2.2-ledger.md)。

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

| 2.1 曾记「已闭环」 | 实测（`db87af0a` 基线） | 转入 2.2 任务 | 截至 2027-01-01 15:00（详见 ledger） |
|---|---|---|---|
| 唯一 reducer（W1-01/02） | 3 套 reducer，6 处分叉；`berry-domain::fold_delta` 38/78 且无生产调用；无 `event-ser` 类 feature | `2.2-W1-01` | 未开工 |
| Wasm ≤ 480 KiB | gzip-9 566,508 B（553.2 KiB），门禁已放宽到 570 KiB | `2.2-W1-02` | 未开工（另有 `2.2-W0-07` 去 git 二进制） |
| Web Parity 100% / `core-bridge` 退场（W2-04） | `core-bridge` 16.4K LOC、170 RouteDef（另 27 条在 `facadeRoutes.ts`）；TS 影子状态 23.7K LOC；`vendor-voice` 488 KB | `2.2-W0-05` + `W2-03` + `W3-02` | 仅零散 UI 修复，绞杀未开工 |
| P3 删叉退零复制 `epoch_cuts` | fork/rewind 仍 `replay_events` 全量物理复制；读血缘只覆盖首次 replay | `2.2-W1-03` | 统一写栅栏已落（`34048ba2`），零复制未开工 |
| W5-6 通知管线 | outbox 不在事件同事务；7 类 P0 告警走内存 mpsc；冷却顺序缺陷 | `2.2-W0-01` | **部分**：冷却顺序与 SKIP LOCKED 已修（见 ledger §3） |
| P0 缺陷群（auth/relay/MCP/OTA/uniffi） | `?token=` 仍接受；旧 HS256 JWT 默认变 Admin；`/ws/v1/runner-relay` 仍绑同一 handler；旧 MCP 胶水 4,616 LOC + `BERRY_SESSION_TOKEN` 5 文件；`berry-client-uniffi` 被 workspace 排除 | `2.2-W0-02` / `W0-03` / `W0-06` / `W2-02` / `W3-01` | UniFFI 恢复已部分落（`21402a2c`，见 ledger §3），其余未开工 |

## 3. Berry 2.2 十二大架构支柱（P1–P12）

### P1 · 零静默失效与零信任多租户底座
- **目标设计**：
  1. **可靠 Outbox 单轨通知**：将冷却写入移至 `DeliveryResult::Sent` 之后（按 `notice_id` 豁免重试）；在 `append_events_in_tx` 同事务落库 `notice_outbox`；将全部 7 类 P0 告警（权限/提问/回合失败/卡死等）迁入 Outbox 并删除易失 256 槽 mpsc；消费端升级 `SELECT ... FOR UPDATE SKIP LOCKED` + 按 sink 有界并发。
  2. **零信任多租户鉴权**：以 MySQL 哈希存储的 per-machine 凭据（不可变绑定 `machine_id + namespace`，单机可吊销）替换全局静态 `BERRY_RUNNER_TOKEN`；`runner.hello` 冲突拒连 403、`handle_command_receipt` 校验机器归属；废弃旧 HS256 JWT Admin 提权与 `?token=` 查询串（**切换顺序**：先迁完自有客户端 `berry-runner/src/ws.rs`、`berry-client-core` `frame/ws/ws_browser`、`mcp_http.rs` 及冒烟/终端脚本到 `Authorization: Bearer`，再 `BERRY_ALLOW_QUERY_TOKEN=warn→deny`）；引入 DB RBAC（`admin/owner/editor/viewer` + 审计 `user_id` + 令牌吊销表）。
  3. **真实可恢复 DR 与精准告警**：`nightly-backup.sh` 接入 `age`/KMS 加密 + 异地对象存储/异机同步（RPO ≤ 24h）；新增 `berry-rust-alert-unit@.service` 精准上报失败 unit 名与日志尾；`restore-drill.service` 补 `--hub-bin` 验证真实 `/health 200`；`rescue.sh` 切换至 `berry-runner` 平台服务重启并纳入 `selftest.sh`。
- **硬指标**：故障注入下通知重试存活率 **100%**；跨租户伪造/提权/旧查询串 **0 通行**；异地加密备份 RPO **≤ 24h**；周度 DR 含 Hub 启服验证 **100% 绿**。
- **明确非目标**：不引入外部消息中间件（Kafka/RabbitMQ），继续用 MySQL InnoDB 事务表保证单栈极简。

### P2 · 唯一状态机（`berry-domain` 78/78）与 Wasm `≤ 420 KiB`（裸核）→ `≤ 520 KiB`（含 6 大 Presenter 终态）
- **目标设计**：
  1. **3 → 1 唯一确定性 Reducer**：将 `SessionProjection` 与 78/78 变体 `apply_event` 升格进零 I/O `berry-domain`；统一 10+ 对重复 DTO；`berry-store` 仅做 SQL 持久化/封顶包装，`berry-client-core` 仅叠客户端时间线与乐观发送并直接从单一投影推导 `SessionStatus`（删除 `SessionStatusState` 双份 Map）；修正 `affects_transcript()` 统一委派 `is_content_event()`。回合准入状态机同归 `berry-domain`：`TurnJob`（`jobId` 入队铸造、`turnId` 首次 offer 铸造、`attempt/leaseId/revision` 围栏）经 `apply_turn_job` 推进 `Queued → Leased → Accepted → Running → Cancelling → Ended`；`startedAt` 只在 `Running`/已开始的 `Ended` 存在，`blockedBy/since` 只在 `Queued` 存在，非法组合在协议类型层不可表示。
  2. **浏览器 Wasm 深度瘦身（559.7 → 裸核 ≤ 420 KiB；含 6 大 Presenter 终态 ≤ 520 KiB gzip-9）**：
     - 手写 `BerryEventPayload` 两阶段 `RawValue` type-tag 分发（**直接清零 428 KB `ContentDeserializer`**，wire 格式 100% 不变）；
     - 清除 `notice.rs:1221` `serde_json::from_value`（-17.6 KB）及 `BrowserLocalStorage` 死 `ClientState` vtable serde（-19+ KB）；
     - feature-gate `event-ser`（Wasm 关闭 `BerryEvent: Serialize`，传 `Arc<BerryEvent>`，-55.3 KB）、`schema`（`schemars`）、`event-id`（`sha2`/`hex`）；表驱动瘦身 `NoticeState::apply_event`（71.9 KB → ≤ 15 KB）；`wasm32` 去 `tokio/futures` 改轻量单线程原语（-68.3 KB）。
  3. **Wire 载荷降噪与强类型握手**：全量补齐 478 处 `skip_serializing_if = "Option::is_none"`（最小 `MessageDelta` `636 B → ≤ 300 B`）；`HubHello/HubWelcome` 能力与限额全部强类型化；`berry-protocol.schema.json` 共享 `$defs` 体积 `< 400 KiB`。
  4. **厚 Rust Core 双层切片 + 6 大跨端 Presenter + 增量 Patch（Web/Android/iOS 极致变薄）**：
     - **双层切片防 Wasm 膨胀**：`berry-client-kernel`（Web Wasm + Mobile UniFFI 共用，零 `tokio`/`reqwest`/`ContentDeserializer`）承接全部纯呈现模型；`berry-client-native`（仅 Android/iOS UniFFI + CLI，不进 Wasm）承接 `SqliteStorage`、`reqwest`、`berry-push-v1` E2E 解密、PTY `/ws/v1/terminal` 与多线程 `tokio`。
     - **6 大业务 Presenter 统一收口至 Rust**：① `TimelineRenderModel`（`toolGroup` 折叠、连续 thinking/tool 合并、子代理/工作流嵌套卡片、稳定 `rowKey`/`rowHash` 与窗口去重）；② `SidebarViewModel`（置顶/归档/分组/未读/注意力优先级/搜索高亮）；③ `ComposerCapabilityModel`（9 种 Agent model/effort/mode/reasoning 联动与 Context Window 预算格式化）；④ `InteractionPresenter`（权限/提问/计划卡摘要、ACP `optionId` 匹配与 allow-always 推导）；⑤ `Drafts & Outbox`（草稿、排队对账、附件与退避重试）；⑥ `PushDecoder`（`berry-push-v1` E2E 解密 + DeepLink 路由）。
     - **增量 Patch 过边界**：实时帧只跨 Wasm/UniFFI 传 `TimelinePatch { upsertItems, removeKeys, headSeq }`（单次流式增量只传 1 条变动卡片），严禁每次事件整树序列化。
     - **5 条端侧物理红线（严禁塞进 Rust）**：60–120fps 滚动/手势/IME 光标输入态；重型渲染引擎（`shiki`/`katex`/`mermaid`/`xterm.js`）；OS 原生服务（FCM/APNs/Keychain/Service Worker/文件选择器）；i18n 多语言字典（Rust 只吐 `code + params`）；React/Compose/SwiftUI 视觉组件。
- **硬指标**：Store / Client-Core / Wasm 78 事件交叉回放 **0 差异**；两阶段 Wasm 单口径：**`W1-02` 裸核 `≤ 420 KiB`** → **`W1-07` 含 6 大 Presenter 终态 `≤ 520 KiB` gzip-9**（单 PR 净增 `> 20 KiB` 阻断、W1-07 拆分后单 Presenter `≤ 15 KiB`，CI `twiggy` 确认 `ContentDeserializer = 0 B`）；最小 `MessageDelta` **`≤ 300 B`**；`TimelinePatch` 拆分 `AppendText`（16–32ms 合并）+ `UpsertItem` 杜绝 `O(N²)` 拷贝，UniFFI 热路径用强类型 `uniffi::Record` + `ArcSwap` 清零 `block_on`/`thread::park`。
- **明确非目标**：不引入二进制协议（Protobuf/FlatBuffers）破坏 HTTP/WS 调试可读性；不把高频滚动/IME/代码高亮/i18n 字典塞进 Rust Core。

### P3 · 真零复制 `epoch_cuts`、4x 写放大止血与分段锁高并发中枢
- **目标设计**：
  1. **真零复制 Fork / Rewind**：引入统一 `LineageResolver`（逻辑复合游标）打通全部 8 条事件读路径 + 分页 `after=Some`；子会话 `session_state` 直接从父 checkpoint O(Δ) 初始化；消息与搜索索引改血缘感知或异步派生；`delete_session_in_tx` 与 `prune_old_data` 实施 `session_epoch_cuts` 引用计数 GC，彻底删除 `fork.rs::replay_events` 物理复制。
  2. **止血 4x 写放大与修复溢表 Bug**：`SessionStateProjection` 增 per-facet 脏位掩码，仅更新变更列/溢表（7 条 SQL → 1–2 条），并将 `session_status_summaries` 关键摘要计数内联常驻 `session_state` 彻底修复溢表空状态 Bug；`session_checkpoints` 剥离 200 条 tool 与溢表载荷改低频异步落盘；`MessageSettled` 投影迁入 `append_events_in_tx` 单事务。
  3. **高并发中枢与 A3 巨石清零**：以 64-stripe `per-session` 分段锁取代全局 `queue_gate`；所有 `>=4096` 悬崖清空 Map 与无界 Map 切换为有界 LRU/TTL（`moka`/`lru`）；`ws_client` 改 `Arc<BroadcastFrame { epoch, seq, json: Arc<str> }>` 实现 **0 次广播 JSON 重解析**；先修 `check-architecture.sh` 的 `rust_prod_lines()` 计数 bug（遇首个 `#[cfg(test)]` 截断），按真实 `mod tests` 口径当前仅 `berry-hub/src/relay.rs` 2,631 生产行超限（`ws_runner.rs` 1,434 / `state.rs` 1,477 等剔除测试后并未超标，但 `ws_runner.rs` 已贴线改动前须先拆），拆完热点巨石并将 CI 硬红线钉死在 `≤ 1,500 LOC`。回合准入同属这里：`turn_jobs` 持久账本 + 条件 UPDATE 围栏 + `TurnLedger` 单写路径，hub 独占机器级准入（runner 上报 `maxConcurrentTurns`，槽位满时 prompt 留持久队列并报 `machine_capacity`；交互优先于 `berry-task:`；消费 W0-11 `hostHealth` 做压力降容；lease 绑定 `conn_id/generation` 与 P12 代际亲和）；旧内存 `ActiveTurn` 占位与 `stale_turns`/`handed_out` 等 side-map 最终清零。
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
  2. **端到端 Ed25519 签名 + 协同 OTA + 磁盘 A/B 双槽（P12 Phase 1 已合并进 `W2-02`）**：`rust-release.yml` 扩展 4 架构（`linux-x64`/`linux-arm64`/`darwin-arm64`/`windows-x64`）并接入 CI Secret 离线 Ed25519 签名输出签名清单与 `tar.zst` 协同包（同捆 `berry-runner` + `berry` CLI）；Hub `runner_builds.rs` 存储并下发 `X-Berry-Ota-Manifest` + HTTP `206 Partial Content` + 每机原子升级锁（消除 409 竞态）；Runner 侧**直接落地磁盘 A/B 双槽**（`slot-a`/`slot-b` + `current` + `slot-state.json` + 不可变 `berry-shim` + 健康确认窗自动回滚），`BERRY_OTA_REQUIRE_SIGNATURE=1`；**不再先做单槽 `<exe>.next/.prev` 原地双换装**。
  3. **Plugin 与 Windows 正式运行（排 Berry 2.4）**：将 `berry-plugin` 接入 `berry-hub`（Tier 2 Signed Webhook）与 `berry-runner`（Tier 1 隔离 Stdio 进程插件 + 5 层 RFC 7396 Overlay + 工作区防提权）；补齐 Windows Named Pipe `ToolTransport`、Job Object 进程树强杀、Windows A/B 槽位 OTA（复用 `W2-02` 的 `slot-a`/`slot-b`，不再绕过运行中 `.exe` 锁）与 `host_health`。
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
- **布局原理子计划**：Web 工作台/会话的拓扑、路由、滚动、Tab 生命周期、终端保活与 ZCode 对齐已拆至 [`berry-2.2-web-layout-zcode.md`](berry-2.2-web-layout-zcode.md)（P6 子计划，独立 P0–P2 / W0–W5 路线，不占 §4 的 34 项任务号；**主体排入 Berry 2.3 极薄壳换核后实施**）。

### P7 · 移动端极薄壳换核（UniFFI + Rust Presenter）、原生推送与 `shared/` 退役
- **目标设计**：
  1. **UniFFI 回归主干与能力 100% 对齐**：恢复 `berry-client-uniffi` 进 `rust/Cargo.toml` 默认 CI 校验（修 `MachinesChanged` E0004、解决 Kotlin 2.x 异常签名）；暴露 `SqliteStorage`、`load/save_persisted_state`、33 个缺失核心方法、22 个 `berry-domain` 辅助、Outbox 附件与删除、stream-ticket、`/ws/v1/terminal` PTY；用无锁快照读替代 `thread::park` 阻塞调用；CI 自动运行 `kotlinc`/`swiftc` 绑定编译检查。
  2. **直消费 Rust 6 大 Presenter + `PushDecoder`**：Android 废弃 `core/protocol`（26.8K）+ `core/data`（23.2K）+ App 层重复 ViewModel 投影（~35K），非 UI 压降至 **`~5–10K LOC`**；iOS 同步压降至 **`~4–6K LOC`**；Compose/SwiftUI 直接渲染 Rust `RenderItem[]` 与 `TimelinePatch`，推送密文直接调 UniFFI `PushDecoder` 解密。
  3. **Hub 原生推送平面**：迁移 `devices` 表增 `push_key`、`namespace`、`platform`、`device_id` 列；在 `notice_planner.rs` 增 `native_push` 通道实现 APNs HTTP/2 + FCM v1（含经海外 Runner 中继穿透 GFW 的可选出口）+ `berry-push-v1` E2E 载荷加密，复用现有 `POST /api/v1/devices` 契约。
  4. **抽离 `contracts/` → 换核 → 物理退役 `shared/`**：将 `toolSemantics.v1.json`、`fixtures/`、`tokens/`、`icons/` 抽至纯静态、无 TS 源码的 `contracts/`，完成 Android/iOS 数据层换核与真机验证后，**物理删除 `shared/`、`android-next/`、`ios-next/`**，达成 **0 遗留旧栈 TS**（仅 `web`/`website`/`docs` 的呈现 UI 可为 TS/React，不含业务逻辑）。
- **硬指标**：Android 非 UI 逻辑压降至 **`~5–10K LOC`**（消减 `~70–85K LOC`）、iOS 压降至 **`~4–6K LOC`**；杀进程重启后 SQLite 游标与含附件 Outbox 100% 恢复；真机 APNs/FCM + UniFFI `PushDecoder` E2E 送达；全仓 `shared/` + `android-next/` + `ios-next/` = **0 文件 / 0 引用**。
- **明确非目标**：不重做 Android Compose / iOS SwiftUI 界面，严格坚持「换核不换 UI」。
- **`2.2-W3-04` iOS 增量（本期）**：`BerryCore` 成为 `BerryKit` 的 Apple-only 产品并由 `Berry.xcodeproj` 的 `Berry` / `BerryTests` 目标链接（`BerryClientUniffi.xcframework` 覆盖 iOS device + simulator + Mac Catalyst，脚本 `build-uniffi-xcframework.sh` 与 `ios.yml`/`rust-check.yml` 同步构建）；`HubSession` 改用 `BerryCoreHub` 拥有状态/存储（SQLite）/WS+SSE 重连/namespace 订阅/会话与机器列表读取，`ChatSession` 改用 core `event`/`state_changes` 通知 + `TimelinePresenterFfi`（`BerryCoreTimeline`）替换会话级 SSE；`ios/` 测试/脚本/文档改读 vendored `ios/Fixtures/`（0 处 `shared/` 路径依赖）。剩余：`ChatModel`/`ChatInteractor`/`MessageWindow` 呈现主链切到 `RenderItem[]` 并物理删除旧 `NormalizeAgent`/`Reducer`。

### P8 · 机器级常驻 Agent Runtime 与任意目录访问（Owner 2027-01-01 拍板）

- **目标设计**：
  1. **一次启动，机器级 Runtime**：`berry-runner` 作为该电脑的用户级常驻服务一次启动（launchd/systemd 登录自启），不再要求配置 `--cwd`/“运行目录”/`BERRY_WORKSPACE_ROOTS` 才能工作；会话的 `cwd` 在运行时按会话选择，Runtime 自身没有工作区根。
  2. **无应用层目录白名单**：取消“会话 / 终端 / 文件读写 / 目录浏览必须落在允许根内”的限制（`BERRY_RUNNER_TERMINAL_ALLOWED_ROOTS` 与 `workspaceRoots` 的 allowedRoots 语义废弃；`workspaceRoots` 至多作为 UI 初始快捷入口，可为空，可浏览整机）。用户可在该机任意绝对路径（家目录、`/`、外接盘、项目目录、其他用户目录）打开工作区、浏览文件、新建会话；Hub/Runner 只校验路径合法性（非空、绝对、无控制字符/空字节）与存在性，不做根白名单拒绝。
  3. **权限模型 = 操作系统权限 + 授权引导（不自动提权）**：文件访问以 OS 用户/ACL 为准；权限不足返回类型化 `permission_denied{path, osCode}`，客户端提供授权引导（macOS：TCC「完全磁盘访问」系统设置引导；Linux 桌面本机：polkit 认证；**无头 Linux 远程机：只返回 `permission_denied` + 人工终端修复命令引导，严禁远程代执行 sudo RPC，子进程固定 `SUDO_ASKPASS=/bin/false`**；Windows：UAC/ACL 引导），绝不静默绕过 OS 安全边界。
  3b. **敏感路径双策略拆分（与 P11 文件交付解耦）**：`sensitive_paths.rs` 必须拆成两张独立策略表——① **凭据防外泄黑名单**（`~/.ssh`、`~/.aws`、`~/.berry-rust`、`*.credentials.env` 等，所有文件读取/出站交付/`send_file`/`file_put` 必过，全机生效）；② **会话 `cwd` 边界**（仅约束自动放行模式，不再把 `$HOME` 外所有路径判为敏感而误杀任意目录工作区产物）；`local.rs::read_file` 同样必须过黑名单；`list_directory` 分页/预算/防环；`prepare_bot_home` 解析已存在父目录 symlink 防绕过。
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

- **产品定位（Owner 2027-01-01 拍板）**：每个 Agent Runtime 自带一个属于自己的**小模型网关**（`berry-runner` 内置，本机回环 HTTP，默认 `127.0.0.1:18790`；**A/B 双活时代际动态分配端口并注入子进程 `BERRY_RUNNER_MODEL_GATEWAY_URL`，见 P12**）；Runtime 自动读取本机所有支持平台（Claude Code / Codex / DSH / ACP 系）**自己配置的**模型渠道（地址、协议、密钥/令牌、配置的模型清单），**全部上报 hub 统一保管并由 hub 统一分发**；上游连接永远由 Runtime 本机发起（每台机器的网络绑定不同，hub 不能代连），调用经 hub 中继统一管理；模型全平台通用，hub 里按 Runtime × 渠道 × 模型做显示/隐藏与路由管理。**不探测/不发现额外模型**（平台配置声明什么就是什么）。
- **现状差距（2.1 实现，2027-01-01 核查）**：`hub.collect` 只自动读 Claude Code 的 `settings.json` env（baseUrl/token/模型席位），DSH 只按 hub 已知 env 名读 `.credentials.yaml` refs、不读 DSH 渠道/模型，Codex/ACP 系未接；内置网关路由来自手写静态 `model-gateway.json`（启动读一次、不热载）；hub 目录靠 `discover`/`probe`/`absorb_listing` 调上游 `/v1/models` 填模型（生产 221 个模型中大量 `origin: discovered`）；目录源是 hub 全局按地址归一化、没有「属于某 Runtime 的小网关」实体与按渠道选 Runtime；hub 会替机器直连上游/探测并密封存一份 Claude key；Web/Android 在 core 模式不透明 token 下 owner 判定失效，把「模型设置」入口隐藏。
- **目标设计**：
  1. **全平台自动采集（Runtime 侧）**：读取 Claude Code（`~/.claude/settings.json` env）、Codex（`~/.codex/config.toml` 的 model/model_provider/`[model_providers.*]`）、DSH（渠道/路由 + 模型清单 + `.credentials.yaml` refs）、其他 ACP 系（Pi/Cursor/OpenCode/Copilot/Agy 等各自配置）→ 规范化为渠道（名称、协议、baseUrl、声明的模型清单、key/token）→ **全部上报 hub**；不调 `/v1/models` 枚举模型。
  2. **Hub 统一保管与分发**：所有密钥/令牌上收 hub 密封保存（`BERRY_SECRET_KEY`），按「渠道绑定的 Runtime」经 WSS 下发 routes + key 给该 Runtime 的小网关（启动/配置变更/改绑即同步；改绑推新机、撤旧机）；手工源同理。页面/日志永不回显明文 key。
  3. **本机连接 + Hub 中继统一管理**：Agent 进程只连本机小网关；渠道绑定本机 → 本机网关直接出上游；渠道绑定别的 Runtime → 本机网关发起 → hub 中继（鉴权、审计、预算、熔断）→ 目标 Runtime 小网关 → 本机出上游；**hub 不再替任何 Runtime 直连上游**（删除 hub 直连/探测上游路径）。
  4. **全平台通用**：采集到的渠道/模型进统一清单，小网关做四协议（Anthropic Messages / OpenAI Responses / Chat / Gemini）转换，任何平台的会话可选任何模型。
  5. **模型目录与控制面**：按 `Runtime × 渠道 × 模型` 展示；**默认全部打开**（`shownInPicker=true`）；开关按条（Runtime×渠道×模型）独立 + 按模型名聚合的批量开/关快捷 + 同名多源**主源优先级**（owner 可指定；未指定时调用方本机渠道优先 → 探活健康/最近成功 → 其他；探活失败/熔断自动切源）；每个渠道可选「服务 Runtime」；保留手工口子（hub 手工新建/编辑渠道、添加/删除模型，需选服务 Runtime）；显示名可在 hub 覆盖。
  6. **只砍模型发现、保留探活**：删除 `discover`/`absorb_listing` 模型发现链路与 UI「读取网关模型列表」；保留连通性探活（不列模型，只标「连不上 / 钥匙不对 / 不可用」）与调用审计（7 天）。
  7. **刷新/冲突/迁移**：Runtime 启动全量上报、平台配置指纹变化自动重报、owner「重新读取」立即重报，hub 按「平台 + 渠道指纹」去重合并；采集源以平台配置为唯一真相（重报刷新地址/模型/密钥，hub 侧只改显示开关、服务 Runtime、显示名、主源优先级），手工源可自由编辑；清理现存 `origin=discovered` 模型并默认全开，现有手工源按 key 持有/`relayMachineId` 映射到服务 Runtime。
  8. **Web/Android 同步（遵守 `FIX-02` 冻结线）**：修 core 模式 owner 判定（不透明 bearer token 下用 `/api/v1/auth/me` / 核心身份判定 owner），恢复「模型设置」入口；**P10 已合入的 Android `model-catalog` 兼容路由切片保持冻结、只许删不许再扩**；后续渠道切换/文件卡片等移动端新功能一律在 `W1-07` Rust Presenter 薄壳上实现（`3cdeec7c`/`cf6ec0ac`/`89c8f139` 已落切片视为冻结基线）。
  9. **模型选择 / 渠道切换交互（Owner 2027-01-01 追加 · 重点要求）**：
     - **切换模型弹窗**：不在弹窗内做渠道切换（渠道在顶部/别处切换）；弹窗第一屏直接分组展开，列出**当前渠道的全部模型**即可。
     - **切换渠道页面**：真正的改造在「切换渠道」页面——按**渠道分组**展示，分组可点击选中并展开，展开后包含该渠道下的多个模型；每个分组头必须显示三类信息：**(a) 该渠道服务的 Agent Runtime 是哪台机器**（`servingRuntimeId` 对应机器名）、**(b) 模型协议**（渠道的上游协议）、**(c) 渠道名字**。
     - Web 与 Android 两端按同一交互落地。
- **硬指标**：Claude Code / Codex / DSH / 至少 1 个 ACP 平台在真机上改配置后 ≤1 次重报即进入 hub 目录且本机小网关可调；0 次 `/v1/models` 发现调用；0 次 hub 直连上游（全部 runtime 本机 + 中继）；owner 改绑渠道后旧 Runtime 撤销、新 Runtime 生效；旧 `discovered` 模型 0 残留；模型开关按条/按名/主源全部生效；Web & Android 在 admin 不透明 token 下能看到并操作模型设置；跨 Runtime 调用审计 `provider` 为实际出上游的 Runtime。
- **明确非目标**：不保留「凭据零出机」旧约束（Owner 明确改为全部上收 hub）；不保留模型发现/自动补模型；不在 hub 侧代连上游；不自建计费账单平台（仅微美元限额与审计聚合）。

### P11 · 统一文件中转与下载交付平面（File Relay & Delivery · Owner 2027-01-01 新增 · `2.2-W2-07`）

- **详设文档**：`rust/docs/plans/berry-2.2-file-relay-and-delivery.md`（迁移 `0044_file_relay_and_delivery.sql` 已合入并上线；后续新迁移由 `scripts/next-migration.sh` 分配 ≥ `0047`；API/事件/CLI 契约与三阶段验收清单）。
- **目标设计**：
  1. **全链流式传输 + 短效下载/流媒体票据（✅ 已交付 `e8899978`）**：原 1,449 行 `berry-hub/src/files.rs` 已拆为子模块目录 `files/`（6 文件，满足 A3 ≤ 1,500 LOC）；`GET /api/v1/files/{id}/content` 已改真流式（`ReaderStream` + HTTP 206 `Range` 断点续传）；已新增 `POST /api/v1/files/{id}/download-ticket`（下载 120s 短效单文件票据，流媒体 `?stream=1` 或音视频签发 30 分钟播放票据支撑长视频 Range 拖拽）；Runner `attachments.rs` 已升级流式下载 + SHA-256。
  2. **统一媒体与文件投放 CLI + `artifact.file` 时间线单一事实源（Owner 2027-01-02 拍板）**：
     - **唯一投放入口 `berry-bot send <path...>`**（对齐 `W0-12` 单一 `berry-bot` 二进制；兼容保留 `berry send` / `berry send-file` / `berry display-image`）：支持视频（MP4/WebM/MOV）、图片/动图（PNG/JPEG/WebP/GIF）、音频（MP3/M4A/WAV/OGG）、文档/压缩包/安装包（PDF/Excel/ZIP/APK/IPA）及 `-` stdin 管道；`--as auto|inline|card|relay`（默认 `auto`：图片/视频/音频内嵌渲染，其余展示文件卡）；自动嗅探真实 MIME、提取图片/视频宽高与时长、有 `ffmpeg` 时零配置自动截封面缩略图（`posterFileId`）；
     - **双通道传输**：在 Runtime 回合内自动经 `BERRY_TOOL_SOCK` 交 Runtime 代传（零明文 Token 暴露给 Agent，**走拆分后的「凭据防外泄黑名单」而非整个 `$HOME` 限制**）；脱离回合（本机终端/脚本/外部 Agent）时由 `berry-bot send` 直接流式/分块上传至 Hub（支持 `--hub`/`--token`、环境变量或 `~/.berry-rust/cli.json`）并调 `POST /api/v1/sessions/{id}/files/deliver`；Runtime 前置注入自身目录 `PATH` 与 `BERRY_CLI_BIN`，`display_image` 底层收口到统一 `send_file(displayMode="inline")`；
     - **Hub `/timeline` 与全端渲染闭环**：`BerryEventPayload::ArtifactFile` 携带 `displayMode`/`width`/`height`/`durationMs`/`posterFileId`（全可选向后兼容）；`berry-hub/src/timeline.rs` 的 `TimelineRow` 新增 `ArtifactFile` 变体并与实时事件同构，彻底消灭刷新/重进会话后视频与文件卡片消失的问题；Web（内嵌 `<video controls>`/`<img>`/`<audio>` + 灯箱/下载/永久保留）、Android（复用原生视频播放器/图片查看/系统打开与分享）、iOS（`AVPlayer`/QuickLook/ShareSheet）三端统一渲染。
  3. **跨 Runtime / 跨机器文件中转**：在 `berry-tools` + `berry` CLI 注册 `file_put` / `file_get` / `file_ls`（4 家 Runtime 通用），并扩展 `ping_peer` / `spawn_peer` 携带 `attachments` 自动投递至目标机器工作区，天然穿透内网/隧道。
  4. **生命周期与容量治理**：`files` 已增 `purpose`/`expires_at`/`pinned` 并接入 `maintenance/prune` 自动回收（`0044` 已上线）与 `BERRY_BLOB_MAX_TOTAL_BYTES` 磁盘硬帽（507）及 `/metrics`；Phase 3（排 Berry 2.4）可撤销限时分享外链 `file_share_links` 与 `trait BlobBackend`（预留 R2/S3）。
- **硬指标**：并发 5 路下载 200 MiB 文件 Hub RSS 增量 `< 30 MiB`；智能体执行 `berry send demo.mp4` 后，Web/Android/iOS 均可在聊天内直接内嵌播放视频/查看图片且刷新会话走 `/timeline` 100% 持久可见、支持 HTTP 206 Range 拖拽进度条；独立终端不带 `BERRY_TOOL_SOCK` 也可通过 `berry send --session <id>` 直投；跨机器 `ping_peer` 附件投递与 `berry file put/get` SHA-256 100% 一致；**凭据防外泄黑名单必须生效且不得误杀 `$HOME` 外任意目录工作区产物**；`0044` 迁移保留对老 Hub 二进制的无损回滚兼容设计（回滚演练留账）。
- **明确非目标**：不搭建网盘目录树 UI，也不复用无鉴权静态目录（如 `/var/www/hapi-diag/dl-*`）。

### P12 · Agent Runtime A/B 槽位与双活排水零停机升级架构（Owner 2027-01-01 新增 · `2.2-W2-08` · 详设见 [`berry-2.2-runtime-ab-upgrade.md`](berry-2.2-runtime-ab-upgrade.md)）

- **问题根源**：现有 `upgrade.rs` 采用单进程原地覆盖 + 等待全机空闲 1.5s 后自杀重启，导致只要机器上挂着 1 个长回合或 bot 就长期卡在 `staged` 切不上去；强切又会腰斩在途任务，且新构建启动失败期间存在离线黑窗。
- **目标设计**（借鉴 Android A/B 分区思想；完整 6 条分布式契约与 DoD 见 [`berry-2.2-runtime-ab-upgrade.md`](berry-2.2-runtime-ab-upgrade.md) §9.4/§9.6）：
  1. **磁盘 A/B 双槽 + 不可变引导壳 `berry-shim`**：运行时目录分为 `slot-a/`、`slot-b/`（每槽同含 `berry-runner` + `berry` CLI + `manifest.json`）与 `current` 原子符号链接 + `slot-state.json`；OS 服务（`launchd`/`systemd`/Windows Service）只常驻守护极薄零业务 `berry-shim`（一次安装、终身不改配置）。
  2. **进程双活排水切流（Blue-Green Drain & Cutover）**：升级写入非活跃槽 B → 预拉 B 进程完成自检并连上 Hub → Hub 校验健康后将 `(machine_id)` 的 `active_runner` 原子切到 B、旧进程 A 转入 `draining`（只出不进）→ A 释放温态空闲会话、优雅跑完手中在途忙回合后自动退出；**绝不强做活子进程/管道热迁移**。
  3. **健康确认窗与自动回滚**：类似 Android `markBootSuccessful`，B 在确认窗内稳定在线并保活才写 `confirmed: true`；若 B 启动握手失败或确认窗内崩溃超阈值，流量不切换或自动回退 `slot-a`，实现升级全程零停机、零腰斩、秒级自愈回滚。
- **排期落地**：**Phase 1（磁盘 A/B 槽位 + `berry-shim` + 自动回滚）并入 `2.2-W2-02`（Berry 2.2 内一次到位）**；**Phase 2/3（Hub 双代际双活排水 Cutover）排入 Berry 2.3（保留 `2.2-W2-08` 编号）**；6 条硬契约（在途控制帧亲和路由、Hub 持久化 `active_generation` + `role="draining"` 重连、PTY `runtime_upgraded` 重连、P10 网关按代际动态端口 + 首轮 `gateway.configure` ACK、可写状态按 `run/gen-N` 隔离、`turn.ended` transcript flush 栅栏）全部写入独立详设。
- **硬指标**：A 进程正在运行长回合期间触发 OTA 升级，新会话/新 prompt ≤ 2s 切入 B 进程，A 名下在途回合 0 中断且完成后自动退场；注入损坏/拒绝握手/秒崩 B 构建时，A 零断流且自动回退至 `slot-a`；`model_gateway`/spool/`BERRY_TOOL_SOCK` 0 端口与锁冲突；`reap_orphans` 0 误杀 A 名下活子进程；Hub 重启后 `draining` 重连不丢事件。
- **明确非目标**：不做跨进程活子进程/PTY/匿名管道/流式状态机热迁移（不引入 CRIU 或 `SCM_RIGHTS` 接管黑魔法）。

---

## 4. 四波段 34 项编号实施路线图（Wave 0 → Wave 3）+ 2.2 / 2.3 / 2.4 发布火车

### 4.0 发布火车与 WIP 纪律（2027-01-01 计划重整）

> 2.2 原计划在 48 小时内膨胀至 33 任务 + §8 布局大改 + 移动端全量换核 + Windows 全套运行时（真实工作量 6–9 个月），必须拆分为三个可独立封版的发布火车，**本表是排期的唯一口径**（任务定义与编号保持不变，跨版本仅顺延排期）：

| 发布火车 | 聚焦主题（封版才开下一版） | 纳入任务（重排后） | 移出/延后原因 |
|---|---|---|---|
| **Berry 2.2（6–8 周）** | **止血 + 内核收口 + 网关补债 + 磁盘 A/B 升级底座 + 文件交付后端** | ① 清零 Wave 0 尾账：`W0-01`/`W0-02`/`W0-04`/`W0-06`/`W0-07`/`W0-08`/`W0-09`/`W0-10`/`W0-11`；② 补齐已抢跑 P10 的底座 `W1-04`+`W1-05` 并收口 `W1-08`；③ 核心底座 `W1-01`/`W1-02`/`W1-03`（先修 A3 检查器并拆 `relay.rs`）；④ 收口 `W2-01` + `W3-01`（删 4,616 LOC 旧 MCP）；⑤ **`W2-02`（Ed25519+`tar.zst` + P12 Phase 1 磁盘 A/B 槽位与 `berry-shim` 一次到位）**；⑥ `W2-07` 后端/CLI 剩余（磁盘帽、压测）；⑦ `W2-04` 推送真机收据、`W0-05` 剩余瘦身 | 砍掉双倍返工；确保可靠性底座先全部真闭环 |
| **Berry 2.3（8–10 周）** | **极薄端壳换核 + 旧栈清零 + 双活排水 Cutover + Web 布局专项** | ① `W1-07`（6 大 Presenter，终态 Wasm ≤ 520 KiB）；② `W2-03` → `W3-02`（Web 删 `core-bridge` 与 23.7K 影子状态）；③ `W2-05` → `W3-03` → `W3-04`（Android/iOS 换核、删 `compat`、抽 `contracts/`、物理删 `shared/` 与 `*-next/`）；④ `W2-08` Phase 2/3（Hub 双代际双活排水，含 6 条分布式契约）；⑤ Web 布局专项 `berry-2.2-web-layout-zcode.md`（`W1-07`/`W3-02` 后一次性落地） | 把最重的前端/移动端换核、布局重构与高风险双活状态机解耦出 2.2，避免拖死底座封版 |
| **Berry 2.4（4–6 周）** | **跨平台扩张与生态** | `W2-06`（Windows 全套运行时，直接复用 2.2 的 `slot-a/slot-b` 磁盘 A/B 槽位，不再写原地覆盖 `.exe`）+ `berry-plugin` 运行时接入；`W2-07` Phase 3（外链分享 + `trait BlobBackend` / R2-S3） | Windows OTA 直接复用 A/B 槽位零重复开发 |

- **WIP 硬上限 ≤ 3**：现有 `部分` 任务未结清剩余门禁前，禁止新开新任务坑（尤其禁止在 `W1-04`/`W1-05` 未补齐前继续扩写 P10，或提前启动 P12 Phase 2/3 / §8 布局大改）。
- **Turn admission 不另立平行计划**：回合准入/调度的剩余工作按垂直切片并入现有任务——`TurnJob` 持久身份/状态机/reducer 归 `W1-01`，`turn_jobs` 表 + 机器级调度/lease/fencing/分段锁归 `W1-03`，三端 `TurnView`/等待态归 `W1-07`，代际亲和归 `W2-08`；过渡期 web/Android 的 `machine_capacity` 文案冻结、不再新增 TS 逻辑。已上线的波次 1（hub 机器级准入 + `machine_capacity` 等待 + 时钟锚定，`6ee6b4a1`/生产线 `27fbb3bd`）作为基线记入台账 §2.2。
- **冻结线不变**：`android/.../data/compat/` 只减不增（P10 已合入切片冻结）；新业务逻辑一律写 Rust，不写回 TS/旧桥接。

### Wave 0 · P0 止血、安全边界与零静默失效（1–2 周）

| 任务 ID | 优先级 | 标题 | 依赖 | 机械退出门禁 |
|---|---|---|---|---|
| `2.2-W0-01` | P0 | Notice Outbox 冷却时序修复与 7 类 P0 告警同事务入库 | — | 500→200 混沌重试 100% 送达不误标 `sent`；Hub SIGKILL 后 P0 告警 100% 恢复；`/metrics` 列名实查验证 |
| `2.2-W0-02` | P0 | 零信任多租户加固（Expand→Observe→Contract 零停机）：先迁 `hub-smoke.py`/`load-smoke.ts`/`terminal.ts` 与 5 处自有客户端 `?token=`（`berry-runner/src/ws.rs`、`berry-client-core` `frame/ws/ws_browser`、`mcp_http.rs`）走 `Bearer`/`stream-ticket` + `BERRY_ALLOW_QUERY_TOKEN=warn→deny`；`BERRY_RUNNER_AUTH_MODE=dual→per_machine` 热切换每机凭据；4 类类型安全 Extractor；去 Legacy Admin 与子进程密钥白名单 | — | 先迁上述客户端防 `hub-swap` 回滚与老 Runner 掉线；`warn` 观测 24h 归零后切 `deny`；主机 A/B `auth enroll` 100% 切 `per_machine` 后关共享 token；4 类 Extractor 全路由 403 遍历集测绿；4 适配器+PTY 0 宿主密钥泄露 |
| `2.2-W0-03` | P0 | 控制帧抢占修复与 Relay Chunk `chunk_count+sha256` 完整性握手 | — | 注入丢片拒发空 POST（502）且 `req_chunks` 归零；满载中继下 `hub.ping` p99 ≤ 50ms |
| `2.2-W0-04` | P0 | 异地加密备份（AWS 备机 `age` + `rsync`）、`OnFailure` 精准告警与 Restore-Drill `--hub-bin` | — | `selftest.sh` 验证加密异地同步、unit 失败 100% 告警、`restore-drill` 验 `/health 200` |
| `2.2-W0-05` | P0 | Web 入口瘦身快赢：断静态 Facade 链 + 删 6.1K LOC 死 Voice/Passkey（已交付 `b1ac3a46`：`vendor-voice=0 KB`、`index 754 KB`；余 28 文件 4,849 LOC + 204 KB） | — | `vendor-voice = 0 KB`、`index-*.js ≤ 550 KB` raw（W2-03 阶段门禁同为 550 KB，W3-02 再收紧 350 KB）、0 `@elevenlabs`/`@simplewebauthn`/Voice-Passkey 残留文件 |
| `2.2-W0-06` | P0 | 恢复 `berry-client-uniffi` 编译 + 四合一架构门禁（零环/`--all-targets`/`-D dead_code`/单调 A3）+ 并行 CI `mysql:8.4` + 修 A7；**修 `rust_prod_lines()` 在首个 `#[cfg(test)]` 截断的计数 bug**（真实 A3 基线：仅 `relay.rs` 2,631 生产行超限，其余原报文件剔除测试后均 ≤ 1,482） | — | `rust-check.yml` 含 uniffi + `cargo-audit` + `mysql:8.4` 墙钟 ≤ 5m 全绿；协议公共枚举加 `#[non_exhaustive]`；`architecture-limits.json` 禁新增 `overrides`；A7 捕获 3 段 Action；A3 按真实 `mod tests` 口径出数 |
| `2.2-W0-07` | P0 | **（3 天复盘新增）** 彻底移除 git 中 `.wasm` 二进制与粗指纹，同步改造 4 条构建链（`rust-check.yml`/`webapp.yml`/`deploy-web.sh`/`check.sh`）改 `wasm32` 传递闭环内容寻址缓存构建 | — | 4 条构建链全量按需缓存生成 `pkg/` 后再从 git 移除 `pkg/`（0 MB 未来污染）；过渡期保持 `≤ 570 KiB` 棘轮 + `twiggy` 门禁生效 |
| `2.2-W0-08` | P1 | **（3 天复盘新增）** 工程底座加固：`rust-toolchain.toml`、迁移号分配器、合流防吞没检查、`env-vars.gen.md` 代码生成与规则自测 CI | — | 本地与 CI 锁死同一 Rust 版本；`config_schema.rs` 自动生成 `env-vars.gen.md`（忽略 `env_remove`）；`architecture.yml` 强制 `check-pitfalls.test.ts` + `gen-web-parity-baseline --check` + 退役目录 0 引用扫描 + 计划文档 SHA 可达校验 |
| `2.2-W0-09` | P0 | **（Owner 2027-01-01 新增）机器级 Runtime 无运行目录 + 防 DoS/授权引导**：取消目录白名单；**`sensitive_paths.rs` 拆两张策略（凭据防外泄黑名单含 `.berry-rust`/`*.credentials.env` 全机生效 vs `$HOME` 目录约束仅限自动放行，不再误杀任意目录 `send_file`/`file_put`）**；`local.rs::read_file` 过黑名单、`list_directory` 分页(`limit=500`)/5s 预算/`(dev,ino)` 防环/`Semaphore(4)`、`prepare_bot_home` 解析已存在父目录 symlink；`permission_denied`(403)/`symlink_loop`(400)；子进程 `SUDO_ASKPASS=/bin/false` 且严禁远程 sudo RPC；清 `WorkspaceBrowser` 空 roots 死路与 `rescue.sh --cwd` | `W0-02` | **必须待 `W0-02` Per-Machine 隔离生效后再放开白名单**；无 `--cwd`/`BERRY_WORKSPACE_ROOTS` 启动可浏览 `/` 及任意路径建会话；macOS/Linux `permission_denied` 引导测试绿（无头 Linux 仅人工命令引导；Windows 归 `W2-06`）；`PermissionMode::Auto` 永不触发 OS 提权；凭据黑名单 100% 拦截且任意目录 `send_file` 100% 可用 |
| `2.2-W0-10` | P0 | **（Owner 2027-01-01 新增）全栈统一版本与构建身份系统（防缓存雪崩版，已交付 `49fdfb23` 主链）**：根 `VERSION` + `berry-protocol/src/version.rs` 纯结构（**禁 `build.rs`**）；仅 5 叶产物 crate `build.rs` 监听 `BERRY_BUILD_STAMP`；保 `/health` 顶层 `"build"` 兼容；Android `versionCode` 守 epoch 下界；`/version.json`（nginx `no-store`）仅触发 `swRegistration.update()` | — | 仅改 `BERRY_BUILD_STAMP` 不触发 `berry-protocol` 重编；`/health`（保留 `"build"`）、`/api/v1/version`、`/api/v1/machines`、`berry-runner --version` 与 `/version.json` 一致返回 `BuildStamp`；`check-version-sync.sh` 绿；`deploy-{hub,web,runner}.sh` 显式拒 `-dirty`；Web/移动端/机器列表展示与 `web-swap.sh` 验 `/version.json` |
| `2.2-W0-11` | P1 | **（Owner 2027-01-01 追加）设置 →「设备」页面展示每个 Agent Runtime 的实时健康信息**：runner `hostHealth`（CPU 使用率/核数/load1、内存已用/总量/%、磁盘已用/总量/%、uptime、collectedAt）经 `runner.hello` / `runner.heartbeat` 上报 → Hub `MachineDto.health` 下发 → Web 设置 → 设备（`/settings/machines`）每个 runtime 卡片展示 CPU/内存/磁盘占用条与数值、运行时长、更新时间；**统一 `MachineCardViewModel`（`BuildStamp + HostHealth + SlotStatus` 一次定义，避免后续 2.3 P12 双槽状态与换核再次重写）**；离线/无数据/过期有明确状态；约 20s 自动刷新 + 手动刷新；移动端设备页消费同源 `MachineDto.health` | `W0-10` | `GET /api/v1/machines` 含每台 `health`（缺项为 null 不伪造 0）；Web 设备页 `machines.test.tsx` 覆盖在线/离线/无数据/过期与 CPU/内存/磁盘渲染；runner `host_health` 解析测试 + Hub heartbeat 合并测试绿；**把 `/settings/health` 独立页收敛进 `/settings/machines`（不保留双页重复）**；不新增重依赖、不阻塞心跳 |
| `2.2-W0-12` | P0 | **（Owner 2027-01-02 定名）统一单一可执行文件 `berry-bot` + 彻底去掉 runner 命名 + macOS 稳定签名身份（TCC 根因一次根治）**：`berry-bot hub` / `berry-bot runtime`（原 runner，概念名 Berry Bot Runtime）/ CLI 子命令 / `import` / `shim` 多合一；同机只留一个 `berry-bot runtime` 常驻进程（内嵌网关、工具 socket、PTY、升级；仅 AI Agent CLI 与不可变 shim 为子进程）；服务名 `com.berry.bot.runtime` / `berry-bot-runtime.service`；数据根 `~/.berry/`；macOS 用固定证书（现有 `hapi-runner-signer` 或 Developer ID）签 `identifier "berry-bot"`，CI/install/OTA 验 requirement 不认 ad-hoc CDHash | `W0-02`, `W0-10` | 产物只有 `berry-bot`（+ shim）；无 `berry-runner`/`berry-hub` 独立产物、旧 runner 命名 0；单常驻进程无 per-session mcp-bridge 子进程；`codesign -d -r-` 为固定 `identifier berry-bot + certificate leaf/TeamID`；跨构建更新后 TCC 授权仍匹配（实测）；旧 `berry-bot`(hapi)/旧 plist/npm berry/28 份备份/`~/.berry-bot` 清理；旧 wire/env 名双别名过渡后清零 |

### Wave 1 · 统一核心平面（3–4 周）

| 任务 ID | 优先级 | 标题 | 依赖 | 机械退出门禁 |
|---|---|---|---|---|
| `2.2-W1-01` | P0 | `berry-domain` 78/78 唯一状态机收口 + 强类型握手 + 修 `affects_transcript` + **回合准入状态机**（`TurnJob` 协议词汇与 `apply_turn_job` 纯 reducer：`jobId/turnId/attempt/leaseId/revision` 围栏，`Queued→Leased→Accepted→Running→Cancelling→Ended`；见台账 `6ac721ab`） | `W0-06` | 78 事件 Store/Client-Core/Wasm 交叉回放 0 差异；6 项历史分叉回归全绿；**TurnJob 状态转移/取消未开始/lease 重发/requeue attempt/stale fence/terminal 吸收 golden 矩阵全绿**（当前 protocol 89 / domain 35 单测），并作为 Store/Hub/客户端唯一来源 |
| `2.2-W1-02` | P0 | Wasm `≤ 420 KiB` 深度瘦身（清 `ContentDeserializer`/死 serde/`tokio`）+ Wire Null 压缩 | `W0-07`, `W1-01` | 裸核 Wasm `≤ 420 KiB` gz-9；`twiggy` 中 `ContentDeserializer = 0 B`；最小 `MessageDelta ≤ 300 B` |
| `2.2-W1-03` | P0 | 真零复制 `epoch_cuts`、唯一水合管线（`RawProjectionRow→HydratedProjection`）、控制面显式 FSM + 持久化时钟、分段锁、封装 `BoundedMap` 与零重解析广播 + **`turn_jobs` 持久账本与机器级 turn admission**（hub 单写 `TurnLedger`、lease/attempt/fencing、交互优先、W0-11 `hostHealth` 压力容量、P12 代际亲和；波次 1 `machine_admission.rs`/`machine_capacity` 已上线 `6ee6b4a1`） | `W0-01`, `W1-01` | 50K Fork/Rewind 写 ≤ 5 行 p99 < 50ms；单批 SQL 降 ≥ 70%；MySQL 8.4 全链溢表+`?light=1` 测试绿；控制面 FSM 矩阵与非 ASCII panic 拆连 100% 绿；`AppState` 0 裸无界 Map；**hub/runner 重启、断线、取消、steer、重复派发、槽位耗尽、多机隔离带库矩阵绿；旧 `ActiveTurn` side-map 删除；队列/槽位/lease 指标与告警接入 W1-06** |
| `2.2-W1-04` | P0 | 独立 `/ws/v1/runner-relay`、在途预算预占、熔断备源切换与 `v1||kid` 密钥环轮换 | `W0-03` | 并发突刺 0 超支；主源 429/503 自动切备源；在线轮换 0 中断且 Debug 无明文 |
| `2.2-W1-05` | P0 | 4×4 真流式无损模型网关 + 失败语义四象限契约（先状态码再 200 SSE / 共享超时与 32 MiB 构造器 / `AddrInUse` 热切）——**P10 已抢先接管 Agent 流量，本任务必须立即补齐以止损流式体验倒退** | `W1-04` | 16 组 Golden Codec + 4×4×`{200,401,429,500}`×`{>6MiB,首字节取消,AddrInUse}` 100% PASS；跨协议 TTFT ≤ 500ms |
| `2.2-W1-06` | P1 | 可观测性补齐：SQL/Ingest/RPC 直方图、JSON+OTLP 日志与指标驱动 SLA（核心已交付，台账 `部分`：余 4 项加固）+ **turn admission 指标/告警**（队列深度、槽位占用、等槽时长、lease 超时/重发、accepted-not-started） | `W0-04` | `/metrics` 暴露全部新指标且基数有界；`hub-sla.py` 注入高延迟必报警退出非零；补 `held` 计数/`# TYPE` 前导空格/OTLP 退出 flush 与丢弃计数/SQL timer 嵌套；**队列/槽位/lease 告警可重试且与状态机派生一致** |
| `2.2-W1-07` | P0 | **（Owner 2027-01-01 新增）双层厚 Rust Core + 6 大 Presenter + 增量 `TimelinePatch`**：拆 `berry-client-kernel`（Wasm+UniFFI）与 `berry-client-native`（SQLite/E2E/PTY 仅原生），统一实现 `TimelineRenderModel`/`SidebarViewModel`/`ComposerCapabilityModel`/`InteractionPresenter`/`Drafts&Outbox`（内含 **`TurnView`/`PromptWait` 排队·等待·容量视图**）/`PushDecoder` | `W1-01`, `W1-02` | 6 大 Presenter Golden 测试 100% PASS；**含 Presenter 后 Wasm `≤ 520 KiB` gz-9**（裸核 ≤ 420；单 Presenter PR ≤ 15 KiB）；流式增量跨界仅传单条 `TimelinePatch`；Web/Android/iOS 共用同一 `RenderItem[]` 契约；**`TurnView`/`PromptWait`（含 `machine_capacity`）三端 golden fixture 同源，iOS 等待态齐平** |
| `2.2-W1-08` | P0 | **（Owner 2027-01-01 新增 · P10）Agent Runtime 随行模型网关重构**（约 85–90% 已交付）：全平台配置自动采集（Claude/Codex/DSH/ACP 系）→ hub 密封保管 → 按渠道绑定 Runtime 下发 routes+key → 本机小网关出上游 + 跨 Runtime 经 hub 中继；目录 Runtime×渠道×模型；删发现保留探活；Web/Android owner 判定与模型页 | `W0-06`, `W1-04`, `W1-05` | 采集上报→hub 分发→本机小网关热载端到端通（四类平台真机重报可调）；0 次 `/v1/models` 发现、0 次 hub 直连上游；改绑/撤销/中继审计 `provider` 正确；默认全开 + 旧 `discovered` 0 残留；**自有客户端 5 处 `?token=` 已迁**；**网关端口改按代际动态分配（`127.0.0.1:0` + 注入 env），不写死 `18790`**；删除旧 `relay.rs::send_direct` 直连回退；Android `compat` 不再新增 |

### Wave 2 · 端到端业务切流（4–5 周）

| 任务 ID | 优先级 | 标题 | 依赖 | 机械退出门禁 |
|---|---|---|---|---|
| `2.2-W2-01` | P0 | `berry-tools` 22+ 单一工具源、Hub 写操作/`display_image` 上传与温态 ACP `turn_id` 修复 | `W1-01` | 22+ 工具在 Registry/Hub/ToolTransport/CLI 100% 对齐；温态第 2 轮 `berry ask` 归因准确 |
| `2.2-W2-02` | P0 | **4 架构 Ed25519 双钥过渡签名 + 两阶段 Stepping-Stone OTA（`otaFormats:["raw","tar.zst"]` + `otaPubkeys`）+ Hub HTTP 206 + 每机锁 + 磁盘 A/B 双槽（`slot-a`/`slot-b` + `current` + `slot-state.json` + 不可变 `berry-shim` + 健康确认窗自动回滚，即 P12 Phase 1 合并）** | `W0-06`, `W0-10`, `W2-01` | 先经 `raw` 轨道推 Stepping-Stone Runner 确认全网支持 `tar.zst` 与新公钥后再发 `tar.zst` 协同包；CI 签名/206/篡改拒装/坏 B 自动回滚/`selftest.sh` 双二进制 + 0 并发 409 全绿；**升级不再先做单槽 `<exe>.next/.prev` 原地双换装**；更新 `install.sh`/launchd/systemd 指向 `berry-shim` |
| `2.2-W2-03` | P0 | Web Strangler Stages 1–3：153 条 Legacy Route 迁原生 `/api/v1` + 393px Playwright 几何/Hook/CSS `@layer` 门禁 + 分片 Fallback i18n（**布局大改排 2.3 专项；W2-03 阶段 Vite 门禁为 `≤ 550 KB` raw，W3-02 再收紧 `≤ 350 KB`**） | `W0-05`, `W1-02`, `W1-07` | `web-parity-baseline` Web Parity 100% PASS（引用 `rust/docs/parity/web-parity-baseline.md`）；0 shadowed route & Blob 契约绿；393px 4 浮层/气泡/ThoughtSlider/HappyThread 回归绿；`eslint-plugin-react-hooks` + `bun audit` + Vite 门禁生效 |
| `2.2-W2-04` | P0 | Hub 原生推送平面（APNs HTTP/2 + FCM v1 + `berry-push-v1` E2E + GFW Runner 中继） | `W0-01`, `W1-04` | APNs/FCM Mock 与真机 E2E 解密全通；无直连 FCM 时经中继投递成功 |
| `2.2-W2-05` | P0 | UniFFI 全量对齐（`berry-client-native` + `SqliteStorage` + 清零 `block_on`/`thread::park` + 强类型 `TimelinePatch` + PTY + Outbox 附件）+ 真 `macos-14` iOS XCFramework CI | `W0-06`, `W0-10`, `W1-07` | `berry-client-uniffi` 回归 `default-members`；CI `kotlinc` + `macos-14` `BerryClientUniffi.xcframework` + `ios.yml` PR 路径触发编过 iOS Sim/Mac Catalyst；杀进程重启 100% 恢复 |
| `2.2-W2-06` | P1 | Windows Runner 运行时补齐（Named Pipe/Job Object/**Windows A/B 槽位 OTA**/`permission_denied` UAC）与 `berry-plugin` Hub/Runner 接入（`Workspace` 层仅锚定会话 `cwd` 禁向上遍历）——**排 Berry 2.4** | `W0-09`, `W2-01`, `W2-02`（复用 A/B 槽位，无原地 `.exe` 覆盖） | `windows-x64` CI 编译与 Named Pipe/进程树/UAC 引导测试绿；Tier 1 自愈 & Tier 2 HMAC + 路径防遍历绿；Windows 升级走 `slot-a/slot-b` 切换 0 锁文件冲突 |
| `2.2-W2-07` | P0 | **（Owner 2027-01-01 新增 · P11）统一文件中转与下载交付平面**（约 75–80% 已交付 `e8899978`）：`files/` 拆分、流式 + 206 + `download-ticket`、迁移 `0044`（已上线）、`artifact.file` + `send_file` + Web 文件卡片、`berry file put/get/ls`、`ping_peer` 附件；余：磁盘硬帽 + 移动端卡片 + Phase 3（2.4） | `W0-02`, `W2-01`；移动端文件卡片待 `W1-07`/`W2-05`/`W3-03` | 5×200 MiB 并发 RSS `< 30 MiB`；HTTP 206/短效票据/越权 404 集测；手机一键下 PDF/XLSX；跨机附件 SHA-256 一致；**凭据黑名单不误杀任意目录产物**；后续新迁移由 `next-migration.sh` 分配（≥ `0047`），不写死 `0044` |
| `2.2-W2-08` | P0 | **（Owner 2027-01-01 新增 · P12）Agent Runtime 双活排水零停机升级 Phase 2/3（排 Berry 2.3；Phase 1 已并入 `W2-02`）**：Hub `ws_runner` 三槽双代际连接 + `machines.active_generation` 持久化 + `role="draining"` 重连 + 在途控制帧亲和路由；`process.rs` 保护存活 `draining` owner；动态网关端口/`run/gen-N` 隔离/PTY 重连/transcript flush 栅栏；全自动 Cutover + 混沌 E2E（详设 `berry-2.2-runtime-ab-upgrade.md`）；**`W1-03` 的 `TurnJob` lease 必须绑定 `conn_id/generation`，draining owner 的在途 turn 审批/取消/steer/ended 亲和不丢** | `W1-03`, `W1-04`, `W1-05`, `W1-08`, `W2-02` | 忙回合期间 OTA 新任务 ≤2s 切入 B 且 A 跑完自退 0 中断；坏 B 自动回退 A 零断流；`reap_orphans` 0 误杀；动态端口 0 `AddrInUse`；Hub 重启 `draining` 重连不丢事件；审批/取消 100% 命中 A；B 首轮 `gateway.configure` ACK 才切流；macOS 同签名 0 TCC；**lease 代际切换/重连无重复派发或僵尸租约** |

### Wave 3 · 彻底拆旧、移动端切流与棘轮封箱（3–4 周）

| 任务 ID | 优先级 | 标题 | 依赖 | 机械退出门禁 |
|---|---|---|---|---|
| `2.2-W3-01` | P0 | 4 家 Adapter 注入 `berry` CLI 引导并物理删除 4,616 LOC 旧 MCP 胶水与明文 `SESSION_TOKEN` | `W2-01`, `W2-02`（`W2-06` 排 2.4，不阻塞 2.2/2.3） | `berry-runner/src` 中 `BERRY_SESSION_TOKEN` = 0 命中；4 端全工具 E2E 绿 |
| `2.2-W3-02` | P0 | Web Strangler Stage 4：物理删 `core-bridge` 与 23.7K LOC TS 影子状态，收敛目录边界（`web/src/core/ ≤ 2K LOC`、全站非 UI `web/src/{core,api,hooks,lib,store} ≤ 8K LOC`）+ 拆 `SessionChat` | `W1-07`, `W2-03` | `core-bridge` = **0 文件/0 LOC（0 Legacy RouteDef）**；旧 TS 影子状态 = **0 LOC**；`web/src/core/ ≤ 2K` 且全站非 UI `≤ 8K`；`index-*.js ≤ 350 KB`、`SessionChat ≤ 350 KB`；全部 Web 测试绿 |
| `2.2-W3-03` | P0 | 抽取无 TS `contracts/` 并完成 Android / iOS 极薄壳换核（**冻结并待删 `android/.../data/compat/` 过渡壳**，直消费 `W1-07` Rust Presenter） | `W1-07`, `W2-04`, `W2-05` | Android JVM + iOS XCTest 全绿；`android/.../data/compat/` 物理删除；Android 非 UI `≤ 10K`、iOS `≤ 6K`；双端真机 E2E 绿 |
| `2.2-W3-04` | P0 | 按「冻结基线 → 全仓 0 引用 → 物理删除」严格串行退役 `shared/`、`android-next/`、`ios-next/`（及已断链的 `desktop/macos/` 若决定退役，否则纳入 `W0-09`/`W0-10` 修复并加 `macos-14` CI），达成 0 遗留旧栈 TS | `W3-02`, `W3-03`, `W0-08` | 先过 0 引用扫描再删目录；`shared/`、`*-next/` 归零；`desktop/macos/` 无断链悬空；根 `workspaces` 仅余 `web`/`website`/`docs`；全 CI 与规则自测 100% 绿 |
| `2.2-W3-05` | P1 | A3 巨石全面清零（先修 `rust_prod_lines()` 计数 bug；按真实 `mod tests` 口径**唯一超限 `berry-hub/src/relay.rs` 2,631 行**，其余原报文件 1,029–1,482 行；Web `useSSE.ts` 1,499 行贴线）与 `rescue.sh` 实机演练（适配 `berry-shim` 守护） | `W1-03`, `W1-04`, `W2-08`, `W3-01` | 全仓 Rust 生产文件 **0 个 > 1,500 LOC**、Web 非 locale 生产文件 **0 个 > 1,500 LOC**（统一 A3 口径；热点 `ws_runner`/`relay` 先拆再改）；OOB 救援演练留账 |
| `2.2-W3-06` | P2 | Berry 2.2 计划全链路混沌验收（断网/杀进程/密钥轮换/DR 演练/压测）与总封版（跨 2.2 / 2.3 / 2.4 三个发布火车） | 全部发布火车前置 | SLA 连续 72h 绿、混沌套件 100% 绿、2.2 量化总表 27/27 达标 |

---

### 4.1 进度台账（已迁入 [`berry-2.2-ledger.md`](berry-2.2-ledger.md)）

> 33 项任务的逐条状态（`完成`/`部分`/未开工）、已交付提交、剩余出门口禁与 2027-01-01 计划外已交付均见 [`berry-2.2-ledger.md`](berry-2.2-ledger.md) §2–§5；总纲不重复抄录，避免两处漂移。

### 4.2 混版本双读与零停机回滚兼容窗矩阵（红队 FIX-10 硬门禁）

> `hub-rollback.sh` 只回滚二进制不回滚 MySQL 数据，且常存在滞后 Runner 混跑窗口。凡涉及落库格式、鉴权协议、OTA 包格式或独立 WS 的任务，一律严格遵守**两步发版**（先双读上线晋升 `last-good` 稳跑，再切写开关）：

| 任务 | 阶段 A（双读 / 双轨兼容窗 · 默认写旧） | 切阶段 B 前置门禁 | 阶段 B（切写新格式 / 关旧轨）与无损回滚 |
|---|---|---|---|
| **`2.2-W0-02`**（鉴权） | 先迁 `hub-smoke`/`load-smoke`/`terminal.ts` 及 5 处自有客户端 `?token=`（`berry-runner/src/ws.rs`、`berry-client-core` `frame/ws/ws_browser`、`mcp_http.rs`）；`BERRY_ALLOW_QUERY_TOKEN=warn` + `BERRY_RUNNER_AUTH_MODE=dual` | `/metrics` `?token=` 连续 24h 为 0；主机 A/B 100% 完成 `auth enroll` | 切 `deny` + `per_machine`；异常改 env 回 `warn`/`dual` 重启即无损回滚 |
| **`2.2-W1-03`**（零复制） | 全 8 读路径上线 `LineageResolver`，默认 `BERRY_ZERO_COPY_FORK=0`（仍写物理前缀） | `hub-swap` 晋升 `last-good` 且零复制读回放测试 100% 绿 | 切 `=1` 停写物理复制（老二进制不会再被回滚到无 `LineageResolver` 版本） |
| **`2.2-W1-04`**（密钥环 + Relay WS） | `KeyCipher::open` 双格式解密（旧裸密文 + `v1||kid` AAD），默认 `BERRY_KEYRING_WRITE_V1=0`；`/ws/v1/runner-relay` 按 `separateRelayWs` 能力自动回落 | `last-good` 稳跑 48h；全网在线 Runner 均声明 `separateRelayWs` | 切 `=1` 并调 `/keys/rotate`；未升 Runner 自动回落 `/ws/v1/runner` 不断服 |
| **`2.2-W2-02`**（协同 OTA + P12 Phase 1 磁盘 A/B 双槽） | `runner.hello` 上报 `otaFormats:["raw","tar.zst"]`、`otaPubkeys` 与 `slot`/`generation`；先走 `raw` 轨道推 Stepping-Stone Runner；旧 Runner 忽略 `slot-state.json` 新字段无影响 | 全网活跃 Runner 均声明支持 `tar.zst` 与新公钥 | 发布 `tar.zst` 双二进制包写非活跃槽 `slot-a/slot-b` + `berry-shim` + 默认 `BERRY_OTA_REQUIRE_SIGNATURE=1` + 确认窗自动翻回 `lastGoodSlot` |
| **`2.2-W2-07`**（文件交付） | 迁移 `0044` 已以纯增量上线并兼容旧 Hub；新列/表默认值安全，旧二进制回滚不读取新表 | `last-good` 稳跑 48h 且新旧 Hub 对既有 `files` 读写一致 | 启用 `BERRY_BLOB_MAX_TOTAL_BYTES` 硬帽与过期清理；Phase 3（2.4）新迁移由 `next-migration.sh` 分配 ≥ `0047` |
| **`2.2-W2-08`**（P12 双活排水，2.3） | Hub 双代际协议先兼容单代际（无 `slot`/`generation` 的旧 Runner 按 `role=active` 接收，保持 2.2 老版本混跑）；新增 `role="draining"` 仅对新代际启用 | 全网 Runner 均升级到支持 `slot`/`generation`/`role` 的版本；`machines.active_generation` 已持久化且回滚演练通过 | 启用三槽双代际切流与自动排水；回滚前先确认 `draining` 已清空或可重连上送 spool |

### 4.3 复盘补充项（已迁入 [`berry-2.2-ledger.md`](berry-2.2-ledger.md) §4）

> Workflow 全面复盘发现、A3 真实计数（仅 `relay.rs` 2,631 行超限）、SLA 慢查询根因、P10×W1-04/05 抢跑、`sensitive_paths` 双策略冲突、`?token=` 漏网客户端等均见 [`berry-2.2-ledger.md`](berry-2.2-ledger.md) §4。

### 4.4 目标 G0 的机械门禁（零踩坑复发 · 每 PR / 每部署必过）

| 门禁 | 检查内容 | 失败处理 |
|---|---|---|
| **计划自洽 lint** | `berry-2.2-architecture.md` 章节目录中的支柱/任务/指标/Owner 决策数量与正文实际数量一致（当前 12 / 33 / 27 / 11）；§4 任务 ID 唯一且被 [`berry-2.2-ledger.md`](berry-2.2-ledger.md) 合法引用；台账 `完成` 行含可解析 commit hash 与门禁/收据；4 份计划文档链接可达；`docs/plans/berry-2.0-master-backlog.md` 仅保留指向 2.2 的指针与历史回执 | 阻断提交；不允许用“文字改绿” |
| **主线与脏树** | `main == origin/main == origin/rust-rewrite`（或处于显式 rebase 队列）；部署构建树 `git status` 无未提交改动；`BuildStamp` 注入完整 | 部署/合流拒绝 |
| **四端同源** | 发布后 `/health`（`build` 保留）、`/api/v1/version`、`/version.json`（no-store）、`runner.hello.runtimeBuild` 的 `gitSha/buildNumber` 一致；机器列表落后机器标红 | 自动回滚/阻断验收 |
| **证据化完成** | GitHub/本地门禁脚本实跑输出（非仅状态文案）；涉及生产必须附部署收据（`/opt/berry-rust/deploys.log`、BuildStamp、验收脚本输出）；涉及 UI/契约必须附件对应的 strict schema/golden/E2E | 任务退回 `部分` 并重开剩余行 |
| **契约漂移（阶段口径）** | `W0–W2`（`shared/` 存在期）：Rust schema 生成物、`shared` zod、Web/移动端类型、CLI/ToolTransport 接口字段 100% 对齐；`W3-04` 删除 `shared/` 后：`berry-protocol` 生成的无 Zod TS 契约 + 移动端 UniFFI 强类型字段 100% 对齐；新增/修改字段必须有 golden 解析用例 | 阻断合并 |
| **旧栈零回潮** | `core-bridge`/旧 TS 影子/`shared/`/`*-next`/旧 TS 工作流/旧 MCP/`BERRY_SESSION_TOKEN` 0 文件或 0 引用；compat 壳只减不增；**§4.2 是一次性发版双读/回滚兼容窗，不属于永久双轨** | 阻断合并 |
| **台账诚实** | 每次事故/部分修复在 `berry-2.2-ledger.md` 或 §1.3 记录；事故未被「口头闭环」；`未开始→部分→完成` 只能按门禁推进（`W1-06` 核心已通但有 4 项加固即按 L-15 记 `部分`） | 评审打回 |

## 5. Berry 2.1（实测）→ Berry 2.2（硬目标）量化总表（28 项硬指标）

> 实测列冻结于 `db87af0a`（见页首）；当前执行基线与生产对账见 [`berry-2.2-ledger.md`](berry-2.2-ledger.md) §1，不改写本表。

| 指标 | Berry 2.1 实测（`db87af0a`） | Berry 2.2 硬目标 | 机械门禁 |
|---|---|---|---|
| **浏览器 Wasm 体积（gzip-9）** | `566.5 KB`（553.2 KiB，余量 2.9%） | **两阶段单口径：`W1-02` 裸核 `≤ 420 KiB` → `W1-07` 含 Presenter `≤ 520 KiB`**（`ContentDeserializer = 0 B`；单 PR >20 KiB 阻断、单 Presenter ≤15 KiB） | `check-wasm-size.sh` + `twiggy` CI |
| **最小 `MessageDelta` 帧大小** | `636 B`（46.9% `null` 键） | **`≤ 300 B`**（0 冗余 `null`） | `berry-protocol` wire 体积单测 |
| **事件 Reducer 数量 / 分叉** | 3 套实现 / 6 处实测分叉 | **1 套（`berry-domain` 78/78）/ 0 分叉** | 78 变体跨层交叉回放测试 |
| **Fork / Rewind（50K 事件）** | 物理全复制 `O(N)` + 全局锁阻塞 | **逻辑 `epoch_cuts` `≤ 5` 行写 / p99 `< 50 ms`** | MySQL 8.4 集测 + 延迟断言 |
| **Notice Outbox 重试可靠性** | 冷却前置吞全部重试 + 7 类 P0 绕过 | **100% 事务入库 + 100% 500→200 重试送达** | Outbox 故障注入 E2E |
| **跨协议模型网关 TTFT / IR** | `10–180s` 假流式；丢图/签名/工具名 | **`≤ 500 ms` 真流式；16/16 无损 IR** | 4×4 Golden Codec + 流式延时测试 |
| **Runner 旧 MCP / 明文 Token** | `4,616 LOC` + 4 端明文 `SESSION_TOKEN` | **`0 LOC` 旧 MCP / `0` 明文 Token** | `grep` 硬门禁 + 4 端 CLI E2E |
| **OTA 供应链与协同换装** | 无签名 / 无 206 / 漏 `berry` CLI / 2 架构 | **全链 Ed25519 + 206 + 双二进制 + 磁盘 A/B 双槽（`slot-a/slot-b` + `berry-shim` + 自动回滚）+ 4 架构** | CI 签名篡改拒装与坏 B 自动回滚演练（`berry-2.2-runtime-ab-upgrade.md` §9.6） |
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
| **厚 Rust Core / 极薄端壳占比（P2/P6/P7 / #9）** | Web 非 UI `~105K` / Android `~85K+` / iOS `~35K` | **Web `~5–8K` / Android `~5–10K` / iOS `~4–6K`；含 Presenter Wasm `≤ 520 KiB`** | `berry-client-kernel`+`native` 分层 + 端侧非 UI LOC 与 Wasm 体积门禁 |
| **零踩坑复发 / 证据化交付（G0）** | 多处假闭环、过期总账、未决决策误标锁定、计划计数不一致 | **完成项 100% 有提交+门禁实跑+收据；计划计数/链接/台账 0 漂移；G0 门禁全绿** | 计划 lint（§4.4）+ A4 链接 + 台账提交可达校验 |
| **交付基线一致（G0 / L-12）** | 分支分叉 + 生产 Hub 落后 4 提交 + 两台 Runner 各代旧构建 | **`main=origin/main=origin/rust-rewrite`；hub/web/runner BuildStamp 同提交；0 脏构建；落后机器标红** | `check-version-sync.sh` + 部署拒 `-dirty` + 发布后四端 BuildStamp 校验 |
| **破坏性写栅栏正确性（G3 / L-13）** | 删/叉/退缺统一栅栏、活跃回合竞态、边状态残留 | **统一 `queue_gate` 写栅栏 + 乐观锁；并发 0 裂脑、0 死锁；checkpoints/resume/native/tasks 残留 0** | `session_fence` 并发/死锁/残留集成测试 |
| **契约端到端一致（G1/G2 / L-14）** | `relayMachineId`/三 agent 等 Rust↔zod↔UI 漂移、health 假绿 | **Rust 单源 → schema → TS/移动端/CLI 100% 字段对齐；配置变更清缓存/持久化清 key；无假绿** | schema 生成/差异校验 + strict zod golden + E2E 配置失效测试 |
| **Agent Runtime 随行模型网关（P10 / `W1-08`）** | hub 直连上游/探测、静态手写路由不热载、无 Runtime 归属 | **0 次 `/v1/models` 发现 / 0 次 hub 直连上游；4 类平台配置变更 ≤1 次重报；按 Runtime×渠道×模型可管可切源** | 采集→下发→本机网关热载 E2E + 跨 Runtime 中继审计 |
| **统一文件中转与下载交付平面（P11 / `W2-07`）** | 整文件 `tokio::fs::read` OOM 风险；无 Range/票据/跨机附件 | **流式 5×200MiB RSS 增 `<30 MiB`；HTTP 206 + 短效票据；跨机附件 SHA-256 一致；凭据黑名单 0 越权且不误杀任意目录** | 206/票据/压测/黑名单集测 + 移动端一键下载 |
| **Agent Runtime 零停机 A/B 升级（P12 / #11）** | 单进程覆盖需等全机空闲（主机 A 长期卡 `staged`），失败有离线黑窗 | **A/B 双槽 + `berry-shim` + Hub 双代际双活排水：新任务 ≤2s 切 B、在途忙回合 0 中断、坏 B 100% 自动回滚 A** | A/B 忙回合升级与坏 B 故障注入 E2E 门禁（`berry-2.2-runtime-ab-upgrade.md` §9.6） |
| **单一 `berry-bot` 二进制 + 稳定签名身份（#12 / L-19）** | 5 个产物 + 旧 berry-bot/npm/28 备份；ad-hoc cdhash 每次更新 TCC 重授权 | **唯一 `berry-bot`（hub/runtime/CLI/import/shim）；固定证书 requirement 跨更新有效；同机 1 个常驻 runtime 进程；旧名/旧物 0** | `codesign -d -r-` 验收 + 跨更新 TCC 实测 + 旧名/旧产物 0 命中断言 |

---

## 6. Owner 拍板定稿（12 / 12 全部已确认生效）

> 全部 **12 项** Owner 拍板均已正式确认并即刻生效（#1–#5 于 2026-12-31 逐项确认；#6–#11 于 2027-01-01 确认生效；#12 于 2027-01-02 确认生效），作为全部 2.2 Wave 0–3 实施与验收的唯一约束口径。

| 决策项 | 关联任务 | Owner 拍板结论（全部已确认） | 落地约束 |
|---|---|---|---|
| **1. 旧鉴权与 `?token=` 退场** | `2.2-W0-02` | **✅ 已确认（2026-12-31）：立即切断 `?token=` 并将旧 HS256 JWT 降级为 `Caller::User`** | 终态口径：生产 WS/SSE/Terminal 仅接受 `Authorization: Bearer` 与 30s `stream-ticket`；**切换前置**：先迁自有 5 处客户端 `?token=`（`berry-runner/src/ws.rs`、`berry-client-core` `frame/ws/ws_browser`、`mcp_http.rs`）与冒烟/终端脚本，经 `BERRY_ALLOW_QUERY_TOKEN=warn→deny` 兼容窗（§4.2）再切 `deny`，避免老 Runner 全网掉线；`BERRY_LEGACY_JWT_SECRET_FILE` 严禁再默认提权为 `Caller::Admin`，仅按其 `ns`/`uid` 映射至普通租户。 |
| **2. FCM 穿透国内网络出口** | `2.2-W2-04` | **✅ 已确认（2026-12-31）：复用海外 Runner / 节点中继出网** | 与现役 Telegram 中继一致，经海外节点/Runner 加密中继转发 FCM v1 请求，零新增独立代理机器。 |
| **3. 异地加密备份落点** | `2.2-W0-04` | **✅ 已确认（2026-12-31）：AWS `47.130.2.49` 备机 `age` 加密 `rsync`** | `nightly-backup.sh` 产出后先用离线公钥 `age` 加密，再通过免密 SSH `rsync` 同步至 AWS 备机并保留滚动保留期（异地 RPO `≤ 24h`）；私钥绝不落盘泉州中枢机。 |
| **4. OTA Ed25519 签名密钥策略** | `2.2-W2-02` | **✅ 已确认（2026-12-31）：生成全新 Ed25519 密钥对做双钥过渡轮换** | `ota_verify.rs` 支持 `[old_pubkey, new_pubkey]` 双钥验证窗；CI 接入新离线私钥签发过渡包携带新公钥，全网 Runner 完成换装后再退役旧 `ota-public.pem` 公钥（`13f77491…`）并开启默认 `BERRY_OTA_REQUIRE_SIGNATURE=1`。 |
| **5. Windows Runner 范围** | `2.2-W2-06` | **✅ 已确认（2026-12-31）：必选交付 `windows-x64` 全套运行时**（**2027-01-01 排期调整：顺延 Berry 2.4**，复用 `W2-02` 的磁盘 A/B 槽位，不再写临时的原地 `.exe` 覆盖方案） | 补齐 Windows Named Pipe `ToolTransport`、Job Object 进程树强杀、**复用 `slot-a/slot-b` 的 Windows A/B OTA** 与 `host_health`；`rust-release.yml` 与 CI 4 架构矩阵（`linux-x64`、`linux-arm64`、`darwin-arm64`、`windows-x64`）在本任务交付时全绿（`rust-release.yml` 4 架构打包准备可先行） |
| **6. Agent Runtime 目录与权限模型** | `2.2-W0-09` | **✅ 已确认（2027-01-01）：机器级常驻 Runtime，一次启动即可；不再需要“运行目录”，取消目录白名单，任意目录可读/可打开工作区新建会话；无权限走 OS 授权引导** | 去掉 `--cwd`/`BERRY_WORKSPACE_ROOTS`/`BERRY_RUNNER_TERMINAL_ALLOWED_ROOTS` 作为默认限制（`workspaceRoots` 仅作 UI 快捷入口，可为空）；Hub/Runner 接受任意合法绝对路径 `cwd`；只校验路径合法性/存在性 + **凭据防外泄黑名单（含 `~/.berry-rust`/`*.credentials.env`）**；权限不足返回 `permission_denied` + OS 授权引导（macOS TCC/FDA、桌面本机 Linux polkit、**无头 Linux 仅人工终端命令引导且严禁远程 sudo RPC**、Windows UAC）；多租户隔离靠 per-machine 凭据绑定，不靠目录白名单 |
| **7. 彻底全面转 Rust，彻底淘汰旧栈** | 全部任务（`W2-03`/`W3-01`/`W3-02`/`W3-04`/`W3-06` 为终态门） | **✅ 已确认（2027-01-01）：全面迁移到 Rust，旧 TS 栈/旧实现全部物理淘汰；不留双轨、不留旧回退** | 终态门禁：`core-bridge` = 0 文件、旧 TS 影子状态 = 0 LOC、`shared/` = 0 文件、`android-next/ios-next` = 0 文件、旧 MCP 胶水/明文 `SESSION_TOKEN` = 0、旧 TS 栈与旧工作流 0 引用；业务逻辑/状态/协议/存储/数据层/CLI/Runtime 100% Rust（Wasm/UniFFI），仅 Web 与移动端保无业务逻辑原生呈现 UI；任何缺失功能在 Rust 层实现，禁止写回 TS/Bun/旧桥接。**注：§4.2 的一次性发版双读/回滚兼容窗与过渡期 `shared zod` 校验不属于“永久双轨”**；终态验收归 Berry 2.3 封版 |
| **8. 全栈统一版本与构建身份系统** | `2.2-W0-10`（P9） | **✅ 已确认（2027-01-01）：建立 Runtime / 前端 / Hub / API 全端统一版本管理，自动追踪版本号、构建号、构建日期与短 SHA** | 根 `VERSION` 单一真源；Rust `build.rs` 与 Vite 编译期自动注入 `BuildStamp { version, buildNumber, gitSha, builtAt, channel, target }`，叠加 API/协议版本与无缓存 `/version.json`；设置「关于」与机器列表完整展示全部维度，部署脚本拒发 `-dirty`，彻底结束“反复部署但版本号一直不变”的盲区 |
| **9. 厚 Rust Core + 极薄 Web/Android/iOS 外壳** | `2.2-W1-07`（P2/P6/P7，Berry 2.3 实施） | **✅ 已确认（2027-01-01）：双层 Rust Core（`kernel` + `native`）收编全部 6 大跨端 Presenter，Web/Android/iOS 压成极薄呈现壳** | `berry-client-kernel`（Wasm+UniFFI）输出 `TimelineRenderModel`/`SidebarViewModel`/`ComposerCapabilityModel`/`InteractionPresenter`/`Drafts&Outbox` 与增量 `TimelinePatch`，`berry-client-native`（仅原生）承接 SQLite/PTY/`PushDecoder`；严守 5 条端侧物理红线（滚动与 IME/重型渲染引擎/OS 服务/i18n 字典/视觉组件），将 Web/Android/iOS 非 UI 代码整体砍 80–90%；**Wasm 预算：W1-02 裸核 ≤ 420 KiB → W1-07 含 Presenter 终态 ≤ 520 KiB gzip-9**（单 PR >20 KiB 阻断、单 Presenter ≤15 KiB） |
| **10. Agent Runtime 随行模型网关（全平台采集 → hub 保管分发 → 本机连接 + hub 中继）** | `2.2-W1-08`（P10） | **✅ 已确认（2027-01-01）：每个 Agent Runtime 自带小模型网关；自动读取本机所有平台（Claude Code/Codex/DSH/其他 ACP 系）配置的渠道、密钥/令牌与模型清单，全部上报 hub 统一保管，由 hub 按渠道绑定的 Runtime 统一分发；真正发起上游连接永远在 Runtime 本机，调用经 hub 中继统一管理；模型全平台通用；模型在 hub 里按条/按名开关（默认全开）并可设主源优先级；只砍模型发现、保留探活；旧 discovered 模型清理** | 密钥全部上收 hub 密封（`BERRY_SECRET_KEY`）并按绑定 Runtime 下发（WSS，页面/日志不回显）；渠道绑定 Runtime 默认=上报机、owner 可改绑（推新撤旧）；**Agent 只连本机回环 HTTP 网关：单进程默认 `127.0.0.1:18790`，P12 A/B 双活时按代际动态端口并注入 `BERRY_RUNNER_MODEL_GATEWAY_URL`，绝不 A/B 共用固定端口**；hub 不直连上游；手工源保留（需选服务 Runtime）；采集刷新=启动/配置指纹变化/手动重读，指纹去重；平台配置是采集源唯一真相；Web/Android 先修 core 模式 owner 判定（不透明 token）让模型设置可见；**Android 已合入的 `model-catalog` 兼容路由切片冻结、不再新增**（遵守 FIX-02） |
| **11. Agent Runtime A/B 槽位与双活排水零停机升级架构** | `2.2-W2-08`（P12；Phase 1 并入 `W2-02` 的 Berry 2.2，Phase 2/3 在 Berry 2.3） | **✅ 已确认（2027-01-01）：借鉴 Android A/B 分区思想，Agent Runtime 采用「磁盘 A/B 双槽 + 不可变引导壳 `berry-shim` + 进程双活排水切流（Drain & Cutover）」；A 进程继续跑完在途任务、B 进程升级验活后由 Hub 自动原子切流，B 异常则自动回退 A** | 详见 [`berry-2.2-runtime-ab-upgrade.md`](berry-2.2-runtime-ab-upgrade.md)：坚持「磁盘 A/B + 进程双活排水、绝不强做活子进程/管道热迁移」；Hub 三槽双代际连接（`active`/`candidate`/`draining`）+ `machines.active_generation` 持久化 + `role="draining"` 重连 + 在途控制帧亲和路由；`process.rs` 严禁误杀存活 `draining` owner；动态回环网关端口/`run/gen-N` 可写状态隔离/`permission-rules.json` 防 Lost Update；PTY `runtime_upgraded` 重连；`turn.ended` transcript flush 栅栏；macOS 同固定签名避免 TCC；首轮 `gateway.configure` ACK 才切流 |
| **12. 统一 `berry-bot` 单二进制与命名（Runtime 描述）+ macOS 稳定签名身份** | `2.2-W0-12`（新增）/ P9/P12 | **✅ 已确认（2027-01-02）：产品与唯一二进制统一为 `berry-bot`；原 runner 正式改名 Berry Bot Runtime / `berry-bot runtime`，不再使用 “runner” 命名；更深的模块/协议用 `runtime` 描述** | 只装一个 `berry-bot`（子命令 `hub`/`runtime`/CLI/`import`/`shim`）；服务/路径/文档无 runner 名；旧 `berry-runner`/`berry-hub` 独立产物、旧 `berry-bot`(hapi)、旧 plist、npm `berry`、历代备份清理；macOS 固定证书签 `identifier "berry-bot"`（非 ad-hoc cdhash），CI/install/OTA 验 requirement，TCC 授权跨更新不失效；旧 env/协议名 `runner.*`/`BERRY_RUNNER_*`/`/ws/v1/runner` 迁移窗双别名、2.2 末清零 |

---

## 7. 范围外、延后与不做清单（2027-01-01 复核）

| 项 | 处置 | 说明 / 再入条件 |
|---|---|---|
| **移动端整体**：`W2-04` 原生推送、`W2-05` UniFFI 对齐、`W3-03` 数据层换核、`W3-04` `shared/`+`*-next/` 退役 | **纳入 2.2–2.3 必达（Owner 2027-01-01 解除冻结）** | 依据 #7「彻底全面转 Rust、旧的全淘汰」：`W2-04` 属 Berry 2.2，`W1-07`/`W2-05`/`W3-03`/`W3-04` 属 Berry 2.3（见 §4.0 发布火车）；Android/iOS 数据层与内核全部经 UniFFI 迁到 Rust，`shared/`、`android-next/`、`ios-next/` 物理删除；仅保留无业务逻辑的 Compose/SwiftUI 呈现 UI。 |
| **Windows 全套运行时 + `berry-plugin` 运行时接入（`W2-06`）** | **Berry 2.4 必达（顺延，非取消）** | 直接复用 2.2 的 `slot-a/slot-b` 磁盘 A/B 槽位，不再写原地覆盖运行中 `.exe` 的临时方案；`rust-release.yml` 4 架构打包矩阵可先行准备。 |
| **P11 Phase 3 外链分享 / `trait BlobBackend`（R2/S3）** | **Berry 2.4** | 2.2 先交付本地文件流式/206/票据/跨机中转与磁盘硬帽；外链与对象存储后端延后到 2.4。 |
| **Web 布局专项大改（`berry-2.2-web-layout-zcode.md` §8）** | **Berry 2.3（`W1-07`/`W3-02` 极薄壳换核后）** | 避免在即将删除的 `core-bridge/terminal.ts` 与 TS 影子状态上白写两遍；2.2 仅做纯 CSS/路由小修；D1–D17 须在 2.3 专项开工前拍板。 |
| Post-2.1 三项：输入翻译、`teamState`、`agy` 专属 | **Post-2.2 / 明确非目标** | 低价值；`teamState` 若确认无人使用，连 `TeamPanel` 一并删除。 |
| `source_seq` 唯一/去重约束 | **不做（改文档删声明）** | 幂等已由 `event_id` 保证；加唯一约束会挡 runner 重启后 `source_seq` 复用。删除 2.0 总账里的「未做」声明（本批已订正）。 |
| `session_state.tools` 旧列 | **不专项；下次迁移顺手 DROP** | 0042 已清空数据（约 33 MB）；列保留是为了可回滚，不单开任务。 |
| 60s/900s 等运维细节、历史 2.0 回执 | 归各自 SOP/台账 | 不再在 2.2 计划里重复记账。 |


---

## 8. Web 布局原理 × ZCode 对齐专项（P6 子计划 → 已拆分独立文档 · Berry 2.3 实施）

- 全文（P0–P2、D1–D17、W0–W5、测试矩阵与 DoD）已移至 [`berry-2.2-web-layout-zcode.md`](berry-2.2-web-layout-zcode.md)。
- **执行节奏调整**：该专项的大改排在 **Berry 2.3**（`W1-07`/`W3-02` 极薄壳换核之后）执行，避免改即将删除的 `core-bridge/terminal.ts` 与 TS 影子状态造成二次返工；Berry 2.2 只做无底盘耦合的纯 CSS/路由小修（如 `origin`/安全区/`overflow-x-clip`）。
- **前置拍板**：D1–D17 的未决项必须在 2.3 该专项开工**之前**拍板落档，不再拖到 Wave 3 封版前。

---

## 9. Agent Runtime A/B 槽位与双活排水零停机升级架构（P12 / `2.2-W2-08` → 拆分独立文档）

- 全文（槽位规范、`berry-shim`、五阶段 FSM、双代际协议、6 条分布式补充契约、三期拆解与 DoD）已移至 [`berry-2.2-runtime-ab-upgrade.md`](berry-2.2-runtime-ab-upgrade.md)。
- **执行节奏调整**：**Phase 1（磁盘 A/B 双槽 + `berry-shim` + 自动回滚）并入 `2.2-W2-02` 在 Berry 2.2 内一次性落地**；**Phase 2/3（Hub 双代际双活排水 Cutover）排入 Berry 2.3**（`2.2-W2-08` 保留编号、顺延至 2.3）。
