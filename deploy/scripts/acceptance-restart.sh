#!/usr/bin/env bash
#
# acceptance-restart.sh — the acceptance run for the session-restart work, as a script instead of a memory.
#
# Every round of `restart-guard` was accepted the same way: a one-off python file in `~/berry-work`, rewritten for
# each build, printing numbers nobody could compare with last time's (2026-12-11 audit, C). What has to hold is the
# same each time, and it is written down here:
#
#   health             the build answers, and it is the build you think it is
#   page               the page served with it carries the one status column (and the toasts inside it)
#   list-job-states    the list carries the hub's job verdict only for clients that ask for it: every row of
#                      an opted-in answer has one, its deadline is an integer on the hub's own clock that
#                      agrees with `primaryState`, and an answer that did not ask carries neither key — so a hub
#                      can be upgraded before the clients that read it, and their answer does not move
#   conditional-request  the list answers a validator, and a conditional repeat comes back `304` with **no body**
#                      and a *newer* `X-Berry-Server-Time` in the header — a `304` has no body, so the clock cannot
#                      ride `serverTime`, and a frozen sample taken as current keeps a `live` row reading `live`
#                      past its deadline. A `POST` is never answered `304`, and the bootstrap seed has a validator
#   plan-dry-run       the batch plan is answerable, its counts add up, and it says what it would do
#   dry-run-starts     a dry run starts nothing — the run of the moment is the one it was before
#   session-jobs       one session's job meters answer in the shape the page reads — `jobs` a list,
#                      `primaryState` one of live|stale|none, and `serverTime` a number (only with --session)
#   restart-session    one session can actually be restarted, and comes back (only with --restart-session)
#
# Read-only, except for the one step that was asked for: `POST /sessions/:id/restart` for the session named with
# `--restart-session`. The default run writes nothing at all (`--dry-run` states that promise); a restart of *many*
# is a `dryRun` and nothing else — this script has no way to start one, and says so rather than accepting an option
# it would go on to ignore. `conditional-request` makes GETs and two `POST /sessions/content-search` calls, a search
# that changes nothing: the POST is there to ask what a POST is answered, not to write.
#
# Every step prints PASS / FAIL / SKIP, and any FAIL is a non-zero exit — so "green" is a fact about the build, not
# about who read the screen. Run it twice in a row; a step that only passes once is a step that passes by accident.
#
# Usage:     bash deploy/scripts/acceptance-restart.sh --url https://berry.ucyy.cn --token-file /root/.berry-bot/settings.json#cliApiToken --session d1136dbe
# Self test: bash deploy/scripts/acceptance-restart.test.sh      (or: this script --self-test)
#
set -uo pipefail

readonly HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

EXPECT_VERSION=""
SESSION=""
RESTART_SESSION=""
DRY_RUN=0
CHECK_WEB=1
URL="${BERRY_ACCEPTANCE_URL:-https://berry.ucyy.cn}"
TOKEN="${BERRY_ACCEPTANCE_TOKEN:-}"
TIMEOUT="${BERRY_ACCEPTANCE_TIMEOUT:-20}"
RESTART_WAIT="${BERRY_ACCEPTANCE_RESTART_WAIT:-60}"
MAX_PLAN_MS=0

passes=0
failures=0
skips=0

pass() { passes=$((passes + 1)); printf 'PASS  %-18s %s\n' "$1" "${2:-}"; }
fail() { failures=$((failures + 1)); printf 'FAIL  %-18s %s\n' "$1" "${2:-}"; }
skip() { skips=$((skips + 1)); printf 'SKIP  %-18s %s\n' "$1" "${2:-}"; }

usage() {
    cat <<'USAGE'
usage: acceptance-restart.sh [options]

  --url URL              hub base URL (default $BERRY_ACCEPTANCE_URL, else https://berry.ucyy.cn)
  --token TOKEN          bearer token for /api (default $BERRY_ACCEPTANCE_TOKEN); without it the /api steps SKIP
  --token-file FILE     read that token from a file (trailing newline ignored)
  --token-file F#KEY     read F as JSON and take KEY out of it: `--token-file /root/.berry-bot/settings.json#cliApiToken`
  --token-stdin          read the token from stdin — neither form puts a token in `ps` or in shell history
  --expect-version TAG   /health.version must be exactly TAG
  --session ID           also check one existing session's job meters (read only)
  --restart-session ID   restart exactly that one session — the only write this script can do
  --dry-run              nothing is written: the plan only. This is also the default run, and the only
                         batch mode there is — a restart of many is never started from here
  --no-web               skip the page / bundle check
  --timeout SEC          per-request timeout (default 20)
  --restart-wait SEC     how long a restarted session has to come back (default 60)
  --max-plan-ms MS       fail when the dry-run plan takes longer than this (default 0 = no limit)
  --self-test            run acceptance-restart.test.sh (a fake curl; touches nothing)
  -h | --help            this text

Exit: 0 every step PASS (SKIP allowed) · 1 at least one FAIL · 2 usage.
USAGE
}

usage_error() {
    printf 'acceptance-restart: %s\n\n' "$1" >&2
    usage >&2
    exit 2
}

while [ $# -gt 0 ]; do
    case "$1" in
        --url) URL="${2:-}"; shift 2 ;;
        --url=*) URL="${1#--url=}"; shift ;;
        --token) TOKEN="${2:-}"; shift 2 ;;
        --token=*) TOKEN="${1#--token=}"; shift ;;
        --token-file) TOKEN_FILE="${2:?--token-file needs a path}"; shift 2 ;;
        --token-file=*) TOKEN_FILE="${1#--token-file=}"; shift ;;
        --token-stdin) TOKEN_STDIN=1; shift ;;
        --expect-version) EXPECT_VERSION="${2:-}"; shift 2 ;;
        --expect-version=*) EXPECT_VERSION="${1#--expect-version=}"; shift ;;
        --session) SESSION="${2:-}"; shift 2 ;;
        --session=*) SESSION="${1#--session=}"; shift ;;
        --restart-session) RESTART_SESSION="${2:-}"; shift 2 ;;
        --restart-session=*) RESTART_SESSION="${1#--restart-session=}"; shift ;;
        --dry-run) DRY_RUN=1; shift ;;
        --no-web) CHECK_WEB=0; shift ;;
        --timeout) TIMEOUT="${2:-}"; shift 2 ;;
        --restart-wait) RESTART_WAIT="${2:-}"; shift 2 ;;
        --max-plan-ms) MAX_PLAN_MS="${2:-}"; shift 2 ;;
        --self-test) exec bash "$HERE/acceptance-restart.test.sh" ;;
        -h | --help) usage; exit 0 ;;
        # A restart of many is a plan and nothing else. Accepting `--restart-all` "as long as --dry-run is also
        # given" would make the day someone forgets the flag the day this script ends every session on the hub.
        --restart-all | --restart-all=* | --include-busy | --include-busy=*)
            usage_error "a restart of many is not something this script does; use --dry-run for the plan" ;;
        *) usage_error "unknown option: $1" ;;
    esac
done

# A token from a file, or from one key of a JSON file. `--token-file /root/.berry-bot/settings.json` with no `#KEY` used
# to pass the whole settings file as a bearer: argv's limit was the first thing to say so, on the hub, in a stack
# trace about curl. A bearer is a few hundred bytes; a settings file is not.
token_from_file() { # FILE -> prints the token
    local file="$1" key='' path="$1"
    case "$file" in
        *'#'*) path="${file%%#*}"; key="${file#*#}" ;;
    esac
    [ -r "$path" ] || usage_error "cannot read token file: $path"
    if [ -n "$key" ]; then
        python3 - "$path" "$key" <<'PYTOKEN'
import json, sys
try:
    with open(sys.argv[1], encoding='utf-8') as handle:
        settings = json.load(handle)
except (OSError, ValueError) as error:
    sys.exit(f'acceptance-restart: {sys.argv[1]} is not JSON: {error}')
token = settings.get(sys.argv[2])
if not isinstance(token, str) or not token:
    sys.exit(f'acceptance-restart: {sys.argv[1]} has no {sys.argv[2]}')
print(token)
PYTOKEN
        return
    fi
    if [ "$(head -c 1 "$path" 2>/dev/null)" = "{" ]; then
        usage_error "$path is JSON, not a token; name the key: --token-file $path#cliApiToken"
    fi
    tr -d '\r\n' < "$path"
}

if [ "${TOKEN_STDIN:-0}" = "1" ]; then
    TOKEN="$(tr -d '\r\n')"
fi
if [ -n "${TOKEN_FILE:-}" ]; then
    TOKEN="$(token_from_file "$TOKEN_FILE")" || exit 2
fi
# The hub's /api wants a JWT; the settings file holds the CLI access token. One exchange, exactly as the page does it.
# The body is built from stdin so the access token does not appear in argv either. A hub that answers anything else is
# taken at its word: the token is then used as it is (a JWT handed over directly, or a hub without the exchange).
exchange_token() {
    [ -n "$TOKEN" ] || return 0
    local body code jwt
    body="$(printf '%s' "$TOKEN" | python3 -c 'import json, sys; print(json.dumps({"accessToken": sys.stdin.read()}))')" || return 0
    code="$(curl -sS --max-time "$TIMEOUT" -o "$WORK/auth.json" -w '%{http_code}' -X POST \
        -H 'Content-Type: application/json' --data-binary "$body" "$URL/api/auth" 2>"$WORK/auth.err")" || code="000"
    [ "$code" = "200" ] || return 0
    jwt="$(python3 -c 'import json, sys
try:
    print(json.load(open(sys.argv[1])).get("token") or "")
except Exception:
    print("")' "$WORK/auth.json")"
    [ -n "$jwt" ] && TOKEN="$jwt"
    return 0
}

if [ "${#TOKEN}" -gt 8192 ]; then
    usage_error "the bearer is ${#TOKEN} bytes; that is a settings file, not a token (--token-file FILE#cliApiToken)"
fi

[ -n "$URL" ] || usage_error "--url is empty"
URL="${URL%/}"
if [ "$DRY_RUN" = "1" ] && [ -n "$RESTART_SESSION" ]; then
    # A dry run that also restarts something is two intentions at once; the operator meant one of them.
    usage_error "--dry-run and --restart-session are different runs; ask for one of them"
fi

WORK="$(mktemp -d "${TMPDIR:-/tmp}/acceptance-restart.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

# ---- plumbing ---------------------------------------------------------------------------------------------------
#
# One curl invocation per request, in one shape: body to a file, status code on stdout, "000" when the request did
# not happen at all (the reason is kept beside the body). `-sS` and `--max-time` so a hub that stopped answering
# cannot hang the acceptance run it is being measured by.
request() { # method path outfile [payload] -> prints the status code
    local method="$1" path="$2" out="$3" payload="${4:-}" url code
    local -a auth
    auth=()
    if [ -n "$TOKEN" ]; then auth=(-H "Authorization: Bearer $TOKEN"); fi
    url="$URL$path"
    if [ "$method" = "GET" ]; then
        code="$(curl -sS --max-time "$TIMEOUT" -o "$out" -w '%{http_code}' \
            "${auth[@]+"${auth[@]}"}" "$url" 2>"$out.err")" || code="000"
    else
        code="$(curl -sS --max-time "$TIMEOUT" -o "$out" -w '%{http_code}' -X "$method" \
            -H 'Content-Type: application/json' "${auth[@]+"${auth[@]}"}" \
            --data-binary "$payload" "$url" 2>"$out.err")" || code="000"
    fi
    [ -n "$code" ] || code="000"
    printf '%s' "$code"
}

exchange_token

# What went wrong, in one line: the transport's own sentence when there was no answer, else the body.
why() { # code bodyfile
    if [ "$1" = "000" ]; then
        printf 'no answer (%s)' "$(tr '\n' ' ' < "$2.err" 2>/dev/null | head -c 200)"
    else
        printf '%s' "$(head -c 300 "$2" 2>/dev/null | tr '\n' ' ')"
    fi
}

# A JSON value out of a response body, by a python expression over `d`. `true` prints as "true" and false / null
# print nothing, so a bare `[ "$(json_eval ...)" = "true" ]` is the whole assertion. Not-JSON exits 3 with the
# reason on stderr, so the caller decides what that means.
json_eval() { # file expression
    python3 - "$1" "$2" <<'PY'
import json, sys
path, expr = sys.argv[1], sys.argv[2]
try:
    with open(path, encoding="utf-8") as handle:
        d = json.load(handle)
except Exception as exc:  # noqa: BLE001 - the reason is the whole message
    print(f"not JSON: {exc}", file=sys.stderr)
    raise SystemExit(3)
try:
    # Expressions are literals in this file, never anything that came off the wire.
    value = eval(expr, {"d": d, "len": len, "sorted": sorted, "str": str})  # noqa: S307
except Exception as exc:  # noqa: BLE001
    print(f"expression failed: {exc}", file=sys.stderr)
    raise SystemExit(4)
if value is True:
    print("true")
elif value is None or value is False:
    print("")
else:
    print(value)
PY
}

now_ms() { python3 -c 'import time; print(int(time.time() * 1000))'; }

needs_token() { [ -n "$TOKEN" ]; }

etag_source_diff() {
    # Prints the fields that differ between two list bodies once the ETag source's exclusions are dropped
    # (`serverTime` at the payload, `activeAt` + `attachedJobUpdatedAt` per row). Empty output = the two
    # payloads are the same bytes as far as the validator is concerned.
    python3 - "$1" "$2" <<'PYEOF'
import json, sys
try:
    a = json.load(open(sys.argv[1]))
    b = json.load(open(sys.argv[2]))
except Exception:
    print("unreadable body")
    raise SystemExit(0)
def rows(doc):
    out = {}
    for r in doc.get("sessions") or []:
        r = {k: v for k, v in r.items() if k not in ("activeAt", "attachedJobUpdatedAt")}
        out[r.get("id")] = r
    return out
ra, rb = rows(a), rows(b)
fields = {}
for key in set(ra) | set(rb):
    if key not in ra or key not in rb:
        fields["<rows>"] = len(fields.get("<rows>", [])) + 1 if isinstance(fields.get("<rows>"), list) else 1
        continue
    for name, value in ra[key].items():
        if rb[key].get(name) != value:
            fields.setdefault(name, 0)
            fields[name] = fields[name] + 1
print(", ".join(f"{k} on {v} row(s)" for k, v in sorted(fields.items())) if fields else "")
PYEOF
}

is_uint() { case "${1:-}" in '' | *[!0-9]*) return 1 ;; *) return 0 ;; esac; }

# One request whose *response headers* are kept beside its body (`$out.hdr`).
#
# `request` above keeps the body, which is all a JSON step needs. The clock is not in the body on the answer this
# script has to measure: a `304` has none. `-D` writes the headers whatever the status is, so the same invocation
# reads a 200 and a 304, and `payload` is `-` when the method takes none. Anything after it goes to curl as it is
# (`-H 'If-None-Match: …'`), which is how the conditional repeat is made.
request_headers() { # method path outfile payload|- [curl args...] -> prints the status code
    local method="$1" path="$2" out="$3" payload="$4"
    shift 4
    local url code
    local -a auth args
    auth=()
    if [ -n "$TOKEN" ]; then auth=(-H "Authorization: Bearer $TOKEN"); fi
    url="$URL$path"
    args=(-sS --max-time "$TIMEOUT" -o "$out" -D "$out.hdr" -w '%{http_code}')
    if [ "$method" != "GET" ]; then
        args+=(-X "$method" -H 'Content-Type: application/json' --data-binary "$payload")
    fi
    code="$(curl "${args[@]}" "${auth[@]+"${auth[@]}"}" "${@+"$@"}" "$url" 2>"$out.err")" || code="000"
    [ -n "$code" ] || code="000"
    printf '%s' "$code"
}

# A response header by name, case-insensitively (an HTTP/2 answer arrives lower-cased, and the build this measures
# is served over h2), the last match wins (a proxy's interim answer first). Empty when it was not sent.
read_header() { # hdrfile name -> value
    python3 - "$1" "$2" <<'PYHDR'
import sys
value = ''
try:
    with open(sys.argv[1], encoding='latin-1') as handle:
        for line in handle:
            name, sep, rest = line.partition(':')
            if sep and name.strip().lower() == sys.argv[2].lower():
                value = rest.strip()
except OSError:
    pass
print(value)
PYHDR
}

# ---- steps ------------------------------------------------------------------------------------------------------

step_health() {
    local body="$WORK/health.json" code version protocol
    code="$(request GET /health "$body")"
    if [ "$code" != "200" ]; then
        fail "health" "GET /health answered $code: $(why "$code" "$body")"
        return
    fi
    if [ "$(json_eval "$body" 'd["status"] == "ok"')" != "true" ]; then
        fail "health" "status is not ok: $(why "$code" "$body")"
        return
    fi
    if ! version="$(json_eval "$body" 'd["version"]')"; then
        fail "health" "/health is not the JSON this script knows: $(why "$code" "$body")"
        return
    fi
    protocol="$(json_eval "$body" 'd["protocolVersion"]' 2>/dev/null)"
    if [ -n "$EXPECT_VERSION" ] && [ "$version" != "$EXPECT_VERSION" ]; then
        fail "health" "version is '${version:-null}', expected '$EXPECT_VERSION' — the swap did not land"
        return
    fi
    pass "health" "version=${version:-null} protocol=${protocol:-?}"
}

step_page() {
    local index="$WORK/index.html" asset="$WORK/asset.js" code assetPath lastPath=""
    code="$(request GET / "$index")"
    if [ "$code" != "200" ]; then
        fail "page" "GET / answered $code: $(why "$code" "$index")"
        return
    fi
    # The page and the binary are one file (the web assets are embedded), so a bundle that does not carry these
    # strings is a build that does not carry the change, whatever /health says.
    for assetPath in $(grep -oE '/assets/[A-Za-z0-9_.-]+\.js' "$index" | sort -u | head -8); do
        code="$(request GET "$assetPath" "$asset")"
        [ "$code" = "200" ] || continue
        if grep -q 'status-stack' "$asset" && grep -q 'toast-container' "$asset"; then
            pass "page" "the served bundle carries status-stack + toast-container ($assetPath)"
            return
        fi
        lastPath="$assetPath"
    done
    fail "page" "no served bundle carries both status-stack and toast-container${lastPath:+ (last read: $lastPath)} — the page is an older build"
}

# The window `attachedJobLiveUntil` is computed with lives in `shared/src/sessionJobs.ts`
# (`ATTACHED_JOB_STALE_MS`). It is used here as a *bound*, never to recompute the verdict: a live row's deadline
# is its newest heartbeat plus that window, and the `serverTime` in the same body sits at most one window before
# it. A deadline outside [0, window] of the `serverTime` beside it was measured on another clock — or in another
# unit, seconds where milliseconds were meant — which is the whole reason `serverTime` is in the answer. Keep the
# two in step if the window ever moves.
readonly JOB_STALE_MS=900000

# The list's opt-in verdict, both halves of it, in one read of both answers:
#
#   1. every row of `?jobStates=true` carries `attachedJobState` (live|stale|none) and an `attachedJobLiveUntil`
#      that only a `live` row may have — as an integer, and on the clock the same body reports as `serverTime`;
#   2. a request that did **not** send the switch carries neither key, in any byte — so a hub can be upgraded
#      ahead of the clients that read it, which is the whole point of gating the field;
#   3. the two answers differ by exactly those two keys, so the switch gates the field and nothing else.
#
# Prints one line and exits 0, or prints the reason and exits 4 (3 for a body that is not JSON). `jobsbody` is the
# answer of `GET /sessions/:id/jobs` for `sessionid` when this run has one, else `-`: the list's word for that row
# and that route's `primaryState` are one verdict, and a body that says two things is what this series is about.
check_list() { # plainbody optedbody jobsbody-or-dash sessionid -> one line, exit 0 / 3 / 4
    python3 - "$JOB_STALE_MS" "$1" "$2" "$3" "$4" <<'PYLIST'
import json
import sys

window = int(sys.argv[1])
plain_path, opted_path, jobs_path, session_id = sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5]
KEYS = ("attachedJobState", "attachedJobLiveUntil")
VOCAB = ("live", "stale", "none")


def is_int(value):
    return isinstance(value, int) and not isinstance(value, bool)


def load(path, what):
    try:
        with open(path, encoding="utf-8") as handle:
            return json.load(handle)
    except Exception as exc:  # noqa: BLE001 - the reason is the whole message
        sys.exit(f"{what} is not JSON: {exc}")


def projection(job):
    """The row's identity: the same tuple in both answers means no heartbeat moved between them."""
    if job is None:
        return None
    return tuple(job.get(field) for field in ("key", "startedAt", "heartbeatAt", "runId"))


# The bytes, not the parse: "no row gained a key" is weaker than "the answer is the one it was".
plain_text = open(plain_path, encoding="utf-8").read()
plain = load(plain_path, "GET /sessions")
opted = load(opted_path, "GET /sessions?jobStates=true")
for body, what in ((plain, "GET /sessions"), (opted, "GET /sessions?jobStates=true")):
    if not isinstance(body.get("sessions"), list):
        sys.exit(f"{what} answers no sessions list")

# (2) Nothing was asked for, so nothing new may be there — not on a row, not anywhere.
for key in KEYS:
    if key in plain_text:
        sys.exit(
            f"a request without jobStates=true still reads {key}: the switch no longer gates the field, so a "
            "client that has not been taught it gets an answer that changed under it"
        )

plain_rows = plain["sessions"]
opted_rows = opted["sessions"]

# (1) The word on every row, and a deadline only where the word can expire.
server_time = opted.get("serverTime")
if not is_int(server_time):
    sys.exit(
        "the opted-in answer carries no serverTime (integer hub epoch ms) — the deadlines it just sent have no "
        "clock to be read on, so every client would age them against its own"
    )

counts = {word: 0 for word in VOCAB}
widest = None
for index, row in enumerate(opted_rows):
    name = row.get("id") or f"row #{index}"
    job = row.get("attachedJob")
    state = row.get("attachedJobState", "<missing>")
    if state == "<missing>":
        sys.exit(
            f"{name} carries no attachedJobState — the opt-in was accepted and then not honoured, which is "
            "worse than not offering it"
        )
    if state not in VOCAB:
        sys.exit(f"{name} has attachedJobState={state!r}, not one of live|stale|none")
    # The verdict is about this row's own projection; one computed off another row is not this row's answer.
    if job is None or job.get("status") != "running":
        if state != "none":
            sys.exit(f"{name} has attachedJobState={state!r} with no running row in attachedJob")
    elif state == "none":
        sys.exit(f"{name} has attachedJobState='none' beside a running attachedJob")
    counts[state] += 1
    if "attachedJobLiveUntil" not in row:
        sys.exit(
            f"{name} carries no attachedJobLiveUntil — a `live` verdict with no deadline never expires, so a "
            "row sitting in a client's cache reads as work forever"
        )
    until = row["attachedJobLiveUntil"]
    if state != "live":
        if until is not None:
            sys.exit(f"{name} is {state} yet names attachedJobLiveUntil={until!r}: only a live verdict has one")
        continue
    if not is_int(until):
        sys.exit(f"{name} is live with attachedJobLiveUntil={until!r}, which is not integer epoch milliseconds")
    # (3) One clock: this deadline and this `serverTime` came out of the same instant.
    delta = until - server_time
    if delta < 0 or delta > window:
        sys.exit(
            f"{name} is live until {until} against serverTime {server_time} ({delta} ms apart, window {window}) "
            "— the deadline and the clock it is read on are not the same clock"
        )
    widest = delta if widest is None else max(widest, delta)

# (3, continued) The switch gates those two keys and nothing else: same rows, same fields.
plain_by_id = {row.get("id"): row for row in plain_rows}
opted_by_id = {row.get("id"): row for row in opted_rows}
moved = len(set(plain_by_id) ^ set(opted_by_id))
for key in set(plain_by_id) & set(opted_by_id):
    gained = sorted(set(opted_by_id[key]) - set(plain_by_id[key]))
    lost = sorted(set(plain_by_id[key]) - set(opted_by_id[key]))
    if gained != sorted(KEYS):
        sys.exit(f"{key} gained {gained} from jobStates=true, not exactly {list(KEYS)}")
    if lost:
        sys.exit(f"{key} lost {lost} when the verdict was asked for")

notes = []
if moved:
    notes.append(f"{moved} session(s) appeared or left between the two reads, so the rows were matched by id")

if session_id and jobs_path != "-":
    jobs = load(jobs_path, f"GET /sessions/{session_id}/jobs")
    state = jobs.get("primaryState")
    row = opted_by_id.get(session_id)
    if state not in VOCAB:
        notes.append(f"/jobs answered no primaryState for {session_id}, so the two were not compared")
    elif row is None:
        notes.append(f"{session_id} is not in the list this hub returned")
    elif row.get("attachedJobState") != state:
        # A verdict is about an instant. Two instants are allowed to differ when the row moved between the two
        # reads (a supervisor heartbeating is the row moving), or when the first read's deadline passed before
        # the second: both are the clock doing its job, and both are visible from here.
        if projection(row.get("attachedJob")) != projection(jobs.get("primary")):
            notes.append(f"{session_id} was written between the two reads, so its verdict was not compared")
        elif (
            row.get("attachedJobState") == "live"
            and is_int(row.get("attachedJobLiveUntil"))
            and is_int(jobs.get("serverTime"))
            and jobs["serverTime"] > row["attachedJobLiveUntil"]
        ):
            notes.append(f"{session_id} went live→stale between the two reads, as its deadline said it would")
        else:
            sys.exit(
                f"{session_id} is {row.get('attachedJobState')!r} on its list row and {state!r} at "
                "/sessions/:id/jobs — the same verdict, answered two ways"
            )

tail = f"; {counts['live']} live / {counts['stale']} stale / {counts['none']} none"
if widest is not None:
    tail += f"; widest until-serverTime {widest}ms of {window}"
if notes:
    tail += "; " + "; ".join(notes)
print(f"{len(opted_rows)} row(s), 2 keys added to each, no key added without the switch{tail}")
PYLIST
}

step_list_job_states() {
    local plain="$WORK/list.json" opted="$WORK/list-optin.json" jobs="$WORK/list-jobs.json"
    local code detail jobsPath="-" jobsSession=""

    if ! needs_token; then
        skip "list-job-states" "no --token: the list's verdict is behind /api"
        return
    fi
    code="$(request GET /api/sessions "$plain")"
    if [ "$code" != "200" ]; then
        fail "list-job-states" "GET /sessions answered $code: $(why "$code" "$plain")"
        return
    fi
    code="$(request GET '/api/sessions?jobStates=true' "$opted")"
    if [ "$code" != "200" ]; then
        fail "list-job-states" "GET /sessions?jobStates=true answered $code: $(why "$code" "$opted")"
        return
    fi
    # The cross-check needs the per-session route for the one session this run named. Its own step owns the
    # failure when that route does not answer; here the comparison is simply not made.
    if [ -n "$SESSION" ]; then
        code="$(request GET "/api/sessions/$SESSION/jobs" "$jobs")"
        if [ "$code" = "200" ]; then
            jobsPath="$jobs"
            jobsSession="$SESSION"
        fi
    fi
    if detail="$(check_list "$plain" "$opted" "$jobsPath" "$jobsSession")"; then
        pass "list-job-states" "$detail"
    else
        fail "list-job-states" "$detail"
    fi
}

# ---- the conditional request ------------------------------------------------------------------------------------
#
# A `304` has no body, so `serverTime` — the clock the job verdicts and their deadlines are measured on — cannot
# come with it. It rides a header (`HUB_CLOCK_HEADER` in `hub/src/web/listJobState.ts`), on the `200` *and* on the
# `304`. A client samples that header per answer (`HubClock`), and it can only keep its deadlines honest if the
# `304` carries a *newer* clock than the `200` it replaced: a frozen header is worse than no header at all, because
# the stale instant is taken as current, and a `live` row whose deadline has passed keeps reading `live` for as
# long as the hub keeps answering `304`.
#
# The header's name is a literal on purpose: this script measures a *deployed* build, so it must not reach into the
# source it is checking.
readonly HUB_CLOCK_HEADER='X-Berry-Server-Time'

step_conditional_request() {
    local list='/api/sessions?jobStates=true'
    local first="$WORK/cond-1.json" repeat="$WORK/cond-2.json"
    local search="$WORK/cond-search.json" search_repeat="$WORK/cond-search-2.json"
    local seed="$WORK/cond-bootstrap.json"
    local code post_code etag clock_first clock_repeat pairs=0 attempts=0

    if ! needs_token; then
        skip "conditional-request" "no --token: the list is behind /api"
        return
    fi

    # (1) The list answers a validator, and says what its own clock is. Without an ETag a client has nothing to
    # revalidate with, so every poll pays a full body and the clock header is never read at all.
    #
    # (2) The same request again, with the validator it just gave: `304`, no body, and a clock that has moved on.
    #
    # The pair is tried a few times, for two reasons that are not failures. A session heartbeating between the two
    # reads moves `attachedJob` — which is *in* the validator on purpose — so the repeat is then a correct `200`
    # that must carry the moved deadline. And the two reads can land in the same millisecond, so a `304` still
    # carrying the `200`'s clock is waited on rather than called frozen. A hub that ignores `If-None-Match` answers
    # every pair with `200`, and that is what the FAIL below says.
    while :; do
        pairs=$((pairs + 1))
        code="$(request_headers GET "$list" "$first" -)"
        if [ "$code" != "200" ]; then
            fail "conditional-request" "GET /sessions?jobStates=true answered $code: $(why "$code" "$first")"
            return
        fi
        etag="$(read_header "$first.hdr" 'ETag')"
        clock_first="$(read_header "$first.hdr" "$HUB_CLOCK_HEADER")"
        if [ -z "$etag" ]; then
            fail "conditional-request" "the list carries no ETag — there is nothing to revalidate with, so every poll is a full body and the clock header is never read"
            return
        fi
        if ! is_uint "$clock_first"; then
            fail "conditional-request" "the 200 carries no $HUB_CLOCK_HEADER (read '${clock_first}') — the clock is not on the answer at all"
            return
        fi
        attempts=0
        while :; do
            code="$(request_headers GET "$list" "$repeat" - -H "If-None-Match: $etag")"
            attempts=$((attempts + 1))
            clock_repeat="$(read_header "$repeat.hdr" "$HUB_CLOCK_HEADER")"
            [ "$code" = "304" ] || break
            if is_uint "$clock_repeat" && [ "$clock_repeat" -gt "$clock_first" ]; then break; fi
            [ "$attempts" -lt 5 ] || break
            sleep 0.2
        done
        if [ "$code" = "304" ]; then break; fi
        [ "$pairs" -lt 3 ] || break
        sleep 0.5
    done
    if [ "$code" != "304" ]; then
        # A busy hub answers 200 for a reason that is not a bug: the list moved between the two reads
        # (`updatedAt`, read state, a heartbeat), so the validator we were handed describes bytes that no
        # longer exist. Tell that apart from a hub whose validator never matches its own answer by hashing
        # both bodies after dropping the three keys the ETag source drops — equal means the hub is broken,
        # different means the list moved and this half of the check was simply not observable.
        moved="$(etag_source_diff "$first" "$repeat")"
        if [ "$moved" = "" ]; then
            fail "conditional-request" "the conditional repeat answered $code, not 304, on each of ${pairs} pair(s) of reads while the validator source stayed byte-identical — the hub's ETag is not a function of the bytes it just sent: $(why "$code" "$repeat")"
        else
            skip "conditional-request" "the list moved between the two reads ($moved), so the validator was describing bytes that no longer exist; the 200 is right and this half is unobservable right now"
        fi
        return
        return
    fi
    if [ -s "$repeat" ]; then
        # Naming the bytes, not just counting them: one live run reported ~93 KB of "304 body" against a hub that a
        # direct probe showed answering `Content-Length: 0` with no body at all, and the count alone could not tell a
        # hub defect from a stale file or a proxy. Whoever sees this next gets the headers and the first line.
        fail "conditional-request" "the 304 carries $(wc -c < "$repeat" | tr -d ' ') byte(s) of body — a 304 has none, and a client that parses this one reads a second answer older than the one it kept [headers: $(tr -d '\r' < "$repeat.hdr" | tr '\n' '|' | cut -c1-300)] [first line: $(head -c 200 "$repeat" | tr '\n' ' ')]"
        return
    fi
    if ! is_uint "$clock_repeat"; then
        fail "conditional-request" "the 304 carries no $HUB_CLOCK_HEADER — a 304 has no body, so the clock is the header or it is lost on exactly the answers that repeat most"
        return
    fi
    if [ "$clock_repeat" -le "$clock_first" ]; then
        fail "conditional-request" "the 304's clock is $clock_repeat, not newer than the 200's $clock_first — a frozen sample taken as current keeps a live row reading live past its deadline"
        return
    fi

    # (3) A `POST` is never answered `304`: "the effect you asked for already stands" is not something a POST route
    # here can promise, and a caller that reads a 304 as "done" would skip work it never did. The route used is
    # `POST /sessions/content-search`, a search — a read shaped as a POST, which is why it is the one POST this step
    # makes. Nothing in this step creates, changes or deletes anything.
    code="$(request_headers POST /api/sessions/content-search "$search" '{"query":"acceptance-restart","limit":5}')"
    if [ "$code" != "200" ]; then
        fail "conditional-request" "POST /sessions/content-search answered $code: $(why "$code" "$search")"
        return
    fi
    etag="$(read_header "$search.hdr" 'ETag')"
    if [ -z "$etag" ]; then
        fail "conditional-request" "POST /sessions/content-search carries no ETag, so the one question this step asks about a POST cannot be asked"
        return
    fi
    post_code="$(request_headers POST /api/sessions/content-search "$search_repeat" \
        '{"query":"acceptance-restart","limit":5}' -H "If-None-Match: $etag")"
    if [ "$post_code" = "304" ]; then
        fail "conditional-request" "a POST carrying If-None-Match was answered 304 — that tells the caller the effect it asked for already stands, which no read-shaped POST here can promise"
        return
    fi
    if [ "$post_code" != "200" ]; then
        fail "conditional-request" "the conditional POST answered $post_code, neither 200 nor 304: $(why "$post_code" "$search_repeat")"
        return
    fi

    # (4) The cold-start seed of the same rows answers a validator too (`/bootstrap`), or the first paint of every
    # open pays the whole body — the list's `304` would only be half of the poll that matters.
    code="$(request_headers GET '/api/bootstrap?jobStates=true' "$seed" -)"
    if [ "$code" != "200" ]; then
        fail "conditional-request" "GET /bootstrap?jobStates=true answered $code: $(why "$code" "$seed")"
        return
    fi
    if [ -z "$(read_header "$seed.hdr" 'ETag')" ]; then
        fail "conditional-request" "the bootstrap seed carries no ETag — the cold start pays a full body on every open, so the list's revalidation is only half of the poll that matters"
        return
    fi

    pass "conditional-request" "304 with an empty body, clock ${clock_first}→${clock_repeat} (+$((clock_repeat - clock_first))ms); POST answered ${post_code}, never 304; the seed has a validator (read only)"
}

# The run of the moment, as the page asks for it on open. Prints "<code> <runId or empty>".
read_current() { # outfile
    local body="$1" code run
    code="$(request GET /api/maintenance/sessions/restart-all "$body")"
    run="$(json_eval "$body" 'None if d.get("current") is None else (d["current"].get("runId") or "?")' 2>/dev/null)"
    printf '%s %s' "$code" "$run"
}

step_plan_dry_run() {
    local before="$WORK/current-before.json" after="$WORK/current-after.json" body="$WORK/plan.json"
    local code total queued skipped stale started elapsed_ms beforeRun afterRun
    local -a head

    if ! needs_token; then
        skip "plan-dry-run" "no --token: the /api steps are read-only and need one"
        skip "dry-run-starts" "no --token"
        return
    fi

    # Read the run of the moment *before* asking, so "a dry run started nothing" is about this dry run.
    read -r -a head <<< "$(read_current "$before")"
    if [ "${head[0]:-000}" != "200" ]; then
        fail "plan-dry-run" "GET /maintenance/sessions/restart-all answered ${head[0]:-000}: $(why "${head[0]:-000}" "$before")"
        return
    fi
    beforeRun="${head[1]:-}"

    started="$(now_ms)"
    code="$(request POST /api/maintenance/sessions/restart-all "$body" '{"dryRun":true}')"
    elapsed_ms=$(( $(now_ms) - started ))

    if [ "$code" != "200" ]; then
        fail "plan-dry-run" "POST /maintenance/sessions/restart-all {dryRun:true} answered $code: $(why "$code" "$body")"
        return
    fi
    if ! total="$(json_eval "$body" 'd["counts"]["total"]')"; then
        fail "plan-dry-run" "the answer is not a plan: $(why "$code" "$body")"
        return
    fi
    queued="$(json_eval "$body" 'd["counts"]["queued"]' 2>/dev/null)"
    skipped="$(json_eval "$body" 'd["counts"]["skipped"]' 2>/dev/null)"
    stale="$(json_eval "$body" 'd["counts"]["staleJobs"]' 2>/dev/null)"
    if [ "$total" != "$(( ${queued:-0} + ${skipped:-0} ))" ]; then
        fail "plan-dry-run" "counts do not add up: total=$total queued=${queued:-?} skipped=${skipped:-?}"
        return
    fi
    if [ -z "$stale" ]; then
        fail "plan-dry-run" "counts.staleJobs is missing — the page cannot name the meters it should clear"
        return
    fi
    if [ "$(json_eval "$body" 'len(d["plan"]["decisions"]) == d["counts"]["total"]' 2>/dev/null)" != "true" ]; then
        fail "plan-dry-run" "plan.decisions does not cover every session the counts name"
        return
    fi
    if [ "$MAX_PLAN_MS" != "0" ] && [ "$elapsed_ms" -gt "$MAX_PLAN_MS" ]; then
        fail "plan-dry-run" "the plan took ${elapsed_ms}ms, over the ${MAX_PLAN_MS}ms allowed (total=$total queued=$queued skipped=$skipped)"
        return
    fi
    pass "plan-dry-run" "total=$total queued=$queued skipped=$skipped staleJobs=$stale in ${elapsed_ms}ms"

    if [ -n "$beforeRun" ]; then
        skip "dry-run-starts" "a run ($beforeRun) was already on its way; this dry run cannot be judged"
        return
    fi
    read -r -a head <<< "$(read_current "$after")"
    if [ "${head[0]:-000}" != "200" ]; then
        fail "dry-run-starts" "GET /maintenance/sessions/restart-all answered ${head[0]:-000}: $(why "${head[0]:-000}" "$after")"
        return
    fi
    afterRun="${head[1]:-}"
    if [ -n "$afterRun" ]; then
        fail "dry-run-starts" "a dry run started run $afterRun — a plan must start nothing"
        return
    fi
    pass "dry-run-starts" "nothing is on its way after a dry run"
}

step_session_jobs() {
    local body="$WORK/jobs.json" code count running state
    if [ -z "$SESSION" ]; then
        skip "session-jobs" "no --session"
        return
    fi
    if ! needs_token; then
        skip "session-jobs" "no --token"
        return
    fi
    code="$(request GET "/api/sessions/$SESSION/jobs" "$body")"
    if [ "$code" != "200" ]; then
        fail "session-jobs" "GET /sessions/$SESSION/jobs answered $code: $(why "$code" "$body")"
        return
    fi
    if [ "$(json_eval "$body" 'isinstance(d.get("jobs"), list)' 2>/dev/null)" != "true" ]; then
        fail "session-jobs" "the answer carries no jobs list: $(why "$code" "$body")"
        return
    fi
    # `primaryState` is the field that answers the question the page asks: is this
    # session busy, or is `primary` a record whose supervisor stopped reporting? A
    # hub that carries `jobs` and not this one leaves every client computing
    # liveness itself — which is how the same meter read as work on one client and
    # as a leftover on another. Absent or out of vocabulary is a FAIL, not a skip.
    state="$(json_eval "$body" 'd.get("primaryState", "<missing>")' 2>/dev/null)"
    case "$state" in
        live | stale | none) ;;
        "<missing>" | "")
            fail "session-jobs" "the answer carries no primaryState (jobs + primary only) — this hub cannot say whether the meter is live work or a leftover: $(why "$code" "$body")"
            return
            ;;
        *)
            fail "session-jobs" "primaryState is '${state}', not one of live|stale|none: $(why "$code" "$body")"
            return
            ;;
    esac
    # The two must agree: `none` is "no running row at all", so a row in `primary`
    # beside it is a body that contradicts itself.
    if [ "$state" = "none" ] \
        && [ "$(json_eval "$body" 'd.get("primary") is None' 2>/dev/null)" != "true" ]; then
        fail "session-jobs" "primaryState is 'none' but primary names a row: $(why "$code" "$body")"
        return
    fi
    # `serverTime` is the clock the age behind `primaryState` was measured on. A hub
    # that omits it leaves every client aging heartbeats against its own clock — a
    # laptop minutes off then reads a different verdict from the same row. Weak on
    # purpose: a number is the whole contract here; the window is not recomputed.
    if [ "$(json_eval "$body" 'isinstance(d.get("serverTime"), (int, float)) and not isinstance(d.get("serverTime"), bool)' 2>/dev/null)" != "true" ]; then
        fail "session-jobs" "the answer carries no serverTime (a hub clock in ms) — clients would age heartbeats against their own clocks: $(why "$code" "$body")"
        return
    fi
    count="$(json_eval "$body" 'len(d["jobs"])' 2>/dev/null)"
    running="$(json_eval "$body" 'sum(1 for j in d["jobs"] if j.get("status") == "running")' 2>/dev/null)"
    pass "session-jobs" "$count meter(s), ${running:-0} running, primaryState=$state"
}

step_restart_session() {
    local body="$WORK/restart.json" detail="$WORK/session.json"
    local code outcome before after waited=0
    if [ -z "$RESTART_SESSION" ]; then
        skip "restart-session" "no --restart-session"
        return
    fi
    if ! needs_token; then
        skip "restart-session" "no --token"
        return
    fi
    code="$(request POST "/api/sessions/$RESTART_SESSION/restart" "$body" '{}')"
    if [ "$code" != "200" ]; then
        # 429 `restart_too_soon` is the hub's own rate limiter (30 s per session), and it is not a defect: running
        # this acceptance twice in a row hits it, and calling that a FAIL teaches the operator to ignore the step.
        # It is a SKIP with the hub's sentence, because the build was never given the chance to answer.
        if [ "$code" = "429" ] && [ "$(json_eval "$body" 'd.get("code")' 2>/dev/null)" = "restart_too_soon" ]; then
            skip "restart-session" "the hub refused a second restart inside its own 30 s window: $(why "$code" "$body")"
            return
        fi
        # 409 is the hub's answer for "not this one, and here is why" (a live meter, a turn in the air, a build
        # that changed under the run). It is a FAIL here: the step was asked for by name and did not happen.
        fail "restart-session" "POST /sessions/$RESTART_SESSION/restart answered $code: $(why "$code" "$body")"
        return
    fi
    outcome="$(json_eval "$body" 'd.get("outcome")' 2>/dev/null)"
    if [ "$outcome" != "restarted" ]; then
        fail "restart-session" "the hub did not restart it: outcome=${outcome:-?} $(why "$code" "$body")"
        return
    fi
    before="$(json_eval "$body" 'd.get("beforeHostPid")' 2>/dev/null)"
    after="$(json_eval "$body" 'd.get("afterHostPid")' 2>/dev/null)"
    if [ -n "$before" ] && [ -n "$after" ] && [ "$before" = "$after" ]; then
        fail "restart-session" "the host process is the same one ($before) — nothing was opened again"
        return
    fi
    # …and it has to come back, not merely be closed: the row the page draws reads `active`.
    while :; do
        code="$(request GET "/api/sessions/$RESTART_SESSION" "$detail")"
        if [ "$code" = "200" ] && [ "$(json_eval "$detail" 'd["session"]["active"] == True' 2>/dev/null)" = "true" ]; then
            pass "restart-session" "outcome=restarted ${before:-?}→${after:-?} active after ${waited}s"
            return
        fi
        if [ "$waited" -ge "$RESTART_WAIT" ]; then
            fail "restart-session" "restarted, but not active after ${RESTART_WAIT}s (last answer $code)"
            return
        fi
        sleep 1
        waited=$((waited + 1))
    done
}

# ---- run --------------------------------------------------------------------------------------------------------

printf 'acceptance-restart: %s build=%s\n' "$URL" "${EXPECT_VERSION:-<whatever it says>}"
step_health
if [ "$CHECK_WEB" = "1" ]; then step_page; else skip "page" "--no-web"; fi
step_list_job_states
step_conditional_request
step_plan_dry_run
step_session_jobs
step_restart_session

printf 'RESULT pass=%s fail=%s skip=%s\n' "$passes" "$failures" "$skips"
[ "$failures" -eq 0 ] || exit 1
exit 0
