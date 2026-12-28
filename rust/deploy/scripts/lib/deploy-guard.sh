#!/usr/bin/env bash
# 源文件（被 deploy-hub.sh source），不单独运行：换装前的核对，都是纯函数，selftest.sh 在临时 git 仓库上验。
#
# 为什么要这道核对：2026-12-28 一天里多个会话并行换装。deploy-hub.sh 原来只在构建之后看一眼分支 tip 动没动；
# 上传要一分钟（还断过一次），这期间另一个换装可能已经完成，线上已经是更新的提交——这时再换上去，
# 拿来的构建就落后于线上，把别人刚上的改动顶掉了。两道闸：
#   本机：线上 /health 报的构建必须是待上提交的祖先（live_build_is_ancestor），不是就不上传；
#   主机：hub-swap.sh 拿到锁之后核对线上构建还是上传前读到的那个（--expect-live），变了就不换。
#
# live_build_is_ancestor <仓库目录> <线上构建> <待上提交>
#   退出码：0 是祖先；线上构建为空或在仓库里对不上提交时也是 0（只提示，不拦——老构建的标签未必是提交短哈希）；
#           1 不是祖先（拒绝）；2 待上提交本身在仓库里不存在。
live_build_is_ancestor() {
  local repo="$1" live="$2" tip="$3"
  git -C "$repo" cat-file -e "$tip^{commit}" 2>/dev/null || { echo "✗ 仓库里没有提交 $tip" >&2; return 2; }
  if [ -z "$live" ] || ! git -C "$repo" cat-file -e "$live^{commit}" 2>/dev/null; then
    echo "  （线上构建 ${live:-未知} 在这个仓库里对不上提交，不做祖先核对）"
    return 0
  fi
  if git -C "$repo" merge-base --is-ancestor "$live" "$tip" 2>/dev/null; then
    echo "  线上构建 $live 是待上提交的祖先"
    return 0
  fi
  echo "✗ 线上构建 $live 不是待上提交 $tip 的祖先：线上跑的是另一条线上的构建（别的分支，或不是从 tip 出的构建），从 $tip 换上去会把它顶掉。" >&2
  echo "  先看清楚线上比待上提交多了什么：git -C \"$repo\" log --oneline $tip..$live" >&2
  return 1
}

# live_build <站点地址>：/health 报的构建号；中枢不回答时输出空串（停机中的换装必须能走）。
live_build() {
  curl -fsS -m 10 "$1/health" 2>/dev/null | python3 -c 'import json,sys; print(json.load(sys.stdin).get("build") or "")' 2>/dev/null || true
}
