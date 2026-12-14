import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { Hono } from 'hono'
import { RpcTargetMissingError, RpcTimeoutError } from '../../sync/rpcGateway'
import type { SyncEngine } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'
import { createMachinesRoutes } from './machines'
import { createSessionsRoutes } from './sessions'

const raw = { success: true, availableModels: [{ modelId: 'test', name: 'Test' }] }

let previous: string | undefined
beforeEach(() => {
    previous = process.env.BERRY_AGENT_DIRECTORY
    process.env.BERRY_AGENT_DIRECTORY = '1'
})
afterEach(() => {
    if (previous === undefined) delete process.env.BERRY_AGENT_DIRECTORY
    else process.env.BERRY_AGENT_DIRECTORY = previous
})

it('disables only the new endpoints', async () => {
    process.env.BERRY_AGENT_DIRECTORY = '0'
    const { app, load } = fixture()
    for (const scope of ['sessions', 'machines']) {
        const res = await app.request(`/${scope}/a/agent-directory?flavor=codex&section=models`)
        expect(res.status).toBe(409)
        expect(res.headers.get('cache-control')).toBe('no-store')
        expect(await res.json()).toMatchObject({ code: 'agent_directory_unavailable' })
    }
    expect(load).not.toHaveBeenCalled()
    expect((await app.request('/machines/a/codex-models')).status).toBe(200)
})

function fixture() {
    const state = { owner: 'team', persisted: true, active: true, flavor: 'codex', id: 'a', connected: true }
    const load = mock(async (..._args: unknown[]): Promise<object> => raw)
    const engine = {
        canReadTimeline: () => state.persisted,
        canReadMachineDirectory: () => state.persisted,
        getMachine: () => ({ id: 'a', namespace: state.owner }),
        resolveSessionAccess: (_id: string, namespace: string) => namespace !== state.owner
            ? { ok: false, reason: 'access-denied' }
            : {
                ok: true, sessionId: state.id,
                session: { id: state.id, active: state.active, namespace, metadata: { flavor: state.flavor } }
            },
        listCodexModelsForSession: load,
        listCodexModelsForMachine: load,
        listOpencodeReasoningEffortOptionsForSession: load,
        listOpencodeModelsForCwd: load,
        listOpencodeModelVariantsForMachine: load,
        listAgyModelsForMachine: load
    } as unknown as SyncEngine
    const app = new Hono<WebAppEnv>()
    app.use('*', async (c, next) => {
        c.set('namespace', c.req.header('namespace') ?? 'team')
        c.set('userId', Number(c.req.header('uid') ?? '1'))
        await next()
    })
    const getEngine = () => state.connected ? engine : null
    app.route('/', createMachinesRoutes(getEngine))
    app.route('/', createSessionsRoutes(getEngine))
    return { app, state, load }
}

for (const scope of ['machine', 'session'] as const) {
    const base = `/${scope}s/a/`
    const url = `${base}agent-directory?flavor=codex&section=models`
    describe(`${scope} agent directory`, () => {
        it('shares only in-flight work per principal, including legacy requests, not responses', async () => {
            const { app, load } = fixture()
            const [a, b, other, legacy] = await Promise.all([
                app.request(url), app.request(url), app.request(url, { headers: { uid: '2' } }),
                app.request(`${base}codex-models`)
            ])
            expect(load).toHaveBeenCalledTimes(2)
            for (const res of [a, b, other]) {
                expect(res.status).toBe(200)
                expect(res.headers.get('cache-control')).toBe('no-store')
                expect(await res.json()).toMatchObject({ contract: 1, scope, id: 'a', flavor: 'codex', section: 'models' })
            }
            expect(await legacy.json()).toEqual(raw)
            await app.request(url)
            expect(load).toHaveBeenCalledTimes(3)
        })

        it('rejects other namespaces and unavailable engines before RPC', async () => {
            const { app, state, load } = fixture()
            const denied = await app.request(url, { headers: { namespace: 'other' } })
            expect(denied.status).toBe(403)
            expect(denied.headers.get('cache-control')).toBe('no-store')
            state.connected = false
            expect((await app.request(url)).status).toBe(503)
            expect(load).not.toHaveBeenCalled()
        })

        it('rechecks each caller after the shared RPC, even on errors', async () => {
            const { app, state, load } = fixture()
            load.mockImplementation(async () => {
                state.owner = 'other'
                return raw
            })
            const results = await Promise.all([app.request(url), app.request(url)])
            expect(results.map(r => r.status)).toEqual([403, 403])
            expect(load).toHaveBeenCalledTimes(1)
            state.owner = 'team'
            load.mockImplementation(async () => {
                state.owner = 'other'
                throw new Error('private')
            })
            expect((await app.request(url)).status).toBe(403)
        })

        it('discards stale cached access when the durable target disappears mid-flight', async () => {
            const { app, state, load } = fixture()
            load.mockImplementation(async () => {
                state.persisted = false
                return raw
            })
            expect((await app.request(url)).status).toBe(404)
            expect((await app.request(url)).status).toBe(404)
            expect(load).toHaveBeenCalledTimes(1)
        })

        it('retains legacy RPC error responses and drops failed flights', async () => {
            const { app, load } = fixture()
            for (const error of [new RpcTimeoutError('models', 10), new RpcTargetMissingError('models', 'socket-disconnected'), new Error('failed')]) {
                load.mockImplementation(async () => { throw error })
                const res = await app.request(url)
                const old = await app.request(`${base}codex-models`)
                expect(res.status).toBe(error.constructor === Error ? 500 : 503)
                expect(await res.json()).toEqual(await old.json())
            }
            expect(load).toHaveBeenCalledTimes(6)
        })

        it('returns a stable error for malformed provider data without exposing it', async () => {
            const { app, load } = fixture()
            load.mockResolvedValue({ success: 'private' })
            const res = await app.request(url)
            expect(res.status).toBe(502)
            expect(await res.json()).toEqual({ code: 'agent_directory_invalid_response', error: 'Invalid agent directory response' })
        })

        it('accepts only explicitly supported flavor/section pairs', async () => {
            const { app, load } = fixture()
            for (const query of ['flavor=codex', 'flavor=codex&section=variants', 'flavor=constructor&section=models', 'flavor=codex&section=models&namespace=team', 'flavor=codex&section=models&section=variants']) {
                expect((await app.request(`${base}agent-directory?${query}`)).status).toBe(400)
            }
            expect(load).not.toHaveBeenCalled()
        })
    })
}

it('keeps machine cwd and refresh semantics and separates different arguments', async () => {
    const { app, load } = fixture()
    const url = '/machines/a/agent-directory?flavor=opencode&section=models'
    expect((await app.request(url)).status).toBe(400)
    await Promise.all([app.request(`${url}&cwd=%20%2Fa`), app.request(`${url}&cwd=%2Fb`)])
    expect(load).toHaveBeenCalledTimes(2)
    expect(load).toHaveBeenCalledWith('a', '/a')
    expect(load).toHaveBeenCalledWith('a', '/b')
    const agy = '/machines/a/agent-directory?flavor=agy&section=models'
    await Promise.all([app.request(agy), app.request(`${agy}&refresh=true`)])
    expect(load).toHaveBeenCalledWith('a', { refresh: false })
    expect(load).toHaveBeenCalledWith('a', { refresh: true })
    load.mockResolvedValue({ success: true, variants: { test: ['low'] } })
    const variants = '/machines/a/agent-directory?flavor=opencode&section=variants'
    expect(await (await app.request(variants)).json()).toMatchObject({ section: 'variants' })
    expect(load).toHaveBeenCalledWith('a', null)
    await app.request(`${variants}&cwd=%20%2Fa`)
    expect(load).toHaveBeenCalledWith('a', ' /a')
})

it('checks session activity, flavor and resolved identity across effort RPCs', async () => {
    const { app, state, load } = fixture()
    const url = '/sessions/a/agent-directory?flavor=opencode&section=efforts'
    expect((await app.request(url)).status).toBe(400)
    state.flavor = 'opencode'
    state.active = false
    expect((await app.request(url)).status).toBe(409)
    expect(load).not.toHaveBeenCalled()
    state.active = true
    load.mockImplementationOnce(async () => {
        state.id = 'b'
        return raw
    })
    expect((await app.request(url)).status).toBe(404)
    expect((await app.request(url)).status).toBe(404)
    expect(load).toHaveBeenCalledTimes(1)
    state.id = 'a'
    load.mockImplementationOnce(async () => {
        state.persisted = false
        return raw
    })
    expect((await app.request(url)).status).toBe(404)
    expect((await app.request(url)).status).toBe(404)
    expect(load).toHaveBeenCalledTimes(2)
    state.persisted = true
    load.mockResolvedValue({ success: true, options: [] })
    expect(await (await app.request(url)).json()).toMatchObject({ id: 'a', section: 'efforts' })
    expect(load).toHaveBeenCalledWith('a')
})
