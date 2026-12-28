//! What a client is shown of a session's metadata: the internal keys never,
//! the page-only keys on the session's own reads and not in a row of the list.

mod common;

use common::*;
use reqwest::Client;
use serde_json::{Value, json};

#[tokio::test]
async fn a_list_row_leaves_out_what_only_the_page_reads_and_no_client_sees_the_internal_keys() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let made = client
        .post(hub.url("/api/v1/sessions"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({
            "machineId": "m1",
            "metadata": {
                "name": "会话",
                "claudeSessionId": "c-1",
                "conversationHistoryEntryIds": ["a", "b"],
                "happyToolsDir": "/tools",
                "conversationHistoryPoints": {"m1": true},
                "tools": [{"name": "Read"}],
                "slashCommands": ["/clear"]
            }
        }))
        .send()
        .await
        .expect("create");
    assert_eq!(made.status(), 200);
    let id = made.json::<Value>().await.expect("json")["session"]["id"]
        .as_str()
        .expect("id")
        .to_string();

    let list = client
        .get(hub.url("/api/v1/sessions?archived=all"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("list")
        .json::<Value>()
        .await
        .expect("json");
    let row = list["sessions"]
        .as_array()
        .expect("sessions")
        .iter()
        .find(|row| row["id"] == id)
        .expect("the session in the list");
    assert_eq!(
        row["metadata"],
        json!({"name": "会话", "claudeSessionId": "c-1"})
    );

    let detail = client
        .get(hub.url(&format!("/api/v1/sessions/{id}")))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("detail")
        .json::<Value>()
        .await
        .expect("json");
    assert_eq!(
        detail["session"]["metadata"],
        json!({
            "name": "会话",
            "claudeSessionId": "c-1",
            "conversationHistoryPoints": {"m1": true},
            "tools": [{"name": "Read"}],
            "slashCommands": ["/clear"]
        })
    );

    let snapshot = client
        .get(hub.url(&format!("/api/v1/sessions/{id}/snapshot")))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("snapshot")
        .json::<Value>()
        .await
        .expect("json");
    assert_eq!(
        snapshot["session"]["metadata"],
        detail["session"]["metadata"]
    );

    db.cleanup().await;
}
