# deploy/scripts — 换装 hub 的脚本

2026-12-11 之前，每一次 hub 换装（v29.238 … v29.245）都是人凭记忆敲
`download → sha → stop → mv → reset-failed → start`：步骤顺序随人而变（先 `mv` 后 `stop` 会撞
`ETXTBSY` / 半写），漏掉 `reset-failed` 会让 `StartLimitRate` 把新件打成 `failed`，而且**什么都不留**——
「现在跑的是哪个构建」「上次换装做了什么」只能靠比哈希猜（审计 D1/D2/D3）。

| 文件 | 是什么 |
|---|---|
| `swap-hub.sh` | 换装本体：固定顺序 + 每步校验 + 收据 + 失败自动回滚 + 单飞锁 |
| `swap-hub.test.sh` | 自测：假 `systemctl`/`curl`/`sqlite3`，临时目录内模拟进程和故障 |
| `acceptance-restart.sh` | 验收：`/health` 版本、页面 bundle 是否带这一版、批量 plan 的 dryRun 不变量、单会话重启（唯一写操作，可选）；每步 PASS/FAIL/SKIP，任一 FAIL 退出码 1 |
| `acceptance-restart.test.sh` | 上面的自测：假 `curl` + 一文件夹 fixture，20 个场景 / 57 条断言（含「批量不给 dryRun 就拒跑且不发任何请求」「设置文件整份当 token 会被拒」） |
| `../systemd/berry-hub.service.d/20-build-tag.conf.example` | 脚本写的那份 drop-in 的模板（`BERRY_BUILD_TAG`） |
| `../systemd/berry-hub.service.d/20-idle-recycle.conf` | 空闲换代开关（与 `30-session-restart.conf` 是两个开关，别混） |

## 验收（换完之后）

```bash
bash deploy/scripts/acceptance-restart.sh --url https://berry.ucyy.cn --token-file /root/.berry-bot/settings.json#cliApiToken --expect-version v29.250-stack --session <会话id>
bash deploy/scripts/acceptance-restart.test.sh   # 自测（假 curl，不碰任何机器）
```

批量重启不给 `--dry-run` 时脚本**直接拒跑**（退出 2，一个请求都不发）；它唯一会写的操作是 `--restart-session <id>` 那一个会话。

## 生产空闲检查

生产换装需在同目录放置 `check-cutover.py` 并为 `swap-hub.sh` 加 `--require-idle`。该选项在备份前、准备停机前以及旧进程退出后各检查一次。末次检查若发现新写入，保留原配置和数据库，恢复原服务并记录 `deferred-after-drain`；`--dry-run` 仅核对换装参数，单独执行 `python3 deploy/scripts/check-cutover.py /root/.berry-bot/berry.db` 获取现场只读快照。退出码 0 是当时未观察到在途工作，不是分布式锁；1 为存在未结轮次、审批、未确认的到期待投递（不限创建时间）、活动任务、命令或创建，2 为无法核实。后两种结果均推迟切换，不清空记录、不代答审批。旧安装（unit `berry-hub` / 二进制 `/usr/local/bin/hapi` / 数据目录 `/root/.hapi`）须显式传 `--service berry-hub --bin /usr/local/bin/hapi --data-dir /root/.hapi` 并指定实际 DB_PATH；迁移到 `berry-hub` / `/usr/local/bin/berry-bot` / `/root/.berry-bot` 后按默认调用即可。使用 `python3 deploy/scripts/check-cutover.test.py` 回归。

### 未决事项的处理

`review` 只返回未结类别、负责方与下一步，不含账号、设备名、会话正文或凭据。`pending_*` 需要从 Core 查询原命令或创建回执。`unresolved_commands` 要由 Core 对照原操作与投递记录，`unresolved_creations` 要由设备核实预留会话身份。未确认消息应核实原消费确认，未完轮次应核实原任务；只有原会话所有者能决定待审批请求。`unknown`、未识别状态和空状态都不会通过空闲检查。请勿为满足门禁重发、删除或改写现有数据。数据库备份仅供人工灾难恢复，应用回滚保留新写入。

## 一次换装

```bash
# 1) 本机压好、传到 hub 的 stage 目录（新机 github.com 不可达，见 CLAUDE.md §七）
zstd -19 -T0 hub-build/berry-bot -o berry-bot-v29.246-stack.zst
rsync --partial berry-bot-v29.246-stack.zst root@121.205.88.108:/root/berry-stage-v29.246-stack/

# 2) 在 hub 上
ssh root@121.205.88.108
cd /root/berry-stage-v29.246-stack && zstd -d -f berry-bot-v29.246-stack.zst -o berry-bot
sha256sum berry-bot            # 与 release 的 checksums 比对，下面第 3 步还会再验一次

# 3) 换
/root/deploy/swap-hub.sh \
    --tag v29.246-stack \
    --expect-app-version 0.2.0 \
    --asset /root/berry-stage-v29.246-stack/berry-bot \
    --sha256 <release 里的 sha256>
```

示例的 `0.2.0` 仅示意，须按发布清单填写。`--tag` 写入 `BERRY_BUILD_TAG`，只是 `/health.version` 的标签，**不是二进制版本证据**。`--expect-version` 仍只指定健康标签（默认 `--tag`）。独立的 `--expect-app-version` 是 `berry-bot --version` 的应用版本；`vX.Y.Z` 默认取 `X.Y.Z`，非标准标签必须显式传入。发布摘要和应用版本均应来自可信发布清单。

### 换装与验证

需要 Linux、systemd、可读取和执行的 `/proc/<MainPID>/exe`、Python 3、curl 和 SHA-256 工具。服务主进程须直接运行 `--bin`，不是包装器。二进制、配置和 drop-in 应为普通文件或不存在。

1. 取单飞锁，校验资产 SHA-256。记录旧状态，仅接受 `inactive` 且 PID 为 0，或主进程与安装文件一致、可读出真实版本和健康标签的 `active` 服务。旧标签允许为 JSON `null`。
2. 检查资产类型及 CLI 版本。备份并解析 `settings.json`；有数据库和 `sqlite3` 时用 `.backup` 保存 WAL 一致快照（可传 `--skip-db-backup`）。备份原 drop-in、二进制并核对摘要，写入本次收据，随后才停止服务。
3. 确认 `inactive` 和 `MainPID=0` 后替换 drop-in、`daemon-reload`，再 `install` 到相邻文件、重命名、复核摘要、`reset-failed`、启动。
4. 轮询（默认 60 秒）：`ActiveState=active`、正数 MainPID、`/proc/<pid>/exe` 与安装文件同一 inode、运行文件 SHA-256 与发布摘要一致、该文件 `--version` 与应用版本一致，且 `/health` 是顶层 `status="ok"`、`version` 精确匹配的 JSON。校验后复查 PID、inode 和状态。成功才写 `result=installed`，清理超出 `--keep`（默认 6）的回滚件。

### 收据和自动回滚

`<stage-dir>/RECEIPT.txt` 记录旧状态、版本、摘要和备份路径。成功时附新 PID、应用版本、摘要、健康响应和可用的回滚命令模板；手动回退时核对路径、服务、标签及版本参数。失败时看 `reason`（失败阶段）和 `result`。

停止阶段起，命令失败或收到 TERM、INT、HUP 都会触发恢复。先确认进程已停，再还原二进制、`settings.json` 和 drop-in（原先不存在则删除），重新加载 systemd。原先停机的保持停机；原先运行的重启后按旧摘要、应用版本、健康标签和状态复验。数据库快照留作人工恢复，**不自动覆盖数据库**，避免丢弃期间写入。断电或 SIGKILL 后须人工核对收据和现场。

| 退出码 | 含义 |
|---|---|
| 0 | 换装验证通过，或 dry-run 完成 |
| 2 / 3 / 4 | 参数或依赖 / 资产或应用版本 / 旧状态或备份检查失败 |
| 5 | 停止阶段失败，未换装且已核验旧运行状态 |
| 6 | `result=rolled-back`：换装失败，已验证恢复 |
| 7 | 已有换装锁 |
| 8 | `result=rollback-failed`：恢复或记录未能确认，停止后续部署，人工核对服务和备份 |

### `--dry-run`

只核对已就位资产的摘要、文件类型和旧服务现状，打印计划；不下载、不执行新资产、不停止服务或写入配置。不能代替换装后验证。

## CI 里怎么用

```yaml
# .github/workflows/deploy-hub.yml（示意）
- name: stage the asset on the hub
  run: |
    scp dist/berry-bot root@${{ secrets.HUB_HOST }}:/root/berry-stage-${{ github.ref_name }}/berry-bot
- name: swap
  run: |
    ssh root@${{ secrets.HUB_HOST }} \
      "/root/deploy/swap-hub.sh --tag ${{ github.ref_name }} \
         --expect-app-version ${{ steps.release.outputs.app_version }} \
         --asset /root/berry-stage-${{ github.ref_name }}/berry-bot \
         --sha256 ${{ steps.checksums.outputs.sha256 }}"
```

## 自测

```bash
bash -n deploy/scripts/swap-hub.sh
bash -n deploy/scripts/swap-hub.test.sh
shellcheck -S warning deploy/scripts/swap-hub{,.test}.sh
bash deploy/scripts/swap-hub.test.sh
```

每例独立临时目录，假 `systemctl`、`curl`、`sqlite3`，用硬链接模拟 `/proc/<pid>/exe`。健康响应独立于 drop-in。覆盖摘要和版本错误、旧配置损坏、停机及部分停机、备份、reload、安装、重命名、中断、启动、PID 漂移、运行文件和版本不符、异常健康响应，以及回退写入、重启或旧健康验证再次失败。另验原先停机、原文件缺失、锁与 dry-run。自测不代表真实 systemd、生产二进制或跨端会话恢复已验收。

## A release is two halves: the binary and the web assets

The Core embeds its own `index.html`, and nginx answers `/assets/` from a directory under `/var/www`. A build is only
"deployed" when both halves are that build — a hub swap alone leaves the new HTML asking for chunks the static side does
not have (2026-12-17: `0.2.16` served `index-DVAlZa5Z.js` while nginx answered 500, which reads to a person as "nothing
was updated").

```bash
sudo deploy/scripts/swap-hub.sh --tag 0.2.16 --asset … --sha256 …
sudo deploy/scripts/swap-web.sh --tag 016-<short-sha> --dist /root/berry-stage-0.2.16/web-dist
sudo deploy/scripts/swap-web.sh --check     # the Core's own entry chunk is served with 200
```

`swap-web.sh` installs into `/var/www/berry-web-<tag>`, makes it the first `root` of the `/assets/` chain (the one it
displaced stays as the fallback for a tab that still holds an older chunk), tests and reloads nginx, verifies the chunk
the Core's HTML names, rolls the include back if that chunk is not served, and writes `/root/swap-web-<tag>-RECEIPT.txt`.
