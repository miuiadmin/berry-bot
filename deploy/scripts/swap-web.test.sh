#!/usr/bin/env bash
#
# swap-web.test.sh — the self-test for `swap-web.sh`.
#
# Every command that would touch the machine is a stub on `PATH`:
#   nginx, systemctl — recorded, and answer as a flag says
#   curl             — the Core answers from a file and 200 for its own chunk; the public URL answers as nginx
#                      would, through the include's chain of roots, with the faults a scenario asks for
# That last one is the point of the test. The old check asked the Core for the entry chunk and the Core serves the
# page it embeds: it answered 200 while nginx answered 500 (2026-12-25), and the script called the swap verified.
# Run: bash deploy/scripts/swap-web.test.sh        (exit 0 = every scenario held)
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly HERE
readonly SCRIPT="$HERE/swap-web.sh"
readonly CORE="http://core.test"
readonly PUBLIC="https://berry.test"

failures=0
pass() { printf '  ok   %s\n' "$1"; }
fail() {
    printf '  FAIL %s\n' "$1"
    # And what the script said, in full: a failure on CI otherwise shows one line of it, and the lines that name the
    # files and the codes they came back with are what a diagnosis needs (2026-12-25, the stale-worker scenario).
    [ -z "${FIX:-}" ] || [ ! -f "$FIX/out" ] || sed 's/^/       /' "$FIX/out"
    failures=$((failures + 1))
}
check() { if [ "$1" = 0 ]; then pass "$2"; else fail "$2"; fi; }

FIX=""
setup() {
    FIX="$(mktemp -d "${TMPDIR:-/tmp}/swap-web-test.XXXXXX")" || exit 1
    mkdir -p "$FIX/bin" "$FIX/receipts" "$FIX/pub" "$FIX/www" "$FIX/core" || exit 1
    : > "$FIX/calls"
    export FAKE_INC="$FIX/inc" FAKE_HUB_URL="$CORE" FAKE_NGINX_FAULT="" FAKE_NGINX_T=0 FAKE_HIDE=""
    export PATH="$FIX/bin:$PATH"
    cat > "$FIX/bin/nginx" <<'STUB'
#!/bin/sh
echo "nginx $*" >> "${FAKE_FIX:?}/calls"
[ "$1" = -t ] || exit 0
exit "${FAKE_NGINX_T:-0}"
STUB
    cat > "$FIX/bin/systemctl" <<'STUB'
#!/bin/sh
echo "systemctl $*" >> "${FAKE_FIX:?}/calls"
# What the stale-worker scenarios count from: requests to the public URL since the reload. And nginx answers from the
# configuration it loaded, never from the file: `inc.loaded` is the include as of the last reload (the first request
# makes it the include as found), `inc.old` the one before that — what workers still holding the old configuration
# answer from.
[ "$1 $2" = "reload nginx" ] || exit 0
[ -f "${FAKE_FIX:?}/inc.loaded" ] && cp -f "${FAKE_FIX:?}/inc.loaded" "${FAKE_FIX:?}/inc.old"
cp -f "${FAKE_INC:?}" "${FAKE_FIX:?}/inc.loaded"
: > "${FAKE_FIX:?}/since_reload"
exit 0
STUB
    cat > "$FIX/bin/curl" <<'STUB'
#!/usr/bin/env bash
# curl as swap-web.sh uses it. Without -w it fetches the Core's page; with -w it prints a status code.
set -uo pipefail
# nginx answers from the configuration it loaded: the include as found, until a reload loads another.
[ -f "${FAKE_FIX:?}/inc.loaded" ] || cp -f "$FAKE_INC" "$FAKE_FIX/inc.loaded" 2>/dev/null || true
url="" format=""
while [ $# -gt 0 ]; do
    case "$1" in
        -m) shift 2 ;;
        -o|-w) [ "$1" = -w ] && format="$2"; shift 2 ;;
        -*) shift ;;
        *) url="$1"; shift ;;
    esac
done
core="${FAKE_HUB_URL:?}"
public="${PUBLIC_URL:?}"
if [ -z "$format" ]; then
    [ "$url" = "$core/" ] || exit 22
    cat "${FAKE_CORE_HTML:?}"
    exit 0
fi
if [[ "$url" == "$core"/* ]]; then echo 200; exit 0; fi
[[ "$url" == "$public"/* ]] || { echo 000; exit 0; }
path="${url#"$public"}"; path="${path#/}"
# FAKE_NGINX_STALE=N: for the first N requests after the reload a worker that still holds the configuration from
# before answers — from the include as it stood, so a file only the new chain knows comes back 404 here (500 on the
# host, where the old chain was 56 roots deep), and whatever the old chain already served comes back 200: the entry
# chunk too, once the include had `current` first. FAKE_NGINX_FLAKY=<path>: the first request for that path does not
# complete (000); the next one is answered normally.
# The count is the file's own lines: a request appends one (an append that short is atomic) and counts what it sees.
# This used to keep a number and rewrite the file. A request that read while another one rewrote it saw the file
# empty, took that for zero and wrote 1 back — the count went from 7 to 1 under the three requests verify_all makes
# at once, the script's own retries were then answered by "the old workers", and CI on ubuntu failed a scenario
# that holds (2026-12-25). An append-only count cannot go backwards, whatever overlaps.
since="$FAKE_FIX/since_reload"; n=0 lines=""
if [ -f "$since" ]; then
    printf 'request\n' >>"$since" 2>/dev/null || true
    lines="$(wc -l <"$since" 2>/dev/null | tr -d ' \t')"
    [ -n "$lines" ] || lines=1
    n=$((lines - 1))
fi
inc="$FAKE_FIX/inc.loaded"; [ -f "$inc" ] || inc="$FAKE_INC"
if [ "${FAKE_NGINX_STALE:-0}" -gt "$n" ] && [ -f "$FAKE_FIX/inc.old" ]; then inc="$FAKE_FIX/inc.old"; fi
if [ "${FAKE_NGINX_FLAKY:-}" = "$path" ] && [ ! -e "$FAKE_FIX/flaked" ]; then
    : > "$FAKE_FIX/flaked"
    echo 000
    exit 0
fi
python3 - "$inc" "$path" "${FAKE_NGINX_FAULT:-}" "${FAKE_HIDE:-}" <<'PY'
import os, re, sys
inc, path, fault, hide = sys.argv[1:5]
if (fault == 'assets' and path.startswith('assets/')) or fault == 'all' or path == hide:
    print('500' if fault else '404'); sys.exit()
try:
    source = open(inc).read()
except OSError:
    print('404'); sys.exit()
block = re.search(r"location \^~ /assets/ \{\n.*?\n\}\n", source, re.S)
if not path.startswith('assets/'):
    # Not a static path: nginx hands it to the Core, which serves the page it embeds.
    print('200'); sys.exit()
roots, seen = [], set()
while block:
    text = block.group(0)
    root = re.search(r"root ([^;]+);", text)
    if root:
        roots.append(root.group(1))
    jump = re.search(r"try_files \$uri (@\S+);", text)
    if not jump or jump.group(1) in seen:
        break
    seen.add(jump.group(1))
    block = re.search(r"location " + re.escape(jump.group(1)) + r" \{\n.*?\n\}\n", source, re.S)
for root in roots:
    if os.path.isfile(os.path.join(root, path)):
        print('200'); break
else:
    print('404')
PY
STUB
    chmod +x "$FIX/bin/nginx" "$FIX/bin/systemctl" "$FIX/bin/curl"
    export FAKE_FIX="$FIX"
}

# A web build: index.html naming its entry chunk, the chunk, and one more file under assets/.
web_build() {
    local dir="$1" chunk="$2"
    mkdir -p "$dir/assets"
    printf '<html><script type="module" src="/assets/index-%s.js"></script></html>\n' "$chunk" > "$dir/index.html"
    printf 'entry %s\n' "$chunk" > "$dir/assets/index-$chunk.js"
    printf 'other\n' > "$dir/assets/other-1.js"
}

core_html() { printf '<html><script type="module" src="/assets/index-%s.js"></script></html>\n' "$1" > "$FIX/core/index.html"; export FAKE_CORE_HTML="$FIX/core/index.html"; }

# The include as swaps leave it: the first root, then one fallback per older build.
chain_inc() {
    local first="$1"; shift
    {
        printf 'location ^~ /assets/ {\n    root %s;\n' "$first"
        if [ $# -eq 0 ]; then printf '    try_files $uri =404;\n'; else printf '    try_files $uri @f0;\n'; fi
        printf '    expires 1y;\n}\n\n'
        local i=0
        for root in "$@"; do
            printf 'location @f%d {\n    root %s;\n    try_files $uri ' "$i" "$root"
            if [ "$i" -eq $(( $# - 1 )) ]; then printf '=404'; else printf '@f%d' $((i + 1)); fi
            printf ';\n    expires 1y;\n}\n\n'
            i=$((i + 1))
        done
        printf 'location / {\n    proxy_pass http://127.0.0.1:3006;\n}\n'
    } > "$FIX/inc"
}

first_root() { awk '/location \^~ \/assets\/ \{/{found=1} found && /root /{print $2; exit}' "$FIX/inc" | tr -d ';'; }
root_count() { grep -c '    root ' "$FIX/inc" | tr -d ' '; }
reloads() { grep -c 'systemctl reload nginx' "$FIX/calls" | tr -d ' '; }

adopt() { bash "$SCRIPT" --adopt-core --publish-dir "$FIX/pub" --inc "$FIX/inc" --receipt-dir "$FIX/receipts" --hub-url "$CORE" --public-url "$PUBLIC" >"$FIX/out" 2>&1; }

# ---------------------------------------------------------------- scenarios
printf 'the Core published its page; nginx follows it\n'
setup
web_build "$FIX/pub/078-aaaaaaa" NEW
ln -s 078-aaaaaaa "$FIX/pub/current"
web_build "$FIX/www/berry-web-077-x" OLD7; web_build "$FIX/www/berry-web-076-x" OLD6; web_build "$FIX/www/berry-web-075-x" OLD5
web_build "$FIX/www/berry-web-074-x" OLD4; web_build "$FIX/www/berry-web-073-x" OLD3; web_build "$FIX/www/berry-web-072-x" OLD2; web_build "$FIX/www/berry-web-071-x" OLD1
chain_inc "$FIX/www/berry-web-077-x" "$FIX/www/berry-web-076-x" "$FIX/www/berry-web-075-x" "$FIX/www/berry-web-074-x" "$FIX/www/berry-web-073-x" "$FIX/www/berry-web-072-x" "$FIX/www/berry-web-071-x"
cp "$FIX/inc" "$FIX/inc.before"
core_html NEW
adopt; code=$?
check $code "--adopt-core succeeds (exit $code): $(tail -1 "$FIX/out")"
[ "$(first_root)" = "$FIX/pub/current" ] && pass "the first asset root is the Core's published page" || fail "first root is $(first_root)"
[ "$(root_count)" -eq 6 ] && pass "the chain keeps exactly 6 roots: the page and five before it ($(root_count))" || fail "the chain has $(root_count) roots"
grep -q 'root .*073-x' "$FIX/inc" && ! grep -q 'root .*072-x' "$FIX/inc" && ! grep -q 'root .*071-x' "$FIX/inc" \
    && grep -q 'try_files \$uri =404;' "$FIX/inc" && pass "the builds past the sixth left the chain, and the last one kept answers 404" || fail "the chain was not cut where it should be"
grep -q 'root .*077-x' "$FIX/inc" && pass "the build that was first stays as the fallback for older tabs" || fail "the displaced build is gone"
[ "$(reloads)" = 1 ] && pass "nginx was reloaded once" || fail "nginx was reloaded $(reloads) times"
[ -f "$FIX/receipts/swap-web-adopt-078-aaaaaaa-RECEIPT.txt" ] && pass "a receipt names the build" || fail "no receipt"

printf '\ndoing it again changes nothing and still verifies\n'
cp "$FIX/inc" "$FIX/inc.after"
adopt; code=$?
check $code "--adopt-core again succeeds (exit $code)"
cmp -s "$FIX/inc" "$FIX/inc.after" && [ "$(reloads)" = 2 ] && pass "the include is not rewritten, and nginx is reloaded for the check's sake" || fail "the include was rewritten"
grep -q 'the include already is in this shape' "$FIX/out" && pass "and it says so: the second run found the include in shape and wrote nothing" || fail "the second run did not recognise the include as already in shape (or wrote it again)"

printf '\na file nginx does not answer fails the swap — and the Core%s own page is left where it is\n' "'"
setup
web_build "$FIX/pub/078-aaaaaaa" NEW; ln -s 078-aaaaaaa "$FIX/pub/current"
web_build "$FIX/www/berry-web-077-x" OLD
chain_inc "$FIX/www/berry-web-077-x"
cp "$FIX/inc" "$FIX/inc.before"
core_html NEW
# The file is in the build, but nginx does not answer it (a permission, a mount, a typo in a map).
FAKE_HIDE="assets/other-1.js" adopt; code=$?
[ "$code" != 0 ] && pass "one file not served fails the swap (exit $code)" || fail "a missing file was accepted"
# Rolled back on the first real adopt (2026-12-25): the Core's HTML already named the new chunks and the old
# include served none of them, so the rollback made the page certain to be broken.
[ "$(first_root)" = "$FIX/pub/current" ] && pass "the include stays on the page the Core published: its HTML names these files" || fail "the include was changed back to $(first_root)"
grep -q 'include is left on it' "$FIX/out" && pass "it says the include is left, and why" || fail "it does not say what became of the include"

printf '\na dist of another build than the Core%s own is rolled back when nginx does not serve it\n' "'"
setup
web_build "$FIX/dist-079" NEW
web_build "$FIX/www/berry-web-077-x" OLD
chain_inc "$FIX/www/berry-web-077-x"
cp "$FIX/inc" "$FIX/inc.before"
core_html NEW
FAKE_HIDE="assets/other-1.js" bash "$SCRIPT" --tag 079-zzz --dist "$FIX/dist-079" --root "$FIX/www" --inc "$FIX/inc" --receipt-dir "$FIX/receipts" --hub-url "$CORE" --public-url "$PUBLIC" >"$FIX/out" 2>&1; code=$?
[ "$code" != 0 ] && pass "not served whole: the swap fails (exit $code)" || fail "accepted while nginx did not serve it"
cmp -s "$FIX/inc" "$FIX/inc.before" && pass "the include is back to what it was — a whole page of the build the Core also serves" || fail "the include was left changed"

printf '\nfor a moment after the reload, workers with the previous configuration still answer (the first real adopt, 2026-12-25)\n'
setup
web_build "$FIX/pub/079-aaaaaaa" NEW; ln -s 079-aaaaaaa "$FIX/pub/current"
web_build "$FIX/www/berry-web-078-x" OLD
chain_inc "$FIX/www/berry-web-078-x"
cp "$FIX/inc" "$FIX/inc.before"
core_html NEW
# The first six requests after the reload fall on workers that hold the old chain: 6 of 279 files came back 500 on the
# host, the include was rolled back, and a new Core was left behind an old include.
FAKE_NGINX_STALE=6 adopt; code=$?
check $code "the swap holds although the first requests after the reload were answered from the configuration before it (exit $code): $(tail -1 "$FIX/out")"
[ "$(first_root)" = "$FIX/pub/current" ] && [ "$(reloads)" = 1 ] && pass "the include keeps the new root, nginx reloaded once" || fail "the include is back to $(first_root), $(reloads) reloads"
grep -q 'nginx serves all 3 files of the build' "$FIX/out" && pass "and the whole build was asked for once the new configuration answered" || fail "the build was not verified"

printf '\na request that did not complete is asked again, not taken for a missing file\n'
setup
web_build "$FIX/pub/079-aaaaaaa" NEW; ln -s 079-aaaaaaa "$FIX/pub/current"
web_build "$FIX/www/berry-web-078-x" OLD
chain_inc "$FIX/www/berry-web-078-x"
cp "$FIX/inc" "$FIX/inc.before"
core_html NEW
FAKE_NGINX_FLAKY="assets/other-1.js" adopt; code=$?
check $code "one request that came back with nothing does not fail the swap (exit $code): $(tail -1 "$FIX/out")"
[ "$(first_root)" = "$FIX/pub/current" ] && pass "the include keeps the new root" || fail "the include was changed back"

printf '\nthe night of 2026-12-25: the Core answers 200 for its own chunk while nginx answers 500\n'
setup
web_build "$FIX/pub/078-aaaaaaa" NEW; ln -s 078-aaaaaaa "$FIX/pub/current"
web_build "$FIX/www/berry-web-077-x" OLD
chain_inc "$FIX/www/berry-web-077-x"
cp "$FIX/inc" "$FIX/inc.before"
core_html NEW
FAKE_NGINX_FAULT=assets adopt; code=$?
[ "$code" != 0 ] && pass "the swap fails although the Core serves its chunk (exit $code)" || fail "the swap passed while nginx answered 500"
[ "$(first_root)" = "$FIX/pub/current" ] && pass "the include is left on the Core's page, not rolled back behind a Core that names other files" || fail "the include was changed back"
grep -q 'nginx does not serve' "$FIX/out" && pass "it says how many files nginx did not serve" || fail "it does not say what nginx did"

printf '\na published page of another build than the Core is refused before anything changes\n'
setup
web_build "$FIX/pub/077-bbbbbbb" OLDB; ln -s 077-bbbbbbb "$FIX/pub/current"
web_build "$FIX/www/berry-web-076-x" OLD
chain_inc "$FIX/www/berry-web-076-x"
cp "$FIX/inc" "$FIX/inc.before"
core_html NEW
adopt; code=$?
[ "$code" != 0 ] && cmp -s "$FIX/inc" "$FIX/inc.before" && pass "refused (exit $code), the include untouched" || fail "a page of another build was adopted"
grep -q 'not the same build' "$FIX/out" && pass "it says the two are not the same build" || fail "it does not say why"

printf '\nwithout a URL that goes through nginx there is nothing to verify against\n'
setup
web_build "$FIX/pub/078-aaaaaaa" NEW; ln -s 078-aaaaaaa "$FIX/pub/current"
chain_inc "$FIX/www/berry-web-077-x"
cp "$FIX/inc" "$FIX/inc.before"
core_html NEW
bash "$SCRIPT" --adopt-core --publish-dir "$FIX/pub" --inc "$FIX/inc" --hub-url "$CORE" >"$FIX/out" 2>&1; code=$?
[ "$code" != 0 ] && grep -q -- '--public-url is required' "$FIX/out" && cmp -s "$FIX/inc" "$FIX/inc.before" && pass "refused (exit $code), the include untouched" || fail "it ran with nothing to verify against"

printf '\nthe page the Core keeps before this one stays in the chain — a tab that still shows it keeps loading (0.2.80 over 0.2.79, 2026-12-25)\n'
setup
web_build "$FIX/pub/080-cccccccc" NEW; ln -s 080-cccccccc "$FIX/pub/current"
web_build "$FIX/pub/079-bbbbbbb" PREV
web_build "$FIX/www/berry-web-078-x" OLD
chain_inc "$FIX/www/berry-web-078-x"
core_html NEW
# The Core keeps the page before this one on disk; without it in the chain its entry chunk answered 404 that day.
adopt; code=$?
check $code "--adopt-core succeeds with a page kept before it (exit $code): $(tail -1 "$FIX/out")"
[ "$(first_root)" = "$FIX/pub/current" ] && grep -q 'try_files \$uri @berry_published_079_bbbbbbb;' "$FIX/inc" \
    && pass "the first root jumps to the page kept before it" || fail "the page kept before it is not the first fallback"
grep -A1 '^location @berry_published_079_bbbbbbb {' "$FIX/inc" | grep -q "    root $FIX/pub/079-bbbbbbb;" \
    && pass "its root is where the Core keeps it" || fail "the fallback does not name where the Core keeps it"
code="$(PUBLIC_URL="$PUBLIC" curl -sS -m 20 -o /dev/null -w '%{http_code}' "$PUBLIC/assets/index-PREV.js")"
[ "$code" = 200 ] && pass "through nginx, a file only that page has comes back (index-PREV.js: $code)" || fail "a file of the page kept before it answers $code"
grep -q "root .*078-x" "$FIX/inc" && pass "the root that was first follows it" || fail "the root that was first is gone"
[ "$(root_count)" -le 6 ] && pass "the chain is still at most 6 roots ($(root_count))" || fail "the chain has $(root_count) roots"
receipt="$FIX/receipts/swap-web-adopt-080-cccccccc-RECEIPT.txt"
grep -qx "pages kept before: 079-bbbbbbb" "$receipt" && grep -q '079-bbbbbbb (assets/index-PREV.js)' "$receipt" \
    && pass "the receipt names the page kept and the file nginx answered" || fail "the receipt does not say what was asked of the page kept"
grep -q 'pages the Core keeps before this one, asked through nginx: 079-bbbbbbb (assets/index-PREV.js)' "$FIX/out" \
    && pass "it says what it asked of the page kept" || fail "it does not say what it asked of the page kept"
cp "$FIX/inc" "$FIX/inc.after"
adopt; code=$?
check $code "and again it succeeds (exit $code)"
cmp -s "$FIX/inc" "$FIX/inc.after" && grep -q 'the include already is in this shape' "$FIX/out" && pass "the include is not rewritten, and the second run says it found it in shape" || fail "the include was rewritten by the second run, or the run did not say it was in shape"

printf '\nthe Core moves on: the page it dropped leaves the chain, the one it keeps enters\n'
rm -rf "$FIX/pub/079-bbbbbbb"
web_build "$FIX/pub/081-dddddddd" NEWER; ln -sfn 081-dddddddd "$FIX/pub/current"
core_html NEWER
cp "$FIX/inc" "$FIX/inc.before"
adopt; code=$?
check $code "--adopt-core follows the Core (exit $code): $(tail -1 "$FIX/out")"
[ "$(first_root)" = "$FIX/pub/current" ] && grep -q 'try_files \$uri @berry_published_080_cccccccc;' "$FIX/inc" \
    && pass "the page kept now is the first fallback" || fail "the page kept now is not the first fallback"
! grep -q '079_bbbbbbb\|079-bbbbbbb' "$FIX/inc" && pass "the page the Core dropped is out of the include" || fail "the include still names the page the Core dropped"
code="$(PUBLIC_URL="$PUBLIC" curl -sS -m 20 -o /dev/null -w '%{http_code}' "$PUBLIC/assets/index-NEW.js")"
[ "$code" = 200 ] && pass "through nginx, the page before this one still answers (index-NEW.js: $code)" || fail "the page before this one answers $code"
bash "$SCRIPT" --check --publish-dir "$FIX/pub" --inc "$FIX/inc" --hub-url "$CORE" --public-url "$PUBLIC" >"$FIX/out" 2>&1; code=$?
check $code "--check passes and asks about the page kept (exit $code)"
grep -q 'pages the Core keeps before this one, asked through nginx: 080-cccccccc (assets/index-NEW.js)' "$FIX/out" \
    && pass "--check says the page kept is served" || fail "--check does not say what it asked of the page kept"

printf '\na page the Core keeps that nginx does not answer costs a reload, not the swap\n'
cp "$FIX/inc" "$FIX.inc.keep"
FAKE_HIDE="assets/index-NEW.js" adopt; code=$?
check $code "the swap holds (exit $code): $(tail -1 "$FIX/out")"
grep -q 'WARNING: pages the Core keeps that nginx does not serve — .* 080-cccccccc (assets/index-NEW.js)' "$FIX/out" \
    && pass "it warns about that page and names the file" || fail "it does not warn about the page nginx did not answer"
grep -q 'not served:    .*080-cccccccc (assets/index-NEW.js)' "$FIX/receipts/swap-web-adopt-081-dddddddd-RECEIPT.txt" \
    && pass "the receipt says the page was not served" || fail "the receipt is silent about it"
mv -f "$FIX.inc.keep" "$FIX/inc"

printf '\na later upgrade, during the reload: the entry chunk already comes back, the page kept before does not yet (a real nginx, 2026-12-25)\n'
web_build "$FIX/pub/082-eeeeeeee" NEXT; ln -sfn 082-eeeeeeee "$FIX/pub/current"
rm -rf "$FIX/pub/080-cccccccc"
core_html NEXT
# `current` already points at the new page, so the old workers answer the entry chunk too: it says nothing about the
# reload. What is new in the chain is the page kept before — the script has to wait for that, or it reads the
# transition as "that page is not served" (seen against a real nginx the same day).
FAKE_NGINX_STALE=10 adopt; code=$?
check $code "the swap holds and waits for the page kept (exit $code): $(tail -1 "$FIX/out")"
grep -q 'the reload is over once nginx answers assets/index-NEWER.js' "$FIX/out" && pass "it names the file only the page kept before has, and waits for it" || fail "it did not wait for the page kept before"
! grep -q 'WARNING' "$FIX/out" && pass "no page is reported unserved: the old configuration was not read as the state" || fail "it reported a page unserved during the reload"
grep -q 'asked through nginx: 081-dddddddd (assets/index-NEWER.js)' "$FIX/out" && pass "the page kept before is asked for once the reload is over" || fail "it does not say what it asked of the page kept"
grep -q 'not served:     none' "$FIX/receipts/swap-web-adopt-082-eeeeeeee-RECEIPT.txt" && pass "the receipt says so" || fail "the receipt does not say so"

printf '\n--check asks nginx, and changes nothing\n'
setup
web_build "$FIX/pub/078-aaaaaaa" NEW; ln -s 078-aaaaaaa "$FIX/pub/current"
chain_inc "$FIX/pub/current" "$FIX/www/gone"
cp "$FIX/inc" "$FIX/inc.before"
core_html NEW
bash "$SCRIPT" --check --publish-dir "$FIX/pub" --inc "$FIX/inc" --hub-url "$CORE" --public-url "$PUBLIC" >"$FIX/out" 2>&1; code=$?
check $code "--check passes when nginx serves the whole build (exit $code)"
cmp -s "$FIX/inc" "$FIX/inc.before" && [ "$(reloads)" = 0 ] && pass "--check changed nothing" || fail "--check changed something"
FAKE_NGINX_FAULT=assets bash "$SCRIPT" --check --publish-dir "$FIX/pub" --inc "$FIX/inc" --hub-url "$CORE" --public-url "$PUBLIC" >"$FIX/out" 2>&1; code=$?
[ "$code" != 0 ] && pass "--check fails when nginx does not serve the entry chunk (exit $code)" || fail "--check passed with nginx answering 500"

printf '\nnginx refusing the include rolls it back\n'
setup
web_build "$FIX/pub/078-aaaaaaa" NEW; ln -s 078-aaaaaaa "$FIX/pub/current"
web_build "$FIX/www/berry-web-077-x" OLD
chain_inc "$FIX/www/berry-web-077-x"
cp "$FIX/inc" "$FIX/inc.before"
core_html NEW
FAKE_NGINX_T=1 adopt; code=$?
[ "$code" != 0 ] && cmp -s "$FIX/inc" "$FIX/inc.before" && [ "$(reloads)" = 0 ] && pass "failed (exit $code), the include restored, nginx not reloaded" || fail "a refused include was kept"

printf '\nan older Core: --tag and --dist\n'
setup
web_build "$FIX/dist-076" OLD
web_build "$FIX/www/berry-web-075-x" OLDER
chain_inc "$FIX/www/berry-web-075-x"
core_html OLD
bash "$SCRIPT" --tag 076-abc --dist "$FIX/dist-076" --root "$FIX/www" --inc "$FIX/inc" --receipt-dir "$FIX/receipts" --hub-url "$CORE" --public-url "$PUBLIC" >"$FIX/out" 2>&1; code=$?
check $code "--tag/--dist succeeds for the build the Core's HTML names (exit $code): $(tail -1 "$FIX/out")"
[ "$(first_root)" = "$FIX/www/berry-web-076-abc" ] && [ -f "$FIX/www/berry-web-076-abc/assets/other-1.js" ] && pass "installed and made the first root" || fail "not installed or not first: $(first_root)"
[ -f "$FIX/receipts/swap-web-076-abc-RECEIPT.txt" ] && pass "a receipt names the tag" || fail "no receipt"
# …and refused when it is another build than the Core's.
web_build "$FIX/dist-other" ANOTHER
cp "$FIX/inc" "$FIX/inc.before"
bash "$SCRIPT" --tag 077-zzz --dist "$FIX/dist-other" --root "$FIX/www" --inc "$FIX/inc" --receipt-dir "$FIX/receipts" --hub-url "$CORE" --public-url "$PUBLIC" >"$FIX/out" 2>&1; code=$?
[ "$code" != 0 ] && cmp -s "$FIX/inc" "$FIX/inc.before" && pass "a dist of another build than the Core's is refused (exit $code), the include untouched" || fail "a dist of another build was swapped in"

rm -rf "$FIX"
printf '\n%s\n' "$( [ "$failures" -eq 0 ] && echo 'swap-web.test.sh: every scenario held' || echo "swap-web.test.sh: $failures FAILED" )"
[ "$failures" -eq 0 ]
