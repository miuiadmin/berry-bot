//! Signed `tar.zst` runner build upload, Range download, manifest header and
//! per-machine upgrade lock (`P12` / `2.2-W2-02`).

mod common;

use std::time::Duration;

use base64::Engine as _;
use common::*;
use reqwest::Client;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

async fn connect_runner_with(hub: &Hub, machine_id: &str, sha256: &str, ota_tar_zstd: bool) -> Ws {
    let mut ws = connect_ws(&hub.ws_url("/ws/v1/runner"), Some(RUNNER_TOKEN))
        .await
        .expect("connect runner ws");
    send_json(
        &mut ws,
        &json!({
            "id": "h1",
            "method": "runner.hello",
            "params": {
                "machineId": machine_id,
                "runnerVersion": "0.2.87",
                "capabilities": {
                    "buildPlatform": "linux-x64",
                    "buildSha256": sha256,
                    "otaTarZstd": ota_tar_zstd
                }
            }
        }),
    )
    .await;
    let resp = recv_response(&mut ws, "h1", Duration::from_secs(5))
        .await
        .expect("runner.hello response");
    assert!(resp.get("error").is_none(), "runner.hello failed: {resp}");
    ws
}

fn manifest_header(payload: Value) -> String {
    let envelope = json!({
        "payload": payload.to_string(),
        "signature": base64::engine::general_purpose::STANDARD.encode(vec![7u8; 64]),
    })
    .to_string();
    base64::engine::general_purpose::STANDARD.encode(envelope.as_bytes())
}

#[tokio::test]
async fn signed_tar_zst_build_uploads_serves_range_and_requires_ab_runner() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let archive = b"\x28\xb5\x2f\xfd-signed-tar-zst-archive-bytes".to_vec();
    let archive_sha = hex::encode(Sha256::digest(&archive));
    let runner_sha = "1".repeat(64);
    let cli_sha = "2".repeat(64);
    let runner_size = 12_345i64;
    let cli_size = 678i64;
    let header = manifest_header(json!({
        "version": "ota-v1",
        "sha256": archive_sha,
        "size": archive.len(),
        "package": "tar.zst",
        "files": {
            "berry-runner": {"sha256": runner_sha, "size": runner_size},
            "berry": {"sha256": cli_sha, "size": cli_size}
        }
    }));

    let uploaded: Value = client
        .post(hub.url("/api/v1/runner-builds?platform=linux-x64&version=ota-v1&format=tar.zst"))
        .bearer_auth(CLIENT_TOKEN)
        .header("x-berry-ota-manifest", &header)
        .body(archive.clone())
        .send()
        .await
        .expect("upload package")
        .json()
        .await
        .expect("upload json");
    assert_eq!(uploaded["sha256"], runner_sha);
    assert_eq!(uploaded["size"], runner_size);
    assert_eq!(uploaded["packageFormat"], "tar.zst");
    assert_eq!(uploaded["packageSha256"], archive_sha);
    assert_eq!(uploaded["packageSize"], archive.len());
    let build_id = uploaded["id"].as_str().expect("build id").to_string();

    let full = client
        .get(hub.url(&format!("/api/v1/runner-builds/{build_id}/content")))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("download package");
    assert_eq!(full.status(), reqwest::StatusCode::OK);
    assert_eq!(full.headers()["accept-ranges"], "bytes");
    assert_eq!(full.headers()["x-berry-ota-manifest"], header.as_str());
    assert_eq!(full.bytes().await.unwrap().as_ref(), archive.as_slice());

    let partial = client
        .get(hub.url(&format!("/api/v1/runner-builds/{build_id}/content")))
        .bearer_auth(CLIENT_TOKEN)
        .header("range", "bytes=2-7")
        .send()
        .await
        .expect("download range");
    assert_eq!(partial.status(), reqwest::StatusCode::PARTIAL_CONTENT);
    assert_eq!(
        partial.headers()["content-range"],
        format!("bytes 2-7/{}", archive.len())
    );
    assert_eq!(partial.bytes().await.unwrap().as_ref(), &archive[2..=7]);

    // A runner that predates A/B slots cannot be sent a tar.zst package.
    let _legacy = connect_runner_with(&hub, "m-legacy", &"0".repeat(64), false).await;
    let refused: Value = client
        .post(hub.url("/api/v1/machines/m-legacy/upgrade-runner"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"mode": "idle"}))
        .send()
        .await
        .expect("upgrade legacy")
        .json()
        .await
        .expect("upgrade legacy json");
    assert_eq!(refused["error"]["code"], "build_package_unsupported");

    // A capable runner receives packageSha256/packageSize in runner.upgrade.
    let mut runner = connect_runner_with(&hub, "m-ab", &"0".repeat(64), true).await;
    let upgrade_url = hub.url("/api/v1/machines/m-ab/upgrade-runner");
    let first_client = client.clone();
    let first_url = upgrade_url.clone();
    let first = tokio::spawn(async move {
        first_client
            .post(first_url)
            .bearer_auth(CLIENT_TOKEN)
            .json(&json!({"mode": "idle"}))
            .send()
            .await
            .expect("upgrade first")
            .json::<Value>()
            .await
            .expect("upgrade first json")
    });
    let frame = loop {
        let Some(frame) = recv_json(&mut runner, Duration::from_secs(5)).await else {
            panic!("runner.upgrade was not sent");
        };
        if frame["method"] == "runner.upgrade" {
            break frame;
        }
    };
    assert_eq!(frame["params"]["sha256"], runner_sha);
    assert_eq!(frame["params"]["size"], runner_size);
    assert_eq!(frame["params"]["packageSha256"], archive_sha);
    assert_eq!(frame["params"]["packageSize"], archive.len());

    // While the first upgrade is waiting for the runner, a second request for
    // the same machine is refused with 409 instead of racing it.
    let second = client
        .post(&upgrade_url)
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"mode": "idle"}))
        .send()
        .await
        .expect("upgrade second");
    assert_eq!(second.status(), reqwest::StatusCode::CONFLICT);
    let second: Value = second.json().await.unwrap();
    assert_eq!(second["error"]["code"], "upgrade_in_progress");

    send_json(
        &mut runner,
        &json!({"id": frame["id"], "result": {"state": "candidate_booting"}}),
    )
    .await;
    let done = first.await.expect("first upgrade finished");
    assert_eq!(done["ok"], true, "first upgrade failed: {done}");
    assert_eq!(done["state"], "candidate_booting");
}
