/**
 * W1.6 legacy settings / usage / model-catalog / maintenance routes.
 *
 * The legacy hub's settings schema is much wider than the Rust hub's
 * whitelist (`siteName`, `registrationEnabled`, `defaultModel`,
 * `telemetryEnabled`, `featureFlags`). To keep the old Settings pages and the
 * New Session defaults form usable in core mode:
 *
 *   - `GET /api/hub-settings` starts from the legacy stock defaults, overlays
 *     any edits made in this page session, and reads the hub (the
 *     legacy-only flags are not persisted across reloads — see gaps).
 *   - `PUT /api/hub-settings` maps `telemetryLevel` → hub
 *     `telemetryEnabled`, and keeps the remaining legacy-only flags in a
 *     per-facade in-memory overlay.
 *   - The default spawn settings (`peerSpawnDefaults`: default agent,
 *     permission mode and model per agent) are the hub's own setting of that
 *     name — read back on every GET, so what the Settings page or the New
 *     Session form chose lasts beyond the page.
 *   - `GET /api/usage/summary` maps hub `GET /api/v1/usage` onto the legacy
 *     totals / byModel shape (`daily` and `byAgent` stay empty — the hub has
 *     no per-day / per-agent aggregation).
 *   - The model catalog is the Rust hub's own (`./routes-catalog`).
 *   - Quotas, SQLite storage, agent model config, hub upgrade / db-prune
 *     status, machine recovery and attended upgrades answer safe defaults
 *     (empty) so their pages render without 501s. The real writes
 *     (`hub-upgrade`, `db-prune`) stay unmapped (documented gaps).
 */

import { CREATABLE_AGENT_FLAVORS, mergePeerSpawnDefaults, STOCK_PEER_SPAWN_DEFAULTS } from '@berry/protocol'
import type { ResolvedPeerSpawnDefaults } from '@berry/protocol/peerSpawnDefaults'
import { isCoreBridgeError, isRecord } from './index'
import {
    badRequest,
    coreRequest,
    parseBodyObject
} from './routes-helpers'
import type { CoreFacade, HandlerResult, RouteContext, RouteDef } from './routes-helpers'

const ID = '([^/]+)'

interface LegacyHubSettingsOverlay {
    sessionSummaryContract?: boolean
    sessionSummaryInChat?: boolean
    autoTitlePerTurn?: boolean
    disablePeerTools?: boolean
    peerToolsBotsOnly?: boolean
    autoBridgeTransientModelErrors?: boolean
    translateInputByDefault?: boolean
    agentQuotaAutoRefresh?: boolean
    agentAutoUpgrade?: boolean
    telemetryLevel?: number
    peerSpawnDefaults?: ResolvedPeerSpawnDefaults
}

const overlays = new WeakMap<CoreFacade, LegacyHubSettingsOverlay>()

function overlayFor(facade: CoreFacade): LegacyHubSettingsOverlay {
    let overlay = overlays.get(facade)
    if (!overlay) {
        overlay = {}
        overlays.set(facade, overlay)
    }
    return overlay
}

function cloneStockPeerSpawnDefaults(): ResolvedPeerSpawnDefaults {
    return {
        agent: STOCK_PEER_SPAWN_DEFAULTS.agent,
        permissionMode: STOCK_PEER_SPAWN_DEFAULTS.permissionMode,
        models: { ...STOCK_PEER_SPAWN_DEFAULTS.models }
    }
}

function projectLegacyHubSettings(overlay: LegacyHubSettingsOverlay): Record<string, unknown> {
    return {
        sessionSummaryContract: overlay.sessionSummaryContract ?? false,
        sessionSummaryInChat: overlay.sessionSummaryInChat ?? false,
        autoTitlePerTurn: overlay.autoTitlePerTurn ?? false,
        disablePeerTools: overlay.disablePeerTools ?? false,
        peerToolsBotsOnly: overlay.peerToolsBotsOnly ?? false,
        autoBridgeTransientModelErrors: overlay.autoBridgeTransientModelErrors ?? false,
        translateInputByDefault: overlay.translateInputByDefault ?? false,
        agentQuotaAutoRefresh: overlay.agentQuotaAutoRefresh ?? true,
        agentAutoUpgrade: overlay.agentAutoUpgrade ?? true,
        telemetryLevel: overlay.telemetryLevel ?? 0,
        telemetryLevelSource: overlay.telemetryLevel !== undefined ? 'file' : 'default',
        peerSpawnDefaults: overlay.peerSpawnDefaults ?? cloneStockPeerSpawnDefaults()
    }
}

function booleanField(body: Record<string, unknown>, key: keyof LegacyHubSettingsOverlay): boolean | undefined {
    const value = body[key as string]
    return typeof value === 'boolean' ? value : undefined
}

const BOOLEAN_SETTING_KEYS = [
    'sessionSummaryContract',
    'sessionSummaryInChat',
    'autoTitlePerTurn',
    'disablePeerTools',
    'peerToolsBotsOnly',
    'autoBridgeTransientModelErrors',
    'translateInputByDefault',
    'agentQuotaAutoRefresh',
    'agentAutoUpgrade'
] as const

function mergePeerSpawnDefaultsPatch(
    previous: ResolvedPeerSpawnDefaults,
    patch: unknown
): ResolvedPeerSpawnDefaults {
    if (!isRecord(patch)) return previous
    const requestedAgent = typeof patch.agent === 'string' && patch.agent.trim() ? patch.agent.trim() : null
    const agent = requestedAgent && (CREATABLE_AGENT_FLAVORS as readonly string[]).includes(requestedAgent)
        ? requestedAgent
        : previous.agent
    const permissionMode = typeof patch.permissionMode === 'string' && patch.permissionMode.trim()
        ? patch.permissionMode.trim()
        : previous.permissionMode
    const models: Record<string, string> = { ...previous.models }
    if (isRecord(patch.models)) {
        for (const [flavor, raw] of Object.entries(patch.models)) {
            if (typeof raw !== 'string') continue
            const trimmed = raw.trim()
            if (!trimmed) delete models[flavor]
            else models[flavor] = trimmed
        }
    }
    return {
        agent: mergePeerSpawnDefaults({ agent: agent as ResolvedPeerSpawnDefaults['agent'] }).agent,
        permissionMode: mergePeerSpawnDefaults({
            agent: agent as ResolvedPeerSpawnDefaults['agent'],
            permissionMode: permissionMode as ResolvedPeerSpawnDefaults['permissionMode']
        }).permissionMode,
        models
    }
}

async function handleGetHubSettings(ctx: RouteContext): Promise<HandlerResult> {
    try {
        const hub = await coreRequest(ctx, 'GET', '/api/v1/hub/settings')
        if (isRecord(hub)) {
            const overlay = overlayFor(ctx.facade)
            const stored = hub.peerSpawnDefaults
            if (isRecord(stored) && typeof stored.agent === 'string' && typeof stored.permissionMode === 'string') {
                overlay.peerSpawnDefaults = mergePeerSpawnDefaultsPatch(
                    cloneStockPeerSpawnDefaults(),
                    stored
                )
            }
            if (typeof hub.telemetryEnabled === 'boolean' && overlay.telemetryLevel === undefined) {
                overlay.telemetryLevel = hub.telemetryEnabled ? 1 : 0
            }
            const flags = hub.featureFlags
            if (isRecord(flags)) {
                for (const key of BOOLEAN_SETTING_KEYS) {
                    if (typeof flags[key] === 'boolean') {
                        overlay[key] = flags[key]
                    }
                }
            }
        }
    } catch (error) {
        if (isCoreBridgeError(error) && (error.status === 401 || error.status === 0)) throw error
        // Settings pages stay readable even when the hub's whitelist read
        // fails; the legacy defaults below carry no secrets.
    }
    return { body: projectLegacyHubSettings(overlayFor(ctx.facade)) }
}

async function handlePutHubSettings(ctx: RouteContext): Promise<HandlerResult> {
    const body = parseBodyObject(ctx.req)
    const overlay = overlayFor(ctx.facade)
    let changed = false
    const hubPatch: Record<string, unknown> = {}

    for (const key of BOOLEAN_SETTING_KEYS) {
        const value = booleanField(body, key)
        if (value !== undefined) {
            overlay[key] = value
            hubPatch[key] = value
            changed = true
        }
    }
    if (typeof body.telemetryLevel === 'number' && Number.isInteger(body.telemetryLevel)
        && body.telemetryLevel >= 0 && body.telemetryLevel <= 3) {
        overlay.telemetryLevel = body.telemetryLevel
        changed = true
        hubPatch.telemetryEnabled = body.telemetryLevel > 0
    }
    if (body.peerSpawnDefaults !== undefined) {
        overlay.peerSpawnDefaults = mergePeerSpawnDefaultsPatch(
            overlay.peerSpawnDefaults ?? cloneStockPeerSpawnDefaults(),
            body.peerSpawnDefaults
        )
        changed = true
        hubPatch.peerSpawnDefaults = overlay.peerSpawnDefaults
    }
    if (!changed) throw badRequest('invalid_request', 'At least one hub setting field is required')
    if (Object.keys(hubPatch).length > 0) {
        await coreRequest(ctx, 'PUT', '/api/v1/hub/settings', { body: hubPatch })
    }
    return { body: projectLegacyHubSettings(overlay) }
}

function rangeWindow(range: string, now: number): { from: number | null; to: number | null } {
    const day = 24 * 60 * 60 * 1000
    if (range === '30d') return { from: now - 30 * day, to: now }
    if (range === 'all') return { from: null, to: null }
    return { from: now - 7 * day, to: now }
}

function uncachedOf(inputTokens: number, cacheReadTokens: number, cacheCreationTokens: number): number {
    return Math.max(0, inputTokens - cacheReadTokens - cacheCreationTokens)
}

async function handleUsageSummary(ctx: RouteContext): Promise<HandlerResult> {
    const rangeRaw = (ctx.query.get('range') ?? '7d').trim()
    const range = rangeRaw === '30d' || rangeRaw === 'all' ? rangeRaw : '7d'
    const now = ctx.facade.now()
    const window = rangeWindow(range, now)
    const namespace = ctx.facade.namespaceForToken(ctx.token)
    const raw = await coreRequest(ctx, 'GET', '/api/v1/usage', {
        query: {
            from: window.from,
            to: window.to,
            namespace: namespace ?? undefined
        }
    })
    const source = isRecord(raw) ? raw : {}
    const num = (value: unknown): number => typeof value === 'number' && Number.isFinite(value) ? value : 0
    const inputTokens = num(source.inputTokens)
    const outputTokens = num(source.outputTokens)
    const cacheReadTokens = num(source.cacheReadTokens)
    const cacheCreationTokens = num(source.cacheCreationTokens)
    const totalTokens = num(source.totalTokens) || (inputTokens + outputTokens)
    const events = num(source.events)
    const byModelRaw = Array.isArray(source.byModel) ? source.byModel.filter(isRecord) : []
    const byModel = byModelRaw.map((row) => {
        const modelInput = num(row.inputTokens)
        const modelCacheRead = num(row.cacheReadTokens)
        const modelCacheCreation = num(row.cacheCreationTokens)
        return {
            key: typeof row.model === 'string' ? row.model : 'unknown',
            inputTokens: modelInput,
            outputTokens: num(row.outputTokens),
            cacheReadTokens: modelCacheRead,
            cacheCreationTokens: modelCacheCreation,
            totalTokens: num(row.totalTokens) || (modelInput + num(row.outputTokens)),
            uncachedTokens: uncachedOf(modelInput, modelCacheRead, modelCacheCreation),
            requests: num(row.events)
        }
    })
    const byAgentRaw = Array.isArray(source.byAgent) ? source.byAgent.filter(isRecord) : []
    const byAgent = byAgentRaw.map((row) => {
        const aInput = num(row.inputTokens)
        const aCacheRead = num(row.cacheReadTokens)
        const aCacheCreation = num(row.cacheCreationTokens)
        return {
            key: typeof row.agent === 'string' ? row.agent : 'unknown',
            inputTokens: aInput,
            outputTokens: num(row.outputTokens),
            cacheReadTokens: aCacheRead,
            cacheCreationTokens: aCacheCreation,
            totalTokens: num(row.totalTokens) || (aInput + num(row.outputTokens)),
            uncachedTokens: uncachedOf(aInput, aCacheRead, aCacheCreation),
            requests: num(row.events),
            sessions: num(row.sessions)
        }
    })
    const dailyRaw = Array.isArray(source.daily) ? source.daily.filter(isRecord) : []
    const daily = dailyRaw.map((row) => {
        const dInput = num(row.inputTokens)
        const dCacheRead = num(row.cacheReadTokens)
        const dCacheCreation = num(row.cacheCreationTokens)
        return {
            date: typeof row.date === 'string' ? row.date : '',
            inputTokens: dInput,
            outputTokens: num(row.outputTokens),
            cacheReadTokens: dCacheRead,
            cacheCreationTokens: dCacheCreation,
            totalTokens: num(row.totalTokens) || (dInput + num(row.outputTokens)),
            uncachedTokens: uncachedOf(dInput, dCacheRead, dCacheCreation),
            requests: num(row.events),
            sessions: num(row.sessions)
        }
    })
    const lastTimestamp = typeof source.lastTimestamp === 'number' ? source.lastTimestamp : null
    return {
        body: {
            range: { from: window.from, to: window.to },
            totals: {
                inputTokens,
                outputTokens,
                cacheReadTokens,
                cacheCreationTokens,
                totalTokens,
                uncachedTokens: uncachedOf(inputTokens, cacheReadTokens, cacheCreationTokens),
                requests: num(source.requests) || events,
                sessions: num(source.sessions)
            },
            daily,
            byAgent,
            byModel,
            updatedAt: lastTimestamp ?? now
        }
    }
}

async function hubVersion(ctx: RouteContext): Promise<string> {
    try {
        const raw = await coreRequest(ctx, 'GET', '/health', { timeoutMs: 5_000 })
        if (isRecord(raw) && typeof raw.version === 'string' && raw.version.trim()) return raw.version.trim()
    } catch (error) {
        if (isCoreBridgeError(error) && error.status === 401) throw error
    }
    return 'core'
}

async function handleAttendedUpgrades(ctx: RouteContext): Promise<HandlerResult> {
    return { body: { targetVersion: await hubVersion(ctx), machines: [] } }
}

async function handleHubUpgradeStatus(ctx: RouteContext): Promise<HandlerResult> {
    return {
        body: {
            phase: 'idle',
            mode: 'idle',
            currentVersion: await hubVersion(ctx),
            targetVersion: null,
            startedAt: 0,
            updatedAt: ctx.facade.now(),
            message: ''
        }
    }
}

function dbPrunePolicy(): Record<string, unknown> {
    return {
        activeKeepMessages: 1000,
        archivedKeepMessages: 200,
        eventsRetentionHours: 720,
        incrementalVacuumPages: 10,
        batchSize: 100,
        yieldMs: 10,
        protectPinned: true
    }
}

function handleDbPruneStatus(ctx: RouteContext): HandlerResult {
    return {
        body: {
            enabled: false,
            running: false,
            runId: null,
            intervalMs: 3_600_000,
            policy: dbPrunePolicy(),
            dbSizeBytes: 0,
            freelistPages: 0,
            autoVacuum: 0,
            lastRunAt: null,
            lastError: null,
            lastStats: null
        }
    }
}

export const settingsRoutes: RouteDef[] = [
    {
        method: 'GET',
        pattern: /^\/api\/hub-settings$/,
        name: 'getHubSettings',
        handler: handleGetHubSettings
    },
    {
        method: 'PUT',
        pattern: /^\/api\/hub-settings$/,
        name: 'updateHubSettings',
        handler: handlePutHubSettings
    },
    {
        method: 'GET',
        pattern: /^\/api\/usage\/summary$/,
        name: 'getUsageSummary',
        handler: handleUsageSummary
    },
    {
        method: 'GET',
        pattern: /^\/api\/usage\/quotas$/,
        name: 'getUsageQuotas',
        handler: async (ctx) => ({ body: { machines: [], updatedAt: ctx.facade.now() } })
    },
    {
        method: 'GET',
        pattern: new RegExp(`^/api/machines/${ID}/agent-quotas$`),
        name: 'getMachineAgentQuotas',
        handler: async (ctx) => ({ body: { accounts: [], fetchedAt: ctx.facade.now() } })
    },
    {
        method: 'GET',
        pattern: /^\/api\/storage\/sqlite$/,
        name: 'getSqliteStorageUsage',
        handler: async () => ({
            body: {
                path: 'mysql://berry (core mode; SQLite storage metrics are unavailable)',
                databaseBytes: 0,
                walBytes: 0,
                shmBytes: 0,
                totalBytes: 0
            }
        })
    },
    {
        method: 'GET',
        pattern: /^\/api\/agent-model-config$/,
        name: 'getAgentModelConfig',
        handler: async () => ({ body: { config: null, machines: [] } })
    },
    {
        method: 'PUT',
        pattern: /^\/api\/agent-model-config$/,
        name: 'updateAgentModelConfig',
        handler: async () => ({ body: { config: null, machines: [] } })
    },
    {
        method: 'GET',
        pattern: /^\/api\/machines\/attended-upgrade$/,
        name: 'getAttendedUpgrades',
        handler: handleAttendedUpgrades
    },
    {
        method: 'GET',
        pattern: new RegExp(`^/api/machines/${ID}/recovery$`),
        name: 'getMachineRecovery',
        handler: async (ctx) => {
            const machineId = decodeURIComponent(ctx.params[0] ?? '')
            try {
                const res = await coreRequest(ctx, 'GET', `/api/v1/machines/${encodeURIComponent(machineId)}/recovery`)
                if (isRecord(res) && Array.isArray(res.items)) return { body: { items: res.items } }
            } catch (error) {
                if (isCoreBridgeError(error) && (error.status === 401 || error.status === 0)) throw error
            }
            return { body: { items: [] } }
        }
    },
    {
        method: 'GET',
        pattern: /^\/api\/maintenance\/hub-upgrade$/,
        name: 'hubUpgradeStatus',
        handler: handleHubUpgradeStatus
    },
    {
        method: 'GET',
        pattern: /^\/api\/maintenance\/db-prune$/,
        name: 'dbPruneStatus',
        handler: handleDbPruneStatus
    }
]

// Keep the helper imports referenced (used by future write routes / tests).
