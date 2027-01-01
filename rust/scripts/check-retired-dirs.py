#!/usr/bin/env python3
"""Berry 2.2 W0-08 retired-directory guard.

Verifies every root listed in rust/scripts/retired-dirs.json:
  1. the directory itself does not exist in the tree, and
  2. runtime/build code, scripts and CI workflows contain zero references to it.

Docs/plans are excluded (they record history). Markdown/test fixtures are
excluded for the same reason; a retired tree must not be imported by shipped
code. Supports --self-test.
"""

from __future__ import annotations

import json
import pathlib
import re
import subprocess
import sys
import tempfile


def tracked_files(root: pathlib.Path) -> list[str]:
    out = subprocess.check_output(["git", "-C", str(root), "ls-files"], text=True)
    return [line for line in out.splitlines() if line]


def scanned(path: str) -> bool:
    if path.endswith(".md"):
        return False
    if path.endswith((".test.ts", ".test.tsx", ".spec.ts", "Test.kt")):
        return False
    if path.startswith(("rust/docs/", "docs/", "website/")):
        return False
    if (
        "/tests/" in path
        or "/test/" in path
        or "/__fixtures__/" in path
        or "/fixtures/" in path
        or "/node_modules/" in path
        or "androidTest/" in path
        or path.startswith(("e2e/", "ios/scripts/"))
    ):
        return False
    if path in ("rust/scripts/retired-dirs.json", "rust/scripts/check-retired-dirs.py"):
        return False
    return path.startswith(
        (
            "rust/crates/",
            "rust/deploy/",
            "rust/scripts/",
            "web/src/",
            "web/scripts/",
            "scripts/",
            ".github/workflows/",
        )
    ) or path in ("package.json", "install.sh", "bunfig.toml")


def check(root: pathlib.Path) -> list[str]:
    config = json.loads((root / "rust/scripts/retired-dirs.json").read_text(encoding="utf-8"))
    retired = config.get("retired", [])
    failures: list[str] = []
    for name in retired:
        target = root / name
        if target.exists():
            failures.append(f"retired directory still exists: {name}/")
    if not retired:
        return failures
    pattern = re.compile(
        r"(?<![A-Za-z0-9_./-])("
        + "|".join(re.escape(n) for n in retired)
        + r")/(?:src|tests?|scripts|server|package\.json|tsconfig|startHub|\.[A-Za-z])"
    )
    for rel in tracked_files(root):
        if not scanned(rel):
            continue
        text = (root / rel).read_text(encoding="utf-8", errors="replace")
        for lineno, line in enumerate(text.splitlines(), 1):
            stripped = line.lstrip()
            if stripped.startswith(("//", "/*", "*", "#", "<!--", "--", ";", '"""', "'''", "notes:")):
                continue
            if pattern.search(line):
                failures.append(f"reference to retired directory in {rel}:{lineno}: {line.strip()[:120]}")
    return failures


def self_test() -> int:
    with tempfile.TemporaryDirectory(prefix="berry-retired-") as tmp:
        root = pathlib.Path(tmp)
        subprocess.check_call(["git", "-C", tmp, "init", "-q"])
        (root / "rust/scripts").mkdir(parents=True)
        (root / "rust/scripts/retired-dirs.json").write_text(
            json.dumps({"retired": ["oldstack"]}), encoding="utf-8"
        )
        (root / "rust/crates/demo/src").mkdir(parents=True)
        (root / "rust/crates/demo/src/lib.rs").write_text("fn ok() {}\n", encoding="utf-8")
        subprocess.check_call(["git", "-C", tmp, "add", "."])
        if check(root):
            print("self-test: clean tree rejected", file=sys.stderr)
            return 1
        (root / "rust/crates/demo/src/lib.rs").write_text(
            'use "oldstack/src/x.ts";\n', encoding="utf-8"
        )
        if not check(root):
            print("self-test: reference to retired directory passed", file=sys.stderr)
            return 1
        (root / "oldstack").mkdir()
        if not check(root):
            print("self-test: existing retired directory passed", file=sys.stderr)
            return 1
    print("ok: check-retired-dirs self-test passed (clean ok, reference rejected, existing dir rejected)")
    return 0


def main() -> int:
    if len(sys.argv) > 1 and sys.argv[1] == "--self-test":
        return self_test()
    root = pathlib.Path(
        subprocess.check_output(["git", "rev-parse", "--show-toplevel"], text=True).strip()
    )
    failures = check(root)
    if failures:
        for failure in failures[:40]:
            print(f"FAIL: [retired-dirs] {failure}", file=sys.stderr)
        if len(failures) > 40:
            print(f"FAIL: [retired-dirs] ... and {len(failures) - 40} more", file=sys.stderr)
        return 1
    config = json.loads((root / "rust/scripts/retired-dirs.json").read_text(encoding="utf-8"))
    print(f"ok: [retired-dirs] 0 files / 0 references for {len(config.get('retired', []))} retired roots")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
