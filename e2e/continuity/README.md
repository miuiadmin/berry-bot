# 双客户端连续性验收

已安装工作区依赖、Bun 和 Node.js ≥22.13 的 macOS/Linux，在仓库根目录运行：

```sh
node e2e/continuity/run.mjs
```

从空库启动源码 Core 和 Headless CLI Agent。两个独立 Node 客户端只接收各自登录产生的用户 JWT；临时 `claude` 仅实现合成 stream-json 对话。所有 HTTP 目标均为 `127.0.0.1`，无真实 AI、模型密钥或外部服务要求。运行目录、数据库、令牌、端口、HOME、BERRY_HOME 和 TMPDIR 均按次生成。CLI 源码子进程会进入 `cli/`，故发现该目录有可能加载的 dotenv 文件时提前退出。退出及 SIGINT/SIGTERM/SIGHUP 清理进程及临时目录。

- C1–C5、C7 部分覆盖：从零创建，代理截断创建和首条消息的 HTTP 回包，按原请求 ID 查证并复核创建防重；关闭并重开客户端，另一端同文独立输入；比较两端消息、实际执行流水及数据库写入。
- C6、C8 部分覆盖：在空闲心跳持久化后分别强杀并重启 Agent、Core。要求原设备、会话及执行进程不变，恢复报告时间不早于本次故障且为 `recovered/live_session_verified`，之后再验证新输入。`processes: 4` 指 Core、Agent、CLI 会话包装进程和合成适配器，不含两个客户端和测试主进程。进程存在或报告成功单独都不算业务通过。
- 成功以最后 `PASS` 且退出码 0 为准。未覆盖真机 UI、真实模型、多设备、审批、升级回滚和 Desktop 安装交接；不代表这些场景通过。
