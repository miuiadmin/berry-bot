#!/usr/bin/env bash
# Verify root VERSION matches rust/Cargo.toml [workspace.package].version and web/package.json version.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"

ROOT_VER="$(tr -d ' \t\r\n' < "$REPO_DIR/VERSION")"
[ -n "$ROOT_VER" ] || { echo "✗ VERSION file is empty" >&2; exit 1; }

CARGO_VER="$(python3 - "$REPO_DIR/rust/Cargo.toml" <<'PY'
import re, sys
text = open(sys.argv[1], encoding="utf-8").read()
m = re.search(r'\[workspace\.package\][\s\S]*?^version\s*=\s*["\']([^"\']+)["\']', text, re.M)
assert m, "workspace.package.version not found"
print(m.group(1))
PY
)"

WEB_VER="$(python3 - "$REPO_DIR/web/package.json" <<'PY'
import json, sys
print(json.load(open(sys.argv[1], encoding="utf-8"))["version"])
PY
)"

if [ "$ROOT_VER" != "$CARGO_VER" ] || [ "$ROOT_VER" != "$WEB_VER" ]; then
  echo "✗ version mismatch: VERSION=$ROOT_VER rust/Cargo.toml=$CARGO_VER web/package.json=$WEB_VER" >&2
  exit 1
fi

echo "ok: [version-sync] VERSION=$ROOT_VER matches rust/Cargo.toml and web/package.json"
