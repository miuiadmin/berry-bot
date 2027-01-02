//! Turn admission vocabulary (Berry 2.2 `W1-01` / `W1-03`).
//!
//! One durable [`TurnJob`] is the single authority for one prompt's attempt
//! to become a turn: it is minted at enqueue (`job_id`), gets its `turn_id`
//! on the first offer and carries `attempt`, a per-lease `lease_id` and a
//! monotonic `revision`. The state is a tagged enum so illegal combinations
//! (a start time while queued, a lease while ended, two timestamps from two
//! attempts) are unrepresentable on the wire.
//!
//! The pure transition function lives in `berry-domain::admission`; this
//! module is only the wire vocabulary and data model.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

/// Why a quota/priority class a prompt belongs to. Human prompts are
/// interactive; scheduled tasks and background work are background.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, Default)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum TurnJobClass {
    #[default]
    Interactive,
    Background,
    #[serde(other)]
    #[schemars(skip)]
    Unknown,
}

/// What a queued job is waiting for. Stated by the scheduler, never inferred
/// from how long it has waited.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, Default)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum BlockedBy {
    /// The session's own active turn holds its single-flight.
    #[default]
    SessionTurn,
    /// Every turn slot on the machine is in use (or reserved).
    #[serde(alias = "machine_slots")]
    MachineCapacity,
    /// The session's runner is offline.
    #[serde(alias = "runner_offline")]
    RunnerOffline,
    /// The runner is starting up / replaying its spool.
    RunnerStarting,
    /// The machine is draining for an upgrade.
    RunnerDraining,
    /// The running turn is waiting for a person (permission/question).
    AwaitingUser,
    /// Nothing moves until a person reopens the archived session.
    SessionArchived,
    /// Waiting for its priority class or the machine's capacity budget.
    PriorityWait,
    /// The host is under pressure; the effective capacity is reduced.
    MachinePressure,
    /// Admission is paused by the hub (ready probe / maintenance).
    QueuePaused,
    #[serde(other)]
    #[schemars(skip)]
    Unknown,
}

/// Terminal outcome of a job.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, Default)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum TurnJobOutcome {
    #[default]
    Completed,
    Failed,
    Cancelled,
    Interrupted,
    Rejected,
    #[serde(other)]
    #[schemars(skip)]
    Unknown,
}

/// The job's phase and the fields that are only meaningful in that phase.
///
/// Tagged by `phase`, so `started_at_ms` exists only in `running` or in an
/// `ended` job that actually ran; a `leased`/`accepted` job has a lease id
/// and lease timestamps, never a start time.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "phase", rename_all = "snake_case")]
#[non_exhaustive]
pub enum TurnJobState {
    /// Durable in the hub's queue; no runner frame exists for it.
    Queued { blocked_by: BlockedBy },
    /// A machine slot + session single-flight lease was reserved and the
    /// prompt was offered to the runner under `lease_id`.
    Leased {
        lease_id: String,
        conn_id: Option<u64>,
        leased_at_ms: i64,
        lease_expires_at_ms: i64,
    },
    /// The runner acknowledged the offer (`accepted` receipt); it is preparing
    /// the turn (attachments/process) and has not started it yet.
    Accepted {
        lease_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        conn_id: Option<u64>,
        accepted_at_ms: i64,
        lease_expires_at_ms: i64,
    },
    /// The runner emitted `turn.started` for this attempt.
    Running {
        lease_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        conn_id: Option<u64>,
        started_at_ms: i64,
        last_progress_at_ms: Option<i64>,
        lease_expires_at_ms: i64,
    },
    /// A person (or a hub deadline) asked for cancellation; the runner has
    /// not confirmed the turn ended yet.
    Cancelling {
        lease_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        conn_id: Option<u64>,
        requested_at_ms: i64,
        started_at_ms: Option<i64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        lease_expires_at_ms: Option<i64>,
    },
    /// Absorbing terminal state. First legal terminal wins.
    Ended {
        outcome: TurnJobOutcome,
        ended_at_ms: i64,
        /// Present iff the job actually started (Running before ending).
        started_at_ms: Option<i64>,
        error_code: Option<String>,
    },
}

impl TurnJobState {
    pub fn is_terminal(&self) -> bool {
        matches!(self, Self::Ended { .. })
    }

    pub fn is_queued(&self) -> bool {
        matches!(self, Self::Queued { .. })
    }

    pub fn lease_id(&self) -> Option<&str> {
        match self {
            Self::Leased { lease_id, .. }
            | Self::Accepted { lease_id, .. }
            | Self::Running { lease_id, .. } => Some(lease_id.as_str()),
            Self::Cancelling { lease_id, .. } => lease_id.as_deref(),
            Self::Queued { .. } | Self::Ended { .. } => None,
        }
    }

    pub fn starts_at_ms(&self) -> Option<i64> {
        match self {
            Self::Running { started_at_ms, .. } => Some(*started_at_ms),
            Self::Cancelling { started_at_ms, .. } | Self::Ended { started_at_ms, .. } => {
                *started_at_ms
            }
            Self::Queued { .. } | Self::Leased { .. } | Self::Accepted { .. } => None,
        }
    }

    /// The runner connection that holds this lease, when the lease carries
    /// one (the offer / renewal path records it).
    pub fn lease_conn_id(&self) -> Option<u64> {
        match self {
            Self::Leased { conn_id, .. }
            | Self::Accepted { conn_id, .. }
            | Self::Running { conn_id, .. }
            | Self::Cancelling { conn_id, .. } => *conn_id,
            Self::Queued { .. } | Self::Ended { .. } => None,
        }
    }

    /// Hub-clock ms when this lease must be renewed (or the job reaped), when
    /// the state carries a lease deadline.
    pub fn lease_expires_at_ms(&self) -> Option<i64> {
        match self {
            Self::Leased {
                lease_expires_at_ms,
                ..
            }
            | Self::Accepted {
                lease_expires_at_ms,
                ..
            }
            | Self::Running {
                lease_expires_at_ms,
                ..
            } => Some(*lease_expires_at_ms),
            Self::Cancelling {
                lease_expires_at_ms,
                ..
            } => *lease_expires_at_ms,
            Self::Queued { .. } | Self::Ended { .. } => None,
        }
    }
}

/// One durable prompt attempt. The row of record for admission.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TurnJob {
    /// Minted at enqueue; stable for the job's whole life including re-leases.
    pub job_id: String,
    pub session_id: String,
    /// The user message this job projects, when it has one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_message_id: Option<String>,
    /// The hub command that offered this job to the runner (`hub.command.prompt`
    /// commandId), once offered. Lets runner receipts fence the exact job.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command_id: Option<String>,
    #[serde(default)]
    pub class: TurnJobClass,
    /// Minted on the first offer; never changes across re-leases.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
    /// Advanced only when a new lease is issued after the previous lease was
    /// proven not held; re-offers of the same attempt keep it.
    #[serde(default)]
    pub attempt: u32,
    /// Monotonic; every accepted transition +1. Fenced commands compare it.
    #[serde(default)]
    pub revision: u64,
    /// Hub-clock ms when the prompt first entered the durable queue.
    pub queued_at_ms: i64,
    /// Hub-clock ms of the first lease, immutable once set.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first_leased_at_ms: Option<i64>,
    pub state: TurnJobState,
}

impl TurnJob {
    /// Start a fresh queued job. `revision = 0`, `attempt = 0`, no `turn_id`.
    pub fn queued(
        job_id: impl Into<String>,
        session_id: impl Into<String>,
        prompt_message_id: Option<String>,
        class: TurnJobClass,
        queued_at_ms: i64,
        blocked_by: BlockedBy,
    ) -> Self {
        Self {
            job_id: job_id.into(),
            session_id: session_id.into(),
            prompt_message_id,
            command_id: None,
            class,
            turn_id: None,
            attempt: 0,
            revision: 0,
            queued_at_ms,
            first_leased_at_ms: None,
            state: TurnJobState::Queued { blocked_by },
        }
    }

    /// Attach the hub command id that offered this job (builder style).
    pub fn with_command_id(mut self, command_id: impl Into<String>) -> Self {
        self.command_id = Some(command_id.into());
        self
    }

    pub fn started_at_ms(&self) -> Option<i64> {
        self.state.starts_at_ms()
    }

    pub fn is_terminal(&self) -> bool {
        self.state.is_terminal()
    }
}

/// The action a caller asks the reducer to apply.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "action", rename_all = "snake_case")]
#[non_exhaustive]
pub enum TurnJobAction {
    /// Reserve a slot and send `hub.command.prompt` under a fresh lease.
    /// Ignored if the job already has a different `turn_id`.
    Offer {
        lease_id: String,
        turn_id: String,
        lease_ttl_ms: u64,
        /// Runner connection that receives the offered prompt.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        conn_id: Option<u64>,
    },
    /// Renew an in-flight lease (hub sweep / reconnect adoption) and optionally
    /// move it to the runner connection now serving the machine. Never bumps
    /// `revision` (like progress: periodic, coalesced).
    Renew {
        lease_ttl_ms: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        conn_id: Option<u64>,
    },
    /// The runner's `accepted` receipt (or a receipt lost but start observed).
    Accept,
    /// A matching `turn.started` (from `leased` or `accepted`).
    Start,
    /// Visible progress while running (does not change revision; persisted
    /// separately/coalesced, encoded here for reducer completeness).
    Progress,
    /// The job is proven not held by the runner (reject/disconnect/cancel of
    /// an unaccepted offer): back to the queue as the same attempt.
    Requeue { blocked_by: BlockedBy },
    /// A person (or hub deadline) asks to stop. A queued job ends at once;
    /// a leased/accepted/running job enters `cancelling`.
    Cancel { reason: Option<String> },
    /// The runner reported the turn ended, or the hub forced a terminal state.
    End {
        outcome: TurnJobOutcome,
        #[serde(default)]
        error_code: Option<String>,
    },
}

/// A command fenced by all four identities. `lease_id` is required for
/// actions on an in-flight job (`accept`/`start`/`progress`/`requeue`/`end`)
/// and ignored for `offer`/`cancel` from queued.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TurnJobCommand {
    pub job_id: String,
    pub expected_revision: u64,
    pub expected_attempt: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lease_id: Option<String>,
    pub action: TurnJobAction,
}

/// Side effects a reducer emits after committing the new job state.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "effect", rename_all = "snake_case")]
#[non_exhaustive]
pub enum TurnJobEffect {
    SendPrompt {
        job_id: String,
        turn_id: String,
        attempt: u32,
        lease_id: String,
    },
    SendCancel {
        job_id: String,
        turn_id: Option<String>,
        lease_id: Option<String>,
        reason: Option<String>,
    },
    WakeScheduler,
}

/// Why a command was rejected (job left unchanged, effects empty).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum TurnJobRejection {
    WrongJob,
    StaleRevision,
    StaleAttempt,
    StaleLease,
    MissingLease,
    InvalidTransition,
    Terminal,
    InvalidIdentity,
    #[serde(other)]
    #[schemars(skip)]
    Unknown,
}

/// Result of a pure reducer call: the (possibly unchanged) job, the effects
/// to execute after commit, and a rejection when the command was fenced out.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TurnJobDecision {
    pub job: TurnJob,
    pub effects: Vec<TurnJobEffect>,
    pub accepted: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rejection: Option<TurnJobRejection>,
}

impl TurnJobDecision {
    pub fn accepted(job: TurnJob, effects: Vec<TurnJobEffect>) -> Self {
        Self {
            job,
            effects,
            accepted: true,
            rejection: None,
        }
    }

    pub fn rejected(job: TurnJob, rejection: TurnJobRejection) -> Self {
        Self {
            job,
            effects: Vec::new(),
            accepted: false,
            rejection: Some(rejection),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn queued_job_has_no_start_or_lease_and_roundtrips() {
        let job = TurnJob::queued(
            "job_1",
            "sess_1",
            Some("msg_1".into()),
            TurnJobClass::Interactive,
            1_000,
            BlockedBy::MachineCapacity,
        );
        assert_eq!(job.revision, 0);
        assert_eq!(job.attempt, 0);
        assert_eq!(job.turn_id, None);
        assert_eq!(job.started_at_ms(), None);
        assert_eq!(job.state.lease_id(), None);
        assert!(!job.is_terminal());
        let json = serde_json::to_value(&job).unwrap();
        assert_eq!(json["state"]["phase"], "queued");
        assert_eq!(json["state"]["blocked_by"], "machine_capacity");
        assert_eq!(json.get("turnId"), None);
        let back: TurnJob = serde_json::from_value(json).unwrap();
        assert_eq!(back, job);
    }

    #[test]
    fn started_at_exists_only_in_running_or_ended_after_start() {
        let states = [
            (
                TurnJobState::Queued {
                    blocked_by: BlockedBy::SessionTurn,
                },
                None,
            ),
            (
                TurnJobState::Leased {
                    lease_id: "l1".into(),
                    conn_id: Some(9),
                    leased_at_ms: 1,
                    lease_expires_at_ms: 2,
                },
                None,
            ),
            (
                TurnJobState::Accepted {
                    lease_id: "l1".into(),
                    conn_id: Some(9),
                    accepted_at_ms: 1,
                    lease_expires_at_ms: 2,
                },
                None,
            ),
            (
                TurnJobState::Running {
                    lease_id: "l1".into(),
                    conn_id: Some(9),
                    started_at_ms: 5,
                    last_progress_at_ms: None,
                    lease_expires_at_ms: 2,
                },
                Some(5),
            ),
            (
                TurnJobState::Cancelling {
                    lease_id: Some("l1".into()),
                    conn_id: Some(9),
                    requested_at_ms: 6,
                    started_at_ms: Some(5),
                    lease_expires_at_ms: Some(2),
                },
                Some(5),
            ),
            (
                TurnJobState::Ended {
                    outcome: TurnJobOutcome::Completed,
                    ended_at_ms: 7,
                    started_at_ms: Some(5),
                    error_code: None,
                },
                Some(5),
            ),
            (
                TurnJobState::Ended {
                    outcome: TurnJobOutcome::Cancelled,
                    ended_at_ms: 7,
                    started_at_ms: None,
                    error_code: None,
                },
                None,
            ),
        ];
        for (state, starts) in states {
            assert_eq!(state.starts_at_ms(), starts, "{state:?}");
        }
    }
}
