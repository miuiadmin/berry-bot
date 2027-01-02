import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, ApiClient } from './client'

/**
 * P11 Phase 3 / 2.2-W2-07: share-link REST methods on the web API client.
 * `POST /api/v1/files/{id}/share`, `GET /api/v1/files/{id}/shares`,
 * `DELETE /api/v1/files/{id}/share/{shareId}` (with relative `/s/{token}`
 * resolved against the active hub origin).
 */
describe('file share link API client', () => {
    let originalFetch: typeof globalThis.fetch
    let fetchMock: ReturnType<typeof vi.fn>

    beforeEach(() => {
        originalFetch = globalThis.fetch
        fetchMock = vi.fn()
        globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch
    })

    afterEach(() => {
        globalThis.fetch = originalFetch
        vi.restoreAllMocks()
    })

    function jsonResponse(body: unknown, status = 200): Response {
        return new Response(JSON.stringify(body), {
            status,
            headers: { 'content-type': 'application/json' },
        })
    }

    const share = {
        id: 'fshr_1',
        fileId: 'file_1',
        expiresAt: 1_700_086_400_000,
        maxDownloads: 3,
        downloadCount: 0,
        createdAt: 1_700_000_000_000,
        status: 'active',
    }

    it('creates a share link with scope limits and resolves the public URL', async () => {
        const api = new ApiClient('token-1')
        fetchMock.mockResolvedValueOnce(
            jsonResponse({ share, token: 'shr_secret', url: '/s/shr_secret' }),
        )

        const created = await api.createFileShare('file_1', { expiresInSeconds: 3600, maxDownloads: 3 })

        expect(created.share.id).toBe('fshr_1')
        expect(created.token).toBe('shr_secret')
        expect(created.url).toBe('/s/shr_secret')
        const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
        expect(url).toBe('/api/v1/files/file_1/share')
        expect(init.method).toBe('POST')
        expect(init.body).toBe(JSON.stringify({ expiresInSeconds: 3600, maxDownloads: 3 }))
        const headers = new Headers(init.headers as HeadersInit)
        expect(headers.get('authorization')).toBe('Bearer token-1')
        expect(headers.get('content-type')).toBe('application/json')
    })

    it('sends an empty JSON object when no limits are given', async () => {
        const api = new ApiClient('token-1')
        fetchMock.mockResolvedValueOnce(jsonResponse({ share, token: 'shr_secret', url: '/s/shr_secret' }))

        await api.createFileShare('file_1')

        const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
        expect(init.body).toBe('{}')
    })

    it('lists share links and revokes one by id', async () => {
        const api = new ApiClient('token-1')
        fetchMock.mockResolvedValueOnce(jsonResponse({ shares: [share] }))
        const listed = await api.listFileShares('file_1')
        expect(listed.shares).toHaveLength(1)
        expect((fetchMock.mock.calls[0] as [string, RequestInit])[0]).toBe('/api/v1/files/file_1/shares')

        fetchMock.mockResolvedValueOnce(
            jsonResponse({ share: { ...share, revokedAt: 1_700_000_100_000, status: 'revoked' } }),
        )
        const revoked = await api.revokeFileShare('file_1', 'fshr_1')
        expect(revoked.share.status).toBe('revoked')
        const [url, init] = fetchMock.mock.calls[1] as [string, RequestInit]
        expect(url).toBe('/api/v1/files/file_1/share/fshr_1')
        expect(init.method).toBe('DELETE')
    })

    it('surfaces the hub error status on rejected share creation', async () => {
        const api = new ApiClient('token-1')
        fetchMock.mockResolvedValueOnce(
            new Response(JSON.stringify({ error: { code: 'invalid_share_ttl', message: 'bad ttl' } }), {
                status: 400,
                headers: { 'content-type': 'application/json' },
            }),
        )

        let failure: unknown
        try {
            await api.createFileShare('file_1', { expiresInSeconds: 0 })
        } catch (error) {
            failure = error
        }
        expect(failure).toBeInstanceOf(ApiError)
        expect((failure as ApiError).status).toBe(400)
        expect((failure as ApiError).body).toContain('invalid_share_ttl')
    })
})
