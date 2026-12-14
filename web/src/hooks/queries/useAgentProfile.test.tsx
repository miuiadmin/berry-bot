import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import type { PropsWithChildren } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { ApiClient } from '@/api/client'
import { useAgentProfile } from './useAgentProfile'

const capabilities = { modelChange: false, effort: false, reasoningEffort: true, combinedEffort: false, steer: true }
const profile = { contract: 1, sessionId: 's/1', flavor: 'codex', capabilities }

afterEach(() => { vi.restoreAllMocks() })

it('responds to delayed bootstrap and revocation without sharing a cached profile between credentials', async () => {
    const bootstrap = { clientCapabilities: { agentDirectory: 1 } }
    const fetch = vi.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(Response.json(bootstrap))
        .mockResolvedValueOnce(Response.json(profile))
        .mockResolvedValueOnce(Response.json({}))
        .mockResolvedValueOnce(Response.json(bootstrap))
        .mockResolvedValueOnce(Response.json({ ...profile, capabilities: { ...capabilities, modelChange: true } }))
    let token = 'first-secret'
    const api = new ApiClient(token, { getToken: () => token })
    const client = new QueryClient()
    const { result, unmount } = renderHook(() => useAgentProfile(api, profile.sessionId, profile.flavor, true, false), {
        wrapper: ({ children }: PropsWithChildren) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
    })
    expect(fetch).not.toHaveBeenCalled()
    await act(async () => { await api.getBootstrap() })
    await waitFor(() => expect(result.current).toEqual(capabilities))
    expect(fetch.mock.calls[1]?.[0]).toBe('/api/sessions/s%2F1/agent-profile')
    await act(async () => { await api.getBootstrap() })
    expect(result.current).toBeUndefined()
    token = 'second-secret'
    await act(async () => { await api.getBootstrap() })
    await waitFor(() => expect(result.current?.modelChange).toBe(true))
    expect(fetch).toHaveBeenCalledTimes(5)
    expect(JSON.stringify(client.getQueryCache().getAll().map(q => q.queryKey))).not.toContain('secret')
    unmount()
})

it.each([{ flavor: 'kimi' }, { sessionId: 'wrong' }, { capabilities: {} }])('ignores mismatched profile %j', async patch => {
    vi.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(Response.json({ clientCapabilities: { agentDirectory: 1 } }))
        .mockResolvedValueOnce(Response.json({ ...profile, ...patch }))
    const api = new ApiClient('token')
    await api.getBootstrap()
    expect(await api.getAgentProfile(profile.sessionId, profile.flavor)).toBeNull()
})

it('does not apply a profile describing a stale terminal takeover', async () => {
    const api = new ApiClient('token')
    vi.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(Response.json({ clientCapabilities: { agentDirectory: 1 } }))
        .mockResolvedValueOnce(Response.json({ ...profile, capabilities: { ...capabilities, active: true, remote: false } }))
    await api.getBootstrap()
    const client = new QueryClient()
    const { result, unmount } = renderHook(() => useAgentProfile(api, profile.sessionId, profile.flavor, true, false), {
        wrapper: ({ children }: PropsWithChildren) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
    })
    await waitFor(() => expect(client.getQueryCache().getAll()[0]?.state.status).toBe('success'))
    expect(result.current).toBeUndefined()
    unmount()
})
