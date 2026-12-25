#!/usr/bin/env bash
#
# prune-hub.sh — what the hub host has piled up, and — only when asked twice — its removal.
#
# 2026-12-25: the hub's disk filled (80 GB, 100 %) and the hub was down for two and a half hours. Nothing on the host
# cleans up after itself: every release left a staged binary, a backed-up one, a web build's directory, a stage
# directory and a drop-in backup, and the nginx include carried fifty-seven web builds. This script lists them with
# their sizes and, with --apply, removes the ones past their keep count.
#
# What it never touches: the running binary; anything /root/deploy/CURRENT names (the release that is live and the
# stage it came from); any web build the nginx include still answers from; the published page and its directory;
# anything modified in the last hour; and anything that does not match a pattern below. Dry-run is the default:
# --apply is the second ask.
#
# A database backup is one item with the -wal and -shm beside it: pages can still be in the -wal, so a backup whose
# -wal is gone is not the backup that was made. The three are kept and removed together and take one slot. The first
# version counted each file (2026-12-25: on the hub, the newest five files were one whole backup and the sidecars of
# the next — applying it would have left a single complete backup and orphaned -wal files).
#
# One kind is left out unless it is asked for by name: the OTA mirror's staging (/var/www/berry-ota/.incoming-*).
# Nothing on the host serves it — the verifier that promoted it (berry-ota.service) has been disabled since
# 2026-12-16 — but CI stages two platforms there as deltas. Those are computed against the promoted directory of the
# mirror's current version (/var/www/berry-ota/<version>/, read from latest/ota.json; deploy/scripts/ota-distribute.py),
# not against a staging directory, and a missing staging only costs the next run a full transfer — checked 2026-12-25.
# --ota-staging puts the staging directories older than a day on the list.
#
# Usage: bash deploy/scripts/prune-hub.sh [--keep N] [--apply] [--ota-staging] [--quiet]
#        (PRUNE_ROOT prefixes every path, for the self-test)
#
set -euo pipefail

KEEP="${BERRY_DEPLOY_KEEP:-5}"
APPLY=0
OTA_STAGING=0
QUIET=0
while [ $# -gt 0 ]; do
    case "$1" in
        --keep) KEEP="${2:-}"; shift 2 ;;
        --apply) APPLY=1; shift ;;
        --ota-staging) OTA_STAGING=1; shift ;;
        --quiet) QUIET=1; shift ;;
        -h|--help) sed -n '3,28p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
        *) echo "prune-hub: unknown argument $1" >&2; exit 2 ;;
    esac
done
[[ "$KEEP" =~ ^[1-9][0-9]*$ ]] || { echo "prune-hub: --keep must be a positive whole number" >&2; exit 2; }

R="${PRUNE_ROOT:-}"
say() { [ "$QUIET" -eq 1 ] || printf '[prune-hub] %s\n' "$*"; }
human() { awk -v kib="$1" 'BEGIN { if (kib >= 1048576) printf "%.1fG", kib/1048576; else if (kib >= 1024) printf "%.1fM", kib/1024; else printf "%dK", kib }'; }

INC="$R/etc/nginx/berry-web-d3898d9.inc"
DEPLOY="$R/root/deploy"
BIN_DIR="$R/usr/local/bin"
DATA="$R/root/.berry-bot"
DROPINS="$R/etc/systemd/system/berry-hub.service.d"
WWW="$R/var/www"
PUBLISH="$WWW/berry-web-published"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/prune-hub-XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
PLAN="$WORK/plan"
: >"$PLAN"

# ---- what is protected ----------------------------------------------------------------------
PROTECTED="$WORK/protected"
: >"$PROTECTED"
{
    # The stage directory, the publish directory and the version of the live release.
    [ -f "$DEPLOY/CURRENT" ] && grep -E '^(stage_dir|publish_dir)=' "$DEPLOY/CURRENT" | cut -d= -f2- || true
    # The tools the live release unpacked at boot: regenerated if they go, but not while it runs.
    [ -f "$DEPLOY/CURRENT" ] && v="$(grep -E '^version=' "$DEPLOY/CURRENT" | head -1 | cut -d= -f2-)" && [ -n "$v" ] \
        && printf '%s\n' "$DATA/runtime/$v" || true
    # Every root the nginx include still answers from.
    [ -f "$INC" ] && awk '/root /{gsub(/;/,"",$2); print $2}' "$INC" || true
    # The published page's directory is protected as itself only — its builds are pruned like any others below.
    printf '%s\n' "$PUBLISH/current" "$BIN_DIR/berry-bot"
    [ -L "$PUBLISH/current" ] && readlink -f "$PUBLISH/current" || true
    [ -e "$BIN_DIR/berry-bot" ] && readlink -f "$BIN_DIR/berry-bot" || true
} | while IFS= read -r entry; do readlink -f "$entry" 2>/dev/null || printf '%s\n' "$entry"; done | sort -u >"$PROTECTED"

is_protected() {
    local want="$1" entry
    want="$(readlink -f "$want" 2>/dev/null || printf '%s\n' "$want")"
    [ "$want" = "$(readlink -f "$PUBLISH" 2>/dev/null || printf '%s\n' "$PUBLISH")" ] && return 0
    while IFS= read -r entry; do
        [ -n "$entry" ] || continue
        # Itself, something inside it — or the directory something protected lives in.
        if [ "$want" = "$entry" ] || case "$want" in "$entry"/*) true ;; *) false ;; esac \
            || case "$entry" in "$want"/*) true ;; *) false ;; esac; then
            return 0
        fi
    done <"$PROTECTED"
    return 1
}

size_of() { du -sk "$1" 2>/dev/null | cut -f1 | tr -d ' '; }

# The matches of a pattern past the newest $KEEP by modification time. Plan lines: <KiB>\t<kind>\t<path>.
add() {
    local kind="$1" pattern="$2" list="$WORK/list" path total removed=0
    # shellcheck disable=SC2086
    eval "ls -1dt $pattern 2>/dev/null" | sed '/^$/d' | grep -v -x -F "$PUBLISH" >"$list" || true
    total="$(wc -l <"$list" | tr -d ' ')"
    while IFS= read -r path; do
        # Only what may be removed counts toward the keep: a protected item takes no slot from the rest.
        is_protected "$path" && continue
        removed=$((removed + 1))
        [ "$removed" -gt "$KEEP" ] || continue
        # Something in it was written in the last hour: somebody may be using it right now. A directory's own time
        # says only when an entry was added, so for a directory its contents are asked.
        if [ -d "$path" ]; then
            [ -z "$(find "$path" -mindepth 1 -mmin -60 -print -quit 2>/dev/null)" ] || continue
        else
            [ -z "$(find "$path" -maxdepth 0 -mmin -60 2>/dev/null)" ] || continue
        fi
        printf '%s\t%s\t%s\t1\n' "$(size_of "$path")" "$kind" "$path" >>"$PLAN"
    done <"$list"
    say "$kind: $total found, past the newest $KEEP: $((total > KEEP ? total - KEEP : 0))"
}

# add, for files that only mean something together: $2 matches each file, and the files of one item share a name
# that ends in nothing, -wal, -shm or -journal. One item is as old as its newest file, protected when any of its files
# is, in use when any of its files was written in the last hour — and then it takes a slot and stays, as in add.
add_sets() {
    local kind="$1" pattern="$2" path base member total removed=0 first member_file
    local groups="$WORK/groups"
    : >"$groups"
    local list="$WORK/set-list"
    # ls sorts by time, newest first: an item's first appearance is at its newest file.
    # shellcheck disable=SC2086
    eval "ls -1dt $pattern 2>/dev/null" | sed '/^$/d' >"$list" || true
    while IFS= read -r path; do
        base="$(printf '%s\n' "$path" | sed -E 's/-(wal|shm|journal)$//')"
        grep -qxF -- "$base" "$groups" || printf '%s\n' "$base" >>"$groups"
    done <"$list"
    total="$(wc -l <"$groups" | tr -d ' ')"
    while IFS= read -r base; do
        for member in "$base" "$base-wal" "$base-shm" "$base-journal"; do
            [ -e "$member" ] && is_protected "$member" && continue 2
        done
        removed=$((removed + 1))
        [ "$removed" -gt "$KEEP" ] || continue
        for member in "$base" "$base-wal" "$base-shm" "$base-journal"; do
            [ -e "$member" ] && [ -n "$(find "$member" -maxdepth 0 -mmin -60 2>/dev/null)" ] && continue 2
        done
        first=1
        for member_file in "$base" "$base-wal" "$base-shm" "$base-journal"; do
            [ -e "$member_file" ] || continue
            printf '%s\t%s\t%s\t%s\n' "$(size_of "$member_file")" "$kind" "$member_file" "$first" >>"$PLAN"
            first=0
        done
    done <"$groups"
    say "$kind: $total found, past the newest $KEEP: $((total > KEEP ? total - KEEP : 0))"
}

add stage-dirs       "$R/root/berry-stage-*"
add staged-binaries  "$DEPLOY/*.new"
add deploy-backups   "$DEPLOY/*.bak-*"
add bin-backups      "$BIN_DIR/*.bak.*"
# Database backups, under whichever name the database had: swap-hub.sh leaves one a release, and they are all one kind.
add_sets db-backups  "$DATA/*.db.bak.*"
# The tools (difft, ripgrep) each hub version unpacks at boot: 164 MB a version, written again whenever it boots.
add hub-runtime      "$DATA/runtime/*"
add dropin-backups   "$DROPINS/*.bak.*"
add include-backups  "$R/etc/nginx/berry-web-*.inc.bak-*"
add web-receipts     "$R/root/swap-web-*-RECEIPT.txt"
# Web builds nginx no longer answers from (the include keeps six now; it carried fifty-seven).
add web-builds       "$WWW/berry-web-[0-9]*"
add published-builds "$PUBLISH/*"
# A mirror download that never finished: a day old, it is nobody's — but only on request (see above).
if [ "$OTA_STAGING" -eq 1 ]; then
    while IFS= read -r path; do
        is_protected "$path" && continue
        printf '%s\t%s\t%s\t1\n' "$(size_of "$path")" "ota-incoming" "$path" >>"$PLAN"
    done < <(find "$WWW/berry-ota" -maxdepth 1 -name '.incoming-*' -mtime +1 2>/dev/null || true)
    say "ota-staging: listed because --ota-staging was given; nothing on this host serves it, but CI's deltas may be computed against it"
fi

total_kib=0
count=0
while IFS=$'\t' read -r kib _ _ item; do total_kib=$((total_kib + kib)); count=$((count + item)); done <"$PLAN"
if [ "$count" -eq 0 ]; then
    say "nothing to remove"
    exit 0
fi

if [ "$APPLY" -eq 0 ]; then
    say "dry run: $count items, $(human "$total_kib"). The largest:"
    sort -rn "$PLAN" | head -15 | while IFS=$'\t' read -r kib kind path _; do
        printf '  %6s  %-17s %s\n' "$(human "$kib")" "$kind" "${path#"$R"}"
    done
    say "by kind:"
    awk -F'\t' '$4 { n[$2]++ } END { for (kind in n) printf "%8d %s\n", n[kind], kind }' "$PLAN" | sort -rn | sed 's/^/  /'
    say "nothing was removed. Run again with --apply to remove exactly these."
    exit 0
fi

say "applying: $count items, $(human "$total_kib")"
removed_kib=0 failed=0
while IFS=$'\t' read -r kib _ path _; do
    if [ -e "$path" ] || [ -L "$path" ]; then
        if rm -rf -- "$path"; then removed_kib=$((removed_kib + kib)); else
            printf '[prune-hub] could not remove %s\n' "$path" >&2; failed=$((failed + 1))
        fi
    fi
done <"$PLAN"
say "removed $(human "$removed_kib"); $failed could not be removed"
[ "$failed" -eq 0 ]
