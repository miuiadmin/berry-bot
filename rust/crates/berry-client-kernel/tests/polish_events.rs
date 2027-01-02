use berry_client_kernel::snapshot_state::SnapshotState;
use berry_client_kernel::state::{ClientState, apply_event};
use berry_protocol::{BerryEvent, EventCursor};
use serde_json::{Value, json};

fn event(session: &str, event_id: &str, seq: i64, payload: Value) -> BerryEvent {
    serde_json::from_value(json!({
        "schemaVersion": 1,
        "eventId": event_id,
        "sessionId": session,
        "epoch": 1,
        "seq": seq,
        "timestamp": 1_000 + seq,
        "source": {"kind": "agent", "agent": "dsh", "backend": "dsh-acp"},
        "channel": "state",
        "origin": "live",
        "payload": payload
    }))
    .expect("event fixture")
}

#[test]
fn config_catalog_commands_and_thinking_project_in_client_view() {
    let mut client = ClientState::default();
    let sid = "s-polish";
    for (seq, payload) in [
        (
            1,
            json!({
                "type": "session.config.changed",
                "config": {
                    "model": "glm-5.4",
                    "reasoningEffort": "high",
                    "permissionMode": "acceptEdits",
                    "reason": "init",
                    "vendorFlag": true
                }
            }),
        ),
        (
            2,
            json!({
                "type": "session.config.changed",
                "config": {"reasoningEffort": "max", "reason": "settings"}
            }),
        ),
        (
            3,
            json!({
                "type": "session.commands.changed",
                "catalog": {
                    "commands": [{"name": "compact", "kind": "slash_command"}],
                    "tools": ["Bash"],
                    "skills": ["pdf"]
                }
            }),
        ),
        (
            4,
            json!({
                "type": "usage.updated",
                "usage": {"inputTokens": 100, "outputTokens": 20, "contextTokens": 300, "contextWindow": 1000}
            }),
        ),
        (
            5,
            json!({"type": "usage.thinking", "tokens": 42, "delta": 5, "model": "glm-5.4"}),
        ),
        (
            6,
            json!({
                "type": "command.started",
                "commandId": "cmd-1",
                "name": "compact",
                "args": "--focus=api",
                "source": "slash"
            }),
        ),
        (
            7,
            json!({
                "type": "command.completed",
                "commandId": "cmd-1",
                "name": "compact",
                "outcome": "success",
                "output": "compacted",
                "sourceEventSeq": 9
            }),
        ),
    ] {
        let changes = apply_event(
            &mut client,
            &event(sid, &format!("evt-{seq}"), seq, payload),
        );
        assert!(!changes.is_empty(), "seq {seq} should produce changes");
    }
    let view = client.session_view(sid).expect("session view");
    let config = view.config.expect("config");
    assert_eq!(config.model.as_deref(), Some("glm-5.4"));
    assert_eq!(config.reasoning_effort.as_deref(), Some("max"));
    assert_eq!(config.permission_mode.as_deref(), Some("acceptEdits"));
    assert_eq!(config.extra.get("vendorFlag"), Some(&json!(true)));
    assert_eq!(
        view.mode
            .as_ref()
            .and_then(|m| m.permission_mode.as_deref()),
        Some("acceptEdits")
    );
    let catalog = view.catalog.expect("catalog");
    assert_eq!(catalog.commands[0].name, "compact");
    assert_eq!(catalog.tools, vec!["Bash"]);
    let usage = view.usage.expect("usage");
    assert_eq!(usage.input_tokens, 100);
    assert_eq!(usage.context_tokens, Some(300));
    assert_eq!(usage.thought_tokens, Some(42));
    assert_eq!(usage.model.as_deref(), Some("glm-5.4"));
    assert_eq!(view.commands.len(), 1);
    let command = &view.commands[0];
    assert_eq!(command.command_id, "cmd-1");
    assert_eq!(command.outcome.as_deref(), Some("success"));
    assert_eq!(command.output.as_deref(), Some("compacted"));
    assert_eq!(command.source_event_seq, Some(9));
    assert_eq!(command.args.as_deref(), Some("--focus=api"));
}

#[test]
fn snapshot_state_overlays_polished_fields() {
    let mut client = ClientState::default();
    let sid = "s-snap";
    apply_event(
        &mut client,
        &event(
            sid,
            "evt-1",
            1,
            json!({"type": "session.config.changed", "config": {"model": "old"}}),
        ),
    );
    let snap: SnapshotState = serde_json::from_value(json!({
        "state": "active",
        "mode": {"permissionMode": "plan"},
        "config": {"model": "new-model", "reasoningEffort": "low", "reason": "init"},
        "catalog": {"commands": [{"name": "plan"}], "tools": ["Read"], "skills": [], "agents": [], "mcpServers": [], "models": []},
        "commands": [{"commandId": "cmd-9", "name": "plan", "outcome": "success"}],
        "goal": null,
        "goalCommands": [], "plan": null, "workflows": [], "background": [],
        "subagents": [], "pendingPermissions": [], "questions": [],
        "usage": null, "usageRoundSummaries": [], "rateLimit": null,
        "activeTurn": null, "turns": [], "errors": [], "notices": [],
        "compactions": [], "prompts": [], "waiting": null, "tools": [],
        "images": [], "diffs": []
    }))
    .expect("snapshot state");
    let session = client.sessions.get_mut(sid).unwrap();
    session.apply_snapshot_state(&snap);
    session.set_cursor(EventCursor::new(1, 1));
    let view = client.session_view(sid).unwrap();
    assert_eq!(
        view.config.as_ref().unwrap().model.as_deref(),
        Some("new-model")
    );
    assert_eq!(view.catalog.as_ref().unwrap().tools, vec!["Read"]);
    assert_eq!(view.commands[0].command_id, "cmd-9");
    assert_eq!(
        view.mode
            .as_ref()
            .and_then(|m| m.permission_mode.as_deref()),
        Some("plan")
    );
}

#[test]
fn snapshot_reconciles_stale_running_threads_from_ended_turns() {
    let mut client = ClientState::default();
    let sid = "s-snap-threads";
    apply_event(
        &mut client,
        &event(
            sid,
            "evt-1",
            1,
            json!({"type": "session.config.changed", "config": {"model": "m"}}),
        ),
    );
    let snap: SnapshotState = serde_json::from_value(json!({
        "state": "active",
        "mode": null,
        "config": null,
        "catalog": null,
        "commands": [],
        "goal": null,
        "goalCommands": [], "plan": null,
        "workflows": [
            {
                "workflowId": "wf-bg",
                "turnId": "turn_old",
                "status": "backgrounded",
                "agents": [{"index": 0, "label": "audit:${slice.id}", "state": "running"}]
            },
            {
                "workflowId": "wf-run",
                "turnId": "turn_old",
                "status": "running",
                "agents": [{"index": 0, "label": "verify:${slice.id}", "state": "running"}]
            }
        ],
        "background": [],
        "subagents": [
            {
                "agentId": "wf-run:verify:${slice.id}",
                "turnId": "turn_old",
                "status": "running",
                "title": "verify:${slice.id}"
            },
            {
                "agentId": "ghost-pruned-turn",
                "turnId": "turn_gone",
                "status": "running",
                "title": "ghost"
            }
        ],
        "pendingPermissions": [], "questions": [],
        "usage": null, "usageRoundSummaries": [], "rateLimit": null,
        "activeTurn": null,
        "turns": [{"turnId": "turn_old", "outcome": "failed", "stopReason": "runner_restarted", "status": "failed"}],
        "errors": [], "notices": [], "compactions": [], "prompts": [], "waiting": null, "tools": [],
        "images": [], "diffs": []
    }))
    .expect("snapshot state");
    let session = client.sessions.get_mut(sid).unwrap();
    session.apply_snapshot_state(&snap);
    assert_eq!(session.workflows["wf-bg"].status, "cancelled");
    assert_eq!(session.workflows["wf-bg"].agents[0].label, "Agent 1");
    assert_eq!(session.workflows["wf-run"].status, "failed");
    assert_eq!(
        session.subagents["wf-run:verify:${slice.id}"].status,
        "cancelled"
    );
    assert!(
        session.subagents["wf-run:verify:${slice.id}"]
            .title
            .is_none()
    );
    assert_eq!(session.subagents["ghost-pruned-turn"].status, "cancelled");
}
