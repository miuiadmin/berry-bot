import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createZstdCompress } from 'node:zlib'
import {
    MODEL_RELAY_BODY_ENCODING_HEADER,
    MODEL_RELAY_MODEL_HEADER,
    MODEL_RELAY_RAW_BYTES_HEADER,
    MODEL_RELAY_WS_STREAM_ID_MASK,
    MODEL_RELAY_WS_ZSTD_BIT,
    MODEL_RELAY_DATA_IDLE_TIMEOUT_MS,
    type DshProtocol,
} from '@berry/protocol/modelCatalog'
import { configuration } from '@/configuration'
import { safeZstdDecompressRelay, zstdCompressRelay } from '@/agentModelConfig/relayFrames'
import type { HeldKey, MachineKeyStore } from './machineKeys'
import { computeRelayReconnectDelay, relaySocketUrlFor, startRunnerRelay, type RunnerRelayDeps } from './runnerRelay'

const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }))

vi.mock('@/ui/logger', () => ({
    logger: log,
}))

const HUB_TOKEN = 'cli-token-for-the-relay-tests'

/** A stand-in for the hub's end of the relay socket: what the runner sends is kept, what the hub sends is the test's to say. */
class FakeSocket {
    readyState = 0
    binaryType = ''
    onopen: (() => void) | null = null
    onmessage: ((event: { data: string | ArrayBuffer | Uint8Array }) => void) | null = null
    onclose: ((event: { code: number; reason: string }) => void) | null = null
    onerror: ((event: unknown) => void) | null = null
    readonly sent: Array<string | Uint8Array> = []
    closeCalls = 0

    constructor(
        readonly url: string,
        readonly headers: Record<string, string>,
    ) {}

    send(data: string | ArrayBuffer | Uint8Array): void {
        this.sent.push(typeof data === 'string' ? data : new Uint8Array(data as ArrayBuffer | Uint8Array).slice())
    }

    close(): void {
        this.closeCalls += 1
        this.readyState = 3
    }

    // ---- what the hub does
    open(): void {
        this.readyState = 1
        this.onopen?.()
    }
    receiveText(text: string): void {
        this.onmessage?.({ data: text })
    }
    /** A binary frame as a browser hands it over with `binaryType = "arraybuffer"`. */
    receiveBinary(bytes: Uint8Array): void {
        this.onmessage?.({ data: bytes.slice().buffer })
    }
    closeFromServer(code = 1000, reason = ''): void {
        this.readyState = 3
        this.onclose?.({ code, reason })
    }

    // ---- what the runner said
    textFrames(): Array<Record<string, unknown>> {
        return this.sent.filter((frame): frame is string => typeof frame === 'string').map((frame) => JSON.parse(frame) as Record<string, unknown>)
    }
    binaryFrames(): Array<{ id: number; bytes: Uint8Array }> {
        return this.sent
            .filter((frame): frame is Uint8Array => typeof frame !== 'string')
            .map((bytes) => ({
                id: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0),
                bytes: bytes.slice(4),
            }))
    }
    payloadOf(id: number): Uint8Array {
        const parts = this.binaryFrames().filter((frame) => frame.id === id).map((frame) => frame.bytes)
        const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0))
        let at = 0
        for (const part of parts) {
            out.set(part, at)
            at += part.byteLength
        }
        return out
    }
}

/** A gateway as the hub names it in its frames. */
const gateway = (id: string, agent: 'claude' | 'dsh', protocol: DshProtocol, gatewayBase: string) => ({ id, agent, protocol, gatewayBase })
const gatewayOf = gateway

/** This machine's keys, as `MachineKeyStore` would answer: changeable from the test. */
function keyStore(initial: HeldKey[], initialStamp = 'stamp-1') {
    const state = { held: initial, stamp: initialStamp, fail: false }
    const store = {
        state,
        held: vi.fn(async () => {
            if (state.fail) throw new Error('Could not read DSH configuration')
            return state.held
        }),
        stamp: vi.fn(async () => state.stamp),
    }
    return store as unknown as MachineKeyStore & typeof store
}

const dshKey = (baseUrl: string, value: string, protocol: DshProtocol = 'anthropic-messages'): HeldKey => ({ agent: 'dsh', protocol, baseUrl, value })
const claudeKey = (baseUrl: string, value: string): HeldKey => ({ agent: 'claude', protocol: 'anthropic-messages', baseUrl, value })

/** A binary frame as the hub sends a call's body: the stream id (4 bytes, big-endian), then the bytes. */
const bodyFrame = (id: number, body: Uint8Array | string): Uint8Array => {
    const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body
    const out = new Uint8Array(4 + bytes.byteLength)
    new DataView(out.buffer).setUint32(0, id)
    out.set(bytes, 4)
    return out
}
const cut = (bytes: Uint8Array, at: number): [Uint8Array, Uint8Array] => [bytes.slice(0, at), bytes.slice(at)]

type Gateway = {
    baseUrl: string
    seen: Array<{ method?: string; url: string; authorization?: string; xApiKey?: string; googKey?: string; anthropicBeta?: string; contentType?: string; body: string }>
    /** Set by a handler that wants to know when the runner let go of its request. */
    closed: Promise<void>
}

describe('startRunnerRelay', () => {
    const servers: Server[] = []
    const relays: Array<{ stop: () => Promise<void> }> = []
    const sockets: FakeSocket[] = []
    let previousToken: string
    let hubEntry = 'https://hub.example.com'

    /** A stand-in gateway on a loopback port that records what it is asked and answers as `handler` says. */
    async function startGateway(handler: (req: IncomingMessage, res: ServerResponse, body: string, closed: () => void) => void): Promise<Gateway> {
        const seen: Gateway['seen'] = []
        let markClosed!: () => void
        const closed = new Promise<void>((resolve) => { markClosed = resolve })
        const server = createServer((req, res) => {
            const chunks: Buffer[] = []
            req.on('data', (chunk: Buffer) => chunks.push(chunk))
            req.on('close', markClosed)
            res.on('close', markClosed)
            req.on('end', () => {
                const body = Buffer.concat(chunks).toString('utf8')
                seen.push({
                    method: req.method,
                    url: req.url ?? '',
                    authorization: req.headers.authorization,
                    xApiKey: req.headers['x-api-key'] as string | undefined,
                    googKey: req.headers['x-goog-api-key'] as string | undefined,
                    anthropicBeta: req.headers['anthropic-beta'] as string | undefined,
                    contentType: req.headers['content-type'] as string | undefined,
                    body,
                })
                handler(req, res, body, markClosed)
            })
        })
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
        servers.push(server)
        const address = server.address() as AddressInfo
        return { baseUrl: `http://127.0.0.1:${address.port}`, seen, closed }
    }

    /** What the hub's `/health` says, for the tests that have the runner look at it; a test changes the reply. By default: nothing usable (an old hub, or no such page). */
    const health = {
        reply: (): Promise<Response> => Promise.resolve(new Response('not found', { status: 404 })),
        asks: 0,
        fetch: (input: string | URL): Promise<Response> => {
            expect(String(input)).toBe('https://hub.example.com/health')
            health.asks += 1
            return health.reply()
        },
    }

    function startRelay(keys: MachineKeyStore, machineId = 'machine-1', more: Partial<RunnerRelayDeps> = {}) {
        const socketFactory: NonNullable<RunnerRelayDeps['socketFactory']> = (url, headers) => {
            const socket = new FakeSocket(url, headers)
            sockets.push(socket)
            return socket as unknown as WebSocket
        }
        const relay = startRunnerRelay({ machineId, keys, hubEntry: () => hubEntry, socketFactory, ...more })
        relays.push(relay)
        return { relay, socket: sockets[sockets.length - 1]! }
    }

    /**
     * A hub behind its reverse proxy: while it is down every upgrade is answered 502 (Bun's client reports 1002);
     * once it is up it takes the socket and — as `ModelRelayService.onOpen` does — closes a runner's older
     * socket with 4001 when a newer one of the same runner opens. `/health` can be held, to be answered by the test.
     */
    function proxyHub(): { state: { up: boolean; made: FakeSocket[]; current: FakeSocket | null; asks: number; hold: boolean; answer: (() => void) | null }; socketFactory: NonNullable<RunnerRelayDeps['socketFactory']>; healthFetch: NonNullable<RunnerRelayDeps['healthFetch']> } {
        const state = { up: false, made: [] as FakeSocket[], current: null as FakeSocket | null, asks: 0, hold: false, answer: null as (() => void) | null }
        const socketFactory: NonNullable<RunnerRelayDeps['socketFactory']> = (url, headers) => {
            const socket = new FakeSocket(url, headers)
            state.made.push(socket)
            void Promise.resolve().then(() => {
                if (!state.up) {
                    socket.closeFromServer(1002, 'Expected 101 status code')
                    return
                }
                const previous = state.current
                state.current = socket
                socket.open()
                if (previous && previous !== socket && previous.readyState === 1) previous.closeFromServer(4001, 'replaced by a newer connection of the same runner')
            })
            return socket as unknown as WebSocket
        }
        const healthFetch: NonNullable<RunnerRelayDeps['healthFetch']> = () => {
            state.asks += 1
            const reply = (): Response => (state.up ? Response.json({ status: 'ok', capabilities: { modelRelay: true } }) : new Response(null, { status: 502 }))
            if (!state.hold) return Promise.resolve(reply())
            return new Promise<Response>((resolve) => { state.answer = () => resolve(reply()) })
        }
        return { state, socketFactory, healthFetch }
    }

    /** Every audit line so far, as the JSON the runner wrote after its marker. */
    function audits(): Array<Record<string, unknown>> {
        return log.info.mock.calls.map((call) => {
            const line = String(call[0])
            expect(line.startsWith('[model-relay] ')).toBe(true)
            return JSON.parse(line.slice('[model-relay] '.length)) as Record<string, unknown>
        })
    }

    async function waitForAudit(event: string, nth = 0): Promise<Record<string, unknown>> {
        return vi.waitFor(() => {
            const found = audits().filter((audit) => audit.event === event)
            expect(found.length, `audit "${event}"`).toBeGreaterThan(nth)
            return found[nth]!
        }, { timeout: 5000, interval: 10 })
    }

    /** Wait until the runner's answer to stream `id` is complete (`end` or `error` frame). */
    async function waitForEndOf(socket: FakeSocket, id: number): Promise<Record<string, unknown>> {
        return vi.waitFor(() => {
            const last = socket.textFrames().filter((frame) => frame.id === id && (frame.t === 'end' || frame.t === 'error'))
            expect(last, `end of stream ${id}`).toHaveLength(1)
            return last[0]!
        }, { timeout: 5000, interval: 10 })
    }

    beforeEach(() => {
        log.info.mockClear()
        log.warn.mockClear()
        sockets.length = 0
        hubEntry = 'https://hub.example.com'
        health.reply = () => Promise.resolve(new Response('not found', { status: 404 }))
        health.asks = 0
        previousToken = configuration.cliApiToken
        configuration._setCliApiToken(HUB_TOKEN)
    })

    afterEach(async () => {
        while (relays.length > 0) await relays.pop()!.stop()
        while (servers.length > 0) {
            const server = servers.pop()!
            await new Promise<void>((resolve) => server.close(() => resolve()))
        }
        configuration._setCliApiToken(previousToken)
        vi.restoreAllMocks()
    })

    describe('relaySocketUrlFor', () => {
        it('is the hub\'s relay path on the entry the runner is on, over WebSocket, naming the machine', () => {
            expect(relaySocketUrlFor('https://hub.example.com', 'machine-1')).toBe('wss://hub.example.com/api/runner-relay?machineId=machine-1')
            expect(relaySocketUrlFor('http://127.0.0.1:3006/', 'machine-1')).toBe('ws://127.0.0.1:3006/api/runner-relay?machineId=machine-1')
            // A machine id is escaped.
            expect(relaySocketUrlFor('https://hub.example.com', 'machine id')).toBe('wss://hub.example.com/api/runner-relay?machineId=machine+id')
        })

        it('keeps a path prefix of the hub entry, as the runner\'s other URLs to the hub do', () => {
            expect(relaySocketUrlFor('https://example.com/berry-bot///', 'machine-1')).toBe('wss://example.com/berry-bot/api/runner-relay?machineId=machine-1')
        })
    })

    describe('the socket to the hub', () => {
        it('needs the hub\'s token, and refuses to start without it', () => {
            configuration._setCliApiToken('')
            expect(() => startRunnerRelay({ machineId: 'machine-1', keys: keyStore([]), hubEntry: () => hubEntry, socketFactory: (() => new FakeSocket('', {})) as unknown as NonNullable<RunnerRelayDeps['socketFactory']> }))
                .toThrow("The relay socket needs the hub's token (CLI_API_TOKEN)")
        })

        it('connects to the hub with the runner\'s token, and audits that it did without the token', async () => {
            const keys = keyStore([claudeKey('https://gw-a.example.com', 'sk-claude-for-gw-a')])
            const { relay, socket } = startRelay(keys)

            // One socket, to the hub's relay path, bearing the runner's token as the hub's CLI is asked to.
            expect(sockets).toHaveLength(1)
            expect(socket.url).toBe('wss://hub.example.com/api/runner-relay?machineId=machine-1')
            expect(socket.headers).toEqual({ authorization: `Bearer ${HUB_TOKEN}` })
            expect(socket.binaryType).toBe('arraybuffer')
            expect(relay.connected()).toBe(false)

            // The keys were read at once, and only their number is said.
            expect(await waitForAudit('keys-read')).toEqual({ event: 'keys-read', gateways: 1 })

            socket.open()
            expect(relay.connected()).toBe(true)
            expect(await waitForAudit('connected')).toEqual({ event: 'connected' })

            const lines = log.info.mock.calls.map((call) => String(call[0]))
            expect(lines).toHaveLength(2)
            for (const line of lines) {
                expect(line.startsWith('[model-relay] ')).toBe(true)
                expect(line).not.toContain(HUB_TOKEN)
                expect(line).not.toContain('sk-claude-for-gw-a')
            }
        })

        it('a reading of the keys that fails is audited as no keys, not a crash', async () => {
            const keys = keyStore([])
            keys.state.fail = true
            startRelay(keys)
            expect(await waitForAudit('keys-read')).toEqual({ event: 'keys-read', gateways: 0 })
        })

        it('when the hub closes the socket, calls under way are cut, and the runner connects again, to the entry it is on by then', async () => {
            let hang!: () => void
            const gw = await startGateway((_req, res) => {
                res.writeHead(200, { 'content-type': 'text/event-stream' })
                res.write('event: message_start\n')
                // Never ends: the hub goes away first.
                hang = () => res.destroy()
            })
            const keys = keyStore([dshKey(gw.baseUrl, 'sk-dsh-real')])
            const { socket } = startRelay(keys)
            socket.open()
            const source = gateway('src_bbbbbbbb', 'dsh', 'anthropic-messages', gw.baseUrl)
            socket.receiveText(JSON.stringify({ t: 'register', session: 'sess-1', tokenHash: 'hash-1', sources: [source] }))
            await waitForAudit('session-admitted')

            socket.receiveText(JSON.stringify({ t: 'open', id: 1, session: 'sess-1', tokenHash: 'hash-1', source, method: 'POST', path: '/v1/messages', headers: {}, bodyBytes: 0, authStyle: 'x-api-key' }))
            await vi.waitFor(() => expect(socket.binaryFrames().filter((frame) => frame.id === 1)).toHaveLength(1))

            // The hub drops the connection.
            socket.closeFromServer(1006, 'abnormal closure')
            expect(await waitForAudit('disconnected')).toEqual({ event: 'disconnected', code: 1006, reason: 'abnormal closure' })
            // The call that was under way is cut at once, and said to be the connection's doing.
            await gw.closed
            expect(await waitForAudit('call')).toMatchObject({ session: 'sess-1', gateway: 'src_bbbbbbbb', end: 'error', reason: 'the connection to the hub dropped' })
            expect(socket.textFrames().some((frame) => frame.t === 'end' && frame.id === 1)).toBe(false)
            hang()

            // The runner's entry moved while it was away (a failover): the new socket goes there.
            hubEntry = 'https://fallback.example.com/'
            await vi.waitFor(() => expect(sockets).toHaveLength(2), { timeout: 4000, interval: 20 })
            expect(sockets[1]!.url).toBe('wss://fallback.example.com/api/runner-relay?machineId=machine-1')
            expect(sockets[1]!.headers).toEqual({ authorization: `Bearer ${HUB_TOKEN}` })
        })

        it('follows the runner\'s own socket: when that connects again, or the runner is on another hub entry, the relay socket is opened again — there, and at once', async () => {
            const keys = keyStore([])
            const { relay, socket } = startRelay(keys)
            socket.open()
            // The runner's own socket connected for the first time: the relay socket is already open on that entry; nothing to do.
            relay.hubSocket('connected', 'https://hub.example.com')
            expect(sockets).toHaveLength(1)
            expect(relay.connected()).toBe(true)
            // The runner's own socket was gone and is back (the machine woke, the network changed): the relay socket, open all along, may only look it; a new one is opened now, not after a backoff.
            relay.hubSocket('disconnected', 'https://hub.example.com')
            relay.hubSocket('connected', 'https://hub.example.com')
            expect(sockets).toHaveLength(2)
            expect(socket.closeCalls).toBe(1)
            expect(relay.connected()).toBe(false)
            sockets[1]!.open()
            expect(relay.connected()).toBe(true)
            expect(await waitForAudit('connected', 1)).toEqual({ event: 'connected' })
            expect(await waitForAudit('reopened')).toMatchObject({ event: 'reopened', reason: "the runner's own socket to the hub is back" })
            // The relay socket that came back by itself after the runner's own socket did is left alone.
            relay.hubSocket('disconnected', 'https://hub.example.com')
            sockets[1]!.closeFromServer(1006, '')
            await vi.waitFor(() => expect(sockets).toHaveLength(3), { timeout: 4000, interval: 20 })
            sockets[2]!.open()
            relay.hubSocket('connected', 'https://hub.example.com')
            expect(sockets).toHaveLength(3)
            expect(sockets[2]!.closeCalls).toBe(0)
            // The runner moved to a fallback entry: again, on that entry.
            hubEntry = 'https://fallback.example.com/'
            relay.hubSocket('connected', 'https://fallback.example.com/')
            expect(sockets).toHaveLength(4)
            expect(sockets[3]!.url).toBe('wss://fallback.example.com/api/runner-relay?machineId=machine-1')
            expect(sockets[3]!.headers).toEqual({ authorization: `Bearer ${HUB_TOKEN}` })
            // A socket let go of is no longer listened to: its closing — late, or never — reconnects nothing.
            socket.closeFromServer(1006, '')
            sockets[2]!.closeFromServer(1006, '')
            await new Promise((resolve) => setTimeout(resolve, 700))
            expect(sockets).toHaveLength(4)
            expect(relay.connected()).toBe(false)
            sockets[3]!.open()
            expect(relay.connected()).toBe(true)
            // The same entry, connected for the first time again after a shutdown: not before the relay was started afresh.
            expect(log.warn).not.toHaveBeenCalled()
        })

        it('when the hub goes silent — no frame for three of its ping intervals, once it has shown that it sends them — the relay socket is opened again', async () => {
            vi.useFakeTimers()
            try {
                const keys = keyStore([])
                const { relay, socket } = startRelay(keys, 'machine-1', { silenceMs: 45_000 })
                await vi.advanceTimersByTimeAsync(0)
                socket.open()
                // A hub that never said "ping" is not held silent: an earlier hub sends only WebSocket pings, which no client sees.
                await vi.advanceTimersByTimeAsync(10 * 60_000)
                expect(sockets).toHaveLength(1)
                expect(socket.closeCalls).toBe(0)
                // This hub does; from now on, silence is its doing.
                socket.receiveText('{"t":"ping"}')
                await vi.advanceTimersByTimeAsync(30_000)
                socket.receiveText('{"t":"ping"}')
                await vi.advanceTimersByTimeAsync(44_000)
                expect(sockets).toHaveLength(1)
                // Past 45 s without a word (the watch looks every 5 s): opened again, and said so.
                await vi.advanceTimersByTimeAsync(6_000)
                expect(sockets).toHaveLength(2)
                expect(socket.closeCalls).toBe(1)
                expect(await waitForAudit('reopened')).toMatchObject({ event: 'reopened', reason: expect.stringMatching(/^no frame from the hub for \d+ ms$/) })
                // The new one is answered as long as the hub keeps talking.
                sockets[1]!.open()
                for (let tick = 0; tick < 24; tick += 1) {
                    await vi.advanceTimersByTimeAsync(15_000)
                    sockets[1]!.receiveText('{"t":"ping"}')
                }
                expect(sockets).toHaveLength(2)
                expect(relay.connected()).toBe(true)
                // Anything the hub sends counts as a word, not only the ping.
                sockets[1]!.receiveText('not json')
                await vi.advanceTimersByTimeAsync(20_000)
                expect(sockets).toHaveLength(2)
            } finally {
                vi.useRealTimers()
            }
        })

        it('a hub that will not take the relay socket (it answers something else than an upgrade): while the refusals are seconds apart the retries stay seconds apart; once they have gone on for ten seconds they become minutes apart, and one line says why', async () => {
            vi.useFakeTimers()
            try {
                const keys = keyStore([])
                startRelay(keys, 'machine-1', { healthFetch: health.fetch })
                await vi.advanceTimersByTimeAsync(0)
                expect(sockets).toHaveLength(1)
                // Nothing usable from /health (an old hub has no such answer): the socket is tried as always.
                expect(health.asks).toBe(1)
                const refused = (socket: FakeSocket): void => socket.closeFromServer(1002, 'Expected 101 status code')
                // 0, 0.5, 1.5, 3.5, 7.5 s: refused each time — as a hub that is restarting for a few seconds would refuse them too.
                refused(sockets[0]!)
                await vi.advanceTimersByTimeAsync(600)
                expect(sockets).toHaveLength(2)
                refused(sockets[1]!)
                await vi.advanceTimersByTimeAsync(1_100)
                expect(sockets).toHaveLength(3)
                refused(sockets[2]!)
                expect(log.warn).not.toHaveBeenCalled()
                await vi.advanceTimersByTimeAsync(2_100)
                expect(sockets).toHaveLength(4)
                refused(sockets[3]!)
                await vi.advanceTimersByTimeAsync(4_100)
                expect(sockets).toHaveLength(5)
                refused(sockets[4]!)
                expect(log.warn).not.toHaveBeenCalled()
                // The sixth, twelve and a half seconds after the first: said in plain words — restarting, most likely — and the next try is a minute away, then two, four...
                await vi.advanceTimersByTimeAsync(5_100)
                expect(sockets).toHaveLength(6)
                refused(sockets[5]!)
                await vi.advanceTimersByTimeAsync(59_000)
                expect(sockets).toHaveLength(6)
                const said = log.warn.mock.calls.map((call) => call.map(String).join(' ')).join('\n')
                expect(said).toMatch(/Most likely it is still restarting/)
                expect(said).not.toMatch(/before calls between runners/)
                expect(said).not.toContain(HUB_TOKEN)
                const said2 = (): string => log.warn.mock.calls.map((call) => call.map(String).join(' ')).join('\n')
                await vi.advanceTimersByTimeAsync(2_000)
                expect(sockets).toHaveLength(7)
                refused(sockets[6]!)
                await vi.advanceTimersByTimeAsync(119_000)
                expect(sockets).toHaveLength(7)
                await vi.advanceTimersByTimeAsync(2_000)
                expect(sockets).toHaveLength(8)
                expect(log.warn).toHaveBeenCalledTimes(2)
                // The second slow refusal — refused for a minute and a half now — is said in full: it may be a hub of a build from before calls between runners.
                expect(said2()).toMatch(/or it is a hub from before calls between runners/)
                // A hub that takes it at last ends the streak: the ladder starts over.
                sockets[7]!.open()
                sockets[7]!.closeFromServer(1006, '')
                await vi.advanceTimersByTimeAsync(600)
                expect(sockets).toHaveLength(9)
                refused(sockets[8]!)
                await vi.advanceTimersByTimeAsync(1_100)
                expect(sockets).toHaveLength(10)
                // `/health` was looked at at the start, and before each slow retry: three times.
                expect(health.asks).toBe(3)
            } finally {
                vi.useRealTimers()
            }
        })

        it('the hub restarting behind its reverse proxy for five seconds: the relay socket is back with the hub, within seconds — not a minute later — and nothing says the hub is of an earlier build', async () => {
            vi.useFakeTimers()
            try {
                let up = false
                const made: FakeSocket[] = []
                // What the proxy does with the upgrade while the hub is down (502, which Bun's client reports as 1002), answered as the runner's event loop gets to it.
                const socketFactory: NonNullable<RunnerRelayDeps['socketFactory']> = (url, headers) => {
                    const socket = new FakeSocket(url, headers)
                    made.push(socket)
                    void Promise.resolve().then(() => { if (up) socket.open(); else socket.closeFromServer(1002, 'Expected 101 status code') })
                    return socket as unknown as WebSocket
                }
                const healthFetch: NonNullable<RunnerRelayDeps['healthFetch']> = () => Promise.resolve(up ? Response.json({ status: 'ok', capabilities: { modelRelay: true } }) : new Response('502 Bad Gateway', { status: 502 }))
                const relay = startRunnerRelay({ machineId: 'machine-1', keys: keyStore([]), hubEntry: () => hubEntry, socketFactory, healthFetch })
                relays.push(relay)
                // 0, 0.5, 1.5, 3.5 s: refused, the hub is down.
                await vi.advanceTimersByTimeAsync(5_500)
                expect(made).toHaveLength(4)
                expect(relay.connected()).toBe(false)
                expect(log.warn).not.toHaveBeenCalled()
                // The hub is up at 5 s; the runner's own socket is back at 5.5 s and says so: the try waiting for 7.5 s is made now.
                up = true
                relay.hubSocket('disconnected', hubEntry)
                relay.hubSocket('connected', hubEntry)
                await vi.advanceTimersByTimeAsync(100)
                expect(relay.connected()).toBe(true)
                expect(made).toHaveLength(5)
                expect(log.warn).not.toHaveBeenCalled()
            } finally {
                vi.useRealTimers()
            }
        })

        it('the same restart without the runner\'s own socket to tell it: the retries keep their seconds while the refusals are seconds apart, so the socket is back at the hub\'s next try', async () => {
            vi.useFakeTimers()
            try {
                let up = false
                const made: FakeSocket[] = []
                const socketFactory: NonNullable<RunnerRelayDeps['socketFactory']> = (url, headers) => {
                    const socket = new FakeSocket(url, headers)
                    made.push(socket)
                    void Promise.resolve().then(() => { if (up) socket.open(); else socket.closeFromServer(1002, 'Expected 101 status code') })
                    return socket as unknown as WebSocket
                }
                const healthFetch: NonNullable<RunnerRelayDeps['healthFetch']> = () => Promise.resolve(up ? Response.json({ status: 'ok', capabilities: { modelRelay: true } }) : new Response('502 Bad Gateway', { status: 502 }))
                const relay = startRunnerRelay({ machineId: 'machine-1', keys: keyStore([]), hubEntry: () => hubEntry, socketFactory, healthFetch })
                relays.push(relay)
                await vi.advanceTimersByTimeAsync(5_000)
                up = true
                await vi.advanceTimersByTimeAsync(2_600)
                // Tried at 0, 0.5, 1.5, 3.5, 7.5 s: the fifth found the hub up.
                expect(made).toHaveLength(5)
                expect(relay.connected()).toBe(true)
                expect(log.warn).not.toHaveBeenCalled()
            } finally {
                vi.useRealTimers()
            }
        })

        it('a hub that sent its ping and then stopped — rolled back to a build with the socket but without the ping — is left alone, as one that never sent it is: not reopened every 45 seconds, with the calls under way cut each time', async () => {
            vi.useFakeTimers()
            try {
                const keys = keyStore([])
                const { relay, socket } = startRelay(keys, 'machine-1', { silenceMs: 45_000 })
                socket.open()
                // The hub of the new build: its ping is seen.
                socket.receiveText('{"t":"ping"}')
                await vi.advanceTimersByTimeAsync(15_000)
                socket.receiveText('{"t":"ping"}')
                // The hub goes away and comes back as a build from before the ping: it still takes the socket, but sends only WebSocket pings, which no client shows.
                socket.closeFromServer(1006, '')
                await vi.advanceTimersByTimeAsync(600)
                expect(sockets).toHaveLength(2)
                sockets[1]!.open()
                // Six minutes on it: the socket stays, nothing is reopened.
                for (let tick = 0; tick < 24; tick += 1) await vi.advanceTimersByTimeAsync(15_000)
                expect(sockets).toHaveLength(2)
                expect(relay.connected()).toBe(true)
                expect(audits().filter((audit) => audit.event === 'reopened')).toEqual([])
            } finally {
                vi.useRealTimers()
            }
        })

        it('the runner starting while its own socket comes up on the entry the relay socket is still connecting to: the relay socket is not started over, and nothing says the entry changed', async () => {
            const keys = keyStore([])
            // /health answers at once: the hub has the relay socket.
            health.reply = () => Promise.resolve(Response.json({ status: 'ok', capabilities: { modelRelay: true } }))
            const { relay } = startRelay(keys, 'machine-1', { healthFetch: health.fetch })
            await vi.waitFor(() => expect(sockets).toHaveLength(1))
            expect(sockets[0]!.url).toBe('wss://hub.example.com/api/runner-relay?machineId=machine-1')
            // The runner's own socket connects a moment later, on that same entry (the usual order at a start: /health is the quicker answer).
            relay.hubSocket('connected', 'https://hub.example.com')
            await new Promise((resolve) => setTimeout(resolve, 60))
            expect(sockets).toHaveLength(1)
            expect(sockets[0]!.closeCalls).toBe(0)
            expect(audits().filter((audit) => audit.event === 'reopened')).toEqual([])
            // And it opens as it was going to.
            sockets[0]!.open()
            expect(relay.connected()).toBe(true)
        })

        it('a hub that is up (/health names the relay socket) and yet answers the upgrade with something else for good: the line about a restart is written once — not again every time /health ends the streak and it begins anew', async () => {
            vi.useFakeTimers()
            try {
                const keys = keyStore([])
                // Up from the start as far as /health is concerned; the upgrade is refused every time (a 401 or 403, which Bun reports as 1002).
                let asks = 0
                const made: FakeSocket[] = []
                const socketFactory: NonNullable<RunnerRelayDeps['socketFactory']> = (url, headers) => {
                    const socket = new FakeSocket(url, headers)
                    made.push(socket)
                    void Promise.resolve().then(() => socket.closeFromServer(1002, 'Expected 101 status code'))
                    return socket as unknown as WebSocket
                }
                const healthFetch: NonNullable<RunnerRelayDeps['healthFetch']> = () => { asks += 1; return Promise.resolve(Response.json({ status: 'ok', capabilities: { modelRelay: true } })) }
                relays.push(startRunnerRelay({ machineId: 'machine-1', keys, hubEntry: () => hubEntry, socketFactory, healthFetch }))
                await vi.advanceTimersByTimeAsync(10 * 60_000)
                const said = log.warn.mock.calls.map((call) => call.map(String).join(' '))
                // What the owner is entitled to: a refusal that has gone on for minutes is not called a restart every seventy seconds for ever — once.
                expect(said.filter((line) => /still restarting/.test(line))).toHaveLength(1)
                expect(said.every((line) => !line.includes(HUB_TOKEN))).toBe(true)
                // The retries themselves go on: /health ends the streak each time, so the seconds-long ladder follows each slow try, and the slow rhythm comes back.
                expect(made.length).toBeGreaterThan(9)
                expect(asks).toBeGreaterThan(2)
            } finally {
                vi.useRealTimers()
            }
        })

        it('/health saying the hub has the relay socket ends the streak: the try after a slow one is half a second later, not a minute', async () => {
            vi.useFakeTimers()
            try {
                const keys = keyStore([])
                // Nothing usable from /health while the refusals begin (as with a hub behind a proxy that is down)…
                let usable = false
                const made: FakeSocket[] = []
                const socketFactory: NonNullable<RunnerRelayDeps['socketFactory']> = (url, headers) => {
                    const socket = new FakeSocket(url, headers)
                    made.push(socket)
                    void Promise.resolve().then(() => socket.closeFromServer(1002, 'Expected 101 status code'))
                    return socket as unknown as WebSocket
                }
                const healthFetch: NonNullable<RunnerRelayDeps['healthFetch']> = () => Promise.resolve(usable ? Response.json({ status: 'ok', capabilities: { modelRelay: true } }) : new Response(null, { status: 502 }))
                relays.push(startRunnerRelay({ machineId: 'machine-1', keys, hubEntry: () => hubEntry, socketFactory, healthFetch }))
                await vi.advanceTimersByTimeAsync(13_000)
                expect(made).toHaveLength(6)
                // …and the truth from the slow retry on: the hub has the relay socket, whatever it answers the upgrade.
                usable = true
                await vi.advanceTimersByTimeAsync(59_600)
                expect(made).toHaveLength(7)
                // Without that word the next try would be two minutes out; with it the streak is over and the ladder starts again.
                await vi.advanceTimersByTimeAsync(600)
                expect(made).toHaveLength(8)
                expect(made[7]!.url).toBe('wss://hub.example.com/api/runner-relay?machineId=machine-1')
            } finally {
                vi.useRealTimers()
            }
        })

        it('the hub away for thirteen seconds behind the proxy, the runner\'s own socket coming back at the very moment the slow retry looks at /health: one relay socket — and no new one every half second after it', async () => {
            vi.useFakeTimers()
            try {
                const hub = proxyHub()
                const relay = startRunnerRelay({ machineId: 'machine-1', keys: keyStore([]), hubEntry: () => hubEntry, socketFactory: hub.socketFactory, healthFetch: hub.healthFetch })
                relays.push(relay)
                relay.hubSocket('disconnected', hubEntry)
                // 0, 0.5, 1.5, 3.5, 7.5, 12.5 s: refused each time; the sixth makes the retries minutes apart.
                for (const step of [600, 1_100, 2_100, 4_100, 5_100]) await vi.advanceTimersByTimeAsync(step)
                expect(hub.state.made).toHaveLength(6)
                // The hub is back after thirteen seconds; the slow retry at 72.5 s looks at /health first — and that look is held for the moment.
                hub.state.up = true
                hub.state.hold = true
                await vi.advanceTimersByTimeAsync(59_500)
                expect(hub.state.asks).toBe(2)
                expect(hub.state.made).toHaveLength(6)
                expect(hub.state.answer).toBeTypeOf('function')
                // The runner's own socket reaches the hub now and says so: not a second relay socket beside the one the look is about to open.
                relay.hubSocket('connected', hubEntry)
                await vi.advanceTimersByTimeAsync(100)
                expect(hub.state.made).toHaveLength(6)
                // The look answers: one relay socket, and it stays — the hub has nothing to replace.
                hub.state.answer!()
                await vi.advanceTimersByTimeAsync(100)
                expect(hub.state.made).toHaveLength(7)
                expect(relay.connected()).toBe(true)
                await vi.advanceTimersByTimeAsync(5_000)
                expect(hub.state.made).toHaveLength(7)
                expect(relay.connected()).toBe(true)
                expect(audits().filter((audit) => audit.event === 'disconnected').slice(6)).toEqual([])
                expect(audits().filter((audit) => audit.event === 'reopened')).toEqual([])
            } finally {
                vi.useRealTimers()
            }
        })

        it('a call made on that relay socket is answered and is not cut by the runner: the socket is not reopened under it', async () => {
            vi.useFakeTimers()
            try {
                const gw = await startGateway((_req, res) => {
                    res.writeHead(200, { 'content-type': 'text/event-stream' })
                    res.write('event: message_start\n')
                    // Streams until the test ends it.
                })
                const hub = proxyHub()
                const relay = startRunnerRelay({ machineId: 'machine-1', keys: keyStore([dshKey(gw.baseUrl, 'sk-dsh-real')]), hubEntry: () => hubEntry, socketFactory: hub.socketFactory, healthFetch: hub.healthFetch })
                relays.push(relay)
                relay.hubSocket('disconnected', hubEntry)
                for (const step of [600, 1_100, 2_100, 4_100, 5_100]) await vi.advanceTimersByTimeAsync(step)
                hub.state.up = true
                hub.state.hold = true
                await vi.advanceTimersByTimeAsync(59_500)
                relay.hubSocket('connected', hubEntry)
                await vi.advanceTimersByTimeAsync(100)
                hub.state.answer!()
                await vi.advanceTimersByTimeAsync(100)
                expect(hub.state.made).toHaveLength(7)
                // A session elsewhere calls a gateway of this machine: registered and opened on the hub's current socket for this runner.
                const source = gateway('src_bbbbbbbb', 'dsh', 'anthropic-messages', gw.baseUrl)
                const current = hub.state.current!
                current.receiveText(JSON.stringify({ t: 'register', session: 'sess-1', tokenHash: 'hash-1', sources: [source] }))
                current.receiveText(JSON.stringify({ t: 'open', id: 1, session: 'sess-1', tokenHash: 'hash-1', source, method: 'POST', path: '/v1/messages', headers: {}, bodyBytes: 0, authStyle: 'x-api-key' }))
                await vi.waitFor(() => expect(current.textFrames().some((frame) => frame.t === 'head' && frame.id === 1)).toBe(true), { timeout: 3000 })
                // Half a second into the call: still streaming, on the same socket.
                await vi.advanceTimersByTimeAsync(600)
                expect(gw.seen).toHaveLength(1)
                expect(audits().filter((audit) => audit.event === 'call')).toEqual([])
                expect(hub.state.made).toHaveLength(7)
                expect(relay.connected()).toBe(true)
                await gw.closed
            } finally {
                vi.useRealTimers()
            }
        })

        it('looks at the hub\'s /health before it tries: a hub that says it has no relay socket is not tried until a later look; one that answers nothing usable is tried as always', async () => {
            vi.useFakeTimers()
            try {
                const keys = keyStore([])
                health.reply = () => Promise.resolve(Response.json({ status: 'ok', protocolVersion: 1, capabilities: { workGraph: true, modelRelay: false } }))
                startRelay(keys, 'machine-1', { healthFetch: health.fetch })
                await vi.advanceTimersByTimeAsync(0)
                expect(health.asks).toBe(1)
                // No socket at all; said in plain words.
                expect(sockets).toHaveLength(0)
                expect(log.warn.mock.calls.map((call) => call.map(String).join(' ')).join('\n')).toMatch(/does not know calls between runners/)
                // Looked at again minutes later, not tried in between.
                await vi.advanceTimersByTimeAsync(2 * 60_000 - 1_000)
                expect(health.asks).toBe(1)
                expect(sockets).toHaveLength(0)
                health.reply = () => Promise.resolve(Response.json({ status: 'ok', protocolVersion: 1, capabilities: { workGraph: true, modelRelay: true } }))
                await vi.advanceTimersByTimeAsync(2_000)
                expect(health.asks).toBe(2)
                expect(sockets).toHaveLength(1)
                expect(log.warn).toHaveBeenCalledTimes(1)
                // A hub whose /health cannot be had (nothing there, no answer at all): tried as always, no word said.
                log.warn.mockClear()
                health.asks = 0
                health.reply = () => Promise.reject(new Error('connect failed'))
                startRelay(keys, 'machine-2', { healthFetch: health.fetch })
                await vi.advanceTimersByTimeAsync(0)
                expect(health.asks).toBe(1)
                expect(sockets).toHaveLength(2)
                expect(log.warn).not.toHaveBeenCalled()
            } finally {
                vi.useRealTimers()
            }
        })

        it('stop() closes the socket, ends the reconnects, forgets every admitted token, and cuts calls under way', async () => {
            let hang!: () => void
            const gw = await startGateway((_req, res) => {
                res.writeHead(200, { 'content-type': 'text/event-stream' })
                res.write('event: message_start\n')
                // Never ends: the runner stops first.
                hang = () => res.destroy()
            })
            const keys = keyStore([dshKey(gw.baseUrl, 'sk-dsh-real')])
            const { relay, socket } = startRelay(keys)
            socket.open()
            const source = gateway('src_bbbbbbbb', 'dsh', 'anthropic-messages', gw.baseUrl)
            socket.receiveText(JSON.stringify({ t: 'register', session: 'sess-1', tokenHash: 'hash-1', sources: [source] }))
            await waitForAudit('session-admitted')
            socket.receiveText(JSON.stringify({ t: 'register', session: 'sess-2', tokenHash: 'hash-2', sources: [source] }))
            await waitForAudit('session-admitted', 1)
            socket.receiveText(JSON.stringify({ t: 'open', id: 1, session: 'sess-1', tokenHash: 'hash-1', source, method: 'POST', path: '/v1/messages', headers: {}, bodyBytes: 0, authStyle: 'x-api-key' }))
            await vi.waitFor(() => expect(socket.binaryFrames().filter((frame) => frame.id === 1)).toHaveLength(1))

            const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
            await relay.stop()
            expect(socket.closeCalls).toBe(1)
            // The call under way is let go at once, and said to be the runner's stopping.
            await gw.closed
            expect(await waitForAudit('call')).toMatchObject({ session: 'sess-1', end: 'error', reason: 'this runner stopped' })
            hang()

            // The hub's side of the closing arrives afterwards: no reconnect follows a stopped relay.
            socket.closeFromServer(1000, '')
            const reconnects = setTimeoutSpy.mock.calls.filter((call) => /^function connect\(/.test(String(call[0])))
            expect(reconnects).toHaveLength(0)
            expect(sockets).toHaveLength(1)
            // What was admitted is forgotten with it.
            expect(relay.connected()).toBe(false)
        })
    })

    describe('the runner\'s own socket to the hub coming back while the relay socket is well', () => {
        /** A gateway whose answer never ends until the test ends it; tells when the runner let go of its request. */
        async function streamingGateway(): Promise<{ gateway: Gateway; finish: () => void }> {
            let hang!: () => void
            const gateway = await startGateway((_req, res) => {
                res.writeHead(200, { 'content-type': 'text/event-stream' })
                res.write('event: message_start\n')
                hang = () => res.end()
            })
            return { gateway, finish: () => hang() }
        }

        async function streamingCall(gateway: Gateway, socket: FakeSocket, id: number): Promise<void> {
            const source = gatewayOf('src_bbbbbbbb', 'dsh', 'anthropic-messages', gateway.baseUrl)
            socket.receiveText(JSON.stringify({ t: 'register', session: 'sess-1', tokenHash: 'hash-1', sources: [source] }))
            await waitForAudit('session-admitted')
            socket.receiveText(JSON.stringify({ t: 'open', id, session: 'sess-1', tokenHash: 'hash-1', source, method: 'POST', path: '/v1/messages', headers: {}, bodyBytes: 0, authStyle: 'x-api-key' }))
            // The call is streaming: the hub has its head frame.
            await vi.waitFor(() => expect(socket.textFrames().some((frame) => frame.t === 'head' && frame.id === id)).toBe(true))
        }

        it('waits for the calls under way to end before it opens the relay socket again — the hub would end them with the old socket — and does it then', async () => {
            const { gateway, finish } = await streamingGateway()
            const keys = keyStore([dshKey(gateway.baseUrl, 'sk-dsh-real')])
            const { relay, socket } = startRelay(keys)
            socket.open()
            // The hub's ping is coming: the relay socket is alive.
            socket.receiveText('{"t":"ping"}')
            await streamingCall(gateway, socket, 7)
            expect(relay.hasPendingCalls()).toBe(true)

            // The runner's own socket to the hub drops and comes back on the same entry (a stall of some twenty seconds: the hub's socket.io side gives up, the relay socket does not).
            relay.hubSocket('disconnected', hubEntry)
            relay.hubSocket('connected', hubEntry)
            await new Promise((resolve) => setTimeout(resolve, 400))
            // The call goes on; so does the socket it goes over.
            expect(sockets).toHaveLength(1)
            expect(socket.closeCalls).toBe(0)
            expect(audits().filter((audit) => audit.event === 'call')).toEqual([])

            // The call ends: the relay socket is opened again, as it would have been at once.
            finish()
            await waitForEndOf(socket, 7)
            await vi.waitFor(() => expect(relay.hasPendingCalls()).toBe(false))
            await vi.waitFor(() => expect(sockets).toHaveLength(2), { timeout: 4000, interval: 20 })
            expect(socket.closeCalls).toBe(1)
            expect(await waitForAudit('reopened')).toMatchObject({ event: 'reopened', reason: "the runner's own socket to the hub is back" })
        })

        it('counts a call whose body is still coming from the hub as under way too: the socket is not reopened under it, and the call is served', async () => {
            const gw = await startGateway((_req, res) => { res.writeHead(200); res.end('{}') })
            const keys = keyStore([dshKey(gw.baseUrl, 'sk-dsh-real')])
            const { relay, socket } = startRelay(keys)
            socket.open()
            socket.receiveText('{"t":"ping"}')
            const source = gateway('src_bbbbbbbb', 'dsh', 'anthropic-messages', gw.baseUrl)
            socket.receiveText(JSON.stringify({ t: 'register', session: 'sess-1', tokenHash: 'hash-1', sources: [source] }))
            await waitForAudit('session-admitted')
            // A call whose body is on its way: the hub has said 200 to the session and is sending the body in pieces; the first half is in.
            const body = '{"model":"made-up-model"}'
            socket.receiveText(JSON.stringify({ t: 'open', id: 5, session: 'sess-1', tokenHash: 'hash-1', source, method: 'POST', path: '/v1/messages', headers: {}, bodyBytes: body.length, authStyle: 'x-api-key' }))
            socket.receiveBinary(bodyFrame(5, body.slice(0, 10)))
            expect(relay.hasPendingCalls()).toBe(true)
            // The runner's own socket drops and comes back on the same entry while the second half is still coming.
            relay.hubSocket('disconnected', hubEntry)
            relay.hubSocket('connected', hubEntry)
            await new Promise((resolve) => setTimeout(resolve, 300))
            expect(sockets).toHaveLength(1)
            // The second half arrives — on the socket the hub is still sending it over — and the call goes to the gateway, once.
            socket.receiveBinary(bodyFrame(5, body.slice(10)))
            expect(await waitForEndOf(socket, 5)).toEqual({ t: 'end', id: 5 })
            expect(gw.seen).toHaveLength(1)
            expect(gw.seen[0]?.body).toBe(body)
            await new Promise((resolve) => setTimeout(resolve, 100))
            expect(sockets).toHaveLength(1)
        })

        it('counts a registration still being read as under way too: a call with no body that waits for it keeps the relay socket from being opened again under it, and is served on it', async () => {
            const gw = await startGateway((_req, res) => { res.writeHead(200); res.end('{}') })
            const keys = keyStore([dshKey(gw.baseUrl, 'sk-dsh-real')])
            // The reading of the keys for the registration is held until the test lets it go.
            let letGo!: () => void
            const heldBack = new Promise<void>((resolve) => { letGo = resolve })
            const read = keys.held.getMockImplementation()!
            let holdNextRead = false
            keys.held.mockImplementation(async () => {
                if (holdNextRead) {
                    holdNextRead = false
                    await heldBack
                }
                return read()
            })
            const { relay, socket } = startRelay(keys)
            socket.open()
            socket.receiveText('{"t":"ping"}')
            const source = gateway('src_bbbbbbbb', 'dsh', 'anthropic-messages', gw.baseUrl)
            holdNextRead = true
            socket.receiveText(JSON.stringify({ t: 'register', session: 'sess-1', tokenHash: 'hash-1', sources: [source] }))
            // The hub opens a call with no body right behind it. Nothing of that call is anywhere yet — no body of its own, not streaming — it waits for the registration.
            socket.receiveText(JSON.stringify({ t: 'open', id: 5, session: 'sess-1', tokenHash: 'hash-1', source, method: 'POST', path: '/v1/messages', headers: {}, bodyBytes: 0, authStyle: 'x-api-key' }))
            await new Promise((resolve) => setTimeout(resolve, 100))
            expect(audits().filter((audit) => audit.event === 'session-admitted')).toEqual([])

            // The runner's own socket to the hub drops and comes back on the same entry while the registration is still being read.
            relay.hubSocket('disconnected', hubEntry)
            relay.hubSocket('connected', hubEntry)
            await new Promise((resolve) => setTimeout(resolve, 400))
            // The socket the hub is still talking on is not opened again under the call.
            expect(sockets).toHaveLength(1)
            expect(socket.closeCalls).toBe(0)
            expect(gw.seen).toEqual([])

            // The reading is done: the call goes to the gateway on the socket it came on, and once it is over the relay socket is opened again.
            letGo()
            expect(await waitForEndOf(socket, 5)).toEqual({ t: 'end', id: 5 })
            expect(gw.seen).toHaveLength(1)
            await vi.waitFor(() => expect(sockets).toHaveLength(2), { timeout: 4000, interval: 20 })
            expect(socket.closeCalls).toBe(1)
            expect(await waitForAudit('reopened')).toMatchObject({ event: 'reopened', reason: "the runner's own socket to the hub is back" })
        })

        it('a relay socket from which nothing has come for a while is not waited for: opened again at once, and the calls under way end with it', async () => {
            const { gateway } = await streamingGateway()
            const keys = keyStore([dshKey(gateway.baseUrl, 'sk-dsh-real')])
            const { relay, socket } = startRelay(keys)
            socket.open()
            socket.receiveText('{"t":"ping"}')
            await streamingCall(gateway, socket, 8)
            // Half a minute without a word from the hub (it says one every fifteen seconds when it is there).
            const lastHeard = Date.now()
            const dateSpy = vi.spyOn(Date, 'now').mockImplementation(() => lastHeard + 31_000)
            try {
                relay.hubSocket('disconnected', hubEntry)
                relay.hubSocket('connected', hubEntry)
            } finally {
                dateSpy.mockRestore()
            }
            await gateway.closed
            expect(sockets).toHaveLength(2)
            expect(await waitForAudit('call')).toMatchObject({ gateway: 'src_bbbbbbbb', end: 'error', reason: 'the relay socket was opened again' })
        })

        it('waits no longer than two minutes: a call that will not end does not keep a socket the runner\'s own connection has left behind', async () => {
            vi.useFakeTimers()
            try {
                const { gateway } = await streamingGateway()
                const keys = keyStore([dshKey(gateway.baseUrl, 'sk-dsh-real')])
                const { relay, socket } = startRelay(keys)
                socket.open()
                socket.receiveText('{"t":"ping"}')
                socket.receiveText(JSON.stringify({ t: 'register', session: 'sess-1', tokenHash: 'hash-1', sources: [gatewayOf('src_bbbbbbbb', 'dsh', 'anthropic-messages', gateway.baseUrl)] }))
                await vi.advanceTimersByTimeAsync(0)
                expect(audits().filter((audit) => audit.event === 'session-admitted').length).toBe(1)
                // A call that is under way and never ends (the gateway's answer streams until the test ends it).
                socket.receiveText(JSON.stringify({ t: 'open', id: 9, session: 'sess-1', tokenHash: 'hash-1', source: gatewayOf('src_bbbbbbbb', 'dsh', 'anthropic-messages', gateway.baseUrl), method: 'POST', path: '/v1/messages', headers: {}, bodyBytes: 0, authStyle: 'x-api-key' }))
                await vi.waitFor(() => expect(socket.textFrames().some((frame) => frame.t === 'head' && frame.id === 9)).toBe(true))
                relay.hubSocket('disconnected', hubEntry)
                relay.hubSocket('connected', hubEntry)
                // The hub keeps talking on the relay socket all along, so it is not given up on as silent; the call does not end.
                for (let tick = 0; tick < 7; tick += 1) {
                    await vi.advanceTimersByTimeAsync(15_000)
                    socket.receiveText('{"t":"ping"}')
                }
                expect(sockets).toHaveLength(1)
                await vi.advanceTimersByTimeAsync(15_000)
                socket.receiveText('{"t":"ping"}')
                expect(sockets).toHaveLength(2)
            } finally {
                vi.useRealTimers()
            }
        })

        it('the socket is opened again with a call under way: the new socket, as it opens, tells the hub that call is gone — first thing, and once', async () => {
            const { gateway, finish } = await streamingGateway()
            const keys = keyStore([dshKey(gateway.baseUrl, 'sk-dsh-real')])
            const { relay, socket } = startRelay(keys)
            socket.open()
            await streamingCall(gateway, socket, 7)
            // The hub has fallen silent on the relay socket: opened again at once, the call under way ends with it.
            const lastHeard = Date.now()
            const dateSpy = vi.spyOn(Date, 'now').mockImplementation(() => lastHeard + 31_000)
            try {
                relay.hubSocket('disconnected', hubEntry)
                relay.hubSocket('connected', hubEntry)
            } finally {
                dateSpy.mockRestore()
            }
            await gateway.closed
            expect(sockets).toHaveLength(2)
            // The hub would else keep the call on the old socket until the old socket's closing reached it — which, on a socket let go of for being silent, may be never — or until its drain ran out.
            sockets[1]!.open()
            expect(sockets[1]!.textFrames()).toEqual([
                { t: 'hello', caps: ['req-zstd', 'down-zstd'] },
                { t: 'gone', ids: [7] },
            ])
            expect(await waitForAudit('calls-gone')).toEqual({ event: 'calls-gone', ids: 1 })
            expect(await waitForAudit('call')).toMatchObject({ gateway: 'src_bbbbbbbb', end: 'error', reason: 'the relay socket was opened again' })
            // A call made on the new socket goes to the gateway from there; and the next time the socket is opened again with nothing cut, nothing is said.
            const fresh = sockets[1]!
            const source = gatewayOf('src_bbbbbbbb', 'dsh', 'anthropic-messages', gateway.baseUrl)
            fresh.receiveText(JSON.stringify({ t: 'register', session: 'sess-2', tokenHash: 'hash-2', sources: [source] }))
            await waitForAudit('session-admitted', 1)
            fresh.receiveText(JSON.stringify({ t: 'open', id: 8, session: 'sess-2', tokenHash: 'hash-2', source, method: 'POST', path: '/v1/messages', headers: {}, bodyBytes: 0, authStyle: 'x-api-key' }))
            await vi.waitFor(() => expect(gateway.seen).toHaveLength(2), { timeout: 4000, interval: 20 })
            finish()
            expect(await waitForEndOf(fresh, 8)).toEqual({ t: 'end', id: 8 })
            relay.hubSocket('disconnected', hubEntry)
            const again = Date.now()
            const spy = vi.spyOn(Date, 'now').mockImplementation(() => again + 31_000)
            try {
                relay.hubSocket('connected', hubEntry)
            } finally {
                spy.mockRestore()
            }
            await vi.waitFor(() => expect(sockets).toHaveLength(3), { timeout: 4000, interval: 20 })
            sockets[2]!.open()
            expect(sockets[2]!.textFrames()).toEqual([{ t: 'hello', caps: ['req-zstd', 'down-zstd'] }])
            expect(audits().filter((audit) => audit.event === 'calls-gone')).toHaveLength(1)
        })

        it('the socket dies with a call under way: the socket the runner opens after it says, as it opens, that the call is gone', async () => {
            const { gateway } = await streamingGateway()
            const keys = keyStore([dshKey(gateway.baseUrl, 'sk-dsh-real')])
            const { socket } = startRelay(keys)
            socket.open()
            await streamingCall(gateway, socket, 8)
            socket.closeFromServer(1006, 'abnormal closure')
            await gateway.closed
            expect(await waitForAudit('call')).toMatchObject({ gateway: 'src_bbbbbbbb', end: 'error', reason: 'the connection to the hub dropped' })
            await vi.waitFor(() => expect(sockets).toHaveLength(2), { timeout: 4000, interval: 20 })
            sockets[1]!.open()
            expect(sockets[1]!.textFrames()).toEqual([
                { t: 'hello', caps: ['req-zstd', 'down-zstd'] },
                { t: 'gone', ids: [8] },
            ])
        })
    })

    describe('register', () => {
        it('admits a session\'s token for the gateways this machine holds a key for — by agent, protocol and address — and refuses the others', async () => {
            const gwA = await startGateway((_req, res) => { res.writeHead(200); res.end('{}') })
            const gwB = await startGateway((_req, res) => { res.writeHead(200); res.end('{}') })
            const keys = keyStore([
                claudeKey(gwA.baseUrl, 'sk-claude-for-gw-a'),
                dshKey(gwB.baseUrl, 'sk-dsh-openai-for-gw-b', 'openai-responses'),
            ])
            const { socket } = startRelay(keys)
            socket.open()
            socket.receiveText(JSON.stringify({
                t: 'register',
                session: 'sess-1',
                tokenHash: 'hash-1',
                sources: [
                    gateway('src_aaaaaaaa', 'claude', 'anthropic-messages', gwA.baseUrl),
                    gateway('src_bbbbbbbb', 'dsh', 'openai-responses', gwB.baseUrl),
                    // The address of a key, but for another agent / another protocol / another address.
                    gateway('src_cccccccc', 'dsh', 'anthropic-messages', gwA.baseUrl),
                    gateway('src_dddddddd', 'dsh', 'anthropic-messages', gwB.baseUrl),
                    gateway('src_eeeeeeee', 'dsh', 'openai-responses', 'https://elsewhere.example.com/v1'),
                ],
            }))

            expect(await waitForAudit('session-admitted')).toEqual({
                event: 'session-admitted',
                session: 'sess-1',
                gateways: ['src_aaaaaaaa', 'src_bbbbbbbb'],
                refused: ['src_cccccccc', 'src_dddddddd', 'src_eeeeeeee'],
            })
            expect(keys.held).toHaveBeenCalled()
        })

        it('a machine that holds no key for any of the token\'s gateways admits it with nothing, and its calls are refused without a gateway being asked', async () => {
            const keys = keyStore([])
            const { socket } = startRelay(keys)
            socket.open()
            const source = gateway('src_aaaaaaaa', 'claude', 'anthropic-messages', 'https://gw-a.example.com')
            socket.receiveText(JSON.stringify({ t: 'register', session: 'sess-1', tokenHash: 'hash-1', sources: [source] }))
            expect(await waitForAudit('session-admitted')).toEqual({ event: 'session-admitted', session: 'sess-1', gateways: [], refused: ['src_aaaaaaaa'] })

            socket.receiveText(JSON.stringify({ t: 'open', id: 1, session: 'sess-1', tokenHash: 'hash-1', source, method: 'POST', path: '/v1/messages', headers: {}, bodyBytes: 0, authStyle: 'bearer' }))
            expect(await waitForEndOf(socket, 1)).toEqual({ t: 'error', id: 1, message: 'this machine holds no key for that gateway (src_aaaaaaaa)', code: 'runner-no-key' })
            expect(await waitForAudit('call')).toMatchObject({ session: 'sess-1', gateway: 'src_aaaaaaaa', end: 'error', reasonCode: 'no-key', status: 0 })
        })

        it('the key in use follows the machine: once its key for the gateway is replaced, the next call is made with the new key, and nothing else changes', async () => {
            const gw = await startGateway((_req, res) => { res.writeHead(200); res.end('{}') })
            const keys = keyStore([dshKey(gw.baseUrl, 'sk-first')])
            const { socket } = startRelay(keys)
            socket.open()
            const source = gateway('src_bbbbbbbb', 'dsh', 'anthropic-messages', gw.baseUrl)
            const open = (id: number) => socket.receiveText(JSON.stringify({ t: 'open', id, session: 'sess-1', tokenHash: 'hash-1', source, method: 'POST', path: '/v1/messages', headers: {}, bodyBytes: 0, authStyle: 'x-api-key' }))

            socket.receiveText(JSON.stringify({ t: 'register', session: 'sess-1', tokenHash: 'hash-1', sources: [source] }))
            await waitForAudit('session-admitted')
            open(1)
            await waitForEndOf(socket, 1)
            expect(gw.seen[0]?.xApiKey).toBe('sk-first')

            // The machine's key for the gateway was replaced (the key files changed): no word from the hub is needed.
            keys.state.held = [dshKey(gw.baseUrl, 'sk-rotated')]
            keys.state.stamp = 'stamp-2'
            open(2)
            await waitForEndOf(socket, 2)
            expect(gw.seen[1]?.xApiKey).toBe('sk-rotated')
            // The gateway that the machine no longer holds a key for is refused from then on.
            keys.state.held = []
            open(3)
            await waitForEndOf(socket, 3)
            expect(socket.textFrames().find((frame) => frame.id === 3)).toMatchObject({ t: 'error' })
            expect(gw.seen).toHaveLength(2)
            expect(JSON.stringify(socket.textFrames())).not.toContain('sk-rotated')
            expect(log.info.mock.calls.map(String).join('\n')).not.toContain('sk-rotated')
        })

        it('a token the hub withdrew while the socket was gone is not admitted any more once the socket is back: the hub registers what is live again, and the rest is forgotten', async () => {
            const gw = await startGateway((_req, res) => { res.writeHead(200); res.end('{}') })
            const keys = keyStore([dshKey(gw.baseUrl, 'sk-dsh-real')])
            const { relay, socket } = startRelay(keys)
            socket.open()
            const source = gateway('src_bbbbbbbb', 'dsh', 'anthropic-messages', gw.baseUrl)
            const registerOn = (sock: FakeSocket, hash: string) => sock.receiveText(JSON.stringify({ t: 'register', session: `sess-${hash}`, tokenHash: hash, sources: [source] }))
            const register = (hash: string) => registerOn(socket, hash)
            const open = (sock: FakeSocket, id: number, hash: string) => sock.receiveText(JSON.stringify({ t: 'open', id, session: `sess-${hash}`, tokenHash: hash, source, method: 'POST', path: '/v1/messages', headers: {}, bodyBytes: 0, authStyle: 'x-api-key' }))
            register('hash-1')
            register('hash-2')
            await waitForAudit('session-admitted', 1)
            // The hub goes away; while the socket is gone it withdraws hash-1 — a word that never arrives here.
            socket.closeFromServer(1006, '')
            await vi.waitFor(() => expect(sockets).toHaveLength(2), { timeout: 4000, interval: 20 })
            const back = sockets[1]!
            back.open()
            // What the hub does on a socket that opens: every token it still knows is registered again — hash-1 is not among them.
            registerOn(back, 'hash-2')
            expect(await waitForAudit('session-admitted', 2)).toMatchObject({ session: 'sess-hash-2' })
            // Before, hash-1 stayed admitted until this runner restarted.
            open(back, 1, 'hash-1')
            expect(await waitForEndOf(back, 1)).toEqual({ t: 'error', id: 1, message: 'not a token this machine admitted for that session', code: 'runner-not-admitted' })
            open(back, 2, 'hash-2')
            expect(await waitForEndOf(back, 2)).toEqual({ t: 'end', id: 2 })
            expect(gw.seen).toHaveLength(1)
            void relay
        })

        it('a registration during which the keys cannot be read is written down — a code and the error\'s name, no content — and the calls of that token are refused as not admitted', async () => {
            const keys = keyStore([dshKey('https://gw.example.com', 'sk-dsh-real')])
            keys.state.fail = true
            const { socket } = startRelay(keys)
            socket.open()
            const source = gateway('src_bbbbbbbb', 'dsh', 'anthropic-messages', 'https://gw.example.com')
            socket.receiveText(JSON.stringify({ t: 'register', session: 'sess-1', tokenHash: 'hash-1', sources: [source] }))
            expect(await waitForAudit('register-failed')).toEqual({ event: 'register-failed', session: 'sess-1', sources: 1, error: 'Error' })
            // Before, every call of that token was refused with nothing that said why the registration did not happen.
            socket.receiveText(JSON.stringify({ t: 'open', id: 1, session: 'sess-1', tokenHash: 'hash-1', source, method: 'POST', path: '/v1/messages', headers: {}, bodyBytes: 0, authStyle: 'x-api-key' }))
            expect(await waitForEndOf(socket, 1)).toEqual({ t: 'error', id: 1, message: 'not a token this machine admitted for that session', code: 'runner-not-admitted' })
            // No content: not what the reading failed on, not the key.
            const said = log.info.mock.calls.map(String).join('\n')
            expect(said).not.toContain('Could not read DSH configuration')
            expect(said).not.toContain('sk-dsh-real')
        })

        it('a call that arrives while its token is still being registered waits for that, and is then served', async () => {
            const gw = await startGateway((_req, res) => { res.writeHead(200); res.end('{}') })
            const keys = keyStore([dshKey(gw.baseUrl, 'sk-dsh-real')])
            // Reading the keys takes a moment, as it does on a machine: the registration is still under way when the call comes.
            let letGo!: () => void
            const gate = new Promise<void>((resolve) => { letGo = resolve })
            const held = keys.held.getMockImplementation()!
            keys.held.mockImplementation(async () => { await gate; return held() })
            const { socket } = startRelay(keys)
            socket.open()
            const source = gateway('src_bbbbbbbb', 'dsh', 'anthropic-messages', gw.baseUrl)
            socket.receiveText(JSON.stringify({ t: 'register', session: 'sess-1', tokenHash: 'hash-1', sources: [source] }))
            // The hub sends the call right behind the registration.
            socket.receiveText(JSON.stringify({ t: 'open', id: 1, session: 'sess-1', tokenHash: 'hash-1', source, method: 'POST', path: '/v1/messages', headers: {}, bodyBytes: 2, authStyle: 'x-api-key' }))
            socket.receiveBinary(bodyFrame(1, '{}'))
            await new Promise((resolve) => setTimeout(resolve, 20))
            expect(socket.textFrames().some((frame) => frame.id === 1 && frame.t === 'error')).toBe(false)

            letGo()
            expect(await waitForEndOf(socket, 1)).toEqual({ t: 'end', id: 1 })
            expect(gw.seen).toHaveLength(1)
            expect(gw.seen[0]?.body).toBe('{}')
        })
    })

        it('a cancel that arrives while the token is still being registered is not lost: the gateway is not asked, and the record says the call was cancelled', async () => {
            const gw = await startGateway((_req, res) => { res.writeHead(200); res.end('{}') })
            const keys = keyStore([dshKey(gw.baseUrl, 'sk-dsh-real')])
            let letGo!: () => void
            const gate = new Promise<void>((resolve) => { letGo = resolve })
            const held = keys.held.getMockImplementation()!
            keys.held.mockImplementation(async () => { await gate; return held() })
            const { socket } = startRelay(keys)
            socket.open()
            const source = gateway('src_bbbbbbbb', 'dsh', 'anthropic-messages', gw.baseUrl)
            const open = (id: number, bodyBytes: number) => socket.receiveText(JSON.stringify({ t: 'open', id, session: 'sess-1', tokenHash: 'hash-1', source, method: 'POST', path: '/v1/messages', headers: {}, bodyBytes, authStyle: 'x-api-key' }))
            socket.receiveText(JSON.stringify({ t: 'register', session: 'sess-1', tokenHash: 'hash-1', sources: [source] }))
            open(1, 2)
            socket.receiveBinary(bodyFrame(1, '{}'))
            // The session gives the call up while the registration is still under way.
            socket.receiveText(JSON.stringify({ t: 'abort', id: 1, reason: 'cancelled by the session' }))
            letGo()
            await waitForAudit('session-admitted')
            await new Promise((resolve) => setTimeout(resolve, 60))
            // The gateway never heard of it, and the hub was told nothing more for that call.
            expect(gw.seen).toEqual([])
            expect(socket.textFrames().filter((frame) => frame.id === 1)).toEqual([])
            expect(await waitForAudit('call')).toMatchObject({ session: 'sess-1', gateway: 'src_bbbbbbbb', model: null, status: 0, end: 'cancelled', reason: 'cancelled by the session', bytesIn: 2, bytesOut: 0 })
            // A cancel for a call that never came is forgotten with it; the next call is served.
            socket.receiveText(JSON.stringify({ t: 'abort', id: 77, reason: 'cancelled by the session' }))
            open(2, 0)
            expect(await waitForEndOf(socket, 2)).toEqual({ t: 'end', id: 2 })
            expect(gw.seen).toHaveLength(1)
            // The same when the token was admitted already and the body was still coming.
            const body = new TextEncoder().encode('{"model":"made-up-model"}')
            open(3, body.byteLength)
            socket.receiveBinary(bodyFrame(3, body.slice(0, 5)))
            socket.receiveText(JSON.stringify({ t: 'abort', id: 3, reason: 'cancelled by the session' }))
            socket.receiveBinary(bodyFrame(3, body.slice(5)))
            await new Promise((resolve) => setTimeout(resolve, 60))
            expect(gw.seen).toHaveLength(1)
            expect(socket.textFrames().filter((frame) => frame.id === 3)).toEqual([])
            const cancelled = audits().filter((audit) => audit.event === 'call' && audit.end === 'cancelled')
            expect(cancelled.map((audit) => [audit.gateway, audit.bytesIn, audit.reasonCode])).toEqual([['src_bbbbbbbb', 2, 'cancelled'], ['src_bbbbbbbb', body.byteLength, 'cancelled']])
        })

    describe('open', () => {
        it('calls an Anthropic-compatible gateway whose address was written `…/v1` at the address without that end — the frame\'s path brings `/v1` itself — with the key the machine holds under either address', async () => {
            const gw = await startGateway((req, res) => {
                res.writeHead(200, { 'content-type': 'application/json' })
                res.end(JSON.stringify({ ok: true, path: req.url }))
            })
            // What a tool that configures every protocol alike wrote on the machine: the Anthropic-compatible route at `…/v1`, its key held
            // under the address its calls are sent to (see `heldKeysOf`).
            const written = `${gw.baseUrl}/v1`
            const keys = keyStore([dshKey(gw.baseUrl, 'sk-anthropic-v1')])
            const { socket } = startRelay(keys)
            socket.open()
            const body = JSON.stringify({ model: 'glm-5.4', max_tokens: 8 })
            const call = (id: number, source: ReturnType<typeof gateway>) => {
                socket.receiveText(JSON.stringify({ t: 'open', id, session: 'sess-1', tokenHash: 'hash-1', source, method: 'POST', path: '/v1/messages', headers: { 'content-type': 'application/json' }, bodyBytes: new TextEncoder().encode(body).byteLength, authStyle: 'x-api-key' }))
                socket.receiveBinary(bodyFrame(id, body))
            }
            // The gateway as the hub names it in its record, and as the catalog writes the route: the key is found both ways.
            for (const [index, gatewayBase] of [written, gw.baseUrl].entries()) {
                const source = gateway(`src_${index === 0 ? 'aaaaaaaa' : 'bbbbbbbb'}`, 'dsh', 'anthropic-messages', gatewayBase)
                socket.receiveText(JSON.stringify({ t: 'register', session: 'sess-1', tokenHash: 'hash-1', sources: [source] }))
                await waitForAudit('session-admitted')
                call(index + 1, source)
                expect(await waitForEndOf(socket, index + 1)).toEqual({ t: 'end', id: index + 1 })
            }
            // Asked once for `/v1/messages`: never `/v1/v1/messages`, which such a gateway answers "Invalid URL" to.
            expect(gw.seen.map((seen) => [seen.url, seen.xApiKey])).toEqual([['/v1/messages', 'sk-anthropic-v1'], ['/v1/messages', 'sk-anthropic-v1']])
            // A route of another protocol at `…/v1` is called as written.
            const openaiAtV1 = gateway('src_cccccccc', 'dsh', 'openai-responses', written)
            keys.state.held = [...keys.state.held, dshKey(written, 'sk-openai-v1', 'openai-responses')]
            socket.receiveText(JSON.stringify({ t: 'register', session: 'sess-1', tokenHash: 'hash-1', sources: [openaiAtV1] }))
            await waitForAudit('session-admitted')
            socket.receiveText(JSON.stringify({ t: 'open', id: 3, session: 'sess-1', tokenHash: 'hash-1', source: openaiAtV1, method: 'POST', path: '/responses', headers: { 'content-type': 'application/json' }, bodyBytes: 2, authStyle: 'bearer' }))
            socket.receiveBinary(bodyFrame(3, '{}'))
            expect(await waitForEndOf(socket, 3)).toEqual({ t: 'end', id: 3 })
            expect(gw.seen[2]).toMatchObject({ url: '/v1/responses', authorization: 'Bearer sk-openai-v1' })
        })

        it('makes the call to the gateway itself with the machine\'s key in the place the caller\'s protocol keeps it, and streams the gateway\'s answer back as head, data, end', async () => {
            const gw = await startGateway((req, res) => {
                if (req.url?.startsWith('/v1/messages')) {
                    res.writeHead(200, { 'content-type': 'application/json', 'request-id': 'req_gw' })
                    res.write('{"id":"msg_1",')
                    setTimeout(() => res.end('"content":[]}'), 10)
                    return
                }
                res.writeHead(200, { 'content-type': 'application/json' })
                res.end(JSON.stringify({ ok: true, path: req.url }))
            })
            const keys = keyStore([
                dshKey(gw.baseUrl, 'sk-anthropic-for-gw'),
                dshKey(gw.baseUrl, 'sk-openai-for-gw', 'openai-responses'),
                dshKey(gw.baseUrl, 'sk-goog-for-gw', 'google-generative-ai'),
            ])
            const { socket } = startRelay(keys)
            socket.open()
            const anthropic = gateway('src_aaaaaaaa', 'dsh', 'anthropic-messages', gw.baseUrl)
            const openai = gateway('src_bbbbbbbb', 'dsh', 'openai-responses', gw.baseUrl)
            const google = gateway('src_cccccccc', 'dsh', 'google-generative-ai', gw.baseUrl)
            socket.receiveText(JSON.stringify({ t: 'register', session: 'sess-1', tokenHash: 'hash-1', sources: [anthropic, openai, google] }))
            await waitForAudit('session-admitted')

            const openFrame = (id: number, source: ReturnType<typeof gateway>, path: string, authStyle: string, headers: Record<string, string>, body: string) => {
                socket.receiveText(JSON.stringify({ t: 'open', id, session: 'sess-1', tokenHash: 'hash-1', source, method: 'POST', path, headers, bodyBytes: new TextEncoder().encode(body).byteLength, authStyle }))
                socket.receiveBinary(bodyFrame(id, body))
            }

            // anthropic-messages: the key in x-api-key.
            const claudeStyleBody = JSON.stringify({ model: 'glm-5.4', max_tokens: 8 })
            openFrame(1, anthropic, '/v1/messages', 'x-api-key', { 'content-type': 'application/json', 'anthropic-beta': 'context-1m-2025-08-07' }, claudeStyleBody)
            // openai-responses: the key as a bearer token.
            const openaiBody = JSON.stringify({ model: 'gpt-x', input: 'hi' })
            openFrame(2, openai, '/v1/responses', 'bearer', { 'content-type': 'application/json' }, openaiBody)
            // google-generative-ai: the key in x-goog-api-key; the model is named in the path.
            const googleBody = JSON.stringify({ contents: [] })
            openFrame(3, google, '/models/gemini-4-neon:streamGenerateContent?alt=sse', 'x-goog-api-key', { 'content-type': 'application/json' }, googleBody)

            expect(await waitForEndOf(socket, 1)).toEqual({ t: 'end', id: 1 })
            expect(await waitForEndOf(socket, 2)).toEqual({ t: 'end', id: 2 })
            expect(await waitForEndOf(socket, 3)).toEqual({ t: 'end', id: 3 })

            // Each gateway saw its key where its protocol keeps it, the caller's other headers, path and body — and never the relay's token.
            expect(gw.seen).toEqual([
                { method: 'POST', url: '/v1/messages', authorization: undefined, xApiKey: 'sk-anthropic-for-gw', googKey: undefined, anthropicBeta: 'context-1m-2025-08-07', contentType: 'application/json', body: claudeStyleBody },
                { method: 'POST', url: '/v1/responses', authorization: 'Bearer sk-openai-for-gw', xApiKey: undefined, googKey: undefined, anthropicBeta: undefined, contentType: 'application/json', body: openaiBody },
                { method: 'POST', url: '/models/gemini-4-neon:streamGenerateContent?alt=sse', authorization: undefined, xApiKey: undefined, googKey: 'sk-goog-for-gw', anthropicBeta: undefined, contentType: 'application/json', body: googleBody },
            ])

            // The head carries the gateway's status and what it said about the answer; the data is the gateway's bytes in order.
            // What the gateway said about the answer, as it said it; the transport's own headers and the encoding the fetch undid are not repeated.
            expect(socket.textFrames().find((frame) => frame.t === 'head' && frame.id === 1)).toMatchObject({
                t: 'head', id: 1, status: 200, headers: { 'content-type': 'application/json', 'request-id': 'req_gw' },
            })
            expect(new TextDecoder().decode(socket.payloadOf(1))).toBe('{"id":"msg_1","content":[]}')
            expect(new TextDecoder().decode(socket.payloadOf(2))).toBe(JSON.stringify({ ok: true, path: '/v1/responses' }))
            expect(new TextDecoder().decode(socket.payloadOf(3))).toBe(JSON.stringify({ ok: true, path: '/models/gemini-4-neon:streamGenerateContent?alt=sse' }))
            const secondHead = socket.textFrames().find((frame) => frame.t === 'head' && frame.id === 2)
            expect(secondHead).toMatchObject({ t: 'head', id: 2, status: 200, headers: { 'content-type': 'application/json' } })
            expect(secondHead?.headers).not.toHaveProperty('request-id')
            expect(secondHead?.headers).not.toHaveProperty('content-length')

            // One audit line per call: who, which gateway and model, how it ended, how much — never a key, the proxy's token, the token's hash, or what was said.
            // (The lines come in the order the calls ended, which is the gateways' to decide.)
            const calls = audits().filter((audit) => audit.event === 'call')
            expect(calls).toHaveLength(3)
            const byGateway = Object.fromEntries(calls.map((audit) => [audit.gateway, audit]))
            expect(byGateway['src_aaaaaaaa']).toMatchObject({ session: 'sess-1', model: 'glm-5.4', status: 200, end: 'ok', reason: null, bytesIn: claudeStyleBody.length, bytesOut: '{"id":"msg_1","content":[]}'.length })
            expect(byGateway['src_bbbbbbbb']).toMatchObject({ session: 'sess-1', model: 'gpt-x', status: 200, end: 'ok', bytesIn: openaiBody.length })
            expect(byGateway['src_cccccccc']).toMatchObject({ session: 'sess-1', model: 'gemini-4-neon', status: 200, end: 'ok', bytesIn: googleBody.length })
            expect(typeof byGateway['src_aaaaaaaa']?.ms).toBe('number')
            const said = log.info.mock.calls.map(String).join('\n')
            for (const secret of ['sk-anthropic-for-gw', 'sk-openai-for-gw', 'sk-goog-for-gw', 'hash-1', 'berry-proxy-', claudeStyleBody, 'msg_1']) expect(said).not.toContain(secret)
        })

        it('a call whose body comes in pieces is made once, whole, when the last piece is in', async () => {
            const gw = await startGateway((_req, res) => { res.writeHead(200); res.end('{}') })
            const keys = keyStore([dshKey(gw.baseUrl, 'sk-dsh-real')])
            const { socket } = startRelay(keys)
            socket.open()
            const source = gateway('src_bbbbbbbb', 'dsh', 'anthropic-messages', gw.baseUrl)
            socket.receiveText(JSON.stringify({ t: 'register', session: 'sess-1', tokenHash: 'hash-1', sources: [source] }))
            await waitForAudit('session-admitted')

            const body = new TextEncoder().encode(JSON.stringify({ model: 'glm-5.4', messages: [{ role: 'user', content: 'x'.repeat(2000) }] }))
            socket.receiveText(JSON.stringify({ t: 'open', id: 5, session: 'sess-1', tokenHash: 'hash-1', source, method: 'POST', path: '/v1/messages', headers: {}, bodyBytes: body.byteLength, authStyle: 'bearer' }))
            const [first, second] = cut(body, 1000)
            const [secondA, secondB] = cut(second, 600)
            socket.receiveBinary(bodyFrame(5, first))
            socket.receiveBinary(bodyFrame(5, secondA))
            // Not all of it yet: ACK was sent immediately on `open`, while the gateway is not asked until the full body arrives.
            await vi.waitFor(() => expect(socket.textFrames()).toEqual([
                { t: 'hello', caps: ['req-zstd', 'down-zstd'] },
                { t: 'ack', id: 5 },
            ]))
            await new Promise((resolve) => setTimeout(resolve, 30))
            expect(gw.seen).toEqual([])
            expect(socket.textFrames()).toEqual([
                { t: 'hello', caps: ['req-zstd', 'down-zstd'] },
                { t: 'ack', id: 5 },
            ])

            socket.receiveBinary(bodyFrame(5, secondB))
            expect(await waitForEndOf(socket, 5)).toEqual({ t: 'end', id: 5 })
            // Exactly one ACK was emitted for stream 5 (not duplicated when serve() started).
            expect(socket.textFrames().filter((frame) => frame.t === 'ack' && frame.id === 5)).toHaveLength(1)
            expect(gw.seen).toHaveLength(1)
            expect(gw.seen[0]?.body).toBe(new TextDecoder().decode(body))
            expect(gw.seen[0]?.authorization).toBe('Bearer sk-dsh-real')
        })

        it('an unknown token, a token of another session, or a gateway that was refused is answered with an error frame at once, and no gateway is asked', async () => {
            const gw = await startGateway((_req, res) => { res.writeHead(200); res.end('{}') })
            const keys = keyStore([dshKey(gw.baseUrl, 'sk-dsh-real')])
            const { socket } = startRelay(keys)
            socket.open()
            const admitted = gateway('src_bbbbbbbb', 'dsh', 'anthropic-messages', gw.baseUrl)
            const refused = gateway('src_cccccccc', 'dsh', 'openai-responses', gw.baseUrl)
            socket.receiveText(JSON.stringify({ t: 'register', session: 'sess-1', tokenHash: 'hash-1', sources: [admitted, refused] }))
            await waitForAudit('session-admitted')

            const open = (id: number, tokenHash: string, session: string, source: ReturnType<typeof gateway>, bodyBytes = 0) =>
                socket.receiveText(JSON.stringify({ t: 'open', id, session, tokenHash, source, method: 'POST', path: '/v1/messages', headers: {}, bodyBytes, authStyle: 'x-api-key' }))

            open(1, 'not-a-known-hash', 'sess-1', admitted)
            open(2, 'hash-1', 'sess-other', admitted)
            open(3, 'hash-1', 'sess-1', refused)
            // A body announced for a call that is refused is dropped with it.
            open(4, 'hash-1', 'sess-1', refused, 10)
            socket.receiveBinary(bodyFrame(4, '0123456789'))

            await vi.waitFor(() => expect(audits().filter((audit) => audit.event === 'call')).toHaveLength(4))
            // Each says, in a code the hub keeps in its record, which of the two it was.
            expect(socket.textFrames()).toEqual([
                { t: 'hello', caps: ['req-zstd', 'down-zstd'] },
                { t: 'error', id: 1, message: 'not a token this machine admitted for that session', code: 'runner-not-admitted' },
                { t: 'error', id: 2, message: 'not a token this machine admitted for that session', code: 'runner-not-admitted' },
                { t: 'error', id: 3, message: 'this machine holds no key for that gateway (src_cccccccc)', code: 'runner-no-key' },
                { t: 'error', id: 4, message: 'this machine holds no key for that gateway (src_cccccccc)', code: 'runner-no-key' },
            ])
            expect(gw.seen).toEqual([])
            expect(socket.sent.filter((frame) => typeof frame !== 'string')).toEqual([])
            const refusals = audits().filter((audit) => audit.event === 'call')
            expect(refusals.map((audit) => [audit.gateway, audit.reasonCode, audit.session, audit.bytesIn])).toEqual([
                ['src_bbbbbbbb', 'not-admitted', 'sess-1', 0],
                ['src_bbbbbbbb', 'not-admitted', 'sess-other', 0],
                ['src_cccccccc', 'no-key', 'sess-1', 0],
                ['src_cccccccc', 'no-key', 'sess-1', 10],
            ])
            for (const audit of refusals) expect(audit).toMatchObject({ model: null, status: 0, end: 'error', bytesOut: 0, ms: 0 })
        })

        it('a gateway that cannot be reached from this machine is answered with an error frame naming the failure, never the key', async () => {
            const nowhere = 'http://127.0.0.1:1'
            const keys = keyStore([dshKey(nowhere, 'sk-dsh-real')])
            const { socket } = startRelay(keys)
            socket.open()
            const source = gateway('src_bbbbbbbb', 'dsh', 'anthropic-messages', nowhere)
            socket.receiveText(JSON.stringify({ t: 'register', session: 'sess-1', tokenHash: 'hash-1', sources: [source] }))
            await waitForAudit('session-admitted')

            socket.receiveText(JSON.stringify({ t: 'open', id: 9, session: 'sess-1', tokenHash: 'hash-1', source, method: 'POST', path: '/v1/messages', headers: {}, bodyBytes: 2, authStyle: 'x-api-key' }))
            socket.receiveBinary(bodyFrame(9, '{}'))

            const last = await waitForEndOf(socket, 9)
            expect(last.t).toBe('error')
            expect(String(last.message)).toMatch(/^the machine holding this gateway's key could not reach it: /)
            expect(last.code).toBe('gateway-unreachable')
            expect(String(last.message)).not.toContain('sk-dsh-real')
            expect(await waitForAudit('call')).toMatchObject({ session: 'sess-1', gateway: 'src_bbbbbbbb', status: 0, end: 'error' })
            expect(log.info.mock.calls.map(String).join('\n')).not.toContain('sk-dsh-real')
        })

        it('says how the gateway could not be reached — it timed out, its certificate was not taken, or nothing answered — in a code, never in what was sent', async () => {
            const failures: Array<unknown> = []
            const keys = keyStore([dshKey('https://gw.example.com', 'sk-dsh-real')])
            const { socket } = startRelay(keys, 'machine-1', { fetch: (async (_url: string, init?: RequestInit) => { failures.push(init?.headers); throw failuresToThrow.shift() }) as unknown as typeof fetch })
            const failuresToThrow: unknown[] = []
            socket.open()
            const source = gateway('src_bbbbbbbb', 'dsh', 'anthropic-messages', 'https://gw.example.com')
            socket.receiveText(JSON.stringify({ t: 'register', session: 'sess-1', tokenHash: 'hash-1', sources: [source] }))
            await waitForAudit('session-admitted')
            const open = (id: number) => socket.receiveText(JSON.stringify({ t: 'open', id, session: 'sess-1', tokenHash: 'hash-1', source, method: 'POST', path: '/v1/messages', headers: {}, bodyBytes: 0, authStyle: 'x-api-key' }))
            failuresToThrow.push(Object.assign(new Error('The operation timed out.'), { name: 'TimeoutError' }))
            open(1)
            failuresToThrow.push(Object.assign(new Error('self signed certificate in certificate chain'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }))
            open(2)
            failuresToThrow.push(Object.assign(new Error('write EPROTO ... SSL routines'), { code: 'EPROTO' }))
            open(3)
            failuresToThrow.push(new TypeError('Unable to connect. Is the computer able to access the net?'))
            open(4)
            const codes = await Promise.all([1, 2, 3, 4].map(async (id) => (await waitForEndOf(socket, id)).code))
            expect(codes).toEqual(['gateway-unreachable-timeout', 'gateway-unreachable-tls', 'gateway-unreachable-tls', 'gateway-unreachable'])
            // What went to the hub names no key: only the code, and the failure as the fetch put it.
            const said = JSON.stringify(socket.textFrames())
            expect(said).not.toContain('sk-dsh-real')
            expect(said).not.toContain('x-api-key')
            expect(failures.length).toBe(4)
        })

        it('a gateway\'s failure status is the caller\'s to see: the head says what the gateway said', async () => {
            const gw = await startGateway((_req, res) => {
                res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '1' })
                res.end('{"error":{"type":"rate_limit_error","message":"slow down"}}')
            })
            const keys = keyStore([dshKey(gw.baseUrl, 'sk-dsh-real')])
            const { socket } = startRelay(keys)
            socket.open()
            const source = gateway('src_bbbbbbbb', 'dsh', 'anthropic-messages', gw.baseUrl)
            socket.receiveText(JSON.stringify({ t: 'register', session: 'sess-1', tokenHash: 'hash-1', sources: [source] }))
            await waitForAudit('session-admitted')

            socket.receiveText(JSON.stringify({ t: 'open', id: 3, session: 'sess-1', tokenHash: 'hash-1', source, method: 'POST', path: '/v1/messages', headers: {}, bodyBytes: 0, authStyle: 'bearer' }))
            expect(await waitForEndOf(socket, 3)).toEqual({ t: 'end', id: 3 })
            // The status is passed on as it was; the call itself went well.
            expect(socket.textFrames().find((frame) => frame.t === 'head' && frame.id === 3)).toMatchObject({ status: 429 })
            expect(new TextDecoder().decode(socket.payloadOf(3))).toBe('{"error":{"type":"rate_limit_error","message":"slow down"}}')
            expect(await waitForAudit('call')).toMatchObject({ status: 429, end: 'ok', reason: null })
        })

        it('abort cuts the call under way: the gateway stops being asked, nothing more is sent for it, and the record says who cut it', async () => {
            const gw = await startGateway((_req, res) => {
                res.writeHead(200, { 'content-type': 'text/event-stream' })
                res.write('event: message_start\ndata: {}\n\n')
                // A long answer that never finishes.
            })
            const keys = keyStore([dshKey(gw.baseUrl, 'sk-dsh-real')])
            const { socket } = startRelay(keys)
            socket.open()
            const source = gateway('src_bbbbbbbb', 'dsh', 'anthropic-messages', gw.baseUrl)
            socket.receiveText(JSON.stringify({ t: 'register', session: 'sess-1', tokenHash: 'hash-1', sources: [source] }))
            await waitForAudit('session-admitted')

            socket.receiveText(JSON.stringify({ t: 'open', id: 11, session: 'sess-1', tokenHash: 'hash-1', source, method: 'POST', path: '/v1/messages', headers: {}, bodyBytes: 0, authStyle: 'x-api-key' }))
            await vi.waitFor(() => expect(socket.binaryFrames().filter((frame) => frame.id === 11)).toHaveLength(1))
            socket.receiveText(JSON.stringify({ t: 'abort', id: 11, reason: 'cancelled by the session' }))

            // The runner lets go of the gateway at once.
            await gw.closed
            expect(await waitForAudit('call')).toMatchObject({ session: 'sess-1', gateway: 'src_bbbbbbbb', status: 200, end: 'cancelled', reason: 'cancelled by the session' })
            const afterAbort = socket.textFrames().length
            await new Promise((resolve) => setTimeout(resolve, 30))
            // No `end` or `error` follows: the hub knows, it asked.
            expect(socket.textFrames()).toHaveLength(afterAbort)
            expect(socket.textFrames().some((frame) => frame.id === 11 && (frame.t === 'end' || frame.t === 'error'))).toBe(false)

            // Cut by the hub without a reason said: recorded as the hub's cut.
            socket.receiveText(JSON.stringify({ t: 'open', id: 12, session: 'sess-1', tokenHash: 'hash-1', source, method: 'POST', path: '/v1/messages', headers: {}, bodyBytes: 0, authStyle: 'x-api-key' }))
            await vi.waitFor(() => expect(socket.binaryFrames().filter((frame) => frame.id === 12)).toHaveLength(1))
            socket.receiveText(JSON.stringify({ t: 'abort', id: 12 }))
            expect(await waitForAudit('call', 1)).toMatchObject({ end: 'error', reason: 'cut by the hub' })
        })
    })

    describe('revoke', () => {
        it('drops a session\'s admitted tokens — one when its hash is named — and refuses their calls from then on', async () => {
            const gw = await startGateway((_req, res) => { res.writeHead(200); res.end('{}') })
            const keys = keyStore([dshKey(gw.baseUrl, 'sk-dsh-real')])
            const { socket } = startRelay(keys)
            socket.open()
            const source = gateway('src_bbbbbbbb', 'dsh', 'anthropic-messages', gw.baseUrl)
            socket.receiveText(JSON.stringify({ t: 'register', session: 'sess-1', tokenHash: 'hash-1', sources: [source] }))
            await waitForAudit('session-admitted')
            socket.receiveText(JSON.stringify({ t: 'register', session: 'sess-1', tokenHash: 'hash-2', sources: [source] }))
            await waitForAudit('session-admitted', 1)
            socket.receiveText(JSON.stringify({ t: 'register', session: 'sess-2', tokenHash: 'hash-3', sources: [source] }))
            await waitForAudit('session-admitted', 2)

            const open = (id: number, tokenHash: string, session: string) =>
                socket.receiveText(JSON.stringify({ t: 'open', id, session, tokenHash, source, method: 'POST', path: '/v1/messages', headers: {}, bodyBytes: 0, authStyle: 'x-api-key' }))

            // Only the token named.
            socket.receiveText(JSON.stringify({ t: 'revoke', session: 'sess-1', tokenHash: 'hash-1' }))
            expect(await waitForAudit('session-revoked')).toEqual({ event: 'session-revoked', session: 'sess-1', withdrawn: 1 })
            open(1, 'hash-1', 'sess-1')
            await waitForEndOf(socket, 1)
            expect(socket.textFrames().find((frame) => frame.id === 1)).toEqual({ t: 'error', id: 1, message: 'not a token this machine admitted for that session', code: 'runner-not-admitted' })
            // The session's other token still works.
            open(2, 'hash-2', 'sess-1')
            expect(await waitForEndOf(socket, 2)).toEqual({ t: 'end', id: 2 })

            // The whole session.
            socket.receiveText(JSON.stringify({ t: 'revoke', session: 'sess-1' }))
            expect(await waitForAudit('session-revoked', 1)).toEqual({ event: 'session-revoked', session: 'sess-1', withdrawn: 1 })
            open(3, 'hash-2', 'sess-1')
            await waitForEndOf(socket, 3)
            expect(socket.textFrames().find((frame) => frame.id === 3)).toMatchObject({ t: 'error' })

            // Another session's token is not touched, and revoking what is not admitted says nothing.
            open(4, 'hash-3', 'sess-2')
            expect(await waitForEndOf(socket, 4)).toEqual({ t: 'end', id: 4 })
            const before = audits().filter((audit) => audit.event === 'session-revoked').length
            socket.receiveText(JSON.stringify({ t: 'revoke', session: 'sess-nobody' }))
            await new Promise((resolve) => setTimeout(resolve, 20))
            expect(audits().filter((audit) => audit.event === 'session-revoked')).toHaveLength(before)
        })
    })

    describe('frames that cannot be read', () => {
        it('are dropped, and the runner goes on', async () => {
            const gw = await startGateway((_req, res) => { res.writeHead(200); res.end('{}') })
            const keys = keyStore([dshKey(gw.baseUrl, 'sk-dsh-real')])
            const { socket } = startRelay(keys)
            socket.open()
            const source = gateway('src_bbbbbbbb', 'dsh', 'anthropic-messages', gw.baseUrl)
            socket.receiveText('not json')
            socket.receiveText(JSON.stringify({ t: 'abort', id: 99 }))
            socket.receiveBinary(new Uint8Array(3))
            socket.receiveBinary(bodyFrame(99, 'nobody asked for this'))
            await new Promise((resolve) => setTimeout(resolve, 20))

            // Nothing answered, nothing crashed: the token is still admitted and served.
            socket.receiveText(JSON.stringify({ t: 'register', session: 'sess-1', tokenHash: 'hash-1', sources: [source] }))
            await waitForAudit('session-admitted')
            socket.receiveText(JSON.stringify({ t: 'open', id: 1, session: 'sess-1', tokenHash: 'hash-1', source, method: 'POST', path: '/v1/messages', headers: {}, bodyBytes: 0, authStyle: 'x-api-key' }))
            expect(await waitForEndOf(socket, 1)).toEqual({ t: 'end', id: 1 })
            expect(socket.textFrames().filter((frame) => frame.id === 99)).toEqual([])
            expect(gw.seen).toHaveLength(1)
        })
    })

    describe('4001 replaced handling & backoff stability (OPT-04)', () => {
        it('computes exponential backoff with 0.5 jitter up to 30s for regular closes and 10-30s for 4001', () => {
            expect(computeRelayReconnectDelay(0, { replaced: false, random: () => 0 })).toBe(500)
            expect(computeRelayReconnectDelay(0, { replaced: false, random: () => 0.5 })).toBe(1_000)
            expect(computeRelayReconnectDelay(0, { replaced: false, random: () => 1 })).toBe(1_500)
            expect(computeRelayReconnectDelay(10, { replaced: false, random: () => 1 })).toBe(30_000)
            expect(computeRelayReconnectDelay(10, { replaced: false, random: () => 0 })).toBe(15_000)

            // 4001 never falls back to a tight 500ms loop.
            expect(computeRelayReconnectDelay(0, { replaced: true, random: () => 0 })).toBe(10_000)
            expect(computeRelayReconnectDelay(0, { replaced: true, random: () => 1 })).toBe(15_000)
            expect(computeRelayReconnectDelay(1, { replaced: true, random: () => 0 })).toBe(10_000)
            expect(computeRelayReconnectDelay(1, { replaced: true, random: () => 1 })).toBe(30_000)
            expect(computeRelayReconnectDelay(5, { replaced: true, random: () => 0 })).toBe(15_000)
            expect(computeRelayReconnectDelay(5, { replaced: true, random: () => 1 })).toBe(30_000)
        })

        it('stops permanently without reconnecting when closed with 4001 and isSuperseded returns true', async () => {
            const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
            const keys = keyStore([])
            const socketFactory: NonNullable<RunnerRelayDeps['socketFactory']> = (url, headers) => {
                const socket = new FakeSocket(url, headers)
                sockets.push(socket)
                return socket as unknown as WebSocket
            }
            const relay = startRunnerRelay({
                machineId: 'machine-1',
                keys,
                hubEntry: () => hubEntry,
                socketFactory,
                isSuperseded: () => true,
            })
            relays.push(relay)
            const socket = sockets[0]!
            socket.open()
            setTimeoutSpy.mockClear()

            socket.closeFromServer(4001, 'replaced by a newer connection of the same runner')

            expect(await waitForAudit('superseded')).toEqual({ event: 'superseded', code: 4001 })
            const reconnects = setTimeoutSpy.mock.calls.filter((call) => /^function connect\(/.test(String(call[0])))
            expect(reconnects).toHaveLength(0)
            expect(sockets).toHaveLength(1)
            expect(relay.connected()).toBe(false)
        })

        it('a runner that has just started, replaced again and again, comes back after 1, 2 and 4 seconds; from the fourth time on it waits ten seconds and more with jitter — and an immediate open does not reset that', async () => {
            const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
            const keys = keyStore([])
            const socketFactory: NonNullable<RunnerRelayDeps['socketFactory']> = (url, headers) => {
                const socket = new FakeSocket(url, headers)
                sockets.push(socket)
                return socket as unknown as WebSocket
            }
            const relay = startRunnerRelay({
                machineId: 'machine-1',
                keys,
                hubEntry: () => hubEntry,
                socketFactory,
                isSuperseded: () => false,
                stableResetMs: 5_000,
                random: () => 0.5,
            })
            relays.push(relay)
            const first = sockets[0]!
            first.open()
            setTimeoutSpy.mockClear()
            /** The one wait the runner armed for its next try, and how long it is. */
            const armed = (): { fire: () => void; ms: number } => {
                const waits = setTimeoutSpy.mock.calls.filter((call) => /^function connect\(/.test(String(call[0])))
                expect(waits).toHaveLength(1)
                setTimeoutSpy.mockClear()
                return { fire: waits[0]![0] as () => void, ms: waits[0]![1] as number }
            }
            first.closeFromServer(4001, 'replaced')
            let wait = armed()
            const waits = [wait.ms]
            for (let round = 0; round < 4; round += 1) {
                // The try is made, and the socket it opens is replaced at once by the older runner coming back.
                wait.fire()
                const socket = sockets[sockets.length - 1]!
                socket.open()
                socket.closeFromServer(4001, 'replaced')
                wait = armed()
                waits.push(wait.ms)
            }
            // A handover: the runner it replaces is going out, so the first three tries are seconds apart. Then two runners that do not
            // give way: 10 s at the least with jitter (12.5 s with this random), more each time — an immediate open does not reset that.
            expect(waits).toEqual([1_000, 2_000, 4_000, 12_500, 20_000])
        })

        it('the short waits are a handover\'s, counted for the life of the process: once they are used up, a connection that stayed does not bring them back', async () => {
            vi.useFakeTimers()
            try {
                const keys = keyStore([])
                const made: FakeSocket[] = []
                const socketFactory: NonNullable<RunnerRelayDeps['socketFactory']> = (url, headers) => {
                    const socket = new FakeSocket(url, headers)
                    made.push(socket)
                    return socket as unknown as WebSocket
                }
                const relay = startRunnerRelay({ machineId: 'machine-1', keys, hubEntry: () => hubEntry, socketFactory, isSuperseded: () => false, stableResetMs: 1_000, random: () => 0.5 })
                relays.push(relay)
                // Replaced four times in a row, each try back at once: back after 1 s, 2 s, 4 s, then 12.5 s.
                made[0]!.open()
                made[0]!.closeFromServer(4001, 'replaced')
                await vi.advanceTimersByTimeAsync(1_000)
                expect(made).toHaveLength(2)
                made[1]!.open()
                made[1]!.closeFromServer(4001, 'replaced')
                await vi.advanceTimersByTimeAsync(1_999)
                expect(made).toHaveLength(2)
                await vi.advanceTimersByTimeAsync(1)
                expect(made).toHaveLength(3)
                made[2]!.open()
                made[2]!.closeFromServer(4001, 'replaced')
                await vi.advanceTimersByTimeAsync(3_999)
                expect(made).toHaveLength(3)
                await vi.advanceTimersByTimeAsync(1)
                expect(made).toHaveLength(4)
                made[3]!.open()
                made[3]!.closeFromServer(4001, 'replaced')
                await vi.advanceTimersByTimeAsync(12_499)
                expect(made).toHaveLength(4)
                await vi.advanceTimersByTimeAsync(1)
                expect(made).toHaveLength(5)
                // The fifth connection stays a long while, past `stableResetMs`; replaced once more: the long wait again — the short ones are not a runner's to have twice.
                made[4]!.open()
                await vi.advanceTimersByTimeAsync(60_000)
                made[4]!.closeFromServer(4001, 'replaced')
                await vi.advanceTimersByTimeAsync(4_000)
                expect(made).toHaveLength(5)
                await vi.advanceTimersByTimeAsync(30_000)
                expect(made).toHaveLength(6)
            } finally {
                vi.useRealTimers()
            }
        })

        it('resets reconnect attempt counter only after connection stays open past stableResetMs', async () => {
            const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
            const keys = keyStore([])
            const socketFactory: NonNullable<RunnerRelayDeps['socketFactory']> = (url, headers) => {
                const socket = new FakeSocket(url, headers)
                sockets.push(socket)
                return socket as unknown as WebSocket
            }
            const relay = startRunnerRelay({
                machineId: 'machine-1',
                keys,
                hubEntry: () => hubEntry,
                socketFactory,
                stableResetMs: 30,
                random: () => 0.5,
            })
            relays.push(relay)

            // First flap without staying open: attempt 0 -> 500ms, then attempt 1 -> 1000ms.
            // (The wait of an ordinary close is the ladder of half a second, then twice that, up to five seconds — no jitter: a hub
            // that restarts is back within seconds, and is tried again within seconds. The jitter is for the wait after a 4001.)
            sockets[0]!.open()
            sockets[0]!.closeFromServer(1006, 'drop-1')
            const firstCall = setTimeoutSpy.mock.calls.filter((call) => /^function connect\(/.test(String(call[0]))).at(-1)!
            expect(firstCall[1]).toBe(500)
            ;(firstCall[0] as () => void)()

            sockets[1]!.open()
            sockets[1]!.closeFromServer(1006, 'drop-2')
            const secondCall = setTimeoutSpy.mock.calls.filter((call) => /^function connect\(/.test(String(call[0]))).at(-1)!
            expect(secondCall[1]).toBe(1_000)
            ;(secondCall[0] as () => void)()

            // Now stay open longer than stableResetMs (30ms): attempt resets back to 0 -> 500ms.
            sockets[2]!.open()
            await new Promise((resolve) => setTimeout(resolve, 60))
            sockets[2]!.closeFromServer(1006, 'drop-3')
            const thirdCall = setTimeoutSpy.mock.calls.filter((call) => /^function connect\(/.test(String(call[0]))).at(-1)!
            expect(thirdCall[1]).toBe(500)
        })
    })

    describe('OPT-14 watchdog, reconnect, ack, timeouts and bodies cleanup', () => {
        it('answers ping with pong, opens the socket again on pongTimeoutMs silence, and reconnect() opens it on the updated hubEntry', async () => {
            let nowMs = 1_000
            const keys = keyStore([])
            const socketFactory: NonNullable<RunnerRelayDeps['socketFactory']> = (url, headers) => {
                const socket = new FakeSocket(url, headers)
                sockets.push(socket)
                return socket as unknown as WebSocket
            }
            const relay = startRunnerRelay({
                machineId: 'machine-1',
                keys,
                hubEntry: () => hubEntry,
                socketFactory,
                pingMs: 25,
                pongTimeoutMs: 60,
                now: () => nowMs,
            })
            relays.push(relay)

            const first = sockets[0]!
            first.open()
            first.receiveText(JSON.stringify({ t: 'ping', ts: 123 }))
            expect(first.textFrames()).toContainEqual({ t: 'pong', ts: 123 })

            // Silence past pongTimeoutMs: the socket is let go of at once — and, a socket that only looks open being waited on for nothing, opened again on the same entry.
            nowMs += 100
            await vi.waitFor(() => expect(first.closeCalls).toBe(1))
            await vi.waitFor(() => expect(sockets).toHaveLength(2))
            expect(sockets[1]!.url).toBe('wss://hub.example.com/api/runner-relay?machineId=machine-1')

            // reconnect() on the updated hubEntry: opened again there, at once.
            hubEntry = 'https://fallback.example.com'
            relay.reconnect()
            expect(sockets).toHaveLength(3)
            expect(sockets[2]!.url).toBe('wss://fallback.example.com/api/runner-relay?machineId=machine-1')
        })

        it('sends ack when serving and cleans up pending body chunks on abort or oversize body', async () => {
            const gw = await startGateway((_req, res) => { res.writeHead(200); res.end('ok') })
            const keys = keyStore([dshKey(gw.baseUrl, 'sk-dsh-real')])
            const { socket } = startRelay(keys)
            socket.open()
            const source = gateway('src_bbbbbbbb', 'dsh', 'anthropic-messages', gw.baseUrl)
            socket.receiveText(JSON.stringify({ t: 'register', session: 'sess-1', tokenHash: 'hash-1', sources: [source] }))
            await waitForAudit('session-admitted')

            // 1) Normal call sends ack before head/end.
            socket.receiveText(JSON.stringify({ t: 'open', id: 10, session: 'sess-1', tokenHash: 'hash-1', source, method: 'POST', path: '/v1/messages', headers: {}, bodyBytes: 2, authStyle: 'bearer' }))
            socket.receiveBinary(bodyFrame(10, '{}'))
            expect(await waitForEndOf(socket, 10)).toEqual({ t: 'end', id: 10 })
            expect(socket.textFrames().some((f) => f.t === 'ack' && f.id === 10)).toBe(true)

            // 2) Aborted mid-body: remaining chunk must NOT trigger serve.
            socket.receiveText(JSON.stringify({ t: 'open', id: 11, session: 'sess-1', tokenHash: 'hash-1', source, method: 'POST', path: '/v1/messages', headers: {}, bodyBytes: 10, authStyle: 'bearer' }))
            socket.receiveBinary(bodyFrame(11, '12345'))
            socket.receiveText(JSON.stringify({ t: 'abort', id: 11, reason: 'cancelled' }))
            socket.receiveBinary(bodyFrame(11, '67890'))
            await new Promise((resolve) => setTimeout(resolve, 30))
            expect(gw.seen).toHaveLength(1)

            // 3) Oversize binary body clears bodies and reports error.
            socket.receiveText(JSON.stringify({ t: 'open', id: 12, session: 'sess-1', tokenHash: 'hash-1', source, method: 'POST', path: '/v1/messages', headers: {}, bodyBytes: 4, authStyle: 'bearer' }))
            socket.receiveBinary(bodyFrame(12, '123456'))
            expect(socket.textFrames()).toContainEqual({ t: 'error', id: 12, message: 'request body exceeded declared length' })
            expect(gw.seen).toHaveLength(1)
        })

        it('enforces upstream TTFB and dataIdle timeouts on hung gateway responses', async () => {
            const keys = keyStore([dshKey('https://hung.example.com', 'sk-dsh-real')])
            const socketFactory: NonNullable<RunnerRelayDeps['socketFactory']> = (url, headers) => {
                const socket = new FakeSocket(url, headers)
                sockets.push(socket)
                return socket as unknown as WebSocket
            }
            const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
                const urlStr = String(_url)
                if (urlStr.endsWith('/hang-ttfb')) {
                    return await new Promise<Response>((_resolve, reject) => {
                        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
                    })
                }
                const stream = new ReadableStream<Uint8Array>({
                    start(controller) {
                        init?.signal?.addEventListener('abort', () => controller.error(new DOMException('aborted', 'AbortError')))
                    }
                })
                return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
            }) as unknown as typeof globalThis.fetch

            const relay = startRunnerRelay({
                machineId: 'machine-1',
                keys,
                hubEntry: () => hubEntry,
                socketFactory,
                fetch: fetchImpl,
                ttfbTimeoutMs: 40,
                dataIdleTimeoutMs: 40,
            })
            relays.push(relay)

            const socket = sockets[0]!
            socket.open()
            const source = gateway('src_hung', 'dsh', 'anthropic-messages', 'https://hung.example.com')
            socket.receiveText(JSON.stringify({ t: 'register', session: 'sess-1', tokenHash: 'hash-1', sources: [source] }))
            await waitForAudit('session-admitted')

            socket.receiveText(JSON.stringify({ t: 'open', id: 20, session: 'sess-1', tokenHash: 'hash-1', source, method: 'POST', path: '/hang-ttfb', headers: {}, bodyBytes: 0, authStyle: 'bearer' }))
            // Each wait has its own code, as the hub keeps it in its record: the gateway's answer did not begin; it began and then said nothing.
            const err20 = await waitForEndOf(socket, 20)
            expect(err20).toMatchObject({ t: 'error', id: 20, code: 'gateway-first-byte-timeout' })

            socket.receiveText(JSON.stringify({ t: 'open', id: 21, session: 'sess-1', tokenHash: 'hash-1', source, method: 'POST', path: '/hang-data', headers: {}, bodyBytes: 0, authStyle: 'bearer' }))
            const err21 = await waitForEndOf(socket, 21)
            expect(err21).toMatchObject({ t: 'error', id: 21, code: 'gateway-stream-idle-timeout' })
        })
    })

    describe('the runner moves to another hub entry: reconnect() and hubSocket(\'connected\') are both told of it', () => {
        // Which entry is in use is the hub entry manager's to say. When it switches, the runner rebuilds its own socket and calls `reconnect()`;
        // its own socket then connects on the new entry and calls `hubSocket('connected', newEntry)`. One event, two hooks: one relay socket.
        it('reconnect() first, then the runner\'s own socket connects on the new entry: one relay socket for it — and a call begun on it in between goes on', async () => {
            const gw = await startGateway((_req, res) => { res.writeHead(200); res.end('{}') })
            const keys = keyStore([dshKey(gw.baseUrl, 'sk-dsh-real')])
            const { relay, socket } = startRelay(keys)
            socket.open()
            hubEntry = 'https://fallback.example.com'
            relay.reconnect()
            expect(sockets).toHaveLength(2)
            expect(sockets[1]!.url).toBe('wss://fallback.example.com/api/runner-relay?machineId=machine-1')
            expect(socket.closeCalls).toBe(1)
            expect(audits().filter((audit) => audit.event === 'reopened')).toMatchObject([{ event: 'reopened', reason: 'the runner is on another hub entry' }])
            sockets[1]!.open()
            // The runner's own socket connects there and says so: the relay socket is that entry's already — nothing is opened again.
            relay.hubSocket('connected', 'https://fallback.example.com')
            // Nor is it when the manager's word comes twice.
            relay.reconnect()
            await new Promise((resolve) => setTimeout(resolve, 60))
            expect(sockets).toHaveLength(2)
            expect(sockets[1]!.closeCalls).toBe(0)
            expect(relay.connected()).toBe(true)
            // A call made on it is answered on it.
            const source = gateway('src_bbbbbbbb', 'dsh', 'anthropic-messages', gw.baseUrl)
            sockets[1]!.receiveText(JSON.stringify({ t: 'register', session: 'sess-1', tokenHash: 'hash-1', sources: [source] }))
            await waitForAudit('session-admitted')
            sockets[1]!.receiveText(JSON.stringify({ t: 'open', id: 1, session: 'sess-1', tokenHash: 'hash-1', source, method: 'POST', path: '/v1/messages', headers: {}, bodyBytes: 0, authStyle: 'x-api-key' }))
            expect(await waitForEndOf(sockets[1]!, 1)).toEqual({ t: 'end', id: 1 })
            expect(gw.seen).toHaveLength(1)
            expect(sockets).toHaveLength(2)
        })

        it('the runner\'s own socket connects on the new entry first, and reconnect() comes after: the same — the second word has nothing to do', async () => {
            const keys = keyStore([])
            const { relay, socket } = startRelay(keys)
            socket.open()
            hubEntry = 'https://fallback.example.com'
            relay.hubSocket('connected', 'https://fallback.example.com')
            expect(sockets).toHaveLength(2)
            expect(sockets[1]!.url).toBe('wss://fallback.example.com/api/runner-relay?machineId=machine-1')
            sockets[1]!.open()
            relay.reconnect()
            await new Promise((resolve) => setTimeout(resolve, 60))
            expect(sockets).toHaveLength(2)
            expect(sockets[1]!.closeCalls).toBe(0)
            expect(relay.connected()).toBe(true)
            expect(audits().filter((audit) => audit.event === 'reopened')).toHaveLength(1)
        })

        it('the entry switches while a slow retry is still asking the old entry\'s /health: that answer, coming back, opens nothing — one relay socket, on the new entry', async () => {
            vi.useFakeTimers()
            try {
                let up = false
                const made: FakeSocket[] = []
                const socketFactory: NonNullable<RunnerRelayDeps['socketFactory']> = (url, headers) => {
                    const socket = new FakeSocket(url, headers)
                    made.push(socket)
                    void Promise.resolve().then(() => { if (up) socket.open(); else socket.closeFromServer(1002, 'Expected 101 status code') })
                    return socket as unknown as WebSocket
                }
                const asked: string[] = []
                let answer: (() => void) | null = null
                const healthFetch: NonNullable<RunnerRelayDeps['healthFetch']> = (url) => {
                    asked.push(String(url))
                    // The look at the start gets nothing usable, as from a proxy with the hub down; the slow retry's is held until the test lets it go.
                    if (asked.length === 1) return Promise.resolve(new Response(null, { status: 502 }))
                    return new Promise<Response>((resolve) => { answer = () => resolve(Response.json({ status: 'ok', capabilities: { modelRelay: true } })) })
                }
                const relay = startRunnerRelay({ machineId: 'machine-1', keys: keyStore([]), hubEntry: () => hubEntry, socketFactory, healthFetch })
                relays.push(relay)
                // 0, 0.5, 1.5, 3.5, 7.5, 12.5 s: refused each time; the sixth makes the retries minutes apart, and that one looks at /health first.
                await vi.advanceTimersByTimeAsync(72_600)
                expect(made).toHaveLength(6)
                expect(asked).toEqual(['https://hub.example.com/health', 'https://hub.example.com/health'])
                expect(answer).toBeTypeOf('function')
                // The runner moves to another entry while that look is still out: the relay socket is opened there now.
                hubEntry = 'https://fallback.example.com'
                up = true
                relay.reconnect()
                expect(made).toHaveLength(7)
                expect(made[6]!.url).toBe('wss://fallback.example.com/api/runner-relay?machineId=machine-1')
                // The runner's own socket connects there: no second one.
                relay.hubSocket('connected', 'https://fallback.example.com')
                // The old look is answered at last — for a try that was set aside: it opens nothing.
                answer!()
                await vi.advanceTimersByTimeAsync(5_000)
                expect(made).toHaveLength(7)
                expect(relay.connected()).toBe(true)
                expect(audits().filter((audit) => audit.event === 'disconnected')).toHaveLength(6)
            } finally {
                vi.useRealTimers()
            }
        })
    })

    describe('R3-01 immediate ACK on open & idle timeout contract', () => {
        it('sends ack immediately after open validation before any body chunks arrive', async () => {
            const gw = await startGateway((_req, res) => { res.writeHead(200); res.end('ok') })
            const keys = keyStore([dshKey(gw.baseUrl, 'sk-dsh-real')])
            const { socket } = startRelay(keys)
            socket.open()
            const source = gateway('src_bbbbbbbb', 'dsh', 'anthropic-messages', gw.baseUrl)
            socket.receiveText(JSON.stringify({ t: 'register', session: 'sess-1', tokenHash: 'hash-1', sources: [source] }))
            await waitForAudit('session-admitted')

            const largeBody = JSON.stringify({ model: 'glm-5.4', payload: 'a'.repeat(128 * 1024) })
            const encoded = new TextEncoder().encode(largeBody)
            socket.receiveText(JSON.stringify({
                t: 'open',
                id: 30,
                session: 'sess-1',
                tokenHash: 'hash-1',
                source,
                method: 'POST',
                path: '/v1/messages',
                headers: {},
                bodyBytes: encoded.byteLength,
                authStyle: 'x-api-key',
            }))

            // ACK arrives immediately with zero body chunks received yet.
            await vi.waitFor(() => {
                expect(socket.textFrames()).toContainEqual({ t: 'ack', id: 30 })
            })
            expect(gw.seen).toHaveLength(0)

            // Deliver body in two chunks and confirm single ACK + normal completion.
            const [headPart, tailPart] = cut(encoded, 64 * 1024)
            socket.receiveBinary(bodyFrame(30, headPart))
            socket.receiveBinary(bodyFrame(30, tailPart))
            expect(await waitForEndOf(socket, 30)).toEqual({ t: 'end', id: 30 })
            expect(socket.textFrames().filter((frame) => frame.t === 'ack' && frame.id === 30)).toHaveLength(1)
            expect(gw.seen).toHaveLength(1)
        })

        it('refuses oversize declared bodyBytes and concurrency overflow without sending ack', async () => {
            const keys = keyStore([dshKey('https://gw-cap.example.com', 'sk-dsh-real')])
            const socketFactory: NonNullable<RunnerRelayDeps['socketFactory']> = (url, headers) => {
                const socket = new FakeSocket(url, headers)
                sockets.push(socket)
                return socket as unknown as WebSocket
            }
            const relay = startRunnerRelay({
                machineId: 'machine-1',
                keys,
                hubEntry: () => hubEntry,
                socketFactory,
                maxBodyBytes: 1024,
                maxConcurrentCalls: 1,
            })
            relays.push(relay)

            const socket = sockets[0]!
            socket.open()
            const source = gateway('src_cap', 'dsh', 'anthropic-messages', 'https://gw-cap.example.com')
            socket.receiveText(JSON.stringify({ t: 'register', session: 'sess-1', tokenHash: 'hash-1', sources: [source] }))
            await waitForAudit('session-admitted')

            // 1) Oversize bodyBytes refused immediately without ACK.
            socket.receiveText(JSON.stringify({
                t: 'open',
                id: 40,
                session: 'sess-1',
                tokenHash: 'hash-1',
                source,
                method: 'POST',
                path: '/v1/messages',
                headers: {},
                bodyBytes: 2048,
                authStyle: 'bearer',
            }))
            expect(await waitForEndOf(socket, 40)).toMatchObject({ t: 'error', id: 40 })
            expect(socket.textFrames().some((f) => f.t === 'ack' && f.id === 40)).toBe(false)

            // 2) Negative bodyBytes refused immediately without ACK.
            socket.receiveText(JSON.stringify({
                t: 'open',
                id: 41,
                session: 'sess-1',
                tokenHash: 'hash-1',
                source,
                method: 'POST',
                path: '/v1/messages',
                headers: {},
                bodyBytes: -1,
                authStyle: 'bearer',
            }))
            expect(await waitForEndOf(socket, 41)).toMatchObject({ t: 'error', id: 41 })
            expect(socket.textFrames().some((f) => f.t === 'ack' && f.id === 41)).toBe(false)

            // 3) First valid call occupies concurrency slot (waiting on body chunks).
            socket.receiveText(JSON.stringify({
                t: 'open',
                id: 42,
                session: 'sess-1',
                tokenHash: 'hash-1',
                source,
                method: 'POST',
                path: '/v1/messages',
                headers: {},
                bodyBytes: 10,
                authStyle: 'bearer',
            }))
            await vi.waitFor(() => expect(socket.textFrames()).toContainEqual({ t: 'ack', id: 42 }))

            // 4) Second concurrent call exceeds maxConcurrentCalls=1 -> refused without ACK.
            socket.receiveText(JSON.stringify({
                t: 'open',
                id: 43,
                session: 'sess-1',
                tokenHash: 'hash-1',
                source,
                method: 'POST',
                path: '/v1/messages',
                headers: {},
                bodyBytes: 0,
                authStyle: 'bearer',
            }))
            expect(await waitForEndOf(socket, 43)).toMatchObject({ t: 'error', id: 43 })
            expect(socket.textFrames().some((f) => f.t === 'ack' && f.id === 43)).toBe(false)
        })

        it('uses MODEL_RELAY_DATA_IDLE_TIMEOUT_MS as the default upstream stream idle timeout', async () => {
            const { MODEL_RELAY_DATA_IDLE_TIMEOUT_MS } = await import('@berry/protocol/modelCatalog')
            const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
            const keys = keyStore([dshKey('https://idle-default.example.com', 'sk-dsh-real')])
            const socketFactory: NonNullable<RunnerRelayDeps['socketFactory']> = (url, headers) => {
                const socket = new FakeSocket(url, headers)
                sockets.push(socket)
                return socket as unknown as WebSocket
            }
            let releaseStream!: () => void
            const fetchImpl = vi.fn(async () => {
                const stream = new ReadableStream<Uint8Array>({
                    start(controller) {
                        releaseStream = () => controller.close()
                    },
                })
                return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
            }) as unknown as typeof globalThis.fetch

            const relay = startRunnerRelay({
                machineId: 'machine-1',
                keys,
                hubEntry: () => hubEntry,
                socketFactory,
                fetch: fetchImpl,
            })
            relays.push(relay)

            const socket = sockets[0]!
            socket.open()
            const source = gateway('src_idle', 'dsh', 'anthropic-messages', 'https://idle-default.example.com')
            socket.receiveText(JSON.stringify({ t: 'register', session: 'sess-1', tokenHash: 'hash-1', sources: [source] }))
            await waitForAudit('session-admitted')

            socket.receiveText(JSON.stringify({
                t: 'open',
                id: 50,
                session: 'sess-1',
                tokenHash: 'hash-1',
                source,
                method: 'POST',
                path: '/v1/messages',
                headers: {},
                bodyBytes: 0,
                authStyle: 'bearer',
            }))
            await vi.waitFor(() => {
                expect(setTimeoutSpy.mock.calls.some((call) => call[1] === MODEL_RELAY_DATA_IDLE_TIMEOUT_MS)).toBe(true)
            })
            releaseStream()
            expect(await waitForEndOf(socket, 50)).toEqual({ t: 'end', id: 50 })
        })
    })

    describe('zstd decompression, Zip-Bomb guard, and downstream short-window coalescing (R3-07)', () => {
        async function streamCompressNoFcs(raw: Uint8Array): Promise<Uint8Array> {
            return await new Promise<Uint8Array>((resolve, reject) => {
                const chunks: Buffer[] = []
                const comp = createZstdCompress()
                comp.on('data', (chunk: Buffer) => chunks.push(chunk))
                comp.on('end', () => resolve(new Uint8Array(Buffer.concat(chunks))))
                comp.on('error', reject)
                comp.end(raw)
            })
        }

        it('decompresses zstd request body, strips x-berry-relay-* headers, and reuses open.model without JSON.parse', async () => {
            const seenHeaders: Array<IncomingMessage['headers']> = []
            const gw = await startGateway((req, res) => {
                seenHeaders.push(req.headers)
                res.writeHead(200, { 'content-type': 'application/json' })
                res.end(JSON.stringify({ ok: true }))
            })
            const keys = keyStore([dshKey(gw.baseUrl, 'sk-dsh-real')])
            const { socket } = startRelay(keys)
            socket.open()
            expect(socket.textFrames()[0]).toEqual({ t: 'hello', caps: ['req-zstd', 'down-zstd'] })

            const source = gateway('src_zstd', 'dsh', 'anthropic-messages', gw.baseUrl)
            socket.receiveText(JSON.stringify({ t: 'register', session: 'sess-1', tokenHash: 'hash-1', sources: [source] }))
            await waitForAudit('session-admitted')

            const rawBody = JSON.stringify({ model: 'qwen4-max', messages: [{ role: 'user', content: 'long-context '.repeat(600) }] })
            const rawBytes = new TextEncoder().encode(rawBody)
            const compressed = zstdCompressRelay(rawBytes, 3)!
            const parseSpy = vi.spyOn(JSON, 'parse')

            socket.receiveText(JSON.stringify({
                t: 'open',
                id: 70,
                session: 'sess-1',
                tokenHash: 'hash-1',
                source,
                method: 'POST',
                path: '/v1/messages',
                headers: {
                    'content-type': 'application/json',
                    [MODEL_RELAY_BODY_ENCODING_HEADER]: 'zstd',
                    [MODEL_RELAY_RAW_BYTES_HEADER]: String(rawBytes.byteLength),
                    [MODEL_RELAY_MODEL_HEADER]: 'qwen4-max',
                    'x-berry-relay-custom': 'must-be-stripped',
                },
                bodyBytes: compressed.byteLength,
                bodyEncoding: 'zstd',
                rawBodyBytes: rawBytes.byteLength,
                model: 'qwen4-max',
                authStyle: 'bearer',
            }))
            // Only the control frame itself was parsed; wait for ACK then verify body is never JSON.parsed.
            await vi.waitFor(() => expect(socket.textFrames()).toContainEqual({ t: 'ack', id: 70 }))
            parseSpy.mockClear()

            const [p1, p2] = cut(compressed, Math.floor(compressed.byteLength / 2))
            socket.receiveBinary(bodyFrame(70, p1))
            socket.receiveBinary(bodyFrame(70, p2))

            expect(await waitForEndOf(socket, 70)).toEqual({ t: 'end', id: 70 })
            expect(parseSpy.mock.calls.some(([arg]) => typeof arg === 'string' && arg.includes('long-context'))).toBe(false)
            parseSpy.mockRestore()

            expect(gw.seen).toHaveLength(1)
            expect(gw.seen[0]!.body).toBe(rawBody)
            expect(seenHeaders[0]![MODEL_RELAY_BODY_ENCODING_HEADER]).toBeUndefined()
            expect(seenHeaders[0]![MODEL_RELAY_RAW_BYTES_HEADER]).toBeUndefined()
            expect(seenHeaders[0]![MODEL_RELAY_MODEL_HEADER]).toBeUndefined()
            expect(seenHeaders[0]!['x-berry-relay-custom']).toBeUndefined()
            const callAudit = await waitForAudit('call')
            expect(callAudit).toMatchObject({ model: 'qwen4-max', end: 'ok', bytesIn: rawBytes.byteLength })
        })

        it('rejects Zip-Bombs (rawBodyBytes, declared FCS, streamed unknown-FCS) and corrupt zstd without hitting upstream gateway', async () => {
            const gw = await startGateway((_req, res) => {
                res.writeHead(200)
                res.end('{}')
            })
            const keys = keyStore([dshKey(gw.baseUrl, 'sk-dsh-real')])
            const { socket } = startRelay(keys, 'machine-1', { maxBodyBytes: 1024 })
            socket.open()
            const source = gateway('src_bomb', 'dsh', 'anthropic-messages', gw.baseUrl)
            socket.receiveText(JSON.stringify({ t: 'register', session: 'sess-1', tokenHash: 'hash-1', sources: [source] }))
            await waitForAudit('session-admitted')

            // 1) Declared rawBodyBytes > maxBodyBytes refused before ACK.
            socket.receiveText(JSON.stringify({
                t: 'open', id: 80, session: 'sess-1', tokenHash: 'hash-1', source,
                method: 'POST', path: '/v1/messages', headers: {}, bodyBytes: 32, bodyEncoding: 'zstd', rawBodyBytes: 2048, authStyle: 'bearer',
            }))
            expect(await waitForEndOf(socket, 80)).toMatchObject({ t: 'error', id: 80 })
            expect(socket.textFrames().some((f) => f.t === 'ack' && f.id === 80)).toBe(false)

            // 2) Declared Frame_Content_Size > maxBodyBytes (even if rawBodyBytes omitted/spoofed) rejected before decompression.
            const bigRaw = new TextEncoder().encode('B'.repeat(4096))
            const declaredBomb = zstdCompressRelay(bigRaw, 1)!
            expect(declaredBomb.byteLength).toBeLessThan(1024)
            socket.receiveText(JSON.stringify({
                t: 'open', id: 81, session: 'sess-1', tokenHash: 'hash-1', source,
                method: 'POST', path: '/v1/messages', headers: {}, bodyBytes: declaredBomb.byteLength, bodyEncoding: 'zstd', authStyle: 'bearer',
            }))
            socket.receiveBinary(bodyFrame(81, declaredBomb))
            expect(await waitForEndOf(socket, 81)).toMatchObject({ t: 'error', id: 81 })

            // 3) Unknown-FCS streamed zstd bomb > maxBodyBytes rejected by bounded decompression.
            const streamedBomb = await streamCompressNoFcs(bigRaw)
            expect(streamedBomb.byteLength).toBeLessThan(1024)
            socket.receiveText(JSON.stringify({
                t: 'open', id: 82, session: 'sess-1', tokenHash: 'hash-1', source,
                method: 'POST', path: '/v1/messages', headers: {}, bodyBytes: streamedBomb.byteLength, bodyEncoding: 'zstd', authStyle: 'bearer',
            }))
            socket.receiveBinary(bodyFrame(82, streamedBomb))
            expect(await waitForEndOf(socket, 82)).toMatchObject({ t: 'error', id: 82 })

            // 4) Corrupt non-zstd bytes rejected.
            const corrupt = new Uint8Array([9, 8, 7, 6, 5, 4])
            socket.receiveText(JSON.stringify({
                t: 'open', id: 83, session: 'sess-1', tokenHash: 'hash-1', source,
                method: 'POST', path: '/v1/messages', headers: {}, bodyBytes: corrupt.byteLength, bodyEncoding: 'zstd', authStyle: 'bearer',
            }))
            socket.receiveBinary(bodyFrame(83, corrupt))
            expect(await waitForEndOf(socket, 83)).toMatchObject({ t: 'error', id: 83 })

            expect(gw.seen).toEqual([])
        })

        it('flushes first downstream chunk immediately (TTFT +0ms), coalesces subsequent chunks within 20ms/4KiB, and compresses >= 1KiB with bit31 when acceptDownZstd is true', async () => {
            let streamController!: ReadableStreamDefaultController<Uint8Array>
            const fetchImpl = vi.fn(async () => {
                const stream = new ReadableStream<Uint8Array>({
                    start(controller) {
                        streamController = controller
                    },
                })
                return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
            }) as unknown as typeof globalThis.fetch

            const keys = keyStore([dshKey('https://stream-gw.example.com', 'sk-dsh-real')])
            const { socket } = startRelay(keys, 'machine-1', { fetch: fetchImpl, downCoalesceMs: 120 })
            socket.open()
            const source = gateway('src_stream', 'dsh', 'anthropic-messages', 'https://stream-gw.example.com')
            socket.receiveText(JSON.stringify({ t: 'register', session: 'sess-1', tokenHash: 'hash-1', sources: [source] }))
            await waitForAudit('session-admitted')

            socket.receiveText(JSON.stringify({
                t: 'open', id: 90, session: 'sess-1', tokenHash: 'hash-1', source,
                method: 'POST', path: '/v1/messages', headers: {}, bodyBytes: 0, authStyle: 'bearer', acceptDownZstd: true,
            }))
            await vi.waitFor(() => expect(socket.textFrames().some((f) => f.t === 'head' && f.id === 90)).toBe(true))

            const enc = new TextEncoder()
            const firstChunk = 'event: message_start\ndata: {}\n\n'
            const t0 = Date.now()
            streamController.enqueue(enc.encode(firstChunk))
            // First chunk must flush immediately with 0ms coalescing delay (well under downCoalesceMs=120ms).
            await vi.waitFor(() => expect(socket.binaryFrames()).toHaveLength(1), { timeout: 80, interval: 5 })
            expect(Date.now() - t0).toBeLessThan(90)
            expect(socket.binaryFrames()[0]!.id).toBe(90) // < 1 KiB -> uncompressed, bit 31 = 0
            expect(new TextDecoder().decode(socket.binaryFrames()[0]!.bytes)).toBe(firstChunk)

            // Push 6 small chunks (~300B each = ~1.8 KiB total, < 4 KiB): coalesced into ONE compressed frame on the 120ms window.
            const deltaPieces: string[] = []
            for (let i = 0; i < 6; i += 1) {
                const piece = `event: delta\ndata: {"idx":${i},"text":"${'stream-token '.repeat(20)}"}\n\n`
                deltaPieces.push(piece)
                streamController.enqueue(enc.encode(piece))
            }
            // Should still be buffered before 120ms expires.
            await new Promise((resolve) => setTimeout(resolve, 25))
            expect(socket.binaryFrames()).toHaveLength(1)

            // After 120ms window fires: emitted as a single bit-31 zstd compressed frame!
            await vi.waitFor(() => expect(socket.binaryFrames()).toHaveLength(2), { timeout: 400, interval: 10 })
            const coalescedFrame = socket.binaryFrames()[1]!
            expect((coalescedFrame.id & MODEL_RELAY_WS_ZSTD_BIT) !== 0).toBe(true)
            expect(coalescedFrame.id & MODEL_RELAY_WS_STREAM_ID_MASK).toBe(90)
            const expectedDeltas = deltaPieces.join('')
            expect(coalescedFrame.bytes.byteLength).toBeLessThan(enc.encode(expectedDeltas).byteLength)
            expect(new TextDecoder().decode(safeZstdDecompressRelay(coalescedFrame.bytes))).toBe(expectedDeltas)

            // Push >= 4 KiB: flushes early without waiting for the 120ms timer!
            const burst = 'event: big\ndata: ' + 'burst-data '.repeat(450) + '\n\n'
            const tBurst = Date.now()
            streamController.enqueue(enc.encode(burst))
            await vi.waitFor(() => expect(socket.binaryFrames()).toHaveLength(3), { timeout: 80, interval: 5 })
            expect(Date.now() - tBurst).toBeLessThan(90)
            const burstFrame = socket.binaryFrames()[2]!
            expect((burstFrame.id & MODEL_RELAY_WS_ZSTD_BIT) !== 0).toBe(true)
            expect(new TextDecoder().decode(safeZstdDecompressRelay(burstFrame.bytes))).toBe(burst)

            // Final tiny trailing chunk flushed cleanly on stream EOF before `end`.
            const tail = 'event: message_stop\ndata: {}\n\n'
            streamController.enqueue(enc.encode(tail))
            streamController.close()
            expect(await waitForEndOf(socket, 90)).toEqual({ t: 'end', id: 90 })
            expect(socket.binaryFrames()).toHaveLength(4)
            expect(socket.binaryFrames()[3]!.id).toBe(90)
            expect(new TextDecoder().decode(socket.binaryFrames()[3]!.bytes)).toBe(tail)
        })

        it('never sets bit-31 zstd when acceptDownZstd is absent or when payload is incompressible', async () => {
            const incompressible = randomBytes(2048)
            const compressible = new TextEncoder().encode('repeat-text '.repeat(200))
            let mode: 'legacy' | 'incompressible' = 'legacy'
            const fetchImpl = vi.fn(async () => {
                const body = new ReadableStream<Uint8Array>({
                    start(controller) {
                        controller.enqueue(mode === 'legacy' ? compressible : incompressible)
                        controller.close()
                    },
                })
                return new Response(body, { status: 200, headers: { 'content-type': 'application/octet-stream' } })
            }) as unknown as typeof globalThis.fetch

            const keys = keyStore([dshKey('https://raw-gw.example.com', 'sk-dsh-real')])
            const { socket } = startRelay(keys, 'machine-1', { fetch: fetchImpl, downCoalesceMs: 0 })
            socket.open()
            const source = gateway('src_raw', 'dsh', 'anthropic-messages', 'https://raw-gw.example.com')
            socket.receiveText(JSON.stringify({ t: 'register', session: 'sess-1', tokenHash: 'hash-1', sources: [source] }))
            await waitForAudit('session-admitted')

            // 1) acceptDownZstd absent -> uncompressed even though >= 1 KiB compressible.
            mode = 'legacy'
            socket.receiveText(JSON.stringify({
                t: 'open', id: 91, session: 'sess-1', tokenHash: 'hash-1', source,
                method: 'POST', path: '/v1/messages', headers: {}, bodyBytes: 0, authStyle: 'bearer',
            }))
            expect(await waitForEndOf(socket, 91)).toEqual({ t: 'end', id: 91 })
            const f1 = socket.binaryFrames().find((f) => (f.id & MODEL_RELAY_WS_STREAM_ID_MASK) === 91)!
            expect(f1.id).toBe(91)
            expect(Buffer.compare(Buffer.from(f1.bytes), Buffer.from(compressible))).toBe(0)

            // 2) acceptDownZstd true, but random bytes don't shrink -> uncompressed!
            mode = 'incompressible'
            socket.receiveText(JSON.stringify({
                t: 'open', id: 92, session: 'sess-1', tokenHash: 'hash-1', source,
                method: 'POST', path: '/v1/messages', headers: {}, bodyBytes: 0, authStyle: 'bearer', acceptDownZstd: true,
            }))
            expect(await waitForEndOf(socket, 92)).toEqual({ t: 'end', id: 92 })
            const f2 = socket.binaryFrames().find((f) => (f.id & MODEL_RELAY_WS_STREAM_ID_MASK) === 92)!
            expect(f2.id).toBe(92)
            expect(Buffer.compare(Buffer.from(f2.bytes), incompressible)).toBe(0)
        })
    })

    describe('the watch on a gateway that says nothing, at the limit the runner ships with', () => {
        const utf8 = new TextEncoder()
        /**
         * A gateway that has begun to answer and then waits for the test: the test gives it each byte of its answer,
         * and it tells when the runner let go of its request.
         */
        function slowGateway() {
            const state = { say: (_text: string) => {}, finish: () => {}, letGo: false }
            const asked = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
                const signal = init?.signal ?? null
                const stream = new ReadableStream<Uint8Array>({
                    start(controller) {
                        state.say = (text) => controller.enqueue(utf8.encode(text))
                        state.finish = () => controller.close()
                        signal?.addEventListener('abort', () => {
                            state.letGo = true
                            try { controller.error(new DOMException('aborted', 'AbortError')) } catch { /* closed already */ }
                        })
                    },
                })
                return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
            })
            return { fetchImpl: asked as unknown as typeof globalThis.fetch, asked, state }
        }

        /** Lets the runner get on with what it was told without moving the clock. */
        async function flush(): Promise<void> { await vi.advanceTimersByTimeAsync(0) }
        async function until(what: () => boolean): Promise<void> {
            for (let tries = 0; tries < 200 && !what(); tries += 1) await flush()
            expect(what()).toBe(true)
        }

        /** The runner on a slow gateway, a session admitted; and how many timers stood before any call, with the relay's own among them. */
        async function runnerOn(slow: ReturnType<typeof slowGateway>): Promise<{ socket: FakeSocket; source: ReturnType<typeof gateway>; standing: number }> {
            const source = gateway('src_slow', 'dsh', 'anthropic-messages', 'https://slow.example.com')
            // Downstream bytes go out as they come: the coalescing window of twenty milliseconds is not this watch's, and
            // here nothing is given to the runner but the limit itself.
            const { socket } = startRelay(keyStore([dshKey(source.gatewayBase, 'sk-dsh-real')]), 'machine-1', { fetch: slow.fetchImpl, downCoalesceMs: 0 })
            socket.open()
            socket.receiveText(JSON.stringify({ t: 'register', session: 'sess-1', tokenHash: 'hash-1', sources: [source] }))
            await until(() => audits().some((audit) => audit.event === 'session-admitted'))
            const standing = vi.getTimerCount()
            return { socket, source, standing }
        }

        /**
         * A call the gateway has begun to answer and whose first byte came. Nothing of the limit is given to the
         * runner: the watch is the one it ships with, and it is the call's one timer while it waits for more bytes.
         */
        async function begunCall(socket: FakeSocket, source: ReturnType<typeof gateway>, slow: ReturnType<typeof slowGateway>, standing: number, id: number): Promise<void> {
            socket.receiveText(JSON.stringify({ t: 'open', id, session: 'sess-1', tokenHash: 'hash-1', source, method: 'POST', path: '/v1/messages', headers: {}, bodyBytes: 0, authStyle: 'bearer' }))
            await until(() => socket.textFrames().some((frame) => frame.t === 'head' && frame.id === id))
            // The runtime's own idle timer on the request's socket is switched off: were it not, it would end a silent answer before this watch (see runnerUpstreamOnBun.bun.test.ts, which runs the real fetch).
            expect(slow.asked.mock.calls[0]?.[1]).toMatchObject({ timeout: false })
            slow.state.say('event: message_start\n')
            await flush()
            expect(new TextDecoder().decode(socket.payloadOf(id))).toBe('event: message_start\n')
            expect(vi.getTimerCount()).toBe(standing + 1)
        }

        /** The call is still on: the hub has been told nothing that ends it, the gateway's request was not let go of, and there is no row. */
        function stillOn(socket: FakeSocket, slow: ReturnType<typeof slowGateway>, id: number): void {
            expect(socket.textFrames().filter((frame) => frame.id === id && (frame.t === 'end' || frame.t === 'error'))).toEqual([])
            expect(slow.state.letGo).toBe(false)
            expect(audits().filter((audit) => audit.event === 'call')).toEqual([])
        }

        /** A byte of the answer, waited for until it is the hub's. */
        async function says(socket: FakeSocket, slow: ReturnType<typeof slowGateway>, id: number, text: string): Promise<void> {
            slow.state.say(text)
            await flush()
            expect(new TextDecoder().decode(socket.payloadOf(id)).endsWith(text)).toBe(true)
        }

        const callRows = () => audits().filter((audit) => audit.event === 'call')

        it('a gateway that began to answer and then said nothing is left alone up to the limit — every byte starts the wait again, and the two minutes that were the limit once cut nothing — then let go of one limit after its last byte', async () => {
            vi.useFakeTimers()
            try {
                const LIMIT = MODEL_RELAY_DATA_IDLE_TIMEOUT_MS
                const slow = slowGateway()
                const { socket, source, standing } = await runnerOn(slow)
                await begunCall(socket, source, slow, standing, 60)
                for (const quiet of [2 * 60_000, LIMIT - 1]) {
                    await vi.advanceTimersByTimeAsync(quiet)
                    stillOn(socket, slow, 60)
                    await says(socket, slow, 60, `event: after ${quiet} ms of silence\n`)
                }
                // One millisecond short of the limit after the last byte: still on, and the watch still the call's one timer.
                await vi.advanceTimersByTimeAsync(LIMIT - 1)
                stillOn(socket, slow, 60)
                const beforeTheCut = vi.getTimerCount()
                // On the limit: the gateway's request is let go of, the hub is told with the wait's own code, the row says the same — and the call has no timer left.
                await vi.advanceTimersByTimeAsync(1)
                expect(slow.state.letGo).toBe(true)
                expect(await waitForEndOf(socket, 60)).toEqual({ t: 'error', id: 60, message: `the gateway stream stalled for ${LIMIT / 1000} s`, code: 'gateway-stream-idle-timeout' })
                expect(callRows()).toMatchObject([{ gateway: 'src_slow', status: 200, end: 'error', reason: `upstream stream idle timeout (${LIMIT} ms)`, bytesIn: 0 }])
                expect(vi.getTimerCount()).toBe(beforeTheCut - 1)
                expect(vi.getTimerCount()).toBeLessThanOrEqual(standing)
            } finally {
                vi.useRealTimers()
            }
        })

        it('an answer slow like that, which then ends, is a call that went well: the hub gets its end, the row says ok, the call has no timer left — and nothing goes off later', async () => {
            vi.useFakeTimers()
            try {
                const LIMIT = MODEL_RELAY_DATA_IDLE_TIMEOUT_MS
                const slow = slowGateway()
                const { socket, source, standing } = await runnerOn(slow)
                await begunCall(socket, source, slow, standing, 61)
                for (let part = 0; part < 2; part += 1) {
                    await vi.advanceTimersByTimeAsync(LIMIT - 1)
                    stillOn(socket, slow, 61)
                    await says(socket, slow, 61, `event: part ${part}\n`)
                }
                await vi.advanceTimersByTimeAsync(LIMIT - 1)
                stillOn(socket, slow, 61)
                const beforeTheEnd = vi.getTimerCount()
                slow.state.finish()
                // The end is let through before the clock moves: the watch still stands, a millisecond from going off, until the runner has read that the answer is over.
                await flush()
                const saidOf61 = socket.textFrames().filter((frame) => frame.id === 61)
                expect(saidOf61).toContainEqual({ t: 'end', id: 61 })
                expect(saidOf61.some((frame) => frame.t === 'error')).toBe(false)
                expect(slow.state.letGo).toBe(false)
                expect(new TextDecoder().decode(socket.payloadOf(61))).toBe('event: message_start\nevent: part 0\nevent: part 1\n')
                expect(callRows()).toMatchObject([{ gateway: 'src_slow', status: 200, end: 'ok', reason: null }])
                expect(vi.getTimerCount()).toBe(beforeTheEnd - 1)
                expect(vi.getTimerCount()).toBeLessThanOrEqual(standing)
                // The watch does not go off under an answer that is over.
                await vi.advanceTimersByTimeAsync(2 * LIMIT)
                expect(callRows()).toHaveLength(1)
                expect(vi.getTimerCount()).toBe(beforeTheEnd - 1)
            } finally {
                vi.useRealTimers()
            }
        })
    })

    describe('the quiet window: onIdle, said when the calls drain to none', () => {
        /** A gateway whose answer streams until the test ends it, so a call stays under way exactly as long as the test wants; concurrent calls each have their own stream. */
        async function heldStreamGateway(): Promise<{ gateway: Gateway; finish: () => void }> {
            const responses: ServerResponse[] = []
            const gateway = await startGateway((_req, res) => {
                res.writeHead(200, { 'content-type': 'text/event-stream' })
                res.write('event: message_start\n')
                responses.push(res)
            })
            return { gateway, finish: () => { for (const res of responses) res.end() } }
        }

        async function openStreamCall(socket: FakeSocket, gateway: Gateway, id: number): Promise<void> {
            const source = gatewayOf('src_bbbbbbbb', 'dsh', 'anthropic-messages', gateway.baseUrl)
            socket.receiveText(JSON.stringify({ t: 'open', id, session: 'sess-1', tokenHash: 'hash-1', source, method: 'POST', path: '/v1/messages', headers: {}, bodyBytes: 0, authStyle: 'x-api-key' }))
            // The call is under way: the hub has its head frame.
            await vi.waitFor(() => expect(socket.textFrames().some((frame) => frame.t === 'head' && frame.id === id)).toBe(true))
        }

        it('is said once when the call ends, never while it streams', async () => {
            const { gateway: gw, finish } = await heldStreamGateway()
            const onIdle = vi.fn()
            const { socket } = startRelay(keyStore([dshKey(gw.baseUrl, 'sk-dsh-real')]), 'machine-1', { onIdle })
            socket.open()
            const source = gateway('src_bbbbbbbb', 'dsh', 'anthropic-messages', gw.baseUrl)
            socket.receiveText(JSON.stringify({ t: 'register', session: 'sess-1', tokenHash: 'hash-1', sources: [source] }))
            await waitForAudit('session-admitted')
            // The registration itself was hub work under way: its draining is one word.
            await vi.waitFor(() => expect(onIdle).toHaveBeenCalledTimes(1), { timeout: 2000, interval: 10 })

            await openStreamCall(socket, gw, 1)
            // A quarter of a second into the stream: nothing is said under it.
            await new Promise((resolve) => setTimeout(resolve, 250))
            expect(onIdle).toHaveBeenCalledTimes(1)

            finish()
            expect(await waitForEndOf(socket, 1)).toEqual({ t: 'end', id: 1 })
            await vi.waitFor(() => expect(onIdle).toHaveBeenCalledTimes(2), { timeout: 2000, interval: 10 })
            // Once is once: a steady none is not said again.
            await new Promise((resolve) => setTimeout(resolve, 120))
            expect(onIdle).toHaveBeenCalledTimes(2)
        })

        it('two calls under way: one word, when the last of them ends', async () => {
            const { gateway: gw, finish } = await heldStreamGateway()
            const onIdle = vi.fn()
            const { socket } = startRelay(keyStore([dshKey(gw.baseUrl, 'sk-dsh-real')]), 'machine-1', { onIdle })
            socket.open()
            const source = gateway('src_bbbbbbbb', 'dsh', 'anthropic-messages', gw.baseUrl)
            socket.receiveText(JSON.stringify({ t: 'register', session: 'sess-1', tokenHash: 'hash-1', sources: [source] }))
            await waitForAudit('session-admitted')
            await vi.waitFor(() => expect(onIdle).toHaveBeenCalledTimes(1), { timeout: 2000, interval: 10 })

            await openStreamCall(socket, gw, 1)
            await openStreamCall(socket, gw, 2)
            await new Promise((resolve) => setTimeout(resolve, 120))
            expect(onIdle).toHaveBeenCalledTimes(1)

            finish()
            await waitForEndOf(socket, 1)
            await waitForEndOf(socket, 2)
            await vi.waitFor(() => expect(onIdle).toHaveBeenCalledTimes(2), { timeout: 2000, interval: 10 })
        })

        it('a call whose body is still coming counts as under way, and a cancelled one says the word when it is let go', async () => {
            const { gateway: gw } = await heldStreamGateway()
            const onIdle = vi.fn()
            const { socket } = startRelay(keyStore([dshKey(gw.baseUrl, 'sk-dsh-real')]), 'machine-1', { onIdle })
            socket.open()
            const source = gateway('src_bbbbbbbb', 'dsh', 'anthropic-messages', gw.baseUrl)
            socket.receiveText(JSON.stringify({ t: 'register', session: 'sess-1', tokenHash: 'hash-1', sources: [source] }))
            await waitForAudit('session-admitted')
            await vi.waitFor(() => expect(onIdle).toHaveBeenCalledTimes(1), { timeout: 2000, interval: 10 })

            const body = JSON.stringify({ model: 'glm-5.4', input: 'hi' })
            const [first, second] = cut(bodyFrame(1, body), 8)
            socket.receiveText(JSON.stringify({ t: 'open', id: 1, session: 'sess-1', tokenHash: 'hash-1', source, method: 'POST', path: '/v1/messages', headers: {}, bodyBytes: new TextEncoder().encode(body).byteLength, authStyle: 'x-api-key' }))
            socket.receiveBinary(first)
            await new Promise((resolve) => setTimeout(resolve, 120))
            expect(onIdle).toHaveBeenCalledTimes(1)

            // The session cancels before the body was whole: the call is let go, and the word comes.
            socket.receiveText(JSON.stringify({ t: 'abort', id: 1, reason: 'cancelled by the session' }))
            await vi.waitFor(() => expect(onIdle).toHaveBeenCalledTimes(2), { timeout: 2000, interval: 10 })
            await vi.waitFor(() => expect(gw.seen).toHaveLength(0))
        })

        it('nothing of the hub\'s under way from the start: no word at all', async () => {
            const onIdle = vi.fn()
            const { socket } = startRelay(keyStore([]), 'machine-1', { onIdle })
            socket.open()
            await waitForAudit('connected')
            await new Promise((resolve) => setTimeout(resolve, 150))
            expect(onIdle).not.toHaveBeenCalled()
        })
    })
})
