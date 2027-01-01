//! Startup hydration of `active_turns` from the durable session rows
//! (split out of `state.rs` to keep the A3 production line budget).

use crate::state::{ActiveTurn, AppState};

impl AppState {
    /// Put the sessions that hold a live turn back into the in-memory cache.
    /// The row is the authority (migration 0022): a hub that starts again
    /// knows what each session is running before any runner hello arrives,
    /// so a prompt posted meanwhile queues behind the turn instead of being
    /// handed to a runner that would supersede it. Call once before serving.
    pub async fn hydrate_active_turns(&self) {
        match self.store.list_sessions_with_active_turn().await {
            Ok(rows) => {
                let mut guard = self.active_turns.write().await;
                for row in rows {
                    let started = row.active_turn_started_at.is_some();
                    let started_at_ms = row.active_turn_started_at.unwrap_or(0);
                    guard.entry(row.session_id).or_insert(ActiveTurn {
                        turn_id: Some(row.active_turn_id),
                        // A placeholder has no truthful start time; never
                        // fabricate one from `sessions.updated_at`, which any
                        // event moves. The real start arrives with
                        // `turn.started` (or the runner's hello).
                        started_at_ms,
                        // Restored placeholder: its wait starts now, never at 0.
                        waiting_since_ms: if started {
                            started_at_ms
                        } else {
                            crate::state::now_ms()
                        },
                        machine_id: row.machine_id.filter(|m| !m.trim().is_empty()),
                        command_id: row.dispatched_command_id,
                        prompt_message_id: row.active_prompt_message_id,
                        started,
                        conn_id: None,
                    });
                }
            }
            Err(err) => {
                tracing::warn!(error = %err, "failed to hydrate active turns from the sessions rows");
            }
        }
    }
}
