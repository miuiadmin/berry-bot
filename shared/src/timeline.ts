import { z } from 'zod'
import { MESSAGES_PAGE_MAX } from './apiTypes'
import { DecryptedMessageSchema, TimelineStampSchema } from './schemas'
export { TimelineHeartbeatSchema, TimelineStampSchema } from './schemas'

/** The feature version is independent of both API_VERSION and the app release. */
export const TIMELINE_READ_VERSION = 1
const projection = z.enum(['messages.v1', 'messages.preview.v1'])
const token = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/)
const limit = z.number().int().min(1).max(MESSAGES_PAGE_MAX)
const revision = z.number().int().nonnegative().safe()
const hash = z.string().min(1).max(128)
const id = z.string().min(1)

// Do not silently turn a future range, cursor or unsupported option into a tail read.
export const TimelineQuerySchema = z.strictObject({
    contract: z.literal(TIMELINE_READ_VERSION),
    intent: z.strictObject({ kind: z.literal('tail'), limit }),
    projection,
    base: token.optional()
})
export type TimelineQuery = z.infer<typeof TimelineQuerySchema>

export const TimelineQueryResponseSchema = z.looseObject({
    contract: z.literal(TIMELINE_READ_VERSION),
    sessionId: id,
    projection,
    result: z.enum(['replace', 'patch', 'unchanged', 'reset']),
    base: token.optional(),
    next: token,
    stamp: TimelineStampSchema.optional(),
    messages: z.array(DecryptedMessageSchema.extend({ id, rowHash: hash }).passthrough()),
    page: z.looseObject({
        direction: z.literal('latest'), limit, epoch: revision, reset: z.boolean(), hasMore: z.boolean(),
        nextBeforeSeq: revision.nullable(), nextBeforeAt: revision.nullable(),
        nextAfterSeq: z.null(), nextAfterAt: z.null(),
        snapshotHeadSeq: revision.nullable(), snapshotHeadAt: revision.nullable(),
        readThroughRevision: revision.optional(),
        // Includes pinned, uninvoked rows even when they are outside the position window.
        rowHashes: z.array(z.object({ id, hash }))
    })
}).refine(({ page, projection, result, base, messages }) =>
    page.reset === (result === 'reset') &&
    (result === 'replace' || base !== undefined) &&
    (result !== 'unchanged' || messages.length === 0) &&
    (projection !== 'messages.preview.v1' || page.readThroughRevision === undefined) &&
    (page.nextBeforeSeq === null) === (page.nextBeforeAt === null) &&
    (!page.hasMore || page.nextBeforeSeq !== null) &&
    (page.snapshotHeadSeq === null) === (page.snapshotHeadAt === null),
    { message: 'Inconsistent timeline envelope' }
)
export type TimelineQueryResponse = z.infer<typeof TimelineQueryResponseSchema>

/** Validate exact membership against the request-time baseline, never newer local state.
 * Scope, request generation and base-token equality are checked by the transport adapter.
 * A full response cannot borrow rows from a local cache. */
export function validateTimelineRows(
    response: TimelineQueryResponse,
    known: ReadonlyMap<string, string | undefined>
): boolean {
    const { result, messages, page } = response
    const full = result === 'replace' || result === 'reset'
    if (full && messages.length !== page.rowHashes.length) return false
    if (result === 'unchanged' && messages.length !== 0) return false
    const seen = new Set<string>()
    let index = 0
    for (const entry of page.rowHashes) {
        if (seen.has(entry.id)) return false
        seen.add(entry.id)
        const row = messages[index]
        if (row?.id === entry.id) {
            if (row.rowHash !== entry.hash || row.content === undefined) return false
            index++
        } else if (full || known.get(entry.id) !== entry.hash) {
            return false
        }
    }
    // Upserts must be an ordered subsequence: reject extras, duplicates and reordering.
    return index === messages.length
}

/** History and search use self-contained pages. A tail handle must never narrow them. */
const contract = z.literal(TIMELINE_READ_VERSION)
const cursor = z.strictObject({ at: revision, seq: revision.positive() })
export const TimelineRangeQuerySchema = z.union([
    z.strictObject({ contract, projection, intent: z.strictObject({ kind: z.literal('before'), cursor, limit }) }),
    z.strictObject({ contract, projection, intent: z.strictObject({
        kind: z.literal('after'), cursor, limit, until: cursor.optional(), epoch: revision.optional()
    }) }),
    z.strictObject({ contract, projection: z.literal('messages.v1'), intent: z.strictObject({
        kind: z.literal('around'), messageId: id.max(1024)
    }) })
])
export type TimelineRangeQuery = z.infer<typeof TimelineRangeQuerySchema>
export const TimelineReadQuerySchema = z.union([TimelineQuerySchema, TimelineRangeQuerySchema])

const boundaries = {
    epoch: revision, hasMore: z.boolean(), nextBeforeSeq: revision.nullable(), nextBeforeAt: revision.nullable(),
    snapshotHeadSeq: revision.nullable(), snapshotHeadAt: revision.nullable()
}
const paired = (page: { nextBeforeSeq: number | null; nextBeforeAt: number | null;
    snapshotHeadSeq: number | null; snapshotHeadAt: number | null }) =>
    (page.nextBeforeSeq === null) === (page.nextBeforeAt === null) &&
    (page.snapshotHeadSeq === null) === (page.snapshotHeadAt === null)
const wireRow = DecryptedMessageSchema.extend({ id }).passthrough()
const rowsValid = (rows: Array<{id: string; content: unknown}>) =>
    rows.every(row => row.content !== undefined) && new Set(rows.map(row => row.id)).size === rows.length
const pageData = z.object({
    messages: z.array(wireRow.extend({ rowHash: hash })).refine(rowsValid),
    page: z.object({ ...boundaries, direction: z.enum(['latest', 'before', 'after']), limit,
        nextAfterSeq: revision.nullable(), nextAfterAt: revision.nullable(), reset: z.boolean(),
        readThroughRevision: revision.optional(), rowHashes: z.never().optional()
    })
}).refine(({ page: p }) => paired(p) && (p.nextAfterSeq === null) === (p.nextAfterAt === null) &&
    (p.direction === 'after'
        ? p.nextBeforeSeq === null && p.nextAfterSeq !== null && (!p.hasMore || p.readThroughRevision === undefined)
        : p.nextAfterSeq === null && (!p.hasMore || p.nextBeforeSeq !== null)))
const contextData = z.object({
    targetMessageId: id, messages: z.array(wireRow).refine(rowsValid),
    page: z.object(boundaries).refine(p => paired(p) && (!p.hasMore || p.nextBeforeSeq !== null))
})
export const TimelineRangeResponseSchema = z.discriminatedUnion('kind', [
    z.object({ contract, sessionId: id, projection, kind: z.literal('before'), data: pageData }),
    z.object({ contract, sessionId: id, projection, kind: z.literal('after'), data: pageData }),
    z.object({ contract, sessionId: id, projection: z.literal('messages.v1'), kind: z.literal('around'), data: contextData.nullable() })
]).refine(r => {
    if (r.kind === 'around') return true
    const p = r.data.page
    if ((r.projection === 'messages.preview.v1' || r.kind === 'before') && p.readThroughRevision !== undefined) return false
    return p.reset ? r.kind === 'after' && p.direction === 'latest' : p.direction === r.kind
})
export type TimelineRangeResponse = z.infer<typeof TimelineRangeResponseSchema>

export const TIMELINE_BATCH_MAX = 8
export const PREVIEW_PAGE_SIZE = 20
export const PREVIEW_ITEM_BYTES = 32 * 1024
export const PREVIEW_BATCH_BYTES = TIMELINE_BATCH_MAX * PREVIEW_ITEM_BYTES
const sessionKey = id.max(128).regex(/^[^\s/\x00-\x1f]+$/)
function batch<T extends z.ZodType<{sessionId: string}>>(item: T) {
    return z.array(item).min(1).max(TIMELINE_BATCH_MAX).refine(
        list => new Set(list.map(v => v.sessionId)).size === list.length, 'Duplicate session in batch'
    )
}
export const ChangeCheckQuerySchema = z.strictObject({
    contract, items: batch(z.strictObject({ sessionId: sessionKey, base: token }))
})
export const ChangeCheckResponseSchema = z.object({
    contract, items: batch(z.object({ sessionId: sessionKey, status: z.enum(['unchanged', 'changed', 'reset', 'unavailable', 'deferred']) }))
})
export const PreviewBatchQuerySchema = z.strictObject({
    contract, items: batch(z.strictObject({ sessionId: sessionKey, base: token.optional() })),
    maxBytes: z.number().int().min(4096).max(PREVIEW_BATCH_BYTES).optional()
})
export const PreviewBatchResponseSchema = z.object({
    contract, items: batch(z.discriminatedUnion('status', [
        z.object({ sessionId: sessionKey, status: z.literal('changed'), next: token,
            data: pageData.refine(({ page }) => page.limit === PREVIEW_PAGE_SIZE && page.direction === 'latest' &&
                !page.reset && page.readThroughRevision === undefined) }),
        z.object({ sessionId: sessionKey, status: z.literal('hit'), next: token }),
        z.object({ sessionId: sessionKey, status: z.enum(['unavailable', 'deferred']) })
    ]))
})
export type ChangeCheckQuery = z.infer<typeof ChangeCheckQuerySchema>
export type ChangeCheckResponse = z.infer<typeof ChangeCheckResponseSchema>
export type PreviewBatchQuery = z.infer<typeof PreviewBatchQuerySchema>
export type PreviewBatchResponse = z.infer<typeof PreviewBatchResponseSchema>
