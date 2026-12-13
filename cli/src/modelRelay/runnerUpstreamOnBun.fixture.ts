import { createServer, type Socket } from 'node:net'
import { startRunnerRelay } from './runnerRelay'

/**
 * Not a test: the runner relay on Bun, for `runnerUpstreamOnBun.bun.test.ts`.
 *
 * The CLI's other tests run on Node with a stand-in `fetch`; the relay runs on
 * Bun with the real one. Bun keeps an idle timer on the socket of a request
 * (`BUN_CONFIG_HTTP_IDLE_TIMEOUT`, five minutes as shipped; the test that runs
 * this makes it two seconds). Started here with a gateway that begins its
 * answer and then says nothing, it makes two requests and says — in one line of
 * JSON on stdout — what became of each.
 *
 *  1. A plain `fetch`, without the relay: cut by the runtime's timer — or not,
 *     on a Bun that does not know the setting. The timer does not cut at the
 *     idle seconds: it is kept in sweeps four seconds apart, so with two
 *     seconds asked for the request is cut somewhere between four and eight
 *     seconds after its last word (measured, Bun 1.3.14: macOS 4.00 s four
 *     times out of four; a Linux CI runner 7.99 s). It is waited for up to
 *     twenty seconds, and when it cut is what the second request goes by.
 *  2. The same gateway through the relay: the call has waits of its own, and
 *     the runtime's is switched off; a silence longer than the first request
 *     was given — at least SILENCE_MS, and three seconds more than the runtime
 *     took to give up on it — must leave the call on, and the gateway's end
 *     must reach the hub as `end`.
 *
 *   env  BUN_CONFIG_HTTP_IDLE_TIMEOUT  the runtime's idle timer, in seconds (set by the test)
 *   env  SILENCE_MS                    the least the gateway says nothing in the second request (default 6000)
 *   env  CONTROL_WAIT_MS               how long the first request is watched for the runtime to cut it (default 20000)
 */

const IDLE_S = Number(process.env.BUN_CONFIG_HTTP_IDLE_TIMEOUT ?? '0')
const SILENCE_MS = Number(process.env.SILENCE_MS ?? '6000')
const CONTROL_WAIT_MS = Number(process.env.CONTROL_WAIT_MS ?? '20000')
/** How much longer than the runtime's own cut the gateway is silent in the request through the relay. */
const LONGER_THAN_THE_RUNTIME_MS = 3000
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
async function until(what: () => boolean, ms: number): Promise<boolean> {
    const deadline = Date.now() + ms
    while (!what()) {
        if (Date.now() > deadline) return false
        await sleep(10)
    }
    return true
}

interface Answer { firstWordAt: number | null; ended: boolean; cutAfterSilenceMs: number | null; error: string | null }

/** A gateway as raw TCP, speaking just enough of chunked HTTP/1.1: one word for each request, then silence until `finish()` — so that what lets go of the request is seen, not reported. */
async function startGateway(): Promise<{ base: string; finish: () => void; stop: () => Promise<void> }> {
    const sockets = new Set<Socket>()
    let finish: () => void = () => { /* no answer to end yet */ }
    const server = createServer((socket) => {
        sockets.add(socket)
        socket.on('close', () => sockets.delete(socket))
        let got = ''
        let answered = false
        socket.on('data', (chunk: Buffer) => {
            got += chunk.toString('latin1')
            if (answered) return
            const split = got.indexOf('\r\n\r\n')
            if (split < 0) return
            const declared = /content-length:\s*(\d+)/i.exec(got.slice(0, split))
            if (Buffer.byteLength(got.slice(split + 4), 'latin1') < Number(declared?.[1] ?? 0)) return
            answered = true
            socket.write('HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n6\r\nfirst\n\r\n')
            finish = () => { if (!socket.destroyed) socket.end('0\r\n\r\n') }
        })
        socket.on('error', () => { /* the client let go */ })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    return {
        base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
        finish: () => finish(),
        stop: () => new Promise<void>((resolve) => { for (const socket of sockets) socket.destroy(); server.close(() => resolve()) }),
    }
}

/** The session proxy's end of the relay socket, as the hub's server would hand it over; what the runner sends is kept. */
class FakeSocket {
    readyState = 0
    binaryType = ''
    onopen: (() => void) | null = null
    onmessage: ((event: { data: string | ArrayBuffer | Uint8Array }) => void) | null = null
    onclose: ((event: { code: number; reason: string }) => void) | null = null
    onerror: ((event: unknown) => void) | null = null
    readonly sent: Array<string | Uint8Array> = []
    constructor(readonly url: string, readonly headers: Record<string, string>) {}
    send(data: string | ArrayBuffer | Uint8Array): void { this.sent.push(typeof data === 'string' ? data : new Uint8Array(data as ArrayBuffer | Uint8Array).slice()) }
    close(): void { this.readyState = 3 }
    open(): void { this.readyState = 1; this.onopen?.() }
    receiveText(text: string): void { this.onmessage?.({ data: text }) }
    textFrames(): Array<Record<string, unknown>> {
        return this.sent.filter((frame): frame is string => typeof frame === 'string').map((frame) => JSON.parse(frame) as Record<string, unknown>)
    }
    hasDataOf(id: number): boolean {
        return this.sent.some((frame) => typeof frame !== 'string' && frame.byteLength > 4 && new DataView(frame.buffer, frame.byteOffset, 4).getUint32(0) === id)
    }
}

async function plainFetch(base: string): Promise<Answer> {
    const answer: Answer = { firstWordAt: null, ended: false, cutAfterSilenceMs: null, error: null }
    const res = await fetch(`${base}/v1/messages`, { method: 'POST', body: '{}' })
    const reader = res.body!.getReader()
    await reader.read()
    answer.firstWordAt = Date.now()
    const since = Date.now()
    const reading = reader.read().then(
        (read) => ({ kind: 'read' as const, done: read.done }),
        (error: unknown) => ({ kind: 'failed' as const, error: `${(error as Error)?.name ?? ''}: ${(error as Error)?.message ?? ''}` }),
    )
    const outcome = await Promise.race([reading, sleep(CONTROL_WAIT_MS).then(() => ({ kind: 'quiet' as const }))])
    if (outcome.kind === 'quiet') return answer
    answer.cutAfterSilenceMs = Date.now() - since
    if (outcome.kind === 'failed') answer.error = outcome.error
    else answer.ended = outcome.done
    return answer
}

async function throughTheRelay(base: string, finish: () => void, silenceMs: number): Promise<Answer & { frames: string[] }> {
    const { configuration } = await import('@/configuration')
    configuration._setCliApiToken('scratch-token-of-the-relay-fixture')
    const socket = new FakeSocket('ws://127.0.0.1:1/api/runner-relay?machineId=m-scratch', {})
    const relay = startRunnerRelay({
        machineId: 'm-scratch',
        keys: { held: async () => [{ agent: 'dsh', protocol: 'anthropic-messages', baseUrl: base, value: 'sk-scratch-key-of-nobody' }], stamp: async () => 'stamp-1' } as never,
        hubEntry: () => 'http://127.0.0.1:1',
        socketFactory: (() => socket) as never,
    })
    try {
        socket.open()
        const source = { id: 'src_scratch', agent: 'dsh', protocol: 'anthropic-messages', gatewayBase: base }
        socket.receiveText(JSON.stringify({ t: 'register', session: 'sess-scratch', tokenHash: 'hash-scratch', sources: [source] }))
        await sleep(300) // the registration is read before the call comes
        const answer: Answer = { firstWordAt: null, ended: false, cutAfterSilenceMs: null, error: null }
        socket.receiveText(JSON.stringify({ t: 'open', id: 1, session: 'sess-scratch', tokenHash: 'hash-scratch', source, method: 'POST', path: '/v1/messages', headers: {}, bodyBytes: 0, authStyle: 'x-api-key' }))
        if (!(await until(() => socket.hasDataOf(1), 5000))) throw new Error(`the gateway's first word did not come through: ${JSON.stringify(socket.textFrames())}`)
        answer.firstWordAt = Date.now()
        // The gateway says nothing for longer than the runtime took to give up on the plain request.
        await sleep(silenceMs)
        const soFar = socket.textFrames().filter((frame) => frame.id === 1 && frame.t === 'error')
        if (soFar.length > 0) {
            answer.cutAfterSilenceMs = silenceMs
            answer.error = String(soFar[0]!.message ?? '')
            return { ...answer, frames: socket.textFrames().map((frame) => String(frame.t)) }
        }
        finish()
        await until(() => socket.textFrames().some((frame) => frame.id === 1 && (frame.t === 'end' || frame.t === 'error')), 5000)
        answer.ended = socket.textFrames().some((frame) => frame.id === 1 && frame.t === 'end')
        const failure = socket.textFrames().find((frame) => frame.id === 1 && frame.t === 'error')
        answer.error = failure ? String(failure.message ?? '') : null
        return { ...answer, frames: socket.textFrames().map((frame) => String(frame.t)) }
    } finally {
        await relay.stop()
    }
}

async function main(): Promise<void> {
    const gateway = await startGateway()
    try {
        const control = await plainFetch(gateway.base)
        // Longer than the runtime's own cut by a good margin, and SILENCE_MS at the least.
        const silenceMs = Math.max(SILENCE_MS, (control.cutAfterSilenceMs ?? 0) + LONGER_THAN_THE_RUNTIME_MS)
        const relay = await throughTheRelay(gateway.base, gateway.finish, silenceMs)
        console.log(JSON.stringify({ runtime: typeof Bun !== 'undefined' ? Bun.version : null, idleSeconds: IDLE_S, silenceMs, control, relay }))
    } finally {
        await gateway.stop()
    }
}

void main().then(
    () => process.exit(0),
    (error: unknown) => {
        console.log(JSON.stringify({ failure: String((error as Error | null)?.stack ?? error) }))
        process.exit(1)
    },
)
