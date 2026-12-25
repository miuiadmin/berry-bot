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
#                             lasts: every later hub swap turns `current` itself, so the page cannot lag the hub. The
#                             pages the Core still keeps before it follow in the chain, so a tab that shows one of
#                             them goes on loading its chunks instead of reloading (2026-12-25, 0.2.80 over 0.2.79).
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
    sed -n '3,32p' "$0" | sed 's/^# \{0,1\}//'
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
# The entry chunk alone does not prove the reload is over: when the include already had `current` first, the old
# workers answer it too (a later upgrade, seen the same day against a real nginx), while what is new in the chain — a
# page kept before this one — is still missing from them. $1 names such a path when there is one; it is waited for too.
settle_after_reload() {
    local waited=0 limit
    limit=$(( 2 * ${SWAP_WEB_SETTLE_SECONDS:-20} ))
    while [ "$waited" -lt "$limit" ]; do
        if [ "$(served_code "$CORE_CHUNK")" = 200 ]; then
            [ -n "${1:-}" ] && [ "$(served_code "$1")" != 200 ] || return 0
        fi
        sleep 0.5
        waited=$((waited + 1))
    done
    say "nginx did not settle in ${SWAP_WEB_SETTLE_SECONDS:-20} s; asking for the whole build anyway"
    return 0
}

first_root() {
    awk '/location \^~ \/assets\/ \{/{found=1} found && /root /{print $2; exit}' "$1" | tr -d ';'
}

# The pages the Core still keeps before the one it serves now, newest first ($1 = the publish dir). A tab that shows
# one of them goes on asking for its chunks: as the first fallbacks they keep loading, and the tab need not reload. On
# 2026-12-25 (0.2.80 going in over 0.2.79) the page before was still on disk and answered 404 — the chain knew only
# `current`. The page served now is recognised by where `current` points, not by a name: `current` is one of the
# directory's entries too.
pages_kept_before() {
    local dir now
    now="$(readlink -f "$1/current" 2>/dev/null)"
    while IFS= read -r dir; do
        dir="${dir%/}"
        [ -f "$dir/index.html" ] || continue
        [ "$(readlink -f "$dir")" != "$now" ] || continue
        basename "$dir"
    done < <(ls -1dt "$1"/*/ 2>/dev/null)
}

# One file of the page kept under $1 that the current page does not have — its path, or nothing when the two share
# every file. A 200 for it can only come from that page's own fallback.
page_probe() {
    local file
    while IFS= read -r file; do [ -f "$TARGET/$file" ] || { printf '%s\n' "$file"; return 0; }; done < <(files_of "$PUBLISH_DIR/$1")
}

PUBLISHED_BEFORE=""
PAGES_SERVED=""
PAGES_UNSERVED=""
# Asks nginx for that file of each page kept before this one. Records what came back; says nothing.
pages_asked() {
    local build probe
    PAGES_SERVED=""
    PAGES_UNSERVED=""
    for build in $PUBLISHED_BEFORE; do
        probe="$(page_probe "$build")"
        if [ -z "$probe" ]; then
            PAGES_SERVED="$PAGES_SERVED $build (the same files as this page)"
        elif [ "$(served_code "$probe")" = 200 ]; then
            PAGES_SERVED="$PAGES_SERVED $build ($probe)"
        else
            PAGES_UNSERVED="$PAGES_UNSERVED $build ($probe)"
        fi
    done
}
pages_report() {
    [ -n "$PUBLISHED_BEFORE" ] || return 0
    [ -z "$PAGES_UNSERVED" ] || say "WARNING: pages the Core keeps that nginx does not serve — a tab on one of them reloads when it next needs such a file:$PAGES_UNSERVED"
    [ -z "$PAGES_SERVED" ] || say "pages the Core keeps before this one, asked through nginx:$PAGES_SERVED"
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
    if [ "$root" = "$PUBLISH_DIR/current" ] && [ -d "$PUBLISH_DIR/current" ]; then
        TARGET="$root"
        PUBLISHED_BEFORE="$(pages_kept_before "$PUBLISH_DIR" | paste -sd ' ' -)"
        pages_asked
        pages_report
    fi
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
    PUBLISHED_BEFORE="$(pages_kept_before "$PUBLISH_DIR" | paste -sd ' ' -)"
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
[ "$PREVIOUS_ROOT" = "$TARGET" ] || say "the first asset root becomes $TARGET"

[ -z "$PUBLISHED_BEFORE" ] || say "pages the Core keeps before this one: ${PUBLISHED_BEFORE// /, }"

# The chain is rebuilt to one shape and written only if that differs from what is there: the first root is $TARGET;
# then the pages kept before it; then the root that was first, when it was another; then what followed it — at most
# MAX_ROOTS roots deep, the last one kept answering 404.
TARGET="$TARGET" PREVIOUS_ROOT="$PREVIOUS_ROOT" INC="$INC" MAX_ROOTS="$MAX_ROOTS" BACKUP="$BACKUP" \
    PUBLISH_DIR="$PUBLISH_DIR" PUBLISHED_BEFORE="$PUBLISHED_BEFORE" python3 - <<'PY' || die "could not rewrite the include"
import os, re, shutil, sys

inc, target = os.environ["INC"], os.environ["TARGET"]
max_roots = int(os.environ["MAX_ROOTS"])
previous_root = os.environ.get("PREVIOUS_ROOT", "")
backup = os.environ.get("BACKUP", "")
publish_dir = os.environ.get("PUBLISH_DIR", "")
published = os.environ.get("PUBLISHED_BEFORE", "").split()
PUBLISHED_COMMENT = "# A page the Core published before the one it serves now: a tab that still shows it keeps loading its chunks.\n"

def sane(text):
    return re.sub(r"[^A-Za-z0-9]+", "_", text)

def root_and_jump(text):
    root = re.search(r"\n\s*root ([^;]+);", text)
    jump = re.search(r"try_files \$uri (\S+);", text)
    return (root.group(1), jump.group(1)) if root and jump else None

source = open(inc).read()
match = re.search(r"location \^~ /assets/ \{\n.*?\n\}\n", source, re.S)
if not match:
    sys.exit("swap-web: no `location ^~ /assets/` block to rewrite")
first = match.group(0)
if not root_and_jump(first):
    sys.exit("swap-web: the /assets/ block names no root or no try_files")
old_root, old_jump = root_and_jump(first)

# What follows the first block, line by line. A named block written at the left margin carries the comment lines
# written above it. Everything else — a block that is indented, a comment nothing follows, a blank line — is left as
# it is, after the chain.
entries, leftover, comments, block = {}, [], [], None
for line in source[match.end():].splitlines(keepends=True):
    named = re.match(r"location (@[A-Za-z0-9_]+) \{\n$", line)
    if block is None and named:
        block = [named.group(1), line]
    elif block is not None:
        block.append(line)
        if line == "}\n":
            name, text = block[0], "".join(block[1:])
            if root_and_jump(text):
                entries[name] = ["".join(comments), text]
            else:
                leftover.extend(comments + [text])
            comments, block = [], None
    elif line.startswith("#"):
        comments.append(line)
    else:
        leftover.extend(comments + [line])
        comments = []
leftover.extend(comments + (block[1:] if block else []))

# The chain as it is linked today, from where the first block jumps.
chain, name, seen = [], old_jump, set()
while name in entries and name not in seen:
    seen.add(name)
    chain.append(name)
    name = root_and_jump(entries[name][1])[1]

# The chain as it should be: comment, root, name, the block as it stands (None: to be written).
new = [[PUBLISHED_COMMENT, os.path.join(publish_dir, build), "@berry_published_" + sane(build), None] for build in published]
if previous_root and previous_root != target:
    new.append(["", previous_root, "@berry_assets_" + sane(os.path.basename(target)), None])
for name in chain:
    comment, text = entries[name]
    root = root_and_jump(text)[0]
    # The pages kept before this one are read from disk every time, and the root that was first is written anew.
    if name in [entry[2] for entry in new] or name.startswith("@berry_published_"):
        continue
    if root in [entry[1] for entry in new] or root == target:
        continue
    new.append([comment, root, name, text])

# The chain is only so long: every swap used to add a root, and past nginx's limit of internal redirects every miss
# became a 500. The first root is depth 1; the last one kept answers 404 for what it lacks.
kept = new[: max_roots - 1]
out = []
for index, (comment, root, name, text) in enumerate(kept):
    jump = kept[index + 1][2] if index + 1 < len(kept) else "=404"
    if text is None:
        text = f"location {name} {{\n    root {root};\n    try_files $uri {jump};\n    expires 1y;\n}}\n"
    else:
        text = re.sub(r"try_files \$uri \S+;", "try_files $uri " + jump + ";", text, count=1)
    out.append(comment + text)
head = first.replace(old_root, target, 1).replace(old_jump, kept[0][2] if kept else "=404", 1)
stray = [entries[n][0] + entries[n][1] for n in entries if n not in seen]
result = source[:match.start()] + head + "".join(out) + "".join(leftover) + "".join(stray)

where = f"; pages kept before it: {', '.join(published)}" if published else ""
if result == source:
    print(f"swap-web: the include already is in this shape — first root {target}, {len(kept)} fallbacks, {1 + len(kept)} roots{where}")
else:
    if backup:
        shutil.copy2(inc, backup)
    with open(inc, "w") as handle:
        handle.write(result)
    moved = f"{old_root} → {target}" if old_root != target else f"stays {target}"
    print(f"swap-web: first root {moved}; the chain keeps {1 + len(kept)} roots{where}")
PY

if ! nginx -t; then
    [ -f "$BACKUP" ] && cp -a "$BACKUP" "$INC"
    die "nginx rejected the new include; restored ${BACKUP:-the previous file}"
fi

# When the include was rewritten to add a page kept before this one, a file of that page is what only the new
# configuration serves: the reload is not over until nginx answers it. One the old configuration already answered
# says nothing, and is not waited for.
SETTLE_PROBE=""
if [ -n "$PUBLISHED_BEFORE" ] && [ -f "$BACKUP" ]; then
    for build in $PUBLISHED_BEFORE; do
        probe="$(page_probe "$build")"
        [ -n "$probe" ] && [ "$(served_code "$probe")" != 200 ] && { SETTLE_PROBE="$probe"; break; }
    done
    [ -z "$SETTLE_PROBE" ] || say "the reload is over once nginx answers $SETTLE_PROBE — a file only the page kept before this one has"
fi
systemctl reload nginx
settle_after_reload "$SETTLE_PROBE"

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

# The current page is whole. The pages the Core keeps before it are asked for too: that is what the first fallbacks
# are for, and only nginx can say whether they work. A page that does not come back costs a reload, not the page —
# said, not fatal.
pages_asked
pages_report

cat >"$RECEIPT_DIR/swap-web-$LABEL-RECEIPT.txt" <<EOF
swap-web receipt
label:           $LABEL
first root:      $TARGET
entry chunk:     $TARGET_CHUNK
core's chunk:    $CORE_CHUNK
previous root:   ${PREVIOUS_ROOT:-none}
verified via:    $PUBLIC_URL (every file 200)
pages kept before: ${PUBLISHED_BEFORE:-none}
  served:        ${PAGES_SERVED:- none}
  not served:    ${PAGES_UNSERVED:- none}
include:         $INC
include backup:  $([ -f "$BACKUP" ] && echo "$BACKUP" || echo "none (the include already was in this shape)")
nginx test:      ok, reloaded
verified at:     $(date -Is)
EOF
say "receipt: $RECEIPT_DIR/swap-web-$LABEL-RECEIPT.txt"
