import { afterAll, afterEach, describe, expect, it } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MODEL_RELAY_FRAME, type ModelCatalog } from '@berry/protocol/modelCatalog'
import { ModelRelayService } from './modelRelay'

/**
 * The relay as the hub in production will meet it in the upgrade window, on real Bun: on one side
 * the relay of this build behind a real `Bun.serve` (its socket handled as `hub/src/web/server.ts`
 * handles it, pong included); on the other a runner of the build that is in production now.
 *
 * That runner (the relay socket of the build before the ping's timestamp, the pong, the ack and the
 * 64 KiB pieces) is stood in for by a client with its behaviour on the wire: a Bun WebSocket client
 * that answers registrations, revocations, aborts and calls exactly as that build's `runnerRelay.ts`
 * does — and never says `pong` or `ack`. What it cannot help doing — answering the hub's WebSocket
 * ping, which Bun's client does by itself — it does, as that build's did. The hub's timers are made
 * short here; its clock is moved by hand where the point is time passing.
 */

const WORK = 'src_bbbbbbbb'
const utf8 = new TextEncoder()
const NOT_FORWARDED: ReadonlySet<string> = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'te', 'trailer', 'content-length', 'content-encoding'])

function catalog(): ModelCatalog {
    return {
        revision: 1,
        updatedAt: 1,
        sources: [
            { id: WORK, name: 'Work', baseUrl: 'https://work.example.com/api', discoveredAt: null, claude: { authEnvName: 'ANTHROPIC_API_KEY', context1m: false }, dsh: {} },
        ],
        models: [],
        machines: { 'm-work': { name: 'Work', collectedAt: 1, claude: { status: 'managed', ownSourceId: WORK, seats: {} } }, 'm-dead': { name: 'Silent', collectedAt: 1 } },
    }
}

interface RelayData { machineId: string; relay: true }

/** The hub's end: the relay's socket at its runner path (upgraded as the hub does it, without asking for the token here), and the entry; `onPong` wired as the hub's server wires it. */
function startHub(relay: ModelRelayService, onPong: () => void = () => {}): { port: number; stop: () => void } {
    const server = Bun.serve<RelayData>({
        hostname: '127.0.0.1',
        port: 0,
        idleTimeout: 30,
        websocket: {
            perMessageDeflate: false,
            backpressureLimit: 64 * 1024 * 1024,
            open: (ws) => relay.onOpen(ws as never),
            message: (ws, message) => relay.onMessage(ws as never, message as string | ArrayBuffer | Uint8Array),
            close: (ws, code, reason) => relay.onClose(ws as never, code, reason),
            pong: (ws) => {
                onPong()
                relay.onPong(ws as never)
            },
        },
        fetch(req, server) {
            const url = new URL(req.url)
            if (url.pathname === '/api/runner-relay') {
                return server.upgrade(req, { data: { machineId: url.searchParams.get('machineId') ?? '', relay: true } })
                    ? undefined
                    : new Response('upgrade failed', { status: 500 })
            }
            const start = url.pathname.indexOf('/v1/')
            return relay.call(req, 'claude', WORK, url.pathname.slice(start) + url.search)
        },
    })
    return { port: server.port!, stop: () => server.stop(true) }
}

interface OpenFrame { t: 'open'; id: number; session: string; tokenHash: string; source: { id: string; agent: string; protocol: string; gatewayBase: string }; method: string; path: string; headers: Record<string, string>; bodyBytes: number; authStyle: string }

/** What the runner of the build in production does with a call once it has its whole body: the gateway's answer, as that runner's `fetch` would give it. */
type Answer = (frame: OpenFrame, body: Uint8Array) => Promise<Response>

interface LegacyView {
    /** The pieces of the request bodies the hub sent, each behind its stream id. */
    pieces: Array<{ id: number; bytes: number }>
    /** What this runner said to the hub, as text. */
    said: Array<Record<string, unknown>>
    closed: { code: number; reason: string } | null
    /** Whether the hub was told anything in a frame of the newer protocol (it must not be: this build knows none). */
    whenOpened: Promise<void>
}

/**
 * A runner of the build in production: a Bun WebSocket client whose handling of what the hub says
 * is that build's — a call's body is kept in pieces until all of it is in, then made once; the
 * answer's head, bytes and end go back as frames — and which has no ping, pong or ack to say.
 */
function legacyRunner(port: number, machineId: string, answer: Answer): LegacyView {
    const view: LegacyView = { pieces: [], said: [], closed: null, whenOpened: Promise.resolve() }
    const bodies = new Map<number, { frame: OpenFrame; parts: Uint8Array[]; got: number }>()
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/runner-relay?machineId=${machineId}`)
    ws.binaryType = 'arraybuffer'
    view.whenOpened = new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = () => reject(new Error('the runner could not connect')) })
    ws.onmessage = (event) => {
        const data = event.data
        if (typeof data === 'string') {
            const frame = JSON.parse(data) as { t: string } & Partial<OpenFrame> & { id?: number }
            if (frame.t === 'open' && typeof frame.id === 'number') {
                const open = frame as OpenFrame
                if (open.bodyBytes > 0) bodies.set(open.id, { frame: open, parts: [], got: 0 })
                else void serve(open, new Uint8Array(0))
            }
            // A registration, a revocation, an abort, the hub's ping: that build has no answer to give, or none it sends.
            return
        }
        const bytes = new Uint8Array(data as ArrayBuffer)
        if (bytes.byteLength < 4) return
        const id = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0)
        const pending = bodies.get(id)
        if (!pending) return
        const part = bytes.subarray(4)
        view.pieces.push({ id, bytes: part.byteLength })
        pending.parts.push(part)
        pending.got += part.byteLength
        if (pending.got !== pending.frame.bodyBytes) return
        bodies.delete(id)
        void serve(pending.frame, Uint8Array.from(pending.parts.flatMap((piece) => [...piece])))
    }
    const say = (value: Record<string, unknown>): void => {
        view.said.push(value)
        if (ws.readyState === 1) ws.send(JSON.stringify(value))
    }
    async function serve(frame: OpenFrame, body: Uint8Array): Promise<void> {
        try {
            const upstream = await answer(frame, body)
            const headers: Record<string, string> = {}
            upstream.headers.forEach((value, name) => { if (!NOT_FORWARDED.has(name.toLowerCase())) headers[name.toLowerCase()] = value })
            say({ t: 'head', id: frame.id, status: upstream.status, headers })
            if (upstream.body) {
                const reader = upstream.body.getReader()
                for (;;) {
                    const { done, value } = await reader.read()
                    if (done) break
                    const out = new Uint8Array(4 + value.byteLength)
                    new DataView(out.buffer).setUint32(0, frame.id)
                    out.set(value, 4)
                    ws.send(out)
                }
            }
            say({ t: 'end', id: frame.id })
        } catch (error) {
            say({ t: 'error', id: frame.id, message: `the machine holding this gateway's key could not reach it: ${String((error as Error)?.message ?? error)}` })
        }
    }
    ws.onclose = (event) => { view.closed = { code: event.code, reason: event.reason } }
    ws.onerror = () => { /* a close the test asked for */ }
    return view
}

/**
 * A runner that is dead both ways as far as the hub knows: the WebSocket handshake over a raw TCP
 * socket, then nothing — it neither reads nor writes, so no closing of it ever reaches the hub.
 */
function silentRunnerOn(port: number, machineId: string): Promise<{ opened: Promise<void>; destroy: () => void }> {
    const socket = connect(port, '127.0.0.1')
    let markOpened!: () => void
    const opened = new Promise<void>((resolve) => { markOpened = resolve })
    let received = ''
    socket.on('connect', () => {
        socket.write(`GET /api/runner-relay?machineId=${machineId} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n\r\n`)
    })
    socket.on('data', (chunk: Buffer) => {
        received += chunk.toString('latin1')
        if (received.includes('\r\n\r\n')) {
            socket.pause()
            markOpened()
        }
    })
    socket.on('error', () => { /* destroyed by the test */ })
    return Promise.resolve({ opened, destroy: () => socket.destroy() })
}

/**
 * The runner going out, of the build in production: it connects, and half a second after being let go of (4001) it
 * connects again — that build's first wait — for as long as it is there. It has no call to answer here.
 */
function oldRunner(port: number, machineId: string): { connected: () => boolean; sockets: () => number; stop: () => void } {
    let current: WebSocket | null = null
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | null = null
    let made = 0
    const connectAgain = (): void => {
        if (stopped) return
        made += 1
        const socket = new WebSocket(`ws://127.0.0.1:${port}/api/runner-relay?machineId=${machineId}`)
        socket.binaryType = 'arraybuffer'
        socket.onopen = () => { current = socket }
        socket.onmessage = () => { /* nothing to answer here */ }
        socket.onclose = () => {
            if (current === socket) current = null
            if (stopped) return
            timer = setTimeout(connectAgain, 500)
        }
        socket.onerror = () => { /* let go of by the hub */ }
    }
    connectAgain()
    return {
        connected: () => current !== null && current.readyState === 1,
        sockets: () => made,
        stop: () => {
            stopped = true
            if (timer) clearTimeout(timer)
            try { current?.close() } catch { /* already closed */ }
        },
    }
}

interface RunnerLike { connected: () => boolean; stop: () => Promise<void> }

/** A runner of this build as far as its opening words go: a real client that, once open, says what it is told. */
function runnerThatSays(port: number, machineId: string): { whenOpened: Promise<void>; say: (frame: Record<string, unknown>) => void; close: () => void } {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/runner-relay?machineId=${machineId}`)
    ws.binaryType = 'arraybuffer'
    ws.onmessage = () => { /* nothing to answer here */ }
    ws.onerror = () => { /* a close the test asked for */ }
    return {
        whenOpened: new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = () => reject(new Error('the runner could not connect')) }),
        say: (frame) => { ws.send(JSON.stringify(frame)) },
        close: () => { try { ws.close() } catch { /* already closed */ } },
    }
}

/** A request whose body is `size` bytes, naming a model at its start. */
function request(token: string, size: number): Request {
    const body = new Uint8Array(size)
    body.set(utf8.encode('{"model":"made-up-model","padding":"'), 0)
    return new Request(`https://hub.example.com/cli/model-call/claude/${WORK}/v1/messages`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body,
    })
}

interface AnswerFrame { type: number; payload: unknown }

/** All frames of one answer, as the session's proxy reads them; the answer must end on its own. */
async function readWhole(stream: ReadableStream<Uint8Array>): Promise<AnswerFrame[]> {
    const bytes = new Uint8Array(await new Response(stream).arrayBuffer())
    const frames: AnswerFrame[] = []
    let offset = 0
    while (bytes.byteLength - offset >= 5) {
        const length = new DataView(bytes.buffer, offset + 1, 4).getUint32(0)
        const payload = new TextDecoder().decode(bytes.subarray(offset + 5, offset + 5 + length))
        frames.push({ type: bytes[offset]!, payload: bytes[offset] === MODEL_RELAY_FRAME.DATA ? payload : JSON.parse(payload) })
        offset += 5 + length
    }
    return frames
}

/** Wait until `condition` holds, or fail. */
async function until(condition: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (!condition()) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
        await Bun.sleep(5)
    }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

const relays: ModelRelayService[] = []
const hubs: Array<{ stop: () => void }> = []
const silent: Array<{ destroy: () => void }> = []

/** The relay behind a real server; `onPong` runs before each pong is given to the relay (the tests that move the hub's clock do it there). */
function make(options: ConstructorParameters<typeof ModelRelayService>[0] = {}, onPong: () => void = () => {}): { relay: ModelRelayService; port: number; pongs: () => number } {
    const relay = new ModelRelayService(options)
    relay.setCatalog(catalog())
    relays.push(relay)
    let pongs = 0
    const hub = startHub(relay, () => { pongs += 1; onPong() })
    hubs.push(hub)
    return { relay, port: hub.port, pongs: () => pongs }
}

afterEach(() => {
    for (const runner of silent.splice(0)) runner.destroy()
    for (const hub of hubs.splice(0)) hub.stop()
    for (const relay of relays.splice(0)) relay.stopTimers()
})

describe('the relay of this build behind a real Bun server, and the runner that is in production now', () => {
    it('leaves that runner alone: it never answers the ping in a frame of its own, and is not held to it — through six minutes of the hub\'s clock, while a socket from which nothing at all comes is let go of', async () => {
        // The hub's clock moves 31 s at every pong that reaches it: each ping interval here is half a minute there — longer than the pong wait, shorter than the silence limit.
        const clock = { now: 1_000_000 }
        const { relay, port, pongs } = make({ pingMs: 40, now: () => clock.now }, () => { clock.now += 31_000 })
        const runner = legacyRunner(port, 'm-work', async () => new Response('unused'))
        await runner.whenOpened
        // A socket from which not even Bun's own pong comes.
        const dead = await silentRunnerOn(port, 'm-dead')
        silent.push(dead)
        await dead.opened
        expect(relay.isConnected('m-work')).toBe(true)
        expect(relay.isConnected('m-dead')).toBe(true)
        expect(runner.said.filter((frame) => frame.t === 'pong' || frame.t === 'ack')).toEqual([])
        // Twelve pongs: nearly six minutes of the hub's clock.
        await until(() => pongs() >= 12, 'twelve pongs')
        expect(clock.now).toBeGreaterThanOrEqual(1_000_000 + 12 * 31_000)
        expect(runner.closed).toBeNull()
        expect(relay.isConnected('m-work')).toBe(true)
        // The same hub and clock: the silent socket was closed as soon as a minute had passed over it — the watch is live, and the runner in production is not its business.
        expect(relay.isConnected('m-dead')).toBe(false)
    }, 20_000)

    it('hands that runner a body of 300 KiB in 64 KiB pieces, and it makes the call once, whole: the session gets the gateway\'s answer in frames', async () => {
        const { relay, port } = make()
        const asked: Array<{ bytes: number; equal: boolean }> = []
        const want = new Uint8Array(300 * 1024 + 17)
        want.set(utf8.encode('{"model":"made-up-model","padding":"'), 0)
        const runner = legacyRunner(port, 'm-work', async (_frame, body) => {
            asked.push({ bytes: body.byteLength, equal: Buffer.compare(Buffer.from(body), Buffer.from(want)) === 0 })
            return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } })
        })
        await runner.whenOpened
        const token = relay.tokenFor({ sessionId: 's1', machine: 'm-home', gateways: [{ sourceId: WORK, agent: 'claude' }] })
        const response = await relay.call(request(token, want.byteLength), 'claude', WORK, '/v1/messages')
        expect(response.status).toBe(200)
        expect(await readWhole(response.body!)).toEqual([
            { type: MODEL_RELAY_FRAME.HEAD, payload: { status: 200, headers: { 'content-type': 'application/json' } } },
            { type: MODEL_RELAY_FRAME.DATA, payload: '{"ok":true}' },
            { type: MODEL_RELAY_FRAME.END, payload: {} },
        ])
        expect(runner.pieces.filter((piece) => piece.id === 1).map((piece) => piece.bytes)).toEqual([65_536, 65_536, 65_536, 65_536, want.byteLength - 4 * 65_536])
        expect(asked).toEqual([{ bytes: want.byteLength, equal: true }])
        expect(relay.recentCalls().map((row) => [row.end, row.reasonCode, row.bytesIn])).toEqual([['ok', null, want.byteLength]])
    }, 20_000)

    it('does not cut a call of that runner whose gateway takes longer than the ack wait to begin its answer: that runner never says ack, and is only asked whether it is still there', async () => {
        // The wait is short here, and — as in the hub's own settings — a runner of the earlier build is not kept to it.
        const { relay, port } = make({ ackTimeoutMs: 80, ackRequired: false })
        // (The hub's WebSocket ping to the runner is not something Bun's client shows; what is watched here is that the call is left alone past the wait.)
        const runner = legacyRunner(port, 'm-work', async () => {
            await sleep(300)
            return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } })
        })
        await runner.whenOpened
        const token = relay.tokenFor({ sessionId: 's1', machine: 'm-home', gateways: [{ sourceId: WORK, agent: 'claude' }] })
        const startedAt = Date.now()
        const response = await relay.call(request(token, 64), 'claude', WORK, '/v1/messages')
        const frames = await readWhole(response.body!)
        expect(Date.now() - startedAt).toBeGreaterThanOrEqual(280)
        expect(frames.map((frame) => frame.type)).toEqual([MODEL_RELAY_FRAME.HEAD, MODEL_RELAY_FRAME.DATA, MODEL_RELAY_FRAME.END])
        expect(runner.closed).toBeNull()
        expect(relay.recentCalls().map((row) => [row.end, row.reasonCode])).toEqual([['ok', null]])
    }, 20_000)

    it('a runner that opens its socket again while a call is under way on the old one, which is dead both ways: without a word from the runner the call waits for the drain', async () => {
        const { relay, port } = make({ drainTimeoutMs: 600 })
        const dead = await silentRunnerOn(port, 'm-work')
        silent.push(dead)
        await dead.opened
        const token = relay.tokenFor({ sessionId: 's1', machine: 'm-home', gateways: [{ sourceId: WORK, agent: 'claude' }] })
        const startedAt = Date.now()
        const response = await relay.call(request(token, 4096), 'claude', WORK, '/v1/messages')
        // The runner lets the dead socket be and opens a new one: the hub keeps the old one, with the call on it, for the drain.
        const again = runnerThatSays(port, 'm-work')
        await again.whenOpened
        await sleep(150)
        expect(relay.recentCalls()).toEqual([])
        const frames = await readWhole(response.body!)
        const waited = Date.now() - startedAt
        expect(frames.at(-1)).toEqual({ type: MODEL_RELAY_FRAME.ERROR, payload: { message: "the machine holding this gateway's key went away" } })
        expect(relay.recentCalls().map((row) => [row.end, row.reasonCode])).toEqual([['error', 'holder-went-away']])
        expect(waited).toBeGreaterThanOrEqual(590)
        console.log(`[relay upgrade] the call on a dead replaced socket ended ${waited} ms after it began, with the drain set to 600 ms and no word from the runner`)
        again.close()
    }, 20_000)

    it('the same, and the new socket says the call is gone: the session has its error at once, and the dead socket is let go of — not when the drain runs out', async () => {
        const { relay, port } = make({ drainTimeoutMs: 20_000 })
        // What the hub closed, and with what code, for this machine.
        const closed: number[] = []
        const onClose = relay.onClose.bind(relay)
        relay.onClose = (ws, code, reason) => {
            if (ws.data.machineId === 'm-work') closed.push(code)
            onClose(ws, code, reason)
        }
        const dead = await silentRunnerOn(port, 'm-work')
        silent.push(dead)
        await dead.opened
        const token = relay.tokenFor({ sessionId: 's1', machine: 'm-home', gateways: [{ sourceId: WORK, agent: 'claude' }] })
        const response = await relay.call(request(token, 4096), 'claude', WORK, '/v1/messages')
        const again = runnerThatSays(port, 'm-work')
        await again.whenOpened
        await sleep(150)
        expect(relay.recentCalls()).toEqual([])
        const saidAt = Date.now()
        again.say({ t: 'gone', ids: [1] })
        const frames = await readWhole(response.body!)
        const waited = Date.now() - saidAt
        expect(frames.at(-1)).toEqual({ type: MODEL_RELAY_FRAME.ERROR, payload: { message: "the machine holding this gateway's key went away" } })
        expect(relay.recentCalls().map((row) => [row.end, row.reasonCode])).toEqual([['error', 'holder-went-away']])
        // The hub's clock did not need to move: this is loopback round trips.
        expect(waited).toBeLessThan(1_000)
        // With nothing left on it, the dead socket is let go of now (4001), not in twenty seconds; the runner's current one stays.
        await until(() => closed.includes(4001), 'the dead socket let go of')
        expect(relay.isConnected('m-work')).toBe(true)
        again.close()
        console.log(`[relay upgrade] the call ended ${waited} ms after the new socket said it was gone (the drain, 20 s, never reached)`)
        await response.body!.cancel().catch(() => {})
    }, 20_000)
})

describe('a handover on one machine: the new runner starts while the old one, of the build in production, is still there', () => {
    // Shared BERRY_HOME for CLI logger singleton across tests in this suite (logger caches its log path at first import).
    const cliHome = mkdtempSync(join(tmpdir(), 'berry-relay-handover-'))
    afterAll(() => {
        rmSync(cliHome, { recursive: true, force: true })
    })

    it('the old one takes the socket back each time it is let go of, until it goes out — and the new runner is back within three seconds of that', async () => {
        // The runner of this build, loaded here (not imported: the hub's type check does not reach into the cli), with a home of its own.
        process.env.BERRY_HOME = cliHome
        const cliSource = join(import.meta.dir, '..', '..', '..', 'cli', 'src')
        const { configuration } = (await import(join(cliSource, 'configuration.ts'))) as { configuration: { _setCliApiToken: (token: string) => void } }
        configuration._setCliApiToken('fixture-token')
        const { startRunnerRelay } = (await import(join(cliSource, 'modelRelay', 'runnerRelay.ts'))) as { startRunnerRelay: (deps: unknown) => RunnerLike }
        const { relay, port } = make({ drainTimeoutMs: 5_000 })
        const base = `http://127.0.0.1:${port}`
        const old = oldRunner(port, 'm-work')
        await until(() => relay.isConnected('m-work') && old.connected(), 'the old runner connected', 5_000)
        // Keys in memory only, and none: nothing is read from any directory, and no call is made.
        const keys = { held: async () => [], stamp: async () => 'stamp' }
        let made = 0
        const fresh = startRunnerRelay({
            machineId: 'm-work', keys, hubEntry: () => base, silenceMs: 3_000, pingMs: 100,
            socketFactory: (url: string, headers: Record<string, string>) => { made += 1; return new WebSocket(url, { headers }) },
        })
        await until(() => fresh.connected(), 'the new runner connected', 5_000)
        // The two run side by side for a moment, each taking the socket back from the other; then the old one goes out, as a runner being replaced does.
        await sleep(2_500)
        const wentOutAt = Date.now()
        const socketsByThen = { fresh: made, old: old.sockets() }
        old.stop()
        await until(() => fresh.connected(), 'the new runner connected again', 10_000)
        const gap = Date.now() - wentOutAt
        // A runner that has just started, replaced, tries again after 1, 2 and 4 seconds: with the old one going out within seconds, the machine is without a relay socket for a second or two — not the ten to thirty it would wait once those are used up.
        expect(gap).toBeLessThan(3_000)
        await sleep(1_500)
        expect(fresh.connected()).toBe(true)
        console.log(`[relay upgrade] handover: the new runner was back ${gap} ms after the old one went out (by then ${socketsByThen.fresh} socket(s) of the new runner's, ${socketsByThen.old} of the old one's)`)
        await fresh.stop()
        relay.stopTimers()
    }, 30_000)

    it('end-to-end 3-hop (SessionModelProxy -> Hub -> RunnerRelay -> Gateway): negotiates zstd zero-RTT, passes compressed req & coalesced DATA_ZSTD zero-decompress through Hub', async () => {
        process.env.BERRY_HOME = cliHome
        let upstreamServer: ReturnType<typeof Bun.serve> | null = null
        let proxy: { claudeBaseUrl: string; token: string; close: () => Promise<void> } | null = null
        let runner: RunnerLike | null = null
        try {
            const seenUpstream: Array<{ headers: Record<string, string>; body: string }> = []
            const sseChunks = [
                'event: message_start\ndata: {"type":"message_start"}\n\n',
                ...Array.from({ length: 12 }, (_, i) => `event: delta\ndata: {"i":${i},"text":"${'e2e-stream-token '.repeat(15)}"}\n\n`),
                'event: message_stop\ndata: {"type":"message_stop"}\n\n',
            ]
            upstreamServer = Bun.serve({
                hostname: '127.0.0.1',
                port: 0,
                async fetch(req) {
                    const hdrs: Record<string, string> = {}
                    req.headers.forEach((v, k) => { hdrs[k.toLowerCase()] = v })
                    seenUpstream.push({ headers: hdrs, body: await req.text() })
                    const stream = new ReadableStream<Uint8Array>({
                        async start(controller) {
                            controller.enqueue(utf8.encode(sseChunks[0]!))
                            await sleep(5)
                            for (const chunk of sseChunks.slice(1, -1)) controller.enqueue(utf8.encode(chunk))
                            await sleep(25)
                            controller.enqueue(utf8.encode(sseChunks.at(-1)!))
                            controller.close()
                        },
                    })
                    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
                },
            })
            const gwBase = `http://127.0.0.1:${upstreamServer.port}`
            const cliSource = join(import.meta.dir, '..', '..', '..', 'cli', 'src')
            const { configuration } = (await import(join(cliSource, 'configuration.ts'))) as { configuration: { _setCliApiToken: (token: string) => void } }
            configuration._setCliApiToken('fixture-token')
            const { startRunnerRelay } = (await import(join(cliSource, 'modelRelay', 'runnerRelay.ts'))) as { startRunnerRelay: (deps: unknown) => RunnerLike }
            const { SessionModelProxy } = (await import(join(cliSource, 'agentModelConfig', 'sessionProxy.ts'))) as {
                SessionModelProxy: { start: (opts: unknown) => Promise<{ claudeBaseUrl: string; token: string; close: () => Promise<void> }> }
            }

            const e2eCatalog: ModelCatalog = {
                revision: 1,
                updatedAt: 1,
                sources: [
                    { id: WORK, name: 'Work', baseUrl: gwBase, discoveredAt: null, claude: { authEnvName: 'ANTHROPIC_API_KEY', context1m: false }, dsh: {} },
                ],
                models: [],
                machines: { 'm-work': { name: 'Work', collectedAt: 1, claude: { status: 'managed', ownSourceId: WORK, seats: {} } } },
            }
            const relay = new ModelRelayService()
            relay.setCatalog(e2eCatalog)
            relays.push(relay)
            const hub = startHub(relay)
            hubs.push(hub)
            const hubBase = `http://127.0.0.1:${hub.port}`

            const keys = {
                held: async () => [{ agent: 'claude', protocol: 'anthropic-messages', baseUrl: gwBase, value: 'sk-e2e-test-key' }],
                stamp: async () => 'stamp',
            }
            runner = startRunnerRelay({
                machineId: 'm-work',
                keys,
                hubEntry: () => hubBase,
                downCoalesceMs: 15,
                socketFactory: (url: string, headers: Record<string, string>) => new WebSocket(url, { headers }),
            })
            await until(() => runner!.connected() && relay.isConnected('m-work'), 'runner connected', 5_000)
            // Wait a tick for the runner's `hello` control frame to be processed by Hub.
            await sleep(20)

            const sessionToken = relay.tokenFor({ sessionId: 's-e2e', machine: 'm-home', gateways: [{ sourceId: WORK, agent: 'claude' }] })
            // Allow registration frame to reach runner.
            await sleep(20)

            proxy = await SessionModelProxy.start({
                claude: { baseUrl: `${hubBase}/cli/model-call/claude/${WORK}`, authEnvName: 'ANTHROPIC_AUTH_TOKEN', apiKey: sessionToken },
            })

            const bigPrompt = JSON.stringify({ model: 'claude-sonnet-4-6', messages: [{ role: 'user', content: 'e2e-context-block '.repeat(500) }] })
            const expectedSse = sseChunks.join('')

            // Call 1: cold cache -> plaintext request, learns X-Berry-Relay-Caps: req-zstd,down-zstd.
            const res1 = await fetch(`${proxy.claudeBaseUrl}/v1/messages`, {
                method: 'POST',
                headers: { Authorization: `Bearer ${proxy.token}`, 'content-type': 'application/json' },
                body: bigPrompt,
            })
            expect(res1.status).toBe(200)
            expect(await res1.text()).toBe(expectedSse)

            // Call 2: warm cache -> zstd request + zero-decompress Hub passthrough + coalesced DATA_ZSTD downstream!
            const res2 = await fetch(`${proxy.claudeBaseUrl}/v1/messages`, {
                method: 'POST',
                headers: { Authorization: `Bearer ${proxy.token}`, 'content-type': 'application/json' },
                body: bigPrompt,
            })
            expect(res2.status).toBe(200)
            expect(await res2.text()).toBe(expectedSse)

            expect(seenUpstream).toHaveLength(2)
            expect(seenUpstream[0]!.body).toBe(bigPrompt)
            expect(seenUpstream[1]!.body).toBe(bigPrompt)
            expect(seenUpstream[1]!.headers['authorization']).toBe('Bearer sk-e2e-test-key')
            expect(Object.keys(seenUpstream[1]!.headers).some((k) => k.startsWith('x-berry-relay-'))).toBe(false)

            // Hub audit rows (newest first): Call 2 used reqEncoding='zstd' (wireBytesIn << bytesIn) and downCompressed=true; Call 1 was plaintext.
            const auditRows = relay.recentCalls()
            expect(auditRows).toHaveLength(2)
            expect(auditRows[0]).toMatchObject({
                model: 'claude-sonnet-4-6',
                end: 'ok',
                bytesIn: utf8.encode(bigPrompt).byteLength,
                reqEncoding: 'zstd',
                downCompressed: true,
            })
            expect(auditRows[0]!.wireBytesIn!).toBeLessThan(auditRows[0]!.bytesIn)
            expect(auditRows[1]!.reqEncoding).toBeUndefined()
            expect(auditRows[1]!.downCompressed).toBeUndefined()
        } finally {
            await proxy?.close()
            await runner?.stop()
            upstreamServer?.stop(true)
        }
    }, 30_000)
})
