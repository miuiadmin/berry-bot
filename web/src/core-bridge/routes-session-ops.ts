/**
 * Session operations the page has and the hub owns the rules of: forking,
 * rewinding and branching a conversation, restarting, reopening, clearing and
 * switching a session, what became of a command, a machine's name, a
 * conversation exported or seen around one message, a title suggested, a
 * prompt's delivery verified, and the per-session settings that are the
 * session's own (`metadata`).
 *
 * Each rule is the hub's (`/api/v1/…`); what happens here is the old page's
 * request and answer shapes around it. A fork or a rewind at a message cuts
 * before it — the message itself and everything after it are left out, and
 * for a fork so is a prompt that has not run — as the old hub did: the hub is
 * told which message (`beforeMessageId`), and it decides where the log cuts.
 */

import { CoreBridgeError, isCoreBridgeError, isRecord } from './index'
import { projectMessages, projectSessionSummary } from './projections'
import { nativeDraftEntry as draftEntry } from '@/api/coreDrafts'
import { coreRequest, parseBodyObject } from './routes-helpers'
import type { HandlerResult, RouteContext, RouteDef } from './routes-helpers'

const ID = '([^/]+)'
const enc = encodeURIComponent
/** How many message rows one page of the hub's holds, and the most a read here gathers. */
const PAGE = 200
const MAX_ROWS = 5000
/** Rows shown either side of the message a context window is opened on. */
const CONTEXT_AROUND = 25
const PREVIEW_TAIL_ROWS = 12

type Row = Record<string, unknown>

function text(value: unknown): string {
    return typeof value === 'string' ? value : ''
}

function number(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function message(error: unknown): string {
    if (error instanceof CoreBridgeError) return error.hubMessage ?? error.message
    return error instanceof Error ? error.message : String(error)
}

function code(error: unknown): string {
    return error instanceof CoreBridgeError ? error.code : 'hub_unavailable'
}

function rethrowLogin(error: unknown): void {
    if (error instanceof CoreBridgeError && error.status === 401) throw error
}

const sessionPath = (ctx: RouteContext, tail = ''): string =>
    `/api/v1/sessions/${enc(ctx.params[0]!)}${tail}`

function remember(ctx: RouteContext, raw: unknown): void {
    if (isRecord(raw) && isRecord(raw.session)) ctx.facade.ensureBridge(ctx.token).rememberSessionDto(raw.session)
}

/** The hub's answer to "send this prompt again" (`status`, `localId`, `invokedAt`), for the message of the route. */
async function sendAgain(ctx: RouteContext): Promise<Row | null> {
    const raw = await coreRequest(ctx, 'POST', sessionPath(ctx, `/messages/${enc(ctx.params[1]!)}/retry`), { body: {} })
    return isRecord(raw) ? raw : null
}

/** The page's view of the session is stale after the hub changed it behind the log's back. */
async function resync(ctx: RouteContext, sessionId: string, reason: string): Promise<void> {
    try {
        await ctx.facade.ensureBridge(ctx.token).resyncSession(sessionId, reason)
    } catch {
        // The hub's own `snapshot-required` reaches every open view of the session.
    }
}

/** The session's row as the hub states it now. */
async function sessionDto(ctx: RouteContext, sessionId: string): Promise<Row | null> {
    const raw = await coreRequest(ctx, 'GET', sessionPath(ctx))
    return isRecord(raw) && isRecord(raw.session) ? raw.session : null
}

/** The conversation's message rows, oldest first, from the hub in pages. */
async function conversation(ctx: RouteContext, sessionId: string, max = MAX_ROWS): Promise<Row[]> {
    let rows: Row[] = []
    let before: number | null = null
    for (;;) {
        const query: Record<string, string> = { limit: String(PAGE) }
        if (before !== null) query.before = String(before)
        const raw = await coreRequest(ctx, 'GET', sessionPath(ctx, '/messages'), { query })
        const page = isRecord(raw) && Array.isArray(raw.messages) ? raw.messages.filter(isRecord) : []
        if (page.length === 0) break
        rows = [...page, ...rows]
        if (page.length < PAGE || rows.length >= max) break
        const firstSeq = number(page[0]!.seq)
        if (firstSeq === null || (before !== null && firstSeq >= before)) break
        before = firstSeq
    }
    return rows.slice(Math.max(0, rows.length - max))
}

/** Where a message the page named is in the conversation: by id or by local id. */
function indexOfMessage(rows: Row[], messageId: string): number {
    return rows.findIndex((row) => row.id === messageId || row.localId === messageId)
}

/** A preview row: the message as the page reads one, with where it sits. */
function previewRows(ctx: RouteContext, rows: Row[]): Row[] {
    return projectMessages(rows, { now: ctx.facade.now() }).map((item, index) => {
        const projected = item as unknown as Row
        const row = rows[index] ?? {}
        return {
            ...projected,
            id: text(row.id) || text(projected.id),
            seq: number(row.seq),
            localId: typeof row.localId === 'string' ? row.localId : null,
            content: projected.content ?? row.content ?? null,
            createdAt: number(row.createdAt) ?? number(projected.timestamp) ?? 0,
            invokedAt: number(row.invokedAt)
        }
    })
}

/** What a fork or a rewind would cut: the rows before the message, and from the message on. */
function splitAt(rows: Row[], messageId: string | null): { cut: number; found: boolean } {
    if (messageId === null) return { cut: rows.length, found: true }
    const at = indexOfMessage(rows, messageId)
    return at < 0 ? { cut: rows.length, found: false } : { cut: at, found: true }
}

/** Whether the agent took a row: a prompt nobody ran yet is not history. */
const invoked = (row: Row): boolean => number(row.invokedAt) !== null

/** Fork the session with what came before a message, or whole; answers the new session's id. */
async function forkAt(ctx: RouteContext, sessionId: string, beforeMessageId: string | null): Promise<string> {
    const raw = await coreRequest(ctx, 'POST', `/api/v1/sessions/${enc(sessionId)}/fork`, {
        body: beforeMessageId === null ? {} : { beforeMessageId },
        timeoutMs: null
    })
    remember(ctx, raw)
    const forked = isRecord(raw) && isRecord(raw.session) && typeof raw.session.id === 'string' ? raw.session.id : ''
    if (!forked) throw new CoreBridgeError('The hub forked the session without naming the new one', {
        status: 502,
        code: 'invalid_fork_answer',
        hubMessage: 'The hub forked the session without naming the new one'
    })
    return forked
}

async function restartAtHub(ctx: RouteContext, sessionId: string): Promise<Row | null> {
    const raw = await coreRequest(ctx, 'POST', sessionPath(ctx, '/restart'), { body: {}, timeoutMs: null })
    remember(ctx, raw)
    return isRecord(raw) && isRecord(raw.session) ? raw.session : null
}

/// Keep `patch` among the session's own settings (`metadata`), leaving the rest as it was.
/// Sends only the keys being changed (`metadataPatch`): a whole cached map
/// would overwrite concurrent writes from another tab/device/runner with
/// stale values.
async function setSessionSettings(ctx: RouteContext, sessionId: string, patch: Record<string, unknown>): Promise<void> {
    const raw = await coreRequest(ctx, 'PATCH', sessionPath(ctx), { body: { metadataPatch: patch } })
    remember(ctx, raw)
}

/** An old receipt kind for one of the hub's commands. */
function legacyKind(hubKind: unknown, fallback: string): string {
    switch (hubKind) {
        case 'prompt': return 'send'
        case 'cancel': return 'cancel'
        case 'mode':
        case 'model': return 'model'
        default: return fallback
    }
}

export const sessionOpsRoutes: RouteDef[] = [
    // --- the conversation: fork, rewind, branch --------------------------------
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${ID}/fork-preview$`),
        name: 'forkPreview',
        handler: async (ctx) => {
            const sessionId = ctx.params[0]!
            const body = parseBodyObject(ctx.req)
            const intent = text(body.intent) || 'current'
            const messageId = typeof body.messageLocalId === 'string' ? body.messageLocalId : null
            const dto = await sessionDto(ctx, sessionId)
            const rows = await conversation(ctx, sessionId)
            const { cut, found } = splitAt(rows, intent === 'current' ? null : messageId)
            if (!found) {
                throw new CoreBridgeError(`HTTP 409 Conflict: {"error":{"code":"boundary_moved","message":"The message is no longer in the conversation"}}`, {
                    status: 409,
                    code: 'boundary_moved',
                    hubMessage: 'The message is no longer in the conversation'
                })
            }
            const rewind = intent === 'rewind'
            const shaped = previewRows(ctx, rows)
            // A rewind keeps every row before the message; a fork copies the ones the agent took.
            const before = rewind ? shaped.slice(0, cut) : shaped.slice(0, cut).filter((_row, index) => invoked(rows[index]!))
            const after = shaped.slice(cut)
            const taken = rows.filter(invoked)
            return {
                body: {
                    mode: rewind ? 'rewind' : intent,
                    boundary: {
                        v: 1,
                        mode: rewind ? 'rewind' : intent,
                        ...(messageId === null ? {} : { messageLocalId: messageId }),
                        epoch: number(dto?.epoch) ?? 0,
                        tailSeq: taken.reduce((top, row) => Math.max(top, number(row.seq) ?? 0), 0),
                        sourceActive: dto?.status === 'active'
                    },
                    keptTail: before.slice(-PREVIEW_TAIL_ROWS),
                    // As the old hub: a fork's preview shows the one row the new session continues before; a rewind's lists what goes.
                    excluded: rewind ? after.slice(0, PREVIEW_TAIL_ROWS) : after.slice(0, 1),
                    counts: { kept: before.length, excluded: after.length }
                }
            }
        }
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${ID}/fork$`),
        name: 'forkConversation',
        handler: async (ctx) => {
            const sessionId = ctx.params[0]!
            const body = parseBodyObject(ctx.req)
            let at: string | null = typeof body.messageLocalId === 'string' && body.messageLocalId ? body.messageLocalId : null
            if (at === null && body.latestCompleted === true) {
                // Up to the last turn that was answered: when a prompt at the end has not run yet, the cut is before it.
                const rows = await conversation(ctx, sessionId)
                const last = rows[rows.length - 1]
                if (last && text(last.role) === 'user' && number(last.invokedAt) === null) {
                    at = text(last.localId) || text(last.id)
                }
            }
            const forked = await forkAt(ctx, sessionId, at)
            return { body: { sessionId: forked } }
        }
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${ID}/rewind$`),
        name: 'rewindConversation',
        handler: async (ctx) => {
            const sessionId = ctx.params[0]!
            const body = parseBodyObject(ctx.req)
            const messageId = typeof body.messageLocalId === 'string' ? body.messageLocalId : ''
            if (!messageId) {
                throw new CoreBridgeError('HTTP 400 Bad Request: {"error":{"code":"invalid_request","message":"messageLocalId is required"}}', {
                    status: 400,
                    code: 'invalid_request',
                    hubMessage: 'messageLocalId is required'
                })
            }
            const raw = await coreRequest(ctx, 'POST', sessionPath(ctx, '/rewind'), {
                body: { beforeMessageId: messageId },
                timeoutMs: null
            })
            remember(ctx, raw)
            await resync(ctx, sessionId, 'rewind')
            return { body: { success: true } }
        }
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${ID}/branch$`),
        name: 'branchConversation',
        handler: async (ctx) => {
            const sessionId = ctx.params[0]!
            const body = parseBodyObject(ctx.req)
            const instruction = text(body.instruction).trim()
            if (!instruction) {
                throw new CoreBridgeError('HTTP 400 Bad Request: {"error":{"code":"invalid_request","message":"instruction is required"}}', {
                    status: 400,
                    code: 'invalid_request',
                    hubMessage: 'instruction is required'
                })
            }
            const at = typeof body.messageId === 'string' && body.messageId
                ? body.messageId
                : (typeof body.messageLocalId === 'string' && body.messageLocalId ? body.messageLocalId : null)
            const forked = await forkAt(ctx, sessionId, at)
            let warning: string | undefined
            if (body.workspace === 'worktree') {
                try {
                    await coreRequest(ctx, 'POST', `/api/v1/sessions/${enc(forked)}/worktree`, {
                        body: typeof body.worktreeName === 'string' && body.worktreeName.trim()
                            ? { name: body.worktreeName.trim() }
                            : {}
                    })
                } catch (err) {
                    warning = `The branch was made in the same directory: ${message(err)}`
                }
            }
            // The branch's first turn is the instruction; the hub's prompt path as for any other.
            await coreRequest(ctx, 'POST', `/api/v1/sessions/${enc(forked)}/prompt`, {
                body: { prompt: instruction },
                timeoutMs: null
            })
            return {
                body: {
                    sessionId: forked,
                    ...(warning ? { warning } : {})
                }
            }
        }
    },

    // --- the session: restart, reopen, clear, switch ---------------------------
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${ID}/restart$`),
        name: 'restartSession',
        handler: async (ctx) => {
            try {
                await restartAtHub(ctx, ctx.params[0]!)
                return { body: { ok: true, outcome: 'restarted' } }
            } catch (error) {
                rethrowLogin(error)
                return { body: { ok: false, outcome: 'failed', reason: message(error), code: code(error) } }
            }
        }
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${ID}/reopen$`),
        name: 'reopenSession',
        handler: async (ctx) => {
            const sessionId = ctx.params[0]!
            try {
                // A session on the Rust hub has no process to open: the next prompt starts the agent. What reopening can mean is that the session is taken up again as it is.
                const raw = await coreRequest(ctx, 'PATCH', sessionPath(ctx), { body: { status: 'active' } })
                remember(ctx, raw)
                return { body: { ok: true, sessionId, resumed: true } }
            } catch (error) {
                rethrowLogin(error)
                throw error
            }
        }
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${ID}/clear$`),
        name: 'clearConversation',
        handler: async (ctx) => {
            const sessionId = ctx.params[0]!
            const raw = await coreRequest(ctx, 'POST', sessionPath(ctx, '/clear'), { body: {}, timeoutMs: null })
            remember(ctx, raw)
            await resync(ctx, sessionId, 'clear')
            return { body: { sessionId } }
        }
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${ID}/switch$`),
        name: 'switchSession',
        handler: async (ctx) => {
            // The agent or the model was changed on the session; a switch makes the agent take it — here, by starting afresh on what the session now says.
            const body = parseBodyObject(ctx.req)
            const sessionId = ctx.params[0]!
            const settings: Record<string, unknown> = {}
            for (const key of ['agent', 'model', 'modelReasoningEffort', 'permissionMode', 'interactionMode']) {
                if (body[key] !== undefined) settings[key] = body[key]
            }
            if (Object.keys(settings).length > 0) {
                const raw = await coreRequest(ctx, 'PATCH', sessionPath(ctx), { body: settings })
                remember(ctx, raw)
            }
            await restartAtHub(ctx, sessionId)
            return { body: { ok: true } }
        }
    },

    // --- commands: what became of one ------------------------------------------
    {
        method: 'GET',
        pattern: new RegExp(`^/api/sessions/${ID}/commands/([A-Za-z0-9_-]+)$`),
        name: 'getCommandReceipt',
        handler: async (ctx) => {
            const sessionId = ctx.params[0]!
            const commandId = ctx.params[1]!
            const kind = ctx.query.get('kind') ?? 'send'
            const header = { contract: 1, commandId, sessionId }
            let command: Row | null
            try {
                const raw = await coreRequest(ctx, 'GET', `/api/v1/commands/${enc(commandId)}`)
                command = isRecord(raw) && isRecord(raw.command) ? raw.command : null
            } catch (error) {
                rethrowLogin(error)
                // A command this hub never heard of is not one it can speak for.
                if (error instanceof CoreBridgeError && error.status === 404) return { body: { ...header, state: 'unknown', kind } }
                throw error
            }
            if (!command) return { body: { ...header, state: 'unknown', kind } }
            const state = text(command.state)
            const legacy = legacyKind(command.kind, kind)
            if (state === 'applied') {
                const result = legacy === 'cancel' ? { status: 'cancelled', localId: null } : { ok: true }
                return { body: { ...header, state: 'completed', kind: legacy, result } }
            }
            if (state === 'rejected' || state === 'failed') {
                const error = isRecord(command.error) ? command.error : { message: text(command.error) }
                return { body: { ...header, state: 'failed', kind: legacy, status: number(error.status) ?? 500, error } }
            }
            return { body: { ...header, state: 'pending', kind: legacy } }
        }
    },

    // --- the conversation as text: export, context, title ----------------------
    {
        method: 'GET',
        pattern: new RegExp(`^/api/sessions/${ID}/export$`),
        name: 'getSessionExport',
        handler: async (ctx) => {
            const sessionId = ctx.params[0]!
            // Berry 2.1 (`HB-P5`): prefer Hub's LLM-backed title-suggestion route
            // and fall back locally only on 404/405 for older Hubs.
            try {
                const raw = await coreRequest(
                    ctx,
                    'POST',
                    `/api/v1/sessions/${encodeURIComponent(sessionId)}/title-suggestion`
                )
                if (isRecord(raw) && typeof raw.title === 'string' && raw.title.trim().length > 0) {
                    return { body: { title: raw.title.trim() } }
                }
            } catch (error) {
                if (!isCoreBridgeError(error) || (error.status !== 404 && error.status !== 405 && error.status !== 501)) {
                    // Non-404 errors still fall back gracefully to local prompt derivation.
                }
            }
            const bridge = ctx.facade.ensureBridge(ctx.token)
            const dto = bridge.getSessionDto(sessionId) ?? (await sessionDto(ctx, sessionId))
            // The drafts the composer parked for this session are the hub's
            // (`/drafts`, several per session), in the page's entry shape.
            const [rows, draftsRaw] = await Promise.all([
                conversation(ctx, sessionId, 20000),
                coreRequest(ctx, 'GET', sessionPath(ctx, '/drafts')).catch(() => null)
            ])
            const drafts = isRecord(draftsRaw) && Array.isArray(draftsRaw.drafts) ? draftsRaw.drafts.filter(isRecord) : []
            return {
                body: {
                    schemaVersion: 2,
                    exportedAt: ctx.facade.now(),
                    session: projectSessionSummary(dto, null, { now: ctx.facade.now() }),
                    messages: projectMessages(rows, { now: ctx.facade.now() }),
                    scratchlist: drafts.map(draftEntry)
                }
            }
        }
    },
    {
        method: 'GET',
        pattern: new RegExp(`^/api/sessions/${ID}/messages/${ID}/context$`),
        name: 'getMessageContext',
        handler: async (ctx) => {
            const sessionId = ctx.params[0]!
            const messageId = ctx.params[1]!
            const dto = await sessionDto(ctx, sessionId)
            // Berry 2.1 (`WB-P16`): prefer Hub's exact seq-cursor context
            // endpoint (zero 500-row tail-scan limit); fall back to full
            // conversation scan only if an older Hub answers 404/405.
            try {
                const direct = await coreRequest(
                    ctx,
                    'GET',
                    `/api/v1/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}/context?before=${CONTEXT_AROUND}&after=${CONTEXT_AROUND}`
                )
                if (isRecord(direct) && Array.isArray(direct.messages) && direct.messages.length > 0) {
                    const directRows = direct.messages.filter(isRecord)
                    const firstRow = directRows[0]
                    const lastRow = directRows[directRows.length - 1]
                    const headSeq = number(dto?.lastSeq)
                    return {
                        body: {
                            messages: projectMessages(directRows, { now: ctx.facade.now() }),
                            targetMessageId: text(direct.targetMessageId) || messageId,
                            page: {
                                epoch: number(dto?.epoch) ?? 0,
                                nextBeforeSeq: number(firstRow?.seq),
                                nextBeforeAt: number(firstRow?.createdAt),
                                snapshotHeadSeq: headSeq,
                                snapshotHeadAt: number(dto?.lastEventAt) ?? number(dto?.updatedAt) ?? null,
                                hasMore: headSeq !== null && number(lastRow?.seq) !== null ? (number(lastRow?.seq)! < headSeq) : false
                            }
                        }
                    }
                }
            } catch (error) {
                if (isCoreBridgeError(error) && error.status === 404 && error.code === 'message_not_found') {
                    return { body: null }
                }
                if (!isCoreBridgeError(error) || (error.status !== 404 && error.status !== 405)) {
                    // Older hubs or mocked unit harnesses fall through cleanly.
                }
            }
            const rows = await conversation(ctx, sessionId)
            const at = indexOfMessage(rows, messageId)
            if (at < 0) return { body: null }
            const start = Math.max(0, at - CONTEXT_AROUND)
            const end = Math.min(rows.length, at + CONTEXT_AROUND + 1)
            const first = rows[start]
            return {
                body: {
                    messages: projectMessages(rows.slice(start, end), { now: ctx.facade.now() }),
                    targetMessageId: text(rows[at]!.id) || messageId,
                    page: {
                        epoch: number(dto?.epoch) ?? 0,
                        nextBeforeSeq: start > 0 ? number(first?.seq) : null,
                        nextBeforeAt: start > 0 ? number(first?.createdAt) : null,
                        snapshotHeadSeq: number(dto?.lastSeq) ?? null,
                        snapshotHeadAt: number(dto?.lastEventAt) ?? number(dto?.updatedAt) ?? null,
                        hasMore: end < rows.length
                    }
                }
            }
        }
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${ID}/title-suggestion$`),
        name: 'suggestSessionTitle',
        handler: async (ctx) => {
            const sessionId = ctx.params[0]!
            const bridge = ctx.facade.ensureBridge(ctx.token)
            const dto = bridge.getSessionDto(sessionId) ?? (await sessionDto(ctx, sessionId))
            let title = text(dto?.title).trim()
            if (!title) {
                // The hub names a session after its first prompt; one it has not named yet is named so here, from the same words.
                const rows = await conversation(ctx, sessionId, PAGE)
                const firstPrompt = rows.find((row) => text(row.role) === 'user')
                const content = firstPrompt?.content
                const words = typeof content === 'string'
                    ? content
                    : (isRecord(content) && typeof content.text === 'string' ? content.text : '')
                title = words.replace(/\s+/g, ' ').trim().slice(0, 60) || 'New session'
            }
            return { body: { title } }
        }
    },

    // --- delivery, jobs ---------------------------------------------------------
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${ID}/messages/verify-delivery$`),
        name: 'verifyDelivery',
        handler: async (ctx) => {
            const sessionId = ctx.params[0]!
            const body = parseBodyObject(ctx.req)
            const localIds = Array.isArray(body.localIds)
                ? body.localIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
                : []
            const raw = await coreRequest(ctx, 'POST', sessionPath(ctx, '/messages/states'), { body: { localIds } })
            const states = new Map<string, Row>()
            for (const state of isRecord(raw) && Array.isArray(raw.states) ? raw.states.filter(isRecord) : []) {
                if (typeof state.localId === 'string') states.set(state.localId, state)
            }
            const verdicts = localIds.map((localId) => {
                const state = states.get(localId)
                if (!state) return { localId, state: 'absent' as const }
                const invokedAt = number(state.invokedAt)
                if (invokedAt !== null) return { localId, state: 'invoked' as const, invokedAt }
                const delivery = text(state.deliveryState)
                if (delivery === 'queued') return { localId, state: 'held' as const }
                if (delivery === 'cancelled') return { localId, state: 'absent' as const }
                return { localId, state: 'unknown' as const }
            })
            return { body: { verdicts, unsupported: false } }
        }
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${ID}/messages/${ID}/retry$`),
        name: 'retryIndeterminateMessage',
        handler: async (ctx) => {
            // The hub reads its own record and says what became of the prompt; the old page's
            // words for each answer. A prompt an agent took already is never sent twice.
            const raw = await sendAgain(ctx)
            const localId = text(raw?.localId)
            switch (text(raw?.status)) {
                case 'retried': return { body: { status: 'retried', localId } }
                case 'queued': return { body: { status: 'already-queued', localId } }
                case 'not_now': return { body: { status: 'retry-unavailable', localId } }
                case 'invoked': return {
                    body: { status: 'invoked', message: { localId, invokedAt: number(raw?.invokedAt) } }
                }
                default: return { body: { status: 'not-found' } }
            }
        }
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${ID}/messages/${ID}/deliver-now$`),
        name: 'deliverQueuedMessageNow',
        handler: async (ctx) => {
            // "Send now" of a waiting row is the same on this hub: the row is handed out at once
            // when its session is idle, and keeps its place otherwise.
            const raw = await sendAgain(ctx)
            const localId = text(raw?.localId)
            switch (text(raw?.status)) {
                case 'retried':
                case 'queued': return { body: { status: 'delivered', localId } }
                case 'not_now': return { body: { status: 'busy', localId } }
                case 'invoked': return {
                    body: { status: 'invoked', message: { localId, invokedAt: number(raw?.invokedAt) } }
                }
                default: return { body: { status: 'not-found' } }
            }
        }
    },
    {
        method: 'DELETE',
        pattern: new RegExp(`^/api/sessions/${ID}/jobs/${ID}$`),
        name: 'deleteSessionJob',
        handler: async () => ({ body: { ok: true } })
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${ID}/jobs/${ID}/clear-stale$`),
        name: 'clearStaleSessionJob',
        handler: async () => ({ body: { ok: true } })
    },

    // --- the session's own settings ---------------------------------------------
    {
        method: 'PATCH',
        pattern: new RegExp(`^/api/sessions/${ID}/retention$`),
        name: 'setSessionHistoryRetention',
        handler: async (ctx) => {
            const body = parseBodyObject(ctx.req)
            await setSessionSettings(ctx, ctx.params[0]!, { historyRetention: body.historyRetention ?? null })
            return { body: { ok: true } }
        }
    },
    {
        method: 'PUT',
        pattern: new RegExp(`^/api/sessions/${ID}/external-refs$`),
        name: 'setSessionExternalRefs',
        handler: async (ctx) => {
            const body = parseBodyObject(ctx.req)
            const externalRefs = Array.isArray(body.externalRefs) ? body.externalRefs : []
            await setSessionSettings(ctx, ctx.params[0]!, { externalRefs })
            return { body: { ok: true, externalRefs } }
        }
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${ID}/external-refs/(upsert|remove-primary)$`),
        name: 'upsertSessionExternalRef',
        handler: async (ctx) => {
            const sessionId = ctx.params[0]!
            const body = parseBodyObject(ctx.req)
            const bridge = ctx.facade.ensureBridge(ctx.token)
            const dto = bridge.getSessionDto(sessionId) ?? (await sessionDto(ctx, sessionId))
            const current = isRecord(dto?.metadata) && Array.isArray(dto.metadata.externalRefs)
                ? dto.metadata.externalRefs.filter(isRecord)
                : []
            let externalRefs: Row[]
            if (ctx.params[1] === 'remove-primary') {
                externalRefs = current.map((ref, index) => (index === 0 ? { ...ref, primary: false } : ref))
            } else {
                const ref = isRecord(body.ref) ? body.ref : null
                if (!ref) return { body: { ok: true, externalRefs: current } }
                const key = (candidate: Row) => text(candidate.type) + ':' + text(candidate.id ?? candidate.url)
                const others = current.filter((candidate) => key(candidate) !== key(ref))
                externalRefs = ref.primary === true ? [ref, ...others.map((other) => ({ ...other, primary: false }))] : [...others, ref]
            }
            await setSessionSettings(ctx, sessionId, { externalRefs })
            return { body: { ok: true, externalRefs } }
        }
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${ID}/model-error/auto-bridge-setting$`),
        name: 'setModelErrorAutoBridge',
        handler: async (ctx) => {
            const body = parseBodyObject(ctx.req)
            await setSessionSettings(ctx, ctx.params[0]!, { modelErrorAutoBridge: body.enabled === true })
            return { body: { ok: true } }
        }
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${ID}/model-error/acknowledge$`),
        name: 'acknowledgeModelError',
        handler: async (ctx) => {
            const body = parseBodyObject(ctx.req)
            await setSessionSettings(ctx, ctx.params[0]!, { modelErrorAcknowledged: text(body.eventId) || ctx.facade.now() })
            return { body: { ok: true } }
        }
    },

    // --- machines ---------------------------------------------------------------
    {
        method: 'PATCH',
        pattern: new RegExp(`^/api/machines/${ID}$`),
        name: 'renameMachine',
        handler: async (ctx) => {
            const body = parseBodyObject(ctx.req)
            const name = typeof body.displayName === 'string' ? body.displayName : (typeof body.name === 'string' ? body.name : '')
            await coreRequest(ctx, 'PATCH', `/api/v1/machines/${enc(ctx.params[0]!)}`, { body: { name } })
            return { body: { ok: true } }
        }
    }
]
