use berry_protocol::{BerryEventPayload, ToolKind, ToolStatus};
use berry_runner::codex::{
    CodexApprovalMethod, CodexTurnState, build_codex_permission_record, codex_approval_method,
    codex_approval_response, parse_codex_notification,
};
use serde_json::{Value, json};

fn parse(
    method: &str,
    params: Value,
    state: &mut CodexTurnState,
) -> Vec<berry_runner::AdapterEvent> {
    parse_codex_notification(method, &params, state)
}

#[test]
fn error_info_objects_carry_code_status_and_details() {
    let mut state = CodexTurnState::new("turn_err");
    let events = parse(
        "turn/completed",
        json!({
            "threadId": "th-1",
            "turn": {
                "id": "t1",
                "status": "failed",
                "error": {
                    "message": "upstream connection failed",
                    "additionalDetails": "retry later",
                    "codexErrorInfo": {"httpConnectionFailed": {"httpStatusCode": 503}}
                },
                "durationMs": 1234
            }
        }),
        &mut state,
    );
    let error = events
        .iter()
        .find_map(|e| match &e.payload {
            BerryEventPayload::ErrorOccurred { error } => Some(error.clone()),
            _ => None,
        })
        .expect("error.occurred");
    assert_eq!(error.code.as_deref(), Some("httpConnectionFailed"));
    assert_eq!(error.http_status_code, Some(503));
    assert_eq!(error.additional_details.as_deref(), Some("retry later"));
    assert_eq!(error.origin.as_deref(), Some("httpConnectionFailed"));
    assert_eq!(error.source.as_deref(), Some("codex"));
    assert!(
        events
            .iter()
            .any(|e| matches!(e.payload, BerryEventPayload::TurnUpdated { .. }))
    );
}

#[test]
fn approval_methods_records_and_responses() {
    assert_eq!(
        codex_approval_method("item/commandExecution/requestApproval"),
        Some(CodexApprovalMethod::CommandExecution)
    );
    assert_eq!(
        codex_approval_method("item/fileChange/requestApproval"),
        Some(CodexApprovalMethod::FileChange)
    );
    assert_eq!(
        codex_approval_method("item/permissions/requestApproval"),
        Some(CodexApprovalMethod::Permissions)
    );
    assert!(codex_approval_method("item/tool/requestUserInput").is_none());

    let command_params = json!({
        "threadId": "th-1",
        "turnId": "t1",
        "itemId": "cmd-1",
        "approvalId": "appr-1",
        "kind": "command",
        "command": "rm -rf build",
        "cwd": "/tmp/repo",
        "environmentId": "env-1",
        "reason": "needs write access",
        "commandActions": [{"type": "unknown", "command": "rm -rf build"}],
        "proposedExecpolicyAmendment": ["rm", "-rf"],
        "startedAtMs": 1000
    });
    let record = build_codex_permission_record(
        CodexApprovalMethod::CommandExecution,
        "perm-1".into(),
        "sess-1".into(),
        "turn_1".into(),
        &command_params,
    );
    assert_eq!(record.kind.as_deref(), Some("approval"));
    assert_eq!(record.tool_call_id.as_deref(), Some("cmd-1"));
    assert_eq!(record.approval_id.as_deref(), Some("appr-1"));
    assert_eq!(record.environment_id.as_deref(), Some("env-1"));
    assert_eq!(record.title.as_deref(), Some("Run command"));
    assert_eq!(record.description.as_deref(), Some("needs write access"));
    assert_eq!(record.token_or_request(), Some("perm-1"));
    let ids: Vec<&str> = record
        .options
        .iter()
        .map(|option| option.option_id.as_str())
        .collect();
    assert!(ids.contains(&"accept"));
    assert!(ids.contains(&"accept_for_session"));
    assert!(ids.contains(&"accept_with_execpolicy_amendment"));
    assert!(ids.contains(&"decline"));
    assert!(ids.contains(&"cancel"));
    let pos = |id: &str| ids.iter().position(|x| *x == id).unwrap();
    assert!(
        pos("accept_for_session") < pos("accept_with_execpolicy_amendment"),
        "accept_for_session stays the first allow_always option"
    );
    // Amendment params missing: the decision falls back to a once-only accept.
    assert_eq!(
        codex_approval_response(
            CodexApprovalMethod::CommandExecution,
            Some("accept_with_execpolicy_amendment"),
            &json!({"threadId": "th-1", "turnId": "t1", "command": "ls"})
        ),
        json!({"decision": "accept"})
    );
    // Multiple network amendments only apply as one explicit host rule; a
    // multi-amendment proposal is not offered and falls back to accept when
    // answered directly.
    assert_eq!(
        codex_approval_response(
            CodexApprovalMethod::CommandExecution,
            Some("apply_network_policy_amendment"),
            &json!({"proposedNetworkPolicyAmendments": [
                {"action": "allow", "host": "a.example"},
                {"action": "allow", "host": "b.example"}
            ]})
        ),
        json!({"decision": "accept"})
    );
    assert_eq!(
        codex_approval_response(
            CodexApprovalMethod::CommandExecution,
            Some("accept"),
            &command_params
        ),
        json!({"decision": "accept"})
    );
    assert_eq!(
        codex_approval_response(
            CodexApprovalMethod::CommandExecution,
            Some("accept_for_session"),
            &command_params
        ),
        json!({"decision": "acceptForSession"})
    );
    let amended = codex_approval_response(
        CodexApprovalMethod::CommandExecution,
        Some("accept_with_execpolicy_amendment"),
        &command_params,
    );
    assert_eq!(
        amended["decision"]["acceptWithExecpolicyAmendment"]["execpolicy_amendment"],
        json!(["rm", "-rf"])
    );
    assert_eq!(
        codex_approval_response(CodexApprovalMethod::CommandExecution, None, &command_params),
        json!({"decision": "cancel"})
    );

    let permissions_params = json!({
        "itemId": "perm-item",
        "permissions": {"network": {"enabled": true}},
        "cwd": "/tmp",
        "reason": "network access"
    });
    let record = build_codex_permission_record(
        CodexApprovalMethod::Permissions,
        "perm-2".into(),
        "sess-1".into(),
        "turn_1".into(),
        &permissions_params,
    );
    assert_eq!(
        record.permissions,
        Some(json!({"network": {"enabled": true}}))
    );
    assert_eq!(
        codex_approval_response(
            CodexApprovalMethod::Permissions,
            Some("accept_session"),
            &permissions_params
        ),
        json!({"permissions": {"network": {"enabled": true}}, "scope": "session"})
    );
    assert_eq!(
        codex_approval_response(
            CodexApprovalMethod::Permissions,
            Some("decline"),
            &permissions_params
        ),
        json!({"permissions": {}, "scope": "turn"})
    );

    let file_record = build_codex_permission_record(
        CodexApprovalMethod::FileChange,
        "perm-3".into(),
        "sess-1".into(),
        "turn_1".into(),
        &json!({"itemId": "file-1", "reason": "write", "grantRoot": "/tmp"}),
    );
    assert_eq!(file_record.title.as_deref(), Some("Apply file changes"));
    assert_eq!(
        codex_approval_response(
            CodexApprovalMethod::FileChange,
            Some("accept_for_session"),
            &json!({})
        ),
        json!({"decision": "acceptForSession"})
    );
}

trait RecordExt {
    fn token_or_request(&self) -> Option<&str>;
}
impl RecordExt for berry_protocol::PermissionRequestRecord {
    fn token_or_request(&self) -> Option<&str> {
        Some(self.request_id.as_str())
    }
}

#[test]
fn reasoning_completed_reads_summary_and_content_arrays() {
    let mut state = CodexTurnState::new("turn_r");
    let events = parse(
        "item/completed",
        json!({
            "threadId": "th-1",
            "item": {
                "type": "reasoning",
                "id": "rs-1",
                "summary": ["First thought", "Second thought"],
                "content": ["raw content"]
            }
        }),
        &mut state,
    );
    let final_text = events
        .iter()
        .find_map(|e| match &e.payload {
            BerryEventPayload::ThinkingSettled { final_text, .. } => Some(final_text.clone()),
            _ => None,
        })
        .expect("thinking.settled");
    assert_eq!(final_text, "First thought\nSecond thought");
}

#[test]
fn ignored_item_variants_map_to_unified_events() {
    let mut state = CodexTurnState::new("turn_items");

    let web = parse(
        "item/completed",
        json!({
            "threadId": "th-1",
            "item": {
                "type": "webSearch",
                "id": "ws-1",
                "query": "rust async",
                "action": {"type": "search", "query": "rust async"},
                "results": [{"title": "Tokio"}]
            }
        }),
        &mut state,
    );
    let web_tool = web
        .iter()
        .find_map(|e| match &e.payload {
            BerryEventPayload::ToolCompleted { tool } => Some(tool.clone()),
            _ => None,
        })
        .expect("web search tool.completed");
    assert_eq!(web_tool.kind, ToolKind::Search);
    assert_eq!(web_tool.name.as_deref(), Some("web_search"));
    assert_eq!(web_tool.output, Some(json!([{"title": "Tokio"}])));

    let image = parse(
        "item/completed",
        json!({"threadId": "th-1", "item": {"type": "imageView", "id": "iv-1", "path": "/tmp/a.png"}}),
        &mut state,
    );
    assert!(image.iter().any(|e| matches!(
        &e.payload,
        BerryEventPayload::ArtifactImage { image_id, path: Some(path), status: Some(status), .. }
            if image_id == "iv-1" && path == "/tmp/a.png" && status == "viewed"
    )));

    let generated = parse(
        "item/completed",
        json!({
            "threadId": "th-1",
            "item": {
                "type": "imageGeneration",
                "id": "ig-1",
                "status": "completed",
                "savedPath": "/tmp/out.png",
                "revisedPrompt": "a cat"
            }
        }),
        &mut state,
    );
    assert!(generated.iter().any(|e| matches!(
        &e.payload,
        BerryEventPayload::ArtifactImage { path: Some(path), mime_type: Some(mime), .. }
            if path == "/tmp/out.png" && mime == "image/png"
    )));

    let dynamic_started = parse(
        "item/started",
        json!({
            "threadId": "th-1",
            "item": {
                "type": "dynamicToolCall",
                "id": "dyn-1",
                "namespace": "berry",
                "tool": "send_message",
                "arguments": {"text": "hi"},
                "status": "inProgress"
            }
        }),
        &mut state,
    );
    let started_tool = dynamic_started
        .iter()
        .find_map(|e| match &e.payload {
            BerryEventPayload::ToolStarted { tool } => Some(tool.clone()),
            _ => None,
        })
        .expect("dynamic tool.started");
    assert_eq!(started_tool.name.as_deref(), Some("berry.send_message"));
    assert_eq!(started_tool.namespace.as_deref(), Some("berry"));
    let dynamic_done = parse(
        "item/completed",
        json!({
            "threadId": "th-1",
            "item": {
                "type": "dynamicToolCall",
                "id": "dyn-1",
                "status": "completed",
                "success": true,
                "contentItems": [{"type": "inputText", "text": "ok"}],
                "durationMs": 12
            }
        }),
        &mut state,
    );
    assert!(dynamic_done.iter().any(|e| matches!(
        &e.payload,
        BerryEventPayload::ToolCompleted { tool }
            if tool.status == ToolStatus::Completed && tool.duration_ms == Some(12)
                && tool.output.is_some()
    )));

    let activity = parse(
        "item/started",
        json!({
            "threadId": "th-1",
            "item": {
                "type": "subAgentActivity",
                "id": "act-1",
                "kind": "started",
                "agentThreadId": "agent-9",
                "agentPath": "/root/agent-9"
            }
        }),
        &mut state,
    );
    assert!(activity.iter().any(|e| matches!(
        &e.payload,
        BerryEventPayload::SubagentStarted { subagent }
            if subagent.agent_id == "agent-9" && subagent.agent_path.as_deref() == Some("/root/agent-9")
    )));
    let activity_done = parse(
        "item/completed",
        json!({
            "threadId": "th-1",
            "item": {"type": "subAgentActivity", "id": "act-1", "kind": "completed", "agentThreadId": "agent-9", "summary": "done"}
        }),
        &mut state,
    );
    assert!(activity_done.iter().any(|e| matches!(
        &e.payload,
        BerryEventPayload::SubagentCompleted { subagent }
            if subagent.agent_id == "agent-9" && subagent.result.as_deref() == Some("done")
    )));
}

#[test]
fn thread_notifications_map_title_settings_notices_and_status() {
    let mut state = CodexTurnState::new("turn_th");
    let renamed = parse(
        "thread/name/updated",
        json!({"threadId": "th-1", "threadName": "Refactor auth"}),
        &mut state,
    );
    assert!(renamed.iter().any(|e| matches!(
        &e.payload,
        BerryEventPayload::SessionTitleChanged { title, ..} if title == "Refactor auth"
    )));

    let settings = parse(
        "thread/settings/updated",
        json!({
            "threadId": "th-1",
            "threadSettings": {
                "model": "gpt-5.5",
                "effort": "high",
                "modelProvider": "openai",
                "approvalPolicy": "on-request",
                "approvalsReviewer": "auto_review",
                "sandboxPolicy": {"type": "workspaceWrite"},
                "collaborationMode": {"mode": "plan", "settings": {"model": "gpt-5.5"}},
                "cwd": "/tmp/w"
            }
        }),
        &mut state,
    );
    let config = settings
        .iter()
        .find_map(|e| match &e.payload {
            BerryEventPayload::SessionConfigChanged { config } => Some(config.clone()),
            _ => None,
        })
        .expect("config changed");
    assert_eq!(config.model.as_deref(), Some("gpt-5.5"));
    assert_eq!(config.reasoning_effort.as_deref(), Some("high"));
    assert_eq!(config.approval_policy.as_deref(), Some("on-request"));
    assert_eq!(config.sandbox_mode.as_deref(), Some("workspaceWrite"));
    assert_eq!(config.interaction_mode.as_deref(), Some("plan"));
    assert_eq!(
        config.extra.get("approvalsReviewer"),
        Some(&json!("auto_review"))
    );

    for (method, params) in [
        (
            "configWarning",
            json!({"summary": "bad config", "details": "ignored key"}),
        ),
        (
            "deprecationNotice",
            json!({"summary": "deprecated", "details": "use new thing"}),
        ),
        ("warning", json!({"message": "careful"})),
        ("guardianWarning", json!({"message": "watch out"})),
    ] {
        let events = parse(method, params, &mut state);
        assert!(
            events
                .iter()
                .any(|e| matches!(e.payload, BerryEventPayload::Notice { .. })),
            "{method}"
        );
    }

    let rerouted = parse(
        "model/rerouted",
        json!({"threadId": "th-1", "turnId": "t1", "fromModel": "gpt-5", "toModel": "gpt-5.5", "reason": "capacity"}),
        &mut state,
    );
    assert!(rerouted.iter().any(|e| matches!(
        &e.payload,
        BerryEventPayload::SessionConfigChanged { config }
            if config.model.as_deref() == Some("gpt-5.5")
                && config.previous_model.as_deref() == Some("gpt-5")
    )));
    assert_eq!(state.model.as_deref(), Some("gpt-5.5"));

    let waiting = parse(
        "thread/status/changed",
        json!({"threadId": "th-1", "status": {"type": "active", "activeFlags": ["waitingOnApproval"]}}),
        &mut state,
    );
    assert!(waiting.iter().any(|e| matches!(
        &e.payload,
        BerryEventPayload::SessionStateChanged { state } if state == "waiting"
    )));
}

#[test]
fn usage_total_rate_limit_and_patch_updates() {
    let mut state = CodexTurnState::new("turn_u");
    let usage_events = parse(
        "thread/tokenUsage/updated",
        json!({
            "threadId": "th-1",
            "turnId": "t1",
            "tokenUsage": {
                "total": {
                    "inputTokens": 1000,
                    "cachedInputTokens": 600,
                    "cacheWriteInputTokens": 50,
                    "outputTokens": 200,
                    "reasoningOutputTokens": 30,
                    "totalTokens": 1200
                },
                "last": {
                    "inputTokens": 100,
                    "cachedInputTokens": 40,
                    "outputTokens": 20,
                    "reasoningOutputTokens": 5,
                    "totalTokens": 120
                },
                "modelContextWindow": 400000
            }
        }),
        &mut state,
    );
    let usage = usage_events
        .iter()
        .find_map(|e| match &e.payload {
            BerryEventPayload::UsageUpdated { usage } => Some(usage.clone()),
            _ => None,
        })
        .expect("usage.updated");
    assert_eq!(usage.input_tokens, 100);
    assert_eq!(usage.output_tokens, 20);
    assert_eq!(usage.context_window, Some(400000));
    assert_eq!(usage.basis.as_deref(), Some("last_call"));
    assert_eq!(usage.estimated, Some(false));
    let cumulative = usage.cumulative.expect("cumulative total");
    assert_eq!(cumulative.input_tokens, 1000);
    assert_eq!(cumulative.cached_input_tokens, Some(600));
    assert_eq!(cumulative.cache_write_input_tokens, Some(50));
    assert_eq!(cumulative.reasoning_output_tokens, Some(30));
    assert_eq!(cumulative.total_tokens, Some(1200));

    let rate_events = parse(
        "account/rateLimits/updated",
        json!({
            "rateLimits": {
                "limitId": "codex",
                "planType": "plus",
                "primary": {"usedPercent": 42.0, "windowDurationMins": 300, "resetsAt": 1700000000},
                "secondary": null,
                "credits": {"hasCredits": true, "unlimited": false, "balance": "12.5"},
                "spendControlReached": false
            }
        }),
        &mut state,
    );
    let info = rate_events
        .iter()
        .find_map(|e| match &e.payload {
            BerryEventPayload::UsageRateLimit { info } => {
                Some(serde_json::to_value(info).expect("rate limit json"))
            }
            _ => None,
        })
        .expect("usage.rate_limit");
    assert_eq!(info["limitType"], "codex");
    assert_eq!(info["planType"], "plus");
    assert_eq!(info["utilization"], 0.42);
    assert_eq!(info["resetsAt"], 1_700_000_000_000_i64);
    assert!(info.get("rateLimits").is_some(), "raw payload preserved");
    assert_eq!(info["credits"]["balance"], "12.5");

    // Patch updates and progress enrich the open tool record.
    let _ = parse(
        "item/started",
        json!({
            "threadId": "th-1",
            "item": {"type": "fileChange", "id": "fc-1", "status": "inProgress", "changes": [{"path": "a.rs", "kind": {"type": "update"}, "diff": "@@ -1 +1 @@"}]}
        }),
        &mut state,
    );
    let patched = parse(
        "item/fileChange/patchUpdated",
        json!({
            "threadId": "th-1",
            "itemId": "fc-1",
            "changes": [{"path": "a.rs", "kind": {"type": "update", "move_path": "b.rs"}, "diff": "@@ -1 +2 @@"}]
        }),
        &mut state,
    );
    let diff_tool = patched
        .iter()
        .find_map(|e| match &e.payload {
            BerryEventPayload::ToolDiff { tool } => Some(tool.clone()),
            _ => None,
        })
        .expect("tool.diff");
    let change = &diff_tool.changes.as_ref().unwrap()[0];
    assert_eq!(change.move_path.as_deref(), Some("b.rs"));
    assert_eq!(change.diff.as_deref(), Some("@@ -1 +2 @@"));

    let _ = parse(
        "item/started",
        json!({"threadId": "th-1", "item": {"type": "mcpToolCall", "id": "mcp-1", "server": "docs", "tool": "search", "arguments": {}}}),
        &mut state,
    );
    let progress = parse(
        "item/mcpToolCall/progress",
        json!({"threadId": "th-1", "itemId": "mcp-1", "message": "searching"}),
        &mut state,
    );
    assert!(progress.iter().any(|e| matches!(
        &e.payload,
        BerryEventPayload::ToolUpdated { tool } if tool.progress == Some(json!({"message": "searching"}))
    )));
    let terminal = parse(
        "item/commandExecution/terminalInteraction",
        json!({"threadId": "th-1", "itemId": "mcp-1", "processId": "77", "stdin": "yes\n"}),
        &mut state,
    );
    assert!(terminal.iter().any(|e| matches!(
        &e.payload,
        BerryEventPayload::ToolUpdated { tool }
            if tool.process_id.as_deref() == Some("77")
                && tool.progress.as_ref().and_then(|p| p.get("stdin")).and_then(|v| v.as_str()) == Some("yes\n")
    )));
}

#[test]
fn compaction_pairs_and_sets_compacting_terminal() {
    let mut state = CodexTurnState::new("turn_c");
    state.compacting = true;
    let events = parse(
        "thread/compacted",
        json!({"threadId": "th-1", "turnId": "t9"}),
        &mut state,
    );
    let types: Vec<&str> = events.iter().map(|e| e.payload.type_name()).collect();
    assert_eq!(
        types,
        vec!["context.compaction.started", "context.compaction.completed"]
    );
    let ids: Vec<String> = events
        .iter()
        .filter_map(|e| match &e.payload {
            BerryEventPayload::CompactionStarted { compaction_id, .. }
            | BerryEventPayload::CompactionCompleted { compaction_id, .. } => compaction_id.clone(),
            _ => None,
        })
        .collect();
    assert_eq!(ids, vec!["th-1:t9".to_string(), "th-1:t9".to_string()]);
    assert!(state.terminal, "compacting turn ends on the notification");
}

#[test]
fn plan_explanation_is_preserved() {
    let mut state = CodexTurnState::new("turn_p");
    let events = parse(
        "turn/plan/updated",
        json!({
            "threadId": "th-1",
            "explanation": "two steps left",
            "plan": [{"step": "do a", "status": "inProgress"}, {"step": "do b", "status": "pending"}]
        }),
        &mut state,
    );
    let plan = events
        .iter()
        .find_map(|e| match &e.payload {
            BerryEventPayload::PlanUpdated { plan } => Some(plan.clone()),
            _ => None,
        })
        .expect("plan.updated");
    assert_eq!(plan.explanation.as_deref(), Some("two steps left"));
}

#[test]
fn a_foreign_thread_cannot_end_or_mutate_the_main_turn() {
    let mut state = CodexTurnState::new("turn_main");
    state.thread_id = Some("th-main".into());
    state.native_turn_id = Some("t-main".into());

    let child_start = parse(
        "item/started",
        json!({
            "threadId": "th-child",
            "turnId": "t-child",
            "item": {"id": "child-cmd", "type": "commandExecution", "command": "rm -rf /tmp/x"}
        }),
        &mut state,
    );
    assert!(
        child_start.is_empty(),
        "child item must not touch main tools"
    );
    assert!(state.tools.is_empty());

    let child_done = parse(
        "turn/completed",
        json!({
            "threadId": "th-child",
            "turn": {"id": "t-child", "status": "failed", "error": {"message": "child failed"}}
        }),
        &mut state,
    );
    assert!(
        child_done.is_empty(),
        "child turn/completed must be ignored"
    );
    assert!(!state.terminal, "main turn stays running");
    assert_eq!(state.outcome, None);

    // A stale turn from the same thread does not complete the current turn.
    let stale_turn = parse(
        "turn/completed",
        json!({
            "threadId": "th-main",
            "turn": {"id": "t-old", "status": "completed"}
        }),
        &mut state,
    );
    assert!(stale_turn.is_empty());
    assert!(!state.terminal);

    let _main_done = parse(
        "turn/completed",
        json!({
            "threadId": "th-main",
            "turn": {"id": "t-main", "status": "completed"}
        }),
        &mut state,
    );
    assert!(state.terminal);
    assert_eq!(state.outcome.as_deref(), Some("completed"));
}

#[test]
fn a_compacting_turn_sets_a_completed_compact_outcome() {
    let mut state = CodexTurnState::new("turn_c2");
    state.compacting = true;
    let _ = parse(
        "thread/compacted",
        json!({"threadId": "th-1", "turnId": "t9"}),
        &mut state,
    );
    assert!(state.terminal);
    let outcome = berry_runner::codex::outcome_from_state(&state);
    assert_eq!(outcome.outcome, "completed");
    assert_eq!(outcome.stop_reason.as_deref(), Some("compact"));

    let mut state = CodexTurnState::new("turn_c3");
    state.compacting = true;
    let _ = parse(
        "item/completed",
        json!({
            "threadId": "th-1",
            "turnId": "t9",
            "item": {"id": "compact-1", "type": "contextCompaction", "status": "completed"}
        }),
        &mut state,
    );
    assert!(state.terminal);
    let outcome = berry_runner::codex::outcome_from_state(&state);
    assert_eq!(outcome.outcome, "completed");
    assert_eq!(outcome.stop_reason.as_deref(), Some("compact"));
}
