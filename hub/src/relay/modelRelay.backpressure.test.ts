import { afterEach, describe, expect, it } from 'bun:test'
import { createHash, randomBytes } from 'node:crypto'
import { connect } from 'node:net'
import { MODEL_RELAY_FRAME, type ModelCatalog } from '@berry/protocol/modelCatalog'
import { ModelRelayService } from './modelRelay'

/**
 * The relay behind a real `Bun.serve`, with the relay socket handled as
 * `hub/src/web/server.ts` handles it, and a real WebSocket client for the
 * runner. What Bun does with a message it cannot queue — it answers 0 and the
 * message is gone, nothing is said — is only to be seen on Bun, and so is
 * `backpressureLimit` doing what the hub sets it for. The limit is set small
 * here (the hub's is twice the largest request body) so that the bodies stay
 * small: the mechanics do not depend on where the line is.
 */

const WORK = 'src_bbbbbbbb'
const sha = (value: string): string => createHash('sha256').update(value).digest('hex')
const utf8 = new TextEncoder()
const MiB = 1024 * 1024

function catalog(): ModelCatalog {
    return {
        revision: 1,
        updatedAt: 1,
        sources: [
            { id: WORK, name: 'Work', baseUrl: 'https://work.example.com/api', discoveredAt: null, claude: { authEnvName: 'ANTHROPIC_API_KEY', context1m: false }, dsh: {} },
        ],
        models: [],
        machines: { 'm-work': { name: 'Work', collectedAt: 1, claude: { status: 'managed', ownSourceId: WORK, seats: {} } } },
    }
}

interface RelayData { machineId: string; relay: true }

/** The hub's end: the relay's socket at `MODEL_RELAY_RUNNER_PATH`, and the entry (the bearer place only). */
async function startHub(relay: ModelRelayService, backpressureLimit: number): Promise<{ port: number; stop: () => void }> {
    const server = Bun.serve<RelayData>({
        hostname: '127.0.0.1',
        port: 0,
        idleTimeout: 30,
        websocket: {
            perMessageDeflate: true,
            backpressureLimit,
            open: (ws) => relay.onOpen(ws as never),
            message: (ws, message) => relay.onMessage(ws as never, message as string | ArrayBuffer | Uint8Array),
            close: (ws, code, reason) => relay.onClose(ws as never, code, reason),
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

interface RunnerView {
    text: Array<Record<string, unknown>>
    /** What the hub sent as bytes: the request bodies, in 64 KiB pieces, each piece behind its stream id. */
    binaries: Array<{ id: number; bytes: number; data: Uint8Array }>
    closed: { code: number; reason: string } | null
}

/** A real client (Bun's, as the runner's), reading what the hub sends. */
function runnerOn(port: number): RunnerView & { whenOpened: Promise<void> } {
    const view: RunnerView = { text: [], binaries: [], closed: null }
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/runner-relay?machineId=m-work`)
    ws.binaryType = 'arraybuffer'
    let markOpened!: () => void
    const whenOpened = new Promise<void>((resolve) => { markOpened = resolve })
    ws.onopen = () => markOpened()
    ws.onmessage = (event) => {
        const data = event.data
        if (typeof data === 'string') view.text.push(JSON.parse(data) as Record<string, unknown>)
        else {
            const bytes = new Uint8Array(data as ArrayBuffer)
            view.binaries.push({ id: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0), bytes: bytes.byteLength - 4, data: bytes.slice(4) })
        }
    }
    ws.onclose = (event) => { view.closed = { code: event.code, reason: event.reason } }
    ws.onerror = () => { /* a close the test asked for */ }
    return Object.assign(view, { whenOpened })
}

/**
 * A runner that does not read: the WebSocket handshake over a raw TCP socket,
 * then nothing. What the hub sends stays waiting on the hub's side, whatever
 * the hub's limit is — which is what a slow or sleeping runner looks like.
 */
function silentRunnerOn(port: number): Promise<{ opened: Promise<void>; destroy: () => void }> {
    const socket = connect(port, '127.0.0.1')
    let markOpened!: () => void
    const opened = new Promise<void>((resolve) => { markOpened = resolve })
    let received = ''
    socket.on('connect', () => {
        socket.write(`GET /api/runner-relay?machineId=m-work HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n\r\n`)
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

const opened = (view: RunnerView): number[] => view.text.filter((frame) => frame.t === 'open').map((frame) => frame.id as number)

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
        await Bun.sleep(10)
    }
}

const relays: ModelRelayService[] = []
const hubs: Array<{ stop: () => void }> = []
const silent: Array<{ destroy: () => void }> = []

async function setup(backpressureLimit: number): Promise<{ relay: ModelRelayService; port: number }> {
    const relay = new ModelRelayService()
    relay.setCatalog(catalog())
    relays.push(relay)
    const hub = await startHub(relay, backpressureLimit)
    hubs.push(hub)
    return { relay, port: hub.port }
}

afterEach(() => {
    for (const runner of silent.splice(0)) runner.destroy()
    for (const hub of hubs.splice(0)) hub.stop()
    for (const relay of relays.splice(0)) relay.stopTimers()
})

describe('frames behind a big request body on a runner\'s relay socket, on real Bun', () => {
    it('Bun drops what it cannot queue, and the relay sees it: the call ends with an error frame and a row, and the socket is closed for the runner to come back', async () => {
        const LIMIT = MiB
        const { relay, port } = await setup(LIMIT)
        const runner = await silentRunnerOn(port)
        silent.push(runner)
        await runner.opened
        const token = relay.tokenFor({ sessionId: 's1', machine: 'm-home', gateways: [{ sourceId: WORK, agent: 'claude' }] })
        // Two sessions' calls, to a runner that reads nothing. The body goes in 64 KiB pieces: the first piece past
        // the limit is what Bun drops, and the call it belonged to is ended at once — not when a whole body's frame is turned away.
        const size = 8 * MiB
        const [first, second] = await Promise.all([
            relay.call(request(token, size), 'claude', WORK, '/v1/messages'),
            relay.call(request(token, size), 'claude', WORK, '/v1/messages'),
        ])
        // (The two resume in the order their bodies were read in, which is not the call's to choose.)
        expect([first.status, second.status].sort()).toEqual([200, 503])
        const cut = first.status === 200 ? first : second
        const other = first.status === 200 ? second : first
        expect(cut.status).toBe(200)
        // The call whose piece Bun could not queue: the session's answer ends with the hub's error frame, and the socket is closed.
        const frames = await readWhole(cut.body!)
        expect(frames.at(-1)).toEqual({ type: MODEL_RELAY_FRAME.ERROR, payload: { message: "the machine holding this gateway's key could not be reached just now" } })
        expect(relay.isConnected('m-work')).toBe(false)
        // The other call resumes after that, and is not handed to a socket that is closing: refused in plain words.
        expect(other.status).toBe(503)
        expect(await other.json()).toEqual({ type: 'error', error: { type: 'api_error', message: "no machine holding this gateway's key is connected to the hub right now" } })
        // Newest first: the refusal, then the call that was handed to and cut.
        await until(() => relay.recentCalls().length === 2, 'both rows')
        expect(relay.recentCalls().map((row) => [row.end, row.reason])).toEqual([
            ['refused', "no machine holding this gateway's key is connected to the hub right now"],
            ['error', 'a frame to the holder was dropped'],
        ])
        expect(relay.recentCalls().map((row) => row.bytesIn)).toEqual([0, size])
    }, 30_000)

    it('with room for the bodies (the hub sets twice the largest one) both calls go through whole — each in 64 KiB pieces, in order — and nothing is closed', async () => {
        const { relay, port } = await setup(2 * MiB)
        const runner = runnerOn(port)
        await runner.whenOpened
        const token = relay.tokenFor({ sessionId: 's1', machine: 'm-home', gateways: [{ sourceId: WORK, agent: 'claude' }] })
        const size = MiB - 4096
        const [first, second] = await Promise.all([
            relay.call(request(token, size), 'claude', WORK, '/v1/messages'),
            relay.call(request(token, size), 'claude', WORK, '/v1/messages'),
        ])
        expect(first.status).toBe(200)
        expect(second.status).toBe(200)
        // 64 KiB pieces stay well under the 1 MiB a WebSocket frame may have through a CDN in front of the hub, and never head-of-line block the small frames.
        const pieces = Math.ceil(size / (64 * 1024))
        await until(() => runner.binaries.length === 2 * pieces, 'both bodies in pieces')
        expect(opened(runner).sort((a, b) => a - b)).toEqual([1, 2])
        const of = (id: number) => runner.binaries.filter((frame) => frame.id === id)
        const expected = [...Array(pieces - 1).fill(64 * 1024), size - (pieces - 1) * 64 * 1024]
        expect(of(1).map((frame) => frame.bytes)).toEqual(expected)
        expect(of(2).map((frame) => frame.bytes)).toEqual(expected)
        // Each stream's chunks arrive in exact order and intact (round-robin
        // interleaving across streams prevents one large prompt from head-of-line
        // blocking another concurrent call on the same relay socket).
        expect(of(1).length).toBe(pieces)
        expect(of(2).length).toBe(pieces)
        const want = new Uint8Array(size)
        want.set(utf8.encode('{"model":"made-up-model","padding":"'), 0)
        for (const id of [1, 2]) {
            const got = new Uint8Array(size)
            let at = 0
            for (const frame of of(id)) {
                got.set(frame.data, at)
                at += frame.data.byteLength
            }
            expect(at).toBe(size)
            expect(Buffer.compare(Buffer.from(got), Buffer.from(want))).toBe(0)
        }
        expect(runner.closed).toBeNull()
        expect(sha(token)).toHaveLength(64)
        await first.body!.cancel()
        await second.body!.cancel()
        expect(relay.recentCalls().map((row) => row.end)).toEqual(['cancelled', 'cancelled'])
    }, 30_000)
})
