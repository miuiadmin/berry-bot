#!/usr/bin/env bash
#
# swift-module-build.sh — build the BerryKit modules the script harnesses run
# against, with `swiftc` alone.
#
# Sourced (never executed) by `session-list-job-states.sh`, `hub-clock-header.sh`
# and `session-jobs-fixture.sh`. Callers set `LABEL` to their own name first;
# every message is prefixed with it so a red log names the harness.
#
# Why not `swift build`: the two module-linking harnesses used to run
# `swift build --build-path .build/harness` and then hunt for a
# `BerryClient.swiftmodule` and `<Target>.build/*.o` under `.build`. On the
# `xcode-27` CI image that hunt comes back empty — the build puts its artifacts
# somewhere else (`.build/debug/Modules` locally, `.build/out/Products/Debug`
# under Xcode, and neither layout is guaranteed) — which is three CI-only reds
# from one wrong assumption, each printing `[built: ]` and nothing else. The
# fixture harness beside them, which never asks SwiftPM for anything, has always
# been green there.
#
# So the harnesses build the two modules themselves, in the order the manifest
# declares them, with the same one-shot `swiftc` the fixture harness uses:
#
#   BerryProtocol  (Foundation only)  -> BerryProtocol.swiftmodule + libBerryProtocol.dylib
#   BerryClient    (imports the above)-> BerryClient.swiftmodule   + libBerryClient.dylib
#
# and link the harness executable against those two dylibs. Nothing here reads
# or writes `.build`, nothing needs a manifest, a package resolution or a
# network, and nothing has to be built first: a cold checkout runs exactly like
# a warm one. That is the property the CI red was about — the harnesses now
# depend on the checkout and a toolchain, and on nothing else.
#
# Every compilation goes through `berry_swiftc`, which on failure prints the
# `swiftc` flags it ran (plus how many source files) and then the compiler's own
# output verbatim, so the log says which file and which line — not "compile
# failed".

# The checkout this file lives in: .../ios/scripts/lib/swift-module-build.sh
readonly BERRY_SCRIPTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
readonly BERRY_IOS_DIR="$(cd "$BERRY_SCRIPTS_DIR/.." && pwd)"
readonly BERRY_PACKAGE_DIR="$BERRY_IOS_DIR/Packages/BerryKit"

# berry_target_sources_dir <Target> — the target's source root.
berry_target_sources_dir() {
    printf '%s' "$BERRY_PACKAGE_DIR/Sources/$1"
}

# berry_swift_sources <Target> — the target's Swift sources, one per line, sorted.
# An explicit file list is what `swiftc` takes (it has no `--package-path`), and
# sorting keeps the diagnostics — and therefore a red log — stable run to run.
berry_swift_sources() {
    find "$(berry_target_sources_dir "$1")" -name '*.swift' -print 2>/dev/null | LC_ALL=C sort
}

# berry_swiftc <what> <log> [swiftc arguments...] — run one compilation, and on
# failure report *what* ran and *what the compiler said* (never a bare "did not
# compile": that is what made the artifact-lookup break look like a build
# failure of the harness itself).
berry_swiftc() {
    local what="$1" log="$2"
    shift 2
    local flags=() arg sources=0 status
    for arg in "$@"; do
        case "$arg" in
            *.swift) sources=$((sources + 1)) ;;
            *) flags+=("$arg") ;;
        esac
    done
    if ! command -v swiftc >/dev/null 2>&1; then
        printf 'FAIL  %s  %s: no swiftc on PATH (PATH=%s)\n' "$LABEL" "$what" "${PATH:-}"
        return 1
    fi
    swiftc "$@" >"$log" 2>&1
    status=$?
    if [ "$status" -eq 0 ]; then
        return 0
    fi
    printf 'FAIL  %s  %s did not compile (exit %d)\n' "$LABEL" "$what" "$status"
    printf '       $ swiftc %s <%d source file(s)>\n' "${flags[*]}" "$sources"
    printf '       --- compiler output ---\n'
    cat "$log"
    printf '       --- end compiler output ---\n'
    return "$status"
}

# berry_build_swift_module <Target> <outdir> [extra swiftc flags...] — one
# module: a `.swiftmodule` (what `-I` reads) and a dylib (what `-l` links)
# side by side in <outdir>. `-swift-version 6` is the language mode
# `swift-tools-version: 6.0` gives the package under SwiftPM; the harnesses are
# kept on the same mode so a harness does not pass where the package would not.
berry_build_swift_module() {
    local target="$1" outdir="$2"
    shift 2
    local sources=() file
    while IFS= read -r file; do
        sources+=("$file")
    done < <(berry_swift_sources "$target")
    if [ "${#sources[@]}" -eq 0 ]; then
        printf 'FAIL  %s  no %s sources under %s\n' \
            "$LABEL" "$target" "$(berry_target_sources_dir "$target")"
        return 1
    fi
    berry_swiftc "$target module" "$outdir/$target.swiftc.log" \
        -swift-version 6 \
        -emit-module \
        -emit-library \
        -module-name "$target" \
        -emit-module-path "$outdir/$target.swiftmodule" \
        -o "$outdir/lib$target.dylib" \
        "$@" "${sources[@]}"
}

# berry_run_swift_harness <main.swift> [more swift sources...] — build both
# modules in a scratch directory, compile the harness against them (the main
# file and any real sources it needs from outside the package, e.g. the app's
# `SessionListModel.swift`), run it, and exit with its status. The scratch
# directory is removed on the way out, pass or fail; nothing is written into the
# checkout.
#
# `-parse-as-library`: the harness module is a `@main` type, not a script, so
# top-level code is not what its entry point is. `-Xlinker -rpath` is belt and
# braces — the dylibs' install names are absolute here — so the binary also
# runs if a toolchain ever emits `@rpath/` install names instead.
berry_run_swift_harness() {
    local main="$1"
    shift
    local file sources=()
    for file in "$main" "$@"; do
        if [ ! -f "$file" ]; then
            printf 'FAIL  %s  a harness source is missing: %s\n' "$LABEL" "$file"
            return 1
        fi
        sources+=("$file")
    done

    BUILD="$(mktemp -d "${TMPDIR:-/tmp}/berry-$LABEL.XXXXXX")" || {
        printf 'FAIL  %s  cannot create a build directory under %s\n' "$LABEL" "${TMPDIR:-/tmp}"
        return 1
    }
    trap 'rm -rf "$BUILD"' EXIT

    berry_build_swift_module BerryProtocol "$BUILD" || return 1
    berry_build_swift_module BerryClient "$BUILD" \
        -I "$BUILD" -L "$BUILD" -lBerryProtocol || return 1
    berry_swiftc "the harness" "$BUILD/harness.swiftc.log" \
        -parse-as-library \
        -I "$BUILD" \
        -L "$BUILD" \
        -lBerryProtocol \
        -lBerryClient \
        -Xlinker -rpath -Xlinker "$BUILD" \
        -o "$BUILD/harness" \
        "${sources[@]}" || return 1

    "$BUILD/harness"
}
