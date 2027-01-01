# Berry 开发者与 AI 工程基建指南

> 最后核对：2026-12-29 · 快照 `rust-rewrite` `c2666813`
> 上位规范：[`architecture-constitution.md`](architecture-constitution.md) · 避坑手册：[`pitfalls.md`](pitfalls.md) · 快速上手：[`quickstart.md`](quickstart.md)
> 本文规定**日常开发的标准动作、并行隔离规范、常见改动 SOP 与验证门禁**，避免靠口头约定协作。

---

## 1. 并行开发标准工作流（强制 Worktree 隔离）

多人或多个 AI 会话同时改 `rust-rewrite` 时，**禁止挤在主工作树里互相污染 `git status` 和编译缓存**。

```bash
# 1. 为当前任务从最新 tip 拉一个独立 worktree（路径放 /tmp 或同级目录）
cd /Users/murongcheng/code/berry-bot
git fetch origin
git worktree add ../berry-wt-<task> -b wt/<task> rust-rewrite

# 2. 在独立 worktree 内使用私有 target 目录跑编译/测试
cd ../berry-wt-<task>/rust
CARGO_TARGET_DIR=$HOME/.cargo-target-<task> cargo test -p <crate>

# 3. 合并前回到主分支对齐最新 tip，确认只包含本任务文件
git status --short
git diff --stat rust-rewrite..HEAD

# 4. 任务合入后立即回收 worktree（禁止留孤儿目录堆积在 /tmp）
cd /Users/murongcheng/code/berry-bot
git worktree remove ../berry-wt-<task>
git branch -d wt/<task>
git worktree prune
```

> **Worktree 清理纪律**：每周或发现 `git worktree list` 超过 4 个时，核对并清理已合入的孤儿 worktree，防止 `/tmp` 与私有 `target` 吃满本机磁盘。

- **绝对禁止**：在共享主工作树执行 `git add -A`、`git checkout -- .`、`cargo clean`（会清掉别人共享的 `~/.cargo-target`）。
- **开启提交前钩子**（每个 clone 执行一次）：
  ```bash
  git config core.hooksPath .githooks
  ```
  提交前会自动执行 `check-secrets.sh --staged`、`check-staged-fmt.sh` 与 `check-architecture.sh --staged`。

---

## 2. 环境与常用命令速查

| 任务 | 命令（注意工作目录） |
|---|---|
| 一键全量 Rust 门禁 | `bash rust/scripts/check.sh`（密钥 → 迁移 → 架构宪法 → fmt → schema → clippy → 带库全量测试） |
| 仅快速静态门禁 | `bash rust/scripts/check.sh --quick`（跳过 workspace 测试） |
| 架构宪法机械核验 | `bash rust/scripts/check-architecture.sh`（支持 `--staged`） |
| 重生成协议 JSON Schema | `cd rust && cargo run -q --locked -p berry-protocol --bin berry-schema > schema/berry-protocol.schema.json` |
| 检查 wasm32 编译 | `cd rust && cargo check --target wasm32-unknown-unknown -p berry-client-core -p berry-client-wasm` |
| 重建 wasm pkg | `bash rust/scripts/build-wasm-pkg.sh`（重建 `pkg/` 并写下源码指纹 `pkg.source-hash`，两者一起提交）。进 wasm 的源码（client-wasm / client-core / protocol / domain 的 `src/`、`Cargo.toml`、`Cargo.lock`）一变就要重建：`check.sh` 与 `deploy-web.sh` 以 `check-wasm-fresh.sh` 核对，不同步就不过。详见 `rust/crates/berry-client-wasm/README.md` |
| Web 类型检查 + 单测 | `cd web && bun run typecheck && bun run test`（或 `npx tsc --noEmit && npx vitest run`） |
| 部署 Hub | `bash rust/deploy/scripts/deploy-hub.sh --label <label>`（先 `--check-only` 预检迁移） |
| 回滚 Hub | `bash rust/deploy/scripts/deploy-hub.sh --rollback` |
| 部署 Web | `bash rust/deploy/scripts/deploy-web.sh --label <label>` |
| 部署 Runner | `bash rust/deploy/scripts/deploy-runner.sh --label <label>` |

> **带库测试要求**：`check.sh` 默认 `BERRY_TEST_REQUIRE_DB=1`，自动探测本机 MySQL `127.0.0.1:33307 → 33306`，找不到直接报错，**不允许静默跳过**。且会自动剥离调用环境里的 `BERRY_*` 生产变量，防止测试 runner 误连生产 hub 或打开生产 spool。

---

## 3. 五类高频改动标准 SOP

### 3.1 新增或修改协议事件 / 记录字段（`berry-protocol`）
1. 只做**加法演进**：新字段必须 `#[serde(default)]` 且为 `Option<T>`；新枚举或可扩展枚举必须带 `#[serde(other)] Unknown`。
2. 在 `berry-protocol/src/event_class.rs` 登记事件分类（`CONTENT_EVENT_TYPES` 等），**禁止在 store/web 另抄一份名单**。
3. 若新增记录字段，同步更新对应 `merge_from`（用显式 presence，不用默认值判等），并补充**全字段 fold 测试**（覆盖 store projection、client-core state、snapshot overlay）。
4. 重生成 `rust/schema/berry-protocol.schema.json`，并补充旧 JSON 反序列化兼容测试。
5. 同步更新 `rust/docs/protocol-v1.md`。
6. 上线顺序：**Hub → Web/Wasm → Runner**。

### 3.2 新增数据库迁移（`berry-store/migrations/`）
1. 用 `bash rust/scripts/next-migration.sh <snake_name>` 取当前 `MAX + 1`（`--create` 生成安全模板）；rebase/merge 后再跑一次确认不被并行线抢先，**严禁修改、重命名或删除任何已提交迁移**。
2. 遵循 **Expand → Contract**：先加表/加可空列/加索引；删旧列或改约束必须等到所有旧二进制完全下线后的后续发布。
3. 外源/复合 ID（如 `call_id`、`correlation_id`、`event_id`）必须确认最大合法长度，禁止拍脑袋用过窄 `VARCHAR`。
4. 跑 `bash rust/scripts/check-migrations.sh` + 带库 `cargo test -p berry-store`。
5. 若改变写入表结构，写明**双写期与回滚只换二进制不碰库**的兼容验证。

### 3.3 新增或修改 MCP 工具 / 权限规则
1. 工具定义、JSON Schema、能力要求、审批标注全部集中在单一注册表（2.0 目标 `berry-mcp`；现役检查 `session_tools.rs` / `bot_tools.rs` / `mcp_bridge.rs` / `mcp_http.rs`），**确保 Claude / Codex / ACP(DSH) / Pi 全 flavor 同 schema、同鉴权、同参数名**。
2. 任何 HTTP loopback 端点必须校验 per-turn/per-session bearer token。
3. 任何权限规则改动必须默认 fail-closed（精确 argv + 规范化路径 + 同模式同会话），并补充**攻击向量矩阵测试**（`..`/symlink/引号/转义/子 shell/管道/重定向/跨模式）。

### 3.4 新增或修改 Agent 适配器（`berry-runner`）
1. **先抓真实样本，再写解析**：用真实安装的 CLI/ACP 抓取原始 stdout/JSON-RPC 帧存入测试夹具，禁止只写“理想化假输出”。
2. **禁止在巨石文件继续堆代码**：改动超过 100 行的新逻辑时，优先按职责拆子模块（如 `adapters/<flavor>/{lifecycle,parse,permissions,tests}.rs`），不得触发 `check-architecture.sh` 棘轮红线。
3. **强制覆盖 5 条边界测试**：首 token 与中文流、工具调用与失败、权限/提问审批与取消、断连重连/升级恢复、终态后无残留 120s 尾巴且不误杀后台任务。
4. 流收口必须保证 `ThinkingSettled` 先于 `MessageSettled`，且异步缓冲带 Drop/cancel flush。

### 3.5 修改 Web 前端（`web/`）
1. **零业务兜底原则**：状态判断（运行态 `thinking`、未读计数、排队可取消态、工具终态）直接消费 Hub/Wasm 权威投影，严禁在 React 组件里拼接二次启发式条件（例如把旧缓存块状态 OR 进 `isRunning`）。
2. 涉及性能问题必须**先分段计时取证**（`fetch_ms` / `apply_ms` / `render commit` / DOM 节点数），严禁凭猜测优化。
3. 部署后按**真实用户环境**核对：带旧 Service Worker 的持久 profile、中文工具消息、已结束会话无 `• Thinking`、未读点击清除、列表 5 秒内收敛、上翻页不跳位。

---

## 4. 模块与文件拆分规范

现役巨石文件（如 `acp.rs`、`codex.rs`、`claude.rs`、`http.rs`、`message-window-store.ts`）是近期冲突与 bug 的重灾区。遵循以下拆分约定：

1. **新生产文件软目标 ≤ 600 行，硬上限 1,500 行（不含 `#[cfg(test)]` 单元测试）**，由 `rust/scripts/check-architecture.sh` 守门。
2. **优先模块目录，谨慎拆 Crate**：
   - 需要被 Hub + Client + Wasm 跨端复用的纯逻辑 → 独立 crate（如 `berry-protocol`、`berry-domain`、`berry-mcp`）；
   - 仅在同一二进制内划分职责的适配器/路由 → crate 内子目录模块（如 `src/adapters/claude/`、`src/routes/`），保持编译快、跨边界改动成本低。
3. **单文件职责单一**：路由文件只做参数解包与错误映射，不写业务逻辑；状态机文件不碰网络和 SQL；网络传输文件不做业务摘要或通知拼装。

---

## 5. 文档同步约定

改代码时按决策树同步对应唯一真源（详见 [`README.md`](README.md)）：
- 改工程红线 / 门禁规则 → [`architecture-constitution.md`](architecture-constitution.md) + `rust/scripts/check-architecture.sh`
- 踩出新型结构性深坑 → [`pitfalls.md`](pitfalls.md)
- 改日常协作 / 构建 / SOP → 本文 [`development.md`](development.md)
- 改协议字段 / 事件 / 端点 → [`protocol-v1.md`](protocol-v1.md) + 重生成 `schema/berry-protocol.schema.json`
- 改系统模块边界 / 核心数据流 → [`architecture.md`](architecture.md)
- 改部署脚本 / 回滚规则 → [`../deploy/README.md`](../deploy/README.md)
