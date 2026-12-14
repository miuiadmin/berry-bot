import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { Hono } from 'hono'
import { ModelLaunchPlanSchema, dshModelValue } from '@berry/protocol/modelCatalog'
import type { WebAppEnv } from '../web/middleware/auth'
import { createMachinesRoutes } from '../web/routes/machines'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MACHINE_CAPABILITIES } from '@berry/protocol'
import type { CollectModelSetupV2Response, ModelLaunchPlan, ProbeModelSourcesRequest } from '@berry/protocol/modelCatalog'
import { __resetSettingsReadCacheForTests, getSettingsFile } from '../config/settings'
import { readModelCatalog } from '../config/modelCatalog'
import { ModelRelayService } from '../relay/modelRelay'
import { RpcRegistry } from '../socket/rpcRegistry'
import { Store } from '../store'
import type { RpcGateway } from './rpcGateway'
import { SyncEngine } from './syncEngine'

const HOME = 'https://home.example.com'
const WORK = 'https://work.example.com'

/**
 * Two machines, each with a Claude gateway and a dsh gateway of its own. Both Claude gateways offer
 * `shared-model` (the same name on two gateways); each has a model of its own. The home machine's
 * default Claude model is `home-only`.
 */
function report(which: 'home' | 'work', baseUrl: string): CollectModelSetupV2Response {
    return {
        claude: {
            status: 'managed', baseUrl, authEnvName: 'ANTHROPIC_AUTH_TOKEN', hasKey: true,
            seats: { ANTHROPIC_MODEL: `${which}-only`, ANTHROPIC_DEFAULT_SONNET_MODEL: 'shared-model' },
        },
        dsh: { status: 'managed', baseUrl, hasKey: true, defaultModelId: `${which}-dsh-default`, models: [{ id: `${which}-dsh-default` }, { id: 'd-shared' }] },
    }
}
const RELAY_RUNNER = [MACHINE_CAPABILITIES.ModelCatalog, MACHINE_CAPABILITIES.ModelRelay]
const WRAPPER_OF_THIS_BUILD = { modelCatalogLaunch: true, modelRelay: true }

/** What was sent to a machine's runner, in order. */
type Sent = { method: string; params: Record<string, unknown> }

describe('how a session of the model catalog starts, reopens and forks', () => {
    const dirs: string[] = []
    beforeEach(() => { __resetSettingsReadCacheForTests() })
    afterEach(() => {
        __resetSettingsReadCacheForTests()
        while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
    })

    function make(workAddress = WORK) {
        const dir = mkdtempSync(join(tmpdir(), 'berry-catalog-spawn-'))
        dirs.push(dir)
        const store = new Store(':memory:')
        // What a prompt out to a session's process touches of the hub's sockets: nothing that matters here.
        const io = { emit() {}, of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        engine.stop()
        engine.setSettingsDataDirForTests(dir)
        // The relay's clock is the test's: a token can be made to lie unused for longer than it is kept.
        const clock = { now: 1_000_000 }
        engine.setModelRelay(new ModelRelayService({ dataDir: dir, now: () => clock.now, tokenIdleMs: 60_000 }))
        const gateway = (engine as unknown as { rpcGateway: RpcGateway }).rpcGateway
        gateway.collectModelSetup = async (machineId: string) => structuredClone(report(machineId === 'm-work' ? 'work' : 'home', machineId === 'm-work' ? workAddress : HOME)) as never
        gateway.probeModelSources = async (_machineId: string, request: ProbeModelSourcesRequest) => ({
            results: request.sources.map((source) => ({
                id: source.id,
                claude: { state: 'reachable', reasonCode: 'ok' },
                dsh: { state: 'reachable', reasonCode: 'ok' },
            })),
        }) as never
        const sent: Sent[] = []
        const rpcCall = gateway as unknown as { rpcCall: (method: string, params: unknown) => Promise<unknown> }
        rpcCall.rpcCall = (async (method: string, params: unknown) => {
            sent.push({ method, params: params as Record<string, unknown> })
            return { type: 'success', sessionId: (params as { sessionId?: string }).sessionId }
        }) as never
        const configured: Array<{ sessionId: string; config: unknown; extra: unknown }> = []
        gateway.requestSessionConfig = (async (sessionId: string, config: unknown, extra: unknown) => {
            configured.push({ sessionId, config, extra })
            return { applied: { model: (config as { model?: unknown }).model ?? 'as-before' } }
        }) as never
        // No process answers in these tests: a session is taken to be up as soon as the runner said it started one.
        ;(engine as unknown as { waitForSessionActive: (sessionId: string) => Promise<boolean> }).waitForSessionActive = async () => true
        for (const id of ['m-home', 'm-work']) {
            store.machines.getOrCreateMachine(id, { host: `${id}.local`, platform: 'darwin', happyCliVersion: '0.36.7', displayName: id, workspaceRoots: ['/tmp'], capabilities: [...RELAY_RUNNER, MACHINE_CAPABILITIES.AgentAvailability] }, null, 'default')
            engine.handleMachineAlive({ machineId: id, time: Date.now() })
        }
        const sourceAt = async (baseUrl: string): Promise<string> => (await readModelCatalog(dir))!.sources.find((source) => source.baseUrl === baseUrl)!.id
        /** A session of the home machine whose process is of this build; `capabilities` adds to what it says it can do. */
        const session = (key: string, flavor: 'claude' | 'dsh', metadata: Record<string, unknown> = {}, capabilities: Record<string, unknown> = {}) => {
            const created = engine.getOrCreateSession(key, { path: '/tmp/project', host: 'm-home.local', machineId: 'm-home', flavor, capabilities: { ...WRAPPER_OF_THIS_BUILD, ...capabilities }, ...metadata }, { requests: {}, completedRequests: {} }, 'default')
            return engine.getSession(created.id)!
        }
        /** The company machine goes away; the home machine stays. */
        const workOffline = (): void => {
            ;(engine as unknown as { machineCache: { expireInactive: (now: number) => void } }).machineCache.expireInactive(Date.now() + 60_000)
            engine.handleMachineAlive({ machineId: 'm-home', time: Date.now() })
        }
        const workOnline = (): void => { engine.handleMachineAlive({ machineId: 'm-work', time: Date.now() }) }
        const spawns = (): Sent[] => sent.filter((call) => call.method.endsWith(':spawn-happy-session'))
        /** The hub restarting: a new engine over the same store, settings and relay, the runner answering as before (both machines up). */
        const restart = (): { engine: SyncEngine; gateway: RpcGateway } => {
            const next = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
            next.stop()
            next.setSettingsDataDirForTests(dir)
            next.setModelRelay(engine.getModelRelay()!)
            const nextGateway = (next as unknown as { rpcGateway: RpcGateway }).rpcGateway
            const from = gateway as unknown as Record<string, unknown>
            const to = nextGateway as unknown as Record<string, unknown>
            for (const name of ['collectModelSetup', 'probeModelSources', 'requestSessionConfig', 'rpcCall']) {
                if (typeof from[name] === 'function') to[name] = from[name]
            }
            ;(next as unknown as { waitForSessionActive: (sessionId: string) => Promise<boolean> }).waitForSessionActive = async () => true
            for (const id of ['m-home', 'm-work']) next.handleMachineAlive({ machineId: id, time: Date.now() })
            return { engine: next, gateway: nextGateway }
        }
        /** Make the runner answer every spawn some other way (or not at all). */
        const setRunner = (answer: (method: string, params: unknown) => Promise<unknown>): void => {
            ;(gateway as unknown as { rpcCall: (method: string, params: unknown) => Promise<unknown> }).rpcCall = answer as never
        }
        return { dir, store, engine, gateway, sent, configured, sourceAt, session, workOffline, workOnline, spawns, clock, setRunner, restart }
    }

    const lastSpawn = (spawns: Sent[]) => spawns.at(-1)!.params as { model?: string; launch?: ModelLaunchPlan; sessionId?: string }

    it('a new Claude session remembers the gateway it was started on, through its first keepalive and a reopen', async () => {
        const { engine, gateway, sourceAt, spawns } = make()
        await engine.getModelCatalog().collectMachine('m-home')
        await engine.getModelCatalog().collectMachine('m-work')
        const workId = await sourceAt(WORK)

        const spawned = await engine.spawnSession('m-home', '/tmp/project', 'claude', `${workId}:shared-model`,
            undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
            undefined, undefined, 'remote', 'default', undefined, { reservedSessionId: 'a0000000-0000-4000-8000-000000000001' })
        expect(spawned.type).toBe('success')
        expect(lastSpawn(spawns()).launch?.claude?.sourceId).toBe(workId)
        // The session's row says which gateway its model is on, as it does after a model switch.
        expect(engine.getSession('a0000000-0000-4000-8000-000000000001')?.metadata?.modelSourceId).toBe(workId)

        // The wrapper's first step is to take the preallocated row over with a snapshot of its own metadata,
        // which knows nothing of the catalog: what the hub wrote for its own account stays.
        engine.adoptPreallocatedSession('a0000000-0000-4000-8000-000000000001', 'cli-tag-of-the-wrapper', {
            path: '/tmp/project', host: 'm-home.local', machineId: 'm-home', flavor: 'claude', startedBy: 'runner',
        }, { requests: {}, completedRequests: {} }, 'default', 'shared-model')
        expect(engine.getSession('a0000000-0000-4000-8000-000000000001')?.metadata?.modelSourceId).toBe(workId)

        // The wrapper's first keepalive reports the model in the agent's own words, which names no gateway.
        engine.handleSessionAlive({ sid: 'a0000000-0000-4000-8000-000000000001', time: Date.now(), model: 'shared-model' })
        expect(engine.getSession('a0000000-0000-4000-8000-000000000001')?.model).toBe('shared-model')
        expect(engine.getSession('a0000000-0000-4000-8000-000000000001')?.metadata?.modelSourceId).toBe(workId)

        // Reopened while the other machine is up: the same gateway, not the home machine's model of the same name.
        const row = engine.getSession('a0000000-0000-4000-8000-000000000001')!
        await gateway.spawnSession('m-home', '/tmp/project', 'claude', row.model ?? undefined,
            undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
            row.id, undefined, undefined, undefined, undefined, undefined, undefined)
        expect(lastSpawn(spawns()).launch?.claude).toMatchObject({ sourceId: workId, keyHere: false, env: { ANTHROPIC_MODEL: 'shared-model' } })
    })

    it('a session forked from one on another machine\'s gateway starts on that gateway too', async () => {
        const { engine, gateway, sourceAt, session, spawns } = make()
        await engine.getModelCatalog().collectMachine('m-home')
        await engine.getModelCatalog().collectMachine('m-work')
        const workId = await sourceAt(WORK)
        gateway.forkConversation = (async () => ({ nativeSessionId: 'forked-native-session' })) as never

        const parent = session('fork-parent', 'claude', { startedBy: 'runner' }, { conversationHistory: { forkCurrent: true } })
        ;(engine.getSession(parent.id) as { active: boolean }).active = true
        await engine.applySessionConfig(parent.id, { model: `${workId}:shared-model` })
        expect(engine.getSession(parent.id)?.metadata?.modelSourceId).toBe(workId)

        const forked = await engine.forkConversation(parent.id, 'default')
        expect(forked.type, forked.type === 'error' ? forked.message : undefined).toBe('success')
        if (forked.type !== 'success') return
        // The child's row carries the parent's gateway, and its process is started on it.
        expect(engine.getSession(forked.sessionId)?.metadata?.modelSourceId).toBe(workId)
        const spawn = spawns().at(-1)!.params as { model?: string; launch?: ModelLaunchPlan }
        expect(spawn.model).toBe('shared-model')
        expect(spawn.launch?.claude?.sourceId).toBe(workId)
    })

    /** As the hub reopens a session: its stored model, its own id, through `resumeSession`. */
    const reopen = async (engine: SyncEngine, sessionId: string) => {
        ;(engine.getSession(sessionId) as { active: boolean }).active = false
        return await engine.resumeSession(sessionId, 'default')
    }
    const fallbackNote = (engine: SyncEngine, sessionId: string) => engine.getSession(sessionId)?.metadata?.modelFallback

    it('a forked child that could not be started on the parent\'s model says what runs instead', async () => {
        const { engine, gateway, sourceAt, session, spawns, workOffline } = make()
        await engine.getModelCatalog().collectMachine('m-home')
        await engine.getModelCatalog().collectMachine('m-work')
        const workId = await sourceAt(WORK)
        const homeId = await sourceAt(HOME)
        gateway.forkConversation = (async () => ({ nativeSessionId: 'forked-native-session' })) as never

        const parent = session('fork-parent-away', 'claude', { startedBy: 'runner' }, { conversationHistory: { forkCurrent: true } })
        ;(engine.getSession(parent.id) as { active: boolean }).active = true
        await engine.applySessionConfig(parent.id, { model: `${workId}:work-only` })
        // The company machine is asleep when the owner forks.
        const warn = spyOn(console, 'warn').mockImplementation(() => {})
        workOffline()
        let forked: Awaited<ReturnType<SyncEngine['forkConversation']>>
        try {
            forked = await engine.forkConversation(parent.id, 'default')
        } finally {
            warn.mockRestore()
        }
        expect(forked.type).toBe('success')
        if (forked.type !== 'success') return
        // The child could not be started on `work-only`: it runs on the home gateway's default instead, and its row says so.
        expect(lastSpawn(spawns()).launch?.claude).toMatchObject({ sourceId: homeId, env: { ANTHROPIC_MODEL: 'home-only' } })
        expect(fallbackNote(engine, forked.sessionId)).toEqual({ from: 'work-only', fromSourceId: workId, to: 'home-only', toSourceId: homeId, at: expect.any(Number), reasonCode: 'machine-offline' })
    })

    it('a branched child started on another machine\'s gateway remembers that gateway, as a session started any other way does', async () => {
        const { engine, sourceAt, session, spawns } = make()
        await engine.getModelCatalog().collectMachine('m-home')
        await engine.getModelCatalog().collectMachine('m-work')
        const workId = await sourceAt(WORK)
        const parent = session('branch-parent', 'claude')
        const result = await engine.branchConversation(parent.id, 'default', {
            requestId: 'b0000000-0000-4000-8000-000000000001', agent: 'claude', model: `${workId}:shared-model`,
            workspace: 'current', boundary: 'before', instruction: 'go on from here',
        })
        expect(result.type).toBe('success')
        if (result.type !== 'success') return
        // Started on the other gateway's model: the row says which gateway, so that a reopen does not take it to the home one.
        expect(lastSpawn(spawns()).launch?.claude).toMatchObject({ sourceId: workId, env: { ANTHROPIC_MODEL: 'shared-model' } })
        expect(engine.getSession(result.sessionId)?.metadata?.modelSourceId).toBe(workId)
    })

    it('a new dsh session of a machine with fixed routes names a model whose definition is past the contract: started with the plan, not with the catalog\'s value', async () => {
        const { engine, gateway, spawns } = make()
        const HOME_GW = 'https://home-gw.example.com', WORK_GW = 'https://work-gw.example.com'
        // Machines whose dsh routes are their own: a fixed route of their own, and one route with a key — the work machine's lists a model with a bound no plan may carry.
        const routesReport = (which: 'home' | 'work', gatewayUrl: string, models: Array<Record<string, unknown>>): CollectModelSetupV2Response => ({
            claude: { status: 'managed', baseUrl: which === 'work' ? WORK : HOME, authEnvName: 'ANTHROPIC_AUTH_TOKEN', hasKey: true, seats: { ANTHROPIC_MODEL: `${which}-only` } },
            dsh: {
                status: 'routes', baseUrl: null, hasKey: false, defaultModelId: null, models: [],
                ownLlmConfig: { baseURL: 'https://own.example.com', maxTokens: 8192 },
                routes: [{ routeId: 'llm-pi-ai', displayName: `${which} AI`, api: 'anthropic-messages', baseUrl: gatewayUrl, hasKey: true, machineLocal: false, models }],
            },
        })
        gateway.collectModelSetup = async (machineId: string) => structuredClone(routesReport(machineId === 'm-work' ? 'work' : 'home', machineId === 'm-work' ? WORK_GW : HOME_GW, machineId === 'm-work' ? [{ id: 'big-ctx', name: 'Big', contextWindow: 1_000_000_000 }] : [{ id: 'home-ds', name: 'Home DS' }])) as never
        await engine.getModelCatalog().collectMachine('m-home')
        await engine.getModelCatalog().collectMachine('m-work')

        const result = await engine.spawnSession('m-home', '/tmp/project', 'dsh', dshModelValue('deepseek-official', 'big-ctx'),
            undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
            undefined, undefined, 'remote', 'default', undefined, { reservedSessionId: 'a0000000-0000-4000-8000-00000000000a' })
        expect(result.type).toBe('success')
        const spawn = lastSpawn(spawns())
        // With the plan that puts the model under the fixed route (its bound left out), never the catalog's value as a model dsh does not know.
        // The machine's own gateway's model is not under the route in a session of the hub's; the other one is, without the bound.
        expect(spawn.launch?.dsh?.fixed?.models).toEqual([{ sourceId: expect.any(String), model: { id: 'big-ctx', name: 'Big' } }])
        expect(ModelLaunchPlanSchema.safeParse(spawn.launch).success).toBe(true)
    })

    it('a new session that names a gateway out of reach just now is not started at all, and says why', async () => {
        const { engine, sourceAt, spawns, workOffline } = make()
        await engine.getModelCatalog().collectMachine('m-home')
        await engine.getModelCatalog().collectMachine('m-work')
        const workId = await sourceAt(WORK)
        workOffline()

        const id = 'a0000000-0000-4000-8000-000000000002'
        const spawned = await engine.spawnSession('m-home', '/tmp/project', 'claude', `${workId}:shared-model`,
            undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
            undefined, undefined, 'remote', 'default', undefined, { reservedSessionId: id })
        expect(spawned).toEqual({ type: 'error', code: 'model_unavailable', reasonCode: 'machine-offline', message: expect.stringContaining('machine-offline'), childStarted: false })
        // The catalog's value never reaches the runner as a model name, and no half-made session is left behind.
        expect(spawns()).toHaveLength(0)
        expect(engine.getSession(id)).toBeUndefined()
    })

    it('a Claude session reopened while the other machine is away starts on the home gateway\'s model of the same name, and its row says so', async () => {
        const { engine, sourceAt, session, spawns, workOffline, workOnline } = make()
        await engine.getModelCatalog().collectMachine('m-home')
        await engine.getModelCatalog().collectMachine('m-work')
        const workId = await sourceAt(WORK)
        const homeId = await sourceAt(HOME)
        const row = session('switched-same-name', 'claude')
        await engine.applySessionConfig(row.id, { model: `${workId}:shared-model` })

        const warn = spyOn(console, 'warn').mockImplementation(() => {})
        workOffline()
        try {
            const reopened = await reopen(engine, row.id)
            expect(reopened.type).toBe('success')
            // One line, saying which session, which model and gateway it is on, what runs instead, and why.
            const said = warn.mock.calls.map((call) => call.join(' ')).join('\n')
            expect(said).toContain(`session ${row.id}`)
            expect(said).toContain('machine-offline')
            expect(said).toContain('shared-model')
        } finally {
            warn.mockRestore()
        }
        const spawn = lastSpawn(spawns())
        expect(spawn.launch?.claude).toMatchObject({ sourceId: homeId, keyHere: true, env: { ANTHROPIC_MODEL: 'shared-model' } })
        const after = engine.getSession(row.id)!
        // The session is still the one on the other machine's model; what runs instead is written next to that.
        expect(after.metadata?.modelSourceId).toBe(workId)
        expect(after.metadata?.modelFallback).toEqual({ from: 'shared-model', fromSourceId: workId, to: 'shared-model', toSourceId: homeId, at: expect.any(Number), reasonCode: 'machine-offline' })

        // The other machine is back and the session is opened again: it starts on its own model, and the note is gone.
        workOnline()
        await reopen(engine, row.id)
        expect(lastSpawn(spawns()).launch?.claude?.sourceId).toBe(workId)
        expect(fallbackNote(engine, row.id)).toBeUndefined()
    })

    it('a model only the other gateway has is not handed to the home gateway as a bare name: the session starts on what the home gateway starts on', async () => {
        const { engine, sourceAt, session, spawns, workOffline } = make()
        await engine.getModelCatalog().collectMachine('m-home')
        await engine.getModelCatalog().collectMachine('m-work')
        const workId = await sourceAt(WORK)
        const homeId = await sourceAt(HOME)
        const row = session('switched-unique-name', 'claude')
        await engine.applySessionConfig(row.id, { model: `${workId}:work-only` })

        workOffline()
        await reopen(engine, row.id)
        const spawn = lastSpawn(spawns())
        expect(spawn.model).toBe('home-only')
        expect(spawn.launch?.claude).toMatchObject({ sourceId: homeId, keyHere: true, env: { ANTHROPIC_MODEL: 'home-only' } })
        expect(fallbackNote(engine, row.id)).toEqual({ from: 'work-only', fromSourceId: workId, to: 'home-only', toSourceId: homeId, at: expect.any(Number), reasonCode: 'machine-offline' })
    })

    it('a row that still holds the catalog\'s value, reopened while the gateway is away, starts on the same model name on the home gateway', async () => {
        const { engine, sourceAt, spawns, workOffline } = make()
        await engine.getModelCatalog().collectMachine('m-home')
        await engine.getModelCatalog().collectMachine('m-work')
        const workId = await sourceAt(WORK)
        const homeId = await sourceAt(HOME)
        // A session whose process never said which model it runs (it never came up): the row keeps the catalog's value.
        const id = 'a0000000-0000-4000-8000-000000000003'
        engine.getOrCreateSession('never-reported', { path: '/tmp/project', host: 'm-home.local', machineId: 'm-home', flavor: 'claude', startedBy: 'runner', capabilities: WRAPPER_OF_THIS_BUILD }, null, 'default', `${workId}:shared-model`, undefined, undefined, id)
        ;(engine as unknown as { sessionCache: { setModelSourceId: (sessionId: string, sourceId: string) => void } }).sessionCache.setModelSourceId(id, workId)

        workOffline()
        await reopen(engine, id)
        const spawn = lastSpawn(spawns())
        expect(spawn.model).toBe('shared-model')
        expect(spawn.launch?.claude).toMatchObject({ sourceId: homeId, env: { ANTHROPIC_MODEL: 'shared-model' } })
        expect(fallbackNote(engine, id)).toMatchObject({ from: `${workId}:shared-model`, fromSourceId: workId, to: 'shared-model', toSourceId: homeId, reasonCode: 'machine-offline' })
    })

    it('a session reopened onto another model while the gateway was away starts on its own model again once the gateway is back', async () => {
        const { engine, sourceAt, session, spawns, workOffline, workOnline } = make()
        await engine.getModelCatalog().collectMachine('m-home')
        await engine.getModelCatalog().collectMachine('m-work')
        const workId = await sourceAt(WORK)
        const homeId = await sourceAt(HOME)
        const row = session('unique-then-back', 'claude')
        await engine.applySessionConfig(row.id, { model: `${workId}:work-only` })
        const reopen = async () => {
            ;(engine.getSession(row.id) as { active: boolean }).active = false
            return await engine.resumeSession(row.id, 'default')
        }

        // Reopened while the other machine is away: it runs on the home gateway's default, and the row says so.
        workOffline()
        expect((await reopen()).type).toBe('success')
        expect(lastSpawn(spawns()).launch?.claude).toMatchObject({ sourceId: homeId, env: { ANTHROPIC_MODEL: 'home-only' } })
        expect(fallbackNote(engine, row.id)).toMatchObject({ from: 'work-only', fromSourceId: workId, to: 'home-only', toSourceId: homeId })
        // The wrapper's first keepalive reports the model it was in fact started on, in the agent's own words.
        engine.handleSessionAlive({ sid: row.id, time: Date.now(), model: 'home-only' })

        // Still away, opened again: the same replacement, and the note stays.
        expect((await reopen()).type).toBe('success')
        expect(lastSpawn(spawns()).launch?.claude).toMatchObject({ sourceId: homeId, env: { ANTHROPIC_MODEL: 'home-only' } })
        expect(fallbackNote(engine, row.id)).toMatchObject({ from: 'work-only', fromSourceId: workId })

        // The other machine is back and the session is opened again: it is the session on `work-only` again.
        workOnline()
        expect((await reopen()).type).toBe('success')
        expect(lastSpawn(spawns()).launch?.claude).toMatchObject({ sourceId: workId, env: { ANTHROPIC_MODEL: 'work-only' } })
        expect(fallbackNote(engine, row.id)).toBeUndefined()
        expect(engine.getSession(row.id)?.metadata?.modelSourceId).toBe(workId)
    })

    it('a running session picked onto a model only the sleeping machine\'s gateway has: refused, not swapped without a word', async () => {
        const { engine, sourceAt, session, configured, workOffline } = make()
        await engine.getModelCatalog().collectMachine('m-home')
        await engine.getModelCatalog().collectMachine('m-work')
        const row = session('picked-by-bare-name', 'claude')
        ;(engine.getSession(row.id) as { active: boolean }).active = true
        workOffline()

        // `work-only` is a model of the catalog (the other gateway's), picked just now by its name.
        await expect(engine.applySessionConfig(row.id, { model: 'work-only' })).rejects.toMatchObject({ reasonCode: 'machine-offline' })
        expect(configured).toHaveLength(0)
        expect(engine.getSession(row.id)?.model).not.toBe('home-only')
        expect(fallbackNote(engine, row.id)).toBeUndefined()
    })

    it('picking a model for the session clears the note', async () => {
        const { engine, sourceAt, session, workOffline } = make()
        await engine.getModelCatalog().collectMachine('m-home')
        await engine.getModelCatalog().collectMachine('m-work')
        const workId = await sourceAt(WORK)
        const homeId = await sourceAt(HOME)
        const row = session('switched-then-picked', 'claude')
        await engine.applySessionConfig(row.id, { model: `${workId}:shared-model` })
        workOffline()
        await reopen(engine, row.id)
        expect(fallbackNote(engine, row.id)).toBeDefined()

        await engine.applySessionConfig(row.id, { model: `${homeId}:home-only` })
        expect(fallbackNote(engine, row.id)).toBeUndefined()
        expect(engine.getSession(row.id)?.metadata?.modelSourceId).toBe(homeId)
    })

    describe('a new session that names its model while the catalog cannot answer', () => {
        /** Through the gateway, as the create route and a bot do; a fresh stub id, so it is a new session. */
        const start = (gateway: RpcGateway, model: string) => gateway.spawnSession('m-home', '/tmp/project', 'claude', model,
            undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
            undefined, undefined, undefined, 'remote', undefined, 'a0000000-0000-4000-8000-00000000000b', undefined)

        it('the catalog threw: not the catalog\'s value as a model name, with no plan', async () => {
            const { engine, gateway, sourceAt, spawns } = make()
            await engine.getModelCatalog().collectMachine('m-home')
            await engine.getModelCatalog().collectMachine('m-work')
            const workId = await sourceAt(WORK)
            gateway.setSpawnLaunchPlanner(async () => { throw new Error('the catalog could not be read just now') })

            const result = await start(gateway, `${workId}:shared-model`)
            // Claude Code would ask the home gateway for a model that gateway does not have.
            expect(result).toMatchObject({ type: 'error', code: 'model_unavailable', childStarted: false })
            expect(spawns()).toHaveLength(0)
        })

        it('the plan did not fit the contract, so the catalog answered with nothing to start with: the same', async () => {
            const { engine, gateway, sourceAt, spawns } = make()
            await engine.getModelCatalog().collectMachine('m-home')
            await engine.getModelCatalog().collectMachine('m-work')
            const workId = await sourceAt(WORK)
            gateway.setSpawnLaunchPlanner(async () => ({ sourceId: null, ownGateway: false }))

            const result = await start(gateway, `${workId}:shared-model`)
            expect(result).toMatchObject({ type: 'error', code: 'model_unavailable', childStarted: false })
            expect(spawns()).toHaveLength(0)
        })

        it('a name the agent knows on the machine, with the catalog silent, starts as it would have without the catalog', async () => {
            const { gateway, spawns } = make()
            gateway.setSpawnLaunchPlanner(async () => { throw new Error('the catalog could not be read just now') })

            expect((await start(gateway, 'made-up-model')).type).toBe('success')
            expect(lastSpawn(spawns()).model).toBe('made-up-model')
        })
    })

    it('a session that is not running can be set to another machine\'s model before it is ever opened', async () => {
        const { engine, sourceAt, session, configured } = make()
        await engine.getModelCatalog().collectMachine('m-home')
        await engine.getModelCatalog().collectMachine('m-work')
        const workId = await sourceAt(WORK)
        // Archived before the catalog existed, or just imported: no process of this build has run for it yet.
        const archived = session('archived-long-ago', 'claude', {}, { modelCatalogLaunch: undefined, modelRelay: undefined })
        delete (engine.getSession(archived.id)!.metadata as Record<string, unknown>).capabilities
        expect(engine.getSession(archived.id)?.active).toBe(false)

        await engine.applySessionConfig(archived.id, { model: `${workId}:shared-model` })
        // Only stored: nothing is sent to a process, and the next start plans the gateway afresh.
        expect(configured).toHaveLength(0)
        expect(engine.getSession(archived.id)).toMatchObject({ model: 'shared-model', metadata: { modelSourceId: workId } })
    })

    it('a session whose process ended loses the token it reached other machines with; one handed to a local terminal keeps it', async () => {
        const { engine, sourceAt, session, configured } = make()
        await engine.getModelCatalog().collectMachine('m-home')
        await engine.getModelCatalog().collectMachine('m-work')
        const workId = await sourceAt(WORK)
        const relay = engine.getModelRelay()!
        const live = session('relayed-live', 'claude')
        ;(engine.getSession(live.id) as { active: boolean }).active = true
        const callWith = (token: string) => relay.call(new Request(`https://hub.example.com/cli/model-call/claude/${workId}/v1/messages`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: '{}' }), 'claude', workId, '/v1/messages')
        const token = async (): Promise<string> => {
            ;(engine.getSession(live.id) as { active: boolean }).active = true
            await engine.applySessionConfig(live.id, { model: `${workId}:shared-model` })
            return ((configured.at(-1)!.extra as { launch: ModelLaunchPlan }).launch.relay!.token)
        }

        const first = await token()
        expect((await callWith(first)).status).toBe(503)
        engine.handleSessionEnd({ sid: live.id, time: Date.now(), reason: 'completed' })
        expect((await callWith(first)).status).toBe(401)

        // Handed off to a local terminal: the process that takes over may be using the same token.
        const second = await token()
        expect(second).not.toBe(first)
        engine.handleSessionEnd({ sid: live.id, time: Date.now(), reason: 'handoff' })
        expect((await callWith(second)).status).toBe(503)
    })

    it('the Claude list a machine is given marks no row as current: there is no session to be current for', async () => {
        const { engine, sourceAt, session } = make()
        await engine.getModelCatalog().collectMachine('m-home')
        await engine.getModelCatalog().collectMachine('m-work')
        const workId = await sourceAt(WORK)
        // A session of this machine sits on the other gateway's model of a name both offer.
        await engine.applySessionConfig(session('on-work', 'claude').id, { model: `${workId}:shared-model` })

        const list = await engine.listClaudeModelsForMachine('m-home')
        expect(list.availableModels?.length).toBeGreaterThan(1)
        // The page marks the row itself, from the session it is opened for; a row the hub marked would stop it from looking.
        expect(list.availableModels?.filter((row) => row.isCurrent)).toEqual([])
    })

    describe('a live session whose token lay unused too long', () => {
        const staleNote = (h: ReturnType<typeof make>, sessionId: string) => h.engine.getSession(sessionId)?.metadata?.modelPlanStale
        /** The prompts the hub stored for the session, as the agent will get them. */
        const promptsOf = (h: ReturnType<typeof make>, sessionId: string): Array<{ type: string; text: string }> =>
            h.store.messages.getAllMessages(sessionId).map((message) => (message.content as { content: { type: string; text: string } }).content)
        /** A running session on the other machine's model, with the token its plan carried. */
        const relayed = async (h: ReturnType<typeof make>, key: string) => {
            await h.engine.getModelCatalog().collectMachine('m-home')
            await h.engine.getModelCatalog().collectMachine('m-work')
            const workId = await h.sourceAt(WORK)
            const row = h.session(key, 'claude')
            const token = async (): Promise<string> => {
                ;(h.engine.getSession(row.id) as { active: boolean }).active = true
                await h.engine.applySessionConfig(row.id, { model: `${workId}:shared-model` })
                return ((h.configured.at(-1)!.extra as { launch: ModelLaunchPlan }).launch.relay!.token)
            }
            /** The hub's ten-minute sweep, after a night in which nobody used the session. */
            const nightPasses = (): void => { h.clock.now += 13 * 60 * 60_000; h.engine.getModelRelay()!.sweep() }
            return { row, token, nightPasses, workId }
        }

        it('gets a new plan, with a new token, pushed to its process before the prompt goes out', async () => {
            const h = make()
            const { row, token, nightPasses, workId } = await relayed(h, 'idle-relayed')
            const first = await token()
            let promptsStoredWhenPushed = -1
            h.gateway.requestSessionConfig = (async (sessionId: string, config: unknown, extra: unknown) => {
                promptsStoredWhenPushed = h.store.messages.getAllMessages(sessionId).length
                h.configured.push({ sessionId, config, extra })
                return { applied: { model: 'shared-model' } }
            }) as never
            nightPasses()

            await h.engine.sendMessage(row.id, { text: 'good morning' })
            const pushed = h.configured.at(-1)!
            // The same model, a plan for the same gateway, and a token that is not the swept one.
            expect(pushed.config).toEqual({})
            const launch = (pushed.extra as { launch: ModelLaunchPlan; respawn?: boolean }).launch
            expect(launch.claude).toMatchObject({ sourceId: workId, env: { ANTHROPIC_MODEL: 'shared-model' } })
            expect(launch.relay?.token).toEqual(expect.stringMatching(/^[A-Za-z0-9_-]{16,}$/))
            expect(launch.relay?.token).not.toBe(first)
            expect((pushed.extra as { respawn?: boolean }).respawn).toBeUndefined()
            // Pushed first; the prompt was stored after that.
            expect(promptsStoredWhenPushed).toBe(0)
            expect(promptsOf(h, row.id)).toEqual([expect.objectContaining({ text: 'good morning' })])
        })

        it('a session on its machine\'s own gateway is left alone', async () => {
            const h = make()
            await h.engine.getModelCatalog().collectMachine('m-home')
            await h.engine.getModelCatalog().collectMachine('m-work')
            const homeId = await h.sourceAt(HOME)
            const row = h.session('idle-own-gateway', 'claude')
            ;(h.engine.getSession(row.id) as { active: boolean }).active = true
            await h.engine.applySessionConfig(row.id, { model: `${homeId}:shared-model` })
            const pushes = h.configured.length
            h.clock.now += 13 * 60 * 60_000
            h.engine.getModelRelay()!.sweep()

            await h.engine.sendMessage(row.id, { text: 'hello' })
            expect(h.configured).toHaveLength(pushes)
            expect(promptsOf(h, row.id)).toEqual([expect.objectContaining({ text: 'hello' })])
        })

        it('a process that cannot be given the plan does not hold the prompt back', async () => {
            const h = make()
            const { row, token, nightPasses } = await relayed(h, 'idle-old-process')
            await token()
            nightPasses()
            h.gateway.requestSessionConfig = (async () => { throw new Error('RPC handler not registered: set-session-config') }) as never
            const warn = spyOn(console, 'warn').mockImplementation(() => {})

            await h.engine.sendMessage(row.id, { text: 'still here?' })
            const said = warn.mock.calls.map((call) => call.join(' ')).join('\n')
            warn.mockRestore()
            expect(said).toContain(`session ${row.id}`)
            expect(promptsOf(h, row.id)).toEqual([expect.objectContaining({ text: 'still here?' })])
        })

        it('a renewal the process did not take is tried again on the next prompt', async () => {
            const h = make()
            const { row, token, nightPasses } = await relayed(h, 'idle-transient')
            await token()
            nightPasses()
            expect(h.engine.getModelRelay()!.touch(row.id)).toBe(false)

            // The first push after that is lost on the way (the process did not answer in time).
            let pushes = 0
            h.gateway.requestSessionConfig = (async () => { pushes += 1; throw new Error('RPC timed out') }) as never
            const warn = spyOn(console, 'warn').mockImplementation(() => {})
            try {
                await h.engine.sendMessage(row.id, { text: 'good morning' })
            } finally {
                warn.mockRestore()
            }
            expect(pushes).toBe(1)
            // The prompt went out all the same.
            expect(promptsOf(h, row.id)).toEqual([expect.objectContaining({ text: 'good morning' })])

            // The process still holds the swept token: the next prompt tries once more, and this time it is taken.
            h.gateway.requestSessionConfig = (async (sessionId: string, config: unknown, extra: unknown) => {
                pushes += 1
                h.configured.push({ sessionId, config, extra })
                return { applied: { model: 'shared-model' } }
            }) as never
            await h.engine.sendMessage(row.id, { text: 'still there?' })
            expect(pushes).toBe(2)
            // And once it is taken, no more: the hub has the token the process holds.
            await h.engine.sendMessage(row.id, { text: 'third' })
            expect(pushes).toBe(2)
        })

        it('a plan pushed for a change of the catalog that the process did not take leaves no token behind: the next prompt renews it', async () => {
            const h = make()
            const { row, token, nightPasses, workId } = await relayed(h, 'swept-then-changed')
            await token()
            nightPasses()
            expect(h.engine.getModelRelay()!.touch(row.id)).toBe(false)

            // Before the first prompt of the day the gateway is read again at another address; the process cannot take the plan just now.
            h.gateway.requestSessionConfig = (async () => { throw new Error('RPC timed out') }) as never
            const warn = spyOn(console, 'warn').mockImplementation(() => {})
            try {
                h.gateway.collectModelSetup = async (machineId: string) => structuredClone(report(machineId === 'm-work' ? 'work' : 'home', machineId === 'm-work' ? 'https://work2.example.com' : HOME)) as never
                await h.engine.getModelCatalog().collectMachine('m-work', { byOwner: true })
                await h.engine.whenCatalogChangesSettled()
            } finally {
                warn.mockRestore()
            }
            expect(staleNote(h, row.id)).toMatchObject({ reasonCode: 'push-failed' })
            // The plan carried a token minted for this push, and the process did not take it: the hub must not be left holding it.
            expect(h.engine.getModelRelay()!.touch(row.id)).toBe(false)

            // The prompt: the process is given a new plan, with a token it can use.
            const pushes = h.configured.length
            h.gateway.requestSessionConfig = (async (sessionId: string, config: unknown, extra: unknown) => {
                h.configured.push({ sessionId, config, extra })
                return { applied: { model: 'shared-model' } }
            }) as never
            await h.engine.sendMessage(row.id, { text: 'good morning' })
            expect(h.configured.slice(pushes)).toHaveLength(1)
            // And what the process runs on is the catalog's answer of now: the note of the refused push goes.
            expect(staleNote(h, row.id)).toBeUndefined()
            void workId
        })

        it('a renewal that is refused while a plan with the same token is taken in the same moment withdraws nothing', async () => {
            const h = make()
            const { row, token, nightPasses } = await relayed(h, 'renewal-racing-a-change')
            await token()
            nightPasses()
            // The renewal's push is lost on the way — and while it is out, a change of the catalog pushes the same plan, with the same token, and the process takes that one.
            let calls = 0
            h.gateway.requestSessionConfig = (async (sessionId: string, config: unknown, extra: unknown) => {
                calls += 1
                if (calls === 1) {
                    await (h.engine as unknown as { pushCurrentPlan: (sessionId: string, forToken: boolean) => Promise<string> }).pushCurrentPlan(sessionId, false)
                    throw new Error('RPC timed out')
                }
                h.configured.push({ sessionId, config, extra })
                return { applied: { model: 'shared-model' } }
            }) as never
            const warn = spyOn(console, 'warn').mockImplementation(() => {})
            try {
                await h.engine.sendMessage(row.id, { text: 'good morning' })
            } finally {
                warn.mockRestore()
            }
            // The token the process holds is the one the hub has: it stays.
            expect(h.engine.getModelRelay()!.touch(row.id)).toBe(true)
            expect(promptsOf(h, row.id)).toEqual([expect.objectContaining({ text: 'good morning' })])
        })

        it('a session whose row says it runs on a plan from before is given the plan of now as soon as the list is whole again: the note goes, and the next prompt has nothing to renew', async () => {
            const h = make()
            const { row, token } = await relayed(h, 'stale-then-renewed')
            await token()
            // The catalog is switched off under the running session: its token is withdrawn, and the row says what it runs on is from before.
            await h.engine.getModelCatalog().disable()
            await h.engine.whenCatalogChangesSettled()
            expect(staleNote(h, row.id)).toEqual({ reasonCode: 'gateway-changed', at: expect.any(Number) })
            expect(h.engine.getModelRelay()!.touch(row.id)).toBe(false)

            // Switched back on from the page (a machine read by the owner): every gateway has a new id; the session's model is found on the gateway as it is now.
            h.gateway.collectModelSetup = async (machineId: string) => structuredClone(report(machineId === 'm-work' ? 'work' : 'home', machineId === 'm-work' ? WORK : HOME)) as never
            const pushes = h.configured.length
            const warn = spyOn(console, 'warn').mockImplementation(() => {})
            try {
                await h.engine.getModelCatalog().collectMachine('m-work', { byOwner: true })
                for (let i = 0; i < 100 && !(await readModelCatalog(h.dir))?.machines['m-home']; i += 1) await new Promise((resolve) => setTimeout(resolve, 20))
                await h.engine.whenCatalogChangesSettled()
            } finally {
                warn.mockRestore()
            }
            // Not left for its next prompt: the session is given the plan for the gateway as it is now as soon as its machine is read again, and the hub holds the token.
            const pushed = h.configured.slice(pushes)
            expect(pushed).toHaveLength(1)
            expect((pushed[0]!.extra as { launch: ModelLaunchPlan }).launch.claude).toMatchObject({ keyHere: false, env: { ANTHROPIC_MODEL: 'shared-model' } })
            expect(staleNote(h, row.id)).toBeUndefined()
            expect(h.engine.getModelRelay()!.touch(row.id)).toBe(true)
            // The next prompt: nothing left to renew.
            const before = h.configured.length
            await h.engine.sendMessage(row.id, { text: 'good morning' })
            expect(h.configured.slice(before)).toHaveLength(0)
        })

        it('after the catalog was switched off and read again, a session that recorded the gateway of before is renewed on the gateway that has its model — at once, and it stays renewed through a restart of the hub', async () => {
            const h = make()
            const { row, token } = await relayed(h, 'renewed-after-restart')
            await token()
            const workBefore = h.engine.getSession(row.id)?.metadata?.modelSourceId
            // The catalog is switched off (every token withdrawn) and read again from the page: every gateway has a new id.
            await h.engine.getModelCatalog().disable()
            const pushes = h.configured.length
            await h.engine.getModelCatalog().collectMachine('m-work', { byOwner: true })
            for (let i = 0; i < 100 && !(await readModelCatalog(h.dir))?.machines['m-home']; i += 1) await new Promise((resolve) => setTimeout(resolve, 20))
            await h.engine.whenCatalogChangesSettled()
            // The hub remembers which gateway each one became, and says so on the rows — so it survives a restart.
            const workAfter = (await readModelCatalog(h.dir))!.sources.find((source) => source.baseUrl === WORK)!.id
            expect(workAfter).not.toBe(workBefore)
            expect(h.engine.getSession(row.id)?.metadata?.modelSourceId).toBe(workAfter)
            // The session, whose row said it ran on a plan from before, was given the plan of now as soon as the list was whole again: not left for its next prompt.
            const pushed = h.configured.slice(pushes)
            expect(pushed).toHaveLength(1)
            const launch = (pushed[0]!.extra as { launch: ModelLaunchPlan }).launch
            expect(launch.claude).toMatchObject({ sourceId: workAfter, keyHere: false })
            expect(launch.relay?.sources).toEqual([workAfter])
            expect(h.engine.getSession(row.id)?.metadata?.modelPlanStale).toBeUndefined()
            expect(h.engine.getModelRelay()!.touch(row.id)).toBe(true)

            // The hub restarts: the token the process was given is still the one the hub holds, and the first prompt of the day has nothing to renew.
            const restarted = h.restart()
            ;(restarted.engine.getSession(row.id) as { active: boolean }).active = true
            expect(restarted.engine.getModelRelay()!.touch(row.id)).toBe(true)
            expect(restarted.engine.getSession(row.id)?.metadata?.modelSourceId).toBe(workAfter)
            expect(restarted.engine.getSession(row.id)?.metadata?.modelPlanStale).toBeUndefined()
            const before = h.configured.length
            await restarted.engine.sendMessage(row.id, { text: 'good morning' })
            expect(h.configured.slice(before)).toHaveLength(0)
        })

        it('a machine that holds a gateway\'s key is back: a session whose row says it runs on a plan from before is given the plan of now at once — its token is back and the note goes', async () => {
            const h = make()
            const { row, token } = await relayed(h, 'stale-then-machine-back')
            await token()
            // The company machine, which holds the key of the session's gateway, is away: the session's token is gone and its row says what it runs on is from before.
            h.workOffline()
            h.clock.now += 13 * 60 * 60_000
            h.engine.getModelRelay()!.sweep()
            expect(h.engine.getModelRelay()!.touch(row.id)).toBe(false)
            ;(h.engine as unknown as { sessionCache: { setModelPlanStale: (sessionId: string, stale: { reasonCode: string; at: number }) => void } }).sessionCache.setModelPlanStale(row.id, { reasonCode: 'gateway-changed', at: Date.now() })
            const pushes = h.configured.length
            // Back: nothing is left for the session's next prompt.
            h.workOnline()
            for (let i = 0; i < 100 && h.configured.length === pushes; i += 1) await new Promise((resolve) => setTimeout(resolve, 20))
            await h.engine.whenCatalogChangesSettled()
            expect(h.configured.slice(pushes)).toHaveLength(1)
            expect((h.configured.at(-1)!.extra as { launch: ModelLaunchPlan }).launch.claude).toMatchObject({ keyHere: false, env: { ANTHROPIC_MODEL: 'shared-model' } })
            expect(h.engine.getModelRelay()!.touch(row.id)).toBe(true)
            expect(staleNote(h, row.id)).toBeUndefined()
        })

        it('a session that records a gateway the catalog does not know is renewed on the gateway that has its model, not left without a token', async () => {
            const h = make()
            const { row, token, nightPasses } = await relayed(h, 'recorded-gateway-unknown')
            await token()
            nightPasses()
            // The row names a gateway the catalog has no memory of (one of before the catalog was read again, in a hub that has since restarted).
            ;(h.engine as unknown as { sessionCache: { setModelSourceId: (sessionId: string, sourceId: string) => void } }).sessionCache.setModelSourceId(row.id, 'src_0ddba110')
            h.engine.getSession(row.id)!.model = 'work-only'
            const workId = (await readModelCatalog(h.dir))!.sources.find((source) => source.baseUrl === WORK)!.id
            const pushes = h.configured.length
            await h.engine.sendMessage(row.id, { text: 'good morning' })
            // What the plan names is the only gateway that has the model: pushed, and the row says so.
            const pushed = h.configured.slice(pushes)
            expect(pushed).toHaveLength(1)
            expect((pushed[0]!.extra as { launch: ModelLaunchPlan }).launch.claude).toMatchObject({ sourceId: workId, keyHere: false })
            expect(h.engine.getSession(row.id)?.metadata?.modelSourceId).toBe(workId)
            expect(h.engine.getModelRelay()!.touch(row.id)).toBe(true)
        })

        it('a renewal whose plan is for another model says so, and the session keeps what it has', async () => {
            const h = make()
            const { row, token, nightPasses } = await relayed(h, 'renewal-moved')
            await token()
            nightPasses()
            // The other machine is away: the plan of now would put the session on the home gateway's default — not pushed.
            h.workOffline()
            const warn = spyOn(console, 'warn').mockImplementation(() => {})
            let said = ''
            try {
                await h.engine.sendMessage(row.id, { text: 'good morning' })
                said = warn.mock.calls.map((call) => call.join(' ')).join('\n')
            } finally {
                warn.mockRestore()
            }
            expect(h.configured.slice(1)).toHaveLength(0)
            expect(said).toContain(`session ${row.id}`)
            expect(said).toContain('another')
        })

        it('a session from before the hub wrote gateways on rows, on a model only another machine\'s gateway has: the hub\'s start puts its gateway on the row', async () => {
            const h = make()
            await h.engine.getModelCatalog().collectMachine('m-home')
            await h.engine.getModelCatalog().collectMachine('m-work')
            const workId = await h.sourceAt(WORK)
            // The row of before: the model's bare name, no gateway.
            const rowId = 'a0000000-0000-4000-8000-000000000011'
            h.engine.getOrCreateSession('row-without-a-gateway', { path: '/tmp/project', host: 'm-home.local', machineId: 'm-home', flavor: 'claude', capabilities: WRAPPER_OF_THIS_BUILD }, { requests: {}, completedRequests: {} }, 'default', 'work-only', undefined, undefined, rowId)
            const row = h.engine.getSession(rowId)!
            ;(h.engine.getSession(row.id) as { active: boolean }).active = true
            expect(h.engine.getSession(row.id)?.model).toBe('work-only')
            expect(h.engine.getSession(row.id)?.metadata?.modelSourceId).toBeUndefined()
            // It was calling through the entry: the relay holds a token for the other machine's gateway.
            h.engine.getModelRelay()!.tokenFor({ sessionId: row.id, machine: 'm-home', gateways: [{ sourceId: workId, agent: 'claude' }] })

            const warn = spyOn(console, 'warn').mockImplementation(() => {})
            let restarted: ReturnType<typeof h.restart> | undefined
            let said = ''
            try {
                restarted = h.restart()
                await restarted.engine.backfillGatewaysFromRelay()
                said = warn.mock.calls.map((call) => call.join(' ')).join('\n')
            } finally {
                warn.mockRestore()
            }
            expect(restarted!.engine.getSession(row.id)?.metadata?.modelSourceId).toBe(workId)
            expect(said).toContain(`session ${row.id}`)
        })

        it('the same row, its token swept, the first prompt: the gateway is found from the record of its calls, the plan is pushed, and the call reaches the other machine\'s gateway', async () => {
            const h = make()
            await h.engine.getModelCatalog().collectMachine('m-home')
            await h.engine.getModelCatalog().collectMachine('m-work')
            const workId = await h.sourceAt(WORK)
            const rowId = 'a0000000-0000-4000-8000-000000000012'
            h.engine.getOrCreateSession('row-without-a-gateway-swept', { path: '/tmp/project', host: 'm-home.local', machineId: 'm-home', flavor: 'claude', capabilities: WRAPPER_OF_THIS_BUILD }, { requests: {}, completedRequests: {} }, 'default', 'work-only', undefined, undefined, rowId)
            const row = h.engine.getSession(rowId)!
            ;(h.engine.getSession(row.id) as { active: boolean }).active = true
            const relay = h.engine.getModelRelay()!
            const old = relay.tokenFor({ sessionId: row.id, machine: 'm-home', gateways: [{ sourceId: workId, agent: 'claude' }] })
            // Its calls went through the entry (nothing holds the key online here, so the entry says so — and writes the call down).
            await relay.call(new Request(`https://hub.example.com/cli/model-call/claude/${workId}/v1/messages`, { method: 'POST', headers: { authorization: `Bearer ${old}` }, body: '{}' }), 'claude', workId, '/v1/messages')
            h.clock.now += 13 * 60 * 60_000
            relay.sweep()
            expect(relay.touch(row.id)).toBe(false)

            const pushes = h.configured.length
            const warn = spyOn(console, 'warn').mockImplementation(() => {})
            let said = ''
            try {
                await h.engine.sendMessage(row.id, { text: 'good morning' })
                said = warn.mock.calls.map((call) => call.join(' ')).join('\n')
            } finally {
                warn.mockRestore()
            }
            const pushed = h.configured.slice(pushes)
            expect(pushed).toHaveLength(1)
            const launch = (pushed[0]!.extra as { launch: ModelLaunchPlan }).launch
            expect(launch.claude).toMatchObject({ sourceId: workId, keyHere: false })
            expect(h.engine.getSession(row.id)?.metadata?.modelSourceId).toBe(workId)
            expect(said).toContain(`session ${row.id}`)
            // The process's next call carries the new token: the entry knows it as this session's, and it is the other machine's gateway's to make.
            const token = launch.relay!.token
            const answer = await relay.call(new Request(`https://hub.example.com/cli/model-call/claude/${workId}/v1/messages`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: '{}' }), 'claude', workId, '/v1/messages')
            // Nothing holds the key online here, so that is what the entry says (not: not a token of any live session).
            expect(answer.status).toBe(503)
            expect(relay.recentCalls(5).at(-1)).toMatchObject({ sessionId: row.id, gateway: workId })
        })

        it('the same row reopened: the gateway is found from the relay\'s record before the plan is asked for, so the session is opened on the other machine\'s gateway, not the home one\'s model of that name', async () => {
            const h = make()
            await h.engine.getModelCatalog().collectMachine('m-home')
            await h.engine.getModelCatalog().collectMachine('m-work')
            const workId = await h.sourceAt(WORK)
            const rowId = 'a0000000-0000-4000-8000-000000000013'
            h.engine.getOrCreateSession('row-without-a-gateway-reopened', { path: '/tmp/project', host: 'm-home.local', machineId: 'm-home', flavor: 'claude', capabilities: WRAPPER_OF_THIS_BUILD }, { requests: {}, completedRequests: {} }, 'default', 'work-only', undefined, undefined, rowId)
            const relay = h.engine.getModelRelay()!
            const old = relay.tokenFor({ sessionId: rowId, machine: 'm-home', gateways: [{ sourceId: workId, agent: 'claude' }] })
            await relay.call(new Request(`https://hub.example.com/cli/model-call/claude/${workId}/v1/messages`, { method: 'POST', headers: { authorization: `Bearer ${old}` }, body: '{}' }), 'claude', workId, '/v1/messages')
            h.clock.now += 13 * 60 * 60_000
            relay.sweep()
            expect(h.engine.getSession(rowId)?.metadata?.modelSourceId).toBeUndefined()

            expect((await reopen(h.engine, rowId)).type).toBe('success')
            const spawn = lastSpawn(h.spawns())
            expect(spawn.launch?.claude).toMatchObject({ sourceId: workId, keyHere: false, env: { ANTHROPIC_MODEL: 'work-only' } })
            expect(h.engine.getSession(rowId)?.metadata?.modelSourceId).toBe(workId)
        })

        describe('a row of before that was switched back to the machine\'s own model of that name', () => {
            /** The row as the version online leaves it — the bare name of a model both gateways have, no gateway — with a token for the other machine's gateway left in the relay (that plan needed none). */
            const rowOfBefore = async (h: ReturnType<typeof make>, key: string, rowId: string) => {
                await h.engine.getModelCatalog().collectMachine('m-home')
                await h.engine.getModelCatalog().collectMachine('m-work')
                h.engine.getOrCreateSession(key, { path: '/tmp/project', host: 'm-home.local', machineId: 'm-home', flavor: 'claude', capabilities: WRAPPER_OF_THIS_BUILD }, { requests: {}, completedRequests: {} }, 'default', 'shared-model', undefined, undefined, rowId)
                const row = h.engine.getSession(rowId)!
                ;(h.engine.getSession(row.id) as { active: boolean }).active = true
                const workId = await h.sourceAt(WORK)
                const token = h.engine.getModelRelay()!.tokenFor({ sessionId: row.id, machine: 'm-home', gateways: [{ sourceId: workId, agent: 'claude' }] })
                return { row, workId, token }
            }

            it('the hub\'s start leaves the row as it is, and says why', async () => {
                const h = make()
                const { row, workId } = await rowOfBefore(h, 'switched-back-start', 'a0000000-0000-4000-8000-000000000021')
                const warn = spyOn(console, 'warn').mockImplementation(() => {})
                let restarted: ReturnType<typeof h.restart> | undefined
                let said = ''
                try {
                    restarted = h.restart()
                    await restarted.engine.backfillGatewaysFromRelay()
                    said = warn.mock.calls.map((call) => call.join(' ')).join('\n')
                } finally {
                    warn.mockRestore()
                }
                // The record cannot tell a session still on the other machine's model from one switched back: the machine's own gateway lists a model of that name too.
                expect(restarted!.engine.getSession(row.id)?.metadata?.modelSourceId).toBeUndefined()
                expect(said).toContain(`session ${row.id}`)
                expect(said).toContain(workId)
            })

            it('its token swept, the first prompt: nothing through the entry is pushed; the note and its one line are all', async () => {
                const h = make()
                const { row, workId, token } = await rowOfBefore(h, 'switched-back-swept', 'a0000000-0000-4000-8000-000000000022')
                const relay = h.engine.getModelRelay()!
                // Its calls of before went through the entry.
                await relay.call(new Request(`https://hub.example.com/cli/model-call/claude/${workId}/v1/messages`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: '{}' }), 'claude', workId, '/v1/messages')
                const restarted = h.restart()
                await restarted.engine.backfillGatewaysFromRelay()
                ;(restarted.engine.getSession(row.id) as { active: boolean }).active = true
                h.clock.now += 13 * 60 * 60_000
                relay.sweep()
                expect(relay.touch(row.id)).toBe(false)
                const pushes = h.configured.length
                const warn = spyOn(console, 'warn').mockImplementation(() => {})
                let said = ''
                try {
                    await restarted.engine.sendMessage(row.id, { text: 'good morning' })
                    said = warn.mock.calls.map((call) => call.join(' ')).join('\n')
                } finally {
                    warn.mockRestore()
                }
                expect(h.configured.slice(pushes)).toHaveLength(0)
                expect(restarted.engine.getSession(row.id)?.metadata?.modelSourceId).toBeUndefined()
                expect(restarted.engine.getSession(row.id)?.metadata?.modelPlanStale).toMatchObject({ reasonCode: 'gateway-changed' })
                expect(said).toContain(`session ${row.id}`)
                expect(said).toContain('own gateway')
            })

            it('reopened: opened on the machine\'s own model of that name, as before the upgrade', async () => {
                const h = make()
                const { row } = await rowOfBefore(h, 'switched-back-reopened', 'a0000000-0000-4000-8000-000000000023')
                const restarted = h.restart()
                await restarted.engine.backfillGatewaysFromRelay()
                const homeId = await h.sourceAt(HOME)
                ;(restarted.engine.getSession(row.id) as { active: boolean }).active = false
                expect((await restarted.engine.resumeSession(row.id, 'default')).type).toBe('success')
                expect(lastSpawn(h.spawns()).launch?.claude).toMatchObject({ sourceId: homeId, keyHere: true, env: { ANTHROPIC_MODEL: 'shared-model' } })
                expect(restarted.engine.getSession(row.id)?.metadata?.modelSourceId).toBe(homeId)
            })
        })

        describe('a dsh row of before that was switched back to the machine\'s own route of a model both dsh gateways have', () => {
            /** A dsh row as the version online leaves it: the route value, no gateway on the row, a token for the other machine's dsh gateway left in the relay, and calls of before that went through the entry. */
            const dshRowOfBefore = async (h: ReturnType<typeof make>, key: string, rowId: string, model: string) => {
                await h.engine.getModelCatalog().collectMachine('m-home')
                await h.engine.getModelCatalog().collectMachine('m-work')
                h.engine.getOrCreateSession(key, { path: '/tmp/project', host: 'm-home.local', machineId: 'm-home', flavor: 'dsh', capabilities: WRAPPER_OF_THIS_BUILD }, { requests: {}, completedRequests: {} }, 'default', model, undefined, undefined, rowId)
                const row = h.engine.getSession(rowId)!
                ;(h.engine.getSession(row.id) as { active: boolean }).active = true
                const workId = await h.sourceAt(WORK)
                const relay = h.engine.getModelRelay()!
                const token = relay.tokenFor({ sessionId: row.id, machine: 'm-home', gateways: [{ sourceId: workId, agent: 'dsh' }] })
                await relay.call(new Request(`https://hub.example.com/cli/model-call/dsh/${workId}/v1/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: '{}' }), 'dsh', workId, '/v1/chat/completions')
                return { row, workId, relay }
            }
            const restartSwept = async (h: ReturnType<typeof make>, rowId: string, relay: ReturnType<typeof make>['engine']['getModelRelay'] extends () => infer R ? NonNullable<R> : never) => {
                const restarted = h.restart()
                await restarted.engine.backfillGatewaysFromRelay()
                ;(restarted.engine.getSession(rowId) as { active: boolean }).active = true
                h.clock.now += 13 * 60 * 60_000
                relay.sweep()
                expect(relay.touch(rowId)).toBe(false)
                return restarted
            }

            it('its token swept, the first prompt: the row is left as it is, nothing is pushed and no note is raised', async () => {
                const h = make()
                const { row, workId, relay } = await dshRowOfBefore(h, 'dsh-switched-back', 'a0000000-0000-4000-8000-000000000031', dshModelValue('deepseek-official', 'd-shared'))
                const restarted = await restartSwept(h, row.id, relay)
                const pushes = h.configured.length
                const warn = spyOn(console, 'warn').mockImplementation(() => {})
                let said = ''
                try {
                    await restarted.engine.sendMessage(row.id, { text: 'good morning' })
                    said = warn.mock.calls.map((call) => call.join(' ')).join('\n')
                } finally {
                    warn.mockRestore()
                }
                const after = restarted.engine.getSession(row.id)
                // The row's value names the machine's own route: the record's gateway is not put down, the session runs on as it does (nothing through the entry), and nothing is said.
                expect(h.configured.slice(pushes)).toHaveLength(0)
                expect(after?.metadata?.modelSourceId).toBeUndefined()
                expect(after?.metadata?.modelPlanStale).toBeUndefined()
                expect(said).not.toContain(`session ${row.id}`)
                void workId
            })

            it('control: a dsh row of before on the other machine\'s catalog route, for a model the machine\'s own route does not have: the gateway is put down, the plan pushed, and the call goes through the entry', async () => {
                const h = make()
                const on = dshModelValue(`berry-${(await (async () => { await h.engine.getModelCatalog().collectMachine('m-home'); await h.engine.getModelCatalog().collectMachine('m-work'); return h.sourceAt(WORK) })()).slice(4)}`, 'work-dsh-default')
                const { row, workId, relay } = await dshRowOfBefore(h, 'dsh-on-remote-route', 'a0000000-0000-4000-8000-000000000032', on)
                expect(h.engine.getSession(row.id)?.metadata?.modelSourceId).toBeUndefined()
                h.clock.now += 13 * 60 * 60_000
                relay.sweep()
                expect(relay.touch(row.id)).toBe(false)
                const pushes = h.configured.length
                const warn = spyOn(console, 'warn').mockImplementation(() => {})
                let said = ''
                try {
                    await h.engine.sendMessage(row.id, { text: 'good morning' })
                    said = warn.mock.calls.map((call) => call.join(' ')).join('\n')
                } finally {
                    warn.mockRestore()
                }
                const pushed = h.configured.slice(pushes)
                expect(pushed).toHaveLength(1)
                const launch = (pushed[0]!.extra as { launch: ModelLaunchPlan }).launch
                expect(launch.dsh?.routes.map((route) => route.sourceId)).toContain(workId)
                expect(launch.relay?.sources).toContain(workId)
                expect(h.engine.getSession(row.id)?.metadata?.modelSourceId).toBe(workId)
                expect(h.engine.getSession(row.id)?.metadata?.modelPlanStale).toBeUndefined()
                expect(said).toContain(`session ${row.id}`)
                expect(relay.touch(row.id)).toBe(true)
            })
        })

        it('no plan through the entry can be given to a session that called through it: the row says so and a line is written, not silence', async () => {
            const h = make()
            const { row, token } = await relayed(h, 'renewal-no-plan')
            const first = await token()
            const relay = h.engine.getModelRelay()!
            // Its calls went through the entry.
            await relay.call(new Request(`https://hub.example.com/cli/model-call/claude/x/v1/messages`, { method: 'POST', headers: { authorization: `Bearer ${first}` }, body: '{}' }), 'claude', 'x', '/v1/messages')
            expect(relay.recentCalls(5).some((call) => call.sessionId === row.id)).toBe(true)
            // The catalog is switched off and read again (every id new), the hub restarted: nothing knows the session's gateway, and the home gateway has a model of the same name.
            const warn = spyOn(console, 'warn').mockImplementation(() => {})
            let restarted: ReturnType<typeof h.restart> | undefined
            let pushes = 0
            let said = ''
            try {
                await h.engine.getModelCatalog().disable()
                await h.engine.getModelCatalog().collectMachine('m-work', { byOwner: true })
                for (let i = 0; i < 100 && !(await readModelCatalog(h.dir))?.machines['m-home']; i += 1) await new Promise((resolve) => setTimeout(resolve, 20))
                await h.engine.whenCatalogChangesSettled()
                restarted = h.restart()
                await restarted.engine.backfillGatewaysFromRelay()
                // Its token is gone, and the row names a gateway the catalog has no memory of.
                relay.revokeSession(row.id)
                ;(restarted.engine as unknown as { sessionCache: { setModelSourceId: (sessionId: string, sourceId: string) => void } }).sessionCache.setModelSourceId(row.id, 'src_0ddba110')
                restarted.engine.getSession(row.id)!.model = 'shared-model'
                ;(restarted.engine.getSession(row.id) as { active: boolean }).active = true
                expect(relay.touch(row.id)).toBe(false)
                // The note of the switch-off was answered by the plan pushed when the catalog came back: nothing is from before — until this prompt.
                ;(restarted.engine as unknown as { sessionCache: { setModelPlanStale: (sessionId: string, stale: null) => void } }).sessionCache.setModelPlanStale(row.id, null)
                expect(restarted.engine.getSession(row.id)?.metadata?.modelPlanStale).toBeUndefined()
                warn.mockClear()
                pushes = h.configured.length
                await restarted.engine.sendMessage(row.id, { text: 'good morning' })
                said = warn.mock.calls.map((call) => call.join(' ')).join('\n')
            } finally {
                warn.mockRestore()
            }
            // Not pushed (the plan of now is the home gateway's model of that name, with no way through the entry), and not silence: the row says what it runs on is from before, and a line says so.
            expect(h.configured.slice(pushes)).toHaveLength(0)
            expect(restarted!.engine.getSession(row.id)?.metadata?.modelPlanStale).toMatchObject({ reasonCode: 'gateway-changed' })
            expect(said).toContain(`session ${row.id}`)
            expect(said).toContain('reopen')
        })

        it('and while the hub still holds the token the process has, a prompt pushes nothing', async () => {
            const h = make()
            const { row, token } = await relayed(h, 'token-kept')
            await token()
            // The Claude wrapper restarts Claude Code before the next message whenever a plan arrives: a plan is pushed only when it carries a new token.
            await h.engine.sendMessage(row.id, { text: 'one' })
            await h.engine.sendMessage(row.id, { text: 'two' })
            expect(h.configured.slice(1)).toHaveLength(0)
            expect(promptsOf(h, row.id)).toEqual([expect.objectContaining({ text: 'one' }), expect.objectContaining({ text: 'two' })])
        })
    })

    describe('the create route of the web', () => {
        /** The hub's route as the page calls it: `POST /api/machines/:id/spawn`. */
        const create = async (h: ReturnType<typeof make>, body: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> => {
            const app = new Hono<WebAppEnv>()
            app.use('*', async (c, next) => { c.set('namespace', 'default'); await next() })
            app.route('/api', createMachinesRoutes(() => h.engine))
            const response = await app.request('/api/machines/m-home/spawn', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ directory: '/tmp/project', ...body }) })
            return { status: response.status, body: await response.json() as Record<string, unknown> }
        }

        it('answers 409, with the reason, when a new Claude session names a gateway that is out of reach just now', async () => {
            const h = make()
            await h.engine.getModelCatalog().collectMachine('m-home')
            await h.engine.getModelCatalog().collectMachine('m-work')
            const workId = await h.sourceAt(WORK)
            h.workOffline()

            const refused = await create(h, { agent: 'claude', model: `${workId}:shared-model` })
            expect(refused.status).toBe(409)
            expect(refused.body).toEqual({ error: expect.stringContaining('machine-offline'), code: 'model_unavailable', reasonCode: 'machine-offline' })
            expect(h.spawns()).toHaveLength(0)
        })

        it('answers 409 the same way for a new dsh session that names a route whose key holder is away, instead of starting it on a default', async () => {
            const h = make()
            await h.engine.getModelCatalog().collectMachine('m-home')
            await h.engine.getModelCatalog().collectMachine('m-work')
            const workId = await h.sourceAt(WORK)
            h.workOffline()

            const refused = await create(h, { agent: 'dsh', model: dshModelValue(`berry-${workId.slice(4)}`, 'd-shared') })
            expect(refused.status).toBe(409)
            expect(refused.body).toMatchObject({ code: 'model_unavailable', reasonCode: 'machine-offline' })
            expect(h.spawns()).toHaveLength(0)
        })

        it('starts a new session that names no model on the machine\'s default, for either agent', async () => {
            const h = make()
            await h.engine.getModelCatalog().collectMachine('m-home')
            await h.engine.getModelCatalog().collectMachine('m-work')
            const homeId = await h.sourceAt(HOME)

            const claude = await create(h, { agent: 'claude' })
            expect(claude.status).toBe(200)
            expect(claude.body.type).toBe('success')
            expect(lastSpawn(h.spawns()).launch?.claude).toMatchObject({ sourceId: homeId, env: { ANTHROPIC_MODEL: 'home-only' } })

            const dsh = await create(h, { agent: 'dsh' })
            expect(dsh.status).toBe(200)
            expect(dsh.body.type).toBe('success')
            // dsh with no model of its own named: the machine's own fixed route, as it is.
            expect(lastSpawn(h.spawns()).model).toBeUndefined()
        })
    })

    describe('the catalog changes under a running session', () => {
        const WORK2 = 'https://work2.example.com'
        /** A running session on the other machine's model, with the token its plan carried. */
        const running = async (h: ReturnType<typeof make>, key: string) => {
            await h.engine.getModelCatalog().collectMachine('m-home')
            await h.engine.getModelCatalog().collectMachine('m-work')
            const workId = await h.sourceAt(WORK)
            const row = h.session(key, 'claude')
            ;(h.engine.getSession(row.id) as { active: boolean }).active = true
            await h.engine.applySessionConfig(row.id, { model: `${workId}:shared-model` })
            return { row, workId }
        }
        /** The company machine's gateway is read again — at another address, or as it is. */
        const readWorkAgain = async (h: ReturnType<typeof make>, address: string): Promise<void> => {
            h.gateway.collectModelSetup = async (machineId: string) => structuredClone(report(machineId === 'm-work' ? 'work' : 'home', machineId === 'm-work' ? address : HOME)) as never
            await h.engine.getModelCatalog().collectMachine('m-work', { byOwner: true })
            await h.engine.whenCatalogChangesSettled()
        }
        const staleNote = (h: ReturnType<typeof make>, sessionId: string) => h.engine.getSession(sessionId)?.metadata?.modelPlanStale

        it('a gateway that moved to another address: the session is given the plan for the new one and says it runs there', async () => {
            const h = make()
            const { row, workId } = await running(h, 'live-moved')
            const pushes = h.configured.length

            await readWorkAgain(h, WORK2)
            const pushed = h.configured.slice(pushes)
            expect(pushed).toHaveLength(1)
            expect(pushed[0]).toMatchObject({ sessionId: row.id, config: {} })
            const launch = (pushed[0]!.extra as { launch: ModelLaunchPlan }).launch
            const newId = await h.sourceAt(WORK2)
            expect(newId).not.toBe(workId)
            expect(launch.claude).toMatchObject({ sourceId: newId, baseUrl: WORK2, keyHere: false, env: { ANTHROPIC_MODEL: 'shared-model' } })
            expect(launch.relay?.sources).toEqual([newId])
            expect(h.engine.getSession(row.id)?.metadata).toMatchObject({ modelSourceId: newId })
            expect(staleNote(h, row.id)).toBeUndefined()
        })

        it('a session that records a gateway the catalog merged away is reached by a change of the gateway that stayed', async () => {
            const h = make()
            const HOME2 = 'https://home2.example.com'
            const { row, workId } = await running(h, 'recorded-former-id')
            const homeId = await h.sourceAt(HOME)
            // An upgrade merged the two gateways (one address, written two ways): the home gateway stayed and says it took the other's id.
            const settings = JSON.parse(readFileSync(getSettingsFile(h.dir), 'utf8')) as { modelCatalog: { sources: Array<{ id: string; baseUrl: string }> } }
            settings.modelCatalog.sources.find((source) => source.id === workId)!.baseUrl = HOME.replace('https://home.', 'https://HOME.')
            writeFileSync(getSettingsFile(h.dir), JSON.stringify(settings))
            __resetSettingsReadCacheForTests()
            // The next write of the catalog merges them: the home gateway stayed (the home machine still held it), and says it took the other's id.
            await h.engine.getModelCatalog().collectMachine('m-work', { byOwner: true })
            await h.engine.whenCatalogChangesSettled()
            const merged = (await readModelCatalog(h.dir))!
            expect(merged.sources.find((source) => source.id === homeId)?.formerIds).toEqual([workId])
            expect(merged.sources.some((source) => source.id === workId)).toBe(false)
            // The owner then has the home machine read again: its gateway lives at another address now.
            h.gateway.collectModelSetup = async (machineId: string) => structuredClone(report(machineId === 'm-work' ? 'work' : 'home', machineId === 'm-work' ? WORK : HOME2)) as never
            const pushes = h.configured.length
            await h.engine.getModelCatalog().collectMachine('m-home', { byOwner: true })
            await h.engine.whenCatalogChangesSettled()
            const kept = (await readModelCatalog(h.dir))!.sources.find((source) => source.baseUrl === HOME2)!
            // The session is given the plan for the gateway as it is now, and says it runs there.
            const pushed = h.configured.slice(pushes)
            expect(pushed).toHaveLength(1)
            expect((pushed[0]!.extra as { launch: ModelLaunchPlan }).launch.claude).toMatchObject({ sourceId: kept.id, baseUrl: HOME2 })
            expect(h.engine.getSession(row.id)?.metadata?.modelSourceId).toBe(kept.id)
            expect(staleNote(h, row.id)).toBeUndefined()
        })

        it('a session that ran on another model keeps the note through a change of the catalog, and is opened on its own model again', async () => {
            const h = make()
            const { row, workId } = await running(h, 'fallback-unique-then-moved')
            ;(h.engine.getSession(row.id) as { active: boolean }).active = true
            await h.engine.applySessionConfig(row.id, { model: `${workId}:work-only` })
            // Night: the other machine is away; the session is reopened on the home gateway's default, and its process reports that model.
            h.workOffline()
            expect((await reopen(h.engine, row.id)).type).toBe('success')
            ;(h.engine.getSession(row.id) as { active: boolean }).active = true
            h.engine.handleSessionAlive({ sid: row.id, time: Date.now(), model: 'home-only' })
            expect(fallbackNote(h.engine, row.id)).toMatchObject({ from: 'work-only', fromSourceId: workId, to: 'home-only' })

            // Morning: the other machine is up, and its gateway is read again at another address.
            h.workOnline()
            const pushes = h.configured.length
            await readWorkAgain(h, WORK2)
            // The process runs a model of the home gateway: the change does not reach it. Nothing is pushed, nothing is said, and the note that keeps the session's own model stays.
            expect(h.configured.slice(pushes)).toHaveLength(0)
            expect(staleNote(h, row.id)).toBeUndefined()
            expect(fallbackNote(h.engine, row.id)).toMatchObject({ from: 'work-only' })

            // Opened again: the session on `work-only` again, on the gateway as it is now.
            const newId = await h.sourceAt(WORK2)
            expect((await reopen(h.engine, row.id)).type).toBe('success')
            const spawn = lastSpawn(h.spawns())
            expect(spawn.launch?.claude).toMatchObject({ sourceId: newId, env: { ANTHROPIC_MODEL: 'work-only' } })
            expect(fallbackNote(h.engine, row.id)).toBeUndefined()
        })

        it('a dsh session that ran on another model keeps its note through a change of the catalog: the launch it is given does not put it on its own model, and the reopen does', async () => {
            const h = make()
            await h.engine.getModelCatalog().collectMachine('m-home')
            await h.engine.getModelCatalog().collectMachine('m-work')
            const workId = await h.sourceAt(WORK)
            const row = h.session('dsh-fallback-then-moved', 'dsh')
            ;(h.engine.getSession(row.id) as { active: boolean }).active = true
            const on = dshModelValue(`berry-${workId.slice(4)}`, 'work-dsh-default')
            await h.engine.applySessionConfig(row.id, { model: on })
            // Away: reopened on the machine's own dsh default; the row says what runs instead.
            h.workOffline()
            expect((await reopen(h.engine, row.id)).type).toBe('success')
            ;(h.engine.getSession(row.id) as { active: boolean }).active = true
            expect(fallbackNote(h.engine, row.id)).toMatchObject({ from: on, fromSourceId: workId })

            // Up again, the gateway read at another address: the running session is given the launch of now, with the gateway as it is now —
            // under the name the session's model gives it (dsh looks the provider of a session's model up by it to resume the session).
            h.workOnline()
            const pushes = h.configured.length
            await readWorkAgain(h, WORK2)
            const newId = await h.sourceAt(WORK2)
            const pushed = h.configured.slice(pushes)
            expect(pushed).toHaveLength(1)
            const routes = (pushed[0]!.extra as { launch: ModelLaunchPlan }).launch.dsh?.routes ?? []
            expect(routes.filter((route) => route.sourceId === newId).map((route) => route.route)).toEqual([`berry-${workId.slice(4)}`])
            expect(routes.some((route) => route.route === `berry-${newId.slice(4)}`)).toBe(false)
            // A launch mounts routes; it does not say which model dsh runs on. The process still runs the default, so the note stands.
            expect(fallbackNote(h.engine, row.id)).toMatchObject({ from: on })
            expect(staleNote(h, row.id)).toBeUndefined()

            // The reopen brings the session back to its model, by the name its route keeps.
            expect((await reopen(h.engine, row.id)).type).toBe('success')
            expect(lastSpawn(h.spawns()).model).toBe(on)
            expect(lastSpawn(h.spawns()).launch?.dsh?.routes.map((route) => [route.route, route.sourceId])).toEqual([[`berry-${workId.slice(4)}`, newId]])
            expect(fallbackNote(h.engine, row.id)).toBeUndefined()
        })

        it('a session is not moved by a change of the catalog: the plan the change would push is for another gateway', async () => {
            const h = make()
            const { row, workId } = await running(h, 'not-moved')
            // The other machine's gateway is read again at another address — and no longer lists the session's model; the home gateway has one of that name.
            const moved = report('work', WORK2)
            moved.claude = { ...moved.claude!, seats: { ANTHROPIC_MODEL: 'work-only' } }
            h.gateway.collectModelSetup = async (machineId: string) => structuredClone(machineId === 'm-work' ? moved : report('home', HOME)) as never
            const pushes = h.configured.length
            await h.engine.getModelCatalog().collectMachine('m-work', { byOwner: true })
            await h.engine.whenCatalogChangesSettled()
            // A plan for the home gateway's model of that name is not pushed: the session is the one on the other machine's model.
            expect(h.configured.slice(pushes)).toHaveLength(0)
            expect(staleNote(h, row.id)).toMatchObject({ reasonCode: 'gateway-changed' })
            // The row says which gateway the session's own one became (the one its machine holds now), and the model is the session's own.
            const movedId = await h.sourceAt(WORK2)
            expect(movedId).not.toBe(workId)
            expect(h.engine.getSession(row.id)?.metadata?.modelSourceId).toBe(movedId)
            expect(h.engine.getSession(row.id)?.model).toBe('shared-model')
        })

        it('a session that ran on another model, reopened while the catalog is switched off: opened on what it ran on, and the note stays', async () => {
            const h = make()
            const { row, workId } = await running(h, 'fallback-then-catalog-off')
            ;(h.engine.getSession(row.id) as { active: boolean }).active = true
            await h.engine.applySessionConfig(row.id, { model: `${workId}:work-only` })
            // Away: it runs on the home gateway's default, and its process says so.
            h.workOffline()
            expect((await reopen(h.engine, row.id)).type).toBe('success')
            ;(h.engine.getSession(row.id) as { active: boolean }).active = true
            h.engine.handleSessionAlive({ sid: row.id, time: Date.now(), model: 'home-only' })
            expect(fallbackNote(h.engine, row.id)).toMatchObject({ from: 'work-only' })

            // The owner switches the catalog off (every machine goes back to what it had) and opens the session again.
            await h.engine.getModelCatalog().disable()
            await h.engine.whenCatalogChangesSettled()
            expect((await reopen(h.engine, row.id)).type).toBe('success')
            const spawn = lastSpawn(h.spawns())
            // No plan says otherwise: the home gateway does not have `work-only`, so the session is opened on what it ran on — not on the catalog's value as a bare name.
            expect(spawn.launch).toBeUndefined()
            expect(spawn.model).toBe('home-only')
            expect(fallbackNote(h.engine, row.id)).toMatchObject({ from: 'work-only' })
            expect(h.engine.getSession(row.id)?.model).toBe('home-only')
        })

        it('a session of another namespace that runs on the machine is looked after the same way', async () => {
            const h = make()
            const { row, workId } = await running(h, 'live-tenant')
            // The same session, in a namespace of its own (the catalog is the default namespace's runners', but a session anywhere can run on their machines).
            const tenantId = 'a0000000-0000-4000-8000-00000000000c'
            h.engine.getOrCreateSession('tenant-session', { path: '/tmp/project', host: 'm-home.local', machineId: 'm-home', flavor: 'claude', capabilities: WRAPPER_OF_THIS_BUILD }, { requests: {}, completedRequests: {} }, 'tenant', `${workId}:shared-model`, undefined, undefined, tenantId)
            ;(h.engine.getSession(tenantId) as { active: boolean }).active = true
            await h.engine.applySessionConfig(tenantId, { model: `${workId}:shared-model` })
            expect(h.engine.getSession(tenantId)?.namespace).toBe('tenant')
            const pushes = h.configured.length

            await readWorkAgain(h, WORK2)
            expect(h.configured.slice(pushes).map((call) => call.sessionId).sort()).toEqual([row.id, tenantId].sort())
            expect(staleNote(h, tenantId)).toBeUndefined()
        })

        it('a read that changes nothing touches no session', async () => {
            const h = make()
            await running(h, 'live-reread')
            const pushes = h.configured.length

            await readWorkAgain(h, WORK)
            expect(h.configured).toHaveLength(pushes)
            expect(staleNote(h, (await h.sourceAt(WORK)) && h.engine.getSessionsByNamespace('default').find((candidate) => candidate.metadata?.modelSourceId)?.id!)).toBeUndefined()
        })

        it('the catalog switched off under a running session: nothing is pushed, and the row says what it runs on is from before', async () => {
            const h = make()
            const { row, workId } = await running(h, 'live-switched-off')
            const pushes = h.configured.length

            await h.engine.getModelCatalog().disable()
            await h.engine.whenCatalogChangesSettled()
            expect(h.configured).toHaveLength(pushes)
            expect(staleNote(h, row.id)).toEqual({ reasonCode: 'gateway-changed', at: expect.any(Number) })
            expect(h.engine.getSession(row.id)?.metadata?.modelSourceId).toBe(workId)
        })

        it('a process that cannot be given the new plan: the row says so, and the session is reopened onto the catalog\'s answer', async () => {
            const h = make()
            const { row, workId } = await running(h, 'live-refused')
            h.gateway.requestSessionConfig = (async () => { throw new Error('RPC handler not registered: set-session-config') }) as never

            await readWorkAgain(h, WORK2)
            expect(staleNote(h, row.id)).toEqual({ reasonCode: 'push-failed', at: expect.any(Number) })
            // The row says which gateway the session's one became; the note says the plan its process runs on is from before.
            expect(h.engine.getSession(row.id)?.metadata?.modelSourceId).toBe(await h.sourceAt(WORK2))

            // Opened again: started on the catalog's answer of now, and nothing is from before any more.
            h.gateway.requestSessionConfig = (async (sessionId: string, config: unknown, extra: unknown) => {
                h.configured.push({ sessionId, config, extra })
                return { applied: { model: 'shared-model' } }
            }) as never
            ;(h.engine.getSession(row.id) as { active: boolean }).active = false
            expect((await h.engine.resumeSession(row.id, 'default')).type).toBe('success')
            expect(staleNote(h, row.id)).toBeUndefined()
        })

        it('a session marked stale because a push was refused is current again once a model pick goes through', async () => {
            const h = make()
            const WORK2 = 'https://work2.example.com'
            await h.engine.getModelCatalog().collectMachine('m-home')
            await h.engine.getModelCatalog().collectMachine('m-work')
            const row = h.session('stale-then-picked', 'claude')
            ;(h.engine.getSession(row.id) as { active: boolean }).active = true
            const workId = await h.sourceAt(WORK)
            await h.engine.applySessionConfig(row.id, { model: `${workId}:shared-model` })
            // The gateway moves; the process cannot be given the new plan just now.
            h.gateway.requestSessionConfig = (async () => { throw new Error('RPC handler not registered: set-session-config') }) as never
            h.gateway.collectModelSetup = async (machineId: string) => structuredClone(report(machineId === 'm-work' ? 'work' : 'home', machineId === 'm-work' ? WORK2 : HOME)) as never
            await h.engine.getModelCatalog().collectMachine('m-work', { byOwner: true })
            await h.engine.whenCatalogChangesSettled()
            expect(staleNote(h, row.id)).toBeDefined()

            // Later the owner picks a model and the process takes the plan: what it runs on is the catalog's answer of now.
            const newId = await h.sourceAt(WORK2)
            h.gateway.requestSessionConfig = (async (sessionId: string, config: unknown, extra: unknown) => {
                h.configured.push({ sessionId, config, extra })
                return { applied: { model: (config as { model?: unknown }).model as string } }
            }) as never
            await h.engine.applySessionConfig(row.id, { model: `${newId}:shared-model` })
            expect(staleNote(h, row.id)).toBeUndefined()
        })

        it('a session that ran on a fallback is given its own model again when the gateway moves: the fallback note goes', async () => {
            const h = make()
            const WORK2 = 'https://work2.example.com'
            await h.engine.getModelCatalog().collectMachine('m-home')
            await h.engine.getModelCatalog().collectMachine('m-work')
            const row = h.session('fallback-then-moved', 'claude')
            ;(h.engine.getSession(row.id) as { active: boolean }).active = true
            const workId = await h.sourceAt(WORK)
            await h.engine.applySessionConfig(row.id, { model: `${workId}:shared-model` })
            // Reopened while the other machine was away: it runs on the home gateway's model of the same name.
            h.workOffline()
            expect((await reopen(h.engine, row.id)).type).toBe('success')
            ;(h.engine.getSession(row.id) as { active: boolean }).active = true
            expect(fallbackNote(h.engine, row.id)).toMatchObject({ fromSourceId: workId })

            // The gateway moves; the other machine is up and holds the new one: the running session is given the plan for its own model.
            h.workOnline()
            const pushes = h.configured.length
            h.gateway.collectModelSetup = async (machineId: string) => structuredClone(report(machineId === 'm-work' ? 'work' : 'home', machineId === 'm-work' ? WORK2 : HOME)) as never
            await h.engine.getModelCatalog().collectMachine('m-work', { byOwner: true })
            await h.engine.whenCatalogChangesSettled()
            const pushed = h.configured.slice(pushes)
            expect(pushed).toHaveLength(1)
            const newId = await h.sourceAt(WORK2)
            expect((pushed[0]!.extra as { launch: ModelLaunchPlan }).launch.claude).toMatchObject({ sourceId: newId, env: { ANTHROPIC_MODEL: 'shared-model' } })
            // Its process now runs on its own model, on the new gateway: nothing stands in for it any more.
            expect(fallbackNote(h.engine, row.id)).toBeUndefined()
        })    })

    describe('a token given for a start that did not happen', () => {
        const relayKnows = (h: ReturnType<typeof make>, sessionId: string): boolean => h.engine.getModelRelay()!.touch(sessionId)

        it('a new session the runner did not start loses the token its plan was given', async () => {
            const h = make()
            await h.engine.getModelCatalog().collectMachine('m-home')
            await h.engine.getModelCatalog().collectMachine('m-work')
            const workId = await h.sourceAt(WORK)
            // The runner neither confirms nor denies that a child came up: the stub is kept.
            h.setRunner(async () => { throw new Error('socket hung up') })

            const id = 'a0000000-0000-4000-8000-000000000004'
            const spawned = await h.engine.spawnSession('m-home', '/tmp/project', 'claude', `${workId}:shared-model`,
                undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
                undefined, undefined, 'remote', 'default', undefined, { reservedSessionId: id })
            expect(spawned.type).toBe('error')
            expect(h.engine.getSession(id)).toBeDefined()
            // No process holds it: the token is not left registered on the hub and the key holder's runner.
            expect(relayKnows(h, id)).toBe(false)
        })

        it('a session that could not be reopened loses its token too, until it is started again', async () => {
            const h = make()
            await h.engine.getModelCatalog().collectMachine('m-home')
            await h.engine.getModelCatalog().collectMachine('m-work')
            const workId = await h.sourceAt(WORK)
            const row = h.session('reopen-failed', 'claude')
            ;(h.engine.getSession(row.id) as { active: boolean }).active = true
            await h.engine.applySessionConfig(row.id, { model: `${workId}:shared-model` })
            expect(relayKnows(h, row.id)).toBe(true)
            ;(h.engine.getSession(row.id) as { active: boolean }).active = false
            h.setRunner(async () => { throw new Error('socket hung up') })

            expect((await h.engine.resumeSession(row.id, 'default')).type).toBe('error')
            expect(relayKnows(h, row.id)).toBe(false)

            // Started again later: a token is given for that start.
            h.setRunner(async (_method: string, params: unknown) => ({ type: 'success', sessionId: (params as { sessionId?: string }).sessionId }))
            expect((await h.engine.resumeSession(row.id, 'default')).type).toBe('success')
            expect(relayKnows(h, row.id)).toBe(true)
        })
    })

    it('a model pick that names the catalog while the catalog cannot answer: the catalog\'s value is not handed to the session\'s process as a model name', async () => {
        const { engine, sourceAt, session, configured } = make()
        await engine.getModelCatalog().collectMachine('m-home')
        await engine.getModelCatalog().collectMachine('m-work')
        const workId = await sourceAt(WORK)
        const row = session('picked-while-catalog-silent', 'claude')
        ;(engine.getSession(row.id) as { active: boolean }).active = true
        // A page that listed the models before the catalog was switched off sends the pick after it.
        await engine.getModelCatalog().disable()
        await engine.whenCatalogChangesSettled()
        const pushes = configured.length
        await expect(engine.applySessionConfig(row.id, { model: `${workId}:shared-model` })).rejects.toMatchObject({ reasonCode: 'catalog-unavailable' })
        expect(configured.slice(pushes)).toHaveLength(0)
        // A name the agent knows on the machine is not the catalog's: switched as before the catalog.
        await engine.applySessionConfig(row.id, { model: 'made-up-model' })
        expect(configured.slice(pushes)).toEqual([{ sessionId: row.id, config: { model: 'made-up-model' }, extra: undefined }])
    })

    it('a session opened from a local terminal, whose process cannot be given another gateway, is refused for that reason', async () => {
        const { engine, sourceAt, session } = make()
        await engine.getModelCatalog().collectMachine('m-home')
        await engine.getModelCatalog().collectMachine('m-work')
        const workId = await sourceAt(WORK)
        // `berry-bot resume` in a terminal starts a process without a plan; it says it cannot relay, and how it was started.
        const local = session('resumed-in-a-terminal', 'claude', { startedBy: 'terminal' }, { modelRelay: false })
        ;(engine.getSession(local.id) as { active: boolean }).active = true

        await expect(engine.applySessionConfig(local.id, { model: `${workId}:shared-model` })).rejects.toMatchObject({ reasonCode: 'session-started-locally' })
        // A process started by the runner from before the relay keeps the reason it had.
        const old = session('started-by-an-old-runner', 'claude', { startedBy: 'runner' }, { modelRelay: false })
        ;(engine.getSession(old.id) as { active: boolean }).active = true
        await expect(engine.applySessionConfig(old.id, { model: `${workId}:shared-model` })).rejects.toMatchObject({ reasonCode: 'session-started-before-catalog' })
    })
    describe('what a session\'s process says it can do, and when the hub waits for it', () => {
        /** What the wrapper reports of itself: its first metadata carries other capabilities; the two flags of the catalog come in a second write. */
        const report = (h: ReturnType<typeof make>, sessionId: string, capabilities: Record<string, unknown>): void => {
            const session = h.engine.getSession(sessionId)!
            const result = h.store.sessions.updateSessionMetadata(sessionId, { ...(session.metadata as object), capabilities }, session.metadataVersion, 'default')
            expect(result.result).toBe('success')
            ;(h.engine as unknown as { sessionCache: { refreshSession: (sessionId: string) => void } }).sessionCache.refreshSession(sessionId)
        }
        /** A session the hub started from a plan (no model named), its process up and its first metadata in. */
        const startedByTheHub = async (h: ReturnType<typeof make>, id: string, firstCapabilities: Record<string, unknown>): Promise<void> => {
            const spawned = await h.engine.spawnSession('m-home', '/tmp/project', 'claude', undefined,
                undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
                undefined, undefined, 'remote', 'default', undefined, { reservedSessionId: id })
            expect(spawned.type).toBe('success')
            h.engine.handleSessionAlive({ sid: id, time: Date.now() })
            report(h, id, firstCapabilities)
        }
        const SWITCH = { modelCatalogLaunch: true, modelRelay: true }

        it('a pick that comes before the process said the two flags is held, and goes through once it says them', async () => {
            const h = make()
            await h.engine.getModelCatalog().collectMachine('m-home')
            await h.engine.getModelCatalog().collectMachine('m-work')
            const workId = await h.sourceAt(WORK)
            const id = 'a0000000-0000-4000-8000-00000000000d'
            await startedByTheHub(h, id, { concurrentClients: true })

            let settled: string | undefined
            const pick = h.engine.applySessionConfig(id, { model: `${workId}:shared-model` }).then(() => { settled = 'ok' }, (error: { reasonCode?: string }) => { settled = `refused: ${error.reasonCode}` })
            await new Promise((resolve) => setTimeout(resolve, 400))
            expect(settled).toBeUndefined()
            expect(h.configured).toHaveLength(0)

            report(h, id, { concurrentClients: true, ...SWITCH })
            await pick
            expect(settled).toBe('ok')
            expect(h.configured).toHaveLength(1)
            expect((h.configured[0]!.extra as { launch: ModelLaunchPlan }).launch.claude).toMatchObject({ sourceId: workId, keyHere: false })
        }, 20_000)

        it('a session the hub did not start from a plan is answered at once: its process said what it can do, and that is what counts', async () => {
            const h = make()
            await h.engine.getModelCatalog().collectMachine('m-home')
            await h.engine.getModelCatalog().collectMachine('m-work')
            const workId = await h.sourceAt(WORK)
            const none = { modelCatalogLaunch: undefined, modelRelay: undefined, concurrentClients: true }
            // Opened by a runner from before the catalog, or in a terminal; the hub handed their processes no plan.
            const old = h.session('not-planned-old', 'claude', { startedBy: 'runner' }, none)
            ;(h.engine.getSession(old.id) as { active: boolean }).active = true
            const local = h.session('not-planned-terminal', 'claude', { startedBy: 'terminal' }, none)
            ;(h.engine.getSession(local.id) as { active: boolean }).active = true

            const startedAt = Date.now()
            await expect(h.engine.applySessionConfig(old.id, { model: `${workId}:shared-model` })).rejects.toMatchObject({ reasonCode: 'session-started-before-catalog' })
            await expect(h.engine.applySessionConfig(local.id, { model: `${workId}:shared-model` })).rejects.toMatchObject({ reasonCode: 'session-started-locally' })
            expect(Date.now() - startedAt).toBeLessThan(2_000)
            expect(h.configured).toHaveLength(0)
        }, 20_000)

        it('a model of the machine\'s own gateway is switched to at once, whatever the process has said: no waiting, no refusal', async () => {
            const h = make()
            await h.engine.getModelCatalog().collectMachine('m-home')
            await h.engine.getModelCatalog().collectMachine('m-work')
            const homeId = await h.sourceAt(HOME)
            const id = 'a0000000-0000-4000-8000-00000000000e'
            await startedByTheHub(h, id, { concurrentClients: true })
            // And one whose process said long ago that it cannot relay.
            const old = h.session('own-gateway-old-wrapper', 'claude', { startedBy: 'runner' }, { modelCatalogLaunch: undefined, modelRelay: undefined })
            ;(h.engine.getSession(old.id) as { active: boolean }).active = true

            const startedAt = Date.now()
            await h.engine.applySessionConfig(id, { model: `${homeId}:home-only` })
            await h.engine.applySessionConfig(old.id, { model: `${homeId}:home-only` })
            expect(Date.now() - startedAt).toBeLessThan(2_000)
            // Switched as before the catalog: the model string, no plan (the process either has not said it takes one, or said it does not).
            expect(h.configured.map((call) => [call.config, call.extra])).toEqual([[{ model: 'home-only' }, undefined], [{ model: 'home-only' }, undefined]])
        }, 20_000)

        it('a process the hub started from a plan that never says it can use one: refused after the wait, as a machine whose hapi needs an update', async () => {
            const h = make()
            await h.engine.getModelCatalog().collectMachine('m-home')
            await h.engine.getModelCatalog().collectMachine('m-work')
            const workId = await h.sourceAt(WORK)
            const id = 'a0000000-0000-4000-8000-00000000000f'
            await startedByTheHub(h, id, { concurrentClients: true })

            const startedAt = Date.now()
            await expect(h.engine.applySessionConfig(id, { model: `${workId}:shared-model` })).rejects.toMatchObject({ reasonCode: 'machine-old-runner' })
            expect(Date.now() - startedAt).toBeGreaterThanOrEqual(3_900)
            expect(h.configured).toHaveLength(0)
        }, 20_000)
    })
})
