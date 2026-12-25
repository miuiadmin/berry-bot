#!/usr/bin/env bash
#
# prune-hub.test.sh — the self-test for `prune-hub.sh`.
#
# A fixture tree under PRUNE_ROOT: stage directories, staged binaries, backups, web builds of which the nginx
# include still answers from a few, the published page, and the live release's CURRENT. Everything is two days old,
# because the script refuses to remove anything modified in the last hour.
# Run: bash deploy/scripts/prune-hub.test.sh        (exit 0 = every scenario held)
# shellcheck disable=SC2016,SC2034
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly HERE
readonly SCRIPT="$HERE/prune-hub.sh"

failures=0
pass() { printf '  ok   %s\n' "$1"; }
fail() { printf '  FAIL %s\n' "$1"; failures=$((failures + 1)); }
yes() { if eval "$1"; then pass "$2"; else fail "$2"; fi; }
# Every stamp in this file is twelve digits (CCYYMMDDhhmm): BSD's touch also takes eight, GNU's does not, and a
# stamp it refuses leaves the file looking modified a moment ago — which this script never removes (2026-12-25, CI).
OLD="touch -t 202512230000"

FIX="$(mktemp -d "${TMPDIR:-/tmp}/prune-hub-test.XXXXXX")" || exit 1
trap 'rm -rf "$FIX"' EXIT
export PRUNE_ROOT="$FIX"
mkdir -p "$FIX/root/deploy" "$FIX/usr/local/bin" "$FIX/root/.berry-bot" "$FIX/etc/systemd/system/berry-hub.service.d" \
    "$FIX/etc/nginx" "$FIX/var/www/berry-ota" "$FIX/var/www/berry-web-published"
# The tools each hub version unpacks at boot: seven versions, oldest first.
for i in 0 1 2 3 4 5 6; do
    mkdir -p "$FIX/root/.berry-bot/runtime/0.2.7$i/bin"; echo x > "$FIX/root/.berry-bot/runtime/0.2.7$i/bin/rg"
    $OLD "$FIX/root/.berry-bot/runtime/0.2.7$i/bin/rg" "$FIX/root/.berry-bot/runtime/0.2.7$i/bin"
    touch -t "2025122300$(printf '%02d' "$i")" "$FIX/root/.berry-bot/runtime/0.2.7$i"
done

# Stage directories berry-stage-0 … berry-stage-9, oldest first; the live release came from the newest.
for i in 0 1 2 3 4 5 6 7 8 9; do
    mkdir -p "$FIX/root/berry-stage-$i"; echo x > "$FIX/root/berry-stage-$i/berry-bot"
    $OLD "$FIX/root/berry-stage-$i/berry-bot"; $OLD "$FIX/root/berry-stage-$i"
    touch -t "2025122300$(printf '%02d' "$i")" "$FIX/root/berry-stage-$i"
done
printf 'version=0.2.79\nstage_dir=%s\n' "$FIX/root/berry-stage-9" > "$FIX/root/deploy/CURRENT"
# Staged binaries and backups (the database's older backups are a day older, under the name it had before 2026-12-25).
for i in 0 1 2 3 4 5 6; do
    echo x > "$FIX/root/deploy/berry-bot-0.2.7$i.new"; $OLD "$FIX/root/deploy/berry-bot-0.2.7$i.new"; touch -t "2025122300$(printf '%02d' "$i")" "$FIX/root/deploy/berry-bot-0.2.7$i.new"
    echo x > "$FIX/usr/local/bin/berry-bot.bak.0$i"; touch -t "20251223000$i" "$FIX/usr/local/bin/berry-bot.bak.0$i"
    echo x > "$FIX/root/.berry-bot/berry.db.bak.0$i"; touch -t "20251223000$i" "$FIX/root/.berry-bot/berry.db.bak.0$i"
    echo x > "$FIX/root/.berry-bot/hapi.db.bak.1$i"; touch -t "20251222001$i" "$FIX/root/.berry-bot/hapi.db.bak.1$i"
    echo x > "$FIX/etc/systemd/system/berry-hub.service.d/20-build-tag.conf.bak.pre-0$i"; touch -t "20251223000$i" "$FIX/etc/systemd/system/berry-hub.service.d/20-build-tag.conf.bak.pre-0$i"
done
echo running > "$FIX/usr/local/bin/berry-bot"
# Web builds: the include still answers from the five oldest (010 … 014); 020 … 028 are orphaned and newer.
roots=()
for i in 10 11 12 13 14; do
    mkdir -p "$FIX/var/www/berry-web-0$i"; echo x > "$FIX/var/www/berry-web-0$i/index.html"
    $OLD "$FIX/var/www/berry-web-0$i/index.html"; touch -t "2025122300$(printf '%02d' $((i - 10)))" "$FIX/var/www/berry-web-0$i"
    roots+=("$FIX/var/www/berry-web-0$i")
done
for i in 20 21 22 23 24 25 26 27 28; do
    mkdir -p "$FIX/var/www/berry-web-0$i"; echo x > "$FIX/var/www/berry-web-0$i/index.html"
    $OLD "$FIX/var/www/berry-web-0$i/index.html"; touch -t "2025122300$(printf '%02d' $((i - 10)))" "$FIX/var/www/berry-web-0$i"
done
{
    printf 'location ^~ /assets/ {\n    root %s;\n    try_files $uri @f0;\n}\n' "${roots[0]}"
    for i in 1 2 3 4; do printf 'location @f%d {\n    root %s;\n    try_files $uri @f%d;\n}\n' $((i - 1)) "${roots[$i]}" "$i"; done
} > "$FIX/etc/nginx/berry-web-d3898d9.inc"
# The published page: four builds, current → the newest.
for b in 075-ddddddd 076-aaaaaaa 077-bbbbbbb 078-ccccccc; do
    mkdir -p "$FIX/var/www/berry-web-published/$b"; echo x > "$FIX/var/www/berry-web-published/$b/index.html"
    $OLD "$FIX/var/www/berry-web-published/$b/index.html"
done
touch -t 202512230000 "$FIX/var/www/berry-web-published/075-ddddddd"; touch -t 202512230100 "$FIX/var/www/berry-web-published/076-aaaaaaa"; touch -t 202512230200 "$FIX/var/www/berry-web-published/077-bbbbbbb"; touch -t 202512230300 "$FIX/var/www/berry-web-published/078-ccccccc"
ln -s 078-ccccccc "$FIX/var/www/berry-web-published/current"
# A mirror download that never finished, and one that is still going.
mkdir -p "$FIX/var/www/berry-ota/.incoming-old" "$FIX/var/www/berry-ota/.incoming-fresh"; $OLD "$FIX/var/www/berry-ota/.incoming-old"

run() { bash "$SCRIPT" "$@" >"$FIX/out" 2>&1; }

printf 'dry run lists and removes nothing\n'
run --keep 5; code=$?
yes '[ "$code" = 0 ]' "exit 0 (got $code)"
yes 'grep -q "dry run:" "$FIX/out"' "it says it is a dry run"
yes '[ -d "$FIX/root/berry-stage-0" ] && [ -f "$FIX/root/deploy/berry-bot-0.2.70.new" ] && [ -d "$FIX/var/www/berry-web-020" ] && [ -d "$FIX/var/www/berry-web-010" ]' "everything is still there"

printf '\n--apply with --keep 5\n'
run --keep 5 --apply; code=$?
yes '[ "$code" = 0 ]' "exit 0 (got $code): $(tail -1 "$FIX/out")"
yes '[ ! -e "$FIX/root/berry-stage-0" ] && [ ! -e "$FIX/root/berry-stage-3" ]' "the four oldest stage directories are gone"
yes '[ -d "$FIX/root/berry-stage-4" ] && [ -d "$FIX/root/berry-stage-9" ]' "the five newest stay, the live release's among them — it takes no slot from the rest"
yes '[ ! -e "$FIX/root/deploy/berry-bot-0.2.70.new" ] && [ ! -e "$FIX/root/deploy/berry-bot-0.2.71.new" ] && [ -f "$FIX/root/deploy/berry-bot-0.2.72.new" ]' "staged binaries past the newest five are gone"
yes '[ ! -e "$FIX/usr/local/bin/berry-bot.bak.00" ] && [ -f "$FIX/usr/local/bin/berry-bot" ]' "binary backups past five are gone; the running binary stays"
yes '[ ! -e "$FIX/root/.berry-bot/berry.db.bak.00" ] && [ -f "$FIX/root/.berry-bot/berry.db.bak.05" ]' "database backups past five are gone"
yes '[ ! -e "$FIX/root/.berry-bot/hapi.db.bak.10" ] && [ ! -e "$FIX/root/.berry-bot/hapi.db.bak.16" ]' "database backups under the name the database had before its renaming count toward the same keep"
yes '[ ! -e "$FIX/root/.berry-bot/runtime/0.2.70" ] && [ ! -e "$FIX/root/.berry-bot/runtime/0.2.71" ] && [ -d "$FIX/root/.berry-bot/runtime/0.2.76" ]' "the tools of hub versions past the newest five are gone; the newest stay"
yes '[ ! -e "$FIX/etc/systemd/system/berry-hub.service.d/20-build-tag.conf.bak.pre-00" ]' "drop-in backups past five are gone"
yes '[ -d "$FIX/var/www/berry-web-024" ] && [ -d "$FIX/var/www/berry-web-028" ]' "the five newest web builds stay"
yes '[ -d "$FIX/var/www/berry-web-010" ] && [ -d "$FIX/var/www/berry-web-014" ]' "a web build nginx still answers from stays, however old"
yes '[ ! -e "$FIX/var/www/berry-web-020" ] && [ ! -e "$FIX/var/www/berry-web-023" ]' "web builds past the newest five that nginx does not serve are gone"
yes '[ -L "$FIX/var/www/berry-web-published/current" ] && [ -d "$FIX/var/www/berry-web-published/078-ccccccc" ] && [ -d "$FIX/var/www/berry-web-published/075-ddddddd" ]' "the published page and its directory stay whole"
yes '[ -d "$FIX/var/www/berry-ota/.incoming-fresh" ] && [ -d "$FIX/var/www/berry-ota/.incoming-old" ]' "the OTA mirror's staging is left alone unless it is asked for by name"
yes 'grep -q "nothing to remove" <(bash "$SCRIPT" --keep 5 --apply 2>&1)' "running it again finds nothing to do"

printf '\n--keep 2 takes the published builds too, never the one current names (which takes no slot from the rest)\n'
touch -t 202512230400 "$FIX/var/www/berry-web-published/077-bbbbbbb"; touch -t 202512230500 "$FIX/var/www/berry-web-published/078-ccccccc"
run --keep 2 --apply; code=$?
yes '[ "$code" = 0 ]' "exit 0 (got $code)"
yes '[ -d "$FIX/var/www/berry-web-published/077-bbbbbbb" ] && [ -d "$FIX/var/www/berry-web-published/076-aaaaaaa" ] && [ -d "$FIX/var/www/berry-web-published/078-ccccccc" ] && [ ! -d "$FIX/var/www/berry-web-published/075-ddddddd" ]' "the two newest builds besides the live one stay; the one before them goes"
yes '[ -d "$FIX/var/www/berry-web-027" ] && [ -d "$FIX/var/www/berry-web-028" ] && [ ! -d "$FIX/var/www/berry-web-024" ] && [ -d "$FIX/var/www/berry-web-010" ]' "the two newest web builds and every one nginx serves stay"

printf '\n--ota-staging puts the old staging of the OTA mirror on the list\n'
run --keep 5 --apply --ota-staging; code=$?
yes '[ "$code" = 0 ] && [ ! -e "$FIX/var/www/berry-ota/.incoming-old" ] && [ -d "$FIX/var/www/berry-ota/.incoming-fresh" ]' "the old unfinished download is gone; the fresh one is left alone (exit $code): $(tail -1 "$FIX/out")"

printf '\nsomething modified in the last hour is left alone, whatever its age among its kind\n'
mkdir -p "$FIX/root/berry-stage-fresh"; echo x > "$FIX/root/berry-stage-fresh/berry-bot"
touch -t 202512230000 "$FIX/root/berry-stage-fresh"
touch "$FIX/root/berry-stage-fresh/berry-bot"
run --keep 1 --apply; code=$?
yes '[ "$code" = 0 ] && [ -d "$FIX/root/berry-stage-fresh" ]' "a directory something wrote to in the last hour stays"

printf '\nthe tools of the release that is live stay, however old and however few are kept\n'
mkdir -p "$FIX/root/.berry-bot/runtime/0.2.60/bin"; echo x > "$FIX/root/.berry-bot/runtime/0.2.60/bin/rg"
$OLD "$FIX/root/.berry-bot/runtime/0.2.60/bin/rg" "$FIX/root/.berry-bot/runtime/0.2.60/bin"; touch -t 202512220000 "$FIX/root/.berry-bot/runtime/0.2.60"
# Its neighbour, a day newer and of a version nobody runs.
mkdir -p "$FIX/root/.berry-bot/runtime/0.2.61/bin"; echo x > "$FIX/root/.berry-bot/runtime/0.2.61/bin/rg"
$OLD "$FIX/root/.berry-bot/runtime/0.2.61/bin/rg" "$FIX/root/.berry-bot/runtime/0.2.61/bin"; touch -t 202512230000 "$FIX/root/.berry-bot/runtime/0.2.61"
printf 'version=0.2.60\nstage_dir=%s\n' "$FIX/root/berry-stage-9" > "$FIX/root/deploy/CURRENT"
run --keep 1 --apply; code=$?
yes '[ "$code" = 0 ] && [ -d "$FIX/root/.berry-bot/runtime/0.2.60" ] && [ -d "$FIX/root/.berry-bot/runtime/0.2.76" ] && [ ! -d "$FIX/root/.berry-bot/runtime/0.2.61" ]' "the live release's tools stay, a neighbour nobody runs goes, and the protected one takes no slot from the rest (exit $code): $(tail -1 "$FIX/out")"

printf '\na database backup and the -wal / -shm beside it are one backup: kept and removed whole, and one of them takes one slot\n'
# Seven backups as swap-hub.sh leaves them (2026-12-25 on the hub: the file, a -shm and a -wal), oldest first — older
# than the single-file backup the scenarios before left, so that one is the newest.
for i in 0 1 2 3 4 5 6; do
    for suffix in "" -shm -wal; do
        echo x > "$FIX/root/.berry-bot/berry.db.bak.set$i$suffix"
        case "$suffix" in "") m=0 ;; -shm) m=5 ;; -wal) m=9 ;; esac
        touch -t "2025122200$i$m" "$FIX/root/.berry-bot/berry.db.bak.set$i$suffix"
    done
done
run --keep 5
yes 'grep -q "db-backups: 8 found, past the newest 5: 3" "$FIX/out"' "eight backups are eight, not twenty-two files: $(grep 'db-backups:' "$FIX/out" | sed 's/^.*] //')"
yes 'grep -q "dry run: 3 items" "$FIX/out" && grep -qE "^ +3 db-backups$" "$FIX/out"' "three backups to remove are three items: $(grep 'dry run:' "$FIX/out" | sed 's/^.*] //')"
run --keep 5 --apply; code=$?
yes '[ "$code" = 0 ]' "exit 0 (got $code): $(tail -1 "$FIX/out")"
yes '[ ! -e "$FIX/root/.berry-bot/berry.db.bak.set0" ] && [ ! -e "$FIX/root/.berry-bot/berry.db.bak.set1-wal" ] && [ ! -e "$FIX/root/.berry-bot/berry.db.bak.set2-shm" ]' "the three oldest backups are gone whole — no -wal or -shm is left behind"
yes 'for s in 3 4 5 6; do [ -f "$FIX/root/.berry-bot/berry.db.bak.set$s" ] && [ -f "$FIX/root/.berry-bot/berry.db.bak.set$s-wal" ] && [ -f "$FIX/root/.berry-bot/berry.db.bak.set$s-shm" ] || exit 1; done' "the five newest stay whole"
yes '[ -f "$FIX/root/.berry-bot/berry.db.bak.06" ]' "a backup of a single file is one backup too"
printf 'and one whose -wal was written a moment ago is in use: past the keep, it stays whole and takes a slot\n'
# The -wal of set6 touched now, then a backup written after it: set6 is in use and the second newest, past the keep.
touch "$FIX/root/.berry-bot/berry.db.bak.set6-wal"; sleep 1
for suffix in "" -shm -wal; do echo x > "$FIX/root/.berry-bot/berry.db.bak.set7$suffix"; done
run --keep 1 --apply; code=$?
yes '[ "$code" = 0 ]' "exit 0 (got $code): $(tail -1 "$FIX/out")"
yes '[ -f "$FIX/root/.berry-bot/berry.db.bak.set7" ] && [ -f "$FIX/root/.berry-bot/berry.db.bak.set7-wal" ]' "the newest backup takes the one slot"
yes '[ -f "$FIX/root/.berry-bot/berry.db.bak.set6" ] && [ -f "$FIX/root/.berry-bot/berry.db.bak.set6-wal" ] && [ -f "$FIX/root/.berry-bot/berry.db.bak.set6-shm" ]' "the backup in use stays whole, past the keep"
yes '[ ! -e "$FIX/root/.berry-bot/berry.db.bak.set5" ] && [ ! -e "$FIX/root/.berry-bot/berry.db.bak.set5-wal" ] && [ ! -e "$FIX/root/.berry-bot/berry.db.bak.set5-shm" ] && [ ! -e "$FIX/root/.berry-bot/berry.db.bak.06" ]' "every other one goes whole"

printf '\n%s\n' "$( [ "$failures" -eq 0 ] && echo 'prune-hub.test.sh: every scenario held' || echo "prune-hub.test.sh: $failures FAILED" )"
[ "$failures" -eq 0 ]
