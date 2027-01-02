/**
 * Native `/api/v1` adapters for session operations (W2-03/W3-02): fork,
 * rewind, branch, restart, reopen, clear, switch, command receipts, export,
 * message context, title suggestion, delivery verification, retry/deliver-now,
 * jobs and the session's own settings. Moved out of
 * `core-bridge/routes-session-ops.ts`; the rules stay the hub's and only the
 * page's legacy request/answer shapes live here.
 */

import type {
    BerrySessionExportResponse,
    ForkPreviewResponse,
    MessageContextResponse
} from '@/types/api'
import type { ExternalRef } from '@/types/api'
import type { ReopenSessionResponse } from '@berry/protocol/apiTypes'
import type { CommandReceipt } from '@berry/protocol/commands'
import type { SessionRestartResponse } from './clientTypes'
import { activeBridge } from '@/core-bridge/facade'
import { projectMessages, projectSessionSummary } from '@/core-bridge/projections'
import { nativeDraftEntry as draftEntry } from './coreDrafts'
import {
    coreNativeError,
    coreNativeErrorCode,
    coreNativeErrorMessage,
    coreNativeErrorStatus,
    isRecord,
    type CoreNativeTransport
} from './coreNative'

const enc = encodeURIComponent
const PAGE = 200
const MAX_ROWS = 5000
const CONTEXT_AROUND = 25
const PREVIEW_TAIL_ROWS = 12

type Row = Record<string, unknown>

function text(value: unknown): string {
    return typeof value === 'string' ? value : ''
}

function number(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function rethrowLogin(error: unknown): void {
    if (coreNativeErrorStatus(error) === 401) throw error
}

const sessionPath = (sessionId: string, tail = ''): string =>
    `/api/v1/sessions/${enc(sessionId)}${tail}`

function remember(raw: unknown): void {
    const bridge = activeBridge()
    if (bridge && isRecord(raw) && isRecord(raw.session)) bridge.rememberSessionDto(raw.session)
}

async function resync(sessionId: string, reason: string): Promise<void> {
    const bridge = activeBridge()
    if (!bridge) return
    try {
        await bridge.resyncSession(sessionId, reason)
    } catch {
        // The hub's own `snapshot-required` reaches every open view of the session.
    }
}

/** The session's row as the hub states it now. */
async function sessionDto(t: CoreNativeTransport, sessionId: string, signal?: AbortSignal): Promise<Row | null> {
    const raw = await t.request('GET', sessionPath(sessionId), { signal })
    return isRecord(raw) && isRecord(raw.session) ? raw.session : null
}

/** The conversation's message rows, oldest first, from the hub in pages. */
async function conversation(t: CoreNativeTransport, sessionId: string, max = MAX_ROWS, signal?: AbortSignal): Promise<Row[]> {
    let rows: Row[] = []
    let before: number | null = null
    for (;;) {
        const query: Record<string, string> = { limit: String(PAGE) }
        if (before !== null) query.before = String(before)
        const raw = await t.request('GET', sessionPath(sessionId, '/messages'), { query, signal })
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

function indexOfMessage(rows: Row[], messageId: string): number {
    return rows.findIndex((row) => row.id === messageId || row.localId === messageId)
}

function previewRows(t: CoreNativeTransport, rows: Row[]): Row[] {
    return projectMessages(rows, { now: t.now() }).map((item, index) => {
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

function splitAt(rows: Row[], messageId: string | null): { cut: number; found: boolean } {
    if (messageId === null) return { cut: rows.length, found: true }
    const at = indexOfMessage(rows, messageId)
    return at < 0 ? { cut: rows.length, found: false } : { cut: at, found: true }
}

const invoked = (row: Row): boolean => number(row.invokedAt) !== null

async function forkAt(
    t: CoreNativeTransport,
    sessionId: string,
    beforeMessageId: string | null,
    signal?: AbortSignal
): Promise<string> {
    const raw = await t.request('POST', `/api/v1/sessions/${enc(sessionId)}/fork`, {
        body: beforeMessageId === null ? {} : { beforeMessageId },
        signal,
        timeoutMs: null
    })
    remember(raw)
    const forked = isRecord(raw) && isRecord(raw.session) && typeof raw.session.id === 'string' ? raw.session.id : ''
    if (!forked) {
        throw coreNativeError(502, 'invalid_fork_answer', 'The hub forked the session without naming the new one')
    }
    return forked
}

async function restartAtHub(t: CoreNativeTransport, sessionId: string, signal?: AbortSignal): Promise<Row | null> {
    const raw = await t.request('POST', sessionPath(sessionId, '/restart'), {
        body: {},
        signal,
        timeoutMs: null
    })
    remember(raw)
    return isRecord(raw) && isRecord(raw.session) ? raw.session : null
}

async function setSessionSettings(
    t: CoreNativeTransport,
    sessionId: string,
    patch: Row,
    signal?: AbortSignal
): Promise<void> {
    const raw = await t.request('PATCH', sessionPath(sessionId), { body: { metadataPatch: patch }, signal })
    remember(raw)
}

function legacyKind(hubKind: unknown, fallback: string): string {
    switch (hubKind) {
        case 'prompt': return 'send'
        case 'cancel': return 'cancel'
        case 'mode':
        case 'model': return 'model'
        default: return fallback
    }
}

// --- the conversation: fork, rewind, branch --------------------------------

export async function nativeForkPreview(
    t: CoreNativeTransport,
    sessionId: string,
    body: Row,
    options: { signal?: AbortSignal } = {}
): Promise<ForkPreviewResponse> {
    const intent = text(body.intent) || 'current'
    const messageId = typeof body.messageLocalId === 'string' ? body.messageLocalId : null
    const dto = await sessionDto(t, sessionId, options.signal)
    const rows = await conversation(t, sessionId, MAX_ROWS, options.signal)
    const { cut, found } = splitAt(rows, intent === 'current' ? null : messageId)
    if (!found) {
        throw coreNativeError(409, 'boundary_moved', 'The message is no longer in the conversation')
    }
    const rewind = intent === 'rewind'
    const shaped = previewRows(t, rows)
    const before = rewind ? shaped.slice(0, cut) : shaped.slice(0, cut).filter((_row, index) => invoked(rows[index]!))
    const after = shaped.slice(cut)
    const taken = rows.filter(invoked)
    return {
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
        excluded: rewind ? after.slice(0, PREVIEW_TAIL_ROWS) : after.slice(0, 1),
        counts: { kept: before.length, excluded: after.length }
    } as unknown as ForkPreviewResponse
}

export async function nativeForkConversation(
    t: CoreNativeTransport,
    sessionId: string,
    body: Row,
    options: { signal?: AbortSignal } = {}
): Promise<{ sessionId: string }> {
    let at: string | null = typeof body.messageLocalId === 'string' && body.messageLocalId ? body.messageLocalId : null
    if (at === null && body.latestCompleted === true) {
        const rows = await conversation(t, sessionId, MAX_ROWS, options.signal)
        const last = rows[rows.length - 1]
        if (last && text(last.role) === 'user' && number(last.invokedAt) === null) {
            at = text(last.localId) || text(last.id)
        }
    }
    const forked = await forkAt(t, sessionId, at, options.signal)
    return { sessionId: forked }
}

export async function nativeRewindConversation(
    t: CoreNativeTransport,
    sessionId: string,
    body: Row,
    options: { signal?: AbortSignal } = {}
): Promise<{ success: true }> {
    const messageId = typeof body.messageLocalId === 'string' ? body.messageLocalId : ''
    if (!messageId) throw coreNativeError(400, 'invalid_request', 'messageLocalId is required')
    const raw = await t.request('POST', sessionPath(sessionId, '/rewind'), {
        body: { beforeMessageId: messageId },
        signal: options.signal,
        timeoutMs: null
    })
    remember(raw)
    await resync(sessionId, 'rewind')
    return { success: true }
}

export async function nativeBranchConversation(
    t: CoreNativeTransport,
    sessionId: string,
    body: Row,
    options: { signal?: AbortSignal } = {}
): Promise<{ sessionId: string; warning?: string }> {
    const instruction = text(body.instruction).trim()
    if (!instruction) throw coreNativeError(400, 'invalid_request', 'instruction is required')
    const at = typeof body.messageId === 'string' && body.messageId
        ? body.messageId
        : (typeof body.messageLocalId === 'string' && body.messageLocalId ? body.messageLocalId : null)
    const forked = await forkAt(t, sessionId, at, options.signal)
    let warning: string | undefined
    if (body.workspace === 'worktree') {
        try {
            await t.request('POST', `/api/v1/sessions/${enc(forked)}/worktree`, {
                body: typeof body.worktreeName === 'string' && body.worktreeName.trim()
                    ? { name: body.worktreeName.trim() }
                    : {},
                signal: options.signal
            })
        } catch (err) {
            warning = `The branch was made in the same directory: ${coreNativeErrorMessage(err)}`
        }
    }
    await t.request('POST', `/api/v1/sessions/${enc(forked)}/prompt`, {
        body: { prompt: instruction },
        signal: options.signal,
        timeoutMs: null
    })
    return {
        sessionId: forked,
        ...(warning ? { warning } : {})
    }
}

// --- the session: restart, reopen, clear, switch ---------------------------

export async function nativeRestartSession(
    t: CoreNativeTransport,
    sessionId: string,
    options: { signal?: AbortSignal } = {}
): Promise<SessionRestartResponse> {
    try {
        await restartAtHub(t, sessionId, options.signal)
        return { ok: true, outcome: 'restarted' } as unknown as SessionRestartResponse
    } catch (error) {
        rethrowLogin(error)
        return {
            ok: false,
            outcome: 'failed',
            reason: coreNativeErrorMessage(error),
            code: coreNativeErrorCode(error) ?? 'hub_unavailable'
        } as unknown as SessionRestartResponse
    }
}

export async function nativeReopenSession(
    t: CoreNativeTransport,
    sessionId: string,
    options: { signal?: AbortSignal } = {}
): Promise<ReopenSessionResponse> {
    try {
        const raw = await t.request('PATCH', sessionPath(sessionId), {
            body: { status: 'active' },
            signal: options.signal,
            timeoutMs: null
        })
        remember(raw)
        return { ok: true, sessionId, resumed: true } as unknown as ReopenSessionResponse
    } catch (error) {
        rethrowLogin(error)
        throw error
    }
}

export async function nativeClearConversation(
    t: CoreNativeTransport,
    sessionId: string,
    options: { signal?: AbortSignal } = {}
): Promise<{ sessionId: string }> {
    const raw = await t.request('POST', sessionPath(sessionId, '/clear'), {
        body: {},
        signal: options.signal,
        timeoutMs: null
    })
    remember(raw)
    await resync(sessionId, 'clear')
    return { sessionId }
}

export async function nativeSwitchSession(
    t: CoreNativeTransport,
    sessionId: string,
    body: Row,
    options: { signal?: AbortSignal } = {}
): Promise<{ ok: true }> {
    const settings: Row = {}
    for (const key of ['agent', 'model', 'modelReasoningEffort', 'permissionMode', 'interactionMode']) {
        if (body[key] !== undefined) settings[key] = body[key]
    }
    if (Object.keys(settings).length > 0) {
        const raw = await t.request('PATCH', sessionPath(sessionId), { body: settings, signal: options.signal })
        remember(raw)
    }
    await restartAtHub(t, sessionId, options.signal)
    return { ok: true }
}

// --- commands: what became of one ------------------------------------------

export async function nativeGetCommandReceipt(
    t: CoreNativeTransport,
    sessionId: string,
    commandId: string,
    kind: string = 'send',
    options: { signal?: AbortSignal } = {}
): Promise<CommandReceipt> {
    const header = { contract: 1, commandId, sessionId }
    let command: Row | null
    try {
        const raw = await t.request('GET', `/api/v1/commands/${enc(commandId)}`, { signal: options.signal })
        command = isRecord(raw) && isRecord(raw.command) ? raw.command : null
    } catch (error) {
        rethrowLogin(error)
        if (coreNativeErrorStatus(error) === 404) {
            return { ...header, state: 'unknown', kind } as unknown as CommandReceipt
        }
        throw error
    }
    if (!command) return { ...header, state: 'unknown', kind } as unknown as CommandReceipt
    const state = text(command.state)
    const legacy = legacyKind(command.kind, kind)
    if (state === 'applied') {
        const result = legacy === 'cancel' ? { status: 'cancelled', localId: null } : { ok: true }
        return { ...header, state: 'completed', kind: legacy, result } as unknown as CommandReceipt
    }
    if (state === 'rejected' || state === 'failed') {
        const error = isRecord(command.error) ? command.error : { message: text(command.error) }
        return {
            ...header,
            state: 'failed',
            kind: legacy,
            status: number(error.status) ?? 500,
            error
        } as unknown as CommandReceipt
    }
    return { ...header, state: 'pending', kind: legacy } as unknown as CommandReceipt
}

// --- the conversation as text: export, context, title ----------------------

export async function nativeGetSessionExport(
    t: CoreNativeTransport,
    sessionId: string,
    options: { signal?: AbortSignal; timeoutMs?: number | null } = {}
): Promise<BerrySessionExportResponse> {
    const bridge = activeBridge()
    const dto = bridge?.getSessionDto(sessionId) ?? (await sessionDto(t, sessionId, options.signal))
    const [rows, draftsRaw] = await Promise.all([
        conversation(t, sessionId, 20000, options.signal),
        t.request('GET', sessionPath(sessionId, '/drafts'), { signal: options.signal }).catch(() => null)
    ])
    const drafts = isRecord(draftsRaw) && Array.isArray(draftsRaw.drafts) ? draftsRaw.drafts.filter(isRecord) : []
    return {
        schemaVersion: 2,
        exportedAt: t.now(),
        session: projectSessionSummary(dto, null, { now: t.now() }),
        messages: projectMessages(rows, { now: t.now() }),
        scratchlist: drafts.map(draftEntry)
    } as unknown as BerrySessionExportResponse
}

export async function nativeGetMessageContext(
    t: CoreNativeTransport,
    sessionId: string,
    messageId: string,
    options: { signal?: AbortSignal } = {}
): Promise<MessageContextResponse | null> {
    const dto = await sessionDto(t, sessionId, options.signal)
    try {
        const direct = await t.request(
            'GET',
            `/api/v1/sessions/${enc(sessionId)}/messages/${enc(messageId)}/context?before=${CONTEXT_AROUND}&after=${CONTEXT_AROUND}`,
            { signal: options.signal }
        )
        if (isRecord(direct) && Array.isArray(direct.messages) && direct.messages.length > 0) {
            const directRows = direct.messages.filter(isRecord)
            const firstRow = directRows[0]
            const lastRow = directRows[directRows.length - 1]
            const headSeq = number(dto?.lastSeq)
            return {
                messages: projectMessages(directRows, { now: t.now() }),
                targetMessageId: text(direct.targetMessageId) || messageId,
                page: {
                    epoch: number(dto?.epoch) ?? 0,
                    nextBeforeSeq: number(firstRow?.seq),
                    nextBeforeAt: number(firstRow?.createdAt),
                    snapshotHeadSeq: headSeq,
                    snapshotHeadAt: number(dto?.lastEventAt) ?? number(dto?.updatedAt) ?? null,
                    hasMore: headSeq !== null && number(lastRow?.seq) !== null ? (number(lastRow?.seq)! < headSeq) : false
                }
            } as unknown as MessageContextResponse
        }
    } catch (error) {
        if (coreNativeErrorStatus(error) === 404 && coreNativeErrorCode(error) === 'message_not_found') {
            return null
        }
        rethrowLogin(error)
        if (coreNativeErrorStatus(error) !== 404 && coreNativeErrorStatus(error) !== 405) {
            // Older hubs or mocked unit harnesses fall through cleanly.
        }
    }
    const rows = await conversation(t, sessionId, MAX_ROWS, options.signal)
    const at = indexOfMessage(rows, messageId)
    if (at < 0) return null
    const start = Math.max(0, at - CONTEXT_AROUND)
    const end = Math.min(rows.length, at + CONTEXT_AROUND + 1)
    const first = rows[start]
    return {
        messages: projectMessages(rows.slice(start, end), { now: t.now() }),
        targetMessageId: text(rows[at]!.id) || messageId,
        page: {
            epoch: number(dto?.epoch) ?? 0,
            nextBeforeSeq: start > 0 ? number(first?.seq) : null,
            nextBeforeAt: start > 0 ? number(first?.createdAt) : null,
            snapshotHeadSeq: number(dto?.lastSeq) ?? null,
            snapshotHeadAt: number(dto?.lastEventAt) ?? number(dto?.updatedAt) ?? null,
            hasMore: end < rows.length
        }
    } as unknown as MessageContextResponse
}

export async function nativeSuggestSessionTitle(
    t: CoreNativeTransport,
    sessionId: string,
    options: { signal?: AbortSignal } = {}
): Promise<{ title: string }> {
    const bridge = activeBridge()
    const dto = bridge?.getSessionDto(sessionId) ?? (await sessionDto(t, sessionId, options.signal))
    let title = text(dto?.title).trim()
    if (!title) {
        const rows = await conversation(t, sessionId, PAGE, options.signal)
        const firstPrompt = rows.find((row) => text(row.role) === 'user')
        const content = firstPrompt?.content
        const words = typeof content === 'string'
            ? content
            : (isRecord(content) && typeof content.text === 'string' ? content.text : '')
        title = words.replace(/\s+/g, ' ').trim().slice(0, 60) || 'New session'
    }
    return { title }
}

// --- delivery, jobs ---------------------------------------------------------

export async function nativeVerifyDelivery(
    t: CoreNativeTransport,
    sessionId: string,
    body: Row,
    options: { signal?: AbortSignal } = {}
): Promise<{ verdicts: Array<{ localId: string; state: 'invoked' | 'held' | 'absent' | 'unknown'; invokedAt?: number }>; unsupported: boolean }> {
    const localIds = Array.isArray(body.localIds)
        ? body.localIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
        : []
    const raw = await t.request('POST', sessionPath(sessionId, '/messages/states'), {
        body: { localIds },
        signal: options.signal
    })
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
    return { verdicts, unsupported: false }
}

async function sendAgain(
    t: CoreNativeTransport,
    sessionId: string,
    messageId: string,
    options: { signal?: AbortSignal } = {}
): Promise<Row | null> {
    const raw = await t.request('POST', sessionPath(sessionId, `/messages/${enc(messageId)}/retry`), {
        body: {},
        signal: options.signal
    })
    return isRecord(raw) ? raw : null
}

export async function nativeRetryIndeterminateMessage(
    t: CoreNativeTransport,
    sessionId: string,
    messageId: string,
    options: { signal?: AbortSignal } = {}
): Promise<Row> {
    const raw = await sendAgain(t, sessionId, messageId, options)
    const localId = text(raw?.localId)
    switch (text(raw?.status)) {
        case 'retried': return { status: 'retried', localId }
        case 'queued': return { status: 'already-queued', localId }
        case 'not_now': return { status: 'retry-unavailable', localId }
        case 'invoked': return {
            status: 'invoked',
            message: { localId, invokedAt: number(raw?.invokedAt) }
        }
        default: return { status: 'not-found' }
    }
}

export async function nativeDeliverQueuedMessageNow(
    t: CoreNativeTransport,
    sessionId: string,
    messageId: string,
    options: { signal?: AbortSignal } = {}
): Promise<Row> {
    const raw = await sendAgain(t, sessionId, messageId, options)
    const localId = text(raw?.localId)
    switch (text(raw?.status)) {
        case 'retried':
        case 'queued': return { status: 'delivered', localId }
        case 'not_now': return { status: 'busy', localId }
        case 'invoked': return {
            status: 'invoked',
            message: { localId, invokedAt: number(raw?.invokedAt) }
        }
        default: return { status: 'not-found' }
    }
}

export async function nativeDeleteSessionJob(): Promise<{ ok: true }> {
    return { ok: true }
}

export async function nativeClearStaleSessionJob(): Promise<{ ok: true }> {
    return { ok: true }
}

// --- the session's own settings ---------------------------------------------

export async function nativeSetSessionHistoryRetention(
    t: CoreNativeTransport,
    sessionId: string,
    body: Row,
    options: { signal?: AbortSignal } = {}
): Promise<{ ok: true }> {
    await setSessionSettings(t, sessionId, { historyRetention: body.historyRetention ?? null }, options.signal)
    return { ok: true }
}

export async function nativeSetSessionExternalRefs(
    t: CoreNativeTransport,
    sessionId: string,
    body: Row,
    options: { signal?: AbortSignal } = {}
): Promise<{ ok: true; externalRefs: ExternalRef[] }> {
    const externalRefs = Array.isArray(body.externalRefs) ? body.externalRefs : []
    await setSessionSettings(t, sessionId, { externalRefs }, options.signal)
    return { ok: true, externalRefs: externalRefs as ExternalRef[] }
}

export async function nativeUpsertSessionExternalRef(
    t: CoreNativeTransport,
    sessionId: string,
    op: 'upsert' | 'remove-primary',
    body: Row,
    options: { signal?: AbortSignal } = {}
): Promise<{ ok: true; externalRefs: ExternalRef[] }> {
    const bridge = activeBridge()
    const dto = bridge?.getSessionDto(sessionId) ?? (await sessionDto(t, sessionId, options.signal))
    const current = isRecord(dto?.metadata) && Array.isArray(dto.metadata.externalRefs)
        ? dto.metadata.externalRefs.filter(isRecord)
        : []
    let externalRefs: Row[]
    if (op === 'remove-primary') {
        externalRefs = current.map((ref, index) => (index === 0 ? { ...ref, primary: false } : ref))
    } else {
        const ref = isRecord(body.ref) ? body.ref : null
        if (!ref) return { ok: true, externalRefs: current as unknown as ExternalRef[] }
        const key = (candidate: Row) => text(candidate.type) + ':' + text(candidate.id ?? candidate.url)
        const others = current.filter((candidate) => key(candidate) !== key(ref))
        externalRefs = ref.primary === true
            ? [ref, ...others.map((other) => ({ ...other, primary: false }))]
            : [...others, ref]
    }
    await setSessionSettings(t, sessionId, { externalRefs }, options.signal)
    return { ok: true, externalRefs: externalRefs as unknown as ExternalRef[] }
}

export async function nativeSetModelErrorAutoBridge(
    t: CoreNativeTransport,
    sessionId: string,
    body: Row,
    options: { signal?: AbortSignal } = {}
): Promise<{ ok: true }> {
    await setSessionSettings(t, sessionId, { modelErrorAutoBridge: body.enabled === true }, options.signal)
    return { ok: true }
}

export async function nativeAcknowledgeModelError(
    t: CoreNativeTransport,
    sessionId: string,
    body: Row,
    options: { signal?: AbortSignal } = {}
): Promise<{ ok: true }> {
    await setSessionSettings(t, sessionId, {
        modelErrorAcknowledged: text(body.eventId) || t.now()
    }, options.signal)
    return { ok: true }
}

// --- machines ---------------------------------------------------------------

export async function nativeRenameMachine(
    t: CoreNativeTransport,
    machineId: string,
    body: Row,
    options: { signal?: AbortSignal } = {}
): Promise<{ ok: true }> {
    const name = typeof body.displayName === 'string' ? body.displayName : (typeof body.name === 'string' ? body.name : '')
    await t.request('PATCH', `/api/v1/machines/${enc(machineId)}`, { body: { name }, signal: options.signal })
    return { ok: true }
}
