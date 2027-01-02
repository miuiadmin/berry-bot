import { afterEach, describe, expect, it, vi } from 'vitest'
import {
    CoreBridgeError,
    CoreRest,
    DEFAULT_READ_TIMEOUT_MS,
    DEFAULT_WRITE_TIMEOUT_MS,
    buildRestUrl,
    buildSubscribeParams,
    clampSessionListLimit,
    clampSnapshotLimit,
    deriveClientWsUrl,
    isCoreBridgeError,
    normalizeHubBaseUrl,
    parseErrorPayload,
    stripTokenFromUrl,
    mintStreamTicket,
    toLegacyErrorBody,
    wsUrlWithTicket
} from './transport'
import { createFetchRecorder, jsonResponse, type RecordedRequest } from './__fixtures__/test-doubles'

const HUB = 'https://hub.example'
const TOKEN = 'tok-test-secret'

function makeRest(handler: Parameters<typeof createFetchRecorder>[0], overrides: Partial<ConstructorParameters<typeof CoreRest>[0]> = {}) {
    const recorder = createFetchRecorder(handler)
    const rest = new CoreRest({ hubBaseUrl: HUB, token: TOKEN, fetchImpl: recorder.fetchImpl, ...overrides })
    return { rest, requests: recorder.requests }
}

describe('URL / WS URL derivation', () => {
    it('normalizes hub base URLs to an http(s) origin', () => {
        expect(normalizeHubBaseUrl('https://hub.example/')).toBe('https://hub.example')
        expect(normalizeHubBaseUrl('http://127.0.0.1:8787/some/path?x=1#frag')).toBe('http://127.0.0.1:8787')
        expect(normalizeHubBaseUrl('HTTPS://Example.COM:8443/')).toBe('https://example.com:8443')
        expect(normalizeHubBaseUrl('  http://localhost:8787  ')).toBe('http://localhost:8787')
    })

    it('rejects non-http(s), credential-bearing and unparseable base URLs without echoing the input', () => {
        for (const bad of ['', '   ', 'ftp://hub.example', 'javascript:alert(1)', 'not a url', 'https://user:pass@hub.example', 'https://user@hub.example']) {
            let caught: unknown
            try {
                normalizeHubBaseUrl(bad)
            } catch (error) {
                caught = error
            }
            expect(caught).toBeInstanceOf(CoreBridgeError)
            const err = caught as CoreBridgeError
            expect(err.code).toBe('invalid_hub_base_url')
            if (bad) expect(err.message).not.toContain(bad)
        }
    })

    it('derives ws:// for http and wss:// for https without embedding a token', () => {
        expect(deriveClientWsUrl('http://127.0.0.1:8787', 'tok-test')).toBe('ws://127.0.0.1:8787/ws/v1/client')
        expect(deriveClientWsUrl('https://hub.example/', 'a:b c&d')).toBe('wss://hub.example/ws/v1/client')
        expect(deriveClientWsUrl('https://hub.example', null)).toBe('wss://hub.example/ws/v1/client')
        expect(deriveClientWsUrl('https://hub.example', 'tok', 'ws/v1/terminal')).toBe('wss://hub.example/ws/v1/terminal')
    })

    it('replaces an existing ticket= parameter instead of appending a second one', () => {
        expect(wsUrlWithTicket('ws://h/ws/v1/client?ticket=old&x=1', 'new')).toBe('ws://h/ws/v1/client?ticket=new&x=1')
        expect(wsUrlWithTicket('ws://h/ws/v1/client?x=1&ticket=old', 'new')).toBe('ws://h/ws/v1/client?x=1&ticket=new')
        expect(wsUrlWithTicket('ws://h/ws/v1/client', 'new')).toBe('ws://h/ws/v1/client?ticket=new')
        expect(wsUrlWithTicket('ws://h/ws/v1/client?x=1', 'new')).toBe('ws://h/ws/v1/client?x=1&ticket=new')
        expect(wsUrlWithTicket('ws://h/ws/v1/client#frag', 'new')).toBe('ws://h/ws/v1/client?ticket=new#frag')
        expect(wsUrlWithTicket('ws://h/ws/v1/client', '')).toBe('ws://h/ws/v1/client')
    })

    it('mints a stream ticket with the bearer token in a header', async () => {
        const recorded: Array<{ url: string; init?: RequestInit }> = []
        const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
            recorded.push({ url: String(input), init })
            return jsonResponse({ ticket: 'tk-1', expiresAt: 123 }, 200)
        }) as typeof fetch
        const ticket = await mintStreamTicket('https://hub.example/', TOKEN, '/ws/v1/terminal', {
            sessionId: 's1',
            fetchImpl,
        })
        expect(ticket).toBe('tk-1')
        expect(recorded).toHaveLength(1)
        expect(recorded[0]!.url).toBe('https://hub.example/api/v1/auth/stream-ticket')
        expect(recorded[0]!.init?.method).toBe('POST')
        expect((recorded[0]!.init?.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`)
        expect(JSON.parse(String(recorded[0]!.init?.body))).toEqual({ path: '/ws/v1/terminal', sessionId: 's1' })
        await expect(
            mintStreamTicket('https://hub.example', TOKEN, '/ws/v1/client', {
                fetchImpl: (async () => jsonResponse({ error: { code: 'unauthorized' } }, 401)) as typeof fetch,
            }),
        ).rejects.toMatchObject({ code: 'stream_ticket_failed', status: 401 })
    })

    it('strips token values for diagnostics', () => {
        const stripped = stripTokenFromUrl('wss://hub.example/ws/v1/client?token=secret-token&x=1')
        expect(stripped).not.toContain('secret-token')
        expect(stripped).toContain('x=1')
    })

    it('builds REST URLs with encoded query values and skips null/undefined', () => {
        const url = buildRestUrl('https://hub.example/', '/api/v1/sessions', {
            limit: 10,
            pinned: true,
            q: 'a b&c=d',
            empty: '',
            skipped: null,
            missing: undefined
        })
        expect(url).toBe('https://hub.example/api/v1/sessions?limit=10&pinned=true&q=a%20b%26c%3Dd&empty=')
        expect(buildRestUrl('https://hub.example', '/health')).toBe('https://hub.example/health')
        expect(buildRestUrl('https://hub.example', '/api/v1/x?a=1', { b: 2 })).toBe('https://hub.example/api/v1/x?a=1&b=2')
        expect(() => buildRestUrl('https://hub.example', 'health')).toThrow(CoreBridgeError)
    })

    it('clamps list/snapshot limits', () => {
        expect(clampSessionListLimit()).toBe(500)
        expect(clampSessionListLimit(0)).toBe(1)
        expect(clampSessionListLimit(9999)).toBe(500)
        expect(clampSessionListLimit(12.9)).toBe(12)
        expect(clampSessionListLimit(Number.NaN)).toBe(500)
        expect(clampSnapshotLimit()).toBe(200)
        expect(clampSnapshotLimit(1000)).toBe(500)
        expect(clampSnapshotLimit(-3)).toBe(1)
    })
})

describe('subscribe params', () => {
    it('accepts an EventCursor or an FFI-style afterEpoch/afterSeq pair', () => {
        expect(buildSubscribeParams('s1')).toEqual({ sessionId: 's1' })
        expect(buildSubscribeParams('s1', null)).toEqual({ sessionId: 's1' })
        expect(buildSubscribeParams('s1', { epoch: 2, seq: 9 })).toEqual({ sessionId: 's1', after: { epoch: 2, seq: 9 } })
        expect(buildSubscribeParams('s1', { afterEpoch: 3, afterSeq: 4 })).toEqual({ sessionId: 's1', after: { epoch: 3, seq: 4 } })
        // Require both numbers together.
        expect(buildSubscribeParams('s1', { afterEpoch: 3 })).toEqual({ sessionId: 's1' })
        expect(buildSubscribeParams('s1', { afterSeq: 4 })).toEqual({ sessionId: 's1' })
        expect(buildSubscribeParams('s1', { epoch: Number.NaN, seq: 1 })).toEqual({ sessionId: 's1' })
    })
})

describe('error payload parsing', () => {
    it('parses the new nested error shape and the old top-level shapes', () => {
        expect(parseErrorPayload('{"error":{"code":"runner_unavailable","message":"no runner","details":{"x":1}}}')).toEqual({
            code: 'runner_unavailable',
            message: 'no runner',
            details: { x: 1 }
        })
        expect(parseErrorPayload('{"error":"bad thing","code":"legacy_code"}')).toEqual({ code: 'legacy_code', message: 'bad thing' })
        expect(parseErrorPayload('{"id":"1","error":{"code":"x","message":"y","detail":{"retryAfter":2}}}')).toEqual({ code: 'x', message: 'y', details: { retryAfter: 2 } })
        expect(parseErrorPayload('{"code":"top_code","message":"top msg"}')).toEqual({ code: 'top_code', message: 'top msg' })
        expect(parseErrorPayload('not json')).toEqual({})
        expect(parseErrorPayload('')).toEqual({})
    })

    it('rewrites a CoreBridgeError into the legacy top-level error body', () => {
        const err = new CoreBridgeError('HTTP 404 Not Found: {"error":{"code":"session_not_found","message":"missing"}}', {
            status: 404,
            code: 'session_not_found',
            hubMessage: 'missing'
        })
        expect(toLegacyErrorBody(err)).toEqual({ code: 'session_not_found', error: 'missing', message: 'missing' })
        expect(isCoreBridgeError(err)).toBe(true)
        expect(isCoreBridgeError(new Error('x'))).toBe(false)
    })
})

describe('CoreRest', () => {
    afterEach(() => {
        vi.useRealTimers()
    })

    it('sends Bearer auth, accept header, query and parses JSON', async () => {
        const { rest, requests } = makeRest((req) => {
            expect(req.method).toBe('GET')
            return { body: { sessions: [], nextCursor: null } }
        })
        const result = await rest.listSessions()
        expect(result).toEqual({ sessions: [], nextCursor: null })
        expect(requests).toHaveLength(1)
        const req = requests[0]!
        expect(req.url).toBe('https://hub.example/api/v1/sessions?limit=500')
        expect(req.path).toBe('/api/v1/sessions')
        expect(req.query).toEqual({ limit: '500' })
        expect(req.headers.authorization).toBe(`Bearer ${TOKEN}`)
        expect(req.headers.accept).toBe('application/json')
    })

    it('omits Authorization when no token is configured and passes explicit query options', async () => {
        const { rest, requests } = makeRest(() => ({ body: { sessions: [] } }), { token: null })
        await rest.listSessions({ limit: 25, namespace: 'work', archived: 'only', pinned: true })
        const req = requests[0]!
        expect(req.headers.authorization).toBeUndefined()
        expect(req.query).toEqual({ limit: '25', namespace: 'work', archived: 'only', pinned: 'true' })
        rest.setToken('later-token')
        expect(rest.hasToken()).toBe(true)
        await rest.health()
        expect(requests[1]!.headers.authorization).toBe('Bearer later-token')
    })

    it('POSTs JSON bodies with content-type and accepts 202 command responses', async () => {
        const { rest, requests } = makeRest(() => ({ status: 202, statusText: 'Accepted', body: { commandId: 'cmd-1', state: 'dispatched' } }))
        const result = await rest.prompt('s1', { prompt: 'hello', clientMessageId: 'cid-1' })
        expect(result).toEqual({ commandId: 'cmd-1', state: 'dispatched' })
        const req = requests[0]!
        expect(req.method).toBe('POST')
        expect(req.path).toBe('/api/v1/sessions/s1/prompt')
        expect(req.headers['content-type']).toBe('application/json')
        expect(req.body).toEqual({ prompt: 'hello', clientMessageId: 'cid-1' })
    })

    it('encodes session/request ids in paths', async () => {
        const { rest, requests } = makeRest(() => ({ status: 202, body: { commandId: 'c', state: 'dispatched' } }))
        await rest.prompt('s/1 x', { prompt: 'hi' })
        await rest.respondPermission('s/1 x', 'req/2 y', { optionId: 'allow_once' })
        await rest.respondQuestion('s1', 'q/3', { answers: null })
        await rest.cancel('s1', { reason: 'user' })
        expect(requests.map((r) => r.path)).toEqual([
            '/api/v1/sessions/s%2F1%20x/prompt',
            '/api/v1/sessions/s%2F1%20x/permissions/req%2F2%20y',
            '/api/v1/sessions/s1/questions/q%2F3',
            '/api/v1/sessions/s1/cancel'
        ])
    })

    it('maps non-2xx responses into structured CoreBridgeError with status/code/hubMessage', async () => {
        const { rest } = makeRest(() => ({ status: 401, statusText: 'Unauthorized', body: { error: { code: 'invalid_credentials', message: 'bad token' } } }))
        let caught: unknown
        try {
            await rest.listSessions()
        } catch (error) {
            caught = error
        }
        expect(caught).toBeInstanceOf(CoreBridgeError)
        const err = caught as CoreBridgeError
        expect(err.status).toBe(401)
        expect(err.code).toBe('invalid_credentials')
        expect(err.hubMessage).toBe('bad token')
        expect(err.message).toContain('HTTP 401 Unauthorized')
        expect(err.message).toContain('bad token')
        expect(err.retryable).toBe(false)
        expect(err.message).not.toContain(TOKEN)
    })

    it('maps 404 / 409 / 429 / 500 responses and legacy top-level bodies', async () => {
        const statuses: Array<{ status: number; body: unknown; code: string; retryable: boolean }> = [
            { status: 404, body: { error: { code: 'session_not_found', message: 'nope' } }, code: 'session_not_found', retryable: false },
            { status: 409, body: { code: 'runner_unavailable', error: 'no runner' }, code: 'runner_unavailable', retryable: false },
            { status: 429, body: { error: { code: 'too_many_requests', message: 'slow down' } }, code: 'too_many_requests', retryable: true },
            { status: 500, body: { error: { code: 'internal', message: 'boom' } }, code: 'internal', retryable: true }
        ]
        for (const scenario of statuses) {
            const { rest } = makeRest(() => ({ status: scenario.status, body: scenario.body }))
            let caught: unknown
            try {
                await rest.listSessions()
            } catch (error) {
                caught = error
            }
            const err = caught as CoreBridgeError
            expect(err).toBeInstanceOf(CoreBridgeError)
            expect(err.status).toBe(scenario.status)
            expect(err.code).toBe(scenario.code)
            expect(err.retryable).toBe(scenario.retryable)
            expect(err.message.startsWith(`HTTP ${scenario.status}`)).toBe(true)
        }
    })

    it('wraps network failures as status 0 network_error without leaking the request URL token', async () => {
        const { rest } = makeRest(() => ({ throw: new TypeError('fetch failed') }))
        let caught: unknown
        try {
            await rest.listSessions()
        } catch (error) {
            caught = error
        }
        const err = caught as CoreBridgeError
        expect(err).toBeInstanceOf(CoreBridgeError)
        expect(err.status).toBe(0)
        expect(err.code).toBe('network_error')
        expect(err.retryable).toBe(true)
        expect(err.message).toContain('Network error: GET /api/v1/sessions')
        expect(err.message).not.toContain(TOKEN)
    })

    it('rejects malformed JSON success bodies with status 502 invalid_json_response', async () => {
        const { rest } = makeRest(() => ({ status: 200, text: '<html>not json</html>' }))
        let caught: unknown
        try {
            await rest.listSessions()
        } catch (error) {
            caught = error
        }
        const err = caught as CoreBridgeError
        expect(err.status).toBe(502)
        expect(err.code).toBe('invalid_json_response')
    })

    it('returns undefined for 204 and empty bodies', async () => {
        const { rest } = makeRest((req) => (req.path.endsWith('/cancel') ? { status: 204 } : { status: 200, text: '' }))
        await expect(rest.cancel('s1')).resolves.toBeUndefined()
        await expect(rest.listSessions()).resolves.toBeUndefined()
    })

    it('applies default read/write timeouts and maps timeouts to status 0 code timeout', async () => {
        expect(DEFAULT_READ_TIMEOUT_MS).toBe(25_000)
        expect(DEFAULT_WRITE_TIMEOUT_MS).toBe(30_000)

        const hangingFetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
            return new Promise<Response>((_resolve, reject) => {
                const signal = init?.signal
                if (signal?.aborted) {
                    reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
                    return
                }
                signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true })
            })
        })
        const rest = new CoreRest({
            hubBaseUrl: HUB,
            token: TOKEN,
            fetchImpl: hangingFetch as unknown as typeof fetch,
            readTimeoutMs: 20
        })
        let caught: unknown
        try {
            await rest.listSessions()
        } catch (error) {
            caught = error
        }
        const err = caught as CoreBridgeError
        expect(err).toBeInstanceOf(CoreBridgeError)
        expect(err.status).toBe(0)
        expect(err.code).toBe('timeout')
        expect(err.retryable).toBe(true)
        expect(err.message).toContain('Request timed out after 20ms: GET /api/v1/sessions')
        expect(hangingFetch).toHaveBeenCalledTimes(1)
    })

    it('honours an external AbortSignal and reports code aborted', async () => {
        const abortableFetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
            return new Promise<Response>((_resolve, reject) => {
                const signal = init?.signal
                if (signal?.aborted) {
                    reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
                    return
                }
                signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true })
            })
        })
        const rest = new CoreRest({
            hubBaseUrl: HUB,
            token: TOKEN,
            fetchImpl: abortableFetch as unknown as typeof fetch
        })
        const controller = new AbortController()
        controller.abort()
        let caught: unknown
        try {
            await rest.listSessions({ signal: controller.signal })
        } catch (error) {
            caught = error
        }
        const err = caught as CoreBridgeError
        expect(err).toBeInstanceOf(CoreBridgeError)
        expect(err.status).toBe(0)
        expect(err.code).toBe('aborted')
    })

    it('throws on invalid path or missing id arguments', async () => {
        const { rest, requests } = makeRest(() => ({ body: {} }))
        await expect(rest.getSnapshot('   ')).rejects.toMatchObject({ code: 'invalid_argument' })
        await expect(rest.respondPermission('s1', '', {})).rejects.toMatchObject({ code: 'invalid_argument' })
        await expect(rest.request('GET', 'api/v1/x')).rejects.toMatchObject({ code: 'invalid_argument' })
        expect(requests).toHaveLength(0)
    })

    it('getSnapshot clamps limit and encodes the session id', async () => {
        const { rest, requests } = makeRest(() => ({ body: { session: { id: 's1' }, cursor: { epoch: 1, seq: 0 }, recentEvents: [], state: {} } }))
        await rest.getSnapshot('s 1', { limit: 999 })
        expect(requests[0]!.path).toBe('/api/v1/sessions/s%201/snapshot')
        expect(requests[0]!.query).toEqual({ limit: '500' })
        await rest.getSnapshot('s1')
        expect(requests[1]!.query).toEqual({ limit: '200' })
    })

    it('uses message-origin errors only from path, never headers', async () => {
        const handler = (req: RecordedRequest) => {
            if (req.method === 'POST') return { status: 409, body: { error: { code: 'conflict', message: 'busy' } } }
            return { status: 200, body: { ok: true } }
        }
        const { rest } = makeRest(handler)
        await rest.listSessions()
        const ok = jsonResponse({ ok: true })
        expect(ok.ok).toBe(true)
        let caught: unknown
        try {
            await rest.prompt('s1', { prompt: 'x' })
        } catch (error) {
            caught = error
        }
        const err = caught as CoreBridgeError
        expect(err.message).not.toContain(TOKEN)
        expect(JSON.stringify({ message: err.message, body: err.body, code: err.code })).not.toContain(TOKEN)
    })
})