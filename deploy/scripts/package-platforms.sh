#!/usr/bin/env bash
# Package precisely the files the OTA client knows how to consume. No stable tag is created here.
set -euo pipefail
version=${1:?expected version}; binaries=${2:?expected binary directory}; web=${3:?expected web dist}; out=${4:?expected output directory}
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || exit 2
[[ -s "$web/index.html" ]] || { echo 'missing Web entry' >&2; exit 1; }
platforms=(darwin-arm64 darwin-x64 linux-arm64 linux-x64-baseline windows-x64)
for platform in "${platforms[@]}"; do
    file=berry-bot
    if [[ $platform == windows-* ]]; then file=berry-bot.exe; fi
    [[ -s "$binaries/bun-$platform/$file" ]] || { echo "missing $platform" >&2; exit 1; }
done
mkdir -p "$out"
export COPYFILE_DISABLE=1
for platform in "${platforms[@]}"; do
    file=berry-bot
    if [[ $platform == windows-* ]]; then file=berry-bot.exe; fi
    archive="$out/berry-bot-$platform-$version.tar.gz"
    tar -czf "$archive" -C "$binaries/bun-$platform" "$file"
    tar -xzOf "$archive" "$file" | cmp - "$binaries/bun-$platform/$file"
done
tar -czf "$out/berry-bot-web-$version.tar.gz" -C "$web" .
