//! `InteractionPresenter` (W1-07 ④): permission / question / plan card
//! summaries, ACP `optionId` matching and allow-always derivation.

use berry_protocol::{
    PermissionOption, PermissionRequestRecord, PlanEntry, PlanRecord, QuestionRecord,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::is_empty_vec;
use crate::view::SessionView;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionOptionView {
    pub option_id: String,
    pub label: String,
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub allow_always: bool,
    pub recommended: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionCard {
    pub request_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    pub title: String,
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind_hint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input: Option<Value>,
    #[serde(default, skip_serializing_if = "is_empty_vec")]
    pub options: Vec<PermissionOptionView>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_option_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_always_option_id: Option<String>,
    pub outlives_turn: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct QuestionFieldView {
    pub label: String,
    pub kind: String,
    #[serde(default, skip_serializing_if = "is_empty_vec")]
    pub options: Vec<String>,
    pub allow_multiple: bool,
    pub required: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionCard {
    pub request_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
    pub title: String,
    pub prompt: String,
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    #[serde(default, skip_serializing_if = "is_empty_vec")]
    pub fields: Vec<QuestionFieldView>,
    pub blocking: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanEntryView {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub content: String,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanCard {
    pub plan_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub markdown: Option<String>,
    #[serde(default, skip_serializing_if = "is_empty_vec")]
    pub entries: Vec<PlanEntryView>,
    pub completed: usize,
    pub in_progress: usize,
    pub pending: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InteractionCard {
    /// `permission` | `question` | `plan`
    pub kind: String,
    pub id: String,
    pub title: String,
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission: Option<PermissionCard>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub question: Option<QuestionCard>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan: Option<PlanCard>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InteractionPresenter {
    pub cards: Vec<InteractionCard>,
    pub pending_permissions: usize,
    pub pending_questions: usize,
    pub has_blocking_prompt: bool,
}

fn normalize_token(value: &str) -> String {
    value
        .trim()
        .to_ascii_lowercase()
        .chars()
        .map(|ch| if ch == '-' || ch == ' ' { '_' } else { ch })
        .collect()
}

fn is_allow_always_option(option: &PermissionOption) -> bool {
    normalized_option_kind(option) == "allow_always"
        || normalize_token(&option.option_id).contains("allow_always")
}

fn normalized_option_kind(option: &PermissionOption) -> String {
    let kind = normalize_token(&option.kind);
    if kind.is_empty() {
        normalize_token(&option.option_id)
    } else {
        kind
    }
}

/// Canonical option kind for a requested alias (`allow`, `approve`, ...).
pub fn canonical_permission_alias(requested: &str) -> Option<&'static str> {
    match normalize_token(requested).as_str() {
        "allow" | "approve" | "yes" | "accept" | "allow_once" | "approve_once" => {
            Some("allow_once")
        }
        "allow_always" | "always" | "always_allow" | "approve_always" | "allow_for_session" => {
            Some("allow_always")
        }
        "deny" | "reject" | "no" | "decline" | "reject_once" | "deny_once" => Some("reject_once"),
        "deny_always" | "reject_always" | "always_reject" | "always_deny" => Some("reject_always"),
        "cancel" | "cancelled" => Some("cancel"),
        _ => None,
    }
}

/// Match a shell's requested value (ACP `optionId`, kind or alias) to the
/// request's concrete `optionId`. Exact `optionId` match wins, then kind, then
/// alias, then case-insensitive name.
pub fn match_permission_option(
    request: &PermissionRequestRecord,
    requested: &str,
) -> Option<String> {
    let trimmed = requested.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(option) = request
        .options
        .iter()
        .find(|option| option.option_id == trimmed)
    {
        return Some(option.option_id.clone());
    }
    let lower = trimmed.to_ascii_lowercase();
    if let Some(option) = request
        .options
        .iter()
        .find(|option| option.option_id.to_ascii_lowercase() == lower)
    {
        return Some(option.option_id.clone());
    }
    let canonical = canonical_permission_alias(trimmed);
    if let Some(option) = request.options.iter().find(|option| {
        normalized_option_kind(option) == normalize_token(trimmed)
            || canonical.is_some_and(|kind| normalized_option_kind(option) == kind)
    }) {
        return Some(option.option_id.clone());
    }
    request
        .options
        .iter()
        .find(|option| option.name.trim().to_ascii_lowercase() == lower)
        .map(|option| option.option_id.clone())
}

/// Derive the allow-always option of a permission request (if the agent
/// offered one). ACP marks it `kind: "allow_always"`; legacy adapters may
/// name the id `allow_always`.
pub fn derive_allow_always(request: &PermissionRequestRecord) -> Option<String> {
    request
        .options
        .iter()
        .find(|option| normalized_option_kind(option) == "allow_always")
        .or_else(|| {
            request
                .options
                .iter()
                .find(|option| is_allow_always_option(option))
        })
        .map(|option| option.option_id.clone())
}

fn default_permission_option(request: &PermissionRequestRecord) -> Option<String> {
    let preferred = ["allow_once", "allow_always"];
    for kind in preferred {
        if let Some(option) = request
            .options
            .iter()
            .find(|option| normalized_option_kind(option) == kind)
        {
            return Some(option.option_id.clone());
        }
    }
    request
        .options
        .first()
        .map(|option| option.option_id.clone())
}

fn input_summary(input: &Value) -> Option<String> {
    let map = input.as_object()?;
    for key in ["command", "cmd", "path", "file_path", "url", "query"] {
        if let Some(value) = map.get(key)
            && let Some(text) = value.as_str()
            && !text.trim().is_empty()
        {
            return Some(text.trim().to_string());
        }
    }
    None
}

/// Summarize one permission request into the shared card shape.
pub fn permission_card(request: &PermissionRequestRecord) -> PermissionCard {
    let kind = request.kind.clone();
    let title = request
        .title
        .clone()
        .filter(|text| !text.trim().is_empty())
        .or_else(|| kind.clone())
        .unwrap_or_else(|| "permission".to_string());
    let summary = request
        .description
        .clone()
        .filter(|text| !text.trim().is_empty())
        .or_else(|| request.input.as_ref().and_then(input_summary))
        .or_else(|| request.tool_call_id.clone())
        .unwrap_or_else(|| title.clone());
    let default_option_id = default_permission_option(request);
    let allow_always_option_id = derive_allow_always(request);
    let options = request
        .options
        .iter()
        .map(|option| PermissionOptionView {
            option_id: option.option_id.clone(),
            label: if option.name.trim().is_empty() {
                option.option_id.clone()
            } else {
                option.name.clone()
            },
            kind: option.kind.clone(),
            description: option.description.clone(),
            allow_always: is_allow_always_option(option),
            recommended: default_option_id.as_deref() == Some(option.option_id.as_str()),
        })
        .collect();
    PermissionCard {
        request_id: request.request_id.clone(),
        session_id: request.session_id.clone(),
        turn_id: request.turn_id.clone(),
        tool_call_id: request.tool_call_id.clone(),
        title,
        summary,
        kind_hint: kind,
        input: request.input.clone(),
        options,
        default_option_id,
        allow_always_option_id,
        outlives_turn: request.outlives_turn == Some(true),
    }
}

fn string_field(map: &serde_json::Map<String, Value>, keys: &[&str]) -> Option<String> {
    for key in keys {
        if let Some(text) = map.get(*key).and_then(Value::as_str)
            && !text.trim().is_empty()
        {
            return Some(text.to_string());
        }
    }
    None
}

fn bool_field(map: &serde_json::Map<String, Value>, keys: &[&str]) -> bool {
    keys.iter()
        .any(|key| map.get(*key).and_then(Value::as_bool) == Some(true))
}

fn parse_question_field(value: &Value) -> Option<QuestionFieldView> {
    let map = value.as_object()?;
    let label = string_field(map, &["question", "label", "text", "prompt", "title"])?;
    let kind = string_field(map, &["type", "kind"]).unwrap_or_else(|| "text".to_string());
    let options = map
        .get("options")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| match item {
                    Value::String(text) => Some(text.clone()),
                    Value::Object(obj) => string_field(obj, &["label", "value", "text", "title"]),
                    _ => None,
                })
                .collect()
        })
        .unwrap_or_default();
    let allow_multiple = bool_field(
        map,
        &["multiSelect", "multiple", "allowMultiple", "allow_multiple"],
    ) || kind == "multiselect";
    let required = map.get("required").and_then(Value::as_bool).unwrap_or(true);
    Some(QuestionFieldView {
        label,
        kind,
        options,
        allow_multiple,
        required,
    })
}

fn question_fields(fields: Option<&Value>) -> Vec<QuestionFieldView> {
    let Some(value) = fields else {
        return Vec::new();
    };
    if let Some(items) = value.as_array() {
        return items.iter().filter_map(parse_question_field).collect();
    }
    if let Some(map) = value.as_object() {
        if let Some(items) = map.get("questions").and_then(Value::as_array) {
            return items.iter().filter_map(parse_question_field).collect();
        }
        if let Some(field) = parse_question_field(value) {
            return vec![field];
        }
    }
    Vec::new()
}

/// Summarize one question request into the shared card shape.
pub fn question_card(question: &QuestionRecord) -> QuestionCard {
    let fields = question_fields(question.fields.as_ref());
    let title = question
        .title
        .clone()
        .filter(|text| !text.trim().is_empty())
        .or_else(|| fields.first().map(|field| field.label.clone()))
        .unwrap_or_else(|| "question".to_string());
    let prompt = question
        .prompt
        .clone()
        .filter(|text| !text.trim().is_empty())
        .or_else(|| fields.first().map(|field| field.label.clone()))
        .unwrap_or_else(|| title.clone());
    let summary = if fields.len() > 1 {
        fields
            .iter()
            .map(|field| field.label.as_str())
            .collect::<Vec<_>>()
            .join(" · ")
    } else {
        prompt.clone()
    };
    QuestionCard {
        request_id: question.request_id.clone(),
        session_id: question.session_id.clone(),
        turn_id: question.turn_id.clone(),
        title,
        prompt,
        summary,
        mode: question.mode.clone(),
        fields,
        blocking: question.is_blocking != Some(false),
    }
}

fn plan_status(entry: &PlanEntry) -> String {
    let raw = entry
        .status
        .as_deref()
        .unwrap_or("pending")
        .trim()
        .to_ascii_lowercase();
    match raw.as_str() {
        "completed" | "complete" | "done" => "completed".to_string(),
        "in_progress" | "active" | "running" | "in-progress" => "in_progress".to_string(),
        _ => "pending".to_string(),
    }
}

/// Summarize one plan record into the shared card shape.
pub fn plan_card(plan: &PlanRecord) -> PlanCard {
    let entries: Vec<PlanEntryView> = plan
        .entries
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .map(|entry| PlanEntryView {
            id: entry.id.clone(),
            content: entry.content.clone(),
            status: plan_status(entry),
            priority: entry.priority.clone(),
        })
        .collect();
    let completed = entries.iter().filter(|e| e.status == "completed").count();
    let in_progress = entries.iter().filter(|e| e.status == "in_progress").count();
    let pending = entries.len().saturating_sub(completed + in_progress);
    let summary = plan
        .explanation
        .clone()
        .filter(|text| !text.trim().is_empty())
        .or_else(|| {
            plan.markdown
                .as_deref()
                .and_then(|markdown| markdown.lines().find(|line| !line.trim().is_empty()))
                .map(|line| line.trim().to_string())
        })
        .or_else(|| entries.first().map(|entry| entry.content.clone()));
    PlanCard {
        plan_id: plan.plan_id.clone(),
        title: plan.kind.clone().or_else(|| Some("plan".to_string())),
        status: plan.status.clone(),
        summary,
        markdown: plan.markdown.clone(),
        entries,
        completed,
        in_progress,
        pending,
    }
}

impl InteractionPresenter {
    /// Build the interaction cards from the current session view.
    pub fn from_view(view: &SessionView) -> Self {
        let mut cards: Vec<InteractionCard> = Vec::new();
        let mut permissions: Vec<&PermissionRequestRecord> =
            view.pending_permissions.iter().collect();
        permissions.sort_by(|a, b| a.request_id.cmp(&b.request_id));
        for request in permissions {
            let card = permission_card(request);
            cards.push(InteractionCard {
                kind: "permission".to_string(),
                id: card.request_id.clone(),
                title: card.title.clone(),
                summary: card.summary.clone(),
                status: Some("pending".to_string()),
                permission: Some(card),
                question: None,
                plan: None,
            });
        }
        let mut questions: Vec<&QuestionRecord> = view.questions.iter().collect();
        questions.sort_by(|a, b| a.request_id.cmp(&b.request_id));
        for question in &questions {
            let card = question_card(question);
            cards.push(InteractionCard {
                kind: "question".to_string(),
                id: card.request_id.clone(),
                title: card.title.clone(),
                summary: card.summary.clone(),
                status: Some("pending".to_string()),
                permission: None,
                question: Some(card),
                plan: None,
            });
        }
        if let Some(plan) = &view.plan {
            let card = plan_card(plan);
            cards.push(InteractionCard {
                kind: "plan".to_string(),
                id: card.plan_id.clone(),
                title: card.title.clone().unwrap_or_else(|| "plan".to_string()),
                summary: card.summary.clone().unwrap_or_default(),
                status: card.status.clone(),
                permission: None,
                question: None,
                plan: Some(card),
            });
        }
        let has_blocking_prompt = cards.iter().any(|card| match card.kind.as_str() {
            "permission" => true,
            "question" => card
                .question
                .as_ref()
                .map(|question| question.blocking)
                .unwrap_or(false),
            _ => false,
        });
        Self {
            cards,
            pending_permissions: view.pending_permissions.len(),
            pending_questions: view.questions.len(),
            has_blocking_prompt,
        }
    }
}
