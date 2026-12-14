import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import { pendingSpawn } from '@/api/spawnRecovery'
import { useSpawnSession } from './useSpawnSession'

function mount(api: ApiClient) {
    const client = new QueryClient()
    return renderHook(() => useSpawnSession(api), {
        wrapper: ({ children }: { children: ReactNode }) => (
            <QueryClientProvider client={client}>{children}</QueryClientProvider>
        )
    })
}

afterEach(() => {
    sessionStorage.clear()
    localStorage.clear()
})

it('recovers after remount without posting again or replacing the original machine', async () => {
    const post = vi.fn().mockRejectedValue(new Error('timeout'))
    const receipt = vi.fn().mockRejectedValueOnce(new Error('pending'))
        .mockResolvedValueOnce({ type: 'success', sessionId: 'confirmed' })
    const api = { getOperationScope: () => 'user', spawnSession: post, getSpawnReceipt: receipt } as unknown as ApiClient
    const first = mount(api)
    await act(async () => {
        await expect(first.result.current.spawnSession({ machineId: 'source', directory: '/project' })).rejects.toThrow('pending')
    })
    const requestId = post.mock.calls[0]!.at(-1)
    expect(requestId).toBeTruthy()
    first.unmount()
    const second = mount(api)
    const intent = second.result.current.pendingSpawn!
    expect(intent).toEqual({ machineId: 'source', requestId })
    await act(async () => {
        await expect(second.result.current.checkSpawn(intent)).resolves.toEqual({ type: 'success', sessionId: 'confirmed' })
    })
    await waitFor(() => expect(second.result.current.pendingSpawn).toBeNull())
    expect(receipt.mock.calls).toEqual([['source', requestId], ['source', requestId]])
    expect(post).toHaveBeenCalledTimes(1)
})

it('does not consume a late reply after leaving the page; explicit new intent rotates the ID', async () => {
    let finish!: () => void
    const post = vi.fn().mockImplementationOnce(() => new Promise(resolve => {
        finish = () => resolve({ type: 'success', sessionId: 'old' })
    })).mockResolvedValueOnce({ type: 'success', sessionId: 'new' })
    const api = { getOperationScope: () => 'user', spawnSession: post } as unknown as ApiClient
    const first = mount(api)
    const input = { machineId: 'source', directory: '/project' }
    const response = first.result.current.spawnSession(input)
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1))
    first.unmount()
    finish()
    await expect(response).rejects.toThrow('identity changed')
    const next = mount(api)
    const intent = next.result.current.pendingSpawn!
    act(() => next.result.current.startNewIntent(intent))
    expect(pendingSpawn('user')).toBeNull()
    expect(post).toHaveBeenCalledTimes(1)
    await act(async () => {
        await expect(next.result.current.spawnSession(input)).resolves.toMatchObject({ sessionId: 'new' })
    })
    expect(post.mock.calls[1]!.at(-1)).not.toBe(intent.requestId)
})
