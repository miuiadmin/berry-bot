//! berry-store file / chunked upload / scratchlist / queued-attachment tests
//! (MySQL). Skipped when BERRY_TEST_MYSQL_URL is unset.

mod common;

use berry_protocol::AttachmentRef;
use berry_store::{FileFilter, NewFile, NewFileUpload, ScratchlistRow, StoreError, UploadChunkRow};
use common::TempDb;

const SKIP: &str = "skip: BERRY_TEST_MYSQL_URL not set";

fn new_file(id: &str, namespace: &str, sha: &str, session: Option<&str>) -> NewFile {
    NewFile {
        id: id.to_string(),
        namespace: namespace.to_string(),
        user_id: Some("usr_a".to_string()),
        session_id: session.map(str::to_string),
        filename: format!("{id}.bin"),
        mime: "application/octet-stream".to_string(),
        size: 5,
        sha256: sha.to_string(),
        ..Default::default()
    }
}

#[tokio::test]
async fn file_rows_insert_get_list_delete_and_refcount() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let sha = "a".repeat(64);
    let other = "b".repeat(64);

    let first = store
        .insert_file(new_file("file_a1", "alpha", &sha, Some("sess_1")))
        .await
        .expect("insert first");
    assert_eq!(first.id, "file_a1");
    assert_eq!(first.filename, "file_a1.bin");
    assert_eq!(first.status, "complete");
    assert_eq!(first.storage_key.as_deref(), Some(sha.as_str()));
    let dto = first.to_dto();
    assert_eq!(dto.url, "/api/v1/files/file_a1/content");
    assert_eq!(dto.sha256, sha);

    store
        .insert_file(new_file("file_a2", "alpha", &sha, Some("sess_1")))
        .await
        .expect("insert second (same sha)");
    store
        .insert_file(new_file("file_b1", "beta", &other, None))
        .await
        .expect("insert beta");

    assert_eq!(
        store.get_file("file_a1").await.unwrap().unwrap().id,
        "file_a1"
    );
    assert!(store.get_file("file_missing").await.unwrap().is_none());

    let alpha = store
        .list_files(&FileFilter {
            namespace: Some("alpha".to_string()),
            limit: 50,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(alpha.len(), 2);
    assert!(alpha.iter().all(|f| f.namespace == "alpha"));

    let sess = store
        .list_files(&FileFilter {
            namespace: Some("alpha".to_string()),
            session_id: Some("sess_1".to_string()),
            limit: 50,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(sess.len(), 2);
    let other_sess = store
        .list_files(&FileFilter {
            namespace: Some("alpha".to_string()),
            session_id: Some("sess_x".to_string()),
            limit: 50,
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(other_sess.is_empty());

    // Admin (no namespace filter) sees every namespace; session filter alone
    // still applies.
    let all = store
        .list_files(&FileFilter {
            limit: 50,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(all.len(), 3);
    let beta = store
        .list_files(&FileFilter {
            namespace: Some("beta".to_string()),
            limit: 50,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(beta.len(), 1);
    assert_eq!(beta[0].id, "file_b1");

    assert_eq!(store.count_file_refs(&sha).await.unwrap(), 2);
    assert_eq!(store.count_file_refs(&other).await.unwrap(), 1);

    // Bind an unbound file to a session; a bound file is never rebound.
    assert!(store.bind_file_session("file_b1", "sess_9").await.unwrap());
    assert_eq!(
        store
            .get_file("file_b1")
            .await
            .unwrap()
            .unwrap()
            .session_id
            .as_deref(),
        Some("sess_9")
    );
    assert!(
        !store
            .bind_file_session("file_b1", "sess_other")
            .await
            .unwrap()
    );
    assert_eq!(
        store
            .get_file("file_b1")
            .await
            .unwrap()
            .unwrap()
            .session_id
            .as_deref(),
        Some("sess_9")
    );

    assert!(store.delete_file("file_a1").await.unwrap());
    assert!(!store.delete_file("file_a1").await.unwrap());
    assert_eq!(store.count_file_refs(&sha).await.unwrap(), 1);
    assert!(store.delete_file("file_a2").await.unwrap());
    assert_eq!(store.count_file_refs(&sha).await.unwrap(), 0);
    db.cleanup().await;
}

#[tokio::test]
async fn chunked_upload_lifecycle_progress_complete_and_abort() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;

    let upload = store
        .insert_file_upload(NewFileUpload {
            id: "upl_1".to_string(),
            namespace: "alpha".to_string(),
            user_id: Some("usr_a".to_string()),
            session_id: Some("sess_1".to_string()),
            filename: "big.bin".to_string(),
            mime: "application/octet-stream".to_string(),
            size: Some(10),
            sha256: None,
            chunk_size: 4,
            total_chunks: Some(3),
            ..Default::default()
        })
        .await
        .expect("insert upload");
    assert_eq!(upload.status, "uploading");
    assert_eq!(upload.chunk_size, 4);
    assert_eq!(upload.received_chunks, 0);

    assert_eq!(
        store.get_file_upload("upl_1").await.unwrap().unwrap().id,
        "upl_1"
    );
    assert!(
        store
            .get_file_upload("upl_missing")
            .await
            .unwrap()
            .is_none()
    );

    let p1 = store
        .record_upload_chunk("upl_1", 0, 4, &"1".repeat(64))
        .await
        .expect("chunk 0");
    assert_eq!(p1.received_chunks, 1);
    assert_eq!(p1.received_bytes, 4);
    let p2 = store
        .record_upload_chunk("upl_1", 1, 4, &"2".repeat(64))
        .await
        .expect("chunk 1");
    assert_eq!(p2.received_chunks, 2);
    assert_eq!(p2.received_bytes, 8);
    // Re-recording chunk 1 replaces the row (no double counting).
    let p2b = store
        .record_upload_chunk("upl_1", 1, 4, &"3".repeat(64))
        .await
        .expect("chunk 1 retry");
    assert_eq!(p2b.received_chunks, 2);
    assert_eq!(p2b.received_bytes, 8);
    let chunks: Vec<UploadChunkRow> = store.list_upload_chunks("upl_1").await.unwrap();
    assert_eq!(chunks.len(), 2);
    assert_eq!(chunks[1].sha256, "3".repeat(64));

    // Unknown upload -> UploadNotFound.
    let err = store
        .record_upload_chunk("upl_missing", 0, 1, &"4".repeat(64))
        .await
        .unwrap_err();
    assert!(matches!(err, StoreError::UploadNotFound(_)), "{err:?}");

    // Completing inserts the file row, clears chunks and marks completed.
    let sha = "f".repeat(64);
    let file = store
        .complete_file_upload(
            "upl_1",
            NewFile {
                id: "file_done".to_string(),
                namespace: "alpha".to_string(),
                user_id: Some("usr_a".to_string()),
                session_id: Some("sess_1".to_string()),
                filename: "big.bin".to_string(),
                mime: "application/octet-stream".to_string(),
                size: 8,
                sha256: sha.clone(),
                ..Default::default()
            },
        )
        .await
        .expect("complete upload");
    assert_eq!(file.id, "file_done");
    assert_eq!(file.sha256, sha);
    let done = store.get_file_upload("upl_1").await.unwrap().unwrap();
    assert_eq!(done.status, "completed");
    assert!(store.list_upload_chunks("upl_1").await.unwrap().is_empty());

    // Second complete / abort of a completed upload -> UploadConflict.
    let err = store
        .complete_file_upload("upl_1", new_file("file_dup", "alpha", &sha, None))
        .await
        .unwrap_err();
    assert!(matches!(err, StoreError::UploadConflict(_)), "{err:?}");
    let err = store.abort_file_upload("upl_1").await.unwrap_err();
    assert!(matches!(err, StoreError::UploadConflict(_)), "{err:?}");
    let err = store
        .record_upload_chunk("upl_1", 0, 1, &"5".repeat(64))
        .await
        .unwrap_err();
    assert!(matches!(err, StoreError::UploadConflict(_)), "{err:?}");

    // Abort flow: abort is idempotent, aborted uploads reject chunks/complete.
    store
        .insert_file_upload(NewFileUpload {
            id: "upl_2".to_string(),
            namespace: "alpha".to_string(),
            user_id: None,
            session_id: None,
            filename: "b.bin".to_string(),
            mime: "application/octet-stream".to_string(),
            size: Some(4),
            sha256: None,
            chunk_size: 4,
            total_chunks: Some(1),
            ..Default::default()
        })
        .await
        .unwrap();
    store
        .record_upload_chunk("upl_2", 0, 4, &"6".repeat(64))
        .await
        .unwrap();
    store.abort_file_upload("upl_2").await.expect("abort");
    store
        .abort_file_upload("upl_2")
        .await
        .expect("abort idempotent");
    let aborted = store.get_file_upload("upl_2").await.unwrap().unwrap();
    assert_eq!(aborted.status, "aborted");
    assert_eq!(aborted.received_chunks, 0);
    assert!(store.list_upload_chunks("upl_2").await.unwrap().is_empty());
    let err = store
        .record_upload_chunk("upl_2", 0, 4, &"6".repeat(64))
        .await
        .unwrap_err();
    assert!(matches!(err, StoreError::UploadConflict(_)), "{err:?}");

    let err = store.abort_file_upload("upl_missing").await.unwrap_err();
    assert!(matches!(err, StoreError::UploadNotFound(_)), "{err:?}");
    db.cleanup().await;
}

#[tokio::test]
async fn scratchlist_upsert_and_roundtrip_attachments() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    assert!(store.get_scratchlist("sess_1").await.unwrap().is_none());

    let att = AttachmentRef {
        file_id: "file_x".to_string(),
        filename: Some("x.png".to_string()),
        mime: Some("image/png".to_string()),
        size: Some(12),
        download_token: None,
    };
    let row: ScratchlistRow = store
        .put_scratchlist(
            "sess_1",
            "alpha",
            "draft one",
            std::slice::from_ref(&att),
            1000,
        )
        .await
        .expect("put scratchlist");
    assert_eq!(row.session_id, "sess_1");
    assert_eq!(row.namespace, "alpha");
    assert_eq!(row.content, "draft one");
    assert_eq!(row.attachments, vec![att.clone()]);
    assert_eq!(row.updated_at, 1000);
    assert!(row.id.starts_with("scr_"));

    // Upsert is a singleton per session: same id, content replaced.
    let updated = store
        .put_scratchlist("sess_1", "alpha", "draft two", &[], 2000)
        .await
        .expect("update scratchlist");
    assert_eq!(updated.id, row.id);
    assert_eq!(updated.content, "draft two");
    assert!(updated.attachments.is_empty());
    assert_eq!(updated.updated_at, 2000);

    let fetched = store.get_scratchlist("sess_1").await.unwrap().unwrap();
    assert_eq!(fetched.content, "draft two");
    assert_eq!(fetched.updated_at, 2000);

    // Another session has its own row.
    store
        .put_scratchlist("sess_2", "alpha", "other", std::slice::from_ref(&att), 3000)
        .await
        .unwrap();
    assert_eq!(
        store
            .get_scratchlist("sess_2")
            .await
            .unwrap()
            .unwrap()
            .attachments,
        vec![att]
    );
    assert_eq!(
        store
            .get_scratchlist("sess_1")
            .await
            .unwrap()
            .unwrap()
            .content,
        "draft two"
    );
    db.cleanup().await;
}

#[tokio::test]
async fn queued_prompt_persists_attachments_across_restore() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let att = AttachmentRef {
        file_id: "file_q1".to_string(),
        filename: Some("q.png".to_string()),
        mime: Some("image/png".to_string()),
        size: Some(3),
        download_token: None,
    };
    let row = store
        .enqueue_prompt_with_attachments(
            "sess_q",
            "cm_1",
            "cmd_1",
            "with attachment",
            None,
            std::slice::from_ref(&att),
            10,
        )
        .await
        .expect("enqueue with attachments");
    assert_eq!(row.attachments, vec![att.clone()]);

    let found = store
        .find_queued_prompt("sess_q", "cm_1")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(found.attachments, vec![att.clone()]);

    let peeked = store
        .peek_next_queued_prompt("sess_q")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(peeked.attachments, vec![att.clone()]);

    let popped = store
        .pop_next_queued_prompt("sess_q")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(popped.attachments, vec![att.clone()]);

    // Restoring the popped row keeps its attachments.
    store.restore_queued_prompt(&popped).await.unwrap();
    let restored = store
        .find_queued_prompt("sess_q", "cm_1")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(restored.attachments, vec![att.clone()]);

    // Plain enqueue_prompt stores no attachments (backward compatible).
    store
        .enqueue_prompt("sess_q", "cm_2", "cmd_2", "plain", None, 11)
        .await
        .unwrap();
    let plain = store
        .find_queued_prompt("sess_q", "cm_2")
        .await
        .unwrap()
        .unwrap();
    assert!(plain.attachments.is_empty());
    db.cleanup().await;
}
