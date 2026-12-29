//! Claude CLI control-protocol permission & AskUserQuestion wire parsing and
//! response builders (extracted from `claude.rs` under Berry 2.0 Wave 3).

use std::collections::HashMap;

use berry_protocol::{PermissionOption, PermissionRequestRecord, QuestionRecord};
use serde_json::{Value, json};

fn str_at<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(Value::as_str)
}

/// One Claude CLI control-protocol `can_use_tool` request.
#[derive(Debug, Clone)]
pub struct ClaudeToolPermissionRequest {
    pub request_id: String,
    pub tool_name: String,
    pub input: Value,
    pub tool_use_id: Option<String>,
    pub permission_suggestions: Option<Value>,
    pub blocked_path: Option<String>,
    pub decision_reason: Option<String>,
    pub decision_reason_type: Option<String>,
    /// The CLI's own wording of what the ask is for.
    pub description: Option<String>,
    /// Human name of the tool when the CLI sends one (title over the raw name).
    pub display_name: Option<String>,
    /// The agent the ask came from (a subagent of the turn, when one asks).
    pub agent_id: Option<String>,
}

/// Parse a `control_request{request:{subtype:"can_use_tool",...}}` frame.
pub fn parse_claude_tool_permission(frame: &Value) -> Option<ClaudeToolPermissionRequest> {
    if str_at(frame, "type") != Some("control_request") {
        return None;
    }
    let request = frame.get("request").filter(|v| v.is_object())?;
    if str_at(request, "subtype") != Some("can_use_tool") {
        return None;
    }
    let request_id = str_at(frame, "request_id")
        .or_else(|| str_at(frame, "requestId"))
        .map(String::from)?;
    let tool_name = str_at(request, "tool_name")
        .or_else(|| str_at(request, "toolName"))
        .unwrap_or("tool")
        .to_string();
    Some(ClaudeToolPermissionRequest {
        request_id,
        tool_name,
        input: request.get("input").cloned().unwrap_or(Value::Null),
        tool_use_id: str_at(request, "tool_use_id")
            .or_else(|| str_at(request, "toolUseId"))
            .map(String::from),
        permission_suggestions: request
            .get("permission_suggestions")
            .or_else(|| request.get("permissionSuggestions"))
            .filter(|v| !v.is_null())
            .cloned(),
        blocked_path: str_at(request, "blocked_path")
            .or_else(|| str_at(request, "blockedPath"))
            .map(String::from),
        decision_reason: str_at(request, "decision_reason")
            .or_else(|| str_at(request, "decisionReason"))
            .map(String::from),
        decision_reason_type: str_at(request, "decision_reason_type")
            .or_else(|| str_at(request, "decisionReasonType"))
            .map(String::from),
        description: str_at(request, "description").map(String::from),
        display_name: str_at(request, "display_name")
            .or_else(|| str_at(request, "displayName"))
            .map(String::from),
        agent_id: str_at(request, "agent_id")
            .or_else(|| str_at(request, "agentId"))
            .map(String::from),
    })
}

/// What Claude's `permission_suggestions` would change if echoed back as
/// `updatedPermissions`. An "allow always" may only hand back `addRules`
/// scoped to the very tool being asked about — `setMode` (a session-wide
/// permission mode switch), `addDirectories` and `removeRules` change more
/// than the person saw, so the record names them and they are never applied
/// (MF-02, 2026-12-29).
pub struct ClaudeSuggestionSplit {
    pub safe: Vec<Value>,
    pub withheld: Vec<String>,
}

pub fn split_claude_permission_suggestions(
    suggestions: Option<&Value>,
    tool_name: &str,
) -> ClaudeSuggestionSplit {
    let mut split = ClaudeSuggestionSplit {
        safe: Vec::new(),
        withheld: Vec::new(),
    };
    let Some(items) = suggestions.and_then(Value::as_array) else {
        if let Some(other) = suggestions.filter(|value| !value.is_null()) {
            split
                .withheld
                .push(format!("unrecognized suggestion: {other}"));
        }
        return split;
    };
    for item in items {
        let kind = str_at(item, "type").unwrap_or("unknown");
        match kind {
            "addRules" => {
                let rules = item.get("rules").and_then(Value::as_array);
                let all_this_tool = rules.is_some_and(|rules| {
                    !rules.is_empty()
                        && rules.iter().all(|rule| {
                            str_at(rule, "toolName").is_some_and(|name| name == tool_name)
                        })
                });
                if all_this_tool {
                    split.safe.push(item.clone());
                } else {
                    let names: Vec<&str> = rules
                        .map(|rules| {
                            rules
                                .iter()
                                .filter_map(|rule| str_at(rule, "toolName"))
                                .collect()
                        })
                        .unwrap_or_default();
                    split
                        .withheld
                        .push(format!("addRules for {}", names.join(", ")));
                }
            }
            "setMode" => split
                .withheld
                .push(format!("setMode {}", str_at(item, "mode").unwrap_or("?"))),
            "addDirectories" => split.withheld.push("addDirectories".to_string()),
            "removeRules" => split.withheld.push("removeRules".to_string()),
            other => split.withheld.push(other.to_string()),
        }
    }
    split
}

/// Build the unified permission record for a Claude `can_use_tool` request.
pub fn build_claude_permission_record(
    request_id: &str,
    session_id: &str,
    turn_id: &str,
    request: &ClaudeToolPermissionRequest,
) -> PermissionRequestRecord {
    let tool = request.tool_name.trim();
    let title = request
        .display_name
        .clone()
        .map(|name| name.trim().to_string())
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| {
            if tool.is_empty() {
                "Use tool".to_string()
            } else {
                request.tool_name.clone()
            }
        });
    let split = split_claude_permission_suggestions(
        request.permission_suggestions.as_ref(),
        &request.tool_name,
    );
    let allow_always_description = if split.withheld.is_empty() {
        if split.safe.is_empty() {
            format!("Allow {tool} for this session")
        } else {
            format!("Allow {tool} for this session and remember its rule")
        }
    } else {
        format!(
            "Allow {tool} for this session; not applied: {}",
            split.withheld.join("; ")
        )
    };
    let input = if request.input.is_object() {
        request.input.clone()
    } else {
        json!({})
    };
    PermissionRequestRecord {
        request_id: request_id.to_string(),
        session_id: Some(session_id.to_string()),
        turn_id: Some(turn_id.to_string()),
        tool_call_id: request.tool_use_id.clone(),
        kind: Some("approval".to_string()),
        title: Some(title),
        description: request
            .description
            .clone()
            .or_else(|| request.decision_reason.clone())
            .or_else(|| request.blocked_path.clone()),
        input: Some(input),
        options: vec![
            PermissionOption {
                option_id: "allow_once".to_string(),
                name: "Allow once".to_string(),
                kind: "allow_once".to_string(),
                description: Some(format!("Allow {tool} this one time")),
            },
            PermissionOption {
                option_id: "allow_always".to_string(),
                name: "Allow always".to_string(),
                kind: "allow_always".to_string(),
                description: Some(allow_always_description),
            },
            PermissionOption {
                option_id: "reject_once".to_string(),
                name: "Deny".to_string(),
                kind: "reject_once".to_string(),
                description: None,
            },
            PermissionOption {
                option_id: "cancel".to_string(),
                name: "Cancel".to_string(),
                kind: "reject_once".to_string(),
                description: None,
            },
        ],
        outlives_turn: None,
        proposed_policy_amendments: request.permission_suggestions.clone().map(|raw| {
            json!({
                "suggestions": raw,
                "autoApplied": split.safe,
                "withheld": split.withheld,
            })
        }),
        native_request_ref: Some(format!("can_use_tool:{}", request.request_id)),
        ..Default::default()
    }
}

/// The `PermissionResult` an allow response carries.
pub fn claude_allow_response(input: &Value, suggestions: Option<&Value>) -> Value {
    // The CLI requires an object for `updatedInput`; a missing input is an
    // empty object, never null.
    let input = if input.is_object() {
        input.clone()
    } else {
        json!({})
    };
    let mut response = json!({
        "behavior": "allow",
        "updatedInput": input,
    });
    if let Some(suggestions) = suggestions.filter(|value| !value.is_null()) {
        response["updatedPermissions"] = suggestions.clone();
    }
    response
}

pub fn claude_deny_response(message: &str) -> Value {
    json!({
        "behavior": "deny",
        "message": message,
    })
}

/// Claude's built-in `AskUserQuestion` is a question, not an approval: the
/// person picks options (or types their own), and the CLI takes the picks
/// back through `updatedInput.answers`. An "always allow" rule must never
/// answer it silently — the asking is the point of the call.
pub fn is_ask_user_question(tool_name: &str) -> bool {
    tool_name == "AskUserQuestion"
}

/// The unified question record for a Claude `AskUserQuestion` call. The
/// questions travel as `fields.questions`, the shape the web question card
/// already shares with the ACP / Cursor questions.
pub fn build_claude_question_record(
    request_id: &str,
    session_id: &str,
    turn_id: &str,
    request: &ClaudeToolPermissionRequest,
) -> QuestionRecord {
    let questions = request
        .input
        .get("questions")
        .filter(|v| v.is_array())
        .cloned()
        .unwrap_or_else(|| json!([]));
    let prompt = questions
        .as_array()
        .and_then(|arr| arr.first())
        .and_then(|first| str_at(first, "question").or_else(|| str_at(first, "header")))
        .unwrap_or("AskUserQuestion")
        .to_string();
    QuestionRecord {
        request_id: request_id.to_string(),
        session_id: Some(session_id.to_string()),
        turn_id: Some(turn_id.to_string()),
        tool_call_id: request.tool_use_id.clone(),
        prompt: Some(prompt),
        fields: Some(json!({ "questions": questions })),
        title: Some("AskUserQuestion".to_string()),
        mode: Some("ask_question".to_string()),
        ..Default::default()
    }
}

/// The `updatedInput` an answered `AskUserQuestion` carries back to the CLI.
///
/// The web card answers by question index (`{"0": ["Label"], ...}` — the
/// labels it showed); Claude Code 2.x looks the answer up by the question's
/// own text and joins a multi-select with a comma. Handing it the index-keyed
/// array shape makes every lookup miss and locks the turn on an empty
/// "User has answered your questions: ." — so the picks are re-keyed here,
/// over the original input (the CLI echoes the questions back verbatim).
pub fn claude_question_updated_input(input: &Value, answers: &Value) -> Value {
    let mut indexed: HashMap<String, Vec<String>> = HashMap::new();
    if let Some(entries) = answers.as_object() {
        for (key, value) in entries {
            // The web sends `string[]`; the codex pathway nests `{answers}`.
            let list = value
                .as_array()
                .or_else(|| value.get("answers").and_then(Value::as_array));
            if let Some(list) = list {
                let picks: Vec<String> = list
                    .iter()
                    .filter_map(Value::as_str)
                    .map(String::from)
                    .collect();
                if !picks.is_empty() {
                    indexed.insert(key.clone(), picks);
                }
            }
        }
    }
    let mut by_text = serde_json::Map::new();
    if let Some(questions) = input.get("questions").and_then(Value::as_array) {
        for (i, question) in questions.iter().enumerate() {
            let Some(text) = str_at(question, "question").filter(|t| !t.is_empty()) else {
                continue;
            };
            if let Some(picks) = indexed.get(&i.to_string()) {
                by_text.insert(text.to_string(), Value::String(picks.join(",")));
            }
        }
    }
    let mut updated = if input.is_object() {
        input.clone()
    } else {
        json!({})
    };
    updated["answers"] = Value::Object(by_text);
    updated
}
