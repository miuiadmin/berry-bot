#!/usr/bin/env bash
#
# stage-release.sh — put a CI-built release on the hub host, verified, saying where it came from.
#
# 2026-12-25: the production hub ran a binary that was compiled on a workstation and swapped in under the
# release's tag; nobody could tell from the host, because /health named only the tag and nothing recorded who
# built the file or which commit it was. Downloading, hashing and uploading were a person typing.
#
# What this script is, in order:
#   1. the tag exists here and names a commit that is on main, and that commit's version is the one asked for;
#   2. the release's platform archive and checksums.sha256 are downloaded from the GitHub release into a fresh
#      directory (the hub host cannot reach github.com; this machine can);
#   3. the archive's SHA-256 is the one on checksums.sha256; the executable inside is extracted — never run —
#      and hashed;
#   4. PROVENANCE.txt says which commit CI built (and the tag's own object, when the tag is annotated), both
#      hashes, when, from where;
#   5. the archive, the provenance and the deploy scripts of this release go to the host in one stream;
#   6. on the host the archive is hashed again, extracted, the executable hashed, and a deploy script that
#      differs from the one there is backed up beside it before it is replaced.
#
# deploy-release.sh on the host then reads PROVENANCE.txt and holds the hub to it.
#
# Usage:
#   deploy/scripts/stage-release.sh --version 0.2.79 [--host hub] [--ssh-config PATH] [--platform linux-x64-baseline]
#        [--repo owner/name] [--stage-dir /root/berry-stage-v0.2.79] [--deploy-dir /root/deploy] [--work-dir DIR]
#        [--keep-work] [--dry-run]
#   --ssh-config   a private ssh config to use instead of the user's (the hub is reached through a jump host).
#   --dry-run      download, verify and write PROVENANCE.txt; touch no host.
#
# Exit: 0 staged (or dry run done) · 2 refused · 3 the download or a hash was not what it should be · 4 the
# host could not be reached or what arrived there was not what left here.
#
set -euo pipefail

VERSION=""
HOST="hub"
SSH_CONFIG=""
PLATFORM="linux-x64-baseline"
REPO=""
STAGE_DIR=""
DEPLOY_DIR="/root/deploy"
WORK=""
KEEP_WORK=0
DRY_RUN=0
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Where the tag is looked up and what "on main" means; the self-test points both at a repository it makes.
REPO_DIR="${BERRY_STAGE_REPO_DIR:-$HERE/../..}"
MAIN_REF="${BERRY_STAGE_MAIN_REF:-origin/main}"

usage() { sed -n '3,32p' "$0" | sed 's/^# \{0,1\}//'; exit "${1:-1}"; }
while [ $# -gt 0 ]; do
    case "$1" in
        --version) VERSION="${2:-}"; shift 2 ;;
        --host) HOST="${2:-}"; shift 2 ;;
        --ssh-config) SSH_CONFIG="${2:-}"; shift 2 ;;
        --platform) PLATFORM="${2:-}"; shift 2 ;;
        --repo) REPO="${2:-}"; shift 2 ;;
        --stage-dir) STAGE_DIR="${2:-}"; shift 2 ;;
        --deploy-dir) DEPLOY_DIR="${2:-}"; shift 2 ;;
        --work-dir) WORK="${2:-}"; KEEP_WORK=1; shift 2 ;;
        --keep-work) KEEP_WORK=1; shift ;;
        --dry-run) DRY_RUN=1; shift ;;
        -h|--help) usage 0 ;;
        *) echo "stage-release: unknown argument $1" >&2; usage ;;
    esac
done

say() { printf '[stage-release] %s\n' "$*"; }
die() { printf '[stage-release] %s\n' "$*" >&2; exit "${1:-2}"; }
sha256_of() {
    if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
    else shasum -a 256 "$1" | cut -d' ' -f1; fi
}
if [ -z "$WORK" ]; then
    WORK="$(mktemp -d "${TMPDIR:-/tmp}/berry-stage-XXXXXX")"
    trap 'rm -rf "$WORK"' EXIT
fi

[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die 2 "--version X.Y.Z is required"
TAG="v$VERSION"
STAGE_DIR="${STAGE_DIR:-/root/berry-stage-$TAG}"
# Named as build.yml names it: `berry-bot-$platform-$VERSION.tar.gz`, the version without its `v` (the tag has it, the
# archive does not). The self-test checks the workflow still says so.
ARCHIVE="berry-bot-$PLATFORM-$VERSION.tar.gz"
# The scripts a release on the host is made of: deploy-release.sh checks for them beside itself.
DEPLOY_SCRIPTS=(deploy-release.sh swap-hub.sh swap-web.sh prune-hub.sh verify-candidate.py acceptance-restart.sh check-cutover.py)

# ---------------------------------------------------------------- 1. the tag, here
cd "$REPO_DIR"
git cat-file -e "refs/tags/$TAG^{commit}" 2>/dev/null || die 2 "no tag $TAG in this checkout (git fetch origin first)"
COMMIT="$(git rev-parse "refs/tags/$TAG^{commit}")"
TAG_OBJECT="$(git rev-parse "refs/tags/$TAG")"
[ "$TAG_OBJECT" != "$COMMIT" ] || TAG_OBJECT=""
git merge-base --is-ancestor "$COMMIT" "$MAIN_REF" 2>/dev/null || die 2 "$TAG is not on $MAIN_REF"
tag_version="$(git show "$COMMIT:cli/package.json" | python3 -c 'import json,sys; print(json.load(sys.stdin)["version"])')"
[ "$tag_version" = "$VERSION" ] || die 2 "$TAG's tree carries version $tag_version, not $VERSION"
[ -z "$REPO" ] || [[ "$REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || die 2 "--repo is owner/name"
if [ -z "$REPO" ]; then
    # `https://github.com/<owner>/<name>.git` or `git@github.com:<owner>/<name>.git`. The `.git` goes first: left to a
    # greedy `[^/]+`, it stayed on the name, and the first real run (2026-12-25) asked
    # github.com/<owner>/<name>.git/releases/… and got 404.
    REPO="$(git remote get-url origin | sed -E 's#/+$##; s#\.git$##; s#^.*github\.com[:/]##')"
    [[ "$REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || die 2 "could not tell the GitHub repository from origin; pass --repo owner/name"
fi
RELEASE_URL="https://github.com/$REPO/releases/download/$TAG"
say "$TAG is commit $COMMIT${TAG_OBJECT:+ (an annotated tag, object $TAG_OBJECT)}, on $MAIN_REF"

# ---------------------------------------------------------------- 2. download
mkdir -p "$WORK/download" "$WORK/upload/deploy"
# Anonymous first: a public release needs no token, and none is sent where none is needed. When gh has one and the
# anonymous answer was not the file (a private repository), it reaches curl through its config on stdin — in no
# argument list, where `ps` would show it to everything on the machine. curl itself does not follow a redirect to
# another host with a header it was given.
GH_TOKEN="$(gh auth token 2>/dev/null || true)"
curl_config() { printf 'header = "Authorization: Bearer %s"\n' "$GH_TOKEN"; }
fetch() {
    local code
    code="$(curl -sS -L --retry 4 --retry-delay 3 --connect-timeout 15 --max-time 900 -o "$2.part" -w '%{http_code}' "$1" || true)"
    if [ "$code" != 200 ] && [ -n "$GH_TOKEN" ]; then
        code="$(curl_config | curl -sS -L --config - --retry 4 --retry-delay 3 --connect-timeout 15 --max-time 900 -o "$2.part" \
            -w '%{http_code}' "$1" || true)"
    fi
    [ "$code" = 200 ] && [ -s "$2.part" ] || die 3 "GET $1 answered ${code:-nothing}"
    mv -f "$2.part" "$2"
}
say "downloading $ARCHIVE and checksums.sha256 from github.com/$REPO"
fetch "$RELEASE_URL/checksums.sha256" "$WORK/download/checksums.sha256"
fetch "$RELEASE_URL/$ARCHIVE" "$WORK/download/$ARCHIVE"

# ---------------------------------------------------------------- 3. hashes
want="$(awk -v f="$ARCHIVE" '$2 == f || $2 == "*" f {print $1}' "$WORK/download/checksums.sha256" | head -1)"
[[ "$want" =~ ^[0-9a-f]{64}$ ]] || die 3 "checksums.sha256 has no line for $ARCHIVE"
ARCHIVE_SHA="$(sha256_of "$WORK/download/$ARCHIVE")"
[ "$ARCHIVE_SHA" = "$want" ] || die 3 "$ARCHIVE is $ARCHIVE_SHA; checksums.sha256 says $want"
mkdir "$WORK/extracted"
tar -xzf "$WORK/download/$ARCHIVE" -C "$WORK/extracted"
[ -s "$WORK/extracted/berry-bot" ] || die 3 "$ARCHIVE holds no berry-bot"
EXE_SHA="$(sha256_of "$WORK/extracted/berry-bot")"
say "archive $ARCHIVE_SHA is on checksums.sha256; the executable in it is $EXE_SHA"

# ---------------------------------------------------------------- 4. provenance
cat >"$WORK/upload/PROVENANCE.txt" <<EOF
version=$VERSION
tag=$TAG
commit=$COMMIT
tag_object=$TAG_OBJECT
source=ci
archive=$ARCHIVE
archive_sha256=$ARCHIVE_SHA
executable=berry-bot
executable_sha256=$EXE_SHA
release_url=https://github.com/$REPO/releases/tag/$TAG
staged_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
staged_by=deploy/scripts/stage-release.sh
EOF
cp "$WORK/download/$ARCHIVE" "$WORK/upload/$ARCHIVE"
for script in "${DEPLOY_SCRIPTS[@]}"; do
    [ -f "$HERE/$script" ] || die 2 "$HERE/$script is missing"
    cp "$HERE/$script" "$WORK/upload/deploy/$script"
done
say "PROVENANCE.txt: built by CI at $COMMIT, archive $ARCHIVE_SHA"
if [ "$DRY_RUN" -eq 1 ]; then
    say "dry run — nothing was sent to $HOST. Would send to $STAGE_DIR: $ARCHIVE, PROVENANCE.txt, and ${#DEPLOY_SCRIPTS[@]} deploy scripts to $DEPLOY_DIR"
    [ "$KEEP_WORK" -eq 1 ] || rm -rf "$WORK"
    exit 0
fi

# ---------------------------------------------------------------- 5. to the host, in one stream
ssh_opts=()
[ -z "$SSH_CONFIG" ] || ssh_opts=(-F "$SSH_CONFIG")
hub_ssh() { ssh "${ssh_opts[@]+"${ssh_opts[@]}"}" -o BatchMode=yes -o ConnectTimeout=20 "$HOST" "$@"; }
STAMP="$(date +%Y%m%d-%H%M%S)"
STAGE="$STAGE_DIR"
INCOMING="$STAGE/.incoming-$STAMP"
SSH_PREFIX="ssh${SSH_CONFIG:+ -F $SSH_CONFIG} $HOST"
say "uploading to $HOST:$STAGE"
hub_ssh mkdir -p -m 700 "$STAGE" "$INCOMING" || die 4 "could not reach $HOST"
# No AppleDouble files (COPYFILE_DISABLE) and no extended attributes: a Mac's tar stores `com.apple.provenance` as pax
# headers, which GNU tar on the host reports one warning at a time (eleven on the first real run, 2026-12-25).
COPYFILE_DISABLE=1 tar --no-xattrs -C "$WORK/upload" -cf - . | hub_ssh "tar -C '$INCOMING' -xf -" || die 4 "the upload did not finish"

# ---------------------------------------------------------------- 6. on the host
# BERRY_STAGE_ROOT_PREFIX puts a path in front of every absolute one, for the self-test, which runs this part on
# the same machine — and for nothing else.
hub_ssh bash -s -- "$STAGE" "$ARCHIVE" "$ARCHIVE_SHA" "$EXE_SHA" "$DEPLOY_DIR" "$STAMP" <<'REMOTE' || exit 4
set -euo pipefail
STAGE="$1"; ARCHIVE="$2"; ARCHIVE_SHA="$3"; EXE_SHA="$4"; DEPLOY_DIR="$5"; STAMP="$6"
R="${BERRY_STAGE_ROOT_PREFIX:-}"
STAGE="$R$STAGE"; DEPLOY_DIR="$R$DEPLOY_DIR"
IN="$STAGE/.incoming-$STAMP"
sha256_of() {
    if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
    else shasum -a 256 "$1" | cut -d' ' -f1; fi
}
fail() { printf '[stage-release] %s\n' "$*" >&2; rm -rf "$IN"; exit 4; }

[ "$(sha256_of "$IN/$ARCHIVE")" = "$ARCHIVE_SHA" ] || fail "the archive that arrived is not the one that left"
mkdir "$IN/extracted"
tar -xzf "$IN/$ARCHIVE" -C "$IN/extracted"
[ -s "$IN/extracted/berry-bot" ] || fail "the archive holds no berry-bot"
[ "$(sha256_of "$IN/extracted/berry-bot")" = "$EXE_SHA" ] || fail "the executable that arrived is not the one that left"
chmod 755 "$IN/extracted/berry-bot"

# The deploy scripts first: a changed one is backed up beside it, then replaced.
mkdir -p "$DEPLOY_DIR"
for file in "$IN"/deploy/*; do
    name="$(basename "$file")"
    if [ -f "$DEPLOY_DIR/$name" ] && ! cmp -s "$file" "$DEPLOY_DIR/$name"; then
        cp -a "$DEPLOY_DIR/$name" "$DEPLOY_DIR/$name.bak-$STAMP"
        echo "[stage-release] $DEPLOY_DIR/$name replaced (the one there is kept as $name.bak-$STAMP)"
    fi
    if [ -x "$file" ]; then install -m 755 "$file" "$DEPLOY_DIR/$name"; else install -m 644 "$file" "$DEPLOY_DIR/$name"; fi
done

# Then the release itself, its provenance last.
mv -f "$IN/extracted/berry-bot" "$STAGE/berry-bot"
mv -f "$IN/$ARCHIVE" "$STAGE/$ARCHIVE"
mv -f "$IN/PROVENANCE.txt" "$STAGE/PROVENANCE.txt"
rm -rf "$IN"
chmod 700 "$STAGE"
echo "[stage-release] staged: $STAGE/berry-bot, $(sha256_of "$STAGE/berry-bot" | cut -c1-12)…, built by CI"
echo "[stage-release] scripts: $(ls "$DEPLOY_DIR" | grep -c -E '^(deploy-release|swap-hub|swap-web|prune-hub|acceptance-restart)\.sh$') of 5 shell scripts and 2 python in place at $DEPLOY_DIR"
REMOTE

say "$TAG is staged on $HOST: $STAGE (provenance in $STAGE/PROVENANCE.txt)"
say "look first, then deploy:"
printf '  %s bash %s/deploy-release.sh --version %s --dry-run\n' "$SSH_PREFIX" "$DEPLOY_DIR" "$VERSION"
printf '  %s bash %s/deploy-release.sh --version %s\n' "$SSH_PREFIX" "$DEPLOY_DIR" "$VERSION"
[ "$KEEP_WORK" -eq 1 ] || rm -rf "$WORK"
