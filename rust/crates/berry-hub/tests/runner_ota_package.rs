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
    connect_runner_with_pubkeys(hub, machine_id, sha256, ota_tar_zstd, None).await
}

async fn connect_runner_with_pubkeys(
    hub: &Hub,
    machine_id: &str,
    sha256: &str,
    ota_tar_zstd: bool,
    ota_pubkeys: Option<Vec<String>>,
) -> Ws {
    let mut ws = connect_ws(&hub.ws_url("/ws/v1/runner"), Some(RUNNER_TOKEN))
        .await
        .expect("connect runner ws");
    let mut capabilities = json!({
        "buildPlatform": "linux-x64",
        "buildSha256": sha256,
        "otaTarZstd": ota_tar_zstd
    });
    if let Some(pubkeys) = ota_pubkeys {
        capabilities["otaPubkeys"] = json!(pubkeys);
    }
    send_json(
        &mut ws,
        &json!({
            "id": "h1",
            "method": "runner.hello",
            "params": {
                "machineId": machine_id,
                "runnerVersion": "0.2.87",
                "capabilities": capabilities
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
    let runner_size = 12_345i64;
    let header = manifest_header(json!({
        "version": "ota-v1",
        "sha256": archive_sha,
        "size": archive.len(),
        "package": "tar.zst",
        "files": {
            "berry-bot": {"sha256": runner_sha, "size": runner_size}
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

fn test_keypair() -> (ring::signature::Ed25519KeyPair, String, String) {
    use ring::rand::SystemRandom;
    use ring::signature::{Ed25519KeyPair, KeyPair};
    let rng = SystemRandom::new();
    let pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).expect("keypair");
    let pair = Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).expect("pkcs8");
    let mut key = [0u8; 32];
    key.copy_from_slice(pair.public_key().as_ref());
    let prefix = [
        0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
    ];
    let pem = format!(
        "-----BEGIN PUBLIC KEY-----\n{}\n-----END PUBLIC KEY-----\n",
        base64::engine::general_purpose::STANDARD
            .encode([prefix.as_slice(), key.as_slice()].concat())
    );
    let fingerprint = berry_hub::runner_packages::pubkey_fingerprint(&key);
    (pair, pem, fingerprint)
}

fn signed_envelope(
    primary: &ring::signature::Ed25519KeyPair,
    extras: &[&ring::signature::Ed25519KeyPair],
    payload: Value,
) -> String {
    let payload_text = payload.to_string();
    let signature = primary.sign(payload_text.as_bytes());
    let mut envelope = json!({
        "payload": payload_text,
        "signature": base64::engine::general_purpose::STANDARD.encode(signature.as_ref()),
    });
    if !extras.is_empty() {
        let extra: Vec<String> = extras
            .iter()
            .map(|pair| {
                base64::engine::general_purpose::STANDARD
                    .encode(pair.sign(payload_text.as_bytes()).as_ref())
            })
            .collect();
        envelope["signatures"] = json!(extra);
    }
    envelope.to_string()
}

fn manifest_header_from_raw(raw: &str) -> String {
    base64::engine::general_purpose::STANDARD.encode(raw.as_bytes())
}

async fn upgrade_runner_with_frame(
    client: &Client,
    hub: &Hub,
    runner: &mut Ws,
    machine_id: &str,
) -> Value {
    let url = hub.url(&format!("/api/v1/machines/{machine_id}/upgrade-runner"));
    let request_client = client.clone();
    let request = tokio::spawn(async move {
        request_client
            .post(url)
            .bearer_auth(CLIENT_TOKEN)
            .json(&json!({"mode": "idle"}))
            .send()
            .await
            .expect("upgrade request")
            .json::<Value>()
            .await
            .expect("upgrade response json")
    });
    let frame = loop {
        let Some(frame) = recv_json(runner, Duration::from_secs(5)).await else {
            panic!("runner.upgrade was not sent to {machine_id}");
        };
        if frame["method"] == "runner.upgrade" {
            break frame;
        }
    };
    send_json(
        runner,
        &json!({"id": frame["id"], "result": {"state": "candidate_booting"}}),
    )
    .await;
    request.await.expect("upgrade request join")
}

#[tokio::test]
async fn dual_key_manifest_upload_validates_declaration_and_gates_upgrade_by_runner_pubkeys() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let (old_pair, old_pem, old_fp) = test_keypair();
    let (new_pair, new_pem, new_fp) = test_keypair();
    let mut config = test_config(None);
    config.runner_token = Some(RUNNER_TOKEN.to_string());
    config.client_token = Some(CLIENT_TOKEN.to_string());
    config.ota_public_keys = vec![old_pem, new_pem];
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub with dual OTA keys");
    let client = Client::new();

    // v1: dual-signed (old key in `signature`, new key in `signatures`) and
    // declares both public key fingerprints.
    let archive = b"\x28\xb5\x2f\xfd-dual-key-archive".to_vec();
    let archive_sha = hex::encode(Sha256::digest(&archive));
    let v1_runner_sha = "1".repeat(64);
    let payload_v1 = json!({
        "version": "ota-dual-v1",
        "sha256": archive_sha,
        "size": archive.len(),
        "package": "tar.zst",
        "files": {
            "berry-runner": {"sha256": v1_runner_sha, "size": 111},
            "berry": {"sha256": "2".repeat(64), "size": 22}
        },
        "otaPubkeys": [old_fp.clone(), new_fp.clone()]
    });
    let header_v1 = manifest_header_from_raw(&signed_envelope(&old_pair, &[&new_pair], payload_v1));
    let uploaded: Value = client
        .post(
            hub.url("/api/v1/runner-builds?platform=linux-x64&version=ota-dual-v1&format=tar.zst"),
        )
        .bearer_auth(CLIENT_TOKEN)
        .header("x-berry-ota-manifest", &header_v1)
        .body(archive.clone())
        .send()
        .await
        .expect("upload v1")
        .json()
        .await
        .expect("upload v1 json");
    assert_eq!(uploaded["sha256"], v1_runner_sha.as_str());
    assert_eq!(uploaded["signerFingerprint"], old_fp.as_str());
    assert_eq!(
        uploaded["matchedFingerprints"],
        json!([old_fp.clone(), new_fp.clone()])
    );
    assert_eq!(
        uploaded["declaredPubkeys"],
        json!([old_fp.clone(), new_fp.clone()])
    );

    // Hub audit records the key fingerprints and declaration of the upload.
    let audits = hub
        .state
        .store
        .list_hub_audit(20)
        .await
        .expect("list hub audit");
    let audit = audits
        .iter()
        .find(|row| row.action == "runner_build.put")
        .expect("runner_build.put audit row");
    let detail = audit.detail.as_ref().expect("audit detail");
    assert_eq!(detail["version"], "ota-dual-v1");
    assert_eq!(detail["primarySignerFingerprint"], old_fp.as_str());
    assert_eq!(
        detail["matchedFingerprints"],
        json!([old_fp.clone(), new_fp.clone()])
    );
    assert_eq!(
        detail["declaredPubkeys"],
        json!([old_fp.clone(), new_fp.clone()])
    );
    assert_eq!(detail["signatureCount"], 2);
    assert_eq!(
        detail["trustedFingerprints"].as_array().map(Vec::len),
        Some(2)
    );

    // Old runner omitting `otaPubkeys` still accepts the dual-signed build:
    // its legacy `signature` field is signed by the legacy (first) key.
    let mut old_runner =
        connect_runner_with_pubkeys(&hub, "m-old", &"0".repeat(64), true, None).await;
    let done = upgrade_runner_with_frame(&client, &hub, &mut old_runner, "m-old").await;
    assert_eq!(done["ok"], true, "dual-signed upgrade should pass: {done}");
    drop(old_runner);

    // v2: signed by the new key only (`signature` = new key signature) and
    // declaring only the new fingerprint.
    let archive_v2 = b"\x28\xb5\x2f\xfd-new-only-archive".to_vec();
    let payload_v2 = json!({
        "version": "ota-dual-v2",
        "sha256": hex::encode(Sha256::digest(&archive_v2)),
        "size": archive_v2.len(),
        "package": "tar.zst",
        "files": {
            "berry-runner": {"sha256": "3".repeat(64), "size": 333},
            "berry": {"sha256": "4".repeat(64), "size": 44}
        },
        "otaPubkeys": [new_fp.clone()]
    });
    let header_v2 = manifest_header_from_raw(&signed_envelope(&new_pair, &[], payload_v2));
    let uploaded_v2: Value = client
        .post(
            hub.url("/api/v1/runner-builds?platform=linux-x64&version=ota-dual-v2&format=tar.zst"),
        )
        .bearer_auth(CLIENT_TOKEN)
        .header("x-berry-ota-manifest", &header_v2)
        .body(archive_v2)
        .send()
        .await
        .expect("upload v2")
        .json()
        .await
        .expect("upload v2 json");
    assert_eq!(uploaded_v2["signerFingerprint"], new_fp.as_str());
    assert_eq!(uploaded_v2["matchedFingerprints"], json!([new_fp.clone()]));
    tokio::time::sleep(Duration::from_millis(150)).await;

    // Old runner (no declaration) cannot verify a new-key-only manifest: the
    // hub refuses before sending runner.upgrade.
    let _legacy =
        connect_runner_with_pubkeys(&hub, "m-legacy-2", &"0".repeat(64), true, None).await;
    let refused: Value = client
        .post(hub.url("/api/v1/machines/m-legacy-2/upgrade-runner"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"mode": "idle"}))
        .send()
        .await
        .expect("legacy upgrade request")
        .json()
        .await
        .expect("legacy upgrade json");
    assert_eq!(refused["error"]["code"], "build_signer_unsupported");

    // Runner declaring only the old key is also refused for the new build.
    let _stale = connect_runner_with_pubkeys(
        &hub,
        "m-stale",
        &"0".repeat(64),
        true,
        Some(vec![old_fp.clone()]),
    )
    .await;
    let refused: Value = client
        .post(hub.url("/api/v1/machines/m-stale/upgrade-runner"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"mode": "idle"}))
        .send()
        .await
        .expect("stale upgrade request")
        .json()
        .await
        .expect("stale upgrade json");
    assert_eq!(refused["error"]["code"], "build_signer_unsupported");

    // Runner declaring the new key receives the new-key-only build.
    let mut rotated_runner = connect_runner_with_pubkeys(
        &hub,
        "m-rotated",
        &"0".repeat(64),
        true,
        Some(vec![new_fp.clone()]),
    )
    .await;
    let done = upgrade_runner_with_frame(&client, &hub, &mut rotated_runner, "m-rotated").await;
    assert_eq!(done["ok"], true, "rotated upgrade should pass: {done}");

    // Upload declaring only the old key while the primary signature is made
    // by the new key is rejected as an inconsistent declaration.
    let archive_bad = b"\x28\xb5\x2f\xfd-bad-declared-archive".to_vec();
    let payload_bad = json!({
        "version": "ota-dual-bad",
        "sha256": hex::encode(Sha256::digest(&archive_bad)),
        "size": archive_bad.len(),
        "package": "tar.zst",
        "files": {
            "berry-runner": {"sha256": "5".repeat(64), "size": 55},
            "berry": {"sha256": "6".repeat(64), "size": 66}
        },
        "otaPubkeys": [old_fp.clone()]
    });
    let header_bad = manifest_header_from_raw(&signed_envelope(&new_pair, &[], payload_bad));
    let rejected = client
        .post(
            hub.url("/api/v1/runner-builds?platform=linux-x64&version=ota-dual-bad&format=tar.zst"),
        )
        .bearer_auth(CLIENT_TOKEN)
        .header("x-berry-ota-manifest", &header_bad)
        .body(archive_bad)
        .send()
        .await
        .expect("upload bad declaration");
    assert_eq!(rejected.status(), reqwest::StatusCode::BAD_REQUEST);
    let rejected: Value = rejected.json().await.expect("bad declaration json");
    assert_eq!(rejected["error"]["code"], "invalid_ota_manifest");
}
