#!/usr/bin/env bash
# 把上游 tiann/hapi 的改动同步进 Berry Bot —— 除了 android/。
#
# 安卓客户端是本仓库自己的实现（com.berry.hapi，Berry Design），不是上游 android/ 的补丁：
# 从上游合并 android/ 会把它整个覆盖掉（docs/UPSTREAM.md §3 规则 1）。所以这里只取其余目录，
# android/ 始终由我们自己维护。
#
# 用法：
#   ./scripts/sync-upstream.sh                       # 合并 upstream/main 到当前分支
#   UPSTREAM_BRANCH=main ./scripts/sync-upstream.sh  # 指定上游分支
# 建议在 sync/upstream-YYYYMMDD 分支上跑，解冲突、跑测试，再合回 main。
set -euo pipefail
cd "$(dirname "$0")/.."

UPSTREAM_BRANCH="${UPSTREAM_BRANCH:-main}"

if ! git remote get-url upstream >/dev/null 2>&1; then
  git remote add upstream https://github.com/tiann/hapi.git
fi

git fetch upstream "$UPSTREAM_BRANCH"

base="$(git merge-base HEAD "upstream/$UPSTREAM_BRANCH")"
echo "==> merge base: $base"
echo "==> upstream brings $(git rev-list --count "$base..upstream/$UPSTREAM_BRANCH") commit(s)"

if ! git diff --quiet "$base" "upstream/$UPSTREAM_BRANCH" -- android; then
  echo "==> 上游也动了 android/：那部分改动会被丢弃（本仓库的客户端为准）"
  git diff --stat "$base" "upstream/$UPSTREAM_BRANCH" -- android | tail -3
fi

echo "==> merging upstream/$UPSTREAM_BRANCH，保留我们的 android/"
git merge --no-ff --no-commit "upstream/$UPSTREAM_BRANCH" || {
  echo "==> 有冲突需要手工解：android/ 之外的按 docs/UPSTREAM.md §3，android/ 一律取我们的"
}

# 无论合并是否干净，android/ 都固定回我们自己的版本。
git checkout HEAD -- android
while IFS= read -r path; do
  [ -n "$path" ] || continue
  case "$path" in
    android/*) git rm -q -f --ignore-unmatch -- "$path" ;;
  esac
done < <(git diff --cached --name-only --diff-filter=A -- android)
git add -A android

cat <<'MSG'

==> 合并结果在索引里，尚未提交。接下来：
  1. `git status`：android/ 之外的冲突按 docs/UPSTREAM.md §3 处理（协议/契约以上游为准）
  2. 跑门禁：
       cd android && ./gradlew :core:protocol:test :core:data:testDebugUnitTest :app:testDebugUnitTest
  3. 提交，并在信息里写清同步到的上游提交：
       git commit -m "sync: upstream @ $(git rev-parse --short upstream/main)"
MSG
