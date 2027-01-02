/**
 * Native `/api/v1` adapters for the owner's maintenance page (W2-03/W3-02):
 * chunked uploads, runner restart/upgrade, restart-all runs, database prune
 * and hub upgrade. Moved out of `core-bridge/routes-maintenance.ts` so the
 * legacy RouteDefs and their facade wiring can be deleted; shapes stay the
 * page's.
 */

import type {
    AbortChunkedUploadResponse,
    DbPruneDryRunResponse,
    DbPruneRunRequest,
    DbPruneStatus,
    HubUpgradeRequest,
    HubUpgradeStatus,
    InitChunkedUploadRequest,
    InitChunkedUploadResponse,
    UploadChunkResponse,
    UploadFileResponse,
    UpgradeRunnerRequest,
    UpgradeRunnerResponse
} from '@/types/api'
import { ApiError } from './clientTypes'
import type { SessionRestartAllRequest, SessionRestartPlanCounts, SessionRestartRun, SessionRestartRunStarted } from './clientTypes'
import {
    coreNativeError,
    coreNativeErrorMessage,
    coreNativeErrorStatus,
    isRecord,
    legacyFailure,
    nativeUploadToCoreHub,
    type CoreNativeTransport
} from './coreNative'

const enc = encodeURIComponent

function text(value: unknown): string {
    return typeof value === 'string' ? value : ''
}

function number(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function strings(value: unknown): string[] {
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

// ---------------------------------------------------------------------------
// Uploads
// ---------------------------------------------------------------------------

export async function nativeInitChunkedUpload(
    t: CoreNativeTransport,
    sessionId: string,
    payload: InitChunkedUploadRequest,
    options?: { signal?: AbortSignal; timeoutMs?: number | null }
): Promise<InitChunkedUploadResponse> {
    const filename = text(payload.filename).trim()
    const mimeType = text(payload.mimeType) || 'application/octet-stream'
    const size = number(payload.size) ?? 0
    if (!filename || size <= 0) {
        return { success: false, error: 'filename and size are required', code: 'upload_invalid_chunk' }
    }
    const answer = await t.raw('POST', '/api/v1/files/uploads', {
        body: JSON.stringify({ filename, mimeType, size, sessionId }),
        headers: { 'content-type': 'application/json' },
        signal: options?.signal
    })
    if (answer.status >= 400) return legacyFailure(answer.status, answer.json, 'Chunked upload could not start') as unknown as InitChunkedUploadResponse
    const body = isRecord(answer.json) ? answer.json : {}
    return {
        success: true,
        uploadId: text(body.uploadId),
        chunkSize: number(body.chunkSize) ?? 0,
        maxUploadBytes: number(body.maxUploadBytes) ?? 0
    }
}

export async function nativeUploadFileChunk(
    t: CoreNativeTransport,
    uploadId: string,
    index: number,
    chunk: Blob | ArrayBuffer | Uint8Array,
    options?: { signal?: AbortSignal }
): Promise<UploadChunkResponse> {
    if (!Number.isInteger(index) || index < 0) {
        return { success: false, error: 'chunk index is required', code: 'upload_invalid_chunk' }
    }
    const answer = await t.raw('PUT', `/api/v1/files/uploads/${enc(uploadId)}/chunks/${index}`, {
        body: chunk as unknown as BodyInit,
        headers: { 'content-type': 'application/octet-stream' },
        signal: options?.signal
    })
    if (answer.status >= 400) return legacyFailure(answer.status, answer.json, 'The chunk was not taken') as unknown as UploadChunkResponse
    const body = isRecord(answer.json) ? answer.json : {}
    return { success: true, receivedBytes: number(body.receivedBytes) ?? 0 }
}

export async function nativeFinalizeChunkedUpload(
    t: CoreNativeTransport,
    uploadId: string,
    options?: { signal?: AbortSignal }
): Promise<UploadFileResponse> {
    const answer = await t.raw('POST', `/api/v1/files/uploads/${enc(uploadId)}/complete`, {
        body: JSON.stringify({}),
        headers: { 'content-type': 'application/json' },
        signal: options?.signal
    })
    if (answer.status >= 400) return legacyFailure(answer.status, answer.json, 'The upload could not be finished') as unknown as UploadFileResponse
    const body = isRecord(answer.json) ? answer.json : {}
    return { success: true, path: text(body.fileId) }
}

export async function nativeAbortChunkedUpload(t: CoreNativeTransport, uploadId: string): Promise<AbortChunkedUploadResponse> {
    const answer = await t.raw('DELETE', `/api/v1/files/uploads/${enc(uploadId)}`)
    if (answer.status === 404) return { success: true }
    if (answer.status >= 400) return legacyFailure(answer.status, answer.json, 'The upload could not be aborted') as unknown as AbortChunkedUploadResponse
    return { success: true }
}

/** Legacy single upload (`POST /api/sessions/:id/upload`) on the hub's files API. */
export async function nativeLegacyUploadFile(
    t: CoreNativeTransport,
    sessionId: string,
    filename: string,
    bytes: Uint8Array,
    mimeType: string
): Promise<UploadFileResponse> {
    const result = await nativeUploadToCoreHub(t, { sessionId, filename, bytes, mimeType })
    return result.ok
        ? { success: true, path: result.fileId }
        : { success: false, error: result.message ?? 'Upload failed', code: result.code ?? 'upload_failed' }
}

// ---------------------------------------------------------------------------
// A machine's runner
// ---------------------------------------------------------------------------

/** The build a machine's runner runs, as the page names it. */
async function runnerBuildLabel(t: CoreNativeTransport, machineId: string): Promise<string> {
    try {
        const raw = await t.request('GET', '/api/v1/machines')
        const machines = isRecord(raw) && Array.isArray(raw.machines) ? raw.machines.filter(isRecord) : []
        const machine = machines.find((item) => item.id === machineId)
        const capabilities = machine && isRecord(machine.capabilities) ? machine.capabilities : {}
        return text(capabilities.buildLabel) || (machine ? text(machine.runnerVersion) : '')
    } catch {
        return ''
    }
}

export async function nativeRestartMachineRunner(t: CoreNativeTransport, machineId: string): Promise<{ message: string }> {
    try {
        const raw = await t.request('POST', `/api/v1/machines/${enc(machineId)}/restart-runner`, { body: {}, timeoutMs: null })
        return { message: isRecord(raw) && typeof raw.message === 'string' ? raw.message : "the machine's runner is restarting" }
    } catch (error) {
        if (error instanceof ApiError && error.code === 'method_not_found') {
            throw coreNativeError(
                409,
                'runner_too_old',
                "This machine's runner is of a build that cannot restart itself; replace it and start it again by hand."
            )
        }
        throw error
    }
}

export async function nativeUpgradeRunner(
    t: CoreNativeTransport,
    machineId: string,
    request: UpgradeRunnerRequest
): Promise<UpgradeRunnerResponse> {
    const currentVersion = await runnerBuildLabel(t, machineId)
    const flags = request as Record<string, unknown>
    const requested = typeof request.mode === 'string' ? request.mode.trim() : null
    const named = requested === 'idle' || requested === 'stalled' || requested === 'drain' ? requested : null
    const forced = requested === 'forced' || flags.force === true
    const resume = requested === 'resume' || flags.resume === true
    const mode = resume ? 'resume' : forced ? 'forced' : named
    let raw: unknown
    try {
        raw = await t.request('POST', `/api/v1/machines/${enc(machineId)}/upgrade-runner`, {
            body: mode ? { mode } : {},
            timeoutMs: null
        })
    } catch (error) {
        if (coreNativeErrorStatus(error) === 401) throw error
        return { status: 'error', currentVersion, message: coreNativeErrorMessage(error) }
    }
    const answer = isRecord(raw) ? raw : {}
    const build = isRecord(answer.build) ? answer.build : {}
    const targetVersion = text(build.version)
    const message = text(answer.message)
    if (text(answer.state) === 'current') {
        return {
            status: 'up-to-date',
            currentVersion: targetVersion || currentVersion,
            ...(targetVersion ? { targetVersion } : {}),
            message
        }
    }
    const restarting = text(answer.state) === 'restarting'
    return {
        status: 'upgraded',
        currentVersion,
        ...(targetVersion ? { targetVersion } : {}),
        message,
        handoffTriggered: restarting,
        phase: restarting ? 'installed' : 'pending'
    }
}

// ---------------------------------------------------------------------------
// Every session restarted at once
// ---------------------------------------------------------------------------

function restartBody(body: SessionRestartAllRequest): Record<string, unknown> {
    const request: Record<string, unknown> = {}
    if (Array.isArray(body.machineIds)) request.machineIds = strings(body.machineIds)
    if (Array.isArray(body.sessionIds)) request.sessionIds = strings(body.sessionIds)
    if (typeof body.includeBusy === 'boolean') request.includeBusy = body.includeBusy
    if (body.dryRun === true) request.dryRun = true
    return request
}

export async function nativeRunSessionRestartAll(
    t: CoreNativeTransport,
    body: SessionRestartAllRequest = {}
): Promise<SessionRestartRunStarted> {
    const raw = await t.request('POST', '/api/v1/maintenance/session-restarts', {
        body: restartBody(body),
        timeoutMs: null
    })
    return { runId: text(isRecord(raw) ? raw.runId : ''), status: 'running' }
}

export async function nativePreviewSessionRestartAll(
    t: CoreNativeTransport,
    body: SessionRestartAllRequest = {},
    options?: { signal?: AbortSignal }
): Promise<{ plan?: unknown; counts: SessionRestartPlanCounts }> {
    const raw = await t.request('POST', '/api/v1/maintenance/session-restarts', {
        body: { ...restartBody(body), dryRun: true },
        signal: options?.signal
    })
    const plan = isRecord(raw) && isRecord(raw.plan) ? raw.plan : undefined
    const counts = isRecord(raw) && isRecord(raw.counts)
        ? raw.counts as unknown as SessionRestartPlanCounts
        : { total: 0, queued: 0, skipped: 0, byReason: {} }
    return { ...(plan !== undefined ? { plan } : {}), counts }
}

export async function nativeCurrentSessionRestartRun(
    t: CoreNativeTransport,
    options?: { signal?: AbortSignal }
): Promise<{ current: SessionRestartRun | null }> {
    const raw = await t.request('GET', '/api/v1/maintenance/session-restarts', { signal: options?.signal })
    const current = isRecord(raw) ? raw.current : null
    return { current: isRecord(current) ? current as unknown as SessionRestartRun : null }
}

export async function nativeSessionRestartRun(
    t: CoreNativeTransport,
    runId: string,
    options?: { signal?: AbortSignal }
): Promise<SessionRestartRun> {
    const raw = await t.request('GET', `/api/v1/maintenance/session-restarts/${enc(runId)}`, { signal: options?.signal })
    if (!isRecord(raw) || !isRecord(raw.run)) {
        throw coreNativeError(404, 'run_not_found', 'The run is not here any more')
    }
    return raw.run as unknown as SessionRestartRun
}

export async function nativeCancelSessionRestartRun(t: CoreNativeTransport, runId: string): Promise<{ cancelling: true }> {
    await t.request('POST', `/api/v1/maintenance/session-restarts/${enc(runId)}/cancel`, { body: {} })
    return { cancelling: true }
}

// ---------------------------------------------------------------------------
// The database pruned
// ---------------------------------------------------------------------------

function prunePolicy(): Record<string, unknown> {
    return {
        activeKeepMessages: 100_000,
        archivedKeepMessages: 100_000,
        eventsRetentionHours: 24 * 30,
        incrementalVacuumPages: 1,
        batchSize: 500,
        yieldMs: 0,
        protectPinned: true
    }
}

function pruneStatus(t: CoreNativeTransport): Record<string, unknown> {
    return {
        enabled: true,
        running: false,
        runId: null,
        intervalMs: 24 * 60 * 60 * 1000,
        policy: prunePolicy(),
        dbSizeBytes: 0,
        freelistPages: 0,
        autoVacuum: 0,
        lastRunAt: null,
        lastError: null,
        lastStats: null
    }
}

export async function nativeDbPruneStatus(t: CoreNativeTransport): Promise<DbPruneStatus> {
    return pruneStatus(t) as unknown as DbPruneStatus
}

export async function nativeDbPruneDryRun(
    request: Omit<DbPruneRunRequest, 'dryRun'> & { dryRun?: boolean } = {}
): Promise<DbPruneDryRunResponse> {
    return {
        dryRun: true,
        policy: prunePolicy(),
        dbSizeBytes: 0,
        freelistPages: 0,
        totalPrunableMessages: 0,
        sessions: []
    } as unknown as DbPruneDryRunResponse
}

export async function nativeDbPruneStart(t: CoreNativeTransport): Promise<{ started: true; runId: string; status: DbPruneStatus }> {
    const raw = await t.request('POST', '/api/v1/maintenance/prune', { body: {}, timeoutMs: null })
    const report = isRecord(raw) ? raw : {}
    const n = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0)
    const stats = {
        prunedSessions: n(report.archivedSessions),
        prunedMessages: n(report.archivedSessionMessages),
        prunedSearchEntries: 0,
        prunedOrphanLookupRows: 0,
        prunedOrphanShortRows: 0,
        prunedOrphanFtsRows: 0,
        prunedEvents: n(report.events) + n(report.archivedSessionEvents),
        batchesExecuted: 1,
        yieldsExecuted: 0,
        incrementalVacuumRan: false,
        aborted: false
    }
    const now = t.now()
    const runId = `prune_${now}`
    return {
        started: true,
        runId,
        status: {
            ...pruneStatus(t),
            running: false,
            runId,
            lastRunAt: now,
            lastError: null,
            lastStats: stats
        } as unknown as DbPruneStatus
    }
}

export async function nativeCancelDbPrune(): Promise<void> {
    // Nothing is running to cancel: the hub prunes in one call.
}

// ---------------------------------------------------------------------------
// The hub upgraded
// ---------------------------------------------------------------------------

async function hubVersion(t: CoreNativeTransport): Promise<string> {
    try {
        const raw = await t.raw('GET', '/health')
        if (isRecord(raw.json) && typeof raw.json.version === 'string' && raw.json.version.trim()) return raw.json.version.trim()
    } catch (error) {
        if (coreNativeErrorStatus(error) === 401) throw error
    }
    return 'core'
}

async function upgradeStatus(t: CoreNativeTransport): Promise<HubUpgradeStatus> {
    const currentVersion = await hubVersion(t)
    const now = t.now()
    return {
        phase: 'idle',
        mode: 'idle',
        currentVersion,
        targetVersion: null,
        startedAt: now,
        updatedAt: now,
        message: 'The Rust hub is put on its host by hand (see the cutover record); it is not upgraded over the wire.'
    }
}

export async function nativeHubUpgradeStatus(t: CoreNativeTransport): Promise<HubUpgradeStatus> {
    return upgradeStatus(t)
}

export async function nativeHubUpgrade(t: CoreNativeTransport, _request: HubUpgradeRequest): Promise<HubUpgradeStatus> {
    return upgradeStatus(t)
}

export async function nativeCancelHubUpgrade(): Promise<void> {
    // No over-the-wire hub upgrade exists to cancel.
}
