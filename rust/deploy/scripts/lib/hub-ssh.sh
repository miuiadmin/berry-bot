#!/usr/bin/env bash
# 源文件（被 deploy-hub.sh / deploy-web.sh source），不单独运行：到中枢主机的连接。
# 不用用户自己的 ~/.ssh/config（直连 22 端口和 aTrust 那条路都不稳），固定走腾讯跳板，连接复用
# （跳板对每分钟的新连接限速）。
#
# 环境变量：BERRY_HUB_SSH_HOST（默认生产主机）、BERRY_HUB_SSH_JUMP（跳板）、BERRY_HUB_SSH_KEY（私钥）
# 用法：hub_ssh_setup 之后用 "${HUB_SSH[@]}" <远端命令>；结束时 hub_ssh_close。
HUB_SSH_TMP=
HUB_SSH=()

hub_ssh_setup() {
  local host="${BERRY_HUB_SSH_HOST:-root@121.205.88.108}" jump="${BERRY_HUB_SSH_JUMP:-root@119.91.143.167}" key="${BERRY_HUB_SSH_KEY:-$HOME/.ssh/id_ed25519}"
  [ -f "$key" ] || { echo "✗ 没有 SSH 私钥 $key" >&2; exit 5; }
  HUB_SSH_TMP=$(mktemp -d "${TMPDIR:-/tmp}/berry-ssh.XXXXXX") || exit 5
  chmod 700 "$HUB_SSH_TMP"
  cat > "$HUB_SSH_TMP/cfg" <<EOF
Host jump
  HostName ${jump#*@}
  User ${jump%%@*}
  IdentityFile $key
  IdentitiesOnly yes
  BatchMode yes
  StrictHostKeyChecking accept-new
  ControlMaster auto
  ControlPath $HUB_SSH_TMP/j
  ControlPersist 900
  ConnectTimeout 20
  ServerAliveInterval 15
Host hub
  HostName ${host#*@}
  User ${host%%@*}
  ProxyJump jump
  IdentityFile $key
  IdentitiesOnly yes
  BatchMode yes
  StrictHostKeyChecking accept-new
  ControlMaster auto
  ControlPath $HUB_SSH_TMP/h
  ControlPersist 900
  ConnectTimeout 20
  ServerAliveInterval 15
EOF
  HUB_SSH=(ssh -F "$HUB_SSH_TMP/cfg" hub)
}

hub_ssh_close() {
  [ -n "$HUB_SSH_TMP" ] || return 0
  "${HUB_SSH[@]}" -O exit hub >/dev/null 2>&1 || true
  "${HUB_SSH[@]}" -O exit jump >/dev/null 2>&1 || true
  rm -rf "$HUB_SSH_TMP"
  HUB_SSH_TMP=
}

# hub_tar_to <本地目录> <远端目录>：把一个目录原样传过去（去掉 macOS 的 xattr，免得 GNU tar 报警）。
# 经跳板的链路会掉（2026-12-28 一次 47 MB 的上传在 1.3 MB 处断开，ssh 回 255）：整个目录重传是幂等的，
# 所以最多试三次。
hub_tar_to() {
  local attempt rc
  for attempt in 1 2 3; do
    rc=0
    COPYFILE_DISABLE=1 tar --no-xattrs -C "$1" -cf - . 2>/dev/null \
      | "${HUB_SSH[@]}" "mkdir -p '$2' && tar -C '$2' -xf - 2>&1 | { grep -v 'Ignoring unknown extended header' || true; }" || rc=$?
    [ "$rc" = 0 ] && return 0
    echo "  上传没完成（第 $attempt 次，退出码 $rc），重新上传…" >&2
    sleep 5
  done
  return 1
}

# hub_tip <仓库目录>：分支 tip 的完整哈希（rust-rewrite）
hub_tip() { git -C "$1" rev-parse refs/heads/rust-rewrite 2>/dev/null; }
