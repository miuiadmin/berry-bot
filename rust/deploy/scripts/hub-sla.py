#!/usr/bin/env python3
"""Berry 2.0 Hub SLA one-command audit (Wave 6 / A6).

Companion to `web-ux.py`: queries a live Berry Hub over HTTP (+ optional local
MySQL on the hub host) and checks the Berry 2.0 SLA budgets:
  1. `/health` status == ok & dbOk == true
  2. Online machines & runner build alignment
  3. Light `/snapshot?light=1` payload size < 50 KB
  4. Notification channel health (`/api/v1/notify/status`)
  5. Live ingestion lag (`origin='live'`) vs replay lag (`origin='replay'`)
     when `--mysql-cmd` is provided.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import urllib.request


def get_json(url: str, token: str | None = None) -> tuple[dict, int]:
    req = urllib.request.Request(url)
    if token:
        req.add_header("Authorization", f"Bearer {token}")
    with urllib.request.urlopen(req, timeout=15) as resp:
        raw = resp.read()
        return json.loads(raw.decode("utf-8")), len(raw)


def main() -> int:
    ap = argparse.ArgumentParser(description="Berry 2.0 Hub SLA check")
    ap.add_argument("--hub", default="http://127.0.0.1:8787", help="Hub base URL")
    ap.add_argument(
        "--token",
        default="",
        help="Client bearer token (defaults to BERRY_CLIENT_TOKEN env var to avoid argv exposure)",
    )
    ap.add_argument("--max-light-snapshot-kb", type=int, default=50)
    ap.add_argument("--max-live-avg-lag-ms", type=int, default=2000)
    ap.add_argument("--max-live-max-lag-ms", type=int, default=5000)
    ap.add_argument("--mysql-cmd", default="", help="Optional mysql CLI command for lag queries")
    ap.add_argument(
        "--check-mysql-lag",
        action="store_true",
        help="Query MySQL lag using BERRY_HUB_MYSQL_URL env var (password passed via MYSQL_PWD, never argv)",
    )
    args = ap.parse_args()

    token = args.token or os.environ.get("BERRY_CLIENT_TOKEN", "").strip()
    hub = args.hub.rstrip("/")
    failures: list[str] = []

    health, _ = get_json(f"{hub}/health")
    print(f"[health] status={health.get('status')} dbOk={health.get('dbOk')} build={health.get('build')}")
    if health.get("status") != "ok" or not health.get("dbOk"):
        failures.append("health check not ok")

    if token:
        machines, _ = get_json(f"{hub}/api/v1/machines", token)
        for m in machines.get("machines", []):
            caps = m.get("capabilities") or {}
            print(
                f"[machine] {m.get('name')} ({str(m.get('id',''))[:8]}) "
                f"state={m.get('onlineState')} build={caps.get('buildLabel')} "
                f"sha={str(caps.get('buildSha256',''))[:8]}"
            )
            if m.get("onlineState") != "online":
                failures.append(f"machine {m.get('name')} offline")

        notify, _ = get_json(f"{hub}/api/v1/notify/status", token)
        tg = notify.get("telegram") or {}
        sc = notify.get("serverChan") or {}
        wh = notify.get("webhook") or {}
        print(
            f"[notify] turnEnd={notify.get('turnEnd')} "
            f"telegram={{configured={tg.get('configured')}, taken={tg.get('taken', 0)}, refused={tg.get('refused', 0)}, failed={tg.get('failed', 0)}}} "
            f"serverChan={{configured={sc.get('configured')}, taken={sc.get('taken', 0)}, refused={sc.get('refused', 0)}, failed={sc.get('failed', 0)}, stoppedBy={sc.get('stoppedBy')}}} "
            f"webhook={{configured={wh.get('configured')}, taken={wh.get('taken', 0)}, refused={wh.get('refused', 0)}, failed={wh.get('failed', 0)}}}"
        )
        for name, sink in (("telegram", tg), ("serverChan", sc), ("webhook", wh)):
            if not sink.get("configured"):
                continue
            if int(sink.get("failed") or 0) > 0:
                failures.append(f"notify {name} failed={sink.get('failed')}")
            if int(sink.get("refused") or 0) > 0:
                failures.append(f"notify {name} refused={sink.get('refused')}")

        sessions, _ = get_json(f"{hub}/api/v1/sessions?limit=5", token)
        rows = sessions.get("sessions", [])
        if rows:
            sid = rows[0]["id"]
            _, light_bytes = get_json(f"{hub}/api/v1/sessions/{sid}/snapshot?light=1", token)
            light_kb = light_bytes / 1024.0
            print(f"[snapshot?light=1] session={sid[:8]} size={light_kb:.1f} KB (budget <= {args.max_light_snapshot_kb} KB)")
            if light_kb > args.max_light_snapshot_kb:
                failures.append(f"light snapshot {light_kb:.1f} KB > {args.max_light_snapshot_kb} KB")

    lag_sql = (
        "SELECT origin, COUNT(*) AS n, "
        "COALESCE(MAX(ingested_at - timestamp), 0) AS max_lag_ms, "
        "COALESCE(ROUND(AVG(ingested_at - timestamp)), 0) AS avg_lag_ms "
        "FROM session_events "
        "WHERE `timestamp` > (UNIX_TIMESTAMP() - 3600) * 1000 "
        "GROUP BY origin;"
    )
    lag_out = ""
    if args.mysql_cmd:
        lag_out = subprocess.check_output(f"{args.mysql_cmd} -e \"{lag_sql}\"", shell=True, text=True)
    elif args.check_mysql_lag:
        dsn = os.environ.get("BERRY_HUB_MYSQL_URL", "").strip()
        m = re.match(r"mysql://([^:]+):([^@]+)@([^:/]+)(?::(\d+))?/([^?]+)", dsn)
        if m:
            user, pwd, host, port, db = m.groups()
            mysql_bin = "/opt/mysql-berry/bin/mysql" if os.path.exists("/opt/mysql-berry/bin/mysql") else "mysql"
            env = dict(os.environ, MYSQL_PWD=pwd)
            lag_out = subprocess.check_output(
                [mysql_bin, "-h", host, "-P", port or "3306", "-u", user, db, "-e", lag_sql],
                env=env,
                text=True,
            )
        else:
            failures.append("check-mysql-lag requested but BERRY_HUB_MYSQL_URL is missing/invalid")

    if lag_out:
        print("[lag last 1h by origin]\n" + lag_out.strip())
        for line in lag_out.strip().splitlines()[1:]:
            parts = line.split("\t")
            if len(parts) >= 4 and parts[0] == "live":
                avg_lag = int(float(parts[3]))
                max_lag = int(float(parts[2]))
                if avg_lag > args.max_live_avg_lag_ms:
                    failures.append(
                        f"live avg ingest lag {avg_lag}ms > {args.max_live_avg_lag_ms}ms"
                    )
                if max_lag > args.max_live_max_lag_ms:
                    failures.append(
                        f"live max ingest lag {max_lag}ms > {args.max_live_max_lag_ms}ms"
                    )

    if failures:
        print("FAIL:", "; ".join(failures), file=sys.stderr)
        return 1
    print("OK: Berry 2.0 Hub SLA check passed")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
