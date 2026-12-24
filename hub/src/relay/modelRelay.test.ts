import { afterEach, describe, expect, it, jest, spyOn } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
    MODEL_CALL_ADDRESS_RATE,
    MODEL_CALL_REASON_CODES,
    MODEL_RELAY_ACCEPT_ENCODING_HEADER,
    MODEL_RELAY_ACK_TIMEOUT_MS,
    MODEL_RELAY_BODY_ENCODING_HEADER,
    MODEL_RELAY_CAPS_HEADER,
    MODEL_RELAY_DATA_IDLE_TIMEOUT_MS,
    MODEL_RELAY_FRAME,
    MODEL_RELAY_KEEP_ALIVE_MS,
    MODEL_RELAY_MAX_BODY_BYTES,
    MODEL_RELAY_MAX_CALL_MS,
    MODEL_RELAY_MODEL_HEADER,
    MODEL_RELAY_RAW_BYTES_HEADER,
    MODEL_RELAY_TTFB_TIMEOUT_MS,
    MODEL_RELAY_WS_ZSTD_BIT,
    type ModelCallAuditRow,
    type ModelCatalog,
} from '@berry/protocol/modelCatalog'
import { _resetConfigurationForTests, createConfiguration } from '../configuration'
import { ModelRelayService, type RelayAgent } from './modelRelay'

const HOME = 'src_aaaaaaaa'
const WORK = 'src_bbbbbbbb'
const DS = 'src_cccccccc'
const sha = (value: string): string => createHash('sha256').update(value).digest('hex')
const utf8 = new TextEncoder()

/**
 * Who holds a key for what: the home machine for its gateway (both agents),
 * the company machine for its gateway (Claude Code only), and a third machine
 * whose dsh routes were filed under the company gateway and under DeepSeek.
 */
function catalog(): ModelCatalog {
    return {
        revision: 1,
        updatedAt: 1,
        sources: [
            { id: HOME, name: 'Home', baseUrl: 'https://home.example.com', discoveredAt: null, claude: { authEnvName: 'ANTHROPIC_AUTH_TOKEN', context1m: false }, dsh: {} },
            { id: WORK, name: 'Work', baseUrl: 'https://work.example.com/api', discoveredAt: null, claude: { authEnvName: 'ANTHROPIC_API_KEY', context1m: false }, dsh: { protocol: 'openai-responses' } },
            { id: DS, name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/anthropic', discoveredAt: null, dsh: { protocol: 'google-generative-ai' } },
        ],
        models: [],
        machines: {
            'm-home': { name: 'Home', collectedAt: 1, claude: { status: 'managed', ownSourceId: HOME, seats: {} }, dsh: { status: 'managed', ownSourceId: HOME, defaultModelId: null } },
            'm-work': { name: 'Work', collectedAt: 1, claude: { status: 'managed', ownSourceId: WORK, seats: {} } },
            'm-ds': { name: 'DS box', collectedAt: 1, dsh: { status: 'routes', defaultModelId: null, ownRoutes: [{ routeId: 'deepseek', displayName: 'DeepSeek', sourceId: DS, models: [] }, { routeId: 'work', displayName: 'Work', sourceId: WORK, models: [] }] } },
        },
    }
}

// ---------------------------------------------------------------------------
// A runner's relay socket, as the hub's server hands it to the relay
// ---------------------------------------------------------------------------

interface FakeSocket {
    data: { machineId: string; relayPing?: ReturnType<typeof setInterval> }
    readyState: number
    sent: Array<string | Uint8Array>
    closed: { code: number; reason: string } | null
    /** What Bun does with a message it cannot queue (too much waiting on the socket already): `send` answers 0 and the message is gone. */
    drop: 'all' | 'binary' | 'text' | null
    send(frame: string | Uint8Array): number
    close(code?: number, reason?: string): void
    ping(): void
}

function fakeSocket(machineId: string): FakeSocket {
    const socket: FakeSocket = {
        data: { machineId },
        readyState: 1,
        sent: [],
        closed: null,
        drop: null,
        send(frame) {
            const kind = typeof frame === 'string' ? 'text' : 'binary'
            if (socket.readyState !== 1 || socket.drop === 'all' || socket.drop === kind) return 0
            socket.sent.push(frame)
            return -1
        },
        close(code = 1000, reason = '') { socket.closed = { code, reason }; socket.readyState = 3 },
        ping() { /* the hub pings each runner socket; nothing to answer here */ },
    }
    return socket
}
type RelaySocket = Parameters<ModelRelayService['onOpen']>[0]
const asSocket = (socket: FakeSocket): RelaySocket => socket as unknown as RelaySocket
type Frame = { t: string } & Record<string, unknown>
/** What the hub said to a runner as text: one JSON object each. */
const said = (socket: FakeSocket): Frame[] => socket.sent.filter((frame): frame is string => typeof frame === 'string').map((frame) => JSON.parse(frame) as Frame)
/** What the hub sent a runner as bytes: the request bodies, each behind its stream id. */
const sent = (socket: FakeSocket): Uint8Array[] => socket.sent.filter((frame): frame is Uint8Array => typeof frame !== 'string')
/** A binary frame from a runner: the stream id (4 bytes) in front of the payload. */
function binaryFrame(streamId: number, payload: string | Uint8Array): Uint8Array {
    const bytes = typeof payload === 'string' ? utf8.encode(payload) : payload
    const out = new Uint8Array(4 + bytes.byteLength)
    new DataView(out.buffer).setUint32(0, streamId)
    out.set(bytes, 4)
    return out
}

// ---------------------------------------------------------------------------
// Reading the framed answer the entry gives a session
// ---------------------------------------------------------------------------

interface AnswerFrame { type: number; payload: unknown }

/**
 * Reads the entry's answer, each frame as the session's proxy reads it. Stops
 * when `until` says so, or after `timeoutMs`, or when the answer ends.
 */
async function readAnswer(stream: ReadableStream<Uint8Array>, options: { until?: (frames: AnswerFrame[]) => boolean; timeoutMs?: number } = {}): Promise<{ frames: AnswerFrame[]; ended: boolean }> {
    const reader = stream.getReader()
    const frames: AnswerFrame[] = []
    let buffer = new Uint8Array(0)
    let ended = false
    try {
        while (!options.until?.(frames)) {
            const read = reader.read()
            const outcome = options.timeoutMs === undefined
                ? await read
                : await new Promise<{ done: boolean; value?: Uint8Array } | 'timeout'>((resolve) => {
                    const timer = setTimeout(() => resolve('timeout'), options.timeoutMs)
                    read.then((result) => { clearTimeout(timer); resolve(result) }, (error) => { clearTimeout(timer); resolve(Promise.reject(error)) })
                })
            if (outcome === 'timeout') break
            if (outcome.done) { ended = true; break }
            buffer = Uint8Array.from([...buffer, ...outcome.value!])
            let offset = 0
            while (buffer.byteLength - offset >= 5) {
                const length = new DataView(buffer.buffer, buffer.byteOffset + offset + 1, 4).getUint32(0)
                if (buffer.byteLength - offset - 5 < length) break
                // HEAD, KEEP_ALIVE, END and ERROR frames carry a JSON object; DATA carries UTF-8 bytes; DATA_ZSTD carries raw compressed Uint8Array.
                const frameType = buffer[offset]!
                const rawPayload = buffer.slice(offset + 5, offset + 5 + length)
                if (frameType === MODEL_RELAY_FRAME.DATA_ZSTD) {
                    frames.push({ type: frameType, payload: rawPayload })
                } else {
                    const payload = new TextDecoder().decode(rawPayload)
                    frames.push({ type: frameType, payload: frameType === MODEL_RELAY_FRAME.DATA ? payload : JSON.parse(payload) })
                }
                offset += 5 + length
            }
            buffer = buffer.slice(offset)
        }
    } finally {
        try { reader.releaseLock() } catch { /* a read left pending by a timeout: it is rejected, nothing more to read */ }
    }
    return { frames, ended }
}

/** The whole frames at the front of `buffer`, and what is left of it behind them — the last may still be on its way. */
function takeFrames(buffer: Uint8Array): { frames: AnswerFrame[]; rest: Uint8Array<ArrayBuffer> } {
    const frames: AnswerFrame[] = []
    let offset = 0
    while (buffer.byteLength - offset >= 5) {
        const length = new DataView(buffer.buffer, buffer.byteOffset + offset + 1, 4).getUint32(0)
        if (buffer.byteLength - offset - 5 < length) break
        // HEAD, KEEP_ALIVE, END and ERROR frames carry a JSON object; DATA carries UTF-8 bytes; DATA_ZSTD carries raw compressed Uint8Array.
        const frameType = buffer[offset]!
        const rawPayload = buffer.slice(offset + 5, offset + 5 + length)
        if (frameType === MODEL_RELAY_FRAME.DATA_ZSTD) {
            frames.push({ type: frameType, payload: rawPayload })
        } else {
            const payload = new TextDecoder().decode(rawPayload)
            frames.push({ type: frameType, payload: frameType === MODEL_RELAY_FRAME.DATA ? payload : JSON.parse(payload) })
        }
        offset += 5 + length
    }
    return { frames, rest: buffer.slice(offset) }
}

/** Let what was started in the meantime get on: turns of the microtask queue only, no timer. */
const settle = async (): Promise<void> => { for (let hop = 0; hop < 50; hop += 1) await Promise.resolve() }

/**
 * An answer read while it is still open: `drain()` gives every frame that has arrived and returns at
 * once when there is none, so that the answer may stay open for as long as the test likes. The reader
 * is kept: a read left pending, because nothing had come, is the next `drain()`'s to wait for.
 */
function openAnswer(stream: ReadableStream<Uint8Array>): { drain: () => Promise<AnswerFrame[]>; ended: () => boolean } {
    const reader = stream.getReader()
    type Read = { done: boolean; value?: Uint8Array }
    type Outcome = { kind: 'read'; read: Read } | { kind: 'failed'; error: unknown }
    let pending: Promise<Outcome> | null = null
    let buffer = new Uint8Array(0)
    let isEnded = false
    return {
        ended: () => isEnded,
        drain: async () => {
            const frames: AnswerFrame[] = []
            while (!isEnded) {
                pending ??= reader.read().then(
                    (read) => ({ kind: 'read' as const, read }),
                    (error) => ({ kind: 'failed' as const, error }),
                )
                const outcome = await Promise.race([pending, settle().then(() => null)])
                if (outcome === null) break
                pending = null
                if (outcome.kind === 'failed') { isEnded = true; break }
                if (outcome.read.done) { isEnded = true; break }
                const taken = takeFrames(Uint8Array.from([...buffer, ...outcome.read.value!]))
                frames.push(...taken.frames)
                buffer = taken.rest
            }
            return frames
        },
    }
}

/** Bun's clock in a test's hands. */
interface ClockInHand {
    /** Moves time forward by `ms`: every timer due by then has gone off. */
    advance: (ms: number) => Promise<void>
    /** The delays of every timeout (no interval) armed since the clock was put in the test's hands, in order. */
    waits: () => number[]
    /** How many timers stand — the hub's own, a call's among them. */
    standing: () => number
}

/**
 * Bun's clock in the test's hands while `run` lasts: the timers the hub arms go off as `advance` moves
 * time, and minutes of a call pass in a moment.
 */
async function withTheClockInHand(run: (clock: ClockInHand) => Promise<void>): Promise<void> {
    jest.useFakeTimers()
    const waits: number[] = []
    const fakeTimeout = globalThis.setTimeout
    globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...rest: unknown[]) => {
        waits.push(ms ?? 0)
        return (fakeTimeout as (...args: unknown[]) => unknown)(fn, ms, ...rest)
    }) as typeof setTimeout
    try {
        await run({
            advance: async (ms) => { jest.advanceTimersByTime(ms); await settle() },
            waits: () => waits,
            standing: () => jest.getTimerCount(),
        })
    } finally {
        globalThis.setTimeout = fakeTimeout
        jest.useRealTimers()
    }
}

/**
 * Whether this Bun's test runner can put its clock in a test's hands. Where it cannot, the tests that
 * need it are skipped — rather than left waiting out the real minutes of a call's limit.
 */
const hasTheClockInHand = (() => {
    try {
        jest.useFakeTimers()
        let fired = false
        setTimeout(() => { fired = true }, 1_000)
        jest.advanceTimersByTime(1_000)
        return fired
    } catch {
        return false
    } finally {
        jest.useRealTimers()
    }
})()
const itWithTheClock = hasTheClockInHand ? it : it.skip

// ---------------------------------------------------------------------------
// The harness
// ---------------------------------------------------------------------------

interface Harness {
    relay: ModelRelayService
    clock: { now: number }
    connect: (machineId: string) => FakeSocket
    disconnect: (socket: FakeSocket, code?: number, reason?: string) => void
    token: (sessionId: string, machine: string, gateways: Array<[string, RelayAgent]>) => string
}

const dirs: string[] = []
const relays: ModelRelayService[] = []
const live = new Set<FakeSocket>()

function make(options: {
    dataDir?: string
    maxCallMs?: number
    tokenIdleMs?: number
    drainTimeoutMs?: number
    reconnectWaitMs?: number
    maxHolderWaiters?: number
    pingMs?: number
    pongTimeoutMs?: number
    ackTimeoutMs?: number
    ttfbTimeoutMs?: number
    dataIdleTimeoutMs?: number
    streamHighWaterMarkBytes?: number
    maxWsBufferedBytes?: number
    bodyBatchChunks?: number
    isKnownMachine?: (machineId: string) => boolean
    isMachineOnline?: (machineId: string) => boolean
    machineName?: (machineId: string) => string | null
    notify?: (message: string) => void | Promise<void>
} = {}): Harness {
    const clock = { now: 1_000_000 }
    const relay = new ModelRelayService({
        now: () => clock.now,
        ...(options.dataDir === undefined ? {} : { dataDir: options.dataDir }),
        ...(options.maxCallMs === undefined ? {} : { maxCallMs: options.maxCallMs }),
        ...(options.tokenIdleMs === undefined ? {} : { tokenIdleMs: options.tokenIdleMs }),
        ...(options.drainTimeoutMs === undefined ? {} : { drainTimeoutMs: options.drainTimeoutMs }),
        ...(options.reconnectWaitMs === undefined ? {} : { reconnectWaitMs: options.reconnectWaitMs }),
        ...(options.maxHolderWaiters === undefined ? {} : { maxHolderWaiters: options.maxHolderWaiters }),
        ...(options.pingMs === undefined ? {} : { pingMs: options.pingMs }),
        ...(options.pongTimeoutMs === undefined ? {} : { pongTimeoutMs: options.pongTimeoutMs }),
        ...(options.ackTimeoutMs === undefined ? {} : { ackTimeoutMs: options.ackTimeoutMs }),
        ...(options.ttfbTimeoutMs === undefined ? {} : { ttfbTimeoutMs: options.ttfbTimeoutMs }),
        ...(options.dataIdleTimeoutMs === undefined ? {} : { dataIdleTimeoutMs: options.dataIdleTimeoutMs }),
        ...(options.streamHighWaterMarkBytes === undefined ? {} : { streamHighWaterMarkBytes: options.streamHighWaterMarkBytes }),
        ...(options.maxWsBufferedBytes === undefined ? {} : { maxWsBufferedBytes: options.maxWsBufferedBytes }),
        ...(options.bodyBatchChunks === undefined ? {} : { bodyBatchChunks: options.bodyBatchChunks }),
        ...(options.isKnownMachine === undefined ? {} : { isKnownMachine: options.isKnownMachine }),
        ...(options.isMachineOnline === undefined ? {} : { isMachineOnline: options.isMachineOnline }),
        ...(options.machineName === undefined ? {} : { machineName: options.machineName }),
        ...(options.notify === undefined ? {} : { notify: options.notify }),
    })
    relay.setCatalog(catalog())
    relays.push(relay)
    return {
        relay,
        clock,
        connect: (machineId) => {
            const socket = fakeSocket(machineId)
            live.add(socket)
            relay.onOpen(asSocket(socket))
            return socket
        },
        disconnect: (socket, code = 1000, reason = '') => {
            live.delete(socket)
            relay.onClose(asSocket(socket), code, reason)
        },
        token: (sessionId, machine, gateways) => relay.tokenFor({ sessionId, machine, gateways: gateways.map(([sourceId, agent]) => ({ sourceId, agent })) }),
    }
}

const dataDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'berry-model-relay-'))
    dirs.push(dir)
    return dir
}

/** A call to the entry, as a session's proxy makes it: the session token where the gateway's key would be. */
function request(token: string | undefined, agent: RelayAgent, sourceId: string, rest: string, options: { body?: string | Uint8Array | ReadableStream<Uint8Array>; place?: 'bearer' | 'x-api-key' | 'x-goog-api-key'; headers?: Record<string, string>; signal?: AbortSignal } = {}): Request {
    const place = options.place ?? 'bearer'
    const headers: Record<string, string> = { ...(options.headers ?? {}) }
    if (token !== undefined) {
        if (place === 'bearer') headers.authorization = `Bearer ${token}`
        else headers[place] = token
    }
    return new Request(`https://hub.example.com/cli/model-call/${agent}/${sourceId}${rest}`, {
        method: 'POST',
        headers,
        ...(options.body === undefined ? {} : { body: options.body }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
}

const call = (h: Harness, req: Request, agent: RelayAgent, sourceId: string, rest: string, client: { address: string | null } = { address: null }): Promise<Response> => h.relay.call(req, agent, sourceId, rest, client)
/** The status of an answer, which is then dropped (an open stream is not left lying around). */
const statusOf = async (response: Response): Promise<number> => {
    const status = response.status
    if (response.body) await response.body.cancel()
    return status
}
const refusal = async (response: Response): Promise<{ status: number; body: { type: string; error: { type: string; message: string; reasonCode?: string } } }> => ({ status: response.status, body: await response.json() as { type: string; error: { type: string; message: string; reasonCode?: string } } })
const rows = (h: Harness): ModelCallAuditRow[] => h.relay.recentCalls()
const brief = (row: ModelCallAuditRow) => ({ sessionId: row.sessionId, caller: row.caller, provider: row.provider, gateway: row.gateway, model: row.model, end: row.end, reason: row.reason, reasonCode: row.reasonCode ?? null, bytesIn: row.bytesIn, bytesOut: row.bytesOut })
/** What a row says of why: the hub's sentence and, for the settings page to put in its own words, a code; and what the gateway answered. */
const why = (row: ModelCallAuditRow) => ({ end: row.end, reason: row.reason, reasonCode: row.reasonCode ?? null, status: row.status ?? null })
const MESSAGES = '/v1/messages'
const BODY = '{"model":"qwen4-max"}'

// ---------------------------------------------------------------------------
// What the hub arms while a call is made
// ---------------------------------------------------------------------------

type Timer = ReturnType<typeof setInterval>
/** An interval or a timeout the hub set: which, with what delay, and whether it cleared it since. */
interface Armed { kind: 'interval' | 'timeout'; ms: number; cleared: boolean }
interface Watch {
    /** Every interval and timeout set since the watch began, in order. */
    made: () => Armed[]
    /** The timers are the hub's own again: nothing more is recorded, what was recorded stays. */
    restore: () => void
    /** Clears what was made and still stands, so that a test leaves no timer of its own behind. */
    dispose: () => void
}

/**
 * What the hub arms with `setInterval` and `setTimeout` until `restore`: every timer it sets, with its
 * delay. Begun around a call alone, it counts the call's timers and not what a runner's socket has of its own (its ping).
 */
function watchTimers(): Watch {
    const made = new Map<Timer, { kind: 'interval' | 'timeout'; ms: number }>()
    const cleared = new Set<Timer>()
    const real = { setInterval, setTimeout, clearInterval, clearTimeout }
    const intervalSpy = spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void, ms?: number) => {
        const timer = real.setInterval(fn, ms)
        made.set(timer, { kind: 'interval', ms: ms ?? 0 })
        return timer
    }) as typeof setInterval)
    const timeoutSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
        const timer = real.setTimeout(fn, ms)
        made.set(timer, { kind: 'timeout', ms: ms ?? 0 })
        return timer
    }) as typeof setTimeout)
    const unIntervalSpy = spyOn(globalThis, 'clearInterval').mockImplementation(((timer: Timer) => { cleared.add(timer); real.clearInterval(timer) }) as typeof clearInterval)
    const unTimeoutSpy = spyOn(globalThis, 'clearTimeout').mockImplementation(((timer: Timer) => { cleared.add(timer); real.clearTimeout(timer) }) as typeof clearTimeout)
    return {
        made: () => [...made].map(([timer, what]) => ({ ...what, cleared: cleared.has(timer) })),
        restore: () => { intervalSpy.mockRestore(); timeoutSpy.mockRestore(); unIntervalSpy.mockRestore(); unTimeoutSpy.mockRestore() },
        dispose: () => { for (const timer of made.keys()) { real.clearInterval(timer); real.clearTimeout(timer) } },
    }
}

/**
 * What the hub goes on listening for on the session's request signal from here on: one entry per listener
 * it adds to that signal.
 */
function earsOn(signal: AbortSignal): string[] {
    const heard: string[] = []
    const add = signal.addEventListener.bind(signal) as (type: string, listener: unknown, options?: unknown) => void
    Object.defineProperty(signal, 'addEventListener', {
        value: (type: string, listener: unknown, options?: unknown) => { heard.push(type); add(type, listener, options) },
    })
    return heard
}

afterEach(async () => {
    for (const socket of live) {
        for (const relay of relays) relay.onClose(asSocket(socket), 1000, 'test over')
    }
    live.clear()
    for (const relay of relays.splice(0)) await relay.close()
    while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

describe('the relay: what it knows from the catalog, and the tokens it gives', () => {
    it('builds a gateway per agent from the catalog, with the machines that hold its key, and tells each holder of a token only the gateways it holds', async () => {
        const h = make()
        const home = h.connect('m-home')
        const work = h.connect('m-work')
        const dsBox = h.connect('m-ds')
        const token = h.token('s1', 'm-nowhere', [[HOME, 'claude'], [WORK, 'claude'], [WORK, 'dsh'], [DS, 'dsh'], [HOME, 'dsh']])
        const expectedHash = sha(token)
        // Every connected holder is told the token's hash and the gateways it holds a key for, with the protocol each agent speaks there.
        expect(said(home)).toEqual([{ t: 'register', session: 's1', tokenHash: expectedHash, sources: [
            { id: HOME, agent: 'claude', protocol: 'anthropic-messages', gatewayBase: 'https://home.example.com' },
            { id: HOME, agent: 'dsh', protocol: 'anthropic-messages', gatewayBase: 'https://home.example.com' },
        ] }])
        expect(said(work)).toEqual([{ t: 'register', session: 's1', tokenHash: expectedHash, sources: [
            { id: WORK, agent: 'claude', protocol: 'anthropic-messages', gatewayBase: 'https://work.example.com/api' },
        ] }])
        // dsh reaches the company gateway with the openai-responses protocol, through the machine whose route was filed under it.
        expect(said(dsBox)).toEqual([{ t: 'register', session: 's1', tokenHash: expectedHash, sources: [
            { id: WORK, agent: 'dsh', protocol: 'openai-responses', gatewayBase: 'https://work.example.com/api' },
            { id: DS, agent: 'dsh', protocol: 'google-generative-ai', gatewayBase: 'https://api.deepseek.com/anthropic' },
        ] }])
        // The token itself goes nowhere near a runner: only its hash.
        for (const socket of [home, work, dsBox]) expect(JSON.stringify(socket.sent)).not.toContain(token)
        expect(token.length).toBeGreaterThanOrEqual(16)

        // Without a catalog there are no gateways: a call, though its token is in order, names one that does not exist.
        h.relay.setCatalog(null)
        expect(await statusOf(await call(h, request(token, 'claude', WORK, MESSAGES), 'claude', WORK, MESSAGES))).toBe(404)
        // Told again, it knows them again.
        h.relay.setCatalog(catalog())
        expect(await statusOf(await call(h, request(token, 'claude', WORK, MESSAGES), 'claude', WORK, MESSAGES))).toBe(200)
    })

    it('gives a session one token per set of gateways, and keeps it while it covers them and the session is not idle; a wider set gets a new one and the old ones stay good', async () => {
        const h = make({ tokenIdleMs: 60_000 })
        const home = h.connect('m-home')
        const work = h.connect('m-work')
        const first = h.token('s1', 'm-home', [[HOME, 'claude']])
        expect(first).toMatch(/^[A-Za-z0-9_-]{32}$/)
        // Asked again for the same gateways: the same token, and the holders hear of it again (a runner that reconnected knows none).
        h.clock.now += 30_000
        expect(h.token('s1', 'm-home', [[HOME, 'claude']])).toBe(first)
        expect(said(home).map((frame) => frame.t)).toEqual(['register', 'register'])
        expect(said(work)).toEqual([])
        // Another gateway added: a new token, good for both; the first stays good for what it was given, and for nothing else.
        const both = h.token('s1', 'm-home', [[HOME, 'claude'], [WORK, 'claude']])
        expect(both).not.toBe(first)
        expect(said(work)).toEqual([{ t: 'register', session: 's1', tokenHash: sha(both), sources: [expect.objectContaining({ id: WORK, agent: 'claude' })] }])
        expect((await refusal(await call(h, request(first, 'claude', WORK, MESSAGES), 'claude', WORK, MESSAGES))).status).toBe(403)
        expect(await statusOf(await call(h, request(first, 'claude', HOME, MESSAGES), 'claude', HOME, MESSAGES))).toBe(200)
        expect(await statusOf(await call(h, request(both, 'claude', WORK, MESSAGES), 'claude', WORK, MESSAGES))).toBe(200)
        // A subset is covered too: no new token.
        expect(h.token('s1', 'm-home', [[HOME, 'claude']])).toBe(both)
        // A session used just now is not idle: a touch keeps its token past the idle time.
        h.clock.now += 50_000
        h.relay.touch('s1')
        h.clock.now += 50_000
        expect(h.token('s1', 'm-home', [[HOME, 'claude'], [WORK, 'claude']])).toBe(both)
    })

    it('gives a session that was idle a new token, and that token works', async () => {
        const h = make({ tokenIdleMs: 60_000 })
        h.connect('m-work')
        const first = h.token('s1', 'm-home', [[WORK, 'claude']])
        h.clock.now += 60_000
        const second = h.token('s1', 'm-home', [[WORK, 'claude']])
        expect(second).not.toBe(first)
        expect(await statusOf(await call(h, request(second, 'claude', WORK, MESSAGES), 'claude', WORK, MESSAGES))).toBe(200)
    })

    it('keeps at most eight tokens per session: the oldest is withdrawn, and every runner is told its hash', async () => {
        const h = make({ tokenIdleMs: 60_000 })
        const home = h.connect('m-home')
        const work = h.connect('m-work')
        // Each ask for a set the latest token does not cover mints one.
        const tokens: string[] = []
        for (let index = 0; index < 9; index += 1) tokens.push(h.token('s1', 'm-home', [index % 2 === 0 ? [HOME, 'claude'] : [WORK, 'claude']]))
        expect(new Set(tokens).size).toBe(9)
        // The first of the nine is gone; the runners hold its hash no more.
        const revokes = said(home).filter((frame) => frame.t === 'revoke')
        expect(revokes).toEqual([{ t: 'revoke', session: 's1', tokenHash: sha(tokens[0]!) }])
        expect(said(work).filter((frame) => frame.t === 'revoke')).toEqual(revokes)
        expect((await refusal(await call(h, request(tokens[0]!, 'claude', HOME, MESSAGES), 'claude', HOME, MESSAGES))).status).toBe(401)
        expect(await statusOf(await call(h, request(tokens[1]!, 'claude', WORK, MESSAGES), 'claude', WORK, MESSAGES))).toBe(200)
        expect(await statusOf(await call(h, request(tokens[8]!, 'claude', HOME, MESSAGES), 'claude', HOME, MESSAGES))).toBe(200)
        // The session is one of the hub's still: ending it withdraws the rest.
        expect(h.relay.revokeSession('s1')).toBe(true)
    })

    it('keeps the token a live process is still using when the session mints past eight: last use decides, not age', async () => {
        const h = make({ tokenIdleMs: 60_000 })
        h.connect('m-home')
        // The oldest token is the one a long-lived dsh process keeps calling with (2026-12-21: a session minted 33
        // tokens over three days and the cap withdrew the one in use — every call answered 401 `not a token of any
        // live session` until the session was re-planned).
        const live = h.token('s1', 'm-home', [[HOME, 'claude']])
        for (let index = 0; index < 8; index += 1) {
            h.clock.now += 1_000
            h.token('s1', 'm-home', [[index % 2 === 0 ? HOME : WORK, 'claude']])
            if (index < 7) {
                // A call with the live token every round: it is in use, so it must survive the cap.
                expect(await statusOf(await call(h, request(live, 'claude', HOME, MESSAGES), 'claude', HOME, MESSAGES))).toBe(200)
            }
        }
        expect(await statusOf(await call(h, request(live, 'claude', HOME, MESSAGES), 'claude', HOME, MESSAGES))).toBe(200)
    })

    it('a session that asks for another set of gateways is given a new token at once, registered with the holders; the one put out for it (the oldest past eight) is refused at once, the runners told before it is asked', async () => {
        const h = make({ tokenIdleMs: 60_000 })
        const home = h.connect('m-home')
        const work = h.connect('m-work')
        // Each ask is for a set the latest token does not cover, so each mints one.
        const ask = (index: number): string => h.token('s1', 'm-home', [[index % 2 === 0 ? HOME : WORK, 'claude']])
        const tokens = Array.from({ length: 8 }, (_, index) => ask(index))
        expect(new Set(tokens).size).toBe(8)
        // The ninth ask puts the first token out; the ninth works the moment it is given, for its own gateway.
        const ninth = ask(8)
        expect(ninth).not.toBe(tokens[7])
        for (const socket of [home, work]) expect(said(socket).filter((frame) => frame.t === 'revoke')).toEqual([{ t: 'revoke', session: 's1', tokenHash: sha(tokens[0]!) }])
        expect(said(home).filter((frame) => frame.t === 'register').at(-1)).toMatchObject({ session: 's1', tokenHash: sha(ninth) })
        const callWith = (token: string, index: number) => call(h, request(token, 'claude', index % 2 === 0 ? HOME : WORK, MESSAGES, { body: BODY }), 'claude', index % 2 === 0 ? HOME : WORK, MESSAGES)
        expect((await callWith(ninth, 8)).status).toBe(200)
        expect((await refusal(await callWith(tokens[0]!, 0))).status).toBe(401)
        // The seven between are still the session's, each for what it was given.
        for (const [index, token] of tokens.slice(1).entries()) expect((await callWith(token, index + 1)).status).toBe(200)
        // Asked again for what the newest covers: no new token.
        expect(ask(8)).toBe(ninth)
    })

    it('ends a session\'s tokens with the session: refused from then on, here and on the runners', async () => {
        const h = make()
        const home = h.connect('m-home')
        h.connect('m-work')
        const token = h.token('s1', 'm-home', [[HOME, 'claude']])
        h.token('s2', 'm-home', [[HOME, 'claude']])
        expect(h.relay.revokeSession('s1')).toBe(true)
        expect(said(home).filter((frame) => frame.t === 'revoke')).toEqual([{ t: 'revoke', session: 's1' }])
        expect(await refusal(await call(h, request(token, 'claude', HOME, MESSAGES), 'claude', HOME, MESSAGES))).toEqual({ status: 401, body: { type: 'error', error: { type: 'authentication_error', message: 'not a token of any live session' } } })
        // The refusal names no session: it is counted, not kept.
        expect(rows(h).map((row) => row.reason)).not.toContain('not a token of any live session')
        expect(h.relay.refusedWithoutToken()).toEqual({ total: 1, lastHour: 1, byReason: { 'token-unknown': 1 } })
        // The other session's token is untouched; an unknown session is no session.
        expect(h.relay.revokeSession('s-unknown')).toBe(false)
        expect(h.relay.revokeSession('s2')).toBe(true)
        expect(h.relay.revokeSession('s2')).toBe(false)
    })

    it('drops the tokens of sessions nobody used for long enough, and only those', async () => {
        const h = make({ tokenIdleMs: 60_000 })
        const home = h.connect('m-home')
        const idle = h.token('idle', 'm-home', [[HOME, 'claude']])
        h.token('busy', 'm-home', [[HOME, 'claude']])
        h.clock.now += 30_000
        h.relay.touch('busy')
        h.clock.now += 29_999
        h.relay.sweep()
        expect(said(home).filter((frame) => frame.t === 'revoke')).toEqual([])
        // One millisecond more is the idle time exactly, and that is enough.
        h.clock.now += 1
        h.relay.sweep()
        expect(said(home).filter((frame) => frame.t === 'revoke')).toEqual([{ t: 'revoke', session: 'idle' }])
        expect((await refusal(await call(h, request(idle, 'claude', HOME, MESSAGES), 'claude', HOME, MESSAGES))).status).toBe(401)
        expect(h.relay.revokeSession('idle')).toBe(false)
        expect(h.relay.revokeSession('busy')).toBe(true)
    })

    it('tells a runner that connects (or comes back) of every token of every session again, and closes an older connection of the same runner', () => {
        const h = make()
        const token = h.token('s1', 'm-home', [[HOME, 'claude'], [WORK, 'claude']])
        const home = h.connect('m-home')
        expect(said(home)).toEqual([{ t: 'register', session: 's1', tokenHash: sha(token), sources: [expect.objectContaining({ id: HOME, agent: 'claude' })] }])
        // A runner that holds nothing is told nothing.
        expect(said(h.connect('m-none'))).toEqual([])
        // The same runner connects again: the older connection is closed, the new one knows every token.
        const again = h.connect('m-home')
        expect(home.closed).toEqual({ code: 4001, reason: 'replaced by a newer connection of the same runner' })
        expect(said(again)).toEqual([{ t: 'register', session: 's1', tokenHash: sha(token), sources: [expect.objectContaining({ id: HOME, agent: 'claude' })] }])
        // The replaced connection closing is not the runner going away: the new one is the runner's.
        h.disconnect(home, 4001, 'replaced by a newer connection of the same runner')
        expect(said(again).filter((frame) => frame.t === 'revoke')).toEqual([])
    })

    it('a runner whose relay socket is open before the hub has its catalog is told every token the moment the catalog is there', async () => {
        // The hub comes up with the relay first; the catalog is read a moment later, and a runner's relay socket often gets back before that.
        const h = make()
        h.relay.setCatalog(null)
        const work = h.connect('m-work')
        const token = h.token('s1', 'm-home', [[WORK, 'claude']])
        // Nothing to tell it: no gateway is known yet, so no holder of any key is either.
        expect(said(work)).toEqual([])
        // The catalog arrives: every token of every session is registered again, wherever its keys are held.
        h.relay.setCatalog(catalog())
        expect(said(work)).toEqual([{ t: 'register', session: 's1', tokenHash: sha(token), sources: [expect.objectContaining({ id: WORK, agent: 'claude' })] }])
        expect(said(h.connect('m-none'))).toEqual([])
        // So a call of a session that was opened before the hub restarted goes through at once.
        expect(await statusOf(await call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES))).toBe(200)
        // And told again (a catalog change), the runner is not told twice of what it holds: one registration per token and holder.
        h.relay.setCatalog(catalog())
        expect(said(work).filter((frame) => frame.t === 'register')).toHaveLength(2)
    })

    it('keeps the hashes of session tokens in a file the hub restarts on, and never a token', async () => {
        const dir = dataDir()
        const file = join(dir, 'model-relay-tokens.json')
        const first = make({ dataDir: dir, tokenIdleMs: 60_000 })
        first.connect('m-work')
        const token = first.token('s1', 'm-home', [[WORK, 'claude'], [DS, 'dsh']])
        await first.relay.flush()
        expect(existsSync(file)).toBe(true)
        expect(statSync(file).mode & 0o777).toBe(0o600)
        expect(existsSync(`${file}.tmp`)).toBe(false)
        const stored = JSON.parse(readFileSync(file, 'utf8')) as { version: number; sessions: Array<{ id: string; machine: string; lastUsedAt: number; tokens: Array<{ hash: string; gateways: string[]; issuedAt: number }> }> }
        expect(stored).toEqual({ version: 1, sessions: [{ id: 's1', machine: 'm-home', lastUsedAt: first.clock.now, tokens: [{ hash: sha(token), gateways: [`claude:${WORK}`, `dsh:${DS}`], issuedAt: first.clock.now }] }] })
        expect(readFileSync(file, 'utf8')).not.toContain(token)
        expect(statSync(dir).mode & 0o777).toBe(0o700)

        // The hub restarts: a new relay on the same directory accepts the token, for the gateways it was given and no other.
        const restarted = make({ dataDir: dir, tokenIdleMs: 60_000 })
        restarted.clock.now = first.clock.now
        restarted.connect('m-work')
        restarted.connect('m-ds')
        expect(await statusOf(await call(restarted, request(token, 'claude', WORK, MESSAGES), 'claude', WORK, MESSAGES))).toBe(200)
        expect(await statusOf(await call(restarted, request(token, 'dsh', DS, '/v1beta/models/x:generateContent'), 'dsh', DS, '/v1beta/models/x:generateContent'))).toBe(200)
        expect((await refusal(await call(restarted, request(token, 'claude', HOME, MESSAGES), 'claude', HOME, MESSAGES))).status).toBe(403)
        // And it is still the session's to end.
        expect(restarted.relay.revokeSession('s1')).toBe(true)
        await restarted.relay.flush()
        expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ version: 1, sessions: [] })
        expect(restarted.relay.revokeSession('s1')).toBe(false)
    })

    it('keeps each token\'s last use across a restart: after reload the eviction order is still by use, not by issue', async () => {
        const dir = dataDir()
        const first = make({ dataDir: dir, tokenIdleMs: 60_000 })
        first.connect('m-home')
        first.connect('m-work')
        // The long-lived process's token: issued first, used — that use is what must survive the restart.
        const live = first.token('s1', 'm-home', [[HOME, 'claude']])
        first.clock.now += 10
        expect(await statusOf(await call(first, request(live, 'claude', HOME, MESSAGES), 'claude', HOME, MESSAGES))).toBe(200)
        // Seven more tokens minted for other gateway sets, never used.
        for (let index = 0; index < 7; index += 1) {
            first.clock.now += 1
            first.token('s1', 'm-home', [[index % 2 === 0 ? WORK : HOME, index % 2 === 0 ? 'claude' : 'dsh']])
        }
        await first.relay.flush()

        const restarted = make({ dataDir: dir, tokenIdleMs: 60_000 })
        restarted.clock.now = first.clock.now + 5
        restarted.connect('m-home')
        restarted.connect('m-work')
        // The ninth minted after the restart evicts the least recently used token — the unused ones, not the live one.
        restarted.token('s1', 'm-home', [[WORK, 'claude']])
        expect(await statusOf(await call(restarted, request(live, 'claude', HOME, MESSAGES), 'claude', HOME, MESSAGES))).toBe(200)
    })

    it('protects a token with a call in flight from being evicted by concurrent mints', async () => {
        const h = make({ tokenIdleMs: 60_000 })
        h.connect('m-home')
        const live = h.token('s1', 'm-home', [[HOME, 'claude']])
        // A call is accepted and is waiting for its body / holder (no further awaits in the test: mint right after).
        h.clock.now += 1
        const pending = call(h, request(live, 'claude', HOME, MESSAGES), 'claude', HOME, MESSAGES)
        for (let index = 0; index < 8; index += 1) {
            h.clock.now += 1
            h.token('s1', 'm-home', [[index % 2 === 0 ? WORK : HOME, index % 2 === 0 ? 'claude' : 'dsh']])
        }
        expect(await statusOf(await pending)).toBe(200)
    })

    it('skips rewriting the token file when sweep drops zero sessions (OPT-24d)', async () => {
        const dir = dataDir()
        const file = join(dir, 'model-relay-tokens.json')
        const h = make({ dataDir: dir, tokenIdleMs: 60_000 })
        h.token('active', 'm-home', [[HOME, 'claude']])
        await h.relay.flush()
        expect(existsSync(file)).toBe(true)

        // Remove the file so any unexpected rewrite during a 0-drop sweep becomes observable.
        rmSync(file)
        expect(existsSync(file)).toBe(false)

        h.clock.now += 10_000
        h.relay.sweep()
        await h.relay.flush()
        expect(existsSync(file)).toBe(false)

        // Once the session actually expires, sweep revokes it and schedules a write.
        h.clock.now += 60_000
        h.relay.sweep()
        await h.relay.flush()
        expect(existsSync(file)).toBe(true)
        expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ version: 1, sessions: [] })
    })

    it('answers a runner that wants to open its relay socket: only with the hub\'s own token, and only for a machine of this hub', async () => {
        const h = make({ isKnownMachine: (machineId) => machineId === 'm-home' })
        const upgraded: unknown[] = []
        const server = { upgrade: (_req: Request, options: unknown) => { upgraded.push(options); return true } }
        const url = (machineId: string) => new URL(`https://hub.example.com/api/runner-relay?machineId=${machineId}`)
        const get = (address: URL, headers: Record<string, string>) => new Request(address.href, { headers })
        // Without the hub's token, nothing is asked of the configuration or of the hub's machines.
        expect(h.relay.upgrade(get(url('m-home'), {}), server, url('m-home'))?.status).toBe(401)
        expect(upgraded).toEqual([])

        const previousHome = process.env.BERRY_HOME
        process.env.BERRY_HOME = dataDir()
        try {
            const configuration = await createConfiguration()
            expect(h.relay.upgrade(get(url('m-home'), { authorization: 'Bearer not-the-hub-token' }), server, url('m-home'))?.status).toBe(401)
            // With the hub's token: a machine the hub does not know is refused, so is an id that cannot be one; one it knows is upgraded, marked as a relay socket.
            const asRunner = { authorization: `Bearer ${configuration.cliApiToken}` }
            expect(h.relay.upgrade(get(url('m-other'), asRunner), server, url('m-other'))?.status).toBe(403)
            expect(h.relay.upgrade(get(url('bad%20id!'), asRunner), server, url('bad%20id!'))?.status).toBe(403)
            expect(h.relay.upgrade(get(url('m-home'), asRunner), server, url('m-home'))).toBeUndefined()
            expect(upgraded).toEqual([{ data: { machineId: 'm-home', relay: true } }])
        } finally {
            _resetConfigurationForTests()
            if (previousHome === undefined) delete process.env.BERRY_HOME
            else process.env.BERRY_HOME = previousHome
        }
    })
})

describe('the entry a session calls', () => {
    it('refuses — no token, an unknown one, an idle one, a gateway not given, a gateway unknown, no holder online, a body too large — and writes each refusal down that names a session; the others are counted', async () => {
        const h = make({ tokenIdleMs: 60_000 })
        const work = h.connect('m-work')
        const token = h.token('s1', 'm-home', [[WORK, 'claude']])
        const idleToken = h.token('s2', 'm-home', [[WORK, 'claude']])
        h.clock.now += 60_000
        // The first session was used meanwhile (a prompt reached it); the second was not.
        h.relay.touch('s1')
        const unknown = 'not-a-token-anyone-was-given'

        expect(await refusal(await call(h, request(undefined, 'claude', WORK, MESSAGES), 'claude', WORK, MESSAGES))).toEqual({ status: 401, body: { type: 'error', error: { type: 'authentication_error', message: 'no session token' } } })
        // A token nobody was given, wherever it is put; a missing one beats an unknown gateway.
        expect(await refusal(await call(h, request(unknown, 'claude', WORK, MESSAGES, { place: 'x-api-key' }), 'claude', WORK, MESSAGES))).toEqual({ status: 401, body: { type: 'error', error: { type: 'authentication_error', message: 'not a token of any live session' } } })
        expect((await refusal(await call(h, request(undefined, 'claude', 'src_zzzzzzzz', MESSAGES), 'claude', 'src_zzzzzzzz', MESSAGES))).status).toBe(401)
        // A token of a session idle for too long: refused, and the session's tokens are gone for good.
        expect(await refusal(await call(h, request(idleToken, 'claude', WORK, MESSAGES), 'claude', WORK, MESSAGES))).toEqual({ status: 401, body: { type: 'error', error: { type: 'authentication_error', message: 'the session token expired' } } })
        expect(said(work).filter((frame) => frame.t === 'revoke')).toEqual([{ t: 'revoke', session: 's2' }])
        // A gateway the token was not given; an id that is no gateway at all is answered the same, as it is not one the token was given.
        expect(await refusal(await call(h, request(token, 'dsh', WORK, MESSAGES), 'dsh', WORK, MESSAGES))).toEqual({ status: 403, body: { type: 'error', error: { type: 'api_error', message: 'this session was not given this gateway' } } })
        expect(await refusal(await call(h, request(token, 'claude', 'src_zzzzzzzz', MESSAGES), 'claude', 'src_zzzzzzzz', MESSAGES))).toEqual({ status: 403, body: { type: 'error', error: { type: 'api_error', message: 'this session was not given this gateway' } } })
        // A gateway the token was given that the catalog no longer has.
        const whole = catalog()
        h.relay.setCatalog({ ...whole, sources: whole.sources.filter((source) => source.id !== WORK) })
        expect(await refusal(await call(h, request(token, 'claude', WORK, MESSAGES), 'claude', WORK, MESSAGES))).toEqual({ status: 404, body: { type: 'error', error: { type: 'api_error', message: 'no such gateway' } } })
        h.relay.setCatalog(whole)
        // A gateway whose holder is not connected (the session's token now covers the home gateway too).
        const wider = h.token('s1', 'm-home', [[WORK, 'claude'], [HOME, 'claude']])
        expect(await refusal(await call(h, request(wider, 'claude', HOME, MESSAGES), 'claude', HOME, MESSAGES))).toEqual({ status: 503, body: { type: 'error', error: { type: 'api_error', message: "no machine holding this gateway's key is connected to the hub right now" } } })
        // A body too large: said from its real size (and from the declared length before it is read).
        const tooBig = new Uint8Array(MODEL_RELAY_MAX_BODY_BYTES + 1)
        expect((await refusal(await call(h, request(token, 'claude', WORK, MESSAGES, { body: tooBig }), 'claude', WORK, MESSAGES))).status).toBe(413)
        expect((await refusal(await call(h, request(token, 'claude', WORK, MESSAGES, { body: '{}', headers: { 'content-length': String(MODEL_RELAY_MAX_BODY_BYTES + 1) } }), 'claude', WORK, MESSAGES))).status).toBe(413)
        // Nothing reached the holder: no call was opened for any of these.
        expect(said(work).filter((frame) => frame.t === 'open')).toEqual([])
        expect(sent(work)).toEqual([])

        // Each refusal is one row: the session and its machine when the token said which, never a provider, nothing moved, no time taken.
        expect(rows(h).map(brief)).toEqual([
            { sessionId: 's1', caller: 'm-home', provider: null, gateway: WORK, model: null, end: 'refused', reason: 'the request is larger than the hub takes', reasonCode: 'body-too-large', bytesIn: 0, bytesOut: 0 },
            { sessionId: 's1', caller: 'm-home', provider: null, gateway: WORK, model: null, end: 'refused', reason: 'the request is larger than the hub takes', reasonCode: 'body-too-large', bytesIn: 0, bytesOut: 0 },
            { sessionId: 's1', caller: 'm-home', provider: 'm-home', gateway: HOME, model: null, end: 'refused', reason: "no machine holding this gateway's key is connected to the hub right now", reasonCode: 'holder-not-connected', bytesIn: 0, bytesOut: 0 },
            { sessionId: 's1', caller: 'm-home', provider: null, gateway: WORK, model: null, end: 'refused', reason: 'no such gateway', reasonCode: 'gateway-unknown', bytesIn: 0, bytesOut: 0 },
            { sessionId: 's1', caller: 'm-home', provider: null, gateway: 'src_zzzzzzzz', model: null, end: 'refused', reason: 'this session was not given this gateway', reasonCode: 'gateway-not-given', bytesIn: 0, bytesOut: 0 },
            { sessionId: 's1', caller: 'm-home', provider: null, gateway: WORK, model: null, end: 'refused', reason: 'this session was not given this gateway', reasonCode: 'gateway-not-given', bytesIn: 0, bytesOut: 0 },
            { sessionId: 's2', caller: 'm-home', provider: null, gateway: WORK, model: null, end: 'refused', reason: 'the session token expired', reasonCode: 'token-expired', bytesIn: 0, bytesOut: 0 },
        ])
        expect(rows(h).every((row) => row.end === 'refused' && row.ms === 0 && row.at === h.clock.now)).toBe(true)
        // The three that named no session (no token twice, an unknown one once) are counted instead.
        expect(h.relay.refusedWithoutToken()).toEqual({ total: 3, lastHour: 3, byReason: { 'no-token': 2, 'token-unknown': 1 } })
        expect(JSON.stringify(rows(h))).not.toContain(token)
        expect(JSON.stringify(rows(h))).not.toContain(unknown)
    }, 30_000)

    it('hands an accepted call to a holder of the gateway\'s key, and answers the session with the gateway\'s answer in frames', async () => {
        const h = make({ tokenIdleMs: 60_000 })
        const work = h.connect('m-work')
        const token = h.token('s1', 'm-home', [[WORK, 'claude']])
        const body = JSON.stringify({ model: 'qwen4-max', messages: [{ role: 'user', content: 'hello' }] })
        const rest = '/v1/messages?beta=true'
        const response = await call(h, request(token, 'claude', WORK, rest, { body, headers: { 'content-type': 'application/json', 'x-request-id': 'abc', 'content-length': String(body.length) } }), 'claude', WORK, rest)
        expect(response.status).toBe(200)
        expect(response.headers.get('content-type')).toBe('application/vnd.berry.model-relay')
        expect(response.headers.get('cache-control')).toBe('no-cache')

        // The holder is asked to make the call: with the token's hash, the place the caller kept its key in, the gateway, the path as it was sent, the headers minus the token places and the hop-by-hop ones, and the body's size.
        expect(said(work).filter((frame) => frame.t === 'open')).toEqual([{
            t: 'open',
            id: 1,
            session: 's1',
            tokenHash: sha(token),
            authStyle: 'bearer',
            source: { id: WORK, agent: 'claude', protocol: 'anthropic-messages', gatewayBase: 'https://work.example.com/api' },
            method: 'POST',
            path: '/v1/messages?beta=true',
            headers: { 'content-type': 'application/json', 'x-request-id': 'abc' },
            bodyBytes: body.length,
        }])
        expect(sent(work)).toEqual([binaryFrame(1, body)])
        expect(JSON.stringify(work.sent)).not.toContain(token)

        // The holder's answer: the head, then data, then the end; each a frame for the session.
        h.clock.now += 7
        h.relay.onMessage(asSocket(work), JSON.stringify({ t: 'head', id: 1, status: 200, headers: { 'content-type': 'application/json', 'x-finish': 'stop' } }))
        h.relay.onMessage(asSocket(work), binaryFrame(1, '{"content":[{"type":"text"'))
        h.relay.onMessage(asSocket(work), binaryFrame(1, ',"text":"hi"}]}'))
        h.relay.onMessage(asSocket(work), JSON.stringify({ t: 'end', id: 1 }))
        expect(await readAnswer(response.body!)).toEqual({
            frames: [
                { type: MODEL_RELAY_FRAME.HEAD, payload: { status: 200, headers: { 'content-type': 'application/json', 'x-finish': 'stop' } } },
                { type: MODEL_RELAY_FRAME.DATA, payload: '{"content":[{"type":"text"' },
                { type: MODEL_RELAY_FRAME.DATA, payload: ',"text":"hi"}]}' },
                { type: MODEL_RELAY_FRAME.END, payload: {} },
            ],
            ended: true,
        })
        // One row for the call: who asked, who answered, what for, how much, how long; never the token.
        expect(rows(h).map(brief)).toEqual([{ sessionId: 's1', caller: 'm-home', provider: 'm-work', gateway: WORK, model: 'qwen4-max', end: 'ok', reason: null, reasonCode: null, bytesIn: body.length, bytesOut: 41 }])
        expect(rows(h)[0]).toMatchObject({ ms: 7, at: h.clock.now })
        expect(JSON.stringify(rows(h))).not.toContain(token)
        // Over is over: nothing more is taken for that stream.
        h.relay.onMessage(asSocket(work), JSON.stringify({ t: 'head', id: 1, status: 500 }))
        h.relay.onMessage(asSocket(work), binaryFrame(1, 'late'))
        expect(rows(h)).toHaveLength(1)
    })

    it('a token that names a gateway by an id the catalog has since merged into another still calls it: the catalog\'s id now is looked up, sent to the runner, and written down', async () => {
        const h = make({ tokenIdleMs: 60_000 })
        const work = h.connect('m-work')
        // The catalog as it was when the session was given its token: the company gateway under its first id.
        const FIRST = 'src_oldoldoo'
        const before = catalog()
        h.relay.setCatalog({
            ...before,
            sources: before.sources.map((source) => (source.id === WORK ? { ...source, id: FIRST } : source)),
            machines: { ...before.machines, 'm-work': { ...before.machines['m-work']!, claude: { ...before.machines['m-work']!.claude!, ownSourceId: FIRST } } },
        })
        const token = h.token('s1', 'm-home', [[FIRST, 'claude']])
        expect(said(work).filter((frame) => frame.t === 'register').at(-1)).toMatchObject({ sources: [expect.objectContaining({ id: FIRST })] })
        // The hub is upgraded: two gateways of one address are merged into one, and the first id is kept as a former one of the survivor.
        const after = catalog()
        h.relay.setCatalog({ ...after, sources: after.sources.map((source) => (source.id === WORK ? { ...source, formerIds: [FIRST] } : source)) } as ModelCatalog)
        // The session goes on naming the old id: the call goes through, and the runner is asked with the catalog's id.
        const response = await call(h, request(token, 'claude', FIRST, MESSAGES, { body: BODY }), 'claude', FIRST, MESSAGES)
        expect(response.status).toBe(200)
        const open = said(work).filter((frame) => frame.t === 'open').at(-1)
        expect(open).toMatchObject({ source: { id: WORK, agent: 'claude', gatewayBase: 'https://work.example.com/api' } })
        h.relay.onMessage(asSocket(work), JSON.stringify({ t: 'end', id: open!.id }))
        await readAnswer(response.body!)
        expect(rows(h)[0]).toMatchObject({ gateway: WORK, end: 'ok' })
        // The runner was told of the token for the catalog's gateway, under that id.
        expect(said(work).filter((frame) => frame.t === 'register').at(-1)).toMatchObject({ tokenHash: sha(token), sources: [expect.objectContaining({ id: WORK })] })
        // And a session that names the new id with a token that was given the old one is let through: it is the same gateway.
        expect((await statusOf(await call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES)))).toBe(200)
        // A former id is not a gateway of its own any more: nothing merges into it.
        expect(h.relay.recentCalls(1)[0]).toMatchObject({ gateway: WORK })
    })

    it('an id whose dsh side went to another gateway calls that gateway for dsh — and for Claude Code the gateway that kept its Claude side', async () => {
        const h = make({ tokenIdleMs: 60_000 })
        const work = h.connect('m-work')
        const dsBox = h.connect('m-ds')
        // The catalog as it was when the session was given its token: one gateway, both sides.
        h.relay.setCatalog(catalog())
        const token = h.token('s1', 'm-home', [[WORK, 'dsh'], [WORK, 'claude']])
        // A machine reaches that address through a route of its own now: the dsh side is filed as that route's gateway,
        // which keeps the old id as the one its dsh side had; the old gateway keeps its Claude side.
        const MOVED = 'src_dddddddd'
        const after = catalog()
        const { dsh: _dsh, ...claudeSide } = after.sources.find((source) => source.id === WORK)!
        after.sources = [...after.sources.map((source) => (source.id === WORK ? claudeSide : source)), { id: MOVED, name: 'Work, dsh', baseUrl: 'https://work.example.com/api', discoveredAt: null, dsh: { protocol: 'openai-responses' }, dshFormerIds: [WORK] }]
        after.machines = {
            ...after.machines,
            'm-ds': { ...after.machines['m-ds']!, dsh: { ...after.machines['m-ds']!.dsh!, ownRoutes: [{ routeId: 'deepseek', displayName: 'DeepSeek', sourceId: DS, models: [] }, { routeId: 'work', displayName: 'Work', sourceId: MOVED, models: [] }] } },
        }
        h.relay.setCatalog(after)
        // dsh goes on naming the old id: the call goes through to the gateway that took that side.
        const dshCall = await call(h, request(token, 'dsh', WORK, MESSAGES, { body: BODY }), 'dsh', WORK, MESSAGES)
        expect(dshCall.status).toBe(200)
        // Asked of the machine that holds that gateway's key now (the one that reaches it through its route).
        const open = said(dsBox).filter((frame) => frame.t === 'open').at(-1)
        expect(open).toMatchObject({ source: { id: MOVED, agent: 'dsh', gatewayBase: 'https://work.example.com/api' } })
        h.relay.onMessage(asSocket(dsBox), JSON.stringify({ t: 'end', id: open!.id }))
        await readAnswer(dshCall.body!)
        expect(rows(h)[0]).toMatchObject({ gateway: MOVED, end: 'ok' })
        // Claude Code naming the same id: the gateway that kept its Claude side, as before.
        const claudeCall = await call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES)
        expect(claudeCall.status).toBe(200)
        const claudeOpen = said(work).filter((frame) => frame.t === 'open').at(-1)
        expect(claudeOpen).toMatchObject({ source: { id: WORK, agent: 'claude' } })
        h.relay.onMessage(asSocket(work), JSON.stringify({ t: 'end', id: claudeOpen!.id }))
        await readAnswer(claudeCall.body!)
        // Each runner that holds a key was told of the token under the catalog's id of what it holds.
        expect(said(dsBox).filter((frame) => frame.t === 'register').at(-1)).toMatchObject({ sources: [expect.objectContaining({ id: MOVED })] })
        expect(said(work).filter((frame) => frame.t === 'register').at(-1)).toMatchObject({ sources: [expect.objectContaining({ id: WORK })] })
    })

    it('finds the token wherever the caller\'s protocol keeps its key, and names the model from the body or, for the google protocol, from the path', async () => {
        const h = make({ tokenIdleMs: 60_000 })
        const work = h.connect('m-work')
        const dsBox = h.connect('m-ds')
        const token = h.token('s1', 'm-home', [[WORK, 'claude'], [DS, 'dsh']])
        // x-api-key (OpenAI style) and x-goog-api-key (Gemini style) are the other places the entry takes the session token from.
        expect(await statusOf(await call(h, request(token, 'claude', WORK, MESSAGES, { place: 'x-api-key', body: BODY }), 'claude', WORK, MESSAGES))).toBe(200)
        expect(said(work).filter((frame) => frame.t === 'open').at(-1)).toMatchObject({ authStyle: 'x-api-key' })
        const google = '/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse'
        expect(await statusOf(await call(h, request(token, 'dsh', DS, google, { place: 'x-goog-api-key', body: '{"contents":[]}' }), 'dsh', DS, google))).toBe(200)
        expect(said(dsBox).filter((frame) => frame.t === 'open').at(-1)).toMatchObject({ authStyle: 'x-goog-api-key', source: expect.objectContaining({ protocol: 'google-generative-ai' }), path: google })
        // The model: from the body when it names one; else, for the google protocol, from the path; else none.
        expect(await statusOf(await call(h, request(token, 'dsh', DS, '/v1beta/models/x:generateContent', { body: 'not json' }), 'dsh', DS, '/v1beta/models/x:generateContent'))).toBe(200)
        expect(await statusOf(await call(h, request(token, 'claude', WORK, MESSAGES, { body: 'not json' }), 'claude', WORK, MESSAGES))).toBe(200)
        expect(await statusOf(await call(h, request(token, 'claude', WORK, MESSAGES, { body: '{"input":"hi"}' }), 'claude', WORK, MESSAGES))).toBe(200)
        // Newest first.
        expect(rows(h).map((row) => [row.gateway, row.model, row.end])).toEqual([[WORK, null, 'cancelled'], [WORK, null, 'cancelled'], [DS, 'x', 'cancelled'], [DS, 'gemini-4-neon', 'cancelled'], [WORK, 'qwen4-max', 'cancelled']])
        expect(rows(h).every((row) => row.caller === 'm-home')).toBe(true)
    })

    it('ends the answer with an error frame when the holder reports one, when the holder goes away, and when the catalog is switched off', async () => {
        const h = make({ tokenIdleMs: 60_000 })
        const work = h.connect('m-work')
        const token = h.token('s1', 'm-home', [[WORK, 'claude']])
        // The holder reports an error.
        const failed = await call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES)
        h.relay.onMessage(asSocket(work), JSON.stringify({ t: 'error', id: 1, message: 'upstream refused (401)' }))
        expect(await readAnswer(failed.body!)).toEqual({ frames: [{ type: MODEL_RELAY_FRAME.ERROR, payload: { message: 'upstream refused (401)' } }], ended: true })
        // The holder goes away mid-call.
        const cut = await call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES)
        h.disconnect(work, 1006, '')
        expect(await readAnswer(cut.body!)).toEqual({ frames: [{ type: MODEL_RELAY_FRAME.ERROR, payload: { message: "the machine holding this gateway's key went away" } }], ended: true })
        // From then on there is no holder online.
        expect((await refusal(await call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES))).status).toBe(503)
        // The catalog is switched off while a call is open: the stream is cut, and every token withdrawn.
        h.connect('m-work')
        const open = await call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES)
        expect(h.relay.revokeAll()).toBe(1)
        expect(await readAnswer(open.body!)).toEqual({ frames: [{ type: MODEL_RELAY_FRAME.ERROR, payload: { message: 'the model catalog was switched off' } }], ended: true })
        expect((await refusal(await call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES))).status).toBe(401)
        expect(h.relay.revokeAll()).toBe(0)
        // Newest first.
        expect(rows(h).map((row) => [row.end, row.reason, row.provider])).toEqual([
            ['error', 'the catalog was switched off', 'm-work'],
            ['refused', "no machine holding this gateway's key is connected to the hub right now", 'm-work'],
            ['error', 'runner went away', 'm-work'],
            ['error', 'upstream refused (401)', 'm-work'],
        ])
    })

    it('tells the holder at once when the session cancels, and writes the call down as cancelled', async () => {
        const h = make({ tokenIdleMs: 60_000 })
        const work = h.connect('m-work')
        const token = h.token('s1', 'm-home', [[WORK, 'claude']])
        // The session's proxy drops the answer.
        const dropped = await call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES)
        await dropped.body!.cancel()
        expect(said(work).filter((frame) => frame.t === 'abort')).toEqual([{ t: 'abort', id: 1, reason: 'cancelled by the session' }])
        // The session's request itself is aborted (the user stopped the turn).
        const controller = new AbortController()
        await call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY, signal: controller.signal }), 'claude', WORK, MESSAGES)
        controller.abort()
        expect(said(work).filter((frame) => frame.t === 'abort').at(-1)).toEqual({ t: 'abort', id: 2, reason: 'cancelled by the session' })
        // Newest first; the one cancelled by the request's abort came last.
        expect(rows(h).map((row) => brief(row))).toEqual([
            { sessionId: 's1', caller: 'm-home', provider: 'm-work', gateway: WORK, model: 'qwen4-max', end: 'cancelled', reason: null, reasonCode: 'cancelled', bytesIn: BODY.length, bytesOut: 0 },
            { sessionId: 's1', caller: 'm-home', provider: 'm-work', gateway: WORK, model: 'qwen4-max', end: 'cancelled', reason: null, reasonCode: 'cancelled', bytesIn: BODY.length, bytesOut: 0 },
        ])
        expect(rows(h).every((row) => row.ms === 0)).toBe(true)
    })

    it('cuts a call that runs past the hub\'s time limit: the error frame reaches the session before the answer closes, and the holder is told why', async () => {
        const maxCallMs = 300
        const h = make({ maxCallMs, tokenIdleMs: 60_000 })
        const work = h.connect('m-work')
        const token = h.token('s1', 'm-home', [[WORK, 'claude']])
        const response = await call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES)
        const { frames, ended } = await readAnswer(response.body!, { timeoutMs: 5_000 })
        expect(ended).toBe(true)
        // The keep-alives that may have come before are frames too; the last is the error, and it arrived before the end.
        expect(frames.filter((frame) => frame.type !== MODEL_RELAY_FRAME.KEEP_ALIVE)).toEqual([{ type: MODEL_RELAY_FRAME.ERROR, payload: { message: `the call ran past the hub's limit of ${Math.round(maxCallMs / 1000)} s` } }])
        expect(frames.at(-1)?.type).toBe(MODEL_RELAY_FRAME.ERROR)
        expect(said(work).filter((frame) => frame.t === 'abort')).toEqual([{ t: 'abort', id: 1, reason: `over the hub's limit of ${maxCallMs} ms` }])
        expect(rows(h).map((row) => [row.end, row.reason])).toEqual([['error', `over the hub's limit of ${maxCallMs} ms`]])
    })

    it('says "still here" on a stream that has nothing to deliver yet', async () => {
        const h = make({ tokenIdleMs: 60_000 })
        h.connect('m-work')
        const token = h.token('s1', 'm-home', [[WORK, 'claude']])
        const response = await call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES)
        const { frames, ended } = await readAnswer(response.body!, { until: (seen) => seen.some((frame) => frame.type === MODEL_RELAY_FRAME.KEEP_ALIVE), timeoutMs: MODEL_RELAY_KEEP_ALIVE_MS + 2_000 })
        expect(frames).toEqual([{ type: MODEL_RELAY_FRAME.KEEP_ALIVE, payload: {} }])
        expect(ended).toBe(false)
        await response.body!.cancel()
    }, MODEL_RELAY_KEEP_ALIVE_MS + 10_000)

    it('ignores what a runner says of a stream that is not its own, or that is over, or that carries no stream id', async () => {
        const h = make({ tokenIdleMs: 60_000 })
        const work = h.connect('m-work')
        const other = h.connect('m-ds')
        const token = h.token('s1', 'm-home', [[WORK, 'claude']])
        const response = await call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES)
        // Another runner's socket, an unknown stream id, and a frame too short to carry one: none of it reaches the session.
        h.relay.onMessage(asSocket(other), JSON.stringify({ t: 'head', id: 1, status: 500 }))
        h.relay.onMessage(asSocket(other), JSON.stringify({ t: 'end', id: 1 }))
        h.relay.onMessage(asSocket(work), JSON.stringify({ t: 'head', id: 99, status: 500 }))
        h.relay.onMessage(asSocket(work), new Uint8Array(3))
        h.relay.onMessage(asSocket(work), binaryFrame(99, 'x'))
        h.relay.onMessage(asSocket(work), JSON.stringify({ t: 'head', id: 1, status: 201 }))
        h.relay.onMessage(asSocket(work), JSON.stringify({ t: 'end', id: 1 }))
        expect(await readAnswer(response.body!)).toEqual({ frames: [
            { type: MODEL_RELAY_FRAME.HEAD, payload: { status: 201 } },
            { type: MODEL_RELAY_FRAME.END, payload: {} },
        ], ended: true })
        // Over is over: a late frame for the ended stream is not counted.
        h.relay.onMessage(asSocket(work), binaryFrame(1, 'late'))
        expect(rows(h).map((row) => [row.end, row.bytesOut])).toEqual([['ok', 0]])
    })

    it('drains a replaced runner socket while in-flight streams finish, routes new calls to the new socket, and sends X-Accel-Buffering: no', async () => {
        const h = make({ tokenIdleMs: 60_000, drainTimeoutMs: 5_000 })
        const first = h.connect('m-work')
        const token = h.token('s1', 'm-home', [[WORK, 'claude']])

        // Start stream 1 on the first socket.
        const res1 = await call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES)
        expect(res1.status).toBe(200)
        expect(res1.headers.get('x-accel-buffering')).toBe('no')

        // A newer connection for the same runner arrives while stream 1 is still in flight.
        const second = h.connect('m-work')
        // Previous socket must NOT be killed immediately while draining stream 1.
        expect(first.closed).toBeNull()

        // New calls route to the newer socket.
        const res2 = await call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES)
        expect(res2.status).toBe(200)
        expect(said(second).some((frame) => frame.t === 'open' && frame.id === 2)).toBe(true)

        // Stream 1 finishes normally on the draining socket -> previous socket closes immediately with 4001.
        h.relay.onMessage(asSocket(first), JSON.stringify({ t: 'head', id: 1, status: 200, headers: {} }))
        h.relay.onMessage(asSocket(first), binaryFrame(1, 'hello'))
        h.relay.onMessage(asSocket(first), JSON.stringify({ t: 'end', id: 1 }))
        expect(first.closed).toEqual({ code: 4001, reason: 'replaced by a newer connection of the same runner' })
        expect(await readAnswer(res1.body!)).toEqual({
            frames: [
                { type: MODEL_RELAY_FRAME.HEAD, payload: { status: 200, headers: {} } },
                { type: MODEL_RELAY_FRAME.DATA, payload: 'hello' },
                { type: MODEL_RELAY_FRAME.END, payload: {} },
            ],
            ended: true,
        })

        // Stream 2 finishes independently on the new socket.
        h.relay.onMessage(asSocket(second), JSON.stringify({ t: 'head', id: 2, status: 200, headers: {} }))
        h.relay.onMessage(asSocket(second), JSON.stringify({ t: 'end', id: 2 }))
        expect((await readAnswer(res2.body!)).ended).toBe(true)
        expect(second.closed).toBeNull()
    })

    it('force-closes a draining replaced socket with 4001 once drainTimeoutMs expires', async () => {
        const h = make({ tokenIdleMs: 60_000, drainTimeoutMs: 40 })
        const first = h.connect('m-work')
        const token = h.token('s1', 'm-home', [[WORK, 'claude']])
        const res1 = await call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES)
        expect(res1.status).toBe(200)

        h.connect('m-work')
        expect(first.closed).toBeNull()

        await new Promise((resolve) => setTimeout(resolve, 80))
        expect(first.closed).toEqual({ code: 4001, reason: 'replaced by a newer connection of the same runner' })
        await res1.body!.cancel()
    })

    it('a runner that let go of a socket of its own while a call was under way on it says so on its new socket: the call ends at once, as the holder going away, and the old socket — with nothing left on it — is let go of', async () => {
        const h = make({ tokenIdleMs: 60_000, drainTimeoutMs: 5_000 })
        const first = h.connect('m-work')
        const token = h.token('s1', 'm-home', [[WORK, 'claude']])
        const res = await call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES)
        // The runner opens its socket again: the first one has the call under way, so the hub keeps it for the drain.
        const second = h.connect('m-work')
        expect(first.closed).toBeNull()
        expect(rows(h)).toEqual([])
        // On the new socket the runner says the call of the old one is gone (an id nobody knows, and one that is not a number, are nothing).
        h.relay.onMessage(asSocket(second), JSON.stringify({ t: 'gone', ids: [1, 999, 'x'] }))
        expect(await readAnswer(res.body!)).toEqual({ frames: [{ type: MODEL_RELAY_FRAME.ERROR, payload: { message: "the machine holding this gateway's key went away" } }], ended: true })
        expect(rows(h).map((row) => [row.end, row.reason, row.reasonCode, row.provider])).toEqual([['error', 'runner went away', 'holder-went-away', 'm-work']])
        expect(first.closed).toEqual({ code: 4001, reason: 'replaced by a newer connection of the same runner' })
        expect(second.closed).toBeNull()
    })

    it('what a runner says is gone ends only the calls that were on a socket of its own that is no more — not those on its current socket, nor on another machine\'s', async () => {
        const h = make({ tokenIdleMs: 60_000, drainTimeoutMs: 5_000 })
        const work = h.connect('m-work')
        const home = h.connect('m-home')
        const token = h.token('s1', 'm-home', [[WORK, 'claude'], [HOME, 'claude']])
        const onHome = await call(h, request(token, 'claude', HOME, MESSAGES, { body: BODY }), 'claude', HOME, MESSAGES)
        const onWork = await call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES)
        h.relay.onMessage(asSocket(work), JSON.stringify({ t: 'gone', ids: [1, 2] }))
        expect(rows(h)).toEqual([])
        // Both calls are still their sessions' to end.
        await onHome.body!.cancel()
        await onWork.body!.cancel()
        expect(rows(h).map((row) => [row.provider, row.end])).toEqual([['m-work', 'cancelled'], ['m-home', 'cancelled']])
    })

    it('chunks request bodies larger than 64 KiB into 64 KiB binary frames (OPT-14)', async () => {
        const h = make({ tokenIdleMs: 60_000 })
        const work = h.connect('m-work')
        const token = h.token('s1', 'm-home', [[WORK, 'claude']])
        const largeBody = 'x'.repeat(200 * 1024)
        const res = await call(h, request(token, 'claude', WORK, MESSAGES, { body: largeBody }), 'claude', WORK, MESSAGES)
        expect(res.status).toBe(200)
        const chunks = sent(work)
        expect(chunks).toHaveLength(4)
        expect(chunks.map((c) => c.byteLength - 4)).toEqual([65536, 65536, 65536, 8192])
        const reassembled = chunks.map((c) => new TextDecoder().decode(c.subarray(4))).join('')
        expect(reassembled).toBe(largeBody)
        await res.body!.cancel()
    })

    it('a holder whose socket has too much waiting on it already is not handed a call — 503 before anything is sent; a frame Bun could not queue, or a socket that is gone, ends the call with an error frame and a row and closes the socket (OPT-14)', async () => {
        const h = make({ tokenIdleMs: 60_000, maxWsBufferedBytes: 1024 })
        const work = h.connect('m-work')
        const token = h.token('s1', 'm-home', [[WORK, 'claude']])

        // getBufferedAmount > cap -> 503: refused as what would otherwise be dropped is, and nothing reaches the runner.
        ;(work as unknown as { getBufferedAmount?: () => number }).getBufferedAmount = () => 2048
        const crowded = await call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES)
        expect(await refusal(crowded)).toEqual({ status: 503, body: { type: 'error', error: { type: 'api_error', message: "the machine holding this gateway's key is overloaded" } } })
        expect(said(work).filter((frame) => frame.t === 'open')).toEqual([])
        expect(sent(work)).toEqual([])
        expect(rows(h).map((row) => [row.end, row.reasonCode, row.provider])).toEqual([['refused', 'holder-frame-dropped', 'm-work']])
        ;(work as unknown as { getBufferedAmount?: () => number }).getBufferedAmount = () => 0

        // ws.send returns 0 (Bun dropped the frame): the session's answer has begun, so the call ends with an error frame, is written down, and the socket is closed for the runner to come back.
        work.drop = 'all'
        const resZero = await call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES)
        expect(resZero.status).toBe(200)
        expect((await readAnswer(resZero.body!)).frames.map((frame) => frame.type)).toEqual([MODEL_RELAY_FRAME.ERROR])
        expect(sent(work)).toEqual([])
        expect(work.closed).toEqual({ code: 4002, reason: 'the hub could not get a frame through' })
        expect(rows(h)[0]).toMatchObject({ end: 'error', reason: 'a frame to the holder was dropped', reasonCode: 'holder-frame-dropped', provider: 'm-work' })

        // ws.send throws (the socket is gone): the same.
        const again = h.connect('m-work')
        again.send = (() => { throw new Error('broken pipe') }) as unknown as FakeSocket['send']
        const resThrow = await call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES)
        expect(resThrow.status).toBe(200)
        expect((await readAnswer(resThrow.body!)).frames.map((frame) => frame.type)).toEqual([MODEL_RELAY_FRAME.ERROR])
        expect(again.closed?.code).toBe(4002)
    })

    it('enforces app-level ping/pong watchdog and replies pong to runner ping (OPT-14)', async () => {
        const h = make({ tokenIdleMs: 60_000, pingMs: 25, pongTimeoutMs: 60 })
        const work = h.connect('m-work')
        h.relay.onMessage(asSocket(work), JSON.stringify({ t: 'ping', ts: 42 }))
        expect(said(work)).toContainEqual({ t: 'pong', ts: 42 })

        // Advance logical clock past pongTimeoutMs without receiving any pong -> watchdog closes with 4008.
        h.clock.now += 100
        await new Promise((resolve) => setTimeout(resolve, 60))
        expect(work.closed).toEqual({ code: 4008, reason: 'relay ping timeout' })
    })

    it('enforces tiered ack, ttfb, and dataIdle timeouts independently of keep-alive (OPT-14)', async () => {
        // 1) ACK timeout
        const h1 = make({ tokenIdleMs: 60_000, ackTimeoutMs: 40, ttfbTimeoutMs: 500, dataIdleTimeoutMs: 500 })
        const w1 = h1.connect('m-work')
        const t1 = h1.token('s1', 'm-home', [[WORK, 'claude']])
        const r1 = await call(h1, request(t1, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES)
        const ans1 = await readAnswer(r1.body!, { timeoutMs: 1000 })
        expect(ans1.ended).toBe(true)
        expect(ans1.frames.at(-1)?.type).toBe(MODEL_RELAY_FRAME.ERROR)
        expect(said(w1).some((f) => f.t === 'abort' && f.reason === 'runner ack timeout')).toBe(true)
        expect(rows(h1).map((row) => why(row))).toEqual([{ end: 'error', reason: 'runner ack timeout', reasonCode: 'runner-ack-timeout', status: null }])

        // 2) ACK received cancels ackTimer; TTFB timeout still catches missing HEAD
        const h2 = make({ tokenIdleMs: 60_000, ackTimeoutMs: 30, ttfbTimeoutMs: 80, dataIdleTimeoutMs: 500 })
        const w2 = h2.connect('m-work')
        const t2 = h2.token('s1', 'm-home', [[WORK, 'claude']])
        const r2 = await call(h2, request(t2, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES)
        h2.relay.onMessage(asSocket(w2), JSON.stringify({ t: 'ack', id: 1 }))
        const ans2 = await readAnswer(r2.body!, { timeoutMs: 1000 })
        expect(ans2.ended).toBe(true)
        expect(ans2.frames.at(-1)?.type).toBe(MODEL_RELAY_FRAME.ERROR)
        expect(said(w2).some((f) => f.t === 'abort' && String(f.reason).startsWith('ttfb timeout'))).toBe(true)
        expect(rows(h2).map((row) => why(row))).toEqual([{ end: 'error', reason: 'ttfb timeout (80 ms)', reasonCode: 'gateway-first-byte-timeout', status: null }])

        // 3) HEAD received cancels ttfbTimer; DATA idle timeout catches stalled stream
        const h3 = make({ tokenIdleMs: 60_000, ackTimeoutMs: 30, ttfbTimeoutMs: 80, dataIdleTimeoutMs: 60 })
        const w3 = h3.connect('m-work')
        const t3 = h3.token('s1', 'm-home', [[WORK, 'claude']])
        const r3 = await call(h3, request(t3, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES)
        h3.relay.onMessage(asSocket(w3), JSON.stringify({ t: 'head', id: 1, status: 200, headers: {} }))
        const ans3 = await readAnswer(r3.body!, { timeoutMs: 1000 })
        expect(ans3.ended).toBe(true)
        expect(ans3.frames.at(-1)?.type).toBe(MODEL_RELAY_FRAME.ERROR)
        expect(said(w3).some((f) => f.t === 'abort' && String(f.reason).startsWith('stream idle timeout'))).toBe(true)
        // The gateway's head came, so the row says what it answered.
        expect(rows(h3).map((row) => why(row))).toEqual([{ end: 'error', reason: 'stream idle timeout (60 ms)', reasonCode: 'gateway-stream-idle-timeout', status: 200 }])
    })

    it('aborts slow downstream stream when queued bytes breach streamHighWaterMarkBytes (OPT-14)', async () => {
        const h = make({ tokenIdleMs: 60_000, streamHighWaterMarkBytes: 128 })
        const work = h.connect('m-work')
        const token = h.token('s1', 'm-home', [[WORK, 'claude']])
        const res = await call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES)
        h.relay.onMessage(asSocket(work), JSON.stringify({ t: 'head', id: 1, status: 200, headers: {} }))
        // Push chunks without reading response.body so desiredSize goes below -128.
        h.relay.onMessage(asSocket(work), binaryFrame(1, 'a'.repeat(300)))
        h.relay.onMessage(asSocket(work), binaryFrame(1, 'b'.repeat(300)))
        // The runner is told the session's call is off; the row says it was the hub's doing on the session's account — a cancel, not a failure of the runner's or the gateway's.
        expect(said(work).some((f) => f.t === 'abort' && f.id === 1 && f.reason === 'cancelled by the session')).toBe(true)
        expect(rows(h).map((row) => [row.end, row.reasonCode, row.reason])).toEqual([['cancelled', 'cancelled', 'caller too slow (backpressure limit exceeded)']])
        await res.body!.cancel().catch(() => {})
    })

    it('starts ACK_TIMEOUT immediately after open and lets runner ACK before multi-chunk body finishes streaming (R3-01)', async () => {
        const h = make({ tokenIdleMs: 60_000, ackTimeoutMs: 40, ttfbTimeoutMs: 500, bodyBatchChunks: 1 })
        const work = h.connect('m-work')
        const token = h.token('s1', 'm-home', [[WORK, 'claude']])
        const largeBody = 'a'.repeat(5 * 64 * 1024) // 5 chunks -> 1 chunk synchronously, 4 deferred ticks

        const res = await call(h, request(token, 'claude', WORK, MESSAGES, { body: largeBody }), 'claude', WORK, MESSAGES)
        expect(res.status).toBe(200)
        // `open` was sent first, and only the first micro-batch (1 chunk) has been written synchronously.
        expect(said(work).some((f) => f.t === 'open' && f.id === 1)).toBe(true)
        expect(sent(work)).toHaveLength(1)

        // Runner immediately ACKs on receiving `open` (before chunks 2..5 finish).
        h.relay.onMessage(asSocket(work), JSON.stringify({ t: 'ack', id: 1 }))

        // Wait past ackTimeoutMs while the remaining body chunks finish draining.
        await new Promise((resolve) => setTimeout(resolve, 60))
        expect(sent(work)).toHaveLength(5)
        // Stream survived past ackTimeoutMs because ACK arrived right after `open`.
        expect(said(work).some((f) => f.t === 'abort')).toBe(false)

        h.relay.onMessage(asSocket(work), JSON.stringify({ t: 'head', id: 1, status: 200, headers: {} }))
        h.relay.onMessage(asSocket(work), JSON.stringify({ t: 'end', id: 1 }))
        expect((await readAnswer(res.body!)).ended).toBe(true)
    })

    it('interleaves multi-stream 64 KiB body chunks round-robin and always lets control frames preempt queued body chunks (R3-01)', async () => {
        const h = make({ tokenIdleMs: 60_000, bodyBatchChunks: 2 })
        const work = h.connect('m-work')
        const token = h.token('s1', 'm-home', [[WORK, 'claude']])
        const bodyA = 'A'.repeat(6 * 64 * 1024) // 6 chunks
        const bodyB = 'B'.repeat(4 * 64 * 1024) // 4 chunks

        // Stream 1 sends `open` + first micro-batch (2 chunks), leaving 4 chunks queued.
        const res1 = await call(h, request(token, 'claude', WORK, MESSAGES, { body: bodyA }), 'claude', WORK, MESSAGES)
        expect(res1.status).toBe(200)
        expect(sent(work)).toHaveLength(2)

        // While Stream 1 still has 4 body chunks pending, control frames (`pong` and Stream 2 `open`) preempt immediately!
        h.relay.onMessage(asSocket(work), JSON.stringify({ t: 'ping', ts: 777 }))
        const res2 = await call(h, request(token, 'claude', WORK, MESSAGES, { body: bodyB }), 'claude', WORK, MESSAGES)
        expect(res2.status).toBe(200)

        // Verify `pong` and Stream 2 `open` landed on the wire BEFORE Stream 1's remaining 4 chunks.
        const wireOrder = work.sent.map((frame) => {
            if (typeof frame === 'string') {
                const parsed = JSON.parse(frame) as { t: string; id?: number }
                return parsed.id !== undefined ? `${parsed.t}:${parsed.id}` : parsed.t
            }
            const streamId = new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint32(0)
            return `body:${streamId}`
        })
        const pongIdx = wireOrder.indexOf('pong')
        const open2Idx = wireOrder.indexOf('open:2')
        expect(pongIdx).toBeGreaterThan(-1)
        expect(open2Idx).toBeGreaterThan(pongIdx)
        // Only 2 body chunks (both from stream 1) were sent before `pong` and `open:2`.
        expect(wireOrder.slice(0, open2Idx).filter((item) => item.startsWith('body:'))).toEqual(['body:1', 'body:1'])

        // Let the round-robin scheduler drain all remaining chunks (4 from stream 1, 4 from stream 2).
        await new Promise((resolve) => setTimeout(resolve, 40))
        const bodyOrderAfterOpen2 = work.sent.slice(open2Idx + 1)
            .filter((frame): frame is Uint8Array => typeof frame !== 'string')
            .map((frame) => new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint32(0))
        expect(bodyOrderAfterOpen2).toEqual([1, 2, 1, 2, 1, 2, 1, 2])

        await res1.body!.cancel()
        await res2.body!.cancel()
    })

    it('drops remaining queued body chunks immediately when a stream is cancelled mid-transfer (R3-01)', async () => {
        const h = make({ tokenIdleMs: 60_000, bodyBatchChunks: 1 })
        const work = h.connect('m-work')
        const token = h.token('s1', 'm-home', [[WORK, 'claude']])
        const hugeBody = 'Z'.repeat(8 * 64 * 1024) // 8 chunks

        const res = await call(h, request(token, 'claude', WORK, MESSAGES, { body: hugeBody }), 'claude', WORK, MESSAGES)
        expect(sent(work)).toHaveLength(1)

        // Cancel immediately before remaining 7 chunks flush.
        await res.body!.cancel()
        await new Promise((resolve) => setTimeout(resolve, 30))

        // Abort frame was sent immediately and no further body chunks were flushed after cancellation.
        expect(said(work).some((f) => f.t === 'abort' && f.id === 1)).toBe(true)
        expect(sent(work)).toHaveLength(1)
    })

    it('supports env overrides for ACK and data idle timeouts while preserving deps precedence (R3-01)', async () => {
        const prevAck = process.env.BERRY_MODEL_RELAY_ACK_TIMEOUT_MS
        const prevIdle = process.env.BERRY_MODEL_RELAY_DATA_IDLE_TIMEOUT_MS
        process.env.BERRY_MODEL_RELAY_ACK_TIMEOUT_MS = '45'
        process.env.BERRY_MODEL_RELAY_DATA_IDLE_TIMEOUT_MS = '55'
        try {
            const h = make({ tokenIdleMs: 60_000 })
            const work = h.connect('m-work')
            const token = h.token('s1', 'm-home', [[WORK, 'claude']])
            // Enable v2 protocol on the socket via pong so ACK timeout is enforced.
            h.relay.onMessage(asSocket(work), JSON.stringify({ t: 'pong', ts: 1 }))

            const res1 = await call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES)
            const ans1 = await readAnswer(res1.body!, { timeoutMs: 500 })
            expect(ans1.ended).toBe(true)
            expect(said(work).some((f) => f.t === 'abort' && f.reason === 'runner ack timeout')).toBe(true)

            const res2 = await call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES)
            h.relay.onMessage(asSocket(work), JSON.stringify({ t: 'head', id: 2, status: 200, headers: {} }))
            const ans2 = await readAnswer(res2.body!, { timeoutMs: 500 })
            expect(ans2.ended).toBe(true)
            expect(said(work).some((f) => f.t === 'abort' && f.reason === 'stream idle timeout (55 ms)')).toBe(true)
        } finally {
            if (prevAck === undefined) delete process.env.BERRY_MODEL_RELAY_ACK_TIMEOUT_MS
            else process.env.BERRY_MODEL_RELAY_ACK_TIMEOUT_MS = prevAck
            if (prevIdle === undefined) delete process.env.BERRY_MODEL_RELAY_DATA_IDLE_TIMEOUT_MS
            else process.env.BERRY_MODEL_RELAY_DATA_IDLE_TIMEOUT_MS = prevIdle
        }
    })

    describe('the watch on a stream that says nothing, at the limit the hub ships with', () => {
        // Nothing of the limit is given to the hub here: the wait is the one a session meets from the hub as it is shipped, and the clock is the test's.
        async function begin(h: Harness): Promise<{ work: FakeSocket; answer: ReturnType<typeof openAnswer>; standing: number }> {
            const work = h.connect('m-work')
            const token = h.token('s1', 'm-home', [[WORK, 'claude']])
            await settle()
            const standing = jest.getTimerCount()
            const res = await call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES)
            const answer = openAnswer(res.body!)
            // The gateway has begun to answer.
            h.relay.onMessage(asSocket(work), JSON.stringify({ t: 'head', id: 1, status: 200, headers: {} }))
            h.relay.onMessage(asSocket(work), binaryFrame(1, 'event: message_start\n'))
            expect((await answer.drain()).map((frame) => frame.type)).toEqual([MODEL_RELAY_FRAME.HEAD, MODEL_RELAY_FRAME.DATA])
            return { work, answer, standing }
        }
        const notKeepAlive = (frames: AnswerFrame[]): AnswerFrame[] => frames.filter((frame) => frame.type !== MODEL_RELAY_FRAME.KEEP_ALIVE)
        /** The session got nothing but keep-alives, and the call is still on: its answer open, the runner not told to let go, no row. */
        async function stillOn(h: Harness, work: FakeSocket, answer: ReturnType<typeof openAnswer>): Promise<void> {
            expect(notKeepAlive(await answer.drain())).toEqual([])
            expect(answer.ended()).toBe(false)
            expect(said(work).some((frame) => frame.t === 'abort')).toBe(false)
            expect(rows(h)).toEqual([])
        }
        /** The call was cut for its silence, and each side hears the same of it: the session, the runner, the row. */
        function wasCutForSilence(h: Harness, work: FakeSocket, frames: AnswerFrame[], answer: ReturnType<typeof openAnswer>, bytesOut: number): void {
            expect(answer.ended()).toBe(true)
            expect(notKeepAlive(frames)).toEqual([{ type: MODEL_RELAY_FRAME.ERROR, payload: { message: `the gateway stream stalled for ${MODEL_RELAY_DATA_IDLE_TIMEOUT_MS / 1000} s` } }])
            expect(said(work).filter((frame) => frame.t === 'abort')).toEqual([{ t: 'abort', id: 1, reason: `stream idle timeout (${MODEL_RELAY_DATA_IDLE_TIMEOUT_MS} ms)` }])
            expect(rows(h).map((row) => ({ ...why(row), bytesOut: row.bytesOut }))).toEqual([{ end: 'error', reason: `stream idle timeout (${MODEL_RELAY_DATA_IDLE_TIMEOUT_MS} ms)`, reasonCode: 'gateway-stream-idle-timeout', status: 200, bytesOut }])
        }

        itWithTheClock('a stream that began and then said nothing is left alone up to the limit — the keep-alives that cross meanwhile are not an answer — and cut one millisecond later', async () => withTheClockInHand(async (clock) => {
            const LIMIT = MODEL_RELAY_DATA_IDLE_TIMEOUT_MS
            const h = make({ tokenIdleMs: 60_000 })
            const { work, answer, standing } = await begin(h)
            // The watch is armed for the limit itself.
            expect(clock.waits()).toContain(LIMIT)
            // One millisecond short of the limit: the keep-alives have been coming all along, and nothing else has.
            await clock.advance(LIMIT - 1)
            const quiet = await answer.drain()
            expect(quiet.filter((frame) => frame.type === MODEL_RELAY_FRAME.KEEP_ALIVE).length).toBeGreaterThanOrEqual(Math.floor((LIMIT - 1) / MODEL_RELAY_KEEP_ALIVE_MS) - 1)
            expect(notKeepAlive(quiet)).toEqual([])
            expect(answer.ended()).toBe(false)
            expect(said(work).some((frame) => frame.t === 'abort')).toBe(false)
            expect(rows(h)).toEqual([])
            // On the limit: the session is told, the runner is told to let the gateway go, the row says it — and nothing of the call is left armed.
            await clock.advance(1)
            await answer.drain().then((frames) => wasCutForSilence(h, work, frames, answer, utf8.encode('event: message_start\n').byteLength))
            expect(clock.standing()).toBe(standing)
        }))

        itWithTheClock('the limit is counted from the gateway\'s last byte: an answer that goes on — slowly, for longer than the limit in all, and past the two minutes that were the limit once — is never cut, and one that stops is cut one limit after its last byte', async () => withTheClockInHand(async (clock) => {
            const LIMIT = MODEL_RELAY_DATA_IDLE_TIMEOUT_MS
            const h = make({ tokenIdleMs: 60_000 })
            const { work, answer, standing } = await begin(h)
            let bytesOut = utf8.encode('event: message_start\n').byteLength
            for (const quiet of [2 * 60_000, LIMIT - 1, LIMIT - 1]) {
                await clock.advance(quiet)
                await stillOn(h, work, answer)
                const saidNow = `event: after ${quiet} ms of silence\n`
                h.relay.onMessage(asSocket(work), binaryFrame(1, saidNow))
                expect(notKeepAlive(await answer.drain())).toEqual([{ type: MODEL_RELAY_FRAME.DATA, payload: saidNow }])
                bytesOut += utf8.encode(saidNow).byteLength
            }
            // One limit after the last byte, to the millisecond — not after the first.
            await clock.advance(LIMIT - 1)
            await stillOn(h, work, answer)
            await clock.advance(1)
            await answer.drain().then((frames) => wasCutForSilence(h, work, frames, answer, bytesOut))
            expect(clock.standing()).toBe(standing)
        }))

        itWithTheClock('an answer slow like that, which then ends, is a call that went well: the session gets its end, the row says so, nothing is left armed — and nothing goes off later', async () => withTheClockInHand(async (clock) => {
            const LIMIT = MODEL_RELAY_DATA_IDLE_TIMEOUT_MS
            const h = make({ tokenIdleMs: 60_000 })
            const { work, answer, standing } = await begin(h)
            await clock.advance(LIMIT - 1)
            await stillOn(h, work, answer)
            h.relay.onMessage(asSocket(work), binaryFrame(1, 'event: message_stop\n'))
            expect(notKeepAlive(await answer.drain())).toEqual([{ type: MODEL_RELAY_FRAME.DATA, payload: 'event: message_stop\n' }])
            await clock.advance(LIMIT - 1)
            await stillOn(h, work, answer)
            h.relay.onMessage(asSocket(work), JSON.stringify({ t: 'end', id: 1 }))
            const frames = await answer.drain()
            expect(answer.ended()).toBe(true)
            expect(notKeepAlive(frames)).toEqual([{ type: MODEL_RELAY_FRAME.END, payload: {} }])
            expect(said(work).some((frame) => frame.t === 'abort')).toBe(false)
            expect(rows(h).map((row) => why(row))).toEqual([{ end: 'ok', reason: null, reasonCode: null, status: 200 }])
            expect(clock.standing()).toBe(standing)
            // The watch does not go off under an answer that is over.
            await clock.advance(2 * LIMIT)
            expect(rows(h)).toHaveLength(1)
            expect(clock.standing()).toBe(standing)
        }))
    })
})

describe('what the hub sends a runner', () => {
    const MESSAGES_GONE = "no machine holding this gateway's key is connected to the hub right now"

    it('a frame Bun could not queue is not lost in silence: the call ends with an error frame and a row, and the socket is closed so that the runner comes back', async () => {
        const h = make({ tokenIdleMs: 60_000 })
        const work = h.connect('m-work')
        const token = h.token('s1', 'm-home', [[WORK, 'claude']])
        // Too much is waiting on that socket already: Bun takes the `open` frame, but not the body behind it.
        work.drop = 'binary'
        const response = await call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES)
        expect(await readAnswer(response.body!)).toEqual({ frames: [{ type: MODEL_RELAY_FRAME.ERROR, payload: { message: "the machine holding this gateway's key could not be reached just now" } }], ended: true })
        // The runner is let go of the half call it was handed the only way there is: the connection is closed.
        expect(work.closed).toEqual({ code: 4002, reason: 'the hub could not get a frame through' })
        expect(rows(h).map((row) => brief(row))).toEqual([{ sessionId: 's1', caller: 'm-home', provider: 'm-work', gateway: WORK, model: 'qwen4-max', end: 'error', reason: 'a frame to the holder was dropped', reasonCode: 'holder-frame-dropped', bytesIn: BODY.length, bytesOut: 0 }])
        // The runner's closing arrives afterwards: nothing more is written of that call.
        h.disconnect(work, 4002, 'the hub could not get a frame through')
        expect(rows(h)).toHaveLength(1)
        // With the runner gone for the moment, the next call is refused as when no holder is there.
        expect((await refusal(await call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES))).status).toBe(503)
    })

    it('the `open` frame itself dropped: the call ends the same way, and nothing else reaches the runner', async () => {
        const h = make({ tokenIdleMs: 60_000 })
        const work = h.connect('m-work')
        const token = h.token('s1', 'm-home', [[WORK, 'claude']])
        work.drop = 'all'
        const response = await call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES)
        const { frames, ended } = await readAnswer(response.body!)
        expect(frames.map((frame) => frame.type)).toEqual([MODEL_RELAY_FRAME.ERROR])
        expect(ended).toBe(true)
        expect(sent(work)).toEqual([])
        expect(rows(h).map((row) => [row.end, row.reason])).toEqual([['error', 'a frame to the holder was dropped']])
        expect(work.closed?.code).toBe(4002)
    })

    it('a frame Bun could not queue: the call that ends for it is not armed — no keep-alive, no wait and no ear on the session\'s signal is left to outlive it', async () => {
        const h = make({ tokenIdleMs: 60_000 })
        const work = h.connect('m-work')
        const token = h.token('s1', 'm-home', [[WORK, 'claude']])
        const req = request(token, 'claude', WORK, MESSAGES, { body: BODY })
        const heard = earsOn(req.signal)
        const watch = watchTimers()
        try {
            work.drop = 'binary'
            const response = await call(h, req, 'claude', WORK, MESSAGES)
            expect(await readAnswer(response.body!)).toEqual({ frames: [{ type: MODEL_RELAY_FRAME.ERROR, payload: { message: "the machine holding this gateway's key could not be reached just now" } }], ended: true })
            expect(work.closed).toEqual({ code: 4002, reason: 'the hub could not get a frame through' })
            expect(rows(h).map((row) => [row.end, row.reasonCode])).toEqual([['error', 'holder-frame-dropped']])
            // The call ended as it was made. The keep-alive and the waits are for a call that goes on, and `finish` has
            // already run: armed after it, the keep-alive would never be cleared, and would hold the whole call for good.
            expect(watch.made()).toEqual([])
            expect(heard).toEqual([])
        } finally {
            watch.restore()
            watch.dispose()
        }
    })

    it('for contrast, a call handed in full is armed as it should be — the keep-alive, the waits, an ear on the session\'s signal — and every bit of it is down once the call ends', async () => {
        const h = make({ tokenIdleMs: 60_000 })
        const work = h.connect('m-work')
        const token = h.token('s1', 'm-home', [[WORK, 'claude']])
        const req = request(token, 'claude', WORK, MESSAGES, { body: BODY })
        const heard = earsOn(req.signal)
        const watch = watchTimers()
        try {
            const response = await call(h, req, 'claude', WORK, MESSAGES)
            // Armed while the call was made, in this order, none of it down yet; and the session's signal is listened to.
            expect(watch.made()).toEqual([
                { kind: 'interval', ms: MODEL_RELAY_KEEP_ALIVE_MS, cleared: false },
                { kind: 'timeout', ms: MODEL_RELAY_ACK_TIMEOUT_MS, cleared: false },
                { kind: 'timeout', ms: MODEL_RELAY_TTFB_TIMEOUT_MS, cleared: false },
                { kind: 'timeout', ms: MODEL_RELAY_MAX_CALL_MS, cleared: false },
            ])
            expect(heard).toEqual(['abort'])
            h.relay.onMessage(asSocket(work), JSON.stringify({ t: 'head', id: 1, status: 200, headers: {} }))
            h.relay.onMessage(asSocket(work), JSON.stringify({ t: 'end', id: 1 }))
            expect(await readAnswer(response.body!)).toEqual({ frames: [{ type: MODEL_RELAY_FRAME.HEAD, payload: { status: 200, headers: {} } }, { type: MODEL_RELAY_FRAME.END, payload: {} }], ended: true })
            // The head ended the waits for the runner's word and the gateway's first byte, and began the one for the stream falling silent; the end took down the rest.
            expect(watch.made()).toEqual([
                { kind: 'interval', ms: MODEL_RELAY_KEEP_ALIVE_MS, cleared: true },
                { kind: 'timeout', ms: MODEL_RELAY_ACK_TIMEOUT_MS, cleared: true },
                { kind: 'timeout', ms: MODEL_RELAY_TTFB_TIMEOUT_MS, cleared: true },
                { kind: 'timeout', ms: MODEL_RELAY_MAX_CALL_MS, cleared: true },
                { kind: 'timeout', ms: MODEL_RELAY_DATA_IDLE_TIMEOUT_MS, cleared: true },
            ])
        } finally {
            watch.restore()
            watch.dispose()
        }
    })

    it('a register or a revoke that cannot be queued closes the socket: the runner comes back, and is told every token again', () => {
        const h = make({ tokenIdleMs: 60_000 })
        const work = h.connect('m-work')
        const first = h.token('s1', 'm-home', [[WORK, 'claude']])
        work.drop = 'text'
        const second = h.token('s2', 'm-home', [[WORK, 'claude']])
        expect(work.closed).toEqual({ code: 4002, reason: 'the hub could not get a frame through' })
        // What went out while the socket could still take it: the first registration only.
        expect(said(work).map((frame) => [frame.t, frame.session])).toEqual([['register', 's1']])
        expect([first, second]).toHaveLength(2)
        // The runner comes back: the new connection is told both tokens, whether or not this machine holds a key.
        const again = h.connect('m-work')
        expect(said(again).map((frame) => [frame.t, frame.session])).toEqual([['register', 's1'], ['register', 's2']])
        // A revoke that cannot be queued closes it too.
        again.drop = 'text'
        h.relay.revokeSession('s1')
        expect(again.closed?.code).toBe(4002)
    })

    it('a holder that goes away while the hub reads the request body: the call is refused as when no holder was there, not left hanging on keep-alives', async () => {
        const h = make({ tokenIdleMs: 60_000, maxCallMs: 60_000 })
        const work = h.connect('m-work')
        const token = h.token('s1', 'm-home', [[WORK, 'claude']])
        // A request whose body arrives in two parts, the second only once the holder is gone.
        let push!: (chunk: Uint8Array) => void
        let closeBody!: () => void
        const body = new ReadableStream<Uint8Array>({ start(controller) { push = (chunk) => controller.enqueue(chunk); closeBody = () => controller.close() } })
        push(utf8.encode('{"model":"qwen4-max",'))
        const pending = call(h, request(token, 'claude', WORK, MESSAGES, { body }), 'claude', WORK, MESSAGES)
        h.disconnect(work, 1006, '')
        push(utf8.encode('"messages":[]}'))
        closeBody()
        const response = await pending
        expect(await refusal(response)).toEqual({ status: 503, body: { type: 'error', error: { type: 'api_error', message: MESSAGES_GONE } } })
        // Nothing was opened for the runner that is gone, and nothing waits anywhere.
        expect(said(work).filter((frame) => frame.t === 'open')).toEqual([])
        expect(sent(work)).toEqual([])
        expect(rows(h).map((row) => brief(row))).toEqual([{ sessionId: 's1', caller: 'm-home', provider: 'm-work', gateway: WORK, model: null, end: 'refused', reason: MESSAGES_GONE, reasonCode: 'holder-not-connected', bytesIn: 0, bytesOut: 0 }])

        // A holder that came back meanwhile is the one asked.
        const back = h.connect('m-work')
        const answer = await call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES)
        expect(answer.status).toBe(200)
        // The refused call took no stream id: this is the first.
        expect(said(back).filter((frame) => frame.t === 'open').map((frame) => frame.id)).toEqual([1])
        await answer.body!.cancel()
    })

    it('a token withdrawn while the hub reads the request body is refused, not handed to a runner that no longer knows it', async () => {
        const h = make({ tokenIdleMs: 60_000 })
        const work = h.connect('m-work')
        const token = h.token('s1', 'm-home', [[WORK, 'claude']])
        let closeBody!: () => void
        const body = new ReadableStream<Uint8Array>({ start(controller) { closeBody = () => { controller.enqueue(utf8.encode(BODY)); controller.close() } } })
        const pending = call(h, request(token, 'claude', WORK, MESSAGES, { body }), 'claude', WORK, MESSAGES)
        h.relay.revokeSession('s1')
        closeBody()
        expect((await refusal(await pending)).status).toBe(401)
        expect(said(work).filter((frame) => frame.t === 'open')).toEqual([])
    })
})

describe('a call that lands in the gap of a runner replacing its relay socket', () => {
    it('waits for the holder to come back — the gap of an agent handoff — and goes through on the new socket, to nothing else', async () => {
        const h = make({ tokenIdleMs: 60_000, reconnectWaitMs: 5_000, isMachineOnline: (machineId) => machineId === 'm-work' })
        const work = h.connect('m-work')
        const token = h.token('s1', 'm-home', [[WORK, 'claude']])
        // The runner closed its socket (a handoff, a restart of its own) and opens a new one within the same second.
        h.disconnect(work, 1000, '')
        const pending = call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES)
        await settle()
        const back = h.connect('m-work')
        const response = await pending
        expect(response.status).toBe(200)
        // The call was handed to the new socket alone, as the call it is — not a retry of anything.
        expect(said(work).filter((frame) => frame.t === 'open')).toEqual([])
        expect(said(back).filter((frame) => frame.t === 'open')).toEqual([{
            t: 'open',
            id: 1,
            session: 's1',
            tokenHash: sha(token),
            authStyle: 'bearer',
            source: { id: WORK, agent: 'claude', protocol: 'anthropic-messages', gatewayBase: 'https://work.example.com/api' },
            method: 'POST',
            path: MESSAGES,
            headers: {},
            bodyBytes: BODY.length,
        }])
        expect(sent(back)).toEqual([binaryFrame(1, BODY)])
        h.relay.onMessage(asSocket(back), JSON.stringify({ t: 'head', id: 1, status: 200, headers: {} }))
        h.relay.onMessage(asSocket(back), JSON.stringify({ t: 'end', id: 1 }))
        const read = await readAnswer(response.body!)
        expect(read.frames.map((frame) => frame.type)).toEqual([MODEL_RELAY_FRAME.HEAD, MODEL_RELAY_FRAME.END])
        expect(read.ended).toBe(true)
        expect(rows(h).map((row) => [row.end, row.status])).toEqual([['ok', 200]])
    })

    it('a call with its holder connected waits for nothing: no timer of the reconnect wait is armed', async () => {
        const h = make({ tokenIdleMs: 60_000, reconnectWaitMs: 5_000, isMachineOnline: () => true })
        const work = h.connect('m-work')
        const token = h.token('s1', 'm-home', [[WORK, 'claude']])
        const watch = watchTimers()
        try {
            const response = await call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES)
            h.relay.onMessage(asSocket(work), JSON.stringify({ t: 'head', id: 1, status: 200, headers: {} }))
            h.relay.onMessage(asSocket(work), JSON.stringify({ t: 'end', id: 1 }))
            expect((await readAnswer(response.body!)).ended).toBe(true)
            expect(watch.made().filter((timer) => timer.kind === 'timeout' && timer.ms === 5_000)).toEqual([])
        } finally {
            watch.dispose()
            watch.restore()
        }
    })

    it('a holder that does not come back in time is refused as before — the machine named, the code kept, nothing of the wait left armed; a machine not online, or one the hub cannot speak of, is not waited for at all', async () => {
        const h = make({ tokenIdleMs: 60_000, reconnectWaitMs: 40, isMachineOnline: () => true })
        const token = h.token('s1', 'm-home', [[WORK, 'claude']])
        const watch = watchTimers()
        try {
            const startedAt = Date.now()
            const response = await call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES)
            expect(await refusal(response)).toEqual({ status: 503, body: { type: 'error', error: { type: 'api_error', message: "the machine holding this gateway's key is online, but its relay connection to the hub is not up" } } })
            // The wait happened, and was short: bounded both ways.
            expect(Date.now() - startedAt).toBeGreaterThanOrEqual(35)
            expect(Date.now() - startedAt).toBeLessThan(5_000)
            expect(rows(h).map(brief)).toEqual([{ sessionId: 's1', caller: 'm-home', provider: 'm-work', gateway: WORK, model: null, end: 'refused', reason: "the machine holding this gateway's key is online, but its relay connection to the hub is not up", reasonCode: 'holder-relay-disconnected', bytesIn: 0, bytesOut: 0 }])
            // Over is over: the wait's timer is the only one the refusal armed, and it is cleared.
            expect(watch.made().filter((timer) => timer.kind === 'timeout').every((timer) => timer.cleared)).toBe(true)
            // And the wait is gone from the table of those that wait: nothing of it is kept.
            expect((h.relay as unknown as { holderWaiters: Map<string, Set<unknown>> }).holderWaiters.size).toBe(0)
        } finally {
            watch.dispose()
            watch.restore()
        }
        // Not online by its heartbeat: nothing is coming back now, so nothing is waited for.
        h.relay.setMachineOnlineLookup(() => false)
        expect((await refusal(await call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES))).body.error.message).toBe("the machine holding this gateway's key is not online")
        // A hub that cannot say which: it says only what it knows, at once.
        h.relay.setMachineOnlineLookup(undefined)
        expect((await refusal(await call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES))).body.error.message).toBe("no machine holding this gateway's key is connected to the hub right now")
    })

    it('waits for a machine that holds the key, not another: another machine\'s socket neither ends the wait nor takes the call', async () => {
        const h = make({ tokenIdleMs: 60_000, reconnectWaitMs: 5_000, isMachineOnline: () => true })
        const token = h.token('s1', 'm-home', [[WORK, 'claude']])
        const pending = call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES)
        await settle()
        expect(await Promise.race([pending.then(() => 'answered'), settle().then(() => 'still waiting')])).toBe('still waiting')
        // The home machine holds the home gateway's key, the DS box DeepSeek's and the company gateway's dsh side: none is this call's holder.
        const home = h.connect('m-home')
        const dsBox = h.connect('m-ds')
        await settle()
        expect(await Promise.race([pending.then(() => 'answered'), settle().then(() => 'still waiting')])).toBe('still waiting')
        expect(said(home)).toEqual([])
        expect(said(dsBox)).toEqual([])
        const work = h.connect('m-work')
        const response = await pending
        expect(response.status).toBe(200)
        expect(said(work).filter((frame) => frame.t === 'open').map((frame) => frame.id)).toEqual([1])
        expect(said(home).some((frame) => frame.t === 'open')).toBe(false)
        expect(said(dsBox).some((frame) => frame.t === 'open')).toBe(false)
        await response.body!.cancel()
    })

    it('a call already handed to a runner is never replayed when its socket goes: the session is told at once, and the runner that comes back is asked nothing of it', async () => {
        const h = make({ tokenIdleMs: 60_000, reconnectWaitMs: 5_000, isMachineOnline: () => true })
        const work = h.connect('m-work')
        const token = h.token('s1', 'm-home', [[WORK, 'claude']])
        const response = await call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES)
        expect(said(work).filter((frame) => frame.t === 'open')).toHaveLength(1)
        expect(sent(work)).toEqual([binaryFrame(1, BODY)])
        // The runner went away with the call under way, and is back within the same second.
        h.disconnect(work, 1006, '')
        const back = h.connect('m-work')
        const read = await readAnswer(response.body!)
        expect(read.frames).toEqual([{ type: MODEL_RELAY_FRAME.ERROR, payload: { message: "the machine holding this gateway's key went away" } }])
        expect(read.ended).toBe(true)
        expect(said(back).filter((frame) => frame.t === 'open')).toEqual([])
        expect(sent(back)).toEqual([])
        expect(why(rows(h)[0]!)).toEqual({ end: 'error', reason: 'runner went away', reasonCode: 'holder-went-away', status: null })
    })

    it('a token that stops being live while the call waits ends the wait at once: refused, sent to no runner', async () => {
        const h = make({ tokenIdleMs: 60_000, reconnectWaitMs: 30_000, isMachineOnline: () => true })
        const token = h.token('s1', 'm-home', [[WORK, 'claude']])
        const pending = call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES)
        await settle()
        h.relay.revokeSession('s1')
        expect(await refusal(await pending)).toEqual({ status: 401, body: { type: 'error', error: { type: 'authentication_error', message: 'not a token of any live session' } } })
        expect(rows(h).map((row) => [row.end, row.reasonCode])).toEqual([['refused', 'token-unknown']])
        // Nothing waits any longer: the wait ended with the token.
        expect((h.relay as unknown as { holderWaiters: Map<string, Set<unknown>> }).holderWaiters.size).toBe(0)
        // A holder connecting later is asked nothing of the call that was refused.
        const work = h.connect('m-work')
        expect(said(work).filter((frame) => frame.t === 'open')).toEqual([])
    })

    it('a caller that hangs up while the call waits ends the wait at once: refused, and nothing of it is left waiting', async () => {
        const h = make({ tokenIdleMs: 60_000, reconnectWaitMs: 30_000, isMachineOnline: () => true })
        const token = h.token('s1', 'm-home', [[WORK, 'claude']])
        const controller = new AbortController()
        const watch = watchTimers()
        try {
            const pending = call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY, signal: controller.signal }), 'claude', WORK, MESSAGES)
            await settle()
            controller.abort()
            expect((await refusal(await pending)).status).toBe(503)
            // The wait is gone with the caller: nothing of it stands, and a holder connecting later is asked nothing.
            expect(watch.made().filter((timer) => timer.kind === 'timeout').every((timer) => timer.cleared)).toBe(true)
            expect((h.relay as unknown as { holderWaiters: Map<string, Set<unknown>> }).holderWaiters.size).toBe(0)
            const work = h.connect('m-work')
            expect(said(work).filter((frame) => frame.t === 'open')).toEqual([])
        } finally {
            watch.dispose()
            watch.restore()
        }
    })

    it('at most so many calls wait for a holder at once: past the cap a call is refused outright, and the cap is given back when a wait ends', async () => {
        const h = make({ tokenIdleMs: 60_000, reconnectWaitMs: 5_000, isMachineOnline: () => true, maxHolderWaiters: 1 })
        const token = h.token('s1', 'm-home', [[WORK, 'claude']])
        const waiting = call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES)
        await settle()
        // The one place at the table is taken: this call is refused at once, not held.
        const startedAt = Date.now()
        expect((await refusal(await call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES))).status).toBe(503)
        expect(Date.now() - startedAt).toBeLessThan(1_000)
        // The waiting call goes through when the holder is back, and its place is free again.
        const work = h.connect('m-work')
        const response = await waiting
        expect(response.status).toBe(200)
        h.relay.onMessage(asSocket(work), JSON.stringify({ t: 'head', id: 1, status: 200, headers: {} }))
        h.relay.onMessage(asSocket(work), JSON.stringify({ t: 'end', id: 1 }))
        await readAnswer(response.body!)
        h.disconnect(work, 1006, '')
        const again = call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES)
        await settle()
        expect(await Promise.race([again.then(() => 'answered'), settle().then(() => 'still waiting')])).toBe('still waiting')
        h.connect('m-work')
        const answered = await again
        expect(answered.status).toBe(200)
        await answered.body!.cancel()
    })

    it('BERRY_MODEL_RELAY_RECONNECT_WAIT_MS says how long the hub waits, and a hub told zero by its maker waits for no one', async () => {
        const prev = process.env.BERRY_MODEL_RELAY_RECONNECT_WAIT_MS
        process.env.BERRY_MODEL_RELAY_RECONNECT_WAIT_MS = '40'
        try {
            const h = make({ tokenIdleMs: 60_000, isMachineOnline: () => true })
            const token = h.token('s1', 'm-home', [[WORK, 'claude']])
            const startedAt = Date.now()
            expect((await refusal(await call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES))).status).toBe(503)
            expect(Date.now() - startedAt).toBeGreaterThanOrEqual(35)
            // The maker of the hub says zero: env or not, the wait is off.
            const off = make({ tokenIdleMs: 60_000, isMachineOnline: () => true, reconnectWaitMs: 0 })
            const offToken = off.token('s1', 'm-home', [[WORK, 'claude']])
            const refusedAt = Date.now()
            expect((await refusal(await call(off, request(offToken, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES))).status).toBe(503)
            expect(Date.now() - refusedAt).toBeLessThan(1_000)
        } finally {
            if (prev === undefined) delete process.env.BERRY_MODEL_RELAY_RECONNECT_WAIT_MS
            else process.env.BERRY_MODEL_RELAY_RECONNECT_WAIT_MS = prev
        }
    })
})

describe('a relay socket that only looks open', () => {
    it('says which machines have one, and closes one over which nothing has come for a minute — a pong, or any frame, is life', () => {
        const h = make()
        expect(h.relay.isConnected('m-work')).toBe(false)
        const work = h.connect('m-work')
        expect(h.relay.isConnected('m-work')).toBe(true)
        expect(h.relay.isConnected('m-none')).toBe(false)
        // Beside its WebSocket ping — which no client shows to the runner — the hub says "still there?" as a frame the runner can see, stamped with the hub's clock for the runner to send back.
        h.relay.pingSockets()
        expect(said(work).at(-1)).toEqual({ t: 'ping', ts: h.clock.now })
        // Half a minute of silence is nothing.
        h.clock.now += 30_000
        h.relay.pingSockets()
        expect(work.closed).toBeNull()
        // A pong came: life.
        h.clock.now += 20_000
        h.relay.onPong(asSocket(work))
        h.clock.now += 30_000
        h.relay.pingSockets()
        expect(work.closed).toBeNull()
        // So is a frame, whatever it says.
        h.clock.now += 30_000
        h.relay.onMessage(asSocket(work), '{"t":"nothing-the-hub-knows"}')
        h.clock.now += 50_000
        h.relay.pingSockets()
        expect(work.closed).toBeNull()
        // Past a minute with nothing at all: closed, so that the runner opens a new one rather than believing in this one.
        h.clock.now += 11_000
        h.relay.pingSockets()
        expect(work.closed).toEqual({ code: 4003, reason: 'nothing came over this relay socket for a minute' })
        expect(h.relay.isConnected('m-work')).toBe(false)
        // Another machine's socket is not touched.
        const dsBox = h.connect('m-ds')
        h.relay.pingSockets()
        expect(dsBox.closed).toBeNull()
    })

    it('a text frame that is not JSON is dropped — not left to Bun to catch — the socket stays, it still counts as life, and the call on it goes on', async () => {
        const h = make({ tokenIdleMs: 60_000 })
        const work = h.connect('m-work')
        const token = h.token('s1', 'm-home', [[WORK, 'claude']])
        const response = await call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES)
        expect(() => h.relay.onMessage(asSocket(work), 'not json')).not.toThrow()
        expect(() => h.relay.onMessage(asSocket(work), '')).not.toThrow()
        // It was the runner saying something: life, as far as the hub's watch goes.
        h.clock.now += 50_000
        h.relay.onMessage(asSocket(work), 'garbage')
        h.clock.now += 50_000
        h.relay.pingSockets()
        expect(work.closed).toBeNull()
        // The call is the runner's to answer still.
        h.relay.onMessage(asSocket(work), JSON.stringify({ t: 'head', id: 1, status: 200 }))
        h.relay.onMessage(asSocket(work), JSON.stringify({ t: 'end', id: 1 }))
        expect((await readAnswer(response.body!)).ended).toBe(true)
        expect(rows(h).map((row) => [row.end, row.status])).toEqual([['ok', 200]])
    })

    it('a ping the socket could not take is not held against it: the socket stays, the call on it goes on', async () => {
        const h = make({ tokenIdleMs: 60_000 })
        const work = h.connect('m-work')
        const token = h.token('s1', 'm-home', [[WORK, 'claude']])
        const response = await call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES)
        work.drop = 'text'
        h.relay.pingSockets()
        expect(work.closed).toBeNull()
        work.drop = null
        h.relay.onMessage(asSocket(work), JSON.stringify({ t: 'head', id: 1, status: 200 }))
        h.relay.onMessage(asSocket(work), JSON.stringify({ t: 'end', id: 1 }))
        expect((await readAnswer(response.body!)).ended).toBe(true)
        expect(rows(h).map((row) => row.end)).toEqual(['ok'])
    })

    it('when no holder is connected, the refusal says which it is: the machine is not online, or it is and only its relay socket is missing', async () => {
        const h = make({ tokenIdleMs: 60_000, isMachineOnline: (machineId) => machineId === 'm-work' })
        const token = h.token('s1', 'm-home', [[WORK, 'claude']])
        // The machine is online by its heartbeat, but has no relay socket: the hub has just restarted, or the runner's only looks open.
        const ask = () => call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES)
        expect(await refusal(await ask())).toEqual({ status: 503, body: { type: 'error', error: { type: 'api_error', message: "the machine holding this gateway's key is online, but its relay connection to the hub is not up" } } })
        // Not online at all.
        h.relay.setMachineOnlineLookup(() => false)
        expect(await refusal(await ask())).toEqual({ status: 503, body: { type: 'error', error: { type: 'api_error', message: "the machine holding this gateway's key is not online" } } })
        // A hub that cannot say which (no lookup given) says only what it knows.
        h.relay.setMachineOnlineLookup(undefined)
        expect(await refusal(await ask())).toEqual({ status: 503, body: { type: 'error', error: { type: 'api_error', message: "no machine holding this gateway's key is connected to the hub right now" } } })
        expect(rows(h).map((row) => row.reason)).toEqual([
            "no machine holding this gateway's key is connected to the hub right now",
            "the machine holding this gateway's key is not online",
            "the machine holding this gateway's key is online, but its relay connection to the hub is not up",
        ])
        // The same is said when the holder goes while the body is read.
        h.relay.setMachineOnlineLookup((machineId) => machineId === 'm-work')
        const work = h.connect('m-work')
        let closeBody!: () => void
        const body = new ReadableStream<Uint8Array>({ start(controller) { closeBody = () => { controller.enqueue(utf8.encode(BODY)); controller.close() } } })
        const pending = call(h, request(token, 'claude', WORK, MESSAGES, { body }), 'claude', WORK, MESSAGES)
        h.disconnect(work, 1006, '')
        closeBody()
        expect((await refusal(await pending)).body.error.message).toBe("the machine holding this gateway's key is online, but its relay connection to the hub is not up")
    })
})

describe('the record of calls says why, in a code, and what the gateway answered', () => {
    const head = (h: Harness, socket: FakeSocket, id: number, status: number) => h.relay.onMessage(asSocket(socket), JSON.stringify({ t: 'head', id, status, headers: { 'content-type': 'application/json' } }))

    it('a gateway that answered 4xx or 5xx is an error that names the status — the session still gets the status and the body as they came — and a 2xx is a success that names it', async () => {
        const h = make({ tokenIdleMs: 60_000 })
        const work = h.connect('m-work')
        const token = h.token('s1', 'm-home', [[WORK, 'claude']])
        const answered = await call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES)
        head(h, work, 1, 401)
        h.relay.onMessage(asSocket(work), binaryFrame(1, '{"type":"error"}'))
        h.relay.onMessage(asSocket(work), JSON.stringify({ t: 'end', id: 1 }))
        expect(await readAnswer(answered.body!)).toEqual({ frames: [
            { type: MODEL_RELAY_FRAME.HEAD, payload: { status: 401, headers: { 'content-type': 'application/json' } } },
            { type: MODEL_RELAY_FRAME.DATA, payload: '{"type":"error"}' },
            { type: MODEL_RELAY_FRAME.END, payload: {} },
        ], ended: true })
        const fine = await call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES)
        head(h, work, 2, 200)
        h.relay.onMessage(asSocket(work), JSON.stringify({ t: 'end', id: 2 }))
        // A redirect is the agent's to follow or not: not an error.
        const moved = await call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES)
        head(h, work, 3, 307)
        h.relay.onMessage(asSocket(work), JSON.stringify({ t: 'end', id: 3 }))
        await Promise.all([readAnswer(fine.body!), readAnswer(moved.body!)])
        expect(rows(h).map(why)).toEqual([
            { end: 'ok', reason: null, reasonCode: null, status: 307 },
            { end: 'ok', reason: null, reasonCode: null, status: 200 },
            { end: 'error', reason: 'the gateway answered 401', reasonCode: 'gateway-401', status: 401 },
        ])
        expect(rows(h).map((row) => [row.bytesIn, row.bytesOut])).toEqual([[BODY.length, 0], [BODY.length, 0], [BODY.length, 16]])
        for (const code of ['gateway-401', 'gateway-429', 'gateway-500']) expect(MODEL_CALL_REASON_CODES).not.toContain(code)
        expect(JSON.stringify(rows(h))).not.toContain('type')
    })

    it('every refusal has its code, and one for want of a holder names the machine that was missing', async () => {
        const online: Record<string, boolean> = { 'm-work': false }
        const h = make({ tokenIdleMs: 60_000, isMachineOnline: (machineId) => online[machineId] === true })
        const token = h.token('s1', 'm-home', [[WORK, 'claude'], [HOME, 'claude']])
        const ask = async (t: string | undefined, agent: RelayAgent, sourceId: string, place: 'bearer' | 'x-api-key' = 'bearer', headers: Record<string, string> = {}): Promise<number> =>
            statusOf(await call(h, request(t, agent, sourceId, MESSAGES, { place, headers, body: '{}' }), agent, sourceId, MESSAGES))
        expect(await ask(undefined, 'claude', WORK)).toBe(401)
        expect(await ask('not-a-token-anyone-was-given', 'claude', WORK, 'x-api-key')).toBe(401)
        expect(await ask(token, 'dsh', WORK)).toBe(403)
        expect(await ask(token, 'claude', 'src_zzzzzzzz')).toBe(403)
        // Too large: said from the declared length, with a holder connected (the size is looked at after the holder).
        const work = h.connect('m-work')
        expect(await ask(token, 'claude', WORK, 'bearer', { 'content-length': String(MODEL_RELAY_MAX_BODY_BYTES + 1) })).toBe(413)
        h.disconnect(work, 1000, '')
        // Nobody holds the key who is online.
        expect(await ask(token, 'claude', WORK)).toBe(503)
        // Online by its heartbeat, but its relay socket is not connected.
        online['m-work'] = true
        expect(await ask(token, 'claude', WORK)).toBe(503)
        // The hub cannot say whether it is online.
        h.relay.setMachineOnlineLookup(undefined)
        expect(await ask(token, 'claude', WORK)).toBe(503)
        // A refusal that names no session is counted, not kept: the two tokenless ones are here.
        expect(h.relay.refusedWithoutToken()).toEqual({ total: 2, lastHour: 2, byReason: { 'no-token': 1, 'token-unknown': 1 } })
        expect(rows(h).map((row) => [row.reasonCode, row.provider])).toEqual([
            ['holder-not-connected', 'm-work'],
            ['holder-relay-disconnected', 'm-work'],
            ['holder-offline', 'm-work'],
            ['body-too-large', null],
            ['gateway-not-given', null],
            ['gateway-not-given', null],
        ])
        expect(rows(h).every((row) => row.end === 'refused' && row.status === null)).toBe(true)
        // The idle one.
        h.clock.now += 60_000
        expect(await ask(token, 'claude', WORK)).toBe(401)
        expect(rows(h)[0]).toMatchObject({ end: 'refused', reasonCode: 'token-expired', reason: 'the session token expired' })
        for (const row of rows(h)) if (typeof row.reasonCode === 'string' && !row.reasonCode.startsWith('gateway-')) expect(MODEL_CALL_REASON_CODES).toContain(row.reasonCode as (typeof MODEL_CALL_REASON_CODES)[number])
    })

    it('a gateway the catalog no longer has is refused with gateway-unknown — the token was given it, the catalog dropped it', async () => {
        const h = make({ tokenIdleMs: 60_000 })
        h.connect('m-work')
        const token = h.token('s1', 'm-home', [[WORK, 'claude']])
        const whole = catalog()
        h.relay.setCatalog({ ...whole, sources: [] })
        expect((await refusal(await call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES))).status).toBe(404)
        expect(why(rows(h)[0]!)).toEqual({ end: 'refused', reason: 'no such gateway', reasonCode: 'gateway-unknown', status: null })
        // And each code a runner may report is kept as it came — the ones of a runner that does not know the token, holds no key, cannot reach the gateway three ways, or gave up on the gateway's answer itself.
        h.relay.setCatalog(whole)
        const work = h.connect('m-work')
        const reported = ['runner-not-admitted', 'runner-no-key', 'gateway-unreachable', 'gateway-unreachable-tls', 'gateway-unreachable-timeout', 'gateway-first-byte-timeout', 'gateway-stream-idle-timeout']
        for (const [index, code] of reported.entries()) {
            const response = await call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES)
            h.relay.onMessage(asSocket(work), JSON.stringify({ t: 'error', id: index + 1, message: 'no', code }))
            await readAnswer(response.body!)
        }
        expect(rows(h).slice(0, reported.length).map((row) => row.reasonCode).sort()).toEqual([...reported].sort())
        expect(rows(h).slice(0, reported.length).every((row) => row.end === 'error' && row.status === null)).toBe(true)
    })

    it('every failure has its code: what the runner said, the runner going away, a dropped frame, the hub\'s limit, the catalog switched off, and a cancel', async () => {
        const h = make({ tokenIdleMs: 60_000, maxCallMs: 300 })
        const work = h.connect('m-work')
        const token = h.token('s1', 'm-home', [[WORK, 'claude']])
        const open = () => call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES)
        // The runner could not reach the gateway, and says how.
        const unreachable = await open()
        h.relay.onMessage(asSocket(work), JSON.stringify({ t: 'error', id: 1, message: "the machine holding this gateway's key could not reach it: timed out", code: 'gateway-unreachable-timeout' }))
        // The runner reports an error of a kind it does not name (a runner of an earlier build sends no code); and one with a code the hub does not know is not taken for a code.
        const unnamed = await open()
        h.relay.onMessage(asSocket(work), JSON.stringify({ t: 'error', id: 2, message: 'something went wrong' }))
        const odd = await open()
        h.relay.onMessage(asSocket(work), JSON.stringify({ t: 'error', id: 3, message: 'odd', code: 'not-a-code-the-hub-knows' }))
        // The session gives the call up.
        const givenUp = await open()
        await givenUp.body!.cancel()
        // Past the hub's limit.
        await readAnswer((await open()).body!, { timeoutMs: 5_000 })
        // The runner goes away under way.
        const cut = await open()
        h.disconnect(work, 1006, '')
        await readAnswer(cut.body!)
        for (const response of [unreachable, unnamed, odd]) await readAnswer(response.body!)
        expect(rows(h).map((row) => [row.end, row.reasonCode])).toEqual([
            ['error', 'holder-went-away'],
            ['error', 'hub-time-limit'],
            ['cancelled', 'cancelled'],
            ['error', 'runner-error'],
            ['error', 'runner-error'],
            ['error', 'gateway-unreachable-timeout'],
        ])
        expect(rows(h).map((row) => row.status)).toEqual([null, null, null, null, null, null])
        // The runner's sentence is kept as the hub heard it; a code the hub does not know is not kept for one.
        expect(rows(h)[3]).toMatchObject({ reason: 'odd', reasonCode: 'runner-error' })
        // A frame the hub could not get through; the catalog switched off under way.
        const back = h.connect('m-work')
        back.drop = 'binary'
        await readAnswer((await open()).body!)
        h.connect('m-work')
        const switchedOff = await open()
        h.relay.revokeAll()
        await readAnswer(switchedOff.body!)
        expect(rows(h).slice(0, 2).map((row) => [row.end, row.reasonCode])).toEqual([
            ['error', 'catalog-switched-off'],
            ['error', 'holder-frame-dropped'],
        ])
    })
})

describe('calls the entry does not keep one by one', () => {
    const file = (dir: string): string => join(dir, 'model-call-audit.jsonl')
    const lines = (path: string): number => existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean).length : 0

    it('a call without a valid session token is counted — in all, in the last hour, by reason — and fills neither the page\'s rows nor the file', async () => {
        const dir = dataDir()
        const h = make({ dataDir: dir, tokenIdleMs: 60_000 })
        h.connect('m-work')
        const token = h.token('s1', 'm-home', [[WORK, 'claude']])
        await statusOf(await call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES))
        const before = lines(file(dir))
        // As many as an honest minute holds (and fewer than the allowance tokenless calls have of their own, so that the limit stays out of this), and none of them names a session.
        for (let index = 0; index < 40; index += 1) expect((await statusOf(await call(h, request(undefined, 'claude', WORK, MESSAGES), 'claude', WORK, MESSAGES)))).toBe(401)
        for (let index = 0; index < 40; index += 1) expect((await statusOf(await call(h, request('not-a-token-anyone-was-given', 'claude', WORK, MESSAGES), 'claude', WORK, MESSAGES)))).toBe(401)
        expect(lines(file(dir))).toBe(before)
        expect(h.relay.refusedWithoutToken()).toEqual({ total: 80, lastHour: 80, byReason: { 'no-token': 40, 'token-unknown': 40 } })
        expect(h.relay.rateLimited()).toEqual({ total: 0, lastHour: 0, byScope: { session: 0, address: 0 } })
        // An hour later they are last hour's.
        h.clock.now += 61 * 60_000
        expect(h.relay.refusedWithoutToken()).toEqual({ total: 80, lastHour: 0, byReason: { 'no-token': 40, 'token-unknown': 40 } })
        // A token that was one once is kept as a row: it says which session.
        h.relay.revokeSession('s1')
        expect((await refusal(await call(h, request(token, 'claude', WORK, MESSAGES), 'claude', WORK, MESSAGES))).status).toBe(401)
        expect(h.relay.refusedWithoutToken().total).toBe(81)
    })

    it('a flood without any token, from the address every session has behind the hub\'s reverse proxy, going faster than the refill for longer than the burst lasts, does not take the entry away from a session', async () => {
        const h = make({ tokenIdleMs: 60_000 })
        h.connect('m-work')
        const token = h.token('s1', 'm-home', [[WORK, 'claude']])
        const proxy = { address: '127.0.0.1' }
        const legit = async (): Promise<number> => {
            h.relay.touch('s1')
            return statusOf(await call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES, proxy))
        }
        // Before the flood: the session's call goes through.
        expect(await legit()).toBe(200)
        // The flood: no token at all, a fifth over the refill rate (what six sources at the hub's own per-source limit of 20 a second make), long enough to drain any burst.
        const perSecond = Math.round(MODEL_CALL_ADDRESS_RATE.perSecond * 1.2)
        const seconds = Math.ceil(MODEL_CALL_ADDRESS_RATE.burst / (perSecond - MODEL_CALL_ADDRESS_RATE.perSecond)) + 3
        const seen: number[] = []
        for (let second = 0; second < seconds; second += 1) {
            h.clock.now += 1_000
            for (let index = 0; index < perSecond; index += 1) expect([401, 429]).toContain(await statusOf(await call(h, request(undefined, 'claude', WORK, MESSAGES), 'claude', WORK, MESSAGES, proxy)))
            // The session's one honest call in that second.
            seen.push(await legit())
        }
        expect(perSecond).toBeGreaterThan(MODEL_CALL_ADDRESS_RATE.perSecond)
        // Every one of them went through: the flood spent nothing the session needed.
        expect(seen).toEqual(Array.from({ length: seconds }, () => 200))
        // The flood was answered — refused, and past its own allowance rate-limited — and none of it is a row.
        expect(h.relay.refusedWithoutToken().total).toBeGreaterThan(0)
        expect(h.relay.rateLimited().byScope.address).toBeGreaterThan(0)
        expect(rows(h).filter((row) => row.sessionId === null)).toEqual([])
    }, 30_000)

    it('more calls than the entry takes from one session, or from one address, are answered 429 with a code — counted, not kept — and an honest pace never meets it', async () => {
        const h = make({ tokenIdleMs: 60_000 })
        h.connect('m-work')
        const token = h.token('s1', 'm-home', [[WORK, 'claude']])
        const other = h.token('s2', 'm-home', [[WORK, 'claude']])
        const ask = (t: string | undefined, address: string, rest: string = MESSAGES) => call(h, request(t, 'claude', WORK, rest, { body: BODY }), 'claude', WORK, rest, { address })
        // A session: its whole burst at once goes through.
        for (let index = 0; index < 60; index += 1) expect((await ask(token, '203.0.113.7')).status).toBe(200)
        expect(await refusal(await ask(token, '203.0.113.7'))).toEqual({ status: 429, body: { type: 'error', error: { type: 'rate_limit_error', message: 'too many calls from this session', reasonCode: 'rate-limited-session' } } })
        // Not held against another session.
        expect((await ask(other, '203.0.113.7')).status).toBe(200)
        // A second later it may go on: thirty to the second.
        h.clock.now += 1_000
        for (let index = 0; index < 30; index += 1) expect((await ask(token, '203.0.113.7')).status).toBe(200)
        expect((await refusal(await ask(token, '203.0.113.7'))).status).toBe(429)
        // An address: only what its callers that carry a valid token do counts against it. Four fresh sessions, fifty each at once, take its two hundred; a fifth, with its own allowance intact, is told the address is over.
        const fresh = ['s3', 's4', 's5', 's6'].map((id) => h.token(id, 'm-home', [[WORK, 'claude']]))
        for (const t of fresh) for (let index = 0; index < 50; index += 1) expect((await ask(t, '198.51.100.5')).status).toBe(200)
        const fifth = h.token('s7', 'm-home', [[WORK, 'claude']])
        expect(await refusal(await ask(fifth, '198.51.100.5'))).toEqual({ status: 429, body: { type: 'error', error: { type: 'rate_limit_error', message: 'too many calls from this address', reasonCode: 'rate-limited-address' } } })
        // A second later that address has a hundred more, for whoever asks with a valid token.
        h.clock.now += 1_000
        for (let index = 0; index < 60; index += 1) expect((await ask(fifth, '198.51.100.5')).status).toBe(200)
        // Without a valid token a call does not touch that allowance — behind the hub's reverse proxy every caller has one address, and a flood with no token must not take the entry away from the sessions. Such calls have an allowance of their own, half the size, for the flood itself: within it 401 and counted, over it 429 and counted, never a row.
        for (let index = 0; index < 100; index += 1) expect((await statusOf(await ask(undefined, '198.51.100.5')))).toBe(401)
        expect(await refusal(await ask('not-a-token-anyone-was-given', '198.51.100.5'))).toEqual({ status: 429, body: { type: 'error', error: { type: 'rate_limit_error', message: 'too many calls from this address', reasonCode: 'rate-limited-address' } } })
        expect(h.relay.refusedWithoutToken()).toEqual({ total: 100, lastHour: 100, byReason: { 'no-token': 100 } })
        // The sessions behind that address go on as if nothing had happened.
        expect((await ask(fresh[0]!, '198.51.100.5')).status).toBe(200)
        // Counted, not kept: no row for any of it, and nothing in the body a page needs a sentence for.
        expect(h.relay.rateLimited()).toEqual({ total: 4, lastHour: 4, byScope: { session: 2, address: 2 } })
        expect(rows(h).filter((row) => row.end === 'refused' && (row.reasonCode === 'rate-limited-session' || row.reasonCode === 'rate-limited-address'))).toEqual([])
        // A caller whose address the hub does not know is a bucket of its own, and no stricter.
        expect((await statusOf(await call(h, request(undefined, 'claude', WORK, MESSAGES), 'claude', WORK, MESSAGES, { address: null })))).toBe(401)
    }, 30_000)
})

describe('what the hub says of the relay when nobody asks', () => {
    const MINUTE = 60_000
    /** The look, and a moment for a word it sends to reach the channel (the sending is not waited for by the hub). */
    const look = async (): Promise<void> => {
        for (const relay of relays) relay.checkAlerts()
        await Promise.resolve()
        await Promise.resolve()
    }

    it('a 404 to count_tokens — an interface a gateway may not have — is written down as it happened and counted apart: no failure to alert on, while any other 404 still is', async () => {
        const notes: string[] = []
        const lines: string[] = []
        const spy = spyOn(console, 'info').mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(' ')) })
        try {
            const h = make({ tokenIdleMs: 60_000, notify: (message) => { notes.push(message) } })
            const work = h.connect('m-work')
            const token = h.token('s1', 'm-home', [[WORK, 'claude']])
            let id = 0
            /** A call the gateway answers with `status` and nothing else. */
            const answered = async (path: string, status: number): Promise<void> => {
                id += 1
                const response = await call(h, request(token, 'claude', WORK, path, { body: BODY }), 'claude', WORK, path)
                h.relay.onMessage(asSocket(work), JSON.stringify({ t: 'head', id, status, headers: {} }))
                h.relay.onMessage(asSocket(work), JSON.stringify({ t: 'end', id }))
                await readAnswer(response.body!)
            }
            for (let index = 0; index < 30; index += 1) await answered('/v1/messages/count_tokens', 404)
            await answered('/v1/messages/count_tokens?beta=true', 404)
            // Written down as it happened: an error, the gateway's 404 — the row as it was before this was told apart.
            expect(rows(h).map((row) => why(row))).toEqual(Array.from({ length: 31 }, () => ({ end: 'error', reason: 'the gateway answered 404', reasonCode: 'gateway-404', status: 404 })))
            // More than enough to alarm — and nothing is said.
            await look()
            expect(notes).toEqual([])
            h.relay.logSummary()
            expect(lines.filter((line) => line.includes('through the entry'))[0]).toContain('31 call(s) through the entry (ok 0, error 31 — 31 of them a 404 from a gateway with no count_tokens interface, refused 0: gateway-404 31); ')
            // The line counts since the line before.
            lines.length = 0
            h.relay.logSummary()
            expect(lines.filter((line) => line.includes('through the entry'))[0]).toContain('(ok 0, error 0, refused 0)')
            // A count_tokens call that is answered went well; one the gateway's key refuses is a failure like any other.
            await answered('/v1/messages/count_tokens', 200)
            await answered('/v1/messages/count_tokens', 401)
            // (The newest rows come first.)
            expect(rows(h).slice(0, 2).map((row) => why(row))).toEqual([{ end: 'error', reason: 'the gateway answered 401', reasonCode: 'gateway-401', status: 401 }, { end: 'ok', reason: null, reasonCode: null, status: 200 }])
            // Twenty-five other 404s: an alert, as before — with that 401.
            for (let index = 0; index < 25; index += 1) await answered('/v1/messages', 404)
            await look()
            expect(notes).toHaveLength(1)
            expect(notes[0]).toMatch(/26 call\(s\) through the entry failed or were refused in the last 10 minutes \(gateway-404 25, gateway-401 1\)/)
        } finally {
            spy.mockRestore()
        }
    })

    it('every fifteen minutes one line says what went through the entry and what became of it — and says it when nothing did', () => {
        const lines: string[] = []
        const spy = spyOn(console, 'info').mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(' ')) })
        try {
            const h = make({ tokenIdleMs: 60_000 })
            h.relay.logSummary()
            const quiet = lines.filter((line) => line.startsWith('[MODEL RELAY] last 15 min:'))
            expect(quiet).toHaveLength(1)
            expect(quiet[0]).toContain('0 call(s) through the entry (ok 0, error 0, refused 0)')
            expect(quiet[0]).toContain('relay sockets: 0 opened, 0 closed, 0 connected now')
            expect(quiet[0]).toContain('audit write failures 0; token file write failures 0')
            const work = h.connect('m-work')
            const token = h.token('s1', 'm-home', [[WORK, 'claude']])
            const refused = async () => statusOf(await call(h, request(token, 'claude', HOME, MESSAGES, { body: BODY }), 'claude', HOME, MESSAGES))
            const failed = async () => {
                const response = await call(h, request(token, 'claude', WORK, MESSAGES, { body: BODY }), 'claude', WORK, MESSAGES)
                h.relay.onMessage(asSocket(work), JSON.stringify({ t: 'error', id: 1, message: 'no', code: 'gateway-unreachable-timeout' }))
                await readAnswer(response.body!)
            }
            void refused
            void failed
            lines.length = 0
            h.relay.logSummary()
            // The line counts since the line before, not since the hub started.
            expect(lines.filter((line) => line.startsWith('[MODEL RELAY] last 15 min:'))).toHaveLength(1)
            expect(lines.at(-1)).toContain('0 call(s) through the entry (ok 0, error 0, refused 0)')
            expect(lines.at(-1)).toContain('relay sockets: 1 opened, 0 closed, 1 connected now')
        } finally {
            spy.mockRestore()
        }
    })

    it('when much goes wrong at once the hub says so once, through the channel it was given — not again within half an hour, and not at all when told not to', async () => {
        let online = true
        const notes: string[] = []
        const h = make({ tokenIdleMs: 60_000, isMachineOnline: () => online, notify: (message) => { notes.push(message) }, reconnectWaitMs: 0 })
        // The other two holders of keys have their relay sockets connected throughout (see the next test for one that has not).
        h.connect('m-home')
        h.connect('m-ds')
        const token = h.token('s1', 'm-home', [[WORK, 'claude']])
        // Twenty-five calls, each refused: the machine is online, its relay socket is not there.
        const flood = async (): Promise<void> => {
            // The session is in use (a prompt reached it): its token is not idle.
            h.relay.touch('s1')
            for (let index = 0; index < 25; index += 1) expect((await statusOf(await call(h, request(token, 'claude', WORK, MESSAGES), 'claude', WORK, MESSAGES)))).toBe(503)
        }
        await flood()
        // Nothing is said before the look.
        expect(notes).toEqual([])
        await look()
        expect(notes).toHaveLength(1)
        expect(notes[0]).toMatch(/25 call\(s\) through the entry failed or were refused in the last 10 minutes/)
        expect(notes[0]).toMatch(/holder-relay-disconnected 25/)
        expect(notes[0]).not.toContain(token)
        // The same again five minutes later: said once in half an hour. (The machine has now been online five
        // minutes without its relay socket, from the hub's start: that is its own word, said once here.)
        h.clock.now += 5 * MINUTE
        await flood()
        await look()
        expect(notes).toHaveLength(2)
        expect(notes[1]).toMatch(/machine m-work has been online for 5 minutes without its relay socket connected/)
        // Half an hour after that, still going wrong: said again — both things, each on its own count of half an hour.
        h.clock.now += 31 * MINUTE
        await flood()
        await look()
        expect(notes).toHaveLength(4)
        expect(notes[2]).toMatch(/failed or were refused in the last 10 minutes/)
        expect(notes[3]).toMatch(/machine m-work has been online for 36 minutes without its relay socket connected/)
        // A holder machine that is online for five minutes with no relay socket is its own word.
        notes.length = 0
        const work = h.connect('m-work')
        await look()
        expect(notes).toEqual([])
        h.disconnect(work, 1006, '')
        h.clock.now += 4 * MINUTE
        await look()
        expect(notes).toEqual([])
        h.clock.now += 2 * MINUTE
        // Six minutes after this close, but said six minutes ago for the same machine: not again within half an hour.
        await look()
        expect(notes).toHaveLength(0)
        h.clock.now += 10 * MINUTE
        await look()
        expect(notes).toHaveLength(0)
        // Back: forgotten, and not said again unless it goes the same way anew.
        const back = h.connect('m-work')
        h.clock.now += 25 * MINUTE
        await look()
        expect(notes).toHaveLength(0)
        h.disconnect(back, 1006, '')
        h.clock.now += 6 * MINUTE
        // Half an hour past its last saying, and gone the same way anew: said again.
        await look()
        expect(notes).toHaveLength(1)
        expect(notes[0]).toMatch(/machine m-work has been online for 6 minutes without its relay socket connected/)
        // A machine that is simply offline is not news.
        notes.length = 0
        h.connect('m-work')
        h.disconnect(h.connect('m-work'), 1006, '')
        online = false
        h.clock.now += 40 * MINUTE
        await look()
        expect(notes).toEqual([])
        // Told not to, the hub says nothing.
        online = true
        h.clock.now += 40 * MINUTE
        await flood()
        process.env.BERRY_MODEL_RELAY_ALERTS = 'off'
        try {
            await look()
            expect(notes).toEqual([])
        } finally {
            delete process.env.BERRY_MODEL_RELAY_ALERTS
        }
        // (The machine's relay socket came back meanwhile: only the failed calls are news.)
        h.connect('m-work')
        await look()
        expect(notes).toHaveLength(1)
        expect(notes[0]).toMatch(/failed or were refused in the last 10 minutes/)
    }, 30_000)

    it('a holder machine that is online from the hub\'s start on and never connects its relay socket is said after five minutes, as one whose socket closed is — the hub\'s own restart is when that begins', async () => {
        const notes: string[] = []
        const h = make({ tokenIdleMs: 60_000, isMachineOnline: (machineId) => machineId === 'm-work', notify: (message) => { notes.push(message) } })
        // The hub has just (re)started: the catalog told it which machines hold keys, and this one has no relay socket.
        h.clock.now += 4 * MINUTE
        await look()
        expect(notes).toEqual([])
        h.clock.now += 2 * MINUTE
        await look()
        expect(notes).toHaveLength(1)
        expect(notes[0]).toMatch(/machine m-work has been online for 6 minutes without its relay socket connected/)
        // Its socket comes: forgotten. Gone again later: counted from that close.
        h.connect('m-work')
        h.clock.now += 40 * MINUTE
        await look()
        expect(notes).toHaveLength(1)
        h.disconnect(h.connect('m-work'), 1006, '')
        h.clock.now += 6 * MINUTE
        await look()
        expect(notes).toHaveLength(2)
        expect(notes[1]).toMatch(/for 6 minutes without its relay socket connected/)
    })

    it('is not said on and on once the catalog is switched off — nothing is relayed then — nor for a machine the catalog no longer has holding a key', async () => {
        const notes: string[] = []
        const h = make({ tokenIdleMs: 60_000, isMachineOnline: () => true, notify: (message) => { notes.push(message) } })
        // Three holders of keys, none with a relay socket, all online: said once each.
        h.clock.now += 6 * MINUTE
        await look()
        expect(notes.filter((message) => /relay socket/.test(message)).map((message) => message.match(/machine (\S+)/)![1]).sort()).toEqual(['m-ds', 'm-home', 'm-work'])
        // The owner switches the catalog off: what the catalog service does.
        h.relay.setCatalog(null)
        h.relay.revokeAll()
        notes.length = 0
        h.clock.now += 31 * MINUTE
        await look()
        expect(notes).toEqual([])
        // The catalog back, without the company machine holding anything: it is not news any more; the other two still are, once.
        const whole = catalog()
        h.relay.setCatalog({ ...whole, machines: { ...whole.machines, 'm-work': { name: 'Work', collectedAt: 1 } }, sources: whole.sources.map((source) => (source.id === WORK ? { ...source, claude: undefined } : source)) } as unknown as ModelCatalog)
        notes.length = 0
        h.clock.now += 31 * MINUTE
        await look()
        expect(notes.filter((message) => /relay socket/.test(message)).map((message) => message.match(/machine (\S+)/)![1]).sort()).toEqual(['m-ds', 'm-home'])
    })

    it('a machine is named as the hub names it, with its id, in what is sent: nothing else of it', async () => {
        const notes: string[] = []
        const h = make({ tokenIdleMs: 60_000, isMachineOnline: (machineId) => machineId === 'm-work' || machineId === 'm-ds', machineName: (machineId) => (machineId === 'm-work' ? 'Work laptop' : null), notify: (message) => { notes.push(message) } })
        h.connect('m-ds')
        const work = h.connect('m-work')
        h.disconnect(work, 1006, '')
        h.clock.now += 6 * MINUTE
        await look()
        expect(notes).toHaveLength(1)
        expect(notes[0]).toMatch(/^machine Work laptop \(m-work\) has been online for 6 minutes without its relay socket connected/)
        // A machine the hub has no name for is its id.
        notes.length = 0
        const dsBox = h.connect('m-ds')
        h.disconnect(dsBox, 1006, '')
        h.clock.now += 6 * MINUTE
        await look()
        expect(notes).toHaveLength(1)
        expect(notes[0]).toMatch(/^machine m-ds has been online for 6 minutes without its relay socket connected/)
    })

    it('a hub that was given no channel, or one that fails, goes on: the word is in the log either way', async () => {
        const lines: string[] = []
        const warn = spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(' ')) })
        const failing = make({ tokenIdleMs: 60_000, notify: () => { throw new Error('no signal') } })
        const token = failing.token('s1', 'm-home', [[WORK, 'claude']])
        for (let index = 0; index < 25; index += 1) await statusOf(await call(failing, request(token, 'claude', WORK, MESSAGES), 'claude', WORK, MESSAGES))
        failing.relay.checkAlerts()
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
        expect(lines.filter((line) => line.includes('could not send') && line.includes('failed or were refused in the last 10 minutes'))).toHaveLength(1)
        warn.mockRestore()
    })
})

describe('end-to-end zstd zero-decompression passthrough and capability negotiation (R3-07)', () => {
    it('tracks runner hello caps, advertises X-Berry-Relay-Caps, passes compressed req & DATA_ZSTD downstream zero-decompress, and skips JSON.parse when X-Berry-Relay-Model is present', async () => {
        const h = make()
        const work = h.connect('m-work')
        h.relay.onMessage(asSocket(work), JSON.stringify({ t: 'hello', caps: ['req-zstd', 'down-zstd'] }))
        const token = h.token('s1', 'm-home', [[WORK, 'claude']])

        const rawReqJson = JSON.stringify({ model: 'qwen4-max', messages: [{ role: 'user', content: 'context '.repeat(1200) }] })
        const rawReqBytes = utf8.encode(rawReqJson)
        const compressedReq = Bun.zstdCompressSync(rawReqBytes, { level: 3 })
        expect(compressedReq.byteLength).toBeLessThan(rawReqBytes.byteLength)

        const parseSpy = spyOn(JSON, 'parse')
        const response = await call(h, request(token, 'claude', WORK, MESSAGES, {
            body: compressedReq,
            headers: {
                'content-type': 'application/json',
                [MODEL_RELAY_BODY_ENCODING_HEADER]: 'zstd',
                [MODEL_RELAY_RAW_BYTES_HEADER]: String(rawReqBytes.byteLength),
                [MODEL_RELAY_MODEL_HEADER]: 'qwen4-max',
                [MODEL_RELAY_ACCEPT_ENCODING_HEADER]: 'zstd',
            },
        }), 'claude', WORK, MESSAGES)
        // Hub must NOT JSON.parse the request body when X-Berry-Relay-Model is provided.
        expect(parseSpy).not.toHaveBeenCalled()
        parseSpy.mockRestore()

        expect(response.status).toBe(200)
        expect(response.headers.get(MODEL_RELAY_CAPS_HEADER)).toBe('req-zstd,down-zstd')

        // Open frame carries bodyEncoding, rawBodyBytes, model, acceptDownZstd and strips x-berry-relay-* headers.
        const openFrame = said(work).find((frame) => frame.t === 'open')
        expect(openFrame).toMatchObject({
            t: 'open',
            id: 1,
            bodyBytes: compressedReq.byteLength,
            bodyEncoding: 'zstd',
            rawBodyBytes: rawReqBytes.byteLength,
            model: 'qwen4-max',
            acceptDownZstd: true,
        })
        expect(Object.keys((openFrame as unknown as { headers: Record<string, string> }).headers).some((k) => k.startsWith('x-berry-relay-'))).toBe(false)

        // Binary body sent to Runner is the exact compressed bytes verbatim (zero decompression on Hub).
        expect(sent(work)).toEqual([binaryFrame(1, compressedReq)])

        // Downstream: Runner sends uncompressed 1st chunk + bit-31 zstd compressed 2nd chunk.
        const rawDown1 = 'event: message_start\ndata: {}\n\n'
        const rawDown2 = 'event: delta\ndata: ' + 'token-chunk '.repeat(200) + '\n\n'
        const compressedDown2 = Bun.zstdCompressSync(utf8.encode(rawDown2), { level: 1 })
        h.relay.onMessage(asSocket(work), JSON.stringify({ t: 'head', id: 1, status: 200, headers: { 'content-type': 'text/event-stream' } }))
        h.relay.onMessage(asSocket(work), binaryFrame(1, rawDown1))
        h.relay.onMessage(asSocket(work), binaryFrame((1 | MODEL_RELAY_WS_ZSTD_BIT) >>> 0, compressedDown2))
        h.relay.onMessage(asSocket(work), JSON.stringify({ t: 'end', id: 1 }))

        const ans = await readAnswer(response.body!)
        expect(ans.ended).toBe(true)
        expect(ans.frames.map((f) => f.type)).toEqual([
            MODEL_RELAY_FRAME.HEAD,
            MODEL_RELAY_FRAME.DATA,
            MODEL_RELAY_FRAME.DATA_ZSTD,
            MODEL_RELAY_FRAME.END,
        ])
        expect(ans.frames[1]!.payload).toBe(rawDown1)
        expect(Buffer.compare(Buffer.from(ans.frames[2]!.payload as Uint8Array), Buffer.from(compressedDown2))).toBe(0)

        // Audit row records raw uncompressed bytesIn/bytesOut plus compression telemetry.
        expect(rows(h)[0]).toMatchObject({
            model: 'qwen4-max',
            end: 'ok',
            bytesIn: rawReqBytes.byteLength,
            bytesOut: utf8.encode(rawDown1).byteLength + utf8.encode(rawDown2).byteLength,
            reqEncoding: 'zstd',
            wireBytesIn: compressedReq.byteLength,
            downCompressed: true,
        })
    })

    it('rolling-upgrade fallbacks: Hub safely decompresses compressed requests for an old Runner and decompresses bit-31 downstream frames for an old SessionProxy', async () => {
        const h = make()
        // Old runner: never sends `hello` -> no req-zstd / down-zstd caps.
        const oldWork = h.connect('m-work')
        const token = h.token('s1', 'm-home', [[WORK, 'claude']])

        const rawReqJson = JSON.stringify({ model: 'glm-5.4', content: 'fallback '.repeat(800) })
        const rawReqBytes = utf8.encode(rawReqJson)
        const compressedReq = Bun.zstdCompressSync(rawReqBytes, { level: 3 })

        // SessionProxy had stale cache and sent zstd request, WITHOUT X-Berry-Relay-Accept-Encoding.
        const response = await call(h, request(token, 'claude', WORK, MESSAGES, {
            body: compressedReq,
            headers: {
                'content-type': 'application/json',
                [MODEL_RELAY_BODY_ENCODING_HEADER]: 'zstd',
                [MODEL_RELAY_RAW_BYTES_HEADER]: String(rawReqBytes.byteLength),
                [MODEL_RELAY_MODEL_HEADER]: 'glm-5.4',
            },
        }), 'claude', WORK, MESSAGES)
        expect(response.status).toBe(200)
        // Old runner -> no X-Berry-Relay-Caps header so SessionProxy clears its stale cache.
        expect(response.headers.get(MODEL_RELAY_CAPS_HEADER)).toBeNull()

        // Old runner receives uncompressed body with no bodyEncoding / acceptDownZstd fields.
        const openFrame = said(oldWork).find((frame) => frame.t === 'open') as Record<string, unknown>
        expect(openFrame.bodyBytes).toBe(rawReqBytes.byteLength)
        expect(openFrame.bodyEncoding).toBeUndefined()
        expect(openFrame.acceptDownZstd).toBeUndefined()
        expect(sent(oldWork)).toEqual([binaryFrame(1, rawReqBytes)])

        // Even if a runner sends a bit-31 zstd downstream frame to an old SessionProxy (no acceptDownZstd), Hub decompresses into plain DATA.
        const rawDown = 'data: ' + 'legacy-proxy-ok '.repeat(150) + '\n\n'
        const compressedDown = Bun.zstdCompressSync(utf8.encode(rawDown), { level: 1 })
        h.relay.onMessage(asSocket(oldWork), JSON.stringify({ t: 'head', id: 1, status: 200, headers: { 'content-type': 'text/event-stream' } }))
        h.relay.onMessage(asSocket(oldWork), binaryFrame((1 | MODEL_RELAY_WS_ZSTD_BIT) >>> 0, compressedDown))
        h.relay.onMessage(asSocket(oldWork), JSON.stringify({ t: 'end', id: 1 }))

        const ans = await readAnswer(response.body!)
        expect(ans.ended).toBe(true)
        expect(ans.frames).toEqual([
            { type: MODEL_RELAY_FRAME.HEAD, payload: { status: 200, headers: { 'content-type': 'text/event-stream' } } },
            { type: MODEL_RELAY_FRAME.DATA, payload: rawDown },
            { type: MODEL_RELAY_FRAME.END, payload: {} },
        ])
    })

    it('rejects oversized raw-bytes headers, corrupt zstd frames, mismatched raw-bytes, and Zip-Bomb headers before forwarding to Runner', async () => {
        const h = make()
        const work = h.connect('m-work')
        h.relay.onMessage(asSocket(work), JSON.stringify({ t: 'hello', caps: ['req-zstd', 'down-zstd'] }))
        const token = h.token('s1', 'm-home', [[WORK, 'claude']])
        const validCompressed = Bun.zstdCompressSync(utf8.encode('hello'.repeat(100)), { level: 1 })

        // 1) X-Berry-Relay-Raw-Bytes > 32 MiB -> 413.
        const r1 = await call(h, request(token, 'claude', WORK, MESSAGES, {
            body: validCompressed,
            headers: {
                [MODEL_RELAY_BODY_ENCODING_HEADER]: 'zstd',
                [MODEL_RELAY_RAW_BYTES_HEADER]: String(MODEL_RELAY_MAX_BODY_BYTES + 1),
            },
        }), 'claude', WORK, MESSAGES)
        expect(r1.status).toBe(413)
        expect(r1.headers.get(MODEL_RELAY_CAPS_HEADER)).toBe('req-zstd,down-zstd')

        // 2) Corrupt non-zstd bytes -> 400.
        const r2 = await call(h, request(token, 'claude', WORK, MESSAGES, {
            body: new Uint8Array([1, 2, 3, 4, 5, 6]),
            headers: {
                [MODEL_RELAY_BODY_ENCODING_HEADER]: 'zstd',
                [MODEL_RELAY_RAW_BYTES_HEADER]: '6',
            },
        }), 'claude', WORK, MESSAGES)
        expect(r2.status).toBe(400)

        // 3) Synthetic zstd header declaring 64 MiB Frame_Content_Size (Zip-Bomb) -> 413.
        const bomb = new Uint8Array(16)
        bomb.set([0x28, 0xb5, 0x2f, 0xfd, 0xe0], 0)
        new DataView(bomb.buffer).setUint32(5, 64 * 1024 * 1024, true)
        const r3 = await call(h, request(token, 'claude', WORK, MESSAGES, {
            body: bomb,
            headers: {
                [MODEL_RELAY_BODY_ENCODING_HEADER]: 'zstd',
                [MODEL_RELAY_RAW_BYTES_HEADER]: '100',
            },
        }), 'claude', WORK, MESSAGES)
        expect(r3.status).toBe(413)

        // 4) Spoofed raw-bytes mismatch against valid zstd Frame_Content_Size -> 400.
        const r4 = await call(h, request(token, 'claude', WORK, MESSAGES, {
            body: validCompressed,
            headers: {
                [MODEL_RELAY_BODY_ENCODING_HEADER]: 'zstd',
                [MODEL_RELAY_RAW_BYTES_HEADER]: '12',
            },
        }), 'claude', WORK, MESSAGES)
        expect(r4.status).toBe(400)

        // None of the invalid/bomb requests were ever forwarded to the Runner.
        expect(said(work).filter((frame) => frame.t === 'open')).toEqual([])
    })
})

