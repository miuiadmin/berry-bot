#!/usr/bin/env bash
# Berry 2.0 W6-10 / 2.2-W0-08：BERRY_* 环境变量文档核对与自动生成（check.sh 第 4b 步）。
#
#   bash rust/scripts/check-env-docs.sh              # 核验 env-vars.gen.md 新鲜度 + 文档覆盖
#   bash rust/scripts/check-env-docs.sh --generate   # 由生产源码重新生成 rust/docs/env-vars.gen.md
#   bash rust/scripts/check-env-docs.sh --self-test  # 自测：忽略 env_remove、捕获未登记变量
#
# 规则：生产源码（rust/crates/*/src/**/*.rs，顶层 `#[cfg(test)]` 之前、排除测试 mock 二进制）
# 里出现的每个 `BERRY_*` 环境变量字面量，必须在运维可读文档里至少出现过一次：
#   - rust/docs/**/*.md（不含生成物 env-vars.gen.md 本身）
#   - rust/README.md、AGENTS.md、docs/README.md
#   - rust/deploy/README.md 与 rust/deploy/env/*.example
# 生成物 `rust/docs/env-vars.gen.md` 由代码字面量派生（源码来源 + architecture.md §4 说明），
# 默认检查会比对生成物是否与当前源码一致；新增变量时补说明并 `--generate`。
# `.env_remove("BERRY_...")` 里的字面量是被移除而不是读取的变量，不进入登记表。
#
# 退出码：0 = 全部已登记且生成物最新；1 = 有未登记变量或生成物过期。
set -euo pipefail

ROOT="$(git rev-parse --show-toplevel 2>/dev/null || (cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd))"

exec python3 - "$ROOT" "$@" <<'PYEOF'
import pathlib
import re
import sys
import tempfile

root = pathlib.Path(sys.argv[1]).resolve()
args = sys.argv[2:]
mode = args[0] if args else "--check"
if mode not in ("--check", "--generate", "--self-test"):
    print(f"check-env-docs: unknown argument {mode}", file=sys.stderr)
    sys.exit(2)

literal = re.compile(r'"(BERRY_[A-Z][A-Z0-9_]+)"')
generated_name = "env-vars.gen.md"


def extract(rust_root: pathlib.Path) -> dict[str, set[str]]:
    envs: dict[str, set[str]] = {}
    for path in sorted((rust_root / "crates").rglob("*.rs")):
        rel = path.relative_to(rust_root.parent).as_posix()
        if "/tests/" in rel or path.name.startswith("berry-test-mock"):
            continue
        if "/src/" not in rel:
            continue
        text = path.read_text(encoding="utf-8", errors="replace")
        cut = re.search(r"(?m)^#\[cfg\(test\)\]", text)
        prod = text[: cut.start()] if cut else text
        for line in prod.splitlines():
            if "env_remove" in line:
                continue
            for match in literal.finditer(line):
                name = match.group(1)
                if name.endswith("_"):
                    continue
                envs.setdefault(name, set()).add(rel)
    return envs


def descriptions(rust_root: pathlib.Path) -> dict[str, str]:
    arch = rust_root / "docs" / "architecture.md"
    if not arch.exists():
        return {}
    rows: dict[str, str] = {}
    row = re.compile(r"^\|\s*`(BERRY_[A-Z0-9_<>]+)`\s*\|\s*(.*?)\s*\|\s*(.*?)\s*\|$")
    for line in arch.read_text(encoding="utf-8", errors="replace").splitlines():
        m = row.match(line)
        if m:
            rows[m.group(1)] = m.group(3).strip()
    return rows


def render(rust_root: pathlib.Path, envs: dict[str, set[str]]) -> str:
    desc = descriptions(rust_root)
    lines = [
        "# BERRY_* 环境变量总表（生成物，勿手改）",
        "",
        "> 生成：`bash rust/scripts/check-env-docs.sh --generate`（来源：生产源码中的 `BERRY_*` 字面量；",
        "> `.env_remove(\"BERRY_...\")` 等被移除变量的字面量不计入）。",
        "> 变量说明以 `rust/docs/architecture.md` §4 为准；新增变量请同步补说明后重新生成。",
        "",
        "| 变量 | 生产源码来源 | 说明 |",
        "|---|---|---|",
    ]
    for name in sorted(envs):
        sources = ", ".join(f"`{p}`" for p in sorted(envs[name])[:3])
        if len(envs[name]) > 3:
            sources += f" 等 {len(envs[name])} 处"
        note = desc.get(name, "（待补：写入 `rust/docs/architecture.md` §4 后重跑 --generate）")
        note = note.replace("|", "\\|")
        lines.append(f"| `{name}` | {sources} | {note} |")
    lines.append("")
    return "\n".join(lines)


def corpus_paths(root: pathlib.Path) -> list[pathlib.Path]:
    rust_root = root / "rust"
    paths: list[pathlib.Path] = []
    docs_dir = rust_root / "docs"
    if docs_dir.is_dir():
        paths.extend(p for p in docs_dir.rglob("*.md") if p.name != generated_name)
    for extra in ("rust/README.md", "AGENTS.md", "docs/README.md", "rust/deploy/README.md"):
        p = root / extra
        if p.exists():
            paths.append(p)
    env_dir = rust_root / "deploy" / "env"
    if env_dir.is_dir():
        paths.extend(p for p in env_dir.rglob("*") if p.is_file())
    return paths


def self_test() -> int:
    with tempfile.TemporaryDirectory(prefix="berry-env-docs-") as tmp:
        root_tmp = pathlib.Path(tmp)
        rust_root = root_tmp / "rust"
        src = rust_root / "crates" / "demo" / "src"
        src.mkdir(parents=True)
        (src / "lib.rs").write_text(
            'fn f() { let _ = std::env::var("BERRY_USED_VAR"); }\n'
            'fn g(cmd: &mut std::process::Command) { cmd.env_remove("BERRY_REMOVED_VAR"); }\n'
            '#[cfg(test)]\nmod tests { fn t() { let _ = std::env::var("BERRY_TEST_ONLY"); } }\n',
            encoding="utf-8",
        )
        (rust_root / "docs").mkdir(parents=True)
        (rust_root / "docs" / "architecture.md").write_text(
            "| `BERRY_USED_VAR` | `1` | used var description |\n"
            "| `BERRY_REMOVED_VAR` | — | removed var description |\n",
            encoding="utf-8",
        )
        envs = extract(rust_root)
        if sorted(envs) != ["BERRY_USED_VAR"]:
            print(f"self-test: expected only BERRY_USED_VAR, got {sorted(envs)}", file=sys.stderr)
            return 1
        rendered = render(rust_root, envs)
        if "used var description" not in rendered or "BERRY_REMOVED_VAR" in rendered:
            print("self-test: generated doc ignored env_remove/description rules", file=sys.stderr)
            return 1
        if "BERRY_TEST_ONLY" in rendered:
            print("self-test: generated doc included test-only variable", file=sys.stderr)
            return 1
    print("ok: check-env-docs self-test passed (env_remove ignored, test cut, description merged)")
    return 0


if mode == "--self-test":
    sys.exit(self_test())

rust_root = root / "rust"
envs = extract(rust_root)
rendered = render(rust_root, envs)
generated_path = rust_root / "docs" / generated_name
if mode == "--generate":
    generated_path.parent.mkdir(parents=True, exist_ok=True)
    generated_path.write_text(rendered, encoding="utf-8")
    print(f"ok: [env-docs] 已生成 {generated_path.relative_to(root)}（{len(envs)} 个变量）")
    sys.exit(0)

corpus = "\n".join(p.read_text(encoding="utf-8", errors="replace") for p in corpus_paths(root))
missing = sorted(name for name in envs if name not in corpus)
if missing:
    print(
        f"FAIL: [env-docs] {len(missing)} 个 BERRY_* 环境变量未在文档登记"
        "（rust/docs、README/AGENTS、deploy/env）：",
        file=sys.stderr,
    )
    for name in missing:
        sources = ", ".join(sorted(envs[name])[:3])
        print(f"  - {name}  <- {sources}", file=sys.stderr)
    print(
        "  请补到 rust/docs/architecture.md §4 环境变量总表对应分组，然后运行 "
        "bash rust/scripts/check-env-docs.sh --generate 重生成 env-vars.gen.md。",
        file=sys.stderr,
    )
    sys.exit(1)

if not generated_path.exists():
    print(
        "FAIL: [env-docs] rust/docs/env-vars.gen.md 不存在；运行 "
        "bash rust/scripts/check-env-docs.sh --generate",
        file=sys.stderr,
    )
    sys.exit(1)
current = generated_path.read_text(encoding="utf-8", errors="replace")
if current != rendered:
    print(
        "FAIL: [env-docs] rust/docs/env-vars.gen.md 与当前源码不一致（已过期）；运行 "
        "bash rust/scripts/check-env-docs.sh --generate",
        file=sys.stderr,
    )
    sys.exit(1)

print(f"ok: [env-docs] {len(envs)} 个 BERRY_* 环境变量均已在文档登记，env-vars.gen.md 最新")
PYEOF