import { existsSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { DshModelEntrySchema, type DshModelEntry } from '@berry/protocol/agentModelConfig'
import {
    CLAUDE_LAUNCH_ENV_KEYS,
    CollectModelSetupRequestSchema,
    gatewayUrl,
    CollectModelSetupResponseSchema,
    CollectModelSetupV2ResponseSchema,
    CollectModelSetupV3ResponseSchema,
    type CollectModelSetupRequest,
    type CollectModelSetupResponse,
    type CollectModelSetupV2Response,
    type CollectModelSetupV3Response,
    type ModelCatalogAgent,
    type ModelCatalogAgentStatus,
} from '@berry/protocol/modelCatalog'
import type { ClaudeKeyOnThisMachine } from './launchResolution'
import { getClaudeSettingsPath } from '@/claude/utils/claudeSettings'
import { configuration } from '@/configuration'
import { listClaudeModels, type ListClaudeModelsResponse } from '@/modules/common/claudeModels'
import { listDshModelsForMachine } from '@/modules/common/dshModels'
import { hasClaudeCredential, parseClaudeSettingsJson } from './claudeWriter'
import { managedDshOverlayPath } from './dshEnv'
import {
    DSH_DEFAULT_API_KEY_ENV,
    DSH_DEFAULT_BASE_URL,
    DSH_PLUGIN_IDS,
    DSH_STOCK_ACP_MODEL,
    DSH_STOCK_AGENT_DEFAULT_MODEL,
    DshUnavailableError,
    envWithoutSecrets,
    extractDshCollectDetails,
    extractDshPiAiConfig,
    extractModelPlugins,
    inspectDshModelConfig,
    isSecretConfigEntry,
    resolveDshHome,
    resolveDshLaunch,
    runDshCommand,
    type RunDsh,
} from './dshConfig'

const DEFAULT_CLAUDE_MODELS_TIMEOUT_MS = 15_000
const DEFAULT_DSH_MODELS_LISTING_TIMEOUT_MS = 8_000
const MAX_KEY_LENGTH = 4096
const MAX_CLAUDE_MODELS = 64
const MAX_DSH_MODELS = 512

const CLAUDE_SEAT_KEYS = CLAUDE_LAUNCH_ENV_KEYS.filter(
    (key) => key !== 'ANTHROPIC_BASE_URL' && key !== 'ANTHROPIC_AUTH_TOKEN' && key !== 'ANTHROPIC_API_KEY'
)

/** The plugin rows whose patch config means the machine set up dsh's models itself. */
const DSH_MODEL_PLUGIN_IDS: ReadonlySet<string> = new Set(Object.values(DSH_PLUGIN_IDS))

export type CollectModelSetupDeps = {
    claudeSettingsPath?: string
    dshHome?: string
    env?: NodeJS.ProcessEnv
    runDsh?: RunDsh
    listClaudeModels?: () => Promise<ListClaudeModelsResponse>
    claudeModelsTimeoutMs?: number
    /** Whether Claude Code on this machine is logged in some other way (e.g. an OAuth session the runner cannot read). */
    claudeOAuthCheck?: () => boolean
    /** dsh's own model listing (`ListDshModelsForMachine`); asked only when no key could be resolved. */
    listDshModels?: () => Promise<{ success: boolean; availableModels?: readonly unknown[] } | null>
    dshModelsListingTimeoutMs?: number
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined
    return value.length > 0 ? value : undefined
}

function trimmedString(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : undefined
}

function isDshMissing(error: unknown): boolean {
    return error instanceof DshUnavailableError
        || (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT')
}

function clipNote(notes: string[]): string | undefined {
    const note = notes.join('; ')
    return note.length > 0 ? note.slice(0, 256) : undefined
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
        return await Promise.race([
            promise,
            new Promise<null>((resolve) => {
                timer = setTimeout(() => resolve(null), timeoutMs)
            }),
        ])
    } catch {
        return null
    } finally {
        if (timer !== undefined) clearTimeout(timer)
    }
}

function fileExists(path: string): boolean {
    try {
        return existsSync(path)
    } catch {
        return false
    }
}

// ---------------------------------------------------------------------------
// Claude Code
// ---------------------------------------------------------------------------

type ClaudeKeyEnvName = 'ANTHROPIC_AUTH_TOKEN' | 'ANTHROPIC_API_KEY'

/** What this machine uses for Claude Code, as read. `key` is in memory only: it is never reported, only the fact that there is one. */
export interface ClaudeSetup {
    status: ModelCatalogAgentStatus
    note?: string
    baseUrl?: string
    authEnvName?: ClaudeKeyEnvName
    key: string | null
    seats: Record<string, string>
    models?: Array<{ value: string; displayName?: string }>
}

async function collectClaudeSetup(deps: CollectModelSetupDeps, listModels: boolean): Promise<ClaudeSetup> {
    const env = deps.env ?? process.env
    const settingsPath = deps.claudeSettingsPath
        ?? (deps.env?.CLAUDE_CONFIG_DIR ? getClaudeSettingsPath(deps.env) : (() => {
            if (process.env.VITEST) {
                throw new Error('collectModelSetup needs an explicit claudeSettingsPath inside a test')
            }
            return getClaudeSettingsPath(env)
        })())

    let settingsFileExists = false
    let settingsRoot: Record<string, unknown> = {}
    let settingsEnv: Record<string, unknown> = {}
    let settingsRaw: string | null = null
    try {
        settingsRaw = await readFile(settingsPath, 'utf8')
    } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
            throw new Error('Could not read Claude settings')
        }
    }
    if (settingsRaw !== null) {
        settingsFileExists = true
        try {
            settingsRoot = parseClaudeSettingsJson(settingsRaw)
        } catch {
            // Never forward JSON.parse diagnostics: they can quote raw token bytes.
            throw new Error('Could not read Claude settings')
        }
        settingsEnv = isPlainObject(settingsRoot.env) ? settingsRoot.env : {}
    }

    const rawBaseUrl = trimmedString(settingsEnv.ANTHROPIC_BASE_URL) ?? trimmedString(env.ANTHROPIC_BASE_URL)
    let baseUrl: string | undefined
    let invalidBaseUrl = false
    if (rawBaseUrl !== undefined) {
        const parsedUrl = gatewayUrl.safeParse(rawBaseUrl)
        if (parsedUrl.success) {
            baseUrl = parsedUrl.data
        } else {
            invalidBaseUrl = true
        }
    }

    let authEnvName: ClaudeKeyEnvName | undefined
    let apiKey: string | undefined
    const pickKey = (
        source: Record<string, unknown> | NodeJS.ProcessEnv,
        name: ClaudeKeyEnvName
    ): boolean => {
        const candidate = nonEmptyString(source[name])
        if (!candidate || candidate.length > MAX_KEY_LENGTH) return false
        authEnvName = name
        apiKey = candidate
        return true
    }
    if (hasClaudeCredential(settingsEnv)) {
        pickKey(settingsEnv, 'ANTHROPIC_AUTH_TOKEN') || pickKey(settingsEnv, 'ANTHROPIC_API_KEY')
    }
    if (!apiKey) {
        pickKey(env, 'ANTHROPIC_AUTH_TOKEN') || pickKey(env, 'ANTHROPIC_API_KEY')
    }

    const seats: Record<string, string> = {}
    for (const key of CLAUDE_SEAT_KEYS) {
        const val = trimmedString(settingsEnv[key]) ?? trimmedString(env[key])
        if (val !== undefined) {
            seats[key] = val
        }
    }

    // Signs that Claude Code is set up on this machine in a way the catalog
    // cannot hand out: the hub must then leave its sessions alone (`legacy`)
    // rather than pick a gateway for them, which `unconfigured` would allow.
    const setupNotes: string[] = []
    if (trimmedString(settingsRoot.apiKeyHelper) || trimmedString(env.CLAUDE_CODE_API_KEY_HELPER)) {
        setupNotes.push('Claude Code gets its key through apiKeyHelper, which cannot be read')
    }
    if (trimmedString(env.CLAUDE_CODE_OAUTH_TOKEN)) {
        setupNotes.push('Claude Code uses an OAuth token on this machine')
    }
    if (isPlainObject(settingsRoot.oauthAccount)) {
        setupNotes.push('Claude Code is logged in on this machine')
    }
    const configDir = dirname(settingsPath)
    // Only paths derived from the injected settings path (or an explicit
    // CLAUDE_CONFIG_DIR) are probed, so a test never touches the real home.
    const claudeStatePath = env.CLAUDE_CONFIG_DIR
        ? join(env.CLAUDE_CONFIG_DIR, '.claude.json')
        : (process.env.VITEST ? null : join(homedir(), '.claude.json'))
    if (fileExists(join(configDir, '.credentials.json'))) {
        setupNotes.push('Claude Code keeps a login on this machine')
    }
    if (claudeStatePath && fileExists(claudeStatePath)) {
        setupNotes.push('Claude Code has been set up on this machine')
    }
    if (settingsFileExists) {
        setupNotes.push('Claude Code has its own settings on this machine')
    }
    if (deps.claudeOAuthCheck?.()) {
        setupNotes.push('Claude Code is logged in on this machine')
    }

    let status: ModelCatalogAgentStatus
    let note: string | undefined
    if (baseUrl && apiKey) {
        status = 'managed'
    } else if (invalidBaseUrl) {
        status = 'legacy'
        note = 'Claude base URL is not a supported http(s) URL'
    } else if (setupNotes.length > 0 || baseUrl) {
        // Set up, but no key the runner can read: never `unconfigured`.
        status = 'legacy'
        note = clipNote([
            ...(baseUrl ? ['Claude base URL is set without an API key the runner can read'] : []),
            ...setupNotes,
        ])
    } else {
        status = 'unconfigured'
    }

    let models: Array<{ value: string; displayName?: string }> | undefined
    const listModelsFn = listModels ? (deps.listClaudeModels ?? (process.env.VITEST ? undefined : listClaudeModels)) : undefined
    if (listModelsFn) {
        const timeoutMs = deps.claudeModelsTimeoutMs ?? DEFAULT_CLAUDE_MODELS_TIMEOUT_MS
        const probeResult = await withTimeout(listModelsFn(), timeoutMs)
        if (probeResult?.success && Array.isArray(probeResult.availableModels)) {
            const mapped: Array<{ value: string; displayName?: string }> = []
            for (const row of probeResult.availableModels) {
                const value = trimmedString(row.value)
                if (!value) continue
                const displayName = trimmedString(row.displayName)
                mapped.push({
                    value: value.slice(0, 256),
                    ...(displayName ? { displayName: displayName.slice(0, 128) } : {}),
                })
                if (mapped.length >= MAX_CLAUDE_MODELS) break
            }
            if (mapped.length > 0) {
                models = mapped
            }
        }
    }

    return {
        status,
        ...(note ? { note } : {}),
        ...(baseUrl ? { baseUrl } : {}),
        ...(authEnvName ? { authEnvName } : {}),
        key: apiKey ?? null,
        seats,
        ...(models ? { models } : {}),
    }
}

// ---------------------------------------------------------------------------
// dsh
// ---------------------------------------------------------------------------

type DshCredentials = { exists: boolean; ownerOnly: boolean; refs: Record<string, unknown>; hasAccountRecord: boolean }

/** The references of `~/.dsh/.credentials.yaml` (`refs`: environment variable name → key). Read only when the file is for its owner alone. */
async function readDshCredentialsRefs(dshHome: string): Promise<DshCredentials> {
    const absent: DshCredentials = { exists: false, ownerOnly: false, refs: {}, hasAccountRecord: false }
    const credPath = join(dshHome, '.credentials.yaml')
    let st
    try {
        st = await stat(credPath)
    } catch {
        return absent
    }
    if (!st.isFile()) {
        return absent
    }
    const ownerOnly = process.platform === 'win32' || (st.mode & 0o077) === 0
    // Only read when owner-only (matches dsh-credentials-local's 0600 requirement).
    if (!ownerOnly) {
        return { exists: true, ownerOnly: false, refs: {}, hasAccountRecord: false }
    }
    let parsed: unknown
    try {
        const raw = await readFile(credPath, 'utf8')
        parsed = parseYaml(raw)
    } catch {
        return { exists: true, ownerOnly: true, refs: {}, hasAccountRecord: false }
    }
    if (!isPlainObject(parsed)) {
        return { exists: true, ownerOnly: true, refs: {}, hasAccountRecord: false }
    }
    const refs = isPlainObject(parsed.refs) ? parsed.refs : {}
    const records = isPlainObject(parsed.records) ? parsed.records : null
    const hasAccountRecord = Boolean(records && records['deepseek-account-platform/default'])
    return { exists: true, ownerOnly: true, refs, hasAccountRecord }
}

/** The key a route's `apiKeyEnv` names in the credentials file, when it is there and looks like a key. */
function referencedKey(credentials: DshCredentials, apiKeyEnv: string): string | null {
    const rawKey = nonEmptyString(credentials.refs[apiKeyEnv])
    return rawKey && rawKey.length <= MAX_KEY_LENGTH ? rawKey : null
}

/** Whether one of the machine's own dsh patch files configures a model plugin (`llm-deepseek`, `acp`, `agent-default-model`). */
async function dshPatchConfiguresModels(dshHome: string, profile: string): Promise<boolean> {
    const patchPaths = [join(dshHome, 'profiles', profile, 'cordis.patch.yml'), join(dshHome, 'cordis.patch.yml')]
    for (const patchPath of patchPaths) {
        let raw: string
        try {
            raw = await readFile(patchPath, 'utf8')
        } catch {
            continue
        }
        try {
            const entries: unknown = parseYaml(raw)
            if (Array.isArray(entries) && entries.some((entry) => isPlainObject(entry)
                && typeof entry.id === 'string'
                && DSH_MODEL_PLUGIN_IDS.has(entry.id)
                && entry.config !== undefined && entry.config !== null)) {
                return true
            }
        } catch {
            if (raw.includes(DSH_PLUGIN_IDS.llm)) return true
        }
    }
    return false
}

function sanitizeDshModels(rawModels: readonly Record<string, unknown>[]): DshModelEntry[] {
    const out: DshModelEntry[] = []
    for (const raw of rawModels) {
        const { unknown: _ignored, ...rest } = raw
        const parsed = DshModelEntrySchema.safeParse(rest)
        if (parsed.success) {
            out.push(parsed.data)
            if (out.length >= MAX_DSH_MODELS) break
        }
    }
    return out
}

/** One of the machine's own dsh routes (`llm-pi-ai`), as read. The name of the variable its key lives in and the key itself stay on this machine. */
export interface OwnRoute {
    routeId: string
    displayName: string
    /** The protocol of the route (its `api`); one the catalog does not know stays the machine's own. */
    api: string
    baseUrl?: string
    /** What the route said besides its address, key and models (for example `reasoning`), as it was. */
    provider?: Record<string, unknown>
    /** The route's model definitions as it has them. */
    models: Record<string, unknown>[]
    apiKeyEnv: string | null
    key: string | null
    /** The route names this machine itself: it cannot work from anywhere else. */
    machineLocal: boolean
    /**
     * The route's definition as dsh composes it, everything included: what a
     * hub that can write the catalog's routes beside the machine's own is told
     * (the read of shape 3), and what it then repeats in every launch plan.
     * Nothing secret is in it — a route with a credential written into it made
     * the machine `legacy` before this was reached.
     */
    config?: Record<string, unknown>
}

/** What this machine uses for dsh, as read. Keys are in memory only: they are never reported, only whether there is one. */
export interface DshSetup {
    status: ModelCatalogAgentStatus
    note?: string
    baseUrl: string | null
    /** The name of the variable the fixed route's key lives in: stays on this machine. */
    apiKeyEnv: string
    key: string | null
    defaultModelId: string | null
    models: DshModelEntry[]
    ownLlmConfig?: Record<string, unknown>
    routes: OwnRoute[]
}

/** Fields of a route that are not repeated: its address and the name of the variable its key lives in. */
const ROUTE_FIELDS_KEPT_APART = new Set(['displayName', 'api', 'baseURL', 'apiKeyEnv', 'apiKey', 'models'])

async function collectDshSetup(deps: CollectModelSetupDeps): Promise<DshSetup> {
    const env = deps.env ?? process.env
    const runDsh = deps.runDsh ?? (() => {
        if (process.env.VITEST) {
            throw new Error('collectModelSetup needs an injected runDsh inside a test')
        }
        return runDshCommand
    })()
    const dshHome = deps.dshHome ?? (() => {
        if (process.env.VITEST) {
            if (deps.env?.DSH_HOME) return resolveDshHome(deps.env)
            throw new Error('collectModelSetup needs an explicit dshHome inside a test')
        }
        return resolveDshHome(env)
    })()

    const unsupported = (note: string | undefined) => ({
        status: 'unsupported' as const,
        ...(note ? { note: note.slice(0, 256) } : {}),
        baseUrl: null,
        apiKeyEnv: DSH_DEFAULT_API_KEY_ENV,
        key: null,
        defaultModelId: null,
        models: [] as DshModelEntry[],
        routes: [],
    })

    const safeEnv = envWithoutSecrets(env)
    const launch = resolveDshLaunch(safeEnv)
    if (!launch.supported) {
        return unsupported(launch.reason)
    }

    // Every configuration dsh printed, in order: the machine's own first, then
    // with the hub's older per-machine overlay when one exists (so the last one
    // is what the machine's dsh runs on today).
    const dumps: string[] = []
    const capturingRunDsh: RunDsh = async (command, args, childEnv) => {
        const result = await runDsh(command, args, envWithoutSecrets(childEnv))
        if (result.code === 0) {
            dumps.push(result.stdout)
        }
        return result
    }

    // The machine's dsh runs with the hub's older per-machine overlay when one
    // exists (see withDshManagedModelConfigEnv), so "what it uses now" is the
    // composed configuration; `own*` is the same without that overlay. The
    // overlay holds no key, so nothing secret is on that path.
    const machineOverlayPath = managedDshOverlayPath(join(configuration.happyHomeDir, 'agent-model-config'))
    let inspected
    try {
        inspected = await inspectDshModelConfig({ env: safeEnv, runDsh: capturingRunDsh, overlayPath: machineOverlayPath })
    } catch (error) {
        if (isDshMissing(error)) {
            return unsupported('dsh is not available on this machine')
        }
        throw new Error('Could not read DSH configuration')
    }

    if (!inspected.supported) {
        return unsupported(inspected.note)
    }

    // dumps[0] is the machine's own composition (the first successful run);
    // without it nothing can be said about the machine.
    const dumpStdout = dumps[0] ?? null
    if (dumpStdout === null) {
        throw new Error('Could not read DSH configuration')
    }
    // dsh did not start with the hub overlay: the machine's own values are all
    // that can be reported, and sessions on it fail until that is fixed.
    const overlayBroken = Boolean(inspected.error)

    let details
    try {
        details = extractDshCollectDetails(dumpStdout)
    } catch {
        throw new Error('Could not read DSH configuration')
    }

    const inEffect = overlayBroken
        ? { baseUrl: inspected.ownBaseURL, model: inspected.ownModel, models: inspected.ownModels }
        : { baseUrl: inspected.baseURL, model: inspected.model, models: inspected.models }
    const rawBaseUrl = inEffect.baseUrl ?? inspected.envBaseUrl ?? DSH_DEFAULT_BASE_URL
    const parsedUrl = gatewayUrl.safeParse(rawBaseUrl)
    const baseUrl = parsedUrl.success ? parsedUrl.data : null

    const apiKeyEnv = details.apiKeyEnv ?? DSH_DEFAULT_API_KEY_ENV
    const envKey = nonEmptyString(env[apiKeyEnv])
    const keyFromEnv: string | null = envKey && envKey.length <= MAX_KEY_LENGTH ? envKey : null
    // The machine's own dsh routes (`llm-pi-ai`), when it has any: what the hub has to repeat in every launch plan.
    const piAi = details.piAiConfigured ? extractDshPiAiConfig(dumpStdout) : ({ present: false } as const)
    const piAiRepeatable = piAi.present && piAi.repeatable
    // dsh looks a key up by its variable name in its credentials file first and in the environment second —
    // a value the owner stored in the product wins — so the key read here is the file's when it has one.
    // A credentials file this runner may not read (not owner-only) still wins for dsh: the environment's value
    // is then not known to be the one in use, and no key is reported rather than one that may be another's.
    const credentials = await readDshCredentialsRefs(dshHome)
    const storedOutOfSight = credentials.exists && !credentials.ownerOnly
    const apiKey: string | null = referencedKey(credentials, apiKeyEnv) ?? (storedOutOfSight ? null : keyFromEnv)

    // What a new ACP session on this machine starts with is `acp.model`;
    // `agent-default-model` (headless only) is the fallback.
    const defaultModelId = (inEffect.model ?? details.defaultModel ?? null)?.slice(0, 256) ?? null
    const models = sanitizeDshModels(inEffect.models)

    const looksLikeAccountLogin = details.acpProvider === 'deepseek-account'
        || details.defaultModelProvider === 'deepseek-account'
        || credentials.hasAccountRecord

    let status: ModelCatalogAgentStatus
    let note: string | undefined
    if (piAi.present && !piAi.repeatable) {
        status = 'legacy'
        note = `DSH routes of this machine cannot be repeated (${piAi.reason}); leaving DSH unmanaged`
    } else if (piAi.present) {
        status = 'routes'
    } else if (details.llmSecretKeys.length > 0) {
        status = 'legacy'
        note = 'DSH llm-deepseek config contains an inline credential field'
    } else if (!baseUrl) {
        status = 'legacy'
        note = 'DSH base URL is not a supported http(s) URL'
    } else if (apiKey !== null) {
        status = 'managed'
    } else if (looksLikeAccountLogin) {
        status = 'legacy'
        note = 'DSH uses account login on this machine'
    } else {
        // No key the runner could read. A machine whose dsh is set up (and
        // works on its own) must stay `legacy`: `unconfigured` lets the hub
        // pick a catalog gateway for its new sessions. Only a machine with
        // nothing of its own is `unconfigured`.
        const setupNotes: string[] = []
        if (credentials.exists && !credentials.ownerOnly) {
            setupNotes.push('DSH credentials file is not owner-only, so its key was not read')
        } else if (credentials.exists) {
            setupNotes.push('DSH credentials file holds no readable key for this route')
        }
        if (await dshPatchConfiguresModels(dshHome, launch.profile)) {
            setupNotes.push('DSH is configured on this machine')
        }
        if (fileExists(join(dshHome, '.env'))) {
            setupNotes.push('DSH key lives in a .env file the runner does not read')
        }
        if (inspected.ownBaseURL || inspected.envBaseUrl) {
            setupNotes.push('DSH base URL is set without an API key the runner can read')
        }
        if ((details.acpModel !== null && details.acpModel !== DSH_STOCK_ACP_MODEL)
            || (details.defaultModel !== null && details.defaultModel !== DSH_STOCK_AGENT_DEFAULT_MODEL)) {
            setupNotes.push('DSH default model is set on this machine')
        }
        if (setupNotes.length === 0) {
            const listModels = deps.listDshModels ?? (process.env.VITEST ? undefined : listDshModelsForMachine)
            if (listModels) {
                const listing = await withTimeout(listModels(), deps.dshModelsListingTimeoutMs ?? DEFAULT_DSH_MODELS_LISTING_TIMEOUT_MS)
                if (listing?.success === true && Array.isArray(listing.availableModels) && listing.availableModels.length > 0) {
                    setupNotes.push('DSH lists models on this machine')
                }
            }
        }
        if (setupNotes.length > 0) {
            status = 'legacy'
            note = clipNote(setupNotes)
        } else {
            status = 'unconfigured'
        }
    }

    // What dsh composes for the machine's own route today, without anything
    // secret. The hub repeats it when it adds models to that route (a patch
    // replaces the whole config), so a configuration it could not repeat is
    // one it must leave alone.
    // What dsh composes for the fixed route today, without anything secret. On a `managed` machine
    // the hub repeats it when it adds models to that route (a patch replaces the whole config), and
    // leaves the machine alone when it cannot; on a `routes` machine it is what that route is
    // built from and put back to when the hub points it elsewhere — and the machine's routes are
    // its own either way, so nothing is left alone when it cannot be read: the route just is not
    // pointed anywhere. A fixed route whose configuration holds what looks like a credential
    // written into it is not repeated either way.
    let ownLlmConfig: Record<string, unknown> | undefined
    if ((status === 'managed' || status === 'routes') && baseUrl && details.llmSecretKeys.length === 0) {
        let llm: Record<string, unknown> | null = null
        try {
            llm = extractModelPlugins(dumps[dumps.length - 1] ?? '').plugins.llm
        } catch {
            llm = null
        }
        if (!llm && status === 'managed') {
            status = 'legacy'
            note = 'DSH configuration holds something the hub cannot repeat; leaving DSH unmanaged'
        } else if (llm) {
            const config: Record<string, unknown> = {}
            for (const [key, value] of Object.entries(llm)) {
                if (!isSecretConfigEntry(key, value)) config[key] = value
            }
            config.baseURL = baseUrl
            ownLlmConfig = config
        }
    }

    // Each of the machine's routes, reduced here to what may leave this machine: no key value, and not
    // the name of the variable a key lives in. The key and that name are kept apart for this machine's own use.
    const routes: OwnRoute[] = []
    if (piAiRepeatable) {
        for (const [routeId, provider] of Object.entries(piAi.providers).slice(0, 64)) {
            if (!isPlainObject(provider) || routeId.length === 0 || routeId.length > 128) continue
            const routeKeyEnv = nonEmptyString(provider.apiKeyEnv)
            const fromEnv = routeKeyEnv ? nonEmptyString(env[routeKeyEnv]) : undefined
            const envKey = fromEnv && fromEnv.length <= MAX_KEY_LENGTH ? fromEnv : null
            // As dsh resolves it: the stored value, else the environment's (not taken for the one in use when
            // a credentials file this runner may not read holds values).
            const routeKey = (routeKeyEnv ? referencedKey(credentials, routeKeyEnv) : null) ?? (storedOutOfSight ? null : envKey)
            const baseUrlRaw = trimmedString(provider.baseURL)
            const baseUrl = baseUrlRaw && gatewayUrl.safeParse(baseUrlRaw).success ? baseUrlRaw : undefined
            const rest: Record<string, unknown> = {}
            for (const [name, value] of Object.entries(provider)) {
                if (!ROUTE_FIELDS_KEPT_APART.has(name)) rest[name] = value
            }
            const definitions: Record<string, unknown>[] = []
            for (const model of Array.isArray(provider.models) ? provider.models.slice(0, 512) : []) {
                if (isPlainObject(model)) definitions.push(model)
            }
            routes.push({
                routeId,
                displayName: (trimmedString(provider.displayName) ?? routeId).slice(0, 64),
                api: (trimmedString(provider.api) ?? 'unknown').slice(0, 64),
                ...(baseUrl ? { baseUrl } : {}),
                ...(Object.keys(rest).length > 0 ? { provider: rest } : {}),
                models: definitions,
                apiKeyEnv: routeKeyEnv ?? null,
                key: routeKey,
                machineLocal: isLoopbackUrl(provider.baseURL),
                config: provider,
            })
        }
    }

    const notes = [
        ...(overlayBroken ? ['dsh does not start with the hub overlay on this machine'] : []),
        ...(note ? [note] : []),
    ]
    return {
        status,
        ...(notes.length > 0 ? { note: clipNote(notes) } : {}),
        baseUrl,
        apiKeyEnv,
        key: apiKey,
        defaultModelId,
        models,
        ...(ownLlmConfig ? { ownLlmConfig } : {}),
        routes,
    }
}

/** Whether a route's address is this machine itself (`127.0.0.1`, `localhost`, `::1`): such a route works nowhere else. */
function isLoopbackUrl(raw: unknown): boolean {
    if (typeof raw !== 'string') return false
    try {
        const hostname = new URL(raw).hostname.replace(/^\[|\]$/g, '').toLowerCase()
        return hostname === 'localhost' || hostname === '::1' || /^127\./.test(hostname)
    } catch {
        return false
    }
}

/**
 * Claude Code's key on this machine, for a session of this machine's own use:
 * read where Claude Code keeps it, and returned to nobody but this process.
 * `null` when there is none the runner can read.
 */
export async function claudeKeyOnThisMachine(deps: CollectModelSetupDeps = {}): Promise<ClaudeKeyOnThisMachine | null> {
    const claude = await collectClaudeSetup(deps, false)
    if (claude.status !== 'managed' || !claude.baseUrl || !claude.authEnvName || !claude.key) return null
    return { baseUrl: claude.baseUrl, authEnvName: claude.authEnvName, value: claude.key }
}

/** What this machine uses for both agents, as read — keys included, in memory only. */
export interface MachineSetup {
    claude?: ClaudeSetup
    dsh?: DshSetup
}

/**
 * Read what this machine uses right now for Claude Code and dsh, keys
 * included. The keys are for this machine's own use — its sessions, and the
 * sessions elsewhere that its runner answers for — and are never reported.
 *
 * `status`: `managed` = address and key could be read; `routes` = dsh has
 * routes of its own (another tool wrote them; their keys are read by the
 * names they give); `legacy` = the agent is set up in a way the catalog
 * cannot hand out (or its key cannot be read), so the hub leaves its sessions
 * alone; `unconfigured` = nothing of its own; `unsupported` = dsh cannot be
 * asked here.
 */
export async function readMachineSetup(
    deps: CollectModelSetupDeps = {},
    options: { agents?: readonly ModelCatalogAgent[]; listModels?: boolean } = {}
): Promise<MachineSetup> {
    const agents = options.agents ?? ['claude', 'dsh']
    const setup: MachineSetup = {}
    if (agents.includes('claude')) setup.claude = await collectClaudeSetup(deps, options.listModels !== false)
    if (agents.includes('dsh')) setup.dsh = await collectDshSetup(deps)
    return setup
}

/**
 * The answer for the hub, in the shape it asked for. No key value is in it,
 * whichever shape:
 *   · shape 3 (a hub that writes the catalog's dsh routes beside the machine's
 *     own): `hasKey` says whether there is one, and each of the machine's dsh
 *     routes is told whole — the name of the variable its key lives in
 *     included, since that is what the hub repeats when it writes the row back;
 *   · shape 2 (a hub of the build before): `hasKey` says whether there is one,
 *     and the machine's dsh routes are reduced to what that hub may keep;
 *   · shape 1 (a hub of the build before that, which expects keys): the same
 *     picture with every key simply absent — such a hub then reads the
 *     machine as one without keys and leaves its sessions alone.
 */
export function keylessAnswerOf(setup: MachineSetup, shape: 1 | 2 | 3): CollectModelSetupV3Response | CollectModelSetupV2Response | CollectModelSetupResponse {
    const answer: Record<string, unknown> = {}
    if (setup.claude) {
        const { key, ...rest } = setup.claude
        answer.claude = shape !== 1 ? { ...rest, hasKey: key !== null } : rest
    }
    if (setup.dsh) {
        // The name of the variable the fixed route key lives in stays on this machine, like the key.
        const { key, apiKeyEnv: fixedKeyName, routes, ...rest } = setup.dsh
        if (shape === 3) {
            answer.dsh = {
                ...rest,
                hasKey: key !== null,
                routes: routes.map((route) => ({
                    routeId: route.routeId,
                    displayName: route.displayName,
                    ...(route.config ? { config: route.config } : {}),
                    hasKey: route.key !== null,
                    machineLocal: route.machineLocal,
                })),
            }
        } else if (shape === 2) {
            answer.dsh = {
                ...rest,
                hasKey: key !== null,
                routes: routes.map((route) => {
                    // The name of the variable a key lives in is not that hub's to know, nor is the route's definition whole.
                    const { apiKeyEnv: _name, key: routeKey, config: _definition, ...said } = route
                    return { ...said, hasKey: routeKey !== null }
                }),
            }
        } else {
            answer.dsh = { ...rest, apiKey: null }
        }
    }
    return answer as CollectModelSetupV3Response | CollectModelSetupV2Response | CollectModelSetupResponse
}

/**
 * Read which gateways and models this machine uses and holds keys for. The
 * answer says whether a key is there, never what it is: it travels back to
 * the hub over the authenticated RPC channel and is checked against the
 * shape's schema before it leaves.
 */
export async function collectModelSetup(
    request?: CollectModelSetupRequest | unknown,
    deps: CollectModelSetupDeps = {}
): Promise<CollectModelSetupV3Response | CollectModelSetupV2Response | CollectModelSetupResponse> {
    let agents: readonly ModelCatalogAgent[] = ['claude', 'dsh']
    let shape: 1 | 2 | 3 = 1
    // An RPC sent without parameters arrives as null; that means "both agents", in the shape an older hub reads.
    if (request !== undefined && request !== null) {
        const parsed = CollectModelSetupRequestSchema.safeParse(request)
        if (!parsed.success) {
            throw new Error('Invalid collect-model-setup request')
        }
        if (parsed.data.agents !== undefined) {
            agents = parsed.data.agents
        }
        if (parsed.data.shape !== undefined) shape = parsed.data.shape
    }
    const answer = keylessAnswerOf(await readMachineSetup(deps, { agents }), shape)
    const checked = shape === 3 ? CollectModelSetupV3ResponseSchema.safeParse(answer)
        : shape === 2 ? CollectModelSetupV2ResponseSchema.safeParse(answer)
            : CollectModelSetupResponseSchema.safeParse(answer)
    if (!checked.success) {
        // Which fields are wrong, never what they hold.
        const wrong = checked.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`).join('; ')
        throw new Error(`What was read about this machine does not have the shape the hub expects (${wrong})`)
    }
    return checked.data
}
