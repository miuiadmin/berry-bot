---
name: berry-notify-channel
description: 接入、更换或排查 Berry Bot 的通知通道时用：Server酱（微信推送、SendKey、sctapi）、Telegram bot、webhook；管两处——主机停机告警（hub-alert.sh + /etc/berry/alert.env）和中枢事件通知（notify.rs + /etc/berry/hub.env）。提到告警推送、收不到消息、额度用完，或要把密钥配到中枢主机，也都用这个。密钥只放主机，不进仓库。
when_to_use: 用户提到 Server酱、SendKey、sctapi、微信推送、Telegram、告警、通知渠道、收不到消息、额度用完、把密钥配到中枢主机；或要改 hub-alert.sh、notify.rs、alert.env.example、hub.env.example、/etc/berry/*.env 里的任何一项。
---

# Berry Bot 通知通道

Berry 有两处会往外推消息，它们的密钥放的位置、触发频率和验证方法都不一样。动手前先分清用户说的是哪一处：

| | 主机停机告警 | 中枢事件通知 |
|---|---|---|
| 谁在发 | 主机上的 `rust/deploy/scripts/host/hub-alert.sh`（`berry-rust-alert.timer`，每分钟） | 中枢进程里的 `rust/crates/berry-hub/src/notify.rs` |
| 推什么 | `/health` 两分钟不通、恢复、根分区不足 5 GB、备份超过 30 小时 | 权限请求、提问，没完成的回合（`BERRY_NOTIFY_TURN_END`，一个开关管所有通道） |
| 密钥放哪 | `/etc/berry/alert.env`（模板 `rust/deploy/env/alert.env.example`） | `/etc/berry/hub.env`（模板 `rust/deploy/env/hub.env.example`） |
| 多久一次 | 极少——但它必须在 | 随会话数走，可能一天几十条 |
| 改完怎么生效 | 立即，下一次 timer | 中枢重启后读 `hub.env` |

两处都认三种通道：Server酱 Turbo（推到微信）、Telegram Bot API、任何接收 `POST {"text"}` 的 webhook。设了几条就各发一份。

## 先记住这几件事（都是 2026-12-28 在线上量出来的）

- **Server酱免费档每天 5 条，按 SendKey 计，而且这个账号没有试用期**（网站写着新账号送 7 天试用，实际 2026-12-28 当天 17:42 就被拒：`[AUTH]超过当天的发送次数限制[5]`）。中枢和主机告警用的是同一个 SendKey，共用这 5 条。
- **一条真实推送就是一天额度的五分之一。** 那天四条测试就把额度用光：中枢的三次推送被拒，停机告警到零点前都发不出去。所以脚本逻辑只在假接收端上验；真实推送只用来证明通道本身，一次就够。额度唯一的信号是 `code 40001` 那条拒收，北京时间零点重置。
- **因此中枢那边必须设每日上限**（`BERRY_SERVERCHAN_DAILY_CAP`，按北京时间零点重置）。生产上是 2：一次故障的「不通 + 恢复」要 2 条，再给磁盘、备份那两条各留 1 条的余量。用户买了付费档再往上调。
- **Server酱和 Telegram 拒收时也回 HTTP 200**，结果在 JSON 里（Server酱看 `code` 是否为 0，Telegram 看 `ok`）。只看 curl 的退出码会把「被拒收」当成「发出去了」。两处代码都已按 JSON 判定，并且被拒收的推送不占额度。
- **中枢主机直连不到 `api.telegram.org`**（大陆）；`sctapi.ftqq.com` 四分之一秒就回。中枢自己的 Telegram 通知在中枢发不出去时交给一台在线 runner 代发（`relay::http_via_machine`，和 Web Push 经机器发 FCM 同一条路）——见最后一节。
- **通道状态一次看全：`GET /api/v1/notify/status`**（管理员令牌，中枢 `05ea964c` 起）。每条通道配没配、自启动以来收下 / 拒收 / 失败 / 留存各几条、上一次的结果和时间；Server酱 另有 `dailyCap` / `takenToday`（跨中枢重启：启动时读回上一个进程写下的数）/ `stoppedBy`，Web Push 另有订阅数、送达过的订阅数、最近送达时间。不带任何密钥。「通道到底通没通」先看它，不用翻日志；要证明 Server酱 真实送达，看 `serverChan.last` 是不是 `taken`（零点后第一个真实事件；2026-12-29 00:05 起已见到 `taken`）。
- **没完成的回合（失败、被取消）走所有通道，Web Push 也在内**（中枢 `05ea964c` 起；此前只有 Server酱 / Telegram / webhook，一天 2 条的 Server酱 根本盖不住）。要不要说只由 `BERRY_NOTIFY_TURN_END` 决定（`failed` 默认、`all`、`off`），推送到手机的类型是 `turn-ended`。**但客户端自己要求停的回合不说**（2026-12-29 起）：`POST /api/v1/sessions/{id}/cancel`、steer 里的取消，都是用户在会话里的动作（运行中追加消息时旧壳先取消当前回合再发新的），这一回合结束时所有通道都不发；升级 runner、机器掉线、中枢重启打断的取消照旧说。排查「手机没响」先查 `commands` 表那一刻有没有客户端发的 `cancel`。
- **额度没有查询接口，只能自己数。** 主机告警：今天这台主机发出去几条记在 `/var/lib/berry-hub-alert/serverchan.<YYYYMMDD>`（北京时间，被拒收的不算），每发一条日志（`journalctl -t berry-hub-alert`）里说一遍（`Server酱收下了（今天这台主机发出 N 条…）`），停机告警的正文里也带一句；停机告警发完那一行写明结果——`alert pushed` 还是 `alert NOT pushed`（没有一条通道收下，这次停机也不再重试）。中枢：每发出一条，中枢日志里一行 `serverchan took the push`（`taken` = 当天已发、`cap` = 上限）。
- **Server酱 说当天额度用完之后（`code 40001`「超过当天的发送次数限制」），中枢当天不再试**，只在停下的那一刻记一行 `serverchan gets nothing more today`（`cause=quota` 或 `cause=cap`）。2026-12-28 那天没有这道闸：17:42 到 20:44 被拒 6 次，20:44 一秒内连试 3 次。

## 把密钥放到主机上

密钥的全程只有两个落脚点：用户给你的那条消息，和主机上的 env 文件。不要让它经过仓库、文档仓库、记忆文件、提交信息、聊天以外的任何文件。

1. 主机只走 SSH 跳板。连法用 `rust/deploy/scripts/lib/hub-ssh.sh`：`source` 它、`hub_ssh_setup`，之后 `"${HUB_SSH[@]}"` 就是一条到主机的 ssh（别名 `hub`，经 `jump`）；用完 `hub_ssh_close`。密钥用标准输入送过去，不落在本地磁盘上，也不要出现在命令行参数里：

   ```bash
   # 把用户给的值写进 heredoc，通过 ssh 直接写主机文件；heredoc 不会进 shell 历史。
   "${HUB_SSH[@]}" 'umask 077; cat > /etc/berry/alert.env.new' <<'EOF'
   BERRY_ALERT_SERVERCHAN_SENDKEY=<用户给的 SendKey>
   BERRY_ALERT_AFTER_SECS=120
   EOF
   "${HUB_SSH[@]}" 'chmod 600 /etc/berry/alert.env.new && mv /etc/berry/alert.env.new /etc/berry/alert.env'
   ```

   往已有的文件里加一项时先留一份：`cp -p /etc/berry/hub.env /root/berry-stage/<日期>/hub.env.pre-<原因>`，再 `printf '%s\n' 'NAME=value' >> /etc/berry/hub.env`。
2. 要看文件里配了什么，只列变量名，不读值：`sed -n 's/^\([A-Z_][A-Z0-9_]*\)=.*/\1/p' /etc/berry/alert.env`。
3. 同一个 SendKey 两处都要用的时候，在主机上从 `alert.env` 抄到 `hub.env`，别让值再回到本机：`k="$(sed -n 's/^BERRY_ALERT_SERVERCHAN_SENDKEY=//p' /etc/berry/alert.env)"`，然后 `printf 'BERRY_SERVERCHAN_SENDKEY=%s\nBERRY_SERVERCHAN_DAILY_CAP=2\n' "$k" >> /etc/berry/hub.env`。

## 接入或更换主机告警通道

1. 改 `/etc/berry/alert.env`（变量见模板）。Telegram 要 `BERRY_ALERT_TELEGRAM_BOT_TOKEN` 和 `BERRY_ALERT_TELEGRAM_CHAT_ID` 都设才启用。
2. 通道本身没变过就别发真实测试（一条就是一天额度的五分之一）；要证明通道，发一条并看退出码：`/usr/local/sbin/berry-hub-alert --test`。0 = 至少一条通道收下了；1 = 没有一条发出去，原因在日志里：`journalctl -t berry-hub-alert -n 10 --no-pager`。
3. 让用户看手机确认收到。接口回 `code 0` 只说明 Server酱收下了，最后一步只有用户能证明。
4. 停机路径不用生产去试，但演练时**必须把通道也指向假接收端**——脚本每次都会读 `/etc/berry/alert.env`，不指过去就会把假的「不通」「恢复」推到用户微信，还占掉真实额度（2026-12-28 16:31 差一点就这样）。脚本把 env 文件的路径写死了，所以要演练的是改过的副本；状态、计数目录、日志标签也都指到临时目录，免得演练的数字混进真实的计数和日志：

   ```bash
   W=$(mktemp -d /tmp/alert-drill.XXXXXX); mkdir -p "$W/bin" "$W/counts"; touch "$W/accept"
   python3 - "$W" 18999 <<'PY' & SINK=$!   # 假接收端：$W/accept 在就收下，不在就回「额度用完」（也是 HTTP 200）
   import http.server, json, os, sys
   class H(http.server.BaseHTTPRequestHandler):
       def do_POST(self):
           self.rfile.read(int(self.headers.get('content-length') or 0))
           raw = json.dumps({"code": 0} if os.path.exists(sys.argv[1] + '/accept') else {"code": 40001, "message": "超过当天的发送次数限制"}).encode()
           self.send_response(200); self.send_header('content-length', str(len(raw))); self.end_headers(); self.wfile.write(raw)
       def log_message(self, *a): pass
   http.server.HTTPServer(('127.0.0.1', int(sys.argv[2])), H).serve_forever()
   PY
   sed -e "s#^ENV_FILE=/etc/berry/alert.env#ENV_FILE=$W/alert.env#" -e 's/logger -t berry-hub-alert /logger -t berry-hub-alert-drill /' /usr/local/sbin/berry-hub-alert > "$W/bin/alert"
   printf 'BERRY_ALERT_SERVERCHAN_SENDKEY=FAKEKEYNOTREAL\nBERRY_ALERT_SERVERCHAN_API_BASE=http://127.0.0.1:18999\n' > "$W/alert.env"
   export BERRY_HUB_PUBLIC_URL=http://127.0.0.1:1 BERRY_ALERT_STATE=$W/state BERRY_ALERT_COUNT_DIR=$W/counts BERRY_ALERT_AFTER_SECS=0
   run() { touch "$W/state.cool.disk" "$W/state.cool.backup"; bash "$W/bin/alert"; }   # 先碰一下磁盘、备份两条的冷却文件，演练里只看停机这一条
   run; run        # 第一次开始计时，第二次推送：输出「Server酱收下了（今天这台主机发出 1 条…）」「alert pushed」，$W/counts 里是 1
   rm -f "$W/state" "$W/accept"; run; run   # 换一次停机，接收端拒收：「Server酱推送没发出去」「alert NOT pushed」，计数还是 1
   kill "$SINK"; rm -rf "$W"
   ```

## 接入或更换中枢事件通知

1. 往 `/etc/berry/hub.env` 加变量。Server酱一定同时设 `BERRY_SERVERCHAN_DAILY_CAP`，额度要给主机告警留够。
2. 中枢只在启动时读环境，所以要重新部署：`bash rust/deploy/scripts/deploy-hub.sh`（唯一入口，带迁移预检、门禁、冒烟和回滚）。不要手工 `install` 中枢二进制。
3. 验证：
   - 中枢起来了：`curl -s https://berry.ucyy.cn/health`，`dbOk` 为 true、`build` 是刚部署的那个。
   - 先读 `GET /api/v1/notify/status`：通道配没配、今天发了几条、上次结果（见上）。
   - 中枢日志里没有 `serverchan refused the push`、`serverchan gets nothing more today`：读日志时脱敏过滤必须是管道的第一级（日志里有在用的令牌）：`journalctl -u berry-rust-hub --since -15m | sed -E 's/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/<jwt>/g; s/(token=)[A-Za-z0-9._-]+/\1<redacted>/g; s/(BERRY_[A-Z_]*(KEY|SECRET|PASSWORD|TOKEN)=).*/\1<redacted>/g' | grep -E 'serverchan|telegram|webhook|notification'`。发出去了的凭证是 `serverchan took the push` 这一行（以前发出去了不留痕，所以「通道到底通没通」查不出来）。
   - 只改 `hub.env`、不换二进制时也要重启才生效（中枢只在启动时读环境）：经跳板 `systemctl restart berry-rust-hub`。和换装一样会打断正在进行的模型调用，挑没有回合在跑的时候。
   - 线格式对不对，用中枢实际发的那种请求体直接打一次接口（占一条真实额度，线格式没变就不必重做；在主机上读密钥，不回显）：`k="$(sed -n 's/^BERRY_SERVERCHAN_SENDKEY=//p' /etc/berry/hub.env)"; curl -sS --max-time 10 -X POST "https://sctapi.ftqq.com/${k}.send" -H 'content-type: application/json' -d '{"title":"[permission.requested] 测试","desp":"中枢通知通道测试"}' | python3 -c 'import json,sys; d=json.load(sys.stdin); print("code", d.get("code"), d.get("message"))'`
   - 真实事件（一次权限请求）只有会话能触发；上面的都过了，就告诉用户「下一次审批请求会推到微信，请留意」。

## 改了脚本或代码

- 只改 `hub-alert.sh`：提交后用 `hub_tar_to` 把 tip 的 `rust/deploy/scripts/` 和 `rust/deploy/systemd/self-heal/` 传到主机临时目录下**并排的两级**（`<X>/scripts/` 和 `<X>/systemd/self-heal/`——安装脚本从 `scripts/host/` 往上两级找 `systemd/self-heal`，传成平级的两个目录它一开头就退，什么也不装），跑 `bash <X>/scripts/host/install-self-heal.sh`（幂等，会重装全部护栏脚本和定时器，不重启中枢）。装完核对 `sha256sum /usr/local/sbin/berry-hub-alert` 和仓库里的一致，再按上面第 4 步用假接收端演练。**不要 `--test`**——那是真实推送，一条就是一天额度的五分之一。
- 改中枢：走 `deploy-hub.sh`。提交前的规矩和别的改动一样：独立工作树、从 tip 起、`bash rust/scripts/check.sh`。
- 中枢自己起的告警（runner 离线、prompt 下发没人取、回合起止不成对、事件落库滞后、5xx；`rust/crates/berry-hub/src/alerts.rs`）走 Web Push 和中枢的 webhook / Telegram，**不走 Server酱**——那 5 条是停机告警的。每类有自己的冷却（30 分钟，5xx 15 分钟，离线一次离线只报一次）。
- 改完登记：`rust/deploy/README.md`、对应的 `*.example` 模板、`~/code/test/文档/运维状态/Berry-Rust切流记录-2026-12-27.md`（只编辑，不提交那个仓库）、以及你自己的记忆文件（只记「哪个文件放着密钥」，不记值）。

## 密钥卫生

- 仓库是公开的。密钥进了提交，从文件里删掉没用——只能去服务商那边作废重发，新的只装到主机上。
- `rust/scripts/check-secrets.sh` 是机械防线：`check.sh` 第一步查全部已跟踪文件，`.githooks/pre-commit` 在提交前查暂存区。钩子要在每个 clone 里开一次：`git config core.hooksPath .githooks`。
- 守卫报了位置，别用 `cat` 去看那一行是什么——你已经知道那是密钥了。看它是不是真的进了历史：`git log --oneline -S'<变量名>' -- <文件>`。
- 用户在聊天里贴过密钥，不代表可以写进任何文件。记忆里只写「Server酱 SendKey 在 `/etc/berry/alert.env` 和 `/etc/berry/hub.env`」。

## Telegram

两处代码都有 Telegram 通道：中枢 `BERRY_TELEGRAM_BOT_TOKEN` / `BERRY_TELEGRAM_CHAT_ID` / `BERRY_TELEGRAM_API_BASE`，主机 `BERRY_ALERT_TELEGRAM_*`。`api.telegram.org` 从中枢主机直连不通（大陆）。两台 runner 所在的机器（2026-12-28 晚各开一个临时会话跑同一条 curl 量的）：**主机 A（主节点）到得了**（302，证书有效，0.58 s，走该主机本地 TUN 代理）；**主机 B（远端节点）到不了**（0.3 秒回一张验不过的证书链 `unable to get local issuer certificate`，TLS 握手完不成；同一台主机 Google、FCM 都通）。所以 Telegram 事件通知依赖主机 A 在线。

**中枢事件通知（权限请求、提问、失败回合）接 Telegram**——不需要代理，也不需要 API_BASE：

1. 往 `/etc/berry/hub.env` 加两项（先留副本：`cp -p /etc/berry/hub.env /root/berry-stage/<日期>/hub.env.pre-telegram`），密钥经标准输入送过去，见上面「把密钥放到主机上」：
   ```
   BERRY_TELEGRAM_BOT_TOKEN=<bot token>
   BERRY_TELEGRAM_CHAT_ID=<chat id>
   ```
2. 重启中枢让它读到（`deploy-hub.sh` 换新构建，或只改环境时 `systemctl restart berry-rust-hub`）。
3. 中枢自己发不出去（连接被拒或超时）时，把同一个请求交给在线 runner 代发（`default` namespace 的机器优先），**逐台试到成功为止**；一台都发不出去时（都不在线，或只有主机 B 在线）日志里是 `the hub cannot reach the Bot API, and no online machine could make the call for it`。所以主机 A 在线 Telegram 就通；只有主机 B 在线时不通。机器发不出去的原因不记日志（地址里带着 bot token）。
4. 验证：等下一次真实的权限请求或失败回合，中枢日志（脱敏见上）里应有 `telegram took the message`（`via=machine` 表示是机器代发的）；`telegram refused the message` 后面是 Bot API 的原话（`status 401: Unauthorized` = token 不对，`chat not found` = chat id 不对）。最后一步只有用户能证明：让用户看手机。Telegram 没有每日条数限制，一条测试不占任何额度。
5. 登记文档和记忆。

**主机停机告警不走这条**：告警必须在中枢不在的时候也发得出去，而主机直连不到 Telegram。停机告警继续用 Server酱（大陆直连可达）；要 Telegram 上的停机告警，得给主机找一个通的 Bot API 入口填 `BERRY_ALERT_TELEGRAM_API_BASE`（架构上不在主机挂代理了事，这个入口地址要登记进 `rust/deploy/README.md`）。

**Server酱 额度怎么分**（中枢事件通知和主机告警共用一把 SendKey 的 5 条）是 owner 的事：只给停机告警用就把 `/etc/berry/hub.env` 里的 `BERRY_SERVERCHAN_SENDKEY` 注释掉（事件走 Web Push 和 Telegram）；要中枢也用就设 `BERRY_SERVERCHAN_DAILY_CAP` 并给告警留够（生产 2026-12-28 起是 2）。
