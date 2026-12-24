import { constants as zlibConstants, zstdCompressSync as nodeZstdCompressSync, zstdDecompressSync as nodeZstdDecompressSync } from 'node:zlib'
import { MODEL_RELAY_FRAME, MODEL_RELAY_MAX_BODY_BYTES, parseZstdFrameContentSize } from '@berry/protocol/modelCatalog'

/** The content type the hub's entry answers with: the gateway's answer in frames, not its bytes as they are. */
export const MODEL_RELAY_CONTENT_TYPE = 'application/vnd.berry.model-relay'

/** Whether the current JS runtime supports synchronous zstd compression and bounded decompression. */
export function hasZstdSupport(): boolean {
    const bunOk = typeof Bun !== 'undefined' && typeof Bun.zstdCompressSync === 'function'
    const nodeOk = typeof nodeZstdCompressSync === 'function' && typeof nodeZstdDecompressSync === 'function'
    return (bunOk || nodeOk) && typeof nodeZstdDecompressSync === 'function'
}

/** Compress `input` with zstd at `level` (uses `Bun.zstdCompressSync` on Bun, `node:zlib` on Node). */
export function zstdCompressRelay(input: Uint8Array, level: number): Uint8Array | null {
    if (typeof Bun !== 'undefined' && typeof Bun.zstdCompressSync === 'function') {
        return Bun.zstdCompressSync(input, { level })
    }
    if (typeof nodeZstdCompressSync === 'function') {
        const buf = nodeZstdCompressSync(input, { params: { [zlibConstants.ZSTD_c_compressionLevel]: level } })
        return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
    }
    return null
}

/**
 * Validate RFC 8878 `Frame_Content_Size` against `maxBytes` before decompressing,
 * then run bounded native decompression so Zip-Bombs (declared or streamed) cannot blow memory.
 */
export function safeZstdDecompressRelay(input: Uint8Array, maxBytes: number = MODEL_RELAY_MAX_BODY_BYTES): Uint8Array {
    const info = parseZstdFrameContentSize(input)
    if (!info.valid) {
        throw new Error('invalid compressed relay frame')
    }
    if (info.contentSize !== null && info.contentSize > maxBytes) {
        throw new Error(`compressed relay frame declared size (${info.contentSize}) exceeds limit (${maxBytes})`)
    }
    const out = nodeZstdDecompressSync(input, { maxOutputLength: maxBytes })
    if (out.byteLength > maxBytes) {
        throw new Error(`decompressed relay frame size (${out.byteLength}) exceeds limit (${maxBytes})`)
    }
    return new Uint8Array(out.buffer, out.byteOffset, out.byteLength)
}

const HEADER = 'content-type'
const INITIAL_BUFFER_BYTES = 4096
const STREAM_HIGH_WATER_MARK = 16
const u32At = (bytes: Uint8Array, at: number): number => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(at)

function isAbortError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false
    return (error as { name?: unknown }).name === 'AbortError'
}

function toAbortError(reason: unknown): Error {
    if (reason instanceof Error) {
        if (reason.name === 'AbortError') return reason
        const err = new Error(reason.message)
        err.name = 'AbortError'
        return err
    }
    const err = new Error(typeof reason === 'string' && reason ? reason : 'The operation was aborted.')
    err.name = 'AbortError'
    return err
}

/**
 * A fetch that understands the hub's framed answer, for the session's proxy.
 *
 * The hub answers a call at once and frames what follows — the gateway's
 * head, its bytes, "still here" notes on a long silence, and how the call
 * ended — because the hub's server closes anything silent for 30 s, and a
 * stream that is cut must never pass for a finished one. This turns such an
 * answer back into an ordinary response: the gateway's bytes come through
 * untouched, the response's status and headers are the gateway's own, a
 * stream that ends without the hub saying it ended well is an error (which
 * makes the proxy cut the agent's connection), and a failure told of before
 * any answer began is an ordinary HTTP error, which agents report at once.
 * Any other response — from the hub or from anywhere else — passes as it is.
 */
export function deframingFetch(real: typeof fetch = fetch, options?: { maxDecompressedFrameBytes?: number }): typeof fetch {
    const maxDecompressedFrameBytes = options?.maxDecompressedFrameBytes ?? MODEL_RELAY_MAX_BODY_BYTES
    return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const response = await real(input, init)
        if (response.status !== 200 || (response.headers.get(HEADER) ?? '').toLowerCase() !== MODEL_RELAY_CONTENT_TYPE || !response.body) return response
        const reader = response.body.getReader()
        const decoder = new TextDecoder()
        // Cursor-based growable buffer avoids O(N²) full-buffer copies when
        // multiple frames arrive in one chunk or across many small chunks.
        let buf = new Uint8Array(INITIAL_BUFFER_BYTES)
        let readOffset = 0
        let writeOffset = 0
        let ended = false
        let cancelled = false
        let headResolved = false
        let failure: string | null = null
        let controller!: ReadableStreamDefaultController<Uint8Array>
        let resumePull: (() => void) | null = null
        const head = Promise.withResolvers<{ status: number; headers: Record<string, string> }>()
        const failed = Promise.withResolvers<never>()
        const aborted = Promise.withResolvers<never>()
        const wakePull = (): void => {
            const wake = resumePull
            resumePull = null
            wake?.()
        }
        const body = new ReadableStream<Uint8Array>({
            start(c) { controller = c },
            pull() { wakePull() },
            // The agent gave up: stop asking the hub.
            cancel: () => {
                cancelled = true
                wakePull()
                return reader.cancel().catch(() => undefined)
            },
        }, { highWaterMark: STREAM_HIGH_WATER_MARK })

        const signal = init?.signal
        const onSignalAbort = (): void => {
            const err = toAbortError(signal?.reason)
            cancelled = true
            wakePull()
            aborted.reject(err)
            reader.cancel(err).catch(() => undefined)
        }
        if (signal) {
            if (signal.aborted) {
                onSignalAbort()
            } else {
                signal.addEventListener('abort', onSignalAbort, { once: true })
            }
        }

        const appendChunk = (chunk: Uint8Array): void => {
            const len = chunk.byteLength
            if (len === 0) return
            const available = writeOffset - readOffset
            if (writeOffset + len <= buf.byteLength) {
                buf.set(chunk, writeOffset)
                writeOffset += len
                return
            }
            if (available + len <= buf.byteLength) {
                if (available > 0 && readOffset > 0) {
                    buf.copyWithin(0, readOffset, writeOffset)
                }
                readOffset = 0
                writeOffset = available
                buf.set(chunk, writeOffset)
                writeOffset += len
                return
            }
            let nextCap = Math.max(buf.byteLength * 2, INITIAL_BUFFER_BYTES)
            while (nextCap < available + len) nextCap *= 2
            const next = new Uint8Array(nextCap)
            if (available > 0) next.set(buf.subarray(readOffset, writeOffset), 0)
            next.set(chunk, available)
            buf = next
            readOffset = 0
            writeOffset = available + len
        }

        void (async () => {
            try {
                for (;;) {
                    if (cancelled) break
                    if (headResolved && controller.desiredSize !== null && controller.desiredSize <= 0) {
                        await new Promise<void>((resolve) => { resumePull = resolve })
                        if (cancelled) break
                    }
                    const { done, value } = await reader.read()
                    if (done) break
                    appendChunk(value)
                    for (;;) {
                        const available = writeOffset - readOffset
                        if (available < 5) break
                        const length = u32At(buf, readOffset + 1)
                        if (available < 5 + length) break
                        const type = buf[readOffset]
                        const payload = buf.slice(readOffset + 5, readOffset + 5 + length)
                        readOffset += 5 + length
                        if (type === MODEL_RELAY_FRAME.HEAD) {
                            headResolved = true
                            head.resolve(JSON.parse(decoder.decode(payload)) as { status: number; headers: Record<string, string> })
                        } else if (type === MODEL_RELAY_FRAME.DATA) {
                            controller.enqueue(payload)
                        } else if (type === MODEL_RELAY_FRAME.DATA_ZSTD) {
                            controller.enqueue(safeZstdDecompressRelay(payload, maxDecompressedFrameBytes))
                        } else if (type === MODEL_RELAY_FRAME.END) {
                            ended = true
                        } else if (type === MODEL_RELAY_FRAME.ERROR) {
                            failure = String((JSON.parse(decoder.decode(payload)) as { message?: unknown }).message ?? 'the hub said the call failed')
                            failed.reject(failure)
                        }
                    }
                    if (readOffset === writeOffset) {
                        readOffset = 0
                        writeOffset = 0
                    }
                }
                if (cancelled) {
                    try { controller.close() } catch { /* already closed */ }
                    return
                }
                // An answer that ends before the gateway's head came to nothing: said as a failure, so that nobody waits for a head that will not come.
                if (!ended && !failure) failed.reject('the call through the hub ended before the gateway answered')
                if (failure) controller.error(new Error(`the gateway could not be reached through the hub: ${failure}`))
                else if (!ended) controller.error(new Error('the call through the hub was cut before the gateway said it was done'))
                else controller.close()
            } catch (error) {
                if (signal?.aborted || isAbortError(error)) {
                    const abortErr = isAbortError(error) ? error : toAbortError(signal?.reason)
                    aborted.reject(abortErr)
                    head.reject(abortErr)
                    try { controller.error(abortErr) } catch { /* already closed */ }
                    return
                }
                const message = String((error as Error)?.message ?? error)
                head.reject(error)
                failed.reject(message)
                try { controller.error(error) } catch { /* already closed */ }
                reader.cancel().catch(() => undefined)
            } finally {
                signal?.removeEventListener('abort', onSignalAbort)
            }
        })()
        // Prevent unhandled rejection warnings on whichever race losers reject later.
        head.promise.catch(() => undefined)
        failed.promise.catch(() => undefined)
        aborted.promise.catch(() => undefined)
        // Whichever comes first: the answer's head, caller abort, or the hub saying the call is over before it began.
        const first = await new Promise<{ status: number; headers: Record<string, string> } | { failed: string }>((resolve, reject) => {
            aborted.promise.then(() => undefined, reject)
            head.promise.then(resolve, (error: unknown) => {
                if (signal?.aborted || isAbortError(error)) reject(isAbortError(error) ? error : toAbortError(signal?.reason))
            })
            failed.promise.then(() => undefined, (message: unknown) => resolve({ failed: String(message) }))
        })
        if ('failed' in first) {
            reader.cancel().catch(() => undefined)
            return Response.json({ type: 'error', error: { type: 'api_error', message: `the gateway could not be reached through the hub: ${first.failed}` } }, { status: 502 })
        }
        return new Response(body, { status: first.status, headers: first.headers })
    }) as typeof fetch
}
