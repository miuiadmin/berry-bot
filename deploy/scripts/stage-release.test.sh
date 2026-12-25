#!/usr/bin/env bash
#
# stage-release.test.sh — the self-test for `stage-release.sh`.
#
# Nothing leaves this machine: curl serves a release from a directory, ssh runs what it is given on this machine
# under a prefix (so the script's host part is run for real, on a tree), and the tag is an annotated one in a
# repository made here. What has to hold is what the night of 2026-12-25 lacked: a file is named by the commit CI
# built, both of its hashes are checked against something that did not come with it, and nothing is sent anywhere
# before that holds.
# Run: bash deploy/scripts/stage-release.test.sh        (exit 0 = every scenario held)
# shellcheck disable=SC2016,SC2034
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly HERE
readonly SCRIPT="$HERE/stage-release.sh"
readonly REPO_SLUG="berry/berry-bot"
readonly ARCHIVE="berry-bot-linux-x64-baseline-0.2.79.tar.gz"

failures=0
pass() { printf '  ok   %s\n' "$1"; }
fail() { printf '  FAIL %s\n' "$1"; failures=$((failures + 1)); }
yes() { if eval "$1"; then pass "$2"; else fail "$2"; fi; }
G() { git -C "$FIX/repo" "$@"; }
# The permission bits in octal. Not `stat`: BSD's and GNU's take different flags, and "try one, fall back on the other"
# is not enough — GNU's `stat -f` is file-system mode, which prints a summary and then fails (2026-12-25, the same
# mistake as deploy-release.sh's lock). python3 is what the script under test already needs.
mode_of() { python3 -c 'import os, sys; print("%o" % (os.stat(sys.argv[1]).st_mode & 0o777))' "$1"; }
sha_of() {
    if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
    else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

FIX=""
setup() {
    [ -z "$FIX" ] || rm -rf "$FIX"
    FIX="$(mktemp -d "${TMPDIR:-/tmp}/stage-release-test.XXXXXX")" || exit 1
    mkdir -p "$FIX/bin" "$FIX/release/src" "$FIX/remote/root/deploy" "$FIX/work" || exit 1
    export PATH="$FIX/bin:$PATH"
    export FAKE_FIX="$FIX" BERRY_STAGE_ROOT_PREFIX="$FIX/remote" FAKE_CORRUPT=0
    export BERRY_STAGE_REPO_DIR="$FIX/repo" BERRY_STAGE_MAIN_REF=refs/heads/main
    # A user's git configuration (signing, hooks) is no part of this test.
    export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null GIT_ALLOW_PROTOCOL=file
    cat > "$FIX/bin/curl" <<'STUB'
#!/usr/bin/env bash
# curl as stage-release.sh uses it. Serves $FAKE_RELEASE by file name. Anonymous answers are 200 unless
# FAKE_PRIVATE says the release is private: then only a request that carries the token — on stdin, in a curl config —
# gets the file. The token in an argument is a failure of the script, and is written down as one.
out="" url="" on_stdin=0
while [ $# -gt 0 ]; do
    case "$1" in
        -o|-w|-H|--retry|--retry-delay|--connect-timeout|--max-time) [ "$1" = -o ] && out="$2"; shift 2 ;;
        --config) [ "$2" = - ] && on_stdin=1; shift 2 ;;
        -*) shift ;;
        *) url="$1"; shift ;;
    esac
done
name="${url##*/}"
printf '%s\n' "$url" >> "$FAKE_FIX/downloads"
case " $* " in *Authorization*) : > "$FAKE_FIX/token_in_argv" ;; esac
code=200
if [ "${FAKE_PRIVATE:-0}" -eq 1 ]; then
    code=404
    if [ "$on_stdin" = 1 ] && grep -q "^header = \"Authorization: Bearer ${FAKE_TOKEN}\"$" /dev/stdin; then code=200; fi
fi
if [ "$code" = 200 ] && [ -f "$FAKE_FIX/release/$name" ]; then
    cp "$FAKE_FIX/release/$name" "$out"
    case "$name" in berry-bot-*) [ "${FAKE_CORRUPT:-0}" -eq 0 ] || printf 'changed on the way' >> "$out" ;; esac
    echo 200
else
    echo 404
fi
STUB
    cat > "$FIX/bin/ssh" <<'STUB'
#!/usr/bin/env bash
# ssh as stage-release.sh uses it: `-F cfg host command…`, run here under $BERRY_STAGE_ROOT_PREFIX, and recorded.
# With no prefix it runs nothing: an absolute path unprefixed would be a real one.
[ -n "${BERRY_STAGE_ROOT_PREFIX:-}" ] || { echo "ssh stub: no prefix, refusing to run anything" >&2; exit 97; }
args=()
while [ $# -gt 0 ]; do
    case "$1" in -F|-o) shift 2 ;; *) args+=("$1"); shift ;; esac
done
set -- "${args[@]}"
shift
printf 'ssh %s\n' "$*" >> "$FAKE_FIX/ssh.calls"
if [ "$1" = bash ] && [ "$2" = -s ] && [ "$3" = -- ]; then
    # The script on stdin puts the prefix in front of every path itself, as it would on the host.
    shift 3
    exec bash -s -- "$@"
fi
if [ "${1%% *}" = tar ]; then
    dir="$(printf '%s' "$1" | sed -E "s/^tar -C '([^']+)' -xf -\$/\1/")"
    exec tar -C "$BERRY_STAGE_ROOT_PREFIX$dir" -xf -
fi
prefixed=()
for arg in "$@"; do case "$arg" in /*) prefixed+=("$BERRY_STAGE_ROOT_PREFIX$arg") ;; *) prefixed+=("$arg") ;; esac; done
exec "${prefixed[@]}"
STUB
    cat > "$FIX/bin/gh" <<'STUB'
#!/bin/sh
# gh as stage-release.sh asks it for a token: FAKE_TOKEN when a scenario has one, nothing otherwise.
[ -n "${FAKE_TOKEN:-}" ] || exit 1
printf '%s\n' "$FAKE_TOKEN"
STUB
    chmod +x "$FIX/bin/curl" "$FIX/bin/ssh" "$FIX/bin/gh"
    # The release: an archive holding an executable, and the checksums beside it.
    printf '#!/bin/sh\necho "berry-bot version: 0.2.79 (api v1)"\n' > "$FIX/release/src/berry-bot"; chmod +x "$FIX/release/src/berry-bot"
    tar -czf "$FIX/release/$ARCHIVE" -C "$FIX/release/src" berry-bot
    printf '%064d  berry-bot-darwin-arm64-0.2.79.tar.gz\n' 0 > "$FIX/release/checksums.sha256"
    printf '%s  %s\n' "$(sha_of "$FIX/release/$ARCHIVE")" "$ARCHIVE" >> "$FIX/release/checksums.sha256"
    # The repository: main carries version 0.2.79, tagged with an annotated tag.
    git init -q -b main "$FIX/repo"
    mkdir -p "$FIX/repo/cli"
    echo '{"name":"berry-bot","version":"0.2.79"}' > "$FIX/repo/cli/package.json"
    G add -A
    G -c user.name=t -c user.email=t@example.invalid -c commit.gpgsign=false commit -qm "0.2.79"
    G -c user.name=t -c user.email=t@example.invalid tag -a v0.2.79 -m "release 0.2.79"
    # What the host has: a swap-hub.sh of another day, and the prune-hub.sh of this release.
    echo "# an older swap-hub.sh" > "$FIX/remote/root/deploy/swap-hub.sh"
    cp "$HERE/prune-hub.sh" "$FIX/remote/root/deploy/prune-hub.sh"
    : > "$FIX/downloads"
    rm -f "$FIX/ssh.calls"
    STAGED="$FIX/remote/root/berry-stage-v0.2.79"
    COMMIT="$(G rev-parse 'v0.2.79^{commit}')"
    TAG_OBJECT="$(G rev-parse v0.2.79)"
    EXE_SHA="$(sha_of "$FIX/release/src/berry-bot")"
    ARCHIVE_SHA="$(sha_of "$FIX/release/$ARCHIVE")"
}

run() { bash "$SCRIPT" --version 0.2.79 --host hubtest --repo "$REPO_SLUG" --deploy-dir /root/deploy \
    --work-dir "$FIX/work" "$@" > "$FIX/out" 2>&1; }

# ---------------------------------------------------------------- the release, from its tag to the host
printf 'a release goes from its tag to the host, named by what CI built\n'
setup
run --ssh-config "$FIX/ssh-config"; code=$?
yes '[ "$code" = 0 ]' "exit 0 (got $code): $(tail -3 "$FIX/out" | tr '\n' ' ')"
yes 'grep -qx "commit=$COMMIT" "$FIX/work/upload/PROVENANCE.txt" && grep -qx "tag_object=$TAG_OBJECT" "$FIX/work/upload/PROVENANCE.txt" && grep -qx "source=ci" "$FIX/work/upload/PROVENANCE.txt"' "PROVENANCE names the commit the tag points to, the annotated tag's own object, and CI"
yes 'grep -qx "archive_sha256=$ARCHIVE_SHA" "$FIX/work/upload/PROVENANCE.txt" && grep -qx "executable_sha256=$EXE_SHA" "$FIX/work/upload/PROVENANCE.txt"' "both hashes: the archive against checksums.sha256, the executable as extracted"
yes '[ "$(wc -l < "$FIX/downloads" | tr -dc 0-9)" = 2 ] && grep -q "^https://github.com/$REPO_SLUG/releases/download/v0.2.79/checksums.sha256$" "$FIX/downloads" && grep -q "^https://github.com/$REPO_SLUG/releases/download/v0.2.79/$ARCHIVE$" "$FIX/downloads"' "exactly the archive and the checksums were downloaded, from the release"
yes '[ -x "$STAGED/berry-bot" ] && [ "$(sha_of "$STAGED/berry-bot")" = "$EXE_SHA" ] && [ "$(ls -A "$STAGED" | wc -l | tr -dc 0-9)" = 3 ]' "the host holds the executable — executable, and the same bytes"
yes '[ -f "$STAGED/PROVENANCE.txt" ] && [ -f "$STAGED/$ARCHIVE" ] && [ -z "$(ls -d "$STAGED"/.incoming-* 2>/dev/null)" ] && [ "$(mode_of "$STAGED")" = 700 ]' "its archive and provenance beside it, nothing left half-way, the directory closed to others"
yes 'for s in deploy-release.sh swap-hub.sh swap-web.sh prune-hub.sh verify-candidate.py acceptance-restart.sh check-cutover.py; do [ -f "$FIX/remote/root/deploy/$s" ] || exit 1; done' "the seven scripts a release on the host is made of are there"
yes 'cmp -s "$HERE/swap-hub.sh" "$FIX/remote/root/deploy/swap-hub.sh" && ls "$FIX/remote/root/deploy/" | grep -q "^swap-hub.sh.bak-" && grep -q "an older swap-hub.sh" "$FIX/remote/root/deploy/"swap-hub.sh.bak-*' "a script that differs is replaced, the one that was there kept beside it"
yes '! ls "$FIX/remote/root/deploy/" | grep -q "^prune-hub.sh.bak-"' "a script that is the same is not backed up"
yes '[ -x "$FIX/remote/root/deploy/deploy-release.sh" ] && [ -x "$FIX/remote/root/deploy/swap-hub.sh" ]' "the shell scripts are executable there"
yes '[ "$(wc -l < "$FIX/ssh.calls" | tr -d " ")" = 3 ]' "three calls to the host: make room, one stream, finish"
yes 'grep -q "look first, then deploy" "$FIX/out" && grep -q "^  ssh -F $FIX/ssh-config hubtest bash /root/deploy/deploy-release.sh --version 0.2.79 --dry-run$" "$FIX/out"' "it says what to look at first, through the ssh config it was given"
# The fixture is named as CI names the real one, and this line keeps the two together: on 2026-12-25 the script looked
# for `…-v0.2.79.tar.gz` and the release had `…-0.2.79.tar.gz` — every scenario here held, and the first real run got 404.
yes 'grep -qF "berry-bot-\$platform-\$VERSION.tar.gz" "$HERE/../../.github/workflows/build.yml"' "CI still names the archive as this script looks for it: berry-bot-<platform>-<version>.tar.gz"

printf '\nnothing is sent anywhere before the hashes hold\n'
setup; FAKE_CORRUPT=1 run; code=$?
yes '[ "$code" = 3 ] && [ ! -e "$FIX/ssh.calls" ] && grep -q "checksums.sha256 says" "$FIX/out"' "an archive that is not what checksums.sha256 says (exit $code): $(tail -2 "$FIX/out" | tr '\n' ' ')"
setup; grep -v "$ARCHIVE" "$FIX/release/checksums.sha256" > "$FIX/release/other" && mv "$FIX/release/other" "$FIX/release/checksums.sha256"
run; code=$?
yes '[ "$code" = 3 ] && [ ! -e "$FIX/ssh.calls" ] && grep -q "has no line for" "$FIX/out"' "checksums with no line for the archive (exit $code)"
setup; rm "$FIX/release/$ARCHIVE"
run; code=$?
yes '[ "$code" = 3 ] && [ ! -e "$FIX/ssh.calls" ] && grep -q "answered 404" "$FIX/out"' "a release without the archive (exit $code)"

printf '\na private release is had with the token gh has — which travels on stdin, in no argument\n'
setup
FAKE_PRIVATE=1 FAKE_TOKEN=ghp_aFakeTokenForTheSelfTest00000000000000 run; code=$?
yes '[ "$code" = 0 ] && [ ! -e "$FIX/token_in_argv" ]' "the token reached curl through its config, and in no argument list (exit $code): $(tail -2 "$FIX/out" | tr '\n' ' ' | cut -c1-120)"
yes '[ "$(wc -l < "$FIX/downloads" | tr -dc 0-9)" = 4 ]' "each file was asked for twice: without the token first, then with it"

printf '\nthe tag has to be the release\n'
setup; bash "$SCRIPT" --version 0.2.80 --host hubtest --repo "$REPO_SLUG" --work-dir "$FIX/work" > "$FIX/out" 2>&1; code=$?
yes '[ "$code" = 2 ] && [ ! -e "$FIX/ssh.calls" ] && grep -q "no tag v0.2.80" "$FIX/out"' "no such tag (exit $code)"
setup
G checkout -q -b side
echo '{"name":"berry-bot","version":"0.2.80"}' > "$FIX/repo/cli/package.json"
G add -A; G -c user.name=t -c user.email=t@example.invalid -c commit.gpgsign=false commit -qm "0.2.80 on a side branch"
G -c user.name=t -c user.email=t@example.invalid tag -a v0.2.80 -m "side"
bash "$SCRIPT" --version 0.2.80 --host hubtest --repo "$REPO_SLUG" --work-dir "$FIX/work" > "$FIX/out" 2>&1; code=$?
yes '[ "$code" = 2 ] && [ ! -e "$FIX/ssh.calls" ] && grep -q "v0.2.80 is not on refs/heads/main" "$FIX/out"' "a tag on no branch of main's line (exit $code)"
setup
G checkout -q -b other
echo '{"name":"berry-bot","version":"0.2.81"}' > "$FIX/repo/cli/package.json"
G add -A; G -c user.name=t -c user.email=t@example.invalid -c commit.gpgsign=false commit -qm "0.2.81"
G tag v0.2.80
G checkout -q main; G merge -q --ff-only other
bash "$SCRIPT" --version 0.2.80 --host hubtest --repo "$REPO_SLUG" --work-dir "$FIX/work" > "$FIX/out" 2>&1; code=$?
yes '[ "$code" = 2 ] && [ ! -e "$FIX/ssh.calls" ] && grep -q "carries version 0.2.81, not 0.2.80" "$FIX/out"' "a tag whose tree carries another version (exit $code)"

printf '\nwithout --repo, the repository is read off origin\n'
setup
G remote add origin https://github.com/berry/berry-bot.git
bash "$SCRIPT" --version 0.2.79 --host hubtest --work-dir "$FIX/work" > "$FIX/out" 2>&1; code=$?
yes '[ "$code" = 0 ] && grep -qx "https://github.com/$REPO_SLUG/releases/download/v0.2.79/$ARCHIVE" "$FIX/downloads"' "an origin ending in .git names the repository without it (exit $code): $(tail -1 "$FIX/out" | cut -c1-110)"
setup
G remote add origin git@github.com:berry/berry-bot.git
bash "$SCRIPT" --version 0.2.79 --host hubtest --work-dir "$FIX/work" > "$FIX/out" 2>&1; code=$?
yes '[ "$code" = 0 ] && grep -qx "https://github.com/$REPO_SLUG/releases/download/v0.2.79/$ARCHIVE" "$FIX/downloads"' "and so does an ssh origin (exit $code)"
setup
G remote add origin https://git.example.com/berry/berry-bot.git
bash "$SCRIPT" --version 0.2.79 --host hubtest --work-dir "$FIX/work" > "$FIX/out" 2>&1; code=$?
yes '[ "$code" = 2 ] && [ ! -e "$FIX/ssh.calls" ] && grep -q "could not tell the GitHub repository from origin; pass --repo" "$FIX/out"' "another host is refused, and the way out is said (exit $code)"

printf '\n--dry-run, and no ssh config\n'
setup; run --dry-run; code=$?
yes '[ "$code" = 0 ] && [ -f "$FIX/work/upload/PROVENANCE.txt" ] && [ ! -e "$FIX/ssh.calls" ] && grep -q "dry run — nothing was sent" "$FIX/out"' "downloaded, verified, provenance written; no host touched (exit $code)"
setup; run; code=$?
yes '[ "$code" = 0 ] && grep -q "^  ssh hubtest bash /root/deploy/deploy-release.sh --version 0.2.79$" "$FIX/out"' "without an ssh config the next commands use the user's own (exit $code)"

rm -rf "$FIX"
printf '\n%s\n' "$( [ "$failures" -eq 0 ] && echo 'stage-release.test.sh: every scenario held' || echo "stage-release.test.sh: $failures FAILED" )"
[ "$failures" -eq 0 ]
