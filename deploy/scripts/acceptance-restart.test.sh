#!/usr/bin/env bash
#
# acceptance-restart.test.sh — the self-test for `acceptance-restart.sh`.
#
# The acceptance run is what says a build is good, so it is the one script that must not be able to say "green"
# about a build that is not: a step that cannot fail, a plan check that passes on the wrong body, or a `--dry-run`
# that starts a run are all found here, offline, with a fake `curl` on PATH (2026-12-11 audit, C).
#
# The stub answers from a fixture directory, one file per (method, path), slugged `METHOD_path_with_underscores`:
# `<slug>.code` + `<slug>.body` + `<slug>.headers`, or a queue per part — `<slug>.cqueue` (statuses), `<slug>.queue`
# (body files), `<slug>.hqueue` (header files) — one line consumed per call (that is how "the run of the moment
# before / after", the restart poll, and the `200`→`304` of a conditional request are expressed; the last entry is
# not consumed, so a repeated call keeps answering). Every call it serves is appended to a `calls` file, and every
# header it sent to a `headers` file, so a scenario can also assert what was *not* sent — that a refused option never
# reaches the hub, and that `If-None-Match` does.
#
# CI: yes — `.github/workflows/test.yml`, job `core`, step "Deploy acceptance
# script self-test (fake hub, offline)" (`timeout-minutes: 10`). It lives in that
# job rather than a new one because it needs `bash` and `python3` only, and that
# job already runs on every push and pull request (no `paths:` filter, it is the
# required check), so a change here or in `acceptance-restart.sh` is covered with
# no path entry to drift out of date.
#
# Run: bash deploy/scripts/acceptance-restart.test.sh        (exit 0 = every scenario held)
set -uo pipefail

readonly HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly SCRIPT="$HERE/acceptance-restart.sh"

failures=0
pass() { printf '  ok   %s\n' "$1"; }
fail() { printf '  FAIL %s\n' "$1"; failures=$((failures + 1)); }

# ---- the stub ---------------------------------------------------------------------------------------------------

make_stub() {
    STUB_DIR="$(mktemp -d "${TMPDIR:-/tmp}/acceptance-stub.XXXXXX")"
    cat > "$STUB_DIR/curl" <<'STUB'
#!/usr/bin/env bash
# A curl that answers from files: `$FAKE_ROOT/<slug>.code` + `.body` + `.headers`, or a queue per part —
# `<slug>.cqueue` (statuses), `<slug>.queue` (body files), `<slug>.hqueue` (header files) — one line consumed per
# call, the last one kept so a repeated call keeps answering. Three queues instead of one because a conditional
# request changes all three at once: the same rows come back `200` with a body and then `304` with none and a newer
# clock. Every call is recorded (`calls`), and so is every header it sent (`headers`), so a scenario can also assert
# what did *not* reach the hub.
set -uo pipefail
root="${FAKE_ROOT:?}"
out=""
url=""
method="GET"
dump=""
while [ $# -gt 0 ]; do
    case "$1" in
        -o) out="$2"; shift 2 ;;
        -D) dump="$2"; shift 2 ;;
        -w) shift 2 ;;
        -X) method="$2"; shift 2 ;;
        -H)
            printf 'header %s\n' "${2:-}" >> "${FAKE_STATE:?}/headers"
            case "${2:-}" in Authorization:*) printf 'auth %s\n' "${2#Authorization: Bearer }" >> "${FAKE_STATE:?}/calls" ;; esac
            shift 2 ;;
        --max-time | --data-binary) shift 2 ;;
        -*) shift ;;
        *) url="$1"; shift ;;
    esac
done
path="/${url#*://*/}"
printf '%s %s\n' "$method" "$path" >> "${FAKE_STATE:?}/calls"

slug="$(printf '%s%s' "$method" "$path" | tr '/' '_' | tr -d '?&=')"

# One line of a queue, consumed: the last line stays, so a call after the queue is spent keeps answering.
pop() { # file -> first line
    local file="$1" first lines
    first="$(head -n 1 "$file")"
    lines="$(wc -l < "$file" | tr -d ' ')"
    if [ "${lines:-0}" -gt 1 ]; then
        tail -n +2 "$file" > "$file.tmp" && mv "$file.tmp" "$file"
    fi
    printf '%s' "$first"
}

body_file="$root/$slug.body"
if [ -f "$root/$slug.queue" ]; then body_file="$(pop "$root/$slug.queue")"; fi
code="404"
if [ -f "$root/$slug.cqueue" ]; then
    code="$(pop "$root/$slug.cqueue")"
elif [ -f "$root/$slug.code" ]; then
    code="$(cat "$root/$slug.code")"
fi
header_file=""
if [ -f "$root/$slug.hqueue" ]; then
    header_file="$(pop "$root/$slug.hqueue")"
elif [ -f "$root/$slug.headers" ]; then
    header_file="$root/$slug.headers"
fi
if [ -n "$dump" ]; then
    if [ -n "$header_file" ] && [ -f "$header_file" ]; then cp "$header_file" "$dump"; else : > "$dump"; fi
fi
if [ -n "$out" ]; then
    if [ -f "$body_file" ]; then cp "$body_file" "$out"; else : > "$out"; fi
else
    [ -f "$body_file" ] && cat "$body_file"
fi
printf '%s' "$code"
STUB
    chmod +x "$STUB_DIR/curl"
}

# ---- fixtures ---------------------------------------------------------------------------------------------------

new_case() {
    FIX="$(mktemp -d "${TMPDIR:-/tmp}/acceptance-case.XXXXXX")"
    FAKE_ROOT="$FIX/root"
    FAKE_STATE="$FIX/state"
    CALLS="$FAKE_STATE/calls"
    HEADERS="$FAKE_STATE/headers"
    mkdir -p "$FAKE_ROOT" "$FAKE_STATE"
    : > "$CALLS"
    : > "$HEADERS"
    fixture_health
    fixture_page
    fixture_list
    fixture_conditional_surfaces
    fixture_plan
    fixture_current_before_after '{"current":null}' '{"current":null}'
}

fixture() { # slug code body
    printf '%s' "$2" > "$FAKE_ROOT/$1.code"
    printf '%s' "$3" > "$FAKE_ROOT/$1.body"
    # A fixed answer for a slug replaces any queue that stood for it, and any headers it came with: a scenario that
    # rewrites a path means the whole path, not its first line.
    rm -f "$FAKE_ROOT/$1.queue" "$FAKE_ROOT/$1.cqueue" "$FAKE_ROOT/$1.hqueue" "$FAKE_ROOT/$1.headers"
}

fixture_health() {
    fixture GET_health 200 '{"status":"ok","protocolVersion":1,"version":"v-test-stack"}'
}

fixture_page() {
    fixture GET_ 200 '<html><body><script type="module" src="/assets/app-abc.js"></script></body></html>'
    fixture GET_assets_app-abc.js 200 'const a="status-stack";const b="toast-container";'
}

fixture_plan() {
    fixture POST_api_maintenance_sessions_restart-all 200 '{"plan":{"candidates":[],"decisions":[{"sessionId":"a"},{"sessionId":"b"}],"counts":{"total":2,"queued":1,"skipped":1,"staleJobs":0},"truncated":false},"counts":{"total":2,"queued":1,"skipped":1,"byReason":{},"staleJobs":0}}'
}

# `GET /maintenance/sessions/restart-all` answers "the run of the moment": one answer per call, in order.
fixture_current_before_after() { # before-json after-json
    printf '%s' "$1" > "$FAKE_ROOT/current-before.json"
    printf '%s' "$2" > "$FAKE_ROOT/current-after.json"
    printf '%s\n%s\n' "$FAKE_ROOT/current-before.json" "$FAKE_ROOT/current-after.json" \
        > "$FAKE_ROOT/GET_api_maintenance_sessions_restart-all.queue"
    printf '200' > "$FAKE_ROOT/GET_api_maintenance_sessions_restart-all.code"
}

fixture_current_body() { # one answer, for every call
    printf '%s' "$1" > "$FAKE_ROOT/current-only.json"
    printf '%s\n' "$FAKE_ROOT/current-only.json" > "$FAKE_ROOT/GET_api_maintenance_sessions_restart-all.queue"
    printf '200' > "$FAKE_ROOT/GET_api_maintenance_sessions_restart-all.code"
}

# The full answer a current hub gives: `primary` is the row to draw, `primaryState` is
# what it means (this one's heartbeat is ancient, so the row is a record, not work).
fixture_jobs() {
    fixture GET_api_sessions_s1_jobs 200 '{"jobs":[{"key":"import","label":"Import","status":"running","heartbeatAt":1,"startedAt":1,"updatedAt":1}],"primary":{"key":"import","label":"Import","status":"running","heartbeatAt":1,"startedAt":1,"updatedAt":1},"primaryState":"stale","serverTime":1700000000000}'
}

# A hub that grew `jobs` but not the state that says what `primary` means.
fixture_jobs_without_state() {
    fixture GET_api_sessions_s1_jobs 200 '{"jobs":[{"key":"import","label":"Import","status":"running","heartbeatAt":1,"startedAt":1,"updatedAt":1}],"primary":{"key":"import","label":"Import","status":"running","heartbeatAt":1,"startedAt":1,"updatedAt":1},"serverTime":1700000000000}'
}

# A hub that carries the verdict but not the clock it was measured on: `primaryState`
# is an answer about an age, and the client needs the hub's `serverTime` to age the row.
fixture_jobs_without_server_time() {
    fixture GET_api_sessions_s1_jobs 200 '{"jobs":[{"key":"import","label":"Import","status":"running","heartbeatAt":1,"startedAt":1,"updatedAt":1}],"primary":{"key":"import","label":"Import","status":"running","heartbeatAt":1,"startedAt":1,"updatedAt":1},"primaryState":"stale"}'
}

# The field, with a value no client knows: a build half-way through the vocabulary.
fixture_jobs_with_bad_state() {
    fixture GET_api_sessions_s1_jobs 200 '{"jobs":[{"key":"import","label":"Import","status":"running","heartbeatAt":1,"startedAt":1,"updatedAt":1}],"primary":{"key":"import","label":"Import","status":"running","heartbeatAt":1,"startedAt":1,"updatedAt":1},"primaryState":"probably-fine","serverTime":1700000000000}'
}

fixture_restart_ok() {
    fixture POST_api_sessions_s1_restart 200 '{"ok":true,"outcome":"restarted","ms":1200,"beforeHostPid":100,"afterHostPid":200}'
    fixture GET_api_sessions_s1 200 '{"session":{"id":"s1","active":true}}'
}

# ---- the list, twice --------------------------------------------------------------------------------------------
#
# `GET /api/sessions` and `GET /api/sessions?jobStates=true` on the same hub one request apart: the same two rows,
# and the opted-in answer two keys wider. Row s1 is a record whose supervisor stopped (the shape `fixture_jobs`
# reports as `primaryState: 'stale'`), row s2 is a job that is still reporting, with its deadline 10 minutes after
# the `serverTime` of the answer — inside the 15-minute window, so a deadline that disagrees with the clock beside
# it is not swept up by the bound being generous.
LIST_SERVER_TIME=1700000000000
LIST_ROW_S1='"id":"s1","updatedAt":1,"attachedJob":{"key":"import","label":"Import","status":"running","heartbeatAt":1,"startedAt":1,"updatedAt":1},"attachedJobUpdatedAt":3'
LIST_ROW_S2='"id":"s2","updatedAt":2,"attachedJob":{"key":"sync","label":"Sync","status":"running","heartbeatAt":1699999700000,"latestRunningHeartbeatAt":1699999700000,"startedAt":5,"updatedAt":6},"attachedJobUpdatedAt":4'
LIST_S1_VERDICT='"attachedJobState":"stale","attachedJobLiveUntil":null'
LIST_S2_VERDICT='"attachedJobState":"live","attachedJobLiveUntil":1700000600000'
LIST_OPTED="{\"sessions\":[{$LIST_ROW_S1,$LIST_S1_VERDICT},{$LIST_ROW_S2,$LIST_S2_VERDICT}],\"serverTime\":$LIST_SERVER_TIME}"

fixture_list() { # the two answers a correct hub gives
    fixture GET_api_sessions 200 "{\"sessions\":[{$LIST_ROW_S1},{$LIST_ROW_S2}],\"serverTime\":$LIST_SERVER_TIME}"
    fixture_opted_reads "$LIST_OPTED"
}

# A hub that honours the opt-in on every row but forgets the deadline on the one row that needs it: `stale` and
# `none` are dead ends, `live` is the only word that expires, and without the instant it expires at a cached row
# reads as work for as long as the client keeps it.
fixture_list_without_deadline() {
    fixture GET_api_sessions 200 "{\"sessions\":[{$LIST_ROW_S1},{$LIST_ROW_S2}],\"serverTime\":$LIST_SERVER_TIME}"
    fixture_opted_reads "{\"sessions\":[{$LIST_ROW_S1,$LIST_S1_VERDICT},{$LIST_ROW_S2,\"attachedJobState\":\"live\"}],\"serverTime\":$LIST_SERVER_TIME}"
}

# A hub that grew the field and dropped the switch: the un-opted-in answer a shipped client reads now carries two
# keys it has never been taught. Whether it nulls the row (web), drops the key (the native decoders) or renders
# something nobody asked for, this is the failure the whole two-phase release exists to prevent.
fixture_list_leaking_verdict() {
    fixture GET_api_sessions 200 "{\"sessions\":[{$LIST_ROW_S1,$LIST_S1_VERDICT},{$LIST_ROW_S2,$LIST_S2_VERDICT}],\"serverTime\":$LIST_SERVER_TIME}"
    fixture_opted_reads "$LIST_OPTED"
}

# A hub whose deadline is a string: the number is right, its type is not, and every comparison a client makes
# against it is a comparison against nothing.
fixture_list_deadline_as_string() {
    fixture GET_api_sessions 200 "{\"sessions\":[{$LIST_ROW_S1},{$LIST_ROW_S2}],\"serverTime\":$LIST_SERVER_TIME}"
    fixture_opted_reads "{\"sessions\":[{$LIST_ROW_S1,$LIST_S1_VERDICT},{$LIST_ROW_S2,\"attachedJobState\":\"live\",\"attachedJobLiveUntil\":\"1700000600000\"}],\"serverTime\":$LIST_SERVER_TIME}"
}

# A hub that measures the deadline on one clock and reports another — here the deadline is a plausible-looking
# instant from a `now` of its own (a vendored copy, a cached start time). The row is `live`, the number is an
# integer, and the verdict a client caches would still be wrong for the next two weeks.
fixture_list_deadline_off_clock() {
    fixture GET_api_sessions 200 "{\"sessions\":[{$LIST_ROW_S1},{$LIST_ROW_S2}],\"serverTime\":$LIST_SERVER_TIME}"
    fixture_opted_reads "{\"sessions\":[{$LIST_ROW_S1,$LIST_S1_VERDICT},{$LIST_ROW_S2,\"attachedJobState\":\"live\",\"attachedJobLiveUntil\":1700900000000}],\"serverTime\":$LIST_SERVER_TIME}"
}

# A hub whose two answers about the same session disagree: the list row says the record is stale, `…/jobs` says
# the same row is live work. One of them is the answer the delete route will act on, and the client is holding it.
fixture_list_contradicting_jobs() {
    fixture GET_api_sessions 200 "{\"sessions\":[{$LIST_ROW_S1},{$LIST_ROW_S2}],\"serverTime\":$LIST_SERVER_TIME}"
    fixture_opted_reads "$LIST_OPTED"
    # Same projection as the list row, so no heartbeat moved between the two reads.
    fixture GET_api_sessions_s1_jobs 200 "{\"jobs\":[{\"key\":\"import\",\"label\":\"Import\",\"status\":\"running\",\"heartbeatAt\":1,\"startedAt\":1,\"updatedAt\":1}],\"primary\":{\"key\":\"import\",\"label\":\"Import\",\"status\":\"running\",\"heartbeatAt\":1,\"startedAt\":1,\"updatedAt\":1},\"primaryState\":\"live\",\"serverTime\":1700000000000}"
}

# ---- the conditional request ------------------------------------------------------------------------------------
#
# The list is polled, so its answer is four things at once: the body, the validator that saves the body, and — on the
# `304` that saves it — the clock, which cannot ride the body because a `304` has none. One run reads that path three
# times: `list-job-states` once, then `conditional-request` twice (the `200` that names the validator, the repeat
# that must come back empty with the clock moved on). Every scenario queues all three, so a hub that lies about one
# of them is the only thing that changes.
COND_CLOCK=1700000000000
COND_ETAG='W/"cond-list"'

answer() { # name code body clock etag — one whole answer, under a name of its own
    printf '%s' "$2" > "$FAKE_ROOT/$1.code"
    printf '%s' "$3" > "$FAKE_ROOT/$1.body"
    {
        printf 'HTTP/1.1 %s\r\n' "$2"
        printf 'Content-Type: application/json; charset=UTF-8\r\n'
        printf 'Cache-Control: no-cache\r\n'
        if [ -n "${5:-}" ]; then printf 'ETag: %s\r\n' "$5"; fi
        if [ -n "${4:-}" ]; then printf 'X-Berry-Server-Time: %s\r\n' "$4"; fi
        printf '\r\n'
    } > "$FAKE_ROOT/$1.headers"
    return 0
}

# The three readings of `GET /api/sessions?jobStates=true`, in the order a run makes them. The first two are the
# same rows and the same validator; the third is the `304` — no body, the clock 2 s later. A scenario that changes
# the list's bytes changes the first two.
fixture_opted_reads() { # opted-body [third-code] [third-body] [third-clock] [third-etag]
    local body="$1" third_code="${2:-304}" third_body="${3:-}" third_clock="${4:-$((COND_CLOCK + 2000))}"
    local third_etag="${5:-$COND_ETAG}"
    answer cond-list-1 200 "$body" "$COND_CLOCK" "$COND_ETAG"
    answer cond-list-2 200 "$body" "$COND_CLOCK" "$COND_ETAG"
    answer cond-list-3 "$third_code" "$third_body" "$third_clock" "$third_etag"
    printf '200\n200\n%s\n' "$third_code" > "$FAKE_ROOT/GET_api_sessionsjobStatestrue.cqueue"
    printf '%s\n%s\n%s\n' "$FAKE_ROOT/cond-list-1.headers" "$FAKE_ROOT/cond-list-2.headers" "$FAKE_ROOT/cond-list-3.headers" \
        > "$FAKE_ROOT/GET_api_sessionsjobStatestrue.hqueue"
    printf '%s\n%s\n%s\n' "$FAKE_ROOT/cond-list-1.body" "$FAKE_ROOT/cond-list-2.body" "$FAKE_ROOT/cond-list-3.body" \
        > "$FAKE_ROOT/GET_api_sessionsjobStatestrue.queue"
}

# A search is a read shaped as a POST: one answer with a validator, and — for a repeat that carries that validator —
# the same answer again, `200`, never a `304`.
fixture_search() {
    answer cond-search-1 200 '{"results":[],"hasPotentiallyIncompleteResults":false}' '' "$COND_ETAG"
    answer cond-search-2 200 '{"results":[],"hasPotentiallyIncompleteResults":false}' '' "$COND_ETAG"
    printf '200\n200\n' > "$FAKE_ROOT/POST_api_sessions_content-search.cqueue"
    printf '%s\n%s\n' "$FAKE_ROOT/cond-search-1.headers" "$FAKE_ROOT/cond-search-2.headers" \
        > "$FAKE_ROOT/POST_api_sessions_content-search.hqueue"
    printf '%s\n%s\n' "$FAKE_ROOT/cond-search-1.body" "$FAKE_ROOT/cond-search-2.body" \
        > "$FAKE_ROOT/POST_api_sessions_content-search.queue"
}

# The cold-start seed of the same rows, with the same validator.
BOOTSTRAP_BODY='{"sessions":[],"machines":[],"features":{},"serverTime":1700000000000}'

fixture_bootstrap() {
    answer cond-bootstrap 200 "$BOOTSTRAP_BODY" "$COND_CLOCK" "$COND_ETAG"
    answer GET_api_bootstrapjobStatestrue 200 "$BOOTSTRAP_BODY" "$COND_CLOCK" "$COND_ETAG"
}

fixture_conditional_surfaces() { # the two paths the step reads besides the list
    fixture_search
    fixture_bootstrap
}

# A hub that grew a validator and never answers `304`: every poll is answered as if `If-None-Match` had not been
# sent. Nothing is wrong with the body or the clock — the saving the header exists for never happens.
fixture_opted_repeat_is_200() {
    fixture_opted_reads "$LIST_OPTED" 200 "$LIST_OPTED"
}

# A hub whose `304` freezes the clock at the instant of the `200` it replaced. This is the failure the whole step
# exists for: the sample is taken as current, so every deadline the client holds ages against a stopped clock.
fixture_opted_repeat_frozen_clock() {
    fixture_opted_reads "$LIST_OPTED" 304 '' "$COND_CLOCK"
}

# A `304` that carries a body: a second answer, older than the one the caller kept, from a status that promises
# there is no answer at all.
fixture_opted_repeat_with_body() {
    fixture_opted_reads "$LIST_OPTED" 304 "$LIST_OPTED"
}

# A hub that answers a POST `304` because the validator matched: "the effect you asked for already stands" is a
# promise a read-shaped POST cannot make, and a caller that believes it skips work it never did.
fixture_search_answers_304() {
    fixture_search
    printf '200\n304\n' > "$FAKE_ROOT/POST_api_sessions_content-search.cqueue"
}

# The list has a validator and the bootstrap seed does not: the first paint of every open pays the whole body, so
# the poll that matters is only half revalidated.
fixture_bootstrap_without_etag() {
    answer cond-bootstrap 200 "$BOOTSTRAP_BODY" "$COND_CLOCK" ''
    answer GET_api_bootstrapjobStatestrue 200 "$BOOTSTRAP_BODY" "$COND_CLOCK" ''
}

# ---- running ----------------------------------------------------------------------------------------------------

run_script() { # extra args... -> sets OUTPUT and RC
    OUTPUT="$(FAKE_ROOT="$FAKE_ROOT" FAKE_STATE="$FAKE_STATE" PATH="$STUB_DIR:$PATH" \
        bash "$SCRIPT" --url http://hub.test "$@" 2>&1)"
    RC=$?
}

run_script_stdin() { # text extra args... -> same as run_script, with the text on stdin
    local text="$1"
    shift
    OUTPUT="$(printf '%s' "$text" | FAKE_ROOT="$FAKE_ROOT" FAKE_STATE="$FAKE_STATE" PATH="$STUB_DIR:$PATH" \
        bash "$SCRIPT" --url http://hub.test "$@" 2>&1)"
    RC=$?
}

expect_in_output() { # needle label
    # A `case` and not `printf ... | grep -q`: with `pipefail`, a grep that matched and left early can fail the
    # pipeline on the producer's SIGPIPE, which made this suite pass or fail on timing.
    case "$OUTPUT" in
        *"$1"*)
            pass "$2"
            ;;
        *)
            fail "$2 (missing: $1)"
            printf '%s\n' "$OUTPUT" | sed 's/^/       | /'
            ;;
    esac
}

expect_rc() {
    if [ "$RC" = "$1" ]; then pass "exit $1"; else fail "exit $RC, expected $1"; printf '%s\n' "$OUTPUT" | sed 's/^/       | /'; fi
}

expect_no_calls() { # label
    if [ -s "$CALLS" ]; then
        fail "$1 (the hub was called: $(tr '\n' ';' < "$CALLS"))"
    else
        pass "$1"
    fi
}

make_stub

# ---- scenarios --------------------------------------------------------------------------------------------------

echo "scenario: a build that holds — every step PASS, exit 0"
new_case
fixture_jobs
fixture_restart_ok
run_script --token t --expect-version v-test-stack --session s1 --restart-session s1
expect_rc 0
expect_in_output "PASS  health" "health passes"
expect_in_output "PASS  page" "the served bundle is this build"
expect_in_output "PASS  list-job-states" "the list's verdict is gated, coherent and on the hub's clock"
expect_in_output "PASS  conditional-request" "the conditional repeat is a 304 with a newer clock and no body"
expect_in_output "clock 1700000000000→1700000002000" "the step's own line prints both instants"
expect_in_output "PASS  plan-dry-run" "the plan adds up"
expect_in_output "PASS  dry-run-starts" "a dry run started nothing"
expect_in_output "PASS  session-jobs" "the meters answer"
expect_in_output "PASS  restart-session" "one session restarted and came back"
expect_in_output "RESULT pass=8 fail=0 skip=0" "the summary counts 8 passes"
# The dry run is a POST; the only other write is the single restart that was asked for by name.
if [ "$(grep -c 'POST /api/maintenance/sessions/restart-all' "$CALLS")" = "1" ] \
    && [ "$(grep -c 'POST /api/sessions/s1/restart' "$CALLS")" = "1" ]; then
    pass "one dry run, one named restart, no other write"
else
    fail "unexpected writes: $(tr '\n' ';' < "$CALLS")"
fi
# The round's opening complaint was that the hub sent `X-Berry-Server-Time` and `grep If-None-Match` found nothing:
# the header only matters if something asks conditionally. A run makes that request twice — the list's repeat and
# the search's — and both carry the validator the hub itself handed out.
if [ "$(grep -c 'If-None-Match' "$HEADERS")" = "2" ]; then
    pass "two conditional requests, each with the hub's own validator"
else
    fail "If-None-Match was sent $(grep -c 'If-None-Match' "$HEADERS") time(s): $(tr '\n' ';' < "$HEADERS")"
fi
# …and the step that makes them changes nothing: besides the token exchange, of the four POSTs in the run two are
# the dry run and the restart that were asked for by name, and two are searches — a search changes nothing.
if [ "$(grep '^POST ' "$CALLS" | grep -vc '^POST /api/auth$')" = "4" ] \
    && [ "$(grep -c '^POST /api/sessions/content-search$' "$CALLS")" = "2" ]; then
    pass "four POSTs besides the exchange: the dry run, the named restart, two searches"
else
    fail "the run made $(grep '^POST ' "$CALLS" | grep -vc '^POST /api/auth$') POST(s) besides the exchange: $(grep '^POST ' "$CALLS" | tr '\n' ';')"
fi

echo "scenario: the token comes out of a settings file, not out of argv"
new_case
fixture_jobs
fixture_restart_ok
printf '%s' '{"cliApiToken":"from-settings","other":1}' > "$FIX/settings.json"
run_script --token-file "$FIX/settings.json#cliApiToken" --expect-version v-test-stack --session s1
expect_rc 0
# The bearer that reached the hub is the key's value, not the file.
if [ "$(grep '^auth ' "$CALLS" | head -1)" = "auth from-settings" ]; then
    pass "the key's value became the bearer"
else
    fail "the bearer was $(grep '^auth ' "$CALLS" | head -1)"
fi

echo "scenario: a settings file handed over as a whole is refused, not sent"
new_case
printf '%s' '{"cliApiToken":"from-settings"}' > "$FIX/settings.json"
run_script --token-file "$FIX/settings.json" --expect-version v-test-stack
expect_rc 2
expect_in_output "#cliApiToken" "the refusal says how to name the key"
expect_no_calls "nothing was sent"

echo "scenario: a bearer larger than a bearer is refused"
new_case
python3 -c 'import sys; sys.stdout.write("x" * 9000)' > "$FIX/huge"
run_script --token-file "$FIX/huge" --expect-version v-test-stack
expect_rc 2
expect_in_output "not a token" "the refusal says what it thinks that file is"
expect_no_calls "nothing was sent"

echo "scenario: the access token is exchanged for a JWT before /api is asked anything"
new_case
fixture_jobs
fixture_restart_ok
fixture POST_api_auth 200 '{"token":"jwt-from-hub"}'
run_script --token-file "$FIX/settings.json#cliApiToken" --expect-version v-test-stack --session s1
printf '%s' '{"cliApiToken":"access-token"}' > "$FIX/settings.json"
run_script --token-file "$FIX/settings.json#cliApiToken" --expect-version v-test-stack --session s1
expect_rc 0
if [ "$(grep -c '^POST /api/auth$' "$CALLS")" = "1" ]; then
    pass "one exchange"
else
    fail "the exchange ran $(grep -c '^POST /api/auth$' "$CALLS") times"
fi
if [ "$(grep '^auth ' "$CALLS" | sort -u | tr '\n' ' ')" = "auth jwt-from-hub " ]; then
    pass "every /api call carried the JWT, not the access token"
else
    fail "the bearers were: $(grep '^auth ' "$CALLS" | sort -u | tr '\n' ' ')"
fi

echo "scenario: the token can come from stdin, so no argv carries it"
new_case
fixture_jobs
fixture_restart_ok
run_script_stdin 'from-stdin' --token-stdin --expect-version v-test-stack --session s1
expect_rc 0
if [ "$(grep '^auth ' "$CALLS" | head -1)" = "auth from-stdin" ]; then
    pass "stdin became the bearer"
else
    fail "the bearer was $(grep '^auth ' "$CALLS" | head -1)"
fi

echo "scenario: a hub that carries half the field — jobs, but no primaryState"
new_case
fixture_jobs_without_state
run_script --token t --no-web --session s1
expect_rc 1
# A hub that answers `jobs` alone leaves every client deciding for itself whether a
# running row is work or a leftover — which is the whole bug. Not a PASS, not a SKIP.
expect_in_output "FAIL  session-jobs" "a missing primaryState fails the step"
expect_in_output "no primaryState" "the reason names the missing field"
expect_in_output "RESULT pass=5 fail=1 skip=2" "one failure, and the steps after it were not guessed"

echo "scenario: primaryState with a value no client knows"
new_case
fixture_jobs_with_bad_state
run_script --token t --no-web --session s1
expect_rc 1
expect_in_output "FAIL  session-jobs" "an unknown primaryState fails the step"
expect_in_output "probably-fine" "the reason prints the value it read"

echo "scenario: a body whose primaryState contradicts its primary row"
new_case
fixture GET_api_sessions_s1_jobs 200 '{"jobs":[],"primary":{"key":"import","label":"Import","status":"running","heartbeatAt":1,"startedAt":1,"updatedAt":1},"primaryState":"none","serverTime":1700000000000}'
run_script --token t --no-web --session s1
expect_rc 1
expect_in_output "FAIL  session-jobs" "a self-contradicting answer fails the step"
expect_in_output "primaryState is 'none'" "the reason says which side it does not believe"

echo "scenario: a body that carries the verdict but not the clock it was measured on"
new_case
fixture_jobs_without_server_time
run_script --token t --no-web --session s1
expect_rc 1
# `primaryState` is a verdict about an age, and that age is the hub's to measure. Without
# `serverTime` every client ages the same row against its own clock — a laptop minutes off
# reaches a different verdict from the body it is reading, which is the drift this field
# removes. Absent is a FAIL, not a SKIP (2026-12-11 audit, C).
expect_in_output "FAIL  session-jobs" "a missing serverTime fails the step"
expect_in_output "no serverTime" "the reason names the missing clock"
expect_in_output "RESULT pass=5 fail=1 skip=2" "one failure, and the steps after it were not guessed"

echo "scenario: a list that always carries the verdict, switch or no switch"
new_case
fixture_list_leaking_verdict
run_script --token t --no-web
expect_rc 1
# This is the promise the whole two-phase release stands on: a request that did not ask for the
# verdict reads byte-for-byte what it read before the field existed, so a hub can be upgraded
# before the clients that read it. A hub that adds it anyway changes the answer under every one
# of them — shipped, un-upgraded, and each with its own idea of what an unexpected key means.
expect_in_output "FAIL  list-job-states" "a list that grew the keys for everyone fails the step"
expect_in_output "without jobStates=true still reads attachedJobState" "the reason names the key and the promise it broke"

echo "scenario: an opted-in row that is live and names no deadline"
new_case
fixture_list_without_deadline
run_script --token t --no-web
expect_rc 1
# `live` is the only word that expires, so it is the only one that needs an instant to expire at.
# Without it a row sitting in a cached list reads as work in progress for as long as the client
# keeps it — the never-ending meter this field was added to end.
expect_in_output "FAIL  list-job-states" "a live row with no deadline fails the step"
expect_in_output "no attachedJobLiveUntil" "the reason names the missing key"
expect_in_output "never expires" "the reason says what a missing deadline costs"

echo "scenario: a deadline that is a string"
new_case
fixture_list_deadline_as_string
run_script --token t --no-web
expect_rc 1
# The number is right and the type is not: every client compares it to a clock, and a comparison
# against a string is a comparison against nothing — `live` that never flips, or a row that flips
# on the first read.
expect_in_output "FAIL  list-job-states" "a deadline of the wrong type fails the step"
expect_in_output "not integer epoch milliseconds" "the reason says what it read and what it wanted"

echo "scenario: a deadline measured on a clock the answer does not report"
new_case
fixture_list_deadline_off_clock
run_script --token t --no-web
expect_rc 1
# Same field, same type, plausible number — and two days of clock apart from the `serverTime` in
# the same body. A deadline is only readable against the clock it was measured on; the two have to
# be the same clock, and this asserts that they are rather than that each looks reasonable alone.
expect_in_output "FAIL  list-job-states" "a deadline off the hub's clock fails the step"
expect_in_output "not the same clock" "the reason names the two clocks"

echo "scenario: the list and /jobs disagree about the same row"
new_case
fixture_list_contradicting_jobs
run_script --token t --no-web --session s1
expect_rc 1
# One session, two answers. The projection is byte-identical in both, so no heartbeat moved between
# the reads: this is not a verdict aging, it is a second implementation.
expect_in_output "FAIL  list-job-states" "two answers about one row fail the step"
expect_in_output "the same verdict, answered two ways" "the reason says what disagrees"

echo "scenario: a hub that answers the conditional repeat with a full body"
new_case
fixture_opted_repeat_is_200
run_script --token t --no-web
expect_rc 1
# The validator is there and the pairing never happens: the hub treats `If-None-Match` as if it had not been sent,
# so the saving the header exists for is never taken, and the clock in the header is read by nobody.
expect_in_output "FAIL  conditional-request" "a hub that never answers 304 fails the step"
expect_in_output "answered 200, not 304" "the reason names the status it got"

echo "scenario: a 304 whose clock is frozen at the instant of the 200"
new_case
fixture_opted_repeat_frozen_clock
run_script --token t --no-web
expect_rc 1
# The step's whole reason for existing. A `304` has no body, so this header is the only clock on the answer; one
# that repeats the previous instant is taken as current by whoever samples it, and every deadline the client holds
# ages against a stopped clock — a `live` row reading `live` long past the deadline it was given.
expect_in_output "FAIL  conditional-request" "a frozen clock on the 304 fails the step"
expect_in_output "not newer than the 200's" "the reason prints both instants"

echo "scenario: a 304 that carries a body"
new_case
fixture_opted_repeat_with_body
run_script --token t --no-web
expect_rc 1
# A status that promises "no answer" and then sends one: a client that parses it reads a second, older list, from
# the answer that was supposed to save it the body.
expect_in_output "FAIL  conditional-request" "a 304 with a body fails the step"
expect_in_output "byte(s) of body" "the reason says the body was there and how big"

echo "scenario: a POST answered 304 because the validator matched"
new_case
fixture_search_answers_304
run_script --token t --no-web
expect_rc 1
# `304` on a POST means "the effect you asked for already stands". No read-shaped POST here can promise that, and a
# caller that believes it skips work it never did — so a hub that extrapolates the safe-method rule to POST is the
# failure this half of the step exists for.
expect_in_output "FAIL  conditional-request" "a POST answered 304 fails the step"
expect_in_output "a POST carrying If-None-Match was answered 304" "the reason says what a 304 on a POST would mean"

echo "scenario: a bootstrap seed with no validator"
new_case
fixture_bootstrap_without_etag
run_script --token t --no-web
expect_rc 1
# The list revalidates and the cold start does not: the first paint of every open pays the whole body, and the
# `304` the list answers is only half of the poll that matters.
expect_in_output "FAIL  conditional-request" "a seed without an ETag fails the step"
expect_in_output "bootstrap seed carries no ETag" "the reason names the answer that has no validator"

echo "scenario: the build is not the one that was asked for"
new_case
run_script --token t --expect-version v-other
expect_rc 1
expect_in_output "FAIL  health" "a version mismatch fails"
expect_in_output "RESULT pass=5 fail=1 skip=2" "one failure, and nothing after it was guessed"

echo "scenario: the plan's counts do not add up"
new_case
fixture POST_api_maintenance_sessions_restart-all 200 '{"plan":{"decisions":[],"counts":{}},"counts":{"total":9,"queued":1,"skipped":1,"staleJobs":0}}'
run_script --token t --no-web
expect_rc 1
expect_in_output "FAIL  plan-dry-run" "inconsistent counts fail"
expect_in_output "do not add up" "the reason names the numbers"

echo "scenario: the plan does not say what it would do"
new_case
fixture POST_api_maintenance_sessions_restart-all 200 '{"plan":{"decisions":[{"sessionId":"a"}],"counts":{}},"counts":{"total":1,"queued":1,"skipped":0}}'
run_script --token t --no-web
expect_rc 1
expect_in_output "FAIL  plan-dry-run" "a plan the page cannot read fails"
expect_in_output "staleJobs is missing" "the reason names the missing count"

echo "scenario: a 'dry run' that started a run"
new_case
fixture_current_before_after '{"current":null}' '{"current":{"runId":"run-1","state":"running"}}'
run_script --token t --no-web
expect_rc 1
expect_in_output "FAIL  dry-run-starts" "a run that appeared fails the step"
expect_in_output "started run run-1" "the reason names the run"

echo "scenario: a run of the moment was already going"
new_case
fixture_current_body '{"current":{"runId":"run-9","state":"running"}}'
run_script --token t --no-web
expect_rc 0
expect_in_output "SKIP  dry-run-starts" "an unattributable dry run is a skip, not a pass"
expect_in_output "already on its way" "the reason says why"

echo "scenario: a restart of many is refused before anything is sent"
new_case
run_script --token t --restart-all
expect_rc 2
expect_in_output "a restart of many is not something this script does" "the option is refused, not ignored"
expect_no_calls "nothing reached the hub"

echo "scenario: a dry run and a restart of one session at once is refused"
new_case
run_script --token t --dry-run --restart-session s1
expect_rc 2
expect_no_calls "nothing reached the hub"

echo "scenario: the one restart the hub would not do"
new_case
fixture POST_api_sessions_s1_restart 409 '{"ok":false,"code":"session_busy","error":"a turn is in the air"}'
run_script --token t --no-web --restart-session s1
expect_rc 1
expect_in_output "FAIL  restart-session" "a refused restart fails"
expect_in_output "session_busy" "the hub's own reason is printed"
if [ "$(grep -c 'POST /api/sessions/s1/restart' "$CALLS")" = "1" ]; then
    pass "the restart was asked for once"
else
    fail "the restart was retried: $(tr '\n' ';' < "$CALLS")"
fi

echo "scenario: a restart that closes the session without opening it again"
new_case
fixture POST_api_sessions_s1_restart 200 '{"ok":false,"outcome":"skipped","ms":40,"beforeHostPid":100,"afterHostPid":100}'
run_script --token t --no-web --restart-session s1
expect_rc 1
expect_in_output "FAIL  restart-session" "an outcome that is not 'restarted' fails"

echo "scenario: without a token the read-only steps skip rather than guess"
new_case
run_script
expect_rc 0
expect_in_output "PASS  health" "health needs no token"
expect_in_output "SKIP  list-job-states" "the list step says what it is missing"
expect_in_output "SKIP  conditional-request" "so does the conditional request — nothing is asked without a token"
expect_in_output "SKIP  plan-dry-run" "the plan step says what it is missing"
expect_in_output "SKIP  restart-session" "so does the restart"
expect_in_output "RESULT pass=2 fail=0 skip=6" "two public steps, six skips"
if grep -q '/api/' "$CALLS"; then
    fail "/api was called without a token: $(tr '\n' ';' < "$CALLS")"
else
    pass "no /api call without a token"
fi

echo "scenario: /health answers something that is not JSON"
new_case
fixture GET_health 200 'oops, a proxy'
run_script --no-web
expect_rc 1
expect_in_output "FAIL  health" "a body that is not JSON fails the step"

echo "scenario: the hub does not answer at all"
new_case
cat > "$STUB_DIR/curl" <<'STUB'
#!/usr/bin/env bash
echo "curl: (7) Failed to connect" >&2
exit 7
STUB
chmod +x "$STUB_DIR/curl"
run_script --no-web
expect_rc 1
expect_in_output "no answer" "a transport failure says so"
make_stub

echo "scenario: two green runs in a row"
new_case
fixture_jobs
fixture_restart_ok
run_script --token t --session s1 --restart-session s1
first_rc=$RC
: > "$CALLS"
fixture_current_body '{"current":null}'
fixture_jobs
fixture_restart_ok
# The run reads `GET /api/sessions?jobStates=true` three times (the list once, the conditional request twice), so a
# second run needs its own three readings — a hub re-rolled for the second run is what "green twice" means.
fixture_opted_reads "$LIST_OPTED"
run_script --token t --session s1 --restart-session s1
if [ "$first_rc" = "0" ] && [ "$RC" = "0" ]; then
    pass "re-runnable: green twice"
else
    fail "re-runnable: first=$first_rc second=$RC"
    printf '%s\n' "$OUTPUT" | sed 's/^/       | /'
fi

if [ -n "${ACCEPTANCE_NO_RECURSE:-}" ]; then
    echo "scenario: --self-test runs this file (skipped: already inside it)"
else
    echo "scenario: --self-test runs this file"
    if ACCEPTANCE_NO_RECURSE=1 bash "$SCRIPT" --self-test > /dev/null 2>&1; then
        pass "--self-test exits 0"
    else
        fail "--self-test did not exit 0"
    fi
fi

echo
if [ "$failures" -gt 0 ]; then
    printf 'SELF TEST FAILED: %s assertion(s)\n' "$failures"
    exit 1
fi
printf 'SELF TEST PASSED\n'
exit 0
