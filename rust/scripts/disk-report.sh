#!/usr/bin/env bash
# 小磁盘环境：Rust 构建相关占用一览。
set -euo pipefail

# NOTE: ~/.cargo-target is shared by every Rust project on this machine.
# 'cargo clean' (bare) wipes it all; 'cargo clean --workspace' still reports
# several GB because dependency artifacts live there too. Inspect with
# 'cargo clean -n' before deleting anything. This script only reports.

echo "== disk"
df -h / /System/Volumes/Data 2>/dev/null | tail -3 || df -h /
echo "== cargo target (~/.cargo-target shared by all Rust projects)"
du -sh "$HOME/.cargo-target" "$HOME/.cargo-target/debug" "$HOME/.cargo-target/wasm32-unknown-unknown" "$HOME/.cargo-target/release" 2>/dev/null || true
echo "== cargo registry"
du -sh "$HOME/.cargo/registry" 2>/dev/null || true
echo "== sccache (cap SCCACHE_CACHE_SIZE=1G)"
du -sh "$HOME/Library/Caches/Mozilla.sccache" 2>/dev/null || echo "  (empty/absent)"
echo "== docker"
docker system df 2>/dev/null | head -6 || true
