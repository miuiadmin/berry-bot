import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MACHINE_CAPABILITIES } from '@berry/protocol'
import {
    MODEL_CATALOG_READ_VERSION,
    MODEL_RELAY_AUDIT_DAYS,
    claudeCatalogValue,
    dshModelValue,
    type CollectModelSetupRequest,
    type CollectModelSetupResponse,
    type CollectModelSetupV2Response,
    type ModelCallAuditRow,
    type ModelCatalog,
    type ProbeModelSourcesRequest,
    type ProbeModelSourcesResponse,
} from '@berry/protocol/modelCatalog'
import { __resetSettingsReadCacheForTests, getSettingsFile } from '../config/settings'
import { mergeCollectedSetup, readModelCatalog, updateModelCatalog } from '../config/modelCatalog'
import type { ModelRelayService } from '../relay/modelRelay'
import type { Machine } from './machineCache'
import { ModelCatalogService, type ModelCatalogServiceDeps } from './modelCatalogService'

const HOME = 'https://home.example.com'
const WORK = 'https://work.example.com'
/** Made-up keys. They appear only in what a runner of the previous build answers, and must get no further than "there is one". */
const CLAUDE_KEY = 'claude-key-0001'
const DSH_KEY = 'dsh-key-0001'
const WORK_KEY = 'work-key-0001'

/** A runner of this build says whether it read a key, never what it is. */
function machine(id: string, options: { capable?: boolean; active?: boolean; namespace?: string; name?: string } = {}): Machine {
    const capabilities = options.capable === false
        ? [MACHINE_CAPABILITIES.ModelCatalog]
        : [MACHINE_CAPABILITIES.ModelCatalog, MACHINE_CAPABILITIES.ModelRelay]
    return {
        id,
        namespace: options.namespace ?? 'default',
        active: options.active ?? true,
        metadata: { host: `${id}.local`, displayName: options.name ?? id, capabilities },
    } as unknown as Machine
}

const homeReport: CollectModelSetupV2Response = {
    claude: { status: 'managed', baseUrl: HOME, authEnvName: 'ANTHROPIC_AUTH_TOKEN', hasKey: true, seats: { ANTHROPIC_MODEL: 'glm-5.4[1m]', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'glm-5.3-flash[1m]' } },
    dsh: { status: 'managed', baseUrl: HOME, hasKey: true, defaultModelId: 'glm-5.3', models: [{ id: 'glm-5.3' }, { id: 'deepseek-v4-pro' }] },
}
const workReport: CollectModelSetupV2Response = {
    claude: { status: 'managed', baseUrl: WORK, authEnvName: 'ANTHROPIC_API_KEY', hasKey: true, seats: { ANTHROPIC_MODEL: 'qwen4-max' } },
    dsh: { status: 'unconfigured', baseUrl: null, hasKey: false, defaultModelId: null, models: [] },
}
/** What a runner of the previous build answers: the same picture with the key values in it. */
const homeReportOfAnOlderRunner: CollectModelSetupResponse = {
    claude: { status: 'managed', baseUrl: HOME, authEnvName: 'ANTHROPIC_AUTH_TOKEN', apiKey: CLAUDE_KEY, seats: { ANTHROPIC_MODEL: 'glm-5.4[1m]', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'glm-5.3-flash[1m]' } },
    dsh: { status: 'managed', baseUrl: HOME, apiKey: DSH_KEY, defaultModelId: 'glm-5.3', models: [{ id: 'glm-5.3' }, { id: 'deepseek-v4-pro' }] },
}

/** The relay as the service uses it: told the catalog, asked for tokens, asked to withdraw them, asked for the record of calls. */
function fakeRelay() {
    const relay = {
        catalogs: [] as Array<ModelCatalog | null>,
        tokens: [] as Array<{ sessionId: string; machine: string; gateways: Array<{ sourceId: string; agent: 'claude' | 'dsh' }> }>,
        revoked: [] as string[],
        rows: [] as ModelCallAuditRow[],
        setCatalog(catalog: ModelCatalog | null): void { relay.catalogs.push(catalog) },
        tokenFor(input: { sessionId: string; machine: string; gateways: Array<{ sourceId: string; agent: 'claude' | 'dsh' }> }): string {
            relay.tokens.push(input)
            return `token-${relay.tokens.length}-of-${input.sessionId}`
        },
        revokeAll(): number { relay.revoked.push('all'); return 2 },
        revokeSession(sessionId: string): boolean { relay.revoked.push(sessionId); return true },
        recentCalls(_limit = 200, machine?: string): ModelCallAuditRow[] {
            return machine ? relay.rows.filter((row) => row.caller === machine || row.provider === machine) : relay.rows
        },
        /** What the entry counted and did not keep one by one; a test sets it. */
        counters: { refusedWithoutToken: { total: 0, lastHour: 0, byReason: {} }, rateLimited: { total: 0, lastHour: 0, byScope: { session: 0, address: 0 } } },
        refusedWithoutToken() { return relay.counters.refusedWithoutToken },
        rateLimited() { return relay.counters.rateLimited },
    }
    return relay
}
const asRelay = (relay: ReturnType<typeof fakeRelay>): ModelRelayService => relay as unknown as ModelRelayService

interface Harness {
    dir: string
    service: ModelCatalogService
    machines: Map<string, Machine>
    collectCalls: string[]
    collectRequests: CollectModelSetupRequest[]
    probeCalls: Array<{ machineId: string; request: ProbeModelSourcesRequest }>
    reports: Record<string, CollectModelSetupResponse | CollectModelSetupV2Response | Error>
    relay: ReturnType<typeof fakeRelay>
    changed: number[]
    clock: { now: number }
    /** What the service was built with, to build it again on the same files. */
    deps: ModelCatalogServiceDeps
}

const dirs: string[] = []

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * A service on a temporary settings file. `seed` may put a catalog there first,
 * as a hub that ran an earlier version would have. Machines answer as real
 * ones would: a gateway is reachable from the machine that holds its key.
 */
async function setup(
    overrides: Partial<Pick<ModelCatalogServiceDeps, 'collect' | 'probe' | 'onCatalogChanged' | 'relay'>> = {},
    options: { seed?: (dir: string) => Promise<void> } = {},
): Promise<Harness> {
    const dir = mkdtempSync(join(tmpdir(), 'berry-model-catalog-service-'))
    dirs.push(dir)
    __resetSettingsReadCacheForTests()
    if (options.seed) await options.seed(dir)
    const harness: Harness = {
        dir,
        service: null as unknown as ModelCatalogService,
        deps: null as unknown as ModelCatalogServiceDeps,
        machines: new Map([['m-home', machine('m-home', { name: '家里' })], ['m-work', machine('m-work', { name: '公司' })], ['m-old', machine('m-old', { capable: false })]]),
        collectCalls: [],
        collectRequests: [],
        probeCalls: [],
        reports: {},
        relay: fakeRelay(),
        changed: [],
        clock: { now: 1_000 },
    }
    const deps: ModelCatalogServiceDeps = {
        dataDir: () => harness.dir,
        collect: async (machineId, request) => {
            harness.collectCalls.push(machineId)
            harness.collectRequests.push(request)
            const report = harness.reports[machineId] ?? (machineId === 'm-work' ? workReport : homeReport)
            if (report instanceof Error) throw report
            return structuredClone(report)
        },
        probe: async (machineId, request) => {
            harness.probeCalls.push({ machineId, request })
            // The hub asks only about gateways the machine holds a key for: they answer.
            const results = request.sources.map((source) => ({
                id: source.id,
                claude: { state: 'reachable' as const, reasonCode: 'ok', httpStatus: 200, listedModelIds: [`${source.id}-listed-claude`] },
                dsh: { state: 'reachable' as const, reasonCode: 'ok', listedModelIds: [`${source.id}-listed-dsh`] },
            }))
            return { results } satisfies ProbeModelSourcesResponse
        },
        listMachines: () => [...harness.machines.values()],
        getMachine: (machineId) => harness.machines.get(machineId),
        getSession: () => undefined,
        onCatalogChanged: () => { harness.changed.push(1) },
        now: () => harness.clock.now,
        ...overrides,
    }
    if (!('relay' in overrides)) deps.relay = asRelay(harness.relay)
    harness.deps = deps
    harness.service = new ModelCatalogService(deps)
    return harness
}

async function until(condition: () => boolean | Promise<boolean>, label: string): Promise<void> {
    const started = Date.now()
    while (!(await condition())) {
        if (Date.now() - started > 3000) throw new Error(`timed out waiting for ${label}`)
        await delay(5)
    }
}

const sourceIdOf = async (h: Harness, baseUrl: string): Promise<string> => (await h.service.status()).catalog!.sources.find((source) => source.baseUrl === baseUrl)!.id

describe('model catalog service', () => {
    beforeEach(() => { __resetSettingsReadCacheForTests() })
    afterEach(() => {
        __resetSettingsReadCacheForTests()
        while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
    })

    it('reads a runner the first time it offers to be read, and only then: asked for the keyless shape, filed as the holder of its gateway\'s key', async () => {
        const h = await setup()
        h.service.handleRpcRegister({ machineId: 'm-home', method: 'collect-model-setup', namespace: 'default' })
        h.service.handleRpcRegister({ machineId: 'm-home', method: 'collect-model-setup', namespace: 'default' })
        h.service.handleRpcRegister({ machineId: 'm-home', method: 'spawn-happy-session', namespace: 'default' })
        h.service.handleRpcRegister({ machineId: 'm-work', method: 'collect-model-setup', namespace: 'team-x' })
        h.service.handleRpcRegister({ machineId: 'm-old', method: 'collect-model-setup', namespace: 'default' })
        await until(() => h.probeCalls.length >= 1 && h.collectCalls.length === 1, 'the first read')
        await delay(20)

        expect(h.collectCalls).toEqual(['m-home'])
        expect(h.collectRequests).toEqual([{ shape: 2 }])
        const status = await h.service.status()
        const home = status.catalog!.sources[0]!.id
        // The gateway as it is stored: no key in it, so no hint of one either.
        expect(status.catalog!.sources).toEqual([expect.objectContaining({ name: '家里的网关', baseUrl: HOME, claude: expect.objectContaining({ authEnvName: 'ANTHROPIC_AUTH_TOKEN', context1m: true }), dsh: {} })])
        expect(Object.keys(status.catalog!.sources[0]!).sort()).toEqual(['baseUrl', 'claude', 'discoveredAt', 'dsh', 'id', 'name'])
        expect(JSON.stringify(status)).not.toContain(CLAUDE_KEY)
        expect(status.disabled).toBe(false)
        expect(status.machines.map((m) => [m.machineId, m.name, m.capable, m.online, m.claude.status, m.dsh.status, m.holds])).toEqual([
            ['m-home', '家里', true, true, 'managed', 'managed', { claude: home, dsh: [home] }],
            ['m-work', '公司', true, true, 'not-collected', 'not-collected', { claude: null, dsh: [] }],
            ['m-old', 'm-old', false, true, 'old-runner', 'old-runner', { claude: null, dsh: [] }],
        ])
        // The gateway was tried from the machine right after reading it: the one it holds a key for, with no key in the request.
        expect(h.probeCalls).toHaveLength(1)
        expect(h.probeCalls[0]?.request).toEqual({ sources: [{ id: home, baseUrl: HOME, probeModel: 'glm-5.4[1m]' }] })
        expect(h.changed.length).toBeGreaterThan(0)
        // The relay was told of the catalog.
        expect(h.relay.catalogs.at(-1)?.sources.map((source) => source.id)).toEqual([home])
    })

    it('reads a machine again after a week, and whenever asked', async () => {
        const h = await setup()
        await h.service.collectMachine('m-home')
        expect(h.collectCalls).toEqual(['m-home'])
        await h.service.ensureCollected('m-home')
        expect(h.collectCalls).toEqual(['m-home'])
        h.clock.now += 8 * 24 * 3600 * 1000
        await h.service.ensureCollected('m-home')
        expect(h.collectCalls).toEqual(['m-home', 'm-home'])
        await h.service.collectMachine('m-home')
        expect(h.collectCalls).toEqual(['m-home', 'm-home', 'm-home'])
        // A runner that cannot be read is not asked.
        await h.service.collectMachine('m-old')
        expect(h.collectCalls).toHaveLength(3)
        expect((await h.service.status()).machines.find((row) => row.machineId === 'm-old')?.capable).toBe(false)
        expect(h.collectRequests).toEqual([{ shape: 2 }, { shape: 2 }, { shape: 2 }])
    })

    it('keeps what the gateways listed, and does not call it a change when nothing changed', async () => {
        const h = await setup()
        await h.service.collectMachine('m-home')
        const changes = h.changed.length
        const status = await h.service.status()
        const home = status.catalog?.sources[0]!.id
        expect(status.catalog?.models.map((model) => [model.model, model.shownInPicker, model.origin, model.agents])).toEqual([
            // What the machine runs on today is shown from the start, for the agent that runs on it.
            ['glm-5.4', true, 'machine', ['claude']],
            ['glm-5.3-flash', true, 'machine', ['claude']],
            ['glm-5.3', true, 'machine', ['dsh']],
            ['deepseek-v4-pro', false, 'machine', ['dsh']],
            // What the gateway listed stays hidden until ticked.
            [`${home}-listed-claude`, false, 'discovered', ['claude']],
            [`${home}-listed-dsh`, false, 'discovered', ['dsh']],
        ])
        // Probing again with the same answers changes nothing: no new revision, no notification.
        await h.service.probeMachine('m-home', true)
        expect(h.changed.length).toBe(changes)
        expect((await h.service.status())?.catalog?.revision).toBe(status.catalog?.revision)
    })

    it('asks a machine only about the gateways it holds a key for, and asks nothing of a machine that holds none', async () => {
        const h = await setup()
        // Home holds a Claude key only; the company machine a dsh key only; a third machine nothing.
        h.reports['m-home'] = { ...homeReport, dsh: { status: 'unconfigured', baseUrl: null, hasKey: false, defaultModelId: null, models: [] } }
        h.reports['m-work'] = { ...workReport, claude: { status: 'unconfigured', hasKey: false, seats: {} }, dsh: { status: 'managed', baseUrl: WORK, hasKey: true, defaultModelId: 'qwen4-max', models: [{ id: 'qwen4-max' }] } }
        h.reports['m-bare'] = { claude: { status: 'unconfigured', hasKey: false, seats: {} }, dsh: { status: 'unconfigured', baseUrl: null, hasKey: false, defaultModelId: null, models: [] } }
        h.machines.set('m-bare', machine('m-bare'))
        await h.service.collectMachine('m-home')
        await h.service.collectMachine('m-work')
        await h.service.collectMachine('m-bare')

        const home = await sourceIdOf(h, HOME)
        const work = await sourceIdOf(h, WORK)
        const asked = (machineId: string) => h.probeCalls.filter((call) => call.machineId === machineId).map((call) => call.request)
        // Home is asked about its gateway only, the company machine about its own: after its own read, and again after each later read of any machine; the requests carry no key.
        expect(asked('m-home')).toHaveLength(3)
        expect(asked('m-home').every((request) => JSON.stringify(request) === JSON.stringify({ sources: [{ id: home, baseUrl: HOME, probeModel: 'glm-5.4[1m]' }] }))).toBe(true)
        expect(asked('m-work')).toHaveLength(2)
        expect(asked('m-work').every((request) => JSON.stringify(request) === JSON.stringify({ sources: [{ id: work, baseUrl: WORK, probeModel: 'qwen4-max' }] }))).toBe(true)
        expect(asked('m-bare')).toEqual([])
        // Nor on a heartbeat.
        h.service.handleMachineAlive('m-bare', true)
        await delay(30)
        expect(asked('m-bare')).toEqual([])
        // The page says who holds what.
        const status = await h.service.status()
        expect(status.machines.find((row) => row.machineId === 'm-home')?.holds).toEqual({ claude: home, dsh: [] })
        expect(status.machines.find((row) => row.machineId === 'm-work')?.holds).toEqual({ claude: null, dsh: [work] })
        expect(status.machines.find((row) => row.machineId === 'm-bare')?.holds).toEqual({ claude: null, dsh: [] })
        expect(status.catalog?.sources.map((source) => [source.baseUrl, Boolean(source.claude), Boolean(source.dsh)])).toEqual([[HOME, true, false], [WORK, false, true]])
    })

    it('answers the pickers of the machines it has read, and only theirs', async () => {
        const h = await setup()
        await h.service.collectMachine('m-home')
        const claude = await h.service.listClaudeModels('m-home')
        expect(claude?.catalogRevision).toBeDefined()
        expect(claude?.availableModels?.map((row) => row.value)).toEqual(['default', claudeCatalogValue(claude!.availableModels![1]!.sourceId!, 'glm-5.4[1m]'), claudeCatalogValue(claude!.availableModels![1]!.sourceId!, 'glm-5.3-flash[1m]')])
        // dsh's own list has one model shown (its default); deepseek-v4-pro is kept hidden.
        expect((await h.service.listDshModels('m-home'))?.availableModels?.map((row) => row.modelId)).toEqual([
            dshModelValue('deepseek-official', 'glm-5.3'),
        ])
        // Not read yet, and a runner without the capability.
        expect(await h.service.listClaudeModels('m-work')).toBeNull()
        expect(await h.service.listDshModels('m-work')).toBeNull()
        expect(await h.service.listClaudeModels('m-old')).toBeNull()
        // Once read, a machine with nothing of its own is answered too.
        await h.service.collectMachine('m-work')
        expect((await h.service.listClaudeModels('m-work'))?.availableModels?.length).toBeGreaterThan(1)
    })

    it('tells a session what to start with: its own gateway with the key said to be here, another machine\'s gateway with a token for exactly that gateway, and refuses a gateway whose key holder is offline', async () => {
        const h = await setup()
        await h.service.collectMachine('m-home')
        await h.service.collectMachine('m-work')
        const home = await sourceIdOf(h, HOME)
        const work = await sourceIdOf(h, WORK)

        // The machine's own gateway: the key is on the machine; no token is asked for.
        const plan = await h.service.planFor({ machineId: 'm-home', agent: 'claude', model: claudeCatalogValue(home, 'glm-5.4[1m]'), sessionId: 's-1' })
        expect(plan?.model).toBe('glm-5.4[1m]')
        expect(plan?.launch).toEqual({
            catalogRevision: expect.any(Number),
            claude: { sourceId: home, baseUrl: HOME, env: expect.objectContaining({ ANTHROPIC_MODEL: 'glm-5.4[1m]' }), keyHere: true },
        })
        expect(JSON.stringify(plan)).not.toContain(CLAUDE_KEY)
        expect(h.relay.tokens).toEqual([])

        // No other gateway holds a dsh key: there is nothing to mount, so dsh is started as the machine has it.
        const dshPlan = await h.service.planFor({ machineId: 'm-home', agent: 'dsh', model: null, sessionId: 's-1' })
        expect(dshPlan?.launch).toBeUndefined()
        expect(dshPlan?.sourceId).toBe(home)

        // Another machine's gateway: the relay gives the session a token for exactly that gateway.
        const relayed = await h.service.planFor({ machineId: 'm-home', agent: 'claude', model: claudeCatalogValue(work, 'qwen4-max'), sessionId: 's-1' })
        expect(relayed?.launch).toEqual({
            catalogRevision: expect.any(Number),
            claude: { sourceId: work, baseUrl: WORK, env: expect.objectContaining({ ANTHROPIC_MODEL: 'qwen4-max', ANTHROPIC_AUTH_TOKEN: '' }), keyHere: false },
            relay: { token: 'token-1-of-s-1', sources: [work] },
        })
        expect(h.relay.tokens).toEqual([{ sessionId: 's-1', machine: 'm-home', gateways: [{ sourceId: work, agent: 'claude' }] }])

        // With no session to give a token to, only what is on the machine itself can be used.
        expect((await h.service.planFor({ machineId: 'm-home', agent: 'claude', model: claudeCatalogValue(work, 'qwen4-max') }))?.unavailable).toEqual({ model: 'qwen4-max', reasonCode: 'machine-offline' })
        expect((await h.service.planFor({ machineId: 'm-home', agent: 'claude', model: claudeCatalogValue(home, 'glm-5.4[1m]') }))?.launch?.claude).toMatchObject({ sourceId: home, keyHere: true })
        expect(h.relay.tokens).toHaveLength(1)

        // The company machine went offline: a pick of its gateway is refused, not silently replaced.
        h.machines.set('m-work', machine('m-work', { active: false, name: '公司' }))
        const refused = await h.service.planFor({ machineId: 'm-home', agent: 'claude', model: claudeCatalogValue(work, 'qwen4-max'), sessionId: 's-1' })
        expect(refused?.unavailable).toEqual({ model: 'qwen4-max', reasonCode: 'machine-offline' })
        expect(refused?.launch).toBeUndefined()
        expect(h.relay.tokens).toHaveLength(1)
        const greyed = await h.service.listClaudeModels('m-home')
        expect(greyed?.availableModels?.filter((row) => row.sourceId === work).map((row) => [row.available, row.unavailableReason])).toEqual([[false, 'machine-offline']])

        // Other agents and machines the catalog does not answer for get nothing.
        expect(await h.service.planFor({ machineId: 'm-home', agent: 'codex', model: null, sessionId: 's-1' })).toBeNull()
        expect(await h.service.planFor({ machineId: 'm-old', agent: 'claude', model: null, sessionId: 's-1' })).toBeNull()
    })

    it('never shows, stores or logs a key', async () => {
        const warnings: string[] = []
        const spy = spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { warnings.push(args.map(String).join(' ')) })
        try {
            const h = await setup({
                // A runner that cannot be read says why; the service passes the reason on and nothing else.
                collect: async () => { throw new Error(`runner did not answer (${CLAUDE_KEY.length} characters were not sent)`) },
                probe: async () => { throw new Error(`probe failed (${DSH_KEY.length} characters)`) },
            })
            await h.service.collectMachine('m-home')
            expect(warnings.join('\n')).toContain('could not read the gateways and models of machine m-home')
        } finally {
            spy.mockRestore()
        }

        const h = await setup()
        await h.service.collectMachine('m-home')
        await h.service.collectMachine('m-work')
        const home = await sourceIdOf(h, HOME)
        const work = await sourceIdOf(h, WORK)
        const shown = JSON.stringify(await h.service.status())
            + JSON.stringify(await h.service.listClaudeModels('m-home'))
            + JSON.stringify(await h.service.listDshModels('m-home'))
            + JSON.stringify(await h.service.planFor({ machineId: 'm-home', agent: 'claude', model: claudeCatalogValue(home, 'glm-5.4[1m]'), sessionId: 's' }))
            + JSON.stringify(await h.service.planFor({ machineId: 'm-home', agent: 'claude', model: claudeCatalogValue(work, 'qwen4-max'), sessionId: 's' }))
            + JSON.stringify(h.probeCalls.map((call) => call.request))
            + readFileSync(getSettingsFile(h.dir), 'utf8')
        for (const key of [CLAUDE_KEY, DSH_KEY, WORK_KEY]) expect(shown).not.toContain(key)
        expect(warnings.join('\n')).not.toContain(CLAUDE_KEY)
    })

    it('keeps of an older runner\'s answer, which still carries key values, only whether there is a key: nothing is stored, shown or logged', async () => {
        const said: string[] = []
        const spies = [spyOn(console, 'log'), spyOn(console, 'info'), spyOn(console, 'warn'), spyOn(console, 'error')].map((spy) => spy.mockImplementation((...args: unknown[]) => { said.push(args.map(String).join(' ')) }))
        let h: Harness
        try {
            h = await setup({ collect: async (machineId) => { h.collectCalls.push(machineId); return structuredClone(homeReportOfAnOlderRunner) } })
            await h.service.collectMachine('m-home')
        } finally {
            for (const spy of spies) spy.mockRestore()
        }
        expect(h.collectCalls).toEqual(['m-home'])
        const status = await h.service.status()
        const home = status.catalog!.sources[0]!.id
        // Filed as a holder of the key it said it had, for both agents.
        expect(status.machines.find((row) => row.machineId === 'm-home')?.holds).toEqual({ claude: home, dsh: [home] })
        expect(status.catalog!.models.map((model) => model.model)).toEqual(expect.arrayContaining(['glm-5.4', 'glm-5.3']))
        const everything = JSON.stringify(status) + JSON.stringify(h.probeCalls.map((call) => call.request)) + readFileSync(getSettingsFile(h.dir), 'utf8') + said.join('\n')
        expect(everything).not.toContain(CLAUDE_KEY)
        expect(everything).not.toContain(DSH_KEY)
        expect(JSON.stringify(h.probeCalls.map((call) => call.request))).toEqual(JSON.stringify([{ sources: [{ id: home, baseUrl: HOME, probeModel: 'glm-5.4[1m]' }] }]))
    })

    it('lets the owner tick, add, rename and set a gateway\'s fast model and [1m] rule, and a later read leaves what the owner set alone', async () => {
        const h = await setup()
        await h.service.collectMachine('m-home')
        const before = await h.service.status()
        const home = before.catalog!.sources[0]!.id
        const hidden = before.catalog!.models.find((model) => model.model === 'deepseek-v4-pro')!

        const shown = await h.service.setShown({ ids: [hidden.id], shown: true })
        expect(shown.catalog?.models.find((model) => model.id === hidden.id)?.shownInPicker).toBe(true)
        expect(shown.catalog?.revision).toBe(before.catalog!.revision + 1)

        const added = await h.service.addModel({ sourceId: home, model: 'glm-4.6', name: 'GLM 4.6' })
        expect(added.catalog?.models.find((model) => model.model === 'glm-4.6')).toMatchObject({ shownInPicker: true, origin: 'manual', agents: ['claude', 'dsh'], name: 'GLM 4.6' })

        const renamed = await h.service.updateModel(hidden.id, { name: 'DeepSeek Pro' })
        expect(renamed.catalog?.models.find((model) => model.id === hidden.id)?.name).toBe('DeepSeek Pro')

        const edited = await h.service.updateSource(home, { name: 'My gateway', fastModel: 'glm-4.6', context1m: false })
        expect(edited.catalog?.sources[0]).toMatchObject({ id: home, name: 'My gateway', claude: { authEnvName: 'ANTHROPIC_AUTH_TOKEN', fastModel: 'glm-4.6', context1m: false } })
        expect(edited.catalog?.revision).toBe(renamed.catalog!.revision + 1)
        // Reading the machine again keeps what the owner set: the name, the fast model, the rule.
        await h.service.collectMachine('m-home')
        const again = await h.service.status()
        expect(again.catalog?.sources[0]).toMatchObject({ name: 'My gateway', claude: { authEnvName: 'ANTHROPIC_AUTH_TOKEN', fastModel: 'glm-4.6', context1m: false } })
        // The fast model can be cleared again; the rest stays.
        const cleared = await h.service.updateSource(home, { fastModel: null })
        expect(cleared.catalog?.sources[0]).toMatchObject({ name: 'My gateway', claude: { authEnvName: 'ANTHROPIC_AUTH_TOKEN', context1m: false } })
        expect(cleared.catalog?.sources[0]?.claude?.fastModel).toBeUndefined()
        await expect(h.service.updateSource('src_zzzzzzzz', { name: 'x' })).rejects.toThrow('Gateway not found')
        await expect(h.service.addModel({ sourceId: 'src_zzzzzzzz', model: 'x' })).rejects.toThrow()
    })

    it('keeps a tick as the owner set it when the machine is read again: one they took away stays away, one they set stays set', async () => {
        const h = await setup()
        await h.service.collectMachine('m-home')
        const before = await h.service.status()
        const tickOf = (status: Awaited<ReturnType<ModelCatalogService['status']>>, model: string) =>
            status.catalog?.models.find((row) => row.model === model)
        // In use on the machine, so the read ticked them.
        expect(tickOf(before, 'glm-5.4')?.shownInPicker).toBe(true)
        expect(tickOf(before, 'glm-5.3')?.shownInPicker).toBe(true)
        expect(tickOf(before, 'glm-5.4')?.tickChosen).not.toBe(true)
        const inUse = tickOf(before, 'glm-5.4')!
        const listedOnly = tickOf(before, 'deepseek-v4-pro')!

        // The owner takes the tick off a model the machine uses, and puts it on one it only lists.
        const unticked = await h.service.setShown({ ids: [inUse.id], shown: false })
        expect(tickOf(unticked, 'glm-5.4')).toMatchObject({ shownInPicker: false, tickChosen: true })
        const ticked = await h.service.setShown({ ids: [listedOnly.id], shown: true })
        expect(tickOf(ticked, 'deepseek-v4-pro')).toMatchObject({ shownInPicker: true, tickChosen: true })

        // The machine is read again, as it is whenever a session starts on it: both stay as the owner set them.
        await h.service.collectMachine('m-home')
        const after = await h.service.status()
        expect(tickOf(after, 'glm-5.4')?.shownInPicker).toBe(false)
        expect(tickOf(after, 'deepseek-v4-pro')?.shownInPicker).toBe(true)
        // A model the owner has not decided about gets its tick from the read that finds it in use.
        expect(tickOf(after, 'glm-5.3')?.shownInPicker).toBe(true)
        expect(tickOf(after, 'glm-5.3')?.tickChosen).not.toBe(true)
        // And it is kept: the hub restarts, the machine is read once more.
        const reloaded = new ModelCatalogService(h.deps)
        await reloaded.collectMachine('m-home')
        expect(tickOf(await reloaded.status(), 'glm-5.4')?.shownInPicker).toBe(false)
        expect(tickOf(await reloaded.status(), 'deepseek-v4-pro')?.shownInPicker).toBe(true)
    })

    it('switches off cleanly: the catalog is gone, the relay forgets the gateways and withdraws every token, and nothing is answered any more', async () => {
        const h = await setup()
        await h.service.collectMachine('m-home')
        await h.service.collectMachine('m-work')
        expect(h.service.present).toBe(true)
        const work = await sourceIdOf(h, WORK)
        await h.service.planFor({ machineId: 'm-home', agent: 'claude', model: claudeCatalogValue(work, 'qwen4-max'), sessionId: 's-1' })
        expect(h.relay.tokens).toHaveLength(1)
        const off = await h.service.disable()
        expect(off.catalog).toBeNull()
        expect(off.disabled).toBe(true)
        expect(h.service.present).toBe(false)
        expect(h.relay.catalogs.at(-1)).toBeNull()
        expect(h.relay.revoked).toEqual(['all'])
        expect(await h.service.listClaudeModels('m-home')).toBeNull()
        expect(await h.service.planFor({ machineId: 'm-home', agent: 'claude', model: null, sessionId: 's-2' })).toBeNull()
        expect(h.relay.tokens).toHaveLength(1)
    })

    it('stays off: a runner that registers again, a new one, a heartbeat and a restart of the hub do not bring the catalog back', async () => {
        const h = await setup()
        await h.service.collectMachine('m-home')
        await h.service.disable()
        h.collectCalls.length = 0

        // Runners registering (the same one after a restart, and a new one), and heartbeats.
        h.service.handleRpcRegister({ machineId: 'm-home', method: 'collect-model-setup', namespace: 'default' })
        h.service.handleRpcRegister({ machineId: 'm-work', method: 'collect-model-setup', namespace: 'default' })
        h.service.handleMachineAlive('m-home', true)
        h.service.handleMachineAlive('m-work', true)
        await delay(30)

        expect(h.collectCalls).toEqual([])
        expect(h.service.present).toBe(false)
        expect(await h.service.status()).toMatchObject({ catalog: null, disabled: true })
        expect((await h.service.status()).machines.find((m) => m.machineId === 'm-home')?.claude.status).toBe('not-collected')

        // The hub itself restarts: read from the same settings file, still off.
        __resetSettingsReadCacheForTests()
        const restarted = new ModelCatalogService({
            dataDir: () => h.dir,
            getMachine: (machineId: string) => h.machines.get(machineId),
            listMachines: () => [...h.machines.values()],
            getSession: () => undefined,
            onCatalogChanged: () => {},
            now: () => h.clock.now,
            collect: async (machineId: string, request: CollectModelSetupRequest) => {
                h.collectCalls.push(machineId)
                h.collectRequests.push(request)
                return structuredClone(machineId === 'm-work' ? workReport : homeReport)
            },
            probe: async () => ({ results: [] }),
            relay: asRelay(h.relay),
        } satisfies ModelCatalogServiceDeps)
        h.service = restarted
        restarted.handleRpcRegister({ machineId: 'm-home', method: 'collect-model-setup', namespace: 'default' })
        await delay(30)
        expect(restarted.present).toBe(false)
        expect(h.collectCalls).toEqual([])
        expect(await restarted.status()).toMatchObject({ catalog: null, disabled: true })

        // Only the owner reading a machine from the page switches it back on.
        await restarted.collectMachine('m-home', { byOwner: true })
        // The other machine that is up is read again as well, so the list is whole at once; a runner that cannot be read is not asked.
        // The other machine is asked, and its read lands in the catalog: the second is what the assertions below are about, so it is
        // what is waited for. (A fixed wait after the ask raced the write of the settings file on a loaded machine.)
        await until(() => h.collectCalls.includes('m-work'), 'the other machine to be read again too')
        await until(async () => (await restarted.status()).catalog?.sources.some((source) => source.baseUrl === WORK) ?? false, 'the other machine\'s gateway to be in the catalog')
        const back = await restarted.status()
        expect(back.disabled).toBe(false)
        expect(back.catalog?.sources.map((source) => source.baseUrl).sort()).toEqual([HOME, WORK].sort())
        expect(back.machines.find((m) => m.machineId === 'm-work')?.claude.status).toBe('managed')
        expect(h.collectCalls).not.toContain('m-old')
        expect(restarted.present).toBe(true)
        // And the relay is told of the catalog that is back.
        expect(h.relay.catalogs.at(-1)?.sources).toHaveLength(2)
    })

    it('hands the relay the catalog as it is loaded, changed and switched off; a relay given later is handed the catalog right away', async () => {
        const late = await setup({ relay: null })
        await late.service.collectMachine('m-home')
        expect(late.relay.catalogs).toEqual([])
        // Without a relay there is nobody to give a token: another machine's gateway cannot be used, the machine's own still can.
        const home = await sourceIdOf(late, HOME)
        expect((await late.service.planFor({ machineId: 'm-home', agent: 'claude', model: claudeCatalogValue(home, 'glm-5.4[1m]'), sessionId: 's' }))?.launch?.claude).toMatchObject({ keyHere: true })
        late.service.setRelay(asRelay(late.relay))
        await until(() => late.relay.catalogs.length === 1, 'the relay told of the catalog')
        expect(late.relay.catalogs[0]?.sources.map((source) => source.baseUrl)).toEqual([HOME])

        const h = await setup()
        await until(() => h.relay.catalogs.length === 1, 'the relay told at the start')
        expect(h.relay.catalogs).toEqual([null])
        await h.service.collectMachine('m-home')
        expect(h.relay.catalogs.at(-1)?.sources.map((source) => source.baseUrl)).toEqual([HOME])
        await h.service.updateSource((await sourceIdOf(h, HOME)), { name: 'Renamed' })
        expect(h.relay.catalogs.at(-1)?.sources[0]?.name).toBe('Renamed')
        await h.service.disable()
        expect(h.relay.catalogs.at(-1)).toBeNull()
    })

    it('shows the hub\'s record of the calls that went through its entry, of one machine when asked — and what the entry only counted', async () => {
        const bare = await setup({ relay: null })
        expect(await bare.service.calls()).toEqual({ retainedDays: MODEL_RELAY_AUDIT_DAYS, calls: [] })

        const h = await setup()
        const row = (at: number, caller: string | null, provider: string | null, end: ModelCallAuditRow['end']): ModelCallAuditRow => ({ at, sessionId: 's', caller, provider, gateway: 'src_aaaaaaaa', model: 'glm-5.4', end, reason: null, bytesIn: 1, bytesOut: 2, ms: 3 })
        h.relay.rows = [row(4, 'm-home', 'm-work', 'ok'), row(3, 'm-work', 'm-home', 'cancelled'), row(2, null, null, 'refused'), row(1, 'm-home', 'm-work', 'error')]
        // What the entry refused for want of a token, and what it rate-limited, is not in the rows: the page gets the counts with them.
        h.relay.counters.refusedWithoutToken = { total: 300, lastHour: 12, byReason: { 'no-token': 200, 'token-unknown': 100 } }
        h.relay.counters.rateLimited = { total: 4, lastHour: 1, byScope: { session: 3, address: 1 } }
        const counted = { refusedWithoutToken: h.relay.counters.refusedWithoutToken, rateLimited: h.relay.counters.rateLimited }
        expect(await h.service.calls()).toEqual({ retainedDays: MODEL_RELAY_AUDIT_DAYS, calls: h.relay.rows, ...counted })
        // Of one machine: those it asked for and those it answered; the counts are the entry's, not a machine's.
        expect(await h.service.calls('m-home')).toEqual({ retainedDays: MODEL_RELAY_AUDIT_DAYS, calls: h.relay.rows.filter((call) => call.at !== 2), ...counted })
        expect((await h.service.calls('m-work')).calls.map((call) => call.at)).toEqual([4, 3, 1])
        expect((await h.service.calls('m-other')).calls).toEqual([])
        expect((await h.service.calls('m-other')).refusedWithoutToken).toEqual(counted.refusedWithoutToken)
        // A relay that counts nothing (one of a build before it did) is answered as before, without the two fields.
        const older = await setup()
        delete (older.relay as Partial<ReturnType<typeof fakeRelay>>).refusedWithoutToken
        delete (older.relay as Partial<ReturnType<typeof fakeRelay>>).rateLimited
        expect(await older.service.calls()).toEqual({ retainedDays: MODEL_RELAY_AUDIT_DAYS, calls: [] })
    })

    it('reads an online machine again every ten minutes or so, whatever its runner said of its files: the list follows what the machine has', async () => {
        const h = await setup()
        await h.service.collectMachine('m-home')
        await h.service.collectMachine('m-work')
        expect(h.collectCalls).toHaveLength(2)
        // A heartbeat soon after: nothing read again.
        h.clock.now += 5 * 60_000
        h.service.handleMachineAlive('m-home', true)
        await delay(30)
        expect(h.collectCalls).toHaveLength(2)
        // Ten minutes after its last read: read again, and the gateway it changed to is what is listed.
        h.reports['m-home'] = { ...homeReport, claude: { status: 'managed', baseUrl: 'https://new-home.example.com', authEnvName: 'ANTHROPIC_AUTH_TOKEN', hasKey: true, seats: { ANTHROPIC_MODEL: 'glm-5.4[1m]' } } }
        h.clock.now += 6 * 60_000
        h.service.handleMachineAlive('m-home', true)
        await until(() => h.collectCalls.length === 3, 'the read after ten minutes')
        await until(async () => (await h.service.status()).catalog?.sources.some((source) => source.baseUrl === 'https://new-home.example.com') === true, 'the new gateway listed')
        // Read from the page: every machine that is online, at once.
        await h.service.collectAll()
        expect(h.collectCalls.slice(3).sort()).toEqual(['m-home', 'm-work'])
    })

    it('lists each machine with the groups it has, as it lists them itself', async () => {
        const h = await setup()
        await h.service.collectMachine('m-home')
        await h.service.collectMachine('m-work')
        const status = await h.service.status()
        // The home machine: one gateway for both agents — Claude Code's, and the one behind dsh's default route.
        expect(status.machines.find((row) => row.machineId === 'm-home')?.groups?.map((group) => [group.sourceId, group.name, group.agents, group.dsh])).toEqual([
            [await sourceIdOf(h, HOME), '家里的网关', ['claude', 'dsh'], { fixed: true }],
        ])
        // The company machine: Claude Code's gateway, and no group for dsh (it has none).
        expect(status.machines.find((row) => row.machineId === 'm-work')?.groups?.map((group) => [group.sourceId, group.agents, group.dsh])).toEqual([
            [await sourceIdOf(h, WORK), ['claude'], undefined],
        ])
        // A machine the catalog has no record of: none said.
        expect(status.machines.find((row) => row.machineId === 'm-old')?.groups).toBeUndefined()
    })

    it('a machine that is away while the same machine is online under another id is a ghost of it: not listed, and its record goes', async () => {
        const h = await setup()
        const identity = { host: 'macbook.local', homeDir: '/Users/someone' }
        const withIdentity = (id: string, active: boolean): Machine => ({ ...machine(id, { active, name: '家里' }), metadata: { ...machine(id).metadata, ...identity } } as Machine)
        h.machines.set('m-home', withIdentity('m-home', true))
        h.machines.set('m-ghost', withIdentity('m-ghost', true))
        h.reports['m-ghost'] = homeReport
        await h.service.collectMachine('m-home')
        await h.service.collectMachine('m-ghost')
        expect((await h.service.status()).machines.map((row) => row.machineId)).toContain('m-ghost')
        // The machine's runner registered again under another id: the row of before is away, the machine is online.
        h.machines.set('m-ghost', withIdentity('m-ghost', false))
        expect((await h.service.status()).machines.map((row) => row.machineId)).not.toContain('m-ghost')
        await until(async () => (await readModelCatalog(h.dir))?.machines['m-ghost'] === undefined, 'the ghost\'s record gone')
        expect((await h.service.status()).machines.find((row) => row.machineId === 'm-home')?.online).toBe(true)
    })

    it('a machine forgotten while it is away stays forgotten until it is back: not listed, and listed again when it returns', async () => {
        const h = await setup()
        await h.service.collectMachine('m-work')
        h.machines.set('m-work', machine('m-work', { active: false }))
        const status = await h.service.forgetMachine('m-work')
        expect(status.machines.map((row) => row.machineId)).not.toContain('m-work')
        expect((await readModelCatalog(h.dir))?.forgotten).toEqual(['m-work'])
        // Listed by the hub still, and away: not shown, and its record does not come back.
        expect((await h.service.status()).machines.map((row) => row.machineId)).not.toContain('m-work')
        await h.service.collectAll()
        expect((await h.service.status()).machines.map((row) => row.machineId)).not.toContain('m-work')
        // Back: remembered again, and read like a machine new to the hub.
        h.machines.set('m-work', machine('m-work'))
        h.service.handleMachineAlive('m-work', true)
        await until(async () => (await readModelCatalog(h.dir))?.forgotten === undefined, 'remembered again')
        expect((await h.service.status()).machines.map((row) => row.machineId)).toContain('m-work')
    })

    it('reads a machine again, once, when all it has is a record read by an earlier version of the hub', async () => {
        const h = await setup({}, {
            seed: async (dir) => {
                // The hub's file after its first start on this version: the keys are gone, the record was read by the version before.
                await updateModelCatalog(dir, (current) => ({ catalog: mergeCollectedSetup(current, 'm-home', '家里', { claude: { status: 'legacy', hasKey: false, seats: {} }, dsh: { status: 'unconfigured', baseUrl: null, hasKey: false, defaultModelId: null, models: [] } }, 1, { readWith: MODEL_CATALOG_READ_VERSION - 1 }), result: null }), () => 1)
            },
        })
        await until(() => h.relay.catalogs.length === 1, 'the service to load')
        expect((await h.service.status()).machines.find((row) => row.machineId === 'm-home')?.claude.status).toBe('legacy')
        // The runner of this build registers: the machine is read once more, and then not again within the week.
        h.service.handleRpcRegister({ machineId: 'm-home', method: 'collect-model-setup', namespace: 'default' })
        await until(() => h.collectCalls.length === 1, 'the read')
        await until(async () => (await h.service.status()).machines.find((row) => row.machineId === 'm-home')?.claude.status === 'managed', 'the record rewritten')
        await delay(20)
        await h.service.ensureCollected('m-home')
        expect(h.collectCalls).toEqual(['m-home'])
        expect(h.collectRequests).toEqual([{ shape: 2 }])
    })
})
