#!/usr/bin/env bash
#
# hub-clock-header.sh — run the iOS hub-clock harness on this machine.
#
# The session list read is conditional: the hub answers `304`s, and a `304` has
# no body — so the clock the rows' job verdicts are aged on rides the
# `X-Berry-Server-Time` header, on the `200` **and** the `304` (hub v29.265+).
# Before this round the hub sent it and no client read it: every verdict the list
# showed was aged from the `serverTime` of the last full body, which a polling
# client on a quiet hub may not have seen for minutes.
#
# `swift test` cannot run on a Mac whose toolchain is Command Line Tools only (no
# `swift-testing` module, and `xcodebuild` is blocked on an unaccepted Xcode
# licence), so the *real* `SessionListStore` is compiled above the real
# `BerryClient` module with `swiftc` and driven through `refresh()`. Only the HTTP
# transport is scripted; there is no hub, no network and no disk snapshot.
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
# after `swift test`, as its own serial step with `timeout-minutes: 10`).
#
# Exit 0 = every assertion holds. Exit 1 = one line per disagreement (or the
# harness did not compile — the compiler's own output is printed under the
# `FAIL` line).
#
# Run: bash ios/scripts/hub-clock-header.sh
set -uo pipefail

readonly LABEL="hub-clock-header"

readonly HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# shellcheck source=lib/swift-module-build.sh
source "$HERE/lib/swift-module-build.sh"

# One source file: this harness drives the package's own store, so the modules
# are the whole fixture (nothing is compiled in from the app target).
berry_run_swift_harness "$HERE/hub-clock-header-main.swift"
