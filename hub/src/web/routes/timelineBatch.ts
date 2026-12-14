import { markWithdrawal } from '../unifiedUsage'
import { enrolled } from '../apiRollout'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { MESSAGES_PAGE_MAX, type MessagesResponse } from '@berry/protocol/apiTypes'
import {
    ChangeCheckQuerySchema, PreviewBatchQuerySchema, PREVIEW_ITEM_BYTES, PREVIEW_BATCH_BYTES,
    PREVIEW_PAGE_SIZE, type ChangeCheckResponse
} from '@berry/protocol/timeline'
import type { SyncEngine } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'
import { changeCheckEnabled, previewBatchEnabled, previewPlannerEnabled, timelineIndexEnabled } from '../timelinePolicy'
import { PreviewPlanner } from '../previewPlanner'
import type { TimelineViews } from '../timelineViews'
import { requireSyncEngine } from './guards'

type Preview = { sessionId: string } & (
    | { status: 'deferred' | 'unavailable' }
    | { status: 'hit'; next: string }
    | { status: 'changed'; next: string; data: MessagesResponse }
)
type Check = ChangeCheckResponse['items'][number]
const batchLimit = bodyLimit({
    maxSize: 8192,
    onError: c => c.json({ code: 'timeline_query_too_large', error: 'Query too large' }, 413)
})
const unavailable = { code: 'timeline_unavailable', error: 'Timeline capability disabled' }
const invalid = { code: 'invalid_timeline_query', error: 'Invalid batch' }

function parseFailure(error: unknown): null {
    if (error instanceof SyntaxError) return null
    throw error
}

// No redirects for batches: callers key their cache by the original id. Missing
// and forbidden entries have identical responses. Never borrow another item's grant.
function allowed(engine: SyncEngine, sessionId: string, namespace: string): boolean {
    return engine.canReadTimeline(sessionId, namespace)
}

export function createTimelineBatchRoutes(
    getEngine: () => SyncEngine | null,
    viewsFor: (engine: SyncEngine) => TimelineViews,
    project: (rows: MessagesResponse['messages'], preview: boolean) => MessagesResponse['messages']
) {
    const app = new Hono<WebAppEnv>()
    app.post('/sync/check', batchLimit, async c => {
        c.header('Cache-Control', 'private, no-store')
        const request = ChangeCheckQuerySchema.safeParse(await c.req.json().catch(parseFailure))
        if (!request.success) return c.json(invalid, 400)
        if (!changeCheckEnabled() || !enrolled(c)) {
            markWithdrawal(c)
            return c.json(unavailable, 409)
        }
        const engine = requireSyncEngine(c, getEngine)
        if (engine instanceof Response) return engine
        const principal = { namespace: c.get('namespace'), userId: c.get('userId') }
        const views = viewsFor(engine)
        const items: Check[] = []
        for (const { sessionId, base } of request.data.items) {
            if (items.length) await Bun.sleep(0) // yield between snapshots, never inside a transaction
            if (c.req.raw.signal.aborted) return new Response(null, { status: 499 })
            if (!allowed(engine, sessionId, principal.namespace)) {
                items.push({ sessionId, status: 'unavailable' })
                continue
            }
            const stamp = timelineIndexEnabled() ? engine.getTimelineStamp(sessionId, principal.namespace) : null
            const status = views.check(principal, sessionId, base, () => {
                const snapshot = engine.readBackgroundTail(sessionId, principal.namespace, MESSAGES_PAGE_MAX)
                if (snapshot === 'deferred') return snapshot
                return snapshot && { ...snapshot, messages: project(snapshot.messages, false) }
            }, stamp)
            items.push({ sessionId, status })
        }
        for (const item of items) {
            if (item.status !== 'unavailable' && !allowed(engine, item.sessionId, principal.namespace)) {
                item.status = 'unavailable'
            }
        }
        return c.json({ contract: 1, items })
    })

    const planners = new WeakMap<SyncEngine, PreviewPlanner>()
    app.post('/sessions/previews', batchLimit, async c => {
        c.header('Cache-Control', 'private, no-store')
        const request = PreviewBatchQuerySchema.safeParse(await c.req.json().catch(parseFailure))
        if (!request.success) return c.json(invalid, 400)
        if (!previewBatchEnabled() || !enrolled(c)) {
            markWithdrawal(c)
            return c.json(unavailable, 409)
        }
        const engine = requireSyncEngine(c, getEngine)
        if (engine instanceof Response) return engine
        const principal = { namespace: c.get('namespace'), userId: c.get('userId') }
        const views = viewsFor(engine)
        const budget = request.data.maxBytes ?? PREVIEW_BATCH_BYTES
        // Reserve an explicit response for every id, including escaping and UTF-8 overhead.
        const items: Preview[] = request.data.items.map(({ sessionId }) => ({ sessionId, status: 'deferred' }))
        const envelope = { contract: 1, items }
        const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v))
        const reserve = bytes('unavailable') - bytes('deferred')
        let used = bytes(envelope) + items.length * reserve
        if (used > budget) return c.json(invalid, 400)
        if (c.req.raw.signal.aborted) return new Response(null, { status: 499 })
        const planned = previewPlannerEnabled()
        const indexed = timelineIndexEnabled()
        const isHit = ({ sessionId, base }: typeof request.data.items[number]) => {
            const stamp = indexed && base ? engine.getTimelineStamp(sessionId, principal.namespace) : null
            return !!stamp && base === views.indexedPreviewToken(principal, sessionId, PREVIEW_PAGE_SIZE, stamp)
        }
        let order: Iterable<number> = items.keys()
        if (planned) {
            let planner = planners.get(engine)
            if (!planner) {
                planner = new PreviewPlanner()
                planners.set(engine, planner)
            }
            order = planner.schedule(engine, principal, request.data.items, items, isHit)
        }
        let first = true
        for (const i of order) {
            if (!first) await Bun.sleep(0)
            first = false
            if (c.req.raw.signal.aborted) return new Response(null, { status: 499 })
            const item = request.data.items[i]!
            const { sessionId, base } = item
            if (!allowed(engine, sessionId, principal.namespace)) {
                items[i] = { sessionId, status: 'unavailable' }
                continue
            }
            let candidate: Preview
            // A scheduling hint is not a validator: writes can interleave between items.
            if (base && isHit(item)) {
                candidate = { sessionId, status: 'hit', next: base }
            } else {
                if ((!base || planned) && budget - used < 256) continue
                if (planned && engine.isTimelineWriteBusy()) continue
                const result = indexed ? engine.readStampedTail(sessionId, principal.namespace, PREVIEW_PAGE_SIZE, true)
                    : { stamp: null, snapshot: engine.readBackgroundTail(sessionId, principal.namespace, PREVIEW_PAGE_SIZE) }
                const snapshot = result?.snapshot
                if (snapshot === 'deferred') continue
                if (!snapshot) {
                    items[i] = { sessionId, status: 'unavailable' }
                    continue
                }
                const { readThroughRevision: _, ...page } = snapshot.page
                const data = { page, messages: project(snapshot.messages, true) }
                const next = result.stamp ? views.indexedPreviewToken(principal, sessionId, PREVIEW_PAGE_SIZE, result.stamp)
                    : views.previewToken(principal, sessionId, data)
                candidate = base === next ? { sessionId, status: 'hit', next }
                    : { sessionId, status: 'changed', next, data }
            }
            const size = bytes(candidate)
            const delta = size - bytes(items[i]) - reserve
            if (size > PREVIEW_ITEM_BYTES || used + delta > budget) continue
            items[i] = candidate
            used += delta
        }
        // Revocation or deletion during a yield must win over an earlier preview.
        for (const [i, item] of items.entries()) {
            if ((item.status === 'changed' || item.status === 'hit') && !allowed(engine, item.sessionId, principal.namespace)) {
                items[i] = { sessionId: item.sessionId, status: 'unavailable' }
            }
        }
        return c.json(envelope)
    })
    return app
}
