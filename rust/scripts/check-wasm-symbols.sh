#!/usr/bin/env bash
# Berry 2.2 W1-02/W1-07 Wasm symbol budget gate (offline twiggy equivalent).
#
# Reads the raw `wasm32-unknown-unknown` artifact (still carries the `name`
# custom section) and enforces:
#   - `ContentDeserializer` = 0 B
#   - no `SessionView` / `StateChange` Deserialize in Wasm (presenters read
#     live Rust state; StateChange[] is hand-scanned)
#   - no `PushDecoder` E2E code in Wasm (native-only presenter)
#   - per-presenter symbol budgets (ratchet ceilings, raw code bytes)
#   - total presenter symbol budget
#
# The raw artifact is built by `cargo build -p berry-client-wasm --target
# wasm32-unknown-unknown --profile wasm-release`; when missing, this script
# builds it (offline, no wasm-bindgen CLI needed).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
WASM="${BERRY_WASM_RAW:-}"

while [ "$#" -gt 0 ]; do
    case "$1" in
        --wasm) WASM="$2"; shift 2 ;;
        -h|--help)
            sed -n '2,16p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
            exit 0
            ;;
        *) echo "check-wasm-symbols.sh: unknown argument: $1" >&2; exit 2 ;;
    esac
done

if [ -z "$WASM" ]; then
    TARGET_DIR="${CARGO_TARGET_DIR:-$ROOT/rust/target}"
    WASM="$TARGET_DIR/wasm32-unknown-unknown/wasm-release/berry_client_wasm.wasm"
fi

if [ ! -f "$WASM" ]; then
    echo "info: [wasm-symbols] raw artifact missing at $WASM — building wasm-release..."
    (cd "$ROOT/rust" && CARGO_TARGET_DIR="$TARGET_DIR" cargo build --locked -p berry-client-wasm --target wasm32-unknown-unknown --profile wasm-release >/dev/null)
fi

python3 - "$WASM" <<'PYEOF'
import collections
import re
import sys

path = sys.argv[1]
data = open(path, "rb").read()
if data[:8] != b"\x00asm\x01\x00\x00\x00":
    sys.exit(f"FAIL: [wasm-symbols] not a wasm module: {path}")

def leb(d, i):
    result = 0
    shift = 0
    while True:
        b = d[i]
        i += 1
        result |= (b & 0x7F) << shift
        if not b & 0x80:
            return result, i
        shift += 7

sizes = []
names = {}
import_funcs = 0
i = 8
while i < len(data):
    sid = data[i]
    i += 1
    size, i = leb(data, i)
    end = i + size
    if sid == 2:  # imports: count function imports
        j = i
        count, j = leb(data, j)
        for _ in range(count):
            l, j = leb(data, j)
            j += l
            l, j = leb(data, j)
            j += l
            kind = data[j]
            j += 1
            if kind == 0:
                _, j = leb(data, j)
                import_funcs += 1
            elif kind == 1:
                j += 1
                flags, j = leb(data, j)
                if flags & 1:
                    _, j = leb(data, j)
            elif kind == 2:
                flags, j = leb(data, j)
                if flags & 1:
                    _, j = leb(data, j)
            elif kind == 3:
                j += 2
            elif kind == 4:
                _, j = leb(data, j)
                _, j = leb(data, j)
    elif sid == 0:  # custom section: name subsection 1 = function names
        j = i
        l, j = leb(data, j)
        sec_name = data[j : j + l].decode("utf8", "replace")
        j += l
        if sec_name == "name":
            while j < end:
                sub = data[j]
                j += 1
                sub_size, j = leb(data, j)
                sub_end = j + sub_size
                if sub == 1:
                    count, j = leb(data, j)
                    for _ in range(count):
                        idx, j = leb(data, j)
                        l2, j = leb(data, j)
                        names[idx] = data[j : j + l2].decode("utf8", "replace")
                        j += l2
                j = sub_end
    elif sid == 10:  # code section: function body sizes
        j = i
        count, j = leb(data, j)
        for _ in range(count):
            body, j = leb(data, j)
            sizes.append(body)
            j += body
    i = end

if not sizes:
    sys.exit("FAIL: [wasm-symbols] no code section found")

items = [(names.get(import_funcs + k, f"func{k}"), sz) for k, sz in enumerate(sizes)]
total = sum(sz for _, sz in items)
errors = []

def sum_matching(pred):
    return sum(sz for name, sz in items if pred(name))

def has_type(name, ty):
    # v0 mangling encodes paths as `<len><ident>` (e.g. `11SessionView`).
    return f"{len(ty)}{ty}" in name

def is_deser(name):
    return "2de" in name or "Deserialize" in name or "deserialize" in name or "visit_content" in name

content_de = sum_matching(lambda n: "ContentDeserializer" in n)
if content_de != 0:
    errors.append(f"ContentDeserializer must be 0 B, found {content_de} B")
for ty in ("SessionView", "StateChange"):
    bad = sum_matching(lambda n, ty=ty: has_type(n, ty) and is_deser(n))
    if bad != 0:
        errors.append(f"wasm must not deserialize {ty} (found {bad} B of serde de symbols)")
push_decoder = sum_matching(lambda n: has_type(n, "PushDecoder") or "PushPayload" in n)
if push_decoder != 0:
    errors.append(f"PushDecoder/PushPayload must stay out of wasm (found {push_decoder} B)")

# Per-presenter symbol budgets (raw code bytes, ratchet ceilings).
# W1-07 final measured: timeline=53,397 sidebar=44,641 composer=20,374
# drafts=24,564 interaction=23,806 push=2,767 api=8,869 (shared serde wrappers
# included under each module path). Keep <=10% headroom; only tighten.
PRESENTER_BUDGETS = {
    "timeline": ("presenters8timeline", 60_000),
    "sidebar": ("presenters7sidebar", 50_000),
    "composer": ("presenters8composer", 24_000),
    "drafts": ("presenters6drafts", 28_000),
    "interaction": ("presenters11interaction", 28_000),
    "push": ("presenters4push", 5_000),
    "api": ("presenters3api", 12_000),
}
presenter_total = 0
report = []
for label, (token, budget) in PRESENTER_BUDGETS.items():
    used = sum_matching(lambda n, token=token: token in n)
    presenter_total += used
    report.append(f"{label}={used}B/{budget}B")
    if used > budget:
        errors.append(f"presenter `{label}` symbols {used} B exceed budget {budget} B")
PRESENTER_TOTAL_BUDGET = 200_000
if presenter_total > PRESENTER_TOTAL_BUDGET:
    errors.append(f"presenter symbols total {presenter_total} B exceed budget {PRESENTER_TOTAL_BUDGET} B")
if sum_matching(lambda n: "presenters" in n) > PRESENTER_TOTAL_BUDGET:
    errors.append(f"presenters::* symbols exceed budget {PRESENTER_TOTAL_BUDGET} B")

if errors:
    print("FAIL: [wasm-symbols] symbol budget gate failed:", file=sys.stderr)
    for err in errors:
        print(f"  - {err}", file=sys.stderr)
    sys.exit(1)

print(
    "ok: [wasm-symbols] code={}B ContentDeserializer=0B SessionView-de=0B StateChange-de=0B "
    "presenters=[{}] total={}B <= {}B".format(
        total, " ".join(report), presenter_total, PRESENTER_TOTAL_BUDGET
    )
)
PYEOF
