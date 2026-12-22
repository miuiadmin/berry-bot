import { markWithdrawal } from '../unifiedUsage'
import { enrolled } from '../apiRollout'
import { createHash } from 'node:crypto'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { TimelineReadQuerySchema } from '@berry/protocol/timeline'
import { timelineIndexEnabled, timelinePatchEnabled, timelineReadEnabled, timelineRangeEnabled } from '../timelinePolicy'
import { createTimelineBatchRoutes } from './timelineBatch'
import { TimelineViews } from '../timelineViews'
import { DeliveryVerifyRequestSchema, AGENT_MESSAGE_PAYLOAD_TYPE, DeleteMessageRequestSchema, isObject, MessagesQuerySchema, QueuedStateRequestSchema, SendMessageRequestSchema } from '@berry/protocol'
import type { MessagesQuery, MessagesResponse } from '@berry/protocol/apiTypes'
import type { MessagePageRowHashes } from '../../sync/messageService'
import type { SyncEngine } from '../../sync/syncEngine'
import { sendSessionMessage } from './sessionWrites'
import type { WebAppEnv } from '../middleware/auth'
import { requireSessionFromParam, requireSyncEngine } from './guards'
import { stripLargeInlineImagePreviews } from '../../sync/attachmentPreviews'

export const PREVIEW_TOOL_MAX_CHARS = 2_048
export const PREVIEW_TOOL_HEAD_CHARS = 1_536
export const PREVIEW_TOOL_TAIL_CHARS = 512
export const PREVIEW_TRUNCATION_MARKER = '\n…[truncated]\n'
export const PREVIEW_THINKING_MAX_CHARS = 512
const PREVIEW_THINKING_SIGNATURE_MAX_CHARS = 64
const PREVIEW_MAX_WALK_DEPTH = 6

export type TruncatedContentMeta = {
    originalBytes: number
    fields: string[]
}

export type PreviewMessageProjection = {
    content: unknown
    truncatedContent?: TruncatedContentMeta
}

function truncateToolString(value: string): string | null {
    if (value.length <= PREVIEW_TOOL_MAX_CHARS) {
        return null
    }
    return `${value.slice(0, PREVIEW_TOOL_HEAD_CHARS)}${PREVIEW_TRUNCATION_MARKER}${value.slice(-PREVIEW_TOOL_TAIL_CHARS)}`
}

function truncateThinkingString(value: string): string | null {
    if (value.length <= PREVIEW_THINKING_MAX_CHARS) {
        return null
    }
    return `${value.slice(0, PREVIEW_THINKING_MAX_CHARS)}\n…[truncated]`
}

function truncateLargeStringsDeep(
    value: unknown,
    fieldName: string,
    fields: Set<string>,
    depth = 0
): { value: unknown; changed: boolean } {
    if (depth > PREVIEW_MAX_WALK_DEPTH) {
        return { value, changed: false }
    }
    if (typeof value === 'string') {
        const truncated = truncateToolString(value)
        if (truncated !== null) {
            fields.add(fieldName)
            return { value: truncated, changed: true }
        }
        return { value, changed: false }
    }
    if (Array.isArray(value)) {
        let changed = false
        let next: unknown[] | null = null
        for (let i = 0; i < value.length; i++) {
            const res = truncateLargeStringsDeep(value[i], fieldName, fields, depth + 1)
            if (res.changed) {
                if (!next) {
                    next = value.slice()
                }
                next[i] = res.value
                changed = true
            }
        }
        return { value: next ?? value, changed }
    }
    if (isObject(value)) {
        let changed = false
        let next: Record<string, unknown> | null = null
        for (const [key, entry] of Object.entries(value)) {
            const res = truncateLargeStringsDeep(entry, fieldName, fields, depth + 1)
            if (res.changed) {
                if (!next) {
                    next = { ...value }
                }
                next[key] = res.value
                changed = true
            }
        }
        return { value: next ?? value, changed }
    }
    return { value, changed: false }
}

function projectClaudeContentBlocks(
    blocks: unknown[],
    fields: Set<string>
): { blocks: unknown[]; changed: boolean } {
    let changed = false
    let nextBlocks: unknown[] | null = null

    for (let i = 0; i < blocks.length; i++) {
        const block = blocks[i]
        if (!isObject(block)) {
            continue
        }
        // Visible user or assistant prose must never be truncated.
        if (block.type === 'text') {
            continue
        }
        if (block.type === 'thinking') {
            let blockChanged = false
            let nextBlock: Record<string, unknown> | null = null
            if (typeof block.thinking === 'string') {
                const truncated = truncateThinkingString(block.thinking)
                if (truncated !== null) {
                    nextBlock = { ...block, thinking: truncated }
                    fields.add('thinking')
                    blockChanged = true
                }
            }
            if (typeof block.signature === 'string' && block.signature.length > PREVIEW_THINKING_SIGNATURE_MAX_CHARS) {
                nextBlock = nextBlock ? { ...nextBlock } : { ...block }
                delete nextBlock.signature
                fields.add('thinking.signature')
                blockChanged = true
            }
            if (blockChanged && nextBlock) {
                if (!nextBlocks) {
                    nextBlocks = blocks.slice()
                }
                nextBlocks[i] = nextBlock
                changed = true
            }
            continue
        }
        if (block.type === 'tool_use' && block.input !== undefined) {
            const res = truncateLargeStringsDeep(block.input, 'tool_use.input', fields)
            if (res.changed) {
                if (!nextBlocks) {
                    nextBlocks = blocks.slice()
                }
                nextBlocks[i] = { ...block, input: res.value }
                changed = true
            }
            continue
        }
        if (block.type === 'tool_result' && block.content !== undefined) {
            const res = truncateLargeStringsDeep(block.content, 'tool_result', fields)
            if (res.changed) {
                if (!nextBlocks) {
                    nextBlocks = blocks.slice()
                }
                nextBlocks[i] = { ...block, content: res.value }
                changed = true
            }
        }
    }

    return { blocks: nextBlocks ?? blocks, changed }
}

function projectInnerPayload(
    inner: unknown,
    fields: Set<string>
): { value: unknown; changed: boolean } {
    if (!isObject(inner)) {
        return { value: inner, changed: false }
    }

    if (inner.type === 'output' && isObject(inner.data)) {
        const data = inner.data
        let dataChanged = false
        let nextData: Record<string, unknown> | null = null

        if ((data.type === 'assistant' || data.type === 'user') && isObject(data.message) && Array.isArray(data.message.content)) {
            const projected = projectClaudeContentBlocks(data.message.content, fields)
            if (projected.changed) {
                nextData = {
                    ...data,
                    message: {
                        ...data.message,
                        content: projected.blocks
                    }
                }
                dataChanged = true
            }
        }
        if (data.type === 'user' && data.toolUseResult !== undefined) {
            const res = truncateLargeStringsDeep(data.toolUseResult, 'tool_result', fields)
            if (res.changed) {
                nextData = nextData ? { ...nextData, toolUseResult: res.value } : { ...data, toolUseResult: res.value }
                dataChanged = true
            }
        }

        if (dataChanged && nextData) {
            return { value: { ...inner, data: nextData }, changed: true }
        }
        return { value: inner, changed: false }
    }

    if (inner.type === AGENT_MESSAGE_PAYLOAD_TYPE && isObject(inner.data)) {
        const data = inner.data
        // Visible assistant text must never be truncated.
        if (data.type === 'message') {
            return { value: inner, changed: false }
        }
        if (data.type === 'reasoning') {
            let dataChanged = false
            let nextData: Record<string, unknown> | null = null
            if (typeof data.message === 'string') {
                const truncated = truncateThinkingString(data.message)
                if (truncated !== null) {
                    nextData = { ...data, message: truncated }
                    fields.add('thinking')
                    dataChanged = true
                }
            }
            if (typeof data.signature === 'string' && data.signature.length > PREVIEW_THINKING_SIGNATURE_MAX_CHARS) {
                nextData = nextData ? { ...nextData } : { ...data }
                delete nextData.signature
                fields.add('thinking.signature')
                dataChanged = true
            }
            if (dataChanged && nextData) {
                return { value: { ...inner, data: nextData }, changed: true }
            }
            return { value: inner, changed: false }
        }
        if (data.type === 'tool-call') {
            let dataChanged = false
            let nextData: Record<string, unknown> | null = null
            if (data.input !== undefined) {
                const res = truncateLargeStringsDeep(data.input, 'tool_use.input', fields)
                if (res.changed) {
                    nextData = { ...data, input: res.value }
                    dataChanged = true
                }
            }
            if (data.nativeArgs !== undefined) {
                const res = truncateLargeStringsDeep(data.nativeArgs, 'tool_use.input', fields)
                if (res.changed) {
                    nextData = nextData ? { ...nextData, nativeArgs: res.value } : { ...data, nativeArgs: res.value }
                    dataChanged = true
                }
            }
            if (dataChanged && nextData) {
                return { value: { ...inner, data: nextData }, changed: true }
            }
            return { value: inner, changed: false }
        }
        if (data.type === 'tool-call-result' && data.output !== undefined) {
            const res = truncateLargeStringsDeep(data.output, 'tool_result', fields)
            if (res.changed) {
                return { value: { ...inner, data: { ...data, output: res.value } }, changed: true }
            }
            return { value: inner, changed: false }
        }
    }

    return { value: inner, changed: false }
}

/**
 * Pure first-paint preview projection (`R3-12`): truncates collapsible
 * `tool_result`, oversized `tool_use` input fields, and `thinking`/reasoning
 * blocks (plus strips large thinking signatures) without ever modifying user
 * text, visible assistant text, or mutating the original message object.
 */
export function projectPreviewMessageContent(content: unknown): PreviewMessageProjection {
    if (!isObject(content)) {
        return { content }
    }

    const fields = new Set<string>()
    let projected: unknown = content
    let changed = false

    if (typeof content.role === 'string' && 'content' in content) {
        // User prompts must never be truncated.
        if (content.role === 'user') {
            return { content }
        }
        if (content.role === 'agent' || content.role === 'assistant') {
            const res = projectInnerPayload(content.content, fields)
            if (res.changed) {
                projected = { ...content, content: res.value }
                changed = true
            }
        }
    } else if (content.type === 'output' || content.type === AGENT_MESSAGE_PAYLOAD_TYPE) {
        const res = projectInnerPayload(content, fields)
        if (res.changed) {
            projected = res.value
            changed = true
        }
    }

    if (!changed || fields.size === 0) {
        return { content }
    }

    return {
        content: projected,
        truncatedContent: {
            originalBytes: Buffer.byteLength(JSON.stringify(content), 'utf8'),
            fields: Array.from(fields)
        }
    }
}

function etagMatches(headerValue: string | undefined, etag: string): boolean {
    if (!headerValue) {
        return false
    }
    return headerValue
        .split(',')
        .some((candidate) => candidate.trim().replace(/^W\//, '') === etag)
}

/** The fingerprint part of a messages query; undefined when it asks for none of it. */
function rowHashesOf(query: MessagesQuery): MessagePageRowHashes | undefined {
    if (query.rowHashes === '1' && query.knownEpoch !== undefined) {
        // `manifestAnyEpoch` is a manifest's alone: its list is answered under
        // the hub's current epoch even when `knownEpoch` is not it.
        return { kind: 'manifest', knownEpoch: query.knownEpoch, ...(query.manifestAnyEpoch === '1' ? { anyEpoch: true as const } : {}) }
    }
    if (query.ids !== undefined && query.knownEpoch !== undefined && query.withRowHashes === '1') {
        return { kind: 'ids', knownEpoch: query.knownEpoch, ids: query.ids.split(',') }
    }
    return query.withRowHashes === '1' ? { kind: 'label' } : undefined
}

function projectMessages(rows: MessagesResponse['messages'], previewMode: boolean) {
    let messages = stripLargeInlineImagePreviews(rows)
    if (previewMode) {
        messages = messages.map((message) => {
            const projected = projectPreviewMessageContent(message.content)
            return projected.truncatedContent
                ? { ...message, content: projected.content, truncatedContent: projected.truncatedContent }
                : message
        })
    }
    return messages
}

export function createMessagesRoutes(getSyncEngine: () => SyncEngine | null): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()

    // Scope view handles to the engine lifetime, including replacement after a restore.
    const timelines = new WeakMap<SyncEngine, TimelineViews>()
    const viewsFor = (engine: SyncEngine) => {
        let views = timelines.get(engine)
        if (!views) {
            views = new TimelineViews()
            timelines.set(engine, views)
        }
        return views
    }
    app.route('/', createTimelineBatchRoutes(getSyncEngine, viewsFor, projectMessages))
    app.post('/sessions/:id/timeline/query', bodyLimit({
        maxSize: 4096,
        onError: c => c.json({ code: 'timeline_query_too_large', error: 'Query too large' }, 413)
    }), async c => {
        c.header('Cache-Control', 'private, no-store')
        const body = await c.req.json().catch((error: unknown) => {
            if (error instanceof SyntaxError) return null
            throw error // Preserve the body-limit middleware’s 413 for streamed requests.
        })
        const parsed = TimelineReadQuerySchema.safeParse(body)
        if (!parsed.success) return c.json({ code: 'invalid_timeline_query', error: 'Invalid timeline query' }, 400)
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) return engine
        const access = requireSessionFromParam(c, engine)
        if (access instanceof Response) return access
        const query = parsed.data
        const namespace = c.get('namespace')
        const sessionId = access.sessionId
        const projection = query.projection
        if (query.intent.kind !== 'tail') {
            if (!timelineRangeEnabled() || !enrolled(c)) {
                markWithdrawal(c)
                return c.json({ code: 'timeline_unavailable', error: 'Ranges disabled' }, 409)
            }
            const snapshot = engine.readTimelineRange(sessionId, namespace, query.intent)
            if (!snapshot) return c.json({ code: 'session_not_found', error: 'Session not found' }, 404)
            const preview = projection === 'messages.preview.v1'
            const data = snapshot.data
            if (data) {
                data.messages = projectMessages(data.messages, preview)
                if (preview && 'readThroughRevision' in data.page) delete data.page.readThroughRevision
            }
            return c.json({ contract: 1, sessionId, projection, kind: snapshot.kind, data })
        }
        if (!timelineReadEnabled() || !enrolled(c)) {
            markWithdrawal(c)
            return c.json({ code: 'timeline_unavailable', error: 'Timeline query disabled' }, 409)
        }
        const views = viewsFor(engine)
        const principal = { namespace, userId: c.get('userId') }
        const tail = { ...query, intent: query.intent }
        const indexed = timelineIndexEnabled()
        const patch = timelinePatchEnabled()
        if (indexed && patch && 'base' in query && query.base) {
            const hit = views.unchanged(principal, sessionId, tail, engine.getTimelineStamp(sessionId, namespace))
            if (hit) return c.json(hit)
        }
        const result = indexed ? engine.readStampedTail(sessionId, namespace, query.intent.limit, false)
            : { stamp: null, snapshot: engine.readTimelineTail(sessionId, namespace, query.intent.limit) }
        const snapshot = result?.snapshot
        if (!snapshot || snapshot === 'deferred') return c.json({ code: 'session_not_found', error: 'Session not found' }, 404)
        const messages = projectMessages(snapshot.messages, projection === 'messages.preview.v1')
        return c.json(views.respond(principal, sessionId, tail, { page: snapshot.page, messages }, patch, result.stamp))
    })

    app.get('/sessions/:id/messages', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }
        const sessionId = sessionResult.sessionId

        const parsed = MessagesQuerySchema.safeParse(c.req.query())
        if (!parsed.success) {
            return c.json({ error: 'Invalid query', issues: parsed.error.flatten() }, 400)
        }

        const limit = parsed.data.limit ?? 50
        const before = parsed.data.beforeAt !== undefined && parsed.data.beforeSeq !== undefined
            ? { at: parsed.data.beforeAt, seq: parsed.data.beforeSeq }
            : null
        const after = parsed.data.afterAt !== undefined && parsed.data.afterSeq !== undefined
            ? { at: parsed.data.afterAt, seq: parsed.data.afterSeq }
            : null
        const until = parsed.data.untilAt !== undefined && parsed.data.untilSeq !== undefined
            ? { at: parsed.data.untilAt, seq: parsed.data.untilSeq }
            : null
        const page = engine.getMessagesPage(sessionId, {
            limit,
            before,
            after,
            until,
            epoch: parsed.data.epoch ?? null,
            minConversation: parsed.data.minConversation,
            rowHashes: rowHashesOf(parsed.data)
        })
        // Large inline image previews do not ride along on pages; the web
        // fetches them on demand from the attachment preview route below.
        const previewMode = c.req.query('previewMode') === '1'
        const messages = projectMessages(page.messages, previewMode)
        return c.json({ ...page, messages })
    })

    app.get('/sessions/:id/messages/:messageId/attachments/:attachmentId/preview', (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        const preview = engine.getMessageAttachmentPreview(
            sessionResult.sessionId,
            c.req.param('messageId'),
            c.req.param('attachmentId')
        )
        if (!preview) {
            return c.json({ error: 'Attachment preview not found' }, 404)
        }
        return new Response(preview.data, {
            headers: {
                'Content-Type': preview.mimeType,
                'Content-Length': String(preview.data.byteLength),
                'X-Content-Type-Options': 'nosniff',
                // Message content is immutable, so the browser keeps the image
                // across every later page refetch of the same session.
                'Cache-Control': 'private, max-age=31536000, immutable',
            },
        })
    })

    app.get('/sessions/:id/messages/:messageId/context', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        const context = engine.getMessageContext(sessionResult.sessionId, c.req.param('messageId'))
        if (!context) {
            return c.json(context)
        }
        return c.json({ ...context, messages: stripLargeInlineImagePreviews(context.messages) })
    })

    app.get('/sessions/:id/messages/:messageId', (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        const message = engine.getMessage(sessionResult.sessionId, c.req.param('messageId'))
        if (!message) {
            return c.json({ error: 'Message not found' }, 404)
        }

        const body = JSON.stringify({ message })
        const etag = `"${createHash('sha256').update(body).digest('hex').slice(0, 24)}"`
        const cacheControl = 'private, max-age=31536000, immutable'
        if (etagMatches(c.req.header('If-None-Match'), etag)) {
            return new Response(null, {
                status: 304,
                headers: {
                    ETag: etag,
                    'Cache-Control': cacheControl
                }
            })
        }

        return new Response(body, {
            status: 200,
            headers: {
                'Content-Type': 'application/json; charset=utf-8',
                'Cache-Control': cacheControl,
                ETag: etag
            }
        })
    })

    app.delete('/sessions/:id/messages/:messageId', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }
        const sessionId = sessionResult.sessionId
        const messageId = c.req.param('messageId')
        // `?automatic=1`: the request is the page's own and not the user's hand — made by its
        // reconciler, or as the page leaves. The hub does not resolve by it a row whose delivery it
        // cannot make out; that row is left for the user to retry or discard.
        const automatic = c.req.query('automatic') === '1'

        const result = await engine.cancelQueuedMessage(sessionId, messageId, automatic ? { automatic: true } : {})
        return c.json(result)
    })

    app.post('/sessions/:id/messages/:messageId/delete', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        const rawBody = await c.req.text()
        let body: unknown = {}
        if (rawBody.trim()) {
            try {
                body = JSON.parse(rawBody)
            } catch {
                return c.json({ error: 'Invalid JSON body' }, 400)
            }
        }
        const parsed = DeleteMessageRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body', issues: parsed.error.flatten() }, 400)
        }

        const result = await engine.deleteMessages(
            sessionResult.sessionId,
            c.req.param('messageId'),
            c.get('namespace'),
            parsed.data
        )
        if (!result.ok) {
            const status = result.code === 'not_found'
                ? 404
                : (result.code === 'invalid_request' || result.code === 'unsupported_flavor' || result.code === 'unsupported')
                    ? 400
                    : result.code === 'failed'
                        ? 500
                        : 409
            return c.json(
                {
                    error: result.error,
                    code: result.code,
                    ...(result.currentEpoch !== undefined ? { currentEpoch: result.currentEpoch } : {})
                },
                status
            )
        }
        return c.json(result)
    })

    app.post('/sessions/:id/messages/:messageId/steer', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine, { requireActive: true })
        if (sessionResult instanceof Response) {
            return sessionResult
        }
        const sessionId = sessionResult.sessionId
        const messageId = c.req.param('messageId')

        const result = await engine.steerQueuedMessage(sessionId, messageId)
        return c.json(result)
    })

    app.post('/sessions/:id/messages/:messageId/retry', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }
        return c.json(await engine.retryIndeterminateMessage(
            sessionResult.sessionId,
            c.req.param('messageId')
        ))
    })

    // Explicit "send now" for a queued row (queued-bar ↑ affordance). No
    // requireActive: the primary use case is a row stranded by an abort, when
    // the session exists but no turn is running.
    app.post('/sessions/:id/messages/:messageId/deliver-now', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }
        return c.json(await engine.deliverQueuedMessageNow(
            sessionResult.sessionId,
            c.req.param('messageId')
        ))
    })

    app.post('/sessions/:id/messages/queued-state', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }
        const sessionId = sessionResult.sessionId

        const body = await c.req.json().catch(() => null)
        const parsed = QueuedStateRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body', issues: parsed.error.flatten() }, 400)
        }

        const localIds = [...new Set(parsed.data.localIds)]
        if (localIds.length === 0) {
            return c.json({ queuedLocalIds: [], indeterminateLocalIds: [], invokedLocalMessages: [] })
        }
        return c.json(engine.getQueuedState(sessionId, localIds))
    })

    /**
     * Ask the agent whether it holds these rows (`verify-delivery`) and settle them.
     *
     * This is the real "check delivery": before it, the button re-read the same unresolved state it was asked about, so
     * pressing it could only repeat the sentence (`docs/DELIVERY_VERIFICATION_PLAN.md`). The settle itself sends
     * nothing; the sweep's bounded automatic re-send takes over from a proven `absent` (a stale `queued` row is forced
     * once, with backoff and never across a stop fence — `syncEngine.verifyDelivery`).
     */
    app.post('/sessions/:id/messages/verify-delivery', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) return engine

        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) return sessionResult

        const body = await c.req.json().catch(() => null)
        const parsed = DeliveryVerifyRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body', issues: parsed.error.flatten() }, 400)
        }
        const result = await engine.verifyDelivery(
            sessionResult.sessionId,
            c.get('namespace'),
            parsed.data.localIds
        )
        return c.json({ verdicts: result.verdicts, unsupported: result.unsupported })
    })

    app.post('/sessions/:id/messages', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine, { requireActive: true })
        if (sessionResult instanceof Response) {
            return sessionResult
        }
        const sessionId = sessionResult.sessionId

        const body = await c.req.json().catch(() => null)
        const parsed = SendMessageRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body', issues: parsed.error.flatten() }, 400)
        }

        const outcome = await sendSessionMessage(engine, sessionId, parsed.data)
        return c.json(outcome.body, outcome.status)
    })

    return app
}
