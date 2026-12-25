import { waitBlocks, waitFor, type Wait } from '@berry/protocol/wait'
import { waitUntilSessionActive } from './sessionJobWake'

/**
 * Resumes a session so the hub can deliver to it (mature scheduled
 * messages, session tasks). Mirrors the ordering of the job-complete wake
 * (#1489): resume → wait until active → let the caller send.
 *
 * One attempt per session at a time, and a doubling backoff after a failed
 * one, so a machine that is asleep or offline costs one cheap resume
 * rejection per interval instead of one per scheduler tick. At most
 * `SESSION_WAKE_MAX_CONCURRENT_RESUMES` resumes run in the whole hub at
 * once — counting the ones a run of session restarts is making
 * (`reservedResumes`) — and a wake that finds the budget spent is deferred,
 * not attempted.
 *
 * An archived session is never resumed here: the wake is refused with
 * `session_archived` before `resumeSession` is called, because resuming
 * would un-archive it and spend tokens with nobody watching.
 */

/** Session resumes the hub runs at once, across every wake caller. */
export const SESSION_WAKE_MAX_CONCURRENT_RESUMES = 3

export type WakeableSession = {
    id: string
    namespace: string
    active: boolean
    archived: boolean
    /** The owner stopped this session (manual stop fence): a wake never resumes it, only a hand does. */
    stopped?: boolean
    /**
     * Archived because its process crashed: nobody chose to put this session away. Not resumed here either —
     * what crashed once may crash again, with nobody watching — but it is not an archive its owner made, so a
     * prompt waiting on it is not waited on forever (`SessionTaskRunner`), as one on a session its owner
     * archived is.
     */
    crashed?: boolean
}

export type SessionWakeResumeResult =
    | { type: 'success'; sessionId: string }
    | { type: 'error'; code: string; message: string }

export type SessionWakeFailure = { code: string; message: string }

/**
 * - `active`: the session is running; a prompt can be sent now.
 * - `refused`: a resume was attempted and did not get the session running; `failure` says why.
 * - `deferred`: nothing was attempted now (the backoff has not elapsed, or the hub's resume budget is spent).
 */
export type SessionWakeResult =
    | { type: 'active' }
    | { type: 'refused'; failure: SessionWakeFailure }
    | { type: 'deferred' }

export type SessionWakeGateDeps = {
    getSession: (sessionId: string) => WakeableSession | null
    resumeSession: (sessionId: string, namespace: string) => Promise<SessionWakeResumeResult>
    now?: () => number
    sleep?: (ms: number) => Promise<void>
    /** How long a resumed session has to report active before the attempt counts as failed. */
    activeTimeoutMs?: number
    /** Retry delay after a failed attempt: `min(base * 2^(failures - 1), max)`. */
    baseBackoffMs?: number
    maxBackoffMs?: number
    /** Resumes allowed at once across the hub. */
    maxConcurrentResumes?: number
    /**
     * Resumes *other* paths are running right now — a run of session restarts
     * (`restartRunActive`), which ends a process and starts another on the same
     * runners this gate resumes on. Counted against the same budget: a machine
     * asked for two restarts and three wakes at once starts five processes in
     * the window one 29-second budget is sized for, which is how half a batch
     * fails (2026-12-11 audit, R10).
     */
    reservedResumes?: () => number
    log?: (message: string, detail: Record<string, unknown>) => void
}

export class SessionWakeGate {
    private readonly inFlight = new Map<string, Promise<SessionWakeResult>>()
    /** One `Wait` per session: a wake that failed is deferred until its backoff ends (`shared/src/wait.ts`). */
    private readonly backoff = new Map<string, Wait>()
    private readonly failures = new Map<string, number>()
    private readonly lastFailureBySession = new Map<string, SessionWakeFailure>()
    /** Requested id → id the resume rotated it to; the requested row no longer exists. */
    private readonly rotatedTo = new Map<string, string>()
    private resumesInFlight = 0

    constructor(private readonly deps: SessionWakeGateDeps) {}

    /** Resolves `active` once the session is running, or says why it is not. */
    wake(sessionId: string): Promise<SessionWakeResult> {
        const running = this.inFlight.get(sessionId)
        if (running) return running
        const attempt = this.attempt(sessionId).finally(() => {
            this.inFlight.delete(sessionId)
        })
        this.inFlight.set(sessionId, attempt)
        return attempt
    }

    /** Why the most recent attempt for this session failed, if it did. */
    lastFailure(sessionId: string): SessionWakeFailure | undefined {
        return this.lastFailureBySession.get(sessionId)
            ?? this.lastFailureBySession.get(this.rotatedTo.get(sessionId) ?? '')
    }

    /** Drop retry state for a session that no longer exists. */
    forget(sessionId: string): void {
        this.backoff.delete(sessionId)
        this.failures.delete(sessionId)
        this.lastFailureBySession.delete(sessionId)
    }

    /** A successful wake: the requested id and the one it may have rotated to start clean. */
    private clear(sessionId: string): void {
        const rotated = this.rotatedTo.get(sessionId)
        this.rotatedTo.delete(sessionId)
        this.forget(sessionId)
        if (rotated !== undefined) this.forget(rotated)
    }

    private fail(sessionId: string, code: string, message: string): SessionWakeResult {
        const count = (this.failures.get(sessionId) ?? 0) + 1
        this.failures.set(sessionId, count)
        const base = this.deps.baseBackoffMs ?? 15_000
        const max = this.deps.maxBackoffMs ?? 60_000
        this.backoff.set(sessionId, waitFor('wake:backoff', Math.min(base * 2 ** (count - 1), max), this.now(), 'retry'))
        const previous = this.lastFailureBySession.get(sessionId)
        const failure = { code, message }
        this.lastFailureBySession.set(sessionId, failure)
        // A sleeping machine fails the same way for hours; say it once per code.
        if (previous?.code !== code) {
            this.deps.log?.('[session-wake] resume deferred', { sessionId, code, message })
        }
        return { type: 'refused', failure }
    }

    private now(): number {
        return this.deps.now?.() ?? Date.now()
    }

    private async attempt(sessionId: string): Promise<SessionWakeResult> {
        const session = this.deps.getSession(sessionId)
        if (!session) {
            // A session that is not there is backed off like any other refusal: an unresolvable row used to be asked
            // about on every 5s tick, silently, for hours (2026-12-22 review).
            return this.fail(sessionId, 'session_not_found', 'Session not found')
        }
        if (session.active) {
            this.clear(sessionId)
            return { type: 'active' }
        }
        if (session.archived) {
            return this.fail(sessionId, 'session_archived', session.crashed === true
                ? 'The session process crashed; the session is archived until it is reopened'
                : 'Session is archived')
        }
        // Before the queue, not only before the resume: a session its owner stopped is not one a
        // wake spends a spawn on, and the answer is re-read every attempt, so a hand that opens
        // the session again lets the next wake through.
        if (session.stopped === true) {
            return this.fail(sessionId, 'user_stopped', 'Session was stopped by its owner')
        }
        if (waitBlocks(this.backoff.get(sessionId), this.now())) return { type: 'deferred' }
        // One budget for every process this hub starts by resuming: what this gate is running, plus what a run of
        // restarts is (it passes itself in as `reservedResumes`).
        const budget = this.deps.maxConcurrentResumes ?? SESSION_WAKE_MAX_CONCURRENT_RESUMES
        if (this.resumesInFlight + (this.deps.reservedResumes?.() ?? 0) >= budget) {
            return { type: 'deferred' }
        }

        let result: SessionWakeResumeResult
        this.resumesInFlight += 1
        try {
            result = await this.deps.resumeSession(sessionId, session.namespace)
        } catch (error) {
            result = {
                type: 'error',
                code: 'resume_failed',
                message: error instanceof Error ? error.message : String(error)
            }
        }
        // A resume may rotate the session id (the row is merged into the one
        // the runner spawned). From here on everything is about that row.
        const targetId = result.type === 'success' ? result.sessionId : sessionId
        if (targetId !== sessionId) this.rotatedTo.set(sessionId, targetId)
        try {
            if (result.type !== 'success') {
                return this.fail(targetId, result.code, result.message)
            }
            const becameActive = await waitUntilSessionActive({
                getActive: () => this.deps.getSession(targetId)?.active === true,
                sleep: this.deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
                now: this.now.bind(this),
                timeoutMs: this.deps.activeTimeoutMs ?? 30_000,
                pollMs: 250
            })
            if (!becameActive) {
                return this.fail(targetId, 'resume_failed', 'Session did not become active')
            }
            this.clear(sessionId)
            return { type: 'active' }
        } finally {
            this.resumesInFlight -= 1
        }
    }
}
