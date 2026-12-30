use berry_runner::adapters_from_spec;
use berry_runner::config::{Cli, Command, PermissionMode, RunArgs, RunnerConfig};
use clap::Parser;

/// The path `text` names, as a configuration states one.
fn at(text: &str) -> Option<&std::path::Path> {
    Some(std::path::Path::new(text))
}

/// An environment of just the named variables: what a function taking an
/// environment is handed in a test, in place of the process's own.
fn env_of<'a>(names: &'a [(&'a str, &'a str)]) -> impl Fn(&str) -> Option<String> + 'a {
    move |name: &str| {
        names
            .iter()
            .find(|(key, _)| *key == name)
            .map(|(_, value)| value.to_string())
    }
}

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

            let config = RunnerConfig::from_args_in(args, &env_of(&[])).expect("config resolves");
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
            let config = RunnerConfig::from_args_in(args, &env_of(&[])).expect("config resolves");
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
    // On an empty environment, whatever this test process inherited. The
    // test used to skip itself when a runner's variables were around, and so
    // asserted nothing on the machine that runs one.
    let nothing = env_of(&[]);
    let config = RunnerConfig::from_args_in(
        RunArgs {
            hub: Some("ws://h".into()),
            token: Some("t".into()),
            machine_id: Some("m".into()),
            ..Default::default()
        },
        &nothing,
    )
    .unwrap();
    assert_eq!(config.agent_spec, "claude");
    assert_eq!(config.cwd, None);
    assert_eq!(config.heartbeat_ms, berry_runner::DEFAULT_HEARTBEAT_MS);
    assert_eq!(config.permissions, PermissionMode::Defer);
    assert_eq!(config.namespace, None);
    assert!(config.agent_specs.is_empty());
    assert_eq!(
        config.state_dir, None,
        "persistence is off unless asked for"
    );
    assert_eq!(config.spool_dir, None, "and so is the spool");

    // What the environment says, the configuration is — once, here, for
    // every variable the runner reads.
    let env = env_of(&[
        ("BERRY_HUB_URL", "ws://env-hub/ws/v1/runner"),
        ("BERRY_RUNNER_TOKEN", "env-token"),
        ("BERRY_MACHINE_ID", "env-machine"),
        ("BERRY_RUNNER_STATE_DIR", " /env/state "),
        ("BERRY_AGENT_SPEC", "codex"),
        ("BERRY_AGENT_SPEC_PI", "pi:/opt/pi"),
        ("BERRY_AGENT_CWD", "/env/cwd"),
        ("BERRY_RUNNER_HEARTBEAT_MS", "250"),
        ("BERRY_RUNNER_PERMISSIONS", "auto"),
        ("BERRY_RUNNER_NAMESPACE", "env-team"),
        ("BERRY_RUNNER_MODEL", "env-model"),
        ("BERRY_RUNNER_STREAM_HOLD_MS", "0"),
        ("BERRY_RUNNER_MAX_CONCURRENT_TURNS", "3"),
        ("BERRY_RUNNER_STATE_TTL_MS", "60000"),
        ("BERRY_RUNNER_TURN_TIMEOUT_MS", "120000"),
        ("BERRY_RUNNER_TURN_STALL_MS", "9000"),
    ]);
    let config = RunnerConfig::from_args_in(RunArgs::default(), &env).unwrap();
    assert_eq!(config.hub_url, "ws://env-hub/ws/v1/runner");
    assert_eq!(config.token, "env-token");
    assert_eq!(config.machine_id, "env-machine");
    assert_eq!(config.state_dir.as_deref(), at("/env/state"));
    assert_eq!(config.spool_dir.as_deref(), at("/env/state/spool"));
    assert_eq!(config.agent_spec, "codex");
    assert_eq!(
        config.agent_specs,
        vec![("pi".to_string(), "pi:/opt/pi".to_string())]
    );
    assert_eq!(config.cwd.as_deref(), at("/env/cwd"));
    assert_eq!(config.heartbeat_ms, 250);
    assert_eq!(config.permissions, PermissionMode::Auto);
    assert_eq!(config.namespace.as_deref(), Some("env-team"));
    assert_eq!(config.model.as_deref(), Some("env-model"));
    assert_eq!(config.stream_hold_ms, 0);
    assert_eq!(config.max_concurrent_turns, 3);
    assert_eq!(config.state_ttl_ms, 60000);
    assert_eq!(config.turn_timeout_ms, 120000);
    assert_eq!(config.turn_stall_ms, 9000);

    // The command line over the environment, for each of them. The other
    // agents' overrides ride along: naming one agent is not forbidding
    // the rest.
    let config = RunnerConfig::from_args_in(
        RunArgs {
            hub: Some("ws://cli/ws/v1/runner".into()),
            token: Some("cli-token".into()),
            machine_id: Some("cli-machine".into()),
            state_dir: Some("/cli/state".into()),
            spool_dir: Some("/cli/spool".into()),
            agent: Some("acp:/cli/agent".into()),
            cwd: Some("/cli/cwd".into()),
            heartbeat_ms: Some(500),
            permissions: Some(PermissionMode::Defer),
            namespace: Some("cli-team".into()),
            model: Some("cli-model".into()),
            stream_hold_ms: Some(40),
            max_concurrent_turns: Some(0),
            turn_timeout_ms: Some(0),
            turn_stall_ms: Some(0),
        },
        &env,
    )
    .unwrap();
    assert_eq!(config.hub_url, "ws://cli/ws/v1/runner");
    assert_eq!(config.token, "cli-token");
    assert_eq!(config.machine_id, "cli-machine");
    assert_eq!(config.state_dir.as_deref(), at("/cli/state"));
    assert_eq!(config.spool_dir.as_deref(), at("/cli/spool"));
    assert_eq!(config.agent_spec, "acp:/cli/agent");
    assert_eq!(
        config.agent_specs,
        vec![("pi".to_string(), "pi:/opt/pi".to_string())]
    );
    assert_eq!(config.cwd.as_deref(), at("/cli/cwd"));
    assert_eq!(config.heartbeat_ms, 500);
    assert_eq!(config.permissions, PermissionMode::Defer);
    assert_eq!(config.namespace.as_deref(), Some("cli-team"));
    assert_eq!(config.model.as_deref(), Some("cli-model"));
    assert_eq!(config.stream_hold_ms, 40);
    assert_eq!(config.max_concurrent_turns, 0);
    assert_eq!(config.turn_timeout_ms, 0);
    assert_eq!(config.turn_stall_ms, 0);

    // What is not a value is not taken, and the error names the variable.
    let base = [
        ("BERRY_HUB_URL", "ws://env-hub/ws/v1/runner"),
        ("BERRY_RUNNER_TOKEN", "env-token"),
    ];
    for (name, value) in [
        ("BERRY_RUNNER_HEARTBEAT_MS", "soon"),
        ("BERRY_RUNNER_STREAM_HOLD_MS", "-1"),
        ("BERRY_RUNNER_MAX_CONCURRENT_TURNS", "few"),
        ("BERRY_RUNNER_STATE_TTL_MS", "-5"),
        ("BERRY_RUNNER_TURN_TIMEOUT_MS", "later"),
    ] {
        let mut names = base.to_vec();
        names.push((name, value));
        let error =
            RunnerConfig::from_args_in(RunArgs::default(), &env_of(&names)).expect_err(name);
        assert!(error.contains(name), "{name}: {error}");
    }
    let mut names = base.to_vec();
    names.push(("BERRY_RUNNER_PERMISSIONS", "yolo"));
    let error = RunnerConfig::from_args_in(RunArgs::default(), &env_of(&names))
        .expect_err("no such permission mode");
    assert!(error.contains("BERRY_RUNNER_PERMISSIONS"), "{error}");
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

        error_id: None,
        error_kind: None,
        exit_code: None,
        signal: None,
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
