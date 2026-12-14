import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { MACHINE_CAPABILITIES, RPC_TARGET_MISSING_ERROR_CODE } from '@berry/protocol'
import { __resetSettingsReadCacheForTests } from '../../config/settings'
import { RpcTargetMissingError, RpcTimeoutError } from '../../sync/rpcGateway'
import { AgentModelConfigNotConfiguredError } from '../../sync/agentModelConfigCoordinator'
import type { Machine, SyncEngine } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'
import { createAgentModelConfigRoutes } from './agentModelConfig'

function createApp(
    dataDir: string,
    namespace: string,
    engine: SyncEngine | null = null
) {
    const app = new Hono<WebAppEnv>()
    app.use('*', async (c, next) => {
        c.set('namespace', namespace)
        await next()
    })
    app.route('/api', createAgentModelConfigRoutes(dataDir, () => engine))
    return app
}

describe('agentModelConfig routes', () => {
    const dirs: string[] = []

    function createTempDir(): string {
        const dir = mkdtempSync(join(tmpdir(), 'berry-agent-model-routes-'))
        dirs.push(dir)
        return dir
    }

    afterEach(() => {
        __resetSettingsReadCacheForTests()
        while (dirs.length > 0) {
            rmSync(dirs.pop()!, { recursive: true, force: true })
        }
    })

    it('rejects non-owner namespaces with 403 on all endpoints', async () => {
        const dir = createTempDir()
        const app = createApp(dir, 'team-alpha')

        expect((await app.request('/api/agent-model-config')).status).toBe(403)
        expect((await app.request('/api/agent-model-config', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ defaults: {} }),
        })).status).toBe(403)
        expect((await app.request('/api/agent-model-config/machines/m1/reapply', {
            method: 'POST',
        })).status).toBe(403)
        expect((await app.request('/api/agent-model-config/preview', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ defaults: {} }),
        })).status).toBe(403)
        expect((await app.request('/api/agent-model-config/machines/m1/inspect')).status).toBe(403)
    })

    it('POST preview validates the body, answers with what the engine says, and needs an engine', async () => {
        const dir = createTempDir()
        const previewResult = { revision: 2, machines: [{ machineId: 'm1', name: 'Home', online: true, capable: true, outcome: 'previewed', flavors: {} }] }
        const seen: unknown[] = []
        const engine = {
            previewAgentModelConfig: async (input: unknown) => { seen.push(input); return previewResult },
        } as unknown as SyncEngine
        const app = createApp(dir, 'default', engine)

        const bad = await app.request('/api/agent-model-config/preview', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ defaults: { claude: { baseUrl: 'ftp://x' } } }),
        })
        expect(bad.status).toBe(400)

        const good = await app.request('/api/agent-model-config/preview', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ defaults: { claude: { baseUrl: 'https://llm.example.com' } } }),
        })
        expect(good.status).toBe(200)
        expect(good.headers.get('cache-control')).toBe('no-store')
        expect(await good.json()).toEqual(previewResult)
        expect(seen).toEqual([{ defaults: { claude: { baseUrl: 'https://llm.example.com' } } }])

        const withoutEngine = createApp(dir, 'default', null)
        expect((await withoutEngine.request('/api/agent-model-config/preview', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ defaults: {} }),
        })).status).toBe(503)
    })

    it('GET inspect needs an online, capable machine and maps runner errors', async () => {
        const dir = createTempDir()
        let machine: Machine | undefined
        let inspectImpl: () => Promise<unknown> = async () => ({
            claude: { filePath: '/home/me/.claude/settings.json', exists: true, managedEnv: { ANTHROPIC_MODEL: 'glm-5.4[1m]' }, credentialPresent: true },
            dsh: { supported: false, note: 'custom server', command: 'x', args: [], profile: '', overlayActive: false, provider: null, model: null, models: [], baseURL: null, envBaseUrl: null, ownProvider: null, ownModel: null, ownModels: [], ownBaseURL: null, uncarriableKeys: [] },
        })
        const engine = {
            getMachine: (id: string) => (machine && machine.id === id ? machine : undefined),
            inspectAgentModelConfig: async () => await inspectImpl(),
        } as unknown as SyncEngine
        const app = createApp(dir, 'default', engine)
        const cap = { capabilities: [MACHINE_CAPABILITIES.AgentModelConfig] }
        const online = () => ({ id: 'm1', namespace: 'default', active: true, metadata: cap }) as unknown as Machine

        expect((await app.request('/api/agent-model-config/machines/m1/inspect')).status).toBe(404)
        machine = { id: 'm1', namespace: 'default', active: false, metadata: cap } as unknown as Machine
        expect((await app.request('/api/agent-model-config/machines/m1/inspect')).status).toBe(409)
        machine = { id: 'm1', namespace: 'default', active: true, metadata: { capabilities: [] } } as unknown as Machine
        expect((await app.request('/api/agent-model-config/machines/m1/inspect')).status).toBe(409)

        machine = online()
        const ok = await app.request('/api/agent-model-config/machines/m1/inspect')
        expect(ok.status).toBe(200)
        expect((await ok.json() as { claude: { managedEnv: unknown } }).claude.managedEnv).toEqual({ ANTHROPIC_MODEL: 'glm-5.4[1m]' })

        inspectImpl = async () => { throw new RpcTargetMissingError('m1:inspect-agent-model-config', 'handler-not-registered') }
        expect((await app.request('/api/agent-model-config/machines/m1/inspect')).status).toBe(503)
        inspectImpl = async () => { throw new RpcTimeoutError('m1:inspect-agent-model-config', 30_000) }
        expect((await app.request('/api/agent-model-config/machines/m1/inspect')).status).toBe(504)
        inspectImpl = async () => { throw new Error('dsh --dump-config failed') }
        const failed = await app.request('/api/agent-model-config/machines/m1/inspect')
        expect(failed.status).toBe(500)
        expect((await failed.json() as { error: string }).error).toBe('dsh --dump-config failed')
    })

    it('GET returns null config when inert, PUT validates, saves, and bumps revision', async () => {
        const dir = createTempDir()
        const app = createApp(dir, 'default')

        const getRes = await app.request('/api/agent-model-config')
        expect(getRes.status).toBe(200)
        expect(await getRes.json()).toEqual({ config: null, machines: [] })

        const badRes = await app.request('/api/agent-model-config', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ defaults: { claude: { baseUrl: 'not-a-url' } } }),
        })
        expect(badRes.status).toBe(400)

        const putRes = await app.request('/api/agent-model-config', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                defaults: {
                    claude: {
                        baseUrl: 'https://llm.example.com',
                        model: 'glm-5.4[1m]',
                    },
                },
            }),
        })
        expect(putRes.status).toBe(200)
        const saved = await putRes.json() as { config: { revision: number; defaults: { claude?: { baseUrl?: string } } } }
        expect(saved.config.revision).toBe(1)
        expect(saved.config.defaults.claude?.baseUrl).toBe('https://llm.example.com')
    })

    it('POST reapply enforces capability (409), offline (409), and maps RPC errors (503/504/400)', async () => {
        const dir = createTempDir()
        let machine: Machine | undefined
        let reapplyImpl: () => Promise<unknown> = async () => ({
            machine: {
                machineId: 'm1',
                name: 'Home',
                online: true,
                capable: true,
                state: 'synced',
                appliedRevision: 1,
                targetRevision: 1,
                lastSyncAt: 1000,
                lastError: null,
                flavors: {},
            },
            applyResult: {
                ok: true,
                revision: 1,
                appliedAt: 1000,
                flavors: {},
            },
        })
        const engine = {
            getMachine: (id: string) => (machine && machine.id === id ? machine : undefined),
            reapplyAgentModelConfig: async () => await reapplyImpl(),
        } as unknown as SyncEngine

        const app = createApp(dir, 'default', engine)

        // Unknown machine -> 404
        expect((await app.request('/api/agent-model-config/machines/m1/reapply', { method: 'POST' })).status).toBe(404)

        // Offline machine -> 409
        machine = {
            id: 'm1',
            namespace: 'default',
            active: false,
            metadata: { capabilities: [MACHINE_CAPABILITIES.AgentModelConfig] },
        } as unknown as Machine
        expect((await app.request('/api/agent-model-config/machines/m1/reapply', { method: 'POST' })).status).toBe(409)

        // Online without capability -> 409 runner_upgrade_required
        machine = {
            id: 'm1',
            namespace: 'default',
            active: true,
            metadata: { capabilities: [] },
        } as unknown as Machine
        const upgradeRes = await app.request('/api/agent-model-config/machines/m1/reapply', { method: 'POST' })
        expect(upgradeRes.status).toBe(409)
        expect((await upgradeRes.json() as { code: string }).code).toBe('runner_upgrade_required')

        // Online capable machine
        machine = {
            id: 'm1',
            namespace: 'default',
            active: true,
            metadata: { capabilities: [MACHINE_CAPABILITIES.AgentModelConfig] },
        } as unknown as Machine

        reapplyImpl = async () => { throw new AgentModelConfigNotConfiguredError() }
        expect((await app.request('/api/agent-model-config/machines/m1/reapply', { method: 'POST' })).status).toBe(400)

        reapplyImpl = async () => { throw new RpcTargetMissingError('m1:apply-agent-model-config', 'handler-not-registered') }
        const missingRes = await app.request('/api/agent-model-config/machines/m1/reapply', { method: 'POST' })
        expect(missingRes.status).toBe(503)
        expect((await missingRes.json() as { code: string }).code).toBe(RPC_TARGET_MISSING_ERROR_CODE)

        reapplyImpl = async () => { throw new RpcTimeoutError('m1:apply-agent-model-config', 30_000) }
        expect((await app.request('/api/agent-model-config/machines/m1/reapply', { method: 'POST' })).status).toBe(504)

        reapplyImpl = async () => ({
            machine: {
                machineId: 'm1',
                name: 'Home',
                online: true,
                capable: true,
                state: 'synced',
                appliedRevision: 1,
                targetRevision: 1,
                lastSyncAt: 1000,
                lastError: null,
                flavors: {},
            },
            applyResult: { ok: true, revision: 1, appliedAt: 1000, flavors: {} },
        })
        expect((await app.request('/api/agent-model-config/machines/m1/reapply', { method: 'POST' })).status).toBe(200)
    })
})
