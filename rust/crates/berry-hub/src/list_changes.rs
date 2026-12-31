//! The sessions of a scope as they change, for the lists the old Web shows.
//!
//! A client subscribed to a scope (`client.subscribe` with `scope:
//! "namespace"`) is told — `hub.sessions.changed`, a moment after they happen
//! — which sessions changed in a way a list's row shows: a turn began or
//! ended, an answer settled, a title, a pin, a prompt, the session made or
//! removed, its machine online or not. It then reads their rows again. A
//! stream delta is no such change: a list shows none of them, and a turn says
//! thousands.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::atomic::Ordering;
use std::time::Duration;

use berry_protocol::{BotChange, HubBotsChanged, HubSessionsChanged, SessionListChange, methods};
use serde_json::json;
use tokio::sync::mpsc;

use crate::state::AppState;
use crate::ws_util::notification;

/// Whose sessions a watcher is told of: one namespace's, or (`None`) every
/// namespace's — an administrator's that named none.
pub type ListScope = Option<String>;

/// Per scope, the sessions not told of yet and what changed in each.
pub type ListChanges = HashMap<ListScope, BTreeMap<String, BTreeSet<String>>>;

/// Per scope, the bots not told of yet and, in each, the ledger items that
/// changed (an empty set: the bot itself changed).
pub type BotChanges = HashMap<ListScope, BTreeMap<String, BTreeSet<String>>>;

/// One connection told of a scope's changes: its outgoing queue, written to
/// without waiting.
#[derive(Clone)]
pub struct ListWatcher {
    pub conn_tx: mpsc::Sender<String>,
}

/// Changes are gathered this long before a scope's watchers are told, so
/// that a turn's end — several events in a row — is one notice.
const QUIET: Duration = Duration::from_millis(300);

/// Whether a journal event changes what a list's row of its session shows,
/// and how to say so.
pub fn reason_of_event(event_type: &str) -> Option<&'static str> {
    if event_type.starts_with("turn.") {
        Some("turn")
    } else if event_type.starts_with("session.") {
        Some("session")
    } else if event_type == "message.settled" {
        Some("answer")
    } else if event_type.starts_with("prompt.") {
        Some("prompt")
    } else if event_type.starts_with("error.")
        || event_type.starts_with("background.")
        || event_type.starts_with("subagent.")
        || event_type.starts_with("workflow.")
        || event_type.starts_with("context.compaction.")
        || event_type == "usage.updated"
        || event_type == "usage.rate_limit"
        || event_type == "agent.status.changed"
        || event_type == "session.tasks.changed"
        || event_type.starts_with("permission.")
        || event_type.starts_with("question.")
    {
        // W5-6: these change SessionDto.statusSummary shown in list rows.
        Some("status")
    } else {
        None
    }
}

/// The key a connection keeps its subscription to a scope under (a
/// connection's subscriptions are keyed by what they are told of).
pub fn scope_key(scope: &ListScope) -> String {
    match scope {
        Some(namespace) => format!("scope:{namespace}"),
        None => "scope:*".to_string(),
    }
}

/// The scope a subscription key names, when it names one.
pub fn scope_of_key(key: &str) -> Option<ListScope> {
    let rest = key.strip_prefix("scope:")?;
    Some((rest != "*").then(|| rest.to_string()))
}

/// Note that `session_id` of `namespace` changed in a way a list's row shows
/// (`reason`). The scopes' watchers are told of it together with the changes
/// that follow, a moment later ([`ensure_teller`]).
pub async fn note(state: &AppState, namespace: &str, session_id: &str, reason: &str) {
    let scopes: Vec<ListScope> = {
        let watchers = state.list_watchers.read().await;
        [Some(namespace.to_string()), None]
            .into_iter()
            .filter(|scope| watchers.get(scope).is_some_and(|map| !map.is_empty()))
            .collect()
    };
    if scopes.is_empty() {
        return;
    }
    {
        let mut ns = state.session_namespaces.write().await;
        if ns.len() >= 4096 {
            ns.clear();
        }
        ns.insert(session_id.to_string(), namespace.to_string());
    }
    {
        let mut changes = state
            .list_changes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        for scope in scopes {
            changes
                .entry(scope)
                .or_default()
                .entry(session_id.to_string())
                .or_default()
                .insert(reason.to_string());
        }
    }
    state.list_changes_wake.notify_one();
}

/// Note that a bot of `namespace` changed — itself, or (with `item_id`) one
/// item of its ledger. The scope's watchers are told of it with the changes
/// that follow, a moment later ([`ensure_teller`]).
pub async fn note_bot(state: &AppState, namespace: &str, bot_id: &str, item_id: Option<&str>) {
    let scopes: Vec<ListScope> = {
        let watchers = state.list_watchers.read().await;
        [Some(namespace.to_string()), None]
            .into_iter()
            .filter(|scope| watchers.get(scope).is_some_and(|map| !map.is_empty()))
            .collect()
    };
    if scopes.is_empty() {
        return;
    }
    {
        let mut changes = state
            .bot_changes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        for scope in scopes {
            changes
                .entry(scope)
                .or_default()
                .entry(bot_id.to_string())
                .or_default()
                .insert(item_id.unwrap_or_default().to_string());
        }
    }
    state.list_changes_wake.notify_one();
}

/// Note that a journal event changed its session's row, when it did.
pub async fn note_event(state: &AppState, session_id: &str, event_type: &str) {
    let Some(reason) = reason_of_event(event_type) else {
        return;
    };
    if state.list_watchers.read().await.is_empty() {
        return;
    }
    if let Some(namespace) = namespace_of(state, session_id).await {
        note(state, &namespace, session_id, reason).await;
    }
}

/// Note that every session of a machine changed: it came online or went away.
pub async fn note_machine(state: &AppState, machine_id: &str) {
    if state.list_watchers.read().await.is_empty() {
        return;
    }
    match state.store.session_ids_of_machine(machine_id).await {
        Ok(rows) => {
            for (session_id, namespace) in rows {
                note(state, &namespace, &session_id, "machine").await;
            }
        }
        Err(err) => tracing::warn!(
            error = %err,
            machine_id,
            "the sessions of a machine could not be read to tell of their change"
        ),
    }
}

/// A session's namespace: remembered from the last change told of it, else
/// read once from the store and remembered.
async fn namespace_of(state: &AppState, session_id: &str) -> Option<String> {
    if let Some(namespace) = state
        .session_namespaces
        .read()
        .await
        .get(session_id)
        .cloned()
    {
        return Some(namespace);
    }
    let row = state.store.get_session(session_id).await.ok().flatten()?;
    state
        .session_namespaces
        .write()
        .await
        .insert(session_id.to_string(), row.namespace.clone());
    Some(row.namespace)
}

/// Tell the watchers of the changes gathered. The first watcher starts it;
/// it runs once per hub.
pub fn ensure_teller(state: &AppState) {
    if state.list_teller_running.swap(true, Ordering::SeqCst) {
        return;
    }
    let state = state.clone();
    tokio::spawn(async move {
        loop {
            state.list_changes_wake.notified().await;
            tokio::time::sleep(QUIET).await;
            let mut changes = std::mem::take(
                &mut *state
                    .list_changes
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner()),
            );
            for (scope, sessions) in changes.drain() {
                let sessions: Vec<SessionListChange> = sessions
                    .into_iter()
                    .map(|(session_id, reasons)| SessionListChange {
                        session_id,
                        reasons: reasons.into_iter().collect(),
                    })
                    .collect();
                tell(&state, &scope, sessions).await;
            }
            let bots = std::mem::take(
                &mut *state
                    .bot_changes
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner()),
            );
            let ids: Vec<String> = bots
                .values()
                .flatten()
                .map(|(bot_id, _)| bot_id.clone())
                .collect::<BTreeSet<_>>()
                .into_iter()
                .collect();
            let names: Vec<&str> = ids.iter().map(String::as_str).collect();
            let homes = match state.store.bot_home_chats(&names).await {
                Ok(homes) => homes,
                Err(err) => {
                    tracing::warn!(
                        error = %err,
                        "the bots' home chats could not be read to tell of their change"
                    );
                    continue;
                }
            };
            for (scope, changed) in bots {
                let changes: Vec<BotChange> = changed
                    .into_iter()
                    .filter_map(|(bot_id, item_ids)| {
                        let session_id = homes.get(&bot_id)?;
                        Some(BotChange {
                            bot_id,
                            session_id: session_id.clone(),
                            item_ids: item_ids.into_iter().filter(|id| !id.is_empty()).collect(),
                        })
                    })
                    .collect();
                tell_bots(&state, &scope, changes).await;
            }
        }
    });
}

/// Broadcast `hub.machines.changed` to namespace + admin watchers when a
/// Runner comes online, disconnects, or updates capabilities (`WB-P10`).
pub async fn notify_machine_changed(
    state: &AppState,
    namespace: &str,
    machine_id: &str,
    online_state: &str,
    reason: &str,
) {
    let params = json!({
        "machines": [{
            "machineId": machine_id,
            "namespace": namespace,
            "onlineState": online_state,
            "reason": reason,
        }]
    });
    let Ok(frame) = serde_json::to_string(&notification("hub.machines.changed", params)) else {
        return;
    };
    let scopes: [ListScope; 2] = [Some(namespace.to_string()), None];
    let watchers: Vec<ListWatcher> = {
        let guard = state.list_watchers.read().await;
        scopes
            .iter()
            .filter_map(|scope| guard.get(scope))
            .flat_map(|map| map.values().cloned())
            .collect()
    };
    for watcher in watchers {
        let _ = watcher.conn_tx.try_send(frame.clone());
    }
}

/// `hub.bots.changed` to a scope's watchers.
async fn tell_bots(state: &AppState, scope: &ListScope, changes: Vec<BotChange>) {
    if changes.is_empty() {
        return;
    }
    let params =
        serde_json::to_value(HubBotsChanged { changes }).unwrap_or_else(|_| json!({"changes": []}));
    let Ok(frame) = serde_json::to_string(&notification(methods::HUB_BOTS_CHANGED, params)) else {
        return;
    };
    let watchers: Vec<(u64, ListWatcher)> = {
        let guard = state.list_watchers.read().await;
        guard
            .get(scope)
            .map(|map| map.iter().map(|(id, w)| (*id, w.clone())).collect())
            .unwrap_or_default()
    };
    for watcher in watchers.into_iter().map(|(_, watcher)| watcher) {
        let _ = watcher.conn_tx.try_send(frame.clone());
    }
}

async fn tell(state: &AppState, scope: &ListScope, sessions: Vec<SessionListChange>) {
    let params = serde_json::to_value(HubSessionsChanged { sessions })
        .unwrap_or_else(|_| json!({"sessions": []}));
    let Ok(frame) = serde_json::to_string(&notification(methods::HUB_SESSIONS_CHANGED, params))
    else {
        return;
    };
    let watchers: Vec<(u64, ListWatcher)> = {
        let guard = state.list_watchers.read().await;
        guard
            .get(scope)
            .map(|map| map.iter().map(|(id, w)| (*id, w.clone())).collect())
            .unwrap_or_default()
    };
    for watcher in watchers.into_iter().map(|(_, watcher)| watcher) {
        // A queue too full for a notice is a connection too far behind to be
        // helped by one: the client's own reading of the list brings it right.
        let _ = watcher.conn_tx.try_send(frame.clone());
    }
}

/// A connection's subscription to a scope.
pub async fn add_watcher(state: &AppState, scope: &ListScope, sub_id: u64, watcher: ListWatcher) {
    state
        .list_watchers
        .write()
        .await
        .entry(scope.clone())
        .or_default()
        .insert(sub_id, watcher);
    ensure_teller(state);
}

/// The end of a connection's subscription to a scope (it asked, or went away).
pub async fn remove_watcher(state: &AppState, scope: &ListScope, sub_id: u64) {
    let mut guard = state.list_watchers.write().await;
    if let Some(map) = guard.get_mut(scope) {
        map.remove(&sub_id);
        if map.is_empty() {
            guard.remove(scope);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_stream_delta_is_no_change_to_a_list() {
        assert_eq!(reason_of_event("thinking.delta"), None);
        assert_eq!(reason_of_event("message.delta"), None);
        assert_eq!(reason_of_event("tool.completed"), None);
        assert_eq!(reason_of_event("turn.started"), Some("turn"));
        assert_eq!(reason_of_event("turn.ended"), Some("turn"));
        assert_eq!(reason_of_event("message.settled"), Some("answer"));
        assert_eq!(reason_of_event("session.title.changed"), Some("session"));
        assert_eq!(reason_of_event("prompt.queued"), Some("prompt"));
    }

    #[test]
    fn a_scope_key_names_its_scope_again() {
        for scope in [
            Some("default".to_string()),
            Some("team a".to_string()),
            None,
        ] {
            assert_eq!(scope_of_key(&scope_key(&scope)), Some(scope));
        }
        assert_eq!(scope_of_key("sess-1"), None);
    }
}
