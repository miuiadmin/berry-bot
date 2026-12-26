#!/usr/bin/env bash
# Berry Rust 本地一键启动 / 管理（可反复使用；数据落在独立目录，不碰旧 TS 数据）
#
# 用法：
#   bash rust/deploy/scripts/quickstart.sh up [选项]      # 启动（默认命令；默认只起 hub+runner+MySQL，不启动 web-next）
#   bash rust/deploy/scripts/quickstart.sh down|stop      # 停止 hub/runner/web 原型（保留 MySQL 与数据）
#   bash rust/deploy/scripts/quickstart.sh status
#   bash rust/deploy/scripts/quickstart.sh logs [hub|runner|web] [--follow]
#   bash rust/deploy/scripts/quickstart.sh restart
#   bash rust/deploy/scripts/quickstart.sh doctor
#   bash rust/deploy/scripts/quickstart.sh env               # 打印 quick.env 路径与内容（含密钥）
#   bash rust/deploy/scripts/quickstart.sh reset --yes       # 清空本地 MySQL 容器与数据目录
#
# v0.4 纠偏（2026-12-26）：正式前端 = 旧 web/ 壳改造接 Rust Core（进行中）。
# web-next 不是产品前端；默认不启动（NO_WEB=1 / quick.env WEB_ENABLED=0），
# 仅本地协议调试时用 --prototype-web 显式启用。
#
# 选项：
#   --agent <spec>        mock（默认，内置 mock agent）| claude | codex | pi | acp:<cmd> | 其它 runner spec
#   --hub-port <port>     hub 端口（默认 8787）
#   --web-port <port>     原型 web 端口（默认 3000；仅 --prototype-web 时生效）
#   --prototype-web       显式启动 web-next 协议原型（非产品，仅本地调试；默认不启动）
#   --no-web              不启动 web-next 原型（默认行为，保留兼容；等价 WEB_ENABLED=0）
#   --mysql-url <url>     使用外部 MySQL（不启动 docker 容器；需先建好目标库）
#   --mysql-port <port>   本地 docker MySQL 端口（默认 33308，避开测试容器 33307）
#   --home <dir>          数据目录（默认 ~/.berry-rust）
#   --release             构建/使用 release 二进制
#   --no-build            跳过 cargo build（使用已有二进制）
#   --lan                 监听 0.0.0.0（局域网/手机 App/同网浏览器可直接访问；打印局域网地址）
#   --machine-id <id>     runner machine id（默认本机短 hostname）
#   --init-user <u:p>     启动后若系统尚无用户则创建首个用户（写入 default namespace）
#   -h, --help
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUST_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
REPO_DIR="$(cd "$RUST_DIR/.." && pwd)"
WEB_DIR="$REPO_DIR/web-next"

CMD="up"
case "${1:-}" in
  up|start) CMD="up"; shift ;;
  down|stop) CMD="stop"; shift ;;
  status|logs|restart|doctor|env|reset|help|--help|-h) CMD="$1"; shift ;;
  *) CMD="up" ;;
esac
if [ "$CMD" = "--help" ] || [ "$CMD" = "-h" ] || [ "$CMD" = "help" ]; then
  sed -n '2,32p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
  exit 0
fi

AGENT_ARG=""
HUB_PORT_ARG=""
WEB_PORT_ARG=""
MYSQL_URL_ARG=""
MYSQL_PORT_ARG=""
HOME_ARG=""
MACHINE_ID_ARG=""
INIT_USER_ARG=""
RELEASE="${BERRY_QUICK_RELEASE:-0}"
NO_BUILD=0
NO_WEB=0
PROTOTYPE_WEB_ARG=""
LAN=0
RESET_YES=0
FOLLOW=0
LOG_TARGET=""
while [ $# -gt 0 ]; do
  case "$1" in
    --agent) AGENT_ARG="${2:?--agent 需要参数}"; shift 2 ;;
    --agent=*) AGENT_ARG="${1#*=}"; shift ;;
    --hub-port) HUB_PORT_ARG="${2:?--hub-port 需要参数}"; shift 2 ;;
    --hub-port=*) HUB_PORT_ARG="${1#*=}"; shift ;;
    --web-port) WEB_PORT_ARG="${2:?--web-port 需要参数}"; shift 2 ;;
    --web-port=*) WEB_PORT_ARG="${1#*=}"; shift ;;
    --mysql-url) MYSQL_URL_ARG="${2:?--mysql-url 需要参数}"; shift 2 ;;
    --mysql-url=*) MYSQL_URL_ARG="${1#*=}"; shift ;;
    --mysql-port) MYSQL_PORT_ARG="${2:?--mysql-port 需要参数}"; shift 2 ;;
    --mysql-port=*) MYSQL_PORT_ARG="${1#*=}"; shift ;;
    --home) HOME_ARG="${2:?--home 需要参数}"; shift 2 ;;
    --home=*) HOME_ARG="${1#*=}"; shift ;;
    --machine-id) MACHINE_ID_ARG="${2:?--machine-id 需要参数}"; shift 2 ;;
    --machine-id=*) MACHINE_ID_ARG="${1#*=}"; shift ;;
    --init-user) INIT_USER_ARG="${2:?--init-user 需要参数}"; shift 2 ;;
    --init-user=*) INIT_USER_ARG="${1#*=}"; shift ;;
    --release) RELEASE=1; shift ;;
    --no-build) NO_BUILD=1; shift ;;
    --prototype-web) PROTOTYPE_WEB_ARG=1; shift ;;
    --no-web) PROTOTYPE_WEB_ARG=0; shift ;;
    --lan) LAN=1; shift ;;
    --yes) RESET_YES=1; shift ;;
    --follow|-f) FOLLOW=1; shift ;;
    hub|runner|web) LOG_TARGET="$1"; shift ;;
    *) echo "未知参数：$1（--help 查看用法）" >&2; exit 2 ;;
  esac
done

HOME_DIR="${HOME_ARG:-${BERRY_QUICK_HOME:-$HOME/.berry-rust}}"
ENV_FILE="$HOME_DIR/quick.env"
LOG_DIR="$HOME_DIR/logs"
PID_DIR="$HOME_DIR/pids"
DATA_DIR="$HOME_DIR/data"

# ---- 读取/合并 quick.env -----------------------------------------------------
if [ -f "$ENV_FILE" ]; then
  # shellcheck disable=SC1090
  . "$ENV_FILE"
fi
HUB_PORT="${HUB_PORT_ARG:-${HUB_PORT:-8787}}"
WEB_PORT="${WEB_PORT_ARG:-${WEB_PORT:-3000}}"
# web-next 仅协议原型，默认不启动（WEB_ENABLED=0 / NO_WEB=1）；只有 --prototype-web 显式开启。
# quick.env 记录 WEB_ENABLED=0|1；旧版 quick.env 没有该键时按 0 处理。
WEB_ENABLED="${WEB_ENABLED:-0}"
if [ -n "$PROTOTYPE_WEB_ARG" ]; then WEB_ENABLED="$PROTOTYPE_WEB_ARG"; fi
NO_WEB=0
[ "$WEB_ENABLED" = "1" ] || NO_WEB=1
MYSQL_PORT="${MYSQL_PORT_ARG:-${MYSQL_PORT:-33308}}"
[ -n "$MYSQL_URL_ARG" ] && { MYSQL_DSN="$MYSQL_URL_ARG"; MYSQL_MODE="external"; }
MYSQL_MODE="${MYSQL_MODE:-docker}"
MACHINE_ID="${MACHINE_ID_ARG:-${MACHINE_ID:-$(hostname -s 2>/dev/null | tr -cd 'A-Za-z0-9_.-' | cut -c1-32 || echo local)}}"
[ -z "$MACHINE_ID" ] && MACHINE_ID="local"
AGENT_SPEC="${AGENT_ARG:-${AGENT_SPEC:-mock}}"
RUNNER_TOKEN="${RUNNER_TOKEN:-}"
CLIENT_TOKEN="${CLIENT_TOKEN:-}"
MYSQL_CONTAINER="${MYSQL_CONTAINER:-berry-mysql-local}"
MYSQL_DB="${MYSQL_DB:-berry}"
BIND_HOST="${BIND_HOST:-127.0.0.1}"
if [ "$LAN" = "1" ]; then BIND_HOST="0.0.0.0"; fi

die() { echo "✗ $*" >&2; exit 1; }
info() { echo "• $*"; }

need_cmd() { command -v "$1" >/dev/null 2>&1 || die "需要命令 $1（$2）"; }

gen_token() {
  if command -v openssl >/dev/null 2>&1; then openssl rand -hex 24; else python3 -c 'import secrets;print(secrets.token_hex(24))'; fi
}

ensure_dirs() { mkdir -p "$HOME_DIR" "$LOG_DIR" "$PID_DIR" "$DATA_DIR/blobs" "$HOME_DIR/runner-state" "$HOME_DIR/runner-spool"; }

save_env() {
  ensure_dirs
  local tmp="$ENV_FILE.tmp.$$"
  umask 077
  cat > "$tmp" <<EOF
# Berry Rust quickstart 本地配置（含密钥，勿提交/外传）
HOME_DIR=$(printf '%q' "$HOME_DIR")
HUB_PORT=$(printf '%q' "$HUB_PORT")
WEB_PORT=$(printf '%q' "$WEB_PORT")
# 0=不启动 web-next 原型（默认）；1=--prototype-web 显式启用（非产品）
WEB_ENABLED=$(printf '%q' "$WEB_ENABLED")
MACHINE_ID=$(printf '%q' "$MACHINE_ID")
AGENT_SPEC=$(printf '%q' "$AGENT_SPEC")
MYSQL_MODE=$(printf '%q' "$MYSQL_MODE")
MYSQL_DSN=$(printf '%q' "${MYSQL_DSN:-}")
MYSQL_PORT=$(printf '%q' "$MYSQL_PORT")
MYSQL_CONTAINER=$(printf '%q' "$MYSQL_CONTAINER")
MYSQL_DB=$(printf '%q' "$MYSQL_DB")
BIND_HOST=$(printf '%q' "$BIND_HOST")
RUNNER_TOKEN=$(printf '%q' "$RUNNER_TOKEN")
CLIENT_TOKEN=$(printf '%q' "$CLIENT_TOKEN")
EOF
  mv -f "$tmp" "$ENV_FILE"
  chmod 600 "$ENV_FILE"
}

ensure_tokens() {
  if [ -z "$RUNNER_TOKEN" ]; then RUNNER_TOKEN="$(gen_token)"; fi
  if [ -z "$CLIENT_TOKEN" ]; then CLIENT_TOKEN="$(gen_token)"; fi
}

pid_alive() {
  local f="$PID_DIR/$1.pid"
  [ -f "$f" ] || return 1
  local pid; pid="$(cat "$f" 2>/dev/null || true)"
  [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null
}

port_health() { curl -fsS --max-time 2 "$1" >/dev/null 2>&1; }

bin_dir() {
  local target
  target="$(cd "$RUST_DIR" && cargo metadata --no-deps --format-version 1 2>/dev/null | python3 -c 'import sys,json; print(json.load(sys.stdin)["target_directory"])')"
  if [ "$RELEASE" = "1" ]; then echo "$target/release"; else echo "$target/debug"; fi
}

resolve_agent_spec() {
  local bdir="$1"
  case "$AGENT_SPEC" in
    mock) echo "mock:$bdir/berry-test-mock-agent" ;;
    claude|codex|pi|acp:*) echo "$AGENT_SPEC" ;;
    *:* ) echo "$AGENT_SPEC" ;;
    * ) echo "$AGENT_SPEC" ;; # 声明式 flavor 名（dsh/cursor/opencode/...）
  esac
}

build_bins() {
  [ "$NO_BUILD" = "1" ] && return 0
  info "构建二进制（$([ "$RELEASE" = "1" ] && echo release || echo debug)；首次/冷缓存可能需几分钟）…"
  local profile_args=()
  [ "$RELEASE" = "1" ] && profile_args=(--release)
  (cd "$RUST_DIR" && cargo build "${profile_args[@]}" -p berry-hub -p berry-runner -p berry-importer --bins)
}

ensure_mysql() {
  if [ "$MYSQL_MODE" = "external" ]; then
    [ -n "${MYSQL_DSN:-}" ] || die "MYSQL_MODE=external 但 MYSQL_DSN 为空"
    local hostport db
    hostport="$(printf '%s' "$MYSQL_DSN" | sed -E 's#^mysql://[^@]+@##; s#/.*$##')"
    db="$(printf '%s' "$MYSQL_DSN" | sed -E 's#^.*/([^/?]+).*$#\1#')"
    local host="${hostport%%:*}"
    local port="${hostport##*:}"
    [ "$port" = "$hostport" ] && port=3306
    for _ in $(seq 1 20); do
      if python3 - "$host" "$port" <<'PY'
import socket, sys
s = socket.socket(); s.settimeout(1)
try:
    s.connect((sys.argv[1], int(sys.argv[2]))); sys.exit(0)
except Exception:
    sys.exit(1)
PY
      then break; fi
      sleep 0.5
    done
    info "使用外部 MySQL：$host:$port/$db"
    return 0
  fi
  need_cmd docker "本地快速开始用 Docker 跑 MySQL；或 --mysql-url 指定外部 MySQL"
  if docker ps -a --format '{{.Names}}' | grep -qx "$MYSQL_CONTAINER"; then
    if ! docker ps --format '{{.Names}}' | grep -qx "$MYSQL_CONTAINER"; then
      info "启动已存在的 MySQL 容器 $MYSQL_CONTAINER…"
      docker start "$MYSQL_CONTAINER" >/dev/null
    else
      info "复用运行中的 MySQL 容器 $MYSQL_CONTAINER"
    fi
  else
    info "创建本地 MySQL 容器 $MYSQL_CONTAINER（端口 $MYSQL_PORT，数据 $HOME_DIR/mysql-data）…"
    docker run -d --name "$MYSQL_CONTAINER" \
      -e MYSQL_ROOT_PASSWORD=root -e MYSQL_DATABASE="$MYSQL_DB" \
      -p "127.0.0.1:${MYSQL_PORT}:3306" \
      -v "$HOME_DIR/mysql-data:/var/lib/mysql" \
      mysql:8.4 --character-set-server=utf8mb4 --collation-server=utf8mb4_unicode_ci >/dev/null
  fi
  # 等待真正可服务的 MySQL：仅 mysqladmin ping 会命中初始化期的临时 server（skip-networking），
  # 之后正式 server 重启会让 hub 连接 EOF。必须看到宿主端口可连 + 查询成功。
  local ok=0
  for _ in $(seq 1 120); do
    if python3 - "$MYSQL_PORT" <<'PY' && docker exec "$MYSQL_CONTAINER" mysql -uroot -proot -N -e 'SELECT 1' >/dev/null 2>&1; then
import socket, sys
s = socket.socket(); s.settimeout(0.5)
try:
    s.connect(("127.0.0.1", int(sys.argv[1]))); sys.exit(0)
except Exception:
    sys.exit(1)
PY
      ok=1; break
    fi
    sleep 1
  done
  [ "$ok" = "1" ] || { docker logs --tail 40 "$MYSQL_CONTAINER" 2>&1 || true; die "MySQL 容器未就绪（查看上面日志）"; }
  local dbok=0
  for _ in $(seq 1 15); do
    if docker exec "$MYSQL_CONTAINER" mysql -uroot -proot -e \
      "CREATE DATABASE IF NOT EXISTS \`${MYSQL_DB}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;" >/dev/null 2>&1; then dbok=1; break; fi
    sleep 1
  done
  [ "$dbok" = "1" ] || die "MySQL 已监听但创建/确认数据库 ${MYSQL_DB} 失败"
  MYSQL_DSN="mysql://root:root@127.0.0.1:${MYSQL_PORT}/${MYSQL_DB}"
  MYSQL_MODE="docker"
}

lan_ip() {
  local ip=""
  if command -v ipconfig >/dev/null 2>&1; then
    ip="$(ipconfig getifaddr en0 2>/dev/null || true)"
    [ -z "$ip" ] && ip="$(ipconfig getifaddr en1 2>/dev/null || true)"
  fi
  if [ -z "$ip" ] && command -v hostname >/dev/null 2>&1; then
    ip="$(hostname -I 2>/dev/null | awk '{print $1}')"
  fi
  [ -z "$ip" ] && ip="$(ifconfig 2>/dev/null | awk '/inet / && $2 != "127.0.0.1" {print $2; exit}')"
  echo "${ip:-127.0.0.1}"
}

start_hub() {
  local bdir="$1"
  if pid_alive hub && port_health "http://127.0.0.1:${HUB_PORT}/health"; then
    info "hub 已在运行（端口 $HUB_PORT）"
    return 0
  fi
  info "启动 Berry Core (hub) → 127.0.0.1:${HUB_PORT} …"
  BERRY_HUB_BIND="${BIND_HOST}:${HUB_PORT}" \
  BERRY_HUB_MYSQL_URL="$MYSQL_DSN" \
  BERRY_RUNNER_TOKEN="$RUNNER_TOKEN" \
  BERRY_CLIENT_TOKEN="$CLIENT_TOKEN" \
  BERRY_BLOB_DIR="$DATA_DIR/blobs" \
  BERRY_PUBLIC_URL="http://$(lan_ip):${HUB_PORT}" \
  RUST_LOG="${RUST_LOG:-info}" \
    nohup "$bdir/berry-hub" >> "$LOG_DIR/hub.log" 2>&1 &
  echo $! > "$PID_DIR/hub.pid"
  for _ in $(seq 1 60); do
    if port_health "http://127.0.0.1:${HUB_PORT}/health"; then return 0; fi
    if ! pid_alive hub; then
      echo "--- hub.log（末尾）---" >&2; tail -n 30 "$LOG_DIR/hub.log" >&2 || true
      die "hub 启动失败"
    fi
    sleep 0.5
  done
  echo "--- hub.log（末尾）---" >&2; tail -n 30 "$LOG_DIR/hub.log" >&2 || true
  die "hub 30s 内未健康（$LOG_DIR/hub.log）"
}

start_runner() {
  local bdir="$1"
  if pid_alive runner; then
    info "runner 已在运行"
    return 0
  fi
  local spec; spec="$(resolve_agent_spec "$bdir")"
  # 若 quickstart 自身是从 Claude Code 会话里启动的（CLAUDECODE 存在），环境里会带
  # 会话注入的 ANTHROPIC_*/CLAUDE* 变量（例如 ANTHROPIC_MODEL=当前会话模型），
  # runner 再 spawn agent CLI 时会继承并把用户自己的模型/登录配置覆盖掉。
  # 此时只对 runner 进程剥离这些注入变量（agent CLI 使用自身 settings/登录）。
  local clean_env=() eprefix=()
  if [ -n "${CLAUDECODE:-}" ]; then
    local v
    for v in $(env | sed -E 's/=.*//' | grep -E '^(ANTHROPIC_|CLAUDE|CLAUDECODE)' | sort -u); do
      clean_env+=(-u "$v")
    done
    if [ "${#clean_env[@]}" -gt 0 ]; then eprefix=(env "${clean_env[@]}"); fi
    info "检测到在 Claude Code 会话内启动：已为 runner 剥离会话注入的 ANTHROPIC_*/CLAUDE* 环境变量"
  fi
  info "启动 Berry Agent (runner) machine=$MACHINE_ID agent=$spec …"
  nohup ${eprefix[@]+"${eprefix[@]}"} "$bdir/berry-runner" run \
    --hub "ws://127.0.0.1:${HUB_PORT}/ws/v1/runner" \
    --token "$RUNNER_TOKEN" \
    --machine-id "$MACHINE_ID" \
    --namespace default \
    --agent "$spec" \
    --permissions defer \
    --heartbeat-ms 5000 \
    --state-dir "$HOME_DIR/runner-state" \
    --spool-dir "$HOME_DIR/runner-spool" \
    >> "$LOG_DIR/runner.log" 2>&1 &
  echo $! > "$PID_DIR/runner.pid"
  for _ in $(seq 1 50); do
    if ! pid_alive runner; then
      echo "--- runner.log（末尾）---" >&2; tail -n 30 "$LOG_DIR/runner.log" >&2 || true
      die "runner 启动失败"
    fi
    if curl -fsS --max-time 2 -H "Authorization: Bearer ${CLIENT_TOKEN}" \
        "http://127.0.0.1:${HUB_PORT}/api/v1/machines/${MACHINE_ID}" 2>/dev/null \
        | python3 -c 'import sys,json; d=json.load(sys.stdin); m=d.get("machine",{}); sys.exit(0 if m.get("onlineState")=="online" else 1)' 2>/dev/null; then
      return 0
    fi
    sleep 0.4
  done
  echo "--- runner.log（末尾）---" >&2; tail -n 30 "$LOG_DIR/runner.log" >&2 || true
  die "runner 未在 hub 上线（$LOG_DIR/runner.log）"
}

start_web() {
  if [ "$NO_WEB" = "1" ] || [ "$WEB_ENABLED" != "1" ]; then
    info "旧 Web 改造完成前不启动新前端原型（web-next 仅本地协议原型，非产品不部署；本地调试确需时加 --prototype-web）"
    return 0
  fi
  if pid_alive web && port_health "http://127.0.0.1:${WEB_PORT}/"; then
    info "web-next 原型已在运行（端口 $WEB_PORT）"
    return 0
  fi
  command -v bun >/dev/null 2>&1 || { echo "⚠ 未找到 bun，跳过 web-next 原型（仅 hub+runner 运行；原型调试需安装 bun）" >&2; return 0; }
  info "启动 web-next 协议原型（非产品，仅本地调试）→ 127.0.0.1:${WEB_PORT} …"
  ( cd "$WEB_DIR" && \
    exec env WEB_HOST="$BIND_HOST" WEB_PORT="$WEB_PORT" HUB_URL="http://127.0.0.1:${HUB_PORT}" \
      bun serve.ts >> "$LOG_DIR/web.log" 2>&1 ) &
  echo $! > "$PID_DIR/web.pid"
  for _ in $(seq 1 40); do
    if port_health "http://127.0.0.1:${WEB_PORT}/"; then return 0; fi
    if ! pid_alive web; then
      echo "--- web.log（末尾）---" >&2; tail -n 20 "$LOG_DIR/web.log" >&2 || true
      die "web 启动失败"
    fi
    sleep 0.3
  done
  die "web 未就绪（$LOG_DIR/web.log）"
}

maybe_init_user() {
  [ -z "$INIT_USER_ARG" ] && return 0
  local u="${INIT_USER_ARG%%:*}"
  local p="${INIT_USER_ARG#*:}"
  if [ "$u" = "$INIT_USER_ARG" ] || [ -z "$u" ] || [ -z "$p" ]; then die "--init-user 格式应为 username:password"; fi
  local status
  status="$(curl -sS -o /tmp/berry-init-user.$$ -w '%{http_code}' -X POST \
    "http://127.0.0.1:${HUB_PORT}/api/v1/auth/register" \
    -H 'content-type: application/json' \
    --data-binary "$(python3 -c 'import json,sys;print(json.dumps({"username":sys.argv[1],"password":sys.argv[2]}))' "$u" "$p")")"
  if [ "$status" = "201" ]; then
    info "已创建首个用户：$u（default namespace）"
  elif [ "$status" = "403" ]; then
    info "已存在用户，跳过 --init-user 创建（$u 需用已有管理员/管理员 token 创建）"
  else
    echo "⚠ 创建用户返回 $status：$(cat /tmp/berry-init-user.$$ 2>/dev/null)" >&2
  fi
  rm -f /tmp/berry-init-user.$$
}

cmd_up() {
  ensure_dirs
  ensure_tokens
  ensure_mysql
  save_env
  build_bins
  local bdir; bdir="$(bin_dir)"
  [ -x "$bdir/berry-hub" ] || die "找不到 $bdir/berry-hub（去掉 --no-build 或先 cargo build -p berry-hub）"
  [ -x "$bdir/berry-runner" ] || die "找不到 $bdir/berry-runner"
  if [ "$AGENT_SPEC" = "mock" ] && [ ! -x "$bdir/berry-test-mock-agent" ]; then
    info "缺少 berry-test-mock-agent，构建 runner mock bins…"
    (cd "$RUST_DIR" && cargo build $([ "$RELEASE" = "1" ] && echo --release) -p berry-runner --bins)
  fi
  start_hub "$bdir"
  start_runner "$bdir"
  start_web
  maybe_init_user
  echo
  echo "✔ Berry Rust 已启动"
  if [ "$WEB_ENABLED" = "1" ]; then
    echo "  原型 Web:     http://127.0.0.1:${WEB_PORT}  (web-next 协议原型，非产品/不部署；仅本地调试)"
  else
    echo "  Web:          未启动（旧 Web 改造完成前不启动新前端原型；本地调试可加 --prototype-web）"
  fi
  echo "  Hub API:      http://127.0.0.1:${HUB_PORT}  (健康检查 /health)"
  if [ "$BIND_HOST" = "0.0.0.0" ]; then
    if [ "$WEB_ENABLED" = "1" ]; then
      echo "  局域网访问:   原型 Web http://$(lan_ip):${WEB_PORT}（非产品）  手机 App 服务器地址 http://$(lan_ip):${HUB_PORT}"
    else
      echo "  局域网访问:   手机 App/客户端服务器地址 http://$(lan_ip):${HUB_PORT}  (web-next 原型未启动)"
    fi
    echo "  (仅局域网/防火墙允许时可用；静态 token 见 quick.env，或 App 内登录账号)"
  fi
  echo "  Runner:       machine=${MACHINE_ID} · agent=${AGENT_SPEC}"
  echo "  配置/密钥:    ${ENV_FILE}  (chmod 600; 静态 admin token = CLIENT_TOKEN)"
  echo "  日志:         ${LOG_DIR}/"
  if [ "$WEB_ENABLED" = "1" ]; then
    echo "  首次使用:     浏览器打开原型 Web →「账号登录」→ 点「注册首个用户」；或直接用静态 token（见上方配置）连接"
  else
    echo "  首次使用:     用静态 token（CLIENT_TOKEN，见上方配置）/ 账号注册 API / smoke.sh 验证；正式前端 = 旧 web/ 壳改造接 Rust Core（进行中）"
    echo "  冒烟:         bash rust/deploy/scripts/smoke.sh --prompt   # 默认跳过 web-next 原型检查"
  fi
  echo "  切换真实 agent: bash rust/deploy/scripts/quickstart.sh restart --agent claude   # 或 codex / pi / acp:<cmd>"
  echo "  导入历史会话:  bash rust/deploy/scripts/migrate.sh --dry-run   # 然后去掉 --dry-run / 加 --apply"
  echo "  停止:         bash rust/deploy/scripts/quickstart.sh stop"
}

stop_pid() {
  local name="$1"
  local f="$PID_DIR/$name.pid"
  if [ -f "$f" ]; then
    local pid
    pid="$(cat "$f" 2>/dev/null || true)"
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      info "停止 $name (pid $pid)…"
      kill "$pid" 2>/dev/null || true
      for _ in $(seq 1 20); do kill -0 "$pid" 2>/dev/null || break; sleep 0.2; done
      kill -9 "$pid" 2>/dev/null || true
    fi
    rm -f "$f"
  fi
}

cmd_stop() {
  stop_pid web
  stop_pid runner
  stop_pid hub
  echo "✔ 已停止（MySQL 容器与数据保留；重新启动用 up）"
}

cmd_status() {
  echo "HOME_DIR=$HOME_DIR"
  echo "ENV_FILE=$ENV_FILE"
  echo "  web-next 原型: WEB_ENABLED=${WEB_ENABLED:-0}（默认 0=不启动；--prototype-web 才启动，非产品）"
  for n in hub runner web; do
    if pid_alive "$n"; then echo "  $n: running (pid $(cat "$PID_DIR/$n.pid"))"; else echo "  $n: stopped"; fi
  done
  if port_health "http://127.0.0.1:${HUB_PORT}/health"; then
    echo "  hub /health: $(curl -fsS --max-time 2 "http://127.0.0.1:${HUB_PORT}/health")"
  else
    echo "  hub /health: unreachable"
  fi
  if port_health "http://127.0.0.1:${WEB_PORT}/"; then echo "  web (原型): http://127.0.0.1:${WEB_PORT}"; fi
  if [ -f "$ENV_FILE" ]; then echo "  admin token: $(grep -E '^CLIENT_TOKEN=' "$ENV_FILE" | cut -d= -f2- | tr -d "'\"")"; fi
}

cmd_logs() {
  local files=()
  if [ -n "$LOG_TARGET" ]; then files=("$LOG_DIR/$LOG_TARGET.log"); else files=("$LOG_DIR/hub.log" "$LOG_DIR/runner.log" "$LOG_DIR/web.log"); fi
  local existing=()
  for f in "${files[@]}"; do [ -f "$f" ] && existing+=("$f"); done
  [ "${#existing[@]}" -gt 0 ] || die "暂无日志（$LOG_DIR）"
  if [ "$FOLLOW" = "1" ]; then tail -n 60 -f "${existing[@]}"; else tail -n 80 "${existing[@]}"; fi
}

cmd_doctor() {
  echo "== Berry quickstart doctor =="
  echo "RUST_DIR=$RUST_DIR"
  echo "WEB_DIR=$WEB_DIR"
  echo "HOME_DIR=$HOME_DIR"
  for c in cargo docker curl python3 bun openssl; do
    if command -v "$c" >/dev/null 2>&1; then echo "  ok  $c → $(command -v "$c")"; else echo "  --  $c 未找到（部分功能需要）"; fi
  done
  for c in claude codex pi; do
    if command -v "$c" >/dev/null 2>&1; then echo "  ok  agent $c → $(command -v "$c")"; fi
  done
  local bdir; bdir="$(bin_dir 2>/dev/null || true)"
  if [ -n "$bdir" ]; then
    for b in berry-hub berry-runner berry-importer berry-test-mock-agent; do
      if [ -x "$bdir/$b" ]; then echo "  ok  $bdir/$b"; else echo "  --  $bdir/$b 未构建"; fi
    done
  fi
  if docker ps --format '{{.Names}}' 2>/dev/null | grep -qx "$MYSQL_CONTAINER"; then echo "  ok  MySQL 容器 $MYSQL_CONTAINER 运行中"; else echo "  --  MySQL 容器 $MYSQL_CONTAINER 未运行"; fi
  echo "  hint: 端口 hub=$HUB_PORT web=$WEB_PORT(原型 WEB_ENABLED=${WEB_ENABLED:-0}) mysql=$MYSQL_PORT agent=$AGENT_SPEC bind=$BIND_HOST"
}

cmd_reset() {
  if [ "$RESET_YES" != "1" ]; then
    echo "reset 会删除本地 MySQL 数据与 $HOME_DIR（不可恢复）。确认请加 --yes。" >&2
    exit 2
  fi
  cmd_stop
  if [ "$MYSQL_MODE" = "external" ]; then
    echo "MYSQL_MODE=external：不会删除外部数据库；仅删除本地 $HOME_DIR 文件。" >&2
  else
    if docker ps -a --format '{{.Names}}' | grep -qx "$MYSQL_CONTAINER"; then
      info "删除 MySQL 容器 $MYSQL_CONTAINER…"
      docker rm -f "$MYSQL_CONTAINER" >/dev/null 2>&1 || true
    fi
  fi
  rm -rf "$HOME_DIR"
  echo "✔ 已重置（$HOME_DIR 已删除）"
}

case "$CMD" in
  up) cmd_up ;;
  stop) cmd_stop ;;
  status) cmd_status ;;
  logs) cmd_logs ;;
  restart) cmd_stop; cmd_up ;;
  doctor) cmd_doctor ;;
  env) [ -f "$ENV_FILE" ] || die "尚无 $ENV_FILE（先运行 up）"; cat "$ENV_FILE" ;;
  reset) cmd_reset ;;
  *) die "未知命令 $CMD" ;;
esac
