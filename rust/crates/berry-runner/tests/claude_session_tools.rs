//! B-07: a Claude session the hub gave its tools is started on the runner's
//! MCP bridge, with `change_title` allowed without a prompt and the words
//! that point the agent to it; an operator's own system prompt is left alone;
//! a session without the tools is started as before.

use std::os::unix::fs::PermissionsExt;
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
    let mut perms = std::fs::metadata(&path).unwrap().permissions();
    perms.set_mode(0o755);
    std::fs::set_permissions(&path, perms).unwrap();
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
async fn a_session_with_its_tools_is_started_on_the_bridge_with_the_title_steer() {
    // The fake CLI keeps its arguments and a copy of the MCP config it was
    // given (the file itself goes when the turn is over).
    let script = r#"#!/bin/sh
d="$(dirname "$0")"
printf '%s\n' "$@" > "$d/args.txt"
rm -f "$d/mcp.json"
prev=""
for a in "$@"; do
  if [ "$prev" = "--mcp-config" ]; then cp "$a" "$d/mcp.json"; fi
  prev="$a"
done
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
        std::fs::read_to_string(dir.join("args.txt"))
            .expect("args written by the fake claude")
            .lines()
            .map(String::from)
            .collect::<Vec<String>>()
    };
    let config = || -> serde_json::Value {
        serde_json::from_str(&std::fs::read_to_string(dir.join("mcp.json")).expect("mcp config"))
            .expect("json")
    };

    // Where the runner reaches the hub from — set once for the process.
    berry_runner::bot_launch::set_hub_url("wss://hub.example/ws/v1/runner?token=x");
    let hub_origin = berry_runner::bot_launch::hub_url().expect("the hub's origin");
    let tool = berry_runner::session_tools::change_title_tool();

    // With the tools, under the hub's per-turn rule.
    run(make_runner(Some(tools(true)), "")).await;
    let stated = args();
    let config_path = after("--mcp-config", &stated)
        .expect("the bridge's config on the command line")
        .to_string();
    assert_eq!(
        after("--allowedTools", &stated),
        Some(
            berry_runner::session_tools::auto_allowed_tools(true)
                .join(",")
                .as_str()
        ),
        "a rename and the peer / self tools never need a prompt: {stated:?}"
    );
    // Spawning a session is gated: it is not on the auto allow-list.
    assert!(
        !after("--allowedTools", &stated)
            .unwrap()
            .contains("spawn_peer"),
        "spawn_peer is gated: {stated:?}"
    );
    assert_eq!(
        after("--append-system-prompt", &stated),
        Some(berry_runner::session_tools::title_steer(&tool, true).as_str()),
        "{stated:?}"
    );
    let server = &config()["mcpServers"]["berry"];
    assert_eq!(server["type"], "stdio");
    assert_eq!(server["args"][0], "mcp-bridge");
    assert_eq!(server["args"][1], "--cwd");
    assert_eq!(server["args"][3], "--session");
    assert_eq!(server["args"][4], "sess-title");
    assert_eq!(server["env"]["BERRY_API_URL"], hub_origin);
    assert_eq!(server["env"]["BERRY_SESSION_ID"], "sess-title");
    assert_eq!(server["env"]["BERRY_SESSION_TOKEN"], "t0k3n");
    assert_eq!(server["env"]["BERRY_TITLE_PER_TURN"], "1");
    assert!(
        !std::path::Path::new(&config_path).exists(),
        "the file goes with the turn"
    );

    // The stock rule: said so in the steer and to the bridge.
    run(make_runner(Some(tools(false)), "")).await;
    let stated = args();
    assert!(after("--mcp-config", &stated).is_some());
    assert_eq!(
        after("--append-system-prompt", &stated),
        Some(berry_runner::session_tools::title_steer(&tool, false).as_str())
    );
    assert_eq!(
        config()["mcpServers"]["berry"]["env"]["BERRY_TITLE_PER_TURN"],
        "0"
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
    assert!(after("--mcp-config", &stated).is_some(), "{stated:?}");

    // Without the tools the launch is as it was.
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
