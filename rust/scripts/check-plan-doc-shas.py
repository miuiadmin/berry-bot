#!/usr/bin/env python3
"""Berry 2.2 W0-08 plan-document SHA reachability guard.

Every commit hash cited in rust/docs/plans/*.md (backticked 7–40 hex token)
must resolve to a commit in the repository history. Keeps plan/ledger evidence
links honest and catches typos or hashes from unmerged branches.
"""

from __future__ import annotations

import pathlib
import re
import subprocess
import sys
import tempfile

SHA_TOKEN = re.compile(r"`([0-9a-f]{7,40})(?:…|\.\.\.)?`")


def shas_in(text: str) -> list[tuple[int, str]]:
    found: list[tuple[int, str]] = []
    for lineno, line in enumerate(text.splitlines(), 1):
        for match in SHA_TOKEN.finditer(line):
            token = match.group(1)
            # Ignore pure numeric/version-looking or schema hashes that are
            # not commit references; only 7-12 hex commit abbreviations and
            # full 40-hex commits are considered (64-hex sha256 is never 40).
            if len(token) in range(7, 13) or len(token) == 40:
                found.append((lineno, token))
    return found


def has_commit(root: pathlib.Path, token: str) -> bool:
    return subprocess.run(
        ["git", "-C", str(root), "cat-file", "-e", f"{token}^{{commit}}"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    ).returncode == 0


def check(root: pathlib.Path) -> tuple[int, list[str]]:
    plans = root / "rust" / "docs" / "plans"
    cited = 0
    failures: list[str] = []
    for path in sorted(plans.glob("*.md")):
        for lineno, token in shas_in(path.read_text(encoding="utf-8", errors="replace")):
            cited += 1
            if not has_commit(root, token):
                failures.append(f"{path.relative_to(root)}:{lineno}: commit `{token}` not reachable")
    return cited, failures


def self_test() -> int:
    with tempfile.TemporaryDirectory(prefix="berry-plan-shas-") as tmp:
        root = pathlib.Path(tmp)
        subprocess.check_call(["git", "-C", tmp, "init", "-q"])
        subprocess.check_call(["git", "-C", tmp, "config", "user.email", "t@e"])
        subprocess.check_call(["git", "-C", tmp, "config", "user.name", "T"])
        (root / "a.txt").write_text("x\n", encoding="utf-8")
        subprocess.check_call(["git", "-C", tmp, "add", "."])
        subprocess.check_call(["git", "-C", tmp, "commit", "-q", "-m", "base"])
        sha = subprocess.check_output(["git", "-C", tmp, "rev-parse", "--short=8", "HEAD"], text=True).strip()
        plans = root / "rust/docs/plans"
        plans.mkdir(parents=True)
        (plans / "doc.md").write_text(f"commit `{sha}` and missing `deadbeef1`\n", encoding="utf-8")
        cited, failures = check(root)
        if cited != 2 or len(failures) != 1:
            print(f"self-test: expected 2 cited / 1 failure, got {cited} / {failures}", file=sys.stderr)
            return 1
        (plans / "doc.md").write_text(
            f"commit `{sha}` and `{'0' * 40}`\n", encoding="utf-8"
        )
        _, failures = check(root)
        if len(failures) != 1:
            print(f"self-test: full 40-hex unresolved should fail once: {failures}", file=sys.stderr)
            return 1
    print("ok: check-plan-doc-shas self-test passed (reachable accepted, missing rejected)")
    return 0


def main() -> int:
    if len(sys.argv) > 1 and sys.argv[1] == "--self-test":
        return self_test()
    root = pathlib.Path(
        subprocess.check_output(["git", "rev-parse", "--show-toplevel"], text=True).strip()
    )
    if subprocess.check_output(
        ["git", "-C", str(root), "rev-parse", "--is-shallow-repository"], text=True
    ).strip() == "true":
        print("FAIL: [plan-shas] shallow clone cannot verify history; checkout fetch-depth: 0", file=sys.stderr)
        return 1
    cited, failures = check(root)
    if failures:
        for failure in failures[:40]:
            print(f"FAIL: [plan-shas] {failure}", file=sys.stderr)
        if len(failures) > 40:
            print(f"FAIL: [plan-shas] ... and {len(failures) - 40} more", file=sys.stderr)
        return 1
    print(f"ok: [plan-shas] {cited} cited commit hashes in rust/docs/plans are reachable")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
