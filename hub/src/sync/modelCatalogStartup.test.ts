import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MACHINE_CAPABILITIES } from '@berry/protocol'
import { setSettingsLockMaxAttemptsForTests } from '@berry/protocol/settingsFileLock'
import type { CollectModelSetupV2Response, ModelCatalog } from '@berry/protocol/modelCatalog'
import { readAgentModelConfig } from '../config/agentModelConfig'
import { mergeCollectedSetup, takeStoredKeysOutOfCatalogOnStart, updateModelCatalog } from '../config/modelCatalog'
import { __resetSettingsReadCacheForTests, getSettingsFile } from '../config/settings'
import { ModelRelayService } from '../relay/modelRelay'
import { RpcRegistry } from '../socket/rpcRegistry'
import { Store } from '../store'
import type { Machine } from './machineCache'
import { AgentModelConfigCoordinator, AgentModelConfigRetiredError } from './agentModelConfigCoordinator'
import { ModelCatalogService, type ModelCatalogServiceDeps } from './modelCatalogService'
import type { RpcGateway } from './rpcGateway'
import { SyncEngine } from './syncEngine'

/**
 * The order things happen in when the hub starts, as far as the model catalog
 * is concerned: the catalog is read before any connection is taken, the relay
 * knows the gateways before a runner's socket can open, and the older
 * per-machine configuration steps aside by what the settings file says — not
 * by which of two promise chains happens to be one layer deeper.
 */

const APPLY = 'apply-agent-model-config'
/** A per-machine configuration an owner saved before the catalog existed. */
const OLDER_CONFIG = {
    revision: 3,
    updatedAt: 1,
    defaults: { claude: { baseUrl: 'https://llm.example.com', model: 'made-up-model' } },
}
const CATALOG_CAPS = [MACHINE_CAPABILITIES.ModelCatalog, MACHINE_CAPABILITIES.ModelRelay]
const unconfigured: CollectModelSetupV2Response = {
    claude: { status: 'unconfigured', hasKey: false, seats: {} },
    dsh: { status: 'unconfigured' as const, baseUrl: null, hasKey: false, defaultModelId: null, models: [] },
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const dirs: string[] = []

/** A catalog as a hub that ran before leaves it: one machine read, no key in it. */
async function seedCatalog(dir: string, extra: Record<string, unknown> = {}): Promise<void> {
    await updateModelCatalog(dir, (current) => ({
        catalog: mergeCollectedSetup(current, 'm-first', 'First', unconfigured, 1, { readWith: 3 }),
        result: null,
    }), () => 1)
    const settings = JSON.parse(await Bun.file(getSettingsFile(dir)).text()) as Record<string, unknown>
    writeFileSync(getSettingsFile(dir), JSON.stringify({ ...settings, ...extra }, null, 2))
    // Seeded behind the read cache's back: the next reader is to see what is on disk.
    __resetSettingsReadCacheForTests()
}

describe('the model catalog and the hub starting', () => {
    beforeEach(() => { __resetSettingsReadCacheForTests() })
    afterEach(() => {
        __resetSettingsReadCacheForTests()
        while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
    })

    function tmpDir(): string {
        const dir = mkdtempSync(join(tmpdir(), 'berry-catalog-start-'))
        dirs.push(dir)
        return dir
    }

    function serviceDeps(dir: string): ModelCatalogServiceDeps {
        return {
            dataDir: () => dir,
            collect: async () => unconfigured as CollectModelSetupV2Response,
            probe: async () => ({ results: [] }),
            listMachines: () => [],
            getMachine: () => undefined,
            getSession: () => undefined,
            onCatalogChanged: () => {},
        }
    }

    it('reads the catalog once, and a question asked before the read is over waits for it', async () => {
        const dir = tmpDir()
        await seedCatalog(dir)
        const service = new ModelCatalogService(serviceDeps(dir))

        let settled = false
        const loaded = service.ensureLoaded().then((catalog) => {
            settled = true
            return catalog
        })
        // The settings file is still being read: the answer is not in yet.
        for (let turn = 0; turn < 200; turn += 1) await Promise.resolve()
        expect(settled).toBe(false)

        const catalog = await loaded
        expect(catalog?.revision).toBe(1)
        expect(service.present).toBe(true)
        // Asked again: the same answer, right away.
        expect(await service.ensureLoaded()).toEqual(catalog)
    })

    it('has the older per-machine configuration step aside by what the settings file says, not by which of two reads comes back first', async () => {
        const dir = tmpDir()
        await seedCatalog(dir, { agentModelConfig: OLDER_CONFIG })
        const machines = new Map<string, Machine>()
        const pushes: string[] = []
        // As the engine wires it: the older configuration's handler runs first and reads the settings file; the
        // catalog service is only made when the question "is the catalog in charge?" is asked, and answers from memory.
        let service: ModelCatalogService | undefined
        const coordinator = new AgentModelConfigCoordinator({
            // Wired the short way, as nothing stops a later edit from doing.
            readConfig: () => readAgentModelConfig(dir),
            listMachines: () => [...machines.values()],
            getMachine: (machineId) => machines.get(machineId),
            applyToMachine: async (machineId, request) => {
                pushes.push(machineId)
                return { ok: true, revision: request.revision, appliedAt: 1, flavors: {} }
            },
            catalogActive: () => (service ??= new ModelCatalogService(serviceDeps(dir))).present,
        })
        machines.set('m-first', { id: 'm-first', namespace: 'default', active: true, metadata: { capabilities: [MACHINE_CAPABILITIES.AgentModelConfig] } } as unknown as Machine)

        coordinator.handleRpcRegister({ machineId: 'm-first', method: APPLY, namespace: 'default' })
        coordinator.handleMachineAlive('m-first', 'default')
        await delay(50)

        expect(pushes).toEqual([])
        // (A catalog is stored there, which is why.)
        const catalog = service ?? new ModelCatalogService(serviceDeps(dir))
        expect((await catalog.ensureLoaded())?.revision).toBe(1)
    })

    describe('through the real engine, as the socket server calls it', () => {
        function startHub(dir: string): { engine: SyncEngine; pushes: string[]; relay: ModelRelayService; connect: (machineId: string) => void } {
            const store = new Store(':memory:')
            const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
            engine.setSettingsDataDirForTests(dir)
            const relay = new ModelRelayService({ dataDir: dir })
            engine.setModelRelay(relay)
            const pushes: string[] = []
            const gateway = (engine as unknown as { rpcGateway: RpcGateway }).rpcGateway as RpcGateway & {
                applyAgentModelConfig: (machineId: string, request: { revision: number }) => Promise<unknown>
                collectModelSetup: () => Promise<CollectModelSetupV2Response>
                probeModelSources: () => Promise<unknown>
            }
            gateway.applyAgentModelConfig = async (machineId, request) => {
                pushes.push(machineId)
                return { ok: true, revision: request.revision, appliedAt: 1, flavors: {} }
            }
            gateway.collectModelSetup = async () => unconfigured
            gateway.probeModelSources = async () => ({ results: [] })
            // What the socket does when a runner connects: the machine is known to the hub before it says anything.
            const connect = (machineId: string): void => {
                const cache = (engine as unknown as { machineCache: { getOrCreateMachine: (id: string, metadata: unknown, runnerState: unknown, namespace: string) => unknown } }).machineCache
                cache.getOrCreateMachine(machineId, { host: `${machineId}.local`, displayName: machineId, capabilities: [...CATALOG_CAPS, APPLY] }, { status: 'running' }, 'default')
            }
            return { engine, pushes, relay, connect }
        }
        const register = (engine: SyncEngine, machineId: string, method = APPLY): void => {
            engine.handleRpcRegister({ machineId, method, namespace: 'default' })
        }
        const alive = (engine: SyncEngine, machineId: string): void => {
            engine.handleMachineAlive({ machineId, time: Date.now(), health: undefined })
        }

        it('has the catalog read before any connection is taken: the first runner that registers is not pushed the older configuration', async () => {
            const dir = tmpDir()
            await seedCatalog(dir, { agentModelConfig: OLDER_CONFIG })
            const { engine, pushes, relay, connect } = startHub(dir)
            try {
                // What the hub's start does, before it listens: the catalog is read, and the relay is handed it.
                const told = spyOn(relay, 'setCatalog')
                const loaded = await engine.getModelCatalog().ensureLoaded()
                expect(loaded?.revision).toBe(1)
                expect(told).toHaveBeenCalledWith(loaded)

                connect('m-first')
                register(engine, 'm-first')
                await delay(60)
                expect(engine.getModelCatalog().present).toBe(true)
                expect(pushes).toEqual([])

                connect('m-second')
                register(engine, 'm-second')
                alive(engine, 'm-first')
                await delay(60)
                expect(pushes).toEqual([])
            } finally {
                engine.stop()
            }
        })

        it('is not pushed to the first machine that registers even on a hub whose start did not wait for the catalog', async () => {
            const dir = tmpDir()
            await seedCatalog(dir, { agentModelConfig: OLDER_CONFIG })
            const { engine, pushes, connect } = startHub(dir)
            try {
                // Cold: the catalog service was never asked anything before this runner came.
                connect('m-first')
                register(engine, 'm-first')
                await delay(60)
                expect(engine.getModelCatalog().present).toBe(true)
                expect(pushes).toEqual([])
                connect('m-second')
                register(engine, 'm-second')
                alive(engine, 'm-first')
                await delay(60)
                expect(pushes).toEqual([])
            } finally {
                engine.stop()
            }
        })

        it('does not depend on which handler a runner registers first, nor on a heartbeat coming before any registration', async () => {
            const dir = tmpDir()
            await seedCatalog(dir, { agentModelConfig: OLDER_CONFIG })
            const { engine, pushes, connect } = startHub(dir)
            try {
                await engine.getModelCatalog().ensureLoaded()
                connect('m-first')
                for (const method of ['list-directory', 'spawn-happy-session', 'collect-model-setup']) {
                    register(engine, 'm-first', method)
                    await delay(20)
                }
                register(engine, 'm-first')
                alive(engine, 'm-first')
                await delay(60)
                expect(pushes).toEqual([])
            } finally {
                engine.stop()
            }
        })

        it('reads a machine again only when the fingerprint its heartbeats carry changes: a session starting on it does not make the hub read it again', async () => {
            const dir = tmpDir()
            writeFileSync(getSettingsFile(dir), JSON.stringify({}))
            __resetSettingsReadCacheForTests()
            const { engine, connect } = startHub(dir)
            try {
                await engine.getModelCatalog().ensureLoaded()
                let reads = 0
                const gateway = (engine as unknown as { rpcGateway: RpcGateway }).rpcGateway as RpcGateway & {
                    collectModelSetup: (machineId: string) => Promise<CollectModelSetupV2Response>
                }
                gateway.collectModelSetup = async () => { reads += 1; return structuredClone(unconfigured) }
                const settle = async (expected: number, label: string): Promise<void> => {
                    const started = Date.now()
                    while (reads !== expected) {
                        // A tolerance, not a deadline: on a loaded machine the read can take seconds to come.
                        if (Date.now() - started > 10_000) throw new Error(`timed out waiting for ${label} (reads: ${reads})`)
                        await delay(5)
                    }
                }
                // What the socket does when a runner connects (a metadata row the hub can read whole), then its registration.
                const cache = (engine as unknown as { machineCache: { getOrCreateMachine: (id: string, metadata: unknown, runnerState: unknown, namespace: string) => unknown } }).machineCache
                cache.getOrCreateMachine('m-first', { host: 'm-first.local', platform: 'darwin', happyCliVersion: '0.36.7', displayName: 'm-first', workspaceRoots: ['/tmp'], capabilities: [...CATALOG_CAPS] }, { status: 'running' }, 'default')
                register(engine, 'm-first', 'collect-model-setup')
                await settle(1, 'the first read')
                // The runner's heartbeats carry the fingerprint of the machine's setup files.
                const fingerprint = 'a'.repeat(64)
                const beat = (value: string): void => engine.handleMachineAlive({ machineId: 'm-first', time: Date.now(), health: undefined, modelSetup: { fingerprint: value } })
                beat(fingerprint)
                // Sessions start on the machine and report themselves, as they do whenever one is opened: the hub does not read it for that.
                engine.handleSessionReady({ sid: 's-1', time: Date.now() })
                engine.handleSessionAlive({ sid: 's-1', time: Date.now() })
                engine.handleSessionReady({ sid: 's-2', time: Date.now() })
                for (let i = 0; i < 3; i += 1) beat(fingerprint)
                await delay(150)
                expect(reads).toBe(1)
                // The machine's files change, and the next heartbeat says so: read again (which is how a read that seems to follow a session start happens: something on the machine wrote one of those files).
                beat('b'.repeat(64))
                await settle(2, 'the read after a changed fingerprint')
            } finally {
                engine.stop()
            }
        })

        it('leaves the older configuration in charge on a hub that never had a catalog', async () => {
            const dir = tmpDir()
            __resetSettingsReadCacheForTests()
            writeFileSync(getSettingsFile(dir), JSON.stringify({ agentModelConfig: OLDER_CONFIG }))
            const { engine, pushes, connect } = startHub(dir)
            try {
                expect(await engine.getModelCatalog().ensureLoaded()).toBeNull()
                expect(engine.getModelCatalog().present).toBe(false)
                connect('m-first')
                register(engine, 'm-first')
                await delay(60)
                expect(pushes).toEqual(['m-first'])
            } finally {
                engine.stop()
            }
        })

    describe('the older per-machine configuration, once the catalog was used', () => {
        function startHub(dir: string): { engine: SyncEngine; pushes: string[]; connect: (machineId: string) => void } {
            const store = new Store(':memory:')
            const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
            engine.setSettingsDataDirForTests(dir)
            const pushes: string[] = []
            const gateway = (engine as unknown as { rpcGateway: RpcGateway }).rpcGateway as RpcGateway & {
                applyAgentModelConfig: (machineId: string, request: { revision: number }) => Promise<unknown>
                collectModelSetup: () => Promise<CollectModelSetupV2Response>
                probeModelSources: () => Promise<unknown>
            }
            gateway.applyAgentModelConfig = async (machineId, request) => {
                pushes.push(machineId)
                return { ok: true, revision: request.revision, appliedAt: 1, flavors: {} }
            }
            gateway.collectModelSetup = async () => unconfigured
            gateway.probeModelSources = async () => ({ results: [] })
            const connect = (machineId: string): void => {
                const cache = (engine as unknown as { machineCache: { getOrCreateMachine: (id: string, metadata: unknown, runnerState: unknown, namespace: string) => unknown } }).machineCache
                cache.getOrCreateMachine(machineId, { host: `${machineId}.local`, platform: 'darwin', happyCliVersion: '0.36.7', displayName: machineId, workspaceRoots: ['/tmp'], capabilities: [...CATALOG_CAPS, APPLY] }, { status: 'running' }, 'default')
                engine.handleMachineAlive({ machineId, time: Date.now(), health: undefined })
            }
            return { engine, pushes, connect }
        }
        const register = (engine: SyncEngine, machineId: string): void => {
            engine.handleRpcRegister({ machineId, method: APPLY, namespace: 'default' })
        }

        it('is not pushed when the hub restarts with the catalog switched off', async () => {
            const dir = tmpDir()
            await seedCatalog(dir, { agentModelConfig: OLDER_CONFIG })
            const first = startHub(dir)
            try {
                await first.engine.getModelCatalog().ensureLoaded()
                await first.engine.getModelCatalog().disable()
            } finally {
                first.engine.stop()
            }
            // The hub restarts: whatever it remembered about what the runners applied is gone.
            const second = startHub(dir)
            try {
                await second.engine.getModelCatalog().ensureLoaded()
                expect(second.engine.getModelCatalog().present).toBe(false)
                for (const machineId of ['m-first', 'm-second']) {
                    second.connect(machineId)
                    register(second.engine, machineId)
                    await delay(40)
                }
                await delay(60)
                expect(second.pushes).toEqual([])
                // The stored configuration is still there, for the record, and says it stepped aside.
                expect(await readAgentModelConfig(dir)).toMatchObject({ revision: 3, steppedAside: true })
            } finally {
                second.engine.stop()
            }
        })

        it('is neither saved to the machines nor reapplied to one of them, while the catalog is in charge or was used', async () => {
            const dir = tmpDir()
            await seedCatalog(dir, { agentModelConfig: OLDER_CONFIG })
            const { engine, pushes, connect } = startHub(dir)
            try {
                await engine.getModelCatalog().ensureLoaded()
                connect('m-first')
                const saved = { defaults: { claude: { baseUrl: 'https://other.example.com', model: 'another-made-up-model' } } }
                await expect(engine.saveAgentModelConfig(dir, saved)).rejects.toBeInstanceOf(AgentModelConfigRetiredError)
                await expect(engine.reapplyAgentModelConfig('m-first')).rejects.toBeInstanceOf(AgentModelConfigRetiredError)
                expect(pushes).toEqual([])
                // Nothing was saved either: the stored configuration is the one from before.
                expect(await readAgentModelConfig(dir)).toMatchObject({ revision: 3 })
                // The same after the catalog is switched off: it was used.
                await engine.getModelCatalog().disable()
                await expect(engine.saveAgentModelConfig(dir, saved)).rejects.toBeInstanceOf(AgentModelConfigRetiredError)
                await expect(engine.reapplyAgentModelConfig('m-first')).rejects.toBeInstanceOf(AgentModelConfigRetiredError)
            } finally {
                engine.stop()
            }
        })

        it('is not pushed, nor saved nor reapplied, while a catalog that cannot be read could not be set aside either: the hub had a catalog all the same', async () => {
            if (process.getuid?.() === 0) return // root writes into a read-only directory anyway
            const dir = tmpDir()
            // A catalog this version cannot read (one field of the wrong type), and the older configuration beside it.
            writeFileSync(getSettingsFile(dir), JSON.stringify({
                agentModelConfig: OLDER_CONFIG,
                modelCatalog: { revision: 1, updatedAt: 1, sources: [{ id: 'src_aaaaaaaa', name: 'Mine', baseUrl: 'https://gw.example.com', discoveredAt: 'not-a-number' }], models: [], machines: {} },
            }))
            __resetSettingsReadCacheForTests()
            // The hub starts while its settings cannot be written: the catalog cannot be set aside.
            chmodSync(dir, 0o500)
            setSettingsLockMaxAttemptsForTests(2)
            const spy = spyOn(console, 'error').mockImplementation(() => undefined)
            const { engine, pushes, connect } = startHub(dir)
            try {
                await engine.getModelCatalog().ensureLoaded()
                expect((await engine.getModelCatalog().status()).broken).toBe('unreadable-not-set-aside')
                connect('m-first')
                register(engine, 'm-first')
                await delay(60)
                expect(pushes).toEqual([])
                await expect(engine.saveAgentModelConfig(dir, { defaults: { claude: { baseUrl: 'https://other.example.com', model: 'another-made-up-model' } } })).rejects.toBeInstanceOf(AgentModelConfigRetiredError)
                await expect(engine.reapplyAgentModelConfig('m-first')).rejects.toBeInstanceOf(AgentModelConfigRetiredError)
                expect(pushes).toEqual([])
            } finally {
                engine.stop()
                spy.mockRestore()
                chmodSync(dir, 0o700)
                setSettingsLockMaxAttemptsForTests(undefined)
            }
        })

        it('is saved and pushed as before on a hub that never had a catalog', async () => {
            const dir = tmpDir()
            writeFileSync(getSettingsFile(dir), JSON.stringify({ agentModelConfig: OLDER_CONFIG }))
            __resetSettingsReadCacheForTests()
            const { engine, pushes, connect } = startHub(dir)
            try {
                await engine.getModelCatalog().ensureLoaded()
                connect('m-first')
                const outcome = await engine.saveAgentModelConfig(dir, { defaults: { claude: { baseUrl: 'https://other.example.com', model: 'another-made-up-model' } } })
                expect(outcome.config?.revision).toBe(4)
                // (The heartbeat that made it active pushed to it too: it is behind the stored configuration.)
                expect(pushes.length).toBeGreaterThan(0)
                expect(pushes.every((machineId) => machineId === 'm-first')).toBe(true)
                const reapplied = await engine.reapplyAgentModelConfig('m-first')
                expect(reapplied.applyResult.revision).toBe(4)
            } finally {
                engine.stop()
            }
        })
    })

    describe('taking the keys out of a catalog an earlier version stored', () => {
        it('is tried once more when it fails, and the failure is said loudly, by its step, without any content', async () => {
            const dir = tmpDir()
            // A settings file that cannot be read at all.
            writeFileSync(getSettingsFile(dir), '{ "modelCatalog": { "apiKey": "a-made-up-key-0001" ')
            __resetSettingsReadCacheForTests()
            const lines: string[] = []
            const ok = await takeStoredKeysOutOfCatalogOnStart(dir, {
                taken: (count) => lines.push(`took ${count}`),
                warn: (message) => lines.push(`warn ${message}`),
                error: (message) => lines.push(`error ${message}`),
            })
            expect(ok).toBe(false)
            // Said as a warning while a try is left, as an error when the last one failed too.
            expect(lines).toHaveLength(2)
            expect(lines[0]).toMatch(/^warn .*(step: read).*(attempt 1 of 2)/)
            expect(lines[1]).toMatch(/^error .*(step: read).*(attempt 2 of 2).*not served/)
            for (const line of lines) expect(line).not.toContain('a-made-up-key-0001')

            // A file that can be read is rewritten without the keys, and the count is said once.
            const good = tmpDir()
            await updateModelCatalog(good, (current) => ({
                catalog: mergeCollectedSetup(current, 'm-first', 'First', unconfigured, 1, { readWith: 3 }),
                result: null,
            }), () => 1)
            // What an earlier version left: a key on the gateway.
            const before = JSON.parse(await Bun.file(getSettingsFile(good)).text())
            before.modelCatalog.sources = [{
                id: 'src_aaaaaaaa', name: 'Mine', baseUrl: 'https://gw.example.com', discoveredAt: null,
                claude: { apiKey: 'a-made-up-key-0001', authEnvName: 'ANTHROPIC_AUTH_TOKEN', context1m: false },
            }]
            writeFileSync(getSettingsFile(good), JSON.stringify(before))
            __resetSettingsReadCacheForTests()
            const said: string[] = []
            expect(await takeStoredKeysOutOfCatalogOnStart(good, {
                taken: (count) => said.push(`took ${count}`),
                warn: (message) => said.push(`warn ${message}`),
                error: (message) => said.push(`error ${message}`),
            })).toBe(true)
            expect(said).toEqual(['took 1'])
            expect(await Bun.file(getSettingsFile(good)).text()).not.toContain('a-made-up-key-0001')
        })
    })

    describe('a hub whose start could not take the stored keys out', () => {
        it('does not serve the catalog: nothing is read, changed, planned or relayed, and the page is told why', async () => {
            const dir = tmpDir()
            await seedCatalog(dir)
            const told: Array<ModelCatalog | null> = []
            const service = new ModelCatalogService({
                ...serviceDeps(dir),
                relay: { setCatalog: (catalog: ModelCatalog | null) => { told.push(catalog) } } as unknown as ModelCatalogServiceDeps['relay'],
            })
            await service.ensureLoaded()
            service.markBroken('migration-failed')

            const status = await service.status()
            expect(status).toMatchObject({ broken: 'migration-failed', catalog: null, machines: [], disabled: false })
            expect(service.present).toBe(false)
            expect(told.at(-1)).toBeNull()
            expect(await service.planFor({ machineId: 'm-first', agent: 'claude', model: null, sessionId: 's' })).toBeNull()
            expect(await service.listClaudeModels('m-first')).toBeNull()
            await expect(service.collectMachine('m-first', { byOwner: true })).rejects.toMatchObject({ code: 'catalog-broken' })
            await expect(service.updateSource('src_aaaaaaaa', { name: 'x' })).rejects.toMatchObject({ code: 'catalog-broken' })
            await expect(service.setShown({ ids: ['m_00000001'], shown: true })).rejects.toMatchObject({ code: 'catalog-broken' })
            // Nothing was written: the catalog is still on disk as it was.
            expect(JSON.parse(await Bun.file(getSettingsFile(dir)).text()).modelCatalog.revision).toBe(1)
        })

        it('sets a stored catalog it cannot read aside only once the keys were taken out: on a broken hub it stays where it is, keys and all', async () => {
            const dir = tmpDir()
            // What a hub from before the keys were taken out stored, made unreadable to this version by one field of the wrong
            // type (the migration does not need the catalog to parse: it takes the keys out of the raw object — and that is what failed).
            const raw = {
                revision: 1,
                updatedAt: 1,
                sources: [{ id: 'src_aaaaaaaa', name: 'Mine', baseUrl: 'https://gw.example.com', discoveredAt: 'not-a-number', claude: { authEnvName: 'ANTHROPIC_AUTH_TOKEN', apiKey: 'a-made-up-key-0001', keyEdited: true, context1m: false } }],
                models: [],
                machines: {},
            }
            writeFileSync(getSettingsFile(dir), JSON.stringify({ modelCatalog: raw }))
            __resetSettingsReadCacheForTests()
            const said: string[] = []
            const spy = spyOn(console, 'error').mockImplementation((...args: unknown[]) => { said.push(args.map(String).join(' ')) })
            // As the hub starts: the service is made (its first read begins at once), and the start marks it broken.
            const service = new ModelCatalogService(serviceDeps(dir))
            service.markBroken('migration-failed')
            try {
                expect(await service.ensureLoaded()).toBeNull()
                // The read the constructor began is under way still (`ensureLoaded` does not wait for it once broken): let it land.
                await delay(300)
            } finally {
                spy.mockRestore()
            }

            expect(await service.status()).toMatchObject({ broken: 'migration-failed', catalog: null, unreadable: false })
            expect(said.join('\n')).not.toContain('set aside')
            // Nothing of the catalog was written anywhere: not under the key for catalogs that could not be read (where the
            // migration never looks), and the catalog itself is as it was — the one place the owner was told the keys are.
            const onDisk = await Bun.file(getSettingsFile(dir)).text()
            const settings = JSON.parse(onDisk) as Record<string, unknown>
            expect(settings.modelCatalogUnreadable).toBeUndefined()
            expect(JSON.stringify(settings.modelCatalog)).toBe(JSON.stringify(raw))
            // There is nothing to acknowledge on a broken hub: like every other change it is refused, and writes nothing.
            await expect(service.acknowledgeUnreadable()).rejects.toMatchObject({ code: 'catalog-broken' })
            expect(await Bun.file(getSettingsFile(dir)).text()).toBe(onDisk)
        })
    })
    })
})
