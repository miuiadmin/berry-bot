/**
 * Session tasks (C-06, H-14): the old web's task routes on the Rust hub's
 * own, under the same names and shapes. The hub keeps the schedule and the
 * runs; a task's prompts go out through the ordinary prompt path, so the
 * session's queue, the message rows and the delivery events are the same as
 * for a person's prompts. Hub refusals (400 `invalid_request`, 409
 * `prompt_pending` / `session_archived`, 404 `task_not_found`) come through
 * as they are.
 */

import { coreRequest, parseBodyObject } from './routes-helpers'
import type { RouteDef, RouteContext } from './routes-helpers'

const ID = '([^/]+)'
const enc = encodeURIComponent

/** One call to the hub, answered with the hub's body. */
async function pass(
    ctx: RouteContext,
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    options: { body?: unknown; query?: Record<string, string> } = {}
) {
    const result = await coreRequest(ctx, method, path, {
        body: options.body,
        query: options.query
    })
    return { body: result ?? {} }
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
        handler: (ctx) => pass(ctx, 'GET', sessionTasks(ctx))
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
