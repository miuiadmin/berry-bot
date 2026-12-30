//! Fixture tests for the B6d unified-event projections (D-04..D-12 / H-03).
//!
//! Each test feeds documented provider frames through the pure parser (or
//! the mock ACP agent) and asserts the unified `BerryEventPayload` output.

use std::path::Path;
use std::sync::{Arc, Mutex};

use berry_protocol::{
    BerryEvent, BerryEventPayload, Channel, GoalStatus, PlanRecord, SubagentRecord, ToolKind,
    ToolStatus,
};
use berry_runner::TurnRunner;
use berry_runner::acp::AcpAdapter;
use berry_runner::claude::{
    ClaudeAdapter, ClaudeTurnState, flush_claude_turn, parse_claude_line_at,
};
use berry_runner::codex::{
    CodexAdapter, CodexTurnState, flush_codex_turn, parse_codex_notification,
};
use berry_runner::pi::{PiAdapter, PiTurnState, flush_pi_turn, parse_pi_event};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

fn claude_events(
    state: &mut ClaudeTurnState,
    now: i64,
    lines: &[Value],
) -> Vec<AdapterEventWrapper> {
    let mut out = Vec::new();
    for line in lines {
        for event in parse_claude_line_at(&line.to_string(), state, now) {
            out.push(AdapterEventWrapper::from(event));
        }
    }
    for event in flush_claude_turn(state) {
        out.push(AdapterEventWrapper::from(event));
    }
    out
}

/// Minimal owned snapshot of an `AdapterEvent` payload + attribution for
/// assertions (avoids keeping the adapter event type in every signature).
#[derive(Debug, Clone)]
#[allow(dead_code)]
struct AdapterEventWrapper {
    payload: BerryEventPayload,
    item: Option<String>,
    agent_id: Option<String>,
    parent_agent_id: Option<String>,
}

impl From<berry_runner::AdapterEvent> for AdapterEventWrapper {
    fn from(event: berry_runner::AdapterEvent) -> Self {
        Self {
            payload: event.payload,
            item: event.native_item_id,
            agent_id: event.agent_id,
            parent_agent_id: event.parent_agent_id,
        }
    }
}

fn types(events: &[AdapterEventWrapper]) -> Vec<&'static str> {
    events.iter().map(|e| e.payload.type_name()).collect()
}

fn codex(state: &mut CodexTurnState, method: &str, params: Value) -> Vec<AdapterEventWrapper> {
    parse_codex_notification(method, &params, state)
        .into_iter()
        .map(AdapterEventWrapper::from)
        .collect()
}

fn pi(state: &mut PiTurnState, event: Value) -> Vec<AdapterEventWrapper> {
    parse_pi_event(&event, state)
        .into_iter()
        .map(AdapterEventWrapper::from)
        .collect()
}

#[test]
fn claude_goal_frames_fold_and_complete_immediately() {
    let mut state = ClaudeTurnState::new("turn_g");
    let now = 1_700_000_010_000;
    let events = claude_events(
        &mut state,
        now,
        &[
            json!({"type": "system", "subtype": "init", "session_id": "cc-1"}),
            json!({
                "type": "active_goal",
                "session_id": "cc-1",
                "value": {
                    "condition": "ship the parser",
                    "tokens_at_start": 5000,
                    "set_at": 1_700_000_000
                }
            }),
            json!({
                "type": "active_goal",
                "session_id": "cc-1",
                "value": {
                    "condition": "ship the parser",
                    "tokens_at_start": 5000,
                    "set_at": 1_700_000_000
                }
            }),
            json!({"type": "goal_status", "met": true, "session_id": "cc-1"}),
            json!({"type": "goal_status", "met": false, "session_id": "cc-1"}),
        ],
    );
    assert_eq!(
        types(&events),
        vec!["goal.updated", "goal.updated", "goal.cleared"]
    );
    match &events[0].payload {
        BerryEventPayload::GoalUpdated { goal } => {
            assert_eq!(goal.goal_id, "cc-1");
            assert_eq!(goal.thread_id.as_deref(), Some("cc-1"));
            assert_eq!(goal.objective, "ship the parser");
            assert_eq!(goal.status, GoalStatus::Active);
            assert_eq!(goal.origin.as_deref(), Some("synthesized"));
            assert_eq!(goal.confidence.as_deref(), Some("weak"));
            // tokens_at_start is not real usage.
            assert_eq!(goal.tokens_used, None);
            assert_eq!(goal.time_used_seconds, Some(10));
        }
        other => panic!("expected goal.updated, got {other:?}"),
    }
    match &events[1].payload {
        BerryEventPayload::GoalUpdated { goal } => {
            assert_eq!(goal.status, GoalStatus::Complete);
            assert_eq!(goal.goal_id, "cc-1");
        }
        other => panic!("expected completed goal.updated, got {other:?}"),
    }
    assert!(matches!(
        &events[2].payload,
        BerryEventPayload::GoalCleared { goal_id: Some(id), reason: Some(reason) }
            if id == "cc-1" && reason == "goal_met"
    ));

    // Blocked status via last_reason, and clear via active_goal:null.
    let mut blocked_state = ClaudeTurnState::new("turn_b");
    let events = claude_events(
        &mut blocked_state,
        1000,
        &[
            json!({"type": "active_goal", "session_id": "cc-2", "value": {"condition": "wait on CI", "last_reason": "needs approval"}}),
            json!({"type": "active_goal", "session_id": "cc-2", "value": null}),
        ],
    );
    match &events[0].payload {
        BerryEventPayload::GoalUpdated { goal } => {
            assert_eq!(goal.status, GoalStatus::Blocked);
            assert_eq!(goal.last_reason.as_deref(), Some("needs approval"));
        }
        other => panic!("expected blocked goal, got {other:?}"),
    }
    assert!(matches!(
        &events[1].payload,
        BerryEventPayload::GoalCleared { goal_id: Some(id), reason: Some(reason) }
            if id == "cc-2" && reason == "goal_cleared"
    ));
}

#[test]
fn claude_plan_todowrite_exitplanmode_and_removed() {
    let mut state = ClaudeTurnState::new("turn_p");
    let lines = [
        json!({
            "type": "assistant",
            "message": {"content": [{
                "type": "tool_use", "id": "todo-1", "name": "TodoWrite",
                "input": {"todos": [
                    {"content": "Inspect", "status": "completed", "activeForm": "Inspecting"},
                    {"content": "Fix", "status": "in_progress"}
                ]}
            }]}
        }),
        json!({
            "type": "user",
            "message": {"content": [{
                "type": "tool_result", "tool_use_id": "todo-1", "content": "ok"
            }]}
        }),
        json!({
            "type": "assistant",
            "message": {"content": [{
                "type": "tool_use", "id": "plan-1", "name": "ExitPlanMode",
                "input": {"plan": "# Proposed plan\n1. do it"}
            }]}
        }),
        json!({
            "type": "assistant",
            "message": {"content": [{
                "type": "tool_use", "id": "todo-2", "name": "TodoWrite",
                "input": {"todos": []}
            }]}
        }),
    ];
    let events = parse_claude_lines(&mut state, &lines);
    let plans: Vec<&PlanRecord> = events
        .iter()
        .filter_map(|e| match &e.payload {
            BerryEventPayload::PlanUpdated { plan } => Some(plan),
            _ => None,
        })
        .collect();
    assert_eq!(plans.len(), 2);
    assert_eq!(plans[0].plan_id, "claude-plan-turn_p");
    assert_eq!(plans[0].kind.as_deref(), Some("todo_list"));
    assert_eq!(plans[0].status.as_deref(), Some("in_progress"));
    assert_eq!(plans[0].source.as_deref(), Some("claude"));
    let entries = plans[0].entries.as_ref().expect("entries");
    assert_eq!(entries.len(), 2);
    assert_eq!(entries[0].content, "Inspect");
    assert_eq!(entries[0].active_form.as_deref(), Some("Inspecting"));
    assert_eq!(entries[1].status.as_deref(), Some("in_progress"));

    assert_eq!(plans[1].kind.as_deref(), Some("proposed_plan"));
    assert_eq!(plans[1].status.as_deref(), Some("proposed"));
    assert_eq!(
        plans[1].markdown.as_deref(),
        Some("# Proposed plan\n1. do it")
    );

    assert!(events.iter().any(|e| matches!(
        &e.payload,
        BerryEventPayload::PlanRemoved { plan_id } if plan_id == "claude-plan-turn_p"
    )));
    // TodoWrite maps to kind other (legacy tool mapping).
    let started = events.iter().find_map(|e| match &e.payload {
        BerryEventPayload::ToolStarted { tool } if tool.call_id == "todo-1" => Some(tool),
        _ => None,
    });
    assert_eq!(started.expect("todo tool started").kind, ToolKind::Other);
}

fn parse_claude_lines(state: &mut ClaudeTurnState, lines: &[Value]) -> Vec<AdapterEventWrapper> {
    let mut out = Vec::new();
    for line in lines {
        for event in parse_claude_line_at(&line.to_string(), state, 1000) {
            out.push(AdapterEventWrapper::from(event));
        }
    }
    out
}

#[test]
fn claude_workflow_tool_projects_events_and_background() {
    let mut state = ClaudeTurnState::new("turn_w");
    let input = json!({
        "meta": {"name": "repo-audit", "description": "Audit", "phases": [{"title": "Scan"}]},
        "script": "phase('Scan')\nagent('go', { label: 'worker', phase: 'Scan' })"
    });
    let mut events = parse_claude_lines(
        &mut state,
        &[
            json!({"type": "assistant", "message": {"content": [{
                "type": "tool_use", "id": "wf-1", "name": "workflow", "input": input
            }]}}),
            json!({"type": "user", "message": {"content": [{
                "type": "tool_result", "tool_use_id": "wf-1",
                "content": "workflow \"repo-audit\" completed (1 agent)\nReturn value:\n{\"ok\":true}"
            }]}}),
        ],
    );
    events.extend(
        flush_claude_turn(&mut state)
            .into_iter()
            .map(AdapterEventWrapper::from),
    );
    let wf_types: Vec<&str> = events
        .iter()
        .map(|e| e.payload.type_name())
        .filter(|t| t.starts_with("workflow."))
        .collect();
    assert_eq!(wf_types, vec!["workflow.started", "workflow.completed"]);
    let completed = events
        .iter()
        .find_map(|e| match &e.payload {
            BerryEventPayload::WorkflowCompleted { workflow } => Some(workflow),
            _ => None,
        })
        .expect("workflow.completed");
    assert_eq!(completed.workflow_id, "wf-wf-1");
    assert_eq!(completed.name.as_deref(), Some("repo-audit"));
    assert_eq!(completed.return_value.as_deref(), Some("{\"ok\":true}"));
    assert_eq!(completed.agents.len(), 1);
    assert_eq!(completed.agents[0].label, "worker");
    assert_eq!(completed.agents[0].state.as_deref(), Some("completed"));

    // Background workflow run also raises a background task.
    let mut bg = ClaudeTurnState::new("turn_wb");
    let bg_input = json!({
        "meta": {"name": "nightly"},
        "run_in_background": true,
        "script": "phase('Run')"
    });
    let mut bg_events = parse_claude_lines(
        &mut bg,
        &[
            json!({"type": "assistant", "message": {"content": [{
                "type": "tool_use", "id": "wf-bg", "name": "workflow", "input": bg_input
            }]}}),
            json!({"type": "user", "message": {"content": [{
                "type": "tool_result", "tool_use_id": "wf-bg",
                "content": "workflow \"nightly\" started in the background as job workflow-abc123"
            }]}}),
        ],
    );
    bg_events.extend(
        flush_claude_turn(&mut bg)
            .into_iter()
            .map(AdapterEventWrapper::from),
    );
    assert!(bg_events.iter().any(|e| matches!(
        &e.payload,
        BerryEventPayload::WorkflowBackgrounded { workflow }
            if workflow.job_id.as_deref() == Some("workflow-abc123")
    )));
    assert!(bg_events.iter().any(|e| matches!(
        &e.payload,
        BerryEventPayload::BackgroundStarted { task }
            if task.task_id == "workflow-abc123" && task.kind == "workflow"
    )));
    assert!(bg_events.iter().any(|e| matches!(
        &e.payload,
        BerryEventPayload::BackgroundLost { task_id, .. } if task_id == "workflow-abc123"
    )));
}

#[test]
fn claude_background_snapshot_tasks_run_in_background_and_lost() {
    let mut state = ClaudeTurnState::new("turn_bg");
    let mut events = parse_claude_lines(
        &mut state,
        &[
            json!({
                "type": "system", "subtype": "background_tasks_changed",
                "tasks": [
                    {"task_id": "bash_1", "task_type": "local_bash", "description": "sleep 10"}
                ]
            }),
            json!({"type": "task_started", "task_id": "t-1", "task_type": "local_agent", "description": "investigate"}),
            json!({"type": "task_notification", "task_id": "t-1", "status": "needs_user_action", "message": "approve"}),
            json!({"type": "task_notification", "task_id": "t-1", "status": "completed", "exit_code": 0}),
            json!({"type": "assistant", "message": {"content": [{
                "type": "tool_use", "id": "bash-bg", "name": "Bash",
                "input": {"command": "sleep 30", "run_in_background": true, "description": "keep alive"}
            }]}}),
            json!({"type": "user", "message": {"content": [{
                "type": "tool_result", "tool_use_id": "bash-bg",
                "content": "Command running in background with ID: bash_native"
            }]}}),
        ],
    );
    events.extend(
        flush_claude_turn(&mut state)
            .into_iter()
            .map(AdapterEventWrapper::from),
    );
    let names = types(&events);
    assert!(names.contains(&"background.snapshot"), "names: {names:?}");
    assert!(names.contains(&"background.started"), "names: {names:?}");
    assert!(names.contains(&"background.attention"), "names: {names:?}");
    assert!(names.contains(&"background.finished"), "names: {names:?}");
    assert!(names.contains(&"background.updated"), "names: {names:?}");
    assert!(names.contains(&"background.lost"), "names: {names:?}");

    let snapshot = events
        .iter()
        .find_map(|e| match &e.payload {
            BerryEventPayload::BackgroundSnapshot { tasks } => Some(tasks),
            _ => None,
        })
        .unwrap();
    assert_eq!(snapshot.len(), 1);
    assert_eq!(snapshot[0].task_id, "bash_1");
    assert_eq!(snapshot[0].kind, "command");
    assert_eq!(snapshot[0].awaited, Some(false));
    assert_eq!(snapshot[0].needs_user_action, Some(false));

    let attention = events
        .iter()
        .find_map(|e| match &e.payload {
            BerryEventPayload::BackgroundAttention { task } => Some(task),
            _ => None,
        })
        .unwrap();
    assert_eq!(attention.task_id, "t-1");
    assert_eq!(attention.needs_user_action, Some(true));
    assert_eq!(attention.status, "waiting");

    assert!(events.iter().any(|e| matches!(
        &e.payload,
        BerryEventPayload::BackgroundUpdated { task }
            if task.task_id == "bash_native" && task.tool_call_id.as_deref() == Some("bash-bg")
    )));
    // Unfinished tasks (snapshot bash_1 + promoted bash_native) are lost at
    // turn end.
    let lost: Vec<&str> = events
        .iter()
        .filter_map(|e| match &e.payload {
            BerryEventPayload::BackgroundLost { task_id, .. } => Some(task_id.as_str()),
            _ => None,
        })
        .collect();
    assert!(lost.contains(&"bash_1"), "lost: {lost:?}");
    assert!(lost.contains(&"bash_native"), "lost: {lost:?}");
}

#[test]
fn claude_subagent_task_and_sidechain_attribution() {
    let mut state = ClaudeTurnState::new("turn_s");
    let mut events = parse_claude_lines(
        &mut state,
        &[
            json!({"type": "stream_event", "event": {"type": "content_block_delta", "delta": {"type": "text_delta", "text": "main "}}}),
            json!({"type": "assistant", "message": {"content": [{
                "type": "tool_use", "id": "task-1", "name": "Task",
                "input": {"description": "Explore repo", "prompt": "find entry", "subagent_type": "Explore"}
            }]}}),
            // Sidechain assistant message: its text must not stream into main,
            // and its tool call is attributed to agent_id=task-1.
            json!({
                "type": "assistant", "parent_tool_use_id": "task-1",
                "message": {"content": [
                    {"type": "text", "text": "subagent internal text"},
                    {"type": "tool_use", "id": "side-1", "name": "Read", "input": {"file_path": "a.rs"}}
                ]}
            }),
            json!({
                "type": "stream_event", "parent_tool_use_id": "task-1",
                "event": {"type": "content_block_delta", "delta": {"type": "text_delta", "text": "internal"}}
            }),
            json!({"type": "user", "message": {"content": [{
                "type": "tool_result", "tool_use_id": "task-1", "content": "found it"
            }]}}),
        ],
    );
    events.extend(
        flush_claude_turn(&mut state)
            .into_iter()
            .map(AdapterEventWrapper::from),
    );

    let started = events
        .iter()
        .find_map(|e| match &e.payload {
            BerryEventPayload::SubagentStarted { subagent } => Some(subagent.clone()),
            _ => None,
        })
        .expect("subagent.started");
    assert_eq!(started.agent_id, "task-1");
    assert_eq!(started.parent_agent_id, None);
    assert_eq!(started.session_id, None);
    assert_eq!(started.turn_id.as_deref(), Some("turn_s"));
    assert_eq!(started.origin.as_deref(), Some("provider_native"));
    assert_eq!(started.driver.as_deref(), Some("claude"));
    assert_eq!(started.title.as_deref(), Some("Explore repo"));
    assert_eq!(started.prompt.as_deref(), Some("find entry"));
    assert_eq!(started.agent_type.as_deref(), Some("Explore"));
    assert_eq!(started.model, None);
    assert_eq!(started.status, "running");
    assert_eq!(started.workflow_id, None);
    assert_eq!(started.result, None);
    assert_eq!(started.error, None);
    assert_eq!(started.tokens, None);
    let completed = events
        .iter()
        .find_map(|e| match &e.payload {
            BerryEventPayload::SubagentCompleted { subagent } => Some(subagent),
            _ => None,
        })
        .expect("subagent.completed");
    assert_eq!(completed.status, "completed");
    assert_eq!(completed.result.as_deref(), Some("found it"));

    // Sidechain tool event carries source agent attribution.
    let side_tool = events
        .iter()
        .find(|e| matches!(&e.payload, BerryEventPayload::ToolStarted { tool } if tool.call_id == "side-1"))
        .expect("sidechain tool started");
    assert_eq!(side_tool.agent_id.as_deref(), Some("task-1"));

    // Sidechain text was never streamed/settled as main output.
    let main_text: String = events
        .iter()
        .filter_map(|e| match &e.payload {
            BerryEventPayload::MessageDelta { delta, .. } => Some(delta.as_str()),
            _ => None,
        })
        .collect();
    assert!(!main_text.contains("subagent internal text"));
    assert!(!main_text.contains("internal"));
    assert!(!events.iter().any(|e| matches!(
        &e.payload,
        BerryEventPayload::MessageSettled { final_text, .. }
            if final_text.contains("subagent internal text")
    )));
}

#[test]
fn claude_compaction_status_boundary_failure_and_summary() {
    let mut state = ClaudeTurnState::new("turn_c");
    let events = claude_events(
        &mut state,
        100,
        &[
            json!({"type": "system", "subtype": "status", "status": "compacting"}),
            json!({
                "type": "system", "subtype": "compact_boundary",
                "compact_metadata": {"trigger": "auto", "pre_tokens": 1200, "post_tokens": 300},
                "summary": "kept decisions"
            }),
            json!({"type": "system", "subtype": "status", "status": "compacting"}),
            json!({
                "type": "system", "subtype": "status",
                "compact_result": "failed", "compact_error": "summarizer exploded"
            }),
        ],
    );
    assert_eq!(
        types(&events),
        vec![
            "context.compaction.started",
            "context.compaction.summary",
            "context.compaction.completed",
            "context.compaction.started",
            "context.compaction.failed"
        ]
    );
    assert!(matches!(
        &events[1].payload,
        BerryEventPayload::CompactionSummary { summary, .. } if summary == "kept decisions"
    ));
    assert!(matches!(
        &events[2].payload,
        BerryEventPayload::CompactionCompleted {
            tokens_before: Some(1200),
            tokens_after: Some(300),
            ..
        }
    ));
    assert!(matches!(
        &events[4].payload,
        BerryEventPayload::CompactionFailed { error, .. } if error == "summarizer exploded"
    ));
}

#[test]
fn claude_error_retry_rate_limit_notice_and_result_error() {
    let mut state = ClaudeTurnState::new("turn_e");
    let mut events = parse_claude_lines(
        &mut state,
        &[
            json!({
                "type": "system", "subtype": "api_error",
                "retryAttempt": 1, "maxRetries": 4,
                "error": {"type": "overloaded_error", "message": "Overloaded"}
            }),
            json!({
                "type": "system", "subtype": "api_error",
                "retryAttempt": 1, "maxRetries": 4,
                "error": {"type": "overloaded_error", "message": "Overloaded"}
            }),
            json!({
                "type": "rate_limit_event",
                "rate_limit_info": {"status": "rejected", "resetsAt": 1234, "rateLimitType": "five_hour"}
            }),
            json!({
                "type": "rate_limit_event",
                "rate_limit_info": {"status": "allowed", "resetsAt": 1234}
            }),
        ],
    );
    events.extend(
        flush_claude_turn(&mut state)
            .into_iter()
            .map(AdapterEventWrapper::from),
    );
    // A turn that ends without a successful result does not resolve the retry.
    assert_eq!(
        types(&events),
        vec!["error.retry", "usage.rate_limit", "usage.rate_limit"]
    );

    // Successful result resolves the folded retry.
    let mut ok_state = ClaudeTurnState::new("turn_e2");
    let ok_events = parse_claude_lines(
        &mut ok_state,
        &[
            json!({
                "type": "system", "subtype": "api_error",
                "retryAttempt": 1, "maxRetries": 4,
                "error": {"type": "overloaded_error", "message": "Overloaded"}
            }),
            json!({
                "type": "rate_limit_event",
                "rate_limit_info": {"status": "rejected", "resetsAt": 1234}
            }),
            json!({"type": "result", "subtype": "success", "is_error": false, "num_turns": 1}),
        ],
    );
    let ok_types = ok_events
        .iter()
        .map(|e| e.payload.type_name())
        .collect::<Vec<_>>();
    assert!(ok_types.contains(&"error.resolved"), "types: {ok_types:?}");
    assert!(
        ok_types.contains(&"usage.rate_limit"),
        "types: {ok_types:?}"
    );

    // Failed result emits error.occurred.
    let mut err_state = ClaudeTurnState::new("turn_e3");
    let err_events = parse_claude_lines(
        &mut err_state,
        &[json!({
            "type": "result", "subtype": "error_during_execution",
            "is_error": true, "result": "boom", "num_turns": 1
        })],
    );
    assert_eq!(
        err_events
            .iter()
            .map(|e| e.payload.type_name())
            .collect::<Vec<_>>(),
        vec!["error.occurred"]
    );
    match &err_events[0].payload {
        BerryEventPayload::ErrorOccurred { error } => {
            assert_eq!(error.message, "boom");
            assert_eq!(error.kind, "execution_error");
            assert_eq!(error.code.as_deref(), Some("error_during_execution"));
        }
        other => panic!("expected error.occurred, got {other:?}"),
    }
}

#[test]
fn claude_tool_results_for_goal_tools_project_goal_events() {
    let mut state = ClaudeTurnState::new("turn_gt");
    let events = parse_claude_lines(
        &mut state,
        &[
            json!({"type": "assistant", "message": {"content": [{
                "type": "tool_use", "id": "g1", "name": "create_goal",
                "input": {"objective": "ship"}
            }]}}),
            json!({"type": "user", "message": {"content": [{
                "type": "tool_result", "tool_use_id": "g1",
                "content": "{\"goal\":{\"objective\":\"ship\",\"status\":\"active\"}}"
            }]}}),
        ],
    );
    let goal = events
        .iter()
        .find_map(|e| match &e.payload {
            BerryEventPayload::GoalUpdated { goal } => Some(goal),
            _ => None,
        })
        .expect("goal.updated from tool result");
    assert_eq!(goal.objective, "ship");
    assert_eq!(goal.origin.as_deref(), Some("tool_result"));
    assert_eq!(goal.confidence.as_deref(), Some("weak"));
}

#[test]
fn codex_goal_notifications_map_and_clear() {
    let mut state = CodexTurnState::new("turn_cg");
    let events = codex(
        &mut state,
        "thread/goal/updated",
        json!({
            "threadId": "th-1",
            "turnId": "turn-abc",
            "goal": {
                "threadId": "th-1",
                "objective": "ship goal support",
                "status": "active",
                "tokenBudget": 1000,
                "tokensUsed": 42,
                "timeUsedSeconds": 3
            }
        }),
    );
    assert_eq!(types(&events), vec!["goal.updated"]);
    match &events[0].payload {
        BerryEventPayload::GoalUpdated { goal } => {
            assert_eq!(goal.goal_id, "th-1");
            assert_eq!(goal.status, GoalStatus::Active);
            assert_eq!(goal.origin.as_deref(), Some("provider_native"));
            assert_eq!(goal.confidence.as_deref(), Some("strong"));
            assert_eq!(goal.tokens_used, Some(42));
            assert_eq!(goal.token_budget, Some(1000));
        }
        other => panic!("expected goal.updated, got {other:?}"),
    }
    // Duplicate update folded.
    assert!(
        codex(
            &mut state,
            "thread/goal/updated",
            json!({
                "threadId": "th-1",
                "goal": {"threadId": "th-1", "objective": "ship goal support", "status": "active",
                         "tokenBudget": 1000, "tokensUsed": 42, "timeUsedSeconds": 3}
            }),
        )
        .is_empty()
    );
    let cleared = codex(
        &mut state,
        "thread/goal/cleared",
        json!({"threadId": "th-1"}),
    );
    assert!(matches!(
        &cleared[0].payload,
        BerryEventPayload::GoalCleared { goal_id: Some(id), reason: Some(r) }
            if id == "th-1" && r == "goal_cleared"
    ));
    assert!(state.goal.current.is_none());
}

#[test]
fn codex_plan_removed_proposed_status_and_subagents() {
    let mut state = CodexTurnState::new("turn_cp");
    let removed = codex(
        &mut state,
        "turn/plan/updated",
        json!({"threadId": "th-1", "turnId": "turn-abc", "plan": []}),
    );
    assert!(matches!(
        &removed[0].payload,
        BerryEventPayload::PlanRemoved { plan_id } if plan_id == "codex-plan-turn_cp"
    ));
    let proposed = codex(
        &mut state,
        "item/completed",
        json!({"item": {"id": "plan-1", "type": "plan", "text": "  # Final plan \n"}}),
    );
    assert!(matches!(
        &proposed[0].payload,
        BerryEventPayload::PlanUpdated { plan }
            if plan.kind.as_deref() == Some("proposed_plan")
                && plan.status.as_deref() == Some("proposed")
                && plan.markdown.as_deref() == Some("# Final plan")
    ));

    let started = codex(
        &mut state,
        "item/started",
        json!({"item": {
            "id": "collab-1", "type": "collabAgentToolCall", "tool": "spawn_agent",
            "receiverThreadIds": ["agent-1"], "prompt": "investigate", "agentType": "explorer"
        }}),
    );
    assert!(matches!(
        &started[0].payload,
        BerryEventPayload::SubagentStarted { subagent }
            if subagent.agent_id == "agent-1" && subagent.driver.as_deref() == Some("codex")
    ));
    let completed = codex(
        &mut state,
        "item/completed",
        json!({"item": {
            "id": "collab-2", "type": "collabAgentToolCall", "tool": "wait_agent",
            "agentsStates": {"agent-1": {"status": "completed", "message": "found it"}}
        }}),
    );
    assert!(matches!(
        &completed[0].payload,
        BerryEventPayload::SubagentCompleted { subagent }
            if subagent.agent_id == "agent-1" && subagent.result.as_deref() == Some("found it")
    ));
    assert!(flush_codex_turn(&mut state).is_empty());
}

#[test]
fn codex_background_handoff_compaction_and_retry_resolution() {
    let mut state = CodexTurnState::new("turn_cb");
    let _ = codex(
        &mut state,
        "turn/started",
        json!({"threadId": "th-1", "turn": {"id": "turn-abc"}}),
    );
    let _ = codex(
        &mut state,
        "item/started",
        json!({"item": {"id": "cmd-open", "type": "commandExecution", "command": "tail -f log"}}),
    );
    let retry = codex(
        &mut state,
        "error",
        json!({
            "error": {"message": "temporarily overloaded", "codexErrorInfo": "rateLimit"},
            "willRetry": true,
            "attempt": 2,
            "maxAttempts": 5,
            "retryAfterMs": 1500
        }),
    );
    // Codex names the cause (`codexErrorInfo: rateLimit`); its message calls
    // the server "overloaded". The cause is what the kind says.
    assert!(matches!(
        &retry[0].payload,
        BerryEventPayload::ErrorRetry { error: Some(e), attempt: Some(2), max_attempts: Some(5), retry_after_ms: Some(1500) }
            if e.id == "codex-error-turn_cb" && e.kind == "rate_limit" && e.code.as_deref() == Some("rateLimit")
    ));
    let compact = codex(
        &mut state,
        "item/completed",
        json!({"item": {
            "id": "compact-1", "type": "contextCompaction",
            "summary": "kept decisions", "pre_tokens": 500, "post_tokens": 80
        }}),
    );
    assert_eq!(
        compact
            .iter()
            .map(|e| e.payload.type_name())
            .collect::<Vec<_>>(),
        vec!["context.compaction.summary", "context.compaction.completed"]
    );
    // turn/completed while cmd-open is still in progress hands it off to a
    // background task and resolves the retry error.
    let completed = codex(
        &mut state,
        "turn/completed",
        json!({"threadId": "th-1", "turn": {"id": "turn-abc", "status": "Completed"}}),
    );
    let names = completed
        .iter()
        .map(|e| e.payload.type_name())
        .collect::<Vec<_>>();
    assert_eq!(names, vec!["error.resolved", "background.started"]);
    match &completed[1].payload {
        BerryEventPayload::BackgroundStarted { task } => {
            assert_eq!(task.task_id, "cmd-open");
            assert_eq!(task.kind, "command");
            assert_eq!(task.provenance.as_deref(), Some("adapter_handoff"));
            assert_eq!(task.confidence.as_deref(), Some("weak"));
        }
        other => panic!("expected background.started, got {other:?}"),
    }
    let flushed = flush_codex_turn(&mut state);
    assert_eq!(
        flushed
            .iter()
            .map(|e| e.payload.type_name())
            .collect::<Vec<_>>(),
        vec!["background.lost"]
    );

    // Explicit background command finishes with item/completed.
    let mut bg = CodexTurnState::new("turn_cb2");
    let _ = codex(
        &mut bg,
        "item/started",
        json!({"item": {
            "id": "bg-cmd", "type": "commandExecution", "command": "sleep 5",
            "background": true
        }}),
    );
    assert!(
        bg.background
            .tasks
            .get("bg-cmd")
            .is_some_and(|t| t.status == "running")
    );
    let finished = codex(
        &mut bg,
        "item/completed",
        json!({"item": {
            "id": "bg-cmd", "type": "commandExecution",
            "exitCode": 0, "status": "completed"
        }}),
    );
    assert!(finished.iter().any(|e| matches!(
        &e.payload,
        BerryEventPayload::BackgroundFinished { task }
            if task.task_id == "bg-cmd" && task.status == "completed"
    )));
}

#[test]
fn pi_retry_notice_compaction_goal_subagent_background() {
    let mut state = PiTurnState::new("turn_pi");
    state.session_id = Some("sess-pi".into());
    let mut events = pi(
        &mut state,
        json!({
            "type": "auto_retry_start", "attempt": 1, "maxAttempts": 3,
            "delayMs": 100, "errorMessage": "429 Too Many Requests"
        }),
    );
    events.extend(pi(
        &mut state,
        json!({"type": "auto_retry_end", "success": true, "attempt": 1}),
    ));
    events.extend(pi(
        &mut state,
        json!({
            "type": "extension_ui_request", "id": "n1", "method": "notify",
            "message": "Heads up", "notifyType": "warning"
        }),
    ));
    events.extend(pi(
        &mut state,
        json!({"type": "auto_retry_start", "attempt": 1, "maxAttempts": 3, "delayMs": 100, "errorMessage": "429"}),
    ));
    events.extend(pi(
        &mut state,
        json!({"type": "summarization_retry_scheduled", "attempt": 1, "maxAttempts": 2, "errorMessage": "boom"}),
    ));
    assert!(events.iter().any(|e| matches!(
        &e.payload,
        BerryEventPayload::ErrorRetry { error: Some(err), .. }
            if err.id == "pi-error-turn_pi" && err.kind == "rate_limit"
    )));
    assert!(events.iter().any(|e| matches!(
        &e.payload,
        BerryEventPayload::ErrorResolved { error_id: Some(id) } if id == "pi-error-turn_pi"
    )));
    assert!(events.iter().any(|e| matches!(
        &e.payload,
        BerryEventPayload::Notice { severity: Some(s), message: Some(m), .. }
            if s == "warning" && m == "Heads up"
    )));
    assert!(events.iter().any(|e| matches!(
        &e.payload,
        BerryEventPayload::Notice { message: Some(m), .. }
            if m == "Summary retry scheduled (attempt 1/2): boom"
    )));

    // Goal, subagent, background tool projections.
    let mut tool_events = pi(
        &mut state,
        json!({"type": "tool_execution_start", "toolCallId": "goal-1", "toolName": "create_goal", "args": {"objective": "ship"}}),
    );
    tool_events.extend(pi(
        &mut state,
        json!({
            "type": "tool_execution_end", "toolCallId": "goal-1", "toolName": "create_goal",
            "result": {"content": [{"type": "text", "text": "{\"goal\":{\"objective\":\"ship\",\"status\":\"active\"}}"}]},
            "isError": false
        }),
    ));
    assert!(tool_events.iter().any(|e| matches!(
        &e.payload,
        BerryEventPayload::GoalUpdated { goal } if goal.objective == "ship"
    )));

    let mut sub_events = pi(
        &mut state,
        json!({"type": "tool_execution_start", "toolCallId": "task-1", "toolName": "task", "args": {"description": "Explore", "prompt": "find it", "subagent_type": "Explore"}}),
    );
    sub_events.extend(pi(
        &mut state,
        json!({"type": "tool_execution_end", "toolCallId": "task-1", "toolName": "task", "result": "found it", "isError": false}),
    ));
    let sub_types: Vec<&str> = sub_events
        .iter()
        .map(|e| e.payload.type_name())
        .filter(|t| t.starts_with("subagent."))
        .collect();
    assert_eq!(sub_types, vec!["subagent.started", "subagent.completed"]);

    let _ = pi(
        &mut state,
        json!({"type": "tool_execution_start", "toolCallId": "bg-1", "toolName": "bash", "args": {"command": "sleep 10", "run_in_background": true}}),
    );
    let bg_end = pi(
        &mut state,
        json!({"type": "tool_execution_end", "toolCallId": "bg-1", "toolName": "bash", "result": "Command running in background with ID: pi_bg_1", "isError": false}),
    );
    assert!(bg_end.iter().any(|e| matches!(
        &e.payload,
        BerryEventPayload::BackgroundUpdated { task } if task.task_id == "pi_bg_1"
    )));
    let flushed = flush_pi_turn(&mut state);
    assert!(flushed.iter().any(|e| matches!(
        &e.payload,
        BerryEventPayload::BackgroundLost { task_id, .. } if task_id == "pi_bg_1"
    )));

    // Compaction summary + completion via the helper.
    let mut comp_state = PiTurnState::new("turn_pc");
    let _ = pi(
        &mut comp_state,
        json!({"type": "compaction_start", "reason": "manual"}),
    );
    let comp = pi(
        &mut comp_state,
        json!({"type": "compaction_end", "reason": "manual", "summary": "brief", "estimatedTokensAfter": 42}),
    );
    assert_eq!(
        comp.iter()
            .map(|e| e.payload.type_name())
            .collect::<Vec<_>>(),
        vec!["context.compaction.summary", "context.compaction.completed"]
    );
}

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

async fn run_acp_mock(flags: &[&str]) -> Vec<BerryEvent> {
    let mut command = vec![mock_agent_path()];
    command.extend(flags.iter().map(|s| s.to_string()));
    let adapter = AcpAdapter::new(command);
    let runner = TurnRunner::new("sess-acp", Arc::new(adapter));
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
    let mut ids = std::collections::HashSet::new();
    let mut last_seq = 0;
    for event in &events {
        assert!(ids.insert(event.event_id.clone()), "duplicate event_id");
        let seq = event.source_seq.expect("source_seq");
        assert!(seq > last_seq);
        last_seq = seq;
    }
    events
}

#[tokio::test]
async fn acp_mock_scenario_flags_project_all_axes() {
    let events = run_acp_mock(&[
        "--goal",
        "--workflow",
        "--background",
        "--subagent",
        "--plan-removed",
        "--compaction",
        "--notice",
        "--error",
        "--rate-limit",
    ])
    .await;
    let types: Vec<&str> = events.iter().map(|e| e.payload.type_name()).collect();
    for expected in [
        "goal.updated",
        "goal.cleared",
        "workflow.started",
        "workflow.updated",
        "workflow.completed",
        "background.started",
        "background.updated",
        "background.lost",
        "subagent.started",
        "subagent.completed",
        "plan.removed",
        "context.compaction.started",
        "context.compaction.summary",
        "context.compaction.completed",
        "notice",
        "error.occurred",
        "usage.rate_limit",
    ] {
        assert!(
            types.contains(&expected),
            "missing {expected}; got {types:?}"
        );
    }

    let goal = events
        .iter()
        .find_map(|e| match &e.payload {
            BerryEventPayload::GoalUpdated { goal } => Some(goal),
            _ => None,
        })
        .expect("goal.updated");
    assert_eq!(goal.goal_id, "thread-1");
    assert_eq!(goal.objective, "ship it");
    assert_eq!(goal.origin.as_deref(), Some("tool_result"));
    assert_eq!(goal.confidence.as_deref(), Some("weak"));
    assert_eq!(goal.tokens_used, Some(5));

    let workflow = events
        .iter()
        .find_map(|e| match &e.payload {
            BerryEventPayload::WorkflowCompleted { workflow } => Some(workflow),
            _ => None,
        })
        .expect("workflow.completed");
    assert_eq!(workflow.name.as_deref(), Some("demo"));
    assert_eq!(workflow.agents.len(), 1);
    assert_eq!(workflow.return_value.as_deref(), Some("{\"ok\":true}"));

    let subagent = events
        .iter()
        .find_map(|e| match &e.payload {
            BerryEventPayload::SubagentCompleted { subagent } if subagent.agent_id == "task-1" => {
                Some(subagent)
            }
            _ => None,
        })
        .expect("task subagent.completed");
    assert_eq!(subagent.driver.as_deref(), Some("acp"));
    // Workflow script agents also project onto subagent.* with workflowId set.
    let wf_agent = events
        .iter()
        .find_map(|e| match &e.payload {
            BerryEventPayload::SubagentCompleted { subagent }
                if subagent.agent_id == "wf-wf-1:worker" =>
            {
                Some(subagent)
            }
            _ => None,
        })
        .expect("workflow agent subagent.completed");
    assert_eq!(wf_agent.workflow_id.as_deref(), Some("wf-wf-1"));
    assert_eq!(wf_agent.title.as_deref(), Some("worker"));

    // What was lost from the background: the bash that exited, and — since
    // a background run is one record — the placeholder under the call id,
    // retired as the real id took over.
    let lost = events
        .iter()
        .filter_map(|e| match &e.payload {
            BerryEventPayload::BackgroundLost { task_id, reason } => {
                Some((task_id.clone(), reason.clone()))
            }
            _ => None,
        })
        .collect::<Vec<_>>();
    assert!(
        lost.contains(&("bash_9".to_string(), Some("process_exit".into()))),
        "the exited bash is lost: {lost:?}"
    );
    assert!(
        lost.contains(&("bg-1".to_string(), Some("promoted".into()))),
        "the placeholder a real id took over from is lost: {lost:?}"
    );
}

#[tokio::test]
async fn acp_mock_open_tool_handoff_marks_background_and_lost() {
    let events = run_acp_mock(&["--handoff"]).await;
    let started = events
        .iter()
        .find_map(|e| match &e.payload {
            BerryEventPayload::BackgroundStarted { task } if task.task_id == "open-1" => Some(task),
            _ => None,
        })
        .expect("background.started handoff");
    assert_eq!(started.kind, "command");
    assert_eq!(started.provenance.as_deref(), Some("adapter_handoff"));
    assert_eq!(started.confidence.as_deref(), Some("weak"));
    assert_eq!(started.awaited, Some(false));
    let lost = events.iter().find_map(|e| match &e.payload {
        BerryEventPayload::BackgroundLost { task_id, reason } if task_id == "open-1" => {
            Some(reason.clone())
        }
        _ => None,
    });
    assert_eq!(lost, Some(Some("process_exit".into())));
    // The open tool is also terminalized (no dangling tool card).
    assert!(events.iter().any(|e| matches!(
        &e.payload,
        BerryEventPayload::ToolStarted { tool }
            if tool.call_id == "open-1" && tool.status == ToolStatus::InProgress
    )));
}

#[test]
fn default_channels_for_new_event_families() {
    use berry_runner::default_channel;
    let goal = BerryEventPayload::GoalUpdated {
        goal: berry_protocol::GoalRecord::default(),
    };
    assert_eq!(default_channel(&goal), Channel::State);
    let snapshot = BerryEventPayload::BackgroundSnapshot { tasks: vec![] };
    assert_eq!(default_channel(&snapshot), Channel::State);
    let notice = BerryEventPayload::Notice {
        severity: None,
        title: None,
        description: None,
        message: None,
        code: None,
        source: None,
        data: None,
        in_transcript: None,
    };
    assert_eq!(default_channel(&notice), Channel::Transcript);
    let started = BerryEventPayload::WorkflowStarted {
        workflow: berry_protocol::WorkflowRecord::default(),
    };
    assert_eq!(default_channel(&started), Channel::Transcript);
    let sub = BerryEventPayload::SubagentStarted {
        subagent: SubagentRecord::default(),
    };
    assert_eq!(default_channel(&sub), Channel::Transcript);
    let comp = BerryEventPayload::CompactionStarted {
        compaction_id: None,
        trigger: None,
        tokens_before: None,

        context_window: None,
        model: None,
        provider: None,
        source_command_id: None,
    };
    assert_eq!(default_channel(&comp), Channel::Transcript);
    let err = BerryEventPayload::ErrorRetry {
        error: None,
        attempt: None,
        max_attempts: None,
        retry_after_ms: None,
    };
    assert_eq!(default_channel(&err), Channel::Transcript);
}

fn mock_bin(name: &str) -> String {
    // Cargo sets `CARGO_BIN_EXE_<name>` for integration tests: that path is
    // where the binary really landed (the CI build-dir layout differs from
    // `target/debug/<name>`). Fall back to the old lookup for a plain build.
    let built = match name {
        "berry-test-mock-agent" => option_env!("CARGO_BIN_EXE_berry-test-mock-agent"),
        "berry-test-mock-codex" => option_env!("CARGO_BIN_EXE_berry-test-mock-codex"),
        "berry-test-mock-pi" => option_env!("CARGO_BIN_EXE_berry-test-mock-pi"),
        _ => None,
    };
    if let Some(path) = built
        && std::path::Path::new(path).exists()
    {
        return path.to_string();
    }
    let exe = std::env::current_exe().expect("current exe");
    let deps = exe.parent().expect("deps dir");
    let debug = deps.parent().expect("debug dir");
    let candidate = debug.join(name);
    assert!(
        candidate.exists(),
        "mock binary not found at {} (run `cargo build --bins -p berry-runner` first)",
        candidate.display()
    );
    candidate.to_string_lossy().to_string()
}

async fn run_adapter_events(
    adapter: Arc<dyn berry_runner::AgentAdapter>,
    spec: &str,
) -> Vec<BerryEvent> {
    let _ = spec;
    let runner = TurnRunner::new("sess-mock", adapter);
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
    assert_eq!(outcome.outcome, "completed", "outcome: {outcome:?}");
    let events = events.lock().unwrap().clone();
    let mut ids = std::collections::HashSet::new();
    let mut last_seq = 0;
    for event in &events {
        assert!(ids.insert(event.event_id.clone()), "duplicate event_id");
        let seq = event.source_seq.expect("source_seq");
        assert!(seq > last_seq);
        last_seq = seq;
    }
    events
}

#[tokio::test]
async fn codex_mock_flags_run_end_to_end() {
    let spec = format!(
        "codex:{} --goal --background --subagent --compaction --retry",
        mock_bin("berry-test-mock-codex")
    );
    let adapter = CodexAdapter::from_spec(&spec).expect("codex spec");
    let events = run_adapter_events(Arc::new(adapter), &spec).await;
    let types: Vec<&str> = events.iter().map(|e| e.payload.type_name()).collect();
    for expected in [
        "goal.updated",
        "background.started",
        "background.lost",
        "subagent.started",
        "subagent.completed",
        "context.compaction.started",
        "context.compaction.summary",
        "context.compaction.completed",
        "error.retry",
        "error.resolved",
        "turn.ended",
    ] {
        assert!(
            types.contains(&expected),
            "missing {expected}; got {types:?}"
        );
    }
}

#[tokio::test]
async fn pi_mock_flags_run_end_to_end() {
    let spec = format!(
        "pi:{} --retry --notice --compaction --goal --subagent --background",
        mock_bin("berry-test-mock-pi")
    );
    let adapter = PiAdapter::from_spec(&spec).expect("pi spec");
    let events = run_adapter_events(Arc::new(adapter), &spec).await;
    let types: Vec<&str> = events.iter().map(|e| e.payload.type_name()).collect();
    for expected in [
        "error.retry",
        "error.resolved",
        "notice",
        "context.compaction.started",
        "context.compaction.summary",
        "context.compaction.completed",
        "goal.updated",
        "subagent.started",
        "subagent.completed",
        "background.started",
        "background.updated",
        "background.lost",
        "turn.ended",
    ] {
        assert!(
            types.contains(&expected),
            "missing {expected}; got {types:?}"
        );
    }
}

#[tokio::test]
async fn claude_adapter_extended_fixture_end_to_end() {
    let dir = std::env::temp_dir().join(format!(
        "berry-runner-claude-ext-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("fake-claude.sh");
    let script = r#"#!/bin/sh
cat <<'EOF'
{"type":"system","subtype":"init","session_id":"cc-ext"}
{"type":"active_goal","session_id":"cc-ext","value":{"condition":"ship feature","tokens_at_start":123,"set_at":1700000000}}
{"type":"system","subtype":"api_error","retryAttempt":1,"maxRetries":3,"error":{"message":"Overloaded"}}
{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","resetsAt":1234}}
{"type":"system","subtype":"status","status":"compacting"}
{"type":"system","subtype":"compact_boundary","compact_metadata":{"trigger":"auto","pre_tokens":900,"post_tokens":200},"summary":"brief summary"}
{"type":"assistant","message":{"content":[{"type":"tool_use","id":"todo-1","name":"TodoWrite","input":{"todos":[{"content":"step","status":"in_progress"}]}}]}}
{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"todo-1","content":"ok"}]}}
{"type":"assistant","message":{"content":[{"type":"tool_use","id":"wf-1","name":"workflow","input":{"meta":{"name":"demo","phases":[{"title":"Run"}]}}}]}}
{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"wf-1","content":"workflow \"demo\" completed (0 agents)"}]}}
{"type":"assistant","message":{"content":[{"type":"tool_use","id":"task-x","name":"Task","input":{"description":"sub","prompt":"do","subagent_type":"Explore"}}]}}
{"type":"assistant","parent_tool_use_id":"task-x","message":{"content":[{"type":"text","text":"hidden sidechain"},{"type":"tool_use","id":"side-x","name":"Read","input":{"file_path":"a"}}]}}
{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"task-x","content":"done"}]}}
{"type":"assistant","message":{"content":[{"type":"tool_use","id":"bash-bg","name":"Bash","input":{"command":"sleep 5","run_in_background":true}}]}}
{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"bash-bg","content":"Command running in background with ID: bash_x"}]}}
{"type":"system","subtype":"background_tasks_changed","tasks":[{"task_id":"bash_x","task_type":"local_bash","description":"sleep 5"}]}
{"type":"result","subtype":"success","is_error":false,"num_turns":1,"stop_reason":"end_turn"}
EOF
"#;
    std::fs::write(&path, script).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut perms = std::fs::metadata(&path).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&path, perms).unwrap();
    }
    let adapter = ClaudeAdapter::from_spec(&format!("claude:{}", path.display()));
    let events = run_adapter_events(Arc::new(adapter), "claude").await;
    let _ = std::fs::remove_dir_all(&dir);
    let types: Vec<&str> = events.iter().map(|e| e.payload.type_name()).collect();
    for expected in [
        "goal.updated",
        "error.retry",
        "error.resolved",
        "usage.rate_limit",
        "context.compaction.started",
        "context.compaction.summary",
        "context.compaction.completed",
        "plan.updated",
        "workflow.started",
        "workflow.completed",
        "background.started",
        "background.updated",
        "background.snapshot",
        "background.lost",
        "turn.ended",
    ] {
        assert!(
            types.contains(&expected),
            "missing {expected}; got {types:?}"
        );
    }
    let goal = events
        .iter()
        .find_map(|e| match &e.payload {
            BerryEventPayload::GoalUpdated { goal } => Some(goal),
            _ => None,
        })
        .expect("goal.updated");
    assert_eq!(goal.goal_id, "cc-ext");
    assert_eq!(goal.tokens_used, None);
    assert!(types.contains(&"subagent.started"));
    assert!(types.contains(&"subagent.completed"));
    let side_event = events
        .iter()
        .find(|e| {
            matches!(
                &e.payload,
                BerryEventPayload::ToolStarted { tool } if tool.call_id == "side-x"
            )
        })
        .expect("sidechain tool event");
    assert_eq!(side_event.source.agent_id.as_deref(), Some("task-x"));
    assert!(!events.iter().any(|e| matches!(
        &e.payload,
        BerryEventPayload::MessageDelta { delta, .. } if delta == "hidden sidechain"
    )));
}

#[test]
fn claude_role_wrapped_background_snapshot_is_tolerated() {
    let mut state = ClaudeTurnState::new("turn_rw");
    let wrapped = json!({
        "role": "agent",
        "content": {"type": "output", "data": {
            "type": "system", "subtype": "background_tasks_changed",
            "tasks": [{"task_id": "bash_w", "task_type": "local_bash", "description": "wrapped"}]
        }}
    });
    let events = parse_claude_lines(&mut state, &[wrapped]);
    assert_eq!(types(&events), vec!["background.snapshot"]);
    match &events[0].payload {
        BerryEventPayload::BackgroundSnapshot { tasks } => {
            assert_eq!(tasks.len(), 1);
            assert_eq!(tasks[0].task_id, "bash_w");
        }
        other => panic!("expected background.snapshot, got {other:?}"),
    }
}

#[test]
fn codex_raw_response_item_spawns_and_finishes_subagent() {
    let mut state = CodexTurnState::new("turn_raw");
    let started = codex(
        &mut state,
        "rawResponseItem/completed",
        json!({"item": {
            "type": "function_call",
            "call_id": "call-spawn-1",
            "name": "spawn_agent",
            "namespace": "collaboration",
            "arguments": "{\"task_name\":\"explorer\",\"message\":\"look around\",\"agent_type\":\"explorer\"}"
        }}),
    );
    assert_eq!(types(&started), vec!["subagent.started"]);
    match &started[0].payload {
        BerryEventPayload::SubagentStarted { subagent } => {
            assert_eq!(subagent.agent_id, "call-spawn-1");
            assert_eq!(subagent.title.as_deref(), Some("explorer"));
            assert_eq!(subagent.prompt.as_deref(), Some("look around"));
            assert_eq!(subagent.driver.as_deref(), Some("codex"));
        }
        other => panic!("expected subagent.started, got {other:?}"),
    }
    let finished = codex(
        &mut state,
        "rawResponseItem/completed",
        json!({"item": {
            "type": "function_call_output",
            "call_id": "call-spawn-1",
            "output": "all done"
        }}),
    );
    assert_eq!(types(&finished), vec!["subagent.completed"]);
    assert!(matches!(
        &finished[0].payload,
        BerryEventPayload::SubagentCompleted { subagent }
            if subagent.result.as_deref() == Some("all done")
    ));
}
