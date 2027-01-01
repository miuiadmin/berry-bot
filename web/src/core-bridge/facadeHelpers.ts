/**
 * Core-mode facade + legacy REST route table (W1.5).
 *
 * The old `ApiClient` (web/src/api/client.ts) asks this facade, when the
 * `?core=rust` flag is on, to handle a small P0 set of legacy REST routes.
 * Every handler converts the old wire shape to Berry Protocol v1 REST calls
 * and projects the answer back into the old model (`@/types/api`). Unmapped
 * routes never fall back to the legacy hub: they return
 * `501 {code:"core_route_unmapped", ...}` and are counted in diagnostics.
 *
 * Also owns the rust-mode singleton bridge (`ensureSingletonBridge`,
 * `activeBridge`, `dispose`) and the auth bridge (`CoreAuth`).
 */

import { AGENT_MESSAGE_PAYLOAD_TYPE, DEFAULT_PR_CHIP_DISPLAY } from '@berry/protocol'
import { sortSessionSummaries } from '@/lib/sessionListOrder'
import type { PrChipDisplayProfile, MachineMetadata } from '@berry/protocol'
import type {
    AuthResponse,
    HubHealthResponse,
    Machine,
    MachineHealth,
    MessagesResponse,
    Session,
    SessionSummary,
    SyncEvent
} from '@/types/api'
import { CoreAuth, parseLegacyAccessToken } from './auth'
import { reclaimDeadClientStorage } from './clientStorage'
import { isCoreModeEnabled, resolveCoreConfig } from './config'
import type { CoreConfig, CoreConfigInput } from './config'
import { publishBridgeEvent } from './events'
import { clearOfflineWindows, getActiveOfflineCacheScope } from '@/lib/offlineCache'
import { recordSlowOperation } from '@/lib/webDiagnostics'
import { UNRESOLVED_DELIVERY, projectNoticeLine, projectToolCallMessage, projectToolImages, projectToolResultMessage } from './projections'
import { asFiniteNumber, asString, bridgeHttpError, hubFileIdOfPath } from './routes-helpers'
import type { LegacyTransportRequest } from './routes-helpers'
export type { LegacyTransportRequest } from './routes-helpers'
import { catalogRoutes } from './routes-catalog'
import { searchRoutes } from './routes-search'
import { sessionRoutes, setSessionEffort } from './routes-sessions'
import { settingsRoutes } from './routes-settings'
import { machineRoutes } from './routes-machine'
import { pushRoutes } from './routes-push'
import { draftRoutes } from './routes-drafts'
import { maintenanceRoutes } from './routes-maintenance'
import { sessionOpsRoutes } from './routes-session-ops'
import { agentSessionRoutes } from './routes-agent-sessions'
import { taskRoutes } from './routes-tasks'
import {
    ServedSchedules,
    oneShotTaskBody,
    pendingScheduledTask,
    pendingScheduledTasks,
    readScheduledSend,
    scheduledRow,
    scheduledTaskIdFor,
    settleGoneSchedules,
    taskIdOfScheduledMessage
} from './scheduled-send'
import { botRoutes } from './routes-bots'
import {
    BerryCoreBridge,
    CoreBridgeError,
    CoreRest,
    buildRestUrl,
    createBerryCoreBridge,
    isCoreBridgeError,
    isRecord,
    projectMessages,
    projectSession,
    projectSessionSummary,
    projectSessionView,
    toLegacyErrorBody
} from './index'
import type {
    BerryCoreBridgeOptions,
    CoreSessionViewModel,
    FetchLike,
    LegacySession,
    LegacySessionSummary,
    NormalizedSessionDto,
    ProjectionContext,
    QueryValue,
    WebSocketLike
} from './index'

// ---------------------------------------------------------------------------
// Legacy transport contract (shared with web/src/api/client.ts)
// ---------------------------------------------------------------------------


import type { CoreFacade as FacadeHost, HandlerResult, RouteContext, RouteDef } from './routes-helpers'
export type { FacadeHost, HandlerResult, RouteContext, RouteDef }

export function decodeSegment(raw: string): string {
    try {
        return decodeURIComponent(raw)
    } catch {
        throw new CoreBridgeError('Malformed path segment', { status: 400, code: 'invalid_path' })
    }
}

export function numericParam(raw: string | null): number | null {
    if (raw === null) return null
    const trimmed = raw.trim()
    if (!trimmed) return null
    const value = Number(trimmed)
    return Number.isFinite(value) ? Math.trunc(value) : null
}

export function clampInt(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, Math.trunc(value)))
}

export function parseBodyObject(req: LegacyTransportRequest): Record<string, unknown> {
    if (req.body === null || req.body === undefined || req.body === '') return {}
    if (typeof req.body !== 'string') {
        throw new CoreBridgeError('Invalid JSON body', { status: 400, code: 'invalid_json', hubMessage: 'Invalid JSON body' })
    }
    let parsed: unknown
    try {
        parsed = JSON.parse(req.body)
    } catch {
        throw new CoreBridgeError('Invalid JSON body', { status: 400, code: 'invalid_json', hubMessage: 'Invalid JSON body' })
    }
    if (parsed === null || parsed === undefined) return {}
    if (!isRecord(parsed)) {
        throw new CoreBridgeError('Request body must be a JSON object', { status: 400, code: 'invalid_json', hubMessage: 'Request body must be a JSON object' })
    }
    return parsed
}

export function badRequest(code: string, message: string): CoreBridgeError {
    return new CoreBridgeError(`HTTP 400 Bad Request: ${JSON.stringify({ error: { code, message } })}`, {
        status: 400,
        code,
        hubMessage: message
    })
}

export function contextForProjection(facade: FacadeHost): ProjectionContext {
    return { now: facade.now() }
}

export function asSummary(legacy: LegacySessionSummary): SessionSummary {
    return legacy as unknown as SessionSummary
}

export function asSession(legacy: LegacySession): Session {
    return legacy as unknown as Session
}

export function projectHealth(raw: unknown): HubHealthResponse {
    const record = isRecord(raw) ? raw : {}
    const status = typeof record.status === 'string' ? record.status : 'ok'
    const protocolVersion = typeof record.protocolVersion === 'number' ? record.protocolVersion : 0
    const out: HubHealthResponse = { status, protocolVersion }
    if (typeof record.apiVersion === 'number') out.apiVersion = record.apiVersion
    if (typeof record.version === 'string' || record.version === null) out.version = record.version
    if (typeof record.build === 'string' && record.build.trim().length > 0) out.build = record.build.trim()
    if (isRecord(record.hub) && typeof record.hub.version === 'string') {
        out.hub = {
            version: record.hub.version,
            ...(typeof record.hub.buildNumber === 'number' ? { buildNumber: record.hub.buildNumber } : {}),
            ...(typeof record.hub.gitSha === 'string' && record.hub.gitSha ? { gitSha: record.hub.gitSha } : {}),
            ...(typeof record.hub.builtAt === 'string' && record.hub.builtAt ? { builtAt: record.hub.builtAt } : {}),
            ...(typeof record.hub.channel === 'string' && record.hub.channel ? { channel: record.hub.channel } : {}),
            ...(typeof record.hub.target === 'string' && record.hub.target ? { target: record.hub.target } : {}),
        }
    }
    if (
        isRecord(record.api)
        && typeof record.api.apiVersion === 'number'
        && typeof record.api.protocolVersion === 'number'
        && typeof record.api.eventSchemaVersion === 'number'
    ) {
        out.api = {
            apiVersion: record.api.apiVersion,
            protocolVersion: record.api.protocolVersion,
            eventSchemaVersion: record.api.eventSchemaVersion,
        }
    }
    return out
}

export interface LegacyFeaturesPayload {
    githubPrAwareness: { enabled: boolean; source: 'env' | 'file' | 'default' }
    prChipDisplay: PrChipDisplayProfile
    inputTranslation?: { available: boolean }
    toolSemantics?: unknown
    /**
     * Legacy telemetry uplink capability bit. The Rust hub's
     * `POST /api/v1/telemetry/events` expects a different body than the old
     * SDK sends, so core mode keeps this false (the old SDK then disables
     * itself cleanly instead of posting to an unbridged `/api/telemetry/events`).
     */
    telemetry: boolean
    telemetryLevel: number
}

function featureEnabled(raw: unknown, name: string): boolean {
    if (!isRecord(raw) || !Array.isArray(raw.features)) return false
    for (const entry of raw.features) {
        if (isRecord(entry) && entry.name === name) return entry.enabled === true
    }
    return false
}

/**
 * Map the Rust hub's `{features:[{name,enabled}]}` onto the old Web's
 * `/api/features` payload. The old shell only reads four keys:
 *   - `githubPrAwareness.enabled` → PR chips / link-PR menu (Rust hub: false),
 *   - `prChipDisplay` → chip profile (defaults),
 *   - `inputTranslation.available` → per-session input translation (false),
 *   - `toolSemantics` → tool-card labels (undefined → built-in catalog),
 * plus `telemetry` / `telemetryLevel` consumed by the old telemetry SDK.
 * bots / voice / files / git / terminal / agent-terminal / passkey / usage /
 * search / tasks / skills / attachments / export / scratchlist have no entry
 * in this payload; they are degraded by the route table instead.
 */
export function projectFeatures(raw: unknown): LegacyFeaturesPayload {
    return {
        githubPrAwareness: {
            enabled: featureEnabled(raw, 'githubProxy') || featureEnabled(raw, 'githubPrAwareness'),
            source: 'default'
        },
        prChipDisplay: DEFAULT_PR_CHIP_DISPLAY,
        inputTranslation: { available: false },
        telemetry: false,
        telemetryLevel: 0
    }
}

function finiteNumber(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function nonNegativeNumber(value: unknown): number | undefined {
    const n = finiteNumber(value)
    return n !== undefined && n >= 0 ? n : undefined
}

function percentNumber(value: unknown): number | undefined {
    const n = finiteNumber(value)
    return n !== undefined ? Math.max(0, Math.min(100, Math.round(n))) : undefined
}

/**
 * Normalize the runner's `capabilities.hostHealth` snapshot (legacy raw
 * counters, plus the newer canonical keys) into the `Machine.health` shape
 * the web presents. Returns null when nothing usable was reported.
 */
export function projectHostHealth(raw: unknown): MachineHealth | null {
    if (!isRecord(raw)) return null
    const collectedAt = finiteNumber(raw.collectedAt) ?? finiteNumber(raw.capturedAt) ?? 0
    const cpuCountRaw = nonNegativeNumber(raw.cpuCount ?? raw.cpuCores)
    const cpuCount = cpuCountRaw !== undefined && cpuCountRaw >= 1 ? Math.max(1, Math.round(cpuCountRaw)) : undefined
    const load1m = nonNegativeNumber(raw.load1m ?? raw.load1)
    const cpuPercent = percentNumber(raw.cpuPercent)
    let memoryPercent = percentNumber(raw.memoryPercent)
    if (memoryPercent === undefined) {
        const total = nonNegativeNumber(raw.memoryTotalBytes)
        const available = nonNegativeNumber(raw.memoryAvailableBytes)
        if (total !== undefined && total > 0 && available !== undefined) {
            memoryPercent = Math.max(0, Math.min(100, Math.round(((total - Math.min(total, available)) / total) * 100)))
        }
    }
    const uptimeSeconds = nonNegativeNumber(raw.uptimeSeconds)
    const diskTotalBytes = nonNegativeNumber(raw.diskTotalBytes)
    const diskAvailableBytes = nonNegativeNumber(raw.diskAvailableBytes)
    let diskUsedBytes = nonNegativeNumber(raw.diskUsedBytes)
    if (diskUsedBytes === undefined && diskTotalBytes !== undefined && diskAvailableBytes !== undefined) {
        diskUsedBytes = Math.max(0, diskTotalBytes - Math.min(diskTotalBytes, diskAvailableBytes))
    }
    const hasAnyMetric = cpuPercent !== undefined
        || memoryPercent !== undefined
        || uptimeSeconds !== undefined
        || load1m !== undefined
        || diskTotalBytes !== undefined
    if (!hasAnyMetric) return null
    return {
        collectedAt,
        ...(cpuCount !== undefined ? { cpuCount } : {}),
        ...(load1m !== undefined ? { load1m } : {}),
        ...(cpuPercent !== undefined ? { cpuPercent } : {}),
        ...(memoryPercent !== undefined ? { memoryPercent } : {}),
        ...(uptimeSeconds !== undefined ? { uptimeSeconds } : {}),
        ...(diskTotalBytes !== undefined ? { diskTotalBytes } : {}),
        ...(diskUsedBytes !== undefined ? { diskUsedBytes } : {}),
        ...(diskAvailableBytes !== undefined ? { diskAvailableBytes } : {}),
    }
}

export function projectMachine(raw: unknown): Machine {
    const record = isRecord(raw) ? raw : {}
    const id = typeof record.id === 'string' ? record.id : ''
    const namespace = typeof record.namespace === 'string' ? record.namespace : 'default'
    const name = typeof record.name === 'string' && record.name.length > 0 ? record.name : undefined
    const createdAt = typeof record.createdAt === 'number' ? record.createdAt : 0
    const updatedAt = typeof record.updatedAt === 'number' ? record.updatedAt : createdAt
    const lastSeenAt = typeof record.lastSeenAt === 'number' ? record.lastSeenAt : null
    const online = record.onlineState === 'online'
    const runnerVersion = typeof record.runnerVersion === 'string' ? record.runnerVersion : ''
    const capabilities = isRecord(record.capabilities) ? record.capabilities : {}
    // A Rust runner reports its build (`buildLabel`, a commit short hash) and
    // the unified app version. The hash belongs in the build field/upgrade
    // matching, never in the user-facing "CLI" number: the machine picker
    // must show a semantic version (e.g. 0.2.87), not a 8-char code.
    const buildLabel = typeof capabilities.buildLabel === 'string' ? capabilities.buildLabel.trim() : ''
    const capabilityVersion = typeof capabilities.cliVersion === 'string' ? capabilities.cliVersion.trim() : ''
    const appVersion = (() => {
        try {
            return typeof __APP_VERSION__ === 'string' && __APP_VERSION__.trim().length > 0 ? __APP_VERSION__.trim() : ''
        } catch {
            return ''
        }
    })()
    const cliVersion = capabilityVersion
        || (buildLabel && appVersion ? appVersion : '')
        || runnerVersion
        || buildLabel
    const metadata: MachineMetadata = {
        host: name ?? id,
        platform: (() => {
            if (typeof record.platform === 'string' && record.platform.length > 0) return record.platform
            if (typeof capabilities.platform === 'string' && capabilities.platform.length > 0) {
                return capabilities.platform
            }
            return 'unknown'
        })(),
        happyCliVersion: cliVersion,
        ...(buildLabel ? { runnerBuild: buildLabel } : {})
    }
    if (name) metadata.displayName = name
    // Berry 2.1 (`WB-P13` & `RC-M8`): surface Runner-reported workspaceRoots
    // (unlocking WorkspaceBrowser) and hostHealth snapshot in Machine metadata.
    if (Array.isArray(capabilities.workspaceRoots)) {
        const roots = capabilities.workspaceRoots.filter(
            (r): r is string => typeof r === 'string' && r.trim().length > 0
        )
        if (roots.length > 0) {
            (metadata as Record<string, unknown>).workspaceRoots = roots
        }
    }
    const health = projectHostHealth(isRecord(record.health) ? record.health : capabilities.hostHealth)
    if (isRecord(capabilities.hostHealth)) {
        (metadata as Record<string, unknown>).hostHealth = capabilities.hostHealth
    }
    if (Array.isArray(record.capabilities)) {
        const capabilities = record.capabilities.filter((item): item is string => typeof item === 'string')
        if (capabilities.length > 0) metadata.capabilities = capabilities
    } else if (record.capabilities && typeof record.capabilities === 'object') {
        // New Rust runner advertises an object ({terminal, streaming, ...}); the
        // legacy shell's skew banner checks the required machine-capability
        // strings. The bridge implements availability checks and degrades the
        // rest, so advertise the two required capabilities to avoid a false
        // "runner too old" banner (and the click-blocking status stack).
        metadata.capabilities = ['agent-availability', 'cursor-chat-store-status']
        // A runner that says which build it is (`buildSha256`) can be brought
        // to another over the wire (`runner.upgrade`): the page offers that.
        if (typeof capabilities.buildSha256 === 'string' && capabilities.buildSha256.length > 0) {
            metadata.capabilities = ['agent-availability', 'cursor-chat-store-status', 'upgrade-runner']
        }
    }
    const runnerState = online
        ? {
            status: 'running',
            ...(typeof capabilities.pid === 'number' ? { pid: capabilities.pid } : {}),
            ...(typeof capabilities.startedAt === 'number' ? { startedAt: capabilities.startedAt } : {}),
            ...(isRecord(capabilities.upgrade) ? { upgrade: capabilities.upgrade } : {})
        }
        : null
    return {
        id,
        namespace,
        seq: 0,
        createdAt,
        updatedAt,
        active: online,
        activeAt: lastSeenAt ?? updatedAt,
        metadata,
        metadataVersion: updatedAt,
        runnerState,
        runnerStateVersion: updatedAt,
        ...(health ? { health } : {})
    } as Machine
}

export function normalizeAttachmentRefs(raw: unknown): Array<{ fileId: string; filename?: string; mime?: string; size?: number }> {
    if (!Array.isArray(raw)) return []
    const out: Array<{ fileId: string; filename?: string; mime?: string; size?: number }> = []
    for (const item of raw) {
        if (!isRecord(item)) continue
        // The legacy upload adapter sends `{id, path}` where `path` is what the
        // upload endpoint returned. In core mode uploads return a Rust hub
        // `file_<hex>` id as `path`, so prefer it over the client-local `id`.
        const fileId = typeof item.fileId === 'string' && item.fileId.length > 0
            ? item.fileId
            : (hubFileIdOfPath(item.path)
                ?? (typeof item.id === 'string' && item.id.length > 0 ? item.id : null))
        if (!fileId) continue
        const ref: { fileId: string; filename?: string; mime?: string; size?: number } = { fileId }
        if (typeof item.filename === 'string') ref.filename = item.filename
        const mime = typeof item.mime === 'string' ? item.mime : (typeof item.mimeType === 'string' ? item.mimeType : null)
        if (mime) ref.mime = mime
        if (typeof item.size === 'number' && Number.isFinite(item.size)) ref.size = item.size
        out.push(ref)
    }
    return out
}


export function coreRequest(
    ctx: RouteContext,
    method: string,
    path: string,
    options: { query?: Record<string, string | number | boolean | null | undefined>; body?: unknown; timeoutMs?: number | null } = {}
): Promise<unknown> {
    const rest = ctx.facade.getRestClient(ctx.token)
    return rest.request(method, path, {
        query: options.query,
        body: options.body,
        signal: ctx.signal,
        timeoutMs: options.timeoutMs !== undefined ? options.timeoutMs : ctx.timeoutMs
    })
}

export async function fetchSessionDto(
    ctx: RouteContext,
    bridge: BerryCoreBridge,
    sessionId: string
): Promise<NormalizedSessionDto> {
    const raw = await coreRequest(ctx, 'GET', `/api/v1/sessions/${encodeURIComponent(sessionId)}`)
    const dtoRaw = isRecord(raw) && isRecord(raw.session) ? raw.session : null
    const dto = dtoRaw ? bridge.rememberSessionDto(dtoRaw) : null
    if (!dto) {
        throw new CoreBridgeError('HTTP 404 Not Found: {"error":{"code":"session_not_found","message":"session not found"}}', {
            status: 404,
            code: 'session_not_found',
            hubMessage: 'Session not found'
        })
    }
    return dto
}

export async function ensureSessionDto(
    ctx: RouteContext,
    bridge: BerryCoreBridge,
    sessionId: string
): Promise<NormalizedSessionDto> {
    return bridge.getSessionDto(sessionId) ?? await fetchSessionDto(ctx, bridge, sessionId)
}

export function viewFor(bridge: BerryCoreBridge, sessionId: string): CoreSessionViewModel | null {
    const vm = bridge.view(sessionId)
    return vm && vm.sessionId === sessionId ? vm : null
}

export async function ensureView(ctx: RouteContext, bridge: BerryCoreBridge, sessionId: string): Promise<CoreSessionViewModel> {
    let vm = viewFor(bridge, sessionId)
    if (vm) return vm
    const dto = await fetchSessionDto(ctx, bridge, sessionId)
    try {
        await bridge.loadSnapshot(sessionId, { signal: ctx.signal, light: true })
    } catch (error) {
        if (isCoreBridgeError(error) && error.status === 404) throw error
        // Keep a readable fallback below (e.g. snapshot unavailable); the old
        // page still gets the DTO projection instead of crashing.
    }
    vm = viewFor(bridge, sessionId)
    if (vm) return vm
    const fallback = projectSessionView({
        sessionId,
        epoch: dto.epoch,
        lastSeq: dto.lastSeq,
        title: dto.title
    }, dto)
    if (fallback) return fallback
    throw new CoreBridgeError('Session view is unavailable', { status: 502, code: 'core_view_unavailable' })
}

async function summarizeBridgeSessions(
    ctx: RouteContext,
    bridge: ReturnType<FacadeHost['ensureBridge']>,
    sessions: ReadonlyArray<{ id: string }>,
    onlineMachineIds?: ReadonlySet<string>
): Promise<SessionSummary[]> {
    const summaries: SessionSummary[] = []
    for (const item of sessions) {
        const dto = bridge.getSessionDto(item.id) ?? item
        const vm = viewFor(bridge, item.id)
        const projectionCtx = { ...contextForProjection(ctx.facade), onlineMachineIds }
        if (vm) summaries.push(asSummary(projectSessionSummary(dto, vm.raw, projectionCtx)))
        else summaries.push(asSummary(projectSessionSummary(dto, null, projectionCtx)))
    }
    return sortSessionSummaries(summaries)
}

export async function listSummaries(ctx: RouteContext, limit: number = 500, onlineIds?: ReadonlySet<string>): Promise<SessionSummary[]> {
    const onlineMachineIds = onlineIds ?? cachedOnlineMachineIds(ctx)
    const bridge = ctx.facade.ensureBridge(ctx.token)
    const namespace = ctx.facade.namespaceForToken(ctx.token)
    const result = await bridge.listSessions({
        limit,
        archived: 'all',
        namespace: namespace ?? undefined,
        signal: ctx.signal
    })
    return await summarizeBridgeSessions(ctx, bridge, result.sessions, onlineMachineIds)
}

/** The list read that keeps the hub's ETag: an unchanged list answers `304`. */
export async function listSummariesConditional(
    ctx: RouteContext,
    ifNoneMatch?: string
): Promise<{ notModified: boolean; etag: string | null; summaries: SessionSummary[] | null }> {
    const bridge = ctx.facade.ensureBridge(ctx.token)
    const namespace = ctx.facade.namespaceForToken(ctx.token)
    const out = await bridge.listSessionsConditional({
        limit: 500,
        archived: 'all',
        namespace: namespace ?? undefined,
        signal: ctx.signal,
        ifNoneMatch
    })
    if (out.notModified) return { notModified: true, etag: out.etag, summaries: null }
    const summaries = await summarizeBridgeSessions(
        ctx,
        bridge,
        out.result?.sessions ?? [],
        cachedOnlineMachineIds(ctx)
    )
    return { notModified: false, etag: out.etag, summaries }
}

export async function listMachines(ctx: RouteContext): Promise<Machine[]> {
    const namespace = ctx.facade.namespaceForToken(ctx.token)
    const raw = await coreRequest(ctx, 'GET', '/api/v1/machines', {
        query: namespace ? { namespace } : undefined
    })
    if (!isRecord(raw) || !Array.isArray(raw.machines)) {
        throw new CoreBridgeError('Invalid machines response', { status: 502, code: 'invalid_machines_response' })
    }
    const machines = raw.machines.filter(isRecord).map(projectMachine)
    const tokenKey = ctx.token ?? ''
    this_facade_online(ctx).set(tokenKey, new Set(machines.filter((m) => m.active).map((m) => m.id)))
    return machines
}

function this_facade_online(ctx: RouteContext): Map<string, Set<string>> {
    return ctx.facade.onlineMachineSets
}

export function cachedOnlineMachineIds(ctx: RouteContext): ReadonlySet<string> | undefined {
    return ctx.facade.onlineMachineSets.get(ctx.token ?? '')
}

export async function getFeaturesPayload(ctx: RouteContext): Promise<LegacyFeaturesPayload> {
    const raw = await coreRequest(ctx, 'GET', '/api/v1/features')
    return projectFeatures(raw)
}
