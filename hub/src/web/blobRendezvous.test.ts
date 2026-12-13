import { describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import {
    BLOB_TICKET_RE,
    BlobRendezvous,
    BlobTransferError,
    createBlobTransferRoutes
} from './blobRendezvous'

function buildApp(rendezvous: BlobRendezvous): Hono {
    const app = new Hono()
    app.route('/cli', createBlobTransferRoutes(rendezvous))
    return app
}

async function readAllBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
    const reader = stream.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (value) {
            chunks.push(value)
            total += value.byteLength
        }
    }
    const merged = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
        merged.set(chunk, offset)
        offset += chunk.byteLength
    }
    return merged
}

describe('BlobRendezvous & /cli/blob-transfer/:ticket (R3-13)', () => {
    it('mints 32-byte random hex tickets and burns them after one use', async () => {
        const rendezvous = new BlobRendezvous({ ttlMs: 5_000 })
        const app = buildApp(rendezvous)

        const ticket = rendezvous.createTicket('download')
        expect(ticket).toMatch(BLOB_TICKET_RE)
        expect(ticket.length).toBe(64)
        expect(rendezvous.pendingCount).toBe(1)

        const payload = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])
        const consumerPromise = rendezvous.consumeDownload(ticket)

        const putPromise = app.request(`/cli/blob-transfer/${ticket}`, {
            method: 'PUT',
            headers: {
                'content-type': 'image/png',
                'content-length': String(payload.byteLength),
                'x-blob-filename': encodeURIComponent('chart 1.png')
            },
            body: payload
        })

        const download = await consumerPromise
        expect(download.contentType).toBe('image/png')
        expect(download.contentLength).toBe(payload.byteLength)
        expect(download.fileName).toBe('chart 1.png')
        const received = await readAllBytes(download.stream)
        expect(received).toEqual(payload)

        const putRes = await putPromise
        expect(putRes.status).toBe(200)
        expect(await putRes.json()).toEqual({ ok: true, bytes: payload.byteLength })
        expect(rendezvous.pendingCount).toBe(0)

        // Ticket is burned on use — replay must fail with 404.
        const replay = await app.request(`/cli/blob-transfer/${ticket}`, {
            method: 'PUT',
            body: payload
        })
        expect(replay.status).toBe(404)
    })

    it('streams chunks directly without buffering full payload in memory', async () => {
        const rendezvous = new BlobRendezvous({ ttlMs: 5_000 })
        const app = buildApp(rendezvous)
        const ticket = rendezvous.createTicket('download')

        let releaseSecondChunk!: () => void
        const secondChunkGate = new Promise<void>((resolve) => {
            releaseSecondChunk = resolve
        })

        const source = new ReadableStream<Uint8Array>({
            async start(controller) {
                controller.enqueue(new Uint8Array([1, 2, 3]))
                await secondChunkGate
                controller.enqueue(new Uint8Array([4, 5]))
                controller.close()
            }
        })

        const consumerPromise = rendezvous.consumeDownload(ticket)
        const putPromise = app.request(`/cli/blob-transfer/${ticket}`, {
            method: 'PUT',
            headers: { 'content-type': 'application/octet-stream' },
            body: source
        })

        // Consumer receives the first chunk BEFORE the producer has finished sending the second chunk.
        const download = await consumerPromise
        const reader = download.stream.getReader()
        const first = await reader.read()
        expect(first.done).toBe(false)
        expect(first.value).toEqual(new Uint8Array([1, 2, 3]))

        releaseSecondChunk()
        const second = await reader.read()
        expect(second.done).toBe(false)
        expect(second.value).toEqual(new Uint8Array([4, 5]))
        const end = await reader.read()
        expect(end.done).toBe(true)

        const putRes = await putPromise
        expect(putRes.status).toBe(200)
        expect(await putRes.json()).toEqual({ ok: true, bytes: 5 })
    })

    it('supports upload direction (client stream -> CLI GET) with burn-on-use', async () => {
        const rendezvous = new BlobRendezvous({ ttlMs: 5_000 })
        const app = buildApp(rendezvous)
        const ticket = rendezvous.createTicket('upload')

        const bytes = new TextEncoder().encode('hello binary upload stream')
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(bytes.subarray(0, 10))
                controller.enqueue(bytes.subarray(10))
                controller.close()
            }
        })

        const uploadPromise = rendezvous.provideUpload(ticket, stream, {
            contentType: 'text/plain',
            contentLength: bytes.byteLength,
            fileName: 'notes.txt'
        })

        const getRes = await app.request(`/cli/blob-transfer/${ticket}`, { method: 'GET' })
        expect(getRes.status).toBe(200)
        expect(getRes.headers.get('content-type')).toBe('text/plain')
        expect(getRes.headers.get('content-length')).toBe(String(bytes.byteLength))
        expect(getRes.headers.get('x-blob-filename')).toBe('notes.txt')
        expect(new Uint8Array(await getRes.arrayBuffer())).toEqual(bytes)

        const completion = await uploadPromise
        expect(completion).toEqual({ bytes: bytes.byteLength })
        expect(rendezvous.pendingCount).toBe(0)

        // Second GET fails with 404.
        const secondGet = await app.request(`/cli/blob-transfer/${ticket}`, { method: 'GET' })
        expect(secondGet.status).toBe(404)
    })

    it('enforces hard byte limit both via Content-Length and during chunked streaming', async () => {
        const rendezvous = new BlobRendezvous({ ttlMs: 5_000 })
        const app = buildApp(rendezvous)

        // Case 1: Declared Content-Length exceeds limit -> immediate 413 and consumer rejects.
        const t1 = rendezvous.createTicket('download', { maxBytes: 8 })
        const c1 = rendezvous.consumeDownload(t1)
        const res1 = await app.request(`/cli/blob-transfer/${t1}`, {
            method: 'PUT',
            headers: { 'content-length': '16' },
            body: new Uint8Array(16)
        })
        expect(res1.status).toBe(413)
        expect(await res1.json()).toMatchObject({ ok: false, code: 'blob_too_large' })
        await expect(c1).rejects.toMatchObject({ code: 'blob_too_large', status: 413 })
        expect(rendezvous.pendingCount).toBe(0)

        // Case 2: Streaming body exceeds limit mid-transfer without Content-Length.
        const t2 = rendezvous.createTicket('download', { maxBytes: 8 })
        const c2 = rendezvous.consumeDownload(t2)
        const overflowStream = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(new Uint8Array(5))
                controller.enqueue(new Uint8Array(5))
                controller.close()
            }
        })
        const putPromise = app.request(`/cli/blob-transfer/${t2}`, {
            method: 'PUT',
            body: overflowStream
        })
        const download = await c2
        await expect(readAllBytes(download.stream)).rejects.toMatchObject({ code: 'blob_too_large', status: 413 })
        const res2 = await putPromise
        expect(res2.status).toBe(413)
        expect(await res2.json()).toMatchObject({ ok: false, code: 'blob_too_large' })
        expect(rendezvous.pendingCount).toBe(0)
    })

    it('propagates consumer cancellation and cleans up pending tickets', async () => {
        const rendezvous = new BlobRendezvous({ ttlMs: 5_000 })
        const app = buildApp(rendezvous)

        // Consumer aborts before producer connects.
        const t1 = rendezvous.createTicket('download')
        const ac1 = new AbortController()
        const c1 = rendezvous.consumeDownload(t1, { signal: ac1.signal })
        ac1.abort()
        await expect(c1).rejects.toMatchObject({ code: 'consumer_cancelled', status: 499 })
        expect(rendezvous.pendingCount).toBe(0)
        const latePut = await app.request(`/cli/blob-transfer/${t1}`, { method: 'PUT', body: new Uint8Array([1]) })
        expect(latePut.status).toBe(404)

        // Consumer cancels mid-stream -> producer reader cancels and PUT terminates promptly.
        const t2 = rendezvous.createTicket('download')
        let producerCancelled = false
        const endlessStream = new ReadableStream<Uint8Array>({
            pull(controller) {
                controller.enqueue(new Uint8Array([1, 2, 3]))
            },
            cancel() {
                producerCancelled = true
            }
        })
        const c2 = rendezvous.consumeDownload(t2)
        const putPromise = app.request(`/cli/blob-transfer/${t2}`, { method: 'PUT', body: endlessStream })
        const download = await c2
        const reader = download.stream.getReader()
        await reader.read()
        await reader.cancel('client-disconnected')

        const putRes = await putPromise
        expect(putRes.status).toBe(499)
        expect(producerCancelled).toBe(true)
        expect(rendezvous.pendingCount).toBe(0)
    })

    it('expires unclaimed tickets after TTL and supports explicit CLI abort via DELETE', async () => {
        const rendezvous = new BlobRendezvous({ ttlMs: 40 })
        const app = buildApp(rendezvous)

        const expiringTicket = rendezvous.createTicket('download', { ttlMs: 30 })
        const waiting = rendezvous.consumeDownload(expiringTicket)
        await expect(waiting).rejects.toBeInstanceOf(BlobTransferError)
        await expect(waiting).rejects.toMatchObject({ code: 'ticket_expired', status: 504 })
        expect(rendezvous.pendingCount).toBe(0)

        const failTicket = rendezvous.createTicket('download', { ttlMs: 5_000 })
        const consumer = rendezvous.consumeDownload(failTicket)
        const delRes = await app.request(`/cli/blob-transfer/${failTicket}`, {
            method: 'DELETE',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ code: 'not_found', status: 404, error: 'Generated image not found' })
        })
        expect(delRes.status).toBe(200)
        await expect(consumer).rejects.toMatchObject({ code: 'not_found', status: 404 })
        expect(rendezvous.pendingCount).toBe(0)
    })

    it('rejects invalid ticket formats and wrong transfer directions', async () => {
        const rendezvous = new BlobRendezvous({ ttlMs: 5_000 })
        const app = buildApp(rendezvous)

        const badRes = await app.request('/cli/blob-transfer/not-a-valid-hex-ticket', { method: 'PUT', body: 'x' })
        expect(badRes.status).toBe(404)

        const downloadTicket = rendezvous.createTicket('download')
        const wrongGet = await app.request(`/cli/blob-transfer/${downloadTicket}`, { method: 'GET' })
        expect(wrongGet.status).toBe(405)

        const uploadTicket = rendezvous.createTicket('upload')
        const wrongPut = await app.request(`/cli/blob-transfer/${uploadTicket}`, { method: 'PUT', body: 'x' })
        expect(wrongPut.status).toBe(405)

        rendezvous.dispose()
        expect(rendezvous.pendingCount).toBe(0)
    })
})
