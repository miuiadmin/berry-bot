use std::path::Path;
use std::sync::{Arc, Mutex};

use berry_protocol::{BerryEvent, BerryEventPayload, ToolKind, ToolStatus};
use berry_runner::TurnRunner;
use berry_runner::acp::AcpAdapter;
use tokio_util::sync::CancellationToken;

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

#[tokio::test]
async fn acp_polish_updates_map_to_unified_events() {
    let mut adapter = AcpAdapter::new(vec![mock_agent_path(), "--polish".to_string()]);
    adapter = adapter.with_flavor("dsh");
    let runner = TurnRunner::new("sess-polish", Arc::new(adapter));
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
    let events = events.lock().unwrap().clone();

    // Config option update.
    assert!(events.iter().any(|e| matches!(
        &e.payload,
        BerryEventPayload::SessionConfigChanged { config }
            if config.reason.as_deref() == Some("config_option_update")
                && config.extra.get("configOptions").is_some()
    )));
    // Commands catalog.
    let catalog = events
        .iter()
        .find_map(|e| match &e.payload {
            BerryEventPayload::SessionCommandsChanged { catalog } => Some(catalog.clone()),
            _ => None,
        })
        .expect("session.commands.changed");
    assert_eq!(catalog.commands.len(), 2);
    assert_eq!(catalog.commands[0].name, "compact");
    // Session title.
    assert!(events.iter().any(|e| matches!(
        &e.payload,
        BerryEventPayload::SessionTitleChanged { title, ..} if title == "Polished title"
    )));
    // Usage with cost and estimate basis.
    let usage = events
        .iter()
        .find_map(|e| match &e.payload {
            BerryEventPayload::UsageUpdated { usage } if usage.cost_usd.is_some() => {
                Some(usage.clone())
            }
            _ => None,
        })
        .expect("usage.updated with cost");
    assert_eq!(usage.cost_usd, Some(0.01));
    assert_eq!(usage.context_tokens, Some(100));
    assert_eq!(usage.context_window, Some(1000));
    assert_eq!(usage.basis.as_deref(), Some("context"));
    assert_eq!(usage.estimated, Some(true));
    // Compaction lifecycle with summary.
    let comp_types: Vec<&str> = events
        .iter()
        .map(|e| e.payload.type_name())
        .filter(|t| t.starts_with("context.compaction."))
        .collect();
    assert_eq!(
        comp_types,
        vec![
            "context.compaction.started",
            "context.compaction.summary",
            "context.compaction.completed"
        ]
    );
    let comp_id = events
        .iter()
        .find_map(|e| match &e.payload {
            BerryEventPayload::CompactionCompleted { compaction_id, .. } => compaction_id.clone(),
            _ => None,
        })
        .unwrap();
    assert_eq!(comp_id, "cmp-p");
    // plan_update (new ACP dialect) mapped like plan.
    assert!(events.iter().any(|e| matches!(
        &e.payload,
        BerryEventPayload::PlanUpdated { plan }
            if plan.kind.as_deref() == Some("todo_list")
                && plan.entries.as_ref().is_some_and(|e| e.len() == 1)
    )));

    // DSH tool names get canonical kinds and names.
    let read = events
        .iter()
        .find_map(|e| match &e.payload {
            BerryEventPayload::ToolCompleted { tool } if tool.call_id == "read-1" => {
                Some(tool.clone())
            }
            _ => None,
        })
        .expect("read tool completed");
    assert_eq!(read.kind, ToolKind::Read);
    assert_eq!(read.name.as_deref(), Some("read_file"));
    assert_eq!(
        read.output,
        Some(serde_json::json!([{"type": "text", "text": "file body"}]))
    );
    let ask = events
        .iter()
        .find_map(|e| match &e.payload {
            BerryEventPayload::ToolStarted { tool } if tool.call_id == "ask-1" => {
                Some(tool.clone())
            }
            _ => None,
        })
        .expect("ask tool");
    assert_eq!(ask.kind, ToolKind::Question);
    let bash = events
        .iter()
        .find_map(|e| match &e.payload {
            BerryEventPayload::ToolCompleted { tool } if tool.call_id == "bash-1" => {
                Some(tool.clone())
            }
            _ => None,
        })
        .expect("bash tool");
    assert_eq!(bash.kind, ToolKind::Execute);
    assert_eq!(bash.status, ToolStatus::Completed);
}
