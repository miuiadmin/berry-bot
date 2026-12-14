import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MACHINE_CAPABILITIES } from '@berry/protocol'
import { setSettingsLockMaxAttemptsForTests } from '@berry/protocol/settingsFileLock'
import {
    MODEL_LAUNCH_LIMITS,
    ModelLaunchPlanSchema,
    claudeCatalogValue,
    type CollectModelSetupRequest,
    type CollectModelSetupV2Response,
    type ModelCatalog,
    type ModelCatalogModel,
    type ProbeModelSourcesRequest,
    type ProbeModelSourcesResponse,
} from '@berry/protocol/modelCatalog'
import { __resetSettingsReadCacheForTests, getSettingsFile } from '../config/settings'
import type { ModelRelayService } from '../relay/modelRelay'
import type { Machine } from './machineCache'
import { ModelCatalogService, type ModelCatalogServiceDeps } from './modelCatalogService'

/**
 * Keeping the catalog tidy, and what the hub hands out of it: gateways and
 * models can go, a gateway can move, what nobody uses any more stops being
 * shown, and a plan the runner would refuse is never handed to it.
 */

const HOME_URL = 'https://home.example.com'
const OLD = 'https://old.example.com'
const NEW = 'https://new.example.com'

function machine(id: string, options: { capable?: boolean; active?: boolean; name?: string } = {}): Machine {
    const capabilities = options.capable === false ? [MACHINE_CAPABILITIES.ModelCatalog] : [MACHINE_CAPABILITIES.ModelCatalog, MACHINE_CAPABILITIES.ModelRelay]
    return { id, namespace: 'default', active: options.active ?? true, metadata: { host: `${id}.local`, displayName: options.name ?? id, capabilities } } as unknown as Machine
}

/** A machine whose Claude Code runs on a gateway: the models of its seats are in use there. */
const claudeOn = (baseUrl: string, models = ['m-1', 'm-2']): CollectModelSetupV2Response => ({
    claude: { status: 'managed', baseUrl, authEnvName: 'ANTHROPIC_AUTH_TOKEN', hasKey: true, seats: { ANTHROPIC_MODEL: models[0]!, ANTHROPIC_DEFAULT_HAIKU_MODEL: models[1]! } },
    dsh: { status: 'unconfigured', baseUrl: null, hasKey: false, defaultModelId: null, models: [] },
})

interface Harness {
    dir: string
    service: ModelCatalogService
    machines: Map<string, Machine>
    reports: Record<string, CollectModelSetupV2Response | Error>
    probes: Array<{ machineId: string; request: ProbeModelSourcesRequest }>
    /** What the runner answers of a probe: the model lists, per gateway. */
    listed: Record<string, { claude?: string[]; dsh?: string[] }>
    tokens: number[]
    changed: number
    /** How many times a runner was asked about its machine. */
    reads: number
    /** Run before a runner answers a probe; may throw, as the hub's RPC layer does when nobody registered the handler. */
    beforeProbe: ((machineId: string, request: ProbeModelSourcesRequest) => Promise<void>) | null
    clock: { now: number }
    deps: ModelCatalogServiceDeps
}

const dirs: string[] = []
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** What a refused change comes back as, as plain data. */
const refusal = (work: Promise<unknown>): Promise<{ name: string; code?: string; machines?: string[]; sourceId?: string; message: string }> =>
    work.then(() => { throw new Error('not refused') }, (error: unknown) => {
        const refused = error as { name: string; code?: string; message: string; extra?: Record<string, unknown> }
        // What the route answers with: the code and what came with it, next to the message.
        return { name: refused.name, code: refused.code, message: refused.message, ...(refused.extra ?? {}) }
    })

async function setup(): Promise<Harness> {
    const dir = mkdtempSync(join(tmpdir(), 'berry-catalog-lifecycle-'))
    dirs.push(dir)
    __resetSettingsReadCacheForTests()
    const h: Harness = {
        dir,
        service: null as unknown as ModelCatalogService,
        machines: new Map([['m-home', machine('m-home', { name: 'Home' })], ['m-work', machine('m-work', { name: 'Work' })], ['m-old', machine('m-old', { name: 'Old', capable: false })]]),
        reports: {},
        probes: [],
        listed: {},
        tokens: [],
        changed: 0,
        reads: 0,
        beforeProbe: null,
        clock: { now: 1_000 },
        deps: null as unknown as ModelCatalogServiceDeps,
    }
    h.deps = {
        dataDir: () => dir,
        collect: async (machineId: string, _request: CollectModelSetupRequest) => {
            h.reads += 1
            const report = h.reports[machineId] ?? claudeOn(HOME_URL)
            if (report instanceof Error) throw report
            return structuredClone(report)
        },
        probe: async (machineId: string, request: ProbeModelSourcesRequest) => {
            if (h.beforeProbe) await h.beforeProbe(machineId, request)
            h.probes.push({ machineId, request })
            const results = request.sources.map((source) => {
                // A gateway lists its models for Claude Code; for dsh only when the test says so.
                const lists = h.listed[source.id] ?? { claude: [`${source.id}-listed-claude`] }
                return {
                    id: source.id,
                    claude: { state: 'reachable' as const, reasonCode: 'ok', ...(lists.claude ? { listedModelIds: lists.claude } : {}) },
                    dsh: { state: 'reachable' as const, reasonCode: 'ok', ...(lists.dsh ? { listedModelIds: lists.dsh } : {}) },
                }
            })
            return { results } satisfies ProbeModelSourcesResponse
        },
        listMachines: () => [...h.machines.values()],
        getMachine: (machineId) => h.machines.get(machineId),
        getSession: () => undefined,
        onCatalogChanged: () => { h.changed += 1 },
        now: () => h.clock.now,
        relay: {
            setCatalog: () => undefined,
            tokenFor: () => { h.tokens.push(1); return 'token-of-this-session-0001' },
            revokeAll: () => 0,
            revokeSession: () => true,
            recentCalls: () => [],
        } as unknown as ModelRelayService,
    }
    h.service = new ModelCatalogService(h.deps)
    await h.service.ensureLoaded()
    return h
}

const stored = (h: Harness): ModelCatalog => JSON.parse(readFileSync(getSettingsFile(h.dir), 'utf8')).modelCatalog as ModelCatalog
const storedSettings = (h: Harness): Record<string, unknown> => JSON.parse(readFileSync(getSettingsFile(h.dir), 'utf8')) as Record<string, unknown>
/** The settings file replaced behind the read cache's back, as a hub that ran before left it. */
const writeSettings = (h: Harness, settings: Record<string, unknown>): void => {
    writeFileSync(getSettingsFile(h.dir), JSON.stringify(settings))
    __resetSettingsReadCacheForTests()
}
/** The hub starts again on the same files: a new service over the same directory. */
const restart = async (h: Harness): Promise<ModelCatalogService> => {
    __resetSettingsReadCacheForTests()
    const again = new ModelCatalogService(h.deps)
    await again.ensureLoaded()
    return again
}
const sourceAt = async (h: Harness, baseUrl: string) => (await h.service.status()).catalog!.sources.find((source) => source.baseUrl === baseUrl)!
const rowOf = async (h: Harness, model: string, sourceId?: string) =>
    (await h.service.status()).catalog!.models.find((row) => row.model === model && (sourceId === undefined || row.sourceId === sourceId))!

describe('keeping the catalog tidy', () => {
    beforeEach(() => { __resetSettingsReadCacheForTests() })
    afterEach(() => {
        __resetSettingsReadCacheForTests()
        while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
    })

    it('refuses to delete a gateway some machine holds the key of, naming the machines', async () => {
        const h = await setup()
        await h.service.collectMachine('m-home')
        const held = await sourceAt(h, HOME_URL)
        const refused = await refusal(h.service.deleteSource(held.id))
        expect(refused.name).toBe('ModelCatalogError')
        expect(refused.code).toBe('gateway-in-use')
        expect(refused.machines).toEqual(['m-home'])
        expect(refused.message).toContain('m-home')
        expect((await h.service.status()).catalog?.sources).toHaveLength(1)
    })

    it('a gateway nobody holds a key for any more goes by itself when a machine is read, with its models: what is read is what is listed', async () => {
        const h = await setup()
        await h.service.collectMachine('m-home')
        const oldId = (await sourceAt(h, HOME_URL)).id
        // The machine moves to another address: its old gateway has nobody left holding its key.
        h.reports['m-home'] = claudeOn(NEW)
        await h.service.collectMachine('m-home')
        const status = await h.service.status()
        expect(status.catalog?.sources.map((source) => source.baseUrl)).toEqual([NEW])
        expect(status.catalog?.models.every((row) => row.sourceId !== oldId)).toBe(true)
        expect(status.machines.find((row) => row.machineId === 'm-home')?.holds.claude).not.toBe(oldId)
        // Gone from the file too, and nothing of it comes back at a restart.
        expect(stored(h).sources).toHaveLength(1)
        expect((await (await restart(h)).status()).catalog?.sources.map((source) => source.baseUrl)).toEqual([NEW])
    })

    it('lets the owner delete a model; one a machine still runs on is refused, naming the machine', async () => {
        const h = await setup()
        await h.service.collectMachine('m-home')
        const home = await sourceAt(h, HOME_URL)
        const inUse = await rowOf(h, 'm-1')
        const listed = await rowOf(h, `${home.id}-listed-claude`)
        // Added by hand and ticked: a row the owner may want gone.
        await h.service.addModel({ sourceId: home.id, model: 'wrong-one' })
        const wrong = await rowOf(h, 'wrong-one')

        expect(await refusal(h.service.deleteModel(inUse.id))).toMatchObject({ code: 'model-in-use', machines: ['m-home'] })
        // A model only listed, and one added by hand: gone.
        const after = await h.service.deleteModel(listed.id)
        expect(after.catalog?.models.some((row) => row.id === listed.id)).toBe(false)
        expect((await h.service.deleteModel(wrong.id)).catalog?.models.some((row) => row.id === wrong.id)).toBe(false)
        // A model the machine used to run on and no longer does (the owner never ticked it) goes by itself at the next read.
        h.reports['m-home'] = claudeOn(HOME_URL, ['m-3', 'm-4'])
        await h.service.collectMachine('m-home')
        expect((await h.service.status()).catalog?.models.some((row) => row.id === inUse.id)).toBe(false)
        await expect(h.service.deleteModel('m_zzzzzzzz')).rejects.toThrow('Model not found')
    })

    it('lets the owner move a gateway to another address, but not onto an address another gateway has', async () => {
        const h = await setup()
        await h.service.collectMachine('m-home')
        await h.service.collectMachine('m-work')
        h.reports['m-work'] = claudeOn(NEW)
        await h.service.collectMachine('m-work')
        const home = await sourceAt(h, HOME_URL)
        const work = await sourceAt(h, NEW)
        expect(await refusal(h.service.updateSource(home.id, { baseUrl: `${NEW}/` }))).toMatchObject({ code: 'gateway-exists', sourceId: work.id })

        // Moved: the same gateway (sessions name it by id), with its models and ticks, at the new address.
        await h.service.setShown({ ids: [(await rowOf(h, 'm-1')).id], shown: false })
        const rowsBefore = (await h.service.status()).catalog!.models.filter((row) => row.sourceId === home.id).length
        const moved = await h.service.updateSource(home.id, { baseUrl: 'https://moved.example.com/v1' })
        expect(moved.catalog?.sources.find((source) => source.id === home.id)).toMatchObject({ baseUrl: 'https://moved.example.com/v1', name: 'Home的网关' })
        expect(moved.catalog?.models.filter((row) => row.sourceId === home.id)).toHaveLength(rowsBefore)
        expect(moved.catalog?.models.find((row) => row.model === 'm-1')).toMatchObject({ shownInPicker: false, tickChosen: true })
        // The next read of the machine, now saying the new address, lands on the same gateway.
        h.reports['m-home'] = claudeOn('https://moved.example.com/v1')
        await h.service.collectMachine('m-home')
        expect((await h.service.status()).catalog?.sources.map((source) => source.baseUrl).sort()).toEqual([NEW, 'https://moved.example.com/v1'].sort())
        expect(work.id).toBe((await sourceAt(h, NEW)).id)
    })

    it('refuses a gateway name another gateway has; names it gives itself are unique too', async () => {
        const h = await setup()
        await h.service.collectMachine('m-home')
        await h.service.collectMachine('m-work')
        h.reports['m-work'] = claudeOn(NEW)
        await h.service.collectMachine('m-work')
        const home = await sourceAt(h, HOME_URL)
        const work = await sourceAt(h, NEW)
        expect(await refusal(h.service.updateSource(home.id, { name: work.name }))).toMatchObject({ code: 'name-taken' })
        // The same name it already has is not a collision.
        expect((await h.service.updateSource(home.id, { name: (await sourceAt(h, HOME_URL)).name })).catalog?.sources).toHaveLength(2)
    })

    it('the models a machine ran on and no longer does go by itself at its next read, unless the owner decided about their tick', async () => {
        const h = await setup()
        await h.service.collectMachine('m-home')
        const home = await sourceAt(h, HOME_URL)
        const usedToRun = await rowOf(h, 'm-2')
        const tickedByOwner = await rowOf(h, 'm-1')
        await h.service.setShown({ ids: [tickedByOwner.id], shown: true })
        // The machine now runs on other models.
        h.reports['m-home'] = claudeOn(HOME_URL, ['m-3', 'm-4'])
        await h.service.collectMachine('m-home')
        const models = (await h.service.status()).catalog!.models
        expect(models.some((row) => row.id === usedToRun.id)).toBe(false)
        // The owner's tick is theirs: the model stays, ticked.
        expect(models.find((row) => row.id === tickedByOwner.id)).toMatchObject({ shownInPicker: true, tickChosen: true })
        // What it runs on now is shown.
        expect(models.filter((row) => row.sourceId === home.id && row.shownInPicker).map((row) => row.model)).toEqual(expect.arrayContaining(['m-3', 'm-4']))
    })

    it('drops the models a gateway no longer lists when it is discovered again, unless the owner ticked them: those stay, marked missing', async () => {
        const h = await setup()
        await h.service.collectMachine('m-home')
        const home = await sourceAt(h, HOME_URL)
        h.listed[home.id] = { claude: ['listed-a', 'listed-b'] }
        await h.service.probeMachine('m-home', true)
        expect((await h.service.status()).catalog?.models.map((row) => row.model)).toEqual(expect.arrayContaining(['listed-a', 'listed-b']))
        const ticked = await rowOf(h, 'listed-b')
        await h.service.setShown({ ids: [ticked.id], shown: true })

        // The gateway lists something else now.
        h.clock.now += 60_000
        h.listed[home.id] = { claude: ['listed-c'] }
        await h.service.discover(home.id, 'm-home')
        const after = await h.service.status()
        const byModel = Object.fromEntries(after.catalog!.models.map((row) => [row.model, row]))
        expect(byModel['listed-a']).toBeUndefined()
        expect(byModel['listed-b']).toMatchObject({ shownInPicker: true, tickChosen: true, missing: true })
        expect(byModel['listed-c']).toMatchObject({ shownInPicker: false, origin: 'discovered' })
        expect(byModel['m-1']?.missing).toBeUndefined()
        // Listed again: the mark goes.
        h.clock.now += 60_000
        h.listed[home.id] = { claude: ['listed-b', 'listed-c'] }
        await h.service.discover(home.id, 'm-home')
        expect((await rowOf(h, 'listed-b'))?.missing).toBeUndefined()
        expect((await rowOf(h, 'listed-b'))?.shownInPicker).toBe(true)
    })
})

describe('what the hub hands out', () => {
    beforeEach(() => { __resetSettingsReadCacheForTests() })
    afterEach(() => {
        __resetSettingsReadCacheForTests()
        while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
    })

    /** Two dsh gateways of other machines, `count` models each, on a machine whose own dsh routes another tool wrote. */
    function catalogWith(count: number): ModelCatalog {
        const models: ModelCatalogModel[] = []
        for (let i = 0; i < count; i += 1) {
            models.push({ id: `m_${String(i).padStart(8, '0')}`, sourceId: 'src_aaaaaaab', model: `a-${i}`, agents: ['dsh'], shownInPicker: i < 3, origin: 'discovered' })
            models.push({ id: `m_${String(i + 100000).padStart(8, '0')}`, sourceId: 'src_aaaaaaac', model: `b-${i}`, agents: ['dsh'], shownInPicker: false, origin: 'discovered' })
        }
        models.push({ id: 'm_ffffffff', sourceId: 'src_aaaaaaaa', model: 'own-model', agents: ['dsh'], shownInPicker: true, origin: 'machine' })
        return {
            revision: 1,
            updatedAt: 1,
            sources: [
                { id: 'src_aaaaaaaa', name: 'Own', baseUrl: 'http://127.0.0.1:1', dsh: {}, discoveredAt: null, machineId: 'm-work' as string | undefined },
                { id: 'src_aaaaaaab', name: 'A', baseUrl: 'https://a.example.com', dsh: {}, discoveredAt: 1 },
                { id: 'src_aaaaaaac', name: 'B', baseUrl: 'https://b.example.com', dsh: {}, discoveredAt: 1 },
            ],
            models,
            machines: {
                'm-work': {
                    name: 'Work', collectedAt: 1, readWith: 3,
                    dsh: { status: 'routes', defaultModelId: 'own-model', ownSourceId: 'src_aaaaaaaa', ownLlmConfig: { maxTokens: 1 }, ownModels: [{ id: 'own-model' }], ownRoutes: [] },
                },
                'm-home': {
                    name: 'Home', collectedAt: 1, readWith: 3,
                    dsh: { status: 'managed', defaultModelId: 'a-0', ownSourceId: 'src_aaaaaaab', ownModels: [{ id: 'a-0' }], ownLlmConfig: { maxTokens: 1 }, ownRoutes: [{ routeId: 'llm-deepseek', displayName: 'A', sourceId: 'src_aaaaaaab', models: [{ id: 'a-0' }] }] },
                },
            },
        }
    }

    async function setupWith(count: number): Promise<Harness> {
        const h = await setup()
        writeSettings(h, { modelCatalog: catalogWith(count) })
        h.service = new ModelCatalogService(h.deps)
        await h.service.ensureLoaded()
        return h
    }
    const writeSettings = (h: Harness, settings: Record<string, unknown>): void => {
        writeFileSync(getSettingsFile(h.dir), JSON.stringify(settings))
        __resetSettingsReadCacheForTests()
    }

    for (const count of [200, 240]) {
        it(`hands a dsh session on the machine with its own routes a plan the contract accepts (${count * 2} models under the fixed route)`, async () => {
            const h = await setupWith(count)
            const plan = await h.service.planFor({ machineId: 'm-work', agent: 'dsh', model: null, sessionId: 'sess-1', purpose: 'spawn' })
            expect(plan?.launch).toBeDefined()
            expect(ModelLaunchPlanSchema.safeParse(plan!.launch).success).toBe(true)
        })
    }

    for (const count of [251, 300]) {
        it(`keeps the plan within the contract when the fixed route has more models than it may carry (${count * 2}): the model the session starts on, then the ticked ones, then as many of the rest`, async () => {
            const h = await setupWith(count)
            const errors: string[] = []
            const spy = spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(' ')) })
            try {
                const plan = await h.service.planFor({ machineId: 'm-work', agent: 'dsh', model: null, sessionId: 'sess-1', purpose: 'spawn' })
                // The plan itself keeps every list within `MODEL_LAUNCH_LIMITS` (the catalog holds more than any of
                // them), so a catalog past a limit is no reason to start the session as without the catalog.
                expect(plan?.launch).toBeDefined()
                expect(ModelLaunchPlanSchema.safeParse(plan!.launch).success).toBe(true)
                expect(errors).toEqual([])
                const fixed = plan!.launch!.dsh!.fixed!.models
                expect(fixed).toHaveLength(MODEL_LAUNCH_LIMITS.fixedModels)
                // What the session starts on comes first: the model the machine's own dsh starts on (the gateway behind the route, first under it).
                expect(fixed.slice(0, 3).map((entry) => entry.model.id)).toEqual(['own-model', 'a-0', 'a-1'])
                // Then the rest in the gateways' order, as many as fit: every model of the first gateway, the first ones of the second.
                expect(fixed.filter((entry) => entry.sourceId === 'src_aaaaaaab').map((entry) => entry.model.id)).toEqual(Array.from({ length: count }, (_unused, i) => `a-${i}`))
                expect(fixed.filter((entry) => entry.sourceId === 'src_aaaaaaac').map((entry) => entry.model.id)).toEqual(Array.from({ length: MODEL_LAUNCH_LIMITS.fixedModels - count - 1 }, (_unused, i) => `b-${i}`))
                // A plan that fits is handed out with its token: one for both gateways under the route.
                expect(h.tokens.length).toBeGreaterThan(0)
            } finally {
                spy.mockRestore()
            }
        })
    }

    it('picks for a launch plan the models it can carry: the current one first, then the ticked ones, then the rest', async () => {
        const { pickPlanModels } = await import('../config/modelCatalog')
        const candidates = Array.from({ length: 600 }, (_unused, i) => `m-${i}`)
        const picked = pickPlanModels(candidates, (model) => model === 'm-599', (model) => Number(model.slice(2)) >= 500, 500)
        expect(picked).toHaveLength(500)
        // The current one first, then the other ticked ones (in their order), then the rest — and nothing twice.
        expect(picked.slice(0, 100)).toEqual(['m-599', ...Array.from({ length: 99 }, (_unused, i) => `m-${500 + i}`)])
        expect(picked.slice(100, 103)).toEqual(['m-0', 'm-1', 'm-2'])
        expect(new Set(picked).size).toBe(500)
        expect(picked).not.toContain('m-401')
        // Everything fits: the order is kept.
        expect(pickPlanModels(['a', 'b', 'c'], () => false, () => true, 500)).toEqual(['a', 'b', 'c'])
    })

        it('does not hand out a plan that does not fit the contract — whatever makes it not fit — and asks for no token for it', async () => {
            const h = await setupWith(200)
            const errors: string[] = []
            const spy = spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(' ')) })
            // The plan is checked by the contract before it goes out; here the check says no, as it would for a plan too large to carry.
            h.service = new ModelCatalogService({ ...h.deps, launchPlanParses: () => false })
            try {
                const plan = await h.service.planFor({ machineId: 'm-work', agent: 'dsh', model: null, sessionId: 'sess-1', purpose: 'spawn' })
                expect(plan).toEqual({ sourceId: null, ownGateway: false })
                expect(h.tokens).toEqual([])
                expect(errors.join('\n')).toContain('does not fit the contract')
            } finally {
                spy.mockRestore()
            }
            // The same catalog, checked by the contract itself: the plan goes out, and a token is asked for it.
            h.service = new ModelCatalogService(h.deps)
            expect((await h.service.planFor({ machineId: 'm-work', agent: 'dsh', model: null, sessionId: 'sess-1', purpose: 'spawn' }))?.launch).toBeDefined()
            expect(h.tokens).toHaveLength(1)
        })

    it('offers another machine\'s loopback gateway through the hub while the machine holding its key is connected, and probes it only from that machine', async () => {
        const h = await setup()
        h.reports['m-home'] = claudeOn('http://127.0.0.1:4000', ['home-local-1'])
        h.reports['m-work'] = claudeOn('https://work.example.com', ['work-1'])
        await h.service.collectMachine('m-home')
        await h.service.collectMachine('m-work')
        const local = await sourceAt(h, 'http://127.0.0.1:4000')
        expect(local.machineId).toBe('m-home')

        // Work's picker lists it, usable while home is connected.
        const workRows = (await h.service.listClaudeModels('m-work'))!.availableModels!
        expect(workRows.find((row) => row.sourceId === local.id)).toMatchObject({ available: true })
        // A session on work is switched to it: the gateway is named, its key said to be elsewhere, and a token is asked for.
        const plan = (await h.service.planFor({ machineId: 'm-work', agent: 'claude', model: claudeCatalogValue(local.id, 'home-local-1'), sessionId: 's', purpose: 'switch' }))!
        expect(plan).toMatchObject({
            sourceId: local.id,
            ownGateway: false,
            model: 'home-local-1',
            launch: { claude: { sourceId: local.id, baseUrl: 'http://127.0.0.1:4000', keyHere: false }, relay: { sources: [local.id] } },
        })
        expect(h.tokens).toHaveLength(1)

        // Home goes offline: the gateway is out of reach from work, and said to be so.
        h.machines.set('m-home', machine('m-home', { active: false }))
        expect((await h.service.listClaudeModels('m-work'))!.availableModels!.find((row) => row.sourceId === local.id)).toMatchObject({ available: false, unavailableReason: 'machine-offline' })
        expect(await h.service.planFor({ machineId: 'm-work', agent: 'claude', model: claudeCatalogValue(local.id, 'home-local-1'), sessionId: 's', purpose: 'switch' })).toMatchObject({ sourceId: null, unavailable: { model: 'home-local-1', reasonCode: 'machine-offline' } })
        expect(h.tokens).toHaveLength(1)

        // On home itself it is its own gateway: the key is here, and no token is asked for.
        h.machines.set('m-home', machine('m-home'))
        const own = (await h.service.planFor({ machineId: 'm-home', agent: 'claude', model: claudeCatalogValue(local.id, 'home-local-1'), sessionId: 's-own' }))!
        expect(own).toMatchObject({ sourceId: local.id, ownGateway: true, launch: { claude: { keyHere: true } } })
        expect(own.launch?.relay).toBeUndefined()
        expect(h.tokens).toHaveLength(1)

        // It is on home's loopback address: only home can reach it, so only home tries it.
        expect([...new Set(h.probes.filter((call) => call.request.sources.some((source) => source.id === local.id)).map((call) => call.machineId))]).toEqual(['m-home'])

        // A gateway on the same loopback address of another machine is that machine's own: two gateways, two key holders.
        h.reports['m-work'] = claudeOn('http://localhost:4000', ['work-local-1'])
        await h.service.collectMachine('m-work')
        const status = await h.service.status()
        const pair = status.catalog!.sources.filter((source) => source.machineId !== undefined)
        expect(pair.map((source) => [source.machineId, source.baseUrl]).sort()).toEqual([['m-home', 'http://127.0.0.1:4000'], ['m-work', 'http://localhost:4000']])
        expect(pair.map((source) => source.id)).not.toContain(undefined)
        expect(pair[0]!.id).not.toBe(pair[1]!.id)
        expect(status.machines.find((row) => row.machineId === 'm-home')?.holds.claude).toBe(local.id)
        expect(status.machines.find((row) => row.machineId === 'm-work')?.holds.claude).toBe(pair.find((source) => source.machineId === 'm-work')!.id)
    })

describe('what the page can see', () => {
    beforeEach(() => { __resetSettingsReadCacheForTests() })
    afterEach(() => {
        __resetSettingsReadCacheForTests()
        while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
    })

    it('says of a machine whose read failed when and why; the page\'s read is an error then, not a success; a good read clears it', async () => {
        const h = await setup()
        await h.service.collectMachine('m-home')
        const first = (await h.service.status()).machines.find((row) => row.machineId === 'm-home')!
        expect(first.lastReadError).toBeNull()

        // The runner does not answer in time.
        const timeout = Object.assign(new Error('the runner did not answer within 20000 ms'), { name: 'RpcTimeoutError' })
        h.reports['m-home'] = timeout
        h.clock.now += 1000
        expect(await refusal(h.service.collectMachine('m-home', { byOwner: true }))).toMatchObject({ name: 'ModelCatalogError', code: 'timeout' })
        const failed = (await h.service.status()).machines.find((row) => row.machineId === 'm-home')!
        expect(failed.lastReadError).toEqual({ at: h.clock.now, code: 'timeout' })
        expect(failed.collectedAt).toBe(first.collectedAt)
        // Said with what the machine was read from last, so the hub restart keeps it.
        expect(stored(h).machines['m-home']?.lastReadError).toEqual({ at: h.clock.now, code: 'timeout' })

        // A read that succeeds clears it — in the same hub process, not only by way of a restart.
        delete h.reports['m-home']
        h.clock.now += 1000
        await h.service.collectMachine('m-home')
        const good = (await h.service.status()).machines.find((row) => row.machineId === 'm-home')!
        expect(good.lastReadError).toBeNull()
        expect(stored(h).machines['m-home']?.lastReadError).toBeUndefined()

        // Said with what the machine was read from last, so the hub's restart keeps it.
        h.reports['m-home'] = timeout
        h.clock.now += 1000
        await refusal(h.service.collectMachine('m-home', { byOwner: true }))
        h.service = await restart(h)
        expect((await h.service.status()).machines.find((row) => row.machineId === 'm-home')?.lastReadError).toEqual({ at: h.clock.now, code: 'timeout' })
        delete h.reports['m-home']
        await h.service.collectMachine('m-home')
        expect((await h.service.status()).machines.find((row) => row.machineId === 'm-home')?.lastReadError).toBeNull()
        // A machine that cannot be read, and one whose read is under way, are said too.
        expect(await refusal(h.service.collectMachine('m-old', { byOwner: true }))).toMatchObject({ code: 'not-capable' })
    })

    it('clears the failure of a machine whose very first read failed once its second read succeeds', async () => {
        const h = await setup()
        const timeout = Object.assign(new Error('the runner did not answer within 20000 ms'), { name: 'RpcTimeoutError' })
        h.reports['m-work'] = timeout
        await refusal(h.service.collectMachine('m-work', { byOwner: true }))
        const rowOf = async () => (await h.service.status()).machines.find((row) => row.machineId === 'm-work')!
        expect((await rowOf()).lastReadError).toMatchObject({ code: 'timeout' })
        delete h.reports['m-work']
        await h.service.collectMachine('m-work')
        expect((await rowOf()).lastReadError).toBeNull()
    })

    it('answers an error, not a success, when there is no machine to discover a gateway\'s models from', async () => {
        const h = await setup()
        await h.service.collectMachine('m-home')
        const home = await sourceAt(h, HOME_URL)
        h.machines.set('m-home', machine('m-home', { active: false }))
        expect(await refusal(h.service.discover(home.id))).toMatchObject({ name: 'ModelCatalogError', code: 'no-machine-online' })
        expect(await refusal(h.service.discover('src_zzzzzzzz'))).toMatchObject({ code: 'gateway-not-found' })
        expect(await h.service.probeMachine('m-old', true)).toEqual({ ok: false, code: 'not-capable' })
    })

    it('names machines as the hub does now, marks one the hub no longer lists as gone, and forgets one when asked', async () => {
        const h = await setup()
        await h.service.collectMachine('m-home')
        await h.service.collectMachine('m-work')
        h.reports['m-work'] = claudeOn('https://work.example.com', ['work-1'])
        await h.service.collectMachine('m-work')
        const names = async () => (await h.service.status()).machines.filter((row) => row.machineId !== 'm-old').map((row) => row.name).sort()
        expect(await names()).toEqual(['Home', 'Work'])

        // Renamed on the hub's machine page: the catalog's page follows.
        h.machines.set('m-work', machine('m-work', { name: 'Office MacBook' }))
        expect((await h.service.status()).machines.find((row) => row.machineId === 'm-work')?.name).toBe('Office MacBook')

        // Registered anew under another id: the old one is gone, and is not "a runner that needs an upgrade".
        h.machines.delete('m-work')
        const gone = (await h.service.status()).machines.find((row) => row.machineId === 'm-work')!
        expect(gone).toMatchObject({ name: 'Office MacBook', gone: true, online: false, claude: { status: 'managed' } })
        expect((await h.service.status()).machines.find((row) => row.machineId === 'm-home')?.gone).toBeUndefined()

        // Forgotten: out of the catalog, and what it alone used is not shown any more.
        const workGateway = await sourceAt(h, 'https://work.example.com')
        expect((await h.service.status()).catalog?.models.find((row) => row.model === 'work-1')?.shownInPicker).toBe(true)
        const after = await h.service.forgetMachine('m-work')
        expect(after.machines.some((row) => row.machineId === 'm-work')).toBe(false)
        expect(stored(h).machines['m-work']).toBeUndefined()
        expect(after.catalog?.sources.find((source) => source.id === workGateway.id)).toBeDefined()
        expect(after.catalog?.models.find((row) => row.model === 'work-1')?.shownInPicker).toBe(false)
    })

    it('says of each machine whether the runner\'s relay socket is connected', async () => {
        const h = await setup()
        ;(h.deps.relay as unknown as { isConnected: (machineId: string) => boolean }).isConnected = (machineId) => machineId === 'm-home'
        const rows = await h.service.status()
        expect(rows.machines.map((row) => [row.machineId, row.relayConnected]).sort()).toEqual([['m-home', true], ['m-old', false], ['m-work', false]])
        // No relay, no answer: not connected.
        const bare = new ModelCatalogService({ ...h.deps, relay: null })
        await bare.ensureLoaded()
        expect((await bare.status()).machines.every((row) => row.relayConnected === false)).toBe(true)
    })

    it('sets a stored catalog it cannot read aside, says so, and writes nothing over it until the owner acknowledges', async () => {
        const h = await setup()
        const raw = { revision: 41, updatedAt: 1, sources: [{ id: 'src_aaaaaaaa', name: 'Mine', baseUrl: 'https://user:pw@127.0.0.1:1', discoveredAt: null }], models: [], machines: {} }
        writeFileSync(getSettingsFile(h.dir), JSON.stringify({ modelCatalog: raw }))
        __resetSettingsReadCacheForTests()
        const errors: string[] = []
        const spy = spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(' ')) })
        h.service = new ModelCatalogService(h.deps)
        try {
            await h.service.ensureLoaded()
        } finally {
            spy.mockRestore()
        }
        expect(h.service.present).toBe(false)
        expect(await h.service.status()).toMatchObject({ unreadable: true, catalog: null })
        expect(errors.join('\n')).toContain('sources.0.baseUrl')
        expect(errors.join('\n')).not.toContain('user:pw')
        // Set aside whole, under another key; nothing written where the catalog was.
        const aside = JSON.parse(readFileSync(getSettingsFile(h.dir), 'utf8')) as { modelCatalog?: unknown; modelCatalogUnreadable?: Array<{ catalog: unknown }> }
        expect(aside.modelCatalog).toBeUndefined()
        expect(aside.modelCatalogUnreadable?.map((entry) => entry.catalog)).toEqual([raw])
        // Nothing goes in its place: not a read, not a change.
        expect(await refusal(h.service.collectMachine('m-home', { byOwner: true }))).toMatchObject({ code: 'catalog-unreadable' })
        expect(await refusal(h.service.updateSource('src_aaaaaaaa', { name: 'x' }))).toMatchObject({ code: 'catalog-unreadable' })
        expect(JSON.parse(readFileSync(getSettingsFile(h.dir), 'utf8')).modelCatalog).toBeUndefined()

        // The owner acknowledged it on the page: the catalog starts over; the copy stays.
        const acknowledged = await h.service.acknowledgeUnreadable()
        expect(acknowledged.unreadable).toBe(false)
        await h.service.collectMachine('m-home')
        expect((await h.service.status()).catalog?.sources).toHaveLength(1)
        const kept = JSON.parse(readFileSync(getSettingsFile(h.dir), 'utf8')) as { modelCatalogUnreadable?: unknown[] }
        expect(kept.modelCatalogUnreadable).toHaveLength(1)
    })

    it('a loopback gateway moved to a public address is no longer bound to the machine that reported it: every holder can try it', async () => {
        const h = await setup()
        h.reports['m-home'] = claudeOn('http://127.0.0.1:4000', ['local-1'])
        await h.service.collectMachine('m-home')
        const local = await sourceAt(h, 'http://127.0.0.1:4000')
        expect(local.machineId).toBe('m-home')
        // The owner moves it to where the gateway now lives.
        await h.service.updateSource(local.id, { baseUrl: 'https://moved.example.com' })
        // Another machine is read and found to use that address too.
        h.reports['m-work'] = claudeOn('https://moved.example.com', ['pub-1'])
        await h.service.collectMachine('m-work')
        expect((await h.service.status()).catalog?.sources.filter((source) => source.baseUrl.includes('moved.example.com'))).toHaveLength(1)
        const moved = (await h.service.status()).catalog!.sources.find((source) => source.id === local.id)!
        expect(moved.machineId).toBeUndefined()
        // Work holds a key for it now, so work tries it from itself.
        h.probes.length = 0
        expect(await h.service.probeMachine('m-work', true)).toEqual({ ok: true })
        expect(h.probes.flatMap((call) => call.request.sources.map((source) => source.id))).toContain(local.id)
        // Moved to another address of its own machine instead, it stays that machine's.
        await h.service.updateSource(local.id, { baseUrl: 'http://127.0.0.1:5000' })
        expect((await h.service.status()).catalog?.sources.find((source) => source.id === local.id)).toMatchObject({ machineId: 'm-home', baseUrl: 'http://127.0.0.1:5000' })
    })

    describe('a catalog set aside as unreadable, across a hub restart', () => {
        const UNREADABLE = { revision: 41, updatedAt: 1, sources: [{ id: 'src_aaaaaaaa', name: 'Mine', baseUrl: 'https://user:pw@127.0.0.1:1', discoveredAt: null }], models: [], machines: {} }

        /** The hub finds a catalog it cannot read, sets it aside, and is restarted. */
        async function setAsideThenRestart(): Promise<Harness> {
            const h = await setup()
            writeSettings(h, { modelCatalog: UNREADABLE })
            const spy = spyOn(console, 'error').mockImplementation(() => undefined)
            try {
                h.service = new ModelCatalogService(h.deps)
                await h.service.ensureLoaded()
                expect((await h.service.status()).unreadable).toBe(true)
                h.service = await restart(h)
                return h
            } finally {
                spy.mockRestore()
            }
        }

        it('the status still says so, so the page can offer to acknowledge it', async () => {
            const h = await setAsideThenRestart()
            const status = await h.service.status()
            expect(status.catalog).toBeNull()
            expect(status.disabled).toBe(false)
            expect(status.unreadable).toBe(true)
        })

        it('the page\'s read is refused as that: the runner is not asked, and no read failure is recorded', async () => {
            const h = await setAsideThenRestart()
            const refused = await refusal(h.service.collectMachine('m-home', { byOwner: true }))
            expect(h.reads).toBe(0)
            expect(refused.code).toBe('catalog-unreadable')
            expect(JSON.stringify(refused)).not.toContain('lastReadError')
            expect((await h.service.status()).machines.find((row) => row.machineId === 'm-home')?.lastReadError).toBeNull()
        })

        it('a runner that registers is not read, for a catalog that cannot be written', async () => {
            const h = await setAsideThenRestart()
            h.service.handleRpcRegister({ machineId: 'm-home', namespace: 'default', method: 'collect-model-setup' } as never)
            await delay(60)
            expect(h.reads).toBe(0)
            expect(storedSettings(h).modelCatalog).toBeUndefined()
        })

        it('acknowledged before the restart, it is over: the status says so no more, and a machine can be read', async () => {
            const h = await setAsideThenRestart()
            await h.service.acknowledgeUnreadable()
            h.service = await restart(h)
            expect((await h.service.status()).unreadable).toBe(false)
            await h.service.collectMachine('m-home')
            expect(stored(h).sources).toHaveLength(1)
        })

        it('when the set-aside copy cannot be written at start, the catalog that could not be read is never written over: the catalog is broken until the hub is restarted', async () => {
            if (process.getuid?.() === 0) return // root writes into a read-only directory anyway
            const h = await setup()
            writeSettings(h, { modelCatalog: UNREADABLE })
            // The hub starts while its settings cannot be written (a full or read-only disk, say).
            chmodSync(h.dir, 0o500)
            // The lock is asked for twice only, so the failed write does not take the lock's full five seconds of retries.
            setSettingsLockMaxAttemptsForTests(2)
            const errors: string[] = []
            const spy = spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(' ')) })
            h.service = new ModelCatalogService(h.deps)
            try {
                await h.service.ensureLoaded()
            } finally {
                chmodSync(h.dir, 0o700)
                setSettingsLockMaxAttemptsForTests(undefined)
                spy.mockRestore()
            }
            // The hub could not set it aside: it does not pretend there is no catalog — it says the catalog is broken, and why.
            expect(storedSettings(h).modelCatalog).toEqual(UNREADABLE)
            expect(await h.service.status()).toMatchObject({ broken: 'unreadable-not-set-aside', catalog: null, unreadable: false })
            expect(errors.join('\n')).toMatch(/could not be set aside/)
            // The disk is writable again and a runner registers: nothing is written over the old catalog, and nothing is asked of the runner.
            await h.service.collectMachine('m-home')
            expect(h.reads).toBe(0)
            expect(storedSettings(h).modelCatalog).toEqual(UNREADABLE)
            await expect(h.service.updateSource('src_aaaaaaaa', { name: 'x' })).rejects.toMatchObject({ code: 'catalog-broken' })
            // The hub restarts with the disk writable: now the catalog is set aside, and the page is told so.
            h.service = await restart(h)
            expect(await h.service.status()).toMatchObject({ broken: null, unreadable: true })
            expect(storedSettings(h).modelCatalogUnreadable as unknown[]).toHaveLength(1)
            expect(storedSettings(h).modelCatalog).toBeUndefined()
        })
    })

    describe('a session that names a gateway id this version merged away on read', () => {
        const MERGED = {
            revision: 3, updatedAt: 1,
            sources: [
                { id: 'src_aaaaaaaa', name: 'Home GW', baseUrl: 'https://gw.example.com', claude: { authEnvName: 'ANTHROPIC_AUTH_TOKEN', context1m: false }, discoveredAt: null },
                { id: 'src_bbbbbbbb', name: 'Work GW', baseUrl: 'https://GW.example.com/', claude: { authEnvName: 'ANTHROPIC_AUTH_TOKEN', context1m: false }, discoveredAt: null },
            ],
            models: [
                { id: 'm_00000001', sourceId: 'src_aaaaaaaa', model: 'home-1', agents: ['claude'], shownInPicker: true, origin: 'machine' },
                { id: 'm_00000002', sourceId: 'src_bbbbbbbb', model: 'work-1', agents: ['claude'], shownInPicker: true, origin: 'machine' },
            ],
            machines: {
                'm-home': { name: 'Home', collectedAt: 1, readWith: 3, claude: { status: 'managed', seats: { ANTHROPIC_MODEL: 'home-1' }, ownSourceId: 'src_aaaaaaaa' } },
                'm-work': { name: 'Work', collectedAt: 1, readWith: 3, claude: { status: 'managed', seats: { ANTHROPIC_MODEL: 'work-1' }, ownSourceId: 'src_bbbbbbbb' } },
            },
        }

        it('still has its gateway: the merged-away id is kept as a former id of the gateway it became part of', async () => {
            const h = await setup()
            writeSettings(h, { modelCatalog: MERGED })
            h.service = await restart(h)
            const status = await h.service.status()
            expect(status.catalog?.sources).toHaveLength(1)
            expect(status.catalog?.sources[0]).toMatchObject({ id: 'src_aaaaaaaa', formerIds: ['src_bbbbbbbb'] })
            // A session on work, started before the upgrade, names the gateway id that was merged away.
            const resumed = await h.service.planFor({ machineId: 'm-work', agent: 'claude', model: claudeCatalogValue('src_bbbbbbbb', 'work-1'), sessionId: 'sess-work', purpose: 'spawn' })
            // The key is on this machine: the session starts on its own gateway as it did before the merge.
            expect(resumed?.unavailable).toBeUndefined()
            expect(resumed?.ownGateway).toBe(true)
            expect(resumed?.sourceId).toBe('src_aaaaaaaa')
            expect(resumed?.launch?.claude).toMatchObject({ sourceId: 'src_aaaaaaaa', keyHere: true })
            expect(h.tokens).toEqual([])
            // Picked by its former id just now: the same gateway (which home holds a key for, both machines having been merged into one).
            const picked = await h.service.planFor({ machineId: 'm-home', agent: 'claude', model: claudeCatalogValue('src_bbbbbbbb', 'work-1'), sessionId: 'sess-home', purpose: 'switch' })
            expect(picked).toMatchObject({ sourceId: 'src_aaaaaaaa', ownGateway: true })
            expect(picked?.unavailable).toBeUndefined()
            expect(picked?.launch?.claude).toMatchObject({ sourceId: 'src_aaaaaaaa', keyHere: true })
            // The picker marks the session's model — named by the former id — as its current one.
            const rows = (await h.service.listClaudeModels('m-work', { model: claudeCatalogValue('src_bbbbbbbb', 'work-1'), modelSourceId: 'src_bbbbbbbb' }))!.availableModels!
            expect(rows.some((row) => row.isCurrent && row.value === claudeCatalogValue('src_aaaaaaaa', 'work-1'))).toBe(true)
        })

        it('can be changed under its former id: renamed to the name it already has, and moved to another address', async () => {
            const h = await setup()
            writeSettings(h, { modelCatalog: MERGED })
            h.service = await restart(h)
            const former = 'src_bbbbbbbb'
            // Renamed to the name it already has, under the id it was merged away under: no collision, nothing to do — and not a refusal.
            const renamed = await h.service.updateSource(former, { name: 'Home GW' })
            expect(renamed.catalog?.sources).toHaveLength(1)
            // Moved to another address under its former id: moved, not an empty success.
            const moved = await h.service.updateSource(former, { baseUrl: 'https://moved.example.com/v1' })
            expect(moved.catalog?.sources[0]).toMatchObject({ id: 'src_aaaaaaaa', baseUrl: 'https://moved.example.com/v1', formerIds: [former] })
            expect(stored(h).sources[0]?.baseUrl).toBe('https://moved.example.com/v1')
        })

        it('a session on the second of two machines that shared one loopback gateway goes on naming the first machine\'s: reached through that machine', async () => {
            const h = await setup()
            writeSettings(h, {
                modelCatalog: {
                    revision: 3, updatedAt: 1,
                    sources: [{ id: 'src_cccccccc', name: 'Local', baseUrl: 'http://127.0.0.1:4000', claude: { authEnvName: 'ANTHROPIC_AUTH_TOKEN', context1m: false }, discoveredAt: null }],
                    models: [{ id: 'm_00000003', sourceId: 'src_cccccccc', model: 'local-1', agents: ['claude'], shownInPicker: true, origin: 'machine' }],
                    machines: {
                        'm-home': { name: 'Home', collectedAt: 1, readWith: 3, claude: { status: 'managed', seats: { ANTHROPIC_MODEL: 'local-1' }, ownSourceId: 'src_cccccccc' } },
                        'm-work': { name: 'Work', collectedAt: 1, readWith: 3, claude: { status: 'managed', seats: { ANTHROPIC_MODEL: 'local-1' }, ownSourceId: 'src_cccccccc' } },
                    },
                },
            })
            h.service = await restart(h)
            expect((await h.service.status()).catalog?.sources).toHaveLength(2)
            // A session on work, started before the upgrade, names the one gateway there was — the first machine's now.
            // The hub does not move it to work's gateway at the same address on its own: that is another service, and a
            // session is never moved off the gateway it names (the owner's pick of another machine's loopback gateway is
            // honoured the same way; see modelCatalogLoopbackPick.test.ts). It is reached through the first machine.
            const resumed = await h.service.planFor({ machineId: 'm-work', agent: 'claude', model: claudeCatalogValue('src_cccccccc', 'local-1'), sessionId: 'sess-work', purpose: 'spawn' })
            expect(resumed).toMatchObject({ sourceId: 'src_cccccccc', ownGateway: false, launch: { claude: { sourceId: 'src_cccccccc', keyHere: false }, relay: { sources: ['src_cccccccc'] } } })
            expect(h.tokens).toHaveLength(1)
            // The first machine away: the model cannot be had from here just now; the hub says so, and what the session is started on instead is the engine's to decide.
            h.machines.get('m-home')!.active = false
            const away = await h.service.planFor({ machineId: 'm-work', agent: 'claude', model: claudeCatalogValue('src_cccccccc', 'local-1'), sessionId: 'sess-work', purpose: 'spawn' })
            expect(away?.unavailable).toMatchObject({ model: 'local-1', reasonCode: 'machine-offline' })
            // The owner can put it on work's own gateway with one pick.
            const own = (await h.service.status()).catalog!.sources.find((source) => source.machineId === 'm-work')!.id
            expect((await h.service.planFor({ machineId: 'm-work', agent: 'claude', model: claudeCatalogValue(own, 'local-1'), sessionId: 'sess-work', purpose: 'switch' }))?.launch?.claude).toMatchObject({ sourceId: own, keyHere: true })
        })
    })

    describe('a hub whose start could not take the stored keys out, and whose settings file cannot be read', () => {
        it('still answers the status, with the reason', async () => {
            const h = await setup()
            writeFileSync(getSettingsFile(h.dir), '{ "modelCatalog": { "revision": 1, ')
            __resetSettingsReadCacheForTests()
            const spy = spyOn(console, 'error').mockImplementation(() => undefined)
            try {
                h.service = new ModelCatalogService(h.deps)
                h.service.markBroken('migration-failed')
                await h.service.ensureLoaded()
                // Whether the owner switched the catalog off cannot be said; the rest can.
                expect(await h.service.status()).toMatchObject({ broken: 'migration-failed', catalog: null, disabled: null, unreadable: false })
            } finally {
                spy.mockRestore()
            }
        })
    })

    describe('trying the gateways from a machine before its runner has a handler for that', () => {
        /** What the hub's RPC layer throws when nobody has registered `<machine>:probe-model-sources` — the machine's runner registers it when it connects, and right after a hub restart not every runner is back yet. */
        const notRegistered = (machineId: string): Error => Object.assign(new Error(`RPC handler not registered: ${machineId}:probe-model-sources`), { name: 'RpcTargetMissingError', code: 'handler-not-registered' })
        const rowOf = async (h: Harness, machineId: string) => (await h.service.status()).machines.find((row) => row.machineId === machineId)!
        /** Waits until the condition holds (and fails the test if it never does). */
        const until = async (condition: () => boolean | Promise<boolean>): Promise<void> => {
            const started = Date.now()
            while (!(await condition())) {
                if (Date.now() - started > 3000) throw new Error('timed out waiting')
                await delay(5)
            }
        }

        it('is not a result: nothing is recorded of the gateways, and they are tried again at once once the handler is registered', async () => {
            const h = await setup()
            let registered = false
            h.beforeProbe = async (machineId) => { if (!registered) throw notRegistered(machineId) }
            const warnings: string[] = []
            const lines: string[] = []
            const spy = spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { warnings.push(args.map(String).join(' ')) })
            const spyLog = spyOn(console, 'log').mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(' ')) })
            try {
                await h.service.collectMachine('m-home')
            } finally {
                spy.mockRestore()
                spyLog.mockRestore()
            }
            // No answer was had, so none is recorded: not a failure of the runner's, and the gateways' reachability is simply not known.
            expect(h.probes).toEqual([])
            expect((await rowOf(h, 'm-home')).reachability).toEqual({})
            expect((await rowOf(h, 'm-home')).lastReadError).toBeNull()
            // Not a warning: a runner not back yet is to be expected after a start. Said in a plain line.
            expect(warnings).toEqual([])
            const said = lines.filter((line) => line.includes('[MODEL CATALOG]'))
            expect(said).toHaveLength(1)
            expect(said[0]).toMatch(/cannot be tried yet.*probe-model-sources/)
            // The owner's own "try again" from the page says the same, with its own code.
            expect(await h.service.probeMachine('m-home', true)).toEqual({ ok: false, code: 'handlers-not-registered' })
            // The picker meanwhile answers what it can: a gateway is usable while the machine holding its key is connected, reachability or not.
            const rowsBefore = (await h.service.listClaudeModels('m-home'))!.availableModels!
            expect(rowsBefore.length).toBeGreaterThan(1)
            expect(rowsBefore.slice(1).every((row) => (row.available ?? true) === true)).toBe(true)

            // A handler of another name being registered changes nothing.
            h.service.handleRpcRegister({ machineId: 'm-home', method: 'list-claude-models', namespace: 'default' })
            await delay(40)
            expect(h.probes).toEqual([])

            // The machine's session process registers the handler: tried again at once, and now there is an answer.
            registered = true
            h.service.handleRpcRegister({ machineId: 'm-home', method: 'probe-model-sources', namespace: 'default' })
            const home = (await h.service.status())!.catalog!.sources[0]!.id
            await until(async () => Object.keys((await rowOf(h, 'm-home')).reachability).length > 0)
            expect(h.probes).toHaveLength(1)
            expect((await rowOf(h, 'm-home')).reachability[home]).toMatchObject({ claude: { state: 'reachable' } })
            // The picker says the same as before (the answer only adds what the settings page shows).
            const rowsAfter = (await h.service.listClaudeModels('m-home'))!.availableModels!
            expect(rowsAfter.map((row) => [row.value, row.available ?? true])).toEqual(rowsBefore.map((row) => [row.value, row.available ?? true]))
            // Only once: the handler registering again does not try the gateways again right away.
            h.service.handleRpcRegister({ machineId: 'm-home', method: 'probe-model-sources', namespace: 'default' })
            await delay(60)
            expect(h.probes).toHaveLength(1)
        })

        it('said once: a heartbeat meanwhile that fails the same way adds no line', async () => {
            const h = await setup()
            h.beforeProbe = async (machineId) => { throw notRegistered(machineId) }
            const warnings: string[] = []
            const lines: string[] = []
            const spy = spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { warnings.push(args.map(String).join(' ')) })
            const spyLog = spyOn(console, 'log').mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(' ')) })
            try {
                await h.service.collectMachine('m-home')
                for (let beat = 0; beat < 3; beat += 1) {
                    h.service.handleMachineAlive('m-home', true)
                    await delay(20)
                }
            } finally {
                spy.mockRestore()
                spyLog.mockRestore()
            }
            expect(lines.filter((line) => line.includes('cannot be tried yet'))).toHaveLength(1)
            expect(warnings).toEqual([])
        })

        it('a probe that fails for any other reason is a failure as before, and is not tried again on a registration', async () => {
            const h = await setup()
            h.beforeProbe = async () => { throw Object.assign(new Error('RPC request timed out'), { name: 'RpcTimeoutError' }) }
            const warnings: string[] = []
            const spy = spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { warnings.push(args.map(String).join(' ')) })
            try {
                await h.service.collectMachine('m-home')
            } finally {
                spy.mockRestore()
            }
            expect(warnings.filter((line) => line.includes('could not try the gateways'))).toHaveLength(1)
            expect(await h.service.probeMachine('m-home', true)).toEqual({ ok: false, code: 'probe-failed' })
            const probesBefore = h.probes.length
            h.service.handleRpcRegister({ machineId: 'm-home', method: 'probe-model-sources', namespace: 'default' })
            await delay(40)
            expect(h.probes).toHaveLength(probesBefore)
        })
    })
})
})
