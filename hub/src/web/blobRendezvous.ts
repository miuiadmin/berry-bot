import { randomBytes } from 'node:crypto'
import { Hono } from 'hono'

export const BLOB_TICKET_RE = /^[0-9a-f]{64}$/
export const DEFAULT_BLOB_TICKET_TTL_MS = 30_000
export const DEFAULT_BLOB_MAX_BYTES = 64 * 1024 * 1024
export const DEFAULT_MAX_PENDING_BLOB_TICKETS = 256

export type BlobTransferDirection = 'download' | 'upload'

export type BlobTransferErrorCode =
    | 'ticket_not_found'
    | 'ticket_expired'
    | 'ticket_direction_mismatch'
    | 'ticket_already_used'
    | 'ticket_capacity_exceeded'
    | 'blob_too_large'
    | 'invalid_content_length'
    | 'consumer_cancelled'
    | 'producer_aborted'
    | 'not_found'
    | 'transfer_failed'

export class BlobTransferError extends Error {
    readonly code: BlobTransferErrorCode
    readonly status: number

    constructor(code: BlobTransferErrorCode, status: number, message?: string) {
        super(message ?? code)
        this.name = 'BlobTransferError'
        this.code = code
        this.status = status
    }
}

export type BlobStreamMeta = {
    contentType?: string
    contentLength?: number
    fileName?: string
}

export type BlobDownloadPayload = {
    stream: ReadableStream<Uint8Array>
    contentType: string
    contentLength?: number
    fileName?: string
}

export type BlobTransferCompletion = {
    bytes: number
}

export type BlobRendezvousOptions = {
    ttlMs?: number
    defaultMaxBytes?: number
    maxPendingTickets?: number
}

export type CreateTicketOptions = {
    maxBytes?: number
    ttlMs?: number
}

type Deferred<T> = {
    promise: Promise<T>
    resolve: (value: T) => void
    reject: (reason: unknown) => void
}

function createDeferred<T>(): Deferred<T> {
    let resolve!: (value: T) => void
    let reject!: (reason: unknown) => void
    const promise = new Promise<T>((res, rej) => {
        resolve = res
        reject = rej
    })
    // Prevent unhandled rejection noise when caller settles via alternate path.
    promise.catch(() => {})
    return { promise, resolve, reject }
}

type PendingTicket = {
    ticket: string
    direction: BlobTransferDirection
    maxBytes: number
    createdAt: number
    timer: ReturnType<typeof setTimeout>
    producerClaimed: boolean
    consumerClaimed: boolean
    /** Set when producer arrives before consumer. */
    pendingPayload?: BlobDownloadPayload
    /** Set when producer arrives and needs to abort on cleanup before consumer claims. */
    abortPendingProducer?: (err: BlobTransferError) => void
    /** Resolves when consumer obtains the bridged stream. */
    consumerDeferred?: Deferred<BlobDownloadPayload>
    consumerSignal?: AbortSignal
    /** Abort handler attached while waiting for peer. */
    detachConsumerAbort?: () => void
    detachProducerAbort?: () => void
}

function createEmptyReadableStream(): ReadableStream<Uint8Array> {
    return new ReadableStream<Uint8Array>({
        start(controller) {
            controller.close()
        }
    })
}

/**
 * Wraps a source ReadableStream in a pull-driven zero-copy bridge that enforces
 * a hard byte ceiling and propagates cancellation/abort symmetrically between
 * producer and consumer without buffering the full payload in memory.
 */
function bridgeBoundedStream(
    source: ReadableStream<Uint8Array> | null,
    maxBytes: number,
    signals: {
        producerSignal?: AbortSignal
        consumerSignal?: AbortSignal
    }
): {
    stream: ReadableStream<Uint8Array>
    done: Promise<BlobTransferCompletion>
    abort: (error: BlobTransferError) => void
} {
    const completion = createDeferred<BlobTransferCompletion>()
    if (!source) {
        completion.resolve({ bytes: 0 })
        return {
            stream: createEmptyReadableStream(),
            done: completion.promise,
            abort: () => {}
        }
    }

    const reader = source.getReader()
    let bytesTransferred = 0
    let settled = false
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null

    const cleanupListeners = () => {
        signals.producerSignal?.removeEventListener('abort', onProducerAbort)
        signals.consumerSignal?.removeEventListener('abort', onConsumerAbort)
    }

    const settleOk = () => {
        if (settled) return
        settled = true
        cleanupListeners()
        try { reader.releaseLock() } catch {}
        completion.resolve({ bytes: bytesTransferred })
    }

    const settleError = (err: BlobTransferError, errorConsumer: boolean) => {
        if (settled) return
        settled = true
        cleanupListeners()
        void reader.cancel(err).catch(() => {})
        if (errorConsumer && streamController) {
            try { streamController.error(err) } catch {}
        }
        completion.reject(err)
    }

    const onProducerAbort = () => {
        settleError(new BlobTransferError('producer_aborted', 499, 'Blob producer aborted'), true)
    }

    const onConsumerAbort = () => {
        settleError(new BlobTransferError('consumer_cancelled', 499, 'Blob consumer cancelled'), true)
    }

    if (signals.producerSignal?.aborted) {
        onProducerAbort()
    } else if (signals.consumerSignal?.aborted) {
        onConsumerAbort()
    } else {
        signals.producerSignal?.addEventListener('abort', onProducerAbort, { once: true })
        signals.consumerSignal?.addEventListener('abort', onConsumerAbort, { once: true })
    }

    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            streamController = controller
            if (settled) {
                try {
                    controller.error(new BlobTransferError('producer_aborted', 499, 'Blob stream already aborted'))
                } catch {}
            }
        },
        async pull(controller) {
            if (settled) return
            try {
                const { done, value } = await reader.read()
                if (settled) return
                if (done) {
                    settleOk()
                    controller.close()
                    return
                }
                if (!value || value.byteLength === 0) {
                    return
                }
                if (bytesTransferred + value.byteLength > maxBytes) {
                    const err = new BlobTransferError(
                        'blob_too_large',
                        413,
                        `Blob exceeds maximum allowed size (${maxBytes} bytes)`
                    )
                    settleError(err, false)
                    controller.error(err)
                    return
                }
                bytesTransferred += value.byteLength
                controller.enqueue(value)
            } catch (error) {
                const err = error instanceof BlobTransferError
                    ? error
                    : new BlobTransferError(
                        'transfer_failed',
                        502,
                        error instanceof Error ? error.message : 'Blob stream read failed'
                    )
                settleError(err, false)
                try { controller.error(err) } catch {}
            }
        },
        cancel() {
            settleError(new BlobTransferError('consumer_cancelled', 499, 'Blob consumer cancelled'), false)
        }
    })

    return {
        stream,
        done: completion.promise,
        abort: (error: BlobTransferError) => settleError(error, true)
    }
}

function parseContentLength(raw: string | undefined | null): number | undefined | 'invalid' {
    if (raw === undefined || raw === null) return undefined
    const trimmed = raw.trim()
    if (!trimmed) return undefined
    if (!/^\d+$/.test(trimmed)) return 'invalid'
    const parsed = Number(trimmed)
    if (!Number.isSafeInteger(parsed) || parsed < 0) return 'invalid'
    return parsed
}

function decodeHeaderFilename(raw: string | undefined | null): string | undefined {
    if (!raw) return undefined
    const trimmed = raw.trim()
    if (!trimmed) return undefined
    try {
        return decodeURIComponent(trimmed)
    } catch {
        return trimmed
    }
}

/**
 * Lightweight in-memory one-time ticket pipe bridging raw binary HTTP streams
 * directly between a CLI and a web/native client without buffering the payload
 * in Hub RAM or Base64-encoding over Socket.IO.
 */
export class BlobRendezvous {
    private readonly tickets = new Map<string, PendingTicket>()
    private readonly defaultTtlMs: number
    private readonly defaultMaxBytes: number
    private readonly maxPendingTickets: number

    constructor(options: BlobRendezvousOptions = {}) {
        this.defaultTtlMs = options.ttlMs ?? DEFAULT_BLOB_TICKET_TTL_MS
        this.defaultMaxBytes = options.defaultMaxBytes ?? DEFAULT_BLOB_MAX_BYTES
        this.maxPendingTickets = options.maxPendingTickets ?? DEFAULT_MAX_PENDING_BLOB_TICKETS
    }

    get pendingCount(): number {
        return this.tickets.size
    }

    hasTicket(ticket: string): boolean {
        return this.tickets.has(ticket)
    }

    createTicket(direction: BlobTransferDirection, options: CreateTicketOptions = {}): string {
        if (this.tickets.size >= this.maxPendingTickets) {
            throw new BlobTransferError('ticket_capacity_exceeded', 503, 'Too many concurrent blob transfers')
        }
        const ticket = randomBytes(32).toString('hex')
        const maxBytes = options.maxBytes ?? this.defaultMaxBytes
        const ttlMs = options.ttlMs ?? this.defaultTtlMs
        const timer = setTimeout(() => {
            this.expireTicket(ticket)
        }, ttlMs)
        timer.unref?.()

        this.tickets.set(ticket, {
            ticket,
            direction,
            maxBytes,
            createdAt: Date.now(),
            timer,
            producerClaimed: false,
            consumerClaimed: false
        })
        return ticket
    }

    /**
     * Client-side consumer for a `download` ticket (CLI PUT -> client GET).
     * Resolves with the zero-copy `ReadableStream` as soon as the CLI connects
     * and begins streaming `PUT /cli/blob-transfer/:ticket`.
     */
    async consumeDownload(
        ticket: string,
        options: { signal?: AbortSignal } = {}
    ): Promise<BlobDownloadPayload> {
        return await this.consumeTicket(ticket, 'download', options.signal)
    }

    /**
     * Client-side producer for an `upload` ticket (client stream -> CLI GET).
     * Bridges `stream` directly to the CLI's `GET /cli/blob-transfer/:ticket`
     * and resolves once all bytes have been transferred.
     */
    async provideUpload(
        ticket: string,
        stream: ReadableStream<Uint8Array> | null,
        meta: BlobStreamMeta = {},
        options: { signal?: AbortSignal } = {}
    ): Promise<BlobTransferCompletion> {
        return await this.produceTicket(ticket, 'upload', stream, meta, options.signal)
    }

    /**
     * CLI-side producer handler for `PUT /cli/blob-transfer/:ticket` (`download` direction).
     */
    async handleCliPut(
        ticket: string,
        stream: ReadableStream<Uint8Array> | null,
        meta: BlobStreamMeta = {},
        options: { signal?: AbortSignal } = {}
    ): Promise<BlobTransferCompletion> {
        return await this.produceTicket(ticket, 'download', stream, meta, options.signal)
    }

    /**
     * CLI-side consumer handler for `GET /cli/blob-transfer/:ticket` (`upload` direction).
     */
    async handleCliGet(
        ticket: string,
        options: { signal?: AbortSignal } = {}
    ): Promise<BlobDownloadPayload> {
        return await this.consumeTicket(ticket, 'upload', options.signal)
    }

    /**
     * Explicitly fail and burn a pending ticket (e.g. CLI reports 404 or I/O error
     * via `DELETE /cli/blob-transfer/:ticket` so the waiting consumer wakes up immediately).
     */
    failTicket(
        ticket: string,
        error: { code?: BlobTransferErrorCode; status?: number; message?: string } = {}
    ): boolean {
        const entry = this.tickets.get(ticket)
        if (!entry) return false
        const transferError = new BlobTransferError(
            error.code ?? 'transfer_failed',
            error.status ?? 502,
            error.message ?? 'Blob transfer failed'
        )
        this.burnEntry(entry, transferError)
        return true
    }

    cancelTicket(ticket: string): boolean {
        return this.failTicket(ticket, {
            code: 'consumer_cancelled',
            status: 499,
            message: 'Blob transfer cancelled'
        })
    }

    /** Cancel all pending tickets and clear timers (used on server shutdown). */
    dispose(): void {
        const err = new BlobTransferError('transfer_failed', 503, 'Blob rendezvous disposed')
        for (const entry of Array.from(this.tickets.values())) {
            this.burnEntry(entry, err)
        }
    }

    private expireTicket(ticket: string): void {
        const entry = this.tickets.get(ticket)
        if (!entry) return
        this.burnEntry(
            entry,
            new BlobTransferError('ticket_expired', 504, 'Blob transfer ticket expired')
        )
    }

    private burnEntry(entry: PendingTicket, error?: BlobTransferError): void {
        clearTimeout(entry.timer)
        entry.detachConsumerAbort?.()
        entry.detachProducerAbort?.()
        entry.detachConsumerAbort = undefined
        entry.detachProducerAbort = undefined
        this.tickets.delete(entry.ticket)
        if (error) {
            entry.abortPendingProducer?.(error)
            entry.consumerDeferred?.reject(error)
        }
    }

    private async consumeTicket(
        ticket: string,
        expectedDirection: BlobTransferDirection,
        signal?: AbortSignal
    ): Promise<BlobDownloadPayload> {
        if (!BLOB_TICKET_RE.test(ticket)) {
            throw new BlobTransferError('ticket_not_found', 404, 'Invalid blob transfer ticket')
        }
        const entry = this.tickets.get(ticket)
        if (!entry) {
            throw new BlobTransferError('ticket_not_found', 404, 'Blob transfer ticket not found or expired')
        }
        if (entry.direction !== expectedDirection) {
            throw new BlobTransferError('ticket_direction_mismatch', 405, 'Blob transfer direction mismatch')
        }
        if (entry.consumerClaimed) {
            throw new BlobTransferError('ticket_already_used', 409, 'Blob transfer ticket already consumed')
        }
        if (signal?.aborted) {
            const err = new BlobTransferError('consumer_cancelled', 499, 'Blob consumer aborted')
            this.burnEntry(entry, err)
            throw err
        }

        entry.consumerClaimed = true

        // Producer already connected and attached the bounded bridge stream.
        if (entry.pendingPayload) {
            const payload = entry.pendingPayload
            entry.pendingPayload = undefined
            entry.abortPendingProducer = undefined
            // Both peers are now paired; burn the one-time ticket immediately.
            this.burnEntry(entry)
            if (signal) {
                const onAbort = () => {
                    void payload.stream.cancel('consumer_cancelled').catch(() => {})
                }
                if (signal.aborted) {
                    onAbort()
                } else {
                    signal.addEventListener('abort', onAbort, { once: true })
                }
            }
            return payload
        }

        const deferred = createDeferred<BlobDownloadPayload>()
        entry.consumerDeferred = deferred
        entry.consumerSignal = signal

        if (signal) {
            const onAbort = () => {
                const err = new BlobTransferError('consumer_cancelled', 499, 'Blob consumer aborted')
                this.burnEntry(entry, err)
            }
            signal.addEventListener('abort', onAbort, { once: true })
            entry.detachConsumerAbort = () => signal.removeEventListener('abort', onAbort)
        }

        return await deferred.promise
    }

    private async produceTicket(
        ticket: string,
        expectedDirection: BlobTransferDirection,
        stream: ReadableStream<Uint8Array> | null,
        meta: BlobStreamMeta,
        signal?: AbortSignal
    ): Promise<BlobTransferCompletion> {
        if (!BLOB_TICKET_RE.test(ticket)) {
            throw new BlobTransferError('ticket_not_found', 404, 'Invalid blob transfer ticket')
        }
        const entry = this.tickets.get(ticket)
        if (!entry) {
            throw new BlobTransferError('ticket_not_found', 404, 'Blob transfer ticket not found or expired')
        }
        if (entry.direction !== expectedDirection) {
            throw new BlobTransferError('ticket_direction_mismatch', 405, 'Blob transfer direction mismatch')
        }
        if (entry.producerClaimed) {
            throw new BlobTransferError('ticket_already_used', 409, 'Blob transfer ticket already used')
        }
        if (meta.contentLength !== undefined && meta.contentLength > entry.maxBytes) {
            const err = new BlobTransferError(
                'blob_too_large',
                413,
                `Blob exceeds maximum allowed size (${entry.maxBytes} bytes)`
            )
            this.burnEntry(entry, err)
            throw err
        }
        if (signal?.aborted) {
            const err = new BlobTransferError('producer_aborted', 499, 'Blob producer aborted')
            this.burnEntry(entry, err)
            throw err
        }

        entry.producerClaimed = true

        const bridged = bridgeBoundedStream(stream, entry.maxBytes, {
            producerSignal: signal,
            consumerSignal: entry.consumerSignal
        })
        const payload: BlobDownloadPayload = {
            stream: bridged.stream,
            contentType: meta.contentType || 'application/octet-stream',
            ...(meta.contentLength !== undefined ? { contentLength: meta.contentLength } : {}),
            ...(meta.fileName ? { fileName: meta.fileName } : {})
        }

        if (entry.consumerDeferred) {
            const resolveConsumer = entry.consumerDeferred.resolve
            entry.consumerDeferred = undefined
            // Both peers are now paired; burn the one-time ticket immediately so it cannot be replayed.
            this.burnEntry(entry)
            resolveConsumer(payload)
            return await bridged.done
        }

        // Producer arrived before consumer; keep stream ready until consumer claims or TTL expires.
        entry.pendingPayload = payload
        entry.abortPendingProducer = (err) => bridged.abort(err)
        if (signal) {
            const onAbort = () => {
                this.burnEntry(entry, new BlobTransferError('producer_aborted', 499, 'Blob producer aborted'))
            }
            signal.addEventListener('abort', onAbort, { once: true })
            entry.detachProducerAbort = () => signal.removeEventListener('abort', onAbort)
        }
        return await bridged.done
    }
}

/**
 * Mounts `/blob-transfer/:ticket` (intended to be routed under `/cli` BEFORE
 * bearer-authenticated `/cli` routes). No cookies or JWT required: possession of
 * the 32-byte random hex one-time ticket is the sole capability token, and it is
 * burned immediately upon use.
 */
export function createBlobTransferRoutes(rendezvous: BlobRendezvous): Hono {
    const app = new Hono()

    app.put('/blob-transfer/:ticket', async (c) => {
        const ticket = c.req.param('ticket')
        if (!BLOB_TICKET_RE.test(ticket)) {
            return c.json({ ok: false, code: 'ticket_not_found', error: 'Invalid ticket' }, 404)
        }

        const contentLength = parseContentLength(c.req.header('content-length'))
        if (contentLength === 'invalid') {
            return c.json({ ok: false, code: 'invalid_content_length', error: 'Invalid Content-Length header' }, 400)
        }

        const contentType = c.req.header('content-type') || 'application/octet-stream'
        const fileName = decodeHeaderFilename(c.req.header('x-blob-filename'))

        try {
            const result = await rendezvous.handleCliPut(
                ticket,
                c.req.raw.body,
                {
                    contentType,
                    ...(contentLength !== undefined ? { contentLength } : {}),
                    ...(fileName ? { fileName } : {})
                },
                { signal: c.req.raw.signal }
            )
            return c.json({ ok: true, bytes: result.bytes }, 200)
        } catch (error) {
            if (error instanceof BlobTransferError) {
                const status = error.status >= 400 && error.status <= 599 ? error.status : 502
                return new Response(JSON.stringify({ ok: false, code: error.code, error: error.message }), {
                    status,
                    headers: { 'Content-Type': 'application/json; charset=utf-8' }
                })
            }
            return c.json({
                ok: false,
                code: 'transfer_failed',
                error: error instanceof Error ? error.message : 'Blob upload failed'
            }, 502)
        }
    })

    app.get('/blob-transfer/:ticket', async (c) => {
        const ticket = c.req.param('ticket')
        if (!BLOB_TICKET_RE.test(ticket)) {
            return c.json({ ok: false, code: 'ticket_not_found', error: 'Invalid ticket' }, 404)
        }

        try {
            const payload = await rendezvous.handleCliGet(ticket, { signal: c.req.raw.signal })
            const headers: Record<string, string> = {
                'Content-Type': payload.contentType,
                'Cache-Control': 'no-store',
                'X-Content-Type-Options': 'nosniff'
            }
            if (payload.contentLength !== undefined) {
                headers['Content-Length'] = String(payload.contentLength)
            }
            if (payload.fileName) {
                headers['X-Blob-Filename'] = encodeURIComponent(payload.fileName)
            }
            return new Response(payload.stream, { status: 200, headers })
        } catch (error) {
            if (error instanceof BlobTransferError) {
                const status = error.status >= 400 && error.status <= 599 ? error.status : 502
                return new Response(JSON.stringify({ ok: false, code: error.code, error: error.message }), {
                    status,
                    headers: { 'Content-Type': 'application/json; charset=utf-8' }
                })
            }
            return c.json({
                ok: false,
                code: 'transfer_failed',
                error: error instanceof Error ? error.message : 'Blob download failed'
            }, 502)
        }
    })

    app.delete('/blob-transfer/:ticket', async (c) => {
        const ticket = c.req.param('ticket')
        if (!BLOB_TICKET_RE.test(ticket)) {
            return c.json({ ok: false, code: 'ticket_not_found', error: 'Invalid ticket' }, 404)
        }
        const body = await c.req.json().catch(() => null) as {
            code?: BlobTransferErrorCode
            status?: number
            error?: string
        } | null
        const failed = rendezvous.failTicket(ticket, {
            code: body?.code ?? 'transfer_failed',
            status: typeof body?.status === 'number' ? body.status : 502,
            message: typeof body?.error === 'string' ? body.error : 'CLI aborted blob transfer'
        })
        if (!failed) {
            return c.json({ ok: false, code: 'ticket_not_found', error: 'Ticket not found or already used' }, 404)
        }
        return c.json({ ok: true }, 200)
    })

    return app
}
