#!/usr/bin/env bash
#
# session-list-job-states.sh — run the iOS session list's job-verdict harness on
# this machine.
#
# `?jobStates=true` puts the hub's own answer beside each list row
# (`attachedJobState` / `attachedJobLiveUntil`, hub v29.258+). The list must
# *age* that answer on the hub's clock and keep both keys across every rebuild
# path — a full `Session` event, a `SessionPatch`, a refresh reconcile. The web
# list lost them on every full event because `upsertSessionSummary` simply did
# not carry them (2026-12-11 audit, A); this harness pins the iOS half.
#
# `swift test` cannot run on a Mac whose toolchain is Command Line Tools only (no
# `swift-testing` module, and `xcodebuild` is blocked on an unaccepted Xcode
# licence), so the *real* `SessionListModel.swift` is compiled above the real
# `BerryClient` module with `swiftc` and driven through the store's real rebuild
# paths. Only the HTTP transport is scripted; there is no hub, no network and no
# disk snapshot.
#
# The two modules come from `lib/swift-module-build.sh`, which builds them from
# the checkout with `swiftc` — no `swift build`, and therefore no dependency on
# where SwiftPM put its artifacts. That dependency is exactly what broke: on the
# `xcode-27` CI image `.build` held no `BerryClient.swiftmodule` at all (three
# layouts, three CI-only reds), so this harness now depends on the checkout and
# a toolchain and nothing else. A cold `ios/Packages/BerryKit/.build` — or none
# at all — runs the same as a warm one.
#
# CI: yes — `.github/workflows/ios.yml`, job `package-tests` (runner `xcode-27`,
# after `swift test`, as its own serial step with `timeout-minutes: 15`). It
# stays a separate step from the fixture harness so a hang names the harness it
# hung in.
#
# Exit 0 = every assertion holds. Exit 1 = one line per disagreement (or the
# harness did not compile — the compiler's own output is printed under the
# `FAIL` line).
#
# Run: bash ios/scripts/session-list-job-states.sh
set -uo pipefail

readonly LABEL="session-list-job-states"

readonly HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly IOS="$(cd "$HERE/.." && pwd)"
readonly MODEL="$IOS/Berry/Features/Sessions/SessionListModel.swift"

# shellcheck source=lib/swift-module-build.sh
source "$HERE/lib/swift-module-build.sh"

# The store under test is the app's, not the package's: it is compiled beside
# the harness, above the two real modules, so the assertions run against the
# production rebuild paths rather than a fake `SessionListStoring` that would
# have to re-implement the very carry rules they pin.
berry_run_swift_harness "$HERE/session-list-job-states-main.swift" "$MODEL"
