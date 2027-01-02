#!/usr/bin/env bash
# 构建带 Ed25519 清单签名的 `tar.zst` 单二进制 Runtime 升级包（berry-bot）。
#
# 用法：
#   bash rust/scripts/build-ota-package.sh <berry-bot> <platform> <version> [out-dir]
# 环境变量：
#   BERRY_OTA_PRIVATE_KEY_PEM   Ed25519 主签名私钥 PEM 路径（PKCS#8；openssl 3 可读）
#   BERRY_OTA_KEY_FILE          同上（兼容别名）
#   BERRY_OTA_TRANSITION_PRIVATE_KEY_PEM
#                               可选：双钥过渡/轮换第二把 Ed25519 私钥 PEM 路径
#                               （别名 BERRY_OTA_NEXT_PRIVATE_KEY_PEM）。设置后同一份清单
#                               主钥签 `signature`、过渡钥签 `signatures[0]`，payload 的
#                               `otaPubkeys` 声明两把公钥 SPKI DER SHA-256 指纹。
# 产物：
#   <out-dir>/<platform>-<version>.tar.zst
#   <out-dir>/<platform>-<version>.ota-manifest.json （{payload, signature[, signatures]}）
#
# 清单 payload 的 sha256/size 绑定 archive；files.berry-bot 绑定单二进制的
# sha256/size；otaPubkeys 声明可验签公钥指纹（SHA-256 SPKI DER）。Runtime 解包前
# 用内置主钥/过渡备钥验签并核对包内文件，任一不匹配都会拒绝安装。
# 双钥轮换：过渡期主钥=旧钥、过渡钥=新钥；旧 Runner 读 signature 照常验签，新
# Runner 可验 signature 或 signatures；全网升级后主钥切新钥并停用旧钥。
set -euo pipefail

[ $# -ge 3 ] || { sed -n '2,26p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 2; }
BOT="$1"; PLATFORM="$2"; VERSION="$3"; OUT_DIR="${4:-rust/dist/ota}"
[ -f "$BOT" ] || { echo "✗ 缺少 berry-bot 可执行文件" >&2; exit 2; }
[ -n "$PLATFORM" ] && [ -n "$VERSION" ] || { echo "✗ platform / version 不能为空" >&2; exit 2; }
KEY_FILE="${BERRY_OTA_PRIVATE_KEY_PEM:-${BERRY_OTA_KEY_FILE:-}}"
[ -n "$KEY_FILE" ] || { echo "✗ 未设置 BERRY_OTA_PRIVATE_KEY_PEM（Ed25519 签名私钥 PEM）" >&2; exit 2; }
[ -f "$KEY_FILE" ] || { echo "✗ 私钥文件不存在：$KEY_FILE" >&2; exit 2; }
TRANSITION_KEY_FILE="${BERRY_OTA_TRANSITION_PRIVATE_KEY_PEM:-${BERRY_OTA_NEXT_PRIVATE_KEY_PEM:-}}"
if [ -n "$TRANSITION_KEY_FILE" ]; then
  [ -f "$TRANSITION_KEY_FILE" ] || { echo "✗ 过渡私钥文件不存在：$TRANSITION_KEY_FILE" >&2; exit 2; }
fi
command -v zstd >/dev/null 2>&1 || { echo "✗ 缺少 zstd" >&2; exit 2; }
command -v openssl >/dev/null 2>&1 || { echo "✗ 缺少 openssl" >&2; exit 2; }
command -v python3 >/dev/null 2>&1 || { echo "✗ 缺少 python3" >&2; exit 2; }

sha_cmd() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}'; else shasum -a 256 "$1" | awk '{print $1}'; fi; }
size_cmd() { wc -c < "$1" | tr -d ' '; }
key_fingerprint() {
  openssl pkey -in "$1" -pubout -outform DER 2>/dev/null | sha256sum 2>/dev/null | awk '{print $1}' \
    || openssl pkey -in "$1" -pubout -outform DER 2>/dev/null | shasum -a 256 | awk '{print $1}'
}

mkdir -p "$OUT_DIR"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/berry-ota-pack.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
cp "$BOT" "$WORK/berry-bot"
chmod 0755 "$WORK/berry-bot"

ARCHIVE="$OUT_DIR/$PLATFORM-$VERSION.tar.zst"
rm -f "$ARCHIVE"
( cd "$WORK" && COPYFILE_DISABLE=1 tar --format ustar -cf - berry-bot ) \
  | zstd -q -19 -T0 -o "$ARCHIVE"
[ -s "$ARCHIVE" ] || { echo "✗ 生成的包为空：$ARCHIVE" >&2; exit 1; }

BOT_SHA="$(sha_cmd "$BOT")"
BOT_SIZE="$(size_cmd "$BOT")"
ARCHIVE_SHA="$(sha_cmd "$ARCHIVE")"
ARCHIVE_SIZE="$(size_cmd "$ARCHIVE")"
PRIMARY_FP="$(key_fingerprint "$KEY_FILE")"
[ "${#PRIMARY_FP}" = "64" ] || { echo "✗ 无法计算主钥公钥指纹（openssl pkey 失败？）" >&2; exit 1; }
PUBKEYS_CSV="$PRIMARY_FP"
if [ -n "$TRANSITION_KEY_FILE" ]; then
  TRANSITION_FP="$(key_fingerprint "$TRANSITION_KEY_FILE")"
  [ "${#TRANSITION_FP}" = "64" ] || { echo "✗ 无法计算过渡钥公钥指纹（openssl pkey 失败？）" >&2; exit 1; }
  if [ "$TRANSITION_FP" != "$PRIMARY_FP" ]; then
    PUBKEYS_CSV="$PRIMARY_FP,$TRANSITION_FP"
  fi
fi

python3 - "$WORK/payload.json" "$VERSION" "$ARCHIVE_SHA" "$ARCHIVE_SIZE" \
  "$BOT_SHA" "$BOT_SIZE" "$PUBKEYS_CSV" <<'PY'
import json, sys
out, version, sha, size, bsha, bsize, pubkeys = sys.argv[1:]
payload = {
    "version": version,
    "sha256": sha,
    "size": int(size),
    "package": "tar.zst",
    "files": {
        "berry-bot": {"sha256": bsha, "size": int(bsize)},
    },
    "otaPubkeys": [fp for fp in pubkeys.split(",") if fp],
}
open(out, "w").write(json.dumps(payload, separators=(",", ":"), sort_keys=True))
PY

sign_payload() {
  local key="$1" out="$2"
  openssl pkeyutl -sign -inkey "$key" -rawin -in "$WORK/payload.json" -out "$out"
  [ "$(wc -c < "$out" | tr -d ' ')" = "64" ] || {
    echo "✗ Ed25519 签名长度不是 64 字节（私钥类型不对？）" >&2; exit 1;
  }
}
sign_payload "$KEY_FILE" "$WORK/signature.bin"
SIGNATURES_ARGS=()
if [ -n "$TRANSITION_KEY_FILE" ] && [ "${TRANSITION_FP:-}" != "$PRIMARY_FP" ]; then
  sign_payload "$TRANSITION_KEY_FILE" "$WORK/signature-2.bin"
  SIGNATURES_ARGS=("$WORK/signature-2.bin")
fi
MANIFEST="$OUT_DIR/$PLATFORM-$VERSION.ota-manifest.json"
python3 - "$MANIFEST" "$WORK/payload.json" "$WORK/signature.bin" ${SIGNATURES_ARGS[@]+"${SIGNATURES_ARGS[@]}"} <<'PY'
import base64, json, sys
out, payload_path, sig_path, *extra_paths = sys.argv[1:]
payload = open(payload_path, "r", encoding="utf-8").read()
sig = base64.b64encode(open(sig_path, "rb").read()).decode("ascii")
envelope = {"payload": payload, "signature": sig}
if extra_paths:
    envelope["signatures"] = [
        base64.b64encode(open(path, "rb").read()).decode("ascii") for path in extra_paths
    ]
open(out, "w", encoding="utf-8").write(json.dumps(envelope, separators=(",", ":")))
PY

echo "✔ 已生成签名 OTA 包："
echo "  archive : $ARCHIVE"
echo "  manifest: $MANIFEST"
echo "  platform: $PLATFORM  version: $VERSION"
echo "  archive sha256 : $ARCHIVE_SHA ($ARCHIVE_SIZE bytes)"
echo "  bot     sha256 : $BOT_SHA ($BOT_SIZE bytes)"
echo "  primary key fp : $PRIMARY_FP"
if [ -n "${TRANSITION_FP:-}" ]; then
  echo "  transition fp  : $TRANSITION_FP（双钥签名：signature=主钥, signatures=[过渡钥]）"
fi
echo "下一步：bash rust/deploy/scripts/publish-runner-build.sh \"$ARCHIVE\" \"$PLATFORM\" \"$VERSION\" <hub-api-url> --manifest \"$MANIFEST\""
