//! Cursor chat-store probe (`Berry 2.1` `2.1-W1-05` / `RC-M9`).
//!
//! Read-only inspection of the machine's `~/.cursor` store for a Cursor
//! session, mirroring the legacy `cursorChatStoreStatus.ts` order
//! (`rust/docs/parity/fixtures/legacy-cursor-chat-store.json`):
//!
//! 1. `~/.cursor/acp-sessions/<id>/store.db` → `acp`
//! 2. `~/.cursor/chats/<md5(workspacePath)>/<id>/store.db` → `legacy`
//! 3. exactly one `~/.cursor/chats/<drawer>/<id>/store.db` → `legacy`
//! 4. `~/.cursor/acp-sessions/<id>/meta.json` → `empty`
//! 5. otherwise `{onDisk: false, store: null}`

use std::path::{Path, PathBuf};

use berry_protocol::cursor_store::{
    CursorChatStoreStatus, CursorStoreKind, is_safe_cursor_session_id, workspace_hash_from_path,
};

fn is_file(path: &Path) -> bool {
    path.is_file()
}

/// Probe the Cursor store for `cursor_session_id` as seen from `workspace_path`
/// in the runner user's `home`. Honors `CURSOR_CONFIG_DIR` (fallback
/// `~/.cursor`), the same root `agentSessions` reads. Never writes anything.
pub fn inspect(
    workspace_path: &str,
    cursor_session_id: &str,
    home: &Path,
) -> CursorChatStoreStatus {
    let cursor_root = std::env::var_os("CURSOR_CONFIG_DIR")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".cursor"));
    inspect_in(&cursor_root, workspace_path, cursor_session_id)
}

/// [`inspect`] against an explicit Cursor config root (tests and callers that
/// already resolved `CURSOR_CONFIG_DIR`).
pub fn inspect_in(
    cursor_root: &Path,
    workspace_path: &str,
    cursor_session_id: &str,
) -> CursorChatStoreStatus {
    let id = cursor_session_id.trim();
    if !is_safe_cursor_session_id(id) || workspace_path.is_empty() {
        return CursorChatStoreStatus::absent();
    }
    let cursor_root = cursor_root.to_path_buf();
    let on_disk = |store: CursorStoreKind| CursorChatStoreStatus {
        on_disk: true,
        store: Some(store),
    };

    if is_file(&cursor_root.join("acp-sessions").join(id).join("store.db")) {
        return on_disk(CursorStoreKind::Acp);
    }

    let chats_root = cursor_root.join("chats");
    let legacy = chats_root
        .join(workspace_hash_from_path(workspace_path))
        .join(id)
        .join("store.db");
    if is_file(&legacy) {
        return on_disk(CursorStoreKind::Legacy);
    }

    // A legacy store under any workspace drawer, when exactly one matches.
    if let Ok(entries) = std::fs::read_dir(&chats_root) {
        let mut matches = 0usize;
        for entry in entries.flatten() {
            if is_file(&entry.path().join(id).join("store.db")) {
                matches += 1;
                if matches > 1 {
                    break;
                }
            }
        }
        if matches == 1 {
            return on_disk(CursorStoreKind::Legacy);
        }
    }

    if is_file(&cursor_root.join("acp-sessions").join(id).join("meta.json")) {
        return on_disk(CursorStoreKind::Empty);
    }

    CursorChatStoreStatus::absent()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    struct TempHome(PathBuf);
    impl TempHome {
        fn new(tag: &str) -> Self {
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let path = std::env::temp_dir().join(format!(
                "berry-cursor-store-{tag}-{}-{}-{nanos}",
                std::process::id(),
                COUNTER.fetch_add(1, Ordering::Relaxed)
            ));
            let _ = fs::remove_dir_all(&path);
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }
        fn touch(&self, relative: &str) -> PathBuf {
            let path = self.0.join(relative);
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent).unwrap();
            }
            fs::write(&path, b"x").unwrap();
            path
        }
    }
    impl Drop for TempHome {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn status(store: CursorStoreKind) -> CursorChatStoreStatus {
        CursorChatStoreStatus {
            on_disk: true,
            store: Some(store),
        }
    }

    #[test]
    fn probe_order_matches_the_legacy_contract() {
        let home = TempHome::new("order");
        // Nothing yet.
        assert_eq!(
            inspect_in(&home.0.join(".cursor"), "/work/a", "s1"),
            CursorChatStoreStatus::absent()
        );

        // meta.json alone → empty.
        home.touch(".cursor/acp-sessions/s1/meta.json");
        assert_eq!(
            inspect_in(&home.0.join(".cursor"), "/work/a", "s1"),
            status(CursorStoreKind::Empty)
        );

        // A legacy store under the md5(workspace) drawer → legacy.
        let hashed = format!(
            ".cursor/chats/{}/s1/store.db",
            workspace_hash_from_path("/work/a")
        );
        home.touch(&hashed);
        assert_eq!(
            inspect_in(&home.0.join(".cursor"), "/work/a", "s1"),
            status(CursorStoreKind::Legacy)
        );

        // The ACP store outranks everything.
        home.touch(".cursor/acp-sessions/s1/store.db");
        assert_eq!(
            inspect_in(&home.0.join(".cursor"), "/work/a", "s1"),
            status(CursorStoreKind::Acp)
        );
    }

    #[test]
    fn a_unique_legacy_store_under_another_drawer_is_found_but_two_are_not() {
        let home = TempHome::new("unique");
        home.touch(".cursor/chats/drawer-a/s2/store.db");
        assert_eq!(
            inspect_in(&home.0.join(".cursor"), "/work/other", "s2"),
            status(CursorStoreKind::Legacy)
        );
        home.touch(".cursor/chats/drawer-b/s2/store.db");
        assert_eq!(
            inspect_in(&home.0.join(".cursor"), "/work/other", "s2"),
            CursorChatStoreStatus::absent()
        );
    }

    #[test]
    fn unsafe_ids_and_empty_workspaces_never_touch_the_disk() {
        let home = TempHome::new("unsafe");
        home.touch(".cursor/acp-sessions/ok/meta.json");
        assert_eq!(
            inspect_in(&home.0.join(".cursor"), "/work/a", "../x"),
            CursorChatStoreStatus::absent()
        );
        assert_eq!(
            inspect_in(&home.0.join(".cursor"), "/work/a", "."),
            CursorChatStoreStatus::absent()
        );
        assert_eq!(
            inspect_in(&home.0.join(".cursor"), "", "ok"),
            CursorChatStoreStatus::absent()
        );
    }
}
