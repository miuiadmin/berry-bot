import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { FOLLOW_SESSION_REDIRECTS_HEADER } from '@berry/protocol'
import type { SyncEngine } from '../../sync/syncEngine'
import { Hono } from 'hono'
import { SSEManager } from '../../sse/sseManager'
import { VisibilityTracker } from '../../visibility/visibilityTracker'
import type { WebAppEnv } from '../middleware/auth'
import { createEventsRoutes } from './events'

type Frame = { id: string | null; data: Record<string, unknown> }

/**
 * Reads SSE frames from a live stream until `count` frames arrived, then
 * disconnects. In-memory `app.request` streams need a specific teardown to
 * reach hono's `stream.onAbort` (the route's release path): an
 * AbortController signal does not propagate to `c.req.raw.signal`, and a
 * bare `reader.cancel()` with no read in flight does not propagate either -
 * cancellation only reaches the stream source while a read is parked. So:
 * park a read, then cancel.
 */
async function collectFrames(response: Response, count: number): Promise<Frame[]> {
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    const frames: Frame[] = []
    let buffer = ''
    try {
        while (frames.length < count) {
            const { done, value } = await reader.read()
            if (done) {
                break
            }
            buffer += decoder.decode(value, { stream: true })
            let boundary = buffer.indexOf('\n\n')
            while (boundary >= 0) {
                const raw = buffer.slice(0, boundary)
                buffer = buffer.slice(boundary + 2)
                boundary = buffer.indexOf('\n\n')
                let id: string | null = null
                let data = ''
                for (const line of raw.split('\n')) {
                    if (line.startsWith('id:')) {
                        id = line.slice(3).trim()
                    } else if (line.startsWith('data:')) {
                        data += line.slice(5).trim()
                    }
                }
                if (data) {
                    frames.push({ id, data: JSON.parse(data) as Record<string, unknown> })
                }
            }
        }
    } finally {
        // The parked read engages the stream's pull on the next macrotask;
        // cancelling before that happens is silently ignored.
        const parked = reader.read().catch(() => null)
        await new Promise((resolve) => setTimeout(resolve, 0))
        await reader.cancel().catch(() => {})
        await parked
    }
    return frames
}

function buildApp(manager: SSEManager, getEngine: () => SyncEngine | null = () => null): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()
    app.use('*', async (c, next) => {
        c.set('namespace', 'ns-test')
        c.set('userId', 1)
        await next()
    })
    app.route('/api', createEventsRoutes(() => manager, getEngine, () => null))
    return app
}

async function openStream(app: Hono<WebAppEnv>, query: string): Promise<Response> {
    return await app.request(`/api/events?all=true${query}`)
}

describe('GET /api/events timeline heartbeat', () => {
    const stamp = '0123456789abcdef'.repeat(2)
    const plain = { type: 'heartbeat', namespace: 'ns-test', data: { timestamp: expect.any(Number) } }
    const flags = ['BERRY_TIMELINE_READ', 'BERRY_TIMELINE_INDEX', 'BERRY_TIMELINE_RECOVERY']
    const saved = new Map<string, string | undefined>()
    beforeEach(() => {
        for (const key of flags) {
            saved.set(key, process.env[key])
            process.env[key] = '1'
        }
    })
    afterEach(() => {
        for (const [key, value] of saved) {
            if (value === undefined) delete process.env[key]
            else process.env[key] = value
        }
    })

    async function connect(query: string) {
        const manager = new SSEManager(0, new VisibilityTracker())
        const subscribe = spyOn(manager, 'subscribe')
        const getTimelineStamp = mock((_sessionId: string, _namespace: string): string | null => stamp)
        const engine = {
            resolveSessionAccess: (id: string, namespace: string, options: { followRedirects: boolean }) =>
                id === 'alias' && namespace === 'ns-test' && options.followRedirects
                    ? { ok: true, sessionId: 'resolved', session: {} }
                    : { ok: false, reason: 'access-denied' },
            getMachine: () => ({ namespace: 'ns-test' }),
            getTimelineStamp
        } as unknown as SyncEngine
        const app = buildApp(manager, () => engine)
        const response = await app.request(`/api/events?${query}`, {
            headers: { [FOLLOW_SESSION_REDIRECTS_HEADER]: '1' }
        })
        return { response, getTimelineStamp, subscribe }
    }

    it('checks the resolved session on each beat and never caches a stamp or assigns a replay id', async () => {
        const { response, getTimelineStamp, subscribe } = await connect('sessionId=alias&streamDelta=1')
        const beat = subscribe.mock.calls[0]![0].sendHeartbeat
        const reading = collectFrames(response, 7)
        await beat()
        expect(getTimelineStamp).toHaveBeenCalledWith('resolved', 'ns-test')
        getTimelineStamp.mockReturnValueOnce(null) // revoked or no persisted state
        await beat()
        getTimelineStamp.mockImplementationOnce(() => { throw new Error('lookup failed') })
        await beat()
        getTimelineStamp.mockReturnValueOnce('malformed')
        await beat()
        process.env.BERRY_TIMELINE_RECOVERY = '0'
        await beat()
        expect(getTimelineStamp).toHaveBeenCalledTimes(4)
        process.env.BERRY_TIMELINE_RECOVERY = '1'
        await beat()
        const frames = await reading
        const enriched = { ...plain, data: { ...plain.data, timeline: { contract: 1, sessionId: 'resolved', stamp } } }
        expect(frames.slice(1).map(frame => frame.data)).toEqual([enriched, plain, plain, plain, plain, enriched])
        expect(frames.every(frame => frame.id === null)).toBe(true)
    })

    it.each(['all=true', 'machineId=m', 'sessionId=alias&all=true', 'sessionId=alias&summaryOnly=1',
        'sessionId=alias&machineId=m'])('skips stamp lookup for %s', async (query) => {
        const { response, getTimelineStamp, subscribe } = await connect(query)
        const reading = collectFrames(response, 2)
        await subscribe.mock.calls[0]![0].sendHeartbeat()
        expect((await reading)[1]).toEqual({ id: null, data: plain })
        expect(getTimelineStamp).not.toHaveBeenCalled()
    })

    it('denies access before subscribing or checking a stamp', async () => {
        const { response, getTimelineStamp, subscribe } = await connect('sessionId=other')
        expect(response.status).toBe(403)
        expect(subscribe).not.toHaveBeenCalled()
        expect(getTimelineStamp).not.toHaveBeenCalled()
    })
})

describe('GET /api/events replay', () => {
    it('first connect gets a gap verdict and id-tagged live events', async () => {
        const manager = new SSEManager(0, new VisibilityTracker())
        const app = buildApp(manager)

        const res = await openStream(app, '')

        // Give the route a beat to subscribe before broadcasting
        await new Promise((r) => setTimeout(r, 20))
        manager.broadcast({ type: 'session-updated', sessionId: 's1', namespace: 'ns-test' })
        manager.broadcast({ type: 'session-updated', sessionId: 's2', namespace: 'ns-test' })

        const frames = await collectFrames(res, 3)

        expect(frames[0]?.data.type).toBe('connection-changed')
        expect((frames[0]?.data.data as { resume?: string }).resume).toBe('gap')
        expect(frames[0]?.id).toBeNull()

        expect(frames[1]?.data.sessionId).toBe('s1')
        expect(frames[1]?.id).toMatch(/^[0-9a-f-]{8}:\d+:[0-9a-f]{8}$/)
        expect(frames[2]?.data.sessionId).toBe('s2')
    })

    it('reconnect with lastEventId replays the missed events before live traffic', async () => {
        const manager = new SSEManager(0, new VisibilityTracker())
        const app = buildApp(manager)

        // First connection observes event 1, then drops.
        const firstRes = await openStream(app, '')
        await new Promise((r) => setTimeout(r, 20))
        manager.broadcast({ type: 'session-updated', sessionId: 'seen', namespace: 'ns-test' })
        const firstFrames = await collectFrames(firstRes, 2)
        const cursor = firstFrames[1]?.id
        expect(cursor).toBeTruthy()

        // Missed while disconnected.
        manager.broadcast({ type: 'session-updated', sessionId: 'missed-1', namespace: 'ns-test' })
        manager.broadcast({ type: 'session-updated', sessionId: 'missed-2', namespace: 'ns-test' })

        // Reconnect with the cursor.
        const secondRes = await openStream(app, `&lastEventId=${encodeURIComponent(cursor!)}`)
        await new Promise((r) => setTimeout(r, 20))
        manager.broadcast({ type: 'session-updated', sessionId: 'live-after', namespace: 'ns-test' })

        const frames = await collectFrames(secondRes, 4)

        expect(frames[0]?.data.type).toBe('connection-changed')
        expect((frames[0]?.data.data as { resume?: string }).resume).toBe('ok')
        expect(frames.slice(1).map((f) => f.data.sessionId)).toEqual(['missed-1', 'missed-2', 'live-after'])
        // Replayed frames keep their original ids so the cursor keeps advancing
        expect(frames[1]?.id?.split(':')[1]).toBe('2')
        expect(frames[2]?.id?.split(':')[1]).toBe('3')
    })

    it('reconnect with a stale cursor from another process gets a gap', async () => {
        const manager = new SSEManager(0, new VisibilityTracker())
        const app = buildApp(manager)

        const res = await openStream(app, '&lastEventId=00000000%3A42%3A00000000')
        const frames = await collectFrames(res, 1)

        expect(frames[0]?.data.type).toBe('connection-changed')
        expect((frames[0]?.data.data as { resume?: string }).resume).toBe('gap')
    })

    it('prefers the standard Last-Event-ID header over the query parameter', async () => {
        const manager = new SSEManager(0, new VisibilityTracker())
        const app = buildApp(manager)

        const firstRes = await openStream(app, '')
        await new Promise((r) => setTimeout(r, 20))
        manager.broadcast({ type: 'session-updated', sessionId: 'e1', namespace: 'ns-test' })
        manager.broadcast({ type: 'session-updated', sessionId: 'e2', namespace: 'ns-test' })
        const firstFrames = await collectFrames(firstRes, 3)
        const oldCursor = firstFrames[1]?.id
        const freshCursor = firstFrames[2]?.id
        expect(oldCursor && freshCursor).toBeTruthy()

        manager.broadcast({ type: 'session-updated', sessionId: 'e3', namespace: 'ns-test' })

        // Native auto-reconnects keep the stale URL cursor but send the fresh
        // one in the header - the header must win, replaying only e3.
        const res = await app.request(
            `/api/events?all=true&lastEventId=${encodeURIComponent(oldCursor!)}`,
            { headers: { 'Last-Event-ID': freshCursor! } }
        )
        const frames = await collectFrames(res, 2)

        expect((frames[0]?.data.data as { resume?: string }).resume).toBe('ok')
        expect(frames[1]?.data.sessionId).toBe('e3')
    })

    it('releases the subscription when the client disconnects', async () => {
        const manager = new SSEManager(0, new VisibilityTracker())
        const app = buildApp(manager)

        const res = await openStream(app, '')
        const frames = await collectFrames(res, 1)
        expect(frames[0]?.data.type).toBe('connection-changed')

        // After abort the connection must be unsubscribed: broadcasting to a
        // dead stream would otherwise throw / leak.
        await new Promise((r) => setTimeout(r, 50))
        const subscriptionId = (frames[0]?.data.data as { subscriptionId?: string }).subscriptionId
        expect(subscriptionId).toBeTruthy()
        expect(manager.hasSubscription(subscriptionId!)).toBe(false)
    })

    it('sets X-Accel-Buffering: no on both plain and gzip-compressed SSE responses', async () => {
        const manager = new SSEManager(0, new VisibilityTracker())
        const app = buildApp(manager)

        const plain = await app.request('/api/events?all=true')
        expect(plain.headers.get('x-accel-buffering')).toBe('no')
        await collectFrames(plain, 1)

        const gzipped = await app.request('/api/events?all=true', {
            headers: { 'Accept-Encoding': 'gzip' }
        })
        expect(gzipped.headers.get('x-accel-buffering')).toBe('no')
        expect(gzipped.headers.get('content-encoding')).toBe('gzip')
        await gzipped.body?.cancel().catch(() => {})
    })

    it('parses summaryOnly=1 on /api/events to skip regular message-received payloads', async () => {
        const manager = new SSEManager(0, new VisibilityTracker())
        const app = buildApp(manager)

        const res = await openStream(app, '&summaryOnly=1')
        await new Promise((r) => setTimeout(r, 20))
        manager.broadcast({
            type: 'message-received',
            sessionId: 's1',
            namespace: 'ns-test',
            message: { id: 'm-regular', seq: 1, localId: null, content: { role: 'agent', content: { type: 'text', text: 'skip me' } }, createdAt: 1 }
        })
        manager.broadcast({
            type: 'message-received',
            sessionId: 's1',
            namespace: 'ns-test',
            message: { id: 'm-sched', seq: 2, localId: null, scheduledAt: 123456, content: { role: 'user', content: { type: 'text', text: 'scheduled' } }, createdAt: 2 }
        })
        manager.broadcast({ type: 'session-updated', sessionId: 's1', namespace: 'ns-test' })

        const frames = await collectFrames(res, 3)
        expect(frames[0]?.data.type).toBe('connection-changed')
        expect(frames[1]?.data.type).toBe('message-received')
        expect((frames[1]?.data.message as { id?: string }).id).toBe('m-sched')
        expect(frames[2]?.data.type).toBe('session-updated')
    })

    it('delivers stream-baseline and stream-delta only when streamDelta=1 is requested on /api/events', async () => {
        const manager = new SSEManager(0, new VisibilityTracker())
        manager.setActiveStreamBaselineProvider((ns, _sid, all) => {
            if (ns !== 'ns-test' || !all) return []
            return [{
                type: 'stream-baseline',
                namespace: 'ns-test',
                sessionId: 's1',
                streamId: 'st-live',
                kind: 'text',
                seq: 1,
                offset: 5,
                text: 'Hello'
            }]
        })
        const app = buildApp(manager)

        const deltaRes = await openStream(app, '&streamDelta=1&visibility=visible')
        await new Promise((r) => setTimeout(r, 20))
        manager.broadcast({
            type: 'stream-delta',
            namespace: 'ns-test',
            sessionId: 's1',
            streamId: 'st-live',
            kind: 'text',
            seq: 2,
            offset: 5,
            delta: ' world'
        })

        const deltaFrames = await collectFrames(deltaRes, 3)
        expect(deltaFrames[0]?.data.type).toBe('connection-changed')
        expect(deltaFrames[1]?.data).toMatchObject({
            type: 'stream-baseline',
            sessionId: 's1',
            streamId: 'st-live',
            offset: 5,
            text: 'Hello'
        })
        expect(deltaFrames[2]?.data).toMatchObject({
            type: 'stream-delta',
            sessionId: 's1',
            streamId: 'st-live',
            offset: 5,
            delta: ' world'
        })

        // Legacy client (no streamDelta=1) gets neither baseline nor stream-delta.
        const legacyRes = await openStream(app, '&visibility=visible')
        await new Promise((r) => setTimeout(r, 20))
        manager.broadcast({
            type: 'stream-delta',
            namespace: 'ns-test',
            sessionId: 's1',
            streamId: 'st-live',
            kind: 'text',
            seq: 3,
            offset: 11,
            delta: '!'
        })
        manager.broadcast({ type: 'session-updated', sessionId: 's1', namespace: 'ns-test' })

        const legacyFrames = await collectFrames(legacyRes, 2)
        expect(legacyFrames[0]?.data.type).toBe('connection-changed')
        expect(legacyFrames[1]?.data.type).toBe('session-updated')
    })
})
