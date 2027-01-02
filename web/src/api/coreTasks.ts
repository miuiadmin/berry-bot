/**
 * Native `/api/v1` adapters for session tasks (W2-03/W3-02), moved out of
 * `core-bridge/routes-tasks.ts`. The hub keeps the schedule and the runs; the
 * page's legacy task shape (`items: [{text}]`, `totalRuns`) is produced here.
 */

import type {
    SessionTaskDeleteResponse,
    SessionTaskListResponse,
    SessionTaskResponse,
    SessionTaskRunListResponse
} from '@berry/protocol'
import { publishBridgeEvent } from '@/core-bridge/events'
import { activeBridge, getDefaultCoreFacade } from '@/core-bridge/facade'
import { isOneShotTask, pendingScheduledTasks, scheduledMessageId } from '@/core-bridge/scheduled-send'
import {
    coreNativeError,
    coreNativeErrorStatus,
    isRecord,
    type CoreNativeTransport
} from './coreNative'

const enc = encodeURIComponent
type Row = Record<string, unknown>

function listedTasks(tasks: readonly unknown[]): unknown[] {
    return tasks.filter((task) => !isOneShotTask(task) || task.state !== 'active')
}

function legacyTask(raw: unknown): unknown {
    if (!isRecord(raw) || !Array.isArray(raw.items)) return raw
    const items = raw.items.map((item) => (isRecord(item) ? item : { text: String(item) }))
    const totalRuns =
        raw.kind === 'queue' ? items.length : typeof raw.maxRuns === 'number' ? raw.maxRuns : null
    return { ...raw, items, totalRuns }
}

function legacyAnswer(result: unknown): unknown {
    if (!isRecord(result)) return result
    if (Array.isArray(result.tasks)) return { ...result, tasks: result.tasks.map(legacyTask) }
    if (result.task !== undefined) return { ...result, task: legacyTask(result.task) }
    return result
}

function hubBody(body: unknown): unknown {
    if (!isRecord(body) || !Array.isArray(body.items)) return body
    return {
        ...body,
        items: body.items.map((item) => (isRecord(item) && typeof item.text === 'string' ? item.text : item))
    }
}

async function pass(
    t: CoreNativeTransport,
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    options: { body?: unknown; query?: Record<string, string>; signal?: AbortSignal; timeoutMs?: number | null } = {}
): Promise<unknown> {
    const result = await t.request(method, path, {
        body: options.body === undefined ? undefined : hubBody(options.body),
        query: options.query,
        signal: options.signal,
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {})
    })
    return legacyAnswer(result ?? {})
}

async function settleGoneSchedules(
    t: CoreNativeTransport,
    sessionId: string,
    pending: readonly ReturnType<typeof pendingScheduledTasks>[number][]
): Promise<void> {
    const facade = getDefaultCoreFacade()
    if (!facade) return
    const gone = facade.servedSchedules.note(sessionId, pending.map((task) => scheduledMessageId(task.taskId)))
    if (gone.length === 0) return
    const bridge = activeBridge()
    for (const id of gone) {
        let state: Row | null | undefined
        try {
            const raw = await t.request('POST', `/api/v1/sessions/${enc(sessionId)}/messages/states`, {
                body: { localIds: [id] }
            })
            const rows = isRecord(raw) && Array.isArray(raw.states) ? raw.states.filter(isRecord) : []
            state = rows.find((row) => row.localId === id) ?? null
        } catch {
            state = undefined
        }
        if (state === undefined) {
            facade.servedSchedules.keep(sessionId, id)
        } else if (state === null || state.deliveryState === 'cancelled') {
            if (bridge) {
                publishBridgeEvent(bridge, { type: 'message-cancelled', sessionId, messageId: id } as never)
            }
        }
    }
}

const sessionTasks = (sessionId: string): string => `/api/v1/sessions/${enc(sessionId)}/tasks`
const oneTask = (sessionId: string, taskId: string): string =>
    `${sessionTasks(sessionId)}/${enc(taskId)}`

export async function nativeListSessionTasks(
    t: CoreNativeTransport,
    sessionId: string,
    options: { signal?: AbortSignal } = {}
): Promise<SessionTaskListResponse> {
    const result = await t.request('GET', sessionTasks(sessionId), { signal: options.signal })
    if (isRecord(result) && Array.isArray(result.tasks)) {
        void settleGoneSchedules(t, sessionId, pendingScheduledTasks(result)).catch(() => {})
        return legacyAnswer({ ...result, tasks: listedTasks(result.tasks) }) as unknown as SessionTaskListResponse
    }
    return legacyAnswer(result ?? {}) as unknown as SessionTaskListResponse
}

export async function nativeCreateSessionTask(
    t: CoreNativeTransport,
    sessionId: string,
    body: Row,
    options: { signal?: AbortSignal } = {}
): Promise<SessionTaskResponse> {
    return await pass(t, 'POST', sessionTasks(sessionId), { body, signal: options.signal }) as SessionTaskResponse
}

export async function nativeListSessionTaskRuns(
    t: CoreNativeTransport,
    sessionId: string,
    limit?: number,
    options: { signal?: AbortSignal } = {}
): Promise<SessionTaskRunListResponse> {
    return await pass(t, 'GET', `${sessionTasks(sessionId)}/history`, {
        query: limit === undefined ? {} : { limit: String(limit) },
        signal: options.signal
    }) as SessionTaskRunListResponse
}

export async function nativeUpdateSessionTask(
    t: CoreNativeTransport,
    sessionId: string,
    taskId: string,
    body: Row,
    options: { signal?: AbortSignal } = {}
): Promise<SessionTaskResponse> {
    return await pass(t, 'PATCH', oneTask(sessionId, taskId), { body, signal: options.signal }) as SessionTaskResponse
}

export async function nativeDeleteSessionTask(
    t: CoreNativeTransport,
    sessionId: string,
    taskId: string,
    options: { signal?: AbortSignal } = {}
): Promise<SessionTaskDeleteResponse> {
    return await pass(t, 'DELETE', oneTask(sessionId, taskId), { signal: options.signal }) as SessionTaskDeleteResponse
}

export async function nativeRunSessionTask(
    t: CoreNativeTransport,
    sessionId: string,
    taskId: string,
    options: { signal?: AbortSignal } = {}
): Promise<SessionTaskResponse> {
    return await pass(t, 'POST', `${oneTask(sessionId, taskId)}/run`, { signal: options.signal }) as SessionTaskResponse
}

export { coreNativeError, coreNativeErrorStatus }
