import { afterEach, describe, expect, it, vi } from 'vitest'
import { RPC_METHODS } from '@berry/protocol/rpcMethods'
import { configuration } from '@/configuration'
import { BERRY_HUB_ENTRY_ENV } from '@/agentModelConfig/sessionLaunch'
import {
    registerSessionConfigRpc,
    resolveNullableSessionModel,
    resolveSessionConfigPermissionMode
} from './sessionConfigRpc'

// Claude Code's key on this machine, as the wrapper's own reading would answer it (which, under vitest, refuses to look at any home).
const machine = vi.hoisted(() => ({
    claudeKey: null as null | { baseUrl: string; authEnvName: 'ANTHROPIC_AUTH_TOKEN' | 'ANTHROPIC_API_KEY'; value: string },
    reads: 0,
}))
vi.mock('@/agentModelConfig/collect', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/agentModelConfig/collect')>()
    return {
        ...actual,
        claudeKeyOnThisMachine: async () => {
            machine.reads += 1
            return machine.claudeKey
        },
    }
})

function createRpcHarness() {
    const registerHandler = vi.fn()
    return {
        rpcHandlerManager: { registerHandler } as never,
        getHandler: () => {
            const call = registerHandler.mock.calls.find((args) => args[0] === RPC_METHODS.SetSessionConfig)
            expect(call).toBeDefined()
            return call![1] as (payload: unknown) => Promise<unknown>
        }
    }
}

describe('sessionConfigRpc', () => {
    it('rejects permission modes that are not allowed for the agent flavor', () => {
        expect(() => resolveSessionConfigPermissionMode('bypassPermissions', 'gemini')).toThrow('Invalid permission mode')
    })

    it('accepts OpenCode plan permission mode', () => {
        expect(resolveSessionConfigPermissionMode('plan', 'opencode')).toBe('plan')
    })

    it('accepts null model for agents that support model config', () => {
        expect(resolveNullableSessionModel(null)).toBeNull()
    })

    it('rejects empty and non-string models', () => {
        expect(() => resolveNullableSessionModel('')).toThrow('Invalid model')
        expect(() => resolveNullableSessionModel('   ')).toThrow('Invalid model')
        expect(() => resolveNullableSessionModel(123)).toThrow('Invalid model')
    })

    it('applies model null when model config is supported', async () => {
        const harness = createRpcHarness()
        const onApply = vi.fn()

        registerSessionConfigRpc({
            rpcHandlerManager: harness.rpcHandlerManager,
            flavor: 'opencode',
            modelMode: 'nullable',
            onApply
        })

        const result = await harness.getHandler()({ model: null }) as { applied: Record<string, unknown> }

        expect(result.applied.model).toBeNull()
        expect(onApply).toHaveBeenCalledWith({ model: null })
    })

    it('does not acknowledge or run onAfterApply until asynchronous apply succeeds', async () => {
        const harness = createRpcHarness()
        const onAfterApply = vi.fn()
        const onApply = vi.fn(async () => { throw new Error('live model switch failed') })

        registerSessionConfigRpc({
            rpcHandlerManager: harness.rpcHandlerManager,
            flavor: 'agy',
            modelMode: 'nullable',
            onApply,
            onAfterApply
        })

        await expect(harness.getHandler()({ model: 'gemini-3.5-flash-low' })).rejects.toThrow('live model switch failed')
        expect(onAfterApply).not.toHaveBeenCalled()
    })

    it('acknowledges the normalized model and effort returned by the agent', async () => {
        const harness = createRpcHarness()
        const onAfterApply = vi.fn()
        registerSessionConfigRpc({
            rpcHandlerManager: harness.rpcHandlerManager,
            flavor: 'agy',
            modelMode: 'nullable',
            effortMode: 'nullable',
            onApply: async () => ({ model: 'gemini-4-argon', effort: 'high' }),
            onAfterApply,
        })

        await expect(harness.getHandler()({ model: 'gemini-4-argon-medium', effort: 'high' }))
            .resolves.toEqual({ applied: { model: 'gemini-4-argon', effort: 'high' } })
        expect(onAfterApply).toHaveBeenCalledOnce()
    })

    it('ignores model config for agents that do not support model changes when configured to ignore', async () => {
        const harness = createRpcHarness()
        const onApply = vi.fn()

        registerSessionConfigRpc({
            rpcHandlerManager: harness.rpcHandlerManager,
            flavor: 'cursor',
            modelMode: 'ignore',
            appliedFallback: () => ({ permissionMode: 'default' }),
            onApply
        })

        const result = await harness.getHandler()({ model: null }) as { applied: Record<string, unknown> }

        expect(result.applied).toEqual({ permissionMode: 'default' })
        expect(onApply).toHaveBeenCalledWith({})
    })



    it('applies nullable model reasoning effort when supported', async () => {
        const harness = createRpcHarness()
        const onApply = vi.fn()

        registerSessionConfigRpc({
            rpcHandlerManager: harness.rpcHandlerManager,
            flavor: 'opencode',
            modelReasoningEffortMode: 'nullable',
            onApply
        })

        const result = await harness.getHandler()({ modelReasoningEffort: 'high' }) as { applied: Record<string, unknown> }

        expect(result.applied.modelReasoningEffort).toBe('high')
        expect(onApply).toHaveBeenCalledWith({ modelReasoningEffort: 'high' })
    })

    it('applies nullable launch effort for Grok runtime switching', async () => {
        const harness = createRpcHarness()
        const onApply = vi.fn()

        registerSessionConfigRpc({
            rpcHandlerManager: harness.rpcHandlerManager,
            flavor: 'grok',
            effortMode: 'nullable',
            onApply
        })

        const result = await harness.getHandler()({ effort: 'low' }) as { applied: Record<string, unknown> }

        expect(result.applied.effort).toBe('low')
        expect(onApply).toHaveBeenCalledWith({ effort: 'low' })
    })

    it('rejects model config for agents configured to reject model changes', async () => {
        const harness = createRpcHarness()

        registerSessionConfigRpc({
            rpcHandlerManager: harness.rpcHandlerManager,
            flavor: 'cursor',
            onApply: vi.fn()
        })

        await expect(harness.getHandler()({ model: null })).rejects.toThrow('Invalid model')
    })

    it('forwards validated launch and respawn to onApply without echoing secrets into applied', async () => {
        const harness = createRpcHarness()
        const onApply = vi.fn()
        const launch = {
            catalogRevision: 2,
            dsh: {
                routes: [{
                    route: 'berry-aaaaaaaa',
                    displayName: 'Gateway A',
                    baseUrl: 'https://gw-a.example.com',
                    apiKeyEnv: 'BERRY_DSH_KEY_aaaaaaaa',
                    apiKey: 'sk-secret-never-echoed',
                    models: [{ id: 'm1' }],
                }],
            },
        }

        registerSessionConfigRpc({
            rpcHandlerManager: harness.rpcHandlerManager,
            flavor: 'dsh',
            modelMode: 'nullable',
            onApply,
        })

        const result = await harness.getHandler()({
            model: '["berry-aaaaaaaa","m1"]',
            launch,
            respawn: true,
        }) as { applied: Record<string, unknown> }

        expect(onApply).toHaveBeenCalledWith({
            model: '["berry-aaaaaaaa","m1"]',
            launch,
            respawn: true,
        })
        expect(result.applied).toEqual({ model: '["berry-aaaaaaaa","m1"]' })
        expect(JSON.stringify(result)).not.toContain('sk-secret-never-echoed')
    })

    describe('a launch plan of this build (no key in it)', () => {
        const TOKEN = 'sess-token-0123456789abcdef'
        const previousEntry = process.env[BERRY_HUB_ENTRY_ENV]

        afterEach(() => {
            delete process.env[BERRY_HUB_ENTRY_ENV]
            if (previousEntry !== undefined) process.env[BERRY_HUB_ENTRY_ENV] = previousEntry
            machine.claudeKey = null
            machine.reads = 0
        })

        /** The hub's plan for a session whose Claude gateway is on this machine or elsewhere, and which also lists a dsh route elsewhere. */
        const hubPlan = (claude: { keyHere: boolean }) => ({
            catalogRevision: 6,
            claude: { sourceId: 'src_aaaaaaaa', baseUrl: 'https://gw-a.example.com', env: { ANTHROPIC_API_KEY: '', ANTHROPIC_MODEL: 'glm-5.4[1m]' }, keyHere: claude.keyHere },
            dsh: {
                routes: [{ route: 'berry-bbbbbbbb', displayName: 'Gateway B', sourceId: 'src_bbbbbbbb', baseUrl: 'https://gw-b.example.com/v1', apiKeyEnv: 'BERRY_DSH_KEY_bbbbbbbb', models: [{ id: 'm1' }], keyHere: false }],
            },
            // The dsh route is elsewhere, so the hub always gives a token; it is used for Claude Code only when that gateway is elsewhere too.
            relay: { token: TOKEN, sources: ['src_aaaaaaaa', 'src_bbbbbbbb'] },
        })

        it('is resolved before it is applied: a gateway elsewhere becomes the hub\'s entry with the session token as the key, marked framed, and the plan is applied locally, never echoed', async () => {
            process.env[BERRY_HUB_ENTRY_ENV] = 'https://hub.example.com/'
            const harness = createRpcHarness()
            const onApply = vi.fn()
            registerSessionConfigRpc({ rpcHandlerManager: harness.rpcHandlerManager, flavor: 'claude', modelMode: 'nullable', onApply })

            const result = await harness.getHandler()({ launch: hubPlan({ keyHere: false }) }) as { applied: Record<string, unknown> }

            expect(onApply).toHaveBeenCalledWith({
                launch: {
                    catalogRevision: 6,
                    claude: {
                        sourceId: 'src_aaaaaaaa',
                        framed: true,
                        env: {
                            ANTHROPIC_API_KEY: '',
                            ANTHROPIC_MODEL: 'glm-5.4[1m]',
                            ANTHROPIC_BASE_URL: 'https://hub.example.com/cli/model-call/claude/src_aaaaaaaa',
                            ANTHROPIC_AUTH_TOKEN: TOKEN,
                        },
                    },
                    dsh: {
                        routes: [{
                            route: 'berry-bbbbbbbb',
                            displayName: 'Gateway B',
                            baseUrl: 'https://hub.example.com/cli/model-call/dsh/src_bbbbbbbb',
                            apiKeyEnv: 'BERRY_DSH_KEY_bbbbbbbb',
                            apiKey: TOKEN,
                            models: [{ id: 'm1' }],
                            framed: true,
                        }],
                    },
                },
            })
            // No key was looked for on this machine: there was nothing to find.
            expect(machine.reads).toBe(0)
            expect(result.applied).toEqual({})
            expect(JSON.stringify(result)).not.toContain(TOKEN)
        })

        it('without the entry in the environment, the hub the CLI is configured with is the entry', async () => {
            delete process.env[BERRY_HUB_ENTRY_ENV]
            const harness = createRpcHarness()
            const onApply = vi.fn()
            registerSessionConfigRpc({ rpcHandlerManager: harness.rpcHandlerManager, flavor: 'claude', modelMode: 'nullable', onApply })

            await harness.getHandler()({ launch: hubPlan({ keyHere: false }) })
            const launch = onApply.mock.calls[0]![0].launch as { claude: { env: Record<string, string> } }
            expect(launch.claude.env.ANTHROPIC_BASE_URL).toBe(`${configuration.apiUrl.replace(/\/+$/, '')}/cli/model-call/claude/src_aaaaaaaa`)
        })

        it('a Claude gateway this machine holds the key for is filled in from the machine, and marked nothing as framed', async () => {
            const harness = createRpcHarness()
            const onApply = vi.fn()
            registerSessionConfigRpc({ rpcHandlerManager: harness.rpcHandlerManager, flavor: 'claude', modelMode: 'nullable', onApply })
            machine.claudeKey = { baseUrl: 'https://gw-a.example.com/', authEnvName: 'ANTHROPIC_AUTH_TOKEN', value: 'sk-read-on-this-machine' }

            await harness.getHandler()({ launch: hubPlan({ keyHere: true }) })

            expect(machine.reads).toBe(1)
            const launch = onApply.mock.calls[0]![0].launch as { claude: { env: Record<string, string>; framed?: true } }
            expect(launch.claude.framed).toBeUndefined()
            expect(launch.claude.env).toEqual({
                ANTHROPIC_API_KEY: '',
                ANTHROPIC_MODEL: 'glm-5.4[1m]',
                ANTHROPIC_BASE_URL: 'https://gw-a.example.com',
                ANTHROPIC_AUTH_TOKEN: 'sk-read-on-this-machine',
            })
        })

        it('a plan this machine cannot start as asked is refused in the words of the resolution, which name no key, and nothing is applied', async () => {
            const harness = createRpcHarness()
            const onApply = vi.fn()
            registerSessionConfigRpc({ rpcHandlerManager: harness.rpcHandlerManager, flavor: 'claude', modelMode: 'nullable', onApply })

            // Claude Code's gateway is said to be on this machine, which holds no key for it.
            await expect(harness.getHandler()({ launch: hubPlan({ keyHere: true }) })).rejects.toThrow('This machine holds no key for the gateway Claude Code is to use')
            machine.claudeKey = { baseUrl: 'https://elsewhere.example.com', authEnvName: 'ANTHROPIC_AUTH_TOKEN', value: 'sk-for-another-gateway' }
            const refused = await harness.getHandler()({ launch: hubPlan({ keyHere: true }) }).catch((error: unknown) => error as Error)
            expect((refused as Error).message).toBe('This machine holds no key for the gateway Claude Code is to use')
            expect((refused as Error).message).not.toContain('sk-for-another-gateway')

            // A dsh route to a gateway this machine holds the key for is not a catalog route.
            await expect(harness.getHandler()({
                launch: { catalogRevision: 6, dsh: { routes: [{ route: 'berry-bbbbbbbb', displayName: 'Gateway B', sourceId: 'src_bbbbbbbb', baseUrl: 'https://gw-b.example.com', apiKeyEnv: 'BERRY_DSH_KEY_bbbbbbbb', models: [{ id: 'm1' }], keyHere: true }] } },
            })).rejects.toThrow('The gateway "Gateway B" is one of this machine\'s own dsh gateways: it is reached through dsh\'s own route, not through a route of the catalog')

            // A gateway the relay does not cover.
            await expect(harness.getHandler()({
                launch: { catalogRevision: 6, claude: { sourceId: 'src_aaaaaaaa', baseUrl: 'https://gw-a.example.com', env: { ANTHROPIC_MODEL: 'm' }, keyHere: false }, relay: { token: TOKEN, sources: ['src_cccccccc'] } },
            })).rejects.toThrow('The hub named no way to the gateway Claude Code is to use')

            expect(onApply).not.toHaveBeenCalled()
        })
    })

    it('rejects malformed launch plans without leaking secrets and rejects non-boolean respawn', async () => {
        const harness = createRpcHarness()
        registerSessionConfigRpc({
            rpcHandlerManager: harness.rpcHandlerManager,
            flavor: 'dsh',
            modelMode: 'nullable',
            onApply: vi.fn(),
        })

        const secret = 'sk-invalid-launch-secret'
        await expect(harness.getHandler()({
            launch: { catalogRevision: 0, claude: { sourceId: 'bad', env: { ANTHROPIC_AUTH_TOKEN: secret } } },
        })).rejects.toThrow(/^Invalid session launch plan$/)

        await expect(harness.getHandler()({ respawn: 'yes' })).rejects.toThrow(/^Invalid respawn flag$/)
    })
})
