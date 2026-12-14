#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
scratch=$(mktemp -d "${TMPDIR:-/tmp}/berry-swift-compat.XXXXXX")
trap 'rm -rf "$scratch"' EXIT
swift build --package-path "$root/Packages/BerryKit" --scratch-path "$scratch" --target BerryProtocol --jobs 3
swiftc -I "$scratch/debug/Modules" "$root/scripts/check-unified-compat.swift" "$scratch"/debug/BerryProtocol.build/*.o -o "$scratch/compat"
"$scratch/compat"
