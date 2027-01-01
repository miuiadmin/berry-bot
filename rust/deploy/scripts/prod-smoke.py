#!/usr/bin/env python3
"""prod-smoke.py — 生产冒烟：在一台真机器上跑一轮真 agent（中文 + 一次工具调用）。

`hub-smoke.py` 不调用模型（网关慢或不可达不该把一次好的换装回滚掉）；这个脚本
是换完中枢 / runner 之后、像用户那样走一遍：建一个临时会话（默认在「主机 A」的
claude），发一条中文 prompt，要求用 Read 工具读一个文件并用中文回答；等
turn.ended completed，并确认事件里出现了 tool.started 和 message.settled。
跑完归档并删除临时会话。

用法：BERRY_CLIENT_TOKEN=... python3 rust/deploy/scripts/prod-smoke.py [选项]
（token 也可从 --token-file 读，文件里第一行非空行就是 token）
选项：
  --base <url>      默认 https://berry.ucyy.cn（或 BERRY_HUB_PUBLIC_URL）
  --machine <id>    默认「主机 A」9713add0-7d5f-40cd-bf84-29583121c5d0
  --cwd <dir>       默认 /Users/murongcheng
  --agent <name>    默认 claude
  --timeout <秒>    默认 180
  --token <token>   默认读环境变量 BERRY_CLIENT_TOKEN
  --token-file <f>  token 文件
  --prompt <文本>   覆盖默认提示词
退出码：0 通过；1 有一步不过（打印是哪一步和回包）；2 用法/配置错。
"""
import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.request

DEFAULT_MACHINE = "9713add0-7d5f-40cd-bf84-29583121c5d0"  # 主机 A
DEFAULT_PROMPT = "请用 Read 工具读取 /etc/hostname（不存在就读 /etc/os-release），然后用中文一句话告诉我里面的内容。"


class Caller:
    def __init__(self, base, token, timeout=30):
        self.base = base.rstrip("/")
        self.token = token
        self.timeout = timeout

    def call(self, method, path, body=None, timeout=None):
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(
            self.base + path,
            data=data,
            method=method,
            headers={
                "Authorization": "Bearer " + self.token,
                "content-type": "application/json",
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout or self.timeout) as r:
                status, raw = r.status, r.read().decode(errors="replace")
        except urllib.error.HTTPError as e:
            status, raw = e.code, e.read()[:400].decode(errors="replace")
        except Exception as e:
            return 0, "%s: %s" % (type(e).__name__, e)
        try:
            return status, json.loads(raw) if raw[:1] in ("{", "[") else raw
        except ValueError:
            return status, raw


def main():
    ap = argparse.ArgumentParser(description="生产真 agent 冒烟（中文 + 工具调用）")
    ap.add_argument("--base", default=os.environ.get("BERRY_HUB_PUBLIC_URL", "https://berry.ucyy.cn"))
    ap.add_argument("--machine", default=DEFAULT_MACHINE)
    ap.add_argument("--cwd", default="/Users/murongcheng")
    ap.add_argument("--agent", default="claude")
    ap.add_argument("--timeout", type=int, default=180)
    ap.add_argument("--token", default=os.environ.get("BERRY_CLIENT_TOKEN", ""))
    ap.add_argument("--token-file", default="")
    ap.add_argument("--prompt", default=DEFAULT_PROMPT)
    a = ap.parse_args()

    token = a.token.strip()
    if not token and a.token_file:
        with open(a.token_file) as f:
            token = f.readline().strip()
    if not token:
        print("✗ 没有 token：设 BERRY_CLIENT_TOKEN、--token 或 --token-file", file=sys.stderr)
        return 2

    c = Caller(a.base, token)
    print("== 生产真 agent 冒烟：%s  机器 %s  agent %s" % (a.base, a.machine, a.agent))

    status, health = c.call("GET", "/health")
    if status != 200 or not isinstance(health, dict) or health.get("status") != "ok":
        print("✗ /health 不对：%s %s" % (status, health))
        return 1
    print("  ✓ /health ok（build %s）" % health.get("build", "?"))

    # A temporary session on the machine, tagged so it is easy to spot.
    status, made = c.call(
        "POST",
        "/api/v1/sessions",
        {"machineId": a.machine, "agent": a.agent, "cwd": a.cwd, "tag": "prod-smoke"},
    )
    if status not in (200, 201) or not isinstance(made, dict) or "session" not in made:
        print("✗ 建临时会话失败：%s %s" % (status, made))
        return 1
    sid = made["session"]["id"]
    print("  ✓ 临时会话 %s" % sid)
    stamp = int(time.time() * 1000)

    ok = False
    try:
        status, resp = c.call(
            "POST",
            "/api/v1/sessions/%s/prompt" % sid,
            {
                "prompt": a.prompt,
                "clientMessageId": "prod-smoke-%d" % stamp,
                "commandId": "prod-smoke-%d" % stamp,
            },
        )
        if status != 202:
            print("✗ 发 prompt 失败：%s %s" % (status, resp))
            return 1
        print("  ✓ prompt 已接受（%s）" % (resp.get("state") if isinstance(resp, dict) else resp))

        deadline = time.time() + a.timeout
        after = None
        started_at = time.time()
        saw_tool = False
        settled_text = None
        outcome = None
        turn_id = None
        while time.time() < deadline and outcome is None:
            path = "/api/v1/sessions/%s/events?limit=500" % sid
            if after:
                path += "&after=%s" % after
            status, page = c.call("GET", path, timeout=20)
            if status != 200 or not isinstance(page, dict):
                print("✗ 读事件失败：%s %s" % (status, page))
                return 1
            if page.get("kind") != "events":
                print("✗ 事件游标失效：%s" % page.get("reason"))
                return 1
            for ev in page.get("events") or []:
                payload = ev.get("payload") or {}
                ty = payload.get("type", "")
                if ty == "turn.started":
                    turn_id = ev.get("turnId")
                elif ty == "tool.started":
                    saw_tool = True
                elif ty == "message.settled":
                    settled_text = payload.get("finalText", "")
                elif ty == "permission.requested":
                    print("  ⚠ agent 请求了权限：%s" % payload.get("request", {}).get("title"))
                elif ty == "turn.ended":
                    outcome = payload.get("outcome")
                    print("  · turn.ended：outcome=%s" % outcome)
            cursor = page.get("nextCursor") or {}
            if cursor.get("epoch") is not None and cursor.get("seq") is not None:
                after = "%s:%s" % (cursor["epoch"], cursor["seq"])
            if outcome is None:
                time.sleep(1.0)
        took = time.time() - started_at
        if outcome is None:
            print("✗ %d 秒内没有 turn.ended（最后一条 after=%s）" % (a.timeout, after))
            c.call("POST", "/api/v1/sessions/%s/cancel" % sid, {"reason": "prod-smoke timeout"})
            return 1
        if outcome != "completed":
            print("✗ 回合没有 completed：%s（turn %s）" % (outcome, turn_id))
            return 1
        if not saw_tool:
            print("✗ 事件里没有 tool.started：agent 没有调用工具（回答：%r）" % (settled_text or ""))
            return 1
        if not settled_text:
            print("✗ 没有 message.settled 文本")
            return 1
        print("  ✓ 回合完成，用时 %.1fs，turn %s，有工具调用" % (took, turn_id))
        print("  ✓ 回答：%s" % settled_text.strip().replace("\n", " ")[:160])
        ok = True
    finally:
        # Archive then delete the temporary session (best effort).
        c.call("PATCH", "/api/v1/sessions/%s" % sid, {"status": "archived"})
        status, _ = c.call("DELETE", "/api/v1/sessions/%s" % sid)
        if status == 204 or status == 200:
            print("  ✓ 临时会话已归档并删除")
        else:
            print("  ⚠ 临时会话没删掉（%s）——请手工归档删除 %s" % (status, sid))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())