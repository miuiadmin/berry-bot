//! A-13 / S-17: `session_events.schema_version` (migration 0037) is persisted
//! as the producer wrote it instead of being relabelled with the current
//! constant on read.

mod common;

use berry_protocol::{BerryEvent, BerryEventPayload, Channel, StreamRef};
use berry_store::NewSession;
use common::TempDb;

fn settled(event_id: &str, session_id: &str) -> BerryEvent {
    BerryEvent::new(
        event_id,
        session_id,
        Channel::Transcript,
        BerryEventPayload::MessageSettled {
            stream: StreamRef::text("s1"),
            item_id: None,
            final_text: "hi".into(),
            supersedes_stream_id: None,
        },
    )
}

#[tokio::test]
async fn event_schema_version_is_persisted_not_relabelled() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping schema_version_test: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let store = &db.store;
    let session = store
        .create_session(NewSession {
            tag: Some("schema-version".into()),
            agent: Some("claude".into()),
            ..Default::default()
        })
        .await
        .expect("create session");

    // A future-version row written below the hub's input gate must come back
    // as the version it was stored with, not as the reader's constant.
    let mut future = settled("evt_sv_2", &session.id);
    future.schema_version = 2;
    store
        .append_event(&session.id, future)
        .await
        .expect("append future-version event");
    let plain = settled("evt_sv_1", &session.id);
    assert_eq!(plain.schema_version, 1);
    store
        .append_event(&session.id, plain)
        .await
        .expect("append v1 event");

    let page = store
        .list_events(&session.id, None, 10)
        .await
        .expect("list events");
    assert_eq!(page.events.len(), 2);
    assert_eq!(page.events[0].schema_version, 2);
    assert_eq!(page.events[1].schema_version, 1);
}
