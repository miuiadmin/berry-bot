//! Bounded local deduplication table for executed prompts (`clientMessageId`).
//!
//! Zero C dependencies (no SQLite): persists the last [`MAX_ENTRIES`] executed
//! `(session_id, client_message_id)` pairs atomically as a small JSON file
//! beside the runner spool so a reconnect after a lost receipt or a legacy hub
//! without `spool_drained` can never execute the exact same prompt twice
//! (Berry 2.0 Wave 3 / Constitution G3).

use std::collections::VecDeque;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

const MAX_ENTRIES: usize = 256;

#[derive(Debug, Default, Serialize, Deserialize)]
struct PersistedDedup {
    entries: Vec<String>,
}

/// Bounded FIFO set of recently executed `(session_id, client_message_id)` keys.
#[derive(Debug)]
pub struct PromptDedup {
    path: Option<PathBuf>,
    order: VecDeque<String>,
}

impl PromptDedup {
    pub fn in_memory() -> Self {
        Self {
            path: None,
            order: VecDeque::new(),
        }
    }

    /// Load an existing dedup file if present; corrupt/missing files start
    /// empty (never block runner startup).
    pub fn load(path: impl AsRef<Path>) -> Self {
        let path = path.as_ref().to_path_buf();
        let mut order = VecDeque::new();
        if let Ok(raw) = std::fs::read_to_string(&path)
            && let Ok(parsed) = serde_json::from_str::<PersistedDedup>(&raw)
        {
            for item in parsed.entries.into_iter().take(MAX_ENTRIES) {
                order.push_back(item);
            }
        }
        Self {
            path: Some(path),
            order,
        }
    }

    fn key(session_id: &str, client_message_id: &str) -> String {
        format!("{session_id}:{client_message_id}")
    }

    /// Returns `true` if `(session_id, client_message_id)` was already
    /// accepted/executed by this runner.
    pub fn contains(&self, session_id: &str, client_message_id: &str) -> bool {
        let k = Self::key(session_id, client_message_id);
        self.order.iter().any(|existing| existing == &k)
    }

    /// Record `(session_id, client_message_id)` as executed. Returns `false`
    /// if it was already recorded (duplicate).
    pub fn record(&mut self, session_id: &str, client_message_id: &str) -> bool {
        let k = Self::key(session_id, client_message_id);
        if self.order.iter().any(|existing| existing == &k) {
            return false;
        }
        if self.order.len() >= MAX_ENTRIES {
            self.order.pop_front();
        }
        self.order.push_back(k);
        self.flush();
        true
    }

    fn flush(&self) {
        let Some(path) = &self.path else { return };
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let payload = PersistedDedup {
            entries: self.order.iter().cloned().collect(),
        };
        if let Ok(bytes) = serde_json::to_vec(&payload) {
            let tmp = path.with_extension("tmp");
            if std::fs::write(&tmp, bytes).is_ok() {
                let _ = std::fs::rename(&tmp, path);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dedup_rejects_duplicate_and_persists_across_restart() {
        let dir = std::env::temp_dir().join(format!("berry-dedup-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let file = dir.join("executed-prompts.json");

        {
            let mut d = PromptDedup::load(&file);
            assert!(d.record("s1", "cm-1"));
            assert!(!d.record("s1", "cm-1"), "duplicate must be rejected");
            assert!(d.record("s2", "cm-1"), "different session is distinct");
        }

        let reloaded = PromptDedup::load(&file);
        assert!(reloaded.contains("s1", "cm-1"));
        assert!(reloaded.contains("s2", "cm-1"));
        assert!(!reloaded.contains("s1", "cm-2"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn dedup_evicts_oldest_beyond_cap() {
        let mut d = PromptDedup::in_memory();
        for i in 0..(MAX_ENTRIES + 5) {
            assert!(d.record("s1", &format!("cm-{i}")));
        }
        assert!(!d.contains("s1", "cm-0"), "oldest entries evicted");
        assert!(d.contains("s1", &format!("cm-{}", MAX_ENTRIES + 4)));
    }
}
