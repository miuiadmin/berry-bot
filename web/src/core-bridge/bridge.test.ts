import { afterEach, describe, expect, it, vi } from 'vitest'
import {
    BerryCoreBridge,
    CORE_BRIDGE_CLIENT_VERSION,
    computeReconnectDelay,
    type BerryCoreBridgeOptions,
    type BerryClientFactoryConfig,
    type StateChange
} from './index'
import { CoreBridgeError } from '@/core/transport'
import {
    createFetchRecorder,
    flushMicrotasks,
    waitUntil,
    type FakeHttpHandler
} from './__fixtures__/test-doubles'
import { createEmulatedClient, type EmulatedSocket } from './__fixtures__/emulated-client'

const TOKEN = 'tok-test-secret'
const HUB = 'https://hub.test'

interface HarnessOptions {
    handler: FakeHttpHandler
    views?: Record<string, unknown>
    changesByFrame?: (frameJson: string) => StateChange[]
    snapshotChanges?: StateChange[]
    token?: string
    hub?: string
    bridge?: Partial<Omit<BerryCoreBridgeOptions, 'config' | 'loadClient'>>
}

function setup(options: HarnessOptions) {
    const recorder = createFetchRecorder(options.handler)
    const sockets: EmulatedSocket[] = []
    const views = options.views ?? {}
    let emulated: ReturnType<typeof createEmulatedClient> | null = null
    const loadClient = vi.fn(async (factory: BerryClientFactoryConfig) => {
        emulated = createEmulatedClient({
            hubBaseUrl: factory.hubBaseUrl,
            token: factory.token,
            fetchImpl: recorder.fetchImpl,
            views,
            sockets,
            changesByFrame: options.changesByFrame,
            snapshotChanges: options.snapshotChanges
        })
        return emulated.client
    })
    const bridge = new BerryCoreBridge({
        config: { hubBaseUrl: options.hub ?? HUB, token: options.token ?? TOKEN },
        loadClient,
        reconnect: { baseDelayMs: 500, factor: 2, maxDelayMs: 30_000, jitter: 0 },
        now: () => 1111,
        ...options.bridge
    })
    return {
        bridge,
        sockets,
        views,
        requests: recorder.requests,
        loadClient,
        emulated: () => emulated
    }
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

function coreView(overrides: Record<string, unknown> = {}) {
    return {
        sessionId: 's1',
        epoch: 2,
        lastSeq: 10,
        title: 'core title',
        state: 'idle',
        tools: [],
        pendingPermissions: [],
        questions: [],
        messages: [],
        streams: [],
        background: [],
        turns: [],
        ...overrides
    }
}

async function connectBridge(h: ReturnType<typeof setup>, result: Record<string, unknown> = { hubVersion: 'hub-1', protocolVersion: 1, apiVersion: 1 }) {
    await h.bridge.connect()
    if (h.sockets.length === 0) await waitUntil(() => h.sockets.length > 0)
    const socket = h.sockets[0]!
    socket.open()
    const hello = socket.framesByMethod('client.hello')[0]!
    expect(hello).toBeTruthy()
    socket.receive({ id: hello.id, result })
    await waitUntil(() => h.bridge.connectionState === 'connected')
    await flushMicrotasks()
    return socket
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
        for (let i = 0; i < 20; i += 1) {
            const delay = computeReconnectDelay(0)
            expect(delay).toBeGreaterThanOrEqual(400)
            expect(delay).toBeLessThanOrEqual(600)
        }
        const maxJittered = computeReconnectDelay(100, { jitter: 0.2 })
        expect(maxJittered).toBeLessThanOrEqual(30_000)
        expect(maxJittered).toBeGreaterThanOrEqual(24_000)
    })

    it('hands the client factory the resolved config (hub, token, ws url, limits)', async () => {
        const h = setup({
            handler: () => ({ body: {} }),
            bridge: { snapshotEventLimit: 999, wsPingIntervalMs: 0 }
        })
        await h.bridge.init()
        const factory = h.loadClient.mock.calls[0]![0]
        expect(factory).toMatchObject({
            hubBaseUrl: HUB,
            token: TOKEN,
            wsUrl: 'wss://hub.test/ws/v1/client',
            clientVersion: CORE_BRIDGE_CLIENT_VERSION,
            reconnectBaseDelayMs: 500,
            snapshotEventLimit: 500,
            wsPingIntervalMs: 0
        })
    })
})

describe('listSessions', () => {
    it('forwards the query and maps rows, nextCursor and the DTO cache', async () => {
        const h = setup({
            handler: (req) => {
                if (req.path === '/api/v1/sessions') {
                    return {
                        body: {
                            sessions: [
                                { id: 's1', namespace: 'default', title: 'One', status: 'active', epoch: 1, lastSeq: 4, createdAt: 10, updatedAt: 20, pinned: true, unreadCount: 2, lastReadSeq: 1 },
                                { id: 's2', namespace: 'default', title: 'Two', status: 'active', epoch: 1, lastSeq: 1, createdAt: 30, updatedAt: 40 }
                            ],
                            nextCursor: 'cursor-2'
                        }
                    }
                }
                return { status: 404, body: {} }
            }
        })
        const result = await h.bridge.listSessions({ limit: 2, namespace: 'team', archived: 'exclude', pinned: true })
        expect(result.nextCursor).toBe('cursor-2')
        expect(result.sessions.map((row) => row.id)).toEqual(['s1', 's2'])
        const request = h.requests[0]!
        expect(request.path).toBe('/api/v1/sessions')
        expect(request.query).toEqual({ limit: '2', namespace: 'team', archived: 'exclude', pinned: 'true' })
        expect(request.headers.authorization).toBe(`Bearer ${TOKEN}`)
        expect(h.bridge.getSessionDto('s1')).toMatchObject({ id: 's1', title: 'One', pinned: true, unreadCount: 2 })
        // A copy is returned, not the cached object.
        const dto = h.bridge.getSessionDto('s1')!
        dto.title = 'changed'
        expect(h.bridge.getSessionDto('s1')!.title).toBe('One')
        expect(h.bridge.cachedSessionDtos().map((entry) => entry.id).sort()).toEqual(['s1', 's2'])
    })

    it('clamps limit and sends archived=all when asked', async () => {
        const h = setup({ handler: () => ({ body: { sessions: [], nextCursor: null } }) })
        await h.bridge.listSessions({ limit: 9999, archived: 'all', pinned: false })
        expect(h.requests[0]!.query).toEqual({ limit: '500', archived: 'all', pinned: 'false' })
        await h.bridge.listSessions()
        expect(h.requests[1]!.query).toEqual({ limit: '500' })
    })

    it('supports conditional reads (If-None-Match, 304 + etag)', async () => {
        let calls = 0
        const h = setup({
            handler: (req) => {
                calls += 1
                if (req.headers['if-none-match'] === 'W/"v1"') {
                    return { status: 304, headers: { etag: 'W/"v1"' } }
                }
                return { body: { sessions: [{ id: 's1', title: 'One', epoch: 1, lastSeq: 1 }], nextCursor: null }, headers: { etag: 'W/"v1"' } }
            }
        })
        const first = await h.bridge.listSessionsConditional({ ifNoneMatch: 'W/"old"' })
        expect(first.notModified).toBe(false)
        expect(first.etag).toBe('W/"v1"')
        expect(first.result!.sessions.map((row) => row.id)).toEqual(['s1'])
        const second = await h.bridge.listSessionsConditional({ ifNoneMatch: 'W/"v1"' })
        expect(second).toEqual({ notModified: true, etag: 'W/"v1"', result: null })
        expect(calls).toBe(2)
    })

    it('maps HTTP errors and malformed payloads', async () => {
        const h = setup({
            handler: (req) => {
                if (req.query.limit === '1') return { status: 403, body: { error: { code: 'namespace_forbidden', message: 'no' } } }
                return { body: { notSessions: true } }
            }
        })
        await expect(h.bridge.listSessions({ limit: 1 })).rejects.toMatchObject({
            status: 403,
            code: 'namespace_forbidden'
        })
        await expect(h.bridge.listSessions()).rejects.toMatchObject({ status: 502, code: 'invalid_sessions_response' })
    })
})

describe('snapshot loading', () => {
    it('returns the snapshot outcome, remembers the DTO and emits only settled changes', async () => {
        const snapshot = makeSnapshot({
            recentEvents: [
                { eventId: 'e1', sessionId: 's1', epoch: 1, seq: 1, timestamp: 100, payload: { type: 'tool.started', tool: { callId: 'c1', name: 'Bash' } } },
                { eventId: 'e2', sessionId: 's1', epoch: 1, seq: 2, timestamp: 120, payload: { type: 'tool.completed', tool: { callId: 'c1', name: 'Bash' } } }
            ]
        })
        const h = setup({
            handler: (req) => (req.path === '/api/v1/sessions/s1/snapshot' ? { body: snapshot } : { status: 404, body: {} }),
            snapshotChanges: [
                { type: 'needs_resync', sessionId: 's1', reason: 'snapshot_sync' },
                { type: 'stream_desync', sessionId: 's1', streamId: 'st' },
                { type: 'snapshot_applied', sessionId: 's1', epoch: 1 }
            ]
        })
        const seen: StateChange[][] = []
        h.bridge.onStateChange((changes) => seen.push(changes))
        const result = await h.bridge.loadSnapshot('s1', { limit: 50 })
        expect(h.requests[0]!.query).toEqual({ limit: '50' })
        expect(result.cursor).toEqual({ epoch: 1, seq: 2 })
        expect(result.recentEvents).toHaveLength(2)
        expect(result.state).toMatchObject({ pendingPermissions: [] })
        expect(result.changes).toEqual([{ type: 'snapshot_applied', sessionId: 's1', epoch: 1 }])
        expect(result.session.id).toBe('s1')
        await flushMicrotasks()
        expect(seen).toEqual([[{ type: 'snapshot_applied', sessionId: 's1', epoch: 1 }]])
        expect(h.bridge.getSessionDto('s1')).toMatchObject({ id: 's1', title: 'Session one', epoch: 1, lastSeq: 2 })
        // Tool timings come from the snapshot's recent events.
        const timings = h.bridge.toolTimings('s1')
        expect(timings.get('c1')).toEqual({ firstSeen: 100, lastSeen: 120, startedSeen: true })
    })

    it('keeps caller read fields from a cached list row when the snapshot omits them', async () => {
        const listDto = {
            id: 's1', namespace: 'default', title: 'T', status: 'active', epoch: 1, lastSeq: 7,
            unreadCount: 3, lastReadSeq: 4, createdAt: 10, updatedAt: 20,
            metadata: { host: 'box', flavor: 'claude' }
        }
        const h = setup({
            handler: (req) => {
                if (req.path === '/api/v1/sessions') return { body: { sessions: [listDto], nextCursor: null } }
                if (req.path === '/api/v1/sessions/s1/snapshot') {
                    return {
                        body: makeSnapshot({
                            session: { ...listDto, unreadCount: null, lastReadSeq: null },
                            cursor: { epoch: 1, seq: 7 },
                            recentEvents: [],
                            state: { pendingPermissions: [], questions: [], tools: [] }
                        })
                    }
                }
                return { status: 404, body: {} }
            }
        })
        await h.bridge.listSessions()
        await h.bridge.loadSnapshot('s1')
        expect(h.bridge.getSessionDto('s1')).toMatchObject({ unreadCount: 3, lastReadSeq: 4 })
    })

    it('dedupes concurrent loads and lets whenSnapshotApplied join the one in flight', async () => {
        let release: (() => void) | null = null
        const gate = new Promise<void>((resolve) => { release = resolve })
        const h = setup({
            handler: async (req) => {
                if (req.path.endsWith('/snapshot')) {
                    await gate
                    return { body: makeSnapshot() }
                }
                return { status: 404, body: {} }
            }
        })
        await h.bridge.init()
        const first = h.bridge.loadSnapshot('s1')
        const second = h.bridge.loadSnapshot('s1')
        const joined = h.bridge.whenSnapshotApplied('s1', 500)
        await waitUntil(() => h.requests.length === 1)
        release!()
        const [a, b] = await Promise.all([first, second])
        expect(a).toBe(b)
        expect(h.requests.filter((r) => r.path.endsWith('/snapshot'))).toHaveLength(1)
        expect(await joined).toBe(true)
        expect(await h.bridge.whenSnapshotApplied('s1', 10)).toBe(true)
        expect(await h.bridge.whenSnapshotApplied('s2', 10)).toBe(false)
    })

    it('maps snapshot failures (HTTP, session mismatch, missing fields)', async () => {
        const cases: Array<{ handler: FakeHttpHandler; expected: Record<string, unknown> }> = [
            { handler: () => ({ status: 500, body: { error: { code: 'db_down', message: 'boom' } } }), expected: { status: 500, code: 'db_down' } },
            { handler: () => ({ body: makeSnapshot({ session: { id: 'other' } }) }), expected: { status: 502, code: 'invalid_snapshot_response' } },
            { handler: () => ({ body: { session: { id: 's1' }, cursor: null, recentEvents: [], state: null } }), expected: { status: 502, code: 'invalid_snapshot_response' } },
            { handler: () => ({ body: { session: null, cursor: { epoch: 1, seq: 1 }, recentEvents: [], state: null } }), expected: { status: 502, code: 'invalid_snapshot_response' } },
            { handler: () => ({ status: 502, text: 'bad gateway' }), expected: { status: 502 } }
        ]
        for (const entry of cases) {
            const h = setup({ handler: entry.handler })
            await expect(h.bridge.loadSnapshot('s1')).rejects.toMatchObject(entry.expected)
            // A failed load is not remembered as snapshot-applied.
            expect(await h.bridge.whenSnapshotApplied('s1', 10)).toBe(false)
        }
    })
})

describe('openSession / closeSession / resyncSession', () => {
    it('loads the snapshot then subscribes (connected) with an optional explicit cursor', async () => {
        const h = setup({
            views: { s1: coreView() },
            handler: (req) => (req.path.endsWith('/snapshot') ? { body: makeSnapshot() } : { status: 404, body: {} })
        })
        const socket = await connectBridge(h)
        const vm = await h.bridge.openSession('s1', { afterEpoch: 1, afterSeq: 9 })
        expect(vm?.sessionId).toBe('s1')
        const sub = socket.framesByMethod('client.subscribe').at(-1)!
        expect(sub.params).toEqual({ sessionId: 's1', after: { epoch: 1, seq: 9 } })
        expect(h.emulated()!.subscribed.has('s1')).toBe(true)
    })

    it('defers the subscribe until the connection is welcomed when opened while disconnected', async () => {
        const h = setup({
            views: { s1: coreView() },
            handler: (req) => (req.path.endsWith('/snapshot') ? { body: makeSnapshot() } : { status: 404, body: {} })
        })
        const pending = h.bridge.openSession('s1')
        const vm = await pending
        expect(vm?.sessionId).toBe('s1')
        // connect() was started by openSession (socket created); the subscribe
        // waits for the hub's welcome.
        await waitUntil(() => h.sockets.length > 0)
        const socket = h.sockets[0]!
        socket.open()
        expect(socket.framesByMethod('client.subscribe')).toHaveLength(0)
        const hello = socket.framesByMethod('client.hello')[0]!
        socket.receive({ id: hello.id, result: { hubVersion: 'hub-1', protocolVersion: 1, apiVersion: 1 } })
        await waitUntil(() => socket.framesByMethod('client.subscribe').length === 1)
        expect(socket.framesByMethod('client.subscribe')[0]!.params).toEqual({ sessionId: 's1' })
    })

    it('closeSession unsubscribes one or all open sessions', async () => {
        const h = setup({
            views: { s1: coreView(), s2: coreView({ sessionId: 's2' }) },
            handler: (req) => (req.path.endsWith('/snapshot') ? { body: makeSnapshot({ session: { id: req.path.includes('s2') ? 's2' : 's1' } }) } : { status: 404, body: {} })
        })
        const socket = await connectBridge(h)
        await h.bridge.openSession('s2')
        await h.bridge.openSession('s1')
        h.bridge.closeSession('s2')
        await flushMicrotasks()
        expect(socket.framesByMethod('client.unsubscribe').map((frame) => frame.params)).toEqual([{ sessionId: 's2' }])
        h.bridge.closeSession()
        await flushMicrotasks()
        expect(socket.framesByMethod('client.unsubscribe').map((frame) => frame.params)).toEqual([
            { sessionId: 's2' },
            { sessionId: 's1' }
        ])
    })

    it('resyncSession reloads the snapshot and re-subscribes from its cursor', async () => {
        let seq = 2
        const h = setup({
            views: { s1: coreView() },
            handler: (req) => (req.path.endsWith('/snapshot') ? { body: makeSnapshot({ cursor: { epoch: 1, seq } }) } : { status: 404, body: {} })
        })
        const socket = await connectBridge(h)
        await h.bridge.openSession('s1')
        seq = 5
        await h.bridge.resyncSession('s1', 'manual')
        const sub = socket.framesByMethod('client.subscribe').at(-1)!
        expect(sub.params).toEqual({ sessionId: 's1', after: { epoch: 1, seq: 5 } })
        expect(h.bridge.getConnectionInfo().resyncCount).toBe(1)
    })

    it('resyncSession records a failed resync in lastError', async () => {
        const h = setup({
            views: { s1: coreView() },
            handler: (req) => (req.path.endsWith('/snapshot') ? { body: makeSnapshot() } : { status: 404, body: {} })
        })
        await connectBridge(h)
        await h.bridge.openSession('s1')
        const failing = setup({ handler: () => ({ status: 500, body: { error: { code: 'db_down', message: 'boom' } } }) })
        await expect(failing.bridge.resyncSession('s1', 'manual')).rejects.toBeTruthy()
        expect(failing.bridge.getConnectionInfo().lastError).toContain('Resync failed')
        expect(h.bridge.getConnectionInfo().lastError).toBeNull()
    })
})

describe('notification mapping', () => {
    it('maps a live event to berry + state listeners exactly once and updates tool timings', async () => {
        const h = setup({
            views: { s1: coreView() },
            handler: () => ({ body: {} })
        })
        await connectBridge(h)
        const berries: Array<{ sessionId: string; event: Record<string, unknown>; applied?: StateChange[] }> = []
        const states: StateChange[][] = []
        h.bridge.onBerryEvent((sessionId, event, applied) => berries.push({ sessionId, event, applied }))
        h.bridge.onStateChange((changes) => states.push(changes))
        const event = {
            eventId: 'ev-1', sessionId: 's1', epoch: 1, seq: 3, timestamp: 500,
            payload: { type: 'tool.started', tool: { callId: 'c9', name: 'Read' } }
        }
        const changes: StateChange[] = [{ type: 'tool_updated', sessionId: 's1', callId: 'c9', status: 'running' }]
        h.sockets[0]!.receive({ method: 'hub.event', params: { sessionId: 's1', event } })
        await flushMicrotasks()
        // The emulated frame path uses changesByFrame; emit a notification with explicit changes instead.
        berries.length = 0
        states.length = 0
        h.emulated()!.emit('event', { type: 'event', sessionId: 's1', event, changes })
        await flushMicrotasks()
        expect(berries).toEqual([{ sessionId: 's1', event, applied: changes }])
        expect(states).toEqual([changes])
        expect(h.bridge.toolTimings('s1').get('c9')).toEqual({ firstSeen: 500, lastSeen: 500, startedSeen: true })
    })

    it('forwards non-event state_changes including live resync signals and ignores hub_frame', async () => {
        const h = setup({ handler: () => ({ body: {} }) })
        await connectBridge(h)
        const states: StateChange[][] = []
        h.bridge.onStateChange((changes) => states.push(changes))
        h.emulated()!.emit('state_changes', [
            { type: 'needs_resync', sessionId: 's1', reason: 'snapshot_sync' },
            { type: 'user_message', sessionId: 's1', itemId: 'm1', text: 'hi' }
        ])
        h.emulated()!.emit('hub_frame', { type: 'hub_frame', frame: { Pong: 'Pong' } })
        await flushMicrotasks()
        expect(states).toEqual([[
            { type: 'needs_resync', sessionId: 's1', reason: 'snapshot_sync' },
            { type: 'user_message', sessionId: 's1', itemId: 'm1', text: 'hi' }
        ]])
    })

    it('maps sessions_changed and bots_changed notices to their listeners', async () => {
        const h = setup({ handler: () => ({ body: {} }) })
        await connectBridge(h)
        const sessionNotices: unknown[] = []
        const botNotices: unknown[] = []
        h.bridge.onSessionsChanged((sessions) => sessionNotices.push(sessions))
        h.bridge.onBotsChanged((changes) => botNotices.push(changes))
        h.sockets[0]!.receive({ method: 'hub.sessions.changed', params: { sessions: [{ sessionId: 's1', reasons: ['title'] }] } })
        h.sockets[0]!.receive({ method: 'hub.bots.changed', params: { changes: [{ botId: 'b1', sessionId: 's1', itemIds: ['i1'] }] } })
        await flushMicrotasks()
        expect(sessionNotices).toEqual([[{ sessionId: 's1', reasons: ['title'] }]])
        expect(botNotices).toEqual([[{ botId: 'b1', sessionId: 's1', itemIds: ['i1'] }]])
    })

    it('tracks connection state through connected / disconnected / error notifications', async () => {
        const h = setup({ handler: () => ({ body: {} }) })
        const states: string[] = []
        const errors: Array<string | null> = []
        h.bridge.onConnectionChange((info) => {
            states.push(info.state)
            errors.push(info.lastError)
        })
        const socket = await connectBridge(h)
        expect(h.bridge.getConnectionInfo()).toMatchObject({
            state: 'connected',
            hubVersion: 'hub-1',
            protocolVersion: 1,
            apiVersion: 1,
            lastError: null
        })
        h.emulated()!.emit('error', { type: 'error', message: `oops ${TOKEN}` })
        await flushMicrotasks()
        expect(h.bridge.getConnectionInfo().lastError).toBe('oops <redacted>')
        expect(socket.frames().length).toBeGreaterThan(0)
        socket.serverClose(1006, 'network down')
        await waitUntil(() => h.bridge.connectionState === 'reconnecting')
        expect(h.bridge.getConnectionInfo().lastError).toContain('ws')
        expect(errors.every((entry) => entry === null || !entry.includes(TOKEN))).toBe(true)
        // Reconnect: the emulated supervisor creates a fresh socket.
        await waitUntil(() => h.sockets.length > 1)
        const second = h.sockets[1]!
        second.open()
        const hello = second.framesByMethod('client.hello')[0]!
        second.receive({ id: hello.id, result: { hubVersion: 'hub-2', protocolVersion: 1, apiVersion: 1 } })
        await waitUntil(() => h.bridge.connectionState === 'connected')
        expect(h.bridge.getConnectionInfo().hubVersion).toBe('hub-2')
        expect(states).toContain('connecting')
        expect(states).toContain('connected')
        expect(states).toContain('reconnecting')
    })

    it('survives listener exceptions', async () => {
        const h = setup({ handler: () => ({ body: {} }) })
        await connectBridge(h)
        const good: StateChange[][] = []
        h.bridge.onStateChange(() => { throw new Error('listener boom') })
        h.bridge.onStateChange((changes) => good.push(changes))
        h.emulated()!.emit('state_changes', [{ type: 'user_message', sessionId: 's1', itemId: 'm1', text: 'x' }])
        await flushMicrotasks()
        expect(good).toHaveLength(1)
    })
})

describe('commands', () => {
    it('sendPrompt posts the prompt body and normalizes the acknowledgement', async () => {
        const h = setup({
            handler: (req) => {
                if (req.path === '/api/v1/sessions/s1/prompt') {
                    expect(req.body).toEqual({
                        prompt: 'hello',
                        clientMessageId: 'cm-1',
                        commandId: 'cmd-1',
                        attachments: [{ fileId: 'f1', filename: 'a.txt' }]
                    })
                    return { status: 202, body: { commandId: 'cmd-1', state: 'dispatched', error: null } }
                }
                return { status: 404, body: {} }
            }
        })
        const ack = await h.bridge.sendPrompt('s1', 'hello', 'cm-1', {
            commandId: 'cmd-1',
            attachments: [{ fileId: 'f1', filename: 'a.txt' }]
        })
        expect(ack).toEqual({ commandId: 'cmd-1', state: 'dispatched', error: null })
        expect(h.requests[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`)
    })

    it('normalizes RpcError objects and plain-string errors, and maps HTTP errors', async () => {
        const h = setup({
            handler: (req) => {
                if (req.body && (req.body as { prompt?: string }).prompt === 'rpc') {
                    return { body: { commandId: 'c', state: 'failed', error: { code: 'runner_unavailable', message: 'no runner' } } }
                }
                if (req.body && (req.body as { prompt?: string }).prompt === 'str') {
                    return { body: { commandId: 'c', state: 'failed', error: 'plain' } }
                }
                if (req.body && (req.body as { prompt?: string }).prompt === 'http') {
                    return { status: 409, body: { error: { code: 'runner_unavailable', message: 'offline' } } }
                }
                return { status: 404, body: {} }
            }
        })
        expect((await h.bridge.sendPrompt('s1', 'rpc')).error).toBe('no runner')
        expect((await h.bridge.sendPrompt('s1', 'str')).error).toBe('plain')
        await expect(h.bridge.sendPrompt('s1', 'http')).rejects.toMatchObject({ status: 409, code: 'runner_unavailable' })
    })

    it('cancel, respondPermission and respondQuestion build the hub bodies', async () => {
        const h = setup({
            handler: (req) => {
                if (req.path.endsWith('/cancel')) return { body: { commandId: 'c-cancel', state: 'cancelled', error: null } }
                if (req.path.includes('/permissions/')) return { body: { commandId: 'c-perm', state: 'accepted', error: null } }
                if (req.path.includes('/questions/')) return { body: { commandId: 'c-ques', state: 'accepted', error: null } }
                return { status: 404, body: {} }
            }
        })
        expect(await h.bridge.cancel('s1', 'user')).toEqual({ commandId: 'c-cancel', state: 'cancelled', error: null })
        expect(h.requests[0]!.path).toBe('/api/v1/sessions/s1/cancel')
        expect(h.requests[0]!.body).toEqual({ reason: 'user' })

        await h.bridge.respondPermission('s1', 'req/1', 'allow_once', { payload: { ok: true }, commandId: 'cmd-2' })
        expect(h.requests[1]!.path).toBe('/api/v1/sessions/s1/permissions/req%2F1')
        expect(h.requests[1]!.body).toEqual({ commandId: 'cmd-2', optionId: 'allow_once', payload: { ok: true } })

        await h.bridge.respondPermission('s1', 'req-2', undefined)
        expect(h.requests[2]!.body).toEqual({})

        await h.bridge.respondQuestion('s1', 'q-1', { a: 'b' }, { commandId: 'cmd-3' })
        expect(h.requests[3]!.path).toBe('/api/v1/sessions/s1/questions/q-1')
        expect(h.requests[3]!.body).toEqual({ answers: { a: 'b' }, commandId: 'cmd-3' })

        await h.bridge.respondQuestion('s1', 'q-2', undefined)
        expect(h.requests[4]!.body).toEqual({ answers: null })
    })

    it('ping sends client.ping only when connected', async () => {
        const h = setup({ handler: () => ({ body: {} }) })
        expect(h.bridge.ping()).toBe(false)
        const socket = await connectBridge(h)
        expect(h.bridge.ping()).toBe(true)
        await flushMicrotasks()
        expect(socket.framesByMethod('client.ping')).toHaveLength(1)
    })
})

describe('list scope subscription and visibility', () => {
    it('subscribes to the namespace scope once and unsubscribes when the last listener leaves', async () => {
        const h = setup({ handler: () => ({ body: {} }) })
        await connectBridge(h)
        const socket = h.sockets[0]!
        const stopA = h.bridge.onSessionsChanged(() => {}, 'team')
        const stopB = h.bridge.onSessionsChanged(() => {})
        await flushMicrotasks()
        expect(h.emulated()!.calls.filter((call) => call.fn === 'subscribeNamespace')).toHaveLength(1)
        expect(h.emulated()!.calls.find((call) => call.fn === 'subscribeNamespace')!.args).toEqual(['team'])
        expect(socket.framesByMethod('client.subscribe').filter((f) => (f.params as { scope?: string }).scope === 'namespace')).toHaveLength(1)
        expect(h.bridge.sessionsNotices).toBe(false)
        socket.receive({ method: 'hub.subscribed', params: { scope: 'namespace', namespace: 'team' } })
        await flushMicrotasks()
        expect(h.bridge.sessionsNotices).toBe(true)
        stopA()
        expect(h.emulated()!.calls.filter((call) => call.fn === 'unsubscribeNamespace')).toHaveLength(0)
        stopB()
        await flushMicrotasks()
        expect(h.emulated()!.calls.filter((call) => call.fn === 'unsubscribeNamespace')).toHaveLength(1)
        expect(socket.framesByMethod('client.unsubscribe').map((f) => f.params)).toEqual([{ scope: 'namespace' }])
        expect(h.bridge.sessionsNotices).toBe(false)
    })

    it('registers a namespace subscription made before the client exists', async () => {
        const h = setup({ handler: () => ({ body: {} }) })
        const stop = h.bridge.onSessionsChanged(() => {}, 'team')
        const socket = await connectBridge(h)
        await flushMicrotasks()
        const scope = socket
            .framesByMethod('client.subscribe')
            .filter((frame) => (frame.params as { scope?: string }).scope === 'namespace')
        expect(scope).toHaveLength(1)
        expect(scope[0]!.params).toEqual({ scope: 'namespace', namespace: 'team' })
        stop()
        await flushMicrotasks()
        expect(h.emulated()!.calls.filter((call) => call.fn === 'unsubscribeNamespace')).toHaveLength(1)
    })

    it('tells the page visibility once per change and seeds it on init', async () => {
        const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
        try {
            const h = setup({ handler: () => ({ body: {} }) })
            h.bridge.setVisibility(true)
            await h.bridge.init()
            const socket = await (async () => {
                await h.bridge.connect()
                const s = h.sockets[0]!
                s.open()
                const hello = s.framesByMethod('client.hello')[0]!
                s.receive({ id: hello.id, result: { hubVersion: 'hub-1', protocolVersion: 1, apiVersion: 1 } })
                await flushMicrotasks()
                return s
            })()
            expect(socket.framesByMethod('client.visibility').map((f) => f.params)).toEqual([{ visible: true }])
            h.bridge.setVisibility(true)
            h.bridge.setVisibility(false)
            h.bridge.setVisibility(false)
            await flushMicrotasks()
            expect(socket.framesByMethod('client.visibility').map((f) => f.params)).toEqual([{ visible: true }, { visible: false }])
        } finally {
            visibility.mockRestore()
        }
    })
})

describe('view() projection and dispose', () => {
    it('projects the core view + cached DTO into legacy models', async () => {
        const view = coreView({
            epoch: 2,
            lastSeq: 10,
            tools: [{ callId: 'tc1', name: 'Bash', status: 'completed' }],
            pendingPermissions: [{ requestId: 'p1', toolCallId: 'tc1', title: 'Bash', input: {}, options: [{ optionId: 'allow_once', kind: 'allow_once' }] }],
            messages: [{ id: 'm1', role: 'assistant', kind: 'message', text: 'from core', seq: 9, timestamp: 50 }]
        })
        const snapshot = makeSnapshot({
            session: { id: 's1', title: 'DTO title', cwd: '/work', machineId: 'm1', agent: 'codex', epoch: 2, lastSeq: 10, updatedAt: 999 },
            cursor: { epoch: 2, seq: 10 },
            recentEvents: [],
            state: { pendingPermissions: view.pendingPermissions, questions: [], tools: view.tools }
        })
        const h = setup({
            views: { s1: view },
            handler: (req) => (req.path.endsWith('/snapshot') ? { body: snapshot } : { status: 404, body: {} })
        })
        await h.bridge.openSession('s1')
        const project = h.bridge.view('s1')
        expect(project).not.toBeNull()
        expect(project!.sessionId).toBe('s1')
        expect(project!.summary.metadata.name).toBe('DTO title')
        expect(project!.summary.metadata.path).toBe('/work')
        expect(project!.summary.metadata.flavor).toBe('codex')
        expect(project!.summary.pendingRequestsCount).toBe(1)
        expect(project!.messages[0]).toMatchObject({ id: 'm1', role: 'assistant', text: 'from core' })
        expect(project!.tools[0]).toMatchObject({ callId: 'tc1', name: 'Bash', status: 'completed' })
        expect(project!.permissions[0]).toMatchObject({ id: 'p1', tool: 'Bash', toolCallId: 'tc1' })
        expect(h.bridge.view('missing')).toBeNull()
        h.bridge.dispose()
    })

    it('returns null before the client exists and tolerates malformed view JSON', async () => {
        const h = setup({ handler: () => ({ body: {} }), views: { s1: coreView() } })
        expect(h.bridge.view('s1')).toBeNull()
        expect(h.loadClient).not.toHaveBeenCalled()
        await h.bridge.init()
        expect(h.bridge.view('missing')).toBeNull()
        h.emulated()!.client.sessionViewJsonSync = () => '{bad'
        expect(h.bridge.view('s1')).toBeNull()
        expect(h.bridge.getConnectionInfo().lastError).toContain('Invalid session view JSON')
    })

    it('remembers DTO patches and page-only metadata across list reads', async () => {
        const h = setup({
            handler: (req) => {
                if (req.path === '/api/v1/sessions') {
                    if (req.query.namespace === 'page') {
                        return {
                            body: {
                                sessions: [{ id: 's1', title: 'One', epoch: 1, lastSeq: 2, metadata: { tools: [{ name: 'Bash' }], slashCommands: ['/x'] } }],
                                nextCursor: null
                            }
                        }
                    }
                    return { body: { sessions: [{ id: 's1', title: 'One', epoch: 1, lastSeq: 2, metadata: { host: 'box' } }], nextCursor: null } }
                }
                return { status: 404, body: {} }
            }
        })
        await h.bridge.listSessions({ namespace: 'page' })
        await h.bridge.listSessions()
        expect(h.bridge.getSessionDto('s1')!.metadata).toMatchObject({ host: 'box', tools: [{ name: 'Bash' }], slashCommands: ['/x'] })
        expect(h.bridge.patchSessionDto('s1', { title: 'Renamed' })).toMatchObject({ id: 's1', title: 'Renamed' })
        expect(h.bridge.patchSessionDto('missing', { title: 'x' })).toBeNull()
    })

    it('dispose clears listeners, shuts the client down and makes the bridge unusable', async () => {
        const h = setup({ handler: () => ({ body: {} }) })
        await connectBridge(h)
        const calls: string[] = []
        h.bridge.onStateChange(() => calls.push('state'))
        h.bridge.onConnectionChange(() => calls.push('conn'))
        h.bridge.dispose()
        h.bridge.dispose()
        await flushMicrotasks()
        expect(h.emulated()!.calls.filter((call) => call.fn === 'shutdown')).toHaveLength(1)
        expect(h.emulated()!.calls.filter((call) => call.fn === 'clearListener').length).toBeGreaterThanOrEqual(1)
        expect(h.emulated()!.calls.filter((call) => call.fn === 'free')).toHaveLength(1)
        await expect(h.bridge.listSessions()).rejects.toMatchObject({ code: 'disposed' })
        expect(calls).toEqual([])
    })

    it('redacts the token from load failures', async () => {
        const h = new BerryCoreBridge({
            config: { hubBaseUrl: HUB, token: TOKEN },
            loadClient: async () => {
                throw new Error(`could not connect with ${TOKEN}`)
            }
        })
        await expect(h.init()).rejects.toMatchObject({ code: 'core_load_failed' })
        try {
            await h.init()
        } catch (error) {
            expect(String((error as Error).message)).not.toContain(TOKEN)
            expect(String((error as Error).message)).toContain('<redacted>')
        }
    })
})
