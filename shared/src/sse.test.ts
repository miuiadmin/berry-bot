import { describe, expect, it } from 'bun:test'
import {
    MessageStreamDeltaPayloadSchema,
    MessageStreamEndPayloadSchema
} from './socket'
import {
    SSEStreamEventSchema,
    StreamBaselineEventSchema,
    StreamDeltaEventSchema,
    StreamEndEventSchema
} from './sse'
import { DecryptedMessageSchema, SyncEventSchema } from './schemas'

describe('stream delta protocol schemas', () => {
    it('validates CLI message-stream-delta and message-stream-end payloads', () => {
        const delta = MessageStreamDeltaPayloadSchema.parse({
            sid: 'sess-1',
            streamId: 'stream-1',
            kind: 'text',
            seq: 1,
            offset: 0,
            delta: 'Hello',
            createdAt: 1700000000000
        })
        expect(delta.kind).toBe('text')
        expect(delta.delta).toBe('Hello')

        const end = MessageStreamEndPayloadSchema.parse({
            sid: 'sess-1',
            streamId: 'stream-1',
            kind: 'reasoning',
            finalText: 'Thinking done',
            localId: 'local-1'
        })
        expect(end.kind).toBe('reasoning')
        expect(end.finalText).toBe('Thinking done')

        expect(MessageStreamDeltaPayloadSchema.safeParse({
            sid: '',
            streamId: 's1',
            kind: 'text',
            seq: 0,
            offset: 0,
            delta: 'a'
        }).success).toBe(false)

        expect(MessageStreamDeltaPayloadSchema.safeParse({
            sid: 'sess-1',
            streamId: 's1',
            kind: 'invalid',
            seq: 0,
            offset: -1,
            delta: 'a'
        }).success).toBe(false)
    })

    it('validates SSE stream-delta, stream-baseline, and stream-end events in both SSEStreamEventSchema and SyncEventSchema', () => {
        const deltaEvent = {
            type: 'stream-delta' as const,
            sessionId: 'sess-1',
            streamId: 'stream-1',
            kind: 'text' as const,
            seq: 2,
            offset: 5,
            delta: ' world'
        }
        expect(StreamDeltaEventSchema.parse(deltaEvent)).toEqual(deltaEvent)
        expect(SSEStreamEventSchema.parse(deltaEvent)).toEqual(deltaEvent)
        expect(SyncEventSchema.parse(deltaEvent)).toEqual(deltaEvent)

        const baselineEvent = {
            type: 'stream-baseline' as const,
            sessionId: 'sess-1',
            streamId: 'stream-1',
            kind: 'reasoning' as const,
            seq: 3,
            offset: 11,
            text: 'Hello world'
        }
        expect(StreamBaselineEventSchema.parse(baselineEvent)).toEqual(baselineEvent)
        expect(SyncEventSchema.parse(baselineEvent)).toEqual(baselineEvent)

        const endEvent = {
            type: 'stream-end' as const,
            sessionId: 'sess-1',
            streamId: 'stream-1',
            kind: 'text' as const,
            reason: 'completed' as const
        }
        expect(StreamEndEventSchema.parse(endEvent)).toEqual(endEvent)
        expect(SyncEventSchema.parse(endEvent)).toEqual(endEvent)
    })

    it('accepts optional truncatedContent metadata on DecryptedMessageSchema', () => {
        const parsed = DecryptedMessageSchema.parse({
            id: 'msg-1',
            seq: 1,
            localId: null,
            content: { role: 'agent', content: 'hi' },
            createdAt: 1700000000000,
            truncatedContent: {
                originalBytes: 12345,
                fields: ['tool_result', 'thinking']
            }
        })
        expect(parsed.truncatedContent).toEqual({
            originalBytes: 12345,
            fields: ['tool_result', 'thinking']
        })
    })
})
