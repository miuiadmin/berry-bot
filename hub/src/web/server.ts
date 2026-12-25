import { createUnifiedUsage } from './unifiedUsage'
import { enrolled, rolloutPercent } from './apiRollout'
import { readHubEnv } from '../config/environment'
import { BUILD } from '@berry/protocol/buildInfo'
import { publishEmbeddedWeb, publishedWebBuild } from './publishEmbeddedWeb'
import { Hono, type Context, type MiddlewareHandler } from 'hono'
import { compress } from 'hono/compress'
import { cors } from 'hono/cors'
import { logger } from 'hono/logger'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { serveStatic } from 'hono/bun'
import { getConfiguration } from '../configuration'
import { API_VERSION, API_VERSION_HEADER, FOLLOW_SESSION_REDIRECTS_HEADER, PROTOCOL_VERSION } from '@berry/protocol'
import { buildGeminiLiveSetupMessage, QWEN_REALTIME_MODEL } from '@berry/protocol/voice'
import { TELEMETRY_SELF_HEADER, TELEMETRY_TRACE_HEADER } from '@berry/protocol/telemetry'
import { getProviderEnvironment } from '../config/providerCredentials'
import { readTitleProviderConfig } from '../sync/titleSuggestion'
import { createQwenProxyWebSocketHandler } from './qwenProxyHandler'
import { decodeVoiceSystemPromptParam } from '../voiceSystemPromptParam'
import type { SyncEngine } from '../sync/syncEngine'
import { HUB_CLOCK_HEADER } from './listJobState'
import { createAuthMiddleware, type WebAppEnv } from './middleware/auth'
import { createAuthRoutes } from './routes/auth'
import { createBindRoutes } from './routes/bind'
import {
    createPasskeyLoginRoutes,
    createPasskeyManagementRoutes,
    nativePasskeyConfigFromEnv,
    PasskeyChallengeStore
} from './routes/passkey'
import { createEventsRoutes } from './routes/events'
import { createFeaturesRoutes } from './routes/features'
import { createBootstrapRoutes } from './routes/bootstrap'
import { createSessionsRoutes } from './routes/sessions'
import { createMessagesRoutes } from './routes/messages'
import { createAgentProfileRoutes } from './agentDirectory'
import { createCommandRoutes } from './routes/commands'
import { createSessionTaskRoutes } from './routes/sessionTasks'
import { createBotRoutes } from './routes/bots'
import { createPermissionsRoutes } from './routes/permissions'
import { createMachinesRoutes } from './routes/machines'
import { createStorageRoutes } from './routes/storage'
import { createUsageRoutes } from './routes/usage'
import { createActivityRoutes } from './routes/activity'
import { createGitRoutes } from './routes/git'
import { createCliRoutes } from './routes/cli'
import { BlobRendezvous, createBlobTransferRoutes } from './blobRendezvous'
import { createCodexDesktopRoutes } from './routes/codexDesktop'
import { createLocalSessionRoutes } from './routes/localSessions/createLocalSessionRoutes'
import { PI_LOCAL_SESSION_SOURCE, OPENCODE_LOCAL_SESSION_SOURCE, CLAUDE_LOCAL_SESSION_SOURCE, DSH_LOCAL_SESSION_SOURCE } from './routes/localSessions/sources'
import { createCursorLocalSessionRoutes } from './routes/cursorLocalSessions'
import { createPushRoutes } from './routes/push'
import { createDevicesRoutes } from './routes/devices'
import { createVoiceRoutes } from './routes/voice'
import { createHubSettingsRoutes } from './routes/hubSettings'
import { createAgentModelConfigRoutes } from './routes/agentModelConfig'
import { createModelCatalogRoutes } from './routes/modelCatalog'
import { createMaintenanceRoutes } from './routes/maintenance'
import { HubUpgradeService } from '../hubUpgrade/service'
import { createGithubProxyRoutes } from './routes/githubProxy'
import { createModelCallRoutes, type ClientOf } from './routes/modelRelay'
import { MODEL_RELAY_MAX_BODY_BYTES, MODEL_RELAY_RUNNER_PATH } from '@berry/protocol/modelCatalog'
import type { ModelRelayService } from '../relay/modelRelay'
import { createWorkGraphRoutes } from './routes/workGraph'
import { createTelemetryRoutes } from './routes/telemetry'
import { isReadOnlyPost, timelineCapabilities } from './timelinePolicy'
import {
    createPerfTimingMiddleware,
    isLowValueEndpointPath,
    shouldSkipLowValueRequest
} from './perfTimingMiddleware'
import type { SSEManager } from '../sse/sseManager'
import type { VisibilityTracker } from '../visibility/visibilityTracker'
import type { Server as BunServer, ServerWebSocket } from 'bun'
import { applyDefaultWsCompression } from './wsCompression'
import { acceptsGzip } from './sseCompression'
import type { Server as SocketEngine } from '@socket.io/bun-engine'
import { jwtVerify } from 'jose'
import type { WebSocketData } from '@socket.io/bun-engine'
import { loadEmbeddedAssetMap, type EmbeddedWebAsset } from './embeddedAssets'
import {
    StaticCompressionCache,
    tryServeCompressedDistAsset,
    tryServeCompressedEmbeddedAsset
} from './staticCompression'
import { isBunCompiled } from '../utils/bunCompiled'
import type { OnlineMessagePruner, Store } from '../store'
import { isLockError, saysLocked } from '../store/lockError'

// Normalise upstream close codes before forwarding to the browser client.
// Codes 1005/1006/1015 are reserved and cannot be sent in a close frame;
// abnormal upstream drops commonly produce 1006, which would throw on clientWs.close().
function toClientCloseCode(code: number): number {
    return code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006 && code !== 1015
        ? code
        : 1011
}

function decodeWsText(message: string | ArrayBuffer | Uint8Array): string {
    if (typeof message === 'string') return message
    const bytes = message instanceof Uint8Array ? message : new Uint8Array(message)
    return new TextDecoder().decode(bytes)
}

function isGeminiSetupFrame(message: string | ArrayBuffer | Uint8Array): boolean {
    try {
        const parsed = JSON.parse(decodeWsText(message)) as unknown
        return parsed !== null && typeof parsed === 'object' && 'setup' in (parsed as object)
    } catch {
        return false
    }
}

function isGeminiSetupCompleteFrame(message: string | ArrayBuffer | Uint8Array): boolean {
    try {
        const parsed = JSON.parse(decodeWsText(message)) as unknown
        return parsed !== null && typeof parsed === 'object' && 'setupComplete' in (parsed as object)
    } catch {
        return false
    }
}

const MAX_GEMINI_PENDING_BYTES = 1024 * 1024 // 1 MiB — rejects setup-window floods
function frameByteSize(msg: string | ArrayBuffer | Uint8Array): number {
    return typeof msg === 'string' ? msg.length : (msg as ArrayBuffer | Uint8Array).byteLength
}

// Gemini Live WebSocket proxy — relays browser WS to Google, bypassing region restrictions
function createGeminiProxyWebSocketHandler() {
    const GEMINI_WS_BASE = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent'
    const upstreamMap = new WeakMap<ServerWebSocket<unknown>, WebSocket>()
    // pendingMap holds queued client frames until Google acknowledges setup via setupComplete.
    // Flushed on setupComplete; until then message() queues rather than forwards.
    const pendingMap = new WeakMap<ServerWebSocket<unknown>, Array<string | ArrayBuffer | Uint8Array>>()
    const pendingBytesMap = new WeakMap<ServerWebSocket<unknown>, number>()

    return {
        open(clientWs: ServerWebSocket<unknown>) {
            const data = clientWs.data as {
                _geminiProxy: boolean
                apiKey: string
                language?: string
                voiceName?: string
                systemInstruction?: string
                affectiveDialog?: boolean
            }
            const upstreamUrl = `${process.env.GEMINI_LIVE_WS_URL || GEMINI_WS_BASE}?key=${encodeURIComponent(data.apiKey)}`
            const pending: Array<string | ArrayBuffer | Uint8Array> = []
            pendingMap.set(clientWs, pending)
            pendingBytesMap.set(clientWs, 0)

            const upstream = new WebSocket(upstreamUrl)
            upstreamMap.set(clientWs, upstream)

            upstream.onopen = () => {
                // Hub-owned setup only — never forward client setup (prevents generic Gemini proxy abuse).
                // Do NOT flush pending here: wait for Google's setupComplete before forwarding client frames.
                upstream.send(JSON.stringify(buildGeminiLiveSetupMessage(
                    data.language,
                    data.voiceName,
                    data.systemInstruction,
                    { affectiveDialog: data.affectiveDialog }
                )))
            }
            upstream.onmessage = (event) => {
                try {
                    if (clientWs.readyState === 1) {
                        clientWs.send(typeof event.data === 'string' ? event.data : new Uint8Array(event.data as ArrayBuffer))
                    }
                } catch { /* client gone */ }
                // Flush queued client frames only after Google acknowledges setup.
                const pending = pendingMap.get(clientWs)
                if (pending && isGeminiSetupCompleteFrame(event.data as string | ArrayBuffer)) {
                    pendingMap.delete(clientWs)
                    pendingBytesMap.delete(clientWs)
                    for (const queued of pending) {
                        try { upstream.send(queued) } catch { /* upstream gone */ }
                    }
                }
            }
            upstream.onerror = () => {
                pendingMap.delete(clientWs)
                pendingBytesMap.delete(clientWs)
                try { clientWs.close(1011, 'Upstream error') } catch { /* */ }
            }
            upstream.onclose = (event) => {
                pendingMap.delete(clientWs)
                pendingBytesMap.delete(clientWs)
                try { clientWs.close(toClientCloseCode(event.code), event.reason || 'Upstream closed') } catch { /* client gone */ }
                upstreamMap.delete(clientWs)
            }
        },
        message(clientWs: ServerWebSocket<unknown>, message: string | ArrayBuffer | Uint8Array) {
            if (isGeminiSetupFrame(message)) {
                try { clientWs.close(1008, 'Client-provided Gemini setup is not allowed') } catch { /* */ }
                return
            }
            const upstream = upstreamMap.get(clientWs)
            const pending = pendingMap.get(clientWs)
            if (pending) {
                // Still awaiting setupComplete — queue, but cap to prevent setup-window floods.
                const total = (pendingBytesMap.get(clientWs) ?? 0) + frameByteSize(message)
                if (total > MAX_GEMINI_PENDING_BYTES) {
                    try { clientWs.close(1009, 'Setup-window frame budget exceeded') } catch { /* */ }
                    return
                }
                pendingBytesMap.set(clientWs, total)
                pending.push(message)
            } else if (upstream?.readyState === WebSocket.OPEN) {
                upstream.send(message)
            }
        },
        close(clientWs: ServerWebSocket<unknown>, code: number, reason: string) {
            const upstream = upstreamMap.get(clientWs)
            pendingMap.delete(clientWs)
            pendingBytesMap.delete(clientWs)
            if (upstream) {
                try { upstream.close(toClientCloseCode(code), (reason || 'Client closed').slice(0, 123)) } catch { /* */ }
                upstreamMap.delete(clientWs)
            }
        }
    }
}

// Qwen Realtime WebSocket proxy — bridges browser (no custom headers) to DashScope
// (requires Authorization header). Implementation extracted to `./qwenProxyHandler` so
// the ack-gating behaviour is unit-testable; `createQwenProxyWebSocketHandler` is imported above.

function findWebappDistDir(): { distDir: string; indexHtmlPath: string } {
    const candidates = [
        join(process.cwd(), '..', 'web', 'dist'),
        join(import.meta.dir, '..', '..', '..', 'web', 'dist'),
        join(process.cwd(), 'web', 'dist')
    ]

    for (const distDir of candidates) {
        const indexHtmlPath = join(distDir, 'index.html')
        if (existsSync(indexHtmlPath)) {
            return { distDir, indexHtmlPath }
        }
    }

    const distDir = candidates[0]
    return { distDir, indexHtmlPath: join(distDir, 'index.html') }
}

const COMPRESSIBLE_CONTENT_TYPE_REGEX =
    /^\s*(?:text\/(?!event-stream(?:[;\s]|$))[^;\s]+|application\/(?:javascript|json|xml|xml-dtd|ecmascript|dart|postscript|rtf|tar|toml|vnd\.dart|vnd\.ms-fontobject|vnd\.ms-opentype|wasm|x-httpd-php|x-javascript|x-ns-proxy-autoconfig|x-sh|x-tar|x-virtualbox-hdd|x-virtualbox-ova|x-virtualbox-ovf|x-virtualbox-vbox|x-virtualbox-vdi|x-virtualbox-vhd|x-virtualbox-vmdk|x-www-form-urlencoded)|font\/(?:otf|ttf)|image\/(?:bmp|vnd\.adobe\.photoshop|vnd\.microsoft\.icon|vnd\.ms-dds|x-icon|x-ms-bmp)|message\/rfc822|model\/gltf-binary|x-shader\/x-fragment|x-shader\/x-vertex|[^;\s]+?\+(?:json|text|xml|yaml))(?:[;\s]|$)/i

function isCompressibleContentType(contentType: string | null): boolean {
    return Boolean(contentType && COMPRESSIBLE_CONTENT_TYPE_REGEX.test(contentType))
}

function withVaryAcceptEncoding(response: Response): Response {
    const existing = response.headers.get('Vary')
    if (
        existing?.trim() === '*' ||
        existing?.split(',').some((part) => part.trim().toLowerCase() === 'accept-encoding')
    ) {
        return response
    }
    const nextVary = existing ? `${existing}, Accept-Encoding` : 'Accept-Encoding'
    try {
        response.headers.set('Vary', nextVary)
        return response
    } catch {
        const headers = new Headers(response.headers)
        headers.set('Vary', nextVary)
        return new Response(response.body, {
            status: response.status,
            statusText: response.statusText,
            headers
        })
    }
}

export function getStaticCacheHeaders(requestPath: string, options?: { spaFallback?: boolean }): Record<string, string> {
    if (!options?.spaFallback && requestPath === '/sw.js') {
        return {
            'Cache-Control': 'no-store, no-cache, must-revalidate',
            'CDN-Cache-Control': 'no-store',
            'Cloudflare-CDN-Cache-Control': 'no-store'
        }
    }
    if (!options?.spaFallback && requestPath.startsWith('/assets/fonts/')) {
        // copyKaTeXFonts (web/vite.config.ts) copies the katex fonts into
        // assets/fonts/ under their original, non-content-hashed names — the
        // only non-hashed family under /assets/ — so they must not get the
        // blanket immutable rule: a katex upgrade can revise a same-named
        // font, and immutable would pin stale bytes for up to a year in the
        // browser HTTP cache, the SW precache and any CDN edge that respects
        // origin max-age. (Upstream PR #2484.)
        return {
            'Cache-Control': 'public, max-age=86400'
        }
    }
    if (!options?.spaFallback && requestPath.startsWith('/assets/')) {
        return {
            'Cache-Control': 'public, max-age=31536000, immutable'
        }
    }
    if (
        options?.spaFallback ||
        requestPath === '/' ||
        requestPath === '/index.html' ||
        requestPath === '/404.html' ||
        requestPath === '/manifest.webmanifest'
    ) {
        return {
            'Cache-Control': 'no-cache'
        }
    }
    return {}
}

function isApiOrCliPath(path: string): boolean {
    return path === '/api' || path.startsWith('/api/') || path === '/cli' || path.startsWith('/cli/')
}

function isAssetsPath(path: string): boolean {
    return path === '/assets' || path.startsWith('/assets/')
}

async function serveEmbeddedAsset(
    asset: EmbeddedWebAsset,
    method: string,
    options?: {
        spaFallback?: boolean
        acceptEncoding?: string
        embeddedAssetMap?: Map<string, EmbeddedWebAsset>
        staticCompressionCache?: StaticCompressionCache
    }
): Promise<Response> {
    const cacheHeaders = getStaticCacheHeaders(asset.path, options)
    if (!options?.spaFallback && options?.embeddedAssetMap && options?.staticCompressionCache) {
        const compressed = await tryServeCompressedEmbeddedAsset({
            asset,
            embeddedAssetMap: options.embeddedAssetMap,
            method,
            acceptEncoding: options.acceptEncoding,
            cacheHeaders,
            cache: options.staticCompressionCache
        })
        if (compressed) {
            return compressed
        }
    }

    const headers: Record<string, string> = {
        'Content-Type': asset.mimeType,
        ...cacheHeaders
    }

    if (method === 'HEAD') {
        return new Response(null, { status: 200, headers })
    }

    return new Response(Bun.file(asset.sourcePath), {
        headers
    })
}

export function createFilteredRequestLogger(
    printFn: (str: string, ...rest: string[]) => void = console.log,
    options?: { now?: () => number }
): MiddlewareHandler<WebAppEnv> {
    const honoLogger = logger(printFn)
    const now = options?.now ?? (() => performance.now())
    return async (c, next) => {
        const path = c.req.path
        if (!isLowValueEndpointPath(path)) {
            return honoLogger(c, next)
        }
        const startedAt = now()
        try {
            await next()
        } finally {
            const totalMs = now() - startedAt
            const status = c.res?.status ?? 0
            if (!shouldSkipLowValueRequest(path, status, totalMs)) {
                const elapsed = totalMs < 1000
                    ? `${Math.round(totalMs)}ms`
                    : `${(totalMs / 1000).toFixed(2)}s`
                printFn(`--> ${c.req.method} ${path} ${status} ${elapsed}`)
            }
        }
    }
}

/** The answer to what failed only because the database is in another process's hands: 503, and when to come back. */
function refusedByTheDatabase(c: Context<WebAppEnv>, retryAfter: number, detail?: string): Response {
    const refused = c.json({
        error: 'database_busy',
        message: DATABASE_BUSY_MESSAGE,
        retryAfterSeconds: retryAfter,
        ...(detail === undefined ? {} : { detail }),
    }, 503)
    refused.headers.set('Retry-After', String(retryAfter))
    return refused
}

const DATABASE_BUSY_MESSAGE = "The hub's database is being worked on by another process; try again in a few seconds."

/**
 * Reads the start of an answer — as far as `upToBytes`, or to its end — and gives what was read back, so that the
 * answer goes on to whoever reads it next with nothing missing: `again` is the same answer, whole.
 */
async function readTheStartOf(answer: Response, upToBytes = 4096): Promise<{ text: string; again: () => Response }> {
    if (answer.body === null) return { text: '', again: () => new Response(null, answer) }
    const reader = answer.body.getReader()
    const read: Uint8Array[] = []
    const decoder = new TextDecoder()
    let text = ''
    let size = 0
    let ended = false
    while (size < upToBytes) {
        let done: boolean
        let value: Uint8Array | undefined
        try {
            ;({ done, value } = await reader.read())
        } catch {
            // Said nothing that could be read; what was read is what there is.
            ended = true
            break
        }
        if (done) {
            ended = true
            break
        }
        if (value) {
            read.push(value)
            size += value.byteLength
            text += decoder.decode(value, { stream: true })
        }
    }
    const again = (): Response => new Response(new ReadableStream<Uint8Array>({
        start(controller) {
            for (const piece of read) controller.enqueue(piece)
            if (ended) controller.close()
        },
        async pull(controller) {
            try {
                const { done, value } = await reader.read()
                if (done) controller.close()
                else controller.enqueue(value)
            } catch (error) {
                controller.error(error)
            }
        },
        cancel(reason) {
            return reader.cancel(reason)
        }
    }), answer)
    return { text, again }
}

export function createWebApp(options: {
    getSyncEngine: () => SyncEngine | null
    getSseManager: () => SSEManager | null
    getVisibilityTracker: () => VisibilityTracker | null
    jwtSecret: Uint8Array
    store: Store
    vapidPublicKey: string
    corsOrigins?: string[]
    embeddedAssetMap: Map<string, EmbeddedWebAsset> | null
    distDir?: string
    relayMode?: boolean
    officialWebUrl?: string
    /** Calls between runners: the entry sessions' proxies call, and each runner's relay socket. */
    modelRelay?: ModelRelayService | null
    /** Where a call to the entry came from, for the entry's own rate limit. */
    entryClientOf?: ClientOf
    /** One-time ticket pipe for raw binary CLI <-> client streaming bypass (`R3-13`). */
    blobRendezvous?: BlobRendezvous
    /** Optional online message pruner exposed via `/api/maintenance/db-prune`. */
    onlineMessagePruner?: OnlineMessagePruner | null
}): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()
    const blobRendezvous = options.blobRendezvous ?? new BlobRendezvous()

    // Hub-plane perf timing (telemetry P0): outermost so the sample spans the
    // whole stack (CORS, auth, handlers, compression). Fail-silent; skips the
    // non-API planes and SDK self-uploads (TELEMETRY_SELF_HEADER) so telemetry
    // never feeds back on itself. Mounted before logger() on purpose.
    app.use('*', createPerfTimingMiddleware((sample) => {
        options.store.telemetry.recordHubSample(sample)
    }))

    app.use('*', createFilteredRequestLogger())

    const configuration = getConfiguration()
    const corsOrigins = options.corsOrigins ?? configuration.corsOrigins
    const corsOriginOption = corsOrigins.includes('*') ? '*' : corsOrigins
    const corsMiddleware = cors({
        origin: corsOriginOption,
        allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
        // last-event-id: browsers attach it to EventSource reconnects for
        // SSE replay; allow it in case a browser preflights the request.
        // if-none-match: conditional GETs against weak-ETag endpoints.
        // x-berry-telemetry / x-berry-trace-id: telemetry SDK upload + trace
        // echo (cross-origin web apps need them in the preflight allowlist).
        allowHeaders: [
            'authorization',
            'content-type',
            'if-none-match',
            'last-event-id',
            FOLLOW_SESSION_REDIRECTS_HEADER,
            TELEMETRY_SELF_HEADER,
            TELEMETRY_TRACE_HEADER
        ],
        // ETag: weak validators on the read-shaped GETs. x-berry-server-time:
        // the hub clock of the answer, which is the only place a `304` can
        // carry it (no body) and the only clock a client may age
        // `attachedJobLiveUntil` against (see `HUB_CLOCK_HEADER`).
        exposeHeaders: ['ETag', HUB_CLOCK_HEADER, API_VERSION_HEADER],
        // Cache preflight responses for 24h so cross-origin fallback entries
        // don't pay an extra OPTIONS RTT every 5 seconds (OPT-26).
        maxAge: 86400
    })
    app.use('/health', corsMiddleware)
    app.use('/api/*', corsMiddleware)
    app.use('/cli/*', corsMiddleware)

    // Gzip JSON API and Web static asset responses (HTML, JS, CSS, SVG, TTF,
    // manifest). /cli/* stays uncompressed and /api/events uses sync-flushed
    // compression in compressSseResponse while skipping hono/compress via
    // Transfer-Encoding. Gated on acceptsGzip so `gzip;q=0` refusals are honored,
    // and adds Vary: Accept-Encoding so caches never mix representations.
    const gzipCompress = compress({ encoding: 'gzip' })
    app.use('*', async (c, next) => {
        if (c.req.path === '/cli' || c.req.path.startsWith('/cli/')) {
            return next()
        }
        if (acceptsGzip(c.req.header('Accept-Encoding'))) {
            await gzipCompress(c, next)
        } else {
            await next()
        }

        const contentEncoding = c.res.headers.get('Content-Encoding')
        const shouldVary = contentEncoding === 'gzip' || contentEncoding === 'br' || (
            !contentEncoding &&
            !c.res.headers.has('Transfer-Encoding') &&
            isCompressibleContentType(c.res.headers.get('Content-Type'))
        )
        if (shouldVary) {
            c.res = withVaryAcceptEncoding(c.res)
        }
    })

    // The web's plane (`/api/*`) and the database being in another process's hands (`store/writeGate.ts`).
    //
    // A request that may write lets the gate ask, just before, whether the database can be written now, so that
    // the gate knows when it cannot: it then keeps every statement from waiting on the lock for five seconds —
    // which would hold the whole hub, not only this request — and the request fails at once (50 ms, 500 at first).
    // The request itself is never refused for its method: logging in writes nothing, and nothing is held for the
    // database.
    //
    // What fails because of the lock is answered `503` with `Retry-After` (`database_busy`): an error no handler
    // caught (`onError` below, on every plane), and — here, on this plane — the answer of a handler that caught it
    // and answered it itself, as the hub's routes do (a 409 or a 500 with the message): recognised by the answer
    // saying so, while the gate knows the database is held. Any other answer is left as it was, and so is what the
    // hub only passes on from elsewhere (`/cli/*`: a runner's proxy entry, the raw streams).
    const writeGate = options.store.writeGate
    let rewritesSinceLastLine = 0
    let lastSaidAt = Number.NEGATIVE_INFINITY
    app.use('*', async (c, next) => {
        const path = c.req.path
        if (!path.startsWith('/api/')) return next()
        if (
            c.req.method !== 'GET' && c.req.method !== 'HEAD' && c.req.method !== 'OPTIONS' &&
            // Skip BEGIN IMMEDIATE only for explicitly listed pure reads.
            !isReadOnlyPost(c.req.method, path)
        ) writeGate.canWrite()
        await next()
        const own = c.res
        if (own.status < 400 || !writeGate.isHolding() || !own.body) return
        // What was read is put back in front of the rest: the answer that comes out of here is read again — by the
        // compression, by the server — and must be whole.
        const { text: ownText, again } = await readTheStartOf(own)
        if (!saysLocked(ownText)) {
            c.res = again()
            return
        }
        const retryAfter = writeGate.retryAfterSeconds()
        rewritesSinceLastLine += 1
        const now = Date.now()
        if (now - lastSaidAt >= 10_000) {
            lastSaidAt = now
            console.warn(`[STORE] ${rewritesSinceLastLine} request(s) on this plane met the database in another process's hands and are answered 503 with Retry-After instead (last: ${c.req.method} ${path} — ${own.status})`)
            rewritesSinceLastLine = 0
        }
        c.res = refusedByTheDatabase(c, retryAfter, ownText.slice(0, 200))
    })
    // An error about a lock that no handler caught used to be a 500. It says nothing about the request: the same
    // one goes through once the database can be written. Anything else is answered as it always was.
    app.onError((error, c) => {
        if (!isLockError(error)) {
            console.error(error)
            return c.text('Internal Server Error', 500)
        }
        const retryAfter = writeGate.retryAfterSeconds()
        // Returned, and returned only: Hono sets the error handler's answer itself, and an answer set twice is a
        // body read twice (`ReadableStream has already been used`, and the caller gets a 500).
        return refusedByTheDatabase(c, retryAfter)
    })

    // Health check endpoint (no auth required).
    // Capabilities are additive so older clients can ignore unknown fields.
    app.get('/health', (c) => {
        const percent = rolloutPercent()
        c.header('Cache-Control', 'no-store')
        c.header(API_VERSION_HEADER, String(API_VERSION))
        return c.json({
            status: 'ok',
            apiVersion: API_VERSION,
            protocolVersion: PROTOCOL_VERSION,
            // What build this is, when the one who installed it said: a hub's binary and the page it serves are one file
            // (the web assets are embedded), so this is also the page's version. Null when nothing set BERRY_BUILD_TAG —
            // the answer to "which build is live" then still needs the file's hash (2026-12-11 audit, D8).
            version: readHubEnv('BERRY_BUILD_TAG') ?? null,
            // Which commit this file was built from, and whether CI or a workstation built it (0.2.78). `version` is
            // the installer's label; this is in the executable. A production hub answering `local` is a release that
            // was never made (2026-12-25: one ran a workstation build under the release's tag).
            build: BUILD,
            // The page this Core embeds, written out for nginx (`BERRY_WEB_PUBLISH_DIR`); absent when that is off.
            ...(publishedWebBuild() ? { webBuild: publishedWebBuild() } : {}),
            capabilities: {
                workGraph: true,
                titleSuggestion: readTitleProviderConfig() !== null,
                // Calls between runners: a runner of a build that opens a relay socket looks here before it does.
                modelRelay: options.modelRelay !== null && options.modelRelay !== undefined,
                // A separate opt-in: API version alone never implies support.
                ...(percent === 100 ? timelineCapabilities() : percent > 0 ? { scopedCapabilities: 1 } : {})
            }
        })
    })

    // Calls between runners: the entry a session's proxy calls. Before the other `/cli` routes:
    // those ask for the hub's own token in `Authorization`, while the entry takes a session's token
    // wherever the caller's protocol keeps its key, and checks it itself.
    if (options.modelRelay) app.route('/cli', createModelCallRoutes(options.modelRelay, options.entryClientOf))
    // Raw binary streaming bypass: strictly authenticated by one-time 32-byte hex ticket
    // (no cookie or bearer token required; mounted ahead of bearer-gated `/cli` routes).
    app.route('/cli', createBlobTransferRoutes(blobRendezvous))
    app.route('/cli', createCliRoutes(options.getSyncEngine))

    app.route('/api', createAuthRoutes(options.jwtSecret, options.store))
    app.route('/api', createBindRoutes(options.jwtSecret, options.store))
    const passkeyDeps = {
        jwtSecret: options.jwtSecret,
        store: options.store,
        corsOrigins: () => corsOrigins,
        hubUrl: () => configuration.publicUrl,
        challenges: new PasskeyChallengeStore(),
        native: nativePasskeyConfigFromEnv()
    }
    app.route('/api', createPasskeyLoginRoutes(passkeyDeps))

    app.use('/api/*', createAuthMiddleware(options.jwtSecret))
    const usage = createUnifiedUsage()
    app.use('/api/*', usage.middleware)
    app.get('/api/client-capabilities', c => {
        c.header('Cache-Control', 'private, no-store')
        return c.json({ contract: 1, capabilities: enrolled(c) ? timelineCapabilities() : {} })
    })
    app.get('/api/diagnostics/unified-usage', c => {
        c.header('Cache-Control', 'private, no-store')
        if (c.get('namespace') !== 'default') return c.json({ error: 'Owner only' }, 403)
        if (readHubEnv('BERRY_API_OBSERVE') !== '1') return c.json({ error: 'Diagnostics disabled' }, 404)
        return c.json({ contract: 1, percent: rolloutPercent(), ...usage.snapshot() })
    })
    app.route('/api', createFeaturesRoutes())
    app.route('/api', createBootstrapRoutes(options.getSyncEngine))
    app.route('/api', createPasskeyManagementRoutes(passkeyDeps))
    app.route('/api', createEventsRoutes(options.getSseManager, options.getSyncEngine, options.getVisibilityTracker))
    app.route('/api', createSessionsRoutes(options.getSyncEngine, { blobRendezvous }))
    app.route('/api', createMessagesRoutes(options.getSyncEngine))
    app.route('/api', createAgentProfileRoutes(options.getSyncEngine))
    app.route('/api', createCommandRoutes(options.getSyncEngine, options.store))
    app.route('/api', createSessionTaskRoutes(options.getSyncEngine))
    app.route('/api', createBotRoutes(options.getSyncEngine))
    app.route('/api', createPermissionsRoutes(options.getSyncEngine))
    app.route('/api', createMachinesRoutes(options.getSyncEngine, { dataDir: configuration.dataDir, creations: options.store.creations }))
    app.route('/api', createStorageRoutes(configuration.dbPath))
    // Store wired in for the telemetryLevel PUT: the route eagerly refreshes
    // the hub-plane perf level cache after the write (review finding #1).
    app.route('/api', createHubSettingsRoutes(configuration.dataDir, options.getSyncEngine, options.store))
    app.route('/api', createAgentModelConfigRoutes(configuration.dataDir, options.getSyncEngine))
    app.route('/api', createModelCatalogRoutes(options.getSyncEngine))
    // Under /api like the rest, but in its own subtree: `/sessions/restart-all` at the top would be read as a session
    // named `restart-all` by the `/sessions/:id` routes mounted before these.
    // The GitHub reverse proxy — the Core's one mirror-related function:
    // machines that cannot reach GitHub fetch release assets through the hub
    // they are already connected to, live-streamed, nothing stored. It sits
    // outside /api/* on purpose: a release asset is public, and the runner's
    // OTA fetch carries no web session. A relay-only deployment does not
    // carry it; its role is answering calls, not fetching for others.
    if (options.relayMode !== true) {
        app.route('/', createGithubProxyRoutes())
    }

    // The Core's own upgrade service: owner-only routes, staged from the
    // signed OTA manifest and executed detached. Relay-only deployments do not
    // carry their own Core swap.
    const hubUpgrade = options.relayMode === true ? undefined : new HubUpgradeService({
        dataDir: configuration.dataDir,
        databasePath: configuration.dbPath,
        publicBaseUrl: configuration.publicUrl,
        healthUrl: `http://127.0.0.1:${configuration.listenPort}/health`,
        binaryPath: process.execPath,
        // berry-hub is the unit a current install runs; an unmigrated unit (berry-hub) overrides through
        // BERRY_HUB_UPGRADE_SERVICE (readHubEnv also honours the legacy HAPI_ name).
        serviceName: readHubEnv('BERRY_HUB_UPGRADE_SERVICE') ?? 'berry-hub',
        gateFile: readHubEnv('BERRY_HUB_UPGRADE_GATE_FILE') || null,
        store: options.store,
        abortSession: (sessionId) => {
            const engine = options.getSyncEngine()
            if (!engine) throw new Error('The sync engine is not connected')
            return engine.abortSession(sessionId)
        },
    })
    const onlineMessagePruner = options.onlineMessagePruner === undefined
        ? options.store.createOnlineMessagePruner({
            onSessionPruned: (sessionId) => options.getSyncEngine()?.refreshPrunedSession(sessionId)
        })
        : options.onlineMessagePruner
    app.route('/api/maintenance', createMaintenanceRoutes(options.getSyncEngine, hubUpgrade, onlineMessagePruner))
    app.route('/api', createUsageRoutes(options.store, options.getSyncEngine, configuration.dataDir))
    app.route('/api', createActivityRoutes(options.store))
    app.route('/api', createGitRoutes(options.getSyncEngine, { blobRendezvous }))
    // 中文注释：这里提供两类 Codex 辅助能力：扫描本地 transcript 以导入到 Berry Bot，以及按需重启 Codex Desktop 客户端。
    app.route('/api', createCodexDesktopRoutes({
        store: options.store,
        getSyncEngine: options.getSyncEngine
    }))
    // Local-session import registry: one generic route pair per mounted source
    // (Pi, OpenCode, Claude); the generic importer owns target matching,
    // atomic persistence and launch config. Codex stays on its desktop route
    // to keep the sidecar capabilities and the Codex wire schema separate.
    app.route('/api', createLocalSessionRoutes({
        store: options.store,
        getSyncEngine: options.getSyncEngine,
        sources: [PI_LOCAL_SESSION_SOURCE, OPENCODE_LOCAL_SESSION_SOURCE, CLAUDE_LOCAL_SESSION_SOURCE, DSH_LOCAL_SESSION_SOURCE]
    }))
    // Cursor: same REST pair as the registry flavors, but import runs ACP
    // prepare/verify then attaches an empty-message Berry Bot row (resume owns scrollback).
    app.route('/api', createCursorLocalSessionRoutes({
        store: options.store,
        getSyncEngine: options.getSyncEngine
    }))
    app.route('/api', createPushRoutes(options.store, options.vapidPublicKey))
    app.route('/api', createDevicesRoutes(options.store))
    app.route('/api', createVoiceRoutes({ dataDir: configuration.dataDir }))
    // Path is intentionally NOT `/api/events` — that route is the SSE stream.
    app.route('/api', createWorkGraphRoutes(options.store))
    // Telemetry ingest + owner-only read endpoints (research report §6.1).
    app.route('/api', createTelemetryRoutes(options.store, configuration.dataDir))

    // Skip static serving in relay mode, show helpful message on root
    if (options.relayMode) {
        const officialUrl = options.officialWebUrl || 'https://app.hapi.run'
        app.get('/', (c) => {
            return c.html(`<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>Berry Bot Hub</title></head>
<body style="font-family: system-ui; padding: 2rem; max-width: 600px;">
<h1>Berry Bot Hub</h1>
<p>This hub is running in relay mode. Please use the official web app:</p>
<p><a href="${officialUrl}">${officialUrl}</a></p>
<details>
<summary>Why am I seeing this?</summary>
<p style="margin-top: 0.5rem; color: #666;">
When relay mode is enabled, all traffic flows through our relay infrastructure with end-to-end encryption.
To reduce bandwidth and improve performance, the frontend is served separately
from GitHub Pages instead of through the relay tunnel.
</p>
</details>
</body>
</html>`)
        })
        return app
    }

    const staticCompressionCache = new StaticCompressionCache()

    if (options.embeddedAssetMap) {
        const embeddedAssetMap = options.embeddedAssetMap
        const indexHtmlAsset = embeddedAssetMap.get('/index.html')

        if (!indexHtmlAsset) {
            app.get('*', (c) => {
                return c.text(
                    'Embedded Mini App is missing index.html. Rebuild the executable after running bun run build:web.',
                    503
                )
            })
            return app
        }

        app.use('*', async (c, next) => {
            if (isApiOrCliPath(c.req.path)) {
                return await next()
            }

            if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
                return await next()
            }

            const lookupPath = c.req.path === '/' ? '/index.html' : c.req.path
            const asset = embeddedAssetMap.get(lookupPath)
            if (asset) {
                return await serveEmbeddedAsset(asset, c.req.method, {
                    acceptEncoding: c.req.header('Accept-Encoding'),
                    embeddedAssetMap,
                    staticCompressionCache
                })
            }

            if (isAssetsPath(c.req.path)) {
                return c.notFound()
            }

            return await next()
        })

        app.get('*', async (c, next) => {
            if (isApiOrCliPath(c.req.path)) {
                await next()
                return
            }

            if (isAssetsPath(c.req.path)) {
                return c.notFound()
            }

            return await serveEmbeddedAsset(indexHtmlAsset, c.req.method, { spaFallback: true })
        })

        return app
    }

    const { distDir, indexHtmlPath } = options.distDir
        ? { distDir: options.distDir, indexHtmlPath: join(options.distDir, 'index.html') }
        : findWebappDistDir()

    if (!existsSync(indexHtmlPath)) {
        app.get('/', (c) => {
            return c.text(
                'Mini App is not built.\n\nRun:\n  cd web\n  bun install\n  bun run build\n',
                503
            )
        })
        return app
    }

    const serveDistStatic = serveStatic({
        root: distDir,
        onFound: (_filePath, ctx) => {
            for (const [key, value] of Object.entries(getStaticCacheHeaders(ctx.req.path))) {
                ctx.header(key, value)
            }
        }
    })
    const serveDistSpaFallback = serveStatic({
        root: distDir,
        path: 'index.html',
        onFound: (_filePath, ctx) => {
            for (const [key, value] of Object.entries(getStaticCacheHeaders('/index.html', { spaFallback: true }))) {
                ctx.header(key, value)
            }
        }
    })

    app.use('*', async (c, next) => {
        if (isApiOrCliPath(c.req.path)) {
            await next()
            return
        }

        if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
            await next()
            return
        }

        const precompressed = tryServeCompressedDistAsset({
            distDir,
            requestPath: c.req.path,
            method: c.req.method,
            acceptEncoding: c.req.header('Accept-Encoding'),
            cacheHeaders: getStaticCacheHeaders(c.req.path),
            cache: staticCompressionCache
        })
        if (precompressed) {
            return precompressed
        }

        const response = await serveDistStatic(c, next)
        if (!response && !c.finalized && isAssetsPath(c.req.path)) {
            return c.notFound()
        }
        return response
    })

    app.get('*', async (c, next) => {
        if (isApiOrCliPath(c.req.path)) {
            await next()
            return
        }

        if (isAssetsPath(c.req.path)) {
            return c.notFound()
        }

        return await serveDistSpaFallback(c, next)
    })

    return app
}

export async function startWebServer(options: {
    getSyncEngine: () => SyncEngine | null
    getSseManager: () => SSEManager | null
    getVisibilityTracker: () => VisibilityTracker | null
    jwtSecret: Uint8Array
    store: Store
    vapidPublicKey: string
    socketEngine: SocketEngine
    corsOrigins?: string[]
    relayMode?: boolean
    officialWebUrl?: string
    /** Calls between runners: the entry sessions' proxies call, and each runner's relay socket. */
    modelRelay?: ModelRelayService | null
    /** Optional online message pruner exposed via `/api/maintenance/db-prune`. */
    onlineMessagePruner?: OnlineMessagePruner | null
}): Promise<BunServer<WebSocketData>> {
    const isCompiled = isBunCompiled()
    const embeddedAssetMap = isCompiled ? await loadEmbeddedAssetMap() : null
    // The page this Core embeds is published for nginx before the port opens (web `publishEmbeddedWeb`): nginx's
    // `/assets/` root follows `current`, so the page that loads is the one this build answers `/api` for.
    const webPublishDir = embeddedAssetMap ? readHubEnv('BERRY_WEB_PUBLISH_DIR')?.trim() : undefined
    if (embeddedAssetMap && webPublishDir) {
        await publishEmbeddedWeb({
            assets: [...embeddedAssetMap.values()],
            dir: webPublishDir,
            buildTag: readHubEnv('BERRY_BUILD_TAG') ?? null,
            keep: Number(readHubEnv('BERRY_WEB_PUBLISH_KEEP')) || undefined
        })
    }
    // A relay socket's frames are not events to be done again: a lock error in one is let go of there (store/writeGate.ts).
    const writeGate = options.store.writeGate
    // Where a call to the entry came from, as this server sees the connection — which behind the hub's
    // reverse proxy is the proxy's address (see MODEL_CALL_ADDRESS_RATE). Read when a call comes, not now.
    // eslint-disable-next-line prefer-const
    let entryClientOf: ClientOf = (req) => {
        try { return server.requestIP(req)?.address ?? null } catch { return null }
    }
    const app = createWebApp({
        getSyncEngine: options.getSyncEngine,
        getSseManager: options.getSseManager,
        getVisibilityTracker: options.getVisibilityTracker,
        jwtSecret: options.jwtSecret,
        store: options.store,
        vapidPublicKey: options.vapidPublicKey,
        corsOrigins: options.corsOrigins,
        embeddedAssetMap,
        relayMode: options.relayMode,
        officialWebUrl: options.officialWebUrl,
        modelRelay: options.modelRelay,
        entryClientOf,
        onlineMessagePruner: options.onlineMessagePruner
    })

    // Whether a machine is online by its heartbeat is the engine's to say; the relay's answer when no
    // holder of a key is connected depends on it (see `ModelRelayDeps.isMachineOnline`).
    options.modelRelay?.setMachineOnlineLookup((machineId) => options.getSyncEngine()?.getMachine(machineId)?.active === true)
    options.modelRelay?.setMachineNameLookup((machineId) => {
        const metadata = options.getSyncEngine()?.getMachine(machineId)?.metadata as { displayName?: unknown; host?: unknown } | null | undefined
        for (const candidate of [metadata?.displayName, metadata?.host]) if (typeof candidate === 'string' && candidate.trim()) return candidate.trim()
        return null
    })

    const configuration = getConfiguration()
    const socketHandler = options.socketEngine.handler()

    // Wrap socket.io websocket handler to also support Gemini/Qwen proxy connections
    const originalWsHandler = socketHandler.websocket
    const geminiProxyHandler = createGeminiProxyWebSocketHandler()
    const qwenProxyHandler = createQwenProxyWebSocketHandler()

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const server = (Bun.serve as any)({
        hostname: configuration.listenHost,
        port: configuration.listenPort,
        idleTimeout: Math.max(30, socketHandler.idleTimeout),
        maxRequestBodySize: Math.max(socketHandler.maxRequestBodySize, 68 * 1024 * 1024),
        websocket: {
            ...originalWsHandler,
            // Advertise permessage-deflate. Negotiation alone compresses
            // nothing in Bun — each send() opts in — so open() below also
            // makes compression the default for flagless sends. See
            // wsCompression.ts for the contract.
            perMessageDeflate: true,
            // How much a single connection may have waiting before Bun drops the next message (`send`
            // answers 0, nothing is said). Bun's default, 16 MiB, is less than one largest request body
            // a runner is handed for a session elsewhere: with a big body still on its way, the frames
            // behind it — another call, a registration, an abort — would be lost. Two of those bodies
            // leave room for one call and the frames around it; beyond that the relay sees the drop and
            // ends the call (hub/src/relay/modelRelay.ts) instead of losing it. Two runners make about
            // 128 MiB at the very worst, under a MemoryMax of 3G.
            backpressureLimit: 2 * MODEL_RELAY_MAX_BODY_BYTES,
            open(ws: unknown) {
                const wsAny = ws as ServerWebSocket<{ _qwenProxy?: boolean; _geminiProxy?: boolean; relay?: boolean }>
                if (wsAny.data?.relay === true) {
                    // A runner's relay socket (calls between runners). Not compressed: what goes over
                    // it is request bodies that are mostly base64 images, which barely compress, and
                    // Bun compresses on this event loop — 20 MiB of body cost 330 ms per call while
                    // compression was the default, 2 ms without it. The web's sync streams keep it.
                    writeGate.guard('relay:open', () => options.modelRelay?.onOpen(wsAny as never))
                } else {
                    applyDefaultWsCompression(ws as ServerWebSocket<unknown>)
                    if (wsAny.data?._geminiProxy) {
                        geminiProxyHandler.open(wsAny)
                    } else if (wsAny.data?._qwenProxy) {
                        qwenProxyHandler.open(wsAny)
                    } else {
                        originalWsHandler.open?.(ws as never)
                    }
                }
            },
            message(ws: unknown, message: unknown) {
                const wsAny = ws as ServerWebSocket<{ _qwenProxy?: boolean; _geminiProxy?: boolean; relay?: boolean }>
                if (wsAny.data?.relay === true) {
                    writeGate.guard('relay:message', () => options.modelRelay?.onMessage(wsAny as never, message as string | ArrayBuffer | Uint8Array))
                } else if (wsAny.data?._geminiProxy) {
                    geminiProxyHandler.message(wsAny, message as string)
                } else if (wsAny.data?._qwenProxy) {
                    qwenProxyHandler.message(wsAny, message as string)
                } else {
                    originalWsHandler.message?.(ws as never, message as never)
                }
            },
            close(ws: unknown, code: number, reason: string) {
                const wsAny = ws as ServerWebSocket<{ _qwenProxy?: boolean; _geminiProxy?: boolean; relay?: boolean }>
                if (wsAny.data?.relay === true) {
                    writeGate.guard('relay:close', () => options.modelRelay?.onClose(wsAny as never, code, reason))
                } else if (wsAny.data?._geminiProxy) {
                    geminiProxyHandler.close(wsAny, code, reason)
                } else if (wsAny.data?._qwenProxy) {
                    qwenProxyHandler.close(wsAny, code, reason)
                } else {
                    originalWsHandler.close?.(ws as never, code as never, reason as never)
                }
            },
            // Bun answers pings by itself; the relay only wants to know that something came back.
            pong(ws: unknown, data: Buffer) {
                const wsAny = ws as ServerWebSocket<{ _qwenProxy?: boolean; _geminiProxy?: boolean; relay?: boolean }>
                if (wsAny.data?.relay === true) writeGate.guard('relay:pong', () => options.modelRelay?.onPong(wsAny as never))
                else (originalWsHandler as { pong?: (ws: unknown, data: Buffer) => void }).pong?.(ws, data)
            }
        },
        fetch: async (req: Request, server: { upgrade: (req: Request, opts?: unknown) => boolean }) => {
            const url = new URL(req.url)
            if (url.pathname.startsWith('/socket.io/')) {
                return socketHandler.fetch(req, server as never)
            }

            // A runner's relay socket (calls between runners). `undefined` means the connection was upgraded.
            if (options.modelRelay && url.pathname === MODEL_RELAY_RUNNER_PATH) {
                return options.modelRelay.upgrade(req, server as never, url) ?? (undefined as unknown as Response)
            }

            // Voice WebSocket proxies — require JWT auth via query param
            // (browser WebSocket API cannot set custom headers)
            if (url.pathname === '/api/voice/gemini-ws' || url.pathname === '/api/voice/qwen-ws') {
                const token = url.searchParams.get('token')
                if (!token) {
                    return new Response('Missing authorization token', { status: 401 })
                }
                try {
                    await jwtVerify(token, options.jwtSecret, { algorithms: ['HS256'] })
                } catch {
                    return new Response('Invalid token', { status: 401 })
                }
            }

            // Gemini Live WebSocket proxy
            if (url.pathname === '/api/voice/gemini-ws') {
                const env = getProviderEnvironment()
                const apiKey = env.GEMINI_API_KEY || env.GOOGLE_API_KEY
                if (!apiKey) {
                    return new Response('Gemini API key not configured', { status: 400 })
                }
                const language = url.searchParams.get('language') ?? undefined
                const voiceParam = url.searchParams.get('voice')?.trim() || undefined
                const systemInstruction = decodeVoiceSystemPromptParam(url.searchParams.get('systemPrompt'))
                const affectiveDialog = url.searchParams.get('affectiveDialog') === '1'
                const upgraded = (server as unknown as { upgrade: (req: Request, opts: unknown) => boolean }).upgrade(req, {
                    data: { _geminiProxy: true, apiKey, language, voiceName: voiceParam, systemInstruction, affectiveDialog }
                })
                if (!upgraded) {
                    return new Response('WebSocket upgrade failed', { status: 500 })
                }
                return undefined as unknown as Response
            }
            // Qwen Realtime WebSocket proxy
            if (url.pathname === '/api/voice/qwen-ws') {
                const env = getProviderEnvironment()
                const apiKey = env.DASHSCOPE_API_KEY || env.QWEN_API_KEY
                const model = QWEN_REALTIME_MODEL
                const language = url.searchParams.get('language') ?? undefined
                const voiceParam = url.searchParams.get('voice')?.trim() || undefined
                const systemInstruction = decodeVoiceSystemPromptParam(url.searchParams.get('systemPrompt'))
                if (!apiKey) {
                    return new Response('DashScope API key not configured', { status: 400 })
                }
                const upgraded = (server as unknown as { upgrade: (req: Request, opts: unknown) => boolean }).upgrade(req, {
                    data: { _qwenProxy: true, apiKey, model, language, voiceName: voiceParam, systemInstruction }
                })
                if (!upgraded) {
                    return new Response('WebSocket upgrade failed', { status: 500 })
                }
                return undefined as unknown as Response
            }

            return app.fetch(req)
        }
    })

    console.log(`[Web] hub listening on ${configuration.listenHost}:${configuration.listenPort}`)
    console.log(`[Web] public URL: ${configuration.publicUrl}`)

    return server
}
