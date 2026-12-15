#!/usr/bin/env bash
#
# swap-hub.sh — put a new berry-bot hub build in place, verifiably and reversibly.
#
# 2026-12-11: every hub deployment of v29.238 … v29.245 was a person typing
# download → sha → stop → mv → reset-failed → start from memory. The order
# varied with the person: moving the binary before stopping the service risks
# ETXTBSY and a half-written file, and forgetting `reset-failed` lets
# StartLimitRate turn the new build into a `failed` unit. Nothing was recorded,
# so "which build is live" and "what did the last swap do" were answered by
# comparing file hashes by hand (2026-12-11 audit, D1/D2/D3).
#
# What this script is:
#   - one fixed order, with a check after every step that can go wrong;
#   - a receipt: the tag, the hashes, the pid before and after, and the
#     backups it left, in `$STAGE_DIR/RECEIPT.txt`;
#   - a rollback that is taken automatically when the new build does not come
#     up on the version it was supposed to;
#   - one swap at a time, by lock.
#
# What it is not: a way to fetch a build from CI. Pass a local `--asset` (the
# file you already `scp`-ed, or let `--asset-url` fetch it), and it does the
# rest. See `deploy/scripts/README.md`.
#
# Usage:
#   sudo deploy/scripts/swap-hub.sh --tag v29.246-stack --expect-app-version 0.2.0 --asset /root/berry-stage-v29.246-stack/berry-bot \
#     --sha256 2d6002c5…
#
set -euo pipefail

# ---- the defaults a hub of ours is installed with -----------------------------
SERVICE="berry-hub"
BIN="/usr/local/bin/berry-bot"
DATA_DIR="${BERRY_HOME:-${HAPI_HOME:-/root/.berry-bot}}"
if [ -z "${BERRY_HOME:-}${HAPI_HOME:-}" ] && [ ! -e "$DATA_DIR" ] && [ -d /root/.hapi ]; then
    DATA_DIR=/root/.hapi
fi
HEALTH_URL="http://127.0.0.1:3006/health"
TAG=""
ASSET=""
ASSET_URL=""
SHA256=""
STAGE_DIR=""
EXPECT_VERSION=""
EXPECT_APP=""
PROC_ROOT="${SWAP_PROC_ROOT:-/proc}"
KEEP=6
DRY_RUN=0
SKIP_DB_BACKUP=0
REQUIRE_IDLE=0
STOP_TIMEOUT_S=${SWAP_STOP_TIMEOUT_S:-45}
HEALTH_TIMEOUT_S=${SWAP_HEALTH_TIMEOUT_S:-60}

# ---- exit codes (see README: they are the contract with the caller) ----------
readonly EX_OK=0
readonly EX_USAGE=2
readonly EX_ASSET=3
readonly EX_BACKUP=4
readonly EX_STOP=5
readonly EX_ROLLED_BACK=6
readonly EX_LOCKED=7
readonly EX_RECOVERY=8

log()  { printf '[swap-hub] %s\n' "$*" >&2; }
die()  { local code="$1"; shift; log "ERROR: $*"; exit "$code"; }

usage() {
    cat <<'USAGE'
swap-hub.sh — replace a running berry-bot hub with a build from a release asset.

  --tag TAG             Version label of the build, e.g. v29.246-stack. Written to
                        /health as `version` and to the receipt.
  --asset PATH          The staged binary to install (already downloaded).
  --asset-url URL       Fetch the binary from here into --stage-dir first.
  --sha256 HEX          Required. The asset is not installed unless it matches.
  --stage-dir DIR       Where the asset, the backups and RECEIPT.txt live.
                        Default: /root/berry-stage-<tag>
  --bin PATH            Binary to replace. Default: /usr/local/bin/berry-bot
  --service NAME        systemd unit. Default: berry-hub
  --data-dir DIR        Hub data directory (settings.json, berry.db).
                        Default: /root/.berry-bot
  --health-url URL      Default: http://127.0.0.1:3006/health
  --expect-version VER  The `version` /health must report. Default: --tag
  --expect-app-version V Required CLI version for non-semver tags; otherwise defaults to TAG without v.
  --keep N              How many .bak.pre-*-prev binaries to keep. Default: 6
  --require-idle        Require quiet snapshots before backup, before stop and after drain.
  --skip-db-backup      Do not copy berry.db (it is backed up by default).
  --dry-run             Do everything that does not touch the installation, then
                        say what would happen. The service is not stopped.
  -h, --help            This text.

Exit codes: 0 ok · 2 usage · 3 asset/sha256 · 4 settings backup · 5 stop ·
            6 verified rollback · 7 another swap is running · 8 recovery unverified.
USAGE
}

# ---- arguments ---------------------------------------------------------------
while [ $# -gt 0 ]; do
    case "$1" in
        --tag) TAG="${2:?--tag needs a value}"; shift 2 ;;
        --asset) ASSET="${2:?--asset needs a value}"; shift 2 ;;
        --asset-url) ASSET_URL="${2:?--asset-url needs a value}"; shift 2 ;;
        --sha256) SHA256="${2:?--sha256 needs a value}"; shift 2 ;;
        --stage-dir) STAGE_DIR="${2:?--stage-dir needs a value}"; shift 2 ;;
        --bin) BIN="${2:?--bin needs a value}"; shift 2 ;;
        --service) SERVICE="${2:?--service needs a value}"; shift 2 ;;
        --data-dir) DATA_DIR="${2:?--data-dir needs a value}"; shift 2 ;;
        --health-url) HEALTH_URL="${2:?--health-url needs a value}"; shift 2 ;;
        --expect-version) EXPECT_VERSION="${2:?--expect-version needs a value}"; shift 2 ;;
        --expect-app-version) EXPECT_APP="${2:?missing app version}"; shift 2 ;;
        --keep) KEEP="${2:?--keep needs a value}"; shift 2 ;;
        --require-idle) REQUIRE_IDLE=1; shift ;;
        --skip-db-backup) SKIP_DB_BACKUP=1; shift ;;
        --dry-run) DRY_RUN=1; shift ;;
        -h|--help) usage; exit "$EX_OK" ;;
        *) usage >&2; die "$EX_USAGE" "unknown argument: $1" ;;
    esac
done

[ -n "$TAG" ] || { usage >&2; die "$EX_USAGE" "--tag is required"; }
[ -n "$SHA256" ] || { usage >&2; die "$EX_USAGE" "--sha256 is required (compare with the release checksums)"; }
[ -n "$ASSET" ] || [ -n "$ASSET_URL" ] || { usage >&2; die "$EX_USAGE" "--asset or --asset-url is required"; }
[ -n "$ASSET" ] && [ -n "$ASSET_URL" ] && die "$EX_USAGE" "--asset and --asset-url are the same thing: pass one"
[[ "$KEEP" =~ ^[0-9]+$ ]] || die "$EX_USAGE" "--keep takes a number"

[[ "$TAG" =~ ^[a-zA-Z0-9][a-zA-Z0-9._+-]*$ ]] || die "$EX_USAGE" "invalid tag"
EXPECT_APP="${EXPECT_APP:-${TAG#v}}"
[[ "$EXPECT_APP" =~ ^[0-9]+\.[0-9]+\.[0-9]+([-+][a-zA-Z0-9.+-]+)?$ ]] || die "$EX_USAGE" "supply --expect-app-version from release metadata"
command -v python3 >/dev/null || die "$EX_USAGE" "need python3 for version and health checks"
DROPIN_DIR="${SWAP_DROPIN_DIR:-/etc/systemd/system/${SERVICE}.service.d}"

[ -n "$STAGE_DIR" ] || STAGE_DIR="/root/berry-stage-${TAG}"
[ -n "$EXPECT_VERSION" ] || EXPECT_VERSION="$TAG"
SETTINGS="$DATA_DIR/settings.json"
DB="${DB_PATH:-$DATA_DIR/berry.db}"
if [ -z "${DB_PATH:-}" ] && [ ! -e "$DB" ] && [ -f "$DATA_DIR/hapi.db" ]; then
    DB="$DATA_DIR/hapi.db"
fi
STAMP="$(date +%Y%m%d-%H%M%S)-$$"
BACKUP_BIN="${BIN}.bak.pre-${TAG}-prev"
DROPIN_BUILD_TAG="$DROPIN_DIR/20-build-tag.conf"
RECEIPT="$STAGE_DIR/RECEIPT.txt"

command -v systemctl >/dev/null 2>&1 || die "$EX_USAGE" "systemctl is not here: this script manages a systemd unit"
command -v sha256sum >/dev/null 2>&1 || command -v shasum >/dev/null 2>&1 \
    || die "$EX_USAGE" "need sha256sum or shasum"

sha256_of() {
    if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
    else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

# ---- 1. one swap at a time ----------------------------------------------------
# Two swaps at once is two stops and two `mv -f` of one path: the second one
# installs over a binary the first is still about to start. `mkdir` is atomic
# everywhere we run (no `flock`: the same script has to run on a Mac for its
# self-test), and a lock left behind by a swap that was killed stops being one
# after an hour.
LOCK_DIR="${SWAP_LOCK_DIR:-/run/${SERVICE}-swap.lock.d}"
mtime_of() {
    stat -c %Y "$1" 2>/dev/null || stat -f %m "$1" 2>/dev/null || echo 0
}
if [ "$DRY_RUN" -eq 0 ]; then
    mkdir -p "$(dirname "$LOCK_DIR")"
    if ! mkdir "$LOCK_DIR" 2>/dev/null; then
        lock_age=$(( $(date +%s) - $(mtime_of "$LOCK_DIR") ))
        if [ "$lock_age" -gt 3600 ]; then
            log "WARN: dropping a lock left behind ${lock_age}s ago ($LOCK_DIR)"
            rm -rf "$LOCK_DIR"
            mkdir "$LOCK_DIR" 2>/dev/null || die "$EX_LOCKED" "another swap of $SERVICE is running ($LOCK_DIR)"
        else
            die "$EX_LOCKED" "another swap of $SERVICE is running ($LOCK_DIR, ${lock_age}s old)"
        fi
    fi
    trap 'rm -rf "$LOCK_DIR" 2>/dev/null || true' EXIT
fi

if [ "$DRY_RUN" -eq 0 ]; then mkdir -p "$STAGE_DIR"; fi
log "tag=$TAG service=$SERVICE bin=$BIN data=$DATA_DIR stage=$STAGE_DIR"

# ---- 2. the asset is the one that was published -------------------------------
if [ -n "$ASSET_URL" ]; then
    ASSET="$STAGE_DIR/${ASSET_URL##*/}"
    log "fetching $ASSET_URL -> $ASSET"
    command -v curl >/dev/null 2>&1 || die "$EX_USAGE" "need curl to fetch --asset-url"
    if [ "$DRY_RUN" -eq 0 ]; then
        curl -fsSL --retry 3 --retry-delay 2 -o "${ASSET}.part" "$ASSET_URL" \
            || die "$EX_ASSET" "could not fetch $ASSET_URL"
        mv -f "${ASSET}.part" "$ASSET"
    fi
fi
[ -f "$ASSET" ] || die "$EX_ASSET" "no such asset: $ASSET"

ACTUAL_SHA="$(sha256_of "$ASSET")"
if [ "$ACTUAL_SHA" != "$SHA256" ]; then
    # Nothing has been stopped: a build that is not the one on the checksums is not one to install.
    die "$EX_ASSET" "sha256 mismatch: $ASSET is $ACTUAL_SHA, expected $SHA256"
fi
log "sha256 ok: $ACTUAL_SHA"

# ---- 3. what is running now, before anything changes --------------------------
# A cleanly stopped, unreferenced unit can be garbage-collected during daemon-reload.
# In that case reset-failed alone returns "Unit not loaded". Re-resolve the unit and
# require a loaded definition, an inactive state and no PID before allowing start.
reset_before_start() {
    if systemctl reset-failed "$SERVICE"; then return 0; fi
    [ "$(property LoadState)" = loaded ] && [ "$(property ActiveState)" = inactive ] &&
        [ "$(property MainPID)" = 0 ] || return 1
    log 'unit was unloaded after a clean stop; verified inactive before starting'
}

property() { systemctl show -p "$1" --value "$SERVICE"; }
# The CLI embeds package.json; /health.version is only an operator-supplied label.
app_version() {
    python3 - "$1" <<'PYTHON'
import os, re, subprocess, sys
out = subprocess.check_output([os.path.abspath(sys.argv[1]), '--version'], timeout=15, universal_newlines=True)
m = re.fullmatch(r'berry-bot version: (\S+) \(api v\d+\)', out.strip())
if not m:
    sys.exit('invalid berry-bot --version')
print(m[1])
PYTHON
}
health_version() {
    python3 -c 'import json,sys
h=json.load(sys.stdin)
if not isinstance(h,dict) or h.get("status") != "ok" or "version" not in h: sys.exit(1)
v=h["version"]
if v is not None and (not isinstance(v,str) or not v or not v.isprintable()): sys.exit(1)
print(v or "")' 2>/dev/null
}
PREV_PID="$(property MainPID)" || die "$EX_BACKUP" "unknown MainPID"
PREV_STATE="$(property ActiveState)" || die "$EX_BACKUP" "unknown ActiveState"
PREV_ACTIVE_ENTER="$(property ActiveEnterTimestamp || true)"
PREV_SHA="" PREV_VERSION="" PREV_APP=""
if [ -f "$BIN" ]; then PREV_SHA="$(sha256_of "$BIN")"; fi
case "$PREV_STATE:$PREV_PID" in
    inactive:0) ;;
    active:*)
        [[ "$PREV_PID" =~ ^[1-9][0-9]*$ ]] && [ "$BIN" -ef "$PROC_ROOT/$PREV_PID/exe" ] || die "$EX_BACKUP" "live executable differs from $BIN"
        PREV_VERSION="$(curl -fsS --max-time 5 "$HEALTH_URL" | health_version)" || die "$EX_BACKUP" "old health unknown"
        PREV_APP="$(app_version "$PROC_ROOT/$PREV_PID/exe")" || die "$EX_BACKUP" "old version unknown" ;;
    *) die "$EX_BACKUP" "unstable unit: $PREV_STATE:$PREV_PID" ;;
esac
log "now: pid=$PREV_PID version=${PREV_VERSION:-none} app=${PREV_APP:-none} sha=${PREV_SHA:0:12}…"

# ---- 4. smoke: the asset is a binary of this platform -------------------------
[ -s "$ASSET" ] || die "$EX_ASSET" "asset is empty: $ASSET"
if command -v file >/dev/null 2>&1; then
    FILE_TYPE="$(file -b "$ASSET")"
    case "$FILE_TYPE" in
        *ELF*executable*|*ELF*pie*|*Mach-O*executable*|*Mach-O*64-bit*) ;;
        *) die "$EX_ASSET" "asset does not look like a binary of this platform: $FILE_TYPE" ;;
    esac
    log "smoke: $FILE_TYPE"
fi
# `--version` is dependency-free in the CLI (it runs before BERRY_HOME exists), so
# a build that cannot even print its version is one not to install.
ASSET_VERSION=""
if [ "$DRY_RUN" -eq 0 ]; then
    [ -x "$ASSET" ] || chmod +x "$ASSET" || die "$EX_ASSET" "asset not executable"
    ASSET_VERSION="$(app_version "$ASSET")" || die "$EX_ASSET" "asset --version failed"
    [ "$ASSET_VERSION" = "$EXPECT_APP" ] || die "$EX_ASSET" "asset version $ASSET_VERSION != $EXPECT_APP"
fi

if [ "$DRY_RUN" -eq 1 ]; then
    cat <<PLAN

dry run — nothing was stopped and nothing was installed.
  would back up   $SETTINGS -> $SETTINGS.bak.pre-${TAG}-${STAMP}
  would back up   $DB $( [ "$SKIP_DB_BACKUP" -eq 1 ] && printf '(skipped: --skip-db-backup)' || printf -- '-> %s.bak.pre-%s-%s (via sqlite3 .backup)' "$DB" "$TAG" "$STAMP" )
  would stop      $SERVICE (waiting up to ${STOP_TIMEOUT_S}s for MainPID=0)
  would write     $DROPIN_BUILD_TAG (Environment=BERRY_BUILD_TAG=$TAG)
  would install   $ASSET -> $BIN (previous kept as $BACKUP_BIN)
  would start     $SERVICE and require app $EXPECT_APP, live SHA and healthy label == $EXPECT_VERSION within ${HEALTH_TIMEOUT_S}s
  would roll back to the previous binary and drop-in if it does not come up
PLAN
    exit "$EX_OK"
fi

check_idle() {
    if [ "$REQUIRE_IDLE" = 1 ]; then
        python3 "$(dirname "$(realpath "$0")")/check-cutover.py" "$DB" ||
            die "$EX_BACKUP" "busy or unavailable Core snapshot; leaving service running"
    fi
}
check_idle

# ---- 5. backups: the only copy of settings.json is here -----------------------
if [ -f "$SETTINGS" ]; then
    SETTINGS_BACKUP="${SETTINGS}.bak.pre-${TAG}-${STAMP}"
    cp -a "$SETTINGS" "$SETTINGS_BACKUP" || die "$EX_BACKUP" "could not copy $SETTINGS"
    # A backup that does not parse is not a backup: fail before stopping anything.
    if command -v python3 >/dev/null 2>&1; then
        python3 -c 'import json,sys; json.load(open(sys.argv[1]))' "$SETTINGS_BACKUP" \
            || die "$EX_BACKUP" "settings.json does not parse; the copy is at $SETTINGS_BACKUP — not stopping $SERVICE"
    fi
    log "settings backed up: $SETTINGS_BACKUP"
else
    SETTINGS_BACKUP=""
    log "WARN: $SETTINGS does not exist; nothing to back up (a fresh hub?)"
fi

DB_BACKUP=""
if [ "$SKIP_DB_BACKUP" -eq 0 ] && [ -f "$DB" ]; then
    if command -v sqlite3 >/dev/null 2>&1; then
        DB_BACKUP="${DB}.bak.pre-${TAG}-${STAMP}"
        # `.backup` and not `cp`: the hub holds the database in WAL mode.
        sqlite3 "$DB" ".backup '$DB_BACKUP'" || die "$EX_BACKUP" "could not back up $DB"
        [ -s "$DB_BACKUP" ] && [ "$(sqlite3 -readonly "$DB_BACKUP" 'PRAGMA quick_check')" = ok ] \
            || die "$EX_BACKUP" "database backup failed verification (service unchanged)"
        chmod 600 "$DB_BACKUP" || die "$EX_BACKUP" "cannot secure database backup"
        log "database backed up and checked: $DB_BACKUP"
    else
        die "$EX_BACKUP" "sqlite3 missing; cannot back up $DB (service unchanged)"
    fi
fi

# Snapshot before stopping. Never reuse a stale backup as the rollback source.
PREV_DROPIN=""
for path in "$DROPIN_BUILD_TAG" "$BIN" "$SETTINGS"; do
    if [ -L "$path" ] || { [ -e "$path" ] && [ ! -f "$path" ]; }; then
        die "$EX_BACKUP" "expected regular file or absent: $path"
    fi
done
if [ -f "$DROPIN_BUILD_TAG" ]; then
    PREV_DROPIN="${DROPIN_BUILD_TAG}.bak.pre-${TAG}-${STAMP}"
    cp -a "$DROPIN_BUILD_TAG" "$PREV_DROPIN" && cmp -s "$PREV_DROPIN" "$DROPIN_BUILD_TAG" || die "$EX_BACKUP" "drop-in backup failed"
fi
if [ -n "$PREV_SHA" ]; then
    cp -a "$BIN" "$BACKUP_BIN.$STAMP" && [ "$(sha256_of "$BACKUP_BIN.$STAMP")" = "$PREV_SHA" ] &&
        mv -f "$BACKUP_BIN.$STAMP" "$BACKUP_BIN" || die "$EX_BACKUP" "binary backup failed"
else
    BACKUP_BIN=""
fi

stopped() {
    local pid state
    pid="$(property MainPID)" && state="$(property ActiveState)" && [ "$pid:$state" = 0:inactive ]
}
stop_service() {
    local end=$((SECONDS + STOP_TIMEOUT_S))
    systemctl stop "$SERVICE" || return 1
    until stopped; do
        [ "$SECONDS" -lt "$end" ] || return 1
        sleep 1
    done
}
verify_running() {
    local sha="$1" app="$2" label="$3" pid exe body version live_sha live_app end=$((SECONDS + HEALTH_TIMEOUT_S))
    while :; do
        pid="$(property MainPID)" || return 1
        exe="$PROC_ROOT/$pid/exe"
        if [[ "$pid" =~ ^[1-9][0-9]*$ ]] && [ "$(property ActiveState)" = active ] &&
            [ "$exe" -ef "$BIN" ] && body="$(curl -fsS --max-time 3 "$HEALTH_URL")" &&
            version="$(health_version <<< "$body")" && [ "$version" = "$label" ] &&
            live_sha="$(sha256_of "$exe")" && [ "$live_sha" = "$sha" ] &&
            live_app="$(app_version "$exe")" && [ "$live_app" = "$app" ] &&
            [ "$(property MainPID)" = "$pid" ] && [ "$exe" -ef "$BIN" ] && [ "$(property ActiveState)" = active ]; then
            NEW_PID="$pid" HEALTH_BODY="$body"
            return 0
        fi
        [ "$SECONDS" -lt "$end" ] || return 1
        sleep 1
    done
}
restore_file() {
    local backup="$1" dst="$2"
    if [ -z "$backup" ]; then
        rm -f "$dst" && [ ! -e "$dst" ]
    else
        # Do not recopy the old executable if the atomic rename never happened.
        if [ "$dst" = "$BIN" ] && [ "$phase" = rename ] && cmp -s "$backup" "$dst"; then return 0; fi
        cp -a "$backup" "$dst.restore.$STAMP" && mv -f "$dst.restore.$STAMP" "$dst" && cmp -s "$backup" "$dst"
    fi
}
recover() {
    local failed=0
    # A failed stop may have raced a supervisor. We have not changed the installation
    # yet, so do not stop a replacement process, even when its identity is unknown.
    if [ "$phase" = stop ] || [ "$phase" = drain ]; then
        if ! stopped; then
            [ "$PREV_STATE" = active ] || return 1
            verify_running "$PREV_SHA" "$PREV_APP" "$PREV_VERSION"
            return $?
        fi
    else
        stopped || stop_service || return 1
    fi
    if [ "$phase" != stop ] && [ "$phase" != drain ]; then
        if [ -n "$PREV_SHA" ] && [ "$(sha256_of "$BACKUP_BIN")" != "$PREV_SHA" ]; then
            failed=1
        else
            restore_file "$BACKUP_BIN" "$BIN" || failed=1
        fi
        restore_file "$SETTINGS_BACKUP" "$SETTINGS" || failed=1
        restore_file "$PREV_DROPIN" "$DROPIN_BUILD_TAG" || failed=1
        systemctl daemon-reload || failed=1
        [ "$failed" = 0 ] || return 1
    fi
    if [ "$PREV_STATE" = inactive ]; then stopped; return $?; fi
    reset_before_start && systemctl start "$SERVICE" &&
        verify_running "$PREV_SHA" "$PREV_APP" "$PREV_VERSION" || return 1
    if [ "$phase" != stop ] && [ "$phase" != drain ]; then
        if [ -n "$SETTINGS_BACKUP" ]; then cmp -s "$SETTINGS_BACKUP" "$SETTINGS"; else [ ! -e "$SETTINGS" ]; fi
    fi
}
# EXIT covers command failures (including errexit) and catchable interruption.
finish_swap() {
    trap - EXIT
    trap '' INT TERM HUP
    set +e
    local code result
    log "recovering: $phase"
    if ! recover; then
        code=$EX_RECOVERY result=rollback-failed
        log "ERROR: recovery unverified; inspect $RECEIPT and $BACKUP_BIN"
    elif [ "$phase" = stop ]; then
        code=$EX_STOP result=stop-failed
    elif [ "$phase" = drain ]; then
        code=$EX_STOP result=deferred-after-drain
    else
        code=$EX_ROLLED_BACK result=rolled-back
    fi
    clean_candidate
    rm -f "$DROPIN_BUILD_TAG.new"
    printf 'reason=%s\nresult=%s\n' "$phase" "$result" >> "$RECEIPT" || code=$EX_RECOVERY
    rm -rf "$LOCK_DIR"
    exit "$code"
}
# Copy and validate the entire candidate while the old process is still serving.
# A private sibling directory keeps the final move on the same filesystem. Never
# remove an unrelated .new file, even when interrupted during preflight.
CANDIDATE_DIR="$(mktemp -d "${BIN}.stage.XXXXXXXX")" || die "$EX_BACKUP" 'cannot stage beside the live binary'
CANDIDATE="$CANDIDATE_DIR/$(basename "$BIN").new"
clean_candidate() {
    rm -f "$CANDIDATE"
    rmdir "$CANDIDATE_DIR" 2>/dev/null || true
}
trap 'clean_candidate; rm -rf "$LOCK_DIR"' EXIT
trap 'exit "$EX_BACKUP"' INT TERM HUP
install -m 0755 "$ASSET" "$CANDIDATE" || die "$EX_BACKUP" 'cannot stage executable; original service unchanged'
[ "$(sha256_of "$CANDIDATE")" = "$SHA256" ] || die "$EX_ASSET" 'staged bytes differ; original service unchanged'
printf 'tag=%s\npreviousState=%s\npreviousSha256=%s\npreviousVersion=%s\npreviousAppVersion=%s\nrollbackBinary=%s\nrollbackDropin=%s\nsettingsBackup=%s\ndatabaseBackup=%s\ndatabaseRollback=preserve-current-manual-snapshot-only\n' \
    "$TAG" "$PREV_STATE" "$PREV_SHA" "$PREV_VERSION" "$PREV_APP" "$BACKUP_BIN" "$PREV_DROPIN" "$SETTINGS_BACKUP" "$DB_BACKUP" > "$RECEIPT" || die "$EX_BACKUP" "receipt unavailable"
[ "$(property MainPID)" = "$PREV_PID" ] && [ "$(property ActiveState)" = "$PREV_STATE" ] || die "$EX_BACKUP" "unit changed"
check_idle
phase=stop
trap finish_swap EXIT
trap 'exit 1' INT TERM HUP
stop_service
# The last online read may race a final accepted write. With the old process
# stopped, re-read the durable queue before touching either file. If it changed,
# bring back the original service without replacing its settings or database.
phase=drain
check_idle
stopped
# Refuse to overwrite a concurrent settings edit made during staging or shutdown.
if [ -n "$SETTINGS_BACKUP" ]; then cmp -s "$SETTINGS_BACKUP" "$SETTINGS"; else [ ! -e "$SETTINGS" ]; fi
phase=drop-in
mkdir -p "$DROPIN_DIR"
printf '[Service]\nEnvironment=BERRY_BUILD_TAG=%s\n' "$TAG" > "$DROPIN_BUILD_TAG.new"
mv -f "$DROPIN_BUILD_TAG.new" "$DROPIN_BUILD_TAG"
systemctl daemon-reload
phase=rename
mv -f "$CANDIDATE" "$BIN"
clean_candidate
phase=installed-sha
INSTALLED_SHA="$(sha256_of "$BIN")"
[ "$INSTALLED_SHA" = "$SHA256" ]
phase=start
reset_before_start
systemctl start "$SERVICE"
phase=verify-running
verify_running "$SHA256" "$EXPECT_APP" "$EXPECT_VERSION"
log "healthy: pid=$NEW_PID app=$EXPECT_APP sha=$SHA256 label=$EXPECT_VERSION"

phase=receipt
{
    printf 'installedAt=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    printf 'asset=%s\nsha256=%s\nappVersion=%s\n' "$ASSET" "$INSTALLED_SHA" "$ASSET_VERSION"
    printf 'previousPid=%s\npid=%s\npreviousActiveEnter=%s\n' "$PREV_PID" "$NEW_PID" "$PREV_ACTIVE_ENTER"
    printf 'health=%s\n' "$(python3 -c 'import sys,json; print(json.dumps(json.load(sys.stdin)))' <<< "$HEALTH_BODY")"
    if [ -n "$BACKUP_BIN" ]; then
        # Pin all instance selectors: a rollback must never fall back to a different service.
        printf 'rollback=sudo env DB_PATH=%q SWAP_DROPIN_DIR=%q bash %q --service %q --bin %q --data-dir %q --health-url %q --stage-dir %q --tag %q --expect-app-version %q --asset %q --sha256 %q\n' \
            "$DB" "$DROPIN_DIR" "$(realpath "$0")" "$SERVICE" "$BIN" "$DATA_DIR" "$HEALTH_URL" \
            "$STAGE_DIR/rollback-$STAMP" "${PREV_VERSION:-<previous-tag>}" "${PREV_APP:-<previous-app-version>}" "$BACKUP_BIN" "$PREV_SHA"
    fi
    printf 'result=installed\n'
} >> "$RECEIPT"
trap 'rm -rf "$LOCK_DIR"' EXIT
trap - INT TERM HUP
log "receipt: $RECEIPT"

# ---- 11. how many previous builds to keep ------------------------------------
# The rollback targets are named by tag; an unbounded pile of them is a disk
# filling up one deployment at a time.
kept=0
while IFS= read -r candidate; do
    kept=$((kept + 1))
    if [ "$kept" -gt "$KEEP" ]; then
        rm -f "$candidate" && log "dropped old build $candidate"
    fi
done < <(ls -1t "${BIN}".bak.pre-*-prev 2>/dev/null || true)

printf '%s\n' "$TAG"
exit "$EX_OK"
