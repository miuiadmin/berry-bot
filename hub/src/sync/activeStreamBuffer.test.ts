import { describe, expect, it } from 'bun:test'
import { getLiveReasoningStreamId, getTextLiveStreamId } from '@berry/protocol/messages'
import {
    ActiveStreamBuffer,
    buildLegacyLiveSnapshotMessage,
    toStreamBaselineEvent
} from './activeStreamBuffer'

describe('ActiveStreamBuffer', () => {
    it('appends contiguous deltas and validates offset === buf.text.length', () => {
        const buf = new ActiveStreamBuffer()
        const first = buf.appendDelta({
            sessionId: 's1',
            streamId: 'st-1',
            kind: 'text',
            seq: 1,
            offset: 0,
            delta: 'Hello',
            now: 1000
        })
        expect(first.status).toBe('appended')
        if (first.status !== 'appended') throw new Error('expected appended')
        expect(first.isNew).toBe(true)
        expect(first.entry.text).toBe('Hello')

        const second = buf.appendDelta({
            sessionId: 's1',
            streamId: 'st-1',
            kind: 'text',
            seq: 2,
            offset: 5,
            delta: ' world!',
            now: 1050
        })
        expect(second.status).toBe('appended')
        if (second.status !== 'appended') throw new Error('expected appended')
        expect(second.isNew).toBe(false)
        expect(second.entry.text).toBe('Hello world!')
        expect(second.entry.seq).toBe(2)

        const mismatch = buf.appendDelta({
            sessionId: 's1',
            streamId: 'st-1',
            kind: 'text',
            seq: 3,
            offset: 99,
            delta: 'bad',
            now: 1100
        })
        expect(mismatch.status).toBe('offset-mismatch')
        if (mismatch.status === 'offset-mismatch') {
            expect(mismatch.expectedOffset).toBe(12)
        }
        expect(buf.get('s1', 'st-1')?.text).toBe('Hello world!')
    })

    it('rejects non-zero initial offset and kind mismatch', () => {
        const buf = new ActiveStreamBuffer()
        const badStart = buf.appendDelta({
            sessionId: 's1',
            streamId: 'st-1',
            kind: 'text',
            seq: 1,
            offset: 4,
            delta: 'oops'
        })
        expect(badStart.status).toBe('offset-mismatch')
        expect(buf.size).toBe(0)

        buf.appendDelta({
            sessionId: 's1',
            streamId: 'st-1',
            kind: 'reasoning',
            seq: 1,
            offset: 0,
            delta: 'think'
        })
        const wrongKind = buf.appendDelta({
            sessionId: 's1',
            streamId: 'st-1',
            kind: 'text',
            seq: 2,
            offset: 5,
            delta: 'more'
        })
        expect(wrongKind.status).toBe('kind-mismatch')
    })

    it('enforces per-stream OOM byte cap and evicts overflowing stream', () => {
        const buf = new ActiveStreamBuffer({ maxStreamBytes: 10 })
        const ok = buf.appendDelta({
            sessionId: 's1',
            streamId: 'st-1',
            kind: 'text',
            seq: 1,
            offset: 0,
            delta: '123456'
        })
        expect(ok.status).toBe('appended')

        const overflow = buf.appendDelta({
            sessionId: 's1',
            streamId: 'st-1',
            kind: 'text',
            seq: 2,
            offset: 6,
            delta: '78901'
        })
        expect(overflow.status).toBe('overflow')
        expect(buf.get('s1', 'st-1')).toBeNull()
    })

    it('sweeps streams idle for >= 30s and clears streams on session end', () => {
        const buf = new ActiveStreamBuffer({ idleTimeoutMs: 30_000 })
        buf.appendDelta({ sessionId: 's1', streamId: 'old', kind: 'text', seq: 1, offset: 0, delta: 'a', now: 1_000 })
        buf.appendDelta({ sessionId: 's1', streamId: 'fresh', kind: 'text', seq: 1, offset: 0, delta: 'b', now: 25_000 })
        buf.appendDelta({ sessionId: 's2', streamId: 'other', kind: 'reasoning', seq: 1, offset: 0, delta: 'c', now: 25_000 })

        const swept = buf.sweepIdle(31_000)
        expect(swept.map((e) => e.streamId)).toEqual(['old'])
        expect(buf.get('s1', 'old')).toBeNull()
        expect(buf.get('s1', 'fresh')).not.toBeNull()

        const cleared = buf.clearSession('s1')
        expect(cleared.map((e) => e.streamId)).toEqual(['fresh'])
        expect(buf.getSessionStreams('s1')).toHaveLength(0)
        expect(buf.getSessionStreams('s2')).toHaveLength(1)
    })

    it('throttles legacy snapshots and produces compatible live snapshot and baseline shapes', () => {
        const buf = new ActiveStreamBuffer({ legacySnapshotThrottleMs: 400 })
        buf.appendDelta({ sessionId: 's1', streamId: 'st-text', kind: 'text', seq: 1, offset: 0, delta: 'Hi', now: 1000 })
        expect(buf.shouldEmitLegacySnapshot('s1', 'st-text', 1000)).toBe(true)
        buf.markLegacySnapshotEmitted('s1', 'st-text', 1000)

        buf.appendDelta({ sessionId: 's1', streamId: 'st-text', kind: 'text', seq: 2, offset: 2, delta: ' there', now: 1100 })
        expect(buf.shouldEmitLegacySnapshot('s1', 'st-text', 1100)).toBe(false)
        expect(buf.shouldEmitLegacySnapshot('s1', 'st-text', 1400)).toBe(true)

        const entry = buf.get('s1', 'st-text')!
        const legacyMsg = buildLegacyLiveSnapshotMessage(entry)
        expect(getTextLiveStreamId(legacyMsg.content)).toBe('st-text')
        expect(legacyMsg.seq).toBeNull()

        const baseline = toStreamBaselineEvent(entry, 'ns-1')
        expect(baseline).toEqual({
            type: 'stream-baseline',
            namespace: 'ns-1',
            sessionId: 's1',
            streamId: 'st-text',
            kind: 'text',
            seq: 2,
            offset: 8,
            text: 'Hi there',
            createdAt: 1000
        })

        buf.appendDelta({ sessionId: 's1', streamId: 'st-r', kind: 'reasoning', seq: 1, offset: 0, delta: 'hm', now: 1200 })
        const reasoningLegacy = buildLegacyLiveSnapshotMessage(buf.get('s1', 'st-r')!)
        expect(getLiveReasoningStreamId(reasoningLegacy.content)).toBe('st-r')
    })
})
