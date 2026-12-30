/**
 * W1.6 legacy search + message-lookup routes.
 *
 * The Rust hub exposes full-text search over MySQL ngram (`GET /api/v1/search`,
 * `GET /api/v1/sessions/{id}/messages/search`) and has no single-message or
 * `around` endpoint. The handlers here:
 *
 *   - `GET|POST /api/sessions/content-search` → `/api/v1/search` (legacy
 *     `SessionContentSearchResponse`); POST `sessionIds` scopes by filtering
 *     the hub answer (single id uses the hub's `sessionId` filter).
 *   - `GET /api/sessions/:id/content-search` → `/api/v1/sessions/:id/messages/search`.
 *   - `GET /api/sessions/:id/messages/:messageId/context` → derived from the
 *     latest 500-row window (bounded `around` page); JSON `null` when the row
 *     is not in that window (the old store treats `null` as "gone").
 *   - `GET /api/sessions/:id/messages/:messageId` → same window lookup; 404
 *     `message_not_found` when absent.
 */

import type { MessagesResponse, SessionSummary } from '@/types/api'
import {
    isRecord,
    projectMessages,
    projectSessionSummary
} from './index'
import type { NormalizedSessionDto } from './index'
import {
    badRequest,
    clampInt,
    coreRequest,
    notFound,
    numericParam
} from './routes-helpers'
import type { HandlerResult, RouteContext, RouteDef } from './routes-helpers'

const SESSION_ID = '([^/]+)'
const MESSAGE_ID = '([^/]+)'
const HUB_SEARCH_LIMIT_MAX = 100
const LATEST_WINDOW_LIMIT = 500
const CONTEXT_LOOKBACK = 40

function truncationLooksLikely(snippet: string): boolean {
    return snippet.length >= 200 || snippet.endsWith('…') || snippet.endsWith('...')
}

function hitRole(raw: unknown): 'user' | 'assistant' {
    return typeof raw === 'string' && raw.toLowerCase() === 'user' ? 'user' : 'assistant'
}

async function sessionDtoFor(ctx: RouteContext, sessionId: string): Promise<NormalizedSessionDto | null> {
    const bridge = ctx.facade.ensureBridge(ctx.token)
    const cached = bridge.getSessionDto(sessionId)
    if (cached) return cached
    const raw = await coreRequest(ctx, 'GET', `/api/v1/sessions/${encodeURIComponent(sessionId)}`)
    const sessionRaw = isRecord(raw) && isRecord(raw.session) ? raw.session : raw
    return bridge.rememberSessionDto(sessionRaw)
}

async function summariesById(
    ctx: RouteContext,
    ids: readonly string[]
): Promise<Map<string, SessionSummary>> {
    const out = new Map<string, SessionSummary>()
    if (ids.length === 0) return out
    const bridge = ctx.facade.ensureBridge(ctx.token)
    const namespace = ctx.facade.namespaceForToken(ctx.token)
    const wanted = new Set(ids)
    try {
        const result = await bridge.listSessions({
            limit: 500,
            archived: 'all',
            namespace: namespace ?? undefined,
            signal: ctx.signal
        })
        for (const item of result.sessions) {
            if (!wanted.has(item.id)) continue
            const dto = bridge.getSessionDto(item.id) ?? item
            const vm = bridge.view(item.id)
            const summary = vm && vm.sessionId === item.id
                ? vm.summary
                : projectSessionSummary(dto, null, { now: ctx.facade.now() })
            out.set(item.id, summary as unknown as SessionSummary)
        }
    } catch {
        // Fall through to per-session fetches below.
    }
    for (const id of ids) {
        if (out.has(id)) continue
        try {
            const dto = await sessionDtoFor(ctx, id)
            if (!dto) continue
            const vm = bridge.view(id)
            const summary = vm && vm.sessionId === id
                ? vm.summary
                : projectSessionSummary(dto, null, { now: ctx.facade.now() })
            out.set(id, summary as unknown as SessionSummary)
        } catch {
            // A hit naming a session that vanished is simply omitted.
        }
    }
    return out
}

function mapHitToMatch(raw: Record<string, unknown>): {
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

async function handleContentSearch(ctx: RouteContext): Promise<HandlerResult> {
    const body = ctx.method === 'POST' ? safeBody(ctx) : {}
    const rawQuery = ctx.method === 'POST' ? body.query : ctx.query.get('query')
    const query = typeof rawQuery === 'string' ? rawQuery.trim() : ''
    if (!query) throw badRequest('invalid_query', 'query must be a non-empty search query')

    const rawLimit = ctx.method === 'POST' ? body.limit : numericParam(ctx.query.get('limit'))
    const requestedLimit = numericParam(String(rawLimit ?? '')) ?? 50
    const hubLimit = clampInt(requestedLimit, 1, HUB_SEARCH_LIMIT_MAX)

    let sessionFilter: Set<string> | null = null
    if (ctx.method === 'POST' && Array.isArray(body.sessionIds)) {
        const ids = body.sessionIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
        sessionFilter = new Set(ids)
        if (sessionFilter.size === 0) {
            return { body: { results: [], hasPotentiallyIncompleteResults: false } }
        }
    }

    const hubQuery: Record<string, string | number> = { q: query, limit: hubLimit }
    if (sessionFilter && sessionFilter.size === 1) {
        hubQuery.sessionId = [...sessionFilter][0]!
    }
    const raw = await coreRequest(ctx, 'GET', '/api/v1/search', { query: hubQuery })
    const rawHits = isRecord(raw) && Array.isArray(raw.messages) ? raw.messages.filter(isRecord) : []
    const filtered = sessionFilter
        ? rawHits.filter((hit) => typeof hit.sessionId === 'string' && sessionFilter!.has(hit.sessionId))
        : rawHits

    const sessionIds = [...new Set(filtered.map((hit) => hit.sessionId).filter((id): id is string => typeof id === 'string'))]
    const summaries = await summariesById(ctx, sessionIds)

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
        body: {
            results: results.slice(0, Math.max(1, requestedLimit)),
            hasPotentiallyIncompleteResults: clamped || multiScope
        }
    }
}

function safeBody(ctx: RouteContext): Record<string, unknown> {
    if (!ctx.req.body || typeof ctx.req.body !== 'string') return {}
    try {
        const parsed: unknown = JSON.parse(ctx.req.body)
        return isRecord(parsed) ? parsed : {}
    } catch {
        return {}
    }
}

async function handleSessionContentMatches(ctx: RouteContext): Promise<HandlerResult> {
    const sessionId = ctx.params[0]!
    const query = (ctx.query.get('query') ?? '').trim()
    if (!query) throw badRequest('invalid_query', 'query must be a non-empty search query')
    const requestedLimit = numericParam(ctx.query.get('limit')) ?? 500
    const hubLimit = clampInt(requestedLimit, 1, HUB_SEARCH_LIMIT_MAX)
    const raw = await coreRequest(
        ctx,
        'GET',
        `/api/v1/sessions/${encodeURIComponent(sessionId)}/messages/search`,
        { query: { q: query, limit: hubLimit } }
    )
    const rawHits = isRecord(raw) && Array.isArray(raw.messages) ? raw.messages.filter(isRecord) : []
    const matches = []
    for (const hit of rawHits) {
        const match = mapHitToMatch(hit)
        if (!match.messageId) continue
        matches.push(match)
    }
    return {
        body: {
            matches,
            total: matches.length,
            hasPotentiallyIncompleteResults: requestedLimit > HUB_SEARCH_LIMIT_MAX && matches.length >= HUB_SEARCH_LIMIT_MAX
        }
    }
}

async function latestMessageRows(ctx: RouteContext, sessionId: string): Promise<Record<string, unknown>[]> {
    const raw = await coreRequest(
        ctx,
        'GET',
        `/api/v1/sessions/${encodeURIComponent(sessionId)}/messages`,
        { query: { limit: LATEST_WINDOW_LIMIT } }
    )
    return isRecord(raw) && Array.isArray(raw.messages) ? raw.messages.filter(isRecord) : []
}

function findMessageIndex(rows: Array<Record<string, unknown>>, messageId: string): number {
    return rows.findIndex((row) => row.id === messageId || row.localId === messageId)
}

function rowIdOf(row: Record<string, unknown>, fallback: string): string {
    if (typeof row.id === 'string' && row.id.length > 0) return row.id
    if (typeof row.localId === 'string' && row.localId.length > 0) return row.localId
    return fallback
}

async function handleMessageContext(ctx: RouteContext): Promise<HandlerResult> {
    const sessionId = ctx.params[0]!
    const messageId = ctx.params[1]!
    const dto = await sessionDtoFor(ctx, sessionId)
    if (!dto) throw notFound('session_not_found', `session ${sessionId} not found`)
    const rows = await latestMessageRows(ctx, sessionId)
    const index = findMessageIndex(rows, messageId)
    if (index < 0) return { body: null }

    const start = Math.max(0, index - CONTEXT_LOOKBACK)
    const windowRaw = rows.slice(start)
    const now = ctx.facade.now()
    const messages = projectMessages(windowRaw, { now }) as unknown as MessagesResponse['messages']
    const targetRaw = rows[index]!
    const rawTargetId = rowIdOf(targetRaw, messageId)
    const projectedTarget = messages.find((message) =>
        message.id === rawTargetId || message.id === messageId || message.localId === messageId)
    const targetMessageId = projectedTarget?.id ?? rawTargetId

    const first = messages.length > 0 ? messages[0] : null
    const last = messages.length > 0 ? messages[messages.length - 1] : null
    const nextBeforeSeq = first && typeof first.seq === 'number' ? first.seq : null
    const nextBeforeAt = first && typeof first.createdAt === 'number' ? first.createdAt : null
    const lastSeq = last && typeof last.seq === 'number' ? last.seq : null
    const lastAt = last && typeof last.createdAt === 'number' ? last.createdAt : null
    return {
        body: {
            messages,
            targetMessageId,
            page: {
                epoch: dto.epoch ?? 0,
                nextBeforeSeq,
                nextBeforeAt,
                snapshotHeadSeq: lastSeq ?? (dto.lastSeq || null),
                snapshotHeadAt: lastAt ?? dto.lastEventAt ?? dto.updatedAt ?? null,
                hasMore: start > 0
            }
        }
    }
}

async function handleGetMessage(ctx: RouteContext): Promise<HandlerResult> {
    const sessionId = ctx.params[0]!
    const messageId = ctx.params[1]!
    const rows = await latestMessageRows(ctx, sessionId)
    const index = findMessageIndex(rows, messageId)
    if (index < 0) throw notFound('message_not_found', `message ${messageId} not found`)
    const message = projectMessages([rows[index]!], { now: ctx.facade.now() })[0]
    if (!message) throw notFound('message_not_found', `message ${messageId} not found`)
    return { body: { message } }
}

export const searchRoutes: RouteDef[] = [
    {
        method: 'GET',
        pattern: /^\/api\/sessions\/content-search$/,
        name: 'searchSessionContentGet',
        handler: handleContentSearch
    },
    {
        method: 'POST',
        pattern: /^\/api\/sessions\/content-search$/,
        name: 'searchSessionContentPost',
        handler: handleContentSearch
    },
    {
        method: 'GET',
        pattern: new RegExp(`^/api/sessions/${SESSION_ID}/content-search$`),
        name: 'searchSessionContentMatches',
        handler: handleSessionContentMatches
    },
    {
        method: 'GET',
        pattern: new RegExp(`^/api/sessions/${SESSION_ID}/messages/${MESSAGE_ID}/context$`),
        name: 'getMessageContext',
        handler: handleMessageContext
    },
    {
        method: 'GET',
        pattern: new RegExp(`^/api/sessions/${SESSION_ID}/messages/${MESSAGE_ID}$`),
        name: 'getMessage',
        handler: handleGetMessage
    }
]