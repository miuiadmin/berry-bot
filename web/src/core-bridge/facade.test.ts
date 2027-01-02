import { beforeEach, describe, expect, it } from 'vitest'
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
import { resolveCoreConfig, type CoreConfig } from '@/core/mode'
import { noticeLineId, projectNoticeLine, projectSessionView } from './projections'
import type { CoreSessionViewModel, NormalizedSessionDto, NormalizedSessionView } from './projections'
import { CoreBridgeError } from '@/core/transport'
import { projectHostHealth } from './facadeHelpers'
import { isSessionRecord } from '@/lib/protocolLite'
import { subscribeCoreEvents } from './events'
import {
    createFetchRecorder,
    createMemoryStorage,
    waitUntil,
    type FakeHttpHandler
} from './__fixtures__/test-doubles'
import { createEmulatedClient, type EmulatedSocket } from './__fixtures__/emulated-client'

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
    ws: { sockets: EmulatedSocket[] }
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
                sockets
            }).client,
        storage,
        now: () => 1_111
    })
    return { facade, requests: recorder.requests, views, storage, ws: { sockets } }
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
        if (req.path === '/api/v1/sessions/s1/timeline' && req.method === 'GET') {
            return {
                body: {
                    kind: 'timeline', epoch: 7, rows: [], nextBefore: null, nextAfter: null,
                    hasMoreBefore: false, hasMoreAfter: false, head: null, lastSeq: 50, transcriptSeq: 0
                }
            }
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
        expect(sessions[0]).toMatchObject({ id: 's1', pinned: true, readState: { readRevision: 10, manualUnread: false, version: 10 } })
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

    it('projects runner hostHealth into Machine.health with derived percentages', () => {
        const GiB = 1024 ** 3
        const machine = projectMachine({
            id: 'm1',
            onlineState: 'online',
            capabilities: {
                hostHealth: {
                    cpuCores: 8,
                    load1: 1.25,
                    memoryTotalBytes: 16 * GiB,
                    memoryAvailableBytes: 4 * GiB,
                    diskTotalBytes: 200 * GiB,
                    diskAvailableBytes: 50 * GiB,
                    capturedAt: 123456,
                },
            },
        })
        expect(machine.health).toEqual({
            collectedAt: 123456,
            cpuCount: 8,
            load1m: 1.25,
            memoryPercent: 75,
            diskTotalBytes: 200 * GiB,
            diskUsedBytes: 150 * GiB,
            diskAvailableBytes: 50 * GiB,
        })
        expect((machine.metadata as Record<string, unknown> | null)?.hostHealth).toBeTruthy()

        // Canonical fields from a newer runner pass through unchanged.
        expect(projectHostHealth({
            collectedAt: 9,
            cpuCount: 4,
            cpuPercent: 42.4,
            memoryPercent: 61,
            uptimeSeconds: 3600,
            load1m: 0.5,
            diskTotalBytes: 100,
            diskUsedBytes: 40,
            diskAvailableBytes: 60,
        })).toEqual({
            collectedAt: 9,
            cpuCount: 4,
            load1m: 0.5,
            cpuPercent: 42,
            memoryPercent: 61,
            uptimeSeconds: 3600,
            diskTotalBytes: 100,
            diskUsedBytes: 40,
            diskAvailableBytes: 60,
        })
        expect(projectHostHealth({})).toBeNull()
        expect(projectHostHealth(null)).toBeNull()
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

describe('legacy route table — messages pagination (timeline cursor)', () => {
    const messageRow = (id: string, seq: number, createdAt: number, overrides: Record<string, unknown> = {}) => ({
        kind: 'message',
        seq,
        id,
        localId: null,
        role: 'user',
        content: { type: 'text', text: id },
        createdAt,
        invokedAt: null,
        deliveryState: 'sent',
        ...overrides
    })

    const timelineBody = (overrides: Record<string, unknown> = {}) => ({
        kind: 'timeline',
        epoch: 7,
        rows: [],
        nextBefore: null,
        nextAfter: null,
        hasMoreBefore: false,
        hasMoreAfter: false,
        head: null,
        lastSeq: 50,
        ...overrides
    })

    const withTimeline = (
        body: Record<string, unknown> | ((req: { query: Record<string, string> }) => Record<string, unknown>),
        status = 200
    ): FakeHttpHandler => (req) => {
        if (req.path === '/api/v1/sessions/s1/timeline') {
            return { status, body: typeof body === 'function' ? body(req) : body }
        }
        return sessionHandler()(req)
    }

    it('latest page is one timeline read: rows pass through, cursors and head come from the hub', async () => {
        const rows = [
            messageRow('m1', 2, 1020, {
                role: 'assistant',
                deliveredState: undefined,
                content: { type: 'legacy', raw: { role: 'agent', content: { type: 'output', data: { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'old text' }] } } } } }
            }),
            messageRow('m2', 3, 1030, { role: 'assistant', content: { type: 'text', text: '答案' } })
        ]
        const h = createHarness(withTimeline(timelineBody({
            rows, nextBefore: '7:2', head: { seq: 3, at: 1030 }, lastSeq: 3, lastEventAt: 1030, hasMoreBefore: true
        })))
        const res = await call(h.facade, 'GET', '/api/sessions/s1/messages?limit=20&withRowHashes=1&minConversation=1')
        const req = h.requests.find((r) => r.path === '/api/v1/sessions/s1/timeline')!
        expect(req.query).toEqual({ limit: '20', minConversation: '1' })
        expect(h.requests.some((r) => r.path.endsWith('/transcript'))).toBe(false)
        const messages = res.json.messages as Array<Record<string, unknown>>
        expect(messages.map((m) => m.id)).toEqual(['m1', 'm2'])
        expect(messages[0]).toMatchObject({ role: 'assistant', text: 'old text', seq: 2 })
        expect((messages[0]!.content as Record<string, unknown>).role).toBe('agent')
        expect(messages[1]).toMatchObject({ id: 'm2', seq: 3 })
        const page = res.json.page as Record<string, unknown>
        expect(page).toMatchObject({
            direction: 'latest', limit: 20, epoch: 7, reset: false,
            nextBeforeSeq: 2, nextBeforeAt: 1020, snapshotHeadSeq: 3, snapshotHeadAt: 1030,
            hasMore: true, readThroughRevision: 3
        })
        expect(page.nextAfterSeq).toBeNull()
        for (const message of messages) expect(typeof message.rowHash).toBe('string')
    })

    it('latest page certifies reading only through the content head, not the journal head', async () => {
        // Journal seq 10 (a thinking/tool event) is newer than the newest
        // content event (seq 6). A read cursor must stop at 6; otherwise the
        // page would claim to have read content not written yet.
        const h = createHarness(withTimeline(timelineBody({ lastSeq: 10, transcriptSeq: 6 })))
        const res = await call(h.facade, 'GET', '/api/sessions/s1/messages?limit=20')
        expect((res.json.page as Record<string, unknown>).readThroughRevision).toBe(6)
    })

    it('before page maps the cursor to the journal seq and reports the hub boundary', async () => {
        const rows = [
            messageRow('m601', 601, 7010, { role: 'assistant' }),
            messageRow('m602', 602, 7020, { role: 'assistant' })
        ]
        const h = createHarness(withTimeline(timelineBody({
            rows, nextBefore: '7:601', hasMoreBefore: true, head: { seq: 602, at: 7020 }
        })))
        const res = await call(h.facade, 'GET', '/api/sessions/s1/messages?limit=200&beforeSeq=801&beforeAt=5000')
        const req = h.requests.find((r) => r.path === '/api/v1/sessions/s1/timeline')!
        expect(req.query).toEqual({ limit: '200', before: '7:801' })
        expect((res.json.messages as Array<Record<string, unknown>>).map((m) => m.seq)).toEqual([601, 602])
        expect(res.json.page).toMatchObject({
            direction: 'before', limit: 200, epoch: 7, reset: false,
            nextBeforeSeq: 601, nextBeforeAt: 5000, snapshotHeadSeq: 602, snapshotHeadAt: 7020,
            hasMore: true
        })
    })

    it('a position-only cursor (no seq) has no timeline page and is counted', async () => {
        const h = createHarness(withTimeline(timelineBody()))
        const res = await call(h.facade, 'GET', '/api/sessions/s1/messages?limit=20&beforeAt=1040')
        expect(res.status).toBe(200)
        expect(res.json.messages).toEqual([])
        expect(res.json.page).toMatchObject({ direction: 'before', hasMore: false, nextBeforeSeq: null })
        expect(h.requests.some((r) => r.path.endsWith('/timeline'))).toBe(false)
        expect(h.facade.diagnostics.messagesAfterFallback).toBe(1)
    })

    it('after page maps after/until to journal cursors and reports the session head', async () => {
        const rows = [messageRow('m10', 10, 1100), messageRow('m11', 11, 1110)]
        const h = createHarness(withTimeline(timelineBody({
            rows, nextAfter: '7:11', hasMoreAfter: true, head: { seq: 99, at: 1990 }
        })))
        const res = await call(h.facade, 'GET', '/api/sessions/s1/messages?afterAt=100&afterSeq=2&limit=20&untilAt=99999&untilSeq=99')
        const req = h.requests.find((r) => r.path === '/api/v1/sessions/s1/timeline')!
        expect(req.query).toEqual({ limit: '20', after: '7:2', before: '7:100' })
        const page = res.json.page as Record<string, unknown>
        expect(page).toMatchObject({
            direction: 'after', limit: 20, epoch: 7, reset: false,
            nextBeforeSeq: null, nextBeforeAt: null, nextAfterSeq: 11, nextAfterAt: 1110,
            snapshotHeadSeq: 99, snapshotHeadAt: 1990, hasMore: true
        })
        expect(page.readThroughRevision).toBeUndefined()
        expect(h.facade.diagnostics.messagesAfterFallback).toBe(0)
    })

    it('after page snapshot head covers tool rows newer than the newest message row', async () => {
        const tool = { callId: 'call_late', name: 'Bash', kind: 'execute', status: 'completed', input: { command: 'true' }, output: 'ok' }
        const rows = [
            messageRow('m10', 10, 1000),
            { kind: 'toolCall', seq: 20, callId: 'call_late', startedAt: 2000, tool },
            { kind: 'toolResult', seq: 30, callId: 'call_late', completedAt: 3000, tool }
        ]
        const h = createHarness(withTimeline(timelineBody({
            rows, nextAfter: '7:30', hasMoreAfter: false,
            // The hub's `head` is the newest message row only (seq 10), while
            // the journal head (and the page's nextAfter) is the tool result.
            head: { seq: 10, at: 1000 }, lastSeq: 30, lastEventAt: 3000
        })))
        const res = await call(h.facade, 'GET', '/api/sessions/s1/messages?afterAt=900&afterSeq=9&limit=20')
        expect(res.json.page).toMatchObject({
            direction: 'after', nextAfterSeq: 30, nextAfterAt: 3000,
            snapshotHeadSeq: 30, snapshotHeadAt: 3000
        })
    })

    it('maps tool calls, results with their images, and thinking blocks into the old rows', async () => {
        const toolA = { callId: 'call_a', name: 'Bash', kind: 'execute', status: 'completed', input: { command: 'ls' }, output: 'a' }
        const toolImg = {
            callId: 'call_img', name: 'Read', status: 'completed',
            output: [
                { type: 'text', text: 'the screenshot' },
                { type: 'image', source: { type: 'file', file_id: 'file_imgabc', media_type: 'image/png' }, image_id: 'file_imgabc', file_name: 'Read-49779094.png' }
            ]
        }
        const rows = [
            messageRow('m1', 1, 1010),
            { kind: 'reasoning', seq: 2, id: 'think-a', streamId: 'think-a', itemId: 'think-a', startedAt: 1012, settledAt: 1013, text: 'thinking…' },
            { kind: 'toolCall', seq: 3, callId: 'call_a', startedAt: 1015, tool: toolA },
            { kind: 'toolResult', seq: 4, callId: 'call_a', completedAt: 1017, tool: toolA },
            { kind: 'toolCall', seq: 5, callId: 'call_img', startedAt: 1020, tool: toolImg },
            { kind: 'toolResult', seq: 6, callId: 'call_img', completedAt: 1022, tool: toolImg },
            messageRow('m2', 7, 1090, { role: 'assistant', content: { type: 'text', text: 'done' } })
        ]
        const h = createHarness(withTimeline(timelineBody({
            rows, nextBefore: '7:1', head: { seq: 7, at: 1090 }, hasMoreBefore: false
        })))
        const res = await call(h.facade, 'GET', '/api/sessions/s1/messages?limit=20&withRowHashes=1&minConversation=1')
        const messages = res.json.messages as Array<Record<string, unknown>>
        expect(messages.map((m) => m.id)).toEqual([
            'm1', 'live-stream:think-a', 'tool-call:call_a', 'tool-result:call_a',
            'tool-call:call_img', 'tool-result:call_img', 'image:call_img:file_imgabc', 'm2'
        ])
        const callRow = messages[2]!
        expect(callRow).toMatchObject({ seq: null, createdAt: 1015, invokedAt: null, role: 'assistant' })
        expect((callRow.content as { content: { data: { message: { content: Array<{ type: string; name: string }> } } } }).content.data.message.content[0]).toMatchObject({ type: 'tool_use', id: 'call_a', name: 'Bash' })
        const resultRow = messages[3]!
        expect(resultRow).toMatchObject({ createdAt: 1017, invokedAt: null })
        const image = messages[6]!
        expect(image).toMatchObject({ createdAt: 1023, invokedAt: null, role: 'assistant' })
        expect((image.content as { content: { data: Record<string, unknown> } }).content.data).toMatchObject({
            type: 'generated-image', imageId: 'file_imgabc', fileName: 'Read-49779094.png', mimeType: 'image/png',
            source: { ingress: 'tool_result', toolCallId: 'call_img', toolName: 'Read' }
        })
        const block = (messages[1]!.content as { content: { data: Record<string, unknown> } }).content.data
        expect(block).toEqual({ type: 'reasoning', id: 'think-a', message: 'thinking…' })
        for (const row of messages) expect(typeof row.rowHash).toBe('string')
    })

    it("maps a line the runner kept into the page at the moment it was said, under the live row's id", async () => {
        const line = 'Claude has sent nothing for 3 minutes and the turn is still open. It may be waiting on the model.'
        const rows = [
            messageRow('m1', 1, 1010),
            { kind: 'notice', seq: 2, id: 'notice:3:2', at: 1012, severity: 'warning', title: null, message: line },
            messageRow('m2', 3, 1090, { role: 'assistant', content: { type: 'text', text: 'done' } })
        ]
        const h = createHarness(withTimeline(timelineBody({ rows })))
        const res = await call(h.facade, 'GET', '/api/sessions/s1/messages?limit=20')
        const messages = res.json.messages as Array<Record<string, unknown>>
        expect(messages.map((m) => m.id)).toEqual(['m1', 'notice:3:2', 'm2'])
        // The row the live event seats for the same line (`noticeLineId`): one row in the window.
        expect(messages[1]).toMatchObject({ ...projectNoticeLine('notice:3:2', 1012, line), id: 'notice:3:2' })
        expect(noticeLineId(3, 2, 'evt_2')).toBe('notice:3:2')
    })

    it('an epoch-moved cursor asks for a reset with the fresh epoch', async () => {
        const h = createHarness((req) => {
            if (req.path === '/api/v1/sessions/s1/timeline') {
                return { body: { kind: 'snapshot_required', reason: 'epoch_changed', epoch: 8 } }
            }
            if (req.path === '/api/v1/sessions/s1' && req.method === 'GET') {
                return { body: { session: { ...dtoOf('s1'), epoch: 8 } } }
            }
            return sessionHandler()(req)
        })
        const res = await call(h.facade, 'GET', '/api/sessions/s1/messages?limit=20&beforeSeq=5&beforeAt=1050')
        expect(res.status).toBe(200)
        expect(res.json.messages).toEqual([])
        expect(res.json.page).toMatchObject({ direction: 'before', epoch: 8, reset: true, hasMore: false })
    })

    it('a failed timeline read fails the page instead of returning rows without tools', async () => {
        const h = createHarness(withTimeline(timelineBody(), 503))
        const res = await call(h.facade, 'GET', '/api/sessions/s1/messages?limit=20')
        expect(res.status).toBe(503)
    })

    it('rows carry a stable rowHash so an unchanged poll keeps row identity', async () => {
        const rows = [messageRow('m1', 1, 1010), messageRow('m2', 2, 1020)]
        const h = createHarness(withTimeline(timelineBody({ rows })))
        const first = await call(h.facade, 'GET', '/api/sessions/s1/messages?limit=20')
        const second = await call(h.facade, 'GET', '/api/sessions/s1/messages?limit=20')
        const hashes = (res: typeof first) => (res.json.messages as Array<Record<string, unknown>>).map((m) => m.rowHash)
        expect(hashes(first)).toHaveLength(2)
        expect(hashes(first).every((hash) => typeof hash === 'string' && hash.length > 0)).toBe(true)
        expect(hashes(second)).toEqual(hashes(first))
    })
})

describe('legacy route table — writes and permissions', () => {
    // What a page was served as scheduled rows outlives a facade in the browser's storage; each test starts bare.
    beforeEach(() => localStorage.removeItem('berry_core_served_schedules:s1'))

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

    /** The hub's task as a scheduled send: active, one run, not yet out. */
    const oneShot = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
        id: 'task-1', sessionId: 's1', kind: 'repeat', state: 'active', items: ['later'], intervalMs: 60_000,
        maxRuns: 1, runCount: 0, nextRunAt: 2_000_000, startAt: 2_000_000, pendingLocalId: null, createdAt: 1_000,
        ...over
    })

    /**
     * The hub's task routes over the session handler. `list` is the task list
     * the hub answers (live, so a test can take one away); `rows` is what the
     * hub knows of prompt rows, by localId — nothing unless a test says so;
     * `deleted` is what was deleted.
     */
    function withTasks(list: unknown[], inner: FakeHttpHandler = sessionHandler()): { handler: FakeHttpHandler; list: unknown[]; rows: Map<string, Record<string, unknown>>; deleted: string[] } {
        const deleted: string[] = []
        const rows = new Map<string, Record<string, unknown>>()
        const handler: FakeHttpHandler = (req) => {
            if (req.path === '/api/v1/sessions/s1/tasks' && req.method === 'GET') return { body: { tasks: list } }
            if (req.path === '/api/v1/sessions/s1/tasks' && req.method === 'POST') {
                const clientLocalId = (req.body as Record<string, unknown> | undefined)?.clientLocalId
                return { body: { task: oneShot(typeof clientLocalId === 'string' ? { clientLocalId } : {}) } }
            }
            const one = /^\/api\/v1\/sessions\/s1\/tasks\/([^/]+)$/.exec(req.path)
            if (one && req.method === 'DELETE') {
                deleted.push(decodeURIComponent(one[1]!))
                return { body: { ok: true } }
            }
            if (req.path === '/api/v1/sessions/s1/queue' && req.method === 'GET') return { body: { items: [] } }
            if (req.path === '/api/v1/sessions/s1/messages/states' && req.method === 'POST') {
                const localIds: unknown[] = Array.isArray((req.body as Record<string, unknown> | undefined)?.localIds)
                    ? ((req.body as Record<string, unknown>).localIds as unknown[])
                    : []
                return { body: { states: localIds.flatMap((id) => (typeof id === 'string' && rows.has(id) ? [rows.get(id)] : [])) } }
            }
            return inner(req)
        }
        return { handler, list, rows, deleted }
    }

    /** An open stream to the session, as a page has: what the facade publishes lands in `events`. */
    async function openEvents(h: ReturnType<typeof createHarness>): Promise<{ events: Array<Record<string, unknown>>; close: () => void }> {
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
        return { events, close: () => subscription.dispose() }
    }

    it('POST /api/sessions/:id/messages maps text/localId/attachments to /prompt; a scheduled one is a task that runs once', async () => {
        const h = createHarness(withTasks([]).handler)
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

        // A message for a time of the person's own: the hub's schedule, not a prompt now —
        // made under the page's client id, so a repeated create is the same task.
        h.requests.length = 0
        const scheduled = await call(h.facade, 'POST', '/api/sessions/s1/messages', {
            body: { text: 'later', localId: 'l-later', scheduledAt: 2_000_000 }
        })
        expect(scheduled.status).toBe(200)
        expect(scheduled.json).toEqual({})
        const taskReq = h.requests.find((r) => r.path === '/api/v1/sessions/s1/tasks')!
        expect(taskReq.method).toBe('POST')
        expect(taskReq.body).toEqual({ kind: 'repeat', text: 'later', intervalMs: 60_000, maxRuns: 1, startAt: 2_000_000, clientLocalId: 'l-later' })
        expect(h.requests.some((r) => r.path.endsWith('/prompt'))).toBe(false)

        // As the old Web's schema had it: a client id, no attachments, not a steer, at most a week ahead.
        for (const body of [
            { text: 'later', scheduledAt: 2_000_000 },
            { text: 'later', localId: 'x', scheduledAt: 2_000_000, attachments: [{ id: 'f', filename: 'a', mimeType: 'text/plain', size: 1 }] },
            { text: 'later', localId: 'x', scheduledAt: 2_000_000, deliveryMode: 'steer' },
            { text: 'later', localId: 'x', scheduledAt: 1_111 + 7 * 24 * 60 * 60 * 1000 + 1 },
            { text: 'later', localId: 'x', scheduledAt: 1.5 }
        ]) {
            h.requests.length = 0
            const refused = await call(h.facade, 'POST', '/api/sessions/s1/messages', { body })
            expect(refused.status).toBe(400)
            expect(refused.json.code).toBe('invalid_request')
            expect(h.requests.some((r) => r.path.endsWith('/tasks') || r.path.endsWith('/prompt'))).toBe(false)
        }
    })

    it('a scheduled send is the pending row of the hub\'s one-shot task, and cancelling it deletes the task', async () => {
        const tasks = withTasks([oneShot({ clientLocalId: 'l-later' })])
        const h = createHarness(tasks.handler)
        makeS1View(h.views)
        // Under the hub's own id — the one the sent row will have, the same on every page and after a reload.
        const res = await call(h.facade, 'GET', '/api/sessions/s1/messages?limit=20')
        const messages = res.json.messages as Array<Record<string, unknown>>
        expect(messages).toHaveLength(1)
        expect(messages[0]).toMatchObject({
            id: 'berry-task:task-1:1', localId: null, role: 'user', text: 'later', seq: null,
            createdAt: 1_000, invokedAt: null, status: 'queued', scheduledAt: 2_000_000
        })
        // The page's bounds are the hub's own: a schedule moves nothing.
        expect((res.json.page as Record<string, unknown>).snapshotHeadSeq).toBe(50)

        // Only a page's latest page reads the task list; a catch-up page does not grow one.
        h.requests.length = 0
        await call(h.facade, 'GET', '/api/sessions/s1/messages?afterSeq=40&limit=20')
        expect(h.requests.some((r) => r.path === '/api/v1/sessions/s1/tasks')).toBe(false)

        // Cancelled by that id: the hub's task is deleted, the prompt queue is not asked.
        h.requests.length = 0
        const cancelled = await call(h.facade, 'DELETE', '/api/sessions/s1/messages/berry-task:task-1:1')
        expect(cancelled.status).toBe(200)
        expect(cancelled.json).toEqual({ status: 'cancelled', localId: 'berry-task:task-1:1' })
        expect(tasks.deleted).toEqual(['task-1'])
        expect(h.requests.some((r) => r.path.includes('/queue/'))).toBe(false)

        // What the old Web asks on every connect, the task list answers — never the id's shape.
        // Still waiting for its time: queued, by the row's id and by the client id it was made under.
        const waiting = await call(h.facade, 'POST', '/api/sessions/s1/messages/queued-state', {
            body: { localIds: ['berry-task:task-1:1', 'l-later'] }
        })
        expect(waiting.json).toEqual({
            queuedLocalIds: ['berry-task:task-1:1', 'l-later'], indeterminateLocalIds: [], invokedLocalMessages: []
        })
        // The task is gone (cancelled from another tab, or its time came and went): nothing of the page's
        // to report, so the page drops the row it kept.
        tasks.list.length = 0
        const gone = await call(h.facade, 'POST', '/api/sessions/s1/messages/queued-state', {
            body: { localIds: ['berry-task:task-1:1', 'l-later'] }
        })
        expect(gone.json).toEqual({ queuedLocalIds: [], indeterminateLocalIds: [], invokedLocalMessages: [] })
        // Fired: its prompt is a row like any other, and the row's own state answers.
        tasks.list.push(oneShot({ clientLocalId: 'l-later', runCount: 1, pendingLocalId: 'berry-task:task-1:1' }))
        tasks.rows.set('berry-task:task-1:1', { localId: 'berry-task:task-1:1', createdAt: 1_000, invokedAt: null, deliveryState: 'queued' })
        const fired = await call(h.facade, 'POST', '/api/sessions/s1/messages/queued-state', {
            body: { localIds: ['berry-task:task-1:1', 'l-later'] }
        })
        expect(fired.json).toEqual({
            queuedLocalIds: ['berry-task:task-1:1'], indeterminateLocalIds: [], invokedLocalMessages: []
        })
    })

    it('the page that sent it sees the hub\'s row at once; the task list names no scheduled send twice; a row the hub no longer holds is taken away', async () => {
        const tasks = withTasks([])
        const h = createHarness(tasks.handler)
        makeS1View(h.views)
        const { events, close } = await openEvents(h)
        __setDefaultCoreFacadeForTests(h.facade)
        const nativeTransport = {
            owner: h.facade,
            request: (method: string, path: string, init?: { query?: Record<string, string | number | boolean | null | undefined>; body?: unknown; signal?: AbortSignal; timeoutMs?: number | null }) =>
                h.facade.getRestClient('tok-test').request(method, path, {
                    query: init?.query,
                    body: init?.body,
                    signal: init?.signal,
                    timeoutMs: init?.timeoutMs
                }),
            raw: async () => { throw new Error('unused') },
            token: () => 'tok-test',
            now: () => 1_111,
            namespace: () => 'default'
        }
        const listTasks = async () => await (await import('@/api/coreTasks')).nativeListSessionTasks(nativeTransport as never, 's1')

        // The page's own optimistic copy goes, and the hub's pending row — under the hub's id — takes its place.
        const sent = await call(h.facade, 'POST', '/api/sessions/s1/messages', {
            body: { text: 'later', localId: 'l-later', scheduledAt: 2_000_000 }
        })
        expect(sent.json).toEqual({})
        expect(events.map((event) => event.type)).toEqual(['message-cancelled', 'message-received'])
        expect(events[0]).toMatchObject({ sessionId: 's1', messageId: 'l-later' })
        expect(events[1]).toMatchObject({
            sessionId: 's1',
            message: { id: 'berry-task:task-1:1', localId: null, status: 'queued', scheduledAt: 2_000_000 }
        })

        // The list the panel reads as its tasks: an active scheduled send is the 定时发送 row's alone,
        // not a "loop" of one run beside it; a paused one is a task again, where it can be resumed or deleted.
        tasks.list.push(
            oneShot(),
            oneShot({ id: 'task-paused', state: 'paused' }),
            { id: 'task-loop', sessionId: 's1', kind: 'repeat', state: 'active', items: ['again'], maxRuns: null, runCount: 0 }
        )
        window.history.replaceState(null, '', '/?core=rust')
        sessionStorage.clear()
        __setDefaultCoreFacadeForTests(h.facade)
        const listed = await listTasks()
        expect((listed.tasks as Array<Record<string, unknown>>).map((task) => task.id)).toEqual(['task-paused', 'task-loop'])

        // Served by a latest page; then cancelled from elsewhere, the hub left with no row under the id:
        // the next task list says so, in the word the old Web already drops a row by.
        await call(h.facade, 'GET', '/api/sessions/s1/messages?limit=20')
        tasks.list.splice(0, 1)
        events.length = 0
        await listTasks()
        await waitUntil(() => events.length > 0)
        expect(events).toEqual([{ type: 'message-cancelled', sessionId: 's1', messageId: 'berry-task:task-1:1' }])

        // Fired instead of cancelled — its prompt is a row on its way: nothing is said, the row replaces it in place.
        tasks.list.push(oneShot({ id: 'task-2' }))
        await call(h.facade, 'GET', '/api/sessions/s1/messages?limit=20')
        tasks.list.splice(tasks.list.findIndex((task) => (task as Record<string, unknown>).id === 'task-2'), 1)
        tasks.rows.set('berry-task:task-2:1', { localId: 'berry-task:task-2:1', createdAt: 1_000, invokedAt: null, deliveryState: 'queued' })
        events.length = 0
        await listTasks()
        await new Promise((resolve) => setTimeout(resolve, 30))
        expect(events).toEqual([])
        __resetDefaultCoreFacadeForTests()
        window.history.replaceState(null, '', '/')
        sessionStorage.clear()
        close()
    })

    it('what a page was served is still known after a reload: the next page without it takes the row away', async () => {
        const tasks = withTasks([oneShot()])
        const first = createHarness(tasks.handler)
        makeS1View(first.views)
        const served = await call(first.facade, 'GET', '/api/sessions/s1/messages?limit=20')
        expect((served.json.messages as unknown[]).length).toBeGreaterThan(0)

        // Reloaded: a new facade, the same browser's storage; the task was cancelled from elsewhere meanwhile.
        tasks.list.length = 0
        const second = createHarness(tasks.handler)
        makeS1View(second.views)
        const { events, close } = await openEvents(second)
        await call(second.facade, 'GET', '/api/sessions/s1/messages?limit=20')
        await waitUntil(() => events.length > 0)
        expect(events).toEqual([{ type: 'message-cancelled', sessionId: 's1', messageId: 'berry-task:task-1:1' }])
        close()
    })

    it('a task that already sent, repeats, or is no scheduled send is no pending row', async () => {
        const tasks = withTasks([
            oneShot({ id: 'task-out', pendingLocalId: 'berry-task:task-out:1' }),
            oneShot({ id: 'task-many', maxRuns: 3 }),
            oneShot({ id: 'task-queue', kind: 'queue' }),
            oneShot({ id: 'task-paused', state: 'paused' }),
            oneShot({ id: 'task-run', runCount: 1 }),
            { id: 'not-a-task' }
        ])
        const h = createHarness(tasks.handler)
        makeS1View(h.views)
        const res = await call(h.facade, 'GET', '/api/sessions/s1/messages?limit=20')
        expect(res.status).toBe(200)
        expect(res.json.messages).toEqual([])
    })

    it('when the task list cannot be read, the page is served without its schedules', async () => {
        const h = createHarness(sessionHandler())
        makeS1View(h.views)
        const res = await call(h.facade, 'GET', '/api/sessions/s1/messages?limit=20')
        expect(res.status).toBe(200)
        expect(res.json.messages).toEqual([])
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

    it('the effort menu reaches the hub beside the session', async () => {
        const h = createHarness(sessionHandler())
        const effort = await call(h.facade, 'POST', '/api/sessions/s1/effort', { body: { effort: 'high' } })
        expect(effort.status).toBe(200)
        expect(effort.json).toEqual({ ok: true })
        // The session keeps its model; the effort is what changes.
        const sent = h.requests.find((r) => r.path === '/api/v1/sessions/s1/model')!
        expect(sent.method).toBe('POST')
        expect(sent.body).toEqual({ effort: 'high' })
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
        // Calls Hub POST /api/v1/sessions/s1/force-stop directly (Berry 2.1 WB-M1);
        // fake hub without that route returns 404 -> falls back honestly to 501.
        expect(h.requests.some((r) => r.path === '/api/v1/sessions/s1/force-stop')).toBe(true)
        expect([200, 501]).toContain(forced.status)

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
        const { events, close } = await openEvents(h)
        try {
            const res = await call(h.facade, 'PUT', '/api/sessions/s1/read-state', { body: { type: 'read', readRevision: 20, expectedVersion: 10 } })
            expect(res.json).toEqual({ readState: { readRevision: 20, manualUnread: false, version: 7000000021 } })
            // The write's acknowledged state reaches the page's summary at once:
            // its next acknowledgement starts from this version, not a stale poll's.
            expect(events).toContainEqual({
                type: 'session-updated',
                sessionId: 's1',
                data: { readState: { readRevision: 20, manualUnread: false, version: 7000000021 } }
            })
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
            expect(events.at(-1)).toEqual({
                type: 'session-updated',
                sessionId: 's1',
                data: { readState: { readRevision: 20, manualUnread: true, version: 7000000022 } }
            })
        } finally { close() }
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
        expect(h.facade.supportsLegacyRoute('GET', '/api/bots')).toBe(false)
        expect(h.facade.supportsLegacyRoute('GET', '/api/sessions/s1/messages')).toBe(true)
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

    it('routes POST /api/notices/:id/ack to POST /api/v1/notices/:id/ack', async () => {
        const base = sessionHandler()
        const h = createHarness((req) => {
            if (req.method === 'POST' && req.path === '/api/v1/notices/n-42/ack') {
                return { status: 200, body: { ok: true, noticeId: 'n-42', ackedAt: 1_798_610_000_000 } }
            }
            return base(req)
        })
        const res = await call(h.facade, 'POST', '/api/notices/n-42/ack')
        expect(res.status).toBe(200)
        expect(res.json).toEqual({ ok: true, noticeId: 'n-42', ackedAt: 1_798_610_000_000 })
        const hit = h.requests.find((r) => r.path === '/api/v1/notices/n-42/ack')
        expect(hit?.method).toBe('POST')
    })
})
