#!/bin/bash
set -euo pipefail
# Run from repository root. The same compiled executable also ships as the headless CLI.
[[ $(uname -s) == Darwin ]] || { echo 'macOS toolchain required' >&2; exit 1; }
arch=$(uname -m); [[ $arch != x86_64 ]] || arch=x64
binary=${BERRY_DESKTOP_BINARY:-cli/dist-exe/bun-darwin-$arch/berry-bot}
if [[ -z ${BERRY_DESKTOP_BINARY:-} ]]; then bun run --cwd cli build:exe --target "bun-darwin-$arch"; fi
version=$(bun -e 'process.stdout.write(require("./cli/package.json").version)')
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || exit 2
out=${1:?Use: desktop/macos/build.sh OUTPUT_DIRECTORY}
mkdir -p "$out"
stage=$(mktemp -d "$out/.stage.XXXXXXXX"); trap 'rm -rf "$stage"' EXIT
app="$stage/Berry Bot.app"; id=${BERRY_DESKTOP_SIGN_ID:--}
if [[ ${BERRY_DESKTOP_RELEASE:-0} == 1 && ( $id == - || -z ${BERRY_NOTARY_PROFILE:-} ) ]]; then echo 'Developer ID and notarization profile required' >&2; exit 2; fi
mkdir -p "$app/Contents/"{MacOS,Helpers,Resources}
install -m 755 "$binary" "$app/Contents/Helpers/berry-bot"
flags=(); if [[ $id == - ]]; then flags=(-D BERRY_DESKTOP_ADHOC); fi
swiftc -swift-version 6 -parse-as-library -O ${flags[@]+"${flags[@]}"} desktop/macos/Sources/*.swift -o "$app/Contents/MacOS/Berry Bot"
cat > "$app/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.berry.bot.desktop</string>
<key>CFBundleExecutable</key><string>Berry Bot</string>
<key>CFBundleName</key><string>Berry Bot</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>$version</string>
<key>CFBundleShortVersionString</key><string>$version</string>
<key>NSHighResolutionCapable</key><true/>
<key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
</dict></plist>
PLIST
plutil -lint "$app/Contents/Info.plist"
opts=(); if [[ $id != - ]]; then opts=(--timestamp --options runtime); fi
codesign --force --sign "$id" ${opts[@]+"${opts[@]}"} --entitlements desktop/macos/Agent.entitlements "$app/Contents/Helpers/berry-bot"
codesign --force --sign "$id" ${opts[@]+"${opts[@]}"} "$app"
codesign --verify --deep --strict "$app"
# Never let the packaging smoke test use the operator's device registration.
mkdir -p "$stage/home"
run_helper() { HOME="$stage/home" BERRY_HOME="$stage/home/.berry-bot" "$app/Contents/Helpers/berry-bot" "$@"; }
[[ $(run_helper --version) == *"$version (api "* ]]
run_helper desktop-service status
artifact="berry-bot-desktop-${version}-darwin-${arch}"
if [[ ${BERRY_DESKTOP_RELEASE:-0} == 1 ]]; then
    ditto -c -k --keepParent "$app" "$stage/notarize.zip"
    xcrun notarytool submit "$stage/notarize.zip" --keychain-profile "$BERRY_NOTARY_PROFILE" --wait
    xcrun stapler staple "$app"
    spctl --assess --type execute "$app"
else
    artifact="$artifact-preview"
fi
ditto -c -k --keepParent "$app" "$out/$artifact.zip"
shasum -a 256 "$out/$artifact.zip"
