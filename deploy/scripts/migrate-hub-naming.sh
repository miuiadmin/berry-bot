#!/bin/bash
# migrate-hub-naming.sh — one window, on the hub host (root), turn the pre-rename names into berry-bot's:
#
#   systemd unit hapi-hub.service            -> berry-hub.service (drop-ins moved and rewritten to BERRY_*)
#   binary /usr/local/bin/hapi               -> /usr/local/bin/berry-bot (+ hapi -> berry-bot compat link)
#   data directory /root/.hapi               -> /root/.berry-bot
#   database    hapi.db (+ -wal, -shm)       -> berry.db (the 0.2.76 executor backups the real DB path)
#   maintenance scripts /root/hapi-db-nightly.sh, /usr/local/sbin/hapi-{wal-checkpoint,db-trim,state-backup-check}.sh
#                                            -> new paths, unit name and backup file names
#
# Preconditions: the hub is already on 0.2.76 (its executor knows plan.databasePath and the default service berry-hub),
# the unit is still hapi-hub, /root/.hapi exists and /root/.berry-bot does not, and no swap/upgrade is running.
# Run it as root: bash migrate-hub-naming.sh            (BERRY_MIGRATE_DRY=1 prints the plan).
# On any failed verification it rolls back to the old names and starts hapi-hub again. Backups: BKDIR=/root/berry-migrate-*.
set -uo pipefail

DRY="${BERRY_MIGRATE_DRY:-0}"
OLD_UNIT=hapi-hub.service
NEW_UNIT=berry-hub.service
OLD_BIN=/usr/local/bin/hapi
NEW_BIN=/usr/local/bin/berry-bot
OLD_HOME=/root/.hapi
NEW_HOME=/root/.berry-bot
STAMP="$(date +%Y%m%d-%H%M%S)"
BKDIR="/root/berry-migrate-$STAMP"
SERVICE_DIR=/etc/systemd/system
log() { printf '[migrate-hub %s] %s\n' "$(date '+%F %T')" "$*"; }
die() { log "ERROR: $*"; exit 1; }
run() { if [ "$DRY" = 1 ]; then printf '+ %s\n' "$*"; else "$@"; fi; }

# ---- preconditions ------------------------------------------------------------------------------------------
[ "$(id -u)" = 0 ] || die "run as root"
command -v sqlite3 >/dev/null || die "sqlite3 missing"
[ -f "$SERVICE_DIR/$OLD_UNIT" ] || die "$OLD_UNIT not found"
[ -d "$OLD_HOME" ] || die "$OLD_HOME not found"
[ ! -e "$NEW_HOME" ] || die "$NEW_HOME already exists — this host is already migrated or half-migrated"
[ -f "$OLD_BIN" ] && [ ! -L "$OLD_BIN" ] || die "$OLD_BIN missing or already a symlink"
[ ! -e "$NEW_BIN" ] || die "$NEW_BIN already exists"
[ ! -e "$SERVICE_DIR/$NEW_UNIT" ] || die "$NEW_UNIT already exists"
[ ! -e /run/berry-write-gate ] || die "a hub write gate is open (/run/berry-write-gate) — an upgrade is in flight"
[ ! -d /run/hapi-hub-swap.lock.d ] && [ ! -d /run/berry-hub-swap.lock.d ] || die "a swap lock is held"

log "backup -> $BKDIR"
if [ "$DRY" != 1 ]; then
    install -d -m 700 "$BKDIR"
    cp -a "$SERVICE_DIR/$OLD_UNIT" "$BKDIR/"
    [ -d "$SERVICE_DIR/$OLD_UNIT.d" ] && cp -a "$SERVICE_DIR/$OLD_UNIT.d" "$BKDIR/"
    for f in /root/hapi-db-nightly.sh /usr/local/sbin/hapi-wal-checkpoint.sh /usr/local/sbin/hapi-db-trim.sh /usr/local/sbin/hapi-state-backup-check.sh; do
        [ -f "$f" ] && cp -a "$f" "$BKDIR/"
    done
    sha256sum "$OLD_BIN" > "$BKDIR/bin.sha256"
    curl -fsS -m 10 http://127.0.0.1:3006/health > "$BKDIR/health.before.json" 2>/dev/null || true
    ls -l "$OLD_HOME"/hapi.db* > "$BKDIR/db.before.txt" 2>/dev/null || true
fi

rollback() {
    log "rolling back to $OLD_UNIT"
    systemctl stop "$NEW_UNIT" 2>/dev/null || true
    [ -f "$SERVICE_DIR/$NEW_UNIT" ] && mv -f "$SERVICE_DIR/$NEW_UNIT" "$BKDIR/failed-$NEW_UNIT"
    [ -d "$SERVICE_DIR/$NEW_UNIT.d" ] && rm -rf "$SERVICE_DIR/$NEW_UNIT.d"
    [ -d "$NEW_HOME" ] && {
        if [ -e "$NEW_HOME/berry.db" ]; then
            for s in '' -wal -shm; do [ -e "$NEW_HOME/berry.db$s" ] && mv -f "$NEW_HOME/berry.db$s" "$NEW_HOME/hapi.db$s"; done
        fi
        mv "$NEW_HOME" "$OLD_HOME"
    }
    rm -f "$OLD_BIN"            # the compat symlink we created
    [ -e "$NEW_BIN" ] && mv -f "$NEW_BIN" "$OLD_BIN"
    cp -a "$BKDIR/$OLD_UNIT" "$SERVICE_DIR/$OLD_UNIT"
    [ -d "$BKDIR/$OLD_UNIT.d" ] && cp -a "$BKDIR/$OLD_UNIT.d" "$SERVICE_DIR/$OLD_UNIT.d"
    for f in hapi-db-nightly.sh hapi-wal-checkpoint.sh hapi-db-trim.sh hapi-state-backup-check.sh; do
        case "$f" in
            hapi-db-nightly.sh) [ -f "$BKDIR/$f" ] && cp -a "$BKDIR/$f" /root/"$f" ;;
            *) [ -f "$BKDIR/$f" ] && cp -a "$BKDIR/$f" /usr/local/sbin/"$f" ;;
        esac
    done
    systemctl daemon-reload
    systemctl enable "$OLD_UNIT" 2>/dev/null || true
    systemctl reset-failed "$OLD_UNIT" 2>/dev/null || true
    systemctl start "$OLD_UNIT" 2>/dev/null || true
    log "rollback done; check: systemctl status $OLD_UNIT ; curl -fsS http://127.0.0.1:3006/health"
}

# ---- stop hub, make the database consistent ----------------------------------------------------------------
run systemctl stop "$OLD_UNIT" || die "stop failed"
if [ "$DRY" != 1 ]; then
    for _ in $(seq 1 20); do
        [ "$(systemctl show "$OLD_UNIT" -p MainPID --value 2>/dev/null || echo 0)" = 0 ] && break
        sleep 1
    done
fi
if [ "$DRY" != 1 ]; then
    ck="$(sqlite3 "$OLD_HOME/hapi.db" 'PRAGMA wal_checkpoint(TRUNCATE); PRAGMA quick_check;' 2>&1 | tail -n 1 || true)"
    log "checkpoint quick_check: $ck (wal bytes: $(stat -c %s "$OLD_HOME/hapi.db-wal" 2>/dev/null || echo 0))"
    if [ "$ck" != ok ]; then rollback; die "database quick_check failed before the move: $ck"; fi
fi

# ---- move the data directory, rename the database files ----------------------------------------------------
run mv "$OLD_HOME" "$NEW_HOME" || { rollback; die "mv $OLD_HOME failed"; }
if [ -e "$NEW_HOME/hapi.db" ]; then
    run mv "$NEW_HOME/hapi.db" "$NEW_HOME/berry.db" || { rollback; die "rename db failed"; }
    for s in -wal -shm; do [ -e "$NEW_HOME/hapi.db$s" ] && run mv "$NEW_HOME/hapi.db$s" "$NEW_HOME/berry.db$s"; done
fi
if [ "$DRY" != 1 ]; then
    ck="$(sqlite3 -readonly "$NEW_HOME/berry.db" 'PRAGMA quick_check;' 2>&1 | tail -n 1 || true)"
    [ "$ck" = ok ] || { rollback; die "quick_check after move failed: $ck"; }
fi

# ---- binary ------------------------------------------------------------------------------------------------
run mv "$OLD_BIN" "$NEW_BIN" || { rollback; die "mv binary failed"; }
run chmod 755 "$NEW_BIN"
run ln -s "$NEW_BIN" "$OLD_BIN"

# ---- unit + drop-ins ---------------------------------------------------------------------------------------
if [ "$DRY" != 1 ]; then
    sed -e 's#^ExecStart=/usr/local/bin/hapi #ExecStart=/usr/local/bin/berry-bot #' \
        -e 's#^Description=.*#Description=Berry Bot hub (self-hosted remote-control relay)#' \
        -e '/^Documentation=/d' \
        -e 's#^Environment="HAPI_#Environment="BERRY_#' \
        -e 's/^# hapi /# berry-bot /' \
        -e 's#\$HOME/\.hapi#\$HOME/.berry-bot#g' \
        -e 's#hapi\.db#berry.db#g' \
        "$BKDIR/$OLD_UNIT" > "$SERVICE_DIR/$NEW_UNIT" || { rollback; die "writing $NEW_UNIT failed"; }
    chmod 644 "$SERVICE_DIR/$NEW_UNIT"
    if [ -d "$SERVICE_DIR/$OLD_UNIT.d" ]; then
        mv "$SERVICE_DIR/$OLD_UNIT.d" "$SERVICE_DIR/$NEW_UNIT.d"
        for f in "$SERVICE_DIR/$NEW_UNIT.d"/*.conf; do
            [ -f "$f" ] || continue
            sed -i \
                -e 's#BERRY_HUB_UPGRADE_SERVICE=hapi-hub#BERRY_HUB_UPGRADE_SERVICE=berry-hub#' \
                -e 's#^Environment=HAPI_#Environment=BERRY_#' \
                -e 's#hapi-hub\.service#berry-hub.service#g' \
                "$f"
        done
    fi
    systemctl disable "$OLD_UNIT" >/dev/null 2>&1 || true
    rm -f "$SERVICE_DIR/$OLD_UNIT"
    rm -f /etc/systemd/system/multi-user.target.wants/hapi-hub.service 2>/dev/null || true
    systemctl daemon-reload
    systemctl enable "$NEW_UNIT" >/dev/null 2>&1 || true
    systemctl reset-failed "$NEW_UNIT" >/dev/null 2>&1 || true
fi
run systemctl reset-failed "$NEW_UNIT" 2>/dev/null || true
run systemctl start "$NEW_UNIT" || { rollback; die "start $NEW_UNIT failed"; }

# ---- verify ------------------------------------------------------------------------------------------------
if [ "$DRY" != 1 ]; then
    ok=0
    for _ in $(seq 1 20); do
        if curl -fsS -m 3 http://127.0.0.1:3006/health 2>/dev/null | grep -q '"status":"ok"'; then ok=1; break; fi
        sleep 1
    done
    if [ "$ok" != 1 ]; then rollback; die "new $NEW_UNIT did not answer /health"; fi
    PID="$(systemctl show "$NEW_UNIT" -p MainPID --value)"
    log "MainPID=$PID exe=$(readlink /proc/$PID/exe) argv=$(tr '\0' ' ' < /proc/$PID/cmdline)"
    if [ "$(readlink /proc/$PID/exe)" != "$NEW_BIN" ]; then rollback; die "new unit runs $(readlink /proc/$PID/exe)"; fi
    ls -l /proc/$PID/fd 2>/dev/null | grep -E 'berry\.db|hapi\.db' || true
fi

# ---- maintenance scripts: paths, unit name, backup names ---------------------------------------------------
if [ "$DRY" != 1 ]; then
    python3 - "$NEW_HOME" "$OLD_HOME" <<'PY'
import pathlib, sys
new_home, old_home = sys.argv[1], sys.argv[2]
files = [
    pathlib.Path('/root/hapi-db-nightly.sh'),
    pathlib.Path('/usr/local/sbin/hapi-wal-checkpoint.sh'),
    pathlib.Path('/usr/local/sbin/hapi-db-trim.sh'),
    pathlib.Path('/usr/local/sbin/hapi-state-backup-check.sh'),
]
pairs = [
    (old_home + '/hapi.db', new_home + '/berry.db'),
    (old_home + '/settings.json', new_home + '/settings.json'),
    ('-C ' + old_home, '-C ' + new_home),
    ('hapi-hub.service', 'berry-hub.service'),
    ('is-active hapi-hub)', 'is-active berry-hub)'),
    ('is-active hapi-hub ', 'is-active berry-hub '),
    ('hapi.db.bak.nightly', 'berry.db.bak.nightly'),
    ('hapi-state.bak.nightly', 'berry-state.bak.nightly'),
]
for path in files:
    if not path.exists():
        continue
    text = original = path.read_text()
    for old, new in pairs:
        text = text.replace(old, new)
    if text != original:
        path.write_text(text)
        print('rewrote', path)
PY
    for f in "$SERVICE_DIR"/hapi-db-trim.service "$SERVICE_DIR"/hapi-db-backup.service "$SERVICE_DIR"/hapi-wal-checkpoint.service "$SERVICE_DIR"/hapi-state-backup-check.service; do
        [ -f "$f" ] && sed -i -e 's#hapi-hub\.service#berry-hub.service#g' -e 's#hapi\.db#berry.db#g' "$f"
    done
    systemctl daemon-reload
fi

log "done. backup in $BKDIR"
log "verify: systemctl status $NEW_UNIT ; curl -fsS http://127.0.0.1:3006/health ; ls -l /proc/\$(systemctl show -p MainPID --value $NEW_UNIT)/fd | grep -E 'berry|hapi'"
log "remaining old references: grep -rn '/root/\\.hapi\\|/usr/local/bin/hapi\\|hapi-hub\\|hapi\\.db' /etc/systemd/system /root/*.sh /usr/local/sbin /etc/nginx 2>/dev/null | grep -v '\\.bak'"
