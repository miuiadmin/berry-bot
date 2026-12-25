# deploy/scripts — 换装 hub 的脚本

2026-12-11 之前，每一次 hub 换装（v29.238 … v29.245）都是人凭记忆敲
`download → sha → stop → mv → reset-failed → start`：步骤顺序随人而变（先 `mv` 后 `stop` 会撞
`ETXTBSY` / 半写），漏掉 `reset-failed` 会让 `StartLimitRate` 把新件打成 `failed`，而且**什么都不留**——
「现在跑的是哪个构建」「上次换装做了什么」只能靠比哈希猜（审计 D1/D2/D3）。

2026-12-25 起一次**发布**是一条命令，不再是几段凭记忆的操作。那一夜的四处失败——中枢换了、网页那一半几小时后才换；
网页那一步的检查问的是中枢而不是 nginx；线上中枢跑的是一个工作站编译出来的二进制，却顶着发布的标签；磁盘被一年的
暂存件和备份填满——都是「一步是手做的，或者没做」。现在：

| 文件 | 是什么 |
|---|---|
| `stage-release.sh` | **本机**：从 GitHub Release 下载平台归档与 `checksums.sha256`（hub 主机到不了 github.com），核对归档哈希、取出可执行文件再核一次，写 `PROVENANCE.txt`（CI 构建的提交号、注解标签自身的对象号、两个哈希、时间、来源），连同本次发布的部署脚本一并发到主机的 `/root/berry-stage-v<版本>/` 与 `/root/deploy/`（变了的那份先备份在旁边） |
| `deploy-release.sh` | **主机**：一个顺序完成整次发布——预检（来历、哈希、`--version`、剩余空间、是否已在线）→ 候选在隔离环境启动两次 → 给服务写 `60-web-publish.conf` → `swap-hub.sh` → `/health` 核对构建身份与「网页已发布」→ `swap-web.sh --adopt-core` → 公网入口可写 → 验收 → 列出主机积压（`--prune` 才删）→ `/root/deploy/CURRENT`。单飞锁；正式运行一律在 `nohup` 下（输出进 `/root/deploy/deploy-release-<版本>.log`，命令跟着日志走到结束，退出码是那次运行的），SSH 断线打断不了它 |
| `swap-hub.sh` | 换装本体：固定顺序 + 每步校验 + 收据 + 失败自动回滚 + 单飞锁 |
| `swap-hub.test.sh` | 自测：假 `systemctl`/`curl`/`sqlite3`，临时目录内模拟进程和故障 |
| `swap-web.sh` | 让 nginx 提供运行中的中枢内嵌的那份网页（`--adopt-core`，一次性；此后每次换中枢，网页自己跟着走）；经 `--public-url` 逐个文件问 nginx，重载后先等新配置生效（入口脚本，以及链里新加的上一版页面的文件），没回来的再问一次；问了两次仍有不是 200 的就判失败；中枢还留在盘上的前几版页面排在链的最前面——给不发布网页的旧中枢换 dist 时回滚 include，采用中枢自己的页面时 include 留在原处（旧 include 一个新文件都没有）。链上最多 6 个 root |
| `verify-candidate.py` | 候选二进制在隔离的 `HOME` / `BERRY_HOME` / 数据库里启动两次：版本、摘要、`/health`、首页 200、匿名访问受保护路径 401 |
| `prune-hub.sh` | 主机上积压的东西：暂存目录、暂存件、各种备份（含改名前的 `hapi.db.bak.*`；数据库备份连同它旁边的 `-wal` / `-shm` 算一份，整体保留或删除）、每个中枢版本启动时解包的运行时工具、不再被 nginx 引用的网页目录。**默认只列不删**；`--apply` 才按保留数（默认 5）删；正运行的东西、`CURRENT` 点名的、nginx include 还在引用的、最近一小时内动过的一律不碰。OTA 镜像的暂存（`/var/www/berry-ota/.incoming-*`）主机上没有任何东西在用（校验并发布它的 `berry-ota.service` 自 2026-12-16 起停用），CI 的增量以 `/var/www/berry-ota/<版本>/` 为基准、不以暂存为基准（2026-12-25 核对过）——仍然要 `--ota-staging` 才把一天以上的暂存列进来 |
| `check-cutover.py` | 只读的空闲快照（`swap-hub.sh --require-idle` 用）。`lost` 行不算到期待投递：那是中枢自己的裁决，不会再发，设备也确认不了 |
| `acceptance-restart.sh` | 验收：`/health` 版本、页面 bundle 是否带这一版、批量 plan 的 dryRun 不变量、单会话重启（唯一写操作，可选）；每步 PASS/FAIL/SKIP，任一 FAIL 退出码 1 |
| `acceptance-restart.test.sh` | 上面的自测：假 `curl` + 一文件夹 fixture，20 个场景 / 57 条断言（含「批量不给 dryRun 就拒跑且不发任何请求」「设置文件整份当 token 会被拒」） |
| `../systemd/berry-hub.service.d/20-build-tag.conf.example` | 脚本写的那份 drop-in 的模板（`BERRY_BUILD_TAG`） |
| `../systemd/berry-hub.service.d/20-idle-recycle.conf` | 空闲换代开关（与 `30-session-restart.conf` 是两个开关，别混） |

每个脚本的自测都在 CI 的 `architecture.yml`（`imports` 一步）里跑；发布标签触发的那次也跑。

## 一次发布（0.2.79 起）

```bash
# 本机（仓库内；hub 的别名在一份私有 ssh 配置里时带上 --ssh-config）
deploy/scripts/stage-release.sh --version 0.2.79 --ssh-config <私有配置>

# 主机：先看，再换。两条都由上一步的输出原样给出。
ssh -F <私有配置> hub 'bash /root/deploy/deploy-release.sh --version 0.2.79 --dry-run'
ssh -F <私有配置> hub 'bash /root/deploy/deploy-release.sh --version 0.2.79'
```

`deploy-release.sh` 把每一步的检查放在下一步之前：

| 步 | 做什么 | 不过时 |
|---|---|---|
| 1 | 读 `PROVENANCE.txt`（或 `--asset/--sha256/--source` 手给）：可执行文件的哈希、`--version`、所在磁盘剩余 ≥ 1500 MB；谁构建的必须是 CI | 退出 2，什么都没动 |
| 2 | `verify-candidate.py`：候选在隔离环境启动两次 | 退出 2 / 3，什么都没动 |
| 3 | 写 `60-web-publish.conf`（`BERRY_WEB_PUBLISH_DIR=/var/www/berry-web-published`），然后 `swap-hub.sh --tag v<版本> --expect-app-version <版本>` | `swap-hub.sh` 自己回滚并核验旧版本（退出 6）；之后不再往下走 |
| 4 | `/health`：`version`、`build.commit`（等于来历里的提交号，或注解标签的对象号）、`build.source`（`local` 要 `--allow-local-build`）、`webBuild.published` | 退出 3，**nginx 还没被碰** |
| 5 | `swap-web.sh --adopt-core --public-url …`：nginx 的第一个 `/assets/` root 指向 `<发布目录>/current`；重载之后先等新配置真的生效（入口脚本经公网回到 200，链里新加的上一版页面的文件也回来为止），再逐个文件经公网要一遍，没回来的逐个再问一次 | 退出 3；include **留在新 root 上**——中枢发的首页引用的就是这些文件，旧 include 一个都没有，回滚只会保证页面是坏的 |
| 6 | 公网入口对一个未登录的 `POST` 不答 503（答 503 就是升级留下的写闸）；`acceptance-restart.sh --url <公网> --expect-version v<版本>`，token 走 stdin，取服务单元环境里的 `CLI_API_TOKEN`，没有再取 `settings.json` | 退出 3；`CURRENT` 如实写 `acceptance=failed` |
| 7 | `prune-hub.sh` 只列（`--prune` 才删）；`/root/deploy/CURRENT` 写下版本、提交号、来源、哈希、暂存与发布目录、验收结果 | — |

已经在跑同一版本同一提交（`/health` 说的）：`CURRENT` 说这次发布已经做完 → 退出 0，什么都不做；没有记录，或记录说没做完 →
**从换装之后接着做**（2026-12-25 第一次真用时停在了第 5 步，再跑一遍却被告知"已在线"而什么都不做）。`--force` 才再换一次。
`--dry-run` 做所有不碰安装的事（预检、隔离启动、`swap-hub.sh --dry-run`、积压列表）并打印计划。`--skip-acceptance`、
`--require-idle` 按需。

有库结构变更的版本，换之前先把真库拷一份、让候选对着拷贝启动一次（`sqlite3 … ".backup"`，`env -i`，`DB_PATH` 指向拷贝，
看 `/health`，删拷贝）——这一步没有进脚本：对着真数据的副本启动会跑定时任务，得由人决定要不要做。

## 验收（换完之后）

```bash
bash deploy/scripts/acceptance-restart.sh --url https://berry.ucyy.cn --token-file /root/.berry-bot/settings.json#cliApiToken --expect-version v29.250-stack --session <会话id>
bash deploy/scripts/acceptance-restart.test.sh   # 自测（假 curl，不碰任何机器）
```

批量重启不给 `--dry-run` 时脚本**直接拒跑**（退出 2，一个请求都不发）；它唯一会写的操作是 `--restart-session <id>` 那一个会话。

## 生产空闲检查

生产换装需在同目录放置 `check-cutover.py` 并为 `swap-hub.sh` 加 `--require-idle`。该选项在备份前、准备停机前以及旧进程退出后各检查一次。末次检查若发现新写入，保留原配置和数据库，恢复原服务并记录 `deferred-after-drain`；`--dry-run` 仅核对换装参数，单独执行 `python3 deploy/scripts/check-cutover.py /root/.berry-bot/berry.db` 获取现场只读快照。退出码 0 是当时未观察到在途工作，不是分布式锁；1 为存在未结轮次、审批、未确认的到期待投递（不限创建时间；`delivery_state='lost'` 的行不算——那是中枢自己的裁决，不会再发，设备也确认不了，算进去的话有过 `lost` 行的主机永远过不了这一关），活动任务、命令或创建，2 为无法核实。后两种结果均推迟切换，不清空记录、不代答审批。旧安装（unit `berry-hub` / 二进制 `/usr/local/bin/hapi` / 数据目录 `/root/.hapi`）须显式传 `--service berry-hub --bin /usr/local/bin/hapi --data-dir /root/.hapi` 并指定实际 DB_PATH；迁移到 `berry-hub` / `/usr/local/bin/berry-bot` / `/root/.berry-bot` 后按默认调用即可。使用 `python3 deploy/scripts/check-cutover.test.py` 回归。

### 未决事项的处理

`review` 只返回未结类别、负责方与下一步，不含账号、设备名、会话正文或凭据。`pending_*` 需要从 Core 查询原命令或创建回执。`unresolved_commands` 要由 Core 对照原操作与投递记录，`unresolved_creations` 要由设备核实预留会话身份。未确认消息应核实原消费确认，未完轮次应核实原任务；只有原会话所有者能决定待审批请求。`unknown`、未识别状态和空状态都不会通过空闲检查。请勿为满足门禁重发、删除或改写现有数据。数据库备份仅供人工灾难恢复，应用回滚保留新写入。

## 手动换装（0.2.79 之前的中枢，或回滚）

0.2.79 起走上面的 `stage-release.sh` + `deploy-release.sh`。给不发布网页的旧中枢换装、或按 `RECEIPT.txt` 里的那行回滚时，
才直接用 `swap-hub.sh`：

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

在 SSH 里跑要防断线：`nohup … > swap.log 2>&1 & wait $!`（停机阶段起，HUP 会触发它的回滚）。`deploy-release.sh` 自己做这件事。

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

CI 不往生产发版（它没有主机的凭据），只跑这些脚本的自测：`.github/workflows/architecture.yml` 的 `imports` 一步跑
`check-cutover.test.py`、`swap-hub.test.sh`、`swap-web.test.sh`、`acceptance-restart.test.sh`、`prune-hub.test.sh`、
`deploy-release.test.sh`、`stage-release.test.sh`；发布标签触发的那次（`release-continuity`）也跑。发版本身从一台能到主机
的机器上走「一次发布」那两条命令。

## 自测

```bash
bash -n deploy/scripts/swap-hub.sh
bash -n deploy/scripts/swap-hub.test.sh
shellcheck -S warning deploy/scripts/swap-hub{,.test}.sh
bash deploy/scripts/swap-hub.test.sh
for t in swap-web prune-hub deploy-release stage-release; do bash "deploy/scripts/$t.test.sh"; done
python3 deploy/scripts/check-cutover.test.py
```

`swap-hub.test.sh`：每例独立临时目录，假 `systemctl`、`curl`、`sqlite3`，用硬链接模拟 `/proc/<pid>/exe`。健康响应独立于 drop-in。覆盖摘要和版本错误、旧配置损坏、停机及部分停机、备份、reload、安装、重命名、中断、启动、PID 漂移、运行文件和版本不符、异常健康响应，以及回退写入、重启或旧健康验证再次失败。另验原先停机、原文件缺失、锁与 dry-run。自测不代表真实 systemd、生产二进制或跨端会话恢复已验收。

## A release is two halves: the binary and the web assets

The Core embeds its own `index.html`, and nginx answers `/assets/` from a directory under `/var/www`. A build is only
"deployed" when both halves are that build — a hub swap alone leaves the new HTML asking for chunks the static side does
not have (2026-12-17: `0.2.16` served `index-DVAlZa5Z.js` while nginx answered 500, which reads to a person as "nothing
was updated"; 2026-12-25, twice more, the second time for about four and a half hours).

**0.2.79 起，网页跟着中枢走。** 服务设了 `BERRY_WEB_PUBLISH_DIR`（`deploy-release.sh` 写的 `60-web-publish.conf`）时，中枢
每次启动把内嵌的网页原样写到 `<目录>/<构建号>/`，核对每个文件的大小，再把 `current` 软链原子地转过去（`hub/src/web/publishEmbeddedWeb.ts`；
最新的 3 个构建目录留着，`current` 指向的那个另外保留、永不清理）。`swap-web.sh --adopt-core` 做一次：nginx include 里 `/assets/` 的第一个
`root` 改成 `<目录>/current`，原先排第一的那个降为兜底（还开着旧标签页的浏览器要的旧块仍能拿到）。此后每次换中枢，
`current` 自己转过去，网页不可能落后于中枢。中枢还留在盘上的前几版页面也在链里，排在最前面——停在上一版页面上的标签页
接着能拿到它的块，不必整页重载（2026-12-25，0.2.80 顶掉 0.2.79 时上一版还在盘上却答 404）；中枢删掉的页面随之出链。
每次运行都把链整理成同一个样子，内容没变就不写、不备份。校验时对这些页面各要一个「只有它才有」的文件，结果写进收据。

```bash
sudo deploy/scripts/swap-web.sh --adopt-core --public-url https://berry.ucyy.cn
sudo deploy/scripts/swap-web.sh --check --public-url https://berry.ucyy.cn
```

- **`--public-url` 是必填的。** 校验问的是 nginx：构建里的每一个文件都经公网地址要一遍，有一个不是 200，include 就回滚。
  2026-12-25 的旧检查问的是中枢自己（`127.0.0.1:3006`，它发的是内嵌的网页），于是 nginx 答着 500 而检查通过。
  没有一个能看见 nginx 的地址，脚本宁可拒绝，也不盲着通过。
- 重载之后先等新配置真的生效，再去校验：入口脚本经公网回到 200 不算数——include 的第一个 root 本来就是 `current` 时，带旧配置的
  worker 也答得出它。链里新加的东西（上一版页面的兜底）回来才算（2026-12-25 在真 nginx 上看见）。
- include 里最多留 6 个 root（第一个加 5 个兜底：先是中枢留下的页面，再是原先排第一的那个），多出来的从链尾去掉，最后保留的那个以 `=404` 收尾。过去每换一次加一个，
  2026-12-25 数到 57 个，越过 nginx 内部重定向的上限后整条链都答 500（`rewrite or internal redirection cycle`）。
- `--tag T --dist D` 留给不发布网页的旧中枢：装到 `/var/www/berry-web-<T>`，同样要求它的入口块与中枢 HTML 点名的一致。
- 收据在 `/root/swap-web-<label>-RECEIPT.txt`。

`/health` 多了两样：`build`（`commit` / `source`（`ci` | `local` | `unknown`）/ `builtAt`，编译时由 `Bun.build({ define })`
写进二进制——注意 `bun build --define` 命令行与 `--compile` 一起用时不生效（1.3.14），所以构建脚本走的是接口，并且每次构建后
按字节找构建时间、找不到就失败。CI 取被检出的那棵树的 `HEAD`，工作站上的构建只有在树干净时才有提交号，且一律是 `local`）
和 `webBuild`
（`id` / `dir` / `published` / `files` / `error`）。`deploy-release.sh` 在碰 nginx 之前先读它们。

## 主机积压

```bash
bash deploy/scripts/prune-hub.sh              # 只列：件数、总大小、最大的几件、按类别
bash deploy/scripts/prune-hub.sh --apply      # 按保留数（默认 5，或 BERRY_DEPLOY_KEEP）删
bash deploy/scripts/prune-hub.sh --apply --ota-staging   # 连 OTA 镜像一天以上的暂存也删（CI 的 delta 不以暂存为基准，少了只是下一轮全量再传）
```

2026-12-25 磁盘 80 GB 用满，中枢停了两个半小时。每一次发布都留下一个暂存件、一个备份件、一个网页目录、一个暂存目录、
一份 drop-in 备份。脚本认得这些东西，按修改时间保留最新的 N 个；正运行的二进制及其所在目录、`/root/deploy/CURRENT`
点名的暂存目录与发布目录、nginx include 里还在引用的每个 root、发布目录本身与 `current` 指向的构建、最近一小时内动过的，
一律不碰，也不占保留名额。`/root/.berry-bot/runtime/<版本>/` 是每个中枢版本启动时解包的工具（difft、ripgrep，一个版本 164 MB），
同样按保留数留；正在跑的版本刚解过包，落在"最近一小时动过"里。`deploy-release.sh` 每次发布后只跑列出的那一步；要删就 `--prune`。
