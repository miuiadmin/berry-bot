/**
 * Session tasks (C-06, H-14): the old web's task routes on the Rust hub's
 * own, under the same names and shapes. The hub keeps the schedule and the
 * runs; a task's prompts go out through the ordinary prompt path, so the
 * session's queue, the message rows and the delivery events are the same as
 * for a person's prompts. Hub refusals (400 `invalid_request`, 409
 * `prompt_pending` / `session_archived`, 404 `task_not_found`) come through
 * as they are.
 *
 * One thing is translated: the old web's task carries its prompts as
 * `{ text }` entries and says with `totalRuns` how many sends end the task
 * on its own, while the hub's task lists the prompts as strings and leaves
 * that to be read off `maxRuns` and the item list. Everything else is the
 * hub's, under the old names.
 */

import { isRecord } from './index'
import { isOneShotTask, pendingScheduledTasks, settleGoneSchedules } from './scheduled-send'
import { coreRequest, parseBodyObject } from './routes-helpers'
import type { RouteDef, RouteContext } from './routes-helpers'

const ID = '([^/]+)'
const enc = encodeURIComponent

/**
 * The tasks the old web lists as tasks. A scheduled send — a one-shot task,
 * while it is active — is not one of them: it is the pending panel's 定时发送
 * row (`./scheduled-send`), listed there once with its own ✎ and ✕, never
 * again beside itself as a "loop" of one run. One that is paused is listed
 * like any task, since only here can it be resumed or deleted.
 */
function listedTasks(tasks: readonly unknown[]): unknown[] {
    return tasks.filter((task) => !isOneShotTask(task) || task.state !== 'active')
}

/** The hub's task in the old web's shape. Anything that is not a task is left alone. */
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

/** What the old web writes: a queue's prompts as `{ text }` entries, which the hub takes as strings. */
function hubBody(body: unknown): unknown {
    if (!isRecord(body) || !Array.isArray(body.items)) return body
    return {
        ...body,
        items: body.items.map((item) => (isRecord(item) && typeof item.text === 'string' ? item.text : item))
    }
}

/** One call to the hub, answered with the hub's body in the old web's shape. */
async function pass(
    ctx: RouteContext,
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    options: { body?: unknown; query?: Record<string, string> } = {}
) {
    const result = await coreRequest(ctx, method, path, {
        body: options.body === undefined ? undefined : hubBody(options.body),
        query: options.query
    })
    return { body: legacyAnswer(result ?? {}) }
}

const sessionTasks = (ctx: RouteContext): string =>
    `/api/v1/sessions/${enc(ctx.params[0]!)}/tasks`
const oneTask = (ctx: RouteContext): string =>
    `${sessionTasks(ctx)}/${enc(ctx.params[1]!)}`

export const taskRoutes: RouteDef[] = [
    {
        method: 'GET',
        pattern: new RegExp(`^/api/sessions/${ID}/tasks$`),
        name: 'listSessionTasks',
        handler: async (ctx) => {
            const result = await coreRequest(ctx, 'GET', sessionTasks(ctx))
            if (isRecord(result) && Array.isArray(result.tasks)) {
                // The list is also where a scheduled row the hub no longer holds is taken away.
                void settleGoneSchedules(ctx, ctx.params[0]!, pendingScheduledTasks(result)).catch(() => {})
                return { body: legacyAnswer({ ...result, tasks: listedTasks(result.tasks) }) }
            }
            return { body: legacyAnswer(result ?? {}) }
        }
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${ID}/tasks$`),
        name: 'createSessionTask',
        handler: (ctx) => pass(ctx, 'POST', sessionTasks(ctx), { body: parseBodyObject(ctx.req) })
    },
    {
        method: 'GET',
        pattern: new RegExp(`^/api/sessions/${ID}/tasks/history$`),
        name: 'listSessionTaskRuns',
        handler: (ctx) => {
            const limit = ctx.query.get('limit')
            return pass(ctx, 'GET', `${sessionTasks(ctx)}/history`, {
                query: limit === null ? {} : { limit }
            })
        }
    },
    {
        method: 'PATCH',
        pattern: new RegExp(`^/api/sessions/${ID}/tasks/${ID}$`),
        name: 'updateSessionTask',
        handler: (ctx) => pass(ctx, 'PATCH', oneTask(ctx), { body: parseBodyObject(ctx.req) })
    },
    {
        method: 'DELETE',
        pattern: new RegExp(`^/api/sessions/${ID}/tasks/${ID}$`),
        name: 'deleteSessionTask',
        handler: (ctx) => pass(ctx, 'DELETE', oneTask(ctx))
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${ID}/tasks/${ID}/run$`),
        name: 'runSessionTask',
        handler: (ctx) => pass(ctx, 'POST', `${oneTask(ctx)}/run`)
    }
]
