//! Explicit Connection Handshake State Machine for Runner reconnects,
//! offline spool replay, and resume-upgrade handoff (Berry 2.0 Constitution G3).
//!
//! Replaces the scattered `hello` / `spool_drained` / `resume_upgrade`
//! callbacks that previously required 4 sequential patches (`2a10f91c` →
//! `e55e568d` → `580898e6` → `01e3b754`).

use serde::{Deserialize, Serialize};

/// A prompt cut by a `resume` runner upgrade that must be re-dispatched once
/// the replacement build greets the hub.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResumePromptRef {
    pub session_id: String,
    pub client_message_id: String,
}

/// Finite state of a runner WebSocket connection's startup handshake.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum HandshakeState {
    Connecting,
    HelloAcked {
        conn_id: u64,
        expects_spool_drain: bool,
    },
    DrainingSpool {
        conn_id: u64,
    },
    Ready {
        conn_id: u64,
    },
    Closed,
}

/// Inputs driving [`transition_handshake`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HandshakeEvent {
    HelloReceived {
        conn_id: u64,
        supports_spool_drained: bool,
        resume_cut_prompts: Vec<ResumePromptRef>,
    },
    SpoolDrained {
        conn_id: u64,
    },
    PromptSubmitted {
        session_id: String,
    },
    Disconnected {
        conn_id: u64,
    },
}

/// Side-effect intents emitted by [`transition_handshake`] for the Hub
/// boundary to execute.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HandshakeAction {
    /// Immediately re-dispatch a prompt cut by an explicit `resume` upgrade
    /// (never held behind `spool_drained` and never discarded as "already taken").
    DispatchResumePrompt(ResumePromptRef),
    /// Settle turns from the previous connection that the runner neither
    /// reported live in `hello` nor replayed before `spool_drained`.
    SettleOrphanedTurns { conn_id: u64 },
    /// Release queued prompts across sessions owned by this machine.
    DrainMachineQueues { conn_id: u64 },
    /// Queue a newly submitted prompt until the connection reaches `Ready`.
    EnqueuePrompt { session_id: String },
    /// Dispatch a newly submitted prompt directly on the `Ready` connection.
    DispatchPrompt { session_id: String, conn_id: u64 },
}

/// Pure transition function for the runner connection handshake.
pub fn transition_handshake(
    state: HandshakeState,
    event: HandshakeEvent,
) -> (HandshakeState, Vec<HandshakeAction>) {
    match (state, event) {
        (
            HandshakeState::Connecting,
            HandshakeEvent::HelloReceived {
                conn_id,
                supports_spool_drained,
                resume_cut_prompts,
            },
        ) => {
            let mut actions: Vec<HandshakeAction> = resume_cut_prompts
                .into_iter()
                .map(HandshakeAction::DispatchResumePrompt)
                .collect();
            if supports_spool_drained {
                (HandshakeState::DrainingSpool { conn_id }, actions)
            } else {
                // Legacy runners do not emit `runner.spool_drained`: move
                // straight to Ready and drain waiting queues.
                actions.push(HandshakeAction::DrainMachineQueues { conn_id });
                (HandshakeState::Ready { conn_id }, actions)
            }
        }
        (
            HandshakeState::DrainingSpool { conn_id } | HandshakeState::HelloAcked { conn_id, .. },
            HandshakeEvent::SpoolDrained { conn_id: ev_conn },
        ) if conn_id == ev_conn => (
            HandshakeState::Ready { conn_id },
            vec![
                HandshakeAction::SettleOrphanedTurns { conn_id },
                HandshakeAction::DrainMachineQueues { conn_id },
            ],
        ),
        (
            state @ (HandshakeState::Connecting
            | HandshakeState::HelloAcked { .. }
            | HandshakeState::DrainingSpool { .. }
            | HandshakeState::Closed),
            HandshakeEvent::PromptSubmitted { session_id },
        ) => (state, vec![HandshakeAction::EnqueuePrompt { session_id }]),
        (HandshakeState::Ready { conn_id }, HandshakeEvent::PromptSubmitted { session_id }) => (
            HandshakeState::Ready { conn_id },
            vec![HandshakeAction::DispatchPrompt {
                session_id,
                conn_id,
            }],
        ),
        (
            HandshakeState::HelloAcked { conn_id, .. }
            | HandshakeState::DrainingSpool { conn_id }
            | HandshakeState::Ready { conn_id },
            HandshakeEvent::Disconnected { conn_id: ev_conn },
        ) if conn_id == ev_conn => (HandshakeState::Closed, Vec::new()),
        (other, _) => (other, Vec::new()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resume_cut_prompts_dispatch_on_hello_while_new_prompts_wait_for_spool_drain() {
        let resume = ResumePromptRef {
            session_id: "s-cut".into(),
            client_message_id: "cm-cut".into(),
        };
        let (st, actions) = transition_handshake(
            HandshakeState::Connecting,
            HandshakeEvent::HelloReceived {
                conn_id: 7,
                supports_spool_drained: true,
                resume_cut_prompts: vec![resume.clone()],
            },
        );
        assert_eq!(st, HandshakeState::DrainingSpool { conn_id: 7 });
        assert_eq!(actions, vec![HandshakeAction::DispatchResumePrompt(resume)]);

        // A normal prompt during spool replay is enqueued, never dispatched early.
        let (st, actions) = transition_handshake(
            st,
            HandshakeEvent::PromptSubmitted {
                session_id: "s-new".into(),
            },
        );
        assert_eq!(st, HandshakeState::DrainingSpool { conn_id: 7 });
        assert_eq!(
            actions,
            vec![HandshakeAction::EnqueuePrompt {
                session_id: "s-new".into()
            }]
        );

        // Once spool_drained arrives, orphans settle and queues drain in one step.
        let (st, actions) = transition_handshake(st, HandshakeEvent::SpoolDrained { conn_id: 7 });
        assert_eq!(st, HandshakeState::Ready { conn_id: 7 });
        assert_eq!(
            actions,
            vec![
                HandshakeAction::SettleOrphanedTurns { conn_id: 7 },
                HandshakeAction::DrainMachineQueues { conn_id: 7 },
            ]
        );

        // Subsequent prompts dispatch directly.
        let (st, actions) = transition_handshake(
            st,
            HandshakeEvent::PromptSubmitted {
                session_id: "s-live".into(),
            },
        );
        assert_eq!(st, HandshakeState::Ready { conn_id: 7 });
        assert_eq!(
            actions,
            vec![HandshakeAction::DispatchPrompt {
                session_id: "s-live".into(),
                conn_id: 7
            }]
        );
    }

    #[test]
    fn stale_disconnect_from_old_conn_id_is_ignored() {
        let (st, _) = transition_handshake(
            HandshakeState::Ready { conn_id: 9 },
            HandshakeEvent::Disconnected { conn_id: 8 },
        );
        assert_eq!(st, HandshakeState::Ready { conn_id: 9 });
    }
}
