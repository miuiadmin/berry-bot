import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiClient, ApiTimeoutError } from './client'

const capabilities = { modelChange: false, effort: false, reasoningEffort: true, combinedEffort: false, steer: true }
const target = { scope: 'session', id: 's/1', flavor: 'codex', section: 'models' } as const
const directory = {
    contract: 1, ...target, capabilities, success: true, hasItems: true,
    items: [{ id: 'm', label: 'Model', extra: { isDefault: true } }], meta: { currentModelId: 'm' }
}
const restored = { success: true, models: [{ id: 'm', displayName: 'Model', isDefault: true }], currentModelId: 'm' }
const legacy = '/api/sessions/s%2F1/codex-models'
const unified = '/api/sessions/s%2F1/agent-directory?flavor=codex&section=models'
const unavailable = { code: 'agent_directory_unavailable' }

async function setup(options?: ConstructorParameters<typeof ApiClient>[1], clientCapabilities: unknown = { agentDirectory: 1 }) {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ clientCapabilities }))
    const api = new ApiClient('token', options)
    await api.getBootstrap()
    fetch.mockClear()
    return { api, fetch, urls: () => fetch.mock.calls.map(([url]) => url) }
}

afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
})

describe('agent directory', () => {
    it('negotiates independently, restores existing picker data and exposes the full directory', async () => {
        const { api, fetch, urls } = await setup()
        fetch.mockImplementation(async () => Response.json(directory))
        expect(await api.getSessionCodexModels(target.id)).toEqual(restored)
        expect(await api.getAgentDirectory(target)).toEqual(directory)
        expect(urls()).toEqual([unified, unified])
        expect(api.sessionCommandsAvailable()).toBe(false)
    })

    it.each([undefined, 2, '1', true])('stays legacy with version %s', async (agentDirectory) => {
        const { api, fetch, urls } = await setup(undefined, { agentDirectory, sessionCommands: 1, timelineRead: 1 })
        fetch.mockResolvedValueOnce(Response.json(restored))
        expect(await api.getAgentProfile(target.id, 'codex')).toBeNull()
        expect(await api.getAgentDirectory(target)).toBeNull()
        expect(await api.getSessionCodexModels(target.id)).toEqual(restored)
        expect(urls()).toEqual([legacy])
    })

    it('isolates the bootstrap grant by token and origin even after switching back', async () => {
        let token = 'one'
        let origin = 'https://one.test'
        const { api, fetch, urls } = await setup({ getToken: () => token, getTransportOrigin: () => origin })
        fetch.mockImplementation(async () => Response.json({ clientCapabilities: { agentDirectory: 1 } }))
        token = 'two'
        await api.getSessionCodexModels(target.id)
        token = 'one'
        await api.getSessionCodexModels(target.id)
        await api.getBootstrap()
        origin = 'https://two.test'
        await api.getSessionCodexModels(target.id)
        expect(urls()).toEqual([`https://one.test${legacy}`, `https://one.test${legacy}`, 'https://one.test/api/bootstrap?jobStates=true', `${origin}${legacy}`])
    })

    it('preserves encoded cwd and refresh, effort options, Pi providers, variants and unsuccessful catalogs', async () => {
        const { api, fetch, urls } = await setup()
        const machine = { ...directory, scope: 'machine', flavor: 'opencode', hasItems: false, items: [] }
        const variants = { 'x/y': ['max'] }
        fetch.mockResolvedValueOnce(Response.json({ ...machine, section: 'variants', meta: { variants } }))
            .mockResolvedValueOnce(Response.json({ ...machine, flavor: 'agy', success: false, meta: { error: 'offline' } }))
            .mockResolvedValueOnce(Response.json({ ...directory, flavor: 'kimi', section: 'efforts', meta: {} }))
            .mockResolvedValueOnce(Response.json({ ...directory, flavor: 'pi', items: [{ id: 'm', extra: { provider: 'p' } }], meta: {} }))
        expect(await api.getMachineOpencodeModelVariants(target.id, '/a b&c')).toEqual({ success: true, variants })
        expect(await api.getMachineAgyModels(target.id, { refresh: true })).toEqual({ success: false, error: 'offline' })
        expect(await api.getSessionKimiReasoningEffortOptions(target.id)).toEqual({ success: true, options: [{ value: 'm', name: 'Model', isDefault: true }] })
        expect(await api.callPiEndpoint(target.id, 'models')).toEqual({ success: true, availableModels: [{ modelId: 'm', provider: 'p' }] })
        expect(urls()).toEqual([
            '/api/machines/s%2F1/agent-directory?flavor=opencode&section=variants&cwd=%2Fa%20b%26c',
            '/api/machines/s%2F1/agent-directory?flavor=agy&section=models&refresh=true',
            '/api/sessions/s%2F1/agent-directory?flavor=kimi&section=efforts',
            '/api/sessions/s%2F1/agent-directory?flavor=pi&section=models'
        ])
    })

    it.each([{ scope: 'machine' }, { id: 'other' }, { flavor: 'kimi' }, { section: 'efforts' }, { capabilities: {} }, { contract: 2 }])('falls back once on malformed success %j', async (patch) => {
        const { api, fetch, urls } = await setup()
        fetch.mockResolvedValueOnce(Response.json({ ...directory, ...patch })).mockResolvedValueOnce(Response.json(restored))
        expect(await api.getSessionCodexModels(target.id)).toEqual(restored)
        expect(urls()).toEqual([unified, legacy])
    })

    it('falls back directly on invalid JSON or explicit 409 without replaying a failed legacy read', async () => {
        const { api, fetch, urls } = await setup()
        fetch.mockResolvedValueOnce(new Response('{')).mockResolvedValueOnce(Response.json(restored))
            .mockResolvedValueOnce(Response.json(unavailable, { status: 409 })).mockResolvedValueOnce(Response.json(unavailable, { status: 409 }))
        await api.getSessionCodexModels(target.id)
        await expect(api.getMachineGrokModelsForCwd('m', '/a +')).rejects.toMatchObject({ status: 409 })
        expect(urls()).toEqual([unified, legacy, '/api/machines/m/agent-directory?flavor=grok&section=models&cwd=%2Fa%20%2B', '/api/machines/m/grok-models?cwd=%2Fa%20%2B'])
    })

    it('withdraws a disabled route until bootstrap negotiates it again', async () => {
        const { api, fetch, urls } = await setup()
        fetch.mockResolvedValueOnce(Response.json(unavailable, { status: 409 }))
            .mockResolvedValueOnce(Response.json(restored)).mockResolvedValueOnce(Response.json(restored))
            .mockResolvedValueOnce(Response.json({ clientCapabilities: { agentDirectory: 1 } }))
            .mockResolvedValueOnce(Response.json(directory))
        await api.getSessionCodexModels(target.id)
        await api.getSessionCodexModels(target.id)
        expect(urls()).toEqual([unified, legacy, legacy])
        await api.getBootstrap()
        expect(await api.getSessionCodexModels(target.id)).toEqual(restored)
        expect(urls().at(-1)).toBe(unified)
    })

    it.each([403, 404, 409, 500])('does not downgrade other errors (%i)', async (status) => {
        const { api, fetch, urls } = await setup()
        fetch.mockResolvedValueOnce(Response.json(status === 409 ? { error: unavailable.code } : unavailable, { status }))
        await expect(api.getSessionCodexModels(target.id)).rejects.toMatchObject({ status })
        expect(urls()).toEqual([unified])
    })

    it('rejects stale, aborted and failed reads instead of falling back', async () => {
        let token = 'token'
        const { api, fetch, urls } = await setup({ getToken: () => token })
        const controller = new AbortController()
        fetch.mockRejectedValueOnce(new TypeError('offline')).mockImplementationOnce(async () => {
            controller.abort()
            return Response.json({})
        }).mockImplementationOnce(async () => {
            token = 'another'
            return Response.json(directory)
        })
        await expect(api.getSessionCodexModels(target.id)).rejects.toThrow('offline')
        await expect(api.getSessionCodexModels(target.id, { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
        await expect(api.getSessionCodexModels(target.id)).rejects.toThrow('identity changed')
        expect(urls()).toEqual([unified, unified, unified])
    })

    it('keeps the request timeout on the negotiated read', async () => {
        const { api, fetch, urls } = await setup()
        vi.useFakeTimers()
        fetch.mockImplementationOnce((_, init) => new Promise((_, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
        }))
        const result = expect(api.getSessionCodexModels(target.id, { timeoutMs: 15 })).rejects.toBeInstanceOf(ApiTimeoutError)
        await vi.advanceTimersByTimeAsync(16)
        await result
        expect(urls()).toEqual([unified])
    })
})
