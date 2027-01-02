#!/usr/bin/env python3
"""Generate the frozen legacy-Web parity baseline for Berry 2.1 `2.1-W0-06`.

While the old `web/` shell and its `core-bridge` still exist, this script
snapshots what they expose:

  - `rust/docs/parity/legacy-web-routes.json`   every legacy RouteDef (module,
    method, name, pattern) and whether that module degrades or bridges;
  - `rust/docs/parity/legacy-web-events.json`   the legacy SyncEvent wire union
    (`shared/src/schemas.ts`), the stream events (`shared/src/sse.ts`) and the
    event types the old `useSSE.ts` branch handles;
  - `rust/docs/parity/web-parity-baseline.md`   the human-readable inventory
    (read from the JSON above).

After Wave 2 (`2.1-W2-04`) deletes `core-bridge` and the old SSE contract the
JSON files ARE the baseline: never edit them by hand; the git copy is frozen.

Usage (from the repo root):

    python3 rust/scripts/gen-web-parity-baseline.py
    python3 rust/scripts/gen-web-parity-baseline.py --check   # exit 1 if stale
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import pathlib
import re
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parents[2]
OUT_DIR = ROOT / "rust" / "docs" / "parity"
ROUTES_JSON = OUT_DIR / "legacy-web-routes.json"
EVENTS_JSON = OUT_DIR / "legacy-web-events.json"
BASELINE_MD = OUT_DIR / "web-parity-baseline.md"

ROUTE_FILES = sorted(
    p
    for p in (ROOT / "web" / "src" / "core-bridge").glob("routes-*.ts")
    if not p.name.endswith(".test.ts") and p.name != "routes-helpers.ts"
)

# `const ID = '([^/]+)'` and `FLAVOR_PATTERN` are the shared regex fragments the
# route modules interpolate; name them symbolically in the inventory.
SYMBOL_REWRITES = (
    (re.compile(r"\$\{\s*ID\s*\}"), ":id"),
    (re.compile(r"\$\{\s*FLAVOR_PATTERN\s*\}"), ":flavor"),
    (re.compile(r"\$\{\s*agent\s*\}"), ":flavor"),
)


SOURCE_PATHS = [
    "web/src/core-bridge",
    "shared/src/schemas.ts",
    "shared/src/sse.ts",
    "web/src/hooks/useSSE.ts",
    "web/src/hooks/sseHelpers.ts",
]


def git_source_commit() -> str:
    """Last commit that touched the legacy-Web sources this baseline is read from.

    Deterministic across docs-only commits, so a rebased or amended docs commit
    does not churn the frozen baseline.
    """
    try:
        return subprocess.check_output(
            ["git", "-C", str(ROOT), "log", "-1", "--format=%h", "--", *SOURCE_PATHS],
            text=True,
        ).strip() or "unknown"
    except Exception:
        return "unknown"


def normalize_pattern(raw: str) -> str:
    text = raw.strip()
    # new RegExp(`...`) / new RegExp('...') / /.../
    m = re.match(r"^new\s+RegExp\s*\(\s*`(.*)`\s*\)$", text, re.S)
    if m:
        text = m.group(1)
    else:
        m = re.match(r"^new\s+RegExp\s*\(\s*'([^']*)'\s*\)$", text, re.S)
        if m:
            text = m.group(1)
        elif text.startswith("/") and text.rfind("/") > 0:
            text = text[1 : text.rfind("/")].replace("\\/", "/")
    for rx, repl in SYMBOL_REWRITES:
        text = rx.sub(repl, text)
    return text.strip()


def _collect_expr(block: list[str], idx: int) -> str:
    """Collect a property expression starting on block[idx], possibly spanning lines."""
    text = block[idx].strip()
    while not _expr_closed(text) and idx + 1 < len(block):
        idx += 1
        text = text[:-1] + " " + block[idx].strip() if text.endswith("+") else text + " " + block[idx].strip()
    return text.rstrip().rstrip(",").strip()


def _expr_closed(text: str) -> bool:
    if text.startswith("new RegExp("):
        depth = 0
        in_tpl = False
        escaped = False
        for ch in text:
            if escaped:
                escaped = False
                continue
            if ch == "\\":
                escaped = True
                continue
            if ch == "`":
                in_tpl = not in_tpl
                continue
            if in_tpl:
                continue
            if ch == "(":
                depth += 1
            elif ch == ")":
                depth -= 1
        return depth <= 0 and not text.endswith("+")
    if text.startswith("/"):
        escaped = False
        for idx, ch in enumerate(text[1:], start=1):
            if escaped:
                escaped = False
                continue
            if ch == "\\":
                escaped = True
                continue
            if ch == "/" and not text[idx + 1 :].strip().startswith("+"):
                return True
        return False
    if text.count("`") % 2 == 1:
        return False
    return not text.endswith("+")


def parse_route_file(path: pathlib.Path) -> list[dict]:
    lines = path.read_text().splitlines()
    module = path.name
    kind = "degrade" if module == "routes-degrade.ts" else "bridge"
    routes: list[dict] = []
    for i, line in enumerate(lines):
        m = re.match(r"^\s+name:\s*(?:'([^']+)'|\"([^\"]+)\"|`([^`]+)`)\s*,?\s*$", line)
        if not m:
            continue
        raw_name = m.group(1) or m.group(2) or m.group(3)
        # Walk back to the object literal's opening `{`.
        j = i - 1
        while j >= 0 and lines[j].strip() != "{":
            if lines[j].strip().startswith("export const") or lines[j].strip().startswith("const "):
                j = -1
                break
            j -= 1
        if j < 0:
            continue
        block = lines[j : i + 1]
        method = None
        pattern = None
        for k, l in enumerate(block):
            mm = re.match(r"^\s+method:\s*'([A-Z]+)'\s*,?\s*$", l)
            if mm and method is None:
                method = mm.group(1)
            if "pattern:" in l and pattern is None:
                expr = _collect_expr(block, k)
                pattern = normalize_pattern(expr.split("pattern:", 1)[1].strip())
        if method is None:
            # Dynamically generated route family (e.g. FLAVORS.flatMap) where the
            # method lives in the same object; a truly missing method stays '?'.
            method = "?"
        routes.append(
            {
                "module": module,
                "method": method,
                "name": raw_name,
                "pattern": pattern or "",
                "kind": kind,
                "dynamic": "${" in raw_name,
            }
        )
    return routes


def collect_routes() -> list[dict]:
    routes: list[dict] = []
    for path in ROUTE_FILES:
        routes.extend(parse_route_file(path))
    routes.sort(key=lambda r: (r["module"], r["pattern"], r["method"], r["name"]))
    return routes


def parse_events() -> dict:
    schemas = (ROOT / "shared" / "src" / "schemas.ts").read_text()
    sse = (ROOT / "shared" / "src" / "sse.ts").read_text()
    use_sse_path = ROOT / "web" / "src" / "hooks" / "useSSE.ts"
    use_sse = use_sse_path.read_text() if use_sse_path.exists() else ""

    sync_types: list[str] = []
    marker = "export const SyncEventSchema = z.discriminatedUnion('type', ["
    start = schemas.find(marker)
    if start >= 0:
        chunk_start = start + len(marker)
        depth = 1
        pos = chunk_start
        escaped = False
        in_str: str | None = None
        while pos < len(schemas) and depth > 0:
            ch = schemas[pos]
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif in_str:
                if ch == in_str:
                    in_str = None
            elif ch in ("'", "\"", "`"):
                in_str = ch
            elif ch == "[":
                depth += 1
            elif ch == "]":
                depth -= 1
            pos += 1
        union_body = schemas[chunk_start : pos - 1]
        sync_types = re.findall(r"type:\s*z\.literal\('([^']+)'\)", union_body)
    stream_types = re.findall(r"z\.literal\('([^']+)'\)", sse)
    handled = sorted(set(re.findall(r"event\.type === '([^']+)'", use_sse)))
    helpers_path = ROOT / "web" / "src" / "hooks" / "sseHelpers.ts"
    helpers = helpers_path.read_text() if helpers_path.exists() else ""
    stream_set = re.findall(r"MESSAGE_STREAM_EVENT_TYPES[^=\n]*=\s*(?:new Set(?:<[^>]*>)?\s*\()?\s*\[(.*?)\]", helpers, re.S)
    listed_stream_types: list[str] = []
    for chunk in stream_set:
        listed_stream_types.extend(re.findall(r"'([^']+)'", chunk))
    return {
        "generatedFrom": {
            "sourceCommit": git_source_commit(),
            "files": [
                "shared/src/schemas.ts#SyncEventSchema",
                "shared/src/sse.ts#SSEStreamEventSchema",
                "web/src/hooks/useSSE.ts",
                "web/src/hooks/sseHelpers.ts",
            ],
        },
        "syncEventTypes": sync_types,
        "streamEventTypes": stream_types,
        "oldWebHandledEventTypes": handled,
        "messageStreamEventTypes": sorted(set(listed_stream_types)),
    }


def write_if_changed(path: pathlib.Path, text: str, check: bool) -> bool:
    old = path.read_text() if path.exists() else None
    if old == text:
        return False
    if check:
        print(f"stale: {path.relative_to(ROOT)}", file=sys.stderr)
        return True
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)
    return False


def render_md(routes: list[dict], events: dict, commit: str) -> str:
    by_module: dict[str, list[dict]] = {}
    for r in routes:
        by_module.setdefault(r["module"], []).append(r)
    degrade = sum(len(v) for k, v in by_module.items() if k == "routes-degrade.ts")
    bridge = len(routes) - degrade
    out: list[str] = []
    out.append("# 旧 Web 功能面基线（Legacy Web Parity Baseline，2.1-W0-06 冻结）\n")
    out.append("> - **生成**：`python3 rust/scripts/gen-web-parity-baseline.py`（由 `web/src/core-bridge/routes-*.ts`、`shared/src/schemas.ts`、`shared/src/sse.ts`、`web/src/hooks/useSSE.ts` 解析）")
    out.append(f"> - **源快照**：`{commit}`（最后触及上述源码的提交）· 生成时间见 JSON（`generatedAt`）")
    out.append("> - **用途**：Wave 2 `2.1-W2-04` 原生 v1 Web 的 **Web Parity 100% 门禁**（[`../plans/berry-2.1-parity-addendum.md`](../plans/berry-2.1-parity-addendum.md) §6）的旧面清单；`core-bridge` 被删除后本文件与两份 JSON 即冻结基线，**不要手改 JSON**（历史保留在 git）。")
    out.append("> - **口径**：RouteDef 是旧 Web 经 `core-bridge` 打到 hub 的旧 `/api/*` 路由；`degrade` 模块 = 现在用安全空形状/占位答复的降级路由，其余 `bridge` = 转发/适配 Rust `/api/v1`（部分为桥接合成）。分类是**按模块**的静态口径，逐路由的「真生效 / 降级 / 待迁」以 parity addendum 的 `WB-*` 条目为准。\n")
    out.append("## 1. 总览\n")
    out.append(f"- 路由模块 {len(by_module)} 个，静态可枚举 RouteDef **{len(routes)}** 条（其中 `degrade` {degrade} 条 / `bridge` {bridge} 条）")
    if (ROOT / "web" / "src" / "core-bridge" / "routes-agent-sessions.ts").exists():
        out.append(f"- 动态路由族：`routes-agent-sessions.ts` 的 `FLAVORS.flatMap(...)` 为每个 flavor 生成 `GET /api/<flavor>/sessions`（`get<Flavor>Sessions`）与 `POST /api/<flavor>/import-sessions`（`import<Flavor>Sessions`）；flavor 清单见 `shared/src/flavors.ts`（打捞件 [`fixtures/legacy-flavors.json`](fixtures/legacy-flavors.json)）")
    else:
        out.append("- 动态路由族：原 `routes-agent-sessions.ts` 的 `GET /api/<flavor>/sessions` / `POST /api/<flavor>/import-sessions` 已迁至 ApiClient 原生 `coreAgentSessions` 适配器（W2-03/W3-02 切片）")
    out.append(f"- 旧 SSE 事件契约：`SyncEventSchema` {len(events['syncEventTypes'])} 种 + 流事件 {len(events['streamEventTypes'])} 种（见 §3 与 [`legacy-web-events.json`](legacy-web-events.json)）")
    out.append("- 旧 Socket.IO 面：见 [`../plans/berry-2.1-parity-addendum.md`](../plans/berry-2.1-parity-addendum.md)——旧 `/socket.io` 终端通道与 `socket.io-client` 已由 `2.1-W2-04` 迁走；保留的终端走 `/ws/v1/terminal`。\n")
    out.append("## 2. 路由清单（按模块）\n")
    out.append("| 模块 | 条数 | 性质 | 路由（`METHOD pattern` — `name`） |")
    out.append("|---|---:|---|---|")
    for module in sorted(by_module):
        rows = by_module[module]
        kind = rows[0]["kind"]
        items = "; ".join(
            f"`{r['method']} {r['pattern']}` — `{r['name']}`" + (" *(动态)*" if r.get("dynamic") else "")
            for r in rows
        )
        out.append(f"| `{module}` | {len(rows)} | {kind} | {items} |")
    out.append("")
    out.append("> 说明：`pattern` 中 `:id` = `([^/]+)`、`:flavor` = flavor 名（`FLAVOR_PATTERN`）；模板写法被归一化成符号名，可读优先。\n")
    out.append("## 3. 旧 SSE 事件面（旧 Web 消费的 `SyncEvent`）\n")
    out.append("- **`SyncEventSchema`（`shared/src/schemas.ts`）**：" + ", ".join(f"`{t}`" for t in events["syncEventTypes"]))
    out.append("- **流事件（`shared/src/sse.ts`）**：" + ", ".join(f"`{t}`" for t in events["streamEventTypes"]))
    out.append("- **`useSSE.ts` 直接分支的 `event.type`**：" + ", ".join(f"`{t}`" for t in events["oldWebHandledEventTypes"]))
    if events.get("messageStreamEventTypes"):
        out.append("- **`MESSAGE_STREAM_EVENT_TYPES`**：" + ", ".join(f"`{t}`" for t in events["messageStreamEventTypes"]))
    out.append("")
    out.append("> 这些是**旧页面的 SSE 事件名**（`session-updated`/`stream-delta`/`prompt-wait-changed` 等），不是 Rust `/ws/v1` 的 `BerryEvent` 线名。原生 v1 Web 直接消费 BerryEvent + `SessionView`，这些旧事件名随 `core-bridge` 退场；`WB-P9`/`2.1-W1-01` 的「全事件消费者契约」以 `berry-protocol` 为准。\n")
    out.append("## 4. 使用方式（W2-04 门禁）\n")
    out.append("1. 逐条对照 [`../plans/berry-2.1-parity-addendum.md`](../plans/berry-2.1-parity-addendum.md) §6 清单：旧 Web 的每个**已上线功能**在原生 v1 Web 有对等入口（或按 §3 明确删除并返回 4xx/404，不留假成功）；")
    out.append("2. `routes-degrade.ts` 里已拍板不迁移的区段（passkey/telegram/voice/attached jobs/agent terminal 等）在新 Web 删除入口，不搬降级壳；")
    out.append("3. 删除 `core-bridge` 前用本清单核对 0 遗漏；删除后本目录为只读基线，`W0-04` 已把 `routes-*.ts` 历史留在 git。")
    out.append("")
    return "\n".join(out)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--check", action="store_true", help="exit 1 when outputs are stale")
    args = ap.parse_args()

    commit = git_source_commit()
    routes = collect_routes()
    events = parse_events()
    generated_at = dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat()
    if args.check:
        # Keep the on-disk timestamp so `--check` is deterministic (content drift only).
        try:
            generated_at = json.loads(ROUTES_JSON.read_text()).get("generatedAt", generated_at)
        except Exception:
            pass

    routes_doc = {
        "kind": "berry-2.1-legacy-web-parity-baseline",
        "generatedBy": "rust/scripts/gen-web-parity-baseline.py",
        "generatedAt": generated_at,
        "sourceCommit": commit,
        "sourceRoot": "web/src/core-bridge",
        "note": "Frozen baseline of the legacy Web route surface (W0-06). After W2-04 deletes core-bridge this file is read-only history; never hand-edit.",
        "routeCount": len(routes),
        "routes": routes,
    }
    events_doc = {
        "kind": "berry-2.1-legacy-web-events-baseline",
        "generatedBy": "rust/scripts/gen-web-parity-baseline.py",
        "generatedAt": generated_at,
        "sourceCommit": commit,
        **events,
    }
    md = render_md(routes, events, commit)

    stale = False
    stale |= write_if_changed(ROUTES_JSON, json.dumps(routes_doc, ensure_ascii=False, indent=2) + "\n", args.check)
    stale |= write_if_changed(EVENTS_JSON, json.dumps(events_doc, ensure_ascii=False, indent=2) + "\n", args.check)
    stale |= write_if_changed(BASELINE_MD, md, args.check)
    if args.check and stale:
        return 1
    print(f"ok: {len(routes)} legacy routes, {len(events['syncEventTypes'])} SyncEvents, {len(events['streamEventTypes'])} stream events -> {OUT_DIR.relative_to(ROOT)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())