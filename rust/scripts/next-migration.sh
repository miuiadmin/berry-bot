#!/usr/bin/env bash
# Berry 2.2 `2.2-W0-08` migration number allocator (single source for MAX+1).
#
#   bash rust/scripts/next-migration.sh                 # print next number, e.g. 0048
#   bash rust/scripts/next-migration.sh feature_name    # print full path NNNN_feature_name.sql
#   bash rust/scripts/next-migration.sh --create NAME   # create the file from a safe template
#   bash rust/scripts/next-migration.sh --self-test     # verify allocation and validation
#
# Rebase-safe allocation: the next number is always 0001 + the current highest
# version in rust/crates/berry-store/migrations (gaps are allowed and never
# reused blindly above the maximum). Run this right before creating a migration
# and rerun after a rebase/merge if another branch landed a migration first.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEFAULT_DIR="$SCRIPT_DIR/../crates/berry-store/migrations"

usage() {
    sed -n '2,13p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

next_version() {
    local dir="$1"
    [ -d "$dir" ] || { echo "FAIL: migration directory missing: $dir" >&2; return 1; }
    local max=0 count=0 file base digits ver
    shopt -s nullglob
    for file in "$dir"/*.sql; do
        count=$((count + 1))
        base="$(basename "$file")"
        if [[ "$base" =~ ^([0-9]{4})_[a-z0-9_]+\.sql$ ]]; then
            digits="${BASH_REMATCH[1]}"
            ver=$((10#$digits))
            if [ "$ver" -gt "$max" ]; then max=$ver; fi
        else
            echo "FAIL: existing migration has non-standard name: $base" >&2
            return 1
        fi
    done
    shopt -u nullglob
    printf '%04d\n' $((max + 1))
}

self_test() (
    set -euo pipefail
    tmp="$(mktemp -d "${TMPDIR:-/tmp}/berry-next-migration.XXXXXX")"
    trap 'rm -rf "$tmp"' EXIT
    : > "$tmp/0001_init.sql"
    : > "$tmp/0003_later.sql"
    got="$(bash "${BASH_SOURCE[0]}" --dir "$tmp")"
    [ "$got" = "0004" ] || { echo "FAIL: self-test expected 0004, got $got" >&2; exit 1; }
    path="$(bash "${BASH_SOURCE[0]}" --dir "$tmp" new_table)"
    [[ "$path" == */0004_new_table.sql ]] || { echo "FAIL: self-test path $path" >&2; exit 1; }
    [ ! -e "$path" ] || { echo "FAIL: dry-run created file" >&2; exit 1; }
    bash "${BASH_SOURCE[0]}" --dir "$tmp" --create new_table >/dev/null
    [ -f "$path" ] || { echo "FAIL: --create did not create $path" >&2; exit 1; }
    if bash "${BASH_SOURCE[0]}" --dir "$tmp" "Bad-Name" >/dev/null 2>&1; then
        echo "FAIL: invalid migration name accepted" >&2
        exit 1
    fi
    echo "ok: next-migration self-test passed (0004 allocation, dry-run, --create, invalid name rejected)"
)

DIR="$DEFAULT_DIR"
CREATE=0
SELF=0
PASSTHRU=()
while [ "$#" -gt 0 ]; do
    case "$1" in
        --self-test) SELF=1; shift ;;
        --dir) [ "$#" -ge 2 ] || { usage >&2; exit 2; }; DIR="$2"; shift 2 ;;
        --create) CREATE=1; shift ;;
        -h|--help) usage; exit 0 ;;
        --) shift; PASSTHRU+=("$@"); break ;;
        -*) echo "next-migration: unknown option: $1" >&2; usage >&2; exit 2 ;;
        *) PASSTHRU+=("$1"); shift ;;
    esac
done

if [ "$SELF" -eq 1 ]; then
    self_test
    exit 0
fi

DIR="$(cd "$DIR" && pwd)"
NAME=""
if [ "${#PASSTHRU[@]}" -gt 0 ]; then NAME="${PASSTHRU[0]}"; fi
NUMBER="$(next_version "$DIR")"
if [ -z "$NAME" ]; then
    echo "$NUMBER"
    exit 0
fi
if ! [[ "$NAME" =~ ^[a-z0-9_]+$ ]]; then
    echo "FAIL: migration name must be lowercase snake_case (got: $NAME)" >&2
    exit 2
fi
TARGET="$DIR/${NUMBER}_${NAME}.sql"
if [ "$CREATE" -eq 1 ]; then
    if [ -e "$TARGET" ]; then
        echo "FAIL: migration already exists: $TARGET" >&2
        exit 1
    fi
    printf -- '-- %s_%s.sql\n-- Created by rust/scripts/next-migration.sh; additive only, never edit an applied migration.\n' "$NUMBER" "$NAME" > "$TARGET"
fi
echo "$TARGET"
