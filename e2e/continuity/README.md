# 双客户端连续性验收

已安装工作区依赖、Bun 和 Node.js ≥22.13 的 macOS/Linux，在仓库根目录运行：

```sh
node e2e/continuity/run.mjs
```

从空库启动源码 Core 和 Headless CLI Agent。两个独立 Node 客户端只接收各自登录产生的用户 JWT；临时 `claude` 仅实现合成 stream-json 对话。所有 HTTP 目标均为 `127.0.0.1`，无真实 AI、模型密钥或外部服务要求。运行目录、数据库、令牌、端口、HOME、BERRY_HOME 和 TMPDIR 均按次生成。CLI 源码子进程会进入 `cli/`，故发现该目录有可能加载的 dotenv 文件时提前退出。退出及 SIGINT/SIGTERM/SIGHUP 清理进程及临时目录。

- C1–C5、C7 部分覆盖：从零创建，代理截断创建和首条消息的 HTTP 回包，按原请求 ID 查证并复核创建防重；关闭并重开客户端，另一端同文独立输入；比较两端消息、实际执行流水及数据库写入。
- C6、C8 部分覆盖：在空闲心跳持久化后分别强杀并重启 Agent、Core。要求原设备、会话及执行进程不变，恢复报告时间不早于本次故障且为 `recovered/live_session_verified`，之后再验证新输入。`processes: 4` 指 Core、Agent、CLI 会话包装进程和合成适配器，不含两个客户端和测试主进程。进程存在或报告成功单独都不算业务通过。
- 成功以最后 `PASS` 且退出码 0 为准。四轮默认场景未覆盖真机 UI、真实模型、多设备、审批、升级回滚和 Desktop 安装交接；不代表这些场景通过。

## 混合版本与同库回退

使用相同的临时目录和合成适配器，额外提供一个已安装依赖、没有本地配置的旧版工作树：

```sh
base=$(mktemp -d)/legacy
git worktree add --detach "$base" 809fa30
bun install --cwd "$base" --frozen-lockfile
BERRY_CONTINUITY_BASE="$base" node e2e/continuity/run.mjs
git worktree remove "$base"
```

先让旧 Agent 连新 Core，再将 Agent 升至当前版并接管存活的旧包装进程。验证新 Core 中断恢复，接着在同一临时数据库上回退旧 Core、恢复新 Core，分别追加一轮对话。要求六轮输入与六次适配器调用严格对应、原会话和包装进程不变、原创建回执在升级后可查。这里验证源码进程之间的数据与协议兼容，不验证安装包系统升级权限，也不在旧 Core 上尝试重新创建未决会话。

## 受监督远程重启

`BERRY_CONTINUITY_SUPERVISOR=1 node e2e/continuity/run.mjs` 在四轮演练之后让客户端通过真实 `/restart-runner` 发起重启。测试进程模拟 supervisor：等原进程以 75 退出，检查没有生成 `.stopped`，再启动同设备 Agent。要求恢复单时间新于本次重启、原会话可用，追加的第五轮只执行一次。实际的服务管理器需配置为对异常退出重启（或有等价的显式重启策略），手动停止须保留停机标记。此演练不操作系统服务管理器。

## 投递演练：进程死在最坏的瞬间

仓库根目录运行，需要一个 Claude Code 二进制路径：

```sh
node e2e/continuity/delivery.mjs "$HOME/.local/bin/claude"
```

从源码启动 Core 与 Headless CLI Agent，会话由**真实的 Claude Code** 执行；模型接口由演练内的本地假端点应答，不联网、不产生费用。Core 位于演练自带的一层 TCP 转发之后，这层线路可随时剪断：其上所有连接立刻断开，在途字节直接丢弃，用来模拟真断网。每轮把一条提示的结局对照三处记录——预写留痕（`DispatchJournal`）、Agent 自己的会话记录（`deliveryEvidence.ts`）、中枢对行的结案——以及模型实际被问了几次：

1. 正常投递：执行一次、告知一次、无遗留。
2. Agent 已接收、回执未到中枢时断网并强杀会话进程：会话被重新打开后，新进程按 Agent 记录判“已执行”，不再问模型。
3. 提示仍在进程队列里、尚未发给 Agent 时强杀：会话被重新打开后，留痕证明“没到”，中枢补发，只执行一次。
4. 写下“即将发送”的一瞬间强杀：无论落点在哪，提示在 Agent 记录里只出现一次、只结案一次；若 Agent 已被问过但尚未落盘，则补发一次——前一次尝试尚无任何输出即被杀，不留痕迹。

**演练全程没有任何一步人工操作。** 每个强杀场景之后，演练重启 runner，然后只做一件事：等中枢把会话自己重新打开（断言它必须自己打开）。链路是：新 runner 启动时清点上一个 runner 留在登记里的进程，发现已经不在的，上线后报给中枢（`session-child-exited`）；中枢收到“进程已死”、且会话的进程会写留痕、且有未结案的提示，两秒后自动拉起，新进程自行结案并补发缺的。主人手动停止的会话不会被自动重开（见 `docs/DELIVERY_VERIFICATION_PLAN.md` 第 14 节）。

断言同时要求模型被问的次数：场景 2 不多于一次，场景 3 恰好一次，场景 4 按落点为一或两次。成功以最后一行 `PASS` 且退出码 0 为准；失败时可用 `BERRY_E2E_KEEP=1` 保留运行目录查看各进程日志与数据库。一轮约 45 秒。

## Pi 的插入提示：只在 Agent 内存里的那一条

仓库根目录运行，需要 PATH 上有 `pi`（实测的是 1.8.0；别的版本可用 `BERRY_E2E_PI=<路径>` 指定）：

```sh
node e2e/continuity/pi-steer.mjs
```

同样从源码启动 Core 与 Headless CLI Agent，会话由**真实的 Pi** 执行，模型接口由演练内的本地假端点应答（可以把一次回答扣住不放开，或直接拒绝），不联网、不产生费用。插入提示（回合进行中发给 Agent 的消息）是唯一一种先只存在于 Agent 内存里的投递：Pi 应答 `queued` 时不写盘，到回合边界才写进会话文件；回合被中止，它就留在内存里。每个场景对照三处记录——预写留痕、Pi 的会话文件、中枢对行的结案——以及模型实际被问了几次：

1. 回合空闲时投递：Pi 写进会话文件时才算接收，问一次、告知一次。
2. 回合进行中插入：Pi 只握着它时不告知，写进会话文件时告知，只问一次。
3. 回合被中止时 Pi 还握着插入提示：向 Pi 问回来（`clear_queue`），作为一条独立提示重发，只问一次。以前这种消息显示为已送达、却再也不会执行。
4. 进程死时 Pi 还握着插入提示：中枢自己重开会话，新进程读 Pi 的会话文件，发现它没开始，补发一次。
5. 模型拒绝时 Pi 还握着插入提示：Pi 从错误处继续并写下它，告知、只问一次。

**全程没有任何一步人工操作。** 成功以最后 `PASS` 且退出码 0 为准；失败时设 `BERRY_E2E_KEEP=1` 可保留运行目录（`BERRY_E2E_KEEP=always` 成功时也保留）。一轮约 1 分钟。细节见 `docs/DELIVERY_VERIFICATION_PLAN.md` 第 15 节。

## 相反审批与回执丢失

在仓库根目录运行 `bun e2e/continuity/approval-race.mjs`。真实 Hono 鉴权路由、SQLite、SyncEngine、RpcGateway 与 CLI `BasePermissionHandler` 之间，用内存传输注入首条回执超时。两个独立 JWT 分别提交相反答案，交换先后顺序再测。每组须看到并发者 409、已履约却丢回执者 503；Core 重新开库后迟到答复仍被拒，真实处理器只向合成适配器交付一个决策。此项不需要真实模型或生产权限。

## 已消费、尚未返回结果时升级 Core

提供上面的 `BERRY_CONTINUITY_BASE`（实测 `81d755d`），再设置 `BERRY_CONTINUITY_LIVE_CUTOVER=1`。旧版 Core 上的合成适配器收到第六轮输入后暂停返回，只有数据库已有消费确认、原轮次仍未结束时才向旧 Core 发送 SIGTERM。新版接管同一库，原设备重连后释放响应。两个客户端必须读到唯一的结果，第七轮仍在原进程执行。这个用例不涵盖消费回执未知、未决审批或旧客户端离线队列；不据此清除这些保护。
