import { afterEach, describe, expect, it, vi } from 'vitest'
import {
    ApiClient,
    ApiError,
    SESSION_EXPIRED_MESSAGE,
    setDefaultLegacyTransport,
    type LegacyTransport
} from '@/api/client'
import { resolveCoreConfig } from './config'
import { createCoreFacade } from './facade'
import { CoreBridgeError } from './transport'
import {
    createFetchRecorder,
    createMemoryStorage,
    type FakeHttpHandler
} from './__fixtures__/test-doubles'
import { createEmulatedClient } from './__fixtures__/emulated-client'

const HUB = 'https://hub.test'
const OLD = 'https://old.test'

function makeTransport(overrides: Partial<LegacyTransport> = {}): LegacyTransport & {
    legacyCalls: Array<Record<string, unknown>>
    authCalls: Array<Record<string, unknown>>
} {
    const legacyCalls: Array<Record<string, unknown>> = []
    const authCalls: Array<Record<string, unknown>> = []
    return {
        legacyCalls,
        authCalls,
        async handleLegacy(req) {
            legacyCalls.push(req as unknown as Record<string, unknown>)
            if (overrides.handleLegacy) return await overrides.handleLegacy(req)
            return { status: 200, statusText: 'OK', body: JSON.stringify({ ok: true }) }
        },
        async authenticate(payload, options) {
            authCalls.push({ payload, options })
            if (overrides.authenticate) return await overrides.authenticate(payload, options)
            return { token: 'tok', user: { id: 0, username: 'admin', firstName: 'Web User' } }
        }
    }
}

afterEach(() => {
    setDefaultLegacyTransport(undefined)
    vi.unstubAllGlobals()
})

describe('ApiClient legacyTransport hook — old mode untouched', () => {
    it('uses the legacy fetch path when no transport is injected and core mode is off', async () => {
        window.history.replaceState(null, '', '/')
        sessionStorage.clear()
        const fetchMock = vi.fn(async (..._args: unknown[]) => ({
            ok: true,
            status: 200,
            statusText: 'OK',
            headers: new Headers(),
            async text() { return JSON.stringify({ sessions: [] }) },
            async json() { return { sessions: [] } }
        }))
        vi.stubGlobal('fetch', fetchMock)
        setDefaultLegacyTransport(null)
        const api = new ApiClient('tok-old', { baseUrl: OLD })
        const sessions = await api.getSessions()
        expect(sessions).toEqual({ sessions: [] })
        expect(fetchMock).toHaveBeenCalledTimes(1)
        expect(String(fetchMock.mock.calls[0]![0])).toContain('/api/sessions')
    })
})

describe('ApiClient legacyTransport hook — rust transport injected', () => {
    it('routes request() through handleLegacy with method/path/body/token/signal and parses JSON', async () => {
        const transport = makeTransport({
            handleLegacy: async (req) => {
                if (req.path.startsWith('/api/sessions')) {
                    return { status: 200, statusText: 'OK', body: JSON.stringify({ sessions: [{ id: 's1' }] }) }
                }
                return { status: 200, statusText: 'OK', body: JSON.stringify({}) }
            }
        })
        const api = new ApiClient('tok-base', { baseUrl: OLD, legacyTransport: transport })
        const result = await api.getSessions({ view: 'slim', jobStates: true })
        expect(result).toEqual({ sessions: [{ id: 's1' }] })
        expect(transport.legacyCalls).toHaveLength(1)
        expect(transport.legacyCalls[0]).toMatchObject({
            method: 'GET',
            path: '/api/sessions?view=slim&jobStates=true',
            token: 'tok-base',
            body: null
        })
        expect(transport.legacyCalls[0]!.signal).toBeInstanceOf(AbortSignal)
        expect(transport.legacyCalls[0]!.timeoutMs).toBe(25_000)
    })

    it('passes JSON body, write timeout and per-call timeoutMs for writes', async () => {
        const transport = makeTransport()
        const api = new ApiClient('tok', { baseUrl: OLD, legacyTransport: transport })
        await api.sendMessage('s1', 'hello', 'l1')
        expect(transport.legacyCalls[0]).toMatchObject({
            method: 'POST',
            path: '/api/sessions/s1/messages',
            token: 'tok',
            body: JSON.stringify({ text: 'hello', localId: 'l1' }),
            timeoutMs: 30_000
        })
        await api.abortSession('s1')
        expect(transport.legacyCalls[1]).toMatchObject({ method: 'POST', path: '/api/sessions/s1/abort', timeoutMs: null })
    })

    it('passes a binary chunk body through handleLegacy as bytes (chunked upload)', async () => {
        const transport = makeTransport()
        const api = new ApiClient('tok', { baseUrl: OLD, legacyTransport: transport })
        const chunk = new TextEncoder().encode('world!')
        await api.uploadFileChunk('s1', 'up1', 0, chunk)
        expect(transport.legacyCalls[0]).toMatchObject({
            method: 'POST',
            path: '/api/sessions/s1/uploads/up1/chunk?index=0'
        })
        expect(transport.legacyCalls[0]!.body).toBeInstanceOf(Uint8Array)
        expect(Array.from(transport.legacyCalls[0]!.body as Uint8Array)).toEqual(Array.from(chunk))
    })

    it('converts a Blob chunk body to bytes for handleLegacy', async () => {
        const transport = makeTransport()
        const api = new ApiClient('tok', { baseUrl: OLD, legacyTransport: transport })
        const chunk = new Blob([new Uint8Array([1, 2, 3, 4])])
        await api.uploadFileChunk('s1', 'up1', 1, chunk)
        expect(transport.legacyCalls[0]!.body).toBeInstanceOf(Uint8Array)
        expect(Array.from(transport.legacyCalls[0]!.body as Uint8Array)).toEqual([1, 2, 3, 4])
    })

    it('maps non-2xx legacy responses to ApiError with status/code/body (501 unmapped keeps HTTP 501)', async () => {
        const transport = makeTransport({
            handleLegacy: async () => ({
                status: 501,
                statusText: 'Not Implemented',
                body: JSON.stringify({ code: 'core_route_unmapped', error: 'legacy route GET /api/bots is not bridged', message: 'legacy route GET /api/bots is not bridged' })
            })
        })
        const api = new ApiClient('tok', { baseUrl: OLD, legacyTransport: transport })
        await expect(api.listBots()).rejects.toMatchObject({
            name: 'ApiError',
            status: 501,
            code: 'core_route_unmapped'
        })
        const err = await api.listBots().then(() => null, (e: unknown) => e as ApiError)
        expect(err).toBeInstanceOf(ApiError)
        expect(err!.message).toContain('HTTP 501 Not Implemented')
        expect(err!.body).toContain('core_route_unmapped')
    })

    it('401 from the transport triggers onUnauthorized and replays with the refreshed token', async () => {
        const seenTokens: string[] = []
        const transport = makeTransport({
            handleLegacy: async (req) => {
                seenTokens.push(String(req.token))
                if (req.token === 'old-token') {
                    return { status: 401, statusText: 'Unauthorized', body: JSON.stringify({ code: 'invalid_credentials', error: 'expired' }) }
                }
                return { status: 200, statusText: 'OK', body: JSON.stringify({ sessions: [{ id: 's1' }] }) }
            }
        })
        let refreshed = 0
        const api = new ApiClient('old-token', {
            baseUrl: OLD,
            legacyTransport: transport,
            onUnauthorized: async () => { refreshed += 1; return 'new-token' }
        })
        const result = await api.getSessions()
        expect(result).toEqual({ sessions: [{ id: 's1' }] })
        expect(refreshed).toBe(1)
        expect(seenTokens).toEqual(['old-token', 'new-token'])
    })

    it('401 without a successful refresh throws SESSION_EXPIRED_MESSAGE', async () => {
        const transport = makeTransport({
            handleLegacy: async () => ({ status: 401, statusText: 'Unauthorized', body: JSON.stringify({ code: 'invalid_credentials', error: 'bad' }) })
        })
        const api = new ApiClient('tok', {
            baseUrl: OLD,
            legacyTransport: transport,
            onUnauthorized: async () => null
        })
        await expect(api.getSessions()).rejects.toThrow(SESSION_EXPIRED_MESSAGE)
    })

    it('authenticate() delegates to the transport and returns the AuthResponse', async () => {
        const transport = makeTransport()
        const api = new ApiClient('', { baseUrl: OLD, legacyTransport: transport })
        const res = await api.authenticate({ accessToken: 'tok:work' })
        expect(res).toEqual({ token: 'tok', user: { id: 0, username: 'admin', firstName: 'Web User' } })
        expect(transport.authCalls).toHaveLength(1)
        expect(transport.authCalls[0]!.payload).toEqual({ accessToken: 'tok:work' })
    })

    it('authenticate() wraps transport 401 errors in ApiError so useAuth classifies them as rejected', async () => {
        const transport = makeTransport({
            handleLegacy: async () => ({ status: 200, statusText: 'OK', body: '{}' }),
            authenticate: async () => {
                throw new CoreBridgeError('HTTP 401 Unauthorized: {"error":{"code":"invalid_credentials","message":"Invalid access token"}}', {
                    status: 401,
                    code: 'invalid_credentials',
                    hubMessage: 'Invalid access token'
                })
            }
        })
        const api = new ApiClient('', { baseUrl: OLD, legacyTransport: transport })
        const err = await api.authenticate({ accessToken: 'bad:work' }).then(() => null, (e: unknown) => e as ApiError)
        expect(err).toBeInstanceOf(ApiError)
        expect(err!.status).toBe(401)
        expect(err!.code).toBe('invalid_credentials')
        expect(err!.message).toContain('Auth failed: HTTP 401 Unauthorized')
        expect(err!.body).toContain('Invalid access token')
    })

    it('setDefaultLegacyTransport() applies to clients constructed without an explicit transport', async () => {
        const transport = makeTransport()
        setDefaultLegacyTransport(transport)
        const api = new ApiClient('tok', { baseUrl: OLD })
        await api.getFeatures()
        expect(transport.legacyCalls).toHaveLength(1)
        expect(transport.legacyCalls[0]).toMatchObject({ method: 'GET', path: '/api/features' })
        setDefaultLegacyTransport(undefined)
    })
})

describe('ApiClient + real CoreFacade (integration through the hook)', () => {
    function buildHarness() {
        const storage = createMemoryStorage()
        const config = resolveCoreConfig({
            env: {},
            location: { origin: HUB, protocol: 'https:', search: '?core=rust' },
            storage,
            sessionStorage: createMemoryStorage()
        })
        const handler: FakeHttpHandler = (req) => {
            if (req.path === '/api/v1/auth/me') return { body: { user: null, scopes: 'admin' } }
            if (req.path === '/api/v1/sessions') {
                return {
                    body: {
                        sessions: [
                            { id: 's1', namespace: 'work', title: 'One', epoch: 1, lastSeq: 5, createdAt: 100, updatedAt: 200, status: 'active', lastReadSeq: 0, cwd: '/work' }
                        ],
                        nextCursor: null
                    }
                }
            }
            if (req.path === '/api/v1/sessions/s1' && req.method === 'GET') {
                return {
                    body: {
                        session: {
                            id: 's1', namespace: 'work', title: 'One', epoch: 1, lastSeq: 5, createdAt: 100, updatedAt: 200,
                            lastEventAt: 200, status: 'active', lastReadSeq: 0, unreadCount: 5, cwd: '/work'
                        }
                    }
                }
            }
            if (req.path === '/api/v1/sessions/s1/snapshot') {
                return {
                    body: {
                        session: {
                            id: 's1', namespace: 'work', title: 'One', epoch: 1, lastSeq: 5, createdAt: 100, updatedAt: 200,
                            lastEventAt: 200, status: 'active', lastReadSeq: 0, unreadCount: 5, cwd: '/work'
                        },
                        cursor: { epoch: 1, seq: 5 },
                        recentEvents: [],
                        state: { pendingPermissions: [], questions: [], tools: [] }
                    }
                }
            }
            if (req.path === '/api/v1/sessions/s1/timeline') {
                return {
                    body: {
                        kind: 'timeline', epoch: 1,
                        rows: [{ kind: 'message', seq: 1, id: 'm1', localId: null, role: 'user', content: { type: 'text', text: 'hi' }, createdAt: 150, invokedAt: null, deliveryState: 'sent' }],
                        nextBefore: null, nextAfter: null, hasMoreBefore: false, hasMoreAfter: false,
                        head: { seq: 1, at: 150 }, lastSeq: 5, transcriptSeq: 0
                    }
                }
            }
            if (req.path === '/api/v1/sessions/s1/prompt') {
                return { status: 202, body: { commandId: 'c1', state: 'dispatched', error: null } }
            }
            return { status: 404, body: { error: { code: 'not_found', message: 'no' } } }
        }
        const recorder = createFetchRecorder(handler)
        const views: Record<string, unknown> = {}
        const sockets: ReturnType<typeof createEmulatedClient>['sockets'] = []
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
        return { facade, recorder }
    }

    it('authenticates a static tok:work token and then lists/opens/messages/sends through the old ApiClient methods', async () => {
        const { facade, recorder } = buildHarness()
        const authApi = new ApiClient('', { baseUrl: OLD, legacyTransport: facade })
        const auth = await authApi.authenticate({ accessToken: 'tok:work' })
        expect(auth.token).toBe('tok')
        expect(auth.user.username).toBe('admin@work')

        const api = new ApiClient(auth.token, { baseUrl: OLD, legacyTransport: facade, getToken: () => auth.token })
        const sessions = await api.getSessions({ view: 'slim', jobStates: true })
        expect(sessions.sessions).toHaveLength(1)
        expect(sessions.sessions[0]).toMatchObject({ id: 's1', metadata: { name: 'One', path: '/work' } })
        const listReq = recorder.requests.find((r) => r.path === '/api/v1/sessions')!
        expect(listReq.headers.authorization).toBe('Bearer tok')
        expect(listReq.query.namespace).toBe('work')

        const detail = await api.getSession('s1')
        expect(detail.session.id).toBe('s1')
        const msgs = await api.getMessages('s1', { limit: 20 })
        expect(msgs.messages[0]).toMatchObject({ id: 'm1', seq: 1, role: 'user', text: 'hi' })
        expect(msgs.page).toMatchObject({ direction: 'latest', limit: 20, epoch: 1, hasMore: false })

        const sent = await api.sendMessage('s1', 'next', 'local-1')
        expect(sent).toEqual({})
        const promptReq = recorder.requests.find((r) => r.path === '/api/v1/sessions/s1/prompt')!
        expect(promptReq.body).toEqual({ prompt: 'next', clientMessageId: 'local-1' })

        // The Codex desktop app is not part of the Rust stack: the page is told
        // so, plainly, and nothing is asked of the retired hub.
        expect(await api.getCodexDesktopStatus()).toEqual({ success: true, codexDesktopRunning: false, codexClientAvailable: false })
        expect(recorder.requests.every((r) => r.url.startsWith(HUB))).toBe(true)
    })
})

describe('ApiClient + real CoreFacade — W1.6 legacy methods', () => {
    function dto(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
        return {
            id, namespace: 'work', title: `Session ${id}`, epoch: 1, lastSeq: 2, createdAt: 100, updatedAt: 200,
            status: 'active', lastReadSeq: 0, cwd: '/work', agent: 'claude', model: 'sonnet', ...overrides
        }
    }

    it('routes spawn/search/settings/models/empty-state methods through the facade without 501s', async () => {
        const storage = createMemoryStorage()
        const config = resolveCoreConfig({
            env: {},
            location: { origin: HUB, protocol: 'https:', search: '?core=rust' },
            storage,
            sessionStorage: createMemoryStorage()
        })
        const handler: FakeHttpHandler = (req) => {
            if (req.path === '/api/v1/auth/me') return { body: { user: null, scopes: 'admin' } }
            if (req.path === '/api/v1/sessions' && req.method === 'POST') {
                return { status: 201, body: { session: dto('req-w16') } }
            }
            if (req.path === '/api/v1/sessions' && req.method === 'GET') {
                return { body: { sessions: [dto('s1')], nextCursor: null } }
            }
            if (req.path === '/api/v1/sessions/s1' && req.method === 'GET') return { body: { session: dto('s1', { epoch: 3, lastSeq: 2, lastEventAt: 300 }) } }
            if (req.path === '/api/v1/sessions/s1/messages' && req.method === 'GET') {
                return {
                    body: {
                        messages: [
                            { id: 'm1', seq: 1, role: 'user', content: { type: 'text', text: 'hello' }, createdAt: 100, deliveryState: 'sent' },
                            { id: 'm2', seq: 2, role: 'assistant', content: { type: 'text', text: 'hi there' }, createdAt: 200, deliveryState: 'sent' }
                        ]
                    }
                }
            }
            if (req.path === '/api/v1/machines/m1') {
                return { body: { machine: { id: 'm1', namespace: 'work', capabilities: { agents: ['claude', 'codex'] } } } }
            }
            if (req.path === '/api/v1/search') {
                return { body: { sessions: [], messages: [{ sessionId: 's1', messageId: 'm1', seq: 1, role: 'user', snippet: 'hello', createdAt: 100 }] } }
            }
            if (req.path === '/api/v1/sessions/s1/messages/search') {
                return { body: { sessions: [], messages: [{ sessionId: 's1', messageId: 'm1', seq: 1, role: 'user', snippet: 'hello', createdAt: 100 }] } }
            }
            if (req.path === '/api/v1/hub/settings' && req.method === 'GET') {
                return { body: { settings: { siteName: 'Core' }, updatedAt: 1, restricted: false } }
            }
            if (req.path === '/api/v1/usage') {
                return { body: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheCreationTokens: 0, thoughtTokens: 0, totalTokens: 15, events: 1, byModel: [] } }
            }
            if (req.path === '/api/v1/models') {
                return { body: { models: [{ id: 'sonnet', name: 'Sonnet', reasoningEffortOptions: ['low', 'high'] }], source: 'builtin', updatedAt: 9 } }
            }
            if (req.path === '/api/v1/model-catalog' && req.method === 'GET') {
                return { body: { disabled: false, broken: null, unreadable: false, catalog: { revision: 4, updatedAt: 9, sources: [], models: [] }, machines: [] } }
            }
            if (req.path === '/api/v1/sessions/s1/drafts' && req.method === 'GET') {
                return { body: { drafts: [] } }
            }
            if (req.path === '/api/v1/sessions/s1/skills' && req.method === 'GET') {
                return { body: { skills: [] } }
            }
            if (req.path === '/api/v1/sessions/s1/slash-commands' && req.method === 'GET') {
                return { body: { commands: [] } }
            }
            if (req.path === '/api/v1/sessions/s1/tasks' && req.method === 'GET') {
                return { body: { tasks: [{ id: 't1', sessionId: 's1', kind: 'repeat', state: 'active', items: ['loop'], intervalMs: 600_000, runCount: 2, nextRunAt: 900 }] } }
            }
            if (req.path === '/api/v1/bots' && req.method === 'GET') {
                return { body: { bots: [{ id: 'b1', name: 'Robin', machineOnline: true, counts: { needsYou: 0, working: 0, workers: 0 } }] } }
            }
            return { status: 404, body: { error: { code: 'not_found', message: 'no' } } }
        }
        const recorder = createFetchRecorder(handler)
        const sockets: ReturnType<typeof createEmulatedClient>['sockets'] = []
        const facade = createCoreFacade({
            config,
            fetchImpl: recorder.fetchImpl,
            loadClient: async (factory) =>
                createEmulatedClient({
                    hubBaseUrl: factory.hubBaseUrl,
                    token: factory.token,
                    fetchImpl: recorder.fetchImpl,
                    views: {},
                    sockets
                }).client,
            storage,
            now: () => 2_222
        })
        const authApi = new ApiClient('', { baseUrl: OLD, legacyTransport: facade })
        const auth = await authApi.authenticate({ accessToken: 'tok:work' })
        expect(auth.token).toBe('tok')
        const api = new ApiClient(auth.token, { baseUrl: OLD, legacyTransport: facade, getToken: () => auth.token })

        const spawn = await api.spawnSession('m1', '/work/proj', 'claude', 'sonnet', undefined, undefined, 'simple', undefined, 'high', 'acceptEdits', undefined, undefined, undefined, undefined, 'req-w16')
        expect(spawn).toEqual({ type: 'success', sessionId: 'req-w16' })
        const spawnReq = recorder.requests.find((r) => r.path === '/api/v1/sessions' && r.method === 'POST')!
        expect(spawnReq.body).toMatchObject({ machineId: 'm1', cwd: '/work/proj', namespace: 'work', agent: 'claude', model: 'sonnet', sessionId: 'req-w16' })

        const receipt = await api.getSpawnReceipt('m1', 'req-w16')
        expect(receipt).toEqual({ type: 'success', sessionId: 'req-w16' })

        const availability = await api.getMachineAgentAvailability('m1')
        expect(availability.agents.map((entry) => entry.agent)).toEqual(['claude', 'codex'])
        // Whether a path exists is the machine's to say, asked through the hub; a hub that cannot answer says "not there".
        expect((await api.checkMachinePathsExists('m1', ['/work/proj'])).exists).toEqual({ '/work/proj': false })
        expect(await api.listMachineDirectory('m1', '/work')).toMatchObject({ success: false })

        const search = await api.searchSessionContent('hello', 10)
        expect(search.results).toHaveLength(1)
        expect(search.results[0]!.session.id).toBe('s1')
        expect(search.results[0]!.match).toMatchObject({ messageId: 'm1', snippet: 'hello' })
        const matches = await api.searchSessionContentMatches('s1', 'hello', 10)
        expect(matches.total).toBe(1)

        const context = await api.getMessageContext('s1', 'm1')
        expect(context?.targetMessageId).toBe('m1')
        expect(context?.messages.map((m) => m.id)).toEqual(['m1', 'm2'])

        const settings = await api.getHubSettings()
        expect(settings).toMatchObject({ sessionSummaryContract: false, agentQuotaAutoRefresh: true, telemetryLevel: 0 })
        const usage = await api.getUsageSummary('7d', 'UTC')
        expect(usage.totals).toMatchObject({ inputTokens: 10, outputTokens: 5, totalTokens: 15, requests: 1 })

        const models = await api.getMachineClaudeModels('m1')
        expect(models.success).toBe(true)
        expect(models.availableModels?.[0]).toMatchObject({ value: 'sonnet', displayName: 'Sonnet' })

        // Bots are the hub's (G-05): its rows, under the old route.
        expect(await api.listBots()).toMatchObject({ bots: [{ id: 'b1', name: 'Robin', counts: { needsYou: 0 } }] })
        expect(recorder.requests.some((r) => r.path === '/api/v1/bots' && r.method === 'GET')).toBe(true)
        expect(await api.getSlashCommands('s1')).toEqual({ success: true, commands: [] })
        expect(await api.getSkills('s1')).toEqual({ success: true, skills: [] })
        expect(await api.listSessionTasks('s1')).toEqual({
            // In the old web's shape: prompts as `{ text }`, and what ends the task.
            tasks: [{ id: 't1', sessionId: 's1', kind: 'repeat', state: 'active', items: [{ text: 'loop' }], intervalMs: 600_000, runCount: 2, nextRunAt: 900, totalRuns: null }]
        })
        expect(await api.listSessionJobs('s1')).toEqual({ jobs: [], primary: null, primaryState: 'none' })
        expect(await api.getScratchlist('s1')).toEqual({ entries: [] })
        expect(await api.getScratchlistSessionIds()).toEqual([])
        expect(await api.getUsageQuotas()).toEqual({ machines: [], updatedAt: 2_222 })
        expect(await api.getMachineRecovery('m1')).toEqual({ items: [] })
        expect(await api.getAgentModelConfig()).toEqual({ config: null, machines: [] })
        expect(await api.getModelCatalog()).toMatchObject({ disabled: false, catalog: { revision: 4 }, machines: [] })

        expect(recorder.requests.every((r) => r.url.startsWith(HUB))).toBe(true)
    })
})
