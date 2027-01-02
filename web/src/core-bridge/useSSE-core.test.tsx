import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderHook, waitFor } from '@testing-library/react'
import { createElement, type ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useSSE } from '@/hooks/useSSE'
import { getMessageWindowState } from '@/lib/message-window-store'
import { queryKeys } from '@/lib/query-keys'
import { resolveCoreConfig } from '@/core/mode'
import { __resetDefaultCoreFacadeForTests, __setDefaultCoreFacadeForTests, createCoreFacade } from './facade'
import type { NormalizedSessionView } from './projections'
import {
    createFetchRecorder,
    createMemoryStorage,
    waitUntil,
    type FakeHttpHandler
} from './__fixtures__/test-doubles'
import { createEmulatedClient, type EmulatedSocket } from './__fixtures__/emulated-client'

const HUB = 'https://hub.test'

function rawView(overrides: Partial<NormalizedSessionView> = {}): NormalizedSessionView {
    return {
        sessionId: 's1',
        epoch: 1,
        cursor: null,
        lastSeq: 0,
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
        diffs: [],
        ...overrides
    }
}

function createCoreHarness(overrideHandler?: FakeHttpHandler) {
    const storage = createMemoryStorage()
    const config = resolveCoreConfig({
        env: {},
        location: { origin: HUB, protocol: 'https:', search: '?core=rust' },
        storage,
        sessionStorage: createMemoryStorage()
    })
    const views: Record<string, unknown> = {
        s1: rawView({ streams: [{ streamId: 'st1', kind: 'text', text: 'hi 😀' }] })
    }
    const handler: FakeHttpHandler = (req) => {
        if (overrideHandler) {
            const custom = overrideHandler(req)
            if (custom && (custom as { status?: number }).status !== 404) return custom
        }
        if (req.path === '/api/v1/sessions/s1/snapshot') {
            return {
                body: {
                    session: { id: 's1', namespace: 'default', title: 'Session one', epoch: 1, lastSeq: 0, createdAt: 100, updatedAt: 200 },
                    cursor: { epoch: 1, seq: 0 },
                    recentEvents: [],
                    state: { pendingPermissions: [], questions: [], tools: [] }
                }
            }
        }
        if (req.path === '/api/v1/sessions') return { body: { sessions: [], nextCursor: null } }
        return { status: 404, body: { error: { code: 'not_found', message: 'no' } } }
    }
    const recorder = createFetchRecorder(handler)
    const sockets: EmulatedSocket[] = []
    const facade = createCoreFacade({
        config,
        fetchImpl: recorder.fetchImpl,
        loadClient: async (factory) =>
            createEmulatedClient({
                hubBaseUrl: factory.hubBaseUrl,
                token: factory.token,
                fetchImpl: recorder.fetchImpl,
                views,
                sockets,
                changesByFrame: (frameJson) => {
                    const frame = JSON.parse(frameJson) as { params?: { event?: { payload?: Record<string, unknown> } } }
                    const payload = frame.params?.event?.payload
                    if (payload?.type === 'message.delta') {
                        const view = views.s1 as { streams?: unknown[] }
                        view.streams = [{ streamId: 'st1', kind: 'text', text: 'hi 😀 你好' }]
                        // The real core answers a delta frame with the delta it took.
                        return [{
                            type: 'stream_delta',
                            sessionId: 's1',
                            streamId: 'st1',
                            kind: 'text',
                            offset: 0,
                            delta: typeof payload.delta === 'string' ? payload.delta : '',
                            revision: 1
                        }]
                    }
                    if (typeof payload?.type === 'string' && payload.type.startsWith('tool.') && payload.type !== 'tool.diff') {
                        const view = views.s1 as { tools?: Array<Record<string, unknown>> }
                        const tool = payload.tool as Record<string, unknown> | undefined
                        if (tool && typeof tool.callId === 'string') {
                            const tools = view.tools ?? []
                            const index = tools.findIndex((entry) => entry.callId === tool.callId)
                            if (index >= 0) tools[index] = { ...tools[index], ...tool }
                            else tools.push(tool)
                            view.tools = tools
                        }
                    }
                    return []
                }
            }).client,
        storage,
        now: () => 1_000
    })
    return { facade, ws: { sockets }, views }
}

function welcome(socket: EmulatedSocket): void {
    socket.open()
    const hello = socket.framesByMethod('client.hello')[0]!
    socket.receive({ id: hello.id, result: { hubVersion: 'hub-1', protocolVersion: 1, apiVersion: 1 } })
}

afterEach(() => {
    __resetDefaultCoreFacadeForTests()
    sessionStorage.clear()
    window.history.replaceState(null, '', '/')
    vi.unstubAllGlobals()
})

describe('useSSE — core mode branch (no EventSource)', () => {
    it('subscribes to the Rust Core bridge for a session, drives SyncEvent handling, and reports connection', async () => {
        window.history.replaceState(null, '', '/?core=rust')
        sessionStorage.clear()
        const eventSources: string[] = []
        vi.stubGlobal('EventSource', class FakeEventSource {
            constructor(url: string) { eventSources.push(url) }
            close() { /* noop */ }
        })

        const { facade, ws } = createCoreHarness()
        __setDefaultCoreFacadeForTests(facade)
        const queryClient = new QueryClient()
        const wrapper = ({ children }: { children: ReactNode }) =>
            createElement(QueryClientProvider, { client: queryClient }, children)
        const connects: Array<{ resumed: boolean; initial: boolean; sessionId: string | null }> = []
        const disconnects: string[] = []
        const events: string[] = []
        const hook = renderHook(() => useSSE({
            enabled: true,
            token: 'tok-test',
            baseUrl: 'https://old.test',
            subscription: { sessionId: 's1' },
            scope: 'full',
            streamDelta: true,
            onEvent: (event) => { events.push(event.type) },
            onConnect: (info) => { connects.push(info) },
            onDisconnect: (reason) => { disconnects.push(reason) }
        }), { wrapper })

        await waitUntil(() => ws.sockets.length > 0)
        const socket = ws.sockets[0]!
        welcome(socket)

        await waitFor(() => expect(hook.result.current.subscriptionId).toBe('core:s1'))
        expect(eventSources).toEqual([]) // no legacy EventSource was created
        expect(connects[0]).toMatchObject({ resumed: true, initial: true, sessionId: 's1' })
        expect(disconnects).toEqual([])

        // Live WS frame flows through handleSyncEvent into the old message window.
        const event = {
            eventId: 'e1', sessionId: 's1', epoch: 1, seq: 1, timestamp: 1_500,
            payload: { type: 'message.delta', stream: { streamId: 'st1', kind: 'text' }, offset: 4, delta: ' 你好' }
        }
        socket.receive({ method: 'hub.event', params: { sessionId: 's1', event } })
        await waitFor(() => expect(events).toContain('stream-delta'))
        const deltaEvent = events.includes('stream-delta')
        expect(deltaEvent).toBe(true)
        await waitFor(() => {
            const state = getMessageWindowState('s1')
            const live = state.messages.find((m) => m.id === 'live-stream:st1')
            expect(live).toBeTruthy()
        })
        const live = getMessageWindowState('s1').messages.find((m) => m.id === 'live-stream:st1')
        expect(JSON.stringify(live?.content)).toContain('hi 😀 你好')

        hook.unmount()
        expect(socket.framesByMethod('client.unsubscribe').length).toBeGreaterThanOrEqual(1)
    })

    it('global scope reports connection-changed, forwards notice toasts, and never creates an EventSource', async () => {
        window.history.replaceState(null, '', '/?core=rust')
        sessionStorage.clear()
        const eventSources: string[] = []
        vi.stubGlobal('EventSource', class FakeEventSource {
            constructor(url: string) { eventSources.push(url) }
            close() { /* noop */ }
        })
        const { facade, ws } = createCoreHarness()
        __setDefaultCoreFacadeForTests(facade)
        const queryClient = new QueryClient()
        const wrapper = ({ children }: { children: ReactNode }) =>
            createElement(QueryClientProvider, { client: queryClient }, children)
        const connects: Array<{ resumed: boolean; initial: boolean; sessionId: string | null }> = []
        const toasts: Array<{ data?: Record<string, unknown> }> = []
        const hook = renderHook(() => useSSE({
            enabled: true,
            token: 'tok-test',
            baseUrl: 'https://old.test',
            subscription: { all: true },
            scope: 'global',
            summaryOnly: true,
            onEvent: () => {},
            onToast: (event) => { toasts.push(event as unknown as { data?: Record<string, unknown> }) },
            onConnect: (info) => { connects.push(info) }
        }), { wrapper })

        await waitUntil(() => ws.sockets.length > 0)
        welcome(ws.sockets[0]!)
        await waitFor(() => expect(hook.result.current.subscriptionId).toBe('core-global'))
        expect(eventSources).toEqual([])
        expect(connects[0]).toMatchObject({ resumed: false, sessionId: null })

        // A hub notice projects to a legacy toast; the global subscription forwards it to App's onToast path.
        ws.sockets[0]!.receive({
            method: 'hub.event',
            params: {
                sessionId: 's1',
                event: {
                    eventId: 'notice-1', sessionId: 's1', epoch: 1, seq: 9, timestamp: 2_000,
                    payload: { type: 'notice', severity: 'warning', title: 'Heads up', message: 'Compaction is near' }
                }
            }
        })
        await waitFor(() => expect(toasts).toHaveLength(1))
        expect(toasts[0]!.data).toEqual({
            title: 'Heads up', body: 'Compaction is near', sessionId: 's1', url: ''
        })
        hook.unmount()
    })

    it('projects live tool.started/completed frames into the old message window as tool-call / tool-result rows', async () => {
        window.history.replaceState(null, '', '/?core=rust')
        sessionStorage.clear()
        const { facade, ws } = createCoreHarness()
        __setDefaultCoreFacadeForTests(facade)
        const queryClient = new QueryClient()
        const wrapper = ({ children }: { children: ReactNode }) =>
            createElement(QueryClientProvider, { client: queryClient }, children)
        const hook = renderHook(() => useSSE({
            enabled: true,
            token: 'tok-test',
            baseUrl: 'https://old.test',
            subscription: { sessionId: 's1' },
            scope: 'full',
            streamDelta: true,
            onEvent: () => {},
            onConnect: () => {},
            onDisconnect: () => {}
        }), { wrapper })
        await waitUntil(() => ws.sockets.length > 0)
        const socket = ws.sockets[0]!
        welcome(socket)
        await waitFor(() => expect(hook.result.current.subscriptionId).toBe('core:s1'))

        socket.receive({
            method: 'hub.event',
            params: {
                sessionId: 's1',
                event: {
                    eventId: 'tool-e1', sessionId: 's1', epoch: 1, seq: 1, timestamp: 1_500,
                    payload: { type: 'tool.started', tool: { callId: 'c1', name: 'Bash', status: 'in_progress', input: { command: 'ls' } } }
                }
            }
        })
        await waitFor(() => {
            const ids = getMessageWindowState('s1').messages.map((m) => m.id)
            expect(ids).toContain('tool-call:c1')
        })
        socket.receive({
            method: 'hub.event',
            params: {
                sessionId: 's1',
                event: {
                    eventId: 'tool-e2', sessionId: 's1', epoch: 1, seq: 2, timestamp: 1_800,
                    payload: { type: 'tool.completed', tool: { callId: 'c1', name: 'Bash', status: 'completed', input: { command: 'ls' }, output: 'ok' } }
                }
            }
        })
        await waitFor(() => {
            const message = getMessageWindowState('s1').messages.find((m) => m.id === 'tool-result:c1')
            expect(message).toBeTruthy()
        })
        const rows = getMessageWindowState('s1').messages
        const call = rows.find((m) => m.id === 'tool-call:c1')!
        const result = rows.find((m) => m.id === 'tool-result:c1')!
        expect(JSON.stringify(call.content)).toContain('"type":"tool_use"')
        expect(JSON.stringify(result.content)).toContain('"tool_use_id":"c1"')
        hook.unmount()
    })

    it('replays snapshot SessionView.tools into the old message window at open', async () => {
        window.history.replaceState(null, '', '/?core=rust')
        sessionStorage.clear()
        const { facade, ws, views } = createCoreHarness((req) => {
            if (req.path === '/api/v1/sessions/s1/snapshot') {
                return {
                    body: {
                        session: { id: 's1', namespace: 'default', title: 'Session one', epoch: 1, lastSeq: 2, createdAt: 100, updatedAt: 200 },
                        cursor: { epoch: 1, seq: 2 },
                        recentEvents: [
                            { eventId: 'e1', sessionId: 's1', epoch: 1, seq: 1, timestamp: 100, channel: 'transcript', origin: 'live', source: { kind: 'agent', agent: 'claude' }, payload: { type: 'tool.started', tool: { callId: 'hist-1', name: 'Bash', status: 'in_progress', input: { command: 'pwd' } } } },
                            { eventId: 'e2', sessionId: 's1', epoch: 1, seq: 2, timestamp: 200, channel: 'transcript', origin: 'live', source: { kind: 'agent', agent: 'claude' }, payload: { type: 'tool.completed', tool: { callId: 'hist-1', name: 'Bash', status: 'completed', input: { command: 'pwd' }, output: '/repo' } } }
                        ],
                        state: { pendingPermissions: [], questions: [], tools: [{ callId: 'hist-1', name: 'Bash', status: 'completed', input: { command: 'pwd' }, output: '/repo' }] }
                    }
                }
            }
            return undefined as never
        })
        views.s1 = rawView({
            tools: [{ callId: 'hist-1', name: 'Bash', status: 'completed', input: { command: 'pwd' }, output: '/repo' }]
        })
        __setDefaultCoreFacadeForTests(facade)
        const queryClient = new QueryClient()
        const wrapper = ({ children }: { children: ReactNode }) =>
            createElement(QueryClientProvider, { client: queryClient }, children)
        const hook = renderHook(() => useSSE({
            enabled: true,
            token: 'tok-test',
            baseUrl: 'https://old.test',
            subscription: { sessionId: 's1' },
            scope: 'full',
            streamDelta: true,
            onEvent: () => {},
            onConnect: () => {},
            onDisconnect: () => {}
        }), { wrapper })
        await waitUntil(() => ws.sockets.length > 0)
        welcome(ws.sockets[0]!)
        await waitFor(() => expect(hook.result.current.subscriptionId).toBe('core:s1'))
        await waitFor(() => {
            const ids = getMessageWindowState('s1').messages.map((m) => m.id)
            expect(ids).toContain('tool-call:hist-1')
            expect(ids).toContain('tool-result:hist-1')
        })
        const result = getMessageWindowState('s1').messages.find((m) => m.id === 'tool-result:hist-1')!
        expect(JSON.stringify(result.content)).toContain('"tool_use_id":"hist-1"')
        expect(JSON.stringify(result.content)).toContain('/repo')
        hook.unmount()
    })

    it('a list change the hub tells of renames the row the App keeps in its list', async () => {
        window.history.replaceState(null, '', '/?core=rust')
        sessionStorage.clear()
        let sessions: Record<string, unknown>[] = [
            { id: 's1', namespace: 'default', title: 'One', epoch: 1, lastSeq: 1, createdAt: 100, updatedAt: 200, status: 'active' }
        ]
        const { facade, ws } = createCoreHarness((req) => (
            req.path === '/api/v1/sessions'
                ? { body: { sessions, nextCursor: null } }
                : { status: 404, body: { error: { code: 'not_found', message: 'no' } } }
        ))
        __setDefaultCoreFacadeForTests(facade)
        const queryClient = new QueryClient()
        queryClient.setQueryData(queryKeys.sessions, {
            sessions: [{ id: 's1', namespace: 'default', metadata: { name: 'One' }, updatedAt: 200 } as never]
        })
        const wrapper = ({ children }: { children: ReactNode }) =>
            createElement(QueryClientProvider, { client: queryClient }, children)
        const hook = renderHook(() => useSSE({
            enabled: true,
            token: 'tok-test',
            baseUrl: 'https://old.test',
            subscription: { all: true },
            scope: 'global',
            summaryOnly: true,
            onEvent: () => {},
            onConnect: () => {}
        }), { wrapper })
        await waitUntil(() => ws.sockets.length > 0)
        const socket = ws.sockets[0]!
        welcome(socket)
        await waitFor(() => expect(hook.result.current.subscriptionId).toBe('core-global'))
        const notice = (): void => socket.receive({ method: 'hub.sessions.changed', params: { sessions: [{ sessionId: 's1', reasons: ['session'] }] } })
        const rowName = (): unknown => {
            const data = queryClient.getQueryData<{ sessions: Array<{ id: string; metadata: { name?: string } | null }> }>(queryKeys.sessions)
            return data?.sessions.find((row) => row.id === 's1')?.metadata?.name
        }

        // The first reading is the baseline; the one after a change announces the row.
        notice()
        await new Promise((resolve) => setTimeout(resolve, 500))
        sessions = [{ ...sessions[0]!, title: 'One renamed', updatedAt: 300 }]
        notice()
        await new Promise((resolve) => setTimeout(resolve, 600))
        await waitFor(() => expect(rowName()).toBe('One renamed'))
        hook.unmount()
    })
})
