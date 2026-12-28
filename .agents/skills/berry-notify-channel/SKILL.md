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
| 推什么 | `/health` 两分钟不通、恢复、根分区不足 5 GB、备份超过 30 小时 | 权限请求、提问，回合失败（`BERRY_NOTIFY_TURN_END`） |
| 密钥放哪 | `/etc/berry/alert.env`（模板 `rust/deploy/env/alert.env.example`） | `/etc/berry/hub.env`（模板 `rust/deploy/env/hub.env.example`） |
| 多久一次 | 极少——但它必须在 | 随会话数走，可能一天几十条 |
| 改完怎么生效 | 立即，下一次 timer | 中枢重启后读 `hub.env` |

两处都认三种通道：Server酱 Turbo（推到微信）、Telegram Bot API、任何接收 `POST {"text"}` 的 webhook。设了几条就各发一份。

## 先记住这几件事（都是 2026-12-28 在线上量出来的）

- **Server酱免费档每天 5 条，按 SendKey 计，而且这个账号没有试用期**（网站写着新账号送 7 天试用，实际 2026-12-28 当天 17:42 就被拒：`[AUTH]超过当天的发送次数限制[5]`）。中枢和主机告警用的是同一个 SendKey，共用这 5 条。
- **一条真实推送就是一天额度的五分之一。** 那天四条测试就把额度用光：中枢的三次推送被拒，停机告警到零点前都发不出去。所以脚本逻辑只在假接收端上验；真实推送只用来证明通道本身，一次就够。额度唯一的信号是 `code 40001` 那条拒收，北京时间零点重置。
- **因此中枢那边必须设每日上限**（`BERRY_SERVERCHAN_DAILY_CAP`，按北京时间零点重置）。生产上是 2：一次故障的「不通 + 恢复」要 2 条，再给磁盘、备份那两条各留 1 条的余量。用户买了付费档再往上调。
- **Server酱和 Telegram 拒收时也回 HTTP 200**，结果在 JSON 里（Server酱看 `code` 是否为 0，Telegram 看 `ok`）。只看 curl 的退出码会把「被拒收」当成「发出去了」。两处代码都已按 JSON 判定，并且被拒收的推送不占额度。
- **中枢主机直连不到 `api.telegram.org`**（大陆，8 秒超时）；`sctapi.ftqq.com` 四分之一秒就回。Telegram 的现状和适配路径见最后一节。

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
4. 停机路径不用生产去试，但演练时**必须把通道也指向假接收端**——脚本每次都会读 `/etc/berry/alert.env`，不指过去就会把假的「不通」「恢复」推到用户微信，还占掉真实额度（2026-12-28 16:31 差一点就这样）。做法：起一个回 `{"code":0}` 的本地 HTTP 服务，然后
   `BERRY_ALERT_SERVERCHAN_API_BASE=http://127.0.0.1:<端口> BERRY_HUB_PUBLIC_URL=http://127.0.0.1:1 BERRY_ALERT_STATE=/tmp/alert-test BERRY_ALERT_AFTER_SECS=0 /usr/local/sbin/berry-hub-alert` 连跑两次（第一次开始计时，第二次推送），再不带 `BERRY_HUB_PUBLIC_URL` 跑一次让它推「恢复」，最后删掉 `/tmp/alert-test*`。`alert.env` 里如果配了 webhook，演练时再用 `BERRY_ALERT_WEBHOOK_URL=http://127.0.0.1:<端口>` 盖掉。

## 接入或更换中枢事件通知

1. 往 `/etc/berry/hub.env` 加变量。Server酱一定同时设 `BERRY_SERVERCHAN_DAILY_CAP`，额度要给主机告警留够。
2. 中枢只在启动时读环境，所以要重新部署：`bash rust/deploy/scripts/deploy-hub.sh`（唯一入口，带迁移预检、门禁、冒烟和回滚）。不要手工 `install` 中枢二进制。
3. 验证：
   - 中枢起来了：`curl -s https://berry.ucyy.cn/health`，`dbOk` 为 true、`build` 是刚部署的那个。
   - 中枢日志里没有 `serverchan refused the push`、`serverchan daily cap reached`：读日志时脱敏过滤必须是管道的第一级（日志里有在用的令牌）：`journalctl -u berry-rust-hub --since -15m | sed -E 's/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/<jwt>/g; s/(token=)[A-Za-z0-9._-]+/\1<redacted>/g; s/(BERRY_[A-Z_]*(KEY|SECRET|PASSWORD|TOKEN)=).*/\1<redacted>/g' | grep -E 'serverchan|notification'`
   - 线格式对不对，用中枢实际发的那种请求体直接打一次接口（占一条真实额度，线格式没变就不必重做；在主机上读密钥，不回显）：`k="$(sed -n 's/^BERRY_SERVERCHAN_SENDKEY=//p' /etc/berry/hub.env)"; curl -sS --max-time 10 -X POST "https://sctapi.ftqq.com/${k}.send" -H 'content-type: application/json' -d '{"title":"[permission.requested] 测试","desp":"中枢通知通道测试"}' | python3 -c 'import json,sys; d=json.load(sys.stdin); print("code", d.get("code"), d.get("message"))'`
   - 真实事件（一次权限请求）只有会话能触发；上面的都过了，就告诉用户「下一次审批请求会推到微信，请留意」。

## 改了脚本或代码

- 只改 `hub-alert.sh`：提交后把 `rust/deploy/scripts/host/` 和 `rust/deploy/systemd/self-heal/` 传到主机的一个临时目录，跑 `bash host/install-self-heal.sh`（幂等，会重装全部护栏脚本和定时器），再 `--test`。
- 改中枢：走 `deploy-hub.sh`。提交前的规矩和别的改动一样：独立工作树、从 tip 起、`bash rust/scripts/check.sh`。
- 改完登记：`rust/deploy/README.md`、对应的 `*.example` 模板、`~/code/test/文档/运维状态/Berry-Rust切流记录-2026-12-27.md`（只编辑，不提交那个仓库）、以及你自己的记忆文件（只记「哪个文件放着密钥」，不记值）。

## 密钥卫生

- 仓库是公开的。密钥进了提交，从文件里删掉没用——只能去服务商那边作废重发，新的只装到主机上。
- `rust/scripts/check-secrets.sh` 是机械防线：`check.sh` 第一步查全部已跟踪文件，`.githooks/pre-commit` 在提交前查暂存区。钩子要在每个 clone 里开一次：`git config core.hooksPath .githooks`。
- 守卫报了位置，别用 `cat` 去看那一行是什么——你已经知道那是密钥了。看它是不是真的进了历史：`git log --oneline -S'<变量名>' -- <文件>`。
- 用户在聊天里贴过密钥，不代表可以写进任何文件。记忆里只写「Server酱 SendKey 在 `/etc/berry/alert.env` 和 `/etc/berry/hub.env`」。

## Telegram（待适配）

两处代码都已经有 Telegram 通道（中枢 `BERRY_TELEGRAM_BOT_TOKEN` / `BERRY_TELEGRAM_CHAT_ID` / `BERRY_TELEGRAM_API_BASE`，主机 `BERRY_ALERT_TELEGRAM_*`），只是从主机发不出去：`api.telegram.org` 在中枢主机上不通。所以现在设了也只会每次多一行「没发出去」。

用户要接 Telegram 时，按架构做，不要在主机上挂代理了事：

1. 先确认有没有能到 Telegram 的出口。公司网络的 runner 能到 Google 的 FCM（Web Push 就是从那里转发的，中枢 `69c15592`），大概率也能到 Telegram——在一台 runner 机器上 `curl -sS -m 8 https://api.telegram.org` 量一下。
2. 通的话，给中枢加一条 hub→runner 命令，把 Telegram 发送交给一台在线 runner 代发，和 Web Push 同一套做法；主机告警也改走中枢的一个内部端点，而不是自己连外网。
3. 没有这样的出口，就找一个通的 Bot API 入口填 `*_TELEGRAM_API_BASE`（两处都留了这个口），并把这个入口的地址登记进 README——它不是密钥，但它是事实。
4. 做完照旧：本机假接收端验证、部署、让用户看手机、登记文档。
