//! Runner event projection, session-state updates, and command-receipt
//! handlers extracted from `ws_runner.rs` (graduating `ws_runner.rs` < 1,500 lines).

use berry_protocol::{
    API_VERSION, BerryEvent, BerryEventPayload, HubWelcome, PROTOCOL_VERSION, RunnerCommandReceipt,
    RunnerSessionStateParams, native_session_metadata_key,
};
use berry_store::NewMessage as StoreNewMessage;
use serde_json::{Value, json};
use tokio::sync::mpsc;

use crate::state::{AppState, now_ms};
use crate::ws_runner::{RUNNER_EVENT_MAX_BATCH, respond_runner_error};
use crate::ws_util::{rpc_error, rpc_result, send_value};

const MAX_COMMAND_ID_CHARS: usize = 128;
const RECEIPT_STATES: &[&str] = &["accepted", "applied", "rejected", "failed", "duplicate"];

pub(crate) fn hub_welcome(state: &AppState) -> HubWelcome {
    HubWelcome {
        hub_version: state.config.hub_version.clone(),
        protocol_version: PROTOCOL_VERSION,
        api_version: API_VERSION,
        // What this hub promises the runner; a runner that knows a name acts
        // on it and one that does not ignores it.
        limits: Some(json!({"eventBatchMax": RUNNER_EVENT_MAX_BATCH})),
        capabilities: Some(json!({
            "eventBatchAck": true,
            "acceptedReceipt": true,
            "activeTurns": true,
            "steer": true,
            "relayBodyZstd": true,
            "separateRelayWs": true,
        })),
    }
}

pub(crate) async fn project_event(state: &AppState, session_id: &str, event: &BerryEvent) {
    if let BerryEventPayload::MessageSettled {
        final_text,
        item_id,
        stream,
        ..
    } = &event.payload
    {
        // The row's id is the one the client core gives the live message: the
        // item's id, else the stream's — never an id of the hub's own, which
        // the live row could not match (the two would show as two messages).
        let id = item_id.clone().unwrap_or_else(|| stream.stream_id.clone());
        let msg = StoreNewMessage {
            id: id.clone(),
            session_id: session_id.to_string(),
            // Ignored by `insert_message_next_seq` (seq is allocated in the store
            // under the session row lock).
            seq: 0,
            local_id: None,
            role: Some("assistant".to_string()),
            content: json!({"type": "text", "text": final_text}),
            created_at: event.timestamp,
        };
        if let Err(err) = state.store.insert_message_next_seq(msg).await {
            tracing::warn!(error = %err, session_id = %session_id, "failed to project message");
        } else if let Some(event_seq) = event.seq
            && let Err(err) = state
                .store
                .set_message_event_seq(session_id, &id, event_seq)
                .await
        {
            tracing::warn!(error = %err, session_id = %session_id, "failed to place the answer on the timeline");
        }
    }
}

/// A told value as it is kept: trimmed, blank as nothing, and no longer than
/// `max` characters.
fn told(value: Option<&str>, max: usize) -> Result<Option<&str>, String> {
    let value = value.map(str::trim).filter(|value| !value.is_empty());
    if value.is_some_and(|value| value.chars().count() > max) {
        Err(format!("at most {max} characters"))
    } else {
        Ok(value)
    }
}

/// `runner.session.state`: what a runner tells the hub about a session it
/// runs (H-08, H-12) — the agent's own session id, and the reasoning effort a
/// turn really ran with when the agent could not be given the one asked for.
/// The hub keeps the id in the session's metadata under the key the old hub
/// used for that agent, so a session brought over from it resumes on the same
/// native session; the effort as the session's effort, so every picker shows
/// the level that took. It answers; a runner that asked with an id sends the
/// session's first message only once it has that answer. A runner speaks only
/// for the sessions of its own machine and namespace (M-03).
pub(crate) async fn handle_session_state(
    state: &AppState,
    out_tx: &mpsc::Sender<String>,
    id: Option<String>,
    machine_id: Option<&str>,
    namespace: Option<&str>,
    params: Value,
) -> bool {
    let invalid = |message: String| (id.clone(), message);
    let parsed: RunnerSessionStateParams = match serde_json::from_value(params) {
        Ok(parsed) => parsed,
        Err(err) => {
            let (id, message) = invalid(format!(
                "runner.session.state params are not shaped as expected: {err}"
            ));
            return respond_runner_error(out_tx, id, "invalid_params", &message).await;
        }
    };
    if parsed.session_id.trim().is_empty() || parsed.session_id.chars().count() > 128 {
        let (id, message) = invalid("sessionId must be 1-128 characters".to_string());
        return respond_runner_error(out_tx, id, "invalid_params", &message).await;
    }
    let (native, effort) = match (
        told(parsed.native_session_id.as_deref(), 256),
        told(parsed.reasoning_effort.as_deref(), 64),
    ) {
        (Ok(native), Ok(effort)) => (native, effort),
        (Err(message), _) | (_, Err(message)) => {
            let (id, message) = invalid(message);
            return respond_runner_error(out_tx, id, "invalid_params", &message).await;
        }
    };
    // Nothing told is nothing to keep: a notification passes, a request is
    // refused (a runner that asked waits for this answer).
    if native.is_none() && effort.is_none() {
        let (id, message) =
            invalid("nothing to keep: nativeSessionId or reasoningEffort".to_string());
        return respond_runner_error(out_tx, id, "invalid_params", &message).await;
    }
    let kept = async {
        let session = state
            .store
            .get_session(&parsed.session_id)
            .await
            .map_err(|err| ("store_error", err.to_string()))?
            .ok_or_else(|| ("session_not_found", "no such session".to_string()))?;
        if session.machine_id.as_deref() != machine_id
            || session.namespace != namespace.unwrap_or("default")
        {
            return Err((
                "session_not_yours",
                "the session is not this runner's to speak for".to_string(),
            ));
        }
        let mut key = None;
        if let Some(native) = native {
            let native_key =
                native_session_metadata_key(session.agent.as_deref().unwrap_or_default());
            state
                .store
                .set_session_native_id(
                    &session.id,
                    session.agent.as_deref().unwrap_or_default(),
                    Some(native),
                )
                .await
                .map_err(|err| ("store_error", err.to_string()))?
                .ok_or_else(|| ("session_not_found", "no such session".to_string()))?;
            key = Some(native_key);
        }
        if let Some(effort) = effort {
            state
                .store
                .set_session_effort(&session.id, Some(effort))
                .await
                .map_err(|err| ("store_error", err.to_string()))?
                .ok_or_else(|| ("session_not_found", "no such session".to_string()))?;
        }
        Ok::<Option<String>, (&'static str, String)>(key)
    }
    .await;
    match (kept, id) {
        (Ok(key), Some(id)) => {
            let mut answer = json!({"ok": true});
            if let Some(key) = &key {
                answer["key"] = json!(key);
            }
            send_value(out_tx, &rpc_result(&id, answer)).await
        }
        (Ok(_), None) => true,
        (Err((code, message)), id) => respond_runner_error(out_tx, id, code, &message).await,
    }
}

pub(crate) async fn handle_command_receipt(
    state: &AppState,
    out_tx: &mpsc::Sender<String>,
    id: Option<String>,
    params: Value,
) -> bool {
    let receipt: RunnerCommandReceipt = match serde_json::from_value(params) {
        Ok(r) => r,
        Err(err) => {
            return match id {
                Some(id) => {
                    send_value(out_tx, &rpc_error(&id, "invalid_params", &err.to_string())).await
                }
                None => true,
            };
        }
    };
    // L-10: validate the receipt shape before touching the database.
    if !RECEIPT_STATES.contains(&receipt.state.as_str()) {
        return respond_runner_error(
            out_tx,
            id,
            "invalid_params",
            &format!(
                "invalid receipt state {:?}; expected one of {}",
                receipt.state,
                RECEIPT_STATES.join(", ")
            ),
        )
        .await;
    }
    if receipt.command_id.trim().is_empty()
        || receipt.command_id.chars().count() > MAX_COMMAND_ID_CHARS
    {
        return respond_runner_error(
            out_tx,
            id,
            "invalid_params",
            &format!("commandId must be 1-{MAX_COMMAND_ID_CHARS} characters"),
        )
        .await;
    }
    tracing::info!(
        command_id = %receipt.command_id,
        state = %receipt.state,
        "runner command receipt"
    );

    let meta = {
        let guard = state.commands.read().await;
        guard.get(&receipt.command_id).cloned()
    };
    // A command this process does not remember was sent before the hub last
    // started, by a turn that went on running across the restart (its runner
    // reports the receipt when the turn ends): the ledger row is there all
    // the same and gets its end state. L-10 still holds — an UPDATE creates
    // no row, so a command nobody ever sent leaves nothing behind.
    if meta.is_none() {
        tracing::info!(
            command_id = %receipt.command_id,
            state = %receipt.state,
            "receipt for a command sent before this hub started"
        );
    }
    // A prompt the runner says it already completed (its bounded dedup table)
    // comes back without a turn or any turn event: a `duplicate` receipt from
    // a runner that names it, or an `applied` receipt while the dispatch
    // placeholder is still unstarted (older runners). Settle the placeholder
    // so the session is not stuck "starting" and reconciliation does not hand
    // the same prompt out forever.
    if matches!(receipt.state.as_str(), "duplicate" | "applied") {
        // Close the ledger job first so its terminal error code records the
        // duplicate cause; the legacy placeholder settlement that follows then
        // sees an already-terminal job.
        crate::turn_ledger::on_command_duplicate(state, &receipt.command_id).await;
        if crate::queue_reconcile::settle_duplicate_prompt(state, &receipt.command_id).await {
            tracing::info!(
                command_id = %receipt.command_id,
                "a duplicate prompt the runner already completed is settled"
            );
        }
    }
    if receipt.state == "accepted" {
        crate::turn_ledger::on_command_accepted(state, &receipt.command_id).await;
    }
    // A prompt's `accepted` receipt says the runner received the command: its
    // message moves from `sent` to `dispatched` and the session row stops
    // waiting for a receipt (migrations 0022/0026).
    if receipt.state == "accepted"
        && let Err(err) = state
            .store
            .accept_dispatched_command(&receipt.command_id)
            .await
    {
        tracing::warn!(
            error = %err,
            command_id = %receipt.command_id,
            "failed to mark the accepted prompt dispatched"
        );
    }
    let error_json = receipt
        .error
        .as_ref()
        .and_then(|e| serde_json::to_string(e).ok());
    let now = now_ms();
    let res = sqlx::query(
        "UPDATE commands SET state = ?, error = ?, updated_at = ? WHERE command_id = ?",
    )
    .bind(&receipt.state)
    .bind(&error_json)
    .bind(now)
    .bind(&receipt.command_id)
    .execute(state.store.pool())
    .await;
    match res {
        Ok(result) if result.rows_affected() == 0 => {
            // A remembered command whose row is gone is worth a word; one sent
            // before this hub started (no row, or already in that state) is not.
            if let Some(meta) = meta {
                tracing::warn!(
                    command_id = %receipt.command_id,
                    session_id = ?meta.session_id,
                    kind = %meta.kind,
                    "command receipt did not match a commands row"
                );
            }
        }
        Ok(_) => {}
        Err(err) => tracing::warn!(error = %err, "failed to persist command receipt"),
    }

    match id {
        Some(id) => send_value(out_tx, &rpc_result(&id, json!({"ok": true}))).await,
        None => true,
    }
}
