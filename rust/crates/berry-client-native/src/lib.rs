//! Berry 2.2 `2.2-W1-07` client **native layer**: platform features that must
//! never enter the Wasm artifact.
//!
//! | Module | Responsibility |
//! |---|---|
//! | [`sqlite_storage`] | `SqliteStorage` (bundled SQLite via `rusqlite`) |
//! | [`push`] | `PushDecoder` (`berry-push-v1` E2E envelope decryption) |
//! | [`terminal`] | `TerminalClient` (PTY `/ws/v1/terminal` channel) |
//!
//! The shared state machine, transport and all six Presenters live in
//! `berry-client-kernel` (Wasm + UniFFI). This crate depends on the kernel,
//! never the other way around; `berry-client-wasm` depends on the kernel only.

pub mod push;
pub mod sqlite_storage;
pub mod terminal;

pub use push::{DecodedPush, PushDecodeError, PushDecoder, PushPayload, push_decode_json};
pub use sqlite_storage::SqliteStorage;
pub use terminal::{TERMINAL_RESET_SCREEN, TerminalClient, TerminalConfig, TerminalEvent};
