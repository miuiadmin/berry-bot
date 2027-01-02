#!/usr/bin/env bash
# Berry 2.2 W1-02/W1-07 browser Wasm size budget gate.
# W1-02 bare core: raw <= 1,600,000 B / gzip <= 430,080 B (420 KiB).
# Interim integrated W1-07 presenters ceiling: raw <= 2,200,000 B / gzip <= 600,000 B;
# the final <=520 KiB presenter target remains tracked as a follow-up compression slice.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
WASM="$ROOT/rust/crates/berry-client-wasm/pkg/berry_client_wasm_bg.wasm"
MAX_RAW="${BERRY_WASM_MAX_RAW_BYTES:-2200000}"
MAX_GZIP="${BERRY_WASM_MAX_GZIP_BYTES:-600000}"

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
    echo "FAIL: wasm gzip size ${GZIP}B exceeds W1-02/W1-07 budget ${MAX_GZIP}B" >&2
    exit 1
fi

echo "ok: [wasm-size] W1-02/W1-07 budget passed (raw=${RAW}B <= ${MAX_RAW}B, gzip=${GZIP}B <= ${MAX_GZIP}B)"
