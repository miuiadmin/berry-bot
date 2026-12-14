import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from 'bun:test'
import type { Context } from 'hono'
import { Database } from 'bun:sqlite'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _resetConfigurationForTests, createConfiguration, getConfiguration } from '../configuration'
import { RpcRegistry } from '../socket/rpcRegistry'
import { Store } from '../store'
import { SyncEngine } from '../sync/syncEngine'
import { signWebJwt } from './authTokens'
import type { WebAppEnv } from './middleware/auth'
import { createWebApp } from './server'

const JWT_SECRET = new Uint8Array(randomBytes(32))

/**
 * The hub's web app on a database that is a file, so that another connection can hold it as a maintenance job does —
 * with routes in each of the shapes the hub's routes come in where the database is concerned, on the web's plane
 * (`/api/*`, behind the hub's auth) and outside it.
 */
function hubOnAFile(withEngine = false): { store: Store; other: Database; dir: string; engine: SyncEngine | null; app: ReturnType<typeof createWebApp> } {
    const dir = mkdtempSync(join(tmpdir(), 'berry-web-gate-'))
    const path = join(dir, 'hub.db')
    const store = new Store(path)
    const other = new Database(path, { create: true, readwrite: true, strict: true })
    // With the real engine when a test calls the hub's own CLI routes, which need one.
    const engine = withEngine
        ? new SyncEngine(store, { of: () => ({ to: () => ({ emit: () => undefined }), adapter: { rooms: { get: () => undefined } } }) } as never, new RpcRegistry(), { broadcast: () => undefined } as never)
        : null
    const app = createWebApp({
        getSyncEngine: () => engine,
        getSseManager: () => null,
        getVisibilityTracker: () => null,
        jwtSecret: JWT_SECRET,
        store,
        vapidPublicKey: 'test-vapid-public-key',
        corsOrigins: ['https://elsewhere.test'],
        embeddedAssetMap: null
    })
    const write = (name: string): void => { store.machines.getOrCreateMachine(`m-${name}`, { name }, {}, 'ns-gate') }
    const caught = (writeSomething: (c: Context<WebAppEnv>) => void, status: 409 | 500) => (c: Context<WebAppEnv>): Response => {
        try {
            writeSomething(c)
            return c.json({ ok: true })
        } catch (error) {
            return c.json({ error: (error as Error).message }, status)
        }
    }
    // Writes nothing, as logging in does not.
    app.post('/api/gate/nothing-written', (c) => c.json({ ok: true }))
    // Writes, and lets a lock error reach the hub.
    app.post('/api/gate/write-uncaught', (c) => { write(c.req.query('n') ?? 'x'); return c.json({ ok: true }) })
    // Writes, and answers its errors itself, as many of the hub's routes do — with a 409, or with a 500.
    app.post('/api/gate/caught-409', caught((c) => write(c.req.query('n') ?? 'x'), 409))
    app.post('/api/gate/caught-500', caught((c) => write(c.req.query('n') ?? 'x'), 500))
    // Fails for a reason of its own: a bug, caught or not.
    app.post('/api/gate/bug-caught', (c) => c.json({ error: 'a bug' }, 500))
    app.post('/api/gate/bug', () => { throw new TypeError('a bug') })
    // Says the words of a lock error about a database that is not the hub's (a runner's own, passed on) — or nothing.
    app.post('/api/gate/says-locked', (c) => c.json({ error: 'database is locked' }, c.req.query('status') === '500' ? 500 : 409))
    // The same, outside the web's plane: the hub only passes on what comes from elsewhere there.
    app.post('/elsewhere/gate/caught-409', caught((c) => write(c.req.query('n') ?? 'x'), 409))
    return { store, other, dir, engine, app }
}

type App = ReturnType<typeof createWebApp>
let token = ''
/** As the web asks: signed in, and taking a compressed answer. */
const post = (app: App, path: string, headers: Record<string, string> = {}): Promise<Response> =>
    Promise.resolve(app.request(path, { method: 'POST', headers: { authorization: `Bearer ${token}`, ...headers } }))
const get = (app: App, path: string): Promise<Response> =>
    Promise.resolve(app.request(path, { headers: { authorization: `Bearer ${token}` } }))
/** What the caller gets to read: a compressed answer decompressed, as the caller's own library would. */
async function read(response: Response): Promise<{ status: number; body: string; json: unknown }> {
    const body = response.body === null ? '' : await new Response(
        response.headers.get('Content-Encoding') === 'gzip' ? response.body.pipeThrough(new DecompressionStream('gzip')) : response.body
    ).text()
    let json: unknown
    try {
        json = body === '' ? undefined : JSON.parse(body)
    } catch {
        // Said in words, not in JSON.
    }
    return { status: response.status, body, json }
}
async function timed(response: Promise<Response>): Promise<{ response: Response; ms: number }> {
    const startedAt = performance.now()
    const got = await response
    return { response: got, ms: Math.round(performance.now() - startedAt) }
}
async function until(what: () => boolean, ms = 5_000): Promise<void> {
    const deadline = Date.now() + ms
    while (!what()) {
        if (Date.now() > deadline) throw new Error('not in time')
        await Bun.sleep(10)
    }
}
const busy = (seconds: number) => ({
    error: 'database_busy',
    message: "The hub's database is being worked on by another process; try again in a few seconds.",
    retryAfterSeconds: seconds
})
const written = (store: Store): string[] =>
    store.machines.getMachinesByNamespace('ns-gate').flatMap((machine) => {
        const name = (machine.metadata as { name?: string } | null)?.name
        return name === undefined ? [] : [name]
    }).sort()

describe('HTTP while another process holds the database', () => {
    const made: Array<ReturnType<typeof hubOnAFile>> = []
    const make = (withEngine = false): ReturnType<typeof hubOnAFile> => {
        const hub = hubOnAFile(withEngine)
        made.push(hub)
        return hub
    }
    afterEach(() => {
        for (const hub of made.splice(0)) {
            hub.engine?.stop()
            hub.store.close()
            hub.other.close()
            rmSync(hub.dir, { recursive: true, force: true })
        }
    })
    let home: string | null = null
    let previousHome: string | undefined
    beforeAll(async () => {
        previousHome = process.env.BERRY_HOME
        home = mkdtempSync(join(tmpdir(), 'berry-web-gate-home-'))
        process.env.BERRY_HOME = home
        _resetConfigurationForTests()
        await createConfiguration()
        token = await signWebJwt(JWT_SECRET, 1, 'default')
    })
    afterAll(() => {
        _resetConfigurationForTests()
        if (previousHome === undefined) delete process.env.BERRY_HOME
        else process.env.BERRY_HOME = previousHome
    })

    it('the database is the hub\'s own: every route answers as it would without the gate', async () => {
        const { app } = make()
        expect((await post(app, '/api/gate/nothing-written')).status).toBe(200)
        expect((await post(app, '/api/gate/write-uncaught?n=a')).status).toBe(200)
        expect((await post(app, '/api/gate/caught-409?n=b')).status).toBe(200)
        expect((await post(app, '/api/gate/caught-500?n=c')).status).toBe(200)
        expect((await post(app, '/api/gate/bug-caught')).status).toBe(500)
        expect((await read(await post(app, '/api/gate/bug'))).body).toBe('Internal Server Error')
        // The words alone are not the database: said while the hub's database is the hub's own, an answer is left as it is.
        for (const status of ['409', '500']) {
            const said = await post(app, `/api/gate/says-locked?status=${status}`)
            expect(said.status).toBe(Number(status))
            expect(said.headers.get('Retry-After')).toBeNull()
            expect(await said.json()).toEqual({ error: 'database is locked' })
        }
        expect((await post(app, '/elsewhere/gate/caught-409?n=d')).status).toBe(200)
    })

    it('only a request of the web\'s plane that may write is asked of the database, and only once per request', async () => {
        const { app, store } = make()
        const asked = spyOn(store.writeGate, 'canWrite')
        // Not the plane.
        expect((await app.request('/health')).status).toBe(200)
        expect((await post(app, '/elsewhere/gate/caught-409?n=a')).status).toBe(200)
        // Nothing to write.
        expect((await get(app, '/api/features')).status).toBe(200)
        expect((await app.request('/api/machines', { method: 'OPTIONS', headers: { origin: 'https://elsewhere.test', 'access-control-request-method': 'POST' } })).status).toBe(204)
        expect(asked).toHaveBeenCalledTimes(0)
        // The plane, and a request that may write — even one that turns out to write nothing.
        await post(app, '/api/gate/nothing-written')
        expect(asked).toHaveBeenCalledTimes(1)
        // And a request that is refused before it writes anything is asked as well: nothing is known of it before.
        expect((await post(app, '/api/no-such-thing')).status).toBe(404)
        expect(asked).toHaveBeenCalledTimes(2)
    })

    it('a lock just taken: the first request that writes meets it, is held for the half second of the hesitation at most, and is answered 503 with Retry-After: 1', async () => {
        const { store, other, app } = make()
        other.exec('BEGIN IMMEDIATE')
        const first = await timed(post(app, '/api/gate/write-uncaught?n=first'))
        expect(first.response.status).toBe(503)
        expect(first.response.headers.get('Retry-After')).toBe('1')
        expect(await first.response.json()).toEqual(busy(1))
        expect(first.ms).toBeGreaterThanOrEqual(400)
        expect(first.ms).toBeLessThan(3_000)
        expect(store.writeGate.current).toBe('hesitating')
        other.exec('COMMIT')
        await until(() => store.writeGate.current === 'open')
    }, 20_000)

    it('a lock held for long: what fails because of it is answered at once with 503 and Retry-After: 5 — and only that — while everything else goes on answering as it would', async () => {
        const { store, other, app } = make()
        other.exec('BEGIN IMMEDIATE')
        // The gate learns of the lock from the first request that may write; half a second of it makes it a pause.
        expect((await post(app, '/api/gate/nothing-written')).status).toBe(200)
        await until(() => store.writeGate.isPaused())
        // What writes nothing: as before. (Logging in is a POST too.)
        const nothing = await read(await post(app, '/api/gate/nothing-written', { 'accept-encoding': 'gzip' }))
        expect(nothing.status).toBe(200)
        expect(nothing.json).toEqual({ ok: true })
        expect((await get(app, '/api/features')).status).toBe(200)
        expect((await app.request('/health')).status).toBe(200)

        // What writes, and lets the error reach the hub: 503, with when to come back — at once, not after five seconds.
        const uncaught = await timed(post(app, '/api/gate/write-uncaught?n=uncaught'))
        expect(uncaught.response.status).toBe(503)
        expect(uncaught.response.headers.get('Retry-After')).toBe('5')
        expect(await uncaught.response.json()).toEqual(busy(5))
        expect(uncaught.ms).toBeLessThan(1_500)
        // What writes, and answers the error itself — with a 409, as the hub's session routes do, or with a 500:
        // the same 503, with what it had to say kept.
        for (const route of ['/api/gate/caught-409', '/api/gate/caught-500']) {
            const mine = await timed(post(app, `${route}?n=caught`))
            expect(mine.response.status).toBe(503)
            expect(mine.response.headers.get('Retry-After')).toBe('5')
            expect(await mine.response.json()).toEqual({ ...busy(5), detail: expect.stringContaining('database is locked') })
            expect(mine.ms).toBeLessThan(1_500)
        }
        // What fails for a reason of its own is told as it was, while the database is held: a bug is not the database.
        expect(await read(await post(app, '/api/gate/bug-caught'))).toEqual({ status: 500, body: '{"error":"a bug"}', json: { error: 'a bug' } })
        const bug = await post(app, '/api/gate/bug')
        expect(bug.status).toBe(500)
        expect(bug.headers.get('Retry-After')).toBeNull()
        expect(await bug.text()).toBe('Internal Server Error')
        // And a request that is not this plane's is not answered for: its handler's answer is the caller's.
        const elsewhere = await post(app, '/elsewhere/gate/caught-409?n=elsewhere')
        expect(elsewhere.status).toBe(409)
        expect(elsewhere.headers.get('Retry-After')).toBeNull()
        expect(await elsewhere.json()).toEqual({ error: expect.stringContaining('database is locked') })
        const unknown = await post(app, '/api/no-such-thing')
        expect(unknown.status).toBe(404)
        expect(unknown.headers.get('Retry-After')).toBeNull()

        // The database answers again: writes go through, and nothing was written meanwhile.
        other.exec('COMMIT')
        await until(() => store.writeGate.current === 'open')
        expect((await post(app, '/api/gate/write-uncaught?n=after-1')).status).toBe(200)
        expect((await post(app, '/api/gate/caught-409?n=after-2')).status).toBe(200)
        expect(written(store)).toEqual(['after-1', 'after-2'])
        expect(store.writeGate.stats()).toMatchObject({ state: 'open', dropped: 0, redone: 0 })
    }, 20_000)

    it('on the CLI\'s plane nothing is answered for: what writes and meets the lock is answered as failed — never as done — and nothing is written', async () => {
        const { store, other, engine, app } = make(true)
        // The other connection, open on the same file, counts what the hub wrote.
        // The hub's own route a CLI calls to get a session.
        const create = (tag: string): Promise<Response> => Promise.resolve(app.request('/cli/sessions', {
            method: 'POST',
            headers: { authorization: `Bearer ${getConfiguration().cliApiToken}`, 'content-type': 'application/json' },
            body: JSON.stringify({ tag, metadata: {} }),
        }))
        const sessions = (): number => (other.query('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n
        // The database is the hub's own: answered as it always was.
        expect((await create('before-the-lock')).status).toBe(200)
        expect(sessions()).toBe(1)

        other.exec('BEGIN IMMEDIATE')
        expect(store.writeGate.canWrite()).toBe(false)
        await until(() => store.writeGate.isPaused())
        // The gate does not answer for this plane (the CLI and the runner know their own answers); but the call is not
        // held, and not said to have gone well: the hub's own words for a lock error nothing caught — 503, and when to come back.
        const met = await timed(create('met-the-lock'))
        expect(met.response.status).toBe(503)
        expect(met.response.headers.get('Retry-After')).toBe('5')
        expect(await met.response.json()).toMatchObject({ error: 'database_busy' })
        expect(met.ms).toBeLessThan(1_500)
        expect(sessions()).toBe(1)

        other.exec('COMMIT')
        await until(() => store.writeGate.current === 'open')
        const after = await create('after-the-lock')
        expect(after.status).toBe(200)
        expect(sessions()).toBe(2)
        expect(engine).not.toBeNull()
    }, 20_000)

    it('a machine renamed while the database is held is told to come back — 503 with Retry-After — not "failed to update machine metadata"', async () => {
        const { store, other, engine, app } = make(true)
        engine!.getOrCreateMachine('m-renamed', { host: 'h', platform: 'linux', happyCliVersion: 't' }, null, 'default')
        const rename = (name: string): Promise<Response> => Promise.resolve(app.request('/api/machines/m-renamed', {
            method: 'PATCH',
            headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
            body: JSON.stringify({ displayName: name }),
        }))
        expect((await rename('before')).status).toBe(200)
        other.exec('BEGIN IMMEDIATE')
        expect(store.writeGate.canWrite()).toBe(false)
        await until(() => store.writeGate.isPaused())
        // The store gives the lock error back as it is (store/lockError.ts); the hub's answer for it is the busy one.
        const during = await timed(rename('during'))
        expect(during.response.status).toBe(503)
        expect(during.response.headers.get('Retry-After')).toBe('5')
        expect(await during.response.json()).toMatchObject({ error: 'database_busy' })
        expect(during.ms).toBeLessThan(1_500)
        other.exec('COMMIT')
        await until(() => store.writeGate.current === 'open')
        expect((await rename('after')).status).toBe(200)
    }, 20_000)

    it('the gate says so once in a while, not once per request', async () => {
        const { store, other, app } = make()
        const said = spyOn(console, 'warn').mockImplementation(() => {})
        try {
            other.exec('BEGIN IMMEDIATE')
            await post(app, '/api/gate/nothing-written')
            await until(() => store.writeGate.isPaused())
            said.mockClear()
            for (let n = 0; n < 5; n += 1) expect((await post(app, `/api/gate/caught-409?n=${n}`)).status).toBe(503)
            const lines = said.mock.calls.map((call) => String(call[0])).filter((line) => line.includes('met the database in another process\'s hands'))
            expect(lines).toHaveLength(1)
            expect(lines[0]).toContain('1 request(s)')
            other.exec('COMMIT')
            await until(() => store.writeGate.current === 'open')
        } finally {
            said.mockRestore()
        }
    }, 20_000)

    it('a caller taking compressed answers gets them whole: the start of the answer is read to tell what it is, and what was read is put back', async () => {
        const { store, other, app } = make()
        const gzip = { 'accept-encoding': 'gzip' }
        other.exec('BEGIN IMMEDIATE')
        await post(app, '/api/gate/nothing-written')
        await until(() => store.writeGate.isPaused())
        // Read, and replaced.
        const replaced = await post(app, '/api/gate/caught-409?n=compressed-1', gzip)
        expect(replaced.headers.get('Content-Encoding')).toBe('gzip')
        expect(await read(replaced)).toMatchObject({ status: 503, json: { ...busy(5), detail: expect.stringContaining('database is locked') } })
        // Read, and left: a failure of the handler's own.
        const own = await post(app, '/api/gate/bug-caught', gzip)
        expect(own.headers.get('Content-Encoding')).toBe('gzip')
        expect(await read(own)).toEqual({ status: 500, body: '{"error":"a bug"}', json: { error: 'a bug' } })
        // Read, and left: not an error at all that says anything.
        const unknown = await post(app, '/api/no-such-thing', gzip)
        expect(unknown.status).toBe(404)
        expect((await read(unknown)).body).toBe('404 Not Found')
        other.exec('COMMIT')
        await until(() => store.writeGate.current === 'open')
    }, 20_000)

    it('an answer refused for the database carries the cross-origin headers the caller\'s page needs to read it', async () => {
        const { other, app } = make()
        const origin = 'https://elsewhere.test'
        other.exec('BEGIN IMMEDIATE')
        const first = await app.request('/api/gate/write-uncaught?n=first', { method: 'POST', headers: { authorization: `Bearer ${token}`, origin } })
        expect(first.status).toBe(503)
        expect(first.headers.get('Access-Control-Allow-Origin')).not.toBeNull()
        other.exec('COMMIT')
    }, 20_000)
})
