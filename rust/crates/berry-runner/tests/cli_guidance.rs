//! Berry 2.2 `2.2-W3-01`: all four adapters inject the `berry` CLI system
//! guidance over the turn-scoped `BERRY_TOOL_SOCK` transport instead of the
//! retired MCP bridge / session-token environment.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use berry_protocol::{BerryEvent, BotLaunch, SessionTools};
use berry_runner::{AgentAdapter, TurnRunner};
use serde_json::Value;
use tokio_util::sync::CancellationToken;

static NEXT_DIR: AtomicU64 = AtomicU64::new(0);

fn temp_dir(tag: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = NEXT_DIR.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!(
        "berry-runner-guidance-{tag}-{}-{nanos:x}-{seq}",
        std::process::id()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn bin_path(env_key: &str, name: &str) -> String {
    let built = match env_key {
        "mock-agent" => option_env!("CARGO_BIN_EXE_berry-test-mock-agent"),
        "mock-codex" => option_env!("CARGO_BIN_EXE_berry-test-mock-codex"),
        "mock-pi" => option_env!("CARGO_BIN_EXE_berry-test-mock-pi"),
        _ => None,
    };
    if let Some(path) = built
        && Path::new(path).exists()
    {
        return path.to_string();
    }
    let exe = std::env::current_exe().expect("current exe");
    let deps = exe.parent().expect("deps dir");
    let debug = deps.parent().expect("debug dir");
    let candidate = debug.join(name);
    assert!(
        candidate.exists(),
        "binary {name} not found at {} (run `cargo build --bins -p berry-runner` first)",
        candidate.display()
    );
    candidate.to_string_lossy().to_string()
}

fn read_jsonl(path: &Path) -> Vec<Value> {
    std::fs::read_to_string(path)
        .unwrap_or_default()
        .lines()
        .filter(|line| !line.trim().is_empty())
        .map(|line| serde_json::from_str(line).expect("marker json line"))
        .collect()
}

fn tools() -> SessionTools {
    SessionTools {
        tool_token: "t0k3n-session".to_string(),
        title_per_turn: false,
        title_tool: false,
    }
}

async fn run(runner: &TurnRunner) {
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
    assert_eq!(outcome.outcome, "completed", "{outcome:?}");
}

fn adapter(spec: &str) -> Arc<dyn AgentAdapter> {
    Arc::from(
        berry_runner::adapters_from_spec_with_permissions(
            spec,
            berry_runner::PermissionMode::Defer,
        )
        .unwrap(),
    )
}

#[tokio::test]
async fn codex_turn_carries_the_berry_cli_guidance_in_developer_instructions() {
    berry_runner::tool_transport::set_hub_url("wss://hub.example/ws/v1/runner");
    let dir = temp_dir("codex");
    let marker = dir.join("rpc.jsonl");
    let spec = format!(
        "codex:{} --rpc-marker {}",
        bin_path("mock-codex", "berry-test-mock-codex"),
        marker.display()
    );
    let runner = TurnRunner::new("sess-codex-guide", adapter(&spec));
    runner.apply_prompt_tools(Some(tools()));
    run(&runner).await;

    let calls = read_jsonl(&marker);
    let turn_start = calls
        .iter()
        .find(|call| call["method"] == "turn/start")
        .expect("turn/start recorded");
    let dev = turn_start["params"]["developerInstructions"]
        .as_str()
        .expect("CLI guidance in developerInstructions");
    assert!(dev.contains("`berry catalog`"), "{dev}");
    assert!(dev.contains("`berry call <tool> --args '<json>'`"), "{dev}");
    assert!(dev.contains("`berry peer spawn"), "{dev}");
    assert!(dev.contains("`berry session jobs`"), "{dev}");
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn acp_turn_sends_no_mcp_server_and_prepends_the_cli_guidance_to_the_prompt() {
    berry_runner::tool_transport::set_hub_url("wss://hub.example/ws/v1/runner");
    let dir = temp_dir("acp");
    let marker = dir.join("rpc.jsonl");
    let spec = format!(
        "acp:{} --rpc-marker {}",
        bin_path("mock-agent", "berry-test-mock-agent"),
        marker.display()
    );
    let runner = TurnRunner::new("sess-acp-guide", adapter(&spec));
    runner.apply_prompt_tools(Some(tools()));
    run(&runner).await;

    let calls = read_jsonl(&marker);
    let new = calls
        .iter()
        .find(|call| call["method"] == "session/new")
        .expect("session/new recorded");
    assert_eq!(
        new["params"]["mcpServers"],
        serde_json::json!([]),
        "the MCP bridge server is gone: {new}"
    );
    let prompt = calls
        .iter()
        .find(|call| call["method"] == "session/prompt")
        .expect("session/prompt recorded");
    let text = prompt["params"]["prompt"][0]["text"]
        .as_str()
        .expect("prompt text");
    assert!(text.contains("`berry catalog`"), "{text}");
    assert!(
        text.contains("`berry call <tool> --args '<json>'`"),
        "{text}"
    );
    assert!(text.ends_with("\n\nhi") || text.ends_with("hi"), "{text}");
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn acp_bot_home_chat_gets_bot_tool_guidance_without_the_rename_line() {
    berry_runner::tool_transport::set_hub_url("wss://hub.example/ws/v1/runner");
    let dir = temp_dir("acp-bot");
    let marker = dir.join("rpc.jsonl");
    let spec = format!(
        "acp:{} --rpc-marker {}",
        bin_path("mock-agent", "berry-test-mock-agent"),
        marker.display()
    );
    let runner = TurnRunner::new("sess-acp-bot", adapter(&spec));
    runner.apply_prompt_bot(Some(BotLaunch {
        id: "bot-1".to_string(),
        name: "Robin".to_string(),
        tool_token: "t0k3n-bot".to_string(),
    }));
    run(&runner).await;

    let calls = read_jsonl(&marker);
    let prompt = calls
        .iter()
        .find(|call| call["method"] == "session/prompt")
        .expect("session/prompt recorded");
    let text = prompt["params"]["prompt"][0]["text"]
        .as_str()
        .expect("prompt text");
    assert!(text.contains("bot_item"), "{text}");
    assert!(text.contains("bot_task"), "{text}");
    assert!(text.contains("answer_peer"), "{text}");
    assert!(!text.contains("berry session title"), "{text}");
    assert!(!text.contains("t0k3n-bot"), "bot token leaked: {text}");
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn pi_extension_carries_the_berry_cli_guidance_without_a_tool_server() {
    berry_runner::tool_transport::set_hub_url("wss://hub.example/ws/v1/runner");
    let dir = temp_dir("pi");
    let argv_marker = dir.join("argv.json");
    let extension_marker = dir.join("extension.mjs");
    let spec = format!(
        "pi:{} --argv-marker {} --extension-marker {}",
        bin_path("mock-pi", "berry-test-mock-pi"),
        argv_marker.display(),
        extension_marker.display(),
    );
    let runner = TurnRunner::new("sess-pi-guide", adapter(&spec));
    runner.apply_prompt_tools(Some(tools()));
    run(&runner).await;

    let argv: Vec<String> =
        serde_json::from_str(&std::fs::read_to_string(&argv_marker).unwrap()).unwrap();
    let pos = argv
        .iter()
        .position(|arg| arg == "--extension")
        .expect("Pi extension passed");
    assert!(
        !Path::new(&argv[pos + 1]).exists(),
        "the extension file goes when the turn is over"
    );
    let source = std::fs::read_to_string(&extension_marker).expect("extension content copied");
    assert!(source.contains("`berry catalog`"), "{source}");
    assert!(
        source.contains("`berry call <tool> --args '<json>'`"),
        "{source}"
    );
    assert!(source.contains("berry_change_title"), "{source}");
    assert!(!source.contains("registerMcpServer"), "{source}");
    assert!(
        !source.contains(&["BERRY_PI_", "MCP_URL"].concat()),
        "{source}"
    );
    assert!(!source.contains("t0k3n-session"), "token leaked: {source}");
    let _ = std::fs::remove_dir_all(&dir);
}
