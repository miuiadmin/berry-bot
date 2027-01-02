#!/usr/bin/env bash
# Berry 2.2 W1-02/W1-07 browser Wasm size budget gate.
# Final W1-07 integrated budget (6 presenters + TimelinePatch):
#   raw <= 1,800,000 B / gzip-9 <= 532,480 B (520 KiB).
# W1-02 bare core remains <= 420 KiB; single PR net gzip growth is capped at
# 20 KiB (pass --base <previous.wasm> or set BERRY_WASM_BASE_WASM to enable).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
WASM="$ROOT/rust/crates/berry-client-wasm/pkg/berry_client_wasm_bg.wasm"
MAX_RAW="${BERRY_WASM_MAX_RAW_BYTES:-1800000}"
MAX_GZIP="${BERRY_WASM_MAX_GZIP_BYTES:-532480}"
MAX_PR_DELTA_GZIP="${BERRY_WASM_MAX_PR_DELTA_GZIP_BYTES:-20480}"
BASE_WASM="${BERRY_WASM_BASE_WASM:-}"

while [ "$#" -gt 0 ]; do
    case "$1" in
        --wasm) WASM="$2"; shift 2 ;;
        --base) BASE_WASM="$2"; shift 2 ;;
        -h|--help)
            sed -n '2,8p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
            exit 0
            ;;
        *) echo "check-wasm-size.sh: unknown argument: $1" >&2; exit 2 ;;
    esac
done

if [ ! -f "$WASM" ]; then
    echo "FAIL: missing wasm artifact at $WASM" >&2
    exit 1
fi

RAW="$(wc -c < "$WASM" | tr -d ' ')"
GZIP="$(gzip -9 -c "$WASM" | wc -c | tr -d ' ')"

if [ "$RAW" -gt "$MAX_RAW" ]; then
    echo "FAIL: wasm raw size ${RAW}B exceeds W1-02/W1-07 budget ${MAX_RAW}B" >&2
    exit 1
fi
if [ "$GZIP" -gt "$MAX_GZIP" ]; then
    echo "FAIL: wasm gzip size ${GZIP}B exceeds W1-07 final budget ${MAX_GZIP}B (520 KiB)" >&2
    exit 1
fi

DELTA_NOTE=""
if [ -n "$BASE_WASM" ]; then
    if [ ! -f "$BASE_WASM" ]; then
        echo "FAIL: baseline wasm for PR delta check not found: $BASE_WASM" >&2
        exit 1
    fi
    BASE_GZIP="$(gzip -9 -c "$BASE_WASM" | wc -c | tr -d ' ')"
    DELTA=$((GZIP - BASE_GZIP))
    if [ "$DELTA" -gt "$MAX_PR_DELTA_GZIP" ]; then
        echo "FAIL: wasm gzip grew by ${DELTA}B (${BASE_GZIP}B -> ${GZIP}B), exceeding single-PR budget ${MAX_PR_DELTA_GZIP}B (20 KiB)" >&2
        exit 1
    fi
    DELTA_NOTE=", pr-delta=${DELTA}B (base=${BASE_GZIP}B <= ${MAX_PR_DELTA_GZIP}B)"
fi

echo "ok: [wasm-size] W1-02/W1-07 budget passed (raw=${RAW}B <= ${MAX_RAW}B, gzip=${GZIP}B <= ${MAX_GZIP}B${DELTA_NOTE})"
