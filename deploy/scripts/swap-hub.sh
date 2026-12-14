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
#   sudo deploy/scripts/swap-hub.sh --tag v29.246-stack --asset /root/berry-stage-v29.246-stack/berry-bot \
#     --sha256 2d6002c5… 
#
set -euo pipefail

readonly PROG="${0##*/}"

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
KEEP=6
DRY_RUN=0
SKIP_DB_BACKUP=0
STOP_TIMEOUT_S=45
HEALTH_TIMEOUT_S=60

# ---- exit codes (see README: they are the contract with the caller) ----------
readonly EX_OK=0
readonly EX_USAGE=2
readonly EX_ASSET=3
readonly EX_BACKUP=4
readonly EX_STOP=5
readonly EX_ROLLED_BACK=6
readonly EX_LOCKED=7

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
  --keep N              How many .bak.pre-*-prev binaries to keep. Default: 3
  --skip-db-backup      Do not copy berry.db (it is backed up by default).
  --dry-run             Do everything that does not touch the installation, then
                        say what would happen. The service is not stopped.
  -h, --help            This text.

Exit codes: 0 ok · 2 usage · 3 asset/sha256 · 4 settings backup · 5 stop ·
            6 rolled back · 7 another swap is running.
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
        --keep) KEEP="${2:?--keep needs a value}"; shift 2 ;;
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

# The two paths the self-test has to be able to move out of the real system (see `swap-hub.test.sh`).
DROPIN_DIR="${SWAP_DROPIN_DIR:-/etc/systemd/system/${SERVICE}.service.d}"

[ -n "$STAGE_DIR" ] || STAGE_DIR="/root/berry-stage-${TAG}"
[ -n "$EXPECT_VERSION" ] || EXPECT_VERSION="$TAG"
SETTINGS="$DATA_DIR/settings.json"
DB="${DB_PATH:-$DATA_DIR/berry.db}"
if [ -z "${DB_PATH:-}" ] && [ ! -e "$DB" ] && [ -f "$DATA_DIR/hapi.db" ]; then
    DB="$DATA_DIR/hapi.db"
fi
STAMP="$(date +%Y%m%d-%H%M%S)"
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

mkdir -p "$STAGE_DIR"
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
PREV_PID="$(systemctl show -p MainPID --value "$SERVICE" 2>/dev/null || true)"
PREV_ACTIVE_ENTER="$(systemctl show -p ActiveEnterTimestamp --value "$SERVICE" 2>/dev/null || true)"
PREV_VERSION="$(curl -fsS --max-time 5 "$HEALTH_URL" 2>/dev/null | grep -o '"version":"[^"]*"' | head -1 || true)"
PREV_VERSION="${PREV_VERSION#\"version\":\"}"
PREV_VERSION="${PREV_VERSION%\"}"
PREV_SHA=""
[ -f "$BIN" ] && PREV_SHA="$(sha256_of "$BIN")"
log "now: pid=${PREV_PID:-?} version=${PREV_VERSION:-?} sha=${PREV_SHA:0:12}…"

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
    chmod +x "$ASSET"
    if command -v timeout >/dev/null 2>&1; then
        ASSET_VERSION="$(timeout 15 "$ASSET" --version 2>/dev/null | head -1 || true)"
    else
        ASSET_VERSION="$("$ASSET" --version 2>/dev/null | head -1 || true)"
    fi
    [ -n "$ASSET_VERSION" ] || log "WARN: $ASSET --version printed nothing; continuing (the health check is what decides)"
    [ -n "$ASSET_VERSION" ] && log "smoke: --version says $ASSET_VERSION"
fi

if [ "$DRY_RUN" -eq 1 ]; then
    cat <<PLAN

dry run — nothing was stopped and nothing was installed.
  would back up   $SETTINGS -> $SETTINGS.bak.pre-${TAG}-${STAMP}
  would back up   $DB $( [ "$SKIP_DB_BACKUP" -eq 1 ] && printf '(skipped: --skip-db-backup)' || printf -- '-> %s.bak.pre-%s-%s (via sqlite3 .backup)' "$DB" "$TAG" "$STAMP" )
  would write     $DROPIN_BUILD_TAG (Environment=BERRY_BUILD_TAG=$TAG)
  would stop      $SERVICE (waiting up to ${STOP_TIMEOUT_S}s for MainPID=0)
  would install   $ASSET -> $BIN (previous kept as $BACKUP_BIN)
  would start     $SERVICE and require /health version == $EXPECT_VERSION within ${HEALTH_TIMEOUT_S}s
  would roll back to the previous binary and drop-in if it does not come up
PLAN
    exit "$EX_OK"
fi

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
        log "database backed up: $DB_BACKUP"
    else
        log "WARN: sqlite3 is not here; $DB was not backed up"
    fi
fi

# ---- 6. the build tag the hub reports as its version -------------------------
# `/health`'s `version` is `process.env.BERRY_BUILD_TAG` (hub/src/web/server.ts):
# set by hand it was gone at the next `systemctl restart`, and "which build is
# live" went back to comparing hashes (2026-12-11 audit, D3).
mkdir -p "$DROPIN_DIR"
PREV_DROPIN=""
if [ -f "$DROPIN_BUILD_TAG" ]; then
    PREV_DROPIN="${DROPIN_BUILD_TAG}.bak.pre-${TAG}-${STAMP}"
    cp -a "$DROPIN_BUILD_TAG" "$PREV_DROPIN"
fi
cat > "$DROPIN_BUILD_TAG" <<EOF
# Written by deploy/scripts/swap-hub.sh on ${STAMP} for ${TAG}.
# The hub answers this as \`version\` on GET /health; the page reads it in
# Settings → About. Read when the process starts, so a change needs a restart.
[Service]
Environment=BERRY_BUILD_TAG=${TAG}
EOF
systemctl daemon-reload || die "$EX_BACKUP" "daemon-reload failed; $DROPIN_BUILD_TAG is in place"
log "wrote $DROPIN_BUILD_TAG"

# ---- 7. stop, and wait for the process to be gone -----------------------------
stop_service() {
    systemctl stop "$SERVICE" || return 1
    local waited=0
    while [ "$waited" -lt "$STOP_TIMEOUT_S" ]; do
        [ "$(systemctl show -p MainPID --value "$SERVICE" 2>/dev/null || echo 0)" = "0" ] && return 0
        sleep 1
        waited=$((waited + 1))
    done
    return 1
}

log "stopping $SERVICE"
stop_service || die "$EX_STOP" "$SERVICE did not stop within ${STOP_TIMEOUT_S}s (unit left as it was; $BIN not replaced)"

# ---- 8. install: write beside the path, then rename --------------------------
# Never write the live path: a running process keeps the old inode, and a
# half-written file there is a hub that does not start.
cp -a "$BIN" "$BACKUP_BIN" 2>/dev/null || log "WARN: no previous binary at $BIN to keep"
install -m 0755 "$ASSET" "${BIN}.new" || die "$EX_ROLLED_BACK" "could not write ${BIN}.new"
mv -f "${BIN}.new" "$BIN" || die "$EX_ROLLED_BACK" "could not move ${BIN}.new into place"
INSTALLED_SHA="$(sha256_of "$BIN")"
[ "$INSTALLED_SHA" = "$SHA256" ] || die "$EX_ROLLED_BACK" "$BIN is $INSTALLED_SHA after install, expected $SHA256"
log "installed $BIN ($INSTALLED_SHA)"

# ---- 9. start ----------------------------------------------------------------
# `reset-failed` first: StartLimitRate counts the stops of the build that was
# there, and a unit in `failed` state is not started by `start`.
rollback() {
    local why="$1"
    log "ROLLBACK: $why"
    systemctl stop "$SERVICE" >/dev/null 2>&1 || true
    if [ -f "$BACKUP_BIN" ]; then
        install -m 0755 "$BACKUP_BIN" "${BIN}.new" && mv -f "${BIN}.new" "$BIN" \
            || log "ERROR: the previous binary could not be put back; it is at $BACKUP_BIN"
    fi
    if [ -n "$PREV_DROPIN" ] && [ -f "$PREV_DROPIN" ]; then
        cp -a "$PREV_DROPIN" "$DROPIN_BUILD_TAG"
    else
        # There was no build tag before this swap: putting the previous binary back with this one still in place would
        # have it report a version it is not.
        rm -f "$DROPIN_BUILD_TAG"
    fi
    systemctl daemon-reload >/dev/null 2>&1 || true
    systemctl reset-failed "$SERVICE" >/dev/null 2>&1 || true
    systemctl start "$SERVICE" >/dev/null 2>&1 || log "ERROR: $SERVICE did not start after the rollback either"
    {
        printf 'result=rolled-back\n'
        printf 'reason=%s\n' "$why"
        printf 'rolledBackAt=%s\n' "$(date -Is)"
    } >> "$RECEIPT"
    exit "$EX_ROLLED_BACK"
}

systemctl reset-failed "$SERVICE" >/dev/null 2>&1 || true
systemctl start "$SERVICE" || rollback "$SERVICE did not start with $TAG"

# ---- 10. the build that answers is the build that was installed --------------
waited=0
HEALTH_BODY=""
while [ "$waited" -lt "$HEALTH_TIMEOUT_S" ]; do
    HEALTH_BODY="$(curl -fsS --max-time 3 "$HEALTH_URL" 2>/dev/null || true)"
    if [ -n "$HEALTH_BODY" ] && printf '%s' "$HEALTH_BODY" | grep -q '"version":"'"$EXPECT_VERSION"'"'; then
        break
    fi
    sleep 1
    waited=$((waited + 1))
done
if ! printf '%s' "$HEALTH_BODY" | grep -q '"version":"'"$EXPECT_VERSION"'"'; then
    rollback "/health did not report version $EXPECT_VERSION within ${HEALTH_TIMEOUT_S}s (last answer: ${HEALTH_BODY:-none})"
fi
NEW_PID="$(systemctl show -p MainPID --value "$SERVICE" 2>/dev/null || echo '?')"
log "healthy: $HEALTH_URL reports $EXPECT_VERSION (pid $NEW_PID)"

# ---- 11. how many previous builds to keep ------------------------------------
# The rollback targets are named by tag; an unbounded pile of them is a disk
# filling up one deployment at a time.
kept=0
for candidate in $(ls -1t "${BIN}".bak.pre-*-prev 2>/dev/null || true); do
    kept=$((kept + 1))
    if [ "$kept" -gt "$KEEP" ]; then
        rm -f "$candidate" && log "dropped old build $candidate"
    fi
done

# ---- 12. the receipt ---------------------------------------------------------
{
    printf 'tag=%s\n' "$TAG"
    printf 'installedAt=%s\n' "$(date -Is)"
    printf 'asset=%s\n' "$ASSET"
    printf 'sha256=%s\n' "$INSTALLED_SHA"
    printf 'previousSha256=%s\n' "${PREV_SHA:-none}"
    printf 'previousVersion=%s\n' "${PREV_VERSION:-none}"
    printf 'previousPid=%s\n' "${PREV_PID:-none}"
    printf 'pid=%s\n' "$NEW_PID"
    printf 'previousActiveEnter=%s\n' "${PREV_ACTIVE_ENTER:-none}"
    printf 'health=%s\n' "$HEALTH_BODY"
    printf 'settingsBackup=%s\n' "${SETTINGS_BACKUP:-none}"
    printf 'databaseBackup=%s\n' "${DB_BACKUP:-none}"
    printf 'rollbackBinary=%s\n' "$BACKUP_BIN"
    printf 'rollbackDropin=%s\n' "${PREV_DROPIN:-none}"
    printf 'rollback=%s %s\n' "$SERVICE" "sudo $0 --tag <previous-tag> --asset $BACKUP_BIN --sha256 ${PREV_SHA:-<previous-sha>}"
} > "$RECEIPT"
log "receipt: $RECEIPT"

printf '%s\n' "$TAG"
exit "$EX_OK"
