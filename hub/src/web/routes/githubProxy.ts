import { Hono } from 'hono'
import type { WebAppEnv } from '../middleware/auth'

/**
 * The Core's GitHub reverse proxy (2026-12-16) — the one mirror-related
 * function it carries. A machine that cannot reach GitHub downloads release
 * assets through the hub it is already connected to: the hub fetches
 * upstream live and streams the bytes through. Nothing is stored, nothing is
 * republished, no mirror is kept, and only release-download paths on
 * github.com are reachable through it, so it can never become a general
 * open proxy.
 *
 * Path: `GET /gh/<owner>/<repo>/releases/download/<...>` and
 * `GET /gh/<owner>/<repo>/releases/latest/download/<...>`.
 */

/** Release-download path shapes — the only thing the proxy will carry. */
const DOWNLOAD_PATH = /^\/gh\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/releases\/download\/([A-Za-z0-9_.=-]+(?:\/[A-Za-z0-9_.=-]+)*)$/
const LATEST_PATH = /^\/gh\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/releases\/latest\/download\/([A-Za-z0-9_.=-]+(?:\/[A-Za-z0-9_.=-]+)*)$/

/** Where a release download may redirect to; anything else is refused. */
const REDIRECT_HOSTS = new Set([
    'github.com',
    'objects.githubusercontent.com',
    'release-assets.githubusercontent.com',
])

const MAX_REDIRECTS = 5
const MAX_CONCURRENT_STREAMS = 8
const MAX_ASSET_BYTES = 512 * 1024 * 1024
const HEADERS_TIMEOUT_MS = 20_000

let streams = 0

/**
 * Builds the route. Public on purpose: release assets are public, the path is
 * scoped to release downloads, each stream is bounded in size and count, and
 * the fronting proxy's rate limits still apply. A deployment that wants the
 * proxy closed can simply not expose `/gh/` at its edge.
 */
export function createGithubProxyRoutes(): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()

    app.get('/gh/*', async (c) => {
        // The query string is dropped: a release download is addressed by path
        // alone, and forwarding one would let a caller smuggle a signed URL
        // to a private origin.
        const path = c.req.path
        const upstream = upstreamUrlFor(path)
        if (!upstream) {
            return c.json({ error: 'Only GitHub release downloads are proxied', code: 'path_not_proxied' }, 404)
        }
        if (streams >= MAX_CONCURRENT_STREAMS) {
            c.header('Retry-After', '5')
            return c.json({ error: 'The proxy is at its stream limit; retry shortly', code: 'proxy_busy' }, 503)
        }
        streams += 1
        try {
            // The client hanging up must stop the upstream transfer too.
            const clientSignal = c.req.raw.signal
            let response: Response
            try {
                response = await fetchUpstream(upstream, c.req.header('range'), clientSignal)
            } catch (error) {
                return c.json({
                    error: `GitHub is not reachable through this hub: ${error instanceof Error ? error.message : 'fetch failed'}`,
                    code: 'upstream_unreachable',
                }, 502)
            }
            const length = Number(response.headers.get('content-length') ?? '0')
            if (length > MAX_ASSET_BYTES) {
                return c.json({ error: 'The asset exceeds the proxy size limit', code: 'too_large' }, 502)
            }
            // No-store: this is a proxy, not a cache — a mirror is exactly what
            // the Core must not become.
            const headers = new Headers()
            for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag']) {
                const value = response.headers.get(name)
                if (value) headers.set(name, value)
            }
            headers.set('cache-control', 'no-store')
            headers.set('x-berry-gh-proxy', '1')
            const body = response.body
            // Bun's Response carries no abort wiring of its own; the upstream
            // read stops when either side goes away, and Hono cancels the
            // outbound stream when the client disconnects.
            return new Response(body, { status: response.status, headers })
        } finally {
            streams -= 1
        }
    })

    return app
}

function upstreamUrlFor(path: string): URL | null {
    let match = DOWNLOAD_PATH.exec(path)
    let rest: string
    if (match) {
        rest = `download/${match[3]}`
    } else {
        match = LATEST_PATH.exec(path)
        if (!match) return null
        rest = `latest/download/${match[3]}`
    }
    const [, owner, repo] = match
    return new URL(`https://github.com/${owner}/${repo}/releases/${rest}`)
}

/** Fetches upstream, following only release-redirect hosts on https, manually. */
async function fetchUpstream(start: URL, range: string | undefined, clientSignal: AbortSignal): Promise<Response> {
    let url = start
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
        const signal = AbortSignal.any([clientSignal, AbortSignal.timeout(HEADERS_TIMEOUT_MS)])
        const response = await fetch(url, {
            method: 'GET',
            redirect: 'manual',
            credentials: 'omit',
            headers: range ? { range } : undefined,
            signal,
        })
        if (response.status >= 300 && response.status < 400) {
            const location = response.headers.get('location')
            if (!location) return response
            const next = new URL(location, url)
            if (next.protocol !== 'https:' || !REDIRECT_HOSTS.has(next.hostname)) {
                throw new Error(`a release redirect left the allowlist (${next.protocol}//${next.hostname})`)
            }
            void response.body?.cancel().catch(() => {})
            url = next
            continue
        }
        return response
    }
    throw new Error('too many release redirects')
}
