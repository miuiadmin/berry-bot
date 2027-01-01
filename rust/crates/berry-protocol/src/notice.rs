//! Canonical derived `NoticeRecord` (`W5-6`).
//!
//! This is the single shape every surface consumes: timeline rows, inline
//! status, toasts, Web Push, webhook/Telegram/ServerChan, bot ledger and the
//! audit trail. It is derived from typed `BerryEvent`s by `berry-domain`; it
//! is not a second event log.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::notice_codes::{NoticeFamily, NoticeTopic, Severity};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum NoticeLifecycle {
    #[default]
    Instant,
    Started,
    Updated,
    Resolved,
    Terminal,
}

impl NoticeLifecycle {
    /// Merge precedence: terminal > resolved > updated > started; instant is
    /// terminal-equivalent for display purposes.
    pub fn rank(self) -> u8 {
        match self {
            Self::Started => 1,
            Self::Updated => 2,
            Self::Resolved => 3,
            Self::Instant | Self::Terminal => 4,
        }
    }

    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Instant | Self::Terminal | Self::Resolved)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct NoticeScope {
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub turn_id: Option<String>,
    /// `session` | `namespace` | `global`
    #[serde(default)]
    pub visibility: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum NoticeActor {
    #[default]
    Hub,
    User,
    Agent,
    Runner,
    Relay,
    System,
    #[serde(other)]
    Unknown,
}

/// Public-safe model identity rendered in user-visible copy. Internal fields
/// (`provider`, `sourceId`, `gateway`) stay on the event's `ModelRefRecord`
/// and are never projected into outbound notification text.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct NoticeModel {
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub display_name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct NoticeLinks {
    #[serde(default)]
    pub error_id: Option<String>,
    #[serde(default)]
    pub switch_id: Option<String>,
    #[serde(default)]
    pub compaction_id: Option<String>,
    #[serde(default)]
    pub turn_id: Option<String>,
    #[serde(default)]
    pub request_id: Option<String>,
    #[serde(default)]
    pub task_id: Option<String>,
    #[serde(default)]
    pub agent_id: Option<String>,
    #[serde(default)]
    pub workflow_id: Option<String>,
    #[serde(default)]
    pub route_event_id: Option<String>,
    #[serde(default)]
    pub switched_from_error_id: Option<String>,
    #[serde(default)]
    pub parent_event_id: Option<String>,
    #[serde(default)]
    pub caused_by_error_id: Option<String>,
    #[serde(default)]
    pub switch_id_trigger: Option<String>,
}

/// Typed superset of detail fields for `NoticeRecord.data`. Only fields
/// relevant to the code are populated; serialization skips absent fields.
/// Outbound copy uses a whitelisted subset and never includes raw provider
/// bodies or internal routing labels.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct NoticeData {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub http_status: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attempt: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_attempts: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_after_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_in_sec: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tokens_before: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tokens_after: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tokens: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub percent: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub threshold: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub explosion: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trigger: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signal: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub phase: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resets_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_after_sec: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub occurrence: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub silence_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title_previous: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title_next: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actor: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct NoticeRecord {
    pub notice_id: String,
    /// Canonical registry code (`diag.unknown` when unknown).
    pub code: String,
    /// Raw input code when it differed from the canonical code.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw_code: Option<String>,
    pub category: NoticeFamily,
    pub topic: NoticeTopic,
    pub severity: Severity,
    pub lifecycle: NoticeLifecycle,
    #[serde(default)]
    pub scope: NoticeScope,
    pub actor: NoticeActor,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<NoticeModel>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub links: Option<NoticeLinks>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<NoticeData>,
    /// Redacted fallback copy for old clients/plain clients; new clients
    /// render `i18n_key` + `params`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub i18n_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<Value>,
    pub in_transcript: bool,
    pub counts_as_unread: bool,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(default)]
    pub anchor_seq: Option<i64>,
    #[serde(default)]
    pub source_event_id: Option<String>,
}

impl NoticeRecord {
    pub fn is_terminal(&self) -> bool {
        self.lifecycle.is_terminal()
    }

    pub fn is_active(&self) -> bool {
        !self.lifecycle.is_terminal()
    }

    /// Merge a later lifecycle update for the same `noticeId`. Lower-ranked
    /// late events are ignored; a higher-ranked update replaces fields.
    pub fn merge(&mut self, incoming: &NoticeRecord) {
        if incoming.lifecycle.rank() < self.lifecycle.rank() {
            return;
        }
        let same_rank = incoming.lifecycle.rank() == self.lifecycle.rank();
        self.code = incoming.code.clone();
        if incoming.raw_code.is_some() {
            self.raw_code = incoming.raw_code.clone();
        }
        self.category = incoming.category;
        self.topic = incoming.topic;
        self.severity = incoming.severity;
        self.lifecycle = incoming.lifecycle;
        if incoming.scope.session_id.is_some() {
            self.scope.session_id = incoming.scope.session_id.clone();
        }
        if incoming.scope.turn_id.is_some() {
            self.scope.turn_id = incoming.scope.turn_id.clone();
        }
        if incoming.scope.visibility.is_some() {
            self.scope.visibility = incoming.scope.visibility.clone();
        }
        self.actor = incoming.actor;
        if incoming.model.is_some() {
            self.model = incoming.model.clone();
        }
        if let Some(incoming_links) = &incoming.links {
            let mut links = self.links.take().unwrap_or_default();
            merge_links(&mut links, incoming_links);
            self.links = Some(links);
        }
        if incoming.data.is_some() {
            self.data = incoming.data.clone();
        }
        if incoming.message.is_some() {
            self.message = incoming.message.clone();
        }
        if incoming.title.is_some() {
            self.title = incoming.title.clone();
        }
        if incoming.i18n_key.is_some() {
            self.i18n_key = incoming.i18n_key.clone();
        }
        if incoming.params.is_some() {
            self.params = incoming.params.clone();
        }
        // Same-rank duplicate: keep the latest signal for display flags/seq.
        if !same_rank || incoming.in_transcript || !self.in_transcript {
            self.in_transcript = incoming.in_transcript;
        }
        self.counts_as_unread = incoming.counts_as_unread || (same_rank && self.counts_as_unread);
        self.updated_at = incoming.updated_at.max(self.updated_at);
        if incoming.anchor_seq.is_some() {
            self.anchor_seq = incoming.anchor_seq;
        }
        if incoming.source_event_id.is_some() {
            self.source_event_id = incoming.source_event_id.clone();
        }
    }
}

fn merge_links(dst: &mut NoticeLinks, src: &NoticeLinks) {
    macro_rules! take {
        ($($f:ident),+ $(,)?) => {
            $(if src.$f.is_some() { dst.$f = src.$f.clone(); })+
        };
    }
    take!(
        error_id,
        switch_id,
        compaction_id,
        turn_id,
        request_id,
        task_id,
        agent_id,
        workflow_id,
        route_event_id,
        switched_from_error_id,
        parent_event_id,
        caused_by_error_id,
        switch_id_trigger,
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rec(id: &str, lifecycle: NoticeLifecycle) -> NoticeRecord {
        NoticeRecord {
            notice_id: id.into(),
            code: "model.error".into(),
            category: NoticeFamily::StateChange,
            topic: NoticeTopic::Model,
            severity: Severity::Error,
            lifecycle,
            created_at: 1,
            updated_at: 1,
            ..Default::default()
        }
    }

    #[test]
    fn merge_respects_lifecycle_precedence() {
        let mut current = rec("n1", NoticeLifecycle::Started);
        current.message = Some("retrying".into());
        let mut terminal = rec("n1", NoticeLifecycle::Terminal);
        terminal.message = Some("failed".into());
        terminal.in_transcript = true;
        terminal.counts_as_unread = true;
        current.merge(&terminal);
        assert_eq!(current.lifecycle, NoticeLifecycle::Terminal);
        assert_eq!(current.message.as_deref(), Some("failed"));
        assert!(current.in_transcript);

        // Late `started` after terminal is ignored.
        let mut late = rec("n1", NoticeLifecycle::Started);
        late.message = Some("retrying again".into());
        current.merge(&late);
        assert_eq!(current.message.as_deref(), Some("failed"));
        assert_eq!(current.lifecycle, NoticeLifecycle::Terminal);
    }

    #[test]
    fn links_merge_without_losing_earlier_ids() {
        let mut current = rec("n1", NoticeLifecycle::Terminal);
        current.links = Some(NoticeLinks {
            error_id: Some("err-1".into()),
            ..Default::default()
        });
        let mut incoming = rec("n1", NoticeLifecycle::Terminal);
        incoming.links = Some(NoticeLinks {
            switch_id: Some("ms-1".into()),
            ..Default::default()
        });
        current.merge(&incoming);
        let links = current.links.unwrap();
        assert_eq!(links.error_id.as_deref(), Some("err-1"));
        assert_eq!(links.switch_id.as_deref(), Some("ms-1"));
    }
}
