#!/usr/bin/env bash
# 2.2-W2-08 / 2.2-W1-04 runtime A/B dual-generation + cross-machine relay
# contract matrix. Runs the DB-backed distributed contract tests
# (hub runner_ab / turn_ledger / relay_via_machine / model_relay, runner
# relay_separate_ws / true-streaming 4x4 TTFT, e2e runner_ab) and prints one
# machine-readable receipt line:
#
#   AB_CONTRACT_RECEIPT W2-08 W1-04 status=PASS suites=8 passed=... failed=0 ...
#
#   bash rust/scripts/runtime-ab-contract-matrix.sh
#   bash rust/scripts/runtime-ab-contract-matrix.sh --out RECEIPT.txt
#
# MySQL convention: uses BERRY_TEST_MYSQL_URL when set, else probes the local
# test instances 127.0.0.1:33307 -> 33306 (root:root / berry_test). With no
# MySQL reachable it prints a `skip:` line and exits 0, matching the other
# DB-backed gates in this repo.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR/.."

OUT=""
while [ "$#" -gt 0 ]; do
    case "$1" in
        --out)
            OUT="${2:?--out needs a file path}"
            shift 2
            ;;
        -h|--help)
            sed -n '2,16p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
            exit 0
            ;;
        *)
            echo "runtime-ab-contract-matrix.sh: unknown argument: $1" >&2
            exit 2
            ;;
    esac
done

if [ -z "${BERRY_TEST_MYSQL_URL:-}" ]; then
    for port in 33307 33306; do
        if (exec 3<>"/dev/tcp/127.0.0.1/${port}") >/dev/null 2>&1; then
            export BERRY_TEST_MYSQL_URL="mysql://root:root@127.0.0.1:${port}/berry_test"
            break
        fi
    done
fi
if [ -z "${BERRY_TEST_MYSQL_URL:-}" ]; then
    echo "skip: no MySQL test database (set BERRY_TEST_MYSQL_URL) — W2-08/W1-04 contract matrix not run" >&2
    exit 0
fi

export BERRY_TEST_REQUIRE_DB=1
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$PWD/target}"

LOG_DIR="$(mktemp -d "${TMPDIR:-/tmp}/runtime-ab-matrix.XXXXXX")"
trap 'rm -rf "$LOG_DIR"' EXIT

declare -a SUITE_NAMES=()
declare -a SUITE_PASSED=()
declare -a SUITE_FAILED=()
OVERALL=0

run_suite() {
    local name="$1"
    shift
    local log="$LOG_DIR/$name.log"
    echo "==> $name: cargo test $*" >&2
    local rc=0
    if ! cargo test "$@" >"$log" 2>&1; then
        rc=1
    fi
    tail -n 25 "$log" >&2 || true
    local summary
    summary="$(grep -E '^test result:' "$log" | tail -n 1 || true)"
    local passed failed
    passed="$(printf '%s\n' "$summary" | sed -nE 's/.* ([0-9]+) passed;.*/\1/p')"
    failed="$(printf '%s\n' "$summary" | sed -nE 's/.* ([0-9]+) failed;.*/\1/p')"
    passed="${passed:-0}"
    failed="${failed:-0}"
    if [ "$rc" -ne 0 ] || [ -z "$summary" ] || [ "$failed" -ne 0 ] || [ "$passed" -eq 0 ]; then
        OVERALL=1
        if [ "$failed" -eq 0 ]; then
            failed=1
        fi
    fi
    SUITE_NAMES+=("$name")
    SUITE_PASSED+=("$passed")
    SUITE_FAILED+=("$failed")
}

# The e2e A/B suite runs real berry-hub / berry-bot / berry-shim processes and
# skips only when the binaries are absent: always bring them up to date with
# the working tree first (incremental when nothing changed).
echo "==> building hub/runner/bot/shim binaries for e2e runner_ab" >&2
cargo build -p berry-hub -p berry-runner -p berry-bot -p berry-shim --bins >&2

run_suite hub_runner_ab -p berry-hub --test runner_ab
run_suite hub_turn_ledger -p berry-hub --test turn_ledger
run_suite hub_relay_via_machine -p berry-hub --test relay_via_machine
run_suite hub_model_relay -p berry-hub --test model_relay
run_suite runner_relay_separate_ws -p berry-runner --test relay_separate_ws -- --nocapture
run_suite runner_reap_orphans -p berry-runner --lib \
    process::tests::reap_spares_child_of_live_draining_owner_then_reaps_after_owner_dies
run_suite runner_stream_ttft -p berry-runner --lib \
    model_gateway::stream::tests::ttft_fragmented_upstream_reaches_every_downstream_protocol_under_500ms -- --nocapture
run_suite e2e_runner_ab -p berry-e2e --test runner_ab

total_passed=0
total_failed=0
detail=""
for i in "${!SUITE_NAMES[@]}"; do
    total_passed=$((total_passed + SUITE_PASSED[i]))
    total_failed=$((total_failed + SUITE_FAILED[i]))
    detail="$detail ${SUITE_NAMES[i]}=${SUITE_PASSED[i]}"
done

ping_ms="$(grep -Eo 'ping_ms=[0-9.]+' "$LOG_DIR/runner_relay_separate_ws.log" | tail -n 1 | cut -d= -f2 || true)"
ttft_ms="$(grep -Eo 'max_ttft_ms=[0-9.]+' "$LOG_DIR/runner_stream_ttft.log" | tail -n 1 | cut -d= -f2 || true)"
ping_ms="${ping_ms:-missing}"
ttft_ms="${ttft_ms:-missing}"

status="PASS"
if [ "$OVERALL" -ne 0 ] || [ "$total_failed" -ne 0 ] || [ "$ping_ms" = "missing" ] || [ "$ttft_ms" = "missing" ]; then
    status="FAIL"
fi

line="AB_CONTRACT_RECEIPT W2-08 W1-04 status=${status} suites=${#SUITE_NAMES[@]} passed=${total_passed} failed=${total_failed}${detail} relay_ping_ms=${ping_ms} ttft_max_ms=${ttft_ms} ping_limit_ms=1000 ttft_limit_ms=500"
if [ -n "$OUT" ]; then
    printf '%s\n' "$line" > "$OUT"
fi
printf '%s\n' "$line"
[ "$status" = "PASS" ]
