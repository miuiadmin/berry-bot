#!/usr/bin/env bash
# 2.2-W2-07 / P11: run the 5x200 MiB concurrent-download RSS stress gate
# (`tests/files_rss_stress.rs`) and print its measured receipt.
#
#   bash rust/scripts/files-rss-stress.sh           # auto-detect 127.0.0.1:33307/33306
#   bash rust/scripts/files-rss-stress.sh --out F   # also write the receipt line to F
#
# Skips cleanly (exit 0 with a `skip:` line on stderr) when no MySQL is
# reachable, matching the repo convention for DB-backed tests. Set
# BERRY_TEST_MYSQL_URL to point at a test database explicitly.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR/.."

OUT=""
while [ "$#" -gt 0 ]; do
    case "$1" in
        --out)
            OUT="${2:?--out needs a file path}"
            shift 2
            ;;
        -h|--help)
            sed -n '2,11p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
            exit 0
            ;;
        *)
            echo "files-rss-stress.sh: unknown argument: $1" >&2
            exit 2
            ;;
    esac
done

if [ -z "${BERRY_TEST_MYSQL_URL:-}" ]; then
    for port in 33307 33306; do
        if (exec 3<>"/dev/tcp/127.0.0.1/${port}") >/dev/null 2>&1; then
            export BERRY_TEST_MYSQL_URL="mysql://root:root@127.0.0.1:${port}/berry_test"
            break
        fi
    done
fi
if [ -z "${BERRY_TEST_MYSQL_URL:-}" ]; then
    echo "skip: no MySQL test database (set BERRY_TEST_MYSQL_URL) — W2-07 RSS stress gate not run" >&2
    exit 0
fi

export BERRY_FILES_RSS_STRESS=1
export BERRY_TEST_REQUIRE_DB=1
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-/tmp/berry-target-wf4-p7b}"

LOG="$(mktemp "${TMPDIR:-/tmp}/w2-07-rss.XXXXXX")"
trap 'rm -f "$LOG"' EXIT
cargo test -p berry-hub --test files_rss_stress -- --nocapture --test-threads=1 2>&1 | tee "$LOG"

line="$(grep -E 'RSS_RECEIPT W2-07 ' "$LOG" | tail -1 | sed 's/^.*RSS_RECEIPT/RSS_RECEIPT/' || true)"
if [ -z "$line" ]; then
    echo "FAIL: no RSS_RECEIPT line emitted; the stress gate did not run" >&2
    exit 1
fi
if [ -n "$OUT" ]; then
    printf '%s\n' "$line" > "$OUT"
fi
printf '%s\n' "$line"
