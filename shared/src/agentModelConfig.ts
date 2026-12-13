import { z } from 'zod'

/**
 * Exact whitelist of Claude Code `settings.json` `env` keys managed by
 * hub-centralized agent model configuration.
 *
 * Security invariant: credential keys such as `ANTHROPIC_AUTH_TOKEN`,
 * `ANTHROPIC_API_KEY`, and `DEEPSEEK_API_KEY` are NEVER in this list and must
 * never be read, stored, transmitted, or modified by the model-config writer.
 */
export const CLAUDE_MANAGED_ENV_KEYS = [
    'ANTHROPIC_BASE_URL',
    'ANTHROPIC_MODEL',
    'CLAUDE_CODE_SUBAGENT_MODEL',
    'ANTHROPIC_DEFAULT_OPUS_MODEL',
    'ANTHROPIC_DEFAULT_OPUS_MODEL_NAME',
    'ANTHROPIC_DEFAULT_SONNET_MODEL',
    'ANTHROPIC_DEFAULT_SONNET_MODEL_NAME',
    'ANTHROPIC_DEFAULT_HAIKU_MODEL',
    'ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME',
    'ANTHROPIC_DEFAULT_FABLE_MODEL',
    'ANTHROPIC_DEFAULT_FABLE_MODEL_NAME',
] as const

export type ClaudeManagedEnvKey = (typeof CLAUDE_MANAGED_ENV_KEYS)[number]

export const CLAUDE_MANAGED_ENV_KEY_SET: ReadonlySet<string> = new Set(CLAUDE_MANAGED_ENV_KEYS)

export const CLAUDE_ALIAS_FAMILIES = ['opus', 'sonnet', 'haiku', 'fable'] as const
export type ClaudeAliasFamily = (typeof CLAUDE_ALIAS_FAMILIES)[number]

export const CLAUDE_ALIAS_ENV_KEYS: Record<ClaudeAliasFamily, { model: ClaudeManagedEnvKey; name: ClaudeManagedEnvKey }> = {
    opus: {
        model: 'ANTHROPIC_DEFAULT_OPUS_MODEL',
        name: 'ANTHROPIC_DEFAULT_OPUS_MODEL_NAME',
    },
    sonnet: {
        model: 'ANTHROPIC_DEFAULT_SONNET_MODEL',
        name: 'ANTHROPIC_DEFAULT_SONNET_MODEL_NAME',
    },
    haiku: {
        model: 'ANTHROPIC_DEFAULT_HAIKU_MODEL',
        name: 'ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME',
    },
    fable: {
        model: 'ANTHROPIC_DEFAULT_FABLE_MODEL',
        name: 'ANTHROPIC_DEFAULT_FABLE_MODEL_NAME',
    },
}

const optionalTrimmedString = (maxLength = 256) =>
    z.preprocess(
        (value) => {
            if (typeof value !== 'string') return value
            const trimmed = value.trim()
            return trimmed.length === 0 ? undefined : trimmed
        },
        z.string().min(1).max(maxLength).optional()
    )

const optionalHttpUrlString = z.preprocess(
    (value) => {
        if (typeof value !== 'string') return value
        const trimmed = value.trim()
        return trimmed.length === 0 ? undefined : trimmed
    },
    z.string()
        .max(2048)
        .refine((raw) => {
            try {
                const parsed = new URL(raw)
                if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
                // Never allow embedded userinfo credentials in hub-stored endpoints.
                if (parsed.username || parsed.password) return false
                return true
            } catch {
                return false
            }
        }, 'Must be a valid http(s) URL without embedded credentials')
        .optional()
)

export const ClaudeModelAliasConfigSchema = z.object({
    model: optionalTrimmedString(256),
    name: optionalTrimmedString(256),
})

export type ClaudeModelAliasConfig = z.infer<typeof ClaudeModelAliasConfigSchema>

export const ClaudeModelAliasesSchema = z.object({
    opus: ClaudeModelAliasConfigSchema.optional(),
    sonnet: ClaudeModelAliasConfigSchema.optional(),
    haiku: ClaudeModelAliasConfigSchema.optional(),
    fable: ClaudeModelAliasConfigSchema.optional(),
})

export type ClaudeModelAliases = z.infer<typeof ClaudeModelAliasesSchema>

export const ClaudeModelConfigSchema = z.object({
    baseUrl: optionalHttpUrlString,
    model: optionalTrimmedString(256),
    subagentModel: optionalTrimmedString(256),
    aliases: ClaudeModelAliasesSchema.optional(),
})

export type ClaudeModelConfig = z.infer<typeof ClaudeModelConfigSchema>

/**
 * Per-model limits and modes dsh accepts on a model entry. Optional and passed
 * through as given; dsh itself validates them when the runner composes the
 * configuration (`--dump-config`), so an invalid value is reported there and
 * nothing is applied.
 */
export const DshModelEntryExtraSchema = z.object({
    imagePixelBudget: z.number().int().positive().optional(),
    imageMaxBytes: z.number().int().positive().optional(),
    systemPromptUpdate: optionalTrimmedString(64),
    toolUpdate: optionalTrimmedString(64),
    inputModalities: z.array(optionalTrimmedString(32)).max(8).optional(),
})

export const DshModelEntrySchema = z.object({
    id: z.string().trim().min(1).max(256),
    name: optionalTrimmedString(256),
    contextWindow: z.number().int().positive().max(100_000_000).optional(),
    maxTokens: z.number().int().positive().max(10_000_000).optional(),
    description: optionalTrimmedString(512),
    imagePixelBudget: DshModelEntryExtraSchema.shape.imagePixelBudget,
    imageMaxBytes: DshModelEntryExtraSchema.shape.imageMaxBytes,
    systemPromptUpdate: DshModelEntryExtraSchema.shape.systemPromptUpdate,
    toolUpdate: DshModelEntryExtraSchema.shape.toolUpdate,
    inputModalities: DshModelEntryExtraSchema.shape.inputModalities,
})

export type DshModelEntry = z.infer<typeof DshModelEntrySchema>

export const DshModelConfigSchema = z.object({
    baseUrl: optionalHttpUrlString,
    defaultModel: optionalTrimmedString(256),
    models: z.array(DshModelEntrySchema).max(128).optional(),
})

export type DshModelConfig = z.infer<typeof DshModelConfigSchema>

export const AgentModelProfileSchema = z.object({
    claude: ClaudeModelConfigSchema.optional(),
    dsh: DshModelConfigSchema.optional(),
})

export type AgentModelProfile = z.infer<typeof AgentModelProfileSchema>

export const HubAgentModelConfigSchema = z.object({
    revision: z.number().int().min(1),
    updatedAt: z.number().int().min(0),
    defaults: AgentModelProfileSchema,
    machineOverrides: z.record(z.string().min(1).max(128), AgentModelProfileSchema).optional(),
})

export type HubAgentModelConfig = z.infer<typeof HubAgentModelConfigSchema>

export const UpdateAgentModelConfigRequestSchema = z.object({
    defaults: AgentModelProfileSchema,
    machineOverrides: z.record(z.string().min(1).max(128), AgentModelProfileSchema).optional(),
})

export type UpdateAgentModelConfigRequest = z.infer<typeof UpdateAgentModelConfigRequestSchema>

export const AgentModelConfigFlavorSchema = z.enum(['claude', 'dsh'])
export type AgentModelConfigFlavor = z.infer<typeof AgentModelConfigFlavorSchema>

export const AgentModelFlavorStateSchema = z.enum(['inert', 'synced', 'drifted', 'conflict', 'unsupported', 'error'])
export type AgentModelFlavorState = z.infer<typeof AgentModelFlavorStateSchema>

export const AgentModelFlavorApplyResultSchema = z.object({
    flavor: AgentModelConfigFlavorSchema,
    state: AgentModelFlavorStateSchema,
    changedKeys: z.array(z.string().max(128)).max(64),
    files: z.array(z.string().max(1024)).max(16),
    backupPath: z.string().max(1024).optional(),
    envConflicts: z.array(z.string().max(128)).max(32).optional(),
    driftedKeys: z.array(z.string().max(128)).max(32).optional(),
    credentialChanged: z.boolean().optional(),
    error: z.string().max(500).optional(),
    /** A plain-language remark, e.g. why a flavor is `unsupported` here. */
    note: z.string().max(500).optional(),
})

export type AgentModelFlavorApplyResult = z.infer<typeof AgentModelFlavorApplyResultSchema>

export const ApplyAgentModelConfigRequestSchema = z.object({
    revision: z.number().int().min(1),
    profile: AgentModelProfileSchema,
    dryRun: z.boolean().optional(),
    force: z.boolean().optional(),
})

export type ApplyAgentModelConfigRequest = z.infer<typeof ApplyAgentModelConfigRequestSchema>

export const ApplyAgentModelConfigResponseSchema = z.object({
    ok: z.boolean(),
    revision: z.number().int().min(1),
    dryRun: z.boolean().optional(),
    appliedAt: z.number().int().min(0),
    flavors: z.partialRecord(AgentModelConfigFlavorSchema, AgentModelFlavorApplyResultSchema),
    error: z.string().max(500).optional(),
})

export type ApplyAgentModelConfigResponse = z.infer<typeof ApplyAgentModelConfigResponseSchema>

export const MachineAgentModelConfigFlavorReportSchema = z.object({
    state: AgentModelFlavorStateSchema,
    driftedKeys: z.array(z.string().max(128)).max(32).optional(),
    envConflicts: z.array(z.string().max(128)).max(32).optional(),
    credentialChanged: z.boolean().optional(),
    error: z.string().max(500).optional(),
    note: z.string().max(500).optional(),
})

export type MachineAgentModelConfigFlavorReport = z.infer<typeof MachineAgentModelConfigFlavorReportSchema>

export const MachineAgentModelConfigReportSchema = z.object({
    revision: z.number().int().min(0),
    appliedAt: z.number().int().min(0).optional(),
    flavors: z.partialRecord(AgentModelConfigFlavorSchema, MachineAgentModelConfigFlavorReportSchema),
})

export type MachineAgentModelConfigReport = z.infer<typeof MachineAgentModelConfigReportSchema>

export const MachineModelConfigSyncStateSchema = z.enum([
    'inert',
    'synced',
    'drifted',
    'conflict',
    'unsupported',
    'error',
    'pending',
    'offline',
    'needs-upgrade',
])

export type MachineModelConfigSyncState = z.infer<typeof MachineModelConfigSyncStateSchema>

export const AgentModelConfigMachineStatusSchema = z.object({
    machineId: z.string(),
    name: z.string(),
    host: z.string().optional(),
    platform: z.string().optional(),
    online: z.boolean(),
    capable: z.boolean(),
    state: MachineModelConfigSyncStateSchema,
    appliedRevision: z.number().int().min(0).nullable(),
    targetRevision: z.number().int().min(1).nullable(),
    lastSyncAt: z.number().int().min(0).nullable(),
    lastError: z.string().max(500).nullable(),
    flavors: z.partialRecord(AgentModelConfigFlavorSchema, MachineAgentModelConfigFlavorReportSchema),
})

export type AgentModelConfigMachineStatus = z.infer<typeof AgentModelConfigMachineStatusSchema>

export const AgentModelConfigStatusResponseSchema = z.object({
    config: HubAgentModelConfigSchema.nullable(),
    machines: z.array(AgentModelConfigMachineStatusSchema),
})

export type AgentModelConfigStatusResponse = z.infer<typeof AgentModelConfigStatusResponseSchema>

export const ReapplyAgentModelConfigResponseSchema = z.object({
    machine: AgentModelConfigMachineStatusSchema,
    applyResult: ApplyAgentModelConfigResponseSchema,
})

export type ReapplyAgentModelConfigResponse = z.infer<typeof ReapplyAgentModelConfigResponseSchema>

/** What a machine has now, for the owner to look at before filling the form. Never carries a credential. */
export const InspectedClaudeModelConfigSchema = z.object({
    filePath: z.string().min(1).max(1024),
    exists: z.boolean(),
    /** Only keys of `CLAUDE_MANAGED_ENV_KEYS`, only those present in the file. */
    managedEnv: z.record(z.string().max(128), z.string().max(2048)),
    /** Whether a credential key is set in the file (the value itself is never read out). */
    credentialPresent: z.boolean(),
    /** Why the file could not be read; then the other fields are empty. */
    error: z.string().max(500).optional(),
})

export type InspectedClaudeModelConfig = z.infer<typeof InspectedClaudeModelConfigSchema>

export const InspectedDshModelEntrySchema = DshModelEntrySchema.extend({
    unknown: z.record(z.string().max(128), z.unknown()).optional(),
})

export type InspectedDshModelEntry = z.infer<typeof InspectedDshModelEntrySchema>

export const InspectedDshModelConfigSchema = z.object({
    supported: z.boolean(),
    note: z.string().max(500).optional(),
    command: z.string().max(256),
    args: z.array(z.string().max(1024)).max(32),
    profile: z.string().max(128),
    /** A hub overlay is in effect on this machine right now. */
    overlayActive: z.boolean(),
    /** What dsh uses now (with the overlay when one is active). */
    provider: z.string().max(256).nullable(),
    model: z.string().max(256).nullable(),
    models: z.array(InspectedDshModelEntrySchema).max(128),
    baseURL: z.string().max(2048).nullable(),
    /** The endpoint the runner's environment names (`DEEPSEEK_BASE_URL`), which dsh uses when no config sets one. */
    envBaseUrl: z.string().max(2048).nullable(),
    /** The same from the machine's own configuration, before any hub overlay. */
    ownProvider: z.string().max(256).nullable(),
    ownModel: z.string().max(256).nullable(),
    ownModels: z.array(InspectedDshModelEntrySchema).max(128),
    ownBaseURL: z.string().max(2048).nullable(),
    /** Plugin configs the hub overlay cannot carry (e.g. one holding an expression). */
    uncarriableKeys: z.array(z.string().max(128)).max(32),
    /** Why dsh could not be asked; then the values are empty. */
    error: z.string().max(500).optional(),
})

export type InspectedDshModelConfig = z.infer<typeof InspectedDshModelConfigSchema>

export const InspectAgentModelConfigRequestSchema = z.object({}).passthrough()

export type InspectAgentModelConfigRequest = z.infer<typeof InspectAgentModelConfigRequestSchema>

/**
 * Answer of the runner's `inspect-agent-model-config`. Each flavor is present
 * when the runner can say something about it. No credential value ever appears.
 */
export const InspectAgentModelConfigResponseSchema = z.object({
    claude: InspectedClaudeModelConfigSchema.optional(),
    dsh: InspectedDshModelConfigSchema.optional(),
})

export type InspectAgentModelConfigResponse = z.infer<typeof InspectAgentModelConfigResponseSchema>

export const PreviewAgentModelConfigMachineSchema = z.object({
    machineId: z.string(),
    name: z.string(),
    online: z.boolean(),
    capable: z.boolean(),
    outcome: z.enum(['previewed', 'offline', 'needs-upgrade', 'error']),
    /** Present for `previewed`: per flavor what would change; `dryRun` is set on each. */
    flavors: z.partialRecord(AgentModelConfigFlavorSchema, AgentModelFlavorApplyResultSchema),
    error: z.string().max(500).optional(),
})

export type PreviewAgentModelConfigMachine = z.infer<typeof PreviewAgentModelConfigMachineSchema>

/** What saving a configuration would do, asked before it is saved. */
export const PreviewAgentModelConfigResponseSchema = z.object({
    /** The revision the save would get. */
    revision: z.number().int().min(1),
    machines: z.array(PreviewAgentModelConfigMachineSchema),
})

export type PreviewAgentModelConfigResponse = z.infer<typeof PreviewAgentModelConfigResponseSchema>

function normalizeClaudeAlias(alias: ClaudeModelAliasConfig | undefined): ClaudeModelAliasConfig | undefined {
    if (!alias) return undefined
    const next: ClaudeModelAliasConfig = {}
    if (alias.model) next.model = alias.model
    if (alias.name) next.name = alias.name
    return Object.keys(next).length > 0 ? next : undefined
}

export function normalizeClaudeModelConfig(config: ClaudeModelConfig | undefined): ClaudeModelConfig | undefined {
    if (!config) return undefined
    const next: ClaudeModelConfig = {}
    if (config.baseUrl) next.baseUrl = config.baseUrl
    if (config.model) next.model = config.model
    if (config.subagentModel) next.subagentModel = config.subagentModel
    if (config.aliases) {
        const aliases: ClaudeModelAliases = {}
        for (const family of CLAUDE_ALIAS_FAMILIES) {
            const normalized = normalizeClaudeAlias(config.aliases[family])
            if (normalized) {
                aliases[family] = normalized
            }
        }
        if (Object.keys(aliases).length > 0) {
            next.aliases = aliases
        }
    }
    return Object.keys(next).length > 0 ? next : undefined
}

export function normalizeDshModelConfig(config: DshModelConfig | undefined): DshModelConfig | undefined {
    if (!config) return undefined
    const next: DshModelConfig = {}
    if (config.baseUrl) next.baseUrl = config.baseUrl
    if (config.defaultModel) next.defaultModel = config.defaultModel
    if (config.models && config.models.length > 0) {
        next.models = config.models.map((entry) => {
            const normalized: DshModelEntry = { id: entry.id }
            for (const field of ['name', 'description', 'systemPromptUpdate', 'toolUpdate'] as const) {
                if (entry[field]) normalized[field] = entry[field]
            }
            for (const field of ['contextWindow', 'maxTokens', 'imagePixelBudget', 'imageMaxBytes'] as const) {
                if (entry[field] !== undefined) normalized[field] = entry[field]
            }
            if (entry.inputModalities && entry.inputModalities.length > 0) {
                normalized.inputModalities = entry.inputModalities.filter((value): value is string => Boolean(value))
            }
            return normalized
        })
    }
    return Object.keys(next).length > 0 ? next : undefined
}

export function normalizeAgentModelProfile(profile: AgentModelProfile | undefined): AgentModelProfile {
    if (!profile) return {}
    const claude = normalizeClaudeModelConfig(profile.claude)
    const dsh = normalizeDshModelConfig(profile.dsh)
    return {
        ...(claude ? { claude } : {}),
        ...(dsh ? { dsh } : {}),
    }
}

/**
 * The stored form of one machine's override: trimmed and with blank fields
 * dropped, but every flavor the override names kept — as `{}` when all of
 * its fields are blank. Naming a flavor is what makes it stop following the
 * default, so an override that sets nothing for it must survive saving.
 * The input is taken to be schema-valid (the hub validates before storing).
 */
export function normalizeAgentModelProfileOverride(profile: AgentModelProfile | undefined): AgentModelProfile {
    if (!profile) return {}
    const next: AgentModelProfile = {}
    if (profile.claude !== undefined) next.claude = normalizeClaudeModelConfig(ClaudeModelConfigSchema.parse(profile.claude)) ?? {}
    if (profile.dsh !== undefined) next.dsh = normalizeDshModelConfig(DshModelConfigSchema.parse(profile.dsh)) ?? {}
    return next
}

/**
 * Resolve the effective model configuration profile for a specific machine.
 *
 * A machine's override replaces a flavor whole. Where
 * `machineOverrides[machineId]` names a flavor (`claude`, `dsh`), the machine
 * uses exactly the override's values for it: a field left blank there is not
 * set on that machine and does not fall back to the default. Merging field by
 * field would combine a gateway from one side with models that only exist on
 * the other. A flavor the override does not name uses the default.
 */
export function resolveEffectiveProfile(
    config: Pick<HubAgentModelConfig, 'defaults' | 'machineOverrides'>,
    machineId: string
): AgentModelProfile {
    const override = config.machineOverrides?.[machineId]
    return normalizeAgentModelProfile({
        claude: override?.claude !== undefined ? override.claude : config.defaults.claude,
        dsh: override?.dsh !== undefined ? override.dsh : config.defaults.dsh,
    })
}

/**
 * Project a ClaudeModelConfig onto the managed subset of `~/.claude/settings.json`'s
 * `env` object. Unset fields are omitted (never emitted as `null` or empty string).
 */
export function claudeConfigToManagedEnv(
    config: ClaudeModelConfig | undefined
): Partial<Record<ClaudeManagedEnvKey, string>> {
    const normalized = normalizeClaudeModelConfig(config)
    if (!normalized) return {}
    const env: Partial<Record<ClaudeManagedEnvKey, string>> = {}
    if (normalized.baseUrl) env.ANTHROPIC_BASE_URL = normalized.baseUrl
    if (normalized.model) env.ANTHROPIC_MODEL = normalized.model
    if (normalized.subagentModel) env.CLAUDE_CODE_SUBAGENT_MODEL = normalized.subagentModel
    if (normalized.aliases) {
        for (const family of CLAUDE_ALIAS_FAMILIES) {
            const alias = normalized.aliases[family]
            if (!alias) continue
            const keys = CLAUDE_ALIAS_ENV_KEYS[family]
            if (alias.model) env[keys.model] = alias.model
            if (alias.name) env[keys.name] = alias.name
        }
    }
    return env
}
