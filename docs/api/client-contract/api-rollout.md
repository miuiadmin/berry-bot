# 统一 API · 灰度与验收

## 先观测，再放量

```bash
BERRY_API_OBSERVE=1
BERRY_API_ROLLOUT_PERCENT=0
BERRY_API_ROLLOUT_SEED=berry-api-v1
```

通过 Hub 进程环境设置。只修改上述值不会打开未配置的业务功能。未设比例时保持现有行为（100% 遵循各自开关）；有效值为 `0` 到 `100` 的十进制整数，不加百分号。无效配置按 0 处理。显式 `0` 与删除变量含义不同。

1. 先在隔离库跑下方验收，再在测试实例开启观测，记录原路径流量、延迟和写入错误。保留一致性备份。不要在真实业务库中执行断网或崩溃注入。
2. 分别启用[时间线](./timeline-query.md)、[命令](./session-commands.md)、[模型与工具](./agent-directory.md)的开关。逐步将比例设为 `5`、`25`、`50`、`100`。所有副本使用同一 seed 与业务配置。切换配置后重启相应实例，客户端重新协商、SSE 重连后生效。
3. 固定 seed 下，Hub 哈希已验证的 `(namespace, userId)` 为 0–99 的稳定分桶，低比例入组者在扩大比例时保留。不是按请求随机抽样，不以客户端自报身份或浏览器信息分组。一个共享身份只落在一组，单用户 Hub 的 5% 不等于 5% 请求量。
4. 观察同样负载下的成功率、409 撤回、冲突和延迟。每次切换前归档当前实例的诊断结果；重启会清空内存指标。发现重复执行或权限异常时立即停止放量。将比例设回 `0` 后重新连接；保留台账用于查询已执行命令，切勿删除未决记录。降级旧二进制另按时间线文档操作。

灰度控制的是客户端读写协议和提示，不删除持久索引，也不切断旧客户端。共享数据库的索引写入成本并不随百分比线性缩小。已完成的命令在撤回后仍先按同一身份、同一指纹复核，旧回执仍可查询。旧接口不具备新命令的回执保证；发布回退前应处理已有未决命令。

## 发现与准入

- Web 通过原 `GET /api/bootstrap` 获取本身份的能力。工具映射只对入组身份下发。SSE 建立时决定是否携带会话变化提示。
- 1–99% 时，公开 `/health` 仅以 `capabilities.scopedCapabilities: 1` 提示可选的身份协商，不公布灰度分组和受控能力。已配对 Android 在健康检查后通过 JWT 请求 `GET /api/client-capabilities`，收到 `{contract:1,capabilities:{...}}`；未配对不查询，旧端继续使用旧路径。未入组返回空能力对象。0% 和 100% 不增加此请求。
- 目录、时间线、批量及写入路由均独立校验，不依赖客户端是否隐藏 UI。`409` 的明确撤回码沿用各领域契约。灰度不是权限系统。

## 本机观测

只在显式开启观测且 JWT 所属为 Hub 管理命名空间 `default` 时返回统计。无凭证 401，其他命名空间 403，关闭后 404。无持久化或外发。用已有管理端 JWT 在可信终端请求：

```bash
curl -fsS -H "Authorization: Bearer $BERRY_JWT" "$BERRY_HUB_URL/api/diagnostics/unified-usage"
```

- `contract:1`、`percent`、`startedAt`、`asOf`、`recentSince`。时间单位毫秒；`total` 是本实例累计，`recent` 为当前及前 14 个自然分钟。
- `adoption.total` 与 `adoption.recent` 按 `messages`、`commands`、`directory` 汇总 `legacy`、`unified` 和 `legacyPercent`。分母为可比较的 HTTP 请求数，无样本为 `null`。旧冷开 GET 可能仍是必要请求。回执查询、画像、批量和无对应替代项的操作不计入占比。不要解读为设备升级率或成功率。
- `routes[]` 按固定模板记录 `requests`、`failures`（HTTP ≥400）、`conflicts`（其他 409）、`withdrawals`（已标记撤回 409）、`p50Ms`、`p95Ms`、`p99Ms`。延迟为路由处理耗时的对数桶上界，不含客户端网络往返；最高桶饱和。只统计经过认证的白名单路由，不计认证失败。没有正文、用户、会话、设备、命令 ID、查询参数或密钥。命令仅记录固定动作类别。

## 可复现验收

```bash
bun run --cwd hub test src/web/apiRollout.test.ts src/web/unifiedUsage.test.ts
bun run --cwd web e2e/unified-weak-network.mjs
bun run --cwd web e2e/android-usb-acceptance.mjs
bash ios/scripts/check-unified-compat.sh
```

弱网演练在本地临时库用应用层故障注入模拟提交后丢失应答、慢读失败、并发同键和重复心跳，不代表蜂窝网络延迟。USB 脚本需要 `adb`、一台在线设备和设备端 `nc`，只在测试期间创建随机反向端口。使用临时 JWT 和内存数据库，不安装 APK。`adbCommandMs` 包含进程启动及 USB 通道开销，不是 Hub 性能基准。Swift 脚本使用 BerryProtocol 生产解码器验证新字段向后兼容，不等于完整 iOS App 测试。

有 Android SDK 时另跑 `(cd android && ./gradlew :core:protocol:test :core:data:testDebugUnitTest :app:testDebugUnitTest :app:assembleDebug :app:lintDebug)`，并在测试设备用专用账号检查聊天切换、后台恢复、同头编辑、定时发送及模型切换。真实生产数据需要启用观测后的实际流量，不能用回环演练推算。
