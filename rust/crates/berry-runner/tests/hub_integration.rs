use std::path::Path;
use std::time::Duration;

use berry_protocol::protocol::methods;
use berry_protocol::{
    AnyFrame, BerryEvent, BerryEventPayload, CancelCommandParams, Channel, Origin,
    PromptCommandParams, PromptSession, RespondPermissionParams, RespondQuestionParams,
    RpcNotification, RpcResponse, RunnerCommandReceipt, RunnerEventBatch, RunnerHello,
    RunnerSessionStateParams,
};
use berry_runner::RunnerConfig;
use berry_runner::config::PermissionMode;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::Message;
use tokio_util::sync::CancellationToken;

fn mock_agent_path() -> String {
    if let Some(path) = option_env!("CARGO_BIN_EXE_berry-test-mock-agent")
        && Path::new(path).exists()
    {
        return path.to_string();
    }
    let exe = std::env::current_exe().expect("current exe");
    let deps = exe.parent().expect("deps dir");
    let debug = deps.parent().expect("debug dir");
    let candidate = debug.join("berry-test-mock-agent");
    assert!(
        candidate.exists(),
        "mock agent binary not found at {} (run `cargo build --bins -p berry-runner` first)",
        candidate.display()
    );
    candidate.to_string_lossy().to_string()
}

fn mock_codex_path() -> String {
    if let Some(path) = option_env!("CARGO_BIN_EXE_berry-test-mock-codex")
        && Path::new(path).exists()
    {
        return path.to_string();
    }
    let exe = std::env::current_exe().expect("current exe");
    let deps = exe.parent().expect("deps dir");
    let debug = deps.parent().expect("debug dir");
    let candidate = debug.join("berry-test-mock-codex");
    assert!(
        candidate.exists(),
        "mock codex binary not found at {} (run `cargo build --bins -p berry-runner` first)",
        candidate.display()
    );
    candidate.to_string_lossy().to_string()
}

fn mock_pi_path() -> String {
    if let Some(path) = option_env!("CARGO_BIN_EXE_berry-test-mock-pi")
        && Path::new(path).exists()
    {
        return path.to_string();
    }
    let exe = std::env::current_exe().expect("current exe");
    let deps = exe.parent().expect("deps dir");
    let debug = deps.parent().expect("debug dir");
    let candidate = debug.join("berry-test-mock-pi");
    assert!(
        candidate.exists(),
        "mock pi binary not found at {} (run `cargo build --bins -p berry-runner` first)",
        candidate.display()
    );
    candidate.to_string_lossy().to_string()
}

#[derive(Default)]
struct HubResult {
    hello: Option<RunnerHello>,
    events: Vec<BerryEvent>,
    receipts: Vec<RunnerCommandReceipt>,
    /// Receipts the runner sent on taking a command, before the turn ran.
    accepted_receipts: Vec<RunnerCommandReceipt>,
    heartbeats: Vec<Value>,
    /// Every native session id the runner handed up (`runner.session.state`).
    session_states: Vec<RunnerSessionStateParams>,
}

/// The hub's answer to a runner's `runner.session.state` — it keeps the id,
/// or with `refuse` says it could not — and a record of what was handed up;
/// `None` when the frame is not such a request. The fake hubs call it
/// wherever they read a frame in a collect loop, before anything else.
fn answer_session_state(frame: &AnyFrame, result: &mut HubResult, refuse: bool) -> Option<String> {
    if frame.method.as_deref() != Some(methods::RUNNER_SESSION_STATE) {
        return None;
    }
    let params: RunnerSessionStateParams =
        serde_json::from_value(frame.params.clone().unwrap_or(Value::Null))
            .expect("RunnerSessionStateParams");
    result.session_states.push(params);
    let answer = if refuse {
        json!({"id": frame.id, "error": {"code": "store_error", "message": "the disk is full"}})
    } else {
        json!({"id": frame.id, "result": {"ok": true, "key": "mockSessionId"}})
    };
    Some(answer.to_string())
}

struct ReceivedFrame {
    method: String,
    params: Value,
}

/// Scripted behavior for the fake hub.
#[derive(Clone, Copy, Default)]
struct HubBehavior {
    /// Send `hub.command.cancel` right after `turn.started`.
    cancel_after_started: bool,
    /// When set, answer each `permission.requested` with
    /// `hub.command.respond_permission` selecting this option id.
    permission_choice: Option<&'static str>,
    /// When set, answer each `question.requested` with
    /// `hub.command.respond_question`: `"decline"` sends no answers; any
    /// other value sends `{"choice":"A"}`.
    question_answer: Option<&'static str>,
}

/// Serve a fake hub on `listener`:
/// 1. accept one runner connection
/// 2. read `runner.hello` and reply with a HubWelcome-shaped result
/// 3. wait for at least one heartbeat
/// 4. send `hub.command.prompt` for `cmd-1`
/// 5. if `cancel_after_started`, send `hub.command.cancel` right after the
///    runner's `turn.started` event
/// 6. if `permission_choice` is set, reply to each `permission.requested`
///    event with `hub.command.respond_permission`
/// 7. keep reading runner notifications until the `cmd-1` receipt arrives
async fn fake_hub(listener: TcpListener, behavior: HubBehavior) -> HubResult {
    let (tcp, _) = listener.accept().await.expect("accept runner");
    let ws = tokio_tungstenite::accept_async(tcp)
        .await
        .expect("ws handshake");
    let (mut sink, mut stream) = ws.split();

    let mut result = HubResult::default();
    let mut cancel_sent = false;

    // 1-3: handshake, wait for a heartbeat, collect heartbeats.
    let setup = async {
        loop {
            let msg = stream.next().await.expect("ws frame").expect("ws frame ok");
            let text = match msg {
                Message::Text(t) => t.to_string(),
                _ => continue,
            };
            let frame: AnyFrame = match serde_json::from_str(&text) {
                Ok(f) => f,
                Err(_) => continue,
            };
            match frame.method.as_deref() {
                Some(m) if m == methods::RUNNER_HELLO => {
                    let id = frame.id.clone().expect("hello id");
                    assert_eq!(id, "hello-1");
                    let hello: RunnerHello =
                        serde_json::from_value(frame.params.clone().unwrap_or(Value::Null))
                            .expect("RunnerHello params");
                    result.hello = Some(hello);
                    let resp = RpcResponse {
                        id,
                        result: Some(json!({
                            "hubVersion": "test",
                            "protocolVersion": 1,
                            "apiVersion": 1
                        })),
                        error: None,
                    };
                    sink.send(Message::Text(serde_json::to_string(&resp).unwrap().into()))
                        .await
                        .unwrap();
                }
                Some(m) if m == methods::RUNNER_HEARTBEAT => {
                    let params = frame.params.clone().unwrap_or(Value::Null);
                    result.heartbeats.push(params);
                    // After the first heartbeat, send the prompt and move on.
                    break;
                }
                _ => {}
            }
        }
    };
    tokio::time::timeout(Duration::from_secs(20), setup)
        .await
        .expect("hello + first heartbeat within 20s");

    let prompt_params = PromptCommandParams {
        command_id: "cmd-1".into(),
        session_id: "sess-1".into(),
        prompt: "hi".into(),
        client_message_id: None,
        cwd: None,
        attachments: None,
        session: None,
        turn_number: None,
        turn_id: None,
    };
    let prompt = RpcNotification {
        method: methods::HUB_COMMAND_PROMPT.into(),
        params: Some(serde_json::to_value(prompt_params).unwrap()),
    };
    sink.send(Message::Text(
        serde_json::to_string(&prompt).unwrap().into(),
    ))
    .await
    .unwrap();

    // 4-6: collect notifications until the cmd-1 receipt.
    let collect = async {
        loop {
            let msg = stream
                .next()
                .await
                .expect("runner frame")
                .expect("ws frame ok");
            let text = match msg {
                Message::Text(t) => t.to_string(),
                _ => continue,
            };
            let frame: AnyFrame = match serde_json::from_str(&text) {
                Ok(f) => f,
                Err(_) => continue,
            };

            if let Some(reply) = answer_session_state(&frame, &mut result, false) {
                sink.send(Message::Text(reply.into())).await.unwrap();
                continue;
            }
            let received = ReceivedFrame {
                method: frame.method.clone().unwrap_or_default(),
                params: frame.params.clone().unwrap_or(Value::Null),
            };
            match received.method.as_str() {
                m if m == methods::RUNNER_HEARTBEAT => {
                    result.heartbeats.push(received.params);
                }
                m if m == methods::RUNNER_EVENT => {
                    let batch: RunnerEventBatch =
                        serde_json::from_value(received.params).expect("RunnerEventBatch");
                    for ev in batch.events {
                        if behavior.cancel_after_started
                            && !cancel_sent
                            && ev.payload.type_name() == "turn.started"
                        {
                            let cancel = RpcNotification {
                                method: methods::HUB_COMMAND_CANCEL.into(),
                                params: Some(
                                    serde_json::to_value(CancelCommandParams {
                                        command_id: "cmd-cancel".into(),
                                        session_id: "sess-1".into(),
                                        reason: Some("test cancel".into()),
                                    })
                                    .unwrap(),
                                ),
                            };
                            sink.send(Message::Text(
                                serde_json::to_string(&cancel).unwrap().into(),
                            ))
                            .await
                            .unwrap();
                            cancel_sent = true;
                        }
                        if let Some(choice) = behavior.permission_choice
                            && let BerryEventPayload::PermissionRequested { request } = &ev.payload
                        {
                            let respond = RpcNotification {
                                method: methods::HUB_COMMAND_RESPOND_PERMISSION.into(),
                                params: Some(
                                    serde_json::to_value(RespondPermissionParams {
                                        command_id: "cmd-perm-1".into(),
                                        session_id: "sess-1".into(),
                                        request_id: request.request_id.clone(),
                                        option_id: Some(choice.to_string()),
                                        payload: None,
                                    })
                                    .unwrap(),
                                ),
                            };
                            sink.send(Message::Text(
                                serde_json::to_string(&respond).unwrap().into(),
                            ))
                            .await
                            .unwrap();
                        }
                        if let Some(mode) = behavior.question_answer
                            && let BerryEventPayload::QuestionRequested { question } = &ev.payload
                        {
                            let answers = match mode {
                                "decline" => None,
                                _ => Some(json!({"choice": "A"})),
                            };
                            let respond = RpcNotification {
                                method: methods::HUB_COMMAND_RESPOND_QUESTION.into(),
                                params: Some(
                                    serde_json::to_value(RespondQuestionParams {
                                        command_id: "cmd-q-1".into(),
                                        session_id: "sess-1".into(),
                                        request_id: question.request_id.clone(),
                                        answers,
                                    })
                                    .unwrap(),
                                ),
                            };
                            sink.send(Message::Text(
                                serde_json::to_string(&respond).unwrap().into(),
                            ))
                            .await
                            .unwrap();
                        }
                        result.events.push(ev);
                    }
                }
                m if m == methods::RUNNER_COMMAND_RECEIPT => {
                    let receipt: RunnerCommandReceipt =
                        serde_json::from_value(received.params).expect("RunnerCommandReceipt");
                    if receipt.state == "accepted" {
                        result.accepted_receipts.push(receipt);
                        continue;
                    }
                    let done = receipt.command_id == "cmd-1";
                    result.receipts.push(receipt);
                    if done {
                        break;
                    }
                }
                _ => {}
            }
        }
    };
    tokio::time::timeout(Duration::from_secs(10), collect)
        .await
        .expect("receipt within 10s");
    result
}

fn assert_event_invariants(events: &[BerryEvent]) {
    let mut ids = std::collections::HashSet::new();
    let mut last_seq = 0i64;
    for ev in events {
        assert!(ev.event_id.starts_with("evt_"));
        assert!(
            ids.insert(ev.event_id.clone()),
            "duplicate event_id {}",
            ev.event_id
        );
        assert_eq!(ev.session_id, "sess-1");
        assert_eq!(ev.seq, None);
        assert_eq!(ev.epoch, None);
        assert_eq!(ev.origin, Some(Origin::Live));
        let seq = ev.source_seq.expect("source_seq set");
        assert!(seq > last_seq, "source_seq must strictly increase");
        last_seq = seq;
    }
}

async fn drive_runner(activity: bool, agent_args: Vec<String>) -> (HubResult, Result<(), String>) {
    drive_runner_with(activity, agent_args, None, PermissionMode::Defer).await
}

async fn drive_runner_with(
    cancel_after_started: bool,
    agent_args: Vec<String>,
    permission_choice: Option<&'static str>,
    permissions: PermissionMode,
) -> (HubResult, Result<(), String>) {
    let mut spec_parts = vec![mock_agent_path()];
    spec_parts.extend(agent_args);
    drive_runner_agent_spec(
        cancel_after_started,
        format!("acp:{}", spec_parts.join(" ")),
        permission_choice,
        permissions,
    )
    .await
}

async fn drive_runner_agent_spec(
    cancel_after_started: bool,
    agent_spec: String,
    permission_choice: Option<&'static str>,
    permissions: PermissionMode,
) -> (HubResult, Result<(), String>) {
    drive_runner_agent_spec_behavior(
        HubBehavior {
            cancel_after_started,
            permission_choice,
            question_answer: None,
        },
        agent_spec,
        permissions,
    )
    .await
}

async fn drive_runner_agent_spec_behavior(
    behavior: HubBehavior,
    agent_spec: String,
    permissions: PermissionMode,
) -> (HubResult, Result<(), String>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let hub = tokio::spawn(fake_hub(listener, behavior));

    let shutdown = CancellationToken::new();
    let config = RunnerConfig {
        hub_url: format!("ws://{addr}/ws/v1/runner"),
        token: "test-token".into(),
        machine_id: "machine-test".into(),
        agent_spec,
        cwd: None,
        heartbeat_ms: 25,
        permissions,
        namespace: None,
        // The roundtrips pin what each agent says piece by piece: the
        // runner's hold of a stream's pieces is off for them.
        stream_hold_ms: 0,
        ..Default::default()
    };
    let shutdown_clone = shutdown.clone();
    let runner =
        tokio::spawn(async move { berry_runner::run_forever(config, shutdown_clone).await });

    let hub_result = tokio::time::timeout(Duration::from_secs(20), hub)
        .await
        .expect("fake hub finished in time")
        .expect("fake hub task ok");

    shutdown.cancel();
    let runner_result = tokio::time::timeout(Duration::from_secs(20), runner)
        .await
        .expect("runner stops after shutdown")
        .expect("runner task ok");
    (hub_result, runner_result)
}

#[tokio::test]
async fn runner_prompt_roundtrip_with_fake_hub() {
    let (hub, runner_result) = drive_runner(false, vec![]).await;
    assert!(
        runner_result.is_ok(),
        "runner loop error: {runner_result:?}"
    );

    let hello = hub.hello.expect("hello received");
    assert_eq!(hello.machine_id, "machine-test");
    assert_eq!(hello.namespace, None, "no namespace configured -> null");
    assert_eq!(
        hello.runner_version.as_deref(),
        Some(env!("CARGO_PKG_VERSION"))
    );
    let caps = hello.capabilities.expect("capabilities present");
    assert!(caps.streaming);
    assert!(caps.agents.is_some_and(|a| !a.is_empty()));

    let first_hb = hub.heartbeats.first().expect("at least one heartbeat");
    assert_eq!(first_hb["machineId"], "machine-test");

    let types: Vec<&str> = hub.events.iter().map(|e| e.payload.type_name()).collect();
    assert_eq!(
        types,
        vec![
            "turn.started",
            "thinking.delta",
            "message.delta",
            "message.delta",
            "message.settled",
            "thinking.settled",
            "tool.started",
            "tool.updated",
            "tool.completed",
            "plan.updated",
            "notice",
            "turn.ended",
        ]
    );
    assert_event_invariants(&hub.events);
    assert_eq!(hub.events.first().unwrap().source_seq, Some(1));
    assert_eq!(
        hub.events.first().unwrap().turn_id.as_deref(),
        Some("turn_1")
    );

    let settled = hub.events.iter().find_map(|e| match &e.payload {
        BerryEventPayload::MessageSettled { final_text, .. } => Some(final_text.clone()),
        _ => None,
    });
    assert_eq!(settled.as_deref(), Some("Hello world"));
    let plan = hub
        .events
        .iter()
        .find_map(|e| match &e.payload {
            BerryEventPayload::PlanUpdated { plan } => Some(plan.clone()),
            _ => None,
        })
        .expect("plan.updated present");
    assert_eq!(plan.plan_id, "acp-plan-sess-1");
    assert_eq!(plan.entries.as_ref().unwrap().len(), 2);
    let ended = hub.events.last().unwrap();
    match &ended.payload {
        BerryEventPayload::TurnEnded {
            outcome,
            stop_reason,
            error,
            ..
        } => {
            assert_eq!(outcome, "completed");
            assert_eq!(stop_reason.as_deref(), Some("end_turn"));
            assert_eq!(*error, None);
        }
        other => panic!("expected turn.ended, got {other:?}"),
    }

    assert_eq!(hub.receipts.len(), 1);
    let receipt = &hub.receipts[0];
    assert_eq!(receipt.command_id, "cmd-1");
    assert_eq!(receipt.state, "applied");
    assert_eq!(receipt.error, None);
    // The runner said `accepted` as it took the command, before the turn ran.
    assert_eq!(hub.accepted_receipts.len(), 1);
    assert_eq!(hub.accepted_receipts[0].command_id, "cmd-1");
    assert_eq!(hub.accepted_receipts[0].state, "accepted");
    assert!(hub.accepted_receipts[0].error.is_none());
}

#[tokio::test]
async fn runner_cancel_roundtrip_with_fake_hub() {
    let (hub, runner_result) =
        drive_runner(true, vec!["--delay-ms".to_string(), "50".to_string()]).await;
    assert!(
        runner_result.is_ok(),
        "runner loop error: {runner_result:?}"
    );

    assert_eq!(
        hub.events.first().unwrap().payload.type_name(),
        "turn.started"
    );
    assert_event_invariants(&hub.events);

    let ended = hub.events.last().unwrap();
    match &ended.payload {
        BerryEventPayload::TurnEnded {
            outcome,
            stop_reason,
            error,
            ..
        } => {
            assert_eq!(outcome, "cancelled");
            assert_eq!(stop_reason.as_deref(), Some("cancelled"));
            assert_eq!(*error, None);
        }
        other => panic!("expected turn.ended, got {other:?}"),
    }
    let types: Vec<&str> = hub.events.iter().map(|e| e.payload.type_name()).collect();
    assert!(
        !types.contains(&"plan.updated"),
        "cancelled turn should not reach plan.updated: {types:?}"
    );

    let receipt = hub
        .receipts
        .iter()
        .find(|r| r.command_id == "cmd-1")
        .expect("receipt for cmd-1");
    assert_eq!(receipt.state, "applied");
    assert_eq!(receipt.error, None);
}

#[tokio::test]
async fn runner_cli_binary_roundtrip_with_flags() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let hub = tokio::spawn(fake_hub(listener, HubBehavior::default()));

    let bin = runner_bin_path();
    let spec = format!("acp:{}", mock_agent_path());
    let hub_url = format!("ws://{addr}/ws/v1/runner");
    let mut child = tokio::process::Command::new(&bin)
        .args([
            "run",
            "--hub",
            &hub_url,
            "--token",
            "tok123",
            "--machine-id",
            "machine-cli",
            "--agent",
            &spec,
            "--heartbeat-ms",
            "25",
            "--permissions",
            "auto",
            "--namespace",
            "team-cli",
        ])
        .env("RUST_LOG", "error")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .expect("spawn berry-runner binary");

    let result = tokio::time::timeout(Duration::from_secs(20), hub)
        .await
        .expect("fake hub finished in time")
        .expect("fake hub task ok");
    let _ = child.kill().await;
    let _ = child.wait().await;

    let hello = result.hello.unwrap();
    assert_eq!(hello.machine_id, "machine-cli");
    assert_eq!(hello.namespace.as_deref(), Some("team-cli"));
    assert_eq!(result.receipts.len(), 1);
    assert_eq!(result.receipts[0].command_id, "cmd-1");
    assert_eq!(result.receipts[0].state, "applied");
    let types: Vec<&str> = result
        .events
        .iter()
        .map(|e| e.payload.type_name())
        .collect();
    assert_eq!(types.first(), Some(&"turn.started"));
    assert_eq!(types.last(), Some(&"turn.ended"));
    assert!(types.contains(&"message.settled"));
    assert_event_invariants(&result.events);
}

#[tokio::test]
async fn runner_cli_binary_roundtrip_with_env() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let hub = tokio::spawn(fake_hub(listener, HubBehavior::default()));

    let bin = runner_bin_path();
    let spec = format!("acp:{}", mock_agent_path());
    let hub_url = format!("ws://{addr}/ws/v1/runner");
    let mut child = tokio::process::Command::new(&bin)
        .args(["run"])
        .env("BERRY_HUB_URL", &hub_url)
        .env("BERRY_RUNNER_TOKEN", "tok-env")
        .env("BERRY_MACHINE_ID", "machine-env")
        .env("BERRY_AGENT_SPEC", &spec)
        .env("BERRY_RUNNER_HEARTBEAT_MS", "25")
        .env("BERRY_RUNNER_PERMISSIONS", "auto")
        .env("BERRY_RUNNER_NAMESPACE", "team-env")
        .env("RUST_LOG", "error")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .expect("spawn berry-runner binary");

    let result = tokio::time::timeout(Duration::from_secs(20), hub)
        .await
        .expect("fake hub finished in time")
        .expect("fake hub task ok");
    let _ = child.kill().await;
    let _ = child.wait().await;

    let hello = result.hello.unwrap();
    assert_eq!(hello.machine_id, "machine-env");
    assert_eq!(hello.namespace.as_deref(), Some("team-env"));
    assert_eq!(result.receipts.len(), 1);
    assert_eq!(result.receipts[0].state, "applied");
    assert_event_invariants(&result.events);
}

/// An old Berry installation's home directory (`BERRY_HOME`), holding its
/// machine id and, unless `runner_pid` is `None`, the state file of a runner
/// under that id. Removed on drop.
struct OldInstallation(std::path::PathBuf);

impl OldInstallation {
    fn new(tag: &str, machine_id: &str, runner_pid: Option<i64>) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "berry-runner-old-installation-{tag}-{}-{:x}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&dir).expect("create old installation dir");
        std::fs::write(
            dir.join("settings.json"),
            format!(r#"{{"machineId":"{machine_id}"}}"#),
        )
        .expect("write settings.json");
        if let Some(pid) = runner_pid {
            std::fs::write(
                dir.join("runner.state.json"),
                format!(r#"{{"pid":{pid},"startedWithMachineId":"{machine_id}"}}"#),
            )
            .expect("write runner.state.json");
        }
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for OldInstallation {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[tokio::test]
async fn runner_without_a_machine_id_takes_the_one_of_the_old_installation() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let hub = tokio::spawn(fake_hub(listener, HubBehavior::default()));

    // The old runner is not running: its sessions on the hub still belong to
    // this machine id, so the new runner must report the same one. Shaped
    // like a legacy id, and not any real one, so an old runner happening to
    // run on the machine that runs the tests changes nothing.
    const OLD_ID: &str = "11111111-2222-4333-8444-555555555555";
    let old = OldInstallation::new("takeover", OLD_ID, None);
    let bin = runner_bin_path();
    let spec = format!("acp:{}", mock_agent_path());
    let hub_url = format!("ws://{addr}/ws/v1/runner");
    let mut child = tokio::process::Command::new(&bin)
        .args(["run"])
        .env("BERRY_HOME", old.path())
        .env("BERRY_HUB_URL", &hub_url)
        .env("BERRY_RUNNER_TOKEN", "tok-env")
        .env_remove("BERRY_MACHINE_ID")
        .env_remove("BERRY_RUNNER_ALLOW_LEGACY_RUNNER")
        .env("BERRY_AGENT_SPEC", &spec)
        .env("BERRY_RUNNER_HEARTBEAT_MS", "25")
        .env("BERRY_RUNNER_PERMISSIONS", "auto")
        .env("RUST_LOG", "error")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .expect("spawn berry-runner binary");

    let result = tokio::time::timeout(Duration::from_secs(20), hub)
        .await
        .expect("fake hub finished in time")
        .expect("fake hub task ok");
    let _ = child.kill().await;
    let _ = child.wait().await;

    assert_eq!(result.hello.unwrap().machine_id, OLD_ID);
    assert_eq!(result.receipts.len(), 1);
    assert_event_invariants(&result.events);
}

#[tokio::test]
async fn runner_refuses_to_run_beside_the_old_runner_under_the_same_id() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    // Nothing should ever reach the hub from the refused runner.
    let hub_url = format!("ws://{addr}/ws/v1/runner");
    let bin = runner_bin_path();
    let spec = format!("acp:{}", mock_agent_path());
    const ID: &str = "11111111-2222-4333-8444-555555555555";

    // The test process stands in for the old runner: alive while the runner
    // decides, and named by the old runner's state file.
    let old = OldInstallation::new("beside", ID, Some(std::process::id() as i64));
    let mut command = tokio::process::Command::new(&bin);
    command
        .args(["run"])
        .env("BERRY_HOME", old.path())
        .env("BERRY_HUB_URL", &hub_url)
        .env("BERRY_RUNNER_TOKEN", "tok-env")
        .env_remove("BERRY_MACHINE_ID")
        .env_remove("BERRY_RUNNER_ALLOW_LEGACY_RUNNER")
        .env("BERRY_AGENT_SPEC", &spec)
        .env("RUST_LOG", "error")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);

    let child = command.spawn().expect("spawn berry-runner binary");
    let output = tokio::time::timeout(Duration::from_secs(10), child.wait_with_output())
        .await
        .expect("the runner exits instead of connecting")
        .expect("wait for berry-runner");
    assert_eq!(output.status.code(), Some(1), "{output:?}");
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("the old Berry runner is still running") && stderr.contains(ID),
        "stderr: {stderr}"
    );
    assert!(stderr.contains("runner.state.json"), "stderr: {stderr}");

    // An explicit choice to start anyway is honoured.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let hub = tokio::spawn(fake_hub(listener, HubBehavior::default()));
    let mut child = command
        .env("BERRY_HUB_URL", format!("ws://{addr}/ws/v1/runner"))
        .env("BERRY_RUNNER_HEARTBEAT_MS", "25")
        .env("BERRY_RUNNER_ALLOW_LEGACY_RUNNER", "1")
        .spawn()
        .expect("spawn berry-runner binary");
    let mut stderr = child.stderr.take().expect("stderr is piped");
    let log = tokio::spawn(async move {
        let mut buf = Vec::new();
        let _ = tokio::io::AsyncReadExt::read_to_end(&mut stderr, &mut buf).await;
        buf
    });
    let result = tokio::time::timeout(Duration::from_secs(20), hub).await;
    let _ = child.kill().await;
    let _ = child.wait().await;
    let runner_stderr = String::from_utf8_lossy(&log.await.unwrap()).into_owned();
    let result = result
        .expect("fake hub finished in time")
        .unwrap_or_else(|err| {
            panic!("fake hub task failed: {err}; runner stderr:\n{runner_stderr}")
        });
    assert_eq!(result.hello.unwrap().machine_id, ID);
}

#[tokio::test]
async fn runner_permission_defer_roundtrip_with_fake_hub() {
    let (hub, runner_result) = drive_runner_with(
        false,
        vec!["--permission".to_string()],
        Some("allow"),
        PermissionMode::Defer,
    )
    .await;
    assert!(
        runner_result.is_ok(),
        "runner loop error: {runner_result:?}"
    );

    assert_event_invariants(&hub.events);
    let types: Vec<&str> = hub.events.iter().map(|e| e.payload.type_name()).collect();
    let requested_idx = types
        .iter()
        .position(|t| *t == "permission.requested")
        .expect("permission.requested emitted");
    let resolved_idx = types
        .iter()
        .position(|t| *t == "permission.resolved")
        .expect("permission.resolved emitted");
    assert_eq!(
        requested_idx + 1,
        resolved_idx,
        "resolved right after requested: {types:?}"
    );
    assert!(!types.contains(&"permission.cancelled"), "types={types:?}");

    match &hub.events[requested_idx].payload {
        BerryEventPayload::PermissionRequested { request } => {
            assert_eq!(request.request_id, "perm-perm-req-1");
            assert_eq!(request.session_id.as_deref(), Some("sess-1"));
            assert_eq!(request.turn_id.as_deref(), Some("turn_1"));
            assert_eq!(request.tool_call_id.as_deref(), Some("tool-1"));
            assert_eq!(request.kind.as_deref(), Some("approval"));
            assert_eq!(request.title.as_deref(), Some("write_file"));
            assert_eq!(request.input, Some(json!({"path": "x.txt"})));
            let option_ids: Vec<&str> = request
                .options
                .iter()
                .map(|o| o.option_id.as_str())
                .collect();
            assert_eq!(option_ids, vec!["reject", "allow"]);
        }
        other => panic!("expected permission.requested, got {other:?}"),
    }
    match &hub.events[resolved_idx].payload {
        BerryEventPayload::PermissionResolved {
            request_id,
            option_id,
            outcome,
            resolved_by,
        } => {
            assert_eq!(request_id, "perm-perm-req-1");
            assert_eq!(option_id.as_deref(), Some("allow"));
            assert_eq!(outcome, "selected");
            assert_eq!(resolved_by.as_deref(), Some("client"));
        }
        other => panic!("expected permission.resolved, got {other:?}"),
    }
    assert_eq!(hub.events[requested_idx].channel, Channel::Control);
    assert_eq!(hub.events[resolved_idx].channel, Channel::Control);

    assert!(types.contains(&"message.settled"));
    assert_eq!(types.last(), Some(&"turn.ended"));
    match &hub.events.last().unwrap().payload {
        BerryEventPayload::TurnEnded {
            outcome,
            stop_reason,
            error,
            ..
        } => {
            assert_eq!(outcome, "completed");
            assert_eq!(stop_reason.as_deref(), Some("end_turn"));
            assert_eq!(*error, None);
        }
        other => panic!("expected turn.ended, got {other:?}"),
    }

    assert_eq!(hub.receipts.len(), 1);
    assert_eq!(hub.receipts[0].command_id, "cmd-1");
    assert_eq!(hub.receipts[0].state, "applied");
    assert_eq!(hub.receipts[0].error, None);
}

#[tokio::test]
async fn runner_permission_auto_roundtrip_with_fake_hub() {
    let (hub, runner_result) = drive_runner_with(
        false,
        vec!["--permission".to_string()],
        None,
        PermissionMode::Auto,
    )
    .await;
    assert!(
        runner_result.is_ok(),
        "runner loop error: {runner_result:?}"
    );

    assert_event_invariants(&hub.events);
    let types: Vec<&str> = hub.events.iter().map(|e| e.payload.type_name()).collect();
    let resolved = hub
        .events
        .iter()
        .find_map(|e| match &e.payload {
            BerryEventPayload::PermissionResolved {
                request_id,
                option_id,
                outcome,
                resolved_by,
            } => Some((
                request_id.clone(),
                option_id.clone(),
                outcome.clone(),
                resolved_by.clone(),
            )),
            _ => None,
        })
        .expect("permission.resolved emitted");
    assert_eq!(resolved.0, "perm-perm-req-1");
    assert_eq!(resolved.1.as_deref(), Some("allow"));
    assert_eq!(resolved.2, "selected");
    assert_eq!(resolved.3.as_deref(), Some("runner_auto"));
    assert!(!types.contains(&"permission.cancelled"));
    assert!(types.contains(&"message.settled"));
    assert_eq!(types.last(), Some(&"turn.ended"));
    assert_eq!(hub.receipts.len(), 1);
    assert_eq!(hub.receipts[0].state, "applied");
}

#[tokio::test]
async fn runner_question_defer_roundtrip_with_fake_hub() {
    let agent_spec = format!("mock:{} --question", mock_agent_path());
    let (hub, runner_result) = drive_runner_agent_spec_behavior(
        HubBehavior {
            question_answer: Some("accept"),
            ..Default::default()
        },
        agent_spec,
        PermissionMode::Defer,
    )
    .await;
    assert!(
        runner_result.is_ok(),
        "runner loop error: {runner_result:?}"
    );

    assert_event_invariants(&hub.events);
    let types: Vec<&str> = hub.events.iter().map(|e| e.payload.type_name()).collect();
    let requested_idx = types
        .iter()
        .position(|t| *t == "question.requested")
        .expect("question.requested emitted");
    let resolved_idx = types
        .iter()
        .position(|t| *t == "question.resolved")
        .expect("question.resolved emitted");
    assert_eq!(
        requested_idx + 1,
        resolved_idx,
        "resolved right after requested: {types:?}"
    );
    assert!(!types.contains(&"question.cancelled"), "types={types:?}");

    match &hub.events[requested_idx].payload {
        BerryEventPayload::QuestionRequested { question } => {
            assert_eq!(question.request_id, "q-q-req-1");
            assert_eq!(question.session_id.as_deref(), Some("sess-1"));
            assert_eq!(question.turn_id.as_deref(), Some("turn_1"));
            assert_eq!(question.tool_call_id.as_deref(), Some("tool-q"));
            assert_eq!(question.prompt.as_deref(), Some("Pick one"));
            let fields = question.fields.as_ref().expect("fields present");
            assert_eq!(fields["properties"]["choice"]["type"], "string");
            assert_eq!(fields["properties"]["choice"]["oneOf"][0]["const"], "A");
        }
        other => panic!("expected question.requested, got {other:?}"),
    }
    match &hub.events[resolved_idx].payload {
        BerryEventPayload::QuestionResolved {
            request_id,
            answers,
        } => {
            assert_eq!(request_id, "q-q-req-1");
            assert_eq!(answers, &Some(json!({"choice": "A"})));
        }
        other => panic!("expected question.resolved, got {other:?}"),
    }
    assert_eq!(hub.events[requested_idx].channel, Channel::Control);
    assert_eq!(hub.events[resolved_idx].channel, Channel::Control);

    assert!(types.contains(&"message.settled"));
    assert_eq!(types.last(), Some(&"turn.ended"));
    match &hub.events.last().unwrap().payload {
        BerryEventPayload::TurnEnded {
            outcome,
            stop_reason,
            ..
        } => {
            assert_eq!(outcome, "completed");
            assert_eq!(stop_reason.as_deref(), Some("end_turn"));
        }
        other => panic!("expected turn.ended, got {other:?}"),
    }
    let final_text = hub
        .events
        .iter()
        .find_map(|e| match &e.payload {
            BerryEventPayload::MessageSettled { final_text, .. } => Some(final_text.clone()),
            _ => None,
        })
        .expect("message.settled");
    assert!(
        final_text.contains("answer:accept:{\"choice\":\"A\"}"),
        "mock should have received the accepted answer; final text: {final_text:?}"
    );
    assert_eq!(hub.receipts.len(), 1);
    assert_eq!(hub.receipts[0].command_id, "cmd-1");
    assert_eq!(hub.receipts[0].state, "applied");
}

#[tokio::test]
async fn runner_question_decline_roundtrip_with_fake_hub() {
    let agent_spec = format!("mock:{} --question", mock_agent_path());
    let (hub, runner_result) = drive_runner_agent_spec_behavior(
        HubBehavior {
            question_answer: Some("decline"),
            ..Default::default()
        },
        agent_spec,
        PermissionMode::Defer,
    )
    .await;
    assert!(
        runner_result.is_ok(),
        "runner loop error: {runner_result:?}"
    );

    assert_event_invariants(&hub.events);
    let types: Vec<&str> = hub.events.iter().map(|e| e.payload.type_name()).collect();
    let requested_idx = types
        .iter()
        .position(|t| *t == "question.requested")
        .expect("question.requested emitted");
    let cancelled_idx = types
        .iter()
        .position(|t| *t == "question.cancelled")
        .expect("question.cancelled emitted");
    assert_eq!(requested_idx + 1, cancelled_idx);
    assert!(!types.contains(&"question.resolved"), "types={types:?}");
    match &hub.events[cancelled_idx].payload {
        BerryEventPayload::QuestionCancelled { request_id, reason } => {
            assert_eq!(request_id, "q-q-req-1");
            assert_eq!(reason.as_deref(), Some("declined"));
        }
        other => panic!("expected question.cancelled, got {other:?}"),
    }
    assert_eq!(types.last(), Some(&"turn.ended"));
    let final_text = hub
        .events
        .iter()
        .find_map(|e| match &e.payload {
            BerryEventPayload::MessageSettled { final_text, .. } => Some(final_text.clone()),
            _ => None,
        })
        .expect("message.settled");
    assert!(
        final_text.contains("answer:decline"),
        "mock should have received a decline; final text: {final_text:?}"
    );
    assert_eq!(hub.receipts.len(), 1);
    assert_eq!(hub.receipts[0].state, "applied");
}

#[tokio::test]
async fn runner_codex_roundtrip_with_fake_hub() {
    let spec = format!("codex:{}", mock_codex_path());
    let (hub, runner_result) =
        drive_runner_agent_spec(false, spec, None, PermissionMode::Defer).await;
    assert!(
        runner_result.is_ok(),
        "runner loop error: {runner_result:?}"
    );

    let hello = hub.hello.expect("hello received");
    let caps = hello.capabilities.expect("capabilities present");
    let agents = caps.agents.expect("agents array");
    assert!(
        agents.iter().any(|a| a == "codex"),
        "codex should be advertised in capabilities: {agents:?}"
    );

    assert_event_invariants(&hub.events);
    let types: Vec<&str> = hub.events.iter().map(|e| e.payload.type_name()).collect();
    assert_eq!(
        types,
        vec![
            "turn.started",
            "message.delta",
            "message.delta",
            "message.settled",
            "tool.started",
            "tool.output",
            "tool.completed",
            "usage.updated",
            "notice",
            "turn.ended",
        ]
    );
    assert_eq!(hub.events[0].source.agent.as_deref(), Some("codex"));

    let settled = hub.events.iter().find_map(|e| match &e.payload {
        BerryEventPayload::MessageSettled { final_text, .. } => Some(final_text.clone()),
        _ => None,
    });
    assert_eq!(settled.as_deref(), Some("Hello codex"));
    let tool_completed = hub.events.iter().find_map(|e| match &e.payload {
        BerryEventPayload::ToolCompleted { tool } => Some(tool.clone()),
        _ => None,
    });
    let tool_completed = tool_completed.expect("tool.completed present");
    assert_eq!(tool_completed.call_id, "cmd-1");
    assert_eq!(tool_completed.exit_code, Some(0));

    let ended = hub.events.last().unwrap();
    match &ended.payload {
        BerryEventPayload::TurnEnded {
            outcome,
            stop_reason,
            error,
            ..
        } => {
            assert_eq!(outcome, "completed");
            assert_eq!(stop_reason.as_deref(), Some("completed"));
            assert_eq!(*error, None);
        }
        other => panic!("expected turn.ended, got {other:?}"),
    }

    assert_eq!(hub.receipts.len(), 1);
    assert_eq!(hub.receipts[0].command_id, "cmd-1");
    assert_eq!(hub.receipts[0].state, "applied");
    assert_eq!(hub.receipts[0].error, None);
}

#[tokio::test]
async fn runner_codex_question_roundtrip_with_fake_hub() {
    let spec = format!("codex:{} --question", mock_codex_path());
    let (hub, runner_result) = drive_runner_agent_spec_behavior(
        HubBehavior {
            question_answer: Some("accept"),
            ..Default::default()
        },
        spec,
        PermissionMode::Defer,
    )
    .await;
    assert!(
        runner_result.is_ok(),
        "runner loop error: {runner_result:?}"
    );

    assert_event_invariants(&hub.events);
    let types: Vec<&str> = hub.events.iter().map(|e| e.payload.type_name()).collect();
    let requested_idx = types
        .iter()
        .position(|t| *t == "question.requested")
        .expect("question.requested emitted");
    let resolved_idx = types
        .iter()
        .position(|t| *t == "question.resolved")
        .expect("question.resolved emitted");
    assert_eq!(
        requested_idx + 1,
        resolved_idx,
        "resolved right after requested: {types:?}"
    );
    assert!(!types.contains(&"question.cancelled"), "types={types:?}");

    match &hub.events[requested_idx].payload {
        BerryEventPayload::QuestionRequested { question } => {
            assert_eq!(question.request_id, "q-q-req-1");
            assert_eq!(question.session_id.as_deref(), Some("sess-1"));
            assert_eq!(question.turn_id.as_deref(), Some("turn_1"));
            assert_eq!(question.tool_call_id.as_deref(), Some("tool-q"));
            assert_eq!(question.prompt.as_deref(), Some("Pick one"));
            let fields = question.fields.as_ref().expect("fields present");
            assert_eq!(fields["isBlocking"], true);
            assert_eq!(fields["questions"][0]["id"], "choice");
            assert_eq!(fields["questions"][0]["prompt"], "Pick one");
            assert_eq!(fields["questions"][0]["options"][0]["id"], "A");
            assert_eq!(fields["questions"][0]["options"][0]["label"], "A");
        }
        other => panic!("expected question.requested, got {other:?}"),
    }
    match &hub.events[resolved_idx].payload {
        BerryEventPayload::QuestionResolved {
            request_id,
            answers,
        } => {
            assert_eq!(request_id, "q-q-req-1");
            assert_eq!(answers, &Some(json!({"choice": "A"})));
        }
        other => panic!("expected question.resolved, got {other:?}"),
    }
    assert_eq!(hub.events[requested_idx].channel, Channel::Control);
    assert_eq!(hub.events[resolved_idx].channel, Channel::Control);

    assert!(types.contains(&"message.settled"));
    assert_eq!(types.last(), Some(&"turn.ended"));
    match &hub.events.last().unwrap().payload {
        BerryEventPayload::TurnEnded {
            outcome,
            stop_reason,
            ..
        } => {
            assert_eq!(outcome, "completed");
            assert_eq!(stop_reason.as_deref(), Some("completed"));
        }
        other => panic!("expected turn.ended, got {other:?}"),
    }
    let answer_text = hub
        .events
        .iter()
        .rev()
        .find_map(|e| match &e.payload {
            BerryEventPayload::MessageSettled { final_text, .. }
                if final_text.starts_with("answer:") =>
            {
                Some(final_text.clone())
            }
            _ => None,
        })
        .expect("mock answer message settled");
    assert_eq!(answer_text, r#"answer:{"choice":{"answers":["A"]}}"#);
    assert_eq!(hub.receipts.len(), 1);
    assert_eq!(hub.receipts[0].command_id, "cmd-1");
    assert_eq!(hub.receipts[0].state, "applied");
    assert_eq!(hub.receipts[0].error, None);
}

#[tokio::test]
async fn runner_pi_roundtrip_with_fake_hub() {
    let spec = format!("pi:{}", mock_pi_path());
    let (hub, runner_result) =
        drive_runner_agent_spec(false, spec, None, PermissionMode::Defer).await;
    assert!(
        runner_result.is_ok(),
        "runner loop error: {runner_result:?}"
    );

    let hello = hub.hello.expect("hello received");
    let caps = hello.capabilities.expect("capabilities present");
    // What this machine serves: the spec's agent and the built-in CLIs found
    // on it — never a flavor on the strength of its default command, which
    // the hub would otherwise take as a runnable `dsh`.
    let agents = caps.agents.clone().expect("agents array");
    let names: Vec<&str> = agents.iter().map(String::as_str).collect();
    assert!(
        names.contains(&"pi"),
        "the spec's agent is offered: {names:?}"
    );
    assert!(
        !names.contains(&"dsh"),
        "a flavor is offered only when a spec names it: {names:?}"
    );
    for cli in ["claude", "codex"] {
        assert_eq!(
            names.contains(&cli),
            berry_runner::doctor::find_executable(cli).is_some(),
            "{cli} is offered exactly when installed: {names:?}"
        );
    }

    assert_event_invariants(&hub.events);
    let types: Vec<&str> = hub.events.iter().map(|e| e.payload.type_name()).collect();
    assert_eq!(
        types,
        vec![
            "turn.started",
            "thinking.delta",
            "message.delta",
            "message.delta",
            "message.settled",
            "thinking.settled",
            "tool.started",
            "tool.updated",
            "tool.completed",
            "usage.updated",
            "notice",
            "turn.ended",
        ]
    );
    assert_eq!(hub.events[0].source.agent.as_deref(), Some("pi"));

    let settled = hub.events.iter().find_map(|e| match &e.payload {
        BerryEventPayload::MessageSettled { final_text, .. } => Some(final_text.clone()),
        _ => None,
    });
    assert_eq!(settled.as_deref(), Some("Hello pi"));
    let tool_completed = hub.events.iter().find_map(|e| match &e.payload {
        BerryEventPayload::ToolCompleted { tool } => Some(tool.clone()),
        _ => None,
    });
    let tool_completed = tool_completed.expect("tool.completed present");
    assert_eq!(tool_completed.call_id, "call-1");
    assert_eq!(tool_completed.exit_code, Some(0));

    let ended = hub.events.last().unwrap();
    match &ended.payload {
        BerryEventPayload::TurnEnded {
            outcome,
            stop_reason,
            error,
            ..
        } => {
            assert_eq!(outcome, "completed");
            assert_eq!(stop_reason.as_deref(), Some("stop"));
            assert_eq!(*error, None);
        }
        other => panic!("expected turn.ended, got {other:?}"),
    }

    assert_eq!(hub.receipts.len(), 1);
    assert_eq!(hub.receipts[0].command_id, "cmd-1");
    assert_eq!(hub.receipts[0].state, "applied");
    assert_eq!(hub.receipts[0].error, None);
}

#[tokio::test]
async fn runner_flavor_override_roundtrip_with_fake_hub() {
    // `dsh:<mock>` overrides the launch command but keeps the flavor identity:
    // events must be tagged `source.agent = "dsh"` and follow generic ACP flow.
    let spec = format!("dsh:{}", mock_agent_path());
    let (hub, runner_result) =
        drive_runner_agent_spec(false, spec, None, PermissionMode::Defer).await;
    assert!(
        runner_result.is_ok(),
        "runner loop error: {runner_result:?}"
    );

    let hello = hub.hello.expect("hello received");
    let caps = hello.capabilities.expect("capabilities present");
    let agents = caps.agents.expect("agents array");
    assert!(
        agents.iter().any(|a| a == "dsh"),
        "dsh should be advertised in capabilities: {agents:?}"
    );

    assert_event_invariants(&hub.events);
    let types: Vec<&str> = hub.events.iter().map(|e| e.payload.type_name()).collect();
    assert_eq!(
        types,
        vec![
            "turn.started",
            "thinking.delta",
            "message.delta",
            "message.delta",
            "message.settled",
            "thinking.settled",
            "tool.started",
            "tool.updated",
            "tool.completed",
            "plan.updated",
            "notice",
            "turn.ended",
        ]
    );
    for ev in &hub.events {
        assert_eq!(ev.source.agent.as_deref(), Some("dsh"));
        assert_eq!(ev.source.backend.as_deref(), Some("dsh-acp"));
    }
    let settled = hub.events.iter().find_map(|e| match &e.payload {
        BerryEventPayload::MessageSettled { final_text, .. } => Some(final_text.clone()),
        _ => None,
    });
    assert_eq!(settled.as_deref(), Some("Hello world"));
    assert_eq!(hub.receipts.len(), 1);
    assert_eq!(hub.receipts[0].state, "applied");
    assert_eq!(hub.receipts[0].error, None);
}

#[derive(Clone, Copy, Debug)]
enum MismatchKind {
    Permission,
    Question,
}

/// Fake hub for M-04 session-bound broker tests: when the runner emits its
/// first `permission.requested` / `question.requested`, reply with a decision
/// addressed to a DIFFERENT session, wait for two heartbeats (proving the
/// waiter is still pending and no resolve/cancel event was emitted), then
/// reply with the correct session.
async fn fake_hub_session_mismatch(listener: TcpListener, kind: MismatchKind) -> HubResult {
    let (tcp, _) = listener.accept().await.expect("accept runner");
    let ws = tokio_tungstenite::accept_async(tcp)
        .await
        .expect("ws handshake");
    let (mut sink, mut stream) = ws.split();

    let mut result = HubResult::default();
    let setup = async {
        loop {
            let msg = stream.next().await.expect("ws frame").expect("ws frame ok");
            let Message::Text(text) = msg else { continue };
            let frame: AnyFrame = match serde_json::from_str(text.as_str()) {
                Ok(f) => f,
                Err(_) => continue,
            };
            match frame.method.as_deref() {
                Some(m) if m == methods::RUNNER_HELLO => {
                    let id = frame.id.clone().expect("hello id");
                    assert_eq!(id, "hello-1");
                    let hello: RunnerHello =
                        serde_json::from_value(frame.params.clone().unwrap_or(Value::Null))
                            .expect("RunnerHello params");
                    result.hello = Some(hello);
                    let resp = RpcResponse {
                        id,
                        result: Some(json!({
                            "hubVersion": "test",
                            "protocolVersion": 1,
                            "apiVersion": 1
                        })),
                        error: None,
                    };
                    sink.send(Message::Text(serde_json::to_string(&resp).unwrap().into()))
                        .await
                        .unwrap();
                }
                Some(m) if m == methods::RUNNER_HEARTBEAT => {
                    result
                        .heartbeats
                        .push(frame.params.clone().unwrap_or(Value::Null));
                    break;
                }
                _ => {}
            }
        }
    };
    tokio::time::timeout(Duration::from_secs(20), setup)
        .await
        .expect("hello + first heartbeat within 20s");

    let prompt_params = PromptCommandParams {
        command_id: "cmd-1".into(),
        session_id: "sess-1".into(),
        prompt: "hi".into(),
        client_message_id: None,
        cwd: None,
        attachments: None,
        session: None,
        turn_number: None,
        turn_id: None,
    };
    let prompt = RpcNotification {
        method: methods::HUB_COMMAND_PROMPT.into(),
        params: Some(serde_json::to_value(prompt_params).unwrap()),
    };
    sink.send(Message::Text(
        serde_json::to_string(&prompt).unwrap().into(),
    ))
    .await
    .unwrap();

    let mut mismatched_sent = false;
    let mut pending_wrong: Option<(MismatchKind, String)> = None;
    let mut heartbeats_after_wrong = 0u32;
    let mut correct_sent = false;

    let collect = async {
        loop {
            let msg = stream
                .next()
                .await
                .expect("runner frame")
                .expect("ws frame ok");
            let Message::Text(text) = msg else { continue };
            let frame: AnyFrame = match serde_json::from_str(text.as_str()) {
                Ok(f) => f,
                Err(_) => continue,
            };

            if let Some(reply) = answer_session_state(&frame, &mut result, false) {
                sink.send(Message::Text(reply.into())).await.unwrap();
                continue;
            }
            let received = ReceivedFrame {
                method: frame.method.clone().unwrap_or_default(),
                params: frame.params.clone().unwrap_or(Value::Null),
            };
            match received.method.as_str() {
                m if m == methods::RUNNER_HEARTBEAT => {
                    result.heartbeats.push(received.params);
                    if pending_wrong.is_some() {
                        heartbeats_after_wrong += 1;
                        if heartbeats_after_wrong >= 2 {
                            let (pending_kind, request_id) = pending_wrong.take().unwrap();
                            let respond = match pending_kind {
                                MismatchKind::Permission => RpcNotification {
                                    method: methods::HUB_COMMAND_RESPOND_PERMISSION.into(),
                                    params: Some(
                                        serde_json::to_value(RespondPermissionParams {
                                            command_id: "cmd-perm-1".into(),
                                            session_id: "sess-1".into(),
                                            request_id,
                                            option_id: Some("allow".into()),
                                            payload: None,
                                        })
                                        .unwrap(),
                                    ),
                                },
                                MismatchKind::Question => RpcNotification {
                                    method: methods::HUB_COMMAND_RESPOND_QUESTION.into(),
                                    params: Some(
                                        serde_json::to_value(RespondQuestionParams {
                                            command_id: "cmd-q-1".into(),
                                            session_id: "sess-1".into(),
                                            request_id,
                                            answers: Some(json!({"choice": "A"})),
                                        })
                                        .unwrap(),
                                    ),
                                },
                            };
                            sink.send(Message::Text(
                                serde_json::to_string(&respond).unwrap().into(),
                            ))
                            .await
                            .unwrap();
                            correct_sent = true;
                        }
                    }
                }
                m if m == methods::RUNNER_EVENT => {
                    let batch: RunnerEventBatch =
                        serde_json::from_value(received.params).expect("RunnerEventBatch");
                    for ev in batch.events {
                        if let Some((pending_kind, request_id)) = &pending_wrong {
                            let premature = match (&ev.payload, pending_kind) {
                                (
                                    BerryEventPayload::PermissionResolved {
                                        request_id: rid, ..
                                    }
                                    | BerryEventPayload::PermissionCancelled {
                                        request_id: rid, ..
                                    },
                                    MismatchKind::Permission,
                                ) => rid == request_id,
                                (
                                    BerryEventPayload::QuestionResolved {
                                        request_id: rid, ..
                                    }
                                    | BerryEventPayload::QuestionCancelled {
                                        request_id: rid, ..
                                    },
                                    MismatchKind::Question,
                                ) => rid == request_id,
                                _ => false,
                            };
                            assert!(
                                !premature,
                                "wrong-session decision resolved/cancelled the waiter: {ev:?}"
                            );
                        }
                        if !mismatched_sent {
                            match (&ev.payload, kind) {
                                (
                                    BerryEventPayload::PermissionRequested { request },
                                    MismatchKind::Permission,
                                ) => {
                                    let respond = RpcNotification {
                                        method: methods::HUB_COMMAND_RESPOND_PERMISSION.into(),
                                        params: Some(
                                            serde_json::to_value(RespondPermissionParams {
                                                command_id: "cmd-perm-wrong".into(),
                                                session_id: "intruder-session".into(),
                                                request_id: request.request_id.clone(),
                                                option_id: Some("reject".into()),
                                                payload: None,
                                            })
                                            .unwrap(),
                                        ),
                                    };
                                    sink.send(Message::Text(
                                        serde_json::to_string(&respond).unwrap().into(),
                                    ))
                                    .await
                                    .unwrap();
                                    pending_wrong = Some((
                                        MismatchKind::Permission,
                                        request.request_id.clone(),
                                    ));
                                    heartbeats_after_wrong = 0;
                                    mismatched_sent = true;
                                }
                                (
                                    BerryEventPayload::QuestionRequested { question },
                                    MismatchKind::Question,
                                ) => {
                                    let respond = RpcNotification {
                                        method: methods::HUB_COMMAND_RESPOND_QUESTION.into(),
                                        params: Some(
                                            serde_json::to_value(RespondQuestionParams {
                                                command_id: "cmd-q-wrong".into(),
                                                session_id: "intruder-session".into(),
                                                request_id: question.request_id.clone(),
                                                answers: Some(json!({"choice": "B"})),
                                            })
                                            .unwrap(),
                                        ),
                                    };
                                    sink.send(Message::Text(
                                        serde_json::to_string(&respond).unwrap().into(),
                                    ))
                                    .await
                                    .unwrap();
                                    pending_wrong =
                                        Some((MismatchKind::Question, question.request_id.clone()));
                                    heartbeats_after_wrong = 0;
                                    mismatched_sent = true;
                                }
                                _ => {}
                            }
                        }
                        result.events.push(ev);
                    }
                }
                m if m == methods::RUNNER_COMMAND_RECEIPT => {
                    let receipt: RunnerCommandReceipt =
                        serde_json::from_value(received.params).expect("RunnerCommandReceipt");
                    if receipt.state == "accepted" {
                        continue;
                    }
                    let done = receipt.command_id == "cmd-1";
                    result.receipts.push(receipt);
                    if done {
                        assert!(mismatched_sent, "expected a pending request to probe");
                        assert!(correct_sent, "correct-session response was never sent");
                        break;
                    }
                }
                _ => {}
            }
        }
    };
    tokio::time::timeout(Duration::from_secs(10), collect)
        .await
        .expect("receipt within 10s");
    result
}

async fn drive_session_mismatch(kind: MismatchKind, agent_spec: String) -> HubResult {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let hub = tokio::spawn(fake_hub_session_mismatch(listener, kind));

    let shutdown = CancellationToken::new();
    let config = RunnerConfig {
        hub_url: format!("ws://{addr}/ws/v1/runner"),
        token: "test-token".into(),
        machine_id: "machine-test".into(),
        agent_spec,
        cwd: None,
        heartbeat_ms: 25,
        permissions: PermissionMode::Defer,
        namespace: None,
        ..Default::default()
    };
    let shutdown_clone = shutdown.clone();
    let runner =
        tokio::spawn(async move { berry_runner::run_forever(config, shutdown_clone).await });

    let hub_result = tokio::time::timeout(Duration::from_secs(20), hub)
        .await
        .expect("fake hub finished in time")
        .expect("fake hub task ok");

    shutdown.cancel();
    let runner_result = tokio::time::timeout(Duration::from_secs(20), runner)
        .await
        .expect("runner stops after shutdown")
        .expect("runner task ok");
    assert!(
        runner_result.is_ok(),
        "runner loop error: {runner_result:?}"
    );
    hub_result
}

#[tokio::test]
async fn runner_permission_wrong_session_is_ignored_until_matching_session() {
    let spec = format!("acp:{} --permission", mock_agent_path());
    let hub = drive_session_mismatch(MismatchKind::Permission, spec).await;
    assert_event_invariants(&hub.events);
    let types: Vec<&str> = hub.events.iter().map(|e| e.payload.type_name()).collect();
    assert!(types.contains(&"permission.requested"), "types: {types:?}");
    assert!(types.contains(&"permission.resolved"), "types: {types:?}");
    assert!(
        !types.contains(&"permission.cancelled"),
        "wrong-session decision must not cancel: {types:?}"
    );
    let resolved: Vec<(String, Option<String>, String, Option<String>)> = hub
        .events
        .iter()
        .filter_map(|e| match &e.payload {
            BerryEventPayload::PermissionResolved {
                request_id,
                option_id,
                outcome,
                resolved_by,
            } => Some((
                request_id.clone(),
                option_id.clone(),
                outcome.clone(),
                resolved_by.clone(),
            )),
            _ => None,
        })
        .collect();
    assert_eq!(
        resolved.len(),
        1,
        "only the correct-session decision resolves"
    );
    assert_eq!(resolved[0].1.as_deref(), Some("allow"));
    assert_eq!(resolved[0].2, "selected");
    assert_eq!(resolved[0].3.as_deref(), Some("client"));
    assert_eq!(hub.receipts.len(), 1);
    assert_eq!(hub.receipts[0].state, "applied");
}

#[tokio::test]
async fn runner_question_wrong_session_is_ignored_until_matching_session() {
    let spec = format!("mock:{} --question", mock_agent_path());
    let hub = drive_session_mismatch(MismatchKind::Question, spec).await;
    assert_event_invariants(&hub.events);
    let types: Vec<&str> = hub.events.iter().map(|e| e.payload.type_name()).collect();
    assert!(types.contains(&"question.requested"), "types: {types:?}");
    assert!(types.contains(&"question.resolved"), "types: {types:?}");
    assert!(
        !types.contains(&"question.cancelled"),
        "wrong-session answer must not cancel: {types:?}"
    );
    let resolved: Vec<(String, Option<Value>)> = hub
        .events
        .iter()
        .filter_map(|e| match &e.payload {
            BerryEventPayload::QuestionResolved {
                request_id,
                answers,
            } => Some((request_id.clone(), answers.clone())),
            _ => None,
        })
        .collect();
    assert_eq!(
        resolved.len(),
        1,
        "only the correct-session answer resolves"
    );
    assert_eq!(resolved[0].0, "q-q-req-1");
    assert_eq!(resolved[0].1, Some(json!({"choice": "A"})));
    let final_text = hub
        .events
        .iter()
        .find_map(|e| match &e.payload {
            BerryEventPayload::MessageSettled { final_text, .. }
                if final_text.contains("answer:") =>
            {
                Some(final_text.clone())
            }
            _ => None,
        })
        .expect("mock answer message settled");
    assert!(
        final_text.contains("accept"),
        "accepted answer expected, got {final_text:?}"
    );
    assert_eq!(hub.receipts.len(), 1);
    assert_eq!(hub.receipts[0].state, "applied");
}

#[tokio::test]
async fn runner_extended_events_forwarded_to_fake_hub() {
    let (hub, runner_result) = drive_runner(
        false,
        vec![
            "--goal".into(),
            "--workflow".into(),
            "--background".into(),
            "--subagent".into(),
            "--plan-removed".into(),
            "--compaction".into(),
            "--notice".into(),
            "--error".into(),
            "--rate-limit".into(),
        ],
    )
    .await;
    assert!(
        runner_result.is_ok(),
        "runner loop error: {runner_result:?}"
    );
    assert_event_invariants(&hub.events);
    let types: Vec<&str> = hub.events.iter().map(|e| e.payload.type_name()).collect();
    for expected in [
        "goal.updated",
        "goal.cleared",
        "workflow.started",
        "workflow.completed",
        "background.started",
        "background.updated",
        "background.lost",
        "subagent.started",
        "subagent.completed",
        "plan.removed",
        "context.compaction.started",
        "context.compaction.summary",
        "context.compaction.completed",
        "notice",
        "error.occurred",
        "usage.rate_limit",
        "turn.ended",
    ] {
        assert!(
            types.contains(&expected),
            "missing {expected}; got {types:?}"
        );
    }
    let goal = hub
        .events
        .iter()
        .find_map(|e| match &e.payload {
            BerryEventPayload::GoalUpdated { goal } => Some(goal),
            _ => None,
        })
        .expect("goal.updated reached the hub");
    assert_eq!(goal.objective, "ship it");
    assert_eq!(goal.goal_id, "thread-1");
    let workflow = hub
        .events
        .iter()
        .find_map(|e| match &e.payload {
            BerryEventPayload::WorkflowCompleted { workflow } => Some(workflow),
            _ => None,
        })
        .expect("workflow.completed reached the hub");
    assert_eq!(workflow.name.as_deref(), Some("demo"));
    assert_eq!(workflow.return_value.as_deref(), Some("{\"ok\":true}"));
    assert_eq!(hub.receipts.len(), 1);
    assert_eq!(hub.receipts[0].state, "applied");
    assert_eq!(hub.receipts[0].error, None);
}

fn runner_bin_path() -> String {
    if let Some(path) = option_env!("CARGO_BIN_EXE_berry-runner")
        && Path::new(path).exists()
    {
        return path.to_string();
    }
    let exe = std::env::current_exe().expect("current exe");
    let deps = exe.parent().expect("deps dir");
    let debug = deps.parent().expect("debug dir");
    let candidate = debug.join("berry-runner");
    assert!(
        candidate.exists(),
        "runner binary not found at {}",
        candidate.display()
    );
    candidate.to_string_lossy().to_string()
}

// ---------------------------------------------------------------------------
// One runner, several agents: each session runs on the agent it names
// ---------------------------------------------------------------------------

/// A fake hub that sends several prompts at once — for different sessions —
/// and collects until every one has its receipt.
async fn multi_prompt_hub(listener: TcpListener, prompts: Vec<PromptCommandParams>) -> HubResult {
    prompts_hub(listener, prompts, false, false).await
}

/// [`multi_prompt_hub`], with the prompts either all at once or one after
/// another (each once the one before has its receipt — for prompts to one
/// session), and with the hub either keeping a native session id a runner
/// hands up or refusing to.
async fn prompts_hub(
    listener: TcpListener,
    prompts: Vec<PromptCommandParams>,
    sequential: bool,
    refuse_session_state: bool,
) -> HubResult {
    let (tcp, _) = listener.accept().await.expect("accept runner");
    let ws = tokio_tungstenite::accept_async(tcp)
        .await
        .expect("ws handshake");
    let (mut sink, mut stream) = ws.split();
    let mut result = HubResult::default();
    macro_rules! send_prompt {
        ($params:expr) => {{
            let frame = RpcNotification {
                method: methods::HUB_COMMAND_PROMPT.into(),
                params: Some(serde_json::to_value($params).unwrap()),
            };
            sink.send(Message::Text(serde_json::to_string(&frame).unwrap().into()))
                .await
                .unwrap();
        }};
    }

    // Handshake, then the first heartbeat.
    let setup = async {
        loop {
            let msg = stream.next().await.expect("ws frame").expect("ws frame ok");
            let Message::Text(text) = msg else { continue };
            let Ok(frame) = serde_json::from_str::<AnyFrame>(text.as_str()) else {
                continue;
            };
            match frame.method.as_deref() {
                Some(m) if m == methods::RUNNER_HELLO => {
                    let id = frame.id.clone().expect("hello id");
                    result.hello = Some(
                        serde_json::from_value(frame.params.clone().unwrap_or(Value::Null))
                            .expect("RunnerHello params"),
                    );
                    let resp = RpcResponse {
                        id,
                        result: Some(
                            json!({"hubVersion": "test", "protocolVersion": 1, "apiVersion": 1}),
                        ),
                        error: None,
                    };
                    sink.send(Message::Text(serde_json::to_string(&resp).unwrap().into()))
                        .await
                        .unwrap();
                }
                Some(m) if m == methods::RUNNER_HEARTBEAT => break,
                _ => {}
            }
        }
    };
    tokio::time::timeout(Duration::from_secs(20), setup)
        .await
        .expect("hello + first heartbeat within 20s");

    let mut sent = if sequential {
        send_prompt!(&prompts[0]);
        1
    } else {
        for params in &prompts {
            send_prompt!(params);
        }
        prompts.len()
    };

    let collect = async {
        while result.receipts.len() < prompts.len() {
            let msg = stream
                .next()
                .await
                .expect("runner frame")
                .expect("ws frame ok");
            let Message::Text(text) = msg else { continue };
            let Ok(frame) = serde_json::from_str::<AnyFrame>(text.as_str()) else {
                continue;
            };

            if let Some(reply) = answer_session_state(&frame, &mut result, refuse_session_state) {
                sink.send(Message::Text(reply.into())).await.unwrap();
                continue;
            }
            let params = frame.params.clone().unwrap_or(Value::Null);
            match frame.method.as_deref() {
                Some(m) if m == methods::RUNNER_EVENT => {
                    let batch: RunnerEventBatch =
                        serde_json::from_value(params).expect("RunnerEventBatch");
                    result.events.extend(batch.events);
                }
                Some(m) if m == methods::RUNNER_COMMAND_RECEIPT => {
                    let receipt: RunnerCommandReceipt =
                        serde_json::from_value(params).expect("RunnerCommandReceipt");
                    if receipt.state == "accepted" {
                        continue;
                    }
                    result.receipts.push(receipt);
                    if sequential && sent < prompts.len() && result.receipts.len() == sent {
                        send_prompt!(&prompts[sent]);
                        sent += 1;
                    }
                }
                _ => {}
            }
        }
    };
    tokio::time::timeout(Duration::from_secs(20), collect)
        .await
        .expect("every prompt its receipt within 20s");
    result
}

#[tokio::test]
async fn one_runner_runs_each_session_on_its_own_agent() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let prompt = |command_id: &str, session_id: &str, agent: Option<&str>| PromptCommandParams {
        command_id: command_id.into(),
        session_id: session_id.into(),
        prompt: "hi".into(),
        client_message_id: None,
        cwd: None,
        attachments: None,
        session: agent.map(|agent| PromptSession {
            agent: Some(agent.into()),
            ..Default::default()
        }),
        turn_number: None,
        turn_id: None,
    };
    let prompts = vec![
        prompt("cmd-mock", "sess-mock", Some("mock")),
        prompt("cmd-codex", "sess-codex", Some("codex")),
        // No agent stated: the runner's own spec decides.
        prompt("cmd-none", "sess-default", None),
        // A flavor nobody configured a launch for.
        prompt("cmd-dsh", "sess-dsh", Some("dsh")),
    ];
    let hub = tokio::spawn(multi_prompt_hub(listener, prompts));

    let shutdown = CancellationToken::new();
    let config = RunnerConfig {
        hub_url: format!("ws://{addr}/ws/v1/runner"),
        token: "test-token".into(),
        machine_id: "machine-test".into(),
        agent_spec: format!("mock:{}", mock_agent_path()),
        agent_specs: vec![("codex".into(), format!("codex:{}", mock_codex_path()))],
        heartbeat_ms: 25,
        permissions: PermissionMode::Defer,
        ..Default::default()
    };
    let runner_shutdown = shutdown.clone();
    let runner =
        tokio::spawn(async move { berry_runner::run_forever(config, runner_shutdown).await });

    let result = tokio::time::timeout(Duration::from_secs(60), hub)
        .await
        .expect("hub finished in time")
        .expect("hub task ok");
    shutdown.cancel();
    let _ = tokio::time::timeout(Duration::from_secs(20), runner).await;

    // Offered: both configured launches, and no flavor on its own.
    let offered: Vec<String> = result
        .hello
        .unwrap()
        .capabilities
        .unwrap()
        .agents
        .expect("agents array");
    assert!(offered.contains(&"mock".to_string()), "{offered:?}");
    assert!(offered.contains(&"codex".to_string()), "{offered:?}");
    assert!(!offered.contains(&"dsh".to_string()), "{offered:?}");

    let agents_of = |session_id: &str| -> Vec<String> {
        result
            .events
            .iter()
            .filter(|ev| ev.session_id == session_id)
            .filter_map(|ev| ev.source.agent.clone())
            .collect()
    };
    assert!(
        agents_of("sess-mock").iter().all(|agent| agent == "acp"),
        "the `mock` session ran on the ACP adapter: {:?}",
        agents_of("sess-mock")
    );
    assert!(
        agents_of("sess-codex").iter().all(|agent| agent == "codex"),
        "the `codex` session ran on the codex adapter: {:?}",
        agents_of("sess-codex")
    );
    assert!(
        agents_of("sess-default").iter().all(|agent| agent == "acp"),
        "a session naming no agent ran on the runner spec's agent: {:?}",
        agents_of("sess-default")
    );

    let receipt = |command_id: &str| {
        result
            .receipts
            .iter()
            .find(|receipt| receipt.command_id == command_id)
            .unwrap_or_else(|| panic!("receipt for {command_id}: {:?}", result.receipts))
    };
    for command_id in ["cmd-mock", "cmd-codex", "cmd-none"] {
        assert_eq!(receipt(command_id).state, "applied", "{command_id}");
        assert!(receipt(command_id).error.is_none(), "{command_id}");
    }

    // The flavor nobody can launch here: the turn is answered, not dropped.
    let refused = receipt("cmd-dsh");
    assert_eq!(refused.state, "failed");
    assert_eq!(
        refused.error.as_ref().map(|error| error.code.as_str()),
        Some("agent_unsupported")
    );
    let dsh_types: Vec<&str> = result
        .events
        .iter()
        .filter(|ev| ev.session_id == "sess-dsh")
        .map(|ev| ev.payload.type_name())
        .collect();
    assert_eq!(
        dsh_types,
        vec!["turn.started", "error.occurred", "turn.ended"]
    );
}

#[tokio::test]
async fn a_prompt_carries_the_session_settings_to_a_fresh_runner() {
    // The session was configured before this runner connected: its mode and
    // model arrive with the prompt, so the turn runs as configured.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let prompts = vec![PromptCommandParams {
        command_id: "cmd-1".into(),
        session_id: "sess-1".into(),
        prompt: "hi".into(),
        client_message_id: None,
        cwd: None,
        attachments: None,
        session: Some(PromptSession {
            agent: Some("mock".into()),
            model: Some("stated-model".into()),
            permission_mode: Some("default".into()),
            interaction_mode: None,
            reasoning_effort: Some("high".into()),
            model_launch: None,
            relay: None,
            native_session_id: None,
            history: None,
            bot: None,
            tools: None,
        }),
        turn_number: None,
        turn_id: None,
    }];
    let hub = tokio::spawn(multi_prompt_hub(listener, prompts));

    let shutdown = CancellationToken::new();
    let config = RunnerConfig {
        hub_url: format!("ws://{addr}/ws/v1/runner"),
        token: "test-token".into(),
        machine_id: "machine-test".into(),
        agent_spec: format!("mock:{}", mock_agent_path()),
        heartbeat_ms: 25,
        permissions: PermissionMode::Defer,
        // The runner's own default model loses to the session's.
        model: Some("runner-default-model".into()),
        ..Default::default()
    };
    let runner_shutdown = shutdown.clone();
    let runner =
        tokio::spawn(async move { berry_runner::run_forever(config, runner_shutdown).await });

    let result = tokio::time::timeout(Duration::from_secs(60), hub)
        .await
        .expect("hub finished in time")
        .expect("hub task ok");
    shutdown.cancel();
    let _ = tokio::time::timeout(Duration::from_secs(20), runner).await;

    let started = result
        .events
        .iter()
        .find(|ev| ev.payload.type_name() == "turn.started")
        .expect("turn.started");
    match &started.payload {
        BerryEventPayload::TurnStarted {
            model,
            started_modes,
            ..
        } => {
            assert_eq!(model.as_deref(), Some("stated-model"));
            let _ = started_modes;
        }
        other => panic!("unexpected payload: {other:?}"),
    }
    assert_eq!(receipt_state(&result, "cmd-1").as_str(), "applied");
}

fn receipt_state(result: &HubResult, command_id: &str) -> String {
    result
        .receipts
        .iter()
        .find(|receipt| receipt.command_id == command_id && receipt.state != "accepted")
        .unwrap_or_else(|| panic!("receipt for {command_id}"))
        .state
        .clone()
}

/// A hub that asks `hub.collect` right after the hello, then sends one prompt.
async fn collecting_hub(listener: TcpListener, prompt: PromptCommandParams) -> (Value, HubResult) {
    let (tcp, _) = listener.accept().await.expect("accept runner");
    let ws = tokio_tungstenite::accept_async(tcp)
        .await
        .expect("ws handshake");
    let (mut sink, mut stream) = ws.split();
    let mut result = HubResult::default();

    let mut collect_answer = None;
    let setup = async {
        loop {
            let msg = stream.next().await.expect("ws frame").expect("ws frame ok");
            let text = match msg {
                Message::Text(t) => t.to_string(),
                _ => continue,
            };
            let Ok(frame) = serde_json::from_str::<AnyFrame>(&text) else {
                continue;
            };
            match frame.method.as_deref() {
                Some(m) if m == methods::RUNNER_HELLO => {
                    let id = frame.id.clone().expect("hello id");
                    let hello: RunnerHello =
                        serde_json::from_value(frame.params.clone().unwrap_or(Value::Null))
                            .expect("RunnerHello params");
                    result.hello = Some(hello);
                    let resp = RpcResponse {
                        id,
                        result: Some(json!({
                            "hubVersion": "test",
                            "protocolVersion": 1,
                            "apiVersion": 1
                        })),
                        error: None,
                    };
                    sink.send(Message::Text(serde_json::to_string(&resp).unwrap().into()))
                        .await
                        .unwrap();
                    // The machine's record is missing: the hub asks what it has.
                    let collect = json!({
                        "id": "collect-1",
                        "method": methods::HUB_COLLECT,
                        "params": {"claude": true, "keyEnvNames": ["BERRY_TEST_KEY_NOBODY_SETS"]}
                    });
                    sink.send(Message::Text(
                        serde_json::to_string(&collect).unwrap().into(),
                    ))
                    .await
                    .unwrap();
                }
                Some(m) if m == methods::RUNNER_HEARTBEAT && collect_answer.is_some() => break,
                _ => {}
            }
            if let Some(id) = frame.id.as_deref()
                && id == "collect-1"
            {
                collect_answer = Some(frame.result.clone().unwrap_or(Value::Null));
            }
        }
    };
    tokio::time::timeout(Duration::from_secs(20), setup)
        .await
        .expect("hello + collect answer + first heartbeat within 20s");

    let notification = RpcNotification {
        method: methods::HUB_COMMAND_PROMPT.into(),
        params: Some(serde_json::to_value(prompt).unwrap()),
    };
    sink.send(Message::Text(
        serde_json::to_string(&notification).unwrap().into(),
    ))
    .await
    .unwrap();

    let collect = async {
        loop {
            let msg = stream
                .next()
                .await
                .expect("runner frame")
                .expect("ws frame ok");
            let text = match msg {
                Message::Text(t) => t.to_string(),
                _ => continue,
            };
            let Ok(frame) = serde_json::from_str::<AnyFrame>(&text) else {
                continue;
            };

            if let Some(reply) = answer_session_state(&frame, &mut result, false) {
                sink.send(Message::Text(reply.into())).await.unwrap();
                continue;
            }
            let method = frame.method.clone().unwrap_or_default();
            let params = frame.params.clone().unwrap_or(Value::Null);
            match method.as_str() {
                m if m == methods::RUNNER_HEARTBEAT => result.heartbeats.push(params),
                m if m == methods::RUNNER_EVENT => {
                    let batch: RunnerEventBatch =
                        serde_json::from_value(params).expect("RunnerEventBatch");
                    result.events.extend(batch.events);
                }
                m if m == methods::RUNNER_COMMAND_RECEIPT => {
                    let receipt: RunnerCommandReceipt =
                        serde_json::from_value(params).expect("RunnerCommandReceipt");
                    if receipt.state == "accepted" {
                        continue;
                    }
                    let done = receipt.command_id == "cmd-1";
                    result.receipts.push(receipt);
                    if done {
                        break;
                    }
                }
                _ => {}
            }
        }
    };
    tokio::time::timeout(Duration::from_secs(30), collect)
        .await
        .expect("the prompt answered within 30s");
    (collect_answer.expect("the collect was answered"), result)
}

#[tokio::test]
async fn the_runner_answers_a_collect_and_takes_the_launch_with_the_prompt() {
    use berry_protocol::{ClaudeLaunch, ModelLaunchPlan, RelayGrant};
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let launch = ModelLaunchPlan {
        catalog_revision: 7,
        model: Some("glm-5.4".into()),
        claude: Some(ClaudeLaunch {
            source_id: "src_aaaaaaaa".into(),
            base_url: "https://gw.example.com".into(),
            model: "glm-5.4".into(),
            env: std::collections::BTreeMap::from([(
                "ANTHROPIC_MODEL".to_string(),
                "glm-5.4".to_string(),
            )]),
            key_here: false,
        }),
        dsh: None,
    };
    let relay = RelayGrant {
        url_base: "https://hub.test/api/v1/relay".into(),
        token: "session-token".into(),
        sources: vec!["claude:src_aaaaaaaa".into()],
        expires_at: 0,
    };
    let prompt = PromptCommandParams {
        command_id: "cmd-1".into(),
        session_id: "sess-1".into(),
        prompt: "hi".into(),
        client_message_id: None,
        cwd: None,
        attachments: None,
        session: Some(PromptSession {
            agent: Some("mock".into()),
            model_launch: Some(launch),
            relay: Some(relay),
            ..Default::default()
        }),
        turn_number: None,
        turn_id: None,
    };
    let hub = tokio::spawn(collecting_hub(listener, prompt));

    let shutdown = CancellationToken::new();
    let config = RunnerConfig {
        hub_url: format!("ws://{addr}/ws/v1/runner"),
        token: "test-token".into(),
        machine_id: "machine-test".into(),
        agent_spec: format!("mock:{}", mock_agent_path()),
        heartbeat_ms: 25,
        permissions: PermissionMode::Defer,
        ..Default::default()
    };
    let runner_shutdown = shutdown.clone();
    let runner =
        tokio::spawn(async move { berry_runner::run_forever(config, runner_shutdown).await });

    let (answer, result) = tokio::time::timeout(Duration::from_secs(60), hub)
        .await
        .expect("hub finished in time")
        .expect("hub task ok");
    shutdown.cancel();
    let _ = tokio::time::timeout(Duration::from_secs(20), runner).await;

    // The machine says it can hand its setup up, and the answer is shaped as
    // the hub reads it: a status, and only the keys it was asked for (a
    // variable nobody sets is left out, not sent blank).
    assert_eq!(
        result
            .hello
            .as_ref()
            .unwrap()
            .capabilities
            .as_ref()
            .unwrap()
            .model_setup,
        true
    );
    assert!(answer["claude"]["status"].is_string(), "{answer}");
    assert!(
        ["managed", "legacy", "unconfigured"]
            .contains(&answer["claude"]["status"].as_str().unwrap()),
        "{answer}"
    );
    assert!(answer["keyRefs"].is_object(), "{answer}");
    assert!(
        answer["keyRefs"]
            .get("BERRY_TEST_KEY_NOBODY_SETS")
            .is_none(),
        "{answer}"
    );

    // The turn carries the plan without harm.
    let receipt = receipt_state(&result, "cmd-1");
    assert_eq!(receipt, "applied");
    assert!(
        result
            .events
            .iter()
            .any(|ev| ev.payload.type_name() == "turn.ended")
    );
}

/// One runner connection against a fake hub sending `prompts`: returns what
/// the hub saw. `agent_spec` is the agent the runner serves.
async fn runner_against(
    prompts: Vec<PromptCommandParams>,
    sequential: bool,
    refuse_session_state: bool,
    agent_spec: String,
) -> HubResult {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let hub = tokio::spawn(prompts_hub(
        listener,
        prompts,
        sequential,
        refuse_session_state,
    ));
    let shutdown = CancellationToken::new();
    let config = RunnerConfig {
        hub_url: format!("ws://{addr}/ws/v1/runner"),
        token: "test-token".into(),
        machine_id: "machine-test".into(),
        agent_spec,
        cwd: None,
        heartbeat_ms: 25,
        permissions: PermissionMode::Defer,
        namespace: None,
        ..Default::default()
    };
    let shutdown_clone = shutdown.clone();
    let runner =
        tokio::spawn(async move { berry_runner::run_forever(config, shutdown_clone).await });
    let result = tokio::time::timeout(Duration::from_secs(20), hub)
        .await
        .expect("fake hub finished in time")
        .expect("fake hub task ok");
    shutdown.cancel();
    let _ = runner.await;
    result
}

fn stated_prompt(command_id: &str, native: Option<&str>) -> PromptCommandParams {
    PromptCommandParams {
        command_id: command_id.into(),
        session_id: "sess-1".into(),
        prompt: "hi".into(),
        client_message_id: None,
        cwd: None,
        attachments: None,
        session: Some(PromptSession {
            agent: Some("mock".into()),
            native_session_id: native.map(String::from),
            history: None,
            bot: None,
            ..Default::default()
        }),
        turn_number: None,
        turn_id: None,
    }
}

#[tokio::test]
async fn the_native_id_is_handed_up_before_the_message_and_not_again_once_the_hub_states_it() {
    // H-08: a hub that keeps no native id for the session is handed the id
    // before the session's message goes; one that states the id with the
    // prompt is not asked again, and the session is resumed on that id.
    let result = runner_against(
        vec![
            stated_prompt("cmd-1", None),
            stated_prompt("cmd-2", Some("mock-session-1")),
            stated_prompt("cmd-3", Some("mock-session-1")),
        ],
        true,
        false,
        format!("mock:{} --resume", mock_agent_path()),
    )
    .await;

    for command in ["cmd-1", "cmd-2", "cmd-3"] {
        assert_eq!(receipt_state(&result, command), "applied", "{command}");
    }
    assert_eq!(
        result.session_states.len(),
        1,
        "handed up once — before the first message; the hub stated it with the prompts after: {:?}",
        result.session_states
    );
    assert_eq!(
        result.session_states[0].native_session_id.as_deref(),
        Some("mock-session-1")
    );
    assert_eq!(result.session_states[0].session_id, "sess-1");
    // Every turn ended on it (a turn's end states the native session it ran
    // on; its start may come before the agent has said which).
    let ended: Vec<&BerryEvent> = result
        .events
        .iter()
        .filter(|ev| ev.payload.type_name() == "turn.ended")
        .collect();
    assert_eq!(ended.len(), 3);
    assert!(
        ended
            .iter()
            .all(|ev| ev.source.native_session_id.as_deref() == Some("mock-session-1")),
        "each turn ended on the native session: {:?}",
        ended
            .iter()
            .map(|ev| ev.source.native_session_id.clone())
            .collect::<Vec<_>>()
    );
}

#[tokio::test]
async fn a_native_id_the_hub_cannot_record_means_no_message_is_sent() {
    let result = runner_against(
        vec![stated_prompt("cmd-1", None)],
        false,
        true,
        format!("mock:{}", mock_agent_path()),
    )
    .await;

    assert_eq!(result.session_states.len(), 1, "asked once");
    assert_eq!(receipt_state(&result, "cmd-1"), "failed");
    let types: Vec<&str> = result
        .events
        .iter()
        .map(|ev| ev.payload.type_name())
        .collect();
    assert!(
        !types.contains(&"message.delta") && !types.contains(&"tool.started"),
        "the agent was not set to work: {types:?}"
    );
    let error = result
        .events
        .iter()
        .find(|ev| ev.payload.type_name() == "error.occurred")
        .expect("the failure is said in the session");
    let said = serde_json::to_string(&error.payload).unwrap();
    assert!(
        said.contains("could not be recorded with the hub") && said.contains("the disk is full"),
        "{said}"
    );
}
