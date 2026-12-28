/**
 * Scheduled send (定时发送) on the Rust hub.
 *
 * A message the person asks to send at a time of their own is a session task
 * that runs once: the hub's own schedule (`POST /api/v1/sessions/{id}/tasks`
 * with `startAt` and `maxRuns: 1`), not a second scheduler in the shell. When
 * its time comes the task's prompt goes out through the ordinary prompt path,
 * so it becomes a message row like any other and the task is done; until then
 * it is projected here as the pending row the old Web shows with a clock on it.
 *
 * The row's id is the id the fired row will have (`berry-task:<task>:1`), so
 * the one replaces the other in place. Its `localId` is the client id the page
 * made when it sent — only that page knows it, so it is remembered for the
 * page's life ([`ScheduledSends`]); another tab, or a reload, shows the hub's
 * own id. Cancel and edit are the old Web's own: cancel deletes the task, and
 * edit is cancel with the text put back in the composer.
 */

import { isRecord } from './index'
import { projectMessageRow, type LegacyMessageItem } from './projections'

/** The hub's prefix for the prompt rows a task sends (`berry-task:<task>:<run>`). */
export const ONE_SHOT_TASK_PREFIX = 'berry-task:'
/** A one-shot task's single run. */
export const ONE_SHOT_RUN = 1
/** The hub's smallest task interval. A one-shot task never repeats; the value only has to be valid. */
export const ONE_SHOT_INTERVAL_MS = 60_000
/** How far ahead a message may be scheduled, as the old Web allowed. */
export const MAX_SCHEDULE_AHEAD_MS = 7 * 24 * 60 * 60 * 1000

export interface ScheduledSend {
    /** The client id the page made for the message it sent. */
    localId: string
    scheduledAt: number
}

/** The id of the row a one-shot task's prompt will have once it is sent. */
export function scheduledMessageId(taskId: string): string {
    return `${ONE_SHOT_TASK_PREFIX}${taskId}:${ONE_SHOT_RUN}`
}

/** The task behind a `berry-task:<task>:1` row id, if it is one. */
export function taskIdOfScheduledMessage(messageId: string): string | null {
    const match = /^berry-task:(.+):1$/.exec(messageId)
    return match ? match[1]! : null
}

export type ScheduledSendRead =
    | { ok: true; scheduledAt: number | null }
    | { ok: false; message: string }

/**
 * Read a send's `scheduledAt` as the old Web's schema allowed it: a whole
 * number of milliseconds ahead of now and at most a week away, on a message
 * with a client id, no attachments and not a steer.
 */
export function readScheduledSend(body: Record<string, unknown>, now: number): ScheduledSendRead {
    const raw = body.scheduledAt
    if (raw === undefined || raw === null) return { ok: true, scheduledAt: null }
    const invalid = (message: string): ScheduledSendRead => ({ ok: false, message })
    if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw) || raw <= 0) {
        return invalid('scheduledAt must be a positive integer of milliseconds')
    }
    if (raw > now + MAX_SCHEDULE_AHEAD_MS) return invalid('a message can be scheduled at most 7 days ahead')
    if (typeof body.localId !== 'string' || body.localId.length === 0) {
        return invalid('a scheduled message needs a localId')
    }
    if (Array.isArray(body.attachments) && body.attachments.length > 0) {
        return invalid('a scheduled message cannot carry attachments')
    }
    if (body.deliveryMode === 'steer') return invalid('a scheduled message cannot be a steer')
    return { ok: true, scheduledAt: raw }
}

/** What the hub is asked for: a task that sends `text` once, at `scheduledAt`. */
export function oneShotTaskBody(text: string, scheduledAt: number): Record<string, unknown> {
    return {
        kind: 'repeat',
        text,
        intervalMs: ONE_SHOT_INTERVAL_MS,
        maxRuns: 1,
        startAt: scheduledAt
    }
}

/** A one-shot task the hub still holds, before its prompt went out. */
export interface PendingScheduledTask {
    taskId: string
    text: string
    createdAt: number
    scheduledAt: number
}

/**
 * The task as a scheduled send, while it is still only a schedule: active,
 * one run allowed, none taken, no prompt out yet. Once its prompt is out the
 * prompt's own row says what became of it.
 */
export function pendingScheduledTask(task: unknown): PendingScheduledTask | null {
    if (!isRecord(task)) return null
    if (task.kind !== 'repeat' || task.maxRuns !== 1 || task.state !== 'active') return null
    if ((task.runCount ?? 0) !== 0 || (task.pendingLocalId ?? null) !== null) return null
    const taskId = typeof task.id === 'string' && task.id.length > 0 ? task.id : null
    const items = Array.isArray(task.items) ? task.items : []
    const first = items[0]
    const text = typeof first === 'string' ? first : (isRecord(first) && typeof first.text === 'string' ? first.text : null)
    if (taskId === null || text === null || text.length === 0) return null
    const scheduledAt = typeof task.nextRunAt === 'number' && Number.isFinite(task.nextRunAt)
        ? task.nextRunAt
        : (typeof task.startAt === 'number' && Number.isFinite(task.startAt) ? task.startAt : Date.now())
    return {
        taskId,
        text,
        createdAt: typeof task.createdAt === 'number' && Number.isFinite(task.createdAt) ? task.createdAt : scheduledAt,
        scheduledAt
    }
}

/** The hub's task list (`GET …/tasks`) as the pending scheduled sends it holds, oldest first. */
export function pendingScheduledTasks(tasksRaw: unknown): PendingScheduledTask[] {
    const list = isRecord(tasksRaw) && Array.isArray(tasksRaw.tasks) ? tasksRaw.tasks : []
    const pending: PendingScheduledTask[] = []
    for (const task of list) {
        const one = pendingScheduledTask(task)
        if (one) pending.push(one)
    }
    return pending.sort((left, right) => left.scheduledAt - right.scheduledAt || left.taskId.localeCompare(right.taskId))
}

/**
 * The pending row of a scheduled send, in the old Web's message shape: a
 * user row not yet invoked (`invokedAt: null`, `status: 'queued'`) with its
 * time on it. `localId` is the client id the sending page made, when it is
 * known; the hub's own row id otherwise.
 */
export function scheduledRow(task: PendingScheduledTask, localId: string | null): LegacyMessageItem {
    const id = scheduledMessageId(task.taskId)
    const row = projectMessageRow({
        id,
        seq: null,
        role: 'user',
        content: { text: task.text },
        createdAt: task.createdAt,
        invokedAt: null,
        deliveryState: 'queued',
        localId: localId ?? id
    })
    row.scheduledAt = task.scheduledAt
    return row
}

/**
 * What each page remembers of the scheduled sends it made: which client id
 * (`localId`) belongs to which pending row, so the row replaces the page's
 * own optimistic one and can be cancelled by that id. Nothing here outlives
 * the page — the hub's task is the record.
 */
export class ScheduledSends {
    private readonly sends = new Map<string, ScheduledSend>()

    private key(sessionId: string, messageId: string): string {
        return `${sessionId}\u0000${messageId}`
    }

    remember(sessionId: string, messageId: string, send: ScheduledSend): void {
        this.sends.set(this.key(sessionId, messageId), send)
    }

    /** The client id the page sent this row under, when it did. */
    localIdFor(sessionId: string, messageId: string): string | null {
        return this.sends.get(this.key(sessionId, messageId))?.localId ?? null
    }

    /** The pending row a client id was sent under, when this page sent it. */
    messageIdForLocalId(sessionId: string, localId: string): string | null {
        for (const [key, send] of this.sends) {
            if (key.startsWith(`${sessionId}\u0000`) && send.localId === localId) return key.slice(sessionId.length + 1)
        }
        return null
    }

    forget(sessionId: string, messageId: string): void {
        this.sends.delete(this.key(sessionId, messageId))
    }
}
