//! `ClientStorage` for the browser: the page's `localStorage`, namespaced by
//! a prefix (one prefix per hub sandbox).
//!
//! Whole-state and outbox JSON live under `<prefix>.state` /
//! `<prefix>.outbox`; per-session rows under `<prefix>.session.<id>`. This is
//! the browser backend the client core persists into (the same
//! [`ClientStorage`] trait the native clients implement with SQLite).
//!
//! Writes are coalesced: a live session is persisted after every event, and
//! serialising + writing the whole session synchronously on each token delta
//! blocked the main thread and made streaming janky. `save_*` only queues the
//! latest value; one timer flush writes the pending rows shortly after (and a
//! `pagehide` / `beforeunload` handler flushes them when the page goes away).
//! Reads flush first so they always see the latest queued value.

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::rc::Rc;

use berry_client_core::{ClientError, ClientState, ClientStorage, OutboxEntry, SessionState};
use wasm_bindgen::prelude::*;

/// Coalescing window for localStorage writes.
const FLUSH_DELAY_MS: i32 = 750;
/// A single session larger than this is not persisted (keeps the browser's
/// ~5 MB localStorage quota from being exhausted by one long conversation).
const MAX_SESSION_BYTES: usize = 2_000_000;

enum PendingWrite {
    State(ClientState),
    Session(SessionState),
    Outbox(Vec<OutboxEntry>),
    Delete,
}

pub(crate) struct BrowserLocalStorage {
    prefix: String,
    storage: web_sys::Storage,
    pending: Rc<RefCell<HashMap<String, PendingWrite>>>,
    scheduled: Rc<Cell<bool>>,
    /// Keep the unload handlers alive for as long as the storage does.
    _unload: Vec<Closure<dyn FnMut()>>,
}

fn flush_pending(pending: &RefCell<HashMap<String, PendingWrite>>, storage: &web_sys::Storage) {
    let items: Vec<(String, PendingWrite)> = pending.borrow_mut().drain().collect();
    for (key, write) in items {
        match write {
            PendingWrite::Delete => {
                let _ = storage.remove_item(&key);
            }
            PendingWrite::State(state) => {
                if let Ok(raw) = serde_json::to_string(&state) {
                    let _ = storage.set_item(&key, &raw);
                }
            }
            PendingWrite::Session(session) => {
                if let Ok(raw) = serde_json::to_string(&session) {
                    if raw.len() > MAX_SESSION_BYTES {
                        let _ = storage.remove_item(&key);
                    } else {
                        let _ = storage.set_item(&key, &raw);
                    }
                }
            }
            PendingWrite::Outbox(entries) => {
                if let Ok(raw) = serde_json::to_string(&entries) {
                    let _ = storage.set_item(&key, &raw);
                }
            }
        }
    }
}

impl BrowserLocalStorage {
    pub(crate) fn new(prefix: &str) -> Result<Self, ClientError> {
        let window = web_sys::window()
            .ok_or_else(|| ClientError::Storage("no window in this context".to_string()))?;
        let storage = window
            .local_storage()
            .map_err(|err| ClientError::Storage(format!("localStorage unavailable: {err:?}")))?
            .ok_or_else(|| ClientError::Storage("localStorage is not available".to_string()))?;
        // D9 (Berry 2.0 Wave 5): purge any stale write-only `session.*` shadow
        // entries left by older builds while preserving the persisted `outbox`.
        let stale_prefix = format!("{prefix}.session.");
        let mut stale_keys = Vec::new();
        let length = storage.length().unwrap_or(0);
        for index in 0..length {
            if let Ok(Some(key)) = storage.key(index)
                && key.starts_with(&stale_prefix)
            {
                stale_keys.push(key);
            }
        }
        for key in stale_keys {
            let _ = storage.remove_item(&key);
        }
        let pending = Rc::new(RefCell::new(HashMap::new()));
        let scheduled = Rc::new(Cell::new(false));
        let mut unload = Vec::new();
        for event in ["pagehide", "beforeunload"] {
            let pending = pending.clone();
            let storage = storage.clone();
            let handler = Closure::<dyn FnMut()>::new(move || {
                flush_pending(&pending, &storage);
            });
            let _ =
                window.add_event_listener_with_callback(event, handler.as_ref().unchecked_ref());
            unload.push(handler);
        }
        Ok(Self {
            prefix: prefix.to_string(),
            storage,
            pending,
            scheduled,
            _unload: unload,
        })
    }

    fn key(&self, suffix: &str) -> String {
        format!("{}.{}", self.prefix, suffix)
    }

    fn get(&self, key: &str) -> Result<Option<String>, ClientError> {
        self.storage
            .get_item(key)
            .map_err(|err| ClientError::Storage(format!("localStorage read failed: {err:?}")))
    }

    /// Flush any queued writes now (reads go through this first).
    fn flush_now(&self) {
        self.scheduled.set(false);
        flush_pending(&self.pending, &self.storage);
    }

    fn queue(&self, suffix: &str, write: PendingWrite) {
        let key = self.key(suffix);
        self.pending.borrow_mut().insert(key, write);
        self.schedule_flush();
    }

    fn schedule_flush(&self) {
        if self.scheduled.replace(true) {
            return;
        }
        let Some(window) = web_sys::window() else {
            self.scheduled.set(false);
            self.flush_now();
            return;
        };
        let pending = self.pending.clone();
        let storage = self.storage.clone();
        let scheduled = self.scheduled.clone();
        let callback = Closure::once_into_js(move || {
            scheduled.set(false);
            flush_pending(&pending, &storage);
        });
        let _ = window.set_timeout_with_callback_and_timeout_and_arguments_0(
            callback.unchecked_ref(),
            FLUSH_DELAY_MS,
        );
    }
}

impl ClientStorage for BrowserLocalStorage {
    fn load_state(&self) -> Result<Option<ClientState>, ClientError> {
        self.flush_now();
        match self.get(&self.key("state"))? {
            Some(raw) => serde_json::from_str(&raw)
                .map(Some)
                .map_err(|err| ClientError::Storage(format!("stored state is unreadable: {err}"))),
            None => Ok(None),
        }
    }

    fn save_state(&self, state: &ClientState) -> Result<(), ClientError> {
        self.queue("state", PendingWrite::State(state.clone()));
        Ok(())
    }

    fn load_session(&self, _session_id: &str) -> Result<Option<SessionState>, ClientError> {
        // D9: browser localStorage only persists the offline outbox; session
        // state is hydrated from Hub `/snapshot` and `/timeline`.
        Ok(None)
    }

    fn save_session(&self, _session: &SessionState) -> Result<(), ClientError> {
        // D9: no write-only full-session JSON serialization into localStorage.
        Ok(())
    }

    fn delete_session(&self, session_id: &str) -> Result<(), ClientError> {
        self.queue(&format!("session.{session_id}"), PendingWrite::Delete);
        Ok(())
    }

    fn load_outbox(&self) -> Vec<OutboxEntry> {
        self.flush_now();
        self.get(&self.key("outbox"))
            .ok()
            .flatten()
            .and_then(|raw| serde_json::from_str::<Vec<OutboxEntry>>(&raw).ok())
            .unwrap_or_default()
    }

    fn save_outbox(&self, entries: &[OutboxEntry]) {
        self.queue("outbox", PendingWrite::Outbox(entries.to_vec()));
    }

    fn clear(&self) -> Result<(), ClientError> {
        self.pending.borrow_mut().clear();
        self.scheduled.set(false);
        let prefix = format!("{}.", self.prefix);
        let mut keys = Vec::new();
        let length = self.storage.length().unwrap_or(0);
        for index in 0..length {
            if let Ok(Some(key)) = self.storage.key(index)
                && key.starts_with(&prefix)
            {
                keys.push(key);
            }
        }
        for key in keys {
            let _ = self.storage.remove_item(&key);
        }
        Ok(())
    }
}
