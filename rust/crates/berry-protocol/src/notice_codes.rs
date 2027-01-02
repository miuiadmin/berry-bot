//! Unified notice-code registry (`W5-6`).
//!
//! One metadata source for every notification/derived state record:
//! family, topic, default severity, lifecycle, transcript default, channels,
//! dedupe/coalesce, i18n key, sensitivity, owner and source events.
//! Adapters and hub code must not invent ad-hoc copy or per-surface routing
//! rules outside this table.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum NoticeFamily {
    #[default]
    StateChange,
    Diagnostic,
    NoticeLine,
    Alert,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum NoticeTopic {
    #[default]
    Session,
    Model,
    Context,
    Agent,
    Turn,
    Permission,
    Tool,
    Background,
    System,
    Alert,
}

#[derive(
    Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, Default, JsonSchema,
)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum Severity {
    Debug,
    #[default]
    Info,
    Success,
    Warning,
    Error,
    Critical,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum TranscriptDefault {
    Always,
    #[default]
    Never,
    TerminalOnly,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum LifecyclePattern {
    #[default]
    Instant,
    StartedResolved,
    /// started / updated / resolved / terminal
    Full,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum Sensitivity {
    #[default]
    Public,
    Internal,
    Sensitive,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum NoticeOwner {
    #[default]
    Hub,
    Agent,
    Runner,
    Relay,
    User,
    System,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct ChannelMask(pub u32);

impl ChannelMask {
    pub const NONE: Self = Self(0);
    pub const TRANSCRIPT: Self = Self(1 << 0);
    pub const INLINE: Self = Self(1 << 1);
    pub const TOAST: Self = Self(1 << 2);
    pub const PUSH: Self = Self(1 << 3);
    pub const WEBHOOK: Self = Self(1 << 4);
    pub const TELEGRAM: Self = Self(1 << 5);
    pub const SERVERCHAN: Self = Self(1 << 6);
    pub const BOT: Self = Self(1 << 7);
    pub const AUDIT: Self = Self(1 << 8);

    pub const fn union(self, other: Self) -> Self {
        Self(self.0 | other.0)
    }

    pub const fn contains(self, other: Self) -> bool {
        (self.0 & other.0) == other.0
    }

    pub const fn has_any(self) -> bool {
        self.0 != 0
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DedupeSpec {
    pub key_template: &'static str,
    pub window_ms: i64,
    pub max_occurrences: u32,
    pub coalesce_ms: i64,
}

impl DedupeSpec {
    /// Render a registry `key_template` (`"perm:{requestId}"`, etc.) from
    /// extracted fields; any missing placeholder falls back to the notice id
    /// so an incomplete payload never collapses unrelated notices.
    pub fn render_key(
        &self,
        fields: &std::collections::BTreeMap<String, String>,
        notice_id: &str,
    ) -> String {
        let mut out = String::with_capacity(self.key_template.len() + 32);
        let mut rest = self.key_template;
        while let Some(open) = rest.find('{') {
            out.push_str(&rest[..open]);
            let after = &rest[open + 1..];
            let Some(close) = after.find('}') else {
                out.push_str(&rest[open..]);
                rest = "";
                break;
            };
            let name = &after[..close];
            match fields.get(name) {
                Some(value) if !value.is_empty() => out.push_str(value),
                _ => out.push_str(notice_id),
            }
            rest = &after[close + 1..];
        }
        out.push_str(rest);
        out
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NoticeCodeSpec {
    pub code: &'static str,
    pub aliases: &'static [&'static str],
    pub family: NoticeFamily,
    pub topic: NoticeTopic,
    pub default_severity: Severity,
    pub transcript_default: TranscriptDefault,
    pub lifecycle: LifecyclePattern,
    pub channels: ChannelMask,
    pub dedupe: DedupeSpec,
    pub i18n_key: &'static str,
    pub sensitivity: Sensitivity,
    pub owner: NoticeOwner,
    pub source_events: &'static [&'static str],
}

const fn no_dedupe() -> DedupeSpec {
    DedupeSpec {
        key_template: "{eventId}",
        window_ms: 0,
        max_occurrences: 0,
        coalesce_ms: 0,
    }
}

macro_rules! spec {
    (
        $code:literal, aliases: [$($alias:literal),* $(,)?],
        $family:ident, $topic:ident, $sev:ident,
        transcript: $tr:ident, lifecycle: $lc:ident,
        channels: [$($ch:ident)|* $(,)?],
        dedupe: $key:literal / $window:literal / $max:literal / $coalesce:literal,
        i18n: $i18n:literal, sensitivity: $sens:ident, owner: $owner:ident,
        sources: [$($src:literal),* $(,)?]
    ) => {
        NoticeCodeSpec {
            code: $code,
            aliases: &[$($alias),*],
            family: NoticeFamily::$family,
            topic: NoticeTopic::$topic,
            default_severity: Severity::$sev,
            transcript_default: TranscriptDefault::$tr,
            lifecycle: LifecyclePattern::$lc,
            channels: ChannelMask::NONE $(.union(ChannelMask::$ch))*,
            dedupe: DedupeSpec {
                key_template: $key,
                window_ms: $window,
                max_occurrences: $max,
                coalesce_ms: $coalesce,
            },
            i18n_key: $i18n,
            sensitivity: Sensitivity::$sens,
            owner: NoticeOwner::$owner,
            source_events: &[$($src),*],
        }
    };
}

/// The complete registry. Order is documentation order; lookup is linear over
/// a small static slice.
pub static NOTICE_CODES: &[NoticeCodeSpec] = &[
    spec!(
        "session.title.changed", aliases: [],
        StateChange, Session, Info,
        transcript: Never, lifecycle: Instant,
        channels: [INLINE],
        dedupe: "title:{session}" / 0 / 1 / 0,
        i18n: "notice.session.title.changed", sensitivity: Public, owner: Hub,
        sources: ["session.title.changed"]
    ),
    spec!(
        "model.route.changed", aliases: ["model_rerouted"],
        StateChange, Model, Info,
        transcript: TerminalOnly, lifecycle: Instant,
        channels: [TRANSCRIPT | INLINE | TOAST | PUSH | WEBHOOK | TELEGRAM],
        dedupe: "model-route:{session}:{switchId}" / 0 / 1 / 2000,
        i18n: "notice.model.route.changed", sensitivity: Public, owner: Hub,
        sources: ["session.model.changed", "session.config.changed"]
    ),
    spec!(
        "model.switch_refused", aliases: [],
        StateChange, Model, Warning,
        transcript: Never, lifecycle: Instant,
        channels: [INLINE | TOAST | PUSH],
        dedupe: "switch-refused:{session}:{switchId}" / 0 / 1 / 0,
        i18n: "notice.model.switch_refused", sensitivity: Public, owner: Hub,
        sources: ["session.model.changed"]
    ),
    spec!(
        "model.error", aliases: [],
        StateChange, Model, Error,
        transcript: TerminalOnly, lifecycle: Full,
        channels: [TRANSCRIPT | INLINE | PUSH | WEBHOOK | TELEGRAM],
        dedupe: "model-error:{session}:{errorChainId}" / 60000 / 2 / 0,
        i18n: "notice.model.error", sensitivity: Public, owner: Agent,
        sources: ["error.occurred", "error.retry", "error.resolved"]
    ),
    spec!(
        "model.rate_limited", aliases: [],
        StateChange, Model, Warning,
        transcript: TerminalOnly, lifecycle: Full,
        channels: [TRANSCRIPT | INLINE | TOAST | PUSH | WEBHOOK | TELEGRAM],
        dedupe: "rate:{session}:{model}:{limitType}:{resetsAt}" / 0 / 1 / 0,
        i18n: "notice.model.rate_limited", sensitivity: Public, owner: Agent,
        sources: ["usage.rate_limit", "error.retry", "error.resolved"]
    ),
    spec!(
        "model.quota_exhausted", aliases: [],
        StateChange, Model, Error,
        transcript: Always, lifecycle: Instant,
        channels: [TRANSCRIPT | INLINE | PUSH | WEBHOOK | TELEGRAM],
        dedupe: "quota:{session}:{model}:{scope}" / 86400000 / 1 / 0,
        i18n: "notice.model.quota_exhausted", sensitivity: Public, owner: Agent,
        sources: ["error.occurred"]
    ),
    spec!(
        "model.auth_failed", aliases: [],
        StateChange, Model, Error,
        transcript: Always, lifecycle: Instant,
        channels: [TRANSCRIPT | INLINE | PUSH | WEBHOOK | TELEGRAM],
        dedupe: "model-auth:{session}:{model}:{code}" / 86400000 / 1 / 0,
        i18n: "notice.model.auth_failed", sensitivity: Public, owner: Agent,
        sources: ["error.occurred"]
    ),
    spec!(
        "context.compaction", aliases: [],
        StateChange, Context, Info,
        transcript: TerminalOnly, lifecycle: Full,
        channels: [TRANSCRIPT | INLINE | PUSH | WEBHOOK | TELEGRAM],
        dedupe: "compaction:{session}:{compactionId}" / 0 / 1 / 0,
        i18n: "notice.context.compaction", sensitivity: Internal, owner: Agent,
        sources: [
            "context.compaction.started",
            "context.compaction.summary",
            "context.compaction.completed",
            "context.compaction.failed"
        ]
    ),
    spec!(
        "context.too_long", aliases: [],
        StateChange, Context, Error,
        transcript: Always, lifecycle: Instant,
        channels: [TRANSCRIPT | INLINE | PUSH | WEBHOOK | TELEGRAM],
        dedupe: "context-too-long:{session}:{turn}:{model}" / 0 / 1 / 0,
        i18n: "notice.context.too_long", sensitivity: Public, owner: Agent,
        sources: ["error.occurred"]
    ),
    spec!(
        "context.overflow", aliases: [],
        StateChange, Context, Warning,
        transcript: Never, lifecycle: Instant,
        channels: [TRANSCRIPT | INLINE | PUSH | AUDIT],
        dedupe: "context-overflow:{session}:{turn}:{model}:{threshold}" / 0 / 1 / 0,
        i18n: "notice.context.overflow", sensitivity: Public, owner: Hub,
        sources: ["usage.updated"]
    ),
    spec!(
        "agent.exited", aliases: [],
        StateChange, Agent, Info,
        transcript: TerminalOnly, lifecycle: Instant,
        channels: [TRANSCRIPT | INLINE | PUSH | WEBHOOK | TELEGRAM],
        dedupe: "agent-exit:{session}:{turn}" / 0 / 1 / 0,
        i18n: "notice.agent.exited", sensitivity: Public, owner: Runner,
        sources: ["agent.status.changed", "error.occurred"]
    ),
    spec!(
        "agent.abnormal", aliases: [],
        StateChange, Agent, Error,
        transcript: Always, lifecycle: Instant,
        channels: [TRANSCRIPT | INLINE | PUSH | WEBHOOK | TELEGRAM],
        dedupe: "agent-abnormal:{session}:{turn}:{reason}" / 0 / 1 / 0,
        i18n: "notice.agent.abnormal", sensitivity: Public, owner: Runner,
        sources: ["agent.status.changed", "error.occurred"]
    ),
    spec!(
        "background.task.attention", aliases: [],
        StateChange, Background, Warning,
        transcript: Never, lifecycle: Instant,
        channels: [INLINE | TOAST | PUSH | WEBHOOK | TELEGRAM],
        dedupe: "bg-attention:{session}:{taskId}:{attentionAt}" / 0 / 1 / 0,
        i18n: "notice.background.task.attention", sensitivity: Public, owner: Agent,
        sources: ["background.attention"]
    ),
    spec!(
        "background.task.failed", aliases: [],
        StateChange, Background, Error,
        transcript: TerminalOnly, lifecycle: Instant,
        channels: [TRANSCRIPT | INLINE | PUSH | WEBHOOK | TELEGRAM],
        dedupe: "bg-fail:{session}:{taskId}" / 0 / 1 / 0,
        i18n: "notice.background.task.failed", sensitivity: Public, owner: Agent,
        sources: ["background.finished"]
    ),
    spec!(
        "background.task.lost", aliases: [],
        StateChange, Background, Warning,
        transcript: TerminalOnly, lifecycle: Instant,
        channels: [INLINE | PUSH | WEBHOOK | TELEGRAM],
        dedupe: "bg-lost:{session}:{taskId}:{reason}" / 0 / 1 / 0,
        i18n: "notice.background.task.lost", sensitivity: Public, owner: Hub,
        sources: ["background.lost"]
    ),
    spec!(
        "background.task.finished", aliases: [],
        StateChange, Background, Info,
        transcript: Never, lifecycle: Instant,
        channels: [INLINE | AUDIT],
        dedupe: "bg-finish:{session}:{taskId}" / 0 / 1 / 0,
        i18n: "notice.background.task.finished", sensitivity: Internal, owner: Agent,
        sources: ["background.finished"]
    ),
    spec!(
        "background.task.progress", aliases: [],
        StateChange, Background, Info,
        transcript: Never, lifecycle: Instant,
        channels: [INLINE],
        dedupe: "bg-progress:{session}:{taskId}" / 0 / 1 / 500,
        i18n: "notice.background.task.progress", sensitivity: Internal, owner: Agent,
        sources: ["background.started", "background.updated", "background.snapshot"]
    ),
    spec!(
        "subagent.completed", aliases: [],
        StateChange, Agent, Info,
        transcript: Never, lifecycle: Instant,
        channels: [INLINE],
        dedupe: "subagent:{session}:{agentId}" / 0 / 1 / 0,
        i18n: "notice.subagent.completed", sensitivity: Internal, owner: Agent,
        sources: ["subagent.completed"]
    ),
    spec!(
        "subagent.failed", aliases: [],
        StateChange, Agent, Error,
        transcript: Always, lifecycle: Instant,
        channels: [TRANSCRIPT | INLINE | PUSH | WEBHOOK | TELEGRAM],
        dedupe: "subagent:{session}:{agentId}" / 0 / 1 / 0,
        i18n: "notice.subagent.failed", sensitivity: Public, owner: Agent,
        sources: ["subagent.failed", "subagent.cancelled"]
    ),
    spec!(
        "workflow.completed", aliases: [],
        StateChange, Background, Info,
        transcript: Never, lifecycle: Instant,
        channels: [INLINE],
        dedupe: "workflow:{session}:{workflowId}" / 0 / 1 / 0,
        i18n: "notice.workflow.completed", sensitivity: Internal, owner: Agent,
        sources: ["workflow.completed", "workflow.backgrounded"]
    ),
    spec!(
        "workflow.failed", aliases: [],
        StateChange, Background, Error,
        transcript: Always, lifecycle: Instant,
        channels: [TRANSCRIPT | INLINE | PUSH | WEBHOOK | TELEGRAM],
        dedupe: "workflow:{session}:{workflowId}" / 0 / 1 / 0,
        i18n: "notice.workflow.failed", sensitivity: Public, owner: Agent,
        sources: ["workflow.failed", "workflow.cancelled"]
    ),
    spec!(
        "turn.stalled", aliases: [],
        NoticeLine, Turn, Warning,
        transcript: Always, lifecycle: Instant,
        channels: [TRANSCRIPT | PUSH | WEBHOOK | TELEGRAM],
        dedupe: "stall:{session}:{turn}:{occurrence}" / 0 / 6 / 0,
        i18n: "notice.turn.stalled", sensitivity: Public, owner: Hub,
        sources: ["notice"]
    ),
    spec!(
        "turn.queued", aliases: [],
        NoticeLine, Turn, Info,
        transcript: Always, lifecycle: Instant,
        channels: [TRANSCRIPT | INLINE],
        dedupe: "queued:{session}:{turn}:{occurrence}" / 0 / 3 / 0,
        i18n: "notice.turn.queued", sensitivity: Public, owner: Hub,
        sources: ["notice"]
    ),
    spec!(
        "turn.failed", aliases: [],
        StateChange, Turn, Error,
        transcript: TerminalOnly, lifecycle: Instant,
        channels: [INLINE | PUSH | WEBHOOK | TELEGRAM],
        dedupe: "turn-end:{turn}" / 0 / 1 / 0,
        i18n: "notice.turn.failed", sensitivity: Public, owner: Hub,
        sources: ["turn.ended"]
    ),
    spec!(
        "turn.cancelled", aliases: [],
        StateChange, Turn, Info,
        transcript: Never, lifecycle: Instant,
        channels: [INLINE],
        dedupe: "turn-end:{turn}" / 0 / 1 / 0,
        i18n: "notice.turn.cancelled", sensitivity: Public, owner: Hub,
        sources: ["turn.ended"]
    ),
    spec!(
        "agent.notify", aliases: [],
        NoticeLine, Agent, Info,
        transcript: Never, lifecycle: Instant,
        channels: [WEBHOOK | TELEGRAM | PUSH | AUDIT],
        dedupe: "agent-notify:{session}:{hash}" / 600000 / 1 / 0,
        i18n: "notice.agent.notify", sensitivity: Sensitive, owner: Agent,
        sources: ["notice"]
    ),
    spec!(
        "permission.requested", aliases: [],
        NoticeLine, Permission, Warning,
        transcript: Always, lifecycle: StartedResolved,
        channels: [TRANSCRIPT | INLINE | TOAST | PUSH | WEBHOOK | TELEGRAM | BOT],
        dedupe: "perm:{requestId}" / 0 / 1 / 0,
        i18n: "notice.permission.requested", sensitivity: Sensitive, owner: Hub,
        sources: ["permission.requested", "permission.resolved", "permission.cancelled"]
    ),
    spec!(
        "question.requested", aliases: [],
        NoticeLine, Permission, Warning,
        transcript: Always, lifecycle: StartedResolved,
        channels: [TRANSCRIPT | INLINE | TOAST | PUSH | WEBHOOK | TELEGRAM | BOT],
        dedupe: "question:{requestId}" / 0 / 1 / 0,
        i18n: "notice.question.requested", sensitivity: Sensitive, owner: Hub,
        sources: ["question.requested", "question.resolved", "question.cancelled"]
    ),
    spec!(
        "alert.generic", aliases: [],
        Alert, Alert, Warning,
        transcript: Never, lifecycle: StartedResolved,
        channels: [PUSH | WEBHOOK | TELEGRAM | AUDIT],
        dedupe: "alert:{key}" / 900000 / 1 / 0,
        i18n: "notice.alert.generic", sensitivity: Internal, owner: Hub,
        sources: ["notice"]
    ),
    spec!(
        "provider.config.warning", aliases: ["config_warning"],
        Diagnostic, Model, Warning,
        transcript: Never, lifecycle: Instant,
        channels: [INLINE | TOAST],
        dedupe: "diag:{eventId}" / 5000 / 3 / 0,
        i18n: "notice.provider.config.warning", sensitivity: Internal, owner: Agent,
        sources: ["notice"]
    ),
    spec!(
        "provider.deprecation", aliases: ["deprecation_notice"],
        Diagnostic, Model, Info,
        transcript: Never, lifecycle: Instant,
        channels: [INLINE | TOAST],
        dedupe: "diag:{eventId}" / 5000 / 3 / 0,
        i18n: "notice.provider.deprecation", sensitivity: Public, owner: Agent,
        sources: ["notice"]
    ),
    spec!(
        "provider.safety_buffering", aliases: ["safety_buffering"],
        Diagnostic, Model, Info,
        transcript: Never, lifecycle: StartedResolved,
        channels: [INLINE | TOAST],
        dedupe: "safety-buffering:{session}" / 0 / 1 / 0,
        i18n: "notice.provider.safety_buffering", sensitivity: Internal, owner: Agent,
        sources: ["notice"]
    ),
    spec!(
        "model.verification", aliases: ["model_verification"],
        Diagnostic, Model, Info,
        transcript: Never, lifecycle: Instant,
        channels: [INLINE | TOAST],
        dedupe: "diag:{eventId}" / 5000 / 3 / 0,
        i18n: "notice.model.verification", sensitivity: Internal, owner: Agent,
        sources: ["notice"]
    ),
    spec!(
        "permission.denied", aliases: ["permission_denied"],
        Diagnostic, Permission, Warning,
        transcript: Never, lifecycle: Instant,
        channels: [INLINE | TOAST],
        dedupe: "diag:{eventId}" / 5000 / 3 / 0,
        i18n: "notice.permission.denied", sensitivity: Internal, owner: Agent,
        sources: ["notice"]
    ),
    spec!(
        "tool.summary", aliases: ["tool_summary"],
        NoticeLine, Tool, Info,
        transcript: Never, lifecycle: Instant,
        channels: [TOAST],
        dedupe: "diag:{eventId}" / 5000 / 3 / 0,
        i18n: "notice.tool.summary", sensitivity: Internal, owner: Agent,
        sources: ["notice"]
    ),
    spec!(
        "artifact.image.failed", aliases: ["image_generation_failed"],
        Diagnostic, Tool, Warning,
        transcript: Never, lifecycle: Instant,
        channels: [INLINE | TOAST],
        dedupe: "diag:{eventId}" / 5000 / 3 / 0,
        i18n: "notice.artifact.image.failed", sensitivity: Internal, owner: Agent,
        sources: ["notice"]
    ),
    spec!(
        "session.skills.changed", aliases: ["skills_changed"],
        Diagnostic, Session, Info,
        transcript: Never, lifecycle: Instant,
        channels: [INLINE | TOAST],
        dedupe: "diag:{eventId}" / 5000 / 3 / 0,
        i18n: "notice.session.skills.changed", sensitivity: Internal, owner: Agent,
        sources: ["notice"]
    ),
    spec!(
        "hook.started", aliases: ["hook_started"],
        Diagnostic, System, Info,
        transcript: Never, lifecycle: Instant,
        channels: [TOAST],
        dedupe: "diag:{eventId}" / 5000 / 3 / 0,
        i18n: "notice.hook.started", sensitivity: Internal, owner: Agent,
        sources: ["notice"]
    ),
    spec!(
        "hook.completed", aliases: ["hook_completed", "subagent_started", "subagent_completed"],
        Diagnostic, System, Info,
        transcript: Never, lifecycle: Instant,
        channels: [TOAST],
        dedupe: "diag:{eventId}" / 5000 / 3 / 0,
        i18n: "notice.hook.completed", sensitivity: Internal, owner: Agent,
        sources: ["notice"]
    ),
    spec!(
        "provider.auth_recovery.started", aliases: ["auth_recovery_started"],
        Diagnostic, Model, Warning,
        transcript: Never, lifecycle: Instant,
        channels: [INLINE | TOAST],
        dedupe: "diag:{eventId}" / 5000 / 3 / 0,
        i18n: "notice.provider.auth_recovery.started", sensitivity: Internal, owner: Agent,
        sources: ["notice"]
    ),
    spec!(
        "provider.auth_recovery.completed", aliases: ["auth_recovery_completed"],
        Diagnostic, Model, Info,
        transcript: Never, lifecycle: Instant,
        channels: [INLINE | TOAST],
        dedupe: "diag:{eventId}" / 5000 / 3 / 0,
        i18n: "notice.provider.auth_recovery.completed", sensitivity: Internal, owner: Agent,
        sources: ["notice"]
    ),
    spec!(
        "provider.warning.guardian", aliases: ["guardian_warning"],
        Diagnostic, Model, Warning,
        transcript: Never, lifecycle: Instant,
        channels: [INLINE | TOAST],
        dedupe: "diag:{eventId}" / 5000 / 3 / 0,
        i18n: "notice.provider.warning.guardian", sensitivity: Internal, owner: Agent,
        sources: ["notice"]
    ),
    spec!(
        "diag.codex.warning", aliases: ["warning"],
        Diagnostic, System, Warning,
        transcript: Never, lifecycle: Instant,
        channels: [TOAST],
        dedupe: "diag:{eventId}" / 5000 / 3 / 0,
        i18n: "notice.diag.codex.warning", sensitivity: Internal, owner: Agent,
        sources: ["notice"]
    ),
    spec!(
        "diag.runner.notice", aliases: [],
        Diagnostic, System, Info,
        transcript: Never, lifecycle: Instant,
        channels: [TOAST],
        dedupe: "diag:{eventId}" / 5000 / 3 / 0,
        i18n: "notice.diag.runner.notice", sensitivity: Internal, owner: Runner,
        sources: ["notice"]
    ),
    spec!(
        "diag.legacy.notice", aliases: [],
        Diagnostic, System, Info,
        transcript: Never, lifecycle: Instant,
        channels: [TOAST],
        dedupe: "legacy:{eventId}" / 0 / 1 / 0,
        i18n: "notice.diag.legacy.notice", sensitivity: Internal, owner: Hub,
        sources: ["notice"]
    ),
    spec!(
        "diag.unknown", aliases: [],
        Diagnostic, System, Info,
        transcript: Never, lifecycle: Instant,
        channels: [TOAST],
        dedupe: "unknown:{eventId}" / 0 / 1 / 0,
        i18n: "notice.diag.unknown", sensitivity: Internal, owner: Hub,
        sources: ["notice"]
    ),
];

/// Fallback used when a code is not registered: no push, no transcript row,
/// no crash.
pub static UNKNOWN_SPEC: NoticeCodeSpec = NoticeCodeSpec {
    code: "diag.unknown",
    aliases: &[],
    family: NoticeFamily::Diagnostic,
    topic: NoticeTopic::System,
    default_severity: Severity::Info,
    transcript_default: TranscriptDefault::Never,
    lifecycle: LifecyclePattern::Instant,
    channels: ChannelMask::NONE.union(ChannelMask::TOAST),
    dedupe: no_dedupe(),
    i18n_key: "notice.diag.unknown",
    sensitivity: Sensitivity::Internal,
    owner: NoticeOwner::Hub,
    source_events: &["notice"],
};

/// Resolve a canonical code or alias to its spec; unknown codes resolve to
/// [`UNKNOWN_SPEC`] (callers keep the raw string for display/diagnostics).
pub fn spec(code: &str) -> &'static NoticeCodeSpec {
    for entry in NOTICE_CODES {
        if entry.code == code || entry.aliases.contains(&code) {
            return entry;
        }
    }
    &UNKNOWN_SPEC
}

/// Direct canonical lookup without alias resolution; returns `true` only for
/// registered canonical codes.
pub fn is_canonical(code: &str) -> bool {
    NOTICE_CODES.iter().any(|entry| entry.code == code)
}

/// Canonical code for an input code/alias; unknown inputs map to
/// `diag.unknown` (the raw code is kept separately by the caller).
pub fn canonical(code: &str) -> &'static str {
    spec(code).code
}

/// Whether the input is a known canonical code or alias.
pub fn is_known(code: &str) -> bool {
    NOTICE_CODES
        .iter()
        .any(|entry| entry.code == code || entry.aliases.contains(&code))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_codes_are_unique_and_have_i18n_and_sources() {
        let mut seen = std::collections::HashSet::new();
        for entry in NOTICE_CODES {
            assert!(seen.insert(entry.code), "duplicate code {}", entry.code);
            assert!(!entry.i18n_key.is_empty());
            assert!(!entry.source_events.is_empty());
            assert!(entry.channels.has_any());
            for alias in entry.aliases {
                assert!(is_known(alias), "alias {alias} not resolvable");
                assert_eq!(canonical(alias), entry.code);
            }
        }
    }

    #[test]
    fn unknown_codes_fall_back_without_push() {
        let unknown = spec("future.notice.from.future");
        assert_eq!(unknown.code, "diag.unknown");
        assert_eq!(canonical("future.notice.from.future"), "diag.unknown");
        assert!(!unknown.channels.contains(ChannelMask::PUSH));
        assert_eq!(unknown.transcript_default, TranscriptDefault::Never);
    }

    #[test]
    fn model_and_background_codes_have_expected_metadata() {
        let route = spec("model_rerouted");
        assert_eq!(route.code, "model.route.changed");
        assert!(route.channels.contains(ChannelMask::TRANSCRIPT));
        assert!(route.channels.contains(ChannelMask::PUSH));

        let err = spec("model.error");
        assert_eq!(err.default_severity, Severity::Error);
        assert_eq!(err.transcript_default, TranscriptDefault::TerminalOnly);
        assert!(err.channels.contains(ChannelMask::PUSH));

        let attention = spec("background.task.attention");
        assert!(attention.channels.contains(ChannelMask::PUSH));
        assert!(attention.channels.contains(ChannelMask::TOAST));
        assert!(!attention.channels.contains(ChannelMask::TRANSCRIPT));

        let progress = spec("background.task.progress");
        assert!(!progress.channels.contains(ChannelMask::PUSH));
        assert!(!progress.channels.contains(ChannelMask::TOAST));
        assert!(!progress.channels.contains(ChannelMask::TRANSCRIPT));
    }
}

#[cfg(test)]
mod render_key_tests {
    use super::*;
    use std::collections::BTreeMap;

    #[test]
    fn renders_known_fields_and_falls_back_to_notice_id_for_missing() {
        let spec = spec("permission.requested").dedupe;
        let mut fields = BTreeMap::new();
        fields.insert("requestId".to_string(), "req-42".to_string());
        assert_eq!(spec.render_key(&fields, "perm:req-42"), "perm:req-42");
        assert_eq!(
            spec.render_key(&BTreeMap::new(), "perm:req-42"),
            "perm:perm:req-42"
        );
        assert_eq!(spec.key_template, "perm:{requestId}");
        assert_eq!(spec.window_ms, 0);
        assert_eq!(spec.max_occurrences, 1);
    }
}
