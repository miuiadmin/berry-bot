import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import zlib from 'node:zlib'
import { API_VERSION, API_VERSION_HEADER } from '@berry/protocol'
import { BUILD } from '@berry/protocol/buildInfo'
import { publishedWebBuild } from './publishEmbeddedWeb'
import { createConfiguration } from '../configuration'
import { Store } from '../store'
import type { EmbeddedWebAsset } from './embeddedAssets'
import { createWebApp } from './server'
import { ModelRelayService } from '../relay/modelRelay'
import { StaticCompressionCache, negotiateStaticEncodings } from './staticCompression'

const JWT_SECRET = new Uint8Array(randomBytes(32))

const HTML_BODY = `<!doctype html><html><head><title>Berry Bot</title></head><body><div id="root">${'<span>berry-shell</span>'.repeat(160)}</div></body></html>`
const JS_BODY = `// main bundle\nexport const payload = ${JSON.stringify('abcdef0123456789'.repeat(200))};\nconsole.log(payload.length);\n`
const CSS_BODY = `/* styles */\n${'.app-shell { color: #111; background: #fff; padding: 12px; }\n'.repeat(80)}`
const SW_BODY = `// service worker\nself.addEventListener('fetch', () => {});\n${'// cache-entry\n'.repeat(180)}`
const MANIFEST_BODY = JSON.stringify({
    name: 'Berry Bot',
    short_name: 'Berry Bot',
    description: 'remote agent interface '.repeat(120),
    display: 'standalone'
})
const PNG_BYTES = new Uint8Array(3000).fill(0x89)
const WOFF2_BYTES = new Uint8Array(3000).fill(0x77)

const stores: Store[] = []
function newStore(): Store {
    const store = new Store(':memory:')
    stores.push(store)
    return store
}

let homeDir = ''
let previousBerryHome: string | undefined
let distDir = ''
let embeddedAssetMap = new Map<string, EmbeddedWebAsset>()

function writeFixture(relPath: string, content: string | Uint8Array): string {
    const fullPath = join(distDir, relPath.replace(/^\//, ''))
    mkdirSync(join(fullPath, '..'), { recursive: true })
    writeFileSync(fullPath, content)
    return fullPath
}

beforeAll(async () => {
    previousBerryHome = process.env.BERRY_HOME
    homeDir = mkdtempSync(join(tmpdir(), 'berry-web-server-home-'))
    process.env.BERRY_HOME = homeDir
    await createConfiguration()

    distDir = mkdtempSync(join(tmpdir(), 'berry-web-server-dist-'))
    const indexPath = writeFixture('/index.html', HTML_BODY)
    const jsPath = writeFixture('/assets/index-test.js', JS_BODY)
    const cssPath = writeFixture('/assets/index-test.css', CSS_BODY)
    const swPath = writeFixture('/sw.js', SW_BODY)
    const manifestPath = writeFixture('/manifest.webmanifest', MANIFEST_BODY)
    const pngPath = writeFixture('/pwa-192x192.png', PNG_BYTES)
    const woff2Path = writeFixture('/assets/fonts/test.woff2', WOFF2_BYTES)

    embeddedAssetMap = new Map<string, EmbeddedWebAsset>([
        ['/index.html', { path: '/index.html', sourcePath: indexPath, mimeType: 'text/html; charset=utf-8' }],
        ['/assets/index-test.js', { path: '/assets/index-test.js', sourcePath: jsPath, mimeType: 'text/javascript; charset=utf-8' }],
        ['/assets/index-test.css', { path: '/assets/index-test.css', sourcePath: cssPath, mimeType: 'text/css; charset=utf-8' }],
        ['/sw.js', { path: '/sw.js', sourcePath: swPath, mimeType: 'text/javascript; charset=utf-8' }],
        ['/manifest.webmanifest', { path: '/manifest.webmanifest', sourcePath: manifestPath, mimeType: 'application/manifest+json; charset=utf-8' }],
        ['/pwa-192x192.png', { path: '/pwa-192x192.png', sourcePath: pngPath, mimeType: 'image/png' }],
        ['/assets/fonts/test.woff2', { path: '/assets/fonts/test.woff2', sourcePath: woff2Path, mimeType: 'font/woff2' }]
    ])
})

afterEach(() => {
    for (const store of stores.splice(0)) {
        store.close()
    }
})

afterAll(() => {
    if (previousBerryHome === undefined) {
        delete process.env.BERRY_HOME
    } else {
        process.env.BERRY_HOME = previousBerryHome
    }
    // homeDir is deliberately left in place. createConfiguration() is a
    // process-wide singleton and bun runs every test file in one process, so
    // test files that run after this one still write settings under homeDir;
    // removing it made routes/cli.test.ts fail with ENOENT whenever it ran later.
    if (distDir) {
        rmSync(distDir, { recursive: true, force: true })
    }
})

function buildApp(mode: 'embeddedAssetMap' | 'distDir') {
    return createWebApp({
        getSyncEngine: () => null,
        getSseManager: () => null,
        getVisibilityTracker: () => null,
        jwtSecret: JWT_SECRET,
        store: newStore(),
        vapidPublicKey: 'test-vapid-public-key',
        embeddedAssetMap: mode === 'embeddedAssetMap' ? embeddedAssetMap : null,
        distDir: mode === 'distDir' ? distDir : undefined
    })
}

describe.each(['embeddedAssetMap', 'distDir'] as const)('web static asset serving (%s)', (mode) => {
    it('gzips HTML, JS, CSS, manifest, sw.js, and SPA fallback when client accepts gzip only', async () => {
        const app = buildApp(mode)
        const cases: Array<{ path: string; expected: string }> = [
            { path: '/', expected: HTML_BODY },
            { path: '/assets/index-test.js', expected: JS_BODY },
            { path: '/assets/index-test.css', expected: CSS_BODY },
            { path: '/sw.js', expected: SW_BODY },
            { path: '/manifest.webmanifest', expected: MANIFEST_BODY },
            { path: '/sessions/abc', expected: HTML_BODY }
        ]

        for (const testCase of cases) {
            const res = await app.request(testCase.path, {
                headers: { 'Accept-Encoding': 'gzip' }
            })
            expect(res.status).toBe(200)
            expect(res.headers.get('Content-Encoding')).toBe('gzip')
            expect((res.headers.get('Vary') ?? '').toLowerCase()).toContain('accept-encoding')

            const compressed = Buffer.from(await res.arrayBuffer())
            expect(compressed.byteLength).toBeLessThan(Buffer.byteLength(testCase.expected))
            expect(zlib.gunzipSync(compressed).toString('utf8')).toBe(testCase.expected)
            if (testCase.path.startsWith('/assets/')) {
                expect(res.headers.get('Content-Length')).toBe(String(compressed.byteLength))
            }
        }
    })

    it('serves cached Brotli with exact Content-Length for immutable /assets/* when client accepts br (OPT-24b)', async () => {
        const app = buildApp(mode)
        for (const testCase of [
            { path: '/assets/index-test.js', expected: JS_BODY },
            { path: '/assets/index-test.css', expected: CSS_BODY }
        ]) {
            const first = await app.request(testCase.path, {
                headers: { 'Accept-Encoding': 'gzip, br' }
            })
            expect(first.status).toBe(200)
            expect(first.headers.get('Content-Encoding')).toBe('br')
            expect((first.headers.get('Vary') ?? '').toLowerCase()).toContain('accept-encoding')
            const firstBytes = Buffer.from(await first.arrayBuffer())
            expect(first.headers.get('Content-Length')).toBe(String(firstBytes.byteLength))
            expect(firstBytes.byteLength).toBeLessThan(Buffer.byteLength(testCase.expected))
            expect(zlib.brotliDecompressSync(firstBytes).toString('utf8')).toBe(testCase.expected)

            // Second request hits the in-memory cache and returns identical bytes + exact Content-Length.
            const second = await app.request(testCase.path, {
                headers: { 'Accept-Encoding': 'br' }
            })
            expect(second.status).toBe(200)
            expect(second.headers.get('Content-Encoding')).toBe('br')
            const secondBytes = Buffer.from(await second.arrayBuffer())
            expect(second.headers.get('Content-Length')).toBe(String(firstBytes.byteLength))
            expect(secondBytes).toEqual(firstBytes)

            // HEAD returns exact Content-Length with empty body.
            const head = await app.request(testCase.path, {
                method: 'HEAD',
                headers: { 'Accept-Encoding': 'br' }
            })
            expect(head.status).toBe(200)
            expect(head.headers.get('Content-Encoding')).toBe('br')
            expect(head.headers.get('Content-Length')).toBe(String(firstBytes.byteLength))
            expect((await head.arrayBuffer()).byteLength).toBe(0)
        }
    })

    it('prefers pre-compressed .br and .gz sidecars when present alongside immutable /assets/* (OPT-24b)', async () => {
        const sidecarDir = mkdtempSync(join(tmpdir(), 'berry-web-sidecar-'))
        try {
            const indexPath = join(sidecarDir, 'index.html')
            const assetsDir = join(sidecarDir, 'assets')
            mkdirSync(assetsDir, { recursive: true })
            writeFileSync(indexPath, HTML_BODY)

            const rawJsPath = join(assetsDir, 'bundle-pre.js')
            const brJsPath = `${rawJsPath}.br`
            const gzJsPath = `${rawJsPath}.gz`
            const customBrPayload = zlib.brotliCompressSync(Buffer.from('// precompressed-br-sidecar\n' + JS_BODY))
            const customGzPayload = zlib.gzipSync(Buffer.from('// precompressed-gz-sidecar\n' + JS_BODY))
            writeFileSync(rawJsPath, JS_BODY)
            writeFileSync(brJsPath, customBrPayload)
            writeFileSync(gzJsPath, customGzPayload)

            const map = new Map<string, EmbeddedWebAsset>([
                ['/index.html', { path: '/index.html', sourcePath: indexPath, mimeType: 'text/html; charset=utf-8' }],
                ['/assets/bundle-pre.js', { path: '/assets/bundle-pre.js', sourcePath: rawJsPath, mimeType: 'text/javascript; charset=utf-8' }],
                ['/assets/bundle-pre.js.br', { path: '/assets/bundle-pre.js.br', sourcePath: brJsPath, mimeType: 'application/octet-stream' }],
                ['/assets/bundle-pre.js.gz', { path: '/assets/bundle-pre.js.gz', sourcePath: gzJsPath, mimeType: 'application/octet-stream' }]
            ])

            const app = createWebApp({
                getSyncEngine: () => null,
                getSseManager: () => null,
                getVisibilityTracker: () => null,
                jwtSecret: JWT_SECRET,
                store: newStore(),
                vapidPublicKey: 'test-vapid-public-key',
                embeddedAssetMap: mode === 'embeddedAssetMap' ? map : null,
                distDir: mode === 'distDir' ? sidecarDir : undefined
            })

            const brRes = await app.request('/assets/bundle-pre.js', {
                headers: { 'Accept-Encoding': 'gzip, br' }
            })
            expect(brRes.status).toBe(200)
            expect(brRes.headers.get('Content-Encoding')).toBe('br')
            expect(brRes.headers.get('Content-Length')).toBe(String(customBrPayload.byteLength))
            expect((brRes.headers.get('Vary') ?? '').toLowerCase()).toContain('accept-encoding')
            expect(zlib.brotliDecompressSync(Buffer.from(await brRes.arrayBuffer())).toString('utf8'))
                .toBe('// precompressed-br-sidecar\n' + JS_BODY)

            const gzRes = await app.request('/assets/bundle-pre.js', {
                headers: { 'Accept-Encoding': 'br;q=0, gzip;q=1' }
            })
            expect(gzRes.status).toBe(200)
            expect(gzRes.headers.get('Content-Encoding')).toBe('gzip')
            expect(gzRes.headers.get('Content-Length')).toBe(String(customGzPayload.byteLength))
            expect(zlib.gunzipSync(Buffer.from(await gzRes.arrayBuffer())).toString('utf8'))
                .toBe('// precompressed-gz-sidecar\n' + JS_BODY)
        } finally {
            rmSync(sidecarDir, { recursive: true, force: true })
        }
    })

    it('honors gzip;q=0 and omitted Accept-Encoding while still sending Vary: Accept-Encoding', async () => {
        const app = buildApp(mode)

        const refused = await app.request('/assets/index-test.js', {
            headers: { 'Accept-Encoding': 'gzip;q=0' }
        })
        expect(refused.status).toBe(200)
        expect(refused.headers.get('Content-Encoding')).toBeNull()
        expect((refused.headers.get('Vary') ?? '').toLowerCase()).toContain('accept-encoding')
        expect(await refused.text()).toBe(JS_BODY)

        const plain = await app.request('/assets/index-test.js')
        expect(plain.status).toBe(200)
        expect(plain.headers.get('Content-Encoding')).toBeNull()
        expect((plain.headers.get('Vary') ?? '').toLowerCase()).toContain('accept-encoding')
        expect(await plain.text()).toBe(JS_BODY)
    })

    it('leaves already-compressed binary PNG and WOFF2 assets uncompressed', async () => {
        const app = buildApp(mode)

        const pngRes = await app.request('/pwa-192x192.png', {
            headers: { 'Accept-Encoding': 'gzip' }
        })
        expect(pngRes.status).toBe(200)
        expect(pngRes.headers.get('Content-Encoding')).toBeNull()
        expect(new Uint8Array(await pngRes.arrayBuffer())).toEqual(PNG_BYTES)

        const woffRes = await app.request('/assets/fonts/test.woff2', {
            headers: { 'Accept-Encoding': 'gzip' }
        })
        expect(woffRes.status).toBe(200)
        expect(woffRes.headers.get('Content-Encoding')).toBeNull()
        expect(new Uint8Array(await woffRes.arrayBuffer())).toEqual(WOFF2_BYTES)
    })

    it('sets immutable cache for /assets/*, no-store for /sw.js, and no-cache for HTML and manifest', async () => {
        const app = buildApp(mode)

        const swRes = await app.request('/sw.js')
        expect(swRes.status).toBe(200)
        expect(swRes.headers.get('Cache-Control')).toBe('no-store, no-cache, must-revalidate')
        expect(swRes.headers.get('CDN-Cache-Control')).toBe('no-store')
        expect(swRes.headers.get('Cloudflare-CDN-Cache-Control')).toBe('no-store')

        const jsRes = await app.request('/assets/index-test.js')
        expect(jsRes.status).toBe(200)
        expect(jsRes.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable')

        for (const path of ['/', '/index.html', '/manifest.webmanifest', '/sessions/abc']) {
            const res = await app.request(path)
            expect(res.status).toBe(200)
            expect(res.headers.get('Cache-Control')).toBe('no-cache')
        }
    })

    it('returns 404 for missing /assets/* on GET and HEAD instead of falling through to index.html', async () => {
        const app = buildApp(mode)

        for (const method of ['GET', 'HEAD'] as const) {
            const missingAsset = await app.request('/assets/stale-chunk.js', { method })
            expect(missingAsset.status).toBe(404)

            const spaRoute = await app.request('/sessions/abc', { method })
            expect(spaRoute.status).toBe(200)
            expect(spaRoute.headers.get('Content-Type')).toContain('text/html')
            expect(spaRoute.headers.get('Cache-Control')).toBe('no-cache')
        }
    })
})

describe('/health names what this hub can do', () => {
    const build = (modelRelay: ModelRelayService | null) => createWebApp({
        getSyncEngine: () => null,
        getSseManager: () => null,
        getVisibilityTracker: () => null,
        jwtSecret: JWT_SECRET,
        store: newStore(),
        vapidPublicKey: 'test-vapid-public-key',
        embeddedAssetMap: null,
        modelRelay
    })

    it('a hub with the relay says so; without, it says nothing of it — a runner of a newer build looks here before it opens a relay socket', async () => {
        const relay = new ModelRelayService()
        try {
            const withRelay = await (await build(relay).request('/health')).json() as { status: string; capabilities: Record<string, unknown> }
            expect(withRelay.status).toBe('ok')
            expect(withRelay.capabilities.modelRelay).toBe(true)
            expect(Object.keys(withRelay.capabilities)).toContain('workGraph')
            const without = await (await build(null).request('/health')).json() as { capabilities: Record<string, unknown> }
            expect(without.capabilities.modelRelay).toBe(false)
        } finally {
            relay.stopTimers()
        }
    })

    it('says which commit it was built from and who built it, and of a published page exactly when there is one', async () => {
        const body = await (await build(null).request('/health')).json() as {
            build: { commit: string | null; source: string; builtAt: string | null }
            webBuild?: unknown
        }
        // Run from source, as here, none of the three is known — and that is said, rather than a release's name.
        expect(body.build).toEqual({ commit: null, source: 'unknown', builtAt: null })
        expect(BUILD.source).toBe('unknown')
        // The publish module's own tests may have published in this process; either way the answer is the same one.
        expect('webBuild' in body).toBe(publishedWebBuild() !== null)
        if (publishedWebBuild()) expect(body.webBuild).toEqual(publishedWebBuild())
    })
})

describe('CORS preflight maxAge (OPT-26)', () => {
    it('returns Access-Control-Max-Age: 86400 on OPTIONS preflight for /health and /api/*', async () => {
        const app = createWebApp({
            getSyncEngine: () => null,
            getSseManager: () => null,
            getVisibilityTracker: () => null,
            jwtSecret: JWT_SECRET,
            store: newStore(),
            vapidPublicKey: 'test-vapid-public-key',
            corsOrigins: ['https://hub.example.com'],
            embeddedAssetMap
        })

        for (const path of ['/health', '/api/sessions', '/api/machines']) {
            const res = await app.request(path, {
                method: 'OPTIONS',
                headers: {
                    Origin: 'https://hub.example.com',
                    'Access-Control-Request-Method': 'GET',
                    'Access-Control-Request-Headers': 'authorization, if-none-match'
                }
            })
            expect(res.status).toBe(204)
            expect(res.headers.get('Access-Control-Allow-Origin')).toBe('https://hub.example.com')
            expect(res.headers.get('Access-Control-Max-Age')).toBe('86400')
            expect((res.headers.get('Access-Control-Allow-Headers') ?? '').toLowerCase()).toContain('if-none-match')
        }
    })
})

describe('StaticCompressionCache & Accept-Encoding negotiation (OPT-24b)', () => {
    it('negotiates br and gzip with q-value precedence', () => {
        expect(negotiateStaticEncodings(undefined)).toEqual([])
        expect(negotiateStaticEncodings('gzip, br')).toEqual(['br', 'gzip'])
        expect(negotiateStaticEncodings('gzip;q=1.0, br;q=0.5')).toEqual(['gzip', 'br'])
        expect(negotiateStaticEncodings('br;q=0, gzip;q=0.8')).toEqual(['gzip'])
        expect(negotiateStaticEncodings('*;q=1, br;q=0, gzip;q=0')).toEqual([])
        expect(negotiateStaticEncodings('*')).toEqual(['br', 'gzip'])
    })

    it('evicts least-recently-used entries to stay within the configured byte cap', () => {
        const cache = new StaticCompressionCache({ maxBytes: 100, maxEntryBytes: 60 })
        cache.set('a', new Uint8Array(40))
        cache.set('b', new Uint8Array(40))
        expect(cache.bytes).toBe(80)
        // Touch 'a' so 'b' becomes LRU.
        expect(cache.get('a')).not.toBeNull()
        cache.set('c', new Uint8Array(40))
        expect(cache.get('b')).toBeNull()
        expect(cache.get('a')).not.toBeNull()
        expect(cache.get('c')).not.toBeNull()
        expect(cache.bytes).toBe(80)
        // Oversized entry exceeding maxEntryBytes is skipped.
        cache.set('huge', new Uint8Array(70))
        expect(cache.get('huge')).toBeNull()
        expect(cache.bytes).toBe(80)
    })
})

describe('/health timeline staged rollout', () => {
    const build = () => createWebApp({
        getSyncEngine: () => null,
        getSseManager: () => null,
        getVisibilityTracker: () => null,
        jwtSecret: JWT_SECRET,
        store: newStore(),
        vapidPublicKey: 'test-vapid-public-key',
        embeddedAssetMap: null
    })

    const flags = ['TIMELINE_READ', 'TIMELINE_RANGE', 'CHANGE_CHECK', 'PREVIEW_BATCH', 'COMMAND_LEDGER', 'SESSION_COMMANDS', 'PREVIEW_PLANNER', 'AGENT_DIRECTORY']
        .map(key => `BERRY_${key}`)
    let saved: Record<string, string | undefined> = {}
    beforeAll(() => {
        saved = {}
        for (const name of flags) {
            saved[name] = process.env[name]
            delete process.env[name]
        }
    })
    afterAll(() => {
        for (const name of Object.keys(saved)) {
            if (saved[name] === undefined) delete process.env[name]
            else process.env[name] = saved[name]
        }
    })

    it('omits the timelineRead capability key entirely while the rollout flag is off', async () => {
        const body = await (await build().request('/health')).json() as { capabilities: Record<string, unknown> }
        // The neighbours the hub already names are untouched.
        expect(body.capabilities.workGraph).toBe(true)
        expect(body.capabilities.modelRelay).toBe(false)
        // The rollout key is absent, not false/0: a closed surface advertises nothing.
        expect('timelineRead' in body.capabilities).toBe(false)
        expect(body.capabilities.timelineRead).toBeUndefined()
        for (const key of ['timelineRange', 'changeCheck', 'previewBatch', 'sessionCommands', 'agentDirectory']) {
            expect(key in body.capabilities).toBe(false)
        }
    })

    it('adds numeric versions alongside the existing health fields', async () => {
        const app = build()
        const health = async () => (await app.request('/health')).json() as Promise<{ capabilities: Record<string, unknown> }>
        const baseline = (await health()).capabilities
        expect(typeof baseline.titleSuggestion).toBe('boolean')
        try {
            process.env.BERRY_TIMELINE_RANGE = '1'
            process.env.BERRY_CHANGE_CHECK = '1'
            process.env.BERRY_PREVIEW_BATCH = '1'
            process.env.BERRY_SESSION_COMMANDS = '1'
            process.env.BERRY_AGENT_DIRECTORY = '1'
            const independent = { ...baseline, timelineRange: 1, previewBatch: 1, sessionCommands: 1, agentDirectory: 1 }
            expect((await health()).capabilities).toEqual(independent)
            process.env.BERRY_TIMELINE_READ = '1'
            expect((await health()).capabilities).toEqual({ ...independent, timelineRead: 1, changeCheck: 1 })
        } finally {
            for (const name of flags) delete process.env[name]
        }
    })

    it('answers capabilities.timelineRead with the contract version when BERRY_TIMELINE_READ=1, keeping the existing header', async () => {
        process.env.BERRY_TIMELINE_READ = '1'
        try {
            const response = await build().request('/health', { headers: { origin: 'https://ui.example' } })
            expect(response.headers.get('access-control-expose-headers')).toContain(API_VERSION_HEADER)
            expect(response.headers.get(API_VERSION_HEADER)).toBe(String(API_VERSION))
            const body = await response.json() as { capabilities: Record<string, unknown> }
            expect(body.capabilities.timelineRead).toBe(1)
            expect(body.capabilities.workGraph).toBe(true)
        } finally {
            delete process.env.BERRY_TIMELINE_READ
        }
    })

    it("keeps the key absent unless the flag is exactly '1'", async () => {
        process.env.BERRY_TIMELINE_READ = 'true'
        try {
            const body = await (await build().request('/health')).json() as { capabilities: Record<string, unknown> }
            expect('timelineRead' in body.capabilities).toBe(false)
        } finally {
            delete process.env.BERRY_TIMELINE_READ
        }
    })

})

describe('write-gate probe exemptions for read-only POSTs', () => {
    /**
     * The gate's write probe (`BEGIN IMMEDIATE`/`COMMIT`) runs before routing
     * and auth unless exempt (`timelinePolicy.ts`). Count it by wrapping the gate's
     * `canWrite` on the very object `createWebApp` captured.
     */
    function buildTrackedApp(): { app: ReturnType<typeof createWebApp>; probes: () => number } {
        const store = newStore()
        const gate = store.writeGate
        const original = gate.canWrite.bind(gate)
        let count = 0
        gate.canWrite = () => {
            count += 1
            return original()
        }
        const app = createWebApp({
            getSyncEngine: () => null,
            getSseManager: () => null,
            getVisibilityTracker: () => null,
            jwtSecret: JWT_SECRET,
            store,
            vapidPublicKey: 'test-vapid-public-key',
            embeddedAssetMap: null
        })
        return { app, probes: () => count }
    }

    it('does not probe the database for POST /api/sessions/:id/timeline/query', async () => {
        const { app, probes } = buildTrackedApp()
        // No token: the auth middleware answers 401 before any route — the
        // probe (which runs ahead of both) is what this asserts about.
        const response = await app.request('/api/sessions/sess-1/timeline/query', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ contract: 1, intent: { kind: 'tail', limit: 20 }, projection: 'messages.v1' })
        })
        expect([401, 404, 503]).toContain(response.status)
        expect(probes()).toBe(0)
    })

    for (const path of ['/api/sync/check', '/api/sessions/previews']) {
        it(`exempts only POST ${path} and still requires auth`, async () => {
            const { app, probes } = buildTrackedApp()
            expect((await app.request(path, { method: 'POST', body: '{}' })).status).toBe(401)
            expect(probes()).toBe(0)
            for (const method of ['PUT', 'PATCH', 'DELETE']) {
                await app.request(path, { method })
            }
            for (const suffix of ['/', 'x', '/extra']) {
                await app.request(path + suffix, { method: 'POST' })
            }
            expect(probes()).toBe(6)
        })
    }

    it('still probes other POST /api routes and near-miss shapes of the exempted one', async () => {
        const { app, probes } = buildTrackedApp()
        await app.request('/api/sessions', { method: 'POST', body: '{}' })
        await app.request('/api/sessions/sess-1/messages', { method: 'POST', body: '{}' })
        await app.request('/api/sessions/sess-1/timeline/query/extra', { method: 'POST', body: '{}' })
        await app.request('/api/sessions/sess-1/timeline/queryx', { method: 'POST', body: '{}' })
        expect(probes()).toBe(4)
    })

    it('never probed GET /api requests and still does not', async () => {
        const { app, probes } = buildTrackedApp()
        await app.request('/api/bootstrap')
        await app.request('/health')
        expect(probes()).toBe(0)
    })
})
