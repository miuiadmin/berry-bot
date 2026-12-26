/**
 * W1.6 tests: legacy direct fetch points under `?core=rust` — generated
 * images / attachment previews map to Rust hub `GET /api/v1/files/{id}/content`,
 * and passkey / bind ceremonies go through the core facade instead of the old
 * hub.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiClient, ApiError, type LegacyTransport } from '@/api/client'

const HUB = 'https://hub.test'
const OLD = 'https://old.test'

function blobResponse(): Response {
    return {
        ok: true,
        status: 200,
        statusText: 'OK',
        type: 'basic',
        headers: new Headers({ 'content-type': 'image/png' }),
        async blob() { return new Blob(['png-bytes'], { type: 'image/png' }) },
        async text() { return '' },
        async json() { return {} }
    } as unknown as Response
}

afterEach(() => {
    vi.unstubAllGlobals()
    window.history.replaceState(null, '', '/')
    sessionStorage.clear()
})

function coreUrl(search = `?core=rust&coreHub=${encodeURIComponent(HUB)}`): void {
    window.history.replaceState(null, '', `/${search}`)
}

describe('core-mode blob fetches map to the Rust hub file endpoint', () => {
    it('generated images fetch /api/v1/files/{imageId}/content?inline=1 with the bearer token', async () => {
        coreUrl()
        const fetchMock = vi.fn(async (_input: unknown, _init?: RequestInit) => blobResponse())
        vi.stubGlobal('fetch', fetchMock)
        const api = new ApiClient('tok-blob', { baseUrl: OLD })
        const blob = await api.getGeneratedImageBlob('s1', 'file_abc123')
        expect(blob.size).toBeGreaterThan(0)
        expect(fetchMock).toHaveBeenCalledTimes(1)
        const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
        expect(url).toBe(`${HUB}/api/v1/files/file_abc123/content?inline=1`)
        expect((init.headers as Headers).get('authorization')).toBe('Bearer tok-blob')
    })

    it('message attachment previews and scratchlist attachments map to the same file endpoint', async () => {
        coreUrl()
        const fetchMock = vi.fn(async (_input: unknown, _init?: RequestInit) => blobResponse())
        vi.stubGlobal('fetch', fetchMock)
        const api = new ApiClient('tok-blob', { baseUrl: OLD })
        await api.fetchMessageAttachmentPreviewBlob('s1', 'm1', 'file_prev')
        await api.fetchScratchlistAttachmentBlob('s1', 'file_scratch')
        const urls = fetchMock.mock.calls.map((call) => String(call[0]))
        expect(urls).toEqual([
            `${HUB}/api/v1/files/file_prev/content?inline=1`,
            `${HUB}/api/v1/files/file_scratch/content?inline=1`
        ])
    })

    it('old mode keeps the legacy generated-image URL', async () => {
        window.history.replaceState(null, '', '/')
        const fetchMock = vi.fn(async (_input: unknown, _init?: RequestInit) => blobResponse())
        vi.stubGlobal('fetch', fetchMock)
        const api = new ApiClient('tok-old', { baseUrl: OLD })
        await api.getGeneratedImageBlob('s1', 'img1')
        expect(fetchMock.mock.calls[0]![0]).toBe(`${OLD}/api/sessions/s1/generated-images/img1`)
    })
})

describe('core-mode direct auth ceremonies route through the legacy transport', () => {
    function stubTransport(responseBody: unknown, status = 501): LegacyTransport & { calls: Array<Record<string, unknown>> } {
        const calls: Array<Record<string, unknown>> = []
        return {
            calls,
            async handleLegacy(req) {
                calls.push(req as unknown as Record<string, unknown>)
                return { status, statusText: status === 501 ? 'Not Implemented' : 'OK', body: JSON.stringify(responseBody) }
            },
            async authenticate() {
                return { token: 'x', user: { id: 0 } }
            }
        }
    }

    it('passkey login start goes through handleLegacy and surfaces core_auth_unsupported', async () => {
        coreUrl()
        const fetchMock = vi.fn()
        vi.stubGlobal('fetch', fetchMock)
        const transport = stubTransport({ code: 'core_auth_unsupported', error: 'Passkey login is not supported by the Rust hub yet', message: 'Passkey login is not supported by the Rust hub yet' })
        const api = new ApiClient('', { baseUrl: OLD, legacyTransport: transport })
        const err = await api.startPasskeyBrowser('login', { state: 's', codeChallenge: 'c', callbackOrigin: OLD })
            .then(() => null, (e: unknown) => e as ApiError)
        expect(err).toBeInstanceOf(ApiError)
        expect(err!.status).toBe(501)
        expect(err!.code).toBe('core_auth_unsupported')
        expect(transport.calls[0]).toMatchObject({ method: 'POST', path: '/api/passkey/browser/login/start' })
        expect(fetchMock).not.toHaveBeenCalled()
    })

    it('bind goes through handleLegacy instead of posting to the old hub', async () => {
        coreUrl()
        const fetchMock = vi.fn()
        vi.stubGlobal('fetch', fetchMock)
        const transport = stubTransport({ code: 'core_auth_unsupported', error: 'Telegram login is not supported by the Rust hub yet', message: 'Telegram login is not supported by the Rust hub yet' })
        const api = new ApiClient('', { baseUrl: OLD, legacyTransport: transport })
        const err = await api.bind({ initData: 'tg-fixture', accessToken: 'tok:work' })
            .then(() => null, (e: unknown) => e as ApiError)
        expect(err).toBeInstanceOf(ApiError)
        expect(err!.status).toBe(501)
        expect(err!.code).toBe('core_auth_unsupported')
        expect(transport.calls[0]).toMatchObject({
            method: 'POST',
            path: '/api/bind',
            body: JSON.stringify({ initData: 'tg-fixture', accessToken: 'tok:work' })
        })
        expect(fetchMock).not.toHaveBeenCalled()
    })
})

describe('core-mode model-error bridge / cursor migration avoid the old hub', () => {
    it('routes both legacy direct-fetch POSTs through the legacy transport', async () => {
        coreUrl()
        const fetchMock = vi.fn()
        vi.stubGlobal('fetch', fetchMock)
        const calls: Array<Record<string, unknown>> = []
        const transport: LegacyTransport = {
            async handleLegacy(req) {
                calls.push(req as unknown as Record<string, unknown>)
                if (String(req.path).endsWith('/model-error/bridge')) {
                    return { status: 200, statusText: 'OK', body: JSON.stringify({ ok: false, reason: 'Model error bridging is not available in core mode' }) }
                }
                if (String(req.path).endsWith('/migrate-to-acp')) {
                    return {
                        status: 200,
                        statusText: 'OK',
                        body: JSON.stringify({
                            ok: false, sessionId: 's1', reason: 'no_legacy_store_on_disk',
                            message: 'Cursor session migration is not available in core mode', durationMs: 0
                        })
                    }
                }
                return { status: 404, statusText: 'Not Found', body: '{}' }
            },
            async authenticate() { return { token: 'x', user: { id: 0 } } }
        }
        const api = new ApiClient('tok', { baseUrl: OLD, legacyTransport: transport })
        const bridge = await api.bridgeModelError('s1', 'evt-1')
        expect(bridge).toEqual({ ok: false, reason: 'Model error bridging is not available in core mode' })
        const migrate = await api.migrateCursorSessionToAcp('s1', { keepSource: true })
        expect(migrate).toMatchObject({ ok: false, sessionId: 's1', reason: 'no_legacy_store_on_disk' })
        expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
            'POST /api/sessions/s1/model-error/bridge',
            'POST /api/sessions/s1/migrate-to-acp'
        ])
        expect(fetchMock).not.toHaveBeenCalled()
    })
})
