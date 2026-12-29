//! `ClientStorage` for the browser: the page's synchronous `localStorage`,
//! namespaced by a prefix (one prefix per hub origin).
//!
//! Whole-state and outbox JSON live under `<prefix>.state` /
//! `<prefix>.outbox`; per-session rows under `<prefix>.session.<id>`. This is
//! the browser backend the client core persists into (the same
//! [`ClientStorage`] trait the native clients implement with SQLite).

use berry_client_core::{ClientError, ClientState, ClientStorage, OutboxEntry, SessionState};

pub(crate) struct BrowserLocalStorage {
    prefix: String,
    storage: web_sys::Storage,
}

impl BrowserLocalStorage {
    pub(crate) fn new(prefix: &str) -> Result<Self, ClientError> {
        let window = web_sys::window()
            .ok_or_else(|| ClientError::Storage("no window in this context".to_string()))?;
        let storage = window
            .local_storage()
            .map_err(|err| ClientError::Storage(format!("localStorage unavailable: {err:?}")))?
            .ok_or_else(|| ClientError::Storage("localStorage is not available".to_string()))?;
        Ok(Self {
            prefix: prefix.to_string(),
            storage,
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

    fn set(&self, key: &str, value: &str) -> Result<(), ClientError> {
        self.storage
            .set_item(key, value)
            .map_err(|err| ClientError::Storage(format!("localStorage write failed: {err:?}")))
    }

    fn remove(&self, key: &str) -> Result<(), ClientError> {
        self.storage
            .remove_item(key)
            .map_err(|err| ClientError::Storage(format!("localStorage remove failed: {err:?}")))
    }
}

impl ClientStorage for BrowserLocalStorage {
    fn load_state(&self) -> Result<Option<ClientState>, ClientError> {
        match self.get(&self.key("state"))? {
            Some(raw) => serde_json::from_str(&raw)
                .map(Some)
                .map_err(|err| ClientError::Storage(format!("stored state is unreadable: {err}"))),
            None => Ok(None),
        }
    }

    fn save_state(&self, state: &ClientState) -> Result<(), ClientError> {
        let raw = serde_json::to_string(state)
            .map_err(|err| ClientError::Storage(format!("state cannot be encoded: {err}")))?;
        self.set(&self.key("state"), &raw)
    }

    fn load_session(&self, session_id: &str) -> Result<Option<SessionState>, ClientError> {
        match self.get(&self.key(&format!("session.{session_id}")))? {
            Some(raw) => serde_json::from_str(&raw).map(Some).map_err(|err| {
                ClientError::Storage(format!("stored session is unreadable: {err}"))
            }),
            None => Ok(None),
        }
    }

    fn save_session(&self, session: &SessionState) -> Result<(), ClientError> {
        let raw = serde_json::to_string(session)
            .map_err(|err| ClientError::Storage(format!("session cannot be encoded: {err}")))?;
        self.set(&self.key(&format!("session.{}", session.session_id)), &raw)
    }

    fn delete_session(&self, session_id: &str) -> Result<(), ClientError> {
        self.remove(&self.key(&format!("session.{session_id}")))
    }

    fn load_outbox(&self) -> Vec<OutboxEntry> {
        self.get(&self.key("outbox"))
            .ok()
            .flatten()
            .and_then(|raw| serde_json::from_str::<Vec<OutboxEntry>>(&raw).ok())
            .unwrap_or_default()
    }

    fn save_outbox(&self, entries: &[OutboxEntry]) {
        if let Ok(raw) = serde_json::to_string(entries) {
            let _ = self.set(&self.key("outbox"), &raw);
        }
    }

    fn clear(&self) -> Result<(), ClientError> {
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
            self.remove(&key)?;
        }
        Ok(())
    }
}
