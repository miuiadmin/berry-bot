/**
 * Bots (G-05, H-15): the old web's bot routes on the Rust hub's own, under
 * the same names and shapes. The hub keeps the bot, its home chat and the
 * ledger of its work; the old Web's contract (`shared/src/bots.ts`) is what
 * the hub answers, field for field. Hub refusals (400 `invalid_request`,
 * 403 `bot_only` / `not_bot_home_chat`, 404 `bot_not_found`, 409 `name_taken`
 * / `item_closed`) come through in the old Web's error envelope, their
 * message as the hub worded it.
 *
 * The item write routes answer bodies the contract does not name (the item
 * and its event); the old Web does not read them — it refetches the ledger
 * and the needs-you feed — so they are passed on untouched.
 *
 * Changes are told by the hub (`hub.bots.changed`, see `events.ts`), which
 * the old Web hears as `bots-changed` / `bot-items-changed`.
 */

import { coreRequest, parseBodyObject } from './routes-helpers'
import type { RouteDef, RouteContext } from './routes-helpers'

const ID = '([^/]+)'
const enc = encodeURIComponent

const bots = (): string => '/api/v1/bots'
const oneBot = (ctx: RouteContext): string => `${bots()}/${enc(ctx.params[0]!)}`
const items = (ctx: RouteContext): string => `${oneBot(ctx)}/items`
const oneItem = (ctx: RouteContext): string => `${items(ctx)}/${enc(ctx.params[1]!)}`

/** One call to the hub, answered with the hub's body. */
async function pass(
    ctx: RouteContext,
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    body?: unknown
) {
    const result = await coreRequest(ctx, method, path, { body })
    return { body: result ?? {} }
}

export const botRoutes: RouteDef[] = [
    {
        method: 'GET',
        pattern: /^\/api\/bots$/,
        name: 'listBots',
        handler: (ctx) => pass(ctx, 'GET', bots())
    },
    {
        method: 'POST',
        pattern: /^\/api\/bots$/,
        name: 'createBot',
        handler: (ctx) => pass(ctx, 'POST', bots(), parseBodyObject(ctx.req))
    },
    {
        method: 'GET',
        pattern: new RegExp(`^/api/bots/${ID}$`),
        name: 'getBot',
        handler: (ctx) => pass(ctx, 'GET', oneBot(ctx))
    },
    {
        method: 'PATCH',
        pattern: new RegExp(`^/api/bots/${ID}$`),
        name: 'updateBot',
        handler: (ctx) => pass(ctx, 'PATCH', oneBot(ctx), parseBodyObject(ctx.req))
    },
    {
        method: 'DELETE',
        pattern: new RegExp(`^/api/bots/${ID}$`),
        name: 'deleteBot',
        handler: (ctx) => pass(ctx, 'DELETE', oneBot(ctx))
    },
    {
        method: 'GET',
        pattern: new RegExp(`^/api/bots/${ID}/items$`),
        name: 'listBotItems',
        handler: (ctx) => pass(ctx, 'GET', items(ctx))
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/bots/${ID}/items$`),
        name: 'createBotItem',
        handler: (ctx) => pass(ctx, 'POST', items(ctx), parseBodyObject(ctx.req))
    },
    {
        method: 'PATCH',
        pattern: new RegExp(`^/api/bots/${ID}/items/${ID}$`),
        name: 'updateBotItem',
        handler: (ctx) => pass(ctx, 'PATCH', oneItem(ctx), parseBodyObject(ctx.req))
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/bots/${ID}/items/${ID}/ask$`),
        name: 'askBotItem',
        handler: (ctx) => pass(ctx, 'POST', `${oneItem(ctx)}/ask`, parseBodyObject(ctx.req))
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/bots/${ID}/items/${ID}/comments$`),
        name: 'commentBotItem',
        handler: (ctx) => pass(ctx, 'POST', `${oneItem(ctx)}/comments`, parseBodyObject(ctx.req))
    },
    {
        method: 'GET',
        pattern: new RegExp(`^/api/bots/${ID}/items/${ID}/events$`),
        name: 'listBotItemEvents',
        handler: (ctx) => pass(ctx, 'GET', `${oneItem(ctx)}/events`)
    },
    {
        method: 'GET',
        pattern: new RegExp(`^/api/bots/${ID}/needs-you$`),
        name: 'listBotNeedsYou',
        handler: (ctx) => pass(ctx, 'GET', `${oneBot(ctx)}/needs-you`)
    },
    {
        method: 'GET',
        pattern: new RegExp(`^/api/bots/${ID}/workers$`),
        name: 'listBotWorkers',
        handler: (ctx) => pass(ctx, 'GET', `${oneBot(ctx)}/workers`)
    }
]
