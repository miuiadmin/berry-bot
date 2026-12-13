import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiClient, MODEL_SWITCH_TIMEOUT_MS, WRITE_REQUEST_TIMEOUT_MS } from './client'

/**
 * The page's wait for a model picked for a session outlasts the hub's longest ordinary path for it.
 *
 * That path is: up to 4 s waiting for the session's process to say what it can do
 * (`SyncEngine.CAPABILITY_WAIT_MS`), then the SetSessionConfig RPC the hub waits 30 s for
 * (`DEFAULT_RPC_TIMEOUT_MS`). A Claude session that is restarted on the plan answers only once it
 * is back, so a slow machine takes the hub past 30 s. The page's own wait for the same request
 * must outlast that, or the page says "no answer" of a switch that lands a second later. The wait
 * is the pick's own (`MODEL_SWITCH_TIMEOUT_MS`); an ordinary write keeps its own, shorter one.
 */

// Mirrors `SyncEngine.CAPABILITY_WAIT_MS` (hub/src/sync/syncEngine.ts).
const HUB_CAPABILITY_WAIT_MS = 4_000
// Mirrors the default RPC deadline of `requestSessionConfig` (hub/src/sync/rpcGateway.ts).
const HUB_SESSION_CONFIG_RPC_MS = 30_000
const HUB_WORST_CASE_MS = HUB_CAPABILITY_WAIT_MS + HUB_SESSION_CONFIG_RPC_MS

function settled<T>(promise: Promise<T>): Promise<{ status: 'fulfilled' | 'rejected' | 'pending'; value?: T; reason?: unknown }> {
    return promise.then(
        (value) => ({ status: 'fulfilled' as const, value }),
        (reason: unknown) => ({ status: 'rejected' as const, reason }),
    )
}

function neverAnswers(): ReturnType<typeof vi.spyOn> {
    return vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
        const signal = init?.signal
        return new Promise<Response>((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
    })
}

describe('ApiClient setModel against the hub’s longest ordinary path', () => {
    afterEach(() => {
        vi.restoreAllMocks()
        vi.useRealTimers()
    })

    it('is still waiting at the hub’s worst case (4 s capability wait + 30 s config RPC), so a switch that lands is not shown as failed', async () => {
        vi.useFakeTimers()
        neverAnswers()
        const api = new ApiClient('test-token', { baseUrl: 'https://primary.hub.test' })
        const outcome = settled(api.setModel('sess-1', 'model-x'))
        await vi.advanceTimersByTimeAsync(HUB_WORST_CASE_MS)
        // By now the hub has answered its slowest ordinary switch; the page must not have given up before it.
        const atTheHubsWorstCase = await Promise.race([outcome, Promise.resolve('still waiting' as const)])
        expect(atTheHubsWorstCase).toBe('still waiting')
    })

    it('gives up with ApiTimeoutError only at the pick’s own wait, which is past that worst case, and says that wait', async () => {
        vi.useFakeTimers()
        neverAnswers()
        const api = new ApiClient('test-token', { baseUrl: 'https://primary.hub.test' })
        const outcome = settled(api.setModel('sess-1', 'model-x'))
        expect(MODEL_SWITCH_TIMEOUT_MS).toBeGreaterThan(HUB_WORST_CASE_MS)
        await vi.advanceTimersByTimeAsync(MODEL_SWITCH_TIMEOUT_MS - 1)
        expect(await Promise.race([outcome, Promise.resolve('still waiting' as const)])).toBe('still waiting')
        await vi.advanceTimersByTimeAsync(1)
        expect(await outcome).toMatchObject({
            status: 'rejected',
            reason: { name: 'ApiTimeoutError', method: 'POST', timeoutMs: MODEL_SWITCH_TIMEOUT_MS, timedOut: true },
        })
    })

    it('leaves an ordinary write at the ordinary write timeout: the longer wait is the pick’s own', async () => {
        vi.useFakeTimers()
        neverAnswers()
        const api = new ApiClient('test-token', { baseUrl: 'https://primary.hub.test' })
        expect(WRITE_REQUEST_TIMEOUT_MS).toBe(30_000)
        const outcome = settled(api.renameSession('sess-1', 'Renamed'))
        await vi.advanceTimersByTimeAsync(WRITE_REQUEST_TIMEOUT_MS)
        expect(await outcome).toMatchObject({
            status: 'rejected',
            reason: { name: 'ApiTimeoutError', method: 'PATCH', timeoutMs: WRITE_REQUEST_TIMEOUT_MS, timedOut: true },
        })
    })
})
