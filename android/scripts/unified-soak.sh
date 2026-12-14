#!/usr/bin/env bash
# Dedicated disposable emulator. The existing AVD is always opened read-only.
set -euo pipefail
cd "$(dirname "$0")/.."
# Bash reads scripts incrementally. A checkout/edit during a multi-hour run
# must not change the tail of the launcher or the version of its verifier.
run_soak() {
: "${ANDROID_HOME:?Set ANDROID_HOME to the Android SDK}"
export PATH="$ANDROID_HOME/platform-tools:$PATH"
port=${BERRY_SOAK_PORT:-5586}
bridge=${BERRY_SOAK_ADB_PORT:-15517}
[[ $port =~ ^[0-9]{4}$ && $bridge =~ ^[0-9]{5}$ ]] && ((port >= 5554 && port < 5682 && port % 2 == 0 && bridge < 65536)) || exit 2
avd=${BERRY_SOAK_AVD:-bars-test}
"$ANDROID_HOME/emulator/emulator" -list-avds | grep -Fxq "$avd" || { echo 'Test AVD not found'; exit 2; }
for p in "$port" "$((port+1))" "$bridge"; do
    if nc -z 127.0.0.1 "$p"; then echo "Port $p in use; refusing to touch an existing device"; exit 2; fi
done
reports="$PWD/build/reports/unified-soak"
mkdir -p "$reports"
out=$(mktemp -d "$reports/run.XXXXXX")
export BERRY_DEVICE_REPORT="$out/samples.jsonl"
export BERRY_DEVICE_INTERVAL_MS=${BERRY_DEVICE_INTERVAL_MS:-6000}
export BERRY_DEVICE_ROUNDS=${BERRY_DEVICE_ROUNDS:-600}
export BERRY_DEVICE_CYCLE_EVERY=${BERRY_DEVICE_CYCLE_EVERY:-100}
export BERRY_DEVICE_BACKGROUND_MS=${BERRY_DEVICE_BACKGROUND_MS:-50000}
export BERRY_DEVICE_EMULATOR_HANDOFF=1
export ANDROID_SERIAL="127.0.0.1:$((port+1))" ADB_SERVER_SOCKET="tcp:localhost:$bridge"
echo "Report: $out"
echo starting > "$out/status"
cp scripts/soak-report.mjs "$out/verifier.mjs"
trap 'echo "failed $?" > "$out/status"' EXIT
bun -e '
import { createHash } from "node:crypto"
const env = process.env
const sha = async path => createHash("sha256").update(await Bun.file(path).bytes()).digest("hex")
const config = { rounds: +env.BERRY_DEVICE_ROUNDS, interval: +env.BERRY_DEVICE_INTERVAL_MS,
    cycleEvery: +env.BERRY_DEVICE_CYCLE_EVERY, dwell: +env.BERRY_DEVICE_BACKGROUND_MS, processDeath: env.BERRY_DEVICE_PROCESS_DEATH === "1",
    offlineRestart: env.BERRY_DEVICE_OFFLINE_RESTART === "1" }
if (![config.rounds, config.interval, config.cycleEvery, config.dwell].every(Number.isSafeInteger) || config.cycleEvery <= 0) throw Error("Invalid soak parameters")
config.apkSha256 = await sha("app/build/outputs/apk/debug/app-debug.apk")
config.testApkSha256 = await sha("app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk")
config.staleMs = 180000 + 10*config.interval + Math.ceil(10/config.cycleEvery)*(config.dwell+70000)
console.log(JSON.stringify(config))' > "$out/config.json"
process=''
cleanup() {
    rc=$?
    trap - EXIT
    if [[ -n $process ]]; then
        if kill -0 "$process" 2>/dev/null; then kill -TERM "$process" || true; fi
        wait "$process" || true
    fi
    adb kill-server >/dev/null 2>&1 || true
    if ((rc == 0)); then
        echo passed > "$out/status"
        bun "$out/verifier.mjs" "$out" > "$out/summary.json" 2>&1 || rc=1
    fi
    if ((rc != 0)); then echo "failed $rc" > "$out/status"; fi
    exit "$rc"
}
adb start-server
trap cleanup EXIT
trap 'exit 130' INT TERM
"$ANDROID_HOME/emulator/emulator" -avd "$avd" -read-only -no-window -no-audio -no-snapshot -no-boot-anim -gpu swiftshader_indirect -port "$port" > "$out/emulator.log" 2>&1 &
process=$!
ready() {
    for ((i=0; i<100; i++)); do
        kill -0 "$process" || return 1
        adb connect "$ANDROID_SERIAL" >/dev/null 2>&1 || true
        if [[ $(adb shell getprop sys.boot_completed 2>/dev/null | tr -d '\r') == 1 ]]; then return 0; fi
        sleep 1
    done
    return 1
}
ready
[[ $(adb shell getprop ro.kernel.qemu | tr -d '\r') == 1 ]]
adb shell svc wifi enable
adb shell cmd wifi connect-network AndroidWifi open
for ((i=0; i<30; i++)); do
    if adb shell cmd wifi status | grep -F 'Wifi is connected to "AndroidWifi"' >/dev/null; then break; fi
    sleep 1
done
echo running > "$out/status"
bun scripts/unified-device.mjs > "$out/instrumentation.log" 2>&1 || { tail -25 "$out/instrumentation.log"; exit 1; }
tail -2 "$out/samples.jsonl"
}
run_soak
