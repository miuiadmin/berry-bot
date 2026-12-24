import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
    MODEL_CALL_PREFIX,
    MODEL_RELAY_ACCEPT_ENCODING_HEADER,
    MODEL_RELAY_BODY_ENCODING_HEADER,
    MODEL_RELAY_CAP_DOWN_ZSTD,
    MODEL_RELAY_CAP_REQ_ZSTD,
    MODEL_RELAY_CAPS_HEADER,
    MODEL_RELAY_MODEL_HEADER,
    MODEL_RELAY_RAW_BYTES_HEADER,
    MODEL_RELAY_REQ_ZSTD_MIN_BYTES,
} from '@berry/protocol/modelCatalog'
import { logger } from '@/ui/logger'
import { resolveDynamicModelRelayUrl } from '@/api/hubEntryManager'
import type { CatalogDshRoute } from './sessionLaunch'
import { MODEL_RELAY_CONTENT_TYPE, deframingFetch, hasZstdSupport, zstdCompressRelay } from './relayFrames'
import { ttlExpired, ttlUntil, waitBlocks, waitExpired, waitRemainingMs, waitFor, waitUntil, type Ttl, type Wait } from '@berry/protocol/wait'

export type ClaudeProxyUpstream = {
    baseUrl: string
    authEnvName: 'ANTHROPIC_AUTH_TOKEN' | 'ANTHROPIC_API_KEY'
    apiKey: string
}

export type DshProxyUpstream = {
    baseUrl: string
    apiKey: string
}

export type SessionModelProxyOptions = {
    claude?: ClaudeProxyUpstream | null
    dshRoutes?: readonly CatalogDshRoute[]
    fetch?: typeof globalThis.fetch
    maxRequestBodyBytes?: number
    /**
     * The hub's entries this session may use, in the order they are tried:
     * the one its relayed addresses are built on first, then the runner's
     * fallbacks. A request to an entry that cannot be connected to goes on to
     * the next. With one entry (or none named) nothing changes.
     *
     * Which entry a request starts on is not only this table's first: it is
     * the entry the runner is on now (`resolveHubEntry`), and the rest of the
     * table follows it.
     */
    hubEntries?: readonly string[]
    /** How long an entry that could not be connected to is left alone. */
    entryHoldDownMs?: number
    /**
     * How long a request is held when no upstream could be connected to, with the entries tried again meanwhile, before
     * the proxy answers that the gateway could not be reached. `0` answers at once, as before 2026-12-24.
     */
    upstreamWaitMs?: number
    /** Delay before each further try of the entries while a request is held; the last value repeats. */
    upstreamRetryDelaysMs?: readonly number[]
    now?: () => number
    /** Optional dynamic hub entry resolver for `/cli/model-call/` relay URLs (defaults to shared HubEntryManager + active-hub-entry.json). */
    resolveHubEntry?: () => string | null
}

const DEFAULT_MAX_REQUEST_BODY_BYTES = 64 * 1024 * 1024 // 64 MiB (covers base64 image turns)

/** How long an entry of the hub that could not be connected to is left alone (a minute: the runner itself comes back to its primary entry after half an hour at the soonest). */
export const DEFAULT_ENTRY_HOLD_DOWN_MS = 60_000
/**
 * How long a request no upstream answered is held while the entries are tried again. A drop of the line used to fail
 * a running turn within seconds, and the agent spent its own retry budget just as fast (2026-12-22); five minutes
 * covers a short drop without hiding an outage from the agent for long.
 */
export const DEFAULT_UPSTREAM_WAIT_MS = 5 * 60_000
/** Delay before each further try of the entries while a request is held; the last value repeats. */
export const DEFAULT_UPSTREAM_RETRY_DELAYS_MS: readonly number[] = [1_000, 2_000, 5_000, 10_000, 15_000, 30_000]
/** The variable that says how long a request is held instead of failing at once (milliseconds; `0` turns the hold off). */
export const BERRY_SESSION_PROXY_UPSTREAM_WAIT_MS_ENV = 'BERRY_SESSION_PROXY_UPSTREAM_WAIT_MS'
const UPSTREAM_WAIT_SOURCE = 'session-proxy:upstream-wait'
/** TTL for cached per-(hubEntry, gatewayKey) relay capabilities (10 minutes). */
export const RELAY_CAPS_TTL_MS = 10 * 60_000
const MAX_RELAY_CAPS_ENTRIES = 512

/** Delay before the `retry`-th further try of the entries while a request is held (1-based). */
export function upstreamRetryDelayMs(retry: number, delays: readonly number[] = DEFAULT_UPSTREAM_RETRY_DELAYS_MS): number {
    if (delays.length === 0) return 0
    return delays[Math.min(Math.max(retry, 1), delays.length) - 1]!
}

/**
 * Read `BERRY_SESSION_PROXY_UPSTREAM_WAIT_MS`: how long a request no upstream answered is held, in milliseconds.
 * Anything but a non-negative integer falls back to the default.
 */
export function resolveUpstreamWaitMs(raw: string | undefined, fallback: number = DEFAULT_UPSTREAM_WAIT_MS): number {
    if (raw === undefined || raw.trim() === '') return fallback
    if (!/^\d+$/.test(raw.trim())) return fallback
    const value = Number(raw.trim())
    return Number.isSafeInteger(value) ? value : fallback
}

/** Resolve after `ms`, or as soon as `signal` aborts — so that a cancelled turn, or a client that gave up, never sits out a held request's wait. */
function holdFor(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
        const settle = () => {
            clearTimeout(timer)
            signal.removeEventListener('abort', settle)
            resolve()
        }
        const timer = setTimeout(settle, ms)
        if (signal.aborted) {
            settle()
            return
        }
        signal.addEventListener('abort', settle, { once: true })
    })
}

/** Extract `(hubEntry, agent:sourceId)` cache key from a `/cli/model-call/` URL; `null` for direct gateway URLs. */
function parseRelayCacheKey(url: string): string | null {
    const idx = url.indexOf(MODEL_CALL_PREFIX)
    if (idx === -1) return null
    const hubEntry = url.slice(0, idx).replace(/\/+$/, '')
    const after = url.slice(idx + MODEL_CALL_PREFIX.length)
    const parts = after.split('/')
    const agent = parts[0]
    const sourceId = parts[1]?.split('?')[0]
    if (!hubEntry || (agent !== 'claude' && agent !== 'dsh') || !sourceId) return null
    return `${hubEntry}|${agent}:${sourceId}`
}

function sanitizeHeaderModel(value: unknown): string | null {
    if (typeof value !== 'string') return null
    const trimmed = value.trim()
    if (trimmed.length === 0 || trimmed.length > 256 || /[\r\n]/.test(trimmed)) return null
    return trimmed
}

function extractModelName(body: Buffer | null): string | null {
    if (!body || body.length === 0) return null
    try {
        const parsed = JSON.parse(body.toString('utf8')) as { model?: unknown }
        return sanitizeHeaderModel(parsed.model)
    } catch {
        return null
    }
}

/** Zero-copy TypedArray view over `bytes` suitable for `fetch({ body })`. */
function asZeroCopyUint8Array(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
    return new Uint8Array(bytes.buffer as ArrayBuffer, bytes.byteOffset, bytes.byteLength)
}

/** The hub's entries as the proxy compares them: trimmed, no trailing slash, no repeats. */
function normalizeHubEntries(entries: readonly string[] | undefined): string[] {
    const out: string[] = []
    for (const raw of entries ?? []) {
        const entry = raw.trim().replace(/\/+$/, '')
        if (entry && !out.includes(entry)) out.push(entry)
    }
    return out
}

const HOP_BY_HOP_REQUEST_HEADERS: ReadonlySet<string> = new Set([
    'host',
    'connection',
    'keep-alive',
    'proxy-authenticate',
    'proxy-authorization',
    'proxy-connection',
    'te',
    'trailer',
    'transfer-encoding',
    'upgrade',
    'content-length',
    'authorization',
    'x-api-key',
    'x-goog-api-key',
])

/**
 * Where a client carried the session token. Each wire protocol dsh speaks
 * puts a route's key in its own place (`Authorization: Bearer` for the OpenAI
 * protocols, `x-api-key` for anthropic-messages, `x-goog-api-key` for
 * google-generative-ai), and the gateway's real key goes back into the place
 * the request used.
 */
export type IncomingAuthStyle = 'bearer' | 'x-api-key' | 'x-goog-api-key'


// `fetch()` transparently decompresses gzip/br/zstd response bodies, so
// forwarding the upstream `content-encoding` / `content-length` would make the
// client double-decompress or misread stream length.
const STRIPPED_RESPONSE_HEADERS: ReadonlySet<string> = new Set([
    'connection',
    'keep-alive',
    'proxy-authenticate',
    'proxy-authorization',
    'te',
    'trailer',
    'transfer-encoding',
    'upgrade',
    'content-encoding',
    'content-length',
])

function safeTokenEquals(candidate: string | undefined, expected: string): boolean {
    if (!candidate) return false
    const a = Buffer.from(candidate, 'utf8')
    const b = Buffer.from(expected, 'utf8')
    if (a.length !== b.length) return false
    return timingSafeEqual(a, b)
}

function normalizeRoot(baseUrl: string): string {
    return baseUrl.trim().replace(/\/+$/, '')
}

function isLoopbackHost(hostname: string): boolean {
    const bare = hostname.toLowerCase().replace(/^\[|\]$/g, '')
    return bare === '127.0.0.1' || bare === 'localhost' || bare === '::1'
}

function isSelfUpstream(baseUrl: string, proxyPort: number): boolean {
    try {
        const parsed = new URL(baseUrl)
        const port = parsed.port
            ? Number(parsed.port)
            : parsed.protocol === 'https:'
                ? 443
                : 80
        return isLoopbackHost(parsed.hostname) && port === proxyPort
    } catch {
        return false
    }
}

/** Where the agent is told its fixed dsh route lives once the hub points it at this proxy; a model id decides where each request goes on. */
const FIXED_ROUTE_PATH = '/fixed'

/** On the one answer that is the proxy's own and not the gateway's (the gateway could not be reached), so that a caller can tell the two apart. */
export const PROXY_OWN_FAILURE_HEADER = 'x-berry-session-proxy'
export const PROXY_OWN_FAILURE = 'upstream-failed'

function writeJsonError(res: ServerResponse, status: number, type: string, message: string, extraHeaders: Record<string, string> = {}): void {
    if (res.headersSent || res.writableEnded) return
    const body = Buffer.from(JSON.stringify({ type: 'error', error: { type, message } }), 'utf8')
    res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': String(body.length),
        'cache-control': 'no-store',
        ...extraHeaders,
    })
    res.end(body)
}

async function readRequestBody(req: IncomingMessage, maxBytes: number): Promise<Buffer | null> {
    const method = (req.method ?? 'GET').toUpperCase()
    if (method === 'GET' || method === 'HEAD') {
        return null
    }
    const chunks: Buffer[] = []
    let total = 0
    for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        total += buf.length
        if (total > maxBytes) {
            throw Object.assign(new Error('Request body too large'), { statusCode: 413 })
        }
        chunks.push(buf)
    }
    return chunks.length > 0 ? Buffer.concat(chunks, total) : Buffer.alloc(0)
}

/** A request's headers as either server hands them over. */
type IncomingHeaders = Record<string, string | string[] | undefined>

function extractIncomingAuth(headers: IncomingHeaders): { style: IncomingAuthStyle; token: string } | null {
    const authHeader = headers.authorization
    if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
        return { style: 'bearer', token: authHeader.slice(7).trim() }
    }
    const apiKeyHeader = headers['x-api-key']
    if (typeof apiKeyHeader === 'string' && apiKeyHeader.trim().length > 0) {
        return { style: 'x-api-key', token: apiKeyHeader.trim() }
    }
    const googKeyHeader = headers['x-goog-api-key']
    if (typeof googKeyHeader === 'string' && googKeyHeader.trim().length > 0) {
        return { style: 'x-goog-api-key', token: googKeyHeader.trim() }
    }
    return null
}

/** The header a gateway is asked with, and what it holds: the same place the request carried the token in. */
export function upstreamAuth(style: IncomingAuthStyle, apiKey: string): { authHeaderName: 'Authorization' | 'x-api-key' | 'x-goog-api-key'; authHeaderValue: string } {
    const authHeaderName = style === 'bearer' ? 'Authorization' : style
    return { authHeaderName, authHeaderValue: authHeaderName === 'Authorization' ? `Bearer ${apiKey}` : apiKey }
}

function copyRequestHeaders(headers: IncomingHeaders): Record<string, string> {
    const out: Record<string, string> = {}
    for (const [rawKey, rawValue] of Object.entries(headers)) {
        const key = rawKey.toLowerCase()
        if (HOP_BY_HOP_REQUEST_HEADERS.has(key) || key.startsWith('x-berry-relay-')) continue
        if (rawValue === undefined) continue
        out[rawKey] = Array.isArray(rawValue) ? rawValue.join(', ') : rawValue
    }
    return out
}

/**
 * Ensure `127.0.0.1`, `localhost`, and `::1` are present in a comma-separated
 * `NO_PROXY` value so system/corporate HTTP proxies (Clash, aTrust, etc.) do
 * not hijack per-session loopback proxy requests.
 */
export function mergeLoopbackNoProxy(existing: string | undefined): string {
    const entries = (existing ?? '')
        .split(',')
        .map((part) => part.trim())
        .filter((part) => part.length > 0)
    const lower = new Set(entries.map((part) => part.toLowerCase()))
    for (const host of ['127.0.0.1', 'localhost', '::1']) {
        if (!lower.has(host)) {
            entries.push(host)
            lower.add(host)
        }
    }
    return entries.join(',')
}

/** Mutates `NO_PROXY` and `no_proxy` on `env` to guarantee loopback bypass. */
export function applyLoopbackNoProxyToEnv(env: NodeJS.ProcessEnv = process.env): void {
    const merged = mergeLoopbackNoProxy(env.NO_PROXY ?? env.no_proxy)
    env.NO_PROXY = merged
    env.no_proxy = merged
}

/**
 * Extract the real upstream endpoint & key from a Claude launch env block
 * before rewriting that block to point at the per-session loopback proxy.
 */
export function extractClaudeProxyUpstream(env: Record<string, string>): ClaudeProxyUpstream | null {
    const baseUrl = env.ANTHROPIC_BASE_URL?.trim()
    if (!baseUrl) return null
    const authToken = env.ANTHROPIC_AUTH_TOKEN?.trim()
    if (authToken) {
        return { baseUrl, authEnvName: 'ANTHROPIC_AUTH_TOKEN', apiKey: authToken }
    }
    const apiKey = env.ANTHROPIC_API_KEY?.trim()
    if (apiKey) {
        return { baseUrl, authEnvName: 'ANTHROPIC_API_KEY', apiKey }
    }
    return null
}

/**
 * Per-session embedded pass-through loopback proxy.
 *
 * Lives strictly inside one session wrapper process (Claude Code or DSH) on
 * `127.0.0.1:0` with a random per-session bearer token:
 * - Zero writes to user config files (`~/.claude/settings.json`, `~/.dsh/`).
 * - Zero real API keys on disk (even the 0600 `--settings` file only carries
 *   the random session token) and zero real keys in child process `env`.
 * - Independent of the runner lifecycle: upgrading or restarting the runner
 *   never disrupts active sessions.
 * - Exits automatically with the session wrapper, leaving zero residue.
 */
export class SessionModelProxy {
    readonly port: number
    readonly token: string
    private readonly server: Server
    private readonly fetchImpl: typeof globalThis.fetch
    private readonly maxRequestBodyBytes: number
    private readonly hubEntries: readonly string[]
    /** The hub's entries that could not be connected to, and until when they are left alone. */
    /** A hub entry held down after a connect failure: a `Wait` per entry, read through `waitBlocks`/`waitExpired`. */
    private readonly entryDownWait = new Map<string, Wait>()
    private readonly entryHoldDownMs: number
    /** How long a request is held when no upstream could be connected to (also a `Wait` per held request, see `handleRequest`); `0` answers with a failure at once. */
    private readonly upstreamWaitMs: number
    private readonly upstreamRetryDelaysMs: readonly number[]
    /** Per-(hubEntry, gatewayKey) negotiated relay capabilities cached with a 10-minute TTL. */
    private readonly relayCaps = new Map<string, { caps: Set<string>; ttl: Ttl }>()
    private readonly now: () => number
    private readonly resolveHubEntry?: () => string | null
    private readonly activeAborts = new Set<AbortController>()
    private claudeUpstream: ClaudeProxyUpstream | null
    private dshUpstreams = new Map<string, DshProxyUpstream>()
    /** The fixed route as pointed at this proxy: model id → where the request goes on (the hub's entry of that model's gateway, with the session's token). */
    private fixedModels: Map<string, { baseUrl: string; apiKey: string }> | null = null
    private closed = false

    private constructor(
        server: Server,
        port: number,
        token: string,
        options: SessionModelProxyOptions
    ) {
        this.server = server
        this.port = port
        this.token = token
        // Observe raw Hub relay capability headers before deframing replaces the Response with the gateway's HEAD.
        const baseFetch = options.fetch ?? globalThis.fetch
        this.fetchImpl = deframingFetch((async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
            const response = await baseFetch(input, init)
            const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
            this.observeRelayCaps(url, response)
            return response
        }) as typeof globalThis.fetch)
        this.maxRequestBodyBytes = options.maxRequestBodyBytes ?? DEFAULT_MAX_REQUEST_BODY_BYTES
        this.hubEntries = normalizeHubEntries(options.hubEntries)
        this.entryHoldDownMs = options.entryHoldDownMs ?? DEFAULT_ENTRY_HOLD_DOWN_MS
        this.upstreamWaitMs = options.upstreamWaitMs ?? resolveUpstreamWaitMs(process.env[BERRY_SESSION_PROXY_UPSTREAM_WAIT_MS_ENV])
        this.upstreamRetryDelaysMs = options.upstreamRetryDelaysMs ?? DEFAULT_UPSTREAM_RETRY_DELAYS_MS
        this.now = options.now ?? Date.now
        this.resolveHubEntry = options.resolveHubEntry
        this.claudeUpstream = options.claude ? { ...options.claude } : null
        if (options.dshRoutes) {
            this.setDshRoutes(options.dshRoutes)
        }
    }

    static async start(options: SessionModelProxyOptions = {}): Promise<SessionModelProxy> {
        const token = `berry-proxy-${randomBytes(24).toString('hex')}`
        let instance: SessionModelProxy | null = null
        const server = createServer((req, res) => {
            if (!instance) {
                writeJsonError(res, 503, 'api_error', 'Session model proxy is starting')
                return
            }
            void instance.handleRequest(req, res)
        })

        await new Promise<void>((resolve, reject) => {
            const onError = (error: Error) => {
                server.off('listening', onListening)
                reject(error)
            }
            const onListening = () => {
                server.off('error', onError)
                resolve()
            }
            server.once('error', onError)
            server.once('listening', onListening)
            server.listen(0, '127.0.0.1')
        })

        const address = server.address() as AddressInfo | null
        if (!address || typeof address.port !== 'number') {
            server.close()
            throw new Error('Failed to bind per-session model proxy')
        }

        instance = new SessionModelProxy(server, address.port, token, options)
        return instance
    }

    get claudeBaseUrl(): string {
        return `http://127.0.0.1:${this.port}/claude`
    }

    dshRouteBaseUrl(route: string): string {
        return `http://127.0.0.1:${this.port}/dsh/${encodeURIComponent(route)}`
    }

    /** Where the agent is told its fixed route lives: one door for every model the route lists. */
    get fixedRouteBaseUrl(): string {
        return `http://127.0.0.1:${this.port}${FIXED_ROUTE_PATH}`
    }

    /**
     * Point the fixed route at this proxy: a request on that door goes on to
     * the gateway of the model it names (each with its own address and token,
     * as for a route of the catalog). `null` puts the door out of use.
     */
    setFixedRoute(models: ReadonlyMap<string, { baseUrl: string; apiKey: string }> | null): void {
        this.fixedModels = models ? new Map(models) : null
    }

    /** Hot-swap the Claude upstream gateway & key in memory (no file rewrite required for the key itself). */
    setClaudeUpstream(upstream: ClaudeProxyUpstream | null): void {
        this.claudeUpstream = upstream ? { ...upstream } : null
    }

    /** Hot-swap all DSH catalog route upstreams & keys in memory. */
    setDshRoutes(routes: readonly CatalogDshRoute[]): void {
        const next = new Map<string, DshProxyUpstream>()
        for (const route of routes) {
            next.set(route.route, {
                baseUrl: route.baseUrl,
                apiKey: route.apiKey,
            })
        }
        this.dshUpstreams = next
    }

    /**
     * Rewrite a Claude launch env block so the 0600 `--settings` file points at
     * this loopback proxy with the per-session random token and NEVER writes a
     * real API key to disk. Always uses `ANTHROPIC_AUTH_TOKEN` and blanks
     * `ANTHROPIC_API_KEY` so Claude Code never pops a custom-key prompt or dual-
     * key warning.
     */
    claudeEnvForSettings(rawEnv: Record<string, string>): Record<string, string> {
        const rewritten: Record<string, string> = { ...rawEnv }
        rewritten.ANTHROPIC_BASE_URL = this.claudeBaseUrl
        rewritten.ANTHROPIC_AUTH_TOKEN = this.token
        rewritten.ANTHROPIC_API_KEY = ''
        return rewritten
    }

    /**
     * Rewrite DSH catalog routes so the per-session overlay points at this
     * loopback proxy and the child process env only carries the per-session
     * random token (never real upstream keys).
     */
    dshProxyRoutes(routes: readonly CatalogDshRoute[]): CatalogDshRoute[] {
        return routes.map((route) => ({
            ...route,
            baseUrl: this.dshRouteBaseUrl(route.route),
            apiKey: this.token,
        }))
    }

    /**
     * The hub's entries that are left alone right now, and until when: each
     * is one that could not be connected to within `entryHoldDownMs`.
     */
    entriesSetAsideUntil(): ReadonlyMap<string, number> {
        const out = new Map<string, number>()
        for (const [entry, wait] of this.entryDownWait) {
            if (this.entryHeldDown(entry)) out.set(entry, wait.deadlineAt)
        }
        return out
    }

    /** The hub entry an address was built on, when it is one of the table's (the address is the entry, or the entry and a path). */
    private hubEntryOf(url: string): string | null {
        // One entry is no table: such a session is exactly as it was.
        if (this.hubEntries.length <= 1) return null
        for (const entry of this.hubEntries) {
            if (url === entry || url.startsWith(`${entry}/`)) return entry
        }
        return null
    }

    /** Where one request may go, in order: its address on the entry it was built for, then the same path on each of the hub's other entries. */
    private entryCandidatesFor(upstreamUrl: string): string[] {
        const at = this.hubEntryOf(upstreamUrl)
        if (at === null || this.hubEntries.length <= 1) return [upstreamUrl]
        const rest = upstreamUrl.slice(at.length)
        const out = [upstreamUrl]
        for (const entry of this.hubEntries) {
            if (entry !== at && !out.includes(`${entry}${rest}`)) out.push(`${entry}${rest}`)
        }
        return out
    }

    private entryHeldDown(url: string): boolean {
        const entry = this.hubEntryOf(url)
        if (entry === null) return false
        const wait = this.entryDownWait.get(entry)
        if (wait === undefined) return false
        if (waitExpired(wait, this.now())) {
            this.entryDownWait.delete(entry)
            return false
        }
        return true
    }

    /**
     * The address a request goes to, on the hub entry the runner is on now.
     * The runner publishes that entry (`active-hub-entry.json`), and a session
     * that outlives one of the runner's switches goes on to the entry that
     * works now rather than the one its plan was built on. An address that is
     * not one of the hub's — a gateway this machine holds the key for — is
     * returned as it is.
     *
     * The switch is followed only among the entries this session may use: the
     * table says which they are, and the entry the runner is on says which of
     * them goes first. With a table, that is the entry the rewrite names being
     * one of the table's — whoever names it; an address is then sent as it was
     * built, and the table is tried from it. Without one, the session has the
     * single entry its addresses are built on, and the runner's file is
     * followed only from an entry this process's own ring holds (that is
     * `resolveDynamicModelRelayUrl`'s own rule); a resolver given outright is
     * followed as it is.
     */
    private onTheEntryTheRunnerIsOn(upstreamUrl: string): string {
        const rewritten = resolveDynamicModelRelayUrl(upstreamUrl, this.resolveHubEntry)
        if (rewritten === upstreamUrl || this.hubEntries.length <= 1) return rewritten
        return this.hubEntryOf(rewritten) === null ? upstreamUrl : rewritten
    }

    /**
     * An entry could not be connected to: it is left alone for a while, so
     * that the calls of the session do not each wait for it to fail. One line
     * says which entry by its place in the table and what went wrong by its
     * code — never its address, and nothing of the request.
     */
    private setEntryAside(url: string, error: unknown, anotherFollows: boolean): void {
        const entry = this.hubEntryOf(url)
        if (entry === null) return
        const alreadyAside = this.entryHeldDown(url)
        this.entryDownWait.set(entry, waitFor('session-proxy:entry-down', this.entryHoldDownMs, this.now(), 'retry'))
        // One that was already left alone says nothing more: the held request's own line (see `handleRequest`) says
        // that nothing answers, and each further try of the entries would otherwise repeat this for each of them.
        if (alreadyAside) return
        const code = (error as { code?: unknown } | null)?.code
        logger.info(
            `[session-proxy] The hub's entry ${this.hubEntries.indexOf(entry) + 1} of ${this.hubEntries.length} could not be connected to`
            + `${typeof code === 'string' ? ` (${code})` : ''}; it is left alone for ${Math.round(this.entryHoldDownMs / 1000)} s`
            + (anotherFollows ? ' and the next one is tried' : '')
        )
    }

    private getRelayCaps(url: string): ReadonlySet<string> | null {
        const key = parseRelayCacheKey(url)
        if (!key) return null
        const entry = this.relayCaps.get(key)
        if (!entry) return null
        if (ttlExpired(entry.ttl, this.now())) {
            this.relayCaps.delete(key)
            return null
        }
        return entry.caps
    }

    private observeRelayCaps(url: string, response: Response): void {
        const key = parseRelayCacheKey(url)
        if (!key) return
        const rawHeader = response.headers.get(MODEL_RELAY_CAPS_HEADER)
        if (rawHeader !== null) {
            const caps = new Set<string>()
            for (const token of rawHeader.split(',')) {
                const cap = token.trim().toLowerCase()
                if (cap) caps.add(cap)
            }
            if (this.relayCaps.size >= MAX_RELAY_CAPS_ENTRIES && !this.relayCaps.has(key)) {
                this.relayCaps.clear()
            }
            this.relayCaps.set(key, { caps, ttl: ttlUntil('relay-caps', RELAY_CAPS_TTL_MS, this.now()) })
            return
        }
        if ((response.headers.get('content-type') ?? '').toLowerCase() === MODEL_RELAY_CONTENT_TYPE) {
            if (this.relayCaps.size >= MAX_RELAY_CAPS_ENTRIES && !this.relayCaps.has(key)) {
                this.relayCaps.clear()
            }
            this.relayCaps.set(key, { caps: new Set(), ttl: ttlUntil('relay-caps', RELAY_CAPS_TTL_MS, this.now()) })
        }
    }

    /**
     * Stop every request this proxy is making to a gateway for the agent
     * right now — what a cancelled turn is still waiting on. Says how many
     * were stopped.
     *
     * This has to be asked for: the proxy runs on `node:http`, which under
     * Bun 1.3.14 on macOS (where berry-bot's runners run) is not told that its
     * client gave up once the request's body has been read (measured
     * 2026-12-05; other builds of Bun are told), so a cancel would otherwise
     * never reach the gateway and the whole answer be pulled for nobody.
     */
    abortInFlight(): number {
        let stopped = 0
        for (const controller of this.activeAborts) {
            controller.abort()
            stopped += 1
        }
        this.activeAborts.clear()
        // Says in the log that a cancel reached the gateway. Never says what was being fetched.
        if (stopped > 0) logger.info(`[session-proxy] stopped ${stopped} request(s) of a cancelled turn`)
        return stopped
    }

    async close(): Promise<void> {
        if (this.closed) return
        this.closed = true
        for (const controller of this.activeAborts) {
            controller.abort()
        }
        this.activeAborts.clear()
        await new Promise<void>((resolve) => {
            this.server.close(() => resolve())
            if (typeof this.server.closeAllConnections === 'function') {
                this.server.closeAllConnections()
            }
        })
    }

    private resolveUpstream(pathname: string, incomingAuthStyle: IncomingAuthStyle): {
        upstreamUrl: string
        authHeaderName: 'Authorization' | 'x-api-key' | 'x-goog-api-key'
        authHeaderValue: string
        parsedModel?: string | null
    } | { errorStatus: number; errorType: string; errorMessage: string } {
        if (pathname === '/claude' || pathname.startsWith('/claude/')) {
            const upstream = this.claudeUpstream
            if (!upstream) {
                return { errorStatus: 503, errorType: 'api_error', errorMessage: 'No Claude gateway is configured for this session' }
            }
            if (isSelfUpstream(upstream.baseUrl, this.port)) {
                return { errorStatus: 502, errorType: 'api_error', errorMessage: 'Refusing to forward session proxy back to itself' }
            }
            const rest = pathname.slice('/claude'.length)
            const authHeaderName = upstream.authEnvName === 'ANTHROPIC_API_KEY' ? 'x-api-key' : 'Authorization'
            const authHeaderValue = authHeaderName === 'Authorization' ? `Bearer ${upstream.apiKey}` : upstream.apiKey
            return {
                upstreamUrl: `${normalizeRoot(upstream.baseUrl)}${rest}`,
                authHeaderName,
                authHeaderValue,
            }
        }

        if (pathname.startsWith('/dsh/')) {
            const afterPrefix = pathname.slice('/dsh/'.length)
            const slashIdx = afterPrefix.indexOf('/')
            const rawRoute = slashIdx === -1 ? afterPrefix : afterPrefix.slice(0, slashIdx)
            const rest = slashIdx === -1 ? '' : afterPrefix.slice(slashIdx)
            let route: string
            try {
                route = decodeURIComponent(rawRoute)
            } catch {
                return { errorStatus: 400, errorType: 'invalid_request_error', errorMessage: 'Malformed route name' }
            }
            const upstream = this.dshUpstreams.get(route)
            if (!upstream) {
                return { errorStatus: 404, errorType: 'not_found_error', errorMessage: 'Unknown session model route' }
            }
            if (isSelfUpstream(upstream.baseUrl, this.port)) {
                return { errorStatus: 502, errorType: 'api_error', errorMessage: 'Refusing to forward session proxy back to itself' }
            }
            return {
                upstreamUrl: `${normalizeRoot(upstream.baseUrl)}${rest}`,
                ...upstreamAuth(incomingAuthStyle, upstream.apiKey),
            }
        }

        return { errorStatus: 404, errorType: 'not_found_error', errorMessage: 'Unknown session proxy path' }
    }

    /**
     * Where a request on the fixed route goes: to the hub's entry of the
     * gateway its model is on, with the session's token where the request
     * carried this proxy's token.
     */
    private fixedRouteUpstream(rest: string, style: IncomingAuthStyle, body: Buffer | null): ReturnType<SessionModelProxy['resolveUpstream']> {
        let model: string | null = null
        if (body && body.length > 0) {
            try {
                const parsed = JSON.parse(body.toString('utf8')) as { model?: unknown }
                if (typeof parsed.model === 'string') model = parsed.model
            } catch {
                // A body that is not JSON names no model.
            }
        }
        const target = model ? this.fixedModels?.get(model) : undefined
        if (!target) {
            // The model's name is the agent's own input and no secret; it is cut, never echoed whole.
            return model
                ? { errorStatus: 404, errorType: 'not_found_error', errorMessage: `The fixed route of this session does not list the model "${model.slice(0, 100)}"` }
                : { errorStatus: 404, errorType: 'not_found_error', errorMessage: 'The fixed route of this session is not in use' }
        }
        const auth = upstreamAuth(style, target.apiKey)
        return { upstreamUrl: `${target.baseUrl}${rest}`, authHeaderName: auth.authHeaderName, authHeaderValue: auth.authHeaderValue, parsedModel: sanitizeHeaderModel(model) }
    }

    private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
        // Reject browser-originated requests (DNS rebinding / cross-site defense).
        if (req.headers.origin !== undefined) {
            writeJsonError(res, 403, 'permission_error', 'Browser requests are not allowed on the session model proxy')
            return
        }

        const incomingAuth = extractIncomingAuth(req.headers)
        if (!incomingAuth || !safeTokenEquals(incomingAuth.token, this.token)) {
            writeJsonError(res, 401, 'authentication_error', 'Invalid session proxy token')
            return
        }

        const rawUrl = req.url ?? '/'
        const queryIdx = rawUrl.indexOf('?')
        const pathname = queryIdx === -1 ? rawUrl : rawUrl.slice(0, queryIdx)
        const search = queryIdx === -1 ? '' : rawUrl.slice(queryIdx)

        let body: Buffer | null
        try {
            body = await readRequestBody(req, this.maxRequestBodyBytes)
        } catch (error) {
            const status = (error as { statusCode?: number }).statusCode === 413 ? 413 : 400
            writeJsonError(res, status, 'invalid_request_error', status === 413 ? 'Request body too large' : 'Failed to read request body')
            return
        }

        // The fixed route is one door for several gateways: which one is said by the model in the body just read.
        const onFixedRoute = pathname === FIXED_ROUTE_PATH || pathname.startsWith(`${FIXED_ROUTE_PATH}/`)
        const resolved = onFixedRoute
            ? this.fixedRouteUpstream(pathname.slice(FIXED_ROUTE_PATH.length), incomingAuth.style, body)
            : this.resolveUpstream(pathname, incomingAuth.style)
        if ('errorStatus' in resolved) {
            writeJsonError(res, resolved.errorStatus, resolved.errorType, resolved.errorMessage)
            return
        }

        const headers = copyRequestHeaders(req.headers)
        headers[resolved.authHeaderName] = resolved.authHeaderValue

        const abortController = new AbortController()
        this.activeAborts.add(abortController)
        const onClientGone = () => {
            if (!res.writableEnded) {
                abortController.abort()
            }
        }
        // Node reports a client that gave up as "close" on the response. Bun's node:http does not once
        // the request's body has been read (Bun 1.3.14 on macOS, measured 2026-12-05; other builds
        // report it): nothing fires and writes keep succeeding, so these tell of a client that gave up
        // only under Node or such a build. Under Bun the wrapper
        // says so itself when the turn is cancelled (`abortInFlight`).
        res.on('close', onClientGone)
        req.on('aborted', onClientGone)
        req.socket.on('close', onClientGone)
        // A connection an agent keeps using must not collect one listener per call.
        const forgetClient = () => {
            req.off('aborted', onClientGone)
            req.socket.off('close', onClientGone)
        }

        try {
            // The entry the runner is on now comes first (OPT-10): the runner publishes it (`active-hub-entry.json`),
            // and a session that outlives one of the runner's switches goes on to the entry that works now rather
            // than the one its plan was built on (onTheEntryTheRunnerIsOn).
            const dynamicUpstreamUrl = this.onTheEntryTheRunnerIsOn(resolved.upstreamUrl)
            if (isSelfUpstream(dynamicUpstreamUrl, this.port)) {
                writeJsonError(res, 502, 'api_error', 'Refusing to forward session proxy back to itself')
                return
            }
            const rawBodyView = body === null ? undefined : asZeroCopyUint8Array(body)
            const zstdAvailable = hasZstdSupport()
            let compressedReady = false
            let compressedBody: Uint8Array | null = null
            let modelReady = resolved.parsedModel !== undefined
            let parsedModel: string | null = resolved.parsedModel ?? null
            /** What the last entry asked threw when none could be connected to. */
            let failure: unknown
            /**
             * Where the request goes, in order: its address on the entry it is on now, then the same path on each of the
             * hub's other entries. An entry that could not be connected to lately is left out — unless nothing else is
             * left, when every entry is tried rather than none. Only a connection that comes to nothing (refused, a name
             * that does not resolve, a timeout, a connection that breaks before any answer) moves the request on: an entry
             * that answers, with whatever status, has answered. An entry that would be this proxy itself is not tried:
             * it could only answer with a loop.
             *
             * Says what answered, or `undefined` when no entry could be connected to.
             */
            const askEntries = async (): Promise<Awaited<ReturnType<typeof fetch>> | undefined> => {
                const candidates = this.entryCandidatesFor(dynamicUpstreamUrl).filter((url) => !isSelfUpstream(url, this.port))
                const notSetAside = candidates.filter((url) => !this.entryHeldDown(url))
                const attempts = notSetAside.length > 0 ? notSetAside : candidates
                let answer: Awaited<ReturnType<typeof fetch>> | undefined
                for (const [index, attemptUrl] of attempts.entries()) {
                    try {
                        const caps = zstdAvailable ? this.getRelayCaps(attemptUrl) : null
                        let attemptHeaders = headers
                        let attemptBody: Uint8Array<ArrayBuffer> | undefined = rawBodyView
                        if (caps && (caps.has(MODEL_RELAY_CAP_REQ_ZSTD) || caps.has(MODEL_RELAY_CAP_DOWN_ZSTD))) {
                            attemptHeaders = { ...headers }
                            if (caps.has(MODEL_RELAY_CAP_DOWN_ZSTD)) {
                                attemptHeaders[MODEL_RELAY_ACCEPT_ENCODING_HEADER] = 'zstd'
                            }
                            if (caps.has(MODEL_RELAY_CAP_REQ_ZSTD) && body !== null && body.byteLength >= MODEL_RELAY_REQ_ZSTD_MIN_BYTES) {
                                if (!compressedReady) {
                                    compressedReady = true
                                    const z = zstdCompressRelay(rawBodyView!, 3)
                                    if (z && z.byteLength < body.byteLength) {
                                        compressedBody = z
                                    }
                                }
                                if (compressedBody) {
                                    if (!modelReady) {
                                        modelReady = true
                                        parsedModel = extractModelName(body)
                                    }
                                    attemptHeaders[MODEL_RELAY_BODY_ENCODING_HEADER] = 'zstd'
                                    attemptHeaders[MODEL_RELAY_RAW_BYTES_HEADER] = String(body.byteLength)
                                    if (parsedModel) {
                                        attemptHeaders[MODEL_RELAY_MODEL_HEADER] = parsedModel
                                    }
                                    attemptBody = asZeroCopyUint8Array(compressedBody)
                                }
                            }
                        }
                        answer = await this.fetchImpl(`${attemptUrl}${search}`, {
                            method: req.method ?? 'POST',
                            headers: attemptHeaders,
                            // Zero-copy view over the bounded request buffer (safe across entry retries).
                            body: attemptBody,
                            signal: abortController.signal,
                            redirect: 'manual',
                        })
                        break
                    } catch (error) {
                        // The agent gave up: not the entry's doing, and nothing is retried.
                        if (abortController.signal.aborted) throw error
                        failure = error
                        this.setEntryAside(attemptUrl, error, index + 1 < attempts.length)
                    }
                }
                return answer
            }

            let upstreamRes = await askEntries()
            if (upstreamRes === undefined && failure !== undefined && !abortController.signal.aborted && this.upstreamWaitMs > 0) {
                // No entry could be connected to: that is the line down, not the gateway's answer. The request is held
                // and the entries are tried again — an entry that answers, with whatever status, ends the hold — until
                // the wait runs out, when the request fails as it would have at once. No further try starts after the
                // wait's end; a try that started before it is allowed to finish.
                const wait = waitUntil(UPSTREAM_WAIT_SOURCE, this.now() + this.upstreamWaitMs, 'settle')
                const heldSince = this.now()
                const lastCode = (failure as { code?: unknown } | null)?.code
                logger.info(
                    `[session-proxy] No upstream could be connected to${typeof lastCode === 'string' ? ` (${lastCode})` : ''}`
                    + `; the request is held for up to ${Math.round(this.upstreamWaitMs / 1000)} s and they are tried again`
                )
                for (let retry = 1; upstreamRes === undefined; retry += 1) {
                    await holdFor(Math.min(upstreamRetryDelayMs(retry, this.upstreamRetryDelaysMs), waitRemainingMs(wait, this.now())), abortController.signal)
                    if (abortController.signal.aborted || waitExpired(wait, this.now())) break
                    upstreamRes = await askEntries()
                }
                const heldForSeconds = Math.round((this.now() - heldSince) / 1000)
                if (upstreamRes !== undefined) {
                    logger.info(`[session-proxy] An upstream answered again after the request had been held for ${heldForSeconds} s; it goes on`)
                } else if (!abortController.signal.aborted) {
                    logger.info(`[session-proxy] Still no upstream after ${heldForSeconds} s; the request is answered with a failure`)
                }
            }
            if (upstreamRes === undefined) throw failure

            const responseHeaders: Record<string, string | string[]> = {}
            upstreamRes.headers.forEach((value, key) => {
                const lower = key.toLowerCase()
                if (STRIPPED_RESPONSE_HEADERS.has(lower) || lower.startsWith('x-berry-relay-')) return
                const existing = responseHeaders[key]
                if (existing === undefined) {
                    responseHeaders[key] = value
                } else if (Array.isArray(existing)) {
                    existing.push(value)
                } else {
                    responseHeaders[key] = [existing, value]
                }
            })

            res.writeHead(upstreamRes.status, responseHeaders)

            if (!upstreamRes.body) {
                res.end()
                return
            }

            const reader = upstreamRes.body.getReader()
            try {
                while (true) {
                    const { done, value } = await reader.read()
                    if (done) break
                    if (res.destroyed || res.writableEnded) {
                        await reader.cancel().catch(() => undefined)
                        break
                    }
                    if (!res.write(value)) {
                        await new Promise<void>((resolve) => {
                            const onDone = () => {
                                res.off('drain', onDone)
                                res.off('close', onDone)
                                resolve()
                            }
                            res.once('drain', onDone)
                            res.once('close', onDone)
                        })
                    }
                }
            } finally {
                reader.releaseLock()
            }

            if (!res.writableEnded) {
                res.end()
            }
        } catch (error) {
            if (abortController.signal.aborted) {
                if (!res.writableEnded) {
                    res.destroy()
                }
                return
            }
            // Never log upstream keys or raw request/response bodies.
            const code = (error as { code?: unknown } | null)?.code
            logger.debug(`[session-proxy] Upstream request failed (${pathname}${typeof code === 'string' ? ` ${code}` : ''})`)
            if (!res.headersSent) {
                writeJsonError(res, 502, 'api_error', 'Upstream model gateway request failed', { [PROXY_OWN_FAILURE_HEADER]: PROXY_OWN_FAILURE })
            } else if (!res.writableEnded) {
                res.destroy()
            }
        } finally {
            forgetClient()
            res.off('close', onClientGone)
            this.activeAborts.delete(abortController)
        }
    }
}
