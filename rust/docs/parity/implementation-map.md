# Parity 打捞件的 2.1 架构落法（Architecture Implementation Map）

> - **日期**：2026-12-31 · **快照**：`3e08e5df`（`rust-rewrite`；Rust 现状核对在 `262af62f`，其后仅一条 web 设置页提交）
> - **配套**：[`berry-2.1-parity-addendum.md`](../plans/berry-2.1-parity-addendum.md)（93 项去向）· [`berry-2.1-w0-06-salvage-ledger.md`](../plans/berry-2.1-w0-06-salvage-ledger.md)（打捞台账）· [`../architecture-constitution.md`](../architecture-constitution.md)（G1–G12）· [`berry-2.1-architecture.md`](../plans/berry-2.1-architecture.md)（P1–P7 / Wave 0–3）
> - **用途**：W0-06 打捞回来的每份旧契约、以及它们对应的 Rust 缺口，**落在 2.1 哪一层、哪个 crate、哪条任务、守哪条准则、绝不能用哪种捷径**。动手前先对这张表；所有实现都在 2.1 的（新）层里做，**不向旧 `core-bridge` / 旧 SSE 名 / 旧 MCP 胶水 / 旧 TS 补丁**。

---

## 0. 总红线（对一切 Parity 项都成立）

| # | 红线 | 依据 |
|---|---|---|
| R1 | **只在 2.1 的目标架构里落**：原生 v1 Web（`web/src/protocol-v1` + `/api/v1` + `/ws/v1` + `BerryClientWasm`）、Rust 各 crate、CLI-First（`berry-tools`/`berry` CLI/ToolTransport）、`berry-plugin`。**禁止**新增/修补 `web/src/core-bridge` 旧路由、旧 SSE 事件名、旧 `/api/*`、Socket.IO、旧 `shared/src` 逻辑（`shared/` 仅按 W2-04 抽 `contracts/` 后退役） | `berry-2.1-architecture.md` §4、P6；`AGENTS.md` §1 |
| R2 | **不制造第二套状态源**：每个事实唯一写入方（事件日志 / 控制面表 / 目录缓存是派生）；前端不复制能力分类、不靠年龄或定时器猜状态 | G1、G2、G3、G10 |
| R3 | **能力必须是诚实的**：能力位/开关必须由真实执行点支撑；不提供空的 `{ok:true}` no-op 路由或撒谎的 capability；不支持的场景显式报 typed 错误/显示降级 | G2、G6；addendum §2「0 静默 no-op」 |
| R4 | **协议只做加法**：新字段/新变体 `Option` + 默认值 + `#[serde(other)] Unknown`；改 `berry-protocol` 必须重生成 `rust/schema/berry-protocol.schema.json`；DB 迁移只增不改、编号递增 | G8、G11、check-migrations/schema 门禁 |
| R5 | **热路径不扛活**：队列/事件 ingest/WS 读循环只做落盘+有界派发；计算（wait 状态、目录探测、签名校验）放独立 task / runner / 本地 op | G4 |
| R6 | **每项都有真证据**：真实夹具（Claude/Codex/DSH）+ 带真 MySQL 的集成测试 + golden trace，不写「仅本地单测通过」的完成；代码/文档同步过 `check-architecture.sh`、`check.sh`、`env-docs` | G12、L2/L3 |

> 统一判据：动手前过 L3 六问（单一真源 / 非法态封堵 / 热路径隔离 / 幂等顺序 / 混合版本回滚 / 真实证据）。

---

## 1. `prompt.wait_changed` 完整契约（`PR-P1` 收口 → `2.1-W1-06`，数据形状见 `legacy-queued-wait.json`）

**2.1 定位**：P3 的显式投递/堵塞态（`draft→queued→dispatched→accepted→running→settled|blocked|indeterminate|failed`）+ P2 的 `BerryEvent`；**唯一生产者在 hub 队列状态机**，客户端只读 `SessionView.waiting`。

**落法（逐层）**

1. **协议（G2/G8）**：`berry-protocol/src/event.rs` 定义 `enum PromptWaitReason { AgentTurn, AwaitingUser, AgentStarting, AgentOffline, SessionArchived, Dispatching, #[serde(other)] Unknown }`（snake_case）。`PromptWaitChanged` 载荷改为/补齐：`waiting: bool`、`reason: Option<PromptWaitReason>`、`since`、`turn_started_at`、`last_progress_at`（可 null）、`attempts`（全部 `#[serde(default)]` 加法字段）。同步 `PromptWaitView`（`session_status.rs`）与 `berry-client-core` 的 `PromptWaitState`；重生成 schema。
2. **领域（G1/G2）**：`berry-domain/src/status.rs` 按 enum 折叠，**`since` 取队列最早条目 `queued_at`，不是事件时间戳**（当前 `since: is_waiting.then_some(event.timestamp)` 是错的语义）；`WaitingView.prompt_wait.reason` 类型化。
3. **存储**：`berry-store` 的 `WaitEntry` 保存整组字段（`session_state` 投影 JSON，无需 DDL，除非拆列）；投影仍由同事务 `append_event` 维护，不新增表。
4. **生产端**：`berry-hub/src/queue_wait.rs` 从显式状态推导全部 6 种 reason（活跃回合轴 `turn.rs` / pending permission·question → `awaiting_user`；runner 在线表 + 启动阶段 → `agent_starting`/`agent_offline`；会话 archived → `session_archived`；派发次数 → `dispatching`）；**变更才发**（比较整个 `(waiting, reason)`，时间字段变化随状态/阶段事件推进），入口仍只挂在入队/取消/派发/回合结束/runner hello·offline/归档几处（不放进读循环）。
5. **消费端**：`berry-client-core` 的 apply/视图透传；原生 v1 Web（`W2-04`）直接读 `SessionView.waiting` 渲染等待原因。**旧 Web 的 `prompt-wait-changed` 旧事件名不补**；W2-04 前如旧壳还在读，桥接只做一次性临时投影，不改正式契约。
6. **验收**：golden trace（6 reason × 变化序列）；真 MySQL 队列集成测试（排队→回合开始→权限→回答→完成→清理）；schema 新鲜度；契约对照 `legacy-queued-wait.json` 的字段名/枚举值清单一致。

**禁**：用字符串 reason（G2）；客户端按年龄推断（G3）；把 `since` 填成事件时间；为它新增平行缓存/表。

---

## 2. Flavor 能力表 + `agent-profile` / 运行时能力协商（`PR-P2` → `2.1-W1-06`；喂 `WB-P2`/`WB-P3`/`WB-P6`/`WB-P9`）

**2.1 定位**：G6「声明式单一注册表」+ P2 能力轴 + G10（前端不复制分类）。`legacy-flavors.json` / `legacy-shared-shapes.json` 是**初始静态表与 schema 参考**，不是长期真源。

**落法**

1. **静态能力表进 `berry-protocol`（纯数据、零 I/O）**：在 `berry-protocol` 建单一 registry 模块（可扩展现有 `modes.rs`），一个 flavor 一条记录：`label / creatable / steering{activeTurnState, supportsSession 条件} / capabilities(modelChange, effort, reasoningEffort, combinedEffort, steer) / permissionModes / permissionReplyStyle / effort{wireField, valueSource, displayWireField, defaultWhenUnset, withModelChange} / permissionCreateFormModeSource / yolo*`。`berry-runner/src/flavors.rs` 只保留**启动配方**（命令/env），key 必须与 registry 一一对应（编译期/测试断言）。
2. **协议类型**：`AgentProfile { contract:1, flavor, capabilities, sessionId }`、`AgentCapabilities{...}`、以及 flavor 目录 DTO（models/efforts/variants）。**命名避撞**：现有 `AgentDirectoryResponse`（`wire.rs:433`）是**文件系统目录列表**（`hub/src/directory.rs`），旧的 flavor 目录要另命名（如 `AgentFlavorDirectory` / `AgentModelDirectory`），不要复用同名。
3. **Hub**：`BootstrapResponse` 加 `clientCapabilities`（声明能力子集，加法字段）；`GET /api/v1/sessions/{id}/agent-profile` 由 hub 计算 = 静态注册表 ∩ 会话事实（agent/model/mode/metadata）∩ runner 运行时事实（该 flavor 适配器是否 active/remote/可真 steer）；**capability 是派生值，不写回会话 metadata**。
4. **Runner**：运行时目录探测走 hub→runner 的只读 op（`hub.local` 同族或独立 `agent.directory` op，按 `LocalRequest`/`LocalResponse` 扩展）：ACP `configOptions`、Codex/Claude/Pi 的模型/effort/variant 列表；hub 侧缓存为 TTL 派生缓存（不是真源）。
5. **Web（W2-04）**：原生 v1 Web 从 `agent-profile` + 目录 DTO 渲染选择器 / Fork·Rewind 菜单 / Codex 计划卡按钮等门控；**不读 `shared/src/flavors.ts`，不读 `metadata.capabilities`（不为了旧 Web 的门控去写第二个来源）**——旧 Web 的门控随 `core-bridge` 一起退役。
6. **验收**：Rust 侧与 `legacy-flavors.json` 的保留语义 parity 测试（14 flavor → 13 creatable / steering 6 / permissionModes / effort 字段）；`agent-profile` 路由授权测试（namespace 越权 403）；`BootstrapResponse` schema 快照；web 原生选择器 e2e。

**当前实现核对（`262af62f`）**：`flavors.rs` 有 10 个 ACP 配方（含 `berry`）；**没有**能力表/`agent-profile`/`clientCapabilities`；`berry` 默认命令 `berry-agent acp` 是并行线为避开新 `berry` CLI 的名字；这是 addendum §7 要求 owner 拍板的点（不能以「指向一个可能不存在的二进制」结案）。

**禁**：Web/Hub 各维护一份 flavor 能力表；恢复旧 `/api/<flavor>-models` 路由；写 `metadata.capabilities` 作为新真源；能力位撒谎（见 §9）。

---

## 3. Worktree 创建 + `BERRY_WORKTREE_*`（`RC-M7` → `2.1-W1-05`，契约见 `legacy-worktree.json`）

**2.1 定位**：会话创建/派发（P5）与工作区管理（P3 强停/清理）；G1：**workspace 事实（cwd/worktree 路径/分支）是 hub 控制面事实**，但**文件系统操作只能在机器侧执行**（hub 不能碰 runner 的盘）。

**落法**

1. **协议（加法）**：建会话请求增加类型化字段 `workspace: Simple | Worktree { nameHint?, branch? }`（替换旧 `sessionType`/`worktreeName` 字符串在桥接层的隐式透传；旧字段随旧 Web 退役）。
2. **执行点（runner，不是 `local.rs`）**：`local.rs` 定位是只读（头注释明确「nothing is written, and no program runs but git」），worktree **创建**属于写操作 → 放在 runner 的**会话创建/首次派发 provision 步骤**（`kit/` 或 spawn 前置）：校验 `basePath` 在 git 仓库且在 `BERRY_ALLOWED_ROOTS`/cwd 策略内 → 沿用旧配方（`<repo>-worktrees/<name>`、分支 `berry-bot-<name>`、`git worktree add -b <branch> <path>`、重试 5 次、slug/默认名 `<MMDD>-<4hex>`）→ 返回类型化 `WorktreeInfo { basePath, branch, name, worktreePath, createdAt }`。
3. **Hub 控制面**：拿到 runner 结果后由 hub **一次性写入**会话 `cwd` + metadata/worktree 记录（G1 单一写入方），再派发 prompt；建会话/派发失败要显式报 typed 错误（不是静默落回原 cwd）。
4. **环境注入**：runner 在 spawn agent 时注入 `BERRY_WORKTREE_BASE_PATH/BRANCH/NAME/PATH/CREATED_AT`（只注入这 5 个契约变量；**不注入任何 token**，`BERRY_*TOKEN*` 由 ToolTransport/安全子集隔离——G9/`W2-01`）；env 名进 `rust/docs/architecture.md §4` 环境表（`check-env-docs` 门禁）。
5. **幂等 & 清理（G7）**：幂等键 `(session_id, operation_id)`；重试先查现有分支/worktree，不建第二个；删除/失败回滚 `git worktree remove --force`（runner 显式清理，不留给人工）。
6. **验收**：临时 git 仓库集成测试（正常/非 git 目录/名字冲突/重试/幂等/清理）；hub 建会话 + runner provision 端到端；web 新会话表单选 worktree 后真实 cwd 为工作树。

**禁**：在 `core-bridge` 写 metadata 后当没事；把写操作塞进只读 `local.rs`；`sessionType` 只有 `simple` 的旧限制原样保留；worktree 失败静默在原目录跑。

---

## 4. Cursor chat store 探测（`RC-M9` → `2.1-W1-05`，契约见 `legacy-cursor-chat-store.json`）

**2.1 定位**：机器本地只读事实查询（G1 派生、不持久化）→ 走 `hub.local` 只读 op 族 + hub 会话路由。

**落法**

1. **协议**：`LocalRequest.op` 新增 `cursorChatStore`（请求带 `agentSessionId`/`workspacePath`，或从 session 取），响应 `{ onDisk: bool, store: Option<CursorStoreKind> }`，`CursorStoreKind = Acp | Legacy | Empty | #[serde(other)] Unknown`（G2/G8）。文档同步 `protocol-v1.md`。
2. **Runner**：`local.rs` 按旧探测顺序实现（`~/.cursor/acp-sessions/<id>/store.db` → `acp`；`~/.cursor/chats/<md5(workspace)>/<id>/store.db` → `legacy`；全 chats 唯一匹配 → `legacy`；`acp-sessions/<id>/meta.json` → `empty`；否则 false/null）；id 校验沿用 `^[A-Za-z0-9][A-Za-z0-9._-]*$`（拒 `.`/`..`）；只读、有界、不跑程序；路径布局常量与 `berry-importer` 的 cursor 读取保持一致（可共享纯路径函数，不让 runner 依赖 sqlite 导入器）。
3. **Hub**：`GET /api/v1/sessions/{id}/cursor-chat-store`（或挂在 `machine_local` 路由组）→ 校验会话归属/namespace → 向该会话机器 runner 发 `hub.local` → 透传结果；runner 离线返回明确 typed 错误（**绝不返回 `{onDisk:false}` 撒谎**）。
4. **Web（W2-04）**：原生 v1 Web 在「重开 Cursor 会话」门控处调用该接口。
5. **验收**：每个分支的临时 HOME 夹具测试（含多 drawer 不唯一、非法 id、安全路径）；hub 授权测试；不再有永久 `{onDisk:false}` 的 degrade 答复（旧桥接降级路由随 W2-04 删除）。

**禁**：在桥接返回固定 `false`；把探测结果持久化成第二事实源（顶多短 TTL 派生缓存）；让 runner 依赖 `berry-store`/sqlite。

---

## 5. OTA Ed25519 签名清单（`RC-P4` → `2.1-W3-01`，契约见 `legacy-ota-signing.json`，公钥在 `rust/crates/berry-runner/ota-public.pem`）

**2.1 定位**：P7 供应链与跨平台发布 + G11 两阶段部署；**信任根在 runner 端**（hub 是不可信传输通道，只负责存/发签名产物）。

**落法**

1. **Runner 验签**（`berry-runner/src/upgrade.rs`）：`include_str!("../ota-public.pem")`（打捞件，sha256 `13f77491…`）；先用 `ed25519-dalek` 验证 manifest 的 `{payload, signature}`（覆盖 payload 原字节、签名长度/格式同旧契约）→ 验证 `version` 稳定 semver 与 `assets` 5 targets/大小上限（16384B manifest、512MiB archive）→ 才进入 `sha256+size` 比对与两阶段暂存（`.next`/`.next.sha256`）与换盘；验签失败/版本不符/缺 target/两源同版本摘要冲突一律拒装。
2. **Hub 侧**：`runner_builds` 只存/下发签名清单与资产（不签名）；多源 = hub 镜像 + 备用源，Runner 以 Range/流式下载与超时（沿用/对齐旧 `otaDownload`）；密钥签名只发生在 CI（`rust-release.yml`，离线 Ed25519 私钥为 CI secret，仓库永不存）；**轮换规则**：新公钥必须由旧钥签过的最新发布携带；发布模式 `UPGRADE_MODE=idle` / drain-then-upgrade（G11）。
3. **Darwin 保真**：macOS 换盘后保持 codesign 身份（沿用 `sign-hapi` 类流程/TCC 授权，别用 ad-hoc 新身份）；现有 `berry-runner rollback` 子命令保留并纳入演练。
4. **验收（G12）**：用测试密钥生成的真实签名 manifest 夹具（正例 + 篡改签名/改 payload/过期版本/缺 target/超大/冲突两源）；生产公钥指纹测试；`selftest.sh` 风格沙盒演练；真实发布流水线签名 → Runner 安装 → 回滚闭环。

**禁**：只信 hub 给的 sha256；把私钥/签名逻辑放进 hub 或仓库；用未验签的 manifest 做任何文件写入；跳过版本/target/大小校验。

---

## 6. 带外救援通道接入（`HB-L1` → `2.1-W3-05`，模板在 `rust/deploy/rescue/`）

**2.1 定位**：P7 运维/容灾，**特意留在 Rust 控制面之外**（它的存在意义是 runner 事件循环卡死时还能救机器——不能依赖 runner、`ToolTransport`、hub API 鉴权或 `berry` CLI）。

**落法**

1. **保留纯脚本模板**：机器侧 60s 轮询（macOS LaunchAgent 用 `com.berry.rescue.plist`；Linux 用 systemd timer）+ bash/curl/python3/openssl；验 HMAC-SHA256(`cmd|nonce|ts`)、±600s 窗、nonce 去重（`~/.berry-rescue/executed.nonces`，600）、白名单 `restart-runner|kill-agents|runner-status`。**不加任何依赖 runner 的新机制**。
2. **适配 Rust 栈**（W3-05 接线时做，不提前伪接线）：
   - `restart-runner`：由旧 `berry-bot runner start` 改为平台服务重启（macOS `launchctl kickstart -k gui/$UID/<runner label>`；Linux `systemctl restart berry-runner`），保留 guard/自愈兜底；
   - `kill-agents`：保留按进程组/进程模式清理失控 agent（用方括号防自杀匹配；配合 2.1 PGID 强杀）；
   - `runner-status`：快照写 `~/.berry/local/…` 或既有日志路径并记录；
   - Hub 侧静态文件仍是 nginx `location = /rescue-cmd-<RANDOM_PATH>`（写在 `rust/deploy/nginx` 模板/主机 conf，**不放 hub REST 路由**），投递脚本进 `rust/deploy/scripts/host/`，安装进 `install-self-heal.sh` 或独立 installer；文档进 `rust/deploy/README.md`。
3. **安全（G9）**：`<RANDOM_PATH>`、`RESCUE_SECRET` 只在主机 0600 文件与机器 0600 `env.sh`，仓库只有占位符；不出现在命令 argv/日志/仓库；轮换步骤写 SOP；`check-secrets.sh` 守门。
4. **验收**：`selftest.sh` 沙盒（假 curl/systemctl/openssl）覆盖签名/过期/重放/白名单/无命令静默；主机实测一次 `runner-status`（只读）留台账。

**禁**：把它改成 hub API 端点（扩大攻击面、依赖 hub 认证）；把秘密写进仓库/文档；用 runner 自身进程执行救援；绕过白名单传参数。

---

## 7. `AgentDirectory` / `ModelCatalog` 形状（`WB-P2` / `HB-P5` → `2.1-W1-05`/`W1-06`/`W2-04`，见 `legacy-shared-shapes.json`）

**2.1 定位**：P4 模型目录/网关是 hub 权威数据（`berry-hub/src/model_catalog*.rs`、`model_launch.rs` 已按旧 wire 形状）；flavor 运行时目录是机器事实经 `hub.local`/agent-directory 只读 op 上报的**派生 TTL 缓存**。

**落法**

1. 模型目录（gateway/source/model/machine、`src_<8hex>`/`m_<8hex>`、`BERRY_DSH_KEY_*`、`DSH_PROTOCOLS`）保持 hub 唯一真源；**不恢复**旧 `/<flavor>-models` 路由。
2. flavor 的 models/efforts/variants 目录：runner 适配器从 ACP `session/new|load` 的 `configOptions` 等原生输出提取，按 `PR-P2` 的目录 DTO（`scope: session|machine`、`section`、`items[]`、`directoryFields` 形状）经 hub 端点下发；hub 缓存带 TTL，可丢弃（G1）。
3. 标题建议/自动标题（`HB-P5`）：走 hub 内部模型网关（模型目录里的低成本模型）在服务端调用，事件/字段按统一通知/记录体系落；**不让浏览器带 key**；不保留 200 no-op。
4. 原生 v1 Web 直接用上述 DTO 渲染；`shared/src/modelCatalog.ts` 随旧 Web 退役。
5. **验收**：目录 DTO schema + 每 flavor 探测真夹具（ACP configOptions / Codex / Pi）；hub 目录缓存测试；模型目录现有测试保持绿；无假成功路由。

---

## 8. Web Parity 基线 & `W2-04` 收官（`web-parity-baseline.md` 是门禁清单，不是旧壳补丁指南）

**2.1 定位**：P6 第 2–3 步 + G10：原生 v1 Web 直连 `/api/v1`、`/ws/v1`、`BerryClientWasm`（轻 selector 读 `SessionView`，IndexedDB 游标缓存 + outbox + 多标签 leader）。`core-bridge` 的 148 条旧 `RouteDef` 与旧 `SyncEvent` 是**要被删掉的对照表**。

**逐 P1 的架构落法**

| ID | 在 2.1 里怎么做（不是怎么做） |
|---|---|
| `WB-P1` 登录/注册 | 原生 v1 登录页直接调 `/api/v1/auth/{register,login,me,logout,logout-all}`（hub 已有）；token 粘贴留作管理员兜底；Passkey/Telegram 入口删除（已拍板不迁移）。**不改 core-bridge 旧 auth 路由** |
| `WB-P2` 模型/effort/variant 选择器 | 见 §2/§7：`agent-profile` + 目录 DTO；不再从 `shared/src/flavors.ts` 静态表或旧 per-flavor 路由取 |
| `WB-P3` Fork/Rewind 入口 | 原生 v1 Web 读 `agent-profile` 的 `conversationHistory` 能力（hub 按 flavor registry + 实际能力派生）；**不写 `metadata.capabilities` 当新真源**；DSH 历史 fork 能力位同理由 hub 声明 |
| `WB-P4` 列表待批准徽标 | 新 Web 直接读会话列表 `statusSummary.permissionsPending/questionsPending`（hub 已算好）；`hub.sessions.changed` 的 reason 计入 permission/question；桥接回填的临时做法随 W2-04 删 |
| `WB-P6` Codex 计划卡 | 原生前端按 `agent-profile` / 事件（`plan.updated`）渲染 Implement/Continue；不靠 `metadata.concurrentClients` 旧开关 |
| `WB-P7` 持久化/多标签/outbox | `W1-03` 在 `berry-client-core`/wasm 里落 IndexedDB 游标缓存 + persisted state + outbox + Web Locks leader；**退场** `message-window-store.ts`/`reducerTimeline.ts`/`useSSE.ts` 兜底/`sendOutbox.ts` 影子层；不在旧缓存上叠补丁 |
| `WB-P8` light 快照 | 新 Web 首屏直接 `/snapshot?light=1` + 单游标 `/timeline`（wasm `syncFromSnapshotLight`）；`view=slim`/`jobStates` 旧参数不迁 |
| `WB-P9` 6 个新事件 | `W1-01` 全事件消费者契约（schema 级）；新 Web 直接消费 BerryEvent → `SessionView`/`StateChange`；不再映射到旧 SSE 事件名 |
| `WB-P10`/`WB-P14` 机器事件与时钟 | hub `list_changes` 加 `hub.machines.changed`；响应头/`bootstrap.serverTime`/heartbeat 时间戳进协议；新 Web 直接消费 |
| `WB-P11`/`WB-P12`/`WB-P16` 列表/预览/搜索 | hub/store 在 v1 语义里补（`W2-05`）；新 Web 用 v1 参数，不保留旧 `previewMode`/`jobStates` 兼容 |
| 其它 `WB-*` | 同规则：**Rust 层或原生 v1 Web 层解决；旧 `core-bridge` 只删不增** |

**验收**：按 `web-parity-baseline.md` §4 逐项对照；全绿后删除 `core-bridge` 178 条 RouteDef / `routes-degrade.ts` / 影子层；`web/` RFC-001 归零、翻译壳 ≤2K。

---

## 9. 当前并行实现的架构核对（`262af62f`；已落但需收口/订正的点）

| 项 | 已落 | 与 2.1 架构的偏差 / 要做的收口 |
|---|---|---|
| `PR-P1` `prompt.wait_changed` | `951b3bbe`：`queue_wait.rs` 变更才发 producer；`session_state.waiting` 能填上了 | **未完成 2.1 契约**：`reason` 仍是 `Option<String>` 且只有内部 3 值（`turn_active|runner_offline|queue`），缺 6 个旧 reason 与 `since/turnStartedAt/lastProgressAt/attempts`；`since` 当前取事件时间戳（`domain/status.rs:209`）而非最早排队时间。按 §1 收口（`W1-06`） |
| `RC-P1` steer | `b0a1d363`：去掉 `agent=="dsh"` 硬编码门；hub 见 `handle.steers` 即试 `hub.steer` | **能力撒谎（G2/G6）**：`ws.rs:730` 所有 runner 无条件宣告 `steer: true`，而唯一 `fn steer` 实现是 ACP 的 DSH `/steer` 端点（`adapters/acp/runtime.rs:319`）；Claude/Codex/Pi 会先发一次必败 `hub.steer` 再取消+重发。按 2.1：能力从 flavor registry/`agent-profile` 派生（per-session `capabilities.steer`），runner hello 的 `steer` 只作 runner 级事实；不支持的 flavor 直接走诚实的取消+重发并在结果里标 `steer_unsupported`；`RC-P3` Pi 原生 steer 随 `W1-05` 补 |
| `RC-M2` 原生删除 | ✅ 已收口于统一写栅栏（`session_fence.rs` + 路由 `fork_http`/`session_ops`/`sessions_http`/`messages_http`） | `delete`/`rewind`/`clear`/`fork`/消息删除/截断共用 `queue_gate` 写栅栏 + 可选 `(expectedEpoch, expectedLastSeq)` 乐观锁（不符 409 `session_changed`，details 给权威 `{epoch,lastSeq}`）；消息删除/截断/rewind/clear 在门内结算 `session_checkpoints`、`runner_resume_prompts`、`native_session_id`（全 flavor 原生 metadata 键）、active `session_tasks` 暂停、`stale_turns`，之后 `seedHistory` 重建（clear 忘掉）；活跃 turn 统一 409 `turn_active`（delete 仍先门外等待/放弃）；`clear`/`rewind` 推进 epoch 并写 `session_epoch_cuts`；提交见 `hub, store, protocol(2.1-W1-05 / RC-M2): unified write fence...` |
| `RC-M1` `berry` flavor | `b0a1d363`/`1075af33`：flavors 表 + `backend()=>"berry-acp"`，默认命令 `berry-agent acp` | 老契约是 `berry acp` + 隔离 `BERRY_AGENT_DATA_DIR`；新命令名是为避开 2.1 `berry` CLI 的临时命名。**仍有产品决策未拍**（addendum §7-1）：恢复真 launcher（真二进制 + 隔离 dataDir + ask_user）还是退役 flavor + 旧会话迁移映射；不能以 `berry-agent` 可能不存在结案 |
| `PR-P2` 能力表/`agent-profile` | 未落 | 按 §2 落 `berry-protocol` 单一 registry + `agent-profile` + `clientCapabilities`；注意 `AgentDirectoryResponse` 已有同名文件系统含义，新建类型另命名 |
| `RC-M7` worktree | 未落 | 按 §3 落；当前旧 Web 选 worktree 静默跑原目录 |
| `RC-M9` cursor store | 未落 | 按 §4 落；桥接仍固定 `{onDisk:false}` |
| `RC-P4` OTA 验签 | rollback CLI 已落（`436a5b5f`）；`rust-release.yml` 已建（`12dc6870`，SHA256SUMS+SBOM） | Ed25519 manifest 验签、多源 Range 续传、Darwin codesign 保真仍缺 → 按 §5 落（`W3-01`）；公钥已打捞 |
| `HB-L1` rescue | ✅ 已接线（W3-05）：`rust/deploy/rescue/` 全部改接 Rust 栈 | 机器侧 `rescue.sh`：日志 `~/.berry-rust/logs/rescue.log`，`restart-runner` 优先 launchd `com.berry.runner` / systemd `berry-runner.service`、兜底载入 `BERRY_RUNNER_ENV` 后 `berry-runner run --cwd "$RUNNER_WORKSPACE_ROOT"`；hub 侧 `enqueue-rescue-cmd.sh` 写 `/opt/berry/rescue/rescue.cmd`（644 原子写）+ Rust hub nginx location 片段；README/plist/deploy README 同步到 Rust 部署；HMAC `cmd\|nonce\|ts` 与白名单不变 |
| `WB-P1` 登录 | `1075af33`：旧 Web `LoginPrompt` 加 Account/Register 标签（调 `/api/v1/auth/*`） | 方向合规（没有走 core-bridge 旧 auth）；注意 W2-04 的目标仍是原生 v1 Web，不再在旧壳上加其它 domain 补丁 |
| `WB-P3` Fork/Rewind 等门控 | 未落 | 按 §2/§8 在新 Web + `agent-profile` 落，不写 legacy `metadata.capabilities` |

---

## 10. 建议执行顺序（与 addendum 波次一致，不改任务归属）

1. **`W1-06` 收口**：`PromptWaitReason` enum + 完整载荷 + `since` 语义（§1）；`berry-protocol` flavor registry + `agent-profile` + `clientCapabilities`（§2）；目录 DTO 去撞名（§7）。
2. **`W1-05` 收口**：steer capability 按 flavor 诚实派生（§9）；worktree provision（§3）；cursor chat store op（§4）；`RC-M2` 合入 P3 统一删叉退栅栏。
3. **`W2-04` 收官**：按 `web-parity-baseline.md` §6 清单在原生 v1 Web 逐项落（§8），全绿后删 `core-bridge`。
4. **`W3-01`**：OTA Ed25519 + 多源续传 + Darwin 保真（§5）。
5. **`W3-05`**：rescue 接线（§6）、hub failover、移动推送前置。

每次提交前：`bash rust/scripts/check-architecture.sh`（A1–A7）+ `check.sh --quick`；协议变动重生成 schema；新 env 进 `architecture.md §4`；新表走新迁移号；新文件过 1500 行棘轮。

---

**相关**：[`README.md`](README.md) · [`legacy-shared-contracts.md`](legacy-shared-contracts.md) · [`../plans/berry-2.1-parity-addendum.md`](../plans/berry-2.1-parity-addendum.md) · [`../plans/berry-2.1-w0-06-salvage-ledger.md`](../plans/berry-2.1-w0-06-salvage-ledger.md) · [`../architecture-constitution.md`](../architecture-constitution.md)