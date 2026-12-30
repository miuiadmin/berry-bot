//! Model-switch, error and rate-limit notice derivation (W5-6).
//! Split from `notice.rs` to keep each production module under the
//! architecture-constitution line ratchet.

use super::*;

impl NoticeState {
    pub(super) fn on_model_changed(
        &mut self,
        event: &BerryEvent,
        transition: &ModelTransitionRecord,
    ) -> Vec<NoticeRecord> {
        let to = transition.to.as_ref();
        let from = transition.from.as_ref();
        let rejected = transition.phase == "rejected";
        let cause = transition.cause.as_str();
        let error_driven = matches!(
            cause,
            "error_fallback"
                | "rate_limit_fallback"
                | "gateway_unavailable"
                | "context_overflow"
                | "context_length"
        ) || transition
            .reason
            .as_ref()
            .and_then(|reason| reason.trigger_error_id.as_ref())
            .is_some();
        self.latest_switch
            .insert(event.session_id.clone(), transition.switch_id.clone());

        let code = if rejected {
            "model.switch_refused"
        } else {
            "model.route.changed"
        };
        let spec = notice_codes::spec(code);
        let notice_id = if rejected {
            format!(
                "switch-refused:{}:{}",
                event.session_id, transition.switch_id
            )
        } else {
            format!("model-route:{}:{}", event.session_id, transition.switch_id)
        };
        let in_transcript = if rejected {
            false
        } else {
            !matches!(cause, "user_selected" | "init" | "config_sync")
                && !error_driven
                && transition.phase != "requested"
        };
        let from_name = display_model_ref(from);
        let to_name = display_model_ref(to);
        let reason_code = transition
            .reason
            .as_ref()
            .map(|reason| reason.code.clone())
            .unwrap_or_else(|| transition.cause.clone());
        let reason_text = transition
            .reason
            .as_ref()
            .and_then(|reason| reason.text.clone())
            .unwrap_or_else(|| reason_code.clone());
        let model = to.map(|model| NoticeModel {
            model: model.model.clone(),
            display_name: model
                .display_name
                .clone()
                .or_else(|| Some(model.model.clone())),
        });
        let message = if rejected {
            format!("Cannot switch to {}: {}", to_name, reason_text)
        } else {
            format!(
                "Model switched from {} to {} ({})",
                from_name, to_name, reason_code
            )
        };
        let mut links = NoticeLinks {
            switch_id: Some(transition.switch_id.clone()),
            turn_id: transition.turn_id.clone().or_else(|| event.turn_id.clone()),
            caused_by_error_id: transition
                .reason
                .as_ref()
                .and_then(|reason| reason.trigger_error_id.clone()),
            ..Default::default()
        };
        if let Some(error_id) = links.caused_by_error_id.clone() {
            // The error record absorbs the switch (merged terminal line):
            // update the linked notice when it already exists so its message
            // says `failed ... — switched from A to B`.
            let error_notice_id = format!("model-error:{}:{}", event.session_id, error_id);
            if let Some(existing) = self.records.get(&error_notice_id).cloned() {
                let updated = render_error_with_switch(
                    existing,
                    from_name.as_str(),
                    to_name.as_str(),
                    transition,
                );
                self.upsert(updated);
            }
            links.route_event_id = Some(event.event_id.clone());
        }
        let record = NoticeRecord {
            notice_id,
            code: code.into(),
            category: spec.family,
            topic: spec.topic,
            severity: if rejected {
                Severity::Warning
            } else if in_transcript {
                Severity::Warning
            } else {
                Severity::Info
            },
            lifecycle: if transition.phase == "requested" {
                NoticeLifecycle::Started
            } else if rejected {
                NoticeLifecycle::Terminal
            } else {
                NoticeLifecycle::Instant
            },
            scope: NoticeScope {
                session_id: Some(event.session_id.clone()),
                turn_id: transition.turn_id.clone().or_else(|| event.turn_id.clone()),
                visibility: Some("session".into()),
            },
            actor: match transition.trigger.as_str() {
                "user" => NoticeActor::User,
                "agent" => NoticeActor::Agent,
                "hub" => NoticeActor::Hub,
                "relay" => NoticeActor::Relay,
                _ => NoticeActor::System,
            },
            model,
            links: Some(links),
            data: Some(NoticeData {
                model: to.map(|model| model.model.clone()),
                display_name: to.map(|model| {
                    model
                        .display_name
                        .clone()
                        .unwrap_or_else(|| model.model.clone())
                }),
                from_model: from.map(|model| model.model.clone()),
                to_model: to.map(|model| model.model.clone()),
                from_display_name: from.map(|model| {
                    model
                        .display_name
                        .clone()
                        .unwrap_or_else(|| model.model.clone())
                }),
                to_display_name: to.map(|model| {
                    model
                        .display_name
                        .clone()
                        .unwrap_or_else(|| model.model.clone())
                }),
                reason: Some(reason_text),
                trigger: transition.reason.as_ref().map(|r| r.code.clone()),
                ..Default::default()
            }),
            message: Some(message),
            title: None,
            i18n_key: Some(spec.i18n_key.into()),
            params: Some(serde_json::json!({
                "from": from_name,
                "to": to_name,
                "reason": reason_code,
            })),
            in_transcript,
            counts_as_unread: in_transcript,
            created_at: transition.at.max(event.timestamp),
            updated_at: transition.at.max(event.timestamp),
            anchor_seq: event.seq,
            source_event_id: Some(event.event_id.clone()),
            raw_code: None,
        };
        vec![self.upsert(record)]
    }

    pub(super) fn on_error_retry(
        &mut self,
        event: &BerryEvent,
        error: &ErrorRecord,
    ) -> Vec<NoticeRecord> {
        let (code, notice_id, model, data) = self.error_meta(event, error);
        let spec = notice_codes::spec(&code);
        let retry_in_sec = data.retry_after_ms.map(|ms| ((ms + 999) / 1000).max(0));
        let message = error_retry_message(&model, &data, retry_in_sec);
        let record = NoticeRecord {
            notice_id,
            code: code.clone(),
            category: spec.family,
            topic: spec.topic,
            severity: match code.as_str() {
                "context.too_long" | "agent.exited" | "agent.abnormal" => Severity::Error,
                "model.rate_limited" => Severity::Warning,
                _ => spec.default_severity,
            },
            lifecycle: NoticeLifecycle::Started,
            scope: NoticeScope {
                session_id: Some(event.session_id.clone()),
                turn_id: event.turn_id.clone(),
                visibility: Some("session".into()),
            },
            actor: NoticeActor::Agent,
            model: model.clone(),
            links: Some(NoticeLinks {
                error_id: Some(chain_id(error)),
                turn_id: event.turn_id.clone(),
                switch_id: error.switch_id.clone(),
                caused_by_error_id: error.cause_error_id.clone(),
                ..Default::default()
            }),
            data: Some(NoticeData {
                retry_in_sec,
                ..data
            }),
            message: Some(message),
            title: None,
            i18n_key: Some(spec.i18n_key.into()),
            params: None,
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

    pub(super) fn on_error_occurred(
        &mut self,
        event: &BerryEvent,
        error: &ErrorRecord,
    ) -> Vec<NoticeRecord> {
        let (code, notice_id, model, data) = self.error_meta(event, error);
        let spec = notice_codes::spec(&code);
        let in_transcript = match code.as_str() {
            "context.too_long"
            | "model.quota_exhausted"
            | "model.auth_failed"
            | "model.error"
            | "agent.abnormal" => true,
            "agent.exited" => error.will_retry != Some(true),
            _ => true,
        };
        let message = error_terminal_message(&model, &data);
        let record = NoticeRecord {
            notice_id,
            code: code.clone(),
            category: spec.family,
            topic: spec.topic,
            severity: match code.as_str() {
                "context.too_long"
                | "model.quota_exhausted"
                | "model.auth_failed"
                | "agent.abnormal" => Severity::Error,
                "agent.exited" => Severity::Error,
                "model.rate_limited" => Severity::Warning,
                _ => spec.default_severity,
            },
            lifecycle: NoticeLifecycle::Terminal,
            scope: NoticeScope {
                session_id: Some(event.session_id.clone()),
                turn_id: event.turn_id.clone(),
                visibility: Some("session".into()),
            },
            actor: NoticeActor::Agent,
            model: model.clone(),
            links: Some(NoticeLinks {
                error_id: Some(chain_id(error)),
                turn_id: event.turn_id.clone(),
                switch_id: error.switch_id.clone(),
                caused_by_error_id: error.cause_error_id.clone(),
                ..Default::default()
            }),
            data: Some(data),
            message: Some(message),
            title: None,
            i18n_key: Some(spec.i18n_key.into()),
            params: None,
            in_transcript,
            counts_as_unread: in_transcript,
            created_at: event.timestamp,
            updated_at: event.timestamp,
            anchor_seq: event.seq,
            source_event_id: Some(event.event_id.clone()),
            raw_code: None,
        };
        vec![self.upsert(record)]
    }

    fn error_meta(
        &self,
        event: &BerryEvent,
        error: &ErrorRecord,
    ) -> (String, String, Option<NoticeModel>, NoticeData) {
        let code = error_code_for_kind(&error.kind);
        let notice_id = format!("model-error:{}:{}", event.session_id, chain_id(error));
        let model_name = error.model.clone().or_else(|| event.source.model.clone());
        let model = model_name.clone().map(|name| NoticeModel {
            model: name.clone(),
            display_name: Some(name.clone()),
        });
        let data = NoticeData {
            model: model_name,
            display_name: error.model.clone(),
            error_kind: Some(error.kind.clone()),
            http_status: error.http_status_code,
            attempt: error.attempt,
            max_attempts: error.max_attempts,
            retry_after_ms: error.retry_after_ms,
            phase: error.phase.clone(),
            exit_code: error.exit_code,
            signal: error.signal.clone(),
            reason: error.code.clone(),
            provider: None,
            scope: error.scope.clone(),
            ..Default::default()
        };
        (code.into(), notice_id, model, data)
    }

    pub(super) fn on_error_resolved(
        &mut self,
        event: &BerryEvent,
        error_id: Option<&str>,
    ) -> Vec<NoticeRecord> {
        let Some(error_id) = error_id else {
            return Vec::new();
        };
        let notice_id = format!("model-error:{}:{}", event.session_id, error_id);
        let Some(existing) = self.records.get(&notice_id).cloned() else {
            return Vec::new();
        };
        let mut resolved = existing;
        if resolved.lifecycle.rank() <= NoticeLifecycle::Resolved.rank() {
            resolved.lifecycle = NoticeLifecycle::Resolved;
            resolved.in_transcript = false;
            resolved.counts_as_unread = false;
            resolved.updated_at = event.timestamp;
            resolved.source_event_id = Some(event.event_id.clone());
        }
        vec![self.upsert(resolved)]
    }

    pub(super) fn on_rate_limit(
        &mut self,
        event: &BerryEvent,
        limit: &RateLimitRecord,
    ) -> Vec<NoticeRecord> {
        let limit = limit.clone();
        let model_name = limit
            .model
            .clone()
            .or_else(|| event.source.model.clone())
            .unwrap_or_else(|| "model".into());
        let limit_type = limit
            .limit_type
            .clone()
            .or_else(|| limit.limit_name.clone())
            .unwrap_or_else(|| "rate_limit".into());
        let resets_at = limit.resets_at;
        let window_key = limit
            .window_key
            .clone()
            .or_else(|| resets_at.map(|v| v.to_string()))
            .unwrap_or_else(|| event.turn_id.clone().unwrap_or_else(|| "current".into()));
        let notice_id = format!(
            "rate:{}:{}:{}:{}",
            event.session_id, model_name, limit_type, window_key
        );
        let exhausted = limit.allowed == Some(false)
            || limit.status.as_deref() == Some("rejected")
            || limit.status.as_deref() == Some("exhausted")
            || limit.surpassed_threshold == Some(true) && limit.allowed != Some(true);
        let resolved = limit.allowed == Some(true)
            && limit.at_limit != Some(true)
            && limit.status.as_deref() != Some("rejected");
        if resolved {
            if let Some(existing) = self.records.get(&notice_id).cloned() {
                let mut next = existing;
                next.lifecycle = NoticeLifecycle::Resolved;
                next.in_transcript = false;
                next.counts_as_unread = false;
                next.updated_at = event.timestamp;
                return vec![self.upsert(next)];
            }
        }
        let retry_after_sec = limit.retry_after_ms.map(|ms| (ms / 1000).max(0));
        let data = NoticeData {
            model: Some(model_name.clone()),
            display_name: Some(model_name.clone()),
            limit_type: Some(limit_type.clone()),
            resets_at,
            retry_after_sec,
            scope: limit.scope.clone(),
            provider: None,
            ..Default::default()
        };
        let message = if exhausted {
            format!(
                "Rate limit reached on {} — retry after {}s",
                model_name,
                retry_after_sec.unwrap_or(0)
            )
        } else {
            format!(
                "Rate limited on {} ({}){}",
                model_name,
                limit_type,
                resets_at
                    .map(|at| format!("; resets {at}"))
                    .unwrap_or_default()
            )
        };
        let record = NoticeRecord {
            notice_id,
            code: "model.rate_limited".into(),
            category: NoticeFamily::StateChange,
            topic: notice_codes::NoticeTopic::Model,
            severity: if exhausted {
                Severity::Error
            } else {
                Severity::Warning
            },
            lifecycle: if exhausted {
                NoticeLifecycle::Terminal
            } else {
                NoticeLifecycle::Started
            },
            scope: NoticeScope {
                session_id: Some(event.session_id.clone()),
                turn_id: event.turn_id.clone(),
                visibility: Some("session".into()),
            },
            actor: NoticeActor::Agent,
            model: Some(NoticeModel {
                model: model_name.clone(),
                display_name: Some(model_name),
            }),
            links: None,
            data: Some(data),
            message: Some(message),
            title: None,
            i18n_key: Some(notice_codes::spec("model.rate_limited").i18n_key.into()),
            params: None,
            in_transcript: exhausted,
            counts_as_unread: exhausted,
            created_at: event.timestamp,
            updated_at: event.timestamp,
            anchor_seq: event.seq,
            source_event_id: Some(event.event_id.clone()),
            raw_code: None,
        };
        vec![self.upsert(record)]
    }
}

fn display_model_ref(model: Option<&ModelRefRecord>) -> String {
    match model {
        Some(model) => model
            .display_name
            .clone()
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| model.model.clone()),
        None => "unknown".into(),
    }
}

pub fn chain_id(error: &ErrorRecord) -> String {
    if let Some(chain) = error.error_chain_id.as_ref().filter(|id| !id.is_empty()) {
        return chain.clone();
    }
    if !error.id.is_empty() {
        return error.id.clone();
    }
    format!("modelerr:{}:{}", error.kind, error.kind)
}

fn error_code_for_kind(kind: &str) -> &'static str {
    match kind {
        "context_length" => "context.too_long",
        "rate_limit" => "model.rate_limited",
        "usage_limit" => "model.quota_exhausted",
        "auth" => "model.auth_failed",
        "agent_exited" => "agent.exited",
        "agent_unavailable" | "agent_abnormal" | "agent_blocked" | "execution_error" => {
            "agent.abnormal"
        }
        _ => "model.error",
    }
}

fn error_retry_message(
    model: &Option<NoticeModel>,
    data: &NoticeData,
    retry_in_sec: Option<i64>,
) -> String {
    let model = model
        .as_ref()
        .map(|m| m.model.as_str())
        .filter(|m| !m.is_empty())
        .unwrap_or("model");
    let mut text = format!(
        "{model}: {}",
        data.error_kind.as_deref().unwrap_or("provider_error")
    );
    if let Some(status) = data.http_status {
        text.push_str(&format!(" (HTTP {status})"));
    }
    text.push_str(&format!(
        " — retrying {}/{}{}",
        data.attempt.unwrap_or(1),
        data.max_attempts.unwrap_or(0),
        retry_in_sec
            .map(|sec| format!(" in {sec}s"))
            .unwrap_or_default()
    ));
    text
}

fn error_terminal_message(model: &Option<NoticeModel>, data: &NoticeData) -> String {
    let model = model
        .as_ref()
        .map(|m| m.model.as_str())
        .filter(|m| !m.is_empty())
        .unwrap_or("model");
    let kind = data.error_kind.as_deref().unwrap_or("provider_error");
    if let (Some(exit), Some(_signal)) = (data.exit_code, &data.signal) {
        return format!("{model} exited (code {exit})");
    }
    if let Some(exit) = data.exit_code {
        return format!("{model} exited (code {exit})");
    }
    let mut text = match kind {
        "context_length" => format!(
            "Context too long for {model}: {} tokens (window {}). Compact history or start a new session.",
            data.tokens
                .map(|v| v.to_string())
                .unwrap_or_else(|| "?".into()),
            data.context_window
                .map(|v| v.to_string())
                .unwrap_or_else(|| "?".into())
        ),
        _ => format!("Model {model} failed: {kind}"),
    };
    if kind != "context_length" {
        if let Some(status) = data.http_status {
            text.push_str(&format!(" (HTTP {status})"));
        }
        text.push_str(&format!(
            " after {}/{}",
            data.attempt.unwrap_or(1),
            data.max_attempts.unwrap_or(1)
        ));
    }
    text
}

fn render_error_with_switch(
    mut record: NoticeRecord,
    from: &str,
    to: &str,
    transition: &ModelTransitionRecord,
) -> NoticeRecord {
    let mut data = record.data.take().unwrap_or_default();
    data.from_model = Some(from.to_string());
    data.to_model = Some(to.to_string());
    data.from_display_name = Some(from.to_string());
    data.to_display_name = Some(to.to_string());
    let kind = data.error_kind.as_deref().unwrap_or("provider_error");
    let status = data
        .http_status
        .map(|status| format!(" (HTTP {status})"))
        .unwrap_or_default();
    record.message = Some(format!(
        "Model {from} failed: {kind}{status} — switched from {from} to {to}"
    ));
    let mut links = record.links.take().unwrap_or_default();
    links.switch_id = Some(transition.switch_id.clone());
    links.switched_from_error_id = Some(transition.switch_id.clone());
    record.links = Some(links);
    record.data = Some(data);
    record
}
