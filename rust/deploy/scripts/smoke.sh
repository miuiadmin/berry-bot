#!/usr/bin/env bash
# Berry Rust 部署冒烟检查（对已运行的 hub / 可选 web）
#
# 默认读取 ~/.berry-rust/quick.env 的端口与 CLIENT_TOKEN；也可显式传参。
# web 检查：quick.env 的 WEB_ENABLED=0 或未设置时默认跳过（v0.4：旧 Web 改造完成前不启 web-next 原型）；
#           显式 --web <url> 时仍检查（web-next 原型 serve.ts 额外查 /config、/pkg；旧 Web 壳只查首页）。
#
# 用法：
#   bash rust/deploy/scripts/smoke.sh [选项]
# 选项：
#   --hub <url>        默认 http://127.0.0.1:$HUB_PORT
#   --web <url>        显式检查 web；WEB_ENABLED=0/未设时默认跳过；传 none 跳过
#   --token <token>    静态 Admin token（默认 quick.env 的 CLIENT_TOKEN）
#   --machine-id <id>  期望在线的机器（默认 quick.env 的 MACHINE_ID；不校验传 none）
#   --agent-name <a>   创建会话时写 agent 字段（默认 mock）
#   --prompt           额外发送一条 prompt 并等待 snapshot lastSeq 变化（真实 agent/mock 均可）
#   --keep             不归档冒烟会话（默认归档）
#   -h, --help
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
QUICK_HOME="${BERRY_QUICK_HOME:-$HOME/.berry-rust}"
ENV_FILE="$QUICK_HOME/quick.env"

HUB_ARG=""; WEB_ARG=""; WEB_ARG_SET=0; TOKEN_ARG=""; MACHINE_ARG=""; AGENT_NAME="mock"; DO_PROMPT=0; KEEP=0
while [ $# -gt 0 ]; do
  case "$1" in
    --hub) HUB_ARG="${2:?}"; shift 2 ;;
    --hub=*) HUB_ARG="${1#*=}"; shift ;;
    --web) WEB_ARG="${2:?}"; WEB_ARG_SET=1; shift 2 ;;
    --web=*) WEB_ARG="${1#*=}"; WEB_ARG_SET=1; shift ;;
    --token) TOKEN_ARG="${2:?}"; shift 2 ;;
    --token=*) TOKEN_ARG="${1#*=}"; shift ;;
    --machine-id) MACHINE_ARG="${2:?}"; shift 2 ;;
    --machine-id=*) MACHINE_ARG="${1#*=}"; shift ;;
    --agent-name) AGENT_NAME="${2:?}"; shift 2 ;;
    --agent-name=*) AGENT_NAME="${1#*=}"; shift ;;
    --prompt) DO_PROMPT=1; shift ;;
    --keep) KEEP=1; shift ;;
    -h|--help) sed -n '2,18p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "未知参数：$1" >&2; exit 2 ;;
  esac
done

if [ -f "$ENV_FILE" ]; then
  # shellcheck disable=SC1090
  . "$ENV_FILE"
fi
HUB="${HUB_ARG:-http://127.0.0.1:${HUB_PORT:-8787}}"
# web 默认跳过：quick.env WEB_ENABLED=0 或未设置时不检查 web-next 原型；显式 --web <url> 才检查。
if [ "$WEB_ARG_SET" = "1" ]; then
  if [ "$WEB_ARG" = "none" ] || [ -z "$WEB_ARG" ]; then WEB=""; else WEB="$WEB_ARG"; fi
elif [ "${WEB_ENABLED:-0}" = "1" ]; then
  WEB="http://127.0.0.1:${WEB_PORT:-3000}"
else
  WEB=""
fi
TOKEN="${TOKEN_ARG:-${CLIENT_TOKEN:-}}"
MACHINE="${MACHINE_ARG:-${MACHINE_ID:-}}"
[ "$MACHINE" = "none" ] && MACHINE=""
if [ -z "$TOKEN" ]; then
  echo "✗ 未提供 token：传 --token 或先运行 quickstart.sh up（生成 quick.env）" >&2
  exit 2
fi

TMP="$(mktemp -d "${TMPDIR:-/tmp}/berry-smoke.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
PASS=0; FAIL=0
ok() { PASS=$((PASS+1)); echo "  ✓ $*"; }
bad() { FAIL=$((FAIL+1)); echo "  ✗ $*"; }

# req METHOD URL [DATA] [OUTFILE] -> prints HTTP code
req() {
  local method="$1" url="$2" data="${3:-}" out="${4:-$TMP/body}"
  if [ -n "$data" ]; then
    curl -sS --max-time 30 -o "$out" -w '%{http_code}' -X "$method" "$url" \
      -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' --data-binary "$data"
  else
    curl -sS --max-time 30 -o "$out" -w '%{http_code}' -X "$method" "$url" -H "Authorization: Bearer $TOKEN"
  fi
}

echo "== Berry Rust smoke =="
echo "  hub: $HUB   web: ${WEB:-（跳过：WEB_ENABLED=0/未设，传 --web <url> 显式检查）}   token: ***${TOKEN: -4}   machine: ${MACHINE:-（自动）}"

# 1) /health
code="$(curl -sS --max-time 5 -o "$TMP/health" -w '%{http_code}' "$HUB/health" || echo 000)"
if [ "$code" = "200" ] && python3 - "$TMP/health" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
assert d.get("status") == "ok" and d.get("dbOk") is True
PY
then ok "/health 200 dbOk=true"; else bad "/health 失败（$code: $(head -c 200 "$TMP/health" 2>/dev/null)）"; fi

# 2) /bootstrap (public)
code="$(curl -sS --max-time 5 -o "$TMP/boot" -w '%{http_code}' "$HUB/api/v1/bootstrap" || echo 000)"
if [ "$code" = "200" ]; then
  if python3 - "$TMP/boot" <<'PY'
import json, sys
raw = open(sys.argv[1]).read()
d = json.loads(raw)
for k in ("protocolVersion", "apiVersion", "needsBootstrap", "features"):
    assert k in d, k
assert "CLIENT_TOKEN" not in raw and "RUNNER_TOKEN" not in raw and "mysql://" not in raw
PY
  then ok "/bootstrap 200（字段齐全且无敏感配置）"; else bad "/bootstrap 响应不符合预期"; fi
else bad "/bootstrap 失败（$code）"; fi

# 3) auth/me + features
code="$(req GET "$HUB/api/v1/auth/me" "" "$TMP/me")"
[ "$code" = "200" ] && ok "GET /auth/me 200（Admin token 有效）" || bad "GET /auth/me 失败（$code）"
code="$(req GET "$HUB/api/v1/features" "" "$TMP/features")"
[ "$code" = "200" ] && ok "GET /features 200" || bad "GET /features 失败（$code）"

# 4) machines
MID=""
code="$(req GET "$HUB/api/v1/machines" "" "$TMP/machines")"
if [ "$code" = "200" ]; then
  MID="$(python3 - "$TMP/machines" "$MACHINE" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
ms = d.get("machines") or []
want = sys.argv[2] if len(sys.argv) > 2 else ""
if want:
    for m in ms:
        if m.get("id") == want and m.get("onlineState") == "online":
            print(m["id"]); raise SystemExit(0)
    raise SystemExit(1)
online = [m for m in ms if m.get("onlineState") == "online"]
if not online: raise SystemExit(1)
print(online[0]["id"])
PY
  )"
  if [ -n "$MID" ]; then ok "机器在线：$MID"; else bad "没有在线机器（runner 未连接？）"; MID=""; fi
else bad "GET /machines 失败（$code）"; fi

# 5) session lifecycle
SID=""
if [ -n "$MID" ]; then
  body="$(python3 -c 'import json,sys; print(json.dumps({"machineId":sys.argv[1],"agent":sys.argv[2],"tag":"smoke","cwd":"/tmp"}))' "$MID" "$AGENT_NAME")"
  code="$(req POST "$HUB/api/v1/sessions" "$body" "$TMP/session")"
  if [ "$code" = "200" ] || [ "$code" = "201" ]; then
    SID="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["session"]["id"])' "$TMP/session" 2>/dev/null || true)"
    [ -n "$SID" ] && ok "创建会话 $SID" || bad "创建会话响应缺 id"
  else bad "创建会话失败（$code: $(head -c 200 "$TMP/session")）"; fi
fi

if [ -n "$SID" ]; then
  code="$(req GET "$HUB/api/v1/sessions/$SID/snapshot" "" "$TMP/snap")"
  if [ "$code" = "200" ] && python3 - "$TMP/snap" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
assert d.get("session", {}).get("id")
assert "state" in d
PY
  then ok "GET snapshot 200（含 state 投影）"; else bad "GET snapshot 失败（$code）"; fi
  code="$(req GET "$HUB/api/v1/sessions/$SID/queue" "" "$TMP/queue")"
  [ "$code" = "200" ] && ok "GET queue 200" || bad "GET queue 失败（$code）"
fi

# 6) files roundtrip
printf 'berry-smoke-file' > "$TMP/up.txt"
code="$(curl -sS --max-time 15 -o "$TMP/file" -w '%{http_code}' -X POST \
  "$HUB/api/v1/files?filename=smoke.txt" -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: text/plain' --data-binary @"$TMP/up.txt" || echo 000)"
FID="$(python3 -c 'import json,sys
try: print(json.load(open(sys.argv[1])).get("fileId",""))
except Exception: print("")' "$TMP/file")"
if [ "$code" = "201" ] && [ -n "$FID" ]; then
  code="$(curl -sS --max-time 15 -o "$TMP/down" -w '%{http_code}' "$HUB/api/v1/files/$FID/content" -H "Authorization: Bearer $TOKEN" || echo 000)"
  if [ "$code" = "200" ] && [ "$(cat "$TMP/down")" = "berry-smoke-file" ]; then ok "文件上传/下载一致（$FID）"; else bad "文件下载失败（$code）"; fi
  code="$(req DELETE "$HUB/api/v1/files/$FID" "" "$TMP/del")"
  [ "$code" = "200" ] || [ "$code" = "204" ] && ok "文件删除（$code）" || bad "文件删除失败（$code）"
else
  bad "文件上传失败（$code: $(head -c 150 "$TMP/file")）"
fi

# 7) optional prompt
if [ "$DO_PROMPT" = "1" ] && [ -n "$SID" ]; then
  before="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("session",{}).get("lastSeq",0))' "$TMP/snap" 2>/dev/null || echo 0)"
  body="$(python3 -c 'import time; import json; print(json.dumps({"prompt":"smoke ping","clientMessageId":f"smoke-{int(time.time()*1000)}"}))')"
  code="$(req POST "$HUB/api/v1/sessions/$SID/prompt" "$body" "$TMP/prompt")"
  if [ "$code" = "202" ] || [ "$code" = "200" ]; then
    changed=0; last="$before"
    for _ in $(seq 1 60); do
      code="$(req GET "$HUB/api/v1/sessions/$SID/snapshot" "" "$TMP/snap2")" || true
      last="$(python3 -c 'import json,sys
try: print(json.load(open(sys.argv[1])).get("session",{}).get("lastSeq",0))
except Exception: print(0)' "$TMP/snap2" 2>/dev/null || echo 0)"
      if [ "$last" != "$before" ] && [ "$last" != "0" ]; then changed=1; break; fi
      sleep 0.5
    done
    if [ "$changed" = "1" ]; then ok "prompt 已受理并产生事件（lastSeq $before → $last）"; else bad "prompt 已受理但 30s 内 lastSeq 未变化（before=$before）"; fi
  else bad "发送 prompt 失败（$code: $(head -c 200 "$TMP/prompt")）"; fi
fi

# 8) web（可选：仅显式 --web 或 quick.env WEB_ENABLED=1 时检查；默认跳过）
if [ -n "$WEB" ]; then
  code="$(curl -sS --max-time 5 -o "$TMP/index" -w '%{http_code}' "$WEB/" || echo 000)"
  if [ "$code" = "200" ] && grep -qE "Berry Web|Berry Bot" "$TMP/index"; then
    ok "web 首页 200"
    if grep -q "Berry Web" "$TMP/index"; then
      # web-next 协议原型（serve.ts，非产品）：额外检查 /config 与 wasm pkg
      code="$(curl -sS --max-time 5 -o "$TMP/config" -w '%{http_code}' "$WEB/config" || echo 000)"
      if [ "$code" = "200" ] && python3 - "$TMP/config" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
assert d.get("wsUrl", "").startswith(("ws://", "wss://")), d
PY
      then ok "web 原型 /config → $(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["wsUrl"])' "$TMP/config")"; else bad "web 原型 /config 失败（$code）"; fi
      code="$(curl -sS --max-time 5 -o "$TMP/wasm" -w '%{http_code}' "$WEB/pkg/berry_client_wasm.js" || echo 000)"
      [ "$code" = "200" ] && ok "web 原型 wasm pkg 可访问" || bad "web 原型 wasm pkg 失败（$code）"
    else
      echo "  • 旧 Web 壳（非 web-next 原型）：跳过 /config 与 wasm pkg 检查"
    fi
  else bad "web 首页失败（$code）"; fi
fi

# 9) cleanup session (archive)
if [ -n "$SID" ] && [ "$KEEP" != "1" ]; then
  code="$(req PATCH "$HUB/api/v1/sessions/$SID" '{"status":"archived"}' "$TMP/arch")"
  [ "$code" = "200" ] && ok "归档冒烟会话" || echo "  ⚠ 归档冒烟会话返回 $code（忽略）"
fi

echo "== 结果：$PASS 通过 / $FAIL 失败 =="
[ "$FAIL" = "0" ]
