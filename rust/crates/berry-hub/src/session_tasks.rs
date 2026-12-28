//! Session tasks (C-06, H-14): the prompts a session sends itself, and the
//! hub's scheduler that sends them.
//!
//! Every [`TICK_MS`] the hub looks at the tasks that have something to do —
//! an active task that is due, or a task whose last prompt the session has
//! not settled yet — and moves each one forward by one step. The semantics
//! are the old hub's (`hub/src/sync/sessionTaskRunner.ts`, with the fixes of
//! 2026-12-25):
//!
//! * **Due** (active, `next_run_at <= now`): the prompt goes to the
//!   session's runner through the ordinary prompt path, so it queues behind
//!   a running turn like any other. A `repeat` task's slots are a grid from
//!   its first run (a late run skips the slots it missed); a `queue` task is
//!   next due `interval_ms` after its prompt was taken.
//! * **Settling** (a prompt of the task is out): `taken` once the agent ran
//!   it — it said something after the prompt, or a turn started on the
//!   prompt and ended — and the schedule moves on. `cancelled` when the
//!   prompt was taken back. A prompt the runner has not taken for a minute is
//!   offered again (three times, 15 s → 60 s apart), then the task waits with
//!   `prompt_not_taken` until a deadline of `max(2 × interval, 30 min)` from
//!   the prompt; past the deadline the prompt is given up on (`skipped /
//!   delivery_unresolved`, the message stamped `lost`).
//! * **A slot that passes while the task's earlier prompt still waits** is
//!   written once as `skipped / previous_prompt_waiting`, then at most once
//!   an hour for the same prompt.
//! * **Refused**: with the machine offline or the session unavailable the
//!   task stays active and tries again (15 s → 60 s apart; one history line
//!   per new error code). On an archived session — which only a person can
//!   clear — any prompt still out waits out its grace and is then taken
//!   back, and the task is paused with `session_archived`.
//! * A task that has sent all it was meant to deletes itself; its runs stay
//!   (500 per session, 30 days).
//!
//! Every change of a task's schedule is a compare-and-set on its row, so two
//! ticks (or a tick and a person pausing the task) never both act on the
//! same prompt. What the hub remembers between ticks ([`TaskRuntime`]) is
//! only what makes a run smoother — which prompt the runner has started a
//! turn on, how often a prompt was offered again — and is rebuilt from the
//! rows after a restart.

use std::collections::HashMap;
use std::sync::{MutexGuard, PoisonError};
use std::time::Duration;

use berry_protocol::{BerryEventPayload, SessionAvailability, SessionTaskDto, SessionTaskRunDto};
use berry_store::{
    KIND_QUEUE, KIND_REPEAT, MAX_INTERVAL_MS, MAX_ITEM_CHARS, MAX_QUEUE_ITEMS, MIN_INTERVAL_MS,
    NewSessionTaskRun, RUN_RETENTION_ROWS, STATE_ACTIVE, SessionTaskRow, SessionTaskRunRow,
    StoreError, run_preview,
};

use crate::auth::Caller;
use crate::availability::{MACHINE_OFFLINE, MachineDirectory, NO_MACHINE, SESSION_ARCHIVED};
use crate::error::ApiError;
use crate::http::dispatch_prompt;
use crate::state::{ActiveTurn, AppState, now_ms};

/// How often the scheduler runs (`BERRY_SESSION_TASKS_TICK_MS`).
pub const TICK_MS: u64 = 5_000;
/// How often old run rows are pruned.
const PRUNE_EVERY_MS: i64 = 3_600_000;
/// Waits between two tries of the same refusal, and between two offers again
/// of a prompt the runner has not taken.
const BACKOFF_MS: [i64; 3] = [15_000, 30_000, 60_000];
/// On a session whose runner is online, a prompt the agent has not taken for
/// this long is looked at again.
pub const NOT_TAKEN_SURFACE_MS: i64 = 60_000;
/// How many times one prompt is offered again before the task waits.
pub const MAX_WAKE_ATTEMPTS: u32 = 3;
/// A passing slot is written for a waiting prompt once, then at most this
/// often for the same prompt.
pub const SKIP_REPEAT_MS: i64 = 3_600_000;
/// Consecutive refusals only a person can clear, before the task is paused.
pub const HAND_ONLY_PAUSE_AFTER: u32 = 3;
/// The grace before a prompt is given up on is this many intervals, …
pub const GRACE_INTERVALS: i64 = 2;
/// … and never shorter than this (the 2026-12-25 hard deadline).
pub const GRACE_MIN_MS: i64 = 30 * 60_000;

/// Why a run did not go out: the session's machine has no runner.
pub const ERR_MACHINE_OFFLINE: &str = "machine_offline";
/// Why a run did not go out: the runner cannot run the session's agent.
pub const ERR_SESSION_UNAVAILABLE: &str = "session_unavailable";
/// Why a task is paused: the session is archived.
pub const ERR_SESSION_ARCHIVED: &str = "session_archived";
/// Why a run did not go out: the prompt path refused for another reason.
pub const ERR_SEND_FAILED: &str = "send_failed";
/// Why an active task waits: its prompt was offered again and still not taken.
pub const ERR_PROMPT_NOT_TAKEN: &str = "prompt_not_taken";
/// Why a prompt was given up on past its deadline.
pub const ERR_DELIVERY_UNRESOLVED: &str = "delivery_unresolved";

pub const RUN_SENT: &str = "sent";
pub const RUN_TAKEN: &str = "taken";
pub const RUN_CANCELLED: &str = "cancelled";
pub const RUN_SKIPPED: &str = "skipped";
pub const RUN_FAILED: &str = "failed";
/// The detail of a slot skipped over a waiting prompt.
pub const SKIP_PREVIOUS_WAITING: &str = "previous_prompt_waiting";

/// What one task did in one tick.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub enum Step {
    /// Nothing to do yet.
    #[default]
    None,
    /// A prompt went out.
    Sent,
    /// The agent ran the prompt.
    Taken,
    /// The prompt was taken back.
    Cancelled,
    /// A slot passed over a waiting prompt.
    Skipped,
    /// A prompt nobody took was given up on at its deadline.
    Released,
    /// A prompt nobody took was offered again.
    Woken,
    /// The task waits with a reason until its deadline.
    Waiting,
    /// Nothing went out; the task tries again.
    Refused,
    /// The task was paused (only a person can clear why).
    Paused,
    /// The task deleted itself (it is done, or its session is gone).
    Deleted,
}

/// What a tick did, per task.
#[derive(Debug, Default)]
pub struct TickReport {
    pub steps: Vec<(String, Step)>,
}

/// The prompt a session's runner was handed, and whether it started a turn
/// on it.
#[derive(Debug, Clone)]
struct InFlight {
    local_id: String,
    started: bool,
}

/// An attempt to offer one un-taken prompt again.
#[derive(Debug, Clone, Copy)]
struct Wake {
    attempts: u32,
    next_try: i64,
}

/// What the hub remembers between ticks (lost on restart).
#[derive(Debug, Default)]
pub struct TaskRuntime {
    /// By session: the task prompt its runner has out.
    in_flight: HashMap<String, InFlight>,
    /// By local id: the offers again of a prompt the runner has not taken.
    wakes: HashMap<String, Wake>,
    /// By task id: refusals in a row that only a person can clear.
    hand_only: HashMap<String, u32>,
    /// By task id: refusals in a row, and when to try again.
    refusals: HashMap<String, (u32, i64)>,
    /// By task id: the waiting prompt a passing slot was last written for.
    skipped_for: HashMap<String, (String, i64)>,
    last_prune: i64,
}

impl TaskRuntime {
    fn forget_task(&mut self, task_id: &str) {
        let prefix = format!("berry-task:{task_id}:");
        self.wakes
            .retain(|local_id, _| !local_id.starts_with(&prefix));
        self.hand_only.remove(task_id);
        self.refusals.remove(task_id);
        self.skipped_for.remove(task_id);
    }

    fn forget_prompt(&mut self, session_id: &str, local_id: &str) {
        if self
            .in_flight
            .get(session_id)
            .is_some_and(|flight| flight.local_id == local_id)
        {
            self.in_flight.remove(session_id);
        }
        self.wakes.remove(local_id);
    }
}

fn runtime(state: &AppState) -> MutexGuard<'_, TaskRuntime> {
    state
        .task_runtime
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
}

/// A `repeat` task's next slot: the one it already has when that is still
/// ahead, else the first slot of its grid strictly after `now` (a late run
/// skips the slots it missed).
pub fn next_repeat_run_at(next_run_at: Option<i64>, interval_ms: i64, now: i64) -> i64 {
    let interval = interval_ms.max(1);
    match next_run_at {
        Some(at) if at > now => at,
        Some(previous) => {
            let mut at = previous.saturating_add(interval);
            if at <= now {
                let missed = now.saturating_sub(at) / interval + 1;
                at = at.saturating_add(missed.saturating_mul(interval));
            }
            at
        }
        None => now.saturating_add(interval),
    }
}

/// How long the hub waits for a prompt to be taken before it is given up on.
pub fn grace_ms(interval_ms: Option<i64>) -> i64 {
    interval_ms
        .unwrap_or(0)
        .saturating_mul(GRACE_INTERVALS)
        .max(GRACE_MIN_MS)
}

/// When a resumed task is next due: nothing while one of its prompts is still
/// out; a task that never ran keeps its `start_at`; a `queue` task waits its
/// interval after its last prompt was taken; anything else runs now.
pub fn resume_run_at(task: &SessionTaskRow, now: i64) -> Option<i64> {
    if task.pending_local_id.is_some() {
        return None;
    }
    if task.run_count == 0 {
        return Some(match task.start_at {
            Some(start) => now.max(start),
            None => now,
        });
    }
    if task.kind == KIND_QUEUE
        && let Some(consumed) = task.last_consumed_at
    {
        return Some(now.max(consumed.saturating_add(task.interval_ms.unwrap_or(0))));
    }
    Some(now)
}

/// When an active task is next due after the prompt it has out settles: a
/// `repeat` task keeps to its grid, a `queue` task waits its interval. A
/// paused task gets no schedule back.
fn next_after_settle(task: &SessionTaskRow, now: i64) -> Option<i64> {
    if task.state != STATE_ACTIVE {
        return None;
    }
    match task.kind.as_str() {
        KIND_REPEAT => Some(next_repeat_run_at(
            task.next_run_at,
            task.interval_ms.unwrap_or(0),
            now,
        )),
        _ => Some(now.saturating_add(task.interval_ms.unwrap_or(0))),
    }
}

/// The code a refusal goes down as.
fn refusal_code(reason: Option<&str>) -> &'static str {
    match reason {
        Some(SESSION_ARCHIVED) => ERR_SESSION_ARCHIVED,
        Some(MACHINE_OFFLINE) | Some(NO_MACHINE) => ERR_MACHINE_OFFLINE,
        Some(ERR_SEND_FAILED) => ERR_SEND_FAILED,
        _ => ERR_SESSION_UNAVAILABLE,
    }
}

/// A task's DTO.
pub fn task_dto(row: &SessionTaskRow, session_title: Option<&str>) -> SessionTaskDto {
    SessionTaskDto {
        id: row.id.clone(),
        session_id: row.session_id.clone(),
        kind: row.kind.clone(),
        state: row.state.clone(),
        items: row.items.clone(),
        interval_ms: row.interval_ms,
        max_runs: row.max_runs,
        run_count: row.run_count,
        next_run_at: row.next_run_at,
        start_at: row.start_at,
        pending_local_id: row.pending_local_id.clone(),
        pending_since: row.pending_since,
        last_run_at: row.last_run_at,
        last_consumed_at: row.last_consumed_at,
        last_error: row.last_error.clone(),
        waiting_reason: row.waiting_reason.clone(),
        deadline_at: row.deadline_at,
        client_local_id: row.client_local_id.clone(),
        created_at: row.created_at,
        updated_at: row.updated_at,
        session_title: session_title.map(str::to_string),
    }
}

/// A run's DTO.
pub fn run_dto(row: &SessionTaskRunRow) -> SessionTaskRunDto {
    SessionTaskRunDto {
        id: row.id.clone(),
        task_id: row.task_id.clone(),
        task_kind: row.task_kind.clone(),
        run_number: row.run_number,
        local_id: row.local_id.clone(),
        outcome: row.outcome.clone(),
        scheduled_for: row.scheduled_for,
        recorded_at: row.recorded_at,
        taken_at: row.taken_at,
        detail: row.detail.clone(),
        preview: row.preview.clone(),
    }
}

/// A validated task's prompts and schedule.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TaskInput {
    pub kind: String,
    pub items: Vec<String>,
    pub interval_ms: i64,
    /// `Some(None)` lifts a run limit on edit.
    pub max_runs: Option<Option<i64>>,
    pub start_at: Option<i64>,
}

/// Check a task's prompts and schedule as a client sent them.
pub fn validate_task_input(
    kind: Option<&str>,
    text: Option<&str>,
    items: Option<&[String]>,
    interval_ms: i64,
    max_runs: Option<Option<i64>>,
    start_at: Option<i64>,
) -> Result<TaskInput, ApiError> {
    let invalid = |message: &str| Err(ApiError::bad_request("invalid_request", message));
    let kind = match kind.map(str::trim).filter(|k| !k.is_empty()) {
        None | Some(KIND_REPEAT) => KIND_REPEAT,
        Some(KIND_QUEUE) => KIND_QUEUE,
        Some(_) => return invalid("kind must be one of repeat, queue"),
    };
    if !(MIN_INTERVAL_MS..=MAX_INTERVAL_MS).contains(&interval_ms) {
        return invalid("intervalMs must be between 60000 and 2592000000");
    }
    let mut prompts: Vec<String> = match (items, text) {
        (Some(items), _) if !items.is_empty() => items.to_vec(),
        (_, Some(text)) => vec![text.to_string()],
        _ => Vec::new(),
    };
    for prompt in &mut prompts {
        *prompt = prompt.trim().to_string();
        if prompt.is_empty() {
            return invalid("a prompt is required");
        }
        if prompt.chars().count() > MAX_ITEM_CHARS {
            return invalid("a prompt must be at most 100000 characters");
        }
    }
    if prompts.is_empty() {
        return invalid("a prompt is required");
    }
    if kind == KIND_REPEAT {
        prompts.truncate(1);
    } else if prompts.len() > MAX_QUEUE_ITEMS {
        return Err(ApiError::bad_request(
            "too_many_items",
            format!("a queue task carries at most {MAX_QUEUE_ITEMS} prompts"),
        ));
    }
    if let Some(Some(max)) = max_runs
        && max < 1
    {
        return invalid("maxRuns must be at least 1");
    }
    Ok(TaskInput {
        kind: kind.to_string(),
        items: prompts,
        interval_ms,
        max_runs,
        start_at,
    })
}

/// A client id's longest form — the column's width.
pub const MAX_CLIENT_LOCAL_ID_CHARS: usize = 128;

/// Check a create's `clientLocalId` as a client sent it: absent, or 1–128
/// characters with no control character in it.
pub fn validate_client_local_id(raw: Option<String>) -> Result<Option<String>, ApiError> {
    let invalid = |message: &str| Err(ApiError::bad_request("invalid_request", message));
    match raw {
        None => Ok(None),
        Some(id) => {
            let chars = id.chars().count();
            if chars == 0 || chars > MAX_CLIENT_LOCAL_ID_CHARS {
                return invalid("clientLocalId must be 1 to 128 characters");
            }
            if id.chars().any(char::is_control) {
                return invalid("clientLocalId must carry no control characters");
            }
            Ok(Some(id))
        }
    }
}

/// Whether the task is the one a client id still stands for: active, its
/// prompt not out yet. Once its time came it is a prompt like any other, and
/// the client id means nothing more — the next create under it is a new send.
pub fn waiting_under_client_id(task: &SessionTaskRow, client_local_id: &str) -> bool {
    task.client_local_id.as_deref() == Some(client_local_id)
        && task.state == STATE_ACTIVE
        && task.run_count == 0
        && task.pending_local_id.is_none()
}

/// Start the scheduler.
pub fn spawn(state: AppState) {
    tokio::spawn(async move {
        loop {
            if let Err(err) = tick(&state).await {
                tracing::warn!(error = %err, "session task tick failed");
            }
            tokio::time::sleep(Duration::from_millis(
                state.config.session_tasks_tick_ms.max(1),
            ))
            .await;
        }
    });
}

/// One scheduler pass, now.
pub async fn tick(state: &AppState) -> Result<TickReport, StoreError> {
    tick_at(state, now_ms()).await
}

/// One scheduler pass at `now` (in ms).
pub async fn tick_at(state: &AppState, now: i64) -> Result<TickReport, StoreError> {
    let tasks = state.store.list_runnable_session_tasks(now).await?;
    let directory = MachineDirectory::snapshot(state).await;
    let mut report = TickReport::default();
    for task in &tasks {
        // One task failing must not stop the others.
        let step = if task.pending_local_id.is_some() {
            settle(state, task, now).await
        } else if task.state == STATE_ACTIVE && task.next_run_at.is_some_and(|at| at <= now) {
            deliver(state, task, &directory, now).await
        } else {
            continue;
        };
        match step {
            Ok(Step::None) => {}
            Ok(step) => report.steps.push((task.id.clone(), step)),
            Err(err) => {
                tracing::warn!(error = %err, task_id = %task.id, "session task step failed")
            }
        }
    }
    // An active task with neither a schedule nor a prompt out was left so by
    // a step that was cut short (a prompt taken back, the hub stopped before
    // the task was paused): it is due now, not never.
    for task in state.store.list_unscheduled_session_tasks().await? {
        match deliver(state, &task, &directory, now).await {
            Ok(Step::None) => {}
            Ok(step) => report.steps.push((task.id.clone(), step)),
            Err(err) => {
                tracing::warn!(error = %err, task_id = %task.id, "session task step failed")
            }
        }
    }
    prune(state, now).await;
    Ok(report)
}

/// The number of the task's next run: one past its count — unless a prompt
/// the old hub sent under that number's id is already on the session (sent
/// past the snapshot its task came from, brought over by the import under an
/// id of its own, so a new prompt under it would not fit beside it), in
/// which case the first free one after it. `None` when the task has no such
/// prompt.
async fn free_run_number(
    state: &AppState,
    task: &SessionTaskRow,
) -> Result<Option<i64>, StoreError> {
    for taken_before in 0..1000 {
        let run_number = task.run_count + 1 + taken_before;
        if task.item_for_run(run_number).is_none() {
            return Ok(Some(run_number));
        }
        if !state
            .store
            .message_local_id_held_by_another(&task.session_id, &task.local_id_for_run(run_number))
            .await?
        {
            return Ok(Some(run_number));
        }
    }
    Ok(None)
}

/// Send a due task's prompt.
async fn deliver(
    state: &AppState,
    task: &SessionTaskRow,
    directory: &MachineDirectory,
    now: i64,
) -> Result<Step, StoreError> {
    if task.exhausted() {
        return finish(state, task, "deleted").await;
    }
    if runtime(state)
        .refusals
        .get(&task.id)
        .is_some_and(|(_, at)| *at > now)
    {
        return Ok(Step::None);
    }
    let Some(session) = state.store.get_session(&task.session_id).await? else {
        return finish(state, task, "deleted").await;
    };
    let availability = directory.availability(&session);
    if availability.state != SessionAvailability::READY {
        return refuse(state, task, availability.reason.as_deref(), now).await;
    }
    let Some(run_number) = free_run_number(state, task).await? else {
        return Ok(Step::None);
    };
    let Some(prompt) = task.item_for_run(run_number) else {
        return finish(state, task, "deleted").await;
    };
    let local_id = task.local_id_for_run(run_number);
    let next = next_after_settle(task, now);
    let sent = match dispatch_prompt(
        state,
        &Caller::Admin,
        &session.id,
        prompt,
        None,
        Some(&local_id),
        &[],
    )
    .await
    {
        Ok(_) => {
            state
                .store
                .mark_session_task_sent(
                    &task.id,
                    None,
                    run_number,
                    &local_id,
                    &session.id,
                    next,
                    now,
                )
                .await?
        }
        Err(err) => {
            // The runner went away between the look and the send, or refused
            // the prompt: said like a refusal, and tried again shortly.
            let code = match err.code.as_str() {
                "runner_unavailable" => ERR_MACHINE_OFFLINE,
                "agent_unsupported" => ERR_SESSION_UNAVAILABLE,
                _ => ERR_SEND_FAILED,
            };
            tracing::info!(task_id = %task.id, code = %err.code, "a task's prompt did not go out");
            return refuse(state, task, Some(code), now).await;
        }
    };
    if !sent {
        // Someone moved the task on meanwhile (a resume, an edit): the prompt
        // is out all the same, so it is theirs to settle.
        tracing::warn!(task_id = %task.id, "a sent prompt was not recorded on its task");
        return Ok(Step::Sent);
    }
    state
        .store
        .insert_session_task_run(&NewSessionTaskRun {
            id: state.gen_id("run"),
            session_id: session.id.clone(),
            task_id: task.id.clone(),
            task_kind: task.kind.clone(),
            run_number: Some(run_number),
            local_id: Some(local_id.clone()),
            outcome: RUN_SENT,
            scheduled_for: task.next_run_at,
            recorded_at: now,
            detail: None,
            preview: Some(run_preview(prompt)),
        })
        .await?;
    {
        let mut rt = runtime(state);
        rt.forget_task(&task.id);
        rt.in_flight.insert(
            session.id.clone(),
            InFlight {
                local_id,
                started: false,
            },
        );
    }
    changed(state, &session.id, &task.id, RUN_SENT).await;
    Ok(Step::Sent)
}

/// The session cannot take the task's prompt now. A task on a machine that
/// is offline stays active and tries again; one on an archived session is
/// paused after a few tries.
async fn refuse(
    state: &AppState,
    task: &SessionTaskRow,
    reason: Option<&str>,
    now: i64,
) -> Result<Step, StoreError> {
    let code = refusal_code(reason);
    record_refusal(state, task, code, now).await?;
    let tries = {
        let mut rt = runtime(state);
        let tries = if code == ERR_SESSION_ARCHIVED {
            let count = rt.hand_only.entry(task.id.clone()).or_insert(0);
            *count += 1;
            *count
        } else {
            rt.hand_only.remove(&task.id);
            let entry = rt.refusals.entry(task.id.clone()).or_insert((0, 0));
            entry.0 += 1;
            entry.0
        };
        let wait = BACKOFF_MS[(tries.min(BACKOFF_MS.len() as u32) - 1) as usize];
        rt.refusals.insert(task.id.clone(), (tries, now + wait));
        tries
    };
    if code == ERR_SESSION_ARCHIVED && tries >= HAND_ONLY_PAUSE_AFTER {
        state
            .store
            .pause_session_task_with_error(&task.id, ERR_SESSION_ARCHIVED, now)
            .await?;
        runtime(state).forget_task(&task.id);
        changed(state, &task.session_id, &task.id, ERR_SESSION_ARCHIVED).await;
        return Ok(Step::Paused);
    }
    Ok(Step::Refused)
}

/// Write a refusal down once per new error code: the task's `last_error` and
/// a `failed` run row.
async fn record_refusal(
    state: &AppState,
    task: &SessionTaskRow,
    code: &str,
    now: i64,
) -> Result<(), StoreError> {
    if task.last_error.as_deref() == Some(code) {
        return Ok(());
    }
    state
        .store
        .set_session_task_waiting(&task.id, code, None, None, now)
        .await?;
    state
        .store
        .insert_session_task_run(&NewSessionTaskRun {
            id: state.gen_id("run"),
            session_id: task.session_id.clone(),
            task_id: task.id.clone(),
            task_kind: task.kind.clone(),
            run_number: None,
            local_id: None,
            outcome: RUN_FAILED,
            scheduled_for: task.next_run_at,
            recorded_at: now,
            detail: Some(code.to_string()),
            preview: task.items.first().map(|text| run_preview(text)),
        })
        .await?;
    Ok(())
}

/// Move on a task whose prompt is out: taken, taken back, offered again,
/// given up on, or still waiting.
async fn settle(state: &AppState, task: &SessionTaskRow, now: i64) -> Result<Step, StoreError> {
    let local_id = task.pending_local_id.clone().unwrap_or_default();
    let session_id = task
        .pending_session_id
        .clone()
        .unwrap_or_else(|| task.session_id.clone());
    let Some(session) = state.store.get_session(&session_id).await? else {
        // The session is gone: nothing left to run into.
        return finish(state, task, "deleted").await;
    };
    // An archived session: the prompt waits out its grace, then comes back
    // uncounted and the task is paused — only a person can clear this.
    if session.status == "archived" {
        let since = task.pending_since.unwrap_or(now);
        let deadline = since.saturating_add(grace_ms(task.interval_ms));
        if now >= deadline {
            take_back(state, task, &session_id, &local_id, None, now).await?;
            state
                .store
                .pause_session_task_with_error(&task.id, ERR_SESSION_ARCHIVED, now)
                .await?;
            runtime(state).forget_task(&task.id);
            changed(state, &session_id, &task.id, ERR_SESSION_ARCHIVED).await;
            return Ok(Step::Paused);
        }
        if task.last_error.as_deref() != Some(ERR_SESSION_ARCHIVED)
            || task.deadline_at != Some(deadline)
        {
            record_refusal(state, task, ERR_SESSION_ARCHIVED, now).await?;
            state
                .store
                .set_session_task_waiting(&task.id, ERR_SESSION_ARCHIVED, None, Some(deadline), now)
                .await?;
            changed(state, &session_id, &task.id, ERR_SESSION_ARCHIVED).await;
        }
        return Ok(Step::Refused);
    }
    let Some(message) = state.store.get_message(&session_id, &local_id).await? else {
        // Rewound or forked away: the prompt is over, and it never ran. The
        // task keeps its schedule.
        let next = next_after_settle(task, now);
        return take_back(state, task, &session_id, &local_id, next, now).await;
    };
    let active = crate::queue::active_turn(state, &session_id).await;
    match message.delivery_state.as_str() {
        "cancelled" => {
            // Taken back by a person (it was in the queue) or given up on:
            // it counts as a run that did not happen, and the task goes on.
            let next = next_after_settle(task, now);
            if state
                .store
                .settle_session_task_prompt(&task.id, &local_id, None, next, now)
                .await?
            {
                settle_run(state, task, &local_id, RUN_CANCELLED, None, None).await?;
                runtime(state).forget_prompt(&session_id, &local_id);
                changed(state, &session_id, &task.id, RUN_CANCELLED).await;
            }
            Ok(Step::Cancelled)
        }
        "queued" => {
            // Waiting behind a running turn, or for the runner to come back.
            remember_flight(state, &session_id, &local_id, false);
            skip_passing_slot(state, task, &local_id, now).await
        }
        _ => {
            // Handed to the runner.
            let answered = state
                .store
                .count_messages_after_seq(&session_id, message.seq)
                .await?
                > 0;
            let started = {
                let mut rt = runtime(state);
                match rt.in_flight.get(&session_id) {
                    Some(flight) if flight.local_id == local_id => flight.started,
                    _ => {
                        // First look since the send (or since a restart): a
                        // turn the runner already reported is on this prompt.
                        let started = active.as_ref().is_some_and(|turn| turn.started);
                        rt.in_flight.insert(
                            session_id.clone(),
                            InFlight {
                                local_id: local_id.clone(),
                                started,
                            },
                        );
                        started
                    }
                }
            };
            if answered || (started && active.is_none()) {
                return taken(state, task, &session_id, &local_id, now).await;
            }
            // A placeholder the runner never answered counts as idle once the
            // prompt has been out a minute.
            let since = task.pending_since.unwrap_or(now);
            let waited = now.saturating_sub(since) >= NOT_TAKEN_SURFACE_MS;
            let idle = active.as_ref().is_none_or(|turn| !turn.started && waited);
            if !started && idle && waited {
                return not_taken(state, task, &session, &local_id, active, now).await;
            }
            skip_passing_slot(state, task, &local_id, now).await
        }
    }
}

/// The agent ran the task's prompt: the wait is over and the schedule moves
/// on; a task that is done deletes itself.
async fn taken(
    state: &AppState,
    task: &SessionTaskRow,
    session_id: &str,
    local_id: &str,
    now: i64,
) -> Result<Step, StoreError> {
    let next = next_after_settle(task, now);
    if !state
        .store
        .settle_session_task_prompt(&task.id, local_id, Some(now), next, now)
        .await?
    {
        return Ok(Step::None);
    }
    settle_run(state, task, local_id, RUN_TAKEN, Some(now), None).await?;
    runtime(state).forget_prompt(session_id, local_id);
    if task.exhausted() {
        return finish(state, task, "deleted").await;
    }
    changed(state, session_id, &task.id, RUN_TAKEN).await;
    Ok(Step::Taken)
}

/// The runner has not taken the task's prompt for a minute: offer it again
/// (a few times), then let the task wait until the prompt's deadline, past
/// which the prompt is given up on.
async fn not_taken(
    state: &AppState,
    task: &SessionTaskRow,
    session: &berry_store::SessionRow,
    local_id: &str,
    active: Option<ActiveTurn>,
    now: i64,
) -> Result<Step, StoreError> {
    let since = task.pending_since.unwrap_or(now);
    let deadline = since.saturating_add(grace_ms(task.interval_ms));
    if now >= deadline {
        // Given up on: the slot is lost, the task goes on.
        let next = match task.kind.as_str() {
            KIND_REPEAT => task.next_run_at.map(|at| at.max(now)),
            _ if task.state == STATE_ACTIVE => {
                Some(now.saturating_add(task.interval_ms.unwrap_or(0)))
            }
            _ => None,
        };
        if state
            .store
            .settle_session_task_prompt(&task.id, local_id, None, next, now)
            .await?
        {
            let _ = state
                .store
                .set_message_delivery_state(&session.id, local_id, "lost")
                .await;
            settle_run(
                state,
                task,
                local_id,
                RUN_SKIPPED,
                None,
                Some(ERR_DELIVERY_UNRESOLVED),
            )
            .await?;
            runtime(state).forget_prompt(&session.id, local_id);
            emit(
                state,
                &session.id,
                local_id,
                BerryEventPayload::PromptDeliveryVerified {
                    client_message_id: Some(local_id.to_string()),
                    local_id: Some(local_id.to_string()),
                    verdict: Some("lost".to_string()),
                },
            )
            .await;
            changed(state, &session.id, &task.id, ERR_DELIVERY_UNRESOLVED).await;
        }
        return Ok(Step::Released);
    }
    let (attempts, next_try) = {
        let mut rt = runtime(state);
        let wake = rt.wakes.entry(local_id.to_string()).or_insert(Wake {
            attempts: 0,
            next_try: since.saturating_add(NOT_TAKEN_SURFACE_MS),
        });
        (wake.attempts, wake.next_try)
    };
    if now < next_try {
        return Ok(Step::None);
    }
    if attempts >= MAX_WAKE_ATTEMPTS {
        if task.waiting_reason.as_deref() != Some(ERR_PROMPT_NOT_TAKEN) {
            state
                .store
                .set_session_task_waiting(
                    &task.id,
                    ERR_PROMPT_NOT_TAKEN,
                    Some(ERR_PROMPT_NOT_TAKEN),
                    Some(deadline),
                    now,
                )
                .await?;
            changed(state, &session.id, &task.id, ERR_PROMPT_NOT_TAKEN).await;
        }
        return Ok(Step::Waiting);
    }
    // The prompt's text, from its run; without it there is nothing to offer.
    let Some(run) = state
        .store
        .latest_session_task_run(&task.id, local_id)
        .await?
    else {
        return Ok(Step::None);
    };
    let Some(prompt) = run.run_number.and_then(|n| task.item_for_run(n)) else {
        return Ok(Step::None);
    };
    // Offer it again: a placeholder the runner never answered is dropped,
    // then the ordinary prompt path (the same message id, so nothing is
    // projected twice).
    if active.is_some_and(|turn| !turn.started) {
        drop_placeholder(state, &session.id).await;
    }
    match dispatch_prompt(
        state,
        &Caller::Admin,
        &session.id,
        prompt,
        None,
        Some(local_id),
        &[],
    )
    .await
    {
        Ok(_) => {
            remember_flight(state, &session.id, local_id, false);
            runtime(state).wakes.insert(
                local_id.to_string(),
                Wake {
                    attempts: attempts + 1,
                    next_try: now + BACKOFF_MS[attempts as usize % BACKOFF_MS.len()],
                },
            );
            changed(state, &session.id, &task.id, "offered_again").await;
            Ok(Step::Woken)
        }
        Err(err) => {
            // The runner is gone: said on the task, and the prompt keeps
            // waiting for the runner to come back.
            let code = refusal_code(Some(err.code.as_str()));
            if task.last_error.as_deref() != Some(code) {
                state
                    .store
                    .set_session_task_waiting(&task.id, code, None, Some(deadline), now)
                    .await?;
            }
            runtime(state).wakes.insert(
                local_id.to_string(),
                Wake {
                    attempts,
                    next_try: now + BACKOFF_MS[BACKOFF_MS.len() - 1],
                },
            );
            Ok(Step::Refused)
        }
    }
}

/// A `repeat` slot passed while the task's earlier prompt is still out:
/// move to the next slot and write the passed one down.
async fn skip_passing_slot(
    state: &AppState,
    task: &SessionTaskRow,
    pending_local_id: &str,
    now: i64,
) -> Result<Step, StoreError> {
    let Some(slot) = task.next_run_at else {
        return Ok(Step::None);
    };
    if task.kind != KIND_REPEAT || slot > now {
        return Ok(Step::None);
    }
    let record = {
        let mut rt = runtime(state);
        let last = rt.skipped_for.get(&task.id).cloned();
        let due = match last {
            Some((id, at)) if id == pending_local_id => now.saturating_sub(at) >= SKIP_REPEAT_MS,
            _ => true,
        };
        if due {
            rt.skipped_for
                .insert(task.id.clone(), (pending_local_id.to_string(), now));
        }
        due
    };
    if !record {
        return Ok(Step::None);
    }
    let next = next_repeat_run_at(Some(slot), task.interval_ms.unwrap_or(0), now);
    if !state
        .store
        .skip_session_task_slot(&task.id, slot, next, now)
        .await?
    {
        // The person changed the schedule meanwhile: theirs stands.
        return Ok(Step::None);
    }
    state
        .store
        .insert_session_task_run(&NewSessionTaskRun {
            id: state.gen_id("run"),
            session_id: task.session_id.clone(),
            task_id: task.id.clone(),
            task_kind: task.kind.clone(),
            run_number: None,
            local_id: None,
            outcome: RUN_SKIPPED,
            scheduled_for: Some(slot),
            recorded_at: now,
            detail: Some(SKIP_PREVIOUS_WAITING.to_string()),
            preview: None,
        })
        .await?;
    changed(state, &task.session_id, &task.id, RUN_SKIPPED).await;
    Ok(Step::Skipped)
}

/// How the run row of a prompt the task sent ended.
async fn settle_run(
    state: &AppState,
    task: &SessionTaskRow,
    local_id: &str,
    outcome: &str,
    taken_at: Option<i64>,
    detail: Option<&str>,
) -> Result<(), StoreError> {
    let Some(run) = state
        .store
        .latest_session_task_run(&task.id, local_id)
        .await?
    else {
        return Ok(());
    };
    let _ = state
        .store
        .set_session_task_run_outcome(&run.id, outcome, taken_at, detail)
        .await;
    Ok(())
}

fn remember_flight(state: &AppState, session_id: &str, local_id: &str, started: bool) {
    runtime(state).in_flight.insert(
        session_id.to_string(),
        InFlight {
            local_id: local_id.to_string(),
            started,
        },
    );
}

/// Drop the session's active-turn placeholder when the runner never answered
/// it (no `turn.started` observed): the session counts as idle again.
async fn drop_placeholder(state: &AppState, session_id: &str) {
    let _gate = state.queue_gate.lock().await;
    {
        let mut guard = state.active_turns.write().await;
        if guard.get(session_id).is_some_and(|turn| !turn.started) {
            guard.remove(session_id);
        }
    }
    crate::queue::sync_active_turn(state, session_id).await;
}

/// Take the task's prompt back uncounted, so it is sent again when the task
/// is next due (or resumed).
async fn take_back(
    state: &AppState,
    task: &SessionTaskRow,
    session_id: &str,
    local_id: &str,
    next_run_at: Option<i64>,
    now: i64,
) -> Result<Step, StoreError> {
    cancel_prompt(state, task, session_id, local_id, next_run_at, now).await?;
    Ok(Step::Cancelled)
}

/// Take the task's prompt back uncounted. A prompt still in the queue is
/// pulled out of it; its message is stamped `cancelled` and its run row says
/// so.
async fn cancel_prompt(
    state: &AppState,
    task: &SessionTaskRow,
    session_id: &str,
    local_id: &str,
    next_run_at: Option<i64>,
    now: i64,
) -> Result<(), StoreError> {
    if state
        .store
        .delete_queued_prompt(session_id, local_id)
        .await?
    {
        emit(
            state,
            session_id,
            local_id,
            BerryEventPayload::PromptCancelled {
                client_message_id: Some(local_id.to_string()),
                local_id: Some(local_id.to_string()),
                reason: Some("task".to_string()),
            },
        )
        .await;
    }
    let _ = state
        .store
        .set_message_delivery_state(session_id, local_id, "cancelled")
        .await;
    if state
        .store
        .unsent_session_task_prompt(&task.id, local_id, next_run_at, now)
        .await?
    {
        settle_run(state, task, local_id, RUN_CANCELLED, None, None).await?;
        runtime(state).forget_prompt(session_id, local_id);
        changed(state, session_id, &task.id, RUN_CANCELLED).await;
    }
    Ok(())
}

/// What became of a task's unsettled prompt when a person pulls the task back
/// (pausing or deleting it): `none` when it has none, `taken` when the agent
/// got to it first (it stays counted), `cancelled` when it was waiting or
/// handed to a runner that never started on it, and `unconfirmed` when the
/// hub cannot tell whether a runner started on it.
pub async fn pull_back_prompt(
    state: &AppState,
    task: &SessionTaskRow,
    local_id: &str,
    now: i64,
) -> Result<&'static str, ApiError> {
    let session_id = task
        .pending_session_id
        .as_deref()
        .unwrap_or(task.session_id.as_str());
    let message = state
        .store
        .get_message(session_id, local_id)
        .await
        .map_err(ApiError::from_store)?;
    let Some(message) = message else {
        return Ok("none");
    };
    let started = {
        let rt = runtime(state);
        match rt.in_flight.get(session_id) {
            Some(flight) if flight.local_id == local_id => Some(flight.started),
            _ => None,
        }
    };
    let outcome = match message.delivery_state.as_str() {
        "cancelled" | "lost" => return Ok("cancelled"),
        "queued" => "cancelled",
        _ => match (started, crate::queue::active_turn(state, session_id).await) {
            // The runner started a turn on it, or reports one.
            (Some(true), _) => "taken",
            (_, Some(turn)) if turn.started => "taken",
            // Handed over, and the hub knows the runner never started on it.
            (Some(false), _) => {
                drop_placeholder(state, session_id).await;
                "cancelled"
            }
            // A placeholder the runner never answered.
            (None, Some(_)) => {
                drop_placeholder(state, session_id).await;
                "cancelled"
            }
            // Handed over before a restart, and nothing says whether it ran.
            (None, None) => "unconfirmed",
        },
    };
    if outcome == "taken" {
        return Ok("taken");
    }
    cancel_prompt(state, task, session_id, local_id, task.next_run_at, now)
        .await
        .map_err(ApiError::from_store)?;
    Ok(outcome)
}

/// A task's schedule changed by hand (resuming, running now): its refusals
/// and waits start over.
pub fn task_changed_by_hand(state: &AppState, task: &SessionTaskRow) {
    let mut rt = runtime(state);
    rt.refusals.remove(&task.id);
    rt.hand_only.remove(&task.id);
    if let Some(local_id) = &task.pending_local_id {
        rt.wakes.remove(local_id);
    }
}

/// Drop old run rows, hourly.
async fn prune(state: &AppState, now: i64) {
    let due = {
        let mut rt = runtime(state);
        let due = now.saturating_sub(rt.last_prune) >= PRUNE_EVERY_MS;
        if due {
            rt.last_prune = now;
        }
        due
    };
    if !due {
        return;
    }
    match state
        .store
        .prune_session_task_runs(RUN_RETENTION_ROWS, now)
        .await
    {
        Ok(0) => {}
        Ok(deleted) => tracing::info!(deleted, "session task run retention sweep"),
        Err(err) => tracing::warn!(error = %err, "session task run retention sweep failed"),
    }
}

/// Delete a task that is done (or whose session is gone). Its runs stay.
async fn finish(state: &AppState, task: &SessionTaskRow, reason: &str) -> Result<Step, StoreError> {
    state.store.delete_session_task(&task.id).await?;
    runtime(state).forget_task(&task.id);
    changed(state, &task.session_id, &task.id, reason).await;
    Ok(Step::Deleted)
}

/// The runner started a turn on the session: the task prompt it has out was
/// taken.
pub fn note_turn_started(state: &AppState, session_id: &str) {
    if let Some(flight) = runtime(state).in_flight.get_mut(session_id) {
        flight.started = true;
    }
}

/// Clear what is remembered about a task the person changed or deleted (its
/// unsettled prompts are read off the rows alone).
pub fn forget_task(state: &AppState, task_id: &str) {
    runtime(state).forget_task(task_id);
}

/// Append a hub event to the session's log and tell its subscribers.
async fn emit(state: &AppState, session_id: &str, local_id: &str, payload: BerryEventPayload) {
    let item = format!("{local_id}:{}", state.gen_id("tasks"));
    let event = crate::queue::build_hub_event(session_id, payload.type_name(), &item, payload);
    if let Err(err) = crate::queue::append_hub_event(state, session_id, event).await {
        tracing::warn!(error = %err, session_id = %session_id, "a session task event was not recorded");
    }
}

/// Tell the session's subscribers its tasks changed.
pub(crate) async fn changed(state: &AppState, session_id: &str, task_id: &str, reason: &str) {
    emit(
        state,
        session_id,
        task_id,
        BerryEventPayload::SessionTasksChanged {
            session_id: Some(session_id.to_string()),
            task_id: Some(task_id.to_string()),
            reason: Some(reason.to_string()),
        },
    )
    .await;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn task(kind: &str, run_count: i64, last_consumed_at: Option<i64>) -> SessionTaskRow {
        SessionTaskRow {
            id: "t1".into(),
            namespace: "default".into(),
            session_id: "s1".into(),
            kind: kind.into(),
            state: STATE_ACTIVE.into(),
            items: vec!["again".into()],
            interval_ms: Some(60_000),
            max_runs: None,
            run_count,
            next_run_at: Some(1_000_000),
            start_at: None,
            pending_local_id: None,
            pending_session_id: None,
            pending_since: None,
            last_run_at: None,
            last_consumed_at,
            last_error: None,
            waiting_reason: None,
            deadline_at: None,
            client_local_id: None,
            created_at: 0,
            updated_at: 0,
        }
    }

    #[test]
    fn a_repeat_task_keeps_to_its_grid_and_skips_what_it_missed() {
        let interval = 600_000;
        assert_eq!(next_repeat_run_at(Some(0), interval, 0), interval);
        // On time: the next slot.
        assert_eq!(next_repeat_run_at(Some(0), interval, 5), interval);
        // Exactly on a slot: the one after (strictly after now).
        assert_eq!(
            next_repeat_run_at(Some(0), interval, interval),
            2 * interval
        );
        // Late by a bit: the slot after the one just missed.
        assert_eq!(
            next_repeat_run_at(Some(0), interval, interval + 1),
            2 * interval
        );
        // Very late: the first slot not missed.
        assert_eq!(
            next_repeat_run_at(Some(0), interval, 3 * interval + 7),
            4 * interval
        );
        // No earlier slot: one interval from now.
        assert_eq!(next_repeat_run_at(None, interval, 5), interval + 5);
        // A slot still ahead stands as it is.
        assert_eq!(
            next_repeat_run_at(Some(2 * interval), interval, interval + 5),
            2 * interval
        );
        assert_eq!(
            next_repeat_run_at(Some(2 * interval), interval, 2 * interval - 1),
            2 * interval
        );
    }

    #[test]
    fn the_grace_is_two_intervals_but_never_under_thirty_minutes() {
        assert_eq!(grace_ms(Some(60_000)), GRACE_MIN_MS);
        assert_eq!(grace_ms(None), GRACE_MIN_MS);
        assert_eq!(grace_ms(Some(3_600_000)), 7_200_000);
    }

    #[test]
    fn a_resumed_task_runs_when_it_should() {
        let now = 10_000_000;
        // Nothing while one of its prompts is still out.
        let mut waiting = task(KIND_REPEAT, 3, None);
        waiting.pending_local_id = Some("berry-task:t1:4".into());
        assert_eq!(resume_run_at(&waiting, now), None);
        // Never ran: its start time, if still ahead.
        let fresh = task(KIND_REPEAT, 0, None);
        assert_eq!(resume_run_at(&fresh, now), Some(now));
        let mut later = fresh.clone();
        later.start_at = Some(now + 5_000);
        assert_eq!(resume_run_at(&later, now), Some(now + 5_000));
        // A queue task waits its interval after its last prompt was taken.
        let queue = task(KIND_QUEUE, 2, Some(now - 10_000));
        assert_eq!(resume_run_at(&queue, now), Some(now + 50_000));
        // A long-paused repeat task runs at once.
        assert_eq!(resume_run_at(&task(KIND_REPEAT, 5, None), now), Some(now));
    }

    #[test]
    fn a_paused_task_gets_no_schedule_back_when_its_prompt_settles() {
        let mut paused = task(KIND_REPEAT, 3, None);
        paused.state = "paused".into();
        assert_eq!(next_after_settle(&paused, 1_000_000), None);
        // Active: the slot still ahead stands; taken exactly on one, the next.
        assert_eq!(
            next_after_settle(&task(KIND_REPEAT, 3, None), 999_999),
            Some(1_000_000)
        );
        assert_eq!(
            next_after_settle(&task(KIND_REPEAT, 3, None), 1_000_000),
            Some(1_060_000)
        );
        // A queue task waits its interval from when the prompt was taken.
        assert_eq!(
            next_after_settle(&task(KIND_QUEUE, 3, None), 5_000),
            Some(65_000)
        );
    }

    #[test]
    fn refusals_go_down_by_what_stopped_them() {
        assert_eq!(refusal_code(Some(SESSION_ARCHIVED)), ERR_SESSION_ARCHIVED);
        assert_eq!(refusal_code(Some(MACHINE_OFFLINE)), ERR_MACHINE_OFFLINE);
        assert_eq!(refusal_code(Some(NO_MACHINE)), ERR_MACHINE_OFFLINE);
        assert_eq!(
            refusal_code(Some("agent_unsupported")),
            ERR_SESSION_UNAVAILABLE
        );
        assert_eq!(refusal_code(Some(ERR_SEND_FAILED)), ERR_SEND_FAILED);
        assert_eq!(refusal_code(None), ERR_SESSION_UNAVAILABLE);
    }

    #[test]
    fn task_input_is_checked_like_the_old_hub_did() {
        let ok = validate_task_input(None, Some(" hi "), None, 60_000, None, None).unwrap();
        assert_eq!(ok.kind, KIND_REPEAT);
        assert_eq!(ok.items, vec!["hi".to_string()]);

        let queue = validate_task_input(
            Some("queue"),
            None,
            Some(&["a".to_string(), "b".to_string()]),
            60_000,
            None,
            None,
        )
        .unwrap();
        assert_eq!(queue.items.len(), 2);

        let bad_kind = validate_task_input(Some("cron"), Some("x"), None, 60_000, None, None);
        assert_eq!(bad_kind.unwrap_err().code, "invalid_request");
        let too_fast = validate_task_input(None, Some("x"), None, 1_000, None, None);
        assert_eq!(too_fast.unwrap_err().code, "invalid_request");
        let blank = validate_task_input(None, Some("  "), None, 60_000, None, None);
        assert_eq!(blank.unwrap_err().code, "invalid_request");
        let none = validate_task_input(None, None, Some(&[]), 60_000, None, None);
        assert_eq!(none.unwrap_err().code, "invalid_request");
        let zero_max = validate_task_input(None, Some("x"), None, 60_000, Some(Some(0)), None);
        assert_eq!(zero_max.unwrap_err().code, "invalid_request");
        let many: Vec<String> = (0..51).map(|n| n.to_string()).collect();
        let too_many = validate_task_input(Some("queue"), None, Some(&many), 60_000, None, None);
        assert_eq!(too_many.unwrap_err().code, "too_many_items");
        // A repeat task keeps one prompt.
        let two = validate_task_input(
            Some("repeat"),
            None,
            Some(&["a".to_string(), "b".to_string()]),
            60_000,
            Some(None),
            None,
        )
        .unwrap();
        assert_eq!(two.items, vec!["a".to_string()]);
    }

    #[test]
    fn forgetting_a_task_drops_its_prompts_wakes() {
        let mut rt = TaskRuntime::default();
        rt.wakes.insert(
            "berry-task:t1:3".into(),
            Wake {
                attempts: 1,
                next_try: 0,
            },
        );
        rt.wakes.insert(
            "berry-task:t2:1".into(),
            Wake {
                attempts: 1,
                next_try: 0,
            },
        );
        rt.refusals.insert("t1".into(), (2, 0));
        rt.forget_task("t1");
        assert!(!rt.wakes.contains_key("berry-task:t1:3"));
        assert!(rt.wakes.contains_key("berry-task:t2:1"));
        assert!(!rt.refusals.contains_key("t1"));
    }

    #[test]
    fn a_client_id_is_checked_and_only_stands_for_a_task_still_waiting() {
        assert_eq!(validate_client_local_id(None).unwrap(), None);
        assert_eq!(
            validate_client_local_id(Some("c-1".into())).unwrap(),
            Some("c-1".to_string())
        );
        assert!(validate_client_local_id(Some(String::new())).is_err());
        assert!(validate_client_local_id(Some("x".repeat(129))).is_err());
        assert!(validate_client_local_id(Some("a\u{7f}b".into())).is_err());

        let mut scheduled = task(KIND_REPEAT, 0, None);
        scheduled.client_local_id = Some("c-1".into());
        scheduled.max_runs = Some(1);
        assert!(waiting_under_client_id(&scheduled, "c-1"));
        // Another id, a paused task, a run already out: none of them is it.
        assert!(!waiting_under_client_id(&scheduled, "c-2"));
        let mut paused = scheduled.clone();
        paused.state = berry_store::STATE_PAUSED.into();
        assert!(!waiting_under_client_id(&paused, "c-1"));
        let mut fired = scheduled.clone();
        fired.run_count = 1;
        assert!(!waiting_under_client_id(&fired, "c-1"));
        let mut prompt_out = scheduled.clone();
        prompt_out.pending_local_id = Some("berry-task:t1:1".into());
        assert!(!waiting_under_client_id(&prompt_out, "c-1"));
        // A loop task carries no client id.
        assert!(!waiting_under_client_id(&task(KIND_REPEAT, 0, None), "c-1"));
    }
}
