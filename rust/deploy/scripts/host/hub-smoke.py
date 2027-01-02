#!/usr/bin/env python3
"""hub-smoke.py — 换装门禁的第二半：中枢不只是起来了，还能用。

不调用模型（模型网关慢或不可达，不该把一次好的换装回滚掉），只走中枢自己的 REST、WebSocket 和数据库：
  1. /health：status ok 且 dbOk；
  2. /api/v1/machines：至少一台机器在 --wait-online 秒内回到 online（一台都没有不算失败，只是警告）；
  3. WebSocket /ws/v1/client 能用令牌握手（101）；
  4. /api/v1/sessions 列表能读；
  5. 在 --machine（默认「主机 A」）上建一个临时会话 → 改标题 → 读回 → 归档 → 删除 → 读不到。
     这一条走的是中枢的写路径、数据库和 runner 的会话命令；2026-12-28 早上「换完中枢，会话创建坏了」就是这一类。
令牌从环境变量 BERRY_CLIENT_TOKEN 读（hub-swap.sh 从 /etc/berry/hub.env 取），从不打印。

用法：hub-smoke.py [--base http://127.0.0.1:8787] [--machine <id>] [--cwd <dir>] [--wait-online 30] [--skip-session]
退出码：0 通过；1 有一步不过（输出里写了是哪一步、回了什么）；2 通过但有警告。
"""
import argparse
import json
import os
import socket
import sys
import time
import urllib.error
import urllib.request

TITLE = "部署门禁冒烟（可删）"


class Smoke:
    def __init__(self, base, token, timeout=20):
        self.base, self.token, self.timeout = base.rstrip("/"), token, timeout
        self.failed, self.warned = False, False

    def call(self, method, path, body=None):
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(self.base + path, data=data, method=method,
                                     headers={"Authorization": "Bearer " + self.token, "content-type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as r:
                status, raw = r.status, r.read().decode(errors="replace")
        except urllib.error.HTTPError as e:
            status, raw = e.code, e.read()[:300].decode(errors="replace")
        except Exception as e:  # 连接被拒、超时
            return 0, "%s: %s" % (type(e).__name__, e)
        try:
            return status, (json.loads(raw) if raw[:1] in ("{", "[") else raw)
        except ValueError:
            return status, raw

    def ok(self, what):
        print("  ✓ " + what)

    def fail(self, what, status, body):
        self.failed = True
        text = json.dumps(body, ensure_ascii=False)[:240] if not isinstance(body, str) else body[:240]
        print("  ✗ %s：回 %s %s" % (what, status or "无响应", text))

    def warn(self, what):
        self.warned = True
        print("  ⚠ " + what)

    def expect(self, statuses, path, what=None, method="GET", body=None):
        status, got = self.call(method, path, body)
        what = what or (method + " " + path)
        if status not in statuses:
            self.fail(what, status, got)
            return None
        return got


def main():
    ap = argparse.ArgumentParser(description="换装门禁的 API 冒烟（不调用模型）")
    ap.add_argument("--base", default="http://127.0.0.1:8787")
    ap.add_argument("--machine", default="9713add0-7d5f-40cd-bf84-29583121c5d0", help="临时会话建在哪台机器上（默认「主机 A」）")
    ap.add_argument("--cwd", default="/Users/murongcheng", help="临时会话的工作目录（那台机器上存在的）")
    ap.add_argument("--agent", default="claude")
    ap.add_argument("--wait-online", type=int, default=30)
    ap.add_argument("--skip-session", action="store_true", help="不建临时会话")
    a = ap.parse_args()
    token = os.environ.get("BERRY_CLIENT_TOKEN", "")
    if not token:
        print("  ✗ 环境里没有 BERRY_CLIENT_TOKEN")
        return 1
    s = Smoke(a.base, token)

    health = s.expect((200,), "/health")
    if health is not None:
        if isinstance(health, dict) and health.get("status") == "ok" and health.get("dbOk") is True:
            s.ok("/health ok，数据库连得上")
        else:
            s.fail("/health 的内容", 200, health)

    machines, online, deadline = [], [], time.time() + a.wait_online
    while True:
        got = s.expect((200,), "/api/v1/machines")
        if got is None:
            break
        machines = got.get("machines") if isinstance(got, dict) else []
        if machines is None:
            s.fail("/api/v1/machines 的内容", 200, got)
            break
        online = [m for m in machines if m.get("onlineState") == "online"]
        if online or time.time() >= deadline:
            break
        time.sleep(2)
    if machines:
        names = "、".join("%s(%s)" % (m.get("name"), m.get("onlineState")) for m in machines)
        if online:
            s.ok("机器在线 %d/%d：%s" % (len(online), len(machines), names))
        else:
            s.warn("等了 %ds 没有一台机器在线：%s" % (a.wait_online, names))

    # WebSocket：自己发一次握手，只看状态行
    host, port = "127.0.0.1", 80
    hp = a.base.split("//", 1)[-1].split("/", 1)[0]
    host, _, p = hp.partition(":")
    port = int(p) if p else (443 if a.base.startswith("https") else 80)
    try:
        sock = socket.create_connection((host, port), timeout=10)
        sock.sendall(("GET /ws/v1/client HTTP/1.1\r\nHost: %s\r\nAuthorization: Bearer %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                      "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n" % (hp, token)).encode())
        line = sock.recv(200).decode(errors="replace").split("\r\n")[0]
        sock.close()
        if " 101 " in line:
            s.ok("WebSocket /ws/v1/client 握手 101")
        else:
            # 令牌不进日志
            s.fail("WebSocket /ws/v1/client 握手", line.split(" ")[1] if " " in line else "?", line.split(" ", 2)[-1][:120])
    except Exception as e:
        s.fail("WebSocket /ws/v1/client 握手", 0, "%s: %s" % (type(e).__name__, e))

    listing = s.expect((200,), "/api/v1/sessions?limit=1")
    if listing is not None:
        sessions = listing.get("sessions") if isinstance(listing, dict) else None
        if sessions is None:
            s.fail("/api/v1/sessions 的内容", 200, listing)
        else:
            s.ok("会话列表可读（%d 条）" % len(sessions))

    if a.skip_session:
        print("  （按 --skip-session 没有建临时会话）")
    elif not online:
        s.warn("没有在线的机器，没有建临时会话")
    elif not any(m.get("id") == a.machine for m in online):
        s.warn("「%s」不在线，没有建临时会话" % a.machine[:8])
    else:
        sid = None
        try:
            made = s.expect((200, 201), "/api/v1/sessions", "建临时会话", "POST",
                            {"machineId": a.machine, "agent": a.agent, "cwd": a.cwd})
            if made is not None:
                sess = made.get("session") if isinstance(made, dict) and "session" in made else made
                sid = sess.get("id") if isinstance(sess, dict) else None
                if not sid:
                    s.fail("POST /api/v1/sessions 的内容（没有 session.id）", 200, made)
                else:
                    s.ok("建临时会话 %s…" % sid[:8])
                    if s.expect((200,), "/api/v1/sessions/%s" % sid, "改临时会话的标题", "PATCH", {"title": TITLE}) is not None:
                        back = s.expect((200,), "/api/v1/sessions/%s" % sid, "读临时会话")
                        if back is not None:
                            got_title = (back.get("session") or {}).get("title") if isinstance(back, dict) else None
                            if got_title == TITLE:
                                s.ok("改标题后读得回来")
                            else:
                                s.fail("改标题后读回", 200, back)
        finally:
            if sid:
                # 不论前面成败，临时会话都要收掉
                s.call("PATCH", "/api/v1/sessions/%s" % sid, {"status": "archived"})
                status, _ = s.call("DELETE", "/api/v1/sessions/%s" % sid)
                if status in (200, 204):
                    gone = s.call("GET", "/api/v1/sessions/%s" % sid)[0]
                    if gone == 404:
                        s.ok("临时会话已归档、删除，读不到了")
                    else:
                        s.fail("删除后的 GET（应为 404）", gone, "")
                else:
                    s.fail("DELETE 临时会话", status, "")

    if s.failed:
        print("API 冒烟不过")
        return 1
    return 2 if s.warned else 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(1)
