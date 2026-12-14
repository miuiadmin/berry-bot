import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import { AGENT_FLAVORS, getPermissionModesForFlavor, supportsModelChange } from '@berry/protocol'
import { AgentProfileSchema, AgentDirectorySchema, restoreAgentDirectory } from '@berry/protocol/agentDirectory'
import { Store } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import { SyncEngine } from '../sync/syncEngine'
import { createAgentProfileRoutes, describeAgent, projectAgentDirectory } from './agentDirectory'
import type { WebAppEnv } from './middleware/auth'

describe('agent directory v1', () => {
    it('projects all existing provider shapes without a second copy of the listing', () => {
        const samples = [
            ['codex', { models: [{ id: 'b', displayName: 'B', isDefault: true, supportedReasoningEfforts: ['high'], serviceTiers: ['fast'] }] }],
            ['claude', { catalogRevision: 1, availableModels: [{ value: 'src_001:a', displayName: 'A', effortLevels: [], available: false, unavailableReason: 'offline' }] }],
            ['dsh', { availableModels: [{ modelId: '["foo", "bar"]', name: '中文', reasoningEfforts: [{ value: 'deep' }] }], currentEffortId: null, effortOptions: [] }],
            ['cursor', { availableModels: [{ modelId: 'base' }], cliModelSkus: [{ modelId: 'base[fast]' }], parameterized: true }],
            ['pi', { availableModels: [{ provider: 'A', modelId: 'same', thinkingLevelMap: { low: null } }, { provider: 'B', modelId: 'same' }] }],
            ['hermes', { availableModels: [{ modelId: 'provider:model' }], currentModelId: null }],
            ['opencode', { availableModels: [], currentModelId: 'provider/x' }],
            ['grok', { availableModels: [{ modelId: 'x', reasoningEfforts: [{ value: 'high', isDefault: true }] }], autoPermissionModeSupported: false }],
            ['kimi', { availableModels: [{ modelId: 'alias', provider: 'service' }] }],
            ['copilot', { availableModels: [{ modelId: 'id' }] }],
            ['zcode', { availableModels: [{ modelId: 'sku' }] }],
            ['agy', { availableModels: [{ modelId: 'model' }] }]
        ] as const
        for (const [flavor, data] of samples) {
            const raw = { success: true, ...data }
            const scope = flavor === 'agy' || flavor === 'claude' ? 'machine' : 'session'
            const projected = projectAgentDirectory(scope, 'id', flavor, 'models', raw)
            expect(projected.meta).not.toHaveProperty('models')
            expect(projected.meta).not.toHaveProperty('availableModels')
            expect(restoreAgentDirectory(projected)).toEqual(raw)
        }
    })
    it('keeps absent vs empty sections, option order, variants and unavailable providers', () => {
        for (const raw of [{ success: false, error: 'offline' }, { success: true, options: [] },
            { success: true, currentValue: null, targetModelId: 'a', options: [{ value: 'deep', name: 'Deep' }] }]) {
            expect(restoreAgentDirectory(projectAgentDirectory('session', 'id', 'opencode', 'efforts', raw))).toEqual(raw)
        }
        const raw = { success: true, variants: { 'foo/bar': ['a', 'b'] } }
        expect(restoreAgentDirectory(projectAgentDirectory('machine', 'id', 'opencode', 'variants', raw))).toEqual(raw)
    })
    it('rejects invalid identities, capabilities and duplicated control fields', () => {
        const row = projectAgentDirectory('machine', 'id', 'pi', 'models', { success: true, availableModels: [{ modelId: 'a', provider: 'b' }] })
        for (const patch of [{ contract: '1' }, { id: '' }, { flavor: 'other' }, { meta: { success: false } },
            { hasItems: false }, { capabilities: { ...row.capabilities, steer: 1 } }, { items: [{ id: 'x', extra: {} }] },
            { items: [{ id: 'x', extra: { modelId: 'wrong', provider: 'b' } }] }]) {
            expect(AgentDirectorySchema.safeParse({ ...row, ...patch }).success).toBe(false)
        }
    })
})

describe('authenticated session profile', () => {
    let store: Store, engine: SyncEngine, app: Hono<WebAppEnv>, saved: string | undefined
    beforeEach(() => {
        saved = process.env.BERRY_AGENT_DIRECTORY
        process.env.BERRY_AGENT_DIRECTORY = '1'
        store = new Store(':memory:')
        engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
        engine.stop()
        app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => { c.set('namespace', 'me'); c.set('userId', 1); await next() })
        app.route('/', createAgentProfileRoutes(() => engine))
    })
    afterEach(() => {
        if (saved === undefined) delete process.env.BERRY_AGENT_DIRECTORY
        else process.env.BERRY_AGENT_DIRECTORY = saved
        store.close()
    })
    it('describes every registered flavor without probing its runner', async () => {
        for (const flavor of AGENT_FLAVORS) {
            const session = engine.getOrCreateSession(flavor, { path: '/fixture', host: 'local', flavor }, null, 'me')
            session.active = true
            const response = await app.request(`/sessions/${session.id}/agent-profile`)
            expect(response.headers.get('cache-control')).toContain('no-store')
            const profile = AgentProfileSchema.parse(await response.json())
            expect(profile.flavor).toBe(flavor)
            expect(profile.capabilities.modelChange).toBe(supportsModelChange(flavor))
            expect(profile.capabilities.permissionModes).toEqual([...getPermissionModesForFlavor(flavor)])
            expect(profile.capabilities.label).toBeTruthy()
        }
    })
    it('narrows live permissions by session and rejects stale or foreign access', async () => {
        const s = engine.getOrCreateSession('local', { path: '/p', host: 'h', flavor: 'codex' }, { controlledByUser: true }, 'me')
        const path = `/sessions/${s.id}/agent-profile`
        s.active = true
        expect(describeAgent('codex', s)).toMatchObject({ modelChange: false, reasoningEffort: false, remote: false, steer: false })
        expect(describeAgent('opencode', s).permissionModes).not.toContain('plan')
        Object.assign(s.metadata!, { capabilities: { concurrentClients: true } })
        expect(describeAgent('codex', s)).toMatchObject({ modelChange: true, reasoningEffort: true, remote: true })
        s.active = false
        expect(describeAgent('codex', s)).toMatchObject({ modelChange: false, reasoningEffort: false, activeSteer: false })
        process.env.BERRY_AGENT_DIRECTORY = 'true'
        expect((await app.request(path)).status).toBe(409)
        process.env.BERRY_AGENT_DIRECTORY = '1'
        const foreign = engine.getOrCreateSession('foreign', { path: '/p' }, null, 'foreign')
        expect((await app.request(`/sessions/${foreign.id}/agent-profile`)).status).toBe(403)
        store.sessions.deleteSession(s.id, 'me')
        expect((await app.request(path)).status).toBe(404)
    })
})
