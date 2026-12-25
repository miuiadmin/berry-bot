#!/usr/bin/env bash
#
# deploy-release.test.sh — the self-test for `deploy-release.sh`.
#
# Everything that would touch the machine is a stub: curl answers /health from a file, systemctl answers the unit's
# environment from a file, df answers a free space a scenario names, and the five scripts a release is made of
# (verify-candidate.py, swap-hub.sh, swap-web.sh, acceptance-restart.sh, prune-hub.sh) record their arguments and
# exit as a scenario says. The fake swap-hub.sh does what the real one leaves behind: a hub that answers with the
# new build's /health.
#
# What has to hold is the order of the night of 2026-12-25, reversed: nothing is swapped before the candidate has
# booted; a workstation build is refused; a build that is not the one staged is stopped before nginx is touched;
# nginx is asked before acceptance is; a failed acceptance is written down, not reported as a success.
# Run: bash deploy/scripts/deploy-release.test.sh        (exit 0 = every scenario held)
# shellcheck disable=SC2016
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly HERE
readonly SCRIPT="$HERE/deploy-release.sh"
readonly HUB="http://hub.test"
readonly PUBLIC="https://berry.test"
readonly COMMIT="0123456789abcdef0123456789abcdef01234567"
OTHER="ffffffffffffffffffffffffffffffffffffffff"

failures=0
pass() { printf '  ok   %s\n' "$1"; }
fail() { printf '  FAIL %s\n' "$1"; failures=$((failures + 1)); }
yes() { if eval "$1"; then pass "$2"; else fail "$2"; fi; }
# The same choice the script under test makes: sha256sum where there is one (Linux), shasum on the Mac.
sha_of() {
    if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
    else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

FIX=""
setup() {
    [ -z "$FIX" ] || rm -rf "$FIX"
    FIX="$(mktemp -d "${TMPDIR:-/tmp}/deploy-release-test.XXXXXX")" || exit 1
    mkdir -p "$FIX/bin" "$FIX/scripts" "$FIX/stage" "$FIX/data" || exit 1
    : > "$FIX/calls"; : > "$FIX/unit.env"
    export PATH="$FIX/bin:$PATH"
    export FAKE_FIX="$FIX" FAKE_HEALTH_URL="$HUB/health" FAKE_HEALTH_NEW="$FIX/health.new"
    export FAKE_SWAP_HUB_RC=0 FAKE_SWAP_WEB_RC=0 FAKE_VERIFY_RC=0 FAKE_ACCEPT_RC=0 FAKE_FREE_MB=11000 FAKE_WRITE_CODE=401
    export BERRY_DEPLOY_SCRIPTS="$FIX/scripts" BERRY_DEPLOY_DIR="$FIX/deploy" BERRY_DEPLOY_BIN="$FIX/bin-dir/berry-bot" \
        BERRY_HOME="$FIX/data" BERRY_DEPLOY_DROPIN_DIR="$FIX/dropins" BERRY_WEB_PUBLISH_DIR="$FIX/publish" \
        BERRY_DEPLOY_HEALTH_URL="$HUB/health" BERRY_PUBLIC_URL=""
    cat > "$FIX/bin/curl" <<'STUB'
#!/bin/sh
# curl as deploy-release.sh uses it: `-fsS -m 10 <url>` for /health, and `-X POST <url>` for the write probe.
case " $* " in *" -X POST "*) echo "${FAKE_WRITE_CODE:-401}"; exit 0 ;; esac
[ "$1 $2 $3" = "-fsS -m 10" ] && [ "$4" = "$FAKE_HEALTH_URL" ] || exit 22
cat "$FAKE_FIX/health"
STUB
    cat > "$FIX/bin/tail" <<'STUB'
#!/bin/sh
# tail as the detached run's follower: there is nothing to follow here. Anything else is the real tail.
[ "$1" = -f ] && exit 0
exec /usr/bin/tail "$@"
STUB
    cat > "$FIX/bin/systemctl" <<'STUB'
#!/bin/sh
[ "$1 $2 $3 $4 $5" = "show -p Environment --value berry-hub" ] || exit 1
cat "$FAKE_FIX/unit.env"
STUB
    cat > "$FIX/bin/df" <<'STUB'
#!/bin/sh
printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/x 80000 69000 %s 88%% /\n' "${FAKE_FREE_MB:-0}"
STUB
    chmod +x "$FIX/bin/curl" "$FIX/bin/systemctl" "$FIX/bin/df" "$FIX/bin/tail"
    cat > "$FIX/scripts/verify-candidate.py" <<'STUB'
import os, sys
# It is run with python3, as the real one is.
with open(os.environ['FAKE_FIX'] + '/calls', 'a') as log:
    log.write('verify-candidate ' + ' '.join(sys.argv[1:]) + '\n')
sys.exit(int(os.environ.get('FAKE_VERIFY_RC', '0')))
STUB
    cat > "$FIX/scripts/swap-hub.sh" <<'STUB'
#!/bin/sh
echo "swap-hub $*" >> "$FAKE_FIX/calls"
[ "${FAKE_SWAP_HUB_RC:-0}" -eq 0 ] || exit "$FAKE_SWAP_HUB_RC"
case " $* " in *" --dry-run "*) exit 0 ;; esac
cp "$FAKE_HEALTH_NEW" "$FAKE_FIX/health"
STUB
    cat > "$FIX/scripts/swap-web.sh" <<'STUB'
#!/bin/sh
echo "swap-web $*" >> "$FAKE_FIX/calls"
exit "${FAKE_SWAP_WEB_RC:-0}"
STUB
    cat > "$FIX/scripts/acceptance-restart.sh" <<'STUB'
#!/bin/sh
# How many bytes came on stdin — never what they were.
case " $* " in *" --token-stdin "*) n="$(wc -c </dev/stdin | tr -d ' ')";; *) n=-;; esac
echo "acceptance $* stdin_bytes=$n" >> "$FAKE_FIX/calls"
exit "${FAKE_ACCEPT_RC:-0}"
STUB
    cat > "$FIX/scripts/prune-hub.sh" <<'STUB'
#!/bin/sh
echo "prune-hub $*" >> "$FAKE_FIX/calls"
STUB
    chmod +x "$FIX/scripts/"*
    # The candidate, its PROVENANCE, and the hub before it.
    printf '#!/bin/sh\necho "berry-bot version: 0.2.79 (api v1)"\n' > "$FIX/stage/berry-bot"
    chmod +x "$FIX/stage/berry-bot"
    provenance "$(sha_of "$FIX/stage/berry-bot")"
    echo '{"status":"ok","version":"v0.2.77"}' > "$FIX/health.old"
    health_new "$COMMIT" ci true
    echo '{"status":"ok","version":"v0.2.77"}' > "$FIX/health"
    echo '{"cliApiToken":"from-settings"}' > "$FIX/data/settings.json"
}

provenance() {
    printf 'version=0.2.79\ntag=v0.2.79\ncommit=%s\ntag_object=\nsource=ci\nexecutable=berry-bot\nexecutable_sha256=%s\n' "$COMMIT" "$1" > "$FIX/stage/PROVENANCE.txt"
}

# What the swapped hub will answer: build.commit, build.source, whether its page was published.
health_new() {
    printf '{"status":"ok","version":"v0.2.79","apiVersion":1,"build":{"commit":"%s","source":"%s","builtAt":"2026-12-25T00:00:00.000Z"},"webBuild":{"id":"v0.2.79","dir":"/var/www/berry-web-published/v0.2.79","published":%s,"files":120}}\n' \
        "$1" "$2" "$3" > "$FIX/health.new"
}

# Attached, as the nohup'd run is: every scenario looks at the run's own output.
run() { BERRY_DEPLOY_ATTACHED=1 bash "$SCRIPT" --version 0.2.79 --stage-dir "$FIX/stage" --public-url "$PUBLIC" "$@" > "$FIX/out" 2>&1; }
# From outside: what a person (or stage-release.sh's last two lines) types.
run_detached() { env -u BERRY_DEPLOY_ATTACHED bash "$SCRIPT" --version 0.2.79 --stage-dir "$FIX/stage" --public-url "$PUBLIC" "$@" > "$FIX/out" 2>&1; }
calls() { cut -d' ' -f1 "$FIX/calls" | tr '\n' ' '; }
called() { grep -q "^$1 " "$FIX/calls"; }
line_of() { grep -n "^$1 " "$FIX/calls" | head -1 | cut -d: -f1; }
order() { [ "$(line_of "$1")" -lt "$(line_of "$2")" ]; }
untouched() { [ ! -e "$FIX/dropins/60-web-publish.conf" ] && [ ! -e "$FIX/deploy/CURRENT" ] && [ ! -e "$FIX/deploy/.deploy-release.lock.d" ]; }
changed_nothing() { [ ! -s "$FIX/calls" ] && [ ! -e "$FIX/dropins/60-web-publish.conf" ] && [ ! -e "$FIX/deploy/CURRENT" ]; }
tail2() { tail -2 "$FIX/out" | tr '\n' ' '; }

# ---------------------------------------------------------------- the release goes in, in order
printf 'a release goes in whole, in order\n'
setup
run; code=$?
yes '[ "$code" = 0 ]' "exit 0 (got $code): $(tail2)"
yes '[ "$(calls)" = "verify-candidate swap-hub swap-web acceptance prune-hub " ]' "every step ran once, in order (got: $(calls))"
yes 'order verify-candidate swap-hub' "the candidate boots before anything is swapped"
yes 'order swap-hub swap-web' "the hub before nginx"
yes 'order swap-web acceptance' "nginx before acceptance"
yes 'called "swap-hub --tag v0.2.79 --expect-app-version 0.2.79 --asset $FIX/stage/berry-bot --sha256"' "swap-hub gets the tag, the version and the staged executable"
yes 'grep -q "^swap-web --adopt-core --publish-dir $FIX/publish --hub-url $HUB --public-url $PUBLIC$" "$FIX/calls"' "nginx adopts the page the hub published, checked through the public URL"
yes 'grep -q "^acceptance --url $PUBLIC --expect-version v0.2.79 --token-stdin stdin_bytes=14$" "$FIX/calls"' "acceptance runs through the public URL, its token from settings.json on stdin"
yes 'called "prune-hub" && ! called "prune-hub --apply"' "what the host piled up is listed, not removed"
yes 'grep -qx "Environment=BERRY_WEB_PUBLISH_DIR=$FIX/publish" "$FIX/dropins/60-web-publish.conf"' "the service is told where to publish its page"
yes 'grep -qx "version=0.2.79" "$FIX/deploy/CURRENT" && grep -qx "commit=$COMMIT" "$FIX/deploy/CURRENT" && grep -qx "acceptance=passed" "$FIX/deploy/CURRENT" && grep -qx "publish_dir=$FIX/publish" "$FIX/deploy/CURRENT"' "CURRENT names the release"
yes '[ ! -e "$FIX/deploy/.deploy-release.lock.d" ]' "the lock is released"
yes 'grep -q "is live: hub ci $COMMIT" "$FIX/out"' "the last line says what is live"

printf '\na run that stopped after the swap is continued, and a finished one is left alone\n'
# "Already live" used to end the run with nothing done. The first real run (2026-12-25) stopped at nginx, after the
# swap; a second one would have answered "already live" and left a new Core behind the old include.
setup; cp "$FIX/health.new" "$FIX/health"
run; code=$?
yes '[ "$code" = 0 ] && [ "$(calls)" = "swap-web acceptance prune-hub " ]' "same version, same commit and no record: the hub is not swapped again, and the rest is done (exit $code; got: $(calls))"
yes 'grep -q "continuing after the swap" "$FIX/out" && grep -qx "acceptance=passed" "$FIX/deploy/CURRENT"' "it says so, and the record is written"
before=$(wc -l < "$FIX/calls"); run; code=$?
yes '[ "$code" = 0 ] && [ "$(wc -l < "$FIX/calls")" = "$before" ] && grep -q "nothing to do" "$FIX/out"' "run again with the record saying it finished: exit $code, nothing done"
setup; cp "$FIX/health.new" "$FIX/health"; run --skip-acceptance; code=$?
yes '[ "$code" = 0 ] && [ "$(calls)" = "swap-web prune-hub " ] && grep -qx "acceptance=skipped" "$FIX/deploy/CURRENT"' "with --skip-acceptance the record says so (exit $code; got: $(calls))"
before=$(wc -l < "$FIX/calls"); run; code=$?
yes '[ "$code" = 0 ] && [ "$(wc -l < "$FIX/calls")" = "$before" ]' "and that record counts as finished"
setup; cp "$FIX/health.new" "$FIX/health"; run --force; code=$?
yes '[ "$code" = 0 ] && called verify-candidate && called swap-hub' "--force swaps it again (exit $code; got: $(calls))"
setup; health_new "$OTHER" ci true; cp "$FIX/health.new" "$FIX/health"; health_new "$COMMIT" ci true
run; code=$?
yes '[ "$code" = 0 ] && called "swap-hub"' "same version, another commit live: deployed again (exit $code): $(tail2)"

printf '\nrefused before anything changed — exit 2, nothing touched\n'
setup; rm "$FIX/stage/PROVENANCE.txt"
run; code=$?
yes '[ "$code" = 2 ] && changed_nothing && grep -q "PROVENANCE.txt is missing" "$FIX/out"' "no PROVENANCE.txt (exit $code)"
setup; echo x >> "$FIX/stage/berry-bot"
run; code=$?
yes '[ "$code" = 2 ] && changed_nothing && grep -q "not the file the SHA-256" "$FIX/out"' "the executable is not what the SHA-256 was given for (exit $code)"
setup; sed -i.bak 's/^source=ci$/source=local/' "$FIX/stage/PROVENANCE.txt"; rm -f "$FIX/stage/PROVENANCE.txt.bak"
run; code=$?
yes '[ "$code" = 2 ] && changed_nothing && grep -q "built on a workstation" "$FIX/out"' "a workstation build is refused (exit $code)"
setup; sed -i.bak 's/^source=ci$/source=local/' "$FIX/stage/PROVENANCE.txt"; rm -f "$FIX/stage/PROVENANCE.txt.bak"; health_new "$COMMIT" local true
run --allow-local-build; code=$?
yes '[ "$code" = 0 ] && called "swap-hub"' "…and goes in when --allow-local-build is said, /health saying local (exit $code): $(tail2)"
setup; FAKE_FREE_MB=900 run; code=$?
yes '[ "$code" = 2 ] && changed_nothing && grep -q "only 900 MB free" "$FIX/out"' "a disk without room (exit $code)"
setup; printf '#!/bin/sh\necho "berry-bot version: 0.2.77 (api v1)"\n' > "$FIX/stage/berry-bot"; chmod +x "$FIX/stage/berry-bot"
provenance "$(sha_of "$FIX/stage/berry-bot")"
run; code=$?
yes '[ "$code" = 2 ] && changed_nothing && grep -q "reports .berry-bot version: 0.2.77 (api v1)., not 0.2.79" "$FIX/out"' "an executable of another version than its PROVENANCE says (exit $code)"
setup
bash "$SCRIPT" --version 0.2 --stage-dir "$FIX/stage" --public-url "$PUBLIC" > "$FIX/out" 2>&1; code=$?
yes '[ "$code" = 2 ] && changed_nothing' "--version 0.2 is no version (exit $code)"
setup; mkdir -p "$FIX/nowhere"
BERRY_DEPLOY_SCRIPTS="$FIX/nowhere" run; code=$?
yes '[ "$code" = 2 ] && changed_nothing && grep -q "swap-hub.sh is missing" "$FIX/out"' "without the scripts a release is made of (exit $code)"

printf '\na step that fails stops the release there — exit 3\n'
setup; FAKE_VERIFY_RC=1 run; code=$?
yes '[ "$code" = 3 ] && called "verify-candidate" && ! called "swap-hub" && untouched' "the candidate did not boot: nothing swapped (exit $code)"
setup; FAKE_SWAP_HUB_RC=6 run; code=$?
yes '[ "$code" = 3 ] && ! called "swap-web" && grep -q "swap-hub.sh exited 6" "$FIX/out"' "swap-hub rolled back: nginx is not touched (exit $code)"
setup; health_new "$OTHER" ci true
run; code=$?
yes '[ "$code" = 3 ] && ! called "swap-web" && ! called "acceptance" && grep -q "build.commit" "$FIX/out"' "a build that is not the commit staged stops before nginx (exit $code)"
setup; health_new "$COMMIT" local true
run; code=$?
yes '[ "$code" = 3 ] && ! called "swap-web" && grep -q "the build is .local." "$FIX/out"' "a build /health calls local, staged as ci (exit $code)"
setup; health_new "$COMMIT" ci false
run; code=$?
yes '[ "$code" = 3 ] && ! called "swap-web" && ! called "acceptance" && grep -q "could not publish its page" "$FIX/out"' "a hub that published no page: nginx keeps the previous build (exit $code)"
setup; echo '{"status":"ok","version":"v0.2.79"}' > "$FIX/health.new"; sed -i.bak 's/^commit=.*/commit=/' "$FIX/stage/PROVENANCE.txt"; rm -f "$FIX/stage/PROVENANCE.txt.bak"
run; code=$?
yes '[ "$code" = 3 ] && ! called "swap-web" && grep -q "older than 0.2.79" "$FIX/out"' "a hub that does not say whether it published (exit $code)"
setup; FAKE_SWAP_WEB_RC=1 run; code=$?
yes '[ "$code" = 3 ] && called "swap-web" && ! called "acceptance" && ! called "prune-hub" && [ ! -e "$FIX/deploy/CURRENT" ]' "nginx does not serve the page: no acceptance, nothing named current (exit $code)"
setup; FAKE_ACCEPT_RC=1 run; code=$?
yes '[ "$code" = 3 ] && ! called "prune-hub" && grep -qx "acceptance=failed" "$FIX/deploy/CURRENT"' "acceptance failed: written down as failed, not a success (exit $code)"
setup; sed -i.bak "s/^tag_object=$/tag_object=$OTHER/" "$FIX/stage/PROVENANCE.txt"; rm -f "$FIX/stage/PROVENANCE.txt.bak"; health_new "$OTHER" ci true
run; code=$?
yes '[ "$code" = 0 ] && called "swap-web"' "a build named by its annotated tag's own object is the release (exit $code): $(tail2)"

printf '\nthe public entry takes writes again\n'
setup; FAKE_WRITE_CODE=503 run; code=$?
yes '[ "$code" = 3 ] && ! called "acceptance" && ! called "prune-hub" && grep -qx "acceptance=pending" "$FIX/deploy/CURRENT" && grep -q "write gate is on" "$FIX/out"' "a 503 on a write is the write gate left on: stopped before acceptance, CURRENT saying so (exit $code)"
setup; FAKE_WRITE_CODE=403 run; code=$?
yes '[ "$code" = 0 ] && grep -q "answers an unauthenticated write with 403" "$FIX/out"' "another answer is reported, not failed on (exit $code)"

printf '\nwhat a run is asked to do\n'
setup; run_detached; code=$?
yes '[ "$code" = 0 ] && grep -q "running under nohup (pid " "$FIX/out" && [ -f "$FIX/deploy/deploy-release-0.2.79.log" ] && grep -q "^\[deploy-release\] swapping the hub" "$FIX/deploy/deploy-release-0.2.79.log"' "a real run goes on under nohup, its output in a log (exit $code)"
yes '[ "$(grep -c "^\[deploy-release\] v0.2.79 is live" "$FIX/deploy/deploy-release-0.2.79.log")" = 1 ]' "the log holds the whole run, once"
# The wrapper used to fall through after `wait` and run the flow a second time itself; it landed in "nothing to do"
# by luck (2026-12-25). Its own output is one line and the log — nothing of a run.
yes '! grep -q "nothing to do\|pre-flight" "$FIX/out"' "and the one who started it did not go through the flow again itself"
setup; run_detached --dry-run; code=$?
yes '[ "$code" = 0 ] && ! grep -q "running under nohup" "$FIX/out" && [ ! -e "$FIX/deploy/deploy-release-0.2.79.log" ]' "a dry run stays attached (exit $code)"
setup; run --prune; code=$?
yes '[ "$code" = 0 ] && grep -q "^prune-hub --apply$" "$FIX/calls"' "--prune removes past the keep count (exit $code)"
setup; run --skip-acceptance; code=$?
yes '[ "$code" = 0 ] && ! called "acceptance" && grep -qx "acceptance=skipped" "$FIX/deploy/CURRENT"' "--skip-acceptance: not run, written down as skipped (exit $code)"
setup; run --require-idle; code=$?
yes '[ "$code" = 0 ] && grep -q "^swap-hub .*--require-idle$" "$FIX/calls"' "--require-idle reaches swap-hub.sh (exit $code)"
setup
run; code=$?
yes '[ "$code" = 0 ] && grep -q "^acceptance .*stdin_bytes=14$" "$FIX/calls"' "with nothing in the unit's environment, the token comes from settings.json, on stdin (exit $code)"
setup; echo 'BERRY_PUBLIC_URL=https://x.test CLI_API_TOKEN=from-the-unit' > "$FIX/unit.env"
run; code=$?
yes '[ "$code" = 0 ] && grep -q "^acceptance .*stdin_bytes=14$" "$FIX/calls"' "the unit's own CLI_API_TOKEN comes first (exit $code)"
setup; rm "$FIX/data/settings.json"
run; code=$?
yes '[ "$code" = 0 ] && ! grep -q "^acceptance .*--token-stdin" "$FIX/calls" && grep -q "no CLI token" "$FIX/out"' "with no token anywhere, acceptance runs and says its /api steps are skipped (exit $code)"

printf '\n--dry-run: everything that touches nothing, and nothing touched\n'
setup; run --dry-run; code=$?
yes '[ "$code" = 0 ]' "exit 0 (got $code): $(tail2)"
yes '[ "$(calls)" = "verify-candidate swap-hub prune-hub " ] && grep -q "^swap-hub --dry-run " "$FIX/calls"' "the candidate booted, swap-hub's own dry run ran, the pile is listed — nothing else (got: $(calls))"
yes 'untouched' "no drop-in, no CURRENT, no lock"
yes 'grep -q "dry run — nothing will be changed" "$FIX/out" && grep -q "swap-web.sh --adopt-core" "$FIX/out"' "it prints the plan"

printf '\none release at a time\n'
# The lock's age is asked of `find -mmin`, the same on BSD and GNU. The first version read it with `stat -f %m` and a
# fallback: on ubuntu (CI, 2026-12-25) GNU's `-f` is file-system mode, and both of these scenarios failed there while
# they passed on the Mac they were written on.
setup; mkdir -p "$FIX/deploy/.deploy-release.lock.d"
run; code=$?
yes '[ "$code" = 2 ] && changed_nothing && grep -q "another deploy-release is running" "$FIX/out"' "a lock held now refuses the run (exit $code)"
setup; mkdir -p "$FIX/deploy/.deploy-release.lock.d"
touch -t "$(python3 -c 'import time; print(time.strftime("%Y%m%d%H%M.%S", time.localtime(time.time() - 1800)))')" "$FIX/deploy/.deploy-release.lock.d"
run; code=$?
yes '[ "$code" = 2 ] && changed_nothing && grep -q "another deploy-release is running" "$FIX/out"' "a lock left behind half an hour ago is not dropped yet (exit $code)"
setup; mkdir -p "$FIX/deploy/.deploy-release.lock.d"; touch -t 202612240000 "$FIX/deploy/.deploy-release.lock.d"
run; code=$?
yes '[ "$code" = 0 ] && grep -q "lock left behind" "$FIX/out"' "a lock left behind hours ago is dropped (exit $code): $(tail2)"

printf '\nfrom outside: the exit code is that of the run\n'
setup; FAKE_ACCEPT_RC=1 run_detached; code=$?
yes '[ "$code" = 3 ] && grep -q "^\[deploy-release\] acceptance exited 1" "$FIX/deploy/deploy-release-0.2.79.log"' "a run that fails under nohup fails for the one who asked (exit $code)"
setup; FAKE_VERIFY_RC=1 run_detached; code=$?
yes '[ "$code" = 3 ] && [ ! -e "$FIX/deploy/CURRENT" ] && grep -q "did not boot cleanly" "$FIX/deploy/deploy-release-0.2.79.log"' "and one refused before anything changed changes nothing (exit $code)"

rm -rf "$FIX"
printf '\n%s\n' "$( [ "$failures" -eq 0 ] && echo 'deploy-release.test.sh: every scenario held' || echo "deploy-release.test.sh: $failures FAILED" )"
[ "$failures" -eq 0 ]
