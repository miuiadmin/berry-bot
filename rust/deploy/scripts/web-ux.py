#!/usr/bin/env python3
"""Summary of Web P0 diagnostics stored by the Rust hub
(POST /api/v1/telemetry/events type=web).

Usage:
  BERRY_CLIENT_TOKEN=... python3 rust/deploy/scripts/web-ux.py [--hub https://berry.ucyy.cn]
      [--minutes 60] [--limit 500] [--json]

Prints p50/p95/max per metric name, top HTTP route templates, reload/boot
breakdown and shell-update actions. No tokens or event ids are printed.
"""
import argparse
import json
import math
import os
import sys
import time
import urllib.parse
import urllib.request

NAMES = ['boot', 'reload', 'session_open_first_row', 'session_open_ready', 'session_open_trace', 'http',
         'shell_update', 'ws_close', 'ws_reconnected', 'ws_reconnect_deferred', 'longtask',
         'chat_normalize', 'chat_reduce', 'thread_render', 'session_chat_render', 'session_list_render',
         'timeline_fetch', 'timeline_project', 'snapshot_load', 'snapshot_apply', 'runtime_prepare', 'codeblock_render', 'markdown_render', 'syntax_highlighter_render']


def percentile(values, p):
    if not values:
        return None
    ordered = sorted(values)
    rank = max(0, min(len(ordered) - 1, math.ceil(p * len(ordered)) - 1))
    return ordered[rank]


def stats(values):
    if not values:
        return {'count': 0}
    return {
        'count': len(values),
        'p50': round(percentile(values, 0.50), 1),
        'p95': round(percentile(values, 0.95), 1),
        'max': round(max(values), 1),
        'avg': round(sum(values) / len(values), 1),
    }


def fetch_events(hub, token, name, start_ms, limit):
    query = urllib.parse.urlencode({
        'type': 'web', 'name': name, 'from': start_ms, 'limit': limit,
    })
    request = urllib.request.Request(
        f"{hub.rstrip('/')}/api/v1/telemetry/events?{query}",
        headers={'Authorization': f'Bearer {token}', 'Accept': 'application/json'},
    )
    with urllib.request.urlopen(request, timeout=20) as response:
        payload = json.loads(response.read().decode('utf-8'))
    return payload.get('events') or []


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--hub', default=os.environ.get('BERRY_HUB_URL', 'https://berry.ucyy.cn'))
    ap.add_argument('--token', default=os.environ.get('BERRY_CLIENT_TOKEN', ''))
    ap.add_argument('--minutes', type=int, default=60)
    ap.add_argument('--limit', type=int, default=500)
    ap.add_argument('--json', action='store_true')
    args = ap.parse_args()
    if not args.token:
        ap.error('set BERRY_CLIENT_TOKEN (admin token) or pass --token')
    if not args.hub.startswith(('http://', 'https://')):
        ap.error('--hub must be an http(s) URL')

    start_ms = int(time.time() * 1000) - args.minutes * 60_000
    events = {}
    for name in NAMES:
        try:
            events[name] = fetch_events(args.hub, args.token, name, start_ms, min(max(args.limit, 1), 500))
        except Exception as exc:  # noqa: BLE001 - report and continue with other names
            print(f"warning: could not read {name}: {exc}", file=sys.stderr)
            events[name] = []

    cap = min(max(args.limit, 1), 500)
    saturated = [name for name in NAMES if len(events.get(name, [])) >= cap]
    summary = {'window_minutes': args.minutes, 'sample_cap': cap, 'saturated': saturated,
               'metrics': {}, 'http_routes': [], 'boot': {}, 'shell': {}, 'reload_reasons': {}}
    for name in ['session_open_first_row', 'session_open_ready', 'ws_reconnected', 'ws_reconnect_deferred',
                 'longtask', 'chat_normalize', 'chat_reduce', 'thread_render', 'session_chat_render', 'session_list_render',
                 'timeline_fetch', 'timeline_project', 'snapshot_load', 'snapshot_apply', 'runtime_prepare', 'codeblock_render', 'markdown_render', 'syntax_highlighter_render', 'session_open_trace']:
        values = [float(e['value']) for e in events.get(name, []) if isinstance(e.get('value'), (int, float))]
        summary['metrics'][name] = stats(values)

    reload_reasons = {}
    for event in events.get('reload', []):
        reason = (event.get('attributes') or {}).get('reason', '?')
        reload_reasons[reason] = reload_reasons.get(reason, 0) + 1
    summary['reload_reasons'] = reload_reasons

    boot_events = events.get('boot', [])
    boot_values = [float(e['value']) for e in boot_events if isinstance(e.get('value'), (int, float))]
    summary['metrics']['boot'] = stats(boot_values)
    nav_counts = {}
    reload_boots = 0
    max_reload_10m = 0
    for event in boot_events:
        attrs = event.get('attributes') or {}
        nav = attrs.get('navigation_type', 'unknown')
        nav_counts[nav] = nav_counts.get(nav, 0) + 1
        if nav == 'reload':
            reload_boots += 1
        count = attrs.get('reload_count_10m')
        if isinstance(count, (int, float)):
            max_reload_10m = max(max_reload_10m, int(count))
    summary['boot'] = {
        'navigation_types': nav_counts,
        'reload_boots': reload_boots,
        'max_reload_count_10m': max_reload_10m,
        'latest': [
            {k: (e.get('attributes') or {}).get(k) for k in
             ('route', 'navigation_type', 'boot_ms', 'reload_count_10m', 'reload_reason', 'locale_ms', 'telegram_sdk_ms')}
            for e in boot_events[:8]
        ],
    }

    http_events = events.get('http', [])
    by_route = {}
    for event in http_events:
        attrs = event.get('attributes') or {}
        route = f"{attrs.get('method', 'GET')} {attrs.get('path', '?')}"
        bucket = by_route.setdefault(route, {'values': [], 'server': [], 'failed': 0, 'aborted': 0, 'status': {}, 'outcomes': {}})
        if isinstance(event.get('value'), (int, float)):
            bucket['values'].append(float(event['value']))
        if isinstance(attrs.get('server_ms'), (int, float)):
            bucket['server'].append(float(attrs['server_ms']))
        status = str(attrs.get('status', '0'))
        bucket['status'][status] = bucket['status'].get(status, 0) + 1
        outcome = str(attrs.get('outcome') or 'unknown')
        bucket['outcomes'][outcome] = bucket['outcomes'].get(outcome, 0) + 1
        if outcome in ('aborted', 'superseded'):
            bucket['aborted'] += 1
        elif outcome not in ('ok', 'not_modified', 'unknown'):
            bucket['failed'] += 1
    routes = []
    for route, bucket in by_route.items():
        row = {'route': route, **stats(bucket['values']), 'server': stats(bucket['server']),
               'failed': bucket['failed'], 'aborted': bucket['aborted'],
               'status': bucket['status'], 'outcomes': bucket['outcomes']}
        routes.append(row)
    routes.sort(key=lambda row: (row.get('p95') or 0, row.get('count') or 0), reverse=True)
    summary['http_routes'] = routes[:20]

    shell_actions = {}
    for event in events.get('shell_update', []):
        action = (event.get('attributes') or {}).get('action', '?')
        shell_actions[action] = shell_actions.get(action, 0) + 1
    summary['shell'] = {'actions': shell_actions}

    if args.json:
        print(json.dumps(summary, ensure_ascii=False, indent=2))
        return
    print(f"Web diagnostics — last {args.minutes} min (type=web, newest {min(args.limit, 500)} per name)")
    for name, row in summary['metrics'].items():
        if row.get('count'):
            print(f"  {name:24s} n={row['count']:4d}  p50={row['p50']:8.1f}ms  p95={row['p95']:8.1f}ms  max={row['max']:8.1f}ms")
    print(f"  boot navigation types: {summary['boot']['navigation_types']} reload_boots={summary['boot']['reload_boots']} max_reload_10m={summary['boot']['max_reload_count_10m']}")
    print(f"  shell update actions: {shell_actions or '{}'}")
    print(f"  reload reasons: {reload_reasons or '{}'}")
    if saturated:
        print(f"  ⚠ saturated at newest {cap} (numbers are lower bounds, true distribution may be older): {', '.join(saturated)}")
    print("  slowest HTTP route templates (client p50/p95, hub server p50):")
    for row in summary['http_routes'][:12]:
        srv = row['server'].get('p50')
        srv_text = f" srv={srv:7.1f}" if srv is not None else ""
        print(f"    {row['route']:58s} n={row.get('count', 0):3d} p50={row.get('p50', 0):7.1f} p95={row.get('p95', 0):7.1f}{srv_text} failed={row['failed']} aborted={row['aborted']} outcomes={row['outcomes']} status={row['status']}")


if __name__ == '__main__':
    main()
