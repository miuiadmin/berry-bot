//! Declarative ACP flavor registry tests (M3 B8c).
//!
//! No real agent binary is required: parsing/env tests are pure, and the
//! integration turn uses `berry-test-mock-agent` as a `<flavor>:<cmd>`
//! override.

use std::collections::HashSet;
use std::path::Path;
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{Arc, Mutex};

use berry_protocol::{BerryEvent, BerryEventPayload};
use berry_runner::acp::AcpAdapter;
use berry_runner::config::PermissionMode;
use berry_runner::flavors::{
    BASE_AGENTS, ZCODE_DEFAULT_BIN, apply_flavor_env, find_flavor, flavor_specs, match_flavor_spec,
    resolve_flavor_command, resolved_flavor_env, supported_agents,
};
use berry_runner::{
    AgentAdapter, TurnRunner, adapters_from_spec, adapters_from_spec_with_permissions,
};
use tokio_util::sync::CancellationToken;

const EXPECTED_KEYS: &[&str] = &[
    "agy", "copilot", "cursor", "dsh", "grok", "hermes", "kimi", "opencode", "zcode",
];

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

#[test]
fn flavor_table_is_well_formed() {
    let flavors = flavor_specs();
    assert!(!flavors.is_empty(), "flavor table must not be empty");

    let mut keys = HashSet::new();
    for flavor in flavors {
        assert!(
            keys.insert(flavor.key),
            "duplicate flavor key: {}",
            flavor.key
        );
        assert!(!flavor.key.is_empty());
        assert!(!flavor.label.is_empty(), "{}: empty label", flavor.key);
        assert!(!flavor.notes.is_empty(), "{}: empty notes", flavor.key);
        assert!(
            !flavor.default_command.is_empty(),
            "{}: empty default_command",
            flavor.key
        );
        assert!(
            flavor.default_command.iter().all(|part| !part.is_empty()),
            "{}: empty part in default_command",
            flavor.key
        );
        for (name, value) in flavor.env {
            assert!(!name.is_empty(), "{}: empty env name", flavor.key);
            assert!(
                !value.is_empty(),
                "{}: empty env value for {name}",
                flavor.key
            );
        }
        for name in flavor.env_remove {
            assert!(!name.is_empty(), "{}: empty env_remove", flavor.key);
        }
    }

    for expected in EXPECTED_KEYS {
        assert!(
            find_flavor(expected).is_some(),
            "expected flavor `{expected}` in table"
        );
    }
    assert!(find_flavor("not-a-flavor").is_none());
    assert!(find_flavor("").is_none());
}

#[test]
fn resolve_flavor_command_and_specs() {
    for flavor in flavor_specs() {
        let expected: Vec<String> = flavor
            .default_command
            .iter()
            .map(|s| s.to_string())
            .collect();
        assert_eq!(resolve_flavor_command(flavor.key), Some(expected.clone()));

        // Bare `<flavor>` resolves through adapters_from_spec with the key as
        // the adapter name, and the assembled argv equals the table entry.
        let adapter = adapters_from_spec(flavor.key).expect("flavor spec resolves");
        assert_eq!(adapter.name(), flavor.key);
        let (matched, argv) = match_flavor_spec(flavor.key)
            .expect("flavor spec recognized")
            .expect("flavor spec ok");
        assert_eq!(matched.key, flavor.key);
        assert_eq!(argv, expected);

        // Explicit permission mode is honored for flavors too (default defer,
        // `auto` passes through the same constructor path).
        let adapter =
            adapters_from_spec_with_permissions(flavor.key, PermissionMode::Auto).unwrap();
        assert_eq!(adapter.name(), flavor.key);

        // `<flavor> [extra args...]` appends to the default argv.
        let (_, argv) = match_flavor_spec(&format!("{} --extra value", flavor.key))
            .expect("flavor with extra args recognized")
            .expect("flavor with extra args ok");
        let mut appended = expected.clone();
        appended.push("--extra".into());
        appended.push("value".into());
        assert_eq!(argv, appended);

        // `<flavor>:` with no command is an error.
        assert!(
            adapters_from_spec(&format!("{}:", flavor.key)).is_err(),
            "{flavor}: must not parse",
            flavor = flavor.key
        );
        assert!(
            match_flavor_spec(&format!("{}:   ", flavor.key))
                .unwrap()
                .is_err()
        );
    }
    assert_eq!(resolve_flavor_command("nope"), None);
    assert!(match_flavor_spec("acp:foo").is_none());
    assert!(match_flavor_spec("claude").is_none());
    assert!(match_flavor_spec("unknown thing").is_none());
}

#[test]
fn flavor_override_replaces_argv_and_keeps_flavor_name() {
    let mock = mock_agent_path();
    for flavor in flavor_specs() {
        let spec = format!("{}:{mock}", flavor.key);
        let adapter = adapters_from_spec(&spec).expect("override spec resolves");
        assert_eq!(adapter.name(), flavor.key);

        let (matched, argv) = match_flavor_spec(&spec)
            .expect("override spec recognized")
            .expect("override spec ok");
        assert_eq!(matched.key, flavor.key);
        // The override replaces the entire default argv (including default
        // args); only the flavor identity/env is kept.
        assert_eq!(argv, vec![mock.clone()]);

        let with_args = format!("{}:{mock} --delay-ms 0", flavor.key);
        let (_, argv) = match_flavor_spec(&with_args).unwrap().unwrap();
        assert_eq!(argv, vec![mock.clone(), "--delay-ms".into(), "0".into()]);

        // AcpAdapter::command() reflects the parsed argv.
        let parsed = match_flavor_spec(&with_args).unwrap().unwrap();
        let adapter = AcpAdapter::with_permission_mode(parsed.1, PermissionMode::Defer)
            .with_flavor(find_flavor(flavor.key).unwrap().key);
        assert_eq!(
            adapter.command(),
            &[mock.clone(), "--delay-ms".into(), "0".into()]
        );
        assert_eq!(adapter.flavor(), Some(flavor.key));
    }
}

#[test]
fn flavor_env_defaults_and_parent_precedence() {
    // agy pins GEMINI_FORCE_FILE_STORAGE and strips SSH markers.
    let agy = find_flavor("agy").unwrap();
    assert_eq!(
        resolved_flavor_env("agy", |_| false),
        vec![("GEMINI_FORCE_FILE_STORAGE".to_string(), "true".to_string())]
    );
    assert_eq!(agy.env_remove, &["SSH_CLIENT", "SSH_CONNECTION", "SSH_TTY"]);
    // A parent value wins, mirroring the legacy TS overlays.
    assert!(resolved_flavor_env("agy", |name| name == "GEMINI_FORCE_FILE_STORAGE").is_empty());

    // zcode defaults ZCODE_BIN to the ZCode.app GLM runtime when unset.
    assert_eq!(
        resolved_flavor_env("zcode", |_| false),
        vec![("ZCODE_BIN".to_string(), ZCODE_DEFAULT_BIN.to_string())]
    );
    assert!(resolved_flavor_env("zcode", |name| name == "ZCODE_BIN").is_empty());

    // Flavors without static env contribute nothing.
    assert!(resolved_flavor_env("dsh", |_| false).is_empty());
    assert!(resolved_flavor_env("cursor", |_| false).is_empty());
    assert!(resolved_flavor_env("unknown", |_| false).is_empty());
}

#[tokio::test]
async fn apply_flavor_env_sets_defaults_and_strips_ssh_markers() {
    let mut cmd = tokio::process::Command::new("env");
    apply_flavor_env("agy", &mut cmd);
    apply_flavor_env("zcode", &mut cmd);
    let output = cmd.output().await.expect("spawn env");
    assert!(output.status.success(), "env exited non-zero");
    let stdout = String::from_utf8_lossy(&output.stdout);
    let lines: Vec<&str> = stdout.lines().collect();

    for key in ["SSH_CLIENT", "SSH_CONNECTION", "SSH_TTY"] {
        assert!(
            !lines.iter().any(|l| l.starts_with(&format!("{key}="))),
            "{key} should be removed from the child env"
        );
    }
    if std::env::var_os("GEMINI_FORCE_FILE_STORAGE").is_none() {
        assert!(
            lines.contains(&"GEMINI_FORCE_FILE_STORAGE=true"),
            "agy default env missing: {stdout}"
        );
    }
    if std::env::var_os("ZCODE_BIN").is_none() {
        assert!(
            lines.contains(&format!("ZCODE_BIN={ZCODE_DEFAULT_BIN}").as_str()),
            "zcode default env missing: {stdout}"
        );
    }
}

#[test]
fn supported_agents_include_base_adapters_and_flavors() {
    let agents = supported_agents();
    for base in BASE_AGENTS {
        assert!(agents.contains(base), "missing base agent {base}");
    }
    for flavor in flavor_specs() {
        assert!(
            agents.contains(&flavor.key),
            "missing flavor {}",
            flavor.key
        );
    }
    // No duplicates.
    let unique: HashSet<_> = agents.iter().copied().collect();
    assert_eq!(unique.len(), agents.len(), "duplicate advertised agents");
}

#[tokio::test]
async fn every_flavor_override_runs_generic_acp_turn() {
    let mock = mock_agent_path();
    let expected_types = [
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
    ];
    let turn_counter = AtomicU8::new(0);

    for flavor in flavor_specs() {
        let spec = format!("{}:{mock}", flavor.key);
        let adapter: Arc<dyn AgentAdapter> = adapters_from_spec(&spec)
            .expect("override spec resolves")
            .into();
        assert_eq!(adapter.name(), flavor.key);

        let session_id = format!("sess-flavor-{}", flavor.key);
        let runner = TurnRunner::new(session_id.clone(), adapter);
        let events = Arc::new(Mutex::new(Vec::<BerryEvent>::new()));
        let sink = events.clone();
        let turn_id = format!(
            "turn_flavor_{}",
            turn_counter.fetch_add(1, Ordering::SeqCst)
        );
        let outcome = runner
            .run_prompt(
                turn_id.clone(),
                "hi".to_string(),
                None,
                CancellationToken::new(),
                move |ev| sink.lock().unwrap().push(ev),
            )
            .await;

        assert_eq!(outcome.outcome, "completed", "{}", flavor.key);
        assert_eq!(outcome.stop_reason.as_deref(), Some("end_turn"));
        assert_eq!(outcome.error, None);

        let events = events.lock().unwrap().clone();
        let types: Vec<&str> = events.iter().map(|e| e.payload.type_name()).collect();
        assert_eq!(
            types, expected_types,
            "{}: unexpected event sequence",
            flavor.key
        );
        for ev in &events {
            assert_eq!(
                ev.source.agent.as_deref(),
                Some(flavor.key),
                "{}: source.agent should be the flavor key",
                flavor.key
            );
            let expected_backend = format!("{}-acp", flavor.key);
            assert_eq!(
                ev.source.backend.as_deref(),
                Some(expected_backend.as_str()),
                "{}: source.backend should name the ACP flavor backend",
                flavor.key
            );
            assert_eq!(ev.session_id, session_id);
            assert_eq!(ev.turn_id.as_deref(), Some(turn_id.as_str()));
        }
        let settled = events.iter().find_map(|e| match &e.payload {
            BerryEventPayload::MessageSettled { final_text, .. } => Some(final_text.clone()),
            _ => None,
        });
        assert_eq!(settled.as_deref(), Some("Hello world"), "{}", flavor.key);
        let tool = events.iter().find_map(|e| match &e.payload {
            BerryEventPayload::ToolCompleted { tool } => Some(tool.clone()),
            _ => None,
        });
        let tool = tool.expect("tool.completed present");
        assert_eq!(tool.call_id, "tool-1");
        assert_eq!(tool.kind, berry_protocol::ToolKind::Read);
    }
}
