//! `prompt.wait_changed` producer (Berry 2.1 `2.1-W1-06` / `PR-P1`).
//!
//! Emits `prompt.wait_changed` strictly on state transitions (`waiting` or
//! `reason` actually changed compared to the persisted `session_state.waiting`)
//! so `session_state.waiting` and every client's `view.waiting` accurately
//! reflect why queued prompts are waiting (`turn_active` | `runner_offline` |
//! `queue`) and clear immediately (`waiting: false`) once the queue drains.

use berry_protocol::{BerryEvent, BerryEventPayload, Channel};

use crate::queue::active_turn;
use crate::state::{AppState, broadcast_event, now_ms};

/// Recompute the session's prompt-wait state and emit `prompt.wait_changed`
/// when `(waiting, reason)` differs from the currently persisted projection.
pub(crate) async fn sync_prompt_wait_state(state: &AppState, session_id: &str) {
    let remaining = state
        .store
        .list_queued_prompts(session_id)
        .await
        .unwrap_or_default();
    let (waiting, reason) = if remaining.is_empty() {
        (false, None)
    } else if active_turn(state, session_id).await.is_some() {
        (true, Some("turn_active".to_string()))
    } else {
        let offline = match state.store.get_session(session_id).await.ok().flatten() {
            Some(sess) => match sess.machine_id.as_deref() {
                Some(mid) => !state.runners.read().await.contains_key(mid),
                None => false,
            },
            None => false,
        };
        // Only emit `waiting: true` when a prompt is genuinely blocked behind
        // an active turn (`turn_active`) or an offline runner (`runner_offline`),
        // avoiding transient 1 ms waiting noise on immediate idle pass-through.
        if offline {
            (true, Some("runner_offline".to_string()))
        } else {
            (false, None)
        }
    };

    // Change-only semantics: skip emitting if persisted waiting state already
    // matches `(waiting, reason)` (and do not emit an initial `waiting: false`
    // when nothing was ever waiting).
    let prev = state
        .store
        .get_session_state(session_id)
        .await
        .ok()
        .flatten()
        .and_then(|proj| proj.waiting);
    let unchanged = match prev {
        Some(cur) => cur.waiting == waiting && cur.reason == reason,
        None => !waiting,
    };
    if unchanged {
        return;
    }

    let mut ev = BerryEvent::new(
        state.gen_id("evt"),
        session_id.to_string(),
        Channel::Control,
        BerryEventPayload::PromptWaitChanged {
            session_id: Some(session_id.to_string()),
            waiting: Some(waiting),
            reason,
        },
    );
    ev.timestamp = now_ms();
    ev.origin = Some(berry_protocol::Origin::Live);
    ev.source = berry_protocol::EventSource {
        kind: berry_protocol::SourceKind::Hub,
        ..Default::default()
    };
    match state.store.append_event(session_id, ev).await {
        Ok(appended) => {
            if !appended.deduplicated {
                broadcast_event(state, session_id, &appended.event).await;
            }
        }
        Err(err) => {
            tracing::warn!(error = %err, session_id = %session_id, "failed to append prompt.wait_changed");
        }
    }
}
