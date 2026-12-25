import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
    parseDshAssistantStreamEvent,
    shouldUseDshAssistantStream,
    startDshAssistantStreamBridge,
    type DshAssistantStreamEvent
} from './dshAssistantStreamBridge'

describe('shouldUseDshAssistantStream', () => {
    it('rides the official dsh ACP profile by default and honours the explicit switch', () => {
        expect(shouldUseDshAssistantStream({})).toBe(true)
        expect(shouldUseDshAssistantStream({ BERRY_DSH_ACP_ARGS_JSON: '["--profile","acp"]' })).toBe(true)
        expect(shouldUseDshAssistantStream({ BERRY_DSH_ACP_COMMAND: '/usr/local/bin/dsh', BERRY_DSH_ACP_ARGS_JSON: '["--profile=acp"]' })).toBe(true)
        expect(shouldUseDshAssistantStream({ BERRY_DSH_STREAM_BRIDGE: '0' })).toBe(false)
        expect(shouldUseDshAssistantStream({ BERRY_DSH_STREAM_BRIDGE: '0', BERRY_DSH_ACP_ARGS_JSON: '["--profile","acp"]' })).toBe(false)
        // A custom adapter (or another profile) must opt in explicitly.
        expect(shouldUseDshAssistantStream({ BERRY_DSH_ACP_COMMAND: '/custom/bridge' })).toBe(false)
        expect(shouldUseDshAssistantStream({ BERRY_DSH_ACP_ARGS_JSON: '["--different"]' })).toBe(false)
        expect(shouldUseDshAssistantStream({ BERRY_DSH_STREAM_BRIDGE: '1', BERRY_DSH_ACP_COMMAND: '/custom/bridge' })).toBe(true)
    })
})

describe('parseDshAssistantStreamEvent', () => {
    it('accepts the three wire shapes', () => {
        expect(parseDshAssistantStreamEvent({
            type: 'snapshot', sessionId: 's1', attemptId: 'a1', reasoning: 'think', text: 'ans'
        })).toEqual({
            type: 'snapshot', sessionId: 's1', attemptId: 'a1', reasoning: 'think', text: 'ans'
        })
        expect(parseDshAssistantStreamEvent({
            type: 'end', sessionId: 's1', attemptId: 'a1', outcome: 'abandoned'
        })).toEqual({ type: 'end', sessionId: 's1', attemptId: 'a1', outcome: 'abandoned' })
        expect(parseDshAssistantStreamEvent({
            type: 'notice', sessionId: 's1', notice: { kind: 'compaction-start' }
        })).toEqual({ type: 'notice', sessionId: 's1', notice: { kind: 'compaction-start' } })
        expect(parseDshAssistantStreamEvent({
            type: 'notice', sessionId: 's1',
            notice: { kind: 'model-retry', retry: 2, maxRetries: 5, delayMs: 1000, code: 'SERVER', message: 'busy' }
        })).toEqual({
            type: 'notice', sessionId: 's1',
            notice: { kind: 'model-retry', retry: 2, maxRetries: 5, delayMs: 1000, code: 'SERVER', message: 'busy' }
        })
        expect(parseDshAssistantStreamEvent({
            type: 'notice', sessionId: 's1', notice: { kind: 'compaction-end', error: 'boom' }
        })).toEqual({
            type: 'notice', sessionId: 's1', notice: { kind: 'compaction-end', error: 'boom' }
        })
        expect(parseDshAssistantStreamEvent({
            type: 'notice', sessionId: 's1',
            notice: { kind: 'tool-call-preparing', name: 'apply_patch', chars: 1234, elapsedMs: 5000 }
        })).toEqual({
            type: 'notice', sessionId: 's1',
            notice: { kind: 'tool-call-preparing', name: 'apply_patch', chars: 1234, elapsedMs: 5000 }
        })
    })

    it('rejects malformed frames and out-of-range values', () => {
        expect(parseDshAssistantStreamEvent(null)).toBeNull()
        expect(parseDshAssistantStreamEvent({ type: 'other' })).toBeNull()
        expect(parseDshAssistantStreamEvent({ type: 'snapshot', sessionId: '', attemptId: 'a', text: 'x' })).toBeNull()
        expect(parseDshAssistantStreamEvent({ type: 'snapshot', sessionId: 's', attemptId: '', text: 'x' })).toBeNull()
        expect(parseDshAssistantStreamEvent({ type: 'snapshot', sessionId: 's', attemptId: 'a' })).toBeNull()
        expect(parseDshAssistantStreamEvent({ type: 'snapshot', sessionId: 's', attemptId: 'a', text: 'x'.repeat(64 * 1024 + 1) })).toBeNull()
        expect(parseDshAssistantStreamEvent({ type: 'snapshot', sessionId: 's', attemptId: 'a', reasoning: 1 })).toBeNull()
        expect(parseDshAssistantStreamEvent({ type: 'end', sessionId: 's', attemptId: 'a', outcome: 'maybe' })).toBeNull()
        expect(parseDshAssistantStreamEvent({ type: 'notice', sessionId: 's', notice: { kind: 'unknown' } })).toBeNull()
        expect(parseDshAssistantStreamEvent({
            type: 'notice', sessionId: 's', notice: { kind: 'model-retry', retry: -1, maxRetries: 5, delayMs: 1 }
        })).toBeNull()
        expect(parseDshAssistantStreamEvent({
            type: 'notice', sessionId: 's', notice: { kind: 'compaction-end' }
        })).toBeNull()
        expect(parseDshAssistantStreamEvent({
            type: 'notice', sessionId: 's', notice: { kind: 'tool-call-preparing', chars: -1, elapsedMs: 1 }
        })).toBeNull()
        expect(parseDshAssistantStreamEvent({
            type: 'notice', sessionId: 's', notice: { kind: 'tool-call-preparing', name: 7, chars: 1, elapsedMs: 1 }
        })).toBeNull()
    })
})

describe('DshAssistantStreamBridge server', () => {
    afterEach(() => {
        vi.restoreAllMocks()
    })

    it('authenticates, validates and forwards live frames; removes its files on stop', async () => {
        const baseDir = await mkdtemp(join(tmpdir(), 'berry-stream-bridge-test-'))
        const token = randomUUID()
        const seen: DshAssistantStreamEvent[] = []
        const bridge = await startDshAssistantStreamBridge({
            authorize: (received, sessionId) => received === token && (sessionId === undefined || sessionId === 'current-session'),
            onEvent: (event) => { seen.push(event) }
        }, { baseDir })
        const post = (body: unknown, auth = token) => fetch(bridge.url, {
            method: 'POST',
            headers: { Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
        })
        try {
            expect(existsSync(bridge.patchPath)).toBe(true)
            expect(existsSync(join(dirname(bridge.patchPath), 'streamer.mjs'))).toBe(true)
            expect(readFileSync(join(dirname(bridge.patchPath), 'streamer.mjs'), 'utf8')).toContain("agent/assistant-stream")
            expect(readFileSync(bridge.patchPath, 'utf8')).toContain('berry-assistant-stream')

            expect((await post({ type: 'snapshot', sessionId: 'current-session', attemptId: 'a1', text: 'hi' }, randomUUID())).status).toBe(404)
            expect((await post({ type: 'snapshot', sessionId: 'retired-session', attemptId: 'a1', text: 'hi' })).status).toBe(400)
            expect((await post({ type: 'nonsense', sessionId: 'current-session' })).status).toBe(400)
            expect(seen).toEqual([])

            expect((await post({ type: 'snapshot', sessionId: 'current-session', attemptId: 'a1', reasoning: 'think' })).status).toBe(200)
            expect((await post({ type: 'end', sessionId: 'current-session', attemptId: 'a1', outcome: 'abandoned' })).status).toBe(200)
            expect((await post({
                type: 'notice', sessionId: 'current-session',
                notice: { kind: 'model-retry', retry: 1, maxRetries: 5, delayMs: 500, code: 'SERVER', message: 'busy' }
            })).status).toBe(200)
            expect(seen).toEqual([
                { type: 'snapshot', sessionId: 'current-session', attemptId: 'a1', reasoning: 'think' },
                { type: 'end', sessionId: 'current-session', attemptId: 'a1', outcome: 'abandoned' },
                {
                    type: 'notice', sessionId: 'current-session',
                    notice: { kind: 'model-retry', retry: 1, maxRetries: 5, delayMs: 500, code: 'SERVER', message: 'busy' }
                }
            ])
        } finally {
            const dir = dirname(bridge.patchPath)
            await bridge.stop()
            expect(existsSync(dir)).toBe(false)
            await rm(baseDir, { recursive: true, force: true })
        }
    })

    it('re-creates patch.yml and streamer.mjs when external cleanup removes them', async () => {
        const baseDir = await mkdtemp(join(tmpdir(), 'berry-stream-bridge-base-'))
        const bridge = await startDshAssistantStreamBridge({
            authorize: () => true,
            onEvent: () => {}
        }, { baseDir })
        try {
            const dir = dirname(bridge.patchPath)
            await rm(dir, { recursive: true, force: true })
            await bridge.ensure()
            expect(existsSync(bridge.patchPath)).toBe(true)
            expect(existsSync(join(dir, 'streamer.mjs'))).toBe(true)
        } finally {
            await bridge.stop()
            await rm(baseDir, { recursive: true, force: true })
        }
    })
})
