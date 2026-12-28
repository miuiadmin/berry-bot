//! A session is created in the permission mode its metadata names, and a
//! session whose column is empty reads what its metadata recorded.
//!
//! Skipped when BERRY_TEST_MYSQL_URL is unset.

mod common;

use berry_store::{NewSession, Store};
use common::TempDb;
use serde_json::json;

const SKIP: &str = "skip: BERRY_TEST_MYSQL_URL not set";

async fn create(store: &Store, agent: &str, metadata: serde_json::Value) -> SessionRowForTest {
    let row = store
        .create_session(NewSession {
            agent: Some(agent.to_string()),
            metadata: Some(metadata),
            ..Default::default()
        })
        .await
        .expect("create session");
    // Read back: the column as stored, and the row as every reader gets it.
    let back = store.get_session(&row.id).await.unwrap().unwrap();
    let stored: Option<Option<String>> =
        sqlx::query_scalar("SELECT permission_mode FROM sessions WHERE id = ?")
            .bind(&row.id)
            .fetch_one(store.pool())
            .await
            .ok();
    SessionRowForTest {
        created_at: back.created_at,
        updated_at: back.updated_at,
        returned: row.permission_mode,
        stored: stored.flatten(),
        read: back.permission_mode,
    }
}

struct SessionRowForTest {
    created_at: i64,
    updated_at: i64,
    returned: Option<String>,
    stored: Option<String>,
    read: Option<String>,
}

#[tokio::test]
async fn a_session_is_created_in_the_mode_its_metadata_names() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;

    // The mode the creator named (the old Web's spawn): one the flavor has.
    let named = create(
        store,
        "dsh",
        json!({"permissionMode": "safe-yolo", "cwdHint": "/tmp"}),
    )
    .await;
    assert!(
        named.created_at > 0 && named.updated_at > 0,
        "the row's times are set"
    );
    assert_eq!(named.returned.as_deref(), Some("safe-yolo"));
    assert_eq!(named.stored.as_deref(), Some("safe-yolo"));
    assert_eq!(named.read.as_deref(), Some("safe-yolo"));

    // Created with the Yolo toggle on: the flavor's own name for it.
    let yolo = create(store, "claude", json!({"yolo": true})).await;
    assert_eq!(yolo.stored.as_deref(), Some("bypassPermissions"));
    let yolo_dsh = create(store, "dsh", json!({"yolo": true})).await;
    assert_eq!(yolo_dsh.stored.as_deref(), Some("yolo"));

    // A mode the flavor does not have is not taken.
    let refused = create(store, "claude", json!({"permissionMode": "yolo"})).await;
    assert_eq!(refused.stored, None);
    let no_plan = create(store, "dsh", json!({"permissionMode": "plan"})).await;
    assert_eq!(no_plan.stored, None);

    // Nothing said: nothing stored.
    let quiet = create(store, "claude", json!({"startedBy": "test"})).await;
    assert_eq!(quiet.stored, None);
    assert_eq!(quiet.read, None);
}

#[tokio::test]
async fn a_session_brought_from_the_old_hub_reads_its_recorded_mode() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    // As the importer left it: the column empty, the old hub's record in the metadata.
    // The database is this test's own: the id needs no more than to be one.
    let id = "sess_from_the_old_hub".to_string();
    sqlx::query(
        "INSERT INTO sessions (id, namespace, machine_id, agent, status, metadata, epoch, last_seq, created_at, updated_at) \
         VALUES (?, 'default', NULL, 'dsh', 'active', ?, 0, 0, 1, 1)",
    )
    .bind(&id)
    .bind(json!({"preferredPermissionMode": "safe-yolo", "flavor": "dsh"}).to_string())
    .execute(store.pool())
    .await
    .unwrap();

    let read = store.get_session(&id).await.unwrap().unwrap();
    assert_eq!(read.permission_mode.as_deref(), Some("safe-yolo"));
    // The column itself is untouched: a switch still writes it.
    let stored: Option<Option<String>> =
        sqlx::query_scalar("SELECT permission_mode FROM sessions WHERE id = ?")
            .bind(&id)
            .fetch_one(store.pool())
            .await
            .ok();
    assert_eq!(stored.flatten(), None);
}
