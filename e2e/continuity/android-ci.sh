#!/usr/bin/env bash
# Only on a disposable GitHub-hosted emulator; never choose a developer's default device.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted ]] || exit 2
[[ -z ${ADB_SERVER_SOCKET:-}${ANDROID_ADB_SERVER_ADDRESS:-}${ANDROID_ADB_SERVER_PORT:-}${ADB_SERVER_PORT:-} ]] || exit 2
devices=$(adb devices | awk 'NR > 1 && NF {print $1 ":" $2}')
[[ $devices =~ ^emulator-[0-9]+:device$ ]] || { echo 'Expected exactly one disposable emulator' >&2; exit 2; }
serial=${devices%:device}
[[ ${ANDROID_SERIAL:-$serial} == "$serial" ]] || exit 2
root=$(mktemp -d "${RUNNER_TEMP:?}/berry-android.XXXXXXXX")
trap 'rm -rf "$root"' EXIT
env -i PATH="$PATH" HOME="$root" TMPDIR="$root" ANDROID_HOME="${ANDROID_HOME:?}" ANDROID_SERIAL="$serial" LANG=C.UTF-8 \
    bun --no-env-file android/app/src/androidTest/kotlin/app/berry/companion/continuity-device.mjs
