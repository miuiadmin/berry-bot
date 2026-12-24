import { describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import type { WebAppEnv } from './middleware/auth'
import {
    createPerfTimingMiddleware,
    isHubPerfRecordablePath,
    isLowValueEndpointPath,
    shouldSkipLowValueRequest
} from './perfTimingMiddleware'
import { createFilteredRequestLogger } from './server'
import type { HubPerfSampleInput } from '../store/telemetry'

describe('isHubPerfRecordablePath (skip rules, ruling §3.4 #11)', () => {
    it('records only the /api and /cli planes', () => {
        expect(isHubPerfRecordablePath('/api/sessions')).toBe(true)
        expect(isHubPerfRecordablePath('/api')).toBe(true)
        expect(isHubPerfRecordablePath('/api/events')).toBe(true)
        expect(isHubPerfRecordablePath('/cli/sessions')).toBe(true)
        expect(isHubPerfRecordablePath('/cli')).toBe(true)
    })

    it('skips health, socket.io, static assets and the telemetry ingest itself', () => {
        expect(isHubPerfRecordablePath('/health')).toBe(false)
        expect(isHubPerfRecordablePath('/health/')).toBe(false)
        expect(isHubPerfRecordablePath('/socket.io/')).toBe(false)
        expect(isHubPerfRecordablePath('/socket.io/EIO=4')).toBe(false)
        expect(isHubPerfRecordablePath('/api/telemetry')).toBe(false)
        expect(isHubPerfRecordablePath('/api/telemetry/events')).toBe(false)
        expect(isHubPerfRecordablePath('/api/telemetry/perf/summary')).toBe(false)
        expect(isHubPerfRecordablePath('/assets/app.js')).toBe(false)
        expect(isHubPerfRecordablePath('/sw.js')).toBe(false)
        expect(isHubPerfRecordablePath('/')).toBe(false)
        expect(isHubPerfRecordablePath('/index.html')).toBe(false)
    })
})

describe('createPerfTimingMiddleware', () => {
    function createApp(options?: { recordError?: boolean }) {
        const recorded: HubPerfSampleInput[] = []
        const app = new Hono<WebAppEnv>()
        app.use('*', createPerfTimingMiddleware((sample) => {
            recorded.push(sample)
        }))
        app.use('/api/*', async (c, next) => {
            // Mimic the auth middleware: only authenticated paths get a ns.
            if (c.req.path !== '/api/auth') {
                c.set('namespace', 'default')
            }
            await next()
        })
        app.get('/api/sessions', (c) => c.json({ ok: true }))
        app.post('/api/auth', (c) => c.json({ token: 't' }))
        app.get('/api/boom', () => {
            throw new Error('boom')
        })
        app.get('/health', (c) => c.json({ status: 'ok' }))
        app.get('/api/telemetry/events', (c) => c.json({ ok: true }))
        if (options?.recordError !== false) {
            app.onError((error, c) => c.json({ error: String(error) }, 500))
        }
        return { app, recorded }
    }

    it('records /api requests with the authenticated namespace', async () => {
        const { app, recorded } = createApp()
        const response = await app.request('/api/sessions')
        expect(response.status).toBe(200)
        expect(recorded).toHaveLength(1)
        expect(recorded[0]).toMatchObject({
            method: 'GET',
            path: '/api/sessions',
            status: 200,
            namespace: 'default'
        })
        expect(recorded[0]!.totalMs).toBeGreaterThanOrEqual(0)
    })

    it('falls back to the web namespace on unauthenticated api paths', async () => {
        const { app, recorded } = createApp()
        await app.request('/api/auth', { method: 'POST' })
        expect(recorded).toHaveLength(1)
        expect(recorded[0]).toMatchObject({ path: '/api/auth', namespace: 'web' })
    })

    it('skips /health, the telemetry ingest and self-header uploads', async () => {
        const { app, recorded } = createApp()
        await app.request('/health')
        expect(recorded).toHaveLength(0)

        await app.request('/api/telemetry/events')
        expect(recorded).toHaveLength(0)

        await app.request('/api/sessions', {
            headers: { 'x-berry-telemetry': '1' }
        })
        expect(recorded).toHaveLength(0)
    })

    it('echoes the trace header on responses that carried it', async () => {
        const { app, recorded } = createApp()
        const response = await app.request('/api/sessions', {
            headers: { 'x-berry-trace-id': 'trace-abc-123' }
        })
        expect(response.headers.get('x-berry-trace-id')).toBe('trace-abc-123')
        expect(recorded).toHaveLength(1)
        expect(recorded[0]!.traceId).toBe('trace-abc-123')
    })

    it('records the error response when a handler throws (fail-open for the request, fail-silent for telemetry)', async () => {
        const { app, recorded } = createApp()
        const response = await app.request('/api/boom')
        expect(response.status).toBe(500)
        expect(recorded).toHaveLength(1)
        // Hono's onError response is already on c.res when our finally block
        // observes it, so the sample carries the real 500 (status 0 only when
        // no response exists at all).
        expect(recorded[0]).toMatchObject({ path: '/api/boom', status: 500 })
    })

    it('never lets a throwing recorder break the request', async () => {
        const app = new Hono<WebAppEnv>()
        app.use('*', createPerfTimingMiddleware(() => {
            throw new Error('recorder exploded')
        }))
        app.get('/api/sessions', (c) => c.json({ ok: true }))
        const response = await app.request('/api/sessions')
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ ok: true })
    })

    it('stamps /cli rows with the literal cli namespace', async () => {
        const recorded: HubPerfSampleInput[] = []
        const app = new Hono<WebAppEnv>()
        app.use('*', createPerfTimingMiddleware((sample) => {
            recorded.push(sample)
        }))
        app.get('/cli/machines', (c) => c.json({ ok: true }))
        await app.request('/cli/machines')
        expect(recorded).toHaveLength(1)
        expect(recorded[0]).toMatchObject({ path: '/cli/machines', namespace: 'cli' })
    })

    it('skips CORS preflight OPTIONS requests but still echoes the trace header (review finding #5)', async () => {
        const recorded: HubPerfSampleInput[] = []
        const app = new Hono<WebAppEnv>()
        app.use('*', createPerfTimingMiddleware((sample) => {
            recorded.push(sample)
        }))
        app.options('/api/sessions', (c) => c.json({ ok: true }))
        app.get('/api/sessions', (c) => c.json({ ok: true }))

        const preflight = await app.request('/api/sessions', {
            method: 'OPTIONS',
            headers: { origin: 'https://web.example', 'x-berry-trace-id': 'trace-opt-1' }
        })
        expect(preflight.status).toBe(200)
        // Preflight is not a business request: no perf row, but the harmless
        // pairing key is still echoed.
        expect(recorded).toHaveLength(0)
        expect(preflight.headers.get('x-berry-trace-id')).toBe('trace-opt-1')

        // The next real request still records normally.
        await app.request('/api/sessions')
        expect(recorded).toHaveLength(1)
        expect(recorded[0]).toMatchObject({ method: 'GET', path: '/api/sessions' })
    })

    it('skips fast <400 /cli/features, /health, and /assets/* from perf_samples and logs, but keeps >=400 and >=500ms (R3-04)', async () => {
        expect(isLowValueEndpointPath('/cli/features')).toBe(true)
        expect(isLowValueEndpointPath('/health')).toBe(true)
        expect(isLowValueEndpointPath('/assets/index-abc.js')).toBe(true)
        expect(isLowValueEndpointPath('/api/sessions')).toBe(false)
        expect(shouldSkipLowValueRequest('/cli/features', 200, 12)).toBe(true)
        expect(shouldSkipLowValueRequest('/cli/features', 304, 499)).toBe(true)
        expect(shouldSkipLowValueRequest('/cli/features', 401, 5)).toBe(false)
        expect(shouldSkipLowValueRequest('/cli/features', 200, 500)).toBe(false)
        expect(shouldSkipLowValueRequest('/cli/features', 0, 1)).toBe(false)

        let fakeNow = 1000
        let stepMs = 10
        const advancingClock = () => {
            const current = fakeNow
            fakeNow += stepMs
            return current
        }

        const recorded: HubPerfSampleInput[] = []
        const logged: string[] = []
        const app = new Hono<WebAppEnv>()
        app.use('*', createPerfTimingMiddleware((sample) => {
            recorded.push(sample)
        }, { now: advancingClock }))
        app.use('*', createFilteredRequestLogger((line) => {
            logged.push(line)
        }, { now: advancingClock }))
        app.get('/cli/features', (c) => c.json({ ok: true }, c.req.query('fail') ? 500 : 200))
        app.get('/health', (c) => c.json({ status: 'ok' }, c.req.query('fail') ? 503 : 200))
        app.get('/assets/app.js', (c) => c.text('console.log(1)', c.req.query('fail') ? 404 : 200))
        app.get('/api/sessions', (c) => c.json({ sessions: [] }))

        // 1) Fast <400 low-value endpoints -> skipped from BOTH perf_samples and request logs.
        stepMs = 10
        await app.request('/cli/features')
        await app.request('/health')
        await app.request('/assets/app.js')
        expect(recorded).toHaveLength(0)
        expect(logged).toHaveLength(0)

        // 2) Error (>=400) low-value endpoints -> recorded AND logged.
        await app.request('/cli/features?fail=1')
        await app.request('/health?fail=1')
        await app.request('/assets/app.js?fail=1')
        expect(recorded.map((s) => [s.path, s.status])).toEqual([
            ['/cli/features', 500],
            ['/health', 503],
            ['/assets/app.js', 404]
        ])
        expect(logged).toHaveLength(3)
        expect(logged[0]).toContain('/cli/features 500')
        expect(logged[1]).toContain('/health 503')
        expect(logged[2]).toContain('/assets/app.js 404')

        // 3) Slow (>=500ms) 200 low-value endpoints -> recorded AND logged.
        recorded.length = 0
        logged.length = 0
        // Each middleware reads now() at start and end; with nested middlewares
        // the inner middleware advances clock by stepMs, so stepMs = 500 ensures
        // both middlewares observe >= 500ms.
        stepMs = 500
        await app.request('/cli/features')
        await app.request('/health')
        await app.request('/assets/app.js')
        expect(recorded.map((s) => s.path)).toEqual(['/cli/features', '/health', '/assets/app.js'])
        expect(logged).toHaveLength(3)

        // 4) Normal API endpoints still record and log when fast.
        recorded.length = 0
        logged.length = 0
        stepMs = 5
        await app.request('/api/sessions')
        expect(recorded).toHaveLength(1)
        expect(recorded[0]!.path).toBe('/api/sessions')
        expect(logged.length).toBeGreaterThanOrEqual(1)
    })
})
