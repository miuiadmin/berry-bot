import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/api/client'
import { forgetSpawn, pendingSpawn, resolveSpawn, savedSpawns } from './spawnRecovery'

const scope = 'hub-a:account-a'
const intent = { machineId: 'device-a', requestId: 'request-a' }
const success = { type: 'success', sessionId: 'original' } as const
const active = () => true
function client() {
    return { getOperationScope: vi.fn(() => scope), getSpawnReceipt: vi.fn().mockResolvedValue(success) }
}

afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    sessionStorage.clear()
    localStorage.clear()
})

describe('spawn recovery', () => {
    it('journals before dispatch and checks the original receipt when the POST hangs', async () => {
        vi.useFakeTimers()
        const api = client()
        const post = vi.fn(() => {
            expect(pendingSpawn(scope)).toEqual(intent)
            return new Promise<never>(() => {})
        })
        const result = resolveSpawn(api, scope, intent, active, post)
        await vi.advanceTimersByTimeAsync(90_000)
        expect(await result).toEqual(success)
        expect(api.getSpawnReceipt).toHaveBeenCalledWith('device-a', 'request-a')
        expect(post).toHaveBeenCalledTimes(1)
        expect(pendingSpawn(scope)).toBeNull()
    })

    it.each([[404, 'not_found'], [409, 'spawn_pending'], [409, 'spawn_unknown']] as const)(
        'keeps identity across reload and blocks new POST on %s %s', async (status, code) => {
            const api = client()
            api.getSpawnReceipt.mockRejectedValueOnce(new ApiError(code, status, code))
            const post = vi.fn().mockRejectedValue(new TypeError('offline'))
            await expect(resolveSpawn(api, scope, intent, active, post)).rejects.toThrow(code)
            expect(pendingSpawn('hub-a:account-b')).toBeNull()
            expect(pendingSpawn('hub-b:account-a')).toBeNull()
            await expect(resolveSpawn(api, scope, { ...intent, requestId: 'other' }, active, post)).rejects.toThrow()
            const restored = pendingSpawn(scope)!
            expect(await resolveSpawn(api, scope, restored, active)).toEqual(success)
            expect(post).toHaveBeenCalledTimes(1)
            expect(api.getSpawnReceipt).toHaveBeenLastCalledWith(intent.machineId, intent.requestId)
        })

    it('does not accept a late success after an account switch', async () => {
        const api = client()
        await expect(resolveSpawn(api, scope, intent, active, async () => {
            api.getOperationScope.mockReturnValue('another')
            return success
        })).rejects.toThrow('identity changed')
        expect(pendingSpawn(scope)).toEqual(intent)
        expect(api.getSpawnReceipt).not.toHaveBeenCalled()
    })

    it('requires explicit abandonment after a legacy timeout and fences stale results', async () => {
        const api = client()
        api.getSpawnReceipt.mockResolvedValueOnce({ type: 'success', sessionId: '' })
        await expect(resolveSpawn(api, scope, intent, active, async () => ({ type: 'error', message: 'timeout' }))).rejects.toThrow()
        forgetSpawn(scope, intent)
        const next = { ...intent, requestId: 'next' }
        await resolveSpawn(api, scope, next, active, async () => {
            expect(() => forgetSpawn(scope, intent)).toThrow()
            expect(pendingSpawn(scope)).toEqual(next)
            return success
        })
    })

    it('preserves a confirmed model rejection without looking up a receipt', async () => {
        const api = client()
        const rejection = new ApiError('model unavailable', 409, 'model_unavailable')
        await expect(resolveSpawn(api, scope, intent, active, () => Promise.reject(rejection))).rejects.toBe(rejection)
        expect(pendingSpawn(scope)).toBeNull()
        expect(api.getSpawnReceipt).not.toHaveBeenCalled()
    })
})

it('retains simultaneous tab requests after tab close and checks each original identity independently', async () => {
    const api = client()
    const post = vi.fn().mockRejectedValue(new Error('offline'))
    api.getSpawnReceipt.mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline'))
    await expect(resolveSpawn(api, scope, intent, active, post)).rejects.toThrow()
    sessionStorage.clear() // A separate tab sees the same local journal, not the first pointer.
    const second = { ...intent, requestId: 'request-b' }
    await expect(resolveSpawn(api, scope, second, active, post)).rejects.toThrow()
    expect(pendingSpawn(scope)).toEqual(second)
    expect(savedSpawns(scope)).toHaveLength(2)
    expect(savedSpawns('other-account')).toEqual([])
    await resolveSpawn(api, scope, intent, active)
    expect(savedSpawns(scope)).toEqual([second])
    expect(pendingSpawn(scope)).toEqual(second)
    sessionStorage.clear()
    await resolveSpawn(api, scope, savedSpawns(scope)[0]!, active)
    expect(savedSpawns(scope)).toEqual([])
    expect(post).toHaveBeenCalledTimes(2)
})

it('preserves original share identity across closure and rejects a different transfer for the same request', async () => {
    const original = { ...intent, shareTransferId: 'batch-A' }
    const api = client()
    api.getSpawnReceipt.mockRejectedValueOnce(new Error('offline'))
    await expect(resolveSpawn(api, scope, original, active, async () => { throw new Error('offline') })).rejects.toThrow()
    sessionStorage.clear()
    expect(pendingSpawn(scope, 'batch-A')).toEqual(original)
    expect(pendingSpawn(scope, 'batch-B')).toBeNull()
    await expect(resolveSpawn(api, scope, { ...original, shareTransferId: 'batch-B' }, active)).rejects.toThrow('superseded')
    expect(savedSpawns(scope)).toEqual([original])
})
