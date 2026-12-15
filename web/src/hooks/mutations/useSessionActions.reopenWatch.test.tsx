import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, waitFor, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import type { ApiClient } from '@/api/client'
import { useSessionActions } from './useSessionActions'

/**
 * A reopen whose request died (a navigation, a dropped connection — the hub logs `499` and keeps opening
 * the session) is not reported as a failure: the session's row is watched instead. That dead end is how a
 * conversation looked unrecoverable with the hub alive and the restart already running.
 */
function wrapper(client: QueryClient) {
    return ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
    )
}

describe('reopen that never got its answer', () => {
    beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }))
    afterEach(() => vi.useRealTimers())

    it('watches the row instead of reporting a failure', async () => {
        const getSession = vi.fn(async () => ({ session: { id: 's1', active: true } }))
        const reopenSession = vi.fn(async () => {
            const error = new Error('The operation was aborted')
            error.name = 'AbortError'
            throw error
        })
        const api = { getSession, reopenSession } as unknown as ApiClient
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })

        const { result } = renderHook(
            () => useSessionActions(api, 's1', 'dsh'),
            { wrapper: wrapper(client) },
        )

        await act(async () => {
            await result.current.reopenSession().catch(() => undefined)
        })

        await act(async () => {
            vi.advanceTimersByTime(3_500)
        })

        await waitFor(() => expect(getSession).toHaveBeenCalledWith('s1'))
    })
})
