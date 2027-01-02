#!/usr/bin/env bash
# 部署 / 迁移脚本自测（纯沙盒：临时目录 + 假 systemctl/curl/mysql/mysqldump；不碰生产、不碰运行栈、不需要 docker）。
#
#   bash rust/deploy/scripts/selftest.sh
#
# 覆盖（2026-12-28 复盘里「部署脚本没有自测」的欠账）：
#   1) backup.sh        清单 SHA256SUMS 可验；备份根目录名以 berry- 开头时裁剪不删根（12-27 删根事故回归）
#   2) host/hub-swap.sh 迁移预检（--dry-run）：对得上放行；重号 / 改内容 / 库里有而构建没有 / 同内容换号 → 退出码 3；
#                      真换一遍（假 systemctl/curl/mysql）：--expect-live 与线上一致 → 换好（0）；上传期间线上构建变了 → 拒绝（3，没有换）
#   3) host/web-swap.sh 换装成功；线上入口变了拒绝（3）；换后核对不过自动回滚（1）
#   4) host/hub-rollback.sh  迁移快照对账（不一致拒绝 3）；回滚成功换二进制、留 rollback-from、写台账
#   5) restore-drill.sh 参数校验（真演练要 docker，由它自己挡）
#   6) lib/deploy-guard.sh  线上构建必须是待上提交的祖先（临时 git 仓库）：祖先放行；别的分支上的拒绝；对不上提交的只提示
#   7) host/hub-prune.sh    回滚件按类只留最近 N 份：干跑只列不删；--apply 删的正好是列出的；在跑的 / last-good / bad / 不到年龄的 /
#                           放着 env 备份的暂存目录不碰；--only 只动一类；--keep 0 不清理
#   8) rescue/rescue.sh     验签 / 新鲜度 / nonce 防重放 / restart 兜底启动（假 curl/launchctl/pkill）
#
# 需要 GNU coreutils（sha384sum、flock）与 python3——CI 的 ubuntu job 与主机上跑；macOS 上 hub-swap 的
# sha384sum 用例会被跳过（主机脚本本来也只在主机上跑）。
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IS_LINUX=0; [ "$(uname -s 2>/dev/null || true)" = "Linux" ] && IS_LINUX=1
FAILED=0
PASSED=0
ok() { PASSED=$((PASSED + 1)); echo "  ✔ $*"; }
bad() { FAILED=$((FAILED + 1)); echo "  ✘ $*" >&2; }

# expect_rc <want> <说明> <命令...>
expect_rc() {
  local want="$1" name="$2"; shift 2
  local rc=0 out
  out=$("$@" 2>&1) || rc=$?
  if [ "$rc" = "$want" ]; then
    ok "$name（exit $rc）"
  else
    bad "$name：期望 exit $want，实际 exit $rc"
    printf '%s\n' "$out" | tail -12 | sed 's/^/      /' >&2
  fi
}

# ---------------------------------------------------------------- 1) backup.sh
test_backup() {
  echo "== 1) backup.sh（备份清单 + 裁剪不删根）"
  local t; t="$(mktemp -d "${TMPDIR:-/tmp}/berry-selftest-backup.XXXXXX")"
  mkdir -p "$t/fakebin" "$t/blobs" "$t/berry-backups/berry-20260101-000001" "$t/berry-backups/berry-20260102-000002" \
           "$t/berry-backups/berry-20260103-000003" "$t/berry-backups/berry-20260104-000004"
  printf '#!/usr/bin/env bash\necho "-- fake dump"\n' > "$t/fakebin/mysqldump"
  chmod +x "$t/fakebin/mysqldump"
  echo "blob" > "$t/blobs/a.bin"
  mkdir -p "$t/offsite"
  cat > "$t/fakebin/age" <<'EOF'
#!/usr/bin/env bash
out=""
while [ $# -gt 0 ]; do
  case "$1" in -o) out="$2"; shift 2 ;; *) shift ;; esac
done
[ -n "$out" ] || exit 2
{ printf 'AGE1:'; cat; } > "$out"
EOF
  cat > "$t/fakebin/rsync" <<'EOF'
#!/usr/bin/env bash
dest="${!#}"
# src is the last argument before the remote spec (skip -e "ssh ..." pairs)
src=""
prev=""
for a in "$@"; do
  case "$a" in http*|*:*) ;;
    -*) ;;
    *) if [ -f "$a" ]; then src="$a"; fi ;;
  esac
done
[ -n "$src" ] || exit 2
cp "$src" "$FAKE_OFFSITE_DIR/$(basename "$src")"
EOF
  cat > "$t/fakebin/ssh" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "${!#}" >> "$FAKE_OFFSITE_LOG"
exit 0
EOF
  chmod +x "$t/fakebin/age" "$t/fakebin/rsync" "$t/fakebin/ssh"

  if PATH="$t/fakebin:$PATH" FAKE_OFFSITE_DIR="$t/offsite" FAKE_OFFSITE_LOG="$t/offsite.log" \
      BERRY_OFFSITE_HOST=root@offsite.test BERRY_OFFSITE_DIR=/srv/berry BERRY_AGE_RECIPIENT=age1testkey \
      BERRY_OFFSITE_KEEP=2 bash "$SCRIPT_DIR/backup.sh" --mysql "mysql://u:p@127.0.0.1:3306/berry" \
      --mysql-container none --blob-dir "$t/blobs" --backup-dir "$t/berry-backups" --keep 2 >"$t/out.log" 2>&1; then
    ok "backup.sh 跑完（含 age 加密异地同步）"
  else
    bad "backup.sh 失败"; tail -10 "$t/out.log" | sed 's/^/      /' >&2; rm -rf "$t"; return
  fi
  local off; off="$(ls "$t/offsite"/*.tar.age 2>/dev/null | head -1)"
  if [ -f "$off" ] && [ "$(head -c 5 "$off")" = "AGE1:" ] && ! grep -aq "fake dump" "$off"; then
    ok "异地副本经 age 加密（AGE1: 前缀，不含明文 dump）"
  else
    bad "异地加密副本缺失或泄露明文"
  fi
  if grep -q 'tail -n +3' "$t/offsite.log" 2>/dev/null; then ok "异地保留窗口按 BERRY_OFFSITE_KEEP=2 执行"; else bad "异地保留窗口命令未执行"; fi
  if [ -d "$t/berry-backups" ]; then ok "备份根目录 berry-backups 还在（不删根）"; else bad "备份根目录被删了（12-27 删根 bug 回归）"; fi
  local n; n="$(find "$t/berry-backups" -mindepth 1 -maxdepth 1 -type d -name 'berry-*' | wc -l | tr -d ' ')"
  if [ "$n" = 2 ]; then ok "keep 2：只剩 2 份备份（旧 4 份裁掉，根保留）"; else bad "keep 2 之后有 $n 份备份（期望 2）"; fi
  local newest; newest="$(ls -dt "$t/berry-backups"/berry-*/ 2>/dev/null | head -1)"
  if [ -n "$newest" ] && [ -f "$newest/SHA256SUMS" ]; then
    local rc=0
    ( cd "$newest" && if command -v shasum >/dev/null 2>&1; then shasum -a 256 -c SHA256SUMS; else sha256sum -c SHA256SUMS; fi ) >/dev/null 2>&1 || rc=$?
    if [ "$rc" = 0 ]; then ok "新备份的 SHA256SUMS 逐项校验通过"; else bad "新备份的 SHA256SUMS 校验失败"; fi
  else
    bad "新备份里没有 SHA256SUMS"
  fi
  rm -rf "$t"
}

# ------------------------------------------------------------- 2) hub-swap.sh
# 造一个 stage 目录（berry-hub + SHA256SUMS + migrations/*.sql）与假 mysql 的已应用行。
make_stage() {  # <dir> ; writes files, prints nothing
  local d="$1"
  mkdir -p "$d/migrations"
  printf 'fake hub binary %s\n' "$d" > "$d/berry-hub"; chmod +x "$d/berry-hub"
  printf '%s  berry-hub\n' "$(sha256sum "$d/berry-hub" | awk '{print $1}')" > "$d/SHA256SUMS"
}
applied_row() {  # <file> <version>
  printf '%s\t%s\n' "$2" "$(sha384sum "$1" | awk '{print tolower($1)}')"
}

test_hub_swap() {
  echo "== 2) hub-swap.sh 迁移预检（--dry-run，假 mysql）"
  if [ "$IS_LINUX" = 0 ]; then
    echo "  - 跳过：主机脚本只在 Linux 上跑（macOS 缺 GNU coreutils / flock）"
    return
  fi
  if ! command -v sha384sum >/dev/null 2>&1; then
    echo "  - 跳过：没有 sha384sum（非 GNU coreutils；主机脚本只在 Linux 上跑）"
    return
  fi
  local t; t="$(mktemp -d "${TMPDIR:-/tmp}/berry-selftest-swap.XXXXXX")"
  mkdir -p "$t/fake" "$t/bin"
  printf 'live-build\n' > "$t/bin/berry-hub"; chmod +x "$t/bin/berry-hub"
  printf 'BERRY_HUB_MYSQL_URL=mysql://u:p@127.0.0.1:3306/berry\nBERRY_CLIENT_TOKEN=tok\n' > "$t/hub.env"
  cat > "$t/fake/mysql" <<EOF
#!/usr/bin/env bash
if printf '%s\n' "\$@" | grep -q '_sqlx_migrations'; then
  cat "$t/applied.tsv"
fi
EOF
  chmod +x "$t/fake/mysql"
  hs() {
    env PATH="$t/fake:$PATH" BERRY_HUB_BIN_DIR="$t/bin" BERRY_HUB_UNIT=berry-rust-hub.service \
      BERRY_HUB_ENV_FILE="$t/hub.env" BERRY_HUB_MYSQL="$t/fake/mysql" BERRY_HUB_LEDGER="$t/deploys.log" \
      BERRY_HUB_LOCK="$t/swap.lock" BERRY_HUB_HEALTH_URL="http://127.0.0.1:1/health" \
      BERRY_HUB_PUBLIC_URL="http://127.0.0.1:1" BERRY_HUB_GATE_SECS=5 BERRY_HUB_GATE_SOAK=1 \
      bash "$SCRIPT_DIR/host/hub-swap.sh" "$@"
  }

  # A) 对得上：放行
  make_stage "$t/a"
  printf 'CREATE TABLE a (id INT);\n' > "$t/a/migrations/0001_a.sql"
  printf 'CREATE TABLE b (id INT);\n' > "$t/a/migrations/0002_b.sql"
  { applied_row "$t/a/migrations/0001_a.sql" 1; applied_row "$t/a/migrations/0002_b.sql" 2; } > "$t/applied.tsv"
  expect_rc 0 "迁移预检通过（库与目录逐条 SHA-384 对上）" hs --dir "$t/a" --label a --dry-run

  # B) 重号：两条 0020
  make_stage "$t/b"
  printf 'CREATE TABLE bots (id INT);\n' > "$t/b/migrations/0001_init.sql"
  printf 'CREATE TABLE bots (id INT);\n' > "$t/b/migrations/0020_bots.sql"
  printf 'ALTER TABLE s ADD COLUMN x INT;\n' > "$t/b/migrations/0020_session_x.sql"
  applied_row "$t/b/migrations/0001_init.sql" 1 > "$t/applied.tsv"
  expect_rc 3 "同号两个迁移（0020 撞号）→ 拒绝" hs --dir "$t/b" --label b --dry-run

  # C) 已应用的迁移被改了内容
  make_stage "$t/c"
  printf 'CREATE TABLE a (id INT);\n-- changed later\n' > "$t/c/migrations/0001_a.sql"
  printf '1\t%s\n' "$(printf '' | sha384sum | awk '{print tolower($1)}')" > "$t/applied.tsv"
  expect_rc 3 "已应用迁移内容变了（VersionMismatch）→ 拒绝" hs --dir "$t/c" --label c --dry-run

  # D) 库里有构建里没有的版本（VersionMissing）
  make_stage "$t/d"
  printf 'CREATE TABLE a (id INT);\n' > "$t/d/migrations/0001_a.sql"
  { applied_row "$t/d/migrations/0001_a.sql" 1
    printf '9\t%s\n' "$(printf 'x' | sha384sum | awk '{print tolower($1)}')"; } > "$t/applied.tsv"
  expect_rc 3 "库里有而构建里没有的迁移（VersionMissing）→ 拒绝" hs --dir "$t/d" --label d --dry-run

  # E) 同内容换个编号再放一遍
  make_stage "$t/e"
  printf 'CREATE TABLE same (id INT);\n' > "$t/e/migrations/0001_one.sql"
  cp "$t/e/migrations/0001_one.sql" "$t/e/migrations/0002_two.sql"
  applied_row "$t/e/migrations/0001_one.sql" 1 > "$t/applied.tsv"
  expect_rc 3 "同内容换号（旧的打过、新的再来一遍）→ 拒绝" hs --dir "$t/e" --label e --dry-run

  # F) 真换一遍（不 --dry-run）：假的 systemctl / journalctl / curl（/health 报 FAKE_HUB_BUILD）/
  #    mysql（max(version) 答 2，其余吐已应用行）。
  make_stage "$t/f"
  printf 'CREATE TABLE a (id INT);\n' > "$t/f/migrations/0001_a.sql"
  printf 'CREATE TABLE b (id INT);\n' > "$t/f/migrations/0002_b.sql"
  { applied_row "$t/f/migrations/0001_a.sql" 1; applied_row "$t/f/migrations/0002_b.sql" 2; } > "$t/applied.tsv"
  printf '#!/usr/bin/env bash\ncase "${1:-}" in\n  is-active) echo active ;;\n  show) echo 0 ;;\n  *) exit 0 ;;\nesac\n' > "$t/fake/systemctl"
  printf '#!/usr/bin/env bash\necho "(fake log)"\n' > "$t/fake/journalctl"
  cat > "$t/fake/mysql" <<MYEOF
#!/usr/bin/env bash
case "\$*" in
  *max\\(version\\)*) echo 2 ;;
  *description*) echo b ;;
  *) cat "$t/applied.tsv" ;;
esac
MYEOF
  cat > "$t/fake/curl" <<'CURL'
#!/usr/bin/env bash
has_w=0; is_post=0
for a in "$@"; do case "$a" in *http_code*) has_w=1 ;; POST) is_post=1 ;; esac; done
if [ "$has_w" = 1 ]; then
  if [ "$is_post" = 1 ]; then echo 401; else echo 200; fi
else
  echo "{\"status\":\"ok\",\"version\":\"x\",\"dbOk\":true,\"build\":\"${FAKE_HUB_BUILD:-bbbb2222}\"}"
fi
CURL
  chmod +x "$t/fake/"*
  hsw() {  # 真换：跳过备份和冒烟（沙盒里没有 backup.sh / hub-smoke.py）
    env PATH="$t/fake:$PATH" FAKE_HUB_BUILD="${FAKE_HUB_BUILD:-bbbb2222}" BERRY_HUB_BIN_DIR="$t/bin" BERRY_HUB_UNIT=berry-rust-hub.service \
      BERRY_HUB_ENV_FILE="$t/hub.env" BERRY_HUB_MYSQL="$t/fake/mysql" BERRY_HUB_LEDGER="$t/deploys.log" \
      BERRY_HUB_LOCK="$t/swap.lock" BERRY_HUB_HEALTH_URL="http://127.0.0.1:1/health" \
      BERRY_HUB_PUBLIC_URL="http://127.0.0.1:1" BERRY_HUB_GATE_SECS=5 BERRY_HUB_GATE_SOAK=1 BERRY_HUB_MIGRATIONS_ROOT="$t/mig" \
      bash "$SCRIPT_DIR/host/hub-swap.sh" --no-backup --no-smoke "$@"
  }
  FAKE_HUB_BUILD=aaaa1111
  expect_rc 3 "上传期间线上构建变了（开始时 bbbb2222，现在 aaaa1111）→ 拒绝，没有换（exit 3）" \
    hsw --dir "$t/f" --label f1 --commit cccc3333 --expect-live bbbb2222
  if [ "$(cat "$t/bin/berry-hub")" = "live-build" ]; then ok "被拒绝的那次没有动二进制"; else bad "被拒绝的那次动了二进制"; fi
  if [ "$(ls "$t/bin" | grep -vc '^berry-hub$')" = 0 ]; then ok "被拒绝的那次没有留回滚件"; else bad "被拒绝的那次留了回滚件：$(ls "$t/bin")"; fi
  if grep -q "label=f1 .*result=refused live-build-changed" "$t/deploys.log" 2>/dev/null; then ok "台账记了 refused live-build-changed"; else bad "台账没有 refused 行"; fi

  FAKE_HUB_BUILD=bbbb2222
  expect_rc 0 "--expect-live 与线上一致 → 换好并通过门禁（exit 0）" hsw --dir "$t/f" --label f2 --commit bbbb2222 --expect-live bbbb2222
  if [ "$(cat "$t/bin/berry-hub")" = "fake hub binary $t/f" ]; then ok "live 换成了新构建"; else bad "live 没换成新构建"; fi
  if [ "$(cat "$t/bin/berry-hub.prev-f2" 2>/dev/null)" = "live-build" ]; then ok "旧构建留作 berry-hub.prev-f2"; else bad "没有留 berry-hub.prev-f2"; fi
  if grep -q "label=f2 .*result=ok" "$t/deploys.log" 2>/dev/null; then ok "台账记了 ok"; else bad "台账没有 ok 行"; fi

  # 上传期间别人把同一个提交先上了：线上已是这次要上的构建 → 不算「变了」，走下面的「已在跑，不换」
  expect_rc 0 "线上已经是这次要上的提交 → 不拦，已在跑不换（exit 0）" hsw --dir "$t/f" --label f3 --commit bbbb2222 --expect-live aaaa1111
  if [ "$(cat "$t/bin/berry-hub")" = "fake hub binary $t/f" ] && [ ! -e "$t/bin/berry-hub.prev-f3" ]; then ok "同一个提交先被别人上了时什么都没动"; else bad "同一个提交的重复换装动了东西"; fi

  # 中枢不回答 /health（停机中）：无法核对，不拦；换上去后沙盒里等不到健康 → 门禁不过 → 换回原构建（exit 2）
  rm -f "$t/fake/curl"; printf '#!/usr/bin/env bash\nexit 7\n' > "$t/fake/curl"; chmod +x "$t/fake/curl"
  expect_rc 2 "中枢不回答 /health：不拦换装（沙盒里等不到健康 → exit 2），二进制没丢" hsw --dir "$t/f" --label f4 --commit bbbb2222 --expect-live aaaa1111
  if [ "$(cat "$t/bin/berry-hub")" = "fake hub binary $t/f" ]; then ok "停机中的换装没被拦住，二进制还是完整的"; else bad "二进制丢了：$(cat "$t/bin/berry-hub")"; fi

  rm -rf "$t"
}

# -------------------------------------------------------------- 3) web-swap.sh
test_web_swap() {
  echo "== 3) web-swap.sh（沙盒目录 + 假 curl）"
  if [ "$IS_LINUX" = 0 ]; then
    echo "  - 跳过：主机脚本只在 Linux 上跑（macOS 缺 flock）"
    return
  fi
  local t; t="$(mktemp -d "${TMPDIR:-/tmp}/berry-selftest-web.XXXXXX")"
  mkdir -p "$t/fake" "$t/root/web/assets" "$t/new/assets" "$t/new2/assets"
  printf '<script src="assets/index-old.js"></script>\n' > "$t/root/web/index.html"
  echo old > "$t/root/web/assets/index-old.js"
  printf '<script src="assets/index-new.js"></script>\n' > "$t/new/index.html"
  echo new > "$t/new/assets/index-new.js"
  printf '<script src="assets/index-new2.js"></script>\n' > "$t/new2/index.html"
  echo new2 > "$t/new2/assets/index-new2.js"
  cat > "$t/fake/curl" <<'EOF'
#!/usr/bin/env bash
url=""; has_w=0; is_post=0; is_head=0
for a in "$@"; do
  case "$a" in http*) url="$a" ;; *http_code*) has_w=1 ;; POST) is_post=1 ;; -I|--head) is_head=1 ;; esac
done
case "$url" in
  */version.json)
    if [ -n "${FAKE_WEB_BAD_VERSION:-}" ]; then
      echo "FAIL version.json broken"
      exit 1
    fi
    if [ "$is_head" = 1 ]; then
      printf 'HTTP/1.1 200 OK
Cache-Control: no-store
Content-Type: application/json

'
    else
      printf '{"gitSha":"%s","buildNumber":1}
' "${FAKE_WEB_VERSION_SHA:-1234abcd}"
    fi
    exit 0 ;;
esac
if [ "$has_w" = 1 ]; then
  if [ -n "${FAKE_WEB_BROKEN:-}" ]; then echo 404; else echo 200; fi
elif [ "$is_post" = 1 ]; then
  echo 401
else
  cat "$FAKE_WEB_LIVE/index.html" 2>/dev/null || true
fi
EOF
  chmod +x "$t/fake/curl"
  ws() {
    env PATH="$t/fake:$PATH" FAKE_WEB_LIVE="$t/root/web" FAKE_WEB_BROKEN="${FAKE_WEB_BROKEN:-}" FAKE_WEB_VERSION_SHA="${FAKE_WEB_VERSION_SHA:-1234abcd}" FAKE_WEB_BAD_VERSION="${FAKE_WEB_BAD_VERSION:-}" \
      BERRY_WEB_ROOT="$t/root" BERRY_HUB_PUBLIC_URL="http://web.test" BERRY_WEB_LEDGER="$t/ledger" \
      BERRY_WEB_LOCK="$t/lock" bash "$SCRIPT_DIR/host/web-swap.sh" "$@"
  }
  expect_rc 0 "换装成功（新入口在、旧站留作 web.prev-new1、台账 ok）" ws --dir "$t/new" --label new1 --expect-entry assets/index-old.js
  if grep -q "index-new.js" "$t/root/web/index.html" 2>/dev/null; then ok "live 站点换到了新入口"; else bad "live 站点没有换到新入口"; fi
  if [ -d "$t/root/web.prev-new1" ] && [ -f "$t/root/web.prev-new1/index.html" ]; then ok "旧站点留作 web.prev-new1"; else bad "旧站点没留 web.prev-new1"; fi

  expect_rc 3 "线上入口已不是构建时看到的那个 → 拒绝（不换）" ws --dir "$t/new2" --label new2 --expect-entry assets/index-old.js

  FAKE_WEB_BROKEN=1
  expect_rc 1 "换后经 nginx 核对不过 → 自动回滚（exit 1）" ws --dir "$t/new2" --label new3 --expect-entry assets/index-new.js
  FAKE_WEB_BROKEN=
  if grep -q "index-new.js" "$t/root/web/index.html" 2>/dev/null; then ok "核对不过后 live 回到旧入口"; else bad "核对不过后 live 没有回到旧入口"; fi
  if grep -q "web .*label=new3 .*result=rolled-back" "$t/ledger" 2>/dev/null; then ok "台账记了 rolled-back"; else bad "台账没有 rolled-back 行"; fi

  rm -rf "$t"
}

# ---------------------------------------------------------- 4) hub-rollback.sh
test_hub_rollback() {
  echo "== 4) hub-rollback.sh（沙盒：假 systemctl/curl/mysql，迁移快照对账 + 回滚成功）"
  if [ "$IS_LINUX" = 0 ] || ! command -v flock >/dev/null 2>&1 || ! command -v sha384sum >/dev/null 2>&1; then
    echo "  - 跳过：没有 flock / sha384sum（同一套主机脚本只在 Linux 上跑）"
    return
  fi
  local t; t="$(mktemp -d "${TMPDIR:-/tmp}/berry-selftest-rollback.XXXXXX")"
  mkdir -p "$t/bin" "$t/fake" "$t/migrations"
  printf 'live-v2\n' > "$t/bin/berry-hub"; chmod +x "$t/bin/berry-hub"
  printf 'old-v1\n' > "$t/bin/berry-hub.prev-old"; chmod +x "$t/bin/berry-hub.prev-old"
  local old_sha; old_sha="$(sha256sum "$t/bin/berry-hub.prev-old" | cut -c1-12)"
  mkdir -p "$t/migrations/$old_sha"
  printf 'ALTER TABLE t ADD COLUMN c INT;\n' > "$t/migrations/$old_sha/0021_t.sql"
  local hx; hx="$(sha384sum "$t/migrations/$old_sha/0021_t.sql" | awk '{print tolower($1)}')"
  printf 'BERRY_HUB_MYSQL_URL=mysql://u:p@127.0.0.1:3306/berry\nBERRY_CLIENT_TOKEN=tok\n' > "$t/hub.env"
  printf '#!/usr/bin/env bash\nprintf "21\\t%s\\n"\n' "$hx" > "$t/fake/mysql"; chmod +x "$t/fake/mysql"
  cat > "$t/fake/systemctl" <<'EOF'
#!/usr/bin/env bash
case "${1:-}" in
  is-active) echo active ;;
  show) echo 0 ;;
  *) exit 0 ;;
esac
EOF
  cat > "$t/fake/journalctl" <<'EOF'
#!/usr/bin/env bash
echo "(fake log)"
EOF
  cat > "$t/fake/curl" <<'EOF'
#!/usr/bin/env bash
has_w=0; is_post=0
for a in "$@"; do case "$a" in *http_code*) has_w=1 ;; POST) is_post=1 ;; esac; done
if [ "$has_w" = 1 ]; then
  if [ "$is_post" = 1 ]; then echo 401; else echo 200; fi
else
  echo '{"status":"ok","version":"x","dbOk":true}'
fi
EOF
  chmod +x "$t/fake/"*
  hr() {
    env PATH="$t/fake:$PATH" BERRY_HUB_BIN_DIR="$t/bin" BERRY_HUB_UNIT=berry-rust-hub.service \
      BERRY_HUB_HEALTH_URL="http://127.0.0.1:1/health" BERRY_HUB_PUBLIC_URL="http://127.0.0.1:1" \
      BERRY_HUB_ENV_FILE="$t/hub.env" BERRY_HUB_MYSQL="$t/fake/mysql" BERRY_HUB_LEDGER="$t/ledger" \
      BERRY_HUB_LOCK="$t/rollback.lock" BERRY_HUB_MIGRATIONS_ROOT="$t/migrations" \
      BERRY_HUB_GATE_SECS=5 BERRY_HUB_GATE_SOAK=1 \
      bash "$SCRIPT_DIR/host/hub-rollback.sh" "$@"
  }

  expect_rc 0 "dry-run：迁移快照逐条对得上 → 校验通过（不换）" hr --to prev --dry-run
  if [ "$(cat "$t/bin/berry-hub")" = "live-v2" ]; then ok "dry-run 没有动二进制"; else bad "dry-run 改了二进制"; fi
  expect_rc 0 "回滚成功（换到 old-v1，门禁通过，台账 result=rollback）" hr --to prev --no-smoke
  if [ "$(cat "$t/bin/berry-hub")" = "old-v1" ]; then ok "live 已是 old-v1"; else bad "live 没换成 old-v1"; fi
  if ls "$t/bin"/berry-hub.rollback-from-* >/dev/null 2>&1; then ok "回滚前的构建留作 berry-hub.rollback-from-*"; else bad "没留 rollback-from"; fi
  if grep -q "op=rollback .*result=rollback" "$t/ledger" 2>/dev/null; then ok "台账记了 op=rollback result=rollback"; else bad "台账没有 rollback 行"; fi

  # 快照内容被改 → SHA-384 对不上 → 拒绝（3）
  printf 'live-v2\n' > "$t/bin/berry-hub"
  echo "-- changed later" >> "$t/migrations/$old_sha/0021_t.sql"
  expect_rc 3 "目标构建的迁移快照与库不一致 → 拒绝（exit 3）" hr --to prev --dry-run

  rm -rf "$t"
}

# --------------------------------------------------------- 5) restore-drill.sh
test_restore_drill() {
  echo "== 5) restore-drill.sh 参数与护栏"
  expect_rc 0 "restore-drill --help" bash "$SCRIPT_DIR/restore-drill.sh" --help
  expect_rc 2 "缺 --backup → exit 2" bash "$SCRIPT_DIR/restore-drill.sh"
  local t; t="$(mktemp -d "${TMPDIR:-/tmp}/berry-selftest-drill.XXXXXX")"
  expect_rc 2 "没有备份目录 → exit 2" bash "$SCRIPT_DIR/restore-drill.sh" --backup "$t/nope"
  expect_rc 2 "拒绝运行栈端口 33308" bash "$SCRIPT_DIR/restore-drill.sh" --backup "$t" --port 33308

  # Sandbox end-to-end restore drill: fake docker + fake blob/mysql data +
  # fake hub that only answers /health ok+dbOk on the injected bind port.
  local b="$t/backup" fx="$t/fakebin" sha
  sha="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  mkdir -p "$b" "$fx" "$t/blobs-src/blobs/${sha:0:2}" "$t/work"
  printf 'SELECT 1;\n' | gzip -c > "$b/mysql-berry-20260101-000000.sql.gz"
  printf 'blob-data' > "$t/blobs-src/blobs/${sha:0:2}/$sha"
  tar -czf "$b/blobs.tar.gz" -C "$t/blobs-src" blobs
  printf 'mysql_dsn_db=berry\nbackup_time=2026-01-01T00:00:00Z\n' > "$b/MANIFEST.txt"
  ( cd "$b" && { for f in mysql-*.sql.gz blobs.tar.gz MANIFEST.txt; do
      if command -v sha256sum >/dev/null 2>&1; then printf '%s  %s\n' "$(sha256sum "$f" | awk '{print $1}')" "$f";
      else printf '%s  %s\n' "$(shasum -a 256 "$f" | awk '{print $1}')" "$f"; fi
    done; } > SHA256SUMS )
  cat > "$fx/docker" <<'EOF'
#!/usr/bin/env bash
cmd="${1:-}"; shift || true
case "$cmd" in
  ps) exit 0 ;;
  run|rm|logs) exit 0 ;;
  exec)
    while [ $# -gt 0 ]; do
      case "$1" in
        -i|-t) shift ;;
        --*) shift ;;
        *) break ;;
      esac
    done
    container="${1:-}"; shift || true
    if [ "${1:-}" = "mysqladmin" ]; then exit 0; fi
    if [ "${1:-}" = "mysql" ]; then
      query=""
      prev=""
      had_e=0
      for arg in "$@"; do
        if [ "$prev" = "-e" ]; then query="$arg"; had_e=1; fi
        prev="$arg"
      done
      if [ "$had_e" = 0 ]; then cat >/dev/null; exit 0; fi
      case "$query" in
        *"SELECT DISTINCT sha256"*) echo "$FAKE_BLOB_SHA" ;;
        *"SELECT COUNT(*) FROM _sqlx_migrations"*) case "$query" in *"success = 0"*) echo 0 ;; *) echo 1 ;; esac ;;
        *"COALESCE(MAX(version), 0)"*) echo 49 ;;
        *"FROM sessions"*) echo 1 ;;
        *"FROM messages"*) echo 1 ;;
        *"FROM session_events"*) echo 1 ;;
        *"FROM machines"*) echo 1 ;;
        *"FROM users"*) echo 1 ;;
        *"FROM files"*) echo 0 ;;
        *"FROM message_search"*) echo 1 ;;
        *) exit 0 ;;
      esac
      exit 0
    fi
    exit 0 ;;
  *) exit 0 ;;
esac
EOF
  cat > "$t/fake-hub" <<'EOF'
#!/usr/bin/env python3
import json, os, http.server
host, port = os.environ["BERRY_HUB_BIND"].split(":")
class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/health":
            body = json.dumps({"status": "ok", "dbOk": True, "version": "test", "build": "test"}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        else:
            self.send_response(404); self.end_headers()
    def log_message(self, *args):
        pass
http.server.ThreadingHTTPServer((host, int(port)), Handler).serve_forever()
EOF
  chmod +x "$fx/docker" "$t/fake-hub"
  local drill_port out
  drill_port="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')"
  out="$(PATH="$fx:$PATH" FAKE_BLOB_SHA="$sha" bash "$SCRIPT_DIR/restore-drill.sh" \
      --backup "$b" --port "$drill_port" --work-dir "$t/work" --hub-bin "$t/fake-hub" 2>&1)" && rc=0 || rc=$?
  if [ "$rc" = 0 ] && printf '%s' "$out" | grep -q "hub 对着恢复库起来且 /health ok"; then
    ok "restore-drill 沙盒全链路（SHA 校验 / 假 docker 还原 / blobs 对账 / 假 hub /health 200 ok）"
  else
    bad "restore-drill 沙盒演练失败（rc=$rc）："; printf '%s\n' "$out" | tail -15 >&2
  fi
  rm -rf "$t"
}


# ------------------------------------------------------ 6) lib/deploy-guard.sh
test_deploy_guard() {
  echo "== 6) lib/deploy-guard.sh（线上构建必须是待上提交的祖先；临时 git 仓库）"
  # shellcheck source=lib/deploy-guard.sh
  . "$SCRIPT_DIR/lib/deploy-guard.sh"
  local t; t="$(mktemp -d "${TMPDIR:-/tmp}/berry-selftest-guard.XXXXXX")"
  local g; g=(git -C "$t" -c user.name=selftest -c user.email=selftest@local)
  git -C "$t" init -q -b main 2>/dev/null || git -C "$t" init -q
  "${g[@]}" commit -q --allow-empty -m c1
  "${g[@]}" commit -q --allow-empty -m c2
  local c1 c2; c2=$(git -C "$t" rev-parse --short=8 HEAD); c1=$(git -C "$t" rev-parse --short=8 HEAD~1)
  "${g[@]}" checkout -q -b side
  "${g[@]}" commit -q --allow-empty -m s1
  local side; side=$(git -C "$t" rev-parse --short=8 HEAD)
  "${g[@]}" checkout -q main
  "${g[@]}" commit -q --allow-empty -m c3
  local tip; tip=$(git -C "$t" rev-parse HEAD)
  expect_rc 0 "线上是 tip 的祖先（$c1）→ 放行" live_build_is_ancestor "$t" "$c1" "$tip"
  expect_rc 0 "线上是 tip 的直接前一个（$c2）→ 放行" live_build_is_ancestor "$t" "$c2" "$tip"
  expect_rc 0 "线上构建在仓库里对不上提交（旧标签）→ 只提示，不拦" live_build_is_ancestor "$t" zzzz0000 "$tip"
  expect_rc 0 "中枢不回答 /health（空）→ 不拦" live_build_is_ancestor "$t" "" "$tip"
  expect_rc 1 "线上的构建在别的分支上（$side）→ 拒绝" live_build_is_ancestor "$t" "$side" "$tip"
  expect_rc 2 "待上提交在仓库里不存在 → 2" live_build_is_ancestor "$t" "$c1" 0000000000000000000000000000000000000000
  rm -rf "$t"
}

# ------------------------------------------------------------- 7) hub-prune.sh
test_hub_prune() {
  echo "== 7) host/hub-prune.sh（沙盒目录）"
  local t; t="$(mktemp -d "${TMPDIR:-/tmp}/berry-selftest-prune.XXXXXX")"
  mkdir -p "$t/bin" "$t/web" "$t/stage"
  local i
  # 暂存目录：放着 env 备份的那个最早；然后四个只有构建产物的
  mkdir -p "$t/stage/selfheal-20261228"; echo x > "$t/stage/selfheal-20261228/hub.env.pre-serverchan"
  echo "a note someone left" > "$t/stage/today-archived.txt"; echo "echo x" > "$t/stage/deploy.sh"; sleep 0.05
  for i in 1 2 3 4; do mkdir -p "$t/stage/deploy-20261228-000$i"; echo x > "$t/stage/deploy-20261228-000$i/berry-hub"; sleep 0.05; done
  for i in 1 2 3 4 5; do echo x > "$t/bin/berry-hub.prev-20261228-aaaaaaa$i"; sleep 0.05; done
  for i in 1 2 3; do echo x > "$t/bin/berry-importer.prev-20261228-bbbbbbb$i"; sleep 0.05; done
  echo live > "$t/bin/berry-hub"; echo good > "$t/bin/berry-hub.last-good"; echo bad > "$t/bin/berry-hub.bad.abcdef12"; echo sum > "$t/bin/SHA256SUMS"
  for i in 1 2 3 4; do mkdir -p "$t/web/web.prev-label$i-20261228-000$i"; sleep 0.05; done
  mkdir -p "$t/web/web"; echo live > "$t/web/web/index.html"
  local P=(env PRUNE_BIN_DIR="$t/bin" PRUNE_WEB_ROOT="$t/web" PRUNE_STAGE_DIR="$t/stage" PRUNE_MIN_AGE_MINS=0 bash "$SCRIPT_DIR/host/hub-prune.sh")
  local out
  out=$("${P[@]}" --keep 2 2>&1)
  # 中枢回滚件 5 → 删 3；导入器 3 → 删 1；暂存目录 5（含 1 个受保护）→ 删 2；Web 4 → 删 2
  if [ "$(printf '%s\n' "$out" | grep -c '删（干跑）')" = 8 ]; then ok "干跑列出 8 份要删的（hub 3 + importer 1 + stage 2 + web 2）"
  else bad "hub-prune 干跑列出的不是 8 份："; printf '%s\n' "$out" | sed 's/^/      /' >&2; fi
  if [ "$(ls "$t/bin" | grep -c 'berry-hub.prev-')" = 5 ] && [ -d "$t/web/web.prev-label1-20261228-0001" ]; then ok "干跑什么都没删"
  else bad "hub-prune 干跑删了东西"; fi
  out=$("${P[@]}" --apply --keep 2 2>&1)
  expect_rc 0 "hub-prune --apply 退出码 0（第二轮：已清过，删 0）" "${P[@]}" --apply --keep 2
  local hubleft impleft webleft stageleft
  hubleft=$(ls "$t/bin" | grep -c 'berry-hub.prev-'); impleft=$(ls "$t/bin" | grep -c 'berry-importer.prev-')
  webleft=$(ls -d "$t"/web/web.prev-* 2>/dev/null | wc -l | tr -d ' '); stageleft=$(ls "$t/stage" | wc -l | tr -d ' ')
  # 暂存根目录：2 个最新的 + 1 个受保护的目录，外加 2 个散放的文件
  if [ "$hubleft" = 2 ] && [ "$impleft" = 2 ] && [ "$webleft" = 2 ] && [ "$stageleft" = 5 ]; then ok "--apply 之后每类剩 2（暂存目录剩 2 + 1 个受保护的，另有 2 个散放文件）"
  else bad "hub-prune --apply 之后剩的是 hub=$hubleft importer=$impleft web=$webleft stage=$stageleft（应为 2 2 2 5）"; fi
  # 留下的是最新的两份：aaaaaa4、aaaaaa5；label3、label4；deploy-0003、deploy-0004
  if [ -f "$t/bin/berry-hub.prev-20261228-aaaaaaa5" ] && [ -f "$t/bin/berry-hub.prev-20261228-aaaaaaa4" ] && [ ! -e "$t/bin/berry-hub.prev-20261228-aaaaaaa3" ]      && [ -d "$t/web/web.prev-label4-20261228-0004" ] && [ ! -e "$t/web/web.prev-label2-20261228-0002" ]      && [ -d "$t/stage/deploy-20261228-0003" ] && [ ! -e "$t/stage/deploy-20261228-0002" ]; then ok "留下的是每类最新的两份"
  else bad "hub-prune 留下的不是最新的两份"; fi
  if [ -f "$t/bin/berry-hub" ] && [ -f "$t/bin/berry-hub.last-good" ] && [ -f "$t/bin/berry-hub.bad.abcdef12" ] && [ -f "$t/bin/SHA256SUMS" ] \
     && [ -f "$t/web/web/index.html" ] && [ -f "$t/stage/selfheal-20261228/hub.env.pre-serverchan" ] \
     && [ -f "$t/stage/today-archived.txt" ] && [ -f "$t/stage/deploy.sh" ]; then ok "在跑的 / last-good / bad / Web 在用的 / 放 env 备份的暂存目录 / 暂存根目录下散放的文件都在"
  else bad "hub-prune 动了不该动的东西"; fi
  # --only web 只动 Web 那一类
  expect_rc 0 "hub-prune --only web --keep 1 退出码 0" "${P[@]}" --apply --only web --keep 1
  webleft=$(ls -d "$t"/web/web.prev-* 2>/dev/null | wc -l | tr -d ' ')
  if [ "$webleft" = 1 ] && [ "$(ls "$t/bin" | grep -c 'berry-hub.prev-')" = 2 ] && [ "$(ls "$t/stage" | wc -l | tr -d ' ')" = 5 ]; then ok "--only web 只动了 Web 回滚件"
  else bad "hub-prune --only web 动了别的类（web=$webleft）"; fi
  # 不到年龄的不碰：默认门槛 60 分钟下这些都是刚造的，一份都不会少；门槛为 0 时才清
  echo x > "$t/bin/berry-hub.prev-fresh-20261228"; mkdir -p "$t/web/web.prev-fresh-20261228"
  expect_rc 0 "hub-prune 默认年龄门槛下退出码 0" env PRUNE_BIN_DIR="$t/bin" PRUNE_WEB_ROOT="$t/web" PRUNE_STAGE_DIR="$t/stage" PRUNE_MIN_AGE_MINS=60 bash "$SCRIPT_DIR/host/hub-prune.sh" --apply --keep 1
  if [ "$(ls "$t/bin" | grep -c 'berry-hub.prev-')" = 3 ] && [ "$(ls -d "$t"/web/web.prev-* 2>/dev/null | wc -l | tr -d ' ')" = 2 ]; then ok "复制不到 60 分钟的一份都没动（默认 PRUNE_MIN_AGE_MINS）"
  else bad "hub-prune 动了不到年龄的条目"; fi
  expect_rc 0 "hub-prune 门槛为 0、--keep 1 退出码 0" "${P[@]}" --apply --keep 1
  if [ "$(ls "$t/bin" | grep -c 'berry-hub.prev-')" = 1 ] && [ "$(ls "$t/bin" | grep 'berry-hub.prev-')" = "berry-hub.prev-fresh-20261228" ]; then ok "门槛为 0 时只留最新的那份"
  else bad "hub-prune 门槛为 0 时留下的不对"; fi
  # --keep 0 不清理
  expect_rc 0 "hub-prune --keep 0 退出码 0" "${P[@]}" --apply --keep 0
  if [ "$(ls "$t/bin" | grep -c 'berry-hub.prev-')" = 1 ] && [ "$(ls -d "$t"/web/web.prev-* 2>/dev/null | wc -l | tr -d ' ')" = 1 ] && [ "$(ls "$t/stage" | wc -l | tr -d ' ')" = 4 ]; then ok "--keep 0 什么都不删"
  else bad "hub-prune --keep 0 删了东西"; fi
  expect_rc 2 "hub-prune --only 不认识的值 → 2" "${P[@]}" --only sideways
  expect_rc 2 "hub-prune --keep 不是数字 → 2" "${P[@]}" --keep ten
  rm -rf "$t"
}

# ---------------------------------------------------------------- 8) rescue.sh
test_rescue() {
  echo "== 8) rescue/rescue.sh（OOB 验签 + nonce + fallback）"
  local t; t="$(mktemp -d "${TMPDIR:-/tmp}/berry-selftest-rescue.XXXXXX")"
  local home="$t/home" fakebin="$t/fakebin" body="$t/body.json"
  mkdir -p "$home/.berry-rescue" "$fakebin" "$t/logs"
  cat > "$fakebin/curl" <<'EOF'
#!/usr/bin/env bash
[ -n "${FAKE_RESCUE_BODY_FILE:-}" ] && cat "$FAKE_RESCUE_BODY_FILE"
EOF
  cat > "$fakebin/launchctl" <<'EOF'
#!/usr/bin/env bash
exit 1
EOF
  cat > "$fakebin/systemctl" <<'EOF'
#!/usr/bin/env bash
exit 1
EOF
  cat > "$fakebin/pkill" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
  cat > "$fakebin/sleep" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
  cat > "$t/fake-runner" <<'EOF'
#!/usr/bin/env bash
echo started >> "$FAKE_RUNNER_MARKER"
EOF
  chmod +x "$fakebin/curl" "$fakebin/launchctl" "$fakebin/systemctl" "$fakebin/pkill" "$fakebin/sleep" "$t/fake-runner"
  cat > "$home/.berry-rescue/env.sh" <<EOF
RESCUE_URL="https://rescue.invalid/cmd"
RESCUE_SECRET="selftest-secret"
RESCUE_LOG_DIR="$t/logs"
BERRY_RUNNER_BIN="$t/fake-runner"
EOF
  chmod 600 "$home/.berry-rescue/env.sh"

  make_body() { # <cmd> <nonce> <ts> <sig>
    python3 - "$1" "$2" "$3" "$4" > "$body.tmp" <<'PY2'
import json, sys
print(json.dumps({"cmd": sys.argv[1], "nonce": sys.argv[2], "ts": sys.argv[3], "sig": sys.argv[4]}))
PY2
    mv "$body.tmp" "$body"
  }
  sign() {
    printf '%s' "$1" | openssl dgst -sha256 -hmac "selftest-secret" 2>/dev/null | awk '{print $NF}'
  }
  run_rescue() {
    HOME="$home" PATH="$fakebin:$PATH" RESCUE_LOG_DIR="$t/logs" FAKE_RESCUE_BODY_FILE="$body" FAKE_RUNNER_MARKER="$t/marker" \
      bash "$SCRIPT_DIR/../rescue/rescue.sh"
  }

  local ts; ts="$(date +%s)"
  local sig; sig="$(sign "restart-runner|nonce-1|$ts")"
  make_body "restart-runner" "nonce-1" "$ts" "$sig"
  expect_rc 0 "rescue valid restart-runner exit 0" run_rescue
  sleep 0.2 2>/dev/null || true
  local marker_count; marker_count="$(wc -l < "$t/marker" 2>/dev/null | tr -d ' ' || echo 0)"
  if [ "$marker_count" = "1" ] && grep -q "action=restart-runner: started pid .* via $t/fake-runner run" "$t/logs/rescue.log" 2>/dev/null; then
    ok "rescue 验签通过并兜底启动 berry-runner（无 --cwd）"
  else
    bad "rescue 未启动 fake-runner（marker=$marker_count）"; sed -n '1,10p' "$t/logs/rescue.log" >&2 2>/dev/null || true
  fi
  local action_count; action_count="$(grep -c 'action=restart-runner' "$t/logs/rescue.log" 2>/dev/null || true)"
  expect_rc 0 "rescue replay same nonce exit 0" run_rescue
  if [ "$(wc -l < "$t/marker" 2>/dev/null | tr -d ' ')" = "1" ] && [ "$(grep -c 'action=restart-runner' "$t/logs/rescue.log" 2>/dev/null || true)" = "$action_count" ]; then
    ok "rescue nonce 防重放（同命令只执行一次）"
  else
    bad "rescue 重放执行了第二次"
  fi
  make_body "restart-runner" "nonce-bad" "$ts" "0000000000000000000000000000000000000000000000000000000000000000"
  expect_rc 0 "rescue bad signature exit 0" run_rescue
  if grep -q "rejected bad signature (cmd=restart-runner)" "$t/logs/rescue.log" 2>/dev/null; then
    ok "rescue 拒绝错误签名并留审计行"
  else
    bad "rescue 未拒绝错误签名"
  fi
  local old_ts=$((ts - 1000)); local old_sig; old_sig="$(sign "restart-runner|nonce-old|$old_ts")"
  make_body "restart-runner" "nonce-old" "$old_ts" "$old_sig"
  expect_rc 0 "rescue expired command exit 0" run_rescue
  if [ "$(wc -l < "$t/marker" 2>/dev/null | tr -d ' ')" = "1" ]; then
    ok "rescue 过期命令静默忽略"
  else
    bad "rescue 执行了过期命令"
  fi
  rm -rf "$t"
}

echo "== 部署 / 迁移脚本自测（沙盒）"
test_backup
test_hub_swap
test_web_swap
test_hub_rollback
test_restore_drill
test_deploy_guard
test_hub_prune
test_rescue
echo ""
if [ "$FAILED" = 0 ]; then
  echo "PASS: selftest $PASSED 项通过"
  exit 0
fi
echo "FAIL: selftest $FAILED 项失败（$PASSED 项通过）" >&2
exit 1
