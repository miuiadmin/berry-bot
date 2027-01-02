//! Integration tests for F-01..F-05: file upload/download, chunked upload,
//! blob limits/validation, prompt attachments and scratchlist.
//!
//! Skipped when BERRY_TEST_MYSQL_URL is unset.

mod common;

use std::time::Duration;

use berry_hub::auth::sha256_hex;
use berry_protocol::{BerryEvent, BerryEventPayload, Channel, RunnerEventBatch};
use berry_store::NewFile;
use common::*;
use reqwest::Client;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

fn sha256_bytes(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

const WAIT: Duration = Duration::from_secs(2);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async fn seed_user(db: &TempDb, namespace: &str, username: &str, token: &str) -> String {
    let user = db
        .store
        .create_user(namespace, username, "not-used-hash")
        .await
        .expect("create user");
    db.store
        .create_auth_token(
            "user",
            &user.id,
            Some(namespace),
            &sha256_hex(token),
            "client",
            None,
        )
        .await
        .expect("create user token");
    user.id
}

async fn read_json(resp: reqwest::Response) -> (u16, Value) {
    let status = resp.status().as_u16();
    let bytes = resp.bytes().await.expect("response bytes");
    let value = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap_or(Value::Null)
    };
    (status, value)
}

async fn post_json(
    client: &Client,
    hub: &Hub,
    path: &str,
    body: Value,
    bearer: Option<&str>,
) -> (u16, Value) {
    let mut req = client.post(hub.url(path)).json(&body);
    if let Some(token) = bearer {
        req = req.bearer_auth(token);
    }
    read_json(req.send().await.expect("POST request")).await
}

async fn put_json(
    client: &Client,
    hub: &Hub,
    path: &str,
    body: Value,
    bearer: Option<&str>,
) -> (u16, Value) {
    let mut req = client.put(hub.url(path)).json(&body);
    if let Some(token) = bearer {
        req = req.bearer_auth(token);
    }
    read_json(req.send().await.expect("PUT request")).await
}

async fn get_json(client: &Client, hub: &Hub, path: &str, bearer: Option<&str>) -> (u16, Value) {
    let mut req = client.get(hub.url(path));
    if let Some(token) = bearer {
        req = req.bearer_auth(token);
    }
    read_json(req.send().await.expect("GET request")).await
}

async fn delete_json(client: &Client, hub: &Hub, path: &str, bearer: Option<&str>) -> (u16, Value) {
    let mut req = client.delete(hub.url(path));
    if let Some(token) = bearer {
        req = req.bearer_auth(token);
    }
    read_json(req.send().await.expect("DELETE request")).await
}

fn assert_error(status: u16, body: &Value, expected_status: u16, expected_code: &str) {
    assert_eq!(status, expected_status, "body={body}");
    assert_eq!(body["error"]["code"], expected_code, "body={body}");
}

async fn upload_raw(
    client: &Client,
    hub: &Hub,
    token: Option<&str>,
    path: &str,
    content_type: &str,
    filename_header: Option<&str>,
    body: &[u8],
) -> (u16, Value) {
    let mut req = client
        .post(hub.url(path))
        .header("Content-Type", content_type)
        .body(body.to_vec());
    if let Some(name) = filename_header {
        req = req.header("X-Berry-Filename", name);
    }
    if let Some(token) = token {
        req = req.bearer_auth(token);
    }
    read_json(req.send().await.expect("upload request")).await
}

async fn put_chunk_raw(
    client: &Client,
    hub: &Hub,
    token: Option<&str>,
    upload_id: &str,
    index: &str,
    bytes: &[u8],
) -> (u16, Value) {
    let mut req = client
        .put(hub.url(&format!("/api/v1/files/uploads/{upload_id}/chunks/{index}")))
        .header("Content-Type", "application/octet-stream")
        .body(bytes.to_vec());
    if let Some(token) = token {
        req = req.bearer_auth(token);
    }
    read_json(req.send().await.expect("chunk request")).await
}

async fn create_session_admin(client: &Client, hub: &Hub, body: Value) -> String {
    let (status, resp) = post_json(client, hub, "/api/v1/sessions", body, Some(CLIENT_TOKEN)).await;
    assert!(
        status == 200 || status == 201,
        "create session: {status} {resp}"
    );
    resp["session"]["id"]
        .as_str()
        .expect("session id")
        .to_string()
}

async fn download(client: &Client, hub: &Hub, token: &str, path: &str) -> reqwest::Response {
    client
        .get(hub.url(path))
        .bearer_auth(token)
        .send()
        .await
        .expect("download request")
}

// ---------------------------------------------------------------------------
// F-01 / F-04: simple upload, download headers, dedupe, delete + refcount
// ---------------------------------------------------------------------------

#[tokio::test]
async fn files_upload_download_headers_dedupe_and_delete() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping files_upload_download_headers_dedupe_and_delete: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let client = Client::new();
    let mut config = test_config(None);
    config.blob_dir = fresh_blob_dir("simple");
    let blob_dir = config.blob_dir.clone();
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub");

    // Auth required.
    let (status, body) = get_json(&client, &hub, "/api/v1/files", None).await;
    assert_error(status, &body, 401, "unauthorized");

    // Upload with a percent-encoded UTF-8 filename in X-Berry-Filename.
    let payload = b"png-bytes-1";
    let expected_sha = sha256_bytes(payload);
    let (status, dto) = upload_raw(
        &client,
        &hub,
        Some(CLIENT_TOKEN),
        "/api/v1/files",
        "image/png; charset=binary",
        Some("hello%20%E4%B8%96%E7%95%8C.png"),
        payload,
    )
    .await;
    assert_eq!(status, 201, "upload: {dto}");
    let file_id = dto["fileId"].as_str().expect("fileId").to_string();
    assert!(file_id.starts_with("file_"), "{dto}");
    assert_eq!(dto["filename"], "hello 世界.png");
    assert_eq!(dto["mime"], "image/png");
    assert_eq!(dto["size"], 11);
    assert_eq!(dto["sha256"], expected_sha);
    assert_eq!(dto["status"], "complete");
    assert_eq!(dto["namespace"], "default");
    assert_eq!(dto["url"], format!("/api/v1/files/{file_id}/content"));
    assert!(
        dto.get("userId").is_none(),
        "admin upload has no user id: {dto}"
    );
    assert!(dto.get("sessionId").is_none());
    assert!(dto["createdAt"].as_i64().unwrap() > 0);

    // Blob exists at <root>/<sha[..2]>/<sha>.
    let blob_path = blob_dir.join(&expected_sha[..2]).join(&expected_sha);
    assert!(
        blob_path.exists(),
        "blob missing at {}",
        blob_path.display()
    );

    // Download: bytes + headers.
    let resp = download(&client, &hub, CLIENT_TOKEN, dto["url"].as_str().unwrap()).await;
    assert_eq!(resp.status().as_u16(), 200);
    let headers = resp.headers().clone();
    assert_eq!(headers["content-type"], "image/png");
    assert_eq!(headers["content-length"], "11");
    assert_eq!(headers["x-content-type-options"], "nosniff");
    assert_eq!(headers["etag"], format!("\"{expected_sha}\""));
    let disposition = headers["content-disposition"].to_str().unwrap().to_string();
    assert!(
        disposition.starts_with(
            "attachment; filename=\"hello __.png\"; filename*=UTF-8''hello%20%E4%B8%96%E7%95%8C.png"
        ),
        "unexpected content-disposition: {disposition}"
    );
    assert_eq!(resp.bytes().await.unwrap().as_ref(), payload);

    // ?inline=1 switches to inline disposition (for F-02 media display).
    let resp = download(
        &client,
        &hub,
        CLIENT_TOKEN,
        &format!("/api/v1/files/{file_id}/content?inline=1"),
    )
    .await;
    assert_eq!(resp.status().as_u16(), 200);
    assert!(
        resp.headers()["content-disposition"]
            .to_str()
            .unwrap()
            .starts_with("inline;")
    );

    // GET metadata + list.
    let (status, body) = get_json(
        &client,
        &hub,
        &format!("/api/v1/files/{file_id}"),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(body["file"]["fileId"], file_id);
    let (status, body) = get_json(&client, &hub, "/api/v1/files", Some(CLIENT_TOKEN)).await;
    assert_eq!(status, 200);
    assert_eq!(body["files"].as_array().unwrap().len(), 1);
    assert_eq!(body["files"][0]["fileId"], file_id);

    // Same bytes again (different filename) dedupes onto the same blob.
    let (status, dto2) = upload_raw(
        &client,
        &hub,
        Some(CLIENT_TOKEN),
        "/api/v1/files?filename=copy.png",
        "image/png",
        None,
        payload,
    )
    .await;
    assert_eq!(status, 201, "second upload: {dto2}");
    let file2 = dto2["fileId"].as_str().unwrap().to_string();
    assert_ne!(file2, file_id);
    assert_eq!(dto2["sha256"], expected_sha);
    assert_eq!(dto2["filename"], "copy.png");
    let blob_files: Vec<_> = std::fs::read_dir(blob_dir.join(&expected_sha[..2]))
        .unwrap()
        .filter_map(|e| e.ok())
        .collect();
    assert_eq!(
        blob_files.len(),
        1,
        "dedupe must keep exactly one blob file"
    );

    // List filters: namespace match / mismatch.
    let (status, body) = get_json(
        &client,
        &hub,
        "/api/v1/files?namespace=default",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(body["files"].as_array().unwrap().len(), 2);
    let (status, body) = get_json(
        &client,
        &hub,
        "/api/v1/files?namespace=nope",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200);
    assert!(body["files"].as_array().unwrap().is_empty());

    // Delete first file: blob is still referenced by the second copy.
    let (status, _) = delete_json(
        &client,
        &hub,
        &format!("/api/v1/files/{file_id}"),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 204);
    assert!(
        blob_path.exists(),
        "shared blob must survive while referenced"
    );
    let resp = download(
        &client,
        &hub,
        CLIENT_TOKEN,
        &format!("/api/v1/files/{file2}/content"),
    )
    .await;
    assert_eq!(resp.status().as_u16(), 200);
    assert_eq!(resp.bytes().await.unwrap().as_ref(), payload);

    // Delete second file: refcount hits 0, blob removed, content 404s.
    let (status, _) = delete_json(
        &client,
        &hub,
        &format!("/api/v1/files/{file2}"),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 204);
    assert!(!blob_path.exists(), "unreferenced blob should be removed");
    let resp = download(
        &client,
        &hub,
        CLIENT_TOKEN,
        &format!("/api/v1/files/{file2}/content"),
    )
    .await;
    assert_eq!(resp.status().as_u16(), 404);
    let (status, body) = get_json(
        &client,
        &hub,
        &format!("/api/v1/files/{file_id}"),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_error(status, &body, 404, "file_not_found");
    // Deleting an unknown id -> 404 file_not_found.
    let (status, body) = delete_json(
        &client,
        &hub,
        &format!("/api/v1/files/{file_id}"),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_error(status, &body, 404, "file_not_found");

    // Validation: missing filename, traversal filename, bad MIME, MIME not in
    // the default allow-list.
    let (status, body) = upload_raw(
        &client,
        &hub,
        Some(CLIENT_TOKEN),
        "/api/v1/files",
        "image/png",
        None,
        b"x",
    )
    .await;
    assert_error(status, &body, 400, "invalid_filename");
    let (status, body) = upload_raw(
        &client,
        &hub,
        Some(CLIENT_TOKEN),
        "/api/v1/files?filename=..%2Fevil.txt",
        "image/png",
        None,
        b"x",
    )
    .await;
    assert_error(status, &body, 400, "invalid_filename");
    let (status, body) = upload_raw(
        &client,
        &hub,
        Some(CLIENT_TOKEN),
        "/api/v1/files",
        "image/png",
        Some("..%2Fevil.png"),
        b"x",
    )
    .await;
    assert_error(status, &body, 400, "invalid_filename");
    let (status, body) = upload_raw(
        &client,
        &hub,
        Some(CLIENT_TOKEN),
        "/api/v1/files?filename=a.bin",
        "notamime",
        None,
        b"x",
    )
    .await;
    assert_error(status, &body, 400, "invalid_mime");
    let (status, body) = upload_raw(
        &client,
        &hub,
        Some(CLIENT_TOKEN),
        "/api/v1/files?filename=a.svg",
        "image/svg+xml",
        None,
        b"<svg/>",
    )
    .await;
    assert_error(status, &body, 415, "unsupported_media_type");

    // Unknown / malformed file id -> 404 file_not_found.
    let (status, body) = get_json(
        &client,
        &hub,
        "/api/v1/files/not-a-file-id",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_error(status, &body, 404, "file_not_found");

    hub.abort();
    db.cleanup().await;
}

/// W2-07 / P11: BERRY_BLOB_MAX_TOTAL_BYTES quota reclaims expired unpinned
/// files first, answers 507 blob_quota_exceeded when still full, keeps dedupe
/// free, and /metrics exposes blob bytes + transfer counters.
#[tokio::test]
async fn blob_quota_reclaims_expired_then_507_and_metrics_report_usage() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let client = Client::new();
    let mut config = test_config(None);
    config.blob_dir = fresh_blob_dir("quota");
    config.blob_max_total_bytes = 1000;
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub");

    // Seed a 600-byte blob owned by an already-expired unpinned file row.
    let expired_bytes = vec![9u8; 600];
    let stale = hub
        .state
        .blobs
        .put_bytes(&expired_bytes)
        .await
        .expect("seed expired blob");
    hub.state
        .store
        .insert_file(NewFile {
            id: "file_expired_quota".to_string(),
            namespace: "default".to_string(),
            user_id: None,
            session_id: None,
            filename: "expired.bin".to_string(),
            mime: "application/octet-stream".to_string(),
            size: expired_bytes.len() as i64,
            sha256: stale.sha256,
            purpose: "attachment".to_string(),
            source_machine_id: None,
            title: None,
            expires_at: Some(berry_hub::state::now_ms() - 60_000),
            metadata: None,
        })
        .await
        .expect("seed expired file row");

    // Uploading 600 fresh bytes would exceed 1000; the hub reclaims the expired
    // blob first and accepts the upload.
    let payload = vec![1u8; 600];
    let (status, dto) = upload_raw(
        &client,
        &hub,
        Some(CLIENT_TOKEN),
        "/api/v1/files?filename=fresh.bin",
        "application/octet-stream",
        None,
        &payload,
    )
    .await;
    assert_eq!(status, 201, "upload after expired reclaim: {dto}");
    let (status, body) = get_json(
        &client,
        &hub,
        "/api/v1/files/file_expired_quota",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_error(status, &body, 404, "file_not_found");

    // 600 used + 500 new = 1100 > 1000 with nothing expired -> 507.
    let too_big = vec![2u8; 500];
    let (status, body) = upload_raw(
        &client,
        &hub,
        Some(CLIENT_TOKEN),
        "/api/v1/files?filename=full.bin",
        "application/octet-stream",
        None,
        &too_big,
    )
    .await;
    assert_error(status, &body, 507, "blob_quota_exceeded");
    assert_eq!(body["error"]["limitBytes"], 1000);
    assert_eq!(body["error"]["neededBytes"], 500);

    // Dedupe of the existing 600-byte content consumes no quota and succeeds.
    let (status, dto2) = upload_raw(
        &client,
        &hub,
        Some(CLIENT_TOKEN),
        "/api/v1/files?filename=copy.bin",
        "application/octet-stream",
        None,
        &payload,
    )
    .await;
    assert_eq!(status, 201, "dedupe upload: {dto2}");
    assert_eq!(dto2["sha256"], dto["sha256"]);

    let metrics = client
        .get(hub.url("/metrics"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("GET /metrics")
        .text()
        .await
        .expect("metrics text");
    assert!(
        metrics.contains("berry_hub_blob_bytes_total 600"),
        "metrics should expose live blob bytes: {metrics}"
    );
    let upload_count = metrics
        .lines()
        .find(|line| line.starts_with("berry_hub_file_transfers_total{kind=\"upload\"} "))
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|raw| raw.parse::<u64>().ok())
        .unwrap_or(0);
    assert!(
        upload_count >= 2,
        "two successful uploads should be counted: {metrics}"
    );

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// F-01: size limit + configurable MIME allow-list
// ---------------------------------------------------------------------------

#[tokio::test]
async fn files_upload_size_limit_and_mime_allowlist_config() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping files_upload_size_limit_and_mime_allowlist_config: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let client = Client::new();
    let mut config = test_config(None);
    config.blob_dir = fresh_blob_dir("limits");
    config.max_upload_bytes = 16;
    config.upload_mime_allowlist = vec!["image/png".to_string(), "text/*".to_string()];
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub");

    // Exactly at the limit is accepted.
    let (status, dto) = upload_raw(
        &client,
        &hub,
        Some(CLIENT_TOKEN),
        "/api/v1/files?filename=at.png",
        "image/png",
        None,
        &[b'a'; 16],
    )
    .await;
    assert_eq!(status, 201, "at-limit upload: {dto}");
    assert_eq!(dto["size"], 16);

    // One byte over -> 413 file_too_large.
    let (status, body) = upload_raw(
        &client,
        &hub,
        Some(CLIENT_TOKEN),
        "/api/v1/files?filename=over.png",
        "image/png",
        None,
        &[b'a'; 17],
    )
    .await;
    assert_error(status, &body, 413, "file_too_large");

    // Wildcard `text/*` allows text/plain.
    let (status, dto) = upload_raw(
        &client,
        &hub,
        Some(CLIENT_TOKEN),
        "/api/v1/files?filename=note.txt",
        "text/plain",
        None,
        b"hi",
    )
    .await;
    assert_eq!(status, 201, "text/plain: {dto}");
    assert_eq!(dto["mime"], "text/plain");

    // Not in the custom allow-list -> 415.
    let (status, body) = upload_raw(
        &client,
        &hub,
        Some(CLIENT_TOKEN),
        "/api/v1/files?filename=doc.pdf",
        "application/pdf",
        None,
        b"%PDF",
    )
    .await;
    assert_error(status, &body, 415, "unsupported_media_type");

    // Missing Content-Type defaults to application/octet-stream, which is not
    // in this allow-list -> 415.
    let mut req = client
        .post(hub.url("/api/v1/files?filename=raw.bin"))
        .body(b"raw".to_vec());
    req = req.bearer_auth(CLIENT_TOKEN);
    let (status, body) = read_json(req.send().await.expect("no content type upload")).await;
    assert_error(status, &body, 415, "unsupported_media_type");

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// E-04 parity: namespace isolation + session binding
// ---------------------------------------------------------------------------

#[tokio::test]
async fn files_namespace_isolation_and_session_binding() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping files_namespace_isolation_and_session_binding: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let client = Client::new();
    let mut config = test_config(None);
    config.blob_dir = fresh_blob_dir("ns");
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub");
    let user_a_token = "user-a-files-token";
    let user_b_token = "user-b-files-token";
    let user_a_id = seed_user(&db, "alpha", "alice", user_a_token).await;
    seed_user(&db, "beta", "bob", user_b_token).await;

    let (status, dto) = upload_raw(
        &client,
        &hub,
        Some(user_a_token),
        "/api/v1/files?filename=a.txt",
        "text/plain",
        None,
        b"from alpha",
    )
    .await;
    assert_eq!(status, 201, "user_a upload: {dto}");
    let file_a = dto["fileId"].as_str().unwrap().to_string();
    assert_eq!(dto["namespace"], "alpha");
    assert_eq!(dto["userId"], user_a_id);

    // user_b cannot see/read/delete user_a's file (404, not 403).
    let (status, body) = get_json(
        &client,
        &hub,
        &format!("/api/v1/files/{file_a}"),
        Some(user_b_token),
    )
    .await;
    assert_error(status, &body, 404, "file_not_found");
    let resp = download(
        &client,
        &hub,
        user_b_token,
        &format!("/api/v1/files/{file_a}/content"),
    )
    .await;
    assert_eq!(resp.status().as_u16(), 404);
    let (status, body) = delete_json(
        &client,
        &hub,
        &format!("/api/v1/files/{file_a}"),
        Some(user_b_token),
    )
    .await;
    assert_error(status, &body, 404, "file_not_found");
    let (status, body) = get_json(&client, &hub, "/api/v1/files", Some(user_b_token)).await;
    assert_eq!(status, 200);
    assert!(body["files"].as_array().unwrap().is_empty());

    // user_a sees it.
    let (status, body) = get_json(
        &client,
        &hub,
        &format!("/api/v1/files/{file_a}"),
        Some(user_a_token),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(body["file"]["fileId"], file_a);
    let (status, body) = get_json(&client, &hub, "/api/v1/files", Some(user_a_token)).await;
    assert_eq!(status, 200);
    assert_eq!(body["files"].as_array().unwrap().len(), 1);

    // Users cannot write into another namespace.
    let (status, body) = upload_raw(
        &client,
        &hub,
        Some(user_a_token),
        "/api/v1/files?namespace=beta&filename=x.txt",
        "text/plain",
        None,
        b"x",
    )
    .await;
    assert_error(status, &body, 403, "namespace_forbidden");

    // Admin may target any namespace; users never see other namespaces.
    let (status, dto_b) = upload_raw(
        &client,
        &hub,
        Some(CLIENT_TOKEN),
        "/api/v1/files?namespace=beta&filename=b.txt",
        "text/plain",
        None,
        b"from admin",
    )
    .await;
    assert_eq!(status, 201, "admin beta upload: {dto_b}");
    assert_eq!(dto_b["namespace"], "beta");
    let (status, body) = get_json(&client, &hub, "/api/v1/files", Some(user_a_token)).await;
    assert_eq!(status, 200);
    assert_eq!(
        body["files"].as_array().unwrap().len(),
        1,
        "user_a list pinned to alpha"
    );
    let (status, body) = get_json(
        &client,
        &hub,
        "/api/v1/files?namespace=beta",
        Some(user_a_token),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(
        body["files"].as_array().unwrap().len(),
        1,
        "user list ignores other namespace query"
    );
    assert_eq!(body["files"][0]["namespace"], "alpha");
    let (status, body) = get_json(&client, &hub, "/api/v1/files", Some(CLIENT_TOKEN)).await;
    assert_eq!(status, 200);
    assert_eq!(
        body["files"].as_array().unwrap().len(),
        2,
        "admin sees all namespaces"
    );
    let (status, body) = get_json(
        &client,
        &hub,
        "/api/v1/files?namespace=alpha",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(body["files"].as_array().unwrap().len(), 1);

    // Session binding: upload with ?sessionId= binds the file.
    let session_id = create_session_admin(
        &client,
        &hub,
        json!({"namespace": "alpha", "machineId": "m1"}),
    )
    .await;
    let (status, dto_s) = upload_raw(
        &client,
        &hub,
        Some(user_a_token),
        &format!("/api/v1/files?sessionId={session_id}&filename=s.txt"),
        "text/plain",
        None,
        b"session bound",
    )
    .await;
    assert_eq!(status, 201, "session upload: {dto_s}");
    assert_eq!(dto_s["sessionId"], session_id);
    assert_eq!(dto_s["namespace"], "alpha");
    let file_s = dto_s["fileId"].as_str().unwrap().to_string();

    // List filtered by sessionId.
    let (status, body) = get_json(
        &client,
        &hub,
        &format!("/api/v1/files?sessionId={session_id}"),
        Some(user_a_token),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(body["files"].as_array().unwrap().len(), 1);
    assert_eq!(body["files"][0]["fileId"], file_s);

    // Cross-namespace session is invisible to user_b (404 session_not_found).
    let (status, body) = get_json(
        &client,
        &hub,
        &format!("/api/v1/files?sessionId={session_id}"),
        Some(user_b_token),
    )
    .await;
    assert_error(status, &body, 404, "session_not_found");
    let (status, body) = upload_raw(
        &client,
        &hub,
        Some(user_b_token),
        &format!("/api/v1/files?sessionId={session_id}&filename=x.txt"),
        "text/plain",
        None,
        b"x",
    )
    .await;
    assert_error(status, &body, 404, "session_not_found");

    // user_a deletes own file -> 204.
    let (status, _) = delete_json(
        &client,
        &hub,
        &format!("/api/v1/files/{file_a}"),
        Some(user_a_token),
    )
    .await;
    assert_eq!(status, 204);

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// F-01: chunked upload
// ---------------------------------------------------------------------------

#[tokio::test]
async fn files_chunked_upload_roundtrip_and_errors() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping files_chunked_upload_roundtrip_and_errors: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let client = Client::new();
    let mut config = test_config(None);
    config.blob_dir = fresh_blob_dir("chunked");
    let blob_dir = config.blob_dir.clone();
    config.max_upload_bytes = 64;
    config.upload_chunk_bytes = 4;
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub");
    let user_a_token = "user-a-chunk-token";
    let user_b_token = "user-b-chunk-token";
    seed_user(&db, "alpha", "alice", user_a_token).await;
    seed_user(&db, "beta", "bob", user_b_token).await;

    // Auth required.
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/files/uploads",
        json!({"filename": "a.bin", "mime": "application/octet-stream", "size": 4}),
        None,
    )
    .await;
    assert_error(status, &body, 401, "unauthorized");

    // Init validation.
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/files/uploads",
        json!({"filename": "dir/x.bin", "mime": "application/octet-stream"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_error(status, &body, 400, "invalid_filename");
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/files/uploads",
        json!({"filename": "x.svg", "mime": "image/svg+xml", "size": 4}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_error(status, &body, 415, "unsupported_media_type");
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/files/uploads",
        json!({"filename": "too.bin", "mime": "application/octet-stream", "size": 65}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_error(status, &body, 413, "file_too_large");
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/files/uploads",
        json!({"filename": "neg.bin", "mime": "application/octet-stream", "size": -1}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_error(status, &body, 400, "invalid_request");
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/files/uploads",
        json!({"filename": "sha.bin", "mime": "application/octet-stream", "size": 4, "sha256": "zzz"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_error(status, &body, 400, "invalid_request");

    // Init a 10-byte upload (chunkSize 4 -> 3 chunks).
    let (status, init) = post_json(
        &client,
        &hub,
        "/api/v1/files/uploads",
        json!({"filename": "big.bin", "mime": "application/octet-stream", "size": 10}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 201, "init: {init}");
    let upload_id = init["uploadId"].as_str().unwrap().to_string();
    assert!(upload_id.starts_with("upl_"), "{init}");
    assert_eq!(init["chunkSize"], 4);
    assert_eq!(init["totalChunks"], 3);
    assert_eq!(init["maxUploadBytes"], 64);
    assert_eq!(init["status"], "uploading");

    // Chunk validation: bad index, out of range, wrong size, too large.
    let (status, body) = put_chunk_raw(
        &client,
        &hub,
        Some(CLIENT_TOKEN),
        &upload_id,
        "abc",
        b"AAAA",
    )
    .await;
    assert_error(status, &body, 400, "upload_invalid_chunk");
    let (status, body) =
        put_chunk_raw(&client, &hub, Some(CLIENT_TOKEN), &upload_id, "3", b"AAAA").await;
    assert_error(status, &body, 400, "upload_invalid_chunk");
    let (status, body) =
        put_chunk_raw(&client, &hub, Some(CLIENT_TOKEN), &upload_id, "0", b"AAA").await;
    assert_error(status, &body, 400, "upload_invalid_chunk");
    let (status, body) =
        put_chunk_raw(&client, &hub, Some(CLIENT_TOKEN), &upload_id, "0", b"AAAAA").await;
    assert_error(status, &body, 413, "upload_chunk_too_large");

    // Complete before any chunk -> 409 upload_incomplete.
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/files/uploads/{upload_id}/complete"),
        json!({}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_error(status, &body, 409, "upload_incomplete");

    // Upload all chunks (4 + 4 + 2).
    let (status, c0) =
        put_chunk_raw(&client, &hub, Some(CLIENT_TOKEN), &upload_id, "0", b"AAAA").await;
    assert_eq!(status, 200, "chunk 0: {c0}");
    assert_eq!(c0["chunkIndex"], 0);
    assert_eq!(c0["size"], 4);
    assert_eq!(c0["receivedChunks"], 1);
    assert_eq!(c0["receivedBytes"], 4);
    assert_eq!(c0["totalChunks"], 3);
    let (status, c1) =
        put_chunk_raw(&client, &hub, Some(CLIENT_TOKEN), &upload_id, "1", b"BBBB").await;
    assert_eq!(status, 200, "chunk 1: {c1}");
    assert_eq!(c1["receivedBytes"], 8);
    // Last chunk is smaller (expected 2 bytes).
    let (status, c2) =
        put_chunk_raw(&client, &hub, Some(CLIENT_TOKEN), &upload_id, "2", b"CC").await;
    assert_eq!(status, 200, "chunk 2: {c2}");
    assert_eq!(c2["receivedChunks"], 3);
    assert_eq!(c2["receivedBytes"], 10);
    // Retrying a chunk is idempotent (no double counting).
    let (status, c1_again) =
        put_chunk_raw(&client, &hub, Some(CLIENT_TOKEN), &upload_id, "1", b"BBBB").await;
    assert_eq!(status, 200);
    assert_eq!(c1_again["receivedChunks"], 3);
    assert_eq!(c1_again["receivedBytes"], 10);

    // Complete -> 201 FileDto; content matches the concatenation.
    let (status, dto) = post_json(
        &client,
        &hub,
        &format!("/api/v1/files/uploads/{upload_id}/complete"),
        json!({}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 201, "complete: {dto}");
    let full = b"AAAABBBBCC";
    assert_eq!(dto["size"], 10);
    assert_eq!(dto["sha256"], sha256_bytes(full));
    assert_eq!(dto["filename"], "big.bin");
    assert_eq!(dto["mime"], "application/octet-stream");
    let file_id = dto["fileId"].as_str().unwrap().to_string();
    let resp = download(
        &client,
        &hub,
        CLIENT_TOKEN,
        &format!("/api/v1/files/{file_id}/content"),
    )
    .await;
    assert_eq!(resp.status().as_u16(), 200);
    assert_eq!(resp.bytes().await.unwrap().as_ref(), full);
    assert!(
        !blob_dir.join("uploads").join(&upload_id).exists(),
        "staged chunk dir must be removed after complete"
    );

    // Complete again / abort a completed upload -> 409 upload_conflict.
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/files/uploads/{upload_id}/complete"),
        json!({}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_error(status, &body, 409, "upload_conflict");
    let (status, body) = delete_json(
        &client,
        &hub,
        &format!("/api/v1/files/uploads/{upload_id}"),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_error(status, &body, 409, "upload_conflict");

    // Incomplete upload -> abort -> aborted rejects chunks/complete, abort is
    // idempotent.
    let (status, init2) = post_json(
        &client,
        &hub,
        "/api/v1/files/uploads",
        json!({"filename": "two.bin", "mime": "application/octet-stream", "size": 8}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 201);
    let upload2 = init2["uploadId"].as_str().unwrap().to_string();
    let (status, _) =
        put_chunk_raw(&client, &hub, Some(CLIENT_TOKEN), &upload2, "0", b"ABCD").await;
    assert_eq!(status, 200);
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/files/uploads/{upload2}/complete"),
        json!({}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_error(status, &body, 409, "upload_incomplete");
    let (status, aborted) = delete_json(
        &client,
        &hub,
        &format!("/api/v1/files/uploads/{upload2}"),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "abort: {aborted}");
    assert_eq!(aborted["uploadId"], upload2);
    assert_eq!(aborted["state"], "aborted");
    let (status, body) =
        put_chunk_raw(&client, &hub, Some(CLIENT_TOKEN), &upload2, "1", b"EFGH").await;
    assert_error(status, &body, 409, "upload_aborted");
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/files/uploads/{upload2}/complete"),
        json!({}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_error(status, &body, 409, "upload_aborted");
    let (status, aborted2) = delete_json(
        &client,
        &hub,
        &format!("/api/v1/files/uploads/{upload2}"),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(aborted2["state"], "aborted");

    // Expected sha256 mismatch -> 409 upload_checksum_mismatch; chunks remain
    // so the client can retry.
    let (status, init3) = post_json(
        &client,
        &hub,
        "/api/v1/files/uploads",
        json!({
            "filename": "sum.bin",
            "mime": "application/octet-stream",
            "size": 4,
            "sha256": "0".repeat(64)
        }),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 201, "init3: {init3}");
    let upload3 = init3["uploadId"].as_str().unwrap().to_string();
    let (status, _) =
        put_chunk_raw(&client, &hub, Some(CLIENT_TOKEN), &upload3, "0", b"ZZZZ").await;
    assert_eq!(status, 200);
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/files/uploads/{upload3}/complete"),
        json!({}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_error(status, &body, 409, "upload_checksum_mismatch");
    // Body sha conflicting with init sha -> 400 invalid_request.
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/files/uploads/{upload3}/complete"),
        json!({"sha256": "1".repeat(64)}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_error(status, &body, 400, "invalid_request");
    let (status, _) = delete_json(
        &client,
        &hub,
        &format!("/api/v1/files/uploads/{upload3}"),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200);

    // Complete with sha256 in the body (init had none).
    let (status, init4) = post_json(
        &client,
        &hub,
        "/api/v1/files/uploads",
        json!({"filename": "body-sha.bin", "mime": "application/octet-stream", "size": 4}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 201);
    let upload4 = init4["uploadId"].as_str().unwrap().to_string();
    let (status, _) =
        put_chunk_raw(&client, &hub, Some(CLIENT_TOKEN), &upload4, "0", b"WWWW").await;
    assert_eq!(status, 200);
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/files/uploads/{upload4}/complete"),
        json!({"sha256": "0".repeat(64)}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_error(status, &body, 409, "upload_checksum_mismatch");
    let (status, dto4) = post_json(
        &client,
        &hub,
        &format!("/api/v1/files/uploads/{upload4}/complete"),
        json!({"sha256": sha256_bytes(b"WWWW")}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 201, "complete with body sha: {dto4}");
    assert_eq!(dto4["sha256"], sha256_bytes(b"WWWW"));

    // Unknown-size upload (no `size`): chunks 4 + 2 bytes.
    let (status, init5) = post_json(
        &client,
        &hub,
        "/api/v1/files/uploads",
        json!({"filename": "unknown.bin", "mime": "application/octet-stream"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 201, "init5: {init5}");
    assert!(
        init5.get("totalChunks").is_none(),
        "unknown size omits totalChunks: {init5}"
    );
    let upload5 = init5["uploadId"].as_str().unwrap().to_string();
    let (status, _) =
        put_chunk_raw(&client, &hub, Some(CLIENT_TOKEN), &upload5, "0", b"WXYZ").await;
    assert_eq!(status, 200);
    let (status, _) = put_chunk_raw(&client, &hub, Some(CLIENT_TOKEN), &upload5, "1", b"12").await;
    assert_eq!(status, 200);
    let (status, dto5) = post_json(
        &client,
        &hub,
        &format!("/api/v1/files/uploads/{upload5}/complete"),
        json!({}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 201, "complete unknown size: {dto5}");
    assert_eq!(dto5["size"], 6);
    assert_eq!(dto5["sha256"], sha256_bytes(b"WXYZ12"));

    // Unknown-size upload: non-final chunks must equal chunkSize.
    let (status, init6) = post_json(
        &client,
        &hub,
        "/api/v1/files/uploads",
        json!({"filename": "bad-parts.bin", "mime": "application/octet-stream"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 201);
    let upload6 = init6["uploadId"].as_str().unwrap().to_string();
    let (status, _) = put_chunk_raw(&client, &hub, Some(CLIENT_TOKEN), &upload6, "0", b"12").await;
    assert_eq!(status, 200);
    let (status, _) = put_chunk_raw(&client, &hub, Some(CLIENT_TOKEN), &upload6, "1", b"34").await;
    assert_eq!(status, 200);
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/files/uploads/{upload6}/complete"),
        json!({}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_error(status, &body, 400, "upload_invalid_chunk");

    // Unknown-size uploads are capped at maxUploadBytes while staging chunks.
    let (status, init7) = post_json(
        &client,
        &hub,
        "/api/v1/files/uploads",
        json!({"filename": "cap.bin", "mime": "application/octet-stream"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 201);
    let upload7 = init7["uploadId"].as_str().unwrap().to_string();
    for i in 0..16 {
        let (status, resp) = put_chunk_raw(
            &client,
            &hub,
            Some(CLIENT_TOKEN),
            &upload7,
            &i.to_string(),
            b"ABCD",
        )
        .await;
        assert_eq!(status, 200, "chunk {i}: {resp}");
    }
    let (status, body) =
        put_chunk_raw(&client, &hub, Some(CLIENT_TOKEN), &upload7, "16", b"X").await;
    assert_error(status, &body, 413, "file_too_large");

    // Chunked upload bound to a session via ?sessionId=.
    let session_id = create_session_admin(&client, &hub, json!({"machineId": "m1"})).await;
    let (status, init_s) = post_json(
        &client,
        &hub,
        &format!("/api/v1/files/uploads?sessionId={session_id}"),
        json!({"filename": "sess.bin", "mime": "application/octet-stream", "size": 2}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 201, "init session upload: {init_s}");
    let upload_s = init_s["uploadId"].as_str().unwrap().to_string();
    let (status, _) = put_chunk_raw(&client, &hub, Some(CLIENT_TOKEN), &upload_s, "0", b"OK").await;
    assert_eq!(status, 200);
    let (status, dto_s) = post_json(
        &client,
        &hub,
        &format!("/api/v1/files/uploads/{upload_s}/complete"),
        json!({}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 201, "complete session upload: {dto_s}");
    assert_eq!(dto_s["sessionId"], session_id);

    // Cross-namespace upload access: 404 upload_not_found.
    let (status, init_b) = post_json(
        &client,
        &hub,
        "/api/v1/files/uploads",
        json!({"filename": "beta.bin", "mime": "application/octet-stream", "size": 4}),
        Some(user_b_token),
    )
    .await;
    assert_eq!(status, 201, "user_b init: {init_b}");
    assert_eq!(init_b["status"], "uploading");
    let upload_b = init_b["uploadId"].as_str().unwrap().to_string();
    let (status, body) =
        put_chunk_raw(&client, &hub, Some(user_a_token), &upload_b, "0", b"BETA").await;
    assert_error(status, &body, 404, "upload_not_found");
    let (status, body) = delete_json(
        &client,
        &hub,
        &format!("/api/v1/files/uploads/{upload_b}"),
        Some(user_a_token),
    )
    .await;
    assert_error(status, &body, 404, "upload_not_found");
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/files/uploads/{upload_b}/complete"),
        json!({}),
        Some(user_a_token),
    )
    .await;
    assert_error(status, &body, 404, "upload_not_found");
    // Owner can still finish it.
    let (status, _) =
        put_chunk_raw(&client, &hub, Some(user_b_token), &upload_b, "0", b"BETA").await;
    assert_eq!(status, 200);
    let (status, dto_b) = post_json(
        &client,
        &hub,
        &format!("/api/v1/files/uploads/{upload_b}/complete"),
        json!({}),
        Some(user_b_token),
    )
    .await;
    assert_eq!(status, 201, "user_b complete: {dto_b}");
    assert_eq!(dto_b["namespace"], "beta");

    // Unknown upload id -> 404 upload_not_found.
    let (status, body) =
        put_chunk_raw(&client, &hub, Some(CLIENT_TOKEN), "upl_missing", "0", b"x").await;
    assert_error(status, &body, 404, "upload_not_found");

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// F-05: prompt attachments validation, binding, dispatch + message projection
// ---------------------------------------------------------------------------

async fn upload_text_file(
    client: &Client,
    hub: &Hub,
    token: &str,
    filename: &str,
    body: &[u8],
) -> String {
    let (status, dto) = upload_raw(
        client,
        hub,
        Some(token),
        &format!("/api/v1/files?filename={filename}"),
        "text/plain",
        None,
        body,
    )
    .await;
    assert_eq!(status, 201, "upload {filename}: {dto}");
    dto["fileId"].as_str().unwrap().to_string()
}

#[tokio::test]
async fn prompt_attachments_validate_bind_and_dispatch() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping prompt_attachments_validate_bind_and_dispatch: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let client = Client::new();
    let mut config = test_config(None);
    config.blob_dir = fresh_blob_dir("attachments");
    config.max_attachments_per_prompt = 2;
    config.max_attachment_bytes_per_prompt = 10;
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub");
    let mut runner = connect_runner(&hub, "m1").await;
    let session_id = create_session_admin(&client, &hub, json!({"machineId": "m1"})).await;

    let file1 = upload_text_file(&client, &hub, CLIENT_TOKEN, "a.txt", b"aaaa").await;
    let file2 = upload_text_file(&client, &hub, CLIENT_TOKEN, "b.txt", b"bbbb").await;
    let file3 = upload_text_file(&client, &hub, CLIENT_TOKEN, "c.txt", b"cccccc").await;
    let file4 = upload_text_file(&client, &hub, CLIENT_TOKEN, "d.txt", b"dddddddd").await;

    // Too many attachments (3 > 2).
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/prompt"),
        json!({
            "prompt": "too many",
            "attachments": [{"fileId": file1}, {"fileId": file2}, {"fileId": file3}]
        }),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_error(status, &body, 400, "too_many_attachments");

    // Unknown / malformed attachment id -> 404 file_not_found.
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/prompt"),
        json!({"prompt": "missing", "attachments": [{"fileId": "file_ffffffffffffffff"}]}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_error(status, &body, 404, "file_not_found");
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/prompt"),
        json!({"prompt": "empty", "attachments": [{"fileId": ""}]}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_error(status, &body, 404, "file_not_found");

    // Total attachment size cap (4 + 8 = 12 > 10) -> 400 attachments_too_large.
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/prompt"),
        json!({
            "prompt": "big total",
            "attachments": [{"fileId": file1}, {"fileId": file4}]
        }),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_error(status, &body, 400, "attachments_too_large");
    // Rejected validation must not bind any file to the session.
    let (status, body) = get_json(
        &client,
        &hub,
        &format!("/api/v1/files/{file4}"),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200);
    assert!(
        body["file"].get("sessionId").is_none(),
        "rejected prompt must not bind: {body}"
    );

    // Cross-namespace file -> 404 file_not_found.
    let user_b_token = "user-b-attach-token";
    seed_user(&db, "beta", "bob", user_b_token).await;
    let beta_file = upload_text_file(&client, &hub, user_b_token, "beta.txt", b"beta").await;
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/prompt"),
        json!({"prompt": "cross ns", "attachments": [{"fileId": beta_file}]}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_error(status, &body, 404, "file_not_found");

    // Valid prompt with attachment: dispatched, enriched metadata sent to the
    // runner, file bound to the session, message projection carries it.
    let (status, resp) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/prompt"),
        json!({
            "prompt": "see attached",
            "clientMessageId": "cm-att-1",
            "attachments": [{"fileId": file1, "filename": "spoofed-name"}]
        }),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 202, "prompt: {resp}");
    assert_eq!(resp["state"], "dispatched");
    let cmd = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("hub.command.prompt");
    let params = &cmd["params"];
    assert_eq!(params["prompt"], "see attached");
    let atts = params["attachments"]
        .as_array()
        .expect("attachments in command");
    assert_eq!(atts.len(), 1);
    assert_eq!(atts[0]["fileId"], file1);
    assert_eq!(
        atts[0]["filename"], "a.txt",
        "hub metadata wins over client-supplied"
    );
    assert_eq!(atts[0]["mime"], "text/plain");
    assert_eq!(atts[0]["size"], 4);

    let (status, body) = get_json(
        &client,
        &hub,
        &format!("/api/v1/files/{file1}"),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(
        body["file"]["sessionId"], session_id,
        "prompt must bind file to session"
    );

    let (status, msgs) = get_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/messages?limit=20"),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200);
    let user_msg = msgs["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["content"]["text"] == "see attached")
        .unwrap_or_else(|| panic!("user message with attachments not found: {msgs}"));
    assert_eq!(user_msg["content"]["type"], "text");
    assert_eq!(user_msg["content"]["attachments"][0]["fileId"], file1);
    assert_eq!(user_msg["content"]["attachments"][0]["filename"], "a.txt");
    assert_eq!(user_msg["content"]["attachments"][0]["mime"], "text/plain");
    assert_eq!(user_msg["content"]["attachments"][0]["size"], 4);

    // Plain prompt (fresh session, no active turn) still dispatches without
    // an `attachments` key.
    let session2 = create_session_admin(&client, &hub, json!({"machineId": "m1"})).await;
    let (status, resp) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session2}/prompt"),
        json!({"prompt": "plain", "clientMessageId": "cm-plain-1"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 202, "plain prompt: {resp}");
    let cmd_plain = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("plain hub.command.prompt");
    assert!(
        cmd_plain["params"].get("attachments").is_none(),
        "no attachments key when absent: {cmd_plain}"
    );

    // A file bound to another session cannot be attached to a second session.
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session2}/prompt"),
        json!({"prompt": "wrong session", "attachments": [{"fileId": file1}]}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_error(status, &body, 400, "invalid_attachment");

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// F-05: queued prompt preserves attachments through dispatch
// ---------------------------------------------------------------------------

fn turn_started(event_id: &str, session_id: &str, turn_id: &str) -> BerryEvent {
    let mut ev = BerryEvent::new(
        event_id,
        session_id,
        Channel::State,
        BerryEventPayload::TurnStarted {
            trigger: Some("user_prompt".into()),
            started_modes: None,
            model: None,
            attempt: None,
        },
    );
    ev.turn_id = Some(turn_id.to_string());
    ev.timestamp = 1_700_000_000_000;
    ev
}

fn turn_ended(event_id: &str, session_id: &str, turn_id: &str, outcome: &str) -> BerryEvent {
    let mut ev = BerryEvent::new(
        event_id,
        session_id,
        Channel::State,
        BerryEventPayload::TurnEnded {
            outcome: outcome.to_string(),
            stop_reason: Some("end_turn".into()),
            num_turns: Some(1),
            duration_ms: Some(10),
            error: None,

            error_id: None,
            error_kind: None,
            exit_code: None,
            signal: None,
        },
    );
    ev.turn_id = Some(turn_id.to_string());
    ev.timestamp = 1_700_000_000_100;
    ev
}

#[tokio::test]
async fn queued_prompt_with_attachments_dispatches_with_metadata() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping queued_prompt_with_attachments_dispatches_with_metadata: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let client = Client::new();
    let mut config = test_config(None);
    config.blob_dir = fresh_blob_dir("queued-att");
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub");
    let mut runner = connect_runner(&hub, "m1").await;
    let session_id = create_session_admin(&client, &hub, json!({"machineId": "m1"})).await;
    let file_id = upload_text_file(&client, &hub, CLIENT_TOKEN, "q.txt", b"queued").await;

    // First prompt dispatches immediately (installs the active placeholder).
    let (status, resp) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/prompt"),
        json!({"prompt": "first", "clientMessageId": "cm-q1"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 202);
    assert_eq!(resp["state"], "dispatched");
    let first_cmd = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("first hub.command.prompt");
    assert_eq!(first_cmd["params"]["prompt"], "first");

    // Second prompt (with attachment) queues behind the active turn.
    let (status, resp) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/prompt"),
        json!({
            "prompt": "second with attachment",
            "clientMessageId": "cm-q2",
            "attachments": [{"fileId": file_id}]
        }),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 202, "queued prompt: {resp}");
    assert_eq!(resp["state"], "queued");

    // Queued user message projection already carries the enriched attachments.
    let (status, msgs) = get_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/messages?limit=20"),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200);
    let queued_msg = msgs["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["content"]["text"] == "second with attachment")
        .unwrap_or_else(|| panic!("queued user message not found: {msgs}"));
    assert_eq!(queued_msg["content"]["attachments"][0]["fileId"], file_id);
    assert_eq!(queued_msg["content"]["attachments"][0]["filename"], "q.txt");
    assert_eq!(
        queued_msg["content"]["attachments"][0]["mime"],
        "text/plain"
    );
    assert_eq!(queued_msg["content"]["attachments"][0]["size"], 6);
    let (status, body) = get_json(
        &client,
        &hub,
        &format!("/api/v1/files/{file_id}"),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(body["file"]["sessionId"], session_id);

    // Turn lifecycle ends the active turn -> queued prompt is dispatched with
    // its persisted attachments.
    let batch = RunnerEventBatch {
        events: vec![
            turn_started("evt-q-start", &session_id, "turn-q1"),
            turn_ended("evt-q-end", &session_id, "turn-q1", "completed"),
        ],
    };
    let frame = json!({
        "id": "ev-batch-1",
        "method": "runner.event",
        "params": serde_json::to_value(batch).unwrap()
    });
    send_json(&mut runner, &frame).await;
    let ack = recv_response(&mut runner, "ev-batch-1", WAIT)
        .await
        .expect("runner.event ack");
    assert!(ack.get("error").is_none(), "runner.event error: {ack}");
    let queued_cmd = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("queued hub.command.prompt");
    assert_eq!(queued_cmd["params"]["prompt"], "second with attachment");
    let atts = queued_cmd["params"]["attachments"]
        .as_array()
        .expect("queued command attachments");
    assert_eq!(atts.len(), 1);
    assert_eq!(atts[0]["fileId"], file_id);
    assert_eq!(atts[0]["filename"], "q.txt");
    assert_eq!(atts[0]["mime"], "text/plain");
    assert_eq!(atts[0]["size"], 6);

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// F-03: scratchlist
// ---------------------------------------------------------------------------

#[tokio::test]
async fn scratchlist_crud_attachments_and_isolation() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping scratchlist_crud_attachments_and_isolation: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let client = Client::new();
    let mut config = test_config(None);
    config.blob_dir = fresh_blob_dir("scratchlist");
    config.max_scratchlist_attachments = 1;
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub");
    let user_a_token = "user-a-scratch-token";
    let user_b_token = "user-b-scratch-token";
    seed_user(&db, "alpha", "alice", user_a_token).await;
    seed_user(&db, "beta", "bob", user_b_token).await;
    let session_id = create_session_admin(
        &client,
        &hub,
        json!({"namespace": "alpha", "machineId": "m1"}),
    )
    .await;

    // Auth + initial state.
    let (status, body) = get_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/scratchlist"),
        None,
    )
    .await;
    assert_error(status, &body, 401, "unauthorized");
    let (status, body) = get_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/scratchlist"),
        Some(user_a_token),
    )
    .await;
    assert_eq!(status, 200);
    assert!(
        body["scratchlist"].is_null(),
        "empty scratchlist is null: {body}"
    );

    // Cross-namespace isolation: user_b gets 404 session_not_found.
    let (status, body) = get_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/scratchlist"),
        Some(user_b_token),
    )
    .await;
    assert_error(status, &body, 404, "session_not_found");
    let (status, body) = put_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/scratchlist"),
        json!({"content": "hack"}),
        Some(user_b_token),
    )
    .await;
    assert_error(status, &body, 404, "session_not_found");

    // Upload files: alpha unbound, beta unbound, alpha bound to another session.
    let file1 = upload_text_file(&client, &hub, user_a_token, "a.txt", b"12345").await;
    let file2 = upload_text_file(&client, &hub, user_a_token, "b.txt", b"67890").await;
    let beta_file = upload_text_file(&client, &hub, user_b_token, "beta.txt", b"beta").await;
    let session2 = create_session_admin(
        &client,
        &hub,
        json!({"namespace": "alpha", "machineId": "m1"}),
    )
    .await;
    let (status, dto_s2) = upload_raw(
        &client,
        &hub,
        Some(user_a_token),
        &format!("/api/v1/files?sessionId={session2}&filename=s2.txt"),
        "text/plain",
        None,
        b"other",
    )
    .await;
    assert_eq!(status, 201, "session2 upload: {dto_s2}");
    let file_other_session = dto_s2["fileId"].as_str().unwrap().to_string();

    // PUT with an attachment: validated, enriched and bound to the session.
    let (status, body) = put_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/scratchlist"),
        json!({"content": "draft one", "attachments": [{"fileId": file1}]}),
        Some(user_a_token),
    )
    .await;
    assert_eq!(status, 200, "put scratchlist: {body}");
    let sl = &body["scratchlist"];
    assert_eq!(sl["sessionId"], session_id);
    assert_eq!(sl["namespace"], "alpha");
    assert_eq!(sl["content"], "draft one");
    assert_eq!(sl["attachments"][0]["fileId"], file1);
    assert_eq!(sl["attachments"][0]["filename"], "a.txt");
    assert_eq!(sl["attachments"][0]["mime"], "text/plain");
    assert_eq!(sl["attachments"][0]["size"], 5);
    assert!(sl["updatedAt"].as_i64().unwrap() > 0);
    // Attachment bound to the session.
    let (status, file_resp) = get_json(
        &client,
        &hub,
        &format!("/api/v1/files/{file1}"),
        Some(user_a_token),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(file_resp["file"]["sessionId"], session_id);

    // GET returns the persisted scratchlist.
    let (status, body) = get_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/scratchlist"),
        Some(user_a_token),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(body["scratchlist"]["content"], "draft one");
    assert_eq!(body["scratchlist"]["attachments"][0]["fileId"], file1);

    // PUT replaces the singleton content & attachments.
    let (status, body) = put_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/scratchlist"),
        json!({"content": "draft two"}),
        Some(user_a_token),
    )
    .await;
    assert_eq!(status, 200, "second put: {body}");
    assert_eq!(body["scratchlist"]["content"], "draft two");
    assert!(
        body["scratchlist"]["attachments"]
            .as_array()
            .unwrap()
            .is_empty()
    );

    // Too many attachments (2 > 1).
    let (status, body) = put_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/scratchlist"),
        json!({"content": "x", "attachments": [{"fileId": file1}, {"fileId": file2}]}),
        Some(user_a_token),
    )
    .await;
    assert_error(status, &body, 400, "too_many_attachments");

    // Cross-namespace attachment -> 404 file_not_found.
    let (status, body) = put_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/scratchlist"),
        json!({"content": "x", "attachments": [{"fileId": beta_file}]}),
        Some(user_a_token),
    )
    .await;
    assert_error(status, &body, 404, "file_not_found");

    // Attachment bound to another session -> 400 invalid_attachment.
    let (status, body) = put_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/scratchlist"),
        json!({"content": "x", "attachments": [{"fileId": file_other_session}]}),
        Some(user_a_token),
    )
    .await;
    assert_error(status, &body, 400, "invalid_attachment");

    // Unknown attachment file -> 404 file_not_found.
    let (status, body) = put_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/scratchlist"),
        json!({"content": "x", "attachments": [{"fileId": "file_ffffffffffffffff"}]}),
        Some(user_a_token),
    )
    .await;
    assert_error(status, &body, 404, "file_not_found");

    // Content over 256 KiB -> 400 invalid_request.
    let long = "a".repeat(256 * 1024 + 1);
    let (status, body) = put_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/scratchlist"),
        json!({"content": long}),
        Some(user_a_token),
    )
    .await;
    assert_error(status, &body, 400, "invalid_request");

    hub.abort();
    db.cleanup().await;
}

/// 2.2-W2-07 / P11: HTTP 206 Range download, short-lived download ticket and
/// cross-namespace 404 isolation.
#[tokio::test]
async fn download_ticket_range_206_and_cross_namespace_404() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping download_ticket_range_206_and_cross_namespace_404: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let client = Client::new();
    let mut config = test_config(None);
    config.blob_dir = fresh_blob_dir("range_ticket");
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub");
    let token_a = "range-ticket-user-a";
    let token_b = "range-ticket-user-b";
    seed_user(&db, "ns-a", "alice", token_a).await;
    seed_user(&db, "ns-b", "bob", token_b).await;

    let payload: Vec<u8> = (0..1024u32).map(|i| (i % 251) as u8).collect();
    let (status, dto) = upload_raw(
        &client,
        &hub,
        Some(token_a),
        "/api/v1/files",
        "application/pdf",
        Some("range.pdf"),
        &payload,
    )
    .await;
    assert_eq!(status, 201, "upload as ns-a: {dto}");
    let file_id = dto["fileId"].as_str().expect("fileId").to_string();
    let content_path = format!("/api/v1/files/{file_id}/content");

    // Range: bytes=10-19 -> 206 + Content-Range + exact slice.
    let resp = client
        .get(hub.url(&content_path))
        .bearer_auth(token_a)
        .header("Range", "bytes=10-19")
        .send()
        .await
        .expect("range request");
    assert_eq!(resp.status().as_u16(), 206);
    assert_eq!(resp.headers()["content-range"], "bytes 10-19/1024");
    assert_eq!(resp.headers()["accept-ranges"], "bytes");
    assert_eq!(resp.headers()["content-length"], "10");
    assert_eq!(resp.bytes().await.unwrap().as_ref(), &payload[10..20]);

    // Open-ended range and unsatisfiable range.
    let resp = client
        .get(hub.url(&content_path))
        .bearer_auth(token_a)
        .header("Range", "bytes=1000-")
        .send()
        .await
        .expect("open range request");
    assert_eq!(resp.status().as_u16(), 206);
    assert_eq!(resp.bytes().await.unwrap().as_ref(), &payload[1000..]);
    let resp = client
        .get(hub.url(&content_path))
        .bearer_auth(token_a)
        .header("Range", "bytes=5000-5001")
        .send()
        .await
        .expect("bad range request");
    assert_eq!(resp.status().as_u16(), 416);

    // Cross-namespace bearer and ticket minting both see 404.
    let (status, body) = get_json(&client, &hub, &content_path, Some(token_b)).await;
    assert_error(status, &body, 404, "file_not_found");
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/files/{file_id}/download-ticket"),
        json!({}),
        Some(token_b),
    )
    .await;
    assert_error(status, &body, 404, "file_not_found");

    // Mint a short-lived ticket and stream without a bearer header.
    let (status, ticket_body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/files/{file_id}/download-ticket"),
        json!({}),
        Some(token_a),
    )
    .await;
    assert_eq!(status, 200, "ticket: {ticket_body}");
    let ticket = ticket_body["ticket"].as_str().expect("ticket").to_string();
    let download_url = ticket_body["downloadUrl"].as_str().expect("downloadUrl");
    assert!(
        download_url.contains(&format!("ticket={ticket}")),
        "{ticket_body}"
    );
    let resp = client
        .get(hub.url(download_url))
        .send()
        .await
        .expect("ticket download");
    assert_eq!(resp.status().as_u16(), 200);
    assert_eq!(resp.bytes().await.unwrap().as_ref(), payload.as_slice());
    // Tampered/unknown ticket without bearer is 401.
    let resp = client
        .get(hub.url(&format!(
            "/api/v1/files/{file_id}/content?ticket=dlk_tampered"
        )))
        .send()
        .await
        .expect("tampered ticket");
    assert_eq!(resp.status().as_u16(), 401);

    hub.abort();
    db.cleanup().await;
}

/// 2.2-W2-07 / P11 Phase 3: `file_share_links` lifecycle — scoped creation,
/// one-time token (hash-only at rest), public streaming download with Range,
/// download cap, revoke, expiry, cross-namespace 404 and audit trail.
#[tokio::test]
async fn file_share_links_lifecycle_scope_audit_and_public_download() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping file_share_links_lifecycle_scope_audit_and_public_download: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let client = Client::new();
    let mut config = test_config(None);
    config.blob_dir = fresh_blob_dir("share_links");
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub");
    let token_a = "share-user-a";
    let token_b = "share-user-b";
    seed_user(&db, "ns-a", "alice", token_a).await;
    seed_user(&db, "ns-b", "bob", token_b).await;

    let payload: Vec<u8> = (0..4096u32).map(|i| (i % 251) as u8).collect();
    let (status, dto) = upload_raw(
        &client,
        &hub,
        Some(token_a),
        "/api/v1/files",
        "application/pdf",
        Some("report.pdf"),
        &payload,
    )
    .await;
    assert_eq!(status, 201, "upload as ns-a: {dto}");
    let file_id = dto["fileId"].as_str().expect("fileId").to_string();
    let share_base = format!("/api/v1/files/{file_id}");

    // Auth required and cross-namespace isolation (404, no existence leak).
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("{share_base}/share"),
        json!({}),
        None,
    )
    .await;
    assert_error(status, &body, 401, "unauthorized");
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("{share_base}/share"),
        json!({}),
        Some(token_b),
    )
    .await;
    assert_error(status, &body, 404, "file_not_found");
    let (status, body) = get_json(
        &client,
        &hub,
        &format!("{share_base}/shares"),
        Some(token_b),
    )
    .await;
    assert_error(status, &body, 404, "file_not_found");
    let (status, body) = get_json(
        &client,
        &hub,
        &format!("{share_base}/share-audit"),
        Some(token_b),
    )
    .await;
    assert_error(status, &body, 404, "file_not_found");

    // Scope limits rejected at creation.
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("{share_base}/share"),
        json!({"expiresInSeconds": 0}),
        Some(token_a),
    )
    .await;
    assert_error(status, &body, 400, "invalid_share_ttl");
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("{share_base}/share"),
        json!({"expiresInSeconds": 7 * 24 * 60 * 60 + 1}),
        Some(token_a),
    )
    .await;
    assert_error(status, &body, 400, "invalid_share_ttl");
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("{share_base}/share"),
        json!({"maxDownloads": 0}),
        Some(token_a),
    )
    .await;
    assert_error(status, &body, 400, "invalid_max_downloads");

    // Default TTL is 24h; the plaintext token is returned once and only its
    // SHA-256 hash is persisted.
    let before = berry_hub::state::now_ms();
    let (status, created) = post_json(
        &client,
        &hub,
        &format!("{share_base}/share"),
        json!({}),
        Some(token_a),
    )
    .await;
    assert_eq!(status, 200, "create share: {created}");
    let default_share_id = created["share"]["id"]
        .as_str()
        .expect("share id")
        .to_string();
    assert!(default_share_id.starts_with("fshr_"), "{created}");
    let default_expires = created["share"]["expiresAt"].as_i64().expect("expiresAt");
    assert!(
        default_expires >= before + 24 * 60 * 60 * 1000 - 5_000
            && default_expires <= before + 24 * 60 * 60 * 1000 + 5_000,
        "default share ttl should be 24h: {created}"
    );
    assert_eq!(created["share"]["status"], "active");
    let stored = db
        .store
        .get_file_share_link(&default_share_id)
        .await
        .expect("store share")
        .expect("share row");
    let default_token = created["token"].as_str().expect("token").to_string();
    assert!(default_token.starts_with("shr_"), "{created}");
    assert_eq!(stored.token_hash, sha256_hex(&default_token));
    assert_ne!(stored.token_hash, default_token);
    assert_eq!(created["url"], format!("/s/{default_token}"));

    // Listing never carries the token or its hash.
    let (status, listed) = get_json(
        &client,
        &hub,
        &format!("{share_base}/shares"),
        Some(token_a),
    )
    .await;
    assert_eq!(status, 200, "list shares: {listed}");
    let shares = listed["shares"].as_array().expect("shares array");
    assert_eq!(shares.len(), 1, "{listed}");
    assert_eq!(shares[0]["id"], default_share_id);
    assert!(shares[0].get("token").is_none(), "{listed}");
    assert!(shares[0].get("tokenHash").is_none(), "{listed}");
    assert!(!listed.to_string().contains(&default_token), "{listed}");
    assert!(!listed.to_string().contains(&stored.token_hash), "{listed}");

    // Public download (no bearer) streams bytes with attachment headers.
    let resp = client
        .get(hub.url(&format!("/s/{default_token}")))
        .send()
        .await
        .expect("public share download");
    assert_eq!(resp.status().as_u16(), 200);
    assert_eq!(resp.headers()["accept-ranges"], "bytes");
    let disposition = resp.headers()["content-disposition"].to_str().unwrap();
    assert!(disposition.starts_with("attachment;"), "{disposition}");
    assert_eq!(resp.bytes().await.unwrap().as_ref(), payload.as_slice());

    // Unknown/tampered token is 404.
    let (status, body) = get_json(&client, &hub, "/s/shr_tampered", None).await;
    assert_error(status, &body, 404, "share_not_found");

    // Range 206 works through the public share link too.
    let resp = client
        .get(hub.url(&format!("/s/{default_token}")))
        .header("Range", "bytes=10-19")
        .send()
        .await
        .expect("share range download");
    assert_eq!(resp.status().as_u16(), 206);
    assert_eq!(resp.headers()["content-range"], "bytes 10-19/4096");
    assert_eq!(resp.bytes().await.unwrap().as_ref(), &payload[10..20]);

    // Download cap: maxDownloads=2 allows two responses, the third is 410.
    let (status, capped) = post_json(
        &client,
        &hub,
        &format!("{share_base}/share"),
        json!({"expiresInSeconds": 3600, "maxDownloads": 2}),
        Some(token_a),
    )
    .await;
    assert_eq!(status, 200, "create capped share: {capped}");
    assert_eq!(capped["share"]["maxDownloads"], 2);
    let capped_id = capped["share"]["id"]
        .as_str()
        .expect("share id")
        .to_string();
    let capped_token = capped["token"].as_str().expect("token").to_string();
    for attempt in 0..2 {
        let resp = client
            .get(hub.url(&format!("/s/{capped_token}")))
            .send()
            .await
            .expect("capped download");
        assert_eq!(resp.status().as_u16(), 200, "download attempt {attempt}");
        assert_eq!(resp.bytes().await.unwrap().len(), payload.len());
    }
    let (status, body) = get_json(&client, &hub, &format!("/s/{capped_token}"), None).await;
    assert_error(status, &body, 410, "share_exhausted");
    let capped_row = db
        .store
        .get_file_share_link(&capped_id)
        .await
        .expect("fetch capped share")
        .expect("capped share row");
    assert_eq!(capped_row.download_count, 2);

    // Revoke: 410 afterwards, idempotent repeat, wrong file/share -> 404.
    let (status, revoked) = delete_json(
        &client,
        &hub,
        &format!("{share_base}/share/{capped_id}"),
        Some(token_a),
    )
    .await;
    assert_eq!(status, 200, "revoke share: {revoked}");
    assert!(revoked["share"]["revokedAt"].is_number(), "{revoked}");
    assert_eq!(revoked["share"]["status"], "revoked");
    let (status, body) = get_json(&client, &hub, &format!("/s/{capped_token}"), None).await;
    assert_error(status, &body, 410, "share_revoked");
    let (status, again) = delete_json(
        &client,
        &hub,
        &format!("{share_base}/share/{capped_id}"),
        Some(token_a),
    )
    .await;
    assert_eq!(status, 200, "repeat revoke: {again}");
    assert_eq!(again["share"]["revokedAt"], revoked["share"]["revokedAt"]);
    let (status, body) = delete_json(
        &client,
        &hub,
        &format!("{share_base}/share/{capped_id}"),
        Some(token_b),
    )
    .await;
    assert_error(status, &body, 404, "file_not_found");
    let (status, body) = delete_json(
        &client,
        &hub,
        &format!("{share_base}/share/fshr_missing"),
        Some(token_a),
    )
    .await;
    assert_error(status, &body, 404, "share_not_found");

    // Expired share link (inserted directly) -> 410 share_expired.
    let expired_token = "shr_expired_fixture";
    db.store
        .insert_file_share_link(berry_store::NewFileShareLink {
            id: "fshr_expired_fixture".to_string(),
            file_id: file_id.clone(),
            namespace: "ns-a".to_string(),
            created_by_user_id: None,
            token_hash: sha256_hex(expired_token),
            expires_at: berry_hub::state::now_ms() - 5_000,
            max_downloads: None,
        })
        .await
        .expect("insert expired share");
    let (status, body) = get_json(&client, &hub, &format!("/s/{expired_token}"), None).await;
    assert_error(status, &body, 410, "share_expired");

    // A share never outlives the file's own expiry (`ttlSeconds=600`).
    let (status, short_dto) = upload_raw(
        &client,
        &hub,
        Some(token_a),
        "/api/v1/files?ttlSeconds=600",
        "text/plain",
        Some("short.txt"),
        b"short-lived",
    )
    .await;
    assert_eq!(status, 201, "short-lived upload: {short_dto}");
    let short_id = short_dto["fileId"].as_str().expect("fileId").to_string();
    let (status, short_share) = post_json(
        &client,
        &hub,
        &format!("/api/v1/files/{short_id}/share"),
        json!({}),
        Some(token_a),
    )
    .await;
    assert_eq!(status, 200, "short-lived share: {short_share}");
    let file_expires = short_dto["expiresAt"].as_i64().expect("file expiresAt");
    let share_expires = short_share["share"]["expiresAt"]
        .as_i64()
        .expect("share expiresAt");
    assert!(
        share_expires <= file_expires,
        "share expiry {share_expires} must not exceed file expiry {file_expires}"
    );

    // Audit trail: create / download / revoke rows for this file, no token.
    let (status, audit) = get_json(
        &client,
        &hub,
        &format!("{share_base}/share-audit?limit=50"),
        Some(token_a),
    )
    .await;
    assert_eq!(status, 200, "share audit: {audit}");
    let entries = audit["entries"].as_array().expect("audit entries");
    for action in [
        "file.share.create",
        "file.share.download",
        "file.share.revoke",
    ] {
        assert!(
            entries.iter().any(|entry| entry["action"] == action),
            "missing audit action {action}: {audit}"
        );
    }
    for entry in entries {
        assert_eq!(entry["target"], format!("file:{file_id}"));
    }
    assert!(!audit.to_string().contains(&default_token), "{audit}");
    assert!(!audit.to_string().contains(&capped_token), "{audit}");
    // Admin hub audit endpoint sees the same share rows.
    let (status, hub_audit) = get_json(
        &client,
        &hub,
        "/api/v1/hub/audit?limit=200",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "hub audit: {hub_audit}");
    let all = hub_audit["entries"].as_array().expect("hub audit entries");
    assert!(
        all.iter()
            .any(|entry| entry["action"] == "file.share.create"
                && entry["target"] == format!("file:{file_id}")),
        "hub audit should include share create: {hub_audit}"
    );

    // Deleting the file makes its still-active links 404 file_not_found.
    let (status, body) = delete_json(
        &client,
        &hub,
        &format!("/api/v1/files/{file_id}"),
        Some(token_a),
    )
    .await;
    assert!(
        status == 204 || status == 200,
        "delete file: {status} {body}"
    );
    let (status, body) = get_json(&client, &hub, &format!("/s/{default_token}"), None).await;
    assert_error(status, &body, 404, "file_not_found");

    hub.abort();
    db.cleanup().await;
}
