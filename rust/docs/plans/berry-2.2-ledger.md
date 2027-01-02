# Berry 2.2 执行基线与进度台账（append-only · 2027-01-01 重整快照）

> **定位**：由 `berry-2.2-architecture.md` §0.1 / §4.1 / §4.3 拆分独立，专门承载**执行基线、生产对账、已交付收据与按任务进度台账**；总纲只保留目标、支柱、任务定义、硬指标与 Owner 决策。
> **任务定义不改**：任务编号与验收口径以 `berry-2.2-architecture.md` §4 为准；本台账只追加交付证据与剩余门禁。未列出的任务 = 尚未开工或仅有原小比例基础。
> **证据化规则（G0 / L-11 / L-15）**：`完成` 必须同时有「代码提交 + 门禁实跑结果 +（运行面）部署收据/BuildStamp」；只修了部分路径一律记 `部分` 并保留剩余门禁。

---

## 1. 执行基线快照（2027-01-01 重整复核）

| 组件 | 当前值（复核时间 2027-01-01 15:00 CST） | 说明 |
|---|---|---|
| 仓库基线 | `4c330808` | `main == origin/main == origin/rust-rewrite`（本快照合并了 `rust-rewrite` 上的 3 笔 P10 DSH 去重热修 `19edc9c7`/`c2a63bd6`/`7a1e6112` 与 main 上的 3 笔提交，恢复 L-12 单一基线） |
| 生产 Hub | `27fbb3bd` · `#1060` | 实测 `https://berry.ucyy.cn/health` HTTP 200；`build=27fbb3bd`；`pools.write 9/7/24`、`read 13/12/16`；迁移最大号 **`0046_purge_discovered_models.sql`** |
| 生产 Web | `#1060`（`gitSha: turn-admission`） | 实测 `https://berry.ucyy.cn/version.json` HTTP 200；生产版本号随部署滚动，**以线上 `/health` 与 `/version.json` 实测为唯一真相** |
| Runner 主机 A / B | 按各机 `runner.hello.runtimeBuild` / `/api/v1/machines` 实时为准 | 历史快照曾长期停在 `20261230-berry-2.1-aa60a75c`；2.2 起由 `W0-10` 版本展示 + `W2-02` 磁盘 A/B 零停机升级闭环接管，不再人工抄录易漂移的构建号 |
| 迁移号水位 | `0051` | `0043_native_push.sql`（W2-04）、`0044_file_relay_and_delivery.sql`（W2-07 已合入并上线）、`0045_session_events_type_seq_idx.sql`（W1-03/W1-06 索引）、`0046_purge_discovered_models.sql`（W1-08）、`0047_runner_build_packages.sql`（W2-02 签名双二进制包，已合入 `origin/main`，待生产部署）、`0048_turn_jobs.sql` + `0050_turn_jobs_command_id.sql` + `0051_turn_jobs_seq.sql`（W1-03 持久账本与 FIFO 序号，已合入 `origin/main`，待生产部署）、`0049_machine_tokens.sql`（W0-02 per-machine 凭据）；**后续新迁移一律由 `scripts/next-migration.sh` 分配 ≥ `0052`，文档不再写死旧号** |

> 注：2027-01-01 期间 `origin/main` 与 `origin/rust-rewrite` 曾两次并行分叉（L-12 违例），且 105 笔提交里因多次双分支 merge 混入 **9 对相同 `patch-id` 的重复 cherry-pick 提交**；本次 `4c330808` 已做双向合并收敛。后续合并必须直接用 merge 推进，不再用 cherry-pick 复制同一提交。

---

## 2. 已交付清单（进基线，不占 2.2 任务号）

### 2.1 2.1 收尾（进基线）

| 项 | 提交 | 说明 |
|---|---|---|
| RC-M7 worktree | `4dcfeea3`, `4f5a5d7c` | `workspace: {type:"worktree"}` 建兄弟 worktree、`BERRY_WORKTREE_*` 注入 4 适配器、删会话 best-effort `gitWorktreeRemove`、命名对齐旧 runner（`berry-bot-<name>` / `<MMDD>-<4hex>`）；hub `tests/worktree.rs` 3 条 + runner 单测 |
| RC-M2 统一写栅栏 | `34048ba2` | `session_fence.rs`：fork/rewind/clear/会话删除/消息删除/截断共用 `queue_gate` + `(expectedEpoch, expectedLastSeq)`（409 `session_changed`），结算 checkpoints/resume prompts/native id/session_tasks；`tests/session_fence.rs` 3 条 |
| HB-L1 rescue 接线 | `0c3032b8` | `rescue.sh` 调 Rust `berry-runner run --cwd`（launchd/systemd 优先）、日志 `~/.berry-rust/logs`；hub 侧写 `/opt/berry/rescue/rescue.cmd`；临时 HOME 冒烟通过（`--cwd` 将在 `W0-09` 移除） |
| Web 样式/交互尾项 | `e7bdca73`, `9b6ede85`, `a83f6c28`, `8917eba3` | composer/menus/model picker/header/side-pane 修复与测试 |
| `relayMachineId` 表单 | `fbc8a573` | shared zod 补字段（视图 + 更新请求，空串归一 `null`）；网关卡片加「经指定机器代发」下拉与提示；四语言 + 页面 79 条测试/typecheck 绿 |
| 共享模型网关收尾 | `b42b13e2`, `42e3a733`, `ead34927`, `1affae58`, `ba12f387` | pin 固定代发、清密钥持久化、真实 `relayConnected`、上游 `stream:true` + 工具名配对 + 慢回合保活、三 agent catalog 与类型修复 |

### 2.2 2027-01-01 计划外已交付（底座增强，进基线，不占 2.2 任务号）

| 项 | 提交 | 说明 |
|---|---|---|
| 连接池死锁架构重构 + 自愈 | `5643a521`, `c39d2c4f`, `e9ef9803`, `be1fa17a`, `e57cba97` | `after_connect` 会话超时契约、读写池硬隔离、`db_exec` 取消安全边界、诚实 503 `/health` + `Retry-After`、零 SQL `pool_snapshot()` + `ping_pools()`、`watchdog` `Type=notify` + `WatchdogSec=45s`、`hub-watch`/`hub-alert`/`hub-sla` 自愈；`0045` 复合索引；`active_streams LIMIT 2000`；30s Auth 缓存；批量未读消 N+1 |
| 思考档位统一排序与去假档位 | `7ff53597`（+ Wasm 同步 `8ccb30fe` 等） | 全栈统一强度阶梯 `Default/Off < Minimal < Low < Medium < High < XHigh < Max < Ultra`；Hub `picker.rs` 按强度排序 BTreeMap keys、`CODEX_EFFORTS` 去掉假 `max`；Runner ACP `effort_intensity_rank` 补 `off/ultra`；Web 修复 `currentEffort` 前插与 Grok 假 Claude 档位 |
| 会话列表 2 档模式与秒开首屏 | `1936400e` | 3 种预加载模式精简为「按需加载 / 智能预加载」；移除首屏 `/timeline` 的 400ms `whenSnapshotApplied` 阻塞、串行 `GET /sessions/:id`、慢 `/tasks` 阻塞、150ms 通知节流、Core 下 200 条 manifest 抢跑；首屏 REST 最新消息即时上屏 |
| 消息区 3px 假滚动陷阱根治 | `997629b9` | 全仓 22 处 `overflow-x-hidden` → `overflow-x-clip`、`.zcode-collapse-inner` `overflow: clip`；新增 `noAccidentalOverflowScroll.test.ts` 永久门禁 |
| 聊天工作折叠与计时模型 | `e69f0890`（+ `053d2430` 等） | `TurnWorkHeader.showClock` 解耦单计时器与工作折叠；`AssistantMessageContent` 分段式 `renderWorkRegion()` |
| Turn admission 波次 1（`W1-01`/`W1-03`/`W1-07` 前置切片） | `6ee6b4a1`（main；生产线 `27fbb3bd`，并入 `main` 谱系） | runner 上报 `capabilities.maxConcurrentTurns`；hub `machine_admission.rs` 槽位满时 prompt 留 `session_prompt_queue` 并 `prompt.wait_changed{machine_capacity,machineBusy,machineCapacity}`，交互优先于 `berry-task:`；`activeTurnStatus` 区分 `starting`（无开始时钟）/`running`（仅 `turn.started`）；web `HappyChatProvider` 透传 `activeTurnStartedAt`、时钟走 `HubClock`、`sessionSeed` 不再伪造开始时刻；Android `machine_capacity` 文案/字段；部署收据：hub `27fbb3bd` #1060、web #1060 `turn-admission`、runner `turn-admission` 构建已发布并全网升级（`cc48c4fa`，Home maxTurns=16 / 办公机 8）；schema/wasm 同步。余量归入 W1-01 reducer / W1-03 持久账本与调度 / W1-07 TurnView |

### 2.3 本次交付：Agent Runtime A/B 切换首切片（`2.2-W2-02` / `2.2-W2-08`，部分）

> 状态按 L-15 记 **部分**：核心双槽/双代际链路已落地并通过本地单测与机械门禁，缺生产部署收据与下列剩余门禁。

| 层 | 已交付内容 | 剩余出门口禁 |
|---|---|---|
| 协议 (`berry-protocol`) | `runner.hello` 增 `slot` / `generation` / `role`（旧 Runner 省略即 `active`，向后兼容）；新增 `hub.cutover`（`HubCutoverParams`/`HubCutoverResponse`）与 `hub.drain`（`HubDrainParams`）；`runner.upgrade` 结果增 `state="candidate_booting"` 与 `slot`/`generation`；`terminal.exit` 增可选 `reason`（切流 `runtime_upgraded`）；schema 已重生成 | 运行面联调 |
| Runner 槽位 (`ab.rs` / `upgrade.rs` / `ab_commands.rs`) | `<runtime_root>/slots/slot-a|b` + `run/gen-N` + `current` symlink + 原子 `slot-state.json`；`install_candidate` 写入非活跃槽（SHA-256 校验、旧槽保留）、`record_cutover`/`confirm_active`/`rollback_candidate`；`runner.upgrade` 在 A/B 开启时返回 `candidate_booting` 并唤起候选；`hub.cutover` 切 `current`、通知 shim、进入 30s 确认窗；`hub.drain` 置 draining、拒绝新 prompt（`runner_draining`）、在途归零后优雅退出；随行模型网关支持 `127.0.0.1:0` 动态端口 + `gateway.port` 文件，`model_launch` 按代际端口/URL 解析；spool 按代际隔离；子进程记录增 `owner_slot`/`owner_generation`（存活 owner 仍由 `reap_orphans` 跳过）；`tar.zst` 双二进制（`berry-runner` + `berry`）Ed25519 清单验签、严格解包与同槽原子安装已交付（`9bfe6607`） | `sessions/*.json`/`auth.json` 跨代共享语义审计；原生 transcript 真实落盘/释放文件锁的实机闸门验证；签名发布私钥的生产侧托管与真包演练 |
| 引导壳 (`berry-shim`) | 独立 crate 常驻守护：读 `slot-state.json` 拉起 active 槽、Unix socket 控制面 `stage_ready`/`promoted`/`confirm`/`status`、候选 20s 启动预算、未确认候选崩溃自动回滚 `lastGoodSlot` 并保活/重启 A；`berry-shim install` 初始化 `slot-a`；`build-release.sh` 纳入 `berry-shim`；systemd/launchd 模板切换与生产迁移待运维窗口 | 生产守护切换/旧机迁移脚本；候选崩溃重试次数策略（当前单次回滚）；shim 进一步瘦身（现 741 行含控制面，计划目标 ≤300 行业务零依赖） |
| Hub 双代际 (`runner_ab.rs` / `ws_runner` / `gateway_dispatch` / `terminal` / `http`) | `candidate_runners` / `draining_runners` 连接表与 `active_generations`；`role=candidate` 只在网关首轮 `hub.gateway.configure` 同步 ACK + `hub.cutover` 接受后切流，旧 active 移入 `draining` 并收 `hub.drain`；`role=draining` 仅在 `generation < active_generation` 时挂回，Hub 重启由 DB `machines.metadata.activeGeneration` 恢复（无新迁移）；旧 active 以过期 generation 重连自动降级 `draining`；`ActiveTurn.conn_id` 亲和路由让既有 turn 的审批/提问/取消/steer/plan/session 配置命中 draining owner；`terminal.exit(reason="runtime_upgraded")` 清 PTY；路由/凭据广播同时覆盖 active/candidate/draining；切流后重放该机无活跃 turn 的排队 prompt；签名包上传/下载（Range 206/416 + `X-Berry-Ota-Manifest`）/兼容性门禁/每机升级锁已交付（`9bfe6607`）；Hub 重启 draining 重连 + 持久化 activeGeneration 恢复 + active hello 保留 draining turn 归属已交付（`518045f7`） | 全链带库 E2E / 双机混沌演练剩余：网络级 0 空路由 503 实测、双机并发混沌、真实签名包 happy-path（需发布私钥）；生产部署收据 |
| 测试与门禁 | `berry-runner` 395 单测（含 `ota_verify` 3、`ota_package` 1、`ab::tests` 7、`upgrade::tests` 16、动态网关 URL 重写 1）、`berry-hub` 221 单测 + 带库 `runner_ota_package.rs` 1、`runner_ab.rs` 4、`machine_build.rs` 3、`prompt_taken.rs` 18、`berry-protocol` 87 单测、`berry-shim` 2 单测、`berry-e2e/tests/runner_ab.rs` 3（真实 shim+runner 切流/坏 B 回滚/坏签名包拒装）；`check-architecture.sh`、`check-migrations.sh`（最大 0047）、`gen-schema.sh --check`、`check-wasm-fresh.sh`、`check-secrets.sh`、`check-version-sync.sh`、`cargo fmt --check`、`cargo check --workspace --all-targets` | `check.sh` 全量（含 clippy 与带库测试）与远端 CI |

**第二轮增量（同一首切片继续收口）**：

- **候选重试与回滚原因**：`slot-state.json` 增 `lastRollbackReason`；`berry-shim` 在 `CandidateBooting` 阶段允许最多 2 次启动（20s 启动预算超时按失败计），仍失败或已 `CutoverConfirming` 即回滚 `lastGoodSlot` 并写明原因；
- **Hub 失败回切**：active 在确认窗前/异常断开且仍存在存活 `draining` 连接时，`runner_ab::try_failback` 将最新 draining 代际提升回 `active`、清掉死连接名下 turn、持久化旧 `activeGeneration` 并下发新增协议 `hub.resume`（清除 Runner draining 标志、接受新流量）；否则保持原 offline 语义；
- **代际隔离补强**：`permission-rules.json` 改为跨代 merge-on-write（`permission-rules.lock` 侧车 advisory lock + 重读合并 + `forgotten` 删除记录，增加双代合并单测）；`BERRY_TOOL_SOCK` 在 A/B 下落入 `run/gen-N/tool-sock/`；Agent 子进程注入本槽 `PATH` 前缀、`BERRY_CLI_BIN`、`BERRY_RUNTIME_SLOT` / `BERRY_RUNTIME_GEN` 与 `BERRY_RUNNER_MODEL_GATEWAY_URL`，并剥离 `BERRY_RUNNER_SHIM_SOCK`；活跃 `runner.hello` 也持久化 `activeGeneration`；
- **Turn 落盘栅栏**：A/B 开启时 `turn.ended` 前先同步 `persist_state`（`atomic_write_json` 加 `fsync`）并把 `native_session_id` 同步上送 Hub（2s 超时保护），再发 `turn.ended`；
- **带库集成测试**：新增 `berry-hub/tests/runner_ab.rs` 3 条（真实 Hub WebSocket + MySQL）：网关首轮 ACK 前不切流 → `hub.cutover` → 旧代 `hub.drain` + `activeGeneration` 落库 + 亲和查找 → 候选 crash 失败回切 `hub.resume`；候选网关 ACK 失败中止切流并 drain 候选；过期 active 重连自动降级 `draining`。
- **真实进程 E2E（`berry-e2e/tests/runner_ab.rs`，2 条）**：
  - `real_runner_ab_candidate_cutover_keeps_inflight_turn_and_retires_old_slot`：真实 `berry-shim` + 双槽真实 `berry-runner` + mock agent 长回合进行中切流；候选 B 经 Hub 首轮网关 ACK/cutover 接管新会话，A 跑完在途回合后 drain 退出且 `gen-1` 动态网关端口关闭，`slot-state.json` 确认 `b/2`、`machines.metadata.activeGeneration=2`、`gen-2` 网关继续服务；
  - `bad_candidate_is_retried_twice_then_rolled_back_without_disrupting_active`：注入启动即 `exit(1)` 的坏 slot-b，shim 启动 2 次后回滚 `slot-a` 并写入 `lastRollbackReason`，A 零中断继续服务新回合；
  - 顺带修复：候选切流后进程内角色覆盖为 `active`（后续重连 hello 不会误报 `candidate`）；shim 先绑定控制 socket 再拉起 active 子进程（绑定失败不遗留孤儿），超长 runtime root 的控制 socket 回退到 `/tmp/berry-shim-<hash>.sock`。

**第三轮增量（Phase 1 签名双二进制包 + 下载面收口，`9bfe6607`）**：

- **协议与 schema**：`RunnerCapabilities.otaTarZstd`（默认 false，旧 Runner 省略；仅 `berry-shim` A/B 开启时上报）与 `RunnerUpgradeParams.packageSha256/packageSize`（可选；缺省时完全沿用裸可执行文件语义）已加入，`schema/berry-protocol.schema.json` 重生成、浏览器 wasm 按新协议源指纹重建（`pkg.source-hash` 更新，`check-wasm-fresh.sh` 通过）。
- **存储与兼容**：迁移 `0047_runner_build_packages.sql` 仅给 `runner_builds` 增可空列 `package_format/package_sha256/package_size/ota_manifest`；旧 Hub 仍可读写旧列，旧 Raw build 行保持 `sha256/size` = 可执行文件身份与大小；新列放置 archive 身份和签名信封。
- **Hub**：`POST /api/v1/runner-builds?...&format=tar.zst` 校验 `X-Berry-Ota-Manifest` 的版本/archive sha256/size 与 `files.berry-runner`、`files.berry` 身份，blob 按 archive hash 存储；`GET .../content` 支持单段 `Range` → 206 + `Content-Range`（越界 416）、`Accept-Ranges: bytes`、`ETag`、`X-Berry-Ota-Manifest`、`x-berry-build-format`；`upgrade_due` 对不支持 `otaTarZstd` 的 Runner 拒绝 tar.zst 最新构建（409 `build_package_unsupported`）；`send_upgrade` 携带 `packageSha256/packageSize`；每机升级锁阻止并发升级（409 `upgrade_in_progress`），自动升级循环也共享同一锁。
- **Runner**：`ota_verify.rs` 解析签名包清单的 `package`/`files` 字段并强制 `berry-runner` + `berry` 双文件身份；新 `ota_package.rs` 严格解压 `tar.zst`（仅接受两个普通文件，拒绝 `..`/目录/符号链接/重复项/额外项/超签大小，逐文件核对 sha256+size，Darwin codesign 检查后清理临时目录）；`ab::install_candidate_bundle` 把 Runner 与 CLI 同临时目录校验后原子换入非活跃槽，`SlotManifest.cliSha256` 记录 CLI 身份，`ensure_initialized` 也会把同目录 `berry` 带入 `slot-a`；`upgrade_ab` 先按 archive 的 `packageSha256/packageSize` 下载并验签、解包，再原子装槽；非 A/B Runner 拒绝 tar.zst 包（`upgrade_unsupported`）；续传仅在已有 `.download` 严格短于预期大小时发 `Range`，避免完整临时文件触发 416。
- **打包/发布脚本**：新增 `rust/scripts/build-ota-package.sh`（`BERRY_OTA_PRIVATE_KEY_PEM` 私钥 → `tar.zst` + Ed25519 签名信封，Ed25519 64 字节签名自检；已用临时生成密钥冒烟）；`publish-runner-build.sh` 增 `--manifest <path>` / 自动识别 `.tar.zst`，带 `format=tar.zst` 与 `X-Berry-Ota-Manifest` 上传并按清单里的 runner sha256 核对返回。
- **验证**：`berry-runner --lib` **394 passed**；`berry-hub --lib` **221 passed**；带库集成 `runner_ota_package` 1 + `runner_ab` 3 + `machine_build` 3 全绿（覆盖上传/206 Range/清单头/旧 Runner 拒装/ab 包升级参数/并发 409 锁）；`cargo check --workspace --all-targets`、`cargo fmt --check`、`check-migrations.sh`、`gen-schema.sh --check`、`check-wasm-fresh.sh`、`check-secrets.sh`、`check-version-sync.sh`、`check-architecture.sh` 全绿。
- **剩余**：生产签名私钥（不在仓库）由发布侧注入，仓内没有真实签名包上传/生产部署收据；`berry-e2e/tests/runner_ab.rs` 尚未改为真实签名 tar.zst 升级；Hub 上传端点现由 `e2488fab` 直接做 Ed25519 真伪验签（`BERRY_OTA_PUBLIC_KEY_FILES` 支持逗号分隔双钥 PEM，默认内嵌发布公钥；`verify_manifest_signature` 校验 payload+signature，伪造/篡改在 400 `invalid_ota_manifest` 拒绝；e2e 坏签名夹具改用测试公钥让 Hub 接受后仍由 Runner 内嵌旧钥拒装）；P12 分布式混沌剩余门禁照旧（Hub 重启 draining 重连、审批命中 A、0 空路由 503、`relay`/`model_catalog` 18790 核对、生产部署）。

**第四轮增量（P10×P12 动态端口收口 + Hub 重启 draining 亲和 + 坏签名真实进程拒装，`518045f7`）**：

- **动态网关口 18790 假设核对与修复**：新 `model_launch::localize_gateway_url` 把目录/计划里的默认回环网关地址（`127.0.0.1:18790` / `localhost:18790` / `[::1]:18790`）按当前 A/B 代际实际 `local_gateway_base()`（`BERRY_RUNNER_MODEL_GATEWAY_URL` 或 `gateway.port`）重写，保留 path/query，外部上游地址原样透传。已接入：
  - Claude `key_here` 启动环境（机器自带 key 仍按原配置匹配，输出环境指向本代动态端口）；
  - DSH `own` / `fixed` / `own_routes` 配置树内所有 `baseURL`（递归重写）与 provider 缺席时的 fixed fallback；
  - `hub.relay_open` 目标 URL（Hub 仍发 `127.0.0.1:18790/...` 契约地址，Runner 在自己的代际内映射到实际动态网关并保留 path+query）；
  - 这样在 A/B 双活期间每个代际的 Agent 模型调用、hub 中继和 probe 固定路由都只打本代网关端口，不会撞到不存在的 18790 或兄弟槽端口。
- **Hub 重启后 draining 代际真实接通**：修复 `queue_reconcile::dispatch_queue_for_machine` 在 active B 重连 hello 时无条件清除该机所有 `active_turns` 的缺陷——现在按 `draining_runners` 的 conn_id 集合保留仍在 draining 代际手上的在途 turn（`clear_session_active_turns_locked` 增 `keep_draining`）；配合 `active_generation_of` 从 DB 恢复 `activeGeneration=2`，旧代 A 可在新 Hub 以 `role=draining` 挂回、上送事件并按 turn 亲和接收审批/取消，B 仍是唯一 active 新流量入口。
- **带库集成测试**（`berry-hub/tests/runner_ab.rs` 新增 `hub_restart_reattaches_draining_generation_and_keeps_turn_affinity`）：真实切流 → 关旧 Hub/WS → 同库新 Hub 启动（内存代际表为空）→ 旧 A 带 `activeTurns` 以 draining 重连 → B 以 active gen2 重连 → 验证 A 的 turn 归属保留、`runner.event` 成功落库、`POST /permissions` 的 `hub.command.respond_permission` 与 `POST /cancel` 的 `hub.command.cancel` 命中 A 且不落到 B。
- **真实进程坏签名包拒装 E2E**（`berry-e2e/tests/runner_ab.rs` 第 3 条 `bad_signed_tar_zst_package_is_rejected_and_active_slot_stays_up`）：真实 Hub + `berry-shim` + 双槽 Runner；上传结构合法但 Ed25519 签名为伪造的 `tar.zst` 包，Hub 接受上传并下发 `runner.upgrade`，Runner 用内嵌公钥验签失败返回 `upgrade_signature_invalid`（409），A 保持 online、generation 1、无 candidate 写入、动态网关继续监听。
- **验证**：`berry-runner --lib` **395 passed**；`berry-hub` 带库 `runner_ab` **4**、`machine_build` **3**、`prompt_taken` **18**、`runner_ota_package` 1 全绿；`berry-e2e --test runner_ab` **3 passed**（串行，含真实切流/坏 B 回滚/坏签名拒装）；`cargo check --workspace --all-targets`、`cargo fmt --check`、schema/wasm 新鲜度（`897b222ea467…`）、migrations、secrets、version、architecture 全绿。
- **仍剩**：真实签名 happy-path 升级（需发布私钥）、Hub 上传端点用同一公钥即验签（当前 Runner 最终把关）、网络级 0 空路由 503 实测、`sessions/*.json`/`auth.json`/transcript 实机审计、双机混沌与生产 A/B 部署收据。

**第五轮增量（2.2 全计划底座收口：W1-06 完成 + W0-08 完成 + W2-07 磁盘硬帽，`406df58b` / `40c86958` / `52090071`）**：

- **`2.2-W1-06` 可观测性补齐（完成，`406df58b`）**：
  - `metrics_http.rs`：`notice_outbox_pending` 改为统计 `state IN ('pending','held')`（语义说明同步更新）；修掉 SQL/RPC 家族 `# TYPE` 行的前导空格；新增 `berry_hub_otlp_dropped_total`。
  - `otlp_logs.rs`：有界队列 `try_send` 失败计入丢弃计数；新增全局退出 flush（watch 信号 → exporter 排空队列并 flush 最终 batch）；`main.rs` 在 graceful serve 结束和超时强退前调用 `flush_on_exit`。
  - SQL timer 嵌套：`list_events_with_lineage` 不再嵌 `events.lineage`/`sessions.get` 计时（直接读 epoch，归 `events.list` 总计时）。
  - `hub-sla.py`：缺样本（timeline/snapshot/ping）判失败；`# HELP/# TYPE` 前导空格判失败；`--lag-window-seconds` 可配聚合时间窗；新增 `--self-test` 合成 fixture（健康/慢/缺样本/前导空格）并接入 `check.sh` 4d 步骤与 CI。
  - 验证：`berry-hub --lib` OTLP 5 测、`metrics_contract` 2 测、`berry-store` sql_metrics、`hub-sla.py --self-test` 全绿。
- **`2.2-W0-08` 工程底座（完成，`40c86958`）**：
  - 根 `rust-toolchain.toml` 钉死 `1.97.0`（components rustfmt/clippy, target wasm32）；`rust-check.yml`/`rust-release.yml` 同步 `toolchain: 1.97.0`；`check-architecture.sh` 新增 A7b 校验工具链一致、A3 禁 overrides、A7 正则支持 3 段 Action（`gradle/actions/setup-gradle`）。
  - `next-migration.sh`（MAX+1 分配 + dry-run/`--create`/`--self-test`）；`check-merge-swallow.sh`（最近 24h 新增文件在合并中净删无 `Revert` 声明阻断 + 沙盒自测）；`check-retired-dirs.py`（4 个已退役旧 TS 目录 0 文件/0 引用扫描 + 自测）；`check-plan-doc-shas.py`（计划文档提交 SHA 可达校验，CI fetch-depth:0 运行 + 自测）。
  - `check-env-docs.sh` 升级：`--generate` 由生产源码字面量生成 `rust/docs/env-vars.gen.md`（185 个变量，忽略 `env_remove`、截断到顶层 `#[cfg(test)]`、合并 architecture.md §4 说明）；默认检查生成物新鲜度 + 文档覆盖；自测接入 `check.sh` 4b。
  - `architecture.yml` imports job 强制：`check-pitfalls.test.ts`、`check:pitfalls`、`gen-web-parity-baseline.py --check`、退役目录/计划 SHA/env 文档/合流防吞没自测；重新生成 web parity 基线（143 routes/21 SyncEvents/3 stream）并修 `SidePaneTabBar` 定时器字面量使坑规则 0 findings；`check-pitfalls.test.ts` 同步 `machine_capacity` 协议枚举。
  - `rust-check.yml` MySQL service 升 `mysql:8.4`。
- **`2.2-W2-07` 磁盘硬帽与指标（`52090071`）**：
  - 新增 `BERRY_BLOB_MAX_TOTAL_BYTES`（默认 `0` 不限，生产建议 15 GiB）；`BlobStore::with_max_total_bytes` + 共享 `lock_quota` 串行门；简单上传与分块上传 complete 写入前检查配额（同 sha 去重不计入），超限先 `prune_expired_files(now, pinned=0)` 并删除无引用过期 blob，仍超返 **507 `blob_quota_exceeded`**（含 `limitBytes`/`usedBytes`/`neededBytes`）。
  - `/metrics` 增 `berry_hub_blob_bytes_total`（扫描内容块目录，1s 超时 best-effort）与 `berry_hub_file_transfers_total{kind="upload|chunk|complete|download|deliver"}`（有界静态基数）。
  - 新增带库测试 `files.rs::blob_quota_reclaims_expired_then_507_and_metrics_report_usage`（过期回收后放行、仍超 507、同 sha 去重免费、metrics 数值）；`files` 8 测 + `metrics_contract` 2 测全绿；`protocol-v1.md` 补配置/507/Range 文档。
  - 剩余（2.3/2.4/发布）：Android/iOS 原生 FileCard、Phase 3 外链/BlobBackend（排 2.4）、5×200 MiB 并发 RSS 压测实跑与生产部署收据。

**第六轮增量（W0-06 完成 + W3-05 A3 清零，`c461780d` / `f197ead6` / `91a8273a`）**：

- **`2.2-W0-06` 完成**：
  - `check-architecture.sh::rust_prod_lines()` 改为只认顶层 `^#\[cfg(test)\]`（嵌套 `#[cfg(test)]` helper 不再截断计数）；`architecture-limits.json` 增禁 overrides 守卫；A7 正则支持 3 段 Action；A7b 校验根 `rust-toolchain.toml`=1.97.0 与 `rust-check.yml`/`rust-release.yml` 一致。
  - 全仓严格 clippy `cargo clippy --locked --workspace --all-targets -- -D warnings` **0 告警**（`c461780d`/`f197ead6` 清掉无用 format、生命周期、冗余闭包、参数过多、match 简化、tests 后 item、大枚举、collapsible if、Default 后赋字段等告警）；CI 已有 nextest/cargo-audit/UniFFI 绑定校验/strict clippy/mysql:8.4（本轮由 8.0 升 8.4）。
  - 协议公共枚举 31 个全部加 `#[non_exhaustive]`（`91a8273a`），在 `berry-domain`/`berry-client-core`/`berry-store`/`berry-hub` 补 4 处未知 payload/outcome 兜底；schema 生成无差异；browser wasm 重建新鲜（指纹 `35464e7842ec…`）；protocol 87 / domain 28 / client-core 15 单测全绿。
- **`2.2-W3-05` 部分推进**：`berry-hub/src/relay.rs` 2,631 生产行拆为 `relay.rs`（路由主体 1,316 行）+ `relay/limits.rs`（336）+ `relay/machine.rs`（686）+ `relay/body.rs`（315），全仓 Rust 生产文件 **0 个 >1,500 行**（`ws_runner.rs` 1,472、Web `useSSE.ts` 1,499 仍贴线）；relay 单测 14 + `model_relay` 13 + `relay_via_machine` 9 全绿。剩余：`rescue.sh` 适配 `berry-shim` 守护 + OOB 实机演练留账。

**第七轮增量（主线收敛：生产 tip 合流锚点 + `rust-rewrite` 退役）**：

- **生产 tip `71005e13` 并入 `main` 历史（`8af48805`）**：用 `-s ours` 保留 main 较新的 2.2 树并把 `71005e13` 变成 `main` 祖先（满足 `deploy-guard` 的“线上构建必须是待上提交祖先”），合并说明声明 `Revert` 以通过 merge-swallow 门禁；生产独有且 main 缺失的 queued-wait 交接时钟修复另行移植（`db3f67d6`）：`ActiveTurn.waiting_since_ms` 在 dispatch/steer/reconcile/hello/hydration 处填充，`turn_notices` 以 hand-off 计等待延迟、不再从 epoch 0 起算；补 `queued_wait_ms` 单测；`hydrate_active_turns` 抽出 `state_hydrate.rs` 保持 A3 ≤1,500 行。生产线的 22 个提交其余均为 main 已有平行等价提交（模型选择器 channel summary 等保留在历史 `71005e13` 分支点，可随时从历史取回）。
- **部署/CI/文档统一指向 `main`（`570d4b01`）**：`deploy-hub.sh` / `deploy-runner.sh` / `deploy-web.sh` / `lib/hub-ssh.sh`（`hub_tip()` 读 `refs/heads/main`）/ `selftest.sh` 夹具分支、`.github/workflows/rust-check.yml` push 分支、`AGENTS.md`、`rust/deploy/README.md`、`rust/docs/development.md`、`rust/docs/quickstart.md`、`rust/docs/model-gateway.md` 全部由 `rust-rewrite` 改为 `main`；`rust/deploy/scripts/selftest.sh` **30 项全绿**，`check.sh --quick` 全绿。
- **远端 `rust-rewrite` 退役**：验证 `origin/rust-rewrite`（`3d702e09`）与生产 `71005e13` 都是新 `main` 祖先，随后删除远端 `refs/heads/rust-rewrite`；后续唯一远端主线 = `main`。本地旧 `rust-rewrite` 分支名仅留在旧工作树，不再推送。

---

**第八轮增量（W0-07 完成 + W0-10/W0-11 收口 + W0-09 核心加固 + P11 专项集测）**：

- **`2.2-W0-07` 完成（`6729224a`）**：`rust/crates/berry-client-wasm/pkg/` 与 `pkg.source-hash` 从 git 移除并 gitignore；`build-wasm-pkg.sh` 内容寻址缓存（默认 `~/.cache/berry/wasm/<source-hash>/`，`BERRY_WASM_CACHE_DIR` 可覆盖；`--ensure` 指纹一致跳过、命中缓存物化、未命中才编译并写缓存）；`check.sh`/`rust-check.yml`/`webapp.yml`/`deploy-web.sh` 全部改为生成后跑 fresh/size 门禁，CI 以源码指纹作 actions/cache key；本地缓存 miss→hit 与 D10 体积门禁验证通过；`cargo` 目标 wasm 构建无 `.wasm` 入库。
- **`2.2-W0-10` / `2.2-W0-11`（`b604ec5f`）**：PWA `/version.json` no-store 轮询仅在 build 变化时触发 `registration.update()`；`web-swap.sh` 验 200/no-store/gitSha 与部署 commit 匹配；三部署脚本显式拒 `-dirty`；健康卡片抽为 `MachineHealthCard` + `MachineCardViewModel`，并入 `/settings/machines` 删除 `/settings/health`，补离线/无数据/过期态与手动刷新，Hub `MachineDto.health` 顶层下发（缺项 null，单测覆盖），Android `MachinesScreen` 消费同源 health；`settings` 相关 Web 测试 169 条 + typecheck 通过。
- **`2.2-W0-09` 部分（`939ad592`）**：`sensitive_paths` 拆两张策略（凭据黑名单含 `.berry-rust`/`*.credentials.env` 全机生效 vs `$HOME`/系统目录仅作自动放行判断）；outbound/file_put/display_image 改用凭据黑名单；`local_fs.rs` 执行 read 黑名单、list 500/5s/4 并发/inode 防环/symlink loop、父目录 symlink 解析；Hub 映射 `permission_denied` 403 / `symlink_loop` 400；子进程 `SUDO_ASKPASS=/bin/false`；`WorkspaceBrowser` 空 roots 默认浏览 `/`，Router 任何机器可浏览；`rescue.sh` 移除 `--cwd`。剩余：`W0-02` per-machine 隔离切流与 OS 授权引导实机收据。
- **`2.2-W2-07` 专项集测**：`tests/files.rs` 新增 `download_ticket_range_206_and_cross_namespace_404`（Range 206/416、跨 namespace 404、票据下载/篡改 401）；本地无 MySQL 时按既有约定跳过，CI 带库执行。

---

**第九轮增量（W3-05 rescue 适配 shim + W0-04 异地加密备份 + W0-01 去重模板 + W0-03 ping 队列）**：

- **W3-05 救援适配（`785aa4de`）**：`rescue.sh` 的 `restart-runner` 优先 `launchctl` shim 标签 / `systemctl berry-runner-ab.service`，兜底按 `slot-state.json` 选 `berry-shim run`，并移除 `--cwd`；`runner-status` 追加 shim socket 与 slot-state 快照。
- **W0-04 异地备份（`81bec513`）**：`backup.sh` 接 `age` 加密 + `rsync` 异地同步 + 滚动保留；`--no-tablespaces` 消除 PROCESS 警告；blob tar 并发竞态处理；`selftest.sh` 32 项通过；生产配置与 restore-drill 实跑待运维执行。
- **W0-01 去重模板（`bd93d64f`）**：`DedupeSpec::render_key` + domain `dedupe_key` 接线 `notification_state_claim`；protocol/domain 单测与 hub notice_planner 8 测通过。
- **W0-03 ping 队列（`bd93d64f`）**：`ping_enqueued` 改 `VecDeque`、`try_send` 失败会计并暴露 `berry_hub_runner_ping_send_dropped_total`。

---

**第十轮增量（W0-02 查询串兼容窗 + 客户端迁移，`1464355e`）**：

- Hub：`BERRY_ALLOW_QUERY_TOKEN=allow|warn|deny`（默认 `warn`）及四类入口（runner WS、client WS、terminal WS、SSE HTTP）强制；`deny` 返 401 `query token authentication is disabled...`；`/metrics` 暴露 warning/denial 计数供 24h 归零观测。
- Runner：`ws.rs` 的 hub URL 不再含 `?token=`，仅用 `Authorization: Bearer`；`mcp_http.rs` 拒绝 query token，仅认 Bearer（Pi bridge 本就走 header + token file）。
- Client Core：原生 `connect_split_with_token` 支持 Bearer header；`client/loops.rs` 与 `terminal.rs` 使用 stream-ticket 优先、失败回落 header；`ws_browser` 移除 token URL 拼接，仅用 ticket。
- 验证：`cargo check -p berry-runner -p berry-client-core -p berry-hub`、runner mcp_http 3 测、client-core 15 测、runner ws 5 测、strict clippy（三 crate `--all-targets -D warnings`）通过；`check-env-docs.sh --generate` 186 变量一致。
- 仍剩：冒烟/终端 TS 脚本与 Web core-bridge `?token=` 迁移；per-machine 凭据/RBAC/Extractor/legacy admin/密钥白名单；生产 `warn` 24h 观测与切 `deny` 收据。

---

**第十一轮增量（W1-04 密钥环 v1||kid 轮换 + W0-02 冒烟脚本迁 Bearer，`f8819085`）**：

- **W1-04**：`berry-hub::model_keys::KeyCipher` 新增 `v1||kid||nonce||ciphertext` 格式与 `BERRY_SECRET_KEY_PREVIOUS` 旧钥打开窗口；legacy `nonce||ciphertext` 继续可读；`state.rs` 接入；model_keys 4 单测 + strict clippy 通过。
- **W0-02**：`rust/deploy/scripts/host/hub-smoke.py` 与 `rust/scripts/load-smoke.ts` 不再把 token 放 URL，改 `Authorization: Bearer`；env-vars.gen 增至 187 变量。

---

**第十二轮增量（W0-01 permission/question + 真实 agent.notify 入 Outbox）**：

- `c98e9c64`：`should_notify` 放行 `permission.requested`/`question.requested` 的 `Started` 生命周期（`Resolved` 仍 inline），planner 统一走 durable Outbox 与 `key_template` 去重；新增 domain 单测。
- `ee783615`：`enqueue_agent_notify` 统一构造 `agent.notify` `NoticeRecord`（脱敏 + 10 分钟 hash 去重 + channels 分发出库 + `notice_wake`）；MCP `notify` 与 `session-tools/notify` 两个真实入口接入；旧 `notifier.notify_text_detached` 仅在 `notice_planner=false` 保留。
- 验证：`notice_planner` 8 测、domain 新测、hub strict clippy 通过；剩余：turn.failed/turn.ended 入 Outbox、删 256 槽 mpsc/旧队列、SIGKILL 故障注入。

---

**第十三轮增量（W0-01 turn.failed 入 Outbox，`c5150c83`）**：

- `NoticeState::on_turn_ended`（新文件 `notice_turn.rs`）：`TurnEnded outcome=failed/interrupted` 派生 `turn.failed`（Error 级、`links.errorId/turnId`、params outcome/stopReason、`turn-end:{turn}` 去重键）；`completed` 不产生通知，`cancelled` 派生 `turn.cancelled` 并保持 inline 不通知；domain 测试 + strict clippy + A3 门禁通过。

---

**第十四轮增量（W0-10 移动端构建身份接线，`4b51f6b9`）**：

- iOS：`Info.plist` 增 `BerryBuildGitSha=$(BERRY_BUILD_GIT_SHA)`；`project.pbxproj` app 配置默认 `unknown`；`SettingsView` About 显示 version + build + 12 位 git sha；CI `ios.yml` 构建/测试注入当前短 SHA；`plutil -lint` + `pbxproj-audit.py` 全过。
- Android：`defaultConfig` 增 `buildConfigField(String, "BERRY_BUILD_GIT_SHA", git rev-parse HEAD 或 unknown)`。

---

**第十五轮增量（W0-02 Web core-bridge 迁 stream-ticket，`cea9330a`）**：

- `deriveClientWsUrl` 不再拼 `?token=`（参数保留兼容）；新增 `wsUrlWithTicket` 与 `mintStreamTicket`（Bearer header POST `/api/v1/auth/stream-ticket`，失败投影 `stream_ticket_failed`）。
- `CoreTerminalClient` 每次连接/重连先 mint 30s 单次 ticket 再打开 `?sessionId=&ticket=`；支持同步/异步 minter 注入，mint 失败走 connect-error/重连；`useTerminalSocket` 线程化可选 minter。
- 更新 `transport.test`/`terminal.test`/`terminal-hooks.core.test.tsx` 预期；core-bridge 20 文件 335 测通过、`bun run --cwd web typecheck` 通过。

---

**第十六轮增量（W0-02 Android SSE Bearer header，`dd030223`）**：

- `SseTransport` 新增默认 `openAuthenticated(url,lastEventId,token)`（旧测试替身保持兼容）；`OkHttpSseTransport` 覆盖该实现，把 `Authorization: Bearer <token>` 放请求头。
- `buildEventsUrl` 移除 `token` 参数与 `?token=` 查询项；`SseEngine` 改调 `transport.openAuthenticated(url, cursor, token)`。
- 更新 `SseConnectionTest` 与 `OkHttpSseTransportTest`（断言 header 存在且 URL 无 token）；本机缺 Java Runtime，Gradle 测试待 CI `berry-bot-android.yml` 执行。

---

**第十七轮增量（W1-04 密钥环写格式开关，`989b1f9e`）**：

- `KeyCipher::with_write_v1(bool)` 控制新封存格式：默认构造仍 v1 供直接调用/测试；Hub `state.rs` 读取 `BERRY_KEYRING_WRITE_V1`（默认关）决定生产写 legacy `nonce||ciphertext`，打开始终兼容 `v1||kid` 与 legacy；新增双格式互开单测；env 文档 188 变量。

---

**第十八轮增量（W1-04 在线密钥轮换 API，`25186e3b`）**：

- `POST /api/v1/model-catalog/keys/rotate`（owner only）：`rotate_key_encryption` 读取全部 `model_sources.api_key_enc`，先全量用 `KeyCipher::open`（active + previous）解密，任一失败即返回且不写库；成功后用 `seal_v1` 以 active key 重新封存 `v1||kid` 并逐行 `set_catalog_source_key`，同步刷新内存 `Snapshot.sources[].sealed_key`；返回 `{ok,total,withKey,rotated,unchanged,activeKid}`。
- `KeyCipher::seal_v1` 强制 v1 输出（不受 `BERRY_KEYRING_WRITE_V1=0` 影响）；新增单测；model_keys 5 测 + hub strict clippy 通过。

---

**第十九轮增量（W3-05 rescue OOB 自测，`78cbccaa`）**：

- `rust/deploy/scripts/selftest.sh` 新增 `test_rescue`：临时 HOME/env、假 curl/launchctl/systemctl/pkill/sleep + fake runner；覆盖合法签名 `restart-runner` 兜底启动（无 `--cwd`）、nonce 重放只执行一次、坏签名拒绝并写审计日志、过期命令静默忽略；沙盒全量 **40 项通过**。

---

**第二十轮增量（W2-05 UniFFI 回归 default-members，`80e8f5df`）**：

- `rust/Cargo.toml` 的 `default-members` 增 `crates/berry-client-uniffi`，workspace 默认 clippy/test 与 CI 覆盖该 crate；`cargo test -p berry-client-uniffi` 19 测通过、strict clippy 通过。

---

**第二十一轮增量（W0-02 子进程宿主密钥默认剥离，`bd24839b`）**：

- 新增 `berry-runner::child_env`：`is_host_secret` 纯函数识别 `BERRY_*_TOKEN/_SECRET/_PASSWORD/_API_KEY/_PRIVATE_KEY`、`BERRY_RUNNER_TOKEN/CLIENT_TOKEN/HUB_TOKEN/SESSION_TOKEN/TOOL_SOCK/HUB_MYSQL_URL`、`DATABASE_URL/MYSQL_URL/REDIS_URL`、`AWS_ACCESS_KEY_ID/SECRET_ACCESS_KEY/SESSION_TOKEN`、`GITHUB_TOKEN/GH_TOKEN/CLOUDFLARE_API_TOKEN` 及 `*_API_KEY/*_AUTH_TOKEN` 等；`*_TOKEN_FILE` 路径保留（由桥接显式注入）。
- Claude / Codex / Pi / ACP 四个适配器在 `Command::new` 后立即 `secret_env_keys()` 逐个 `env_remove`；portable-pty 终端用同一策略替换旧硬编码 8 项；worktree git 与 `apply_worktree_env` 同样先剥离再注入 `SUDO_ASKPASS`/worktree 五变量。
- 单测 1 项 + runner 全量 lib 401 测通过、strict clippy 通过。

---

**第二十二轮增量（W0-02 Legacy Admin 降级，`9e4a7d96`）**：

- `auth.rs` 新增 `LegacyJwtClaims` 与 `legacy_jwt_claims_with_secret`；`verify_legacy_jwt_with_secret` 复用该解析。
- `resolve_caller` 对旧 HS256 JWT 不再返回 `Caller::Admin`，改为 `legacy_jwt_caller` 生成的 `Caller::User { scopes:"user", namespace: ns, user_id: uid, token_id:"legacy-jwt" }`，并记录 warn 审计日志。
- 单测覆盖 claims 解析与 `!caller.is_admin()`；`cargo test -p berry-hub --lib auth::tests::legacy_jwt` 通过、hub strict clippy 通过；架构文档 `BERRY_LEGACY_JWT_SECRET_FILE` 行更新。

---

**第二十三轮增量（W0-02 类型安全 Extractor，`9c20993c`）**：

- 新增 `berry-hub/src/extract.rs`：`HumanCaller`（拒绝所有 tool tokens）、`BotToolCaller`（放行 human/bot-tools，拒绝 session/worker tools）、`SessionToolCaller`（仅 session 自身 token，携带 `session_id`）、`RunnerCaller`（runner Bearer/query 策略校验），均为独立 `FromRequestParts<AppState>` 默认拒绝实现。
- 接线：`auth_http::mint_stream_ticket` → `HumanCaller`；`bots_items::list_items` → `BotToolCaller`；`session_tools::{list_jobs,send_notify}` → `SessionToolCaller`；`ws_runner::runner_ws_handler` → `RunnerCaller`（保留 query-token 策略与 401 语义）。
- 4 项 extractor 单测通过；hub strict clippy 通过。

---

**第二十四轮增量（W0-02 Per-Machine Runner 凭据，`ab6cc06d`）**：

- 迁移 `0049_machine_tokens.sql`：`machine_tokens(id, namespace, machine_id, token_hash, created_at, revoked_at)`，按 `(machine_id, namespace)` 绑定、哈希存储、单机可吊销。
- `berry-store` 新增 `machine_tokens` 模块方法与 `MachineTokenRow` 导出。
- Hub `Config` 新增 `runner_auth_mode`（`BERRY_RUNNER_AUTH_MODE=dual|per_machine`，默认 dual）；`RunnerCaller` extractor 支持共享 token（dual）与 per-machine 哈希 + `X-Berry-Machine-Id` 校验；per_machine 拒绝共享 token。
- 新增 `POST /api/v1/runner/auth/enroll`（共享 runner token 或静态 admin token 鉴权，签发 `brm_` 明文凭据一次、仅存 SHA-256、吊销同机旧凭据，返回 machineId/namespace/tokenId）。
- Runner WS 握手发送 `X-Berry-Machine-Id`；CLI 新增 `berry-runner auth enroll --hub <ws…> --token <shared> --machine-id <id> [--namespace]`，写 `auth.json`（0600）。
- `env-vars.gen.md` 更新 189 变量；hub+runner strict clippy 通过、extractor/auth 单测通过、`check-migrations.sh` 48 条迁移（最大 0049）通过。

---

**第二十五轮增量（W0-02 凭据吊销端点 + 模式解析测试，`15ae01fc`）**：

- `DELETE /api/v1/machines/{id}/runner-tokens`（`HumanCaller` + `require_admin`）：调用 `revoke_machine_tokens` 吊销该机全部有效 per-machine 凭据，若在线则从 `state.runners` 移除并 `shutdown.notify_one()` 强制断开当前 runner 连接；返回 `{ok,machineId,revoked,disconnected}`。
- `RunnerAuthMode::parse` 抽为可测函数（`dual` 默认、`per_machine`/`per-machine` 大小写容忍、未知回退 dual 并 warn）；新增单测；hub strict clippy 通过。

---

**第二十六轮增量（W0-02 Per-Machine Auth 集成测试，`78d8640c`）**：

- 新增 `rust/crates/berry-hub/tests/per_machine_auth.rs`：
  - `enroll_binds_machine_and_dual_mode_accepts_both_tokens`：无/错 token 401；共享 token enroll 201 返回一次性 `brm_`；DB 仅存 SHA-256；dual 下共享 token 与 per-machine token（带 `X-Berry-Machine-Id`）均可连 runner WS；错/缺 machine header 401。
  - `per_machine_mode_refuses_shared_token_and_revoke_kills_credentials`：`per_machine` 拒共享 token；admin `DELETE .../runner-tokens` 吊销计数 1；未认证 revoke 401；吊销后 per-machine token 连 WS 401。
- 本机无 MySQL 时按既有约定自动跳过；CI `mysql:8.4` 实际执行。

---

**第二十七轮增量（W0-05 Web 入口 ≤550 KB 与 CI 门禁，`8fc0eae0`）**：

- `web/src/router.tsx`：`SessionList` 改为 `lazyWithRetry` 动态导入（`preloadInTests:true` 保持既有同步测试）+ `Suspense` 轻量回退；`SessionListProps` 从 `SessionList.tsx` 导出，类型导入不入包。
- 新 `web/src/lib/sessionListFilter.ts`：抽离 `MACHINE_LOCAL_AGENT_FLAVORS`/`getSessionDedupKey`/`deduplicateSessionsByAgentId`/`isSidebarEmptySessionStub`/`shouldShowSessionInSidebar`/`prepareSidebarSessions`/`normalizeSearch` + re-export `sessionMatchesQuery`；`SessionListHelpers` 复用并 re-export 保持 API；`useAppBadge`/`sessionReference`/`sharePickerSessions` 改从纯模块导入，斩断入口对 SessionList 组件树的静态拖曳。
- 新增 `web/scripts/check-bundle-size.mjs` + `check:bundle-size` script：按 `dist/index.html` 主入口断言 raw `≤ 550 KiB` 且无 `vendor-voice-*` chunk；接入 `architecture.yml`/`rust-check.yml` 的 `bun run --cwd web build` 后。
- 实测入口 `dist/assets/index-*.js` = **536,475 bytes（523.90 KiB）**；`bun run --cwd web typecheck` 通过；全量 web 测试 **642 files / 8129 passed + 1 expected fail**；更新 `useTerminalSocket.test.ts` 注入同步 `mintStreamTicket` 测试 stub。

---

**第二十八轮增量（W1-04 中继全局在途预算，`cedcd23b`）**：

- `RelayInflight`（`relay/limits.rs`）：由 `Semaphore` 计数，`limit.clamp(1, 10000)`；`try_acquire()` 返回 `OwnedSemaphorePermit`；单测验证突发第 3 个许可被拒、drop 释放后可复用。
- `relay::inflight_middleware` 以 `.layer(from_fn_with_state(...))` 挂到 `/api/v1/relay/{agent}/{gateway}/{*tail}`：进入前取许可，超限立即 429 `rate_limit_error` / `relay_inflight_limit` + `Retry-After: 1`；成功响应把许可包进响应体 `Body::from_stream(unfold(...))`，随流结束或客户端断开自动释放。
- `Config` 新增 `relay_max_inflight`（`BERRY_RELAY_MAX_INFLIGHT`，默认 128），env 文档 190 变量；hub strict clippy 通过。

---

**第二十九轮增量（W2-02 Hub OTA 上传即验签，`e2488fab`）**：

- `berry-hub/src/runner_packages.rs`：新增 `DEFAULT_OTA_PUBLIC_KEY_PEM`（内嵌 `berry-runner/ota-public.pem`）、`parse_ota_public_key_pem`、`verify_manifest_signature`（`ring::signature::ED25519`，支持多 PEM 任一通过；签名缺失/非 64B/解析失败/验签失败均 400 `invalid_ota_manifest`；空 key 列表保留测试/显式关闭语义）。
- `Config` 新增 `ota_public_keys: Vec<String>`（`BERRY_OTA_PUBLIC_KEY_FILES` 逗号分隔 PEM 文件，未设/全读失败回退内置发布公钥），`runner_builds` 上传在 `plan_upload` 后校验 `ota_manifest` 真伪；env 文档 191 变量。
- 单测 `verifies_ed25519_manifest_signature_and_rejects_tamper`（临时 keypair 签名通过、payload 篡改拒绝、异钥拒绝）；e2e `runner_ab` 坏签名夹具改为测试公钥签名（Hub 接受上传，Runner 内嵌生产公钥拒装 409 `upgrade_signature_invalid`）；hub+e2e strict clippy 通过。

---

**第三十轮增量（W0-04 Restore-Drill 沙盒端到端自测，`f651b236`）**：

- `rust/deploy/scripts/selftest.sh::test_restore_drill` 新增沙盒全链路：伪造 `backup/`（mysql gz、blobs.tar.gz 含内容寻址 blob、MANIFEST、SHA256SUMS）、假 `docker`（ps/run/exec/rm/logs + mysql 查询固定回值）、假 `--hub-bin`（Python HTTP 服务在注入 `BERRY_HUB_BIND` 上返回 `/health {"status":"ok","dbOk":true}`）；断言 `restore-drill --hub-bin` 退出 0 且输出 `hub 对着恢复库起来且 /health ok`；selftest 现 **41 项通过**。

---

**第三十一轮增量（W2-05 UniFFI 阻塞清零 + 杀进程恢复 + macos-14 XCFramework CI，`67c7bd17`）**：

- **同步状态机**：`berry-client-core` 的 `BerryClientInner.state` 由 `tokio::sync::RwLock` 改为 `std::sync::RwLock`（临界区短且不含 `.await`，poison 走 `into_inner`），新增同步方法 `snapshot_sync` / `session_view_sync` / `apply_event_sync` / `handle_snapshot_required_sync` / `apply_snapshot_sync` / `apply_snapshot_state_sync`；原 async API（`snapshot` / `session_view` / `apply_event` / `handle_snapshot_required` / `apply_snapshot` / `apply_snapshot_state`）全部保留并委托同步实现，async 调用方零改动。
- **UniFFI 零 `block_on`/`thread::park`**：删除 `berry-client-uniffi/src/helpers.rs` 的 `block_on`（含 `Waker`/`thread::park`）；`lib.rs` 的 `applyEventJson` / `snapshotJson` / `sessionViewJson` / `applySnapshotStateJson` / `handleSnapshotRequiredJson` / `applySnapshotJson` 直接调用 core 同步方法；`berry-client-uniffi/src` 下 `block_on`/`thread::park` 零残留；新增多线程+tokio runtime 内同步调用与 listener 回调重入 2 测。生成绑定（Swift/Kotlin + `android/core/uniffi` 镜像）随文档注释 checksum 变化重新生成，`uniffi-bindings.sh --check` 新鲜。
- **杀进程恢复测试**：新增真子进程 SIGKILL 恢复用例 `kill_process_restart_recovers_sqlite_state_outbox_and_attachments`：子进程写入两个会话事件、整份持久状态与带附件 outbox 后由父进程 `SIGKILL`（不关 SQLite 连接、不 checkpoint WAL）；父进程重开同一库恢复整份状态、会话行与 outbox 附件（含 `commandId`/`fileId`/`filename`/`mime`/`size`），删除条目后再次重开仍持久。`cargo test -p berry-client-uniffi` 23 测通过。
- **macOS-14 XCFramework CI**：新增 `rust/scripts/build-uniffi-xcframework.sh`——强校验 macOS host、`cargo`/`rustup`/`xcodebuild`/`lipo`/`libtool`/`nm`、`aarch64-apple-ios` / `aarch64-apple-ios-sim` / `x86_64-apple-ios` 三 target、各 `libberry_client_uniffi.a` 存在非空与 `lipo -archs` 架构（设备仅 arm64，模拟器 `libtool -static` 合并 arm64+x86_64）、generated 头与 Darwin modulemap、输出 `Info.plist` / 两个 slice / 头文件 / 导出 UniFFI 符号；先在临时目录构建校验通过再原子替换输出，失败不留半成品。`rust-check.yml` 新增 `uniffi-xcframework` job（`runs-on: macos-14`，钉 `1.97.0` + 三 target，构建并上传 artifact）。本机 active developer dir 仅 CommandLineTools（无完整 Xcode）且未装 iOS targets，按约定以 `bash -n`、`shellcheck` 与假工具链 PATH 沙盒跑通成功/失败分支（缺 target、设备串入 x86_64、缺导出符号，失败不落半成品）。
- **门禁实跑**：`cargo test -p berry-client-uniffi`（23 通过）、`cargo test -p berry-client-core --lib`（15 通过；另全量 `berry-client-core` 集测全绿）、`cargo clippy -p berry-client-uniffi -p berry-client-core --all-targets -- -D warnings`、`cargo fmt --all --check`、`bash rust/scripts/check-architecture.sh`（full+staged）、`cargo check --locked --target wasm32-unknown-unknown -p berry-client-core -p berry-client-wasm`、`uniffi-bindings.sh --check` 全绿。

---

**第三十二至三十四轮增量（workflow 并行隔离 worktree 集成：W0-05 / W0-01 / W0-02 / W2-05）**：

- 4 个隔离 worktree 并行实施后 cherry-pick 到主线：
  - `8a82f335` W0-05 物理清理 Web Voice/Dictation/Passkey/Realtime 全量文件与引用；入口 525,331 bytes（513.02 KiB），616 测试文件 7937 passed + 1 expected fail，`web/src` 名含 voice/passkey/dictat/realtime 的文件为 0。
  - `45ec49fd` W0-01 删除 256 槽 mpsc detached 通知队列，统一 durable notice_outbox（session-less alert.generic、global alert push、dedupe_key+channel cooldown）；hub lib 241 测通过。
  - `4813efd2` W0-02 新增 194 条 method/path 全路由鉴权遍历测试 + `BERRY_ALLOW_QUERY_TOKEN=deny` 全入口 401 验证，修复 runner-builds content 先查库后鉴权漏洞；带库/无库各 4 测通过。
  - `67c7bd17` + `3e13c81c` W2-05 client-core 状态锁改 std RwLock + 同步方法，UniFFI 清零 block_on/thread::park（23 测）、新增真 SIGKILL 重启恢复测试、新增 `build-uniffi-xcframework.sh` 与 macos-14 CI job、绑定重新生成并 --check 通过。
- 集成后合并验证：`cargo test -p berry-hub --lib` 241 passed；`cargo test -p berry-client-core --lib` 15 passed；`cargo test -p berry-client-uniffi` 23 passed；`cargo clippy -p berry-hub -p berry-client-core -p berry-client-uniffi --all-targets -- -D warnings` 通过；`bash rust/scripts/check-architecture.sh` full 通过；`bun run --cwd web typecheck/build/check:bundle-size` 通过（entry 525,331 bytes / 513.02 KiB）。

---

**第三十五轮增量（W1-06 Turn Admission 指标补齐，`760c2730`）**：

- `/metrics` 新增 turn admission 指标（best-effort 1s DB 查询，DB 不可用回退 -1/空）：`berry_hub_turn_jobs{phase=...}`、`berry_hub_turn_queue_depth`、`berry_hub_turn_accepted_not_started`、`berry_hub_turn_lease_expired`、`berry_hub_turn_wait_ms`（平均 queued→first_leased）、`berry_hub_turn_wait_ms_count`、`berry_hub_turn_slots_capacity`（在线 runner 宣称槽位和）、`berry_hub_turn_slots_occupied`（active_turns 数）；hub strict clippy 通过。

**第三十六轮增量（W1-03 command_id 收据关联，`3d6303a9`）**：

- 迁移 `0050_turn_jobs_command_id.sql` 给 `turn_jobs` 增 `command_id` 与索引；`TurnJob` 增可选 `command_id`（schema/wasm 同步）。
- hub 直接/排队派发 offer 贯通 `command_id`（排队行先建后补绑）；runner `accepted` 收据经纯 reducer 把 `Leased→Accepted`；`duplicate` / 未开始 `applied` 收据先以 `duplicate_prompt` 结束账本任务、再结算旧占位，避免被判成普通取消。
- 验证：`berry-store` `turn_jobs_test` 7 测、`berry-hub` `turn_ledger` 3 测（含并行重复跑）、`prompt_taken` 18 / `queue` 11 / `turn_admission` 2 回归通过；strict clippy、schema 无差异、wasm fresh、架构门禁 full 通过。

**第三十七轮增量（W1-03 主机压力容量，`150d5f47`）**：

- 新增 `berry-hub/src/host_pressure.rs`：解析 `capabilities.hostHealth`（兼容 `cpuPercent`/`load1m`/`cpuCount` 等新旧字段），快照挂在 `RunnerHandle` 上并记录 hub 接收时刻；120s 过期不降容。
- 纯函数 `effective_capacity`：高压（CPU≥90% / 内存≥92% / load1≥1.5×核）减 1 槽；严重压（CPU≥97% / 内存≥96% / load1≥2×核）减半向下取整，保底 1 槽。
- 准入/等待/指标/账本统一用有效容量：排队等待仍报 `machine_capacity`（busy 夹到 capacity 内，不会出现 16/15）；任务账本 `blocked_by=machine_pressure`；`/metrics` 的槽位容量求和有效容量。
- `runner.heartbeat` 收到 hostHealth 后更新句柄，有效容量变化时先回执心跳、再进 `queue_gate` 重跑调度并刷新等待态。
- 门禁：`host_pressure` 4 单测、`turn_admission` 3 测（新增压力排队→心跳恢复）、hub lib 245、availability 3 / queue 11 / metrics_contract 2 / heartbeat 回归通过；strict clippy、架构门禁 full 通过（state.rs 压回 1,499 生产行）。

**第三十八轮增量（W1-03 账本准入权威，`0051` + hub scheduler）**：

- 迁移 `0051_turn_jobs_seq.sql`：`turn_jobs.job_seq` 自增唯一列；store 队首查询与机器可调度查询按 `job_seq` 稳定 FIFO（同毫秒入队不再受随机 `job_id` 影响）。
- store 新增 `count_in_flight_turn_jobs_for_machine` / `list_in_flight_turn_jobs_for_machine`（join sessions 按机器归集 leased/accepted/running/cancelling）。
- hub `schedule_machine_locked`：先回填每个旧队列头的 ledger job 并清理已 invoked 的陈旧队列行；候选与顺序取自 ledger；槽位占用 = ledger 在途数与 `active_turns` 镜像取大；ledger 查询失败才回落 legacy 队列调度。
- `ws_runner` hello 无 `activeTurns`（旧 runner 不报回合）时，`reconcile_hello_without_reported_turns` 关闭旧连接遗留 in-flight job 后重新调度，队列恢复推进。
- 门禁：store 8 测、`turn_admission` 4 测（新增 ledger 租约无镜像独占槽位）、`prompt_taken` 18 测、queue 11 / turn_ledger 3 / session_tasks 1 / session_fence 3 / session_archive_delete 10 通过；strict clippy、架构门禁 full、迁移校验（最大 0051）通过。

**第三十九轮增量（W1-03 lease 续租 / conn_id 绑定）**：

- 协议：`TurnJobState::{Accepted,Running,Cancelling}` 增 `conn_id` 与 `lease_expires_at_ms`；`TurnJobAction::Offer` 增 `conn_id`；新增 `TurnJobAction::Renew { lease_ttl_ms, conn_id }`（reducer 不 bump revision）；`TurnJobState::lease_conn_id()/lease_expires_at_ms()` 读辅助；schema 与 wasm 重建同步。
- store：`job_columns`/`row_to_job` 全阶段持久化 `conn_id` 与租约到期时刻（Accept/Start/Progress 不再清掉）；`apply_turn_job_command` 五重围栏继续保护 Renew 并保留 revision；新增 lease 跨阶段/续租持久化测试。
- hub：`LEASE_TTL_MS=90s`；direct/queued offer 写入真实 `runner.conn_id`；`accepted` 收据后续租；`turn.started`（含 hello 恢复的 Running）用 hub 时钟续租并 adopt 当前连接；队列 reconciler 每 30s 执行 `renew_online_machine_leases`——在线机器续租全部 in-flight 租约，旧连接已过期且仍停在 leased/accepted 的租约以 `Interrupted/lease_expired` 关闭，解除会话单飞阻塞；`/metrics` 的 `lease_expired` 字段从此反映真实情况。
- 门禁：protocol 90 / domain 39 / store 9 / hub ledger 4（含 renewal sweep 与 conn/expiry 断言）/ turn_admission 4 / prompt_taken 18 / queue 11 通过；strict clippy、schema check、wasm fresh、迁移校验（最大 0051）、架构门禁 full 通过。

**第四十轮增量（W1-03 交互预留 / background aging）**：

- `machine_admission.rs` 新增纯函数 `order_jobs_for_admission`（等待 ≥ `BACKGROUND_AGING_MS=60s` 的 background 提到最前；交互随后；新 background 最后；同 tier 按 `queued_at_ms` 且稳定排序保留 ledger `job_seq`）与 `background_may_take_reserved_slot`（多槽机最后一槽保留给交互；background 仅老化满 60s，或机内无交互等待且等待满 `BACKGROUND_RESERVE_GRACE_MS=10s` 才可用）。
- 调度器对有效容量 ≥2 的机器应用保留槽规则；direct 派发路径新增 `machine_can_admit_prompt`（新 background 不得直取最后一槽，交互照常直进）；不改变单槽/无限容量机器原有语义。
- 测试：3 条策略单测（aging 排序、同时间戳稳定、保留槽/宽限/老化）+ `turn_admission` 2 槽机集成测（task 取首槽 → task2 排队 → 交互直进保留槽 → 交互结束后 background 仍需宽限 → 首槽释放后 background 派发）；hub lib 248、turn_admission 5、prompt_taken 18、queue 11、turn_ledger 4 回归通过；strict clippy、架构门禁 full 通过。

---

**第三十六轮增量（workflow 核心冲刺：W1-03 零复制 / W1-05 真流式 / W2-01 berry-tools / W1-04 独立 Relay WS / W1-06+W0-01 告警与 SIGKILL）**：

- `72a55d42` W1-03 zero-copy `session_epoch_cuts` fork/rewind：新增 `store/src/{lineage.rs,lineage_events.rs,lineage_tx.rs}`，fork/rewind 不再复制 `session_events`（fork 0 行、rewind 仅记 cut），全部事件读路径血缘化（分页/游标/transcript/tool lookback/thinking/active streams/visible/未读/turn stats/snapshot/rebuild/fork-at-message）；投影尾部克隆/逻辑 cut 折叠、files facet blob 还原；append 继承 id 幂等、delete/GC 引用计数、prune 保护；兼容旧物理复制数据；新增 `epoch_cuts_zero_copy_test.rs` 7 项 + lineage 单测；store lib/hub lib/fork_rewind/clippy/architecture/migrations 通过。
- `a802ad8a` W1-05 真流式 4×4 模型网关：`model_gateway/stream/` 增量解析 SSE/NDJSON/JSON 与逐事件 4×4 协议转码，替换 `response.bytes().await` 整包缓冲；保留 10s keepalive、先等上游 status 再 200 SSE、错误原状态/原生信封、reqwest 共享超时/32MiB body、取消 drop 上游、同协议 passthrough；新增 16 Golden Codec + 4×4 TTFT≤500ms + 错误状态/取消/>6MiB/NDJSON 测试；runner model_gateway lib 43 + integration 8 通过、clippy/architecture 通过。
- `70fa6e8c` W2-01 `berry-tools` 单一工具源：新 crate 26 工具 schema/描述/权限/审批/Hub 路由元数据，`berry-mcp` 兼容薄壳；Hub `mcp_http/session_tools/peer_tools/tasks/files/mode_goal/machines`、Runner `session_tools/bot_tools/mcp_bridge/ToolTransport/Codex` 与 CLI 全从单一源派生并补齐 `bot_task`/`local/ping`/写操作/spawn_peer 首消息/`local/display_image` 上传；修复 ACP 温态 `ToolTransportConfig.turn_id` 使用 `Arc<Mutex<String>>` 每轮更新 + `warm_dsh_turn_two_berry_ask...` 端到端；tools 6 / cli 4 / hub lib 243 / runner lib 403 等测试与 clippy/architecture 通过。
- `0bb5eb6a` W1-04 独立 `/ws/v1/runner-relay`：协议 `RunnerCapabilities.separateRelayWs`（schema 同步）；Hub `AppState.relay_conns` 按 control conn_id 注册 + `relay_ws.rs` 独立 handler（RunnerCaller/per-machine + `X-Berry-Machine-Id` 校验）+ `hub.welcome` 声明；relay lane 优先独立连接、旧 Runner 自动回落控制连接 `relay_tx`；Runner `relay_link.rs` 并行独立 relay WS + 重连/回落；relay open/req_chunk/chunk/end/failed/abort 固定同一连接、保 fencing/亲和/现有 E2E；新增 relay_via_machine/auth_traversal/runner `relay_separate_ws` 等测试；protocol/hub/runner lib、relay 集成与 schema/wasm/architecture 通过。
- `2a81508c` W1-06 + W0-01：alerts.rs 新增 turn_jobs 队列深度（≥10×2 tick）/槽位饱和（≥90%×2 tick）/lease 过期三类告警（固定 key、15 分钟冷却、有界 4096、DB 失败不耗冷却）；`tests/alerts.rs` 新增冷却/重复告警/饱和计数测试；`tests/metrics_contract.rs` 新增 turn admission 指标契约；新增 `tests/notice_outbox_sigkill.rs` 真实 spawn hub → runner.event P0 Notice → sink 挂起 held → SIGKILL → 重启新 hub 回收 held 并恰好一次送达；带库全部通过，hub strict clippy/architecture 通过。

**第四十一轮增量（W1-03 steer 账本闭合 / 删除级联 / 多机隔离，`+` 扩展矩阵）**：

- reducer `TurnJobAction::End` 允许关闭 `Queued` 任务（`started_at_ms=None`），供 live steer 吸收型提示收敛；domain 新增 `end_may_close_a_queued_job_without_a_start_clock`。
- hub `turn_ledger.rs` 新增 `retire_steered_turn_job`（fallback steer cancel 发出成功后把旧 in-flight 任务以 `Cancelled/superseded` 结束）、`offer_steered_prompt`（发新 prompt 前 Offer 新任务；发送失败走 `on_prompt_requeued`）、`on_prompt_steered_into_turn`（live `hub.steer` 成功后把排队任务以 `Completed/steered_into_active_turn` 关闭，避免陈旧 `queued` 头阻塞后续调度）。
- store `delete_session_cascade` 删除 `turn_jobs` 并纳入 `ArchivedSessionPurge.turn_jobs` 计数（新增 store 测试）。
- 新增 chaos/矩阵测试：live steer 后下一 prompt 正常派发（`queue.rs`）、两机槽位互不隔离（`turn_admission.rs`）。
- 门禁：domain 41（含新增）/ protocol 90 / store 11 / hub queue 12 / turn_admission 6 / turn_ledger 4 通过；wasm 重建 fresh、schema 无差异、strict clippy、架构门禁 full、迁移校验（最大 0051）通过。生产迁移预检 `deploy-hub.sh --check-only` 已过：将新打 0048–0051（生产当前 46 条逐一对得上）。

**第四十二轮增量（W1-03 ledger 会话单飞进入 direct/wait 读路径）**：

- `turn_ledger.rs` 新增 `in_flight_job_for_session` / `has_in_flight_job`：直接查询 ledger 中该会话的 in-flight job。
- `http.rs` direct 派发不再只看 `active_turns` 镜像：`session_turn_held = active_turn || ledger.has_in_flight_job(...)`，镜像缺失（hub 重启尚未 hydrate / 镜像丢写）时第二个 prompt 仍留在队列而不是并发派发；`enqueue_for_session` 的 `blocked_by` 同样先看 ledger in-flight 记 `SessionTurn`。
- `queue_wait.rs` `compute_prompt_wait` 在镜像无 active turn 时回落 ledger in-flight job：`session_turn_held=true`，并从 job `started_at_ms` 生成 `agent_turn` 的 `turnStartedAt`（不再误报 `dispatching`）。
- 测试：`turn_admission` 7 测新增「仅 ledger Running job、无镜像 → 第二 prompt 排队且 wait=agent_turn/turnStartedAt」；hub lib 254、queue 12、turn_ledger 4 通过；strict clippy、架构门禁 full 通过。

---

**第三十七轮增量（workflow 重核冲刺：W1-07 / W1-01 / W1-02 / W3-01 / W2-08 / W1-08）**：

- `36dae23c` W1-07 6 大 Presenter + 增量 TimelinePatch：`berry-client-core::presenters` 新增 TimelineRenderModel + 强类型 TimelinePatch（AppendText/UpsertItem/RemoveItem/ToolInline/Streaming/Usage/Status/Reset，headSeq 对齐 reducer seq）、SidebarViewModel、ComposerCapabilityModel、InteractionPresenter、DraftsOutboxPresenter/TurnView/PromptWaitView、PushDecoder；Wasm 新增 TimelinePresenterWasm + 自由函数并保留旧 API；UniFFI 新增强类型 TimelinePatchFfi/TimelinePresenterFfi 并重生成 Kotlin/Swift 绑定；core golden 10 + wasm 3 + uniffi 2 测试通过。
- `e4007270` W1-01 唯一 reducer：`berry-domain::projection` 收口 78/78 零 I/O SessionProjection + 规范 DTO；store 投影改薄兼容 re-export、client-core/wasm 共享；`affects_transcript` 委托 `event_class`；新增全 78+未知事件 trace、domain/store/client-core/wasm 零差异交叉回放、6 条分歧回归、有界集合校验、cancel/steer/timeout/generation-lease admission matrix；protocol/domain/client-core/wasm/store 全测试通过。
- `450a47ae` W1-02 Wasm 瘦身：手写 `BerryEventPayload` 流式反序列化清零 `ContentDeserializer`（0 符号/0 B）；wasm 去 broadcast/ClientState serde 与 localStorage 整状态持久化（仅留 outbox）、live event 按值移动免 clone、NoticeData 手写紧凑解码、keyed_sort 单态共享并去冗余排序；裸核实测 raw=1,406,710B / gzip=428,276B（≤420 KiB）。集成 W1-07 Presenter 后当前 Wasm raw=2,128,753B / gzip=592,354B（interim ceiling 600,000B；≤520 KiB 终态待后续压缩切片）。
- `cfe3eb15` W3-01 旧 MCP 胶水清零：物理删除 runner 6 个旧 MCP 文件 `bot_launch/bot_tools/bot_tools_peers/mcp_bridge/mcp_http/session_tools`（4310 行）与 `berry-mcp` crate；清理 `berry-tools` legacy 工具顺序/`to_bridge_wire`、`BERRY_SESSION_TOKEN` 与旧 bridge env（代码/活文档 0 命中）；新增 `tool_guidance.rs` 四端引导（Claude `--append-system-prompt` + Bash(berry:*)、Codex developerInstructions、ACP mcpServers=[] + 首轮引导、Pi extension 原生 change_title，无 MCP server/明文令牌）；ToolTransport 增 agent flavor/hub_url/set_hub_url/display_image；更新架构/protocol/env 文档（183 变量）；runner 412+、hub 251、tools 6、cli 4、plugin 9、四端引导集成测试通过。
- `9d87a2c6` W2-08 双活排水：Hub `runner_route.rs` drain 模式等待旧代 in-flight + 超时强制切流；新 active 代际直连时主动将旧 active 迁 drained 并下发 `hub.drain`；draining 上限 2、candidate/draining 亲和、TurnStarted 绑定来源 conn；Hub 重启/hello 保留 draining turn；旧代 turn 不占新代容量；新流量（prompt/PTY/取消）只走 active；TurnJob lease 续约保留 live draining owner；runner/shim 上报 `rollbackFromGeneration`，修复 promoted 候选确认窗崩溃自动回滚 lastGoodSlot，Hub 接受旧代恢复 active 并持久化 activeGeneration；新增 runner_ab 集成 3 条（编译通过，带库跑在 CI）。
- `27ff214d` W1-08 删除 Hub 直连回退：删除 `relay.rs` `send_direct()` / `Opened::Direct` / `direct_pieces` / `RelayRoutes` / `probe_hub_reach` / `relay_http` 及死代码；所有中继统一经服务 Runtime 内置网关（gatewayRoutes + `hub.relay_open` 到 `127.0.0.1:18790` + relay token + `x-berry-source-id`）或可代发机器；pinned 只走固定机；无可用机器/ Runtime 离线 503 `gateway-offline`，Runtime 连不上网关 502 `gateway-unreachable`，首字节超时 504；修正 runner claude_adapter/session_resume 陈旧 relay URL 断言；hub 254+ / runner 413+ lib 测试、relay/model_relay 集成与 workspace clippy/fmt/architecture 通过。

**第四十三轮增量（W2-07 收口：5×200 MiB 流式 RSS 压测 + Phase 3 `file_share_links` 外链/审计 + Web/Android/iOS FileCard 与系统分享）**：

- 流式 RSS 压测：`tests/files_rss_stress.rs`（无 `BERRY_TEST_MYSQL_URL` 或 `BERRY_FILES_RSS_STRESS!=1` 自动跳过）+ `rust/scripts/files-rss-stress.sh`（自动探测本地 MySQL，跳过时 exit 0）；直接写 200 MiB 内容寻址 blob → 5 路并发 `GET /api/v1/files/{id}/content` 用 `bytes_stream()` 小缓冲消费，采样线程 10ms 记录进程 RSS 峰值；实测 `RSS_RECEIPT W2-07 status=PASS concurrency=5 file_bytes=209715200 total_bytes=1048576000 baseline_rss_mib=42.30 peak_rss_mib=45.84 delta_rss_mib=3.55 limit_mib=30`（阈值 `< 30 MiB`，整包缓冲会增 ~1000 MiB）。
- Phase 3 数据/存储：`rust/scripts/next-migration.sh --create file_share_links` 分配迁移 `0052_file_share_links.sql`（`file_share_links` 表：唯一 `token_hash`、`expires_at`、`max_downloads`、`download_count`、`revoked_at`、`created_by_user_id`，纯增量）；`berry-store::file_shares`（`insert/get/get_by_token_hash/list/consume_file_share_download/revoke_file_share_link`）+ `list_hub_audit_for_target`。
- Hub API（`files/share.rs`，`files::router()` 从 `http.rs` 迁出保 A3）：`POST /api/v1/files/{id}/share`（默认 24h / 上限 7d、不得超过文件自身过期时间、`maxDownloads` 1..=100000；明文 `shr_` token 仅返回一次、库内只存 sha256；`url=/s/{token}`）、`GET .../shares`（无 token/hash）、`DELETE .../share/{shareId}`（幂等撤销）、`GET .../share-audit`（`hub_audit` 的 `file.share.*`，含 create/revoke/download，绝不带 token）、公开 `GET /s/{token}`（404 `share_not_found` / 410 `share_revoked|share_expired|share_exhausted` / 404 `file_not_found`；原子扣减下载次数；复用流式 64 KiB + Range 206/416 响应，`?inline=1`/`?download=1`）。
- 协议/文档：`berry-protocol` 新增 `CreateFileShareRequest`/`FileShareLinkDto`/`CreateFileShareResponse`/`FileShareLinkResponse`/`FileShareListResponse`/`FileShareAuditResponse`，schema 重生成；`protocol-v1.md` 补端点、错误码与 Phase 3 说明；env 文档补齐 runner 两个签名变量。
- 集成测试：`tests/files.rs::file_share_links_lifecycle_scope_audit_and_public_download`（带库实跑通过）覆盖 scope 拒绝、默认 24h、文件过期夹取、仅存 hash、公开下载/Range 206、`maxDownloads=2` 后 410、撤销/幂等/410、过期 410、未知 token 404、跨 namespace 404、审计 create/download/revoke 与 admin `hub/audit` 可见、删文件后 404；`auth_traversal.rs` 路由清单纳入新端点及 `/s/{token}`。
- Web：`DeliveredFileCard` 增「复制限时链接」+ 生成后显示有效至/复制/撤销；API client 增 `createFileShare`/`listFileShares`/`revokeFileShare`（URL 解析为绝对）；新增 `clientFileShares.test.ts` 4 测 + `DeliveredFileCard.test.tsx` 3 测通过（相关 `artifact-file.test.ts` 3 测同绿）。
- Android：`core:protocol` 新增共享契约 `DeliveredFileCard`（解析 `delivered-file`/`artifact.file`、徽标/大小/过期/预览/`shareUrl`）+ JUnit `DeliveredFileCardTest`（5 测）；app 新增 `DeliveredFileCardView.kt`（Compose 原生 FileCard）与 `DeliveredFileSystemShare` 系统分享/打开 Intent（本机无 Java Runtime，Gradle 测试待 CI）。
- iOS：`BerryProtocol` 新增 `DeliveredFileContent`/`DeliveredFileBlock`（`ChatBlock.deliveredFile`）贯通 `NormalizeAgent`/`ReducerTimeline`/`FixtureProjection`；`BerryClient::FileShareEndpoints` 增 download-ticket/patch/create/list/revoke；`DeliveredFileCard.swift` 共享展示契约 + `DeliveredFileCardTests`（5 测）；app 新增 `DeliveredFileCardView.swift`（SwiftUI 原生 FileCard + `UIActivityViewController` 系统分享 + 复制/撤销链接）与 `DeliveredFileService`，接入 `ChatBlockCard`/`ChatModel`/`ChatView`；`swift build --target BerryProtocol --target BerryClient` 通过（本机 CLI 工具链无 `Testing` 模块，Swift Testing 单测待 CI/`xcodebuild`）。



**第四十五轮增量（W2-03/W3-02 Web 退场续 3：Legacy RouteDef 清零 + W1-07 TimelinePresenterWasm 消费接入）**：

- 剩余 **44 条 Legacy RouteDef 全部迁到原生 `/api/v1`**：物理删除 `routes-sessions.ts`(11)、`routes-session-ops.ts`(23)、`routes-search.ts`(4)、`routes-tasks.ts`(6) 及 `facadeRoutes` 展开；新增 `web/src/api/coreSessions.ts` / `coreSessionOps.ts` / `coreSearch.ts` / `coreTasks.ts` 适配器，`ApiClient` 在 `usesNativeCoreRoutes()` 时直连 `/api/v1`（旧模式保留 legacy 路径；`setEffort` 同步改原生，`facadeRoutes` P0 `/effort` 内联）。`core-bridge` 生产代码 12,374 → **11,906 LOC**；`web-parity-baseline` 重生成 `44 → **0 routes**`（`--check` 通过）。
- **W1-07 `TimelinePresenterWasm` 消费接入**：新增 `web/src/core/presenter.ts`（`TimelinePresenterConsumer` / `TimelinePresenterRegistry` + `createTimelinePresenterConsumer` / `presenterContractVersion`）；`core/wasm.ts` 扩展 `TimelinePresenterHandle` 与 `WasmClientModule.TimelinePresenterWasm` / presenter 自由函数类型；`BerryCoreBridge.timelinePresenterFor` / `dropTimelinePresenter` 按会话持有 wasm presenter，`CoreEventHub.markOpen/markClosed` 生命周期 + `handleStateChanges` 经 `eventsFormatters.consumeTimelineChanges` 喂 `StateChange[]` 并产出增量 `TimelinePatch`（旧 SyncEvent 管线零影响）。
- 保持 A3≤1500：`clientActions.ts` 模型目录方法拆入 `web/src/api/clientCatalog.ts`（`ApiClientActions extends ApiClientCatalog`）；`eventsHub.ts`/`index.ts` 均在 1500 行上限内。
- 测试：新增 `web/src/api/client.coreSessionRoutes.test.ts`（9 测覆盖 spawn/availability/flavor models/setters/search/context/getMessage/export/verify/retry/deliver-now/fork/rewind/branch/restart/reopen/clear/switch/settings/tasks/command receipts）；`web/src/core/presenter.test.ts`（3 测）；更新 `routes-w16`/`client-wiring`/`facade` 旧 facade 断言；typecheck/build/check:bundle-size（entry 161.80 KiB ≤ 350 KiB）/architecture/parity 全通过。
- 剩余：`facadeRoutes` P0 表（health/features/bootstrap/sessions/messages/visibility 等）与 `useSSE`→`events`/`message-window-store`/chat reducers 影子状态清零（W3-02 终局）。

**第四十四轮增量（W2-03/W3-02 Web 退场续：原生 `/api/v1` 路由迁移 + 入口 350 KiB 门禁）**：

- 再迁 **58 条 Legacy RouteDef** 到原生 `/api/v1` REST：`routes-maintenance.ts`(16)、`routes-settings.ts`(10)、`routes-machine.ts`(10)、`routes-degrade.ts`(7)、`routes-drafts.ts`(7)、`routes-agent-sessions.ts`(8) 物理删除；`facadeRoutes` 去掉对应展开；新增 `web/src/api/coreNative.ts` / `coreMaintenance.ts` / `coreSettings.ts` / `coreSettingsSafe.ts` / `coreMachine.ts` / `coreDrafts.ts` / `coreAgentSessions.ts` 及 `ApiClientBase.coreV1Raw`/`nativeCore()`（raw 上传/分块上传/流式下载），核心模式 ApiClient 方法经 `usesNativeCoreRoutes()` 直连 `/api/v1`（旧模式保留 legacy 路径）；`routes-session-ops` 导出改用 `coreDrafts.nativeDraftEntry`。
- `core-bridge` 生产代码 14,222 → **12,374 LOC**（剩 4 个 routes 模块 + `routes-helpers`）；parity baseline 重生成 `102 → **44 routes**`（`--check` 通过，动态 flavor 说明随删除更新）。
- Web 入口瘦身：`App` 壳改为根路由 lazy chunk + `@tanstack/*` 独立 `vendor-tanstack` chunk + 原生适配器动态 import + `coreSettings`/`coreDrafts` 依赖（zod 语义）离开入口；`index-*.js` 由 **527.95 KiB → 161.69 KiB raw**；`check-bundle-size.mjs` 收紧到 **350 KiB**（W3-02 门禁）；App chunk 198.8KB / vendor-tanstack 121KB 按原 eager 闭包并行加载。
- 测试：新增 `web/src/api/client.coreNativeRoutes.test.ts`（35 测覆盖 settings/overlay/usage/maintenance/uploads/runner upgrade/restart-all/machine/files/drafts/agent-sessions/degrade/bind/offline fallback）；`routes-w16`/`client-wiring` 去除已迁 facade 断言；typecheck/build/check:bundle-size/architecture/pitfalls 通过。
- 剩余：`routes-search`(4)、`routes-session-ops`(23)、`routes-sessions`(11)、`routes-tasks`(6) 与 `facadeRoutes` P0 表 / `useSSE`→`events` 影子状态/23.7K TS 状态清零（W3-02 终局）。

**第三十八轮增量（workflow 第四轮：W2-03/W3-02 Web 退场 / W1-07+W1-02 终态 Wasm 520KiB + kernel/native / W2-01 残项 / W2-02 双钥 / W2-07 Phase 3）**：

- `b50d8bae` + `c305d359` W2-03/W3-02 Web 退场：原生核心层（mode/transport/wasm/terminal/multiTabSync/clientStorage）物理迁出 `web/src/core-bridge` → `web/src/core`；新增 no-core-depends-on-bridge 门禁；`core-bridge` 17,939→14,222 LOC（46→37 文件）；物理删除 Push/Bots/模型目录 31 条 Legacy RouteDef，核心模式 ApiClient 直连 `/api/v1` REST + stream-ticket WS + Rust Wasm；Web entry 527.95 KiB ≤550 KiB；parity baseline 102 routes --check 通过；typecheck/build/check:bundle-size/pitfalls/architecture/受影响 852 tests 通过。
- `d00bee9b` + `04c40dbc` W1-07/W1-02 终态：Wasm Presenter 改读 live SessionView，移除 Wasm 侧 SessionView/StateChange serde 与 PushDecoder E2E；手写 StateChange 扫描器 + compact JSON + `skip_serializing_if` 最小 MessageDelta ≤300B；实测 raw=1,738,113 B / gzip=522,919 B ≤ 532,480 B（520 KiB）；`check-wasm-size.sh` 收紧为 raw≤1,800,000/gzip≤532,480 并支持 `--base` 单 PR 净增≤20KiB；新增 `check-wasm-symbols.sh`（ContentDeserializer=0、SessionView/StateChange 反序列化 0、PushDecoder 0、单 Presenter 预算、总 181,741/200,000 B）接入 build-wasm-pkg/check.sh/CI；双层 crate 拆分：`berry-client-core`→`berry-client-kernel`（Wasm+UniFFI 共用）+ `berry-client-native`（SqliteStorage/PushDecoder/TerminalClient），A1 新增双层依赖方向规则；kernel/native/wasm/uniffi tests 全绿。
- `a3270ea6` W2-01 残项：`machine_local_read` 完整 directory/files/git_diff 经 Hub `hub.local` 安全通道并过 W0-09 凭据黑名单；`berry` CLI 新增 bot-item / bot-task / machine-local-read 快捷子命令；修复 `bot_item ask` schema 选项与 spawn_peer 抽公共派发；新增 `machine_local_read` / `mcp_write_tools` 带库集成测试；ACP runtime 拆出 `runtime_flow.rs` 保持 A3≤1500；tools 7 / cli 5 / runner 415+ 测试通过。
- `03f770c0` W2-02 双钥轮换：`RunnerCapabilities.otaPubkeys` 上报公钥指纹；Runner 内置主钥+过渡备钥（构建期/运行时 env）验 legacy `signature` 与 `signatures` 多签并记 signer fingerprint；Hub `runner_packages` 支持 SPKI 指纹、多签验签、manifest `otaPubkeys` 声明校验、上传审计字段与上传响应 signerFingerprint、`upgrade_due` 按机器声明门禁 409 `build_signer_unsupported`；`build-ota-package.sh` 合并 W0-12 单 `berry-bot` 包并支持主/过渡双钥签名与 `otaPubkeys`；单测/带库集成/schema/wasm/env 197 变量通过；修复 ota_verify 测试适配单 berry-bot 包（417 runner lib 通过）。
- `73c04c30` W2-07 剩余：5×200MiB 并发下载流式 RSS 压测实测 delta 3.55 MiB <30 MiB（`tests/files_rss_stress.rs` + `files-rss-stress.sh`）；Phase 3 `file_share_links` 迁移 `0052` + `file_shares` 仓储 + `files/share.rs`（创建/列表/撤销/审计、公开 `/s/{token}`、限次/过期/删除/404/410、64KiB 流式 + Range 206/416）+ 6 个 protocol DTO/schema；Web/Android/iOS 原生 DeliveredFileCard 与 FileShare API/分享；合并解决与 P11 单卡片的冲突（7 项 Web DeliveredFileCard 测试通过）；hub files 10 / auth_traversal 4 / schema/migrations/architecture/clippy 通过。
- 集成修复：`check-wasm-symbols.sh` 缺 artifact 时沿用 `$TARGET_DIR` 编译；`architecture.md` 补齐 `BERRY_OTA_TRANSITION_PUBLIC_KEY_FILES` 行（env-vars.gen 197 变量）；合并后 `cargo check --workspace --all-targets`、kernel/native/wasm/uniffi/hub 260/runner 417 tests、workspace clippy、architecture、wasm build/fresh/size/symbols、Web typecheck/build/bundle-size 全通过。


**第三十九轮增量（workflow 第五轮：Web 入口 161KiB / W1-04 备源切流 / Android+iOS 换核与健康 / W2-06 Windows）**：

- `e1f8a1e5` W2-03/W3-02 Web 第二轮：58 条剩余 Legacy RouteDef 迁原生 `/api/v1`（maintenance 16 / settings 10 / machine 10 / degrade 7 / drafts 7 / agent-sessions 8），物理删除 6 个 `routes-*.ts` 与 facade 映射；新增 `api/coreNative.ts`/`coreMaintenance.ts`/`coreSettings.ts`/`coreSettingsSafe.ts`/`coreMachine.ts`/`coreDrafts.ts`/`coreAgentSessions.ts`（核心模式走 ApiClientBase.coreV1Raw/nativeCore，旧模式保留 legacy）；core-bridge 14,222→12,374 LOC（余 44 条 route / 3 模块）；App 壳改根路由 lazy chunk + vendor-tanstack 独立 chunk + 动态 import，**Web entry 161.89 KiB raw（门禁收紧至 350 KiB）**；parity baseline 102→44 routes --check 通过；typecheck/build/bundle/pitfalls/architecture/聚焦 268 测试通过（全量 618/620 文件，2 条 SessionChat fork 满载超时单跑全过）。
- `de8f7e37` W1-04 Rust 后端收口：catalog source 新增 `backupSourceId`（create/patch/delete 校验存在/非自环/无循环、删备源清指针，claude/dsh/codex 计划 relay_sources 含备源链）；relay 主源 429/502/503 与连接失败按策略切 token 绑定的备源链并带 `x-berry-source-id`，超时/已开始流不重放；熔断记录每次尝试、open 跳过主源、半开成功率回切；单逻辑调用一条审计 + 一次用量计费归属实际应答源；KeyCipher 自定义脱敏 Debug + needs_rotation 幂等；/keys/rotate 全量 open 校验失败零写入 + 批量事务 + 成功/失败审计 + 仅安全字段；`BERRY_SECRET_KEY_PREVIOUS`/`BERRY_KEYRING_WRITE_V1` 接 Config；hub lib 268 / model_relay 18 / relay_via_machine 13 测试通过。
- `4d3dd3aa` W3-03/W0-11 Android：同步 `:core:uniffi` Kotlin 绑定到 W1-07 kernel/native（6 大 Presenter + TimelinePresenterFfi/TimelinePatch 强类型操作）；BerryCoreClient 暴露 Presenter/TimelinePresenter 与 op 映射；ApiError 支持 v1 嵌套 code；MachineDto 增 slot/generation/role/lease，Android protocol/CompatProjection/MachinesScreen 展示构建/槽位/代际/角色/租约/暂停；目录浏览 permission_denied 与 Storage 设置接 OS 授权引导（macOS TCC/Linux 诊断/Windows UAC/凭据路径/Android SAF）；:core:protocol 1063 + LegacyCompatRouter 16 + BerryCoreClient 8 测试通过。
- W3-03 Android 换核收尾切片：`contracts/` 过渡抽离（`:core:protocol`/`:core:data`/`:app` 测试 0 读 `shared/`）；`HubGraph` 对已配对 hub 开 `BerryCoreClient`（SQLite 持久化、load/save/shutdown），生产流/会话/消息面改走 `CoreHubStream`/`CoreSessionStore`/`CoreMessagesApi`（`CoreBackedChatSessionApi` 委托 ChatViewModel/MessageWindowStores），`CoreTimelineSession` 真实驱动 Rust `TimelinePresenterFfi`（`RenderItem[]` + 强类型 `TimelinePatch`）并接 `ChatViewModel`；`enableLegacyCompat` 接 core `sessionViewJson`/`publish`/visibility；物理删 `CompatRoutes.kt` 与 `CompatCatalogRoutes.kt`，features/hub-settings/agent-model-config/voice/visibility/notices/model-catalog 改直连 `/api/v1`（compat 3,652→3,492 LOC）；`:core:uniffi` 声明 jniLibs sourceSet，CI `berry-bot-android.yml` 构建 host `berry-client-uniffi` 后带 `-PberryUniffiHostLibDir` 跑真 FFI 测试，新增 `android/scripts/test-rust-ffi.sh`；`CoreSessionStore` 补 reopen/externalRefs/flush + 测试，修正 SSE bearer-token 测试与 `TimelinePatch` offset 期望；:core:protocol 1063、:core:data 888、:core:uniffi 8、`cargo test -p berry-client-uniffi` 25 全绿，architecture gate 通过；剩余见台账（iOS presenters、ChatViewModel 全量 `RenderItem[]` 替换、compat 余 3.5k LOC 待删）
- `a6d4bf61` W3-04/W0-11 iOS：BerryKit 新增 Apple-only BerryCore target + 最新 UniFFI 绑定（BerryClientFfi/SqliteStorage/presenter/TimelinePresenterFfi/TerminalClientFfi）与 Swift actor 封装；BerryProtocol 增 MachineCardViewModel/健康展示/槽位/lease/构建/权限引导模型；iOS Settings 新增 Devices 机器健康页与 Permissions 权限引导页（通知/本地网络/文件，Info.plist 增本地网络说明）；物理删除 `ios-next/` 并纳入 retired-dirs；xcframework 脚本改 BerryKit modulemap；Swift build/1036 tests（含新增 11）、core-ffi-smoke、bindings --check、kernel/uniffi/hub tests、clippy/architecture 通过。
- `303a64c4` W2-06 Windows：新增 `berry-runner::platform`（`%LOCALAPPDATA%\Berry`、`berry-bot.exe`/`berry.exe` 命名、current 指针、FNV 命名管道端点、运行中 exe rename-aside + pending-replace + MoveFileExW 回退、Authenticode 策略）；state/ab/upgrade/ota_verify/ota_package 接入平台抽象；berry-shim 增 cfg(windows) 命名管道控制通道/SetConsoleCtrlHandler/CREATE_NEW_PROCESS_GROUP/Windows 路径别名且保持 cfg(unix)；新增 deploy/windows（README/install-runtime-ab.ps1/run-runtime.ps1/sign-windows.ps1）；runner 429 + shim 5 + bot 7 测试、clippy、architecture/env 198 变量、Windows 目标元数据校验通过。
- 集成修复：merge Android/iOS `machines_http.rs`（RuntimeSlot 含 active_generations 回退 + lease 保留 + 去重字段）；`tool_transport` 测试路径阈值从 40B 放宽为 <100B（仍守 macOS 104B sun_path）；合并后 `cargo check --workspace --all-targets`、hub lib 269、runner lib 429、kernel 14、native 5、workspace clippy、architecture、wasm raw=1,738,105B/gzip=522,887B ≤520KiB、Web typecheck/build/entry 165,726B（161.84 KiB）/24 聚焦测试全通过。



**第四十轮增量（workflow 第六轮：Web legacy routes 归零 + W1-07 Presenter 消费 / Android 真接 FFI / iOS BerryCore 挂载 / Windows 残留 / W2-08+W1-04 契约矩阵）**：

- `cf13c11a` W2-03/W3-02 Web：剩余 44 条 Legacy RouteDef 全部迁原生 `/api/v1`（物理删 routes-sessions/session-ops/search/tasks 与 facade 展开；新增 api/coreSessions/coreSessionOps/coreSearch/coreTasks，模型目录方法拆 clientCatalog.ts）；parity baseline **44→0**；同步接入 W1-07 `TimelinePresenterWasm` 消费（core/presenter.ts、wasm 类型、BerryCoreBridge.timelinePresenterFor、CoreEventHub 状态变化喂 TimelinePatch）；入口保持 161.86 KiB ≤350 KiB；Web 全量 624 files / 7959 passed（1 expected fail），typecheck/build/bundle/pitfalls/architecture 通过。
- `100942d9` W3-03 Android：HubGraph 打开 BerryCoreClient（SQLite 持久化/load/save/flush/shutdown），生产 sseEngine/sessionStore/messagesApi 换 CoreHubStream/CoreSessionStore/CoreMessagesApi/CoreBackedChatSessionApi；CoreTimelineSession 接 Rust TimelinePresenterFfi（RenderItem[] + TimelinePatch）并接 ChatViewModel；enableLegacyCompat 接 core sessionViewJson/publish/visibility；抽 `contracts/` 过渡使 Gradle 构建/测试 0 读 shared；物理删 CompatRoutes/CompatCatalogRoutes（compat 3652→3492 LOC），features 改直连 `/api/v1`；:core:uniffi jniLibs + CI host uniFFI 构建与 test-rust-ffi.sh；core protocol 1063 + uniffi 8 + data 888 通过，app assembleDebug 出 arm64 .so；7 个基线既有 app 测试失败与 29 个既有 MissingTranslation 未改。
- `f9d9d080` W3-04 iOS：BerryCore 成 BerryKit Apple-only 产品并链入 Berry/BerryTests（BerryClientUniffi.xcframework、Xcode build phase、5 目标含 maccatalyst、CI、pbxproj 门禁）；新增 BerryCoreHub/Timeline/Notifications/Projection；HubSession 用 BerryCoreHub 替换全局 SSE/SSEClient/SyncEventRouter（SQLite/outbox/持久 WS 重连/namespace/visibility/core 会话机器投影）；ChatSession 删会话级 SSE 改 core 会话流 + TimelinePresenterFfi 增量 patch/rows；vendor ios/Fixtures 去 shared 路径依赖；BerryKit 1036 tests / 111 suites、core-ffi-smoke、Simulator 交叉 build、swiftc typecheck 全通过；本地 xcodebuild/xcframework 仍受 Xcode license 限制。
- `2816946e` W2-08/W1-04 契约矩阵：新增 `runtime-ab-contract-matrix.sh` 输出 `AB_CONTRACT_RECEIPT`（suites=8 passed=56 failed=0；hub runner_ab/turn_ledger/relay_via_machine/model_relay、runner relay_separate_ws/reap_orphans/stream_ttft、e2e runner_ab；relay_ping_ms=108.46、ttft_max_ms=38.41）；修复 candidate cutover 先持久化 activeGeneration 再 hub.drain、Hub 重启后 lease 按 live started owner 保留、e2e subscribe 不丢窗口期事件 + 坏签名 OTA 对齐 otaPubkeys；大帧独立 relay WS 不饿死 hub.ping、并发排水提前/超时强制切流、PTY runtime_upgraded 交接、跨机备源单审计单计费断言全过；hub lib 270、runner lib 441。
- `3868a1e8` W2-06 Windows：新增 cfg(windows) Named Pipe ToolTransport（`\\.\pipe\berry-tool-gen-*`，BERRY_TOOL_SOCK，与 Unix 共用 JSON-line 分发器 + 代际隔离端点）+ berry-cli 命名管道客户端（ERROR_PIPE_BUSY 重试）；process.rs Windows Job Object（KILL_ON_JOB_CLOSE/TerminateJobObject 整树强杀）、进程 liveness/start marker/可注入测试后端；host_health Windows CPU/RAM/磁盘/uptime（win_api.rs std-only kernel32）；permission_denied 结构化 UAC/TCC/Linux/凭据引导字段并透传 Hub/Web/Android；rust-release.yml 增 windows-x64 矩阵（exe 打包/可选 Authenticode/SHA256SUMS/SBOM/deploy 脚本）；runner 441（含 win pipe 抽象测试）通过，Windows target metadata check、clippy、architecture/env 198、check.sh --quick 通过。
- 集成验证：`cargo check --workspace --all-targets`、hub lib 270、runner lib 441、kernel 14、native 5、workspace clippy、architecture/env 198、wasm raw=1,738,105B/gzip=522,887B ≤520KiB + symbols 181,741/200,000、Web typecheck/build/entry 165,740B（161.86KiB）/28 聚焦测试全通过。


---

## 3. 34 项任务进度台账

> 图例：`完成` = 全部门禁与收据齐备；`部分` = 已交付部分并列出真实剩余；未列出的任务均为**未开工**（或仅原 2.1 遗留基底）。
> 当前 34 项中：`完成` 0 项（`W1-06` 核心已通但仍有 4 条加固尾巴，按 `L-15` 退回 `部分`）；`部分` 14 项（本次新增 `W1-01`/`W1-03`）；其余未开工。

| 任务 | 状态 | 已交付提交 | 剩余出门口禁 |
|---|---|---|---|
| `2.2-W0-01` | 部分（旧 256 槽队列已删，待生产故障注入收据） | `7626d0ea` 冷却改为送达成功后消费；`31acd367`/`08b0b0be` outbox claim `FOR UPDATE SKIP LOCKED`；`88677575` `agent.notify` 与 `turn.stalled` 走 durable Outbox；`08b0b0be` 直接 Notice outbox 与 `append_events` 同事务、5xx 重试、500→200 与 held 租约恢复 E2E；`1b9e5be3` notice 水合不吞同批后续事件 + `DeliverySummary` 按消息判成败；`4b83043d` 启动回收 held 行、直接 Notice 唤醒 worker、`native_push` 全失败判错不抑制 webpush；本切片 `bd93d64f` 新增 `DedupeSpec::render_key` + `notice_policy::dedupe_key`（按 `key_template` 从 links/scope/params/model 渲染，缺字段回退 notice_id），planner 的 `notification_state_claim` 改按模板键（protocol/domain 单测 + hub notice_planner 8 测通过）；`c98e9c64` permission/question 的 Started 记录转入 Outbox（Resolved 仅 inline），`owns_event` 让 legacy 路径跳过；`ee783615` 新增 `notice_planner::enqueue_agent_notify`（10 分钟 `agent-notify:{session}:{hash}` 去重、脱敏、outbox 唤醒），MCP `notify` 与 `/api/v1/session-tools/notify` 真实入口改走 durable outbox（仅 `notice_planner=false` 回退 legacy）；本切片 `c5150c83` `NoticeState::on_turn_ended`（拆入 `notice_turn.rs` 满足 A3）为 failed/interrupted 派生 `turn.failed`（Error、`turn-end:{turn}` 去重、links/errorId、params outcome/stopReason）并纳入 `should_notify`/Outbox；completed 不通知、cancelled 保持 `turn.cancelled` inline；domain 新测通过 本切片 `45ec49fd` 删除 Notifier 256 槽 mpsc 队列与全部 detached 旧路径（`NOTIFY_QUEUE_CAPACITY/NOTIFY_WORKERS`、queue/worker pool、`notify_event_detached`/`notify_text_detached`/`notify_notice_detached`/`enqueue`），ws_runner/queue_reconcile/alerts/mcp_http/session_tools 统一 durable `notice_outbox`（新增 session-less `alert.generic` Outbox + `send_global_alert_push` + 按 `dedupe_key+channel` 冷却），更新单测/带库集成测试；hub lib 241 测通过、strict clippy/architecture gate 通过 | SIGKILL 生产故障注入与 `/metrics` 列名实查；cancelled/completed 外部通知语义按 `BERRY_NOTIFY_TURN_END` 兼容窗复核；既有 `tests/notify.rs`/`tests/push.rs` 旧语义断言待 CI 带库更新 |
| `2.2-W0-02` | 完成（代码/机械门禁；待生产切流收据） | `1464355e` | Hub 新增 `BERRY_ALLOW_QUERY_TOKEN` 策略（`allow`/`warn` 默认/`deny`）与 `http_guard::enforce_query_token`，覆盖 runner-ws/client-ws/terminal-ws/SSE HTTP 四类入口（Bearer 与 stream-ticket 不受影响）；`/metrics` 增 `berry_hub_query_token_warnings_total` / `berry_hub_query_token_denials_total`；Runner WS 不再把 token 拼进 URL（仅 `Authorization: Bearer`）；Runner MCP HTTP 只认 Bearer（`?token=` 返 401）；client-core 原生 WS 增加 `connect_split_with_token`（header Bearer），`loops`/`terminal` 改为 stream-ticket 优先、失败回落 Bearer（不再拼 `?token=`）；`ws_browser` 仅用 URL 中已签发的 ticket；env-vars.gen 更新（186 变量）；runner mcp_http 3 测、client-core 15 测、runner ws 5 测、strict clippy 通过 | `hub-smoke.py`/`load-smoke.ts` 已于 `f8819085` 迁 Bearer header；`web/src/core-bridge/transport.ts`/`terminal.ts` 已于 `cea9330a` 去掉 URL token（`deriveClientWsUrl` 忽略 token、`mintStreamTicket` POST `/api/v1/auth/stream-ticket` + `wsUrlWithTicket`；`useTerminalSocket` 可注入测试用同步 minter，core-bridge 20 文件 335 测 + typecheck 通过）；Android `SseConnection.kt` 已于 `dd030223` 迁 `Authorization: Bearer`（`openAuthenticated` + `buildEventsUrl` 去掉 token query；`SseEngine` 调用 header 版本）；`berry-client-core::frame::ws_url_with_token` 与测试已于 `03755c95` 移除（生产/测试仅保留 stream-ticket/Bearer），`ws_browser::WsClient::connect` 文档改 ticket；emulated 测试夹具 URL 改 `?ticket=emulated-ticket`；仍剩扫描到的历史注释/安全测试中的 `?token=` 反例；`BERRY_RUNNER_AUTH_MODE=dual→per_machine` 与 `auth enroll` 已于 `ab6cc06d` 落地（迁移 `0049_machine_tokens` + `MachineTokenRow`/`create_machine_token`/`find_valid_machine_token`/`revoke_machine_tokens`；Hub `RunnerAuthMode` dual/per_machine；`RunnerCaller` 在 dual 接受共享 token 或校验 `X-Berry-Machine-Id` + `machine_tokens` 哈希、per_machine 仅接受绑定机器的凭据；`POST /api/v1/runner/auth/enroll` 用共享 runner token 或静态 admin token 换取一次性明文 `brm_` 凭据并吊销旧凭据；Runner WS 发送 `X-Berry-Machine-Id`；CLI `berry-runner auth enroll --hub --token --machine-id [--namespace]` 调接口并写 `auth.json`；env 文档 189 变量；hub/runner strict clippy 通过，迁移 0049 校验通过；`15ae01fc` 补 `DELETE /api/v1/machines/{id}/runner-tokens`（admin only：吊销该机全部 per-machine 凭据并 `shutdown.notify_one()` 断开现连）、`RunnerAuthMode::parse` 默认 dual/opts per_machine 单测）；`78d8640c` 新增 `tests/per_machine_auth.rs` 集成测试（enroll 401/201、DB 仅存 SHA-256、dual 共享 token + per-machine 与 `X-Berry-Machine-Id` 绑定、per_machine 拒共享 token、admin revoke 后凭据失效、无 token revoke 401；本机无 MySQL 按约定跳过，CI `mysql:8.4` 执行）；4 类类型安全 Extractor 已在 `9c20993c` 落地（`berry-hub::extract`：`HumanCaller`/`BotToolCaller`/`SessionToolCaller`/`RunnerCaller` 独立 Axum `FromRequestParts` 默认拒绝；已接 `mint_stream_ticket`、bot `list_items`、session-tools `list_jobs`/`send_notify`、`runner_ws_handler`；4 项 extractor 单测通过，全路由 403 遍历集测仍余；Legacy Admin 降级已由 `9e4a7d96` 落地（`BERRY_LEGACY_JWT_SECRET_FILE` 验证通过的旧 HS256 JWT 不再返回 `Caller::Admin`，改为按 `ns` 限定 namespace 的 `Caller::User`（`scopes=user`、`token_id=legacy-jwt`，审计 warn）；验证/过期/claims 单测通过，hub strict clippy 通过）；子进程宿主密钥剥离已由 `bd24839b` 接上（`child_env::is_host_secret` default-deny：`BERRY_*_TOKEN/SECRET/PASSWORD/API_KEY`、`DATABASE_URL`/`MYSQL_URL`/`REDIS_URL`、云厂商与 provider key、GitHub token；Claude/Codex/Pi/ACP 四适配器 + portable-pty PTY + worktree git/agent 子进程 spawn 前统一 `env_remove`，显式注入路径保留在剥离之后；runner 401 测 + strict clippy 通过）；本切片 `4813efd2` 新增 `tests/auth_traversal.rs`（194 条 method/path 全路由清单 + 源码 `.route` 字面量双向校验，无凭据 401/403、user/admin/tool token 语义、Admin/Owner/UserOnly/SessionTool/BotOrHuman/AnyCaller 分类、4 类 extractor、per-machine credential `X-Berry-Machine-Id`、`BERRY_ALLOW_QUERY_TOKEN=deny` 下 runner/runner-relay/client/terminal/SSE 的 `?token=` 全 401 且 Bearer/stream-ticket 可用、warn 计数增长）；修正 `runner-builds/{id}/content` 先查库后鉴权 404 探测漏洞；带库/无库各 4 测通过；生产 `warn` 24h 归零后切 `deny` 与主机 A/B `auth enroll` 切 `per_machine` 实机收据仍留账 |
| `2.2-W0-03` | 部分 | `6b03fc77` `RunnerRelayOpenParams` 携带 `chunkCount+bodySha256`、缺片 502 `relay_chunks_incomplete`、30s TTL/64 MiB 上限、`out_rx` 优先 `relay_rx`；7 MiB E2E；`67a2fd41`/`7843aba4` `hub.ping` 发送等待直方图 + `hub-sla` p95≤50ms 门禁；本切片 `bd93d64f` 把 `ping_enqueued` 单槽改为 `VecDeque` 对齐发送顺序、`try_send` 失败记录 `berry_hub_runner_ping_send_dropped_total` 与 warn 日志（rpc_metrics 单测通过） | 满载中继压力下 `hub.ping` p99 实测留账；独立 `/ws/v1/runner-relay` 归 `W1-04` |
| `2.2-W0-04` | 部分 | `02650706` `OnFailure=berry-rust-alert-unit@%n` + `restore-drill --hub-bin`；`bceee92e` Hub host-alert 兜底；`5643a521`/`e57cba97` 自愈 watchdog、冷却与告警窗口；本切片 `81bec513` `backup.sh` 增 `BERRY_OFFSITE_HOST`/`BERRY_OFFSITE_DIR`/`BERRY_AGE_RECIPIENT`/`BERRY_OFFSITE_KEEP`（默认 14）→ tar 流经 `age` 加密 + `rsync --partial` 异地同步 + 远端滚动保留；`mysqldump --no-tablespaces` 消除 PROCESS 警告；blobs tar 采用临时文件并只接受 `file changed as we read it` 等并发竞态 exit 1；`selftest.sh` 32 项通过（假 age/rsync/ssh 验证 AGE1 前缀、无明文 dump、KEEP 窗口命令） | 生产配置 `BERRY_OFFSITE_*` 到 AWS `47.130.2.49` 并实跑首次异地备份；`restore-drill --hub-bin` 生产实跑与 `/health 200` 留账 |
；本切片 `f651b236` 增 restore-drill 沙盒全链路（假 docker + 假备份 SHA/blob 对账 + 假 hub `/health 200 ok`），selftest 41 项通过| `2.2-W0-05` | 完成（代码/门禁） | `b1ac3a46` 斩断 `agentUpdate.ts` → `facade` 静态链、抽无 Zod `agentConfigDescriptors.ts` 使入口 Zod 归零、删 `@elevenlabs/*` 与 `@simplewebauthn/browser` 及 passkey/voice 入口文件；`vendor-voice` `488.4 KB → 0 KB`，`index-*.js` `1,103.7 KB → 754.0 KB` raw（-349.7 KB） | `index-*.js` 本切片 `8fc0eae0` 经 `SessionList` 懒加载 + 纯函数抽离 `lib/sessionListFilter.ts`（`useAppBadge`/`sessionReference`/`sharePickerSessions` 脱离组件树）+ `SessionList` 类型导出后降至 **536,475 bytes（523.90 KiB）≤ 550 KiB raw**；新增 `web/scripts/check-bundle-size.mjs` + `bun run --cwd web check:bundle-size` 并接入 `architecture.yml`/`rust-check.yml` 构建后门禁（同时校验无 `vendor-voice-*`）；web 642 文件 8129 测通过、typecheck 通过；本切片 `8a82f335` 物理删除 `web/src` 下 Voice/Dictation/Passkey/Realtime 全部生产与测试文件（含 `api/voice.ts`、`lib/voice-context.tsx`、`lib/passkey.ts`、`realtime/` 全目录、dictation/realtime hooks/libs、transcription 设置组件、voice 设置路由与页面、`web/scripts/passkey-e2e-entry.ts`），清理 App/main/LoginPrompt/router/Settings/SessionChat*/HappyComposer/api client/core-bridge/auth/i18n 残留；`web/src` 文件路径/文件名 0 个含 voice/passkey/dictat/realtime；唯一保留 `ComposerIcons.tsx` 中 `VoiceAssistantIcon` 定义（路径/文件名不含 voice，供 shared/android 图标契约）；入口 `525,331 bytes（513.02 KiB）≤550 KiB`；`bun run --cwd web typecheck/build/check:bundle-size/test` 全通过（616 文件 7937 passed / 1 expected fail） |
| `2.2-W0-06` | 完成（`c461780d` / `f197ead6` / `91a8273a` / `40c86958`） | `berry-client-uniffi` 在 `default-members`；根 `rust-toolchain.toml`=1.97.0 + 双 workflow 钉死；CI nextest/cargo-audit/UniFFI/strict clippy/mysql:8.4；A7 3 段 Action 正则 + 禁 overrides + A7b 工具链守卫；`rust_prod_lines()` 顶层 `#[cfg(test)]` 修复，A3 真计数全仓 0 超限（relay 拆分）；严格 clippy `-D warnings` 全仓 0 告警；31 个协议公共枚举 `#[non_exhaustive]` + 4 处未知值兜底；schema 无差异、wasm 重建新鲜 | 持续保持门禁 0 红；后续新增协议枚举一律 `#[non_exhaustive]` |
| `2.2-W0-07` | 完成 | `6729224a` | `pkg/` 与 `pkg.source-hash` 移出 git（0 个 tracked wasm），`.gitignore` 忽略；`build-wasm-pkg.sh` 按源码指纹从 `~/.cache/berry/wasm` 内容寻址缓存物化 `pkg/`（`--ensure` 已有指纹跳过、miss 编译后写缓存）；`check.sh`、`rust-check.yml`、`webapp.yml`、`deploy-web.sh` 四条链全部先 `--ensure` 再 fresh/size 门禁；CI 接 `actions/cache` 以源码指纹为 key；`--verify` 保留；本地验证缓存 miss→hit 物化、D10 体积（raw 2,083,261 B / gzip 573,821 B ≤ 570 KiB）与架构门禁全绿 |
| `2.2-W0-08` | 完成（`40c86958`） | 根 `rust-toolchain.toml`=1.97.0 + CI 双 workflow 钉死；`rust/scripts/next-migration.sh` 分配器（≥0048）；`check-merge-swallow.sh` 合流防吞没；`check-retired-dirs.py` 退役目录 0 引用；`check-plan-doc-shas.py` 计划 SHA 可达；`check-env-docs.sh --generate` 生成 `env-vars.gen.md`（185 变量，忽略 `env_remove`）；`architecture.yml` 强制 pitfalls 自测/parity 基线/退役目录/计划 SHA/env 文档/合流自测；web parity 基线重生成 143 routes 并清 0 findings | 后续 W3-04 删除 `shared/`/`*-next/` 后把目录加入 `retired-dirs.json` 并重跑扫描 |
| `2.2-W0-09` | 部分（核心加固完成，待 `W0-02` per-machine 切流） | `939ad592` | `sensitive_paths` 拆两张策略：`is_credential_sensitive_resolved` 凭据防外泄黑名单（新增 `.berry-rust`、`*.credentials.env`，全机生效）与 `is_sensitive_resolved`（凭据+`$HOME`/系统目录，仅用于自动放行判断）；`file_transfer` outbound/file_put、`mcp_bridge` display_image 改用凭据黑名单，任意非凭据目录可发送；`local_fs.rs` 拆出 `read_file` 过黑名单、`list_directory` limit 500/5s 预算/`(dev,ino)` 目录去重/symlink 环拒绝/全局 4 并发 permit；`prepare_bot_home` 经 `resolve_for_create` 解析已存在父目录 symlink；`permission_denied`(403)/`symlink_loop`(400) Hub 映射；4 适配器/`apply_worktree_env`/local git/ab 子进程注入 `SUDO_ASKPASS=/bin/false`；`WorkspaceBrowser` 空 roots 默认 `/` 且 Router 任何机器可浏览；`rescue.sh` 去掉 `--cwd`/workspace 必需；runner 400 单测通过（含新增 5 条安全用例）、strict clippy 通过；剩余：`W0-02` per-machine 隔离切流后才能放开目录白名单的生产前置门禁/实机授权引导收据 |
| `2.2-W0-10` | 部分（主链 + Web 收口完成） | `49fdfb23`；`b604ec5f` | 上列主链外，`usePwaUpdate` 新增 `setupShellVersionUpdateChecks`：轮询/可见时 no-store 读 `/version.json`，仅当部署 build 与当前 `__WEB_BUILD__` 不同时调用 `registration.update()`（不直接 reload；附测试）；`web-swap.sh` 核对 `/version.json` 可读、`Cache-Control: no-store` 且 `gitSha` 与部署 commit 前缀一致（selftest 假 curl 同步支持）；`deploy-{hub,web,runner}.sh` 显式拒绝 `*-dirty` 标签并要求新工作树无未提交改动；机器列表已有 `runnerBuild` 展示；本切片 `4b51f6b9` iOS `Info.plist` 增 `BerryBuildGitSha=$(BERRY_BUILD_GIT_SHA)`、pbxproj app 配置默认 `BERRY_BUILD_GIT_SHA=unknown`、`SettingsView` About 显示 `version (build … · sha)`；CI `ios.yml` 的 build/test 注入 `git rev-parse --short=12 HEAD`；Android `app/build.gradle.kts` 增 `BuildConfig.BERRY_BUILD_GIT_SHA`；`plutil -lint` 与 `pbxproj-audit.py` 通过；剩余：iOS 真机/Android release 收据与生产部署收据 |
| `2.2-W0-11` | 部分（Web/Hub/Android 主链完成） | `aae80a36`；`b604ec5f` | 新增 `components/settings/MachineHealthCard.tsx` 统一 `MachineCardViewModel`（title/platform/online/build/health/slot，`slot` 为 P12 预留字段）；`/settings/machines` 每个 Runtime 卡片渲染 CPU/内存/磁盘/load/uptime 与离线/无数据/过期态（2 分钟过期阈值），保留 20s 自动刷新并新增手动刷新；删除 `/settings/health` 路由与分类（不双页重复）；Hub `MachineDto` 顶层下发 `health`（来自 `capabilities.hostHealth`，缺项序列化为 null 不伪造 0，带单测）；Android `MachinesScreen` 行消费 `MachineDto.health` 展示同一摘要；Web 测试 `machines.test` 36 条 + `MachineHealthCard.test` 4 条 + `usePwaUpdate.test` 15 条通过；剩余：iOS 设备页若需独立卡片接入同一摘要与真机收据 |
| `2.2-W0-12` | 部分（单二进制/命名/稳定签名/CI 签名/双别名完成；家里 Mac 切换已排程执行，收据 `~/.berry/cutover-result`） | `06e689c8` 统一 `berry-bot` 可执行文件（hub/runtime/import/CLI 角色调度 + 旧 argv0 别名 + 统一 BuildStamp）+ `sign-macos.sh` 固定证书签名 + `ota_verify`/`upgrade.rs` 拒 ad-hoc cdhash；`e015ed41` `BERRY_RUNTIME_*` ↔ `BERRY_RUNNER_*` 启动双向迁移别名、`~/.berry` 数据根（旧 `~/.berry-runner` 兼容读取）、`/ws/v1/runtime(-relay)` 双路由、单二进制 A/B 槽位（shim/OTA 单文件/Hub manifest 拒旧双包）、systemd/LaunchAgent/env 模板与发布/部署/安装/quickstart 单产物；`1c5f97e7` 对齐 W3-01：去掉 `berry-bot mcp-bridge` 入口（单常驻进程）、每回合 `berry -> berry-bot` CLI symlink 注入、canonical secret 环境剥离、e2e A/B 改用 `berry-bot`；`ba85a7e4` 独立签名 keychain `~/.berry/signing`（`berry-bot-signer`，leaf `339a355d…`）与 CI workflow 导入 GitHub secrets 签 mac 包 + `runtime.*` WS 方法/`/api/v1/runtime-builds` 等 REST 双别名；`ec49ade8` LaunchAgent 模板经 wrapper 加载 0600 `runtime.env`；家里清理 25 份旧备份（316M→50M）+ 18:33 重编最新 main 签名产物（gitSha `ec49ade8`） | CI 实跑一次 release 验证签名资产（secrets 已配）；家里 Mac 切换 `~/.berry/bin/berry-bot` + `com.berry.bot.runtime` 的 `~/.berry/cutover-result`/TCC 一次授权收据、rollback 保留 `~/.berry-rust`；旧 `/opt/homebrew/bin/berry-bot`、旧 plist、npm `berry`、`~/.berry-bot` 由 cutover 脚本清理后复核；生产 hub/runtime 尚未用本轮单二进制重新部署 |
| `2.2-W1-01` | 部分 | `6ac721ab` 新增 `berry-protocol::admission`（`TurnJob`/`TurnJobState`/`TurnJobCommand`/`TurnJobEffect`/`BlockedBy`/`TurnJobOutcome`/`TurnJobRejection`）与 `berry-domain::admission::apply_turn_job` 纯 reducer（`jobId/turnId/attempt/leaseId/revision` 围栏；`Queued→Leased→Accepted→Running→Cancelling→Ended`；progress 不 bump revision；stale/terminal/非法转移拒绝；取消未开始/lease 重发/requeue attempt 规则）；protocol 89 / domain 35 单测，schema 与 wasm 同步 | 78/78 事件唯一 reducer 收口、Store/Client-Core/Wasm 交叉回放 0 差异仍待做；hub/store 尚未消费 `TurnJob`（归 W1-03）；补取消/steer/超时/代际 lease 的完整 acceptance matrix |
| `2.2-W1-03` | 部分 | `6ee6b4a1`（生产线 `27fbb3bd`）波次 1：`machine_admission.rs` 机器级准入、`maxConcurrentTurns`、`machine_capacity` 等待、`starting/running` 分离；`6ac721ab` TurnJob 协议词汇与纯 reducer；`b4c1e41d` 迁移 `0048_turn_jobs.sql` + `berry-store/src/turn_jobs.rs`（`insert/get/list`、`apply_turn_job_command` 事务 `FOR UPDATE` + 五重围栏、生成列 `active_session_id` 单飞唯一键、`(session_id,prompt_message_id)` 幂等键、机器可调度队首查询交互优先/会话头 FIFO；6 条 MySQL 测试）；`5addd4f5` hub `turn_ledger.rs` 双写桥（直接/排队 offer、turn.started/ended、排队/运行取消、requeue、hello 重连与 steer 旧 turn 退场；store 增 in-flight/by-turn 查询；`turn_ledger` 2 条带库集成测试）；`3d6303a9` 命令收据关联（迁移 `0050_turn_jobs_command_id.sql`：`turn_jobs.command_id` 列与索引、按命令查询/补齐绑定；`TurnJob.with_command_id`；offer 贯通 `command_id`，`accepted` 收据走 reducer `Accept`（Leased→Accepted），`duplicate`/未开始 `applied` 收据先以 `duplicate_prompt` 结束账本任务再结算旧占位；store 7 测 + hub ledger 3 测 + prompt_taken/queue/turn_admission 回归通过）；`150d5f47` 主机压力容量（`host_pressure.rs` 解析 hello/heartbeat 的 `hostHealth` 并挂 `RunnerHandle.host_health`，按 hub 接收时间 120s 判新鲜；高压减 1 槽/严重压减半且保底 1 槽，缺失/过期不降容；准入、等待 busy/capacity、ledger `BlockedBy::MachinePressure`、`/metrics` 槽位容量均用有效容量；heartbeat 先回执再重跑准入并刷新等待态；4 条策略单测 + 压力排队→心跳恢复集成测）；本切片账本准入权威（迁移 `0051_turn_jobs_seq.sql` `job_seq` 自动递增稳定 FIFO；store `count_in_flight_turn_jobs_for_machine` / `list_in_flight_turn_jobs_for_machine`；`machine_admission.rs` 调度候选改读 `list_schedulable_turn_jobs_for_machine`（交互优先→ledger 序号、会话单飞），槽位占用 = ledger 在途数 与 active 镜像取大（查询失败才回落 legacy 调度）；调度前 `ensure_queued_for_machine_heads` 为旧队列头补 ledger 行并清理已 invoked 的陈旧队列行；`reconcile_hello_without_reported_turns` 在无 `activeTurns` hello 时关闭旧连接遗留 in-flight job 再调度；store 8 测、`turn_admission` 4 测（新增 ledger 租约独占槽位无镜像测试）、`prompt_taken` 18 测、queue 11 / turn_ledger 3 / session_tasks 1 / session_fence 3 / session_archive_delete 10 回归通过）；本切片 lease/conn 绑定与续租（`TurnJobState` Accepted/Running/Cancelling 携带 `conn_id`+`lease_expires_at_ms`，`Offer` 带 `conn_id`，新增 reducer `Renew{lease_ttl_ms,conn_id}` 不 bump revision；store 全字段持久化；direct/queued offer 写真实 `runner.conn_id`，`accepted`/`turn.started`/Running 恢复在 hub 时钟续租并 adopt 当前连接；`LEASE_TTL_MS=90s`；队列 reconciler 每 30s 调 `renew_online_machine_leases`：在线机器续租、旧连接已过期的 leased/accepted 以 `lease_expired` 结束；schema/wasm 同步；domain 39 / protocol 90 / store 9 / hub ledger 4 / turn_admission 4 / prompt_taken 18 / queue 11 全绿）；本切片交互预留/aging（`machine_admission.rs`：`order_jobs_for_admission` 把等待 ≥60s 的 background 提前，交互次之、新 background 最后，同 tier 按 `queued_at` 稳定保持 ledger `job_seq`；多槽机（有效容量 ≥2）保留最后一槽给交互，background 仅在老化 ≥60s 或无机内交互等待且过 10s 宽限后才可用；direct 准入新增 `machine_can_admit_prompt` 同样约束新 background；3 条纯策略单测 + 2 槽机「后台→交互直进→宽限保留→释放后后台」集成测；hub lib 248、turn_admission 5、prompt_taken 18、queue 11、turn_ledger 4 通过）；本切片收尾（reducer `End` 允许关闭 `Queued` 任务（无 started 时钟）；steer 路径贯通：live `hub.steer` 将排队任务以 `Completed/steered_into_active_turn` 关闭、fallback steer 在 cancel 发出后以 `superseded` 退休旧 in-flight 并在发 prompt 前 offer 新任务、发送失败 requeue；删除会话级联清 `turn_jobs` 并计入 purge 报告；新增 live steer 后续 prompt 不被陈旧任务阻断、多机槽位隔离、delete cascade 清理测试） | **准入读侧已切 ledger（调度/槽位/会话单飞/wait 均先看 ledger），写入仍为双写**：剩余切到 `TurnJob` 单写权威（删除 `ActiveTurn` 占位/side-map 与 direct/queue 写入桥接态）、分段锁取代 `queue_gate`、重启/断线/取消/重复派发扩展带库矩阵、生产迁移预检与发布收据（`--check-only` 已确认 0048–0051 可上生产；本轮续写后待重新部署） |
| `2.2-W1-04` | 部分（密钥环轮换切片） | `f8819085` | `KeyCipher` 封存格式升级为 `v1\|\|kid(8 hex)\|\|nonce(24B)\|\|ciphertext+tag`，`from_secret_with_previous` 支持 `BERRY_SECRET_KEY_PREVIOUS`（逗号分隔）打开旧记录与旧 `nonce\|\|ciphertext` 格式，新封存/`derive_token` 仅用 active key；`active_kid`/`key_count` 可查；`state.rs` 接线；本切片 `989b1f9e` 增 `BERRY_KEYRING_WRITE_V1`（默认关闭，仅 `1/true/on/yes` 时封存写 v1；打开始终兼容 v1+legacy），model_keys 5 测 + hub strict clippy 通过；env 文档 188 变量 | 独立 `/ws/v1/runner-relay`、真流式、主源 429/503 自动切备源、密钥环轮换 UI、跨机模型流式 E2E 留账（`relay/breaker.rs` 熔断/半开已实现并有单测）；在途预算已由 `cedcd23b` 落地（`RelayInflight` 全局许可 + `/api/v1/relay/*` 路由中间件，超限 429 `relay_inflight_limit` + Retry-After 1，许可随响应体流结束/客户端断开释放；`BERRY_RELAY_MAX_INFLIGHT` 默认 128，1..10000 夹紧；单测 + hub strict clippy 通过）；本切片 `25186e3b` 新增 owner-only `POST /api/v1/model-catalog/keys/rotate`（`ModelCatalog::rotate_key_encryption` 先全量 `open` 再 `seal_v1` active key 并原子逐行 `set_catalog_source_key`+刷新内存 snapshot；任一 key 打开失败则零写入；`KeyCipher::seal_v1` 强制 v1 格式；model_keys 5 测 + hub strict clippy 通过） |
| `2.2-W1-06` | 完成（`406df58b`） | 前序 `80663165`…`0debe059` 指标/JSON/OTLP/SQL 直方图；本切片补齐 `held` 计数、`# TYPE` 前导空格、OTLP 退出 flush + 丢弃计数 `berry_hub_otlp_dropped_total`、SQL timer 去嵌套、`hub-sla` 缺样本/前导空格/聚合时间窗 `--lag-window-seconds` 判失败、`--self-test` 独立 fixture 接入 `check.sh`/CI | 生产 `/metrics` 抓取与 `hub-sla --check-mysql-lag` 例行实跑留账 |
| `2.2-W1-08`（P10） | 部分（约 90–95%） | 全平台采集与网关主线：`51d97b7f`（Claude/Codex/DSH 采集）、`fb506630`（`hub.gateway.configure` 下发 + 热载）、`d7816b71`（删模型发现 + 连通探活一 token + 迁移 `0046_purge_discovered_models.sql`）、`0662bb87`（Pi ACP 采集 + 中继经服务 Runtime 小网关）、`58c6f2ca`（Agent 只连本机网关 `/s/{sourceId}`）、`daaf98e4`/`89c8f139`/`cf6ec0ac`/`5a40d44d`/`3cdeec7c`（Web/Android owner 判定 + 渠道切换分组页 + 服务 Runtime）、`7e1cad26`（OpenCode 采集）、`e5753b7a`（Cursor/Copilot/Agy 通用 JSON 采集）；`4c330808` 合并 3 笔 DSH 重复渠道折叠热修（`19edc9c7`/`c2a63bd6`/`7a1e6112`） | 全端（Hub 含 `0046` + 两台 Runner + Web + Android）部署与真机重报 E2E 收据；~~删除 `berry-hub/src/relay.rs` 的旧 `send_direct()` Hub 直连上游回退路径~~ 已删：中继统一经服务 Runtime 内置小网关或可代发机器执行（`RelayRoutes`/`probe_hub_reach` 一并删除），无可用机器/服务 Runtime 离线回 503 `gateway-offline`，机器不可达 502 `gateway-unreachable`，测试覆盖于 `relay_via_machine` 与 `model_relay`；（网关回环端口自 `518045f7` 起已按代际动态分配：`BERRY_RUNNER_MODEL_GATEWAY_BIND=127.0.0.1:0` + `gateway.port` + `localize_gateway_url` 重写 18790，非剩余）；剩余：补齐 `W1-04`/`W1-05` 底座（真流式/独立 Relay WS）以免本机网关先退化为整包缓冲；Android `compat` 不再新增（现有 P10 切片冻结） |
| `2.2-W2-04` | 部分（约 85%） | `473512b9` 原生推送平面：FCM v1 / APNs / relay / `berry-push-v1` E2E + `0043_native_push.sql`（含 `push_key`）；`4b83043d` 全失败判错不抑制 webpush | FCM 经海外 Runner 中继真机 E2E 与生产推送收据 |
| `2.2-W2-05` | 部分 | `21402a2c` 恢复 `berry-client-uniffi` 并对齐 core（含 `SqliteStorage`、PTY 等）；`1877168b` Android `:core:uniffi` 绑定；`aed743b9` slice 1；本切片 `67c7bd17` 阻塞清零 + 杀进程恢复 + macos-14 XCFramework CI | `berry-client-uniffi` 已由 `80e8f5df` 移回 `default-members`；`berry-client-uniffi/src` `block_on`/`thread::park` 已清零（core state 改 `std::sync::RwLock` + 同步方法，保留 async API）；真 SIGKILL 恢复测试（`SqliteStorage`/outbox/attachments）与 `rust/scripts/build-uniffi-xcframework.sh` + `rust-check.yml` `macos-14` job 已落（脚本本机以假工具链沙盒校验，真 macos-14 CI 首跑与产物上传待远端收据）；`cargo test -p berry-client-uniffi` 23 测、core 单测/集测、strict clippy、fmt、wasm32 check、architecture gate 全绿；剩余：接 `W1-07` 强类型 `TimelinePatch`、远端 `macos-14` XCFramework job 实跑收据 |
| `2.2-W2-07`（P11） | 部分（后端+磁盘硬帽+206/票据+RSS 压测+Phase 3 外链/审计+三端 FileCard 完成） | `e8899978`；`52090071`；`tests/files.rs::download_ticket_range_206_and_cross_namespace_404`；本切片 `0052_file_share_links.sql` + `files/share.rs` + `tests/files_rss_stress.rs` + `files_share_links_lifecycle_scope_audit_and_public_download` + Web/iOS/Android FileCard 契约 | 5×200 MiB 并发 RSS 实测 `delta 3.55 MiB < 30 MiB`（`files-rss-stress.sh` 输出 `RSS_RECEIPT`，无 DB/未设 `BERRY_FILES_RSS_STRESS` 自动跳过）；Phase 3 外链 create/list/revoke/audit + 公开 `GET /s/{token}`（TTL≤7d、文件过期夹取、maxDownloads 原子扣减、410/404 语义、流式 Range 206、`hub_audit`）带库集测通过；Web 分享按钮 + client 方法单测通过；Android protocol 契约测试代码 + Compose FileCard/系统分享 Intent；iOS `DeliveredFile` 全链路 + FileShare client + SwiftUI FileCard/系统分享（BerryProtocol/BerryClient `swift build` 通过，CLI 无 Testing 模块）；剩余：`trait BlobBackend`/R2-S3（2.4）、真机 Android/iOS Gradle/Swift Testing 与生产部署收据 |
| `2.2-W3-03` | 部分（FFI 生产装配 + contracts 过渡 + compat 减 160 LOC） | `1877168b`/`aed743b9`/`e5174eaf`/`33e80ef2`；`250f52a9`（`CoreHubStream.kt`）与 `abd8370e`（`CompatSessionRoutes.kt` 等）按红队 FIX-02 冻结只减；本切片：抽 `contracts/` 过渡（fixtures/tokens/icons/toolSemantics，Android Gradle 0 读 `shared/`）；`HubGraph` 配对后开 `BerryCoreClient.open`（SQLite `hubs/<hub>/core/state.sqlite3`、load/save/shutdown），生产 `sseEngine=CoreHubStream`、`sessionStore=CoreSessionStore`（补 reopen/externalRefs/flush）、`messagesApi=CoreMessagesApi`（`CoreBackedChatSessionApi` 接 ChatViewModel/MessageWindowStores），`CoreTimelineSession` 驱动 Rust `TimelinePresenterFfi` 并把 `RenderItem[]`/patch 流交给 `ChatViewModel`；`enableLegacyCompat` 接 `sessionViewJson`/`publish`/visibility；物理删 `CompatRoutes.kt`（features/hub-settings/agent-model-config/voice/visibility/notices）与 `CompatCatalogRoutes.kt`（model-catalog 直连 v1），`CompatSupport.kt` 承接共享 helper（compat 3,652→3,492 LOC）；`jniLibs` sourceSet + CI 构建 host `berry-client-uniffi` 跑真 FFI 测试 + `android/scripts/test-rust-ffi.sh`；`CoreSessionStore` 补测试、修 SSE bearer-token 断言与 TimelinePatch offset 期望 | 剩余：iOS 直消费 6 大 Presenter；Android 手写 `MessageWindowStore`/`ChatViewModel` 派生（~11k 行）仍消费旧行模型而非全量 `RenderItem[]`；`data/compat/` 余 `CompatAuxRoutes`/`CompatSessionRoutes`/`CompatProjection`/`CompatCore`（约 3.5k LOC，等剩余 legacy 路由迁 v1 后物理删）；`shared/` 仍留 Web/iOS，待 `2.2-W3-04` 退场 |
| `2.2-W3-05` | 部分（A3 已清零 `c461780d`） | `0c3032b8` `rescue.sh` 接 Rust `berry-runner`/nginx；`relay.rs` 2,631→拆分后 `relay.rs` 1,316 + `relay/{limits 336,machine 686,body 315}`，`ws_runner.rs` 1,472、Web `useSSE.ts` 1,499 均 ≤1,500，全仓 Rust 生产文件 0 个超限；本切片 `785aa4de` `rescue.sh` 适配 `berry-shim`：macOS/USB 支持 `RESCUE_SHIM_LAUNCHD_LABEL`，Linux 优先 `berry-runner-ab.service`，兜底按 `slot-state.json` 选 `berry-shim run` / `berry-runner run`（无 `--cwd`），`runner-status` 追加 shim socket 与 slot-state 摘要；本切片 `78cbccaa` `deploy/scripts/selftest.sh` 新增 rescue 沙盒自测（假 curl/launchctl/systemctl/pkill/sleep：合法签名 restart-runner 兜底启动无 `--cwd`、同 nonce 重放不二次执行、坏签名拒绝并审计、过期静默忽略），selftest 40 项通过 | 生产 OOB 实机演练留账（投递签名命令 → 日志收据）；`ws_runner`/`useSSE` 贴线文件后续改动前先拆 |

---

## 4. 复盘补充项与待办尾巴（由原 §4.3 迁入并更新）

| 关联任务 | 复盘发现与已落地修复 | 仍需完成 / 出门口禁 |
|---|---|---|
| `2.2-W0-01` / `W1-06` | `1b9e5be3` 修 notice 水合折叠吞后续事件 + `DeliverySummary` 按消息判成败；`4b83043d` 启动回收 held / 唤醒 worker / `native_push` 全失败判错 | 4 类 legacy 告警、256 槽 mpsc、真实 `agent.notify` 入口、`key_template`；`hub-sla` 缺样本判失败与聚合时间窗 |
| `2.2-W0-03` | `67a2fd41`/`7843aba4` Hub 侧 `hub.ping` 发送等待直方图并纳入 `hub-sla` p95≤50ms | 满载中继 p99 留账；`ping_enqueued` 单槽覆盖 / `try_send` 失败无样本 |
| `2.2-W0-04` | `bceee92e`/`5643a521` Hub host-alert 兜底 + 自愈脚本 | AWS 异地 `age` 备份、restore drill 实跑、mysqldump PROCESS 警告、live blob tar 竞争 |
| `2.2-W0-06` / `W3-05` / 架构门禁 | **A3 检查器计数 bug**：`rust_prod_lines()` 遇首个 `#[cfg(test)]` 即截断，`relay.rs:833` 单函数使 2,631 生产行被计成 832 行；按真实 `mod tests` 口径统计，其余原报文件实为 `config.rs` 1,029、`notify.rs` 1,343、`plan.rs` 1,228、`turn.rs` ~1,441、`projection.rs` 1,482、`state.rs` 1,477、`ws_runner.rs` 1,434、`berry-client-uniffi/lib.rs` 1,438（均未超 1,500） | 修检查器 + 拆 `relay.rs`（2,631 行）并把 CI 硬红线钉死 `≤ 1,500`；`ws_runner.rs` 仍零余量，改动前先按模块拆；CI 纳入 wasm 新鲜度与 A3 真计数 |
| `2.2-W1-03` / `W1-06` | 生产 SLA 连续失败根因 `list_tool_call_events_before_many` 无 LIMIT 全 epoch 扫描；`bceee92e` 改类型索引 + 主键区间 + `read_pool`；迁移 `0045_session_events_type_seq_idx.sql` 补 `(session_id,epoch,event_type,seq)` 索引 | 持续观察内存与 timeline p95；仍有 `thinking.settled`/`JSON_EXTRACT` 慢查询；`hub-sla` 独立 fixture/CI 自测 |
| `2.2-W1-06` | JSON 日志、OTLP、SQL/RPC 直方图、`--metrics-file` 已通过 | 见上表 4 条加固 |
| 运维/验证 | nightly backup 成功但 restore drill 从未执行；`/version.json` 曾返回 SPA HTML（`W0-10` 后 nginx 已设 no-store，仍待 `web-swap.sh` 验收断言） | 真实混沌：Outbox SIGKILL / 满载 relay p99 / DR 还原 / OTA 篡改拒装；生产 `web-swap.sh` 验 `/version.json` |
| `W1-04` / `W1-05` × `W1-08` | `W1-08`（P10）已抢先合入本机小网关与采集/中继；`W1-04`/`W1-05` 的 4×4 真流式、独立 Relay WS、密钥环尚未开工——P10 接管后原本直连的会话实际进入 `stream:false` 整包缓冲小网关 | **立即给已抢跑的 P10 补 `W1-04`+`W1-05`**，否则流式体验倒退且后续返工；`W1-08` 剩余见上表 |
| `W1-07` / `W2-03` / `W3-02` × Web 布局专项 | 原 §8 布局专项要求深改旧 `HappyThread`/`workspace/store.ts`/`core-bridge/terminal.ts`，与 `W1-07` 极薄壳换核、`W3-02` 删 `core-bridge` 正面冲突（约 40–50% 白写）；且 D1–D17 未决 | 已将布局专项移入独立文档并在 **Berry 2.3**（`W1-07`/`W3-02` 后）一次性落地；Berry 2.2 只做纯 CSS/路由小修；D1–D17 必须在 2.3 该专项开工前拍板 |
| `W2-02` × `W2-06` × `W2-08` | 原 DAG 先做单槽原地双换装（`W2-02`）与 Windows 绕过运行中 `.exe` 锁的方案（`W2-06`），随后 `W2-08` 用 `slot-a/slot-b + berry-shim` 全部推翻 | 已把 **P12 Phase 1 合并进 `W2-02`**（Ed25519 + `tar.zst` + 磁盘 A/B 双槽 + `berry-shim` + 确认窗自动回滚）；`W2-06` Windows 复用 A/B 双槽并顺延 Berry 2.4；`W2-08` Phase 2/3 排入 2.3 并补 6 条分布式契约（见 `berry-2.2-runtime-ab-upgrade.md` §9.4） |
| `W0-09` × `W2-07` × `sensitive_paths.rs` | 代码层冲突：`sensitive_paths.rs` 在 `$HOME` 存在时把 `$HOME` 外全部路径判敏感（`send_file`/`file_put` 100% 误杀任意目录产物）；反向又漏了 `~/.berry-rust`/`*.credentials.env`；`local.rs:988` `read_file` 只查 `starts_with(cwd)`；`prepare_bot_home` 新目录 `canonicalize` 失败回落原路径 | `W0-09` 必须拆分「凭据防外泄黑名单」与「`$HOME` 目录约束」两张策略表；黑名单加入 `.berry-rust`/`*.credentials.env` 全机生效；`read_file` 过黑名单；`list_directory` 分页/预算/防环；`prepare_bot_home` 解析已存在父目录 symlink |
| `W0-02` `?token=` | 代码实测：`berry-runner/src/ws.rs:415`、`berry-client-core/src/frame.rs:228`/`ws.rs:208`/`ws_browser.rs:272`、`berry-runner/src/mcp_http.rs:88` 仍在拼/收 `?token=` | 切 `BERRY_ALLOW_QUERY_TOKEN=deny` 前必须先迁完这 5 处自有客户端（与冒烟/终端脚本一起），否则老 Runner 全网掉线 |
| P12 分布式契约 | 复盘发现只写 `active`/`candidate` 两种 role、无下行 in-flight 亲和路由、PTY 未定义、Hub 重启裂脑丢 A 事件、P10 网关切流空路由、共享状态文件 Lost Update | 已全部补进 `berry-2.2-runtime-ab-upgrade.md` §9.4（6 条契约） |

---

## 5. 文档重整记录（2027-01-01）

本次对 2.2 计划的**无损/纠错重整**（不改 Owner 已确认方向，只消冲突、补缺口、拆文档、纠计数）：
1. **拆分为 4 份单一职责文档**（避免 1,153 行巨石）：
   - `berry-2.2-architecture.md`：目标 G0–G8、铁律 L-01–L-21、支柱 P1–P12、33 任务与 2.2/2.3/2.4 发布火车、兼容窗、机械门禁、27 硬指标、11 Owner 决策；
   - `berry-2.2-ledger.md`：本文件（执行基线、交付收据、进度台账、复盘尾巴）；
   - `berry-2.2-web-layout-zcode.md`：原 §8 布局专项（排入 Berry 2.3，换核后实施）；
   - `berry-2.2-runtime-ab-upgrade.md`：原 §9 P12 A/B 升级（Phase 1 并入 `W2-02`，Phase 2/3 排入 2.3，并补 6 条分布式契约）。
2. **消解 6 组硬冲突**：P10 固定端口 `18790` ↔ P12 双活端口隔离（改按代际动态回环端口）；冻结 `android/.../compat/` ↔ P10 兼容路由（已合入切片冻结、后续只走 W1-07）；`shared zod` ↔ `shared/` 删除（改为阶段门禁）；Wasm 420/450/570/15/20 KiB 互相打架（统一：裸核 ≤420 → 终态 ≤520 KiB，单 PR >20 KiB 阻断、单 Presenter ≤15 KiB）；`?token=` 立即切断 ↔ `warn→deny` 双轨（明确先迁自有客户端再切 deny）；Linux `polkit/sudo` 提权 ↔ 禁远程 sudo RPC（无头 Linux 只给 `permission_denied` + 人工终端引导，永不自动提权）。
3. **纠错计数/引用/编号**：`四轮`→`五轮`、`30/32 项`→`33 项`、`十一大/24 项`→`十二大/27 项`、`Owner #1–#10/#1–#9`→`#1–#11`、`W2-07` 标 `P10`→`P11`、`§6 Web Parity`→`web-parity-baseline`、`W3-03` 错挂 Web W4→修正、`W3-05` `Web >800 LOC`→`≤1,500 LOC`；`W1-06` 由 `完成` 退回 `部分`；迁移号更新到 `0046`；A3 真实计数更新为仅 `relay.rs` 2,631 行。
4. **补齐 DAG 依赖**：`W2-02` 吸收 P12 Phase 1；`W2-08` 依赖 `W1-03/W1-04/W1-05/W1-08/W2-02`；`W2-06` 依赖 `W2-02`（复用 A/B 槽位）并排 2.4；`W2-07` 补 `W1-01/W1-07/W2-05/W3-03` 移动端卡片依赖；`W3-05` 补 `W2-08`；`W0-02` 补 5 处自有客户端 `?token=` 迁移。
5. **排期瘦身（发布火车）**：2.2 聚焦「止血 + 内核收口 + 网关补债 + 磁盘 A/B 升级底座 + 文件交付后端」；2.3 聚焦「极薄端壳换核 + 旧栈清零 + 双活排水 Cutover + Web 布局专项」；2.4 聚焦「Windows 全套运行时 + `berry-plugin` 接入 + P11 Phase 3」。全局 **WIP ≤ 3**：现有 `部分` 任务未结清剩余门禁前，不再新开 Wave 1/2/3 新坑。
