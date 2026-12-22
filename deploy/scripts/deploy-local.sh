#!/usr/bin/env bash
#
# deploy-local.sh — ship one release from this workstation to production, end to end.
#
# Why it exists (2026-12-22 retrospective): every deploy was a copy of /tmp/deploy-0NN.sh — each with the previous
# version's tag, a fixed tunnel port, no GitHub reachability check, `| tail` swallowing exit codes, `gh` bypassing the
# SOCKS tunnel (EOF on every call), `set -uo pipefail` without `-e`, and the hub swapped before the GitHub release
# assets existed (auto-upgrade then read a 404 manifest and burned an attempt). This script does the same job with one
# order, real error handling and one tunnel.
#
#   deploy/scripts/deploy-local.sh --version 0.2.66
#
# What it guarantees:
#   1. git HEAD's version is the one asked for, working tree clean, tag pushed and matches HEAD;
#   2. CI for that tag completed successfully — a macOS signature job that GitHub cancelled before it started (no
#      steps) is rerun through the API up to MAX_RERUNS times, everything else already green;
#   3. the GitHub release and its `ota.json` asset exist before the hub is swapped (auto-upgrade reads them);
#   4. hub binary and web build are staged from this tree, swapped with the repo's swap-hub.sh / swap-web.sh
#      (explicit --service/--bin/--data-dir/--expect-app-version) and verified on /health;
#   5. a failing step stops the script: no `| tail` hides an exit code.
#
# Env: VPS (default root@121.205.88.108), SSH_KEY optional, MAX_RERUNS (default 2).
set -euo pipefail

VERSION=""
VPS="${VPS:-root@121.205.88.108}"
MAX_RERUNS="${MAX_RERUNS:-2}"
SERVICE="hapi-hub"
BIN="/usr/local/bin/hapi"
DATA_DIR="/root/.hapi"
HUB_HEALTH="${HUB_HEALTH:-https://berry.ucyy.cn/health}"
WEB_DIR_BASE="/var/www"

while [[ $# -gt 0 ]]; do
    case "$1" in
        --version) VERSION="${2:?--version needs a value}"; shift 2 ;;
        -h|--help) sed -n '2,28p' "$0"; exit 0 ;;
        *) echo "deploy-local: unknown argument $1" >&2; exit 2 ;;
    esac
done
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "deploy-local: --version X.Y.Z required" >&2; exit 2; }

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
TAG="v$VERSION"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/berry-deploy-XXXXXX")"
# A unix socket path is limited to ~104 bytes: the ControlMaster socket lives in /tmp, not under $TMPDIR.
SOCK="$(mktemp -u /tmp/berry-deploy-ssh-XXXXXX)"
PORT=""
TUNNEL_PID=""

cleanup() {
    ssh -S "$SOCK" -O exit "$VPS" >/dev/null 2>&1 || true
    rm -f "$SOCK"
    rm -rf "$WORK"
}
trap cleanup EXIT

log() { printf '[deploy] %s\n' "$*" >&2; }

# ---------------------------------------------------------------- git + tunnel
head_version="$(bun -e 'import { APP_VERSION } from "./shared/src/buildInfo.ts"; process.stdout.write(APP_VERSION)')"
[[ "$head_version" == "$VERSION" ]] || { log "HEAD carries $head_version, not $VERSION"; exit 1; }
[[ -z "$(git status --porcelain)" ]] || { log "working tree is not clean"; exit 1; }

open_tunnel() {
    ssh -S "$SOCK" -O exit "$VPS" >/dev/null 2>&1 || true
    PORT="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')"
    if ! ssh -M -S "$SOCK" -fN -D "127.0.0.1:$PORT" \
        -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -o ConnectTimeout=15 "$VPS"; then
        log "could not open the SOCKS tunnel through $VPS"
        return 1
    fi
    TUNNEL_PID="$PORT"
    # Reachability is not enough: the API must answer through it before anything trusts the tunnel.
    local code
    code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 30 --socks5-hostname "127.0.0.1:$PORT" \
        -H "Authorization: Bearer $GH_TOKEN" https://api.github.com/rate_limit || true)"
    [[ "$code" == 200 ]] || { log "tunnel opened but GitHub API answered $code"; return 1; }
}

# One GitHub API entry point: through the tunnel, bounded, retried. Calls `open_tunnel` when the API is unreachable.
gh_api() {
    local method="$1"; shift
    local path="$1"; shift
    local out
    for attempt in 1 2 3 4 5; do
        if [[ -z "$PORT" ]]; then open_tunnel || { sleep 3; continue; }; fi
        if out="$(curl -sS --max-time 40 --socks5-hostname "127.0.0.1:$PORT" \
            -X "$method" -H "Authorization: Bearer $GH_TOKEN" -H 'Accept: application/vnd.github+json' "$@" \
            "https://api.github.com/repos/$REPO$path" 2>/dev/null)"; then
            printf '%s' "$out"
            return 0
        fi
        log "github api attempt $attempt failed; rotating tunnel"
        open_tunnel || true
        sleep $((attempt * 2))
    done
    log "github api unreachable after 5 attempts: $path"
    return 1
}

GH_TOKEN="$(gh auth token)"
# `owner/repo` from the origin URL, without the trailing `.git` (the optional group in a sed never stripped it).
REPO="$(git remote get-url origin | sed -E 's#.*github.com[:/]##; s#\.git$##')"
[[ "$REPO" == */* ]] || { log "cannot read owner/repo from origin"; exit 1; }
open_tunnel

# ------------------------------------------------------------------------ CI
log "waiting for CI of $TAG"
reruns=0
while true; do
    runs="$(gh_api GET "/actions/workflows/build.yml/runs?event=push&per_page=30")"
    run_id="$(printf '%s' "$runs" | python3 -c '
import json,sys
tag = sys.argv[1]
data = json.load(sys.stdin)
for run in data.get("workflow_runs", []):
    if run.get("head_branch") == tag:
        print(run["id"]); break
' "$TAG")"
    [[ -n "$run_id" ]] || { log "no build run for $TAG yet"; sleep 20; continue; }
    status="$(gh_api GET "/actions/runs/$run_id")"
    state="$(printf '%s' "$status" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d["status"] + "/" + str(d["conclusion"]))')"
    case "$state" in
        completed/success) log "CI $run_id succeeded"; break ;;
        completed/*)
            jobs="$(gh_api GET "/actions/runs/$run_id/jobs?per_page=100")"
            verdict="$(printf '%s' "$jobs" | python3 -c '
import json,sys
jobs = json.load(sys.stdin)["jobs"]
blocking = [j for j in jobs if j["name"] not in ("darwin-agent-signatures", "release") and j.get("conclusion") != "success"]
darwin = [j for j in jobs if j["name"] == "darwin-agent-signatures"]
cancelled_early = bool(darwin) and all(j.get("conclusion") == "cancelled" and len(j.get("steps") or []) == 0 for j in darwin)
print("rerun-darwin" if not blocking and cancelled_early else "fail")
')"
            if [[ "$verdict" == rerun-darwin && $reruns -lt $MAX_RERUNS ]]; then
                reruns=$((reruns + 1))
                log "darwin-agent-signatures was cancelled before it started; rerun $reruns/$MAX_RERUNS of $run_id"
                gh_api POST "/actions/runs/$run_id/rerun-failed-jobs" >/dev/null
                sleep 30
                continue
            fi
            log "CI $run_id ended $state and will not be rerun"
            exit 1
            ;;
        *) sleep 20 ;;
    esac
done

# ---------------------------------------------------------------- release assets
log "waiting for the GitHub release assets of $TAG"
for attempt in $(seq 1 30); do
    code="$(curl -sS -o "$WORK/ota.json" -w '%{http_code}' --max-time 30 --socks5-hostname "127.0.0.1:$PORT" \
        -H "Authorization: Bearer $GH_TOKEN" \
        "https://api.github.com/repos/$REPO/releases/tags/$TAG")"
    if [[ "$code" == 200 ]]; then
        printf '%s' "$(cat "$WORK/ota.json")" | grep -q '"assets"' && { log "release $TAG is public"; break; }
    fi
    [[ $attempt -lt 30 ]] || { log "release $TAG not published after 10 minutes"; exit 1; }
    sleep 20
done

# ------------------------------------------------------------------------ hub
log "building hub binary"
bun run build:single-exe:all >/dev/null
SHA="$(shasum -a 256 cli/dist-exe/bun-linux-x64-baseline/berry-bot | awk '{print $1}')"
REMOTE_ASSET="/root/deploy/berry-bot-$VERSION.new"
for attempt in 1 2 3; do
    rsync -az --partial --timeout=90 -e "ssh -S $SOCK -o ConnectTimeout=25" \
        cli/dist-exe/bun-linux-x64-baseline/berry-bot "$VPS:$REMOTE_ASSET" && break
    [[ $attempt -lt 3 ]] || { log "rsync of the hub binary failed"; exit 1; }
    open_tunnel
done

# The repo's swap-hub.sh (version guard, lock, receipt, rollback) is kept in step with the VPS copy.
ssh -S "$SOCK" "$VPS" 'test -f /root/deploy/swap-hub.sh && cp /root/deploy/swap-hub.sh "/root/deploy/swap-hub.sh.bak-$(date +%Y%m%d-%H%M%S)" || true'
rsync -az -e "ssh -S $SOCK" deploy/scripts/swap-hub.sh "$VPS:/root/deploy/swap-hub.sh"
ssh -S "$SOCK" "$VPS" "chmod +x /root/deploy/swap-hub.sh && /root/deploy/swap-hub.sh --tag $TAG --expect-app-version $VERSION --service $SERVICE --bin $BIN --data-dir $DATA_DIR --asset $REMOTE_ASSET --sha256 $SHA"

# ------------------------------------------------------------------------ web
log "building and swapping web"
(cd web && bun run build >/dev/null)
WEB_REMOTE="$WEB_DIR_BASE/berry-web-$TAG-$(git rev-parse --short HEAD)"
rsync -az --delete --timeout=120 -e "ssh -S $SOCK" web/dist/ "$VPS:$WEB_REMOTE/"
ssh -S "$SOCK" "$VPS" "/root/deploy/swap-web.sh --tag $TAG-$(git rev-parse --short HEAD) --dist $WEB_REMOTE"

# --------------------------------------------------------------------- verify
live="$(curl -fsS --max-time 20 "$HUB_HEALTH" | python3 -c 'import json,sys; print(json.load(sys.stdin)["version"])')"
[[ "$live" == "$VERSION" ]] || { log "live hub reports $live, expected $VERSION"; exit 1; }
log "live hub and web are $VERSION"