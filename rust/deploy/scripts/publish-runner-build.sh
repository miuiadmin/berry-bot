#!/usr/bin/env bash
# 把一份 runner 构建放到中枢上。
#
# 中枢按平台保存（同平台最新的一份，就是机器的 runner 被升级到的目标）；机器的 runner 经
# `POST /api/v1/machines/{id}/upgrade-runner`（页面“升级 Agent”按的也是它）在线升到它：
# 自己取下来、核对哈希、放到自己旁边，空闲时换上并重新启动。
#
# 用法：
#   bash rust/deploy/scripts/publish-runner-build.sh <berry-runner 可执行文件> <platform> <version> [hub-api-url] [选项]
#   bash rust/deploy/scripts/publish-runner-build.sh <signed.tar.zst> <platform> <version> [hub-api-url] --manifest <ota-manifest.json> [选项]
#   platform  darwin-arm64、linux-x64、linux-arm64 …（与 runner 在 hello 里报的 buildPlatform 一致）
#   version   这份构建的名字（构建脚本编进 runner 的提交短哈希）
#   hub-api-url  默认 http://127.0.0.1:8787 —— 在中枢主机上运行时直接走本机，不经 nginx
# 选项：
#   --manifest <path>        签名 tar.zst 包的 Ed25519 清单信封；传入即按 format=tar.zst 上传
#   --env-file <path>        从这个 hub.env 读 BERRY_CLIENT_TOKEN
#   --upgrade-mode <m>       发布后对同平台在线机器请求升级：stalled（默认：只切没人驱动的回合并恢复它们，正在作答的不动）/
#                            drain（扣三分钟新派发，等在途回合结束）/ resume（强制更新且恢复切掉的回合）/
#                            forced（强制更新但不恢复）/ idle（等空闲）/ none（只发布不请求）
# 令牌：环境变量 BERRY_CLIENT_TOKEN（管理员），或用 --env-file 指向中枢的 hub.env 从中读取
set -euo pipefail

BIN=""; PLATFORM=""; VERSION=""; URL="http://127.0.0.1:8787"; ENV_FILE=""; UPGRADE_MODE="stalled"; MANIFEST_FILE=""; POS=0
while [ $# -gt 0 ]; do
  case "$1" in
    --manifest) MANIFEST_FILE="${2:?--manifest 需要一个路径}"; shift 2 ;;
    --env-file) ENV_FILE="${2:?--env-file 需要一个路径}"; shift 2 ;;
    --upgrade-mode) UPGRADE_MODE="${2:?--upgrade-mode 需要 stalled|drain|resume|forced|idle|none}"; shift 2 ;;
    --upgrade-mode=*) UPGRADE_MODE="${1#*=}"; shift ;;
    -h|--help) sed -n '2,20p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    --*) echo "未知选项：$1" >&2; exit 2 ;;
    *)
      POS=$((POS + 1))
      case "$POS" in
        1) BIN="$1" ;;
        2) PLATFORM="$1" ;;
        3) VERSION="$1" ;;
        4) URL="$1" ;;
        *) echo "多出的参数：$1" >&2; exit 2 ;;
      esac
      shift ;;
  esac
done
case "$UPGRADE_MODE" in stalled|drain|resume|forced|idle|none) ;; *) echo "✗ --upgrade-mode 只能是 stalled、drain、resume、forced、idle 或 none" >&2; exit 2 ;; esac
[ -n "$BIN" ] && [ -n "$PLATFORM" ] && [ -n "$VERSION" ] || { sed -n '2,20p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 2; }
[ -f "$BIN" ] || { echo "✗ 文件不存在：$BIN" >&2; exit 2; }
BUILD_FORMAT="exe"
if [ -n "$MANIFEST_FILE" ] || case "$BIN" in *.tar.zst) true;; *) false;; esac; then
  BUILD_FORMAT="tar.zst"
  [ -n "$MANIFEST_FILE" ] && [ -f "$MANIFEST_FILE" ] || { echo "✗ tar.zst 包必须用 --manifest 指定签名清单" >&2; exit 2; }
else
  [ -x "$BIN" ] || { echo "✗ 不是可执行文件：$BIN" >&2; exit 2; }
fi

if [ -z "${BERRY_CLIENT_TOKEN:-}" ] && [ -n "$ENV_FILE" ]; then
  BERRY_CLIENT_TOKEN="$(grep -E '^BERRY_CLIENT_TOKEN=' "$ENV_FILE" | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//')"
fi
[ -n "${BERRY_CLIENT_TOKEN:-}" ] || { echo "✗ 缺少管理员令牌（BERRY_CLIENT_TOKEN 或 --env-file）" >&2; exit 2; }

urlencode() {
  local LC_ALL=C out="" i c
  for ((i = 0; i < ${#1}; i++)); do
    c="${1:i:1}"
    case "$c" in
      [A-Za-z0-9.~_-]) out+="$c" ;;
      *) out+=$(printf '%%%02X' "'$c") ;;
    esac
  done
  printf '%s' "$out"
}

sha_cmd() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$@"; else shasum -a 256 "$@"; fi; }
size_cmd() { if command -v stat >/dev/null 2>&1; then { stat -c%s "$1" 2>/dev/null || stat -f%z "$1"; }; else wc -c < "$1" | tr -d ' '; fi; }
SHA="$(sha_cmd "$BIN" | awk '{print $1}')"
EXPECTED_SHA="$SHA"
if [ "$BUILD_FORMAT" = "tar.zst" ]; then
  EXPECTED_SHA="$(python3 - "$MANIFEST_FILE" <<'PY'
import json, sys
try:
    env = json.load(open(sys.argv[1], encoding="utf-8"))
    payload = json.loads(env["payload"])
    sha = payload["files"]["berry-bot"]["sha256"]
    assert len(sha) == 64
    print(sha)
except Exception as e:
    raise SystemExit(f"bad OTA manifest: {e}")
PY
)"
  MANIFEST_HEADER="$(base64 < "$MANIFEST_FILE" | tr -d '\n')"
  # 双钥轮换（2.2-W2-02）：清单信封可带 `signature`（主钥/旧钥，旧 Runner 只读它）
  # 与可选 `signatures`（过渡/新钥），payload 可声明 `otaPubkeys` 指纹列表。
  # 上传前先做本地结构自检并打印声明，Hub 端再验签/审计并校验各机器的 otaPubkeys 声明。
  MANIFEST_NOTE="$(python3 - "$MANIFEST_FILE" <<'PY'
import base64, json, sys
try:
    env = json.load(open(sys.argv[1], encoding="utf-8"))
    payload = json.loads(env["payload"])
    primary = base64.b64decode(env["signature"], validate=True)
    assert len(primary) == 64, "primary signature must be 64 bytes"
    extra = env.get("signatures") or []
    assert isinstance(extra, list), "signatures must be an array"
    for item in extra:
        assert len(base64.b64decode(item, validate=True)) == 64, "additional signature must be 64 bytes"
    declared = payload.get("otaPubkeys") or []
    assert isinstance(declared, list), "otaPubkeys must be an array"
    for fp in declared:
        assert isinstance(fp, str) and len(fp) == 64 and all(c in "0123456789abcdefABCDEF" for c in fp), \
            f"bad otaPubkeys fingerprint: {fp!r}"
    print(f"signatures={1 + len(extra)} otaPubkeys={','.join(declared) if declared else '(undeclared)'}")
except Exception as e:
    raise SystemExit(f"bad OTA manifest: {e}")
PY
)"
  echo "== 签名清单预检：$MANIFEST_NOTE"
fi
OUT="$(mktemp -t publish-runner-build.XXXXXX)"
trap 'rm -f "$OUT"' EXIT

echo "== 放到中枢：$PLATFORM $VERSION format=$BUILD_FORMAT（archive $SHA，$(size_cmd "$BIN") 字节；runner $EXPECTED_SHA）→ $URL"
UPLOAD_URL="$URL/api/v1/runner-builds?platform=$(urlencode "$PLATFORM")&version=$(urlencode "$VERSION")"
if [ "$BUILD_FORMAT" = "tar.zst" ]; then
  UPLOAD_URL="$UPLOAD_URL&format=tar.zst"
fi
if [ -n "${MANIFEST_HEADER:-}" ]; then
  HTTP="$(curl -sS -o "$OUT" -w '%{http_code}' -X POST \
    -H "Authorization: Bearer ${BERRY_CLIENT_TOKEN}" -H 'Content-Type: application/octet-stream' \
    -H "X-Berry-Ota-Manifest: $MANIFEST_HEADER" \
    --data-binary "@$BIN" \
    "$UPLOAD_URL")"
else
  HTTP="$(curl -sS -o "$OUT" -w '%{http_code}' -X POST \
    -H "Authorization: Bearer ${BERRY_CLIENT_TOKEN}" -H 'Content-Type: application/octet-stream' \
    --data-binary "@$BIN" \
    "$UPLOAD_URL")"
fi
cat "$OUT"; echo
[ "$HTTP" = "201" ] || { echo "✗ 中枢答 HTTP $HTTP" >&2; exit 1; }
echo "✔ 已放上；该平台的机器下次升级即到这一份（sha256 与上面一致: $([ "$(python3 -c 'import sys,json; print(json.load(open(sys.argv[1]))["sha256"])' "$OUT" 2>/dev/null)" = "$EXPECTED_SHA" ] && echo 是 || echo 否)）"

# A build put on the hub is not an update anyone sees until a machine takes it.
# Ask the machines of this platform now — `stalled` by default, so a turn
# nobody is driving is cut and its prompt dispatched again on the new build,
# while a turn that is answering keeps running and the runner changes to the
# build when it is idle (`resume` cuts every turn: say it when it is meant).
# `--upgrade-mode none` only publishes.
APPLY_RC=0
if [ "$UPGRADE_MODE" = "none" ]; then
  echo "== --upgrade-mode none：只放构建，不请求机器升级"
else
  echo "== 请求同平台在线机器升级（mode=$UPGRADE_MODE）"
  set +e
  BERRY_CLIENT_TOKEN="$BERRY_CLIENT_TOKEN" python3 - "$URL" "$PLATFORM" "$UPGRADE_MODE" <<'PY'
import json, os, sys, urllib.error, urllib.request
base, platform, mode = sys.argv[1].rstrip('/'), sys.argv[2], sys.argv[3]
tok = os.environ.get('BERRY_CLIENT_TOKEN', '')
if not tok:
    print('  ✗ 缺少管理员令牌'); sys.exit(2)
def call(method, path, body=None, timeout=200):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(base + path, data=data, method=method,
                                 headers={'Authorization': 'Bearer ' + tok, 'content-type': 'application/json'})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read().decode(errors='replace')
            return r.status, json.loads(raw) if raw[:1] in '{[' else raw
    except urllib.error.HTTPError as e:
        raw = e.read().decode(errors='replace')
        try:
            return e.code, json.loads(raw)
        except Exception:
            return e.code, raw[:200]
    except Exception as e:
        return 0, str(e)
status, data = call('GET', '/api/v1/machines', timeout=20)
if status != 200 or not isinstance(data, dict):
    print(f'  ✗ 读机器列表失败: HTTP {status} {data}'); sys.exit(1)
machines = [m for m in data.get('machines', [])
            if isinstance(m, dict) and isinstance(m.get('capabilities'), dict)
            and m['capabilities'].get('buildPlatform') == platform]
if not machines:
    print(f'  （没有找到 {platform} 平台的机器）'); sys.exit(0)
failed = 0
for m in machines:
    mid, label = m.get('id'), (m.get('name') or str(m.get('id'))[:8])
    if m.get('onlineState') != 'online':
        print(f'  - {label}: 离线，跳过'); continue
    status, res = call('POST', f'/api/v1/machines/{mid}/upgrade-runner', {'mode': mode})
    if status == 200 and isinstance(res, dict) and res.get('ok'):
        print(f"  ✔ {label}: state={res.get('state')} mode={res.get('mode')} cancelledTurns={res.get('cancelledTurns')} — {res.get('message', '')}")
    else:
        failed += 1
        details = res.get('error', {}).get('message') if isinstance(res, dict) else res
        print(f'  ✗ {label}: HTTP {status} {details or res}')
sys.exit(1 if failed else 0)
PY
  APPLY_RC=$?
  set -e
  if [ "$APPLY_RC" != 0 ]; then echo "  ⚠ 有机器升级请求未成功（退出码 $APPLY_RC）"; fi
fi
exit "$APPLY_RC"
