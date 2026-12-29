//! Fake-hub integration tests for the B6h runner commands:
//! `hub.command.session_config`, `hub.command.goal`, `hub.command.plan_response`.
//!
//! Each test drives the real runner loop against an in-process fake hub and
//! asserts receipts + observable adapter behavior (mock ACP `session/set_mode`
//! echo, mock Codex RPC marker, mode-change sync events).

use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use berry_protocol::protocol::methods;
use berry_protocol::{
    AnyFrame, BerryEvent, BerryEventPayload, GoalCommandParams, GoalStatus,
    PlanResponseCommandParams, PromptCommandParams, RpcNotification, RpcResponse,
    RunnerCommandReceipt, RunnerEventBatch, RunnerHello, SessionConfigCommandParams,
};
use berry_runner::RunnerConfig;
use berry_runner::config::PermissionMode;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_util::sync::CancellationToken;

mod support;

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
        "mock agent binary not found at {}",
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
        "mock codex binary not found at {}",
        candidate.display()
    );
    candidate.to_string_lossy().to_string()
}

fn temp_marker(name: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let path = std::env::temp_dir().join(format!(
        "berry-runner-extended-{name}-{}-{nanos}.jsonl",
        std::process::id()
    ));
    let _ = std::fs::remove_file(&path);
    path
}

struct TestHub {
    ws: WebSocketStream<TcpStream>,
    hello: RunnerHello,
    events: Vec<BerryEvent>,
    receipts: Vec<RunnerCommandReceipt>,
    shutdown: CancellationToken,
    runner: tokio::task::JoinHandle<Result<(), String>>,
}

impl TestHub {
    async fn connect(agent_spec: String) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let shutdown = CancellationToken::new();
        let config = RunnerConfig {
            hub_url: format!("ws://{addr}/ws/v1/runner"),
            token: "test-token".into(),
            machine_id: "machine-ext".into(),
            agent_spec,
            cwd: None,
            heartbeat_ms: 25,
            permissions: PermissionMode::Defer,
            namespace: None,
            ..support::isolated()
        };
        let shutdown_clone = shutdown.clone();
        let runner =
            tokio::spawn(async move { berry_runner::run_forever(config, shutdown_clone).await });
        let (tcp, _) = tokio::time::timeout(Duration::from_secs(10), listener.accept())
            .await
            .expect("accept runner")
            .expect("accept ok");
        let mut ws = tokio_tungstenite::accept_async(tcp)
            .await
            .expect("ws handshake");
        let hello = loop {
            let msg = tokio::time::timeout(Duration::from_secs(5), ws.next())
                .await
                .expect("hello frame timeout")
                .expect("hello frame")
                .expect("hello frame ok");
            let Message::Text(text) = msg else {
                continue;
            };
            let Ok(frame) = serde_json::from_str::<AnyFrame>(text.as_str()) else {
                continue;
            };
            if frame.method.as_deref() == Some(methods::RUNNER_HELLO) {
                let id = frame.id.clone().expect("hello id");
                let hello: RunnerHello =
                    serde_json::from_value(frame.params.unwrap_or(Value::Null))
                        .expect("RunnerHello params");
                let resp = RpcResponse {
                    id,
                    result: Some(json!({
                        "hubVersion": "test",
                        "protocolVersion": 1,
                        "apiVersion": 1
                    })),
                    error: None,
                };
                ws.send(Message::Text(serde_json::to_string(&resp).unwrap().into()))
                    .await
                    .unwrap();
                break hello;
            }
        };
        Self {
            ws,
            hello,
            events: Vec::new(),
            receipts: Vec::new(),
            shutdown,
            runner,
        }
    }

    async fn send_command<T: serde::Serialize>(&mut self, method: &str, params: &T) {
        let notif = RpcNotification {
            method: method.to_string(),
            params: Some(serde_json::to_value(params).expect("serialize params")),
        };
        self.ws
            .send(Message::Text(serde_json::to_string(&notif).unwrap().into()))
            .await
            .unwrap();
    }

    async fn send_raw_command(&mut self, method: &str, params: Value) {
        let notif = RpcNotification {
            method: method.to_string(),
            params: Some(params),
        };
        self.ws
            .send(Message::Text(serde_json::to_string(&notif).unwrap().into()))
            .await
            .unwrap();
    }

    async fn pump_until<F>(&mut self, timeout: Duration, mut done: F)
    where
        F: FnMut(&TestHub) -> bool,
    {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            if done(self) {
                return;
            }
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                panic!(
                    "timed out waiting; receipts={:?} events={:?}",
                    self.receipts,
                    event_types(&self.events)
                );
            }
            let msg = match tokio::time::timeout(remaining, self.ws.next()).await {
                Ok(Some(Ok(msg))) => msg,
                Ok(Some(Err(err))) => panic!("ws read error: {err}"),
                Ok(None) => panic!("hub ws closed; receipts={:?}", self.receipts),
                Err(_) => panic!(
                    "timed out waiting; receipts={:?} events={:?}",
                    self.receipts,
                    event_types(&self.events)
                ),
            };
            let Message::Text(text) = msg else {
                continue;
            };
            let Ok(frame) = serde_json::from_str::<AnyFrame>(text.as_str()) else {
                continue;
            };
            let params = frame.params.clone().unwrap_or(Value::Null);
            match frame.method.as_deref() {
                Some(m) if m == methods::RUNNER_EVENT => {
                    let batch: RunnerEventBatch =
                        serde_json::from_value(params).expect("RunnerEventBatch");
                    self.events.extend(batch.events);
                }
                Some(m) if m == methods::RUNNER_COMMAND_RECEIPT => {
                    let receipt: RunnerCommandReceipt =
                        serde_json::from_value(params).expect("RunnerCommandReceipt");
                    if receipt.state != "accepted" {
                        self.receipts.push(receipt);
                    }
                }
                // H-08: before a session's first message the runner asks the
                // hub to keep the native session id; a hub that answers it
                // lets the message go.
                Some("runner.session.state") => {
                    support::answer_session_state(&mut self.ws, &frame).await;
                }
                _ => {}
            }
        }
    }

    async fn wait_receipt(&mut self, command_id: &str) -> RunnerCommandReceipt {
        let wanted = command_id.to_string();
        self.pump_until(Duration::from_secs(15), |hub| {
            hub.receipts.iter().any(|r| r.command_id == wanted)
        })
        .await;
        self.receipts
            .iter()
            .find(|r| r.command_id == command_id && r.state != "accepted")
            .cloned()
            .expect("receipt present")
    }

    async fn send_and_wait<T: serde::Serialize>(
        &mut self,
        method: &str,
        params: &T,
        receipt_for: &str,
    ) -> RunnerCommandReceipt {
        self.send_command(method, params).await;
        self.wait_receipt(receipt_for).await
    }

    async fn run_prompt(
        &mut self,
        command_id: &str,
        session_id: &str,
        prompt: &str,
    ) -> RunnerCommandReceipt {
        let params = PromptCommandParams {
            command_id: command_id.into(),
            session_id: session_id.into(),
            prompt: prompt.into(),
            client_message_id: None,
            cwd: None,
            attachments: None,
            session: None,
            turn_number: None,
            turn_id: None,
        };
        self.send_and_wait(methods::HUB_COMMAND_PROMPT, &params, command_id)
            .await
    }

    async fn stop(self) {
        self.shutdown.cancel();
        drop(self.ws);
        let joined = tokio::time::timeout(Duration::from_secs(5), self.runner)
            .await
            .expect("runner stops after shutdown");
        let result = joined.expect("runner task join");
        assert!(result.is_ok(), "runner loop ended cleanly: {result:?}");
    }
}

fn event_types(events: &[BerryEvent]) -> Vec<&'static str> {
    events.iter().map(|e| e.payload.type_name()).collect()
}

fn config_params(
    command_id: &str,
    session_id: &str,
    permission_mode: Option<&str>,
    interaction_mode: Option<&str>,
) -> SessionConfigCommandParams {
    SessionConfigCommandParams {
        command_id: command_id.into(),
        session_id: session_id.into(),
        permission_mode: permission_mode.map(String::from),
        interaction_mode: interaction_mode.map(String::from),
        model: None,
        reasoning_effort: None,
    }
}

fn goal_params(
    command_id: &str,
    session_id: &str,
    command: &str,
    objective: Option<&str>,
    token_budget: Option<i64>,
) -> GoalCommandParams {
    GoalCommandParams {
        command_id: command_id.into(),
        session_id: session_id.into(),
        command: command.into(),
        objective: objective.map(String::from),
        token_budget,
    }
}

fn plan_params(
    command_id: &str,
    session_id: &str,
    plan_id: &str,
    decision: &str,
    feedback: Option<&str>,
) -> PlanResponseCommandParams {
    PlanResponseCommandParams {
        command_id: command_id.into(),
        session_id: session_id.into(),
        plan_id: plan_id.into(),
        decision: decision.into(),
        feedback: feedback.map(String::from),
    }
}

fn error_code(receipt: &RunnerCommandReceipt) -> Option<&str> {
    receipt.error.as_ref().map(|err| err.code.as_str())
}

#[tokio::test]
async fn session_config_records_modes_applies_on_next_turn_and_rejects_invalid() {
    let spec = format!("acp:{} --delay-ms 50", mock_agent_path());
    let mut hub = TestHub::connect(spec).await;
    assert_eq!(hub.hello.machine_id, "machine-ext");

    // 1) Before any turn: configure permissionMode plan + interactionMode default.
    let receipt = hub
        .send_and_wait(
            methods::HUB_COMMAND_SESSION_CONFIG,
            &config_params("cmd-mode-1", "sess-1", Some("plan"), Some("default")),
            "cmd-mode-1",
        )
        .await;
    assert_eq!(receipt.state, "applied");
    assert!(receipt.error.is_none());

    // 2) First turn uses the configured mode: mock accepts session/set_mode
    //    (modeId "plan") and echoes current_mode_update.
    let receipt = hub.run_prompt("cmd-p1", "sess-1", "hi").await;
    assert_eq!(receipt.state, "applied");
    let turn_1_changes: Vec<_> = hub
        .events
        .iter()
        .filter(|e| e.session_id == "sess-1" && e.turn_id.as_deref() == Some("turn_1"))
        .filter_map(|e| match &e.payload {
            BerryEventPayload::SessionModeChanged {
                mode,
                permission_mode,
                interaction_mode,
            } => Some((
                mode.clone(),
                permission_mode.clone(),
                interaction_mode.clone(),
            )),
            _ => None,
        })
        .collect();
    assert!(
        turn_1_changes
            .iter()
            .any(|(mode, _, _)| mode.as_deref() == Some("plan")),
        "expected turn_1 set_mode plan echo; got {turn_1_changes:?}"
    );

    // 3) Mid-turn config: send a prompt, wait for its turn.started, then send
    //    the new config while the delayed turn is still running. The running
    //    turn keeps its snapshot ("plan"); the next turn gets "acceptEdits".
    let prompt_p2 = PromptCommandParams {
        command_id: "cmd-p2".into(),
        session_id: "sess-1".into(),
        prompt: "second".into(),
        client_message_id: None,
        cwd: None,
        attachments: None,
        session: None,
        turn_number: None,
        turn_id: None,
    };
    hub.send_command(methods::HUB_COMMAND_PROMPT, &prompt_p2)
        .await;
    hub.pump_until(Duration::from_secs(10), |hub| {
        hub.events.iter().any(|e| {
            e.turn_id.as_deref() == Some("turn_2") && e.payload.type_name() == "turn.started"
        })
    })
    .await;
    hub.send_command(
        methods::HUB_COMMAND_SESSION_CONFIG,
        &config_params("cmd-mode-2", "sess-1", Some("acceptEdits"), None),
    )
    .await;
    let mid_receipt = hub.wait_receipt("cmd-mode-2").await;
    assert_eq!(mid_receipt.state, "applied");
    assert!(mid_receipt.error.is_none());
    let receipt = hub.wait_receipt("cmd-p2").await;
    assert_eq!(receipt.state, "applied");

    let receipt = hub.run_prompt("cmd-p3", "sess-1", "third").await;
    assert_eq!(receipt.state, "applied");

    let turn_2_modes: Vec<_> = hub
        .events
        .iter()
        .filter(|e| e.turn_id.as_deref() == Some("turn_2"))
        .filter_map(|e| match &e.payload {
            BerryEventPayload::SessionModeChanged { mode, .. } => mode.clone(),
            _ => None,
        })
        .collect();
    assert_eq!(turn_2_modes, vec!["plan".to_string()]);
    let turn_3_modes: Vec<_> = hub
        .events
        .iter()
        .filter(|e| e.turn_id.as_deref() == Some("turn_3"))
        .filter_map(|e| match &e.payload {
            BerryEventPayload::SessionModeChanged { mode, .. } => mode.clone(),
            _ => None,
        })
        .collect();
    assert_eq!(turn_3_modes, vec!["acceptEdits".to_string()]);

    // 4) Invalid params → rejected receipts with explicit error codes.
    let receipt = hub
        .send_and_wait(
            methods::HUB_COMMAND_SESSION_CONFIG,
            &config_params("cmd-bad-mode", "sess-1", Some("bogus"), None),
            "cmd-bad-mode",
        )
        .await;
    assert_eq!(receipt.state, "rejected");
    assert_eq!(error_code(&receipt), Some("invalid_permission_mode"));

    // Flavor allowlist: `yolo` is not a Claude/adapter-default mode.
    let receipt = hub
        .send_and_wait(
            methods::HUB_COMMAND_SESSION_CONFIG,
            &config_params("cmd-bad-flavor", "sess-1", Some("yolo"), None),
            "cmd-bad-flavor",
        )
        .await;
    assert_eq!(receipt.state, "rejected");
    assert_eq!(error_code(&receipt), Some("invalid_permission_mode"));

    let receipt = hub
        .send_and_wait(
            methods::HUB_COMMAND_SESSION_CONFIG,
            &config_params("cmd-bad-im", "sess-1", None, Some("nope")),
            "cmd-bad-im",
        )
        .await;
    assert_eq!(receipt.state, "rejected");
    assert_eq!(error_code(&receipt), Some("invalid_interaction_mode"));

    let receipt = hub
        .send_and_wait(
            methods::HUB_COMMAND_SESSION_CONFIG,
            &config_params("cmd-bad-none", "sess-1", None, None),
            "cmd-bad-none",
        )
        .await;
    assert_eq!(receipt.state, "rejected");
    assert_eq!(error_code(&receipt), Some("invalid_params"));

    // Missing required field → serde failure still answered via raw commandId.
    hub.send_raw_command(
        methods::HUB_COMMAND_SESSION_CONFIG,
        json!({"commandId": "cmd-bad-missing", "permissionMode": "plan"}),
    )
    .await;
    let receipt = hub.wait_receipt("cmd-bad-missing").await;
    assert_eq!(receipt.state, "rejected");
    assert_eq!(error_code(&receipt), Some("invalid_params"));

    hub.stop().await;
}

#[tokio::test]
async fn goal_commands_track_state_without_duplicate_canonical_events() {
    let spec = format!("acp:{}", mock_agent_path());
    let mut hub = TestHub::connect(spec).await;

    let receipt = hub
        .send_and_wait(
            methods::HUB_COMMAND_GOAL,
            &goal_params("cmd-g1", "sess-1", "set", Some("ship it"), Some(100)),
            "cmd-g1",
        )
        .await;
    assert_eq!(receipt.state, "applied");
    assert!(receipt.error.is_none());

    for (id, command) in [
        ("cmd-g2", "pause"),
        ("cmd-g3", "resume"),
        ("cmd-g4", "clear"),
    ] {
        let receipt = hub
            .send_and_wait(
                methods::HUB_COMMAND_GOAL,
                &goal_params(id, "sess-1", command, None, None),
                id,
            )
            .await;
        assert_eq!(receipt.state, "applied", "{command} receipt");
        assert!(receipt.error.is_none());
    }

    let receipt = hub
        .send_and_wait(
            methods::HUB_COMMAND_GOAL,
            &goal_params("cmd-g5", "sess-1", "pause", None, None),
            "cmd-g5",
        )
        .await;
    assert_eq!(receipt.state, "rejected");
    assert_eq!(error_code(&receipt), Some("goal_not_found"));

    let receipt = hub
        .send_and_wait(
            methods::HUB_COMMAND_GOAL,
            &goal_params("cmd-g6", "sess-1", "set", Some("   "), None),
            "cmd-g6",
        )
        .await;
    assert_eq!(receipt.state, "rejected");
    assert_eq!(error_code(&receipt), Some("invalid_params"));

    let receipt = hub
        .send_and_wait(
            methods::HUB_COMMAND_GOAL,
            &goal_params("cmd-g7", "sess-1", "set", Some("x"), Some(-1)),
            "cmd-g7",
        )
        .await;
    assert_eq!(receipt.state, "rejected");
    assert_eq!(error_code(&receipt), Some("invalid_params"));

    let receipt = hub
        .send_and_wait(
            methods::HUB_COMMAND_GOAL,
            &goal_params("cmd-g8", "sess-1", "dance", None, None),
            "cmd-g8",
        )
        .await;
    assert_eq!(receipt.state, "rejected");
    assert_eq!(error_code(&receipt), Some("invalid_params"));

    // Deserialization failure still answered.
    hub.send_raw_command(
        methods::HUB_COMMAND_GOAL,
        json!({"commandId": "cmd-g9", "command": "set", "objective": "x"}),
    )
    .await;
    let receipt = hub.wait_receipt("cmd-g9").await;
    assert_eq!(receipt.state, "rejected");
    assert_eq!(error_code(&receipt), Some("invalid_params"));

    // Active goal conflict → rejected; clear → applied; set again works.
    let receipt = hub
        .send_and_wait(
            methods::HUB_COMMAND_GOAL,
            &goal_params("cmd-g10", "sess-1", "set", Some("again"), None),
            "cmd-g10",
        )
        .await;
    assert_eq!(receipt.state, "applied");
    let receipt = hub
        .send_and_wait(
            methods::HUB_COMMAND_GOAL,
            &goal_params("cmd-g11", "sess-1", "set", Some("again2"), None),
            "cmd-g11",
        )
        .await;
    assert_eq!(receipt.state, "rejected");
    assert_eq!(error_code(&receipt), Some("goal_conflict"));
    let receipt = hub
        .send_and_wait(
            methods::HUB_COMMAND_GOAL,
            &goal_params("cmd-g12", "sess-1", "clear", None, None),
            "cmd-g12",
        )
        .await;
    assert_eq!(receipt.state, "applied");

    // The hub owns canonical `goal.command` / `goal.updated` / `goal.cleared`
    // events for these commands — the runner must not emit duplicates.
    assert!(
        hub.events.is_empty(),
        "runner emitted duplicate goal events for hub commands: {:?}",
        event_types(&hub.events)
    );

    hub.stop().await;
}

#[tokio::test]
async fn plan_response_approve_switches_mode_and_reject_feedbacks_next_prompt() {
    let spec = format!("acp:{} --proposed-plan", mock_agent_path());
    let mut hub = TestHub::connect(spec).await;

    // ---- Session sess-1: approve flow ----
    let receipt = hub
        .send_and_wait(
            methods::HUB_COMMAND_SESSION_CONFIG,
            &config_params("cmd-mode-1", "sess-1", Some("plan"), None),
            "cmd-mode-1",
        )
        .await;
    assert_eq!(receipt.state, "applied");
    let receipt = hub.run_prompt("cmd-p1", "sess-1", "plan it").await;
    assert_eq!(receipt.state, "applied");

    let proposed = hub.events.iter().find_map(|e| match &e.payload {
        BerryEventPayload::PlanUpdated { plan }
            if plan.kind.as_deref() == Some("proposed_plan") =>
        {
            Some(plan.clone())
        }
        _ => None,
    });
    let proposed = proposed.expect("proposed_plan event from mock");
    assert_eq!(proposed.plan_id, "acp-plan-sess-1");

    // Stale plan id → rejected (hub would already reject; defensive local check).
    let receipt = hub
        .send_and_wait(
            methods::HUB_COMMAND_PLAN_RESPONSE,
            &plan_params("cmd-plan-stale", "sess-1", "plan-other", "approve", None),
            "cmd-plan-stale",
        )
        .await;
    assert_eq!(receipt.state, "rejected");
    assert_eq!(error_code(&receipt), Some("stale_plan"));

    // Approve → applied; runner switches plan mode back to default and emits
    // session.mode.changed (no plan.updated duplicate).
    let receipt = hub
        .send_and_wait(
            methods::HUB_COMMAND_PLAN_RESPONSE,
            &plan_params("cmd-plan-1", "sess-1", "acp-plan-sess-1", "approve", None),
            "cmd-plan-1",
        )
        .await;
    assert_eq!(receipt.state, "applied");
    assert!(receipt.error.is_none());
    let mode_sync = hub
        .events
        .iter()
        .find(|e| {
            e.session_id == "sess-1"
                && e.turn_id.is_none()
                && matches!(
                    &e.payload,
                    BerryEventPayload::SessionModeChanged { permission_mode: Some(pm), .. } if pm == "default"
                )
        })
        .expect("session.mode.changed permissionMode default emitted on approve");
    assert_eq!(
        mode_sync.source.native_item_id.as_deref(),
        Some("plan-response:cmd-plan-1")
    );
    assert!(
        !hub.events
            .iter()
            .any(|e| e.turn_id.is_none()
                && matches!(e.payload, BerryEventPayload::PlanUpdated { .. })),
        "runner must not emit plan.updated for a plan_response"
    );

    // Duplicate decision → rejected plan_resolved.
    let receipt = hub
        .send_and_wait(
            methods::HUB_COMMAND_PLAN_RESPONSE,
            &plan_params("cmd-plan-2", "sess-1", "acp-plan-sess-1", "approve", None),
            "cmd-plan-2",
        )
        .await;
    assert_eq!(receipt.state, "rejected");
    assert_eq!(error_code(&receipt), Some("plan_resolved"));

    // Next turn now runs with the relaxed default mode (mock echoes it).
    let receipt = hub.run_prompt("cmd-p2", "sess-1", "execute").await;
    assert_eq!(receipt.state, "applied");
    let turn_2_modes: Vec<_> = hub
        .events
        .iter()
        .filter(|e| e.session_id == "sess-1" && e.turn_id.as_deref() == Some("turn_2"))
        .filter_map(|e| match &e.payload {
            BerryEventPayload::SessionModeChanged { mode, .. } => mode.clone(),
            _ => None,
        })
        .collect();
    assert_eq!(turn_2_modes, vec!["default".to_string()]);

    // ---- Session sess-2: reject flow ----
    let receipt = hub
        .send_and_wait(
            methods::HUB_COMMAND_SESSION_CONFIG,
            &config_params("cmd-mode-s2", "sess-2", Some("plan"), None),
            "cmd-mode-s2",
        )
        .await;
    assert_eq!(receipt.state, "applied");
    let receipt = hub.run_prompt("cmd-s2-p1", "sess-2", "plan it").await;
    assert_eq!(receipt.state, "applied");
    let receipt = hub
        .send_and_wait(
            methods::HUB_COMMAND_PLAN_RESPONSE,
            &plan_params(
                "cmd-s2-pr",
                "sess-2",
                "acp-plan-sess-2",
                "reject",
                Some("add tests"),
            ),
            "cmd-s2-pr",
        )
        .await;
    assert_eq!(receipt.state, "applied");
    assert!(receipt.error.is_none());
    // Reject keeps plan mode: no runner-emitted default mode-change sync.
    assert!(
        hub.events.iter().all(|e| !(e.session_id == "sess-2"
            && e.turn_id.is_none()
            && matches!(
                &e.payload,
                BerryEventPayload::SessionModeChanged {
                    permission_mode: Some(_),
                    ..
                }
            ))),
        "reject must not change the session mode"
    );
    // Next turn still uses plan mode (feedback is carried in the prompt; the
    // prompt-injection itself is covered by the TurnRunner unit test).
    let receipt = hub.run_prompt("cmd-s2-p2", "sess-2", "revise").await;
    assert_eq!(receipt.state, "applied");
    let s2_turn2_modes: Vec<_> = hub
        .events
        .iter()
        .filter(|e| e.session_id == "sess-2" && e.turn_id.as_deref() == Some("turn_2"))
        .filter_map(|e| match &e.payload {
            BerryEventPayload::SessionModeChanged { mode, .. } => mode.clone(),
            _ => None,
        })
        .collect();
    assert_eq!(s2_turn2_modes, vec!["plan".to_string()]);

    // Invalid decision.
    let receipt = hub
        .send_and_wait(
            methods::HUB_COMMAND_PLAN_RESPONSE,
            &plan_params("cmd-s2-bad", "sess-2", "acp-plan-sess-2", "maybe", None),
            "cmd-s2-bad",
        )
        .await;
    assert_eq!(receipt.state, "rejected");
    assert_eq!(error_code(&receipt), Some("invalid_params"));

    // ---- Session sess-3: todo_list plan is not a proposed plan ----
    // A plain mock (without `--proposed-plan`) only emits the regular todo plan.
    hub.stop().await;
    let mut plain = TestHub::connect(format!("acp:{}", mock_agent_path())).await;
    let receipt = plain.run_prompt("cmd-s3-p1", "sess-3", "todo").await;
    assert_eq!(receipt.state, "applied");
    let todo_plan = plain.events.iter().find_map(|e| match &e.payload {
        BerryEventPayload::PlanUpdated { plan } if plan.kind.as_deref() == Some("todo_list") => {
            Some(plan.clone())
        }
        _ => None,
    });
    let todo_plan = todo_plan.expect("todo_list plan event");
    assert_eq!(todo_plan.plan_id, "acp-plan-sess-3");
    let receipt = plain
        .send_and_wait(
            methods::HUB_COMMAND_PLAN_RESPONSE,
            &plan_params("cmd-s3-pr", "sess-3", "acp-plan-sess-3", "approve", None),
            "cmd-s3-pr",
        )
        .await;
    assert_eq!(receipt.state, "rejected");
    assert_eq!(error_code(&receipt), Some("plan_not_proposed"));
    plain.stop().await;
}

#[tokio::test]
async fn codex_applies_session_config_and_tracked_goal_on_next_turn() {
    let marker = temp_marker("codex");
    let spec = format!(
        "codex:{} --goal-rpc --rpc-marker {}",
        mock_codex_path(),
        marker.display()
    );
    let mut hub = TestHub::connect(spec).await;

    let receipt = hub
        .send_and_wait(
            methods::HUB_COMMAND_SESSION_CONFIG,
            &config_params("cmd-cx-mode", "sess-cx", Some("yolo"), Some("plan")),
            "cmd-cx-mode",
        )
        .await;
    assert_eq!(receipt.state, "applied");
    // `plan` is not a codex permissionMode (flavor allowlist) → rejected.
    let receipt = hub
        .send_and_wait(
            methods::HUB_COMMAND_SESSION_CONFIG,
            &config_params("cmd-cx-bad", "sess-cx", Some("plan"), None),
            "cmd-cx-bad",
        )
        .await;
    assert_eq!(receipt.state, "rejected");
    assert_eq!(error_code(&receipt), Some("invalid_permission_mode"));

    let receipt = hub
        .send_and_wait(
            methods::HUB_COMMAND_GOAL,
            &goal_params("cmd-cx-g1", "sess-cx", "set", Some("ship it"), Some(100)),
            "cmd-cx-g1",
        )
        .await;
    assert_eq!(receipt.state, "applied");

    let receipt = hub.run_prompt("cmd-cx-p1", "sess-cx", "hi").await;
    assert_eq!(receipt.state, "applied");

    // Provider goal notification from the mock overwrites the tracked goal.
    let provider_goal = hub.events.iter().find_map(|e| match &e.payload {
        BerryEventPayload::GoalUpdated { goal } if goal.objective == "ship it" => {
            Some(goal.clone())
        }
        _ => None,
    });
    let provider_goal = provider_goal.expect("codex provider goal.updated reached the hub");
    assert_eq!(provider_goal.origin.as_deref(), Some("provider_native"));
    assert_eq!(provider_goal.status, GoalStatus::Active);

    // Pause → next turn replays status "paused" through thread/goal/set.
    let receipt = hub
        .send_and_wait(
            methods::HUB_COMMAND_GOAL,
            &goal_params("cmd-cx-g2", "sess-cx", "pause", None, None),
            "cmd-cx-g2",
        )
        .await;
    assert_eq!(receipt.state, "applied");
    let receipt = hub.run_prompt("cmd-cx-p2", "sess-cx", "again").await;
    assert_eq!(receipt.state, "applied");

    // Clear → next turn has no tracked goal, so no third thread/goal/set.
    let receipt = hub
        .send_and_wait(
            methods::HUB_COMMAND_GOAL,
            &goal_params("cmd-cx-g3", "sess-cx", "clear", None, None),
            "cmd-cx-g3",
        )
        .await;
    assert_eq!(receipt.state, "applied");
    let receipt = hub.run_prompt("cmd-cx-p3", "sess-cx", "done").await;
    assert_eq!(receipt.state, "applied");

    let text = std::fs::read_to_string(&marker).expect("rpc marker written");
    let lines: Vec<Value> = text
        .lines()
        .filter(|line| !line.trim().is_empty())
        .map(|line| serde_json::from_str(line).expect("marker line json"))
        .collect();
    let calls: Vec<&Value> = lines
        .iter()
        .filter(|entry| entry["method"] == "thread/goal/set")
        .collect();
    assert_eq!(calls.len(), 2, "one thread/goal/set per active/paused turn");
    assert_eq!(calls[0]["params"]["threadId"], "mock-thread-1");
    assert_eq!(calls[0]["params"]["objective"], "ship it");
    assert_eq!(calls[0]["params"]["status"], "active");
    assert_eq!(calls[0]["params"]["tokenBudget"], 100);
    assert_eq!(calls[1]["params"]["status"], "paused");
    assert_eq!(calls[1]["params"]["objective"], "ship it");

    // thread/start carried the yolo sandbox; turn/start carried sandboxPolicy
    // + collaborationMode plan with the resolved model.
    // H-08: the first turn starts a fresh thread; later turns in the same
    // session resume the persisted/cached native thread id via `thread/resume`
    // (the same thread params, including the sandbox mapping, are sent).
    let thread_starts: Vec<&Value> = lines
        .iter()
        .filter(|entry| entry["method"] == "thread/start")
        .collect();
    assert_eq!(thread_starts.len(), 1);
    let thread_resumes: Vec<&Value> = lines
        .iter()
        .filter(|entry| entry["method"] == "thread/resume")
        .collect();
    assert_eq!(thread_resumes.len(), 2);
    for entry in thread_starts.iter().chain(thread_resumes.iter()) {
        assert_eq!(entry["params"]["sandbox"], "danger-full-access");
        // yolo maps to Codex's `never` approval policy (the permission bridge
        // answers approvals for interactive modes; yolo never asks).
        assert_eq!(entry["params"]["approvalPolicy"], "never");
    }
    for entry in &thread_resumes {
        assert_eq!(entry["params"]["threadId"], "mock-thread-1");
    }
    let turn_starts: Vec<&Value> = lines
        .iter()
        .filter(|entry| entry["method"] == "turn/start")
        .collect();
    assert_eq!(turn_starts.len(), 3);
    for entry in &turn_starts {
        assert_eq!(entry["params"]["sandboxPolicy"]["type"], "dangerFullAccess");
        assert_eq!(entry["params"]["collaborationMode"]["mode"], "plan");
        assert_eq!(
            entry["params"]["collaborationMode"]["settings"]["model"],
            "mock-model"
        );
    }

    let _ = std::fs::remove_file(&marker);
    hub.stop().await;
}
