import { describe, expect, it, vi } from 'vitest'
import { SessionLaunchPlanSchema, type ModelLaunchPlan } from '@berry/protocol/modelCatalog'
import { LaunchNotResolvableError, isLaunchPlan, resolveModelLaunch, type ClaudeKeyOnThisMachine } from './launchResolution'

/** The hub's entry, as the runner hands it over (`BERRY_HUB_ENTRY`). */
const HUB = 'https://hub.example.com'
/** A session token the hub put into a plan (16+ characters, as the schema asks). */
const TOKEN = 'sess-token-0123456789abcdef0123'

/** What the hub says Claude Code is started with: the model and its seats, no address, no key. */
const claudeModels = {
    ANTHROPIC_MODEL: 'glm-5.4[1m]',
    ANTHROPIC_DEFAULT_HAIKU_MODEL: 'glm-5.3-flash[1m]',
    CLAUDE_CODE_USE_BEDROCK: '',
}

/** A session on a machine that holds no key for its Claude gateway: the call goes through the hub. */
const remoteClaudePlan: ModelLaunchPlan = {
    catalogRevision: 5,
    claude: { sourceId: 'src_aaaaaaaa', baseUrl: 'https://gw-a.example.com', env: { ANTHROPIC_API_KEY: '', ...claudeModels }, keyHere: false },
    relay: { token: TOKEN, sources: ['src_aaaaaaaa'] },
}

/** What the hub says about a dsh route to a gateway elsewhere. */
const remoteDshRoute: NonNullable<ModelLaunchPlan['dsh']>['routes'][number] = {
    route: 'berry-bbbbbbbb',
    displayName: 'Gateway B',
    sourceId: 'src_bbbbbbbb',
    baseUrl: 'https://gw-b.example.com/v1',
    apiKeyEnv: 'BERRY_DSH_KEY_bbbbbbbb',
    api: 'openai-responses',
    provider: { timeoutMs: 60000 },
    models: [{ id: 'gpt-x' }, { id: 'listed-only' }],
    rawModels: { 'gpt-x': { id: 'gpt-x', name: 'GPT X', maxTokens: 128000, input: ['text', 'image'] } },
    keyHere: false,
}
const ownDshRoute: NonNullable<ModelLaunchPlan['dsh']>['own'] = {
    config: { baseURL: 'https://home.example.com', maxTokens: 256000, apiKeyEnv: 'DEEPSEEK_API_KEY' },
    models: [{ id: 'own-1', name: 'Own' }],
}

const machineClaudeKey = (over: Partial<ClaudeKeyOnThisMachine> = {}): ClaudeKeyOnThisMachine => ({
    baseUrl: 'https://gw-a.example.com',
    authEnvName: 'ANTHROPIC_AUTH_TOKEN',
    value: 'sk-machine-claude-key',
    ...over,
})

describe('resolveModelLaunch: Claude Code', () => {
    it('points a gateway whose key is elsewhere at the hub\'s entry, with the session token where the key would be, and asks for no key', async () => {
        const claudeKey = vi.fn(async () => null)
        const plan = await resolveModelLaunch(remoteClaudePlan, { hubEntry: HUB, claudeKey })

        expect(claudeKey).not.toHaveBeenCalled()
        expect(plan).toEqual({
            catalogRevision: 5,
            claude: {
                sourceId: 'src_aaaaaaaa',
                env: {
                    ...claudeModels,
                    ANTHROPIC_API_KEY: '',
                    ANTHROPIC_BASE_URL: `${HUB}/cli/model-call/claude/src_aaaaaaaa`,
                    ANTHROPIC_AUTH_TOKEN: TOKEN,
                },
                framed: true,
            },
        })
        expect(SessionLaunchPlanSchema.parse(plan)).toEqual(plan)
        // The plan the hub sent is read, not rewritten.
        expect(remoteClaudePlan.claude!.env).toEqual({ ANTHROPIC_API_KEY: '', ...claudeModels })
    })

    it('puts the token under the auth variable the plan did not blank', async () => {
        const tokenUnderApiKey = await resolveModelLaunch(
            { ...remoteClaudePlan, claude: { ...remoteClaudePlan.claude!, env: { ANTHROPIC_AUTH_TOKEN: '', ...claudeModels } } },
            { hubEntry: HUB }
        )
        expect(tokenUnderApiKey.claude?.env.ANTHROPIC_API_KEY).toBe(TOKEN)
        expect(tokenUnderApiKey.claude?.env.ANTHROPIC_AUTH_TOKEN).toBe('')

        // Neither blanked: the one Claude Code reads a bearer token from.
        const neitherBlanked = await resolveModelLaunch(
            { ...remoteClaudePlan, claude: { ...remoteClaudePlan.claude!, env: { ...claudeModels } } },
            { hubEntry: HUB }
        )
        expect(neitherBlanked.claude?.env.ANTHROPIC_AUTH_TOKEN).toBe(TOKEN)
        expect(neitherBlanked.claude?.env).not.toHaveProperty('ANTHROPIC_API_KEY')
    })

    it('takes the trailing slash off the hub entry, and keeps a path prefix of it', async () => {
        const withSlash = await resolveModelLaunch(remoteClaudePlan, { hubEntry: `${HUB}/` })
        expect(withSlash.claude?.env.ANTHROPIC_BASE_URL).toBe(`${HUB}/cli/model-call/claude/src_aaaaaaaa`)

        const prefixed = await resolveModelLaunch(remoteClaudePlan, { hubEntry: 'https://example.com/berry-bot//' })
        expect(prefixed.claude?.env.ANTHROPIC_BASE_URL).toBe('https://example.com/berry-bot/cli/model-call/claude/src_aaaaaaaa')
    })

    it('fills a gateway this machine holds the key for in from the machine, and marks nothing as framed', async () => {
        const claudeKey = vi.fn(async () => machineClaudeKey({ baseUrl: 'https://gw-a.example.com/' }))
        const plan: ModelLaunchPlan = {
            catalogRevision: 5,
            claude: { sourceId: 'src_aaaaaaaa', baseUrl: 'https://gw-a.example.com', env: { ANTHROPIC_API_KEY: '', ...claudeModels }, keyHere: true },
        }
        const resolved = await resolveModelLaunch(plan, { hubEntry: HUB, claudeKey })

        expect(claudeKey).toHaveBeenCalledOnce()
        expect(resolved).toEqual({
            catalogRevision: 5,
            claude: {
                sourceId: 'src_aaaaaaaa',
                // The gateway's own address (no trailing slash), the key where this machine's Claude Code reads it, the blank kept.
                env: {
                    ...claudeModels,
                    ANTHROPIC_API_KEY: '',
                    ANTHROPIC_BASE_URL: 'https://gw-a.example.com',
                    ANTHROPIC_AUTH_TOKEN: 'sk-machine-claude-key',
                },
            },
        })
        expect(SessionLaunchPlanSchema.parse(resolved)).toEqual(resolved)
    })

    it('refuses a session whose gateway this machine holds no key for, without naming any key', async () => {
        const plan: ModelLaunchPlan = {
            catalogRevision: 5,
            claude: { sourceId: 'src_aaaaaaaa', baseUrl: 'https://gw-a.example.com', env: claudeModels, keyHere: true },
        }

        // Nothing read.
        await expect(resolveModelLaunch(plan, { hubEntry: HUB, claudeKey: async () => null }))
            .rejects.toBeInstanceOf(LaunchNotResolvableError)
        // The machine's key is for another gateway.
        const otherGateway = await resolveModelLaunch(plan, { hubEntry: HUB, claudeKey: async () => machineClaudeKey({ baseUrl: 'https://elsewhere.example.com' }) })
            .catch((error: unknown) => error as Error)
        expect(otherGateway).toBeInstanceOf(LaunchNotResolvableError)
        expect((otherGateway as LaunchNotResolvableError).message).toBe('This machine holds no key for the gateway Claude Code is to use')
        expect((otherGateway as Error).message).not.toContain('sk-machine-claude-key')
        // No way to look for a key at all.
        await expect(resolveModelLaunch(plan, { hubEntry: HUB })).rejects.toThrow(LaunchNotResolvableError)
    })

    it('refuses a gateway that is neither on this machine nor named in the relay', async () => {
        const withoutRelay: ModelLaunchPlan = { catalogRevision: 5, claude: remoteClaudePlan.claude }
        await expect(resolveModelLaunch(withoutRelay, { hubEntry: HUB })).rejects.toThrow('The hub named no way to the gateway Claude Code is to use')

        const otherSource: ModelLaunchPlan = { ...remoteClaudePlan, relay: { token: TOKEN, sources: ['src_cccccccc'] } }
        await expect(resolveModelLaunch(otherSource, { hubEntry: HUB })).rejects.toThrow(LaunchNotResolvableError)
    })

    it('puts the machine\'s key where this machine\'s Claude Code reads it, whichever variable the plan blanked', async () => {
        // The catalog learned the gateway with API_KEY, this machine uses AUTH_TOKEN for it: the key goes where this machine's Claude Code finds it.
        const plan: ModelLaunchPlan = {
            catalogRevision: 5,
            claude: { sourceId: 'src_aaaaaaaa', baseUrl: 'https://gw-a.example.com', env: { ANTHROPIC_AUTH_TOKEN: '', ...claudeModels }, keyHere: true },
        }
        const resolved = await resolveModelLaunch(plan, { hubEntry: HUB, claudeKey: async () => machineClaudeKey() })
        expect(resolved.claude?.env.ANTHROPIC_AUTH_TOKEN).toBe('sk-machine-claude-key')
        expect(resolved.claude?.env.ANTHROPIC_BASE_URL).toBe('https://gw-a.example.com')

        const byApiKey = await resolveModelLaunch(
            { ...plan, claude: { ...plan.claude!, env: { ANTHROPIC_API_KEY: '', ...claudeModels } } },
            { hubEntry: HUB, claudeKey: async () => machineClaudeKey({ authEnvName: 'ANTHROPIC_API_KEY' }) }
        )
        expect(byApiKey.claude?.env.ANTHROPIC_API_KEY).toBe('sk-machine-claude-key')
    })
})

describe('resolveModelLaunch: dsh', () => {
    it('points each route at the hub\'s entry with the session token as its key, marked framed, and keeps everything else the route said', async () => {
        const plan: ModelLaunchPlan = {
            catalogRevision: 7,
            dsh: { routes: [remoteDshRoute] },
            relay: { token: TOKEN, sources: ['src_bbbbbbbb'] },
        }
        const resolved = await resolveModelLaunch(plan, { hubEntry: `${HUB}/` })

        expect(resolved).toEqual({
            catalogRevision: 7,
            dsh: {
                routes: [{
                    route: 'berry-bbbbbbbb',
                    displayName: 'Gateway B',
                    baseUrl: `${HUB}/cli/model-call/dsh/src_bbbbbbbb`,
                    apiKeyEnv: 'BERRY_DSH_KEY_bbbbbbbb',
                    apiKey: TOKEN,
                    api: 'openai-responses',
                    provider: { timeoutMs: 60000 },
                    models: [{ id: 'gpt-x' }, { id: 'listed-only' }],
                    rawModels: { 'gpt-x': { id: 'gpt-x', name: 'GPT X', maxTokens: 128000, input: ['text', 'image'] } },
                    framed: true,
                }],
            },
        })
        expect(SessionLaunchPlanSchema.parse(resolved)).toEqual(resolved)
        // The hub's plan is read, not rewritten: no key and no entry were put into it.
        expect(remoteDshRoute).not.toHaveProperty('apiKey')
        expect(remoteDshRoute.baseUrl).toBe('https://gw-b.example.com/v1')
    })

    it('passes the machine\'s own route through as it was', async () => {
        const resolved = await resolveModelLaunch(
            { catalogRevision: 7, dsh: { own: ownDshRoute, routes: [remoteDshRoute] }, relay: { token: TOKEN, sources: ['src_bbbbbbbb'] } },
            { hubEntry: HUB }
        )
        expect(resolved.dsh?.own).toEqual(ownDshRoute)

        const ownOnly = await resolveModelLaunch({ catalogRevision: 7, dsh: { own: ownDshRoute, routes: [] } }, { hubEntry: HUB })
        expect(ownOnly.dsh).toEqual({ own: ownDshRoute, routes: [] })
    })

    it('refuses a route to a gateway this machine holds the key for: it is reached through dsh\'s own routes', async () => {
        const plan: ModelLaunchPlan = {
            catalogRevision: 7,
            dsh: { routes: [{ ...remoteDshRoute, keyHere: true }] },
        }
        const error = await resolveModelLaunch(plan, { hubEntry: HUB }).catch((thrown: unknown) => thrown as Error)
        expect(error).toBeInstanceOf(LaunchNotResolvableError)
        expect((error as Error).message).toBe('The gateway "Gateway B" is one of this machine\'s own dsh gateways: it is reached through dsh\'s own route, not through a route of the catalog')
    })

    it('refuses a route the relay does not cover, naming the gateway', async () => {
        const plan: ModelLaunchPlan = { catalogRevision: 7, dsh: { routes: [remoteDshRoute] }, relay: { token: TOKEN, sources: ['src_dddddddd'] } }
        await expect(resolveModelLaunch(plan, { hubEntry: HUB })).rejects.toThrow('The hub named no way to the gateway "Gateway B"')

        // One route that cannot be started is enough to refuse the plan: a session must not start with half of it.
        const mixed: ModelLaunchPlan = {
            catalogRevision: 7,
            dsh: { routes: [remoteDshRoute, { ...remoteDshRoute, route: 'berry-cccccccc', displayName: 'Gateway C', sourceId: 'src_cccccccc', keyHere: true }] },
            relay: { token: TOKEN, sources: ['src_bbbbbbbb', 'src_cccccccc'] },
        }
        await expect(resolveModelLaunch(mixed, { hubEntry: HUB })).rejects.toThrow(/Gateway C/)
    })

    it('yields no dsh part for a dsh plan with nothing in it', async () => {
        const resolved = await resolveModelLaunch({ catalogRevision: 7, dsh: { routes: [] } }, { hubEntry: HUB })
        expect(resolved).toEqual({ catalogRevision: 7 })
    })

    it('points the fixed route the hub has for this machine at the hub\'s entry, model by model, with the session token where each key would be', async () => {
        const plan: ModelLaunchPlan = {
            catalogRevision: 7,
            dsh: {
                routes: [],
                fixed: {
                    // The machine's own fixed route as dsh composes it: what the wrapper builds the pointed route from.
                    original: { maxTokens: 128000, thinking: 'enabled' },
                    models: [
                        { sourceId: 'src_aaaaaaaa', model: { id: 'glm-5.4', name: 'GLM 5.4', contextWindow: 200000 } },
                        { sourceId: 'src_cccccccc', model: { id: 'claude-x' } },
                    ],
                },
            },
            relay: { token: TOKEN, sources: ['src_aaaaaaaa', 'src_cccccccc'] },
        }
        const resolved = await resolveModelLaunch(plan, { hubEntry: `${HUB}/prefix/` })
        expect(resolved).toEqual({
            catalogRevision: 7,
            dsh: {
                routes: [],
                fixed: {
                    original: { maxTokens: 128000, thinking: 'enabled' },
                    models: [
                        { sourceId: 'src_aaaaaaaa', entry: `${HUB}/prefix/cli/model-call/dsh/src_aaaaaaaa`, apiKey: TOKEN, model: { id: 'glm-5.4', name: 'GLM 5.4', contextWindow: 200000 } },
                        { sourceId: 'src_cccccccc', entry: `${HUB}/prefix/cli/model-call/dsh/src_cccccccc`, apiKey: TOKEN, model: { id: 'claude-x' } },
                    ],
                },
            },
        })
        expect(SessionLaunchPlanSchema.parse(resolved)).toEqual(resolved)
        // The hub's plan is read, not rewritten: no token and no entry were put into it.
        expect(JSON.stringify(plan)).not.toContain('/cli/model-call/')
        expect(plan.dsh?.fixed?.models.map((entry) => entry.model)).toEqual([{ id: 'glm-5.4', name: 'GLM 5.4', contextWindow: 200000 }, { id: 'claude-x' }])
    })

    it('refuses a fixed route with a gateway the relay does not cover', async () => {
        const plan: ModelLaunchPlan = {
            catalogRevision: 7,
            dsh: { routes: [], fixed: { original: {}, models: [{ sourceId: 'src_aaaaaaaa', model: { id: 'glm-5.4' } }, { sourceId: 'src_zzzzzzzz', model: { id: 'x-1' } }] } },
            relay: { token: TOKEN, sources: ['src_aaaaaaaa'] },
        }
        await expect(resolveModelLaunch(plan, { hubEntry: HUB })).rejects.toThrow('The hub named no way to a gateway the fixed route lists')
    })

    /** What the hub says of one of the machine's own `llm-pi-ai` routes: its definition as the machine has it, and the models the session lists on it. */
    type OwnRoute = NonNullable<NonNullable<ModelLaunchPlan['dsh']>['ownRoutes']>[number]
    const ownRoute = (config: Record<string, unknown>, models: OwnRoute['models'] = []): OwnRoute => ({ route: 'gateway', config, models })

    it('passes the machine\'s own routes through as the machine has them, with the models the plan lists on each — beside the catalog\'s routes', async () => {
        const plan: ModelLaunchPlan = {
            catalogRevision: 8,
            dsh: {
                routes: [remoteDshRoute],
                ownRoutes: [ownRoute(
                    { displayName: 'Gateway A', apiKeyEnv: 'GW_A_DSH_KEY', api: 'openai-responses', baseURL: 'https://gw-a.example.com/v1', reasoning: 'high' },
                    [
                        { model: { id: 'gpt-6.1-sol' }, raw: { id: 'gpt-6.1-sol', name: 'GPT 6.1 Sol', maxTokens: 32000, input: ['text', 'image'] } },
                        { model: { id: 'gpt-6.2-astra', name: 'GPT 6.2 Astra', contextWindow: 400000 } },
                    ],
                )],
                fixed: { original: { maxTokens: 1 }, models: [{ sourceId: 'src_aaaaaaaa', model: { id: 'glm-5.4' } }] },
            },
            relay: { token: TOKEN, sources: ['src_bbbbbbbb', 'src_aaaaaaaa'] },
        }
        const resolved = await resolveModelLaunch(plan, { hubEntry: HUB })
        // As the machine has it: the name of where the key lives is in it, and nothing was added to it — no token, no entry.
        expect(resolved.dsh?.ownRoutes).toEqual(plan.dsh?.ownRoutes)
        expect(resolved.dsh?.routes.map((route) => route.route)).toEqual(['berry-bbbbbbbb'])
        expect(JSON.stringify(resolved.dsh?.ownRoutes)).not.toContain(TOKEN)
        expect(SessionLaunchPlanSchema.parse(resolved)).toEqual(resolved)
        // Alone, with no route of the catalog and nothing pointed: still a dsh part, for that row alone.
        const alone = await resolveModelLaunch({ catalogRevision: 8, dsh: { routes: [], ownRoutes: plan.dsh!.ownRoutes } }, { hubEntry: HUB })
        expect(alone.dsh).toEqual({ routes: [], ownRoutes: plan.dsh!.ownRoutes })
    })

    it('refuses a plan whose own route — or a model of one — carries a credential written into it, naming nothing in it', async () => {
        await expect(resolveModelLaunch({ catalogRevision: 8, dsh: { routes: [], ownRoutes: [ownRoute({ apiKey: 'written-into-the-route' })] } }, { hubEntry: HUB }))
            .rejects.toThrow(/^The machine's own dsh route "gateway" in the launch plan carries a credential written into it; the plan is not used$/)
        await expect(resolveModelLaunch({ catalogRevision: 8, dsh: { routes: [], ownRoutes: [ownRoute({}, [{ model: { id: 'x' }, raw: { id: 'x', apiKey: 'a-key-in-a-model' } }])] } }, { hubEntry: HUB }))
            .rejects.toThrow(LaunchNotResolvableError)
    })
})

describe('resolveModelLaunch: plans of either shape', () => {
    const wrapperPlan = {
        catalogRevision: 2,
        claude: {
            sourceId: 'src_aaaaaaaa',
            env: { ANTHROPIC_BASE_URL: 'https://gw-a.example.com', ANTHROPIC_AUTH_TOKEN: 'sk-of-the-previous-build', ANTHROPIC_MODEL: 'glm-5.4[1m]' },
        },
        dsh: {
            routes: [{
                route: 'berry-bbbbbbbb',
                displayName: 'Gateway B',
                baseUrl: 'https://gw-b.example.com',
                apiKeyEnv: 'BERRY_DSH_KEY_bbbbbbbb',
                apiKey: 'sk-dsh-of-the-previous-build',
                models: [{ id: 'm1' }],
            }],
        },
    }

    it('passes on what a hub of the previous build sends — the wrapper\'s own shape, keys in it — unchanged, and asks for no key', async () => {
        const claudeKey = vi.fn(async () => null)
        const resolved = await resolveModelLaunch(wrapperPlan, { hubEntry: HUB, claudeKey })
        expect(resolved).toEqual(wrapperPlan)
        expect(claudeKey).not.toHaveBeenCalled()
    })

    it('refuses what is not a plan of either shape, in words that name nothing in it', async () => {
        const secret = 'sk-written-into-a-plan-that-is-no-plan'
        for (const raw of [
            null,
            'launch',
            { catalogRevision: 0 },
            { catalogRevision: 1, claude: { sourceId: 'bad', env: { ANTHROPIC_AUTH_TOKEN: secret } } },
            // The wrapper's shape with something added, or a value too long to be one.
            { ...wrapperPlan, claude: { ...wrapperPlan.claude, framed: true, extra: 1 } },
            { ...wrapperPlan, claude: { ...wrapperPlan.claude, env: { ...wrapperPlan.claude.env, ANTHROPIC_MODEL: 'x'.repeat(4097) } } },
            { catalogRevision: 1, claude: { sourceId: 'src_aaaaaaaa', baseUrl: 'https://gw.example.com', env: { ANTHROPIC_AUTH_TOKEN: secret }, keyHere: 'yes' } },
            { catalogRevision: 1, dsh: { routes: [{ ...remoteDshRoute, baseUrl: 'not a url' }] }, relay: { token: 'short', sources: ['src_bbbbbbbb'] } },
        ]) {
            const thrown = await resolveModelLaunch(raw, { hubEntry: HUB }).catch((error: unknown) => error as Error)
            expect(thrown, JSON.stringify(raw)).toBeInstanceOf(Error)
            expect((thrown as Error).message, JSON.stringify(raw)).toBe('Invalid session launch plan')
            expect(thrown).not.toBeInstanceOf(LaunchNotResolvableError)
        }
    })

    it('takes a plan that is both shapes — nothing but a revision — as it is', async () => {
        await expect(resolveModelLaunch({ catalogRevision: 3 }, { hubEntry: HUB })).resolves.toEqual({ catalogRevision: 3 })
    })

    it('isLaunchPlan tells a plan of either shape from anything else', () => {
        expect(isLaunchPlan(remoteClaudePlan)).toBe(true)
        expect(isLaunchPlan(wrapperPlan)).toBe(true)
        expect(isLaunchPlan({ catalogRevision: 3 })).toBe(true)
        expect(isLaunchPlan(null)).toBe(false)
        expect(isLaunchPlan({ catalogRevision: 0 })).toBe(false)
        expect(isLaunchPlan({ ...wrapperPlan, relay: { token: TOKEN, sources: ['src_aaaaaaaa'] } })).toBe(false)
    })
})
