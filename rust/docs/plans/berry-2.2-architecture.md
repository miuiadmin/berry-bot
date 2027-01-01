# Berry 2.2 架构演进计划（基于 7 域法证复盘）

> - **实测基线快照**：`db87af0a`（2026-12-31 生产 Hub `08e57b97` / Web `db87af0a` / Runner `db87af0a` 三端在线实测）——**§2 与 §5 的审计/量化数字均以此为准**。
> - **执行基线（2027-01-01 红队复核快照）**：`origin/main = rust-rewrite`（动态追踪最新 tip；生产 Hub `dbaf8283`、Web `41eb3e60`、Runner 主机 B `1affae58` / 主机 A `20261230-berry-2.1-aa60a75c`，详见 §0.1；基线指针不重写 §5 实测列）。
> - **评审方式**：三轮 `workflow` 多维法证复盘——① **7 域静态/运行时架构审计**（8-Agent）；② **近三天 415 次提交尸检**（4-Agent，沉淀 10 条机械铁律）；③ **2.2 计划红队查漏补缺**（4-Agent 对抗核查，修复 10 处 DAG/零停机切换/回滚/安全/缓存陷阱，收敛为 **9 大支柱 / 29 项任务 / 20 项硬指标**）。
> - **前序文档**：[`berry-2.1-architecture.md`](berry-2.1-architecture.md) · [`berry-2.1-parity-addendum.md`](berry-2.1-parity-addendum.md) · [`../architecture-constitution.md`](../architecture-constitution.md)
>
> **★2.2 总纲（Owner 2027-01-01 拍板 · 已确认）**：Berry 2.2 = **彻底全面转 Rust、彻底淘汰旧栈、全面迁移**。终态定义：协议/事件/状态机/存储/调度/通知/模型网关/中继/鉴权/CLI/工具/Runner/Web 数据层/移动端数据内核 **100% 为 Rust（含 Wasm/UniFFI 产物）**；旧 TS 栈与旧实现（`web/src/core-bridge`、TS 影子状态、`shared/` TS、`android-next/`、`ios-next/`、旧 MCP 胶水、Bun 运行时路径、旧 TS 工作流/脚本）**物理删除至 0 文件/0 引用**。不保留双轨、不保留“旧实现回退”、不把新逻辑写回 TS/Bun；Web 与移动端只允许保留**无业务逻辑的原生呈现 UI 薄壳**（React/TS、Compose、SwiftUI）。

---

## 0. 复盘总判：Berry 2.1 做对了什么，以及 2.2 必须解决的 6 大结构性断层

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

### 0.1 执行基线与已交付（2027-01-01 08:30 CST 快照）

> 本节只记**当前执行基线、已交付项与部署对账**；§2/§5 的量化实测仍按 `db87af0a` 冻结，不随本节移动。基线/发布纪律：每次部署必须从 `origin/rust-rewrite` 干净 tip 构建（`deploy-hub.sh`/`deploy-runner.sh`），台账落 `/opt/berry-rust/deploys.log`；hub/runner/web 版本不一致必须在此显式标红，不得口头视为同步。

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

## 1. 近三天实战复盘（12-29 ~ 01-01 · 415 次提交）→ 8 大真实弯路与 10 条「永不再犯」2.2 铁律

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

### 1.2 消化为 Berry 2.2 的 10 条「永不再犯」工程与架构铁律（全焊机械门禁）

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

## 3. Berry 2.2 九大架构支柱（P1–P9）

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

### P10 · 统一文件中转与下载交付平面（File Relay & Delivery · Owner 2027-01-01 新增）

- **详设文档**：`rust/docs/plans/berry-2.2-file-relay-and-delivery.md`（迁移 `0044_file_relay_and_delivery.sql`、API/事件/CLI 契约与三阶段验收清单）。
- **目标设计**：
  1. **全链流式传输 + 短效下载票据**：拆分现 1,449 行 `berry-hub/src/files.rs` 为子模块目录 `files/`（满足 A3 ≤ 1,500 LOC）；`GET /api/v1/files/{id}/content` 彻底改真流式（`ReaderStream` + HTTP 206 `Range` 断点续传，消灭 `tokio::fs::read` 整文件 OOM 风险）；新增 `POST /api/v1/files/{id}/download-ticket`（120s 短效单文件票据，供浏览器/手机原生下载零 `?token=` 泄露）；Runner 侧同步将 `attachments.rs` 升级为流式写盘 + SHA-256 校验 + 空闲超时。
  2. **Agent → 人原生文件交付（`send_file` + `artifact.file`）**：新增 `BerryEventPayload::ArtifactFile` 与 `RenderItem::FileCard`；Runner 提供 `local/send_file`（`berry send-file`，强过 `sensitive_paths` 防外泄围栏 + 流式分块上传），在 Web/iOS/Android 对话流渲染原生文件卡片（一键下载/预览/系统分享/永久保留钉住）。
  3. **跨 Runtime / 跨机器文件中转**：在 `berry-tools` + `berry` CLI 注册 `file_put` / `file_get` / `file_ls`（4 家 Runtime 通用），并扩展 `ping_peer` / `spawn_peer` 携带 `attachments` 自动投递至目标机器工作区，天然穿透内网/隧道。
  4. **生命周期与容量治理**：`files` 增 `purpose`（`user_upload`/`agent_deliver`/`peer_relay`）、`expires_at`（默认交付 30 天 / 中转 7 天）与 `pinned`，接入 `maintenance/prune` 自动回收与 `BERRY_BLOB_MAX_TOTAL_BYTES` 磁盘硬帽；Phase 3 补齐可撤销限时分享外链 `file_share_links` 与 `trait BlobBackend`（预留 R2/S3）。
- **硬指标**：并发 5 路下载 200 MiB 文件 Hub RSS 增量 `< 30 MiB`；手机端点击文件卡片一键原生下载中文名完整、支持 Range 206；跨机器 `ping_peer` 附件投递与 `berry file put/get` SHA-256 100% 一致；`sensitive_paths` 越权路径 100% 阻断；`0044` 迁移可兼容老 Hub 二进制无损回滚。
- **明确非目标**：不搭建网盘目录树 UI，也不复用无鉴权静态目录（如 `/var/www/hapi-diag/dl-*`）。

---

## 4. 四波段 30 项编号实施路线图（Wave 0 → Wave 3 · 已吸收 3 天复盘护栏）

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

### Wave 3 · 彻底拆旧、移动端切流与棘轮封箱（3–4 周）

| 任务 ID | 优先级 | 标题 | 依赖 | 机械退出门禁 |
|---|---|---|---|---|
| `2.2-W3-01` | P0 | 4 家 Adapter 注入 `berry` CLI 引导并物理删除 4,616 LOC 旧 MCP 胶水与明文 `SESSION_TOKEN` | `W2-01`, `W2-02`, `W2-06` | `berry-runner/src` 中 `BERRY_SESSION_TOKEN` = 0 命中；4 端全工具 E2E 绿 |
| `2.2-W3-02` | P0 | Web Strangler Stage 4：物理删 `core-bridge` 与 23.7K LOC TS 影子状态，收敛目录边界（`web/src/core/ ≤ 2K LOC`、全站非 UI `web/src/{core,api,hooks,lib,store} ≤ 8K LOC`）+ 拆 `SessionChat` | `W1-07`, `W2-03` | `core-bridge` = **0 文件/0 LOC（0 Legacy RouteDef）**；旧 TS 影子状态 = **0 LOC**；`web/src/core/ ≤ 2K` 且全站非 UI `≤ 8K`；`index-*.js ≤ 350 KB`、`SessionChat ≤ 350 KB`；全部 Web 测试绿 |
| `2.2-W3-03` | P0 | 抽取无 TS `contracts/` 并完成 Android / iOS 极薄壳换核（**冻结并待删 `android/.../data/compat/` 过渡壳**，直消费 `W1-07` Rust Presenter） | `W1-07`, `W2-04`, `W2-05` | Android JVM + iOS XCTest 全绿；`android/.../data/compat/` 物理删除；Android 非 UI `≤ 10K`、iOS `≤ 6K`；双端真机 E2E 绿 |
| `2.2-W3-04` | P0 | 按「冻结基线 → 全仓 0 引用 → 物理删除」严格串行退役 `shared/`、`android-next/`、`ios-next/`（及已断链的 `desktop/macos/` 若决定退役，否则纳入 `W0-09`/`W0-10` 修复并加 `macos-14` CI），达成 0 遗留旧栈 TS | `W3-02`, `W3-03`, `W0-08` | 先过 0 引用扫描再删目录；`shared/`、`*-next/` 归零；`desktop/macos/` 无断链悬空；根 `workspaces` 仅余 `web`/`website`/`docs`；全 CI 与规则自测 100% 绿 |
| `2.2-W3-05` | P1 | A3 巨石全面清零（拆 Hub/Store **7 个**含新超标 `berry-hub/src/config.rs` 1,511 LOC + Runner 顶部大文件）与 `rescue.sh` 实机演练 | `W1-03`, `W1-04`, `W3-01` | 全仓 Rust 生产文件 **0 个 > 1,500 LOC**、Web 逻辑/UI 文件 **0 个 > 800 LOC**；OOB 救援演练留账 |
| `2.2-W3-06` | P2 | Berry 2.2 全链路混沌验收（断网/杀进程/密钥轮换/DR 演练/压测）与 2.2 封版 | 全部前置 | SLA 连续 72h 绿、混沌套件 100% 绿、2.2 量化总表 20/20 达标 |

---

### 4.1 进度台账（append-only · 2027-01-01 08:30 CST 快照）

> 任务定义（上表）不改；交付进度只追加到本台账，每条须有提交号与剩余出门口禁。未列出的任务 = 尚未开工。已完成项搬入 §0.1，不再占 2.2 任务号。

| 任务 | 状态 | 已交付提交 | 剩余出门口禁 |
|---|---|---|---|
| `2.2-W0-01` | 部分 | `7626d0ea` 冷却改为送达成功后消费；`31acd367`/`08b0b0be` outbox claim 逐行主键 `FOR UPDATE SKIP LOCKED`（修正 LIMIT 锁定全表饿死并发）；`88677575` `agent.notify` 与 `turn.stalled` 走 durable Outbox；`08b0b0be` 直接 Notice outbox 与 `append_events` 同事务、sink 5xx 归 `Failed`/全 refused 记失败、500→200 与 held 租约恢复故障注入 E2E | 其余 P0 告警（permission/question/turn.failed/turn.ended）入 Outbox 并删除 256 槽 mpsc；`/metrics` 列名实查 |
| `2.2-W0-03` | 部分 | `6b03fc77` `RunnerRelayOpenParams` 携带 `chunkCount+bodySha256`，Runner 校验缺片/哈希不符回 `relay_chunks_incomplete`（Hub 映射 502）；chunk 序列化失败不再静默跳过；Runner `req_chunks` 30s TTL、64 MiB 全局限额、断连清空；Runner WS writer 控制帧 `out_rx` 先于中继 `relay_rx`；7 MiB 分片 E2E 断言 502 与完整性字段；`67a2fd41`/`7843aba4` `hub.ping`→`hub.pong` RTT 信息指标 + Hub 侧控制帧发送等待直方图 `berry_hub_runner_ping_send_wait_seconds`；`hub-sla` 对发送等待 p95≤50ms 门禁 + 集成测试 | 满载中继压力下实测 p99 留账（指标与门禁已上线）；独立 `/ws/v1/runner-relay` 归 W1-04 |
| `2.2-W0-04` | 部分 | `02650706` `OnFailure=berry-rust-alert-unit@%n` 精准 unit 失败告警 + `restore-drill --hub-bin` | AWS `47.130.2.49` `age` 加密 `rsync` 异地备份与滚动保留；`selftest.sh` 加密同步断言；周度演练 `/health 200` 留账 |
| `2.2-W0-10` | 部分（主链已通） | 本批交付：根 `VERSION` + `check-version-sync.sh`；`berry-protocol::version` 纯结构（禁 `build.rs` 0 缓存失效）；`berry-hub`/`berry-runner`/`berry-cli` 叶产物 `build.rs` 注入 `BuildStamp`；`/health`（保 `"build"`）+ `GET /api/v1/version`；`runner.hello` 上报 `runtimeBuild`；`berry version` JSON；Web `__WEB_BUILD__` + `dist/version.json` + About 页展示；nginx `/version.json`/`index.html`/`sw.js` `no-store`；`build-release.sh`/`deploy-web.sh` 自动注入 `BERRY_BUILD_*` | 机器列表展示每台 `runtimeBuild` 详情、`shellUpdate.ts` 接入 `/version.json` 探针触发 `swRegistration.update()`、`web-swap.sh` 验 `/version.json` 200/`no-store`、移动端 `BuildConfig`/`xcconfig` 接线 |
| `2.2-W1-06` | 完成 | `80663165` 指标驱动 SLA（p95/必需族/构建匹配）；`cde5056f` HTTP route latency 直方图；`7d571ded` ingest lag + append tx 直方图；`f683e98d` relay call/first-byte 直方图；`45c9f2cb` route 直方图 128 系列上限与标签归一测试；`e39e3735` hub→runner RPC latency 直方图（有界方法/结局标签）；`--metrics-file` 离线 SLA 注入（高延迟夹具退出 1）；`8dc58e6a` `BERRY_LOG_FORMAT=json` NDJSON 日志开关（current span 字段）；`f5523ca8` SQL 查询延迟直方图 `berry_hub_sql_query_duration_seconds{query=...}`（静态有界标签 + RAII QueryTimer）；`b85339b7`/`0debe059` OTLP/HTTP JSON 日志导出（`BERRY_OTLP_LOGS_URL`，有界队列 1024 + 2s/200 条批，本地 collector 投递测试通过） | 无（OTLP 采集端接入按部署环境设置 URL 即启用） |
| `2.2-W2-04` | 部分 | `473512b9` 原生推送平面：FCM v1 / APNs / relay / `berry-push-v1` E2E + `0043_native_push.sql`（含 `push_key`） | FCM 经海外 Runner 中继真机 E2E 与生产推送收据 |
| `2.2-W2-05` | 部分 | `21402a2c` 恢复 `berry-client-uniffi` 并对齐 core（含 `SqliteStorage`、PTY 等）；`1877168b` Android `:core:uniffi` 绑定；`aed743b9` slice 1 | 移回 `default-members`、清零 `lib.rs` 中 `block_on`/`thread::park`、接 `W1-07` 强类型 `TimelinePatch`、`macos-14` XCFramework CI 与杀进程恢复测试 |
| `2.2-W3-03` | 部分（**compat 已冻结**） | `1877168b`/`aed743b9`/`e5174eaf`/`33e80ef2`；`250f52a9`（`CoreHubStream.kt`）与 `abd8370e`（`CompatSessionRoutes.kt` 等 5,953 LOC）**按红队 FIX-02 立即冻结，禁止继续扩写兼容壳，待 `W1-07` 后直切 Rust Presenter 并物理删除** | 冻结 `android/.../data/compat/`；待 `W1-07` 落地后 Android/iOS 直消费 6 大 Presenter + 物理删 compat + `contracts/` 抽离 |
| `2.2-W3-05` | 部分 | `0c3032b8` `rescue.sh` 接 Rust `berry-runner`/nginx（见 §0.1） | OOB 真机救援演练留账；A3 巨石清零（现 **7 个** Hub/Store 文件 >1,500 行，含 `berry-hub/src/config.rs` 1,511 LOC） |

### 4.2 混版本双读与零停机回滚兼容窗矩阵（红队 FIX-10 硬门禁）

> `hub-rollback.sh` 只回滚二进制不回滚 MySQL 数据，且常存在滞后 Runner 混跑窗口。凡涉及落库格式、鉴权协议、OTA 包格式或独立 WS 的任务，一律严格遵守**两步发版**（先双读上线晋升 `last-good` 稳跑，再切写开关）：

| 任务 | 阶段 A（双读 / 双轨兼容窗 · 默认写旧） | 切阶段 B 前置门禁 | 阶段 B（切写新格式 / 关旧轨）与无损回滚 |
|---|---|---|---|
| **`2.2-W0-02`**（鉴权） | 先迁 `hub-smoke`/`load-smoke`/`terminal.ts`；`BERRY_ALLOW_QUERY_TOKEN=warn` + `BERRY_RUNNER_AUTH_MODE=dual` | `/metrics` `?token=` 连续 24h 为 0；主机 A/B 100% 完成 `auth enroll` | 切 `deny` + `per_machine`；异常改 env 回 `warn`/`dual` 重启即无损回滚 |
| **`2.2-W1-03`**（零复制） | 全 8 读路径上线 `LineageResolver`，默认 `BERRY_ZERO_COPY_FORK=0`（仍写物理前缀） | `hub-swap` 晋升 `last-good` 且零复制读回放测试 100% 绿 | 切 `=1` 停写物理复制（老二进制不会再被回滚到无 `LineageResolver` 版本） |
| **`2.2-W1-04`**（密钥环 + Relay WS） | `KeyCipher::open` 双格式解密（旧裸密文 + `v1||kid` AAD），默认 `BERRY_KEYRING_WRITE_V1=0`；`/ws/v1/runner-relay` 按 `separateRelayWs` 能力自动回落 | `last-good` 稳跑 48h；全网在线 Runner 均声明 `separateRelayWs` | 切 `=1` 并调 `/keys/rotate`；未升 Runner 自动回落 `/ws/v1/runner` 不断服 |
| **`2.2-W2-02`**（协同 OTA） | `runner.hello` 上报 `otaFormats:["raw","tar.zst"]` 与 `otaPubkeys`；先走 `raw` 轨道推 Stepping-Stone Runner | 全网活跃 Runner 均声明支持 `tar.zst` 与新公钥 | 发布 `tar.zst` 双二进制包 + 开默认 `BERRY_OTA_REQUIRE_SIGNATURE=1` + 原子双回滚 |

## 5. Berry 2.1（实测）→ Berry 2.2（硬目标）量化总表（20 项硬指标）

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

---

## 6. Owner 拍板定稿（9 / 9 全部已确认生效）

> 全部 **9 项** Owner 拍板均已正式确认并即刻生效（#1–#5 于 2026-12-31 逐项确认；#6–#9 于 2027-01-01 确认生效），作为全部 2.2 Wave 0–3 实施与验收的唯一约束口径。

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

---

## 7. 范围外、延后与不做清单（2027-01-01 复核）

| 项 | 处置 | 说明 / 再入条件 |
|---|---|---|
| **移动端整体**：`W2-04` 原生推送、`W2-05` UniFFI 对齐、`W3-03` 数据层换核、`W3-04` `shared/`+`*-next/` 退役 | **纳入 2.2 必达（Owner 2027-01-01 解除冻结）** | 依据 #7「彻底全面转 Rust、旧的全淘汰」：Android/iOS 数据层与内核全部经 UniFFI 迁到 Rust，原生推送落地，`shared/`、`android-next/`、`ios-next/` 物理删除；仅保留无业务逻辑的 Compose/SwiftUI 呈现 UI。§4 原 P0 门禁恢复生效。 |
| Post-2.1 三项：输入翻译、`teamState`、`agy` 专属 | **Post-2.2 / 明确非目标** | 低价值；`teamState` 若确认无人使用，连 `TeamPanel` 一并删除。 |
| `source_seq` 唯一/去重约束 | **不做（改文档删声明）** | 幂等已由 `event_id` 保证；加唯一约束会挡 runner 重启后 `source_seq` 复用。删除 2.0 总账里的「未做」声明（本批已订正）。 |
| `session_state.tools` 旧列 | **不专项；下次迁移顺手 DROP** | 0042 已清空数据（约 33 MB）；列保留是为了可回滚，不单开任务。 |
| 60s/900s 等运维细节、历史 2.0 回执 | 归各自 SOP/台账 | 不再在 2.2 计划里重复记账。 |
