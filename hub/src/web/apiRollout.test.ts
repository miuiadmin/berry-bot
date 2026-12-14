import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createConfiguration } from '../configuration'
import { afterAll, beforeAll, afterEach, beforeEach, expect, it } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { Store } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import { SyncEngine } from '../sync/syncEngine'
import { signWebJwt } from './authTokens'
import { createWebApp } from './server'
import { rolloutBucket, rolloutPercent } from './apiRollout'

const flags = ['API_ROLLOUT_PERCENT', 'API_ROLLOUT_SEED', 'API_OBSERVE', 'SESSION_COMMANDS', 'COMMAND_LEDGER',
    'TIMELINE_READ', 'TIMELINE_RANGE', 'AGENT_DIRECTORY', 'TOOL_SEMANTICS', 'PREVIEW_BATCH', 'CHANGE_CHECK']
let old: (string | undefined)[]
let store: Store
const home = mkdtempSync(join(tmpdir(), 'berry-rollout-test-'))
const originalHome = process.env.BERRY_HOME
beforeAll(async () => {
    process.env.BERRY_HOME = home
    await createConfiguration()
})
afterAll(() => {
    if (originalHome === undefined) delete process.env.BERRY_HOME
    else process.env.BERRY_HOME = originalHome
    rmSync(home, { recursive: true, force: true })
})
beforeEach(() => {
    old = flags.map(k => process.env[`BERRY_${k}`])
    for (const k of flags) process.env[`BERRY_${k}`] = '1'
    process.env.BERRY_API_ROLLOUT_PERCENT = '50'
    store = new Store(':memory:')
})
afterEach(() => {
    store.close()
    flags.forEach((k, i) => {
        if (old[i] === undefined) delete process.env[`BERRY_${k}`]
        else process.env[`BERRY_${k}`] = old[i]
    })
})

it('assigns stable nested cohorts, rejecting invalid percentage values', () => {
    const ids = Array.from({ length: 2048 }, (_, i) => i)
    const small = ids.filter(i => rolloutBucket('tenant', i) < 10)
    const large = ids.filter(i => rolloutBucket('tenant', i) < 50)
    expect(small.every(i => large.includes(i))).toBe(true)
    expect(small.length).toBeGreaterThan(130)
    expect(small.length).toBeLessThan(280)
    for (const value of ['-1', 'NaN', '101', ' 100', '10.5', '01', '']) {
        process.env.BERRY_API_ROLLOUT_PERCENT = value
        expect(rolloutPercent()).toBe(0)
    }
})

it('matches authenticated capabilities to actual admission, with receipt continuity and owner-only counters', async () => {
    const jwtSecret = randomBytes(32)
    const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
    engine.stop()
    const { id } = engine.getOrCreateSession('fixture', { path: '/x', host: 'localhost', flavor: 'dsh' }, null, 'default')
    engine.getSession(id)!.active = true
    let calls = 0
    engine.sendMessage = async () => { calls++ }
    const app = createWebApp({ store, getSyncEngine: () => engine, getSseManager: () => null, getVisibilityTracker: () => null,
        jwtSecret, vapidPublicKey: '', embeddedAssetMap: null })
    const ids = Array.from({ length: 100 }, (_, i) => i + 1)
    const inside = ids.find(i => rolloutBucket('default', i) < 50)!
    const outside = ids.find(i => rolloutBucket('default', i) >= 50)!
    const request = async (path: string, user: number, body?: unknown, ns = 'default') => app.request(`/api/${path}`, {
        method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined,
        headers: { authorization: `Bearer ${await signWebJwt(jwtSecret, user, ns)}`, 'content-type': 'application/json' }
    })
    const health = await (await app.request('/health')).json() as { capabilities: Record<string, number | undefined> }
    expect(health.capabilities.scopedCapabilities).toBe(1)
    expect(health.capabilities.sessionCommands).toBeUndefined()
    expect((await app.request('/api/client-capabilities')).status).toBe(401)
    for (const uid of [inside, outside]) {
        const incoming = await (await request('client-capabilities', uid)).json() as { capabilities: Record<string, number | undefined> }
        const seed = await (await request('bootstrap', uid)).json() as { clientCapabilities?: Record<string, number | undefined>; features: object }
        expect(incoming.capabilities).toEqual(seed.clientCapabilities ?? {})
        expect('toolSemantics' in seed.features).toBe(uid === inside)
        expect(incoming.capabilities.sessionCommands).toBe(uid === inside ? 1 : undefined)
        expect((await request(`sessions/${id}/agent-profile`, uid)).status).toBe(uid === inside ? 200 : 409)
        expect((await request('sessions/previews', uid, { contract: 1, items: [{ sessionId: id }] })).status).toBe(uid === inside ? 200 : 409)
    }
    const path = `sessions/${id}/commands`
    const cmd = { contract: 1, kind: 'send', commandId: 'canary-command-0001', payload: { text: 'private-text' } }
    expect((await request(path, outside, cmd)).status).toBe(409)
    expect((await request(path, inside, cmd)).status).toBe(200)
    process.env.BERRY_API_ROLLOUT_PERCENT = '0'
    expect((await request(path, inside, cmd)).status).toBe(200)
    expect((await request(`${path}/${cmd.commandId}`, inside)).status).toBe(200)
    expect((await request(path, inside, { ...cmd, payload: { text: 'different' } })).status).toBe(409)
    expect(calls).toBe(1)
    const stats = 'diagnostics/unified-usage'
    expect((await request(stats, inside, undefined, 'other')).status).toBe(403)
    const text = await (await request(stats, inside)).text()
    for (const secret of [id, cmd.commandId, cmd.payload.text]) expect(text).not.toContain(secret)
    const data = JSON.parse(text)
    expect(data.routes.find((r: { route: string }) => r.route.endsWith('#send')).recent)
        .toMatchObject({ requests: 4, failures: 2, conflicts: 1, withdrawals: 1 })
    process.env.BERRY_API_OBSERVE = '0'
    expect((await request(stats, inside)).status).toBe(404)
})
