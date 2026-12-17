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

/**
 * The one API shape a client needs before it can download anything: the newest published release. A device that cannot
 * reach `api.github.com` could not answer "is there a newer build?" at all (2026-12-17: the Android update check only
 * said "could not check the published version" on a network that blocks GitHub), while the hub it is already talking to
 * answers fine.
 */
const LATEST_RELEASE_API = /^\/gh\/api\/repos\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/releases\/latest$/
/** Upstream JSON is a few tens of kilobytes; anything far larger is not this answer. */
const MAX_API_BYTES = 1024 * 1024
/** Answers are cached briefly: an update check is not a reason to call GitHub on every app start. */
const API_CACHE_MS = 60_000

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
const API_TIMEOUT_MS = 8_000

let streams = 0

/**
 * Builds the route. Public on purpose: release assets are public, the path is
 * scoped to release downloads, each stream is bounded in size and count, and
 * the fronting proxy's rate limits still apply. A deployment that wants the
 * proxy closed can simply not expose `/gh/` at its edge.
 */
export type GithubProxyDeps = {
    /** Test seam: how the release check reaches GitHub. */
    releaseApiFetch?: (url: string) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>
}

export function createGithubProxyRoutes(deps: GithubProxyDeps = {}): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()
    /** Per app, not per module: one Core's answers are not another's, and a test does not inherit one either. */
    const apiCache = new Map<string, { at: number; body: string }>()

    // "Is there a newer build?" — proxied for the same reason the downloads are, and cached so a fleet of devices polling
    // turns into one request a minute.
    app.get('/gh/api/repos/*', async (c) => {
        const match = LATEST_RELEASE_API.exec(c.req.path)
        if (!match) return c.json({ error: 'Only a release check is proxied', code: 'path_not_proxied' }, 404)
        const [, owner, repo] = match
        const hit = apiCache.get(`${owner}/${repo}`)
        if (hit && Date.now() - hit.at < API_CACHE_MS) {
            return c.body(hit.body, 200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        }
        try {
            const url = `https://api.github.com/repos/${owner}/${repo}/releases/latest`
            const response = deps.releaseApiFetch
                ? await deps.releaseApiFetch(url)
                : await fetch(url, {
                    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'berry-core-github-proxy' },
                    signal: AbortSignal.timeout(API_TIMEOUT_MS),
                })
            if (!response.ok) {
                return c.json({ error: 'GitHub did not answer', code: 'upstream_failed', status: response.status }, 502)
            }
            const text = await response.text()
            if (text.length > MAX_API_BYTES) return c.json({ error: 'Answer too large', code: 'upstream_too_large' }, 502)
            apiCache.set(`${owner}/${repo}`, { at: Date.now(), body: text })
            return c.body(text, 200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        } catch {
            return c.json({ error: 'GitHub did not answer', code: 'upstream_failed' }, 502)
        }
    })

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
