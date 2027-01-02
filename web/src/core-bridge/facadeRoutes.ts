import { AGENT_MESSAGE_PAYLOAD_TYPE } from '@berry/protocol'
import { sortSessionSummaries } from '@/lib/sessionListOrder'
import type { MessagesResponse, SessionSummary, SyncEvent } from '@/types/api'
import { CoreAuth, parseLegacyAccessToken } from './auth'
import { publishBridgeEvent } from './events'
import { UNRESOLVED_DELIVERY, projectNoticeLine, projectToolCallMessage, projectToolImages, projectToolResultMessage } from './projections'
import { projectArtifactFile } from './projectionSession'
import { degradeRoutes } from './routes-degrade'
import { asFiniteNumber, asString, bridgeHttpError, hubFileIdOfPath } from './routes-helpers'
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
import { botRoutes } from './routes-bots'
import { recordSlowOperation } from '@/lib/webDiagnostics'
import {
    oneShotTaskBody,
    pendingScheduledTask,
    pendingScheduledTasks,
    readScheduledSend,
    scheduledRow,
    scheduledTaskIdFor,
    settleGoneSchedules,
    taskIdOfScheduledMessage
} from './scheduled-send'
import {
    CoreBridgeError,
    isCoreBridgeError,
    isRecord,
    projectMessages,
    projectSession
} from './index'
import {
    asSession,
    asSummary,
    badRequest,
    cachedOnlineMachineIds,
    clampInt,
    contextForProjection,
    coreRequest,
    decodeSegment,
    getFeaturesPayload,
    normalizeAttachmentRefs,
    numericParam,
    parseBodyObject,
    projectHealth,
    projectMachine,
    viewFor,
    type RouteContext,
    ensureSessionDto,
    ensureView,
    fetchSessionDto,
    listMachines,
    listSummaries,
    listSummariesConditional,
    type HandlerResult,
    type RouteDef,
} from './facadeHelpers'

// ---------------------------------------------------------------------------
// Route handlers (P0 set, DESIGN §6.3)
// ---------------------------------------------------------------------------

const SESSION_ID = '([^/]+)'
const REQUEST_ID = '([^/]+)'

export const routes: RouteDef[] = [
    {
        method: 'GET',
        pattern: /^\/health$/,
        name: 'getHealth',
        handler: async (ctx) => {
            const rest = ctx.facade.getRestClient(ctx.token)
            const raw = await rest.request('GET', '/health', { signal: ctx.signal, timeoutMs: ctx.timeoutMs })
            return { body: projectHealth(raw) }
        }
    },
    {
        method: 'GET',
        pattern: /^\/api\/features$/,
        name: 'getFeatures',
        handler: async (ctx) => ({ body: await getFeaturesPayload(ctx) })
    },
    {
        method: 'PATCH',
        pattern: /^\/api\/features$/,
        name: 'patchFeatures',
        // The Rust hub has no PATCH /features; GitHub PR awareness stays off.
        // Answering the current projected payload keeps the old Settings
        // toggle from turning into a 501 toast (the next 30s poll re-reads it).
        handler: async (ctx) => ({ body: await getFeaturesPayload(ctx) })
    },
    {
        method: 'GET',
        pattern: /^\/api\/bootstrap$/,
        name: 'getBootstrap',
        handler: async (ctx) => {
            const [machines, features] = await Promise.all([
                listMachines(ctx),
                getFeaturesPayload(ctx)
            ])
            const onlineIds = new Set(machines.filter((m) => m.active).map((m) => m.id))
            const sessions = await listSummaries(ctx, 500, onlineIds)
            return {
                body: {
                    sessions,
                    machines,
                    features,
                }
            }
        }
    },
    {
        method: 'GET',
        pattern: /^\/api\/sessions$/,
        name: 'getSessions',
        // The one route the old page polls every 5–15 s: carry the hub's ETag
        // and answer a matching If-None-Match with 304 (the old ApiClient
        // answers it from the rows it holds).
        handler: async (ctx) => {
            const ifNoneMatch = ctx.req.headers?.['if-none-match']
            const list = await listSummariesConditional(ctx, ifNoneMatch)
            const headers = list.etag ? { etag: list.etag } : undefined
            if (list.notModified) return { status: 304, headers }
            return { body: { sessions: list.summaries ?? [] }, headers }
        }
    },
    // W1.6 static session routes (content-search, scratchlist-status, …) must
    // be matched before the generic `/api/sessions/:id` GET below.
    // Session operations and what a session's machine does for the page
    // (fork, rewind, restart, clear, receipts, skills, files, Git): before
    // the generic `/api/sessions/:id` reads and before any degradation.
    ...draftRoutes,
    ...maintenanceRoutes,
    ...sessionOpsRoutes,
    ...machineRoutes,
    ...agentSessionRoutes,
    ...searchRoutes,
    ...pushRoutes,
    ...degradeRoutes,
    {
        method: 'GET',
        pattern: new RegExp(`^/api/sessions/${SESSION_ID}$`),
        name: 'getSession',
        handler: async (ctx) => {
            const sessionId = ctx.params[0]!
            const bridge = ctx.facade.ensureBridge(ctx.token)
            const dto = await fetchSessionDto(ctx, bridge, sessionId)
            let vm = viewFor(bridge, sessionId)
            if (!vm) {
                try {
                    await bridge.loadSnapshot(sessionId, { signal: ctx.signal, light: true })
                } catch (error) {
                    if (isCoreBridgeError(error) && error.status === 404) throw error
                    // Fall through to the DTO-only projection.
                }
                vm = viewFor(bridge, sessionId)
            }
            const onlineMachineIds = cachedOnlineMachineIds(ctx)
            const projectionCtx = { ...contextForProjection(ctx.facade), onlineMachineIds }
            if (vm) {
                const reprojected = vm.raw
                    ? projectSession(dto, vm.raw, projectionCtx)
                    : projectSession(dto, null, projectionCtx)
                return { body: { session: asSession(reprojected) } }
            }
            return { body: { session: asSession(projectSession(dto, null, projectionCtx)) } }
        }
    },
    {
        method: 'PATCH',
        pattern: new RegExp(`^/api/sessions/${SESSION_ID}$`),
        name: 'patchSession',
        handler: async (ctx) => {
            const sessionId = ctx.params[0]!
            const body = parseBodyObject(ctx.req)
            // What the page changes on a session: its name and whether that
            // name is locked, and whether its input is translated before it
            // reaches the agent. A lock is changed on its own when the name
            // stays (`name` absent), so the two are read separately.
            const named = body.name !== undefined
            const locked = typeof body.titleLocked === 'boolean'
            const translated = typeof body.translateInput === 'boolean'
            if (!named && !locked && !translated) {
                throw new CoreBridgeError(
                    `HTTP 501 Not Implemented: legacy PATCH /api/sessions/:id fields ${Object.keys(body).join(',') || '(none)'} are not bridged yet`,
                    { status: 501, code: 'core_route_unmapped', hubMessage: 'legacy session patch not bridged yet' }
                )
            }
            const bridge = ctx.facade.ensureBridge(ctx.token)
            const hubBody: Record<string, unknown> = {}
            // A name (`null` or empty clears it) goes to the hub as the title.
            if (named) hubBody.title = typeof body.name === 'string' ? body.name.trim() : ''
            if (locked) hubBody.titleLocked = body.titleLocked
            if (translated) {
                // Send only the key being changed: the hub merges it atomically
                // so a cached (or absent) full metadata blob cannot erase pin
                // mode, native session ids, model effort, etc.
                hubBody.metadataPatch = { translateInput: body.translateInput }
            }
            const raw = await coreRequest(ctx, 'PATCH', `/api/v1/sessions/${encodeURIComponent(sessionId)}`, {
                body: hubBody
            })
            if (isRecord(raw) && isRecord(raw.session)) bridge.rememberSessionDto(raw.session)
            return { body: { ok: true } }
        }
    },
    {
        method: 'DELETE',
        pattern: new RegExp(`^/api/sessions/${SESSION_ID}$`),
        name: 'deleteSession',
        handler: async (ctx) => {
            const sessionId = ctx.params[0]!
            const path = `/api/v1/sessions/${encodeURIComponent(sessionId)}`
            try {
                await coreRequest(ctx, 'DELETE', path)
            } catch (error) {
                if (isCoreBridgeError(error) && error.status === 409 && error.code === 'session_not_archived') {
                    await coreRequest(ctx, 'PATCH', path, { body: { status: 'archived' } })
                    await coreRequest(ctx, 'DELETE', path)
                } else {
                    throw error
                }
            }
            return { body: { ok: true } }
        }
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${SESSION_ID}/archive$`),
        name: 'archiveSession',
        handler: async (ctx) => {
            const sessionId = ctx.params[0]!
            const raw = await coreRequest(ctx, 'PATCH', `/api/v1/sessions/${encodeURIComponent(sessionId)}`, {
                body: { status: 'archived' }
            })
            if (isRecord(raw) && isRecord(raw.session)) ctx.facade.ensureBridge(ctx.token).rememberSessionDto(raw.session)
            return { body: { ok: true } }
        }
    },
    {
        method: 'PATCH',
        pattern: new RegExp(`^/api/sessions/${SESSION_ID}/summary$`),
        name: 'updateSessionSummary',
        handler: async (ctx) => {
            const sessionId = ctx.params[0]!
            const body = parseBodyObject(ctx.req)
            const text = typeof body.text === 'string' ? body.text.trim() : ''
            // The page sends the lock along with the text; it is kept when it comes.
            const raw = await coreRequest(ctx, 'PATCH', `/api/v1/sessions/${encodeURIComponent(sessionId)}`, {
                body: {
                    title: text,
                    ...(typeof body.titleLocked === 'boolean' ? { titleLocked: body.titleLocked } : {})
                }
            })
            if (isRecord(raw) && isRecord(raw.session)) ctx.facade.ensureBridge(ctx.token).rememberSessionDto(raw.session)
            return { body: { ok: true } }
        }
    },
    {
        method: 'PUT',
        pattern: new RegExp(`^/api/sessions/${SESSION_ID}/pin$`),
        name: 'setSessionPinMode',
        handler: async (ctx) => {
            const sessionId = ctx.params[0]!
            const body = parseBodyObject(ctx.req)
            const mode = typeof body.mode === 'string' ? body.mode : 'none'
            const bridge = ctx.facade.ensureBridge(ctx.token)
            // The old Web pins in two scopes: project (the hub's `pinned`)
            // and global (kept in the session's metadata as `globalPinned`);
            // a mode is exclusive, so picking one clears the other. The hub
            // merges metadataPatch atomically, so concurrent metadata writers
            // (model, effort, runner native ids) are never overwritten.
            const raw = await coreRequest(ctx, 'PATCH', `/api/v1/sessions/${encodeURIComponent(sessionId)}`, {
                body: {
                    pinned: mode === 'project',
                    metadataPatch: { globalPinned: mode === 'global' }
                }
            })
            if (isRecord(raw) && isRecord(raw.session)) bridge.rememberSessionDto(raw.session)
            return { body: { ok: true } }
        }
    },
    {
        method: 'PUT',
        pattern: new RegExp(`^/api/sessions/${SESSION_ID}/read-state$`),
        name: 'updateSessionReadState',
        handler: async (ctx) => {
            const sessionId = ctx.params[0]!
            const body = parseBodyObject(ctx.req)
            const bridge = ctx.facade.ensureBridge(ctx.token)
            const kind = body.type === 'unread' ? 'unread' : 'read'
            const cached = bridge.getSessionDto(sessionId)
            const dto = await fetchSessionDto(ctx, bridge, sessionId)
            // A queued read made before a clear/rewind carries the old epoch's
            // watermark; revisions restart per epoch, so such a floor must not
            // be carried into the new one.
            const cachedReadSeq = cached && cached.epoch === dto.epoch ? cached.lastReadSeq ?? 0 : 0
            const hubBody: Record<string, unknown> = { type: kind }
            if (typeof body.expectedVersion === 'number' && Number.isFinite(body.expectedVersion)) {
                hubBody.expectedVersion = Math.trunc(body.expectedVersion)
            }
            let requestedReadSeq: number | null = null
            if (kind === 'read') {
                const wanted = typeof body.readRevision === 'number' && Number.isFinite(body.readRevision)
                    ? Math.trunc(body.readRevision)
                    : dto.lastSeq
                // Reads are monotonic: a queued/stale lower revision must never
                // pull the server watermark back below another device's read.
                const floor = Math.max(dto.lastReadSeq ?? 0, cachedReadSeq)
                requestedReadSeq = clampInt(Math.max(wanted, floor), 0, Math.max(0, dto.lastSeq))
                hubBody.readRevision = requestedReadSeq
            }
            const raw = await coreRequest(ctx, 'PUT', `/api/v1/sessions/${encodeURIComponent(sessionId)}/read-state`, {
                body: hubBody
            })
            const applied = isRecord(raw) && typeof raw.lastReadSeq === 'number'
                ? raw.lastReadSeq
                : (requestedReadSeq ?? dto.lastReadSeq ?? 0)
            const manualUnread = isRecord(raw) && typeof raw.manualUnread === 'boolean'
                ? raw.manualUnread
                : kind === 'unread'
            const version = isRecord(raw) && typeof raw.version === 'number'
                ? raw.version
                : (dto.readStateVersion ?? applied)
            const unreadCount = isRecord(raw) && typeof raw.unreadCount === 'number' ? raw.unreadCount : null
            const safeInt = (value: number): number => (
                Number.isSafeInteger(value) && value >= 0 ? value : Math.max(0, Math.trunc(Number.isFinite(value) ? value : 0))
            )
            const readRevision = safeInt(applied)
            const readStateVersion = safeInt(version)
            const readState = { readRevision, manualUnread, version: readStateVersion }
            bridge.patchSessionDto(sessionId, {
                lastReadSeq: readRevision,
                ...(unreadCount !== null ? { unreadCount } : {}),
                manualUnread,
                readStateVersion
            })
            // The page's own summary holds the read state it last saw from a
            // list read; announcing the acknowledged state keeps its version
            // and manual flag current at once, instead of waiting for the next
            // poll to catch up with the write it just made.
            publishBridgeEvent(bridge, {
                type: 'session-updated',
                sessionId,
                data: { readState }
            } as unknown as SyncEvent)
            return { body: { readState } }
        }
    },
    {
        method: 'GET',
        pattern: new RegExp(`^/api/sessions/${SESSION_ID}/messages$`),
        name: 'getMessages',
        handler: getMessagesHandler
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${SESSION_ID}/messages$`),
        name: 'sendMessage',
        handler: async (ctx) => {
            const sessionId = ctx.params[0]!
            const body = parseBodyObject(ctx.req)
            const scheduled = readScheduledSend(body, ctx.facade.now())
            if (!scheduled.ok) throw badRequest('invalid_request', scheduled.message)
            const text = typeof body.text === 'string' ? body.text : ''
            if (!text) throw badRequest('invalid_request', 'text must be a non-empty string')
            const localId = typeof body.localId === 'string' && body.localId.length > 0 ? body.localId : undefined
            const bridge = ctx.facade.ensureBridge(ctx.token)
            if (scheduled.scheduledAt !== null) {
                // A message for a time of the person's own is a task that runs
                // once, on the hub's schedule (`./scheduled-send`). The hub
                // keeps the client id too, so a page that lost this answer
                // asks again under it and gets the same task. The page's own
                // optimistic copy goes, and the hub's pending row — under the
                // id the sent row will have — takes its place at once.
                const created = await coreRequest(ctx, 'POST', `/api/v1/sessions/${encodeURIComponent(sessionId)}/tasks`, {
                    body: oneShotTaskBody(text, scheduled.scheduledAt, localId)
                })
                const task = pendingScheduledTask(isRecord(created) ? created.task : null)
                if (task) {
                    const row = scheduledRow(task)
                    ctx.facade.servedSchedules.note(sessionId, [row.id])
                    if (localId) {
                        publishBridgeEvent(bridge, {
                            type: 'message-cancelled',
                            sessionId,
                            messageId: localId
                        } as unknown as SyncEvent)
                    }
                    publishBridgeEvent(bridge, { type: 'message-received', sessionId, message: row } as unknown as SyncEvent)
                }
                return { body: {} }
            }
            const attachments = normalizeAttachmentRefs(body.attachments)
            const commandId = typeof body.commandId === 'string' && body.commandId.length > 0 ? body.commandId : undefined
            const command = await bridge.sendPrompt(sessionId, text, localId, {
                ...(attachments.length > 0 ? { attachments } : {}),
                ...(commandId ? { commandId } : {})
            })
            // The Rust hub emits `prompt.consumed` only when a queued prompt is
            // dequeued; a prompt dispatched directly gets no acknowledgement
            // event. The old Web keeps its optimistic row out of the timeline
            // (invokedAt === null) until `messages-consumed` arrives, so publish
            // that acknowledgement here for the immediate-dispatch case. Queued
            // prompts still wait for the hub's own prompt.consumed event.
            if (localId && command.state === 'dispatched') {
                publishBridgeEvent(bridge, {
                    type: 'messages-consumed',
                    sessionId,
                    localIds: [localId],
                    invokedAt: ctx.facade.now()
                } as unknown as SyncEvent)
            }
            return { body: {} }
        }
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${SESSION_ID}/messages/queued-state$`),
        name: 'getQueuedState',
        handler: async (ctx) => {
            const sessionId = ctx.params[0]!
            const body = parseBodyObject(ctx.req)
            const localIds: string[] = []
            if (Array.isArray(body.localIds)) {
                for (const id of body.localIds) {
                    if (typeof id === 'string' && id.length > 0 && !localIds.includes(id)) localIds.push(id)
                }
            }
            const empty = { queuedLocalIds: [] as string[], indeterminateLocalIds: [] as string[], invokedLocalMessages: [] as Array<{ localId: string; invokedAt: number }> }
            if (localIds.length === 0) return { body: empty }
            // The hub's own facts, as the old hub answered from its rows: the
            // durable queue, what became of each prompt row, and the tasks
            // still waiting for their time — never a guess from what this
            // page happened to see.
            const base = `/api/v1/sessions/${encodeURIComponent(sessionId)}`
            const [queueRaw, statesRaw, tasksRaw] = await Promise.all([
                coreRequest(ctx, 'GET', `${base}/queue`),
                coreRequest(ctx, 'POST', `${base}/messages/states`, { body: { localIds } }),
                // A hub without the task routes hides the schedules, not the answer.
                coreRequest(ctx, 'GET', `${base}/tasks`).catch(() => null)
            ])
            const pendingSchedules = pendingScheduledTasks(tasksRaw)
            const items = isRecord(queueRaw) && Array.isArray(queueRaw.items) ? queueRaw.items.filter(isRecord) : []
            const queuedSet = new Set<string>()
            for (const item of items) {
                if (typeof item.clientMessageId === 'string') queuedSet.add(item.clientMessageId)
            }
            const states = new Map<string, { createdAt: number; invokedAt: number | null; deliveryState: string | null }>()
            const rows = isRecord(statesRaw) && Array.isArray(statesRaw.states) ? statesRaw.states.filter(isRecord) : []
            for (const state of rows) {
                const localId = asString(state.localId)
                if (localId === null) continue
                states.set(localId, {
                    createdAt: asFiniteNumber(state.createdAt) ?? 0,
                    invokedAt: asFiniteNumber(state.invokedAt),
                    deliveryState: asString(state.deliveryState)
                })
            }
            const queuedLocalIds: string[] = []
            const indeterminateLocalIds: string[] = []
            const invokedLocalMessages: Array<{ localId: string; invokedAt: number }> = []
            const cancelledLocalIds: string[] = []
            for (const localId of localIds) {
                if (scheduledTaskIdFor(pendingSchedules, localId) !== null) {
                    // A scheduled send still waiting for its time: the hub's
                    // task holds it, not the prompt queue. One whose task is
                    // gone or has fired falls through to the row's own answer.
                    queuedLocalIds.push(localId)
                    continue
                }
                const state = states.get(localId)
                if (state && state.invokedAt !== null) {
                    invokedLocalMessages.push({ localId, invokedAt: state.invokedAt })
                } else if (state && (state.deliveryState === 'dispatched' || state.deliveryState === 'sent')) {
                    // Handed to the runner: sent, the same way a page load
                    // shows it (placed at when it was made), so a page holding
                    // it as unconfirmed settles the same way on both paths.
                    invokedLocalMessages.push({ localId, invokedAt: state.createdAt })
                } else if (queuedSet.has(localId) || state?.deliveryState === 'queued') {
                    queuedLocalIds.push(localId)
                } else if (state && UNRESOLVED_DELIVERY.has(state.deliveryState ?? '')) {
                    // Never going to run, or unverifiable: the person decides.
                    indeterminateLocalIds.push(localId)
                } else if (state?.deliveryState === 'cancelled') {
                    // Cancelled here: the page drops it instead of going on
                    // asking whether it ran — the old hub's word for a prompt
                    // that will not be had.
                    cancelledLocalIds.push(localId)
                }
                // No row, `failed`: nothing of this page's to report.
            }
            return {
                body: {
                    queuedLocalIds,
                    indeterminateLocalIds,
                    invokedLocalMessages,
                    ...(cancelledLocalIds.length ? { cancelledBeforeArrivalLocalIds: cancelledLocalIds } : {})
                }
            }
        }
    },
    {
        method: 'DELETE',
        pattern: new RegExp(`^/api/sessions/${SESSION_ID}/messages/${REQUEST_ID}$`),
        name: 'cancelMessage',
        handler: async (ctx) => {
            const sessionId = ctx.params[0]!
            const messageId = ctx.params[1]!
            // A scheduled send still waiting for its time is the hub's task:
            // cancelling it deletes the task. (404 once it has fired — then
            // the prompt's own row is cancelled like any other below.)
            const scheduledTaskId = taskIdOfScheduledMessage(messageId)
            if (scheduledTaskId !== null) {
                let removed = true
                try {
                    await coreRequest(ctx, 'DELETE', `/api/v1/sessions/${encodeURIComponent(sessionId)}/tasks/${encodeURIComponent(scheduledTaskId)}`)
                } catch (error) {
                    if (!isCoreBridgeError(error) || error.status !== 404) throw error
                    removed = false
                }
                if (removed) return { body: { status: 'cancelled', localId: messageId } }
            }
            // The hub answers for the row itself — queued, left behind with no
            // queue row, taken by the agent (409 `not_queued`) or unknown (404
            // `queued_prompt_not_found`) — so cancelling always ends in an
            // answer from the record rather than from a queue snapshot.
            const raw = await coreRequest(ctx, 'POST', `/api/v1/sessions/${encodeURIComponent(sessionId)}/queue/${encodeURIComponent(messageId)}/cancel`)
            const cancelled = isRecord(raw) && raw.state === 'cancelled'
            if (!cancelled) throw bridgeHttpError(502, 'bad_gateway', 'The hub did not confirm the cancellation')
            return { body: { status: 'cancelled', localId: messageId } }
        }
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${SESSION_ID}/messages/${REQUEST_ID}/steer$`),
        name: 'steerMessage',
        handler: async (ctx) => {
            const sessionId = ctx.params[0]!
            const messageId = ctx.params[1]!
            await coreRequest(ctx, 'POST', `/api/v1/sessions/${encodeURIComponent(sessionId)}/queue/${encodeURIComponent(messageId)}/steer`)
            return { body: { status: 'steered', localId: messageId } }
        }
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${SESSION_ID}/abort$`),
        name: 'abortSession',
        handler: async (ctx) => {
            const sessionId = ctx.params[0]!
            const bridge = ctx.facade.ensureBridge(ctx.token)
            await bridge.cancel(sessionId, 'user')
            return { body: { ok: true } }
        }
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${SESSION_ID}/force-stop$`),
        name: 'forceStopSession',
        handler: async (ctx) => {
            const sessionId = ctx.params[0]!
            // Berry 2.1 (`WB-M1`): call Hub's real per-session force-stop
            // endpoint (cancel + negative-PGID kill + session.drop + queue drain).
            // Fall back cleanly to 501 only against older hubs returning 404/405.
            try {
                const raw = await coreRequest(
                    ctx,
                    'POST',
                    `/api/v1/sessions/${encodeURIComponent(sessionId)}/force-stop`,
                    { body: {} }
                ) as Record<string, unknown>
                return {
                    body: {
                        ok: raw.ok !== false,
                        outcome: typeof raw.outcome === 'string' ? raw.outcome : 'aborted',
                        pausedTasks: typeof raw.pausedTasks === 'number' ? raw.pausedTasks : 0
                    }
                }
            } catch (error) {
                if (isCoreBridgeError(error) && (error.status === 404 || error.status === 405)) {
                    const bridge = ctx.facade.ensureBridge(ctx.token)
                    await bridge.cancel(sessionId, 'user')
                    const view = bridge.view(sessionId)
                    if (view && !view.session.thinking) {
                        return { body: { ok: true, outcome: 'already-idle', pausedTasks: 0 } }
                    }
                    throw new CoreBridgeError(
                        'The hub cannot force-stop a single session; the stop request was sent — try again if the turn does not end.',
                        { status: 501, code: 'force_stop_unsupported' }
                    )
                }
                throw error
            }
        }
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${SESSION_ID}/resume$`),
        name: 'resumeSession',
        handler: async (ctx) => {
            const sessionId = ctx.params[0]!
            // Rust runners are persistent; there is no per-session resume call.
            return { body: { sessionId } }
        }
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${SESSION_ID}/permissions/${REQUEST_ID}/approve$`),
        name: 'approvePermission',
        handler: async (ctx) => {
            const sessionId = ctx.params[0]!
            const requestId = ctx.params[1]!
            const body = parseBodyObject(ctx.req)
            const bridge = ctx.facade.ensureBridge(ctx.token)
            const vm = await ensureView(ctx, bridge, sessionId)
            const pendingQuestion = vm.raw.questions.find((q) => q.requestId === requestId)
            const hasAnswers = body.answers !== undefined
            if (pendingQuestion || hasAnswers) {
                const answers = hasAnswers ? body.answers : (body.decision === 'denied' || body.decision === 'abort' ? null : undefined)
                await bridge.respondQuestion(sessionId, requestId, answers ?? null)
                return { body: { ok: true } }
            }
            const pending = vm.raw.pendingPermissions.find((p) => p.requestId === requestId)
            const options = Array.isArray(pending?.options) ? pending.options : []
            const decision = typeof body.decision === 'string' ? body.decision : undefined
            const allowTools = Array.isArray(body.allowTools) ? body.allowTools : undefined
            const wantsSession = decision === 'approved_for_session' || (allowTools !== undefined && allowTools.length > 0)
            const optionId = selectPermissionOption(options, wantsSession ? 'session' : 'approve')
            const payload = buildPermissionPayload(body, !optionId)
            await bridge.respondPermission(sessionId, requestId, optionId, payload !== undefined ? { payload } : {})
            return { body: { ok: true } }
        }
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${SESSION_ID}/permissions/${REQUEST_ID}/deny$`),
        name: 'denyPermission',
        handler: async (ctx) => {
            const sessionId = ctx.params[0]!
            const requestId = ctx.params[1]!
            const body = parseBodyObject(ctx.req)
            const bridge = ctx.facade.ensureBridge(ctx.token)
            const vm = await ensureView(ctx, bridge, sessionId)
            const pendingQuestion = vm.raw.questions.find((q) => q.requestId === requestId)
            if (pendingQuestion) {
                await bridge.respondQuestion(sessionId, requestId, null)
                return { body: { ok: true } }
            }
            const pending = vm.raw.pendingPermissions.find((p) => p.requestId === requestId)
            const options = Array.isArray(pending?.options) ? pending.options : []
            const decision = typeof body.decision === 'string' ? body.decision : 'denied'
            const optionId = decision === 'abort'
                ? null
                : (pickOptionId(options, ['reject_once', 'reject_always']) ?? (options.length > 0 ? null : null))
            await bridge.respondPermission(sessionId, requestId, optionId, { payload: { decision } })
            return { body: { ok: true } }
        }
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${SESSION_ID}/effort$`),
        name: 'setSessionEffort',
        handler: async (ctx) => setSessionEffort(ctx, ctx.params[0] ?? '')
    },
    {
        method: 'GET',
        pattern: /^\/api\/machines$/,
        name: 'getMachines',
        handler: async (ctx) => ({ body: { machines: await listMachines(ctx) } })
    },
    {
        method: 'POST',
        pattern: /^\/api\/visibility$/,
        name: 'setVisibility',
        // The page says it is on screen or hidden: told to the hub over the
        // page's connection, which decides by it whether to send a Web Push.
        handler: async (ctx) => {
            const body = parseBodyObject(ctx.req)
            ctx.facade.ensureBridge(ctx.token).setVisibility(body.visibility === 'visible')
            return { body: { ok: true } }
        }
    },
    {
        method: 'POST',
        pattern: /^\/api\/notices\/([^/]+)\/ack$/,
        name: 'ackNotice',
        handler: async (ctx) => {
            const noticeId = decodeSegment(ctx.params[0])
            const body = await coreRequest(
                ctx,
                'POST',
                `/api/v1/notices/${encodeURIComponent(noticeId)}/ack`,
            )
            return { body }
        }
    },
    // W1.6 session creation / model discovery / session setters.
    ...sessionRoutes,
    // Session tasks (C-06, H-14): the hub's scheduler behind the old routes.
    ...taskRoutes,
    // Bots (G-05, H-15): the hub's own routes under the old names.
    ...botRoutes,
    // W2.3 the model catalog: the Rust hub's own routes under their old names.
    ...catalogRoutes,
    // W1.6 settings / usage / maintenance safe routes.
    ...settingsRoutes
]

export function matchRoute(method: string, pathname: string): { def: RouteDef; params: string[] } | null {
    for (const def of routes) {
        if (def.method !== method) continue
        const match = def.pattern.exec(pathname)
        if (!match) continue
        return { def, params: match.slice(1) }
    }
    return null
}

function selectPermissionOption(
    options: Array<{ optionId?: string; kind?: string }>,
    intent: 'session' | 'approve'
): string | undefined {
    if (options.length === 0) return undefined
    const preferred = intent === 'session'
        ? ['allow_always', 'allow_once']
        : ['allow_once', 'allow_always']
    const picked = pickOptionId(options, preferred) ?? pickOptionId(options, ['allow_once', 'allow_always'])
    if (picked) return picked
    // Fall back to the first `allow_*` option.
    for (const option of options) {
        if (typeof option.kind === 'string' && option.kind.startsWith('allow') && typeof option.optionId === 'string') return option.optionId
    }
    return undefined
}

function pickOptionId(options: Array<{ optionId?: string; kind?: string }>, kinds: string[]): string | undefined {
    for (const kind of kinds) {
        const found = options.find((option) => option.kind === kind && typeof option.optionId === 'string' && option.optionId.length > 0)
        if (found?.optionId) return found.optionId
    }
    return undefined
}

function buildPermissionPayload(body: Record<string, unknown>, includeDefaultDecision: boolean): Record<string, unknown> | undefined {
    const payload: Record<string, unknown> = {}
    let hasExplicit = false
    if (body.decision !== undefined) {
        if (typeof body.decision === 'string') payload.decision = body.decision
        hasExplicit = true
    }
    if (body.mode !== undefined) {
        if (typeof body.mode === 'string') payload.mode = body.mode
        hasExplicit = true
    }
    if (body.allowTools !== undefined) {
        payload.allowTools = body.allowTools
        hasExplicit = true
    }
    if (body.answers !== undefined) {
        payload.answers = body.answers
        hasExplicit = true
    }
    if (!hasExplicit) return includeDefaultDecision ? { decision: 'approved' } : undefined
    if (payload.decision === undefined) payload.decision = 'approved'
    return payload
}

function hashString(input: string): string {
    let h1 = 0x811c9dc5
    let h2 = 0x01000193
    for (let i = 0; i < input.length; i += 1) {
        const code = input.charCodeAt(i)
        h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0
        h2 = Math.imul(h2 + code, 0x85ebca6b) >>> 0
    }
    return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0')
}

/** The largest page the old window paints a session's open from (`INITIAL_PAGE_SIZE` in its store). */
const FIRST_PAINT_PAGE_LIMIT = 20

function positionOfMessage(message: Record<string, unknown>): { at: number; seq: number } | null {
    const at = typeof message.createdAt === 'number' && Number.isFinite(message.createdAt) ? message.createdAt : null
    const seq = typeof message.seq === 'number' && Number.isFinite(message.seq) ? message.seq : null
    return at !== null && seq !== null ? { at, seq } : null
}

// ---------------------------------------------------------------------------
// Messages page from the hub's (epoch, seq) timeline (M7.4)
// ---------------------------------------------------------------------------

type PageRow = Record<string, unknown> & { id: string; createdAt: number }

/** The seq part of an `epoch:seq` timeline cursor (`null` when absent). */
function timelineCursorSeq(value: unknown): number | null {
    const text = asString(value)
    if (!text) return null
    const colon = text.lastIndexOf(':')
    const seq = Number(colon >= 0 ? text.slice(colon + 1) : text)
    return Number.isFinite(seq) ? seq : null
}

/** The hub's head: the newest message row's `(at, seq)` in the timeline. */
function timelineHead(hub: Record<string, unknown>): { at: number; seq: number } | null {
    const head = isRecord(hub.head) ? hub.head : null
    const at = head ? asFiniteNumber(head.at) : null
    const seq = head ? asFiniteNumber(head.seq) : null
    return at !== null && seq !== null ? { at, seq } : null
}

function timelineAt(row: PageRow): number {
    return typeof row.createdAt === 'number' && Number.isFinite(row.createdAt) ? row.createdAt : 0
}

/** The page's rows by the old window's own order: the moment, then the seq of rows that have one, then the id. */
function byTimelinePosition(left: PageRow, right: PageRow): number {
    if (left.createdAt !== right.createdAt) return left.createdAt - right.createdAt
    const leftSeq = typeof left.seq === 'number' ? left.seq : null
    const rightSeq = typeof right.seq === 'number' ? right.seq : null
    if (leftSeq !== null && rightSeq !== null && leftSeq !== rightSeq) return leftSeq - rightSeq
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
}

/**
 * Turn the hub's timeline rows into the old shell's rows: message rows pass
 * through unchanged, a tool call becomes its `tool-call:` row, its result the
 * `tool-result:` row and any `image:` rows, a thinking block the
 * `live-stream:` reasoning row, and a line the runner kept a `notice:` row —
 * the same rows (and ids) the live event stream gives them, so the window
 * merges the two as one. Hashes are computed over the rows that were read, so
 * a repeated poll keeps the same row objects.
 */
function legacyRowsFromTimeline(rows: unknown[]): {
    messageRows: Array<Record<string, unknown>>
    extraRows: PageRow[]
    rowHashes: Map<string, string>
} {
    const messageRows: Array<Record<string, unknown>> = []
    const extraRows: PageRow[] = []
    const rowHashes = new Map<string, string>()
    for (const item of rows) {
        if (!isRecord(item)) continue
        const kind = asString(item.kind)
        if (kind === 'message') {
            const id = asString(item.id)
            if (!id) continue
            const { kind: _kind, ...row } = item
            messageRows.push(row)
            rowHashes.set(id, hashString(JSON.stringify(item)))
            continue
        }
        if (kind === 'toolCall') {
            const startedAt = asFiniteNumber(item.startedAt)
            const callId = asString(item.callId) ?? asString(isRecord(item.tool) ? item.tool.callId : undefined)
            if (!callId || startedAt === null) continue
            const row = projectToolCallMessage(item.tool, startedAt) as unknown as PageRow | null
            if (!row) continue
            extraRows.push(row)
            rowHashes.set(row.id, hashString(JSON.stringify(row)))
            continue
        }
        if (kind === 'toolResult') {
            const completedAt = asFiniteNumber(item.completedAt)
            if (completedAt === null) continue
            const result = projectToolResultMessage(item.tool, completedAt) as unknown as PageRow | null
            if (result) {
                const row = { ...result, invokedAt: null }
                extraRows.push(row)
                rowHashes.set(row.id, hashString(JSON.stringify(row)))
            }
            for (const image of projectToolImages(item.tool, completedAt, AGENT_MESSAGE_PAYLOAD_TYPE)) {
                const row = image as unknown as PageRow
                extraRows.push(row)
                rowHashes.set(row.id, hashString(JSON.stringify(row)))
            }
            continue
        }
        if (kind === 'reasoning') {
            const id = asString(item.id)
            const startedAt = asFiniteNumber(item.startedAt)
            if (!id || startedAt === null) continue
            const row: PageRow = {
                id: `live-stream:${id}`,
                seq: null,
                localId: null,
                createdAt: startedAt,
                content: {
                    role: 'agent',
                    content: {
                        type: AGENT_MESSAGE_PAYLOAD_TYPE,
                        data: { type: 'reasoning', id, message: asString(item.text) ?? '' }
                    },
                    meta: { sentFrom: 'cli' }
                },
                invokedAt: null,
                role: 'assistant',
                text: null
            } as unknown as PageRow
            extraRows.push(row)
            rowHashes.set(row.id, hashString(JSON.stringify(row)))
            continue
        }
        if (kind === 'notice') {
            const id = asString(item.id)
            const at = asFiniteNumber(item.at)
            const message = asString(item.message)
            if (!id || at === null || !message) continue
            const row = projectNoticeLine(id, at, message) as unknown as PageRow
            extraRows.push(row)
            rowHashes.set(row.id, hashString(JSON.stringify(row)))
            continue
        }
        if (kind === 'artifactFile') {
            const at = asFiniteNumber(item.at) ?? Date.now()
            const seq = asFiniteNumber(item.seq)
            const projected = projectArtifactFile(item, AGENT_MESSAGE_PAYLOAD_TYPE)
            if (!projected) continue
            const row: PageRow = {
                id: projected.id,
                seq: seq ?? null,
                localId: null,
                createdAt: at,
                content: projected.content,
                invokedAt: null,
                role: 'assistant',
                text: null,
            } as unknown as PageRow
            extraRows.push(row)
            rowHashes.set(row.id, hashString(JSON.stringify(row)))
        }
    }
    return { messageRows, extraRows, rowHashes }
}

function emptyMessagesPage(
    direction: 'latest' | 'before' | 'after',
    limit: number,
    epoch: number
): Record<string, unknown> {
    return {
        direction, limit, epoch, reset: false,
        nextBeforeSeq: null, nextBeforeAt: null,
        nextAfterSeq: null, nextAfterAt: null,
        snapshotHeadSeq: null, snapshotHeadAt: null,
        hasMore: false
    }
}

async function getMessagesHandler(ctx: RouteContext): Promise<HandlerResult> {
    const sessionId = ctx.params[0]!
    const query = ctx.query
    const requestedLimit = numericParam(query.get('limit'))
    const limit = clampInt(requestedLimit ?? 50, 1, 200)
    const beforeSeq = numericParam(query.get('beforeSeq'))
    const beforeAt = numericParam(query.get('beforeAt'))
    const afterSeq = numericParam(query.get('afterSeq'))
    const afterAt = numericParam(query.get('afterAt'))
    const untilSeq = numericParam(query.get('untilSeq'))
    const direction: 'latest' | 'before' | 'after' =
        beforeSeq !== null || beforeAt !== null
            ? 'before'
            : (afterSeq !== null || afterAt !== null ? 'after' : 'latest')
    const bridge = ctx.facade.ensureBridge(ctx.token)
    // Fast-path for `latest`: never block `/timeline` on a serial
    // `GET /sessions/{id}` round trip when the DTO is not yet cached (cold /
    // deep-link opens). `/timeline` carries its own authoritative `epoch` and
    // `lastSeq`. Cursor-bounded (`before`/`after`) reads still resolve `epoch`.
    const cachedDto = bridge.getSessionDto(sessionId)
    const dto = direction === 'latest'
        ? cachedDto
        : (cachedDto ?? await ensureSessionDto(ctx, bridge, sessionId))
    const vm = viewFor(bridge, sessionId)
    let epoch = dto?.epoch || vm?.raw.epoch || 0
    const now = ctx.facade.now()

    // A position-only cursor from before the timeline (or a caller without a
    // seq) names no journal position: there is no page to read.
    if (direction === 'before' && beforeSeq === null) {
        ctx.facade.diagnostics.messagesAfterFallback += 1
        return { body: { messages: [], page: emptyMessagesPage('before', limit, epoch) } }
    }

    const hubQuery: Record<string, string | number | null | undefined> = { limit }
    // Berry 2.1 (`WB-P12`): forward `previewMode` & `minConversation` to Hub `/timeline`.
    const previewModeParam = ctx.query.get('previewMode')?.trim()
    if (previewModeParam === '1' || previewModeParam === 'true') hubQuery.previewMode = '1'
    const minConversationParam = ctx.query.get('minConversation')?.trim()
    if (minConversationParam === '1' || minConversationParam === 'true') hubQuery.minConversation = '1'
    if (direction === 'before') {
        hubQuery.before = `${epoch}:${beforeSeq}`
    } else if (direction === 'after') {
        hubQuery.after = `${epoch}:${afterSeq ?? 0}`
        // The old after-range `until` was inclusive; the timeline cursor is
        // an exclusive upper bound, so ask for `untilSeq + 1` (and drop the
        // extra seq below, which the hub never returns as it is < bound).
        if (untilSeq !== null) hubQuery.before = `${epoch}:${untilSeq + 1}`
    }

    // First-paint fast path (`direction === 'latest' && limit <= FIRST_PAINT_PAGE_LIMIT`):
    // NEVER block showing the latest messages behind `/snapshot` (WS/WASM) or
    // `/tasks`. Paint the REST `/timeline` rows immediately while WS/snapshot
    // finishes connecting in the background and overlays live updates.
    const isFastFirstPaint = direction === 'latest' && limit <= FIRST_PAINT_PAGE_LIMIT
    const scheduledTasks = direction === 'latest'
        ? coreRequest(ctx, 'GET', `/api/v1/sessions/${encodeURIComponent(sessionId)}/tasks`).catch(() => null)
        : Promise.resolve(null)
    const timelineFetchStartedAt = typeof performance !== 'undefined' ? performance.now() : Date.now()
    const raw = await coreRequest(ctx, 'GET', `/api/v1/sessions/${encodeURIComponent(sessionId)}/timeline`, { query: hubQuery })
    recordSlowOperation('timeline_fetch', timelineFetchStartedAt, {
        limit,
        direction,
        rows: isRecord(raw) && Array.isArray(raw.rows) ? raw.rows.length : 0,
    })
    if (!isRecord(raw)) {
        throw bridgeHttpError(502, 'core_bad_timeline', 'the hub answered the timeline with no page')
    }
    if (raw.kind === 'snapshot_required') {
        // The session's epoch moved under a cached cursor: the window is
        // rebuilt from a fresh first page, never patched.
        const fresh = await fetchSessionDto(ctx, bridge, sessionId).catch(() => dto)
        const page = { ...emptyMessagesPage(direction, limit, fresh?.epoch ?? epoch), reset: true }
        return { body: { messages: [], page } }
    }
    if (raw.kind !== 'timeline') {
        throw bridgeHttpError(502, 'core_bad_timeline', 'the hub answered the timeline with an unknown kind')
    }
    const hubRows = Array.isArray(raw.rows) ? raw.rows.filter(isRecord) : []
    const projectStartedAt = typeof performance !== 'undefined' ? performance.now() : Date.now()
    const { messageRows, extraRows, rowHashes } = legacyRowsFromTimeline(hubRows)
    const projected = projectMessages(messageRows, { now }) as unknown as PageRow[]
    const messages = [...projected, ...extraRows].sort(byTimelinePosition)
    for (const message of messages) {
        const hash = rowHashes.get(message.id)
        if (hash) message.rowHash = hash
    }
    recordSlowOperation('timeline_project', projectStartedAt, {
        rows: hubRows.length,
        messages: messages.length,
        direction,
    })

    const responseEpoch = asFiniteNumber(raw.epoch)
    if (responseEpoch !== null) epoch = responseEpoch
    const nextBeforeSeq = timelineCursorSeq(raw.nextBefore)
    const nextAfterSeq = timelineCursorSeq(raw.nextAfter)
    const firstAt = messages.length > 0 ? timelineAt(messages[0]!) : null
    const lastAt = messages.length > 0 ? timelineAt(messages[messages.length - 1]!) : null
    const hubHead = timelineHead(raw)
    const lastProjected = projected.length > 0 ? projected[projected.length - 1]! : null
    const lastProjectedPos = lastProjected ? positionOfMessage(lastProjected) : null
    const headPos = hubHead ?? lastProjectedPos
    // The old shell compares `(at, seq)` positions and uses `snapshotHead` as
    // the bound every cursor of this page must stay inside. The hub's
    // `lastSeq` is the journal head (tool calls / thinking included), while
    // `head` is only the newest message row; an active turn's later tool rows
    // put `nextAfter` past the message head and the old catch-up rejected the
    // page ("Message tail cursor outside snapshot"). Pair `lastSeq` with the
    // latest event time and include the page's own rows/cursor so the bound
    // holds whether the mock omitted `lastEventAt` or a row is newer still.
    const lastEventAt = asFiniteNumber(raw.lastEventAt)
    const lastSeq = asFiniteNumber(raw.lastSeq)
    const rowSeqMax = messages.reduce((max, row) => (
        typeof row.seq === 'number' && Number.isFinite(row.seq) ? Math.max(max, row.seq) : max
    ), 0)
    const snapshotSeq = Math.max(
        0,
        hubHead?.seq ?? 0,
        lastProjectedPos?.seq ?? 0,
        lastSeq ?? 0,
        nextBeforeSeq ?? 0,
        nextAfterSeq ?? 0,
        rowSeqMax
    )
    const snapshotAt = Math.max(
        0,
        hubHead?.at ?? 0,
        lastEventAt ?? 0,
        lastAt ?? 0,
        afterAt ?? 0
    )
    const snapshotHead = snapshotSeq > 0 ? { at: snapshotAt, seq: snapshotSeq } : headPos

    if (direction === 'latest') {
        // The read cursor is a content revision (`transcriptSeq` — the newest
        // event that changed the visible conversation), the same space the
        // hub stores and unread is computed in. A journal seq past it belongs
        // to thinking/tool events and must not be called read. Older hubs
        // without transcriptSeq keep the old journal-head receipt.
        const transcriptHead = asFiniteNumber(raw.transcriptSeq)
        const page = {
            direction: 'latest' as const,
            limit,
            epoch,
            reset: false,
            nextBeforeSeq,
            nextBeforeAt: nextBeforeSeq !== null
                ? Math.min(firstAt ?? lastAt ?? 0, beforeAt ?? firstAt ?? lastAt ?? 0)
                : null,
            nextAfterSeq: null,
            nextAfterAt: null,
            snapshotHeadSeq: snapshotHead?.seq ?? null,
            snapshotHeadAt: snapshotHead?.at ?? null,
            hasMore: raw.hasMoreBefore === true,
            // A page served at the tail is read through the content head it
            // was cut at — the old hub's rule, and the only thing that moves
            // the read watermark on. The watermark itself is never the
            // receipt: handed back, a session could be opened for ever and
            // its new activity would never count as read.
            readThroughRevision: Math.max(0, Math.trunc(transcriptHead ?? lastSeq ?? dto?.lastSeq ?? 0))
        }
        // After the page's own arithmetic: a row that is only a schedule has
        // no journal position and must not move the page's bounds. Its id is
        // the one the sent row will have, so the row is replaced in place.
        // On first-paint (`limit <= 20`), never let a slow `/tasks` tail delay
        // painting the already-returned latest messages: use `/tasks` if it
        // finished alongside `/timeline` (within 30ms), else paint immediately
        // and let background reconcile/SSE populate pending schedules.
        const rawTasks = isFastFirstPaint
            ? await Promise.race([
                scheduledTasks,
                new Promise<null>((resolve) => { setTimeout(() => resolve(null), 30) })
            ])
            : await scheduledTasks
        const pending = pendingScheduledTasks(rawTasks)
        if (rawTasks !== null) {
            void settleGoneSchedules(ctx, sessionId, pending).catch(() => {})
        }
        const scheduled = pending.map((task) => scheduledRow(task)) as unknown as PageRow[]
        return { body: { messages: [...messages, ...scheduled], page } }
    }

    if (direction === 'before') {
        const page = {
            direction: 'before' as const,
            limit,
            epoch,
            reset: false,
            nextBeforeSeq,
            nextBeforeAt: nextBeforeSeq !== null
                ? Math.min(firstAt ?? lastAt ?? 0, beforeAt ?? firstAt ?? lastAt ?? 0)
                : null,
            nextAfterSeq: null,
            nextAfterAt: null,
            snapshotHeadSeq: snapshotHead?.seq ?? null,
            snapshotHeadAt: snapshotHead?.at ?? null,
            hasMore: raw.hasMoreBefore === true
        }
        return { body: { messages, page } }
    }

    const page = {
        direction: 'after' as const,
        limit,
        epoch,
        reset: false,
        nextBeforeSeq: null,
        nextBeforeAt: null,
        nextAfterSeq,
        nextAfterAt: nextAfterSeq !== null
            ? Math.max(lastAt ?? firstAt ?? 0, afterAt ?? Number.MIN_SAFE_INTEGER)
            : null,
        snapshotHeadSeq: snapshotHead?.seq ?? null,
        snapshotHeadAt: snapshotHead?.at ?? null,
        hasMore: raw.hasMoreAfter === true
    }
    return { body: { messages, page } }
}
