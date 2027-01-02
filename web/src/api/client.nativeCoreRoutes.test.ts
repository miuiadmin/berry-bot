import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiClient, ApiError } from '@/api/client'
import { setDefaultLegacyTransport } from './clientTypes'

function respond(status: number, body: unknown, statusText = ''): Response {
    const text = body === undefined ? '' : JSON.stringify(body)
    return {
        ok: status >= 200 && status < 300,
        status,
        statusText,
        headers: new Headers({ 'content-type': 'application/json' }),
        type: 'basic',
        async text() { return text },
        async json() { return JSON.parse(text) }
    } as unknown as Response
}

interface Recorded {
    url: string
    method: string
    headers: Headers
    body: string | null
}

function stubFetch(handler: (req: Recorded) => Response) {
    const requests: Recorded[] = []
    const mock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const req: Recorded = {
            url: String(input),
            method: (init?.method ?? 'GET').toUpperCase(),
            headers: new Headers(init?.headers),
            body: typeof init?.body === 'string' ? init.body : null
        }
        requests.push(req)
        return handler(req)
    })
    vi.stubGlobal('fetch', mock)
    return { requests, mock }
}

describe('ApiClient native /api/v1 routes (core mode)', () => {
    beforeEach(() => {
        sessionStorage.clear()
        window.history.replaceState(null, '', '/?core=rust')
        setDefaultLegacyTransport(undefined)
    })

    afterEach(() => {
        window.history.replaceState(null, '', '/')
        sessionStorage.clear()
        setDefaultLegacyTransport(undefined)
        vi.unstubAllGlobals()
    })

    it('reads and writes Web Push straight on /api/v1/push without the legacy route table', async () => {
        const { requests } = stubFetch((req) => {
            if (req.url.endsWith('/api/v1/push/key')) return respond(200, { publicKey: 'BPublic-key' })
            if (req.url.endsWith('/api/v1/push/subscriptions')) return respond(200, { ok: true })
            return respond(404, { error: { code: 'not_found', message: 'no' } })
        })
        const api = new ApiClient('tok')
        expect(await api.getPushVapidPublicKey()).toEqual({ publicKey: 'BPublic-key' })

        await api.subscribePushNotifications({
            endpoint: 'https://push.example/send/1',
            keys: { p256dh: ' point ', auth: ' auth-secret ' }
        })
        const put = requests.find((r) => r.method === 'PUT')!
        expect(new URL(put.url).pathname).toBe('/api/v1/push/subscriptions')
        expect(put.headers.get('authorization')).toBe('Bearer tok')
        expect(JSON.parse(put.body!)).toEqual({
            endpoint: 'https://push.example/send/1',
            keys: { p256dh: 'point', auth: 'auth-secret' }
        })

        await api.unsubscribePushNotifications({ endpoint: 'https://push.example/send/1' })
        const del = requests.find((r) => r.method === 'DELETE')!
        expect(new URL(del.url).pathname).toBe('/api/v1/push/subscriptions')
        expect(JSON.parse(del.body!)).toEqual({ endpoint: 'https://push.example/send/1' })
        expect(requests.every((r) => !new URL(r.url).pathname.startsWith('/api/push'))).toBe(true)
    })

    it('maps a hub refusal of a push subscription to ApiError with the hub code', async () => {
        stubFetch(() => respond(400, { error: { code: 'invalid_push_subscription', message: 'p256dh is not a public key' } }))
        const api = new ApiClient('tok')
        const error = await api
            .subscribePushNotifications({ endpoint: 'https://push.example/send/1', keys: { p256dh: 'nope', auth: 'a' } })
            .then(() => null, (caught: unknown) => caught as ApiError)
        expect(error).toBeInstanceOf(ApiError)
        expect(error!.status).toBe(400)
        expect(error!.code).toBe('invalid_push_subscription')
        expect(error!.body).toContain('invalid_push_subscription')
    })

    it('sends bots routes straight to /api/v1/bots with the same hub contract', async () => {
        const { requests } = stubFetch((req) => {
            if (req.method === 'GET' && req.url.endsWith('/api/v1/bots')) {
                return respond(200, { bots: [{ id: 'b1', name: 'Robin' }] })
            }
            if (req.method === 'POST' && req.url.endsWith('/api/v1/bots')) return respond(200, { bot: { id: 'b2', name: 'Maid' } })
            if (req.method === 'POST' && req.url.endsWith('/items/i1/ask')) {
                return respond(409, { error: { code: 'item_closed', message: 'the item is closed' } })
            }
            return respond(404, { error: { code: 'not_found', message: 'no' } })
        })
        const api = new ApiClient('tok-bot')
        expect(await api.listBots()).toEqual({ bots: [{ id: 'b1', name: 'Robin' }] })
        expect(await api.createBot({ name: 'Maid', machineId: 'm1' } as never)).toEqual({ bot: { id: 'b2', name: 'Maid' } })
        const created = requests.find((r) => r.method === 'POST' && r.url.endsWith('/api/v1/bots'))!
        expect(JSON.parse(created.body!)).toEqual({ name: 'Maid', machineId: 'm1' })

        const refused = await api
            .askBotItem('b1', 'i1', { question: 'Which?' } as never)
            .then(() => null, (caught: unknown) => caught as ApiError)
        expect(refused).toBeInstanceOf(ApiError)
        expect(refused!.status).toBe(409)
        expect(refused!.code).toBe('item_closed')
        expect(requests.every((r) => !new URL(r.url).pathname.startsWith('/api/bots'))).toBe(true)
    })

    it('reads and writes the model catalog natively and keeps the page status mapping', async () => {
        const status = {
            disabled: false,
            broken: 'the settings file cannot be parsed',
            unreadable: true,
            catalog: { revision: 4, updatedAt: 9, sources: [], models: [] },
            machines: []
        }
        const { requests } = stubFetch((req) => {
            if (req.method === 'GET' && req.url.includes('/api/v1/model-catalog/calls')) {
                return respond(200, { calls: [], total: 0 })
            }
            return respond(200, status)
        })
        const api = new ApiClient('tok-cat')
        const page = await api.getModelCatalog()
        expect(page).toMatchObject({ disabled: false, broken: 'migration-failed', brokenReason: 'the settings file cannot be parsed' })

        await api.updateModelCatalogSource('src_1', { name: 'home' } as never)
        const patch = requests.find((r) => r.method === 'PATCH')!
        expect(new URL(patch.url).pathname).toBe('/api/v1/model-catalog/sources/src_1')
        expect(JSON.parse(patch.body!)).toEqual({ name: 'home' })

        await api.getModelCatalogCalls('m1')
        const calls = requests.find((r) => r.method === 'GET' && r.url.includes('/calls'))!
        expect(new URL(calls.url).pathname).toBe('/api/v1/model-catalog/calls')
        expect(new URL(calls.url).searchParams.get('machineId')).toBe('m1')
        expect(requests.every((r) => !new URL(r.url).pathname.startsWith('/api/model-catalog'))).toBe(true)
    })

    it('keeps the legacy path when core mode is off', async () => {
        window.history.replaceState(null, '', '/')
        sessionStorage.clear()
        const { requests } = stubFetch((req) => {
            if (req.url.includes('/api/bots')) return respond(200, { bots: [] })
            return respond(404, { error: { code: 'not_found', message: 'no' } })
        })
        const api = new ApiClient('tok', { baseUrl: 'https://old.test' })
        expect(await api.listBots()).toEqual({ bots: [] })
        expect(new URL(requests[0]!.url).origin).toBe('https://old.test')
        expect(new URL(requests[0]!.url).pathname).toBe('/api/bots')
    })
})
