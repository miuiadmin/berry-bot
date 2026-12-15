import { expect, test } from 'bun:test'
import { Hono } from 'hono'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MACHINE_CAPABILITIES } from '@berry/protocol'
import { Store } from '../../store'
import type { SyncEngine } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'
import { createMachinesRoutes } from './machines'

function fixture(store: Store, launch: (id: string) => Promise<unknown>, unavailable = false, version = '0.1.10', reserved = false) {
    const app = new Hono<WebAppEnv>()
    const engine = {
        getMachine: () => ({ namespace: 'dev', metadata: { happyCliVersion: version, capabilities: [MACHINE_CAPABILITIES.AgentAvailability, ...(reserved ? [MACHINE_CAPABILITIES.ReservedSpawn] : [])] } }),
        spawnSession: (...args: unknown[]) => launch((args.at(-1) as { reservedSessionId: string }).reservedSessionId),
        resolveSessionAccess: (sessionId: string) => ({ ok: true, sessionId }),
        listRecoveryItems: () => unavailable ? null : [{ sessionId: 's', status: 'waiting', reason: 'device_offline', actionId: 'private' }]
    } as unknown as SyncEngine
    app.use('*', async (c, next) => {
        c.set('namespace', c.req.header('ns') ?? 'dev')
        c.set('userId', Number(c.req.header('uid') ?? '1'))
        await next()
    })
    app.route('/api', createMachinesRoutes(() => engine, { creations: store.creations }))
    return {
        get: (headers?: Record<string,string>) => app.request('/api/machines/m/spawn/key', { headers }),
        recovery: (ns: string) => app.request('/api/machines/m/recovery', { headers: { ns } }),
        post: (directory = '/tmp', machine = 'm') => app.request(`/api/machines/${machine}/spawn`, {
            method: 'POST', body: JSON.stringify({ requestId: 'key', directory, agent: 'claude' }),
            headers: { 'content-type': 'application/json' }
        })
    }
}

test('a lost spawn acknowledgement survives concurrent replay and Core reopen; scope and target cannot drift', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'berry-create-'))
    const path = join(dir, 'store.db')
    let store = new Store(path)
    let calls = 0
    const entered = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const launch = async (id: string) => {
        calls++
        store.sessions.getOrCreateSession(`cli-${id}`, { path: '/tmp', machineId: 'm' }, null, 'dev', undefined, undefined, undefined, id)
        entered.resolve()
        await finish.promise
        return { type: 'success', sessionId: id }
    }
    try {
        let request = fixture(store, launch)
        const first = request.post()
        await entered.promise
        expect(await (await request.post()).json()).toMatchObject({ code: 'spawn_pending' })
        expect((await request.post('/changed')).status).toBe(409)
        expect((await request.post('/tmp', 'other')).status).toBe(409)
        finish.resolve()
        const original = await (await first).json()
        expect(original).toMatchObject({ type: 'success' })
        store.close()
        store = new Store(path)
        request = fixture(store, launch)
        expect(await (await request.get()).json()).toEqual(original)
        expect(await (await request.post()).json()).toEqual(original)
        expect((await request.get({ ns: 'other' })).status).toBe(403)
        expect((await request.get({ uid: '2' })).status).toBe(404)
        expect((await request.recovery('other')).status).toBe(403)
        expect(await (await request.recovery('dev')).text()).not.toContain('private')
        expect(calls).toBe(1)
    } finally {
        store.close()
        rmSync(dir, { recursive: true, force: true })
    }
})

test('ambiguous external result never creates a second child or exposes a preallocated stub', async () => {
    const store = new Store(':memory:')
    let calls = 0
    try {
        const req = fixture(store, async () => { calls++; throw new Error('response lost') })
        expect((await req.post()).status).toBe(409)
        expect(await (await req.get()).json()).toMatchObject({ code: 'spawn_unknown' })
        expect((await req.post()).status).toBe(409)
        expect(calls).toBe(1)
    } finally { store.close() }
})

test('late device adoption proves creation but a timeout or reservation alone does not', async () => {
    const store = new Store(':memory:')
    let reserved = ''
    let launches = 0
    const meta = { path: '/tmp', host: 'fixture', flavor: 'claude', machineId: 'm', startedBy: 'runner', startedFromRunner: true }
    try {
        const req = fixture(store, async id => {
            launches++
            reserved = id
            store.sessions.getOrCreateSession(`machine-spawn:${id}`, meta, null, 'dev', undefined, undefined, undefined, id)
            throw new Error('ack lost')
        })
        expect((await req.post()).status).toBe(409)
        expect((await req.get()).status).toBe(409)
        store.sessions.adoptPreallocatedSession(reserved, `cli-${reserved}`, {
            ...meta, hostPid: 123, hostStartMarker: 'original-process'
        }, { controlledByUser: false }, 'dev')
        const result = { type: 'success', sessionId: reserved }
        expect(await (await req.get()).json()).toEqual(result)
        expect(await (await req.post()).json()).toEqual(result)
        const created = store.sessions.getSession(reserved)!
        store.sessions.updateSessionMetadata(reserved, { ...meta, machineId: 'other' }, created.metadataVersion, 'dev')
        expect((await req.get()).status).toBe(409)
        expect((await req.post()).status).toBe(409)
        expect(launches).toBe(1)
    } finally { store.close() }
})

test('a successful RPC with an unadopted session cannot accept the initial draft', async () => {
    const store = new Store(':memory:')
    try {
        const req = fixture(store, async id => {
            store.sessions.getOrCreateSession(`machine-spawn:${id}`, { path: '/tmp', machineId: 'm' }, null, 'dev', undefined, undefined, undefined, id)
            return { type: 'success', sessionId: id }
        })
        expect((await req.post()).status).toBe(409)
        expect((await req.get()).status).toBe(409)
    } finally { store.close() }
})

test('unreadable recovery report is not an empty successful inventory', async () => {
    const store = new Store(':memory:')
    try {
        const r = await fixture(store, async () => undefined, true).recovery('dev')
        expect(r.status).toBe(503)
        expect(r.headers.get('Retry-After')).toBe('3')
        expect(r.headers.get('Cache-Control')).toBe('no-store')
        expect(await r.json()).toMatchObject({ code: 'recovery_unavailable' })
    } finally { store.close() }
})

test('rejects unproven device launches before RPC, while an explicitly capable build keeps its receipt across downgrade', async () => {
    const store = new Store(':memory:')
    let calls = 0
    const launch = async (id: string) => {
        calls++
        store.sessions.getOrCreateSession(`cli-${id}`, { path: '/tmp', machineId: 'm' }, null, 'dev', undefined, undefined, undefined, id)
        return { type: 'success', sessionId: id }
    }
    try {
        const old = fixture(store, launch, false, 'unrecognized')
        const rejected = await (await old.post()).json()
        expect(rejected).toMatchObject({ type: 'error', childStarted: false, code: 'runner_upgrade_required' })
        expect(calls).toBe(0)
        const newer = fixture(store, launch, false, 'unrecognized', true)
        expect(await (await newer.post()).json()).toMatchObject({ type: 'error', childStarted: false })
        expect(calls).toBe(0)
        const another = new Store(':memory:')
        try {
            const started = await (await fixture(another, async id => {
                calls++
                another.sessions.getOrCreateSession(`cli-${id}`, { path: '/tmp', machineId: 'm' }, null, 'dev', undefined, undefined, undefined, id)
                return { type: 'success', sessionId: id }
            }, false, 'custom', true).post()).json()
            expect(started).toMatchObject({ type: 'success' })
            expect(await (await fixture(another, launch, false, 'legacy').post()).json()).toEqual(started)
            expect(calls).toBe(1)
        } finally { another.close() }
    } finally { store.close() }
})


test.each(['0.1.9', '0.1.10', '0.1.11', '0.1.12', '0.2.0', '0.36.7'])('legacy v%s reservation is accepted only for the exact adopted identity', async version => {
    const store = new Store(':memory:')
    const calls: string[] = []
    try {
        const req = fixture(store, async id => {
            calls.push(id)
            store.sessions.getOrCreateSession(`machine-spawn:${id}`, { path: '/tmp', machineId: 'm' }, null, 'dev', undefined, undefined, undefined, id)
            const adopted = store.sessions.adoptPreallocatedSession(id, `cli-${id}`, {
                path: '/tmp', machineId: 'm', host: 'fixture', flavor: 'claude', startedBy: 'runner'
            }, null, 'dev')
            return {type: 'success', sessionId: adopted.id}
        }, false, version)
        const first = await req.post()
        expect(calls).toHaveLength(1)
        expect(await first.json()).toEqual({type: 'success', sessionId: calls[0]})
        expect(await (await req.get()).json()).toEqual({type: 'success', sessionId: calls[0]})
        expect(await (await req.post()).json()).toEqual({type: 'success', sessionId: calls[0]})
        expect(calls).toHaveLength(1)
    } finally { store.close() }
})
