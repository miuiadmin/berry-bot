#!/usr/bin/env bash
# Berry 2.0 架构宪法 L1 机械强核验（对应 rust/docs/architecture-constitution.md §2）：
#   A1. Crate 依赖方向红线（berry-protocol / berry-domain 零 I/O，禁止反向依赖与 runner 引入 C/SQLite）
#   A2. Web 壳防回退守卫（禁止 SessionChat 恢复 hasAbortableAgentRun、禁止 BEFORE_ANY_SEQ 回流）
#   A3. 巨石文件棘轮上限（新生产源码 <= 1500 行；既有巨石受 architecture-limits.json 封顶、只降不升）
#   A4. 核心文档相对链接完整性校验（杜绝死链）
#   A5. 单一真源补强（berry-testkit 仅 dev 依赖；工具终态谓词不得本地重定义）
#   A6. Runner 适配器布局（四适配器在 src/adapters/<flavor>/，共用基座在 src/kit/）
#
# 用法：
#   bash rust/scripts/check-architecture.sh           # 全量检查（check.sh / CI 调用）
#   bash rust/scripts/check-architecture.sh --staged  # 仅检查暂存变更（pre-commit 极速调用）
set -euo pipefail

ROOT="$(git rev-parse --show-toplevel 2>/dev/null || (cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd))"
STAGED=0
for arg in "$@"; do
    case "$arg" in
        --staged) STAGED=1 ;;
        -h|--help)
            sed -n '2,12p' "$0"
            exit 0
            ;;
        *)
            echo "check-architecture.sh: 未知参数: $arg" >&2
            exit 2
            ;;
    esac
done

exec python3 - "$ROOT" "$STAGED" <<'PYEOF'
import json
import os
import pathlib
import re
import subprocess
import sys

try:
    import tomllib
except ModuleNotFoundError:
    tomllib = None

root = pathlib.Path(sys.argv[1]).resolve()
staged = sys.argv[2] == "1"

errors = []
warnings = []

def staged_files():
    out = subprocess.check_output(
        ["git", "-C", str(root), "diff", "--cached", "--name-only", "--diff-filter=ACMR"],
        text=True,
    )
    return [line.strip() for line in out.splitlines() if line.strip()]

def read_text(rel: str) -> str:
    if staged:
        try:
            return subprocess.check_output(
                ["git", "-C", str(root), "show", f":{rel}"],
                text=True,
                errors="replace",
            )
        except subprocess.CalledProcessError:
            pass
    return (root / rel).read_text(encoding="utf-8", errors="replace")

staged_set = set(staged_files()) if staged else None

# ---------------------------------------------------------------------------
# A1. Crate 依赖方向红线
# ---------------------------------------------------------------------------
FORBIDDEN_DEPS = {
    "berry-protocol": {"tokio", "sqlx", "axum", "reqwest", "rusqlite", "tokio-tungstenite", "berry-store", "berry-hub", "berry-runner"},
    "berry-domain": {"tokio", "sqlx", "axum", "reqwest", "rusqlite", "tokio-tungstenite", "berry-store", "berry-hub", "berry-runner"},
    "berry-store": {"berry-hub", "berry-runner", "berry-client-kernel", "axum", "reqwest"},
    # W1-07 dual layer: kernel (Wasm + UniFFI) never depends on native-only
    # crates/SQLite; wasm never depends on the native layer; native never
    # depends on the shells or server crates.
    "berry-client-kernel": {
        "berry-hub", "berry-store", "berry-runner", "sqlx", "axum", "rusqlite",
        "berry-client-native", "berry-client-wasm", "berry-client-uniffi",
    },
    "berry-client-native": {
        "berry-hub", "berry-store", "berry-runner", "sqlx", "axum",
        "berry-client-wasm", "berry-client-uniffi",
    },
    "berry-client-wasm": {
        "berry-client-native", "berry-hub", "berry-store", "berry-runner",
        "sqlx", "axum", "rusqlite",
    },
    "berry-runner": {"berry-hub", "berry-store", "sqlx", "rusqlite"},
    "berry-hub": {"berry-runner", "berry-client-kernel", "berry-client-native", "berry-client-wasm", "berry-client-uniffi"},
}

def parse_cargo_deps(text: str):
    if tomllib is not None:
        data = tomllib.loads(text)
        name = data.get("package", {}).get("name", "")
        deps = set(data.get("dependencies", {}).keys())
        # Also inspect target-specific dependencies, exclude dev-dependencies.
        for target_cfg in data.get("target", {}).values():
            if isinstance(target_cfg, dict):
                deps |= set(target_cfg.get("dependencies", {}).keys())
        return name, deps
    # Minimal fallback if Python < 3.11
    name = ""
    m = re.search(r'(?m)^name\s*=\s*"([^"]+)"', text)
    if m:
        name = m.group(1)
    deps = set()
    in_deps = False
    for line in text.splitlines():
        s = line.strip()
        if s.startswith("["):
            in_deps = s == "[dependencies]" or s.endswith(".dependencies]")
            if "dev-dependencies" in s:
                in_deps = False
            continue
        if in_deps and "=" in s and not s.startswith("#"):
            deps.add(s.split("=", 1)[0].strip())
    return name, deps

cargo_paths = sorted(root.glob("rust/crates/*/Cargo.toml"))
for cargo_path in cargo_paths:
    rel = str(cargo_path.relative_to(root))
    if staged_set is not None and rel not in staged_set:
        continue
    name, deps = parse_cargo_deps(read_text(rel))
    forbidden = FORBIDDEN_DEPS.get(name, set())
    bad = sorted(deps & forbidden)
    if bad:
        errors.append(
            f"[A1 依赖红线] {rel} ({name}) 禁止依赖: {', '.join(bad)}（见 rust/docs/architecture-constitution.md G1/G4/G12）"
        )

# ---------------------------------------------------------------------------
# A2. 前端回退防呆
# ---------------------------------------------------------------------------
def check_web_guards():
    sc_rel = "web/src/components/SessionChat.tsx"
    if (root / sc_rel).exists() and (staged_set is None or sc_rel in staged_set):
        text = read_text(sc_rel)
        for token in ("hasAbortableAgentRun", "hasRunningChildAgent"):
            if token in text:
                errors.append(
                    f"[A2 前端防回退] {sc_rel} 禁止重新引入 `{token}` 覆盖 session.thinking（43f34d73 教训，见宪法 G2/G10）"
                )

    if staged_set is not None:
        web_files = [r for r in staged_set if r.startswith("web/src/") and (r.endswith(".ts") or r.endswith(".tsx"))]
    else:
        web_files = [
            str(p.relative_to(root))
            for ext in ("*.ts", "*.tsx")
            for p in (root / "web/src").rglob(ext)
            if "node_modules" not in str(p)
        ]

    for rel in web_files:
        if rel.endswith(".test.ts") or rel.endswith(".test.tsx"):
            continue
        text = read_text(rel)
        if "BEFORE_ANY_SEQ" in text:
            errors.append(
                f"[A2 前端防回退] {rel} 禁止重新引入已废弃的 `BEFORE_ANY_SEQ`（见宪法 G10）"
            )
        if "socket.io-client" in text:
            errors.append(
                f"[A2 前端防回退] {rel} 禁止重新引入已下线的 `socket.io-client`（Berry 2.1 `2.1-W2-04`）"
            )

    web_pkg = "web/package.json"
    if (root / web_pkg).exists() and (staged_set is None or web_pkg in staged_set):
        if "socket.io-client" in read_text(web_pkg):
            errors.append(
                f"[A2 前端防回退] {web_pkg} 禁止重新引入已下线的 `socket.io-client`（Berry 2.1 `2.1-W2-04`）"
            )

check_web_guards()

# ---------------------------------------------------------------------------
# A7. CI 供应链 40 位 SHA 锁守卫（Berry 2.1 `2.1-W3-03`）
# ---------------------------------------------------------------------------
def check_ci_sha_pins():
    wf_dir = root / ".github" / "workflows"
    if not wf_dir.is_dir():
        return
    pin_re = re.compile(r"uses:\s+((?:[A-Za-z0-9_.-]+/)+[A-Za-z0-9_.-]+)@([^\s#]+)")
    sha40_re = re.compile(r"^[0-9a-f]{40}$")
    for wf in sorted(wf_dir.glob("*.yml")):
        rel = str(wf.relative_to(root))
        if staged_set is not None and rel not in staged_set:
            continue
        for lineno, line in enumerate(read_text(rel).splitlines(), 1):
            if line.lstrip().startswith("#"):
                continue
            m = pin_re.search(line)
            if m and not sha40_re.match(m.group(2)):
                errors.append(
                    f"[A7 CI SHA 锁] {rel}:{lineno} 外部 Action `{m.group(1)}@{m.group(2)}` 必须锁定 40 位 commit SHA"
                )

check_ci_sha_pins()

# ---------------------------------------------------------------------------
# A7b. Rust toolchain is pinned once at the repo root and referenced by CI
# (Berry 2.2 `2.2-W0-08` / L-07).
# ---------------------------------------------------------------------------
def check_rust_toolchain_pin():
    toolchain_path = root / "rust-toolchain.toml"
    if not toolchain_path.exists():
        errors.append("[A7 工具链] 缺少根目录 rust-toolchain.toml（必须钉死精确 Rust 版本）")
        return
    text = read_text("rust-toolchain.toml")
    match = re.search(r'(?m)^channel\s*=\s*"([^"]+)"', text)
    if not match:
        errors.append("[A7 工具链] rust-toolchain.toml 缺少 channel = \"<version>\" 精确版本")
        return
    channel = match.group(1)
    for rel in ("rust-check.yml", "rust-release.yml"):
        path = f".github/workflows/{rel}"
        if not (root / path).exists():
            continue
        if staged_set is not None and path not in staged_set:
            continue
        wf_text = read_text(path)
        if f"toolchain: {channel}" not in wf_text:
            errors.append(
                f"[A7 工具链] {path} 未钉死与 rust-toolchain.toml 一致的 `toolchain: {channel}`"
            )

check_rust_toolchain_pin()

# ---------------------------------------------------------------------------
# A5. Berry 2.0 单一真源补强（dev-only testkit / 工具终态谓词）
# ---------------------------------------------------------------------------
def check_single_source_guards():
    # berry-testkit is a development-only crate: it may only appear under
    # [dev-dependencies] in any crate manifest (never linked into production
    # binaries — see rust/crates/berry-testkit/src/lib.rs).
    for cargo_path in sorted(root.glob("rust/crates/*/Cargo.toml")):
        rel = str(cargo_path.relative_to(root))
        if staged_set is not None and rel not in staged_set:
            continue
        text = read_text(rel)
        section = ""
        for line in text.splitlines():
            stripped = line.strip()
            if stripped.startswith("["):
                section = stripped
                continue
            if stripped.startswith("berry-testkit") and "dependencies" in section:
                if "dev-dependencies" not in section:
                    errors.append(
                        f"[A5 dev-only testkit] {rel} 只能在 [dev-dependencies] 引用 berry-testkit（当前在 {section}）"
                    )
    # One authoritative terminal-tool predicate: ToolStatus::is_terminal in
    # berry-protocol. No crate may reintroduce a local copy.
    if staged_set is not None:
        rs_files = [rel for rel in sorted(staged_set) if rel.startswith("rust/crates/") and rel.endswith(".rs")]
    else:
        rs_files = [
            str(p.relative_to(root))
            for p in sorted((root / "rust/crates").rglob("*.rs"))
            if "/target/" not in str(p)
        ]
    for rel in rs_files:
        if rel.endswith("/tests/" + rel.rsplit("/", 1)[-1]) or "/tests/" in rel:
            continue
        if "fn is_terminal_tool_status" in read_text(rel):
            errors.append(
                f"[A5 单一谓词] {rel} 重新定义 is_terminal_tool_status；请用 berry_protocol::ToolStatus::is_terminal()"
            )

check_single_source_guards()

# ---------------------------------------------------------------------------
# A6. Runner 适配器布局（Wave 3 / G12）
# ---------------------------------------------------------------------------
def check_adapter_layout():
    base = root / "rust/crates/berry-runner/src"
    for flavor in ("claude", "codex", "acp", "pi"):
        legacy = base / f"{flavor}.rs"
        if legacy.exists():
            errors.append(
                f"[A6 适配器布局] rust/crates/berry-runner/src/{flavor}.rs 必须迁入 adapters/{flavor}/mod.rs（见 redesign Wave 3）"
            )
        if not (base / "adapters" / flavor / "mod.rs").exists():
            errors.append(
                f"[A6 适配器布局] 缺少 rust/crates/berry-runner/src/adapters/{flavor}/mod.rs"
            )
    if not (base / "kit" / "mod.rs").exists():
        errors.append("[A6 适配器布局] 缺少 rust/crates/berry-runner/src/kit/mod.rs（共用基座边界）")
    if (base / "adapter.rs").exists():
        errors.append(
            "[A6 适配器布局] rust/crates/berry-runner/src/adapter.rs 必须位于 kit/adapter.rs（AgentAdapter trait 属于共用基座）"
        )
    if not (base / "kit" / "adapter.rs").exists():
        errors.append("[A6 适配器布局] 缺少 rust/crates/berry-runner/src/kit/adapter.rs")

check_adapter_layout()

# ---------------------------------------------------------------------------
# A3. 巨石文件生产代码棘轮
# ---------------------------------------------------------------------------
limits_path = root / "rust/scripts/architecture-limits.json"
limits_cfg = json.loads(limits_path.read_text(encoding="utf-8"))
default_cap = int(limits_cfg["default_max_prod_lines"])
overrides = limits_cfg.get("overrides", {})
if overrides:
    errors.append(
        "[A3 巨石棘轮] architecture-limits.json 禁止新增 overrides（当前 "
        + ", ".join(sorted(overrides))
        + "）；超限文件必须先拆分子模块"
    )

def rust_prod_lines(text: str) -> int:
    lines = text.splitlines()
    for i, line in enumerate(lines):
        # Only a top-level test module starts production's end: nested
        # `#[cfg(test)]` attributes on helpers inside functions must not
        # truncate the count (relay.rs had one at line 833 and was reported
        # as 832 production lines instead of 2,631).
        if re.match(r"^#\[cfg\(test\)\]", line):
            return i
    return len(lines)

def check_monolith(rel: str):
    if rel.startswith("rust/crates/") and rel.endswith(".rs"):
        if "/tests/" in rel or "/target/" in rel or "/pkg/" in rel or rel.endswith("_test.rs"):
            return
        n = rust_prod_lines(read_text(rel))
    elif rel.startswith("web/src/") and (rel.endswith(".ts") or rel.endswith(".tsx")):
        if "node_modules" in rel or "__fixtures__" in rel or "/locales/" in rel:
            return
        if rel.endswith(".test.ts") or rel.endswith(".test.tsx") or rel.endswith(".spec.ts"):
            return
        n = len(read_text(rel).splitlines())
    else:
        return
    cap = int(overrides.get(rel, default_cap))
    if n > cap:
        errors.append(
            f"[A3 巨石棘轮] {rel} 生产代码 {n} 行超过上限 {cap} 行——请先拆分子模块（见 rust/docs/development.md §4）"
        )

if staged_set is not None:
    for rel in sorted(staged_set):
        check_monolith(rel)
else:
    for p in sorted((root / "rust/crates").rglob("*.rs")):
        check_monolith(str(p.relative_to(root)))
    for ext in ("*.ts", "*.tsx"):
        for p in sorted((root / "web/src").rglob(ext)):
            check_monolith(str(p.relative_to(root)))

# ---------------------------------------------------------------------------
# A4. 核心文档相对链接完整性校验
# ---------------------------------------------------------------------------
# Berry 2.1 (`2.1-W3-03`): scan AGENTS.md + every Markdown file under rust/docs/.
DOC_FILES = ["AGENTS.md"] + sorted(
    p.relative_to(root).as_posix() for p in (root / "rust/docs").rglob("*.md")
)

LINK_RE = re.compile(r"\[[^\]]+\]\(([^)]+)\)")
for rel in DOC_FILES:
    full = root / rel
    if not full.exists():
        continue
    if staged_set is not None and rel not in staged_set:
        continue
    text = read_text(rel)
    for m in LINK_RE.finditer(text):
        target = m.group(1).strip()
        if not target or target.startswith(("http://", "https://", "mailto:", "#", "~/")):
            continue
        target_path = target.split("#", 1)[0]
        if not target_path:
            continue
        resolved = (full.parent / target_path).resolve()
        if not resolved.exists():
            errors.append(f"[A4 文档死链] {rel} 指向不存在的路径: ({target})")

if errors:
    print("FAIL: Berry 2.0 架构宪法核验未通过:", file=sys.stderr)
    for err in errors:
        print(f"  - {err}", file=sys.stderr)
    sys.exit(1)

mode = "staged" if staged else "full"
print(f"ok: Berry 2.0 架构宪法核验通过（mode={mode}，A1 依赖红线 / A2 前端防回退 / A3 巨石棘轮 / A4 文档链接 / A5 单一真源 / A6 适配器布局）")
PYEOF
