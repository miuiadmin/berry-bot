import { describe, expect, it } from 'bun:test'
import type { SyncEvent } from '@berry/protocol/types'
import { SSEManager } from './sseManager'
import { VisibilityTracker } from '../visibility/visibilityTracker'

describe('SSEManager streamDelta=1 protocol', () => {
    it('routes stream-delta and stream-end exclusively to streamDelta=1 subscribers and legacyOnly snapshots exclusively to legacy subscribers', () => {
        const tracker = new VisibilityTracker()
        const manager = new SSEManager(0, tracker)
        const deltaReceived: SyncEvent[] = []
        const legacyReceived: SyncEvent[] = []

        manager.subscribe({
            id: 'sub-delta',
            namespace: 'ns-1',
            sessionId: 's1',
            streamDelta: true,
            visibility: 'visible',
            send: (event) => { deltaReceived.push(event) },
            sendHeartbeat: () => {}
        })

        manager.subscribe({
            id: 'sub-legacy',
            namespace: 'ns-1',
            sessionId: 's1',
            streamDelta: false,
            visibility: 'visible',
            send: (event) => { legacyReceived.push(event) },
            sendHeartbeat: () => {}
        })

        manager.broadcast({
            type: 'stream-delta',
            namespace: 'ns-1',
            sessionId: 's1',
            streamId: 'st-1',
            kind: 'text',
            seq: 1,
            offset: 0,
            delta: 'Hello'
        })

        manager.broadcast({
            type: 'message-received',
            namespace: 'ns-1',
            sessionId: 's1',
            message: {
                id: 'live-stream:st-1',
                seq: null,
                localId: null,
                createdAt: 1000,
                content: {
                    role: 'agent',
                    content: {
                        type: 'codex',
                        data: { type: 'message', id: 'st-1', message: 'Hello', streamSnapshot: true, live: true }
                    }
                }
            }
        }, { legacyOnly: true })

        manager.broadcast({
            type: 'stream-end',
            namespace: 'ns-1',
            sessionId: 's1',
            streamId: 'st-1',
            kind: 'text',
            reason: 'completed'
        })

        expect(deltaReceived.map((e) => e.type)).toEqual(['stream-delta', 'stream-end'])
        expect(legacyReceived.map((e) => e.type)).toEqual(['message-received'])
    })

    it('provides active stream baselines on subscribe for streamDelta=1 clients and holds live deltas until drainPending', async () => {
        const tracker = new VisibilityTracker()
        const manager = new SSEManager(0, tracker)
        manager.setActiveStreamBaselineProvider((ns, sid) => {
            if (ns !== 'ns-1' || sid !== 's1') return []
            return [{
                type: 'stream-baseline',
                namespace: 'ns-1',
                sessionId: 's1',
                streamId: 'st-1',
                kind: 'text',
                seq: 3,
                offset: 5,
                text: 'Hello'
            }]
        })

        const received: SyncEvent[] = []
        const sub = manager.subscribe({
            id: 'sub-new',
            namespace: 'ns-1',
            sessionId: 's1',
            streamDelta: true,
            visibility: 'visible',
            send: (event) => { received.push(event) },
            sendHeartbeat: () => {}
        })

        expect(sub.baselines).toHaveLength(1)
        expect(sub.baselines[0]?.event).toMatchObject({
            type: 'stream-baseline',
            streamId: 'st-1',
            offset: 5,
            text: 'Hello'
        })

        // Live delta arriving before drainPending must be queued, not overtake baseline.
        manager.broadcast({
            type: 'stream-delta',
            namespace: 'ns-1',
            sessionId: 's1',
            streamId: 'st-1',
            kind: 'text',
            seq: 4,
            offset: 5,
            delta: ' world'
        })
        expect(received).toHaveLength(0)

        await manager.drainPending('sub-new')
        expect(received).toHaveLength(1)
        expect(received[0]).toMatchObject({
            type: 'stream-delta',
            offset: 5,
            delta: ' world'
        })

        // Legacy subscriber does NOT receive baselines.
        const legacySub = manager.subscribe({
            id: 'sub-old',
            namespace: 'ns-1',
            sessionId: 's1',
            streamDelta: false,
            visibility: 'visible',
            send: () => {},
            sendHeartbeat: () => {}
        })
        expect(legacySub.baselines).toHaveLength(0)
    })

    it('omits eventId on ephemeral stream-delta frames so Last-Event-ID reconnect replay stays intact', () => {
        const tracker = new VisibilityTracker()
        const manager = new SSEManager(0, tracker)
        const ids: Array<string | undefined> = []

        manager.subscribe({
            id: 'sub-delta',
            namespace: 'ns-1',
            sessionId: 's1',
            streamDelta: true,
            visibility: 'visible',
            send: (_event, eventId) => { ids.push(eventId) },
            sendHeartbeat: () => {}
        })

        manager.broadcast({ type: 'session-updated', namespace: 'ns-1', sessionId: 's1' })
        for (let i = 0; i < 600; i++) {
            manager.broadcast({
                type: 'stream-delta',
                namespace: 'ns-1',
                sessionId: 's1',
                streamId: 'st-burst',
                kind: 'text',
                seq: i + 1,
                offset: i,
                delta: 'x'
            })
        }
        manager.broadcast({ type: 'session-updated', namespace: 'ns-1', sessionId: 's1' })

        const firstCursor = ids[0]
        expect(firstCursor).toBeTruthy()
        expect(ids[1]).toBeUndefined()

        // Even after 600 stream-delta frames, the replay ring still has seq 1..2 intact!
        const resumed = manager.subscribe({
            id: 'sub-reconnected',
            namespace: 'ns-1',
            sessionId: 's1',
            streamDelta: true,
            visibility: 'visible',
            resumeFrom: firstCursor!,
            send: () => {},
            sendHeartbeat: () => {}
        })
        expect(resumed.resume).toBe('ok')
        expect(resumed.replay).toHaveLength(1)
        expect(resumed.replay[0]?.event.type).toBe('session-updated')
    })
})
