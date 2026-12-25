#!/usr/bin/env bash
#
# swap-web.sh — make nginx serve the web build the running Core's HTML expects.
#
# 2026-12-17: a hub swap of 0.2.16 went live and the app broke — the Core served the new `index.html` (assets are
# embedded in the binary) while nginx answered `/assets/` from a directory holding the *previous* build, so the page's
# own chunk came back 500 and a person looking at it concluded "nothing was deployed". The binary and the static assets
# are two halves of one build and nothing kept them in step.
#
# 2026-12-25, twice more: the half was swapped by hand hours after the hub; and this script's own check passed while
# nginx answered 500 on most chunks, because it asked the Core — which serves the page it embeds — instead of nginx.
#
# What this script is:
#   --adopt-core              nginx's first `/assets/` root becomes `<publish dir>/current`, the page the running Core
#                             wrote out at startup (`BERRY_WEB_PUBLISH_DIR`, hub `publishEmbeddedWeb`). Done once, it
#                             lasts: every later hub swap turns `current` itself, so the page cannot lag the hub.
#   --tag T --dist D          (a Core older than 0.2.79) install a web build at `/var/www/berry-web-<T>` as the first
#                             root, keeping the previous one as the fallback so an older tab's chunks keep loading.
#   --check                   change nothing: say whether nginx serves what the running Core's HTML asks for.
#
# Either way the include keeps at most 6 roots (the first and 5 fallbacks): every swap used to add one, and past
# nginx's limit of internal redirects the whole chain answered 500.
#
# Verification asks NGINX, through --public-url: every file of the build must come back 200, or the include is rolled
# back. Without --public-url there is nothing here that can see nginx, and the script refuses rather than pass blind.
#
# Usage:
#   sudo deploy/scripts/swap-web.sh --adopt-core --public-url https://berry.ucyy.cn
#   sudo deploy/scripts/swap-web.sh --tag 016-9efdb26 --dist /root/berry-stage-0.2.16/web-dist --public-url https://…
#   sudo deploy/scripts/swap-web.sh --check --public-url https://…
#
set -euo pipefail

TAG=""
DIST=""
ADOPT_CORE=0
PUBLISH_DIR="/var/www/berry-web-published"
ROOT_BASE="/var/www"
INC="/etc/nginx/berry-web-d3898d9.inc"
HUB_URL="http://127.0.0.1:3006"
PUBLIC_URL="${BERRY_PUBLIC_URL:-}"
RECEIPT_DIR="${BERRY_DEPLOY_RECEIPTS:-/root}"
CHECK_ONLY=0
MAX_ROOTS=6
WORK=""

usage() {
    sed -n '3,30p' "$0" | sed 's/^# \{0,1\}//'
    exit "${1:-1}"
}

while [ $# -gt 0 ]; do
    case "$1" in
        --tag) TAG="${2:-}"; shift 2 ;;
        --dist) DIST="${2:-}"; shift 2 ;;
        --adopt-core) ADOPT_CORE=1; shift ;;
        --publish-dir) PUBLISH_DIR="${2:-}"; shift 2 ;;
        --root) ROOT_BASE="${2:-}"; shift 2 ;;
        --inc) INC="${2:-}"; shift 2 ;;
        --hub-url) HUB_URL="${2:-}"; shift 2 ;;
        --public-url) PUBLIC_URL="${2:-}"; shift 2 ;;
        --receipt-dir) RECEIPT_DIR="${2:-}"; shift 2 ;;
        --check) CHECK_ONLY=1; shift ;;
        -h|--help) usage 0 ;;
        *) echo "swap-web: unknown argument $1" >&2; usage ;;
    esac
done

say() { printf '[swap-web] %s\n' "$*"; }
die() { printf '[swap-web] %s\n' "$*" >&2; rm -rf "$WORK"; exit 1; }
cleanup() { [ -z "$WORK" ] || rm -rf "$WORK"; }
trap cleanup EXIT
WORK="$(mktemp -d "${TMPDIR:-/tmp}/swap-web-XXXXXX")"

# The chunk the Core's own HTML names: the one thing that must be served for the page to load at all.
chunk_of() {
    grep -oE 'assets/index-[A-Za-z0-9_-]+\.js' "$1" | head -1
}

[ -n "$PUBLIC_URL" ] || die "--public-url is required: the check has to ask nginx, and only a URL that goes through it can"
PUBLIC_URL="${PUBLIC_URL%/}"
export PUBLIC_URL
[ -f "$INC" ] || die "nginx include $INC is missing (is the web served from this host?)"

html="$(curl -fsS -m 20 "$HUB_URL/" 2>/dev/null || true)"
CORE_CHUNK="$(printf '%s' "$html" | grep -oE 'assets/index-[A-Za-z0-9_-]+\.js' | head -1)"
[ -n "$CORE_CHUNK" ] || die "the Core at $HUB_URL served no HTML naming an entry chunk"

# Ask nginx for one path; prints the status code, and nothing else, whatever happens.
served_code() {
    curl -sS -m 20 -o /dev/null -w '%{http_code}' "$PUBLIC_URL/$1" 2>/dev/null || true
}

# Every file under $1, as request paths: the whole build, not a sample of it.
files_of() {
    (cd "$1" && find . -type f | sed 's#^\./##' | LC_ALL=C sort)
}

# Ask nginx for every file of the build, 8 at a time. Whatever did not come back 200 is asked again, one at a time —
# a connection that did not complete is not a missing file — and what still does not is left in $WORK/unserved.
verify_all() {
    : >"$WORK/unserved"
    files_of "$1" >"$WORK/files"
    local total
    total="$(wc -l <"$WORK/files" | tr -d ' ')"
    [ "$total" -gt 0 ] || die "$1 holds no files"
    export PUBLIC_URL WORK
    xargs -P 8 -I{} bash -c 'code="$(curl -sS -m 20 -o /dev/null -w "%{http_code}" "$PUBLIC_URL/{}" 2>/dev/null || true)"; [ -n "$code" ] || code=000; [ "$code" = 200 ] || printf "%s %s\n" "$code" "{}" >>"$WORK/unserved"' <"$WORK/files"
    local failed code path
    failed="$(wc -l <"$WORK/unserved" | tr -d ' ')"
    if [ "$failed" -gt 0 ]; then
        mv -f "$WORK/unserved" "$WORK/unserved.first"
        while IFS=' ' read -r _ path; do
            sleep 1
            code="$(served_code "$path")"
            [ "$code" = 200 ] || printf '%s %s\n' "${code:-000}" "$path" >>"$WORK/unserved"
        done <"$WORK/unserved.first"
        failed="$(wc -l <"$WORK/unserved" | tr -d ' ')"
    fi
    if [ "$failed" -gt 0 ]; then
        say "nginx does not serve $failed of $total files of the build, asked twice; the first few:"
        head -5 "$WORK/unserved" | sed 's/^/[swap-web]   /'
        return 1
    fi
    say "nginx serves all $total files of the build (200)"
}

# A reload is not over when systemctl returns: for a moment workers that still hold the previous configuration take
# new connections, and from them a chunk only the new include knows comes back 500 — the old chain's last fallback
# cycling (2026-12-25, the first real adopt: 6 of 279 files, the first requests after the reload, and the rollback
# left a new Core behind an old include). The entry chunk is asked for until a worker with the new configuration
# answers, or until this long has passed — then the whole build is asked for anyway, and that decides.
settle_after_reload() {
    local waited=0 limit
    limit=$(( 2 * ${SWAP_WEB_SETTLE_SECONDS:-20} ))
    while [ "$waited" -lt "$limit" ]; do
        [ "$(served_code "$CORE_CHUNK")" = 200 ] && return 0
        sleep 0.5
        waited=$((waited + 1))
    done
    say "the entry chunk did not come back in ${SWAP_WEB_SETTLE_SECONDS:-20} s; asking for the whole build anyway"
    return 0
}

first_root() {
    awk '/location \^~ \/assets\/ \{/{found=1} found && /root /{print $2; exit}' "$1" | tr -d ';'
}

if [ "$CHECK_ONLY" -eq 1 ]; then
    root="$(first_root "$INC")"
    [ -n "$root" ] || die "the include names no first asset root"
    say "first asset root: $root; the Core's HTML names /$CORE_CHUNK"
    [ "$(served_code "$CORE_CHUNK")" = 200 ] || die "the running Core's entry chunk is not served by nginx — run this with --adopt-core (or --tag and --dist)"
    [ -f "$root/index.html" ] || die "$root holds no index.html"
    root_chunk="$(chunk_of "$root/index.html")"
    [ "$root_chunk" = "$CORE_CHUNK" ] || say "WARNING: $root is the build of /$root_chunk, the Core's HTML names /$CORE_CHUNK"
    verify_all "$root" || die "the build nginx serves first is not whole through nginx"
    exit 0
fi

if [ "$ADOPT_CORE" -eq 1 ]; then
    [ -z "$TAG" ] && [ -z "$DIST" ] || die "--adopt-core takes the page the Core published; --tag and --dist are for a Core older than 0.2.79"
    [ -d "$PUBLISH_DIR/current" ] || die "$PUBLISH_DIR/current is missing: the Core has published no page (is BERRY_WEB_PUBLISH_DIR set for it, and is it 0.2.79 or newer?)"
    TARGET="$PUBLISH_DIR/current"
    [ -f "$TARGET/index.html" ] || die "$TARGET/index.html is missing"
    TARGET_CHUNK="$(chunk_of "$TARGET/index.html")"
    [ -n "$TARGET_CHUNK" ] || die "$TARGET/index.html names no entry chunk"
    [ "$TARGET_CHUNK" = "$CORE_CHUNK" ] || die "the Core's HTML names /$CORE_CHUNK but the page it published names /$TARGET_CHUNK — not the same build"
    BUILD_ID="$(basename "$(readlink -f "$TARGET")")"
    LABEL="adopt-$BUILD_ID"
    say "nginx will serve the page the Core published: $TARGET (build $BUILD_ID, /$TARGET_CHUNK)"
else
    [ -n "$TAG" ] || die "--tag is required (or --adopt-core)"
    [ -n "$DIST" ] || die "--dist is required"
    [ -f "$DIST/index.html" ] || die "$DIST/index.html is missing"
    [ -d "$DIST/assets" ] || die "$DIST/assets is missing"
    TARGET="$ROOT_BASE/berry-web-$TAG"
    LABEL="$TAG"
    TARGET_CHUNK="$(chunk_of "$DIST/index.html")"
    [ -n "$TARGET_CHUNK" ] || die "$DIST/index.html names no entry chunk"
    [ -f "$DIST/$TARGET_CHUNK" ] || die "$DIST/$TARGET_CHUNK is missing: this dist cannot serve its own HTML"
    [ "$TARGET_CHUNK" = "$CORE_CHUNK" ] || die "the Core's HTML names /$CORE_CHUNK but this dist names /$TARGET_CHUNK — not the same build"

    say "installing $DIST → $TARGET"
    mkdir -p "$TARGET"
    if command -v rsync >/dev/null 2>&1; then
        rsync -a --delete "$DIST"/ "$TARGET"/
    else
        rm -rf "$TARGET"; mkdir -p "$TARGET"; cp -a "$DIST"/. "$TARGET"/
    fi
    chmod -R a+rX "$TARGET"
fi

STAMP="$(date +%Y%m%d-%H%M%S)"
BACKUP="$INC.bak-swap-web-$STAMP"
PREVIOUS_ROOT="$(first_root "$INC")"
say "previous first asset root: ${PREVIOUS_ROOT:-none}"

if [ "$PREVIOUS_ROOT" = "$TARGET" ]; then
    say "include already points at $TARGET"
else
    cp -a "$INC" "$BACKUP"
    TARGET="$TARGET" PREVIOUS_ROOT="$PREVIOUS_ROOT" INC="$INC" MAX_ROOTS="$MAX_ROOTS" python3 - <<'PY' || die "could not rewrite the include"
import os, re, sys
inc = os.environ["INC"]
target = os.environ["TARGET"]
max_roots = int(os.environ["MAX_ROOTS"])
source = open(inc).read()
block = re.search(r"location \^~ /assets/ \{\n.*?\n\}\n", source, re.S)
if not block:
    sys.exit("swap-web: no `location ^~ /assets/` block to rewrite")
first = block.group(0)
old_root_match = re.search(r"location \^~ /assets/ \{\n\s*root ([^;]+);", first)
try_files = re.search(r"try_files \$uri (\S+);", first)
if not old_root_match or not try_files:
    sys.exit("swap-web: the /assets/ block names no root or no try_files")
old_root = old_root_match.group(1)
rest = source.replace(first, "", 1)

# The new build answers first; the one it displaced answers whatever an older tab still asks for.
name = "berry_assets_" + re.sub(r"[^A-Za-z0-9]+", "_", os.path.basename(target))
rest = re.sub(r"location @" + re.escape(name) + r" \{\n.*?\n\}\n", "", rest, count=1)
replacement = first.replace(old_root, target, 1).replace(try_files.group(1), "@" + name, 1)
fallback = (
    f"location @{name} {{\n"
    f"    root {old_root};\n"
    f"    try_files $uri {try_files.group(1)};\n"
    "    expires 1y;\n"
    "}\n"
)

# The chain is only so long: every swap used to add a root, and past nginx's limit of internal redirects every miss
# became a 500. Keep the first root and `max_roots - 1` fallbacks; the last one kept answers 404 for what it lacks.
# The walk starts at the fallback just written: the first root is depth 1, that fallback depth 2.
block_re = re.compile(r"location (@[A-Za-z0-9_]+) \{\n.*?\n\}\n", re.S)
blocks = {m.group(1): m for m in block_re.finditer(rest)}
keep, drop = [], []
link = re.search(r"try_files \$uri (@\S+);", fallback)
depth = 2
while link and link.group(1) in blocks:
    depth += 1
    found = blocks[link.group(1)]
    (keep if depth <= max_roots else drop).append(found)
    link = re.search(r"try_files \$uri (@\S+);", found.group(0))
cuts = [(m.start(), m.end(), "") for m in drop]
if drop and keep:
    last = keep[-1]
    inner = re.search(r"try_files \$uri (@\S+);", last.group(0))
    if inner:
        cuts.append((last.start(), last.end(), last.group(0).replace(inner.group(1), "=404", 1)))
for start, end, text in sorted(cuts, reverse=True):
    rest = rest[:start] + text + rest[end:]
kept = 2 + len(keep)
open(inc, "w").write(replacement + fallback + rest)
print(f"swap-web: {old_root} → {target} (fallback @{name}); the chain keeps {kept} roots")
PY
fi

if ! nginx -t; then
    [ -f "$BACKUP" ] && cp -a "$BACKUP" "$INC"
    die "nginx rejected the new include; restored ${BACKUP:-the previous file}"
fi
systemctl reload nginx
settle_after_reload

# nginx is the authority on what the world gets; the whole build has to come back through it.
if ! verify_all "$TARGET"; then
    # A dist that is not the Core's own (a hub older than 0.2.79): back to what was served before, which is a whole
    # page of a build the Core's HTML also names. The Core's own page: the include stays where it is. The Core
    # already answers with an index.html naming these files and the previous include serves none of them, so a
    # rollback would not restore a whole page — it would make certain the one broken state. On 2026-12-25 that is
    # what happened: rolled back by a reload still in progress, a new Core behind an old include for four minutes.
    if [ "$ADOPT_CORE" -eq 1 ]; then
        die "the page the Core published is not served whole through $PUBLIC_URL — the include is left on it, since the Core's own HTML names these files. The files nginx did not answer are listed above: fix what stops it, then run this again (--check asks without changing anything)"
    fi
    [ -f "$BACKUP" ] && cp -a "$BACKUP" "$INC" && nginx -t >/dev/null 2>&1 && systemctl reload nginx
    die "the build is not served whole through $PUBLIC_URL — include rolled back"
fi

cat >"$RECEIPT_DIR/swap-web-$LABEL-RECEIPT.txt" <<EOF
swap-web receipt
label:           $LABEL
first root:      $TARGET
entry chunk:     $TARGET_CHUNK
core's chunk:    $CORE_CHUNK
previous root:   ${PREVIOUS_ROOT:-none}
verified via:    $PUBLIC_URL (every file 200)
include:         $INC
include backup:  ${BACKUP:-none (already pointed here)}
nginx test:      ok, reloaded
verified at:     $(date -Is)
EOF
say "receipt: $RECEIPT_DIR/swap-web-$LABEL-RECEIPT.txt"
