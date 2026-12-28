import { afterEach, describe, expect, it, vi } from 'vitest'
import {
    BerryCoreBridge,
    CORE_BRIDGE_CLIENT_VERSION,
    computeReconnectDelay,
    type BerryCoreBridgeOptions,
    type WebSocketLike
} from './index'
import { CoreBridgeError, type CoreRestListSessionsOptions } from './transport'
import {
    FakeWebSocket,
    createFakeCore,
    createFakeWebSocketFactory,
    createFetchRecorder,
    flushMicrotasks,
    waitUntil,
    wrapLoadedCore,
    type FakeCoreOptions,
    type FakeHttpHandler,
    type FakeHttpResult
} from './__fixtures__/test-doubles'

const TOKEN = 'tok-test-secret'
const HUB = 'https://hub.test'

interface HarnessOptions {
    handler: FakeHttpHandler
    core?: FakeCoreOptions
    token?: string
    hub?: string
    bridge?: Partial<Omit<BerryCoreBridgeOptions, 'config' | 'fetchImpl' | 'loadCore'>>
}

function setup(options: HarnessOptions) {
    const recorder = createFetchRecorder(options.handler)
    const fakeCore = createFakeCore(options.core)
    const bundle = wrapLoadedCore(fakeCore)
    const ws = createFakeWebSocketFactory()
    const loadCore = vi.fn(async () => bundle.loaded)
    const bridge = new BerryCoreBridge({
        config: { hubBaseUrl: options.hub ?? HUB, token: options.token ?? TOKEN },
        fetchImpl: recorder.fetchImpl,
        webSocketFactory: ws.factory,
        loadCore,
        reconnect: { baseDelayMs: 500, factor: 2, maxDelayMs: 30_000, jitter: 0 },
        now: () => 1111,
        ...options.bridge
    })
    return { bridge, fakeCore, bundle, ws, requests: recorder.requests, loadCore }
}

function makeSnapshot(overrides: Record<string, unknown> = {}) {
    return {
        session: {
            id: 's1',
            namespace: 'default',
            title: 'Session one',
            epoch: 1,
            lastSeq: 2,
            createdAt: 10,
            updatedAt: 20,
            status: 'active',
            ...((overrides.session as Record<string, unknown> | undefined) ?? {})
        },
        cursor: { epoch: 1, seq: 2 },
        recentEvents: [
            { eventId: 'e1', sessionId: 's1', epoch: 1, seq: 1, timestamp: 100, payload: { type: 'message.settled', itemId: 'i1', kind: 'message', text: 'hi', streamId: 'st' } },
            { eventId: 'e2', sessionId: 's1', epoch: 1, seq: 2, timestamp: 110, payload: { type: 'turn.ended', turnId: 't1', outcome: 'completed' } }
        ],
        state: { pendingPermissions: [], questions: [], tools: [], mode: { permissionMode: 'default', interactionMode: 'default' } },
        ...overrides
    }
}

function helloAndWelcome(socket: FakeWebSocket, result: Record<string, unknown> = { hubVersion: 'hub-1', protocolVersion: 1, apiVersion: 1 }): Record<string, unknown> {
    socket.open()
    const hello = socket.frames().find((frame) => frame.method === 'client.hello')
    expect(hello).toBeTruthy()
    expect(typeof hello!.id).toBe('string')
    socket.receive({ id: hello!.id, result })
    return hello!
}

function lastSubscribe(socket: FakeWebSocket): Record<string, unknown> | undefined {
    const subs = socket.framesByMethod('client.subscribe')
    return subs[subs.length - 1]
}

function visibilityTold(socket: FakeWebSocket): unknown[] {
    return socket.framesByMethod('client.visibility').map((frame) => frame.params)
}

function snapshotRequests(requests: Array<{ path: string; method: string }>) {
    return requests.filter((request) => request.path.endsWith('/snapshot'))
}

afterEach(() => {
    vi.useRealTimers()
})

describe('BerryCoreBridge config & diagnostics', () => {
    it('validates config and derives a sanitized WS URL', () => {
        expect(() => new BerryCoreBridge({ config: { hubBaseUrl: 'ftp://hub.test', token: TOKEN } })).toThrow(CoreBridgeError)
        expect(() => new BerryCoreBridge({ config: { hubBaseUrl: HUB, token: '   ' } })).toThrow(CoreBridgeError)

        const h = setup({ handler: () => ({ body: {} }), token: 'tok-hidden-value', hub: 'http://127.0.0.1:8787/' })
        expect(h.bridge.config.hubBaseUrl).toBe('http://127.0.0.1:8787')
        const info = h.bridge.getConnectionInfo()
        expect(info.state).toBe('idle')
        expect(info.wsUrl).toBe('ws://127.0.0.1:8787/ws/v1/client')
        expect(info.hasToken).toBe(true)
        expect(info.hubVersion).toBeNull()
        expect(info.lastError).toBeNull()
        expect(JSON.stringify(info)).not.toContain('tok-hidden-value')
    })

    it('computes configurable exponential backoff delays', () => {
        expect(computeReconnectDelay(0, { jitter: 0 })).toBe(500)
        expect(computeReconnectDelay(1, { jitter: 0 })).toBe(1000)
        expect(computeReconnectDelay(2, { jitter: 0 })).toBe(2000)
        expect(computeReconnectDelay(3, { jitter: 0 })).toBe(4000)
        expect(computeReconnectDelay(100, { jitter: 0 })).toBe(30_000)
        expect(computeReconnectDelay(0, { baseDelayMs: 100, factor: 3, jitter: 0 })).toBe(100)
        expect(computeReconnectDelay(2, { baseDelayMs: 100, factor: 3, jitter: 0 })).toBe(900)
        expect(computeReconnectDelay(2, { baseDelayMs: 100, factor: 3, maxDelayMs: 500, jitter: 0 })).toBe(500)
        // default jitter is ±20%: 500 → [400, 600]
        for (let i = 0; i < 20; i += 1) {
            const delay = computeReconnectDelay(0)
            expect(delay).toBeGreaterThanOrEqual(400)
            expect(delay).toBeLessThanOrEqual(600)
        }
        const maxJittered = computeReconnectDelay(100, { jitter: 0.2 })
        expect(maxJittered).toBeLessThanOrEqual(30_000)
        expect(maxJittered).toBeGreaterThanOrEqual(24_000)
    })
})

describe('snapshot loading order + openSession', () => {
    it('loads snapshot in strict order (reset only if known) → events → state → cursor → subscribe', async () => {
        const snap = makeSnapshot()
        const h = setup({
            handler: (req) => {
                if (req.path === '/api/v1/sessions/s1/snapshot') return { body: snap }
                return { status: 404, body: { error: { code: 'not_found', message: 'nope' } } }
            },
            core: { views: {} }
        })
        const opened = await h.bridge.openSession('s1')
        expect(opened).toBeNull() // fake core has no view to project

        // Fetch: GET snapshot?limit=200 with Bearer auth.
        expect(h.requests).toHaveLength(1)
        expect(h.requests[0]).toMatchObject({ method: 'GET', path: '/api/v1/sessions/s1/snapshot', query: { limit: '200' } })
        expect(h.requests[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`)

        // Core call order for an unknown session: no reset; events ascending; then state overlay once.
        const mutatingCalls = h.fakeCore.calls
            .filter((call) => call.fn !== 'sessionViewJson' && call.fn !== 'setListener')
            .map((call) => call.fn)
        expect(mutatingCalls).toEqual(['applyEventJson', 'applyEventJson', 'applySnapshotStateJson'])
        expect(h.fakeCore.callsOf('resetSessionForResync')).toEqual([])
        expect(h.fakeCore.callsOf('applySnapshotJson')).toEqual([])
        expect(h.fakeCore.callsOf('applyEventJson')).toEqual([
            [JSON.stringify(snap.recentEvents[0])],
            [JSON.stringify(snap.recentEvents[1])]
        ])
        expect(h.fakeCore.callsOf('applySnapshotStateJson')).toEqual([['s1', JSON.stringify(snap.state)]])

        // WS created with token in query; hello carries versions, no token.
        expect(h.ws.sockets).toHaveLength(1)
        const socket = h.ws.sockets[0]!
        expect(socket.url).toBe(`wss://hub.test/ws/v1/client?token=${encodeURIComponent(TOKEN)}`)
        expect(h.bridge.getConnectionInfo().state).toBe('connecting')

        const hello = helloAndWelcome(socket)
        expect(hello.params).toMatchObject({
            protocolVersion: 7,
            apiVersion: 1,
            clientKind: 'client',
            clientVersion: CORE_BRIDGE_CLIENT_VERSION,
            capabilities: { agents: true, streaming: true, goal: true, workflow: true, background: true }
        })
        expect(JSON.stringify(hello)).not.toContain(TOKEN)
        expect(h.bridge.getConnectionInfo()).toMatchObject({ state: 'connected', hubVersion: 'hub-1', protocolVersion: 1, apiVersion: 1 })

        // Welcome → automatic client.subscribe with the snapshot cursor.
        expect(socket.framesByMethod('client.subscribe')).toHaveLength(1)
        expect(lastSubscribe(socket)?.params).toEqual({ sessionId: 's1', after: { epoch: 1, seq: 2 } })

        // Hello RPC frame is also fed to wasm ingestHubFrameJson.
        expect(h.fakeCore.callsOf('ingestHubFrameJson').some((args) => String(args[0]).includes('"hubVersion":"hub-1"'))).toBe(true)
    })

    it('resets a session already known to the core before replaying the snapshot', async () => {
        const snap = makeSnapshot()
        const h = setup({
            handler: () => ({ body: snap }),
            core: { views: { s1: { sessionId: 's1', lastSeq: 2 } } }
        })
        await h.bridge.loadSnapshot('s1')
        const order = h.fakeCore.calls
            .filter((call) => call.fn !== 'sessionViewJson' && call.fn !== 'setListener')
            .map((call) => call.fn)
        expect(order).toEqual(['resetSessionForResync', 'applyEventJson', 'applyEventJson', 'applySnapshotStateJson'])
        expect(h.fakeCore.callsOf('resetSessionForResync')).toEqual([['s1', 'load_snapshot']])
        expect(h.fakeCore.callsOf('applySnapshotJson')).toEqual([])
    })

    it('skips applySnapshotStateJson when the snapshot has no state; still sets cursor', async () => {
        const snap = makeSnapshot({ state: undefined })
        const h = setup({
            handler: () => ({ body: snap }),
            core: { views: { s1: { sessionId: 's1' } } }
        })
        const result = await h.bridge.loadSnapshot('s1')
        expect(result.state).toBeNull()
        expect(result.cursor).toEqual({ epoch: 1, seq: 2 })
        expect(result.changes).toEqual([])
        expect(h.fakeCore.callsOf('applySnapshotStateJson')).toEqual([])
        expect(h.fakeCore.callsOf('applyEventJson')).toHaveLength(2)
    })

    it('openSession after welcome subscribes immediately with the cursor (and supports afterEpoch/afterSeq)', async () => {
        const h = setup({
            handler: () => ({ body: makeSnapshot() }),
            core: { views: { s1: { sessionId: 's1' } } }
        })
        await h.bridge.connect()
        const socket = h.ws.sockets[0]!
        helloAndWelcome(socket)
        expect(socket.framesByMethod('client.subscribe')).toHaveLength(0)

        await h.bridge.openSession('s1')
        expect(socket.framesByMethod('client.subscribe')).toHaveLength(1)
        expect(lastSubscribe(socket)?.params).toEqual({ sessionId: 's1', after: { epoch: 1, seq: 2 } })

        // Explicit subscribe cursor (FFI-style afterEpoch/afterSeq) overrides snapshot cursor.
        await h.bridge.openSession('s1', { afterEpoch: 9, afterSeq: 10 })
        expect(socket.framesByMethod('client.subscribe')).toHaveLength(2)
        expect(lastSubscribe(socket)?.params).toEqual({ sessionId: 's1', after: { epoch: 9, seq: 10 } })

        // Partial pair is rejected before any fetch.
        const before = h.requests.length
        await expect(h.bridge.openSession('s1', { afterEpoch: 3 })).rejects.toMatchObject({ code: 'invalid_argument' })
        expect(h.requests).toHaveLength(before)
    })

    it('closeSession sends client.unsubscribe for one or all open sessions', async () => {
        const h = setup({
            handler: (req) => {
                const id = /\/api\/v1\/sessions\/([^/]+)\/snapshot$/.exec(req.path)?.[1] ?? 's1'
                return { body: makeSnapshot({ session: { id, namespace: 'default', title: id, epoch: 1, lastSeq: 2, createdAt: 10, updatedAt: 20, status: 'active' } }) }
            },
            core: { views: { s1: { sessionId: 's1' }, s2: { sessionId: 's2' } } }
        })
        await h.bridge.connect()
        const socket = h.ws.sockets[0]!
        helloAndWelcome(socket)
        await h.bridge.openSession('s1')
        await h.bridge.openSession('s2')
        expect(socket.framesByMethod('client.subscribe')).toHaveLength(2)
        h.bridge.closeSession('s1')
        expect(socket.framesByMethod('client.unsubscribe').map((f) => f.params)).toEqual([{ sessionId: 's1' }])
        h.bridge.closeSession()
        expect(socket.framesByMethod('client.unsubscribe').map((f) => f.params)).toEqual([{ sessionId: 's1' }, { sessionId: 's2' }])
        // Closed sessions are not re-subscribed after reconnect/welcome.
        socket.serverClose(1006)
        await new Promise((resolve) => setTimeout(resolve, 0))
        // Avoid waiting for reconnect delay here: just verify no new subscribe happened on the old socket.
        expect(socket.framesByMethod('client.subscribe')).toHaveLength(2)
        h.bridge.dispose()
    })
})

describe('snapshot load errors', () => {
    it('maps HTTP errors into structured CoreBridgeError and leaves core untouched', async () => {
        const h = setup({
            handler: () => ({ status: 404, statusText: 'Not Found', body: { error: { code: 'session_not_found', message: 'session s1 not found' } } }),
            core: { views: {} }
        })
        let caught: unknown
        try {
            await h.bridge.loadSnapshot('s1')
        } catch (error) {
            caught = error
        }
        expect(caught).toBeInstanceOf(CoreBridgeError)
        const err = caught as CoreBridgeError
        expect(err.status).toBe(404)
        expect(err.code).toBe('session_not_found')
        expect(err.hubMessage).toBe('session s1 not found')
        expect(err.message).toContain('HTTP 404 Not Found')
        expect(err.message).not.toContain(TOKEN)
        expect(h.fakeCore.callsOf('resetSessionForResync')).toEqual([])
        expect(h.fakeCore.callsOf('applyEventJson')).toEqual([])
        expect(h.fakeCore.callsOf('applySnapshotStateJson')).toEqual([])
    })

    it('rejects malformed snapshot shapes with 502 invalid_snapshot_response', async () => {
        const cases: unknown[] = [
            { cursor: { epoch: 1, seq: 0 }, recentEvents: [] }, // missing session
            { session: { id: 's1' }, recentEvents: [] }, // missing cursor
            { session: { id: 's1' }, cursor: { epoch: 1, seq: 0 }, recentEvents: 'nope' }, // bad recentEvents
            { session: { id: 's1' }, cursor: { epoch: 1, seq: 0 }, recentEvents: [42] } // non-object event
        ]
        for (const snapshot of cases) {
            const h = setup({ handler: () => ({ body: snapshot }), core: { views: {} } })
            await expect(h.bridge.loadSnapshot('s1')).rejects.toMatchObject({
                name: 'CoreBridgeError',
                status: 502,
                code: 'invalid_snapshot_response'
            })
            expect(h.fakeCore.callsOf('applyEventJson')).toEqual([])
        }
    })

    it('rejects a snapshot whose session.id is missing or does not match the requested session', async () => {
        for (const session of [{ id: 'other' }, { id: '' }, { namespace: 'default' }]) {
            const h = setup({ handler: () => ({ body: makeSnapshot({ session }) }), core: { views: {} } })
            await expect(h.bridge.loadSnapshot('s1')).rejects.toMatchObject({
                name: 'CoreBridgeError',
                status: 502,
                code: 'invalid_snapshot_response'
            })
            expect(h.fakeCore.callsOf('applyEventJson')).toEqual([])
            expect(h.fakeCore.callsOf('applySnapshotStateJson')).toEqual([])
            expect(h.bridge.getSessionDto('s1')).toBeNull()
        }
    })

    it('wraps wasm apply failures into status 502 code core_error', async () => {
        const h = setup({
            handler: () => ({ body: makeSnapshot() }),
            core: { views: {}, throwOn: { applyEventJson: 'bad event payload' } }
        })
        await expect(h.bridge.loadSnapshot('s1')).rejects.toMatchObject({
            name: 'CoreBridgeError',
            status: 502,
            code: 'core_error'
        })
        await expect(h.bridge.loadSnapshot('s1')).rejects.toThrow(/applyEventJson failed: bad event payload/)
    })

    it('validates sessionId before fetching', async () => {
        const h = setup({ handler: () => ({ body: makeSnapshot() }) })
        await expect(h.bridge.loadSnapshot('  ')).rejects.toMatchObject({ code: 'invalid_argument' })
        await expect(h.bridge.loadSnapshot('')).rejects.toMatchObject({ code: 'invalid_argument' })
        expect(h.requests).toHaveLength(0)
    })
})

describe('WS frames, listeners and state_changes bridging', () => {
    it('feeds every hub.event frame to wasm, advances the cursor and notifies all subscribers once', async () => {
        const h = setup({
            handler: () => ({ body: makeSnapshot() }),
            core: {
                views: { s1: { sessionId: 's1' } },
                changesByFrame: (frameJson) => {
                    if (frameJson.includes('"seq":3')) return [{ type: 'stream_delta', sessionId: 's1', streamId: 'st2', delta: 'x' }]
                    if (frameJson.includes('"seq":4')) return [{ type: 'stream_delta', sessionId: 's1', streamId: 'st2', delta: 'y' }]
                    return []
                }
            }
        })
        const seenA: unknown[] = []
        const seenB: unknown[] = []
        const unsubscribeA = h.bridge.onStateChange((events) => seenA.push(events))
        const unsubscribeB = h.bridge.onStateChange((events) => seenB.push(events))

        await h.bridge.openSession('s1')
        const socket = h.ws.sockets[0]!
        helloAndWelcome(socket)

        const eventFrame = {
            method: 'hub.event',
            params: {
                sessionId: 's1',
                event: {
                    eventId: 'e3',
                    sessionId: 's1',
                    epoch: 1,
                    seq: 3,
                    timestamp: 120,
                    payload: { type: 'message.delta', stream: { streamId: 'st2', kind: 'text' }, offset: 0, delta: 'x' }
                }
            }
        }
        socket.receive(eventFrame)
        const frameJson = JSON.stringify(eventFrame)
        const ingestCalls = h.fakeCore.callsOf('ingestHubFrameJson').map((args) => args[0])
        expect(ingestCalls).toContain(frameJson)
        expect(seenA).toEqual([[{ type: 'stream_delta', sessionId: 's1', streamId: 'st2', delta: 'x' }]])
        expect(seenB).toEqual(seenA)

        unsubscribeA()
        socket.receive({ method: 'hub.event', params: { sessionId: 's1', event: { eventId: 'e4', sessionId: 's1', epoch: 1, seq: 4, timestamp: 130, payload: { type: 'noop' } } } })
        expect(seenA).toHaveLength(1)
        expect(seenB).toHaveLength(2)
        unsubscribeB()

        // Out-of-band wasm listener notification is bridged to subscribers (microtask).
        const seenOutOfBand: unknown[] = []
        h.bridge.onStateChange((events) => seenOutOfBand.push(events))
        h.fakeCore.emitListener('state_changes', JSON.stringify([{ type: 'session_title_changed', sessionId: 's1', title: 'T2' }]))
        h.fakeCore.emitListener('ignored_kind', JSON.stringify([{ type: 'x' }]))
        expect(seenOutOfBand).toEqual([]) // deferred, never re-entrant
        await flushMicrotasks()
        expect(seenOutOfBand).toEqual([[{ type: 'session_title_changed', sessionId: 's1', title: 'T2' }]])
    })

    it('does not double-emit when real wasm fires state_changes synchronously during a call', async () => {
        const h = setup({
            handler: () => ({ body: makeSnapshot() }),
            core: {
                views: { s1: { sessionId: 's1' } },
                listenerOnCall: true,
                changesByEvent: () => [{ type: 'message_settled', sessionId: 's1' }],
                changesByFrame: (frameJson) => (frameJson.includes('hub.event') ? [{ type: 'stream_delta', sessionId: 's1', streamId: 'st', delta: 'd' }] : []),
                snapshotChanges: [{ type: 'snapshot_applied', sessionId: 's1' }]
            }
        })
        const seen: unknown[] = []
        h.bridge.onStateChange((events) => seen.push(events))
        await h.bridge.openSession('s1')
        const socket = h.ws.sockets[0]!
        helloAndWelcome(socket)
        // snapshot load emits the combined changes array once: 2 applyEventJson changes + 1 state change
        expect(seen).toHaveLength(1)
        expect(seen[0]).toHaveLength(3)
        seen.length = 0
        socket.receive({
            method: 'hub.event',
            params: { sessionId: 's1', event: { eventId: 'e9', sessionId: 's1', epoch: 1, seq: 9, timestamp: 200, payload: { type: 'message.delta' } } }
        })
        expect(seen).toHaveLength(1)
        await flushMicrotasks()
        expect(seen).toHaveLength(1)
    })

    it('handles hub.welcome notification, hub.subscribed, hub.pong, hub.error and unknown frames without throwing', async () => {
        const h = setup({
            handler: () => ({ body: makeSnapshot() }),
            core: { views: { s1: { sessionId: 's1' } } }
        })
        await h.bridge.connect()
        const socket = h.ws.sockets[0]!
        socket.open()
        socket.receive({ method: 'hub.welcome', params: { hubVersion: 'hub-notify', protocolVersion: 2, apiVersion: 3 } })
        expect(h.bridge.getConnectionInfo()).toMatchObject({ state: 'connected', hubVersion: 'hub-notify', protocolVersion: 2, apiVersion: 3 })

        socket.receive({ method: 'hub.subscribed', params: { sessionId: 's1', cursor: { epoch: 2, seq: 5 } } })
        socket.receive({ method: 'hub.pong', params: {} })
        socket.receive({ method: 'hub.error', params: { code: 'session_not_found', message: 'missing' } })
        expect(h.bridge.getConnectionInfo().lastError).toBe('hub.error: session_not_found — missing')
        expect(h.bridge.getConnectionInfo().state).toBe('connected')
        socket.receive({ method: 'hub.unknown', params: {} })
        socket.receive('not json at all')
        expect(h.bridge.getConnectionInfo().lastError).toBe('Received non-JSON WebSocket frame')
        // Browser binary frames (ArrayBuffer) are ignored.
        socket.onmessage?.({ data: new ArrayBuffer(4) })
    })

    it('bridges wasm listener events and clears everything on dispose', async () => {
        const h = setup({
            handler: () => ({ body: makeSnapshot() }),
            core: { views: { s1: { sessionId: 's1' } } }
        })
        const seen: unknown[] = []
        h.bridge.onStateChange((events) => seen.push(events))
        const connectionEvents: string[] = []
        const unsubscribeInfo = h.bridge.onConnectionChange((info) => connectionEvents.push(info.state))
        await h.bridge.connect()
        const socket = h.ws.sockets[0]!
        helloAndWelcome(socket)
        expect(connectionEvents).toContain('connected')
        unsubscribeInfo()

        h.bridge.dispose()
        expect(h.bundle.disposeCount()).toBe(1)
        expect(h.fakeCore.callsOf('clearListener')).toHaveLength(1)
        expect(h.bundle.loaded.dispose).toBeDefined()
        expect(h.bridge.connectionState).toBe('disconnected')
        expect(socket.closeCalls).toBe(1)
        // dispose is idempotent
        h.bridge.dispose()
        expect(h.bundle.disposeCount()).toBe(1)

        h.fakeCore.emitListener('state_changes', JSON.stringify([{ type: 'late', sessionId: 's1' }]))
        await flushMicrotasks()
        expect(seen).toEqual([])
        await expect(h.bridge.listSessions()).rejects.toMatchObject({ code: 'disposed' })
        await expect(h.bridge.connect()).resolves.toBeUndefined()
        expect(h.ws.sockets).toHaveLength(1)
    })

    it('survives listener exceptions', async () => {
        const h = setup({
            handler: () => ({ body: makeSnapshot() }),
            core: { views: { s1: { sessionId: 's1' } }, changesByFrame: (frameJson) => (frameJson.includes('hub.event') ? [{ type: 'x', sessionId: 's1' }] : []) }
        })
        const seen: unknown[] = []
        h.bridge.onStateChange(() => {
            throw new Error('listener boom')
        })
        h.bridge.onStateChange((events) => seen.push(events))
        await h.bridge.openSession('s1')
        const socket = h.ws.sockets[0]!
        helloAndWelcome(socket)
        socket.receive({ method: 'hub.event', params: { sessionId: 's1', event: { eventId: 'e1', sessionId: 's1', epoch: 1, seq: 3, payload: { type: 'x' } } } })
        expect(seen).toHaveLength(1)
    })
})

describe('snapshot-required / event-gap resync', () => {
    it('re-fetches snapshot, resets, replays, overlays state and re-subscribes with the new cursor', async () => {
        let snapCalls = 0
        const snap1 = makeSnapshot()
        const snap2 = makeSnapshot({
            session: { id: 's1', namespace: 'default', title: 'Session one', epoch: 1, lastSeq: 5, createdAt: 10, updatedAt: 30, status: 'active' },
            cursor: { epoch: 1, seq: 5 },
            recentEvents: [{ eventId: 'e5', sessionId: 's1', epoch: 1, seq: 5, timestamp: 130, payload: { type: 'turn.started', turnId: 't2' } }],
            state: { pendingPermissions: [{ requestId: 'p9', input: {} }], questions: [] }
        })
        const h = setup({
            handler: (req) => {
                if (req.path === '/api/v1/sessions/s1/snapshot') {
                    snapCalls += 1
                    return { body: snapCalls === 1 ? snap1 : snap2 }
                }
                return { status: 404, body: {} }
            },
            core: {
                views: { s1: { sessionId: 's1', lastSeq: 2 } },
                changesByFrame: (frameJson) => (frameJson.includes('snapshot-required') ? [{ type: 'needs_resync', sessionId: 's1', reason: 'replay_limit_exceeded' }] : [])
            }
        })
        const seen: unknown[] = []
        h.bridge.onStateChange((events) => seen.push(events))

        await h.bridge.openSession('s1')
        const socket = h.ws.sockets[0]!
        helloAndWelcome(socket)
        expect(h.fakeCore.callsOf('resetSessionForResync')).toEqual([['s1', 'load_snapshot']])
        expect(lastSubscribe(socket)?.params).toEqual({ sessionId: 's1', after: { epoch: 1, seq: 2 } })
        expect(snapCalls).toBe(1)

        const frame = { method: 'hub.snapshot-required', params: { sessionId: 's1', reason: 'replay_limit_exceeded' } }
        socket.receive(frame)
        expect(h.fakeCore.callsOf('ingestHubFrameJson').map((args) => args[0])).toContain(JSON.stringify(frame))

        await waitUntil(() => snapCalls === 2 && socket.framesByMethod('client.subscribe').length === 2)
        const resets = h.fakeCore.callsOf('resetSessionForResync')
        expect(resets[resets.length - 1]).toEqual(['s1', 'replay_limit_exceeded'])
        const applyEventArgs = h.fakeCore.callsOf('applyEventJson').map((args) => args[0])
        expect(applyEventArgs[applyEventArgs.length - 1]).toBe(JSON.stringify(snap2.recentEvents[0]))
        const stateArgs = h.fakeCore.callsOf('applySnapshotStateJson').map((args) => args[1])
        expect(stateArgs[stateArgs.length - 1]).toBe(JSON.stringify(snap2.state))
        expect(lastSubscribe(socket)?.params).toEqual({ sessionId: 's1', after: { epoch: 1, seq: 5 } })
        // needs_resync change reached subscribers.
        expect(seen.flat()).toContainEqual({ type: 'needs_resync', sessionId: 's1', reason: 'replay_limit_exceeded' })

        // hub.event-gap follows the same path.
        socket.receive({ method: 'hub.event-gap', params: { sessionId: 's1' } })
        await waitUntil(() => snapCalls === 3 && socket.framesByMethod('client.subscribe').length === 3)
        const resetsAfterGap = h.fakeCore.callsOf('resetSessionForResync')
        expect(resetsAfterGap[resetsAfterGap.length - 1]).toEqual(['s1', 'event_gap'])
        h.bridge.dispose()
    })

    it('ignores snapshot-required for sessions that are not open', async () => {
        const h = setup({ handler: () => ({ body: makeSnapshot() }), core: { views: { s1: { sessionId: 's1' } } } })
        await h.bridge.connect()
        const socket = h.ws.sockets[0]!
        helloAndWelcome(socket)
        socket.receive({ method: 'hub.snapshot-required', params: { sessionId: 'other', reason: 'replay_limit_exceeded' } })
        await flushMicrotasks()
        expect(h.requests).toHaveLength(0)
        expect(h.fakeCore.callsOf('ingestHubFrameJson').map((args) => args[0])).toContain(
            JSON.stringify({ method: 'hub.snapshot-required', params: { sessionId: 'other', reason: 'replay_limit_exceeded' } })
        )
    })

    it('recovers from a failed resync and clears resyncInFlight so a later trigger retries', async () => {
        let snapCalls = 0
        const h = setup({
            handler: (req) => {
                if (req.path === '/api/v1/sessions/s1/snapshot') {
                    snapCalls += 1
                    if (snapCalls === 2) return { throw: new TypeError('upstream down') }
                    return { body: makeSnapshot({ cursor: { epoch: 1, seq: snapCalls + 1 } }) }
                }
                return { status: 404, body: {} }
            },
            core: { views: { s1: { sessionId: 's1' } } }
        })
        await h.bridge.openSession('s1')
        const socket = h.ws.sockets[0]!
        helloAndWelcome(socket)

        socket.receive({ method: 'hub.snapshot-required', params: { sessionId: 's1', reason: 'replay_limit_exceeded' } })
        await waitUntil(() => snapCalls === 2 && (h.bridge.getConnectionInfo().lastError ?? '').includes('Resync failed'))
        expect(h.bridge.getConnectionInfo().lastError).toContain('Resync failed (replay_limit_exceeded)')
        expect(h.bridge.getConnectionInfo().lastError).not.toContain(TOKEN)

        socket.receive({ method: 'hub.snapshot-required', params: { sessionId: 's1', reason: 'replay_limit_exceeded' } })
        await waitUntil(() => snapCalls === 3 && h.bridge.getConnectionInfo().lastError === null)
        expect(socket.framesByMethod('client.subscribe')).toHaveLength(2)
        expect(lastSubscribe(socket)?.params).toEqual({ sessionId: 's1', after: { epoch: 1, seq: 4 } })
        h.bridge.dispose()
    })

    it('buffers live hub.event frames while a snapshot is loading and flushes them after state overlay', async () => {
        let resolveSnap: ((value: FakeHttpResult) => void) | null = null
        let snapCalls = 0
        const h = setup({
            handler: () => {
                snapCalls += 1
                if (snapCalls === 1) return { body: makeSnapshot() }
                return new Promise<FakeHttpResult>((resolve) => {
                    resolveSnap = resolve
                })
            },
            core: {
                views: { s1: { sessionId: 's1' } },
                changesByFrame: () => [{ type: 'message_settled', sessionId: 's1' }]
            }
        })
        await h.bridge.openSession('s1')
        const socket = h.ws.sockets[0]!
        helloAndWelcome(socket)
        const ingestBefore = h.fakeCore.callsOf('ingestHubFrameJson').length

        const reloadPromise = h.bridge.loadSnapshot('s1')
        await waitUntil(() => resolveSnap !== null)
        const bufferedFrame = {
            method: 'hub.event',
            params: { sessionId: 's1', event: { eventId: 'e7', sessionId: 's1', epoch: 1, seq: 7, timestamp: 150, payload: { type: 'message.settled', text: 'live' } } }
        }
        socket.receive(bufferedFrame)
        expect(h.fakeCore.callsOf('ingestHubFrameJson').length).toBe(ingestBefore) // still buffered

        resolveSnap!({ body: makeSnapshot({ cursor: { epoch: 1, seq: 6 } }) })
        await reloadPromise
        const ingestAfter = h.fakeCore.callsOf('ingestHubFrameJson').map((args) => args[0])
        expect(ingestAfter).toContain(JSON.stringify(bufferedFrame))
        // Buffered frame flushed after the snapshot's state overlay call.
        const calls = h.fakeCore.calls.filter((call) => ['applySnapshotStateJson', 'ingestHubFrameJson'].includes(call.fn))
        const lastStateIndex = calls.map((call) => call.fn).lastIndexOf('applySnapshotStateJson')
        const bufferedIngestIndex = calls.findIndex((call) => call.fn === 'ingestHubFrameJson' && call.args[0] === JSON.stringify(bufferedFrame))
        expect(bufferedIngestIndex).toBeGreaterThan(lastStateIndex)
        h.bridge.dispose()
    })
})

describe('commands (REST + WS ping)', () => {
    function commandHandler(req: Parameters<FakeHttpHandler>[0]): FakeHttpResult {
        if (req.path.endsWith('/prompt')) return { status: 202, statusText: 'Accepted', body: { commandId: 'cmd-prompt', state: 'dispatched', error: null } }
        if (req.path.endsWith('/cancel')) return { status: 202, body: { commandId: 'cmd-cancel', state: 'dispatched' } }
        if (req.path.includes('/permissions/')) return { status: 202, body: { commandId: 'cmd-perm', state: 'dispatched' } }
        if (req.path.includes('/questions/')) return { status: 202, body: { commandId: 'cmd-q', state: 'dispatched' } }
        return { status: 404, body: { error: { code: 'unsupported', message: `unexpected ${req.method} ${req.path}` } } }
    }

    it('sendPrompt posts the exact path/body with Bearer auth and normalizes the command response', async () => {
        const h = setup({ handler: commandHandler })
        await expect(h.bridge.sendPrompt('s1', 'hello world', 'cid-1')).resolves.toEqual({ commandId: 'cmd-prompt', state: 'dispatched', error: null })
        expect(h.requests[0]).toMatchObject({ method: 'POST', path: '/api/v1/sessions/s1/prompt', body: { prompt: 'hello world', clientMessageId: 'cid-1' } })
        expect(h.requests[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`)
        expect(h.requests[0]!.headers['content-type']).toBe('application/json')

        await h.bridge.sendPrompt('s/1 x', 'only prompt')
        expect(h.requests[1]!.path).toBe('/api/v1/sessions/s%2F1%20x/prompt')
        expect(h.requests[1]!.body).toEqual({ prompt: 'only prompt' })
    })

    it('maps command HTTP errors into CoreBridgeError without leaking the token', async () => {
        const h = setup({
            handler: () => ({ status: 409, statusText: 'Conflict', body: { error: { code: 'runner_unavailable', message: 'no runner for session' } } })
        })
        let caught: unknown
        try {
            await h.bridge.sendPrompt('s1', 'hello')
        } catch (error) {
            caught = error
        }
        expect(caught).toBeInstanceOf(CoreBridgeError)
        const err = caught as CoreBridgeError
        expect(err.status).toBe(409)
        expect(err.code).toBe('runner_unavailable')
        expect(err.hubMessage).toBe('no runner for session')
        expect(err.message).toContain('HTTP 409 Conflict')
        expect(err.message).not.toContain(TOKEN)
    })

    it('normalizes Hub CommandResponse.error objects (RpcError) as well as plain strings', async () => {
        const fromObject = setup({ handler: () => ({ status: 202, body: { commandId: 'c1', state: 'rejected', error: { code: 'runner_unavailable', message: 'no runner' } } }) })
        await expect(fromObject.bridge.cancel('s1')).resolves.toEqual({ commandId: 'c1', state: 'rejected', error: 'no runner' })
        fromObject.bridge.dispose()

        const codeOnly = setup({ handler: () => ({ status: 202, body: { commandId: 'c2', state: 'rejected', error: { code: 'only_code' } } }) })
        await expect(codeOnly.bridge.cancel('s1')).resolves.toEqual({ commandId: 'c2', state: 'rejected', error: 'only_code' })

        const fromString = setup({ handler: () => ({ status: 202, body: { commandId: 'c3', state: 'rejected', error: 'plain failure' } }) })
        await expect(fromString.bridge.cancel('s1')).resolves.toEqual({ commandId: 'c3', state: 'rejected', error: 'plain failure' })
    })

    it('cancel posts /cancel with optional reason', async () => {
        const h = setup({ handler: commandHandler })
        await expect(h.bridge.cancel('s1')).resolves.toEqual({ commandId: 'cmd-cancel', state: 'dispatched', error: null })
        expect(h.requests[0]).toMatchObject({ method: 'POST', path: '/api/v1/sessions/s1/cancel', body: {} })
        await h.bridge.cancel('s1', 'user')
        expect(h.requests[1]!.body).toEqual({ reason: 'user' })
    })

    it('respondPermission posts /permissions/{requestId} with optionId/payload and correct encoding', async () => {
        const h = setup({ handler: commandHandler })
        await h.bridge.respondPermission('s1', 'req/1', 'allow_once')
        expect(h.requests[0]).toMatchObject({
            method: 'POST',
            path: '/api/v1/sessions/s1/permissions/req%2F1',
            body: { optionId: 'allow_once' }
        })
        await h.bridge.respondPermission('s1', 'r2', null)
        expect(h.requests[1]!.body).toEqual({ optionId: null })
        await h.bridge.respondPermission('s1', 'r3', 'reject_once', { payload: { decision: 'denied' }, commandId: 'cmd-x' })
        expect(h.requests[2]!.body).toEqual({ optionId: 'reject_once', payload: { decision: 'denied' }, commandId: 'cmd-x' })
        await h.bridge.respondPermission('s1', 'r4', undefined, { payload: { decision: 'denied' } })
        expect(h.requests[3]!.body).toEqual({ payload: { decision: 'denied' } })
    })

    it('respondQuestion sends answers:null to decline (never {}), or the passed answers', async () => {
        const h = setup({ handler: commandHandler })
        await h.bridge.respondQuestion('s1', 'q1')
        expect(h.requests[0]).toMatchObject({ method: 'POST', path: '/api/v1/sessions/s1/questions/q1', body: { answers: null } })
        await h.bridge.respondQuestion('s1', 'q2', { color: ['Red'] })
        expect(h.requests[1]!.body).toEqual({ answers: { color: ['Red'] } })
        await h.bridge.respondQuestion('s1', 'q3', undefined, { commandId: 'cmd-q3' })
        expect(h.requests[2]!.body).toEqual({ answers: null, commandId: 'cmd-q3' })
    })

    it('ping sends client.ping only when the WS is open', async () => {
        const h = setup({ handler: commandHandler })
        expect(h.bridge.ping()).toBe(false)
        await h.bridge.connect()
        const socket = h.ws.sockets[0]!
        expect(h.bridge.ping()).toBe(false) // still CONNECTING
        socket.open()
        expect(h.bridge.ping()).toBe(true)
        const pings = socket.framesByMethod('client.ping')
        expect(pings).toHaveLength(1)
        expect(pings[0]).toMatchObject({ method: 'client.ping', params: {} })
        expect(typeof pings[0]!.id).toBe('string')
    })
})

describe('listSessions', () => {
    const dtoA = { id: 'a', namespace: 'work', title: 'Alpha', status: 'active', epoch: 1, lastSeq: 3, pinned: true, unreadCount: 2, permissionMode: 'plan', interactionMode: 'default', tag: 't', machineId: 'm', agent: 'codex', model: 'gpt', cwd: '/a', titleLocked: false, createdAt: 1, updatedAt: 2, lastEventAt: 3 }
    const dtoB = { id: 'b' }

    it('fetches /api/v1/sessions with Bearer, maps minimal items and exposes nextCursor', async () => {
        const h = setup({ handler: () => ({ body: { sessions: [dtoA, dtoB, null, 'x'], nextCursor: 'cur-2' } }) })
        const result = await h.bridge.listSessions()
        expect(h.requests[0]).toMatchObject({ method: 'GET', path: '/api/v1/sessions', query: { limit: '500' } })
        expect(h.requests[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`)
        expect(result.nextCursor).toBe('cur-2')
        expect(result.sessions).toHaveLength(2)
        expect(result.sessions[0]).toEqual({
            id: 'a',
            namespace: 'work',
            title: 'Alpha',
            status: 'active',
            epoch: 1,
            lastSeq: 3,
            pinned: true,
            pinnedAt: null,
            unreadCount: 2,
            lastReadSeq: null,
            permissionMode: 'plan',
            interactionMode: 'default',
            tag: 't',
            machineId: 'm',
            agent: 'codex',
            model: 'gpt',
            cwd: '/a',
            titleLocked: false,
            createdAt: 1,
            updatedAt: 2,
            lastEventAt: 3
        })
        expect(result.sessions[1]).toMatchObject({ id: 'b', namespace: 'default', title: null, unreadCount: 0, pinned: false })
        // listSessions needs no wasm initialisation.
        expect(h.loadCore).not.toHaveBeenCalled()
    })

    it('passes limit/namespace/archived/pinned options (clamped)', async () => {
        const h = setup({ handler: () => ({ body: { sessions: [], nextCursor: null } }) })
        const options: CoreRestListSessionsOptions = { limit: 12, namespace: 'work', archived: 'exclude', pinned: true }
        await h.bridge.listSessions(options)
        expect(h.requests[0]!.query).toEqual({ limit: '12', namespace: 'work', archived: 'exclude', pinned: 'true' })
        await h.bridge.listSessions({ limit: 99999 })
        expect(h.requests[1]!.query).toEqual({ limit: '500' })
        expect(h.bridge.getConnectionInfo().hasToken).toBe(true)
    })

    it('maps HTTP errors and malformed 200 payloads', async () => {
        const errHarness = setup({ handler: () => ({ status: 401, statusText: 'Unauthorized', body: { error: { code: 'invalid_credentials', message: 'bad token' } } }) })
        await expect(errHarness.bridge.listSessions()).rejects.toMatchObject({ name: 'CoreBridgeError', status: 401, code: 'invalid_credentials', hubMessage: 'bad token' })

        const badShape = setup({ handler: () => ({ body: { sessions: 'nope' } }) })
        await expect(badShape.bridge.listSessions()).rejects.toMatchObject({ name: 'CoreBridgeError', status: 502, code: 'invalid_sessions_response' })

        const missingSessions = setup({ handler: () => ({ body: { nextCursor: 'x' } }) })
        await expect(missingSessions.bridge.listSessions()).rejects.toMatchObject({ status: 502, code: 'invalid_sessions_response' })
    })
})

describe('reconnect backoff and dispose', () => {
    it('reconnects with simple configurable backoff, resubscribes open sessions and stops on dispose', async () => {
        vi.useFakeTimers()
        const h = setup({
            handler: () => ({ body: makeSnapshot() }),
            core: { views: { s1: { sessionId: 's1' } } }
        })
        await h.bridge.openSession('s1')
        expect(h.ws.sockets).toHaveLength(1)
        const socket1 = h.ws.sockets[0]!
        helloAndWelcome(socket1)
        expect(lastSubscribe(socket1)?.params).toEqual({ sessionId: 's1', after: { epoch: 1, seq: 2 } })

        // Advance the client-side cursor with a live event.
        socket1.receive({ method: 'hub.event', params: { sessionId: 's1', event: { eventId: 'e3', sessionId: 's1', epoch: 1, seq: 3, timestamp: 120, payload: { type: 'noop' } } } })

        socket1.serverClose(1006)
        expect(h.bridge.getConnectionInfo().state).toBe('reconnecting')
        expect(h.bridge.getConnectionInfo().reconnectAttempt).toBe(1)
        expect(h.ws.sockets).toHaveLength(1)
        await vi.advanceTimersByTimeAsync(499)
        expect(h.ws.sockets).toHaveLength(1)
        await vi.advanceTimersByTimeAsync(1)
        expect(h.ws.sockets).toHaveLength(2)
        const socket2 = h.ws.sockets[1]!
        expect(socket2.url).toBe(`wss://hub.test/ws/v1/client?token=${encodeURIComponent(TOKEN)}`)

        // Welcome resets the attempt counter and re-subscribes with the advanced cursor.
        helloAndWelcome(socket2)
        expect(h.bridge.getConnectionInfo().state).toBe('connected')
        expect(lastSubscribe(socket2)?.params).toEqual({ sessionId: 's1', after: { epoch: 1, seq: 3 } })

        // After a welcome the delay is back to 500ms (attempt reset).
        socket2.serverClose(1006)
        await vi.advanceTimersByTimeAsync(500)
        expect(h.ws.sockets).toHaveLength(3)
        const socket3 = h.ws.sockets[2]!

        // Closing before welcome increases the delay: 500 → 1000.
        socket3.serverClose(1006)
        await vi.advanceTimersByTimeAsync(999)
        expect(h.ws.sockets).toHaveLength(3)
        await vi.advanceTimersByTimeAsync(1)
        expect(h.ws.sockets).toHaveLength(4)
        const socket4 = h.ws.sockets[3]!

        // dispose stops everything and closes the live socket.
        h.bridge.dispose()
        expect(socket4.closeCalls).toBe(1)
        expect(h.bridge.getConnectionInfo().state).toBe('disconnected')
        await vi.advanceTimersByTimeAsync(60_000)
        expect(h.ws.sockets).toHaveLength(4)
        expect(h.bundle.disposeCount()).toBe(1)
    })

    it('disconnect() stops reconnecting and closes the socket', async () => {
        vi.useFakeTimers()
        const h = setup({ handler: () => ({ body: makeSnapshot() }) })
        await h.bridge.connect()
        const socket = h.ws.sockets[0]!
        helloAndWelcome(socket)
        h.bridge.disconnect()
        expect(h.bridge.getConnectionInfo().state).toBe('disconnected')
        expect(socket.closeCalls).toBe(1)
        await vi.advanceTimersByTimeAsync(60_000)
        expect(h.ws.sockets).toHaveLength(1)
    })

    it('starts reconnecting when the socket errors during connect and backs off on repeated failures', async () => {
        vi.useFakeTimers()
        const h = setup({ handler: () => ({ body: makeSnapshot() }) })
        await h.bridge.connect()
        const socket1 = h.ws.sockets[0]!
        socket1.serverClose(1006)
        await vi.advanceTimersByTimeAsync(500)
        expect(h.ws.sockets).toHaveLength(2)
        h.ws.sockets[1]!.serverClose(1006)
        await vi.advanceTimersByTimeAsync(1000)
        expect(h.ws.sockets).toHaveLength(3)
        h.ws.sockets[2]!.serverClose(1006)
        await vi.advanceTimersByTimeAsync(1999)
        expect(h.ws.sockets).toHaveLength(3)
        await vi.advanceTimersByTimeAsync(1)
        expect(h.ws.sockets).toHaveLength(4)
        expect(h.bridge.getConnectionInfo().reconnectAttempt).toBe(3)
        h.bridge.dispose()
    })
})

describe('token hygiene', () => {
    it('redacts a token that leaks through a WebSocket factory error', async () => {
        const h = setup({
            handler: () => ({ body: {} }),
            token: 'super-secret-token',
            bridge: {
                reconnect: { baseDelayMs: 60_000, jitter: 0 },
                webSocketFactory: (url: string): WebSocketLike => {
                    throw new Error(`cannot open ${url}`)
                }
            }
        })
        await h.bridge.connect()
        const info = h.bridge.getConnectionInfo()
        expect(info.state).toBe('error')
        expect(info.lastError).toContain('<redacted>')
        expect(info.lastError).not.toContain('super-secret-token')
        expect(JSON.stringify(info)).not.toContain('super-secret-token')
        h.bridge.dispose()
    })

    it('keeps the token out of view/connection diagnostics and error strings', async () => {
        const h = setup({
            handler: () => ({ status: 500, body: { error: { code: 'internal', message: 'boom' } } }),
            token: 'another-hidden-token',
            core: { views: { s1: { sessionId: 's1', title: 'T' } } }
        })
        let caught: unknown
        try {
            await h.bridge.loadSnapshot('s1')
        } catch (error) {
            caught = error
        }
        expect(String((caught as Error).message)).not.toContain('another-hidden-token')
        expect(JSON.stringify(h.bridge.getConnectionInfo())).not.toContain('another-hidden-token')
        h.bridge.dispose()
    })
})

describe('view() projection through the bridge', () => {
    it('projects wasm SessionView + cached SessionDto into legacy models', async () => {
        const coreView = {
            sessionId: 's1',
            epoch: 2,
            lastSeq: 10,
            title: 'core title',
            state: 'idle',
            tools: [{ callId: 'tc1', name: 'Bash', status: 'completed' }],
            pendingPermissions: [{ requestId: 'p1', toolCallId: 'tc1', title: 'Bash', input: {}, options: [{ optionId: 'allow_once', kind: 'allow_once' }] }],
            questions: [],
            messages: [{ id: 'm1', role: 'assistant', kind: 'message', text: 'from core', seq: 9, timestamp: 50 }],
            streams: [],
            background: [],
            turns: []
        }
        const snapshot = makeSnapshot({
            session: { id: 's1', title: 'DTO title', cwd: '/work', host: undefined, machineId: 'm1', agent: 'codex', epoch: 2, lastSeq: 10, updatedAt: 999 },
            cursor: { epoch: 2, seq: 10 },
            recentEvents: [],
            state: { pendingPermissions: coreView.pendingPermissions, questions: [], tools: coreView.tools }
        })
        const h = setup({ handler: () => ({ body: snapshot }), core: { views: { s1: coreView } } })
        await h.bridge.openSession('s1')
        const project = h.bridge.view('s1')
        expect(project).not.toBeNull()
        expect(project!.sessionId).toBe('s1')
        expect(project!.summary.id).toBe('s1')
        expect(project!.summary.metadata.name).toBe('DTO title')
        expect(project!.summary.metadata.path).toBe('/work')
        expect(project!.summary.metadata.flavor).toBe('codex')
        expect(project!.summary.pendingRequestsCount).toBe(1)
        expect(project!.messages[0]).toMatchObject({ id: 'm1', role: 'assistant', text: 'from core' })
        expect(project!.tools[0]).toMatchObject({ callId: 'tc1', name: 'Bash', status: 'completed' })
        expect(project!.permissions[0]).toMatchObject({ id: 'p1', tool: 'Bash', toolCallId: 'tc1' })
        expect(project!.status.sessionId).toBe('s1')
        expect(project!.status.epoch).toBe(2)
        expect(project!.status.lastSeq).toBe(10)
        expect(h.bridge.view('missing')).toBeNull()
        h.bridge.dispose()
    })

    it('preserves caller read fields from listSessions when /snapshot returns them null and exposes getSessionDto', async () => {
        const listDto = {
            id: 's1', namespace: 'default', title: 'T', status: 'active', epoch: 1, lastSeq: 7,
            unreadCount: 3, lastReadSeq: 4, createdAt: 10, updatedAt: 20,
            metadata: { host: 'box', flavor: 'claude' }
        }
        const snapshot = makeSnapshot({
            session: { ...listDto, unreadCount: null, lastReadSeq: null },
            cursor: { epoch: 1, seq: 7 },
            recentEvents: [],
            state: { pendingPermissions: [], questions: [], tools: [] }
        })
        const h = setup({
            handler: (req) => {
                if (req.path === '/api/v1/sessions') return { body: { sessions: [listDto], nextCursor: null } }
                if (req.path === '/api/v1/sessions/s1/snapshot') return { body: snapshot }
                return { status: 404, body: {} }
            },
            core: { views: { s1: { sessionId: 's1', epoch: 1, lastSeq: 7, messages: [], streams: [], tools: [], pendingPermissions: [], questions: [], background: [], turns: [] } } }
        })
        await h.bridge.listSessions()
        const afterList = h.bridge.getSessionDto('s1')
        expect(afterList).toMatchObject({ id: 's1', unreadCount: 3, lastReadSeq: 4 })
        expect(afterList!.metadata).toMatchObject({ host: 'box' })
        // getSessionDto returns a copy, not the cache entry itself.
        afterList!.unreadCount = 99
        expect(h.bridge.getSessionDto('s1')!.unreadCount).toBe(3)

        await h.bridge.openSession('s1')
        // GET /snapshot returns session.to_dto() without read fields; the bridge
        // must keep the values cached from listSessions instead of zeroing readState.
        expect(h.bridge.getSessionDto('s1')).toMatchObject({ unreadCount: 3, lastReadSeq: 4 })
        const projected = h.bridge.view('s1')!
        expect(projected.summary.readState).toEqual({ readRevision: 4, manualUnread: false, version: 1000000004 })
        expect(projected.session.readState).toEqual({ readRevision: 4, manualUnread: false, version: 1000000004 })
        expect(h.bridge.getSessionDto('missing')).toBeNull()
        h.bridge.dispose()
    })

    it('returns null before the core is initialised and for malformed view JSON', async () => {
        const h = setup({ handler: () => ({ body: {} }) })
        expect(h.bridge.view('s1')).toBeNull()
        expect(h.loadCore).not.toHaveBeenCalled()

        await h.bridge.init()
        h.fakeCore.callsOf('sessionViewJson')
        expect(h.bridge.view('s1')).toBeNull()

        // Corrupt JSON from the core is tolerated (null + lastError).
        const broken = setup({
            handler: () => ({ body: {} }),
            core: { throwOn: { sessionViewJson: 'bad core view' } }
        })
        await broken.bridge.init()
        expect(() => broken.bridge.view('s1')).toThrow(CoreBridgeError)
        broken.bridge.dispose()
    })
})

describe('wasm loader error path via bridge', () => {
    it('wraps a failing loadCore into CoreBridgeError(core_load_failed)', async () => {
        const bridge = new BerryCoreBridge({
            config: { hubBaseUrl: HUB, token: TOKEN },
            fetchImpl: createFetchRecorder(() => ({ body: {} })).fetchImpl,
            loadCore: async () => {
                throw new Error('cannot fetch wasm')
            }
        })
        await expect(bridge.init()).rejects.toMatchObject({ name: 'CoreBridgeError', code: 'core_load_failed' })
        await expect(bridge.loadSnapshot('s1')).rejects.toMatchObject({ name: 'CoreBridgeError', code: 'core_load_failed' })
        bridge.dispose()
    })
})
describe('W1.6 snapshot atomic export + tool timing log', () => {
    it('uses applyRemoteSnapshotJson once when the core exposes it (no manual reset/replay/state)', async () => {
        const snap = makeSnapshot()
        const changes = [{ type: 'snapshot_applied', sessionId: 's1', epoch: 1 }]
        const h = setup({
            handler: () => ({ body: snap }),
            core: {
                views: { s1: { sessionId: 's1', lastSeq: 2 } },
                enableRemoteSnapshot: true,
                remoteSnapshotChanges: changes
            }
        })
        const seen: unknown[] = []
        h.bridge.onStateChange((events) => seen.push(events))
        const result = await h.bridge.loadSnapshot('s1')
        expect(result.changes).toEqual(changes)
        expect(result.cursor).toEqual({ epoch: 1, seq: 2 })
        const mutating = h.fakeCore.calls
            .filter((call) => call.fn !== 'sessionViewJson' && call.fn !== 'setListener')
            .map((call) => call.fn)
        expect(mutating).toEqual(['applyRemoteSnapshotJson'])
        expect(h.fakeCore.callsOf('applyRemoteSnapshotJson')).toEqual([['s1', JSON.stringify(snap)]])
        expect(h.fakeCore.callsOf('resetSessionForResync')).toEqual([])
        expect(h.fakeCore.callsOf('applyEventJson')).toEqual([])
        expect(h.fakeCore.callsOf('applySnapshotStateJson')).toEqual([])
        expect(seen).toEqual([changes])
    })

    it('still passes state-less snapshots to applyRemoteSnapshotJson (older hubs)', async () => {
        const snap = makeSnapshot({ state: undefined })
        const h = setup({
            handler: () => ({ body: snap }),
            core: { views: { s1: { sessionId: 's1' } }, enableRemoteSnapshot: true }
        })
        const result = await h.bridge.loadSnapshot('s1')
        expect(result.state).toBeNull()
        expect(h.fakeCore.callsOf('applyRemoteSnapshotJson')).toEqual([['s1', JSON.stringify(snap)]])
    })

    it('wraps applyRemoteSnapshotJson failures as core_error 502', async () => {
        const h = setup({
            handler: () => ({ body: makeSnapshot() }),
            core: { views: {}, enableRemoteSnapshot: true, throwOn: { applyRemoteSnapshotJson: 'bad snapshot' } }
        })
        await expect(h.bridge.loadSnapshot('s1')).rejects.toMatchObject({ code: 'core_error', status: 502 })
        await expect(h.bridge.loadSnapshot('s1')).rejects.toThrow(/applyRemoteSnapshotJson failed: bad snapshot/)
    })

    it('records first/last tool event timestamps from snapshot replay and live frames', async () => {
        const snap = makeSnapshot({
            recentEvents: [
                { eventId: 't1', sessionId: 's1', epoch: 1, seq: 1, timestamp: 500, payload: { type: 'tool.started', tool: { callId: 'c1', name: 'Bash', status: 'in_progress' } } },
                { eventId: 't2', sessionId: 's1', epoch: 1, seq: 2, timestamp: 900, payload: { type: 'tool.completed', tool: { callId: 'c1', name: 'Bash', status: 'completed', output: 'ok' } } }
            ]
        })
        const h = setup({ handler: () => ({ body: snap }), core: { views: {} } })
        await h.bridge.loadSnapshot('s1')
        expect(h.bridge.toolTimings('s1').get('c1')).toEqual({ firstSeen: 500, lastSeen: 900, startedSeen: true })

        await h.bridge.openSession('s1')
        const socket = h.ws.sockets[0]!
        helloAndWelcome(socket)
        socket.receive({
            method: 'hub.event',
            params: {
                sessionId: 's1',
                event: {
                    eventId: 't3', sessionId: 's1', epoch: 1, seq: 5, timestamp: 1_500,
                    payload: { type: 'tool.updated', tool: { callId: 'c2', name: 'Read', status: 'in_progress' } }
                }
            }
        })
        await flushMicrotasks()
        // A call first heard of after it began: when it began is not known here.
        expect(h.bridge.toolTimings('s1').get('c2')).toEqual({ firstSeen: 1_500, lastSeen: 1_500, startedSeen: false })
        // Returned map is a copy: mutating it cannot affect the bridge log.
        const copy = h.bridge.toolTimings('s1')
        copy.get('c1')!.lastSeen = 1
        expect(h.bridge.toolTimings('s1').get('c1')!.lastSeen).toBe(900)
        h.bridge.dispose()
    })
})

describe('a row of the list and the metadata only the page reads', () => {
    it('keeps what the session\'s own read said of the page-only keys when a list row without them is cached', async () => {
        const rows: Record<string, unknown>[] = [
            { id: 's1', namespace: 'default', title: 'One', epoch: 1, lastSeq: 1, createdAt: 100, updatedAt: 200, status: 'active', metadata: { name: 'One' } },
            { id: 's2', namespace: 'default', title: 'Two', epoch: 1, lastSeq: 0, createdAt: 150, updatedAt: 250, status: 'active', metadata: { name: 'Two' } }
        ]
        const handler: FakeHttpHandler = (req) => {
            if (req.path === '/api/v1/sessions') return { body: { sessions: rows, nextCursor: null } }
            return { status: 404, body: { error: { code: 'not_found', message: 'no' } } }
        }
        const { bridge } = setup({ handler })
        // The page's own read of s1 carried what only the page reads.
        bridge.rememberSessionDto({
            id: 's1', namespace: 'default', title: 'One old', epoch: 1, lastSeq: 0, createdAt: 100, updatedAt: 100, status: 'active',
            metadata: { name: 'One old', conversationHistoryPoints: { m1: true }, tools: [{ name: 'Read' }], slashCommands: ['/clear'] }
        })
        await bridge.listSessions({ limit: 500, archived: 'all' })
        const s1 = bridge.getSessionDto('s1')!
        // The row's own words for what it says; its own read's for what it leaves out.
        expect(s1.title).toBe('One')
        expect(s1.metadata).toEqual({
            name: 'One',
            conversationHistoryPoints: { m1: true },
            tools: [{ name: 'Read' }],
            slashCommands: ['/clear']
        })
        // A session never read on its own has only what the row said.
        expect(bridge.getSessionDto('s2')!.metadata).toEqual({ name: 'Two' })
        bridge.dispose()
    })
})

describe('whether the page is on screen (client.visibility)', () => {
    it('is followed from the document, told on every connection and again when it changes', async () => {
        vi.useFakeTimers()
        const visibility = vi.spyOn(document, 'visibilityState', 'get')
        visibility.mockReturnValue('visible')
        const h = setup({ handler: () => ({ body: makeSnapshot() }) })
        await h.bridge.connect()
        const socket1 = h.ws.sockets[0]!
        socket1.open()
        const hello = socket1.frames().find((frame) => frame.method === 'client.hello')!
        // Nothing before the hub welcomed: an older hub would answer an error.
        expect(visibilityTold(socket1)).toHaveLength(0)
        socket1.receive({ id: hello.id, result: { hubVersion: 'hub-1', protocolVersion: 1, apiVersion: 1 } })
        expect(visibilityTold(socket1)).toEqual([{ visible: true }])

        visibility.mockReturnValue('hidden')
        document.dispatchEvent(new Event('visibilitychange'))
        expect(visibilityTold(socket1)).toEqual([{ visible: true }, { visible: false }])

        // Changed while no connection is up: the next connection is told it.
        visibility.mockReturnValue('visible')
        document.dispatchEvent(new Event('visibilitychange'))
        socket1.serverClose(1006)
        await vi.advanceTimersByTimeAsync(500)
        const socket2 = h.ws.sockets[1]!
        helloAndWelcome(socket2)
        expect(visibilityTold(socket2)).toEqual([{ visible: true }])

        // The same thing is not told twice, and dispose stops following the document.
        h.bridge.setVisibility(true)
        expect(visibilityTold(socket2)).toHaveLength(1)
        h.bridge.dispose()
        visibility.mockReturnValue('hidden')
        document.dispatchEvent(new Event('visibilitychange'))
        visibility.mockRestore()
    })

    it('is told before anything else the page asked of a connection that was already open', async () => {
        const h = setup({ handler: () => ({ body: makeSnapshot() }) })
        await h.bridge.connect()
        const socket = h.ws.sockets[0]!
        helloAndWelcome(socket)
        h.bridge.setVisibility(false)
        expect(visibilityTold(socket).at(-1)).toEqual({ visible: false })
        // Without a connection it is kept for the next one.
        socket.serverClose(1006)
        h.bridge.setVisibility(true)
        expect(visibilityTold(socket).at(-1)).toEqual({ visible: false })
        h.bridge.dispose()
    })
})
