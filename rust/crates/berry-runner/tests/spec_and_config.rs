use berry_runner::adapters_from_spec;
use berry_runner::config::{Cli, Command, PermissionMode, RunnerConfig};
use clap::Parser;

#[test]
fn cli_parses_run_subcommand() {
    let cli = Cli::try_parse_from([
        "berry-runner",
        "run",
        "--hub",
        "ws://127.0.0.1:8787/ws/v1/runner",
        "--token",
        "secret",
        "--machine-id",
        "machine-1",
        "--agent",
        "acp:my-agent --flag",
        "--cwd",
        "/tmp/work",
        "--heartbeat-ms",
        "250",
        "--permissions",
        "auto",
        "--namespace",
        "team-a",
    ])
    .expect("cli parses");
    match cli.command {
        Command::Run(args) => {
            assert_eq!(
                args.hub.as_deref(),
                Some("ws://127.0.0.1:8787/ws/v1/runner")
            );
            assert_eq!(args.token.as_deref(), Some("secret"));
            assert_eq!(args.machine_id.as_deref(), Some("machine-1"));
            assert_eq!(args.agent.as_deref(), Some("acp:my-agent --flag"));
            assert_eq!(args.cwd.as_deref(), Some(std::path::Path::new("/tmp/work")));
            assert_eq!(args.heartbeat_ms, Some(250));
            assert_eq!(args.permissions, Some(PermissionMode::Auto));
            assert_eq!(args.namespace.as_deref(), Some("team-a"));

            let config = RunnerConfig::from_args(args).expect("config resolves");
            assert_eq!(config.hub_url, "ws://127.0.0.1:8787/ws/v1/runner");
            assert_eq!(config.token, "secret");
            assert_eq!(config.machine_id, "machine-1");
            assert_eq!(config.agent_spec, "acp:my-agent --flag");
            assert_eq!(
                config.cwd.as_deref(),
                Some(std::path::Path::new("/tmp/work"))
            );
            assert_eq!(config.heartbeat_ms, 250);
            assert_eq!(config.permissions, PermissionMode::Auto);
            assert_eq!(config.namespace.as_deref(), Some("team-a"));
        }
        other => panic!("expected run command, got {other:?}"),
    }
}

#[test]
fn cli_parses_defer_permissions_flag() {
    let cli = Cli::try_parse_from([
        "berry-runner",
        "run",
        "--hub",
        "ws://h",
        "--token",
        "t",
        "--machine-id",
        "m",
        "--permissions",
        "defer",
    ])
    .expect("cli parses defer");
    match cli.command {
        Command::Run(args) => {
            assert_eq!(args.permissions, Some(PermissionMode::Defer));
            let config = RunnerConfig::from_args(args).expect("config resolves");
            assert_eq!(config.permissions, PermissionMode::Defer);
        }
        other => panic!("expected run command, got {other:?}"),
    }
}

#[test]
fn cli_rejects_unknown_permissions_value() {
    assert!(
        Cli::try_parse_from([
            "berry-runner",
            "run",
            "--hub",
            "ws://h",
            "--token",
            "t",
            "--machine-id",
            "m",
            "--permissions",
            "bogus",
        ])
        .is_err()
    );
}

#[test]
fn cli_allows_missing_optional_flags() {
    let cli = Cli::try_parse_from([
        "berry-runner",
        "run",
        "--hub",
        "ws://h",
        "--token",
        "t",
        "--machine-id",
        "m",
    ])
    .expect("cli parses with required flags only");
    match cli.command {
        Command::Run(args) => {
            assert_eq!(args.agent, None);
            assert_eq!(args.cwd, None);
            assert_eq!(args.heartbeat_ms, None);
            assert_eq!(args.permissions, None);
            assert_eq!(args.namespace, None);
        }
        other => panic!("expected run command, got {other:?}"),
    }
}

#[test]
fn config_agent_defaults_to_claude_and_heartbeat_to_15000() {
    // Only run the default checks when the ambient env does not override them.
    if std::env::var_os("BERRY_AGENT_SPEC").is_none()
        && std::env::var_os("BERRY_AGENT_CWD").is_none()
        && std::env::var_os("BERRY_RUNNER_HEARTBEAT_MS").is_none()
        && std::env::var_os("BERRY_RUNNER_PERMISSIONS").is_none()
        && std::env::var_os("BERRY_RUNNER_NAMESPACE").is_none()
    {
        let cli = Cli::try_parse_from([
            "berry-runner",
            "run",
            "--hub",
            "ws://h",
            "--token",
            "t",
            "--machine-id",
            "m",
        ])
        .unwrap();
        let Command::Run(args) = cli.command else {
            panic!("expected run command");
        };
        let config = RunnerConfig::from_args(args).unwrap();
        assert_eq!(config.agent_spec, "claude");
        assert_eq!(config.cwd, None);
        assert_eq!(config.heartbeat_ms, berry_runner::DEFAULT_HEARTBEAT_MS);
        assert_eq!(config.permissions, PermissionMode::Defer);
        assert_eq!(config.namespace, None);
    }
}

#[test]
fn adapters_from_spec_default_mode_is_defer_and_explicit_mode_is_honored() {
    use berry_runner::adapters_from_spec_with_permissions;
    assert_eq!(adapters_from_spec("acp:agent").unwrap().name(), "acp");
    assert_eq!(
        adapters_from_spec_with_permissions("acp:agent", PermissionMode::Auto)
            .unwrap()
            .name(),
        "acp"
    );
    assert_eq!(
        adapters_from_spec_with_permissions("mock:/bin/true", PermissionMode::Defer)
            .unwrap()
            .name(),
        "acp"
    );
    assert_eq!(
        adapters_from_spec_with_permissions("claude", PermissionMode::Auto)
            .unwrap()
            .name(),
        "claude"
    );
    assert_eq!(
        adapters_from_spec_with_permissions("codex", PermissionMode::Defer)
            .unwrap()
            .name(),
        "codex"
    );
    assert_eq!(
        adapters_from_spec_with_permissions("pi", PermissionMode::Defer)
            .unwrap()
            .name(),
        "pi"
    );
}

#[test]
fn codex_spec_parses_command_and_extra_args() {
    use berry_runner::codex::CodexAdapter;
    assert_eq!(adapters_from_spec("codex").unwrap().name(), "codex");
    assert_eq!(
        adapters_from_spec("codex:my-codex --flag value")
            .unwrap()
            .name(),
        "codex"
    );
    let adapter = CodexAdapter::from_spec("codex:/opt/codex --flag value").unwrap();
    assert_eq!(
        adapter.command(),
        &[
            "/opt/codex".to_string(),
            "app-server".to_string(),
            "--flag".to_string(),
            "value".to_string()
        ]
    );
    // An explicit `app-server` right after the executable is not duplicated.
    let adapter = CodexAdapter::from_spec("codex:/opt/codex app-server -c a=b").unwrap();
    assert_eq!(
        adapter.command(),
        &[
            "/opt/codex".to_string(),
            "app-server".to_string(),
            "-c".to_string(),
            "a=b".to_string()
        ]
    );
    // Bare `codex` always spawns `<bin> app-server`.
    let adapter = CodexAdapter::from_spec("codex").unwrap();
    assert_eq!(adapter.command().len(), 2);
    assert_eq!(adapter.command()[1], "app-server");
    assert!(CodexAdapter::from_spec("codex:").is_err());
    assert!(adapters_from_spec("codex:").is_err());
}

#[test]
fn pi_spec_parses_command_and_extra_args() {
    use berry_runner::pi::{PiAdapter, resolve_pi_binary};
    assert_eq!(adapters_from_spec("pi").unwrap().name(), "pi");
    assert_eq!(
        adapters_from_spec("pi:my-pi --flag value").unwrap().name(),
        "pi"
    );
    let adapter = PiAdapter::from_spec("pi:/opt/pi --flag value").unwrap();
    assert_eq!(
        adapter.command(),
        &[
            "/opt/pi".to_string(),
            "--mode".to_string(),
            "rpc".to_string(),
            "--flag".to_string(),
            "value".to_string()
        ]
    );
    // `--mode rpc` is appended when missing, and never duplicated.
    let adapter = PiAdapter::from_spec("pi:/opt/pi --session abc").unwrap();
    assert_eq!(
        adapter.command(),
        &[
            "/opt/pi".to_string(),
            "--mode".to_string(),
            "rpc".to_string(),
            "--session".to_string(),
            "abc".to_string()
        ]
    );
    let adapter = PiAdapter::from_spec("pi:/opt/pi --mode rpc --session abc").unwrap();
    assert_eq!(
        adapter.command(),
        &[
            "/opt/pi".to_string(),
            "--mode".to_string(),
            "rpc".to_string(),
            "--session".to_string(),
            "abc".to_string()
        ]
    );
    // Bare `pi` always includes `--mode rpc`.
    let adapter = PiAdapter::from_spec("pi").unwrap();
    assert_eq!(adapter.command().len(), 3);
    assert_eq!(adapter.command()[1], "--mode");
    assert_eq!(adapter.command()[2], "rpc");
    assert!(PiAdapter::from_spec("pi:").is_err());
    assert!(adapters_from_spec("pi:").is_err());

    // Default binary precedence: BERRY_PI_PATH > BERRY_PI_COMMAND > "pi".
    assert_eq!(resolve_pi_binary(None, None), "pi");
    assert_eq!(resolve_pi_binary(None, Some(" ".into())), "pi");
    assert_eq!(resolve_pi_binary(None, Some("pi-agent".into())), "pi-agent");
    assert_eq!(
        resolve_pi_binary(Some("/custom/pi".into()), Some("pi-agent".into())),
        "/custom/pi"
    );
    assert_eq!(
        resolve_pi_binary(Some("  ".into()), Some("pi-agent".into())),
        "pi-agent"
    );
}

#[test]
fn adapters_from_spec_variants() {
    assert_eq!(
        adapters_from_spec("acp:agent --flag value").unwrap().name(),
        "acp"
    );
    assert_eq!(adapters_from_spec("mock:/bin/true").unwrap().name(), "acp");
    assert_eq!(adapters_from_spec("claude").unwrap().name(), "claude");
    assert_eq!(adapters_from_spec("codex").unwrap().name(), "codex");
    assert_eq!(adapters_from_spec("pi").unwrap().name(), "pi");
    assert_eq!(adapters_from_spec("pi:/bin/true").unwrap().name(), "pi");
    assert!(adapters_from_spec("acp:   ").is_err());
    assert!(adapters_from_spec("mock:").is_err());
    assert!(adapters_from_spec("bogus:agent").is_err());
    assert!(adapters_from_spec("").is_err());
}

#[test]
fn flavor_specs_parse_and_keep_existing_specs_intact() {
    use berry_runner::adapters_from_spec_with_permissions;
    // Bare `<flavor>` -> generic ACP adapter named after the flavor.
    for key in [
        "agy", "copilot", "cursor", "dsh", "grok", "hermes", "kimi", "opencode", "zcode",
    ] {
        assert_eq!(adapters_from_spec(key).unwrap().name(), key);
        assert_eq!(
            adapters_from_spec_with_permissions(key, PermissionMode::Auto)
                .unwrap()
                .name(),
            key
        );
        assert!(
            adapters_from_spec(&format!("{key}:")).is_err(),
            "{key}: should be rejected"
        );
    }
    // `<flavor>:<cmd> [args...]` override and `<flavor> [extra args...]`.
    assert_eq!(
        adapters_from_spec("dsh:/opt/dsh --profile acp")
            .unwrap()
            .name(),
        "dsh"
    );
    assert_eq!(adapters_from_spec("grok --model x").unwrap().name(), "grok");
    // Existing specs are unaffected.
    assert_eq!(adapters_from_spec("acp:agent").unwrap().name(), "acp");
    assert_eq!(adapters_from_spec("mock:/bin/true").unwrap().name(), "acp");
    assert_eq!(adapters_from_spec("claude").unwrap().name(), "claude");
    assert_eq!(adapters_from_spec("codex").unwrap().name(), "codex");
    assert_eq!(adapters_from_spec("pi").unwrap().name(), "pi");
    assert!(adapters_from_spec("not-a-flavor").is_err());
}

#[test]
fn default_channel_mapping() {
    use berry_protocol::{BerryEventPayload, StreamRef};
    use berry_runner::default_channel;
    let msg = BerryEventPayload::MessageDelta {
        stream: StreamRef::text("s"),
        offset: 0,
        delta: "d".into(),
        revision: None,
    };
    assert_eq!(default_channel(&msg), berry_protocol::Channel::Transcript);
    let tool = BerryEventPayload::ToolStarted {
        tool: berry_protocol::ToolCallRecord::default(),
    };
    assert_eq!(default_channel(&tool), berry_protocol::Channel::Transcript);
    let turn = BerryEventPayload::TurnEnded {
        outcome: "completed".into(),
        stop_reason: None,
        num_turns: None,
        duration_ms: None,
        error: None,
    };
    assert_eq!(default_channel(&turn), berry_protocol::Channel::State);
    let mode = BerryEventPayload::SessionModeChanged {
        mode: Some("code".into()),
        permission_mode: None,
        interaction_mode: None,
    };
    assert_eq!(default_channel(&mode), berry_protocol::Channel::State);
    let perm = BerryEventPayload::PermissionResolved {
        request_id: "r".into(),
        option_id: None,
        outcome: "selected".into(),
        resolved_by: None,
    };
    assert_eq!(default_channel(&perm), berry_protocol::Channel::Control);
    let goal = BerryEventPayload::GoalCommand {
        action: "pause".into(),
        objective: None,
        executed_locally: None,
    };
    assert_eq!(default_channel(&goal), berry_protocol::Channel::Control);
}
