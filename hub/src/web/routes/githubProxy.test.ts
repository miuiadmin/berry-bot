import { describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import { createGithubProxyRoutes } from './githubProxy'

/**
 * The Core's GitHub reverse proxy (2026-12-16): machines that cannot reach
 * GitHub download release assets through the hub. What these tests pin is
 * the shape of that ONE function — only release downloads, only github.com
 * and its release-CDN hosts after redirects, Range and streams passed
 * through live, nothing stored.
 */

interface Recorded {
    url: URL
    range?: string
}

function setup(respond: (recorded: Recorded) => Response) {
    const recorded: Recorded[] = []
    const fetchImpl = (async (input: URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? new URL(input) : input instanceof URL ? input : new URL(input.url)
        const record = { url, range: typeof init?.headers === 'object' && init.headers ? (init.headers as Record<string, string>).range : undefined }
        recorded.push(record)
        return respond(record)
    }) as unknown as typeof fetch
    const original = globalThis.fetch
    globalThis.fetch = fetchImpl
    const app = new Hono()
    app.route('/', createGithubProxyRoutes())
    return {
        app,
        recorded,
        restore() { globalThis.fetch = original },
    }
}

function response(body: string, headers: Record<string, string> = {}, status = 200): Response {
    return new Response(body, { status, headers })
}

describe('github proxy route', () => {
    it('streams a release download through, Range and headers intact', async () => {
        const { app, restore } = setup(() => response('asset-bytes', {
            'content-type': 'application/octet-stream',
            'content-length': '11',
            'etag': '"abc"',
        }))
        try {
            const reply = await app.request('https://hub.example/gh/miuiadmin/berry-bot/releases/download/v0.2.11/berry-bot-linux-x64-baseline-0.2.11.tar.gz', {
                headers: { range: 'bytes=0-10' },
            })
            expect(reply.status).toBe(200)
            expect(await reply.text()).toBe('asset-bytes')
            expect(reply.headers.get('content-type')).toBe('application/octet-stream')
            expect(reply.headers.get('etag')).toBe('"abc"')
            expect(reply.headers.get('cache-control')).toBe('no-store')
        } finally {
            restore()
        }
    })

    it('proxies the latest/download path as well', async () => {
        const { app, recorded, restore } = setup(() => response('{}'))
        try {
            const reply = await app.request('https://hub.example/gh/miuiadmin/berry-bot/releases/latest/download/ota.json')
            expect(reply.status).toBe(200)
            expect(recorded[0]!.url.toString()).toBe('https://github.com/miuiadmin/berry-bot/releases/latest/download/ota.json')
        } finally {
            restore()
        }
    })

    it('refuses everything that is not a release download', async () => {
        const { app, recorded, restore } = setup(() => response('should not be reached'))
        try {
            const paths = [
                '/gh/miuiadmin/berry-bot/commits/main',
                '/gh/miuiadmin/berry-bot/raw/main/file.ts',
                '/gh/miuiadmin/berry-bot/releases/download/../../etc/passwd',
                '/gh/miuiadmin/berry-bot/releases',
                '/gh/https://evil.example/x',
                '/gh/miuiadmin/berry-bot/releases/download/v1/..%2Fsecret',
                '/other/path',
            ]
            for (const path of paths) {
                const reply = await app.request(`https://hub.example${path}`)
                expect(reply.status).toBe(404)
            }
            expect(recorded).toHaveLength(0)
        } finally {
            restore()
        }
    })

    it('follows a release redirect, and only to the allowlisted CDN hosts', async () => {
        const { app, recorded, restore } = setup(({ url }) => {
            if (url.hostname === 'github.com') {
                return response('', { location: 'https://objects.githubusercontent.com/releases/asset' }, 302)
            }
            return response('cdn-bytes')
        })
        try {
            const reply = await app.request('https://hub.example/gh/miuiadmin/berry-bot/releases/download/v0.2.11/asset.tar.gz')
            expect(await reply.text()).toBe('cdn-bytes')
            expect(recorded.map(r => r.url.hostname)).toEqual(['github.com', 'objects.githubusercontent.com'])
        } finally {
            restore()
        }
    })

    it('refuses a redirect that leaves the allowlist', async () => {
        const { app, restore } = setup(({ url }) => {
            if (url.hostname === 'github.com') return response('', { location: 'https://evil.example/asset' }, 302)
            return response('never')
        })
        try {
            const reply = await app.request('https://hub.example/gh/miuiadmin/berry-bot/releases/download/v0.2.11/asset.tar.gz')
            expect(reply.status).toBe(502)
            expect(await reply.json()).toMatchObject({ code: 'upstream_unreachable' })
        } finally {
            restore()
        }
    })

    it('answers 502 when GitHub is unreachable', async () => {
        const { app, restore } = setup(() => { throw new Error('blackholed') })
        try {
            const reply = await app.request('https://hub.example/gh/miuiadmin/berry-bot/releases/download/v0.2.11/asset.tar.gz')
            expect(reply.status).toBe(502)
            expect(await reply.json()).toMatchObject({ code: 'upstream_unreachable' })
        } finally {
            restore()
        }
    })

    it('passes an upstream 404 through as 404', async () => {
        const { app, restore } = setup(() => response('not found', {}, 404))
        try {
            const reply = await app.request('https://hub.example/gh/miuiadmin/berry-bot/releases/download/v0.2.11/missing.tar.gz')
            expect(reply.status).toBe(404)
        } finally {
            restore()
        }
    })

    it('drops the query string: a release asset is addressed by path alone', async () => {
        const { app, recorded, restore } = setup(() => response('x'))
        try {
            await app.request('https://hub.example/gh/miuiadmin/berry-bot/releases/download/v0.2.11/asset.tar.gz?token=leak')
            expect(recorded[0]!.url.search).toBe('')
        } finally {
            restore()
        }
    })
})

describe('the release check the app needs before it can download anything', () => {
    /**
     * A device on a network that blocks GitHub could not answer "is there a newer build?" at all — the check only ever
     * said "could not check the published version". The hub it already trusts answers instead, and answers the same
     * shape GitHub does, so nothing on the client has to parse a second format.
     */
    it('answers the newest release, and answers from its cache for a minute', async () => {
        let hits = 0
        const app = createGithubProxyRoutes({ releaseApiFetch: async (url: string) => {
            hits += 1
            return { ok: true, status: 200, text: async () => JSON.stringify({ tag_name: 'v0.2.16', url }) }
        } })
        const first = await app.request('/gh/api/repos/miuiadmin/berry-bot/releases/latest')
        expect(first.status).toBe(200)
        expect(JSON.parse(await first.text()).tag_name).toBe('v0.2.16')
        const second = await app.request('/gh/api/repos/miuiadmin/berry-bot/releases/latest')
        expect(second.status).toBe(200)
        expect(hits).toBe(1)
    })

    it('refuses anything that is not that one release check', async () => {
        const app = createGithubProxyRoutes({ releaseApiFetch: async () => ({ ok: true, status: 200, text: async () => '{}' }) })
        expect((await app.request('/gh/api/repos/miuiadmin/berry-bot/releases')).status).toBe(404)
        expect((await app.request('/gh/api/user')).status).toBe(404)
    })

    it('says upstream failed instead of pretending nothing is published', async () => {
        const app = createGithubProxyRoutes({ releaseApiFetch: async () => ({ ok: false, status: 500, text: async () => '' }) })
        const response = await app.request('/gh/api/repos/miuiadmin/berry-bot/releases/latest')
        expect(response.status).toBe(502)
        expect(JSON.parse(await response.text()).code).toBe('upstream_failed')
    })
})
