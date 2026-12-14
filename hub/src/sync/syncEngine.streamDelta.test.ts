import { describe, expect, it } from 'bun:test'
import type { SyncEvent } from '@berry/protocol/types'
import { Store } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import { SSEManager } from '../sse/sseManager'
import { VisibilityTracker } from '../visibility/visibilityTracker'
import { SyncEngine } from './syncEngine'

function createHarness() {
    const store = new Store(':memory:')
    const visibility = new VisibilityTracker()
    const sseManager = new SSEManager(0, visibility)
    const engine = new SyncEngine(store, {} as never, new RpcRegistry(), sseManager)
    engine.stop()
    // Re-attach baseline provider after stop() cleared it so subscribe() tests exercise it.
    sseManager.setActiveStreamBaselineProvider((ns, sid, all) => engine.getActiveStreamBaselines(ns, sid, all))
    const session = engine.getOrCreateSession(
        'stream-delta-tag',
        { path: '/tmp/project', host: 'localhost', flavor: 'claude' },
        { requests: {}, completedRequests: {} },
        'ns-1'
    )
    return { store, sseManager, engine, sessionId: session.id }
}

describe('SyncEngine true delta streaming (R3-08)', () => {
    it('buffers deltas in memory with zero SQLite writes, pushes deltas to streamDelta=1, throttles legacy snapshots, and serves baseline on subscribe', () => {
        const { store, sseManager, engine, sessionId } = createHarness()
        const deltaEvents: SyncEvent[] = []
        const legacyEvents: SyncEvent[] = []

        sseManager.subscribe({
            id: 'delta-client',
            namespace: 'ns-1',
            sessionId,
            streamDelta: true,
            visibility: 'visible',
            send: (e) => { deltaEvents.push(e) },
            sendHeartbeat: () => {}
        })
        sseManager.subscribe({
            id: 'legacy-client',
            namespace: 'ns-1',
            sessionId,
            streamDelta: false,
            visibility: 'visible',
            send: (e) => { legacyEvents.push(e) },
            sendHeartbeat: () => {}
        })

        engine.handleRealtimeEvent({
            type: 'stream-delta',
            sessionId,
            streamId: 'st-1',
            kind: 'text',
            seq: 1,
            offset: 0,
            delta: 'Hello'
        })
        engine.handleRealtimeEvent({
            type: 'stream-delta',
            sessionId,
            streamId: 'st-1',
            kind: 'text',
            seq: 2,
            offset: 5,
            delta: ' world'
        })

        // Zero SQLite writes!
        expect(store.messages.getMessages(sessionId, 50)).toHaveLength(0)

        // streamDelta=1 client gets both compact delta frames immediately.
        const receivedDeltas = deltaEvents.filter((e) => e.type === 'stream-delta')
        expect(receivedDeltas).toHaveLength(2)
        expect(receivedDeltas[0]).toMatchObject({ type: 'stream-delta', streamId: 'st-1', offset: 0, delta: 'Hello' })
        expect(receivedDeltas[1]).toMatchObject({ type: 'stream-delta', streamId: 'st-1', offset: 5, delta: ' world' })
        expect(deltaEvents.some((e) => e.type === 'message-received')).toBe(false)

        // Legacy client gets 1 compatible live snapshot (second throttled within 400ms window) and zero stream-delta frames.
        const receivedLegacyMsgs = legacyEvents.filter((e) => e.type === 'message-received')
        expect(receivedLegacyMsgs).toHaveLength(1)
        expect(receivedLegacyMsgs[0]).toMatchObject({ type: 'message-received', sessionId })
        expect(legacyEvents.some((e) => e.type === 'stream-delta')).toBe(false)

        // Newly subscribing streamDelta=1 client gets immediate baseline with full accumulated text.
        const lateJoin = sseManager.subscribe({
            id: 'late-delta-client',
            namespace: 'ns-1',
            sessionId,
            streamDelta: true,
            visibility: 'visible',
            send: () => {},
            sendHeartbeat: () => {}
        })
        expect(lateJoin.baselines).toHaveLength(1)
        expect(lateJoin.baselines[0]?.event).toMatchObject({
            type: 'stream-baseline',
            sessionId,
            streamId: 'st-1',
            kind: 'text',
            offset: 11,
            text: 'Hello world'
        })

        // Settled message clears active stream buffer and emits stream-end.
        engine.handleRealtimeEvent({
            type: 'message-received',
            sessionId,
            message: {
                id: 'msg-final',
                seq: 1,
                localId: null,
                createdAt: Date.now(),
                content: {
                    role: 'agent',
                    content: {
                        type: 'codex',
                        data: { type: 'message', id: 'st-1', message: 'Hello world!', streamSnapshot: true }
                    }
                }
            }
        })

        expect(engine.getActiveStreamBaselines('ns-1', sessionId, false)).toHaveLength(0)
        expect(deltaEvents.some((e) => e.type === 'stream-end' && e.streamId === 'st-1')).toBe(true)
    })

    it('clears active streams on session end and idle timeout sweep', () => {
        const { sseManager, engine, sessionId } = createHarness()
        const deltaEvents: SyncEvent[] = []
        sseManager.subscribe({
            id: 'delta-client',
            namespace: 'ns-1',
            sessionId,
            streamDelta: true,
            visibility: 'visible',
            send: (e) => { deltaEvents.push(e) },
            sendHeartbeat: () => {}
        })

        engine.handleRealtimeEvent({
            type: 'stream-delta',
            sessionId,
            streamId: 'st-idle',
            kind: 'reasoning',
            seq: 1,
            offset: 0,
            delta: 'thinking...'
        })
        expect(engine.getActiveStreamBaselines('ns-1', sessionId, false)).toHaveLength(1)

        // Idle sweep past 30s clears the stream and emits stream-end with idle-timeout.
        const evicted = engine.sweepIdleActiveStreams(Date.now() + 31_000)
        expect(evicted).toBe(1)
        expect(engine.getActiveStreamBaselines('ns-1', sessionId, false)).toHaveLength(0)
        expect(deltaEvents.some((e) => e.type === 'stream-end' && e.streamId === 'st-idle' && e.reason === 'idle-timeout')).toBe(true)

        // Session end clears any in-flight stream immediately.
        engine.handleRealtimeEvent({
            type: 'stream-delta',
            sessionId,
            streamId: 'st-end',
            kind: 'text',
            seq: 1,
            offset: 0,
            delta: 'partial'
        })
        engine.handleSessionEnd({ sid: sessionId, time: Date.now(), reason: 'completed' })
        expect(engine.getActiveStreamBaselines('ns-1', sessionId, false)).toHaveLength(0)
        expect(deltaEvents.some((e) => e.type === 'stream-end' && e.streamId === 'st-end' && e.reason === 'session-ended')).toBe(true)
    })
})
