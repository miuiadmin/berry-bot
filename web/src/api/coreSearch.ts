/**
 * Native `/api/v1` adapters for content search and single-message lookup
 * (W2-03/W3-02), moved out of `core-bridge/routes-search.ts`. The hub owns
 * full-text search; the legacy envelopes and bounded context window are the
 * page's.
 */

import type {
    DecryptedMessage,
    MessageContextResponse,
    SessionContentMatchesResponse,
    SessionContentSearchResponse,
    SessionSummary
} from '@/types/api'
import { activeBridge } from '@/core-bridge/facade'
import { projectMessages, projectSessionSummary } from '@/core-bridge/projections'
import type { NormalizedSessionDto } from '@/core-bridge/projections'
import {
    coreNativeError,
    coreNativeErrorStatus,
    isRecord,
    type CoreNativeTransport
} from './coreNative'

const HUB_SEARCH_LIMIT_MAX = 100
const LATEST_WINDOW_LIMIT = 500
const CONTEXT_LOOKBACK = 40

type Row = Record<string, unknown>

function truncationLooksLikely(snippet: string): boolean {
    return snippet.length >= 200 || snippet.endsWith('…') || snippet.endsWith('...')
}

function hitRole(raw: unknown): 'user' | 'assistant' {
    return typeof raw === 'string' && raw.toLowerCase() === 'user' ? 'user' : 'assistant'
}

function clampInt(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, Math.trunc(value)))
}

function numericParam(raw: string | null | undefined): number | null {
    if (raw === null || raw === undefined) return null
    const trimmed = raw.trim()
    if (!trimmed) return null
    const value = Number(trimmed)
    return Number.isFinite(value) ? Math.trunc(value) : null
}

async function sessionDtoFor(t: CoreNativeTransport, sessionId: string, signal?: AbortSignal): Promise<NormalizedSessionDto | null> {
    const bridge = activeBridge()
    const cached = bridge?.getSessionDto(sessionId)
    if (cached) return cached
    const raw = await t.request('GET', `/api/v1/sessions/${encodeURIComponent(sessionId)}`, { signal })
    const sessionRaw = isRecord(raw) && isRecord(raw.session) ? raw.session : raw
    return (bridge?.rememberSessionDto(sessionRaw) ?? null) as unknown as NormalizedSessionDto | null
}

async function summariesById(
    t: CoreNativeTransport,
    ids: readonly string[],
    signal?: AbortSignal
): Promise<Map<string, SessionSummary>> {
    const out = new Map<string, SessionSummary>()
    if (ids.length === 0) return out
    const bridge = activeBridge()
    const namespace = t.namespace()
    const wanted = new Set(ids)
    try {
        const result = await t.request('GET', '/api/v1/sessions', {
            query: { limit: 500, archived: 'all', namespace: namespace ?? undefined },
            signal
        })
        const sessions = isRecord(result) && Array.isArray(result.sessions) ? result.sessions.filter(isRecord) : []
        for (const item of sessions) {
            const id = typeof item.id === 'string' ? item.id : ''
            if (!wanted.has(id)) continue
            const dto = bridge?.getSessionDto(id) ?? item
            const vm = bridge?.view(id)
            const summary = vm && vm.sessionId === id
                ? vm.summary
                : projectSessionSummary(dto, null, { now: t.now() })
            out.set(id, summary as unknown as SessionSummary)
        }
    } catch {
        // Fall through to per-session fetches below.
    }
    for (const id of ids) {
        if (out.has(id)) continue
        try {
            const dto = await sessionDtoFor(t, id, signal)
            if (!dto) continue
            const vm = bridge?.view(id)
            const summary = vm && vm.sessionId === id
                ? vm.summary
                : projectSessionSummary(dto, null, { now: t.now() })
            out.set(id, summary as unknown as SessionSummary)
        } catch {
            // A hit naming a session that vanished is simply omitted.
        }
    }
    return out
}

function mapHitToMatch(raw: Row): {
    messageId: string
    role: 'user' | 'assistant'
    seq: number
    createdAt: number
    snippet: string
    truncated: boolean
} {
    const snippet = typeof raw.snippet === 'string' ? raw.snippet : ''
    return {
        messageId: typeof raw.messageId === 'string' ? raw.messageId : '',
        role: hitRole(raw.role),
        seq: typeof raw.seq === 'number' && Number.isFinite(raw.seq) ? raw.seq : 0,
        createdAt: typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? raw.createdAt : 0,
        snippet,
        truncated: truncationLooksLikely(snippet)
    }
}

export interface NativeContentSearchInput {
    method: 'GET' | 'POST'
    query: string
    limit?: number
    sessionIds?: readonly string[]
    signal?: AbortSignal
}

export async function nativeSearchSessionContent(
    t: CoreNativeTransport,
    input: NativeContentSearchInput
): Promise<SessionContentSearchResponse> {
    const query = input.query.trim()
    if (!query) throw coreNativeError(400, 'invalid_query', 'query must be a non-empty search query')
    const requestedLimit = numericParam(String(input.limit ?? 50)) ?? 50
    const hubLimit = clampInt(requestedLimit, 1, HUB_SEARCH_LIMIT_MAX)

    let sessionFilter: Set<string> | null = null
    if (input.method === 'POST' && input.sessionIds !== undefined) {
        const ids = input.sessionIds.filter((id) => typeof id === 'string' && id.trim().length > 0)
        sessionFilter = new Set(ids)
        if (sessionFilter.size === 0) {
            return { results: [], hasPotentiallyIncompleteResults: false }
        }
    }

    const hubQuery: Record<string, string | number> = { q: query, limit: hubLimit }
    if (sessionFilter && sessionFilter.size === 1) {
        hubQuery.sessionId = [...sessionFilter][0]!
    }
    const raw = await t.request('GET', '/api/v1/search', { query: hubQuery, signal: input.signal })
    const rawHits = isRecord(raw) && Array.isArray(raw.messages) ? raw.messages.filter(isRecord) : []
    const filtered = sessionFilter
        ? rawHits.filter((hit) => typeof hit.sessionId === 'string' && sessionFilter!.has(hit.sessionId))
        : rawHits

    const sessionIds = [...new Set(filtered.map((hit) => hit.sessionId).filter((id): id is string => typeof id === 'string'))]
    const summaries = await summariesById(t, sessionIds, input.signal)

    const results = []
    for (const hit of filtered) {
        const sessionId = typeof hit.sessionId === 'string' ? hit.sessionId : ''
        const session = summaries.get(sessionId)
        if (!session) continue
        const match = mapHitToMatch(hit)
        if (!match.messageId) continue
        results.push({ session, match })
    }
    results.sort((a, b) => (
        b.session.updatedAt - a.session.updatedAt
        || b.match.seq - a.match.seq
        || b.match.createdAt - a.match.createdAt
        || a.session.id.localeCompare(b.session.id)
    ))

    const clamped = requestedLimit > HUB_SEARCH_LIMIT_MAX && rawHits.length >= HUB_SEARCH_LIMIT_MAX
    const multiScope = Boolean(sessionFilter && sessionFilter.size > 1)
    return {
        results: results.slice(0, Math.max(1, requestedLimit)),
        hasPotentiallyIncompleteResults: clamped || multiScope
    } as unknown as SessionContentSearchResponse
}

export async function nativeSearchSessionContentMatches(
    t: CoreNativeTransport,
    sessionId: string,
    query: string,
    limit: number = 500,
    options: { signal?: AbortSignal } = {}
): Promise<SessionContentMatchesResponse> {
    const trimmed = query.trim()
    if (!trimmed) throw coreNativeError(400, 'invalid_query', 'query must be a non-empty search query')
    const requestedLimit = numericParam(String(limit)) ?? 500
    const hubLimit = clampInt(requestedLimit, 1, HUB_SEARCH_LIMIT_MAX)
    const raw = await t.request(
        'GET',
        `/api/v1/sessions/${encodeURIComponent(sessionId)}/messages/search`,
        { query: { q: trimmed, limit: hubLimit }, signal: options.signal }
    )
    const rawHits = isRecord(raw) && Array.isArray(raw.messages) ? raw.messages.filter(isRecord) : []
    const matches = []
    for (const hit of rawHits) {
        const match = mapHitToMatch(hit)
        if (!match.messageId) continue
        matches.push(match)
    }
    return {
        matches,
        total: matches.length,
        hasPotentiallyIncompleteResults: requestedLimit > HUB_SEARCH_LIMIT_MAX && matches.length >= HUB_SEARCH_LIMIT_MAX
    } as unknown as SessionContentMatchesResponse
}

async function latestMessageRows(t: CoreNativeTransport, sessionId: string, signal?: AbortSignal): Promise<Row[]> {
    const raw = await t.request(
        'GET',
        `/api/v1/sessions/${encodeURIComponent(sessionId)}/messages`,
        { query: { limit: LATEST_WINDOW_LIMIT }, signal }
    )
    return isRecord(raw) && Array.isArray(raw.messages) ? raw.messages.filter(isRecord) : []
}

function findMessageIndex(rows: Row[], messageId: string): number {
    return rows.findIndex((row) => row.id === messageId || row.localId === messageId)
}

function rowIdOf(row: Row, fallback: string): string {
    if (typeof row.id === 'string' && row.id.length > 0) return row.id
    if (typeof row.localId === 'string' && row.localId.length > 0) return row.localId
    return fallback
}

export async function nativeGetMessage(
    t: CoreNativeTransport,
    sessionId: string,
    messageId: string,
    options: { signal?: AbortSignal } = {}
): Promise<{ message: DecryptedMessage }> {
    const rows = await latestMessageRows(t, sessionId, options.signal)
    const index = findMessageIndex(rows, messageId)
    if (index < 0) throw coreNativeError(404, 'message_not_found', `message ${messageId} not found`)
    const message = projectMessages([rows[index]!], { now: t.now() })[0]
    if (!message) throw coreNativeError(404, 'message_not_found', `message ${messageId} not found`)
    return { message: message as unknown as DecryptedMessage }
}

/** Context derived from the latest 500-row window (routes-search legacy helper; kept for parity). */
export async function nativeGetMessageContextFromWindow(
    t: CoreNativeTransport,
    sessionId: string,
    messageId: string,
    options: { signal?: AbortSignal } = {}
): Promise<MessageContextResponse | null> {
    const rows = await latestMessageRows(t, sessionId, options.signal)
    const index = findMessageIndex(rows, messageId)
    if (index < 0) return null
    const start = Math.max(0, index - CONTEXT_LOOKBACK)
    const messages = projectMessages(rows.slice(start), { now: t.now() })
    const targetRaw = rows[index]!
    const rawTargetId = rowIdOf(targetRaw, messageId)
    const projectedTarget = messages.find((message) =>
        message.id === rawTargetId || message.id === messageId || message.localId === messageId)
    const targetMessageId = projectedTarget?.id ?? rawTargetId
    const first = messages.length > 0 ? messages[0] : null
    const last = messages.length > 0 ? messages[messages.length - 1] : null
    return {
        messages,
        targetMessageId,
        page: {
            epoch: 0,
            nextBeforeSeq: first && typeof first.seq === 'number' ? first.seq : null,
            nextBeforeAt: first && typeof first.createdAt === 'number' ? first.createdAt : null,
            snapshotHeadSeq: last && typeof last.seq === 'number' ? last.seq : null,
            snapshotHeadAt: last && typeof last.createdAt === 'number' ? last.createdAt : null,
            hasMore: start > 0
        }
    } as unknown as MessageContextResponse
}

export { coreNativeErrorStatus }
