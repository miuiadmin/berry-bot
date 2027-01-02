/**
 * Native `/api/v1` adapters for the settings / usage pages (W2-03/W3-02),
 * moved out of `core-bridge/routes-settings.ts`. The hub settings whitelist
 * is narrower than the legacy page's schema, so the page-session overlay and
 * the usage-summary mapping live here now; the facade is no longer involved.
 */

import { CREATABLE_AGENT_FLAVORS, mergePeerSpawnDefaults, STOCK_PEER_SPAWN_DEFAULTS } from '@berry/protocol'
import type { ResolvedPeerSpawnDefaults } from '@berry/protocol/peerSpawnDefaults'
import type {
    AgentModelConfigStatusResponse
} from '@berry/protocol/agentModelConfig'
import type {
    AgentQuotasResponse,
    AttendedUpgradesResponse,
    HubSettingsResponse,
    MachineRecoveryResponse,
    SqliteStorageUsageResponse,
    UpdateHubSettingsRequest,
    UsageQuotasResponse,
    UsageSummaryResponse
} from '@berry/protocol/apiTypes'
import {
    coreNativeError,
    coreNativeErrorStatus,
    isRecord,
    type CoreNativeTransport
} from './coreNative'

const enc = encodeURIComponent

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

const overlays = new WeakMap<object, LegacyHubSettingsOverlay>()

function overlayFor(t: CoreNativeTransport): LegacyHubSettingsOverlay {
    let overlay = overlays.get(t.owner)
    if (!overlay) {
        overlay = {}
        overlays.set(t.owner, overlay)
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

export async function nativeGetHubSettings(
    t: CoreNativeTransport,
    options?: { signal?: AbortSignal }
): Promise<HubSettingsResponse> {
    const overlay = overlayFor(t)
    try {
        const hub = await t.request('GET', '/api/v1/hub/settings', { signal: options?.signal })
        if (isRecord(hub)) {
            const stored = hub.peerSpawnDefaults
            if (isRecord(stored) && typeof stored.agent === 'string' && typeof stored.permissionMode === 'string') {
                overlay.peerSpawnDefaults = mergePeerSpawnDefaultsPatch(cloneStockPeerSpawnDefaults(), stored)
            }
            if (typeof hub.telemetryEnabled === 'boolean' && overlay.telemetryLevel === undefined) {
                overlay.telemetryLevel = hub.telemetryEnabled ? 1 : 0
            }
            const flags = hub.featureFlags
            if (isRecord(flags)) {
                for (const key of BOOLEAN_SETTING_KEYS) {
                    if (typeof flags[key] === 'boolean') overlay[key] = flags[key]
                }
            }
        }
    } catch (error) {
        const status = coreNativeErrorStatus(error)
        if (status === 401 || status === 0) throw error
        // Settings pages stay readable when the hub whitelist read fails.
    }
    return projectLegacyHubSettings(overlay) as unknown as HubSettingsResponse
}

export async function nativeUpdateHubSettings(
    t: CoreNativeTransport,
    body: UpdateHubSettingsRequest
): Promise<HubSettingsResponse> {
    const raw = isRecord(body) ? (body as Record<string, unknown>) : {}
    const overlay = overlayFor(t)
    let changed = false
    const hubPatch: Record<string, unknown> = {}
    for (const key of BOOLEAN_SETTING_KEYS) {
        const value = booleanField(raw, key)
        if (value !== undefined) {
            overlay[key] = value
            hubPatch[key] = value
            changed = true
        }
    }
    if (typeof raw.telemetryLevel === 'number' && Number.isInteger(raw.telemetryLevel)
        && raw.telemetryLevel >= 0 && raw.telemetryLevel <= 3) {
        overlay.telemetryLevel = raw.telemetryLevel
        changed = true
        hubPatch.telemetryEnabled = raw.telemetryLevel > 0
    }
    if (raw.peerSpawnDefaults !== undefined) {
        overlay.peerSpawnDefaults = mergePeerSpawnDefaultsPatch(
            overlay.peerSpawnDefaults ?? cloneStockPeerSpawnDefaults(),
            raw.peerSpawnDefaults
        )
        changed = true
        hubPatch.peerSpawnDefaults = overlay.peerSpawnDefaults
    }
    if (!changed) throw coreNativeError(400, 'invalid_request', 'At least one hub setting field is required')
    if (Object.keys(hubPatch).length > 0) {
        await t.request('PUT', '/api/v1/hub/settings', { body: hubPatch })
    }
    return projectLegacyHubSettings(overlay) as unknown as HubSettingsResponse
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

export async function nativeUsageSummary(
    t: CoreNativeTransport,
    rangeRaw: string,
    options?: { signal?: AbortSignal }
): Promise<UsageSummaryResponse> {
    const range = rangeRaw.trim() === '30d' || rangeRaw.trim() === 'all' ? rangeRaw.trim() : '7d'
    const now = t.now()
    const window = rangeWindow(range, now)
    const raw = await t.request('GET', '/api/v1/usage', {
        query: { from: window.from, to: window.to, namespace: t.namespace() ?? undefined },
        signal: options?.signal
    })
    const source = isRecord(raw) ? raw : {}
    const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0)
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
            key: typeof row.date === 'string' ? row.date : '',
            inputTokens: dInput,
            outputTokens: num(row.outputTokens),
            cacheReadTokens: dCacheRead,
            cacheCreationTokens: dCacheCreation,
            totalTokens: num(row.totalTokens) || (dInput + num(row.outputTokens)),
            uncachedTokens: uncachedOf(dInput, dCacheRead, dCacheCreation),
            requests: num(row.events)
        }
    })
    const lastTimestamp = typeof source.lastTimestamp === 'number' ? source.lastTimestamp : null
    return {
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
    } as unknown as UsageSummaryResponse
}

