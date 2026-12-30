/**
 * What the owner's maintenance page asks: large uploads in chunks, a
 * machine's runner restarted or brought to a newer build, every session
 * restarted at once, the database pruned, the hub upgraded.
 *
 * Each rule is the hub's where it has one — the chunked upload
 * (`/api/v1/files/uploads…`), a runner restarting (`hub.local`) or sent to a
 * build the hub keeps (`/api/v1/runner-builds`, `runner.upgrade`), a run over
 * the sessions (`/api/v1/maintenance/session-restarts`), the retention prune
 * (`/api/v1/maintenance/prune`) — and this module speaks the page's shapes
 * around it. What the Rust stack does not have yet — pruning by message
 * count, an upgrade of the hub — is answered as plainly, in the page's own
 * shape, instead of a 501 on the page.
 */

import { CoreBridgeError, isCoreBridgeError, isRecord } from './index'
import { coreRequest, parseBodyObject } from './routes-helpers'
import type { HandlerResult, RouteContext, RouteDef } from './routes-helpers'

const ID = '([^/]+)'
const enc = encodeURIComponent

type Row = Record<string, unknown>

function text(value: unknown): string {
    return typeof value === 'string' ? value : ''
}

function number(value: unknown): number {
    return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function strings(value: unknown): string[] {
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

/** The bytes of a request body, as the hub takes a chunk or a file. */
async function bodyBytes(ctx: RouteContext): Promise<Uint8Array> {
    const body = ctx.req.body
    if (body === null || body === undefined) return new Uint8Array()
    if (body instanceof Uint8Array) return body
    if (typeof body === 'string') return new TextEncoder().encode(body)
    return new Uint8Array(await new Response(body as BodyInit).arrayBuffer())
}

/** The build a machine's runner runs, as the page names it: what its build
 * was called, else its version; '' when that cannot be read. */
async function runnerBuildLabel(ctx: RouteContext, machineId: string): Promise<string> {
    try {
        const machines = await coreRequest(ctx, 'GET', '/api/v1/machines')
        const machine = isRecord(machines) && Array.isArray(machines.machines)
            ? machines.machines.find((item) => isRecord(item) && item.id === machineId)
            : undefined
        const capabilities = isRecord(machine) && isRecord(machine.capabilities) ? machine.capabilities : {}
        return text(capabilities.buildLabel) || (isRecord(machine) ? text(machine.runnerVersion) : '')
    } catch {
        // The upgrade itself says what is wrong when it is.
        return ''
    }
}

// ---------------------------------------------------------------------------
// Chunked upload: the hub's files API, step for step
// ---------------------------------------------------------------------------

async function hubRaw(ctx: RouteContext, method: string, path: string, init: { query?: Record<string, string>; body?: Uint8Array; json?: Row } = {}): Promise<{ status: number; body: Row }> {
    const res = await ctx.facade.rawFetch(method, path, {
        query: init.query,
        headers: init.json !== undefined
            ? { 'content-type': 'application/json' }
            : init.body !== undefined ? { 'content-type': 'application/octet-stream' } : undefined,
        body: init.json !== undefined ? JSON.stringify(init.json) : (init.body as unknown as BodyInit),
        token: ctx.token,
        signal: ctx.signal,
        timeoutMs: null
    })
    let body: Row = {}
    try {
        body = (await res.json()) as Row
    } catch {
        body = {}
    }
    return { status: res.status, body }
}

function failure(status: number, body: Row, fallback: string): Row {
    const error = isRecord(body.error) ? body.error : {}
    return {
        success: false,
        error: text(error.message) || `${fallback} (HTTP ${status})`,
        code: text(error.code) || `http_${status}`
    }
}

export const maintenanceRoutes: RouteDef[] = [
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${ID}/uploads$`),
        name: 'initChunkedUpload',
        handler: async (ctx) => {
            const sessionId = ctx.params[0]!
            const body = parseBodyObject(ctx.req)
            const filename = text(body.filename).trim()
            const mimeType = text(body.mimeType) || 'application/octet-stream'
            const size = number(body.size)
            if (!filename || size <= 0) {
                return { body: { success: false, error: 'filename and size are required', code: 'upload_invalid_chunk' } }
            }
            const answer = await hubRaw(ctx, 'POST', '/api/v1/files/uploads', {
                json: { filename, mimeType, size, sessionId }
            })
            if (answer.status >= 400) return { body: failure(answer.status, answer.body, 'Chunked upload could not start') }
            return {
                body: {
                    success: true,
                    uploadId: text(answer.body.uploadId),
                    chunkSize: number(answer.body.chunkSize),
                    maxUploadBytes: number(answer.body.maxUploadBytes)
                }
            }
        }
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${ID}/uploads/${ID}/chunk$`),
        name: 'uploadFileChunk',
        handler: async (ctx) => {
            const uploadId = ctx.params[1]!
            const index = ctx.query.get('index') ?? ''
            if (!/^\d+$/.test(index)) {
                return { body: { success: false, error: 'chunk index is required', code: 'upload_invalid_chunk' } }
            }
            const answer = await hubRaw(ctx, 'PUT', `/api/v1/files/uploads/${enc(uploadId)}/chunks/${index}`, {
                body: await bodyBytes(ctx)
            })
            if (answer.status >= 400) return { body: failure(answer.status, answer.body, 'The chunk was not taken') }
            return { body: { success: true, receivedBytes: number(answer.body.receivedBytes) } }
        }
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${ID}/uploads/${ID}/finalize$`),
        name: 'finalizeChunkedUpload',
        handler: async (ctx) => {
            const uploadId = ctx.params[1]!
            const answer = await hubRaw(ctx, 'POST', `/api/v1/files/uploads/${enc(uploadId)}/complete`, { json: {} })
            if (answer.status >= 400) return { body: failure(answer.status, answer.body, 'The upload could not be finished') }
            return { body: { success: true, path: text(answer.body.fileId) } }
        }
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${ID}/uploads/${ID}/abort$`),
        name: 'abortChunkedUpload',
        handler: async (ctx) => {
            const uploadId = ctx.params[1]!
            const answer = await hubRaw(ctx, 'DELETE', `/api/v1/files/uploads/${enc(uploadId)}`)
            if (answer.status === 404) return { body: { success: true } }
            if (answer.status >= 400) return { body: failure(answer.status, answer.body, 'The upload could not be aborted') }
            return { body: { success: true } }
        }
    },

    // --- a machine's runner ---------------------------------------------------
    {
        method: 'POST',
        pattern: new RegExp(`^/api/machines/${ID}/restart-runner$`),
        name: 'restartMachineRunner',
        handler: async (ctx) => {
            try {
                const raw = await coreRequest(ctx, 'POST', `/api/v1/machines/${enc(ctx.params[0]!)}/restart-runner`, { body: {}, timeoutMs: null })
                return { body: { message: isRecord(raw) && typeof raw.message === 'string' ? raw.message : 'the machine\'s runner is restarting' } }
            } catch (error) {
                if (isCoreBridgeError(error) && error.code === 'method_not_found') {
                    throw new CoreBridgeError(
                        'HTTP 409 Conflict: {"error":{"code":"runner_too_old","message":"This machine\'s runner is of a build that cannot restart itself; replace it and start it again by hand."}}',
                        { status: 409, code: 'runner_too_old', hubMessage: 'This machine\'s runner is of a build that cannot restart itself; replace it and start it again by hand.' }
                    )
                }
                throw error
            }
        }
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/machines/${ID}/upgrade-runner$`),
        name: 'upgradeMachineRunner',
        handler: async (ctx) => {
            // The machine's runner is sent to the newest build the hub keeps
            // for its platform: it fetches it, checks it against the hash the
            // hub states, and changes to it at once or when nothing is running.
            const machineId = ctx.params[0]!
            const currentVersion = await runnerBuildLabel(ctx, machineId)
            // The modes are the hub's: `idle` waits for a quiet moment;
            // `stalled` stops the turns nobody is driving and sends their
            // prompts again once the runner is on the new build; `forced`
            // stops everything first; `resume` does that and sends the cut
            // turns' prompts again; `drain` holds new prompts for a moment so
            // the machine runs dry. Omitted mode is the hub's default
            // (stalled). An explicit mode must reach the hub as itself, not
            // as an omitted field. `force`/`resume` booleans stay accepted
            // from older pages.
            const request = parseBodyObject(ctx.req)
            const requested = typeof request.mode === 'string' ? request.mode.trim() : null
            const named = requested === 'idle' || requested === 'stalled' || requested === 'drain' ? requested : null
            const forced = requested === 'forced' || request.force === true
            const resume = requested === 'resume' || request.resume === true
            const mode = resume ? 'resume' : forced ? 'forced' : named
            let raw: unknown
            try {
                raw = await coreRequest(ctx, 'POST', `/api/v1/machines/${enc(machineId)}/upgrade-runner`, { body: mode ? { mode } : {}, timeoutMs: null })
            } catch (error) {
                if (isCoreBridgeError(error) && error.status === 401) throw error
                const reason = error instanceof Error ? error.message : String(error)
                return { body: { status: 'error', currentVersion, message: reason } }
            }
            const answer = isRecord(raw) ? raw : {}
            const build = isRecord(answer.build) ? answer.build : {}
            const targetVersion = text(build.version)
            const message = text(answer.message)
            if (text(answer.state) === 'current') {
                return {
                    body: {
                        status: 'up-to-date',
                        currentVersion: targetVersion || currentVersion,
                        ...(targetVersion ? { targetVersion } : {}),
                        message
                    }
                }
            }
            // `restarting`: the build is in place and the runner is starting
            // again on it; anything else is in place beside it, to be changed
            // to when nothing is running.
            const restarting = text(answer.state) === 'restarting'
            return {
                body: {
                    status: 'upgraded',
                    currentVersion,
                    ...(targetVersion ? { targetVersion } : {}),
                    message,
                    handoffTriggered: restarting,
                    phase: restarting ? 'installed' : 'pending'
                }
            }
        }
    },

    // --- every session restarted at once ----------------------------------------
    {
        method: 'POST',
        pattern: /^\/api\/maintenance\/sessions\/restart-all$/,
        name: 'runSessionRestartAll',
        handler: async (ctx) => {
            const body = parseBodyObject(ctx.req)
            const request: Row = {}
            if (Array.isArray(body.machineIds)) request.machineIds = strings(body.machineIds)
            if (Array.isArray(body.sessionIds)) request.sessionIds = strings(body.sessionIds)
            if (typeof body.includeBusy === 'boolean') request.includeBusy = body.includeBusy
            if (body.dryRun === true) request.dryRun = true
            const raw = await coreRequest(ctx, 'POST', '/api/v1/maintenance/session-restarts', { body: request, timeoutMs: null })
            if (body.dryRun === true) {
                const plan = isRecord(raw) && isRecord(raw.plan) ? raw.plan : {}
                return { body: { plan, counts: isRecord(raw) && isRecord(raw.counts) ? raw.counts : { total: 0, queued: 0, skipped: 0, byReason: {} } } }
            }
            return { body: { runId: text(isRecord(raw) ? raw.runId : ''), status: 'running' } }
        }
    },
    {
        method: 'GET',
        pattern: /^\/api\/maintenance\/sessions\/restart-all$/,
        name: 'getCurrentSessionRestartRun',
        handler: async (ctx) => {
            const raw = await coreRequest(ctx, 'GET', '/api/v1/maintenance/session-restarts')
            const current = isRecord(raw) ? raw.current : null
            return { body: { current: isRecord(current) ? current : null } }
        }
    },
    {
        method: 'GET',
        pattern: new RegExp(`^/api/maintenance/sessions/restart-all/${ID}$`),
        name: 'getSessionRestartRun',
        handler: async (ctx) => {
            const raw = await coreRequest(ctx, 'GET', `/api/v1/maintenance/session-restarts/${enc(ctx.params[0]!)}`)
            if (!isRecord(raw) || !isRecord(raw.run)) {
                throw new CoreBridgeError('HTTP 404 Not Found: {"error":{"code":"run_not_found","message":"The run is not here any more"}}', {
                    status: 404, code: 'run_not_found', hubMessage: 'The run is not here any more'
                })
            }
            return { body: raw.run }
        }
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/maintenance/sessions/restart-all/${ID}/cancel$`),
        name: 'cancelSessionRestartRun',
        handler: async (ctx) => {
            await coreRequest(ctx, 'POST', `/api/v1/maintenance/session-restarts/${enc(ctx.params[0]!)}/cancel`, { body: {} })
            return { body: { cancelling: true } }
        }
    },

    // --- the database pruned ----------------------------------------------------
    {
        method: 'GET',
        pattern: /^\/api\/maintenance\/db-prune$/,
        name: 'dbPruneStatus',
        handler: async (ctx) => ({ body: await pruneStatus(ctx) })
    },
    {
        method: 'POST',
        pattern: /^\/api\/maintenance\/db-prune$/,
        name: 'dbPrune',
        handler: async (ctx) => {
            const body = parseBodyObject(ctx.req)
            // The Rust hub keeps history by age, not by message count: a plan by count finds nothing, and says so.
            if (body.dryRun !== false) {
                return { body: { dryRun: true, policy: prunePolicy(), dbSizeBytes: 0, freelistPages: 0, totalPrunableMessages: 0, sessions: [] } }
            }
            const raw = await coreRequest(ctx, 'POST', '/api/v1/maintenance/prune', { body: {}, timeoutMs: null })
            const report = isRecord(raw) ? raw : {}
            const stats = {
                prunedSessions: number(report.archivedSessions),
                prunedMessages: number(report.archivedSessionMessages),
                prunedSearchEntries: 0,
                prunedOrphanLookupRows: 0,
                prunedOrphanShortRows: 0,
                prunedOrphanFtsRows: 0,
                prunedEvents: number(report.events) + number(report.archivedSessionEvents),
                batchesExecuted: 1,
                yieldsExecuted: 0,
                incrementalVacuumRan: false,
                aborted: false
            }
            const runId = `prune_${ctx.facade.now()}`
            return {
                body: {
                    started: true as const,
                    runId,
                    status: { ...(await pruneStatus(ctx)), running: false, runId, lastRunAt: ctx.facade.now(), lastError: null, lastStats: stats }
                }
            }
        }
    },
    {
        method: 'POST',
        pattern: /^\/api\/maintenance\/db-prune\/cancel$/,
        name: 'cancelDbPrune',
        handler: async () => ({ body: { ok: true } })
    },

    // --- the hub upgraded ---------------------------------------------------------
    {
        method: 'GET',
        pattern: /^\/api\/maintenance\/hub-upgrade$/,
        name: 'hubUpgradeStatus',
        handler: async (ctx) => ({ body: await upgradeStatus(ctx) })
    },
    {
        method: 'POST',
        pattern: /^\/api\/maintenance\/hub-upgrade$/,
        name: 'hubUpgrade',
        handler: async (ctx) => ({ body: await upgradeStatus(ctx) })
    },
    {
        method: 'POST',
        pattern: /^\/api\/maintenance\/hub-upgrade\/cancel$/,
        name: 'cancelHubUpgrade',
        handler: async () => ({ body: { ok: true } })
    }
]

/** The retention the Rust hub prunes by, in the page's terms: nothing is cut by count. */
function prunePolicy(): Row {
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

async function pruneStatus(ctx: RouteContext): Promise<Row> {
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

/** The Rust hub is put on its host by hand; there is no upgrade over the wire to show. */
async function upgradeStatus(ctx: RouteContext): Promise<Row> {
    let currentVersion = ''
    try {
        const health = await coreRequest(ctx, 'GET', '/health')
        currentVersion = isRecord(health) ? text(health.version) : ''
    } catch (error) {
        if (isCoreBridgeError(error) && error.status === 401) throw error
    }
    const now = ctx.facade.now()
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
