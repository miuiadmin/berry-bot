#!/usr/bin/env bash
# Berry 2.2 `2.2-W0-08`/L-07 merge-swallow guard.
#
# Detects a merge commit that silently deletes files added within the last 24
# hours (or net-deletes lines in such files) without a `Revert` declaration in
# the merge message. Multi-agent parallel branches must not swallow each
# other's fresh work; an intentional revert must say so.
#
#   bash rust/scripts/check-merge-swallow.sh              # inspect HEAD if merge commit
#   bash rust/scripts/check-merge-swallow.sh --head HEAD  # inspect a specific merge commit
#   bash rust/scripts/check-merge-swallow.sh --self-test  # sandbox repo proof (deletion fails, Revert passes)
set -euo pipefail
SCRIPT_PATH="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/$(basename "${BASH_SOURCE[0]}")"

usage() {
    sed -n '2,11p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

HEAD_REV="HEAD"
SELF=0
while [ "$#" -gt 0 ]; do
    case "$1" in
        --self-test) SELF=1; shift ;;
        --head) [ "$#" -ge 2 ] || { usage >&2; exit 2; }; HEAD_REV="$2"; shift 2 ;;
        -h|--help) usage; exit 0 ;;
        *) echo "check-merge-swallow: unknown argument: $1" >&2; usage >&2; exit 2 ;;
    esac
done

check_head() {
    local head="$1"
    if ! git rev-parse --verify -q "${head}^2" >/dev/null; then
        echo "ok: [merge-swallow] $head is not a merge commit; skipped"
        return 0
    fi
    local message
    message="$(git log -1 --format=%B "$head")"
    if grep -qi 'revert' <<<"$message"; then
        echo "ok: [merge-swallow] $head declares a Revert; allowed"
        return 0
    fi
    local base head_time cutoff
    base="$(git rev-parse "${head}^1")"
    head_time="$(git show -s --format=%ct "$head")"
    cutoff=$((head_time - 86400))
    local bad=0
    # Files freshly added (within 24h before the merge) anywhere in the merge
    # history: if the merged tree no longer has one, it was swallowed.
    while IFS= read -r path; do
        [ -n "${path:-}" ] || continue
        if ! git cat-file -e "$head:$path" 2>/dev/null; then
            echo "FAIL: [merge-swallow] merge $head deleted recent file $path (added within 24h)" >&2
            bad=1
            continue
        fi
        # Net-deletion of lines in a recent file against whichever parent
        # carried it (a merge resolution that drops newly added fields/lines).
        local parent
        for parent in "${head}^1" "${head}^2"; do
            if ! git cat-file -e "$parent:$path" 2>/dev/null; then
                continue
            fi
            local stat added deleted
            stat="$(git diff --numstat "$parent" "$head" -- "$path" | head -1)"
            [ -n "$stat" ] || continue
            added="$(awk '{print $1}' <<<"$stat")"
            deleted="$(awk '{print $2}' <<<"$stat")"
            if [ "$added" != "-" ] && [ "$deleted" != "-" ] && [ "$deleted" -gt "$added" ]; then
                echo "FAIL: [merge-swallow] merge $head net-deleted $((deleted - added)) line(s) from recent file $path (added within 24h)" >&2
                bad=1
            fi
        done
    done < <(git log --since="@${cutoff}" --until="@$((head_time + 1))" --format= --name-only --diff-filter=A --full-history "$head" | sort -u)
    if [ "$bad" -ne 0 ]; then
        echo "  if intentional, include 'Revert' in the merge commit message." >&2
        return 1
    fi
    echo "ok: [merge-swallow] no recent work swallowed by merge $head"
    return 0
}

self_test() (
    set -euo pipefail
    tmp="$(mktemp -d "${TMPDIR:-/tmp}/berry-swallow.XXXXXX")"
    trap 'rm -rf "$tmp"' EXIT
    git -C "$tmp" init -q -b main
    git -C "$tmp" config user.email test@example.com
    git -C "$tmp" config user.name Test
    printf 'base\n' > "$tmp/base.txt"
    git -C "$tmp" add base.txt
    git -C "$tmp" commit -q -m base
    git -C "$tmp" checkout -q -b feature
    printf 'fresh work\n' > "$tmp/fresh.txt"
    git -C "$tmp" add fresh.txt
    git -C "$tmp" commit -q -m 'fresh feature'
    git -C "$tmp" checkout -q main
    printf 'main\n' >> "$tmp/base.txt"
    git -C "$tmp" add base.txt
    git -C "$tmp" commit -q -m main
    git -C "$tmp" merge --no-commit --no-ff feature >/dev/null
    git -C "$tmp" rm -q -f fresh.txt
    git -C "$tmp" commit -q -m 'merge feature'
    if (cd "$tmp" && bash "$SCRIPT_PATH" --head HEAD) >/dev/null 2>&1; then
        echo "FAIL: self-test: swallowed fresh file was allowed" >&2
        exit 1
    fi
    git -C "$tmp" commit -q --amend -m 'merge feature (Revert fresh work)'
    (cd "$tmp" && bash "$SCRIPT_PATH" --head HEAD) >/dev/null
    echo "ok: check-merge-swallow self-test passed (recent deletion blocked; Revert message allowed)"
)

if [ "$SELF" -eq 1 ]; then
    self_test
    exit 0
fi

ROOT="$(git rev-parse --show-toplevel 2>/dev/null || true)"
[ -n "$ROOT" ] || { echo "check-merge-swallow: not inside a git repository" >&2; exit 1; }
cd "$ROOT"
check_head "$HEAD_REV"
