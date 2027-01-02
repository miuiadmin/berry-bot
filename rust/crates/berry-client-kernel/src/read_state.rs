//! Read-state semantics over JSON: the shell calls these (through the wasm
//! binding) instead of its own TS copies once the Berry Core wasm is loaded.
//!
//! The rules live in `berry_protocol::read_state`; this module only marshals
//! JSON. `rust/schema/read-state-golden.json` pins every case.

use berry_protocol::read_state::{
    ReadIntent, ReadState, ack_read_state, effective_read_state, merge_read_state,
    read_intent_after_conflict, rebase_queued_intent,
};
use serde_json::json;

fn parse_state(value: &str) -> Result<ReadState, String> {
    serde_json::from_str(value).map_err(|err| format!("read state: {err}"))
}

fn parse_intent(value: &str) -> Result<ReadIntent, String> {
    serde_json::from_str(value).map_err(|err| format!("read intent: {err}"))
}

fn to_json<T: serde::Serialize>(value: &T) -> Result<String, String> {
    serde_json::to_string(value).map_err(|err| err.to_string())
}

/// Merge an authoritative read state (`None` when nothing is held yet).
pub fn merge_read_state_json(
    current_json: Option<&str>,
    incoming_json: &str,
) -> Result<String, String> {
    let current = match current_json.map(str::trim).filter(|raw| !raw.is_empty()) {
        Some(raw) => Some(parse_state(raw)?),
        None => None,
    };
    to_json(&merge_read_state(current, parse_state(incoming_json)?))
}

/// The state a page shows: authoritative state plus a queued intent applied.
pub fn read_state_effective_json(
    server_json: &str,
    pending_json: Option<&str>,
) -> Result<String, String> {
    let pending = match pending_json.map(str::trim).filter(|raw| !raw.is_empty()) {
        Some(raw) => Some(parse_intent(raw)?),
        None => None,
    };
    to_json(&effective_read_state(
        parse_state(server_json)?,
        pending.as_ref(),
    ))
}

/// A queued intent rebased on the acknowledged state of an in-flight request.
pub fn rebase_queued_intent_json(
    queued_json: &str,
    in_flight_json: &str,
    response_json: &str,
) -> Result<String, String> {
    to_json(&rebase_queued_intent(
        parse_intent(queued_json)?,
        &parse_intent(in_flight_json)?,
        parse_state(response_json)?,
    ))
}

/// What to do after a conflict (409) whose body carries the authoritative
/// state: `null` drops the intent, otherwise `{intent, attempts}` (attempts
/// is `null` for a restored fallback).
pub fn read_intent_after_conflict_json(
    rejected_json: &str,
    authoritative_json: &str,
    restore_json: Option<&str>,
    attempts: f64,
) -> Result<Option<String>, String> {
    let restore = match restore_json.map(str::trim).filter(|raw| !raw.is_empty()) {
        Some(raw) => Some(parse_intent(raw)?),
        None => None,
    };
    let outcome = read_intent_after_conflict(
        &parse_intent(rejected_json)?,
        parse_state(authoritative_json)?,
        restore.as_ref(),
        attempts as u32,
    );
    match outcome {
        None => Ok(None),
        Some((intent, attempts)) => Ok(Some(
            json!({ "intent": intent, "attempts": attempts }).to_string(),
        )),
    }
}

/// The hub's `read` acknowledgement transition, exposed for parity tests and
/// clients that want to preview what an acknowledgement will do.
pub fn ack_read_state_json(
    current_json: &str,
    read_revision: f64,
    expected_version: Option<f64>,
) -> Result<String, String> {
    let (next, changed) = ack_read_state(
        parse_state(current_json)?,
        read_revision as i64,
        expected_version.map(|value| value as i64),
    );
    Ok(json!({ "state": next, "changed": changed }).to_string())
}
