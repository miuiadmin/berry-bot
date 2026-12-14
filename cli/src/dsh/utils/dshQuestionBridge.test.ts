import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { shouldUseDshNativeQuestions, startDshQuestionBridge } from './dshQuestionBridge'

describe('native DSH question admission', () => {
    it('enables the stock launch shape without touching legacy ACP commands', () => {
        expect(shouldUseDshNativeQuestions({})).toBe(true)
        const official = { BERRY_DSH_ACP_COMMAND: '/usr/local/bin/dsh', BERRY_DSH_ACP_ARGS_JSON: '["--profile","acp"]' }
        expect(shouldUseDshNativeQuestions(official)).toBe(true)
        expect(shouldUseDshNativeQuestions({ ...official, BERRY_DSH_NATIVE_QUESTIONS: '0' })).toBe(false)
        const custom = { ...official, BERRY_DSH_ACP_COMMAND: '/custom/bin/dsh-adapter' }
        expect(shouldUseDshNativeQuestions(custom)).toBe(false)
        expect(shouldUseDshNativeQuestions({ ...custom, BERRY_DSH_NATIVE_QUESTIONS: '1' })).toBe(true)
        expect(shouldUseDshNativeQuestions({ ...official, BERRY_DSH_ACP_ARGS_JSON: '["--different"]' })).toBe(false)
    })

    it('requires the live backend credential and session, and cancels a waiting caller on disconnect', async () => {
        const token = randomUUID()
        const disconnected = vi.fn()
        const ask = vi.fn(async (_input: unknown, signal: AbortSignal) => {
            await new Promise<void>(resolve => {
                signal.addEventListener('abort', () => { disconnected(); resolve() }, { once: true })
            })
            return { status: 'canceled' as const }
        })
        const bridge = await startDshQuestionBridge({
            authorize: (received, id) => received === token && (id === undefined || id === 'current-session'),
            ask,
        })
        const controller = new AbortController()
        const call = (received: string, sessionId: string, signal?: AbortSignal) => fetch(bridge.url, {
            method: 'POST', headers: { Authorization: `Bearer ${received}` }, signal,
            body: JSON.stringify({ sessionId, questions: [{ id: 'question', question: 'Continue?' }] })
        })
        try {
            expect((await call(randomUUID(), 'current-session')).status).toBe(404)
            expect((await call(token, 'retired-session')).status).toBe(400)
            expect(ask).not.toHaveBeenCalled()
            const response = call(token, 'current-session', controller.signal).catch(error => error)
            await vi.waitFor(() => expect(ask).toHaveBeenCalledOnce())
            controller.abort()
            await expect(response).resolves.toMatchObject({ name: 'AbortError' })
            await vi.waitFor(() => expect(disconnected).toHaveBeenCalledOnce())
        } finally {
            controller.abort()
            await bridge.stop()
        }
    })
})
