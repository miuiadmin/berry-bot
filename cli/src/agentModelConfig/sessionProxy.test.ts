import { afterEach, describe, expect, it, vi } from 'vitest'
import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { hubEntriesFromEnv, BERRY_HUB_ENTRIES_ENV } from './launchResolution'
import {
    MODEL_RELAY_ACCEPT_ENCODING_HEADER,
    MODEL_RELAY_BODY_ENCODING_HEADER,
    MODEL_RELAY_CAPS_HEADER,
    MODEL_RELAY_FRAME,
    MODEL_RELAY_MODEL_HEADER,
    MODEL_RELAY_RAW_BYTES_HEADER,
} from '@berry/protocol/modelCatalog'
import { HubEntryManager, getSharedHubEntryManager, resetSharedHubEntryManagerForTests, setSharedHubEntryManager } from '@/api/hubEntryManager'
import {
    BERRY_SESSION_PROXY_UPSTREAM_WAIT_MS_ENV,
    DEFAULT_UPSTREAM_WAIT_MS,
    RELAY_CAPS_TTL_MS,
    SessionModelProxy,
    extractClaudeProxyUpstream,
    mergeLoopbackNoProxy,
    resolveUpstreamWaitMs,
    upstreamRetryDelayMs,
} from './sessionProxy'
import { safeZstdDecompressRelay, zstdCompressRelay } from './relayFrames'

/** One frame of the hub's entry, as it writes it: a type byte, the payload's length (4 bytes, big-endian), the payload. */
function relayFrame(type: number, payload: string | Uint8Array): Buffer {
    const bytes = typeof payload === 'string' ? new TextEncoder().encode(payload) : payload
    const out = Buffer.alloc(5 + bytes.byteLength)
    out[0] = type
    out.writeUInt32BE(bytes.byteLength, 1)
    out.set(bytes, 5)
    return out
}
const relayHead = (status: number, headers: Record<string, string>): Buffer => relayFrame(MODEL_RELAY_FRAME.HEAD, JSON.stringify({ status, headers }))
const relayData = (text: string): Buffer => relayFrame(MODEL_RELAY_FRAME.DATA, text)
const relayKeepAlive = (): Buffer => relayFrame(MODEL_RELAY_FRAME.KEEP_ALIVE, '{}')
const relayEnd = (): Buffer => relayFrame(MODEL_RELAY_FRAME.END, '')
const relayFailure = (message: string): Buffer => relayFrame(MODEL_RELAY_FRAME.ERROR, JSON.stringify({ message }))
/** The hub's entry answers with this content type: the gateway's answer in frames. */
const FRAMED = 'application/vnd.berry.model-relay'

describe('SessionModelProxy', () => {
    const servers: Server[] = []
    const proxies: SessionModelProxy[] = []

    afterEach(async () => {
        while (proxies.length > 0) {
            await proxies.pop()!.close()
        }
        while (servers.length > 0) {
            const srv = servers.pop()!
            await new Promise<void>((resolve) => srv.close(() => resolve()))
        }
    })

    async function startUpstream(handler: (req: IncomingMessage, res: ServerResponse, body: string) => void): Promise<string> {
        const srv = createServer((req, res) => {
            const chunks: Buffer[] = []
            req.on('data', (c: Buffer) => chunks.push(c))
            req.on('end', () => handler(req, res, Buffer.concat(chunks).toString('utf8')))
        })
        await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()))
        servers.push(srv)
        const addr = srv.address() as AddressInfo
        return `http://127.0.0.1:${addr.port}`
    }

    it('rejects browser Origin headers (403) and missing/wrong tokens (401)', async () => {
        const upstreamUrl = await startUpstream((_req, res) => {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ ok: true }))
        })
        const proxy = await SessionModelProxy.start({
            claude: { baseUrl: upstreamUrl, authEnvName: 'ANTHROPIC_AUTH_TOKEN', apiKey: 'sk-real-secret' },
        })
        proxies.push(proxy)

        const browserRes = await fetch(`${proxy.claudeBaseUrl}/v1/messages`, {
            method: 'POST',
            headers: {
                Origin: 'https://evil.example.com',
                Authorization: `Bearer ${proxy.token}`,
            },
            body: '{}',
        })
        expect(browserRes.status).toBe(403)

        const noAuthRes = await fetch(`${proxy.claudeBaseUrl}/v1/messages`, {
            method: 'POST',
            body: '{}',
        })
        expect(noAuthRes.status).toBe(401)

        const wrongAuthRes = await fetch(`${proxy.claudeBaseUrl}/v1/messages`, {
            method: 'POST',
            headers: { Authorization: 'Bearer wrong-token' },
            body: '{}',
        })
        expect(wrongAuthRes.status).toBe(401)
    })

    it('swaps proxy token for the real upstream auth header, preserves headers, streams SSE, and hot-swaps upstream', async () => {
        const seenA: Array<{ url: string; auth?: string; xApiKey?: string; beta?: string; body: string }> = []
        const seenB: Array<{ url: string; auth?: string; xApiKey?: string; body: string }> = []

        const gwA = await startUpstream((req, res, body) => {
            seenA.push({
                url: req.url ?? '',
                auth: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
                xApiKey: typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : undefined,
                beta: typeof req.headers['anthropic-beta'] === 'string' ? req.headers['anthropic-beta'] : undefined,
                body,
            })
            res.writeHead(200, { 'content-type': 'text/event-stream', 'x-upstream': 'gw-a' })
            res.write('event: message_start\ndata: {"type":"message_start"}\n\n')
            setTimeout(() => {
                res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n')
                res.end()
            }, 15)
        })
        const gwB = await startUpstream((req, res, body) => {
            seenB.push({
                url: req.url ?? '',
                auth: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
                xApiKey: typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : undefined,
                body,
            })
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ upstream: 'gw-b' }))
        })

        const proxy = await SessionModelProxy.start({
            claude: { baseUrl: gwA, authEnvName: 'ANTHROPIC_AUTH_TOKEN', apiKey: 'sk-real-a' },
        })
        proxies.push(proxy)

        // First request hits gwA with Bearer sk-real-a and preserves anthropic-beta.
        const res1 = await fetch(`${proxy.claudeBaseUrl}/v1/messages?beta=true`, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${proxy.token}`,
                'content-type': 'application/json',
                'anthropic-beta': 'context-1m-2025-08-07',
            },
            body: JSON.stringify({ model: 'glm-5.4' }),
        })
        expect(res1.status).toBe(200)
        expect(res1.headers.get('x-upstream')).toBe('gw-a')
        const sseText = await res1.text()
        expect(sseText).toContain('message_start')
        expect(sseText).toContain('message_stop')
        expect(seenA).toEqual([{
            url: '/v1/messages?beta=true',
            auth: 'Bearer sk-real-a',
            xApiKey: undefined,
            beta: 'context-1m-2025-08-07',
            body: JSON.stringify({ model: 'glm-5.4' }),
        }])

        // Hot-swap upstream in memory to gwB using x-api-key; same loopback URL & proxy token!
        proxy.setClaudeUpstream({ baseUrl: gwB, authEnvName: 'ANTHROPIC_API_KEY', apiKey: 'sk-real-b' })
        const res2 = await fetch(`${proxy.claudeBaseUrl}/v1/messages`, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${proxy.token}`,
                'content-type': 'application/json',
            },
            body: JSON.stringify({ model: 'qwen4-max' }),
        })
        expect(res2.status).toBe(200)
        expect(await res2.json()).toEqual({ upstream: 'gw-b' })
        expect(seenB).toEqual([{
            url: '/v1/messages',
            auth: undefined,
            xApiKey: 'sk-real-b',
            body: JSON.stringify({ model: 'qwen4-max' }),
        }])
    })

    it('routes multiple DSH catalog routes cleanly, mirrors auth header style, and keeps real keys out of rewritten routes', async () => {
        const seen: Array<{ gw: string; auth?: string; xApiKey?: string; url: string }> = []
        const gw1 = await startUpstream((req, res) => {
            seen.push({ gw: '1', auth: req.headers.authorization as string | undefined, xApiKey: req.headers['x-api-key'] as string | undefined, url: req.url ?? '' })
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ gw: 1 }))
        })
        const gw2 = await startUpstream((req, res) => {
            seen.push({ gw: '2', auth: req.headers.authorization as string | undefined, xApiKey: req.headers['x-api-key'] as string | undefined, url: req.url ?? '' })
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ gw: 2 }))
        })

        const rawRoutes = [
            { route: 'berry-11111111', displayName: 'One', baseUrl: gw1, apiKeyEnv: 'BERRY_DSH_KEY_11111111', apiKey: 'sk-dsh-real-1', models: [{ id: 'm1' }] },
            { route: 'berry-22222222', displayName: 'Two', baseUrl: gw2, apiKeyEnv: 'BERRY_DSH_KEY_22222222', apiKey: 'sk-dsh-real-2', models: [{ id: 'm2' }] },
        ]
        const proxy = await SessionModelProxy.start({ dshRoutes: rawRoutes })
        proxies.push(proxy)

        const rewritten = proxy.dshProxyRoutes(rawRoutes)
        expect(JSON.stringify(rewritten)).not.toContain('sk-dsh-real-1')
        expect(JSON.stringify(rewritten)).not.toContain('sk-dsh-real-2')
        expect(rewritten[0].apiKey).toBe(proxy.token)
        expect(rewritten[0].baseUrl).toBe(`http://127.0.0.1:${proxy.port}/dsh/berry-11111111`)

        // Route 1 with x-api-key -> upstream gets x-api-key: sk-dsh-real-1.
        const r1 = await fetch(`${rewritten[0].baseUrl}/v1/messages`, {
            method: 'POST',
            headers: { 'x-api-key': rewritten[0].apiKey },
            body: '{}',
        })
        expect(r1.status).toBe(200)

        // Route 2 with Bearer -> upstream gets Authorization: Bearer sk-dsh-real-2.
        const r2 = await fetch(`${rewritten[1].baseUrl}/v1/messages`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${rewritten[1].apiKey}` },
            body: '{}',
        })
        expect(r2.status).toBe(200)

        // Unknown route -> 404.
        const r3 = await fetch(`http://127.0.0.1:${proxy.port}/dsh/berry-99999999/v1/messages`, {
            method: 'POST',
            headers: { 'x-api-key': proxy.token },
            body: '{}',
        })
        expect(r3.status).toBe(404)

        expect(seen).toEqual([
            { gw: '1', auth: undefined, xApiKey: 'sk-dsh-real-1', url: '/v1/messages' },
            { gw: '2', auth: 'Bearer sk-dsh-real-2', xApiKey: undefined, url: '/v1/messages' },
        ])
    })

    it('puts the gateway key back where each protocol carries it: x-goog-api-key for google-generative-ai, Bearer for the OpenAI protocols', async () => {
        const seen: Array<{ goog?: string; auth?: string; xApiKey?: string; url: string }> = []
        const gw = await startUpstream((req, res) => {
            seen.push({ goog: req.headers['x-goog-api-key'] as string | undefined, auth: req.headers.authorization, xApiKey: req.headers['x-api-key'] as string | undefined, url: req.url ?? '' })
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end('{}')
        })
        const rawRoutes = [
            { route: 'berry-33333333', displayName: 'Gemini protocol', baseUrl: gw, apiKeyEnv: 'BERRY_DSH_KEY_33333333', apiKey: 'sk-goog-real-key', api: 'google-generative-ai' as const, models: [{ id: 'gemini-4-neon' }] },
            { route: 'berry-44444444', displayName: 'Completions', baseUrl: gw, apiKeyEnv: 'BERRY_DSH_KEY_44444444', apiKey: 'sk-openai-real-key', api: 'openai-completions' as const, models: [{ id: 'vendor-m-1' }] },
        ]
        const proxy = await SessionModelProxy.start({ dshRoutes: rawRoutes })
        proxies.push(proxy)
        const [gemini, completions] = proxy.dshProxyRoutes(rawRoutes)
        // What the route says besides its address and key is kept, for the session's route table.
        expect(gemini.api).toBe('google-generative-ai')

        const r1 = await fetch(`${gemini.baseUrl}/models/gemini-4-neon:streamGenerateContent?alt=sse`, {
            method: 'POST',
            headers: { 'x-goog-api-key': gemini.apiKey, 'content-type': 'application/json' },
            body: '{}',
        })
        expect(r1.status).toBe(200)
        const r2 = await fetch(`${completions.baseUrl}/chat/completions`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${completions.apiKey}`, 'content-type': 'application/json' },
            body: '{}',
        })
        expect(r2.status).toBe(200)
        expect(seen).toEqual([
            { goog: 'sk-goog-real-key', auth: undefined, xApiKey: undefined, url: '/models/gemini-4-neon:streamGenerateContent?alt=sse' },
            { goog: undefined, auth: 'Bearer sk-openai-real-key', xApiKey: undefined, url: '/chat/completions' },
        ])
    })

    it('serves a gateway reached through the hub\'s entry: the session token goes where the key would be, and the framed answer comes back as the gateway\'s own', async () => {
        const seen: Array<{ path: string; auth?: string; xApiKey?: string; body: string }> = []
        // A stand-in for the hub's entry: it answers with frames, not the gateway's bytes as they are.
        const hub = await startUpstream((req, res, body) => {
            seen.push({ path: req.url ?? '', auth: req.headers.authorization, xApiKey: req.headers['x-api-key'] as string | undefined, body })
            res.writeHead(200, { 'content-type': FRAMED, 'cache-control': 'no-cache' })
            res.write(relayHead(201, { 'content-type': 'text/event-stream', 'request-id': 'req_1' }))
            res.write(relayData('event: message_start\ndata: {"type":"message_start"}\n\n'))
            setTimeout(() => {
                res.write(relayKeepAlive())
                res.write(relayData('event: message_stop\ndata: {"type":"message_stop"}\n\n'))
                res.write(relayEnd())
                res.end()
            }, 15)
        })
        // Claude Code's gateway is not on this machine: the plan gave the hub's entry and a session token.
        const proxy = await SessionModelProxy.start({
            claude: { baseUrl: `${hub}/cli/model-call/claude/src_aaaaaaaa`, authEnvName: 'ANTHROPIC_AUTH_TOKEN', apiKey: 'sess-token-0123456789abcdef' },
            dshRoutes: [{ route: 'berry-11111111', displayName: 'Elsewhere', baseUrl: `${hub}/cli/model-call/dsh/src_bbbbbbbb`, apiKeyEnv: 'BERRY_DSH_KEY_11111111', apiKey: 'sess-token-fedcba9876543210', models: [{ id: 'm1' }] }],
        })
        proxies.push(proxy)

        const claude = await fetch(`${proxy.claudeBaseUrl}/v1/messages?beta=true`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${proxy.token}`, 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'glm-5.4' }),
        })
        // The gateway's status and headers are the agent's, not the ones that described the framing.
        expect(claude.status).toBe(201)
        expect(claude.headers.get('content-type')).toBe('text/event-stream')
        expect(claude.headers.get('request-id')).toBe('req_1')
        expect(claude.headers.get('cache-control')).toBeNull()
        const text = await claude.text()
        expect(text).toBe('event: message_start\ndata: {"type":"message_start"}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n')
        expect(text).not.toContain(FRAMED)

        // A dsh route through the entry, asked with x-api-key: the token travels in the same place.
        const [route] = proxy.dshProxyRoutes([{ route: 'berry-11111111', displayName: 'Elsewhere', baseUrl: `${hub}/cli/model-call/dsh/src_bbbbbbbb`, apiKeyEnv: 'BERRY_DSH_KEY_11111111', apiKey: 'sess-token-fedcba9876543210', models: [{ id: 'm1' }] }])
        const dsh = await fetch(`${route.baseUrl}/v1/messages`, {
            method: 'POST',
            headers: { 'x-api-key': route.apiKey, 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'm1' }),
        })
        expect(dsh.status).toBe(201)
        expect(await dsh.text()).toContain('message_stop')

        expect(seen).toEqual([
            {
                path: '/cli/model-call/claude/src_aaaaaaaa/v1/messages?beta=true',
                auth: 'Bearer sess-token-0123456789abcdef',
                xApiKey: undefined,
                body: JSON.stringify({ model: 'glm-5.4' }),
            },
            {
                path: '/cli/model-call/dsh/src_bbbbbbbb/v1/messages',
                auth: undefined,
                xApiKey: 'sess-token-fedcba9876543210',
                body: JSON.stringify({ model: 'm1' }),
            },
        ])
    })

    it('a failure the hub frames before any answer began reaches the agent as an ordinary 502, saying what happened and no token', async () => {
        const hub = await startUpstream((req, res) => {
            res.writeHead(200, { 'content-type': FRAMED })
            res.end(relayFailure("the machine holding this gateway's key went away"))
        })
        const proxy = await SessionModelProxy.start({
            claude: { baseUrl: hub, authEnvName: 'ANTHROPIC_AUTH_TOKEN', apiKey: 'sess-token-0123456789abcdef' },
        })
        proxies.push(proxy)

        const res = await fetch(`${proxy.claudeBaseUrl}/v1/messages`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${proxy.token}` },
            body: '{}',
        })
        // The proxy's own "upstream request failed" is not what the agent gets: the hub's reason is.
        expect(res.status).toBe(502)
        const text = await res.text()
        expect(JSON.parse(text)).toEqual({
            type: 'error',
            error: { type: 'api_error', message: "the gateway could not be reached through the hub: the machine holding this gateway's key went away" },
        })
        expect(text).not.toContain('sess-token-0123456789abcdef')
        expect(text).not.toContain(proxy.token)
    })

    it('a framed answer cut before its end breaks the agent\'s connection rather than ending like a finished answer', async () => {
        const hub = await startUpstream((req, res) => {
            res.writeHead(200, { 'content-type': FRAMED })
            res.write(relayHead(200, { 'content-type': 'text/event-stream' }))
            res.write(relayData('event: message_start\n'))
            // The hub goes away mid-answer: no END frame.
            setTimeout(() => res.destroy(), 15)
        })
        const proxy = await SessionModelProxy.start({
            claude: { baseUrl: hub, authEnvName: 'ANTHROPIC_AUTH_TOKEN', apiKey: 'sess-token-0123456789abcdef' },
        })
        proxies.push(proxy)

        const res = await fetch(`${proxy.claudeBaseUrl}/v1/messages`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${proxy.token}` },
            body: '{}',
        })
        expect(res.status).toBe(200)
        await expect(res.text()).rejects.toThrow()
    })

    it('a framed answer whose response the hub ends cleanly, without the frame that says the call ended, is cut too: what came is delivered, then the agent\'s connection is broken — never a finished answer', async () => {
        // The connection to the hub need not break for the answer to be cut: a hub that stops, or something between
        // it and this machine, can end the response as a well-formed one. What says the call is over is the hub's
        // END frame, and only that.
        const wholeFrame = relayData('event: message_start\n')
        for (const [lastWords, wholeFrameCame] of [[wholeFrame, true], [wholeFrame.subarray(0, 9), false]] as const) {
            const hub = await startUpstream((_req, res) => {
                res.writeHead(200, { 'content-type': FRAMED })
                res.write(relayHead(200, { 'content-type': 'text/event-stream' }))
                // No END frame; the response is ended as any complete one is.
                res.end(lastWords)
            })
            const proxy = await SessionModelProxy.start({
                claude: { baseUrl: hub, authEnvName: 'ANTHROPIC_AUTH_TOKEN', apiKey: 'sess-token-0123456789abcdef' },
            })
            proxies.push(proxy)

            let res: Response
            let failed: unknown
            try {
                res = await fetch(`${proxy.claudeBaseUrl}/v1/messages`, {
                    method: 'POST',
                    headers: { Authorization: `Bearer ${proxy.token}` },
                    body: '{}',
                })
            } catch (error) {
                failed = error
            }
            if (failed !== undefined) {
                // Not one byte of the answer had gone out when the cut came (no whole frame came, so the head of the
                // response was still unsent): the agent's request fails outright. An error too — never an answer.
                expect(wholeFrameCame).toBe(false)
                expect(failed).toBeInstanceOf(Error)
                continue
            }
            // The head came, so the agent has the gateway's status.
            expect(res!.status).toBe(200)
            const reader = res!.body!.getReader()
            if (wholeFrameCame) {
                // A whole data frame came before the end: it is delivered as the gateway's...
                expect(new TextDecoder().decode((await reader.read()).value)).toBe('event: message_start\n')
            }
            // ...and then the connection is cut. Half a frame is passed on as nothing.
            await expect(reader.read()).rejects.toThrow()
        }
    })

    it('blocks self-forwarding loops (502) and never leaks keys in 502 error bodies', async () => {
        // The hold is off here: this is about what the failure answer says, not when it comes.
        const proxy = await SessionModelProxy.start({ upstreamWaitMs: 0 })
        proxies.push(proxy)
        proxy.setClaudeUpstream({
            baseUrl: proxy.claudeBaseUrl,
            authEnvName: 'ANTHROPIC_AUTH_TOKEN',
            apiKey: 'sk-never-leak-this',
        })
        const selfRes = await fetch(`${proxy.claudeBaseUrl}/v1/messages`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${proxy.token}` },
            body: '{}',
        })
        expect(selfRes.status).toBe(502)
        const selfText = await selfRes.text()
        expect(selfText).not.toContain('sk-never-leak-this')

        proxy.setClaudeUpstream({
            baseUrl: 'http://127.0.0.1:1',
            authEnvName: 'ANTHROPIC_AUTH_TOKEN',
            apiKey: 'sk-never-leak-this',
        })
        const downRes = await fetch(`${proxy.claudeBaseUrl}/v1/messages`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${proxy.token}` },
            body: '{}',
        })
        expect(downRes.status).toBe(502)
        expect(await downRes.text()).not.toContain('sk-never-leak-this')
    })

    it('rewrites Claude settings env without putting any real key on disk and merges loopback NO_PROXY cleanly', async () => {
        const proxy = await SessionModelProxy.start()
        proxies.push(proxy)
        const rawEnv = {
            ANTHROPIC_BASE_URL: 'https://gw.example.com',
            ANTHROPIC_API_KEY: 'sk-real-secret-key',
            ANTHROPIC_AUTH_TOKEN: '',
            ANTHROPIC_MODEL: 'glm-5.4[1m]',
            CLAUDE_CODE_USE_BEDROCK: '',
        }
        expect(extractClaudeProxyUpstream(rawEnv)).toEqual({
            baseUrl: 'https://gw.example.com',
            authEnvName: 'ANTHROPIC_API_KEY',
            apiKey: 'sk-real-secret-key',
        })
        const forDisk = proxy.claudeEnvForSettings(rawEnv)
        expect(JSON.stringify(forDisk)).not.toContain('sk-real-secret-key')
        expect(forDisk).toEqual({
            ANTHROPIC_BASE_URL: proxy.claudeBaseUrl,
            ANTHROPIC_AUTH_TOKEN: proxy.token,
            ANTHROPIC_API_KEY: '',
            ANTHROPIC_MODEL: 'glm-5.4[1m]',
            CLAUDE_CODE_USE_BEDROCK: '',
        })

        expect(mergeLoopbackNoProxy(undefined)).toBe('127.0.0.1,localhost,::1')
        expect(mergeLoopbackNoProxy('internal.corp,LOCALHOST')).toBe('internal.corp,LOCALHOST,127.0.0.1,::1')
    })
    it('serves the fixed route as pointed at this proxy: a request goes on to the hub\'s entry of the gateway its model is on, with the session token where the key would be', async () => {
        const seen: Array<{ path: string; xApiKey?: string; auth?: string; body: string }> = []
        // A stand-in for the hub's entry.
        const hub = await startUpstream((req, res, body) => {
            seen.push({ path: req.url ?? '', xApiKey: req.headers['x-api-key'] as string | undefined, auth: req.headers.authorization, body })
            res.writeHead(200, { 'content-type': FRAMED })
            res.write(relayHead(200, { 'content-type': 'application/json' }))
            res.write(relayData(body))
            res.write(relayEnd())
            res.end()
        })
        const proxy = await SessionModelProxy.start({})
        proxies.push(proxy)
        const door = proxy.fixedRouteBaseUrl
        expect(door).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/fixed$/)
        const call = (model?: string, token: string = proxy.token) => fetch(`${door}/v1/messages`, {
            method: 'POST',
            // The fixed route's plugin sends its key as x-api-key.
            headers: { 'x-api-key': token, 'content-type': 'application/json' },
            body: JSON.stringify({ model, messages: [] }),
        })

        // Not pointed: the door is not in use.
        expect((await call('glm-5.4')).status).toBe(404)

        proxy.setFixedRoute(new Map([
            ['glm-5.4', { baseUrl: `${hub}/cli/model-call/dsh/src_aaaaaaaa`, apiKey: 'sess-token-0123456789abcdef' }],
            ['claude-x', { baseUrl: `${hub}/cli/model-call/dsh/src_cccccccc`, apiKey: 'sess-token-fedcba9876543210' }],
        ]))
        expect(await (await call('glm-5.4')).json()).toEqual({ model: 'glm-5.4', messages: [] })
        expect(await (await call('claude-x')).json()).toEqual({ model: 'claude-x', messages: [] })
        expect(seen.map((row) => [row.path, row.xApiKey, row.auth])).toEqual([
            ['/cli/model-call/dsh/src_aaaaaaaa/v1/messages', 'sess-token-0123456789abcdef', undefined],
            ['/cli/model-call/dsh/src_cccccccc/v1/messages', 'sess-token-fedcba9876543210', undefined],
        ])

        // A model the pointed route does not list, or a body that names none: refused here, and nothing goes on.
        const unknown = await call('not-listed')
        expect(unknown.status).toBe(404)
        expect(await unknown.json()).toMatchObject({ error: { message: 'The fixed route of this session does not list the model "not-listed"' } })
        expect((await call()).status).toBe(404)
        expect(seen).toHaveLength(2)

        // The door asks for the proxy's token like every other.
        expect((await call('glm-5.4', 'wrong-token')).status).toBe(401)
        expect(seen).toHaveLength(2)

        // Out of use again.
        proxy.setFixedRoute(null)
        expect((await call('glm-5.4')).status).toBe(404)
        expect(seen).toHaveLength(2)
    })

    it('stops what it is fetching for the agent when asked, without closing: the agent\'s connection is cut and the gateway\'s request aborted; nothing else is disturbed', async () => {
        let gatewayAborted = false
        let releases = 0
        const upstreamUrl = await startUpstream((_req, res) => {
            releases += 1
            res.writeHead(200, { 'content-type': 'text/event-stream' })
            res.write('data: {"type":"message_start"}\n\n')
            // The answer never finishes.
            res.on('close', () => { gatewayAborted = true })
        })
        const proxy = await SessionModelProxy.start({
            claude: { baseUrl: upstreamUrl, authEnvName: 'ANTHROPIC_AUTH_TOKEN', apiKey: 'sk-real-secret' },
        })
        proxies.push(proxy)
        const response = await fetch(`${proxy.claudeBaseUrl}/v1/messages`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${proxy.token}` },
            body: JSON.stringify({ model: 'a-model', stream: true }),
        })
        const reader = response.body!.getReader()
        await reader.read()
        await vi.waitFor(() => { expect(releases).toBe(1) })

        // Asked to stop: one request was in flight.
        expect(proxy.abortInFlight()).toBe(1)
        await vi.waitFor(() => { expect(gatewayAborted).toBe(true) })
        // The agent's side is cut rather than ended like a finished answer.
        await expect(reader.read()).rejects.toThrow()
        // Nothing in flight any more: nothing to stop, and the proxy still answers.
        expect(proxy.abortInFlight()).toBe(0)
        expect(response.status).toBe(200)
    })

    it('dynamically routes /cli/model-call/ requests to the active hub entry across failover and failback without touching direct gateways (OPT-10)', async () => {
        const seenPrimary: string[] = []
        const seenFallback: string[] = []
        const seenDirect: string[] = []

        const primaryHub = await startUpstream((req, res) => {
            seenPrimary.push(req.url ?? '')
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ hub: 'primary' }))
        })
        const fallbackHub = await startUpstream((req, res) => {
            seenFallback.push(req.url ?? '')
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ hub: 'fallback' }))
        })
        const directGateway = await startUpstream((req, res) => {
            seenDirect.push(req.url ?? '')
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ hub: 'direct' }))
        })

        let activeEntry = primaryHub
        const proxy = await SessionModelProxy.start({
            claude: {
                baseUrl: `${primaryHub}/cli/model-call/claude/src_aaaaaaaa`,
                authEnvName: 'ANTHROPIC_AUTH_TOKEN',
                apiKey: 'sess-token-1234',
            },
            dshRoutes: [
                {
                    route: 'direct-gw',
                    displayName: 'Direct',
                    api: 'openai-completions',
                    baseUrl: directGateway,
                    apiKeyEnv: 'BERRY_DSH_KEY_direct',
                    apiKey: 'sk-direct',
                    models: [],
                },
            ],
            resolveHubEntry: () => activeEntry,
        })
        proxies.push(proxy)

        // Initially hits primary hub
        const res1 = await fetch(`${proxy.claudeBaseUrl}/v1/messages`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${proxy.token}` },
            body: '{}',
        })
        expect(await res1.json()).toEqual({ hub: 'primary' })

        // Runner fails over to fallback hub -> next call immediately goes to fallback hub!
        activeEntry = fallbackHub
        const res2 = await fetch(`${proxy.claudeBaseUrl}/v1/messages`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${proxy.token}` },
            body: '{}',
        })
        expect(await res2.json()).toEqual({ hub: 'fallback' })

        // Runner recovers back to primary hub -> next call immediately returns to primary!
        activeEntry = primaryHub
        const res3 = await fetch(`${proxy.claudeBaseUrl}/v1/messages`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${proxy.token}` },
            body: '{}',
        })
        expect(await res3.json()).toEqual({ hub: 'primary' })

        // Direct (non-/cli/model-call/) gateway is never rewritten
        const resDirect = await fetch(`${proxy.dshRouteBaseUrl('direct-gw')}/chat/completions`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${proxy.token}` },
            body: '{}',
        })
        expect(await resDirect.json()).toEqual({ hub: 'direct' })

        expect(seenPrimary).toEqual([
            '/cli/model-call/claude/src_aaaaaaaa/v1/messages',
            '/cli/model-call/claude/src_aaaaaaaa/v1/messages',
        ])
        expect(seenFallback).toEqual(['/cli/model-call/claude/src_aaaaaaaa/v1/messages'])
        expect(seenDirect).toEqual(['/chat/completions'])
    })
})

describe('the hub has more than one entry', () => {
    const TOKEN = 'sess-token-0123456789abcdef'
    const servers: Server[] = []
    const proxies: SessionModelProxy[] = []

    afterEach(async () => {
        while (proxies.length > 0) {
            await proxies.pop()!.close()
        }
        while (servers.length > 0) {
            const srv = servers.pop()!
            await new Promise<void>((resolve) => srv.close(() => resolve()))
        }
    })

    /** A port nobody listens on: a connection to it is refused at once. */
    async function refusedPort(): Promise<string> {
        const srv = createServer()
        await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()))
        const { port } = srv.address() as AddressInfo
        await new Promise<void>((resolve) => srv.close(() => resolve()))
        return `http://127.0.0.1:${port}`
    }

    /** A stand-in for the hub's entry that answers with frames and remembers each call exactly as it arrived. */
    async function startEntry(answer: (res: ServerResponse, body: Buffer) => void): Promise<{ url: string; seen: Array<{ method: string; url: string; body: Buffer; auth?: string; type?: string }> }> {
        const seen: Array<{ method: string; url: string; body: Buffer; auth?: string; type?: string }> = []
        const srv = createServer((req, res) => {
            const chunks: Buffer[] = []
            req.on('data', (c: Buffer) => chunks.push(c))
            req.on('end', () => {
                const body = Buffer.concat(chunks)
                seen.push({ method: req.method ?? '', url: req.url ?? '', body, auth: req.headers.authorization, type: req.headers['content-type'] as string | undefined })
                answer(res, body)
            })
        })
        await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()))
        servers.push(srv)
        return { url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, seen }
    }

    const framedOk = (res: ServerResponse, body: Buffer): void => {
        res.writeHead(200, { 'content-type': FRAMED })
        res.write(relayHead(200, { 'content-type': 'application/json' }))
        res.write(relayFrame(MODEL_RELAY_FRAME.DATA, body))
        res.write(relayEnd())
        res.end()
    }

    /** A fetch that notes every address it is asked for, then does the real thing. */
    function notingFetch(): { fetch: typeof globalThis.fetch; asked: string[] } {
        const asked: string[] = []
        const noted = ((input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
            asked.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
            return fetch(input, init)
        }) as typeof globalThis.fetch
        return { fetch: noted, asked }
    }

    const call = (proxy: SessionModelProxy, body: string) => fetch(`${proxy.claudeBaseUrl}/v1/messages?beta=true`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${proxy.token}`, 'content-type': 'application/json', 'anthropic-beta': 'context-1m-2025-08-07' },
        body,
    })

    it('a call to an entry that cannot be connected to goes on to the next entry: the first is set aside for a while, the next call goes straight to the second, and after that while the first is tried again', async () => {
        const dead = await refusedPort()
        const live = await startEntry(framedOk)
        const { fetch: noted, asked } = notingFetch()
        let clock = 1_000_000
        const proxy = await SessionModelProxy.start({
            claude: { baseUrl: `${dead}/cli/model-call/claude/src_aaaaaaaa`, authEnvName: 'ANTHROPIC_AUTH_TOKEN', apiKey: TOKEN },
            hubEntries: [dead, live.url],
            entryHoldDownMs: 60_000,
            now: () => clock,
            fetch: noted,
        })
        proxies.push(proxy)
        // The body: non-ASCII and long enough to be worth a byte-for-byte comparison.
        const body = JSON.stringify({ model: 'made-up-model', messages: [{ role: 'user', content: '字节能一样吗 '.repeat(400) }], stream: true })

        // First call: the first entry refuses the connection, the second answers.
        const first = await call(proxy, body)
        expect(first.status).toBe(200)
        expect(await first.json()).toEqual(JSON.parse(body))
        expect(asked).toEqual([
            `${dead}/cli/model-call/claude/src_aaaaaaaa/v1/messages?beta=true`,
            `${live.url}/cli/model-call/claude/src_aaaaaaaa/v1/messages?beta=true`,
        ])
        // The second entry got the call as the first would have: same path and query, same headers, the session token, and the body to the byte.
        expect(live.seen).toHaveLength(1)
        expect(live.seen[0]).toMatchObject({ method: 'POST', url: '/cli/model-call/claude/src_aaaaaaaa/v1/messages?beta=true', auth: `Bearer ${TOKEN}`, type: 'application/json' })
        expect(Buffer.compare(live.seen[0]!.body, Buffer.from(body, 'utf8'))).toBe(0)
        // The first entry is set aside for the while.
        expect(proxy.entriesSetAsideUntil()).toEqual(new Map([[dead, clock + 60_000]]))

        // The next call, within the while: straight to the second entry.
        clock += 1_000
        expect((await call(proxy, body)).status).toBe(200)
        expect(asked.slice(2)).toEqual([`${live.url}/cli/model-call/claude/src_aaaaaaaa/v1/messages?beta=true`])

        // After the while: the first entry is tried again (and set aside again when it still refuses).
        clock += 60_001
        expect(proxy.entriesSetAsideUntil()).toEqual(new Map())
        expect((await call(proxy, body)).status).toBe(200)
        expect(asked.slice(3)).toEqual([
            `${dead}/cli/model-call/claude/src_aaaaaaaa/v1/messages?beta=true`,
            `${live.url}/cli/model-call/claude/src_aaaaaaaa/v1/messages?beta=true`,
        ])
        expect(proxy.entriesSetAsideUntil()).toEqual(new Map([[dead, clock + 60_000]]))
        expect(live.seen).toHaveLength(3)
        for (const row of live.seen) expect(Buffer.compare(row.body, Buffer.from(body, 'utf8'))).toBe(0)
    })

    it('an entry whose address is the beginning of another\'s is not taken for the one an address was built on', async () => {
        const asked: string[] = []
        const fake = (async (input: Parameters<typeof globalThis.fetch>[0]) => {
            const url = String(input)
            asked.push(url)
            if (url.startsWith('https://hub.example.com:8443/')) throw Object.assign(new Error('connect failed'), { code: 'ECONNREFUSED' })
            return new Response('{"from":"first"}', { status: 200, headers: { 'content-type': 'application/json' } })
        }) as typeof globalThis.fetch
        const proxy = await SessionModelProxy.start({
            claude: { baseUrl: 'https://hub.example.com:8443/cli/model-call/claude/src_aaaaaaaa', authEnvName: 'ANTHROPIC_AUTH_TOKEN', apiKey: TOKEN },
            hubEntries: ['https://hub.example.com', 'https://hub.example.com:8443'],
            fetch: fake,
        })
        proxies.push(proxy)

        const res = await call(proxy, '{}')
        expect(res.status).toBe(200)
        expect(await res.json()).toEqual({ from: 'first' })
        // Built on the second entry: the first is tried next, with the entry exchanged and nothing else changed.
        expect(asked).toEqual([
            'https://hub.example.com:8443/cli/model-call/claude/src_aaaaaaaa/v1/messages?beta=true',
            'https://hub.example.com/cli/model-call/claude/src_aaaaaaaa/v1/messages?beta=true',
        ])
    })

    it('an entry that answers — even with an error status — is not left for another', async () => {
        const failing = await startEntry((res) => { res.writeHead(500, { 'content-type': 'application/json' }); res.end('{"error":"overloaded"}') })
        const other = await startEntry(framedOk)
        const { fetch: noted, asked } = notingFetch()
        const proxy = await SessionModelProxy.start({
            claude: { baseUrl: `${failing.url}/cli/model-call/claude/src_aaaaaaaa`, authEnvName: 'ANTHROPIC_AUTH_TOKEN', apiKey: TOKEN },
            hubEntries: [failing.url, other.url],
            fetch: noted,
        })
        proxies.push(proxy)

        // The agent gets the entry's own answer; nothing is set aside and the other entry is never asked.
        const res = await call(proxy, '{}')
        expect(res.status).toBe(500)
        expect(await res.text()).toBe('{"error":"overloaded"}')
        expect(asked).toEqual([`${failing.url}/cli/model-call/claude/src_aaaaaaaa/v1/messages?beta=true`])
        expect(proxy.entriesSetAsideUntil()).toEqual(new Map())
        expect(other.seen).toEqual([])
    })

    it('a failure the hub frames before any answer began is an answer too: the other entry is not asked', async () => {
        const failing = await startEntry((res) => { res.writeHead(200, { 'content-type': FRAMED }); res.end(relayFailure("the machine holding this gateway's key went away")) })
        const other = await startEntry(framedOk)
        const { fetch: noted, asked } = notingFetch()
        const proxy = await SessionModelProxy.start({
            claude: { baseUrl: `${failing.url}/cli/model-call/claude/src_aaaaaaaa`, authEnvName: 'ANTHROPIC_AUTH_TOKEN', apiKey: TOKEN },
            hubEntries: [failing.url, other.url],
            fetch: noted,
        })
        proxies.push(proxy)

        const res = await call(proxy, '{}')
        expect(res.status).toBe(502)
        expect(asked).toHaveLength(1)
        expect(other.seen).toEqual([])
        expect(proxy.entriesSetAsideUntil()).toEqual(new Map())
    })

    it('when every entry refuses and the hold is off, the call fails at once, and every entry is set aside', async () => {
        const deadA = await refusedPort()
        const deadB = await refusedPort()
        const { fetch: noted, asked } = notingFetch()
        const proxy = await SessionModelProxy.start({
            claude: { baseUrl: `${deadA}/cli/model-call/claude/src_aaaaaaaa`, authEnvName: 'ANTHROPIC_AUTH_TOKEN', apiKey: TOKEN },
            hubEntries: [deadA, deadB],
            upstreamWaitMs: 0,
            fetch: noted,
        })
        proxies.push(proxy)

        const res = await call(proxy, '{}')
        expect(res.status).toBe(502)
        expect(res.headers.get('x-berry-session-proxy')).toBe('upstream-failed')
        expect((await res.json() as { error: { message: string } }).error.message).toBe('Upstream model gateway request failed')
        expect(asked).toHaveLength(2)
        expect([...proxy.entriesSetAsideUntil().keys()].sort()).toEqual([deadA, deadB].sort())
        // The next call within the while tries them all again (nothing else is left) and fails the same way.
        const again = await call(proxy, '{}')
        expect(again.status).toBe(502)
        expect(asked).toHaveLength(4)
    })

    it('a dsh route and the fixed route go on to the next entry the same way', async () => {
        const dead = await refusedPort()
        const live = await startEntry(framedOk)
        const { fetch: noted, asked } = notingFetch()
        const proxy = await SessionModelProxy.start({
            dshRoutes: [{ route: 'berry-11111111', displayName: 'Elsewhere', baseUrl: `${dead}/cli/model-call/dsh/src_bbbbbbbb`, apiKeyEnv: 'BERRY_DSH_KEY_11111111', apiKey: TOKEN, models: [{ id: 'm1' }] }],
            hubEntries: [dead, live.url],
            fetch: noted,
        })
        proxies.push(proxy)
        proxy.setFixedRoute(new Map([['made-up-model', { baseUrl: `${dead}/cli/model-call/dsh/src_cccccccc`, apiKey: TOKEN }]]))

        const [route] = proxy.dshProxyRoutes([{ route: 'berry-11111111', displayName: 'Elsewhere', baseUrl: `${dead}/cli/model-call/dsh/src_bbbbbbbb`, apiKeyEnv: 'BERRY_DSH_KEY_11111111', apiKey: TOKEN, models: [{ id: 'm1' }] }])
        const dsh = await fetch(`${route.baseUrl}/v1/messages`, { method: 'POST', headers: { 'x-api-key': route.apiKey }, body: '{"model":"m1"}' })
        expect(dsh.status).toBe(200)
        expect(live.seen.map((row) => row.url)).toEqual(['/cli/model-call/dsh/src_bbbbbbbb/v1/messages'])
        // The fixed route: its address is the dead entry's, so the second entry is asked for it too.
        const fixed = await fetch(`${proxy.fixedRouteBaseUrl}/v1/messages`, { method: 'POST', headers: { 'x-api-key': proxy.token }, body: '{"model":"made-up-model","messages":[]}' })
        expect(fixed.status).toBe(200)
        expect(live.seen.map((row) => row.url)).toEqual(['/cli/model-call/dsh/src_bbbbbbbb/v1/messages', '/cli/model-call/dsh/src_cccccccc/v1/messages'])
        expect(asked[asked.length - 1]).toBe(`${live.url}/cli/model-call/dsh/src_cccccccc/v1/messages`)
    })

    it('with the one entry it was started with, the ladder is that one entry: it is asked once per try, however it fails', async () => {
        const dead = await refusedPort()
        const other = await startEntry(framedOk)
        for (const hubEntries of [undefined, [dead]]) {
            const { fetch: noted, asked } = notingFetch()
            const proxy = await SessionModelProxy.start({
                claude: { baseUrl: `${dead}/cli/model-call/claude/src_aaaaaaaa`, authEnvName: 'ANTHROPIC_AUTH_TOKEN', apiKey: TOKEN },
                hubEntries,
                upstreamWaitMs: 0,
                fetch: noted,
            })
            proxies.push(proxy)
            const res = await call(proxy, '{}')
            expect(res.status).toBe(502)
            expect(asked).toEqual([`${dead}/cli/model-call/claude/src_aaaaaaaa/v1/messages?beta=true`])
            expect(proxy.entriesSetAsideUntil()).toEqual(new Map())
        }
        // An address that is not one of the entries (a gateway this machine holds the key for) is asked once per try, whatever the table.
        const { fetch: noted, asked } = notingFetch()
        const gw = await refusedPort()
        const proxy = await SessionModelProxy.start({
            claude: { baseUrl: `${gw}/v1`, authEnvName: 'ANTHROPIC_AUTH_TOKEN', apiKey: 'sk-own-key' },
            hubEntries: [dead, other.url],
            upstreamWaitMs: 0,
            fetch: noted,
        })
        proxies.push(proxy)
        expect((await call(proxy, '{}')).status).toBe(502)
        expect(asked).toEqual([`${gw}/v1/v1/messages?beta=true`])
        expect(proxy.entriesSetAsideUntil()).toEqual(new Map())
        expect(other.seen).toEqual([])
    })

    it('the table comes from the variable the runner hands over: hub addresses only, trimmed, without their trailing slashes or repeats', () => {
        expect(BERRY_HUB_ENTRIES_ENV).toBe('BERRY_HUB_ENTRIES')
        expect(hubEntriesFromEnv({})).toBeUndefined()
        expect(hubEntriesFromEnv({ [BERRY_HUB_ENTRIES_ENV]: '' })).toBeUndefined()
        expect(hubEntriesFromEnv({ [BERRY_HUB_ENTRIES_ENV]: 'not json' })).toBeUndefined()
        expect(hubEntriesFromEnv({ [BERRY_HUB_ENTRIES_ENV]: '{"a":1}' })).toBeUndefined()
        expect(hubEntriesFromEnv({ [BERRY_HUB_ENTRIES_ENV]: JSON.stringify(['https://a.example.com', 7]) })).toBeUndefined()
        expect(hubEntriesFromEnv({ [BERRY_HUB_ENTRIES_ENV]: JSON.stringify(['  https://a.example.com/ ', 'https://b.example.com//', 'https://a.example.com']) }))
            .toEqual(['https://a.example.com', 'https://b.example.com'])
        expect(hubEntriesFromEnv({ [BERRY_HUB_ENTRIES_ENV]: JSON.stringify(['https://a.example.com']) })).toEqual(['https://a.example.com'])
        // Read once: the table is not left in the environment for grandchildren (the hub's entry itself stays: later plans are resolved against it).
        const env: NodeJS.ProcessEnv = { [BERRY_HUB_ENTRIES_ENV]: JSON.stringify(['https://a.example.com', 'https://b.example.com']), BERRY_HUB_ENTRY: 'https://a.example.com' }
        expect(hubEntriesFromEnv(env)).toEqual(['https://a.example.com', 'https://b.example.com'])
        expect(BERRY_HUB_ENTRIES_ENV in env).toBe(false)
        expect(env.BERRY_HUB_ENTRY).toBe('https://a.example.com')
        expect(hubEntriesFromEnv({ [BERRY_HUB_ENTRIES_ENV]: JSON.stringify(Array.from({ length: 40 }, (_, i) => `https://h${i}.example.com`)) })).toBeUndefined()
    })

    // The line down: no entry can be connected to. That is not the gateway's answer, so the request is held and the
    // entries tried again, for a while that has an end (2026-12-22: a dropped line failed a running turn in seconds).
    describe('and none can be connected to', () => {
        const PATH = '/cli/model-call/claude/src_aaaaaaaa/v1/messages?beta=true'
        const on = (entry: string) => ({ baseUrl: `${entry}/cli/model-call/claude/src_aaaaaaaa`, authEnvName: 'ANTHROPIC_AUTH_TOKEN' as const, apiKey: TOKEN })

        /**
         * A fetch that stands in for the line. While it is down every address is refused, as a dropped line refuses
         * them (the error Bun and Node hand on for a connection that never opened); each address asked is noted, and
         * once the line is back it does the real thing.
         */
        function line(onAsked?: () => void): { fetch: typeof globalThis.fetch; asked: string[]; back(): void } {
            const asked: string[] = []
            const state = { down: true }
            const standing = (async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
                const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
                asked.push(url)
                onAsked?.()
                if (state.down) throw Object.assign(new TypeError('fetch failed'), { code: 'ECONNREFUSED' })
                return fetch(input, init)
            }) as typeof globalThis.fetch
            return { fetch: standing, asked, back: () => { state.down = false } }
        }

        it('the request is held and the entries tried again, and goes on whole once an entry answers: the body to the byte, exactly once', async () => {
            const a = await startEntry(framedOk)
            const b = await startEntry(framedOk)
            const wire = line()
            const proxy = await SessionModelProxy.start({ claude: on(a.url), hubEntries: [a.url, b.url], upstreamRetryDelaysMs: [5, 5, 5], fetch: wire.fetch })
            proxies.push(proxy)
            // The body: non-ASCII and long enough to be worth a byte-for-byte comparison.
            const body = JSON.stringify({ model: 'made-up-model', messages: [{ role: 'user', content: '字节能一样吗 '.repeat(400) }], stream: true })

            const pending = call(proxy, body)
            // Each try asks both entries in order, and goes on trying: while nothing answers, none is left out.
            await vi.waitFor(() => expect(wire.asked.length).toBeGreaterThanOrEqual(6))
            expect(wire.asked.slice(0, 4)).toEqual([`${a.url}${PATH}`, `${b.url}${PATH}`, `${a.url}${PATH}`, `${b.url}${PATH}`])
            expect(a.seen).toEqual([])
            expect(b.seen).toEqual([])

            wire.back()
            const res = await pending
            expect(res.status).toBe(200)
            expect(await res.json()).toEqual(JSON.parse(body))
            // The line is back: the first entry of that try answered, and it is the only one that ever saw the request.
            expect(wire.asked.at(-1)).toBe(`${a.url}${PATH}`)
            expect(a.seen).toHaveLength(1)
            expect(Buffer.compare(a.seen[0]!.body, Buffer.from(body, 'utf8'))).toBe(0)
            expect(b.seen).toEqual([])
        })

        it('the hold has an end: with nothing answering until it passes, the call fails as it would have at once, and nothing is asked after it', async () => {
            // The clock moves only when an address is asked, so where the hold ends is exact: two more tries, then no more.
            let clock = 1_000_000
            const wire = line(() => { clock += 25 })
            const proxy = await SessionModelProxy.start({
                claude: on('http://a.example.com'), hubEntries: ['http://a.example.com', 'http://b.example.com'],
                upstreamWaitMs: 60, upstreamRetryDelaysMs: [10, 10, 10], now: () => clock, fetch: wire.fetch,
            })
            proxies.push(proxy)

            const res = await call(proxy, '{}')
            expect(res.status).toBe(502)
            // The proxy's own answer, saying what happened and nothing of the key.
            expect(res.headers.get('x-berry-session-proxy')).toBe('upstream-failed')
            const text = await res.text()
            expect(text).not.toContain(TOKEN)
            expect((JSON.parse(text) as { error: { message: string } }).error.message).toBe('Upstream model gateway request failed')
            expect(wire.asked).toEqual([
                `http://a.example.com${PATH}`, `http://b.example.com${PATH}`,
                `http://a.example.com${PATH}`, `http://b.example.com${PATH}`,
                `http://a.example.com${PATH}`, `http://b.example.com${PATH}`,
            ])
            expect(proxy.abortInFlight()).toBe(0)
        })

        it('a cancelled turn is not held: the wrapper saying so ends the hold at once, and nothing is asked again', async () => {
            const wire = line()
            // One entry, no table: the hold is not a matter of how many entries there are.
            const proxy = await SessionModelProxy.start({ claude: on('http://a.example.com'), upstreamRetryDelaysMs: [20, 20, 20], fetch: wire.fetch })
            proxies.push(proxy)

            const pending = call(proxy, '{}')
            await vi.waitFor(() => expect(wire.asked.length).toBeGreaterThanOrEqual(2))
            expect(proxy.abortInFlight()).toBe(1)
            await expect(pending).rejects.toThrow()
            const askedWhenStopped = wire.asked.length
            await new Promise<void>((resolve) => setTimeout(resolve, 80))
            expect(wire.asked).toHaveLength(askedWhenStopped)
            expect(proxy.abortInFlight()).toBe(0)
        })

        it('an error status is an answer: the call is not held, and nothing is tried again', async () => {
            const failing = await startEntry((res) => { res.writeHead(500, { 'content-type': 'application/json' }); res.end('{"error":"overloaded"}') })
            const { fetch: noted, asked } = notingFetch()
            const proxy = await SessionModelProxy.start({ claude: on(failing.url), hubEntries: [failing.url], fetch: noted })
            proxies.push(proxy)

            const res = await call(proxy, '{}')
            expect(res.status).toBe(500)
            expect(await res.text()).toBe('{"error":"overloaded"}')
            expect(asked).toHaveLength(1)
            expect(failing.seen).toHaveLength(1)
            expect(proxy.entriesSetAsideUntil()).toEqual(new Map())
        })

        it('an answer that breaks after it began is not asked for again: the agent\'s connection breaks, and it is never given a second answer', async () => {
            const cutting = await startEntry((res) => {
                res.writeHead(200, { 'content-type': FRAMED })
                res.write(relayHead(200, { 'content-type': 'text/event-stream' }))
                res.write(relayData('event: message_start\n'))
                // The line drops mid-answer: no END frame.
                setTimeout(() => res.destroy(), 15)
            })
            const { fetch: noted, asked } = notingFetch()
            const proxy = await SessionModelProxy.start({ claude: on(cutting.url), hubEntries: [cutting.url], fetch: noted })
            proxies.push(proxy)

            const res = await call(proxy, '{}')
            expect(res.status).toBe(200)
            await expect(res.text()).rejects.toThrow()
            expect(asked).toHaveLength(1)
            expect(cutting.seen).toHaveLength(1)
        })

        it('the variable is read when the proxy starts: with it at 0, a refused upstream fails at once', async () => {
            const dead = await refusedPort()
            const previous = process.env[BERRY_SESSION_PROXY_UPSTREAM_WAIT_MS_ENV]
            process.env[BERRY_SESSION_PROXY_UPSTREAM_WAIT_MS_ENV] = '0'
            try {
                const proxy = await SessionModelProxy.start({ claude: on(dead) })
                proxies.push(proxy)
                expect((await call(proxy, '{}')).status).toBe(502)
            } finally {
                if (previous === undefined) delete process.env[BERRY_SESSION_PROXY_UPSTREAM_WAIT_MS_ENV]
                else process.env[BERRY_SESSION_PROXY_UPSTREAM_WAIT_MS_ENV] = previous
            }
        })

        it('the hold is five minutes by default, and its delays are named', () => {
            expect(DEFAULT_UPSTREAM_WAIT_MS).toBe(5 * 60_000)
            expect(resolveUpstreamWaitMs(undefined)).toBe(DEFAULT_UPSTREAM_WAIT_MS)
            expect(resolveUpstreamWaitMs('')).toBe(DEFAULT_UPSTREAM_WAIT_MS)
            expect(resolveUpstreamWaitMs(' 0 ')).toBe(0)
            expect(resolveUpstreamWaitMs('90000')).toBe(90_000)
            for (const raw of ['-1', '1.5', 'five', '99999999999999999999']) expect(resolveUpstreamWaitMs(raw)).toBe(DEFAULT_UPSTREAM_WAIT_MS)
            expect(upstreamRetryDelayMs(0)).toBe(1_000)
            expect(upstreamRetryDelayMs(1)).toBe(1_000)
            expect(upstreamRetryDelayMs(6)).toBe(30_000)
            expect(upstreamRetryDelayMs(50)).toBe(30_000)
            expect(upstreamRetryDelayMs(3, [5, 7])).toBe(7)
            expect(upstreamRetryDelayMs(1, [])).toBe(0)
        })
    })
})

describe('the hub has more than one entry, and the runner moves', () => {
    // Where two sides of one merge meet. The runner publishes the entry it is on (the runner's own manager,
    // `active-hub-entry.json`; `resolveHubEntry` stands in for it here), and the session holds the table of
    // the entries it may use. The entry the runner is on goes first; the rest of the table follows it when
    // that one cannot be connected to; an entry the session was not given is not followed.
    const TOKEN = 'sess-token-0123456789abcdef'
    const servers: Server[] = []
    const proxies: SessionModelProxy[] = []

    afterEach(async () => {
        while (proxies.length > 0) {
            await proxies.pop()!.close()
        }
        while (servers.length > 0) {
            const srv = servers.pop()!
            await new Promise<void>((resolve) => srv.close(() => resolve()))
        }
        resetSharedHubEntryManagerForTests()
    })

    /** A port nobody listens on: a connection to it is refused at once. */
    async function refusedPort(): Promise<string> {
        const srv = createServer()
        await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()))
        const { port } = srv.address() as AddressInfo
        await new Promise<void>((resolve) => srv.close(() => resolve()))
        return `http://127.0.0.1:${port}`
    }

    /** A stand-in for the hub's entry that answers with frames and remembers each call's path. */
    async function startEntry(): Promise<{ url: string; seen: string[] }> {
        const seen: string[] = []
        const srv = createServer((req, res) => {
            req.on('data', () => {})
            req.on('end', () => {
                seen.push(req.url ?? '')
                res.writeHead(200, { 'content-type': FRAMED })
                res.write(relayHead(200, { 'content-type': 'application/json' }))
                res.write(relayData(req.url ?? ''))
                res.write(relayEnd())
                res.end()
            })
        })
        await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()))
        servers.push(srv)
        return { url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, seen }
    }

    const PATH = '/cli/model-call/claude/src_aaaaaaaa/v1/messages?beta=true'
    const claudeOn = (entry: string) => ({ baseUrl: `${entry}/cli/model-call/claude/src_aaaaaaaa`, authEnvName: 'ANTHROPIC_AUTH_TOKEN' as const, apiKey: TOKEN })
    const call = (proxy: SessionModelProxy) => fetch(`${proxy.claudeBaseUrl}/v1/messages?beta=true`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${proxy.token}`, 'content-type': 'application/json' },
        body: '{}',
    })

    it('the entry the runner is on goes first — though the address was built on another one — and the rest of the table follows it', async () => {
        const builtOn = await startEntry()
        const runnerIsOn = await startEntry()
        const proxy = await SessionModelProxy.start({
            claude: claudeOn(builtOn.url),
            hubEntries: [builtOn.url, runnerIsOn.url],
            resolveHubEntry: () => runnerIsOn.url,
        })
        proxies.push(proxy)
        expect((await call(proxy)).status).toBe(200)
        expect(runnerIsOn.seen).toEqual([PATH])
        expect(builtOn.seen).toEqual([])
    })

    it('when the entry the runner is on cannot be connected to, the call goes on to the rest of the table, and that entry is set aside', async () => {
        const live = await startEntry()
        const dead = await refusedPort()
        const proxy = await SessionModelProxy.start({
            claude: claudeOn(live.url),
            hubEntries: [live.url, dead],
            resolveHubEntry: () => dead,
        })
        proxies.push(proxy)
        expect((await call(proxy)).status).toBe(200)
        expect(live.seen).toEqual([PATH])
        expect([...proxy.entriesSetAsideUntil().keys()]).toEqual([dead])
    })

    it('an entry the runner is on that the session was not given is not followed: the address as built stands, and the table is tried from it', async () => {
        const live = await startEntry()
        const dead = await refusedPort()
        const proxy = await SessionModelProxy.start({
            claude: claudeOn(live.url),
            hubEntries: [live.url, dead],
            resolveHubEntry: () => 'https://elsewhere.example.com',
        })
        proxies.push(proxy)
        expect((await call(proxy)).status).toBe(200)
        expect(live.seen).toEqual([PATH])
        expect(proxy.entriesSetAsideUntil()).toEqual(new Map())
    })

    it('without a table, the entry the runner is on is followed within the entries this process knows of the hub — and not out of them', async () => {
        const first = await startEntry()
        const second = await startEntry()
        // What this process knows of the hub: these two entries; the runner is on the first, and moves to the second.
        setSharedHubEntryManager(new HubEntryManager({ primaryUrl: first.url, fallbackUrlsEnv: second.url, enablePrimaryProbe: false, stateFilePath: null }))
        const previous = process.env.BERRY_HUB_ENTRY
        process.env.BERRY_HUB_ENTRY = first.url
        try {
            const proxy = await SessionModelProxy.start({ claude: claudeOn(first.url) })
            proxies.push(proxy)
            expect(getSharedHubEntryManager().selectEntry(second.url, 'external-sync')).toBe(true)
            expect((await call(proxy)).status).toBe(200)
            expect(second.seen).toEqual([PATH])
            expect(first.seen).toEqual([])

            // An address built on an entry nothing here knows (a gateway reached as if it were the hub's) is sent as it is: refused, not moved.
            const strayEntry = await refusedPort()
            process.env.BERRY_HUB_ENTRY = strayEntry
            const stray = await SessionModelProxy.start({ claude: claudeOn(strayEntry), upstreamWaitMs: 0 })
            proxies.push(stray)
            expect((await call(stray)).status).toBe(502)
            expect(second.seen).toEqual([PATH])
        } finally {
            if (previous === undefined) delete process.env.BERRY_HUB_ENTRY
            else process.env.BERRY_HUB_ENTRY = previous
        }
    })

    it('a call the agent gives up on while an entry is being tried is not carried on to the next entry, and nothing is set aside', async () => {
        const asked: string[] = []
        const hanging = (async (_input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
            asked.push(String(_input))
            await new Promise<void>((_resolve, reject) => {
                init?.signal?.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')), { once: true })
            })
            return new Response('{}')
        }) as typeof globalThis.fetch
        const proxy = await SessionModelProxy.start({
            claude: claudeOn('https://hub.example.com'),
            hubEntries: ['https://hub.example.com', 'https://hub2.example.com'],
            fetch: hanging,
        })
        proxies.push(proxy)
        const pending = call(proxy)
        await vi.waitFor(() => { expect(asked).toHaveLength(1) })
        expect(proxy.abortInFlight()).toBe(1)
        await expect(pending).rejects.toThrow()
        // One entry was asked; the agent's giving up is not that entry's doing.
        expect(asked).toEqual([`https://hub.example.com${PATH}`])
        expect(proxy.entriesSetAsideUntil()).toEqual(new Map())
        expect(proxy.abortInFlight()).toBe(0)
    })
})

describe('SessionModelProxy: zero-RTT zstd capability negotiation & request compression (R3-07)', () => {
    const servers: Server[] = []
    const proxies: SessionModelProxy[] = []

    afterEach(async () => {
        while (proxies.length > 0) await proxies.pop()!.close()
        while (servers.length > 0) {
            const srv = servers.pop()!
            await new Promise<void>((resolve) => srv.close(() => resolve()))
        }
    })

    async function startRawUpstream(handler: (req: IncomingMessage, res: ServerResponse, body: Buffer) => void): Promise<string> {
        const srv = createServer((req, res) => {
            const chunks: Buffer[] = []
            req.on('data', (c: Buffer) => chunks.push(c))
            req.on('end', () => handler(req, res, Buffer.concat(chunks)))
        })
        await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()))
        servers.push(srv)
        const addr = srv.address() as AddressInfo
        return `http://127.0.0.1:${addr.port}`
    }

    it('sends plaintext on first request, caches X-Berry-Relay-Caps, compresses >= 4 KiB requests with model header, decodes DATA_ZSTD, and respects TTL + downgrade', async () => {
        let now = 1_000_000
        let advertiseCaps: string | null = 'req-zstd,down-zstd'
        const seen: Array<{ headers: IncomingMessage['headers']; body: Buffer }> = []
        const hub = await startRawUpstream((req, res, body) => {
            seen.push({ headers: req.headers, body })
            const resHeaders: Record<string, string> = { 'content-type': FRAMED, 'cache-control': 'no-cache' }
            if (advertiseCaps !== null) resHeaders[MODEL_RELAY_CAPS_HEADER] = advertiseCaps
            res.writeHead(200, resHeaders)
            res.write(relayHead(200, { 'content-type': 'text/event-stream' }))
            const answerText = 'data: ' + 'hello-relay-zstd '.repeat(120) + '\n\n'
            if (req.headers[MODEL_RELAY_ACCEPT_ENCODING_HEADER] === 'zstd') {
                const compressed = zstdCompressRelay(new TextEncoder().encode(answerText), 1)!
                res.write(relayFrame(MODEL_RELAY_FRAME.DATA_ZSTD, compressed))
            } else {
                res.write(relayData(answerText))
            }
            res.write(relayEnd())
            res.end()
        })

        const proxy = await SessionModelProxy.start({
            claude: { baseUrl: `${hub}/cli/model-call/claude/src_aaaaaaaa`, authEnvName: 'ANTHROPIC_AUTH_TOKEN', apiKey: 'sess-tok-1234567890' },
            now: () => now,
        })
        proxies.push(proxy)

        const bigPayload = JSON.stringify({ model: 'claude-sonnet-4-6', messages: [{ role: 'user', content: 'prompt-text '.repeat(600) }] })
        expect(Buffer.byteLength(bigPayload)).toBeGreaterThan(4096)

        // 1) First request: no cached caps -> plaintext, no zstd headers.
        const r1 = await fetch(`${proxy.claudeBaseUrl}/v1/messages`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${proxy.token}`, 'content-type': 'application/json' },
            body: bigPayload,
        })
        expect(r1.status).toBe(200)
        expect(r1.headers.get(MODEL_RELAY_CAPS_HEADER)).toBeNull()
        expect(await r1.text()).toContain('hello-relay-zstd')
        expect(seen[0]!.headers[MODEL_RELAY_BODY_ENCODING_HEADER]).toBeUndefined()
        expect(seen[0]!.headers[MODEL_RELAY_ACCEPT_ENCODING_HEADER]).toBeUndefined()
        expect(seen[0]!.body.toString('utf8')).toBe(bigPayload)

        // 2) Second request >= 4 KiB: cached caps -> zstd compressed + raw-bytes + model + accept-encoding + DATA_ZSTD decoded!
        const r2 = await fetch(`${proxy.claudeBaseUrl}/v1/messages`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${proxy.token}`, 'content-type': 'application/json' },
            body: bigPayload,
        })
        expect(r2.status).toBe(200)
        expect(await r2.text()).toBe('data: ' + 'hello-relay-zstd '.repeat(120) + '\n\n')
        expect(seen[1]!.headers[MODEL_RELAY_BODY_ENCODING_HEADER]).toBe('zstd')
        expect(seen[1]!.headers[MODEL_RELAY_RAW_BYTES_HEADER]).toBe(String(Buffer.byteLength(bigPayload)))
        expect(seen[1]!.headers[MODEL_RELAY_MODEL_HEADER]).toBe('claude-sonnet-4-6')
        expect(seen[1]!.headers[MODEL_RELAY_ACCEPT_ENCODING_HEADER]).toBe('zstd')
        expect(seen[1]!.body.byteLength).toBeLessThan(Buffer.byteLength(bigPayload))
        expect(new TextDecoder().decode(safeZstdDecompressRelay(seen[1]!.body))).toBe(bigPayload)

        // 3) Small request < 4 KiB: NOT compressed, but still advertises accept-encoding: zstd.
        const smallPayload = JSON.stringify({ model: 'claude-sonnet-4-6', messages: [{ role: 'user', content: 'hi' }] })
        const r3 = await fetch(`${proxy.claudeBaseUrl}/v1/messages`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${proxy.token}`, 'content-type': 'application/json' },
            body: smallPayload,
        })
        expect(r3.status).toBe(200)
        await r3.text()
        expect(seen[2]!.headers[MODEL_RELAY_BODY_ENCODING_HEADER]).toBeUndefined()
        expect(seen[2]!.headers[MODEL_RELAY_ACCEPT_ENCODING_HEADER]).toBe('zstd')
        expect(seen[2]!.body.toString('utf8')).toBe(smallPayload)

        // 4) Incompressible request >= 4 KiB: compressed >= raw, so sent uncompressed without body-encoding header.
        const incompressible = randomBytes(5000)
        const r4 = await fetch(`${proxy.claudeBaseUrl}/v1/messages`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${proxy.token}`, 'content-type': 'application/octet-stream' },
            body: incompressible,
        })
        expect(r4.status).toBe(200)
        await r4.text()
        expect(seen[3]!.headers[MODEL_RELAY_BODY_ENCODING_HEADER]).toBeUndefined()
        expect(Buffer.compare(seen[3]!.body, incompressible)).toBe(0)

        // 5) Downgrade: Hub stops advertising X-Berry-Relay-Caps -> cache cleared immediately on framed response.
        advertiseCaps = null
        const r5 = await fetch(`${proxy.claudeBaseUrl}/v1/messages`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${proxy.token}`, 'content-type': 'application/json' },
            body: smallPayload,
        })
        expect(r5.status).toBe(200)
        await r5.text()
        const r6 = await fetch(`${proxy.claudeBaseUrl}/v1/messages`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${proxy.token}`, 'content-type': 'application/json' },
            body: bigPayload,
        })
        expect(r6.status).toBe(200)
        await r6.text()
        expect(seen[5]!.headers[MODEL_RELAY_BODY_ENCODING_HEADER]).toBeUndefined()
        expect(seen[5]!.headers[MODEL_RELAY_ACCEPT_ENCODING_HEADER]).toBeUndefined()

        // 6) Re-enable caps, populate cache, then expire TTL (10 minutes) -> falls back to plaintext.
        advertiseCaps = 'req-zstd,down-zstd'
        await (await fetch(`${proxy.claudeBaseUrl}/v1/messages`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${proxy.token}`, 'content-type': 'application/json' },
            body: smallPayload,
        })).text()
        now += RELAY_CAPS_TTL_MS + 1
        await (await fetch(`${proxy.claudeBaseUrl}/v1/messages`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${proxy.token}`, 'content-type': 'application/json' },
            body: bigPayload,
        })).text()
        expect(seen[7]!.headers[MODEL_RELAY_BODY_ENCODING_HEADER]).toBeUndefined()
        expect(seen[7]!.headers[MODEL_RELAY_ACCEPT_ENCODING_HEADER]).toBeUndefined()
    })

    it('never compresses or sends x-berry-relay-* headers to direct non-relay gateways and strips spoofed client headers', async () => {
        const seen: Array<{ headers: IncomingMessage['headers']; body: Buffer }> = []
        const directGw = await startRawUpstream((req, res, body) => {
            seen.push({ headers: req.headers, body })
            res.writeHead(200, { 'content-type': 'application/json', [MODEL_RELAY_CAPS_HEADER]: 'req-zstd,down-zstd' })
            res.end(JSON.stringify({ ok: true }))
        })
        const proxy = await SessionModelProxy.start({
            claude: { baseUrl: directGw, authEnvName: 'ANTHROPIC_API_KEY', apiKey: 'sk-direct-real' },
        })
        proxies.push(proxy)

        const bigPayload = JSON.stringify({ model: 'm1', text: 'repeat '.repeat(1000) })
        for (let i = 0; i < 2; i += 1) {
            const res = await fetch(`${proxy.claudeBaseUrl}/v1/messages`, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${proxy.token}`,
                    'content-type': 'application/json',
                    [MODEL_RELAY_BODY_ENCODING_HEADER]: 'zstd',
                },
                body: bigPayload,
            })
            expect(res.status).toBe(200)
            expect(res.headers.get(MODEL_RELAY_CAPS_HEADER)).toBeNull()
            await res.text()
        }
        expect(seen[0]!.headers[MODEL_RELAY_BODY_ENCODING_HEADER]).toBeUndefined()
        expect(seen[1]!.headers[MODEL_RELAY_BODY_ENCODING_HEADER]).toBeUndefined()
        expect(seen[1]!.headers[MODEL_RELAY_ACCEPT_ENCODING_HEADER]).toBeUndefined()
        expect(seen[1]!.body.toString('utf8')).toBe(bigPayload)
    })
})
