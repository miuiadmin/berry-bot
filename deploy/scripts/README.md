# deploy/scripts — 换装 hub 的脚本

2026-12-11 之前，每一次 hub 换装（v29.238 … v29.245）都是人凭记忆敲
`download → sha → stop → mv → reset-failed → start`：步骤顺序随人而变（先 `mv` 后 `stop` 会撞
`ETXTBSY` / 半写），漏掉 `reset-failed` 会让 `StartLimitRate` 把新件打成 `failed`，而且**什么都不留**——
「现在跑的是哪个构建」「上次换装做了什么」只能靠比哈希猜（审计 D1/D2/D3）。

| 文件 | 是什么 |
|---|---|
| `swap-hub.sh` | 换装本体：固定顺序 + 每步校验 + 收据 + 失败自动回滚 + 单飞锁 |
| `swap-hub.test.sh` | 自测：假 `systemctl`/`curl`/`sqlite3`，9 个场景 28 条断言，`bash` 即可跑 |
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
    --asset /root/berry-stage-v29.246-stack/berry-bot \
    --sha256 <release 里的 sha256>
```

脚本自己做完 12 步：

| # | 步骤 | 失败时 |
|---|---|---|
| 1 | 拿单飞锁（`/run/berry-hub-swap.lock.d`，超过 1 小时的锁自动丢弃） | 退出 7，什么都没动 |
| 2 | 取资产（`--asset` 已就位，或 `--asset-url` 现下） | 退出 3 |
| 3 | `sha256` 校验 | 退出 3，**服务没停** |
| 4 | 冒烟：`file` 认平台 + `--version` 能打出来 | 退出 3 |
| 5 | 记录换装前 PID / ActiveEnterTimestamp / `/health` 的 version / 二进制的 sha | — |
| 6 | 备份 `~/.berry-bot/settings.json` 为 `settings.json.bak.pre-<tag>-<时间戳>`，**并 `json.load` 验一遍** | 退出 4，**服务没停** |
| 7 | 有 `sqlite3` 就 `sqlite3 berry.db ".backup …"`（WAL 下不能裸拷） | 退出 4 |
| 8 | 写 `/etc/systemd/system/berry-hub.service.d/20-build-tag.conf` + `daemon-reload` | 退出 4 |
| 9 | `systemctl stop` 并等到 `MainPID=0`（最长 45 s） | 退出 5，**二进制没动** |
| 10 | `install` 到 `berry-bot.new` → `mv -f`（不往活路径写）→ 校验装完的 sha | 退出 6（回滚） |
| 11 | `reset-failed` → `start` → 轮询 `/health` 直到 `version == --tag`（最长 60 s） | 退出 6（回滚） |
| 12 | 收据 + 只留最近 `--keep`（默认 6）个回滚件 —— 默认值从 3 提到 6：v29.246 换装时 3 把 v29.236–v29.243 的备份全删了，「能回滚几版」变成了「只能回一版」，而 hub 的回滚历史是这次事故里唯一确定可用的东西 | — |

退出码：`0` 成功 · `2` 参数 · `3` 资产/摘要 · `4` 备份 · `5` 停不下来 · `6` 已回滚 · `7` 有别的换装在跑。

### 收据

`/root/berry-stage-<tag>/RECEIPT.txt`：

```
tag=v29.246-stack
installedAt=2026-12-11T10:07:45+08:00
asset=/root/berry-stage-v29.246-stack/berry-bot
sha256=2d6002c5…
previousSha256=db1bb5a4…
previousVersion=v29.244-stack
previousPid=2492552
pid=2510001
health={"status":"ok","protocolVersion":1,"version":"v29.246-stack",…}
settingsBackup=/root/.berry-bot/settings.json.bak.pre-v29.246-stack-20261211-100745
databaseBackup=/root/.berry-bot/berry.db.bak.pre-v29.246-stack-20261211-100745
rollbackBinary=/usr/local/bin/berry-bot.bak.pre-v29.246-stack-prev
rollbackDropin=/etc/systemd/system/berry-hub.service.d/20-build-tag.conf.bak.pre-v29.246-stack-20261211-100745
rollback=berry-hub sudo /root/deploy/swap-hub.sh --tag <previous-tag> --asset /usr/local/bin/berry-bot.bak.pre-v29.246-stack-prev --sha256 <previousSha256>
```

最后一行就是回滚命令。回滚等于再换一次装，所以它和前进走同一条路（校验、备份、健康检查、收据）。

### 自动回滚

第 10/11 步失败时，脚本：`stop` → 把 `.bak.pre-<tag>-prev` 放回 `--bin` → 还原（或删掉）build-tag drop-in →
`daemon-reload` → `reset-failed` → `start`，并在收据里写 `result=rolled-back` 和原因，退出 6。
**版本不对也算失败**：`/health` 报的 `version` 不是 `--tag`，说明新件没起来（或起来的是别的件），
和一个起不来的构建一样不能留在线上。

### `--dry-run`

只做第 2–5 步（取资产、验 sha、冒烟、记现状），然后打印「会做什么」，**不停服务、不写任何路径**。
换装前想确认「这台机器上的路径/服务名/数据目录对不对」时用它。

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
         --asset /root/berry-stage-${{ github.ref_name }}/berry-bot \
         --sha256 ${{ steps.checksums.outputs.sha256 }}"
```

`--tag` 就是这个构建对外报的版本（`/health` 的 `version`，设置页「关于」里显示的那个），
所以 tag 要和 release 名一致，否则第 11 步会判定「起来的不是这个构建」并回滚。

## 自测

```bash
bash deploy/scripts/swap-hub.sh --help     # 用法
bash -n deploy/scripts/swap-hub.sh         # 语法
bash deploy/scripts/swap-hub.test.sh       # 9 个场景
```

`swap-hub.test.sh` 把 `systemctl`/`curl`/`sqlite3` 全换成 `PATH` 上的假件（单元状态存文件，
`/health` 直接读脚本写下的 build-tag drop-in），资产用本机真实的 `/bin/sh`（脚本会认文件类型）。
覆盖：成功换装、sha 不符不停服务、settings.json 不解析不停服务、停不下来不覆盖活进程、
版本不符回滚并还原二进制与 drop-in、并发锁、陈旧锁、`--dry-run`、缺 `--sha256` 的用法错误。

它的断言也是本目录的验收表：**改了 `swap-hub.sh` 的任何一步，这 28 条必须还是全绿**。CI 里的
`deploy-selftest` job 就是跑它（`bash -n` + `shellcheck -S warning` + 这个脚本）。
