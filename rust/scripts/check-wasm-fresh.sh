#!/usr/bin/env bash
# 浏览器 wasm 产物（rust/crates/berry-client-wasm/pkg/）是否与它的源码同步。
#
# 2.2-W0-07 起 pkg/ 不入 git，由 build-wasm-pkg.sh 按源码指纹从内容寻址缓存生成；
# 本脚本验证生成的 pkg/ 与当前源码指纹一致，防止旧 wasm 被部署出去。
# 2026-12-30 的事故：client-wasm 的存储层在源码里改好了（D9，03:56），pkg/ 却还是前一晚的——
# 之后每一次 Web 部署都把旧 wasm 发了出去，它继续把每个打开的会话整份写进 localStorage，手机的
# 配额被占满，发件箱写不进去，消息发不出去（07:38）；直到 07:49 有人顺手重建了 pkg/ 才停。
# 所以产物必须带着它对应源码的指纹（pkg.source-hash，build-wasm-pkg.sh 重建时写下），这里比对：
#
#   bash rust/scripts/check-wasm-fresh.sh           # 指纹与当前源码不一致（或没有指纹）就失败
#   bash rust/scripts/check-wasm-fresh.sh --print   # 只打印当前源码的指纹
#
# 指纹是进了 wasm 的每一个源文件的字节（四个 crate 的 src/ 与 Cargo.toml）加上决定它怎么编的
# 工作区 Cargo.toml（版本、wasm-release profile）与 Cargo.lock 的 sha256——与路径、时间戳无关，
# 所以在 CI 的干净检出里同样成立。源码变了而 pkg/ 没重建，指纹就对不上。
# pkg.source-hash 里写的是 `sha256:<hex>`：带前缀，check-secrets 才不会把一行纯十六进制当成私钥正文。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
RUST="$ROOT/rust"
STAMP="$RUST/crates/berry-client-wasm/pkg.source-hash"

# 这些的每一个字节都进 wasm，或决定它怎么编。
INPUTS=(
  crates/berry-client-wasm/src crates/berry-client-wasm/Cargo.toml
  crates/berry-client-kernel/src crates/berry-client-kernel/Cargo.toml
  crates/berry-protocol/src crates/berry-protocol/Cargo.toml
  crates/berry-domain/src crates/berry-domain/Cargo.toml
  Cargo.toml Cargo.lock
)

source_hash() {
  ( cd "$RUST" && find "${INPUTS[@]}" -type f ! -name '.DS_Store' | LC_ALL=C sort \
      | while IFS= read -r file; do printf '%s\0' "$file"; cat "$file"; done | sha256 )
}

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum | awk '{print $1}'; else shasum -a 256 | awk '{print $1}'; fi
}

if [ "${1:-}" = "--print" ]; then
  source_hash
  exit 0
fi
[ "$#" -eq 0 ] || { echo "用法：$0 [--print]" >&2; exit 2; }

NOW="$(source_hash)"
if [ ! -f "$STAMP" ]; then
  echo "FAIL: [wasm-fresh] $STAMP 不存在——pkg/ 没有带着它对应源码的指纹。" >&2
  echo "       运行 bash rust/scripts/build-wasm-pkg.sh --ensure 从内容寻址缓存生成 pkg/。" >&2
  exit 1
fi
HAVE="$(tr -d '[:space:]' < "$STAMP")"
HAVE="${HAVE#sha256:}"
if [ "$HAVE" != "$NOW" ]; then
  echo "FAIL: [wasm-fresh] 浏览器 wasm 产物落后于源码（pkg.source-hash 记 ${HAVE:0:12}…，当前源码是 ${NOW:0:12}…）。" >&2
  echo "       进 wasm 的源码（client-wasm / client-core / protocol / domain 的 src、Cargo.toml、Cargo.lock）变了，pkg/ 没重建。" >&2
  echo "       运行 bash rust/scripts/build-wasm-pkg.sh --ensure 从内容寻址缓存生成 pkg/——" >&2
  echo "       部署旧产物正是 2026-12-30 手机 localStorage 被写满、消息发不出去的原因。" >&2
  exit 1
fi
echo "ok: [wasm-fresh] pkg/ 与源码同步（指纹 ${NOW:0:12}…）"
