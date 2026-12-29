//! Storage abstraction for persisting client state across app restarts.
//!
//! `ClientStorage` is intentionally **sync** and small: the binding crates
//! (`berry-client-uniffi` for SQLite, `berry-client-wasm` for IndexedDB) adapt
//! their backend to this trait. This crate ships [`MemoryStorage`] for tests
//! and in-memory clients; real SQLite / IndexedDB implementations are left to
//! the binding phase (see crate docs / M2 plan).

use std::sync::Mutex;

use crate::client::OutboxEntry;
use crate::error::ClientError;
use crate::state::{ClientState, SessionState};

/// Persistence boundary for `ClientState` and the failed-prompt outbox.
///
/// `load_state` / `save_state` persist the whole client state; the
/// per-session methods exist so backends with row-level storage (SQLite,
/// IndexedDB object stores) can avoid rewriting everything when one session
/// changes. `load_outbox` / `save_outbox` persist the failed-prompt outbox;
/// both have default implementations (empty / no-op) so simple backends and
/// existing binding storages keep working unchanged. The outbox methods are
/// best-effort: failures are logged by the backend, never propagated, and
/// never affect the client's in-memory outbox. Implementations must be cheap
/// enough to call from an async context (SQLite: bundled/local; IndexedDB:
/// wrapping is the binding's job).
pub trait ClientStorage: crate::runtime::MaybeSendSync {
    /// Load the persisted whole-client state, if any.
    fn load_state(&self) -> Result<Option<ClientState>, ClientError>;

    /// Persist the whole client state.
    fn save_state(&self, state: &ClientState) -> Result<(), ClientError>;

    /// Load one session's state, if persisted.
    fn load_session(&self, session_id: &str) -> Result<Option<SessionState>, ClientError>;

    /// Persist one session's state.
    fn save_session(&self, session: &SessionState) -> Result<(), ClientError>;

    /// Delete one session's persisted state.
    fn delete_session(&self, session_id: &str) -> Result<(), ClientError>;

    /// Load persisted outbox entries (oldest first). Default implementation
    /// returns an empty list so existing backends keep compiling/working.
    ///
    /// Best-effort: backends that hit a read error log it and return an empty
    /// list instead of failing client construction.
    fn load_outbox(&self) -> Vec<OutboxEntry> {
        Vec::new()
    }

    /// Replace the persisted outbox with `entries`. Default implementation is
    /// a no-op.
    ///
    /// Best-effort: failures are logged by the backend (never propagated) so
    /// they cannot affect the client's in-memory outbox operations.
    fn save_outbox(&self, entries: &[OutboxEntry]) {
        let _ = entries;
    }

    /// Drop all persisted state. Default implementation is a no-op.
    fn clear(&self) -> Result<(), ClientError> {
        Ok(())
    }
}

/// In-memory [`ClientStorage`] keyed by a single `Option<ClientState>` plus a
/// separate in-memory outbox list.
/// Used by unit tests and by clients that do not need disk persistence.
#[derive(Debug, Default)]
pub struct MemoryStorage {
    state: Mutex<Option<ClientState>>,
    outbox: Mutex<Vec<OutboxEntry>>,
}

impl MemoryStorage {
    pub fn new() -> Self {
        Self::default()
    }

    /// Clone of the currently stored state (test / diagnostics helper).
    pub fn peek(&self) -> Option<ClientState> {
        self.lock().clone()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Option<ClientState>> {
        self.state
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
    }

    fn lock_outbox(&self) -> std::sync::MutexGuard<'_, Vec<OutboxEntry>> {
        self.outbox
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
    }

    fn with_state_mut<R>(&self, f: impl FnOnce(&mut ClientState) -> R) -> R {
        let mut guard = self.lock();
        let state = guard.get_or_insert_with(ClientState::default);
        f(state)
    }
}

impl ClientStorage for MemoryStorage {
    fn load_state(&self) -> Result<Option<ClientState>, ClientError> {
        Ok(self.lock().clone())
    }

    fn save_state(&self, state: &ClientState) -> Result<(), ClientError> {
        *self.lock() = Some(state.clone());
        Ok(())
    }

    fn load_session(&self, session_id: &str) -> Result<Option<SessionState>, ClientError> {
        let guard = self.lock();
        Ok(guard
            .as_ref()
            .and_then(|state| state.sessions.get(session_id).cloned()))
    }

    fn save_session(&self, session: &SessionState) -> Result<(), ClientError> {
        self.with_state_mut(|state| {
            state
                .sessions
                .insert(session.session_id.clone(), session.clone());
        });
        Ok(())
    }

    fn delete_session(&self, session_id: &str) -> Result<(), ClientError> {
        if let Some(state) = self.lock().as_mut() {
            state.sessions.remove(session_id);
        }
        Ok(())
    }

    fn load_outbox(&self) -> Vec<OutboxEntry> {
        self.lock_outbox().clone()
    }

    fn save_outbox(&self, entries: &[OutboxEntry]) {
        *self.lock_outbox() = entries.to_vec();
    }

    fn clear(&self) -> Result<(), ClientError> {
        *self.lock() = None;
        self.lock_outbox().clear();
        Ok(())
    }
}
