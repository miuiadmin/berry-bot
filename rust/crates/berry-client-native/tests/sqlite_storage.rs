//! SqliteStorage tests (native only): round-trip, row-level session ops,
//! clear, and persistence across re-open.

#![cfg(not(target_arch = "wasm32"))]

use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use berry_client_kernel::{ClientState, ClientStorage, apply_event};
use berry_client_native::SqliteStorage;
use berry_protocol::BerryEvent;
use serde_json::json;

fn sample_event(session: &str, event_id: &str, seq: i64, delta: &str, offset: u64) -> BerryEvent {
    serde_json::from_value(json!({
        "schemaVersion": 1,
        "eventId": event_id,
        "sessionId": session,
        "epoch": 1,
        "seq": seq,
        "timestamp": 2_000 + seq,
        "source": {"kind": "agent", "agent": "claude"},
        "channel": "transcript",
        "payload": {
            "type": "message.delta",
            "stream": {"streamId": "s1", "kind": "text"},
            "offset": offset,
            "delta": delta
        }
    }))
    .unwrap()
}

fn temp_db_path(label: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let mut path = std::env::temp_dir();
    path.push(format!(
        "berry_client_sqlite_{label}_{}_{nanos}.sqlite3",
        std::process::id()
    ));
    path
}

fn cleanup(path: &PathBuf) {
    let _ = std::fs::remove_file(path);
    for suffix in ["-wal", "-shm"] {
        let mut sidecar = path.clone().into_os_string();
        sidecar.push(suffix);
        let _ = std::fs::remove_file(PathBuf::from(sidecar));
    }
}

fn populated_state() -> ClientState {
    let mut state = ClientState::default();
    apply_event(
        &mut state,
        &sample_event("sess_sql", "evt_1", 1, "hello", 0),
    );
    apply_event(
        &mut state,
        &sample_event("sess_sql", "evt_2", 2, " world", 5),
    );
    apply_event(&mut state, &sample_event("sess_other", "evt_o1", 1, "x", 0));
    state
}

#[test]
fn in_memory_round_trip_and_session_ops() {
    let storage = SqliteStorage::open_in_memory().expect("open in-memory");
    assert!(storage.load_state().unwrap().is_none());
    assert!(storage.load_session("sess_sql").unwrap().is_none());

    let state = populated_state();
    storage.save_state(&state).unwrap();
    let loaded = storage.load_state().unwrap().expect("state saved");
    // Compare via the sorted read-only snapshot (raw ClientState holds
    // HashSets whose serialization order is not stable across a round-trip).
    assert_eq!(
        serde_json::to_value(loaded.snapshot()).unwrap(),
        serde_json::to_value(state.snapshot()).unwrap()
    );

    // Row-level session save/load/delete.
    let session = state.sessions.get("sess_sql").unwrap().clone();
    storage.save_session(&session).unwrap();
    let loaded_session = storage
        .load_session("sess_sql")
        .unwrap()
        .expect("session saved");
    assert_eq!(
        serde_json::to_value(loaded_session.to_view()).unwrap(),
        serde_json::to_value(session.to_view()).unwrap()
    );
    assert_eq!(loaded_session.session_id, "sess_sql");
    assert_eq!(loaded_session.streams["s1"].text, "hello world");

    // Saving a session does not create the whole-state row.
    assert!(storage.load_session("sess_other").unwrap().is_none());

    // Update in place.
    storage.save_state(&state).unwrap();
    storage.save_session(&session).unwrap();
    storage.save_session(&state.sessions["sess_other"]).unwrap();
    assert!(storage.load_session("sess_other").unwrap().is_some());

    storage.delete_session("sess_sql").unwrap();
    assert!(storage.load_session("sess_sql").unwrap().is_none());
    assert!(storage.load_session("sess_other").unwrap().is_some());
    assert!(
        storage.load_state().unwrap().is_some(),
        "kv_state untouched"
    );

    // meta key/value helpers.
    assert_eq!(storage.meta_get("schema").unwrap(), None);
    storage.meta_set("schema", "1").unwrap();
    storage.meta_set("schema", "2").unwrap();
    assert_eq!(storage.meta_get("schema").unwrap().as_deref(), Some("2"));
    storage.meta_delete("schema").unwrap();
    assert_eq!(storage.meta_get("schema").unwrap(), None);

    storage.meta_set("k", "v").unwrap();
    storage.clear().unwrap();
    assert!(storage.load_state().unwrap().is_none());
    assert!(storage.load_session("sess_other").unwrap().is_none());
    assert_eq!(storage.meta_get("k").unwrap(), None);
}

#[test]
fn persists_across_reopen() {
    let path = temp_db_path("reopen");
    let state = populated_state();
    let session = state.sessions.get("sess_sql").unwrap().clone();

    {
        let storage = SqliteStorage::open(&path).expect("open file db");
        storage.save_state(&state).unwrap();
        storage.save_session(&session).unwrap();
        storage.meta_set("device", "test-host").unwrap();
    }

    // Re-open the same file: data survives (WAL checkpointed/readable).
    {
        let storage = SqliteStorage::open(&path).expect("reopen file db");
        let loaded = storage.load_state().unwrap().expect("state persisted");
        assert_eq!(
            serde_json::to_value(loaded.snapshot()).unwrap(),
            serde_json::to_value(state.snapshot()).unwrap()
        );
        let loaded_session = storage
            .load_session("sess_sql")
            .unwrap()
            .expect("session persisted");
        assert_eq!(
            loaded_session.cursor.map(|c| (c.epoch, c.seq)),
            Some((1, 2))
        );
        assert_eq!(loaded_session.streams["s1"].text, "hello world");
        assert_eq!(
            storage.meta_get("device").unwrap().as_deref(),
            Some("test-host")
        );

        // Second open on the same schema is idempotent; update still works.
        storage.delete_session("sess_sql").unwrap();
        assert!(storage.load_session("sess_sql").unwrap().is_none());
    }

    cleanup(&path);
}
