#!/usr/bin/env bash
# Berry Rust workspace 统一门禁（可在任意 cwd 运行）。
#   0. 密钥形状：已跟踪的文件里不得有 Server酱 SendKey、Telegram bot token、私钥、JWT、BERRY_* 密钥赋值
#   1. 迁移目录：编号唯一、不换号、不重号（空档只提示；2026-12-28 两个 0020 撞号停机 53 分钟的教训）
#   2. cargo fmt --all -- --check
#   3. schema 新鲜度（berry-schema 生成物 vs schema/berry-protocol.schema.json）
#   4. cargo clippy --workspace --all-targets
#   5. cargo test --workspace --no-fail-fast（必须带库：BERRY_TEST_REQUIRE_DB=1；按 CI 的环境跑——
#      不带调用方环境里的 BERRY_*，只带本脚本自己设的那两个）
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR/.."

usage() {
    cat <<'EOF'
用法: bash rust/scripts/check.sh [--quick] [--help]

Berry Rust workspace 统一门禁（可在任意 cwd 运行，脚本内部进入 rust/）：
  0. 密钥形状（rust/scripts/check-secrets.sh；仓库是公开的，提交前钩子查的是同一套规则）
  1. 迁移目录（rust/scripts/check-migrations.sh：编号唯一、不重号不换号，空档只提示；换装前还有
     deploy/scripts/host/hub-swap.sh 对生产库逐条比 SHA-384）
  2. cargo fmt --all -- --check
  3. schema 新鲜度：berry-schema 输出与 schema/berry-protocol.schema.json 逐字节 diff
  4. cargo clippy --workspace --all-targets（默认不加 -D warnings，exit 0 即通过）
  5. cargo test --workspace --no-fail-fast（--quick 时跳过；必须带库）

选项：
  --quick     只跑迁移 + fmt + schema + clippy，跳过 workspace 测试
  -h, --help  显示本帮助

环境变量：
  BERRY_TEST_MYSQL_URL        MySQL 集成测试 DSN；未设置时自动探测本地默认实例
                              （127.0.0.1:33307 → 33306，root:root / berry_test）。
                              找不到库直接失败（不再静默跳过带库测试）。
  BERRY_CHECK_ALLOW_NO_DB     设为 1 才允许在没有 MySQL 时跳过带库测试（仅用于临时冒烟；
                              带库测试会显示绿色却没跑，不能当门禁）。
  BERRY_CHECK_STRICT_CLIPPY   设为 1（或 true/yes）时 clippy 追加 `-- -D warnings`

带库测试用 BERRY_TEST_REQUIRE_DB=1 跑：DSN 缺失时测试直接 panic，而不是打印 skip
后返回（那样 cargo test 仍报 passed）。只有 tests/push.rs 里对真实推送服务的
`#[ignore]` 手工用例不参与。

第 5 步不带调用方环境里的 BERRY_*（BERRY_TEST_MYSQL_URL / BERRY_TEST_REQUIRE_DB 除外）：
CI 没有这些变量，本机门禁也不该有，两处才是同一道门。在 Berry 会话里跑时，环境里是
运行中 runner 的 token、中枢地址、状态目录和缓冲目录——测试起的一个 runner 读到它们，
就会去打开那个 runner 的缓冲与状态（2026-12-29）。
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
# 0. 密钥形状
# ---------------------------------------------------------------------------
step "0/7 密钥形状（rust/scripts/check-secrets.sh）"
if ! bash "$SCRIPT_DIR/check-secrets.sh"; then
    echo "" >&2
    echo "FAIL: 已跟踪的文件里有密钥形状。只删文件不够——已经提交过的密钥去服务商那边作废重发。" >&2
    exit 1
fi

# ---------------------------------------------------------------------------
# 1. 迁移目录
# ---------------------------------------------------------------------------
step "1/7 迁移编号唯一（rust/scripts/check-migrations.sh）"
if ! bash "$SCRIPT_DIR/check-migrations.sh"; then
    echo "" >&2
    echo "FAIL: 迁移目录不合规（重号/换号/文件名）。迁移只增不改、不换号、不删除；新迁移取 MAX+1。" >&2
    exit 1
fi

# ---------------------------------------------------------------------------
# 2. 架构宪法 L1 机械核验
# ---------------------------------------------------------------------------
step "2/7 架构宪法机械核验（rust/scripts/check-architecture.sh）"
if ! bash "$SCRIPT_DIR/check-architecture.sh"; then
    echo "" >&2
    echo "FAIL: 架构宪法 L1 红线未通过（详见 rust/docs/architecture-constitution.md）。" >&2
    exit 1
fi

# ---------------------------------------------------------------------------
# 3. rustfmt
# ---------------------------------------------------------------------------
step "3/7 cargo fmt --all -- --check"
if ! cargo fmt --all -- --check; then
    echo "" >&2
    echo "FAIL: 代码格式不符合 rustfmt。修复：cargo fmt --all" >&2
    exit 1
fi
echo "ok: rustfmt 通过"

# ---------------------------------------------------------------------------
# 4. schema 新鲜度
# ---------------------------------------------------------------------------
step "4/7 schema 新鲜度（berry-schema vs schema/berry-protocol.schema.json）"
if ! cargo run -q --locked -p berry-protocol --bin berry-schema > "$TMP_SCHEMA"; then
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
# 4b. env 文档核对
# ---------------------------------------------------------------------------
step "4b/7 env 文档核对（rust/scripts/check-env-docs.sh）"
if ! bash "$SCRIPT_DIR/check-env-docs.sh" --self-test || ! bash "$SCRIPT_DIR/check-env-docs.sh"; then
    echo "" >&2
    echo "FAIL: 生产代码里的 BERRY_* 环境变量没有在文档登记（rust/docs/architecture.md §4 环境变量总表）。" >&2
    exit 1
fi

# ---------------------------------------------------------------------------
# 4c. 浏览器 wasm 产物：按源码指纹从内容寻址缓存生成 pkg/（2.2-W0-07）
# ---------------------------------------------------------------------------
step "4c/7 browser wasm 产物（内容寻址缓存生成 + D10 体积）"
if ! bash "$SCRIPT_DIR/build-wasm-pkg.sh" --ensure; then
    echo "" >&2
    echo "FAIL: browser wasm 产物缺失或与当前源码不一致（缓存未命中且重建失败）。" >&2
    exit 1
fi
if ! bash "$SCRIPT_DIR/check-wasm-size.sh"; then
    echo "" >&2
    echo "FAIL: browser wasm 产物超过 D10 体积预算（见 rust/scripts/check-wasm-size.sh）。" >&2
    exit 1
fi
if ! bash "$SCRIPT_DIR/check-wasm-symbols.sh"; then
    echo "" >&2
    echo "FAIL: browser wasm 符号预算门禁未通过（见 rust/scripts/check-wasm-symbols.sh）。" >&2
    exit 1
fi

# ---------------------------------------------------------------------------
# 4d. hub-sla offline fixtures（healthy / slow / missing-sample / leading-space）
# ---------------------------------------------------------------------------
step "4d/7 hub-sla 自测（deploy/scripts/hub-sla.py --self-test）"
if ! python3 "$SCRIPT_DIR/../deploy/scripts/hub-sla.py" --self-test; then
    echo "" >&2
    echo "FAIL: hub-sla.py 指标 SLA 自测失败（缺样本/慢样本/注释缩进）。" >&2
    exit 1
fi

# ---------------------------------------------------------------------------
# 4e. 2.2-W0-08 工程底座自测（工具链/迁移号/合流防吞没/退役目录/计划 SHA）
# ---------------------------------------------------------------------------
step "4e/7 2.2-W0-08 工程底座自测（toolchain/migration/swallow/retired-dirs/plan-shas）"
if ! bash "$SCRIPT_DIR/next-migration.sh" --self-test \
    || ! bash "$SCRIPT_DIR/check-merge-swallow.sh" --self-test \
    || ! python3 "$SCRIPT_DIR/check-retired-dirs.py" --self-test \
    || ! python3 "$SCRIPT_DIR/check-plan-doc-shas.py" --self-test \
    || ! python3 "$SCRIPT_DIR/check-retired-dirs.py" \
    || ! bash "$SCRIPT_DIR/check-merge-swallow.sh"; then
    echo "" >&2
    echo "FAIL: 2.2-W0-08 工程底座规则自测或退役目录扫描失败。" >&2
    exit 1
fi

# ---------------------------------------------------------------------------
# 5. clippy
# ---------------------------------------------------------------------------
step "5/7 cargo clippy --workspace --all-targets"
CLIPPY_CMD=(cargo clippy --locked --workspace --all-targets)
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
# 6. tests
# ---------------------------------------------------------------------------
if [ "$QUICK" -eq 1 ]; then
    step "--quick: 跳过 6/7 cargo test --workspace"
else
    step "6/7 cargo test --workspace --no-fail-fast"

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
        case "${BERRY_CHECK_ALLOW_NO_DB:-}" in
            1|true|TRUE|yes|YES)
                echo "⚠ BERRY_TEST_MYSQL_URL 未设置且本地默认 MySQL 不可用；按 BERRY_CHECK_ALLOW_NO_DB 跳过带库测试（不算门禁）。"
                ;;
            *)
                echo "FAIL: 找不到测试用 MySQL（BERRY_TEST_MYSQL_URL 未设置，127.0.0.1:33307/33306 也不通）。" >&2
                echo "  起一个测试库（例如 docker run --rm -d -p 33307:3306 -e MYSQL_ROOT_PASSWORD=root mysql:8.0），" >&2
                echo "  或设置 BERRY_TEST_MYSQL_URL=mysql://root:root@127.0.0.1:33307/berry_test。" >&2
                echo "  带库测试静默跳过仍会显示绿色，所以这里直接失败；临时冒烟可设 BERRY_CHECK_ALLOW_NO_DB=1。" >&2
                exit 1
                ;;
        esac
    else
        export BERRY_TEST_REQUIRE_DB=1
        echo "测试使用 BERRY_TEST_MYSQL_URL=$BERRY_TEST_MYSQL_URL（BERRY_TEST_REQUIRE_DB=1：缺库会 panic，不会 skip）"
    fi

    # 按 CI 的环境跑：调用方环境里的 BERRY_* 一概不带（上面设的两个除外）。
    SCRUB=()
    UNWANTED=""
    while IFS= read -r name; do
        [ -n "$name" ] || continue
        SCRUB+=(-u "$name")
        UNWANTED="$UNWANTED $name"
    done < <(compgen -e | grep -E '^BERRY_' | grep -v -E '^BERRY_TEST_(MYSQL_URL|REQUIRE_DB)$' || true)
    if [ "${#SCRUB[@]}" -gt 0 ]; then
        echo "测试不带调用方环境里的 BERRY_*：$UNWANTED"
    fi
    if command -v cargo-nextest >/dev/null 2>&1; then
        echo "检测到 cargo-nextest：使用并行 nextest 运行全量 workspace 测试"
        if ! env ${SCRUB[@]+"${SCRUB[@]}"} cargo nextest run --locked --workspace --no-fail-fast; then
            echo "" >&2
            echo "FAIL: cargo nextest run --workspace --no-fail-fast 未通过。" >&2
            exit 1
        fi
    else
        if ! env ${SCRUB[@]+"${SCRUB[@]}"} cargo test --locked --workspace --no-fail-fast; then
            echo "" >&2
            echo "FAIL: cargo test --workspace --no-fail-fast 未通过。" >&2
            exit 1
        fi
    fi
fi

if [ "$QUICK" -eq 1 ]; then
    echo ""
    echo "PASS: check.sh 通过（--quick：迁移 + fmt + schema + env 文档 + clippy；已跳过 cargo test --workspace）"
else
    echo ""
    echo "PASS: check.sh 全部通过（迁移 + fmt + schema + env 文档 + clippy + cargo test --workspace --no-fail-fast）"
fi
