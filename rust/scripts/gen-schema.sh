#!/usr/bin/env bash
# 重新生成 rust/schema/berry-protocol.schema.json，并打印与旧文件的 diff 摘要。
#   bash rust/scripts/gen-schema.sh           # 生成并覆盖
#   bash rust/scripts/gen-schema.sh --check   # 只校验新鲜度（不改文件，过期 exit 1）
#   bash rust/scripts/gen-schema.sh --help
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR/.."

SCHEMA="schema/berry-protocol.schema.json"

usage() {
    cat <<'EOF'
用法: bash rust/scripts/gen-schema.sh [--check] [--help]

重新生成 Berry 协议 JSON Schema（rust/schema/berry-protocol.schema.json）：
  - 先用 berry-schema 生成到临时文件，与现有文件 diff -u；
  - 默认：有差异时覆盖 schema 文件，并提示差异行数；
  - --check：不修改文件，若不一致 exit 1（等价于 check.sh 的 schema 步骤）。
EOF
}

CHECK_ONLY=0
for arg in "$@"; do
    case "$arg" in
        --check) CHECK_ONLY=1 ;;
        -h|--help) usage; exit 0 ;;
        *) echo "gen-schema.sh: 未知参数: $arg" >&2; usage >&2; exit 2 ;;
    esac
done

TMP_DIR="${TMPDIR:-/tmp}"
TMP_DIR="${TMP_DIR%/}"
TMP_SCHEMA="$(mktemp "${TMP_DIR}/berry-schema.gen.XXXXXX")"
trap 'rm -f "$TMP_SCHEMA"' EXIT

cargo run -q -p berry-protocol --bin berry-schema > "$TMP_SCHEMA"

if diff -u "$SCHEMA" "$TMP_SCHEMA"; then
    echo "ok: $SCHEMA 已是最新（无差异）"
    exit 0
fi

if [ "$CHECK_ONLY" -eq 1 ]; then
    echo "" >&2
    echo "FAIL: $SCHEMA 已过期。重生成：" >&2
    echo "  bash rust/scripts/gen-schema.sh" >&2
    echo "  # 或：cd rust && cargo run -q -p berry-protocol --bin berry-schema > $SCHEMA" >&2
    exit 1
fi

mv -f "$TMP_SCHEMA" "$SCHEMA"
echo "已更新 $SCHEMA（重新运行 check.sh 或 cargo test -p berry-protocol 校验）。"