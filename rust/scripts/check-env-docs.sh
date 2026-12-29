#!/usr/bin/env bash
# Berry 2.0 W6-10 / 架构宪法 G11：BERRY_* 环境变量文档核对（check.sh 第 4b 步）。
#
# 规则：生产源码（rust/crates/*/src/**/*.rs，#[cfg(test)] 之前、排除测试 mock 二进制）里
# 出现的每个 `BERRY_*` 环境变量字面量，必须在运维可读文档里至少出现过一次：
#   - rust/docs/**/*.md
#   - rust/README.md、AGENTS.md、docs/README.md
#   - rust/deploy/README.md 与 rust/deploy/env/*.example
#
# 这样新增环境变量时同一提交必须补文档（architecture.md §4 环境变量总表），
# 杜绝"代码能读、文档没写"的暗门。动态前缀（如 `BERRY_DSH_KEY_` 这种以 `_` 结尾的
# 模板字面量）过在源码里出现即跳过。
#
# 退出码：0 = 全部已登记；1 = 有未登记变量（列出变量名与出处文件）。
set -euo pipefail

ROOT="$(git rev-parse --show-toplevel 2>/dev/null || (cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd))"

exec python3 - "$ROOT" <<'PYEOF'
import pathlib
import re
import sys

root = pathlib.Path(sys.argv[1]).resolve()
rust = root / "rust"

literal = re.compile(r'"(BERRY_[A-Z][A-Z0-9_]+)"')

envs: dict[str, set[str]] = {}
for path in sorted((rust / "crates").rglob("*.rs")):
    rel = path.relative_to(root).as_posix()
    if "/tests/" in rel or path.name.startswith("berry-test-mock"):
        continue
    if "/src/" not in rel:
        continue
    text = path.read_text(encoding="utf-8", errors="replace")
    cut = text.find("#[cfg(test)]")
    prod = text[:cut] if cut >= 0 else text
    for match in literal.finditer(prod):
        name = match.group(1)
        if name.endswith("_"):
            continue
        envs.setdefault(name, set()).add(rel)

corpus_paths: list[pathlib.Path] = []
docs_dir = rust / "docs"
if docs_dir.is_dir():
    corpus_paths.extend(docs_dir.rglob("*.md"))
for extra in ("rust/README.md", "AGENTS.md", "docs/README.md", "rust/deploy/README.md"):
    p = root / extra
    if p.exists():
        corpus_paths.append(p)
env_dir = rust / "deploy" / "env"
if env_dir.is_dir():
    corpus_paths.extend(p for p in env_dir.rglob("*") if p.is_file())

corpus = "\n".join(
    p.read_text(encoding="utf-8", errors="replace") for p in corpus_paths
)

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
        "  请补到 rust/docs/architecture.md §4 环境变量总表对应分组后重跑。",
        file=sys.stderr,
    )
    sys.exit(1)

print(f"ok: [env-docs] {len(envs)} 个 BERRY_* 环境变量均已在文档登记")
PYEOF
