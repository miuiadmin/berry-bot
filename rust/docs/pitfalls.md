# Berry 工程避坑手册

> 最后核对：2026-12-30 · 覆盖 `rust-rewrite` 12-27 ~ 12-30（含 Berry 2.0 实施与 `40264a2f` 生产实测复盘）
> 配套宪法：[`architecture-constitution.md`](architecture-constitution.md)（G1–G12）· 开发 SOP：[`development.md`](development.md)
> 本手册只留**跨会话、高复发、有真实提交/线上证据**的结构性深坑，并写明每类坑对应的**防呆位置**。

---

## 1. 状态与类型坑（非法态 & 多源脑裂）

### 坑 1.1：松散字段表示互斥状态，终态与运行态同时成立
- **现象**：`TurnEnded` 写入了 `outcome="completed"` 和 `endedAt`，却忘了改 `turn.status`，导致所有已结束回合的 `status` 永久停在 `"running"`（`2b0cd4d7`）。
- **同源案例**：`GoalStatus::default()` 是 `Active`，`merge_from` 用 `incoming != default` 判断是否显式更新，导致暂停的 Goal 永远恢复不了（`e6bc6839`）；`ToolStatus::Interrupted/Unverifiable` 在 merge rank 里是终态，但 `is_terminal()` 不认。
- **防呆**：遵守宪法 **G2**——用 Rust `enum` 建模互斥生命周期，增量更新用显式 `Option`/presence，绝不拿 `Default::default()` 推断“未传”。

### 坑 1.2：前端二次拼装状态，旧 IndexedDB 缓存永久劫持 UI
- **现象**：Hub 与 `session_chat_render` 均确认 `session.thinking === false`，但手机端打开已结束 1.5 小时的 Claude 会话仍常亮 `• Thinking 19:37`、停止按钮可点、隐藏 Fork/Rewind，刷新页面也消不掉（`43f34d73`）。
- **根因**：`message-window-store.ts` 永久钉住 `agent-run-*` 行；`events.ts` snapshot 同步跳过终态 subagent 却仍补发其工具 `agent-run-trace` 行，合成卡死在 `running` 的 `CodexAgent` 卡片；`SessionChat.tsx` 又写了 `isRunning: props.session.thinking || hasRunningChildAgent`（此前 `8b1ee9be` 只修了 `useStopSession`，漏了 `useHappyRuntime`）。
- **防呆**：遵守宪法 **G1 / G2 / G10**；`check-architecture.sh`（A2）直接拦截 `SessionChat.tsx` 重新引入 `hasAbortableAgentRun` / `hasRunningChildAgent`；Web 2.0 必须推进 `message-window-store` + `reducerTimeline` 退场。

### 坑 1.3：手抄 Rust 常量名单导致未读/内容分类漂移
- **现象**：旧 Web `transcript.ts` 手写正则把 `workflow.*`/`subagent.*`/`background.*` 算成内容事件、漏掉 `command.completed`，导致已读会话被进度刷成未读（`08f19d76`）；Hub 未读曾直接拿 `seq` 差值估算，后改为按内容事件计数（`ea8ad81e`）。
- **防呆**：遵守宪法 **G6 / G8**——分类名单唯一真源在 `berry_protocol::event_class::CONTENT_EVENT_TYPES`，跨端由测试/导出锁死，不手抄正则。

---

## 2. 生命周期与重连竞态坑（定时器补丁循环）

### 坑 2.1：用固定超时修 Claude 回合终止，引发“五连补”
- **现象**：Claude CLI `--input-format stream-json` 打印 `result` 后不退出而等 stdin 关闭 → 早期不关 stdin 整夜挂死；加了 `1s` quiet close + `120s` 死线后（`0788dbe7` / `386eb3c1`），每轮尾帧重置静默计时拖满 120s，还误杀了仍在跑的后台 workflow；后续连打 `a6677c5b` + `10db730d` 才改为感知活后台任务/子代理/空 result。
- **防呆**：遵守宪法 **G3**——回合终止必须按显式活动轴状态机（主模型流 + 后台任务集 + 挂起交互集）判定，严禁用“静默 N 秒”猜结束。

### 坑 2.2：重连、Spool 回放、Resume 升级各自在回调里打特判 → 重复执行或卡死
- **现象**：`2a10f91c`（hello 不收回刚派发 prompt）→ `e55e568d`（防止同一 prompt 跑两遍）→ `580898e6`（等 `spool_drained` 才派新 prompt）→ `01e3b754`（发现 resume 升级切掉的 turn 等 `spool_drained` 会卡死，又改成在 hello 重发）。
- **根因**：连接恢复没有显式状态机，三个事件回调各自修改 `active_turns` 和队列。
- **防呆**：遵守宪法 **G3 / G7**——连接交接统一为 `Connecting → HelloAcked → ReconcilingTurns → DrainingSpool → Ready` 状态机；入站命令账本唯一归属 Hub，Runner 本地绝不做会自主重放旧命令的入站持久化队列。

### 坑 2.3：客户端本地停止定时器误杀下一轮
- **现象**：点击停止后 5s 强制停止计时器没在发送新消息时释放，用户在停止后 2 秒发新消息，5s 到点直接把新一轮杀掉（`8b1ee9be`）。
- **防呆**：一切异步取消/定时器必须绑定 `turn_id` 围栏，并在新回合被接受时显式 `release()`。

### 坑 2.4：多会话宿主机 `drain-then-upgrade` 用无超时标志位，卡死同机所有空闲会话
- **现象**：2026-12-30 05:02 对家里 Mac（`9713add0`，当时并行跑着 6 个会话）下发 `--upgrade-mode drain` 后，因同机其他 5 个长会话持续运行导致 Runner 停在 `state=staged`、未重启重连；本会话已空闲，但 `05:08` 定时任务消息与 `06:08` 人工消息均被无期限拦在 `session_prompt_queue` 中长达 1 小时，手机端显示「服务端已收到，Agent 尚未确认接收」（直至 `06:20` Runner 重连才放行）。
- **根因**：初版 `AppState.draining_machines` 用了无超时的 `HashSet<String>`，且只在 `runner.hello` 时清除，既无有界租约（lease），也无到期看门狗自动释放并刷队列（`dispatch_machine_queues_locked`）。
- **防呆**（已在 `40264a2f` 修复）：
  1. 任何机器级暂停派发（drain / hold / freeze）**一律禁止用无界布尔位 / `HashSet`**，必须带硬性到期时间租约（`HashMap<machine_id, expires_at_ms>`，`DEFAULT_DRAIN_LEASE_MS = 180_000`，`restarting` 态 30s，`current` 态立刻清）；
  2. 设置租约的同时必须挂到期看门狗：租约一到自动清标志并立刻拿 `queue_gate` 调用 `queue::dispatch_machine_queues_locked`，绝不让同机慢会话饿死空闲会话；
  3. 后续任何非 `drain` 升级模式（`idle`/`forced`/`resume`）或 RPC 失败路径都必须立即清除旧 drain 并刷队列。

---

## 3. 热路径阻塞、Panic 与顺序坑

### 坑 3.1：中文 UTF-8 字节切片 panic 跑在 Runner 帧读循环里，直接打断整台机器连接
- **现象**：Claude `AskUserQuestion` 提中文问题时，`berry-protocol/src/bots.rs` 的 `redact_matches` 按字节偏移切片中文触发 panic；又因为 `berry-hub/src/bots.rs` 在 runner WS 读循环里同步调用摘要函数，直接干断整台机器的 WS 连接，用户提交答案全部超时（`ef38f064`）。
- **防呆**：遵守宪法 **G4**——
  1. 字符串脱敏/截断必须按 `next_char_boundary` / `chars()` 步进，禁止裸 `&s[..n]`；
  2. 所有非核心派生逻辑（bot 摘要、推送、通知、统计）必须 `tokio::spawn` 或进 outbox，物理隔离出主帧读循环。

### 坑 3.2：无界/阻塞 WS 写拖死整条连接
- **现象**：对端停止读取时，写操作在主循环里阻塞，连带卡死读循环与心跳（`65e93f12` / `cb8a4c5b`）。
- **防呆**：遵守宪法 **G4**——每条 WS 连接固定“单写任务 + 有界 channel + 写退出即断读”。

### 坑 3.3：流关闭顺序倒置导致 `TurnEndReading` 误报“没有文本回复”
- **现象**：`acp.rs` 的 `flush_streams()` 先发 `MessageSettled` 再发 `ThinkingSettled`，导致 DSH 明明输出了完整回答，仍多发一条 `DeepSeek Harness ended this turn without a text reply. Its last output was a thinking block`（`f7547f83`）。同源：`stream_hold` 多处 flush 造成帧乱序（`c098a284`）。
- **防呆**：遵守宪法 **G4 / G7**——① 流收口按真实时序（先 thinking 后 message），且流合并缓冲必须保证 Drop/cancel flush；② 业务判据尽可能顺序无关（记 `saw_text` 而非只看最后一条事件）。

### 坑 3.4：Wasm 读循环里同步 `await` 快照 + 每事件深克隆整会话
- **现象**：Wasm `fetch` 曾无 timeout/AbortController，在 WS 读循环里直接 `await snapshot`，一个慢快照冻住全部会话（`811f4dab` / `k2k3-2`）；`apply_live_event` 每事件深克隆整个 `SessionState`（含 4096 条 `seen_event_ids`）（`k2k3-1`）。
- **防呆**：遵守宪法 **G4 / G5**——REST 一律带超时与 AbortSignal；resync 放独立 task；热路径增量更新不做整会话深克隆。

---

## 4. 适配器、MCP 与安全坑

### 坑 4.1：权限 always-allow 规则过授予 & 敏感路径可绕过
- **现象**：早期 `permission_rules.rs` 对非子命令工具只记首词前缀（允许一次 `rm`/`bash`/`python3` 后全放行）、无 command/path 时回退到全工具名 `Subject::Tool`、shell 分词漏掉单 `&`/`$(...)`/反引号/引号绕过、路径未规范化 `..` 与 symlink、规则不区分权限模式（`c4170cda` 开始重写）。
- **防呆**：遵守宪法 **G9**——只记精确展示的 argv 与规范化路径，不可解析即 fail-closed，每次改权限规则必跑攻击向量矩阵测试。

### 坑 4.2：按 flavor 手工复制 MCP 注入与鉴权，修一处漏三处
- **现象**：Pi loopback MCP 漏了 per-turn bearer（`28a186c7`）；Codex/Pi 的 bot home chat 漏了工具（`d0981772`）；bot home chat 漏了 `notify`（`dd10abe2`）；session peer 与 bot 工具参数名不统一（`5a8f683e` / `3fb9d901`）；`skill_lookup` 硬编码只查 dsh（`99918bab`）。
- **防呆**：遵守宪法 **G6**——所有工具与鉴权收口进 `berry-mcp` 唯一注册表，适配器只负责传输绑定，并用全 flavor 一致性测试守门。

### 坑 4.3：真实 Agent 协议形状与“脑补假定”不符
- **现象**：
  - **Claude**：resume 硬编码固定 user UUID 被 CLI 静默去重丢消息（`113976d3`）；API 错误帧的 `model` 是 `"<synthetic>"`、`result.subtype` 是 `"success"` 但 `is_error: true`（`e3a7d5f7`）；`diag` 裸子串查 `"400"` 误伤 `"400ms"`（`c7862ebe`）；`usage` 跨进程累计导致 `/api/v1/usage` 双计（`331c8770`）。
  - **Codex**：未按 `threadId` 过滤子线程通知导致子线程 `turn/completed` 污染主回合；`/compact` 终态未设 `outcome` 被误判 failed；`collaborationMode` 是对象不是字符串（`ba36a041`）。
  - **DSH**：0.3.0-rc.5 无原生 fork/rewind（已定案用 `seedHistory`），但 clear/delete/truncate 曾不清 `seedHistory`、rewind 后不清 runner 缓存的 `nativeSessionId`（`355b2cee`）；`subagent/end` 在 Cordis `ctx` 而非 `session/event`。
- **防呆**：遵守宪法 **G12**——先抓真实 CLI/ACP/JSON-RPC 原始帧建夹具，再写解析代码，禁止靠想象编 fixture。

---

## 5. 数据库、存储与容量坑

### 坑 5.1：复合 ID 长度超过 `VARCHAR(191)` 导致事件写库失败
- **现象**：子代理或带拼接前缀的 `call_id` / `correlation_id` 长度可达 266 字符，写入旧列直接报错丢事件（`c2666813` / `tools_timeline-5`）。
- **防呆**：遵守宪法 **G8**——所有外源/复合 ID 列宽或确定性哈希收口在协议/存储层统一约束，新迁移提前测超长边界值。

### 坑 5.2：迁移撞号导致 Hub 崩溃循环 1,480 次
- **现象**：12-28 两条并行线各自提交了编号 `0020` 的不同迁移，sqlx 校验和冲突致 Hub 反复崩溃、大面积 502（停机 53 分钟）。
- **防呆**：遵守宪法 **G11**——迁移只增不改、编号唯一；`check-migrations.sh` + `deploy-hub.sh --check-only` 对生产 `_sqlx_migrations` 逐条校验 SHA-384。

### 坑 5.3：大 Snapshot（1.79 MB）+ 巨型 DOM 卡（15,000 节点）拖死手机端
- **现象**：曾误以为 Wasm 解析慢，实测分段计时后发现是 1.79 MB JSON 下载与 `@assistant-ui` 把相邻块拼成 1.5 万节点的巨卡（`3dbf6251` / `11bac2b0` / `7b806195`）。
- **防呆**：遵守宪法 **G5**——先分段计时再优化；首屏 snapshot 坚持轻状态头（< 50 KB），大内容外置 blob，前端限制单卡与挂载窗口大小。

---

## 6. 交付、部署与多会话协作坑

### 坑 6.1：部署脚本“先停活服务再验包”
- **现象**：`hub-swap.sh` 遇到已被清理的上传包时，先停了在线 Hub 才发现文件缺失（`89a61578`）。
- **防呆**：遵守宪法 **G11**——所有运维脚本严格两阶段：Stage 1 全部校验通过前，绝不触碰活进程。

### 坑 6.2：并发宿主机上 Runner `staged` 永远等不到全空闲
- **现象**：家里机有 4–5 个并行会话轮流跑，默认 `staged` 升级等整机 0 活跃回合，卡住 1 小时以上切不到新版，导致已修的 `内核` 误报继续在旧 runner 上复现。
- **防呆**：遵守宪法 **G11**——2.0 必须落地 `drain-then-upgrade`（停派新 turn、等当前在途 turn 结束立刻换盘）。

### 坑 6.3：多会话共用同一工作树互相污染 commit
- **现象**：12-28 互盖引发 3 次线上回退；12-29 甚至出现并行会话正在编辑同一文件 `acp.rs`，一不小心 `git add` 就把对方未编译通过的半成品带进提交。
- **防呆**：遵守宪法 **G12**——并行开发强制独立 `git worktree` + 私有 `CARGO_TARGET_DIR`；同一分支同一时间只允许一个部署者；只从 tip 干净工作树构建。

### 坑 6.4：测试静默 Skip + 宿主 `BERRY_*` 污染测试 Runner
- **现象**：未设 `BERRY_TEST_MYSQL_URL` 时带库测试静默 skip 报绿；在 Berry 会话里跑测试时，测试起的假 runner 读到了宿主真实 `BERRY_*` 环境变量去动了生产 spool（`6fca059b`）。
- **防呆**：遵守宪法 **G12**——`check.sh` 强制 `BERRY_TEST_REQUIRE_DB=1` 且剥离所有无关 `BERRY_*` 环境变量。

### 坑 6.5：通知配额共享抢爆 + 告警失败仍置位
- **现象**：ServerChan 免费档 5 条/日被主机告警和中枢通知抢光；`hub-alert.sh` 在无任何通道发送成功时就写了 `alerted=1` 并消耗冷却。
- **防呆**：遵守宪法 **G11**——密钥只放主机 `600` 权限 env；中枢配额显式封顶且默认不让 agent `notify` 消耗 ServerChan；只有确认发送成功才置位和记冷却。
