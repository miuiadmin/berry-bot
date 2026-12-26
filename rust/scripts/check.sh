#!/usr/bin/env bash
# Berry Rust workspace 统一门禁（可在任意 cwd 运行）。
#   1. cargo fmt --all -- --check
#   2. schema 新鲜度（berry-schema 生成物 vs schema/berry-protocol.schema.json）
#   3. cargo clippy --workspace --all-targets
#   4. cargo test --workspace
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR/.."

usage() {
    cat <<'EOF'
用法: bash rust/scripts/check.sh [--quick] [--help]

Berry Rust workspace 统一门禁（可在任意 cwd 运行，脚本内部进入 rust/）：
  1. cargo fmt --all -- --check
  2. schema 新鲜度：berry-schema 输出与 schema/berry-protocol.schema.json 逐字节 diff
  3. cargo clippy --workspace --all-targets（默认不加 -D warnings，exit 0 即通过）
  4. cargo test --workspace（--quick 时跳过）

选项：
  --quick     只跑 fmt + schema + clippy，跳过 workspace 测试
  -h, --help  显示本帮助

环境变量：
  BERRY_TEST_MYSQL_URL        MySQL 集成测试 DSN；未设置时自动探测本地默认实例
                              （127.0.0.1:33307 → 33306，root:root / berry_test）。
                              最终仍未设置则照常跑测试（MySQL 测试自动 skip）。
  BERRY_CHECK_STRICT_CLIPPY   设为 1（或 true/yes）时 clippy 追加 `-- -D warnings`
EOF
}

QUICK=0
for arg in "$@"; do
    case "$arg" in
        --quick) QUICK=1 ;;
        -h|--help) usage; exit 0 ;;
        *)
            echo "check.sh: 未知参数: $arg" >&2
            echo "" >&2
            usage >&2
            exit 2
            ;;
    esac
done

TMP_DIR="${TMPDIR:-/tmp}"
TMP_DIR="${TMP_DIR%/}"
TMP_SCHEMA="$(mktemp "${TMP_DIR}/berry-schema.check.XXXXXX")"
trap 'rm -f "$TMP_SCHEMA"' EXIT

step() {
    printf '\n==> %s\n' "$*"
}

# ---------------------------------------------------------------------------
# 1. rustfmt
# ---------------------------------------------------------------------------
step "1/4 cargo fmt --all -- --check"
if ! cargo fmt --all -- --check; then
    echo "" >&2
    echo "FAIL: 代码格式不符合 rustfmt。修复：cargo fmt --all" >&2
    exit 1
fi
echo "ok: rustfmt 通过"

# ---------------------------------------------------------------------------
# 2. schema 新鲜度
# ---------------------------------------------------------------------------
step "2/4 schema 新鲜度（berry-schema vs schema/berry-protocol.schema.json）"
if ! cargo run -q -p berry-protocol --bin berry-schema > "$TMP_SCHEMA"; then
    echo "" >&2
    echo "FAIL: berry-schema 生成失败。" >&2
    exit 1
fi
if ! diff -u schema/berry-protocol.schema.json "$TMP_SCHEMA"; then
    echo "" >&2
    echo "FAIL: schema/berry-protocol.schema.json 与生成器输出不一致（已过期）。重生成：" >&2
    echo "  cd rust && cargo run -q -p berry-protocol --bin berry-schema > schema/berry-protocol.schema.json" >&2
    exit 1
fi
echo "ok: schema 与生成器一致"

# ---------------------------------------------------------------------------
# 3. clippy
# ---------------------------------------------------------------------------
step "3/4 cargo clippy --workspace --all-targets"
CLIPPY_CMD=(cargo clippy --workspace --all-targets)
case "${BERRY_CHECK_STRICT_CLIPPY:-}" in
    1|true|TRUE|yes|YES)
        CLIPPY_CMD+=(-- -D warnings)
        echo "(严格模式：BERRY_CHECK_STRICT_CLIPPY 已开启，追加 -- -D warnings)"
        ;;
    *)
        echo "(默认模式：不加 -D warnings，exit 0 即通过；严格模式设 BERRY_CHECK_STRICT_CLIPPY=1)"
        ;;
esac
if ! "${CLIPPY_CMD[@]}"; then
    echo "" >&2
    echo "FAIL: clippy 未通过（exit != 0）。" >&2
    exit 1
fi
echo "ok: clippy 通过"

# ---------------------------------------------------------------------------
# 4. tests
# ---------------------------------------------------------------------------
if [ "$QUICK" -eq 1 ]; then
    step "--quick: 跳过 4/4 cargo test --workspace"
else
    step "4/4 cargo test --workspace"

    port_open() {
        local port="$1"
        if command -v nc >/dev/null 2>&1; then
            nc -z 127.0.0.1 "$port" >/dev/null 2>&1
        else
            (exec 3<>"/dev/tcp/127.0.0.1/$port") >/dev/null 2>&1
        fi
    }

    if [ -z "${BERRY_TEST_MYSQL_URL:-}" ]; then
        for port in 33307 33306; do
            if port_open "$port"; then
                export BERRY_TEST_MYSQL_URL="mysql://root:root@127.0.0.1:${port}/berry_test"
                echo "未设置 BERRY_TEST_MYSQL_URL；探测到 127.0.0.1:${port} 可用，临时使用：$BERRY_TEST_MYSQL_URL"
                break
            fi
        done
    fi

    if [ -z "${BERRY_TEST_MYSQL_URL:-}" ]; then
        echo "BERRY_TEST_MYSQL_URL 未设置且本地默认 MySQL（127.0.0.1:33307/33306）不可用：MySQL 集成测试将自动 skip。"
    else
        echo "测试使用 BERRY_TEST_MYSQL_URL=$BERRY_TEST_MYSQL_URL"
    fi

    if ! cargo test --workspace; then
        echo "" >&2
        echo "FAIL: cargo test --workspace 未通过。" >&2
        exit 1
    fi
fi

if [ "$QUICK" -eq 1 ]; then
    echo ""
    echo "PASS: check.sh 通过（--quick：fmt + schema + clippy；已跳过 cargo test --workspace）"
else
    echo ""
    echo "PASS: check.sh 全部通过（fmt + schema + clippy + cargo test --workspace）"
fi