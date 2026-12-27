#!/usr/bin/env bash
# 把一份 runner 构建放到中枢上。
#
# 中枢按平台保存（同平台最新的一份，就是机器的 runner 被升级到的目标）；机器的 runner 经
# `POST /api/v1/machines/{id}/upgrade-runner`（页面“升级 Agent”按的也是它）在线升到它：
# 自己取下来、核对哈希、放到自己旁边，空闲时换上并重新启动。
#
# 用法：
#   bash rust/deploy/scripts/publish-runner-build.sh <berry-runner 可执行文件> <platform> <version> [hub-api-url] [--env-file <hub.env>]
#   platform  darwin-arm64、linux-x64、linux-arm64 …（与 runner 在 hello 里报的 buildPlatform 一致）
#   version   这份构建的名字（构建脚本编进 runner 的提交短哈希）
#   hub-api-url  默认 http://127.0.0.1:8787 —— 在中枢主机上运行时直接走本机，不经 nginx
# 令牌：环境变量 BERRY_CLIENT_TOKEN（管理员），或用 --env-file 指向中枢的 hub.env 从中读取
set -euo pipefail

BIN="${1:-}"; PLATFORM="${2:-}"; VERSION="${3:-}"; URL="${4:-http://127.0.0.1:8787}"
ENV_FILE=""
if [ "${5:-}" = "--env-file" ]; then ENV_FILE="${6:?--env-file 需要一个路径}"; fi
[ -n "$BIN" ] && [ -n "$PLATFORM" ] && [ -n "$VERSION" ] || { sed -n '2,15p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 2; }
[ -f "$BIN" ] && [ -x "$BIN" ] || { echo "✗ 不是可执行文件：$BIN" >&2; exit 2; }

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
OUT="$(mktemp -t publish-runner-build.XXXXXX)"
trap 'rm -f "$OUT"' EXIT

echo "== 放到中枢：$PLATFORM $VERSION（$SHA，$(size_cmd "$BIN") 字节）→ $URL"
HTTP="$(curl -sS -o "$OUT" -w '%{http_code}' -X POST \
  -H "Authorization: Bearer ${BERRY_CLIENT_TOKEN}" -H 'Content-Type: application/octet-stream' \
  --data-binary "@$BIN" \
  "$URL/api/v1/runner-builds?platform=$(urlencode "$PLATFORM")&version=$(urlencode "$VERSION")")"
cat "$OUT"; echo
[ "$HTTP" = "201" ] || { echo "✗ 中枢答 HTTP $HTTP" >&2; exit 1; }
echo "✔ 已放上；该平台的机器下次升级即到这一份（sha256 与上面一致: $([ "$(python3 -c 'import sys,json; print(json.load(open(sys.argv[1]))["sha256"])' "$OUT" 2>/dev/null)" = "$SHA" ] && echo 是 || echo 否)）"
