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
#   curl      — independent health responses selected by the running PID
#   file      — fixtures are executable CLI scripts, not system binaries
#   sqlite3   — the database backup (a file)
# Run: bash deploy/scripts/swap-hub.test.sh        (exit 0 = every scenario held)
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly HERE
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
    FIX="$(mktemp -d "${TMPDIR:-/tmp}/swap-hub-test.XXXXXX")" || exit 1
    mkdir -p "$FIX/bin" "$FIX/stub" "$FIX/data" "$FIX/stage" "$FIX/dropin" "$FIX/state/4242" "$FIX/state/99001" || exit 1
    : > "$FIX/state/calls"
    printf '4242' > "$FIX/state/pid"
    printf '%s\n' '#!/bin/sh' 'echo "berry-bot version: 0.1.0 (api v1)"' > "$FIX/bin/berry-bot"
    cat > "$FIX/asset" <<'CLI'
#!/bin/sh
version=0.2.0
case "$FAULT:$0" in
    cli:*|running-version:*/exe) version=0.2.1 ;;
esac
echo "berry-bot version: $version (api v1)"
CLI
    chmod +x "$FIX/bin/berry-bot" "$FIX/asset"
    ln "$FIX/bin/berry-bot" "$FIX/state/4242/exe" || exit 1
    printf '{"cliApiToken":"kept-me","corsOrigins":["https://example.test"]}\n' > "$FIX/data/settings.json"
    cp "$FIX/data/settings.json" "$FIX/state/initial"
    SHA="" EXTRA_ARGS="" FAULT=""
    export FAULT
    cat > "$FIX/stub/file" <<'STUB'
#!/bin/sh
echo 'ELF executable'
STUB
    cat > "$FIX/stub/install" <<'STUB'
#!/bin/sh
[ "$FAULT" != install ] || exit 1
if [ "$FAULT" = interrupt ]; then kill -TERM "$PPID"; exit 1; fi
cp "$3" "$4" || exit 1
if [ "$FAULT" = hash ]; then echo bad >> "$4"; fi
STUB
    cat > "$FIX/stub/mv" <<'STUB'
#!/bin/sh
case "$FAULT:$2" in
    rename:*/berry-bot.new|backup:*/berry-bot.bak.*|restore:*/berry-bot.restore.*) exit 1 ;;
esac
exec /bin/mv "$@"
STUB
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
        case "$prop" in
            LoadState) if [ "$FAULT" = missing-unit ]; then echo not-found; else echo loaded; fi ;;
            MainPID) cat "$state/pid" ;;
            ActiveState) if [ "$(cat "$state/pid")" = 0 ]; then echo inactive; else echo active; fi ;;
            *) echo timestamp ;;
        esac ;;
    stop)
        if [ "$FAULT" = auto-restarted ]; then
            mkdir -p "$state/4243"
            ln -f "$state/4242/exe" "$state/4243/exe"
            echo 4243 > "$state/pid"
            exit 1
        fi
        [ "$FAULT" != stop ] || exit 1
        printf '0' > "$state/pid"
        if [ "$FAULT" = final-write ]; then
            python3 - "$DB_PATH" <<'ENDWRITE'
import sqlite3,sys
with sqlite3.connect(sys.argv[1]) as db:
    db.execute("INSERT INTO messages VALUES ('last-write',NULL,NULL)")
ENDWRITE
        fi
        if [ "$FAULT" = partial-stop ]; then exit 1; fi ;;
    start)
        bin="$state/../bin/berry-bot"
        if cmp -s "$bin" "$state/../asset"; then
            echo '{}' > "$state/../data/settings.json"
            case "$FAULT" in
                start|restart|old-health|restore) exit 1 ;;
                pid) exit 0 ;;
                runtime-hash) echo '# changed' >> "$bin" ;;
                wrong-exe) bin="$state/4242/exe" ;;
            esac
            pid=99001
        else
            [ "$FAULT" != restart ] || exit 1
            pid=4242
            touch "$state/restarted"
        fi
        [ "$bin" -ef "$state/$pid/exe" ] || ln -f "$bin" "$state/$pid/exe" || exit 1
        echo "$pid" > "$state/pid" ;;
    daemon-reload)
        if [ "$FAULT" = reload ] && [ ! -f "$state/reloaded" ]; then touch "$state/reloaded"; exit 1; fi ;;
    reset-failed) case "$FAULT" in unloaded|missing-unit) exit 1 ;; esac ;;
    *) exit 1 ;;
esac
exit 0
STUB

    cat > "$FIX/stub/curl" <<'STUB'
#!/usr/bin/env bash
set -uo pipefail
state="${FAKE_STATE:?}"
version='"v-test-stack"'
status=ok
if [ "$(cat "$state/pid")" = 4242 ] || [ "$FAULT" = auto-restarted ]; then
    version=null
    if [ "$FAULT" = old-health ] && [ -f "$state/restarted" ]; then status=error; fi
else
    case "$FAULT" in
        pid-race) echo 99002 > "$state/pid" ;;
        health-tag) version='"v-other"' ;;
        health-status) status=error ;;
        invalid-json) echo '{"status":"ok","version":"v-test-stack"'; exit 0 ;;
    esac
fi
printf '{"status":"%s", "version":%s}\n' "$status" "$version"
STUB

    cat > "$FIX/stub/sqlite3" <<'STUB'
#!/usr/bin/env bash
# sqlite3 <db> ".backup '<path>'"
if [ "$1" = '-readonly' ]; then
    if [ "$FAULT" = corrupt-backup ]; then echo corrupt; else echo ok; fi
    exit 0
fi
backup=${2#*.backup \'}
backup=${backup%\'}
printf 'fixture database\n' > "$backup"
printf 'backed up\n' > "${FAKE_DB_BACKUP_LOG:-/dev/null}"
exit 0
STUB

    chmod +x "$FIX/stub/"* || exit 1
}

teardown_fixture() {
    [ -n "${FIX:-}" ] && rm -rf "$FIX"
}

# Run the swap script against the fixture. Everything it would touch is under $FIX.
run_swap() {
    [ -x "$FIX/stub/systemctl" ] && [ -x "$FIX/stub/curl" ] || exit 1
    PATH="$FIX/stub:$PATH" \
    FAKE_STATE="$FIX/state" \
    DB_PATH="$FIX/data/berry.db" BERRY_HOME="$FIX/data" \
    SWAP_PROC_ROOT="$FIX/state" SWAP_HEALTH_TIMEOUT_S=0 SWAP_STOP_TIMEOUT_S=0 \
    FAKE_DB_BACKUP_LOG="$FIX/state/db-backup" \
    SWAP_LOCK_DIR="$FIX/state/swap.lock.d" \
    SWAP_DROPIN_DIR="$FIX/dropin" \
    bash "$SCRIPT" \
        --tag "$TAG" \
        --asset "$FIX/asset" --expect-app-version 0.2.0 \
        --sha256 "${SHA:-$(sha256_of "$FIX/asset")}" \
        --bin "$FIX/bin/berry-bot" \
        --service berry-hub \
        --data-dir "$FIX/data" \
        --stage-dir "$FIX/stage" \
        --health-url "http://fixture.invalid/health" \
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
[ "$(sha256_of "$FIX/bin/berry-bot")" = "$(sha256_of "$FIX/asset")" ] && pass "installs the asset" || fail "the asset is not what is at --bin"
grep -q "^Environment=BERRY_BUILD_TAG=$TAG$" "$FIX/dropin/20-build-tag.conf" 2>/dev/null \
    && pass "writes the build-tag drop-in" || fail "the drop-in does not carry the tag"
grep -q "^tag=$TAG$" "$FIX/stage/RECEIPT.txt" 2>/dev/null && pass "leaves a receipt" || fail "no receipt"
grep -q "^previousSha256=" "$FIX/stage/RECEIPT.txt" 2>/dev/null && pass "the receipt names the build it replaced" || fail "receipt has no previous hash"
ls "$FIX/data/settings.json.bak.pre-$TAG-"* >/dev/null 2>&1 && pass "backs up settings.json" || fail "settings.json was not backed up"
[ -f "$FIX/bin/berry-bot.bak.pre-$TAG-prev" ] && pass "keeps the previous binary for a rollback" || fail "no rollback binary"
[ ! -d "$FIX/state/swap.lock.d" ] && pass "releases the lock" || fail "the lock was left behind"
for pin in "--service berry-hub" "--bin $FIX/bin/berry-bot" "--health-url http://fixture.invalid/health" "--data-dir $FIX/data" "DB_PATH=$FIX/data/berry.db"; do
    grep -Fq -- "$pin" "$FIX/stage/RECEIPT.txt" && pass "rollback pins $pin" || fail "missing $pin"
done
teardown_fixture

setup_fixture
printf 'fixture' > "$FIX/data/berry.db"
FAULT=corrupt-backup
run_swap
status=$?
[ "$status" -eq 4 ] && pass "rejects unreadable backup" || fail "bad backup exit $status"
stopped && fail "stopped before a usable backup" || pass "preserves service when backup check fails"
teardown_fixture

setup_fixture
EXTRA_ARGS=--require-idle
run_swap
status=$?
[ "$status" -eq 4 ] && pass "idle preflight fails closed for unknown database" || fail "idle guard returned $status"
stopped && fail "idle preflight stopped the service" || pass "no stop on unreadable cutover state"
teardown_fixture

setup_fixture
FAULT=final-write
EXTRA_ARGS="--require-idle --skip-db-backup"
python3 - "$FIX/data/berry.db" <<'ENDDB'
import sqlite3,sys
with sqlite3.connect(sys.argv[1]) as db:
    db.executescript('''CREATE TABLE session_turns(ended_at); CREATE TABLE sessions(agent_state);
        CREATE TABLE session_jobs(status,heartbeat_at); CREATE TABLE messages(local_id,invoked_at,scheduled_at);''')
ENDDB
run_swap
status=$?
[ "$status" -eq 5 ] && [ -f "$FIX/state/restarted" ] && pass "restarted original service after late write" || fail "drain exit $status"
grep -qx 'result=deferred-after-drain' "$FIX/stage/RECEIPT.txt" && pass "records the interrupted cutover" || fail "no drain receipt"
python3 - "$FIX/data/berry.db" <<'ENDCHECK' || fail "late write lost"
import sqlite3,sys
with sqlite3.connect(sys.argv[1]) as db:
    assert db.execute('SELECT * FROM messages').fetchall()==[('last-write',None,None)]
ENDCHECK
teardown_fixture

# ---- 2. a build that is not the one on the checksums ---------------------------
setup_fixture
SHA="0000000000000000000000000000000000000000000000000000000000000000"
run_swap
status=$?
[ "$status" -eq 3 ] && pass "exits 3 on a sha256 mismatch" || fail "exit $status (expected 3)"
stopped && fail "stopped the service for an asset it had not verified" || pass "does not stop the service"
[ "$(sha256_of "$FIX/bin/berry-bot")" != "$(sha256_of "$FIX/asset")" ] && pass "installs nothing" || fail "installed an unverified asset"
teardown_fixture

setup_fixture
FAULT=unloaded
run_swap
status=$?
[ "$status" -eq 0 ] && pass "accepts inactive unit unloaded by daemon-reload after verifying its definition" || fail "unloaded exit $status"
teardown_fixture

setup_fixture
FAULT=missing-unit
run_swap
status=$?
[ "$status" -eq 8 ] && pass "missing unit definition is never a verified restart" || fail "missing-unit exit $status"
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
FAULT=stop
run_swap
status=$?
[ "$status" -eq 5 ] && pass "exits 5 when the service does not stop" || fail "exit $status (expected 5)"
[ "$(sha256_of "$FIX/bin/berry-bot")" != "$(sha256_of "$FIX/asset")" ] && pass "installs nothing over a live process" || fail "installed over a running hub"
teardown_fixture

setup_fixture
FAULT=auto-restarted
run_swap
status=$?
[ "$status" -eq 5 ] && pass "supervisor replacement verified as the old binary" || fail "auto-restarted exit $status"
[ "$(grep -c '^stop ' "$FIX/state/calls")" -eq 1 ] && pass "never stops the replacement again" || fail "issued a second stop"
grep -qx 'databaseRollback=preserve-current-manual-snapshot-only' "$FIX/stage/RECEIPT.txt" && pass "database recovery policy in receipt" || fail "no database policy"
teardown_fixture

# ---- 5. a build that does not come up on its version --------------------------
setup_fixture
previous_sha="$(sha256_of "$FIX/bin/berry-bot")"
FAULT=health-tag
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

# A matching health label must not mask the wrong process, bytes or CLI version.
for scenario in cli backup partial-stop reload install interrupt rename hash start pid pid-race wrong-exe runtime-hash running-version health-status invalid-json restart old-health restore inactive absent; do
    setup_fixture
    FAULT="$scenario"
    echo unrelated > "$FIX/bin/berry-bot.new"
    previous_sha="$(sha256_of "$FIX/bin/berry-bot")"
    printf '[Service]\nEnvironment=KEEP=old\n' > "$FIX/dropin/20-build-tag.conf"
    cp "$FIX/dropin/20-build-tag.conf" "$FIX/state/original.conf"
    expected=6 result=rolled-back pid=4242
    case "$scenario" in
        cli|hash) expected=3 ;;
        backup|install|interrupt) expected=4 ;;
        partial-stop) expected=5 result=stop-failed ;;
        restart|restore|old-health) expected=8 result=rollback-failed ;;
        inactive|absent)
            pid=0 FAULT=health-status
            echo 0 > "$FIX/state/pid"
            if [ "$scenario" = absent ]; then rm "$FIX/bin/berry-bot" "$FIX/data/settings.json"; fi ;;
    esac
    run_swap
    status=$?
    receipt="$FIX/stage/RECEIPT.txt"
    check_case() {
        [ "$status" = "$expected" ] && [ ! -d "$FIX/state/swap.lock.d" ] || return 1
        [ "$(cat "$FIX/bin/berry-bot.new")" = unrelated ] || return 1
        if compgen -G "$FIX/bin/berry-bot.stage.*" >/dev/null; then return 1; fi
        if [ "$expected" -lt 5 ]; then ! stopped || return 1
        else grep -qx "result=$result" "$receipt" || return 1; fi
        if [ "$expected" = 8 ]; then ! grep -qx 'result=rolled-back' "$receipt"; return $?; fi
        cmp -s "$FIX/dropin/20-build-tag.conf" "$FIX/state/original.conf" && [ "$(cat "$FIX/state/pid")" = "$pid" ] || return 1
        if [ "$scenario" = absent ]; then
            [ ! -e "$FIX/bin/berry-bot" ] && [ ! -e "$FIX/data/settings.json" ]
        else
            cmp -s "$FIX/data/settings.json" "$FIX/state/initial" && [ "$(sha256_of "$FIX/bin/berry-bot")" = "$previous_sha" ]
        fi
    }
    if check_case; then pass "$scenario: exit $expected and state verified"
    else fail "$scenario: exit $status, expected $expected and matching state"; cat "$FIX/state/stderr"; fi
    teardown_fixture
done

if [ "$failures" -ne 0 ]; then
    printf '\n%d scenario(s) failed\n' "$failures" >&2
    exit 1
fi
printf '\nall scenarios held\n'
