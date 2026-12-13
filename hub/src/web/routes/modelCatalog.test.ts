import { describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import type { SyncEngine } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'
import { createModelCatalogRoutes } from './modelCatalog'

/** The catalog as the page gets it: the gateways as they are stored (nothing in them is a secret), and who holds a key for what. */
const status = {
    disabled: false,
    catalog: {
        revision: 3,
        updatedAt: 10,
        sources: [{ id: 'src_aaaaaaaa', name: 'Home', baseUrl: 'https://gw.example.com', discoveredAt: null, claude: { authEnvName: 'ANTHROPIC_AUTH_TOKEN', context1m: true } }],
        models: [{ id: 'm_00000001', sourceId: 'src_aaaaaaaa', model: 'glm-5.4', agents: ['claude'], shownInPicker: true, origin: 'machine' }],
    },
    machines: [{ machineId: 'm1', name: 'Home', online: true, capable: true, collectedAt: 1, claude: { status: 'managed' }, dsh: { status: 'not-collected' }, reachability: {}, holds: { claude: 'src_aaaaaaaa', dsh: [] } }],
}

function createApp(namespace: string, engine: SyncEngine | null) {
    const app = new Hono<WebAppEnv>()
    app.use('*', async (c, next) => {
        c.set('namespace', namespace)
        await next()
    })
    app.route('/api', createModelCatalogRoutes(() => engine))
    return app
}

const json = (body: unknown) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

describe('model catalog routes', () => {
    it('are for the hub owner only', async () => {
        const app = createApp('team-alpha', {} as SyncEngine)
        const endpoints: Array<[string, string]> = [
            ['GET', '/api/model-catalog'],
            ['GET', '/api/model-catalog/calls'],
            ['PATCH', '/api/model-catalog/sources/src_aaaaaaaa'],
            ['POST', '/api/model-catalog/models'],
            ['PATCH', '/api/model-catalog/models/m_00000001'],
            ['POST', '/api/model-catalog/models/shown'],
            ['POST', '/api/model-catalog/sources/src_aaaaaaaa/discover'],
            ['POST', '/api/model-catalog/machines/m1/collect'],
            ['POST', '/api/model-catalog/machines/m1/probe'],
            ['DELETE', '/api/model-catalog'],
        ]
        for (const [method, path] of endpoints) {
            const response = await app.request(path, { method, headers: { 'content-type': 'application/json' }, body: method === 'GET' ? undefined : '{}' })
            expect(response.status).toBe(403)
            expect((await response.json() as { error?: string }).error).not.toContain('••••')
        }
    })

    it('need the hub engine', async () => {
        const app = createApp('default', null)
        expect((await app.request('/api/model-catalog')).status).toBe(503)
        expect((await app.request('/api/model-catalog/calls')).status).toBe(503)
        expect((await app.request('/api/model-catalog/models/shown', json({ ids: ['m_00000001'], shown: true }))).status).toBe(503)
    })

    it('shows the catalog as it is stored, and nothing is cached', async () => {
        const calls: string[] = []
        const engine = { getModelCatalog: () => ({ status: async () => { calls.push('status'); return status } }) } as unknown as SyncEngine
        const app = createApp('default', engine)
        const response = await app.request('/api/model-catalog')
        expect(response.status).toBe(200)
        expect(response.headers.get('cache-control')).toBe('no-store')
        const body = await response.json() as typeof status
        expect(body).toEqual(status)
        // No key, and no hint of one: there is none in the catalog to hint at.
        expect(JSON.stringify(body)).not.toMatch(/KeyHint|"apiKey"/)
        expect(body.catalog?.sources[0]?.claude).toEqual({ authEnvName: 'ANTHROPIC_AUTH_TOKEN', context1m: true })
        expect(body.machines[0]?.holds).toEqual({ claude: 'src_aaaaaaaa', dsh: [] })
    })

    it('shows the record of calls, of one machine when asked; only a name that can be one is taken', async () => {
        const asked: Array<unknown[]> = []
        const record = { retainedDays: 7, calls: [{ at: 1, sessionId: 's1', caller: 'm1', provider: null, gateway: 'src_aaaaaaaa', model: null, end: 'refused', reason: 'no session token', bytesIn: 0, bytesOut: 0, ms: 0 }] }
        const service = { status: async () => status, calls: async (...args: unknown[]) => { asked.push(args); return record } }
        const app = createApp('default', { getModelCatalog: () => service } as unknown as SyncEngine)
        const all = await app.request('/api/model-catalog/calls')
        expect(all.status).toBe(200)
        expect(all.headers.get('cache-control')).toBe('no-store')
        expect(await all.json()).toEqual(record)
        expect(asked).toEqual([[]])
        const mine = await app.request('/api/model-catalog/calls?machineId=m1')
        expect(mine.status).toBe(200)
        expect(asked[1]).toEqual(['m1'])
        // A machine id is a name of 1 to 128 characters, nothing else.
        expect((await app.request('/api/model-catalog/calls?machineId=')).status).toBe(400)
        expect((await app.request('/api/model-catalog/calls?machineId=' + 'm'.repeat(129))).status).toBe(400)
        expect((await app.request('/api/model-catalog/calls?machineId=%20%20')).status).toBe(400)
        expect(asked).toHaveLength(2)
    })

    it('takes no key in any change: a body that carries one is refused before the catalog hears of it', async () => {
        const seen: Array<[string, unknown[]]> = []
        const service = {
            updateSource: async (...args: unknown[]) => { seen.push(['updateSource', args]); return status },
            status: async () => status,
        }
        const app = createApp('default', { getModelCatalog: () => service } as unknown as SyncEngine)
        for (const body of [{ claudeKey: 'a-new-key-4444' }, { dshKey: 'a-new-key-4444' }, { claudeKey: 'a-new-key-4444', context1m: false }, { apiKey: 'a-new-key-4444' }]) {
            const refused = await app.request('/api/model-catalog/sources/src_aaaaaaaa', { ...json(body), method: 'PATCH' })
            expect(refused.status).toBe(400)
            expect(await refused.text()).not.toContain('a-new-key-4444')
        }
        expect(seen).toEqual([])
        // The name, the fast model and the [1m] rule are the owner's to set.
        const edited = await app.request('/api/model-catalog/sources/src_aaaaaaaa', { ...json({ name: 'Mine', fastModel: 'glm-4.6', context1m: false }), method: 'PATCH' })
        expect(edited.status).toBe(200)
        expect(seen).toEqual([['updateSource', ['src_aaaaaaaa', { name: 'Mine', fastModel: 'glm-4.6', context1m: false }]]])
    })

    it('pass each change to the catalog and answer with the catalog as it is now', async () => {
        const seen: Array<[string, unknown[]]> = []
        const service = {
            updateSource: async (...args: unknown[]) => { seen.push(['updateSource', args]); return status },
            addModel: async (...args: unknown[]) => { seen.push(['addModel', args]); return status },
            updateModel: async (...args: unknown[]) => { seen.push(['updateModel', args]); return status },
            setShown: async (...args: unknown[]) => { seen.push(['setShown', args]); return status },
            discover: async (...args: unknown[]) => { seen.push(['discover', args]); return status },
            collectMachine: async (...args: unknown[]) => { seen.push(['collectMachine', args]); return status },
            // Since the probe says why nothing was tried, the route asks it whether it worked.
            probeMachine: async (...args: unknown[]) => { seen.push(['probeMachine', args]); return { ok: true } },
            disable: async (...args: unknown[]) => { seen.push(['disable', args]); return status },
            status: async () => status,
        }
        const app = createApp('default', { getModelCatalog: () => service } as unknown as SyncEngine)

        const renamed = await app.request('/api/model-catalog/sources/src_aaaaaaaa', { ...json({ name: 'Mine', fastModel: null, context1m: false }), method: 'PATCH' })
        expect(renamed.status).toBe(200)
        expect(seen[0]).toEqual(['updateSource', ['src_aaaaaaaa', { name: 'Mine', fastModel: null, context1m: false }]])
        // The answer is the catalog as it is now.
        expect(await renamed.json()).toEqual(status)

        expect((await app.request('/api/model-catalog/models', json({ sourceId: 'src_aaaaaaaa', model: 'glm-4.6', name: 'GLM 4.6' }))).status).toBe(200)
        expect(seen[1]).toEqual(['addModel', [{ sourceId: 'src_aaaaaaaa', model: 'glm-4.6', name: 'GLM 4.6' }]])
        expect((await app.request('/api/model-catalog/models/m_00000001', { ...json({ shownInPicker: false }), method: 'PATCH' })).status).toBe(200)
        expect(seen[2]).toEqual(['updateModel', ['m_00000001', { shownInPicker: false }]])
        expect((await app.request('/api/model-catalog/models/shown', json({ ids: ['m_00000001'], shown: true }))).status).toBe(200)
        expect(seen[3]).toEqual(['setShown', [{ ids: ['m_00000001'], shown: true }]])
        expect((await app.request('/api/model-catalog/sources/src_aaaaaaaa/discover', json({ machineId: 'm1' }))).status).toBe(200)
        expect(seen[4]).toEqual(['discover', ['src_aaaaaaaa', 'm1']])
        expect((await app.request('/api/model-catalog/machines/m1/collect', { method: 'POST' })).status).toBe(200)
        expect(seen[5]).toEqual(['collectMachine', ['m1', { byOwner: true }]])
        expect((await app.request('/api/model-catalog/machines/m1/probe', { method: 'POST' })).status).toBe(200)
        expect(seen[6]).toEqual(['probeMachine', ['m1', true]])
        expect((await app.request('/api/model-catalog', { method: 'DELETE' })).status).toBe(200)
        expect(seen[7]).toEqual(['disable', []])
    })

    it('say no to a request it cannot make sense of, and pass on what the catalog refuses', async () => {
        const service = {
            updateSource: async () => { throw new Error('Gateway not found') },
            status: async () => status,
        }
        const app = createApp('default', { getModelCatalog: () => service } as unknown as SyncEngine)
        // A blank name means "keep the name"; a number where a model name belongs does not parse.
        const invalid = await app.request('/api/model-catalog/sources/src_aaaaaaaa', { ...json({ name: '   ', fastModel: 5 }), method: 'PATCH' })
        expect(invalid.status).toBe(400)
        expect((await invalid.json() as { issues: Array<{ path: string }> }).issues.map((issue) => issue.path)).toEqual(['fastModel'])
        expect((await app.request('/api/model-catalog/models/shown', json({ ids: [], shown: true }))).status).toBe(400)
        expect((await app.request('/api/model-catalog/models', json({ sourceId: 'nope', model: 'x' }))).status).toBe(400)
        const refused = await app.request('/api/model-catalog/sources/src_zzzzzzzz', { ...json({ name: 'x' }), method: 'PATCH' })
        expect(refused.status).toBe(409)
        expect((await refused.json() as { error?: string }).error).toBe('Gateway not found')
    })
})
