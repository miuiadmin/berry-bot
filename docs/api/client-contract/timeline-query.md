# Timeline query v1 · 消息范围与批量核对

按功能逐项协商。**tail** 核对、历史和追新、搜索定位共用一个查询入口；批量核对和预览有各自的预算及响应。冷开首屏和已读写入不变；SSE 可选携带变化提示。旧 Hub 无需升级才能继续使用旧 GET。

## 协商和回退

`BERRY_TIMELINE_READ=1` 才启用。Web 从已鉴权 `/api/bootstrap` 的 `clientCapabilities.timelineRead`、Android 从现有 `/health` 的 `capabilities.timelineRead` 读取数字 `1`。不从 API 版本、构建标签、字符串或布尔值推断。关闭时省略字段。`X-Berry-Api-Version` 只代表总体 API 版本，不是领域开关。HTTP 与配对全局版本保持 v1。

| Hub 配置 | 当前客户端核对行为 |
|---|---|
| READ 未设或 0 | 旧 GET；原清单需补行时校验 ID 集合、重复和哈希 |
| READ=1，`BERRY_TIMELINE_PATCH=0` | 只返回完整 `replace` 或 `reset`，用于对照 |
| READ=1，PATCH 未设或 1 | Hub 按基线与差量成本选择结果 |

新能力关闭后，已完成协商的端收到 `409` 且 JSON **code** 为 `timeline_unavailable` 才撤回能力并直读一次完整 GET。新端遇到不可信的成功响应也只做一次直接整页恢复，不使用旧预热结果。普通 401、403、404、传输错误不得推断成关闭。对已升级实例退回完全不认识新路由的旧二进制前，先关开关并重新协商。环境变量通过进程管理器生效；不是远程动态管理接口。

## 尾页请求

`POST /api/sessions/:id/timeline/query`，Bearer JWT，`Content-Type: application/json`，不改变业务数据。单次请求体最多 4096 字节，严格 schema，不接受自报 namespace。

```json
{"contract":1,"intent":{"kind":"tail","limit":200},"projection":"messages.v1"}
```

`limit` 是 1–200 的整数。`projection` 为 `messages.v1` 或 `messages.preview.v1`；预览不返回已读上界。热读在顶层带上一次通过验证的 `next` 作为 `base`，冷读省略。换身份、会话、入口、投影或页宽不要复用。无请求体或不合约返回 400，超限 413，会话访问遵循既有鉴权守卫。不要记录令牌和正文。

## 尾页响应与提交

200 JSON，`Cache-Control: private, no-store`。根字段：`contract`、规范 `sessionId`、`projection`、`result`、可选 `base` 原值、`next`、`messages`、`page`。`page` 沿用 [分页约定](./pagination.md) 的 latest 字段，另有完整有序的 `rowHashes: [{id,hash}]`，即本次范围的成员顺序。页外排队消息可令成员数超过 limit；按原始游标翻页，不能拿数组第一项推算。无序号的本地乐观行不充当服务端证明。

| result | 正文与动作 |
|---|---|
| replace | 完整目标页；不从旧缓存借行。移出尾页不等于从历史删除。 |
| reset | `page.reset=true`，完整目标页；结构代变化、句柄失效、被逐出或 scope 不符。废弃旧基线，沿用既有窗口重置语义。 |
| patch | 只发有序变更行；其余行必须同时属于原基线和本地当前可用行，且哈希相等。 |
| unchanged | 正文空数组，完整成员和版本仍要和原基线核对；不表示用户看过。 |

只有 `reset` 设置 reset 标志。校验请求代次、会话、投影、base、epoch、完整成员和行哈希，重复、缺失、额外行或跨代差量均不接纳。为兼容旧客户端保留既有 rowHash；Hub 对实际投影另算 SHA-256，比较整页元数据与每个成员。句柄是随机读提示而非鉴权凭证；不含正文的进程内索引按估算 8 MiB LRU 和 6 分钟空闲期限管理，端内存基线 5 分钟，不持久化句柄。每次重验调用方。有效句柄且持久水位相等时，直接返回之前验证过的清单和空正文；否则在同一 SQLite 读事务中读取页面和水位，重新比较真实内容。返回清单和客户端核对仍与页宽有关。

## 范围查询：历史、追新、搜索定位

`BERRY_TIMELINE_RANGE=1` → `timelineRange: 1`，不依赖尾页开关。沿用 `POST /api/sessions/:id/timeline/query` 的鉴权与 4096 字节请求上限。三种请求互斥，均不接受 `base`。以下三个 JSON 对象各是一次独立请求：

```jsonl
{"contract":1,"projection":"messages.v1","intent":{"kind":"before","limit":20,"cursor":{"at":1700000000000,"seq":51}}}
{"contract":1,"projection":"messages.v1","intent":{"kind":"after","limit":20,"cursor":{"at":1700000000000,"seq":51},"until":{"at":1700000000900,"seq":72},"epoch":4}}
{"contract":1,"projection":"messages.v1","intent":{"kind":"around","messageId":"id-42"}}
```

响应为 `{contract:1,sessionId,projection,kind,data}`。`kind` 回显所请求的方向。`before`、`after` 的 `data` 是含行标签的完整 `MessagesResponse`，不是尾页增量。`around` 的 `data` 为原有 `MessageContextResponse` 或 `null`（目标不存在），只接受 `messages.v1`；`tool-call:` 目标允许返回解析出的实际消息 ID。Hub 从最新序号开始逐行解析，首次匹配即停止；目标不存在时仍可能扫描完整会话。`cursor` 严格排除当前位置，按 `(at,seq)` 比较，`until` 为包含式上界。`after` 的 epoch 过期时响应 `kind:after`、`data.page.direction:latest`、`reset:true`；按最新整页处理。`before`、预览、未追至当前头部的 `after` 均不授予新的已读上界。

例如上界为 72 后又追加 73，追新本轮到 72 停止。待下一轮真实读取 73 后再推进水位。历史窗口向前翻页时使用服务端返回的游标，不从最后一条可见行推算。

## 批量契约

两个 POST 均需要 JWT，最多 8192 请求字节、1–8 个不同的会话 ID，禁止客户端指定 namespace。单项快照相互独立，不承诺跨会话同一时点；按原顺序返回 `{contract:1,items:[...]}`。会话不存在、跨命名空间或已跳转均不返回目标正文，客户端不要跟着批次中的 ID 跳转。单项 `unavailable` 不等于整个能力撤回。只有明确的 `409` + `code: timeline_unavailable` 才撤回相应能力，不将旧会话凭证用于重试。

### POST /api/sync/check

需同时配置 `BERRY_TIMELINE_READ=1` 和 `BERRY_CHANGE_CHECK=1`，协商 `changeCheck: 1`。

```json
{"contract":1,"items":[{"sessionId":"a","base":"view-1"},{"sessionId":"b","base":"view-2"}]}
```

每个 `base` 是对应 **200 行、全文 tail** 的 `next`。响应单项 `{sessionId,status}`：`unchanged` 表示当前快照仍与该基线一致，`changed` 要重新走尾页查询，`reset` 表示基线失效，`deferred` 表示暂缓，`unavailable` 表示不可用。核对既不续期也不替换 handle，不返回正文，不直接推进本地水位。索引命中时无需读取正文。水位发生变化时仍核对投影、边界和逐行摘要；没有有效句柄时返回 reset。未开启新的周期轮询。

### POST /api/sessions/previews

`BERRY_PREVIEW_BATCH=1` → `previewBatch: 1`。不依赖其他开关。

```json
{"contract":1,"items":[{"sessionId":"a"},{"sessionId":"b","base":"previous-preview"}],"maxBytes":65536}
```

固定读取 20 行位置窗口，允许带页外排队行。`maxBytes` 可选，4096–262144，限制压缩前整个 JSON 的 UTF-8 字节数，单个结果最多 32768 字节。默认按请求顺序优先装入；启用服务端调度时按优先级装入，始终按请求原顺序返回。放不下则 `deferred`，后面的小项仍有机会。只预热临时画面，不包含 `readThroughRevision`，不得替代正式打开、已读回执或可信历史。每个条目均有 `sessionId`：

| status | 其余字段 | 处理 |
|---|---|---|
| `changed` | `next`、`data`（预览 MessagesResponse） | 保存临时预览；只与对应内容一起保存验证令牌 |
| `hit` | `next` 等于已提交的 `base` | 本地仍持有原内容时才复用 |
| `unavailable` | 无 | 无授权、会话失效或不存在 |
| `deferred` | 无 | 预算不足，保留前台正常读取 |

预览校验使用按进程密钥、用户、命名空间、会话和投影绑定的摘要，不占用前台尾页 LRU。两类后台读取遇到超出一页的排队集合或必须继续遍历隐藏页时延期，而非将不完整数据标为一致。请求取消会在批次项之间停止后续读取。首批投放时逐项打开开关并观察前台延迟、延期数量和传输字节；不将网络请求数减少等同于数据库成本降低。

### 可选服务端预热调度

`BERRY_PREVIEW_BATCH=1` 与 `BERRY_PREVIEW_PLANNER=1` 同时生效。Hub 只在本批已提交且可读的候选中决定读取顺序，不擅自增加会话，不改变客户端字段。优先处理可验证的索引命中，其次是置顶、活跃、近期用户活动。连续两次延后的候选提高优先级；延后次数按命名空间、用户及会话隔离，进程内最多 1024 项，重启后重算。提升优先级不突破预算，过大项仍可延期。

每个引擎最多同时处理两批预览。写门繁忙时只保留已经验证的索引命中，其他内容推迟读取。执行时重新校验索引与权限，批末再核验已选项的权限。返回数组始终与请求顺序对齐。关闭 PLANNER 即恢复原顺序，不影响其他时间线 API。回归：`bun run --cwd hub test src/web/previewPlanner.test.ts`。

## 持久变化索引与静默漏回

- 启动时 `BERRY_TIMELINE_READ=1` 或 `BERRY_PREVIEW_BATCH=1` 默认安装并使用索引。`BERRY_TIMELINE_INDEX=1` 可提前安装；`=0` 禁用快速读取和水位心跳。未启用的新库不安装触发器。已安装的库即使软关闭读取，仍在写事务内维护索引，以免其他进程拿到旧证明。
- `timeline_stamps` 是可重建的派生表，不含消息和用户令牌。第一次回填只遍历会话 ID。消息写入、修改、删除、跨会话移动、排队状态或排序变化、epoch、内容修订号和归属变化均使标记失效，回滚与业务写入同步。标记是 32 字符小写十六进制随机值的派生摘要，**只判断相等**；不能递增、排序、授权或作为 SSE 事件 ID。重启保留库内标记，但进程内句柄和预览密钥会失效。DDL 可能保守失效；触发器缺失时放弃命中并在下一次启动修复。
- `tail` 可以额外带顶层 `stamp`，不应当成 `base`。完整缓存命中要求身份、会话、投影、页宽、句柄、有效期和水位全部符合。预览命中使用按进程密钥签名的绑定水位。首次请求、不同投影、缺失标记和过期句柄均不能仅凭标记跳过正文读取。
- `BERRY_TIMELINE_READ=1`、`BERRY_TIMELINE_RECOVERY=1` 且索引可用时，[单会话心跳](./sse.md) 附加 `data.timeline`。首次或变化时，活跃客户端先追游标再核对尾页。只在成功后确认，失败等下一次心跳。稳定水位不额外发 REST。离线、未挂载、搜索目标锁定等情况下不假设已补齐。覆盖新增和尾页内原位编辑，不以一次尾页核对担保整个历史档案已逐行重读。

### 部署和旧二进制降级

先在备份上验证。首次部署可仅开 INDEX 观察写入延迟与 WAL，再开 READ 和 RECOVERY。无需降级二进制时优先关闭 RECOVERY 或 INDEX。旧 Bun 写入逻辑使用的 `.changes` 可能包含触发器副作用；新版本在精确计数处改用 SQLite `changes()`。不要让不认识该索引的旧 Hub 和新版并行写同一库。

如需切回旧二进制，先停掉所有使用该库的 Hub 和写入任务、做一致性备份，再用本版本工具显式移除派生表和触发器。启动旧版本前确认命令成功。此步骤不删除消息，不可仅删除触发器或表的一部分。

```bash
bun hub/scripts/remove-timeline-index.ts --offline /absolute/path/to/berry.db
```

## 回归

```bash
bun hub/scripts/generate-timeline-fixture.ts --check
bun hub/scripts/generate-range-fixture.ts --check
bun hub/scripts/measure-timeline-batches.ts
bun hub/scripts/measure-timeline-index.ts
bun run --cwd hub test src/web/routes/messages.timeline.test.ts
bun run --cwd web test src/api/client.reconcile.test.ts
bun run --cwd web e2e/timeline-query.mjs
(cd android && ./gradlew :core:protocol:test :core:data:testDebugUnitTest)
```

可执行契约：`shared/src/timeline.ts`。示例见 `shared/src/timeline.fixtures.json`，按 replace → unchanged → patch → reset 排列。更新时执行 `bun hub/scripts/generate-timeline-fixture.ts`，审核输出后重跑两端。`shared/src/range.fixtures.json` 另含十条真实路由轨迹，运行 `bun hub/scripts/generate-range-fixture.ts` 生成，两端共同回放。CI 还用真实 HTTP、内存数据库和 Web 窗口回归。首次投放先用整页策略，记录 p95、写延迟、传输字节和回退频率，再比较差量。软关闭与回退旧二进制不同，后者按前述步骤离线卸载。
