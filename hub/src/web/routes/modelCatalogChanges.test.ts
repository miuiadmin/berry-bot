import { describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import { ModelCatalogError } from '../../sync/modelCatalogService'
import type { SyncEngine } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'
import { createModelCatalogRoutes } from './modelCatalog'

/**
 * The changes that take things out of the catalog or move them, and what a
 * refusal looks like on the wire: `{ error, code }` plus what came with the
 * refusal (for example `machines`), with the status the catalog asks for.
 */

const status = { disabled: false, broken: null, catalog: null, machines: [] }
const seen: Array<[string, unknown[]]> = []
const service = {
    deleteSource: async (...args: unknown[]) => { seen.push(['deleteSource', args]); return status },
    deleteModel: async (...args: unknown[]) => { seen.push(['deleteModel', args]); return status },
    updateSource: async (...args: unknown[]) => { seen.push(['updateSource', args]); return status },
    collectMachine: async (...args: unknown[]) => { seen.push(['collectMachine', args]); return status },
    forgetMachine: async (...args: unknown[]) => { seen.push(['forgetMachine', args]); return status },
    acknowledgeUnreadable: async (...args: unknown[]) => { seen.push(['acknowledgeUnreadable', args]); return status },
    status: async () => status,
}
const app = new Hono<WebAppEnv>()
app.use('*', async (c, next) => {
    c.set('namespace', 'default')
    await next()
})
app.route('/api', createModelCatalogRoutes(() => ({ getModelCatalog: () => service } as unknown as SyncEngine)))

describe('model catalog changes on the wire', () => {
    it('delete a gateway, delete a model, and move a gateway to another address', async () => {
        expect((await app.request('/api/model-catalog/sources/src_aaaaaaaa', { method: 'DELETE' })).status).toBe(200)
        expect(seen.at(-1)).toEqual(['deleteSource', ['src_aaaaaaaa']])
        expect((await app.request('/api/model-catalog/models/m_00000001', { method: 'DELETE' })).status).toBe(200)
        expect(seen.at(-1)).toEqual(['deleteModel', ['m_00000001']])
        const moved = await app.request('/api/model-catalog/sources/src_aaaaaaaa', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ baseUrl: 'https://moved.example.com/v1' }) })
        expect(moved.status).toBe(200)
        expect(seen.at(-1)).toEqual(['updateSource', ['src_aaaaaaaa', { baseUrl: 'https://moved.example.com/v1' }]])
        // A body carrying a key is refused before the catalog hears of it, with or without an address.
        expect((await app.request('/api/model-catalog/sources/src_aaaaaaaa', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ baseUrl: 'https://moved.example.com', apiKey: 'a-made-up-key-0001' }) })).status).toBe(400)
        expect((await app.request('/api/model-catalog/sources/src_aaaaaaaa', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ baseUrl: 'not a url' }) })).status).toBe(400)
    })

    it('answer a refusal with its code, what came with it, and the status it asks for', async () => {
        const refusing = { getModelCatalog: () => ({
            deleteSource: async () => { throw new ModelCatalogError('gateway-in-use', 'held by m-home', 409, { machines: ['m-home'] }) },
            deleteModel: async () => { throw new ModelCatalogError('model-in-use', 'used on m-home', 409, { machines: ['m-home'] }) },
            updateSource: async () => { throw new ModelCatalogError('name-taken', 'taken', 409) },
            collectMachine: async () => { throw new ModelCatalogError('catalog-broken', 'not served: migration-failed', 503) },
            status: async () => status,
        }) } as unknown as SyncEngine
        const other = new Hono<WebAppEnv>()
        other.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        other.route('/api', createModelCatalogRoutes(() => refusing))

        const gateway = await other.request('/api/model-catalog/sources/src_aaaaaaaa', { method: 'DELETE' })
        expect(gateway.status).toBe(409)
        expect(await gateway.json()).toEqual({ error: 'held by m-home', code: 'gateway-in-use', machines: ['m-home'] })
        const model = await other.request('/api/model-catalog/models/m_00000001', { method: 'DELETE' })
        expect(model.status).toBe(409)
        expect(await model.json()).toEqual({ error: 'used on m-home', code: 'model-in-use', machines: ['m-home'] })
        const name = await other.request('/api/model-catalog/sources/src_aaaaaaaa', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Other' }) })
        expect(await name.json()).toEqual({ error: 'taken', code: 'name-taken' })
        const broken = await other.request('/api/model-catalog/machines/m1/collect', { method: 'POST' })
        expect(broken.status).toBe(503)
        expect(await broken.json()).toEqual({ error: 'not served: migration-failed', code: 'catalog-broken' })
    })

    it('forget a machine, and acknowledge a catalog that could not be read', async () => {
        expect((await app.request('/api/model-catalog/machines/m-gone', { method: 'DELETE' })).status).toBe(200)
        expect(seen.at(-1)).toEqual(['forgetMachine', ['m-gone']])
        expect((await app.request('/api/model-catalog/unreadable/acknowledge', { method: 'POST' })).status).toBe(200)
        expect(seen.at(-1)).toEqual(['acknowledgeUnreadable', []])
    })

    it('answer a read, a probe or a discovery that did not work with its code, not with a success', async () => {
        const failing = { getModelCatalog: () => ({
            collectMachine: async () => { throw new ModelCatalogError('timeout', 'The machine could not be read (timeout)', 409, { lastReadError: { at: 1, code: 'timeout' } }) },
            probeMachine: async () => { throw new ModelCatalogError('no-machine-online', 'No machine that holds a key for this gateway is connected', 409) },
            discover: async () => { throw new ModelCatalogError('no-machine-online', 'No machine that holds a key for this gateway is connected', 409) },
            status: async () => status,
        }) } as unknown as SyncEngine
        const other = new Hono<WebAppEnv>()
        other.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        other.route('/api', createModelCatalogRoutes(() => failing))
        const read = await other.request('/api/model-catalog/machines/m1/collect', { method: 'POST' })
        expect(read.status).toBe(409)
        expect(await read.json()).toEqual({ error: 'The machine could not be read (timeout)', code: 'timeout', lastReadError: { at: 1, code: 'timeout' } })
        expect((await other.request('/api/model-catalog/machines/m1/probe', { method: 'POST' })).status).toBe(409)
        expect((await other.request('/api/model-catalog/sources/src_aaaaaaaa/discover', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(409)
    })

    it('answers the status with a reason of its own when the status itself cannot be read', async () => {
        const failing = { getModelCatalog: () => ({ status: async () => { throw new Error('Cannot read /tmp/a-home/settings.json. Please fix or remove the file and restart.') } }) } as unknown as SyncEngine
        const other = new Hono<WebAppEnv>()
        other.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        other.route('/api', createModelCatalogRoutes(() => failing))
        const response = await other.request('/api/model-catalog')
        expect(response.status).toBe(503)
        expect(await response.json()).toEqual({ error: 'The status of the model catalog could not be read: Cannot read /tmp/a-home/settings.json. Please fix or remove the file and restart.', code: 'catalog-status-unavailable' })
    })

    it('are for the hub owner only', async () => {
        const other = new Hono<WebAppEnv>()
        other.use('*', async (c, next) => {
            c.set('namespace', 'team-x')
            await next()
        })
        other.route('/api', createModelCatalogRoutes(() => ({ getModelCatalog: () => service } as unknown as SyncEngine)))
        expect((await other.request('/api/model-catalog/sources/src_aaaaaaaa', { method: 'DELETE' })).status).toBe(403)
        expect((await other.request('/api/model-catalog/models/m_00000001', { method: 'DELETE' })).status).toBe(403)
        expect((await other.request('/api/model-catalog/machines/m-gone', { method: 'DELETE' })).status).toBe(403)
        expect((await other.request('/api/model-catalog/unreadable/acknowledge', { method: 'POST' })).status).toBe(403)
    })
})
