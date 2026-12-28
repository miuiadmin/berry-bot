/**
 * Scheduled send (定时发送) on the Rust hub.
 *
 * A message the person asks to send at a time of their own is a session task
 * that runs once: the hub's own schedule (`POST /api/v1/sessions/{id}/tasks`
 * with `startAt`, `maxRuns: 1` and the page's `clientLocalId`), not a second
 * scheduler in the shell. When its time comes the task's prompt goes out
 * through the ordinary prompt path, so it becomes a message row like any other
 * and the task is done; until then it is projected here as the pending row the
 * old Web shows with a clock on it (the pending panel's 定时发送 section).
 *
 * The row's id is the id the fired row will have (`berry-task:<task>:1`) and
 * its `localId` is null: the same on every page and after a reload, the one
 * the fired row replaces in place, and — being the hub's row, not a copy of
 * the page's — one the old Web lets a person cancel or edit. A row the hub
 * no longer holds is taken away by word (`ServedSchedules`), since the old
 * Web's window only upserts.
 * Nothing of the send itself lives in the page: the hub's task is the record,
 * and the client id it was made under is what a page that lost the create's
 * answer asks by before it would make the send again.
 */

import type { SyncEvent } from '@/types/api'
import { publishBridgeEvent } from './events'
import { isRecord } from './index'
import { projectMessageRow, type LegacyMessageItem } from './projections'
import { asString, coreRequest } from './routes-helpers'
import type { RouteContext } from './routes-helpers'

/** The hub's prefix for the prompt rows a task sends (`berry-task:<task>:<run>`). */
export const ONE_SHOT_TASK_PREFIX = 'berry-task:'
/** A one-shot task's single run. */
export const ONE_SHOT_RUN = 1
/** The hub's smallest task interval. A one-shot task never repeats; the value only has to be valid. */
export const ONE_SHOT_INTERVAL_MS = 60_000
/** How far ahead a message may be scheduled, as the old Web allowed. */
export const MAX_SCHEDULE_AHEAD_MS = 7 * 24 * 60 * 60 * 1000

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

/**
 * What the hub is asked for: a task that sends `text` once, at `scheduledAt`,
 * made under the page's `clientLocalId` — so a repeated create under that id
 * is the same task, never a second send.
 */
export function oneShotTaskBody(text: string, scheduledAt: number, clientLocalId?: string): Record<string, unknown> {
    return {
        kind: 'repeat',
        text,
        intervalMs: ONE_SHOT_INTERVAL_MS,
        maxRuns: ONE_SHOT_RUN,
        startAt: scheduledAt,
        ...(clientLocalId ? { clientLocalId } : {})
    }
}

/** A one-shot task the hub still holds, before its prompt went out. */
export interface PendingScheduledTask {
    taskId: string
    text: string
    createdAt: number
    scheduledAt: number
    /** The client id the send was made under, when the page gave one. */
    clientLocalId: string | null
}

/** A task that sends once: what the old Web makes only for a scheduled send. */
export function isOneShotTask(task: unknown): task is Record<string, unknown> {
    return isRecord(task) && task.kind === 'repeat' && task.maxRuns === ONE_SHOT_RUN
}

/**
 * The task as a scheduled send, while it is still only a schedule: active,
 * one run allowed, none taken, no prompt out yet. Once its prompt is out the
 * prompt's own row says what became of it.
 */
export function pendingScheduledTask(task: unknown): PendingScheduledTask | null {
    if (!isOneShotTask(task) || task.state !== 'active') return null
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
        scheduledAt,
        clientLocalId: typeof task.clientLocalId === 'string' && task.clientLocalId.length > 0 ? task.clientLocalId : null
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
 * The pending scheduled send a message id names: its row's id (`berry-task:
 * <task>:1`), or the client id the page sent it under — what a page asks by
 * when it lost the create's answer. `null` for anything else.
 */
export function scheduledTaskIdFor(pending: readonly PendingScheduledTask[], messageId: string | null | undefined): string | null {
    if (!messageId) return null
    for (const task of pending) {
        if (scheduledMessageId(task.taskId) === messageId || task.clientLocalId === messageId) return task.taskId
    }
    return null
}

/**
 * The pending row of a scheduled send, in the old Web's message shape: a
 * user row not yet invoked (`invokedAt: null`, `status: 'queued'`) with its
 * time on it, under the id the fired row will have. `localId` is null: the
 * old Web reads `id === localId` as a row still only of the page's (not yet
 * echoed, not to be cancelled), and this row is the hub's from the first
 * moment.
 */
export function scheduledRow(task: PendingScheduledTask): LegacyMessageItem {
    const id = scheduledMessageId(task.taskId)
    const row = projectMessageRow({
        id,
        seq: null,
        role: 'user',
        content: { text: task.text },
        createdAt: task.createdAt,
        invokedAt: null,
        deliveryState: 'queued',
        localId: null
    })
    row.scheduledAt = task.scheduledAt
    return row
}

/**
 * What each session's pages were last served as scheduled rows, kept in this
 * browser's storage so a reload still knows them. The old Web keeps a queued
 * row it is no longer served (its window only upserts), so a schedule
 * cancelled from elsewhere, or one whose prompt was pulled back, has to be
 * taken away by word: the next task list that no longer holds a served id is
 * checked against the hub's rows, and the row is cancelled there when the hub
 * has nothing under it.
 */
const SERVED_SCHEDULES_KEY = 'berry_core_served_schedules:'

export class ServedSchedules {
    private readonly served = new Map<string, Set<string>>()

    private read(sessionId: string): Set<string> {
        const cached = this.served.get(sessionId)
        if (cached) return cached
        const loaded = new Set<string>()
        try {
            const raw = typeof localStorage === 'undefined' ? null : localStorage.getItem(SERVED_SCHEDULES_KEY + sessionId)
            const list: unknown = raw ? JSON.parse(raw) : []
            if (Array.isArray(list)) for (const id of list) if (typeof id === 'string') loaded.add(id)
        } catch {
            // Storage that will not answer costs the memory across a reload, nothing else.
        }
        this.served.set(sessionId, loaded)
        return loaded
    }

    private write(sessionId: string, ids: Set<string>): void {
        this.served.set(sessionId, ids)
        try {
            if (typeof localStorage === 'undefined') return
            if (ids.size === 0) localStorage.removeItem(SERVED_SCHEDULES_KEY + sessionId)
            else localStorage.setItem(SERVED_SCHEDULES_KEY + sessionId, JSON.stringify([...ids]))
        } catch {
            // Best effort; see `read`.
        }
    }

    /** Note what a page was served; answer the ids served before that this list no longer holds. */
    note(sessionId: string, ids: readonly string[]): string[] {
        const previous = this.read(sessionId)
        const gone: string[] = []
        for (const id of previous) if (!ids.includes(id)) gone.push(id)
        this.write(sessionId, new Set(ids))
        return gone
    }

    forget(sessionId: string): void {
        this.served.delete(sessionId)
        try {
            if (typeof localStorage !== 'undefined') localStorage.removeItem(SERVED_SCHEDULES_KEY + sessionId)
        } catch {
            // Best effort.
        }
    }

    /** Put an id back among the served, for the next list to ask of again. */
    keep(sessionId: string, id: string): void {
        this.read(sessionId).add(id)
        this.write(sessionId, this.read(sessionId))
    }
}

/**
 * Take away the scheduled rows the hub no longer holds. Called with every
 * task list a page is served: an id served before and not pending now is
 * asked of the hub's rows — a task cancelled elsewhere left no row, and a
 * prompt the hub took back is `cancelled` — and in those two cases the row
 * is cancelled in the old Web's own word (`message-cancelled`, which drops
 * every copy of it). A row that exists and is on its way is left alone: the
 * fired prompt's own row replaces it in place.
 */
export async function settleGoneSchedules(ctx: RouteContext, sessionId: string, pending: readonly PendingScheduledTask[]): Promise<void> {
    const gone = ctx.facade.servedSchedules.note(sessionId, pending.map((task) => scheduledMessageId(task.taskId)))
    if (gone.length === 0) return
    const bridge = ctx.facade.ensureBridge(ctx.token)
    for (const id of gone) {
        let state: Record<string, unknown> | null | undefined
        try {
            const raw = await coreRequest(ctx, 'POST', `/api/v1/sessions/${encodeURIComponent(sessionId)}/messages/states`, { body: { localIds: [id] } })
            const rows = isRecord(raw) && Array.isArray(raw.states) ? raw.states.filter(isRecord) : []
            state = rows.find((row) => asString(row.localId) === id) ?? null
        } catch {
            state = undefined
        }
        if (state === undefined) {
            ctx.facade.servedSchedules.keep(sessionId, id)
        } else if (state === null || asString(state.deliveryState) === 'cancelled') {
            publishBridgeEvent(bridge, { type: 'message-cancelled', sessionId, messageId: id } as unknown as SyncEvent)
        }
    }
}
