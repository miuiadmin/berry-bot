#!/usr/bin/env bash
# 暂存的 Rust 文件必须是 rustfmt 之后的样子——门禁第 2 步（rust/scripts/check.sh）查的是同一件事。
# 2026-12-29 一天里 tip 四次因为没格式化的提交而在那一步变红、CI 跟着红，每次都得有人再补一个 style 提交：
# 在这里停，比在门禁上红便宜。
#
# 查的是暂存内容，不是工作树：工作树里可能有别人还没提交的改动（多个会话共用一个工作树）。
# 做法是把暂存内容从标准输入喂给 rustfmt、再和输出逐字节比：rustfmt 只格式化这一个文件——
# 给它文件路径的话它会顺着 `mod x;` 把兄弟模块也查一遍（那些是工作树里的，可能是别人没提交的）。
# 本机找不到 rustfmt 时放行并说明——门禁那一步并不会因此变松。
#
# 用法：bash rust/scripts/check-staged-fmt.sh      （由 .githooks/pre-commit 调用；在仓库的任何目录下都能跑）
set -uo pipefail

ROOT=$(git rev-parse --show-toplevel 2>/dev/null) || exit 0
RUSTFMT=$(command -v rustfmt 2>/dev/null || true)
[ -n "$RUSTFMT" ] || RUSTFMT=$(rustup which rustfmt 2>/dev/null || true)
[ -n "$RUSTFMT" ] || { echo "rustfmt 不在 PATH 上、也经 rustup 找不到：跳过格式检查（门禁第 2 步仍会查）" >&2; exit 0; }

EDITION=$(sed -nE 's/^edition[[:space:]]*=[[:space:]]*"([0-9]+)".*/\1/p' "$ROOT/rust/Cargo.toml" | head -1)
EDITION=${EDITION:-2024}
CONFIG=()
[ -f "$ROOT/rust/rustfmt.toml" ] && CONFIG=(--config-path "$ROOT/rust/rustfmt.toml")

staged=$(git diff --cached --name-only --diff-filter=ACMR -- '*.rs')
[ -n "$staged" ] || exit 0

tmp=$(mktemp -d "${TMPDIR:-/tmp}/berry-staged-fmt.XXXXXX") || exit 1
trap 'rm -rf "$tmp"' EXIT

status=0
while IFS= read -r f; do
  [ -n "$f" ] || continue
  if ! git show ":$f" > "$tmp/staged.rs" 2>/dev/null; then
    echo "读不出暂存内容：$f" >&2
    status=1
    continue
  fi
  if ! "$RUSTFMT" --edition "$EDITION" ${CONFIG[@]+"${CONFIG[@]}"} < "$tmp/staged.rs" > "$tmp/formatted.rs" 2> "$tmp/err"; then
    echo "rustfmt 处理不了（多半是语法还没写完）：$f" >&2
    head -3 "$tmp/err" | sed 's/^/    /' >&2
    status=1
  elif ! cmp -s "$tmp/staged.rs" "$tmp/formatted.rs"; then
    echo "没过 rustfmt：$f" >&2
    status=1
  fi
done <<< "$staged"

if [ $status -ne 0 ]; then
  {
    echo ""
    echo "暂存的 Rust 文件里有 rustfmt 之后还会变的（上面列的）。"
    echo "修法：cargo fmt --all，再 git add 这些文件。门禁第 2 步和 CI 查的是同一件事。"
  } >&2
fi
exit $status
