import { describe, expect, it } from 'bun:test'
import { ModelLaunchPlanSchema, catalogRouteName, claudeCatalogValue, dshModelValue, type ModelCatalog, type ModelCatalogModel, type ModelCatalogSource } from '@berry/protocol/modelCatalog'
import {
    accessTo,
    buildModelLaunchPlan,
    claudeLaunchModels,
    claudePickerRows,
    dshPickerRows,
    isActiveFor,
    type OnlineLookup,
} from './modelCatalogPlans'

const HOME = 'src_aaaaaaaa'
const WORK = 'src_bbbbbbbb'
const DS = 'src_cccccccc'
const GPT = 'src_dddddddd'
const HOME_URL = 'https://home.example.com'
const WORK_URL = 'https://work.example.com/api'
const DS_URL = 'https://api.deepseek.com/anthropic'

function source(id: string, name: string, baseUrl: string, extra: Partial<ModelCatalogSource> = {}): ModelCatalogSource {
    return { id, name, baseUrl, discoveredAt: null, ...extra }
}
function row(id: string, sourceId: string, model: string, agents: ModelCatalogModel['agents'], shownInPicker: boolean, extra: Partial<ModelCatalogModel> = {}): ModelCatalogModel {
    return { id, sourceId, model, agents, shownInPicker, origin: 'machine', ...extra }
}

/**
 * Three gateways and who holds a key for each: the home machine for its own
 * gateway (both agents), the company machine for its (Claude Code only), and a
 * machine whose dsh routes were filed under DeepSeek (dsh only). Nobody holds
 * a key for the home gateway on the company machine, and so on.
 */
function catalog(): ModelCatalog {
    return {
        revision: 4,
        updatedAt: 10,
        sources: [
            source(HOME, 'Home gateway', HOME_URL, {
                claude: { authEnvName: 'ANTHROPIC_AUTH_TOKEN', context1m: true, fastModel: 'glm-5.3-flash' },
                dsh: {},
            }),
            source(WORK, 'Company gateway', WORK_URL, {
                claude: { authEnvName: 'ANTHROPIC_API_KEY', context1m: false },
            }),
            source(DS, 'DeepSeek', DS_URL, { dsh: {} }),
        ],
        models: [
            row('m_00000001', HOME, 'glm-5.4', ['claude', 'dsh'], true),
            row('m_00000002', HOME, 'glm-5.3-flash', ['claude', 'dsh'], true),
            row('m_00000003', HOME, 'glm-5.3', ['dsh'], true),
            row('m_00000004', HOME, 'deepseek-v4-pro', ['dsh'], false),
            row('m_00000005', WORK, 'qwen4-max', ['claude'], true),
            row('m_00000006', WORK, 'glm-5.4', ['claude'], true),
            row('m_00000007', DS, 'deepseek-v4-flash', ['dsh'], true),
            row('m_00000008', DS, 'deepseek-reasoner', ['dsh'], false),
            row('m_00000009', DS, 'glm-5.3', ['dsh'], false),
            row('m_00000010', HOME, 'glm-4.6', ['claude'], false),
        ],
        machines: {
            'm-home': {
                name: 'Home',
                collectedAt: 1,
                claude: { status: 'managed', ownSourceId: HOME, seats: { ANTHROPIC_MODEL: 'glm-5.4[1m]', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'glm-5.3-flash[1m]', ANTHROPIC_DEFAULT_OPUS_MODEL: 'opus' } },
                dsh: {
                    status: 'managed',
                    ownSourceId: HOME,
                    defaultModelId: 'glm-5.3',
                    ownLlmConfig: { baseURL: HOME_URL, maxTokens: 256000, models: [{ id: 'glm-5.3' }] },
                    ownModels: [{ id: 'glm-5.3', name: 'GLM-5.3', contextWindow: 1000000 }],
                },
            },
            'm-work': {
                name: 'Work',
                collectedAt: 2,
                claude: { status: 'managed', ownSourceId: WORK, seats: { ANTHROPIC_MODEL: 'qwen4-max', ANTHROPIC_DEFAULT_SONNET_MODEL: 'sonnet' } },
                dsh: { status: 'unconfigured', defaultModelId: null },
            },
            'm-new': { name: 'New', collectedAt: 3, claude: { status: 'unconfigured', seats: {} }, dsh: { status: 'unconfigured', defaultModelId: null } },
            'm-legacy': { name: 'Legacy', collectedAt: 4, claude: { status: 'legacy', seats: {} }, dsh: { status: 'unsupported', defaultModelId: null } },
            'm-ds': {
                name: 'DS box',
                collectedAt: 5,
                dsh: { status: 'routes', defaultModelId: null, ownRoutes: [{ routeId: 'deepseek', displayName: 'DeepSeek', sourceId: DS, models: [{ id: 'deepseek-v4-flash' }] }] },
            },
        },
    }
}

const allOnline: OnlineLookup = () => true
const nobodyOnline: OnlineLookup = () => false
const online = (...machineIds: string[]): OnlineLookup => (machineId) => machineIds.includes(machineId)

function plan(machineId: string, agent: 'claude' | 'dsh', model?: string | null, modelSourceId?: string | null, who: OnlineLookup = allOnline, purpose: 'spawn' | 'switch' = 'spawn') {
    return buildModelLaunchPlan({ catalog: catalog(), machineId, agent, model: model ?? null, modelSourceId: modelSourceId ?? null, online: who, purpose })
}

/**
 * The environment Claude Code is started with for a model: no address and no
 * key in it. `model` is the string the plan carries (with the gateway's `[1m]`
 * marker when it has one); the gateway's fast model gets the marker from
 * `context1m`; `blanked` is the auth variable the gateway does not read.
 */
function claudeEnv(model: string, fast: string, context1m: boolean, blanked: 'ANTHROPIC_API_KEY' | 'ANTHROPIC_AUTH_TOKEN' = 'ANTHROPIC_API_KEY'): Record<string, string> {
    const shown = (gatewayModel: string) => gatewayModel.replace(/\[1m\]$/i, '')
    const env: Record<string, string> = {
        [blanked]: '',
        ANTHROPIC_MODEL: model,
        ANTHROPIC_SMALL_FAST_MODEL: '',
        CLAUDE_CODE_SUBAGENT_MODEL: model,
        CLAUDE_CODE_USE_BEDROCK: '',
        CLAUDE_CODE_USE_VERTEX: '',
        CLAUDE_CODE_USE_FOUNDRY: '',
        CLAUDE_CODE_USE_GATEWAY: '',
        CLAUDE_CODE_USE_MANTLE: '',
        CLAUDE_CODE_USE_ANTHROPIC_AWS: '',
        CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD: '',
    }
    for (const [family, familyModel] of [['OPUS', model], ['SONNET', model], ['FABLE', model], ['HAIKU', context1m ? `${shown(fast)}[1m]` : fast]] as const) {
        env[`ANTHROPIC_DEFAULT_${family}_MODEL`] = familyModel
        env[`ANTHROPIC_DEFAULT_${family}_MODEL_NAME`] = shown(familyModel)
    }
    return env
}

describe('model catalog plans', () => {
    it('says for which machines the catalog answers', () => {
        const c = catalog()
        expect(isActiveFor(c, 'm-home', 'claude')).toBe(true)
        expect(isActiveFor(c, 'm-new', 'dsh')).toBe(true)
        expect(isActiveFor(c, 'm-legacy', 'claude')).toBe(false)
        expect(isActiveFor(c, 'm-legacy', 'dsh')).toBe(false)
        // A machine whose dsh routes are its own is answered for too: that row is left alone, and its fixed route is the hub's to point.
        expect(isActiveFor(c, 'm-ds', 'dsh')).toBe(true)
        expect(isActiveFor(c, 'm-nowhere', 'claude')).toBe(false)
        expect(isActiveFor(null, 'm-home', 'claude')).toBe(false)
    })

    it('knows which gateways a machine can use: its own always, the others through a machine that holds the key and is connected', () => {
        const c = catalog()
        // What the machine holds a key for itself works whatever is connected.
        expect(accessTo(c, 'm-home', HOME, 'claude', nobodyOnline)).toEqual({ available: true })
        expect(accessTo(c, 'm-home', HOME, 'dsh', nobodyOnline)).toEqual({ available: true })
        // Any other gateway: one of the machines that hold its key has to be connected.
        expect(accessTo(c, 'm-home', WORK, 'claude', allOnline)).toEqual({ available: true })
        expect(accessTo(c, 'm-home', WORK, 'claude', online('m-home'))).toEqual({ available: false, reasonCode: 'machine-offline' })
        // A machine that holds the key is connected, but its runner is of a build that cannot make the call for others.
        const oldRunner = Object.assign((): boolean => false, { cannotServe: (id: string) => id === 'm-work' })
        expect(accessTo(c, 'm-home', WORK, 'claude', oldRunner)).toEqual({ available: false, reasonCode: 'machine-old-runner' })
        // Away, with nothing said about builds: the usual reason.
        expect(accessTo(c, 'm-home', DS, 'dsh', oldRunner)).toEqual({ available: false, reasonCode: 'machine-offline' })
        expect(accessTo(c, 'm-home', WORK, 'claude', nobodyOnline)).toEqual({ available: false, reasonCode: 'machine-offline' })
        expect(accessTo(c, 'm-new', WORK, 'claude', allOnline)).toEqual({ available: true })
        // DeepSeek is held through a machine whose route was filed under it.
        expect(accessTo(c, 'm-home', DS, 'dsh', online('m-ds'))).toEqual({ available: true })
        expect(accessTo(c, 'm-home', DS, 'dsh', online('m-home', 'm-work'))).toEqual({ available: false, reasonCode: 'machine-offline' })
        // No key of an agent anywhere: nothing to reach it with.
        expect(accessTo(c, 'm-home', DS, 'claude', allOnline)).toEqual({ available: false, reasonCode: 'no-key' })
        expect(accessTo(c, 'm-home', WORK, 'dsh', allOnline)).toEqual({ available: false, reasonCode: 'no-key' })
        expect(accessTo(c, 'm-home', 'src_zzzzzzzz', 'claude', allOnline)).toEqual({ available: false, reasonCode: 'no-key' })
        // A gateway nobody holds a key for any more.
        const dsBox = c.machines['m-ds']!
        const orphaned: ModelCatalog = { ...c, machines: { ...c.machines, 'm-ds': { ...dsBox, dsh: { ...dsBox.dsh!, ownRoutes: [] } } } }
        expect(accessTo(orphaned, 'm-home', DS, 'dsh', allOnline)).toEqual({ available: false, reasonCode: 'no-key' })
    })

    it('starts a Claude session of the machine on the gateway it already uses: the gateway named, its key said to be here, every seat named, and no address or key', () => {
        const result = plan('m-home', 'claude', null)
        expect(result.sourceId).toBe(HOME)
        expect(result.ownGateway).toBe(true)
        // "Default" stays default: Claude Code reads the model from the environment block.
        expect(result.model).toBeNull()
        expect(result.relay).toBeUndefined()
        expect(result.unavailable).toBeUndefined()
        expect(result.launch).toEqual({
            catalogRevision: 4,
            claude: { sourceId: HOME, baseUrl: HOME_URL, env: claudeEnv('glm-5.4[1m]', 'glm-5.3-flash', true), keyHere: true },
        })
        const env = result.launch?.claude?.env ?? {}
        // The opposite auth var blanked, the model, the subagent model, eight blankers for user-settings isolation, and the four seats' two names each.
        expect(Object.keys(env)).toHaveLength(19)
        expect(env.ANTHROPIC_BASE_URL).toBeUndefined()
        expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined()
        expect(JSON.stringify(result)).not.toContain('ANTHROPIC_BASE_URL')
    })

    it('names a Claude gateway of another machine, with its key said to be elsewhere, and asks for the hub to relay to it', () => {
        const result = plan('m-new', 'claude', claudeCatalogValue(WORK, 'qwen4-max'))
        expect(result.sourceId).toBe(WORK)
        expect(result.model).toBe('qwen4-max')
        expect(result.ownGateway).toBe(false)
        // The gateways not on this machine: the service gives the session a token for exactly these.
        expect(result.relay).toEqual({ sources: [WORK] })
        expect(result.launch).toEqual({
            catalogRevision: 4,
            claude: { sourceId: WORK, baseUrl: WORK_URL, env: claudeEnv('qwen4-max', 'qwen4-max', false, 'ANTHROPIC_AUTH_TOKEN'), keyHere: false },
        })
        // The company gateway reads its key from the other variable: the one Claude Code would otherwise take from the user's settings is blanked.
        expect(result.launch?.claude?.env.ANTHROPIC_AUTH_TOKEN).toBe('')
        expect(result.launch?.claude?.env.ANTHROPIC_API_KEY).toBeUndefined()
        expect(result.launch?.dsh).toBeUndefined()
    })

    it('gives the models Claude Code is started with, without the address and without any key', () => {
        const c = catalog()
        const home = c.sources[0]!
        // The plan carries the model with the gateway's marker; the function only normalizes what it is given.
        expect(claudeLaunchModels(home, 'glm-5.4[1M]')).toEqual(claudeEnv('glm-5.4[1m]', 'glm-5.3-flash', true))
        // Without the marker the model is passed as it is: the seats' display names never carry it.
        expect(claudeLaunchModels(home, 'glm-5.4')).toMatchObject({ ANTHROPIC_MODEL: 'glm-5.4', ANTHROPIC_DEFAULT_OPUS_MODEL_NAME: 'glm-5.4', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'glm-5.3-flash[1m]', ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME: 'glm-5.3-flash' })
        // A gateway Claude Code does not use: nothing.
        expect(claudeLaunchModels(c.sources[2]!, 'x')).toEqual({})
        // The auth var the gateway reads is left out; the other one is blanked.
        expect(claudeLaunchModels(c.sources[1]!, 'qwen4-max')).toMatchObject({ ANTHROPIC_AUTH_TOKEN: '' })
        expect(claudeLaunchModels(c.sources[1]!, 'qwen4-max')).not.toHaveProperty('ANTHROPIC_API_KEY')
        expect(claudeLaunchModels(c.sources[1]!, 'qwen4-max')).not.toHaveProperty('ANTHROPIC_BASE_URL')
    })

    it('refuses a Claude pick the machine cannot use, instead of silently running something else', () => {
        // The company machine is offline: nobody holds the key of its gateway for this session.
        expect(plan('m-home', 'claude', claudeCatalogValue(WORK, 'qwen4-max'), undefined, online('m-home'))).toEqual({
            sourceId: null,
            ownGateway: false,
            unavailable: { model: 'qwen4-max', reasonCode: 'machine-offline' },
        })
        // DeepSeek holds no key for Claude Code.
        expect(plan('m-home', 'claude', claudeCatalogValue(DS, 'glm-5.3')).unavailable).toEqual({ model: 'glm-5.3', reasonCode: 'no-key' })
    })

    it('finds the gateway of a bare model name, the session\'s gateway first when two offer it', () => {
        // glm-5.4 is on the home gateway and on the company gateway: the session's own gateway wins.
        const same = claudeCatalogValue(WORK, 'glm-5.4')
        expect(plan('m-new', 'claude', 'glm-5.4', WORK)).toMatchObject({ sourceId: WORK, model: 'glm-5.4' })
        expect(plan('m-new', 'claude', 'glm-5.4', HOME)).toMatchObject({ sourceId: HOME, model: 'glm-5.4[1m]' })
        // An unknown gateway in the metadata falls back to a gateway that has the model and can be reached.
        expect(plan('m-home', 'claude', 'glm-5.3-flash', 'src_zzzzzzzz')).toMatchObject({ sourceId: HOME, model: 'glm-5.3-flash[1m]' })
        expect(same).toBe('src_bbbbbbbb:glm-5.4')
        // A gateway that has it but whose key holder is offline is passed over for one that can be used.
        expect(plan('m-new', 'claude', 'glm-5.4', WORK, online('m-home'))).toMatchObject({ sourceId: HOME, model: 'glm-5.4[1m]' })
        // A name Claude Code knows on the machine but the catalog does not is handed over as it is.
        expect(plan('m-home', 'claude', 'glm-9.9[1m]')).toMatchObject({ sourceId: HOME, model: 'glm-9.9[1m]', launch: { claude: { env: { ANTHROPIC_MODEL: 'glm-9.9[1m]' } } } })
    })

    it('lists a model the gateway no longer lists as not usable, saying so; and offers a gateway on another machine\'s loopback address through that machine', () => {
        const c = catalog()
        // The owner ticked it once; the gateway did not list it this time.
        Object.assign(c.models.find((model) => model.id === 'm_00000001')!, { missing: true })
        const claude = claudePickerRows(c, 'm-home', allOnline, { model: 'glm-5.4', modelSourceId: HOME })
        expect(claude.find((row) => row.value === claudeCatalogValue(HOME, 'glm-5.4[1m]'))).toMatchObject({ available: false, unavailableReason: 'model-missing' })
        // The session is on it: the row is still there to say so, and still greyed.
        const dsh = dshPickerRows(c, 'm-home', allOnline)
        expect(dsh.find((row) => row.modelId === dshModelValue('deepseek-official', 'glm-5.4'))).toMatchObject({ available: false, unavailableReason: 'model-missing' })
        // A gateway on the loopback address of the company machine is reached from home through the company machine, like any other gateway
        // whose key is there: it is this machine's own only on the machine it is on.
        const local = { ...source('src_10000000', 'Local proxy', 'http://127.0.0.1:8080', { claude: { authEnvName: 'ANTHROPIC_AUTH_TOKEN', context1m: false } }), machineId: 'm-work' }
        c.sources.push(local)
        c.machines['m-work'] = { name: 'Work', collectedAt: 9, claude: { status: 'managed', ownSourceId: 'src_10000000', seats: { ANTHROPIC_MODEL: 'local-model' } }, dsh: { status: 'unconfigured', defaultModelId: null } }
        c.models.push(row('m_00000030', 'src_10000000', 'local-model', ['claude'], true))
        const planOn = (machineId: string, model: string | null, who: OnlineLookup = allOnline) => buildModelLaunchPlan({ catalog: c, machineId, agent: 'claude', model, modelSourceId: null, online: who, purpose: 'switch' })
        // (The plan names the gateways a token is to be asked for; the service puts the token under `launch.relay`.)
        expect(planOn('m-home', claudeCatalogValue('src_10000000', 'local-model'))).toMatchObject({ sourceId: 'src_10000000', ownGateway: false, relay: { sources: ['src_10000000'] }, launch: { claude: { keyHere: false } } })
        expect(claudePickerRows(c, 'm-home', allOnline).find((row) => row.sourceId === 'src_10000000')).toMatchObject({ available: true })
        // The company machine away: out of reach from home, like any other gateway whose key holder is away.
        expect(planOn('m-home', claudeCatalogValue('src_10000000', 'local-model'), online('m-home'))).toEqual({ sourceId: null, ownGateway: false, unavailable: { model: 'local-model', reasonCode: 'machine-offline' } })
        expect(claudePickerRows(c, 'm-home', online('m-home')).find((row) => row.sourceId === 'src_10000000')).toMatchObject({ available: false, unavailableReason: 'machine-offline' })
        // On the machine it is local to, it is its own gateway.
        expect(planOn('m-work', claudeCatalogValue('src_10000000', 'local-model'))).toMatchObject({ sourceId: 'src_10000000', ownGateway: true, launch: { claude: { keyHere: true } } })
    })

    it('a gateway that was merged away is the gateway that stayed: an id or a route name of the old one is answered with it, for a reopen, a pick and the picker', () => {
        const c = catalog()
        // The catalog now keeps one gateway where there were two with the same address: the one that stayed says which it swallowed.
        Object.assign(c.sources.find((source) => source.id === WORK)!, { formerIds: ['src_0ddba110'] })
        const OLD = 'src_0ddba110'
        const onC = (machineId: string, agent: 'claude' | 'dsh', model?: string | null, modelSourceId?: string | null, purpose: 'spawn' | 'switch' = 'spawn') =>
            buildModelLaunchPlan({ catalog: c, machineId, agent, model: model ?? null, modelSourceId: modelSourceId ?? null, online: allOnline, purpose })
        // Usable from the home machine, as the gateway that stayed is.
        expect(accessTo(c, 'm-home', OLD, 'claude', allOnline)).toEqual({ available: true })
        // A session that recorded the old gateway: reopened on the model it is on, on the gateway that stayed — not moved, not refused.
        expect(onC('m-home', 'claude', 'qwen4-max', OLD)).toMatchObject({ sourceId: WORK, model: 'qwen4-max' })
        expect(onC('m-home', 'claude', 'qwen4-max', OLD)?.fallback).toBeUndefined()
        expect(onC('m-home', 'claude', claudeCatalogValue(OLD, 'qwen4-max'), undefined, 'switch')).toMatchObject({ sourceId: WORK, model: 'qwen4-max' })
        // And in the picker, the row of the gateway that stayed is the session's.
        const rows = claudePickerRows(c, 'm-home', allOnline, { model: 'qwen4-max', modelSourceId: OLD })
        expect(rows.filter((row) => row.isCurrent).map((row) => row.value)).toEqual([claudeCatalogValue(WORK, 'qwen4-max')])
        // dsh: a route of the catalog is named after its gateway's id; a value with the old one is the route that stayed.
        Object.assign(c.sources.find((source) => source.id === DS)!, { formerIds: ['src_0ddba111'] })
        const oldRoute = dshModelValue('berry-0ddba111', 'deepseek-v4-flash')
        expect(onC('m-home', 'dsh', oldRoute, 'src_0ddba111')).toMatchObject({ sourceId: DS })
        expect(onC('m-home', 'dsh', oldRoute, 'src_0ddba111')?.fallback).toBeUndefined()
        const dsh = dshPickerRows(c, 'm-home', allOnline, { model: oldRoute, modelSourceId: 'src_0ddba111' })
        expect(dsh.filter((row) => row.isCurrent).map((row) => row.sourceId)).toEqual([DS])
        // An id that names nothing is itself.
        expect(accessTo(c, 'm-home', 'src_zzzzzzzz', 'claude', allOnline)).toEqual({ available: false, reasonCode: 'no-key' })
    })

    it('lists for Claude Code with no session: no row marked as current, the page marks the one it is opened for', () => {
        const c = catalog()
        const rows = claudePickerRows(c, 'm-home', allOnline)
        expect(rows.map((row) => row.value)).toEqual(['default', claudeCatalogValue(HOME, 'glm-5.4[1m]'), claudeCatalogValue(HOME, 'glm-5.3-flash[1m]'), claudeCatalogValue(WORK, 'qwen4-max'), claudeCatalogValue(WORK, 'glm-5.4')])
        expect(rows.filter((row) => row.isCurrent)).toEqual([])
        // With a session: the row of the model it is on, on the gateway it is on — and Default only for a session on Default.
        const onWork = claudePickerRows(c, 'm-home', allOnline, { model: 'glm-5.4', modelSourceId: WORK })
        expect(onWork.filter((row) => row.isCurrent).map((row) => row.value)).toEqual([claudeCatalogValue(WORK, 'glm-5.4')])
        expect(onWork[0]).toMatchObject({ value: 'default', displayName: 'glm-5.4' })
        expect(onWork[0]?.isCurrent).toBe(false)
        expect(claudePickerRows(c, 'm-home', allOnline, { model: null }).filter((row) => row.isCurrent).map((row) => row.value)).toEqual(['default'])
    })

    it('resolves Claude aliases through the machine\'s own seats', () => {
        expect(plan('m-home', 'claude', 'haiku')).toMatchObject({ sourceId: HOME, model: 'glm-5.3-flash[1m]' })
        expect(plan('m-home', 'claude', null)?.ownGateway).toBe(true)
        expect(plan('m-new', 'claude', claudeCatalogValue(WORK, 'qwen4-max'))?.ownGateway).toBe(false)
        expect(plan('m-home', 'dsh', dshModelValue('deepseek-official', 'glm-5.3'))?.ownGateway).toBe(true)
        expect(plan('m-home', 'dsh', dshModelValue('berry-cccccccc', 'deepseek-reasoner'))?.ownGateway).toBe(false)
        // A seat that is itself an alias names nothing of this gateway: the gateway's default, and the plan says so.
        expect(plan('m-home', 'claude', 'opus')).toMatchObject({ sourceId: HOME, model: 'glm-5.4[1m]', fallback: { from: 'opus', to: 'glm-5.4[1m]' } })
        expect(plan('m-home', 'claude', 'default')).toMatchObject({ sourceId: HOME, model: 'default' })
    })

    it('gives a machine with no Claude setup of its own the first gateway it can use', () => {
        expect(plan('m-new', 'claude', null)).toMatchObject({ sourceId: HOME, model: null, launch: { claude: { sourceId: HOME, keyHere: false } }, relay: { sources: [HOME] } })
        // From anywhere, with the home machine offline, the next gateway comes first.
        const result = plan('m-new', 'claude', null, undefined, online('m-work'))
        expect(result.sourceId).toBe(WORK)
        expect(result.model).toBeNull()
        expect(result.launch?.claude?.env.ANTHROPIC_MODEL).toBe('qwen4-max')
        // With nobody connected who holds a key, there is nothing to start on.
        expect(plan('m-new', 'claude', null, undefined, nobodyOnline)).toEqual({ sourceId: null, ownGateway: false })
    })

    it('mounts every other usable gateway as a dsh route, with all of its models, a key variable of its own and its key said to be elsewhere', () => {
        const result = plan('m-home', 'dsh', null)
        expect(result.sourceId).toBe(HOME)
        expect(result.model).toBeUndefined()
        expect(result.ownGateway).toBe(true)
        expect(result.relay).toEqual({ sources: [DS] })
        expect(result.launch?.dsh?.routes).toEqual([{
            route: 'berry-cccccccc',
            displayName: 'DeepSeek',
            sourceId: DS,
            baseUrl: DS_URL,
            apiKeyEnv: 'BERRY_DSH_KEY_cccccccc',
            models: [{ id: 'deepseek-v4-flash' }, { id: 'deepseek-reasoner' }, { id: 'glm-5.3' }],
            keyHere: false,
        }])
        // Each route names the variable its key goes into, never a key.
        expect(result.launch?.dsh?.routes?.every((route) => !('apiKey' in route))).toBe(true)
        expect(JSON.stringify(result.launch)).not.toMatch(/"apiKey"/)
        // The company gateway has no dsh key.
    })

    it('mounts a gateway that was filed from a machine\'s route with its protocol, its extra settings and its models as that route defined them', () => {
        const c = catalog()
        c.sources.push(source(GPT, 'Gateway A, gpt models', 'https://gw-a.example.com/v1', { dsh: { protocol: 'openai-responses', provider: { reasoning: 'high' } } }))
        c.models.push(
            row('m_00000011', GPT, 'gpt-x', ['dsh'], true, { dshModel: { id: 'gpt-x', name: 'GPT X', maxTokens: 128000, input: ['text', 'image'] } }),
            row('m_00000012', GPT, 'gpt-y', ['dsh'], true),
        )
        c.machines['m-gpt'] = { name: 'GPT box', collectedAt: 6, dsh: { status: 'routes', defaultModelId: null, ownRoutes: [{ routeId: 'gateway', displayName: 'Gateway A, gpt models', sourceId: GPT, models: [{ id: 'gpt-x' }, { id: 'gpt-y' }] }] } }
        const result = buildModelLaunchPlan({ catalog: c, machineId: 'm-home', agent: 'dsh', model: null, online: allOnline })
        const routes = result.launch?.dsh?.routes ?? []
        expect(routes.map((route) => route.route)).toEqual([DS, GPT].map((id) => `berry-${id.slice(4)}`))
        expect(routes[1]).toEqual({
            route: 'berry-dddddddd',
            displayName: 'Gateway A, gpt models',
            sourceId: GPT,
            baseUrl: 'https://gw-a.example.com/v1',
            apiKeyEnv: 'BERRY_DSH_KEY_dddddddd',
            api: 'openai-responses',
            provider: { reasoning: 'high' },
            models: [{ id: 'gpt-x' }, { id: 'gpt-y' }],
            // Only the model whose definition the machine's route carried has one.
            rawModels: { 'gpt-x': { id: 'gpt-x', name: 'GPT X', maxTokens: 128000, input: ['text', 'image'] } },
            keyHere: false,
        })
        // A gateway read the way gateways always were: no protocol (the default), nothing extra, no definitions to carry.
        expect(routes[0]).toEqual({
            route: 'berry-cccccccc', displayName: 'DeepSeek', sourceId: DS, baseUrl: DS_URL, apiKeyEnv: 'BERRY_DSH_KEY_cccccccc',
            models: [{ id: 'deepseek-v4-flash' }, { id: 'deepseek-reasoner' }, { id: 'glm-5.3' }], keyHere: false,
        })
        expect(result.relay).toEqual({ sources: [DS, GPT] })
        // A machine that holds the key of a gateway itself mounts it with the key said to be here, and asks for no relay to it.
        const here = buildModelLaunchPlan({ catalog: c, machineId: 'm-home', agent: 'dsh', model: null, online: online('m-home') })
        expect(here.launch?.dsh?.routes).toEqual([])
        expect(here.relay).toBeUndefined()
        // The machine whose route filed a gateway holds the key of it itself: the gateway is not mounted on it
        // as a route of the catalog (its own route reaches it) and nothing is relayed to it. Its fixed route
        // is its own here — the hub was not told what that route is, so nothing is put under it.
        const holder = buildModelLaunchPlan({ catalog: c, machineId: 'm-gpt', agent: 'dsh', model: null, online: allOnline })
        expect(holder).toEqual({ sourceId: null, ownGateway: false })
        // A model of one of its own routes, picked for a session there: run as it is.
        expect(buildModelLaunchPlan({ catalog: c, machineId: 'm-gpt', agent: 'dsh', model: dshModelValue('gateway', 'gpt-x'), online: allOnline, purpose: 'switch' })).toEqual({ sourceId: GPT, ownGateway: true })
    })

    it('gives the machine\'s own dsh route every model the catalog holds for its gateway, on top of what the machine told dsh about it', () => {
        const own = plan('m-home', 'dsh', null).launch?.dsh?.own
        // The machine's own configuration is repeated whole (a patch replaces it); only the model list grows.
        expect(own?.config).toEqual({ baseURL: HOME_URL, maxTokens: 256000, models: [{ id: 'glm-5.3' }] })
        // What the machine's own entries said is kept; a model only the gateway listed gets its id and name.
        expect(own?.models).toEqual([
            { id: 'glm-5.4' },
            { id: 'glm-5.3-flash' },
            { id: 'glm-5.3', name: 'GLM-5.3', contextWindow: 1000000 },
            { id: 'deepseek-v4-pro' },
        ])
        // A machine that reported no configuration of its own gets routes only.
        const c = catalog()
        c.machines['m-home'] = { ...c.machines['m-home']!, dsh: { ...c.machines['m-home']!.dsh!, ownLlmConfig: undefined } }
        expect(buildModelLaunchPlan({ catalog: c, machineId: 'm-home', agent: 'dsh', model: null, online: allOnline }).launch?.dsh?.own).toBeUndefined()
        // Nothing of its own (a machine without a dsh setup): routes only.
        expect(plan('m-new', 'dsh', null).launch?.dsh?.own).toBeUndefined()
    })

    it('keeps a dsh pick on a mounted route, and falls back when the route is not mounted on the machine', () => {
        const pick = dshModelValue('berry-cccccccc', 'deepseek-reasoner')
        const result = plan('m-home', 'dsh', pick)
        expect(result.sourceId).toBe(DS)
        expect(result.model).toBeUndefined()
        expect(result.fallback).toBeUndefined()
        // The machine's own gateway stays on dsh's fixed route.
        expect(plan('m-home', 'dsh', dshModelValue('deepseek-official', 'glm-5.3'))).toMatchObject({ sourceId: HOME })
        // A route this machine does not have: back to the machine's own default, and it says so.
        expect(plan('m-home', 'dsh', dshModelValue('berry-bbbbbbbb', 'qwen4-max'))).toMatchObject({ sourceId: HOME, model: null, fallback: { from: dshModelValue('berry-bbbbbbbb', 'qwen4-max'), to: '' } })
        // A gateway whose key holder is offline: not mounted, so a session that has that model is moved to the machine's own.
        const offline = plan('m-home', 'dsh', pick, undefined, online('m-home'))
        expect(offline.launch?.dsh).toEqual({ own: plan('m-home', 'dsh', null).launch?.dsh?.own, routes: [] })
        expect(offline.relay).toBeUndefined()
        expect(offline).toMatchObject({ sourceId: HOME, model: null, fallback: { from: pick, to: '' } })
    })

    it('refuses a dsh pick whose gateway the machine cannot use, where starting a session on it falls back to a default', () => {
        // The company gateway holds no dsh key.
        const work = dshModelValue('berry-bbbbbbbb', 'qwen4-max')
        expect(plan('m-home', 'dsh', work, undefined, allOnline, 'switch')).toEqual({
            sourceId: null,
            ownGateway: false,
            unavailable: { model: 'qwen4-max', reasonCode: 'no-key' },
        })
        // DeepSeek, with the machine that holds its key offline.
        const ds = dshModelValue('berry-cccccccc', 'deepseek-reasoner')
        expect(plan('m-home', 'dsh', ds, undefined, online('m-home'), 'switch')).toEqual({
            sourceId: null,
            ownGateway: false,
            unavailable: { model: 'deepseek-reasoner', reasonCode: 'machine-offline' },
        })
        // Starting a session that already has that model: it is moved to the machine's own default instead.
        const spawn = plan('m-home', 'dsh', work)
        expect(spawn.unavailable).toBeUndefined()
        expect(spawn.fallback).toBeDefined()
    })

    it('starts dsh on a machine without a setup of its own on a gateway of the catalog, through whichever machine holds its key', () => {
        // Only the DeepSeek holder is connected.
        const fresh = plan('m-work', 'dsh', null, undefined, online('m-ds'))
        expect(fresh.sourceId).toBe(DS)
        expect(fresh.model).toBe(dshModelValue('berry-cccccccc', 'deepseek-v4-flash'))
        expect(fresh.launch?.dsh?.routes.map((route) => route.route)).toEqual(['berry-cccccccc'])
        expect(fresh.relay).toEqual({ sources: [DS] })
        // With every holder connected, the catalog's first gateway comes first, and each is a route of the same process.
        const all = plan('m-work', 'dsh', null)
        expect(all.sourceId).toBe(HOME)
        expect(all.model).toBe(dshModelValue('berry-aaaaaaaa', 'glm-5.4'))
        expect(all.launch?.dsh?.routes.map((route) => [route.route, route.keyHere])).toEqual([['berry-aaaaaaaa', false], ['berry-cccccccc', false]])
        expect(all.relay).toEqual({ sources: [HOME, DS] })
        // dsh's own default model on a machine where that route has no key: the same model on a catalog gateway.
        const remapped = plan('m-work', 'dsh', dshModelValue('deepseek-official', 'deepseek-v4-flash'), undefined, online('m-ds'))
        expect(remapped.model).toBe(dshModelValue('berry-cccccccc', 'deepseek-v4-flash'))
        expect(remapped.sourceId).toBe(DS)
    })

    it('changes nothing for a machine the catalog does not answer for', () => {
        expect(plan('m-legacy', 'claude', null)).toEqual({ sourceId: null, ownGateway: false })
        expect(plan('m-legacy', 'dsh', dshModelValue('deepseek-official', 'deepseek-v4-flash'))).toEqual({ sourceId: null, ownGateway: false })
        // A machine with routes of its own whose fixed route the hub does not know: nothing is put under that
        // route, so a model on it changes nothing (the machine's own dsh runs it as it would have).
        expect(plan('m-ds', 'dsh', dshModelValue('deepseek-official', 'deepseek-v4-flash'))).toEqual({ sourceId: null, ownGateway: false })
        // A model of one of its own routes, picked for a session there: the gateway that route was filed under is named.
        expect(plan('m-ds', 'dsh', dshModelValue('deepseek', 'deepseek-v4-flash'), undefined, allOnline, 'switch')).toEqual({ sourceId: DS, ownGateway: true })
        expect(plan('m-nowhere', 'dsh', null)).toEqual({ sourceId: null, ownGateway: false })
    })

    const COMPANY = 'src_eeeeeeee'
    const COMPANY_URL = 'https://gw.example.com/v1'
    const OWN_FIXED = dshModelValue('deepseek-official', 'deepseek-v4-flash')
    /**
     * A machine the shape of one whose dsh routes another tool wrote: routes
     * of its own (one gateway, not the Anthropic protocol), and a fixed route
     * of its own — DeepSeek, whose key the machine holds — that the hub knows.
     */
    function withCompany(c: ModelCatalog): ModelCatalog {
        c.sources.push(source(COMPANY, 'Company gateway, gpt models', COMPANY_URL, { dsh: { protocol: 'openai-responses' } }))
        c.models.push(row('m_00000020', COMPANY, 'gpt-6.1-sol', ['dsh'], true))
        c.machines['m-company'] = {
            name: 'Company',
            collectedAt: 7,
            dsh: {
                status: 'routes',
                ownSourceId: DS,
                defaultModelId: 'deepseek-v4-flash',
                ownLlmConfig: { maxTokens: 128000, models: [{ id: 'deepseek-v4-flash' }] },
                ownModels: [{ id: 'deepseek-v4-flash' }],
                ownRoutes: [{ routeId: 'gateway', displayName: 'Company gateway, gpt models', sourceId: COMPANY, models: [{ id: 'gpt-6.1-sol' }] }],
            },
        }
        return c
    }
    const companyPlan = (
        c: ModelCatalog,
        model: string | null = null,
        purpose: 'spawn' | 'switch' = 'spawn',
        who: OnlineLookup = allOnline,
        extra: { canRelay?: boolean; canMountBeside?: boolean; wasModel?: string | null } = {}
    ) => buildModelLaunchPlan({ catalog: c, machineId: 'm-company', agent: 'dsh', model, online: who, purpose, ...extra })
    const HOME_FIXED = [
        { sourceId: HOME, model: { id: 'glm-5.4' } },
        { sourceId: HOME, model: { id: 'glm-5.3-flash' } },
        // Named and bounded as the machine that runs it on its own fixed route told dsh about it.
        { sourceId: HOME, model: { id: 'glm-5.3', name: 'GLM-5.3', contextWindow: 1000000 } },
        { sourceId: HOME, model: { id: 'deepseek-v4-pro' } },
    ]
    /** The company machine's own fixed route leads to DeepSeek, whose key it holds: that gateway's shown model is first under the route. */
    const OWN_FIXED_ROUTE = [{ sourceId: DS, model: { id: 'deepseek-v4-flash' } }]
    /** What the route lists that nobody ticked comes after everything ticked, each gateway still in order. */
    const OWN_FIXED_HIDDEN = [{ sourceId: DS, model: { id: 'deepseek-reasoner' } }]

    it('on a machine whose dsh routes another tool wrote: leaves that row alone and points the fixed route at the session\\\'s proxy, with every model of the gateways reached through the hub', () => {
        const c = withCompany(catalog())
        const result = companyPlan(c)
        // No route of the catalog, and nothing of the machine's own to repeat: its `llm-pi-ai` row is not touched.
        expect(result.launch?.dsh?.routes).toEqual([])
        expect(result.launch?.dsh?.own).toBeUndefined()
        // The fixed route: built from the machine's own route (repeated whole, nothing secret in it) and pointed — as the
        // machine lists it itself: first its own gateway with every model the catalog has for it, then every model of
        // every other gateway the machine reaches through the hub that speaks the route's own protocol, ticked or not.
        // A gateway whose key this machine holds is not among the rest, nor one of another protocol. A model id two
        // gateways share is listed from the first that shows it (the machine's own hidden glm-5.3 does not stand in for
        // the home gateway's shown one); what nobody ticked comes after everything ticked.
        expect(result.launch?.dsh?.fixed).toEqual({ original: { maxTokens: 128000, models: [{ id: 'deepseek-v4-flash' }] }, models: [...OWN_FIXED_ROUTE, ...HOME_FIXED.slice(0, 3), ...OWN_FIXED_HIDDEN, HOME_FIXED[3]] })
        expect(JSON.stringify(result.launch)).not.toMatch(/"apiKey"/)
        // A token for exactly the gateways under the route.
        expect(result.relay).toEqual({ sources: [DS, HOME] })
        // No model chosen: the model the machine's own dsh starts on, as on the machine itself.
        expect(result.model).toBe(dshModelValue('deepseek-official', 'deepseek-v4-flash'))
        expect(result.sourceId).toBe(DS)
        expect(result.ownGateway).toBe(false)
        // With no default model of its own to start on: the first ticked model under the route that can be used just now.
        c.machines['m-company']!.dsh!.defaultModelId = null
        expect(companyPlan(c, null, 'spawn', online('m-company', 'm-gpt'))).toMatchObject({ model: dshModelValue('deepseek-official', 'deepseek-v4-flash'), sourceId: DS })
        c.machines['m-company']!.dsh!.defaultModelId = 'deepseek-v4-flash'

        // A model id two gateways share is under the route once, from the first of them; the hub is asked for a way to each gateway.
        c.sources.push(source(GPT, 'Gateway A', 'https://gw-a.example.com', { dsh: {} }))
        c.models.push(row('m_00000011', GPT, 'gpt-x', ['dsh'], true, { dshModel: { id: 'gpt-x', name: 'GPT X', contextWindow: 200000, maxTokens: 64000 } }), row('m_00000012', GPT, 'glm-5.3', ['dsh'], true))
        c.machines['m-gpt'] = { name: 'GPT box', collectedAt: 6, dsh: { status: 'routes', defaultModelId: null, ownRoutes: [{ routeId: 'gateway', displayName: 'Gateway A', sourceId: GPT, models: [{ id: 'gpt-x' }, { id: 'glm-5.3' }] }] } }
        const both = companyPlan(c)
        expect(both.launch?.dsh?.fixed?.models).toEqual([...OWN_FIXED_ROUTE, ...HOME_FIXED.slice(0, 3), { sourceId: GPT, model: { id: 'gpt-x', name: 'GPT X', contextWindow: 200000, maxTokens: 64000 } }, ...OWN_FIXED_HIDDEN, HOME_FIXED[3]])
        expect(both.relay).toEqual({ sources: [DS, HOME, GPT] })
        // With no default of its own, a new session starts on the first ticked model of a gateway that can be used just now.
        c.machines['m-company']!.dsh!.defaultModelId = null
        c.models = c.models.filter((model) => model.model !== 'deepseek-v4-flash' || model.sourceId === GPT)
        expect(companyPlan(c, null, 'spawn', online('m-company', 'm-gpt'))).toMatchObject({ model: dshModelValue('deepseek-official', 'gpt-x'), sourceId: GPT })
        // With nobody that holds a key connected, the first ticked model all the same: the route lists it, and the machine may come back.
        expect(companyPlan(c, null, 'spawn', nobodyOnline)).toMatchObject({ model: dshModelValue('deepseek-official', 'glm-5.4'), sourceId: HOME })
    })

    it('keeps model limits on the fixed route when an earlier owner only reported other models', () => {
        const c = withCompany(catalog())
        c.machines = {
            'm-former-holder': {
                name: 'Former holder',
                collectedAt: 0,
                dsh: { status: 'managed', ownSourceId: HOME, defaultModelId: null, ownModels: [{ id: 'glm-5.3', maxTokens: 1000 }] },
            },
            ...c.machines,
        }
        c.machines['m-home']!.dsh!.ownModels!.push({ id: 'glm-5.4', name: 'GLM with limits', contextWindow: 200000, maxTokens: 8192 })
        const reachable = online('m-home', 'm-company')
        const plan = companyPlan(c, dshModelValue('deepseek-official', 'glm-5.4'), 'spawn', reachable)
        expect(plan.launch?.dsh?.fixed?.models.find((entry) => entry.model.id === 'glm-5.4')).toEqual({
            sourceId: HOME,
            model: { id: 'glm-5.4', contextWindow: 200000, maxTokens: 8192 },
        })
        expect(dshPickerRows(c, 'm-company', reachable).find((entry) => entry.modelId === dshModelValue('deepseek-official', 'glm-5.4'))?.name).toBe('glm-5.4')
    })

    it('prefers fixed-route limits from a reachable owner while keeping explicit catalog limits first', () => {
        const c = withCompany(catalog())
        c.machines = {
            'm-former-holder': {
                name: 'Former holder',
                collectedAt: 0,
                dsh: { status: 'managed', ownSourceId: HOME, defaultModelId: null, ownModels: [{ id: 'glm-5.4', name: 'Gateway label', contextWindow: 400000, maxTokens: 240000 }] },
            },
            ...c.machines,
        }
        c.machines['m-home']!.dsh!.ownModels!.push({ id: 'glm-5.4', name: 'Runner label', contextWindow: 200000, maxTokens: 8192 })
        const reachable = online('m-home', 'm-company')
        const fixedModel = (who = reachable) => companyPlan(c, null, 'spawn', who).launch?.dsh?.fixed?.models.find((entry) => entry.model.id === 'glm-5.4')?.model
        expect(fixedModel()).toEqual({ id: 'glm-5.4', name: 'Gateway label', contextWindow: 200000, maxTokens: 8192 })
        expect(fixedModel(nobodyOnline)).toEqual({ id: 'glm-5.4', name: 'Gateway label', contextWindow: 400000, maxTokens: 240000 })
        expect(dshPickerRows(c, 'm-company', reachable).find((entry) => entry.modelId === dshModelValue('deepseek-official', 'glm-5.4'))?.name).toBe('Gateway label')

        const row = c.models.find((entry) => entry.sourceId === HOME && entry.model === 'glm-5.4')!
        row.dshModel = { id: 'glm-5.4', maxTokens: 4096 }
        expect(fixedModel()).toEqual({ id: 'glm-5.4', name: 'Gateway label', contextWindow: 200000, maxTokens: 4096 })
    })

    it('keeps what goes under the fixed route within what a plan may carry: the session\'s model first, then the ticked ones, then the rest as far as the plan has room', () => {
        const c = withCompany(catalog())
        // A gateway that lists hundreds of models once "discover" is pressed: 600 more, discovered and unticked but for two.
        for (let i = 0; i < 600; i++) c.models.push(row(`m_0001${String(i).padStart(4, '0')}`, HOME, `found-${String(i).padStart(3, '0')}`, ['dsh'], i === 7 || i === 599))
        // The session sits on one that was never ticked, far down the list.
        const on = dshModelValue('deepseek-official', 'found-400')
        const result = companyPlan(c, on, 'spawn', allOnline, {})
        const fixed = result.launch?.dsh?.fixed
        expect(fixed).toBeDefined()
        // Within the contract's limit, so the runner takes the plan whole instead of refusing it.
        expect(fixed!.models.length).toBeLessThanOrEqual(500)
        expect(ModelLaunchPlanSchema.safeParse(result.launch).success).toBe(true)
        // The session's own model is there, and first; the ticked ones are all there; the rest is what fitted.
        expect(fixed!.models[0]).toEqual({ sourceId: HOME, model: { id: 'found-400' } })
        for (const id of ['deepseek-v4-flash', 'glm-5.4', 'glm-5.3-flash', 'glm-5.3', 'deepseek-v4-pro', 'found-007', 'found-599']) {
            expect(fixed!.models.some((entry) => entry.model.id === id)).toBe(true)
        }
        expect(result.sourceId).toBe(HOME)
        // A model the session already has is kept as it is: the plan names no other.
        expect(result.model).toBeUndefined()
        // With no model of the session's to put first, the ticked ones lead (the machine's own gateway first, each group still
        // in the gateways' order), then the rest.
        const noCurrent = companyPlan(c, null, 'spawn', allOnline, {}).launch?.dsh?.fixed?.models ?? []
        expect(noCurrent.slice(0, 6)).toEqual([...OWN_FIXED_ROUTE, ...HOME_FIXED.slice(0, 3), { sourceId: HOME, model: { id: 'found-007' } }, { sourceId: HOME, model: { id: 'found-599' } }])
        expect(noCurrent.slice(6, 8)).toEqual([...OWN_FIXED_HIDDEN, HOME_FIXED[3]])
        expect(noCurrent).toHaveLength(500)
    })

    it('what a model of the fixed route or of the machine\'s own route says of itself is kept within what a plan may say: a bound past the contract\'s is left out', () => {
        const c = withCompany(catalog())
        // A gateway listed a model with a context window no plan may carry (the catalog takes the definition as the route has it).
        const big = c.models.find((model) => model.id === 'm_00000001')!
        big.dshModel = { id: 'glm-5.4', name: 'GLM 5.4', contextWindow: 1_000_000_000, maxTokens: 20_000_000 }
        // And a machine told dsh as much of one of its own.
        c.machines['m-home']!.dsh!.ownModels = [{ id: 'glm-5.3', name: 'GLM-5.3', contextWindow: 5_000_000_000 }]
        const fixed = companyPlan(c, dshModelValue('deepseek-official', 'glm-5.4'), 'spawn', online('m-company'))
        // The hub hands out no plan the contract refuses — so the plan itself must fit.
        expect(ModelLaunchPlanSchema.safeParse(fixed.launch).success).toBe(true)
        expect(fixed.launch?.dsh?.fixed?.models.find((entry) => entry.model.id === 'glm-5.4')?.model).toEqual({ id: 'glm-5.4', name: 'GLM 5.4' })
        const own = buildModelLaunchPlan({ catalog: c, machineId: 'm-home', agent: 'dsh', model: dshModelValue('deepseek-official', 'glm-5.3'), modelSourceId: null, online: allOnline, purpose: 'spawn' })!
        expect(ModelLaunchPlanSchema.safeParse(own.launch).success).toBe(true)
        expect(own.launch?.dsh?.own?.models.find((entry) => entry.id === 'glm-5.3')).toEqual({ id: 'glm-5.3', name: 'GLM-5.3' })
        // A bound within the contract's is kept.
        big.dshModel = { id: 'glm-5.4', contextWindow: 100_000_000, maxTokens: 10_000_000 }
        expect(companyPlan(c, dshModelValue('deepseek-official', 'glm-5.4'))?.launch?.dsh?.fixed?.models.find((entry) => entry.model.id === 'glm-5.4')?.model).toEqual({ id: 'glm-5.4', contextWindow: 100_000_000, maxTokens: 10_000_000 })
    })

    it('on a machine whose dsh routes another tool wrote: a model of the fixed route whose gateway is out of reach is said to be, so that a new session is not started on it', () => {
        const c = withCompany(catalog())
        const on = dshModelValue('deepseek-official', 'glm-5.4')
        // The home machine is away: nobody holds the key of the gateway behind that model.
        const away = companyPlan(c, on, 'spawn', online('m-company'))
        // A session that already has the model keeps it (the route lists it still, and the machine may come back)...
        expect(away).toMatchObject({ sourceId: HOME, targetUnavailable: { model: 'glm-5.4', reasonCode: 'machine-offline' } })
        expect(away.fallback).toBeUndefined()
        expect(away.launch?.dsh?.fixed?.models.some((entry) => entry.model.id === 'glm-5.4')).toBe(true)
        // ...and with the machine back nothing is said.
        expect(companyPlan(c, on)).not.toHaveProperty('targetUnavailable')
    })

    it('on a machine whose dsh routes another tool wrote: runs a model of its own routes as it is, and answers for a model of the pointed fixed route by the gateway behind it', () => {
        const c = withCompany(catalog())
        // A model of one of the machine's own routes, picked for a session there.
        // What the session's process is started with is the same whatever the model: the pointed route, and a way to each gateway under it.
        const launch = companyPlan(c).launch
        const relay = { sources: [DS, HOME] }
        const own = companyPlan(c, dshModelValue('gateway', 'gpt-6.1-sol'), 'switch')
        expect(own).toEqual({ sourceId: COMPANY, ownGateway: true, launch, relay })

        // A model of the fixed route as pointed: kept (no model of the hub's to substitute), and the gateway it is on is named.
        expect(companyPlan(c, dshModelValue('deepseek-official', 'glm-5.3'), 'switch')).toEqual({ sourceId: HOME, ownGateway: false, launch, relay })
        // Picked while the machine that holds the gateway's key is away: refused, with the reason.
        expect(companyPlan(c, dshModelValue('deepseek-official', 'glm-5.3'), 'switch', online('m-company'))).toEqual({
            sourceId: null,
            ownGateway: false,
            unavailable: { model: 'glm-5.3', reasonCode: 'machine-offline' },
        })
        // A session that already has that model keeps it when it is started: the route lists it still — and the plan says the gateway is away, so that a new session is not started on it.
        expect(companyPlan(c, dshModelValue('deepseek-official', 'glm-5.3'), 'spawn', online('m-company'))).toEqual({ sourceId: HOME, ownGateway: false, launch, relay, targetUnavailable: { model: 'glm-5.3', reasonCode: 'machine-offline' } })

        // A model of the route as the machine itself has it: the gateway behind the route is the machine's own, and is first under it — the pick is kept.
        expect(companyPlan(c, OWN_FIXED, 'switch')).toEqual({ sourceId: DS, ownGateway: false, launch, relay })
        // …and a session that has it starts on it.
        expect(companyPlan(c, OWN_FIXED)).toEqual({ sourceId: DS, ownGateway: false, launch, relay })
        // One the machine's own gateway does not have (never told to dsh, not in the catalog): nothing of the catalog's to put there…
        expect(companyPlan(c, dshModelValue('deepseek-official', 'deepseek-v4.1-flash'), 'switch')).toEqual({ sourceId: null, ownGateway: false, unavailable: { model: 'deepseek-v4.1-flash', reasonCode: 'not-mounted' } })
        // …and a session that has such a model starts on the route's own model instead, and the plan says which.
        expect(companyPlan(c, dshModelValue('deepseek-official', 'deepseek-v4.1-flash'))).toEqual({ model: dshModelValue('deepseek-official', 'deepseek-v4-flash'), sourceId: DS, ownGateway: false, launch, relay, fallback: { from: dshModelValue('deepseek-official', 'deepseek-v4.1-flash'), to: dshModelValue('deepseek-official', 'deepseek-v4-flash') } })

        // The same model id is on a gateway under the route too: the machine's own is where the route leads first.
        c.models.push(row('m_00000013', HOME, 'deepseek-v4-flash', ['dsh'], true))
        expect(companyPlan(c, OWN_FIXED, 'switch')).toEqual({ sourceId: DS, ownGateway: false, launch: companyPlan(c).launch, relay })

        // The session's dsh was started by a build that cannot be given the pointed route: for it the fixed
        // route is the machine's own — a model on it is the machine's own gateway's, run as it is — and nothing is
        // planned that needs the route pointed.
        expect(companyPlan(c, OWN_FIXED, 'switch', allOnline, { canRelay: false })).toEqual({ sourceId: DS, ownGateway: true })
        expect(companyPlan(c, dshModelValue('deepseek-official', 'glm-5.3'), 'switch', allOnline, { canRelay: false })).toEqual({ sourceId: DS, ownGateway: true })
        expect(companyPlan(c, null, 'spawn', allOnline, { canRelay: false })).toEqual({ sourceId: null, ownGateway: false })
    })

    it('on a machine whose fixed route the hub does not know: nothing is put under it, and a model on it changes nothing', () => {
        const c = withCompany(catalog())
        delete c.machines['m-company']!.dsh!.ownLlmConfig
        expect(companyPlan(c, dshModelValue('gateway', 'gpt-6.1-sol'), 'switch')).toEqual({ sourceId: COMPANY, ownGateway: true })
        // The key of that route is on the machine: a model on it is its own gateway's.
        expect(companyPlan(c, OWN_FIXED, 'switch')).toEqual({ sourceId: DS, ownGateway: true })
        expect(companyPlan(c)).toEqual({ sourceId: null, ownGateway: false })
    })

    it('keeps a dsh plan within what one plan may carry: the routes mounted, the models of each route and of the machine\'s own, the session\'s own first and then the ticked ones', () => {
        const c = catalog()
        // Forty more gateways for dsh, each with a model of its own; the last one ticked.
        for (let i = 0; i < 40; i++) {
            c.sources.push(source(`src_f${String(i).padStart(7, '0')}`, `Gateway ${i}`, `https://gw-${i}.example.com`, { dsh: {} }))
            c.models.push(row(`m_0002${String(i).padStart(4, '0')}`, `src_f${String(i).padStart(7, '0')}`, `m-${i}`, ['dsh'], i === 39))
        }
        // One gateway lists 2500 models: two ticked, one of them far down the list.
        const big = source('src_e0000000', 'Big gateway', 'https://big.example.com', { dsh: {} })
        c.sources.push(big)
        for (let i = 0; i < 2500; i++) c.models.push(row(`m_0003${String(i).padStart(4, '0')}`, big.id, `big-${String(i).padStart(4, '0')}`, ['dsh'], i === 0 || i === 2499))
        // One machine holds a key for each of them.
        c.machines['m-many'] = { name: 'Many', collectedAt: 8, dsh: { status: 'routes', defaultModelId: null, ownRoutes: c.sources.filter((candidate) => candidate.dsh && candidate.id !== HOME && candidate.id !== DS).map((candidate, index) => ({ routeId: `own-${index}`, displayName: candidate.name, sourceId: candidate.id, models: [{ id: index === 40 ? 'big-0000' : `m-${index}` }] })) } }
        const planOn = (machineId: string, model: string | null) => buildModelLaunchPlan({ catalog: c, machineId, agent: 'dsh', model, modelSourceId: null, online: allOnline, purpose: 'spawn' })
        const on = dshModelValue(catalogRouteName('src_f0000007'), 'm-7')
        const result = planOn('m-home', on)!
        const dsh = result.launch!.dsh!
        // The machine's own gateway is not a route; of the others only as many as a plan may mount, the session's first, then ones with ticked models.
        expect(dsh.routes).toHaveLength(32)
        expect(dsh.routes[0]!.route).toBe(catalogRouteName('src_f0000007'))
        expect(dsh.routes.map((route) => route.sourceId)).toContain('src_f0000039')
        expect(dsh.routes.map((route) => route.sourceId)).toContain(big.id)
        // Each route's models within the plan's limit, the session's model and the ticked ones kept.
        const bigRoute = dsh.routes.find((route) => route.sourceId === big.id)!
        expect(bigRoute.models).toHaveLength(2000)
        expect(bigRoute.models.map((model) => model.id)).toEqual(expect.arrayContaining(['big-0000', 'big-2499']))
        // The token is asked for as many gateways as a plan may name.
        expect(result.relay!.sources.length).toBeLessThanOrEqual(64)
        // The machine's own models, within the limit too.
        for (let i = 0; i < 2500; i++) c.models.push(row(`m_0004${String(i).padStart(4, '0')}`, HOME, `own-${String(i).padStart(4, '0')}`, ['dsh'], i === 2499))
        const own = planOn('m-home', dshModelValue('deepseek-official', 'own-2000'))!
        expect(own.launch!.dsh!.own!.models).toHaveLength(2000)
        expect(own.launch!.dsh!.own!.models[0]!.id).toBe('own-2000')
        expect(own.launch!.dsh!.own!.models.map((model) => model.id)).toContain('own-2499')
    })

    it('lists for dsh on a machine whose routes another tool wrote: the session\'s row is the one its value names, by route and model — two of its routes can lead to one gateway and list a model of one name', () => {
        const c = withCompany(catalog())
        c.machines['m-company']!.dsh!.ownRoutes = [
            { routeId: 'gateway', displayName: 'Company gateway, gpt models', sourceId: COMPANY, models: [{ id: 'gpt-6.1-sol' }] },
            { routeId: 'gateway-again', displayName: 'Company gateway, once more', sourceId: COMPANY, models: [{ id: 'gpt-6.1-sol' }] },
        ]
        const marked = (model: string) => dshPickerRows(c, 'm-company', allOnline, { model }).filter((row) => row.isCurrent).map((row) => row.modelId)
        // One row carries the mark: the route the value names, not the other that leads to the same model.
        expect(marked(dshModelValue('gateway', 'gpt-6.1-sol'))).toEqual([dshModelValue('gateway', 'gpt-6.1-sol')])
        expect(marked(dshModelValue('gateway-again', 'gpt-6.1-sol'))).toEqual([dshModelValue('gateway-again', 'gpt-6.1-sol')])
        // The same model name on a gateway under the pointed fixed route: neither stands in for the other.
        c.sources.push(source('src_10000001', 'Another gateway', 'https://another.example.com', { dsh: {} }))
        c.models.push(row('m_00000030', 'src_10000001', 'gpt-6.1-sol', ['dsh'], true))
        c.machines['m-another'] = { name: 'Another', collectedAt: 9, dsh: { status: 'routes', defaultModelId: null, ownRoutes: [{ routeId: 'r', displayName: 'Another gateway', sourceId: 'src_10000001', models: [{ id: 'gpt-6.1-sol' }] }] } }
        expect(marked(dshModelValue('gateway', 'gpt-6.1-sol'))).toEqual([dshModelValue('gateway', 'gpt-6.1-sol')])
        expect(marked(dshModelValue('deepseek-official', 'gpt-6.1-sol'))).toEqual([dshModelValue('deepseek-official', 'gpt-6.1-sol')])
        // No model named: nothing marked, as before.
        expect(marked('')).toEqual([])
    })

    it('a dsh route value whose gateway is not in the catalog any more is planned on the one route that has its model — on one other mounted route and no other', () => {
        const c = catalog()
        // A value naming a route the catalog no longer has (its gateway was read again at another address, or the catalog was switched off and read again).
        const gone = dshModelValue('berry-eeeeeeee', 'deepseek-v4-flash')
        // One other mounted route lists that model: the session starts on its own model, under the route as it is now.
        const again = plan('m-home', 'dsh', gone)!
        expect(again).toMatchObject({ sourceId: DS, model: dshModelValue('berry-cccccccc', 'deepseek-v4-flash') })
        expect(again.fallback).toBeUndefined()
        expect(ModelLaunchPlanSchema.safeParse(again.launch).success).toBe(true)
        // Still in the catalog, but with no machine holding its key any more (the row a gateway read again at another address leaves behind): gone the same.
        // Another mounted route lists a model of that id — the one the gateway became: found there.
        c.sources.push(source(GPT, 'Gateway A', 'https://gw-a.example.com', { dsh: {} }))
        c.models.push(row('m_00000011', GPT, 'deepseek-v4-flash', ['dsh'], true))
        c.machines['m-gpt'] = { name: 'GPT box', collectedAt: 6, dsh: { status: 'routes', defaultModelId: null, ownRoutes: [{ routeId: 'gateway', displayName: 'Gateway A', sourceId: GPT, models: [{ id: 'deepseek-v4-flash' }] }] } }
        c.machines['m-ds']!.dsh!.ownRoutes = []
        expect(buildModelLaunchPlan({ catalog: c, machineId: 'm-home', agent: 'dsh', model: dshModelValue('berry-cccccccc', 'deepseek-v4-flash'), modelSourceId: DS, online: allOnline, purpose: 'spawn' })).toMatchObject({
            sourceId: GPT, model: dshModelValue('berry-dddddddd', 'deepseek-v4-flash'),
        })
        // Two other mounted routes list a model of that id: not to be told apart — back to a default, and it says so.
        c.machines['m-ds']!.dsh!.ownRoutes = [{ routeId: 'deepseek', displayName: 'DeepSeek', sourceId: DS, models: [{ id: 'deepseek-v4-flash' }] }]
        expect(buildModelLaunchPlan({ catalog: c, machineId: 'm-home', agent: 'dsh', model: gone, modelSourceId: 'src_eeeeeeee', online: allOnline, purpose: 'spawn' })).toMatchObject({
            sourceId: HOME, model: null, fallback: { from: gone, reasonCode: 'no-key' },
        })
        // The named gateway is still in the catalog and only away: as before, back to the machine's own default.
        expect(plan('m-home', 'dsh', dshModelValue('berry-cccccccc', 'deepseek-v4-flash'), undefined, online('m-home'))).toMatchObject({ sourceId: HOME, model: null, fallback: { from: dshModelValue('berry-cccccccc', 'deepseek-v4-flash'), reasonCode: 'machine-offline' } })
    })

    it("keeps the model a dsh session is on under the gateway it is on — greyed, with the reason, while that gateway's key holder is away — instead of listing it under the machine's own gateway as usable", () => {
        const pick = dshModelValue('berry-cccccccc', 'deepseek-reasoner')
        const away = dshPickerRows(catalog(), 'm-home', online('m-home'), { model: pick, modelSourceId: DS })
        // The machine's own gateway lists its own models only; none is the session's.
        expect(away.filter((row) => (JSON.parse(row.modelId) as string[])[0] === 'deepseek-official').map((row) => [row.modelId, row.isCurrent === true])).toEqual([
            ['["deepseek-official","glm-5.4"]', false],
            ['["deepseek-official","glm-5.3-flash"]', false],
            ['["deepseek-official","glm-5.3"]', false],
        ])
        // The session's model (unticked, and its gateway out of reach) stays listed where it is: greyed, current.
        expect(away.filter((row) => row.isCurrent)).toEqual([{ modelId: pick, name: 'deepseek-reasoner', sourceId: DS, sourceName: 'DeepSeek', available: false, unavailableReason: 'machine-offline', isCurrent: true }])
        // With the holder back, it is the current row and it can be used.
        const back = dshPickerRows(catalog(), 'm-home', allOnline, { model: pick, modelSourceId: DS })
        expect(back.filter((row) => row.isCurrent)).toEqual([{ modelId: pick, name: 'deepseek-reasoner', sourceId: DS, sourceName: 'DeepSeek', available: true, isCurrent: true }])
    })

    it('lists for dsh on a machine whose routes another tool wrote, past the fixed route\'s limit: the session\'s model is under the route and in the list, though unticked', () => {
        const c = withCompany(catalog())
        for (let i = 0; i < 600; i++) c.models.push(row(`m_0005${String(i).padStart(4, '0')}`, HOME, `found-${String(i).padStart(3, '0')}`, ['dsh'], false))
        const on = dshModelValue('deepseek-official', 'found-599')
        const rows = dshPickerRows(c, 'm-company', allOnline, { model: on, modelSourceId: HOME })
        // The fixed route the list is built from keeps the session's model, so its row is there and says it is the current one.
        expect(rows.filter((row) => row.isCurrent)).toHaveLength(1)
        expect(rows.find((row) => row.isCurrent)).toMatchObject({ modelId: on, sourceId: HOME, available: true })
    })

    it("lists for dsh on a machine whose routes another tool wrote: each of its own routes whole and usable, then the ticked models under the pointed fixed route, greyed when their gateway cannot be used", () => {
        const c = withCompany(catalog())
        c.models.push(row('m_00000013', HOME, 'deepseek-v4-flash', ['dsh'], true))
        const rows = dshPickerRows(c, 'm-company', allOnline, { model: dshModelValue('deepseek-official', 'glm-5.3'), modelSourceId: HOME })
        // As the machine lists it: its own fixed route first (the gateway behind it, the ticked models), then each of its own
        // routes whole, then the ticked models under the route that are reached through the hub. The model id the home
        // gateway shares with the machine's own is the machine's own (first under the route), so it is not listed twice.
        expect(rows.map((row) => [row.modelId, row.name, row.sourceName, row.available ?? true, row.unavailableReason ?? null, row.isCurrent === true])).toEqual([
            ['["deepseek-official","deepseek-v4-flash"]', 'deepseek-v4-flash', 'DeepSeek', true, null, false],
            ['["gateway","gpt-6.1-sol"]', 'gpt-6.1-sol', 'Company gateway, gpt models', true, null, false],
            ['["deepseek-official","glm-5.4"]', 'glm-5.4', 'Home gateway', true, null, false],
            ['["deepseek-official","glm-5.3-flash"]', 'glm-5.3-flash', 'Home gateway', true, null, false],
            ['["deepseek-official","glm-5.3"]', 'GLM-5.3', 'Home gateway', true, null, true],
        ])
        // The home machine away: its models stay listed under the route and are greyed, with the reason; the machine's own route is not affected.
        const away = dshPickerRows(c, 'm-company', online('m-company'), { model: dshModelValue('deepseek-official', 'glm-5.3'), modelSourceId: HOME })
        expect(away.map((row) => [row.sourceId, row.available ?? true, row.unavailableReason ?? null])).toEqual([
            [DS, true, null], [COMPANY, true, null], [HOME, false, 'machine-offline'], [HOME, false, 'machine-offline'], [HOME, false, 'machine-offline'],
        ])
        // The model the session is on stays listed, as current, after it was unticked.
        c.models.find((model) => model.model === 'glm-5.3')!.shownInPicker = false
        const unticked = dshPickerRows(c, 'm-company', allOnline, { model: dshModelValue('deepseek-official', 'glm-5.3'), modelSourceId: HOME })
        expect(unticked.map((row) => [row.name, row.isCurrent === true])).toEqual([['deepseek-v4-flash', false], ['glm-5.3', true], ['gpt-6.1-sol', false], ['glm-5.4', false], ['glm-5.3-flash', false]])
        // A model of one of its own routes the owner unticked is not listed either (until the session is on it).
        c.models.push(row('m_00000031', COMPANY, 'gpt-6.2-astra', ['dsh'], false, { tickChosen: true }))
        c.machines['m-company']!.dsh!.ownRoutes![0]!.models.push({ id: 'gpt-6.2-astra' })
        expect(dshPickerRows(c, 'm-company', allOnline).map((row) => row.name)).not.toContain('gpt-6.2-astra')
    })

    it('on a machine whose dsh routes another tool wrote: a session that names a route of the catalog keeps that route, under the name it names — dsh looks the provider of the session\'s model up by it to resume the session', () => {
        const c = withCompany(catalog())
        // A gateway spoken to with another protocol, held by another machine: nothing of it is under the fixed route.
        c.sources.push(source(GPT, 'GPT gateway', 'https://gw-a.example.com/v1', { dsh: { protocol: 'openai-responses' } }))
        c.models.push(row('m_00000021', GPT, 'gpt-x', ['dsh'], true, { dshModel: { id: 'gpt-x', name: 'GPT X', contextWindow: 200000, maxTokens: 64000 } }))
        c.machines['m-gpt'] = { name: 'GPT box', collectedAt: 8, dsh: { status: 'managed', ownSourceId: GPT, defaultModelId: 'gpt-x', ownModels: [{ id: 'gpt-x', name: 'GPT X', contextWindow: 200000, maxTokens: 64000 }] } }
        // Started when the machine mounted the catalog's routes, on one of them.
        const onGpt = dshModelValue('berry-dddddddd', 'gpt-x')
        const plan = companyPlan(c, onGpt)
        // The one route of the catalog, named as the session names it; the fixed route as for any session; a token for what the two reach through the hub.
        expect(plan).toMatchObject({ sourceId: GPT, ownGateway: false })
        expect(plan.model).toBeUndefined()
        expect(plan.launch?.dsh?.routes.map((route) => [route.route, route.sourceId, route.api, route.keyHere, route.models.map((model) => model.id)])).toEqual([['berry-dddddddd', GPT, 'openai-responses', false, ['gpt-x']]])
        expect(plan.launch?.dsh?.routes[0]?.rawModels).toEqual({ 'gpt-x': { id: 'gpt-x', name: 'GPT X', contextWindow: 200000, maxTokens: 64000 } })
        expect(plan.launch?.dsh?.fixed?.models.some((entry) => entry.sourceId === GPT)).toBe(false)
        expect(plan.launch?.dsh?.fixed?.models.map((entry) => entry.sourceId)).toEqual([DS, HOME, HOME, HOME, DS, HOME])
        expect(plan.relay).toEqual({ sources: [GPT, DS, HOME] })
        expect(ModelLaunchPlanSchema.safeParse(plan.launch).success).toBe(true)
        // The machine that holds the key is away: the route stays (the resume needs it), the model stays, and the plan says the gateway is away.
        const away = companyPlan(c, onGpt, 'spawn', online('m-company'))
        expect(away).toMatchObject({ sourceId: GPT, targetUnavailable: { model: 'gpt-x', reasonCode: 'machine-offline' } })
        expect(away.model).toBeUndefined()
        expect(away.launch?.dsh?.routes.map((route) => route.route)).toEqual(['berry-dddddddd'])
        // Picked now, with that machine away: refused, as any other gateway's model would be.
        expect(companyPlan(c, onGpt, 'switch', online('m-company'))).toEqual({ sourceId: null, ownGateway: false, unavailable: { model: 'gpt-x', reasonCode: 'machine-offline' } })

        // A model that is under the pointed fixed route too (the home gateway speaks the route's protocol): the session goes on
        // with it there — the machine's own routes stay beside the fixed route — and the route it names stays for the resume.
        const onHome = dshModelValue('berry-aaaaaaaa', 'glm-5.4')
        const home = companyPlan(c, onHome)
        expect(home).toMatchObject({ model: dshModelValue('deepseek-official', 'glm-5.4'), sourceId: HOME, ownGateway: false })
        expect(home.launch?.dsh?.routes.map((route) => [route.route, route.sourceId])).toEqual([['berry-aaaaaaaa', HOME]])
        expect(home.launch?.dsh?.fixed?.models.some((entry) => entry.sourceId === HOME && entry.model.id === 'glm-5.4')).toBe(true)
        expect(home.relay).toEqual({ sources: [HOME, DS] })
        // Home away: the model is not moved, the plan says the gateway is away.
        expect(companyPlan(c, onHome, 'spawn', online('m-company'))).toMatchObject({ sourceId: HOME, targetUnavailable: { model: 'glm-5.4', reasonCode: 'machine-offline' } })
        expect(companyPlan(c, onHome, 'spawn', online('m-company')).model).toBeUndefined()

        // A switch from the gpt session to a model of one of the machine's own routes: that route stays mounted, for the resume.
        const switched = buildModelLaunchPlan({ catalog: c, machineId: 'm-company', agent: 'dsh', model: dshModelValue('gateway', 'gpt-6.1-sol'), wasModel: onGpt, online: allOnline, purpose: 'switch' })!
        expect(switched).toMatchObject({ sourceId: COMPANY, ownGateway: true })
        expect(switched.launch?.dsh?.routes.map((route) => route.route)).toEqual(['berry-dddddddd'])
        expect(switched.relay).toEqual({ sources: [GPT, DS, HOME] })
        // Without the word of what the session is on, the route is not mounted.
        expect(companyPlan(c, dshModelValue('gateway', 'gpt-6.1-sol'), 'switch').launch?.dsh?.routes).toEqual([])

        // The picker of such a session: the machine's own fixed route, then the route it keeps with the gateway's ticked models, then the
        // pointed route's — and none of the machine's own routes, which that session's process does not have.
        const rows = dshPickerRows(c, 'm-company', allOnline, { model: onGpt, modelSourceId: GPT })
        expect(rows.map((row) => [row.modelId, row.sourceId, row.isCurrent === true])).toEqual([
            ['["deepseek-official","deepseek-v4-flash"]', DS, false],
            ['["berry-dddddddd","gpt-x"]', GPT, true],
            ['["deepseek-official","glm-5.4"]', HOME, false],
            ['["deepseek-official","glm-5.3-flash"]', HOME, false],
            ['["deepseek-official","glm-5.3"]', HOME, false],
        ])
    })

    it('on a machine the hub fills: a session that names a gateway by an id it had keeps that name for its route, beside the other sessions\' one of the same gateway', () => {
        const c = catalog()
        c.sources.find((source) => source.id === DS)!.dshFormerIds = ['src_99999999']
        const byName = (model: string | null, purpose: 'spawn' | 'switch' = 'spawn') => buildModelLaunchPlan({ catalog: c, machineId: 'm-home', agent: 'dsh', model, modelSourceId: null, online: allOnline, purpose })!
        const former = byName(dshModelValue('berry-99999999', 'deepseek-v4-flash'))
        expect(former).toMatchObject({ sourceId: DS, ownGateway: false })
        expect(former.model).toBeUndefined()
        expect(former.launch?.dsh?.routes.map((route) => [route.route, route.sourceId])).toEqual([['berry-99999999', DS]])
        // Another session of the same gateway, by its name now: the route as the catalog names it.
        expect(byName(dshModelValue('berry-cccccccc', 'deepseek-v4-flash')).launch?.dsh?.routes.map((route) => [route.route, route.sourceId])).toEqual([['berry-cccccccc', DS]])
        // Picked by the old name: the gateway's, as before.
        expect(byName(dshModelValue('berry-99999999', 'deepseek-v4-flash'), 'switch')).toMatchObject({ sourceId: DS, ownGateway: false })
    })

    it("lists for Claude Code: Default, then each gateway's ticked models, the machine's own first, ones whose key holder is offline greyed", () => {
        const rows = claudePickerRows(catalog(), 'm-home', online('m-home'), { model: null, modelSourceId: null })
        expect(rows.map((row) => [row.value, row.available ?? true, row.unavailableReason ?? null])).toEqual([
            ['default', true, null],
            ['src_aaaaaaaa:glm-5.4[1m]', true, null],
            ['src_aaaaaaaa:glm-5.3-flash[1m]', true, null],
            ['src_bbbbbbbb:qwen4-max', false, 'machine-offline'],
            ['src_bbbbbbbb:glm-5.4', false, 'machine-offline'],
        ])
        // With the company machine connected, its models can be picked from here.
        expect(claudePickerRows(catalog(), 'm-home', allOnline).every((row) => (row.available ?? true) === true)).toBe(true)
        // On default: only "Default" is the current row, not also the model it resolves to.
        expect(rows[0]).toMatchObject({ displayName: 'glm-5.4', isCurrent: true })
        expect(rows[1]?.isCurrent).toBeUndefined()
        expect(rows.every((row) => row.sourceId === undefined || row.sourceName !== undefined)).toBe(true)
        expect(rows[1]?.sourceName).toBe('Home gateway')
        // glm-5.3 and deepseek-v4-pro are dsh's, and deepseek-v4-pro is not ticked: none of them is Claude's to pick.
    })

    it('keeps the model a Claude session is on in its list, marked as current, even when it was unticked', () => {
        const current = { model: 'glm-5.4[1m]', modelSourceId: HOME }
        const rows = claudePickerRows(catalog(), 'm-home', allOnline, current)
        expect(rows.filter((row) => row.isCurrent).map((row) => row.value)).toEqual(['src_aaaaaaaa:glm-5.4[1m]'])
        // glm-4.6 is on the home gateway and was never ticked.
        const unticked = claudePickerRows(catalog(), 'm-home', allOnline, { model: 'glm-4.6[1m]', modelSourceId: HOME })
        expect(unticked.filter((row) => row.isCurrent)).toHaveLength(1)
        expect(unticked.find((row) => row.isCurrent)).toMatchObject({ value: 'src_aaaaaaaa:glm-4.6[1m]', sourceName: 'Home gateway', available: true })
    })

    it("lists for dsh: each gateway's ticked models on their route, the machine's own on dsh's fixed route", () => {
        const rows = dshPickerRows(catalog(), 'm-home', allOnline, { model: dshModelValue('deepseek-official', 'deepseek-v4-pro'), modelSourceId: HOME })
        expect(rows.map((row) => [row.modelId, row.available ?? true, row.sourceName])).toEqual([
            [dshModelValue('deepseek-official', 'glm-5.4'), true, 'Home gateway'],
            [dshModelValue('deepseek-official', 'glm-5.3-flash'), true, 'Home gateway'],
            [dshModelValue('deepseek-official', 'glm-5.3'), true, 'Home gateway'],
            [dshModelValue('deepseek-official', 'deepseek-v4-pro'), true, 'Home gateway'],
            [dshModelValue('berry-cccccccc', 'deepseek-v4-flash'), true, 'DeepSeek'],
        ])
        expect(rows.filter((row) => row.isCurrent).map((row) => row.modelId)).toEqual([dshModelValue('deepseek-official', 'deepseek-v4-pro')])
        // With the machine that holds DeepSeek's key offline, its model is greyed, not gone.
        const away = dshPickerRows(catalog(), 'm-home', online('m-home'))
        expect(away.slice(-1).map((row) => [row.available, row.unavailableReason])).toEqual([[false, 'machine-offline']])
    })

    /** What the machine told whole of its own route: its definition as dsh composes it, the name of its key's variable included. */
    const OWN_ROUTE_CONFIG = { displayName: 'Company gateway, gpt models', api: 'openai-responses', baseURL: COMPANY_URL, apiKeyEnv: 'COMPANY_DSH_KEY', models: [{ id: 'gpt-6.1-sol', name: 'GPT 6.1 Sol', maxTokens: 32000 }] }
    /** The company machine as a runner that can write the catalog's routes beside its own tells it: each of its own routes whole. */
    function withWhole(c: ModelCatalog): ModelCatalog {
        c.machines['m-company']!.dsh!.ownRoutes![0]!.config = structuredClone(OWN_ROUTE_CONFIG)
        return c
    }
    const ASTRA = { id: 'gpt-6.2-astra', name: 'GPT 6.2 Astra', contextWindow: 400000, maxTokens: 64000 }
    /** The company machine, told whole, with a second gateway spoken to with another protocol and a ticked model its own route does not define. */
    function besideCatalog(): ModelCatalog {
        const c = withWhole(withCompany(catalog()))
        c.sources.push(source(GPT, 'GPT gateway', 'https://gw-a.example.com/v1', { dsh: { protocol: 'openai-responses' } }))
        c.models.push(row('m_00000021', GPT, 'gpt-x', ['dsh'], true, { dshModel: { id: 'gpt-x', name: 'GPT X', contextWindow: 200000, maxTokens: 64000 } }))
        c.machines['m-gpt'] = { name: 'GPT box', collectedAt: 8, dsh: { status: 'managed', ownSourceId: GPT, defaultModelId: 'gpt-x', ownModels: [{ id: 'gpt-x', name: 'GPT X', contextWindow: 200000, maxTokens: 64000 }] } }
        c.models.push(row('m_00000022', COMPANY, 'gpt-6.2-astra', ['dsh'], true, { dshModel: ASTRA }))
        return c
    }

    it('on a machine whose own dsh routes another tool wrote, told whole by a runner that can write them back beside the catalog\'s: every other gateway it reaches is a route of the session, and each of its own routes lists what the owner ticked', () => {
        const c = besideCatalog()
        const { models: _defined, ...definition } = OWN_ROUTE_CONFIG
        const result = companyPlan(c, null, 'spawn', allOnline, { canMountBeside: true })
        // The machine's own route as the machine has it, without its model list, with the models the session lists on it:
        // its own as it defines them, then the model the owner ticked on its gateway that the route itself does not define.
        expect(result.launch?.dsh?.ownRoutes).toEqual([{
            route: 'gateway',
            config: definition,
            models: [
                { model: { id: 'gpt-6.1-sol', name: 'GPT 6.1 Sol', maxTokens: 32000 }, raw: OWN_ROUTE_CONFIG.models[0] },
                { model: ASTRA, raw: ASTRA },
            ],
        }])
        // The other gateway the machine reaches through the hub: a route of the session, as on a machine the hub fills.
        expect(result.launch?.dsh?.routes.map((route) => [route.route, route.sourceId, route.api, route.keyHere])).toEqual([['berry-dddddddd', GPT, 'openai-responses', false]])
        // Nothing of the machine's own routes under the pointed fixed route; the rest as for any session.
        expect(result.launch?.dsh?.fixed?.models.map((entry) => entry.sourceId)).toEqual([DS, HOME, HOME, HOME, DS, HOME])
        expect(result.relay).toEqual({ sources: [GPT, DS, HOME] })
        expect(result).toMatchObject({ model: dshModelValue('deepseek-official', 'deepseek-v4-flash'), sourceId: DS, ownGateway: false })
        expect(ModelLaunchPlanSchema.safeParse(result.launch).success).toBe(true)
        // The name of where the key lives is in it, no key.
        expect(JSON.stringify(result.launch)).toContain('"apiKeyEnv":"COMPANY_DSH_KEY"')
        expect(JSON.stringify(result.launch)).not.toMatch(/"apiKey"/)

        // The machine that holds the other gateway's key is away: its route is not mounted; the machine's own routes still are.
        const away = companyPlan(c, null, 'spawn', online('m-company'), { canMountBeside: true })
        expect(away.launch?.dsh?.routes).toEqual([])
        expect(away.launch?.dsh?.ownRoutes?.[0]?.route).toBe('gateway')

        // Without the word that the session's process takes it (one of an earlier build): the row is left alone, as before.
        const before = companyPlan(c)
        expect(before.launch?.dsh?.ownRoutes).toBeUndefined()
        expect(before.launch?.dsh?.routes).toEqual([])
        // Nor for a machine whose routes the runner told less than whole.
        const less = besideCatalog()
        delete less.machines['m-company']!.dsh!.ownRoutes![0]!.config
        expect(companyPlan(less, null, 'spawn', allOnline, { canMountBeside: true }).launch?.dsh?.ownRoutes).toBeUndefined()

        // Picked now, a model of the other gateway: kept on its route, with the machine's own routes beside it.
        const picked = companyPlan(c, dshModelValue('berry-dddddddd', 'gpt-x'), 'switch', allOnline, { canMountBeside: true })
        expect(picked).toMatchObject({ sourceId: GPT, ownGateway: false })
        expect(picked.model).toBeUndefined()
        expect(picked.launch?.dsh?.routes.map((route) => route.route)).toEqual(['berry-dddddddd'])
        expect(picked.launch?.dsh?.ownRoutes?.[0]?.route).toBe('gateway')
        // The gateway away: refused, as any other's.
        expect(companyPlan(c, dshModelValue('berry-dddddddd', 'gpt-x'), 'switch', online('m-company'), { canMountBeside: true })).toEqual({ sourceId: null, ownGateway: false, unavailable: { model: 'gpt-x', reasonCode: 'machine-offline' } })

        // A model of the machine's own route the route itself does not define: run as its own, on the route that lists it now.
        const own = companyPlan(c, dshModelValue('gateway', 'gpt-6.2-astra'), 'switch', allOnline, { canMountBeside: true })
        expect(own).toMatchObject({ sourceId: COMPANY, ownGateway: true })
        expect(own.launch?.dsh?.ownRoutes?.[0]?.models.map((entry) => entry.model.id)).toEqual(['gpt-6.1-sol', 'gpt-6.2-astra'])
        // A switch from the other gateway's route: that route stays mounted for the resume, beside the machine's own.
        const switched = buildModelLaunchPlan({ catalog: c, machineId: 'm-company', agent: 'dsh', model: dshModelValue('gateway', 'gpt-6.2-astra'), wasModel: dshModelValue('berry-dddddddd', 'gpt-x'), online: allOnline, purpose: 'switch', canMountBeside: true })!
        expect(switched.launch?.dsh?.routes.map((route) => route.route)).toEqual(['berry-dddddddd'])
        expect(switched.relay).toEqual({ sources: [GPT, DS, HOME] })

        // The owner unticks that model: it is no longer written into the route, and a pick of it now is refused — never run as something else.
        c.models.find((model) => model.id === 'm_00000022')!.shownInPicker = false
        expect(companyPlan(c, null, 'spawn', allOnline, { canMountBeside: true }).launch?.dsh?.ownRoutes?.[0]?.models.map((entry) => entry.model.id)).toEqual(['gpt-6.1-sol'])
        expect(companyPlan(c, dshModelValue('gateway', 'gpt-6.2-astra'), 'switch', allOnline, { canMountBeside: true })).toEqual({ sourceId: null, ownGateway: false, unavailable: { model: 'gpt-6.2-astra', reasonCode: 'not-mounted' } })
        // A session that is on it keeps it, for the resume.
        c.machines['m-company']!.dsh!.defaultModelId = 'gpt-6.2-astra'
        expect(companyPlan(c, dshModelValue('gateway', 'gpt-6.2-astra'), 'spawn', allOnline, { canMountBeside: true })).toMatchObject({ sourceId: COMPANY, ownGateway: true })
        expect(companyPlan(c, dshModelValue('gateway', 'gpt-6.2-astra'), 'spawn', allOnline, { canMountBeside: true }).launch?.dsh?.ownRoutes?.[0]?.models.map((entry) => entry.model.id)).toEqual(['gpt-6.1-sol', 'gpt-6.2-astra'])
        c.machines['m-company']!.dsh!.defaultModelId = 'deepseek-v4-flash'
        c.models.find((model) => model.id === 'm_00000022')!.shownInPicker = true
    })

    it('lists for dsh on a machine whose own routes are written back beside the catalog\'s: its own fixed route, its own routes with what the owner ticked, a route for every other gateway, then the pointed route\\\'s — every model the owner ticked, on the machine', () => {
        const c = besideCatalog()
        const rows = dshPickerRows(c, 'm-company', allOnline, undefined, true)
        expect(rows.map((row) => [row.modelId, row.name, row.sourceId, row.sourceName, row.available ?? true])).toEqual([
            [dshModelValue('deepseek-official', 'deepseek-v4-flash'), 'deepseek-v4-flash', DS, 'DeepSeek', true],
            [dshModelValue('gateway', 'gpt-6.1-sol'), 'GPT 6.1 Sol', COMPANY, 'Company gateway, gpt models', true],
            [dshModelValue('gateway', 'gpt-6.2-astra'), 'GPT 6.2 Astra', COMPANY, 'Company gateway, gpt models', true],
            [dshModelValue('berry-dddddddd', 'gpt-x'), 'GPT X', GPT, 'GPT gateway', true],
            [dshModelValue('deepseek-official', 'glm-5.4'), 'glm-5.4', HOME, 'Home gateway', true],
            [dshModelValue('deepseek-official', 'glm-5.3-flash'), 'glm-5.3-flash', HOME, 'Home gateway', true],
            [dshModelValue('deepseek-official', 'glm-5.3'), 'GLM-5.3', HOME, 'Home gateway', true],
        ])
        // Every ticked dsh model the machine can use is on the list.
        const ticked = c.models.filter((model) => model.agents.includes('dsh') && model.shownInPicker).map((model) => model.model).sort()
        expect(rows.map((row) => JSON.parse(row.modelId)[1]).sort()).toEqual(ticked)
        // The machine that holds the other gateway's key is away: its model stays listed, greyed, with the reason.
        const away = dshPickerRows(c, 'm-company', online('m-company'), undefined, true)
        expect(away.find((row) => row.modelId === dshModelValue('berry-dddddddd', 'gpt-x'))).toMatchObject({ available: false, unavailableReason: 'machine-offline' })
        expect(away.find((row) => row.modelId === dshModelValue('gateway', 'gpt-6.1-sol'))).toMatchObject({ available: true })
        // The row of the session's own model, on its own route and on a route of the catalog, is the one marked current.
        const onOwn = dshPickerRows(c, 'm-company', allOnline, { model: dshModelValue('gateway', 'gpt-6.2-astra'), modelSourceId: COMPANY, canBeside: true })
        expect(onOwn.filter((row) => row.isCurrent).map((row) => row.modelId)).toEqual([dshModelValue('gateway', 'gpt-6.2-astra')])
        const onGpt = dshPickerRows(c, 'm-company', allOnline, { model: dshModelValue('berry-dddddddd', 'gpt-x'), modelSourceId: GPT, canBeside: true })
        expect(onGpt.filter((row) => row.isCurrent).map((row) => row.modelId)).toEqual([dshModelValue('berry-dddddddd', 'gpt-x')])
        // A session that names the other gateway by an id it had: its route is mounted under that name, and its rows name it so.
        c.sources.find((source) => source.id === GPT)!.dshFormerIds = ['src_99999999']
        const byOldName = dshModelValue('berry-99999999', 'gpt-x')
        expect(companyPlan(c, byOldName, 'spawn', allOnline, { canMountBeside: true }).launch?.dsh?.routes.map((route) => route.route)).toEqual(['berry-99999999'])
        const onOld = dshPickerRows(c, 'm-company', allOnline, { model: byOldName, modelSourceId: GPT, canBeside: true })
        expect(onOld.filter((row) => row.sourceId === GPT).map((row) => [row.modelId, row.isCurrent === true])).toEqual([[byOldName, true]])
        expect(onOld.filter((row) => row.sourceId === COMPANY).map((row) => row.modelId)).toEqual([dshModelValue('gateway', 'gpt-6.1-sol'), dshModelValue('gateway', 'gpt-6.2-astra')])
        // A switch to the gateway's name of now: that route is mounted, and the one the session names stays beside it, for the resume.
        const toNow = companyPlan(c, dshModelValue('berry-dddddddd', 'gpt-x'), 'switch', allOnline, { canMountBeside: true, wasModel: byOldName })!
        expect(toNow).toMatchObject({ sourceId: GPT, ownGateway: false })
        expect(toNow.model).toBeUndefined()
        expect(toNow.launch?.dsh?.routes.map((route) => route.route)).toEqual(['berry-dddddddd', 'berry-99999999'])
        // A session whose process is of an earlier build: the list as before — the machine's own routes only while it is on none of the catalog's.
        const earlier = dshPickerRows(c, 'm-company', allOnline, { model: byOldName, modelSourceId: GPT })
        expect(earlier.some((row) => row.sourceId === COMPANY)).toBe(false)
        expect(earlier.filter((row) => row.isCurrent).map((row) => row.modelId)).toEqual([byOldName])
        expect(dshPickerRows(c, 'm-company', allOnline).some((row) => row.sourceId === GPT)).toBe(false)
    })

    it('writes a dsh route to a gateway reached with the Anthropic protocol at an address ending in `/v1` without that end, and a ticked model nobody defined on a route that asks a reasoning level of every model as its family there was declared', () => {
        const c = catalog()
        const AGY = 'src_41414141'
        const AN = 'src_42424242'
        // A gateway spoken with the Gemini protocol, whose route sets a reasoning level for every model on it; and one reached with the
        // Anthropic protocol at an address a tool that configures every protocol alike wrote with the version segment on the end.
        c.sources.push(source(AGY, 'Gemini gateway', 'https://agy.example.com/v1beta', { dsh: { protocol: 'google-generative-ai', provider: { reasoning: 'high' } } }))
        c.sources.push(source(AN, 'Anthropic at v1', 'https://an.example.com/v1/', { dsh: {} }))
        const hydrogen = { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', reasoningEfforts: { low: 'low', high: 'high' } }
        c.models.push(
            row('m_00000031', AGY, 'gemini-4-hydrogen', ['dsh'], false, { dshModel: hydrogen }),
            // Ticked on the page, defined by no route: one of the hydrogen's family, one of another.
            row('m_00000032', AGY, 'gemini-4-carbon', ['dsh'], true),
            row('m_00000033', AGY, 'codex-auto-review', ['dsh'], true),
            row('m_00000034', AN, 'glm-5.4', ['dsh'], true),
        )
        c.machines['m-agy'] = {
            name: 'Gemini box', collectedAt: 12,
            dsh: {
                status: 'routes', defaultModelId: null,
                ownRoutes: [
                    { routeId: 'agy', displayName: 'Gemini gateway', sourceId: AGY, models: [{ id: 'gemini-4-hydrogen' }], config: { displayName: 'Gemini gateway', apiKeyEnv: 'AGY_KEY', api: 'google-generative-ai', baseURL: 'https://agy.example.com/v1beta', reasoning: 'high', models: [hydrogen] } },
                    { routeId: 'an', displayName: 'Anthropic at v1', sourceId: AN, models: [{ id: 'glm-5.4' }], config: { displayName: 'Anthropic at v1', apiKeyEnv: 'AN_KEY', api: 'anthropic-messages', baseURL: 'https://an.example.com/v1/', models: [{ id: 'glm-5.4' }] } },
                ],
            },
        }
        const onAgy = buildModelLaunchPlan({ catalog: c, machineId: 'm-agy', agent: 'dsh', model: null, online: allOnline, purpose: 'spawn', canMountBeside: true })!
        const written = onAgy.launch?.dsh?.ownRoutes ?? []
        expect(written.map((route) => route.route)).toEqual(['agy', 'an'])
        // Each as the machine has it — the Anthropic-compatible one with the address its SDK asks for (`/v1/messages` is its own to add).
        expect(written[1]!.config).toEqual({ displayName: 'Anthropic at v1', apiKeyEnv: 'AN_KEY', api: 'anthropic-messages', baseURL: 'https://an.example.com' })
        expect(written[0]!.config).toEqual({ displayName: 'Gemini gateway', apiKeyEnv: 'AGY_KEY', api: 'google-generative-ai', baseURL: 'https://agy.example.com/v1beta', reasoning: 'high' })
        // The hydrogen was unticked, so the route lists it no longer; the carbon, which the route's level is asked of too, is written as its
        // family takes levels (the hydrogen's declaration); the one of another family as the plan says and no more.
        expect(written[0]!.models.map((entry) => [entry.model.id, entry.raw])).toEqual([
            ['gemini-4-carbon', { id: 'gemini-4-carbon', reasoningEfforts: { low: 'low', high: 'high' } }],
            ['codex-auto-review', undefined],
        ])
        expect(ModelLaunchPlanSchema.safeParse(onAgy.launch).success).toBe(true)
        // From the machine the hub fills: a route of the catalog for each, the same way.
        const fromHome = buildModelLaunchPlan({ catalog: c, machineId: 'm-home', agent: 'dsh', model: null, online: allOnline, purpose: 'spawn' })!.launch!.dsh!.routes.filter((route) => route.sourceId === AGY || route.sourceId === AN)
        expect(fromHome.map((route) => [route.sourceId, route.baseUrl, route.api ?? 'anthropic-messages', route.provider])).toEqual([
            [AGY, 'https://agy.example.com/v1beta', 'google-generative-ai', { reasoning: 'high' }],
            [AN, 'https://an.example.com', 'anthropic-messages', undefined],
        ])
        expect(fromHome[0]!.rawModels).toEqual({ 'gemini-4-hydrogen': hydrogen, 'gemini-4-carbon': { id: 'gemini-4-carbon', reasoningEfforts: { low: 'low', high: 'high' } } })
        // An address of another protocol keeps its end, and so does a gateway's own record (it is what gateways are told apart by).
        expect(c.sources.find((candidate) => candidate.id === AN)?.baseUrl).toBe('https://an.example.com/v1/')
    })

    it('for a process that takes the machine\'s own routes back beside the catalog\'s, mounts each catalog gateway under the names it had before as well — dsh opens a session on the name it last ran on, which the hub\'s record of its model may have left — after the session\'s own name and the gateway\'s name of now; a process of an earlier build is given no such name', () => {
        const c = catalog()
        const OWN = 'src_61616161'
        const GX = 'src_51515151'
        c.sources.push(source(OWN, 'Own', 'https://own.example.com', { dsh: {} }))
        c.sources.push(source(GX, 'GX', 'https://gx.example.com/v1', { dsh: {}, dshFormerIds: ['src_52525252', 'src_53535353'] }))
        c.models.push(
            row('m_00000040', OWN, 'own-1', ['dsh'], true),
            row('m_00000041', GX, 'gpt-x', ['dsh'], true),
        )
        c.machines['m-gx'] = {
            name: 'GX box', collectedAt: 12,
            dsh: {
                status: 'routes', defaultModelId: null,
                ownRoutes: [{ routeId: 'an', displayName: 'Own', sourceId: OWN, models: [{ id: 'own-1' }], config: { displayName: 'Own', apiKeyEnv: 'OWN_KEY', baseURL: 'https://own.example.com', models: [{ id: 'own-1' }] } }],
            },
        }
        c.machines['m-holder'] = { name: 'Holder', collectedAt: 12, dsh: { status: 'managed', ownSourceId: GX, defaultModelId: null } }
        type Built = ReturnType<typeof buildModelLaunchPlan>
        const ofGx = (built: Built) => (built.launch?.dsh?.routes ?? []).filter((route) => route.sourceId === GX)
        const forSession = (model: string, canMountBeside: boolean): Built => buildModelLaunchPlan({ catalog: c, machineId: 'm-gx', agent: 'dsh', model, online: allOnline, purpose: 'spawn', canMountBeside })!

        // The hub says the gateway's name of now; the session may still be opened by dsh on either of the ones it had.
        const beside = forSession('["berry-51515151","gpt-x"]', true)
        expect(ofGx(beside).map((route) => route.route)).toEqual(['berry-51515151', 'berry-52525252', 'berry-53535353'])
        // Each name says of the gateway what its route of now does.
        expect(ofGx(beside).map((route) => [route.displayName, route.models.map((model) => model.id)])).toEqual([['GX', ['gpt-x']], ['GX', ['gpt-x']], ['GX', ['gpt-x']]])
        expect(ModelLaunchPlanSchema.safeParse(beside.launch).success).toBe(true)
        // A session that names the gateway by a name it had keeps that name, as before, with the other one after it.
        expect(ofGx(forSession('["berry-52525252","gpt-x"]', true)).map((route) => route.route)).toEqual(['berry-52525252', 'berry-53535353'])
        // A process of an earlier build takes no plan that writes the machine's own routes back: the name the session
        // gives, and the names it may have been opened on before (dsh opens it by the last one it ran on).
        expect(ofGx(forSession('["berry-51515151","gpt-x"]', false)).map((route) => route.route)).toEqual(['berry-51515151', 'berry-52525252', 'berry-53535353'])
    })
})
