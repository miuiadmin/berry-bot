//! `DraftsOutboxPresenter` (W1-07 ⑤): composer drafts, queued-prompt
//! reconciliation, attachment passthrough, exponential outbox retry backoff,
//! and the shared `TurnView` / `PromptWaitView` (including
//! `machine_capacity`) so Web/Android/iOS render the same queue/wait/capacity
//! state.

use berry_protocol::{AttachmentRef, DraftDto, PromptWaitReason};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::client::OutboxEntry;
use crate::state::{PromptState, PromptStatus, PromptWaitState};
use crate::view::SessionView;

use super::is_empty_vec;

/// Outbox retry backoff base (1s) and cap (60s).
pub const OUTBOX_RETRY_BASE_MS: i64 = 1_000;
pub const OUTBOX_RETRY_MAX_MS: i64 = 60_000;
/// Attempts after which a shell shows the entry as failed (still retryable).
pub const OUTBOX_MAX_ATTEMPTS: u32 = 8;

/// Exponential backoff delay for an outbox entry with `attempts` failed
/// deliveries: 0 for a fresh entry, then 1s, 2s, 4s, ... capped at 60s.
pub fn outbox_retry_delay_ms(attempts: u32) -> i64 {
    if attempts == 0 {
        return 0;
    }
    let shift = (attempts - 1).min(6);
    (OUTBOX_RETRY_BASE_MS << shift).min(OUTBOX_RETRY_MAX_MS)
}

fn is_delivered_status(status: PromptStatus) -> bool {
    matches!(
        status,
        PromptStatus::Consumed | PromptStatus::Steered | PromptStatus::DeliveryVerified
    )
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftView {
    pub id: String,
    pub session_id: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "is_empty_vec")]
    pub attachments: Vec<AttachmentRef>,
    pub created_at: i64,
    pub updated_at: i64,
}

impl DraftView {
    pub fn from_dto(dto: &DraftDto) -> Self {
        Self {
            id: dto.id.clone(),
            session_id: dto.session_id.clone(),
            text: dto.text.clone(),
            attachments: dto.attachments.clone(),
            created_at: dto.created_at,
            updated_at: dto.updated_at,
        }
    }

    pub fn to_dto(&self) -> DraftDto {
        DraftDto {
            id: self.id.clone(),
            session_id: self.session_id.clone(),
            text: self.text.clone(),
            attachments: self.attachments.clone(),
            created_at: self.created_at,
            updated_at: self.updated_at,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutboxView {
    pub client_message_id: String,
    pub session_id: String,
    pub prompt: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command_id: Option<String>,
    pub created_at: i64,
    pub attempts: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    #[serde(default, skip_serializing_if = "is_empty_vec")]
    pub attachments: Vec<AttachmentRef>,
    /// `pending` | `retrying` | `failed`
    pub state: String,
    pub retry_delay_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_retry_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_status: Option<String>,
}

impl OutboxView {
    pub fn from_entry(entry: &OutboxEntry) -> Self {
        let state = if entry.attempts == 0 {
            "pending"
        } else if entry.attempts >= OUTBOX_MAX_ATTEMPTS {
            "failed"
        } else {
            "retrying"
        };
        let retry_delay_ms = outbox_retry_delay_ms(entry.attempts);
        let next_retry_at = (entry.attempts > 0).then_some(entry.created_at + retry_delay_ms);
        Self {
            client_message_id: entry.client_message_id.clone(),
            session_id: entry.session_id.clone(),
            prompt: entry.prompt.clone(),
            command_id: entry.command_id.clone(),
            created_at: entry.created_at,
            attempts: entry.attempts,
            last_error: entry.last_error.clone(),
            attachments: entry.attachments.clone(),
            state: state.to_string(),
            retry_delay_ms,
            next_retry_at,
            prompt_status: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueuedPromptView {
    pub key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_message_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verdict: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timestamp: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seq: Option<i64>,
}

impl QueuedPromptView {
    pub fn from_state(prompt: &PromptState) -> Self {
        Self {
            key: prompt.key.clone(),
            client_message_id: prompt.client_message_id.clone(),
            local_id: prompt.local_id.clone(),
            text: prompt.text.clone(),
            status: prompt.status.as_str().to_string(),
            reason: prompt.reason.clone(),
            verdict: prompt.verdict.clone(),
            timestamp: prompt.timestamp,
            seq: prompt.seq,
        }
    }
}

/// Neutral `code + params` pair (i18n stays in the shells).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeParams {
    pub code: String,
    pub params: Value,
}

/// Shared queue/wait/capacity view (includes `machine_capacity`).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptWaitView {
    pub waiting: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_started_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_progress_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attempts: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_busy: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_capacity: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capacity_label: Option<CodeParams>,
}

impl PromptWaitView {
    pub fn from_state(wait: Option<&PromptWaitState>) -> Self {
        let Some(wait) = wait else {
            return Self::default();
        };
        let reason = wait.reason.map(|reason| reason.as_str().to_string());
        let capacity_label = if wait.waiting
            && wait.reason == Some(PromptWaitReason::MachineCapacity)
            && let (Some(busy), Some(capacity)) = (wait.machine_busy, wait.machine_capacity)
        {
            Some(CodeParams {
                code: "composer.machineCapacity".to_string(),
                params: json!({"busy": busy, "capacity": capacity}),
            })
        } else {
            None
        };
        Self {
            waiting: wait.waiting,
            reason,
            since: wait.since.or(wait.timestamp),
            turn_started_at: wait.turn_started_at,
            last_progress_at: wait.last_progress_at,
            attempts: wait.attempts,
            machine_busy: wait.machine_busy,
            machine_capacity: wait.machine_capacity,
            session_id: wait.session_id.clone(),
            capacity_label,
        }
    }
}

/// Shared turn / queue / capacity projection.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnView {
    pub session_id: String,
    /// `idle` | `queued` | `dispatched` | `running` | `terminal`
    pub state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub phase: Option<String>,
    pub active: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_visible_progress_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stop_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub waiting: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wait_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_busy: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_capacity: Option<u32>,
    pub queued_prompts: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub elapsed_ms: Option<i64>,
    pub wait: PromptWaitView,
}

fn derive_phase(view: &SessionView, running: bool) -> Option<String> {
    if !running {
        return None;
    }
    if !view.pending_permissions.is_empty() {
        return Some("awaiting_approval".to_string());
    }
    if !view.questions.is_empty() {
        return Some("awaiting_answer".to_string());
    }
    if view.tools.iter().any(|tool| !tool.status.is_terminal()) {
        return Some("tool_running".to_string());
    }
    if let Some(stream) = view.streams.first() {
        return Some(match stream.kind {
            berry_protocol::StreamKind::Reasoning => "thinking".to_string(),
            _ => "generating_text".to_string(),
        });
    }
    Some("thinking".to_string())
}

impl TurnView {
    pub fn from_view(view: &SessionView, now: Option<i64>) -> Self {
        let wait = PromptWaitView::from_state(view.waiting.as_ref());
        let active_turn = view
            .active_turn
            .as_ref()
            .filter(|turn| turn.outcome.is_none());
        let running = active_turn.is_some();
        let state = if running {
            "running"
        } else if wait.waiting {
            if wait.reason.as_deref() == Some("machine_capacity") {
                "queued"
            } else if wait.reason.as_deref() == Some("dispatching") {
                "dispatched"
            } else {
                "queued"
            }
        } else if view.active_turn.is_some() || !view.turns.is_empty() {
            "terminal"
        } else {
            "idle"
        };
        let latest_turn = view.active_turn.as_ref().or_else(|| view.turns.last());
        let started_at = active_turn
            .and_then(|turn| turn.started_at)
            .or_else(|| latest_turn.and_then(|turn| turn.started_at));
        let last_visible_progress_at = view
            .turns
            .last()
            .and_then(|turn| turn.started_at)
            .or(wait.last_progress_at)
            .or(started_at);
        let queued_prompts = view
            .prompts
            .iter()
            .filter(|prompt| {
                matches!(
                    prompt.status,
                    PromptStatus::Queued | PromptStatus::Requeued | PromptStatus::Indeterminate
                )
            })
            .count() as u32;
        let elapsed_ms = started_at
            .zip(now)
            .filter(|(_, now)| *now > 0)
            .map(|(started, now)| (now - started).max(0));
        Self {
            session_id: view.session_id.clone(),
            state: state.to_string(),
            phase: derive_phase(view, running),
            active: running,
            turn_id: active_turn.map(|turn| turn.turn_id.clone()),
            started_at,
            last_visible_progress_at,
            outcome: latest_turn.and_then(|turn| turn.outcome.clone()),
            stop_reason: latest_turn.and_then(|turn| turn.stop_reason.clone()),
            model: active_turn
                .and_then(|turn| turn.model.clone())
                .or_else(|| view.config.as_ref().and_then(|cfg| cfg.model.clone())),
            waiting: wait.waiting,
            wait_reason: wait.reason.clone(),
            machine_busy: wait.machine_busy,
            machine_capacity: wait.machine_capacity,
            queued_prompts,
            elapsed_ms,
            wait,
        }
    }
}

/// Drafts + outbox + queue/turn projection for one session.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftsOutboxPresenter {
    pub session_id: String,
    pub drafts: Vec<DraftView>,
    pub outbox: Vec<OutboxView>,
    pub queued_prompts: Vec<QueuedPromptView>,
    pub turn: TurnView,
    pub prompt_wait: PromptWaitView,
    /// Outbox `clientMessageId`s reconciled as delivered (removed from view).
    #[serde(default, skip_serializing_if = "is_empty_vec")]
    pub delivered_prompts: Vec<String>,
}

impl DraftsOutboxPresenter {
    /// Build from the session view, server drafts, outbox entries and clock.
    pub fn from_view(
        view: &SessionView,
        drafts: &[DraftDto],
        outbox: &[OutboxEntry],
        now: Option<i64>,
    ) -> Self {
        let mut draft_views: Vec<DraftView> = drafts
            .iter()
            .filter(|draft| draft.session_id == view.session_id)
            .map(DraftView::from_dto)
            .collect();
        draft_views.sort_by(|a, b| {
            a.created_at
                .cmp(&b.created_at)
                .then_with(|| a.id.cmp(&b.id))
        });

        let prompts: Vec<&PromptState> = view.prompts.iter().collect();
        let mut outbox_views: Vec<OutboxView> = Vec::new();
        let mut delivered: Vec<String> = Vec::new();
        let mut sorted_outbox: Vec<&OutboxEntry> = outbox
            .iter()
            .filter(|entry| entry.session_id == view.session_id)
            .collect();
        sorted_outbox.sort_by(|a, b| {
            a.created_at
                .cmp(&b.created_at)
                .then_with(|| a.client_message_id.cmp(&b.client_message_id))
        });
        for entry in sorted_outbox {
            let matched = prompts.iter().find(|prompt| {
                prompt.client_message_id.as_deref() == Some(entry.client_message_id.as_str())
                    || prompt.local_id.as_deref() == Some(entry.client_message_id.as_str())
                    || prompt.key == entry.client_message_id
            });
            if let Some(prompt) = matched
                && is_delivered_status(prompt.status)
            {
                delivered.push(entry.client_message_id.clone());
                continue;
            }
            let mut out = OutboxView::from_entry(entry);
            out.prompt_status = matched.map(|prompt| prompt.status.as_str().to_string());
            outbox_views.push(out);
        }

        let mut queued_prompts: Vec<QueuedPromptView> = view
            .prompts
            .iter()
            .map(QueuedPromptView::from_state)
            .collect();
        queued_prompts.sort_by(|a, b| {
            a.timestamp
                .unwrap_or(i64::MAX)
                .cmp(&b.timestamp.unwrap_or(i64::MAX))
                .then_with(|| a.key.cmp(&b.key))
        });
        let turn = TurnView::from_view(view, now);
        let prompt_wait = turn.wait.clone();
        Self {
            session_id: view.session_id.clone(),
            drafts: draft_views,
            outbox: outbox_views,
            queued_prompts,
            turn,
            prompt_wait,
            delivered_prompts: delivered,
        }
    }

    /// Insert/update a local draft; empty text + no attachments clears it.
    pub fn set_draft(
        &mut self,
        draft_id: &str,
        text: &str,
        attachments: Vec<AttachmentRef>,
        now: i64,
    ) {
        if text.is_empty() && attachments.is_empty() {
            self.remove_draft(draft_id);
            return;
        }
        if let Some(existing) = self.drafts.iter_mut().find(|draft| draft.id == draft_id) {
            existing.text = text.to_string();
            existing.attachments = attachments;
            existing.updated_at = now;
            return;
        }
        self.drafts.push(DraftView {
            id: draft_id.to_string(),
            session_id: self.session_id.clone(),
            text: text.to_string(),
            attachments,
            created_at: now,
            updated_at: now,
        });
        self.drafts.sort_by(|a, b| {
            a.created_at
                .cmp(&b.created_at)
                .then_with(|| a.id.cmp(&b.id))
        });
    }

    pub fn remove_draft(&mut self, draft_id: &str) -> bool {
        let before = self.drafts.len();
        self.drafts.retain(|draft| draft.id != draft_id);
        self.drafts.len() != before
    }

    /// Reconcile against the latest prompt delivery states: queued prompts
    /// are refreshed, and outbox rows whose prompt was consumed/steered/
    /// delivery-verified are removed (their ids returned).
    pub fn reconcile_prompts(&mut self, prompts: &[PromptState]) -> Vec<String> {
        let mut removed: Vec<String> = Vec::new();
        self.outbox.retain_mut(|entry| {
            let matched = prompts.iter().find(|prompt| {
                prompt.client_message_id.as_deref() == Some(entry.client_message_id.as_str())
                    || prompt.local_id.as_deref() == Some(entry.client_message_id.as_str())
                    || prompt.key == entry.client_message_id
            });
            let Some(prompt) = matched else {
                return true;
            };
            entry.prompt_status = Some(prompt.status.as_str().to_string());
            if is_delivered_status(prompt.status) {
                removed.push(entry.client_message_id.clone());
                self.delivered_prompts.push(entry.client_message_id.clone());
                return false;
            }
            true
        });
        self.queued_prompts = prompts.iter().map(QueuedPromptView::from_state).collect();
        self.queued_prompts.sort_by(|a, b| {
            a.timestamp
                .unwrap_or(i64::MAX)
                .cmp(&b.timestamp.unwrap_or(i64::MAX))
                .then_with(|| a.key.cmp(&b.key))
        });
        removed
    }
}
