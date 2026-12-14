import { Hono, type Context } from 'hono'
import { z } from 'zod'
import {
    AddModelCatalogModelRequestSchema,
    SetModelCatalogModelsShownRequestSchema,
    UpdateModelCatalogModelRequestSchema,
    UpdateModelCatalogSourceRequestSchema,
} from '@berry/protocol/modelCatalog'
import { ModelCatalogError } from '../../sync/modelCatalogService'
import type { SyncEngine } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'
import { requireSyncEngine } from './guards'

const OWNER_ONLY_ERROR = 'The model catalog is only available to the hub owner'

/** The hub's engine for an owner of the default namespace; a 403 / 503 response otherwise. */
function catalog(c: Context<WebAppEnv>, getSyncEngine: () => SyncEngine | null): SyncEngine | Response {
    if (c.get('namespace') !== 'default') {
        return c.json({ error: OWNER_ONLY_ERROR }, 403)
    }
    return requireSyncEngine(c, getSyncEngine)
}

async function parseBody<S extends z.ZodTypeAny>(c: Context<WebAppEnv>, schema: S): Promise<z.infer<S> | Response> {
    const json = await c.req.json().catch(() => null)
    const parsed = schema.safeParse(json ?? {})
    if (!parsed.success) {
        return c.json({
            error: 'Invalid request',
            issues: parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
        }, 400)
    }
    return parsed.data
}

/** Runs one change and answers with the catalog as it is now. No key arrives in any of them: there is none to change. */
async function run(c: Context<WebAppEnv>, engine: SyncEngine, work: () => Promise<unknown>): Promise<Response> {
    c.header('Cache-Control', 'no-store')
    try {
        await work()
        return c.json(await engine.getModelCatalog().status())
    } catch (error) {
        // What the catalog refuses on purpose: said with its code (and what came with it), with the status it asks for.
        if (error instanceof ModelCatalogError) return c.json({ error: error.message, code: error.code, ...(error.extra ?? {}) }, error.status as 409 | 503)
        return c.json({ error: error instanceof Error ? error.message : 'The model catalog could not be changed' }, 409)
    }
}

const DiscoverRequestSchema = z.object({ machineId: z.string().trim().min(1).max(128).optional() }).strict()
const CallsQuerySchema = z.object({ machineId: z.string().trim().min(1).max(128).optional() }).strict()

export function createModelCatalogRoutes(getSyncEngine: () => SyncEngine | null): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()

    app.get('/model-catalog', async (c) => {
        const engine = catalog(c, getSyncEngine)
        if (engine instanceof Response) return engine
        c.header('Cache-Control', 'no-store')
        try {
            return c.json(await engine.getModelCatalog().status())
        } catch (error) {
            // The page must learn why it cannot be told: not a bare 500.
            return c.json({ error: `The status of the model catalog could not be read: ${error instanceof Error ? error.message : String(error)}`, code: 'catalog-status-unavailable' }, 503)
        }
    })

    /** The hub's record of the calls that went through its entry — of one machine when `machineId` names it. Never a key, a token, or content. */
    app.get('/model-catalog/calls', async (c) => {
        const engine = catalog(c, getSyncEngine)
        if (engine instanceof Response) return engine
        c.header('Cache-Control', 'no-store')
        const query = CallsQuerySchema.safeParse({ machineId: c.req.query('machineId') })
        if (!query.success) return c.json({ error: 'Invalid request' }, 400)
        return c.json(await engine.getModelCatalog().calls(query.data.machineId))
    })

    app.patch('/model-catalog/sources/:id', async (c) => {
        const engine = catalog(c, getSyncEngine)
        if (engine instanceof Response) return engine
        const body = await parseBody(c, UpdateModelCatalogSourceRequestSchema)
        if (body instanceof Response) return body
        return await run(c, engine, () => engine.getModelCatalog().updateSource(c.req.param('id'), body))
    })

    // Delete a gateway nobody holds a key for, with its models (409 `gateway-in-use`, with `machines`, otherwise).
    app.delete('/model-catalog/sources/:id', async (c) => {
        const engine = catalog(c, getSyncEngine)
        if (engine instanceof Response) return engine
        return await run(c, engine, () => engine.getModelCatalog().deleteSource(c.req.param('id')))
    })

    // Delete a model (409 `model-in-use`, with `machines`, for one a machine still runs on).
    app.delete('/model-catalog/models/:id', async (c) => {
        const engine = catalog(c, getSyncEngine)
        if (engine instanceof Response) return engine
        return await run(c, engine, () => engine.getModelCatalog().deleteModel(c.req.param('id')))
    })

    app.post('/model-catalog/models', async (c) => {
        const engine = catalog(c, getSyncEngine)
        if (engine instanceof Response) return engine
        const body = await parseBody(c, AddModelCatalogModelRequestSchema)
        if (body instanceof Response) return body
        return await run(c, engine, () => engine.getModelCatalog().addModel(body))
    })

    app.patch('/model-catalog/models/:id', async (c) => {
        const engine = catalog(c, getSyncEngine)
        if (engine instanceof Response) return engine
        const body = await parseBody(c, UpdateModelCatalogModelRequestSchema)
        if (body instanceof Response) return body
        return await run(c, engine, () => engine.getModelCatalog().updateModel(c.req.param('id'), body))
    })

    // Ticks or unticks several models at once: the tick list and the "show more models" dialog.
    app.post('/model-catalog/models/shown', async (c) => {
        const engine = catalog(c, getSyncEngine)
        if (engine instanceof Response) return engine
        const body = await parseBody(c, SetModelCatalogModelsShownRequestSchema)
        if (body instanceof Response) return body
        return await run(c, engine, () => engine.getModelCatalog().setShown(body))
    })

    // The page's "read again" for every machine that is online: the list is what they have now.
    app.post('/model-catalog/collect', async (c) => {
        const engine = catalog(c, getSyncEngine)
        if (engine instanceof Response) return engine
        return await run(c, engine, () => engine.getModelCatalog().collectAll())
    })

    // Forget a machine the hub no longer lists, or one that is away (`gone: true` or offline in the status): its record goes.
    app.delete('/model-catalog/machines/:id', async (c) => {
        const engine = catalog(c, getSyncEngine)
        if (engine instanceof Response) return engine
        return await run(c, engine, () => engine.getModelCatalog().forgetMachine(c.req.param('id')))
    })

    // The owner saw that the stored catalog could not be read (`unreadable: true` in the status): the hub may write a new one.
    app.post('/model-catalog/unreadable/acknowledge', async (c) => {
        const engine = catalog(c, getSyncEngine)
        if (engine instanceof Response) return engine
        return await run(c, engine, () => engine.getModelCatalog().acknowledgeUnreadable())
    })

    app.post('/model-catalog/sources/:id/discover', async (c) => {
        const engine = catalog(c, getSyncEngine)
        if (engine instanceof Response) return engine
        const body = await parseBody(c, DiscoverRequestSchema)
        if (body instanceof Response) return body
        return await run(c, engine, () => engine.getModelCatalog().discover(c.req.param('id'), body.machineId))
    })

    app.post('/model-catalog/machines/:id/collect', async (c) => {
        const engine = catalog(c, getSyncEngine)
        if (engine instanceof Response) return engine
        return await run(c, engine, () => engine.getModelCatalog().collectMachine(c.req.param('id'), { byOwner: true }))
    })

    app.post('/model-catalog/machines/:id/probe', async (c) => {
        const engine = catalog(c, getSyncEngine)
        if (engine instanceof Response) return engine
        const machineId = c.req.param('id')
        return await run(c, engine, async () => {
            const probed = await engine.getModelCatalog().probeMachine(machineId, true)
            if (!probed.ok) throw new ModelCatalogError(probed.code, `The gateways could not be tried from machine ${machineId} (${probed.code})`)
        })
    })

    app.delete('/model-catalog', async (c) => {
        const engine = catalog(c, getSyncEngine)
        if (engine instanceof Response) return engine
        return await run(c, engine, () => engine.getModelCatalog().disable())
    })

    return app
}
