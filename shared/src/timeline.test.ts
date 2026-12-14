import { describe, expect, it } from 'bun:test'
import { SyncEventSchema } from './schemas'
import trace from './timeline.fixtures.json'
import ranges from './range.fixtures.json'
import {
    TimelineQuerySchema, TimelineQueryResponseSchema, validateTimelineRows,
    TimelineRangeQuerySchema, TimelineRangeResponseSchema, PreviewBatchQuerySchema,
    PreviewBatchResponseSchema, ChangeCheckQuerySchema, ChangeCheckResponseSchema
} from './timeline'

const request = { contract: 1, projection: 'messages.v1', intent: { kind: 'tail', limit: 200 } }
const row = { id: 'b', seq: 2, localId: null, createdAt: 1, rowHash: 'v2', content: { role: 'user' } }
const delta = TimelineQueryResponseSchema.parse({
    contract: 1, projection: 'messages.v1', sessionId: 's', result: 'patch', base: 'old', next: 'new',
    messages: [row], page: {
        limit: 200, direction: 'latest', hasMore: false, epoch: 0, reset: false,
        nextBeforeSeq: 1, nextBeforeAt: 1, nextAfterSeq: null, nextAfterAt: null,
        snapshotHeadSeq: 2, snapshotHeadAt: 1, readThroughRevision: 2,
        rowHashes: [{ id: 'a', hash: 'v1' }, { id: 'b', hash: 'v2' }]
    }
})
const known = new Map([['a', 'v1'], ['b', 'stale']])

describe('timeline v1', () => {
    it('retains a valid timeline heartbeat and ignores malformed hints without losing liveness', () => {
        const stamp = 'ad'.repeat(16)
        const envelope = { type: 'heartbeat', namespace: 'n', data: { timestamp: 9 } }
        const parse = (timeline: unknown) => SyncEventSchema.parse({ ...envelope, data: { timestamp: 9, timeline } })
        const hint = { contract: 1, sessionId: 's', stamp }
        expect(parse(hint)).toEqual({ ...envelope, data: { timestamp: 9, timeline: hint } })
        for (const invalid of [null, {}, { ...hint, contract: 2 }, { ...hint, stamp: 'AA' }, { ...hint, sessionId: '' }]) {
            expect(parse(invalid)).toEqual(envelope)
        }
    })
    it('replays the same Hub-generated wire sequence as Android', () => {
        let rows = new Map<string, string>()
        let base: string | undefined
        for (const step of trace) {
            const parsed = TimelineQueryResponseSchema.parse(step.response)
            expect(TimelineQuerySchema.parse(step.request).base).toBe(base)
            expect(parsed.base).toBe(base)
            expect(validateTimelineRows(parsed, rows)).toBe(true)
            expect(parsed.page.rowHashes.map(r => r.id)).toEqual(step.expectedIds)
            rows = new Map(parsed.page.rowHashes.map(r => [r.id, r.hash]))
            base = parsed.next
        }
    })
    it('bounds tail queries, rejects unknown intents, projections and caller-supplied scope', () => {
        expect(TimelineQuerySchema.safeParse(request).success).toBe(true)
        for (const extra of [
            { contract: 2 }, { namespace: 'other' }, { projection: 'unsupported' }, { base: '' },
            { base: 'x'.repeat(129) }, { intent: { kind: 'before', limit: 10 } },
            ...[0, -1, 1.5, 201, '20'].map(limit => ({ intent: { kind: 'tail', limit } }))
        ]) expect(TimelineQuerySchema.safeParse({ ...request, ...extra }).success).toBe(false)
    })
    it('requires exact order, unique members, hashes and an intact baseline', () => {
        expect(validateTimelineRows(delta, known)).toBe(true)
        expect(validateTimelineRows(delta, new Map())).toBe(false)
        expect(validateTimelineRows({ ...delta, messages: [] }, known)).toBe(false)
        expect(validateTimelineRows({ ...delta, messages: [row, row] }, known)).toBe(false)
        expect(validateTimelineRows({ ...delta, messages: [{ ...row, rowHash: 'wrong' }] }, known)).toBe(false)
        expect(validateTimelineRows({ ...delta, messages: [{ ...row, id: 'other' }] }, known)).toBe(false)
        expect(validateTimelineRows({ ...delta, result: 'replace' }, known)).toBe(false)
        const repeated = { ...delta.page, rowHashes: [...delta.page.rowHashes, ...delta.page.rowHashes] }
        expect(validateTimelineRows({ ...delta, page: repeated }, known)).toBe(false)
    })
    it('rejects contradictory envelopes and read proofs on previews', () => {
        for (const extra of [
            { projection: 'messages.preview.v1' }, { result: 'new-kind' }, { base: undefined },
            { result: 'reset' }, { result: 'unchanged' }, { page: { ...delta.page, snapshotHeadSeq: null } }
        ]) expect(TimelineQueryResponseSchema.safeParse({ ...delta, ...extra }).success).toBe(false)
    })
})

describe('timeline ranges and batch contracts', () => {
    const sessionId = 's'
    const cursor = { at: 0, seq: 1 }
    const range = { contract: 1, projection: 'messages.v1', intent: { kind: 'after', cursor, limit: 20, epoch: 0 } }
    const { rowHashes: _, ...page } = delta.page
    const data = { page: { ...page, direction: 'after', nextBeforeAt: null, nextBeforeSeq: null,
        nextAfterAt: 1, nextAfterSeq: 2 }, messages: [row] }
    const response = { sessionId, contract: 1, projection: 'messages.v1', kind: 'after', data }
    it('consumes the authenticated Hub trace shared with Kotlin', () => {
        expect(ranges).toHaveLength(10)
        for (const step of ranges) {
            const pair = step.kind === 'range' ? [TimelineRangeQuerySchema, TimelineRangeResponseSchema]
                : step.kind === 'preview' ? [PreviewBatchQuerySchema, PreviewBatchResponseSchema]
                : [ChangeCheckQuerySchema, ChangeCheckResponseSchema]
            expect(pair[0]!.safeParse(step.request).success).toBe(true)
            expect(pair[1]!.safeParse(step.response).success).toBe(true)
        }
    })
    it('accepts a complete cursor and rejects partial, fractional, ambiguous and unsupported requests', () => {
        expect(TimelineRangeQuerySchema.safeParse(range).success).toBe(true)
        for (const c of [{ at: 1 }, { seq: 1 }, { at: -1, seq: 1 }, { at: 0, seq: 0 }, { at: 0, seq: 1.1 }]) {
            expect(TimelineRangeQuerySchema.safeParse({ ...range, intent: { ...range.intent, cursor: c } }).success).toBe(false)
        }
        expect(TimelineRangeQuerySchema.safeParse({ ...range, base: 'tail' }).success).toBe(false)
        expect(TimelineRangeQuerySchema.safeParse({ ...range, intent: { kind: 'around', messageId: 'm' }, projection: 'messages.preview.v1' }).success).toBe(false)
    })
    it('rejects mismatched page direction, incomplete head, duplicate rows and premature read proof', () => {
        expect(TimelineRangeResponseSchema.safeParse(response).success).toBe(true)
        for (const invalid of [{ kind: 'before' }, { projection: 'messages.preview.v1' },
            { data: { ...data, messages: [row, row] } },
            ...[{ hasMore: true }, { snapshotHeadAt: null }, { nextAfterSeq: null }, { reset: true }].map(change =>
                ({ data: { ...data, page: { ...data.page, ...change } } }))
        ]) expect(TimelineRangeResponseSchema.safeParse({ ...response, ...invalid }).success).toBe(false)
        expect(TimelineRangeResponseSchema.safeParse({ ...response, kind: 'around', data: null }).success).toBe(true)
    })
    it('enforces batch scope, cardinality, byte limits, and distinguishes preview from verified content', () => {
        const one = { contract: 1, items: [{ sessionId }] }
        expect(PreviewBatchQuerySchema.safeParse(one).success).toBe(true)
        expect(ChangeCheckQuerySchema.safeParse(one).success).toBe(false)
        for (const items of [[], [{ sessionId }, { sessionId }], [{ sessionId: '/' }], [{ sessionId, namespace: 'other' }]]) {
            expect(PreviewBatchQuerySchema.safeParse({ ...one, items }).success).toBe(false)
        }
        const changed = { sessionId, status: 'changed', next: 'token', data: { messages: [row], page: { ...page, limit: 20 } } }
        expect(PreviewBatchResponseSchema.safeParse({ contract: 1, items: [changed] }).success).toBe(false)
        expect(ChangeCheckResponseSchema.safeParse({ contract: 1, items: [{ sessionId, status: 'unknown' }] }).success).toBe(false)
    })
})
