# Berry 2.2 专项设计方案 · 统一文件中转与下载交付平面（P11 / `2.2-W2-07`）

> 状态：**Phase 1/2 主体已交付（`e8899978`，2027-01-01）；剩余磁盘硬帽/移动端卡片/Phase 3 见 `berry-2.2-ledger.md` §3**｜关联总纲：`rust/docs/plans/berry-2.2-architecture.md`（P11 / `2.2-W2-07`）
> 涉及模块：`berry-protocol`、`berry-domain`、`berry-store`（迁移 `0044_file_relay_and_delivery.sql` 已合入并上线；后续新迁移由 `scripts/next-migration.sh` 分配 ≥ `0047`）、`berry-hub`、`berry-runner`、`berry-tools`、`berry-cli`、`berry-client-kernel`、`web/`、`android/`、`ios/`

---

## 1. 背景与问题定义

Berry Bot 当前的文件流转只打通了**单向半截**：

| 方向 | 现状 | 缺口与痛点 |
|---|---|---|
| **人 → Agent（上行）** | 已通（分块上传 `/api/v1/files/uploads` → `hub.command.prompt.attachments` → Runner `attachments.rs` 拉取） | ① Hub `download_file` 仍为 `tokio::fs::read` 整文件进内存（`MemoryMax=1500M` 下并发大文件易 OOM）；② Runner `attachments.rs` 为 `response.bytes()` 全量缓冲 + 60s 整文件硬超时（大文件/弱网易断）；③ `files` 表无用途与过期治理，Blob 持续增长。 |
| **Agent → 人（下行图片）** | 仅 `display_image`（仅支持图片，内联/生成图链路） | 非图片文件（PDF、Excel、ZIP、APK、IPA、日志包、补丁）无法交付给用户，被迫人工走 SSH 挂临时 nginx 静态目录。 |
| **Agent → 人（下行任意文件）** | **空白** | 无 `send_file` 工具、无 `artifact.file` 协议事件、无短效浏览器下载票据、无聊天文件卡片与手机一键下载/系统分享。 |
| **Agent Runtime A → Runtime B（跨端/跨机中转）** | **空白** | 不同机器（家里 Mac / 公司 Mac / 云端 Linux VPS）或不同 Runtime（Claude / Codex / dsh / Pi / Cursor）间无法通过 Hub 中转文件；`ping_peer` / `spawn_peer` 仅支持纯文本。 |

### 核心目标
在 **100% 复用现有 `BlobStore`（SHA-256 内容寻址去重）+ `files` 表 + 分块上传 + `FileGrant` + `berry-tools` / `berry` CLI** 底座上，建成统一的 **Berry File Relay & Delivery** 平面，一套能力同时服务：
1. **Agent → 人**：聊天内原生「文件交付卡片」+ 手机/PC 一键流式下载（支持 HTTP Range 206 断点续传与原生预览/分享）；
2. **Agent Runtime ↔ Agent Runtime**：跨运行时、跨机器、跨内网穿透的显式存取（`berry file put/get/ls`）与 `ping_peer` / `spawn_peer` 附件自动投递；
3. **生产级运维治理**：全链流式零内存尖峰、用途分档 TTL 自动清理、总磁盘硬帽保护、敏感路径防外泄、零长期明文外链、向后兼容无损回滚。

---

## 2. 架构约束与设计原则（严格对齐 Berry 2.2 拍板红线）

1. **纯 Rust 核心 + 极薄端壳（拍板 #7 / #9）**：所有传输、流式分块、事件归约（`berry-domain`）、`FileCard` Presenter 输出（`berry-client-kernel`）全部在 Rust 实现；Web/Android/iOS 只负责文件卡片 UI 与触发系统下载/分享。
2. **零 `?token=` 长期凭据泄露（拍板 #1）**：禁止在下载 URL 拼接用户 Bearer Token；浏览器/手机原生下载统一使用 **120 秒短效、单文件作用域、SHA-256 哈希存储的 `download-ticket`**（与现有 `stream-ticket` 同模式）。
3. **与机器级 Runtime 权限模型一致（拍板 #6 / P8）**：`send_file` / `file_put` 不硬卡 `BERRY_WORKSPACE_ROOTS` 目录白名单，而是按 **OS 权限 + 统一 `sensitive_paths` 防外泄黑名单**（拒绝 `~/.ssh`、`~/.aws`、`~/.gnupg`、`*.credentials.env`、`/etc/shadow`、Keychain 等）；无 OS 读权限时返回类型化 `permission_denied{path, osCode}`。
4. **A3 巨石硬红线（`≤ 1,500 LOC`）**：当前 `rust/crates/berry-hub/src/files.rs` 已达 **1,449 行**；**动工第一步必须先将 `files.rs` 按职责拆分为模块目录 `crates/berry-hub/src/files/`**，严禁继续往单文件堆代码。
5. **零停机两步发版与可回滚（§4.2）**：SQL 迁移 `0044` 必须纯增量（`ADD COLUMN ... DEFAULT ...` + 新建可选表），旧版 Hub 二进制回滚时不受新列影响；新增事件 `artifact.file` 沿用已有 `artifact.*` 前缀与 `#[non_exhaustive]`，老客户端可安全忽略未知变体。

---

## 3. 数据模型与存储设计（迁移 `0044_file_relay_and_delivery.sql`）

### 3.1 `files` 表增量字段（向后兼容，老 Hub 可无损回滚）

```sql
-- 0044: file relay, delivery metadata, TTL expiration and share links (P11 / 2.2-W2-07).

ALTER TABLE `files`
    ADD COLUMN `purpose` VARCHAR(32) NOT NULL DEFAULT 'user_upload',
    ADD COLUMN `source_machine_id` VARCHAR(64) NULL,
    ADD COLUMN `title` VARCHAR(255) NULL,
    ADD COLUMN `expires_at` BIGINT NULL,
    ADD COLUMN `pinned` TINYINT(1) NOT NULL DEFAULT 0,
    ADD KEY `idx_files_expires` (`pinned`, `expires_at`),
    ADD KEY `idx_files_session_purpose` (`session_id`, `purpose`, `created_at`);
```

- `purpose` 枚举取值：
  - `user_upload`：人类在客户端上传的 prompt / scratchlist 附件（历史行默认值，默认 `expires_at = NULL` 随会话保留）。
  - `agent_deliver`：Agent 通过 `send_file` 交付给用户的下载文件（默认 `expires_at = created_at + BERRY_FILE_DELIVER_TTL_DAYS` = **30 天**，用户可在 UI 一键 `pinned = 1` 永久保留）。
  - `peer_relay`：Agent 通过 `file_put` / `ping_peer` / `spawn_peer` 中转的文件（默认 `expires_at = created_at + BERRY_FILE_RELAY_TTL_DAYS` = **7 天**）。
  - `inline_media`：`display_image` 等内联媒体（维持现行策略）。

### 3.2 可选限时外链分享表（Phase 3）

```sql
CREATE TABLE `file_share_links` (
    `id` VARCHAR(64) NOT NULL,
    `file_id` VARCHAR(64) NOT NULL,
    `namespace` VARCHAR(64) NOT NULL,
    `created_by_user_id` VARCHAR(64) NULL,
    `token_hash` VARCHAR(64) NOT NULL,
    `expires_at` BIGINT NOT NULL,
    `max_downloads` INT NULL,
    `download_count` INT NOT NULL DEFAULT 0,
    `revoked_at` BIGINT NULL,
    `created_at` BIGINT NOT NULL,
    PRIMARY KEY (`id`),
    UNIQUE KEY `uq_file_share_token_hash` (`token_hash`),
    KEY `idx_file_share_file` (`file_id`),
    KEY `idx_file_share_expires` (`expires_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
```

- 明文分享 token 仅在创建响应中返回一次，库内只存 `sha256(token)`；支持设置过期时间（默认 24h，上限 7d）、最大下载次数及一键撤销（`revoked_at`）。

### 3.3 `BlobStore` 演进与磁盘硬帽
- 在 `crates/berry-hub/src/blobs.rs` 新增流式读接口：`open_reader(&sha256) -> Result<Option<(tokio::fs::File, u64)>, BlobError>`，彻底淘汰对大文件的全量 `read_bytes`。
- 新增磁盘配额配置 `BERRY_BLOB_MAX_TOTAL_BYTES`（默认 `0` 不限，生产泉州机建议设 `16106127360` = **15 GiB**）：
  - 上传提交前统计/维护近似总量（启动扫描 + 写删增量原子计数，定期对账）；
  - 若写入后将超限，先尝试触发一次轻量过期回收（仅清 `pinned=0 AND expires_at < now`）；仍超限则返回 `507 Insufficient Storage`（`code: "blob_quota_exceeded"`），保护宿主磁盘不连累 MySQL。
- 预留 `trait BlobBackend` 抽象（`LocalFsBlobStore` 默认实现；后续数据量/带宽增长时可零协议改动挂载 Cloudflare R2 / S3 预签名直传直下）。

---

## 4. 协议与 API 契约

### 4.1 协议事件：`artifact.file`（`berry-protocol/src/event.rs`）

与现有 `artifact.image`、`artifact.diff` 同族：

```rust
#[serde(rename = "artifact.file")]
ArtifactFile {
    file_id: String,
    filename: String,
    mime_type: String,
    size: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    caption: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    expires_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    call_id: Option<String>,
    /// `"inline"` (chat inline image/video/audio player) or `"card"` (file card).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    display_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    height: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    duration_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    poster_file_id: Option<String>,
}
```

- `event_class.rs` 注册 `"artifact.file"`（`affects_transcript = true`）。
- **时间线持久同构（强制契约）**：`berry-hub/src/timeline.rs` 的 `TimelineRow` 必须包含 `ArtifactFile` 变体（由 `TranscriptKinds::Artifacts` 从 `session_events` 检索 `artifact.file` 与兼容 `artifact.image`），按 `seq` 归并进 `/api/v1/sessions/{id}/timeline`，确保刷新页面、切换设备、分页回溯均与实时 WS 推送 100% 一致，绝不丢失已交付的视频/图片/文件。
- `berry-domain` 与 `berry-client-kernel` 将 `artifact.file` 归约为统一媒体与文件块，保证 Web / Android / iOS 渲染同一数据结构。

### 4.2 Hub REST 端点变更与新增

| 端点 | 鉴权 | 语义与行为 |
|---|---|---|
| `GET /api/v1/files/{id}/content` | `Bearer` / `FileGrant` / `?ticket=` | **升级为真流式响应 + `Accept-Ranges: bytes` + `Range` 206 Partial Content**（单区间 `bytes=start-end` / `bytes=start-` / `bytes=-suffix`）；支持 `?inline=1`（浏览器预览 PDF/图片/视频/音频）与 `?download=1`（强制 `attachment` 下载）。 |
| `POST /api/v1/files/{id}/download-ticket` | `Caller`（User/Admin，校验同 namespace） | 签发单文件作用域下载票据（下载默认 **120 秒**；当 `?stream=1` 或文件 MIME 为 `video/*`/`audio/*` 时签发 **30 分钟**流媒体播放票据，支撑长视频 HTTP 206 Range 拖拽播放），内存有界 LRU Map 存储 `sha256(ticket)`，返回 `{ticket, expiresAt, downloadUrl, inlineUrl}`。 |
| `PATCH /api/v1/files/{id}` | `Caller`（同 namespace） | 允许切换 `pinned: bool` 或调整 `title` / `expiresAt`（用于 UI 上「永久保留」交付文件）。 |
| `POST /api/v1/files/uploads` / `POST /api/v1/files` | `Caller` / `SessionTools`（新增允许 Runner 代表会话上传） | 扩展可选字段：`purpose`（`user_upload`\|`agent_deliver`\|`peer_relay`）、`title`、`ttlSeconds`。当调用方为 `session-tools` token 时，强制钉死在当前会话的 `namespace` 与 `sessionId`（`peer_relay` 时可设 `sessionId = null` 供同 namespace 其它会话拉取）。 |
| `POST /api/v1/session-tools/files/deliver` | `SessionTools` | 原子完成：校验 `fileId` 属本 namespace → 更新 `purpose='agent_deliver'` 与 `session_id` → 向当前会话写入 `artifact.file` 事件（含 `displayMode`/媒体元字段）并广播给在线客户端。 |
| `POST /api/v1/sessions/{id}/files/deliver` | `Caller`（User/Admin/独立 CLI） | 独立 `berry send --session <id>` 脱离 `BERRY_TOOL_SOCK` 运行时的交付入口：校验调用方对目标会话与 `fileId` 的同 namespace 权限 → 更新文件元数据并向目标会话写入/广播 `artifact.file`。 |
| `POST /api/v1/session-tools/files/{id}/grant` | `SessionTools` | Runner 执行 `file_get` 时，向 Hub 申请一个 15 分钟短效 `FileGrant`，返回 `{fileId, filename, mime, size, sha256, downloadUrl, downloadToken}`；校验同 namespace。 |
| `POST /api/v1/peer/sessions/{id}/message` & `POST /api/v1/peer/sessions` | `SessionTools` | Body 增可选 `attachments: Vec<AttachmentRef>`（仅需 `{fileId}`）；复用 `files::resolve_attachments` 校验同 namespace、文件完整、不超数量/总大小上限，经现有 `hub.command.prompt.attachments` + `with_download_grants` 自动投递至目标 Runner。 |
| `POST /api/v1/files/{id}/share` & `DELETE /api/v1/files/{id}/share/{shareId}` & `GET /s/{token}` | 创建/撤销需 `Caller`；下载公开校验 `token_hash` | **Phase 3**：限时可撤销公开分享链接（默认 24h，可限次），绝不复用裸 nginx 目录。 |

### 4.3 `berry-hub/src/files/` 模块拆分（落实 A3 ≤ 1,500 LOC）

在新增逻辑前，先将现 1,449 行的 `crates/berry-hub/src/files.rs` 拆分为高内聚子模块：
- `files/mod.rs`：路由注册、公开导出、共享常量（~120 LOC）
- `files/validation.rs`：filename / MIME / namespace / sha256 / range 解析校验（~250 LOC）
- `files/upload.rs`：简单上传 + 分块上传 init / chunk / complete / abort + 配额检查（~450 LOC）
- `files/download.rs`：流式 `GET /content` + HTTP 206 Range + `FileGrant` + 短效 `download-ticket`（~320 LOC）
- `files/attachments.rs`：`resolve_attachments`、`user_message_content`、`with_download_grants`、scratchlist（~350 LOC）
- `files/relay.rs`：`deliver_file`（发射 `artifact.file`）、`grant_file`、`patch_file`、`share_links`（~280 LOC）

---

## 5. 跨 Agent Runtime 工具与 CLI 契约（对接 `berry-tools` / `2.2-W2-01`）

所有工具在 `berry-tools` 单一 Schema 真源注册，通过 `ToolTransport`（`local/*`）与 `berry` CLI 暴露，**Claude Code / Codex / dsh / Pi / Cursor 全部天然通用**（在 `2.2-W3-01` 清空旧 MCP 前，过渡期同步挂进 `mcp_bridge.rs` 以立即可用）：

| 工具名 | `berry` CLI 命令 | 执行位置 | 参数 | 返回值与副作用 |
|---|---|---|---|---|
| `send_file`（主入口） | `berry-bot send <path...> [--as auto\|inline\|card\|relay] [--title T] [--caption C] [--filename F] [--ttl 30d] [--session ID]`（对齐 `W0-12` 单二进制；兼容别名 `berry send` / `berry send-file` / `berry display-image`） | 回合内走 Runtime `local/send_file`（`BERRY_TOOL_SOCK`）；脱离回合由 `berry-bot send` 直传 Hub（支持 `--hub`/`--token`/env/`~/.berry-rust/cli.json`）+ `POST /api/v1/sessions/{id}/files/deliver` | `path`（支持多文件与 `-` stdin）、`displayMode?`、`title?`、`caption?`、`filename?`、`ttlSeconds?`、`sessionId?` | ① 敏感路径黑名单校验；② 真实 MIME 魔数嗅探 + 图片/视频宽高与时长提取 + 有 `ffmpeg` 时自动截封面图上传 `posterFileId`；③ ≤4MiB 直传 / >4MiB 分块上传 + SHA-256；④ 调 Hub 发射 `artifact.file`；⑤ 返回确定性 JSON。`display_image` 底层统一收口至此，不再仅返 base64。 |
| `send_file`（兼容别名） | `berry send-file <path> [--title T] [--caption C] [--ttl 30d]` | 同上 | 同上 | 等价于 `berry send`，保证既有脚本与提示词零破坏。 |
| `file_put` | `berry file put <path> [--scope session\|namespace] [--ttl 7d]` | Runner `local/file_put` | `path`（必填）、`scope?`（默认 `namespace`）、`filename?`、`ttl_seconds?` | 上传中转文件（`purpose="peer_relay"`），**不发聊天卡片**，仅返回 `{fileId, filename, size, mime, sha256, expiresAt}`，供传给其他 Runtime/会话或后续取回。 |
| `file_get` | `berry file get <file_id> [--out <path_or_dir>]` | Runner `local/file_get` | `file_id`（必填）、`out?`（默认 `<cwd>/.berry-received/<filename>` 或临时目录） | ① 向 Hub 申请 `FileGrant`；② 流式下载到临时文件并校验 `sha256`；③ 原子 rename 到目标路径（防目录穿越、不覆盖敏感路径）；④ 返回 `{path, filename, size, mime, sha256}`。 |
| `file_ls` | `berry file ls [--session <id>] [--purpose <p>] [--limit N]` | Hub `hub/file_ls` | `session_id?`、`purpose?`、`limit?` | 列出当前 namespace（或指定会话）内可用的 `fileId`、文件名、大小、来源机器、过期时间。 |
| `ping_peer` / `spawn_peer`（扩展） | `berry peer ping <id> <msg> [--file <path>...] [--file-id <id>...]` | Runner 预处理 + Hub 派发 | 新增 `file_paths?: string[]`、`file_ids?: string[]` | Runner 先将 `file_paths` 经 `file_put` 转为 `file_ids`（`purpose="peer_relay"`），随消息提交给 Hub；目标机器 Runner 在回合启动前用现有 `attachments.rs` 自动流式拉取到本机并注入 `@<绝对路径>`。 |

### Runner 侧流式传输加固（同步修复现有短板）
1. **上传器（`berry-runner/src/file_transfer.rs` 新模块）**：
   - 小文件（≤ 4 MiB）直接 `POST /api/v1/files`；大文件（> 4 MiB）自动走分块上传（每块 4 MiB，单块失败指数退避重试 3 次，流式边读边算整文件 SHA-256，在 `complete` 提交 `sha256` 端到端强校验），常驻内存 **< 8 MiB**。
2. **下载器（升级 `berry-runner/src/attachments.rs` 与 `file_get` 共用）**：
   - 废弃 `fetched.bytes().await` 整文件进内存与 60s 总耗时硬超时；改为 `fetched.bytes_stream()` 逐块写入 `*.tmp` + `Sha256` 增量校验 + **单块空闲超时 60s**（支持慢速大文件完整下载而不假超时）+ 写完原子 rename；严格执行 `size` 上限，绝不超收。

---

## 6. 客户端展示与交互设计（Web / iOS / Android）

### 6.1 聊天内统一「媒体与文件交付视图」（Web / Android / iOS）
按 `displayMode`（缺省依 `mimeType` 自动推导）分 4 种原生展示形态，并附带一致的底部元信息与操作栏（文件名、大小、时长/分辨率、过期提示、「下载」「永久保留」）：
- **视频内联（`video/*` + `displayMode="inline"`）**：
  - Web：聊天区直接内嵌 `<video controls playsInline preload="metadata" poster={posterUrl} src={inlineUrl} />`，凭 30 分钟单文件流媒体票据支持 HTTP 206 Range 边播边拖，失效自动续签；
  - Android：接入 `GeneratedVideoPlayer` 原生播放 + 全屏 + 保存到相册 / 分享；
  - iOS：接入原生 `AVPlayer`（天然支持 Range 206）+ ShareSheet。
- **图片/动图内联（`image/*` + `displayMode="inline"`）**：
  - Web / Android / iOS 均在聊天区直接展示图片/GIF，支持点击灯箱全屏缩放、下载原图与永久保留。
- **音频内联（`audio/*` + `displayMode="inline"`）**：
  - 聊天区直接内嵌原生音频播放条（Web `<audio controls>` / 移动端播放器）+ 下载。
- **通用文件卡片（`displayMode="card"` 或非媒体 MIME：PDF / Excel / ZIP / APK / IPA / 日志）**：
  - 按 MIME/扩展名映射清晰图标，主按钮一键流式下载，PDF/文本支持在线预览，移动端支持系统打开（`Intent.ACTION_VIEW` / QuickLook）与系统分享；
  - 文件过期或清理后平滑降级为「文件已过期或已清理」态，不报错不崩溃。

### 6.2 会话内「文件抽屉 / 传输列表」（可选轻量入口）
- 复用现有 `GET /api/v1/files?sessionId=<id>`，在会话详情或侧栏增加「本会话文件」tab（区分「我上传的」与「Agent 发给我的」），方便回头集中找之前生成过的 PDF/表格。

---

## 7. 安全威胁模型与防线

| 威胁面 | 攻击场景 | 防护措施 |
|---|---|---|
| **Prompt Injection 诱导外泄本机密钥** | 网页/仓库恶意指令诱导 Agent 调用 `send_file("~/.ssh/id_ed25519")` 或 `file_put(".env")` | ① Runner 侧强制复用并统一扩充 `sensitive_paths`（覆盖 `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.netrc`, `~/.git-credentials`, `*.credentials.env`, `.env*` 高敏模式, `/etc/shadow`, macOS Keychain, `~/.berry-rust/*.env`）；② 符号链接先 `canonicalize` 再校验防绕过；③ 对明显凭据模式直接硬拒且记录审计日志。 |
| **跨租户越权读写** | 租户 A 猜测租户 B 的 `file_id` 进行 `file_get` 或 `download-ticket` | Hub 全端点严格校验 `file.namespace == caller.namespace`（跨 namespace 一律返 `404 file_not_found`，不泄露存在性）。 |
| **下载链接长期泄露** | 浏览器历史/代理日志留下下载 URL | 默认下载走 **120s 短效票据**，仅绑定单文件、不可换取会话或 API 权限；日志脱敏 `?ticket=`；公开外链（Phase 3）须用户手动显式创建且强制设过期时间并可随时撤销。 |
| **磁盘耗尽 DoS** | 反复上传大文件打满 80G 宿主盘导致 MySQL 宕机 | `BERRY_MAX_UPLOAD_BYTES`（当前线上 500 MiB）+ `BERRY_BLOB_MAX_TOTAL_BYTES`（15 GiB 硬帽）+ `purpose` 分档自动 TTL 清理 + 定期 `maintenance/prune`。 |
| **Hub 内存 OOM** | 并发下载 3 个 500 MiB 文件冲破 `MemoryMax=1500M` | 全链流式 IO（上传 4 MiB 分块写盘 + 下载 `ReaderStream` 64 KiB 缓冲 + Runner 流式落盘），任意大小文件单并发内存占用恒定 `< 8 MiB`。 |

---

## 8. 运维配置项汇总（同步生成 `env-vars.gen.md`）

| 环境变量 | 默认值 | 生产推荐值（`121.205.88.108`） | 说明 |
|---|---|---|---|
| `BERRY_MAX_UPLOAD_BYTES` | `26214400`（25 MiB） | `524288000`（500 MiB，已生效） | 单文件上传上限 |
| `BERRY_MAX_ATTACHMENT_BYTES_PER_PROMPT` | `104857600`（100 MiB） | `1073741824`（1 GiB，已生效） | 单条 prompt 附件总上限 |
| `BERRY_UPLOAD_MIME_ALLOWLIST` | 内置白名单 | `*`（已生效） | 允许上传的 MIME 类型 |
| `BERRY_BLOB_MAX_TOTAL_BYTES` | `0`（不限） | `16106127360`（15 GiB） | Hub Blob 目录总容量硬帽（超限先自动清过期，再 507） |
| `BERRY_FILE_DELIVER_TTL_DAYS` | `30` | `30` | `agent_deliver` 默认保留天数（`pinned=1` 不删） |
| `BERRY_FILE_RELAY_TTL_DAYS` | `7` | `7` | `peer_relay` 默认保留天数 |
| `BERRY_DOWNLOAD_TICKET_TTL_SECS` | `120` | `120` | 浏览器原生下载短效票据有效期（秒） |

---

## 9. 分阶段实施计划与机械退出门禁

### Phase 1（P0 · 核心打通：流式下载 + 短效票据 + `send_file` + Web 文件卡片｜约 1.5–2 天）
- **Step 1.1（A3 合规重构）**：将 `berry-hub/src/files.rs` 拆分为 `files/{mod,validation,upload,download,attachments,relay}.rs`，确保无文件超 600 行，原有全部单测/集测零回归。
- **Step 1.2（Hub 流式下载 + HTTP 206 + 短效 Ticket）**：
  - `BlobStore::open_reader` + `download.rs` 切 `ReaderStream` + `Range` 206 解析；
  - 新增 `POST /api/v1/files/{id}/download-ticket` 与 `?ticket=` 鉴权路径（nginx 访问日志注意不记录或脱敏 ticket）；
  - 压测验证：并发 5 路下载 200 MiB 文件，Hub RSS 增量 `< 30 MiB`。
- **Step 1.3（迁移 `0044` + `artifact.file` 协议与交付端点）**：
  - 新增 `0044_file_relay_and_delivery.sql`（`files` 增 `purpose`/`source_machine_id`/`title`/`expires_at`/`pinned`）；
  - `berry-protocol` 新增 `BerryEventPayload::ArtifactFile`、`berry-domain` 与 `berry-client-kernel` 新增 `RenderItem::FileCard`；
  - Hub 新增 `POST /api/v1/session-tools/files/deliver` 与允许 `SessionTools` 调用上传接口（强钉当前 session namespace）。
- **Step 1.4（Runner `send_file` + 路径围栏 + 流式分块上传）**：
  - 新增 `berry-runner/src/file_transfer.rs`（流式分块上传 + SHA-256 端到端校验）；
  - 在 `berry-tools` / `berry-cli`（`berry send-file`）+ `ToolTransport`（`local/send_file`）+ 过渡期 `mcp_bridge`（`mcp__berry__send_file`）统一上线，强制过 `sensitive_paths` 围栏。
- **Step 1.5（Web 文件卡片 UI）**：
  - Web 渲染 `artifact.file` 文件卡片（图标、文件名、大小、下载按钮走 `download-ticket` 原生下载、PDF/图片预览、永久保留开关）；
  - **Phase 1 验收门禁**：在手机 Safari/Chrome 对话中让 `dsh` / `Claude` 调用 `send_file` 发送今天的 `人情登记簿整理统计_20261231.pdf` 与 `.xlsx`，聊天直接出卡片、点击秒下成功、文件名完整保留中文、Hub 内存平稳。

### Phase 2（P1 · 跨 Runtime / 跨机器文件中转｜约 1.5–2 天）
- **Step 2.1（Runner 流式下载重构）**：重构 `berry-runner/src/attachments.rs` 复用 `file_transfer.rs` 流式写盘 + SHA-256 校验 + 空闲超时，解除大文件 60s 硬超时与内存缓冲风险。
- **Step 2.2（显式存取工具）**：上线 `file_put` / `file_get` / `file_ls`（同步进入 `berry-tools`、`berry file put/get/ls` CLI、`ToolTransport` 与过渡期 MCP），Hub 新增 `POST /api/v1/session-tools/files/{id}/grant`。
- **Step 2.3（`ping_peer` / `spawn_peer` 附件透传）**：扩展 `peer_tools.rs` 接受 `attachments: [AttachmentRef]`，Runner 发方自动把 `file_paths` 转为 `file_ids`，收方机器自动拉取并注入 `@<绝对路径>`。
- **Phase 2 验收门禁**：家里 Mac（`dsh`）经 `ping_peer` 附带一个 50 MiB 文件发给另一会话/公司 Mac（`Claude` 或 `Codex`），目标端自动拿到同 SHA-256 本地文件并可直接读取；`berry file put` → `berry file get` 跨 Runtime 互传测试全绿；`sensitive_paths` 越权路径 100% 阻断。

### Phase 3（P1/P2 · 存储治理、多端原生体验与限时外链｜约 2–3 天）
- **Step 3.1（自动过期清理与磁盘硬帽）**：`maintenance/prune` 接入 `pinned=0 AND expires_at < now` 自动清理；Hub 接入 `BERRY_BLOB_MAX_TOTAL_BYTES` 硬帽与 `/metrics` 暴露 `berry_hub_blob_bytes_total` / `berry_hub_file_transfers_total`。
- **Step 3.2（iOS / Android 原生文件卡片）**：直消费 `berry-client-kernel` `RenderItem::FileCard`，接入 iOS QuickLook / ShareSheet 与 Android DownloadManager / ShareSheet。
- **Step 3.3（可控限时外链分享）**：落地 `file_share_links` 表的创建/撤销/下载端点及 UI「复制限时链接」按钮，彻底下线手工 `/var/www/hapi-diag/dl-*` 临时做法。
- **Step 3.4（可选对象存储抽象）**：抽离 `trait BlobBackend`，为后续按需切换 Cloudflare R2 / S3 留口。

---

## 10. 验收测试清单

1. **Hub 单元测试 & MySQL 8.4 集成测试**：
   - 流式下载与 HTTP 206 Range（首段、尾段、越界 416、多字节中文 `Content-Disposition`）；
   - `download-ticket` 过期拒绝、跨 namespace 拒绝、篡改拒绝；
   - `files` `purpose`/`expires_at`/`pinned` 生命周期与 `prune` 精确回收（`pinned=1` 永不删，共享同 sha256 的未过期文件不误删 Blob）；
   - `BERRY_BLOB_MAX_TOTAL_BYTES` 触顶先清过期、仍超返 507；
   - `ping_peer` / `spawn_peer` 携带附件校验（跨 namespace 404、正常派发带 `downloadToken`）。
2. **Runner 单元测试 & 跨机 E2E**：
   - `send_file` / `file_put` 拦截 `~/.ssh/id_ed25519`、`.env`、符号链接逃逸、`permission_denied`；
   - 分块上传断块重试与 SHA-256 篡改拒绝；
   - `file_get` 路径穿越拦截与流式大文件（>100 MiB）落盘内存 `< 16 MiB`。
3. **Web 端测试**：
   - `artifact.file` 渲染卡片、下载触发 `download-ticket`、过期降级态、393px 手机视口不溢出。
4. **回滚验证**：
   - 跑完 `0044` 迁移后，用旧版 `berry-hub` 二进制启动并跑 `smoke.sh`，确认 100% 兼容无损回滚。
