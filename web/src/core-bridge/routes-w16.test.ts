/**
 * W1.6 tests: legacy data-layer routes added for core mode — feature
 * degradation, New Session spawn/availability, model discovery, search,
 * message context, settings/usage, scratchlist/upload and safe empty states.
 */

import { describe, expect, it, vi } from 'vitest'
import { createCoreFacade } from './facade'
import { resolveCoreConfig } from './config'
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

    it('bootstrap carries the projected features, voiceBackend empty, and never clientCapabilities', async () => {
        const h = createHarness(basicHub())
        const res = await call(h, 'GET', '/api/bootstrap?jobStates=true')
        expect(res.status).toBe(200)
        expect(res.json.clientCapabilities).toBeUndefined()
        expect(res.json.voiceBackend).toEqual({ backend: null, backends: [] })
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

describe('W1.6 New Session: spawn, availability, paths, machine directory', () => {
    it('spawn creates the session via POST /api/v1/sessions and returns the legacy success response', async () => {
        const h = createHarness(basicHub((req) => {
            if (req.path === '/api/v1/auth/me') return { body: { user: null, scopes: 'admin' } }
            if (req.path === '/api/v1/sessions' && req.method === 'POST') {
                return { status: 201, body: { session: dtoOf('req-1', { namespace: 'work', cwd: '/work/proj', agent: 'claude', model: 'sonnet' }) } }
            }
            return { status: 404, body: { error: { code: 'not_found', message: 'no' } } }
        }))
        await h.facade.authenticate({ accessToken: 'tok:work' })
        const res = await call(h, 'POST', '/api/machines/m1/spawn', {
            token: 'tok',
            body: {
                directory: '/work/proj',
                agent: 'claude',
                model: 'sonnet',
                effort: 'high',
                permissionMode: 'acceptEdits',
                sessionType: 'simple',
                requestId: 'req-1'
            }
        })
        expect(res.status).toBe(200)
        expect(res.json).toEqual({ type: 'success', sessionId: 'req-1' })
        const createReq = h.requests.find((r) => r.path === '/api/v1/sessions' && r.method === 'POST')!
        expect(createReq.body).toEqual({
            machineId: 'm1',
            cwd: '/work/proj',
            namespace: 'work',
            agent: 'claude',
            model: 'sonnet',
            sessionId: 'req-1',
            metadata: {
                flavor: 'claude',
                effort: 'high',
                permissionMode: 'acceptEdits',
                sessionType: 'simple'
            }
        })
        expect(h.facade.ensureBridge('tok').getSessionDto('req-1')).toMatchObject({ id: 'req-1', namespace: 'work', cwd: '/work/proj' })

        const receipt = await call(h, 'GET', '/api/machines/m1/spawn/req-1')
        expect(receipt.json).toEqual({ type: 'success', sessionId: 'req-1' })
        const missing = await call(h, 'GET', '/api/machines/m1/spawn/unknown')
        expect(missing.status).toBe(200)
        expect(missing.json.type).toBe('error')
        expect(missing.json.code).toBe('spawn_receipt_unavailable')
        expect(String(missing.json.message)).toContain('No session creation receipt')
    })

    it('spawn omits model for auto, drops an invalid requestId as sessionId, and turns hub refusals into error results', async () => {
        let failWith: { status: number; body: unknown } | null = null
        const h = createHarness(basicHub((req) => {
            if (req.path === '/api/v1/sessions' && req.method === 'POST') {
                if (failWith) return failWith
                return { status: 201, body: { session: dtoOf('sess-generated') } }
            }
            return { status: 404, body: { error: { code: 'not_found', message: 'no' } } }
        }))
        await call(h, 'POST', '/api/machines/m1/spawn', {
            token: 'tok',
            body: { directory: '/work', agent: 'codex', model: 'auto', requestId: 'bad id!' }
        })
        const createReq = h.requests.find((r) => r.path === '/api/v1/sessions' && r.method === 'POST')!
        const sent = createReq.body as Record<string, unknown>
        expect(sent).toMatchObject({ machineId: 'm1', cwd: '/work', agent: 'codex', namespace: 'default' })
        expect('model' in sent).toBe(false)
        expect('sessionId' in sent).toBe(false)

        failWith = { status: 403, body: { error: { code: 'machine_namespace_mismatch', message: 'machine m1 belongs to another namespace' } } }
        const refused = await call(h, 'POST', '/api/machines/m1/spawn', { body: { directory: '/work', requestId: 'req-2' } })
        expect(refused.status).toBe(200)
        expect(refused.json).toEqual({
            type: 'error',
            message: 'machine m1 belongs to another namespace',
            code: 'machine_namespace_mismatch'
        })

        failWith = { status: 401, body: { error: { code: 'invalid_credentials', message: 'bad token' } } }
        const unauth = await call(h, 'POST', '/api/machines/m1/spawn', { body: { directory: '/work' } })
        expect(unauth.status).toBe(401)

        const invalid = await call(h, 'POST', '/api/machines/m1/spawn', { body: { directory: '   ' } })
        expect(invalid.status).toBe(400)
        expect(invalid.json.code).toBe('invalid_request')
    })

    it('agent-availability reads runner capabilities.agents and falls back to creatable flavors', async () => {
        let capabilities: unknown = { agents: ['claude', 'codex'], streaming: true, terminal: true }
        const h = createHarness(basicHub((req) => {
            if (req.path === '/api/v1/machines/m1') return { body: { machine: { id: 'm1', namespace: 'default', capabilities } } }
            return { status: 404, body: { error: { code: 'not_found', message: 'no' } } }
        }))
        const res = await call(h, 'GET', '/api/machines/m1/agent-availability')
        expect(res.status).toBe(200)
        expect(res.json.agents).toEqual([{ agent: 'claude', available: true }, { agent: 'codex', available: true }])

        capabilities = null
        const fallback = await call(h, 'GET', '/api/machines/m1/agent-availability')
        expect(fallback.status).toBe(200)
        const agents = fallback.json.agents as Array<Record<string, unknown>>
        expect(agents.some((entry) => entry.agent === 'claude' && entry.available === true)).toBe(true)
        expect(agents.some((entry) => entry.agent === 'opencode')).toBe(true)
    })

    it('paths/exists and list-directory ask the machine through the hub, and say "not found" when it cannot answer', async () => {
        const h = createHarness(basicHub(async (req) => {
            if (req.path === '/api/v1/machines/m1/paths/exists') return { body: { exists: req.query.path === '/a' } }
            if (req.path === '/api/v1/machines/m1/directory') {
                return req.query.path === '/a'
                    ? { body: { entries: [{ name: 'notes.txt', kind: 'file', path: '/a/notes.txt' }] } }
                    : { status: 404, body: { error: { code: 'not_a_directory', message: 'no' } } }
            }
            return { status: 404, body: { error: { code: 'not_found', message: 'no' } } }
        }))
        const exists = await call(h, 'POST', '/api/machines/m1/paths/exists', { body: { paths: ['/a', '/b'] } })
        expect(exists.status).toBe(200)
        expect(exists.json).toEqual({ exists: { '/a': true, '/b': false } })
        expect(h.requests.filter((r) => r.path === '/api/v1/machines/m1/paths/exists').map((r) => r.query)).toEqual([{ path: '/a' }, { path: '/b' }])
        const dir = await call(h, 'POST', '/api/machines/m1/list-directory', { body: { path: '/a' } })
        expect(dir.status).toBe(200)
        expect(dir.json).toMatchObject({ success: true, entries: [{ name: 'notes.txt' }] })
        const missing = await call(h, 'POST', '/api/machines/m1/list-directory', { body: { path: '/nowhere' } })
        expect(missing.status).toBe(200)
        expect(missing.json).toMatchObject({ success: false })
        // A hub without these reads: nothing exists, nothing listed.
        const bare = createHarness(basicHub())
        expect((await call(bare, 'POST', '/api/machines/m1/paths/exists', { body: { paths: ['/a'] } })).json).toEqual({ exists: { '/a': false } })
        expect(await call(bare, 'POST', '/api/machines/m1/list-directory', { body: { path: '/a' } })).toMatchObject({ status: 200, json: { success: false } })
    })
})

describe('W1.6 model discovery / session setters', () => {
    function modelHub() {
        return basicHub((req) => {
            if (req.path === '/api/v1/models') {
                const agent = req.query.agent
                if (agent === 'claude') {
                    return {
                        body: {
                            models: [
                                { id: 'sonnet', name: 'Sonnet', reasoningEffortOptions: ['low', 'high'], defaultReasoningEffort: 'high' },
                                { id: 'old', name: 'Old', deprecated: true, reasoningEffortOptions: [] }
                            ],
                            source: 'builtin',
                            updatedAt: 123
                        }
                    }
                }
                if (agent === 'codex') {
                    return {
                        body: {
                            models: [
                                { id: 'gpt-5.5', name: 'GPT-5.5', reasoningEffortOptions: ['low', 'high'], defaultReasoningEffort: 'medium' },
                                { id: 'gpt-5.2', provider: 'openai' }
                            ],
                            source: 'builtin'
                        }
                    }
                }
                return { body: { models: [], source: 'builtin' } }
            }
            if (req.path === '/api/v1/models' && req.query.agent === undefined) return { body: { models: [], source: 'builtin' } }
            return { status: 404, body: { error: { code: 'not_found', message: 'no' } } }
        })
    }

    it('maps per-flavor model catalogs to the legacy picker shapes (empty success for uncovered flavors)', async () => {
        const h = createHarness(modelHub())
        const claude = await call(h, 'GET', '/api/machines/m1/claude-models')
        expect(claude.status).toBe(200)
        expect(claude.json).toEqual({
            success: true,
            catalogRevision: 123,
            availableModels: [{ value: 'sonnet', displayName: 'Sonnet', available: true, effortLevels: ['low', 'high'] }]
        })
        // The catalog's agents are asked about the machine the list is for.
        expect(h.requests.find((r) => r.path === '/api/v1/models')!.query).toEqual({ agent: 'claude', machine: 'm1' })

        const codex = await call(h, 'GET', '/api/sessions/s1/codex-models')
        expect(codex.status).toBe(200)
        expect(codex.json).toEqual({
            success: true,
            models: [
                { id: 'gpt-5.5', displayName: 'GPT-5.5', isDefault: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: ['low', 'high'] },
                { id: 'gpt-5.2', displayName: 'gpt-5.2', isDefault: false, defaultReasoningEffort: null }
            ]
        })

        const grok = await call(h, 'GET', '/api/machines/m1/grok-models')
        expect(grok.status).toBe(200)
        expect(grok.json).toEqual({ success: true, availableModels: [], currentModelId: null })

        const opencode = await call(h, 'GET', '/api/machines/m1/opencode-models')
        expect(opencode.json).toEqual({ success: true, availableModels: [], cliModelSkus: [], currentModelId: null })

        const efforts = await call(h, 'GET', '/api/sessions/s1/opencode-reasoning-effort-options')
        expect(efforts.json).toMatchObject({ success: true, options: [], currentValue: null })
        const variants = await call(h, 'GET', '/api/machines/m1/opencode-model-variants')
        expect(variants.json).toEqual({ success: true, variants: {} })

        const unknown = await call(h, 'GET', '/api/machines/m1/unknown-models')
        expect(unknown.status).toBe(501)
        expect(unknown.json.code).toBe('core_route_unmapped')
    })

    it('session model/permission/collaboration/plan setters map or no-op without 501', async () => {
        const patches: unknown[] = []
        const modePosts: Array<Record<string, unknown>> = []
        const planPosts: Array<Record<string, unknown>> = []
        const modelPosts: unknown[] = []
        const h = createHarness(modelHubForSetters(patches, modePosts, planPosts, modelPosts))
        const model = await call(h, 'POST', '/api/sessions/s1/model', { body: { model: 'opus', effort: 'high' } })
        expect(model.json).toEqual({ ok: true })
        // The pick and the effort beside it reach the hub together; the old
        // `PATCH /sessions/:id` is no longer how a model is set.
        expect(patches).toHaveLength(0)
        expect(modelPosts[0]).toEqual({ model: 'opus', effort: 'high' })

        const nullModel = await call(h, 'POST', '/api/sessions/s1/model', { body: { model: null, effort: null } })
        expect(nullModel.json).toEqual({ ok: true })
        expect(modelPosts[1]).toEqual({ model: null, effort: null })

        expect((await call(h, 'POST', '/api/sessions/s1/model-reasoning-effort', { body: { modelReasoningEffort: 'high' } })).json).toEqual({ ok: true })
        expect(modelPosts[2]).toEqual({ effort: 'high' })
        // `auto` is the agent's own choice: nothing is asked of the hub.
        expect((await call(h, 'POST', '/api/sessions/s1/model', { body: { model: 'auto' } })).json).toEqual({ ok: true })
        expect(modelPosts).toHaveLength(3)
        expect((await call(h, 'POST', '/api/sessions/s1/service-tier', { body: { serviceTier: 'fast' } })).json).toEqual({ ok: true })
        expect((await call(h, 'POST', '/api/sessions/s1/copilot-agent-mode', { body: { mode: 'agent' } })).json).toEqual({ ok: true })

        const pm = await call(h, 'POST', '/api/sessions/s1/permission-mode', { body: { mode: 'acceptEdits' } })
        expect(pm.json).toEqual({ ok: true })
        expect(modePosts[0]).toEqual({ permissionMode: 'acceptEdits' })
        const cm = await call(h, 'POST', '/api/sessions/s1/collaboration-mode', { body: { mode: 'plan' } })
        expect(cm.json).toEqual({ ok: true })
        expect(modePosts[1]).toEqual({ interactionMode: 'plan' })

        const plan = await call(h, 'POST', '/api/sessions/s1/codex/plan/implement', { body: { planId: 'p1' } })
        expect(plan.json).toEqual({ ok: true })
        expect(planPosts[0]).toEqual({ planId: 'p1', decision: 'approve' })
    })
})

function modelHubForSetters(
    patches: unknown[],
    modePosts: Array<Record<string, unknown>>,
    planPosts: Array<Record<string, unknown>>,
    modelPosts: unknown[] = []
): FakeHttpHandler {
    return basicHub((req) => {
        if (req.path === '/api/v1/sessions/s1' && req.method === 'PATCH') {
            patches.push(req.body)
            return { body: { session: dtoOf('s1', { model: (req.body as { model?: string }).model ?? 'sonnet' }) } }
        }
        if (req.path === '/api/v1/sessions/s1/model' && req.method === 'POST') {
            modelPosts.push(req.body)
            return { body: { ok: true, model: 'opus', sourceId: null, session: dtoOf('s1', { model: 'opus' }) } }
        }
        if (req.path === '/api/v1/sessions/s1/mode' && req.method === 'POST') {
            modePosts.push(req.body as Record<string, unknown>)
            return { status: 202, body: { commandId: 'c1', state: 'dispatched', error: null } }
        }
        if (req.path === '/api/v1/sessions/s1/plan/approve' && req.method === 'POST') {
            planPosts.push(req.body as Record<string, unknown>)
            return { status: 202, body: { commandId: 'c2', state: 'dispatched', error: null } }
        }
        return { status: 404, body: { error: { code: 'not_found', message: 'no' } } }
    })
}

describe('W1.6 search + message context / lookup', () => {
    function searchHub() {
        return basicHub((req) => {
            if (req.path === '/api/v1/search') {
                return {
                    body: {
                        sessions: [],
                        messages: [
                            { sessionId: 's1', messageId: 'm1', seq: 3, role: 'user', snippet: 'hello world', createdAt: 500 },
                            { sessionId: 's2', messageId: 'm2', seq: 1, role: 'assistant', snippet: 'say hello', createdAt: 400 }
                        ]
                    }
                }
            }
            if (req.path === '/api/v1/sessions') {
                return {
                    body: {
                        sessions: [
                            dtoOf('s1', { updatedAt: 200 }),
                            dtoOf('s2', { updatedAt: 300 })
                        ]
                    }
                }
            }
            if (req.path === '/api/v1/sessions/s1/messages/search') {
                return {
                    body: {
                        sessions: [],
                        messages: [{ sessionId: 's1', messageId: 'm1', seq: 3, role: 'user', snippet: 'hello world', createdAt: 500 }]
                    }
                }
            }
            if (req.path === '/api/v1/sessions/s1/messages' && req.method === 'GET') {
                if (req.query.before !== undefined) {
                    return { status: 400, body: { error: { code: 'unexpected_before', message: 'context uses the latest window' } } }
                }
                return {
                    body: {
                        messages: [
                            { id: 'm1', seq: 1, role: 'user', content: { type: 'text', text: 'one' }, createdAt: 100, deliveryState: 'sent' },
                            { id: 'm2', seq: 2, role: 'assistant', content: { type: 'text', text: 'two' }, createdAt: 200, deliveryState: 'sent' },
                            { id: 'm3', seq: 3, role: 'user', content: { type: 'text', text: 'three' }, createdAt: 300, deliveryState: 'sent' }
                        ]
                    }
                }
            }
            if (req.path === '/api/v1/sessions/s1') {
                return { body: { session: dtoOf('s1', { epoch: 7, lastSeq: 3, lastEventAt: 300 }) } }
            }
            return { status: 404, body: { error: { code: 'not_found', message: 'no' } } }
        })
    }

    it('global content search adapts hub hits to SessionSummary + match and scopes POST sessionIds', async () => {
        const h = createHarness(searchHub())
        const res = await call(h, 'GET', '/api/sessions/content-search?query=hello&limit=20')
        expect(res.status).toBe(200)
        expect(res.json.hasPotentiallyIncompleteResults).toBe(false)
        const results = res.json.results as Array<Record<string, unknown>>
        expect(results).toHaveLength(2)
        const s2 = results.find((row) => (row.session as Record<string, unknown>).id === 's2')!
        expect(s2.match).toEqual({
            messageId: 'm2', role: 'assistant', seq: 1, createdAt: 400, snippet: 'say hello', truncated: false
        })

        const scoped = await call(h, 'POST', '/api/sessions/content-search', {
            body: { query: 'hello', limit: 10, sessionIds: ['s1', 's2'] }
        })
        expect(scoped.status).toBe(200)
        expect((scoped.json.results as unknown[]).length).toBe(2)
        expect(scoped.json.hasPotentiallyIncompleteResults).toBe(true) // multi-session scoping may miss beyond hub top-N

        const single = await call(h, 'POST', '/api/sessions/content-search', {
            body: { query: 'hello', limit: 10, sessionIds: ['s2'] }
        })
        expect(single.status).toBe(200)
        const searchReq = h.requests.filter((r) => r.path === '/api/v1/search').pop()!
        expect(searchReq.query.sessionId).toBe('s2')
    })

    it('session content matches adapt the hub message search response', async () => {
        const h = createHarness(searchHub())
        const res = await call(h, 'GET', '/api/sessions/s1/content-search?query=hello&limit=10')
        expect(res.status).toBe(200)
        expect(res.json).toMatchObject({
            total: 1,
            hasPotentiallyIncompleteResults: false,
            matches: [{ messageId: 'm1', role: 'user', seq: 3, createdAt: 500, snippet: 'hello world', truncated: false }]
        })
        expect(h.requests.find((r) => r.path === '/api/v1/sessions/s1/messages/search')!.query).toEqual({ q: 'hello', limit: '10' })
    })

    it('message context shows the rows around the target, with a cursor to what lies before it; missing target is JSON null', async () => {
        const h = createHarness(searchHub())
        const ctx = await call(h, 'GET', '/api/sessions/s1/messages/m2/context')
        expect(ctx.status).toBe(200)
        const messages = ctx.json.messages as Array<Record<string, unknown>>
        expect(messages.map((m) => m.id)).toEqual(['m1', 'm2', 'm3'])
        expect(ctx.json.targetMessageId).toBe('m2')
        // The window reaches the beginning of the conversation: nothing lies before it.
        expect(ctx.json.page).toEqual({
            epoch: 7,
            nextBeforeSeq: null,
            nextBeforeAt: null,
            snapshotHeadSeq: 3,
            snapshotHeadAt: 300,
            hasMore: false
        })

        const missing = await call(h, 'GET', '/api/sessions/s1/messages/missing/context')
        expect(missing.status).toBe(200)
        expect(missing.body).toBe('null')
    })

    it('message context keeps 25 rows either side of the target and its cursor is the first row kept; getMessage returns or 404s', async () => {
        const rows = Array.from({ length: 60 }, (_, i) => ({
            id: `m${i + 1}`, seq: i + 1, role: i % 2 === 0 ? 'user' : 'assistant',
            content: { type: 'text', text: `row ${i + 1}` }, createdAt: 1000 + i * 10, deliveryState: 'sent'
        }))
        const handler: FakeHttpHandler = (req) => {
            if (req.path === '/api/v1/sessions/s1/messages' && req.method === 'GET') return { body: { messages: rows } }
            if (req.path === '/api/v1/sessions/s1') return { body: { session: dtoOf('s1', { epoch: 2, lastSeq: 60, lastEventAt: 1590 }) } }
            return { status: 404, body: { error: { code: 'not_found', message: 'no' } } }
        }
        const h = createHarness(handler)
        const ctx = await call(h, 'GET', '/api/sessions/s1/messages/m45/context')
        expect(ctx.status).toBe(200)
        expect(ctx.json.targetMessageId).toBe('m45')
        const messages = ctx.json.messages as Array<Record<string, unknown>>
        expect(messages.map((m) => m.id)).toEqual(rows.slice(19).map((r) => r.id))
        expect(ctx.json.page).toMatchObject({ nextBeforeSeq: 20, nextBeforeAt: 1190, hasMore: false, snapshotHeadSeq: 60, snapshotHeadAt: 1590 })

        const one = await call(h, 'GET', '/api/sessions/s1/messages/m2')
        expect(one.status).toBe(200)
        expect((one.json.message as Record<string, unknown>)).toMatchObject({ id: 'm2', seq: 2 })
        const absent = await call(h, 'GET', '/api/sessions/s1/messages/nope')
        expect(absent.status).toBe(404)
        expect(absent.json.code).toBe('message_not_found')
    })
})

describe('W1.6 settings / usage / model catalog / maintenance safe routes', () => {
    function settingsHub(usage: Record<string, unknown> = {}, hubSettingsStatus: number = 200) {
        return basicHub((req) => {
            if (req.path === '/api/v1/hub/settings' && req.method === 'GET') {
                if (hubSettingsStatus !== 200) return { status: hubSettingsStatus, body: { error: { code: 'boom', message: 'boom' } } }
                return { body: { settings: { siteName: 'Core', registrationEnabled: true }, updatedAt: 5, restricted: false } }
            }
            if (req.path === '/api/v1/hub/settings' && req.method === 'PUT') {
                return { body: { settings: { telemetryEnabled: (req.body as { telemetryEnabled?: boolean }).telemetryEnabled }, updatedAt: 6, restricted: false } }
            }
            if (req.path === '/api/v1/usage') {
                return {
                    body: {
                        inputTokens: 100,
                        outputTokens: 50,
                        cacheReadTokens: 20,
                        cacheCreationTokens: 10,
                        thoughtTokens: 5,
                        totalTokens: 150,
                        events: 4,
                        lastTimestamp: 999,
                        byModel: [
                            { model: 'sonnet', inputTokens: 80, outputTokens: 40, cacheReadTokens: 20, cacheCreationTokens: 0, thoughtTokens: 1, totalTokens: 120, events: 3 }
                        ],
                        ...usage
                    }
                }
            }
            return { status: 404, body: { error: { code: 'not_found', message: 'no' } } }
        })
    }

    it('GET/PUT /api/hub-settings maps telemetryLevel and keeps legacy-only flags in a session overlay', async () => {
        const h = createHarness(settingsHub())
        const initial = await call(h, 'GET', '/api/hub-settings')
        expect(initial.status).toBe(200)
        expect(initial.json).toMatchObject({
            sessionSummaryContract: false,
            sessionSummaryInChat: false,
            autoTitlePerTurn: false,
            disablePeerTools: false,
            peerToolsBotsOnly: false,
            autoBridgeTransientModelErrors: false,
            translateInputByDefault: false,
            agentQuotaAutoRefresh: true,
            agentAutoUpgrade: true,
            telemetryLevel: 0,
            telemetryLevelSource: 'default'
        })
        expect(initial.json.peerSpawnDefaults).toEqual({ agent: 'claude', permissionMode: 'yolo', models: { claude: 'sonnet' } })
        expect(h.requests.some((r) => r.path === '/api/v1/hub/settings' && r.method === 'GET')).toBe(true)

        const updated = await call(h, 'PUT', '/api/hub-settings', {
            body: { sessionSummaryContract: true, disablePeerTools: true, telemetryLevel: 2 }
        })
        expect(updated.status).toBe(200)
        expect(updated.json).toMatchObject({
            sessionSummaryContract: true,
            disablePeerTools: true,
            telemetryLevel: 2,
            telemetryLevelSource: 'file'
        })
        const putReq = h.requests.find((r) => r.path === '/api/v1/hub/settings' && r.method === 'PUT')!
        expect(putReq.body).toEqual({
            telemetryEnabled: true,
            disablePeerTools: true,
            sessionSummaryContract: true
        })

        const peer = await call(h, 'PUT', '/api/hub-settings', {
            body: { peerSpawnDefaults: { agent: 'codex', models: { claude: '' } } }
        })
        expect(peer.status).toBe(200)
        expect(peer.json.peerSpawnDefaults).toMatchObject({ agent: 'codex', models: {} })

        const after = await call(h, 'GET', '/api/hub-settings')
        expect(after.json).toMatchObject({ sessionSummaryContract: true, disablePeerTools: true, telemetryLevel: 2 })

        const empty = await call(h, 'PUT', '/api/hub-settings', { body: {} })
        expect(empty.status).toBe(400)
    })

    it('hub-settings GET falls back to defaults when the hub read errors (but 401 propagates)', async () => {
        const fallback = createHarness(settingsHub({}, 500))
        const res = await call(fallback, 'GET', '/api/hub-settings')
        expect(res.status).toBe(200)
        expect(res.json.sessionSummaryContract).toBe(false)

        const unauth = createHarness(settingsHub({}, 401))
        const denied = await call(unauth, 'GET', '/api/hub-settings')
        expect(denied.status).toBe(401)
    })

    it('usage summary maps hub /api/v1/usage to legacy totals+byModel with a computed range', async () => {
        const h = createHarness(settingsHub())
        const res = await call(h, 'GET', '/api/usage/summary?range=30d&timeZone=Asia%2FShanghai')
        expect(res.status).toBe(200)
        const usageReq = h.requests.find((r) => r.path === '/api/v1/usage')!
        expect(usageReq.query).toEqual({ from: String(NOW - 30 * 24 * 60 * 60 * 1000), to: String(NOW), namespace: 'default' })
        expect(res.json).toEqual({
            range: { from: NOW - 30 * 24 * 60 * 60 * 1000, to: NOW },
            totals: {
                inputTokens: 100,
                outputTokens: 50,
                cacheReadTokens: 20,
                cacheCreationTokens: 10,
                totalTokens: 150,
                uncachedTokens: 70,
                requests: 4,
                sessions: 0
            },
            daily: [],
            byAgent: [],
            byModel: [{
                key: 'sonnet', inputTokens: 80, outputTokens: 40, cacheReadTokens: 20, cacheCreationTokens: 0,
                totalTokens: 120, uncachedTokens: 60, requests: 3
            }],
            updatedAt: 999
        })

        const all = await call(h, 'GET', '/api/usage/summary?range=all')
        expect(all.status).toBe(200)
        const allReq = h.requests.filter((r) => r.path === '/api/v1/usage').pop()!
        expect(allReq.query.from).toBeUndefined()
        expect(allReq.query.to).toBeUndefined()
        expect(all.json.range).toEqual({ from: null, to: null })
    })

    it('quota / storage / model-catalog / agent-model-config / maintenance routes answer safe defaults', async () => {
        const h = createHarness(settingsHub())
        expect((await call(h, 'GET', '/api/usage/quotas')).json).toEqual({ machines: [], updatedAt: NOW })
        expect((await call(h, 'GET', '/api/machines/m1/agent-quotas')).json).toEqual({ accounts: [], fetchedAt: NOW })
        expect((await call(h, 'GET', '/api/storage/sqlite')).json).toMatchObject({ databaseBytes: 0, walBytes: 0, shmBytes: 0, totalBytes: 0 })
        expect((await call(h, 'GET', '/api/agent-model-config')).json).toEqual({ config: null, machines: [] })
        expect((await call(h, 'PUT', '/api/agent-model-config', { body: {} })).json).toEqual({ config: null, machines: [] })
        expect((await call(h, 'GET', '/api/machines/attended-upgrade')).json).toEqual({ targetVersion: 'v-core-test', machines: [] })
        expect((await call(h, 'GET', '/api/machines/m1/recovery')).json).toEqual({ items: [] })

        const upgrade = await call(h, 'GET', '/api/maintenance/hub-upgrade')
        expect(upgrade.json).toMatchObject({ phase: 'idle', mode: 'idle', currentVersion: 'v-core-test', targetVersion: null })
        const prune = await call(h, 'GET', '/api/maintenance/db-prune')
        expect(prune.json).toMatchObject({ enabled: true, running: false, runId: null, lastRunAt: null, intervalMs: 86_400_000 })
        expect((prune.json.policy as Record<string, unknown>).protectPinned).toBe(true)

        // No unbridged 501s and every request stayed on the hub origin.
        expect(h.requests.every((r) => r.url.startsWith(HUB))).toBe(true)
    })
})

describe('bots (G-05) are the hub\'s', () => {
    it('passes the old routes to the hub and its refusals back as they are', async () => {
        const h = createHarness(basicHub(async (req) => {
            if (req.path === '/api/v1/bots' && req.method === 'POST') {
                return { status: 409, body: { error: { code: 'name_taken', message: 'a bot named Robin already exists' } } }
            }
            if (req.path === '/api/v1/bots/b1/items' && req.method === 'GET') return { body: { items: [{ id: 'i1', number: 1 }] } }
            if (req.path === '/api/v1/bots/b1/items/i1/ask' && req.method === 'POST') return { body: { item: { id: 'i1', status: 'needs_you' }, event: { kind: 'ask' } } }
            return { status: 404, body: { error: { code: 'not_found', message: 'no' } } }
        }))
        const items = await call(h, 'GET', '/api/bots/b1/items')
        expect(items.status).toBe(200)
        expect(items.json).toEqual({ items: [{ id: 'i1', number: 1 }] })
        const asked = await call(h, 'POST', '/api/bots/b1/items/i1/ask', { body: { question: 'Which?', fromSessionId: 'sess-home' } })
        expect(asked.json).toMatchObject({ event: { kind: 'ask' } })
        const sent = h.requests.find((r) => r.path === '/api/v1/bots/b1/items/i1/ask')!
        expect(sent.body).toEqual({ question: 'Which?', fromSessionId: 'sess-home' })
        const made = await call(h, 'POST', '/api/bots', { body: { name: 'Robin', machineId: 'm1' } })
        expect(made.status).toBe(409)
        // In the old Web's envelope: the code, and the message twice over.
        expect(made.json).toEqual({
            code: 'name_taken',
            error: 'a bot named Robin already exists',
            message: 'a bot named Robin already exists'
        })
        for (const [method, legacyPath, hubPath] of [
            ['GET', '/api/bots/b1/needs-you', '/api/v1/bots/b1/needs-you'],
            ['GET', '/api/bots/b1/workers', '/api/v1/bots/b1/workers'],
            ['GET', '/api/bots/b1/items/i1/events', '/api/v1/bots/b1/items/i1/events'],
            ['PATCH', '/api/bots/b1', '/api/v1/bots/b1'],
            ['DELETE', '/api/bots/b1', '/api/v1/bots/b1']
        ] as const) {
            await call(h, method, legacyPath)
            expect(h.requests.some((r) => r.method === method && r.path === hubPath), `${method} ${hubPath}`).toBe(true)
        }
    })
})

describe('W1.6 degraded empty states (voice, passkeys)', () => {
    it('returns the legacy empty/default shapes without touching the hub', async () => {
        const h = createHarness(basicHub())
        const expectations: Array<[string, string, Record<string, unknown> | null, number?]> = [
            ['GET', '/api/voice/voices', { voices: [] }],
            ['GET', '/api/voice/transcription/providers', { providers: [] }],
            ['POST', '/api/voice/telemetry', { ok: true }],
            ['GET', '/api/passkeys', { passkeys: [] }]
        ]
        for (const [method, path, expected, status] of expectations) {
            const res = await call(h, method, path)
            expect(res.status, `${method} ${path}`).toBe(status ?? 200)
            if (expected) {
                for (const [key, value] of Object.entries(expected)) {
                    expect(res.json[key], `${method} ${path} → ${key}`).toEqual(value)
                }
            }
        }
        const creds = await call(h, 'GET', '/api/voice/transcription/credentials')
        expect(creds.status).toBe(200)
        expect(creds.json).toMatchObject({
            openai: { configured: false, source: 'none', hint: null, editable: true },
            voiceBackends: { elevenlabs: { configured: false }, geminiLive: { configured: false }, qwenRealtime: { configured: false } }
        })
        const token = await call(h, 'POST', '/api/voice/token', { body: {} })
        expect(token.json).toEqual({ allowed: false, error: 'Voice is not available in core mode' })

        // Passkey / Telegram ceremonies fail clearly instead of 501 core_route_unmapped.
        const passkey = await call(h, 'POST', '/api/passkey/browser/login/start', { body: {} })
        expect(passkey.status).toBe(501)
        expect(passkey.json.code).toBe('core_auth_unsupported')
        const bind = await call(h, 'POST', '/api/bind', { body: {} })
        expect(bind.status).toBe(501)
        expect(bind.json.code).toBe('core_auth_unsupported')

        const hubHits = h.requests.filter((r) => !['/api/v1/features', '/api/v1/machines', '/api/v1/sessions', '/health'].includes(r.path))
        expect(hubHits).toHaveLength(0)
    })

    it('verify-delivery is the hub\'s answer about the rows, never a guess', async () => {
        const h = createHarness(basicHub((req) => {
            if (req.path === '/api/v1/sessions/s1/messages/states') {
                return {
                    body: {
                        states: [
                            { localId: 'a', createdAt: 100, invokedAt: 1234, deliveryState: 'invoked' },
                            { localId: 'b', createdAt: 100, invokedAt: null, deliveryState: 'queued' },
                            { localId: 'c', createdAt: 100, invokedAt: null, deliveryState: 'cancelled' },
                            { localId: 'd', createdAt: 100, invokedAt: null, deliveryState: 'held' }
                        ]
                    }
                }
            }
            return { status: 404, body: { error: { code: 'not_found', message: 'no' } } }
        }))
        const verify = await call(h, 'POST', '/api/sessions/s1/messages/verify-delivery', { body: { localIds: ['a', 'b', 'c', 'd', 'e', ''] } })
        expect(verify.json).toEqual({
            verdicts: [
                { localId: 'a', state: 'invoked', invokedAt: 1234 },
                { localId: 'b', state: 'held' },
                { localId: 'c', state: 'absent' },
                { localId: 'd', state: 'unknown' },
                { localId: 'e', state: 'absent' }
            ],
            unsupported: false
        })
        expect(h.requests.find((r) => r.path === '/api/v1/sessions/s1/messages/states')!.body).toEqual({ localIds: ['a', 'b', 'c', 'd', 'e'] })
    })

    it('retry and deliver-now are the hub\'s answer about the prompt, in the old page\'s words', async () => {
        // The old page's "retry" (a row the hub could not settle) and "send now" (a waiting row) are one rule on
        // this hub; each gets its own words back. Neither is a 501 any more (2026-12-30, seen on a phone).
        const answers: Record<string, Record<string, unknown>> = {}
        const h = createHarness(basicHub((req) => {
            if (req.method === 'POST' && req.path.startsWith('/api/v1/sessions/s1/messages/') && req.path.endsWith('/retry')) {
                const id = req.path.slice('/api/v1/sessions/s1/messages/'.length, -'/retry'.length)
                return { body: answers[id] ?? { status: 'not_found' } }
            }
            return { status: 404, body: { error: { code: 'not_found', message: 'no' } } }
        }))
        answers['a'] = { status: 'retried', localId: 'a' }
        answers['b'] = { status: 'queued', localId: 'b' }
        answers['c'] = { status: 'not_now', localId: 'c' }
        answers['d'] = { status: 'invoked', localId: 'd', invokedAt: 1234 }

        const retry = async (id: string) => (await call(h, 'POST', `/api/sessions/s1/messages/${id}/retry`, { body: { messageId: id } })).json
        expect(await retry('a')).toEqual({ status: 'retried', localId: 'a' })
        expect(await retry('b')).toEqual({ status: 'already-queued', localId: 'b' })
        expect(await retry('c')).toEqual({ status: 'retry-unavailable', localId: 'c' })
        expect(await retry('d')).toEqual({ status: 'invoked', message: { localId: 'd', invokedAt: 1234 } })
        expect(await retry('zz')).toEqual({ status: 'not-found' })

        const now = async (id: string) => (await call(h, 'POST', `/api/sessions/s1/messages/${id}/deliver-now`, { body: { messageId: id } })).json
        expect(await now('a')).toEqual({ status: 'delivered', localId: 'a' })
        expect(await now('b')).toEqual({ status: 'delivered', localId: 'b' })
        expect(await now('c')).toEqual({ status: 'busy', localId: 'c' })
        expect(await now('d')).toEqual({ status: 'invoked', message: { localId: 'd', invokedAt: 1234 } })
        expect(await now('zz')).toEqual({ status: 'not-found' })

        const sent = h.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/retry')).map((r) => r.path)
        expect(sent).toEqual(['a', 'b', 'c', 'd', 'zz', 'a', 'b', 'c', 'd', 'zz'].map((id) => `/api/v1/sessions/s1/messages/${id}/retry`))
    })

    it('an upgrade\'s mode reaches the hub as itself, and an omitted one as omitted', async () => {
        const h = createHarness(basicHub((req) => {
            if (req.path === '/api/v1/machines') return { body: { machines: [{ id: 'm1', runnerVersion: '0.2.87' }] } }
            if (req.path === '/api/v1/machines/m1/upgrade-runner' && req.method === 'POST') {
                return { body: { ok: true, state: 'staged', build: { version: '0.2.90' }, message: 'in place' } }
            }
            return { status: 404, body: { error: { code: 'not_found', message: 'no' } } }
        }))
        const sent: unknown[] = []
        for (const body of [{ mode: 'stalled' }, { mode: 'drain' }, { mode: ' idle ' }, { force: true }, { resume: true }, {}]) {
            const answer = await call(h, 'POST', '/api/machines/m1/upgrade-runner', { body })
            expect(answer.json.status).toBe('upgraded')
            sent.push(h.requests.filter((r) => r.path === '/api/v1/machines/m1/upgrade-runner').at(-1)!.body)
        }
        // The hub's default (stalled since 2026-12-30) is the hub's to change: the page does not name it for it.
        expect(sent).toEqual([{ mode: 'stalled' }, { mode: 'drain' }, { mode: 'idle' }, { mode: 'forced' }, { mode: 'resume' }, {}])
    })
})

describe('Web Push and the page\'s visibility on the hub', () => {
    it('reads the key, registers and forgets a subscription on the hub, and passes its refusal through', async () => {
        const h = createHarness(basicHub(async (req) => {
            if (req.path === '/api/v1/push/key') return { body: { publicKey: 'BPublic-key-of-the-hub' } }
            const keys = (req.body as { keys?: { p256dh?: string; auth?: string } } | undefined)?.keys
            if (req.path === '/api/v1/push/subscriptions' && req.method === 'PUT') {
                if (keys?.p256dh !== 'point') {
                    return { status: 400, body: { error: { code: 'invalid_push_subscription', message: 'p256dh is not a public key' } } }
                }
                return { body: { ok: true } }
            }
            if (req.path === '/api/v1/push/subscriptions' && req.method === 'DELETE') return { body: { ok: true, removed: true } }
            return { status: 404, body: { error: { code: 'not_found', message: 'no' } } }
        }))
        const key = await call(h, 'GET', '/api/push/vapid-public-key')
        expect(key.json).toEqual({ publicKey: 'BPublic-key-of-the-hub' })

        const subscription = { endpoint: 'https://push.example/send/1', keys: { p256dh: ' point ', auth: ' auth-secret ' } }
        expect((await call(h, 'POST', '/api/push/subscribe', { body: subscription })).json).toEqual({ ok: true })
        const put = h.requests.find((r) => r.path === '/api/v1/push/subscriptions' && r.method === 'PUT')!
        expect(put.body).toEqual({ endpoint: subscription.endpoint, keys: { p256dh: 'point', auth: 'auth-secret' } })

        const refused = await call(h, 'POST', '/api/push/subscribe', { body: { endpoint: subscription.endpoint, keys: { p256dh: 'nope', auth: 'a' } } })
        expect(refused.status).toBe(400)
        expect(refused.json.code).toBe('invalid_push_subscription')
        expect(refused.json.error).toBe('p256dh is not a public key')

        expect((await call(h, 'DELETE', '/api/push/subscribe', { body: { endpoint: subscription.endpoint } })).json).toEqual({ ok: true })
        const removed = h.requests.find((r) => r.path === '/api/v1/push/subscriptions' && r.method === 'DELETE')!
        expect(removed.body).toEqual({ endpoint: subscription.endpoint })

        // A hub without a VAPID key says so, and the page's request says the same.
        const bare = createHarness(basicHub(async (req) => (
            req.path === '/api/v1/push/key'
                ? { status: 404, body: { error: { code: 'push_not_configured', message: 'this hub has no VAPID key and sends no Web Push' } } }
                : { status: 404, body: { error: { code: 'not_found', message: 'no' } } }
        )))
        const missing = await call(bare, 'GET', '/api/push/vapid-public-key')
        expect(missing.status).toBe(404)
        expect(missing.json.code).toBe('push_not_configured')
    })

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

describe("session tasks on the hub's own routes (C-06, H-14)", () => {
    const task = {
        id: 'task_1',
        sessionId: 's1',
        kind: 'repeat',
        state: 'active',
        items: ['loop'],
        intervalMs: 600_000,
        runCount: 12,
        nextRunAt: 1_700_000,
        pendingLocalId: null,
        lastError: null,
        waitingReason: null,
        deadlineAt: null
    }
    const notHandled = { status: 404, body: { error: { code: 'not_found', message: 'no' } } } as const
    function hubWithTasks(): FakeHttpHandler {
        return basicHub(async (req) => {
            if (req.method === 'GET' && req.path === '/api/v1/sessions/s1/tasks') return { body: { tasks: [task] } }
            if (req.method === 'GET' && req.path === '/api/v1/sessions/s1/tasks/history') return { body: { runs: [{ id: 'r1', outcome: 'taken' }] } }
            if (req.method === 'POST' && req.path === '/api/v1/sessions/s1/tasks') return { body: { task: { ...task, id: 'task_2', runCount: 0 } } }
            if (req.method === 'PATCH' && req.path === '/api/v1/sessions/s1/tasks/task_1') return { body: { task: { ...task, state: 'paused', nextRunAt: null } } }
            if (req.method === 'DELETE' && req.path === '/api/v1/sessions/s1/tasks/task_1') return { body: { ok: true, prompt: 'cancelled' } }
            if (req.method === 'POST' && req.path === '/api/v1/sessions/s1/tasks/task_1/run') {
                return { status: 409, body: { error: { code: 'prompt_pending', message: "the task's last prompt has not settled yet" } } }
            }
            return notHandled
        })
    }

    it('lists tasks and runs from the hub and passes every write through under the old names', async () => {
        const h = createHarness(hubWithTasks())
        const list = await call(h, 'GET', '/api/sessions/s1/tasks')
        expect(list.status).toBe(200)
        // The old web's shape: prompts as `{ text }`, and what ends the task.
        expect(list.json).toEqual({ tasks: [{ ...task, items: [{ text: 'loop' }], totalRuns: null }] })

        const runs = await call(h, 'GET', '/api/sessions/s1/tasks/history?limit=20')
        expect(runs.status).toBe(200)
        expect(runs.json).toEqual({ runs: [{ id: 'r1', outcome: 'taken' }] })
        const history = h.requests.find((r) => r.path === '/api/v1/sessions/s1/tasks/history')!
        expect(history.query).toEqual({ limit: '20' })

        const created = await call(h, 'POST', '/api/sessions/s1/tasks', { body: { text: 'loop', intervalMs: 600_000, maxRuns: 3 } })
        expect(created.status).toBe(200)
        expect((created.json.task as Record<string, unknown>).id).toBe('task_2')
        expect(h.requests.find((r) => r.method === 'POST' && r.path === '/api/v1/sessions/s1/tasks')!.body)
            .toEqual({ text: 'loop', intervalMs: 600_000, maxRuns: 3 })

        // A queue's prompts go to the hub as strings.
        const queued = await call(h, 'POST', '/api/sessions/s1/tasks', {
            body: { kind: 'queue', items: [{ text: 'a' }, { text: 'b' }], intervalMs: 600_000 }
        })
        expect(
            h.requests.filter((r) => r.method === 'POST' && r.path === '/api/v1/sessions/s1/tasks')[1]!.body
        ).toEqual({ kind: 'queue', items: ['a', 'b'], intervalMs: 600_000 })
        expect((queued.json.task as Record<string, unknown>).items).toEqual([{ text: 'loop' }])

        const paused = await call(h, 'PATCH', '/api/sessions/s1/tasks/task_1', { body: { paused: true } })
        expect(paused.status).toBe(200)
        expect((paused.json.task as Record<string, unknown>).state).toBe('paused')
        expect(h.requests.find((r) => r.method === 'PATCH' && r.path === '/api/v1/sessions/s1/tasks/task_1')!.body)
            .toEqual({ paused: true })

        const removed = await call(h, 'DELETE', '/api/sessions/s1/tasks/task_1')
        expect(removed.json).toEqual({ ok: true, prompt: 'cancelled' })
        expect(h.requests.every((r) => r.url.startsWith(HUB))).toBe(true)
    })

    it("passes the hub's refusal of run-now through (409 prompt_pending)", async () => {
        const h = createHarness(hubWithTasks())
        const run = await call(h, 'POST', '/api/sessions/s1/tasks/task_1/run')
        expect(run.status).toBe(409)
        expect(run.json.code).toBe('prompt_pending')
        expect(run.json.error).toBe("the task's last prompt has not settled yet")
    })

    it('carries the session task count and next run from the hub onto the session', async () => {
        const h = createHarness(basicHub())
        const projected = projectSessionSummary(dtoOf('s1', { activeTaskCount: 2, nextTaskRunAt: 1_700_000 }))
        expect(projected).toMatchObject({ activeTaskCount: 2, nextTaskRunAt: 1_700_000 })
        // A hub that states nothing: none.
        expect(projectSessionSummary(dtoOf('s1'))).toMatchObject({ activeTaskCount: 0, nextTaskRunAt: null })
    })
})

describe('W1.6 scratchlist (the hub\'s drafts) and uploads (the hub\'s files)', () => {
    /** The hub's drafts and files, kept in memory the way the hub keeps them. */
    function draftsHub(state: { drafts: Array<Record<string, unknown>> }) {
        // The bytes of the request being answered (a file or a chunk), as the
        // harness saw them; the recorder keeps only JSON bodies.
        const raw: Uint8Array[] = []
        const files = new Map<string, { filename: string; mime: string; size: number }>()
        const uploads = new Map<string, { filename: string; size: number; received: number }>()
        let nextDraft = 1
        let nextFile = 1
        const rawSize = () => (raw[raw.length - 1] ?? new Uint8Array()).length
        return {
            files,
            onRawBody: (body: unknown) => { raw.push(body as Uint8Array) },
            handler: basicHub((req) => {
                const base = '/api/v1/sessions/s1/drafts'
                if (req.path === base && req.method === 'GET') return { body: { drafts: state.drafts } }
                if (req.path === '/api/v1/sessions/s1/messages') return { body: { messages: [] } }
                if (req.path === '/api/v1/sessions/s1' && req.method === 'GET') return { body: dtoOf('s1') }
                if (req.path === base && req.method === 'POST') {
                    const body = req.body as Record<string, unknown>
                    const found = state.drafts.find((draft) => draft.id === body.id)
                    if (found) return { body: { draft: found } }
                    const draft = {
                        id: typeof body.id === 'string' ? body.id : `d${nextDraft++}`,
                        text: body.text,
                        createdAt: typeof body.createdAt === 'number' ? body.createdAt : 50,
                        updatedAt: 51,
                        attachments: body.attachments ?? []
                    }
                    state.drafts.push(draft)
                    return { status: 201, body: { draft } }
                }
                const one = /^\/api\/v1\/sessions\/s1\/drafts\/([^/]+)$/.exec(req.path)
                if (one && req.method === 'PATCH') {
                    const draft = state.drafts.find((item) => item.id === decodeURIComponent(one[1]!))
                    if (!draft) return { status: 404, body: { error: { code: 'not_found', message: 'no such draft' } } }
                    const body = req.body as Record<string, unknown>
                    if (typeof body.text === 'string') draft.text = body.text
                    if (Array.isArray(body.attachments)) draft.attachments = body.attachments
                    return { body: { draft } }
                }
                if (one && req.method === 'DELETE') {
                    const before = state.drafts.length
                    state.drafts = state.drafts.filter((item) => item.id !== decodeURIComponent(one[1]!))
                    return before === state.drafts.length
                        ? { status: 404, body: { error: { code: 'not_found', message: 'no such draft' } } }
                        : { status: 204, text: '' }
                }
                if (req.path === '/api/v1/files' && req.method === 'POST') {
                    const fileId = `file_${(nextFile++).toString(16).padStart(16, '0')}`
                    const size = rawSize()
                    files.set(fileId, { filename: req.query.filename ?? '', mime: req.headers['content-type'] ?? 'application/octet-stream', size })
                    return {
                        status: 201,
                        body: {
                            fileId,
                            namespace: 'default',
                            sessionId: req.query.sessionId,
                            filename: req.query.filename,
                            mime: req.headers['content-type'],
                            size,
                            sha256: 'x',
                            status: 'complete',
                            url: `/api/v1/files/${fileId}/content`,
                            createdAt: 50
                        }
                    }
                }
                const file = /^\/api\/v1\/files\/(file_[0-9a-f]+)$/.exec(req.path)
                if (file && req.method === 'DELETE') {
                    return files.delete(file[1]!) ? { status: 204, text: '' } : { status: 404, body: { error: { code: 'not_found', message: 'no such file' } } }
                }
                if (req.path === '/api/v1/files/uploads' && req.method === 'POST') {
                    const body = req.body as Record<string, unknown>
                    const uploadId = `up_${Object.keys(Object.fromEntries(uploads)).length + 1}`
                    uploads.set(uploadId, { filename: String(body.filename), size: Number(body.size), received: 0 })
                    return { status: 200, body: { success: true, uploadId, chunkSize: 1_048_576, maxUploadBytes: 104_857_600 } }
                }
                const chunk = /^\/api\/v1\/files\/uploads\/([^/]+)\/chunks\/(\d+)$/.exec(req.path)
                if (chunk && req.method === 'PUT') {
                    const upload = uploads.get(chunk[1]!)
                    if (!upload) return { status: 404, body: { error: { code: 'not_found', message: 'no such upload' } } }
                    const bytes = rawSize()
                    if (chunk[2] !== String(Math.floor(upload.received / 1_048_576))) {
                        return { status: 409, body: { error: { code: 'upload_chunk_out_of_order', message: 'chunk out of order' } } }
                    }
                    upload.received += bytes
                    return { body: { success: true, receivedBytes: upload.received } }
                }
                const complete = /^\/api\/v1\/files\/uploads\/([^/]+)\/complete$/.exec(req.path)
                if (complete && req.method === 'POST') {
                    const upload = uploads.get(complete[1]!)
                    if (!upload) return { status: 404, body: { error: { code: 'not_found', message: 'no such upload' } } }
                    const fileId = `file_${(nextFile++).toString(16).padStart(16, '0')}`
                    files.set(fileId, { filename: upload.filename, mime: 'application/octet-stream', size: upload.received })
                    uploads.delete(complete[1]!)
                    return { body: { success: true, fileId } }
                }
                const abort = /^\/api\/v1\/files\/uploads\/([^/]+)$/.exec(req.path)
                if (abort && req.method === 'DELETE') {
                    return uploads.delete(abort[1]!) ? { body: { success: true } } : { status: 404, body: { error: { code: 'not_found', message: 'no such upload' } } }
                }
                return { status: 404, body: { error: { code: 'not_found', message: 'no' } } }
            })
        }
    }

    it('lists the hub\'s drafts as legacy entries, writes a draft with its files, edits and deletes it', async () => {
        const state = { drafts: [] as Array<Record<string, unknown>> }
        const hub = draftsHub(state)
        const h = createHarness(hub.handler, { onRawBody: hub.onRawBody })

        expect((await call(h, 'GET', '/api/sessions/s1/scratchlist')).json).toEqual({ entries: [] })

        const upload = await call(h, 'POST', '/api/sessions/s1/scratchlist/upload', {
            body: { filename: 'a.txt', content: btoa('hello'), mimeType: 'text/plain' }
        })
        expect(upload.status).toBe(200)
        expect(upload.json).toEqual({
            success: true,
            attachment: { id: 'file_0000000000000001', filename: 'a.txt', mimeType: 'text/plain', size: 5, path: 'berry-bot:scratchlist/file_0000000000000001' }
        })
        const uploadReq = h.requests.find((r) => r.path === '/api/v1/files')!
        expect(uploadReq.query).toEqual({ sessionId: 's1', filename: 'a.txt' })
        expect(uploadReq.headers['content-type']).toBe('text/plain')
        expect(Array.from(h.rawBodies[0] as Uint8Array)).toEqual([104, 101, 108, 108, 111])

        const created = await call(h, 'POST', '/api/sessions/s1/scratchlist', {
            body: {
                text: 'note',
                entryId: 'e1',
                createdAt: 20,
                attachments: [{ id: '3f2a9c1e-0000-4000-8000-000000000001', filename: 'a.txt', mimeType: 'text/plain', size: 5, path: 'berry-bot:scratchlist/file_0000000000000001' }]
            }
        })
        expect(created.status).toBe(200)
        expect(created.json.entry).toEqual({
            entryId: 'e1',
            text: 'note',
            createdAt: 20,
            updatedAt: 51,
            attachments: [{ id: 'file_0000000000000001', filename: 'a.txt', mimeType: 'text/plain', size: 5, path: 'berry-bot:scratchlist/file_0000000000000001' }]
        })
        const postReq = h.requests.find((r) => r.path === '/api/v1/sessions/s1/drafts' && r.method === 'POST')!
        expect(postReq.body).toEqual({
            text: 'note',
            id: 'e1',
            createdAt: 20,
            attachments: [{ fileId: 'file_0000000000000001', filename: 'a.txt', mime: 'text/plain', size: 5 }]
        })

        // What one page wrote, another finds: the list is the hub's, and so is
        // the drafts part of the session's export.
        const listed = await call(h, 'GET', '/api/sessions/s1/scratchlist')
        expect(listed.json.entries).toEqual([created.json.entry])
        const exported = await call(h, 'GET', '/api/sessions/s1/export')
        expect(exported.status).toBe(200)
        expect(exported.json.scratchlist).toEqual([created.json.entry])

        // An edit changes the text only: the files stay on the hub.
        const edited = await call(h, 'PUT', '/api/sessions/s1/scratchlist/e1', { body: { text: 'edited' } })
        expect(edited.status).toBe(200)
        expect(edited.json.entry).toMatchObject({ entryId: 'e1', text: 'edited', updatedAt: 51 })
        expect((edited.json.entry as Record<string, unknown>).attachments).toEqual([
            { id: 'file_0000000000000001', filename: 'a.txt', mimeType: 'text/plain', size: 5, path: 'berry-bot:scratchlist/file_0000000000000001' }
        ])
        expect(h.requests.find((r) => r.path === '/api/v1/sessions/s1/drafts/e1' && r.method === 'PATCH')!.body).toEqual({ text: 'edited' })
        expect(state.drafts[0]).toMatchObject({ id: 'e1', text: 'edited', attachments: [{ fileId: 'file_0000000000000001' }] })

        // Forgetting a file forgets the file and every draft's reference to it.
        const forgotFile = await call(h, 'DELETE', '/api/sessions/s1/scratchlist/attachments/file_0000000000000001')
        expect(forgotFile.json).toEqual({ ok: true })
        expect(hub.files.size).toBe(0)
        expect(state.drafts[0]!.attachments).toEqual([])

        const deleted = await call(h, 'DELETE', '/api/sessions/s1/scratchlist/e1')
        expect(deleted.json).toEqual({ ok: true })
        expect(state.drafts).toEqual([])
        expect((await call(h, 'GET', '/api/sessions/s1/scratchlist')).json).toEqual({ entries: [] })
    })

    it('a single upload is a hub file; a large one goes in chunks; a delete cleans up best-effort', async () => {
        const state = { drafts: [] as Array<Record<string, unknown>> }
        const hub = draftsHub(state)
        const h = createHarness(hub.handler, { onRawBody: hub.onRawBody })
        const uploaded = await call(h, 'POST', '/api/sessions/s1/upload', {
            body: { filename: 'shot.png', content: btoa('hello'), mimeType: 'image/png' }
        })
        expect(uploaded.status).toBe(200)
        expect(uploaded.json).toEqual({ success: true, path: 'file_0000000000000001' })
        expect(h.rawBodies).toHaveLength(1)
        expect(Array.from(h.rawBodies[0] as Uint8Array)).toEqual([104, 101, 108, 108, 111])

        // A chunked upload, the way the page's uploader runs it.
        const init = await call(h, 'POST', '/api/sessions/s1/uploads', { body: { filename: 'big.bin', size: 6, mimeType: 'application/octet-stream' } })
        expect(init.status).toBe(200)
        expect(init.json).toEqual({ success: true, uploadId: 'up_1', chunkSize: 1_048_576, maxUploadBytes: 104_857_600 })
        expect(h.requests.find((r) => r.path === '/api/v1/files/uploads')!.body).toEqual({ filename: 'big.bin', mimeType: 'application/octet-stream', size: 6, sessionId: 's1' })
        const chunk = await call(h, 'POST', '/api/sessions/s1/uploads/up_1/chunk?index=0', { rawBody: new TextEncoder().encode('world!') })
        expect(chunk.json).toEqual({ success: true, receivedBytes: 6 })
        const finalized = await call(h, 'POST', '/api/sessions/s1/uploads/up_1/finalize', { body: {} })
        expect(finalized.json).toEqual({ success: true, path: 'file_0000000000000002' })
        expect(hub.files.get('file_0000000000000002')).toEqual({ filename: 'big.bin', mime: 'application/octet-stream', size: 6 })

        // A chunk that is not the next one is refused with the hub's reason.
        const second = await call(h, 'POST', '/api/sessions/s1/uploads', { body: { filename: 'two.bin', size: 2_000_000, mimeType: 'application/octet-stream' } })
        const uploadId = second.json.uploadId as string
        const late = await call(h, 'POST', `/api/sessions/s1/uploads/${uploadId}/chunk?index=1`, { rawBody: new TextEncoder().encode('x') })
        expect(late.json).toEqual({ success: false, error: 'chunk out of order', code: 'upload_chunk_out_of_order' })
        expect((await call(h, 'POST', `/api/sessions/s1/uploads/${uploadId}/chunk`, { rawBody: new TextEncoder().encode('x') })).json).toMatchObject({ success: false, code: 'upload_invalid_chunk' })
        const aborted = await call(h, 'POST', `/api/sessions/s1/uploads/${uploadId}/abort`, { body: {} })
        expect(aborted.json).toEqual({ success: true })
        // Aborting what is gone is done.
        expect((await call(h, 'POST', `/api/sessions/s1/uploads/${uploadId}/abort`, { body: {} })).json).toEqual({ success: true })
        // A hub without chunked uploads says so in the page's shape.
        const bare = createHarness(basicHub())
        const refused = await call(bare, 'POST', '/api/sessions/s1/uploads', { body: { filename: 'big.bin', size: 3_000_000, mimeType: 'application/octet-stream' } })
        expect(refused.status).toBe(200)
        expect(refused.json).toMatchObject({ success: false, code: 'not_found' })

        const del = await call(h, 'POST', '/api/sessions/s1/upload/delete', { body: { path: 'file_0000000000000001' } })
        expect(del.json).toEqual({ success: true })
        expect(hub.files.has('file_0000000000000001')).toBe(false)
        // Deleting what is gone is fine too.
        expect((await call(h, 'POST', '/api/sessions/s1/upload/delete', { body: { path: 'file_0000000000000001' } })).json).toEqual({ success: true })
    })

    it('hub upload refusals become legacy success:false shapes (413 → upload_too_large)', async () => {
        const h = createHarness(basicHub((req) => {
            if (req.path === '/api/v1/files' && req.method === 'POST') {
                return { status: 413, body: { error: { code: 'file_too_large', message: 'file must be at most 25 bytes' } } }
            }
            return { status: 404, body: { error: { code: 'not_found', message: 'no' } } }
        }))
        const res = await call(h, 'POST', '/api/sessions/s1/upload', {
            body: { filename: 'big.txt', content: btoa('hello'), mimeType: 'text/plain' }
        })
        expect(res.status).toBe(200)
        expect(res.json).toEqual({ success: false, error: 'file must be at most 25 bytes', code: 'upload_too_large' })

        const bad = await call(h, 'POST', '/api/sessions/s1/upload', { body: { filename: 'x', content: '%%%not-base64', mimeType: 'text/plain' } })
        expect(bad.status).toBe(200)
        expect(bad.json.success).toBe(false)
    })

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

describe('W2.3 model catalog: the settings page and the pickers over the Rust hub', () => {
    const STATUS = {
        disabled: false,
        broken: null,
        unreadable: false,
        catalog: { revision: 16887, updatedAt: 1_700, sources: [{ id: 'src_aaaaaaaa', name: 'home', baseUrl: 'https://gw.example.com' }], models: [] },
        machines: [{ machineId: 'm1', name: 'Box', online: true, capable: true, collectedAt: 5, claude: { status: 'managed' }, dsh: { status: 'not-collected' }, reachability: {}, holds: { claude: 'src_aaaaaaaa', dsh: [] } }]
    }

    /** A hub that notes every catalog write it is asked for and answers the status. */
    function catalogHub(writes: Array<{ method: string; path: string; body: unknown }> = [], answer: Record<string, unknown> = STATUS): FakeHttpHandler {
        return basicHub((req) => {
            if (req.path === '/api/v1/model-catalog' && req.method === 'GET') return { body: answer }
            if (req.path === '/api/v1/model-catalog/calls') {
                return { body: { retainedDays: 7, calls: [], machine: req.query.machineId ?? null } }
            }
            if (req.path.startsWith('/api/v1/model-catalog')) {
                writes.push({ method: req.method, path: req.path, body: req.body })
                return { body: { ...answer, answeredFor: req.path } }
            }
            return { status: 404, body: { error: { code: 'not_found', message: 'no' } } }
        })
    }

    it('the page reads the hub\'s status, calls and every write is the hub\'s route', async () => {
        const writes: Array<{ method: string; path: string; body: unknown }> = []
        const h = createHarness(catalogHub(writes))
        const status = await call(h, 'GET', '/api/model-catalog')
        expect(status.status).toBe(200)
        expect(status.json).toEqual(STATUS)

        // The calls of one machine: asked of the hub by that machine (`machineId`,
        // the name the hub's route reads).
        const calls = await call(h, 'GET', '/api/model-catalog/calls?machineId=m1')
        expect(calls.json).toMatchObject({ retainedDays: 7, machine: 'm1' })
        expect(h.requests.find((r) => r.path === '/api/v1/model-catalog/calls')!.query).toEqual({ machineId: 'm1' })

        const cases: Array<[string, string, unknown, string]> = [
            ['PATCH', '/api/model-catalog/sources/src_aaaaaaaa', { name: 'home, renamed' }, '/api/v1/model-catalog/sources/src_aaaaaaaa'],
            ['DELETE', '/api/model-catalog/sources/src_aaaaaaaa', undefined, '/api/v1/model-catalog/sources/src_aaaaaaaa'],
            ['POST', '/api/model-catalog/sources/src_aaaaaaaa/discover', {}, '/api/v1/model-catalog/sources/src_aaaaaaaa/discover'],
            ['POST', '/api/model-catalog/models', { sourceId: 'src_aaaaaaaa', model: 'glm-5.4' }, '/api/v1/model-catalog/models'],
            ['POST', '/api/model-catalog/models/shown', { ids: ['m_1'], shown: true }, '/api/v1/model-catalog/models/shown'],
            ['PATCH', '/api/model-catalog/models/m_1', { shownInPicker: false }, '/api/v1/model-catalog/models/m_1'],
            ['DELETE', '/api/model-catalog/models/m_1', undefined, '/api/v1/model-catalog/models/m_1'],
            ['POST', '/api/model-catalog/collect', {}, '/api/v1/model-catalog/collect'],
            ['POST', '/api/model-catalog/machines/m1/collect', {}, '/api/v1/model-catalog/machines/m1/collect'],
            ['POST', '/api/model-catalog/machines/m1/probe', {}, '/api/v1/model-catalog/machines/m1/probe'],
            ['DELETE', '/api/model-catalog/machines/m1', undefined, '/api/v1/model-catalog/machines/m1'],
            ['POST', '/api/model-catalog/unreadable/acknowledge', {}, '/api/v1/model-catalog/unreadable/acknowledge'],
            ['DELETE', '/api/model-catalog', undefined, '/api/v1/model-catalog']
        ]
        for (const [method, path, body, hubPath] of cases) {
            const before = writes.length
            const res = await call(h, method, path, body === undefined ? {} : { body })
            expect(res.status, `${method} ${path}`).toBe(200)
            expect(res.json).toMatchObject({ answeredFor: hubPath })
            expect(writes.length, `${method} ${path}`).toBe(before + 1)
            expect(writes[before]).toMatchObject({ method, path: hubPath })
        }
        // A write's answer is the hub's whole status: what the page swaps in.
        expect(writes[0]!.body).toEqual({ name: 'home, renamed' })
        expect(writes[3]!.body).toEqual({ sourceId: 'src_aaaaaaaa', model: 'glm-5.4' })
        expect(writes[1]!.body).toBeUndefined()
    })

    it('a catalog the hub cannot read is the page\'s "broken", with the hub\'s reason beside it', async () => {
        const h = createHarness(catalogHub([], { ...STATUS, catalog: null, broken: 'the key of gateway src_aaaaaaaa cannot be opened: set BERRY_SECRET_KEY to the secret that sealed the catalog' }))
        const status = await call(h, 'GET', '/api/model-catalog')
        expect(status.status).toBe(200)
        expect(status.json.broken).toBe('migration-failed')
        expect(status.json.brokenReason).toContain('BERRY_SECRET_KEY')
        expect(status.json.catalog).toBeNull()
    })

    it('a refusal is the hub\'s own: its code for the page, and what it says beside it', async () => {
        const h = createHarness(basicHub((req) => {
            if (req.path === '/api/v1/model-catalog/sources/src_aaaaaaaa' && req.method === 'DELETE') {
                return {
                    status: 409,
                    body: { error: { code: 'gateway-in-use', message: 'This gateway\'s key is held by m1', machines: ['m1'] }, machines: ['m1'] }
                }
            }
            if (req.path === '/api/v1/model-catalog/machines/m1/probe') {
                return { status: 503, body: { error: { code: 'runner-not-connected', message: 'the runner of machine m1 is not connected' } } }
            }
            return { status: 404, body: { error: { code: 'not_found', message: 'no' } } }
        }))
        const refused = await call(h, 'DELETE', '/api/model-catalog/sources/src_aaaaaaaa')
        expect(refused.status).toBe(409)
        expect(refused.json).toEqual({
            code: 'gateway-in-use',
            error: 'This gateway\'s key is held by m1',
            message: 'This gateway\'s key is held by m1',
            machines: ['m1']
        })
        const away = await call(h, 'POST', '/api/model-catalog/machines/m1/probe')
        expect(away.status).toBe(503)
        expect(away.json.code).toBe('runner-not-connected')
    })

    it('a model this machine cannot use is refused as the hub refuses it, reason and all', async () => {
        const h = createHarness(basicHub((req) => {
            if (req.path === '/api/v1/sessions/s1/model' && req.method === 'POST') {
                return {
                    status: 409,
                    body: { error: { code: 'model_unavailable', message: 'this machine cannot use the model glm-5.4 (no-key)', reasonCode: 'no-key', model: 'glm-5.4' }, reasonCode: 'no-key', model: 'glm-5.4' }
                }
            }
            return { status: 404, body: { error: { code: 'not_found', message: 'no' } } }
        }))
        const refused = await call(h, 'POST', '/api/sessions/s1/model', { body: { model: 'src_bbbbbbbb:glm-5.4', effort: 'high' } })
        expect(refused.status).toBe(409)
        expect(refused.json.code).toBe('model_unavailable')
        // What the page reads to say why.
        expect(refused.json.reasonCode).toBe('no-key')
        expect(JSON.parse(refused.body).reasonCode).toBe('no-key')
    })

    it('the catalog\'s pickers say, per row, whether the machine or session can use it, and which one is current', async () => {
        const h = createHarness(basicHub((req) => {
            if (req.path === '/api/v1/models' && req.query.agent === 'claude') {
                return {
                    body: {
                        source: 'catalog',
                        updatedAt: 1_700,
                        models: [
                            { id: 'sonnet', name: 'Sonnet', sourceId: 'src_aaaaaaaa', sourceName: 'home', available: true, isCurrent: false, reasoningEffortOptions: ['low', 'high'] },
                            { id: 'glm-5.4', name: 'GLM 5.4', sourceId: 'src_bbbbbbbb', sourceName: 'office', available: false, unavailableReason: 'machine-local' }
                        ]
                    }
                }
            }
            if (req.path === '/api/v1/models' && req.query.agent === 'dsh') {
                return {
                    body: {
                        source: 'catalog',
                        updatedAt: 1_700,
                        currentEffortId: 'max',
                        models: [
                            { id: 'glm-5.4', name: 'GLM 5.4', sourceId: 'src_aaaaaaaa', available: true, isCurrent: true, reasoningEffortOptions: ['low', 'high', 'max'] },
                            { id: 'gpt-x', name: 'GPT X', sourceId: 'src_bbbbbbbb', available: false, unavailableReason: 'no-key' }
                        ]
                    }
                }
            }
            return { status: 404, body: { error: { code: 'not_found', message: 'no' } } }
        }))
        const claude = await call(h, 'GET', '/api/machines/m1/claude-models')
        expect(claude.json).toEqual({
            success: true,
            catalogRevision: 1_700,
            availableModels: [
                { value: 'sonnet', displayName: 'Sonnet', available: true, sourceId: 'src_aaaaaaaa', sourceName: 'home', effortLevels: ['low', 'high'] },
                { value: 'glm-5.4', displayName: 'GLM 5.4', available: false, sourceId: 'src_bbbbbbbb', sourceName: 'office', unavailableReason: 'machine-local' }
            ]
        })
        const dsh = await call(h, 'GET', '/api/sessions/s1/dsh-models')
        expect(h.requests.filter((r) => r.path === '/api/v1/models').pop()!.query).toEqual({ agent: 'dsh', session: 's1' })
        expect(dsh.json).toEqual({
            success: true,
            catalogRevision: 1_700,
            availableModels: [
                { modelId: 'glm-5.4', name: 'GLM 5.4', available: true, sourceId: 'src_aaaaaaaa', isCurrent: true, reasoningEfforts: [{ value: 'low' }, { value: 'high' }, { value: 'max' }] },
                { modelId: 'gpt-x', name: 'GPT X', available: false, sourceId: 'src_bbbbbbbb', unavailableReason: 'no-key' }
            ],
            currentModelId: 'glm-5.4',
            effortOptions: [{ value: 'low' }, { value: 'high' }, { value: 'max' }],
            currentEffortId: 'max'
        })
    })
})
