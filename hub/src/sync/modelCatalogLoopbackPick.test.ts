import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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

/**
 * A gateway on a loopback address is the machine's that reported it, and
 * another machine can use it through the hub. A session of one machine that
 * names a loopback gateway of the other stays on that gateway — the hub never
 * moves it to this machine's gateway at the same address, which is another
 * service: not when it is reopened, started anew, its token renewed or a new
 * plan pushed, and the picker marks the row of the gateway it is on. (The one
 * thing given up for that: a session that ran on a loopback gateway two
 * machines shared before they were told apart goes on naming the first
 * machine's gateway, through that machine.)
 */

const LOOP = 'http://127.0.0.1:8312'
const RELAY_RUNNER = [MACHINE_CAPABILITIES.ModelCatalog, MACHINE_CAPABILITIES.ModelRelay]
const WRAPPER_OF_THIS_BUILD = { modelCatalogLaunch: true, modelRelay: true }
type Sent = { method: string; params: Record<string, unknown> }

/** As a runner of this build answers: a Claude gateway with a key on the machine. */
function report(baseUrl: string): CollectModelSetupV2Response {
    return {
        claude: { status: 'managed', baseUrl, authEnvName: 'ANTHROPIC_AUTH_TOKEN', hasKey: true, seats: { ANTHROPIC_MODEL: 'shared-model', ANTHROPIC_DEFAULT_SONNET_MODEL: 'shared-model' } },
        dsh: { status: 'unconfigured', baseUrl: null, hasKey: false, defaultModelId: null, models: [] },
    }
}

const dirs: string[] = []

/** The hub's engine with two machines whose runners answer at once; what is sent to them is kept. */
function make(addresses: { home: string; work: string } = { home: LOOP, work: LOOP }, settings: Record<string, unknown> = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'berry-catalog-loopback-pick-'))
    dirs.push(dir)
    __resetSettingsReadCacheForTests()
    // The hub's settings file as a hub that ran before leaves it, before anything reads it.
    writeFileSync(getSettingsFile(dir), JSON.stringify(settings))
    const store = new Store(':memory:')
    const io = { emit() {}, of: () => ({ to: () => ({ emit() {} }) }) }
    const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
    engine.stop()
    engine.setSettingsDataDirForTests(dir)
    const clock = { now: 1_000_000 }
    engine.setModelRelay(new ModelRelayService({ dataDir: dir, now: () => clock.now, tokenIdleMs: 60_000 }))
    const gateway = (engine as unknown as { rpcGateway: RpcGateway }).rpcGateway
    gateway.collectModelSetup = (async (machineId: string) => structuredClone(report(machineId === 'm-work' ? addresses.work : addresses.home))) as never
    gateway.probeModelSources = (async (_machineId: string, request: ProbeModelSourcesRequest) => ({
        results: request.sources.map((source) => ({ id: source.id, claude: { state: 'reachable', reasonCode: 'ok' }, dsh: { state: 'reachable', reasonCode: 'ok' } })),
    })) as never
    const sent: Sent[] = []
    const rpc = gateway as unknown as { rpcCall: (method: string, params: unknown) => Promise<unknown> }
    rpc.rpcCall = (async (method: string, params: unknown) => {
        sent.push({ method, params: params as Record<string, unknown> })
        // What a runner answers: started (a new session gets the id it made up), or reopened.
        return { type: 'success', sessionId: (params as { sessionId?: string }).sessionId ?? 'spawned-on-the-machine' }
    }) as never
    const pushed: Array<{ sessionId: string; launch?: ModelLaunchPlan }> = []
    gateway.requestSessionConfig = (async (sessionId: string, config: unknown, extra: unknown) => {
        pushed.push({ sessionId, launch: (extra as { launch?: ModelLaunchPlan })?.launch })
        // What a process of this build answers: it took the plan, and runs the model the hub named (none named: as before).
        return { applied: { model: (config as { model?: unknown }).model ?? 'as-before' } }
    }) as never
    ;(engine as unknown as { waitForSessionActive: (sessionId: string) => Promise<boolean> }).waitForSessionActive = async () => true
    for (const id of ['m-home', 'm-work']) {
        store.machines.getOrCreateMachine(id, { host: `${id}.local`, platform: 'darwin', happyCliVersion: '0.36.7', displayName: id, workspaceRoots: ['/tmp'], capabilities: [...RELAY_RUNNER, MACHINE_CAPABILITIES.AgentAvailability] }, null, 'default')
        engine.handleMachineAlive({ machineId: id, time: Date.now() })
    }
    const catalog = async () => (await readModelCatalog(dir))!
    const sourcesAt = async (baseUrl: string) => (await catalog()).sources.filter((source) => source.baseUrl === baseUrl)
    /** A session of `machineId` that is running; `beforeTheSplit` gives it the model and the gateway it was started on before there were two gateways. */
    const session = (key: string, machineId: 'm-home' | 'm-work', startedOn?: { model: string; modelSourceId: string }) => {
        const created = engine.getOrCreateSession(key, { path: '/tmp/project', host: `${machineId}.local`, machineId, flavor: 'claude', capabilities: WRAPPER_OF_THIS_BUILD, ...(startedOn ?? {}) }, { requests: {}, completedRequests: {} }, 'default')
        const row = engine.getSession(created.id)!
        ;(row as { active: boolean }).active = true
        return row
    }
    /** What the runner of `machineId` was last asked to start. */
    const lastSpawnOn = (machineId: string): { model?: string; launch?: ModelLaunchPlan } => {
        const call = sent.filter((entry) => entry.method === `${machineId}:spawn-happy-session`).at(-1)
        return (call?.params ?? {}) as { model?: string; launch?: ModelLaunchPlan }
    }
    /** The session's token lies unused past the relay's limit; the next prompt renews it. */
    const letTheTokenExpire = (): void => {
        clock.now += 13 * 60 * 60_000
        engine.getModelRelay()!.sweep()
    }
    return { dir, engine, gateway, sent, pushed, catalog, sourcesAt, session, lastSpawnOn, letTheTokenExpire, clock }
}
type Harness = ReturnType<typeof make>

const reopen = async (engine: SyncEngine, sessionId: string): Promise<{ type: string }> => {
    ;(engine.getSession(sessionId) as { active: boolean }).active = false
    return await engine.resumeSession(sessionId, 'default') as { type: string }
}
const quiet = async <T>(work: () => Promise<T>): Promise<T> => {
    const spy = spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
        return await work()
    } finally {
        spy.mockRestore()
    }
}

describe('a session of one machine on a loopback gateway of another', () => {
    beforeEach(() => { __resetSettingsReadCacheForTests() })
    afterEach(() => {
        __resetSettingsReadCacheForTests()
        while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
    })

    /** Two machines, each with a gateway on the same loopback address: two gateways, each its machine's own service. */
    async function twoGateways(): Promise<{ h: Harness; homeLoop: string; workLoop: string }> {
        const h = make()
        await h.engine.getModelCatalog().collectMachine('m-home')
        await h.engine.getModelCatalog().collectMachine('m-work')
        const [homeLoop, workLoop] = (await h.sourcesAt(LOOP)).map((source) => source.id)
        expect(workLoop).not.toBe(homeLoop)
        return { h, homeLoop, workLoop }
    }

    it('that the owner put there stays there: reopened, its token renewed, a new plan pushed', async () => {
        const { h, workLoop } = await twoGateways()
        // The owner picks, for a session of the home machine, a model of the company machine's loopback gateway: reached through that machine.
        const row = h.session('put-on-the-other', 'm-home')
        await h.engine.applySessionConfig(row.id, { model: `${workLoop}:shared-model` })
        const picked = h.pushed.at(-1)!.launch!
        expect(picked.claude).toMatchObject({ sourceId: workLoop, keyHere: false })
        expect(picked.relay?.sources).toEqual([workLoop])
        expect(h.engine.getSession(row.id)?.metadata?.modelSourceId).toBe(workLoop)

        // Reopened with everything as it was: opened on the gateway it is on, through that machine.
        expect((await reopen(h.engine, row.id)).type).toBe('success')
        const reopened = h.lastSpawnOn('m-home')
        expect(reopened.launch?.claude).toMatchObject({ sourceId: workLoop, keyHere: false })
        expect(reopened.launch?.relay?.sources).toEqual([workLoop])
        expect(h.engine.getSession(row.id)?.metadata?.modelSourceId).toBe(workLoop)

        // Its token lies unused past the relay's limit; the next prompt renews it: with a plan for the gateway the session is on.
        ;(h.engine.getSession(row.id) as { active: boolean }).active = true
        const pushesBefore = h.pushed.length
        h.letTheTokenExpire()
        await quiet(() => h.engine.sendMessage(row.id, { text: 'good morning' }))
        const renewals = h.pushed.slice(pushesBefore).filter((call) => call.sessionId === row.id && call.launch)
        expect(renewals).toHaveLength(1)
        expect(renewals[0]!.launch?.claude).toMatchObject({ sourceId: workLoop, keyHere: false })
        expect(renewals[0]!.launch?.relay?.sources).toEqual([workLoop])
        expect(h.engine.getSession(row.id)?.metadata?.modelSourceId).toBe(workLoop)
        expect(h.engine.getModelRelay()!.touch(row.id)).toBe(true)
    })

    it('and the picker marks the row of that gateway as the session\'s current one, not this machine\'s at the same address', async () => {
        const { h, homeLoop, workLoop } = await twoGateways()
        const rows = (await h.engine.getModelCatalog().listClaudeModels('m-home', { model: `${workLoop}:shared-model`, modelSourceId: workLoop }))!.availableModels!
        expect(rows.filter((row) => row.isCurrent).map((row) => row.sourceId)).toEqual([workLoop])
        expect(rows.some((row) => row.sourceId === homeLoop)).toBe(true)
    })

    it('and a new session started there on purpose is opened there', async () => {
        const { h, workLoop } = await twoGateways()
        // As the page's create form does: a fresh machine spawn, with the namespace a fresh spawn needs for its row.
        const started = await h.engine.spawnSession('m-home', '/tmp/project', 'claude', `${workLoop}:shared-model`,
            undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, 'default') as { type: string }
        expect(started.type).toBe('success')
        const spawn = h.lastSpawnOn('m-home')
        expect(spawn.launch?.claude).toMatchObject({ sourceId: workLoop, keyHere: false })
        expect(spawn.launch?.relay?.sources).toEqual([workLoop])
    })

    /** A catalog from before two gateways were told apart by machine: both machines filed under one loopback gateway. */
    const SHARED = {
        revision: 3, updatedAt: 1,
        sources: [{ id: 'src_cccccccc', name: 'Local', baseUrl: LOOP, claude: { authEnvName: 'ANTHROPIC_AUTH_TOKEN', context1m: false }, discoveredAt: null }],
        models: [{ id: 'm_00000003', sourceId: 'src_cccccccc', model: 'shared-model', agents: ['claude'], shownInPicker: true, origin: 'machine' }],
        machines: {
            'm-home': { name: 'm-home', collectedAt: 1, readWith: 3, claude: { status: 'managed', seats: { ANTHROPIC_MODEL: 'shared-model' }, ownSourceId: 'src_cccccccc' } },
            'm-work': { name: 'm-work', collectedAt: 1, readWith: 3, claude: { status: 'managed', seats: { ANTHROPIC_MODEL: 'shared-model' }, ownSourceId: 'src_cccccccc' } },
        },
    }

    it('a session that ran on a gateway two machines shared, before they were told apart, goes on naming the first machine\'s: through that machine while it is up, on this machine\'s own model when it is away', async () => {
        // The hub starts on a file with one shared gateway: it is split in two, the original id staying with the first machine.
        const h = make(undefined, { modelCatalog: SHARED })
        await h.engine.getModelCatalog().ensureLoaded()
        const pair = await h.sourcesAt(LOOP)
        expect(pair).toHaveLength(2)
        const first = 'src_cccccccc'
        expect(pair.find((source) => source.id === first)?.machineId).toBe('m-home')
        // A session of the second machine, started before there were two gateways: it names the one gateway there was.
        const row = h.session('from-before-the-split', 'm-work', { model: `${first}:shared-model`, modelSourceId: first })

        // Reopened: on the gateway it names — the first machine's, reached through that machine. (Not moved to this machine's gateway at the
        // same address on its own: the hub never moves a session off the gateway it names; the owner can switch it with one pick.)
        expect((await reopen(h.engine, row.id)).type).toBe('success')
        const reopened = h.lastSpawnOn('m-work')
        expect(reopened.launch?.claude).toMatchObject({ sourceId: first, keyHere: false })
        expect(reopened.launch?.relay?.sources).toEqual([first])
        expect(h.engine.getSession(row.id)?.metadata?.modelSourceId).toBe(first)

        // The first machine away: the session is not left without a model — it is opened on the same model of this machine's own gateway.
        ;(h.engine as unknown as { machineCache: { expireInactive: (now: number) => void } }).machineCache.expireInactive(Date.now() + 60_000)
        h.engine.handleMachineAlive({ machineId: 'm-work', time: Date.now() })
        expect(h.engine.getMachine('m-home')?.active).toBe(false)
        expect((await reopen(h.engine, row.id)).type).toBe('success')
        const fallenBack = h.lastSpawnOn('m-work')
        expect(fallenBack.launch?.claude).toMatchObject({ keyHere: true })
        expect(fallenBack.launch?.claude?.sourceId).not.toBe(first)
        // The plan says what became of the model it was on.
        expect(fallenBack.launch?.claude?.env.ANTHROPIC_MODEL).toBe('shared-model')
    })
})
