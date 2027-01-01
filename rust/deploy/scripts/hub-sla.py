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


def get_text(url: str, token: str) -> str:
    req = urllib.request.Request(url)
    req.add_header("Authorization", f"Bearer {token}")
    with urllib.request.urlopen(req, timeout=15) as resp:
        return resp.read().decode("utf-8")


def parse_route_p95_buckets(metrics_text: str) -> dict[tuple[str, str, str], tuple[str, int]]:
    """Return (route, method, status_class) -> (p95 upper bucket string, count).

    Prometheus histograms are cumulative; p95 is the smallest bucket whose
    cumulative count covers 95% of observations (the bucket's upper bound is
    reported, not an interpolated value).
    """
    import re

    pattern = re.compile(
        r'^berry_hub_http_request_duration_seconds_bucket\{'
        r'route="([^"]*)",method="([^"]*)",status_class="([^"]*)",le="([^"]*)"\}\s+(\S+)$'
    )
    buckets: dict[tuple[str, str, str], dict[str, int]] = {}
    for line in metrics_text.splitlines():
        match = pattern.match(line.strip())
        if not match:
            continue
        route, method, status_class, le, raw_count = match.groups()
        try:
            count = int(float(raw_count))
        except ValueError:
            continue
        buckets.setdefault((route, method, status_class), {})[le] = count
    out = {}
    for key, by_le in buckets.items():
        total = by_le.get("+Inf", 0)
        if total <= 0:
            continue
        target = 0.95 * total
        ordered = []
        for le, count in by_le.items():
            if le == "+Inf":
                ordered.append((float("inf"), "+Inf", count))
            else:
                try:
                    ordered.append((float(le), le, count))
                except ValueError:
                    continue
        ordered.sort()
        p95 = next((le for _, le, count in ordered if count >= target), "+Inf")
        out[key] = (p95, total)
    return out

REQUIRED_METRIC_FAMILIES = (
    "berry_hub_build_info",
    "berry_hub_runners_connected",
    "berry_hub_http_request_duration_seconds_bucket",
    "berry_hub_http_window_requests",
    "berry_hub_db_pool_connections",
    "berry_hub_read_pool_connections",
    "berry_hub_notice_outbox_pending",
)


def parse_bucket_p95(metrics_text: str, family: str) -> tuple[str, int] | None:
    """p95 upper bucket of a label-less histogram family, if observed."""
    pattern = re.compile(
        r"^" + re.escape(family) + r'_bucket\{le="([^"]*)"\}\s+(\S+)$'
    )
    by_le: dict[str, int] = {}
    for line in metrics_text.splitlines():
        match = pattern.match(line.strip())
        if not match:
            continue
        le, raw_count = match.groups()
        try:
            by_le[le] = int(float(raw_count))
        except ValueError:
            continue
    total = by_le.get("+Inf", 0)
    if total <= 0:
        return None
    target = 0.95 * total
    ordered = []
    for le, count in by_le.items():
        if le == "+Inf":
            ordered.append((float("inf"), "+Inf", count))
        else:
            try:
                ordered.append((float(le), le, count))
            except ValueError:
                continue
    ordered.sort()
    p95 = next((le for _, le, count in ordered if count >= target), "+Inf")
    return p95, total


def evaluate_metrics(
    metrics_text: str,
    health_build: str | None,
    max_timeline_p95_ms: int,
    max_snapshot_p95_ms: int,
) -> list[str]:
    """Evaluate `/metrics` text against the SLA budgets; return failure messages."""
    failures: list[str] = []
    for line in metrics_text.splitlines():
        if line[:1] in (" ", "\t") and line.lstrip().startswith(("# HELP ", "# TYPE ")):
            failures.append("prometheus comment line has leading whitespace")
            break
    missing = [name for name in REQUIRED_METRIC_FAMILIES if name not in metrics_text]
    if missing:
        failures.append(f"metrics missing required families: {', '.join(missing)}")
    metric_build = None
    for line in metrics_text.splitlines():
        if line.startswith("berry_hub_build_info{"):
            try:
                metric_build = line.split('build="', 1)[1].split('"', 1)[0]
            except IndexError:
                pass
            break
    health_build = str(health_build or "")
    if metric_build is not None and health_build and metric_build != health_build:
        failures.append(f"metrics build {metric_build} != health build {health_build}")
    p95s = parse_route_p95_buckets(metrics_text)
    for route, budget_ms, label in (
        ("/api/v1/sessions/:id/timeline", max_timeline_p95_ms, "timeline"),
        ("/api/v1/sessions/:id/snapshot", max_snapshot_p95_ms, "snapshot"),
    ):
        found = [
            (le, count)
            for (r, method, status_class), (le, count) in p95s.items()
            if r == route and method == "GET" and status_class == "2xx"
        ]
        if not found:
            failures.append(f"{label} histogram has no samples")
            continue
        le, count = found[0]
        print(f"[metrics] {label} p95<={le}s count={count} (budget <= {budget_ms}ms)")
        if le == "+Inf" or float(le) * 1000.0 > budget_ms:
            failures.append(f"{label} p95 bucket {le}s > {budget_ms}ms")
    ping_rtt = parse_bucket_p95(metrics_text, "berry_hub_runner_ping_rtt_seconds")
    if ping_rtt is None:
        failures.append("ping rtt histogram has no samples")
    else:
        le, count = ping_rtt
        print(f"[metrics] ping rtt p95<={le}s count={count} (informational)")
    ping_wait = parse_bucket_p95(metrics_text, "berry_hub_runner_ping_send_wait_seconds")
    if ping_wait is None:
        failures.append("ping send-wait histogram has no samples")
    else:
        le, count = ping_wait
        print(f"[metrics] ping send-wait p95<={le}s count={count} (budget <= 50ms)")
        if le == "+Inf" or float(le) * 1000.0 > 50.0:
            failures.append(f"ping send-wait p95 bucket {le}s > 50ms")
    # Check pure-memory MySQL pool saturation (size > 0 and idle == 0).
    pool_vals: dict[tuple[str, str], float] = {}
    for line in metrics_text.splitlines():
        if line.startswith("berry_hub_db_pool_connections{"):
            try:
                labels_str, val_str = line.split("}", 1)
                pool_name = labels_str.split('pool="', 1)[1].split('"', 1)[0]
                state_name = labels_str.split('state="', 1)[1].split('"', 1)[0]
                pool_vals[(pool_name, state_name)] = float(val_str.strip())
            except (IndexError, ValueError):
                pass
    for pool_name in ("write", "read"):
        size = pool_vals.get((pool_name, "size"), 0.0)
        idle = pool_vals.get((pool_name, "idle"), 1.0)
        if size > 0 and idle <= 0:
            failures.append(f"db {pool_name} pool saturated (size={int(size)}, idle=0)")
    return failures


def self_test() -> list[str]:
    """Offline fixture covering healthy, slow and missing-sample paths."""
    def fixture(timeline_le: str = "0.25", ping_wait_le: str = "0.01", omit: str = "", leading_space: bool = False) -> str:
        lines = [
            "# HELP berry_hub_build_info Hub build and version info.",
            "# TYPE berry_hub_build_info gauge",
            'berry_hub_build_info{build="selftest",version="0.0"} 1',
            "# HELP berry_hub_runners_connected connected",
            "# TYPE berry_hub_runners_connected gauge",
            "berry_hub_runners_connected 1",
            "# HELP berry_hub_http_window_requests window",
            "# TYPE berry_hub_http_window_requests gauge",
            "berry_hub_http_window_requests 1",
            "# HELP berry_hub_db_pool_connections pool",
            "# TYPE berry_hub_db_pool_connections gauge",
            'berry_hub_db_pool_connections{pool="write",state="size"} 1',
            'berry_hub_db_pool_connections{pool="write",state="idle"} 1',
            'berry_hub_db_pool_connections{pool="read",state="size"} 1',
            'berry_hub_db_pool_connections{pool="read",state="idle"} 1',
            "# HELP berry_hub_read_pool_connections pool",
            "# TYPE berry_hub_read_pool_connections gauge",
            "berry_hub_read_pool_connections 1",
            "# HELP berry_hub_notice_outbox_pending pending",
            "# TYPE berry_hub_notice_outbox_pending gauge",
            "berry_hub_notice_outbox_pending 0",
        ]
        if leading_space:
            lines[1] = " " + lines[1]
        for label, route, le in (
            ("timeline", "/api/v1/sessions/:id/timeline", timeline_le),
            ("snapshot", "/api/v1/sessions/:id/snapshot", "0.1"),
        ):
            if label == omit:
                continue
            lines.extend(
                [
                    "# HELP berry_hub_http_request_duration_seconds http",
                    "# TYPE berry_hub_http_request_duration_seconds histogram",
                    f'berry_hub_http_request_duration_seconds_bucket{{route="{route}",method="GET",status_class="2xx",le="{le}"}} 10',
                    f'berry_hub_http_request_duration_seconds_bucket{{route="{route}",method="GET",status_class="2xx",le="+Inf"}} 10',
                ]
            )
        if omit != "ping_rtt":
            lines.extend(
                [
                    "# HELP berry_hub_runner_ping_rtt_seconds rtt",
                    "# TYPE berry_hub_runner_ping_rtt_seconds histogram",
                    'berry_hub_runner_ping_rtt_seconds_bucket{le="0.01"} 10',
                    'berry_hub_runner_ping_rtt_seconds_bucket{le="+Inf"} 10',
                ]
            )
        if omit != "ping_wait":
            lines.extend(
                [
                    "# HELP berry_hub_runner_ping_send_wait_seconds wait",
                    "# TYPE berry_hub_runner_ping_send_wait_seconds histogram",
                    f'berry_hub_runner_ping_send_wait_seconds_bucket{{le="{ping_wait_le}"}} 10',
                    'berry_hub_runner_ping_send_wait_seconds_bucket{le="+Inf"} 10',
                ]
            )
        return "\n".join(lines) + "\n"

    failures: list[str] = []
    if evaluate_metrics(fixture(), "selftest", 2500, 500):
        failures.append("healthy fixture was rejected")
    if not evaluate_metrics(fixture(timeline_le="5.0"), "selftest", 2500, 500):
        failures.append("slow timeline fixture passed")
    if not evaluate_metrics(fixture(omit="timeline"), "selftest", 2500, 500):
        failures.append("missing timeline sample passed")
    if not evaluate_metrics(fixture(omit="ping_wait"), "selftest", 2500, 500):
        failures.append("missing ping send-wait sample passed")
    if not evaluate_metrics(fixture(ping_wait_le="1.0"), "selftest", 2500, 500):
        failures.append("slow ping send-wait fixture passed")
    if not evaluate_metrics(fixture(leading_space=True), "selftest", 2500, 500):
        failures.append("leading-whitespace comment fixture passed")
    return failures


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
    ap.add_argument("--max-timeline-p95-ms", type=int, default=2500)
    ap.add_argument("--max-snapshot-p95-ms", type=int, default=500)
    ap.add_argument("--mysql-cmd", default="", help="Optional mysql CLI command for lag queries")
    ap.add_argument(
        "--check-mysql-lag",
        action="store_true",
        help="Query MySQL lag using BERRY_HUB_MYSQL_URL env var (password passed via MYSQL_PWD, never argv)",
    )
    ap.add_argument(
        "--metrics-file",
        default="",
        help="Evaluate a saved /metrics text file offline (fault-injection/self-test) instead of calling the hub",
    )
    ap.add_argument(
        "--lag-window-seconds",
        type=int,
        default=3600,
        help="Aggregation window in seconds for MySQL ingest-lag SLA queries (default 3600)",
    )
    ap.add_argument(
        "--self-test",
        action="store_true",
        help="Run offline synthetic metrics fixtures and exit non-zero on any SLA gate regression",
    )
    args = ap.parse_args()

    if args.self_test:
        failures = self_test()
        if failures:
            print("FAIL: " + "; ".join(failures), file=sys.stderr)
            return 1
        print("OK: hub-sla self-test passed (healthy/slow/missing-sample fixtures)")
        return 0

    if args.metrics_file:
        with open(args.metrics_file, encoding="utf-8") as handle:
            metrics_text = handle.read()
        failures = evaluate_metrics(
            metrics_text,
            None,
            args.max_timeline_p95_ms,
            args.max_snapshot_p95_ms,
        )
        if failures:
            print("FAIL:", "; ".join(failures), file=sys.stderr)
            return 1
        print("OK: Berry 2.0 Hub SLA metrics check passed")
        return 0

    token = args.token or os.environ.get("BERRY_CLIENT_TOKEN", "").strip()
    hub = args.hub.rstrip("/")
    failures: list[str] = []

    health: dict = {}
    try:
        health, _ = get_json(f"{hub}/health")
        print(f"[health] status={health.get('status')} dbOk={health.get('dbOk')} build={health.get('build')}")
        if health.get("status") != "ok" or not health.get("dbOk"):
            failures.append("health check not ok")
    except Exception as exc:  # noqa: BLE001
        failures.append(f"health check failed: {exc}")

    if token:
        try:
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
        except Exception as exc:  # noqa: BLE001
            failures.append(f"machines check failed: {exc}")

        try:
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
            # Note: notify failed/refused counters are process-lifetime cumulative
            # metrics (e.g. a single ServerChan 40001 daily cap hit). Reporting
            # them as perpetual SLA failures every 15 min caused a quota-suicide
            # loop via OnFailure -> hub-alert.sh --unit; keep them informational.
        except Exception as exc:  # noqa: BLE001
            failures.append(f"notify status check failed: {exc}")

        try:
            sessions, _ = get_json(f"{hub}/api/v1/sessions?limit=5", token)
            rows = sessions.get("sessions", [])
            if rows:
                sid = rows[0]["id"]
                _, light_bytes = get_json(f"{hub}/api/v1/sessions/{sid}/snapshot?light=1", token)
                light_kb = light_bytes / 1024.0
                print(f"[snapshot?light=1] session={sid[:8]} size={light_kb:.1f} KB (budget <= {args.max_light_snapshot_kb} KB)")
                if light_kb > args.max_light_snapshot_kb:
                    failures.append(f"light snapshot {light_kb:.1f} KB > {args.max_light_snapshot_kb} KB")
        except Exception as exc:  # noqa: BLE001
            failures.append(f"sessions/snapshot check failed: {exc}")

        try:
            metrics_text = get_text(f"{hub}/metrics", token)
        except Exception as exc:  # noqa: BLE001 - surface scrape failure as SLA failure
            metrics_text = ""
            failures.append(f"metrics scrape failed: {exc}")
        if metrics_text:
            failures.extend(
                evaluate_metrics(
                    metrics_text,
                    health.get("build"),
                    args.max_timeline_p95_ms,
                    args.max_snapshot_p95_ms,
                )
            )

    if args.lag_window_seconds <= 0:
        print("FAIL: --lag-window-seconds must be positive", file=sys.stderr)
        return 1
    lag_sql = (
        "SELECT origin, COUNT(*) AS n, "
        "COALESCE(MAX(ingested_at - timestamp), 0) AS max_lag_ms, "
        "COALESCE(ROUND(AVG(ingested_at - timestamp)), 0) AS avg_lag_ms "
        "FROM session_events "
        f"WHERE `timestamp` > (UNIX_TIMESTAMP() - {args.lag_window_seconds}) * 1000 "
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
        print(f"[lag last {args.lag_window_seconds}s by origin]\n" + lag_out.strip())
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
