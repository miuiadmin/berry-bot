//! Images a tool returned are kept as files: the event a page is told names
//! the file instead of carrying the bytes, the file is served with its type,
//! and a transcript read of the same log says the same. Requires
//! `BERRY_TEST_MYSQL_URL`; skipped when unset.

mod common;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use common::*;
use reqwest::Client;
use serde_json::{Value, json};

const WAIT: std::time::Duration = std::time::Duration::from_secs(2);
/// 1×1 transparent PNG.
const PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

fn image_event(session_id: &str, event_id: &str, call_id: &str) -> berry_protocol::BerryEvent {
    berry_protocol::BerryEvent::new(
        event_id,
        session_id,
        berry_protocol::Channel::Transcript,
        berry_protocol::BerryEventPayload::ToolCompleted {
            tool: berry_protocol::ToolCallRecord {
                call_id: call_id.into(),
                name: Some("Read".into()),
                status: berry_protocol::ToolStatus::Completed,
                output: Some(json!([
                    { "type": "text", "text": "the screenshot" },
                    { "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": PNG } }
                ])),
                ..Default::default()
            },
        },
    )
}

#[tokio::test]
async fn an_image_a_tool_returned_is_a_file_the_page_is_told_of() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let made = client
        .post(hub.url("/api/v1/sessions"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"sessionId": "sess-img-1", "machineId": "m1", "agent": "claude"}))
        .send()
        .await
        .expect("create session");
    assert_eq!(made.status(), 200);
    let mut runner = connect_runner(&hub, "m1").await;
    let mut page = connect_subscribed_client(&hub, "sess-img-1").await;

    let params = serde_json::to_value(berry_protocol::RunnerEventBatch {
        events: vec![image_event("sess-img-1", "evt-img-1", "call_img_1")],
    })
    .expect("batch");
    send_json(
        &mut runner,
        &json!({"id": "e1", "method": "runner.event", "params": params}),
    )
    .await;
    let resp = recv_response(&mut runner, "e1", WAIT)
        .await
        .expect("runner.event answered");
    assert!(resp.get("error").is_none(), "{resp}");

    // The page's event names the file; the bytes are not in it.
    let told = recv_until_method(&mut page, "hub.event", WAIT)
        .await
        .expect("hub.event")["params"]["event"]
        .clone();
    let blocks = told["payload"]["tool"]["output"]
        .as_array()
        .expect("output blocks");
    let image = blocks
        .iter()
        .find(|block| block["type"] == "image")
        .expect("the image block");
    assert_eq!(image["source"]["type"], "file");
    let image_id = image["source"]["file_id"]
        .as_str()
        .expect("file_id")
        .to_string();
    assert!(image_id.starts_with("file_img"));
    assert_eq!(image["image_id"], image_id);
    assert_eq!(image["file_name"], "Read-49779094.png");
    assert!(
        image["source"].get("data").is_none(),
        "no bytes in the event"
    );

    // The file is served as the image it is, inline.
    let content = client
        .get(hub.url(&format!("/api/v1/files/{image_id}/content?inline=1")))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("content");
    assert_eq!(content.status(), 200);
    assert_eq!(content.headers().get("content-type").unwrap(), "image/png");
    assert!(
        content
            .headers()
            .get("content-disposition")
            .unwrap()
            .to_str()
            .unwrap()
            .starts_with("inline"),
        "served inline"
    );
    let bytes = content.bytes().await.expect("bytes");
    assert_eq!(bytes, STANDARD.decode(PNG).expect("png"));

    // The same picture again is the same file; a transcript read of the log
    // says what the page was told.
    let params = serde_json::to_value(berry_protocol::RunnerEventBatch {
        events: vec![image_event("sess-img-1", "evt-img-2", "call_img_2")],
    })
    .expect("batch");
    send_json(
        &mut runner,
        &json!({"id": "e2", "method": "runner.event", "params": params}),
    )
    .await;
    recv_response(&mut runner, "e2", WAIT)
        .await
        .expect("answered");
    let again = recv_until_method(&mut page, "hub.event", WAIT)
        .await
        .expect("hub.event")["params"]["event"]["payload"]["tool"]["output"][1]["source"]["file_id"]
        .as_str()
        .expect("file id")
        .to_string();
    assert_eq!(again, image_id);

    let read = client
        .get(hub.url("/api/v1/sessions/sess-img-1/transcript"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("transcript")
        .json::<Value>()
        .await
        .expect("json");
    let tools = read["tools"].as_array().expect("tools");
    assert_eq!(tools.len(), 2);
    for tool in tools {
        assert_eq!(tool["tool"]["output"][1]["source"]["file_id"], image_id);
    }
    let files = db
        .store
        .list_files(&berry_store::FileFilter {
            namespace: Some("default".to_string()),
            session_id: Some("sess-img-1".to_string()),
            ..Default::default()
        })
        .await
        .expect("files");
    assert_eq!(files.len(), 1, "one picture, one file");

    db.cleanup().await;
}

/// The same tiny PNG with one extra byte: a distinct picture, so the
/// hub-wide "already kept" memory of the other test does not stand in.
const ALT_PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJgggA=";

fn assistant_image_event(session_id: &str, event_id: &str) -> berry_protocol::BerryEvent {
    berry_protocol::BerryEvent::new(
        event_id,
        session_id,
        berry_protocol::Channel::Transcript,
        serde_json::from_value(json!({
            "type": "artifact.image",
            "imageId": "img_assistant_1",
            "source": { "type": "base64", "media_type": "image/png", "data": ALT_PNG }
        }))
        .expect("artifact.image payload"),
    )
}

#[tokio::test]
async fn an_assistant_image_is_a_file_the_page_is_told_of() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let made = client
        .post(hub.url("/api/v1/sessions"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"sessionId": "sess-art-1", "machineId": "m1", "agent": "dsh"}))
        .send()
        .await
        .expect("create session");
    assert_eq!(made.status(), 200);
    let mut runner = connect_runner(&hub, "m1").await;
    let mut page = connect_subscribed_client(&hub, "sess-art-1").await;

    let params = serde_json::to_value(berry_protocol::RunnerEventBatch {
        events: vec![assistant_image_event("sess-art-1", "evt-art-1")],
    })
    .expect("batch");
    send_json(
        &mut runner,
        &json!({"id": "a1", "method": "runner.event", "params": params}),
    )
    .await;
    let resp = recv_response(&mut runner, "a1", WAIT)
        .await
        .expect("runner.event answered");
    assert!(resp.get("error").is_none(), "{resp}");

    // The page is told an image by its file, never the bytes.
    let payload = recv_until_method(&mut page, "hub.event", WAIT)
        .await
        .expect("hub.event")["params"]["event"]["payload"]
        .clone();
    assert_eq!(payload["type"], "artifact.image");
    let file_id = payload["source"]["file_id"]
        .as_str()
        .expect("file id")
        .to_string();
    assert!(file_id.starts_with("file_img"));
    assert_eq!(payload["source"]["type"], "file");
    assert_eq!(payload["source"]["media_type"], "image/png");
    assert_eq!(payload["imageId"], file_id);
    assert_eq!(payload["mimeType"], "image/png");
    assert!(
        payload["fileName"]
            .as_str()
            .is_some_and(|name| name.ends_with(".png"))
    );
    assert!(
        payload.to_string().len() < 1024,
        "no inline bytes in the forwarded event: {payload}"
    );

    // The file is served inline as the image it is.
    let content = client
        .get(hub.url(&format!("/api/v1/files/{file_id}/content?inline=1")))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("content");
    assert_eq!(content.status(), 200);
    assert_eq!(content.headers().get("content-type").unwrap(), "image/png");
    assert_eq!(
        content.bytes().await.expect("bytes"),
        STANDARD.decode(ALT_PNG).expect("png")
    );

    // The session state the page reloads from names the same file.
    let snapshot = client
        .get(hub.url("/api/v1/sessions/sess-art-1/snapshot"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("snapshot")
        .json::<Value>()
        .await
        .expect("json");
    assert_eq!(snapshot["state"]["images"][0]["imageId"], file_id);

    // The stored log keeps the rewritten event too: a later transcript or
    // state replay says file, never base64.
    let files = db
        .store
        .list_files(&berry_store::FileFilter {
            namespace: Some("default".to_string()),
            session_id: Some("sess-art-1".to_string()),
            ..Default::default()
        })
        .await
        .expect("files");
    assert_eq!(files.len(), 1);
    assert_eq!(files[0].mime, "image/png");

    db.cleanup().await;
}
