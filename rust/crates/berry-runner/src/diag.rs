//! Error / retry / notice projection (D-12).
//!
//! Implements the legacy `foldApiErrorEvents` / `dedupeAgentEvents` semantics
//! on the producer side:
//!
//! - Claude `system/api_error` frames fold into a single stable error id
//!   (`claude-api-error-<turn>`) and consecutive identical retry frames are
//!   dropped; non-retry frames become `error.occurred`.
//! - Claude `rate_limit_event` frames become `usage.rate_limit` (the
//!   `allowed` status is suppressed like the legacy converter).
//! - Codex `error{willRetry:true}` notifications become `error.retry` instead
//!   of being dropped, with `attempt` / `max_attempts` / `retry_after_ms`
//!   carried when the provider supplies them.
//! - Pi `auto_retry_start` / `auto_retry_end` become `error.retry` /
//!   `error.resolved` (or a `notice` on final failure); `summarization_retry_*`
//!   and `extension_ui_request{method:"notify"}` become `notice` events.
//! - Identical consecutive notices are folded.

use berry_protocol::{BerryEventPayload, ErrorRecord};
use serde_json::Value;

use crate::adapter::AdapterEvent;

fn str_at<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn get_str(value: &Value, keys: &[&str]) -> Option<String> {
    keys.iter()
        .find_map(|key| str_at(value, key).map(String::from))
}

fn get_u32(value: &Value, keys: &[&str]) -> Option<u32> {
    keys.iter().find_map(|key| {
        let found = value.get(*key)?;
        if found.is_null() {
            return None;
        }
        found
            .as_u64()
            .or_else(|| found.as_i64().filter(|n| *n >= 0).map(|n| n as u64))
            .or_else(|| {
                found
                    .as_f64()
                    .filter(|f| f.is_finite() && *f >= 0.0)
                    .map(|f| f as u64)
            })
            .map(|n| n as u32)
    })
}

fn get_i64(value: &Value, keys: &[&str]) -> Option<i64> {
    keys.iter().find_map(|key| {
        let found = value.get(*key)?;
        if found.is_null() {
            return None;
        }
        found
            .as_i64()
            .or_else(|| found.as_f64().filter(|f| f.is_finite()).map(|f| f as i64))
    })
}

fn get_bool(value: &Value, keys: &[&str]) -> Option<bool> {
    keys.iter()
        .find_map(|key| value.get(*key).and_then(Value::as_bool))
}

/// Lower-case, with the separators a provider may spell a name with taken
/// out: `rate_limit`, `rate-limit`, `rateLimit` and `RATE LIMIT` read alike.
fn folded(text: &str) -> String {
    text.chars()
        .filter(|c| !matches!(c, '_' | '-' | ' '))
        .flat_map(char::to_lowercase)
        .collect()
}

/// Classify an error message and its code into the unified `ErrorRecord.kind`.
///
/// The message and the code are read alike, however either is spelled. What
/// the provider calls the error outranks the words of its message for the
/// two limits, where a message describes the symptom more often than the
/// cause: Codex says `rateLimit` beside "temporarily overloaded", and
/// `usageLimit` beside a message that need not say so at all. Read only
/// through the words, a rate limit went out as `overloaded` or
/// `provider_error` and a usage limit as `provider_error` (2026-12-29).
pub fn classify_error_kind(message: &str, code: Option<&str>) -> &'static str {
    let message_folded = folded(message);
    let code_folded = folded(code.unwrap_or(""));
    let message_raw = message.to_lowercase();
    let code_raw = code.unwrap_or("").to_lowercase();
    let has = |needle: &str| message_folded.contains(needle) || code_folded.contains(needle);
    // HTTP status numbers are matched as whole alphanumeric-bounded tokens on
    // the un-folded text: `401`/`400` inside `14000`, `400ms` or a request id
    // is not a status (2026-12-29 review).
    let status = |code: &str| status_token(&message_raw, code) || status_token(&code_raw, code);
    if has("authenticationfailed")
        || has("authenticationerror")
        || has("invalidapikey")
        || has("unauthorized")
        || has("forbidden")
        || status("401")
        || status("403")
    {
        return "auth";
    }
    if has("promptistoolong")
        || has("prompttoolong")
        || has("contextwindow")
        || has("contextlength")
        || has("toomanytokens")
    {
        return "context_length";
    }
    if code_folded.contains("ratelimit") || code_folded.contains("toomanyrequests") || status("429")
    {
        return "rate_limit";
    }
    if code_folded.contains("usagelimit") {
        return "usage_limit";
    }
    if has("overloaded") || status("529") {
        return "overloaded";
    }
    if has("ratelimit") || has("toomanyrequests") || status("429") {
        return "rate_limit";
    }
    if has("usagelimit") || has("quota") || has("insufficient") {
        return "usage_limit";
    }
    if has("timeout") || has("timedout") {
        return "timeout";
    }
    if has("invalidrequest") || status("400") || status("422") {
        return "invalid_request";
    }
    "provider_error"
}

/// Whether `digits` appears as a whole token (not part of a larger number or
/// another alphanumeric word) in `text`.
fn status_token(text: &str, digits: &str) -> bool {
    let bytes = text.as_bytes();
    let mut start = 0;
    while let Some(offset) = text[start..].find(digits) {
        let at = start + offset;
        let end = at + digits.len();
        let before_ok = at == 0 || !bytes[at - 1].is_ascii_alphanumeric();
        let after_ok = end == bytes.len() || !bytes[end].is_ascii_alphanumeric();
        if before_ok && after_ok {
            return true;
        }
        start = at + 1;
    }
    false
}

/// Extract `codexErrorInfo` (camel or snake) from a notification.
pub fn codex_error_info(params: &Value, error_obj: Option<&Value>) -> Option<String> {
    get_str(params, &["codexErrorInfo", "codex_error_info"])
        .or_else(|| error_obj.and_then(|obj| get_str(obj, &["codexErrorInfo", "codex_error_info"])))
}

/// Extract a human-readable error message from a generic error frame.
pub fn extract_error_text(frame: &Value) -> Option<String> {
    let error_obj = frame.get("error").filter(|v| v.is_object());
    get_str(
        frame,
        &["errorMessage", "error_message", "message", "reason"],
    )
    .or_else(|| frame.get("error").and_then(Value::as_str).map(String::from))
    .or_else(|| error_obj.and_then(|obj| get_str(obj, &["message", "reason", "detail"])))
    .or_else(|| get_str(frame, &["finalError", "final_error"]))
}

/// Stateful error/notice folding carried by an adapter turn.
#[derive(Debug, Default)]
pub struct DiagState {
    active_error_id: Option<String>,
    last_retry_key: Option<String>,
    last_notice_key: Option<String>,
    last_rate_limit_key: Option<String>,
    summary_retry_active: bool,
}

impl DiagState {
    pub fn new() -> Self {
        Self::default()
    }

    /// Id currently tracked as an unresolved retryable error, if any.
    pub fn active_error_id(&self) -> Option<&str> {
        self.active_error_id.as_deref()
    }

    /// Emit a deduplicated `notice` event.
    pub fn notice(
        &mut self,
        severity: &str,
        title: Option<String>,
        description: Option<String>,
        message: Option<String>,
    ) -> Vec<AdapterEvent> {
        let payload = BerryEventPayload::Notice {
            severity: Some(severity.to_string()),
            title: title.clone(),
            description: description.clone(),
            message: message.clone(),
            code: None,
            source: None,
            data: None,
            in_transcript: None,
        };
        let key = serde_json::to_string(&payload).unwrap_or_default();
        if self.last_notice_key.as_deref() == Some(key.as_str()) {
            return vec![];
        }
        self.last_notice_key = Some(key);
        vec![AdapterEvent::new(payload)]
    }

    /// Emit a simple notice (deduplicated against the previous notice).
    pub fn notice_message(
        &mut self,
        severity: &str,
        message: impl Into<String>,
    ) -> Vec<AdapterEvent> {
        self.notice(severity, None, None, Some(message.into()))
    }

    fn dedupe_retry(&mut self, key: String) -> bool {
        if self.last_retry_key.as_deref() == Some(key.as_str()) {
            return false;
        }
        self.last_retry_key = Some(key);
        true
    }

    /// Resolve the currently tracked retryable error (`error.resolved`).
    pub fn resolve(&mut self) -> Vec<AdapterEvent> {
        self.last_retry_key = None;
        let Some(error_id) = self.active_error_id.take() else {
            return vec![];
        };
        vec![AdapterEvent::new(BerryEventPayload::ErrorResolved {
            error_id: Some(error_id),
        })]
    }

    /// Handle a Claude `system/api_error` frame.
    pub fn claude_api_error(&mut self, frame: &Value, turn_id: &str) -> Vec<AdapterEvent> {
        let error_value = frame.get("error");
        let error_obj = error_value.filter(|v| v.is_object());
        let error_type = get_str(frame, &["errorType", "error_type", "type"])
            .filter(|t| t != "system")
            .or_else(|| error_obj.and_then(|obj| get_str(obj, &["type", "code"])));
        let code = error_obj
            .and_then(|obj| get_str(obj, &["type", "code"]))
            .or(error_type.clone());
        let message = error_obj
            .and_then(|obj| get_str(obj, &["message", "reason", "detail"]))
            .or_else(|| error_value.and_then(Value::as_str).map(String::from))
            .or_else(|| get_str(frame, &["message", "reason"]))
            .unwrap_or_else(|| "Claude API error".to_string());
        let attempt = get_u32(frame, &["retryAttempt", "retry_attempt", "attempt"]);
        let max_attempts = get_u32(frame, &["maxRetries", "max_retries", "maxAttempts"]);
        let retry_after_ms = get_i64(frame, &["retryAfterMs", "retry_after_ms", "retryAfter"]);
        let kind = classify_error_kind(&message, code.as_deref());
        let retryable = attempt.is_some() || max_attempts.is_some();
        let error = ErrorRecord {
            id: format!("claude-api-error-{turn_id}"),
            kind: kind.to_string(),
            message: message.clone(),
            code,
            retryable: Some(retryable),
            attempt,
            max_attempts,
            source: Some("claude".to_string()),
            ..Default::default()
        };
        let key = format!("{kind}|{:?}|{:?}|{message}", attempt, max_attempts);
        if !self.dedupe_retry(key) {
            return vec![];
        }
        self.last_notice_key = None;
        if retryable && (max_attempts.unwrap_or(0) > 0 || attempt.unwrap_or(0) > 0) {
            let error_id = error.id.clone();
            self.active_error_id = Some(error_id);
            vec![AdapterEvent::new(BerryEventPayload::ErrorRetry {
                error: Some(error),
                attempt,
                max_attempts,
                retry_after_ms,
            })]
        } else {
            self.active_error_id = None;
            vec![AdapterEvent::new(BerryEventPayload::ErrorOccurred {
                error,
            })]
        }
    }

    /// Handle a Claude `system/api_retry` frame: the CLI is about to retry a
    /// failed API request.
    pub fn claude_api_retry(&mut self, frame: &Value, turn_id: &str) -> Vec<AdapterEvent> {
        let attempt = get_u32(frame, &["attempt"]);
        let max_attempts = get_u32(frame, &["max_retries", "maxRetries", "max_attempts"]);
        let retry_after_ms = get_i64(frame, &["retry_delay_ms", "retryDelayMs", "retryAfterMs"]);
        let error_status = frame
            .get("error_status")
            .or_else(|| frame.get("errorStatus"))
            .and_then(|v| {
                v.as_i64()
                    .map(|n| n.to_string())
                    .or_else(|| v.as_str().map(String::from))
            });
        let message = get_str(frame, &["error", "message", "errorKind"])
            .unwrap_or_else(|| "Claude API request failed; retrying".to_string());
        let kind = classify_error_kind(&message, error_status.as_deref());
        let error = ErrorRecord {
            id: format!("claude-api-retry-{turn_id}"),
            kind: kind.to_string(),
            message,
            code: error_status.clone(),
            retryable: Some(true),
            attempt,
            max_attempts,
            source: Some("claude".to_string()),
            http_status_code: error_status.and_then(|s| s.parse::<i64>().ok()),
            ..Default::default()
        };
        let key = format!("retry|{kind}|{attempt:?}|{max_attempts:?}");
        if !self.dedupe_retry(key) {
            return vec![];
        }
        self.last_notice_key = None;
        self.active_error_id = Some(error.id.clone());
        vec![AdapterEvent::new(BerryEventPayload::ErrorRetry {
            error: Some(error),
            attempt,
            max_attempts,
            retry_after_ms,
        })]
    }

    /// A terminal error ends the turn: a retry entry being tracked is
    /// resolved first (unless the terminal error carries its id), and one
    /// `error.occurred` is emitted. The caller reuses the id of an error it
    /// already emitted this turn, so a synthetic API-error message and the
    /// `result` that follows are one entry (MF-08).
    pub fn claude_terminal_error(&mut self, error: ErrorRecord) -> Vec<AdapterEvent> {
        let mut out = Vec::new();
        if let Some(active) = self.active_error_id.take()
            && active != error.id
        {
            out.push(AdapterEvent::new(BerryEventPayload::ErrorResolved {
                error_id: Some(active),
            }));
        }
        self.last_retry_key = None;
        out.push(AdapterEvent::new(BerryEventPayload::ErrorOccurred {
            error,
        }));
        out
    }

    /// Handle a Claude `rate_limit_event` frame. `allowed` status events are
    /// suppressed (legacy converter parity); warning/rejected carry the raw
    /// `rate_limit_info` object in `usage.rate_limit`.
    pub fn claude_rate_limit_event(&mut self, frame: &Value) -> Vec<AdapterEvent> {
        let Some(info) = frame
            .get("rate_limit_info")
            .or_else(|| frame.get("rateLimitInfo"))
            .or_else(|| frame.get("info"))
            .filter(|v| v.is_object())
            .cloned()
        else {
            return vec![];
        };
        let status = info
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        if status == "allowed" {
            return vec![];
        }
        let key = serde_json::to_string(&info).unwrap_or_default();
        if self.last_rate_limit_key.as_deref() == Some(key.as_str()) {
            return vec![];
        }
        self.last_rate_limit_key = Some(key);
        self.last_notice_key = None;
        vec![AdapterEvent::new(BerryEventPayload::UsageRateLimit {
            info: berry_protocol::RateLimitRecord::from_json(info),
        })]
    }

    /// Build an `error.retry` event for a Codex retryable `error`
    /// notification (`willRetry: true`).
    pub fn codex_error_retry(
        &mut self,
        params: &Value,
        turn_id: &str,
        attempt_hint: Option<u32>,
    ) -> Vec<AdapterEvent> {
        let error_obj = params.get("error").filter(|v| v.is_object());
        let message = get_str(params, &["message", "reason"])
            .or_else(|| {
                params
                    .get("error")
                    .and_then(Value::as_str)
                    .map(String::from)
            })
            .or_else(|| error_obj.and_then(|obj| get_str(obj, &["message", "reason"])));
        let Some(message) = message else {
            return vec![];
        };
        let scope = |keys: &[&str]| -> Option<u32> {
            get_u32(params, keys).or_else(|| error_obj.and_then(|obj| get_u32(obj, keys)))
        };
        let attempt = scope(&["attempt", "retryAttempt", "retry_attempt"]).or(attempt_hint);
        let max_attempts = scope(&["maxAttempts", "maxRetries", "max_attempts", "max_retries"]);
        let retry_after_ms = get_i64(params, &["retryAfterMs", "retry_after_ms", "retryAfter"])
            .or_else(|| error_obj.and_then(|obj| get_i64(obj, &["retryAfterMs", "retry_after_ms"])))
            .or_else(|| get_i64(params, &["delayMs", "delay_ms"]));
        let code = codex_error_info(params, error_obj);
        let kind = classify_error_kind(&message, code.as_deref());
        let error = ErrorRecord {
            id: format!("codex-error-{turn_id}"),
            kind: kind.to_string(),
            message: message.clone(),
            code,
            retryable: Some(true),
            attempt,
            max_attempts,
            source: Some("codex".to_string()),
            ..Default::default()
        };
        let key = format!("{kind}|{:?}|{:?}|{message}", attempt, max_attempts);
        if !self.dedupe_retry(key) {
            return vec![];
        }
        self.last_notice_key = None;
        self.active_error_id = Some(error.id.clone());
        vec![AdapterEvent::new(BerryEventPayload::ErrorRetry {
            error: Some(error),
            attempt,
            max_attempts,
            retry_after_ms,
        })]
    }

    /// Pi `auto_retry_start` → `error.retry`.
    pub fn pi_auto_retry_start(&mut self, event: &Value, turn_id: &str) -> Vec<AdapterEvent> {
        let message = get_str(event, &["errorMessage", "error_message", "message"])
            .unwrap_or_else(|| "Pi agent error".to_string());
        let attempt = get_u32(event, &["attempt"]).unwrap_or(1);
        let max_attempts = get_u32(event, &["maxAttempts", "max_attempts"]);
        let delay_ms = get_i64(event, &["delayMs", "delay_ms"]);
        let kind = classify_error_kind(&message, None);
        let error = ErrorRecord {
            id: format!("pi-error-{turn_id}"),
            kind: kind.to_string(),
            message: message.clone(),
            code: None,
            retryable: Some(true),
            attempt: Some(attempt),
            max_attempts,
            source: Some("pi".to_string()),
            ..Default::default()
        };
        let key = format!("{kind}|{attempt}|{max_attempts:?}|{message}");
        if !self.dedupe_retry(key) {
            return vec![];
        }
        self.last_notice_key = None;
        self.active_error_id = Some(error.id.clone());
        vec![AdapterEvent::new(BerryEventPayload::ErrorRetry {
            error: Some(error),
            attempt: Some(attempt),
            max_attempts,
            retry_after_ms: delay_ms,
        })]
    }

    /// Pi `auto_retry_end` → `error.resolved` on success, notice on failure.
    pub fn pi_auto_retry_end(&mut self, event: &Value, turn_id: &str) -> Vec<AdapterEvent> {
        let success = get_bool(event, &["success"]).unwrap_or(false);
        let attempt = get_u32(event, &["attempt"]).unwrap_or(0);
        if success {
            let error_id = self
                .active_error_id
                .take()
                .unwrap_or_else(|| format!("pi-error-{turn_id}"));
            self.last_retry_key = None;
            self.last_notice_key = None;
            return vec![AdapterEvent::new(BerryEventPayload::ErrorResolved {
                error_id: Some(error_id),
            })];
        }
        let final_error = get_str(event, &["finalError", "final_error"]);
        let message = match final_error {
            Some(error) if !error.trim().is_empty() => {
                format!("Retry failed (attempt {attempt}): {error}")
            }
            _ => format!("Retry failed (attempt {attempt})"),
        };
        self.last_retry_key = None;
        self.notice_message("error", message)
    }

    /// Pi `summarization_retry_*` lifecycle → notices.
    pub fn pi_summarization_retry(&mut self, event: &Value) -> Vec<AdapterEvent> {
        match event.get("type").and_then(Value::as_str) {
            Some("summarization_retry_scheduled") => {
                if self.summary_retry_active {
                    return vec![];
                }
                self.summary_retry_active = true;
                let attempt = get_u32(event, &["attempt"]).unwrap_or(0);
                let max_attempts = get_u32(event, &["maxAttempts", "max_attempts"]).unwrap_or(0);
                let error = get_str(event, &["errorMessage", "error_message"])
                    .unwrap_or_else(|| "summary failed".to_string());
                self.notice_message(
                    "info",
                    format!("Summary retry scheduled (attempt {attempt}/{max_attempts}): {error}"),
                )
            }
            Some("summarization_retry_attempt_start") => {
                if !self.summary_retry_active {
                    return vec![];
                }
                let source = get_str(event, &["source"]).unwrap_or_else(|| "unknown".to_string());
                self.notice_message("info", format!("Summary retry started ({source})"))
            }
            Some("summarization_retry_finished") => {
                if !self.summary_retry_active {
                    return vec![];
                }
                self.summary_retry_active = false;
                self.notice_message("info", "Summary retry completed")
            }
            _ => vec![],
        }
    }

    /// Pi `extension_ui_request` with `method: "notify"` → `notice`.
    pub fn pi_extension_notify(&mut self, event: &Value) -> Vec<AdapterEvent> {
        match event.get("method").and_then(Value::as_str) {
            // berry_change_title → ctx.ui.setTitle is an explicit agent rename,
            // the same as Claude's MCP change_title or a web rename; the hub
            // keeps a title the user locked (append_agent_rename).
            Some("setTitle") => match get_str(event, &["title"]) {
                Some(title) if !title.trim().is_empty() => {
                    vec![AdapterEvent::new(BerryEventPayload::SessionTitleChanged {
                        title: title.trim().to_string(),
                    })]
                }
                _ => vec![],
            },
            Some("notify") => {
                let message = match get_str(event, &["message"]) {
                    Some(message) => message,
                    None => return vec![],
                };
                let notify_type = get_str(event, &["notifyType", "notify_type"])
                    .map(|t| t.to_ascii_lowercase())
                    .unwrap_or_else(|| "info".to_string());
                let severity = match notify_type.as_str() {
                    "warning" | "warn" => "warning",
                    "error" => "error",
                    "success" => "success",
                    _ => "info",
                };
                self.notice(severity, None, None, Some(message))
            }
            _ => vec![],
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_name_reads_alike_however_the_provider_spells_it() {
        use classify_error_kind as kind;
        for spelled in [
            "rateLimit",
            "rate_limit",
            "rate-limit",
            "RATE LIMIT",
            "rate_limit_error",
        ] {
            assert_eq!(kind("", Some(spelled)), "rate_limit", "{spelled}");
        }
        for spelled in ["usageLimit", "usage_limit", "USAGE-LIMIT"] {
            assert_eq!(kind("", Some(spelled)), "usage_limit", "{spelled}");
        }
        for spelled in ["overloaded_error", "Overloaded", "529"] {
            assert_eq!(kind("", Some(spelled)), "overloaded", "{spelled}");
        }
        for spelled in ["context_length_exceeded", "prompt is too long"] {
            assert_eq!(kind("", Some(spelled)), "context_length", "{spelled}");
        }
        assert_eq!(kind("Invalid API key", None), "auth");
        assert_eq!(kind("", Some("invalid_request_error")), "invalid_request");
        assert_eq!(kind("Upstream timed out", None), "timeout");
    }

    #[test]
    fn http_status_numbers_are_matched_as_whole_tokens_not_substrings() {
        use classify_error_kind as kind;
        assert_eq!(kind("request timed out after 400 s", None), "timeout");
        assert_eq!(kind("upstream error 400ms", None), "provider_error");
        assert_eq!(
            kind("provider returned request id 14000", None),
            "provider_error"
        );
        assert_eq!(kind("HTTP 401 Unauthorized", None), "auth");
        assert_eq!(kind("status 429: too many requests", None), "rate_limit");
        assert_eq!(kind("HTTP 400 Bad Request", None), "invalid_request");
        assert_eq!(kind("bad request", Some("http_400")), "invalid_request");
    }

    #[test]
    fn what_the_provider_calls_the_error_outranks_the_words_of_its_message() {
        // Codex's own verdict beside a message that describes the symptom.
        assert_eq!(
            classify_error_kind("temporarily overloaded", Some("rateLimit")),
            "rate_limit"
        );
        assert_eq!(
            classify_error_kind("You've hit your limit", Some("usageLimit")),
            "usage_limit"
        );
        for spelled in ["usageLimit", "usage_limit", "USAGE-LIMIT"] {
            assert_eq!(
                classify_error_kind("temporarily overloaded (529)", Some(spelled)),
                "usage_limit",
                "{spelled}"
            );
        }
        assert_eq!(
            classify_error_kind("", Some("rateLimitExceeded")),
            "rate_limit"
        );
        // Without a code the message is all there is.
        assert_eq!(
            classify_error_kind("temporarily overloaded", None),
            "overloaded"
        );
        assert_eq!(
            classify_error_kind("Rate limit exceeded", None),
            "rate_limit"
        );
        // A code that names nothing specific leaves it to the message.
        assert_eq!(
            classify_error_kind("prompt is too long", Some("invalid_request_error")),
            "context_length"
        );
        assert_eq!(
            classify_error_kind("boom", Some("api_error")),
            "provider_error"
        );
    }

    #[test]
    fn claude_api_error_folds_identical_retries() {
        let mut diag = DiagState::new();
        let frame = json!({
            "type": "system", "subtype": "api_error",
            "retryAttempt": 1, "maxRetries": 4,
            "error": {"type": "overloaded_error", "message": "Overloaded"}
        });
        let first = diag.claude_api_error(&frame, "turn_1");
        assert_eq!(first.len(), 1);
        match &first[0].payload {
            BerryEventPayload::ErrorRetry {
                error: Some(error),
                attempt,
                max_attempts,
                ..
            } => {
                assert_eq!(error.id, "claude-api-error-turn_1");
                assert_eq!(error.kind, "overloaded");
                assert_eq!(error.message, "Overloaded");
                assert_eq!(error.code.as_deref(), Some("overloaded_error"));
                assert_eq!(error.retryable, Some(true));
                assert_eq!(*attempt, Some(1));
                assert_eq!(*max_attempts, Some(4));
            }
            other => panic!("expected error.retry, got {other:?}"),
        }
        // Consecutive identical retry folded.
        assert!(diag.claude_api_error(&frame, "turn_1").is_empty());
        // New attempt re-emits with the same stable id.
        let next = diag.claude_api_error(
            &json!({
                "type": "system", "subtype": "api_error",
                "retryAttempt": 2, "maxRetries": 4, "error": "Overloaded"
            }),
            "turn_1",
        );
        assert!(matches!(
            &next[0].payload,
            BerryEventPayload::ErrorRetry {
                attempt: Some(2),
                ..
            }
        ));
        // Success resolves the folded error once.
        let resolved = diag.resolve();
        assert!(matches!(
            &resolved[0].payload,
            BerryEventPayload::ErrorResolved { error_id: Some(id) } if id == "claude-api-error-turn_1"
        ));
        assert!(diag.resolve().is_empty());
    }

    #[test]
    fn claude_rate_limit_event_suppresses_allowed() {
        let mut diag = DiagState::new();
        assert!(
            diag.claude_rate_limit_event(&json!({
                "type": "rate_limit_event",
                "rate_limit_info": {"status": "allowed", "resetsAt": 1234}
            }))
            .is_empty()
        );
        let events = diag.claude_rate_limit_event(&json!({
            "type": "rate_limit_event",
            "rate_limit_info": {
                "status": "rejected", "resetsAt": 1234,
                "rateLimitType": "five_hour"
            }
        }));
        assert_eq!(events.len(), 1);
        match &events[0].payload {
            BerryEventPayload::UsageRateLimit { info } => {
                assert_eq!(info.status.as_deref(), Some("rejected"));
                assert_eq!(info.resets_at, Some(1234));
                assert_eq!(
                    info.extra.get("rateLimitType").and_then(Value::as_str),
                    Some("five_hour"),
                    "a field the typed record does not name is kept in extra"
                );
            }
            other => panic!("expected usage.rate_limit, got {other:?}"),
        }
        // Repeat is folded.
        assert!(
            diag.claude_rate_limit_event(&json!({
                "type": "rate_limit_event",
                "rate_limit_info": {
                    "status": "rejected", "resetsAt": 1234,
                    "rateLimitType": "five_hour"
                }
            }))
            .is_empty()
        );
    }

    #[test]
    fn codex_retryable_error_emits_error_retry() {
        let mut diag = DiagState::new();
        let events = diag.codex_error_retry(
            &json!({
                "error": {"message": "Rate limited", "codexErrorInfo": "rateLimit"},
                "willRetry": true,
                "attempt": 2,
                "maxAttempts": 5,
                "retryAfterMs": 1500
            }),
            "turn_1",
            None,
        );
        assert_eq!(events.len(), 1);
        match &events[0].payload {
            BerryEventPayload::ErrorRetry {
                error: Some(error),
                attempt,
                max_attempts,
                retry_after_ms,
            } => {
                assert_eq!(error.id, "codex-error-turn_1");
                assert_eq!(error.kind, "rate_limit");
                assert_eq!(error.message, "Rate limited");
                assert_eq!(error.code.as_deref(), Some("rateLimit"));
                assert_eq!(*attempt, Some(2));
                assert_eq!(*max_attempts, Some(5));
                assert_eq!(*retry_after_ms, Some(1500));
            }
            other => panic!("expected error.retry, got {other:?}"),
        }
        assert!(
            diag.codex_error_retry(
                &json!({
                    "error": {"message": "Rate limited", "codexErrorInfo": "rateLimit"},
                    "willRetry": true,
                    "attempt": 2,
                    "maxAttempts": 5
                }),
                "turn_1",
                None,
            )
            .is_empty()
        );
    }

    #[test]
    fn pi_retry_and_notice_lifecycle() {
        let mut diag = DiagState::new();
        let started = diag.pi_auto_retry_start(
            &json!({
                "type": "auto_retry_start", "attempt": 1, "maxAttempts": 3,
                "delayMs": 1000, "errorMessage": "429 Too Many Requests"
            }),
            "turn_2",
        );
        assert_eq!(started.len(), 1);
        match &started[0].payload {
            BerryEventPayload::ErrorRetry {
                error: Some(error),
                attempt,
                max_attempts,
                retry_after_ms,
            } => {
                assert_eq!(error.id, "pi-error-turn_2");
                assert_eq!(error.kind, "rate_limit");
                assert_eq!(*attempt, Some(1));
                assert_eq!(*max_attempts, Some(3));
                assert_eq!(*retry_after_ms, Some(1000));
            }
            other => panic!("expected error.retry, got {other:?}"),
        }
        // Duplicate attempt folded.
        assert!(
            diag.pi_auto_retry_start(
                &json!({
                    "type": "auto_retry_start", "attempt": 1, "maxAttempts": 3,
                    "delayMs": 1000, "errorMessage": "429 Too Many Requests"
                }),
                "turn_2",
            )
            .is_empty()
        );
        let ended = diag.pi_auto_retry_end(
            &json!({"type": "auto_retry_end", "success": true, "attempt": 1}),
            "turn_2",
        );
        assert!(matches!(
            &ended[0].payload,
            BerryEventPayload::ErrorResolved { error_id: Some(id) } if id == "pi-error-turn_2"
        ));
        let failed = diag.pi_auto_retry_end(
            &json!({
                "type": "auto_retry_end", "success": false, "attempt": 2,
                "finalError": "still failing"
            }),
            "turn_2",
        );
        assert!(matches!(
            &failed[0].payload,
            BerryEventPayload::Notice { severity: Some(s), message: Some(m), .. }
                if s == "error" && m == "Retry failed (attempt 2): still failing"
        ));
    }

    #[test]
    fn pi_notices_and_duplicate_folding() {
        let mut diag = DiagState::new();
        let first = diag.pi_summarization_retry(&json!({
            "type": "summarization_retry_scheduled", "attempt": 1, "maxAttempts": 2,
            "errorMessage": "boom"
        }));
        assert_eq!(first.len(), 1);
        assert!(matches!(
            &first[0].payload,
            BerryEventPayload::Notice { message: Some(m), .. }
                if m == "Summary retry scheduled (attempt 1/2): boom"
        ));
        assert!(
            diag.pi_summarization_retry(&json!({
                "type": "summarization_retry_scheduled", "attempt": 2, "maxAttempts": 2,
                "errorMessage": "boom"
            }))
            .is_empty()
        );
        let started = diag.pi_summarization_retry(&json!({
            "type": "summarization_retry_attempt_start", "source": "compaction"
        }));
        assert!(matches!(
            &started[0].payload,
            BerryEventPayload::Notice { message: Some(m), .. }
                if m == "Summary retry started (compaction)"
        ));
        let finished = diag.pi_summarization_retry(&json!({
            "type": "summarization_retry_finished"
        }));
        assert!(matches!(
            &finished[0].payload,
            BerryEventPayload::Notice { message: Some(m), .. } if m == "Summary retry completed"
        ));
        // A finished summarization retry stops further lifecycle notices.
        assert!(
            diag.pi_summarization_retry(&json!({"type": "summarization_retry_finished"}))
                .is_empty()
        );

        let notify = diag.pi_extension_notify(&json!({
            "type": "extension_ui_request", "id": "n1", "method": "notify",
            "message": "Heads up", "notifyType": "warning"
        }));
        assert_eq!(notify.len(), 1);
        assert!(matches!(
            &notify[0].payload,
            BerryEventPayload::Notice { severity: Some(s), message: Some(m), .. }
                if s == "warning" && m == "Heads up"
        ));
        // Consecutive identical notice folded.
        assert!(
            diag.pi_extension_notify(&json!({
                "type": "extension_ui_request", "id": "n2", "method": "notify",
                "message": "Heads up", "notifyType": "warning"
            }))
            .is_empty()
        );
        // Non-notify extension UI requests are ignored.
        assert!(
            diag.pi_extension_notify(&json!({
                "type": "extension_ui_request", "id": "n3", "method": "setStatus"
            }))
            .is_empty()
        );
    }

    #[test]
    fn pi_extension_set_title_is_an_explicit_agent_rename() {
        let mut diag = DiagState::new();
        let events = diag.pi_extension_notify(&json!({
            "type": "extension_ui_request", "method": "setTitle", "title": "Fix login bug"
        }));
        assert_eq!(events.len(), 1);
        assert!(matches!(
            &events[0].payload,
            BerryEventPayload::SessionTitleChanged { title } if title == "Fix login bug"
        ));
        // A blank title is not a rename.
        assert!(
            diag.pi_extension_notify(&json!({"method": "setTitle", "title": "   "}))
                .is_empty()
        );
    }
}
