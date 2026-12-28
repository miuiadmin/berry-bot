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
            "tool.completed",
            "usage.updated",
            "message.settled",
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
        assert_eq!(ev.source.backend.as_deref(), Some("claude"));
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
    match &events[4].payload {
        BerryEventPayload::ToolCompleted { tool } => {
            assert_eq!(tool.call_id, "tu_1");
            assert_eq!(tool.output, Some(serde_json::json!("body")));
        }
        other => panic!("expected tool.completed, got {other:?}"),
    }
    match &events[5].payload {
        BerryEventPayload::UsageUpdated { usage } => {
            assert_eq!(usage.input_tokens, 7);
            assert_eq!(usage.output_tokens, 3);
            assert_eq!(usage.total_tokens, Some(10));
            assert_eq!(usage.context_tokens, Some(7));
        }
        other => panic!("expected usage.updated, got {other:?}"),
    }
    match &events[6].payload {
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
    match &events[7].payload {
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
    let stated: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(dir.join("settings.json")).expect("copied by the fake claude"),
    )
    .expect("json");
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
