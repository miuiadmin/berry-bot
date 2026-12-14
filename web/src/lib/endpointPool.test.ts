import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, ApiTimeoutError } from '@/api/client'
import {
    DEFAULT_HEALTH_PROBE_TIMEOUT_MS,
    DEFAULT_PRIMARY_PROBE_INTERVAL_MS,
    EndpointPool,
    FALLBACK_ORIGINS_STORAGE_KEY,
    getConfiguredEndpointPool,
    isTransportFailureError,
    parseFallbackOrigins,
    readConfiguredFallbackOrigins,
    resetEndpointPoolsForTests,
    resolveActiveTransportOrigin,
    writeConfiguredFallbackOrigins
} from './endpointPool'

async function flushMicrotasks(): Promise<void> {
    for (let i = 0; i < 6; i++) {
        await Promise.resolve()
    }
}

describe('endpointPool', () => {
    beforeEach(() => {
        localStorage.clear()
        resetEndpointPoolsForTests()
        delete (globalThis as { __HAPI_FALLBACK_ORIGINS__?: unknown }).__HAPI_FALLBACK_ORIGINS__
    })

    afterEach(() => {
        resetEndpointPoolsForTests()
        localStorage.clear()
        vi.unstubAllGlobals()
        vi.useRealTimers()
        vi.restoreAllMocks()
    })

    it('parses JSON arrays and comma-separated fallback origin lists while normalizing and deduplicating', () => {
        expect(parseFallbackOrigins(
            '["https://a.example/path", "https://b.example:8443", "https://a.example", "ftp://bad.example", "not-a-url"]',
            'https://primary.example'
        )).toEqual(['https://a.example', 'https://b.example:8443'])

        expect(parseFallbackOrigins(
            'https://primary.example, https://b.example:8443, https://c.example',
            'https://primary.example'
        )).toEqual(['https://b.example:8443', 'https://c.example'])
    })

    it('is zero-overhead pass-through when no fallback origins are configured', () => {
        expect(readConfiguredFallbackOrigins('https://hub.example.com')).toEqual([])
        expect(getConfiguredEndpointPool('https://hub.example.com')).toBeNull()
        expect(resolveActiveTransportOrigin('https://hub.example.com')).toBe('https://hub.example.com')
    })

    it('prefers Berry origins but supports existing hub injection', () => {
        vi.stubGlobal('__HAPI_FALLBACK_ORIGINS__', ['https://old.example'])
        expect(readConfiguredFallbackOrigins()).toEqual(['https://old.example'])
        vi.stubGlobal('__BERRY_FALLBACK_ORIGINS__', ['https://new.example'])
        expect(readConfiguredFallbackOrigins()).toEqual(['https://new.example'])
    })

    it('reads fallback origins from localStorage berry_fallback_origins', () => {
        writeConfiguredFallbackOrigins(['https://backup1.example:8443', 'https://backup2.example'])
        expect(localStorage.getItem(FALLBACK_ORIGINS_STORAGE_KEY)).toBe(
            JSON.stringify(['https://backup1.example:8443', 'https://backup2.example'])
        )
        const pool = getConfiguredEndpointPool('https://hub.example.com')
        expect(pool).not.toBeNull()
        expect(pool!.getFallbackOrigins()).toEqual(['https://backup1.example:8443', 'https://backup2.example'])
        expect(pool!.getActiveOrigin()).toBe('https://hub.example.com')
    })

    it('classifies transport errors vs business 4xx and caller aborts accurately', () => {
        expect(isTransportFailureError(new TypeError('Failed to fetch'))).toBe(true)
        expect(isTransportFailureError(new ApiTimeoutError('GET', 25_000))).toBe(true)
        expect(isTransportFailureError(new ApiError('Bad Gateway', 502))).toBe(true)
        expect(isTransportFailureError(new ApiError('Gateway Timeout', 504))).toBe(true)
        expect(isTransportFailureError(new ApiError('CF Origin Unreachable', 522))).toBe(true)

        // Business 4xx and caller AbortError must NEVER trigger failover.
        expect(isTransportFailureError(new ApiError('Unauthorized', 401))).toBe(false)
        expect(isTransportFailureError(new ApiError('Not Found', 404))).toBe(false)
        expect(isTransportFailureError(new ApiError('Conflict', 409))).toBe(false)
        expect(isTransportFailureError(new ApiError('Rate Limited', 429))).toBe(false)
        expect(isTransportFailureError(new DOMException('Cancelled', 'AbortError'))).toBe(false)
    })

    it('switches to the first healthy fallback after 3 consecutive network/timeout failures and ignores 4xx', async () => {
        const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
            const url = String(input)
            if (url === 'https://bad-backup.example/health') {
                throw new TypeError('Failed to fetch')
            }
            if (url === 'https://good-backup.example/health') {
                return new Response(JSON.stringify({ ok: true }), { status: 200 })
            }
            return new Response('nope', { status: 503 })
        })

        const pool = new EndpointPool({
            logicalHubOrigin: 'https://primary.example',
            fallbackOrigins: ['https://bad-backup.example', 'https://good-backup.example'],
            fetchImpl: fetchMock as unknown as typeof fetch
        })
        const changes: string[] = []
        pool.subscribe((origin) => changes.push(origin))

        // 4xx errors never count toward failover.
        pool.reportFailure('https://primary.example', new ApiError('Unauthorized', 401))
        pool.reportFailure('https://primary.example', new ApiError('Not found', 404))
        pool.reportFailure('https://primary.example', new ApiError('Conflict', 409))
        expect(pool.getConsecutiveFailures()).toBe(0)
        expect(fetchMock).not.toHaveBeenCalled()

        // 2 network failures followed by a success resets the streak.
        pool.reportFailure('https://primary.example', new TypeError('Failed to fetch'))
        pool.reportFailure('https://primary.example', new ApiTimeoutError('GET', 25_000))
        expect(pool.getConsecutiveFailures()).toBe(2)
        pool.reportSuccess('https://primary.example')
        expect(pool.getConsecutiveFailures()).toBe(0)

        // 3 consecutive transport failures trigger out-of-band /health probes.
        pool.reportFailure('https://primary.example', new TypeError('Failed to fetch'))
        pool.reportFailure('https://primary.example', new ApiTimeoutError('GET', 25_000))
        pool.reportFailure('https://primary.example', new ApiError('Gateway Timeout', 504))
        await flushMicrotasks()

        expect(fetchMock).toHaveBeenCalledTimes(2)
        expect(fetchMock.mock.calls[0]?.[0]).toBe('https://bad-backup.example/health')
        expect(fetchMock.mock.calls[1]?.[0]).toBe('https://good-backup.example/health')
        expect(pool.getActiveOrigin()).toBe('https://good-backup.example')
        expect(pool.isUsingFallback()).toBe(true)
        expect(changes).toEqual(['https://good-backup.example'])

        pool.dispose()
    })

    it('probes primary every 4 minutes while on fallback and smoothly switches back after 2 consecutive healthy probes', async () => {
        vi.useFakeTimers()
        let primaryHealthCalls = 0
        const primaryResults = [true, false, true, true]

        const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
            const url = String(input)
            if (url === 'https://backup.example/health') {
                return new Response(JSON.stringify({ ok: true }), { status: 200 })
            }
            if (url === 'https://primary.example/health') {
                const ok = primaryResults[primaryHealthCalls++] ?? false
                return new Response(ok ? '{}' : 'down', { status: ok ? 200 : 503 })
            }
            return new Response('err', { status: 500 })
        })

        const pool = new EndpointPool({
            logicalHubOrigin: 'https://primary.example',
            fallbackOrigins: ['https://backup.example'],
            fetchImpl: fetchMock as unknown as typeof fetch
        })
        const changes: string[] = []
        pool.subscribe((origin) => changes.push(origin))

        // Trigger failover to backup.
        pool.reportFailure('https://primary.example', new TypeError('Failed to fetch'))
        pool.reportFailure('https://primary.example', new TypeError('Failed to fetch'))
        pool.reportFailure('https://primary.example', new TypeError('Failed to fetch'))
        await flushMicrotasks()
        expect(pool.getActiveOrigin()).toBe('https://backup.example')

        // Tick 1: primary healthy (#1) -> NOT switched back yet (needs 2 consecutive).
        await vi.advanceTimersByTimeAsync(DEFAULT_PRIMARY_PROBE_INTERVAL_MS)
        expect(primaryHealthCalls).toBe(1)
        expect(pool.getActiveOrigin()).toBe('https://backup.example')

        // Tick 2: primary unhealthy -> resets streak to 0.
        await vi.advanceTimersByTimeAsync(DEFAULT_PRIMARY_PROBE_INTERVAL_MS)
        expect(primaryHealthCalls).toBe(2)
        expect(pool.getActiveOrigin()).toBe('https://backup.example')

        // Tick 3: primary healthy (#1).
        await vi.advanceTimersByTimeAsync(DEFAULT_PRIMARY_PROBE_INTERVAL_MS)
        expect(primaryHealthCalls).toBe(3)
        expect(pool.getActiveOrigin()).toBe('https://backup.example')

        // Tick 4: primary healthy (#2 consecutive) -> smoothly switches back to primary!
        await vi.advanceTimersByTimeAsync(DEFAULT_PRIMARY_PROBE_INTERVAL_MS)
        expect(primaryHealthCalls).toBe(4)
        expect(pool.getActiveOrigin()).toBe('https://primary.example')
        expect(pool.isUsingFallback()).toBe(false)
        expect(changes).toEqual(['https://backup.example', 'https://primary.example'])

        // Further ticks no longer probe primary once recovered.
        await vi.advanceTimersByTimeAsync(DEFAULT_PRIMARY_PROBE_INTERVAL_MS * 2)
        expect(primaryHealthCalls).toBe(4)

        pool.dispose()
    })

    it('enforces the 5s timeout on out-of-band /health probes', async () => {
        vi.useFakeTimers()
        const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input)
            if (url === 'https://hanging-backup.example/health') {
                return new Promise<Response>((_resolve, reject) => {
                    init?.signal?.addEventListener('abort', () => {
                        reject(init.signal?.reason ?? new DOMException('Timed out', 'TimeoutError'))
                    })
                })
            }
            return Promise.resolve(new Response('{}', { status: 200 }))
        })

        const pool = new EndpointPool({
            logicalHubOrigin: 'https://primary.example',
            fallbackOrigins: ['https://hanging-backup.example', 'https://healthy-backup.example'],
            fetchImpl: fetchMock as unknown as typeof fetch
        })

        const failoverPromise = pool.probeAndFailover()
        await vi.advanceTimersByTimeAsync(DEFAULT_HEALTH_PROBE_TIMEOUT_MS + 10)
        const nextOrigin = await failoverPromise

        expect(nextOrigin).toBe('https://healthy-backup.example')
        expect(pool.getActiveOrigin()).toBe('https://healthy-backup.example')
        pool.dispose()
    })
})
