import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiClient } from '@/api/client'
import { resetReconcilePageForTests } from '@/api/reconcilePage'
import {
    activateMessageWindow,
    clearMessageWindow,
    getMessageWindowState,
    syncTailMessages
} from '@/lib/message-window-store'
import { resolveCoreConfig } from '@/core/mode'
import { subscribeCoreEvents } from './events'
import { createCoreFacade } from './facade'
import { BerryCoreBridge, type BerryCoreBridgeOptions, type StateChange } from './index'
import {
    createFetchRecorder,
    createMemoryStorage,
    flushMicrotasks,
    waitUntil,
    type FakeHttpHandler
} from './__fixtures__/test-doubles'
import { createEmulatedClient, type EmulatedSocket } from './__fixtures__/emulated-client'
import type { NormalizedSessionView } from './projections'

vi.mock('@/lib/telemetryClient', () => ({
    telemetryClient: { capture: vi.fn(), setTrigger: vi.fn() },
    bindTelemetryClient: vi.fn()
}))

const HUB = 'https://hub.test'
const TOKEN = 'tok-test'
const OLD = 'https://old.test'
const SID = 's1'

function rawView(): NormalizedSessionView {
    return {
        sessionId: SID,
        epoch: 1,
        cursor: null,
        lastSeq: 60,
        title: 'Session one',
        state: 'idle',
        mode: { permissionMode: 'default', interactionMode: 'default' },
        needsResync: false,
        resyncReason: null,
        messages: [],
        streams: [],
        tools: [],
        pendingPermissions: [],
        questions: [],
        plan: null,
        goal: null,
        goalCommands: [],
        workflows: [],
        background: [],
        subagents: [],
        usage: null,
        usageRoundSummaries: [],
        rateLimit: null,
        activeTurn: null,
        turns: [],
        errors: [],
        notices: [],
        compactions: [],
        prompts: [],
        waiting: null,
        images: [],
        diffs: []
    }
}

function dtoJson(): Record<string, unknown> {
    return {
        id: SID, namespace: 'default', title: 'Session one', epoch: 1, lastSeq: 60,
        createdAt: 100, updatedAt: 200, status: 'active', lastReadSeq: 0, unreadCount: 0
    }
}

function snapshotBody() {
    return {
        session: dtoJson(),
        cursor: { epoch: 1, seq: 60 },
        recentEvents: [],
        state: { pendingPermissions: [], questions: [], tools: [], mode: { permissionMode: 'default', interactionMode: 'default' } }
    }
}

/**
 * A real bridge over a fake WS: `changesByFrame` lets a test make an event
 * frame report a stream delta, a stream desync or a log gap, as the real
 * core would.
 */
function realBridge(changesByFrame: (frameJson: string) => StateChange[] = () => []) {
    const views: Record<string, unknown> = { [SID]: rawView() }
    const recorder = createFetchRecorder((req) => {
        if (req.path === `/api/v1/sessions/${SID}/snapshot`) return { body: snapshotBody() }
        if (req.path === `/api/v1/sessions/${SID}` && req.method === 'GET') return { body: { session: dtoJson() } }
        if (req.path === '/api/v1/sessions') return { body: { sessions: [dtoJson()], nextCursor: null } }
        if (req.path === '/api/v1/sessions/s1/messages') return { body: { messages: [] } }
        return { status: 404, body: { error: { code: 'not_found', message: 'no' } } }
    })
    const sockets: EmulatedSocket[] = []
    const options: BerryCoreBridgeOptions = {
        config: { hubBaseUrl: HUB, token: TOKEN },
        loadClient: async (factory) =>
            createEmulatedClient({
                hubBaseUrl: factory.hubBaseUrl,
                token: factory.token,
                fetchImpl: recorder.fetchImpl,
                views,
                sockets,
                snapshotChanges: [{ type: 'snapshot_applied', sessionId: SID, epoch: 1 }],
                changesByFrame
            }).client,
        reconnect: { baseDelayMs: 5, factor: 1, maxDelayMs: 20, jitter: 0 },
        now: () => 1_000
    }
    return { bridge: new BerryCoreBridge(options), ws: { sockets }, requests: recorder.requests }
}

async function openFullSession(
    bridge: BerryCoreBridge,
    ws: { sockets: EmulatedSocket[] },
    onEvent: (event: Record<string, unknown>) => void,
    onStreamGap: (sessionId: string) => void
) {
    const subscription = subscribeCoreEvents({
        bridge,
        scope: 'full',
        sessionId: SID,
        heartbeatMs: 0,
        onEvent: (event) => { onEvent(event as unknown as Record<string, unknown>) },
        onDisconnect: () => {},
        onStreamGap
    })
    await waitUntil(() => ws.sockets.length > 0)
    const socket = ws.sockets[0]!
    socket.open()
    const hello = socket.framesByMethod('client.hello')[0]!
    socket.receive({ id: hello.id, result: { hubVersion: 'hub-1', protocolVersion: 1, apiVersion: 1 } })
    await waitUntil(() => ws.sockets.length > 0 && socket.framesByMethod('client.subscribe').length > 0)
    return { subscription, socket }
}

afterEach(() => {
    vi.useRealTimers()
})

describe('M7.4 invariants — signals never void a window', () => {
    it('stream deltas, desync, log gaps, event-gap and snapshot-required never send messages-invalidated', async () => {
        const { bridge, ws } = realBridge((frameJson) => {
            const frame = JSON.parse(frameJson) as { method?: string; params?: { event?: { payload?: { type?: string } } } }
            const type = frame.params?.event?.payload?.type
            if (frame.method === 'hub.event' && type === 'message.delta') {
                return [{
                    type: 'stream_delta', sessionId: SID, streamId: 'st1', kind: 'text',
                    offset: 5, delta: ' 你好', revision: 1
                }]
            }
            if (frame.method === 'hub.event' && type === 'test.desync') {
                return [
                    { type: 'stream_desync', sessionId: SID, streamId: 'st1' },
                    { type: 'needs_resync', sessionId: SID, reason: 'stream_offset_mismatch:st1' }
                ]
            }
            if (frame.method === 'hub.event' && type === 'test.gap') {
                return [{ type: 'needs_resync', sessionId: SID, reason: 'seq_gap:4->6' }]
            }
            return []
        })
        const events: Array<Record<string, unknown>> = []
        const gaps: string[] = []
        const { subscription, socket } = await openFullSession(bridge, ws, (e) => events.push(e), (id) => gaps.push(id))
        await waitUntil(() => events.some((event) => event.type === 'connection-changed'))
        events.length = 0

        const berry = (seq: number, payload: Record<string, unknown>, timestamp: number) => ({
            eventId: `ev-${seq}`, sessionId: SID, epoch: 1, seq, timestamp, payload
        })
        // 1) Streaming deltas: only the stream gap (if any) is the window's business.
        for (let i = 0; i < 5; i += 1) {
            socket.receive({
                method: 'hub.event',
                params: { sessionId: SID, event: berry(61 + i, { type: 'message.delta', stream: { streamId: 'st1', kind: 'text' }, offset: 0, delta: 'x' }, 1_000 + i) }
            })
        }
        await flushMicrotasks()
        // 2) A stream whose offsets disagree, 3) a hole in the log.
        socket.receive({ method: 'hub.event', params: { sessionId: SID, event: berry(70, { type: 'test.desync' }, 2_000) } })
        socket.receive({ method: 'hub.event', params: { sessionId: SID, event: berry(71, { type: 'test.gap' }, 2_001) } })
        // 4) The hub's own gap and snapshot-required frames.
        socket.receive({ method: 'hub.event-gap', params: { sessionId: SID } })
        socket.receive({ method: 'hub.snapshot-required', params: { sessionId: SID, reason: 'epoch_changed' } })
        await flushMicrotasks()
        await waitUntil(() => gaps.length > 0, 300)
        await flushMicrotasks()

        // The gap is announced for the opened session (its tail is caught up),
        // and none of it ever asks the old shell to void and rebuild the window.
        expect(gaps).toContain(SID)
        expect(events.some((event) => event.type === 'messages-invalidated')).toBe(false)

        // 5) A reconnect with a gap resumes from the tail, not a fresh window.
        const before = events.length
        socket.serverClose(1006, 'network down')
        await waitUntil(() => ws.sockets.length > 1, 300)
        const second = ws.sockets[1]!
        second.open()
        const hello2 = second.framesByMethod('client.hello')[0]!
        second.receive({ id: hello2.id, result: { hubVersion: 'hub-1', protocolVersion: 1, apiVersion: 1 } })
        await waitUntil(() => events.slice(before).some((event) => event.type === 'connection-changed'))
        expect(events.some((event) => event.type === 'messages-invalidated')).toBe(false)
        expect(events.slice(before).some((event) => event.type === 'messages-invalidated')).toBe(false)

        subscription.dispose()
        bridge.dispose()
    })

    it('a streaming turn asks for no snapshot per delta', async () => {
        const { bridge, ws, requests } = realBridge((frameJson) => {
            const frame = JSON.parse(frameJson) as { method?: string; params?: { event?: { payload?: { type?: string } } } }
            if (frame.method === 'hub.event' && frame.params?.event?.payload?.type === 'message.delta') {
                return [{
                    type: 'stream_delta', sessionId: SID, streamId: 'st1', kind: 'text',
                    offset: 1, delta: 'x', revision: 1
                }]
            }
            return []
        })
        const events: Array<Record<string, unknown>> = []
        const { subscription, socket } = await openFullSession(bridge, ws, (e) => events.push(e), () => {})
        await waitUntil(() => events.some((event) => event.type === 'connection-changed'))
        const snapshotsBefore = requests.filter((req) => req.path.endsWith('/snapshot')).length

        for (let i = 0; i < 60; i += 1) {
            socket.receive({
                method: 'hub.event',
                params: {
                    sessionId: SID,
                    event: {
                        eventId: `d-${i}`, sessionId: SID, epoch: 1, seq: 61 + i, timestamp: 1_000 + i,
                        payload: { type: 'message.delta', stream: { streamId: 'st1', kind: 'text' }, offset: 0, delta: 'x' }
                    }
                }
            })
        }
        await flushMicrotasks()
        const snapshotsAfter = requests.filter((req) => req.path.endsWith('/snapshot')).length
        expect(snapshotsAfter).toBe(snapshotsBefore)
        expect(events.some((event) => event.type === 'stream-delta')).toBe(true)

        subscription.dispose()
        bridge.dispose()
    })
})

describe('M7.4 invariants — a page of a long session feeds the real window store', () => {
    function timelineHandler(): FakeHttpHandler {
        const rows = [
            { kind: 'message', seq: 300, id: 'm1', localId: null, role: 'user', content: { type: 'text', text: '问题' }, createdAt: 3_000, invokedAt: 3_000, deliveryState: 'dispatched' },
            { kind: 'reasoning', seq: 310, id: 'think-1', streamId: 'think-1', itemId: null, startedAt: 3_100, settledAt: 3_110, text: '想了想' },
            { kind: 'toolCall', seq: 320, callId: 'call-1', startedAt: 3_200, tool: { callId: 'call-1', name: 'Read', status: 'in_progress', input: { file: 'a' } } },
            { kind: 'toolResult', seq: 330, callId: 'call-1', completedAt: 3_300, tool: { callId: 'call-1', name: 'Read', status: 'completed', output: 'ok' } },
            { kind: 'message', seq: 340, id: 'a1', localId: null, role: 'assistant', content: { type: 'text', text: '答案' }, createdAt: 3_400, invokedAt: null, deliveryState: 'sent' }
        ]
        return (req) => {
            if (req.path === '/api/v1/sessions') {
                return { body: { sessions: [dtoJson()], nextCursor: null } }
            }
            if (req.path === `/api/v1/sessions/${SID}` && req.method === 'GET') {
                return { body: { session: dtoJson() } }
            }
            if (req.path === `/api/v1/sessions/${SID}/snapshot`) {
                return { body: snapshotBody() }
            }
            if (req.path === `/api/v1/sessions/${SID}/timeline`) {
                return {
                    body: {
                        kind: 'timeline', epoch: 1, rows,
                        nextBefore: null, nextAfter: null, hasMoreBefore: false, hasMoreAfter: false,
                        head: { seq: 340, at: 3_400 }, lastSeq: 60, transcriptSeq: 340
                    }
                }
            }
            return { status: 404, body: { error: { code: 'not_found', message: 'no' } } }
        }
    }

    it('opens the window from the bridge page and reconciles it without losing a row', async () => {
        const recorder = createFetchRecorder(timelineHandler())
        const views: Record<string, unknown> = { [SID]: rawView() }
        const sockets: EmulatedSocket[] = []
        const storage = createMemoryStorage()
        const config = resolveCoreConfig({
            env: {},
            location: { origin: HUB, protocol: 'https:', search: '?core=rust' },
            storage,
            sessionStorage: createMemoryStorage()
        })
        const facade = createCoreFacade({
            config,
            fetchImpl: recorder.fetchImpl,
            loadClient: async (factory) =>
                createEmulatedClient({
                    hubBaseUrl: factory.hubBaseUrl,
                    token: factory.token,
                    fetchImpl: recorder.fetchImpl,
                    views,
                    sockets
                }).client,
            storage,
            now: () => 4_000
        })
        const api = new ApiClient(TOKEN, { baseUrl: OLD, legacyTransport: facade })

        sessionStorage.clear()
        resetReconcilePageForTests()
        clearMessageWindow(SID)
        activateMessageWindow(SID, { reconcileAfterFirstPage: true })
        // First page, then the reconcile that follows it, then one more sync.
        await syncTailMessages(api, SID)
        await syncTailMessages(api, SID)
        await syncTailMessages(api, SID)

        const state = getMessageWindowState(SID)
        const ids = state.messages.map((message) => message.id)
        // The page's rows are all in the window: two messages plus the tool
        // call, its result (with the image row, if any) and the thinking row.
        expect(ids).toContain('m1')
        expect(ids).toContain('tool-call:call-1')
        expect(ids).toContain('tool-result:call-1')
        expect(ids).toContain('live-stream:think-1')
        expect(ids).toContain('a1')
        const openedCount = state.messages.length
        expect(openedCount).toBeGreaterThanOrEqual(5)

        // Another reconcile against the same bridge page keeps every row.
        await syncTailMessages(api, SID)
        const after = getMessageWindowState(SID)
        expect(after.messages.length).toBeGreaterThanOrEqual(openedCount)
        expect(after.messages.map((message) => message.id)).toEqual(expect.arrayContaining(ids))

        // The page asked the hub for the timeline, not the old /messages or
        // /transcript endpoints.
        expect(recorder.requests.some((req) => req.path === `/api/v1/sessions/${SID}/timeline`)).toBe(true)
        expect(recorder.requests.some((req) => req.path === `/api/v1/sessions/${SID}/messages`)).toBe(false)
        expect(recorder.requests.some((req) => req.path === `/api/v1/sessions/${SID}/transcript`)).toBe(false)

        clearMessageWindow(SID)
        sessionStorage.clear()
    })
})
