//! Berry 2.2 `2.2-W1-07`: the six cross-platform Presenters and the
//! strongly-typed incremental [`timeline::TimelinePatch`].
//!
//! Every Presenter is a pure Rust view-model layer over the shared client
//! state (`SessionView` / protocol records): no I/O, no FFI types, only
//! `serde`-able data. Web (Wasm), Android/iOS (UniFFI) and CLI render the
//! same `RenderItem[]` / view-model contract instead of re-deriving business
//! state in TypeScript, Kotlin or Swift.
//!
//! | Presenter | Module | Responsibility |
//! |---|---|---|
//! | `TimelineRenderModel` | [`timeline`] | `RenderItem[]`, tool-group folding, thinking merge, subagent/workflow nesting, stable `rowKey`/`rowHash`, window dedup, incremental [`timeline::TimelinePatch`] |
//! | `SidebarViewModel` | [`sidebar`] | pin/archive/grouping, unread/attention priority, search highlight |
//! | `ComposerCapabilityModel` | [`composer`] | agent/model/effort/mode linkage + context-window budget (code + params) |
//! | `InteractionPresenter` | [`interaction`] | permission/question/plan card summaries, ACP `optionId` matching, allow-always derivation |
//! | `DraftsOutboxPresenter` | [`drafts`] | drafts, queued-prompt reconciliation, attachments, backoff retry, plus `TurnView`/`PromptWaitView` (`machineCapacity`) |
//! | `PushDecoder`（native） | `berry-client-native::push` | `berry-push-v1` E2E envelope；内核仅保留 [`push`] DeepLink 路由 |
//!
//! Protocol red lines kept out of Rust: scrolling/IME, heavy renderers,
//! OS services, i18n dictionaries (Rust emits `code + params` only) and
//! visual components.

pub mod api;
pub mod composer;
pub mod drafts;
pub mod interaction;
pub mod push;
pub mod sidebar;
pub mod timeline;

pub use composer::*;
pub use drafts::*;
pub use interaction::*;
pub use push::*;
pub use sidebar::*;
pub use timeline::*;

use serde::Serialize;

/// Contract version of the presenter payloads shared by Web/Android/iOS.
pub const PRESENTER_CONTRACT_VERSION: u32 = 1;

/// Serde helper: skip `false` booleans on the wire.
pub(crate) fn is_false(value: &bool) -> bool {
    !*value
}

/// Serde helper: skip empty vectors on the wire.
pub(crate) fn is_empty_vec<T>(value: &[T]) -> bool {
    value.is_empty()
}

/// Deterministic 64-bit FNV-1a hash (stable across processes/targets, unlike
/// `std::collections::hash_map::DefaultHasher`).
pub(crate) fn fnv1a64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

/// Stable hash of any serializable presenter payload (`16` hex chars).
pub fn stable_hash<T: Serialize>(value: &T) -> String {
    let text = serde_json::to_string(value).unwrap_or_default();
    format!("{:016x}", fnv1a64(text.as_bytes()))
}

/// Serialize a presenter payload as compact JSON.
pub fn to_json_string<T: Serialize>(value: &T) -> Result<String, String> {
    serde_json::to_string(value).map_err(|err| err.to_string())
}
