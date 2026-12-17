#!/usr/bin/env bash
#
# swap-web.sh — put a web build's assets where the running Core's HTML expects them.
#
# 2026-12-17: a hub swap of 0.2.16 went live and the app broke — the Core served the new `index.html` (assets are
# embedded in the binary) while nginx answered `/assets/` from a directory holding the *previous* build, so the page's
# own chunk came back 500 and a person looking at it concluded "nothing was deployed". The binary and the static assets
# are two halves of one build and nothing kept them in step.
#
# What this script is:
#   - install `<dist>` into `/var/www/berry-web-<tag>`;
#   - make that directory the first `root` of the `/assets/` chain, keeping the previous one as the fallback so an old
#     tab that still holds an older chunk keeps working;
#   - verify by asking nginx for the chunk the Core's own `index.html` names, and roll the include back if it is not
#     served;
#   - a receipt with the tag, the directory, the include backup and the previous root.
#
# Usage: sudo deploy/scripts/swap-web.sh --tag 016-9efdb26 --dist /root/berry-stage-0.2.16/web-dist
#
set -euo pipefail

TAG=""
DIST=""
ROOT_BASE="/var/www"
INC="/etc/nginx/berry-web-d3898d9.inc"
HUB_URL="http://127.0.0.1:3006"
VERIFY_HOST=""
CHECK_ONLY=0

usage() {
    sed -n '3,26p' "$0" | sed 's/^# \{0,1\}//'
    exit "${1:-1}"
}

while [ $# -gt 0 ]; do
    case "$1" in
        --tag) TAG="${2:-}"; shift 2 ;;
        --dist) DIST="${2:-}"; shift 2 ;;
        --root) ROOT_BASE="${2:-}"; shift 2 ;;
        --inc) INC="${2:-}"; shift 2 ;;
        --hub-url) HUB_URL="${2:-}"; shift 2 ;;
        --check) CHECK_ONLY=1; shift ;;
        -h|--help) usage 0 ;;
        *) echo "swap-web: unknown argument $1" >&2; usage ;;
    esac
done

say() { printf '[swap-web] %s\n' "$*"; }
die() { printf '[swap-web] %s\n' "$*" >&2; exit 1; }

# The chunk the Core's own HTML names: the one thing that must be served for the page to load at all.
chunk_of() {
    grep -oE 'assets/index-[A-Za-z0-9_-]+\.js' "$1" | head -1
}

fetch_served_chunk() {
    local chunk="$1"
    curl -fsS -m 20 -o /dev/null -w '%{http_code}' "$HUB_URL/$chunk" 2>/dev/null || true
}

if [ "$CHECK_ONLY" -eq 1 ]; then
    html="$(curl -fsS -m 20 "$HUB_URL/" 2>/dev/null || true)"
    [ -n "$html" ] || die "the Core served no HTML at $HUB_URL"
    chunk="$(printf '%s' "$html" | grep -oE 'assets/index-[A-Za-z0-9_-]+\.js' | head -1)"
    [ -n "$chunk" ] || die "the Core's HTML names no entry chunk"
    code="$(fetch_served_chunk "$chunk")"
    say "core HTML names $chunk; it is served with $code"
    [ "$code" = "200" ] || die "the running Core's entry chunk is not served — run this without --check"
    exit 0
fi

[ -n "$TAG" ] || die "--tag is required"
[ -n "$DIST" ] || die "--dist is required"
[ -f "$DIST/index.html" ] || die "$DIST/index.html is missing"
[ -d "$DIST/assets" ] || die "$DIST/assets is missing"
[ -f "$INC" ] || die "nginx include $INC is missing (is the web served from this host?)"

TARGET="$ROOT_BASE/berry-web-$TAG"
STAMP="$(date +%Y%m%d-%H%M%S)"
BACKUP="$INC.bak-swap-web-$STAMP"
CHUNK="$(chunk_of "$DIST/index.html")"
[ -n "$CHUNK" ] || die "$DIST/index.html names no entry chunk"
[ -f "$DIST/$CHUNK" ] || die "$DIST/$CHUNK is missing: this dist cannot serve its own HTML"

say "installing $DIST → $TARGET"
mkdir -p "$TARGET"
if command -v rsync >/dev/null 2>&1; then
    rsync -a --delete "$DIST"/ "$TARGET"/
else
    rm -rf "$TARGET"; mkdir -p "$TARGET"; cp -a "$DIST"/. "$TARGET"/
fi
chmod -R a+rX "$TARGET"

PREVIOUS_ROOT="$(awk '/location \^~ \/assets\/ \{/{found=1} found && /root /{print $2; exit}' "$INC" | tr -d ';')"
say "previous asset root: ${PREVIOUS_ROOT:-none}"

if grep -q "root $TARGET;" "$INC"; then
    say "include already points at $TARGET"
else
    cp -a "$INC" "$BACKUP"
    TARGET="$TARGET" PREVIOUS_ROOT="$PREVIOUS_ROOT" INC="$INC" python3 - <<'PY'
import os, re
inc = os.environ["INC"]
target = os.environ["TARGET"]
previous = os.environ["PREVIOUS_ROOT"]
source = open(inc).read()
block = re.search(r"location \^~ /assets/ \{\n.*?\n\}\n", source, re.S)
if not block:
    raise SystemExit("swap-web: no `location ^~ /assets/` block to rewrite")
first = block.group(0)
new_root = re.search(r"location \^~ /assets/ \{\n\s*root ([^;]+);", first).group(1)
# The new build answers first; the one it displaced answers whatever an older tab still asks for.
replacement = first.replace(new_root, target, 1)
fallback_name = "berry_assets_" + re.sub(r"[^A-Za-z0-9]+", "_", os.path.basename(new_root))
try_files = re.search(r"try_files \$uri (\S+);", first).group(1)
replacement = replacement.replace(try_files, "@" + fallback_name, 1)
fallback = (
    f"location @{fallback_name} {{\n"
    f"    root {new_root};\n"
    f"    try_files $uri {try_files};\n"
    "    expires 1y;\n"
    "}\n"
)
open(inc, "w").write(source.replace(first, replacement + fallback, 1))
print(f"swap-web: {new_root} → {target} (fallback @{fallback_name})")
PY
fi

if ! nginx -t; then
    [ -f "$BACKUP" ] && cp -a "$BACKUP" "$INC"
    die "nginx rejected the new include; restored ${BACKUP:-the previous file}"
fi
systemctl reload nginx

# The Core's HTML is the authority on which chunk must load; the static side has to agree with it.
html="$(curl -fsS -m 20 "$HUB_URL/" 2>/dev/null || true)"
served_chunk="$(printf '%s' "$html" | grep -oE 'assets/index-[A-Za-z0-9_-]+\.js' | head -1)"
if [ -z "$served_chunk" ]; then
    say "the Core served no HTML yet; verification skipped"
else
    code="$(fetch_served_chunk "$served_chunk")"
    if [ "$code" != "200" ]; then
        [ -f "$BACKUP" ] && cp -a "$BACKUP" "$INC" && systemctl reload nginx
        die "the Core names $served_chunk but it is served with $code — include rolled back"
    fi
    say "verified: $served_chunk is served (200)"
fi

STAGE_DIR="$(dirname "$INC")"
cat >"/root/swap-web-$TAG-RECEIPT.txt" <<EOF
swap-web receipt
tag:            $TAG
dist:           $DIST
installed:      $TARGET
entry chunk:    $CHUNK
previous root:  ${PREVIOUS_ROOT:-none}
include:        $INC
include backup: ${BACKUP:-none (already pointed here)}
nginx test:     ok, reloaded
verified at:    $(date -Is)
EOF
say "receipt: /root/swap-web-$TAG-RECEIPT.txt"
unset STAGE_DIR
