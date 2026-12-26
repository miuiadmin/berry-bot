/**
 * W2.3 legacy model-catalog routes → the Rust hub's `/api/v1/model-catalog`.
 *
 * The settings page's model catalog (gateways, models, what each machine
 * uses and can reach, the record of the calls that went through the hub's
 * entry) is the Rust hub's own: every route here is the hub's route under
 * its old name, with the page's request and answer as they were.
 *
 *   - `GET /api/model-catalog` → the hub's status. The hub's `broken` is a
 *     sentence of its own where the page has two fixed words; the page gets
 *     its word and the sentence beside it (`brokenReason`).
 *   - `GET /api/model-catalog/calls?machineId=` → the calls, for that machine.
 *   - Every write (a gateway renamed or readdressed, a model added, renamed,
 *     ticked or deleted, models discovered, machines read or probed again or
 *     forgotten, the catalog switched off) → the hub's route; the hub answers
 *     each with the whole status, which is what the page swaps in.
 *   - A refusal (409 `gateway-in-use`, `name-taken`, `model-in-use`; 503
 *     when a machine's runner is not connected) is the hub's own, with the
 *     code and what it says beside it.
 *
 * Nothing here is answered in place of the hub: a catalog the hub cannot
 * serve is a catalog the page cannot show.
 */

import { isRecord } from './index'
import { coreRequest, parseBodyObject } from './routes-helpers'
import type { HandlerResult, RouteContext, RouteDef } from './routes-helpers'

const ID = '([^/]+)'
const BASE = '/api/v1/model-catalog'

/** What the page shows when the hub's status did not come as an object. */
const NO_STATUS = { disabled: null, broken: null, unreadable: false, catalog: null, machines: [] }

/** The page has two words for a list it cannot use; the hub says why in a sentence. */
function statusForPage(status: unknown): Record<string, unknown> {
    if (!isRecord(status)) return { ...NO_STATUS }
    const brokenReason = typeof status.broken === 'string' && status.broken.trim() ? status.broken : null
    return {
        ...status,
        broken: brokenReason ? 'migration-failed' : null,
        ...(brokenReason ? { brokenReason } : {})
    }
}

async function getCatalog(ctx: RouteContext): Promise<HandlerResult> {
    return { body: statusForPage(await coreRequest(ctx, 'GET', BASE)) }
}

/** Forward a write to the hub's route, body as it came; the hub's status is the answer. */
function write(method: 'POST' | 'PATCH' | 'DELETE', pathOf: (id: string) => string): (ctx: RouteContext) => Promise<HandlerResult> {
    return async (ctx) => {
        const id = ctx.params[0] ?? ''
        const target = id ? pathOf(encodeURIComponent(id)) : pathOf('')
        const hasBody = ctx.req.body !== null && ctx.req.body !== undefined && ctx.req.body !== ''
        const body = hasBody ? parseBodyObject(ctx.req) : undefined
        return { body: await coreRequest(ctx, method, target, { body }) }
    }
}

export const catalogRoutes: RouteDef[] = [
    {
        method: 'GET',
        pattern: /^\/api\/model-catalog$/,
        name: 'getModelCatalog',
        handler: getCatalog
    },
    {
        method: 'DELETE',
        pattern: /^\/api\/model-catalog$/,
        name: 'deleteModelCatalog',
        handler: write('DELETE', () => BASE)
    },
    {
        method: 'GET',
        pattern: /^\/api\/model-catalog\/calls$/,
        name: 'getModelCatalogCalls',
        handler: async (ctx) => {
            const machineId = ctx.query.get('machineId')?.trim()
            return {
                body: await coreRequest(ctx, 'GET', `${BASE}/calls`, { query: machineId ? { machine: machineId } : {} })
            }
        }
    },
    {
        method: 'PATCH',
        pattern: new RegExp(`^/api/model-catalog/sources/${ID}$`),
        name: 'updateModelCatalogSource',
        handler: write('PATCH', (id) => `${BASE}/sources/${id}`)
    },
    {
        method: 'DELETE',
        pattern: new RegExp(`^/api/model-catalog/sources/${ID}$`),
        name: 'deleteModelCatalogSource',
        handler: write('DELETE', (id) => `${BASE}/sources/${id}`)
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/model-catalog/sources/${ID}/discover$`),
        name: 'discoverModelCatalogSource',
        handler: write('POST', (id) => `${BASE}/sources/${id}/discover`)
    },
    {
        method: 'POST',
        pattern: /^\/api\/model-catalog\/models$/,
        name: 'addModelCatalogModel',
        handler: write('POST', () => `${BASE}/models`)
    },
    {
        method: 'POST',
        pattern: /^\/api\/model-catalog\/models\/shown$/,
        name: 'setModelCatalogModelsShown',
        handler: write('POST', () => `${BASE}/models/shown`)
    },
    {
        method: 'PATCH',
        pattern: new RegExp(`^/api/model-catalog/models/${ID}$`),
        name: 'updateModelCatalogModel',
        handler: write('PATCH', (id) => `${BASE}/models/${id}`)
    },
    {
        method: 'DELETE',
        pattern: new RegExp(`^/api/model-catalog/models/${ID}$`),
        name: 'deleteModelCatalogModel',
        handler: write('DELETE', (id) => `${BASE}/models/${id}`)
    },
    {
        method: 'POST',
        pattern: /^\/api\/model-catalog\/collect$/,
        name: 'recollectModelCatalog',
        handler: write('POST', () => `${BASE}/collect`)
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/model-catalog/machines/${ID}/collect$`),
        name: 'recollectModelCatalogMachine',
        handler: write('POST', (id) => `${BASE}/machines/${id}/collect`)
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/model-catalog/machines/${ID}/probe$`),
        name: 'probeModelCatalogMachine',
        handler: write('POST', (id) => `${BASE}/machines/${id}/probe`)
    },
    {
        method: 'DELETE',
        pattern: new RegExp(`^/api/model-catalog/machines/${ID}$`),
        name: 'deleteModelCatalogMachine',
        handler: write('DELETE', (id) => `${BASE}/machines/${id}`)
    },
    {
        method: 'POST',
        pattern: /^\/api\/model-catalog\/unreadable\/acknowledge$/,
        name: 'acknowledgeModelCatalogUnreadable',
        handler: write('POST', () => `${BASE}/unreadable/acknowledge`)
    }
]
