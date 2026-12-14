#!/usr/bin/env bash
#
# swap-hub.test.sh — the self-test for `swap-hub.sh`.
#
# The swap script is the only code in this repository that stops the production
# hub, and it had no gate at all: a syntax error, a dead rollback branch or a
# lock that does not lock is found on the night of a deployment, in the window
# where debugging is most expensive (2026-12-11 audit, T1).
#
# Every command that would touch the machine is a stub on `PATH`:
#   systemctl — the unit, its MainPID and its state, in a file
#   curl      — `/health`, read straight off the build-tag drop-in
#   sqlite3   — the database backup (a file)
# The asset is a real binary of this platform (`/bin/sh`), because the script
# sniffs the file type before it installs anything.
#
# Run: bash deploy/scripts/swap-hub.test.sh        (exit 0 = every scenario held)
set -uo pipefail

readonly HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly SCRIPT="$HERE/swap-hub.sh"
readonly TAG="v-test-stack"

failures=0
pass() { printf '  ok   %s\n' "$1"; }
fail() { printf '  FAIL %s\n' "$1"; failures=$((failures + 1)); }

sha256_of() {
    if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
    else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

# ---- the stubs -----------------------------------------------------------------
# One fixture directory per scenario, so a scenario cannot see another's state.
setup_fixture() {
    FIX="$(mktemp -d "${TMPDIR:-/tmp}/swap-hub-test.XXXXXX")"
    mkdir -p "$FIX/bin" "$FIX/stub" "$FIX/data" "$FIX/stage" "$FIX/dropin" "$FIX/state"
    : > "$FIX/state/calls"
    printf '0' > "$FIX/state/pid"

    # The binary that is running now: a file of its own, so "installed the asset" and "put the previous one back" are
    # different hashes and a scenario cannot pass by accident.
    printf '#!/bin/sh\n# the build that is live now\nexit 0\n' > "$FIX/bin/berry-bot"
    chmod +x "$FIX/bin/berry-bot"
    printf '{"cliApiToken":"kept-me","corsOrigins":["https://example.test"]}\n' > "$FIX/data/settings.json"

    # A scenario sets these before it calls `run_swap`; a prefix assignment on a function call is not scoped in bash,
    # and one scenario's stub behaviour leaking into the next is how a suite says "ok" about the wrong thing.
    FAKE_STOP_FAILS=0
    FAKE_START_FAILS=0
    FAKE_HEALTH_IGNORE_DROPIN=0
    FAKE_HEALTH_VERSION=""
    SHA=""
    EXTRA_ARGS=""
    # The stubs read these: a plain assignment is not a child's environment.
    export FAKE_STOP_FAILS FAKE_START_FAILS FAKE_HEALTH_IGNORE_DROPIN FAKE_HEALTH_VERSION

    cat > "$FIX/stub/systemctl" <<'STUB'
#!/usr/bin/env bash
set -uo pipefail
state="${FAKE_STATE:?}"
printf '%s\n' "$*" >> "$state/calls"
case "${1:-}" in
    show)
        # show -p MainPID --value <unit>
        case "${2:-}" in
            -p) prop="${3:-MainPID}" ;;
            -p*) prop="${2#-p}" ;;
            *) prop="MainPID" ;;
        esac
        if [ "$prop" = "MainPID" ]; then cat "$state/pid"; else printf 'Fri 2026-12-11 09:42:24 CST\n'; fi
        ;;
    stop)
        # A stop that does not take keeps the pid: the script must give up rather than install over a live process.
        [ "${FAKE_STOP_FAILS:-0}" = "1" ] || printf '0' > "$state/pid"
        ;;
    start)
        [ "${FAKE_START_FAILS:-0}" = "1" ] && exit 1
        printf '%s' "${FAKE_NEW_PID:-99001}" > "$state/pid"
        ;;
    reset-failed|daemon-reload) ;;
    *) : ;;
esac
exit 0
STUB

    cat > "$FIX/stub/curl" <<'STUB'
#!/usr/bin/env bash
set -uo pipefail
# -o <file> <url>: a download. Otherwise: /health, which reports whatever build tag is installed.
out=""
while [ $# -gt 0 ]; do
    case "$1" in
        -o) out="${2:?}"; shift 2 ;;
        -*) shift ;;
        *) break ;;
    esac
done
if [ -n "$out" ]; then
    cp "${FAKE_CURL_SOURCE:?}" "$out"
    exit 0
fi
version="${FAKE_HEALTH_VERSION:-}"
if [ -z "$version" ] && [ "${FAKE_HEALTH_IGNORE_DROPIN:-0}" != "1" ]; then
    dropin="${FAKE_DROPIN_DIR:?}/20-build-tag.conf"
    [ -f "$dropin" ] && version="$(sed -n 's/.*BERRY_BUILD_TAG=//p' "$dropin" | tail -1)"
fi
[ -n "$version" ] || version="none"
printf '{"status":"ok","protocolVersion":1,"version":"%s","capabilities":{}}\n' "$version"
STUB

    cat > "$FIX/stub/sqlite3" <<'STUB'
#!/usr/bin/env bash
# sqlite3 <db> ".backup '<path>'"
printf 'backed up\n' > "${FAKE_DB_BACKUP_LOG:-/dev/null}"
exit 0
STUB

    chmod +x "$FIX/stub/"*
}

teardown_fixture() {
    [ -n "${FIX:-}" ] && rm -rf "$FIX"
}

# Run the swap script against the fixture. Everything it would touch is under $FIX.
run_swap() {
    PATH="$FIX/stub:$PATH" \
    FAKE_STATE="$FIX/state" \
    FAKE_DROPIN_DIR="$FIX/dropin" \
    FAKE_DB_BACKUP_LOG="$FIX/state/db-backup" \
    SWAP_LOCK_DIR="$FIX/state/swap.lock.d" \
    SWAP_DROPIN_DIR="$FIX/dropin" \
    bash "$SCRIPT" \
        --tag "$TAG" \
        --asset "${ASSET:-/bin/sh}" \
        --sha256 "${SHA:-$(sha256_of /bin/sh)}" \
        --bin "$FIX/bin/berry-bot" \
        --service berry-hub \
        --data-dir "$FIX/data" \
        --stage-dir "$FIX/stage" \
        --health-url "http://127.0.0.1:3006/health" \
        ${EXTRA_ARGS:-} \
        >"$FIX/state/stdout" 2>"$FIX/state/stderr"
}

stopped() { grep -q '^stop ' "$FIX/state/calls" 2>/dev/null; }

echo "swap-hub.sh — self-test"

# ---- 1. the happy path ---------------------------------------------------------
setup_fixture
run_swap
status=$?
[ "$status" -eq 0 ] && pass "exits 0 on a build that comes up" || { fail "exit $status (expected 0)"; cat "$FIX/state/stderr"; }
[ "$(sha256_of "$FIX/bin/berry-bot")" = "$(sha256_of /bin/sh)" ] && pass "installs the asset" || fail "the asset is not what is at --bin"
grep -q "^Environment=BERRY_BUILD_TAG=$TAG$" "$FIX/dropin/20-build-tag.conf" 2>/dev/null \
    && pass "writes the build-tag drop-in" || fail "the drop-in does not carry the tag"
grep -q "^tag=$TAG$" "$FIX/stage/RECEIPT.txt" 2>/dev/null && pass "leaves a receipt" || fail "no receipt"
grep -q "^previousSha256=" "$FIX/stage/RECEIPT.txt" 2>/dev/null && pass "the receipt names the build it replaced" || fail "receipt has no previous hash"
ls "$FIX/data/settings.json.bak.pre-$TAG-"* >/dev/null 2>&1 && pass "backs up settings.json" || fail "settings.json was not backed up"
[ -f "$FIX/bin/berry-bot.bak.pre-$TAG-prev" ] && pass "keeps the previous binary for a rollback" || fail "no rollback binary"
[ ! -d "$FIX/state/swap.lock.d" ] && pass "releases the lock" || fail "the lock was left behind"
teardown_fixture

# ---- 2. a build that is not the one on the checksums ---------------------------
setup_fixture
SHA="0000000000000000000000000000000000000000000000000000000000000000"
run_swap
status=$?
[ "$status" -eq 3 ] && pass "exits 3 on a sha256 mismatch" || fail "exit $status (expected 3)"
stopped && fail "stopped the service for an asset it had not verified" || pass "does not stop the service"
[ "$(sha256_of "$FIX/bin/berry-bot")" != "$(sha256_of /bin/sh)" ] && pass "installs nothing" || fail "installed an unverified asset"
teardown_fixture

# ---- 3. settings.json that does not parse --------------------------------------
setup_fixture
printf '{ not json' > "$FIX/data/settings.json"
run_swap
status=$?
[ "$status" -eq 4 ] && pass "exits 4 when settings.json does not parse" || fail "exit $status (expected 4)"
stopped && fail "stopped the service with a settings.json it could not read" || pass "does not stop the service"
teardown_fixture

# ---- 4. a service that does not stop -------------------------------------------
setup_fixture
printf '4242' > "$FIX/state/pid"
FAKE_STOP_FAILS=1
run_swap
status=$?
[ "$status" -eq 5 ] && pass "exits 5 when the service does not stop" || fail "exit $status (expected 5)"
[ "$(sha256_of "$FIX/bin/berry-bot")" != "$(sha256_of /bin/sh)" ] && pass "installs nothing over a live process" || fail "installed over a running hub"
teardown_fixture

# ---- 5. a build that does not come up on its version --------------------------
setup_fixture
previous_sha="$(sha256_of "$FIX/bin/berry-bot")"
FAKE_HEALTH_IGNORE_DROPIN=1
FAKE_HEALTH_VERSION="v-old-stack"
run_swap
status=$?
[ "$status" -eq 6 ] && pass "exits 6 when /health reports another build" || fail "exit $status (expected 6)"
[ "$(sha256_of "$FIX/bin/berry-bot")" = "$previous_sha" ] && pass "puts the previous binary back" || fail "the rollback did not restore the binary"
grep -q '^result=rolled-back$' "$FIX/stage/RECEIPT.txt" 2>/dev/null && pass "records why it rolled back" || fail "no rollback receipt"
[ ! -f "$FIX/dropin/20-build-tag.conf" ] && pass "takes the build tag back off" || fail "left a build tag for a build that is not running"
teardown_fixture

# ---- 6. one swap at a time -----------------------------------------------------
setup_fixture
mkdir -p "$FIX/state/swap.lock.d"
run_swap
status=$?
[ "$status" -eq 7 ] && pass "exits 7 while another swap holds the lock" || fail "exit $status (expected 7)"
stopped && fail "stopped the service while another swap was running" || pass "does not stop the service"
teardown_fixture

# ---- 7. a lock left behind by a killed swap -----------------------------------
setup_fixture
mkdir -p "$FIX/state/swap.lock.d"
# Older than an hour: not a swap any more, and the next one must not be blocked for ever.
touch -t "$(date -v-2H +%Y%m%d%H%M 2>/dev/null || date -d '2 hours ago' +%Y%m%d%H%M)" "$FIX/state/swap.lock.d" 2>/dev/null || true
run_swap
status=$?
[ "$status" -eq 0 ] && pass "drops a lock older than an hour" || fail "exit $status (expected 0: a stale lock is not a lock)"
teardown_fixture

# ---- 8. dry run ----------------------------------------------------------------
setup_fixture
previous_sha="$(sha256_of "$FIX/bin/berry-bot")"
EXTRA_ARGS="--dry-run"
run_swap
status=$?
[ "$status" -eq 0 ] && pass "exits 0 for a dry run" || fail "exit $status (expected 0)"
stopped && fail "stopped the service in a dry run" || pass "stops nothing"
[ "$(sha256_of "$FIX/bin/berry-bot")" = "$previous_sha" ] && pass "installs nothing" || fail "installed in a dry run"
[ ! -f "$FIX/dropin/20-build-tag.conf" ] && pass "writes no build tag" || fail "wrote a drop-in in a dry run"
grep -q 'would stop' "$FIX/state/stdout" && pass "says what it would do" || fail "the dry run does not say what it would do"
teardown_fixture

# ---- 9. usage ---------------------------------------------------------------
if bash "$SCRIPT" --tag v-x >/dev/null 2>&1; then
    fail "accepted a swap with no --sha256"
else
    pass "refuses a swap with no --sha256"
fi

if [ "$failures" -ne 0 ]; then
    printf '\n%d scenario(s) failed\n' "$failures" >&2
    exit 1
fi
printf '\nall scenarios held\n'
