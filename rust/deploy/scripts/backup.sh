#!/usr/bin/env bash
# Berry Rust 数据备份：MySQL dump + blob 目录 + 环境配置 + 校验清单；自动清理旧备份
#
# 用法：
#   bash rust/deploy/scripts/backup.sh [选项]
# 选项：
#   --mysql <dsn>          目标 MySQL DSN（默认 quick.env/环境 BERRY_HUB_MYSQL_URL）
#   --mysql-db <db>        Docker 容器模式下的库名（默认 quick.env MYSQL_DB 或 berry）
#   --mysql-container <c>  Docker 容器名（默认 quick.env MYSQL_CONTAINER 或 berry-mysql-local；
#                          传 none 强制使用本机 mysqldump）
#   --blob-dir <dir>       blob 目录（默认 quick.env BERRY_BLOB_DIR 或 ~/.berry-rust/data/blobs）
#   --env-file <file>      要一并备份的环境文件（默认 ~/.berry-rust/quick.env 若存在）
#   --backup-dir <dir>     备份输出根（默认 ~/.berry-rust/backups）
#   --keep <n>             保留最近 n 份（默认 7；0=不清理）
#   -h, --help
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/../../.." && pwd)"
QUICK_HOME="${BERRY_QUICK_HOME:-$HOME/.berry-rust}"
ENV_FILE="$QUICK_HOME/quick.env"

MYSQL_ARG=""; MYSQL_DB_ARG=""; MYSQL_CONTAINER_ARG=""; BLOB_ARG=""; ENV_ARG=""; BACKUP_ARG=""; KEEP_ARG=""
while [ $# -gt 0 ]; do
  case "$1" in
    --mysql) MYSQL_ARG="${2:?}"; shift 2 ;;
    --mysql=*) MYSQL_ARG="${1#*=}"; shift ;;
    --mysql-db) MYSQL_DB_ARG="${2:?}"; shift 2 ;;
    --mysql-db=*) MYSQL_DB_ARG="${1#*=}"; shift ;;
    --mysql-container) MYSQL_CONTAINER_ARG="${2:?}"; shift 2 ;;
    --mysql-container=*) MYSQL_CONTAINER_ARG="${1#*=}"; shift ;;
    --blob-dir) BLOB_ARG="${2:?}"; shift 2 ;;
    --blob-dir=*) BLOB_ARG="${1#*=}"; shift ;;
    --env-file) ENV_ARG="${2:?}"; shift 2 ;;
    --env-file=*) ENV_ARG="${1#*=}"; shift ;;
    --backup-dir) BACKUP_ARG="${2:?}"; shift 2 ;;
    --backup-dir=*) BACKUP_ARG="${1#*=}"; shift ;;
    --keep) KEEP_ARG="${2:?}"; shift 2 ;;
    --keep=*) KEEP_ARG="${1#*=}"; shift ;;
    -h|--help) sed -n '2,17p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "未知参数：$1" >&2; exit 2 ;;
  esac
done

if [ -f "$ENV_FILE" ]; then
  # shellcheck disable=SC1090
  . "$ENV_FILE"
fi
DSN="${MYSQL_ARG:-${MYSQL_DSN:-${BERRY_HUB_MYSQL_URL:-}}}"
[ -n "$DSN" ] || { echo "✗ 未指定 MySQL DSN（--mysql 或 quick.env/环境 BERRY_HUB_MYSQL_URL）" >&2; exit 2; }
CONTAINER="${MYSQL_CONTAINER_ARG:-${MYSQL_CONTAINER:-berry-mysql-local}}"
MYSQL_DB="${MYSQL_DB_ARG:-${MYSQL_DB:-$(printf '%s' "$DSN" | sed -E 's#^.*/([^/?]+).*$#\1#')}}"
BLOB_DIR="${BLOB_ARG:-${BERRY_BLOB_DIR:-${DATA_DIR:-$QUICK_HOME/data}/blobs}}"
BACKUP_DIR="${BACKUP_ARG:-${HOME_DIR:-$QUICK_HOME}/backups}"
KEEP="${KEEP_ARG:-7}"
[ -n "$ENV_ARG" ] || { if [ -f "$ENV_FILE" ]; then ENV_ARG="$ENV_FILE"; fi; }

STAMP="$(date +%Y%m%d-%H%M%S)"
DEST="$BACKUP_DIR/berry-$STAMP"
mkdir -p "$DEST"
chmod 700 "$DEST"

echo "== Berry Rust 备份 → $DEST =="

# --- 1) MySQL dump ---
MYSQL_DUMP="$DEST/mysql-$MYSQL_DB.sql.gz"
if [ "$CONTAINER" != "none" ] && command -v docker >/dev/null 2>&1 \
   && docker ps --format '{{.Names}}' 2>/dev/null | grep -qx "$CONTAINER"; then
  echo "• mysqldump（docker 容器 $CONTAINER，库 $MYSQL_DB）…"
  docker exec -e MYSQL_PWD=root "$CONTAINER" mysqldump -uroot --no-tablespaces --single-transaction --quick --routines --triggers --events \
      --default-character-set=utf8mb4 "$MYSQL_DB" | gzip -c > "$MYSQL_DUMP"
elif command -v mysqldump >/dev/null 2>&1; then
  echo "• mysqldump（本机客户端，库 $MYSQL_DB）…"
  envs="$(python3 - "$DSN" <<'PY'
import sys, urllib.parse
u = urllib.parse.urlparse(sys.argv[1])
print("HOST=" + (u.hostname or "127.0.0.1"))
print("PORT=" + str(u.port or 3306))
print("USER=" + urllib.parse.unquote(u.username or "root"))
print("PASS=" + urllib.parse.unquote(u.password or ""))
print("DB=" + (u.path.lstrip("/") or "berry"))
PY
)"
  eval "$envs"
  MYSQL_PWD="$PASS" mysqldump -h "$HOST" -P "$PORT" -u "$USER" --no-tablespaces --single-transaction --quick --routines --triggers --events \
      --default-character-set=utf8mb4 "$DB" | gzip -c > "$MYSQL_DUMP"
else
  echo "✗ 没有可用的 mysqldump（既无 docker 容器 $CONTAINER 也无本机 mysqldump）" >&2
  rm -rf "$DEST"
  exit 1
fi
[ -s "$MYSQL_DUMP" ] || { echo "✗ mysqldump 产出为空，备份失败" >&2; rm -rf "$DEST"; exit 1; }
echo "  $(du -h "$MYSQL_DUMP" | awk '{print $1}')  $MYSQL_DUMP"

# --- 2) blobs ---
if [ -d "$BLOB_DIR" ]; then
  echo "• blobs（$BLOB_DIR）…"
  # Live blobs may be appended/deleted while tar reads them; GNU tar exits 1
  # with "file changed as we read it" but still writes a usable archive.
  # Accept only that specific race and fail on any other error.
  TAR_TMP="$DEST/blobs.tar.gz.tmp"
  TAR_ERR="$DEST/blobs.tar.gz.err"
  rm -f "$TAR_TMP" "$TAR_ERR"
  tar_rc=0
  tar -czf "$TAR_TMP" -C "$(dirname "$BLOB_DIR")" "$(basename "$BLOB_DIR")" 2>"$TAR_ERR" || tar_rc=$?
  if [ "$tar_rc" -ne 0 ] && [ "$tar_rc" -ne 1 ]; then
    echo "✗ blobs 打包失败（tar exit $tar_rc）：" >&2
    cat "$TAR_ERR" >&2
    rm -f "$TAR_TMP" "$TAR_ERR"
    rm -rf "$DEST"
    exit 1
  fi
  if [ "$tar_rc" -eq 1 ]; then
    if grep -qiE 'file changed as we read it|file was removed|file shrunk by' "$TAR_ERR"; then
      echo "  ⚠ blobs 在打包期间发生并发变更，已接受一致快照（tar exit 1）"
    else
      echo "✗ blobs 打包告警不是已知并发竞态：" >&2
      cat "$TAR_ERR" >&2
      rm -f "$TAR_TMP" "$TAR_ERR"
      rm -rf "$DEST"
      exit 1
    fi
  fi
  mv -f "$TAR_TMP" "$DEST/blobs.tar.gz"
  rm -f "$TAR_ERR"
  echo "  $(du -h "$DEST/blobs.tar.gz" | awk '{print $1}')  $DEST/blobs.tar.gz"
else
  echo "• blobs 目录不存在，跳过：$BLOB_DIR"
fi

# --- 3) env ---
if [ -n "$ENV_ARG" ] && [ -f "$ENV_ARG" ]; then
  cp -p "$ENV_ARG" "$DEST/env-$(basename "$ENV_ARG")"
  chmod 600 "$DEST/env-$(basename "$ENV_ARG")"
  echo "• 环境文件已备份：$ENV_ARG"
fi

# --- 4) manifest + checksums ---
{
  echo "timestamp=$STAMP"
  echo "host=$(hostname)"
  echo "repo=$REPO_DIR"
  if git -C "$REPO_DIR" rev-parse --short HEAD >/dev/null 2>&1; then
    echo "git=$(git -C "$REPO_DIR" rev-parse HEAD)"
  fi
  echo "mysql_dsn_db=$MYSQL_DB"
  echo "blob_dir=$BLOB_DIR"
  echo "restore_example=docker exec -i <mysql> mysql -uroot -proot $MYSQL_DB < <(gunzip -c mysql-$MYSQL_DB.sql.gz)"
  echo "restore_blobs_example=tar -xzf blobs.tar.gz -C <parent-of-blob-dir>"
} > "$DEST/MANIFEST.txt"
( cd "$DEST" && for f in *; do [ "$f" = "SHA256SUMS" ] || shasum -a 256 "$f" 2>/dev/null || sha256sum "$f"; done > SHA256SUMS )
echo "• 清单：$DEST/SHA256SUMS"

# --- 5) prune ---
# Only the backup directories themselves. The backup root's own name matches
# `berry-*` too, and `find` lists the starting point: without `-mindepth 1`
# it sorted first and, on the day the seventh backup arrived, was removed with
# every backup in it (2026-12-27). The guard below refuses anything but a
# `berry-<timestamp>` directory directly under the root.
if [ "$KEEP" -gt 0 ] 2>/dev/null; then
  BACKUP_ROOT="${BACKUP_DIR%/}"
  dirs=()
  while IFS= read -r d; do [ -n "$d" ] && dirs+=("$d"); done < <(find "$BACKUP_ROOT" -mindepth 1 -maxdepth 1 -type d -name 'berry-*' -print | sort)
  n="${#dirs[@]}"
  if [ "$n" -gt "$KEEP" ]; then
    remove=$((n - KEEP))
    for ((i=0; i<remove; i++)); do
      case "${dirs[$i]}" in
        "$BACKUP_ROOT"/berry-[0-9]*)
          echo "• 清理旧备份：${dirs[$i]}"
          rm -rf -- "${dirs[$i]}"
          ;;
        *)
          echo "✗ 拒绝清理：${dirs[$i]} 不是备份目录下的 berry-<时间戳> 目录" >&2
          exit 1
          ;;
      esac
    done
  fi
fi

# --- 6) offsite encrypted copy (age + rsync) ---
# Configured by env (or quick.env): BERRY_OFFSITE_HOST=root@host,
# BERRY_OFFSITE_DIR=/var/backups/berry, BERRY_AGE_RECIPIENT=age1...,
# optional BERRY_OFFSITE_SSH_KEY and BERRY_OFFSITE_KEEP (default 14).
OFFSITE_HOST="${OFFSITE_HOST:-${BERRY_OFFSITE_HOST:-}}"
OFFSITE_DIR="${OFFSITE_DIR:-${BERRY_OFFSITE_DIR:-/var/backups/berry}}"
AGE_RECIPIENT="${AGE_RECIPIENT:-${BERRY_AGE_RECIPIENT:-}}"
OFFSITE_KEEP="${OFFSITE_KEEP:-${BERRY_OFFSITE_KEEP:-14}}"
OFFSITE_SSH_KEY="${OFFSITE_SSH_KEY:-${BERRY_OFFSITE_SSH_KEY:-}}"
if [ -n "$OFFSITE_HOST" ] && [ -n "$AGE_RECIPIENT" ]; then
  command -v age >/dev/null 2>&1 || { echo "✗ 已配置异地备份但找不到 age" >&2; exit 1; }
  command -v rsync >/dev/null 2>&1 || { echo "✗ 已配置异地备份但找不到 rsync" >&2; exit 1; }
  command -v ssh >/dev/null 2>&1 || { echo "✗ 已配置异地备份但找不到 ssh" >&2; exit 1; }
  case "$OFFSITE_KEEP" in *[!0-9]*|"") echo "✗ BERRY_OFFSITE_KEEP 必须是非负整数" >&2; exit 1 ;; esac
  echo "== 异地加密备份 → $OFFSITE_HOST:$OFFSITE_DIR（age 收件人 ${AGE_RECIPIENT:0:12}…）=="
  OFF_TMP="$(mktemp -d "${TMPDIR:-/tmp}/berry-offsite-XXXXXX")"
  trap 'rm -rf "$OFF_TMP"' EXIT
  OFF_ARCHIVE="$OFF_TMP/berry-$STAMP.tar.age"
  tar -czf - -C "$BACKUP_DIR" "berry-$STAMP" | age -r "$AGE_RECIPIENT" -o "$OFF_ARCHIVE"
  [ -s "$OFF_ARCHIVE" ] || { echo "✗ age 加密产物为空" >&2; exit 1; }
  SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=15)
  if [ -n "$OFFSITE_SSH_KEY" ]; then SSH_OPTS+=(-i "$OFFSITE_SSH_KEY"); fi
  ssh "${SSH_OPTS[@]}" "$OFFSITE_HOST" "mkdir -p '$OFFSITE_DIR'"
  rsync -a --partial -e "ssh -o BatchMode=yes -o ConnectTimeout=15${OFFSITE_SSH_KEY:+ -i $OFFSITE_SSH_KEY}" \
    "$OFF_ARCHIVE" "$OFFSITE_HOST:$OFFSITE_DIR/"
  if [ "$OFFSITE_KEEP" -gt 0 ]; then
    ssh "${SSH_OPTS[@]}" "$OFFSITE_HOST" \
      "cd '$OFFSITE_DIR' && ls -1t berry-*.tar.age 2>/dev/null | tail -n +$((OFFSITE_KEEP + 1)) | while IFS= read -r f; do [ -n \"\$f\" ] && rm -f -- \"\$f\"; done"
  fi
  rm -rf "$OFF_TMP"
  trap - EXIT
  echo "  ✓ 异地加密副本已同步：$OFFSITE_DIR/$(basename "$OFF_ARCHIVE")（保留 $OFFSITE_KEEP 份）"
elif [ -n "$OFFSITE_HOST" ] || [ -n "$AGE_RECIPIENT" ]; then
  echo "• 异地备份只配置了一半（需要同时设置 BERRY_OFFSITE_HOST 与 BERRY_AGE_RECIPIENT），跳过"
fi

echo "✔ 备份完成：$DEST"
