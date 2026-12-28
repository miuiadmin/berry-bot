#!/usr/bin/env bash
# Berry Rust 迁移目录检查：编号唯一、命名规范、不重号、不换号（编号空档只提示、不拦）。
#
#   bash rust/scripts/check-migrations.sh                检查 rust/crates/berry-store/migrations/
#   bash rust/scripts/check-migrations.sh --dir <目录>   检查指定目录（演练 / 自测）
#   bash rust/scripts/check-migrations.sh --self-test    自检：造出重号、换号、坏名字，确认都会报错
#
# 为什么要有这一步：2026-12-28 两条并行线各建了一个 0020_*.sql（bots 与 session 列），
# 生产中枢启动时 sqlx 报 "migration 20 was previously applied but has been modified"，
# 停机 53 分钟。编号在生产库的 _sqlx_migrations 里是主键：已应用的编号不能重号、
# 不能换内容、不能换编号、不能删文件（那会让 sqlx 报 VersionMissing）。
#
# 这里是**提交前**的静态检查（check.sh 第 1 步，CI 同跑），只看文件名与内容，连不上库也能跑。
# 换装前对生产库逐条比 SHA-384 的预检在 deploy/scripts/host/hub-swap.sh（那边才能证明
# 「库里的版本号和这个构建里的一样」）。
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEFAULT_DIR="$SCRIPT_DIR/../crates/berry-store/migrations"

usage() {
    sed -n '2,11p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

sha384_of() {
    if command -v sha384sum >/dev/null 2>&1; then
        sha384sum "$1" | awk '{print $1}'
    elif command -v shasum >/dev/null 2>&1; then
        shasum -a 384 "$1" | awk '{print $1}'
    else
        openssl dgst -sha384 "$1" | awk '{print $NF}'
    fi
}

# 检查一个目录（子 shell 里跑，trap EXIT 清理临时文件）。
# 通过返回 0；不合规把原因逐条打到 stderr 并返回 1。
check_dir() (
    set -euo pipefail
    dir="$1"
    if [ ! -d "$dir" ]; then
        echo "FAIL: 没有迁移目录 $dir" >&2
        exit 1
    fi
    shopt -s nullglob
    files=("$dir"/*.sql)
    shopt -u nullglob
    if [ "${#files[@]}" -eq 0 ]; then
        echo "FAIL: $dir 下没有任何 *.sql 迁移" >&2
        exit 1
    fi

    tmp="$(mktemp "${TMPDIR:-/tmp}/berry-migrations.XXXXXX")"
    trap 'rm -f "$tmp"' EXIT

    bad=0
    for f in "${files[@]}"; do
        base="$(basename "$f")"
        if ! [[ "$base" =~ ^([0-9]{4})_([a-z0-9_]+)\.sql$ ]]; then
            echo "FAIL: 迁移文件名不合规：$base —— 应为 NNNN_小写名称.sql（如 0023_session_notes.sql）；已有文件不许改名" >&2
            bad=1
            continue
        fi
        digits="${BASH_REMATCH[1]}"
        ver=$((10#$digits))
        if [ "$ver" -lt 1 ]; then
            echo "FAIL: 迁移版本号不能是 0：$base" >&2
            bad=1
            continue
        fi
        printf '%s\t%s\t%s\n' "$ver" "$base" "$(sha384_of "$f")" >> "$tmp"
    done
    if [ "$bad" -ne 0 ]; then
        exit 1
    fi

    # 1) 重号：两条并行线各建一个 0020 —— 记进生产库 _sqlx_migrations 的版本号是主键，
    #    谁后换装谁 crash-loop。两个文件同为版本 N 就必须在提交前拒绝。
    dups="$(awk -F'\t' '{ if ($1 in first) print $1 "\t" first[$1] "\t" $2; else first[$1] = $2 }' "$tmp")"
    if [ -n "$dups" ]; then
        bad=1
        while IFS=$'\t' read -r ver a b; do
            [ -n "${ver:-}" ] || continue
            echo "FAIL: 两个迁移同为版本 $ver：$a 和 $b —— 编号必须唯一（已应用的编号不能重号；新迁移用 ls 取 MAX+1）" >&2
        done <<< "$dups"
    fi

    # 2) 空档：编号跳过某个数不算错——sqlx 按版本号记已应用的迁移，空档不影响库
    #    （并行线预留号、撤回未发布的号都会留下空档）。真正要拦的是「库里已应用的
    #    版本在树里不见了（被删/被改号）」，那只有换装前 hub-swap.sh 对生产库逐条
    #    SHA-384 对账时才知道；这里只提示，不拦。
    missing="$(awk -F'\t' '!seen[$1]++ { print $1 }' "$tmp" | sort -n | awk '{ if (NR == 1) { for (i = 1; i < $1; i++) print i } else { for (i = prev + 1; i < $1; i++) print i } prev = $1 }')"
    if [ -n "$missing" ]; then
        ranges="$(printf '%s\n' "$missing" | awk '
            { if (s == "") { s = $1; e = $1 } else if ($1 == e + 1) { e = $1 } else { printf "%04d", s; if (e != s) printf "..%04d", e; printf ", "; s = $1; e = $1 } }
            END { if (s != "") { printf "%04d", s; if (e != s) printf "..%04d", e } printf "\n" }')"
        echo "note: 迁移编号有空档，缺 $ranges（不算失败；换装前 hub-swap.sh 会逐条对生产库 _sqlx_migrations）"
    fi

    # 3) 换号：不同编号、内容完全一样（同一个迁移换个号再放一遍）——
    #    老的已打过、新的再打一遍会失败，或两条对不上校验和。
    same="$(awk -F'\t' '{ if ($3 in bysha) bysha[$3] = bysha[$3] " " $2; else bysha[$3] = $2 } END { for (h in bysha) { n = split(bysha[h], a, " "); if (n > 1) print bysha[h] } }' "$tmp")"
    if [ -n "$same" ]; then
        bad=1
        echo "FAIL: 不同编号的迁移内容完全相同：$same —— 同一个迁移不能换个编号再放一遍" >&2
    fi

    if [ "$bad" -ne 0 ]; then
        exit 1
    fi

    count="${#files[@]}"
    maxver="$(sort -n -k1,1 "$tmp" | tail -1 | cut -f1)"
    printf 'ok: %d 个迁移，编号唯一（最大 %04d），无同内容换号\n' "$count" "$maxver"
)

self_test() (
    set -euo pipefail
    root="$(mktemp -d "${TMPDIR:-/tmp}/berry-migrations-self.XXXXXX")"
    trap 'rm -rf "$root"' EXIT

    mkdir -p "$root/ok" "$root/dup" "$root/gap" "$root/same" "$root/name" "$root/zero"
    printf 'CREATE TABLE a (id INT);\n' > "$root/ok/0001_a.sql"
    printf 'CREATE TABLE b (id INT);\n' > "$root/ok/0002_b.sql"

    printf 'CREATE TABLE init (id INT);\n' > "$root/dup/0001_init.sql"
    printf 'CREATE TABLE bots (id INT);\n' > "$root/dup/0020_bots.sql"
    printf 'ALTER TABLE s ADD COLUMN x INT;\n' > "$root/dup/0020_session_x.sql"

    printf 'CREATE TABLE a (id INT);\n' > "$root/gap/0001_a.sql"
    printf 'CREATE TABLE c (id INT);\n' > "$root/gap/0003_c.sql"

    printf 'CREATE TABLE same (id INT);\n' > "$root/same/0001_one.sql"
    printf 'CREATE TABLE same (id INT);\n' > "$root/same/0002_two.sql"

    printf 'CREATE TABLE a (id INT);\n' > "$root/name/0001_a.sql"
    printf 'CREATE TABLE b (id INT);\n' > "$root/name/2-bad-name.sql"

    printf 'CREATE TABLE z (id INT);\n' > "$root/zero/0000_zero.sql"

    for d in ok gap dup same name zero; do
        case "$d" in
            ok)
                expect=0
                want="" ;;
            gap)
                # 空档只提示、不拦（并行线预留号/撤回未发布的号会留空档）。
                expect=0
                want="空档" ;;
            *)
                expect=1
                want="" ;;
        esac
        rc=0
        out="$(bash "${BASH_SOURCE[0]}" --dir "$root/$d" 2>&1)" || rc=$?
        if [ "$rc" -ne "$expect" ]; then
            echo "FAIL: 自检 $d 期望 exit=$expect 实际 exit=$rc（守卫坏了）" >&2
            printf '%s\n' "$out" >&2
            exit 1
        fi
        if [ -n "$want" ]; then
            case "$out" in
                *"$want"*) ;;
                *)
                    echo "FAIL: 自检 $d 的提示里没有「$want」" >&2
                    printf '%s\n' "$out" >&2
                    exit 1
                    ;;
            esac
        fi
    done
    echo "ok: check-migrations 自检通过（合规与空档 2 种放行；重号/换号/坏名/0 号 4 种拒绝）"
)

MODE=check
DIR="$DEFAULT_DIR"
while [ $# -gt 0 ]; do
    case "$1" in
        --self-test) MODE=self ;;
        --dir) DIR="${2:?--dir 要目录}"; shift ;;
        -h|--help) usage; exit 0 ;;
        *) echo "check-migrations: 未知参数: $1" >&2; usage >&2; exit 2 ;;
    esac
    shift
done

if [ "$MODE" = self ]; then
    self_test
else
    check_dir "$DIR"
fi