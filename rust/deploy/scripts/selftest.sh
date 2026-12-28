#!/usr/bin/env bash
# 部署 / 迁移脚本自测（纯沙盒：临时目录 + 假 systemctl/curl/mysql/mysqldump；不碰生产、不碰运行栈、不需要 docker）。
#
#   bash rust/deploy/scripts/selftest.sh
#
# 覆盖（2026-12-28 复盘里「部署脚本没有自测」的欠账）：
#   1) backup.sh        清单 SHA256SUMS 可验；备份根目录名以 berry- 开头时裁剪不删根（12-27 删根事故回归）
#   2) host/hub-swap.sh 迁移预检（--dry-run）：对得上放行；重号 / 改内容 / 库里有而构建没有 / 同内容换号 → 退出码 3
#   3) host/web-swap.sh 换装成功；线上入口变了拒绝（3）；换后核对不过自动回滚（1）
#   4) host/hub-rollback.sh  迁移快照对账（不一致拒绝 3）；回滚成功换二进制、留 rollback-from、写台账
#   5) restore-drill.sh 参数校验（真演练要 docker，由它自己挡）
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

  if PATH="$t/fakebin:$PATH" bash "$SCRIPT_DIR/backup.sh" --mysql "mysql://u:p@127.0.0.1:3306/berry" \
      --mysql-container none --blob-dir "$t/blobs" --backup-dir "$t/berry-backups" --keep 2 >"$t/out.log" 2>&1; then
    ok "backup.sh 跑完"
  else
    bad "backup.sh 失败"; tail -10 "$t/out.log" | sed 's/^/      /' >&2; rm -rf "$t"; return
  fi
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
url=""; has_w=0; is_post=0
for a in "$@"; do
  case "$a" in http*) url="$a" ;; *http_code*) has_w=1 ;; POST) is_post=1 ;; esac
done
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
    env PATH="$t/fake:$PATH" FAKE_WEB_LIVE="$t/root/web" FAKE_WEB_BROKEN="${FAKE_WEB_BROKEN:-}" \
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
  rm -rf "$t"
}

echo "== 部署 / 迁移脚本自测（沙盒）"
test_backup
test_hub_swap
test_web_swap
test_hub_rollback
test_restore_drill
echo ""
if [ "$FAILED" = 0 ]; then
  echo "PASS: selftest $PASSED 项通过"
  exit 0
fi
echo "FAIL: selftest $FAILED 项失败（$PASSED 项通过）" >&2
exit 1
