# Berry 2.1 历史遗留与架构缺口全面清零计划（基于 12-Agent Workflow 对抗核验）

> **生成基线**：`a6c12b2f`（2026-12-31）· 来源：`berry-2-1-legacy-audit` 两阶段 12-Agent 对抗审计（47 条候选 → **43 confirmed / 1 partial / 3 by_design_deferred / 0 误报**）。
> **执行纪律**：每波次提交前必过 `BERRY_CHECK_STRICT_CLIPPY=1 bash rust/scripts/check.sh --quick`（A1–A7 架构宪法、12/12 Workflow 40 位 SHA 锁、env-docs、Wasm 体积棘轮）+ `bun scripts/architecture/check.ts`（RFC-001 `0/0/0`），同步 `main = origin/main = rust-rewrite = origin/rust-rewrite`，有运行面变更则滚动上线生产并跑 `berry-rust-sla.service` 留收据。

---

## Wave 0 · 首批 Critical / High 阻断项（✅ 已完成并上线生产 `cd5b6d93` → `173effad` → `a6c12b2f`）

| 编号 / Parity ID | 级别 | 修复内容与实证 |
|---|---|---|
| `LEGACY-01` | Critical | 修复 `.github/workflows/auto-merge.yml` 与 `.github/scripts/auto-merge.cjs` 绑定的已删 TS 工作流与幽灵检查名，切换至现役 `[Rust stack, Architecture, berry-bot-android]` 与 `['check', 'web-check']`。 |
| `HB-P2`（`CB-01`/`HS-01`） | Critical | `berry-hub/src/bootstrap.rs` 白名单放行并持久化全部 9 项 Hub 布尔开关至 MySQL `hub_settings` 且读路径镜像入 `featureFlags`；`peer_tools.rs` 全部 4 条路由强制校验 `disablePeerTools` / `peerToolsBotsOnly`（`403 peer_tools_disabled`）；`routes-settings.ts` 接入真实读写，消除内存 `WeakMap` 假保存。 |
| `WB-P3`（P1）& `WB-P6` | High | `web/src/core-bridge/projectionCore.ts` 合成默认 `capabilities.conversationHistory` 与 `concurrentClients: true`，解锁全部 Rust 会话的 Fork/Rewind 菜单与 Codex 计划卡。 |
| `HS-02`（`W3-02`） | High | `AppState` 剩余 6 个无界 `HashMap`（`commands`/`stream_starts`/`runner_handshakes`/`turn_numbers`/`session_namespaces`/`session_tokens`）全部加 4096 硬上限与过期淘汰。 |
| `HS-03`（`2.1-W2-03`） | High | `notify.rs` 新增 `Notifier::deliver_notice()` 同步 `await` 真实 HTTP 投递结果；`notice_planner.rs` `"sinks"` 分支不再 fire-and-forget，失败真正进入 5 次指数退避 Outbox 重试与死信链。 |
| `RACF-01`（局部 / `RC-L1`） | High | `tool_transport.rs` 落地真实 `local/skill_list`、`local/skill_lookup`、`local/search_files` 与有界 `local/search_content`（≤200 文件、≤1 MiB/文件、≤50 命中，跳过 `.git`/`node_modules`/`target`），0 Hub 往返。 |
| `LEGACY-02/06/07/08`（局部） | High/Med | 清除 `build-release.sh` 的 `web-next/` 打包、清除 `web/vite.config.ts` 的 `/socket.io` 代理与 `hapidev.weishu.me`、删除 `check-secrets.sh` 死豁免、清除 `shared/` 零引用服务端文件锁及 `proper-lockfile`（`bun.lock` 冻结校验绿）。 |
| Workflow UI 乱码修复 | High | `berry-runner/src/workflow.rs::read_quoted` 跳过含 `${...}` 动态插值的反引号模板字面量，杜绝 `Agent audit:${slice.id}` 泄露至聊天页。 |

---

## Wave 1 · 死脚本、CI、Cargo Workspace 与部署面彻底清零（6 项）
**状态**：✅ 已全部完成并同步主干（`756ddeff`：净删 3,400 行死代码与 45 个传递依赖 crate，`0 basic-toml`、`check-pitfalls 0 findings`、`RFC-001 0/0/0`）。

**目标**：全仓 0 个指向已删 `cli/`、`hub/`、`relay/`、`web-next/`、`deploy/` 的死脚本/死规则，彻底清零 `basic-toml` 传递依赖。

| 序号 | 审计 ID / Parity | 精确落点 | 验收门禁 |
|---|---|---|---|
| **W1-1** | `LEGACY-02`（收尾） | 清理 `rust/deploy/scripts/quickstart.sh:38,374-376` 的 `web-next` 分支；删除失效 `rust/deploy/systemd/berry-web.service` 与 `rust/deploy/env/web.env.example`；同步更新 `rust/deploy/README.md` 与 `rust/docs/quickstart.md`。 | `rg 'web-next' rust/deploy` 0 命中；`selftest.sh` + A4 文档链接检查全绿。 |
| **W1-2** | `LEGACY-03`（`WB-X1`） | 将 `rust/Cargo.toml` `members` 显式列出并 `exclude = ["crates/berry-client-uniffi"]`，重生成 `rust/Cargo.lock` 彻底移除 `uniffi`/`askama`/`basic-toml` 传递链（`2.1-W3-04` 移动端解冻时独立 manifest 门控）。 | `rg 'basic-toml' rust/Cargo.lock` 0 命中；`check.sh` + `cargo-audit` 全绿。 |
| **W1-3** | `LEGACY-04`（`RC-L3`） | 重写根目录 `install.sh` 对接 `rust-release.yml` 产物（`berry-runner-${PLATFORM}`、`berry-${PLATFORM}`、`SHA256SUMS-${PLATFORM}.txt`）与 `/api/v1/machines`；停用或改写 `desktop/macos/build.sh` 脱离已删 `cli/`。 | `bash -n install.sh` 通过；`rg 'cli/dist-exe\|/cli/machines/' install.sh desktop/` 0 命中。 |
| **W1-4** | `LEGACY-05` | 迁离/停用 `.github/workflows/ios.yml:52` 依赖旧 `hub/src` 的 `continuity-device.sh`；清理或迁移 `web/e2e/{timeline-hub,timeline-query,agent-directory,session-commands,unified-weak-network,android-usb-acceptance}.mjs`、`e2e/continuity/{approval-race,run,delivery,pi-steer}.mjs`、`scripts/dev/{seed-codex-web-fixture.ts,self-test-codex-web-env.sh,mermaid-lightbox-seed-session-db.ts}` 及根 `package.json:26` 旧 SQLite 入口。 | `rg '(hub|cli)/src' ios/scripts web/e2e e2e scripts/dev` 0 命中；`ios` / `Rust stack` / `Architecture` CI 绿。 |
| **W1-5** | `LEGACY-07` | 清理 `scripts/check-pitfalls.ts` 仅扫已删目录的 2 条空转规则与 11 条已删豁免项，将 `no-new-legacy-hapi-identifier` 扩展至 `rust/deploy/` 与 `scripts/`；清理 `.github/workflows/architecture.yml:52,114` 的死 `android` 分类与过时注释。 | `bun scripts/check-pitfalls.ts` & `Architecture` CI 绿。 |
| **W1-6** | `LEGACY-08`（收尾） | `web/vite.config.ts:38` 版本真源改读 `rust/Cargo.toml`（脱离 `shared/src/buildInfo.ts` 耦合）；清理 `web/README.md:215` 残留的 `socket.io-client` 描述。 | `web` `typecheck` + `vite build` 绿；`rg 'socket\.io' web/` 0 命中。 |

---

## Wave 2 · Runner 适配器、CLI-First 脱胶、OTA 验签与救援闭环（7 项）
**状态**：✅ 已全部完成并发布生产 Runner（`d80a64e1` → `3d7af7a5` → `9d3f010c` → `6b816f74`：`berry ask`/`display-image`、OTA 内嵌 `ota-public.pem` Ed25519 + Range + 早启动换装、Pi 对话框桥、Cursor ACP 扩展与认证、Codex 参数透传、Claude 流式 `ai-title`、DSH 磁盘指纹、`HubFailoverManager` 主备切回与 Rust 救援脚本）。

**目标**：彻底去除 4 端 MCP 胶水与明文 `BERRY_SESSION_TOKEN` 注入，补齐全部 Runner 高级能力与供应链安全。

| 序号 | 审计 ID / Parity | 精确落点 | 验收门禁 |
|---|---|---|---|
| **W2-1** | `RACF-01`（收尾 / `RC-M3`/`RC-M5`） | `berry-cli/src/main.rs` 补齐 `berry ask`（对接 `QuestionBroker`）与 `berry display-image`；`tool_transport.rs` 补齐 `local/display_image`（上传 `/api/v1/files` 并发射 `tool.image`）并修复 `WarmProcess` 存活期 socket 提前 drop；为 4 端注入 per-flavor `berry` CLI 引导（含 Cursor rules overlay）并分步剥离 `mcp_bridge`/`mcp_http` 与明文 `BERRY_SESSION_TOKEN`。 | 4 端无明文 `BERRY_SESSION_TOKEN` env；`berry` CLI 全子命令集测绿。 |
| **W2-2** | `RACF-02`（`RC-P4` / `W3-01`） | `berry-runner` 引入 `ed25519-dalek`（零 RustSec CVE）并 `include_str!("../ota-public.pem")` 校验签名清单（`{payload, signature}`、16 KiB 上限、多源摘要一致性）；`stage_beside` 支持 HTTP `Range` 断点续传；`apply_staged_at` 增加 macOS `codesign` 校验/保真；将 `apply_staged_at_start()` 前置到 `main.rs` 最早期。 | 合法/篡改签名、Range 续传、3 次启动失败自动回滚单测全绿；`cargo-audit` 0 CVE。 |
| **W2-3** | `RACF-03`（`RC-M6`） | `adapters/pi/runtime.rs` `ReaderCtx` 注入 `QuestionBroker` + `Arc<Connection>`，拦截 `extension_ui_request`（`confirm`/`select`/`input`/`editor`）发射 `question.requested` 并将响应/超时写回 `extension_ui_response`。 | Pi 对话框确认/取消/超时回归测试通过。 |
| **W2-4** | `RACF-04`（`RC-M4`/`RC-M14`） | `adapters/acp/interactions.rs` 支持 Cursor 反向请求 `cursor/create_plan`（计划审批 + 接受后继续 prompt）、`cursor/update_todos`、`cursor/generate_image`；`adapters/acp/runtime.rs` 在 `initialize` 后解析 `authMethods` 并按需执行 `authenticate`。 | ACP 反向请求与认证握手单测通过。 |
| **W2-5** | `RACF-05`（`RC-P2`）& `RC-P7` | `commands.rs` / `TurnContext` / `adapters/codex/runtime.rs` 透传 `serviceTier`/`personality`/`developerInstructions`/`clientUserMessageId`/`skills`（消除 `developer_instructions: null` 硬编码）；`adapters/claude/parse/dispatch.rs` 消费流式 `ai-title` 发射 `SessionTitleChanged`（遵守 `title_locked`）。 | Codex 线程/回合参数与 Claude `ai-title` 单测绿。 |
| **W2-6** | `RACF-06`（`RC-P10`） | `adapters/acp/runtime.rs::warm_fingerprint` 纳入 `dsh` 可执行文件（含 symlink 目标）及插件目录磁盘 `mtime/size/inode` 指纹；`run_warm_turn`/`run_turn` 增加「零工具调用 + 瞬时失败」有界重试（最多 1 次，退役坏热进程重建）。 | 热进程二进制变更自动退役 & 零工具调用瞬时重试单测绿。 |
| **W2-7** | `RACF-07`（`RC-M10`）& `RACF-08`（`HB-L1`） | `ws.rs` 封装 `HubFailoverManager`（连续失败阈值、切源防抖、备用入口下后台周期 `/health` 探测主入口并在空闲时自动切回）；`rust/deploy/rescue/` 全部脚本改写适配 Rust `berry-runner` 与标准 nginx 路径，消除旧 `berry-bot` 与 1Panel 路径。 | 主备切源+空闲切回单测绿；`bash -n rust/deploy/rescue/*.sh` 绿。 |

---

## Wave 3 · Hub/Store 语义补齐与零复制历史读链（6 项）
**状态**：✅ 已全部完成并热换装上线生产 Hub（`a8f18a54` → `6b816f74`：`session_epoch_cuts` 零复制血缘事件读链、`/api/v1/usage` 多维 `daily`/`byAgent`/`sessions`/`range`、游标消息上下文路由与搜索分页 `offset`/`hasMore`、真实 `/api/v1/machines/{id}/recovery` 账本与定时任务摘要投影）。

**目标**：消除 fork/rewind 事件物理复制，补齐用量多维聚合、消息上下文游标、恢复账本与额度接口（0 假空 200）。

| 序号 | 审计 ID / Parity | 精确落点 | 验收门禁 |
|---|---|---|---|
| **W3-1** | `HS-04`（`2.1-W2-03`） | `berry-store/src/events.rs::list_events` 与时间线/快照读链沿 `session_epoch_cuts` 逻辑拼接父历史；移除 `fork.rs` 中 `replay_events` 对 `session_events` 的全量物理复制；`retention.rs` 保护仍被子会话引用的父 epoch 范围。 | 真 MySQL `fork` / `rewind` / `retention` 集测全绿；`fork` 0 事件行复制。 |
| **W3-2** | `HS-07`（`HB-P6`） | `berry-store/src/usage.rs`、`search_usage_http.rs` 与 `wire.rs` 补齐 `range`/`timeZone` 解析、按日分桶 `daily`、按 `s.agent` 分组 `byAgent` 及 `COUNT(DISTINCT session_id)` `sessions`/`requests`；接入 `routes-settings.ts` 替换空数组硬编码。 | 真 MySQL usage 聚合集测绿；Web 用量页日趋势与按 Agent 分布图有真实数据。 |
| **W3-3** | `HS-08`（`WB-P16`） | `messages_http.rs` + `berry-store` 新增基于 `(session_id, seq)` 双向查询的 `GET /api/v1/sessions/{id}/messages/{message_id}/context?before=&after=`；`search.rs` / `SearchResponse` 补游标或 `offset` 分页与 `hasMore`；删除前端 `routes-search.ts` / `routes-session-ops.ts` 重复路由。 | 真 MySQL 上下文定位 & 搜索分页集测绿；0 500 行硬窗截断。 |
| **W3-4** | `HS-05`（`HB-M1`）& `HS-06`（`HB-M2`） | 基于 `runner_resumes` 实现 `GET /api/v1/machines/{id}/recovery` 最小持久账本（或明确 404 fail-closed + 删死 UI）；对 `AgentQuotas` 按产品取舍实现 Runner 配额探测 op + `/api/v1/usage/quotas` 缓存，或清理假空 200 路由与死卡片。 | `routes-settings.ts` 0 假空 200 伪装。 |
| **W3-5** | `HB-P5` & `WB-P12` | 补齐低成本模型通道的标题建议/自动标题回退（遵守 `title_locked`）；`timeline.rs` 与 `facadeRoutes.ts` 支持 `previewMode=1` 截断元数据与 `minConversation=1` 首屏补全。 | 真 MySQL timeline 集测与自动标题单测绿。 |
| **W3-6** | `WB-P11` / `WB-P15` | 会话列表摘要计入带 `client_local_id` 的定时任务（`futureScheduledMessageCount`/`nextScheduledAt`）并广播 `scheduled-matured`；统一 `importedAt` / `codexImportedAt` 字段投影。 | 列表定时徽标与导入标记测试绿。 |

---

## Wave 4 · Web / Wasm 原生化、全事件契约与死 UI 退场（5 项）
**状态**：✅ 已全部完成并热换装上线生产 Web（`9bf64e27` → `9d3f010c` → `6b816f74` + 终版 Wasm：`outboxJson`/`retryOutbox`/`syncFromSnapshotLightOutcome` 导出、IndexedDB + Web Locks/BroadcastChannel 多标签协同、全 flavor 模型目录、全 6 类剩余 `BerryEvent` 零漏映射、`bootstrap.serverTime` + `X-Berry-Server-Time` → `HubClock`、未打开审批徽标、机器 `workspaceRoots`/`hostHealth`/`runnerState` 与 3 组死路由清理）。

**目标**：达成 `berry-2.1-parity-addendum.md` §6 **Web Parity 100% 门禁**，为 `core-bridge` 最终退场扫清最后障碍。

| 序号 | 审计 ID / Parity | 精确落点 | 验收门禁 |
|---|---|---|---|
| **W4-1** | `CB-02`（`WB-P7` / `W1-03`） | `berry-client-wasm` 落地真实 IndexedDB 异步游标/状态存储（替代 `localStorage` 5 MiB 阻塞上限），导出 `outbox` 与 `persistedState` API（修正 `client.rs:212` 错位注释）；在核心客户端接入 `Web Locks + BroadcastChannel` 多标签 Leader 单 WebSocket 复用。 | Wasm `gzip-9 ≤ 570 KiB` 棘轮绿；多标签单连接 & IndexedDB 断点续拉测试通过。 |
| **W4-2** | `CB-04`（`WB-P2` P1） | `routes-sessions.ts` 与 `/api/v1/models` 解除仅 `claude`/`dsh` 作用域限制，补齐 `codex`/`cursor`/`opencode`/`pi`/`berry`/`hermes`/`zcode` 等全 served flavor 的当前模型、`reasoning-effort-options` 与 `model-variants`。 | `SessionChat.config-visibility.test.tsx` 与全 flavor picker 测试绿。 |
| **W4-3** | `CB-05`（`WB-P9`/`WB-P10`/`WB-P14`） | `eventsHub.ts` 与原生 v1 消费者补齐 6 类新事件（`session.model.changed`、`agent.status.changed`、`session.commands.changed`、`command.started`/`completed`、`usage.thinking`）+ 全事件类型契约测试；Hub + Wasm + Web 接通 `hub.machines.changed` 实时广播；`BootstrapResponse` 补 `serverTime` 且 `transport.ts` 读取 `x-berry-server-time` 喂给 `HubClock`。 | `BerryEvent` 全枚举 0 未映射 `default`；机器上下线/升级状态秒级推送。 |
| **W4-4** | `CB-07` / `CB-08`（`WB-P4`/`WB-P5`/`WB-P8`/`WB-P13`） | 会话列表消费 `dto.statusSummary.permissionsPending`/`questionsPending` 显示未打开审批徽标；`projectMachine` 投影 `workspaceRoots`/`hostHealth`/`runnerState.upgrade`；Web 首屏启用 `syncFromSnapshotLight`（`?light=1`）；清除 `facadeRoutes.ts` 中 3 组重名遮蔽死路由。 | 首屏包体显著下降；未打开会话审批红点与目录浏览按钮正常可用。 |
| **W4-5** | `CB-06`（死 UI 清理） | 移除 §3.2 已拍板废弃入口（Voice 设置页、SQLite 存储卡、假按条数 DB Prune dryRun/进度条、LoginPrompt 无效 Passkey 按钮、Agent 终端壳），废弃路由统一 fail-closed 404/410。 | 0 死开关、0 假空 200、0 501 toast；`web` 全测 + `0/0/0` RFC-001 绿。 |

---

## 显式延后清单（By-Design Deferred · 3 项，不列入本轮阻塞）

| 项 | 归属波次 | 冻结原因 |
|---|---|---|
| `shared/` 移动端共享资产最终物理退役 | `2.1-W3-04` | 保护现役 Android（6,396+ 用例）与 iOS 黄金测试，待移动端 UniFFI 换核完成后统一退役。 |
| `android-next/` & `ios-next/` 原型目录清理 | `2.1-W3-04` | 与移动端换核收口同步执行。 |
| 原生移动推送整链（APNs / FCM / 每设备 `pushKey`）与 UniFFI 换核 | `2.1-W3-04` + `2.1-W3-05` | 需真机推送证书与移动端发布窗口联调。 |
