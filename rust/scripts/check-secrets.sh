#!/usr/bin/env bash
# 仓库里不许出现密钥——提交前（.githooks/pre-commit）和 CI（check.sh 第一步）各查一遍。
#   bash rust/scripts/check-secrets.sh            查已跟踪的全部文件
#   bash rust/scripts/check-secrets.sh --staged   只查暂存区，也就是这次提交会包含的内容
# 只报「哪个文件第几行、像哪一种」，不打印命中的内容。
# 仓库是公开的：密钥进了提交，从文件里删掉也没用，只能去服务商那边作废重发一把。
set -uo pipefail

ROOT="$(git rev-parse --show-toplevel 2>/dev/null)" || {
    echo "check-secrets: 不在 git 仓库里" >&2
    exit 2
}
cd "$ROOT"

MODE=files
CACHED=
case "${1:-}" in
    "") ;;
    --staged) MODE=staged; CACHED=--cached ;;
    -h|--help) sed -n '2,6p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "check-secrets: 未知参数: $1（只认 --staged）" >&2; exit 2 ;;
esac

# 形状。下标对齐：KINDS / REGEXES / EXCLUDES / SAMPLES。
#   REGEXES  命中它就报；例子文件里的占位符（SCT...、123456:ABC...）比最短长度短，不会被当成密钥。
#   EXCLUDES 同时命中它就不报：模板里 CHANGE_ME_… 这类占位值。
#   SAMPLES  自检用——一条永远不命中的守卫比没有更糟，所以每次运行都拿一个假密钥证明正则还认得它。
KINDS=(
    'Server酱 SendKey'
    'Telegram bot token'
    '私钥标记'
    '私钥正文'
    'JWT'
    'BERRY_* 赋值'
)
REGEXES=(
    'SCT[0-9A-Za-z]{16,}'
    '[0-9]{8,10}:[A-Za-z0-9_-]{30,}'
    '-----BEGIN (RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY( BLOCK)?-----'
    '^[A-Za-z0-9+/]{60,}={0,2}$'
    'eyJ[A-Za-z0-9_-]{12,}\.eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}'
    '^(export[[:space:]]+)?BERRY_[A-Z0-9_]*(KEY|SECRET|PASSWORD|TOKEN|SENDKEY)=[A-Za-z0-9+/=_-]{20,}$'
)
EXCLUDES=(
    ''
    ''
    ''
    ''
    ''
    'CHANGE|change|EXAMPLE|example|REPLACE|replace|YOUR|your|PLACEHOLDER|placeholder|XXX|xxx'
)
# 测试文件里手工拼的 JWT（sub 是 1、1234567890 这种）不是凭据——JWT 这一条不看它们。
JWT_INDEX=4
NOT_TESTS=(':!*.test.ts' ':!*.test.tsx' ':!*.spec.ts' ':!*Test.kt' ':!*Tests.kt' ':!*/tests/*' ':!*/test/*')
# 允许出现「BEGIN … PRIVATE KEY」标记的文件：测试里的假私钥。私钥正文那一条对它们照查。
KEY_FIXTURES='hub/src/push-ios/iosPushConfig.test.ts'

hits=0
report() {  # report <file:line | file> <kind>
    printf '  %s   [%s]\n' "$1" "$2"
    hits=$((hits + 1))
}

scan() {  # scan <index>
    local i="$1" regex="${REGEXES[$1]}" exclude="${EXCLUDES[$1]}" skip= where path rest line
    [ "$i" = "$JWT_INDEX" ] && skip='tests'
    [ "$i" = 2 ] && skip="$KEY_FIXTURES"
    local -a cmd=(git grep $CACHED -I -n -E -e "$regex")
    [ -n "$exclude" ] && cmd+=(--and --not -e "$exclude")
    cmd+=(--)
    if [ "$skip" = tests ]; then cmd+=(. "${NOT_TESTS[@]}"); else cmd+=(.); fi
    while IFS= read -r where; do
        [ -n "$where" ] || continue
        path="${where%%:*}"
        rest="${where#*:}"
        line="${rest%%:*}"
        if [ "$skip" != tests ] && [ -n "$skip" ]; then
            case " $skip " in *" $path "*) continue ;; esac
        fi
        report "$path:$line" "${KINDS[$i]}"
    done < <("${cmd[@]}" 2>/dev/null)
}

selftest() {
    local filler i n sample
    # 一串不带占位词的随机样字符（不能是 XXX——那会被占位符规则放过）。
    filler="$(printf 'k9Qz%.0s' $(seq 1 10))"
    # 假密钥都在运行时拼出来：这个脚本自己的源码里不能有完整的密钥形状，否则它会拦下自己。
    local -a samples=(
        "SCT${filler}"
        "123456789:${filler}"
        "-----BEGIN OPENSSH ""PRIVATE KEY-----"
        "${filler}${filler}"
        "eyJ${filler}.eyJ${filler}.${filler}"
        "BERRY_SECRET_KEY=${filler}"
    )
    local -a placeholders=(
        '#BERRY_SERVERCHAN_SENDKEY=SCT...'
        'BERRY_ALERT_SERVERCHAN_SENDKEY=SCT...'
        'BERRY_TELEGRAM_BOT_TOKEN=123456:ABC...'
        'BERRY_SECRET_KEY=CHANGE_ME_openssl_rand_base64_32'
        'BERRY_CLIENT_TOKEN=CHANGE_ME_client_admin_token'
    )
    for i in "${!REGEXES[@]}"; do
        sample="${samples[$i]}"
        if ! printf '%s\n' "$sample" | matches "$i"; then
            echo "check-secrets: 自检失败——「${KINDS[$i]}」的正则认不出自己的形状" >&2
            exit 1
        fi
    done
    for sample in "${placeholders[@]}"; do
        for i in "${!REGEXES[@]}"; do
            if printf '%s\n' "$sample" | matches "$i"; then
                echo "check-secrets: 自检失败——占位符被当成了密钥：$sample" >&2
                exit 1
            fi
        done
    done
}
matches() {  # stdin 的一行是否算命中第 <index> 条
    local regex="${REGEXES[$1]}" exclude="${EXCLUDES[$1]}" line
    IFS= read -r line
    printf '%s\n' "$line" | grep -qE -e "$regex" || return 1
    [ -z "$exclude" ] || ! printf '%s\n' "$line" | grep -qE -e "$exclude"
}

for i in "${!REGEXES[@]}"; do
    scan "$i"
done

# 不该被跟踪的文件名：装好的 env 文件、私钥容器。名字里带 public 的是公钥（OTA 校验用），可以进仓库。
if [ "$MODE" = staged ]; then
    names_cmd=(git diff --cached --name-only --diff-filter=ACMR)
else
    names_cmd=(git ls-files)
fi
while IFS= read -r name; do
    [ -n "$name" ] || continue
    if printf '%s\n' "$name" | grep -qE '(^|/)(hub|alert)\.env$|(^|/)[^/]+\.env$|\.(pem|key|p8|p12|pfx|jks|keystore)$' \
        && ! printf '%s\n' "$name" | grep -qiE 'public|pub[._-]'; then
        report "$name" '不该进仓库的文件名'
    fi
done < <("${names_cmd[@]}" 2>/dev/null)

selftest

if [ "$hits" -ne 0 ]; then
    echo "" >&2
    echo "FAIL: check-secrets 发现 $hits 处密钥形状（上面只列位置）。" >&2
    echo "  密钥只放主机上的 /etc/berry/alert.env、/etc/berry/hub.env（mode 600），仓库里只留 *.example 模板。" >&2
    echo "  已经提交过的：从文件里删掉不够，去服务商那边作废重发一把，新的只装到主机上。" >&2
    exit 1
fi
if [ "$MODE" = staged ]; then
    echo "ok: 暂存的内容里没有密钥形状"
else
    echo "ok: 已跟踪的文件里没有密钥形状（$(git ls-files | wc -l | tr -d ' ') 个文件）"
fi
