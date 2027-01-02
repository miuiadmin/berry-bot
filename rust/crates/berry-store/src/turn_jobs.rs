//! Durable turn-admission ledger (`2.2-W1-03`).
//!
//! Each row is a [`TurnJob`]: the single record of one prompt attempt from
//! queue to terminal. Transitions are computed by the pure reducer in
//! `berry-domain::admission` and committed here under `SELECT ... FOR UPDATE`
//! plus the `(job_id, revision, attempt, phase, lease_id)` fence. The
//! generated `active_session_id` unique key enforces per-session single-flight
//! in the database itself.

use berry_domain::apply_turn_job;
use berry_protocol::{
    BlockedBy, TurnJob, TurnJobClass, TurnJobCommand, TurnJobDecision, TurnJobOutcome, TurnJobState,
};
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;
use sqlx::Row;
use sqlx::mysql::MySqlRow;

use crate::{Result, Store, StoreError};

const TURN_JOB_COLUMNS: &str = "job_id, session_id, prompt_message_id, command_id, job_class, turn_id, \
    attempt, revision, phase, blocked_by, lease_id, conn_id, leased_at_ms, lease_expires_at_ms, \
    accepted_at_ms, started_at_ms, last_progress_at_ms, cancel_requested_at_ms, ended_at_ms, \
    outcome, error_code, queued_at_ms, first_leased_at_ms, created_at_ms, updated_at_ms";

const TURN_JOB_UPDATE: &str = "UPDATE turn_jobs SET turn_id = ?, attempt = ?, revision = ?, \
    phase = ?, blocked_by = ?, lease_id = ?, conn_id = ?, leased_at_ms = ?, \
    lease_expires_at_ms = ?, accepted_at_ms = ?, started_at_ms = ?, \
    last_progress_at_ms = ?, cancel_requested_at_ms = ?, ended_at_ms = ?, outcome = ?, \
    error_code = ?, first_leased_at_ms = ?, command_id = ?, updated_at_ms = ? \
    WHERE job_id = ? AND revision = ? AND attempt = ? AND phase = ? AND (lease_id <=> ?)";

fn enum_token<T: Serialize>(value: &T, field: &str) -> Result<String> {
    match serde_json::to_value(value)? {
        Value::String(token) => Ok(token),
        _ => Err(StoreError::InvalidTurnJob(format!(
            "{field} did not serialize to a token"
        ))),
    }
}

fn parse_token<T: DeserializeOwned>(token: &str, field: &str) -> Result<T> {
    serde_json::from_value(Value::String(token.to_string()))
        .map_err(|err| StoreError::InvalidTurnJob(format!("{field}={token}: {err}")))
}

fn phase_token(state: &TurnJobState) -> &'static str {
    match state {
        TurnJobState::Queued { .. } => "queued",
        TurnJobState::Leased { .. } => "leased",
        TurnJobState::Accepted { .. } => "accepted",
        TurnJobState::Running { .. } => "running",
        TurnJobState::Cancelling { .. } => "cancelling",
        TurnJobState::Ended { .. } => "ended",
        _ => "unknown",
    }
}

fn optional_i64(value: Option<u64>, field: &str) -> Result<Option<i64>> {
    value
        .map(|n| {
            i64::try_from(n)
                .map_err(|_| StoreError::InvalidTurnJob(format!("{field} overflows i64")))
        })
        .transpose()
}

struct JobColumns {
    prompt_message_id: Option<String>,
    command_id: Option<String>,
    job_class: String,
    turn_id: Option<String>,
    attempt: i64,
    revision: i64,
    phase: &'static str,
    blocked_by: Option<String>,
    lease_id: Option<String>,
    conn_id: Option<i64>,
    leased_at_ms: Option<i64>,
    lease_expires_at_ms: Option<i64>,
    accepted_at_ms: Option<i64>,
    started_at_ms: Option<i64>,
    last_progress_at_ms: Option<i64>,
    cancel_requested_at_ms: Option<i64>,
    ended_at_ms: Option<i64>,
    outcome: Option<String>,
    error_code: Option<String>,
    first_leased_at_ms: Option<i64>,
}

fn job_columns(job: &TurnJob) -> Result<JobColumns> {
    let mut columns = JobColumns {
        prompt_message_id: job.prompt_message_id.clone(),
        command_id: job.command_id.clone(),
        job_class: enum_token(&job.class, "job_class")?,
        turn_id: job.turn_id.clone(),
        attempt: i64::from(job.attempt),
        revision: i64::try_from(job.revision)
            .map_err(|_| StoreError::InvalidTurnJob("revision overflows i64".into()))?,
        phase: phase_token(&job.state),
        blocked_by: None,
        lease_id: None,
        conn_id: None,
        leased_at_ms: None,
        lease_expires_at_ms: None,
        accepted_at_ms: None,
        started_at_ms: None,
        last_progress_at_ms: None,
        cancel_requested_at_ms: None,
        ended_at_ms: None,
        outcome: None,
        error_code: None,
        first_leased_at_ms: job.first_leased_at_ms,
    };
    match &job.state {
        TurnJobState::Queued { blocked_by } => {
            columns.blocked_by = Some(enum_token(blocked_by, "blocked_by")?);
        }
        TurnJobState::Leased {
            lease_id,
            conn_id,
            leased_at_ms,
            lease_expires_at_ms,
        } => {
            columns.lease_id = Some(lease_id.clone());
            columns.conn_id = optional_i64(*conn_id, "conn_id")?;
            columns.leased_at_ms = Some(*leased_at_ms);
            columns.lease_expires_at_ms = Some(*lease_expires_at_ms);
        }
        TurnJobState::Accepted {
            lease_id,
            conn_id,
            accepted_at_ms,
            lease_expires_at_ms,
        } => {
            columns.lease_id = Some(lease_id.clone());
            columns.conn_id = optional_i64(*conn_id, "conn_id")?;
            columns.accepted_at_ms = Some(*accepted_at_ms);
            columns.lease_expires_at_ms = Some(*lease_expires_at_ms);
        }
        TurnJobState::Running {
            lease_id,
            conn_id,
            started_at_ms,
            last_progress_at_ms,
            lease_expires_at_ms,
        } => {
            columns.lease_id = Some(lease_id.clone());
            columns.conn_id = optional_i64(*conn_id, "conn_id")?;
            columns.started_at_ms = Some(*started_at_ms);
            columns.last_progress_at_ms = *last_progress_at_ms;
            columns.lease_expires_at_ms = Some(*lease_expires_at_ms);
        }
        TurnJobState::Cancelling {
            lease_id,
            conn_id,
            requested_at_ms,
            started_at_ms,
            lease_expires_at_ms,
        } => {
            columns.lease_id = lease_id.clone();
            columns.conn_id = optional_i64(*conn_id, "conn_id")?;
            columns.cancel_requested_at_ms = Some(*requested_at_ms);
            columns.started_at_ms = *started_at_ms;
            columns.lease_expires_at_ms = *lease_expires_at_ms;
        }
        TurnJobState::Ended {
            outcome,
            ended_at_ms,
            started_at_ms,
            error_code,
        } => {
            columns.outcome = Some(enum_token(outcome, "outcome")?);
            columns.ended_at_ms = Some(*ended_at_ms);
            columns.started_at_ms = *started_at_ms;
            columns.error_code = error_code.clone();
        }
        _ => {
            return Err(StoreError::InvalidTurnJob(
                "unknown turn job state cannot be persisted".into(),
            ));
        }
    }
    Ok(columns)
}

fn required<T>(value: Option<T>, field: &str) -> Result<T> {
    value.ok_or_else(|| StoreError::InvalidTurnJob(format!("missing {field} for phase")))
}

fn row_to_job(row: &MySqlRow) -> Result<TurnJob> {
    let job_id: String = row.try_get("job_id")?;
    let session_id: String = row.try_get("session_id")?;
    let prompt_message_id: Option<String> = row.try_get("prompt_message_id")?;
    let command_id: Option<String> = row.try_get("command_id")?;
    let job_class: String = row.try_get("job_class")?;
    let class: TurnJobClass = parse_token(&job_class, "job_class")?;
    let turn_id: Option<String> = row.try_get("turn_id")?;
    let attempt_raw: i64 = row.try_get("attempt")?;
    let attempt = u32::try_from(attempt_raw)
        .map_err(|_| StoreError::InvalidTurnJob(format!("attempt out of range: {attempt_raw}")))?;
    let revision_raw: i64 = row.try_get("revision")?;
    let revision = u64::try_from(revision_raw).map_err(|_| {
        StoreError::InvalidTurnJob(format!("revision out of range: {revision_raw}"))
    })?;
    let phase: String = row.try_get("phase")?;
    let blocked_by: Option<String> = row.try_get("blocked_by")?;
    let lease_id: Option<String> = row.try_get("lease_id")?;
    let conn_raw: Option<i64> = row.try_get("conn_id")?;
    let conn_id = conn_raw
        .map(|n| {
            u64::try_from(n)
                .map_err(|_| StoreError::InvalidTurnJob(format!("conn_id out of range: {n}")))
        })
        .transpose()?;
    let leased_at_ms: Option<i64> = row.try_get("leased_at_ms")?;
    let lease_expires_at_ms: Option<i64> = row.try_get("lease_expires_at_ms")?;
    let accepted_at_ms: Option<i64> = row.try_get("accepted_at_ms")?;
    let started_at_ms: Option<i64> = row.try_get("started_at_ms")?;
    let last_progress_at_ms: Option<i64> = row.try_get("last_progress_at_ms")?;
    let cancel_requested_at_ms: Option<i64> = row.try_get("cancel_requested_at_ms")?;
    let ended_at_ms: Option<i64> = row.try_get("ended_at_ms")?;
    let outcome: Option<String> = row.try_get("outcome")?;
    let error_code: Option<String> = row.try_get("error_code")?;
    let queued_at_ms: i64 = row.try_get("queued_at_ms")?;
    let first_leased_at_ms: Option<i64> = row.try_get("first_leased_at_ms")?;

    let state = match phase.as_str() {
        "queued" => TurnJobState::Queued {
            blocked_by: parse_token(&required(blocked_by, "blocked_by")?, "blocked_by")?,
        },
        "leased" => TurnJobState::Leased {
            lease_id: required(lease_id, "lease_id")?,
            conn_id,
            leased_at_ms: required(leased_at_ms, "leased_at_ms")?,
            lease_expires_at_ms: required(lease_expires_at_ms, "lease_expires_at_ms")?,
        },
        "accepted" => TurnJobState::Accepted {
            lease_id: required(lease_id, "lease_id")?,
            conn_id,
            accepted_at_ms: required(accepted_at_ms, "accepted_at_ms")?,
            lease_expires_at_ms: required(lease_expires_at_ms, "lease_expires_at_ms")?,
        },
        "running" => TurnJobState::Running {
            lease_id: required(lease_id, "lease_id")?,
            conn_id,
            started_at_ms: required(started_at_ms, "started_at_ms")?,
            last_progress_at_ms,
            lease_expires_at_ms: required(lease_expires_at_ms, "lease_expires_at_ms")?,
        },
        "cancelling" => TurnJobState::Cancelling {
            lease_id,
            conn_id,
            requested_at_ms: required(cancel_requested_at_ms, "cancel_requested_at_ms")?,
            started_at_ms,
            lease_expires_at_ms,
        },
        "ended" => TurnJobState::Ended {
            outcome: parse_token(&required(outcome, "outcome")?, "outcome")?,
            ended_at_ms: required(ended_at_ms, "ended_at_ms")?,
            started_at_ms,
            error_code,
        },
        other => {
            return Err(StoreError::InvalidTurnJob(format!(
                "unknown phase: {other}"
            )));
        }
    };
    Ok(TurnJob {
        job_id,
        session_id,
        prompt_message_id,
        command_id,
        class,
        turn_id,
        attempt,
        revision,
        queued_at_ms,
        first_leased_at_ms,
        state,
    })
}

fn map_unique_conflict(err: sqlx::Error) -> StoreError {
    if let sqlx::Error::Database(db) = &err
        && db.is_unique_violation()
    {
        return StoreError::Conflict(
            "turn job conflicts with an existing job (session active or prompt already enqueued)"
                .into(),
        );
    }
    StoreError::Db(err)
}

impl Store {
    /// Insert a new job row. The caller is expected to insert a queued job
    /// (`TurnJob::queued`); other states are accepted for import/backfill.
    pub async fn insert_turn_job(&self, job: &TurnJob, now_ms: i64) -> Result<TurnJob> {
        let columns = job_columns(job)?;
        let res = sqlx::query(
            "INSERT INTO turn_jobs \
             (job_id, session_id, prompt_message_id, command_id, job_class, turn_id, attempt, revision, \
              phase, blocked_by, lease_id, conn_id, leased_at_ms, lease_expires_at_ms, \
              accepted_at_ms, started_at_ms, last_progress_at_ms, cancel_requested_at_ms, \
              ended_at_ms, outcome, error_code, queued_at_ms, first_leased_at_ms, \
              created_at_ms, updated_at_ms) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&job.job_id)
        .bind(&job.session_id)
        .bind(&columns.prompt_message_id)
        .bind(&columns.command_id)
        .bind(&columns.job_class)
        .bind(&columns.turn_id)
        .bind(columns.attempt)
        .bind(columns.revision)
        .bind(columns.phase)
        .bind(&columns.blocked_by)
        .bind(&columns.lease_id)
        .bind(columns.conn_id)
        .bind(columns.leased_at_ms)
        .bind(columns.lease_expires_at_ms)
        .bind(columns.accepted_at_ms)
        .bind(columns.started_at_ms)
        .bind(columns.last_progress_at_ms)
        .bind(columns.cancel_requested_at_ms)
        .bind(columns.ended_at_ms)
        .bind(&columns.outcome)
        .bind(&columns.error_code)
        .bind(job.queued_at_ms)
        .bind(columns.first_leased_at_ms)
        .bind(now_ms)
        .bind(now_ms)
        .execute(&self.pool)
        .await;
        match res {
            Ok(_) => Ok(job.clone()),
            Err(err) => Err(map_unique_conflict(err)),
        }
    }

    pub async fn get_turn_job(&self, job_id: &str) -> Result<Option<TurnJob>> {
        let sql = format!("SELECT {TURN_JOB_COLUMNS} FROM turn_jobs WHERE job_id = ?");
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(job_id)
            .fetch_optional(&self.pool)
            .await?;
        row.as_ref().map(row_to_job).transpose()
    }

    /// All jobs of a session in queue order (including ended rows, so a
    /// caller can project its history); the ledger is append-only until
    /// retention prunes terminal rows.
    pub async fn list_turn_jobs_for_session(&self, session_id: &str) -> Result<Vec<TurnJob>> {
        let sql = format!(
            "SELECT {TURN_JOB_COLUMNS} FROM turn_jobs WHERE session_id = ? \
             ORDER BY queued_at_ms ASC, job_id ASC"
        );
        let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(session_id)
            .fetch_all(&self.pool)
            .await?;
        rows.iter().map(row_to_job).collect()
    }

    /// The job currently holding the session's single-flight (leased,
    /// accepted, running or cancelling), if any. At most one exists by the
    /// database's generated unique key.
    pub async fn find_in_flight_turn_job_for_session(
        &self,
        session_id: &str,
    ) -> Result<Option<TurnJob>> {
        let sql = format!(
            "SELECT {TURN_JOB_COLUMNS} FROM turn_jobs              WHERE session_id = ? AND phase IN ('leased', 'accepted', 'running', 'cancelling')              ORDER BY revision DESC, queued_at_ms DESC LIMIT 1"
        );
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(session_id)
            .fetch_optional(&self.pool)
            .await?;
        row.as_ref().map(row_to_job).transpose()
    }

    /// The job carrying `turn_id` in a session (turn_id stays stable across
    /// re-leases/attempts of the same job).
    pub async fn find_turn_job_by_turn_id(
        &self,
        session_id: &str,
        turn_id: &str,
    ) -> Result<Option<TurnJob>> {
        let sql = format!(
            "SELECT {TURN_JOB_COLUMNS} FROM turn_jobs              WHERE session_id = ? AND turn_id = ?              ORDER BY queued_at_ms ASC, job_id ASC LIMIT 1"
        );
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(session_id)
            .bind(turn_id)
            .fetch_optional(&self.pool)
            .await?;
        row.as_ref().map(row_to_job).transpose()
    }

    /// Attach the offering command id to a queued job that did not have one
    /// yet (expand-window tolerance); a job already naming a command keeps it.
    pub async fn attach_turn_job_command(&self, job_id: &str, command_id: &str) -> Result<()> {
        sqlx::query("UPDATE turn_jobs SET command_id = ? WHERE job_id = ? AND command_id IS NULL")
            .bind(command_id)
            .bind(job_id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// The job offered to the runner under `command_id` (if any), for
    /// receipt-driven accept/duplicate reconciliation.
    pub async fn find_turn_job_by_command_id(&self, command_id: &str) -> Result<Option<TurnJob>> {
        let sql = format!("SELECT {TURN_JOB_COLUMNS} FROM turn_jobs WHERE command_id = ? LIMIT 1");
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(command_id)
            .fetch_optional(&self.pool)
            .await?;
        row.as_ref().map(row_to_job).transpose()
    }

    /// Fetch the job that a prompt message enqueued in a session, for
    /// idempotent enqueue / retry lookups.
    pub async fn find_turn_job_by_prompt(
        &self,
        session_id: &str,
        prompt_message_id: &str,
    ) -> Result<Option<TurnJob>> {
        let sql = format!(
            "SELECT {TURN_JOB_COLUMNS} FROM turn_jobs              WHERE session_id = ? AND prompt_message_id = ? LIMIT 1"
        );
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(session_id)
            .bind(prompt_message_id)
            .fetch_optional(&self.pool)
            .await?;
        row.as_ref().map(row_to_job).transpose()
    }

    /// Queue heads of the sessions on `machine_id` that can be offered now:
    /// queued, head of its session's queue (per-session FIFO), and no other
    /// in-flight job for the session. Interactive heads sort before
    /// background (`berry-task:`) heads, then oldest first.
    pub async fn list_schedulable_turn_jobs_for_machine(
        &self,
        machine_id: &str,
    ) -> Result<Vec<TurnJob>> {
        let sql = "SELECT tj2.job_id, tj2.session_id, tj2.prompt_message_id, tj2.command_id, tj2.job_class,                    tj2.turn_id, tj2.attempt, tj2.revision, tj2.phase, tj2.blocked_by,                    tj2.lease_id, tj2.conn_id, tj2.leased_at_ms, tj2.lease_expires_at_ms,                    tj2.accepted_at_ms, tj2.started_at_ms, tj2.last_progress_at_ms,                    tj2.cancel_requested_at_ms, tj2.ended_at_ms, tj2.outcome, tj2.error_code,                    tj2.queued_at_ms, tj2.first_leased_at_ms, tj2.created_at_ms, tj2.updated_at_ms             FROM turn_jobs tj2             JOIN sessions s ON s.id = tj2.session_id             WHERE s.machine_id = ?               AND tj2.phase = 'queued'               AND tj2.job_id = (                   SELECT head.job_id FROM turn_jobs head                   WHERE head.session_id = tj2.session_id AND head.phase = 'queued'                   ORDER BY head.job_seq ASC LIMIT 1               )               AND NOT EXISTS (                   SELECT 1 FROM turn_jobs in_flight                   WHERE in_flight.session_id = tj2.session_id                     AND in_flight.phase IN ('leased', 'accepted', 'running', 'cancelling')               )             ORDER BY (CASE WHEN tj2.job_class = 'background' THEN 1 ELSE 0 END),                      tj2.job_seq ASC";
        let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(machine_id)
            .fetch_all(&self.pool)
            .await?;
        rows.iter().map(row_to_job).collect()
    }

    /// Every in-flight job (`leased`, `accepted`, `running`, `cancelling`)
    /// the ledger holds on `machine_id`, ordered by ledger sequence.
    pub async fn list_in_flight_turn_jobs_for_machine(
        &self,
        machine_id: &str,
    ) -> Result<Vec<TurnJob>> {
        let sql = format!(
            "SELECT {TURN_JOB_COLUMNS} FROM turn_jobs tj \
             JOIN sessions s ON s.id = tj.session_id \
             WHERE s.machine_id = ? \
               AND tj.phase IN ('leased', 'accepted', 'running', 'cancelling') \
             ORDER BY tj.job_seq ASC"
        );
        let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(machine_id)
            .fetch_all(&self.pool)
            .await?;
        rows.iter().map(row_to_job).collect()
    }

    /// Number of in-flight jobs (`leased`, `accepted`, `running`,
    /// `cancelling`) the ledger holds on `machine_id`: the authoritative
    /// machine slot occupancy used by admission and wait reporting.
    pub async fn count_in_flight_turn_jobs_for_machine(&self, machine_id: &str) -> Result<i64> {
        let row = sqlx::query(
            "SELECT CAST(COUNT(*) AS SIGNED) AS n FROM turn_jobs tj \
             JOIN sessions s ON s.id = tj.session_id \
             WHERE s.machine_id = ? \
               AND tj.phase IN ('leased', 'accepted', 'running', 'cancelling')",
        )
        .bind(machine_id)
        .fetch_one(&self.pool)
        .await?;
        row.try_get("n").map_err(Into::into)
    }

    /// Apply one fenced command through `berry-domain::apply_turn_job` and
    /// commit it only if the row still matches the command's revision,
    /// attempt, phase and lease. Rejections leave the row untouched.
    pub async fn apply_turn_job_command(
        &self,
        job_id: &str,
        command: &TurnJobCommand,
        now_ms: i64,
    ) -> Result<TurnJobDecision> {
        let mut tx = self.pool.begin().await?;
        let sql = format!("SELECT {TURN_JOB_COLUMNS} FROM turn_jobs WHERE job_id = ? FOR UPDATE");
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(job_id)
            .fetch_optional(&mut *tx)
            .await?;
        let Some(row) = row else {
            return Err(StoreError::TurnJobNotFound(job_id.to_string()));
        };
        let current = row_to_job(&row)?;
        let decision = apply_turn_job(&current, command, now_ms);
        if !decision.accepted {
            tx.rollback().await.ok();
            return Ok(decision);
        }
        let next = &decision.job;
        let columns = job_columns(next)?;
        let res = sqlx::query(TURN_JOB_UPDATE)
            .bind(&columns.turn_id)
            .bind(columns.attempt)
            .bind(columns.revision)
            .bind(columns.phase)
            .bind(&columns.blocked_by)
            .bind(&columns.lease_id)
            .bind(columns.conn_id)
            .bind(columns.leased_at_ms)
            .bind(columns.lease_expires_at_ms)
            .bind(columns.accepted_at_ms)
            .bind(columns.started_at_ms)
            .bind(columns.last_progress_at_ms)
            .bind(columns.cancel_requested_at_ms)
            .bind(columns.ended_at_ms)
            .bind(&columns.outcome)
            .bind(&columns.error_code)
            .bind(columns.first_leased_at_ms)
            .bind(columns.command_id)
            .bind(now_ms)
            .bind(&current.job_id)
            .bind(
                i64::try_from(current.revision)
                    .map_err(|_| StoreError::InvalidTurnJob("revision overflows i64".into()))?,
            )
            .bind(i64::from(current.attempt))
            .bind(phase_token(&current.state))
            .bind(current.state.lease_id().map(str::to_string))
            .execute(&mut *tx)
            .await;
        match res {
            Ok(done) if done.rows_affected() == 1 => {
                tx.commit().await?;
                Ok(decision)
            }
            Ok(_) => {
                tx.rollback().await.ok();
                Err(StoreError::Conflict(
                    "turn job changed while its transition was in flight".into(),
                ))
            }
            Err(err) => {
                tx.rollback().await.ok();
                Err(map_unique_conflict(err))
            }
        }
    }
}

/// The queued/blocked reason persisted for a job, when it is queued.
pub fn queued_blocked_by(job: &TurnJob) -> Option<BlockedBy> {
    match job.state {
        TurnJobState::Queued { blocked_by } => Some(blocked_by),
        _ => None,
    }
}

/// Summarize a job's persisted outcome token for tests and read models.
pub fn outcome_token(outcome: TurnJobOutcome) -> &'static str {
    match outcome {
        TurnJobOutcome::Completed => "completed",
        TurnJobOutcome::Failed => "failed",
        TurnJobOutcome::Cancelled => "cancelled",
        TurnJobOutcome::Interrupted => "interrupted",
        TurnJobOutcome::Rejected => "rejected",
        _ => "unknown",
    }
}
