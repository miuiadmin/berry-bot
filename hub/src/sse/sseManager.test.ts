import { describe, expect, it } from 'bun:test'
import { SSEManager } from './sseManager'
import type { SyncEvent } from '../sync/syncEngine'

it('closes a stalled subscriber once pending writes reach the bound', () => {
    const manager = new SSEManager(0, new VisibilityTracker())
    let closed = 0
    manager.subscribe({ id: 'slow', namespace: 'default', all: true,
        send: () => new Promise<void>(() => {}), sendHeartbeat: () => {}, close: () => { closed++ } })
    for (let i = 0; i < 4200; i++) manager.broadcast({ type: 'session-updated', sessionId: 's', namespace: 'default' })
    expect(closed).toBe(1)
    expect(manager.hasSubscription('slow')).toBe(false)
})

it('also bounds stalled subscriber writes by bytes', () => {
    const manager = new SSEManager(0, new VisibilityTracker())
    let closed = 0
    manager.subscribe({ id: 'slow-bytes', namespace: 'default', all: true,
        send: () => new Promise<void>(() => {}), sendHeartbeat: () => {}, close: () => { closed++ } })
    for (let i = 0; i < 10; i++) manager.broadcast({ type: 'session-updated', sessionId: 'x'.repeat(512 * 1024), namespace: 'default' })
    expect(closed).toBe(1)
    expect(manager.hasSubscription('slow-bytes')).toBe(false)
})
import { VisibilityTracker } from '../visibility/visibilityTracker'

describe('SSEManager namespace filtering', () => {
    it('routes events to matching namespace', () => {
        const manager = new SSEManager(0, new VisibilityTracker())
        const receivedAlpha: SyncEvent[] = []
        const receivedBeta: SyncEvent[] = []

        manager.subscribe({
            id: 'alpha',
            namespace: 'alpha',
            all: true,
            send: (event) => {
                receivedAlpha.push(event)
            },
            sendHeartbeat: () => {}
        })

        manager.subscribe({
            id: 'beta',
            namespace: 'beta',
            all: true,
            send: (event) => {
                receivedBeta.push(event)
            },
            sendHeartbeat: () => {}
        })

        manager.broadcast({ type: 'session-updated', sessionId: 's1', namespace: 'alpha' })

        expect(receivedAlpha).toHaveLength(1)
        expect(receivedBeta).toHaveLength(0)
    })

    it('broadcasts connection-changed to all namespaces', () => {
        const manager = new SSEManager(0, new VisibilityTracker())
        const received: Array<{ id: string; event: SyncEvent }> = []

        manager.subscribe({
            id: 'alpha',
            namespace: 'alpha',
            all: true,
            send: (event) => {
                received.push({ id: 'alpha', event })
            },
            sendHeartbeat: () => {}
        })

        manager.subscribe({
            id: 'beta',
            namespace: 'beta',
            all: true,
            send: (event) => {
                received.push({ id: 'beta', event })
            },
            sendHeartbeat: () => {}
        })

        manager.broadcast({ type: 'connection-changed', data: { status: 'connected' } })

        expect(received).toHaveLength(2)
        expect(received.map((entry) => entry.id).sort()).toEqual(['alpha', 'beta'])
    })

    it('sends toast only to visible connections in a namespace', async () => {
        const manager = new SSEManager(0, new VisibilityTracker())
        const received: Array<{ id: string; event: SyncEvent }> = []

        manager.subscribe({
            id: 'visible',
            namespace: 'alpha',
            all: true,
            visibility: 'visible',
            send: (event) => {
                received.push({ id: 'visible', event })
            },
            sendHeartbeat: () => {}
        })

        manager.subscribe({
            id: 'hidden',
            namespace: 'alpha',
            all: true,
            visibility: 'hidden',
            send: (event) => {
                received.push({ id: 'hidden', event })
            },
            sendHeartbeat: () => {}
        })

        manager.subscribe({
            id: 'other',
            namespace: 'beta',
            all: true,
            visibility: 'visible',
            send: (event) => {
                received.push({ id: 'other', event })
            },
            sendHeartbeat: () => {}
        })

        const toastEvent: Extract<SyncEvent, { type: 'toast' }> = {
            type: 'toast',
            data: {
                title: 'Test',
                body: 'Toast body',
                sessionId: 'session-1',
                url: '/sessions/session-1'
            }
        }

        const delivered = await manager.sendToast('alpha', toastEvent)

        expect(delivered).toBe(1)
        expect(received).toHaveLength(1)
        expect(received[0]?.id).toBe('visible')
    })
})

describe('SSEManager reconnect replay', () => {
    type Sent = { event: SyncEvent; eventId: string | undefined }

    function subscribeCollecting(
        manager: SSEManager,
        id: string,
        options: { namespace?: string; sessionId?: string | null; all?: boolean; resumeFrom?: string | null } = {}
    ): { sent: Sent[]; resume: 'ok' | 'gap'; replay: Array<{ event: SyncEvent; eventId: string }> } {
        const sent: Sent[] = []
        const result = manager.subscribe({
            id,
            namespace: options.namespace ?? 'alpha',
            all: options.all ?? !options.sessionId,
            sessionId: options.sessionId ?? null,
            resumeFrom: options.resumeFrom ?? null,
            send: (event, eventId) => {
                sent.push({ event, eventId })
            },
            sendHeartbeat: () => {}
        })
        return { sent, resume: result.resume, replay: result.replay }
    }

    it('assigns monotonic ids to broadcast events', () => {
        const manager = new SSEManager(0, new VisibilityTracker())
        const { sent } = subscribeCollecting(manager, 'a')

        manager.broadcast({ type: 'session-updated', sessionId: 's1', namespace: 'alpha' })
        manager.broadcast({ type: 'session-updated', sessionId: 's1', namespace: 'alpha' })

        expect(sent).toHaveLength(2)
        const [first, second] = sent
        expect(first?.eventId).toMatch(/^[0-9a-f-]{8}:1:[0-9a-f]{8}$/)
        expect(second?.eventId).toMatch(/^[0-9a-f-]{8}:2:[0-9a-f]{8}$/)
        expect(first?.eventId?.split(':')[0]).toBe(second?.eventId?.split(':')[0])
        expect(first?.eventId?.split(':')[2]).toBe(second?.eventId?.split(':')[2])
    })

    it('resumes with a filtered replay of missed events', () => {
        const manager = new SSEManager(0, new VisibilityTracker())
        const { sent } = subscribeCollecting(manager, 'a')

        manager.broadcast({ type: 'session-updated', sessionId: 's1', namespace: 'alpha' })
        manager.broadcast({ type: 'session-updated', sessionId: 's2', namespace: 'alpha' })
        manager.broadcast({ type: 'session-updated', sessionId: 's1', namespace: 'beta' })
        manager.broadcast({ type: 'session-updated', sessionId: 's1', namespace: 'alpha' })
        const cursor = sent[0]?.eventId
        manager.unsubscribe('a')

        const reconnect = subscribeCollecting(manager, 'b', { sessionId: 's1', resumeFrom: cursor })

        expect(reconnect.resume).toBe('ok')
        // s2 filtered out (session mismatch), beta filtered out (namespace)
        expect(reconnect.replay).toHaveLength(1)
        expect(reconnect.replay[0]?.event).toMatchObject({ sessionId: 's1', namespace: 'alpha' })
        expect(reconnect.replay[0]?.eventId?.split(':')[1]).toBe('4')
    })

    it('resumes ok with empty replay when nothing was missed', () => {
        const manager = new SSEManager(0, new VisibilityTracker())
        const { sent } = subscribeCollecting(manager, 'a')
        manager.broadcast({ type: 'session-updated', sessionId: 's1', namespace: 'alpha' })
        manager.unsubscribe('a')

        const reconnect = subscribeCollecting(manager, 'b', { resumeFrom: sent[0]?.eventId })

        expect(reconnect.resume).toBe('ok')
        expect(reconnect.replay).toHaveLength(0)

        // no pending queue: live events flow immediately
        manager.broadcast({ type: 'session-updated', sessionId: 's1', namespace: 'alpha' })
        expect(reconnect.sent).toHaveLength(1)
    })

    it('reports a gap for foreign or malformed cursors', () => {
        const manager = new SSEManager(0, new VisibilityTracker())
        manager.broadcast({ type: 'session-updated', sessionId: 's1', namespace: 'alpha' })

        for (const cursor of ['deadbeef:1', 'not-a-cursor', ':', 'deadbeef:', '']) {
            const { resume, replay } = subscribeCollecting(manager, `c-${cursor}`, { resumeFrom: cursor || null })
            expect(resume).toBe('gap')
            expect(replay).toHaveLength(0)
        }
    })

    it('reports a gap for cursors from the future', () => {
        const manager = new SSEManager(0, new VisibilityTracker())
        const { sent } = subscribeCollecting(manager, 'a')
        manager.broadcast({ type: 'session-updated', sessionId: 's1', namespace: 'alpha' })
        const [epoch, , tag] = sent[0]?.eventId?.split(':') ?? []
        manager.unsubscribe('a')

        const reconnect = subscribeCollecting(manager, 'b', { resumeFrom: `${epoch}:999:${tag}` })
        expect(reconnect.resume).toBe('gap')
    })

    it('rejects a cursor issued under a different namespace', () => {
        const manager = new SSEManager(0, new VisibilityTracker())
        const { sent } = subscribeCollecting(manager, 'a', { namespace: 'alpha' })
        manager.broadcast({ type: 'session-updated', sessionId: 's1', namespace: 'alpha' })
        manager.broadcast({ type: 'session-updated', sessionId: 's1', namespace: 'alpha' })
        const cursor = sent[0]?.eventId
        manager.unsubscribe('a')

        // Same subscription shape, different authenticated namespace (token
        // swap on the same hub): the alpha cursor must not vouch for beta.
        const foreign = subscribeCollecting(manager, 'b', { namespace: 'beta', resumeFrom: cursor })
        expect(foreign.resume).toBe('gap')
        expect(foreign.replay).toHaveLength(0)

        // The same cursor is still valid for its own namespace.
        const home = subscribeCollecting(manager, 'c', { namespace: 'alpha', resumeFrom: cursor })
        expect(home.resume).toBe('ok')
        expect(home.replay).toHaveLength(1)
    })

    it('reports a gap when the cursor has been evicted from the ring', () => {
        const manager = new SSEManager(0, new VisibilityTracker())
        const { sent } = subscribeCollecting(manager, 'a')
        // Overflow the 512-entry ring so the first event is evicted
        for (let i = 0; i < 550; i++) {
            manager.broadcast({ type: 'session-updated', sessionId: `s${i}`, namespace: 'alpha' })
        }
        manager.unsubscribe('a')

        const stale = subscribeCollecting(manager, 'b', { resumeFrom: sent[0]?.eventId })
        expect(stale.resume).toBe('gap')

        const fresh = subscribeCollecting(manager, 'c', { resumeFrom: sent[548]?.eventId })
        expect(fresh.resume).toBe('ok')
        expect(fresh.replay).toHaveLength(1)
        expect(fresh.replay[0]?.event).toMatchObject({ sessionId: 's549' })
    })

    it('queues live broadcasts during replay and drains them in order', async () => {
        const manager = new SSEManager(0, new VisibilityTracker())
        const { sent } = subscribeCollecting(manager, 'a')
        manager.broadcast({ type: 'session-updated', sessionId: 's1', namespace: 'alpha' })
        manager.broadcast({ type: 'session-updated', sessionId: 's2', namespace: 'alpha' })
        manager.unsubscribe('a')

        const reconnect = subscribeCollecting(manager, 'b', { resumeFrom: sent[0]?.eventId })
        expect(reconnect.replay).toHaveLength(1)

        // Fires while the caller is still writing the replay: must be queued,
        // not delivered.
        manager.broadcast({ type: 'session-updated', sessionId: 's3', namespace: 'alpha' })
        expect(reconnect.sent).toHaveLength(0)

        await manager.drainPending('b')
        expect(reconnect.sent).toHaveLength(1)
        expect(reconnect.sent[0]?.event).toMatchObject({ sessionId: 's3' })
        expect(reconnect.sent[0]?.eventId?.split(':')[1]).toBe('3')

        // After the drain the connection is live
        manager.broadcast({ type: 'session-updated', sessionId: 's4', namespace: 'alpha' })
        expect(reconnect.sent).toHaveLength(2)
    })

    it('drains events that arrive while the drain itself is awaiting', async () => {
        const manager = new SSEManager(0, new VisibilityTracker())
        const { sent } = subscribeCollecting(manager, 'a')
        manager.broadcast({ type: 'session-updated', sessionId: 's1', namespace: 'alpha' })
        manager.broadcast({ type: 'session-updated', sessionId: 's2', namespace: 'alpha' })
        manager.unsubscribe('a')

        const order: string[] = []
        let injected = false
        manager.subscribe({
            id: 'b',
            namespace: 'alpha',
            all: true,
            resumeFrom: sent[0]?.eventId,
            send: async (event) => {
                const sessionId = 'sessionId' in event ? event.sessionId : '?'
                order.push(String(sessionId))
                if (!injected) {
                    injected = true
                    // Simulates a broadcast racing in mid-drain
                    manager.broadcast({ type: 'session-updated', sessionId: 's-mid', namespace: 'alpha' })
                    await Promise.resolve()
                }
            },
            sendHeartbeat: () => {}
        })
        manager.broadcast({ type: 'session-updated', sessionId: 's3', namespace: 'alpha' })

        await manager.drainPending('b')

        expect(order).toEqual(['s3', 's-mid'])
    })

    it('evicts by byte budget while keeping at least one event', () => {
        const manager = new SSEManager(0, new VisibilityTracker())
        const { sent } = subscribeCollecting(manager, 'a')
        const bigMetadata = 'x'.repeat(1_500_000)
        manager.broadcast({ type: 'session-updated', sessionId: 'big-1', namespace: 'alpha', data: { summary: bigMetadata } as never })
        manager.broadcast({ type: 'session-updated', sessionId: 'big-2', namespace: 'alpha', data: { summary: bigMetadata } as never })
        manager.broadcast({ type: 'session-updated', sessionId: 'big-3', namespace: 'alpha', data: { summary: bigMetadata } as never })
        manager.unsubscribe('a')

        // Only big-3 fits the 2MB budget, so big-2 was evicted UNSEEN by a
        // cursor pointing at big-1 - that cursor cannot resume...
        const stale = subscribeCollecting(manager, 'b', { resumeFrom: sent[0]?.eventId })
        expect(stale.resume).toBe('gap')

        // ...while a cursor at big-2 only needs big-3, which survives. An
        // evicted event the client has already seen never blocks resume.
        const fresh = subscribeCollecting(manager, 'c', { resumeFrom: sent[1]?.eventId })
        expect(fresh.resume).toBe('ok')
        expect(fresh.replay).toHaveLength(1)
        expect(fresh.replay[0]?.event).toMatchObject({ sessionId: 'big-3' })
    })
})

describe('SSEManager agy catalog announcements', () => {
    it('reaches the global connection the app always keeps open, and no other namespace', () => {
        // The app runs one `all` connection plus a session-scoped one
        // (web/src/lib/appSseSubscriptions.ts), so this is what decides whether
        // an open in-session picker hears about a new catalog.
        const manager = new SSEManager(0, new VisibilityTracker())
        const globalAlpha: SyncEvent[] = []
        const sessionAlpha: SyncEvent[] = []
        const machineAlpha: SyncEvent[] = []
        const globalBeta: SyncEvent[] = []

        manager.subscribe({
            id: 'alpha-global', namespace: 'alpha', all: true,
            send: (event) => { globalAlpha.push(event) }, sendHeartbeat: () => {}
        })
        manager.subscribe({
            id: 'alpha-session', namespace: 'alpha', all: false, sessionId: 's1',
            send: (event) => { sessionAlpha.push(event) }, sendHeartbeat: () => {}
        })
        manager.subscribe({
            id: 'alpha-machine', namespace: 'alpha', all: false, machineId: 'm1',
            send: (event) => { machineAlpha.push(event) }, sendHeartbeat: () => {}
        })
        manager.subscribe({
            id: 'beta-global', namespace: 'beta', all: true,
            send: (event) => { globalBeta.push(event) }, sendHeartbeat: () => {}
        })

        manager.broadcast({ type: 'machine-agy-models-updated', machineId: 'm1', namespace: 'alpha' })

        expect(globalAlpha).toHaveLength(1)
        expect(machineAlpha).toHaveLength(1)
        // A session-scoped connection carries no machineId, so it is not the
        // route: the global connection is.
        expect(sessionAlpha).toHaveLength(0)
        expect(globalBeta).toHaveLength(0)
    })

    it('serializes each broadcast once and shares the encoded payload across live and replayed subscribers', () => {
        const manager = new SSEManager(0, new VisibilityTracker())
        const payloadsA: Array<string | undefined> = []
        const payloadsB: Array<string | undefined> = []

        const sub1 = manager.subscribe({
            id: 'a',
            namespace: 'alpha',
            all: true,
            send: (_event, _eventId, serialized) => { payloadsA.push(serialized) },
            sendHeartbeat: () => {}
        })
        manager.subscribe({
            id: 'b',
            namespace: 'alpha',
            all: true,
            send: (_event, _eventId, serialized) => { payloadsB.push(serialized) },
            sendHeartbeat: () => {}
        })
        expect(sub1.resume).toBe('gap')

        const stringifyCallsBefore = JSON.stringify
        let calls = 0
        JSON.stringify = ((...args: Parameters<typeof JSON.stringify>) => {
            calls += 1
            return stringifyCallsBefore(...args)
        }) as typeof JSON.stringify
        try {
            const seenCursorIds: string[] = []
            manager.subscribe({
                id: 'c',
                namespace: 'alpha',
                all: true,
                send: (_event, id) => { if (id) seenCursorIds.push(id) },
                sendHeartbeat: () => {}
            })
            const event1: SyncEvent = { type: 'session-updated', sessionId: 's-1', namespace: 'alpha' }
            const event2: SyncEvent = { type: 'session-updated', sessionId: 's-2', namespace: 'alpha' }
            manager.broadcast(event1)
            manager.broadcast(event2)

            expect(calls).toBe(2)
            expect(payloadsA).toEqual([stringifyCallsBefore(event1), stringifyCallsBefore(event2)])
            expect(payloadsB).toEqual([stringifyCallsBefore(event1), stringifyCallsBefore(event2)])

            const reconnect = manager.subscribe({
                id: 'd',
                namespace: 'alpha',
                all: true,
                resumeFrom: seenCursorIds[0],
                send: () => {},
                sendHeartbeat: () => {}
            })
            expect(calls).toBe(2)
            expect(reconnect.resume).toBe('ok')
            expect(reconnect.replay.map((entry) => entry.serialized)).toEqual([stringifyCallsBefore(event2)])
        } finally {
            JSON.stringify = stringifyCallsBefore
        }
    })
})

// Gap #4 regression: message-received events that exceed the message byte
// budget are recorded as lightweight messages-invalidated markers, so a
// streaming burst cannot evict other sessions' lifecycle events from the ring.
describe('SSEManager message byte budget (Gap #4)', () => {
    it('replaces oversized message-received with a marker once the budget is consumed', () => {
        const manager = new SSEManager(0, new VisibilityTracker())

        // Subscribe first to get a cursor
        const firstSent: Array<{ event: SyncEvent; eventId?: string }> = []
        const firstResult = manager.subscribe({
            id: 'budget-a',
            namespace: 'alpha',
            all: true,
            send: (event, eventId) => { firstSent.push({ event, eventId }) },
            sendHeartbeat: () => {},
        })

        // Streaming burst: many large message-received events for session A.
        const largeContent = 'x'.repeat(50_000)
        for (let i = 0; i < 30; i++) {
            manager.broadcast({
                type: 'message-received',
                sessionId: 'session-a',
                namespace: 'alpha',
                message: {
                    id: `msg-${i}`,
                    seq: i,
                    localId: null,
                    role: 'assistant',
                    content: largeContent,
                    createdAt: Date.now(),
                },
            } as SyncEvent)
        }

        // A session-updated event for session B must survive in the ring.
        manager.broadcast({
            type: 'session-updated',
            sessionId: 'session-b',
            namespace: 'alpha',
        } as SyncEvent)

        // Capture the cursor from the first connection's last event
        // Use an early cursor (after the first few messages) so the replay
        // must span the remaining burst AND session-b's update.
        const cursor = firstSent[0]?.eventId ?? null
        expect(cursor).toBeDefined()

        // Reconnect with resume: session-b's update must be replayable,
        // and session-a's messages must appear as markers.
        manager.unsubscribe('budget-a')
        const replayEvents: SyncEvent[] = []
        const reconnect = manager.subscribe({
            id: 'budget-b',
            namespace: 'alpha',
            all: true,
            resumeFrom: cursor,
            send: (event) => { replayEvents.push(event) },
            sendHeartbeat: () => {},
        })
        expect(reconnect.resume).toBe('ok')

        const hasSessionB = reconnect.replay.some(e => e.event.type === 'session-updated' && e.event.sessionId === 'session-b')
        expect(hasSessionB).toBe(true)

        const hasMarker = reconnect.replay.some(e => e.event.type === 'messages-invalidated' && e.event.sessionId === 'session-a')
        expect(hasMarker).toBe(true)
    })
})

// Live-stream snapshots (streaming agents re-send the whole growing buffer
// under a stable stream id) dominate reconnect replays and backlogged
// delivery during bursts. Only the newest snapshot of a stream carries
// information the older ones do not.
describe('SSEManager live-snapshot folding', () => {
    const AGENT_PAYLOAD = 'codex'

    function snapshotMessage(streamId: string, text: string, n: number) {
        return {
            id: `snap-${streamId}-${n}`,
            seq: n,
            localId: null,
            content: {
                role: 'agent',
                content: {
                    type: AGENT_PAYLOAD,
                    data: { type: 'message', message: text, id: streamId, streamSnapshot: true, live: true }
                }
            },
            createdAt: 1_700_000_000_000 + n
        }
    }

    function snapshotEvent(sessionId: string, streamId: string, text: string, n: number): SyncEvent {
        return {
            type: 'message-received',
            sessionId,
            namespace: 'alpha',
            message: snapshotMessage(streamId, text, n)
        } as unknown as SyncEvent
    }

    /** A settled (non-live) line of the same stream: never foldable. */
    function settledEvent(sessionId: string, streamId: string, text: string, n: number): SyncEvent {
        const message = snapshotMessage(streamId, text, n)
        const data = (message.content as { content: { data: Record<string, unknown> } }).content.data
        delete data.live
        return {
            type: 'message-received',
            sessionId,
            namespace: 'alpha',
            message
        } as unknown as SyncEvent
    }

    function subscribeVisible(
        manager: SSEManager,
        id: string,
        options: { visibility?: 'visible' | 'hidden'; resumeFrom?: string | null; send?: (event: SyncEvent, eventId?: string, serialized?: string) => void | Promise<void> } = {}
    ) {
        return manager.subscribe({
            id,
            namespace: 'alpha',
            all: true,
            visibility: options.visibility ?? 'visible',
            resumeFrom: options.resumeFrom ?? null,
            send: options.send ?? (() => {}),
            sendHeartbeat: () => {}
        })
    }

    function messageIdOf(event: SyncEvent): string | undefined {
        return event.type === 'message-received' ? event.message.id : undefined
    }

    it('replay folds same-stream snapshots to the newest and keeps other events in order', () => {
        const manager = new SSEManager(0, new VisibilityTracker())
        const sent: Array<{ event: SyncEvent; eventId?: string }> = []
        subscribeVisible(manager, 'a', { send: (event, eventId) => { sent.push({ event, eventId }) } })

        manager.broadcast(snapshotEvent('s1', 'stream-1', 'a', 1))
        manager.broadcast(snapshotEvent('s1', 'stream-1', 'ab', 2))
        manager.broadcast({ type: 'session-updated', sessionId: 's1', namespace: 'alpha' })
        manager.broadcast(snapshotEvent('s1', 'stream-1', 'abc', 3))
        const cursor = sent[0]?.eventId
        expect(cursor).toBeTruthy()
        manager.unsubscribe('a')

        const reconnect = subscribeVisible(manager, 'b', { resumeFrom: cursor })
        expect(reconnect.resume).toBe('ok')

        const replayed = reconnect.replay.map((entry) => entry.event)
        expect(replayed).toHaveLength(2)
        expect(replayed[0]).toMatchObject({ type: 'session-updated', sessionId: 's1' })
        expect(messageIdOf(replayed[1]!)).toBe('snap-stream-1-3')
    })

    it('replay folds streams independently and never folds settled lines', () => {
        const manager = new SSEManager(0, new VisibilityTracker())
        const sent: Array<{ event: SyncEvent; eventId?: string }> = []
        subscribeVisible(manager, 'a', { send: (event, eventId) => { sent.push({ event, eventId }) } })

        manager.broadcast(snapshotEvent('s1', 'stream-a', 'a1', 1))
        manager.broadcast(snapshotEvent('s1', 'stream-b', 'b1', 2))
        manager.broadcast(snapshotEvent('s1', 'stream-a', 'a1a2', 3))
        manager.broadcast(settledEvent('s1', 'stream-b', 'b-final', 4))
        const cursor = sent[0]?.eventId
        manager.unsubscribe('a')

        const reconnect = subscribeVisible(manager, 'b', { resumeFrom: cursor })
        expect(reconnect.resume).toBe('ok')

        const ids = reconnect.replay.map((entry) => messageIdOf(entry.event) ?? entry.event.type)
        // stream-a keeps its newest snapshot; stream-b keeps its newest
        // snapshot AND its settled line (never folded).
        expect(ids).toEqual(['snap-stream-b-2', 'snap-stream-a-3', 'snap-stream-b-4'])
    })

    it('events queued behind a replay are folded before they are drained', async () => {
        const manager = new SSEManager(0, new VisibilityTracker())
        const sent: Array<{ event: SyncEvent; eventId?: string }> = []
        subscribeVisible(manager, 'a', { send: (event, eventId) => { sent.push({ event, eventId }) } })
        manager.broadcast({ type: 'session-updated', sessionId: 'anchor', namespace: 'alpha' })
        const cursor = sent[0]?.eventId
        manager.unsubscribe('a')

        // One buffered event the reconnect will replay, so its pending queue
        // is active and live broadcasts queue behind the replay.
        manager.broadcast({ type: 'session-updated', sessionId: 'missed', namespace: 'alpha' })

        const drained: SyncEvent[] = []
        const reconnect = subscribeVisible(manager, 'b', {
            resumeFrom: cursor,
            send: (event) => { drained.push(event) }
        })
        expect(reconnect.replay).toHaveLength(1)

        // Fires while the caller is still "writing the replay": queued, then
        // folded at drain time to one snapshot per stream.
        manager.broadcast(snapshotEvent('s1', 'stream-1', 'a', 1))
        manager.broadcast(snapshotEvent('s1', 'stream-1', 'ab', 2))
        manager.broadcast(snapshotEvent('s1', 'stream-1', 'abc', 3))
        manager.broadcast({ type: 'session-updated', sessionId: 'after', namespace: 'alpha' })

        await manager.drainPending('b')

        expect(drained).toHaveLength(2)
        expect(messageIdOf(drained[0]!)).toBe('snap-stream-1-3')
        expect(drained[1]).toMatchObject({ type: 'session-updated', sessionId: 'after' })
    })

    it('a backlogged live connection holds and merges snapshots until its writes drain', async () => {
        const manager = new SSEManager(0, new VisibilityTracker())
        const received: SyncEvent[] = []
        const resolvers: Array<() => void> = []
        subscribeVisible(manager, 'slow', {
            send: (event) => {
                received.push(event)
                if (received.length <= 64) {
                    // First 64 writes stay unresolved: the connection is behind.
                    return new Promise<void>((resolve) => { resolvers.push(resolve) })
                }
                return undefined
            }
        })

        // 64 non-snapshot events pile up unresolved in flight.
        for (let i = 0; i < 64; i++) {
            manager.broadcast({ type: 'session-updated', sessionId: `bulk-${i}`, namespace: 'alpha' })
        }
        expect(received).toHaveLength(64)

        // Snapshots now arrive while the connection is behind: they must be
        // held (not written) and folded to the newest per stream.
        manager.broadcast(snapshotEvent('s1', 'stream-1', 'a', 1))
        manager.broadcast(snapshotEvent('s1', 'stream-1', 'ab', 2))
        manager.broadcast(snapshotEvent('s1', 'stream-1', 'abc', 3))
        manager.broadcast({ type: 'session-updated', sessionId: 'tail', namespace: 'alpha' })
        expect(received).toHaveLength(64)

        for (const resolve of resolvers) {
            resolve()
        }
        // The last in-flight write's completion drains the held queue.
        const deadline = Date.now() + 2_000
        while (received.length < 66 && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 5))
        }

        expect(received).toHaveLength(66)
        expect(messageIdOf(received[64]!)).toBe('snap-stream-1-3')
        expect(received[65]).toMatchObject({ type: 'session-updated', sessionId: 'tail' })
        expect(manager.hasSubscription('slow')).toBe(true)
    })

    it('hidden connections get one marker per session instead of live snapshots', () => {
        const tracker = new VisibilityTracker()
        const manager = new SSEManager(0, tracker)
        const hiddenReceived: SyncEvent[] = []
        const visibleReceived: SyncEvent[] = []
        subscribeVisible(manager, 'h', { visibility: 'hidden', send: (event) => { hiddenReceived.push(event) } })
        subscribeVisible(manager, 'v', { send: (event) => { visibleReceived.push(event) } })

        manager.broadcast(snapshotEvent('s1', 'stream-1', 'a', 1))
        manager.broadcast(snapshotEvent('s1', 'stream-1', 'ab', 2))
        // Same session keeps silent; a different session gets its own marker.
        manager.broadcast(snapshotEvent('s2', 'stream-2', 'x', 3))
        // Settled lines keep flowing to hidden connections untouched.
        manager.broadcast(settledEvent('s1', 'stream-1', 'final', 4))

        expect(hiddenReceived).toHaveLength(3)
        expect(hiddenReceived[0]).toMatchObject({ type: 'messages-invalidated', sessionId: 's1' })
        expect(hiddenReceived[1]).toMatchObject({ type: 'messages-invalidated', sessionId: 's2' })
        expect(messageIdOf(hiddenReceived[2]!)).toBe('snap-stream-1-4')

        // The visible sibling saw every snapshot live.
        expect(visibleReceived).toHaveLength(4)

        // Becoming visible again resumes snapshot delivery.
        tracker.setVisibility('h', 'alpha', 'visible')
        manager.broadcast(snapshotEvent('s1', 'stream-1', 'abc', 5))
        expect(hiddenReceived).toHaveLength(4)
        expect(messageIdOf(hiddenReceived[3]!)).toBe('snap-stream-1-5')

        // Hidden again starts a fresh marker budget for the session.
        tracker.setVisibility('h', 'alpha', 'hidden')
        manager.broadcast(snapshotEvent('s1', 'stream-1', 'abcd', 6))
        manager.broadcast(snapshotEvent('s1', 'stream-1', 'abcde', 7))
        expect(hiddenReceived).toHaveLength(5)
        expect(hiddenReceived[4]).toMatchObject({ type: 'messages-invalidated', sessionId: 's1' })
    })

    it('a healthy visible connection still receives every snapshot live', () => {
        const manager = new SSEManager(0, new VisibilityTracker())
        const received: SyncEvent[] = []
        subscribeVisible(manager, 'fresh', { send: (event) => { received.push(event) } })

        manager.broadcast(snapshotEvent('s1', 'stream-1', 'a', 1))
        manager.broadcast(snapshotEvent('s1', 'stream-1', 'ab', 2))
        manager.broadcast(snapshotEvent('s1', 'stream-1', 'abc', 3))

        expect(received).toHaveLength(3)
        expect(received.map((event) => messageIdOf(event))).toEqual([
            'snap-stream-1-1',
            'snap-stream-1-2',
            'snap-stream-1-3'
        ])
    })
})

describe('SSEManager hold while hidden', () => {
    // A heartbeat every 5 ms, and a connection is ended at the first heartbeat after its page has
    // been hidden for 300 ms. Timers only ever fire late, so a look at 100 ms is before that unless
    // it is 200 ms late, and one at 900 ms after it unless the heartbeats are 600 ms late.
    function build() {
        const tracker = new VisibilityTracker()
        const manager = new SSEManager(5, tracker, { holdCloseMs: 300 })
        /** Mirrors the route: the tracker first, then the manager. */
        const report = (id: string, state: 'visible' | 'hidden') => {
            tracker.setVisibility(id, 'alpha', state)
            manager.noteVisibility(id, state)
        }
        return { tracker, manager, report }
    }

    function subscribe(manager: SSEManager, id: string, options: { visibility?: 'visible' | 'hidden'; hold?: boolean } = {}) {
        const seen = { sent: [] as string[], heartbeats: 0, closed: 0 }
        manager.subscribe({
            id,
            namespace: 'alpha',
            all: true,
            visibility: options.visibility ?? 'visible',
            hold: options.hold,
            send: (event) => { seen.sent.push('sessionId' in event ? `${event.type}:${event.sessionId}` : event.type) },
            sendHeartbeat: () => { seen.heartbeats += 1 },
            close: () => { seen.closed += 1 }
        })
        return seen
    }

    const update = (sessionId: string): SyncEvent => ({ type: 'session-updated', sessionId, namespace: 'alpha' }) as SyncEvent
    const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

    it('ends a connection that asked to be held once its page has been hidden for a while', async () => {
        const { tracker, manager, report } = build()
        const phone = subscribe(manager, 'phone', { hold: true })
        const sibling = subscribe(manager, 'sibling', { hold: true })

        report('phone', 'hidden')
        await wait(100)
        // Hidden, but not for long enough yet.
        expect(manager.hasSubscription('phone')).toBe(true)

        await wait(800)
        expect(manager.hasSubscription('phone')).toBe(false)
        expect(phone.closed).toBe(1)
        expect(tracker.isVisibleConnection('phone')).toBe(false)
        // Another page that is visible is left alone, and keeps its heartbeat.
        expect(manager.hasSubscription('sibling')).toBe(true)
        expect(sibling.closed).toBe(0)
        expect(sibling.heartbeats).toBeGreaterThan(0)
        manager.stop()
    })

    it('keeps a connection whose page came back before that, and counts afresh the next time it is hidden', async () => {
        const { manager, report } = build()
        const phone = subscribe(manager, 'phone', { hold: true })

        report('phone', 'hidden')
        await wait(100)
        report('phone', 'visible')
        await wait(800)
        expect(manager.hasSubscription('phone')).toBe(true)
        expect(phone.closed).toBe(0)

        // Hidden again: had the count gone on from the first time, it would be over by now.
        report('phone', 'hidden')
        await wait(100)
        expect(manager.hasSubscription('phone')).toBe(true)
        await wait(800)
        expect(manager.hasSubscription('phone')).toBe(false)
        expect(phone.closed).toBe(1)
        manager.stop()
    })

    it('ends a connection that asked to be held and connected while its page was hidden', async () => {
        const { manager, report } = build()
        const tab = subscribe(manager, 'tab', { hold: true, visibility: 'hidden' })
        const shown = subscribe(manager, 'shown', { hold: true, visibility: 'hidden' })

        await wait(100)
        report('shown', 'visible')
        await wait(800)
        expect(manager.hasSubscription('tab')).toBe(false)
        expect(tab.closed).toBe(1)
        expect(manager.hasSubscription('shown')).toBe(true)
        expect(shown.closed).toBe(0)
        manager.stop()
    })

    it('is written to exactly as before, until it is ended', async () => {
        const { manager, report } = build()
        const phone = subscribe(manager, 'phone', { hold: true })

        report('phone', 'hidden')
        manager.broadcast(update('s2'))
        await wait(100)
        // While it is still open, a hidden page gets what it always got: events, and a heartbeat.
        expect(phone.sent).toEqual(['session-updated:s2'])
        expect(phone.heartbeats).toBeGreaterThan(0)

        await wait(800)
        expect(manager.hasSubscription('phone')).toBe(false)
        manager.broadcast(update('s3'))
        expect(phone.sent).toEqual(['session-updated:s2'])
        manager.stop()
    })

    it('never touches a connection that did not ask to be held', async () => {
        const { manager, report } = build()
        const plain = subscribe(manager, 'plain', { visibility: 'hidden' })
        const other = subscribe(manager, 'other')

        report('plain', 'hidden')
        report('other', 'hidden')
        report('other', 'visible')
        await wait(1000)
        // Hidden as long as the ones above, and still there with its heartbeat.
        expect(manager.hasSubscription('plain')).toBe(true)
        expect(manager.hasSubscription('other')).toBe(true)
        expect(plain.closed).toBe(0)
        expect(plain.heartbeats).toBeGreaterThan(0)
        manager.stop()
    })
})

describe('SSEManager summaryOnly and inline image preview stripping (OPT-05)', () => {
    it('skips regular message-received events for all+summaryOnly connections while preserving scheduled messages and metadata events', () => {
        const manager = new SSEManager(0, new VisibilityTracker())
        const summaryEvents: SyncEvent[] = []
        const fullAllEvents: SyncEvent[] = []
        const sessionEvents: SyncEvent[] = []

        manager.subscribe({
            id: 'global-summary',
            namespace: 'default',
            all: true,
            summaryOnly: true,
            visibility: 'visible',
            send: (event) => { summaryEvents.push(event) },
            sendHeartbeat: () => {}
        })
        manager.subscribe({
            id: 'global-legacy',
            namespace: 'default',
            all: true,
            visibility: 'visible',
            send: (event) => { fullAllEvents.push(event) },
            sendHeartbeat: () => {}
        })
        manager.subscribe({
            id: 'session-s1',
            namespace: 'default',
            all: false,
            sessionId: 's1',
            visibility: 'visible',
            send: (event) => { sessionEvents.push(event) },
            sendHeartbeat: () => {}
        })

        manager.broadcast({
            type: 'message-received',
            sessionId: 's1',
            namespace: 'default',
            message: { id: 'm1', seq: 1, localId: null, content: { role: 'agent', content: { type: 'text', text: 'hello' } }, createdAt: 1 }
        })
        manager.broadcast({
            type: 'message-received',
            sessionId: 's2',
            namespace: 'default',
            message: { id: 'm2', seq: 1, localId: null, scheduledAt: 999999, content: { role: 'user', content: { type: 'text', text: 'later' } }, createdAt: 2 }
        })
        manager.broadcast({
            type: 'session-updated',
            sessionId: 's1',
            namespace: 'default'
        })
        manager.broadcast({
            type: 'scheduled-matured',
            sessionId: 's2',
            namespace: 'default',
            messageId: 'm2'
        } as SyncEvent)

        expect(summaryEvents.map((e) => e.type)).toEqual(['message-received', 'session-updated', 'scheduled-matured'])
        expect(summaryEvents[0]?.type === 'message-received' ? summaryEvents[0].message.id : null).toBe('m2')
        expect(fullAllEvents.map((e) => e.type)).toEqual(['message-received', 'message-received', 'session-updated', 'scheduled-matured'])
        expect(sessionEvents.map((e) => e.type)).toEqual(['message-received', 'session-updated'])
        manager.stop()
    })

    it('strips large inline image previews from all broadcast message-received events without mutating input', () => {
        const manager = new SSEManager(0, new VisibilityTracker())
        const received: Array<{ event: SyncEvent; serialized?: string }> = []
        manager.subscribe({
            id: 's1',
            namespace: 'default',
            sessionId: 's1',
            visibility: 'visible',
            send: (event, _eventId, serialized) => {
                received.push({ event, serialized })
            },
            sendHeartbeat: () => {}
        })

        const bigPreview = `data:image/png;base64,${'A'.repeat(30 * 1024)}`
        const smallPreview = 'data:image/png;base64,tiny'
        const originalMessage = {
            id: 'm-img',
            seq: 1,
            localId: null,
            createdAt: 100,
            content: {
                role: 'user',
                content: {
                    type: 'text',
                    text: 'see image',
                    attachments: [
                        { id: 'att-big', name: 'big.png', previewUrl: bigPreview },
                        { id: 'att-small', name: 'small.png', previewUrl: smallPreview }
                    ]
                }
            }
        }

        manager.broadcast({
            type: 'message-received',
            sessionId: 's1',
            namespace: 'default',
            message: originalMessage
        })

        expect(received).toHaveLength(1)
        const delivered = received[0]!
        expect(delivered.event.type).toBe('message-received')
        const deliveredAttachments = ((delivered.event as Extract<SyncEvent, { type: 'message-received' }>).message.content as {
            content: { attachments: Array<Record<string, unknown>> }
        }).content.attachments
        expect(deliveredAttachments[0]).toEqual({ id: 'att-big', name: 'big.png', hasPreview: true })
        expect(deliveredAttachments[1]).toEqual({ id: 'att-small', name: 'small.png', previewUrl: smallPreview })
        expect(delivered.serialized).not.toContain(bigPreview)
        // Original input object is never mutated.
        expect(originalMessage.content.content.attachments[0]?.previewUrl).toBe(bigPreview)
        manager.stop()
    })
})

describe('SSEManager OPT-24c hardening (heartbeat close, in-place ring folding, drain write timeout)', () => {
    function liveSnapshot(sessionId: string, streamId: string, text: string, n: number): SyncEvent {
        return {
            type: 'message-received',
            sessionId,
            namespace: 'alpha',
            message: {
                id: `snap-${streamId}-${n}`,
                seq: n,
                localId: null,
                content: {
                    role: 'agent',
                    content: {
                        type: 'codex',
                        data: { type: 'message', message: text, id: streamId, streamSnapshot: true, live: true }
                    }
                },
                createdAt: 1_700_000_000_000 + n
            }
        } as unknown as SyncEvent
    }

    it('closes underlying connection stream when heartbeat rejects or throws', async () => {
        const manager = new SSEManager(10, new VisibilityTracker())
        let asyncClosed = 0
        let syncClosed = 0

        manager.subscribe({
            id: 'hb-async-fail',
            namespace: 'alpha',
            all: true,
            send: () => {},
            sendHeartbeat: () => Promise.reject(new Error('socket closed')),
            close: () => { asyncClosed += 1 }
        })
        manager.subscribe({
            id: 'hb-sync-fail',
            namespace: 'alpha',
            all: true,
            send: () => {},
            sendHeartbeat: () => { throw new Error('broken pipe') },
            close: () => { syncClosed += 1 }
        })

        await new Promise((resolve) => setTimeout(resolve, 60))

        expect(manager.hasSubscription('hb-async-fail')).toBe(false)
        expect(manager.hasSubscription('hb-sync-fail')).toBe(false)
        expect(asyncClosed).toBe(1)
        expect(syncClosed).toBe(1)
        manager.stop()
    })

    it('folds same-stream live snapshots in-place in the replay ring so long streams do not overflow the 1 MiB budget', () => {
        const manager = new SSEManager(0, new VisibilityTracker())
        const sent: Array<{ event: SyncEvent; eventId?: string }> = []
        manager.subscribe({
            id: 'initial',
            namespace: 'alpha',
            all: true,
            visibility: 'visible',
            send: (event, eventId) => { sent.push({ event, eventId }) },
            sendHeartbeat: () => {}
        })

        manager.broadcast({ type: 'session-updated', sessionId: 'anchor', namespace: 'alpha' })
        const cursor = sent[0]?.eventId
        expect(cursor).toBeTruthy()

        // Broadcast 80 snapshots of ~30 KiB each (~2.4 MiB raw > 1 MiB message budget)
        // on the same live stream, interleaved with another session's lifecycle event.
        manager.broadcast({ type: 'session-updated', sessionId: 'other-session', namespace: 'alpha' })
        for (let i = 1; i <= 80; i += 1) {
            manager.broadcast(liveSnapshot('s1', 'stream-long', 'x'.repeat(30_000) + `-${i}`, i))
        }
        manager.unsubscribe('initial')

        const reconnect = manager.subscribe({
            id: 'resumed',
            namespace: 'alpha',
            all: true,
            visibility: 'visible',
            resumeFrom: cursor,
            send: () => {},
            sendHeartbeat: () => {}
        })

        expect(reconnect.resume).toBe('ok')
        // Because snapshots folded in-place inside the ring, neither the 1 MiB
        // message budget nor the 512 capacity overflowed: no messages-invalidated
        // degradation occurred and the newest snapshot is replayed directly.
        expect(reconnect.replay.some((entry) => entry.event.type === 'messages-invalidated')).toBe(false)
        expect(reconnect.replay).toHaveLength(2)
        expect(reconnect.replay[0]?.event).toMatchObject({ type: 'session-updated', sessionId: 'other-session' })
        expect(reconnect.replay[1]?.event.type).toBe('message-received')
        expect(
            reconnect.replay[1]?.event.type === 'message-received'
                ? reconnect.replay[1].event.message.id
                : null
        ).toBe('snap-stream-long-80')
    })

    it('aborts drainPending and closes the subscriber when a single write exceeds drainWriteTimeoutMs', async () => {
        const manager = new SSEManager(0, new VisibilityTracker(), { drainWriteTimeoutMs: 40 })
        const sent: Array<{ eventId?: string }> = []
        manager.subscribe({
            id: 'seed',
            namespace: 'alpha',
            all: true,
            send: (_event, eventId) => { sent.push({ eventId }) },
            sendHeartbeat: () => {}
        })
        manager.broadcast({ type: 'session-updated', sessionId: 's0', namespace: 'alpha' })
        const cursor = sent[0]?.eventId
        manager.unsubscribe('seed')
        manager.broadcast({ type: 'session-updated', sessionId: 's1', namespace: 'alpha' })

        let closed = 0
        const resumed = manager.subscribe({
            id: 'hung-drain',
            namespace: 'alpha',
            all: true,
            resumeFrom: cursor,
            send: () => new Promise<void>(() => {}), // never resolves (half-open dead stream)
            sendHeartbeat: () => {},
            close: () => { closed += 1 }
        })
        expect(resumed.replay).toHaveLength(1)

        // Queue a live event while pending is active, then drain.
        manager.broadcast({ type: 'session-updated', sessionId: 's2', namespace: 'alpha' })

        const startedAt = Date.now()
        await manager.drainPending('hung-drain')
        const elapsedMs = Date.now() - startedAt

        expect(elapsedMs).toBeLessThan(1_000)
        expect(manager.hasSubscription('hung-drain')).toBe(false)
        expect(closed).toBe(1)
    })

    it('slims session-updated broadcasts and replays for summaryOnly=1 subscribers while preserving full payloads for detail subscribers (R3-05)', () => {
        const manager = new SSEManager(0, new VisibilityTracker())
        const summaryReceived: Array<{ event: SyncEvent; eventId?: string; serialized?: string }> = []
        const detailReceived: Array<{ event: SyncEvent; serialized?: string }> = []

        manager.subscribe({
            id: 'global-summary',
            namespace: 'default',
            all: true,
            summaryOnly: true,
            visibility: 'visible',
            send: (event, eventId, serialized) => {
                summaryReceived.push({ event, eventId, serialized })
            },
            sendHeartbeat: () => {}
        })
        manager.subscribe({
            id: 'session-detail',
            namespace: 'default',
            all: false,
            sessionId: 's1',
            visibility: 'visible',
            send: (event, _eventId, serialized) => {
                detailReceived.push({ event, serialized })
            },
            sendHeartbeat: () => {}
        })

        // Seed cursor before fat updates so we can also test replay slimming.
        manager.broadcast({ type: 'session-updated', sessionId: 's0', namespace: 'default' })
        const cursor = summaryReceived[0]?.eventId!

        const fatFullEvent: SyncEvent = {
            type: 'session-updated',
            sessionId: 's1',
            namespace: 'default',
            data: {
                id: 's1',
                namespace: 'default',
                seq: 1,
                createdAt: 100,
                updatedAt: 200,
                active: true,
                activeAt: 200,
                metadataVersion: 2,
                agentStateVersion: 3,
                thinking: false,
                thinkingAt: 0,
                model: null,
                modelReasoningEffort: null,
                effort: null,
                serviceTier: null,
                metadata: {
                    path: '/work/repo',
                    host: 'dev.example.com',
                    tools: Array.from({ length: 100 }, (_, i) => `tool_${i}`),
                    conversationHistoryEntryIds: { a: 'e1' },
                    happyHomeDir: '/tmp/berry-bot'
                },
                agentState: {
                    controlledByUser: false,
                    requests: {
                        pending1: { tool: 'AskUserQuestion', arguments: { q: 'continue?' }, createdAt: 10 }
                    },
                    completedRequests: {
                        done1: { tool: 'Write', arguments: { content: 'x'.repeat(4096) }, status: 'approved', completedAt: 5 }
                    }
                }
            }
        }

        const fatPatchEvent: SyncEvent = {
            type: 'session-updated',
            sessionId: 's1',
            namespace: 'default',
            data: {
                metadata: {
                    version: 3,
                    value: {
                        path: '/work/repo',
                        host: 'dev.example.com',
                        tools: ['Read', 'Write'],
                        conversationHistoryTurns: { t1: 'turn-1' }
                    }
                },
                agentState: {
                    version: 4,
                    value: {
                        controlledByUser: false,
                        requests: {
                            pending2: { tool: 'Bash', arguments: { cmd: 'ls' }, createdAt: 20 }
                        },
                        completedRequests: {
                            done2: { tool: 'Bash', arguments: { cmd: 'y'.repeat(4096) }, status: 'approved', completedAt: 15 }
                        }
                    }
                }
            }
        }

        manager.broadcast(fatFullEvent)
        manager.broadcast(fatPatchEvent)

        // Live summaryOnly=1 delivery stripped CLI metadata, tools, and completedRequests.
        expect(summaryReceived).toHaveLength(3)
        const summaryFull = JSON.parse(summaryReceived[1]!.serialized!) as {
            data: { metadata: Record<string, unknown>; agentState: Record<string, unknown> }
        }
        expect(summaryFull.data.metadata.tools).toBeUndefined()
        expect(summaryFull.data.metadata.conversationHistoryEntryIds).toBeUndefined()
        expect(summaryFull.data.metadata.happyHomeDir).toBeUndefined()
        expect(summaryFull.data.metadata.path).toBe('/work/repo')
        expect(summaryFull.data.agentState.completedRequests).toBeUndefined()
        expect(summaryFull.data.agentState.requests).toEqual({
            pending1: { tool: 'AskUserQuestion', arguments: { q: 'continue?' }, createdAt: 10 }
        })

        const summaryPatch = JSON.parse(summaryReceived[2]!.serialized!) as {
            data: {
                metadata: { version: number; value: Record<string, unknown> }
                agentState: { version: number; value: Record<string, unknown> }
            }
        }
        expect(summaryPatch.data.metadata.version).toBe(3)
        expect(summaryPatch.data.metadata.value.tools).toBeUndefined()
        expect(summaryPatch.data.metadata.value.conversationHistoryTurns).toBeUndefined()
        expect(summaryPatch.data.agentState.version).toBe(4)
        expect(summaryPatch.data.agentState.value.completedRequests).toBeUndefined()
        expect(summaryPatch.data.agentState.value.requests).toEqual({
            pending2: { tool: 'Bash', arguments: { cmd: 'ls' }, createdAt: 20 }
        })

        // Wire size for summaryOnly=1 is substantially smaller than detail stream.
        expect(summaryReceived[1]!.serialized!.length).toBeLessThan(detailReceived[0]!.serialized!.length * 0.25)

        // Non-summaryOnly detail subscriber still received full payload intact.
        const detailFull = JSON.parse(detailReceived[0]!.serialized!) as {
            data: { metadata: { tools: string[] }; agentState: { completedRequests: Record<string, unknown> } }
        }
        expect(detailFull.data.metadata.tools).toHaveLength(100)
        expect(detailFull.data.agentState.completedRequests.done1).toBeDefined()

        // Reconnect replay for a summaryOnly=1 subscriber also applies slimming.
        const replayed = manager.subscribe({
            id: 'global-summary-reconnected',
            namespace: 'default',
            all: true,
            summaryOnly: true,
            resumeFrom: cursor,
            visibility: 'visible',
            send: () => {},
            sendHeartbeat: () => {}
        })
        expect(replayed.resume).toBe('ok')
        expect(replayed.replay).toHaveLength(2)
        const replayedFull = JSON.parse(replayed.replay[0]!.serialized) as {
            data: { metadata: Record<string, unknown>; agentState: Record<string, unknown> }
        }
        expect(replayedFull.data.metadata.tools).toBeUndefined()
        expect(replayedFull.data.agentState.completedRequests).toBeUndefined()

        manager.stop()
    })
})
