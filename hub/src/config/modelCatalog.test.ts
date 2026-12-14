import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MODEL_CATALOG_READ_VERSION, ModelCatalogSchema, type CollectModelSetupResponse, type CollectModelSetupV2Response, type CollectModelSetupV3Response, type ModelCatalog } from '@berry/protocol/modelCatalog'
import { __resetSettingsReadCacheForTests, getSettingsFile, writeSettings, type Settings } from './settings'
import {
    MAX_CATALOG_SOURCES,
    claudeModelsInUse,
    disableModelCatalog,
    keyHoldersOf,
    machineReportOf,
    mergeCollectedSetup,
    mergeProbedModels,
    readModelCatalog,
    readModelCatalogDisabled,
    takeStoredKeysOutOfCatalog,
    updateModelCatalog,
    upsertModel,
    upsertSource,
    type MachineReport,
    type OwnRouteReport,
} from './modelCatalog'

const HOME = 'https://gw.example.com'
const WORK = 'https://work-gw.example.com'
const DS = 'https://api.deepseek.com/anthropic'
/** Made-up keys, as a runner of the previous build sends them: they must never get past `machineReportOf`. */
const CLAUDE_KEY = 'claude-key-0001'
const DSH_KEY = 'dsh-key-0001'

type ClaudeReport = NonNullable<MachineReport['claude']>
type DshReport = NonNullable<MachineReport['dsh']>

function claudeReport(overrides: Partial<ClaudeReport> = {}): ClaudeReport {
    return {
        status: 'managed',
        baseUrl: HOME,
        authEnvName: 'ANTHROPIC_AUTH_TOKEN',
        hasKey: true,
        seats: { ANTHROPIC_MODEL: 'glm-5.4[1m]', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'glm-5.3-flash[1m]', ANTHROPIC_DEFAULT_OPUS_MODEL: 'opus' },
        ...overrides,
    }
}

function dshReport(overrides: Partial<DshReport> = {}): DshReport {
    return {
        status: 'managed',
        baseUrl: HOME,
        hasKey: true,
        defaultModelId: 'glm-5.3',
        models: [
            { id: 'glm-5.4', name: 'GLM-5.4' },
            { id: 'glm-5.3', name: 'GLM-5.3' },
            { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash' },
            { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro' },
        ],
        ...overrides,
    }
}

const empty = (): ModelCatalog => ({ revision: 1, updatedAt: 0, sources: [], models: [], machines: {} })

describe('model catalog store', () => {
    it('names the gateway models a machine\'s Claude Code runs on, without the [1m] marker and without aliases', () => {
        expect(claudeModelsInUse({ ANTHROPIC_MODEL: 'glm-5.4[1m]', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'glm-5.3-flash', ANTHROPIC_DEFAULT_OPUS_MODEL: 'opus', CLAUDE_CODE_SUBAGENT_MODEL: 'glm-5.4[1m]' }))
            .toEqual(['glm-5.4', 'glm-5.3-flash'])
    })

    it('reads a machine into an empty catalog: one gateway for both agents, with no key anywhere, the models in use shown, the rest kept', () => {
        const catalog = mergeCollectedSetup(null, 'm-home', '家里', { claude: claudeReport(), dsh: dshReport() }, 1000)
        expect(catalog.revision).toBe(1)
        expect(catalog.updatedAt).toBe(1000)
        expect(catalog.sources).toHaveLength(1)
        const source = catalog.sources[0]!
        expect(source.baseUrl).toBe(HOME)
        expect(source.name).toBe('家里的网关')
        // What the hub keeps of a gateway: how Claude Code reads the key there, its [1m] rule and its fast model; for dsh only how it is spoken to.
        expect(source.claude).toEqual({ authEnvName: 'ANTHROPIC_AUTH_TOKEN', context1m: true, fastModel: 'glm-5.3-flash' })
        expect(source.dsh).toEqual({})
        expect(source.discoveredAt).toBeNull()

        const row = (model: string) => catalog.models.find((entry) => entry.model === model)
        expect(row('glm-5.4')).toMatchObject({ agents: ['claude', 'dsh'], shownInPicker: true, origin: 'machine', sourceId: source.id })
        // dsh's default model: in dsh's list only.
        expect(row('glm-5.3')).toMatchObject({ agents: ['dsh'], shownInPicker: true })
        expect(row('glm-5.3-flash')).toMatchObject({ agents: ['claude', 'dsh'], shownInPicker: true })
        // In dsh's list but not what a session runs on: kept, not shown until ticked.
        expect(row('deepseek-v4-pro')).toMatchObject({ agents: ['dsh'], shownInPicker: false })
        expect(catalog.models).toHaveLength(4)

        // The machine is the holder of the key of this gateway, for both agents: that is what its record says.
        expect(catalog.machines['m-home']).toMatchObject({
            name: '家里',
            collectedAt: 1000,
            readWith: MODEL_CATALOG_READ_VERSION,
            claude: { status: 'managed', ownSourceId: source.id },
            dsh: { status: 'managed', ownSourceId: source.id, defaultModelId: 'glm-5.3', ownModels: dshReport().models },
        })
        // Nothing was said about the machine's own route configuration: nothing is kept.
        expect(catalog.machines['m-home']?.dsh?.ownLlmConfig).toBeUndefined()
        expect(keyHoldersOf(catalog, source.id, 'claude')).toEqual(['m-home'])
        expect(keyHoldersOf(catalog, source.id, 'dsh')).toEqual(['m-home'])
        // A managed machine said nothing of own routes: nothing is kept of any.
        expect(catalog.machines['m-home']?.dsh?.ownRoutes).toBeUndefined()
    })

    it('keeps what the machine told dsh about its own route, to repeat it when models are added there', () => {
        const ownLlmConfig = { baseURL: HOME, maxTokens: 256000 }
        const catalog = mergeCollectedSetup(null, 'm1', 'One', { dsh: dshReport({ ownLlmConfig }) }, 1000)
        expect(catalog.machines.m1?.dsh?.ownLlmConfig).toEqual(ownLlmConfig)
        // Only for a route the catalog can hand out.
        const legacy = mergeCollectedSetup(null, 'm2', 'Two', { dsh: dshReport({ status: 'legacy', hasKey: false, ownLlmConfig }) }, 1000)
        expect(legacy.machines.m2?.dsh?.ownLlmConfig).toBeUndefined()
        expect(legacy.machines.m2?.dsh?.ownModels).toBeUndefined()
    })

    it('files a machine as the holder of a gateway\'s key only when its runner read one', () => {
        // Set up for both agents, addresses and all, but no key could be read: no gateway is made of it, and the machine holds none.
        const catalog = mergeCollectedSetup(null, 'm1', 'One', { claude: claudeReport({ hasKey: false }), dsh: dshReport({ hasKey: false }) }, 1000)
        expect(catalog.sources).toEqual([])
        expect(catalog.models).toEqual([])
        expect(catalog.machines.m1?.claude).toEqual({ status: 'managed', seats: claudeReport().seats })
        expect(catalog.machines.m1?.dsh).toMatchObject({ status: 'managed', defaultModelId: 'glm-5.3' })
        expect(catalog.machines.m1?.dsh?.ownSourceId).toBeUndefined()
        // A dsh key but no Claude one: the gateway exists for dsh, and the machine holds dsh's key only.
        const dshOnly = mergeCollectedSetup(null, 'm1', 'One', { claude: claudeReport({ hasKey: false }), dsh: dshReport() }, 1000)
        const source = dshOnly.sources[0]!
        expect(source.claude).toBeUndefined()
        expect(keyHoldersOf(dshOnly, source.id, 'claude')).toEqual([])
        expect(keyHoldersOf(dshOnly, source.id, 'dsh')).toEqual(['m1'])
    })

    it('matches gateways by address and by the route that reaches it: one address, one gateway per group', () => {
        const catalog = empty()
        // Trailing slashes and spaces are the same gateway.
        const claude = upsertSource(catalog, `${HOME}/ `, 'claude', { machineName: 'One' })
        expect(claude.baseUrl).toBe(HOME)
        // The same address for dsh, with the protocol of the fixed route: the same gateway.
        const dsh = upsertSource(catalog, HOME, 'dsh', { machineName: 'One' })
        expect(dsh.id).toBe(claude.id)
        expect(dsh.dsh).toEqual({})
        // A dsh route on that address is a group of its own: the owner reaches one front with one key per route, and
        // each route is a different upstream to them.
        const responses = upsertSource(catalog, `${HOME}/`, 'dsh', { machineName: 'One', protocol: 'openai-responses', route: { key: 'gateway', displayName: 'GPT' } })
        expect(responses.id).not.toBe(claude.id)
        expect(catalog.sources).toHaveLength(2)
        // The protocol is the route's, and the gateway keeps the name the machine's route shows.
        expect(responses.dsh).toEqual({ protocol: 'openai-responses', routeName: 'GPT' })
        // And it is found again, by address, from another machine: by the gateway it was filed under, and without it.
        // Another machine reaching that address through the same route id is the same group.
        const again = upsertSource(catalog, HOME, 'dsh', { machineName: 'Two', protocol: 'openai-responses', route: { key: 'gateway', displayName: 'GPT' } })
        expect(again.id).toBe(responses.id)
        // A machine's fixed route (no route of its own) speaks to the address itself, not to one of its groups.
        expect(upsertSource(catalog, HOME, 'dsh', { machineName: 'Three', protocol: 'openai-responses' }).id).toBe(claude.id)
        expect(again.dsh).toEqual({ protocol: 'openai-responses', routeName: 'GPT' })
        // What a route said besides its address, key and models travels with the gateway; the default protocol is not written.
        const withExtras = upsertSource(catalog, HOME, 'dsh', { machineName: 'Two', protocol: 'openai-responses', route: { key: 'gateway', displayName: 'GPT', extras: { reasoning: 'high' } } })
        expect(withExtras.id).toBe(responses.id)
        expect(withExtras.name).toBe(responses.name)
        expect(withExtras.dsh).toEqual({ protocol: 'openai-responses', routeName: 'GPT', provider: { reasoning: 'high' } })
        // A later read of a route that lost that setting takes it off the gateway again.
        expect(upsertSource(catalog, HOME, 'dsh', { machineName: 'Two', protocol: 'openai-responses', route: { key: 'gateway', displayName: 'GPT' } }).dsh).toEqual({ protocol: 'openai-responses', routeName: 'GPT' })
        // Another address is another gateway, whatever protocol it speaks; a gateway it was filed under before is kept only while it still is this gateway.
        const elsewhere = upsertSource(catalog, WORK, 'dsh', { machineName: 'Two', protocol: 'openai-responses', knownSourceId: responses.id })
        expect(elsewhere.id).not.toBe(responses.id)
        expect(elsewhere.baseUrl).toBe(WORK)
        // A route of its own is a group of its own, whatever protocol it speaks.
        const otherProtocol = upsertSource(catalog, HOME, 'dsh', { machineName: 'Two', protocol: 'google-generative-ai', route: { key: 'gemini', displayName: 'Gemini' } })
        expect(otherProtocol.id).not.toBe(responses.id)
        // Claude Code's, the route that named the address, that route's other protocol, and the far address.
        expect(catalog.sources).toHaveLength(4)
    })

    it('names a route the machine did not name by its gateway, not by the route id it was keyed with', () => {
        const catalog = empty()
        // A route id is not a name: the gateway host reads better than `gateway` (and two routes sharing one no longer collide).
        const unnamed = upsertSource(catalog, HOME, 'dsh', { machineName: 'One', protocol: 'openai-responses', route: { displayName: 'gateway' } })
        expect(unnamed.name).not.toBe('gateway')
        expect(unnamed.name).toContain('One')
        const copy = upsertSource(catalog, WORK, 'dsh', { machineName: 'Two', protocol: 'openai-responses', route: { displayName: 'gateway-copy-3' } })
        expect(copy.name).not.toContain('copy')
        // A name the owner gave is kept, made unique like any other.
        const named = upsertSource(catalog, 'https://third.example.com/v1', 'dsh', { machineName: 'Three', protocol: 'openai-responses', route: { displayName: 'Model Gateway GPT' } })
        expect(named.name).toBe('Model Gateway GPT')
    })
    it('records on a new dsh gateway the protocol it was filed with, route or no route', () => {
        const catalog = empty()
        const responses = upsertSource(catalog, HOME, 'dsh', { machineName: 'One', protocol: 'openai-responses' })
        expect(responses.dsh).toEqual({ protocol: 'openai-responses' })
        // Found again by address and protocol; the default protocol on the same address is another gateway.
        expect(upsertSource(catalog, HOME, 'dsh', { machineName: 'Two', protocol: 'openai-responses' }).id).toBe(responses.id)
        expect(upsertSource(catalog, HOME, 'dsh', { machineName: 'Two' }).dsh?.protocol).toBeUndefined()
    })

    it('throws when the catalog is full and the gateway is new; a machine whose gateway does not fit is told so in its note', () => {
        const catalog: ModelCatalog = {
            ...empty(),
            sources: Array.from({ length: MAX_CATALOG_SOURCES }, (_, index) => ({ id: `src_${index.toString(16).padStart(8, '0')}`, name: `Gateway ${index}`, baseUrl: `https://g${index}.example.com`, discoveredAt: null })),
        }
        expect(() => upsertSource(catalog, 'https://new.example.com', 'claude', { machineName: 'One' })).toThrow('the catalog holds as many gateways as it can')
        expect(upsertSource(catalog, `https://g${MAX_CATALOG_SOURCES - 1}.example.com/`, 'claude', { machineName: 'One' }).name).toBe(`Gateway ${MAX_CATALOG_SOURCES - 1}`)

        const read = mergeCollectedSetup(catalog, 'm1', 'One', { claude: claudeReport(), dsh: dshReport() }, 1000)
        // The list is what machines hold: none of the stored gateways is anyone's, so a read leaves none of them (and the next gateway fits again).
        expect(read.sources).toHaveLength(0)
        expect(read.machines.m1?.claude).toMatchObject({ status: 'managed', note: 'the catalog holds as many gateways as it can' })
        expect(read.machines.m1?.claude?.ownSourceId).toBeUndefined()
        expect(read.machines.m1?.dsh).toMatchObject({ status: 'managed', note: 'the catalog holds as many gateways as it can' })
        expect(read.machines.m1?.dsh?.ownSourceId).toBeUndefined()
        expect(read.models).toHaveLength(0)
    })

    it('follows a machine to the gateway it uses, and lists who holds a key for each', () => {
        const first = mergeCollectedSetup(null, 'm1', 'One', { claude: claudeReport() }, 1000)
        const sourceId = first.sources[0]!.id
        // Another machine, same gateway: one gateway, two holders.
        const second = mergeCollectedSetup(first, 'm2', 'Two', { claude: claudeReport() }, 2000)
        expect(second.sources).toHaveLength(1)
        expect(keyHoldersOf(second, sourceId, 'claude')).toEqual(['m1', 'm2'])
        // Trailing slashes and spaces are the same gateway.
        const third = mergeCollectedSetup(second, 'm3', 'Three', { dsh: dshReport({ baseUrl: `${HOME}/ ` }) }, 3000)
        expect(third.sources).toHaveLength(1)
        expect(keyHoldersOf(third, sourceId, 'dsh')).toEqual(['m3'])
        // A gateway another machine uses is one nobody else holds a key for.
        const fourth = mergeCollectedSetup(third, 'm4', 'Four', { claude: claudeReport({ baseUrl: WORK }) }, 4000)
        const work = fourth.sources.find((source) => source.baseUrl === WORK)!
        expect(keyHoldersOf(fourth, work.id, 'claude')).toEqual(['m4'])
        expect(keyHoldersOf(fourth, work.id, 'dsh')).toEqual([])
        expect(keyHoldersOf(fourth, sourceId, 'claude')).toEqual(['m1', 'm2'])
        expect(keyHoldersOf(fourth, 'src_zzzzzzzz', 'claude')).toEqual([])
        // Reading a machine again does not make it a holder twice.
        expect(keyHoldersOf(mergeCollectedSetup(fourth, 'm1', 'One', { claude: claudeReport() }, 5000), sourceId, 'claude')).toEqual(['m1', 'm2'])
        // A machine that no longer uses the gateway no longer holds its key.
        const away = mergeCollectedSetup(fourth, 'm1', 'One', { claude: claudeReport({ status: 'legacy', hasKey: false }) }, 6000)
        expect(keyHoldersOf(away, sourceId, 'claude')).toEqual(['m2'])
        expect(sourceId).toBe(fourth.sources[0]!.id)
    })

    it('gives a second gateway its own source and a name people use', () => {
        const first = mergeCollectedSetup(null, 'm-home', '家里', { claude: claudeReport() }, 1000)
        const second = mergeCollectedSetup(first, 'm-work', '公司', {
            claude: claudeReport({ baseUrl: WORK, authEnvName: 'ANTHROPIC_API_KEY', seats: { ANTHROPIC_MODEL: 'qwen4-max' } }),
            dsh: dshReport({ baseUrl: DS, defaultModelId: 'deepseek-v4-flash', models: [] }),
        }, 2000)
        expect(second.sources.map((source) => [source.name, source.baseUrl])).toEqual([
            ['家里的网关', HOME],
            ['公司的网关', WORK],
            ['DeepSeek', DS],
        ])
        expect(second.sources[1]!.claude?.authEnvName).toBe('ANTHROPIC_API_KEY')
        // A gateway with no [1m] anywhere keeps its model names as they are.
        expect(second.sources[1]!.claude?.context1m).toBe(false)
        expect(second.sources[1]!.claude?.fastModel).toBeUndefined()
        expect(second.models.find((model) => model.model === 'qwen4-max')?.claudeModel).toBeUndefined()
        expect(second.models.find((model) => model.model === 'deepseek-v4-flash')).toMatchObject({ agents: ['dsh'], shownInPicker: true })
        expect(second.sources[2]!.claude).toBeUndefined()
    })

    it('records what it could not read as such, without inventing a gateway', () => {
        const catalog = mergeCollectedSetup(null, 'm1', 'One', {
            claude: claudeReport({ status: 'legacy', hasKey: false, note: 'signed in with a Claude account' }),
            dsh: dshReport({ status: 'unconfigured', baseUrl: null, hasKey: false, defaultModelId: null, models: [] }),
        }, 1000)
        expect(catalog.sources).toEqual([])
        expect(catalog.models).toEqual([])
        expect(catalog.machines.m1).toMatchObject({
            claude: { status: 'legacy', note: 'signed in with a Claude account' },
            dsh: { status: 'unconfigured' },
        })
        expect(catalog.machines.m1?.claude?.ownSourceId).toBeUndefined()
        expect(catalog.machines.m1?.dsh?.ownSourceId).toBeUndefined()
    })

    it('folds a gateway\'s model list in without showing anything new, and lets a model gain an agent', () => {
        const base = mergeCollectedSetup(null, 'm1', 'One', { claude: claudeReport() }, 1000)
        const sourceId = base.sources[0]!.id
        const once = mergeProbedModels(base, sourceId, 'claude', ['glm-5.4', 'glm-5.4-air', 'glm-4.6'], 5000)
        expect(once.added).toBe(2)
        expect(once.catalog.models.find((model) => model.model === 'glm-4.6')).toMatchObject({ shownInPicker: false, origin: 'discovered', agents: ['claude'] })
        expect(once.catalog.models.find((model) => model.model === 'glm-5.4')).toMatchObject({ shownInPicker: true, origin: 'machine' })
        expect(once.catalog.sources[0]!.discoveredAt).toBe(5000)
        // The same list seen with dsh's key: the models dsh can reach grow.
        const twice = mergeProbedModels(once.catalog, sourceId, 'dsh', ['glm-5.4', 'glm-5.4-air'], 6000)
        expect(twice.added).toBe(0)
        expect(twice.catalog.models.find((model) => model.model === 'glm-5.4-air')?.agents).toEqual(['claude', 'dsh'])
        expect(twice.catalog.models.find((model) => model.model === 'glm-4.6')?.agents).toEqual(['claude'])
        // The input is not changed in place.
        expect(base.models).toHaveLength(2)
    })
})

describe('a runner\'s answer, whichever shape it comes in', () => {
    const GW = 'https://gw-a.example.com'
    const seats = { ANTHROPIC_MODEL: 'glm-5.4[1m]' }
    const route = (overrides: Partial<OwnRouteReport> = {}): OwnRouteReport => ({
        routeId: 'gateway',
        displayName: 'Gateway A',
        api: 'openai-responses',
        baseUrl: `${GW}/v1`,
        provider: { reasoning: 'high' },
        models: [{ id: 'gpt-x', name: 'GPT X', maxTokens: 128000 }],
        hasKey: true,
        machineLocal: false,
        ...overrides,
    })

    it('is the picture itself when the runner answers without key values', () => {
        const answer: CollectModelSetupV2Response = {
            claude: { status: 'managed', baseUrl: HOME, authEnvName: 'ANTHROPIC_AUTH_TOKEN', hasKey: true, seats, note: 'read from ~/.claude/settings.json', models: [{ value: 'opus' }] },
            dsh: { status: 'routes', baseUrl: null, hasKey: false, defaultModelId: null, models: [{ id: 'deepseek-v4-flash' }], ownLlmConfig: { maxTokens: 1 }, routes: [route(), route({ routeId: 'proxy', displayName: '', api: 'anthropic-messages', baseUrl: 'http://127.0.0.1:18789', provider: undefined, models: [], hasKey: false, machineLocal: true })] },
        }
        const report = machineReportOf(answer)
        expect(report).toEqual({
            claude: { status: 'managed', hasKey: true, seats, note: 'read from ~/.claude/settings.json', baseUrl: HOME, authEnvName: 'ANTHROPIC_AUTH_TOKEN' },
            dsh: { status: 'routes', baseUrl: null, hasKey: false, defaultModelId: null, models: [{ id: 'deepseek-v4-flash' }], ownLlmConfig: { maxTokens: 1 }, routes: answer.dsh!.routes },
        })
        // Nothing said, nothing kept.
        expect(machineReportOf({})).toEqual({})
    })

    it('reads a route told whole (the read of shape 3) as the reduced picture beside its definition, and keeps that definition with the route in the catalog', () => {
        const definition = { displayName: 'Gateway A', api: 'openai-responses', baseURL: `${GW}/v1`, apiKeyEnv: 'GW_A_DSH_KEY', reasoning: 'high', models: [{ id: 'gpt-x', name: 'GPT X', maxTokens: 128000 }] }
        const answer: CollectModelSetupV3Response = {
            claude: { status: 'managed', baseUrl: HOME, authEnvName: 'ANTHROPIC_AUTH_TOKEN', hasKey: true, seats },
            dsh: { status: 'routes', baseUrl: null, hasKey: false, defaultModelId: null, models: [], ownLlmConfig: { maxTokens: 1 }, routes: [{ routeId: 'gateway', displayName: 'Gateway A', config: definition, hasKey: true, machineLocal: false }] },
        }
        const report = machineReportOf(answer)
        expect(report.dsh?.routes).toEqual([route({ config: definition })])
        // Kept with the route in the catalog — what a launch plan writes back beside the catalog's routes. The name of
        // where the key lives is in it; no key is.
        const catalog = mergeCollectedSetup(null, 'm1', 'One', report, 1000)
        const filed = catalog.sources.find((source) => source.dsh)!
        expect(catalog.machines.m1?.dsh?.ownRoutes).toEqual([{ routeId: 'gateway', displayName: 'Gateway A', sourceId: filed.id, models: [{ id: 'gpt-x', name: 'GPT X' }], config: definition }])
        expect([filed.dsh?.protocol, filed.dsh?.provider]).toEqual(['openai-responses', { reasoning: 'high' }])
        expect(ModelCatalogSchema.safeParse(catalog).success).toBe(true)
        expect(JSON.stringify(catalog)).toContain('"apiKeyEnv":"GW_A_DSH_KEY"')
        expect(JSON.stringify(catalog)).not.toMatch(/"apiKey"/)
        // A credential written into the definition: a route the hub cannot repeat — the machine's dsh is left alone, as before.
        const withSecret = machineReportOf({ ...answer, dsh: { ...answer.dsh!, routes: [{ routeId: 'gateway', displayName: 'Gateway A', config: { ...definition, apiKey: 'written-into-the-route' }, hasKey: true, machineLocal: false }] } })
        const held = mergeCollectedSetup(null, 'm1', 'One', withSecret, 1000)
        expect(held.machines.m1?.dsh).toMatchObject({ status: 'legacy' })
        expect(held.machines.m1?.dsh?.ownRoutes).toBeUndefined()
        expect(JSON.stringify(held)).not.toContain('written-into-the-route')
    })

    it('keeps of an older runner\'s answer, which carries key values, only whether there is a key; its routes are reduced to what the current shape sends', () => {
        const answer: CollectModelSetupResponse = {
            claude: { status: 'managed', baseUrl: HOME, authEnvName: 'ANTHROPIC_AUTH_TOKEN', apiKey: CLAUDE_KEY, seats, models: [{ value: 'opus' }] },
            dsh: {
                status: 'routes', baseUrl: null, apiKey: null, defaultModelId: null, models: [],
                piAi: {
                    providers: {
                        gateway: { displayName: 'Gateway A', apiKeyEnv: 'GW_A_DSH_KEY', api: 'openai-responses', baseURL: `${GW}/v1`, reasoning: 'high', models: [{ id: 'gpt-x', name: 'GPT X', maxTokens: 128000 }] },
                        proxy: { api: 'anthropic-messages', baseURL: 'http://127.0.0.1:18789', apiKeyEnv: 'LOCAL_PROXY_API_KEY', apiKey: 'written-into-the-route', models: [] },
                        'not-a-row': 'a string',
                    },
                    keys: {
                        gateway: { apiKey: 'key-a', machineLocal: false },
                        proxy: { apiKey: null, machineLocal: true },
                    },
                },
            },
        }
        const report = machineReportOf(answer)
        expect(report.claude).toEqual({ status: 'managed', hasKey: true, seats, baseUrl: HOME, authEnvName: 'ANTHROPIC_AUTH_TOKEN' })
        expect(report.dsh).toMatchObject({ status: 'routes', baseUrl: null, hasKey: false, defaultModelId: null, models: [] })
        expect(report.dsh?.routes).toEqual([
            // The row as the current shape sends it: no key value, not the name of the variable the key lives in, and no `models` among the extras.
            { routeId: 'gateway', displayName: 'Gateway A', api: 'openai-responses', baseUrl: `${GW}/v1`, provider: { reasoning: 'high' }, models: [{ id: 'gpt-x', name: 'GPT X', maxTokens: 128000 }], hasKey: true, machineLocal: false },
            { routeId: 'proxy', displayName: '', api: 'anthropic-messages', baseUrl: 'http://127.0.0.1:18789', models: [], hasKey: false, machineLocal: true },
        ])
        const text = JSON.stringify(report)
        expect(text).not.toContain(CLAUDE_KEY)
        expect(text).not.toContain('key-a"')
        expect(text).not.toContain('GW_A_DSH_KEY')
        expect(text).not.toContain('LOCAL_PROXY_API_KEY')
        expect(text).not.toContain('written-into-the-route')
        // A key that is the empty string is no key.
        expect(machineReportOf({ claude: { status: 'managed', apiKey: '', seats: {} } }).claude?.hasKey).toBe(false)
        expect(machineReportOf({ dsh: { status: 'managed', baseUrl: HOME, apiKey: DSH_KEY, defaultModelId: null, models: [] } }).dsh?.hasKey).toBe(true)
    })

    /** The catalog with the ids a read mints replaced by their position: two reads of the same machine differ in nothing else. */
    function canonical(catalog: ModelCatalog): unknown {
        const ids = new Map(catalog.sources.map((source, index) => [source.id, `src_${index}`]))
        const id = (value: string | undefined): string | undefined => (value === undefined ? undefined : ids.get(value) ?? value)
        return {
            sources: catalog.sources.map((source, index) => ({ ...source, id: `src_${index}` })),
            models: catalog.models.map((model, index) => ({ ...model, id: `m_${index}`, sourceId: id(model.sourceId) })),
            machines: Object.fromEntries(Object.entries(catalog.machines).map(([machineId, machine]) => [machineId, {
                ...machine,
                claude: machine.claude && { ...machine.claude, ownSourceId: id(machine.claude.ownSourceId) },
                dsh: machine.dsh && { ...machine.dsh, ownSourceId: id(machine.dsh.ownSourceId), ownRoutes: machine.dsh.ownRoutes?.map((own) => ({ ...own, sourceId: id(own.sourceId) })) },
            }])),
        }
    }

    it('is filed the same way whether the runner is of this build or of the previous one', () => {
        const v2: CollectModelSetupV2Response = {
            claude: { status: 'managed', baseUrl: HOME, authEnvName: 'ANTHROPIC_AUTH_TOKEN', hasKey: true, seats },
            dsh: { status: 'routes', baseUrl: null, hasKey: false, defaultModelId: null, models: [], routes: [route()] },
        }
        const old: CollectModelSetupResponse = {
            claude: { status: 'managed', baseUrl: HOME, authEnvName: 'ANTHROPIC_AUTH_TOKEN', apiKey: CLAUDE_KEY, seats },
            dsh: {
                status: 'routes', baseUrl: null, apiKey: null, defaultModelId: null, models: [],
                piAi: { providers: { gateway: { displayName: 'Gateway A', apiKeyEnv: 'GW_A_DSH_KEY', api: 'openai-responses', baseURL: `${GW}/v1`, reasoning: 'high', models: [{ id: 'gpt-x', name: 'GPT X', maxTokens: 128000 }] } }, keys: { gateway: { apiKey: 'key-a', machineLocal: false } } },
            },
        }
        const current = mergeCollectedSetup(null, 'm1', 'One', machineReportOf(v2), 100)
        const earlier = mergeCollectedSetup(null, 'm1', 'One', machineReportOf(old), 100)
        expect(canonical(earlier)).toEqual(canonical(current))
        // The Claude gateway, and the gateway the route was filed under.
        expect(earlier.sources.map((source) => source.baseUrl)).toEqual([HOME, `${GW}/v1`])
        expect(JSON.stringify(earlier)).not.toContain(CLAUDE_KEY)
        expect(JSON.stringify(earlier)).not.toContain('key-a')
        // In particular: the machine holds the Claude key of its gateway, and its route is the machine's own with the gateway it was filed under.
        expect(keyHoldersOf(earlier, earlier.sources[0]!.id, 'claude')).toEqual(['m1'])
        expect(earlier.machines.m1?.dsh?.ownRoutes).toEqual(current.machines.m1?.dsh?.ownRoutes?.map((own) => ({ ...own, sourceId: earlier.sources.find((source) => source.name === 'Gateway A')?.id })))
    })
})

describe('taking the keys out of a catalog an earlier version stored', () => {
    const dirs: string[] = []
    afterEach(() => {
        __resetSettingsReadCacheForTests()
        while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
    })

    const seats = { ANTHROPIC_MODEL: 'glm-5.4[1m]' }

    /** A settings file as the previous version left it: a key per agent on every gateway, a machine's whole route table, and another setting beside. */
    async function settingsOfTheEarlierVersion(dir: string): Promise<Record<string, unknown>> {
        const catalog = {
            revision: 3,
            updatedAt: 5,
            sources: [
                { id: 'src_aaaaaaaa', name: 'Home', baseUrl: HOME, discoveredAt: 1, claude: { apiKey: CLAUDE_KEY, keyEdited: false, authEnvName: 'ANTHROPIC_AUTH_TOKEN', context1m: true, fastModel: 'glm-5.3-flash' }, dsh: { apiKey: DSH_KEY, keyEdited: true } },
                { id: 'src_bbbbbbbb', name: 'Work', baseUrl: WORK, discoveredAt: null, claude: { apiKey: 'work-key-0001', keyEdited: true, authEnvName: 'ANTHROPIC_API_KEY', context1m: false } },
                { id: 'src_cccccccc', name: 'No key, but the flag', baseUrl: DS, discoveredAt: null, claude: { authEnvName: 'ANTHROPIC_AUTH_TOKEN', context1m: false, keyEdited: true } },
            ],
            models: [
                { id: 'm_00000001', sourceId: 'src_aaaaaaaa', model: 'glm-5.4', agents: ['claude', 'dsh'], shownInPicker: true, origin: 'machine', name: 'GLM 5.4' },
                { id: 'm_00000002', sourceId: 'src_bbbbbbbb', model: 'qwen4-max', agents: ['claude'], shownInPicker: false, origin: 'discovered' },
            ],
            machines: {
                'm-home': {
                    name: '家里', collectedAt: 1, readWith: 2,
                    claude: { status: 'managed', ownSourceId: 'src_aaaaaaaa', seats },
                    dsh: { status: 'routes', defaultModelId: null, ownPiAi: { shadow: { api: 'anthropic-messages', baseURL: 'https://gw-b.example.com', apiKey: 'written-into-the-row', models: [] } }, routeSources: { shadow: 'src_bbbbbbbb' } },
                },
            },
        }
        await writeSettings(getSettingsFile(dir), { modelCatalog: catalog, modelCatalogDisabled: false } as unknown as Settings)
        return catalog
    }

    it('rewrites the file once without a key or a route table in it, keeps names, models and ticks, and says how many keys it took; a second call takes nothing and writes nothing', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'berry-model-catalog-keys-'))
        dirs.push(dir)
        const file = getSettingsFile(dir)
        const before = await settingsOfTheEarlierVersion(dir)
        const logs: string[] = []
        const spies = [spyOn(console, 'log'), spyOn(console, 'info'), spyOn(console, 'warn'), spyOn(console, 'error')].map((spy) => spy.mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(' ')) }))
        let taken: number
        try {
            taken = await takeStoredKeysOutOfCatalog(dir)
        } finally {
            for (const spy of spies) spy.mockRestore()
        }
        // Three keys were stored; the flag on the third gateway is not one.
        expect(taken).toBe(3)
        expect(logs.join('\n')).not.toContain('key-0001')

        const text = readFileSync(file, 'utf8')
        const after = JSON.parse(text) as { modelCatalog: Record<string, unknown>; modelCatalogDisabled: boolean }
        expect(after.modelCatalogDisabled).toBe(false)
        expect(after.modelCatalog.revision).toBe(3)
        expect(after.modelCatalog.updatedAt).toBe(5)
        expect(after.modelCatalog.sources).toEqual([
            { id: 'src_aaaaaaaa', name: 'Home', baseUrl: HOME, discoveredAt: 1, claude: { authEnvName: 'ANTHROPIC_AUTH_TOKEN', context1m: true, fastModel: 'glm-5.3-flash' }, dsh: {} },
            { id: 'src_bbbbbbbb', name: 'Work', baseUrl: WORK, discoveredAt: null, claude: { authEnvName: 'ANTHROPIC_API_KEY', context1m: false } },
            { id: 'src_cccccccc', name: 'No key, but the flag', baseUrl: DS, discoveredAt: null, claude: { authEnvName: 'ANTHROPIC_AUTH_TOKEN', context1m: false } },
        ])
        expect(after.modelCatalog.models).toEqual(before.models)
        expect(after.modelCatalog.machines).toEqual({
            // A machine that used a gateway then holds its key now: its record named the gateway, which that version only did for a key it had read.
            'm-home': { name: '家里', collectedAt: 1, readWith: 2, claude: { status: 'managed', ownSourceId: 'src_aaaaaaaa', seats }, dsh: { status: 'routes', defaultModelId: null } },
        })
        for (const gone of ['key-0001', 'keyEdited', 'ownPiAi', 'routeSources', 'written-into-the-row', 'apiKey']) expect(text).not.toContain(gone)
        expect(statSync(file).mode & 0o777).toBe(0o600)

        // The catalog reads back as the contract has it now, and its machine is a key holder.
        const read = await readModelCatalog(dir)
        expect(read).toEqual(after.modelCatalog as unknown as ModelCatalog)
        expect(keyHoldersOf(read!, 'src_aaaaaaaa', 'claude')).toEqual(['m-home'])

        // Nothing left to take: nothing written.
        const mtime = statSync(file).mtimeMs
        expect(await takeStoredKeysOutOfCatalog(dir)).toBe(0)
        expect(statSync(file).mtimeMs).toBe(mtime)
        expect(readFileSync(file, 'utf8')).toBe(text)
    })

    it('writes nothing when there is no catalog, or no settings file at all', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'berry-model-catalog-nokeys-'))
        dirs.push(dir)
        const file = getSettingsFile(dir)
        expect(await takeStoredKeysOutOfCatalog(dir)).toBe(0)
        expect(existsSync(file)).toBe(false)

        await writeSettings(file, { modelCatalogDisabled: true })
        const mtime = statSync(file).mtimeMs
        expect(await takeStoredKeysOutOfCatalog(dir)).toBe(0)
        expect(statSync(file).mtimeMs).toBe(mtime)
        expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ modelCatalogDisabled: true })
    })
})

describe('model catalog store on disk', () => {
    const dirs: string[] = []
    afterEach(() => {
        __resetSettingsReadCacheForTests()
        while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
    })

    it('moves the revision only when the catalog changed, and removing it takes the catalog out of the settings file', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'berry-model-catalog-'))
        dirs.push(dir)
        expect(await readModelCatalog(dir)).toBeNull()

        const first = await updateModelCatalog(dir, (current) => ({ catalog: mergeCollectedSetup(current, 'm1', 'One', { claude: claudeReport(), dsh: dshReport() }, 1000), result: null }), () => 1000)
        expect(first.changed).toBe(true)
        expect(first.catalog?.revision).toBe(1)

        // Reading the same machine again changes nothing.
        const again = await updateModelCatalog(dir, (current) => ({ catalog: mergeCollectedSetup(current, 'm1', 'One', { claude: claudeReport(), dsh: dshReport() }, 9000), result: null }), () => 9000)
        expect(again.changed).toBe(false)
        expect(again.catalog?.revision).toBe(1)

        const ticked = await updateModelCatalog(dir, (current) => {
            expect(current).not.toBeNull()
            return { catalog: { ...current!, models: current!.models.map((model) => ({ ...model, shownInPicker: false })) }, result: 'unticked' }
        }, () => 9000)
        expect(ticked.changed).toBe(true)
        expect(ticked.result).toBe('unticked')
        expect(ticked.catalog?.revision).toBe(2)
        expect(ticked.catalog?.updatedAt).toBe(9000)

        const stored = await readModelCatalog(dir)
        expect(stored?.revision).toBe(2)
        const raw = JSON.parse(readFileSync(getSettingsFile(dir), 'utf8'))
        expect(raw.modelCatalog.revision).toBe(2)
        expect(statSync(getSettingsFile(dir)).mode & 0o777).toBe(0o600)
        // What is on disk is what the contract allows: no key; the machine's record says it holds the gateway's key.
        expect(raw.modelCatalog.sources[0].claude).toEqual({ authEnvName: 'ANTHROPIC_AUTH_TOKEN', context1m: true, fastModel: 'glm-5.3-flash' })
        expect(raw.modelCatalog.machines.m1.claude.ownSourceId).toBe(raw.modelCatalog.sources[0].id)

        // A mutation that returns null leaves everything alone.
        const skipped = await updateModelCatalog(dir, () => null)
        expect(skipped.changed).toBe(false)
        expect(skipped.catalog?.revision).toBe(2)

        const removed = await updateModelCatalog(dir, () => ({ catalog: null, result: null }))
        expect(removed.changed).toBe(true)
        expect(removed.catalog).toBeNull()
        expect(JSON.parse(readFileSync(getSettingsFile(dir), 'utf8')).modelCatalog).toBeUndefined()
        expect(await readModelCatalog(dir)).toBeNull()
    })

    it('stays switched off in the settings file: automatic writes are refused, only the owner\'s read switches it back on', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'berry-model-catalog-off-'))
        dirs.push(dir)
        await updateModelCatalog(dir, (current) => ({ catalog: mergeCollectedSetup(current, 'm1', 'One', { claude: claudeReport(), dsh: dshReport() }, 1000), result: null }), () => 1000)
        expect(await readModelCatalog(dir)).not.toBeNull()
        expect(await readModelCatalogDisabled(dir)).toBe(false)

        // Off: the catalog is gone, and the file remembers why — and that one was used, so the older per-machine
        // configuration never comes back on its own.
        await disableModelCatalog(dir)
        expect(await readModelCatalog(dir)).toBeNull()
        expect(await readModelCatalogDisabled(dir)).toBe(true)
        expect(Object.keys(JSON.parse(readFileSync(getSettingsFile(dir), 'utf8')))).toEqual(['modelCatalogUsed', 'modelCatalogDisabled'])
        expect(statSync(getSettingsFile(dir)).mode & 0o777).toBe(0o600)

        // While off, no automatic write brings a catalog back, and nothing is written.
        const before = readFileSync(getSettingsFile(dir), 'utf8')
        const automatic = await updateModelCatalog(dir, (current) => ({ catalog: mergeCollectedSetup(current, 'm1', 'One', { claude: claudeReport(), dsh: dshReport() }, 2000), result: null }), () => 2000)
        expect(automatic.catalog).toBeNull()
        expect(automatic.changed).toBe(false)
        expect(readFileSync(getSettingsFile(dir), 'utf8')).toBe(before)

        // A fresh read (as after a restart of the hub) still says off.
        __resetSettingsReadCacheForTests()
        expect(await readModelCatalogDisabled(dir)).toBe(true)

        // The owner's read from the page switches it back on: catalog there, flag gone.
        const byOwner = await updateModelCatalog(dir, (current) => ({ catalog: mergeCollectedSetup(current, 'm1', 'One', { claude: claudeReport(), dsh: dshReport() }, 3000), result: null, switchedOnByOwner: true }), () => 3000)
        expect(byOwner.changed).toBe(true)
        expect(byOwner.catalog?.revision).toBe(1)
        expect(await readModelCatalogDisabled(dir)).toBe(false)
        expect(Object.keys(JSON.parse(readFileSync(getSettingsFile(dir), 'utf8')))).toEqual(['modelCatalogUsed', 'modelCatalog'])

        // Switching off what is already off writes nothing and stays consistent.
        const offAgain = readFileSync(getSettingsFile(dir), 'utf8')
        await disableModelCatalog(dir)
        await disableModelCatalog(dir)
        expect(Object.keys(JSON.parse(readFileSync(getSettingsFile(dir), 'utf8')))).toEqual(['modelCatalogUsed', 'modelCatalogDisabled'])
        expect(await readModelCatalog(dir)).toBeNull()
        expect(offAgain).toContain('modelCatalog')
    })
})

describe('upsertModel', () => {
    it('ticks a model a read finds in use, until the owner has set that tick themselves', () => {
        const catalog: ModelCatalog = { revision: 1, updatedAt: 1, sources: [{ id: 'src_aaaaaaaa', name: 'Gateway A', baseUrl: HOME, discoveredAt: null }], models: [], machines: {} }
        const read = (shownInPicker: boolean) => upsertModel(catalog, 'src_aaaaaaaa', 'm-1', 'dsh', { shownInPicker, origin: 'discovered' })!
        // First seen in a gateway's list, not in use: not ticked.
        expect(read(false)).toMatchObject({ shownInPicker: false })
        // A later read finds it in use, and the owner has not decided about it: ticked.
        expect(read(true).shownInPicker).toBe(true)
        // The owner unticks it. From now on a read that finds it in use leaves it alone.
        catalog.models[0]!.tickChosen = true
        catalog.models[0]!.shownInPicker = false
        expect(read(true).shownInPicker).toBe(false)
        // The owner ticks a model no machine uses: a read that does not find it in use does not untick it.
        catalog.models[0]!.shownInPicker = true
        expect(read(false).shownInPicker).toBe(true)
    })
})
