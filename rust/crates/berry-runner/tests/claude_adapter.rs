use std::os::unix::fs::PermissionsExt;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use berry_protocol::{BerryEvent, BerryEventPayload, SourceKind};
use berry_runner::claude::ClaudeAdapter;
use berry_runner::{AgentAdapter, TurnRunner};
use tokio_util::sync::CancellationToken;

fn write_fake_claude(script_body: &str) -> std::path::PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    static NEXT_TMP: AtomicU64 = AtomicU64::new(0);
    let unique = NEXT_TMP.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!(
        "berry-runner-claude-{}-{nanos}-{unique:x}",
        std::process::id()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("fake-claude.sh");
    std::fs::write(&path, script_body).unwrap();
    let mut perms = std::fs::metadata(&path).unwrap().permissions();
    perms.set_mode(0o755);
    std::fs::set_permissions(&path, perms).unwrap();
    path
}

fn types(events: &[BerryEvent]) -> Vec<&'static str> {
    events.iter().map(|e| e.payload.type_name()).collect()
}

#[tokio::test]
async fn claude_adapter_runs_fixture_script_end_to_end() {
    let script = r#"#!/bin/sh
cat <<'EOF'
{"type":"system","subtype":"init","session_id":"s1"}
{"type":"stream_event","event":{"type":"message_start","message":{"id":"m1","usage":{"input_tokens":4,"cache_read_input_tokens":3}}}}
{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Hello "}}}
{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"world"}}}
{"type":"assistant","message":{"content":[{"type":"text","text":"Hello world"},{"type":"tool_use","id":"tu_1","name":"Read","input":{"path":"x"}}]}}
{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tu_1","content":"body"}]}}
{"type":"result","subtype":"success","is_error":false,"num_turns":2,"duration_ms":42,"usage":{"input_tokens":7,"output_tokens":3}}
EOF
"#;
    let path = write_fake_claude(script);
    let adapter = ClaudeAdapter::from_spec(&format!("claude:{}", path.display()));
    assert_eq!(adapter.name(), "claude");
    let runner = TurnRunner::new("sess-claude", Arc::new(adapter));
    let events = Arc::new(Mutex::new(Vec::<BerryEvent>::new()));
    let sink = events.clone();
    let outcome = runner
        .run_prompt(
            "turn_1".to_string(),
            "hi".to_string(),
            None,
            CancellationToken::new(),
            move |ev| sink.lock().unwrap().push(ev),
        )
        .await;

    assert_eq!(outcome.outcome, "completed");
    assert_eq!(outcome.stop_reason.as_deref(), Some("end_turn"));
    assert_eq!(outcome.num_turns, Some(2));
    assert!(outcome.error.is_none());

    let events = events.lock().unwrap().clone();
    assert_eq!(
        types(&events),
        vec![
            "turn.started",
            "message.delta",
            "message.delta",
            "tool.started",
            "message.settled",
            "tool.completed",
            "usage.updated",
            "usage.round_summary",
            "turn.ended",
        ]
    );
    let mut ids = std::collections::HashSet::new();
    let mut last_seq = 0;
    for ev in &events {
        assert!(ids.insert(ev.event_id.clone()), "duplicate event_id");
        let seq = ev.source_seq.expect("source_seq");
        assert!(seq > last_seq);
        last_seq = seq;
        assert_eq!(ev.session_id, "sess-claude");
        assert_eq!(ev.source.kind, SourceKind::Agent);
        assert_eq!(ev.source.agent.as_deref(), Some("claude"));
        assert_eq!(ev.source.backend.as_deref(), Some("claude-stream-json"));
    }
    match &events[1].payload {
        BerryEventPayload::MessageDelta {
            stream,
            offset,
            delta,
            ..
        } => {
            assert_eq!(stream.stream_id, "msg-turn_1");
            assert_eq!(*offset, 0);
            assert_eq!(delta, "Hello ");
        }
        other => panic!("expected message.delta, got {other:?}"),
    }
    match &events[2].payload {
        BerryEventPayload::MessageDelta { offset, delta, .. } => {
            assert_eq!(*offset, 6);
            assert_eq!(delta, "world");
        }
        other => panic!("expected message.delta, got {other:?}"),
    }
    match &events[3].payload {
        BerryEventPayload::ToolStarted { tool } => {
            assert_eq!(tool.call_id, "tu_1");
            assert_eq!(tool.name.as_deref(), Some("Read"));
        }
        other => panic!("expected tool.started, got {other:?}"),
    }
    match &events[5].payload {
        BerryEventPayload::ToolCompleted { tool } => {
            assert_eq!(tool.call_id, "tu_1");
            assert_eq!(tool.output, Some(serde_json::json!("body")));
        }
        other => panic!("expected tool.completed, got {other:?}"),
    }
    match &events[6].payload {
        BerryEventPayload::UsageUpdated { usage } => {
            assert_eq!(usage.input_tokens, 7);
            assert_eq!(usage.output_tokens, 3);
            assert_eq!(usage.total_tokens, Some(10));
            assert_eq!(usage.context_tokens, Some(7));
        }
        other => panic!("expected usage.updated, got {other:?}"),
    }
    match &events[4].payload {
        BerryEventPayload::MessageSettled {
            stream,
            item_id,
            final_text,
            ..
        } => {
            assert_eq!(stream.stream_id, "msg-turn_1");
            assert_eq!(item_id.as_deref(), Some("msg-turn_1"));
            assert_eq!(final_text, "Hello world");
        }
        other => panic!("expected message.settled, got {other:?}"),
    }
    // The turn produced a text reply ("Hello world"), so no
    // "ended without a reply" notice is emitted (Constitution G7).
    match &events[8].payload {
        BerryEventPayload::TurnEnded {
            outcome,
            stop_reason,
            num_turns,
            error,
            ..
        } => {
            assert_eq!(outcome, "completed");
            assert_eq!(stop_reason.as_deref(), Some("end_turn"));
            assert_eq!(*num_turns, Some(2));
            assert_eq!(*error, None);
        }
        other => panic!("expected turn.ended, got {other:?}"),
    }
    let _ = std::fs::remove_dir_all(path.parent().unwrap());
}

/// The real CLI prints its `result` and then waits for the next message as long
/// as its input is open — the SDK's long-lived process. This runner gives a
/// process one prompt, so the turn ends there: the input is closed and the CLI
/// exits, instead of the turn staying open until the person cancels it
/// (2026-12-29: every Claude turn on the Rust runner did).
#[tokio::test]
async fn a_cli_that_waits_for_more_input_after_its_result_ends_the_turn() {
    let script = r#"#!/bin/sh
cat <<'EOF'
{"type":"system","subtype":"init","session_id":"s1"}
{"type":"assistant","message":{"id":"m1","content":[{"type":"text","text":"Hello world"}],"stop_reason":"end_turn","usage":{"input_tokens":7,"output_tokens":3}}}
{"type":"result","subtype":"success","is_error":false,"num_turns":1,"duration_ms":42,"usage":{"input_tokens":7,"output_tokens":3}}
EOF
# As the real CLI does on an open input: stay up until the input ends.
cat > /dev/null
"#;
    let path = write_fake_claude(script);
    let adapter = ClaudeAdapter::from_spec(&format!("claude:{}", path.display()));
    let runner = TurnRunner::new("sess-claude-lingering", Arc::new(adapter));
    let outcome = tokio::time::timeout(
        std::time::Duration::from_secs(20),
        runner.run_prompt(
            "turn_1".to_string(),
            "hi".to_string(),
            None,
            CancellationToken::new(),
            |_| {},
        ),
    )
    .await
    .expect("the turn ends without a cancel");
    assert_eq!(outcome.outcome, "completed");
    assert_eq!(outcome.stop_reason.as_deref(), Some("end_turn"));
    assert!(outcome.error.is_none(), "{:?}", outcome.error);
    let _ = std::fs::remove_dir_all(path.parent().unwrap());
}

#[tokio::test]
async fn claude_adapter_spawn_failure_fails_turn() {
    let adapter = ClaudeAdapter::new(Some("/definitely/not/a/real/claude-binary".to_string()));
    let runner = TurnRunner::new("sess-claude-err", Arc::new(adapter));
    let events = Arc::new(Mutex::new(Vec::<BerryEvent>::new()));
    let sink = events.clone();
    let outcome = runner
        .run_prompt(
            "turn_1".to_string(),
            "hi".to_string(),
            None,
            CancellationToken::new(),
            move |ev| sink.lock().unwrap().push(ev),
        )
        .await;
    assert_eq!(outcome.outcome, "failed");
    assert!(outcome.error.is_some());
    let events = events.lock().unwrap().clone();
    assert_eq!(
        types(&events),
        vec!["turn.started", "error.occurred", "turn.ended"]
    );
}

#[tokio::test]
async fn claude_adapter_nonzero_exit_without_result_fails() {
    let path = write_fake_claude("#!/bin/sh\nexit 3\n");
    let adapter = ClaudeAdapter::from_spec(&format!("claude:{}", path.display()));
    let runner = TurnRunner::new("sess-claude-exit", Arc::new(adapter));
    let events = Arc::new(Mutex::new(Vec::<BerryEvent>::new()));
    let sink = events.clone();
    let outcome = runner
        .run_prompt(
            "turn_1".to_string(),
            "hi".to_string(),
            None,
            CancellationToken::new(),
            move |ev| sink.lock().unwrap().push(ev),
        )
        .await;
    assert_eq!(outcome.outcome, "failed");
    assert!(outcome.error.unwrap_or_default().contains("exited"));
    let _ = std::fs::remove_dir_all(path.parent().unwrap());
}

#[tokio::test]
async fn claude_adapter_applies_session_config_permission_mode_on_next_turn() {
    let script = r#"#!/bin/sh
printf '%s\n' "$@" > "$(dirname "$0")/args.txt"
cat <<'JSON'
{"type":"result","subtype":"success","is_error":false,"num_turns":1,"duration_ms":1}
JSON
"#;
    let path = write_fake_claude(script);
    let args_path = path.parent().unwrap().join("args.txt");

    let run = |runner: berry_runner::TurnRunner| async move {
        let events = Arc::new(Mutex::new(Vec::<BerryEvent>::new()));
        let sink = events.clone();
        let outcome = runner
            .run_prompt(
                "turn_1".to_string(),
                "hi".to_string(),
                None,
                CancellationToken::new(),
                move |ev| sink.lock().unwrap().push(ev),
            )
            .await;
        assert_eq!(outcome.outcome, "completed");
    };

    // `acceptEdits` → `--permission-mode acceptEdits`.
    let adapter: Arc<dyn berry_runner::AgentAdapter> = Arc::new(ClaudeAdapter::from_spec(
        &format!("claude:{}", path.display()),
    ));
    let runner = TurnRunner::new("sess-claude-mode", adapter.clone());
    runner.apply_session_config(berry_runner::commands::SessionConfigState {
        permission_mode: Some("acceptEdits".into()),
        interaction_mode: None,
        ..Default::default()
    });
    run(runner).await;
    let args: Vec<String> = std::fs::read_to_string(&args_path)
        .expect("args written")
        .lines()
        .map(String::from)
        .collect();
    let flag_pos = args
        .iter()
        .position(|arg| arg == "--permission-mode")
        .expect("--permission-mode present");
    assert_eq!(
        args.get(flag_pos + 1).map(String::as_str),
        Some("acceptEdits")
    );

    // `auto` has no CLI mapping → recorded only, no flag added.
    let runner = TurnRunner::new("sess-claude-mode", adapter.clone());
    runner.apply_session_config(berry_runner::commands::SessionConfigState {
        permission_mode: Some("auto".into()),
        interaction_mode: None,
        ..Default::default()
    });
    run(runner).await;
    let args: Vec<String> = std::fs::read_to_string(&args_path)
        .expect("args written")
        .lines()
        .map(String::from)
        .collect();
    assert!(!args.iter().any(|arg| arg == "--permission-mode"));

    // permissionMode default + interactionMode plan → effective plan.
    let runner = TurnRunner::new("sess-claude-mode", adapter.clone());
    runner.apply_session_config(berry_runner::commands::SessionConfigState {
        permission_mode: Some("default".into()),
        interaction_mode: Some("plan".into()),
        ..Default::default()
    });
    run(runner).await;
    let args: Vec<String> = std::fs::read_to_string(&args_path)
        .expect("args written")
        .lines()
        .map(String::from)
        .collect();
    let flag_pos = args
        .iter()
        .position(|arg| arg == "--permission-mode")
        .expect("--permission-mode present");
    assert_eq!(args.get(flag_pos + 1).map(String::as_str), Some("plan"));

    // Operator extra args win over the session config.
    let override_adapter: Arc<dyn berry_runner::AgentAdapter> =
        Arc::new(ClaudeAdapter::from_spec(&format!(
            "claude:{} --permission-mode bypassPermissions",
            path.display()
        )));
    let runner = TurnRunner::new("sess-claude-mode", override_adapter);
    runner.apply_session_config(berry_runner::commands::SessionConfigState {
        permission_mode: Some("acceptEdits".into()),
        interaction_mode: None,
        ..Default::default()
    });
    run(runner).await;
    let args: Vec<String> = std::fs::read_to_string(&args_path)
        .expect("args written")
        .lines()
        .map(String::from)
        .collect();
    let flags: Vec<&String> = args
        .iter()
        .filter(|arg| *arg == "--permission-mode")
        .collect();
    assert_eq!(
        flags.len(),
        1,
        "operator --permission-mode is kept once: {args:?}"
    );
    let flag_pos = args
        .iter()
        .position(|arg| arg == "--permission-mode")
        .unwrap();
    assert_eq!(
        args.get(flag_pos + 1).map(String::as_str),
        Some("bypassPermissions")
    );

    let _ = std::fs::remove_dir_all(path.parent().unwrap());
}

fn after<'a>(arg: &str, args: &'a [String]) -> Option<&'a str> {
    args.iter()
        .position(|a| a == arg)
        .and_then(|pos| args.get(pos + 1))
        .map(String::as_str)
}

#[tokio::test]
async fn claude_adapter_starts_the_cli_on_the_stated_launch() {
    // E-08: with a launch plan the CLI is started on the plan's model and
    // effort, and reaches the session's gateway through the hub's relay with
    // the session's token — the machine's own key is never used for it. The
    // launch is given as the process environment and as the CLI's settings
    // file: Claude Code applies its own settings' env over the former, and a
    // machine's may point elsewhere.
    let script = r#"#!/bin/sh
printf '%s\n' "$@" > "$(dirname "$0")/args.txt"
env | grep -E '^(ANTHROPIC_|CLAUDE_)' | sort > "$(dirname "$0")/env.txt"
rm -f "$(dirname "$0")/settings.json" "$(dirname "$0")/settings.mode"
prev=""
for a in "$@"; do
  if [ "$prev" = "--settings" ]; then
    cat "$a" > "$(dirname "$0")/settings.json"
    ls -l "$a" | cut -c1-10 > "$(dirname "$0")/settings.mode"
  fi
  prev="$a"
done
cat <<'JSON'
{"type":"result","subtype":"success","is_error":false,"num_turns":1,"duration_ms":1}
JSON
"#;
    let path = write_fake_claude(script);
    let dir = path.parent().unwrap();
    let read = |name: &str| {
        std::fs::read_to_string(dir.join(name))
            .expect("written by the fake claude")
            .lines()
            .map(String::from)
            .collect::<Vec<String>>()
    };
    let run = |runner: berry_runner::TurnRunner| async move {
        let events = Arc::new(Mutex::new(Vec::<BerryEvent>::new()));
        let sink = events.clone();
        let outcome = runner
            .run_prompt(
                "turn_1".to_string(),
                "hi".to_string(),
                None,
                CancellationToken::new(),
                move |ev| sink.lock().unwrap().push(ev),
            )
            .await;
        assert_eq!(outcome.outcome, "completed");
    };
    // Where this test's launch settings files go, not the runner's state.
    let launch_dir = dir.join("launch");
    let make_adapter =
        |spec: String| ClaudeAdapter::from_spec(&spec).with_launch_settings_dir(&launch_dir);
    let adapter: Arc<dyn berry_runner::AgentAdapter> =
        Arc::new(make_adapter(format!("claude:{}", path.display())));
    let launch = |model: &str| berry_protocol::ModelLaunchPlan {
        catalog_revision: 3,
        model: Some("glm-5.4".into()),
        claude: Some(berry_protocol::ClaudeLaunch {
            source_id: "src_aaaaaaaa".into(),
            base_url: "https://gw.example.com".into(),
            model: model.into(),
            env: std::collections::BTreeMap::from([
                ("ANTHROPIC_API_KEY".to_string(), String::new()),
                ("ANTHROPIC_MODEL".to_string(), "glm-5.4".into()),
                (
                    "ANTHROPIC_DEFAULT_SONNET_MODEL".to_string(),
                    "glm-5.4[1m]".into(),
                ),
            ]),
            key_here: false,
        }),
        dsh: None,
        codex: None,
    };
    let relay = || berry_protocol::RelayGrant {
        url_base: "https://hub.test/api/v1/relay".into(),
        token: "session-token".into(),
        sources: vec!["claude:src_aaaaaaaa".into()],
        expires_at: 0,
    };

    // Through the relay.
    let runner = TurnRunner::new("sess-launch", adapter.clone());
    runner.apply_model_config(None, Some("high".into()));
    runner.apply_model_launch(Some(launch("glm-5.4")), Some(relay()));
    run(runner).await;
    let args = read("args.txt");
    assert_eq!(after("--model", &args), Some("glm-5.4"));
    assert_eq!(after("--effort", &args), Some("high"));
    let env = read("env.txt");
    for line in [
        "ANTHROPIC_API_KEY=",
        "ANTHROPIC_AUTH_TOKEN=session-token",
        "ANTHROPIC_BASE_URL=https://hub.test/api/v1/relay/claude/src_aaaaaaaa",
        "ANTHROPIC_DEFAULT_SONNET_MODEL=glm-5.4[1m]",
        "ANTHROPIC_MODEL=glm-5.4",
    ] {
        assert!(env.iter().any(|l| l == line), "{line} among {env:?}");
    }
    // The same, as the settings file the CLI is started with — this user's
    // own, and gone when the turn is over.
    let settings = after("--settings", &args).expect("a --settings file");
    assert!(
        settings.starts_with(&launch_dir.display().to_string()),
        "{settings}"
    );
    assert_eq!(read("settings.mode"), vec!["-rw-------".to_string()]);
    let mut stated: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(dir.join("settings.json")).expect("copied by the fake claude"),
    )
    .expect("json");
    // The launch gives a machine that names no compaction window of its own
    // the default one — so the file may carry that entry beside the plan's,
    // by whichever machine the test runs (this one names its own; CI does not).
    let window = stated
        .get_mut("env")
        .and_then(serde_json::Value::as_object_mut)
        .and_then(|env| env.remove("CLAUDE_CODE_AUTO_COMPACT_WINDOW"));
    if let Some(window) = &window {
        assert_eq!(window, "900000");
    }
    assert_eq!(
        stated,
        serde_json::json!({"env": {
            "ANTHROPIC_API_KEY": "",
            "ANTHROPIC_AUTH_TOKEN": "session-token",
            "ANTHROPIC_BASE_URL": "https://hub.test/api/v1/relay/claude/src_aaaaaaaa",
            "ANTHROPIC_DEFAULT_SONNET_MODEL": "glm-5.4[1m]",
            "ANTHROPIC_MODEL": "glm-5.4",
        }}),
        "no key but the session's token, nothing else"
    );
    let _ = std::fs::remove_file(dir.join("settings.json"));
    assert!(
        std::fs::read_dir(&launch_dir)
            .map(|mut entries| entries.next().is_none())
            .unwrap_or(true),
        "the settings file is gone when the turn is over"
    );

    // The session's stored model names the gateway: the plan's (default)
    // wins, and the seats decide — no `--model`.
    let runner = TurnRunner::new("sess-launch", adapter.clone());
    runner.apply_model_config(Some("src_aaaaaaaa:glm-5.4".into()), Some("auto".into()));
    runner.apply_model_launch(Some(launch("")), Some(relay()));
    run(runner).await;
    let args = read("args.txt");
    assert!(!args.iter().any(|arg| arg == "--model"), "{args:?}");
    assert!(
        !args.iter().any(|arg| arg == "--effort"),
        "auto is none: {args:?}"
    );

    // No token: the gateway is not reached from this machine, and the CLI
    // runs on what the machine has — nothing of the plan's is set, no
    // settings file among its args.
    let runner = TurnRunner::new("sess-launch", adapter.clone());
    runner.apply_model_launch(Some(launch("glm-5.4")), None);
    run(runner).await;
    let args = read("args.txt");
    assert!(!args.iter().any(|arg| arg == "--settings"), "{args:?}");
    let env = read("env.txt");
    assert!(
        !env.iter()
            .any(|line| line.starts_with("ANTHROPIC_BASE_URL=https://hub.test")),
        "{env:?}"
    );
    assert!(
        !env.iter()
            .any(|line| line == "ANTHROPIC_AUTH_TOKEN=session-token"),
        "{env:?}"
    );

    // Operator extra args win over the plan's model and effort.
    let override_adapter: Arc<dyn berry_runner::AgentAdapter> = Arc::new(make_adapter(format!(
        "claude:{} --model op-model --effort low",
        path.display()
    )));
    let runner = TurnRunner::new("sess-launch", override_adapter);
    runner.apply_model_config(None, Some("high".into()));
    runner.apply_model_launch(Some(launch("glm-5.4")), Some(relay()));
    run(runner).await;
    let args = read("args.txt");
    assert_eq!(
        args.iter().filter(|arg| *arg == "--model").count(),
        1,
        "{args:?}"
    );
    assert_eq!(after("--model", &args), Some("op-model"));
    assert_eq!(
        args.iter().filter(|arg| *arg == "--effort").count(),
        1,
        "{args:?}"
    );
    assert_eq!(after("--effort", &args), Some("low"));
    // The gateway is still the session's, and the launch's settings file is
    // the CLI's last word on settings, after the operator's args.
    let env = read("env.txt");
    assert!(
        env.iter()
            .any(|line| line == "ANTHROPIC_AUTH_TOKEN=session-token"),
        "{env:?}"
    );
    let settings_pos = args
        .iter()
        .position(|arg| arg == "--settings")
        .expect("--settings");
    assert!(
        args.iter()
            .position(|arg| arg == "--effort")
            .expect("--effort")
            < settings_pos,
        "{args:?}"
    );

    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn claude_control_protocol_permission_request_roundtrips_via_broker() {
    use berry_runner::PermissionBroker;
    use berry_runner::claude::{build_claude_permission_record, parse_claude_tool_permission};

    // Pure parser / record shape.
    let frame = serde_json::json!({
        "type": "control_request",
        "request_id": "req-9",
        "request": {
            "subtype": "can_use_tool",
            "tool_name": "Bash",
            "input": {"command": "ls"},
            "tool_use_id": "tu_9",
            "permission_suggestions": [{"type": "addRules", "rules": [{"toolName": "Bash"}], "behavior": "allow", "destination": "session"}],
            "decision_reason": "Bash needs permission"
        }
    });
    let parsed = parse_claude_tool_permission(&frame).expect("control_request parses");
    assert_eq!(parsed.request_id, "req-9");
    assert_eq!(parsed.tool_name, "Bash");
    assert_eq!(parsed.tool_use_id.as_deref(), Some("tu_9"));
    assert_eq!(
        parsed.decision_reason.as_deref(),
        Some("Bash needs permission")
    );
    assert!(parsed.permission_suggestions.is_some());
    assert!(parse_claude_tool_permission(&serde_json::json!({"type": "assistant"})).is_none());
    let record = build_claude_permission_record("perm-req-9", "s", "t", &parsed);
    assert_eq!(record.tool_call_id.as_deref(), Some("tu_9"));
    assert_eq!(record.kind.as_deref(), Some("approval"));
    assert_eq!(record.description.as_deref(), Some("Bash needs permission"));
    let ids: Vec<&str> = record
        .options
        .iter()
        .map(|o| o.option_id.as_str())
        .collect();
    assert_eq!(
        ids,
        vec!["allow_once", "allow_always", "reject_once", "cancel"]
    );

    // End-to-end: the fake CLI asks for permission over the control channel
    // and reads our answer from stdin.
    let script = r#"#!/bin/sh
printf '%s\n' "$@" > "$(dirname "$0")/args.txt"
read -r first_line
printf '%s\n' "$first_line" > "$(dirname "$0")/first-stdin.txt"
printf '%s\n' '{"type":"system","subtype":"init","session_id":"ctrl-1"}'
printf '%s\n' '{"type":"control_request","request_id":"r1","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{"command":"ls"},"tool_use_id":"tu_1","decision_reason":"needs permission","permission_suggestions":[{"type":"addRules","rules":[{"toolName":"Bash"}],"behavior":"allow","destination":"session"}]}}'
read -r response
printf '%s\n' "$response" > "$(dirname "$0")/control-response.txt"
printf '%s\n' '{"type":"assistant","message":{"id":"m1","content":[{"type":"tool_use","id":"tu_1","name":"Bash","input":{"command":"ls"}}]}}'
printf '%s\n' '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tu_1","content":"listed"}]}}'
printf '%s\n' '{"type":"result","subtype":"success","is_error":false,"num_turns":1}'
"#;
    let path = write_fake_claude(script);
    let dir = path.parent().unwrap().to_path_buf();
    let adapter = ClaudeAdapter::from_spec(&format!("claude:{}", path.display()));
    let broker = Arc::new(PermissionBroker::new());
    let runner =
        TurnRunner::new("sess-claude-ctrl", Arc::new(adapter)).with_permissions(broker.clone());
    let events = Arc::new(Mutex::new(Vec::<BerryEvent>::new()));
    let sink = events.clone();
    let emit_broker = broker.clone();
    let outcome = runner
        .run_prompt(
            "turn_1".to_string(),
            "hi".to_string(),
            None,
            CancellationToken::new(),
            move |ev| {
                if let BerryEventPayload::PermissionRequested { request } = &ev.payload {
                    let broker = emit_broker.clone();
                    let session = ev.session_id.clone();
                    let request_id = request.request_id.clone();
                    tokio::spawn(async move {
                        let _ = broker
                            .resolve(&session, &request_id, Some("allow_always".into()), None)
                            .await;
                    });
                }
                sink.lock().unwrap().push(ev);
            },
        )
        .await;
    assert_eq!(outcome.outcome, "completed");
    let events = events.lock().unwrap().clone();
    let types: Vec<&str> = events.iter().map(|e| e.payload.type_name()).collect();
    assert!(types.contains(&"permission.requested"), "{types:?}");
    assert!(types.contains(&"permission.resolved"), "{types:?}");
    let requested = events
        .iter()
        .find_map(|e| match &e.payload {
            BerryEventPayload::PermissionRequested { request } => Some(request.clone()),
            _ => None,
        })
        .unwrap();
    assert_eq!(requested.request_id, "perm-r1");
    assert_eq!(requested.tool_call_id.as_deref(), Some("tu_1"));
    let resolved = events
        .iter()
        .find_map(|e| match &e.payload {
            BerryEventPayload::PermissionResolved {
                request_id,
                option_id,
                outcome,
                ..
            } => Some((request_id.clone(), option_id.clone(), outcome.clone())),
            _ => None,
        })
        .unwrap();
    assert_eq!(resolved.0, "perm-r1");
    assert_eq!(resolved.1.as_deref(), Some("allow_always"));
    assert_eq!(resolved.2, "selected");

    let args = std::fs::read_to_string(dir.join("args.txt")).unwrap();
    let args: Vec<&str> = args.lines().collect();
    assert!(args.contains(&"--input-format"), "{args:?}");
    assert!(args.iter().position(|a| *a == "stream-json").is_some());
    assert!(args.contains(&"--permission-prompt-tool"), "{args:?}");
    assert!(args.contains(&"stdio"), "{args:?}");
    assert!(
        !args.contains(&"hi"),
        "the prompt travels over stdin, not argv: {args:?}"
    );
    let first: serde_json::Value = serde_json::from_str(
        std::fs::read_to_string(dir.join("first-stdin.txt"))
            .unwrap()
            .trim(),
    )
    .unwrap();
    assert_eq!(first["type"], "user");
    assert_eq!(first["message"]["role"], "user");
    // The SDK's user message: content in blocks, `parent_tool_use_id` null. A
    // bare string content is taken as a plain prompt and the CLI will not run a
    // local command like `/compact` from it (it settles `command_lifecycle`
    // and compacts nothing).
    assert_eq!(
        first["message"]["content"],
        serde_json::json!([{"type": "text", "text": "hi"}])
    );
    assert_eq!(first["session_id"], "");
    assert!(first["parent_tool_use_id"].is_null());

    let response: serde_json::Value = serde_json::from_str(
        std::fs::read_to_string(dir.join("control-response.txt"))
            .unwrap()
            .trim(),
    )
    .unwrap();
    assert_eq!(response["type"], "control_response");
    assert_eq!(response["response"]["subtype"], "success");
    assert_eq!(response["response"]["request_id"], "r1");
    assert_eq!(response["response"]["response"]["behavior"], "allow");
    assert_eq!(
        response["response"]["response"]["updatedInput"],
        serde_json::json!({"command": "ls"})
    );
    assert_eq!(
        response["response"]["response"]["updatedPermissions"][0]["type"],
        "addRules"
    );
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn an_always_allow_answers_the_later_turns_of_the_session_unless_the_valve_guards_them() {
    use berry_runner::PermissionBroker;

    // One fake CLI per turn (a process per turn is how Claude runs): each asks
    // permission for one command and writes the answer it got back.
    let turn = |tag: &'static str, command: &'static str| {
        let script = format!(
            r#"#!/bin/sh
read -r first_line
printf '%s\n' '{{"type":"system","subtype":"init","session_id":"rules-1"}}'
printf '%s\n' '{{"type":"control_request","request_id":"{tag}","request":{{"subtype":"can_use_tool","tool_name":"Bash","input":{{"command":"{command}"}},"tool_use_id":"tu_{tag}","decision_reason":"needs permission"}}}}'
read -r response
printf '%s\n' "$response" > "$(dirname "$0")/control-response.txt"
printf '%s\n' '{{"type":"assistant","message":{{"id":"m1","content":[{{"type":"tool_use","id":"tu_{tag}","name":"Bash","input":{{"command":"{command}"}}}}]}}}}'
printf '%s\n' '{{"type":"user","message":{{"content":[{{"type":"tool_result","tool_use_id":"tu_{tag}","content":"done"}}]}}}}'
printf '%s\n' '{{"type":"result","subtype":"success","is_error":false,"num_turns":1}}'
"#
        );
        write_fake_claude(&script)
    };

    let broker = Arc::new(PermissionBroker::new());
    let run = |broker: Arc<PermissionBroker>,
               path: std::path::PathBuf,
               answer: Option<&'static str>| {
        async move {
            let adapter = ClaudeAdapter::from_spec(&format!("claude:{}", path.display()));
            let runner =
                TurnRunner::new("sess-rules", Arc::new(adapter)).with_permissions(broker.clone());
            let events = Arc::new(Mutex::new(Vec::<BerryEvent>::new()));
            let sink = events.clone();
            let emit_broker = broker.clone();
            let outcome = runner
                .run_prompt(
                    "turn_1".to_string(),
                    "hi".to_string(),
                    None,
                    CancellationToken::new(),
                    move |ev| {
                        if let BerryEventPayload::PermissionRequested { request } = &ev.payload {
                            let broker = emit_broker.clone();
                            let session = ev.session_id.clone();
                            let request_id = request.request_id.clone();
                            let answer = answer.map(str::to_string);
                            tokio::spawn(async move {
                                let _ = broker.resolve(&session, &request_id, answer, None).await;
                            });
                        }
                        sink.lock().unwrap().push(ev);
                    },
                )
                .await;
            assert_eq!(outcome.outcome, "completed");
            let events = events.lock().unwrap().clone();
            let requested = events
                .iter()
                .filter(|e| e.payload.type_name() == "permission.requested")
                .count();
            let resolved = events.iter().find_map(|e| match &e.payload {
                BerryEventPayload::PermissionResolved {
                    option_id,
                    resolved_by,
                    ..
                } => Some((option_id.clone(), resolved_by.clone())),
                _ => None,
            });
            let response: serde_json::Value = serde_json::from_str(
                std::fs::read_to_string(path.parent().unwrap().join("control-response.txt"))
                    .unwrap()
                    .trim(),
            )
            .unwrap();
            (
                requested,
                resolved,
                response["response"]["response"]["behavior"].clone(),
            )
        }
    };

    // The first time it is asked, and the person says always.
    let path = turn("t1", "git commit -m a");
    let (requested, resolved, behavior) =
        run(broker.clone(), path.clone(), Some("allow_always")).await;
    assert_eq!(
        (requested, resolved, behavior.clone()),
        (
            1,
            Some((Some("allow_always".into()), Some("client".into()))),
            serde_json::json!("allow")
        )
    );
    let _ = std::fs::remove_dir_all(path.parent().unwrap());

    // The same exact request in a later turn, another process: not asked,
    // answered by the rule.
    let path = turn("t2", "git commit -m a");
    let (requested, resolved, behavior) = run(broker.clone(), path.clone(), None).await;
    assert_eq!(requested, 0, "the same request is not asked again");
    assert_eq!(
        resolved,
        Some((Some("allow_once".into()), Some("rule".into())))
    );
    assert_eq!(behavior, serde_json::json!("allow"));
    let _ = std::fs::remove_dir_all(path.parent().unwrap());

    // Different arguments are not what was approved: asked.
    let path = turn("t2b", "git commit -m b");
    let (requested, _, _) = run(broker.clone(), path.clone(), Some("reject_once")).await;
    assert_eq!(requested, 1, "different argv is not covered by the rule");
    let _ = std::fs::remove_dir_all(path.parent().unwrap());

    // Another subcommand is not what was allowed: asked.
    let path = turn("t3", "git push");
    let (requested, _, _) = run(broker.clone(), path.clone(), Some("reject_once")).await;
    assert_eq!(requested, 1);
    let _ = std::fs::remove_dir_all(path.parent().unwrap());

    // The valve: a credential is asked every time, whatever was allowed before.
    let path = turn("t4", "git commit -m a && cat ~/.ssh/id_rsa");
    let (requested, _, _) = run(broker.clone(), path.clone(), Some("reject_once")).await;
    assert_eq!(requested, 1);
    let _ = std::fs::remove_dir_all(path.parent().unwrap());
    let path = turn("t5", "cat ~/.ssh/id_rsa");
    let (requested, _, _) = run(broker.clone(), path.clone(), Some("allow_always")).await;
    assert_eq!(
        requested, 1,
        "a guarded request is asked even after an always"
    );
    let _ = std::fs::remove_dir_all(path.parent().unwrap());
    let path = turn("t6", "cat ~/.ssh/id_rsa");
    let (requested, _, _) = run(broker.clone(), path.clone(), Some("reject_once")).await;
    assert_eq!(requested, 1, "and the always left nothing behind for it");
    let _ = std::fs::remove_dir_all(path.parent().unwrap());
}

#[test]
fn ask_user_question_updated_input_rekeys_picks_by_question_text() {
    use berry_runner::claude::claude_question_updated_input;
    use serde_json::json;

    let input = json!({
        "questions": [
            {"question": "Which color?", "header": "Color", "options": [{"label": "Red"}, {"label": "Blue"}], "multiSelect": false},
            {"question": "Pick letters?", "header": "Letters", "options": [{"label": "A"}, {"label": "B"}], "multiSelect": true}
        ]
    });
    // The web card answers by index with the labels it showed; a multi-select
    // joins with a comma, and the CLI looks the answer up by question text.
    let updated = claude_question_updated_input(&input, &json!({"0": ["Red"], "1": ["A", "B"]}));
    assert_eq!(updated["answers"]["Which color?"], json!("Red"));
    assert_eq!(updated["answers"]["Pick letters?"], json!("A,B"));
    assert_eq!(
        updated["questions"], input["questions"],
        "the questions ride back verbatim"
    );

    // The codex pathway nests `{answers: [...]}`; same picks, same shape out.
    let nested = claude_question_updated_input(&input, &json!({"0": {"answers": ["Blue"]}}));
    assert_eq!(nested["answers"]["Which color?"], json!("Blue"));
    assert!(
        nested["answers"].get("Pick letters?").is_none(),
        "unanswered stays absent"
    );

    // No picks at all: an empty answers map, never the index-keyed array the
    // CLI cannot read (that shape locks the turn on an empty result).
    let empty = claude_question_updated_input(&input, &json!({}));
    assert_eq!(empty["answers"], json!({}));
    let skipped = claude_question_updated_input(&input, &json!({"0": [], "1": ["A"]}));
    assert_eq!(skipped["answers"], json!({"Pick letters?": "A"}));
}

#[test]
fn ask_user_question_record_carries_the_questions() {
    use berry_runner::claude::{
        build_claude_question_record, is_ask_user_question, parse_claude_tool_permission,
    };
    use serde_json::json;

    assert!(is_ask_user_question("AskUserQuestion"));
    assert!(!is_ask_user_question("Bash"));
    assert!(
        !is_ask_user_question("ask_user_question"),
        "the DSH MCP tool is not Claude's built-in"
    );

    let frame = json!({
        "type": "control_request",
        "request_id": "req-q1",
        "request": {
            "subtype": "can_use_tool",
            "tool_name": "AskUserQuestion",
            "tool_use_id": "tu_q1",
            "input": {"questions": [{"question": "Ship it?", "header": "Ship", "options": [{"label": "Yes"}, {"label": "No"}], "multiSelect": false}]}
        }
    });
    let parsed = parse_claude_tool_permission(&frame).expect("parses");
    let record = build_claude_question_record("q-req-q1", "s1", "t1", &parsed);
    assert_eq!(record.request_id, "q-req-q1");
    assert_eq!(record.tool_call_id.as_deref(), Some("tu_q1"));
    assert_eq!(record.prompt.as_deref(), Some("Ship it?"));
    assert_eq!(
        record.fields.unwrap()["questions"][0]["question"],
        json!("Ship it?")
    );
}

#[tokio::test]
async fn claude_ask_user_question_roundtrips_via_question_broker() {
    use berry_runner::QuestionBroker;
    use serde_json::json;

    // The fake CLI asks AskUserQuestion over the control channel and reads
    // the answer (updatedInput.answers) from stdin.
    let script = r#"#!/bin/sh
read -r first_line
printf '%s\n' '{"type":"system","subtype":"init","session_id":"ctrl-q1"}'
printf '%s\n' '{"type":"control_request","request_id":"rq1","request":{"subtype":"can_use_tool","tool_name":"AskUserQuestion","tool_use_id":"tuq_1","input":{"questions":[{"question":"Which color?","header":"Color","options":[{"label":"Red"},{"label":"Blue"}],"multiSelect":false},{"question":"Pick letters?","header":"Letters","options":[{"label":"A"},{"label":"B"}],"multiSelect":true}]}}}'
read -r response
printf '%s\n' "$response" > "$(dirname "$0")/control-response.txt"
printf '%s\n' '{"type":"assistant","message":{"id":"m1","content":[{"type":"tool_use","id":"tuq_1","name":"AskUserQuestion","input":{"questions":[{"question":"Which color?"}]}}]}}'
printf '%s\n' '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tuq_1","content":"User has answered your questions: Which color?=Red, Pick letters?=A,B"}]}}'
printf '%s\n' '{"type":"result","subtype":"success","is_error":false,"num_turns":1}'
"#;
    let path = write_fake_claude(script);
    let dir = path.parent().unwrap().to_path_buf();
    let adapter = ClaudeAdapter::from_spec(&format!("claude:{}", path.display()));
    let broker = Arc::new(QuestionBroker::new());
    let runner =
        TurnRunner::new("sess-claude-question", Arc::new(adapter)).with_questions(broker.clone());
    let events = Arc::new(Mutex::new(Vec::<BerryEvent>::new()));
    let sink = events.clone();
    let answer_broker = broker.clone();
    let outcome = runner
        .run_prompt(
            "turn_1".to_string(),
            "hi".to_string(),
            None,
            CancellationToken::new(),
            move |ev| {
                if let BerryEventPayload::QuestionRequested { question } = &ev.payload {
                    let broker = answer_broker.clone();
                    let session = ev.session_id.clone();
                    let request_id = question.request_id.clone();
                    tokio::spawn(async move {
                        let _ = broker
                            .resolve(
                                &session,
                                &request_id,
                                Some(json!({"0": ["Red"], "1": ["A", "B"]})),
                            )
                            .await;
                    });
                }
                sink.lock().unwrap().push(ev);
            },
        )
        .await;
    assert_eq!(outcome.outcome, "completed");
    let events = events.lock().unwrap().clone();
    let names = types(&events);
    assert!(names.contains(&"question.requested"), "{names:?}");
    assert!(names.contains(&"question.resolved"), "{names:?}");
    assert!(
        !names.contains(&"permission.requested"),
        "a question is not an approval: {names:?}"
    );
    let requested = events
        .iter()
        .find_map(|e| match &e.payload {
            BerryEventPayload::QuestionRequested { question } => Some(question.clone()),
            _ => None,
        })
        .unwrap();
    assert_eq!(requested.request_id, "q-rq1");
    assert_eq!(requested.tool_call_id.as_deref(), Some("tuq_1"));

    let response: serde_json::Value = serde_json::from_str(
        std::fs::read_to_string(dir.join("control-response.txt"))
            .unwrap()
            .trim(),
    )
    .unwrap();
    let result = &response["response"]["response"];
    assert_eq!(result["behavior"], json!("allow"));
    assert_eq!(
        result["updatedInput"]["answers"]["Which color?"],
        json!("Red")
    );
    assert_eq!(
        result["updatedInput"]["answers"]["Pick letters?"],
        json!("A,B")
    );
    let _ = std::fs::remove_dir_all(dir);
}
