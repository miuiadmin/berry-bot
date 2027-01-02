/**
 * W1.6 tests: legacy data-layer routes added for core mode — feature
 * degradation, New Session spawn/availability, model discovery, search,
 * message context, settings/usage, scratchlist/upload and safe empty states.
 */

import { describe, expect, it, vi } from 'vitest'
import { createCoreFacade } from './facade'
import { resolveCoreConfig } from '@/core/mode'
import { projectSessionSummary } from './projections'
import {
    createFetchRecorder,
    createMemoryStorage,
    type FakeHttpHandler,
    type RecordedRequest
} from './__fixtures__/test-doubles'
import { createEmulatedClient, type EmulatedSocket } from './__fixtures__/emulated-client'

const HUB = 'https://hub.test'
const NOW = 1_111

interface Harness {
    facade: ReturnType<typeof createCoreFacade>
    requests: RecordedRequest[]
    rawBodies: unknown[]
    views: Record<string, unknown>
    ws: { sockets: EmulatedSocket[] }
}

function dtoOf(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        id,
        namespace: 'default',
        machineId: null,
        tag: null,
        agent: 'claude',
        model: 'sonnet',
        cwd: '/work',
        status: 'active',
        title: `Session ${id}`,
        titleLocked: false,
        pinned: false,
        unreadCount: 0,
        lastReadSeq: 0,
        epoch: 7,
        lastSeq: 50,
        createdAt: 100,
        updatedAt: 200,
        lastEventAt: 200,
        metadata: {},
        ...overrides
    }
}

function createHarness(handler: FakeHttpHandler, options: { search?: string; onRawBody?: (body: unknown) => void } = {}): Harness {
    const storage = createMemoryStorage()
    const config = resolveCoreConfig({
        env: {},
        location: { origin: HUB, protocol: 'https:', search: options.search ?? '?core=rust' },
        storage,
        sessionStorage: createMemoryStorage()
    })
    const rawBodies: unknown[] = []
    const recorder = createFetchRecorder(handler)
    const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        if (init && typeof init.body !== 'string' && init.body !== undefined && init.body !== null) {
            rawBodies.push(init.body)
            options.onRawBody?.(init.body)
        }
        return await recorder.fetchImpl(input, init)
    }
    const views: Record<string, unknown> = {}
    const sockets: EmulatedSocket[] = []
    const facade = createCoreFacade({
        config,
        fetchImpl,
        loadClient: async (factory) =>
            createEmulatedClient({
                hubBaseUrl: factory.hubBaseUrl,
                token: factory.token,
                fetchImpl,
                views,
                sockets
            }).client,
        storage,
        now: () => NOW
    })
    return { facade, requests: recorder.requests, rawBodies, views, ws: { sockets } }
}

async function call(
    h: Harness,
    method: string,
    path: string,
    options: { body?: unknown; rawBody?: Uint8Array; token?: string | null } = {}
): Promise<{ status: number; json: Record<string, unknown>; body: string }> {
    const token = Object.prototype.hasOwnProperty.call(options, 'token') ? options.token : 'tok-test'
    const res = await h.facade.handleLegacy({
        method,
        path,
        body: options.rawBody !== undefined
            ? options.rawBody
            : (options.body === undefined ? null : JSON.stringify(options.body)),
        token: token ?? null,
        timeoutMs: null
    })
    return { status: res.status, body: res.body, json: res.body ? JSON.parse(res.body) as Record<string, unknown> : {} }
}

function basicHub(overrides: FakeHttpHandler = () => ({ status: 404, body: { error: { code: 'not_found', message: 'no' } } })): FakeHttpHandler {
    return async (req) => {
        // Overrides win over the defaults (a handler's own fallback 404 uses
        // message 'no'; that means "not handled here").
        const result = await overrides(req)
        if (!(result && result.status === 404 && typeof result.body === 'object' && result.body !== null
            && (result.body as { error?: { message?: unknown } }).error?.message === 'no')) {
            return result
        }
        if (req.path === '/health') return { body: { status: 'ok', version: 'v-core-test', protocolVersion: 1, apiVersion: 1 } }
        if (req.path === '/api/v1/features') {
            return { body: { features: [{ name: 'files', enabled: true }, { name: 'voice', enabled: false }, { name: 'githubProxy', enabled: false }, { name: 'telemetry', enabled: true }] } }
        }
        if (req.path === '/api/v1/machines') return { body: { machines: [] } }
        if (req.path === '/api/v1/sessions' && req.method === 'GET') return { body: { sessions: [], nextCursor: null } }
        return { status: 404, body: { error: { code: 'not_found', message: 'no' } } }
    }
}

describe('W1.6 feature degradation (features / bootstrap)', () => {
    it('maps hub features onto the legacy 6-key payload and disables the old telemetry uplink', async () => {
        const h = createHarness(basicHub())
        const res = await call(h, 'GET', '/api/features')
        expect(res.status).toBe(200)
        expect(res.json).toMatchObject({
            githubPrAwareness: { enabled: false, source: 'default' },
            inputTranslation: { available: false },
            telemetry: false,
            telemetryLevel: 0
        })
        expect(res.json.prChipDisplay).toBeTruthy()
        expect(res.json.toolSemantics).toBeUndefined()
    })

    it('bootstrap carries the projected features and never clientCapabilities', async () => {
        const h = createHarness(basicHub())
        const res = await call(h, 'GET', '/api/bootstrap?jobStates=true')
        expect(res.status).toBe(200)
        expect(res.json.clientCapabilities).toBeUndefined()
        expect(res.json.features).toMatchObject({ telemetry: false, telemetryLevel: 0, inputTranslation: { available: false } })
        expect(Array.isArray(res.json.sessions)).toBe(true)
        expect(Array.isArray(res.json.machines)).toBe(true)
    })

    it('PATCH /api/features is a 200 no-op returning the current projected payload', async () => {
        const h = createHarness(basicHub())
        const res = await call(h, 'PATCH', '/api/features', { body: { githubPrAwareness: true } })
        expect(res.status).toBe(200)
        expect(res.json.githubPrAwareness).toEqual({ enabled: false, source: 'default' })
        expect(h.requests.some((r) => r.method === 'PATCH')).toBe(false)
    })
})

describe('Web Push and the page\'s visibility on the hub', () => {
    it("tells the hub over the page's connection that the page is on screen or hidden", async () => {
        const visibility = vi.spyOn(document, 'visibilityState', 'get')
        visibility.mockReturnValue('hidden')
        try {
            const h = createHarness(basicHub())
            const reported = await call(h, 'POST', '/api/visibility', { body: { subscriptionId: 'sub-1', visibility: 'hidden' } })
            expect(reported.json).toEqual({ ok: true })
            const bridge = h.facade.ensureBridge('tok-test')
            await bridge.connect()
            const socket = h.ws.sockets[0]!
            socket.open()
            const hello = socket.frames().find((frame) => frame.method === 'client.hello')!
            // The client sends what it stored once the connection is open.
            socket.receive({ id: hello.id, result: { hubVersion: 'hub-1', protocolVersion: 1, apiVersion: 1 } })
            expect(visibilityTold(socket)).toEqual([{ visible: false }])

            await call(h, 'POST', '/api/visibility', { body: { subscriptionId: 'sub-1', visibility: 'visible' } })
            expect(visibilityTold(socket)).toEqual([{ visible: false }, { visible: true }])
            // The same thing again is not said again.
            await call(h, 'POST', '/api/visibility', { body: { subscriptionId: 'sub-1', visibility: 'visible' } })
            expect(visibilityTold(socket)).toHaveLength(2)
            bridge.dispose()
        } finally {
            visibility.mockRestore()
        }
    })
})

function visibilityTold(socket: { framesByMethod(method: string): Array<Record<string, unknown>> }): unknown[] {
    return socket.framesByMethod('client.visibility').map((frame) => frame.params)
}

describe('session task fields on the session', () => {
    it('carries the session task count and next run from the hub onto the session', async () => {
        const h = createHarness(basicHub())
        const projected = projectSessionSummary(dtoOf('s1', { activeTaskCount: 2, nextTaskRunAt: 1_700_000 }))
        expect(projected).toMatchObject({ activeTaskCount: 2, nextTaskRunAt: 1_700_000 })
        // A hub that states nothing: none.
        expect(projectSessionSummary(dtoOf('s1'))).toMatchObject({ activeTaskCount: 0, nextTaskRunAt: null })
    })
})

describe('W1.6 scratchlist (the hub\'s drafts) and uploads (the hub\'s files)', () => {
    it('sendMessage accepts a legacy attachment whose path is a hub file id', async () => {
        const h = createHarness(basicHub((req) => {
            if (req.path === '/api/v1/sessions/s1/prompt' && req.method === 'POST') {
                return { status: 202, body: { commandId: 'c1', state: 'dispatched', error: null } }
            }
            return { status: 404, body: { error: { code: 'not_found', message: 'no' } } }
        }))
        const res = await call(h, 'POST', '/api/sessions/s1/messages', {
            body: {
                text: 'see attached',
                localId: 'l-9',
                attachments: [{ id: 'local-att-1', filename: 'a.txt', mimeType: 'text/plain', size: 5, path: 'file_abc123' }]
            }
        })
        expect(res.status).toBe(200)
        const promptReq = h.requests.find((r) => r.path === '/api/v1/sessions/s1/prompt')!
        expect(promptReq.body).toEqual({
            prompt: 'see attached',
            clientMessageId: 'l-9',
            attachments: [{ fileId: 'file_abc123', filename: 'a.txt', mime: 'text/plain', size: 5 }]
        })
    })
})

describe('W1.6 token changes rebuild the bridge', () => {
    it('a request with a different token disposes the previous bridge; ensureBridge creates a fresh one', async () => {
        const h = createHarness(basicHub())
        const first = h.facade.ensureBridge('tok-a')
        expect(h.facade.getBridge()).toBe(first)
        const health = await call(h, 'GET', '/health', { token: 'tok-b' })
        expect(health.status).toBe(200)
        expect(h.facade.getBridge()).toBeNull()
        const second = h.facade.ensureBridge('tok-b')
        expect(second).not.toBe(first)
        expect(second.getConnectionInfo().hasToken).toBe(true)
    })

    it('authenticate with a different token also closes the old bridge', async () => {
        const h = createHarness(basicHub((req) => {
            if (req.path === '/api/v1/auth/me') return { body: { user: null, scopes: 'admin' } }
            return { status: 404, body: { error: { code: 'not_found', message: 'no' } } }
        }))
        h.facade.ensureBridge('tok-old')
        expect(h.facade.getBridge()).not.toBeNull()
        await h.facade.authenticate({ accessToken: 'tok-new:work' })
        expect(h.facade.getBridge()).toBeNull()
    })
})
