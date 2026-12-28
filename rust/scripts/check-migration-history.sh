#!/usr/bin/env bash
# 迁移「只增不改」的历史检查：相对一个基线提交，已提交的迁移文件不能被修改、删除或改名；
# 只允许新增文件（编号空档不算错；编号唯一/不换号由 check-migrations.sh 查，换装前对生产库的
# SHA-384 对账在 deploy/scripts/host/hub-swap.sh）。
#
#   bash rust/scripts/check-migration-history.sh            默认基线 HEAD^1（对比工作树）
#   bash rust/scripts/check-migration-history.sh --base <ref>
#   bash rust/scripts/check-migration-history.sh --repo <dir>    （自测 / 别的仓库）
#   bash rust/scripts/check-migration-history.sh --self-test
#
# 为什么：迁移文件一旦被某个构建应用，生产库 _sqlx_migrations 里就按文件字节的 SHA-384 记着它。
# 再改内容（VersionMismatch）、删文件（VersionMissing）或换编号，换上去中枢起不来——2026-12-28
# 0130–14:33 的 0020 同号 crash-loop（停机 53 分钟）就是这一类。这里在提交层面先拦。
# 浅克隆（只有 1 个提交、基线不可达）时打印 note 并跳过，不算失败。
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MIGRATION_DIR="rust/crates/berry-store/migrations"
REPO_ROOT="$(git -C "$SCRIPT_DIR" rev-parse --show-toplevel 2>/dev/null || true)"
BASE="HEAD^1"
MODE=check

usage() {
    sed -n '2,16p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

check() {
    local repo="$1" base="$2"
    if [ -z "$repo" ] || ! git -C "$repo" rev-parse --git-dir >/dev/null 2>&1; then
        echo "FAIL: 不在 git 仓库里：$repo" >&2
        return 2
    fi
    # 基线可以是提交、分支或 tag；解析不到（浅克隆只有一个提交）就跳过
    if ! git -C "$repo" rev-parse --verify --quiet "${base}^{commit}" >/dev/null 2>&1; then
        echo "note: 基线提交 $base 不可达（浅克隆/首个提交）——跳过迁移只增不改检查"
        return 0
    fi
    local changes
    changes="$(git -C "$repo" diff --name-status --diff-filter=MDR "$base" -- "$MIGRATION_DIR")"
    if [ -z "$changes" ]; then
        local added
        added="$(git -C "$repo" diff --name-only --diff-filter=A "$base" -- "$MIGRATION_DIR" | wc -l | tr -d ' ')"
        echo "ok: 相对 ${base} 的迁移目录只有新增（新增 $added 个），没有已提交迁移被修改/删除/改名"
        return 0
    fi
    echo "FAIL: 已提交的迁移文件只能新增——不能改内容、删除或改名（相对 ${base}）：" >&2
    while IFS=$'\t' read -r status path oldpath; do
        [ -n "${path:-}" ] || continue
        case "$status" in
            M) echo "   修改  $path" >&2 ;;
            D) echo "   删除  $path" >&2 ;;
            R*) echo "   改名  ${oldpath:-?} → $path" >&2 ;;
            *) echo "   $status  $path" >&2 ;;
        esac
    done <<< "$changes"
    echo "   已应用的迁移在生产库 _sqlx_migrations 里按 SHA-384 记着：改内容→VersionMismatch、删文件→VersionMissing、换编号→起不来。" >&2
    echo "   要改 schema 就加一个新文件（更大的编号，往下的空档可以空着）；旧文件保持原样。" >&2
    return 1
}

self_test() {
    local repo; repo="$(mktemp -d "${TMPDIR:-/tmp}/berry-mig-hist.XXXXXX")"
    trap 'rm -rf "$repo"' RETURN
    git -C "$repo" init -q
    git -C "$repo" -c user.email=t@t -c user.name=t commit --allow-empty -qm base
    mkdir -p "$repo/$MIGRATION_DIR"
    printf 'CREATE TABLE a (id INT);\n' > "$repo/$MIGRATION_DIR/0001_a.sql"
    git -C "$repo" add -A && git -C "$repo" -c user.email=t@t -c user.name=t commit -qm one
    printf 'CREATE TABLE b (id INT);\n' > "$repo/$MIGRATION_DIR/0002_b.sql"
    git -C "$repo" add -A && git -C "$repo" -c user.email=t@t -c user.name=t commit -qm two

    local rc=0
    bash "${BASH_SOURCE[0]}" --repo "$repo" --base HEAD^1 >/dev/null 2>&1 || rc=$?
    if [ "$rc" != 0 ]; then echo "FAIL: 自检 只新增 应当放行，实际 exit=$rc" >&2; return 1; fi

    printf 'ALTER TABLE a ADD COLUMN x INT;\n' >> "$repo/$MIGRATION_DIR/0001_a.sql"
    rc=0; bash "${BASH_SOURCE[0]}" --repo "$repo" --base HEAD^1 >/dev/null 2>&1 || rc=$?
    if [ "$rc" != 1 ]; then echo "FAIL: 自检 改已提交迁移 应当 exit=1，实际 exit=$rc" >&2; return 1; fi
    git -C "$repo" checkout -q -- "$MIGRATION_DIR/0001_a.sql"

    git -C "$repo" rm -q "$MIGRATION_DIR/0002_b.sql"
    git -C "$repo" -c user.email=t@t -c user.name=t commit -qm del
    rc=0; bash "${BASH_SOURCE[0]}" --repo "$repo" --base HEAD^1 >/dev/null 2>&1 || rc=$?
    if [ "$rc" != 1 ]; then echo "FAIL: 自检 删已提交迁移 应当 exit=1，实际 exit=$rc" >&2; return 1; fi

    # 基线不可达（浅克隆）→ 跳过 0
    rc=0; bash "${BASH_SOURCE[0]}" --repo "$repo" --base 0000000000000000000000000000000000000000 >/dev/null 2>&1 || rc=$?
    if [ "$rc" != 0 ]; then echo "FAIL: 自检 基线不可达 应当 exit=0，实际 exit=$rc" >&2; return 1; fi
    echo "ok: check-migration-history 自检通过（只新增放行；改内容/删除拒绝；基线不可达跳过）"
}

while [ $# -gt 0 ]; do
    case "$1" in
        --base) BASE="${2:?}"; shift 2 ;;
        --base=*) BASE="${1#*=}"; shift ;;
        --repo) REPO_ROOT="${2:?}"; shift 2 ;;
        --repo=*) REPO_ROOT="${1#*=}"; shift ;;
        --self-test) MODE=self; shift ;;
        -h|--help) usage; exit 0 ;;
        *) echo "check-migration-history: 未知参数 $1" >&2; usage >&2; exit 2 ;;
    esac
done

if [ "$MODE" = self ]; then
    self_test
else
    check "$REPO_ROOT" "$BASE"
fi
