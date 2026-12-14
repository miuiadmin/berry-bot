import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { sendCommandId } from './sessionCommands'
import { ApiClient, MODEL_SWITCH_TIMEOUT_MS } from './client'

it('matches native SHA-256 over HTTP for Unicode, block boundaries and long IDs', async () => {
    vi.stubGlobal('crypto', {})
    try {
        for (const localId of ['🍓中文', 'a'.repeat(50), 'a'.repeat(51), 'b'.repeat(59), '超长'.repeat(4096)]) {
            expect(await sendCommandId(localId)).toBe(createHash('sha256').update(`send:${localId}`).digest('hex'))
        }
    } finally {
        vi.unstubAllGlobals()
    }
})

const id = 'reusable-command-id'
const sessionId = 's/1'
const path = '/api/sessions/s%2F1/commands'
const result = { status: 'steered', localId: 'm' }
const completed = { contract: 1, commandId: id, sessionId, kind: 'steer', state: 'completed', result }
const json = (body: unknown, status = 200) => Response.json(body, { status })

async function setup(options?: ConstructorParameters<typeof ApiClient>[1], version: unknown = 1) {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json({ clientCapabilities: { sessionCommands: version } }))
    const api = new ApiClient('token', options)
    await api.getBootstrap()
    fetch.mockClear()
    return { api, fetch }
}

afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
})

describe('session commands', () => {
    it('negotiates independently, uses stable UTF-8 send keys across retries and independent UUIDs otherwise', async () => {
        const { api, fetch } = await setup()
        const commands: Array<{ kind: string; commandId: string; payload: unknown }> = []
        const results: Record<string, unknown> = {
            send: { ok: true, cancelledBeforeArrival: true }, model: { ok: true },
            cancel: { status: 'cancelled', localId: 'm' }, retry: { status: 'retried', localId: 'm' },
            steer: result, 'deliver-now': { status: 'delivered', localId: 'm' }
        }
        fetch.mockImplementation(async (url, init) => {
            expect(url).toBe(path)
            expect(init?.method).toBe('POST')
            expect(init?.redirect).toBe('error')
            const command = JSON.parse(String(init?.body))
            expect(command.contract).toBe(1)
            if (command.kind === 'cancel') expect(init?.keepalive).toBe(true)
            commands.push(command)
            return json({ ...completed, kind: command.kind, commandId: command.commandId, result: results[command.kind] })
        })
        for (let i = 0; i < 2; i++) {
            await expect(api.sendMessage(sessionId, 'hello', '重发-🍓', [], 123, 'queue')).resolves.toEqual(results.send)
        }
        await api.sendMessage(sessionId, 'hello')
        await api.cancelMessage(sessionId, 'm', { automatic: true })
        await api.cancelMessage(sessionId, 'm')
        await api.retryIndeterminateMessage(sessionId, 'm')
        await api.steerMessage(sessionId, 'm')
        await api.deliverQueuedMessageNow(sessionId, 'm')
        await api.setModel(sessionId, { provider: 'a', modelId: 'b' }, { effort: null })
        expect(commands[0]).toEqual(commands[1])
        expect(commands[0]?.commandId).toBe('c59b2344e07c7ad68f0cf52e7f1d41111c645b219dc41c825799cdf24c2717c9')
        expect(commands.slice(1).map(c => [c.kind, c.payload])).toEqual([
            ['send', { text: 'hello', localId: '重发-🍓', attachments: [], scheduledAt: 123, deliveryMode: 'queue' }],
            ['send', { text: 'hello' }], ['cancel', { messageId: 'm', automatic: true }], ['cancel', { messageId: 'm' }],
            ['retry', { messageId: 'm' }], ['steer', { messageId: 'm' }], ['deliver-now', { messageId: 'm' }],
            ['model', { model: { provider: 'a', modelId: 'b' }, effort: null }]
        ])
        const ids = commands.slice(2).map(c => c.commandId)
        expect(new Set(ids).size).toBe(7)
        for (const key of ids) expect(key).toMatch(/^[a-f0-9-]{36}$/)
    })

    it.each(['1', 2, true])('keeps legacy writes without version 1 (%s)', async version => {
        const { api, fetch } = await setup(undefined, version)
        fetch.mockResolvedValueOnce(json({ ok: true }))
        await api.sendMessage(sessionId, 'hello', 'local')
        expect(fetch.mock.calls[0]?.[0]).toBe('/api/sessions/s%2F1/messages')
    })

    it('revokes only on explicit commands_unavailable and preserves legacy automatic cancel', async () => {
        const { api, fetch } = await setup()
        fetch.mockResolvedValueOnce(json({ code: 'commands_unavailable' }, 409))
            .mockResolvedValueOnce(json({ status: 'cancelled', localId: 'm' }))
        await api.cancelMessage(sessionId, 'm/1', { automatic: true })
        expect(fetch).toHaveBeenCalledTimes(2)
        expect(fetch.mock.calls[1]).toEqual(['/api/sessions/s%2F1/messages/m%2F1?automatic=1', expect.objectContaining({ method: 'DELETE', keepalive: true })])
        expect(api.sessionCommandsAvailable()).toBe(false)
    })

    it.each([401, 403, 404, 409, 503])('preserves HTTP %s without refreshing, probing or rewriting', async status => {
        const onUnauthorized = vi.fn().mockResolvedValue('other')
        const { api, fetch } = await setup({ onUnauthorized })
        const body = status === 409 ? { error: 'commands_unavailable' } : { code: 'commands_unavailable' }
        fetch.mockResolvedValueOnce(json(body, status))
        await expect(api.steerMessage(sessionId, 'm')).rejects.toMatchObject({ status, body: JSON.stringify(body), code: 'commands_unavailable' })
        expect(api.sessionCommandsAvailable()).toBe(true)
        expect(fetch).toHaveBeenCalledTimes(1)
        expect(onUnauthorized).not.toHaveBeenCalled()
    })

    it.each([[409, 'command_pending'], [503, 'command_unknown']] as const)('reads once after %i %s', async (status, code) => {
        const { api, fetch } = await setup()
        fetch.mockResolvedValueOnce(json({ code }, status)).mockResolvedValueOnce(json(completed))
        await expect(api.steerMessage(sessionId, 'm', { commandId: id })).resolves.toEqual(result)
        expect(fetch.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([[path, 'POST'], [`${path}/${id}`, 'GET']])
    })

    it('keeps the original network error when receipt lookup fails, then retries the same send key', async () => {
        const { api, fetch } = await setup()
        const failure = new TypeError('lost send')
        fetch.mockRejectedValueOnce(failure).mockResolvedValueOnce(json({ code: 'not_found' }, 404))
        await expect(api.sendMessage(sessionId, 'hello', 'local')).rejects.toBe(failure)
        expect(fetch).toHaveBeenCalledTimes(2)
        const commandId = JSON.parse(String(fetch.mock.calls[0]?.[1]?.body)).commandId
        expect(fetch.mock.calls[1]?.[0]).toBe(`${path}/${commandId}`)
        fetch.mockResolvedValueOnce(json({ ...completed, commandId, kind: 'send', result: { ok: true } }))
        await expect(api.sendMessage(sessionId, 'hello', 'local')).resolves.toEqual({ ok: true })
        expect(fetch.mock.calls[2]?.[1]?.body).toBe(fetch.mock.calls[0]?.[1]?.body)
    })

    it('exposes the original key and supports manual replay and explicit failed receipts', async () => {
        const { api, fetch } = await setup()
        const failure = new TypeError('offline')
        fetch.mockRejectedValueOnce(failure).mockResolvedValueOnce(json({ ...completed, state: 'unknown' }))
        await expect(api.steerMessage(sessionId, 'm', { commandId: id })).rejects.toBe(failure)
        expect(failure).toMatchObject({ commandId: id })
        expect(fetch).toHaveBeenCalledTimes(2)
        const failed = { contract: 1, commandId: id, sessionId, kind: 'steer', state: 'failed', status: 409, error: { code: 'busy' } }
        fetch.mockResolvedValueOnce(json(failed)).mockResolvedValueOnce(json(completed))
        await expect(api.getCommandReceipt(sessionId, id)).resolves.toEqual(failed)
        await expect(api.steerMessage(sessionId, 'm', { commandId: id })).resolves.toEqual(result)
        expect(fetch.mock.calls[0]?.[1]?.body).toBe(fetch.mock.calls[3]?.[1]?.body)
        await expect(api.steerMessage(sessionId, 'm', { commandId: '../invalid' })).rejects.toThrow()
        expect(fetch).toHaveBeenCalledTimes(4)
    })

    it.each([{ sessionId: 'elsewhere' }, { kind: 'retry' }, { commandId: 'different-command-id' }, { result: {} }, { state: 'pending' }])('rejects invalid completion %j', async patch => {
        const { api, fetch } = await setup()
        fetch.mockResolvedValueOnce(json({ ...completed, ...patch }))
        await expect(api.steerMessage(sessionId, 'm', { commandId: id })).rejects.toThrow()
        const error = new TypeError('lost')
        fetch.mockRejectedValueOnce(error).mockResolvedValueOnce(json({ ...completed, ...patch }))
        await expect(api.steerMessage(sessionId, 'm', { commandId: id })).rejects.toBe(error)
        expect(fetch).toHaveBeenCalledTimes(3)
    })

    it.each(['token', 'origin', 'abort'])('suppresses further requests after %s change', async change => {
        let token = 'token', origin = 'https://a.test'
        const controller = new AbortController()
        const { api, fetch } = await setup({ getToken: () => token, getTransportOrigin: () => origin })
        fetch.mockImplementationOnce(async () => {
            if (change === 'token') token = 'other'
            if (change === 'origin') origin = 'https://b.test'
            if (change === 'abort') controller.abort()
            throw new TypeError('offline')
        })
        await expect(api.steerMessage(sessionId, 'm', { signal: controller.signal })).rejects.toThrow()
        expect(fetch).toHaveBeenCalledTimes(1)
        expect(api.sessionCommandsAvailable()).toBe(change === 'abort')
    })

    it('uses the model deadline and recovers from timeout with a single receipt', async () => {
        vi.useFakeTimers()
        const { api, fetch } = await setup()
        fetch.mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
        })).mockResolvedValueOnce(json({ ...completed, kind: 'model', result: { ok: true } }))
        const waiting = api.setModel(sessionId, 'm', { effort: 'high', commandId: id })
        await vi.advanceTimersByTimeAsync(MODEL_SWITCH_TIMEOUT_MS - 1)
        expect(fetch).toHaveBeenCalledTimes(1)
        await vi.advanceTimersByTimeAsync(1)
        await expect(waiting).resolves.toBeUndefined()
        expect(fetch).toHaveBeenCalledTimes(2)
    })
})
