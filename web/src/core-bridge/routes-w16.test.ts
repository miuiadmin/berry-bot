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

describe('W1.6 degraded auth ceremonies', () => {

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
