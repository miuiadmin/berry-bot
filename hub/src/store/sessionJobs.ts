import { randomUUID } from 'node:crypto'
import type { Database } from 'bun:sqlite'
import { ATTACHED_JOB_STALE_MS, isAttachedJobStale } from '@berry/protocol'
import type { AttachedJob, AttachedJobPatch, AttachedJobStatus, AttachedJobUpsert } from '@berry/protocol'

import type { StoredSessionJob } from './types'

/**
 * Per-session attached jobs (tiann/hapi#1404).
 *
 * Registration-first long-running work that outlives the agent process.
 * Hub is source of truth; list chrome reads the primary `running` job.
 */

type DbJobRow = {
    session_id: string
    job_key: string
    label: string
    status: string
    done: number | null
    total: number | null
    remaining: number | null
    unit: string | null
    detail: string | null
    run_id: string | null
    wake_on_terminal: number | null
    wake_prompt: string | null
    wake_emitted_run_id: string | null
    heartbeat_at: number
    started_at: number
    updated_at: number
}

const JOB_COLUMNS = `session_id, job_key, label, status, done, total, remaining, unit, detail, run_id, wake_on_terminal, wake_prompt, wake_emitted_run_id, heartbeat_at, started_at, updated_at`

function toStored(row: DbJobRow): StoredSessionJob {
    return {
        sessionId: row.session_id,
        key: row.job_key,
        label: row.label,
        status: row.status as AttachedJobStatus,
        done: row.done ?? undefined,
        total: row.total ?? undefined,
        remaining: row.remaining ?? undefined,
        unit: row.unit ?? undefined,
        detail: row.detail ?? undefined,
        runId: row.run_id ?? undefined,
        wakeOnTerminal: row.wake_on_terminal === 1,
        wakePrompt: row.wake_prompt ?? undefined,
        wakeEmittedRunId: row.wake_emitted_run_id ?? undefined,
        heartbeatAt: row.heartbeat_at,
        startedAt: row.started_at,
        updatedAt: row.updated_at
    }
}

export function toAttachedJob(job: StoredSessionJob): AttachedJob {
    return {
        key: job.key,
        label: job.label,
        status: job.status,
        ...(job.done !== undefined ? { done: job.done } : {}),
        ...(job.total !== undefined ? { total: job.total } : {}),
        ...(job.remaining !== undefined ? { remaining: job.remaining } : {}),
        ...(job.unit !== undefined ? { unit: job.unit } : {}),
        ...(job.detail !== undefined ? { detail: job.detail } : {}),
        ...(job.runId !== undefined ? { runId: job.runId } : {}),
        ...(job.wakeOnTerminal ? { wakeOnTerminal: true } : {}),
        ...(job.wakePrompt !== undefined ? { wakePrompt: job.wakePrompt } : {}),
        heartbeatAt: job.heartbeatAt,
        startedAt: job.startedAt,
        updatedAt: job.updatedAt
    }
}

export function listSessionJobs(db: Database, sessionId: string): StoredSessionJob[] {
    const rows = db.prepare(
        `SELECT ${JOB_COLUMNS}
         FROM session_jobs
         WHERE session_id = ?
         ORDER BY updated_at DESC, job_key ASC`
    ).all(sessionId) as DbJobRow[]
    return rows.map(toStored)
}

export function getSessionJob(
    db: Database,
    sessionId: string,
    jobKey: string
): StoredSessionJob | null {
    const row = db.prepare(
        `SELECT ${JOB_COLUMNS}
         FROM session_jobs
         WHERE session_id = ? AND job_key = ?`
    ).get(sessionId, jobKey) as DbJobRow | undefined
    return row ? toStored(row) : null
}

/**
 * Batch primary running jobs for session list enrichment.
 * Returns Map sessionId → AttachedJob.
 */
export function getPrimaryRunningJobsBySessionIds(
    db: Database,
    sessionIds: string[]
): Map<string, AttachedJob> {
    const result = new Map<string, AttachedJob>()
    if (sessionIds.length === 0) return result

    const placeholders = sessionIds.map(() => '?').join(', ')
    const rows = db.prepare(
        `SELECT ${JOB_COLUMNS}
         FROM session_jobs
         WHERE status = 'running' AND session_id IN (${placeholders})
         ORDER BY started_at ASC, job_key ASC`
    ).all(...sessionIds) as DbJobRow[]

    const now = Date.now()
    for (const row of rows) {
        const prior = result.get(row.session_id)
        if (!prior) {
            result.set(row.session_id, toAttachedJob(toStored(row)))
            continue
        }
        // Prefer the oldest reporting job, keeping the oldest stale record when none report.
        const primary = isAttachedJobStale(prior, now) && !isAttachedJobStale({ heartbeatAt: row.heartbeat_at }, now)
            ? toAttachedJob(toStored(row)) : prior
        primary.latestRunningHeartbeatAt = Math.max(prior.latestRunningHeartbeatAt ?? prior.heartbeatAt, row.heartbeat_at)
        result.set(row.session_id, primary)
    }
    return result
}

/**
 * The primary `running` job of each session that is still alive: its heartbeat
 * is inside `ATTACHED_JOB_STALE_MS`. A row whose supervisor died, whose
 * container was restarted or whose machine slept keeps `status='running'`
 * forever — its heartbeat stops — and such a row must not hold a session
 * against a restart or the idle sweep for the rest of the hub's run
 * (2026-12-11 audit: three paths read the raw status, the UI reads staleness).
 */
export function getPrimaryLiveRunningBySessionIds(
    db: Database,
    sessionIds: string[],
    now: number = Date.now()
): Map<string, AttachedJob> {
    const primary = getPrimaryRunningJobsBySessionIds(db, sessionIds)
    for (const [sessionId, job] of [...primary]) {
        if (!isAttachedJobStale({ heartbeatAt: job.latestRunningHeartbeatAt ?? job.heartbeatAt }, now)) continue
        // Keep the row visible, but not as a reason to leave the session alone:
        // the caller decides what to say about a job that is not there any more.
        primary.delete(sessionId)
    }
    return primary
}

/**
 * Why a meter that said `running` is `failed`: the supervisor that writes the
 * terminal status is gone, and it went without writing it.
 *
 * The status has to be one of the three the protocol knows
 * (`AttachedJobStatusSchema`), and `failed` is the one that says "this did not
 * end the way it was meant to". The row is settled without touching `run_id`:
 * a supervisor that turns out to be alive after all still holds the generation,
 * so its next heartbeat keeps the row and its terminal PATCH lands on top of
 * this one — a settlement that was wrong heals itself (2026-12-11 audit, I-1).
 */
export function staleSessionJobDetail(heartbeatAt: number, now: number = Date.now()): string {
    const minutes = Math.max(1, Math.round((now - heartbeatAt) / 60_000))
    return `its supervisor stopped reporting ${minutes} min ago`
}

export type SettleSessionJobResult =
    | { outcome: 'settled'; job: StoredSessionJob }
    | { outcome: 'not-running' }
    | { outcome: 'not-found' }

/**
 * Write the terminal status of a `running` row whose supervisor is gone.
 *
 * CAS on `heartbeat_at` (the value the caller read) and on `status = 'running'`,
 * so a supervisor that is still there — it heartbeats every five minutes —
 * makes this a no-op and keeps the row. `wake_on_terminal` goes to 0 in the same
 * statement: a terminal row with the opt-in set is one `claimSessionJobTerminalWake`
 * would deliver, which would resume the session and post a prompt for a job that
 * ended hours ago, inside the `end → resume` window of the very restart that is
 * ending it (2026-12-11 audit, I-5).
 *
 * `run_id` is deliberately not touched: a later late PATCH from the real
 * supervisor still matches its generation and takes the row over.
 */
export function settleSessionJob(
    db: Database,
    sessionId: string,
    jobKey: string,
    expectedHeartbeatAt: number,
    now: number = Date.now(),
    detail: string = staleSessionJobDetail(expectedHeartbeatAt, now)
): SettleSessionJobResult {
    const result = db.prepare(
        `UPDATE session_jobs SET
            status = 'failed',
            wake_on_terminal = 0,
            detail = ?,
            updated_at = ?
         WHERE session_id = ? AND job_key = ?
           AND status = 'running'
           AND heartbeat_at = ?`
    ).run(detail, now, sessionId, jobKey, expectedHeartbeatAt)

    if (result.changes > 0) {
        const job = getSessionJob(db, sessionId, jobKey)
        return job ? { outcome: 'settled', job } : { outcome: 'not-found' }
    }
    // Row gone, or it is not `running` any more, or it has reported since the caller looked.
    return getSessionJob(db, sessionId, jobKey) === null
        ? { outcome: 'not-found' }
        : { outcome: 'not-running' }
}

/**
 * Settle every stale `running` row of one session — the end of a session is
 * where its job meters are orphaned (the supervisor is a child of the process
 * that just ended). Only rows that already stopped reporting are taken: a
 * supervisor that outlived the session's process keeps its row until it does.
 */
export function settleStaleRunningJobsOfSession(
    db: Database,
    sessionId: string,
    now: number = Date.now()
): StoredSessionJob[] {
    const rows = db.prepare(
        `SELECT ${JOB_COLUMNS}
         FROM session_jobs
         WHERE session_id = ? AND status = 'running'`
    ).all(sessionId) as DbJobRow[]
    return settleStaleRows(db, rows, now)
}

/**
 * Settle every stale `running` row in the table: the hub-wide sweep, for the
 * session that never ends (a machine that slept, a hub started again while the
 * supervisor was gone). A hub that only settled on session end would never
 * reach that row at all (2026-12-11 audit, I-1).
 */
export function settleStaleRunningJobs(db: Database, now: number = Date.now()): StoredSessionJob[] {
    // The index on `(status, heartbeat_at)` is what keeps this from being a full
    // scan of a table that only ever grows (one row per `berry-bot job run`).
    const rows = db.prepare(
        `SELECT ${JOB_COLUMNS}
         FROM session_jobs
         WHERE status = 'running' AND heartbeat_at < ?`
    ).all(now - ATTACHED_JOB_STALE_MS) as DbJobRow[]
    return settleStaleRows(db, rows, now)
}

function settleStaleRows(db: Database, rows: DbJobRow[], now: number): StoredSessionJob[] {
    const settled: StoredSessionJob[] = []
    for (const row of rows) {
        // The same predicate the list and the plan read, so a row that is settled
        // here is exactly one they have already stopped counting as live.
        if (!isAttachedJobStale({ heartbeatAt: row.heartbeat_at }, now)) continue
        const result = settleSessionJob(db, row.session_id, row.job_key, row.heartbeat_at, now)
        if (result.outcome === 'settled') settled.push(result.job)
    }
    return settled
}

export type UpsertSessionJobResult =
    | { outcome: 'upserted'; job: StoredSessionJob }
    | { outcome: 'session-not-found' }
    /** Still reporting: the terminal write was kept out of the row. */
    | { outcome: 'live'; job: StoredSessionJob }

/**
 * What the caller said about the row it is writing, beyond the new values.
 *
 * A meter whose supervisor still reports is work in progress, not a record to
 * rewrite: its owner is writing the same row (heartbeats, then one terminal
 * status) and it cannot tell that a third party changed its mind. So a write
 * that would *end* such a row — `status` to `completed`/`failed` — is the one
 * act the hub refuses to take from a caller that cannot name the run it is
 * overwriting, and `allowLive` is how a caller that means it says so
 * (2026-12-11 audit, I-B).
 */
export type SessionJobWriteOptions = {
    /**
     * Write the live row anyway. The `PATCH`/`PUT` routes take this from
     * `?confirm=live` — the same word the `DELETE` route uses for the same act —
     * because an unconditional write here costs more than an erased record: the
     * terminal status schedules `wake_on_terminal` (the hub resumes the session
     * and posts a prompt *into* the running work), and the supervisor's next
     * heartbeat/PATCH fights the row back or writes over it.
     */
    allowLive?: boolean
}

/**
 * Whether this write would end a meter that is still reporting, from a caller
 * that did not say which run it owns.
 *
 * `status === undefined` is a heartbeat / progress write and never refused:
 * that is exactly what the supervisor does while the work runs. `running` is
 * not refused either — it is the state the row is already in. Being told *which*
 * generation is being written (`expectedRunId` on `PATCH`, `runId` on `PUT`) is
 * the supervisor's own proof: the hub mints that value for one run, the
 * supervisor stamps it on every heartbeat and on its terminal status, and a
 * different generation is already answered by `run-mismatch`. A caller without
 * it is somebody else, and needs `allowLive`.
 */
function refusesLiveStatusWrite(
    status: string | undefined,
    row: StoredSessionJob,
    namesCurrentRun: boolean,
    now: number,
    options: SessionJobWriteOptions
): boolean {
    if (options.allowLive === true) return false
    if (status === undefined || status === 'running') return false
    if (namesCurrentRun) return false
    return isLiveJob(row, now)
}

export function upsertSessionJob(
    db: Database,
    sessionId: string,
    jobKey: string,
    body: AttachedJobUpsert,
    now: number = Date.now(),
    options: SessionJobWriteOptions = {}
): UpsertSessionJobResult {
    const existing = getSessionJob(db, sessionId, jobKey)
    if (
        existing
        && refusesLiveStatusWrite(
            body.status,
            existing,
            // A PUT names the generation it is writing by sending it: `runId`
            // equal to the row's own. Omitting it preserves the existing
            // generation (a corrective upsert) but does not prove the caller is
            // the run that owns it — the supervisor always sends its own.
            body.runId !== undefined && body.runId === existing.runId,
            now,
            options
        )
    ) {
        return { outcome: 'live', job: existing }
    }
    // Hub clock only — never trust client heartbeatAt (skew / future-stamp stale chrome).
    const heartbeatAt = now
    // Every PUT gets a unique run generation when creating or when the client
    // supplies a new runId. Corrective PUTs without runId preserve the active
    // generation so an in-flight supervisor keeps fencing heartbeats/terminal.
    const runId = body.runId ?? existing?.runId ?? randomUUID()
    // Explicit startedAt wins (late-attach correction). A new supervised runId
    // without startedAt uses hub now (not the sticky prior generation clock).
    // Manual PUT without runId still preserves existing.startedAt when omitted.
    const startsNewSupervisedRun =
        body.runId !== undefined && body.runId !== existing?.runId
    const startedAt = body.startedAt !== undefined
        ? body.startedAt
        : (startsNewSupervisedRun ? now : (existing?.startedAt ?? now))
    const status = body.status ?? 'running'
    const wakeOnTerminal = body.wakeOnTerminal === true ? 1 : 0
    const wakePrompt = body.wakePrompt ?? null
    // New supervised generation clears prior wake claim so a reused key can wake again.
    const clearWakeClaim = startsNewSupervisedRun
    // The same question the read above asked, asked by the statement that
    // writes: a row that reported between the two (another writer holds no lock
    // here, and the hub stamps `heartbeat_at` from several call sites) must not
    // be ended by a caller that could not name it. `null` when the caller named
    // no generation at all.
    const namedGeneration = body.runId !== undefined && body.runId === existing?.runId
        ? body.runId
        : null

    let written: { changes: number }
    try {
        written = db.prepare(
            `INSERT INTO session_jobs (
                session_id, job_key, label, status, done, total, remaining, unit, detail,
                run_id, wake_on_terminal, wake_prompt, wake_emitted_run_id,
                heartbeat_at, started_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
             ON CONFLICT(session_id, job_key) DO UPDATE SET
                label = excluded.label,
                status = excluded.status,
                done = excluded.done,
                total = excluded.total,
                remaining = excluded.remaining,
                unit = excluded.unit,
                detail = excluded.detail,
                run_id = excluded.run_id,
                wake_on_terminal = excluded.wake_on_terminal,
                wake_prompt = excluded.wake_prompt,
                wake_emitted_run_id = CASE
                    WHEN ? THEN NULL
                    ELSE session_jobs.wake_emitted_run_id
                END,
                heartbeat_at = excluded.heartbeat_at,
                started_at = excluded.started_at,
                updated_at = excluded.updated_at
              WHERE ? = 1
                 OR ? = 'running'
                 OR session_jobs.status <> 'running'
                 OR session_jobs.heartbeat_at < ?
                 OR (? IS NOT NULL AND session_jobs.run_id = ?)`
        ).run(
            sessionId,
            jobKey,
            body.label,
            status,
            body.done ?? null,
            body.total ?? null,
            body.remaining ?? null,
            body.unit ?? null,
            body.detail ?? null,
            runId,
            wakeOnTerminal,
            wakePrompt,
            heartbeatAt,
            startedAt,
            now,
            clearWakeClaim ? 1 : 0,
            options.allowLive === true ? 1 : 0,
            status,
            now - ATTACHED_JOB_STALE_MS,
            namedGeneration,
            namedGeneration
        )
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (message.includes('FOREIGN KEY') || message.includes('foreign key')) {
            return { outcome: 'session-not-found' }
        }
        throw error
    }

    // The conflict clause declined the write (`WHERE` false), so nothing in the
    // row moved: it is a live meter this caller did not name. Hand back the row
    // it kept, so the route can say which job it would not end. An INSERT always
    // changes a row, so `changes = 0` here can only be that refusal.
    if (written.changes === 0 && existing) {
        const kept = getSessionJob(db, sessionId, jobKey)
        if (kept) return { outcome: 'live', job: kept }
    }
    const job = getSessionJob(db, sessionId, jobKey)
    if (!job) {
        return { outcome: 'session-not-found' }
    }
    return { outcome: 'upserted', job }
}

export type PatchSessionJobResult =
    | { outcome: 'patched'; job: StoredSessionJob }
    /** Still reporting: the status write was kept out of the row. */
    | { outcome: 'live'; job: StoredSessionJob }
    | { outcome: 'not-found' }
    | { outcome: 'run-mismatch' }

export function patchSessionJob(
    db: Database,
    sessionId: string,
    jobKey: string,
    patch: AttachedJobPatch,
    now: number = Date.now(),
    options: SessionJobWriteOptions = {}
): PatchSessionJobResult {
    const existing = getSessionJob(db, sessionId, jobKey)
    if (!existing) return { outcome: 'not-found' }

    if (
        patch.expectedRunId !== undefined
        && existing.runId !== patch.expectedRunId
    ) {
        return { outcome: 'run-mismatch' }
    }

    // What the supervisor does after the child exits: `{status, expectedRunId}`.
    // That write is the one that must keep landing (it is how a meter goes
    // terminal and how an opted-in wake fires), which is why naming the current
    // generation lifts the guard — while the same write from a caller that does
    // not hold the generation is the one this refuses.
    const namesCurrentRun = patch.expectedRunId !== undefined && existing.runId === patch.expectedRunId
    if (refusesLiveStatusWrite(patch.status, existing, namesCurrentRun, now, options)) {
        return { outcome: 'live', job: existing }
    }

    const next: StoredSessionJob = {
        ...existing,
        label: patch.label ?? existing.label,
        status: patch.status ?? existing.status,
        done: patch.done === null ? undefined : (patch.done ?? existing.done),
        total: patch.total === null ? undefined : (patch.total ?? existing.total),
        remaining: patch.remaining === null ? undefined : (patch.remaining ?? existing.remaining),
        unit: patch.unit === null ? undefined : (patch.unit ?? existing.unit),
        detail: patch.detail === null ? undefined : (patch.detail ?? existing.detail),
        wakeOnTerminal: patch.wakeOnTerminal ?? existing.wakeOnTerminal,
        wakePrompt: patch.wakePrompt === null
            ? undefined
            : (patch.wakePrompt ?? existing.wakePrompt),
        heartbeatAt: now,
        updatedAt: now
    }

    // CAS in SQL too so a concurrent PUT cannot lose the race after the JS check —
    // and the liveness question is asked by the same statement, so a row that
    // started reporting between the read and this write is not ended by a caller
    // that could not name it (`WHERE` false → nothing written).
    const result = db.prepare(
        `UPDATE session_jobs SET
            label = ?, status = ?, done = ?, total = ?, remaining = ?, unit = ?, detail = ?,
            wake_on_terminal = ?, wake_prompt = ?,
            heartbeat_at = ?, updated_at = ?
         WHERE session_id = ? AND job_key = ?
           AND (? IS NULL OR run_id = ?)
           AND (
                ? = 1
             OR ? IS NULL
             OR ? = 'running'
             OR status <> 'running'
             OR heartbeat_at < ?
             OR (? IS NOT NULL AND run_id = ?)
           )`
    ).run(
        next.label,
        next.status,
        next.done ?? null,
        next.total ?? null,
        next.remaining ?? null,
        next.unit ?? null,
        next.detail ?? null,
        next.wakeOnTerminal ? 1 : 0,
        next.wakePrompt ?? null,
        next.heartbeatAt,
        next.updatedAt,
        sessionId,
        jobKey,
        patch.expectedRunId ?? null,
        patch.expectedRunId ?? null,
        options.allowLive === true ? 1 : 0,
        patch.status ?? null,
        patch.status ?? null,
        now - ATTACHED_JOB_STALE_MS,
        namesCurrentRun ? (patch.expectedRunId ?? null) : null,
        namesCurrentRun ? (patch.expectedRunId ?? null) : null
    )

    if (result.changes === 0) {
        // Row vanished or run_id raced; distinguish for callers.
        const still = getSessionJob(db, sessionId, jobKey)
        if (!still) return { outcome: 'not-found' }
        if (
            patch.expectedRunId !== undefined
            && still.runId !== patch.expectedRunId
        ) {
            return { outcome: 'run-mismatch' }
        }
        // Still ours and not written: it reported while this call was deciding, so
        // the write it would have accepted a moment ago is the one the guard now
        // refuses. Answer with that row rather than "not found".
        if (refusesLiveStatusWrite(patch.status, still, namesCurrentRun, now, options)) {
            return { outcome: 'live', job: still }
        }
        return { outcome: 'not-found' }
    }

    const job = getSessionJob(db, sessionId, jobKey)
    if (!job) return { outcome: 'not-found' }
    return { outcome: 'patched', job }
}

/** Run-scoped claim id for one-shot terminal wake (#1489). */
export function sessionJobTerminalWakeClaimId(job: StoredSessionJob): string {
    return job.runId ?? `norun:${job.startedAt}`
}

/** Provisional in-flight marker written before resume/send; delivered marker is bare claimId. */
export function sessionJobTerminalWakePendingId(claimId: string): string {
    return `pending:${claimId}`
}

export function isSessionJobTerminalWakeDelivered(
    wakeEmittedRunId: string | undefined,
    claimId: string
): boolean {
    return wakeEmittedRunId === claimId
}

/**
 * Atomically claim a one-shot terminal wake for this run (#1489).
 * Returns the job when this caller owns the wake; null if already delivered,
 * another delivery is in flight, opt-in is off, status is non-terminal, or missing.
 *
 * Persists a `pending:<claimId>` marker (not the bare claimId) so hub restart can
 * reclaim via {@link clearAbandonedProvisionalWakeClaims}. Delivery must call
 * {@link markSessionJobTerminalWakeDelivered} after send, or
 * {@link releaseSessionJobTerminalWake} on definite pre-delivery failures.
 */
export function claimSessionJobTerminalWake(
    db: Database,
    sessionId: string,
    jobKey: string
): StoredSessionJob | null {
    const existing = getSessionJob(db, sessionId, jobKey)
    if (!existing) return null
    if (!existing.wakeOnTerminal) return null
    if (existing.status !== 'completed' && existing.status !== 'failed') return null
    const claimId = sessionJobTerminalWakeClaimId(existing)
    if (isSessionJobTerminalWakeDelivered(existing.wakeEmittedRunId, claimId)) return null
    // In-flight provisional claim (this or another run) blocks until release/clearAbandoned.
    if (existing.wakeEmittedRunId?.startsWith('pending:')) return null
    const pendingId = sessionJobTerminalWakePendingId(claimId)

    const result = db.prepare(
        `UPDATE session_jobs SET wake_emitted_run_id = ?
         WHERE session_id = ? AND job_key = ?
           AND wake_on_terminal = 1
           AND status IN ('completed', 'failed')
           AND wake_emitted_run_id IS NULL`
    ).run(pendingId, sessionId, jobKey)

    if (result.changes === 0) return null
    return getSessionJob(db, sessionId, jobKey)
}

/**
 * Drop a provisional wake claim so delivery can retry after recovery
 * (runner offline, resume timeout, send failure). Only clears the
 * `pending:<claimId>` marker — a delivered bare claimId is left alone.
 */
export function releaseSessionJobTerminalWake(
    db: Database,
    sessionId: string,
    jobKey: string,
    expectedClaimId: string
): boolean {
    const pendingId = sessionJobTerminalWakePendingId(expectedClaimId)
    const result = db.prepare(
        `UPDATE session_jobs SET wake_emitted_run_id = NULL
         WHERE session_id = ? AND job_key = ?
           AND wake_emitted_run_id = ?`
    ).run(sessionId, jobKey, pendingId)
    return result.changes > 0
}

/**
 * Persist durable delivery after the wake prompt is stored. Only advances
 * `pending:<claimId>` → bare `claimId`.
 */
export function markSessionJobTerminalWakeDelivered(
    db: Database,
    sessionId: string,
    jobKey: string,
    claimId: string
): boolean {
    const pendingId = sessionJobTerminalWakePendingId(claimId)
    const result = db.prepare(
        `UPDATE session_jobs SET wake_emitted_run_id = ?
         WHERE session_id = ? AND job_key = ?
           AND wake_emitted_run_id = ?`
    ).run(claimId, sessionId, jobKey, pendingId)
    return result.changes > 0
}

/**
 * Hub restart / recovery: clear abandoned in-flight markers so
 * {@link listPendingTerminalWakes} can reclaim them. Delivered bare claimIds stay.
 */
export function clearAbandonedProvisionalWakeClaims(db: Database): number {
    const result = db.prepare(
        `UPDATE session_jobs SET wake_emitted_run_id = NULL
         WHERE wake_emitted_run_id LIKE 'pending:%'`
    ).run()
    return result.changes
}

/**
 * Opted-in terminal jobs whose wake has not been durably delivered for the
 * current run. Provisional `pending:*` rows are included (caller should clear
 * abandoned markers first on hub start).
 */
export function listPendingTerminalWakes(db: Database): StoredSessionJob[] {
    const rows = db.prepare(
        `SELECT ${JOB_COLUMNS}
         FROM session_jobs
         WHERE wake_on_terminal = 1
           AND status IN ('completed', 'failed')
           AND (
             wake_emitted_run_id IS NULL
             OR wake_emitted_run_id LIKE 'pending:%'
             OR wake_emitted_run_id != COALESCE(run_id, 'norun:' || CAST(started_at AS TEXT))
           )
         ORDER BY updated_at ASC, job_key ASC`
    ).all() as DbJobRow[]
    return rows.map(toStored)
}

export type DeleteSessionJobResult =
    | { outcome: 'deleted'; job: StoredSessionJob }
    /** Still reporting: kept, unless the caller explicitly confirmed it. */
    | { outcome: 'live'; job: StoredSessionJob }
    | { outcome: 'not-found' }
    | { outcome: 'run-mismatch' }

export type DeleteSessionJobOptions = {
    /**
     * Remove a row whose heartbeat is still inside `ATTACHED_JOB_STALE_MS`.
     *
     * Only a caller that named the exact record may set this (the `DELETE` route
     * takes it from `?confirm=live`), because a live meter is the record of work
     * in progress: its supervisor cannot tell that its row is gone — it keeps
     * PATCHing a 404 until it dies — so an unconditional delete loses the only
     * trace of the work as well as the work's meter
     * (2026-12-11 audit, I-A).
     */
    allowLive?: boolean
    /** The clock the liveness question is asked against (tests pass it). */
    now?: number
}

/**
 * A `running` row whose supervisor is still reporting.
 *
 * The same predicate the list, the plan and `sessions.deleteSession` read
 * (`isAttachedJobStale`): one answer to "is this meter alive", asked the same way
 * everywhere — a row whose heartbeat stopped is a zombie whose supervisor will
 * never write the terminal status that would let the row go, and it is not work.
 */
function isLiveJob(job: StoredSessionJob, now: number): boolean {
    return job.status === 'running' && !isAttachedJobStale({ heartbeatAt: job.heartbeatAt }, now)
}

export function deleteSessionJob(
    db: Database,
    sessionId: string,
    jobKey: string,
    expectedRunId?: string,
    options: DeleteSessionJobOptions = {}
): DeleteSessionJobResult {
    const now = options.now ?? Date.now()
    const existing = getSessionJob(db, sessionId, jobKey)
    if (!existing) return { outcome: 'not-found' }
    if (
        expectedRunId !== undefined
        && existing.runId !== expectedRunId
    ) {
        return { outcome: 'run-mismatch' }
    }
    if (isLiveJob(existing, now) && options.allowLive !== true) {
        return { outcome: 'live', job: existing }
    }

    // The read above is not the guard: a supervisor heartbeats every few minutes
    // and `DELETE` does not stop it. The statement asks the same question again,
    // so a row that reported between the read and the write is kept — the CAS on
    // `run_id` alone would remove the meter of a run that had just come alive.
    const result = db.prepare(
        `DELETE FROM session_jobs
         WHERE session_id = ? AND job_key = ?
           AND (? IS NULL OR run_id = ?)
           AND (? = 1 OR status <> 'running' OR heartbeat_at < ?)`
    ).run(
        sessionId,
        jobKey,
        expectedRunId ?? null,
        expectedRunId ?? null,
        options.allowLive === true ? 1 : 0,
        now - ATTACHED_JOB_STALE_MS
    )

    if (result.changes === 0) {
        const still = getSessionJob(db, sessionId, jobKey)
        // Gone: another writer got there first, or it never was ours.
        if (!still) return { outcome: 'not-found' }
        if (
            expectedRunId !== undefined
            && still.runId !== expectedRunId
        ) {
            return { outcome: 'run-mismatch' }
        }
        // Still ours and not removed: it reported while this call was deciding,
        // and the caller is looking at a record that no longer matches. (Any
        // other way of landing here needs a row re-created between the two
        // statements with the same generation, which no path in the hub does.)
        return isLiveJob(still, now)
            ? { outcome: 'live', job: still }
            : { outcome: 'not-found' }
    }
    return { outcome: 'deleted', job: existing }
}

export type SessionJobKeyRedirect = {
    fromKey: string
    toKey: string
}

export type TransferSessionJobsResult = {
    moved: number
    collided: number
    /** Source keys remapped on the target so two live supervisors stay isolated. */
    keyRedirects: SessionJobKeyRedirect[]
}

const JOB_KEY_MAX = 128

/** Allocate `base.<fromShort>` (then `.N`) that fits JOB_KEY_MAX and is free on target. */
export function allocateRemappedJobKey(
    db: Database,
    toSessionId: string,
    fromSessionId: string,
    fromKey: string
): string {
    const short = fromSessionId.replace(/-/g, '').slice(0, 8) || 'src'
    const suffix0 = `.${short}`
    const base = fromKey.slice(0, Math.max(1, JOB_KEY_MAX - suffix0.length))
    let candidate = `${base}${suffix0}`
    let n = 0
    while (getSessionJob(db, toSessionId, candidate)) {
        n += 1
        const suffix = `.${short}.${n}`
        candidate = `${fromKey.slice(0, Math.max(1, JOB_KEY_MAX - suffix.length))}${suffix}`
    }
    return candidate
}

/**
 * Re-point jobs during session merge (same contract as scratchlist transfer).
 * Call BEFORE deleteSession so CASCADE does not race the move.
 */
export function transferSessionJobs(
    db: Database,
    fromSessionId: string,
    toSessionId: string
): TransferSessionJobsResult {
    if (fromSessionId === toSessionId) {
        return { moved: 0, collided: 0, keyRedirects: [] }
    }
    const rows = listSessionJobs(db, fromSessionId)
    let moved = 0
    let collided = 0
    const keyRedirects: SessionJobKeyRedirect[] = []

    for (const job of rows) {
        const existing = getSessionJob(db, toSessionId, job.key)
        if (existing) {
            const sourceRunning = job.status === 'running'
            const targetRunning = existing.status === 'running'
            // Two live supervisors still PATCH the pre-merge key via session
            // redirect. Collapsing them would let the loser terminal-mark the
            // winner — keep both under distinct keys and record a key remap.
            if (sourceRunning && targetRunning) {
                const toKey = allocateRemappedJobKey(db, toSessionId, fromSessionId, job.key)
                db.prepare(
                    `UPDATE session_jobs SET session_id = ?, job_key = ?
                     WHERE session_id = ? AND job_key = ?`
                ).run(toSessionId, toKey, fromSessionId, job.key)
                keyRedirects.push({ fromKey: job.key, toKey })
                moved += 1
                collided += 1
                continue
            }
            // Prefer a live source over a terminal target. When both are
            // terminal (incl. completed vs failed), prefer the newer updatedAt.
            const sourceWins =
                (sourceRunning && !targetRunning)
                || (!sourceRunning && !targetRunning && job.updatedAt > existing.updatedAt)
            if (sourceWins) {
                db.prepare('DELETE FROM session_jobs WHERE session_id = ? AND job_key = ?')
                    .run(toSessionId, job.key)
                db.prepare(
                    `UPDATE session_jobs SET session_id = ?
                     WHERE session_id = ? AND job_key = ?`
                ).run(toSessionId, fromSessionId, job.key)
                // Identity map so a later B→C remap can compose A→…→remapped key
                // instead of leaving A pointed at C's unrelated same-key job.
                keyRedirects.push({ fromKey: job.key, toKey: job.key })
                moved += 1
            } else {
                db.prepare('DELETE FROM session_jobs WHERE session_id = ? AND job_key = ?')
                    .run(fromSessionId, job.key)
            }
            collided += 1
            continue
        }
        db.prepare(
            `UPDATE session_jobs SET session_id = ?
             WHERE session_id = ? AND job_key = ?`
        ).run(toSessionId, fromSessionId, job.key)
        // No collision: still record identity so A→B→C chains compose when a
        // later merge remaps the key (Berry Bot Major on #1424).
        keyRedirects.push({ fromKey: job.key, toKey: job.key })
        moved += 1
    }

    return { moved, collided, keyRedirects }
}
