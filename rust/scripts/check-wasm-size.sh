#!/usr/bin/env bash
# Berry 2.1 D10 (2.1-W1-03) browser Wasm artifact size budget gate (ratcheted):
#   raw  <= 2,400,000 bytes (~2.29 MiB)
#   gzip <=   583,680 bytes (570 KiB)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
WASM="$ROOT/rust/crates/berry-client-wasm/pkg/berry_client_wasm_bg.wasm"
MAX_RAW="${BERRY_WASM_MAX_RAW_BYTES:-2400000}"
MAX_GZIP="${BERRY_WASM_MAX_GZIP_BYTES:-583680}"

if [ ! -f "$WASM" ]; then
    echo "FAIL: missing wasm artifact at $WASM" >&2
    exit 1
fi

RAW="$(wc -c < "$WASM" | tr -d ' ')"
GZIP="$(gzip -9 -c "$WASM" | wc -c | tr -d ' ')"

if [ "$RAW" -gt "$MAX_RAW" ]; then
    echo "FAIL: wasm raw size ${RAW}B exceeds D10 budget ${MAX_RAW}B" >&2
    exit 1
fi
if [ "$GZIP" -gt "$MAX_GZIP" ]; then
    echo "FAIL: wasm gzip size ${GZIP}B exceeds D10 budget ${MAX_GZIP}B" >&2
    exit 1
fi

echo "ok: [wasm-size] D10 budget passed (raw=${RAW}B <= ${MAX_RAW}B, gzip=${GZIP}B <= ${MAX_GZIP}B)"
