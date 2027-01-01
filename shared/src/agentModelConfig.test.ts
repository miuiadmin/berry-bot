import { describe, expect, it } from 'bun:test'
import {
    ApplyAgentModelConfigRequestSchema,
    ApplyAgentModelConfigResponseSchema,
    CLAUDE_MANAGED_ENV_KEYS,
    CLAUDE_MANAGED_ENV_KEY_SET,
    HubAgentModelConfigSchema,
    MachineAgentModelConfigReportSchema,
    UpdateAgentModelConfigRequestSchema,
    claudeConfigToManagedEnv,
    normalizeAgentModelProfile,
    normalizeAgentModelProfileOverride,
    resolveEffectiveProfile,
} from './agentModelConfig'
import {
    CURRENT_MACHINE_CAPABILITIES,
    MACHINE_CAPABILITIES,
    REQUIRED_MACHINE_CAPABILITIES,
} from './runnerCapabilities'
import { RPC_METHODS } from './rpcMethods'

describe('agentModelConfig contract', () => {
    it('whitelist contains exactly the 11 non-secret Claude env keys and excludes credentials', () => {
        expect(CLAUDE_MANAGED_ENV_KEYS).toHaveLength(11)
        expect(CLAUDE_MANAGED_ENV_KEY_SET.has('ANTHROPIC_BASE_URL')).toBe(true)
        expect(CLAUDE_MANAGED_ENV_KEY_SET.has('ANTHROPIC_MODEL')).toBe(true)
        expect(CLAUDE_MANAGED_ENV_KEY_SET.has('CLAUDE_CODE_SUBAGENT_MODEL')).toBe(true)
        expect(CLAUDE_MANAGED_ENV_KEY_SET.has('ANTHROPIC_AUTH_TOKEN')).toBe(false)
        expect(CLAUDE_MANAGED_ENV_KEY_SET.has('ANTHROPIC_API_KEY')).toBe(false)
        expect(CLAUDE_MANAGED_ENV_KEY_SET.has('DEEPSEEK_API_KEY')).toBe(false)
    })

    it('advertises AgentModelConfig in CURRENT but not REQUIRED capabilities', () => {
        expect(MACHINE_CAPABILITIES.AgentModelConfig).toBe(RPC_METHODS.ApplyAgentModelConfig)
        expect(CURRENT_MACHINE_CAPABILITIES).toContain(MACHINE_CAPABILITIES.AgentModelConfig)
        expect(REQUIRED_MACHINE_CAPABILITIES).not.toContain(MACHINE_CAPABILITIES.AgentModelConfig)
    })

    it('rejects non-http URLs and URLs with embedded credentials', () => {
        expect(UpdateAgentModelConfigRequestSchema.safeParse({
            defaults: { claude: { baseUrl: 'https://llm.example.com' } },
        }).success).toBe(true)

        expect(UpdateAgentModelConfigRequestSchema.safeParse({
            defaults: { claude: { baseUrl: 'ftp://llm.example.com' } },
        }).success).toBe(false)

        expect(UpdateAgentModelConfigRequestSchema.safeParse({
            defaults: { claude: { baseUrl: 'https://user:secret@llm.example.com' } },
        }).success).toBe(false)
    })

    it('trims blank strings to undefined and omits empty keys from managed env', () => {
        const parsed = UpdateAgentModelConfigRequestSchema.parse({
            defaults: {
                claude: {
                    baseUrl: '  https://llm.example.com  ',
                    model: '  glm-5.4[1m] ',
                    subagentModel: '   ',
                    aliases: {
                        opus: { model: 'glm-5.4[1m]', name: 'glm-5.4' },
                        haiku: { model: '', name: '' },
                    },
                },
            },
        })
        const normalized = normalizeAgentModelProfile(parsed.defaults)
        expect(normalized.claude).toEqual({
            baseUrl: 'https://llm.example.com',
            model: 'glm-5.4[1m]',
            aliases: {
                opus: { model: 'glm-5.4[1m]', name: 'glm-5.4' },
            },
        })

        const managed = claudeConfigToManagedEnv(normalized.claude)
        expect(managed).toEqual({
            ANTHROPIC_BASE_URL: 'https://llm.example.com',
            ANTHROPIC_MODEL: 'glm-5.4[1m]',
            ANTHROPIC_DEFAULT_OPUS_MODEL: 'glm-5.4[1m]',
            ANTHROPIC_DEFAULT_OPUS_MODEL_NAME: 'glm-5.4',
        })
        expect(Object.values(managed)).not.toContain(null)
    })

    it('replaces a whole agent with the machine override, without borrowing from the defaults', () => {
        const config = HubAgentModelConfigSchema.parse({
            revision: 3,
            updatedAt: 1700000000000,
            defaults: {
                claude: {
                    baseUrl: 'https://default.example.com',
                    model: 'glm-5.4[1m]',
                    subagentModel: 'glm-5.4[1m]',
                    aliases: {
                        opus: { model: 'glm-5.4[1m]', name: 'glm-5.4' },
                        haiku: { model: 'glm-5.3-flash[1m]', name: 'glm-5.3-flash' },
                    },
                },
                dsh: {
                    baseUrl: 'https://default.example.com',
                    defaultModel: 'glm-5.3',
                    models: [{ id: 'glm-5.3' }],
                },
            },
            machineOverrides: {
                'machine-work': {
                    claude: {
                        baseUrl: 'https://gateway-b.example.com',
                        aliases: {
                            opus: { name: 'work-opus' },
                        },
                    },
                },
            },
        })

        // No override: the defaults as they are.
        expect(resolveEffectiveProfile(config, 'machine-home')).toEqual(config.defaults)
        // The override names Claude Code only, so Claude Code is exactly what it
        // says (no default model, no default aliases) and DSH still follows the defaults.
        expect(resolveEffectiveProfile(config, 'machine-work')).toEqual({
            claude: {
                baseUrl: 'https://gateway-b.example.com',
                aliases: {
                    opus: { name: 'work-opus' },
                },
            },
            dsh: config.defaults.dsh,
        })
    })

    it('lets a machine opt out of an agent: an override that names it and sets nothing', () => {
        const defaults = {
            claude: { baseUrl: 'https://default.example.com', model: 'glm-5.4[1m]' },
            dsh: { baseUrl: 'https://default.example.com', defaultModel: 'glm-5.3', models: [{ id: 'glm-5.3' }] },
        }

        // Host B talks to its own DeepSeek with its own model list.
        expect(resolveEffectiveProfile({ defaults, machineOverrides: { work: { dsh: {} } } }, 'work')).toEqual({
            claude: defaults.claude,
        })
        expect(resolveEffectiveProfile({ defaults, machineOverrides: { work: { claude: {}, dsh: {} } } }, 'work')).toEqual({})
        // A machine whose override names neither agent is one without an override.
        expect(resolveEffectiveProfile({ defaults, machineOverrides: { work: {} } }, 'work')).toEqual(defaults)
    })

    it('keeps a flavor an override names as an empty object, and drops only what it does not name', () => {
        expect(normalizeAgentModelProfileOverride({
            claude: { baseUrl: '   ', model: 'work-model' },
            dsh: { defaultModel: ' ' },
        })).toEqual({ claude: { model: 'work-model' }, dsh: {} })
        expect(normalizeAgentModelProfileOverride({ claude: { baseUrl: '  ' } })).toEqual({ claude: {} })
        expect(normalizeAgentModelProfileOverride({ dsh: { baseUrl: 'https://gateway-b.example.com' } })).toEqual({
            dsh: { baseUrl: 'https://gateway-b.example.com' },
        })
        expect(normalizeAgentModelProfileOverride({})).toEqual({})
        expect(normalizeAgentModelProfileOverride(undefined)).toEqual({})
    })

    it('validates apply request/response and heartbeat report schemas', () => {
        const req = ApplyAgentModelConfigRequestSchema.parse({
            revision: 1,
            profile: { claude: { baseUrl: 'https://llm.example.com' } },
        })
        expect(req.revision).toBe(1)

        const res = ApplyAgentModelConfigResponseSchema.parse({
            ok: true,
            revision: 1,
            appliedAt: 1700000000000,
            flavors: {
                claude: {
                    flavor: 'claude',
                    state: 'synced',
                    changedKeys: ['ANTHROPIC_BASE_URL'],
                    files: ['/tmp/.claude/settings.json'],
                },
            },
        })
        expect(res.ok).toBe(true)

        const report = MachineAgentModelConfigReportSchema.parse({
            revision: 1,
            appliedAt: 1700000000000,
            flavors: {
                claude: { state: 'synced' },
            },
        })
        expect(report.flavors.claude?.state).toBe('synced')
        expect(MachineAgentModelConfigReportSchema.safeParse({ revision: -1, flavors: {} }).success).toBe(false)
    })
})
