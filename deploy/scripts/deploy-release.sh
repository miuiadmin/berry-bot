#!/usr/bin/env bash
#
# deploy-release.sh — one release, one command, on the hub host.
#
# Every failure of the night of 2026-12-25 was a step done by hand, or not at all: the hub swapped and the web half
# hours later; the web half's own check asking the Core instead of nginx; a binary on the production hub that was
# built on a workstation and called by the release's tag; a disk that had filled with a year of staged binaries and
# backups. This is the one order a release goes in, under one lock, with each step's check before the next:
#
#   1. pre-flight — the stage directory holds a release's binary and its PROVENANCE.txt (which commit CI built, the
#      SHA-256 of what was downloaded), or --asset/--sha256/--source say it by hand; the disk has room; a hub that
#      already runs this release is not swapped again — the run continues where the last one stopped;
#   2. the candidate boots twice in isolation, against nothing of this host's (verify-candidate.py);
#   3. the page's directory is enabled for the service (BERRY_WEB_PUBLISH_DIR), then the hub swaps — swap-hub.sh,
#      with its own lock, backups and rollback;
#   4. /health says the build is the one staged, built by CI unless --allow-local-build, and that its page was
#      published — read before nginx is touched, so a wrong build stops here;
#   5. nginx follows the page (swap-web.sh --adopt-core), every file of it asked for through the public URL;
#   6. acceptance through the public URL (acceptance-restart.sh), unless --skip-acceptance; /root/deploy/CURRENT
#      names the release;
#   7. what the host has piled up is listed — removed only with --prune (prune-hub.sh).
#
# A hub older than 0.2.79 publishes no page; deploy one of those with swap-hub.sh and swap-web.sh --tag --dist.
#
# Usage (after stage-release.sh has put the release on the host, or the files are in place by hand):
#   bash /root/deploy/deploy-release.sh --version 0.2.79 [--stage-dir /root/berry-stage-v0.2.79] [--dry-run]
#        [--allow-local-build] [--require-idle] [--prune] [--skip-acceptance] [--min-free-mb 1500] [--force]
#        [--public-url https://berry.ucyy.cn]
#   --dry-run does everything that touches nothing (pre-flight, the isolated boot, swap-hub.sh's own dry run, the
#   prune listing) and prints the plan.
#   A real run always goes on under nohup, its output in /root/deploy/deploy-release-<version>.log, and the command
#   follows that log until the run ends: a dropped ssh connection stops nothing.
#
# Exit: 0 deployed (or continued to its end, or already finished, or dry run done) · 2 refused before anything changed · 3 a step failed — read
# the lines above and the receipt of the step that did (swap-hub.sh rolls itself back; swap-web.sh rolls its
# include back).
#
set -euo pipefail

VERSION=""
STAGE_DIR=""
PUBLIC_URL="${BERRY_PUBLIC_URL:-https://berry.ucyy.cn}"
ALLOW_LOCAL=0
DRY_RUN=0
REQUIRE_IDLE=0
PRUNE=0
ACCEPTANCE=1
FORCE=0
MIN_FREE_MB=1500
ASSET=""
SHA256=""
SOURCE=""
COMMIT=""
TAG_OBJECT=""
# Where things are; overridable for the self-test only.
SCRIPTS="${BERRY_DEPLOY_SCRIPTS:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"
SERVICE="${BERRY_DEPLOY_SERVICE:-berry-hub}"
DEPLOY_DIR="${BERRY_DEPLOY_DIR:-/root/deploy}"
BIN="${BERRY_DEPLOY_BIN:-/usr/local/bin/berry-bot}"
DATA_DIR="${BERRY_HOME:-/root/.berry-bot}"
DROPIN_DIR="${BERRY_DEPLOY_DROPIN_DIR:-/etc/systemd/system/${SERVICE}.service.d}"
PUBLISH_DIR="${BERRY_WEB_PUBLISH_DIR:-/var/www/berry-web-published}"
HEALTH_URL="${BERRY_DEPLOY_HEALTH_URL:-http://127.0.0.1:3006/health}"
TOKEN_JSON="${BERRY_DEPLOY_TOKEN_JSON:-$DATA_DIR/settings.json}"

usage() { sed -n '3,37p' "$0" | sed 's/^# \{0,1\}//'; exit "${1:-1}"; }
ARGS=("$@")
while [ $# -gt 0 ]; do
    case "$1" in
        --version) VERSION="${2:-}"; shift 2 ;;
        --stage-dir) STAGE_DIR="${2:-}"; shift 2 ;;
        --public-url) PUBLIC_URL="${2:-}"; shift 2 ;;
        --asset) ASSET="${2:-}"; shift 2 ;;
        --sha256) SHA256="${2:-}"; shift 2 ;;
        --source) SOURCE="${2:-}"; shift 2 ;;
        --allow-local-build) ALLOW_LOCAL=1; shift ;;
        --require-idle) REQUIRE_IDLE=1; shift ;;
        --prune) PRUNE=1; shift ;;
        --skip-acceptance) ACCEPTANCE=0; shift ;;
        --min-free-mb) MIN_FREE_MB="${2:-}"; shift 2 ;;
        --force) FORCE=1; shift ;;
        --dry-run) DRY_RUN=1; shift ;;
        -h|--help) usage 0 ;;
        *) echo "deploy-release: unknown argument $1" >&2; usage ;;
    esac
done

say() { printf '[deploy-release] %s\n' "$*"; }
refuse() { printf '[deploy-release] %s\n' "$*" >&2; exit 2; }
failed() { printf '[deploy-release] %s\n' "$*" >&2; exit 3; }
sha256_of() {
    if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
    else shasum -a 256 "$1" | cut -d' ' -f1; fi
}
# The value at a dotted path of /health, as text: a string bare, true/false/null as JSON writes them. `null` is
# also what a Core that does not answer looks like.
health_field() {
    curl -fsS -m 10 "$HEALTH_URL" 2>/dev/null | python3 -c '
import json, sys
data = json.load(sys.stdin)
for key in sys.argv[1].split("."):
    data = data.get(key) if isinstance(data, dict) else None
print(data if isinstance(data, str) else json.dumps(data))
' "$1" 2>/dev/null || printf 'null'
}
# The token acceptance asks /api with is the one the Core itself runs with: CLI_API_TOKEN from the unit's
# environment when a drop-in sets it, else the one in its settings.json — the Core reads them in that order, and a
# token from the other source answers 401. It is handed to acceptance-restart.sh on stdin: in no argv, no log.
acceptance_token() {
    local from_env
    from_env="$(systemctl show -p Environment --value "$SERVICE" 2>/dev/null | tr ' ' '\n' | grep '^CLI_API_TOKEN=' \
        | cut -d= -f2- | tr -d '"' || true)"
    if [ -n "$from_env" ]; then printf '%s\n' "$from_env"; return 0; fi
    python3 - "$TOKEN_JSON" <<'PY' 2>/dev/null
import json, sys
token = json.load(open(sys.argv[1], encoding='utf-8')).get('cliApiToken')
if not isinstance(token, str) or not token:
    sys.exit(1)
print(token)
PY
}

[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || refuse "--version X.Y.Z is required"
[[ "$PUBLIC_URL" =~ ^https?:// ]] || refuse "--public-url must be a URL"
[[ "$MIN_FREE_MB" =~ ^[1-9][0-9]*$ ]] || refuse "--min-free-mb takes a number"
[ -z "$SOURCE" ] || [ "$SOURCE" = ci ] || [ "$SOURCE" = local ] || refuse "--source is ci or local"
STAGE_DIR="${STAGE_DIR:-/root/berry-stage-v$VERSION}"
TAG="v$VERSION"
HUB_URL="$(dirname "$HEALTH_URL")"

# Over ssh a dropped connection is a HUP. In the middle of a swap that meant a rollback the swap did not choose
# (swap-hub.sh treats HUP as "stop and roll back") and a log nobody could read, so it used to be run under nohup
# by hand (2026-12-25). A real run — from a terminal or from `ssh host bash …`, which has no terminal to see —
# starts itself again under nohup, its output in $DEPLOY_DIR/deploy-release-<version>.log, and follows that log
# until the run ends: the run outlives the connection, and the exit code is the run's.
if [ "$DRY_RUN" -eq 0 ] && [ -z "${BERRY_DEPLOY_ATTACHED:-}" ]; then
    LOG="$DEPLOY_DIR/deploy-release-$VERSION.log"
    mkdir -p "$DEPLOY_DIR"
    BERRY_DEPLOY_ATTACHED=1 nohup bash "$0" "${ARGS[@]}" >"$LOG" 2>&1 </dev/null &
    pid=$!
    say "running under nohup (pid $pid): a dropped connection stops nothing. Log: $LOG"
    tail -f --pid="$pid" "$LOG"
    # The run's exit code is this process's. Without the exit the wrapper went on to run the whole flow a second
    # time itself (2026-12-25: twice it fell into "already live" by luck — a failing child made `set -e` end the
    # wrapper, and a successful one left it running).
    code=0
    wait "$pid" || code=$?
    exit "$code"
fi

# ---------------------------------------------------------------- 1. pre-flight
for script in swap-hub.sh swap-web.sh verify-candidate.py acceptance-restart.sh prune-hub.sh; do
    [ -f "$SCRIPTS/$script" ] || refuse "$SCRIPTS/$script is missing — put the deploy scripts of this release next to this one"
done
if [ -z "$ASSET" ]; then
    [ -f "$STAGE_DIR/PROVENANCE.txt" ] || refuse "$STAGE_DIR/PROVENANCE.txt is missing: stage the release (deploy/scripts/stage-release.sh), or pass --asset, --sha256 and --source"
    prov() { grep -E "^$1=" "$STAGE_DIR/PROVENANCE.txt" | head -1 | cut -d= -f2-; }
    ASSET="$(prov executable)"
    SHA256="$(prov executable_sha256)"
    COMMIT="$(prov commit)"
    TAG_OBJECT="$(prov tag_object)"
    SOURCE="$(prov source)"
    # A path inside the stage directory, nothing above it.
    [[ "$ASSET" =~ ^[A-Za-z0-9._/-]+$ ]] && [[ "$ASSET" != /* ]] && [[ "$ASSET" != *..* ]] || refuse "PROVENANCE.txt names no executable inside $STAGE_DIR"
    ASSET="$STAGE_DIR/$ASSET"
    [ -n "$TAG_OBJECT" ] || TAG_OBJECT=""
fi
[ -n "$SHA256" ] && [[ "$SHA256" =~ ^[0-9a-f]{64}$ ]] || refuse "the executable's SHA-256 is missing or malformed"
[ -n "$SOURCE" ] || refuse "who built this executable is unknown: --source ci or local (or a PROVENANCE.txt that says)"
for sha in "$COMMIT" "$TAG_OBJECT"; do
    [ -z "$sha" ] || [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || refuse "PROVENANCE.txt names a commit that is not a 40-hex SHA: $sha"
done
[ -f "$ASSET" ] || refuse "$ASSET is missing"
[ -x "$ASSET" ] || chmod +x "$ASSET" 2>/dev/null || refuse "$ASSET is not executable"
[ "$SOURCE" = ci ] || [ "$ALLOW_LOCAL" -eq 1 ] || refuse "$ASSET was built on a workstation, not by CI. To deploy it anyway, say --allow-local-build."
[ "$(sha256_of "$ASSET")" = "$SHA256" ] || refuse "$ASSET is not the file the SHA-256 was given for"
reported="$("$ASSET" --version 2>/dev/null || true)"
case "$reported" in *"version: $VERSION "*) ;; *) refuse "$ASSET reports '$reported', not $VERSION" ;; esac

free_mb="$(df -Pm "$(dirname "$DEPLOY_DIR")" | awk 'NR==2 {print $4}')"
[ -n "$free_mb" ] && [ "$free_mb" -ge "$MIN_FREE_MB" ] || refuse "only ${free_mb:-?} MB free on $(dirname "$DEPLOY_DIR"); a release needs $MIN_FREE_MB"
say "pre-flight: $(basename "$ASSET") is $VERSION, built by $SOURCE${COMMIT:+ at ${COMMIT:0:12}}, $free_mb MB free"

# Already live? The same version and commit is not swapped again (2026-12-25: a second session swapped what was
# installed). But "live" is only the hub: a run can stop after the swap — at nginx, at the write gate, at acceptance —
# and the first real run did (2026-12-25, at nginx). A second run then answered "already live" and left the page
# broken. So when the hub is this release and its record does not say the run finished, this run continues after the
# swap. --force swaps again.
SWAP=1
live_version="$(health_field version)"
live_commit="$(health_field build.commit)"
if [ "$FORCE" -eq 0 ] && [ "$live_version" = "$TAG" ] \
    && { [ -z "$COMMIT" ] || [ "$live_commit" = "$COMMIT" ] || { [ -n "$TAG_OBJECT" ] && [ "$live_commit" = "$TAG_OBJECT" ]; }; }; then
    SWAP=0
    if [ -f "$DEPLOY_DIR/CURRENT" ] && grep -qx "version=$VERSION" "$DEPLOY_DIR/CURRENT" && grep -qx "commit=$COMMIT" "$DEPLOY_DIR/CURRENT" \
        && { grep -qx "acceptance=passed" "$DEPLOY_DIR/CURRENT" || grep -qx "acceptance=skipped" "$DEPLOY_DIR/CURRENT"; }; then
        say "$TAG${COMMIT:+ ($COMMIT)} is live and its record says the run finished; nothing to do (--force to deploy it again)"
        exit 0
    fi
    say "$TAG${COMMIT:+ ($COMMIT)} is already live, put there by a run that stopped before the end: continuing after the swap (--force to swap it again)"
else
    say "live now: ${live_version}"
fi
[ -z "$COMMIT" ] || say "the release will be held to: version $TAG, build.commit $COMMIT, build.source $SOURCE, webBuild.published"

plan=("write $DROPIN_DIR/60-web-publish.conf (BERRY_WEB_PUBLISH_DIR=$PUBLISH_DIR)")
if [ "$SWAP" -eq 1 ]; then
    plan+=("verify-candidate.py: boot $VERSION twice in isolation" "swap-hub.sh --tag $TAG --asset $ASSET --sha256 $SHA256")
else
    plan+=("the hub is already $TAG: not booted again, not swapped again")
fi
plan+=(
    "/health: version, build.commit, build.source, webBuild.published"
    "swap-web.sh --adopt-core --public-url $PUBLIC_URL — every file of the page through nginx"
    "acceptance-restart.sh --url $PUBLIC_URL --expect-version $TAG"
    "prune-hub.sh$( [ "$PRUNE" -eq 1 ] && printf ' --apply' || true )"
    "write $DEPLOY_DIR/CURRENT"
)
[ "$ACCEPTANCE" -eq 1 ] || plan[$([ "$SWAP" -eq 1 ] && echo 5 || echo 4)]="acceptance skipped (--skip-acceptance)"

# ---------------------------------------------------------------- dry run: everything that touches nothing
if [ "$DRY_RUN" -eq 1 ]; then
    say "dry run — nothing will be changed. The plan:"
    printf '  %s\n' "${plan[@]}"
    if [ "$SWAP" -eq 1 ]; then
        python3 "$SCRIPTS/verify-candidate.py" "$ASSET" "$VERSION" "$SHA256" || failed "the candidate did not boot cleanly"
        bash "$SCRIPTS/swap-hub.sh" --dry-run --tag "$TAG" --asset "$ASSET" --sha256 "$SHA256" --bin "$BIN" --data-dir "$DATA_DIR" \
            --health-url "$HEALTH_URL" --stage-dir "$STAGE_DIR" || failed "swap-hub.sh --dry-run did not get through its checks"
    fi
    bash "$SCRIPTS/prune-hub.sh" || true
    exit 0
fi

# ---------------------------------------------------------------- one release at a time
# `mkdir` is atomic everywhere this runs (no flock: the self-test runs on a Mac). A lock left by a run that was
# killed stops being one after an hour. Its age is asked of `find`, which says the same thing on BSD and GNU: the
# first version read it with `stat -f %m` and fell back to `stat -c %Y` — on GNU, `-f` is file-system mode, so the
# call printed a file-system summary and returned 1, and the summary went into the arithmetic (ubuntu, 2026-12-25).
LOCK_DIR="$DEPLOY_DIR/.deploy-release.lock.d"
mkdir -p "$DEPLOY_DIR"
if ! mkdir "$LOCK_DIR" 2>/dev/null; then
    [ -n "$(find "$LOCK_DIR" -maxdepth 0 -mmin +60 2>/dev/null)" ] || refuse "another deploy-release is running ($LOCK_DIR)"
    say "dropping a lock left behind more than an hour ago"
    rm -rf "$LOCK_DIR"
    mkdir "$LOCK_DIR" 2>/dev/null || refuse "another deploy-release is running ($LOCK_DIR)"
fi
trap 'rm -rf "$LOCK_DIR"' EXIT

# ---------------------------------------------------------------- 2. the candidate, in isolation
if [ "$SWAP" -eq 1 ]; then
    say "booting the candidate twice in isolation"
    python3 "$SCRIPTS/verify-candidate.py" "$ASSET" "$VERSION" "$SHA256" || failed "the candidate did not boot cleanly; nothing was changed"
fi

# ---------------------------------------------------------------- 3. the page's directory, then the swap
install -d -m 755 "$PUBLISH_DIR"
install -d "$DROPIN_DIR"
dropin="$DROPIN_DIR/60-web-publish.conf"
# shellcheck disable=SC2016
want=$(printf '[Service]\n# The Core writes the page it embeds here at startup and turns `current` to it; nginx serves that\n# (deploy/scripts/swap-web.sh --adopt-core). Written by deploy/scripts/deploy-release.sh.\nEnvironment=BERRY_WEB_PUBLISH_DIR=%s' "$PUBLISH_DIR")
if [ ! -f "$dropin" ] || [ "$(cat "$dropin")" != "$want" ]; then
    [ ! -f "$dropin" ] || cp -a "$dropin" "$dropin.bak-$(date +%Y%m%d-%H%M%S)"
    printf '%s\n' "$want" >"$dropin"
    say "wrote $dropin (the running Core reads it when the service restarts; swap-hub.sh reloads systemd itself)"
fi

if [ "$SWAP" -eq 1 ]; then
swap_args=(--tag "$TAG" --expect-app-version "$VERSION" --asset "$ASSET" --sha256 "$SHA256" --bin "$BIN"
    --data-dir "$DATA_DIR" --health-url "$HEALTH_URL" --stage-dir "$STAGE_DIR")
[ "$REQUIRE_IDLE" -eq 1 ] && swap_args+=(--require-idle)
say "swapping the hub: swap-hub.sh ${swap_args[*]}"
code=0
bash "$SCRIPTS/swap-hub.sh" "${swap_args[@]}" || code=$?
[ "$code" -eq 0 ] || failed "swap-hub.sh exited $code: $TAG is not installed (6 = it rolled back to the previous build and verified it; 8 = recovery is not verified — read $STAGE_DIR/RECEIPT.txt before touching anything)"
fi

# ---------------------------------------------------------------- 4. /health — read before nginx is touched
live_version="$(health_field version)"
[ "$live_version" = "$TAG" ] || failed "the hub is up but /health reports version '$live_version', not $TAG"
live_source="$(health_field build.source)"
[ "$live_source" = "$SOURCE" ] || [ "$live_source" = null ] || failed "/health says the build is '$live_source'; the release was staged as $SOURCE"
[ "$live_source" != local ] || [ "$ALLOW_LOCAL" -eq 1 ] || failed "/health says a workstation build is live"
if [ -n "$COMMIT" ]; then
    live_commit="$(health_field build.commit)"
    # An annotated tag: the workflow runs on the tag's own object as often as on the commit it names.
    { [ "$live_commit" = "$COMMIT" ] || { [ -n "$TAG_OBJECT" ] && [ "$live_commit" = "$TAG_OBJECT" ]; }; } \
        || failed "/health reports build.commit '$live_commit'; the release was built at $COMMIT"
fi
[ "$(health_field webBuild)" != null ] \
    || failed "this hub does not say whether it published its page (/health has no webBuild): it is older than 0.2.79. Deploy it with swap-hub.sh and swap-web.sh --tag --dist, as before this script"
[ "$(health_field webBuild.published)" = true ] \
    || failed "the hub could not publish its page ($(health_field webBuild.error)). nginx still answers /assets/ from the previous build, so the page is broken until this is fixed: free or create $PUBLISH_DIR, restart the service, run swap-web.sh --adopt-core — or roll back with the line in $STAGE_DIR/RECEIPT.txt"
say "/health: $TAG, built by $live_source at $(health_field build.commit), page $(health_field webBuild.id) published"

# ---------------------------------------------------------------- 5. nginx follows the page
say "nginx follows the page: swap-web.sh --adopt-core"
code=0
bash "$SCRIPTS/swap-web.sh" --adopt-core --publish-dir "$PUBLISH_DIR" --hub-url "$HUB_URL" --public-url "$PUBLIC_URL" || code=$?
[ "$code" -eq 0 ] || failed "swap-web.sh exited $code: nginx does not serve the page whole. The hub is $TAG, and its include is left on the page the Core published — the previous one served none of its files, so there is nothing to roll back to. swap-web.sh names the files nginx did not answer: fix what stops it, then run this again; the run continues after the swap (--check asks without changing anything)"

write_current() {
    cat >"$DEPLOY_DIR/CURRENT" <<EOF
version=$VERSION
tag=$TAG
commit=$COMMIT
source=$SOURCE
executable_sha256=$SHA256
stage_dir=$STAGE_DIR
publish_dir=$PUBLISH_DIR
acceptance=$1
deployed_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
EOF
}
write_current pending

# The public entry takes writes again. After a hub upgrade clients could read but every write answered 503
# (2026-12-25): the upgrade's nginx write gate had been left on, and nothing in the acceptance noticed.
write_code="$(curl -sS -m 10 -o /dev/null -w '%{http_code}' -X POST "$PUBLIC_URL/api/sessions/x" 2>/dev/null || true)"
[ "$write_code" != 503 ] || failed "the public entry answers writes with 503: the write gate is on. Look for /run/berry-write-gate (and the line in the nginx include), remove it and reload nginx — then run the acceptance by hand"
say "the public entry answers an unauthenticated write with $write_code (401 is what it should be; 503 would be the write gate)"

# ---------------------------------------------------------------- 6. acceptance
if [ "$ACCEPTANCE" -eq 1 ]; then
    say "acceptance through $PUBLIC_URL"
    acceptance_args=(--url "$PUBLIC_URL" --expect-version "$TAG")
    code=0
    if token="$(acceptance_token)"; then
        printf '%s\n' "$token" | bash "$SCRIPTS/acceptance-restart.sh" "${acceptance_args[@]}" --token-stdin || code=$?
    else
        say "no CLI token in the unit's environment or in $TOKEN_JSON: the /api steps of the acceptance are skipped"
        bash "$SCRIPTS/acceptance-restart.sh" "${acceptance_args[@]}" || code=$?
    fi
    [ "$code" -eq 0 ] || { write_current failed; failed "acceptance exited $code — $TAG is live; read the FAIL lines above"; }
fi
write_current "$( [ "$ACCEPTANCE" -eq 1 ] && printf passed || printf skipped )"

# ---------------------------------------------------------------- 7. what the host has piled up
say "what the host has piled up$( [ "$PRUNE" -eq 1 ] && printf ' — removing it past the keep count' || true )"
code=0
if [ "$PRUNE" -eq 1 ]; then bash "$SCRIPTS/prune-hub.sh" --apply || code=$?; else bash "$SCRIPTS/prune-hub.sh" || code=$?; fi
[ "$code" -eq 0 ] || say "prune-hub.sh exited $code; nothing else depends on it"
say "$TAG is live: hub $live_source${COMMIT:+ $COMMIT}, page $(health_field webBuild.id) served by nginx, acceptance $( [ "$ACCEPTANCE" -eq 1 ] && printf passed || printf skipped ). $DEPLOY_DIR/CURRENT names it."
