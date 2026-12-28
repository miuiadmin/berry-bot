import { describe, expect, it } from 'vitest'
import {
    CoreFacade,
    __resetDefaultCoreFacadeForTests,
    __setDefaultCoreFacadeForTests,
    activeBridge,
    createCoreFacade,
    dispose,
    ensureSingletonBridge,
    getDefaultCoreFacade,
    isRustCoreEnabled,
    projectFeatures,
    projectMachine,
    toFetchResponse
} from './facade'
import { resolveCoreConfig, type CoreConfig } from './config'
import { projectSessionView } from './projections'
import type { CoreSessionViewModel, NormalizedSessionDto, NormalizedSessionView } from './projections'
import { CoreBridgeError } from './transport'
import { isSessionRecord } from '@/lib/protocolLite'
import { subscribeCoreEvents } from './events'
import {
    createFakeCore,
    createFakeWebSocketFactory,
    createFetchRecorder,
    createMemoryStorage,
    waitUntil,
    wrapLoadedCore,
    type FakeHttpHandler
} from './__fixtures__/test-doubles'

const HUB = 'https://hub.test'

function configFor(search = '?core=rust', hubOrigin = HUB): CoreConfig {
    return resolveCoreConfig({
        env: {},
        location: { origin: hubOrigin, protocol: 'https:', search },
        storage: createMemoryStorage(),
        sessionStorage: createMemoryStorage()
    })
}

function dtoOf(id: string, overrides: Partial<NormalizedSessionDto> = {}): NormalizedSessionDto {
    const now = overrides.updatedAt ?? 200
    return {
        id,
        namespace: 'default',
        machineId: null,
        availability: null,
        tag: null,
        agent: 'claude',
        model: 'm1',
        cwd: '/work',
        status: 'active',
        title: `Session ${id}`,
        titleLocked: false,
        pinned: false,
        pinnedAt: null,
        unreadCount: 0,
        lastReadSeq: 0,
        permissionMode: 'default',
        interactionMode: 'default',
        epoch: 7,
        lastSeq: 50,
        createdAt: 100,
        updatedAt: now,
        lastEventAt: now,
        lastUserMessageAt: null,
        metadata: {},
        activeTaskCount: null,
        nextTaskRunAt: null,
        ...overrides
    }
}

function rawViewOf(id: string, overrides: Partial<NormalizedSessionView> = {}): NormalizedSessionView {
    return {
        sessionId: id,
        epoch: 7,
        cursor: null,
        lastSeq: 50,
        title: `Session ${id}`,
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

interface Harness {
    facade: CoreFacade
    requests: ReturnType<typeof createFetchRecorder>['requests']
    views: Record<string, unknown>
    storage: ReturnType<typeof createMemoryStorage>
    ws: ReturnType<typeof createFakeWebSocketFactory>
}

function createHarness(
    handler: FakeHttpHandler,
    options: { search?: string; hubOrigin?: string; authMe?: Record<string, unknown> } = {}
): Harness {
    const storage = createMemoryStorage()
    const config = resolveCoreConfig({
        env: {},
        location: { origin: options.hubOrigin ?? HUB, protocol: 'https:', search: options.search ?? '?core=rust' },
        storage,
        sessionStorage: createMemoryStorage()
    })
    const recorder = createFetchRecorder((req) => {
        if (options.authMe && req.path === '/api/v1/auth/me') return { body: options.authMe }
        return handler(req)
    })
    const views: Record<string, unknown> = {}
    const fakeCore = createFakeCore({ views })
    const bundle = wrapLoadedCore(fakeCore)
    const ws = createFakeWebSocketFactory()
    const facade = createCoreFacade({
        config,
        fetchImpl: recorder.fetchImpl,
        webSocketFactory: ws.factory,
        loadCore: async () => bundle.loaded,
        storage,
        now: () => 1_111
    })
    return { facade, requests: recorder.requests, views, storage, ws }
}

async function call(
    facade: CoreFacade,
    method: string,
    path: string,
    options: { body?: unknown; token?: string | null; timeoutMs?: number | null } = {}
): Promise<{ status: number; json: Record<string, unknown>; body: string }> {
    const token = Object.prototype.hasOwnProperty.call(options, 'token') ? options.token : 'tok-test'
    const res = await facade.handleLegacy({
        method,
        path,
        body: options.body === undefined ? null : JSON.stringify(options.body),
        token: token ?? null,
        timeoutMs: options.timeoutMs
    })
    return {
        status: res.status,
        body: res.body,
        json: res.body ? JSON.parse(res.body) as Record<string, unknown> : {}
    }
}

function sessionHandler(overrides: { session?: Record<string, unknown>; messages?: unknown[]; queue?: unknown[] } = {}): FakeHttpHandler {
    return (req) => {
        if (req.path === '/health') return { body: { status: 'ok', version: 'hub-v1', protocolVersion: 1, apiVersion: 1, dbOk: true } }
        if (req.path === '/api/v1/features') {
            return { body: { features: [{ name: 'permissions', enabled: true }, { name: 'githubProxy', enabled: false }] } }
        }
        if (req.path === '/api/v1/machines') {
            return {
                body: {
                    machines: [
                        { id: 'm-on', namespace: 'default', name: 'Box A', runnerVersion: '0.2.0', capabilities: ['terminal'], onlineState: 'online', lastSeenAt: 500, createdAt: 100, updatedAt: 400 },
                        { id: 'm-off', namespace: 'default', name: null, runnerVersion: null, capabilities: null, onlineState: 'offline', lastSeenAt: null, createdAt: 110, updatedAt: 120 }
                    ]
                }
            }
        }
        if (req.path === '/api/v1/sessions') {
            return {
                body: {
                    sessions: [
                        { id: 's1', namespace: 'default', title: 'Session s1', epoch: 7, lastSeq: 50, createdAt: 100, updatedAt: 200, status: 'active', lastReadSeq: 10, unreadCount: 5, pinned: true, agent: 'claude', model: 'm1', cwd: '/work' },
                        { id: 's2', namespace: 'default', title: 'Session s2', epoch: 2, lastSeq: 3, createdAt: 100, updatedAt: 300, status: 'active', lastReadSeq: 0, unreadCount: 3, pinned: false }
                    ],
                    nextCursor: null
                }
            }
        }
        if (req.path === '/api/v1/sessions/s1' && req.method === 'GET') {
            return { body: { session: overrides.session ?? { ...dtoOf('s1'), title: 'Session s1', pinned: true, lastReadSeq: 10, unreadCount: 5 } } }
        }
        if (req.path === '/api/v1/sessions/s2' && req.method === 'GET') {
            return { body: { session: dtoOf('s2', { epoch: 2, lastSeq: 3, updatedAt: 300 }) } }
        }
        if (req.path === '/api/v1/sessions/s1/snapshot') {
            return { body: { session: { ...dtoOf('s1'), title: 'Session s1' }, cursor: { epoch: 7, seq: 50 }, recentEvents: [], state: { pendingPermissions: [], questions: [], tools: [] } } }
        }
        if (req.path === '/api/v1/sessions/s2/snapshot') {
            return { body: { session: dtoOf('s2', { epoch: 2, lastSeq: 3, updatedAt: 300 }), cursor: { epoch: 2, seq: 3 }, recentEvents: [], state: { pendingPermissions: [], questions: [], tools: [] } } }
        }
        if (req.path === '/api/v1/sessions/s1/messages' && req.method === 'GET') {
            return { body: { messages: overrides.messages ?? [] } }
        }
        if (req.path === '/api/v1/sessions/s1/messages' && req.method === 'POST') {
            return { status: 202, body: { commandId: 'cmd-1', state: 'dispatched', error: null } }
        }
        if (req.path === '/api/v1/sessions/s1/prompt' && req.method === 'POST') {
            return { status: 202, body: { commandId: 'cmd-prompt', state: 'dispatched', error: null } }
        }
        if (req.path === '/api/v1/sessions/s1/model' && req.method === 'POST') {
            return { body: { ok: true, model: null, sourceId: null, session: { ...dtoOf('s1') } } }
        }
        if (req.path === '/api/v1/machines') return { body: { machines: [] } }
        return { status: 404, body: { error: { code: 'not_found', message: 'not found' } } }
    }
}

function makeS1View(views: Record<string, unknown>, overrides: Partial<NormalizedSessionView> = {}): CoreSessionViewModel {
    const vm = projectSessionView(rawViewOf('s1', overrides), dtoOf('s1', { title: 'Session s1', pinned: true, lastReadSeq: 10, unreadCount: 5 }))
    if (!vm) throw new Error('bad view')
    views.s1 = rawViewOf('s1', overrides)
    return vm
}

describe('legacy route table — read routes', () => {
    it('GET /health, /api/features and /api/machines project legacy shapes', async () => {
        const h = createHarness(sessionHandler())
        const health = await call(h.facade, 'GET', '/health')
        expect(health.status).toBe(200)
        expect(health.json).toEqual({ status: 'ok', protocolVersion: 1, apiVersion: 1, version: 'hub-v1' })

        const features = await call(h.facade, 'GET', '/api/features')
        expect(features.json).toMatchObject({
            githubPrAwareness: { enabled: false, source: 'default' },
            inputTranslation: { available: false }
        })
        expect(features.json.prChipDisplay).toBeTruthy()

        const machines = await call(h.facade, 'GET', '/api/machines')
        const list = machines.json.machines as Array<Record<string, unknown>>
        expect(list).toHaveLength(2)
        expect(list[0]).toMatchObject({
            id: 'm-on', active: true, activeAt: 500, metadataVersion: 400, runnerState: { status: 'running' }
        })
        expect(list[0]!.metadata).toMatchObject({ host: 'Box A', displayName: 'Box A', happyCliVersion: '0.2.0', capabilities: ['terminal'] })
        expect(list[1]).toMatchObject({ id: 'm-off', active: false, metadataVersion: 120, runnerState: null })
        expect(list[1]!.metadata).toMatchObject({ host: 'm-off', happyCliVersion: '' })
    })

    it('a machine shows a semantic version as its CLI number and keeps the build label apart', async () => {
        // The machine picker used to read "CLI 3fb6040f": the runner's build
        // label had been put in the user-facing version field. A runner that
        // states its CLI version shows that number; the build stays in `runnerBuild`.
        const base = sessionHandler()
        const h = createHarness((req) => {
            if (req.path === '/api/v1/machines') {
                return {
                    body: {
                        machines: [
                            { id: 'm-new', namespace: 'default', name: 'Box New', runnerVersion: '0.2.87', capabilities: { buildLabel: '3fb6040f', cliVersion: '0.2.87', platform: 'darwin-arm64' }, onlineState: 'online', lastSeenAt: 500, createdAt: 100, updatedAt: 400 },
                            { id: 'm-old', namespace: 'default', name: null, runnerVersion: '0.2.87', capabilities: { buildLabel: '9fb9b64a' }, onlineState: 'offline', lastSeenAt: null, createdAt: 110, updatedAt: 120 }
                        ]
                    }
                }
            }
            return base(req)
        })
        const machines = await call(h.facade, 'GET', '/api/machines')
        const list = machines.json.machines as Array<Record<string, unknown>>
        expect(list[0]!.metadata).toMatchObject({ host: 'Box New', displayName: 'Box New', happyCliVersion: '0.2.87', runnerBuild: '3fb6040f', platform: 'darwin-arm64' })
        // A runner that states a build but no CLI version of its own: the
        // user-facing number falls back to the runner version, never to the bare label.
        expect(list[1]!.metadata).toMatchObject({ runnerBuild: '9fb9b64a' })
        expect(list[1]!.metadata).not.toMatchObject({ happyCliVersion: '9fb9b64a' })
    })

    it('GET /api/bootstrap aggregates sessions+machines+features without clientCapabilities', async () => {
        const h = createHarness(sessionHandler())
        makeS1View(h.views)
        const res = await call(h.facade, 'GET', '/api/bootstrap?jobStates=true')
        expect(res.status).toBe(200)
        expect(res.json.clientCapabilities).toBeUndefined()
        expect(res.json.voiceBackend).toEqual({ backend: null, backends: [] })
        const sessions = res.json.sessions as Array<Record<string, unknown>>
        expect(sessions.map((s) => s.id)).toEqual(['s1', 's2']) // pinned s1 first, then unpinned s2
        expect((res.json.features as Record<string, unknown>).prChipDisplay).toBeTruthy()
        expect((res.json.machines as unknown[]).length).toBe(2)
        const paths = h.requests.map((r) => r.path)
        expect(paths).toEqual(expect.arrayContaining(['/api/v1/sessions', '/api/v1/machines', '/api/v1/features']))
    })

    it('GET /api/sessions passes namespace (default / token :ns / coreNamespace=all) and sorts summaries', async () => {
        const h = createHarness(sessionHandler())
        makeS1View(h.views)
        const res = await call(h.facade, 'GET', '/api/sessions?view=slim&jobStates=true', { token: 'tok:work' })
        const listReq = h.requests.find((r) => r.path === '/api/v1/sessions')!
        expect(listReq.query).toMatchObject({ limit: '500', archived: 'all', namespace: 'work' })
        const sessions = res.json.sessions as Array<Record<string, unknown>>
        expect(sessions.map((s) => s.id)).toEqual(['s1', 's2'])
        // pinned row projected from the open view carries read state; summary fields present
        expect(sessions[0]).toMatchObject({ id: 's1', pinned: true, readState: { readRevision: 10, manualUnread: false, version: 7000000010 } })
        expect(sessions[0]!.metadata).toMatchObject({ path: '/work', name: 'Session s1' })

        // default namespace when token has no :ns
        h.requests.length = 0
        await call(h.facade, 'GET', '/api/sessions', { token: 'tok' })
        expect(h.requests[0]!.query.namespace).toBe('default')

        // ?coreNamespace=all → no namespace query
        const hAll = createHarness(sessionHandler(), { search: '?core=rust&coreNamespace=all' })
        await call(hAll.facade, 'GET', '/api/sessions')
        expect(hAll.requests[0]!.query.namespace).toBeUndefined()
        expect(hAll.requests[0]!.query).toMatchObject({ limit: '500', archived: 'all' })
        // projectMachine/projectFeatures pure helpers also exported
        expect(projectFeatures({ features: [{ name: 'githubProxy', enabled: true }] }).githubPrAwareness).toEqual({ enabled: true, source: 'default' })
        expect(projectMachine({ id: 'm', onlineState: 'online' }).active).toBe(true)
    })

    it('GET /api/sessions/:id loads the snapshot when no view exists and returns a legacy Session record', async () => {
        const h = createHarness(sessionHandler())
        makeS1View(h.views)
        await h.facade.ensureBridge('tok-test').init()
        const s1 = await call(h.facade, 'GET', '/api/sessions/s1')
        expect(s1.status).toBe(200)
        const session = s1.json.session as Record<string, unknown>
        expect(isSessionRecord(session)).toBe(true)
        expect(session).toMatchObject({ id: 's1', namespace: 'default', active: false, thinking: false, metadataVersion: 200, agentStateVersion: 50 })
        expect(session.metadata).toMatchObject({ name: 'Session s1', path: '/work', host: '' })
        expect(h.requests.some((r) => r.path.endsWith('/snapshot'))).toBe(false)

        // s2 has no view → snapshot is loaded, DTO fallback projection is returned
        const s2 = await call(h.facade, 'GET', '/api/sessions/s2')
        expect(s2.status).toBe(200)
        const session2 = s2.json.session as Record<string, unknown>
        expect(isSessionRecord(session2)).toBe(true)
        expect(session2.id).toBe('s2')
        expect(h.requests.some((r) => r.path === '/api/v1/sessions/s2/snapshot')).toBe(true)
    })
})

describe('legacy route table — messages pagination', () => {
    function pageRows(count: number, startSeq: number) {
        return Array.from({ length: count }, (_, i) => ({
            id: `m${startSeq + i}`,
            seq: startSeq + i,
            role: i === 0 ? 'user' : 'assistant',
            content: { type: 'text', text: `msg ${startSeq + i}` },
            createdAt: 1_000 + (startSeq + i) * 10,
            deliveryState: 'sent'
        }))
    }

    it('latest page asks hub for limit+1, drops the extra oldest row, and synthesizes the legacy page', async () => {
        const rows = pageRows(21, 1)
        // one legacy-raw row to prove pass-through
        rows[5] = {
            id: 'm-legacy', seq: 6, role: 'user',
            content: { type: 'legacy', raw: { role: 'agent', content: { type: 'output', data: { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'old text' }] } } } } },
            createdAt: 1_060, deliveryState: 'sent'
        } as never
        const h = createHarness(sessionHandler({ messages: rows }), { search: '?coreNamespace=all' })
        const res = await call(h.facade, 'GET', '/api/sessions/s1/messages?limit=20&withRowHashes=1&minConversation=1')
        const msgReq = h.requests.find((r) => r.path === '/api/v1/sessions/s1/messages')!
        expect(msgReq.query).toEqual({ order: 'position', limit: '21' })
        const messages = res.json.messages as Array<Record<string, unknown>>
        expect(messages).toHaveLength(20)
        expect(messages.map((m) => m.seq)).toEqual(Array.from({ length: 20 }, (_, i) => i + 2))
        const page = res.json.page as Record<string, unknown>
        expect(page).toMatchObject({
            direction: 'latest', limit: 20, epoch: 7, reset: false,
            nextBeforeSeq: 2, nextBeforeAt: 1_020, snapshotHeadSeq: 21, snapshotHeadAt: 1_210, hasMore: true
        })
        expect(page.nextAfterSeq).toBeNull()
        const legacy = messages.find((m) => m.id === 'm-legacy')!
        expect((legacy.content as Record<string, unknown>).role).toBe('agent')
        expect((legacy.content as Record<string, unknown>).content).toBeTruthy()
        expect(legacy).toMatchObject({ role: 'assistant', text: 'old text' })
        expect(messages[0]).toMatchObject({ role: 'assistant', text: 'msg 2' })
        expect((messages[0]!.content as Record<string, unknown>).role).toBe('agent')
    })

    it('a page at the tail is read through the session head, never through the watermark already read', async () => {
        // s1: head 50, watermark 10. Handing the watermark back would leave the
        // session unread for ever, however often it were opened.
        const h = createHarness(sessionHandler({ messages: pageRows(3, 48) }))
        const latest = await call(h.facade, 'GET', '/api/sessions/s1/messages?limit=20')
        expect((latest.json.page as Record<string, unknown>).readThroughRevision).toBe(50)
        const before = await call(h.facade, 'GET', '/api/sessions/s1/messages?limit=20&beforeSeq=48&beforeAt=1_480')
        expect((before.json.page as Record<string, unknown>).readThroughRevision).toBeUndefined()
    })

    it('before page forwards before=seq and drops the oldest extra row; hasMore false when short', async () => {
        const h = createHarness(sessionHandler({ messages: pageRows(201, 600) }))
        const res = await call(h.facade, 'GET', '/api/sessions/s1/messages?limit=200&beforeSeq=801&beforeAt=5000')
        const msgReq = h.requests.find((r) => r.path === '/api/v1/sessions/s1/messages')!
        expect(msgReq.query).toEqual({ order: 'position', limit: '201', before: '801', beforeAt: '5000' })
        const messages = res.json.messages as Array<Record<string, unknown>>
        expect(messages).toHaveLength(200)
        expect(messages[0]!.seq).toBe(601)
        expect(messages[199]!.seq).toBe(800)
        expect(res.json.page).toMatchObject({
            direction: 'before', limit: 200, epoch: 7, hasMore: true, nextBeforeSeq: 601, nextBeforeAt: 7_010
        })

        // short page: no extra row, hasMore false
        const hShort = createHarness(sessionHandler({ messages: pageRows(10, 1) }))
        const short = await call(hShort.facade, 'GET', '/api/sessions/s1/messages?limit=20')
        expect(short.json.page).toMatchObject({ direction: 'latest', hasMore: false, nextBeforeSeq: 1, snapshotHeadSeq: 10 })
    })

    it('beforeAt alone pages by timeline position (position cursor, seq is open-ended)', async () => {
        const h = createHarness(sessionHandler({ messages: pageRows(5, 1) }))
        const res = await call(h.facade, 'GET', '/api/sessions/s1/messages?limit=20&beforeAt=1040')
        expect(res.status).toBe(200)
        const msgReq = h.requests.find((r) => r.path === '/api/v1/sessions/s1/messages')!
        expect(msgReq.query).toEqual({ order: 'position', limit: '21', beforeAt: '1040', before: '9223372036854775807' })
        expect(res.json.messages).toHaveLength(5)
        expect(res.json.page).toMatchObject({
            direction: 'before', limit: 20, hasMore: false, nextBeforeSeq: 1, nextBeforeAt: 1_010
        })
    })

    it('a page read before a cursor keeps at most what the window can prepend, and its cursor stops at its oldest row', async () => {
        // Five messages near 5_000 and 320 thinking blocks whose streams began
        // earlier: their rows sit before every message. Together 325 rows leave
        // the 800-row window no room if brought whole, so the page keeps its
        // newest 300 and hands the rest to the next older page.
        const messages = pageRows(5, 1).map((row, i) => ({ ...row, createdAt: 5_000 + i * 10 }))
        const withTranscript: FakeHttpHandler = (req) => {
            if (req.path === '/api/v1/sessions/s1/transcript') {
                return {
                    body: {
                        tools: [],
                        reasoning: Array.from({ length: 320 }, (_, i) => ({
                            id: `think-${i}`, streamId: `think-${i}`, itemId: null,
                            startedAt: 1_000 + i, settledAt: 5_500, text: `t${i}`
                        })),
                        toolsTruncated: false, oldestToolAt: null
                    }
                }
            }
            if (req.path === '/api/v1/sessions/s1/messages') return { body: { messages } }
            return sessionHandler()(req)
        }
        const h = createHarness(withTranscript)
        const res = await call(h.facade, 'GET', '/api/sessions/s1/messages?limit=20&beforeSeq=9&beforeAt=6000')
        const rows = res.json.messages as Array<Record<string, unknown>>
        expect(rows).toHaveLength(300)
        expect(rows[0]).toMatchObject({ id: 'live-stream:think-25', createdAt: 1_025 })
        expect(rows[rows.length - 1]).toMatchObject({ id: 'm5', createdAt: 5_040 })
        // The cursor is the oldest kept row's moment, not the oldest message's;
        // no message seq belongs to that moment, so every message at it (and
        // every older one) stays in the next page.
        expect(res.json.page).toMatchObject({
            direction: 'before', hasMore: true,
            nextBeforeAt: 1_025,
            nextBeforeSeq: 9_007_199_254_740_991
        })
    })

    it('a page shows an image a tool returned right after the result row, as the generated-image row of its file', async () => {
        const base = sessionHandler({ messages: pageRows(4, 1) })
        const withImage: FakeHttpHandler = (req) => {
            if (req.path === '/api/v1/sessions/s1/transcript') {
                return {
                    body: {
                        tools: [{
                            callId: 'call_img', startedAt: 1_015, completedAt: 1_016,
                            tool: {
                                callId: 'call_img', name: 'Read', status: 'completed',
                                output: [
                                    { type: 'text', text: 'the screenshot' },
                                    { type: 'image', source: { type: 'file', file_id: 'file_imgabc', media_type: 'image/png' }, image_id: 'file_imgabc', file_name: 'Read-49779094.png' }
                                ]
                            }
                        }],
                        reasoning: [], toolsTruncated: false, oldestToolAt: null
                    }
                }
            }
            return base(req)
        }
        const h = createHarness(withImage)
        const res = await call(h.facade, 'GET', '/api/sessions/s1/messages?limit=20')
        const rows = res.json.messages as Array<Record<string, unknown>>
        const at = rows.findIndex((row) => row.id === 'tool-result:call_img')
        expect(at).toBeGreaterThan(-1)
        expect(rows[at + 1]).toMatchObject({
            id: 'image:call_img:file_imgabc',
            createdAt: 1_017,
            invokedAt: null,
            role: 'assistant'
        })
        expect((rows[at + 1]!.content as { content: { data: Record<string, unknown> } }).content.data).toMatchObject({
            type: 'generated-image', imageId: 'file_imgabc', fileName: 'Read-49779094.png', mimeType: 'image/png',
            source: { ingress: 'tool_result', toolCallId: 'call_img', toolName: 'Read' }
        })
    })

    it('a page carries the tool calls and thinking blocks of its stretch, each where it happened', async () => {
        // Rows every 10 ms from 1_010; a call between the first two rows, a
        // thinking block before the last answer.
        const base = sessionHandler({ messages: pageRows(4, 1) })
        const withTranscript: FakeHttpHandler = (req) => {
            if (req.path === '/api/v1/sessions/s1/transcript') {
                return {
                    body: {
                        tools: [
                            {
                                callId: 'call_a', startedAt: 1_015, completedAt: 1_017,
                                tool: { callId: 'call_a', name: 'Bash', kind: 'execute', status: 'completed', input: { command: 'ls' }, output: 'a' }
                            }
                        ],
                        reasoning: [
                            { id: 'think-turn_2', streamId: 'think-turn_2', itemId: 'think-turn_2', startedAt: 1_034, settledAt: 1_035, text: 'thinking…' },
                            // A restarted runner gave an earlier turn the same stream id.
                            { id: 'think-turn_2#9', streamId: 'think-turn_2', itemId: null, startedAt: 1_012, settledAt: 1_013, text: 'earlier turn' }
                        ],
                        toolsTruncated: false,
                        oldestToolAt: null
                    }
                }
            }
            return base(req)
        }
        const h = createHarness(withTranscript)
        const res = await call(h.facade, 'GET', '/api/sessions/s1/messages?limit=20&withRowHashes=1&minConversation=1')
        expect(h.requests.find((r) => r.path === '/api/v1/sessions/s1/transcript')!.query).toEqual({
            since: '1010', maxTools: '130', maxReasoning: '80'
        })
        const messages = res.json.messages as Array<Record<string, unknown>>
        expect(messages.map((m) => m.id)).toEqual([
            'm1', 'live-stream:think-turn_2#9', 'tool-call:call_a', 'tool-result:call_a', 'm2', 'm3', 'live-stream:think-turn_2', 'm4'
        ])
        const callRow = messages[2]!
        expect(callRow).toMatchObject({ seq: null, createdAt: 1_015, invokedAt: null, role: 'assistant' })
        expect((callRow.content as { content: { data: { message: { content: Array<{ type: string; name: string }> } } } }).content.data.message.content[0]).toMatchObject({ type: 'tool_use', id: 'call_a', name: 'Bash' })
        const resultRow = messages[3]!
        expect(resultRow).toMatchObject({ createdAt: 1_017, invokedAt: null })
        // Every row of the page, the transcript's included, carries the
        // fingerprint a reconcile compares to leave the list alone.
        for (const row of messages) expect(typeof row.rowHash).toBe('string')
        // The thinking block is the stream's settled line: no `live` mark.
        const block = (messages[6]!.content as { content: { data: Record<string, unknown> } }).content.data
        expect(block).toEqual({ type: 'reasoning', id: 'think-turn_2', message: 'thinking…' })
        // Cursors and the head are the message rows' alone.
        expect(res.json.page).toMatchObject({
            direction: 'latest', hasMore: false, nextBeforeSeq: 1, nextBeforeAt: 1_010, snapshotHeadSeq: 4, snapshotHeadAt: 1_040
        })
    })

    it('a stretch with more calls than the page brings is cut where the returned calls begin', async () => {
        const base = sessionHandler({ messages: pageRows(6, 1) })
        const withTranscript: FakeHttpHandler = (req) => {
            if (req.path === '/api/v1/sessions/s1/transcript') {
                return {
                    body: {
                        tools: [{ callId: 'call_late', startedAt: 1_042, completedAt: 1_043, tool: { callId: 'call_late', name: 'Read', status: 'completed' } }],
                        reasoning: [{ id: 'think-old', streamId: 'think-old', itemId: null, startedAt: 1_012, settledAt: 1_013, text: 'before the cut' }],
                        toolsTruncated: true,
                        oldestToolAt: 1_042
                    }
                }
            }
            return base(req)
        }
        const h = createHarness(withTranscript)
        const res = await call(h.facade, 'GET', '/api/sessions/s1/messages?limit=20')
        const messages = res.json.messages as Array<Record<string, unknown>>
        // Rows before the oldest call returned are an older page's.
        expect(messages.map((m) => m.id)).toEqual(['tool-call:call_late', 'tool-result:call_late', 'm5', 'm6'])
        expect(res.json.page).toMatchObject({ hasMore: true, nextBeforeSeq: 5, nextBeforeAt: 1_050, snapshotHeadSeq: 6, snapshotHeadAt: 1_060 })
    })

    it('the newest message row stays even when every returned call came after it', async () => {
        const base = sessionHandler({ messages: pageRows(3, 1) })
        const withTranscript: FakeHttpHandler = (req) => {
            if (req.path === '/api/v1/sessions/s1/transcript') {
                return {
                    body: {
                        tools: [{ callId: 'c', startedAt: 2_000, completedAt: 2_001, tool: { callId: 'c', name: 'Read', status: 'completed' } }],
                        reasoning: [], toolsTruncated: true, oldestToolAt: 2_000
                    }
                }
            }
            return base(req)
        }
        const h = createHarness(withTranscript)
        const res = await call(h.facade, 'GET', '/api/sessions/s1/messages?limit=20')
        const messages = res.json.messages as Array<Record<string, unknown>>
        expect(messages.map((m) => m.id)).toEqual(['m3', 'tool-call:c', 'tool-result:c'])
        expect(res.json.page).toMatchObject({ hasMore: true, nextBeforeSeq: 3, nextBeforeAt: 1_030 })
    })

    it('a transcript read that fails fails the page; a hub without the read gives the messages alone', async () => {
        const failing: FakeHttpHandler = (req) => {
            if (req.path === '/api/v1/sessions/s1/transcript') {
                return { status: 503, body: { error: { code: 'unavailable', message: 'later' } } }
            }
            return sessionHandler({ messages: pageRows(3, 1) })(req)
        }
        const h = createHarness(failing)
        const res = await call(h.facade, 'GET', '/api/sessions/s1/messages?limit=20')
        // Not a page of three messages with the calls missing: the window
        // would take it as the truth and drop the rows it shows.
        expect(res.status).toBe(503)

        const older: FakeHttpHandler = (req) => {
            if (req.path === '/api/v1/sessions/s1/transcript') {
                return { status: 404, body: { error: { code: 'not_found', message: 'no route' } } }
            }
            return sessionHandler({ messages: pageRows(3, 1) })(req)
        }
        const plain = createHarness(older)
        const kept = await call(plain.facade, 'GET', '/api/sessions/s1/messages?limit=20')
        expect(kept.status).toBe(200)
        expect((kept.json.messages as unknown[]).map((m) => (m as { id: string }).id)).toEqual(['m1', 'm2', 'm3'])
    })

    it('a page read before a cursor asks for the stretch up to it, and a hub without the transcript gives the messages alone', async () => {
        const base = sessionHandler({ messages: pageRows(3, 6) })
        const h = createHarness(base)
        const res = await call(h.facade, 'GET', '/api/sessions/s1/messages?limit=20&beforeSeq=6&beforeAt=1060')
        expect(res.status).toBe(200)
        expect((res.json.messages as unknown[]).map((m) => (m as { id: string }).id)).toEqual(['m6', 'm7', 'm8'])
        const asked = h.requests.find((r) => r.path === '/api/v1/sessions/s1/transcript')
        expect(asked!.query).toMatchObject({ since: '1060', until: '1060' })

        const limited = createHarness(base)
        await call(limited.facade, 'GET', '/api/sessions/s1/messages?limit=20&beforeSeq=8')
        expect(limited.requests.some((r) => r.path === '/api/v1/sessions/s1/transcript')).toBe(false)
    })

    it('catch-up after* is an after page by timeline position, not a latest reset', async () => {
        const h = createHarness(sessionHandler({ messages: pageRows(5, 10) }))
        const res = await call(h.facade, 'GET', '/api/sessions/s1/messages?afterAt=100&afterSeq=2&limit=20&untilAt=99999&untilSeq=99')
        const msgReq = h.requests.find((r) => r.path === '/api/v1/sessions/s1/messages')!
        expect(msgReq.query).toEqual({
            order: 'position', limit: '21', afterAt: '100', after: '2', untilAt: '99999', until: '99'
        })
        const page = res.json.page as Record<string, unknown>
        expect(page).toMatchObject({
            direction: 'after', epoch: 7, hasMore: false,
            nextBeforeSeq: null, nextBeforeAt: null, nextAfterSeq: 14, nextAfterAt: 1_140,
            snapshotHeadSeq: 14, snapshotHeadAt: 1_140
        })
        expect(page.readThroughRevision).toBeUndefined()
        expect(h.facade.diagnostics.messagesAfterFallback).toBe(0)
    })

    it('an after page with more rows reports the session head as the snapshot head', async () => {
        const h = createHarness((req) => {
            if (req.path === '/api/v1/sessions/s1/messages') {
                const q = new URLSearchParams(req.query)
                if (q.get('limit') === '1') return { body: { messages: [{ ...pageRows(1, 99)[0], createdAt: 1_990 }] } }
                if (q.get('afterAt')) return { body: { messages: pageRows(3, 10) } }
            }
            return sessionHandler()(req)
        })
        const res = await call(h.facade, 'GET', '/api/sessions/s1/messages?afterAt=100&afterSeq=2&limit=2')
        expect(res.json.page).toMatchObject({
            direction: 'after', hasMore: true, nextAfterSeq: 11, nextAfterAt: 1_110,
            snapshotHeadSeq: 99, snapshotHeadAt: 1_990
        })
        expect((res.json.messages as unknown[]).length).toBe(2)
    })

    it('rows carry a stable rowHash so an unchanged poll keeps row identity', async () => {
        const h = createHarness(sessionHandler({ messages: pageRows(3, 1) }))
        const first = await call(h.facade, 'GET', '/api/sessions/s1/messages?limit=20')
        const second = await call(h.facade, 'GET', '/api/sessions/s1/messages?limit=20')
        const hashes = (res: typeof first) => (res.json.messages as Array<Record<string, unknown>>).map((m) => m.rowHash)
        expect(hashes(first)).toHaveLength(3)
        expect(hashes(first).every((h) => typeof h === 'string' && h.length > 0)).toBe(true)
        expect(hashes(second)).toEqual(hashes(first))
    })
})

describe('legacy route table — writes and permissions', () => {
    function viewWithPending(views: Record<string, unknown>) {
        return makeS1View(views, {
            tools: [{ callId: 'c1', name: 'Bash', status: 'awaiting_approval' }],
            pendingPermissions: [{
                requestId: 'r1',
                toolCallId: 'c1',
                title: 'Run command',
                input: { command: 'ls' },
                kind: 'approval',
                options: [
                    { optionId: 'opt-allow-once', name: 'Allow once', kind: 'allow_once' },
                    { optionId: 'opt-allow-always', name: 'Always', kind: 'allow_always' },
                    { optionId: 'opt-reject-once', name: 'Reject', kind: 'reject_once' }
                ]
            }],
            questions: [{ requestId: 'q1', prompt: 'Which?', fields: { questions: [{ question: 'Which?', options: ['a', 'b'] }] } }]
        })
    }

    it('POST /api/sessions/:id/messages maps text/localId/attachments to /prompt; scheduledAt → 400', async () => {
        const h = createHarness(sessionHandler())
        makeS1View(h.views)
        const res = await call(h.facade, 'POST', '/api/sessions/s1/messages', {
            body: {
                text: 'hello world',
                localId: 'l-1',
                attachments: [{ id: 'file-1', filename: 'a.txt', mimeType: 'text/plain', size: 3 }],
                deliveryMode: 'queued'
            }
        })
        expect(res.status).toBe(200)
        expect(res.json).toEqual({})
        const promptReq = h.requests.find((r) => r.path.endsWith('/prompt'))!
        expect(promptReq).toMatchObject({ method: 'POST' })
        expect(promptReq.body).toEqual({
            prompt: 'hello world',
            clientMessageId: 'l-1',
            attachments: [{ fileId: 'file-1', filename: 'a.txt', mime: 'text/plain', size: 3 }]
        })

        h.requests.length = 0
        const scheduled = await call(h.facade, 'POST', '/api/sessions/s1/messages', {
            body: { text: 'later', scheduledAt: 1_900_000_000_000 }
        })
        expect(scheduled.status).toBe(400)
        expect(scheduled.json.code).toBe('unsupported_scheduled_message')
        expect(h.requests.some((r) => r.path.endsWith('/prompt'))).toBe(false)
    })

    it('POST /api/sessions/:id/messages publishes messages-consumed when the hub dispatches immediately', async () => {
        const h = createHarness(sessionHandler())
        makeS1View(h.views)
        const bridge = h.facade.ensureBridge('tok-test')
        const events: Array<Record<string, unknown>> = []
        const subscription = subscribeCoreEvents({
            bridge,
            scope: 'full',
            sessionId: 's1',
            heartbeatMs: 0,
            onEvent: (event) => { events.push(event as unknown as Record<string, unknown>) },
            onDisconnect: () => {}
        })
        await waitUntil(() => h.ws.sockets.length > 0)
        const socket = h.ws.sockets[0]!
        socket.open()
        const hello = socket.framesByMethod('client.hello')[0]!
        socket.receive({ id: hello.id, result: { hubVersion: 'hub-v1', protocolVersion: 1, apiVersion: 1 } })
        await waitUntil(() => events.some((event) => event.type === 'connection-changed'))
        events.length = 0

        const res = await call(h.facade, 'POST', '/api/sessions/s1/messages', {
            body: { text: 'hello', localId: 'local-immediate' }
        })
        expect(res.status).toBe(200)
        expect(events).toContainEqual({
            type: 'messages-consumed',
            sessionId: 's1',
            localIds: ['local-immediate'],
            invokedAt: 1_111
        })
        subscription.dispose()
    })

    it('the effort menu reaches the hub beside the session; voice/backend answers a safe no-op', async () => {
        const h = createHarness(sessionHandler())
        const effort = await call(h.facade, 'POST', '/api/sessions/s1/effort', { body: { effort: 'high' } })
        expect(effort.status).toBe(200)
        expect(effort.json).toEqual({ ok: true })
        // The session keeps its model; the effort is what changes.
        const sent = h.requests.find((r) => r.path === '/api/v1/sessions/s1/model')!
        expect(sent.method).toBe('POST')
        expect(sent.body).toEqual({ effort: 'high' })
        const voice = await call(h.facade, 'GET', '/api/voice/backend')
        expect(voice.status).toBe(200)
        expect(voice.json).toEqual({ backend: null, backends: [] })
    })

    it('cancel/steer use the queue; abort/force-stop/resume map to cancel/no-op', async () => {
        let queue: unknown[] = [{ clientMessageId: 'l1', prompt: 'hi', enqueuedAt: 1 }]
        const handler: FakeHttpHandler = (req) => {
            if (req.path === '/api/v1/sessions/s1/queue') return { body: { items: queue } }
            if (req.path === '/api/v1/sessions/s1/queue/l1/cancel') return { body: { clientMessageId: 'l1', state: 'cancelled' } }
        if (req.path === '/api/v1/sessions/s1/queue/l1/steer') return { body: { clientMessageId: 'l1', state: 'steered' } }
        // The hub answers for the row itself.
        if (req.path === '/api/v1/sessions/s1/queue/unknown/cancel') {
            return { status: 404, body: { error: { code: 'queued_prompt_not_found', message: 'queued prompt unknown not found' } } }
        }
        if (req.path === '/api/v1/sessions/s1/queue/taken-1/cancel') {
            return { status: 409, body: { error: { code: 'not_queued', message: 'prompt taken-1 is not queued' } } }
        }
        if (req.path === '/api/v1/sessions/s1/queue/left-1/cancel') return { body: { clientMessageId: 'left-1', state: 'cancelled' } }
        if (req.path === '/api/v1/sessions/s1/cancel') return { status: 202, body: { commandId: 'c', state: 'dispatched', error: null } }
            return sessionHandler()(req)
        }
        const h = createHarness(handler)
        const cancelled = await call(h.facade, 'DELETE', '/api/sessions/s1/messages/l1?automatic=1')
        expect(cancelled.status).toBe(200)
        expect(cancelled.json).toEqual({ status: 'cancelled', localId: 'l1' })
        expect(h.requests.some((r) => r.path === '/api/v1/sessions/s1/queue/l1/cancel')).toBe(true)

        const steered = await call(h.facade, 'POST', '/api/sessions/s1/messages/l1/steer')
        expect(steered.json).toEqual({ status: 'steered', localId: 'l1' })
        expect(h.requests.some((r) => r.path === '/api/v1/sessions/s1/queue/l1/steer')).toBe(true)

        queue = []
        const missing = await call(h.facade, 'DELETE', '/api/sessions/s1/messages/unknown')
        expect(missing.status).toBe(404)
        expect(missing.json.code).toBe('queued_prompt_not_found')
        expect(missing.json.message).toBe('queued prompt unknown not found')

        // A prompt left behind with no queue row is cancelled where it lies;
        // one the agent took is refused, each by the hub's own answer.
        const left = await call(h.facade, 'DELETE', '/api/sessions/s1/messages/left-1')
        expect(left.status).toBe(200)
        expect(left.json).toEqual({ status: 'cancelled', localId: 'left-1' })
        const taken = await call(h.facade, 'DELETE', '/api/sessions/s1/messages/taken-1')
        expect(taken.status).toBe(409)
        expect(taken.json.code).toBe('not_queued')
        expect(taken.json.message).toBe('prompt taken-1 is not queued')

        const aborted = await call(h.facade, 'POST', '/api/sessions/s1/abort', { body: {} })
        expect(aborted.json).toEqual({ ok: true })
        const abortReq = h.requests.find((r) => r.path === '/api/v1/sessions/s1/cancel')!
        expect(abortReq.body).toEqual({ reason: 'user' })

        const forced = await call(h.facade, 'POST', '/api/sessions/s1/force-stop', { body: { kill: true } })
        expect(forced.json).toEqual({ ok: true, outcome: 'aborted', pausedTasks: 0 })

        const resumed = await call(h.facade, 'POST', '/api/sessions/s1/resume')
        expect(resumed.json).toEqual({ sessionId: 's1' })
    })

    it('queued-state answers from what the hub says became of each prompt', async () => {
        const handler: FakeHttpHandler = (req) => {
            if (req.path === '/api/v1/sessions/s1/queue') return { body: { items: [{ clientMessageId: 'q-1', prompt: 'hi', enqueuedAt: 1 }] } }
            if (req.path === '/api/v1/sessions/s1/messages/states') {
                return {
                    body: {
                        states: [
                            { localId: 'taken-1', createdAt: 10, invokedAt: 1_234, deliveryState: 'dispatched' },
                            { localId: 'handed-1', createdAt: 2_000, invokedAt: null, deliveryState: 'dispatched' },
                            { localId: 'lost-1', createdAt: 3_000, invokedAt: null, deliveryState: 'lost' },
                            { localId: 'q-1', createdAt: 4_000, invokedAt: null, deliveryState: 'queued' },
                            { localId: 'gone-1', createdAt: 5_000, invokedAt: null, deliveryState: 'cancelled' }
                        ]
                    }
                }
            }
            return sessionHandler()(req)
        }
        const h = createHarness(handler)
        const res = await call(h.facade, 'POST', '/api/sessions/s1/messages/queued-state', {
            body: { localIds: ['taken-1', 'handed-1', 'lost-1', 'q-1', 'gone-1', 'never-1', 'taken-1', ''] }
        })
        expect(res.status).toBe(200)
        expect(res.json).toEqual({
            // Taken at the noted time; handed over at when it was made, the
            // place a page load shows it at.
            invokedLocalMessages: [
                { localId: 'taken-1', invokedAt: 1_234 },
                { localId: 'handed-1', invokedAt: 2_000 }
            ],
            queuedLocalIds: ['q-1'],
            // Never going to run here: the person decides.
            indeterminateLocalIds: ['lost-1'],
            // Cancelled here: dropped, not asked about again.
            cancelledBeforeArrivalLocalIds: ['gone-1']
        })
        const asked = h.requests.find((r) => r.path === '/api/v1/sessions/s1/messages/states')!
        expect(asked.method).toBe('POST')
        expect(asked.body).toEqual({ localIds: ['taken-1', 'handed-1', 'lost-1', 'q-1', 'gone-1', 'never-1'] })

        // Nothing asked, nothing looked up.
        h.requests.length = 0
        const none = await call(h.facade, 'POST', '/api/sessions/s1/messages/queued-state', { body: {} })
        expect(none.json).toEqual({ queuedLocalIds: [], indeterminateLocalIds: [], invokedLocalMessages: [] })
        expect(h.requests).toHaveLength(0)
    })

    it('approvePermission selects ACP optionIds, routes answers to questions; deny selects reject / declines', async () => {
        const handler: FakeHttpHandler = (req) => {
            if (req.path.includes('/permissions/r1')) return { status: 202, body: { commandId: 'c', state: 'dispatched', error: null } }
            if (req.path.includes('/questions/')) return { status: 202, body: { commandId: 'c', state: 'dispatched', error: null } }
            return sessionHandler()(req)
        }
        const h = createHarness(handler)
        viewWithPending(h.views)

        // bare approve → allow_once (no payload)
        await call(h.facade, 'POST', '/api/sessions/s1/permissions/r1/approve', { body: {} })
        let req = h.requests.find((r) => r.path === '/api/v1/sessions/s1/permissions/r1')!
        expect(req.body).toEqual({ optionId: 'opt-allow-once' })

        // approved_for_session → allow_always + payload decision
        h.requests.length = 0
        await call(h.facade, 'POST', '/api/sessions/s1/permissions/r1/approve', { body: { decision: 'approved_for_session' } })
        req = h.requests.find((r) => r.path === '/api/v1/sessions/s1/permissions/r1')!
        expect(req.body).toEqual({ optionId: 'opt-allow-always', payload: { decision: 'approved_for_session' } })

        // mode string → payload mode
        h.requests.length = 0
        await call(h.facade, 'POST', '/api/sessions/s1/permissions/r1/approve', { body: { mode: 'acceptEdits' } })
        req = h.requests.find((r) => r.path === '/api/v1/sessions/s1/permissions/r1')!
        expect(req.body).toEqual({ optionId: 'opt-allow-once', payload: { decision: 'approved', mode: 'acceptEdits' } })

        // answers → questions endpoint
        h.requests.length = 0
        await call(h.facade, 'POST', '/api/sessions/s1/permissions/r1/approve', { body: { answers: { 'color?': ['red'] } } })
        req = h.requests.find((r) => r.path === '/api/v1/sessions/s1/questions/r1')!
        expect(req.body).toEqual({ answers: { 'color?': ['red'] } })

        // approve on a pending question → answers null (decline)
        h.requests.length = 0
        await call(h.facade, 'POST', '/api/sessions/s1/permissions/q1/approve', { body: {} })
        req = h.requests.find((r) => r.path === '/api/v1/sessions/s1/questions/q1')!
        expect(req.body).toEqual({ answers: null })

        // deny permission → reject_once + decision payload
        h.requests.length = 0
        await call(h.facade, 'POST', '/api/sessions/s1/permissions/r1/deny', { body: {} })
        req = h.requests.find((r) => r.path === '/api/v1/sessions/s1/permissions/r1')!
        expect(req.body).toEqual({ optionId: 'opt-reject-once', payload: { decision: 'denied' } })

        // deny question → questions answers null
        h.requests.length = 0
        await call(h.facade, 'POST', '/api/sessions/s1/permissions/q1/deny', { body: {} })
        req = h.requests.find((r) => r.path === '/api/v1/sessions/s1/questions/q1')!
        expect(req.body).toEqual({ answers: null })

        // deny with decision abort → optionId null
        h.requests.length = 0
        await call(h.facade, 'POST', '/api/sessions/s1/permissions/r1/deny', { body: { decision: 'abort' } })
        req = h.requests.find((r) => r.path === '/api/v1/sessions/s1/permissions/r1')!
        expect(req.body).toEqual({ optionId: null, payload: { decision: 'abort' } })
    })

    it('approvePermission without pending options sends payload-only (decision) response', async () => {
        const handler: FakeHttpHandler = (req) => {
            if (req.path.includes('/permissions/')) return { status: 202, body: { commandId: 'c', state: 'dispatched', error: null } }
            return sessionHandler()(req)
        }
        const h = createHarness(handler)
        makeS1View(h.views, { pendingPermissions: [{ requestId: 'r9', title: 'Something', input: {} }] })
        await call(h.facade, 'POST', '/api/sessions/s1/permissions/r9/approve', { body: {} })
        const req = h.requests.find((r) => r.path === '/api/v1/sessions/s1/permissions/r9')!
        expect(req.body).toEqual({ payload: { decision: 'approved' } })
    })

    it('read-state maps to PUT /read-state, clamps to lastSeq, and manual unread persists', async () => {
        const handler: FakeHttpHandler = (req) => {
            if (req.path === '/api/v1/sessions/s1/read-state' && req.method === 'PUT') {
                const body = req.body as { type?: string; readRevision?: number }
                const unread = body.type === 'unread'
                return {
                    body: {
                        lastReadSeq: 20,
                        unreadCount: 30,
                        manualUnread: unread,
                        version: unread ? 7000000022 : 7000000021
                    }
                }
            }
            return sessionHandler()(req)
        }
        const h = createHarness(handler)
        const res = await call(h.facade, 'PUT', '/api/sessions/s1/read-state', { body: { type: 'read', readRevision: 20, expectedVersion: 10 } })
        expect(res.json).toEqual({ readState: { readRevision: 20, manualUnread: false, version: 7000000021 } })
        const readReq = h.requests.find((r) => r.path === '/api/v1/sessions/s1/read-state')!
        expect(readReq.body).toEqual({ type: 'read', readRevision: 20, expectedVersion: 10 })
        expect(h.facade.ensureBridge('tok-test').getSessionDto('s1')).toMatchObject({ lastReadSeq: 20, unreadCount: 30, manualUnread: false })

        h.requests.length = 0
        await call(h.facade, 'PUT', '/api/sessions/s1/read-state', { body: { type: 'read', readRevision: 999 } })
        expect(h.requests.find((r) => r.path === '/api/v1/sessions/s1/read-state')!.body).toEqual({ type: 'read', readRevision: 50 })

        h.requests.length = 0
        const unread = await call(h.facade, 'PUT', '/api/sessions/s1/read-state', { body: { type: 'unread' } })
        expect(unread.status).toBe(200)
        expect(unread.json).toEqual({ readState: { readRevision: 20, manualUnread: true, version: 7000000022 } })
        expect(h.requests.find((r) => r.path === '/api/v1/sessions/s1/read-state')!.body).toEqual({ type: 'unread' })
        expect(h.facade.ensureBridge('tok-test').getSessionDto('s1')).toMatchObject({ manualUnread: true, readStateVersion: 7000000022 })
    })

    it('rename/summary/pin/archive/translate map to PATCH /sessions/:id; unsupported patch fields return 501', async () => {
        const patches: Array<Record<string, unknown>> = []
        const handler: FakeHttpHandler = (req) => {
            if (req.path === '/api/v1/sessions/s1' && req.method === 'PATCH') {
                patches.push(req.body as Record<string, unknown>)
                return { body: { session: { ...dtoOf('s1'), title: (req.body as { title?: string }).title ?? 'Session s1', pinned: Boolean((req.body as { pinned?: boolean }).pinned), status: (req.body as { status?: string }).status ?? 'active' } } }
            }
            return sessionHandler()(req)
        }
        const h = createHarness(handler)
        makeS1View(h.views)
        await call(h.facade, 'PATCH', '/api/sessions/s1', { body: { name: '  Renamed  ', titleLocked: false } })
        expect(patches[0]).toEqual({ title: 'Renamed', titleLocked: false })
        expect(h.facade.ensureBridge('tok-test').getSessionDto('s1')?.title).toBe('Renamed')

        // A lock changed on its own leaves the name alone (no empty title reaches the hub).
        await call(h.facade, 'PATCH', '/api/sessions/s1', { body: { titleLocked: true } })
        expect(patches[1]).toEqual({ titleLocked: true })

        // Clearing a custom name unlocks it, as the page sends it.
        await call(h.facade, 'PATCH', '/api/sessions/s1', { body: { name: null, titleLocked: false } })
        expect(patches[2]).toEqual({ title: '', titleLocked: false })

        // The translation switch is kept among the session's own settings.
        await call(h.facade, 'PATCH', '/api/sessions/s1', { body: { translateInput: true } })
        expect(patches[3]).toEqual({ metadataPatch: { translateInput: true } })

        await call(h.facade, 'PATCH', '/api/sessions/s1/summary', { body: { text: 'Summary title', titleLocked: true } })
        expect(patches[4]).toEqual({ title: 'Summary title', titleLocked: true })

        await call(h.facade, 'PUT', '/api/sessions/s1/pin', { body: { mode: 'project' } })
        expect(patches[5]).toEqual({ pinned: true, metadataPatch: { globalPinned: false } })

        await call(h.facade, 'PUT', '/api/sessions/s1/pin', { body: { mode: 'global' } })
        expect(patches[6]).toEqual({ pinned: false, metadataPatch: { globalPinned: true } })

        await call(h.facade, 'PUT', '/api/sessions/s1/pin', { body: { mode: 'none' } })
        expect(patches[7]).toEqual({ pinned: false, metadataPatch: { globalPinned: false } })

        await call(h.facade, 'POST', '/api/sessions/s1/archive', { body: {} })
        expect(patches[8]).toEqual({ status: 'archived' })

        const unsupported = await call(h.facade, 'PATCH', '/api/sessions/s1', { body: { flavor: 'codex' } })
        expect(unsupported.status).toBe(501)
        expect(unsupported.json.code).toBe('core_route_unmapped')
    })

    it('deleteSession auto-archives on 409 session_not_archived, then deletes', async () => {
        const phases: string[] = []
        let archived = false
        const handler: FakeHttpHandler = (req) => {
            if (req.path === '/api/v1/sessions/s1' && req.method === 'PATCH') {
                phases.push(`PATCH:${JSON.stringify(req.body)}`)
                archived = true
                return { body: { session: { ...dtoOf('s1'), status: 'archived' } } }
            }
            if (req.path === '/api/v1/sessions/s1' && req.method === 'DELETE') {
                phases.push('DELETE')
                if (!archived) {
                    return { status: 409, body: { error: { code: 'session_not_archived', message: 'archive first' } } }
                }
                return { status: 204, text: '' }
            }
            return sessionHandler()(req)
        }
        const h = createHarness(handler)
        const res = await call(h.facade, 'DELETE', '/api/sessions/s1')
        expect(res.status).toBe(200)
        expect(res.json).toEqual({ ok: true })
        expect(phases).toEqual(['DELETE', 'PATCH:{"status":"archived"}', 'DELETE'])
    })

    it('POST /api/visibility is a 200 no-op; mapped route support check', async () => {
        const h = createHarness(sessionHandler())
        const res = await call(h.facade, 'POST', '/api/visibility', { body: { subscriptionId: 'core:global', visibility: 'visible' } })
        expect(res.json).toEqual({ ok: true })
        expect(h.requests).toHaveLength(0)
        expect(h.facade.supportsLegacyRoute('GET', '/api/sessions')).toBe(true)
        expect(h.facade.supportsLegacyRoute('GET', '/api/sessions/s1/messages?limit=20')).toBe(true)
        expect(h.facade.supportsLegacyRoute('POST', '/api/auth')).toBe(true)
        expect(h.facade.supportsLegacyRoute('GET', '/api/bots')).toBe(true)
        expect(h.facade.supportsLegacyRoute('GET', '/api/sessions/s1/export')).toBe(true)
        expect(h.facade.supportsLegacyRoute('GET', '/api/sessions/s1/agent-directory')).toBe(false)
    })
})

describe('unmapped routes, error shapes and legacy transport contract', () => {
    it('unmapped routes return 501 core_route_unmapped, count diagnostics, and never hit the hub', async () => {
        const h = createHarness(sessionHandler())
        const res = await call(h.facade, 'GET', '/api/sessions/s1/agent-directory')
        expect(res.status).toBe(501)
        expect(res.json).toMatchObject({ code: 'core_route_unmapped' })
        expect(String(res.json.error)).toContain('GET /api/sessions/s1/agent-directory')
        expect(h.facade.diagnostics.unmappedLegacyRoutes.get('GET /api/sessions/s1/agent-directory')).toBe(1)
        expect(h.requests).toHaveLength(0)

        await call(h.facade, 'GET', '/api/sessions/s1/agent-directory')
        expect(h.facade.diagnostics.unmappedLegacyRoutes.get('GET /api/sessions/s1/agent-directory')).toBe(2)
    })

    it('hub errors are rewritten to {code, error:<message>, message} and keep HTTP <status> in the message', async () => {
        const h = createHarness((req) => {
            if (req.path === '/api/v1/sessions/missing') {
                return { status: 404, body: { error: { code: 'session_not_found', message: 'session missing' } } }
            }
            return sessionHandler()(req)
        })
        const res = await call(h.facade, 'GET', '/api/sessions/missing')
        expect(res.status).toBe(404)
        expect(res.json).toEqual({ code: 'session_not_found', error: 'session missing', message: 'session missing' })
        const fetchRes = toFetchResponse({ status: 404, statusText: 'Not Found', body: res.body })
        expect(fetchRes.status).toBe(404)
        expect(fetchRes.ok).toBe(false)
        await expect(fetchRes.json()).resolves.toEqual(res.json)
    })

    it('facade.authenticate bridges the static token and next requests use it + its namespace', async () => {
        const h = createHarness(sessionHandler(), { authMe: { user: null, scopes: 'admin' } })
        const auth = await h.facade.authenticate({ accessToken: 'tok:work' })
        expect(auth).toEqual({ token: 'tok', user: { id: 0, username: 'admin@work', firstName: 'Web User' } })
        h.requests.length = 0
        const res = await call(h.facade, 'GET', '/api/sessions', { token: null })
        expect(res.status).toBe(200)
        expect(h.requests[0]!.headers.authorization).toBe('Bearer tok')
        expect(h.requests[0]!.query.namespace).toBe('work')

        await expect(h.facade.authenticate({ passkeySession: 'pk' })).rejects.toMatchObject({ status: 501, code: 'core_auth_unsupported' })
    })
})

describe('core facade singleton helpers', () => {
    it('isRustCoreEnabled reads the flag; default facade is null in old mode; ensure/active/dispose work', () => {
        expect(isRustCoreEnabled({ env: {}, location: { origin: HUB, protocol: 'https:', search: '' }, storage: createMemoryStorage(), sessionStorage: createMemoryStorage() })).toBe(false)
        expect(isRustCoreEnabled({ env: {}, location: { origin: HUB, protocol: 'https:', search: '?core=rust' }, storage: createMemoryStorage(), sessionStorage: createMemoryStorage() })).toBe(true)

        // Explicitly installed facade for tests, then dispose/clear.
        window.history.replaceState(null, '', '/?core=rust')
        sessionStorage.clear()
        const h = createHarness(sessionHandler())
        __resetDefaultCoreFacadeForTests()
        __setDefaultCoreFacadeForTests(h.facade)
        try {
            expect(getDefaultCoreFacade()).toBe(h.facade)
            expect(activeBridge()).toBeNull()
            const bridge = ensureSingletonBridge('tok-test')
            expect(bridge).toBeTruthy()
            expect(activeBridge()).toBe(bridge)
            dispose()
            expect(activeBridge()).toBeNull()
        } finally {
            __resetDefaultCoreFacadeForTests()
            sessionStorage.clear()
            window.history.replaceState(null, '', '/')
        }
        expect(getDefaultCoreFacade()).toBeNull() // jsdom default URL has no ?core=rust
    })
})