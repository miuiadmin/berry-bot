import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { MACHINE_CAPABILITIES } from '@berry/protocol'
import { __resetSettingsReadCacheForTests, getSettingsFile } from '../../config/settings'
import { RpcRegistry } from '../../socket/rpcRegistry'
import { Store } from '../../store'
import type { RpcGateway } from '../../sync/rpcGateway'
import { SyncEngine } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'
import { createAgentModelConfigRoutes } from './agentModelConfig'

/** A catalog on disk before the engine starts: written synchronously here, the way a hub that ran before leaves it. */
function updateModelCatalogSyncForTest(dir: string): void {
    const settings = JSON.parse(readFileSync(getSettingsFile(dir), 'utf8')) as Record<string, unknown>
    settings.modelCatalog = {
        revision: 1,
        updatedAt: 1,
        sources: [],
        models: [],
        machines: { 'm1': { name: 'M1', collectedAt: 1, readWith: 3 } },
    }
    writeFileSync(getSettingsFile(dir), JSON.stringify(settings))
    __resetSettingsReadCacheForTests()
}

/** The two ways of the older per-machine configuration that write to machines — saving and reapplying — refuse once the model catalog is in charge or was used. */

const OLDER_CONFIG = {
    revision: 3,
    updatedAt: 1,
    defaults: { claude: { baseUrl: 'https://llm.example.com', model: 'made-up-model' } },
}
const SAVE = { defaults: { claude: { baseUrl: 'https://other.example.com', model: 'another-made-up-model' } } }
const json = (body: unknown) => ({ method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

describe('the older per-machine configuration and the model catalog', () => {
    const dirs: string[] = []
    afterEach(() => {
        __resetSettingsReadCacheForTests()
        while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
    })

    function hub(withCatalog: boolean): { dir: string; app: Hono<WebAppEnv>; pushes: string[]; ready: Promise<void> } {
        const dir = mkdtempSync(join(tmpdir(), 'berry-older-config-routes-'))
        dirs.push(dir)
        __resetSettingsReadCacheForTests()
        writeFileSync(getSettingsFile(dir), JSON.stringify({ agentModelConfig: OLDER_CONFIG }))
        // The catalog, if there is one, is on disk before any machine comes — as after a hub restart.
        if (withCatalog) {
            updateModelCatalogSyncForTest(dir)
        }
        const engine = new SyncEngine(new Store(':memory:'), {} as never, new RpcRegistry(), { broadcast() {} } as never)
        engine.setSettingsDataDirForTests(dir)
        const pushes: string[] = []
        const gateway = (engine as unknown as { rpcGateway: RpcGateway }).rpcGateway as RpcGateway & {
            applyAgentModelConfig: (machineId: string, request: { revision: number }) => Promise<unknown>
        }
        gateway.applyAgentModelConfig = async (machineId, request) => {
            pushes.push(machineId)
            return { ok: true, revision: request.revision, appliedAt: 1, flavors: {} }
        }
        // What the socket does when a runner connects, then its first heartbeat. (A metadata row the hub can read whole: a bare one is narrowed away.)
        const cache = (engine as unknown as { machineCache: { getOrCreateMachine: (id: string, metadata: unknown, runnerState: unknown, namespace: string) => unknown } }).machineCache
        cache.getOrCreateMachine('m1', { host: 'm1.local', platform: 'darwin', happyCliVersion: '0.36.7', displayName: 'm1', workspaceRoots: ['/tmp'], capabilities: [MACHINE_CAPABILITIES.AgentModelConfig] }, { status: 'running' }, 'default')
        engine.handleMachineAlive({ machineId: 'm1', time: Date.now(), health: undefined })
        expect(engine.getMachine('m1')?.active).toBe(true)
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createAgentModelConfigRoutes(dir, () => engine))
        const ready = (async () => {
            if (withCatalog) await engine.getModelCatalog().ensureLoaded()
        })()
        return { dir, app, pushes, ready }
    }

    it('refuse to save and to reapply, with one code the page can know them by', async () => {
        const h = hub(true)
        await h.ready
        const saved = await h.app.request('/api/agent-model-config', json(SAVE))
        expect(saved.status).toBe(409)
        expect(await saved.json()).toEqual({ error: expect.stringContaining('model catalog'), code: 'model-catalog-in-use' })
        const reapplied = await h.app.request('/api/agent-model-config/machines/m1/reapply', { method: 'POST' })
        expect(reapplied.status).toBe(409)
        expect(await reapplied.json()).toEqual({ error: expect.stringContaining('model catalog'), code: 'model-catalog-in-use' })
        expect(h.pushes).toEqual([])
    })

    it('still save and reapply on a hub that never had a catalog', async () => {
        const h = hub(false)
        await h.ready
        const saved = await h.app.request('/api/agent-model-config', json(SAVE))
        expect(saved.status).toBe(200)
        const reapplied = await h.app.request('/api/agent-model-config/machines/m1/reapply', { method: 'POST' })
        expect(reapplied.status).toBe(200)
        expect(h.pushes).toContain('m1')
    })
})
