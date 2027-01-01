import { describe, expect, it } from 'bun:test'
import {
    CATALOG_DSH_KEY_ENV_PATTERN,
    CATALOG_DSH_ROUTE_PATTERN,
    CLAUDE_LAUNCH_ENV_KEY_SET,
    CollectModelSetupRequestSchema,
    CollectModelSetupResponseSchema,
    CollectModelSetupV2ResponseSchema,
    CollectModelSetupV3ResponseSchema,
    DSH_DEFAULT_PROTOCOL,
    dshRouteAddress,
    DSH_PROTOCOLS,
    MODEL_CALL_PREFIX,
    MODEL_CATALOG_READ_VERSION,
    MODEL_RELAY_ACCEPT_ENCODING_HEADER,
    MODEL_RELAY_ACK_TIMEOUT_MS,
    MODEL_RELAY_AUDIT_DAYS,
    MODEL_RELAY_BODY_ENCODING_HEADER,
    MODEL_RELAY_CAPS_HEADER,
    MODEL_RELAY_DATA_IDLE_TIMEOUT_MS,
    MODEL_RELAY_DOWN_COALESCE_MAX_BYTES,
    MODEL_RELAY_DOWN_COALESCE_MS,
    MODEL_RELAY_DOWN_ZSTD_MIN_BYTES,
    MODEL_RELAY_FRAME,
    MODEL_RELAY_MAX_BODY_BYTES,
    MODEL_RELAY_MAX_CALL_MS,
    MODEL_RELAY_MODEL_HEADER,
    MODEL_RELAY_RAW_BYTES_HEADER,
    MODEL_RELAY_REQ_ZSTD_MIN_BYTES,
    MODEL_RELAY_TOKEN_IDLE_MS,
    MODEL_CALL_REASON_CODES,
    ModelCallAuditResponseSchema,
    ModelCallAuditRowSchema,
    ModelCatalogMachineStatusSchema,
    ModelCatalogModelSchema,
    ModelCatalogStatusResponseSchema,
    ModelCatalogSchema,
    ModelCatalogSourceSchema,
    ModelCatalogSourceViewSchema,
    ModelLaunchPlanSchema,
    ProbeModelSourcesRequestSchema,
    ProbeModelSourcesResponseSchema,
    SessionLaunchPlanSchema,
    UpdateModelCatalogSourceRequestSchema,
    catalogKeyEnvName,
    catalogRouteName,
    claudeCatalogValue,
    claudeModelString,
    dshModelValue,
    findInlineSecret,
    isSecretConfigEntry,
    parseClaudeCatalogValue,
    parseDshModelValue,
    parseZstdFrameContentSize,
    sourceIdOfCatalogRoute,
    stripClaude1mSuffix,
} from './modelCatalog'
import { MetadataSchema } from './schemas'
import { CURRENT_MACHINE_CAPABILITIES, MACHINE_CAPABILITIES, REQUIRED_MACHINE_CAPABILITIES } from './runnerCapabilities'
import { RPC_METHODS } from './rpcMethods'

const SOURCE_ID = 'src_1a2b3c4d'
const OTHER_ID = 'src_9f8e7d6c'
const URL_ = 'https://gw.example.com'
/** A made-up key: what a runner of the previous build still sends, and what no schema here may keep. */
const OLD_KEY = 'k-not-a-real-key-0001'

describe('model catalog contract', () => {
    it('names the dsh route and the key variable of a source, and finds the source again', () => {
        expect(catalogRouteName(SOURCE_ID)).toBe('berry-1a2b3c4d')
        expect(CATALOG_DSH_ROUTE_PATTERN.test(catalogRouteName(SOURCE_ID))).toBe(true)
        expect(CATALOG_DSH_ROUTE_PATTERN.test('hapi-1a2b3c4d')).toBe(false)
        expect(catalogKeyEnvName(SOURCE_ID)).toBe('BERRY_DSH_KEY_1a2b3c4d')
        expect(CATALOG_DSH_KEY_ENV_PATTERN.test(catalogKeyEnvName(SOURCE_ID))).toBe(true)
        expect(sourceIdOfCatalogRoute('berry-1a2b3c4d')).toBe(SOURCE_ID)
        expect(sourceIdOfCatalogRoute('berry-1a2b3c4d')).toBe(SOURCE_ID)
        expect(CATALOG_DSH_KEY_ENV_PATTERN.test(catalogKeyEnvName(SOURCE_ID))).toBe(true)
        expect(CATALOG_DSH_KEY_ENV_PATTERN.test('HAPI_DSH_KEY_1a2b3c4d')).toBe(false)
        expect(sourceIdOfCatalogRoute('deepseek-official')).toBeNull()
        expect(sourceIdOfCatalogRoute('berry-1A2B3C4D')).toBeNull()
        expect(sourceIdOfCatalogRoute('berry-1A2B3C4D')).toBeNull()
    })

    it('encodes and decodes the values the pickers hand back', () => {
        const value = dshModelValue('berry-1a2b3c4d', 'glm-5.4')
        expect(value).toBe('["berry-1a2b3c4d","glm-5.4"]')
        expect(parseDshModelValue(value)).toEqual({ route: 'berry-1a2b3c4d', modelId: 'glm-5.4' })
        expect(parseDshModelValue('glm-5.4')).toBeNull()
        expect(parseDshModelValue('["only-one"]')).toBeNull()
        expect(parseDshModelValue('["a","b","c"]')).toBeNull()
        expect(parseDshModelValue('not json')).toBeNull()

        const claude = claudeCatalogValue(SOURCE_ID, 'glm-5.4[1m]')
        expect(claude).toBe('src_1a2b3c4d:glm-5.4[1m]')
        expect(parseClaudeCatalogValue(claude)).toEqual({ sourceId: SOURCE_ID, model: 'glm-5.4[1m]' })
        // What claude lists itself goes through unchanged.
        expect(parseClaudeCatalogValue('opus')).toBeNull()
        expect(parseClaudeCatalogValue('glm-5.4[1m]')).toBeNull()
        expect(parseClaudeCatalogValue('src_1a2b3c4d:')).toBeNull()
    })

    it('builds the string Claude Code is started with, with the source deciding on [1m]', () => {
        expect(stripClaude1mSuffix('glm-5.4[1m]')).toBe('glm-5.4')
        expect(stripClaude1mSuffix('glm-5.4[1M]')).toBe('glm-5.4')
        expect(stripClaude1mSuffix('glm-5.4')).toBe('glm-5.4')
        const source = { id: SOURCE_ID, name: 'gateway-a', baseUrl: URL_, claude: { authEnvName: 'ANTHROPIC_AUTH_TOKEN' as const, context1m: true }, dsh: {}, discoveredAt: null }
        const model = { id: 'm_00000001', sourceId: SOURCE_ID, model: 'glm-5.4', shownInPicker: true, origin: 'machine' as const, agents: ['claude', 'dsh'] as Array<'claude' | 'dsh'> }
        expect(claudeModelString(source, model)).toBe('glm-5.4[1m]')
        expect(claudeModelString({ ...source, claude: { ...source.claude, context1m: false } }, model)).toBe('glm-5.4')
        expect(claudeModelString({ ...source, claude: undefined }, { ...model, claudeModel: 'glm-5.4-thinking' })).toBe('glm-5.4-thinking')
        // Uppercase [1M] stored from a machine config is normalized to lowercase [1m].
        expect(claudeModelString(source, { ...model, claudeModel: 'deepseek-v4-flash-aipm[1M]' })).toBe('deepseek-v4-flash-aipm[1m]')
    })

    it('limits a Claude launch plan to the environment keys the catalog may set', () => {
        expect(CLAUDE_LAUNCH_ENV_KEY_SET.has('ANTHROPIC_BASE_URL')).toBe(true)
        expect(CLAUDE_LAUNCH_ENV_KEY_SET.has('ANTHROPIC_AUTH_TOKEN')).toBe(true)
        expect(CLAUDE_LAUNCH_ENV_KEY_SET.has('ANTHROPIC_DEFAULT_HAIKU_MODEL')).toBe(true)
        expect(CLAUDE_LAUNCH_ENV_KEY_SET.has('CLAUDE_CODE_USE_BEDROCK')).toBe(true)
        expect(CLAUDE_LAUNCH_ENV_KEY_SET.has('PATH')).toBe(false)
        expect(CLAUDE_LAUNCH_ENV_KEY_SET.has('HAPI_API_URL')).toBe(false)
        expect(CLAUDE_LAUNCH_ENV_KEY_SET.size).toBe(21)
    })

    it('keeps no key in a stored gateway, and drops the keys and route tables an earlier version stored', () => {
        const source = ModelCatalogSourceSchema.parse({
            id: SOURCE_ID, name: 'gateway-a', baseUrl: URL_,
            claude: { apiKey: OLD_KEY, keyEdited: true, authEnvName: 'ANTHROPIC_AUTH_TOKEN', context1m: true },
            dsh: { apiKey: OLD_KEY, keyEdited: false, protocol: 'openai-responses', provider: { reasoning: 'high' } },
            discoveredAt: null,
        })
        expect(source.claude).toEqual({ authEnvName: 'ANTHROPIC_AUTH_TOKEN', context1m: true })
        expect(source.dsh).toEqual({ protocol: 'openai-responses', provider: { reasoning: 'high' } })
        expect(JSON.stringify(source)).not.toContain(OLD_KEY)
        // The page shows the stored gateway as it is: there is nothing in it that is a secret.
        expect(ModelCatalogSourceViewSchema).toBe(ModelCatalogSourceSchema)

        const stored = {
            revision: 1,
            updatedAt: 1,
            sources: [{ id: SOURCE_ID, name: 'gateway-a', baseUrl: URL_, claude: { apiKey: OLD_KEY, keyEdited: false, authEnvName: 'ANTHROPIC_AUTH_TOKEN', context1m: true }, dsh: { apiKey: OLD_KEY, keyEdited: true }, discoveredAt: null }],
            models: [{ id: 'm_00000001', sourceId: SOURCE_ID, model: 'glm-5.4', agents: ['claude', 'dsh'], shownInPicker: true, origin: 'machine' }],
            machines: {
                m1: {
                    name: 'work', collectedAt: 1, readWith: 2,
                    claude: { status: 'managed', ownSourceId: SOURCE_ID, seats: { ANTHROPIC_MODEL: 'glm-5.4[1m]' } },
                    dsh: { status: 'routes', defaultModelId: null, ownPiAi: { shadow: { apiKey: OLD_KEY, api: 'anthropic-messages' } }, routeSources: { shadow: SOURCE_ID } },
                },
            },
        }
        const catalog = ModelCatalogSchema.parse(stored)
        expect(JSON.stringify(catalog)).not.toContain(OLD_KEY)
        expect(catalog.machines.m1?.dsh?.ownPiAi).toBeUndefined()
        expect(catalog.machines.m1?.dsh?.routeSources).toBeUndefined()
        // An address with a password in it is not a gateway; neither is another scheme.
        expect(() => ModelCatalogSchema.parse({ ...catalog, sources: [{ ...catalog.sources[0]!, baseUrl: 'https://user:pw@gw.example.com' }] })).toThrow()
        expect(() => ModelCatalogSchema.parse({ ...catalog, sources: [{ ...catalog.sources[0]!, baseUrl: 'ftp://gw.example.com' }] })).toThrow()
        // A model must say which agents can reach it.
        expect(() => ModelCatalogSchema.parse({ ...catalog, models: [{ ...catalog.models[0]!, agents: [] }] })).toThrow()
        expect(() => ModelCatalogSchema.parse({ ...catalog, sources: [{ ...catalog.sources[0]!, dsh: { protocol: 'grpc' } }] })).toThrow()
    })

    it('keeps of a machine, per agent, the gateway it holds a key for and of its dsh routes only names and models', () => {
        const machine = {
            name: 'work', collectedAt: 1, readWith: MODEL_CATALOG_READ_VERSION,
            claude: { status: 'managed', ownSourceId: SOURCE_ID, seats: {} },
            dsh: {
                status: 'routes', defaultModelId: null,
                ownRoutes: [
                    { routeId: 'gwB', displayName: 'Gateway B', sourceId: SOURCE_ID, models: [{ id: 'sonnet-x', name: 'Sonnet X' }] },
                    { routeId: 'proxy', displayName: 'A proxy here', models: [{ id: 'local-m-1' }] },
                ],
            },
        }
        const catalog = ModelCatalogSchema.parse({ revision: 1, updatedAt: 1, sources: [{ id: SOURCE_ID, name: 'gateway-a', baseUrl: URL_, discoveredAt: null }], models: [], machines: { m1: machine } })
        expect(catalog.machines.m1?.dsh?.ownRoutes).toEqual(machine.dsh.ownRoutes)
        expect(MODEL_CATALOG_READ_VERSION).toBe(3)
        // A route's configuration is never a part of the record: not its key, not the name of the variable one lives in.
        for (const extra of [{ apiKey: OLD_KEY }, { apiKeyEnv: 'SHADOW_KEY' }, { api: 'anthropic-messages' }, { baseURL: URL_ }]) {
            expect(() => ModelCatalogSchema.parse({ ...catalog, machines: { m1: { ...machine, dsh: { ...machine.dsh, ownRoutes: [{ ...machine.dsh.ownRoutes[0], ...extra }] } } } })).toThrow()
        }
        expect(() => ModelCatalogSchema.parse({ ...catalog, machines: { m1: { ...machine, dsh: { ...machine.dsh, ownRoutes: [{ ...machine.dsh.ownRoutes[0], sourceId: 'not-a-source' }] } } } })).toThrow()
        expect(() => ModelCatalogSchema.parse({ ...catalog, machines: { m1: { ...machine, claude: { ...machine.claude, ownSourceId: 'nope' } } } })).toThrow()
    })

    it('asks for the keyless shape of a read only as `shape: 2`, and names no key in a probe', () => {
        expect(CollectModelSetupRequestSchema.parse({ agents: ['claude'], shape: 2 })).toEqual({ agents: ['claude'], shape: 2 })
        expect(CollectModelSetupRequestSchema.parse({})).toEqual({})
        expect(CollectModelSetupRequestSchema.safeParse({ shape: 1 }).success).toBe(false)
        expect(CollectModelSetupRequestSchema.safeParse({ claudeKey: OLD_KEY }).success).toBe(false)

        const probe = { sources: [{ id: SOURCE_ID, baseUrl: `${URL_}/v1`, protocol: 'openai-responses', probeModel: 'gpt-x' }] }
        expect(ProbeModelSourcesRequestSchema.parse(probe)).toEqual(probe)
        expect(() => ProbeModelSourcesRequestSchema.parse({ sources: [{ ...probe.sources[0], protocol: 'grpc' }] })).toThrow()
        // The request names a gateway and how to ask it; the key stays on the machine that tries it.
        expect(() => ProbeModelSourcesRequestSchema.parse({ sources: [{ ...probe.sources[0], claudeKey: OLD_KEY }] })).toThrow()
        expect(() => ProbeModelSourcesRequestSchema.parse({ sources: [{ ...probe.sources[0], dshKey: OLD_KEY }] })).toThrow()
    })

    it('reads the keyless answer of a runner of this build, strictly: a key is a yes or no, a route carries no key and no key variable', () => {
        const report = {
            claude: { status: 'managed', baseUrl: URL_, authEnvName: 'ANTHROPIC_AUTH_TOKEN', hasKey: true, seats: { ANTHROPIC_MODEL: 'glm-5.4[1m]' }, models: [{ value: 'opus', displayName: 'glm-5.4' }] },
            dsh: {
                status: 'routes', baseUrl: null, hasKey: false, defaultModelId: null, models: [],
                routes: [{
                    routeId: 'gwA', displayName: 'Gateway A', api: 'openai-responses', baseUrl: `${URL_}/v1`, provider: { reasoning: 'high' },
                    models: [{ id: 'gpt-x', name: 'GPT X', maxTokens: 128000 }], hasKey: true, machineLocal: false,
                }],
            },
        }
        expect(CollectModelSetupV2ResponseSchema.parse(report)).toEqual(report)
        expect(() => CollectModelSetupV2ResponseSchema.parse({ ...report, extra: true })).toThrow()
        // Whether there is a key is said; what it is has no place.
        expect(() => CollectModelSetupV2ResponseSchema.parse({ ...report, claude: { ...report.claude, apiKey: OLD_KEY } })).toThrow()
        expect(() => CollectModelSetupV2ResponseSchema.parse({ dsh: { ...report.dsh, apiKey: OLD_KEY } })).toThrow()
        expect(CollectModelSetupV2ResponseSchema.safeParse({ ...report, claude: { ...report.claude, hasKey: undefined } }).success).toBe(false)
        const route = report.dsh.routes[0]
        for (const extra of [{ apiKey: OLD_KEY }, { apiKeyEnv: 'GW_A_DSH_KEY' }, { machineLocal: undefined }, { hasKey: undefined }]) {
            expect(CollectModelSetupV2ResponseSchema.safeParse({ dsh: { ...report.dsh, routes: [{ ...route, ...extra }] } }).success).toBe(false)
        }
        // A model definition is plain data here too: a credential written into one is a field like any other, kept or refused by the hub, not by this schema.
        expect(CollectModelSetupV2ResponseSchema.parse({ dsh: { ...report.dsh, routes: [{ ...route, models: [{ id: 'a', apiKey: OLD_KEY }] }] } })).toBeInstanceOf(Object)
    })

    it('still reads the answer of a runner of the previous build, which carries key values; each shape refuses the other', () => {
        const old = {
            claude: { status: 'managed', baseUrl: URL_, authEnvName: 'ANTHROPIC_AUTH_TOKEN', apiKey: OLD_KEY, seats: { ANTHROPIC_MODEL: 'glm-5.4[1m]' } },
            dsh: { status: 'unconfigured', baseUrl: null, apiKey: null, defaultModelId: null, models: [] },
        }
        expect(CollectModelSetupResponseSchema.parse(old)).toEqual(old)
        expect(() => CollectModelSetupResponseSchema.parse({ ...old, extra: true })).toThrow()
        // The two shapes are told apart by what they say about a key.
        expect(CollectModelSetupResponseSchema.safeParse({ ...old, claude: { ...old.claude, hasKey: true } }).success).toBe(false)
        expect(CollectModelSetupV2ResponseSchema.safeParse(old).success).toBe(false)
    })

    it('reads probe answers strictly, with room for a gateway to say it was not tried', () => {
        const probes = { results: [{ id: SOURCE_ID, claude: { state: 'reachable', reasonCode: 'ok', httpStatus: 200, latencyMs: 12, listedModelIds: ['a', 'b'] }, dsh: { state: 'skipped', reasonCode: 'no-key' } }] }
        expect(ProbeModelSourcesResponseSchema.parse(probes)).toEqual(probes)
        expect(() => ProbeModelSourcesResponseSchema.parse({ results: [{ ...probes.results[0]!, claude: { state: 'reachable', reasonCode: 'ok', apiKey: OLD_KEY } }] })).toThrow()
    })

    it('carries no key in the plan the hub gives a runner: a gateway is named, and whether this machine holds its key', () => {
        const plan = {
            catalogRevision: 3,
            claude: { sourceId: SOURCE_ID, baseUrl: URL_, env: { ANTHROPIC_MODEL: 'glm-5.4[1m]', ANTHROPIC_API_KEY: '' }, keyHere: false },
            dsh: {
                own: { config: { maxTokens: 256000 }, models: [{ id: 'glm-5.3', name: 'GLM 5.3' }] },
                routes: [{
                    route: 'berry-1a2b3c4d', displayName: 'home', sourceId: SOURCE_ID, baseUrl: URL_, apiKeyEnv: 'BERRY_DSH_KEY_1a2b3c4d',
                    api: 'openai-responses', provider: { reasoning: 'high' },
                    models: [{ id: 'gpt-x' }], rawModels: { 'gpt-x': { id: 'gpt-x', name: 'GPT X', maxTokens: 128000 } },
                    keyHere: true,
                }],
            },
            relay: { token: 'a-session-token-of-32-chars', sources: [OTHER_ID] },
        }
        expect(ModelLaunchPlanSchema.parse(plan)).toEqual(plan)
        // A route's key variable is always the one the catalog names for its source, and a route is a catalog route.
        expect(() => ModelLaunchPlanSchema.parse({ ...plan, dsh: { ...plan.dsh, routes: [{ ...plan.dsh.routes[0], apiKeyEnv: 'DEEPSEEK_API_KEY' }] } })).toThrow()
        expect(() => ModelLaunchPlanSchema.parse({ ...plan, dsh: { ...plan.dsh, routes: [{ ...plan.dsh.routes[0], route: 'deepseek-official' }] } })).toThrow()
        expect(() => ModelLaunchPlanSchema.parse({ ...plan, dsh: { ...plan.dsh, routes: [{ ...plan.dsh.routes[0], api: 'grpc' }] } })).toThrow()
        // No key value, and no "framed" mark: that one is for the wrapper, not the runner.
        expect(() => ModelLaunchPlanSchema.parse({ ...plan, dsh: { ...plan.dsh, routes: [{ ...plan.dsh.routes[0], apiKey: OLD_KEY }] } })).toThrow()
        expect(() => ModelLaunchPlanSchema.parse({ ...plan, claude: { ...plan.claude, framed: true } })).toThrow()
        expect(() => ModelLaunchPlanSchema.parse({ ...plan, dsh: { ...plan.dsh, routes: [{ ...plan.dsh.routes[0], framed: true }] } })).toThrow()
        // The address, the env and `keyHere` are all said; the token is at least 16 characters and good for at least one gateway.
        const { baseUrl: _baseUrl, ...claudeWithoutAddress } = plan.claude
        expect(ModelLaunchPlanSchema.safeParse({ ...plan, claude: claudeWithoutAddress }).success).toBe(false)
        const { keyHere: _keyHere, ...claudeWithoutKeyHere } = plan.claude
        expect(ModelLaunchPlanSchema.safeParse({ ...plan, claude: claudeWithoutKeyHere }).success).toBe(false)
        expect(ModelLaunchPlanSchema.safeParse({ ...plan, relay: { token: 'short', sources: [OTHER_ID] } }).success).toBe(false)
        expect(ModelLaunchPlanSchema.safeParse({ ...plan, relay: { token: plan.relay.token, sources: [] } }).success).toBe(false)
        expect(ModelLaunchPlanSchema.safeParse({ ...plan, relay: { token: plan.relay.token, sources: ['nope'] } }).success).toBe(false)
    })

    it('gives the wrapper process the previous shape, with the key in the place of each gateway and a "framed" mark where that key is a session token', () => {
        const session = {
            catalogRevision: 3,
            claude: { sourceId: SOURCE_ID, env: { ANTHROPIC_BASE_URL: 'https://hub.example.com/cli', ANTHROPIC_AUTH_TOKEN: 'a-session-token', ANTHROPIC_MODEL: 'glm-5.4[1m]' }, framed: true },
            dsh: { routes: [{ route: 'berry-1a2b3c4d', displayName: 'home', baseUrl: 'https://hub.example.com/cli', apiKeyEnv: 'BERRY_DSH_KEY_1a2b3c4d', apiKey: 'a-session-token', models: [{ id: 'glm-5.4', name: 'GLM 5.4' }], framed: true }] },
        }
        expect(SessionLaunchPlanSchema.parse(session)).toEqual(session)
        // Without the mark: a gateway the machine holds the key of, started the way it always was.
        expect(() => SessionLaunchPlanSchema.parse({ catalogRevision: 3, claude: { sourceId: SOURCE_ID, env: { ANTHROPIC_BASE_URL: URL_, ANTHROPIC_AUTH_TOKEN: 'k', ANTHROPIC_API_KEY: '', CLAUDE_CODE_USE_BEDROCK: '' } } })).not.toThrow()
        expect(() => SessionLaunchPlanSchema.parse({ ...session, claude: { ...session.claude, framed: false } })).toThrow()
        expect(() => SessionLaunchPlanSchema.parse({ ...session, dsh: { routes: [{ ...session.dsh.routes[0], route: 'deepseek-official' }] } })).toThrow()
        expect(SessionLaunchPlanSchema.safeParse({ catalogRevision: 3, dsh: { routes: [{ ...session.dsh.routes[0], apiKey: undefined }] } }).success).toBe(false)
    })

    it('says on the page which gateways a machine holds a key for, takes no key in a change, and shows the record of calls', () => {
        const row = { machineId: 'm1', name: 'Home', online: true, capable: true, collectedAt: 1, lastReadError: null, relayConnected: false, claude: { status: 'managed' }, dsh: { status: 'old-runner' }, reachability: {}, holds: { claude: SOURCE_ID, dsh: [SOURCE_ID, OTHER_ID] } }
        expect(ModelCatalogMachineStatusSchema.parse(row)).toEqual(row)
        // A machine the hub no longer lists is marked so, and a read that failed says when and why.
        expect(ModelCatalogMachineStatusSchema.parse({ ...row, gone: true, lastReadError: { at: 1, code: 'timeout' } })).toMatchObject({ gone: true, lastReadError: { at: 1, code: 'timeout' } })
        // The whole status says whether the catalog is served at all, and whether one was set aside as unreadable.
        expect(ModelCatalogStatusResponseSchema.safeParse({ disabled: false, broken: null, unreadable: false, catalog: null, machines: [row] }).success).toBe(true)
        expect(ModelCatalogStatusResponseSchema.safeParse({ disabled: false, catalog: null, machines: [row] }).success).toBe(false)
        expect(ModelCatalogMachineStatusSchema.safeParse({ ...row, holds: { claude: SOURCE_ID, dsh: ['nope'] } }).success).toBe(false)
        expect(ModelCatalogMachineStatusSchema.safeParse({ machineId: 'm1', name: 'Home', online: true, capable: true, collectedAt: null, claude: { status: 'not-collected' }, dsh: { status: 'not-collected' }, reachability: {} }).success).toBe(false)

        expect(UpdateModelCatalogSourceRequestSchema.parse({ name: 'Mine', fastModel: null, context1m: true })).toEqual({ name: 'Mine', fastModel: null, context1m: true })
        // A source can be pinned to one machine's relay, read back in the view and cleared on update.
        expect(ModelCatalogSourceSchema.parse({ id: SOURCE_ID, name: 'gateway-a', baseUrl: URL_, relayMachineId: 'host-b', discoveredAt: null }).relayMachineId).toBe('host-b')
        expect(UpdateModelCatalogSourceRequestSchema.parse({ relayMachineId: 'host-b' })).toEqual({ relayMachineId: 'host-b' })
        expect(UpdateModelCatalogSourceRequestSchema.parse({ relayMachineId: null })).toEqual({ relayMachineId: null })
        expect(UpdateModelCatalogSourceRequestSchema.parse({ relayMachineId: '' })).toEqual({ relayMachineId: null })
        // A gateway is moved to another address with `baseUrl`.
        expect(UpdateModelCatalogSourceRequestSchema.parse({ baseUrl: 'https://moved.example.com/v1' })).toEqual({ baseUrl: 'https://moved.example.com/v1' })
        expect(UpdateModelCatalogSourceRequestSchema.safeParse({}).success).toBe(true)
        expect(UpdateModelCatalogSourceRequestSchema.safeParse({ claudeKey: OLD_KEY }).success).toBe(false)
        expect(UpdateModelCatalogSourceRequestSchema.safeParse({ dshKey: OLD_KEY }).success).toBe(false)

        const call = { at: 1, sessionId: 's1', caller: 'm1', provider: 'm2', gateway: SOURCE_ID, model: 'glm-5.4', end: 'ok', reason: null, bytesIn: 10, bytesOut: 20, ms: 5 }
        expect(ModelCallAuditRowSchema.parse(call)).toEqual(call)
        expect(ModelCallAuditRowSchema.safeParse({ ...call, token: 'a-session-token' }).success).toBe(false)
        expect(ModelCallAuditRowSchema.safeParse({ ...call, end: 'done' }).success).toBe(false)
        const refused = { ...call, sessionId: null, caller: null, provider: null, model: null, end: 'refused', reason: 'no session token', bytesIn: 0, bytesOut: 0, ms: 0 }
        expect(ModelCallAuditResponseSchema.parse({ retainedDays: MODEL_RELAY_AUDIT_DAYS, calls: [call, refused] })).toEqual({ retainedDays: MODEL_RELAY_AUDIT_DAYS, calls: [call, refused] })
        expect(ModelCallAuditResponseSchema.safeParse({ retainedDays: 7, calls: Array.from({ length: 501 }, () => call) }).success).toBe(false)
        // Why a call ended as it did, as a code for the page to word itself; and what the gateway answered. Rows kept before these were kept have neither.
        const coded = { ...refused, reasonCode: 'holder-offline', status: null }
        expect(ModelCallAuditRowSchema.parse(coded)).toEqual(coded)
        expect(ModelCallAuditRowSchema.parse({ ...call, reasonCode: null, status: 401 })).toEqual({ ...call, reasonCode: null, status: 401 })
        expect(ModelCallAuditRowSchema.safeParse({ ...call, reasonCode: 'a key, by mistake', status: 401 }).success).toBe(false)
        expect(ModelCallAuditRowSchema.safeParse({ ...call, status: 42 }).success).toBe(false)
        expect(ModelCallAuditRowSchema.safeParse({ ...call, status: '200' }).success).toBe(false)
        expect(new Set(MODEL_CALL_REASON_CODES).size).toBe(MODEL_CALL_REASON_CODES.length)
        expect(MODEL_CALL_REASON_CODES).toContain('holder-offline')
        expect(MODEL_CALL_REASON_CODES.every((code) => /^[a-z0-9-]+$/.test(code))).toBe(true)
        expect(ModelCallAuditResponseSchema.safeParse({ retainedDays: 7, calls: [call, refused, coded] }).success).toBe(true)
    })

    it('names the entry a session calls, the frames of its answer, and the limits of a call', () => {
        expect(MODEL_CALL_PREFIX).toBe('/cli/model-call/')
        expect(MODEL_RELAY_FRAME).toEqual({ HEAD: 1, DATA: 2, KEEP_ALIVE: 3, END: 4, ERROR: 5, DATA_ZSTD: 6 })
        expect(MODEL_RELAY_BODY_ENCODING_HEADER).toBe('x-berry-relay-body-encoding')
        expect(MODEL_RELAY_RAW_BYTES_HEADER).toBe('x-berry-relay-raw-bytes')
        expect(MODEL_RELAY_MODEL_HEADER).toBe('x-berry-relay-model')
        expect(MODEL_RELAY_CAPS_HEADER).toBe('x-berry-relay-caps')
        expect(MODEL_RELAY_ACCEPT_ENCODING_HEADER).toBe('x-berry-relay-accept-encoding')
        expect(MODEL_RELAY_REQ_ZSTD_MIN_BYTES).toBe(4 * 1024)
        expect(MODEL_RELAY_DOWN_COALESCE_MS).toBe(20)
        expect(MODEL_RELAY_DOWN_COALESCE_MAX_BYTES).toBe(4 * 1024)
        expect(MODEL_RELAY_DOWN_ZSTD_MIN_BYTES).toBe(1024)
        expect(MODEL_RELAY_MAX_CALL_MS).toBe(30 * 60_000)
        expect(MODEL_RELAY_TOKEN_IDLE_MS).toBe(12 * 60 * 60_000)
        expect(MODEL_RELAY_MAX_BODY_BYTES).toBe(32 * 1024 * 1024)
        expect(MODEL_RELAY_ACK_TIMEOUT_MS).toBe(30_000)
        // Five minutes: the longest a gateway's answer may say nothing once it began. The hub's and the runner's watches on a silent stream are each moved by this many milliseconds in their own tests.
        expect(MODEL_RELAY_DATA_IDLE_TIMEOUT_MS).toBe(5 * 60_000)
        expect(MODEL_RELAY_AUDIT_DAYS).toBe(7)
    })

    it('accepts optional zstd compression audit metadata on ModelCallAuditRowSchema', () => {
        const compressed = {
            at: 1,
            sessionId: 's1',
            caller: 'm1',
            provider: 'm2',
            gateway: SOURCE_ID,
            model: 'glm-5.4',
            end: 'ok',
            reason: null,
            bytesIn: 65_536,
            bytesOut: 4_096,
            ms: 12,
            reqEncoding: 'zstd',
            wireBytesIn: 1_234,
            downCompressed: true,
        }
        expect(ModelCallAuditRowSchema.parse(compressed)).toEqual(compressed)
        expect(ModelCallAuditRowSchema.safeParse({ ...compressed, reqEncoding: 'gzip' }).success).toBe(false)
        expect(ModelCallAuditRowSchema.safeParse({ ...compressed, wireBytesIn: -1 }).success).toBe(false)
    })

    it('parses RFC 8878 zstd Frame_Content_Size headers accurately for Zip-Bomb pre-rejection', () => {
        // Real Bun.zstdCompressSync outputs across 1-byte, 2-byte, and 4-byte FCS boundaries.
        for (const size of [0, 1, 100, 255, 256, 6_000, 65_791, 65_792, 100_000]) {
            const raw = new Uint8Array(size)
            for (let i = 0; i < size; i += 1) raw[i] = i & 0xff
            const compressed = Bun.zstdCompressSync(raw, { level: 1 })
            expect(parseZstdFrameContentSize(compressed)).toEqual({ valid: true, contentSize: size })
        }

        // Subarray with non-zero byteOffset must parse accurately.
        const big = Bun.zstdCompressSync(new Uint8Array(70_000), { level: 1 })
        const padded = new Uint8Array(big.byteLength + 17)
        padded.set(big, 11)
        expect(parseZstdFrameContentSize(padded.subarray(11, 11 + big.byteLength))).toEqual({ valid: true, contentSize: 70_000 })

        // Unknown FCS (fcsFlag = 0, singleSegment = 0 -> 1-byte Window_Descriptor, 0-byte FCS).
        expect(parseZstdFrameContentSize(new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x58]))).toEqual({ valid: true, contentSize: null })

        // 8-byte FCS (fcsFlag = 3, singleSegment = 1, dictIdFlag = 0) declaring 64 MiB (Zip-Bomb > 32 MiB).
        const bomb64 = new Uint8Array(13)
        bomb64.set([0x28, 0xb5, 0x2f, 0xfd, 0xe0], 0)
        new DataView(bomb64.buffer).setUint32(5, 64 * 1024 * 1024, true)
        new DataView(bomb64.buffer).setUint32(9, 0, true)
        expect(parseZstdFrameContentSize(bomb64)).toEqual({ valid: true, contentSize: 64 * 1024 * 1024 })

        // 8-byte FCS exceeding Number.MAX_SAFE_INTEGER returns Infinity (always fails finite cap check).
        const bombHuge = new Uint8Array(13)
        bombHuge.set([0x28, 0xb5, 0x2f, 0xfd, 0xe0], 0)
        new DataView(bombHuge.buffer).setUint32(5, 0xffffffff, true)
        new DataView(bombHuge.buffer).setUint32(9, 0x00200000, true)
        expect(parseZstdFrameContentSize(bombHuge)).toEqual({ valid: true, contentSize: Number.POSITIVE_INFINITY })

        // Dict ID (4 bytes) + Window Descriptor (1 byte) + 2-byte FCS (val + 256).
        const withDict = new Uint8Array(12)
        withDict.set([0x28, 0xb5, 0x2f, 0xfd, 0x43, 0x00, 1, 2, 3, 4], 0)
        new DataView(withDict.buffer).setUint16(10, 500, true)
        expect(parseZstdFrameContentSize(withDict)).toEqual({ valid: true, contentSize: 756 })

        // Invalid frames: too short, wrong magic, reserved bit set, truncated header.
        expect(parseZstdFrameContentSize(new Uint8Array([0x28, 0xb5, 0x2f]))).toEqual({ valid: false, contentSize: null })
        expect(parseZstdFrameContentSize(new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0x00]))).toEqual({ valid: false, contentSize: null })
        expect(parseZstdFrameContentSize(new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x28, 0x01]))).toEqual({ valid: false, contentSize: null })
        expect(parseZstdFrameContentSize(new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0xa0, 0x01, 0x02]))).toEqual({ valid: false, contentSize: null })
    })

    it('is advertised by this CLI generation as a machine capability that is not required, under the name of the relay', () => {
        expect(MACHINE_CAPABILITIES.ModelCatalog).toBe(RPC_METHODS.CollectModelSetup)
        expect(MACHINE_CAPABILITIES.ModelRelay).toBe('model-relay')
        expect(CURRENT_MACHINE_CAPABILITIES).toContain(MACHINE_CAPABILITIES.ModelRelay)
        expect(REQUIRED_MACHINE_CAPABILITIES).not.toContain(MACHINE_CAPABILITIES.ModelRelay)
        // The capability of the design that was not taken is gone.
        expect('ModelCatalogRoutes' in MACHINE_CAPABILITIES).toBe(false)
        // The one that writes the machine's own dsh routes back beside the catalog's: advertised by this generation, required of none.
        expect(MACHINE_CAPABILITIES.ModelCatalogBesideOwnRoutes).toBe('model-catalog-beside-own-routes')
        expect(CURRENT_MACHINE_CAPABILITIES).toContain(MACHINE_CAPABILITIES.ModelCatalogBesideOwnRoutes)
        expect(REQUIRED_MACHINE_CAPABILITIES).not.toContain(MACHINE_CAPABILITIES.ModelCatalogBesideOwnRoutes)
        // A plan may name the machine's own routes to write back: the name of a route is the machine's own, never one the hub gives its routes.
        expect(ModelLaunchPlanSchema.safeParse({ catalogRevision: 1, dsh: { routes: [], ownRoutes: [{ route: 'gateway', config: { apiKeyEnv: 'A_KEY' }, models: [{ model: { id: 'm' }, raw: { id: 'm' } }] }] } }).success).toBe(true)
        expect(ModelLaunchPlanSchema.safeParse({ catalogRevision: 1, dsh: { routes: [], ownRoutes: [{ route: 'berry-aaaaaaaa', config: {}, models: [] }] } }).success).toBe(false)
        expect(ModelLaunchPlanSchema.safeParse({ catalogRevision: 1, dsh: { routes: [], ownRoutes: [{ route: 'gateway', config: {}, models: [{ model: { id: 'm' }, extra: true }] }] } }).success).toBe(false)
        // The read of shape 3 takes each route whole; a route reduced as in shape 2 is not one of it.
        expect(CollectModelSetupRequestSchema.safeParse({ shape: 3 }).success).toBe(true)
        expect(CollectModelSetupRequestSchema.safeParse({ shape: 4 }).success).toBe(false)
        expect(CollectModelSetupV3ResponseSchema.safeParse({ dsh: { status: 'routes', baseUrl: null, hasKey: false, defaultModelId: null, models: [], routes: [{ routeId: 'gateway', displayName: 'A', config: { apiKeyEnv: 'A_KEY' }, hasKey: true, machineLocal: false }] } }).success).toBe(true)
        expect(CollectModelSetupV3ResponseSchema.safeParse({ dsh: { status: 'routes', baseUrl: null, hasKey: false, defaultModelId: null, models: [], routes: [{ routeId: 'gateway', displayName: 'A', api: 'a', models: [], hasKey: true, machineLocal: false }] } }).success).toBe(false)
        // The wrapper says of a session that its proxy can talk to the hub's entry; what it said under the old name is not kept.
        const metadata = MetadataSchema.parse({ path: '/tmp', host: 'h', capabilities: { modelRelay: true, modelCatalogLaunch: true, modelCatalogRoutes: true } })
        expect(metadata.capabilities).toEqual({ modelRelay: true, modelCatalogLaunch: true, modelCatalogRoutes: true })
    })

    it('reads the dsh routes of a machine with every protocol, and tells the wire protocols apart', () => {
        expect(DSH_PROTOCOLS).toEqual(['anthropic-messages', 'openai-responses', 'openai-completions', 'google-generative-ai'])
        expect(DSH_DEFAULT_PROTOCOL).toBe('anthropic-messages')
        const route = { api: 'anthropic-messages', baseURL: URL_, apiKeyEnv: 'SHADOW_KEY', models: [{ id: 'm1', name: 'M1', contextWindow: 200000, reasoningEfforts: { off: null, high: 'high' } }] }
        const report = { dsh: { status: 'routes', baseUrl: null, apiKey: null, defaultModelId: null, models: [], piAi: { providers: { shadow: route }, keys: { shadow: { apiKey: OLD_KEY, machineLocal: false } } } } }
        // An older runner's answer is taken as it is, whatever else the route says.
        expect(CollectModelSetupResponseSchema.parse(report)).toEqual(report)
        expect(CollectModelSetupResponseSchema.safeParse({ ...report, setupFingerprint: 'ab'.repeat(32) }).success).toBe(false)
        // A route's key is reported as a value with a flag, never as a bare string.
        expect(CollectModelSetupResponseSchema.safeParse({ dsh: { ...report.dsh, piAi: { providers: { shadow: route }, keys: { shadow: OLD_KEY } } } }).success).toBe(false)
        expect(CollectModelSetupResponseSchema.safeParse({ dsh: { ...report.dsh, piAi: { providers: { shadow: route }, keys: { shadow: { apiKey: OLD_KEY } } } } }).success).toBe(false)
    })

    it('finds a credential written into plain configuration, and nothing that only looks like one', () => {
        // The runner and the hub ask this of a machine's dsh routes; a route with one in it is repeated by neither.
        expect(findInlineSecret({ apiKeyEnv: 'GW_DSH_KEY', maxTokens: 8192, models: [{ id: 'm', apiKey: 'sk-written-into-it' }] })).toBe('models.apiKey')
        expect(findInlineSecret({ r: { models: [{ id: 'm', headers: { Authorization: 'Bearer sk-written-into-it' } }] } })).toBe('r.models.headers.Authorization')
        expect(findInlineSecret({ token: null })).toBe('token')
        // A name that only says where a key lives, a number under a secret-looking name, and plain settings are not credentials.
        expect(findInlineSecret({ apiKeyEnv: 'GW_DSH_KEY', maxTokens: 8192, token: 4096, models: [{ id: 'm', input: ['text', 'image'], reasoningEfforts: { off: null, high: 'high' } }], compat: { thinkingFormat: 'qwen' } })).toBeNull()
        expect(isSecretConfigEntry('maxTokens', 8192)).toBe(false)
        expect(isSecretConfigEntry('apiKeyEnv', 'GW_DSH_KEY')).toBe(false)
        expect(isSecretConfigEntry('apiKey', 'k')).toBe(true)
        expect(MODEL_CATALOG_READ_VERSION).toBe(3)
    })
})

describe('dshRouteAddress', () => {
    it('takes the version segment off an Anthropic-compatible address only, which the SDK adds itself', () => {
        // The tool that wrote it configures every protocol alike; the Anthropic SDK asks for `/v1/messages` itself.
        expect(dshRouteAddress('https://gw.example.com/v1', 'anthropic-messages')).toBe('https://gw.example.com')
        expect(dshRouteAddress('https://gw.example.com/v1/', 'anthropic-messages')).toBe('https://gw.example.com')
        expect(dshRouteAddress('https://gw.example.com', 'anthropic-messages')).toBe('https://gw.example.com')
        // The protocol a route does not name is the machine's own: the Anthropic one.
        expect(dshRouteAddress('https://gw.example.com/v1', undefined)).toBe('https://gw.example.com')
        // Every other protocol's SDK adds its own path after the address as written: a version segment on it is the
        // gateway's own (an OpenAI-compatible base ends in `/v1`, a Google one in `/v1beta`) and stays.
        for (const protocol of ['openai-responses', 'openai-completions', 'google-generative-ai'] as const) {
            expect(dshRouteAddress('https://gw.example.com/v1', protocol)).toBe('https://gw.example.com/v1')
            expect(dshRouteAddress('https://gw.example.com/v1beta', protocol)).toBe('https://gw.example.com/v1beta')
        }
    })
})


describe('three-agent catalog rows (codex facet, relayMachineId)', () => {
    it('parses a source shared by claude, dsh and codex with its relay machine', () => {
        const source = {
            id: 'src_1234abcd',
            name: 'Agent Runtime 引擎（主机 B）',
            baseUrl: 'http://127.0.0.1:18790',
            relayMachineId: 'machine-company',
            claude: { authEnvName: 'ANTHROPIC_AUTH_TOKEN', context1m: false },
            dsh: { protocol: 'anthropic-messages' },
            codex: { protocol: 'openai-responses' },
            discoveredAt: 1,
        }
        expect(ModelCatalogSourceSchema.parse(source)).toMatchObject({
            relayMachineId: 'machine-company',
            codex: { protocol: 'openai-responses' },
        })
        const model = {
            id: 'm_1234abcd',
            sourceId: 'src_1234abcd',
            model: 'gemini-4-neon',
            agents: ['claude', 'dsh', 'codex'],
            shownInPicker: true,
            origin: 'manual',
        }
        expect(ModelCatalogModelSchema.parse(model).agents).toEqual(['claude', 'dsh', 'codex'])
        expect(ModelCatalogModelSchema.safeParse({ ...model, agents: ['claude', 'dsh', 'codex', 'nope'] }).success).toBe(false)
    })

    it('accepts a machine answer whose codex view is absent or present', () => {
        const base = {
            machineId: 'm1', name: 'Home', online: true, capable: true, collectedAt: 1,
            lastReadError: null, relayConnected: true,
            claude: { status: 'managed' }, dsh: { status: 'managed' },
            reachability: { src_1234abcd: { claude: { state: 'reachable', reasonCode: 'ok' }, dsh: { state: 'reachable', reasonCode: 'ok' }, checkedAt: 1 } },
            holds: { claude: null, dsh: [] },
        }
        expect(ModelCatalogMachineStatusSchema.safeParse(base).success).toBe(true)
        const withCodex = {
            ...base,
            codex: { status: 'managed' },
            reachability: {
                src_1234abcd: {
                    claude: { state: 'reachable', reasonCode: 'ok' },
                    dsh: { state: 'reachable', reasonCode: 'ok' },
                    codex: { state: 'reachable', reasonCode: 'ok' },
                    checkedAt: 1,
                },
            },
        }
        expect(ModelCatalogMachineStatusSchema.safeParse(withCodex).success).toBe(true)
    })
})
