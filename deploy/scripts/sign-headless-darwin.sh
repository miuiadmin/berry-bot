#!/usr/bin/env bash
# Repair the linker signature on the standalone Mach-O. This is not Apple
# notarization. The Ed25519-signed OTA manifest authenticates the archive.
set -euo pipefail
export COPYFILE_DISABLE=1
version=${1:?version}
source=${2:?archive directory}
out=${3:?output directory}
[[ $(uname -s) == Darwin && "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$out"
for arch in arm64 x64; do
    archive="berry-bot-darwin-$arch-$version.tar.gz"
    test "$(tar -tzf "$source/$archive")" = berry-bot
    tar -xzOf "$source/$archive" berry-bot > "$work/berry-bot"
    chmod 755 "$work/berry-bot"
    expected=arm64
    if [[ $arch == x64 ]]; then expected=x86_64; fi
    test "$(lipo -archs "$work/berry-bot")" = "$expected"
    codesign -f -s - --identifier com.berry.bot.runner "$work/berry-bot"
    codesign --verify --strict "$work/berry-bot"
    if [[ $(uname -m) == "$expected" ]]; then
        test "$(HOME="$work" BERRY_HOME="$work/home" "$work/berry-bot" --version)" = "berry-bot version: $version (api v1)"
    fi
    tar -czf "$out/$archive" -C "$work" berry-bot
    tar -xzOf "$out/$archive" berry-bot | cmp - "$work/berry-bot"
    rm "$work/berry-bot"
done
