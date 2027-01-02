//! Berry 2.2 `2.2-W3-01` / B-07: a Claude session the hub gave its tools
//! gets the `berry` CLI system guidance (with the hub's title steer) and the
//! `Bash(berry:*)` allow rule over the turn's `BERRY_TOOL_SOCK` transport.
//! The retired MCP config / token file is gone; an operator's own system
//! prompt is left alone; a session without tools is started as before.

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use berry_protocol::{BerryEvent, SessionTools};
use berry_runner::claude::ClaudeAdapter;
use berry_runner::{AgentAdapter, TurnRunner};
use tokio_util::sync::CancellationToken;

fn write_fake_claude(script_body: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    static NEXT_TMP: AtomicU64 = AtomicU64::new(0);
    let unique = NEXT_TMP.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!(
        "berry-runner-claude-tools-{}-{nanos}-{unique:x}",
        std::process::id()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("fake-claude.sh");
    std::fs::write(&path, script_body).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut perms = std::fs::metadata(&path).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&path, perms).unwrap();
    }
    path
}

fn after<'a>(arg: &str, args: &'a [String]) -> Option<&'a str> {
    args.iter()
        .position(|a| a == arg)
        .and_then(|pos| args.get(pos + 1))
        .map(String::as_str)
}

fn tools(per_turn: bool) -> SessionTools {
    SessionTools {
        tool_token: "t0k3n".to_string(),
        title_per_turn: per_turn,
        title_tool: true,
    }
}

#[tokio::test]
async fn a_session_with_its_tools_is_started_with_cli_guidance_and_no_tool_server_config() {
    // The fake CLI keeps its arguments and environment for assertions.
    let script = r#"#!/bin/sh
d="$(dirname "$0")"
for a in "$@"; do printf '%s\0' "$a"; done > "$d/args.nul"
env > "$d/env.txt"
cat <<'JSON'
{"type":"result","subtype":"success","is_error":false,"num_turns":1,"duration_ms":1}
JSON
"#;
    let path = write_fake_claude(script);
    let dir = path.parent().unwrap();
    // Where this test's launch files go, not the runner's state.
    let launch_dir = dir.join("launch");
    let make_runner = |tools: Option<SessionTools>, operator_args: &str| {
        let adapter: Arc<dyn AgentAdapter> = Arc::new(
            ClaudeAdapter::from_spec(&format!("claude:{} {operator_args}", path.display()))
                .with_launch_settings_dir(&launch_dir),
        );
        let runner = TurnRunner::new("sess-title", adapter);
        runner.apply_prompt_tools(tools);
        runner
    };
    let run = |runner: TurnRunner| async move {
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
    let args = || {
        let raw = std::fs::read(dir.join("args.nul")).expect("args written by the fake claude");
        let mut raw = raw
            .split(|byte| *byte == 0)
            .map(|part| String::from_utf8_lossy(part).to_string())
            .collect::<Vec<String>>();
        if raw.last().is_some_and(String::is_empty) {
            raw.pop();
        }
        raw
    };
    let env_dump = || std::fs::read_to_string(dir.join("env.txt")).expect("env written");

    // Where the runner reaches the hub from — set for the process.
    berry_runner::tool_transport::set_hub_url("wss://hub.example/ws/v1/runner");

    // With the tools, under the hub's per-turn rule.
    run(make_runner(Some(tools(true)), "")).await;
    let stated = args();
    assert!(
        after("--mcp-config", &stated).is_none(),
        "the old MCP config is gone: {stated:?}"
    );
    assert!(
        after("--allowedTools", &stated) == Some("Bash(berry:*)"),
        "the berry CLI may run without a Claude prompt; Hub enforces approvals: {stated:?}"
    );
    let appended = after("--append-system-prompt", &stated).expect("CLI guidance appended");
    let per_turn_title = berry_runner::tool_guidance::title_steer(true);
    for expected in [
        "berry catalog",
        "berry call <tool> --args '<json>'",
        "berry session title \"<title>\"",
        "berry peer spawn",
        per_turn_title.as_str(),
    ] {
        assert!(
            appended.contains(expected),
            "missing {expected}: {appended}"
        );
    }
    assert!(!appended.contains("mcp__berry"), "{appended}");

    // The child learns the socket and session, never the session token.
    let dump = env_dump();
    assert!(
        dump.lines()
            .any(|line| line.starts_with("BERRY_TOOL_SOCK=")),
        "expected BERRY_TOOL_SOCK in child env: {dump}"
    );
    assert!(
        dump.lines()
            .any(|line| line == "BERRY_SESSION_ID=sess-title"),
        "expected safe BERRY_SESSION_ID in child env: {dump}"
    );
    assert!(
        !stated.join(" ").contains("t0k3n") && !dump.contains("t0k3n"),
        "session token leaked into args or env: {stated:?}"
    );
    assert!(
        !dump
            .lines()
            .any(|line| line.starts_with("BERRY_") && line.contains("TOKEN")),
        "no Berry token env may reach the child: {dump}"
    );

    // The stock rule: said so in the steer and in the guidance.
    run(make_runner(Some(tools(false)), "")).await;
    let stated = args();
    let stock_title = berry_runner::tool_guidance::title_steer(false);
    assert!(
        after("--append-system-prompt", &stated)
            .is_some_and(|text| text.contains(stock_title.as_str())),
        "{stated:?}"
    );

    // An operator's own system prompt is theirs: kept once, not added to.
    run(make_runner(
        Some(tools(true)),
        "--append-system-prompt=operator-s-words",
    ))
    .await;
    let stated = args();
    let appends: Vec<&String> = stated
        .iter()
        .filter(|arg| arg.starts_with("--append-system-prompt"))
        .collect();
    assert_eq!(appends.len(), 1, "{stated:?}");
    assert_eq!(
        appends[0].as_str(),
        "--append-system-prompt=operator-s-words"
    );

    // Without the tools the launch is as it was: no guidance, no MCP config.
    run(make_runner(None, "")).await;
    let stated = args();
    assert!(after("--mcp-config", &stated).is_none(), "{stated:?}");
    assert!(
        after("--append-system-prompt", &stated).is_none(),
        "{stated:?}"
    );
    assert!(after("--allowedTools", &stated).is_none(), "{stated:?}");

    let _ = std::fs::remove_dir_all(dir);
}
