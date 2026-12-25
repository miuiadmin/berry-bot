import {
    buildSessionTaskMessageLocalId,
    nextRepeatRunAt,
    SESSION_TASK_MESSAGE_LOCAL_ID_PREFIX,
    type SessionTaskErrorCode
} from '@berry/protocol'
import type { Store } from '../store'
import {
    graceDeadlineAt,
    SESSION_TASK_RUN_RETENTION_MS,
    sessionTaskRunPreview,
    type StoredSessionTask
} from '../store/sessionTasks'
import { waitBlocks, waitFor, waitUntil, type Wait } from '@berry/protocol/wait'
import type { SessionWakeResult, WakeableSession } from './sessionWakeGate'

/**
 * Drives session tasks on the hub's 5s tick.
 *
 * At most one deliverable prompt per task is outstanding at a time:
 *
 * - `deliver` inserts the task's next prompt and records its localId.
 * - `settle` runs once the CLI acknowledges taking that prompt, and moves the
 *   task on: a `queue` task schedules its next prompt `intervalMs` after the
 *   acknowledgement, a `repeat` task stays on its fixed grid.
 *
 * A `repeat` task that comes due while its previous prompt is still waiting
 * skips that slot, so a busy agent never has a second prompt stacked on it.
 * A prior indeterminate message cannot be replayed automatically. Only positive
 * evidence of subsequent idle allows the next independent repeat slot.
 * The first skipped slot of a prompt is one line in the history, then at
 * most one an hour for as long as that prompt keeps waiting; every skipped
 * slot is announced (`session-tasks-changed`), since the next run moves.
 *
 * Every run leaves a line in the run history (`session_task_runs`): a prompt
 * sent (stamped when the agent takes it, or flipped to `cancelled`), a slot
 * skipped, or a run that could not go out.
 */

/** Times the hub wakes a session for one pending prompt before it stops and reports `prompt_not_taken`. */
export const SESSION_TASK_MAX_PENDING_WAKE_ATTEMPTS = 3
/** How often run-history rows past the retention age are deleted. */
export const SESSION_TASK_RUN_PRUNE_INTERVAL_MS = 60 * 60 * 1000
/**
 * How often a skipped slot is written to the history again while the same
 * prompt keeps waiting: the first skipped slot always is, then at most one
 * an hour (an overnight outage on a one-minute task would otherwise fill
 * the history with skipped lines).
 */
export const SESSION_TASK_SKIP_REPEAT_MS = 60 * 60 * 1000

export type SessionTaskRunnerDeps = {
    store: Pick<Store, 'sessionTasks' | 'messages' | 'resolveMessageTarget'>
    getSession: (sessionId: string) => WakeableSession | null
    /** Resume the session if it is not active; the result says whether it is running now, and if not, why. */
    wake: (sessionId: string) => Promise<SessionWakeResult>
    /** The engine calls accept inside the transaction inserting a new message. */
    sendMessage: (sessionId: string, payload: { text: string; localId: string }, accept: () => void) => Promise<unknown>
    /**
     * Remove a prompt the runner inserted but the task no longer counts (it
     * was deleted or paused while the insert was under way). The task says
     * which run the prompt is, so the hub can go on asking about it when no
     * CLI confirms that it dropped its copy.
     */
    cancelMessage: (sessionId: string, localId: string, task: StoredSessionTask) => Promise<void>
    /**
     * Take back the waiting prompt of a task whose session process crashed, and pause the task with the reason
     * (see `closeCrashedPrompt`). The engine does it the way the owner pausing the task does, follow-ups included.
     */
    abandonPrompt?: (task: StoredSessionTask) => Promise<void>
    /**
     * Whether an earlier copy of the prompt a run would send is still
     * unaccounted for (cancelled while no CLI could confirm it): that run
     * waits until it is. Sending it would hand the CLI a second copy under
     * the same localId, and the ask about the first would drop them both.
     */
    promptHeld?: (localId: string) => boolean
    /**
     * The session's agent has a turn open (it is at work, or waiting on a person's answer inside the turn). A prompt
     * queued behind it is waiting its turn, which is not the prompt going untaken.
     */
    turnOpen?: (sessionId: string) => boolean
    /** Positive evidence of a quiescent turn after the old prompt. Never inferred from elapsed time. */
    observe?: (sessionId: string, localId: string | undefined, info: Omit<import('@berry/protocol/observation').ObservationEvent, 'id'|'at'|'trace'>) => void
    canAdvanceIndeterminate?: (sessionId: string, localId: string, nextLocalId?: string) => boolean
    onTasksChanged: (sessionId: string) => void
    now?: () => number
    /** How long to wait before retrying a run whose send threw. */
    retryDelayMs?: number
    /** The grace an unaccounted prompt holds its task (defaults to `advanceGraceFor(task.intervalMs)`). */
    advanceGraceMs?: number
    /** Told which rows the clock settled, so the clients hear it as a verdict rather than infer nothing happened. */
    onDeliveryLost?: (sessionId: string, localIds: string[]) => void
    pruneIntervalMs?: number
    log?: (message: string, detail: Record<string, unknown>) => void
}

/**
 * The task error that a wake failure leaves on a task. Everything that says
 * the session could not be resumed is `session_unavailable`; `send_failed`
 * is kept for a run whose insert threw (see `run`). The engine reads the
 * same classification to tell a user about a scheduled message whose
 * session will not resume (`SyncEngine.reportUnresumableScheduledMessages`).
 */
export function taskErrorCodeFor(wakeCode: string): SessionTaskErrorCode {
    switch (wakeCode) {
        case 'no_machine_online':
            return 'machine_offline'
        case 'session_archived':
            return 'session_archived'
        case 'user_stopped':
            // Only a hand reopens a session its owner stopped. Saying "retrying" here was a promise nothing could keep:
            // the loop re-armed every interval and said it again, for as long as the stop stood (2026-12-16).
            return 'session_stopped'
        case 'resume_unavailable':
        case 'resume_failed':
        case 'session_not_found':
        case 'access_denied':
            return 'session_unavailable'
        default:
            return 'send_failed'
    }
}

/** The prompt the task's next run sends: the one after the last sent (queue), or the only one (repeat). */
function nextPrompt(task: StoredSessionTask): string | undefined {
    return task.kind === 'queue' ? task.items[task.runCount] : task.items[0]
}

/**
 * How many refusals in a row, whose cause only a person can clear, a task stays active through before it is paused.
 * Three: long enough that a reopen already under way is not raced, short enough that a dead loop stops repeating itself.
 */
export const SESSION_TASK_HAND_ONLY_PAUSE_AFTER = 3

/**
 * How long an unaccounted prompt holds its task before the clock releases it (`2 ×` a task's own interval, never less
 * than half an hour). Long enough that a live agent would have answered; short enough that a loop keeps its promise to
 * run unattended.
 */
export const SESSION_TASK_ADVANCE_GRACE_MIN_MS = 30 * 60_000

/**
 * How long a cancel the agent never confirmed can hold a prompt. The follow-up asks this long, then gives up and the
 * task is released — the hold and its end are one number, so the wait cannot outlive the question.
 */
export const SESSION_TASK_CANCEL_HOLD_MAX_MS = 5 * 60_000

/**
 * How long to wait before asking again that the prompt of a crashed session be taken back, when the ask did not
 * settle it: as long as the hub gives a CLI to answer about a cancelled prompt (`SESSION_TASK_CANCEL_FOLLOW_UP_MAX_MS`).
 */
export const SESSION_TASK_CRASHED_PROMPT_REASK_MS = 5 * 60_000
export function advanceGraceFor(intervalMs: number): number {
    return Math.max(SESSION_TASK_ADVANCE_GRACE_MIN_MS, intervalMs * 2)
}

/** A stop, edit or competing delivery won before the insert committed. */
class TaskSuperseded extends Error {}

export class SessionTaskRunner {
    private readonly inFlight = new Set<string>()
    /**
     * Tasks the engine is working on itself (a pause taking its prompt back,
     * a stop holding the tasks of a session that is offline): the tick leaves
     * them alone. Holds are counted: two holders on one task do not release
     * each other.
     */
    private readonly held = new Map<string, number>()
    private readonly retryAt = new Map<string, Wait>()
    /** Wake attempts so far, per pending prompt localId. */
    private readonly pendingWakeAttempts = new Map<string, number>()
    /** Per task: the prompt of a crashed session whose take-back was last asked then (see `closeCrashedPrompt`). */
    private readonly abandoning = new Map<string, { localId: string; at: number }>()
    /** Continuous observation only: an explicit Retry starts its own grace. */
    private readonly waitingSince = new Map<string, { localId: string; at: number }>()
    /**
     * Refusals in a row whose cause only a hand can clear (a session its owner stopped, an archived one). A task that
     * can never run must not keep announcing a retry: after `SESSION_TASK_HAND_ONLY_PAUSE_AFTER` it is paused with the
     * reason, which is a state a person can act on (and one they can resume).
     */
    private readonly handOnlyRefusals = new Map<string, number>()
    /** Per task: the prompt that was waiting and the time of the last skipped slot written to the history. */
    private readonly skipRecordedAt = new Map<string, { pendingLocalId: string; at: number }>()
    private lastPruneAt = 0

    constructor(private readonly deps: SessionTaskRunnerDeps) {}

    /**
     * Hold a task while the engine changes its pending prompt itself: no
     * tick runs or settles it until `release`. Placed before the engine's
     * first await, so a settle that must not see the prompt half-changed
     * cannot be under way (a tick settles synchronously up to its first
     * await, and the engine holds before it awaits).
     */
    hold(taskId: string): void {
        this.held.set(taskId, (this.held.get(taskId) ?? 0) + 1)
    }

    release(taskId: string): void {
        const holders = this.held.get(taskId)
        if (holders === undefined) return
        if (holders <= 1) this.held.delete(taskId)
        else this.held.set(taskId, holders - 1)
    }

    /** Look at every task that needs attention now. Safe to call on every tick. */
    async tick(): Promise<void> {
        const now = this.now()
        this.releaseExpiredPrompts(now)
        this.pruneRuns(now)
        this.forgetEndedTasks()
        const runs: Array<Promise<void>> = []
        for (const task of this.deps.store.sessionTasks.findRunnable(now)) {
            if (this.inFlight.has(task.id) || this.held.has(task.id)) continue
            if (task.pendingLocalId === null && !this.retryElapsed(task.id, now)) continue
            const run = this.run(task, now).finally(() => {
                this.inFlight.delete(task.id)
            })
            this.inFlight.add(task.id)
            runs.push(run)
        }
        if (runs.length > 0) await Promise.all(runs)
    }

    /**
     * Drop the wake count of a prompt (`task.pendingLocalId`): the user
     * resumed its task, so the hub tries the session again from the start
     * instead of answering `prompt_not_taken` at once, or deleted the task,
     * so nothing is left to count for. A null prompt is nothing to forget.
     */
    forgetPrompt(pendingLocalId: string | null): void {
        if (pendingLocalId !== null) this.pendingWakeAttempts.delete(pendingLocalId)
    }

    private retryElapsed(taskId: string, now: number): boolean {
        const wait = this.retryAt.get(taskId)
        if (wait === undefined) return true
        if (waitBlocks(wait, now)) return false
        this.retryAt.delete(taskId)
        return true
    }

    /**
     * Drop what is kept per task once its row is gone. The routes (a delete,
     * an edit that ends the task) and a session that takes its tasks with it
     * remove the row without passing through `remove`. A task id is never
     * reused, so nothing of a deleted task can mislead; this only keeps the
     * maps down to the tasks that exist. A task without bookkeeping costs no
     * lookup.
     */
    private forgetEndedTasks(): void {
        for (const tasks of [this.skipRecordedAt, this.retryAt, this.waitingSince, this.handOnlyRefusals]) {
            for (const taskId of tasks.keys()) {
                if (!this.deps.store.sessionTasks.getById(taskId)) tasks.delete(taskId)
            }
        }
        // A take-back is remembered for the one prompt it was about: once that prompt is gone (taken back, taken
        // after all, or its task with it) nothing is left to remember.
        for (const [taskId, attempt] of this.abandoning) {
            const task = this.deps.store.sessionTasks.getById(taskId)
            if (!task || task.pendingLocalId !== attempt.localId) this.abandoning.delete(taskId)
        }
        for (const localId of this.pendingWakeAttempts.keys()) {
            if (!localId.startsWith(SESSION_TASK_MESSAGE_LOCAL_ID_PREFIX)) continue
            const rest = localId.slice(SESSION_TASK_MESSAGE_LOCAL_ID_PREFIX.length)
            const sep = rest.lastIndexOf(':')
            if (sep <= 0) continue
            const taskId = rest.slice(0, sep)
            if (!this.deps.store.sessionTasks.getById(taskId)) this.pendingWakeAttempts.delete(localId)
        }
    }

    /** Run-history rows older than the retention age go, at most once per interval. */
    private pruneRuns(now: number): void {
        if (now - this.lastPruneAt < (this.deps.pruneIntervalMs ?? SESSION_TASK_RUN_PRUNE_INTERVAL_MS)) return
        this.lastPruneAt = now
        try {
            this.deps.store.sessionTasks.pruneRuns(now - SESSION_TASK_RUN_RETENTION_MS)
        } catch (error) {
            this.log('prune failed', error)
        }
    }

    private async run(task: StoredSessionTask, now: number): Promise<void> {
        try {
            if (task.pendingLocalId !== null) {
                await this.settle(task, now)
                return
            }
            if (task.state !== 'active' || task.nextRunAt === null || task.nextRunAt > now) return
            // The prompt goes out under the localId of its run number: while an earlier copy of it is still
            // unaccounted for (see `promptHeld`), the run waits for the next tick.
            if (this.deps.promptHeld?.(buildSessionTaskMessageLocalId(task.id, task.runCount + 1))) return
            await this.deliver(task)
        } catch (error) {
            if (error instanceof TaskSuperseded) return
            const current = this.deps.store.sessionTasks.getById(task.id)
            if (!current || current.state !== 'active' || current.runCount !== task.runCount) return
            this.retryAt.set(task.id, waitFor('task:send-retry', this.deps.retryDelayMs ?? 15_000, this.now(), 'retry'))
            this.log('run failed', error, current)
            const failedAt = this.now()
            if (this.deps.store.sessionTasks.setError(current.id, 'send_failed', failedAt)) {
                this.recordRun(current, { outcome: 'failed', detail: 'send_failed', now: failedAt })
                this.changed(current)
            }
        }
    }

    /**
     * The session a prompt of this task lives in. While a pending prompt exists, the row's own `pending_session_id` is the
     * record of where it landed — a finished or aborted `/clear` may have moved it since, and recomputing from live
     * metadata would look in a session that no longer holds it (2026-12-18 review).
     */
    private promptSessionId(task: StoredSessionTask): string {
        if (task.pendingLocalId !== null && task.pendingSessionId) return task.pendingSessionId
        return this.deps.store.resolveMessageTarget(task.sessionId) ?? task.sessionId
    }

    /** The pending prompt was taken (or cancelled): step the task forward. */
    private async settle(task: StoredSessionTask, now: number): Promise<void> {
        const store = this.deps.store.sessionTasks
        const localId = task.pendingLocalId as string
        const session = this.deps.getSession(task.sessionId)
        // A missing cache entry (e.g. during a merge) is not a cancellation receipt.
        const lookup = this.deps.store.messages.lookupQueuedMessage(this.promptSessionId(task), localId)
        if (lookup.status === 'absent' && (!session || this.deps.promptHeld?.(localId))) return

        if (lookup.status === 'invoked' || lookup.status === 'absent') {
            const taken = lookup.status === 'invoked'
            const consumedAt = taken ? (lookup.message.invokedAt ?? now) : now
            this.completeSend(task, localId, taken, consumedAt, now)
            return
        }
        if (lookup.status !== 'queued') this.waitingSince.delete(task.id)
        if (lookup.status === 'indeterminate') {
            this.pendingError(task, 'prompt_indeterminate', now)
            // Resume clears the grid while a prompt is pending. An unknown
            // repeat needs a future slot to re-evaluate evidence, not a retry.
            if (task.kind === 'repeat' && task.state === 'active' && task.nextRunAt === null
                && (task.maxRuns === null || task.runCount < task.maxRuns)) {
                this.changed(task, store.skipDueSlot(task.id, now + task.intervalMs, now))
            }
        } else if (task.lastError === 'prompt_indeterminate') {
            const errCleared = store.setError(task.id, null, now)
            const waitCleared = store.setWaiting(task.id, null, now)
            if (errCleared || waitCleared) {
                // A user retry may already be dispatching, but is not consumption.
                this.changed(task)
            }
        }

        // Still queued (or being dispatched). A repeat task that came due again
        // while its previous prompt waits: skip the slot. The first skipped slot
        // of a prompt is a line in the history, then at most one an hour for as
        // long as that prompt keeps waiting, whatever kept it waiting (a busy
        // agent, an offline machine, an archived session). Every skipped slot
        // is announced all the same: the task's next run moved, and a client
        // that is not told keeps showing a run as due long after the hub moved
        // past it.
        if (task.kind === 'repeat' && task.state === 'active' && task.nextRunAt !== null && task.nextRunAt <= now) {
            if (lookup.status === 'indeterminate' && session && this.retryElapsed(task.id, now)
                && this.canAdvance(task, session, localId)) {
                await this.send(task, session)
                return
            }
            const skippedFor = task.nextRunAt
            const nextRunAt = nextRepeatRunAt(task.nextRunAt, task.intervalMs, now)
            if (store.skipDueSlot(task.id, nextRunAt, now)) {
                if (this.skipIsWritable(task, localId, now)) {
                    this.skipRecordedAt.set(task.id, { pendingLocalId: localId, at: now })
                    this.deps.log?.('[session-task] repeat slot held', {
                        sessionId: task.sessionId, taskId: task.id, runNumber: task.runCount, code: lookup.status
                    })
                    this.recordRun(task, { outcome: 'skipped', scheduledFor: skippedFor, detail: 'previous_prompt_waiting', now })
                }
                this.changed(task)
            }
        }

        // The prompt is still waiting on a session that is not running: wake it
        // so the prompt is replayed to the agent, a bounded number of times. An unresolved row is woken for too: a
        // session that is not running is exactly the case where nobody else will start it (`promptHeld` excepted).
        // Woken for a prompt that is merely waiting (`queued`) and for one nobody could account for
        // (`indeterminate`/`unverified`/`absent`): a session that is not running is exactly the case where nobody else
        // will start it. A dispatch already under way needs no nudge, and a paused task wants none.
        if (this.deps.promptHeld?.(localId)) {
            // A cancel nobody confirmed holds this prompt. Keep the original hold deadline fixed across 5s ticks
            // and only announce changes when the waiting metadata actually changed.
            const deadlineAt = task.waitingReason === 'cancel_unconfirmed' && task.deadlineAt !== null
                ? task.deadlineAt
                : now + SESSION_TASK_CANCEL_HOLD_MAX_MS
            const changed = this.deps.store.sessionTasks.setWaiting(task.id, {
                reason: 'cancel_unconfirmed',
                deadlineAt,
            }, now)
            this.changed(task, changed)
            return
        }
        if (task.waitingReason === 'cancel_unconfirmed' && lookup.status !== 'indeterminate') {
            this.changed(task, this.deps.store.sessionTasks.setWaiting(task.id, null, now))
        }
        const wakeable = lookup.status === 'queued' || lookup.status === 'indeterminate'
        if (!wakeable || !session || task.state !== 'active') return
        // A session its owner archived or stopped keeps its prompt for the hand that opens it again. One whose
        // process crashed is not a choice anybody made: its still-`queued` prompt gets an end, not a wait without
        // one — and that is written here, before the fence below, whose record of the refusal would clear it again
        // on every tick.
        if (session.crashed === true && lookup.status === 'queued') {
            await this.closeCrashedPrompt(task, localId, now)
            return
        }
        if (this.fenced(task, session)) return
        const waiting = this.waitingSince.get(task.id)
        if (!session.active) {
            this.waitingSince.delete(task.id)
            await this.wakeForPendingPrompt(task, localId, session.id, now)
        } else if (waiting?.localId !== localId) {
            this.waitingSince.set(task.id, { localId, at: now })
        } else if (this.deps.turnOpen?.(session.id)) {
            // A prompt behind an open turn is waiting its turn, which only the agent can finish: on 2026-12-24 a
            // DSH session a hundred minutes into one tool call had the prompt queued behind it shown as "not
            // taken". The minute is counted from when the session went idle instead, so a prompt nobody takes
            // after the turn is still reported below.
            this.waitingSince.set(task.id, { localId, at: now })
            if (task.lastError === 'prompt_not_taken' && task.waitingReason === 'prompt_not_taken') {
                const errCleared = this.deps.store.sessionTasks.setError(task.id, null, now)
                const waitCleared = this.deps.store.sessionTasks.setWaiting(task.id, null, now)
                if (errCleared || waitCleared) this.changed(task)
            }
        } else if (now - waiting.at >= 60_000) {
            // An alive socket does not prove the adapter is draining its queue.
            // Surface the wait, but keep the original row eligible for a late ACK.
            this.pendingError(task, 'prompt_not_taken', now)
        }
    }

    // A later repeat slot is an independent operation. The old message remains
    // indeterminate and visible; a queue item never advances on this evidence.
    private canAdvance(task: StoredSessionTask, session: WakeableSession, localId: string): boolean {
        const nextId = buildSessionTaskMessageLocalId(task.id, task.runCount + 1)
        return task.kind === 'repeat' && task.pendingLocalId === localId
            && (task.maxRuns === null || task.runCount < task.maxRuns)
            && session.active && !session.stopped && !session.archived
            && !this.deps.promptHeld?.(localId) && !this.deps.promptHeld?.(nextId)
            && this.promptSessionId(task) === session.id
            && this.deps.store.messages.lookupQueuedMessage(session.id, localId).status === 'indeterminate'
            && this.deps.canAdvanceIndeterminate?.(session.id, localId, nextId) === true
    }

    private pendingError(task: StoredSessionTask, code: SessionTaskErrorCode, now: number): void {
        const errChanged = this.deps.store.sessionTasks.setError(task.id, code, now)
        // The half a person could see: what it is waiting for, and when that wait runs out. Written with the wait, so it
        // cannot drift from it; cleared by whatever frees the task (`settlePending`, `releaseUnresolved`, `markSent`).
        const baseAt = this.deps.store.sessionTasks.pendingSince(task.id) ?? task.nextRunAt ?? now
        const waitChanged = this.deps.store.sessionTasks.setWaiting(task.id, {
            reason: code === 'prompt_indeterminate' ? 'delivery_unresolved' : 'prompt_not_taken',
            deadlineAt: baseAt + advanceGraceFor(task.intervalMs),
        }, now)
        if (!errChanged && !waitChanged) return
        if (errChanged) {
            this.deps.observe?.(task.sessionId, task.pendingLocalId ?? undefined, {kind:'task_waiting',
                outcome:code === 'prompt_indeterminate' ? 'unknown' : 'waiting',reason:'no_ack', attempt:task.runCount})
            this.deps.log?.('[session-task] awaiting consumption', {
                taskId: task.id, sessionId: task.sessionId, runNumber: task.runCount, code
            })
        }
        this.changed(task)
    }

    private fenced(task: StoredSessionTask, session: WakeableSession): boolean {
        if (!session.stopped && !session.archived) {
            this.clearHandOnlyRefusals(task.id)
            return false
        }
        this.recordWakeFailure(task, {
            type: 'refused', failure: { code: session.archived ? 'session_archived' : 'user_stopped', message: '' }
        })
        // Nothing on this side can lift a stop or an archive. Saying "retrying" every interval, for hours, is the notice
        // the loop task used to carry (2026-12-16): after a few refusals it is paused with the reason instead. A task
        // whose prompt is already queued (`pendingLocalId`) is not that case — it is waiting for that prompt, its grid
        // keeps moving and its history records the skipped slots, which is the established behaviour; the one
        // exception is a session that crashed, whose prompt is given an end (`settle`, `closeCrashedPrompt`).
        if (task.pendingLocalId !== null) return true
        const refusals = (this.handOnlyRefusals.get(task.id) ?? 0) + 1
        this.handOnlyRefusals.set(task.id, refusals)
        if (refusals >= SESSION_TASK_HAND_ONLY_PAUSE_AFTER && task.state === 'active') {
            const now = this.now()
            this.deps.store.sessionTasks.update(task.id, { state: { paused: true, nextRunAt: null } }, now)
            const code: SessionTaskErrorCode = session.archived ? 'session_archived' : 'session_stopped'
            this.deps.store.sessionTasks.setError(task.id, code, now)
            this.deps.log?.('[session-task] paused: only a hand can open this session', {
                taskId: task.id, sessionId: task.sessionId, code, refusals
            })
            this.changed(task)
        }
        return true
    }

    /**
     * A prompt still `queued` on a session whose process crashed. Nothing takes it — the session is archived, and
     * nothing reopens an archived session but a hand — so as a waiting prompt it had no end: on 2026-12-25 three loop
     * tasks waited like that for up to six hours, each skipping a slot every ten minutes, with no deadline in sight.
     *
     * It gets the grace every unaccounted prompt gets. A hand that reopens the session within it finds the prompt
     * still there and the loop goes on as if nothing had happened. Past it the prompt is taken back the way the owner
     * pausing the task takes one back, and the task is paused with the reason — a state a person can see and resume,
     * where the next run of a queue sends that same prompt again.
     */
    private async closeCrashedPrompt(task: StoredSessionTask, localId: string, now: number): Promise<void> {
        // What the wait is and when it runs out, as for any other prompt the agent has not taken.
        this.pendingError(task, 'session_archived', now)
        const since = this.deps.store.sessionTasks.pendingSince(task.id)
        if (since === null || now < graceDeadlineAt(since, task.intervalMs)) return
        const asked = this.abandoning.get(task.id)
        // Asked once per prompt; asked again only as often as the hub asks a CLI about a cancelled prompt.
        if (asked?.localId === localId && now - asked.at < SESSION_TASK_CRASHED_PROMPT_REASK_MS) return
        this.abandoning.set(task.id, { localId, at: now })
        try {
            await this.deps.abandonPrompt?.(task)
        } catch (error) {
            this.log('could not take back the prompt of a crashed session', error, task)
        }
    }

    /**
     * Whether a skipped slot is written up. The first one while this prompt
     * waits always is; a later one only once `SESSION_TASK_SKIP_REPEAT_MS` has
     * passed since the last line. The bookkeeping is per hub process, so a
     * restart writes one more first line.
     */
    private skipIsWritable(task: StoredSessionTask, pendingLocalId: string, now: number): boolean {
        const last = this.skipRecordedAt.get(task.id)
        return last === undefined || last.pendingLocalId !== pendingLocalId || now - last.at >= SESSION_TASK_SKIP_REPEAT_MS
    }

    /** The task is gone: nothing of it is left to remember. */
    private remove(task: StoredSessionTask): boolean {
        this.skipRecordedAt.delete(task.id)
        return this.deps.store.sessionTasks.delete(task.id)
    }

    private completeSend(task: StoredSessionTask, localId: string, taken: boolean, consumedAt: number, now: number): void {
        const store = this.deps.store.sessionTasks
        this.waitingSince.delete(task.id)
        this.pendingWakeAttempts.delete(localId)
        this.deps.observe?.(task.sessionId, localId, {kind:'task_resolved',outcome:taken?'ok':'skipped',attempt:task.runCount})
        if (task.lastError) this.deps.log?.('[session-task] pending resolved', {
            sessionId: task.sessionId, taskId: task.id, runNumber: task.runCount,
            code: taken ? 'invoked' : 'cancelled', previousError: task.lastError
        })
        if (taken) store.markRunTaken(task.sessionId, localId, consumedAt)
        else store.markRunCancelled(task.sessionId, localId)
        const finished = task.kind === 'queue'
            ? task.runCount >= task.items.length
            : task.maxRuns !== null && task.runCount >= task.maxRuns
        if (finished) {
            // Nothing left to send; the prompts themselves stay in the transcript.
            this.changed(task, this.remove(task))
            return
        }
        // Queue: the next prompt follows the acknowledgement. Repeat: keep the grid,
        // unless the task was resumed while this prompt was pending (no grid left).
        let nextRunAt: number | null | undefined
        if (task.state !== 'active') nextRunAt = null
        else if (task.kind === 'queue' || task.nextRunAt === null) nextRunAt = consumedAt + task.intervalMs
        else if (task.nextRunAt < consumedAt) {
            // A late ACK may be the first tick after downtime. Don't inject a
            // second prompt for a slot that passed while the first was waiting.
            nextRunAt = nextRepeatRunAt(task.nextRunAt, task.intervalMs, consumedAt - 1)
        }
        this.changed(task, store.settlePending(task.id, { consumedAt: taken ? consumedAt : null, nextRunAt, now }))
    }

    private isExhausted(task: StoredSessionTask): boolean {
        return task.kind === 'queue'
            ? task.runCount >= task.items.length
            : task.maxRuns !== null && task.runCount >= task.maxRuns
    }

    private async deliver(task: StoredSessionTask): Promise<void> {
        const store = this.deps.store.sessionTasks
        if (this.isExhausted(task)) {
            this.changed(task, this.remove(task))
            return
        }
        const session = this.deps.getSession(task.sessionId)
        if (!session) {
            // Cache eviction during a merge/upgrade is not durable deletion.
            if (this.deps.store.resolveMessageTarget(task.sessionId) === null) this.changed(task, this.remove(task))
            return
        }

        if (this.fenced(task, session)) return
        const localId = buildSessionTaskMessageLocalId(task.id, task.runCount + 1)
        // A crash after a legacy insert: reconcile even if the device is now
        // offline. Never start a process just to discover an existing receipt.
        if (!session.active && this.deps.store.messages.lookupQueuedMessage(this.promptSessionId(task), localId).status === 'absent') {
            const outcome = await this.deps.wake(session.id)
            if (outcome.type === 'active' || outcome.type === 'deferred') this.clearHandOnlyRefusals(task.id)
            if (outcome.type === 'refused') {
                const current = store.getById(task.id)
                if (current?.state === 'active' && current.pendingLocalId === null && !this.held.has(task.id)) {
                    this.recordWakeFailure(current, outcome)
                }
                return
            }
            if (outcome.type !== 'active') return
        }
        this.clearHandOnlyRefusals(task.id)

        // The wake took time, and may have moved the task to a new session row
        // (a resume that rotated the id merges the old row away). Work from the
        // task as it is now, and send nothing once it was deleted or paused, or
        // another run already sent, in the meantime.
        const current = store.getById(task.id)
        if (!current || current.state !== 'active' || current.pendingLocalId !== null) return
        const target = this.deps.getSession(current.sessionId)
        if (!target) return
        if (this.held.has(task.id) || current.runCount !== task.runCount || current.nextRunAt === null
            || current.nextRunAt > this.now() || this.deps.promptHeld?.(localId) || this.fenced(current, target)) return
        await this.send(current, target)
    }

    private async send(task: StoredSessionTask, session: WakeableSession): Promise<void> {
        const store = this.deps.store.sessionTasks
        if (task.pendingLocalId === null && this.isExhausted(task)) {
            this.changed(task, this.remove(task))
            return
        }
        const runNumber = task.runCount + 1
        const text = nextPrompt(task)
        if (text === undefined) {
            // No prompt left: the queue is over. (Runs normally delete the task on the last acknowledgement.)
            this.changed(task, this.remove(task))
            return
        }
        const localId = buildSessionTaskMessageLocalId(task.id, runNumber)
        const preview = sessionTaskRunPreview(text)
        const markPending = () => {
            const now = this.now()
            const nextRunAt = task.kind === 'repeat'
                ? nextRepeatRunAt(task.nextRunAt as number, task.intervalMs, now)
                : null
            if (!store.markSent(task.id, {
                localId,
                expectedPending: task.pendingLocalId,
                nextRunAt,
                now,
                pendingSessionId: this.promptSessionId(task),
            })) throw new TaskSuperseded()
            this.recordRun(task, { runNumber, localId, outcome: 'sent', preview, now })
        }
        const lookup = () => this.deps.store.messages.lookupQueuedMessage(this.promptSessionId(task), localId)
        if (lookup().status === 'absent') {
            try {
                await this.deps.sendMessage(session.id, { text, localId }, () => {
                    // Translation or an upgrade may have awaited for seconds. The
                    // insert, pending marker and history now commit or roll back together.
                    const current = store.getById(task.id)
                    const live = this.deps.getSession(session.id)
                    if (!current || current.sessionId !== session.id || current.state !== 'active'
                        || current.runCount !== task.runCount || current.nextRunAt !== task.nextRunAt
                        || nextPrompt(current) !== text || current.intervalMs !== task.intervalMs
                        || !live || live.stopped || live.archived || this.held.has(task.id)
                        || this.deps.promptHeld?.(localId)
                        || (task.pendingLocalId !== null && !this.canAdvance(current, live, task.pendingLocalId))) {
                        throw new TaskSuperseded()
                    }
                    markPending()
                })
            } catch (error) {
                if (error instanceof TaskSuperseded || lookup().status === 'absent') throw error
                // A post-commit exception (e.g. publish failed) is not a failed send.
                this.log('reconciled after insert', error, task)
            }
        }

        const current = store.getById(task.id)
        if (current?.pendingLocalId === localId) {
            if (task.pendingLocalId !== null) {
                this.forgetPrompt(task.pendingLocalId)
                this.deps.log?.('[session-task] independent repeat slot', {
                    taskId: task.id, sessionId: task.sessionId, runNumber, code: 'previous_prompt_indeterminate'
                })
            }
            this.changed(current)
            return
        }
        if (current && current.runCount !== task.runCount) return
        if (!current || current.state !== 'active') {
            await this.takeBack(task, localId)
            return
        }
        // Legacy senders and pre-existing rows do not run the insert callback.
        // No durable row means there is no evidence of an accepted prompt.
        if (lookup().status === 'absent') throw new Error('Missing task message')
        if (task.pendingLocalId !== null && !this.canAdvance(current, session, task.pendingLocalId)) return
        markPending()
        this.changed(task)
    }

    /** Remove a prompt the runner inserted but no active task counts: it lives where the redirect put it. */
    private async takeBack(task: StoredSessionTask, localId: string): Promise<void> {
        try {
            await this.deps.cancelMessage(this.promptSessionId(task), localId, task)
        } catch (error) {
            this.log('could not take back an untracked prompt', error, task)
        }
    }

    private async wakeForPendingPrompt(task: StoredSessionTask, localId: string, sessionId: string, now: number): Promise<void> {
        const attempts = this.pendingWakeAttempts.get(localId) ?? 0
        if (attempts >= SESSION_TASK_MAX_PENDING_WAKE_ATTEMPTS) {
            // Woken that many times and the agent never took the prompt: stop
            // waking, show why, and let the user decide.
            this.pendingError(task, 'prompt_not_taken', now)
            return
        }
        const outcome = await this.deps.wake(sessionId)
        if (outcome.type === 'active' || outcome.type === 'deferred') this.clearHandOnlyRefusals(task.id)
        const current = this.deps.store.sessionTasks.getById(task.id)
        if (!current || current.state !== 'active' || current.pendingLocalId !== localId || this.held.has(task.id)) return
        if (outcome.type === 'active') {
            this.pendingWakeAttempts.set(localId, attempts + 1)
        } else if (outcome.type === 'refused') {
            this.recordWakeFailure(current, outcome)
        }
    }

    /**
     * Apply the store's deadlocked-prompt invariant: every prompt past its grace is released here, with a record, so a
     * loop is never starved by a delivery nobody can resolve.
     *
     * It runs before anything else in a tick because it must not depend on what this tick would have done: not the task's
     * kind, not whether its session is running, not whether an agent answered. The store decides (one SQL statement); this
     * only writes down what it decided.
     */
    private releaseExpiredPrompts(now: number): void {
        const store = this.deps.store.sessionTasks
        for (const released of store.releaseExpired(now, { except: new Set(this.held.keys()) })) {
            this.deps.store.messages.markMessagesVerified(released.pendingSessionId, released.localId, 'lost', now, 'clock')
            this.waitingSince.delete(released.taskId)
            this.pendingWakeAttempts.delete(released.localId)
            this.deps.log?.('[session-task] released a prompt nobody could account for', {
                taskId: released.taskId, sessionId: released.sessionId, localId: released.localId, runNumber: released.runNumber
            })
            const task = store.getById(released.taskId)
            if (task) this.recordRun(task, { outcome: 'skipped', detail: 'delivery_unresolved', now })
            // Announced in the session that held the row, not the task's own: a redirected prompt lives elsewhere.
            this.deps.onDeliveryLost?.(released.pendingSessionId, [released.localId])
            if (task) {
                if (this.isExhausted(task)) this.remove(task)
                this.changed(task)
            }
        }
    }

    /**
     * Put the wake failure on the task. The task stays due (nothing here
     * pauses it): the gate's backoff paces the retries, and the error clears
     * on the next run that goes out. A failure that stopped a run from going
     * out is also one history line, written when it is new for the task.
     */
    private recordWakeFailure(
        task: StoredSessionTask,
        outcome: Extract<SessionWakeResult, { type: 'refused' }>,
        now: number = this.now()
    ): void {
        const code = taskErrorCodeFor(outcome.failure.code)
        const errChanged = this.deps.store.sessionTasks.setError(task.id, code, now)
        const waitCleared = (code !== 'prompt_not_taken' && code !== 'prompt_indeterminate')
            ? this.deps.store.sessionTasks.setWaiting(task.id, null, now)
            : false
        if (!errChanged && !waitCleared) return
        if (errChanged && task.pendingLocalId === null) {
            this.recordRun(task, { outcome: 'failed', detail: code, now })
        }
        this.changed(task)
    }

    private recordRun(
        task: StoredSessionTask,
        run: {
            runNumber?: number
            localId?: string
            outcome: 'sent' | 'skipped' | 'failed'
            scheduledFor?: number | null
            detail?: string | null
            preview?: string | null
            now: number
        }
    ): void {
        this.deps.store.sessionTasks.recordRun({
            sessionId: task.sessionId,
            taskId: task.id,
            taskKind: task.kind,
            runNumber: run.runNumber ?? null,
            localId: run.localId,
            outcome: run.outcome,
            scheduledFor: run.scheduledFor === undefined ? task.nextRunAt : run.scheduledFor,
            detail: run.detail ?? null,
            // The prompt this run was about (the next one of a queue), when the caller did not pass it.
            preview: run.preview ?? sessionTaskRunPreview(nextPrompt(task) ?? task.items[0] ?? '')
        }, run.now)
        this.deps.observe?.(task.sessionId, run.localId ?? task.pendingLocalId ?? undefined, {
            kind: run.outcome === 'sent' ? 'task_queued' : run.outcome === 'skipped' ? 'task_waiting' : 'task_failed',
            outcome: run.outcome === 'sent' ? 'waiting' : run.outcome,
            attempt:run.runNumber ?? task.runCount,
            durationMs:Math.max(0,run.now - (run.scheduledFor ?? task.nextRunAt ?? run.now)),
        })
    }

    /** Manual task resume / run-now resets prior hand-only refusal streaks so one explicit retry starts clean. */
    clearTaskRefusals(taskId: string): void {
        this.handOnlyRefusals.delete(taskId)
    }

    /** Reopening or resuming the session clears prior hand-only refusal streaks across all its tasks. */
    clearSessionRefusals(sessionId: string): void {
        for (const task of this.deps.store.sessionTasks.list(sessionId)) {
            this.handOnlyRefusals.delete(task.id)
        }
    }

    private clearHandOnlyRefusals(taskId: string): void {
        this.handOnlyRefusals.delete(taskId)
    }

    private changed(task: StoredSessionTask, storeChanged: boolean = true): void {
        if (storeChanged) this.deps.onTasksChanged(task.sessionId)
    }

    private log(message: string, error: unknown, task?: StoredSessionTask): void {
        this.deps.log?.(`[session-task] ${message}`, {
            ...(task ? { taskId: task.id, sessionId: task.sessionId, runNumber: task.runCount + (task.pendingLocalId ? 0 : 1) } : {}),
            errorType: error instanceof Error ? 'error' : 'unknown'
        })
    }

    private now(): number {
        return this.deps.now?.() ?? Date.now()
    }
}
