//! Real-process A/B switch test: berry-hub + berry-shim supervising a real
//! berry-bot runtime (slot-a) while a long mock-agent turn is running; a candidate
//! in slot-b is cut over, the old generation finishes its turn and exits, and
//! new traffic runs on the new active generation.

use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use berry_e2e::{
    CLIENT_TOKEN, RUNNER_TOKEN, TempDb, free_port, locate_binaries, recv_json, send_json,
    spawn_hub, spawn_hub_with_env, wait_health, ws_connect,
};
use ring::rand::SystemRandom;
use ring::signature::{Ed25519KeyPair, KeyPair};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::Row;

fn scratch_dir(tag: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    // Keep the socket path below sockaddr_un's ~104 byte limit on macOS.
    let base = if Path::new("/tmp").is_dir() {
        PathBuf::from("/tmp")
    } else {
        std::env::temp_dir()
    };
    let dir = base.join(format!("berry-e2e-ab-{tag}-{}-{nanos}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("create scratch dir");
    dir
}

fn clean_command(program: &Path) -> Command {
    let mut command = Command::new(program);
    for (name, _) in std::env::vars_os() {
        if name.to_string_lossy().starts_with("BERRY_") {
            command.env_remove(name);
        }
    }
    command
}

/// Kill the shim with SIGTERM so it shuts its slot children down, then SIGKILL.
struct ShimGuard {
    child: Child,
    root: PathBuf,
    state_dir: PathBuf,
}

impl Drop for ShimGuard {
    fn drop(&mut self) {
        let pid = self.child.id();
        let _ = Command::new("kill")
            .args(["-TERM", &pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        for _ in 0..30 {
            if let Ok(Some(_)) = self.child.try_wait() {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.root);
        let _ = std::fs::remove_dir_all(&self.state_dir);
        if let Some(parent) = self.root.parent() {
            let _ = std::fs::remove_dir_all(parent);
        }
    }
}

fn shim_install(shim: &Path, runner: &Path, root: &Path) {
    let out = Command::new(shim)
        .args([
            "install",
            runner.to_str().expect("runner path"),
            "--root",
            root.to_str().expect("root path"),
        ])
        .output()
        .expect("run berry-shim install");
    assert!(
        out.status.success(),
        "berry-shim install failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
}

fn write_slot_b(bot: &Path, root: &Path) {
    let dir = root.join("slots").join("slot-b");
    std::fs::create_dir_all(&dir).expect("slot-b dir");
    std::fs::copy(bot, dir.join("berry-bot")).expect("copy berry-bot into slot-b");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(
            dir.join("berry-bot"),
            std::fs::Permissions::from_mode(0o755),
        )
        .expect("chmod slot-b berry-bot");
    }
    let manifest = json!({"slot": "b", "installedAtMs": 1});
    std::fs::write(
        dir.join("manifest.json"),
        serde_json::to_string_pretty(&manifest).unwrap(),
    )
    .expect("slot-b manifest");
}

fn stage_candidate_state(root: &Path) {
    let path = root.join("slot-state.json");
    let mut state: Value =
        serde_json::from_str(&std::fs::read_to_string(&path).expect("read slot-state"))
            .expect("parse slot-state");
    state["candidateSlot"] = json!("b");
    state["candidateGeneration"] = json!(2);
    state["phase"] = json!("candidate_booting");
    state["confirmed"] = json!(false);
    state["candidateBootAttempts"] = json!(1);
    state["lastGoodSlot"] = json!("a");
    state["lastGoodGeneration"] = json!(1);
    std::fs::write(&path, serde_json::to_string_pretty(&state).unwrap()).expect("write slot-state");
}

fn send_shim_command(root: &Path, command: Value) -> Option<String> {
    #[cfg(unix)]
    {
        let socket = root.join("shim.sock");
        let mut stream = std::os::unix::net::UnixStream::connect(&socket).ok()?;
        let mut line = serde_json::to_string(&command).ok()?;
        line.push('\n');
        stream.write_all(line.as_bytes()).ok()?;
        let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
        let mut reader = BufReader::new(stream);
        let mut reply = String::new();
        let _ = reader.read_line(&mut reply);
        Some(reply)
    }
    #[cfg(not(unix))]
    {
        let _ = (root, command);
        None
    }
}

async fn wait_shim_socket(root: &Path) {
    for _ in 0..200 {
        if root.join("shim.sock").exists() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("shim socket never appeared");
}

async fn wait_machine_online(http: &reqwest::Client, base_http: &str, machine: &str) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(60);
    loop {
        if let Ok(resp) = http
            .get(format!("{base_http}/api/v1/machines"))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            && let Ok(body) = resp.json::<Value>().await
            && body["machines"].as_array().is_some_and(|list| {
                list.iter()
                    .any(|m| m["id"] == machine && m["onlineState"] == "online")
            })
        {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "machine {machine} never became online"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

async fn active_generation(db_url: &str, machine: &str) -> Option<u64> {
    let pool = sqlx::MySqlPool::connect(db_url).await.ok()?;
    let row = sqlx::query(
        "SELECT CAST(JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.activeGeneration')) AS SIGNED) AS gen \
         FROM machines WHERE id = ?",
    )
    .bind(machine)
    .fetch_optional(&pool)
    .await
    .ok()??;
    let generation: Option<i64> = row.try_get("gen").ok().flatten();
    generation.and_then(|value| u64::try_from(value).ok())
}

async fn wait_active_generation(db_url: &str, machine: &str, expected: u64) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    loop {
        if active_generation(db_url, machine).await == Some(expected) {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "active generation never became {expected} (last {:?})",
            active_generation(db_url, machine).await
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

async fn create_session(http: &reqwest::Client, base_http: &str, machine: &str) -> String {
    let resp = http
        .post(format!("{base_http}/api/v1/sessions"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"machineId": machine, "agent": "mock", "tag": "ab-e2e"}))
        .send()
        .await
        .expect("POST sessions");
    assert!(
        resp.status().is_success(),
        "create session {}",
        resp.status()
    );
    let body: Value = resp.json().await.expect("session json");
    body["session"]["id"]
        .as_str()
        .expect("session id")
        .to_string()
}

async fn prompt_session(http: &reqwest::Client, base_http: &str, sid: &str, text: &str) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    loop {
        let resp = http
            .post(format!("{base_http}/api/v1/sessions/{sid}/prompt"))
            .bearer_auth(CLIENT_TOKEN)
            .json(&json!({"prompt": text, "clientMessageId": format!("cm-{text}-{sid}")}))
            .send()
            .await
            .expect("POST prompt");
        if resp.status().is_success() || resp.status() == reqwest::StatusCode::ACCEPTED {
            return;
        }
        assert_eq!(
            resp.status(),
            reqwest::StatusCode::CONFLICT,
            "unexpected prompt status {}",
            resp.status()
        );
        assert!(
            tokio::time::Instant::now() < deadline,
            "prompt never dispatched"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

async fn subscribe(ws: &mut berry_e2e::Ws, sid: &str, id: &str) -> Vec<Value> {
    send_json(
        ws,
        &json!({"id": id, "method": "client.subscribe", "params": {"sessionId": sid}}),
    )
    .await;
    // Events of sessions already subscribed on this socket keep arriving
    // while the hub answers the new subscribe. Return them instead of
    // dropping them: a turn that ends during this window still has to be
    // seen by `wait_turn_ended`.
    let mut events = Vec::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        assert!(!remaining.is_zero(), "no hub.subscribed for {sid}");
        let Some(frame) = recv_json(ws, remaining).await else {
            panic!("ws closed while subscribing to {sid}");
        };
        if frame["method"] == "hub.subscribed" {
            return events;
        }
        if frame["method"] == "hub.event" {
            events.push(frame);
        }
    }
}

async fn wait_turn_started(ws: &mut berry_e2e::Ws, sid: &str) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        assert!(!remaining.is_zero(), "turn.started never arrived for {sid}");
        let Some(frame) = recv_json(ws, remaining).await else {
            panic!("ws closed before turn.started for {sid}");
        };
        if frame["method"] == "hub.event"
            && frame["params"]["event"]["sessionId"] == sid
            && frame["params"]["event"]["payload"]["type"] == "turn.started"
        {
            return;
        }
    }
}

fn record_turn_end(frame: &Value, sids: &[&str], completed: &mut Vec<String>) {
    if frame["method"] != "hub.event" {
        return;
    }
    let event = &frame["params"]["event"];
    if event["payload"]["type"] != "turn.ended" {
        return;
    }
    let Some(sid) = event["sessionId"].as_str() else {
        return;
    };
    if sids.contains(&sid) && !completed.iter().any(|seen| seen == sid) {
        assert_eq!(
            event["payload"]["outcome"], "completed",
            "turn ended non-completed for {sid}: {event}"
        );
        completed.push(sid.to_string());
    }
}

async fn wait_turn_ended(ws: &mut berry_e2e::Ws, sids: &[&str], completed: &mut Vec<String>) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(90);
    while completed.len() < sids.len() {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        assert!(
            !remaining.is_zero(),
            "turns did not end; completed={completed:?} sids={sids:?}"
        );
        let Some(frame) = recv_json(ws, remaining).await else {
            panic!("ws closed with completed={completed:?}");
        };
        record_turn_end(&frame, sids, completed);
    }
}

async fn gateway_listening(root: &Path, generation: u64) -> Option<String> {
    let port_file = root
        .join("run")
        .join(format!("gen-{generation}"))
        .join("gateway.port");
    let addr = std::fs::read_to_string(port_file).ok()?.trim().to_string();
    if addr.is_empty() {
        return None;
    }
    match tokio::net::TcpStream::connect(&addr).await {
        Ok(_) => Some(addr),
        Err(_) => None,
    }
}

fn runner_platform() -> String {
    let os = match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    };
    let arch = match std::env::consts::ARCH {
        "aarch64" => "arm64",
        "x86_64" => "x64",
        other => other,
    };
    format!("{os}-{arch}")
}

#[tokio::test]
async fn bad_signed_tar_zst_package_is_rejected_and_active_slot_stays_up() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let Some(bins) = locate_binaries() else {
        eprintln!("skip: binaries not built; run `cargo build --workspace` first");
        db.cleanup().await;
        return;
    };
    let shim_bin = bins.runner.with_file_name("berry-shim");
    if !shim_bin.exists() || !bins.bot.exists() {
        eprintln!("skip: berry-shim or berry-bot binary not built");
        db.cleanup().await;
        return;
    }
    let port = free_port();
    let work = scratch_dir("badsig");
    std::fs::create_dir_all(&work).expect("work dir");
    let keypair = Ed25519KeyPair::generate_pkcs8(&SystemRandom::new()).expect("pkcs8");
    let keypair = Ed25519KeyPair::from_pkcs8(keypair.as_ref()).expect("keypair");
    let spki = [
        &[
            0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
        ][..],
        keypair.public_key().as_ref(),
    ]
    .concat();
    let public_key_path = work.join("ota-test-public.pem");
    std::fs::write(
        &public_key_path,
        format!(
            "-----BEGIN PUBLIC KEY-----\n{}\n-----END PUBLIC KEY-----\n",
            base64::engine::general_purpose::STANDARD.encode(spki)
        ),
    )
    .expect("write ota public key");
    let _hub = spawn_hub_with_env(
        &bins,
        port,
        &db.url,
        &[(
            "BERRY_OTA_PUBLIC_KEY_FILES",
            public_key_path.to_str().expect("utf8 path"),
        )],
    );
    let base_http = format!("http://127.0.0.1:{port}");
    wait_health(&base_http, Duration::from_secs(90))
        .await
        .expect("hub healthy");

    let root = work.join("runtime");
    let state_dir = work.join("state");
    std::fs::create_dir_all(&state_dir).expect("state dir");
    shim_install(&shim_bin, &bins.bot, &root);
    let machine = "m-ab-badsig";
    let hub_url = format!("ws://127.0.0.1:{port}/ws/v1/runner");
    let mock_spec = format!("mock:{}", bins.mock_agent.display());
    let mut shim = clean_command(&shim_bin);
    shim.args([
        "--root",
        root.to_str().unwrap(),
        "run",
        "--hub",
        &hub_url,
        "--token",
        RUNNER_TOKEN,
        "--machine-id",
        machine,
        "--agent",
        &mock_spec,
        "--heartbeat-ms",
        "1000",
        "--state-dir",
        state_dir.to_str().unwrap(),
    ])
    .env("RUST_LOG", "warn")
    .env("BERRY_AB_CONFIRM_MS", "500")
    .env("BERRY_RUNNER_MODEL_GATEWAY_BIND", "127.0.0.1:0")
    .stdin(Stdio::null())
    .stdout(Stdio::null())
    .stderr(Stdio::inherit());
    let child = shim.spawn().expect("spawn berry-shim");
    let _guard = ShimGuard {
        child,
        root: root.clone(),
        state_dir: state_dir.clone(),
    };
    wait_shim_socket(&root).await;
    let http = reqwest::Client::new();
    wait_machine_online(&http, &base_http, machine).await;
    wait_active_generation(&db.url, machine, 1).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(gateway_listening(&root, 1).await.is_some());

    // A structurally valid tar.zst package signed by a test key the Hub
    // trusts (BERRY_OTA_PUBLIC_KEY_FILES): the upload binding is accepted,
    // but the real runner only declares its embedded release key in
    // `capabilities.otaPubkeys`, so the Hub's W2-02 signer-compatibility
    // gate refuses to send `runner.upgrade` at all. Active A is untouched.
    let archive = b"\x28\xb5\x2f\xfdbad-signature-package".to_vec();
    let archive_sha = hex::encode(Sha256::digest(&archive));
    let runner_sha = "1".repeat(64);
    let payload = json!({
        "version": "bad-signed-v1",
        "sha256": archive_sha,
        "size": archive.len(),
        "package": "tar.zst",
        "files": {
            "berry-bot": {"sha256": runner_sha, "size": 10}
        }
    });
    let payload_text = payload.to_string();
    let signature = keypair.sign(payload_text.as_bytes());
    let envelope = json!({
        "payload": payload_text,
        "signature": base64::engine::general_purpose::STANDARD.encode(signature.as_ref())
    })
    .to_string();
    let manifest_header = base64::engine::general_purpose::STANDARD.encode(envelope.as_bytes());
    let upload = http
        .post(format!(
            "{base_http}/api/v1/runner-builds?platform={}&version=bad-signed-v1&format=tar.zst",
            runner_platform()
        ))
        .bearer_auth(CLIENT_TOKEN)
        .header("x-berry-ota-manifest", manifest_header)
        .body(archive)
        .send()
        .await
        .expect("upload bad-signature package");
    let upload_status = upload.status();
    if upload_status != reqwest::StatusCode::CREATED {
        let text = upload.text().await.unwrap_or_default();
        panic!("upload failed ({upload_status}): {text}");
    }
    let uploaded: Value = upload.json().await.expect("upload json");
    assert_eq!(uploaded["packageFormat"], "tar.zst");
    assert_eq!(uploaded["sha256"], runner_sha);

    let upgrade = http
        .post(format!(
            "{base_http}/api/v1/machines/{machine}/upgrade-runner"
        ))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"mode": "idle"}))
        .send()
        .await
        .expect("POST upgrade-runner");
    assert_eq!(upgrade.status(), reqwest::StatusCode::CONFLICT);
    let refusal: Value = upgrade.json().await.expect("upgrade error json");
    assert_eq!(
        refusal["error"]["code"], "build_signer_unsupported",
        "hub should refuse a build whose signer the runner does not declare: {refusal}"
    );

    // Active A was never touched: still online on generation 1, no candidate
    // staged, dynamic gateway keeps serving.
    wait_machine_online(&http, &base_http, machine).await;
    assert_eq!(active_generation(&db.url, machine).await, Some(1));
    let slot_state: Value = serde_json::from_str(
        &std::fs::read_to_string(root.join("slot-state.json")).expect("slot-state"),
    )
    .expect("slot-state json");
    assert_eq!(slot_state["activeSlot"], "a");
    assert_eq!(slot_state["activeGeneration"], 1);
    assert!(slot_state.get("candidateSlot").is_none() || slot_state["candidateSlot"].is_null());
    assert!(gateway_listening(&root, 1).await.is_some());
    db.cleanup().await;
}

#[tokio::test]
async fn real_runner_ab_candidate_cutover_keeps_inflight_turn_and_retires_old_slot() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let Some(bins) = locate_binaries() else {
        eprintln!("skip: binaries not built; run `cargo build --workspace` first");
        db.cleanup().await;
        return;
    };
    let shim_bin = bins.runner.with_file_name("berry-shim");
    if !shim_bin.exists() || !bins.bot.exists() {
        eprintln!("skip: berry-shim or berry-bot binary not built");
        db.cleanup().await;
        return;
    }

    let port = free_port();
    let _hub = spawn_hub(&bins, port, &db.url);
    let base_http = format!("http://127.0.0.1:{port}");
    wait_health(&base_http, Duration::from_secs(90))
        .await
        .expect("hub healthy");

    let work = scratch_dir("work");
    let root = work.join("runtime");
    let state_dir = work.join("state");
    std::fs::create_dir_all(&state_dir).expect("state dir");
    shim_install(&shim_bin, &bins.bot, &root);
    write_slot_b(&bins.bot, &root);

    let machine = "m-ab-e2e";
    let hub_url = format!("ws://127.0.0.1:{port}/ws/v1/runner");
    let mock_spec = format!("mock:{} --delay-ms 500", bins.mock_agent.display());
    let shim = clean_command(&shim_bin);
    let mut shim = shim;
    shim.args([
        "--root",
        root.to_str().unwrap(),
        "run",
        "--hub",
        &hub_url,
        "--token",
        RUNNER_TOKEN,
        "--machine-id",
        machine,
        "--agent",
        &mock_spec,
        "--heartbeat-ms",
        "1000",
        "--state-dir",
        state_dir.to_str().unwrap(),
    ])
    .env("RUST_LOG", "warn")
    .env("BERRY_AB_CONFIRM_MS", "500")
    .env("BERRY_RUNNER_MODEL_GATEWAY_BIND", "127.0.0.1:0")
    .stdin(Stdio::null())
    .stdout(Stdio::null())
    .stderr(Stdio::inherit());
    let child = shim.spawn().expect("spawn berry-shim");
    let _guard = ShimGuard {
        child,
        root: root.clone(),
        state_dir: state_dir.clone(),
    };

    wait_shim_socket(&root).await;
    let http = reqwest::Client::new();
    wait_machine_online(&http, &base_http, machine).await;
    wait_active_generation(&db.url, machine, 1).await;
    // Let the runner's spool-drained hello settle before prompting.
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(
        gateway_listening(&root, 1).await.is_some(),
        "slot-a dynamic gateway port must be listening"
    );

    // Start a long turn on active A.
    let sid1 = create_session(&http, &base_http, machine).await;
    let ws_url = format!("ws://127.0.0.1:{port}/ws/v1/client?token={CLIENT_TOKEN}");
    let mut client_ws = ws_connect(&ws_url).await;
    let _ = subscribe(&mut client_ws, &sid1, "sub-1").await;
    prompt_session(&http, &base_http, &sid1, "long-turn-a").await;
    wait_turn_started(&mut client_ws, &sid1).await;

    // Stage slot-b as candidate generation 2 and ask the shim to boot it.
    stage_candidate_state(&root);
    let reply = send_shim_command(
        &root,
        json!({"cmd": "stage_ready", "slot": "b", "generation": 2}),
    );
    assert!(
        reply
            .as_deref()
            .is_some_and(|text| text.contains("\"ok\":true")),
        "shim did not accept stage_ready: {reply:?}"
    );

    // Cutover: Hub promotes B only after its gateway ACK; A keeps its turn.
    wait_active_generation(&db.url, machine, 2).await;
    assert!(
        gateway_listening(&root, 2).await.is_some(),
        "slot-b dynamic gateway port must be listening after cutover"
    );

    // New session after cutover is served by active B.
    let sid2 = create_session(&http, &base_http, machine).await;
    let pending_events = subscribe(&mut client_ws, &sid2, "sub-2").await;
    prompt_session(&http, &base_http, &sid2, "turn-b").await;

    let mut completed = Vec::new();
    for frame in &pending_events {
        record_turn_end(frame, &[sid1.as_str(), sid2.as_str()], &mut completed);
    }
    wait_turn_ended(
        &mut client_ws,
        &[sid1.as_str(), sid2.as_str()],
        &mut completed,
    )
    .await;
    assert_eq!(completed.len(), 2);

    // Confirmation window elapsed: slot-state persisted confirmed active b.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let state: Value = serde_json::from_str(
            &std::fs::read_to_string(root.join("slot-state.json")).expect("slot-state"),
        )
        .expect("slot-state json");
        if state["confirmed"] == true
            && state["activeSlot"] == "b"
            && state["activeGeneration"] == 2
        {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "slot-state never confirmed b/2: {state}"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    // Once A's in-flight turn ended and drained, slot-a's gateway closes while
    // B stays online for the machine.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    while gateway_listening(&root, 1).await.is_some() {
        assert!(
            tokio::time::Instant::now() < deadline,
            "retiring slot-a did not exit after its drained turn"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(
        gateway_listening(&root, 2).await.is_some(),
        "new active slot-b must stay serving"
    );
    assert_eq!(active_generation(&db.url, machine).await, Some(2));
    wait_machine_online(&http, &base_http, machine).await;
    db.cleanup().await;
}

#[tokio::test]
async fn bad_candidate_is_retried_twice_then_rolled_back_without_disrupting_active() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let Some(bins) = locate_binaries() else {
        eprintln!("skip: binaries not built; run `cargo build --workspace` first");
        db.cleanup().await;
        return;
    };
    let shim_bin = bins.runner.with_file_name("berry-shim");
    if !shim_bin.exists() || !bins.bot.exists() {
        eprintln!("skip: berry-shim or berry-bot binary not built");
        db.cleanup().await;
        return;
    }

    let port = free_port();
    let _hub = spawn_hub(&bins, port, &db.url);
    let base_http = format!("http://127.0.0.1:{port}");
    wait_health(&base_http, Duration::from_secs(90))
        .await
        .expect("hub healthy");

    let work = scratch_dir("rollback");
    let root = work.join("runtime");
    let state_dir = work.join("state");
    std::fs::create_dir_all(&state_dir).expect("state dir");
    shim_install(&shim_bin, &bins.bot, &root);
    // Slot-b is a deliberately broken build that exits immediately.
    let bad_dir = root.join("slots").join("slot-b");
    std::fs::create_dir_all(&bad_dir).expect("slot-b dir");
    let bad_bin = bad_dir.join("berry-bot");
    std::fs::write(&bad_bin, b"#!/bin/sh\nexit 1\n").expect("write broken slot-b");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&bad_bin, std::fs::Permissions::from_mode(0o755))
            .expect("chmod broken slot-b");
    }
    std::fs::write(
        bad_dir.join("manifest.json"),
        serde_json::to_string_pretty(&json!({"slot": "b", "installedAtMs": 1})).unwrap(),
    )
    .expect("slot-b manifest");

    let machine = "m-ab-rollback";
    let hub_url = format!("ws://127.0.0.1:{port}/ws/v1/runner");
    let mock_spec = format!("mock:{}", bins.mock_agent.display());
    let mut shim = clean_command(&shim_bin);
    shim.args([
        "--root",
        root.to_str().unwrap(),
        "run",
        "--hub",
        &hub_url,
        "--token",
        RUNNER_TOKEN,
        "--machine-id",
        machine,
        "--agent",
        &mock_spec,
        "--heartbeat-ms",
        "1000",
        "--state-dir",
        state_dir.to_str().unwrap(),
    ])
    .env("RUST_LOG", "warn")
    .env("BERRY_AB_CONFIRM_MS", "500")
    .env("BERRY_RUNNER_MODEL_GATEWAY_BIND", "127.0.0.1:0")
    .stdin(Stdio::null())
    .stdout(Stdio::null())
    .stderr(Stdio::inherit());
    let child = shim.spawn().expect("spawn berry-shim");
    let _guard = ShimGuard {
        child,
        root: root.clone(),
        state_dir: state_dir.clone(),
    };

    wait_shim_socket(&root).await;
    let http = reqwest::Client::new();
    wait_machine_online(&http, &base_http, machine).await;
    wait_active_generation(&db.url, machine, 1).await;
    tokio::time::sleep(Duration::from_millis(300)).await;

    stage_candidate_state(&root);
    let reply = send_shim_command(
        &root,
        json!({"cmd": "stage_ready", "slot": "b", "generation": 2}),
    );
    assert!(
        reply
            .as_deref()
            .is_some_and(|text| text.contains("\"ok\":true")),
        "shim did not accept stage_ready: {reply:?}"
    );

    // Two boot attempts, then shim rolls slot-state back to lastGoodSlot a.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    let state = loop {
        let state: Value = serde_json::from_str(
            &std::fs::read_to_string(root.join("slot-state.json")).expect("slot-state"),
        )
        .expect("slot-state json");
        if state["activeSlot"] == "a"
            && state["activeGeneration"] == 1
            && state["phase"] == "idle"
            && state["confirmed"] == true
            && state["lastRollbackReason"]
                .as_str()
                .is_some_and(|reason| reason.contains("candidate_exited_before_confirmation"))
        {
            break state;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "broken candidate was not rolled back: {state}"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    };
    assert_eq!(state["candidateBootAttempts"], 2);
    assert_eq!(active_generation(&db.url, machine).await, Some(1));

    // Active A was never disturbed: it still serves new turns.
    let sid = create_session(&http, &base_http, machine).await;
    let ws_url = format!("ws://127.0.0.1:{port}/ws/v1/client?token={CLIENT_TOKEN}");
    let mut client_ws = ws_connect(&ws_url).await;
    let _ = subscribe(&mut client_ws, &sid, "sub-1").await;
    prompt_session(&http, &base_http, &sid, "after-rollback").await;
    let mut completed = Vec::new();
    wait_turn_ended(&mut client_ws, &[sid.as_str()], &mut completed).await;
    assert_eq!(completed.len(), 1);
    assert!(
        gateway_listening(&root, 1).await.is_some(),
        "active slot-a must stay serving after rollback"
    );
    assert!(
        !root.join("run").join("gen-2").exists() || gateway_listening(&root, 2).await.is_none(),
        "broken candidate gateway must not be serving"
    );
    db.cleanup().await;
}
