import { describe, expect, it, vi } from 'vitest'
import { createZstdCompress } from 'node:zlib'
import { MODEL_RELAY_FRAME } from '@berry/protocol/modelCatalog'
import { MODEL_RELAY_CONTENT_TYPE, deframingFetch, safeZstdDecompressRelay, zstdCompressRelay } from './relayFrames'

const encoder = new TextEncoder()

/** One frame as the hub's entry writes it: a type byte, the payload's length (4 bytes, big-endian), the payload. */
function frame(type: number, payload: string | Uint8Array): Uint8Array {
    const bytes = typeof payload === 'string' ? encoder.encode(payload) : payload
    const out = new Uint8Array(5 + bytes.byteLength)
    out[0] = type
    new DataView(out.buffer).setUint32(1, bytes.byteLength)
    out.set(bytes, 5)
    return out
}
const head = (status: number, headers: Record<string, string> = {}): Uint8Array => frame(MODEL_RELAY_FRAME.HEAD, JSON.stringify({ status, headers }))
const data = (text: string): Uint8Array => frame(MODEL_RELAY_FRAME.DATA, text)
const keepAlive = (): Uint8Array => frame(MODEL_RELAY_FRAME.KEEP_ALIVE, '{}')
const end = (): Uint8Array => frame(MODEL_RELAY_FRAME.END, '')
const failure = (message: string): Uint8Array => frame(MODEL_RELAY_FRAME.ERROR, JSON.stringify({ message }))

/** `bytes` cut after each of `sizes` bytes: what arrives in one read from the hub is not a frame. */
function split(bytes: Uint8Array, sizes: number[]): Uint8Array[] {
    const out: Uint8Array[] = []
    let at = 0
    for (const size of sizes) {
        out.push(bytes.slice(at, at + size))
        at += size
    }
    if (at < bytes.byteLength) out.push(bytes.slice(at))
    return out
}
/** Every frame cut into single bytes, one per read. */
const bytewise = (...frames: Uint8Array[]): Uint8Array[] => split(concat(frames), frames.flatMap((f) => Array(f.byteLength).fill(1)))
function concat(parts: Uint8Array[]): Uint8Array {
    const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0))
    let at = 0
    for (const part of parts) {
        out.set(part, at)
        at += part.byteLength
    }
    return out
}

const RELAY_HEADERS = { 'content-type': MODEL_RELAY_CONTENT_TYPE, 'cache-control': 'no-cache' }

/** A hub whose framed answer is `reads`, one per read from its body. Its `cancel` says whether the answer was let go. */
function framedHub(reads: Uint8Array[]) {
    const state = { cancelled: 0, pulled: 0 }
    const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
            state.pulled += 1
            const next = reads.shift()
            if (next === undefined) controller.close()
            else controller.enqueue(next)
        },
        cancel() {
            state.cancelled += 1
        },
    })
    const response = new Response(stream, { status: 200, headers: RELAY_HEADERS })
    const realFetch = vi.fn(async () => response) as unknown as typeof fetch
    return { realFetch, state, response }
}

/** A hub that answers the head at once and says the rest when the test tells it to. */
function heldOpenHub() {
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const state = { cancelled: 0 }
    const stream = new ReadableStream<Uint8Array>({
        start(c) { controller = c },
        cancel() { state.cancelled += 1 },
    })
    const realFetch = vi.fn(async () => new Response(stream, { status: 200, headers: RELAY_HEADERS })) as unknown as typeof fetch
    return { realFetch, state, say: (...frames: Uint8Array[]) => controller.enqueue(concat(frames)), close: () => controller.close() }
}

async function bodyText(response: Response): Promise<string> {
    return new TextDecoder().decode(new Uint8Array(await response.arrayBuffer()))
}

describe('deframingFetch', () => {
    it('hands on any answer that is not the hub\'s framed one, as it is and with what it was asked', async () => {
        const plain = new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } })
        const refused = new Response('no', { status: 401, headers: { 'content-type': 'text/plain' } })
        const emptyFramed = new Response(null, { status: 200, headers: RELAY_HEADERS })
        const answers = [plain, refused, emptyFramed]
        const seen: Array<{ url: string; init: RequestInit | undefined }> = []
        const realFetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
            seen.push({ url: String(input), init })
            return answers.shift()!
        }) as unknown as typeof fetch
        const fetchThrough = deframingFetch(realFetch)

        const signal = new AbortController().signal
        expect(await fetchThrough('https://hub.example.com/x', { method: 'POST', headers: { a: 'b' }, body: 'hi', signal, redirect: 'manual' })).toBe(plain)
        expect(await fetchThrough('https://gw.example.com/v1/models')).toBe(refused)
        // The framed content type without a body: nothing to deframe.
        expect(await fetchThrough('https://hub.example.com/y')).toBe(emptyFramed)

        expect(seen[0]).toEqual({ url: 'https://hub.example.com/x', init: { method: 'POST', headers: { a: 'b' }, body: 'hi', signal, redirect: 'manual' } })
        expect(seen[1]?.init).toBeUndefined()
        expect(await plain.text()).toBe('{"ok":true}')
    })

    it('turns the framed answer into the gateway\'s own: status and headers from the head, the data in order, the keep-alives dropped', async () => {
        const hub = framedHub([head(201, { 'content-type': 'text/event-stream', 'request-id': 'req_1' }), data('event: message_start\ndata: {}\n\n'), keepAlive(), data('event: message_stop'), end()])
        const response = await deframingFetch(hub.realFetch)('https://hub.example.com/cli/model-call/dsh/src_aaaaaaaa/v1/messages', { method: 'POST' })

        expect(response.status).toBe(201)
        // The gateway's headers, not the hub's own ones that described the framing.
        expect(Object.fromEntries(response.headers)).toEqual({ 'content-type': 'text/event-stream', 'request-id': 'req_1' })
        expect(await bodyText(response)).toBe('event: message_start\ndata: {}\n\nevent: message_stop')
    })

    it('reads frames however they are cut: several in one read, or one across many', async () => {
        const frames = [head(200, { 'content-type': 'application/json' }), data('{"id":"'), data('msg_1","content":[]}'), end()]
        const whole = await deframingFetch(framedHub([concat(frames)]).realFetch)('https://hub.example.com/x')
        expect(await bodyText(whole)).toBe('{"id":"msg_1","content":[]}')

        const bytewiseReads = bytewise(...frames)
        const piecewise = await deframingFetch(framedHub(bytewiseReads).realFetch)('https://hub.example.com/x')
        expect(await bodyText(piecewise)).toBe('{"id":"msg_1","content":[]}')

        // Cuts that do not line up with anything: 3 bytes, then 7 at a time.
        const odd = split(concat(frames), [3, 7, 7, 7, 7, 7, 7, 7])
        const oddReads = await deframingFetch(framedHub(odd).realFetch)('https://hub.example.com/x')
        expect(await bodyText(oddReads)).toBe('{"id":"msg_1","content":[]}')
    })

    it('carries bytes that are not text untouched, and an empty data frame as nothing', async () => {
        const bytes = new Uint8Array([0, 255, 10, 13, 194, 169, 240, 159, 152])
        const response = await deframingFetch(framedHub([head(200), frame(MODEL_RELAY_FRAME.DATA, new Uint8Array()), frame(MODEL_RELAY_FRAME.DATA, bytes), end()]).realFetch)('https://hub.example.com/x')
        expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([...bytes])
    })

    it('answers as soon as the head is in, and streams what comes after it', async () => {
        const hub = heldOpenHub()
        const pending = deframingFetch(hub.realFetch)('https://hub.example.com/x')
        hub.say(head(200, { 'content-type': 'text/event-stream' }))
        const response = await pending
        expect(response.status).toBe(200)

        const reader = response.body!.getReader()
        hub.say(data('first'))
        const first = await reader.read()
        expect(new TextDecoder().decode(first.value)).toBe('first')

        // As the hub does: END, then the stream closes.
        hub.say(data('second'), end())
        hub.close()
        const second = await reader.read()
        expect(new TextDecoder().decode(second.value)).toBe('second')
        expect((await reader.read()).done).toBe(true)
    })

    it('a failure told of before any answer began is an ordinary 502', async () => {
        // As the hub does: the failure frame, then the stream closes.
        const hub = framedHub([failure("the machine holding this gateway's key went away")])
        const response = await deframingFetch(hub.realFetch)('https://hub.example.com/x', { method: 'POST' })
        expect(response.status).toBe(502)
        expect(await response.json()).toEqual({
            type: 'error',
            error: { type: 'api_error', message: "the gateway could not be reached through the hub: the machine holding this gateway's key went away" },
        })
    })

    it('a failure frame that carries no message still says the call failed', async () => {
        const response = await deframingFetch(framedHub([frame(MODEL_RELAY_FRAME.ERROR, '{}')]).realFetch)('https://hub.example.com/x')
        expect(response.status).toBe(502)
        expect(await response.json()).toMatchObject({ error: { message: 'the gateway could not be reached through the hub: the hub said the call failed' } })
    })

    it('a failure after the head makes the body fail, with whatever came before it', async () => {
        const response = await deframingFetch(framedHub([head(200, { 'content-type': 'text/event-stream' }), data('partial'), failure('the gateway dropped the connection')]).realFetch)('https://hub.example.com/x')
        expect(response.status).toBe(200)
        const text = bodyText(response)
        await expect(text).rejects.toThrow('the gateway could not be reached through the hub: the gateway dropped the connection')
    })

    it('a stream the hub ends without saying the call ended is an error, never a finished answer', async () => {
        // Cut after some data: what came is not a whole answer.
        const cut = await deframingFetch(framedHub([head(200, { 'content-type': 'application/json' }), data('{"id":"msg_1"')]).realFetch)('https://hub.example.com/x')
        expect(cut.status).toBe(200)
        await expect(bodyText(cut)).rejects.toThrow('the call through the hub was cut before the gateway said it was done')

        // Ended right after the head: nothing came.
        const nothing = await deframingFetch(framedHub([head(200)]).realFetch)('https://hub.example.com/x')
        await expect(bodyText(nothing)).rejects.toThrow('the call through the hub was cut before the gateway said it was done')
    })

    it('a read that fails after the head makes the body fail', async () => {
        let pulled = 0
        const stream = new ReadableStream<Uint8Array>({
            pull(controller) {
                pulled += 1
                // The head, then the connection to the hub breaks.
                if (pulled === 1) controller.enqueue(head(200, { 'content-type': 'application/json' }))
                else controller.error(new Error('socket hang up'))
            },
        })
        const realFetch = (async () => new Response(stream, { status: 200, headers: RELAY_HEADERS })) as unknown as typeof fetch
        const response = await deframingFetch(realFetch)('https://hub.example.com/x')
        expect(response.status).toBe(200)
        await expect(bodyText(response)).rejects.toThrow('socket hang up')
    })

    it('a read that fails before the head is a 502', async () => {
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.error(new Error('socket hang up'))
            },
        })
        const realFetch = (async () => new Response(stream, { status: 200, headers: RELAY_HEADERS })) as unknown as typeof fetch
        const response = await deframingFetch(realFetch)('https://hub.example.com/x')
        expect(response.status).toBe(502)
        expect(await response.json()).toMatchObject({ type: 'error', error: { type: 'api_error', message: 'the gateway could not be reached through the hub: socket hang up' } })
    })

    it('a head that is not what it should be is a 502, not a crash', async () => {
        const response = await deframingFetch(framedHub([frame(MODEL_RELAY_FRAME.HEAD, 'not json')]).realFetch)('https://hub.example.com/x')
        expect(response.status).toBe(502)
        expect(response.headers.get('content-type')).toBe('application/json')
    })

    it('cancelling the body stops reading the hub', async () => {
        const hub = heldOpenHub()
        const pending = deframingFetch(hub.realFetch)('https://hub.example.com/x')
        hub.say(head(200, { 'content-type': 'text/event-stream' }), data('first'))
        const response = await pending
        const reader = response.body!.getReader()
        expect(new TextDecoder().decode((await reader.read()).value)).toBe('first')

        // The agent gave up: the hub's answer is cancelled, not drained.
        await reader.cancel()
        await vi.waitFor(() => expect(hub.state.cancelled).toBe(1))
        expect((await reader.read()).done).toBe(true)
    })

    it('a call the agent gives up on in the middle of the answer is let go cleanly — the agent is gone — and the hub is no longer read', async () => {
        const hub = heldOpenHub()
        const agent = new AbortController()
        const pending = deframingFetch(hub.realFetch)('https://hub.example.com/x', { signal: agent.signal })
        hub.say(head(200, { 'content-type': 'text/event-stream' }), data('first'))
        const response = await pending
        const reader = response.body!.getReader()
        expect(new TextDecoder().decode((await reader.read()).value)).toBe('first')

        // The agent cancels (the signal the session's proxy holds for the turn): this is not the hub's doing.
        // What is left of the answer is let go and the body simply ends; nobody is reading it any more.
        agent.abort()
        await vi.waitFor(() => expect(hub.state.cancelled).toBe(1))
        expect((await reader.read()).done).toBe(true)
    })

    it('the hub trailing off in the middle of the answer, by contrast, makes the body fail rather than end', async () => {
        // (Said next to the test above so that the two are not confused: a hub that trails off is an error.)
        const hub = heldOpenHub()
        const pending = deframingFetch(hub.realFetch)('https://hub.example.com/x')
        hub.say(head(200, { 'content-type': 'text/event-stream' }), data('first'))
        const response = await pending
        const reader = response.body!.getReader()
        expect(new TextDecoder().decode((await reader.read()).value)).toBe('first')

        hub.close()
        await expect(reader.read()).rejects.toThrow('the call through the hub was cut before the gateway said it was done')
    })
})

describe('deframingFetch: an answer that ends before any head', () => {
    it('a stream the hub ends before the head is refused, not left waiting forever', async () => {
        const response = await Promise.race([
            deframingFetch(framedHub([]).realFetch)('https://hub.example.com/x'),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 500)),
        ])
        expect(response).not.toBeNull()
        expect(response!.status).toBe(502)
    })

    it('rejects with AbortError instead of returning HTTP 502 when init.signal aborts while awaiting HEAD (OPT-14)', async () => {
        const hub = heldOpenHub()
        const ac = new AbortController()
        const pending = deframingFetch(hub.realFetch)('https://hub.example.com/x', { signal: ac.signal })
        ac.abort(new DOMException('user cancelled', 'AbortError'))
        await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
        await vi.waitFor(() => expect(hub.state.cancelled).toBe(1))
    })

    it('rejects with AbortError when the underlying reader rejects with AbortError before HEAD (OPT-14)', async () => {
        const abortErr = new DOMException('The operation was aborted.', 'AbortError')
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.error(abortErr)
            },
        })
        const realFetch = (async () => new Response(stream, { status: 200, headers: RELAY_HEADERS })) as unknown as typeof fetch
        await expect(deframingFetch(realFetch)('https://hub.example.com/x')).rejects.toMatchObject({ name: 'AbortError' })
    })

    it('decodes large multi-frame payloads efficiently with cursor buffer (OPT-14)', async () => {
        const parts: Uint8Array[] = [head(200, { 'content-type': 'text/plain' })]
        let expected = ''
        for (let i = 0; i < 200; i++) {
            const chunk = `chunk-${i}-${'a'.repeat(50)};`
            expected += chunk
            parts.push(data(chunk))
        }
        parts.push(end())
        const combined = concat(parts)
        // Deliver in uneven 137-byte slices to exercise compaction and growth.
        const slices: Uint8Array[] = []
        for (let off = 0; off < combined.byteLength; off += 137) {
            slices.push(combined.subarray(off, Math.min(off + 137, combined.byteLength)))
        }
        const response = await deframingFetch(framedHub(slices).realFetch)('https://hub.example.com/x')
        expect(response.status).toBe(200)
        expect(await bodyText(response)).toBe(expected)
    })
})

describe('deframingFetch: DATA_ZSTD (R3-07)', () => {
    const dataZstd = (text: string): Uint8Array => {
        const compressed = zstdCompressRelay(encoder.encode(text), 1)
        if (!compressed) throw new Error('zstd unavailable in test runtime')
        return frame(MODEL_RELAY_FRAME.DATA_ZSTD, compressed)
    }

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

    it('decodes mixed DATA and DATA_ZSTD frames transparently across arbitrary chunk boundaries', async () => {
        const first = 'event: message_start\ndata: {"type":"message_start"}\n\n'
        const second = 'event: content_block_delta\ndata: {"text":"' + 'hello world '.repeat(200) + '"}\n\n'
        const third = 'event: message_stop\ndata: {}\n\n'
        const frames = [head(200, { 'content-type': 'text/event-stream' }), data(first), dataZstd(second), keepAlive(), data(third), end()]
        const odd = split(concat(frames), [11, 29, 37, 53, 19])
        const response = await deframingFetch(framedHub(odd).realFetch)('https://hub.example.com/x')
        expect(response.status).toBe(200)
        expect(await bodyText(response)).toBe(first + second + third)
    })

    it('rejects corrupt DATA_ZSTD frames and cancels the upstream reader', async () => {
        const hub = framedHub([head(200), frame(MODEL_RELAY_FRAME.DATA_ZSTD, new Uint8Array([0x00, 0x01, 0x02, 0x03, 0x04, 0x05])), end()])
        const response = await deframingFetch(hub.realFetch)('https://hub.example.com/x')
        expect(response.status).toBe(200)
        await expect(bodyText(response)).rejects.toThrow(/invalid compressed relay frame/)
        await vi.waitFor(() => expect(hub.state.cancelled).toBeGreaterThanOrEqual(1))
    })

    it('rejects Zip-Bomb DATA_ZSTD frames exceeding maxDecompressedFrameBytes (both declared FCS and unknown-FCS streams)', async () => {
        // 1) Declared Frame_Content_Size > maxDecompressedFrameBytes (rejected before decompression).
        const payload = encoder.encode('A'.repeat(4096))
        const compressed = zstdCompressRelay(payload, 1)!
        const declaredBombHub = framedHub([head(200), frame(MODEL_RELAY_FRAME.DATA_ZSTD, compressed), end()])
        const res1 = await deframingFetch(declaredBombHub.realFetch, { maxDecompressedFrameBytes: 1024 })('https://hub.example.com/x')
        await expect(bodyText(res1)).rejects.toThrow(/exceeds limit/)

        // 2) Streamed zstd frame with unknown FCS (no FCS field in header) > maxDecompressedFrameBytes.
        const streamedBomb = await streamCompressNoFcs(payload)
        expect(() => safeZstdDecompressRelay(streamedBomb, 1024)).toThrow()
        const streamedBombHub = framedHub([head(200), frame(MODEL_RELAY_FRAME.DATA_ZSTD, streamedBomb), end()])
        const res2 = await deframingFetch(streamedBombHub.realFetch, { maxDecompressedFrameBytes: 1024 })('https://hub.example.com/x')
        await expect(bodyText(res2)).rejects.toThrow()
    })
})
