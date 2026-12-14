#!/usr/bin/env bash
#
# session-jobs-fixture.sh — run the session-job liveness conformance pair on this
# machine.
#
# `shared/src/sessionJobs.fixtures.json` is read by two hand-written
# implementations of the same predicate: TypeScript `shared/src/sessionJobs.ts`
# (via `bun test`, `shared/src/sessionJobs.fixtures.test.ts`) and Swift
# `BerryProtocol.AttachedJob` (via `SessionJobLivenessFixtureTests.swift`). This
# script is the Swift half's runnable form: `swift test` cannot run on a Mac
# whose toolchain is Command Line Tools only (no `swift-testing` module, and
# `xcodebuild` is blocked on an unaccepted Xcode licence), so the same verifier
# is compiled with `swiftc` against the real `BerryProtocol` sources and executed.
#
# It is one compilation, not a module build: the verifier drops its
# `import BerryProtocol` under `-D BERRY_SESSION_JOBS_HARNESS` (single-module
# build), so BerryProtocol is compiled as sources *inside* the harness binary.
# That is why this harness never depended on SwiftPM's artifact layout — and why
# the two module-linking harnesses beside it now build their modules the same
# way (`lib/swift-module-build.sh`) instead of hunting through `.build`. Failure
# reporting is shared with them for the same reason: the compiler's own output
# is printed under the `FAIL` line, not a bare "did not compile".
#
# CI: yes — `.github/workflows/ios.yml`, job `package-tests` (runner `xcode-27`,
# after `swift test`, as its own serial step with `timeout-minutes: 10`). It is
# wired there rather than left local because it needs nothing a runner lacks: a
# `swiftc` from the installed toolchain and the package sources in the checkout,
# no simulator, no hub, no network. The "cannot run here" note above is about a
# Mac with Command Line Tools only, not about CI — the runner has a full
# toolchain, and this harness fails the same way it does locally (exit 1, one
# line per disagreement).
#
# Exit 0 = both ports agree on every case in the file. Exit 1 = they do not (or
# the file is unreadable), with one line per disagreement.
#
# Run: bash ios/scripts/session-jobs-fixture.sh
set -uo pipefail

readonly LABEL="session-jobs-fixture"

readonly HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# shellcheck source=lib/swift-module-build.sh
source "$HERE/lib/swift-module-build.sh"

readonly PKG="$BERRY_PACKAGE_DIR"
readonly FIXTURE="$PKG/../../../shared/src/sessionJobs.fixtures.json"

if [ ! -f "$FIXTURE" ]; then
    printf 'FAIL  %s  the conformance file is missing: %s\n' "$LABEL" "$FIXTURE"
    exit 1
fi

BUILD="$(mktemp -d "${TMPDIR:-/tmp}/berry-session-jobs.XXXXXX")" || {
    printf 'FAIL  %s  cannot create a build directory under %s\n' "$LABEL" "${TMPDIR:-/tmp}"
    exit 1
}
cleanup() { rm -rf "$BUILD"; }
trap cleanup EXIT

# The real module, source by source: no stubs, so a port that only compiles is
# not mistaken for a port that agrees.
SOURCES=()
while IFS= read -r file; do
    SOURCES+=("$file")
done < <(berry_swift_sources BerryProtocol)
if [ "${#SOURCES[@]}" -eq 0 ]; then
    printf 'FAIL  %s  no BerryProtocol sources under %s\n' "$LABEL" "$(berry_target_sources_dir BerryProtocol)"
    exit 1
fi

# One compilation: BerryProtocol + the shared verifier + this harness. The
# verifier drops its `import BerryProtocol` under this flag (single-module build).
berry_swiftc "the harness" "$BUILD/harness.swiftc.log" \
    -D BERRY_SESSION_JOBS_HARNESS \
    -module-name session_jobs_fixture_harness \
    -o "$BUILD/harness" \
    "${SOURCES[@]}" \
    "$PKG/Tests/BerryProtocolTests/SessionJobLivenessFixture.swift" \
    "$HERE/session-jobs-fixture-main.swift" || exit 1

"$BUILD/harness"
