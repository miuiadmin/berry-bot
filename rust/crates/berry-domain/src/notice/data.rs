//! Compact decoder for the legacy `notice` event `data` map (`2.2-W1-02`).
//!
//! `NoticeData` has forty optional fields; deriving `Deserialize` for it pulls
//! ~14 KB of field visitors into the browser wasm even though only a direct
//! `notice` event decodes it. Reading the JSON value directly keeps the same
//! rules (camelCase keys, null = absent, unknown keys ignored, a wrongly typed
//! known key rejects the whole payload).

use berry_protocol::NoticeData;
use serde_json::{Map, Value};

fn text(obj: &Map<String, Value>, key: &str) -> Result<Option<String>, ()> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.clone())),
        Some(_) => Err(()),
    }
}

fn int(obj: &Map<String, Value>, key: &str) -> Result<Option<i64>, ()> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(number)) => number.as_i64().map(Some).ok_or(()),
        Some(_) => Err(()),
    }
}

fn uint(obj: &Map<String, Value>, key: &str) -> Result<Option<u32>, ()> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(number)) => number
            .as_u64()
            .and_then(|value| u32::try_from(value).ok())
            .map(Some)
            .ok_or(()),
        Some(_) => Err(()),
    }
}

fn flag(obj: &Map<String, Value>, key: &str) -> Result<Option<bool>, ()> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Bool(value)) => Ok(Some(*value)),
        Some(_) => Err(()),
    }
}

macro_rules! fill {
    ($obj:expr, $data:expr, $bad:expr, $($field:ident: $key:literal => $kind:ident),* $(,)?) => {
        $(
            match $kind($obj, $key) {
                Ok(value) => $data.$field = value,
                Err(()) => $bad = true,
            }
        )*
    };
}

#[allow(clippy::field_reassign_with_default)]
pub(super) fn notice_data_from_value(value: &Value) -> Option<NoticeData> {
    let obj = value.as_object()?;
    let mut data = NoticeData::default();
    let mut bad = false;
    fill!(
        obj,
        data,
        bad,
        model: "model" => text,
        display_name: "displayName" => text,
        from_model: "fromModel" => text,
        to_model: "toModel" => text,
        from_display_name: "fromDisplayName" => text,
        to_display_name: "toDisplayName" => text,
        error_kind: "errorKind" => text,
        http_status: "httpStatus" => int,
        attempt: "attempt" => uint,
        max_attempts: "maxAttempts" => uint,
        retry_after_ms: "retryAfterMs" => int,
        retry_in_sec: "retryInSec" => int,
        tokens_before: "tokensBefore" => int,
        tokens_after: "tokensAfter" => int,
        tokens: "tokens" => int,
        context_window: "contextWindow" => int,
        window: "window" => int,
        percent: "percent" => uint,
        threshold: "threshold" => uint,
        explosion: "explosion" => flag,
        trigger: "trigger" => text,
        duration_ms: "durationMs" => int,
        summary: "summary" => text,
        exit_code: "exitCode" => int,
        signal: "signal" => text,
        phase: "phase" => text,
        expected: "expected" => flag,
        limit_type: "limitType" => text,
        resets_at: "resetsAt" => int,
        retry_after_sec: "retryAfterSec" => int,
        scope: "scope" => text,
        reason: "reason" => text,
        provider: "provider" => text,
        current: "current" => int,
        total: "total" => int,
        task_title: "taskTitle" => text,
        task_kind: "taskKind" => text,
        agent_label: "agentLabel" => text,
        occurrence: "occurrence" => uint,
        silence_ms: "silenceMs" => int,
        title_previous: "titlePrevious" => text,
        title_next: "titleNext" => text,
        actor: "actor" => text,
    );
    if bad { None } else { Some(data) }
}
