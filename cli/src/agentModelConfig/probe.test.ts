import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ProbeModelSourcesResponseSchema } from '@berry/protocol/modelCatalog'
import { DSH_BASE_DUMP, fakeDsh } from '@/test/fakeDsh'
import { MachineKeyStore, type HeldKey } from '@/modelRelay/machineKeys'
import { probeModelSources } from './probe'

type RouteHandler = (req: IncomingMessage, res: ServerResponse, body: string) => void | Promise<void>

/** A key store that already knows what the machine holds: what `MachineKeyStore.held()` would answer, without reading anything. */
const holding = (...held: HeldKey[]): MachineKeyStore => ({ held: async () => held }) as unknown as MachineKeyStore

/** Claude Code's key for a gateway (it always speaks the Anthropic protocol to it). */
const claudeKey = (baseUrl: string, value: string): HeldKey => ({ agent: 'claude', protocol: 'anthropic-messages', baseUrl, value })
/** dsh's key for a gateway, under the protocol it speaks there. */
const dshKey = (baseUrl: string, value: string, protocol: HeldKey['protocol'] = 'anthropic-messages'): HeldKey => ({ agent: 'dsh', protocol, baseUrl, value })

describe('probeModelSources', () => {
    const servers: Server[] = []
    const dirs: string[] = []

    async function startServer(handler: RouteHandler): Promise<{ url: string; server: Server }> {
        const server = createServer((req, res) => {
            const chunks: Buffer[] = []
            req.on('data', (chunk: Buffer) => chunks.push(chunk))
            req.on('end', () => {
                const body = Buffer.concat(chunks).toString('utf8')
                void Promise.resolve(handler(req, res, body))
            })
        })
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
        servers.push(server)
        const port = (server.address() as AddressInfo).port
        return { url: `http://127.0.0.1:${port}`, server }
    }

    const url0 = (server: Server) => `http://127.0.0.1:${(server.address() as AddressInfo).port}`

    afterEach(async () => {
        while (servers.length > 0) {
            const server = servers.pop()!
            await new Promise<void>((resolve) => server.close(() => resolve()))
        }
        while (dirs.length > 0) {
            rmSync(dirs.pop()!, { recursive: true, force: true })
        }
    })

    it('probes /v1/models with both auth headers of the Anthropic protocol, lists models, and skips the agent this machine holds no key for', async () => {
        const seenHeaders: Array<{ auth?: string; xApiKey?: string; url?: string }> = []
        const { url } = await startServer((req, res) => {
            seenHeaders.push({
                auth: req.headers.authorization,
                xApiKey: req.headers['x-api-key'] as string | undefined,
                url: req.url,
            })
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({
                data: [{ id: 'glm-5.4' }, { id: 'glm-5.3' }, { id: 'glm-5.4' }],
            }))
        })

        // The request names the gateway; the key is this machine's own, matched to the gateway by its address (slash or no slash).
        const response = await probeModelSources({
            sources: [{ id: 'src_aaaaaaaa', baseUrl: `${url}/` }],
        }, { keys: holding(claudeKey(url, 'sk-claude-fake')) })

        expect(ProbeModelSourcesResponseSchema.parse(response)).toEqual(response)
        expect(seenHeaders).toEqual([{
            auth: 'Bearer sk-claude-fake',
            xApiKey: 'sk-claude-fake',
            url: '/v1/models',
        }])
        expect(response.results[0].claude).toMatchObject({
            state: 'reachable',
            reasonCode: 'ok',
            httpStatus: 200,
            listedModelIds: ['glm-5.4', 'glm-5.3'],
        })
        expect(response.results[0].dsh).toEqual({ state: 'skipped', reasonCode: 'no-key' })
        expect(JSON.stringify(response)).not.toContain('sk-claude-fake')
    })

    it('a gateway this machine holds no key for is skipped, by agent and protocol, and nothing is asked of it', async () => {
        let asked = 0
        const { url } = await startServer((_req, res) => {
            asked += 1
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end('{"data":[{"id":"m"}]}')
        })

        // No keys at all.
        const nothing = await probeModelSources({ sources: [{ id: 'src_aaaaaaaa', baseUrl: url }] }, { keys: holding() })
        expect(nothing.results[0]).toEqual({
            id: 'src_aaaaaaaa',
            claude: { state: 'skipped', reasonCode: 'no-key' },
            dsh: { state: 'skipped', reasonCode: 'no-key' },
        })

        // Keys of other gateways, other agents, other protocols: none is for this gateway as asked.
        const elsewhere = await probeModelSources(
            { sources: [
                { id: 'src_aaaaaaaa', baseUrl: `${url}/anthropic`, protocol: 'anthropic-messages' },
                { id: 'src_bbbbbbbb', baseUrl: `${url}/v1`, protocol: 'openai-responses' },
            ] },
            { keys: holding(claudeKey('https://elsewhere.example.com', 'k-elsewhere'), dshKey(`${url}/v1`, 'k-anthropic-for-v1')) }
        )
        expect(elsewhere.results[0]).toEqual({
            id: 'src_aaaaaaaa',
            claude: { state: 'skipped', reasonCode: 'no-key' },
            dsh: { state: 'skipped', reasonCode: 'no-key' },
        })
        // dsh's key is held under the Anthropic protocol; this source is asked for in the OpenAI Responses protocol.
        expect(elsewhere.results[1]).toEqual({
            id: 'src_bbbbbbbb',
            claude: { state: 'skipped', reasonCode: 'no-key' },
            dsh: { state: 'skipped', reasonCode: 'no-key' },
        })
        expect(asked).toBe(0)
    })

    it('each agent is probed with its own key for the gateway: one held by Claude Code alone probes Claude alone', async () => {
        const seen: Array<{ path: string; auth?: string; xApiKey?: string; goog?: string }> = []
        const { url } = await startServer((req, res) => {
            seen.push({ path: req.url ?? '', auth: req.headers.authorization, xApiKey: req.headers['x-api-key'] as string | undefined, goog: req.headers['x-goog-api-key'] as string | undefined })
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end('{"data":[{"id":"m"}]}')
        })

        const onlyDsh = await probeModelSources(
            { sources: [{ id: 'src_aaaaaaaa', baseUrl: url }] },
            { keys: holding(dshKey(url, 'sk-dsh-only')) }
        )
        expect(onlyDsh.results[0].claude).toEqual({ state: 'skipped', reasonCode: 'no-key' })
        expect(onlyDsh.results[0].dsh).toMatchObject({ state: 'reachable', reasonCode: 'ok' })

        const onlyClaude = await probeModelSources(
            { sources: [{ id: 'src_bbbbbbbb', baseUrl: url }] },
            { keys: holding(claudeKey(url, 'sk-claude-only')) }
        )
        expect(onlyClaude.results[0].dsh).toEqual({ state: 'skipped', reasonCode: 'no-key' })
        expect(onlyClaude.results[0].claude).toMatchObject({ state: 'reachable', reasonCode: 'ok' })

        // The same two header forms for each, as the Anthropic protocol carries its key.
        expect(seen).toEqual([
            { path: '/v1/models', auth: 'Bearer sk-dsh-only', xApiKey: 'sk-dsh-only', goog: undefined },
            { path: '/v1/models', auth: 'Bearer sk-claude-only', xApiKey: 'sk-claude-only', goog: undefined },
        ])
    })

    it('falls back from 404 /v1/models to /models and extracts models[].id|name', async () => {
        const paths: string[] = []
        const { url } = await startServer((req, res) => {
            paths.push(req.url ?? '')
            if (req.url === '/v1/models') {
                res.writeHead(404)
                res.end('not found')
                return
            }
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({
                models: [{ name: 'deepseek-v4-pro' }, { id: 'deepseek-flash' }],
            }))
        })

        const response = await probeModelSources({
            sources: [{ id: 'src_bbbbbbbb', baseUrl: url }],
        }, { keys: holding(dshKey(url, 'sk-dsh-fake')) })

        expect(paths).toEqual(['/v1/models', '/models'])
        expect(response.results[0].dsh).toMatchObject({
            state: 'reachable',
            reasonCode: 'ok',
            httpStatus: 200,
            listedModelIds: ['deepseek-v4-pro', 'deepseek-flash'],
        })
    })

    it('falls back to POST /v1/messages when both model listing paths return 404/405', async () => {
        const calls: Array<{ method?: string; url?: string; body: string }> = []
        const { url } = await startServer((req, res, body) => {
            calls.push({ method: req.method, url: req.url, body })
            if (req.url === '/v1/models') {
                res.writeHead(404)
                res.end()
                return
            }
            if (req.url === '/models') {
                res.writeHead(405)
                res.end()
                return
            }
            if (req.url === '/v1/messages' && req.method === 'POST') {
                if (req.headers['x-api-key'] === 'sk-bad-key') {
                    res.writeHead(401, { 'content-type': 'application/json' })
                    res.end(JSON.stringify({ error: 'invalid key sk-bad-key' }))
                    return
                }
                res.writeHead(200, { 'content-type': 'application/json' })
                res.end(JSON.stringify({ id: 'msg_1', content: [] }))
                return
            }
            res.writeHead(500)
            res.end()
        })

        const response = await probeModelSources({
            sources: [{ id: 'src_cccccccc', baseUrl: url, probeModel: 'glm-5.4' }],
        }, { keys: holding(claudeKey(url, 'sk-good-key'), dshKey(url, 'sk-bad-key')) })

        expect(response.results[0].claude).toMatchObject({ state: 'reachable', reasonCode: 'ok', httpStatus: 200 })
        expect(response.results[0].dsh).toMatchObject({ state: 'unauthorized', reasonCode: 'http-401', httpStatus: 401 })
        const postCall = calls.find((call) => call.url === '/v1/messages')
        expect(postCall?.method).toBe('POST')
        expect(JSON.parse(postCall!.body)).toEqual({
            model: 'glm-5.4',
            max_tokens: 1,
            messages: [{ role: 'user', content: 'hi' }],
        })
        expect(JSON.stringify(response)).not.toContain('sk-bad-key')
        expect(JSON.stringify(response)).not.toContain('sk-good-key')
    })

    it('classifies 401/403, non-JSON 200, timeout, and network errors without returning bodies', async () => {
        const secretEcho = 'RAW-BODY-NEVER-RETURN'
        const { url } = await startServer((req, res) => {
            if (req.url?.startsWith('/unauth')) {
                res.writeHead(403)
                res.end(secretEcho)
                return
            }
            if (req.url?.startsWith('/html')) {
                res.writeHead(200, { 'content-type': 'text/html' })
                res.end(`<html>${secretEcho}</html>`)
                return
            }
            if (req.url?.startsWith('/slow')) {
                // Intentionally hang until aborted
                return
            }
            res.writeHead(502)
            res.end(secretEcho)
        })

        const sources = [
            { id: 'src_11111111', baseUrl: `${url}/unauth` },
            { id: 'src_22222222', baseUrl: `${url}/html` },
            { id: 'src_33333333', baseUrl: `${url}/slow` },
            { id: 'src_44444444', baseUrl: `${url}/err` },
            { id: 'src_55555555', baseUrl: 'http://127.0.0.1:1' },
        ]
        const response = await probeModelSources(
            { sources },
            { keys: holding(...sources.map((source, index) => claudeKey(source.baseUrl, `sk-${index + 1}`))), timeoutMs: 80 }
        )

        expect(JSON.stringify(response)).not.toContain(secretEcho)
        expect(response.results[0].claude).toMatchObject({ state: 'unauthorized', reasonCode: 'http-403', httpStatus: 403 })
        expect(response.results[1].claude).toMatchObject({ state: 'reachable', reasonCode: 'bad-response', httpStatus: 200 })
        expect(response.results[2].claude).toMatchObject({ state: 'unreachable', reasonCode: 'timeout' })
        expect(response.results[3].claude).toMatchObject({ state: 'reachable', reasonCode: 'http-502', httpStatus: 502 })
        expect(response.results[4].claude).toMatchObject({ state: 'unreachable', reasonCode: 'network' })
    })

    it('asks a google-generative-ai route the way dsh does: the key in x-goog-api-key, the list at /models, models named "models/<id>"', async () => {
        const seen: Array<{ url?: string; goog?: string; xApiKey?: string; auth?: string }> = []
        const { url } = await startServer((req, res) => {
            seen.push({ url: req.url, goog: req.headers['x-goog-api-key'] as string | undefined, xApiKey: req.headers['x-api-key'] as string | undefined, auth: req.headers.authorization })
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ models: [{ name: 'models/gemini-4-neon' }, { name: 'models/gemini-3.1-flash' }] }))
        })

        const response = await probeModelSources({
            sources: [{ id: 'src_aaaaaaaa', baseUrl: `${url}/v1beta`, protocol: 'google-generative-ai' }],
        }, { keys: holding(dshKey(`${url}/v1beta`, 'goog-route-key', 'google-generative-ai')) })

        expect(seen).toEqual([{ url: '/v1beta/models', goog: 'goog-route-key', xApiKey: undefined, auth: 'Bearer goog-route-key' }])
        expect(response.results[0]?.dsh).toMatchObject({ state: 'reachable', reasonCode: 'ok', listedModelIds: ['gemini-4-neon', 'gemini-3.1-flash'] })
    })

    it('asks a google-generative-ai route for one turn when it lists nothing', async () => {
        const seen: Array<{ method?: string; url?: string; goog?: string; body: unknown }> = []
        const { url } = await startServer((req, res, requestBody) => {
            if (req.method === 'GET') {
                res.writeHead(404)
                res.end()
                return
            }
            seen.push({ method: req.method, url: req.url, goog: req.headers['x-goog-api-key'] as string | undefined, body: JSON.parse(requestBody || 'null') })
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ candidates: [] }))
        })

        const response = await probeModelSources({
            sources: [{ id: 'src_aaaaaaaa', baseUrl: `${url}/v1beta`, protocol: 'google-generative-ai', probeModel: 'gemini-4-neon' }],
        }, { keys: holding(dshKey(`${url}/v1beta`, 'goog-route-key', 'google-generative-ai')) })

        expect(seen).toEqual([{
            method: 'POST',
            url: '/v1beta/models/gemini-4-neon:generateContent',
            goog: 'goog-route-key',
            body: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }], generationConfig: { maxOutputTokens: 1 } },
        }])
        expect(response.results[0]?.dsh).toMatchObject({ state: 'reachable', reasonCode: 'ok' })
    })

    it('asks the OpenAI protocols as a bearer token: the list at /models (the route\'s root ends in /v1), then /responses or /chat/completions', async () => {
        for (const [protocol, path, expectedBody] of [
            ['openai-responses', '/v1/responses', { model: 'gpt-x', input: 'hi', max_output_tokens: 1 }],
            ['openai-completions', '/v1/chat/completions', { model: 'gpt-x', messages: [{ role: 'user', content: 'hi' }], max_tokens: 1 }],
        ] as const) {
            const seen: Array<{ method?: string; url?: string; auth?: string; xApiKey?: string; body: unknown }> = []
            const { server } = await startServer((req, res, requestBody) => {
                seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, xApiKey: req.headers['x-api-key'] as string | undefined, body: requestBody ? JSON.parse(requestBody) : null })
                if (req.method === 'GET' && req.url === '/v1/models') {
                    res.writeHead(200, { 'content-type': 'application/json' })
                    res.end(JSON.stringify({ data: [{ id: 'gpt-x' }, { id: 'text-embedding-3-large', supported_endpoint_types: ['embeddings'] }] }))
                    return
                }
                res.writeHead(404)
                res.end()
            })
            servers.push(server)

            const root = `${url0(server)}/v1`
            const listed = await probeModelSources({ sources: [{ id: 'src_aaaaaaaa', baseUrl: root, protocol }] }, { keys: holding(dshKey(root, 'openai-route-key', protocol)) })
            expect(listed.results[0]?.dsh, protocol).toMatchObject({ state: 'reachable', reasonCode: 'ok', listedModelIds: ['gpt-x'] })
            expect(seen.map((s) => `${s.method} ${s.url}`), protocol).toEqual(['GET /v1/models'])
            expect(seen[0]?.auth, protocol).toBe('Bearer openai-route-key')
            expect(seen[0]?.xApiKey, protocol).toBeUndefined()

            const noList = await startServer((req, res, requestBody) => {
                if (req.method === 'GET') {
                    res.writeHead(404)
                    res.end()
                    return
                }
                seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: JSON.parse(requestBody || 'null') })
                res.writeHead(401)
                res.end()
            })
            servers.push(noList.server)
            const noListRoot = `${url0(noList.server)}/v1`
            const one = await probeModelSources({ sources: [{ id: 'src_aaaaaaaa', baseUrl: noListRoot, protocol, probeModel: 'gpt-x' }] }, { keys: holding(dshKey(noListRoot, 'openai-route-key', protocol)) })
            expect(one.results[0]?.dsh, protocol).toMatchObject({ state: 'unauthorized', reasonCode: 'http-401' })
            expect(seen[seen.length - 1], protocol).toMatchObject({ method: 'POST', url: path, auth: 'Bearer openai-route-key', body: expectedBody })
        }
    })

    it('keeps asking an anthropic-messages route with both header forms (a route without a protocol is one)', async () => {
        const seen: Array<{ url?: string; auth?: string; xApiKey?: string }> = []
        const { url } = await startServer((req, res) => {
            seen.push({ url: req.url, auth: req.headers.authorization, xApiKey: req.headers['x-api-key'] as string | undefined })
            res.writeHead(404)
            res.end()
        })
        const root = `${url}/v1`
        await probeModelSources({ sources: [{ id: 'src_aaaaaaaa', baseUrl: root, protocol: 'anthropic-messages', probeModel: 'm' }] }, { keys: holding(dshKey(root, 'k')) })
        expect(seen.map((s) => s.url)).toEqual(['/v1/models', '/v1/v1/models', '/v1/v1/messages'])
        expect(seen[0]).toMatchObject({ auth: 'Bearer k', xApiKey: 'k' })

        // No protocol named: the one dsh speaks unless told otherwise, so the Anthropic key is used.
        await probeModelSources({ sources: [{ id: 'src_bbbbbbbb', baseUrl: root, probeModel: 'm' }] }, { keys: holding(dshKey(root, 'k')) })
        expect(seen[3]).toMatchObject({ url: '/v1/models', auth: 'Bearer k', xApiKey: 'k' })
    })

    it('caps concurrent requests at 4', async () => {
        let inFlight = 0
        let maxInFlight = 0
        const fakeFetch = (async () => {
            inFlight += 1
            maxInFlight = Math.max(maxInFlight, inFlight)
            await new Promise((resolve) => setTimeout(resolve, 20))
            inFlight -= 1
            return new Response(JSON.stringify({ data: [{ id: 'm1' }] }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
            })
        }) as unknown as typeof globalThis.fetch

        const sources = Array.from({ length: 6 }, (_, index) => ({ id: `src_0000000${index}`, baseUrl: `https://gw-${index}.example.com` }))
        const held = sources.flatMap((source) => [claudeKey(source.baseUrl, `sk-c-${source.id}`), dshKey(source.baseUrl, `sk-d-${source.id}`)])

        const response = await probeModelSources({ sources }, { fetch: fakeFetch, keys: holding(...held) })
        expect(response.results).toHaveLength(6)
        for (const result of response.results) {
            expect(result.claude).toMatchObject({ state: 'reachable', reasonCode: 'ok' })
            expect(result.dsh).toMatchObject({ state: 'reachable', reasonCode: 'ok' })
        }
        expect(maxInFlight).toBeLessThanOrEqual(4)
        expect(maxInFlight).toBeGreaterThan(1)
    })

    it('rejects invalid requests without leaking secrets in the error, and a request that carries a key is not a request', async () => {
        const secret = 'sk-never-leak-in-zod-error'
        for (const request of [
            { sources: [{ id: 'bad', baseUrl: 'not-a-url', claudeKey: secret }] },
            // A key of either agent, as a hub of the previous build sent it.
            { sources: [{ id: 'src_aaaaaaaa', baseUrl: 'https://gw.example.com', claudeKey: secret }] },
            { sources: [{ id: 'src_aaaaaaaa', baseUrl: 'https://gw.example.com', dshKey: secret }] },
            { sources: [{ id: 'src_aaaaaaaa', baseUrl: 'https://gw.example.com' }], extra: secret },
        ]) {
            let thrown: unknown
            try {
                await probeModelSources(request)
            } catch (error) {
                thrown = error
            }
            expect(thrown).toBeInstanceOf(Error)
            expect((thrown as Error).message).toBe('Invalid probe-model-sources request')
            expect((thrown as Error).message).not.toContain(secret)
        }
    })

    it('strips compat path suffixes (like /anthropic), sends User-Agent, and filters new-api non-chat models', async () => {
        const seenPaths: string[] = []
        let seenUserAgent: string | undefined
        const { url } = await startServer((req, res) => {
            seenPaths.push(req.url ?? '')
            seenUserAgent = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : undefined
            if (req.url === '/v1/models') {
                res.writeHead(200, { 'content-type': 'application/json' })
                res.end(JSON.stringify({
                    data: [
                        { id: 'deepseek-chat', supported_endpoint_types: ['openai', 'anthropic'] },
                        { id: 'text-embedding-3-large', supported_endpoint_types: ['embeddings'] },
                        { id: 'flux-pro', supported_endpoint_types: ['image-generation'] },
                        { id: 'plain-model' },
                    ],
                }))
                return
            }
            res.writeHead(404)
            res.end()
        })

        const response = await probeModelSources({
            sources: [{ id: 'src_aaaaaaaa', baseUrl: `${url}/anthropic` }],
        }, { keys: holding(dshKey(`${url}/anthropic`, 'sk-deepseek-key')) })

        expect(seenUserAgent).toBe('berry-bot-model-probe')
        expect(seenPaths).toEqual(['/anthropic/v1/models', '/anthropic/models', '/v1/models'])
        expect(response.results[0].dsh).toMatchObject({
            state: 'reachable',
            reasonCode: 'ok',
            listedModelIds: ['deepseek-chat', 'plain-model'],
        })
    })

    it('takes the keys from this machine\'s key store: what Claude Code and dsh read here is what the gateways are asked with', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'berry-bot-probe-keys-'))
        dirs.push(dir)
        const claudeSettingsPath = join(dir, 'settings.json')
        writeFileSync(claudeSettingsPath, JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://gw-claude.example.com', ANTHROPIC_AUTH_TOKEN: 'sk-read-from-claude-settings' } }), { mode: 0o600 })
        const dshHome = join(dir, 'dsh')
        const store = new MachineKeyStore({
            claudeSettingsPath,
            dshHome,
            runDsh: fakeDsh({ baseDump: DSH_BASE_DUMP.replace('config:\n    models:', 'config:\n    baseURL: https://gw-dsh.example.com\n    models:') }),
            env: { DEEPSEEK_API_KEY: 'sk-read-from-dsh-env', HOME: dir },
        })

        const seen: Array<{ auth?: string; xApiKey?: string; path: string }> = []
        const claudeGw = await startServer((req, res) => {
            seen.push({ path: `claude ${req.url}`, auth: req.headers.authorization, xApiKey: req.headers['x-api-key'] as string | undefined })
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end('{"data":[{"id":"claude-model"}]}')
        })
        const dshGw = await startServer((req, res) => {
            seen.push({ path: `dsh ${req.url}`, auth: req.headers.authorization, xApiKey: req.headers['x-api-key'] as string | undefined })
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end('{"data":[{"id":"dsh-model"}]}')
        })

        // The gateways stand in for the addresses the machine's tools name.
        const gateways = { 'https://gw-claude.example.com': url0(claudeGw.server), 'https://gw-dsh.example.com': url0(dshGw.server) }
        const held = await store.held()
        const standingIn = holding(...held.map((key) => ({ ...key, baseUrl: gateways[key.baseUrl as keyof typeof gateways] })))

        const response = await probeModelSources(
            { sources: [{ id: 'src_aaaaaaaa', baseUrl: url0(claudeGw.server) }, { id: 'src_bbbbbbbb', baseUrl: url0(dshGw.server) }] },
            { keys: standingIn }
        )
        expect(held.map((key) => [key.agent, key.baseUrl, key.value])).toEqual([
            ['claude', 'https://gw-claude.example.com', 'sk-read-from-claude-settings'],
            ['dsh', 'https://gw-dsh.example.com', 'sk-read-from-dsh-env'],
        ])
        expect(response.results[0]).toMatchObject({ claude: { state: 'reachable', reasonCode: 'ok', listedModelIds: ['claude-model'] }, dsh: { state: 'skipped', reasonCode: 'no-key' } })
        expect(response.results[1]).toMatchObject({ claude: { state: 'skipped', reasonCode: 'no-key' }, dsh: { state: 'reachable', reasonCode: 'ok', listedModelIds: ['dsh-model'] } })
        expect(seen).toEqual([
            { path: 'claude /v1/models', auth: 'Bearer sk-read-from-claude-settings', xApiKey: 'sk-read-from-claude-settings' },
            { path: 'dsh /v1/models', auth: 'Bearer sk-read-from-dsh-env', xApiKey: 'sk-read-from-dsh-env' },
        ])
        expect(JSON.stringify(response)).not.toContain('sk-read-from-claude-settings')
        expect(JSON.stringify(response)).not.toContain('sk-read-from-dsh-env')
    })
})
