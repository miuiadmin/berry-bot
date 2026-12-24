#!/bin/bash
# migrate-local-naming.sh — once, idempotently, turn this Mac's pre-rename hapi launchd names and directories into
# their berry-bot names.
#
# Run it in a PLAIN Terminal.app window (or detached through launchd, see below): it stops the runner, so a shell
# whose process tree hangs under that runner ends with it. It:
#   1. backs up the old LaunchAgents, the guard directory and the runner state;
#   2. boots out com.hapi.runner / com.hapi.watchdog / com.user.hapi-happy-guard / com.user.hapi-logs-prune and stops
#      the runner and guard processes;
#   3. moves ~/.hapi -> ~/.berry-bot (leaving ~/.hapi -> .berry-bot so old paths keep resolving) and
#      ~/.hapi-happy-guard -> ~/.berry-bot-guard;
#   4. rewrites the moved guard scripts and LaunchAgents to the new names;
#   5. bootstraps com.berry.bot.runner, com.user.berry-bot-guard and com.user.berry-bot-logs-prune. The runner (0.2.76
#      or later) installs com.berry.bot.watchdog itself and retires the old watchdog plist.
#
# Safe to run twice: every step checks whether its target already exists. Set BERRY_MIGRATE_DRY=1 to print the steps
# without running them. Rollback: the backup directory printed at the end holds the old plists and guard scripts.
set -u

H="${HOME:?HOME is not set}"
U="$(id -u)"
DRY="${BERRY_MIGRATE_DRY:-0}"
STAMP="$(date +%Y%m%d-%H%M%S)"
BK="$H/berry-rename-backup-$STAMP"
LA="$H/Library/LaunchAgents"
OLD_JOBS='com.hapi.runner com.hapi.watchdog com.user.hapi-happy-guard com.user.hapi-logs-prune'

log() { printf '[migrate-local %s] %s\n' "$(date '+%F %T')" "$*"; }
run() { if [ "$DRY" = 1 ]; then printf '+ %s\n' "$*"; else "$@"; fi; }

log "backup -> $BK"
if [ "$DRY" != 1 ]; then
    mkdir -p "$BK/LaunchAgents"
    for f in com.hapi.runner.plist com.hapi.watchdog.plist com.user.hapi-happy-guard.plist com.user.hapi-logs-prune.plist; do
        [ -f "$LA/$f" ] && cp -p "$LA/$f" "$BK/LaunchAgents/"
    done
    [ -d "$H/.hapi-happy-guard" ] && cp -a "$H/.hapi-happy-guard" "$BK/guard" 2>/dev/null
    cp -p "$H/.hapi/watchdog.sh" "$H/.hapi/runner.state.json" "$BK/" 2>/dev/null
    launchctl list 2>/dev/null | grep -Ei 'hapi|berry' > "$BK/launchctl.before.txt" || true
    ps -axo pid,ppid,lstart,command | grep -E 'runner start|guard\.sh' | grep -v grep > "$BK/ps.before.txt" || true
fi

# 1) stop the old jobs and processes -------------------------------------------------------------------------
for l in $OLD_JOBS; do run launchctl bootout "gui/$U/$l" 2>/dev/null || true; done
for f in $OLD_JOBS; do run launchctl bootout "gui/$U" "$LA/$f.plist" 2>/dev/null || true; done
run pkill -TERM -f '/opt/homebrew/bin/(hapi|berry-bot) runner start' 2>/dev/null || true
run pkill -TERM -f 'hapi-happy-guard/guard\.sh' 2>/dev/null || true
if [ "$DRY" != 1 ]; then
    for _ in 1 2 3 4 5 6 7 8 9 10; do
        pgrep -f '/opt/homebrew/bin/(hapi|berry-bot) runner start|hapi-happy-guard/guard\.sh' >/dev/null || break
        sleep 1
    done
    pgrep -f '/opt/homebrew/bin/(hapi|berry-bot) runner start' >/dev/null && pkill -KILL -f '/opt/homebrew/bin/(hapi|berry-bot) runner start' 2>/dev/null
fi
log "old services stopped"

# 2) move the directories ----------------------------------------------------------------------------------
move_dir() {
    local old="$1" new="$2"
    if [ -d "$old" ] && [ ! -e "$new" ]; then run mv "$old" "$new" && log "moved $old -> $new"
    elif [ ! -e "$old" ] && [ -d "$new" ]; then log "already at $new"
    else log "skipped (already both or neither?): $old / $new"; fi
}
move_dir "$H/.hapi" "$H/.berry-bot"
if [ -d "$H/.berry-bot" ] && [ ! -e "$H/.hapi" ]; then run ln -s .berry-bot "$H/.hapi" && log "linked ~/.hapi -> .berry-bot"; fi
move_dir "$H/.hapi-happy-guard" "$H/.berry-bot-guard"

# 3) rewrite the moved guard scripts -----------------------------------------------------------------------
if [ -d "$H/.berry-bot-guard" ]; then
    run python3 - "$H" <<'PY'
import pathlib, sys
home = pathlib.Path(sys.argv[1])
root = home / '.berry-bot-guard'
pairs = [
    ('.hapi-happy-guard', '.berry-bot-guard'),
    ('com.user.hapi-happy-guard', 'com.user.berry-bot-guard'),
    ('com.user.hapi-logs-prune', 'com.user.berry-bot-logs-prune'),
    ('com.hapi.runner', 'com.berry.bot.runner'),
    ('prune-hapi-logs.sh', 'prune-berry-bot-logs.sh'),
    ('hapi-logs-prune.log', 'berry-bot-logs-prune.log'),
    ('hapi.last_reregister', 'berry-bot.last_reregister'),
    ('hapi.env_drift.last', 'berry-bot.env_drift.last'),
    (str(home / '.hapi') + '/', str(home / '.berry-bot') + '/'),
    ('$HOME/.hapi/', '$HOME/.berry-bot/'),
    ('~/.hapi/', '~/.berry-bot/'),
]
for name in ('guard.sh', 'start-runner-detached.sh', 'prune-hapi-logs.sh', 'prune-berry-bot-logs.sh',
             'env_drift_check.py', 'env.sh', 'tg.env', 'stale-sampler.sh'):
    path = root / name
    if not path.exists():
        continue
    text = original = path.read_text()
    for old, new in pairs:
        text = text.replace(old, new)
    if text != original:
        path.write_text(text)
        print('rewrote', name)
PY
    cd "$H/.berry-bot-guard" 2>/dev/null && {
        [ -f prune-hapi-logs.sh ] && [ ! -f prune-berry-bot-logs.sh ] && run mv prune-hapi-logs.sh prune-berry-bot-logs.sh
        [ -f hapi.last_reregister ] && [ ! -f berry-bot.last_reregister ] && run mv hapi.last_reregister berry-bot.last_reregister
        [ -f hapi.env_drift.last ] && [ ! -f berry-bot.env_drift.last ] && run mv hapi.env_drift.last berry-bot.env_drift.last
        cd - >/dev/null || true
    }
fi

# 4) rewrite and rename the LaunchAgents -------------------------------------------------------------------
run python3 - "$H" <<'PY'
import pathlib, sys
home = pathlib.Path(sys.argv[1])
la = home / 'Library' / 'LaunchAgents'
jobs = [
    ('com.hapi.runner.plist', 'com.berry.bot.runner.plist', [
        ('<string>com.hapi.runner</string>', '<string>com.berry.bot.runner</string>'),
        (str(home / '.hapi') + '/', str(home / '.berry-bot') + '/'),
        ('$HOME/.hapi/', '$HOME/.berry-bot/'),
    ]),
    ('com.user.hapi-happy-guard.plist', 'com.user.berry-bot-guard.plist', [
        ('<string>com.user.hapi-happy-guard</string>', '<string>com.user.berry-bot-guard</string>'),
        ('.hapi-happy-guard', '.berry-bot-guard'),
    ]),
    ('com.user.hapi-logs-prune.plist', 'com.user.berry-bot-logs-prune.plist', [
        ('<string>com.user.hapi-logs-prune</string>', '<string>com.user.berry-bot-logs-prune</string>'),
        ('prune-hapi-logs.sh', 'prune-berry-bot-logs.sh'),
        ('.hapi-happy-guard', '.berry-bot-guard'),
    ]),
]
for old_name, new_name, pairs in jobs:
    old_path, new_path = la / old_name, la / new_name
    src = new_path if new_path.exists() else old_path
    if not src.exists():
        print('missing', new_name)
        continue
    text = src.read_text()
    for old, new in pairs:
        text = text.replace(old, new)
    if new_path != src or text != src.read_text():
        new_path.write_text(text)
        if src != new_path:
            src.unlink()
        print('wrote', new_name)
# The watchdog agent is rewritten by the runner on its next start (new label, old plist retired).
PY
run plutil -lint "$LA/com.berry.bot.runner.plist" "$LA/com.user.berry-bot-guard.plist" "$LA/com.user.berry-bot-logs-prune.plist" || true

# 5) load the new jobs ------------------------------------------------------------------------------------
run launchctl bootstrap "gui/$U" "$LA/com.berry.bot.runner.plist" 2>/dev/null || run launchctl kickstart -k "gui/$U/com.berry.bot.runner" 2>/dev/null || true
if [ "$DRY" != 1 ]; then sleep 5; fi
run launchctl bootstrap "gui/$U" "$LA/com.user.berry-bot-guard.plist" 2>/dev/null || run launchctl kickstart -k "gui/$U/com.user.berry-bot-guard" 2>/dev/null || true
run launchctl bootstrap "gui/$U" "$LA/com.user.berry-bot-logs-prune.plist" 2>/dev/null || run launchctl kickstart -k "gui/$U/com.user.berry-bot-logs-prune" 2>/dev/null || true

log "done. backup: $BK"
log "verify: launchctl list | grep -Ei 'hapi|berry' ; ps -axo pid,command | grep 'runner start-sync' | grep -v grep"
