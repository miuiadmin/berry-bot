#!/usr/bin/env bash
# web-swap.sh — 在中枢主机上换 /opt/berry/web（旧 Web 壳的静态文件）。deploy-web.sh 上传完会调用它。
#
# 线上入口（index.html 里 assets/index-<hash>.js 的名字）必须还是 --expect-entry 说的那一个，否则不换：
# 从构建到换装这段时间里有人部署过，再换就是把别人的上线顶掉。换完经 nginx 核对，不过就回滚。
#
# 用法：web-swap.sh --dir <目录，内容就是新站点的根> --label <标签> [--commit <sha>] [--expect-entry <入口文件名>]
# 退出码：0 换好并核对通过；1 换了但核对不过、已回滚；2 主机异常，需要人看；3 线上入口变了或参数不对，没有换。
set -euo pipefail

ROOT="${BERRY_WEB_ROOT:-/opt/berry}"
LIVE="$ROOT/web"
URL="${BERRY_HUB_PUBLIC_URL:-https://berry.ucyy.cn}"
LEDGER="${BERRY_WEB_LEDGER:-/opt/berry-rust/deploys.log}"
# 和本脚本一起上传的 hub-prune.sh：换完把旧的 web.prev-* 收拾到只剩最近 N 份
PRUNE_SH="$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd)/hub-prune.sh"
LOCK="${BERRY_WEB_LOCK:-/run/berry-web-swap.lock}"

fail() { echo "✗ $2"; exit "$1"; }
entry_of() { grep -oE 'assets/index-[A-Za-z0-9_-]+\.js' "$1/index.html" 2>/dev/null | head -1; }   # 站点根下的相对路径
ledger() { mkdir -p "$(dirname "$LEDGER")"; printf '%s web label=%s commit=%s entry=%s result=%s\n' "$(date '+%F %T')" "$LABEL" "${COMMIT:-unknown}" "$NEW_ENTRY" "$1" >> "$LEDGER"; }

DIR=; LABEL=; COMMIT=; EXPECT=
while [ $# -gt 0 ]; do
  case "$1" in
    --dir) DIR="${2:?}"; shift 2 ;;
    --label) LABEL="${2:?}"; shift 2 ;;
    --commit) COMMIT="${2:?}"; shift 2 ;;
    --expect-entry) EXPECT="${2:?}"; shift 2 ;;
    -h|--help) sed -n '2,10p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) fail 3 "未知参数：$1" ;;
  esac
done
[ -n "$DIR" ] && [ -n "$LABEL" ] || fail 3 "用法：web-swap.sh --dir <目录> --label <标签> [--commit <sha>] [--expect-entry <入口文件名>]"
case "$LABEL" in *[!A-Za-z0-9._-]*) fail 3 "标签只能用字母、数字、. _ -：$LABEL" ;; esac
[ -f "$DIR/index.html" ] || fail 3 "$DIR 里没有 index.html"
NEW_ENTRY=$(entry_of "$DIR"); [ -n "$NEW_ENTRY" ] || fail 3 "$DIR/index.html 里找不到 assets/index-*.js"
[ -f "$DIR/$NEW_ENTRY" ] || fail 3 "$DIR 里没有 $NEW_ENTRY"
[ -d "$LIVE" ] || fail 2 "$LIVE 不存在"
exec 9>"$LOCK" || fail 2 "打不开锁 $LOCK"
flock -n 9 || fail 3 "另一个 Web 换装正在进行（$LOCK）"

LIVE_ENTRY=$(entry_of "$LIVE")
echo "线上入口：$LIVE_ENTRY → 换成：$NEW_ENTRY（label=$LABEL commit=${COMMIT:-unknown}）"
if [ -n "$EXPECT" ] && [ "$LIVE_ENTRY" != "$EXPECT" ]; then
  fail 3 "线上入口已经是 $LIVE_ENTRY，不是构建时看到的 $EXPECT：这中间有人部署过。重新构建（从新的 tip）再换。"
fi
if [ "$LIVE_ENTRY" = "$NEW_ENTRY" ]; then echo "✔ 线上已经是这个入口，不换。"; exit 0; fi
[ -f "$DIR/404.html" ] || cp "$DIR/index.html" "$DIR/404.html"

# ---------- carry forward recent hashed chunks ----------
# A page opened before this swap may still lazy-load chunks of the shell it
# loaded. Those files are content-hashed and immutable; keeping the last
# releases' assets reachable means the pending shell update stays an offer
# instead of a 404 that forces an immediate reload (and an old page's next
# click keeps working). The new release's own assets are never overwritten.
KEEP_ASSETS_LIST="$(mktemp)"
if [ -d "$DIR/assets" ]; then
  ls -1 "$DIR/assets" > "$KEEP_ASSETS_LIST" 2>/dev/null || true
  for old in "$LIVE" "$ROOT"/web.prev-*; do
    [ -d "$old/assets" ] || continue
    cp -a -n "$old/assets/." "$DIR/assets/" 2>/dev/null || true
  done
fi

# ---------- swap ----------
NEW="$ROOT/web.new-$LABEL"
rm -rf "$NEW"; mv -f "$DIR" "$NEW"
mv "$LIVE" "$ROOT/web.prev-$LABEL" && mv "$NEW" "$LIVE"
echo "已换上，经 nginx 核对…"

# ---------- verify through nginx ----------
REASONS=()
BODY=$(curl -fsS -m 10 "$URL/" 2>/dev/null || true)
grep -q "$NEW_ENTRY" <<< "$BODY" || REASONS+=("公网首页里没有 $NEW_ENTRY")
CODE=$(curl -sS -o /dev/null -m 15 -w '%{http_code}' "$URL/$NEW_ENTRY" 2>/dev/null || echo 000)
[ "$CODE" = 200 ] || REASONS+=("公网 $NEW_ENTRY 回 $CODE")
cmp -s "$LIVE/index.html" "$LIVE/404.html" || REASONS+=("404.html 与 index.html 不一致")
VER_JSON=$(curl -fsS -m 10 "$URL/version.json" 2>/dev/null || true)
VER_HDR=$(curl -fsSI -m 10 "$URL/version.json" 2>/dev/null | tr -d '\r' || true)
if [ -z "$VER_JSON" ]; then
  REASONS+=("公网 version.json 不可读")
else
  grep -qiE '^cache-control:.*no-store' <<< "$VER_HDR" || REASONS+=("version.json 缺 Cache-Control: no-store")
  VER_SHA=$(python3 -c 'import json,sys; d=json.loads(sys.argv[1]); print(d.get("gitSha","") if isinstance(d,dict) and isinstance(d.get("gitSha"),str) else "")' "$VER_JSON" 2>/dev/null || true)
  [ -n "$VER_SHA" ] || REASONS+=("version.json 缺 gitSha")
  if [ -n "$COMMIT" ] && [ -n "$VER_SHA" ]; then
    case "$COMMIT" in
      "$VER_SHA"*) ;;
      *) case "$VER_SHA" in "$COMMIT"*) ;; *) REASONS+=("version.json gitSha=$VER_SHA 与部署 commit=${COMMIT:0:8} 不一致") ;; esac ;;
    esac
  fi
fi

if [ ${#REASONS[@]} -eq 0 ]; then
  ledger ok
  # Drop carried chunks older than the keep window so the live assets dir
  # stays bounded; this release's own files are always kept.
  asset_days="${BERRY_WEB_ASSET_KEEP_DAYS:-14}"
  if [ -d "$LIVE/assets" ] && [ -s "$KEEP_ASSETS_LIST" ]; then
    while IFS= read -r asset_file; do
      asset_name="$(basename "$asset_file")"
      grep -qxF "$asset_name" "$KEEP_ASSETS_LIST" || rm -f "$asset_file" || true
    done < <(find "$LIVE/assets" -type f -mtime +"$asset_days" 2>/dev/null || true)
  fi
  rm -f "$KEEP_ASSETS_LIST"
  # 只收拾旧的回滚件，成不成都不改变这次换装的结果；BERRY_DEPLOY_KEEP_ROLLBACK=0 关掉
  keep="${BERRY_DEPLOY_KEEP_ROLLBACK:-10}"
  if [ "$keep" != 0 ] && [ -f "$PRUNE_SH" ]; then
    bash "$PRUNE_SH" --apply --only web --keep "$keep" --quiet 2>&1 | sed 's/^/  /' || true
  fi
  echo "✔ 换好并核对通过：$LIVE_ENTRY → $NEW_ENTRY；回滚件 /opt/berry/web.prev-$LABEL。已打开的页面由 service worker 自己更新。"
  exit 0
fi

# ---------- rollback ----------
rm -f "$KEEP_ASSETS_LIST"
echo "✗ 新的 Web 没有通过核对：${REASONS[*]}"
mv "$LIVE" "$ROOT/web.bad-$LABEL" && mv "$ROOT/web.prev-$LABEL" "$LIVE"
ledger rolled-back "reason=${REASONS[0]// /_}"
BACK=$(entry_of "$LIVE")
if [ "$BACK" = "$LIVE_ENTRY" ]; then
  echo "↩ 已回滚到 $BACK。"; exit 1
fi
fail 2 "回滚后线上入口是「$BACK」，不是原来的 $LIVE_ENTRY，需要人看：ls -d /opt/berry/web*"
