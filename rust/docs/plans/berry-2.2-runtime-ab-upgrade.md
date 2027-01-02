# Berry 2.2 Berry Bot Runtime A/B 槽位与双活排水零停机升级架构（P12 / `2.2-W2-08`）

> **文档定位**：由 `berry-2.2-architecture.md` §9 拆分独立（2027-01-01 计划重整），为 P12 / `2.2-W2-08` 的正式设计规范；与 `berry-2.2-ledger.md`、`berry-2.2-web-layout-zcode.md` 并列，不再堆进总纲。
> **排期落点（2027-01-01 计划重整）**：
> - **Phase 1（磁盘 A/B 双槽 + `berry-shim` + `slot-state.json` 健康确认窗自动回滚）直接并入 `2.2-W2-02`（Berry 2.2）一次性落地**，不再先做单槽原地双换装再被推翻；
> - **Phase 2/3（双代际双活排水 Cutover）保留 `2.2-W2-08` 编号，排入 Berry 2.3**。

---

### 9.1 问题根源与核心架构边界

- **现网痛点（见 `berry-2.2-ledger.md` §1 与 `rust/crates/berry-runner/src/upgrade.rs`）**：
  1. **永远等不到全机空闲**：单进程原地替换必须等整台机器所有会话静默 ≥ 1.5s（`QUIET_HOLD`）才能 `rename` 覆盖并自杀等 OS 守护重拉；只要有 1 个长回合或常驻 bot，节点就无限期卡在 `staged` 无法升级（如主机 A 长期滞后）。
  2. **离线黑窗与腰斩风险**：强切会中断在途回合；重启期间若新构建启动报错或握手失败，节点出现离线黑窗，直到连续崩溃 3 次才被动回滚 `.prev`。
  3. **多二进制版本撕裂**（已由 `2.2-W0-12` 消除）：统一单二进制 `berry-bot` 后同一槽位只有一个可执行文件，Runtime、CLI、hub、import 永远同提交同版本；旧 `berry-runner` + `berry` 双包不再接受。
- **核心设计边界（严格区分“切流”与“迁移”）**：
  - **做**：**磁盘 A/B 双槽隔离** + **不可变引导壳 `berry-shim`** + **A/B 进程短时双活 + Hub 原子切流 + A 优雅排水退场 + 健康确认窗自动回滚**。
  - **明确不做**：**绝不强做「把 A 进程中正在运行的 AI 子进程（Claude/Codex/DSH/Pi）热迁移进 B 进程」**。活子进程与父进程绑定匿名 stdin/stdout 管道、PTY fd、`BERRY_TOOL_SOCK`、进程组 PGID 及内存流式状态机，跨进程强行接管（CRIU / `SCM_RIGHTS`）极易丢帧且违背简单可靠原则。
- **四类会话/资源的零中断处置矩阵**：

| 类别 | 切流瞬间（Cutover）行为 | 用户体感与状态真相 |
|---|---|---|
| **新会话 / 新 Prompt / 模型中继 / 控制 RPC / 文件工具** | Hub 将 `(machine_id)` 的 `active_runner` 原子切到 **B**，新请求 **0ms 直接路由至 B** | 零黑窗，升级完成即享新版本 |
| **温态空闲会话（Warm Idle，无在途 turn）** | A 收到 `draining` 指令后主动释放空闲子进程；会话真相与上游原生 `session_id` 已持久化在 Hub DB | 用户下一次发消息时 Hub 直接派给 B，由 B 按原生 `session_id` 惰性 `--resume`/`session/load` 拉起（零迁移成本、秒级无缝切代） |
| **在途忙回合（Busy Turn，含审批/提问等待中）** | **留在 A 进程继续跑完本轮**，事件流与回执经 Hub `draining` 通道照常落库；**对该 turn 的 `approve/answer/cancel/steer/plan_response` 下行控制帧必须按 `(session_id, turn_id)` 亲和路由回 A**（见 §9.4 契约 1） | 正在执行的任务 0 中断、0 丢事件；本轮结束且 A 名下活跃 turn 归零后 A 自动退出 |
| **PTY 终端（Web/Mobile Terminal）** | **不计入 A 的排水阻塞计数**；Cutover 时 Hub 向终端发 `terminal.exit(reason="runtime_upgraded")`，前端按 `reattachKey` 自动重建到 B（见 §9.4 契约 6） | 终端有明确的一次性重连提示并自动恢复，绝不拖死 A 的排水退场 |

---

### 9.2 磁盘 A/B 槽位规范与不可变引导壳 `berry-shim`

```text
~/.berry/
├── auth.json                   # 数据根 = ~/.berry（单机默认）；旧 ~/.berry-runner 仅兼容读取
├── sessions/                   # 可写会话状态（A/B 双活时代按 run/gen-N 隔离/中心化单写者）
├── bin/
│   └── berry-shim              # 极薄不可变引导器（不可变壳，零业务逻辑；launchd/systemd 终身只守护它）
└── runtime/
    ├── slots/
    │   ├── slot-a/
    │   │   ├── berry-bot       # 本槽唯一可执行文件（Runtime + CLI + hub + import 合一）
    │   │   ├── berry -> berry-bot   # 兼容符号链接（argv0 alias 进入 CLI；不是独立二进制）
    │   │   └── manifest.json   # { buildStamp, sha256, version, installedAt }
    │   └── slot-b/
    │       ├── berry-bot
    │       ├── berry -> berry-bot
    │       └── manifest.json
    ├── current -> slots/slot-a # 原子 rename 切换的符号链接（供外部脚本与 PATH 上 `berry` 入口寻址）
    ├── slot-state.json         # 唯一槽位状态真相（0600，tmp + fsync + rename 原子写）
    ├── shared/                 # 跨槽共享只读域（machine_id、per-machine 凭据、config）
    └── run/
        ├── gen-41/             # A 进程专属运行目录：spool/、tool.sock、gateway.port、pid.lock、
        │                       # permission-rules.json、sessions/*.json（可写状态按代际隔离，杜绝 Lost Update）
        └── gen-42/             # B 进程专属运行目录：物理隔离，杜绝双活期间任何文件/端口互踩
```

- **Windows 路径布局（`2.2-W2-06` 已落地切片）**：
  - 数据根 `%LOCALAPPDATA%\Berry`（回退 `%APPDATA%\Berry` → `%USERPROFILE%\.berry`；explicit `BERRY_RUNTIME_ROOT` / `BERRY_RUNTIME_STATE_DIR` / `BERRY_RUNNER_STATE_DIR` 优先），runtime 根 `<state_dir>\runtime`；
  - 槽内可执行文件为 `berry-bot.exe` + `berry.exe`（同卷硬链接，失败回退副本；argv0 别名大小写不敏感剥离 `.exe`），`manifest.json` 记录 sha256/version/buildLabel；
  - `current` 在 NTFS 上用原子替换的指针文件（内容 `slots/slot-a` 或 `slots/slot-b`；外部 PATH 工具需要时可另建同目标目录 junction），真相源仍是 `slot-state.json`；
  - shim 控制端点 = 命名管道 `\\.\pipe\berry-shim-<fnv64(runtime_root)>`（Unix 为 `<runtime_root>/shim.sock`，长路径回退 `/tmp/berry-shim-<hash>.sock`），经 `BERRY_RUNTIME_SHIM_SOCK` 注入子进程；
  - 运行中 `.exe` 锁：A/B 只写非活跃槽（`slots/slot-b\berry-bot.exe`）天然零覆盖；非 A/B 单槽原地路径先 `rename-aside`（运行中 `.exe` 允许改名 `*.old-<stamp>`）再把新构建重命名到位，仍失败则写入 `runtime\pending-replace\*.replace` 延迟标记，下次启动先 drain 再重启，Windows 上额外回退 `MoveFileExW(..., MOVEFILE_DELAY_UNTIL_REBOOT)`；
  - 验签：Ed25519 `X-Berry-Ota-Manifest` + sha256 始终校验；Windows PE 另按 `BERRY_WINDOWS_AUTHENTICODE=off|warn|require`（默认 `warn`）用 PowerShell `Get-AuthenticodeSignature` 校验 Authenticode，`require` 时未签名/无效一律拒装；macOS 的稳定 `codesign` requirement 只在 macOS 调用（`verify_platform_codesign`）；
  - 服务/自启：`deploy/windows/install-runtime-ab.ps1` 种子 `slot-a` 并可选 `sc.exe create BerryBotRuntime` 注册 Windows Service（`berry-shim.exe run --root <runtime>`，失败重启 3s、`runtime.env` 载入服务注册表 `Environment`）；无管理员权限时用启动文件夹/Task Scheduler 调 `run-runtime.ps1`；`sign-windows.ps1` 负责 Authenticode 签名/跳过策略，说明见 `deploy/windows/README.md`。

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
| `Idle` | 仅 `activeSlot`（A）在线且 `confirmed=true` | 接受升级指令 `runtime.upgrade`（旧 `runner.upgrade` 迁移期双别名） | 收到合法升级包 → `Staging` | — |
| `Staging` | 目标版本 ≠ 当前版本且获取单飞锁 | 下载 `tar.zst`（HTTP 206）→ 校验 Ed25519 + SHA-256 → 解压写入非活跃槽 B（先清空临时目录再原子 rename 进 `slot-b/`） | 校验与落盘成功 → `CandidateBooting` | 下载/签名/校验任一失败 → 清理临时文件、回 `Idle`（A 零受影响） |
| `CandidateBooting` | `slot-b/` 完整就绪 | `berry-shim` 以 `--slot b --generation N+1 --candidate` 拉起 B；B 完成本地自检、启动独立代际小网关、连上 Hub 发 `runner.hello(role="candidate", generation=N+1)`、**并同步完成首轮 `hub.gateway.configure` 路由+密钥下发并回 ACK** | Hub 校验版本/能力/健康/首轮网关配置 ACK 全通过并下发 `hub.cutover` → `CutoverConfirming` | B 超过启动预算（默认 20s）未就绪或非零退出 → 终止 B、清理 `run/gen-(N+1)`、回 `Idle`（A 全程在线） |
| `CutoverConfirming` | Hub 已将 `active_runner` 切至 B、A 切至 `draining` | 原子更新 `current -> slot-b`；A 释放全部温态空闲会话与 PTY（走 `runtime_upgraded` 重连）、继续跑完手中忙回合；B 进入健康确认窗（默认 30s，需持续维持 Hub 心跳与 0 崩溃） | B 稳定度过确认窗 → 写 `confirmed=true, lastGoodSlot="b"` → `Draining`（若 A 已空则直达 `Idle`） | B 在确认窗内崩溃 ≥ 2 次或连续失联 → `berry-shim` 自动翻回 `lastGoodSlot`、通知 Hub 切回 A（或重启 A）→ `RolledBack → Idle` |
| `Draining` | B 已确认接管全部新流量，A 仍有在途忙回合 | A 只允许上报既有 `turn_id` 的事件/回执（含对其下行控制帧的应答），拒绝任何新会话/新 prompt 派发；A 周期检查在途任务与未 flush spool | A 活跃 turn 归 0 且 spool 清空 → A 优雅退出、清理 `run/gen-N` → `Idle` | A 超过最大排水告警阈值（默认 30m）→ 发 P1 运维告警（绝不静默强杀用户长任务；支持 owner 手动强制终止） |

---

### 9.4 Hub ↔ Runner 双代际协议与并发隔离契约（6 大分布式硬契约）

1. **Hub `ws_runner` 双代际连接表 + 持久化 `active_generation` + 在途回合亲和路由**：
   - 现有 `berry-hub/src/ws_runner.rs` 按单一 `machine_id` 存一条连接，新连接直接挤掉旧连接；升级改为按 `machine_id` 维护：
     - `active: RunnerConn`（唯一接收所有新会话、新 prompt、模型中继、MCP/文件 RPC）；
     - `candidate: Option<RunnerConn>`（仅允许 `hello`/`heartbeat`/自检/首轮 `gateway.configure` ACK，不接收业务派发，直到 Hub 原子执行 `cutover`）；
     - `draining: Vec<RunnerConn>`（上限 2，仅接收其名下已登记 `turn_id` 的上行事件、工具回调与回执；断连或空转即回收）。
   - `runtime.hello` 携带 `slot: "a" | "b"`、`generation: u64`、`role: "active" | "candidate" | "draining"`；`machines` 表**持久化 `active_generation`**（DB 为真源）。**Hub 重启后**：`role="draining" && generation < active_generation` 的连接允许重新挂回 `draining` 槽继续上送既有 `turn_id` 事件与未刷 `spool`（绝不参与 `active` 抢占），彻底消除“B 先重连后 A 被栅栏拒掉导致在途事件永久丢失”的裂脑。
   - **下行控制帧亲和路由（必解死锁）**：现网 `respond_permission`/`respond_question`/`plan_response`/`cancel`/`steer` 全按 `runners.get(machine_id)` 路由；切流后发给 B 会导致 A 的审批回合永久死锁或失控回合停不掉。Hub 必须按 **`(session_id, turn_id) → runner_conn_id`** 记录在途回合归属：仅“新会话 / 新 prompt”走 `active`；对既有活跃 turn 的 `approve / answer / cancel / steer / plan_response` 必须精准路由回其 `draining` owner。
2. **`process.rs::reap_orphans` 保护存活 `draining` 槽位子进程**：
   - `<state_dir>/children/<pid>.json` 扩展记录 `owner_generation` 与 `owner_slot`（保留现有 `owner_pid` 与启动时间戳 `lstart`）。
   - B 启动执行 `reap_orphans` 时，**凡 `owner_pid` 仍存活且其 `owner_generation` 属于本机合法 `draining` 槽位，一律跳过不杀**；仅清理已死亡 owner 遗留的真孤儿，杜绝 B 刚起就把 A 正在跑的 Claude/Codex/DSH 任务屠杀。
3. **本机互斥端口与可写运行时文件按代际物理隔离（根治 `AddrInUse` 与 Lost Update）**：
   - **随行模型网关（P10）**：A 与 B 双活期间**不得竞争单一写死端口 `127.0.0.1:18790`**。网关绑定改为按代际动态分配的回环 HTTP 端口（`BERRY_RUNTIME_MODEL_GATEWAY_BIND=127.0.0.1:0` 得到 `gateway.port`，经子进程环境变量 `BERRY_RUNTIME_MODEL_GATEWAY_URL` 注入本代 Agent 子进程——**不用 UDS**，因为 Claude/Codex/DSH 原生 HTTP 客户端不认 `unix://`）。A 名下子进程始终打 A 的端口、B 名下子进程始终打 B 的端口，零 `AddrInUse` 冲突。
   - **`BERRY_TOOL_SOCK` / `spool` / PID 锁 / 可写状态**：全部落入 `<runtime_root>/run/gen-<N>/`（默认 `~/.berry/runtime/run/gen-<N>/`）；现网 `permission-rules.json`、`sessions/*.json`、`auth.json` 等可写状态不得 A/B 共享整文件覆盖（典型 Lost Update），改按代际独立或走 merge-on-write/中心化单写者；A 退出时自行回收 `gen-N` 目录；`shared/` 下凭据与配置对运行槽只读。
   - **凭据轮换宽限**：若 `W0-02` 支持 per-machine 凭据轮换/吊销，轮换期间必须给排水期老连接保留 `current + previous` 双有效宽限窗，避免 A 重连即 401 中断在途回合。
4. **`berry` CLI 与外部工具寻址一致性**：
   - 用户 PATH 上的 `berry` 指向 `~/.berry/runtime/current/berry`（槽内相对 symlink → `berry-bot`，经 `current` 原子 symlink）；同时由 `berry-bot runtime` 拉起的 Agent 子进程显式注入 `PATH=<本槽目录>:$PATH` 与 `BERRY_RUNTIME_SLOT`/`BERRY_RUNTIME_GEN`，保证 A 名下正在排水跑完的老回合依然调用 **A 槽配套的 `berry-bot` CLI**，B 名下新回合调用 **B 槽配套的 `berry-bot` CLI**，彻底消除跨代际 CLI/Runtime 协议错配。
5. **P10 × P12 网关就绪与热更新广播**：
   - `CandidateBooting` 的就绪门禁必须包含 **B 同步完成首轮 `hub.gateway.configure` 路由+密钥下发并回 ACK**，杜绝切流后头几秒 B 内存路由为空导致新回合与跨机中继全 404/503 的“空路由黑窗”。
   - 排水期间 owner 修改/轮换/吊销渠道密钥时，Hub 的 `gateway_dispatch` 必须同时推送给该机器 `active` **与全部 `draining`** 连接，避免 A 继续持已吊销密钥或打死旧密钥。
6. **PTY 终端交接 + 原生 transcript 落盘栅栏 + 跨平台 OS 权限约束**：
   - **PTY 终端**：不计入 A 的排水阻塞计数；Cutover 时 Hub 向该机器的终端会话发 `terminal.exit(reason="runtime_upgraded")`，Web/移动端终端按既有 `reattachKey` 语义自动向 B 重建（带一次明确提示），不拖死 A 退场也不留下孤 PPTY。
   - **原生 transcript 栅栏**：A 在发 `turn.ended` 前必须同步 flush `native_session_id` 并确认 Agent 子进程已把原生 transcript（Claude/Codex JSONL、DSH `session.v4.jsonl.zstd`）落盘且释放文件锁；Hub 收到 `turn.ended` 后若该会话马上派下一轮给 B（排队/scheduled/bot），必须先经此确认，避免 B 立刻 `--resume` 读到半截文件或分叉孤儿会话。
   - **macOS**：不同槽位路径（`slot-a` vs `slot-b`）若用临时 ad-hoc 签名，系统会视为新应用触发 TCC「文稿/完全磁盘访问」授权弹窗导致后台卡死。必须保证两槽二进制使用**同一固定证书与统一 signing identifier `berry-bot`**（`sign-macos.sh`，requirement = `identifier "berry-bot" and certificate leaf/TeamID`，绝不 ad-hoc cdhash），确保跨更新、切槽 **0 TCC 弹窗**。
  - **Windows（`2.2-W2-06`）**：Windows 禁止覆盖运行中的 `.exe`，而 A/B 双槽天然写入非活跃槽目录（`slot-a` ↔ `slot-b`）+ `current` 指针文件切换，**反而天然消灭了 Windows 覆盖运行中二进制的锁文件难题**；shim 控制通道改为 `\\.\pipe\berry-shim-<fnv64(root)>`，工具传输命名管道按 `\\.\pipe\berry-tool-gen-<N>-<tag>` 隔离且与 Unix socket 同 JSON-line 协议（`BERRY_TOOL_SOCK` 携带端点，`berry` CLI 经命名管道连接）；适配器子进程各挂 Job Object（`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`）整树强杀，孤儿回收用 `GetProcessTimes` 创建时间标记；`host_health` 采 CPU/RAM/磁盘/uptime/估算 load1；`permission_denied` 携带 `path/osCode/guidance/requiresElevation` UAC 引导字段。非 A/B 原地升级沿用同一平台模块的 rename-aside + `pending-replace` 延迟替换与 Authenticode 策略（`BERRY_WINDOWS_AUTHENTICODE`）。

---

### 9.5 三期实施拆解（合并进 2.2 / 2.3 / 2.4 发布火车）

| 阶段 | 落点与范围 | 独立可验证出口 |
|---|---|---|
| **Phase 1 · 磁盘 A/B 槽位 + `berry-shim` 引导器**（并入 `2.2-W2-02`，**Berry 2.2**） | 落地 `slots/{slot-a,slot-b}` + `current` + `slot-state.json`；新增独立薄 crate `berry-shim`（≤ 300 LOC，零业务依赖）；`upgrade.rs`/OTA 解包单二进制 `tar.zst`（仅 `berry-bot`）写非活跃槽，每槽只放一个 `berry-bot` + `berry` 兼容 symlink；实现 `confirmed` 健康窗与启动崩溃自动翻回 `lastGoodSlot`；更新 `install.sh`/launchd/systemd 模板指向 `berry-shim`；Ed25519 双钥 + HTTP 206 + Hub 每机升级锁一并到位。 | 单机故障演练：注入启动即 `exit(1)` 的坏 B 构建，3 秒内自动回滚 `slot-a` 且服务恢复在线；`berry-bot` 单二进制内 Runtime/CLI 永远同版，旧 `berry-runner`+`berry` 双二进制包被拒装。 |
| **Phase 2 · 双活资源隔离 + Hub 双代际路由**（`2.2-W2-08`，**Berry 2.3**） | Hub `ws_runner` 拆 `active` / `candidate` / `draining` 三槽状态表 + `machines.active_generation` 持久化 + `role="draining"` 重连 + 在途控制帧亲和路由；`process.rs::reap_orphans` 尊重存活 `draining` owner；`model_gateway` 动态端口、`BERRY_TOOL_SOCK`、`spool`、可写状态迁入 `run/gen-<N>/`；子进程注入本槽 `PATH` 与网关 URL；PTY `runtime_upgraded` 重连；`turn.ended` transcript flush 栅栏。 | 本地双进程并跑集测：A 与 B 同机同时在线 60s，0 `AddrInUse`、0 文件锁竞争、0 孤儿误杀；Hub 仅向 `active` 派发新会话，同时完整接收 `draining` 上报的流式事件并正确路由审批/取消；Hub 重启后 `draining` 重连不丢事件。 |
| **Phase 3 · 全自动双活排水 Cutover + 混沌验收**（`2.2-W2-08`，**Berry 2.3**） | 打通完整五阶段 FSM（`Idle → Staging → CandidateBooting → CutoverConfirming → Draining → Idle`）；设备页展示双槽状态（当前槽位、`draining` 剩余回合数、升级/回滚回执）；接入 CI 自动化故障注入 E2E 与真实主机灰度演练。 | 6 大混沌场景 100% 绿：① 忙回合期间 OTA 升 B（新任务 ≤2s 进 B、A 跑完自退 0 丢事件）；② 坏 B 签名篡改拒装；③ 坏 B 握手超时/秒崩自动回退 A 零断流；④ 排水期间 Hub 重启/断网重连不反向抢占 `active` 且不丢 A 事件；⑤ 切流瞬间审批/取消下行精准命中 A；⑥ B 首轮 `gateway.configure` 未 ACK 不切流、切流后 0 空路由 503。 |

---

### 9.6 机械验收门禁（DoD · 对齐铁律 L-01 / L-03）

- **零停机门禁**：忙回合期间触发 `runtime.upgrade`（旧 `runner.upgrade` 迁移期双别名），升级全过程设备状态永不掉线（`active: true` 连续无断档），新会话首包在 Cutover 后 `≤ 2s` 由 B 承接，A 名下在途回合 100% 正常完结并自动退出；对 A 在途回合的 `approve/answer/cancel/steer/plan_response` 100% 到达 A。
- **自动回滚门禁**：注入 3 类故障 B 包（非法签名 / 启动即崩溃 / 拒绝握手超时），Hub 与 `berry-shim` 在预算内自动回退，A 进程全程零断流、`slot-state.json` 正确记录回退原因并上报可观测回执。
- **隔离与安全门禁**：`reap_orphans` 单测覆盖存活 `draining` owner 不误杀 + 死亡孤儿必清扫；双活并发测试覆盖动态网关端口、spool、tool-sock、`permission-rules.json` 0 冲突 0 Lost Update；`turn.ended` transcript flush 栅栏测试；PTY 重连测试；Hub 重启后 `draining` 重连与事件补偿测试；macOS 同签名切槽实测 0 TCC 弹窗；`berry-shim` 保持无业务依赖（纳入 `check-architecture.sh` 依赖红线 A1）。

### 9.7 签名 `tar.zst` 单二进制包契约（`9bfe6607`；`2.2-W0-12` 改为仅 `berry-bot`）

- 上传：`POST /api/v1/runner-builds?platform=<platform>&version=<version>&format=tar.zst`，请求体为 archive，`X-Berry-Ota-Manifest` 为 base64({ payload, signature })；`payload` 由发布私钥签名，包含 `version`、archive 的 `sha256`/`size`、`package: "tar.zst"` 与 `files: { "berry-bot": { sha256, size } }`（旧 `berry-runner` + `berry` 双文件清单在 `2.2-W0-12` 后被 Hub 与 Runtime 双层拒收）。
- 下载：`GET /api/v1/runner-builds/{id}/content` 返回 archive bytes 与原样 `X-Berry-Ota-Manifest`，支持 `Range: bytes=<start>-` → 206 `Content-Range`（越界 416），`Accept-Ranges: bytes`；`RunnerUpgradeParams.sha256/size` 是 `berry-bot` 可执行文件身份（用于 current 比较与槽位匹配），`packageSha256/packageSize` 描述下载 archive。
- 安装：`berry-bot runtime` 仅在内置公钥验签成功、archive hash/size 匹配、清单内 `berry-bot` 匹配 sha256+size、解包无危险条目且 macOS 固定证书 requirement 校验通过时才调用 `ab::install_candidate` 原子换入非活跃槽（并建 `berry -> berry-bot` 兼容 symlink）；`RunnerCapabilities.otaTarZstd` 只有 A/B 模式开启才为 true，Hub 对不支持该能力的机器拒发 tar.zst 构建。`sessions/*.json`/`auth.json` 跨代共享与原生 transcript 实际落盘仍需在后续混沌验收中确认。
- 动态端口映射（`518045f7`）：Hub 面向 runtime 的 relay/固定路由仍可用契约地址 `127.0.0.1:18790`；Runtime 在 `model_launch`（Claude/DSH 配置与 own/fixed routes）与 `relay_calls` 中把回环 18790 目标重写到本代实际 `local_gateway_base()`，保留 path/query，外部地址不重写；Hub 重启后 active B 重连不会清掉 live draining 连接名下的在途 turn 亲和。
