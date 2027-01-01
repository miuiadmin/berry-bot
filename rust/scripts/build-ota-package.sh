#!/usr/bin/env bash
# 构建带 Ed25519 清单签名的 `tar.zst` 双二进制 Runner 升级包（berry-runner + berry CLI）。
#
# 用法：
#   bash rust/scripts/build-ota-package.sh <berry-runner> <berry> <platform> <version> [out-dir]
# 环境变量：
#   BERRY_OTA_PRIVATE_KEY_PEM   Ed25519 私钥 PEM 路径（PKCS#8；openssl 3 可读）
#   BERRY_OTA_KEY_FILE          同上（兼容别名）
# 产物：
#   <out-dir>/<platform>-<version>.tar.zst            （对外交付的 archive）
#   <out-dir>/<platform>-<version>.ota-manifest.json  （{payload, signature} 信封，上传时放入 X-Berry-Ota-Manifest）
#
# 清单 payload 的 sha256/size 绑定 archive；files.berry-runner / files.berry
# 分别绑定两个二进制的 sha256/size。Runner 解包前会用内置 ota-public.pem 验签，
# 并逐一核对包内文件，两者任一不匹配都会拒绝安装。
set -euo pipefail

[ $# -ge 4 ] || { sed -n '2,18p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 2; }
RUNNER="$1"; CLI="$2"; PLATFORM="$3"; VERSION="$4"; OUT_DIR="${5:-rust/dist/ota}"
[ -f "$RUNNER" ] && [ -f "$CLI" ] || { echo "✗ 缺少 berry-runner 或 berry 可执行文件" >&2; exit 2; }
[ -n "$PLATFORM" ] && [ -n "$VERSION" ] || { echo "✗ platform / version 不能为空" >&2; exit 2; }
KEY_FILE="${BERRY_OTA_PRIVATE_KEY_PEM:-${BERRY_OTA_KEY_FILE:-}}"
[ -n "$KEY_FILE" ] || { echo "✗ 未设置 BERRY_OTA_PRIVATE_KEY_PEM（Ed25519 签名私钥 PEM）" >&2; exit 2; }
[ -f "$KEY_FILE" ] || { echo "✗ 私钥文件不存在：$KEY_FILE" >&2; exit 2; }
command -v zstd >/dev/null 2>&1 || { echo "✗ 缺少 zstd" >&2; exit 2; }
command -v openssl >/dev/null 2>&1 || { echo "✗ 缺少 openssl" >&2; exit 2; }
command -v python3 >/dev/null 2>&1 || { echo "✗ 缺少 python3" >&2; exit 2; }

sha_cmd() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}'; else shasum -a 256 "$1" | awk '{print $1}'; fi; }
size_cmd() { wc -c < "$1" | tr -d ' '; }

mkdir -p "$OUT_DIR"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/berry-ota-pack.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
cp "$RUNNER" "$WORK/berry-runner"
cp "$CLI" "$WORK/berry"
chmod 0755 "$WORK/berry-runner" "$WORK/berry"

ARCHIVE="$OUT_DIR/$PLATFORM-$VERSION.tar.zst"
rm -f "$ARCHIVE"
# macOS bsdtar 的扩展属性头会让包体在不同机器上不可复现；COPYFILE_DISABLE 关掉它。
( cd "$WORK" && COPYFILE_DISABLE=1 tar --format ustar -cf - berry-runner berry ) \
  | zstd -q -19 -T0 -o "$ARCHIVE"
[ -s "$ARCHIVE" ] || { echo "✗ 生成的包为空：$ARCHIVE" >&2; exit 1; }

RUNNER_SHA="$(sha_cmd "$RUNNER")"
RUNNER_SIZE="$(size_cmd "$RUNNER")"
CLI_SHA="$(sha_cmd "$CLI")"
CLI_SIZE="$(size_cmd "$CLI")"
ARCHIVE_SHA="$(sha_cmd "$ARCHIVE")"
ARCHIVE_SIZE="$(size_cmd "$ARCHIVE")"

python3 - "$WORK/payload.json" "$VERSION" "$ARCHIVE_SHA" "$ARCHIVE_SIZE" \
  "$RUNNER_SHA" "$RUNNER_SIZE" "$CLI_SHA" "$CLI_SIZE" <<'PY'
import json, sys
out, version, sha, size, rsha, rsize, csha, csize = sys.argv[1:]
payload = {
    "version": version,
    "sha256": sha,
    "size": int(size),
    "package": "tar.zst",
    "files": {
        "berry-runner": {"sha256": rsha, "size": int(rsize)},
        "berry": {"sha256": csha, "size": int(csize)},
    },
}
open(out, "w").write(json.dumps(payload, separators=(",", ":"), sort_keys=True))
PY

openssl pkeyutl -sign -inkey "$KEY_FILE" -rawin \
  -in "$WORK/payload.json" -out "$WORK/signature.bin"
[ "$(wc -c < "$WORK/signature.bin" | tr -d ' ')" = "64" ] || {
  echo "✗ Ed25519 签名长度不是 64 字节（私钥类型不对？）" >&2; exit 1;
}
MANIFEST="$OUT_DIR/$PLATFORM-$VERSION.ota-manifest.json"
python3 - "$MANIFEST" "$WORK/payload.json" "$WORK/signature.bin" <<'PY'
import base64, json, sys
out, payload_path, sig_path = sys.argv[1:]
payload = open(payload_path, "r", encoding="utf-8").read()
sig = base64.b64encode(open(sig_path, "rb").read()).decode("ascii")
open(out, "w", encoding="utf-8").write(json.dumps(
    {"payload": payload, "signature": sig}, separators=(",", ":")))
PY

echo "✔ 已生成签名 OTA 包："
echo "  archive : $ARCHIVE"
echo "  manifest: $MANIFEST"
echo "  platform: $PLATFORM  version: $VERSION"
echo "  archive sha256 : $ARCHIVE_SHA ($ARCHIVE_SIZE bytes)"
echo "  runner  sha256 : $RUNNER_SHA ($RUNNER_SIZE bytes)"
echo "  cli     sha256 : $CLI_SHA ($CLI_SIZE bytes)"
echo "下一步：bash rust/deploy/scripts/publish-runner-build.sh \"$ARCHIVE\" \"$PLATFORM\" \"$VERSION\" <hub-api-url> --manifest \"$MANIFEST\""
