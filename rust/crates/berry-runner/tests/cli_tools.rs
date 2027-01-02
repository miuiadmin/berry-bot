//! H-13 usage CLI and H-18 CLI tool commands (doctor/auth/version/import).

mod support;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::Value;

fn temp_dir(tag: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let dir = std::env::temp_dir().join(format!(
        "berry-runner-cli-{tag}-{}-{nanos}",
        std::process::id()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn fake_executable(dir: &Path, name: &str) -> PathBuf {
    let path = dir.join(name);
    std::fs::write(&path, "#!/bin/sh\nexit 0\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    path
}

/// The runner's binary with none of this process's `BERRY_*` behind it (see
/// `tests/support`): a doctor run on what a test inherits would probe the
/// live runner's hub and write a probe file into its spool.
async fn run(args: &[&str]) -> (i32, String, String) {
    let output = support::runner_command()
        .args(args)
        .output()
        .await
        .expect("spawn berry-runner");
    (
        output.status.code().unwrap_or(-1),
        String::from_utf8_lossy(&output.stdout).to_string(),
        String::from_utf8_lossy(&output.stderr).to_string(),
    )
}

#[tokio::test]
async fn usage_cli_aggregates_fixture_roots_json_and_table() {
    let dir = temp_dir("usage");
    let claude_root = dir.join("claude");
    let codex_root = dir.join("codex");
    std::fs::create_dir_all(claude_root.join("proj-x")).unwrap();
    std::fs::create_dir_all(codex_root.join("2026")).unwrap();
    let claude_line = serde_json::json!({
        "type": "assistant",
        "timestamp": "2026-12-26T10:00:00Z",
        "requestId": "req-1",
        "message": {
            "id": "msg-1",
            "model": "claude-sonnet",
            "usage": {"input_tokens": 10, "output_tokens": 5, "cache_read_input_tokens": 100, "cache_creation_input_tokens": 20}
        }
    });
    std::fs::write(
        claude_root.join("proj-x/s1.jsonl"),
        format!(
            "{{corrupt\n{}\n",
            serde_json::to_string(&claude_line).unwrap()
        ),
    )
    .unwrap();
    let codex_lines = [
        serde_json::json!({"timestamp":"2026-12-26T10:00:00Z","type":"turn_context","payload":{"model":"gpt-5-codex"}}),
        serde_json::json!({"timestamp":"2026-12-26T10:00:01Z","type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":7,"cached_input_tokens":2,"output_tokens":3,"reasoning_output_tokens":1}}}}),
    ];
    let codex_body: String = codex_lines
        .iter()
        .map(|v| serde_json::to_string(v).unwrap())
        .collect::<Vec<_>>()
        .join("\n");
    std::fs::write(codex_root.join("2026/rollout.jsonl"), codex_body).unwrap();

    let claude_arg = format!("claude={}", claude_root.display());
    let codex_arg = format!("codex={}", codex_root.display());
    let (code, stdout, stderr) = run(&[
        "usage",
        "--root",
        &claude_arg,
        "--root",
        &codex_arg,
        "--since",
        "2026-01-01",
        "--json",
    ])
    .await;
    assert_eq!(code, 0, "stderr: {stderr}");
    let report: Value = serde_json::from_str(&stdout).expect("usage json");
    assert_eq!(report["totals"]["requests"], 2);
    assert_eq!(report["totals"]["inputTokens"], 17);
    assert_eq!(report["totals"]["outputTokens"], 8);
    assert_eq!(report["totals"]["cacheReadTokens"], 102);
    assert_eq!(report["totals"]["cacheWriteTokens"], 20);
    assert_eq!(report["totals"]["reasoningTokens"], 1);
    assert_eq!(report["totals"]["totalTokens"], 135 + 10);
    assert!(
        report["byModel"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["key"] == "claude-sonnet" && m["totalTokens"] == 135)
    );
    assert!(report.get("by_model").is_none(), "wire keys are camelCase");

    // Table output (no --json).
    let (code, stdout, stderr) = run(&[
        "usage",
        "--root",
        &claude_arg,
        "--root",
        &codex_arg,
        "--since",
        "2026-01-01",
    ])
    .await;
    assert_eq!(code, 0, "stderr: {stderr}");
    assert!(stdout.contains("usage since="), "{stdout}");
    assert!(stdout.contains("by model:"), "{stdout}");
    assert!(stdout.contains("claude-sonnet"), "{stdout}");

    // Agent filter.
    let (code, stdout, _) = run(&[
        "usage",
        "--root",
        &claude_arg,
        "--root",
        &codex_arg,
        "--agent",
        "codex",
        "--json",
    ])
    .await;
    assert_eq!(code, 0);
    let report: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(report["totals"]["requests"], 1);
    assert_eq!(report["totals"]["inputTokens"], 7);

    // Invalid inputs exit non-zero.
    let (code, _, stderr) = run(&["usage", "--root", &claude_arg, "--since", "nonsense"]).await;
    assert_eq!(code, 1, "stderr: {stderr}");
    assert!(stderr.contains("invalid --since"), "{stderr}");
    let (code, _, stderr) = run(&["usage", "--root", &claude_arg, "--agent", "bogus"]).await;
    assert_eq!(code, 1);
    assert!(stderr.contains("unknown --agent"), "{stderr}");

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn auth_cli_login_status_logout_never_prints_token() {
    let dir = temp_dir("auth");
    let state_dir = dir.join("state");
    let state_arg = state_dir.to_string_lossy().to_string();
    let secret = "super-secret-token-xyz";

    let (code, stdout, stderr) = run(&[
        "auth",
        "login",
        "--state-dir",
        &state_arg,
        "--hub",
        "ws://hub.example:9000/ws/v1/runner",
        "--token",
        secret,
    ])
    .await;
    assert_eq!(code, 0, "stderr: {stderr}");
    assert!(!stdout.contains(secret) && !stderr.contains(secret));
    assert!(stdout.contains("saved credentials"), "{stdout}");
    let auth_file = state_dir.join("auth.json");
    assert!(auth_file.exists());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&auth_file).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }

    let (code, stdout, stderr) =
        run(&["auth", "status", "--state-dir", &state_arg, "--json"]).await;
    assert_eq!(code, 0, "stderr: {stderr}");
    assert!(!stdout.contains(secret) && !stderr.contains(secret));
    let status: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(status["hasToken"], true);
    assert_eq!(status["hubUrl"], "ws://hub.example:9000/ws/v1/runner");
    assert_eq!(status["fileExists"], true);
    assert_eq!(status["source"], "auth_file");

    let (code, stdout, stderr) = run(&["auth", "status", "--state-dir", &state_arg]).await;
    assert_eq!(code, 0, "stderr: {stderr}");
    assert!(!stdout.contains(secret));
    assert!(
        stdout.contains("ws://hub.example:9000/ws/v1/runner"),
        "{stdout}"
    );

    let (code, stdout, _) = run(&["auth", "logout", "--state-dir", &state_arg]).await;
    assert_eq!(code, 0);
    assert!(stdout.contains("removed stored credentials"), "{stdout}");
    assert!(!auth_file.exists());
    let (code, stdout, _) = run(&["auth", "logout", "--state-dir", &state_arg]).await;
    assert_eq!(code, 0);
    assert!(stdout.contains("no stored credentials"), "{stdout}");
    let (code, stdout, _) = run(&["auth", "status", "--state-dir", &state_arg, "--json"]).await;
    assert_eq!(code, 0);
    let status: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(status["hasToken"], false);
    assert_eq!(status["source"], "none");

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn version_cli_human_and_json() {
    let (code, stdout, _) = run(&["version"]).await;
    assert_eq!(code, 0);
    assert!(stdout.starts_with("berry-bot runtime "), "{stdout}");
    assert!(stdout.contains(env!("CARGO_PKG_VERSION")));
    let (code, stdout, _) = run(&["version", "--json"]).await;
    assert_eq!(code, 0);
    let v: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(v["name"], "berry-bot-runtime");
    assert_eq!(v["version"], env!("CARGO_PKG_VERSION"));
    // clap --version still works.
    let (code, stdout, _) = run(&["--version"]).await;
    assert_eq!(code, 0);
    assert!(stdout.contains(env!("CARGO_PKG_VERSION")), "{stdout}");
    // help lists all subcommands.
    let (code, stdout, _) = run(&["--help"]).await;
    assert_eq!(code, 0);
    for sub in ["run", "doctor", "auth", "version", "usage", "import"] {
        assert!(stdout.contains(sub), "help missing {sub}: {stdout}");
    }
}

#[tokio::test]
async fn doctor_cli_reports_ok_and_failure_without_token() {
    let dir = temp_dir("doctor");
    let fake = fake_executable(&dir, "fake-agent");
    let state_dir = dir.join("state");
    let state_arg = state_dir.to_string_lossy().to_string();
    let agent = format!("acp:{}", fake.display());
    let secret = "doctor-secret-token";

    // Reachable fake hub: TCP accept once for the probe.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let accept = tokio::spawn(async move {
        if let Ok((stream, _)) = listener.accept().await {
            drop(stream);
        }
    });
    let hub = format!("ws://{addr}/ws/v1/runner");
    let (code, stdout, stderr) = run(&[
        "doctor",
        "--json",
        "--hub",
        &hub,
        "--token",
        secret,
        "--state-dir",
        &state_arg,
        "--agent",
        &agent,
        "--timeout-ms",
        "1000",
    ])
    .await;
    assert_eq!(code, 0, "stdout: {stdout}\nstderr: {stderr}");
    assert!(!stdout.contains(secret) && !stderr.contains(secret));
    let report: Value = serde_json::from_str(&stdout).expect("doctor json");
    assert_eq!(report["ok"], true);
    let checks = report["checks"].as_array().unwrap();
    for name in [
        "hub",
        "token",
        "state_dir",
        "spool",
        "terminal_shell",
        "adapters",
        "agent",
    ] {
        let check = checks
            .iter()
            .find(|c| c["name"] == name)
            .unwrap_or_else(|| panic!("missing check {name}: {checks:?}"));
        assert_eq!(check["status"], "ok", "{name}: {check}");
    }
    let _ = accept.await;

    // Unreachable hub + missing agent -> exit 1, human output.
    let missing_agent = format!("acp:{}", dir.join("nope").display());
    let (code, stdout, stderr) = run(&[
        "doctor",
        "--hub",
        "ws://127.0.0.1:1/ws/v1/runner",
        "--token",
        secret,
        "--state-dir",
        &state_arg,
        "--agent",
        &missing_agent,
        "--timeout-ms",
        "200",
    ])
    .await;
    assert_eq!(code, 1, "stdout: {stdout}\nstderr: {stderr}");
    assert!(!stdout.contains(secret) && !stderr.contains(secret));
    assert!(stdout.contains("[FAIL] hub:"), "{stdout}");
    assert!(stdout.contains("[FAIL] agent:"), "{stdout}");
    assert!(stdout.contains("result: failure"), "{stdout}");

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn import_cli_delegates_to_binary_and_propagates_exit_code() {
    let dir = temp_dir("import");
    let marker = dir.join("args.txt");
    let importer = dir.join("fake-importer.sh");
    std::fs::write(
        &importer,
        format!(
            "#!/bin/sh\nprintf '%s\\n' \"$@\" > '{}'\nexit 7\n",
            marker.display()
        ),
    )
    .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&importer, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let bin_arg = importer.to_string_lossy().to_string();
    let (code, _stdout, _stderr) = run(&[
        "import",
        "--importer-bin",
        &bin_arg,
        "from-claude",
        "--path",
        "/tmp/x",
    ])
    .await;
    assert_eq!(code, 7, "importer exit code propagated");
    let args = std::fs::read_to_string(&marker).unwrap();
    assert_eq!(
        args.lines().collect::<Vec<_>>(),
        vec!["from-claude", "--path", "/tmp/x"]
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn run_config_falls_back_to_auth_file() {
    use berry_runner::RunnerConfig;
    use berry_runner::config::RunArgs;

    // The environment is the test's alone: what this process inherited is
    // not looked at.
    let nothing = support::env_of(&[]);
    let dir = temp_dir("run-auth");
    let state_dir = dir.join("state");
    berry_runner::auth::save_auth(
        &state_dir,
        "ws://auth-hub.example:8787/ws/v1/runner",
        "auth-token",
    )
    .unwrap();
    let config = RunnerConfig::from_args_in(
        RunArgs {
            machine_id: Some("machine-auth".into()),
            state_dir: Some(state_dir.clone()),
            ..Default::default()
        },
        &nothing,
    )
    .expect("auth file supplies hub + token");
    assert_eq!(config.hub_url, "ws://auth-hub.example:8787/ws/v1/runner");
    assert_eq!(config.token, "auth-token");
    assert_eq!(config.machine_id, "machine-auth");
    assert_eq!(config.state_dir.as_deref(), Some(state_dir.as_path()));
    // With a state directory and no other word, the spool is under it.
    assert_eq!(
        config.spool_dir.as_deref(),
        Some(state_dir.join("spool").as_path())
    );

    // Explicit CLI args win over stored auth.
    let config = RunnerConfig::from_args_in(
        RunArgs {
            hub: Some("ws://cli-hub/ws/v1/runner".into()),
            token: Some("cli-token".into()),
            machine_id: Some("m".into()),
            state_dir: Some(state_dir.clone()),
            ..Default::default()
        },
        &nothing,
    )
    .unwrap();
    assert_eq!(config.hub_url, "ws://cli-hub/ws/v1/runner");
    assert_eq!(config.token, "cli-token");

    // The environment over stored auth, and the command line over the
    // environment.
    let env = support::env_of(&[
        ("BERRY_HUB_URL", "ws://env-hub/ws/v1/runner"),
        ("BERRY_RUNNER_TOKEN", "env-token"),
    ]);
    let config = RunnerConfig::from_args_in(
        RunArgs {
            machine_id: Some("m".into()),
            state_dir: Some(state_dir.clone()),
            ..Default::default()
        },
        &env,
    )
    .unwrap();
    assert_eq!(config.hub_url, "ws://env-hub/ws/v1/runner");
    assert_eq!(config.token, "env-token");
    let config = RunnerConfig::from_args_in(
        RunArgs {
            hub: Some("ws://cli-hub/ws/v1/runner".into()),
            token: Some("cli-token".into()),
            machine_id: Some("m".into()),
            state_dir: Some(state_dir.clone()),
            ..Default::default()
        },
        &env,
    )
    .unwrap();
    assert_eq!(config.hub_url, "ws://cli-hub/ws/v1/runner");
    assert_eq!(config.token, "cli-token");

    // Without an auth file and without CLI flags, hub/token resolution fails.
    let empty_state = dir.join("empty-state");
    assert!(berry_runner::auth::load_auth(&empty_state).is_none());
    let result = RunnerConfig::from_args_in(
        RunArgs {
            machine_id: Some("m".into()),
            state_dir: Some(empty_state),
            ..Default::default()
        },
        &nothing,
    );
    assert!(result.is_err(), "no hub and no token anywhere: {result:?}");
    let _ = std::fs::remove_dir_all(&dir);
}
