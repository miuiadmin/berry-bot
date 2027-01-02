//! Private helpers for the UniFFI shell, split out of `lib.rs` to keep the
//! production file within the architecture line budget.

use berry_client_kernel::ClientNotification;
use berry_protocol::EventCursor;
use serde_json::json;

use crate::ClientFfiError;

pub(super) fn empty_to_none(value: String) -> Option<String> {
    if value.is_empty() { None } else { Some(value) }
}

pub(super) fn cursor_from(
    after_epoch: Option<i64>,
    after_seq: Option<i64>,
) -> Result<Option<EventCursor>, ClientFfiError> {
    match (after_epoch, after_seq) {
        (Some(epoch), Some(seq)) => Ok(Some(EventCursor::new(epoch, seq))),
        (None, None) => Ok(None),
        _ => Err(ClientFfiError::message(
            "after_epoch and after_seq must be provided together",
        )),
    }
}

/// Map a core [`ClientNotification`] to the `(kind, payload_json)` pair
/// handed to [`ClientListener::on_notification`].
pub(super) fn notification_parts(notification: &ClientNotification) -> (String, String) {
    match notification {
        ClientNotification::StateChanges { changes } => (
            "state_changes".to_string(),
            serde_json::to_string(changes).unwrap_or_else(|_| "[]".to_string()),
        ),
        ClientNotification::HubFrame { frame } => (
            "hub_frame".to_string(),
            serde_json::to_string(frame).unwrap_or_else(|_| "null".to_string()),
        ),
        ClientNotification::Connected {
            hub_version,
            protocol_version,
            api_version,
        } => (
            "connected".to_string(),
            json!({
                "hubVersion": hub_version,
                "protocolVersion": protocol_version,
                "apiVersion": api_version,
            })
            .to_string(),
        ),
        ClientNotification::Disconnected { message } => (
            "disconnected".to_string(),
            json!({ "message": message }).to_string(),
        ),
        ClientNotification::Error { message } => (
            "error".to_string(),
            json!({ "message": message }).to_string(),
        ),
        ClientNotification::Event { .. } => (
            "event".to_string(),
            serde_json::to_string(notification).unwrap_or_else(|_| "null".to_string()),
        ),
        ClientNotification::SessionsChanged { .. } => (
            "sessions_changed".to_string(),
            serde_json::to_string(notification).unwrap_or_else(|_| "null".to_string()),
        ),
        ClientNotification::BotsChanged { .. } => (
            "bots_changed".to_string(),
            serde_json::to_string(notification).unwrap_or_else(|_| "null".to_string()),
        ),
        ClientNotification::MachinesChanged { .. } => (
            "machines_changed".to_string(),
            serde_json::to_string(notification).unwrap_or_else(|_| "null".to_string()),
        ),
        ClientNotification::ScopeSubscribed { .. } => (
            "scope_subscribed".to_string(),
            serde_json::to_string(notification).unwrap_or_else(|_| "null".to_string()),
        ),
    }
}
