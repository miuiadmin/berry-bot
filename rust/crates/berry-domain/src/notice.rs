//! Pure `NoticeRecord` derivation (`W5-6`).
//!
//! Consumes typed `BerryEvent`s and produces/updates canonical `NoticeRecord`s
//! keyed by stable `noticeId`s (`errorChainId`, `switchId`, `compactionId`,
//! rate-limit window, task/agent ids). No I/O, no clock: all times come from
//! event timestamps.

use std::collections::{BTreeMap, HashMap};

use serde::{Deserialize, Serialize};

mod data;
mod error;

use data::notice_data_from_value;

use berry_protocol::{
    BerryEvent, BerryEventPayload, ErrorRecord, ModelRefRecord, ModelTransitionRecord, NoticeActor,
    NoticeData, NoticeFamily, NoticeLifecycle, NoticeLinks, NoticeModel, NoticeRecord, NoticeScope,
    RateLimitRecord, Severity, notice_codes,
};

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct NoticeState {
    pub records: BTreeMap<String, NoticeRecord>,
    /// Open compaction key per session (`compactionId` or synthetic turn key).
    last_compaction: HashMap<String, String>,
    /// Compaction start timestamps for derived duration.
    compaction_started_at: HashMap<String, i64>,
    /// Compaction trigger carried from started → completed/failed.
    compaction_trigger: HashMap<String, String>,
    /// Latest model switch per session (for error/switch linkage).
    latest_switch: HashMap<String, String>,
    /// Context-overflow thresholds already emitted per (turn, model).
    overflow_emitted: HashMap<String, u8>,
    /// Previous context reading per session for explosion detection.
    last_context: HashMap<String, ContextReading>,
    /// Applied error-driven switches waiting for the linked error notice
    /// (`{session}:{errorId}` -> `(from, to, transition)`), so switch-first,
    /// retry→switch→terminal and error-first orders all merge consistently.
    pending_switches: HashMap<String, (String, String, ModelTransitionRecord)>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
struct ContextReading {
    percent: u32,
    tokens: i64,
}

#[path = "notice_turn.rs"]
mod notice_turn;

impl NoticeState {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn reset(&mut self) {
        *self = Self::default();
    }

    pub fn active_records(&self) -> Vec<NoticeRecord> {
        let mut out: Vec<NoticeRecord> = self
            .records
            .values()
            .filter(|record| record.is_active())
            .cloned()
            .collect();
        out.sort_by(|a, b| a.notice_id.cmp(&b.notice_id));
        out
    }

    pub fn all_records(&self) -> Vec<NoticeRecord> {
        self.records.values().cloned().collect()
    }

    /// Apply one event and return the records created or updated by it.
    pub fn apply_event(&mut self, event: &BerryEvent) -> Vec<NoticeRecord> {
        use BerryEventPayload as P;
        match &event.payload {
            P::SessionModelChanged { transition } => self.on_model_changed(event, transition),
            P::ErrorRetry { error, .. } => {
                let Some(error) = error.as_ref() else {
                    return Vec::new();
                };
                self.on_error_retry(event, error)
            }
            P::ErrorOccurred { error } => self.on_error_occurred(event, error),
            P::ErrorResolved { error_id } => self.on_error_resolved(event, error_id.as_deref()),
            P::UsageRateLimit { info } => self.on_rate_limit(event, info),
            P::CompactionStarted {
                compaction_id,
                trigger,
                tokens_before,
                ..
            } => self.on_compaction_started(
                event,
                compaction_id.as_deref(),
                trigger.as_deref(),
                *tokens_before,
            ),
            P::CompactionSummary {
                compaction_id,
                summary,
                ..
            } => self.on_compaction_summary(event, compaction_id.as_deref(), summary),
            P::CompactionCompleted {
                compaction_id,
                tokens_before,
                tokens_after,
                trigger,
                duration_ms,
                ..
            } => self.on_compaction_completed(
                event,
                compaction_id.as_deref(),
                *tokens_before,
                *tokens_after,
                trigger.as_deref(),
                *duration_ms,
            ),
            P::CompactionFailed {
                compaction_id,
                error,
                ..
            } => self.on_compaction_failed(event, compaction_id.as_deref(), error),
            P::AgentStatusChanged { status } => self.on_agent_status(event, status),
            P::BackgroundAttention { task } => self.on_background_attention(event, task),
            P::BackgroundFinished { task } => self.on_background_finished(event, task),
            P::BackgroundLost { task_id, reason } => {
                self.on_background_lost(event, task_id, reason.as_deref())
            }
            P::SubagentCompleted { subagent } => self.on_subagent_terminal(
                event,
                &subagent.agent_id,
                &subagent.title,
                "subagent.completed",
                None,
            ),
            P::SubagentFailed { subagent } => self.on_subagent_terminal(
                event,
                &subagent.agent_id,
                &subagent.title,
                "subagent.failed",
                subagent.error.as_deref(),
            ),
            P::SubagentCancelled { subagent } => self.on_subagent_terminal(
                event,
                &subagent.agent_id,
                &subagent.title,
                "subagent.failed",
                subagent.error.as_deref(),
            ),
            P::WorkflowCompleted { workflow } => self.on_workflow_terminal(
                event,
                &workflow.workflow_id,
                &workflow.name,
                "workflow.completed",
                None,
                workflow.status.as_str(),
            ),
            P::WorkflowBackgrounded { workflow } => self.on_workflow_terminal(
                event,
                &workflow.workflow_id,
                &workflow.name,
                "workflow.completed",
                None,
                "backgrounded",
            ),
            P::WorkflowFailed { workflow } => self.on_workflow_terminal(
                event,
                &workflow.workflow_id,
                &workflow.name,
                "workflow.failed",
                workflow.error.as_deref(),
                "failed",
            ),
            P::WorkflowCancelled { workflow } => self.on_workflow_terminal(
                event,
                &workflow.workflow_id,
                &workflow.name,
                "workflow.failed",
                workflow.error.as_deref(),
                "cancelled",
            ),
            P::SessionTitleChanged {
                title,
                previous_title,
                actor,
                reason,
                cleared,
                applied,
                locked,
                rename_id,
            } => self.on_title_changed(
                event,
                title,
                previous_title.as_deref(),
                actor.as_deref(),
                reason.as_deref(),
                *cleared,
                *applied,
                *locked,
                rename_id.as_deref(),
            ),
            P::Notice {
                severity,
                title,
                description,
                message,
                code,
                source,
                data,
                in_transcript,
            } => self.on_direct_notice(
                event,
                severity.as_deref(),
                title.as_deref(),
                description.as_deref(),
                message.as_deref(),
                code.as_deref(),
                source.as_deref(),
                data.as_ref(),
                *in_transcript,
            ),
            P::PermissionRequested { request } => {
                let notice_id = format!("perm:{}", request.request_id);
                let record = NoticeRecord {
                    notice_id: notice_id.clone(),
                    code: "permission.requested".into(),
                    category: NoticeFamily::NoticeLine,
                    topic: notice_codes::NoticeTopic::Permission,
                    severity: Severity::Warning,
                    lifecycle: NoticeLifecycle::Started,
                    scope: NoticeScope {
                        session_id: Some(event.session_id.clone()),
                        turn_id: event.turn_id.clone(),
                        visibility: Some("session".into()),
                    },
                    actor: NoticeActor::Hub,
                    message: request.title.clone(),
                    title: request.title.clone(),
                    i18n_key: Some("notice.permission.requested".into()),
                    in_transcript: true,
                    counts_as_unread: true,
                    created_at: event.timestamp,
                    updated_at: event.timestamp,
                    anchor_seq: event.seq,
                    source_event_id: Some(event.event_id.clone()),
                    links: Some(NoticeLinks {
                        request_id: Some(request.request_id.clone()),
                        turn_id: event.turn_id.clone(),
                        ..Default::default()
                    }),
                    ..Default::default()
                };
                vec![self.upsert(record)]
            }
            P::QuestionRequested { question } => {
                let notice_id = format!("question:{}", question.request_id);
                let record = NoticeRecord {
                    notice_id: notice_id.clone(),
                    code: "question.requested".into(),
                    category: NoticeFamily::NoticeLine,
                    topic: notice_codes::NoticeTopic::Permission,
                    severity: Severity::Warning,
                    lifecycle: NoticeLifecycle::Started,
                    scope: NoticeScope {
                        session_id: Some(event.session_id.clone()),
                        turn_id: event.turn_id.clone(),
                        visibility: Some("session".into()),
                    },
                    actor: NoticeActor::Hub,
                    message: question.prompt.clone().or_else(|| question.title.clone()),
                    title: question.title.clone(),
                    i18n_key: Some("notice.question.requested".into()),
                    in_transcript: true,
                    counts_as_unread: true,
                    created_at: event.timestamp,
                    updated_at: event.timestamp,
                    anchor_seq: event.seq,
                    source_event_id: Some(event.event_id.clone()),
                    links: Some(NoticeLinks {
                        request_id: Some(question.request_id.clone()),
                        turn_id: event.turn_id.clone(),
                        ..Default::default()
                    }),
                    ..Default::default()
                };
                vec![self.upsert(record)]
            }
            P::PermissionResolved { request_id, .. }
            | P::PermissionCancelled { request_id, .. } => {
                self.resolve_request_notice(event, &format!("perm:{request_id}"))
            }
            P::QuestionResolved { request_id, .. } | P::QuestionCancelled { request_id, .. } => {
                self.resolve_request_notice(event, &format!("question:{request_id}"))
            }
            P::TurnEnded {
                outcome,
                stop_reason,
                error,
                error_id,
                ..
            } => self.on_turn_ended(
                event,
                outcome,
                stop_reason.as_deref(),
                error.as_deref(),
                error_id.as_deref(),
            ),
            P::UsageUpdated { usage } => self.on_usage_updated(event, usage),
            _ => Vec::new(),
        }
    }

    pub(super) fn upsert(&mut self, mut incoming: NoticeRecord) -> NoticeRecord {
        if let Some(existing) = self.records.get_mut(&incoming.notice_id) {
            existing.merge(&incoming);
            return existing.clone();
        }
        incoming.updated_at = incoming.updated_at.max(incoming.created_at);
        self.records
            .insert(incoming.notice_id.clone(), incoming.clone());
        incoming
    }

    fn resolve_request_notice(&mut self, event: &BerryEvent, notice_id: &str) -> Vec<NoticeRecord> {
        let Some(existing) = self.records.get(notice_id).cloned() else {
            return Vec::new();
        };
        let mut resolved = existing.clone();
        resolved.lifecycle = NoticeLifecycle::Resolved;
        resolved.in_transcript = false;
        resolved.counts_as_unread = false;
        resolved.updated_at = event.timestamp;
        resolved.source_event_id = Some(event.event_id.clone());
        vec![self.upsert(resolved)]
    }

    fn compaction_key(&mut self, event: &BerryEvent, provided: Option<&str>) -> String {
        if let Some(id) = provided.filter(|id| !id.is_empty()) {
            self.last_compaction
                .insert(event.session_id.clone(), id.to_string());
            return id.to_string();
        }
        if let Some(last) = self.last_compaction.get(&event.session_id) {
            return last.clone();
        }
        let synthetic = format!("turn:{}", event.turn_id.as_deref().unwrap_or("current"));
        self.last_compaction
            .insert(event.session_id.clone(), synthetic.clone());
        synthetic
    }

    fn on_compaction_started(
        &mut self,
        event: &BerryEvent,
        compaction_id: Option<&str>,
        trigger: Option<&str>,
        tokens_before: Option<i64>,
    ) -> Vec<NoticeRecord> {
        let key = self.compaction_key(event, compaction_id);
        self.compaction_started_at
            .insert(key.clone(), event.timestamp);
        if let Some(trigger) = trigger {
            self.compaction_trigger
                .insert(key.clone(), trigger.to_string());
        }
        let notice_id = format!("compaction:{}:{}", event.session_id, key);
        let model = event.source.model.clone().map(|name| NoticeModel {
            model: name.clone(),
            display_name: Some(name.clone()),
        });
        let record = NoticeRecord {
            notice_id,
            code: "context.compaction".into(),
            category: NoticeFamily::StateChange,
            topic: notice_codes::NoticeTopic::Context,
            severity: Severity::Info,
            lifecycle: NoticeLifecycle::Started,
            scope: NoticeScope {
                session_id: Some(event.session_id.clone()),
                turn_id: event.turn_id.clone(),
                visibility: Some("session".into()),
            },
            actor: NoticeActor::Agent,
            model: model.clone(),
            links: Some(NoticeLinks {
                compaction_id: Some(key.clone()),
                turn_id: event.turn_id.clone(),
                ..Default::default()
            }),
            data: Some(NoticeData {
                model: event.source.model.clone(),
                display_name: event.source.model.clone(),
                tokens_before,
                trigger: trigger.map(str::to_string),
                ..Default::default()
            }),
            message: Some("Compacting context".into()),
            title: None,
            i18n_key: Some(notice_codes::spec("context.compaction").i18n_key.into()),
            params: Some(serde_json::json!({ "trigger": trigger, "status": "started" })),
            in_transcript: false,
            counts_as_unread: false,
            created_at: event.timestamp,
            updated_at: event.timestamp,
            anchor_seq: event.seq,
            source_event_id: Some(event.event_id.clone()),
            raw_code: None,
        };
        vec![self.upsert(record)]
    }

    fn on_compaction_summary(
        &mut self,
        event: &BerryEvent,
        compaction_id: Option<&str>,
        summary: &str,
    ) -> Vec<NoticeRecord> {
        let key = self.compaction_key(event, compaction_id);
        let notice_id = format!("compaction:{}:{}", event.session_id, key);
        let existing = self.records.get(&notice_id).cloned();
        let data = NoticeData {
            summary: Some(summary.to_string()),
            ..existing
                .as_ref()
                .and_then(|r| r.data.clone())
                .unwrap_or_default()
        };
        let record = NoticeRecord {
            notice_id,
            code: "context.compaction".into(),
            category: NoticeFamily::StateChange,
            topic: notice_codes::NoticeTopic::Context,
            severity: Severity::Info,
            lifecycle: NoticeLifecycle::Updated,
            scope: NoticeScope {
                session_id: Some(event.session_id.clone()),
                turn_id: event.turn_id.clone(),
                visibility: Some("session".into()),
            },
            actor: NoticeActor::Agent,
            model: existing.as_ref().and_then(|r| r.model.clone()),
            links: Some(NoticeLinks {
                compaction_id: Some(key.clone()),
                turn_id: event.turn_id.clone(),
                ..Default::default()
            }),
            data: Some(data),
            message: existing
                .and_then(|r| r.message)
                .or_else(|| Some("Compaction summary ready".into())),
            title: None,
            i18n_key: Some(notice_codes::spec("context.compaction").i18n_key.into()),
            params: Some(serde_json::json!({ "status": "summary" })),
            in_transcript: false,
            counts_as_unread: false,
            created_at: event.timestamp,
            updated_at: event.timestamp,
            anchor_seq: event.seq,
            source_event_id: Some(event.event_id.clone()),
            raw_code: None,
        };
        vec![self.upsert(record)]
    }

    fn on_compaction_completed(
        &mut self,
        event: &BerryEvent,
        compaction_id: Option<&str>,
        tokens_before: Option<i64>,
        tokens_after: Option<i64>,
        trigger: Option<&str>,
        duration_ms: Option<i64>,
    ) -> Vec<NoticeRecord> {
        let key = self.compaction_key(event, compaction_id);
        let started = self.compaction_started_at.remove(&key);
        let duration_ms = duration_ms.or_else(|| {
            started.map(|at| {
                // in-memory longest span: both are event timestamps
                (event.timestamp - at).max(0)
            })
        });
        let trigger = trigger
            .map(str::to_string)
            .or_else(|| self.compaction_trigger.remove(&key));
        let notice_id = format!("compaction:{}:{}", event.session_id, key);
        let existing = self.records.get(&notice_id).cloned();
        let prior = existing
            .as_ref()
            .and_then(|r| r.data.clone())
            .unwrap_or_default();
        let tokens_before = tokens_before.or(prior.tokens_before);
        let tokens_after = tokens_after.or(prior.tokens_after);
        let model_name = event.source.model.clone().or_else(|| prior.model.clone());
        let data = NoticeData {
            model: model_name.clone(),
            display_name: model_name.clone(),
            tokens_before,
            tokens_after,
            trigger: trigger.clone(),
            duration_ms,
            summary: prior.summary,
            ..Default::default()
        };
        let message = format!(
            "Context compacted: {} → {} tokens ({}, {}ms)",
            tokens_before
                .map(|v| v.to_string())
                .unwrap_or_else(|| "?".into()),
            tokens_after
                .map(|v| v.to_string())
                .unwrap_or_else(|| "?".into()),
            trigger.as_deref().unwrap_or("unknown"),
            duration_ms.unwrap_or(0)
        );
        let record = NoticeRecord {
            notice_id,
            code: "context.compaction".into(),
            category: NoticeFamily::StateChange,
            topic: notice_codes::NoticeTopic::Context,
            severity: Severity::Info,
            lifecycle: NoticeLifecycle::Terminal,
            scope: NoticeScope {
                session_id: Some(event.session_id.clone()),
                turn_id: event.turn_id.clone(),
                visibility: Some("session".into()),
            },
            actor: NoticeActor::Agent,
            model: model_name.map(|name| NoticeModel {
                model: name.clone(),
                display_name: Some(name),
            }),
            links: Some(NoticeLinks {
                compaction_id: Some(key.clone()),
                turn_id: event.turn_id.clone(),
                ..Default::default()
            }),
            data: Some(data),
            message: Some(message),
            title: None,
            i18n_key: Some(notice_codes::spec("context.compaction").i18n_key.into()),
            params: Some(serde_json::json!({
                "status": "completed",
                "trigger": trigger,
                "tokensBefore": tokens_before,
                "tokensAfter": tokens_after,
                "durationMs": duration_ms,
            })),
            in_transcript: true,
            counts_as_unread: true,
            created_at: event.timestamp,
            updated_at: event.timestamp,
            anchor_seq: event.seq,
            source_event_id: Some(event.event_id.clone()),
            raw_code: None,
        };
        vec![self.upsert(record)]
    }

    fn on_compaction_failed(
        &mut self,
        event: &BerryEvent,
        compaction_id: Option<&str>,
        error: &str,
    ) -> Vec<NoticeRecord> {
        let key = self.compaction_key(event, compaction_id);
        let started = self.compaction_started_at.remove(&key);
        let duration_ms = started.map(|at| (event.timestamp - at).max(0));
        let trigger = self.compaction_trigger.remove(&key);
        let notice_id = format!("compaction:{}:{}", event.session_id, key);
        let existing = self.records.get(&notice_id).cloned();
        let prior = existing
            .as_ref()
            .and_then(|r| r.data.clone())
            .unwrap_or_default();
        let data = NoticeData {
            tokens_before: prior.tokens_before,
            trigger: trigger.clone(),
            duration_ms,
            summary: prior.summary,
            reason: Some(error.to_string()),
            error_kind: Some(error.to_string()),
            ..Default::default()
        };
        let record = NoticeRecord {
            notice_id,
            code: "context.compaction".into(),
            category: NoticeFamily::StateChange,
            topic: notice_codes::NoticeTopic::Context,
            severity: Severity::Error,
            lifecycle: NoticeLifecycle::Terminal,
            scope: NoticeScope {
                session_id: Some(event.session_id.clone()),
                turn_id: event.turn_id.clone(),
                visibility: Some("session".into()),
            },
            actor: NoticeActor::Agent,
            model: existing.as_ref().and_then(|r| r.model.clone()),
            links: Some(NoticeLinks {
                compaction_id: Some(key.clone()),
                turn_id: event.turn_id.clone(),
                ..Default::default()
            }),
            data: Some(data),
            message: Some(format!("Context compaction failed: {error}")),
            title: None,
            i18n_key: Some(notice_codes::spec("context.compaction").i18n_key.into()),
            params: Some(serde_json::json!({ "status": "failed", "error": error })),
            in_transcript: true,
            counts_as_unread: true,
            created_at: event.timestamp,
            updated_at: event.timestamp,
            anchor_seq: event.seq,
            source_event_id: Some(event.event_id.clone()),
            raw_code: None,
        };
        vec![self.upsert(record)]
    }

    fn on_agent_status(
        &mut self,
        event: &BerryEvent,
        status: &berry_protocol::AgentStatusRecord,
    ) -> Vec<NoticeRecord> {
        let is_exit = matches!(status.status.as_str(), "exited" | "crashed");
        let is_abnormal = matches!(
            status.status.as_str(),
            "blocked" | "unavailable" | "abnormal" | "error" | "failed" | "timeout"
        );
        if !is_exit && !is_abnormal {
            // recovered / running / restarting / idle are health updates, not
            // alerts. A recovered agent resolves any open abnormal notice for
            // the session instead of raising a false one.
            let prefix = format!("agent-abnormal:{}:", event.session_id);
            let ids: Vec<String> = self
                .records
                .iter()
                .filter(|(id, record)| {
                    id.starts_with(&prefix)
                        && record.code == "agent.abnormal"
                        && record.lifecycle != NoticeLifecycle::Resolved
                })
                .map(|(id, _)| id.clone())
                .collect();
            let mut out = Vec::new();
            for id in ids {
                if let Some(mut record) = self.records.get(&id).cloned() {
                    record.lifecycle = NoticeLifecycle::Resolved;
                    record.in_transcript = false;
                    record.counts_as_unread = false;
                    record.updated_at = event.timestamp.max(record.updated_at);
                    record.source_event_id = Some(event.event_id.clone());
                    out.push(self.upsert(record));
                }
            }
            return out;
        }
        let code = if is_exit {
            "agent.exited"
        } else {
            "agent.abnormal"
        };
        let spec = notice_codes::spec(code);
        let expected = status.expected.unwrap_or(false);
        let notice_id = if is_exit {
            format!(
                "agent-exit:{}:{}",
                event.session_id,
                event.turn_id.as_deref().unwrap_or("current")
            )
        } else {
            format!(
                "agent-abnormal:{}:{}:{}",
                event.session_id,
                event.turn_id.as_deref().unwrap_or("current"),
                status.reason
            )
        };
        let agent = event
            .source
            .agent
            .clone()
            .or_else(|| event.source.backend.clone())
            .unwrap_or_else(|| "agent".into());
        let message = if is_exit {
            format!(
                "{agent} exited (code {}{}{}){}",
                status
                    .exit_code
                    .map(|v| v.to_string())
                    .unwrap_or_else(|| "?".into()),
                status
                    .signal
                    .as_ref()
                    .map(|s| format!(", signal {s}"))
                    .unwrap_or_default(),
                if expected { ", expected" } else { "" },
                status
                    .phase
                    .as_ref()
                    .map(|p| format!(" during {p}"))
                    .unwrap_or_default()
            )
        } else {
            format!(
                "{agent} abnormal: {}{}",
                status.reason,
                status
                    .phase
                    .as_ref()
                    .map(|p| format!(" ({p})"))
                    .unwrap_or_default()
            )
        };
        let in_transcript = !expected;
        let record = NoticeRecord {
            notice_id,
            code: code.into(),
            category: spec.family,
            topic: spec.topic,
            severity: if expected {
                Severity::Info
            } else {
                Severity::Error
            },
            lifecycle: NoticeLifecycle::Instant,
            scope: NoticeScope {
                session_id: Some(event.session_id.clone()),
                turn_id: event.turn_id.clone(),
                visibility: Some("session".into()),
            },
            actor: NoticeActor::Runner,
            model: status.model.clone().map(|name| NoticeModel {
                model: name.clone(),
                display_name: Some(name),
            }),
            links: None,
            data: Some(NoticeData {
                model: status.model.clone(),
                error_kind: Some(status.reason.clone()),
                exit_code: status.exit_code,
                signal: status.signal.clone(),
                phase: status.phase.clone(),
                expected: Some(expected),
                agent_label: Some(agent),
                reason: Some(status.reason.clone()),
                ..Default::default()
            }),
            message: Some(message),
            title: None,
            i18n_key: Some(spec.i18n_key.into()),
            params: None,
            in_transcript,
            counts_as_unread: in_transcript,
            created_at: status.at.max(event.timestamp),
            updated_at: status.at.max(event.timestamp),
            anchor_seq: event.seq,
            source_event_id: Some(event.event_id.clone()),
            raw_code: None,
        };
        vec![self.upsert(record)]
    }

    fn on_background_attention(
        &mut self,
        event: &BerryEvent,
        task: &berry_protocol::BackgroundTaskRecord,
    ) -> Vec<NoticeRecord> {
        let spec = notice_codes::spec("background.task.attention");
        let title = task
            .label
            .clone()
            .or_else(|| task.description.clone())
            .or_else(|| task.command.clone())
            .unwrap_or_else(|| task.task_id.clone());
        let notice_id = format!(
            "bg-attention:{}:{}:{}",
            event.session_id, task.task_id, event.timestamp
        );
        let data = NoticeData {
            task_title: Some(title.clone()),
            task_kind: Some(task.kind.clone()),
            ..Default::default()
        };
        let record = NoticeRecord {
            notice_id,
            code: "background.task.attention".into(),
            category: spec.family,
            topic: spec.topic,
            severity: spec.default_severity,
            lifecycle: NoticeLifecycle::Instant,
            scope: NoticeScope {
                session_id: Some(event.session_id.clone()),
                turn_id: event.turn_id.clone(),
                visibility: Some("session".into()),
            },
            actor: NoticeActor::Agent,
            model: None,
            links: Some(NoticeLinks {
                task_id: Some(task.task_id.clone()),
                turn_id: event.turn_id.clone(),
                ..Default::default()
            }),
            data: Some(data),
            message: Some(format!("{title} needs attention")),
            title: None,
            i18n_key: Some(spec.i18n_key.into()),
            params: Some(serde_json::json!({ "task": title })),
            in_transcript: false,
            counts_as_unread: false,
            created_at: event.timestamp,
            updated_at: event.timestamp,
            anchor_seq: event.seq,
            source_event_id: Some(event.event_id.clone()),
            raw_code: None,
        };
        vec![self.upsert(record)]
    }

    fn on_background_finished(
        &mut self,
        event: &BerryEvent,
        task: &berry_protocol::BackgroundTaskRecord,
    ) -> Vec<NoticeRecord> {
        let failed = matches!(task.status.as_str(), "failed" | "cancelled")
            || (task.status == "completed" && task.exit_code.is_some_and(|code| code != 0));
        if task.kind == "subagent" || task.kind == "workflow" {
            // Mirrors of typed subagent/workflow records: their typed events
            // derive the notice; avoid duplicate notices.
            return Vec::new();
        }
        let title = task
            .label
            .clone()
            .or_else(|| task.description.clone())
            .or_else(|| task.command.clone())
            .unwrap_or_else(|| task.task_id.clone());
        let code = if failed {
            "background.task.failed"
        } else {
            "background.task.finished"
        };
        let spec = notice_codes::spec(code);
        let notice_id = if failed {
            format!("bg-fail:{}:{}", event.session_id, task.task_id)
        } else {
            format!("bg-finish:{}:{}", event.session_id, task.task_id)
        };
        let record = NoticeRecord {
            notice_id,
            code: code.into(),
            category: spec.family,
            topic: spec.topic,
            severity: if failed {
                Severity::Error
            } else {
                Severity::Info
            },
            lifecycle: NoticeLifecycle::Instant,
            scope: NoticeScope {
                session_id: Some(event.session_id.clone()),
                turn_id: event.turn_id.clone(),
                visibility: Some("session".into()),
            },
            actor: NoticeActor::Agent,
            model: None,
            links: Some(NoticeLinks {
                task_id: Some(task.task_id.clone()),
                turn_id: event.turn_id.clone(),
                ..Default::default()
            }),
            data: Some(NoticeData {
                task_title: Some(title.clone()),
                task_kind: Some(task.kind.clone()),
                exit_code: task.exit_code,
                reason: Some(task.status.clone()),
                ..Default::default()
            }),
            message: if failed {
                Some(format!(
                    "Background task failed: {title}{}",
                    task.exit_code
                        .map(|code| format!(" (exit {code})"))
                        .unwrap_or_default()
                ))
            } else {
                Some(format!("Background task finished: {title}"))
            },
            title: None,
            i18n_key: Some(spec.i18n_key.into()),
            params: Some(serde_json::json!({ "task": title, "status": task.status })),
            in_transcript: failed,
            counts_as_unread: failed,
            created_at: event.timestamp,
            updated_at: event.timestamp,
            anchor_seq: event.seq,
            source_event_id: Some(event.event_id.clone()),
            raw_code: None,
        };
        vec![self.upsert(record)]
    }

    fn on_background_lost(
        &mut self,
        event: &BerryEvent,
        task_id: &str,
        reason: Option<&str>,
    ) -> Vec<NoticeRecord> {
        if reason.is_some_and(|reason| reason.starts_with("promoted")) {
            return Vec::new();
        }
        let spec = notice_codes::spec("background.task.lost");
        let notice_id = format!(
            "bg-lost:{}:{}:{}",
            event.session_id,
            task_id,
            reason.unwrap_or("lost")
        );
        let record = NoticeRecord {
            notice_id,
            code: "background.task.lost".into(),
            category: spec.family,
            topic: spec.topic,
            severity: Severity::Warning,
            lifecycle: NoticeLifecycle::Instant,
            scope: NoticeScope {
                session_id: Some(event.session_id.clone()),
                turn_id: event.turn_id.clone(),
                visibility: Some("session".into()),
            },
            actor: NoticeActor::Hub,
            model: None,
            links: Some(NoticeLinks {
                task_id: Some(task_id.to_string()),
                turn_id: event.turn_id.clone(),
                ..Default::default()
            }),
            data: Some(NoticeData {
                task_title: Some(task_id.to_string()),
                reason: reason.map(str::to_string),
                ..Default::default()
            }),
            message: Some(format!(
                "Background task lost: {task_id}{}",
                reason
                    .map(|reason| format!(" ({reason})"))
                    .unwrap_or_default()
            )),
            title: None,
            i18n_key: Some(spec.i18n_key.into()),
            params: Some(serde_json::json!({ "task": task_id, "reason": reason })),
            in_transcript: true,
            counts_as_unread: true,
            created_at: event.timestamp,
            updated_at: event.timestamp,
            anchor_seq: event.seq,
            source_event_id: Some(event.event_id.clone()),
            raw_code: None,
        };
        vec![self.upsert(record)]
    }

    fn on_subagent_terminal(
        &mut self,
        event: &BerryEvent,
        agent_id: &str,
        title: &Option<String>,
        code: &str,
        error: Option<&str>,
    ) -> Vec<NoticeRecord> {
        let spec = notice_codes::spec(code);
        let failed = code == "subagent.failed";
        let name = title.clone().unwrap_or_else(|| agent_id.to_string());
        let notice_id = format!("subagent:{}:{}", event.session_id, agent_id);
        let record = NoticeRecord {
            notice_id,
            code: code.into(),
            category: spec.family,
            topic: spec.topic,
            severity: if failed {
                Severity::Error
            } else {
                Severity::Info
            },
            lifecycle: NoticeLifecycle::Instant,
            scope: NoticeScope {
                session_id: Some(event.session_id.clone()),
                turn_id: event.turn_id.clone(),
                visibility: Some("session".into()),
            },
            actor: NoticeActor::Agent,
            model: None,
            links: Some(NoticeLinks {
                agent_id: Some(agent_id.to_string()),
                turn_id: event.turn_id.clone(),
                ..Default::default()
            }),
            data: Some(NoticeData {
                task_title: Some(name.clone()),
                reason: error.map(str::to_string),
                ..Default::default()
            }),
            message: if failed {
                Some(format!(
                    "Subagent failed: {name}{}",
                    error.map(|e| format!(": {e}")).unwrap_or_default()
                ))
            } else {
                Some(format!("Subagent completed: {name}"))
            },
            title: None,
            i18n_key: Some(spec.i18n_key.into()),
            params: Some(serde_json::json!({ "title": name })),
            in_transcript: failed,
            counts_as_unread: failed,
            created_at: event.timestamp,
            updated_at: event.timestamp,
            anchor_seq: event.seq,
            source_event_id: Some(event.event_id.clone()),
            raw_code: None,
        };
        vec![self.upsert(record)]
    }

    fn on_workflow_terminal(
        &mut self,
        event: &BerryEvent,
        workflow_id: &str,
        name: &Option<String>,
        code: &str,
        error: Option<&str>,
        status: &str,
    ) -> Vec<NoticeRecord> {
        let spec = notice_codes::spec(code);
        let failed = code == "workflow.failed";
        let title = name.clone().unwrap_or_else(|| workflow_id.to_string());
        let notice_id = format!("workflow:{}:{}", event.session_id, workflow_id);
        let record = NoticeRecord {
            notice_id,
            code: code.into(),
            category: spec.family,
            topic: spec.topic,
            severity: if failed {
                Severity::Error
            } else {
                Severity::Info
            },
            lifecycle: NoticeLifecycle::Instant,
            scope: NoticeScope {
                session_id: Some(event.session_id.clone()),
                turn_id: event.turn_id.clone(),
                visibility: Some("session".into()),
            },
            actor: NoticeActor::Agent,
            model: None,
            links: Some(NoticeLinks {
                workflow_id: Some(workflow_id.to_string()),
                turn_id: event.turn_id.clone(),
                ..Default::default()
            }),
            data: Some(NoticeData {
                task_title: Some(title.clone()),
                reason: Some(status.to_string()),
                summary: error.map(str::to_string),
                ..Default::default()
            }),
            message: if failed {
                Some(format!(
                    "Workflow failed: {title}{}",
                    error.map(|e| format!(": {e}")).unwrap_or_default()
                ))
            } else if status == "backgrounded" {
                Some(format!("Workflow backgrounded: {title}"))
            } else {
                Some(format!("Workflow completed: {title}"))
            },
            title: None,
            i18n_key: Some(spec.i18n_key.into()),
            params: Some(serde_json::json!({ "name": title, "status": status })),
            in_transcript: failed,
            counts_as_unread: failed,
            created_at: event.timestamp,
            updated_at: event.timestamp,
            anchor_seq: event.seq,
            source_event_id: Some(event.event_id.clone()),
            raw_code: None,
        };
        vec![self.upsert(record)]
    }

    #[allow(clippy::too_many_arguments)]
    fn on_title_changed(
        &mut self,
        event: &BerryEvent,
        title: &str,
        previous_title: Option<&str>,
        actor: Option<&str>,
        reason: Option<&str>,
        cleared: Option<bool>,
        applied: Option<bool>,
        locked: Option<bool>,
        rename_id: Option<&str>,
    ) -> Vec<NoticeRecord> {
        let notice_id = format!("title:{}", event.session_id);
        let existing = self.records.get(&notice_id).cloned();
        let previous = previous_title.map(str::to_string).or_else(|| {
            existing
                .as_ref()
                .and_then(|record| record.data.as_ref())
                .and_then(|data| data.title_next.clone())
        });
        let actor_label = actor.unwrap_or("system");
        let cleared_now = cleared.unwrap_or(title.is_empty());
        let applied_now = applied.unwrap_or(true);
        let locked_now = locked.unwrap_or(false);
        let links = NoticeLinks {
            request_id: rename_id.map(str::to_string),
            ..Default::default()
        };
        let record = NoticeRecord {
            notice_id,
            code: "session.title.changed".into(),
            category: NoticeFamily::StateChange,
            topic: notice_codes::NoticeTopic::Session,
            severity: Severity::Info,
            lifecycle: NoticeLifecycle::Instant,
            scope: NoticeScope {
                session_id: Some(event.session_id.clone()),
                turn_id: None,
                visibility: Some("session".into()),
            },
            actor: match actor_label {
                "user" => NoticeActor::User,
                "agent" => NoticeActor::Agent,
                "hub" | "hub_auto" => NoticeActor::Hub,
                _ => NoticeActor::System,
            },
            model: None,
            links: Some(links),
            data: Some(NoticeData {
                title_previous: previous.clone(),
                title_next: Some(title.to_string()),
                actor: Some(actor_label.to_string()),
                reason: reason.map(str::to_string),
                expected: Some(applied_now && !cleared_now),
                ..Default::default()
            }),
            message: Some(match &previous {
                Some(prev) if !prev.is_empty() && !cleared_now && applied_now => {
                    format!("Title: {prev} → {title} ({actor_label})")
                }
                _ if cleared_now => format!("Title cleared ({actor_label})"),
                _ if !applied_now => format!("Title change ignored (locked) ({actor_label})"),
                _ => format!("Title: {title} ({actor_label})"),
            }),
            title: None,
            i18n_key: Some(notice_codes::spec("session.title.changed").i18n_key.into()),
            params: Some(serde_json::json!({
                "previousTitle": previous,
                "title": title,
                "actor": actor_label,
                "cleared": cleared_now,
                "applied": applied_now,
                "locked": locked_now,
            })),
            in_transcript: false,
            counts_as_unread: false,
            created_at: existing
                .as_ref()
                .map(|r| r.created_at)
                .unwrap_or(event.timestamp),
            updated_at: event.timestamp,
            anchor_seq: event.seq,
            source_event_id: Some(event.event_id.clone()),
            raw_code: None,
        };
        vec![self.upsert(record)]
    }

    #[allow(clippy::too_many_arguments)]
    fn on_direct_notice(
        &mut self,
        event: &BerryEvent,
        severity: Option<&str>,
        title: Option<&str>,
        description: Option<&str>,
        message: Option<&str>,
        code: Option<&str>,
        source: Option<&str>,
        data: Option<&serde_json::Value>,
        in_transcript: Option<bool>,
    ) -> Vec<NoticeRecord> {
        let raw_code = code.unwrap_or_default().trim();
        let canonical = if raw_code.is_empty() {
            "diag.legacy.notice"
        } else if notice_codes::is_known(raw_code) {
            notice_codes::canonical(raw_code)
        } else if raw_code.starts_with("alert.") {
            "alert.generic"
        } else {
            "diag.unknown"
        };
        let spec = notice_codes::spec(canonical);
        let severity = severity
            .and_then(parse_severity)
            .unwrap_or(spec.default_severity);
        let text = message
            .map(str::to_string)
            .or_else(|| title.map(str::to_string))
            .or_else(|| description.map(str::to_string));
        let in_transcript = match spec.transcript_default {
            notice_codes::TranscriptDefault::Always => true,
            notice_codes::TranscriptDefault::Never => in_transcript.unwrap_or(false),
            notice_codes::TranscriptDefault::TerminalOnly => in_transcript.unwrap_or(true),
            _ => in_transcript.unwrap_or(false),
        };
        let notice_id = format!("notice:{}", event.event_id);
        let record = NoticeRecord {
            notice_id,
            code: canonical.into(),
            raw_code: (canonical != raw_code && !raw_code.is_empty()).then(|| raw_code.to_string()),
            category: spec.family,
            topic: spec.topic,
            severity,
            lifecycle: match spec.lifecycle {
                notice_codes::LifecyclePattern::Instant => NoticeLifecycle::Instant,
                _ if canonical == "turn.stalled" => NoticeLifecycle::Instant,
                _ => NoticeLifecycle::Started,
            },
            scope: NoticeScope {
                session_id: Some(event.session_id.clone()),
                turn_id: event.turn_id.clone(),
                visibility: Some("session".into()),
            },
            actor: NoticeActor::System,
            model: None,
            links: None,
            data: data.and_then(notice_data_from_value),
            message: text,
            title: title.map(str::to_string),
            i18n_key: Some(spec.i18n_key.into()),
            params: None,
            in_transcript,
            counts_as_unread: in_transcript,
            created_at: event.timestamp,
            updated_at: event.timestamp,
            anchor_seq: event.seq,
            source_event_id: Some(event.event_id.clone()),
        };
        let _ = source;
        vec![self.upsert(record)]
    }

    fn on_usage_updated(
        &mut self,
        event: &BerryEvent,
        usage: &berry_protocol::UsageRecord,
    ) -> Vec<NoticeRecord> {
        let (Some(tokens), Some(window)) = (usage.context_tokens, usage.context_window) else {
            return Vec::new();
        };
        if tokens <= 0 || window <= 0 {
            return Vec::new();
        }
        let percent = ((tokens as f64 / window as f64) * 100.0).round() as u32;
        let model = usage
            .model
            .clone()
            .or_else(|| event.source.model.clone())
            .unwrap_or_else(|| "model".into());
        let turn_key = event.turn_id.clone().unwrap_or_else(|| "current".into());
        let overflow_key = format!("{turn_key}:{model}");
        let already = *self.overflow_emitted.get(&overflow_key).unwrap_or(&0);
        let prev = self.last_context.get(&event.session_id).copied();
        let explosion = prev.is_some_and(|prev| {
            prev.tokens > 0
                && (percent.saturating_sub(prev.percent) > 40
                    || ((tokens - prev.tokens) * 2 > prev.tokens))
        });
        self.last_context
            .insert(event.session_id.clone(), ContextReading { percent, tokens });
        let mut records = Vec::new();
        let mut max_level = already;
        for (level, threshold, severity, in_transcript) in [
            (1u8, 80u32, Severity::Warning, false),
            (2u8, 95u32, Severity::Error, false),
            (3u8, 100u32, Severity::Critical, true),
        ] {
            if percent >= threshold && level > already {
                max_level = max_level.max(level);
                let notice_id = format!(
                    "context-overflow:{}:{}:{}:{}",
                    event.session_id, turn_key, model, threshold
                );
                let record = NoticeRecord {
                    notice_id,
                    code: "context.overflow".into(),
                    category: NoticeFamily::StateChange,
                    topic: notice_codes::NoticeTopic::Context,
                    severity,
                    lifecycle: NoticeLifecycle::Instant,
                    scope: NoticeScope {
                        session_id: Some(event.session_id.clone()),
                        turn_id: event.turn_id.clone(),
                        visibility: Some("session".into()),
                    },
                    actor: NoticeActor::Hub,
                    model: Some(NoticeModel {
                        model: model.clone(),
                        display_name: Some(model.clone()),
                    }),
                    links: None,
                    data: Some(NoticeData {
                        model: Some(model.clone()),
                        display_name: Some(model.clone()),
                        tokens: Some(tokens),
                        context_window: Some(window),
                        window: Some(window),
                        percent: Some(percent),
                        threshold: Some(threshold),
                        explosion: Some(false),
                        ..Default::default()
                    }),
                    message: Some(format!(
                        "Context {percent}% full ({tokens}/{window}) on {model}"
                    )),
                    title: None,
                    i18n_key: Some(notice_codes::spec("context.overflow").i18n_key.into()),
                    params: Some(serde_json::json!({
                        "percent": percent,
                        "tokens": tokens,
                        "window": window,
                        "model": model,
                        "threshold": threshold,
                    })),
                    in_transcript,
                    counts_as_unread: in_transcript,
                    created_at: event.timestamp,
                    updated_at: event.timestamp,
                    anchor_seq: event.seq,
                    source_event_id: Some(event.event_id.clone()),
                    raw_code: None,
                };
                records.push(self.upsert(record));
            }
        }
        if explosion && percent < 100 {
            let notice_id = format!(
                "context-overflow:{}:{}:{}:explosion",
                event.session_id, turn_key, model
            );
            let record = NoticeRecord {
                notice_id,
                code: "context.overflow".into(),
                category: NoticeFamily::StateChange,
                topic: notice_codes::NoticeTopic::Context,
                severity: Severity::Critical,
                lifecycle: NoticeLifecycle::Instant,
                scope: NoticeScope {
                    session_id: Some(event.session_id.clone()),
                    turn_id: event.turn_id.clone(),
                    visibility: Some("session".into()),
                },
                actor: NoticeActor::Hub,
                model: Some(NoticeModel {
                    model: model.clone(),
                    display_name: Some(model.clone()),
                }),
                links: None,
                data: Some(NoticeData {
                    model: Some(model.clone()),
                    display_name: Some(model.clone()),
                    tokens: Some(tokens),
                    context_window: Some(window),
                    window: Some(window),
                    percent: Some(percent),
                    threshold: Some(100),
                    explosion: Some(true),
                    ..Default::default()
                }),
                message: Some(format!(
                    "Context {percent}% full ({tokens}/{window}) on {model} (rapid increase)"
                )),
                title: None,
                i18n_key: Some(notice_codes::spec("context.overflow").i18n_key.into()),
                params: Some(serde_json::json!({
                    "percent": percent,
                    "tokens": tokens,
                    "window": window,
                    "model": model,
                    "explosion": true,
                })),
                in_transcript: true,
                counts_as_unread: true,
                created_at: event.timestamp,
                updated_at: event.timestamp,
                anchor_seq: event.seq,
                source_event_id: Some(event.event_id.clone()),
                raw_code: None,
            };
            records.push(self.upsert(record));
        }
        if max_level > already {
            self.overflow_emitted.insert(overflow_key, max_level);
        }
        records
    }
}

fn parse_severity(raw: &str) -> Option<Severity> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "debug" => Some(Severity::Debug),
        "info" | "information" => Some(Severity::Info),
        "success" => Some(Severity::Success),
        "warning" | "warn" => Some(Severity::Warning),
        "error" => Some(Severity::Error),
        "critical" | "fatal" => Some(Severity::Critical),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use berry_protocol::{
        AgentStatusRecord, BackgroundTaskRecord, Channel, ErrorRecord, ModelSwitchReasonRecord,
        RateLimitRecord, SubagentRecord,
    };

    fn ev(payload: BerryEventPayload, ts: i64) -> BerryEvent {
        let mut event = BerryEvent::new("e", "s1", Channel::State, payload);
        event.timestamp = ts;
        event
    }

    #[test]
    fn error_retry_then_terminal_then_resolved_tracks_lifecycle_and_model() {
        let mut state = NoticeState::new();
        let error = ErrorRecord {
            id: "err-1".into(),
            kind: "gateway_timeout".into(),
            message: "504".into(),
            model: Some("glm-5.4".into()),
            http_status_code: Some(504),
            attempt: Some(1),
            max_attempts: Some(5),
            retry_after_ms: Some(3000),
            ..Default::default()
        };
        let retry = state.apply_event(&ev(
            BerryEventPayload::ErrorRetry {
                error: Some(error.clone()),
                attempt: Some(1),
                max_attempts: Some(5),
                retry_after_ms: Some(3000),
            },
            10,
        ));
        assert_eq!(retry.len(), 1);
        assert_eq!(retry[0].code, "model.error");
        assert_eq!(retry[0].lifecycle, NoticeLifecycle::Started);
        assert!(!retry[0].in_transcript);
        assert!(retry[0].message.as_deref().unwrap().contains("HTTP 504"));
        assert!(
            retry[0]
                .message
                .as_deref()
                .unwrap()
                .contains("retrying 1/5")
        );

        let terminal = state.apply_event(&ev(
            BerryEventPayload::ErrorOccurred {
                error: error.clone(),
            },
            20,
        ));
        assert_eq!(terminal[0].lifecycle, NoticeLifecycle::Terminal);
        assert!(terminal[0].in_transcript);
        assert!(
            terminal[0]
                .message
                .as_deref()
                .unwrap()
                .contains("Model glm-5.4 failed: gateway_timeout (HTTP 504)")
        );

        let resolved = state.apply_event(&ev(
            BerryEventPayload::ErrorResolved {
                error_id: Some("err-1".into()),
            },
            30,
        ));
        // Terminal outranks resolved: the weaker update is ignored and no
        // changed record is returned (so consumers do not re-notify it).
        assert!(resolved.is_empty());
        assert_eq!(
            state.records.get("model-error:s1:err-1").unwrap().lifecycle,
            NoticeLifecycle::Terminal
        );
    }

    #[test]
    fn retry_then_resolved_without_terminal_clears_transcript() {
        let mut state = NoticeState::new();
        let error = ErrorRecord {
            id: "err-2".into(),
            kind: "rate_limit".into(),
            model: Some("glm-5.4".into()),
            ..Default::default()
        };
        state.apply_event(&ev(
            BerryEventPayload::ErrorRetry {
                error: Some(error),
                attempt: Some(1),
                max_attempts: Some(3),
                retry_after_ms: None,
            },
            10,
        ));
        let resolved = state.apply_event(&ev(
            BerryEventPayload::ErrorResolved {
                error_id: Some("err-2".into()),
            },
            20,
        ));
        assert_eq!(resolved[0].lifecycle, NoticeLifecycle::Resolved);
        assert!(!resolved[0].counts_as_unread);
    }

    #[test]
    fn switch_and_error_merge_into_one_terminal_line_with_from_to() {
        let mut state = NoticeState::new();
        let error = ErrorRecord {
            id: "err-9".into(),
            kind: "gateway_timeout".into(),
            model: Some("model-a".into()),
            http_status_code: Some(504),
            ..Default::default()
        };
        state.apply_event(&ev(BerryEventPayload::ErrorOccurred { error }, 10));
        let transition = ModelTransitionRecord {
            switch_id: "ms-1".into(),
            phase: "applied".into(),
            from: Some(ModelRefRecord {
                model: "model-a".into(),
                ..Default::default()
            }),
            to: Some(ModelRefRecord {
                model: "model-b".into(),
                ..Default::default()
            }),
            cause: "error_fallback".into(),
            reason: Some(ModelSwitchReasonRecord {
                code: "gateway_timeout".into(),
                trigger_error_id: Some("err-9".into()),
                ..Default::default()
            }),
            trigger: "hub".into(),
            at: 11,
            ..Default::default()
        };
        let route = state.apply_event(&ev(
            BerryEventPayload::SessionModelChanged { transition },
            11,
        ));
        assert_eq!(route[0].code, "model.route.changed");
        assert!(!route[0].in_transcript);
        let error_notice = state.records.get("model-error:s1:err-9").unwrap();
        assert_eq!(
            error_notice.message.as_deref(),
            Some(
                "Model model-a failed: gateway_timeout (HTTP 504) — switched from model-a to model-b"
            )
        );
        assert_eq!(
            error_notice.data.as_ref().unwrap().to_model.as_deref(),
            Some("model-b")
        );
        assert_eq!(
            error_notice.links.as_ref().unwrap().switch_id.as_deref(),
            Some("ms-1")
        );
    }

    #[test]
    fn user_model_switch_is_not_a_transcript_row_while_spawn_fallback_is() {
        let mut state = NoticeState::new();
        let user_switch = ModelTransitionRecord {
            switch_id: "ms-user".into(),
            phase: "applied".into(),
            from: Some(ModelRefRecord {
                model: "a".into(),
                ..Default::default()
            }),
            to: Some(ModelRefRecord {
                model: "b".into(),
                ..Default::default()
            }),
            cause: "user_selected".into(),
            trigger: "user".into(),
            at: 1,
            ..Default::default()
        };
        let user = state.apply_event(&ev(
            BerryEventPayload::SessionModelChanged {
                transition: user_switch,
            },
            1,
        ));
        assert!(!user[0].in_transcript);
        assert!(!user[0].counts_as_unread);
        assert_eq!(
            user[0].message.as_deref(),
            Some("Model switched from a to b (user_selected)")
        );

        let fallback = ModelTransitionRecord {
            switch_id: "ms-fb".into(),
            phase: "applied".into(),
            from: Some(ModelRefRecord {
                model: "a".into(),
                ..Default::default()
            }),
            to: Some(ModelRefRecord {
                model: "b".into(),
                ..Default::default()
            }),
            cause: "spawn_fallback".into(),
            reason: Some(ModelSwitchReasonRecord {
                code: "model_unavailable".into(),
                ..Default::default()
            }),
            trigger: "planner".into(),
            at: 2,
            ..Default::default()
        };
        let fb = state.apply_event(&ev(
            BerryEventPayload::SessionModelChanged {
                transition: fallback,
            },
            2,
        ));
        assert!(fb[0].in_transcript);
        assert_eq!(
            fb[0].message.as_deref(),
            Some("Model switched from a to b (model_unavailable)")
        );
    }

    #[test]
    fn rate_limit_allowed_at_limit_stays_warning_and_later_allowed_resolves() {
        let mut state = NoticeState::new();
        let make = |allowed: bool, at_limit: bool, status: &str| RateLimitRecord {
            status: Some(status.into()),
            limit_type: Some("five_hour".into()),
            resets_at: Some(1000),
            allowed: Some(allowed),
            at_limit: Some(at_limit),
            model: Some("glm-5.4".into()),
            ..Default::default()
        };
        let warning = state.apply_event(&ev(
            BerryEventPayload::UsageRateLimit {
                info: make(true, true, "allowed"),
            },
            10,
        ));
        assert_eq!(warning[0].code, "model.rate_limited");
        assert_eq!(warning[0].lifecycle, NoticeLifecycle::Started);
        assert!(!warning[0].in_transcript);

        let resolved = state.apply_event(&ev(
            BerryEventPayload::UsageRateLimit {
                info: make(true, false, "allowed"),
            },
            20,
        ));
        assert_eq!(resolved[0].lifecycle, NoticeLifecycle::Resolved);
    }

    #[test]
    fn rate_limit_exhausted_is_terminal_and_transcript() {
        let mut state = NoticeState::new();
        let record = RateLimitRecord {
            status: Some("rejected".into()),
            limit_type: Some("five_hour".into()),
            resets_at: Some(1000),
            allowed: Some(false),
            retry_after_ms: Some(5000),
            model: Some("glm-5.4".into()),
            ..Default::default()
        };
        let out = state.apply_event(&ev(BerryEventPayload::UsageRateLimit { info: record }, 10));
        assert_eq!(out[0].lifecycle, NoticeLifecycle::Terminal);
        assert!(out[0].in_transcript);
        assert!(
            out[0]
                .message
                .as_deref()
                .unwrap()
                .contains("Rate limit reached")
        );
    }

    #[test]
    fn compaction_lifecycle_and_duration_derivation() {
        let mut state = NoticeState::new();
        let started = state.apply_event(&ev(
            BerryEventPayload::CompactionStarted {
                compaction_id: Some("c1".into()),
                trigger: Some("threshold".into()),
                tokens_before: Some(1200),

                context_window: None,
                model: None,
                provider: None,
                source_command_id: None,
            },
            100,
        ));
        assert_eq!(started[0].lifecycle, NoticeLifecycle::Started);
        assert!(!started[0].in_transcript);
        state.apply_event(&ev(
            BerryEventPayload::CompactionSummary {
                compaction_id: Some("c1".into()),
                summary: "brief".into(),

                model: None,
                provider: None,
                usage: None,
                max_tokens: None,
                shadowed_range: None,
                shadowed_seqs: None,
                source_command_id: None,
            },
            150,
        ));
        let done = state.apply_event(&ev(
            BerryEventPayload::CompactionCompleted {
                compaction_id: Some("c1".into()),
                tokens_before: Some(1200),
                tokens_after: Some(300),
                trigger: Some("threshold".into()),
                duration_ms: None,

                context_window: None,
                model: None,
                provider: None,
                summary_model: None,
                summary_provider: None,
                usage: None,
                source_command_id: None,
            },
            200,
        ));
        assert_eq!(done[0].lifecycle, NoticeLifecycle::Terminal);
        assert!(done[0].in_transcript);
        assert_eq!(done[0].data.as_ref().unwrap().duration_ms, Some(100));
        assert!(
            done[0]
                .message
                .as_deref()
                .unwrap()
                .contains("1200 → 300 tokens")
        );
    }

    #[test]
    fn compaction_failed_is_error_terminal() {
        let mut state = NoticeState::new();
        let out = state.apply_event(&ev(
            BerryEventPayload::CompactionFailed {
                compaction_id: Some("c2".into()),
                error: "boom".into(),

                trigger: None,
                error_kind: None,
                error_id: None,
                tokens_before: None,
                model: None,
                provider: None,
                retryable: None,
                source_command_id: None,
            },
            10,
        ));
        assert_eq!(out[0].severity, Severity::Error);
        assert_eq!(out[0].lifecycle, NoticeLifecycle::Terminal);
        assert!(out[0].in_transcript);
        assert_eq!(
            out[0].message.as_deref(),
            Some("Context compaction failed: boom")
        );
    }

    #[test]
    fn agent_exit_expected_is_audit_only_and_unexpected_is_error_row() {
        let mut state = NoticeState::new();
        let expected = AgentStatusRecord {
            status: "exited".into(),
            reason: "exit_zero".into(),
            expected: Some(true),
            exit_code: Some(0),
            ..Default::default()
        };
        let out = state.apply_event(&ev(
            BerryEventPayload::AgentStatusChanged { status: expected },
            10,
        ));
        assert_eq!(out[0].code, "agent.exited");
        assert!(!out[0].in_transcript);
        assert_eq!(out[0].severity, Severity::Info);

        let crashed = AgentStatusRecord {
            status: "crashed".into(),
            reason: "signal".into(),
            expected: Some(false),
            signal: Some("SIGKILL".into()),
            phase: Some("tool_running".into()),
            ..Default::default()
        };
        let out = state.apply_event(&ev(
            BerryEventPayload::AgentStatusChanged { status: crashed },
            20,
        ));
        assert_eq!(out[0].code, "agent.exited");
        assert!(out[0].in_transcript);
        assert_eq!(out[0].severity, Severity::Error);
        assert!(out[0].message.as_deref().unwrap().contains("SIGKILL"));
    }

    #[test]
    fn background_attention_failed_lost_and_promoted_rules() {
        let mut state = NoticeState::new();
        let mut task = BackgroundTaskRecord {
            task_id: "t1".into(),
            kind: "command".into(),
            label: Some("bun test".into()),
            status: "waiting".into(),
            ..Default::default()
        };
        let attention = state.apply_event(&ev(
            BerryEventPayload::BackgroundAttention { task: task.clone() },
            10,
        ));
        assert_eq!(attention[0].code, "background.task.attention");
        assert!(
            attention[0]
                .message
                .as_deref()
                .unwrap()
                .contains("needs attention")
        );
        assert!(!attention[0].in_transcript);

        task.status = "failed".into();
        task.exit_code = Some(2);
        let failed = state.apply_event(&ev(
            BerryEventPayload::BackgroundFinished { task: task.clone() },
            20,
        ));
        assert_eq!(failed[0].code, "background.task.failed");
        assert!(failed[0].in_transcript);
        assert!(failed[0].message.as_deref().unwrap().contains("exit 2"));

        let promoted = state.apply_event(&ev(
            BerryEventPayload::BackgroundLost {
                task_id: "call-1".into(),
                reason: Some("promoted".into()),
            },
            30,
        ));
        assert!(promoted.is_empty());

        let lost = state.apply_event(&ev(
            BerryEventPayload::BackgroundLost {
                task_id: "t1".into(),
                reason: Some("runner_offline".into()),
            },
            40,
        ));
        assert_eq!(lost[0].code, "background.task.lost");
    }

    #[test]
    fn context_overflow_thresholds_and_explosion() {
        let mut state = NoticeState::new();
        let out = state.apply_event(&ev(
            BerryEventPayload::UsageUpdated {
                usage: berry_protocol::UsageRecord {
                    context_tokens: Some(85_000),
                    context_window: Some(100_000),
                    model: Some("glm-5.4".into()),
                    ..Default::default()
                },
            },
            10,
        ));
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].code, "context.overflow");
        assert_eq!(out[0].data.as_ref().unwrap().threshold, Some(80));
        assert!(!out[0].in_transcript);

        let out = state.apply_event(&ev(
            BerryEventPayload::UsageUpdated {
                usage: berry_protocol::UsageRecord {
                    context_tokens: Some(100_000),
                    context_window: Some(100_000),
                    model: Some("glm-5.4".into()),
                    ..Default::default()
                },
            },
            20,
        ));
        assert!(
            out.iter()
                .any(|n| n.data.as_ref().unwrap().threshold == Some(95))
        );
        assert!(
            out.iter()
                .any(|n| n.data.as_ref().unwrap().threshold == Some(100) && n.in_transcript)
        );

        let out = state.apply_event(&ev(
            BerryEventPayload::UsageUpdated {
                usage: berry_protocol::UsageRecord {
                    context_tokens: Some(99_500),
                    context_window: Some(200_000),
                    model: Some("glm-5.4".into()),
                    ..Default::default()
                },
            },
            30,
        ));
        // Drop from 99% to 49.75% is not an explosion; no new rows.
        assert!(out.is_empty());
    }

    #[test]
    fn direct_notice_maps_legacy_and_unknown_codes() {
        let mut state = NoticeState::new();
        let legacy = state.apply_event(&ev(
            BerryEventPayload::Notice {
                severity: Some("warning".into()),
                title: None,
                description: None,
                message: Some("hello".into()),
                code: None,
                source: None,
                data: None,
                in_transcript: Some(false),
            },
            10,
        ));
        assert_eq!(legacy[0].code, "diag.legacy.notice");
        assert_eq!(legacy[0].severity, Severity::Warning);

        let mut unknown_event = ev(
            BerryEventPayload::Notice {
                severity: None,
                title: Some("Future".into()),
                description: None,
                message: Some("x".into()),
                code: Some("future.code".into()),
                source: None,
                data: None,
                in_transcript: None,
            },
            20,
        );
        unknown_event.event_id = "e2".into();
        let unknown = state.apply_event(&unknown_event);
        assert_eq!(unknown[0].code, "diag.unknown");
        assert_eq!(unknown[0].raw_code.as_deref(), Some("future.code"));
        assert!(!unknown[0].in_transcript);
    }

    #[test]
    fn subagent_and_workflow_terminal_notices() {
        let mut state = NoticeState::new();
        let sub = SubagentRecord {
            agent_id: "a1".into(),
            title: Some("Review".into()),
            status: "failed".into(),
            error: Some("boom".into()),
            ..Default::default()
        };
        let out = state.apply_event(&ev(BerryEventPayload::SubagentFailed { subagent: sub }, 10));
        assert_eq!(out[0].code, "subagent.failed");
        assert!(out[0].in_transcript);
        assert!(
            out[0]
                .message
                .as_deref()
                .unwrap()
                .contains("Subagent failed: Review")
        );
    }

    #[test]
    fn switch_first_retry_switch_and_error_first_all_merge_terminal_copy() {
        let transition = |switch_id: &str, trigger: &str| ModelTransitionRecord {
            switch_id: switch_id.into(),
            phase: "applied".into(),
            from: Some(ModelRefRecord {
                model: "model-a".into(),
                ..Default::default()
            }),
            to: Some(ModelRefRecord {
                model: "model-b".into(),
                ..Default::default()
            }),
            cause: "error_fallback".into(),
            reason: Some(ModelSwitchReasonRecord {
                code: "gateway_timeout".into(),
                trigger_error_id: Some(trigger.into()),
                ..Default::default()
            }),
            trigger: "hub".into(),
            at: 20,
            ..Default::default()
        };

        // switch-first: the error arrives after the applied fallback switch.
        let mut state = NoticeState::new();
        state.apply_event(&ev(
            BerryEventPayload::SessionModelChanged {
                transition: transition("ms-first", "err-first"),
            },
            20,
        ));
        let error = ErrorRecord {
            id: "err-first".into(),
            kind: "gateway_timeout".into(),
            model: Some("model-a".into()),
            http_status_code: Some(504),
            ..Default::default()
        };
        let out = state.apply_event(&ev(BerryEventPayload::ErrorOccurred { error }, 21));
        let notice = out
            .iter()
            .find(|record| record.code == "model.error")
            .expect("error notice");
        assert!(
            notice
                .message
                .as_deref()
                .unwrap()
                .contains("switched from model-a to model-b")
        );
        assert_eq!(
            notice.data.as_ref().unwrap().to_model.as_deref(),
            Some("model-b")
        );

        // retry -> switch -> terminal: terminal keeps the merged line after the
        // switch was applied while the retry record was still open.
        let mut state = NoticeState::new();
        let retry_error = ErrorRecord {
            id: "err-retry".into(),
            kind: "gateway_timeout".into(),
            model: Some("model-a".into()),
            http_status_code: Some(504),
            ..Default::default()
        };
        state.apply_event(&ev(
            BerryEventPayload::ErrorRetry {
                error: Some(retry_error.clone()),
                attempt: Some(1),
                max_attempts: Some(3),
                retry_after_ms: Some(500),
            },
            10,
        ));
        state.apply_event(&ev(
            BerryEventPayload::SessionModelChanged {
                transition: transition("ms-retry", "err-retry"),
            },
            11,
        ));
        let out = state.apply_event(&ev(
            BerryEventPayload::ErrorOccurred { error: retry_error },
            12,
        ));
        let terminal = out
            .iter()
            .find(|record| record.lifecycle == NoticeLifecycle::Terminal)
            .expect("terminal error notice");
        assert!(
            terminal
                .message
                .as_deref()
                .unwrap()
                .contains("switched from model-a to model-b")
        );
        assert_eq!(
            terminal.data.as_ref().unwrap().to_model.as_deref(),
            Some("model-b")
        );
    }

    #[test]
    fn per_code_error_notice_ids_follow_registry_templates() {
        let mut state = NoticeState::new();
        let mut event = ev(
            BerryEventPayload::ErrorOccurred {
                error: ErrorRecord {
                    id: "e-context".into(),
                    kind: "context_length".into(),
                    model: Some("m1".into()),
                    ..Default::default()
                },
            },
            10,
        );
        event.turn_id = Some("turn-1".into());
        let out = state.apply_event(&event);
        assert_eq!(out[0].code, "context.too_long");
        assert_eq!(out[0].notice_id, "context-too-long:s1:turn-1:m1");

        let auth = state.apply_event(&ev(
            BerryEventPayload::ErrorOccurred {
                error: ErrorRecord {
                    id: "e-auth".into(),
                    kind: "auth".into(),
                    model: Some("m1".into()),
                    code: Some("invalid_api_key".into()),
                    ..Default::default()
                },
            },
            11,
        ));
        assert_eq!(auth[0].code, "model.auth_failed");
        assert_eq!(auth[0].notice_id, "model-auth:s1:m1:invalid_api_key");
    }
}
