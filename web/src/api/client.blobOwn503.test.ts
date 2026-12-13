import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiClient } from './client'
import { EndpointPool } from '@/lib/endpointPool'

/**
 * The hub answers some requests with a 5xx and its own error body: a generated image of a session whose machine is offline
 * is answered 503 `rpc_target_missing` (hub/src/web/routes/git.ts). That is the hub up and answering, and the entry carried
 * the answer — not the entry failing. `request()` tells the endpoint pool so, from the body (a0357799d); the two blob readers
 * do not go through `request()`, and tell it the same way. A 5xx with any other body (a proxy's page, or nothing) is the entry
 * failing, as before, and the caller gets the same ApiError either way.
 */
describe('ApiClient blob readers with the hub\'s own 5xx', () => {
    afterEach(() => {
        vi.restoreAllMocks()
    })

    const ownAnswer = () => new Response(
        JSON.stringify({ error: 'Session CLI is offline', code: 'rpc_target_missing' }),
        { status: 503, statusText: 'Service Unavailable', headers: { 'content-type': 'application/json' } }
    )
    const proxyPage = () => new Response(
        '<html><body><h1>503 Service Temporarily Unavailable</h1></body></html>',
        { status: 503, statusText: 'Service Temporarily Unavailable' }
    )
    const backupHealth = () => new Response(JSON.stringify({ ok: true }), { status: 200 })
    // Everything but the backup entry's health probe is answered by the mock of one line.
    const answeredWith = (answer: () => Response) => vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => (
        String(input) === 'https://backup.hub.test/health' ? backupHealth() : answer()
    ))

    function poolOver(fetchSpy: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>): EndpointPool {
        return new EndpointPool({
            logicalHubOrigin: 'https://primary.hub.test',
            fallbackOrigins: ['https://backup.hub.test'],
            failoverThreshold: 3,
            fetchImpl: fetchSpy as unknown as typeof fetch
        })
    }

    it('three generated images of a session whose machine is offline are three answers of the hub, not an entry failing: the page is not moved to another entry', async () => {
        const fetchSpy = answeredWith(ownAnswer)
        const pool = poolOver(fetchSpy)
        try {
            const api = new ApiClient('test-token', { baseUrl: 'https://primary.hub.test', endpointPool: pool })
            for (const imageId of ['img-1', 'img-2', 'img-3']) {
                await expect(api.getGeneratedImageBlob('session-1', imageId)).rejects.toThrow(/503/)
            }
            for (let i = 0; i < 6; i++) await Promise.resolve()
            // The same hub is behind the other entry; it would say the same thing, and both event streams would be re-opened on the way there and back.
            expect(pool.getConsecutiveFailures()).toBe(0)
            expect(pool.getActiveOrigin()).toBe('https://primary.hub.test')
            expect(fetchSpy.mock.calls.some(([input]) => String(input).startsWith('https://backup.hub.test'))).toBe(false)
        } finally {
            pool.dispose()
        }
    })

    it('three attachments the hub answers with its own 5xx are the same: the entry is not failed, and the caller gets the reader\'s ApiError', async () => {
        const fetchSpy = answeredWith(ownAnswer)
        const pool = poolOver(fetchSpy)
        try {
            const api = new ApiClient('test-token', { baseUrl: 'https://primary.hub.test', endpointPool: pool })
            for (const attachmentId of ['att-1', 'att-2', 'att-3']) {
                await expect(api.fetchMessageAttachmentPreviewBlob('session-1', 'msg-1', attachmentId)).rejects.toMatchObject({
                    name: 'ApiError',
                    status: 503,
                    message: 'Failed to fetch attachment preview (503)',
                })
            }
            for (let i = 0; i < 6; i++) await Promise.resolve()
            expect(pool.getConsecutiveFailures()).toBe(0)
            expect(pool.getActiveOrigin()).toBe('https://primary.hub.test')
            expect(fetchSpy.mock.calls.some(([input]) => String(input).startsWith('https://backup.hub.test'))).toBe(false)
        } finally {
            pool.dispose()
        }
    })

    const readers: Array<[string, (api: ApiClient) => Promise<unknown>]> = [
        ['a generated image', (api) => api.getGeneratedImageBlob('session-1', 'img-1')],
        ['an attachment preview', (api) => api.fetchMessageAttachmentPreviewBlob('session-1', 'msg-1', 'att-1')],
    ]

    it.each(readers)('a 5xx that no hub answered — a proxy\'s page — is still the entry failing for %s: two leave the page, the third moves it', async (_reader, read) => {
        const fetchSpy = answeredWith(proxyPage)
        const pool = poolOver(fetchSpy)
        try {
            const api = new ApiClient('test-token', { baseUrl: 'https://primary.hub.test', endpointPool: pool })
            for (let i = 1; i <= 2; i++) {
                await expect(read(api)).rejects.toThrow(/503/)
            }
            for (let i = 0; i < 6; i++) await Promise.resolve()
            expect(pool.getConsecutiveFailures()).toBe(2)
            expect(pool.getActiveOrigin()).toBe('https://primary.hub.test')

            await expect(read(api)).rejects.toThrow(/503/)
            for (let i = 0; i < 6; i++) await Promise.resolve()
            expect(pool.getActiveOrigin()).toBe('https://backup.hub.test')
        } finally {
            pool.dispose()
        }
    })
})
