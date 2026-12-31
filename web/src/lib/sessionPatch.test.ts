import { describe, expect, it } from 'vitest'
import type { Session } from '@/types/api'
import { applySessionDetailPatch } from './sessionPatch'

function makeSession(overrides: Partial<Session> = {}): Session {
    return {
        id: 'session-patch',
        namespace: 'default',
        seq: 1,
        createdAt: 1_000,
        updatedAt: 2_000,
        active: true,
        activeAt: 2_000,
        metadata: null,
        metadataVersion: 1,
        agentState: null,
        agentStateVersion: 1,
        thinking: false,
        thinkingAt: 0,
        activeTurnStartedAt: null,
        model: 'claude-sonnet-4-6',
        modelReasoningEffort: null,
        effort: null,
        serviceTier: null,
        permissionMode: 'default',
        ...overrides
    }
}

describe('applySessionDetailPatch activeTurnStartedAt', () => {
    it('applies a patch carrying only the active turn start', () => {
        const next = applySessionDetailPatch(makeSession(), { activeTurnStartedAt: 5_000 })
        expect(next?.activeTurnStartedAt).toBe(5_000)
    })

    it('applies it alongside thinking and clears it with explicit null', () => {
        const started = applySessionDetailPatch(makeSession(), {
            thinking: true,
            activeTurnStartedAt: 5_000
        })
        expect(started).toMatchObject({ thinking: true, activeTurnStartedAt: 5_000 })

        const ended = applySessionDetailPatch(started!, {
            thinking: false,
            activeTurnStartedAt: null
        })
        expect(ended).toMatchObject({ thinking: false, activeTurnStartedAt: null })
    })

    it('keeps the cached value when the patch omits the field and is a no-op when equal', () => {
        const session = makeSession({ thinking: true, activeTurnStartedAt: 5_000 })
        expect(applySessionDetailPatch(session, { thinking: true })).toBeNull()
        expect(applySessionDetailPatch(session, { activeTurnStartedAt: 5_000 })).toBeNull()
        const changed = applySessionDetailPatch(session, { activeTurnStartedAt: 9_000 })
        expect(changed?.activeTurnStartedAt).toBe(9_000)
    })

    it('replace a stale previous turn start with the new turn start', () => {
        const stale = makeSession({ thinking: true, activeTurnStartedAt: 1_000 })
        const next = applySessionDetailPatch(stale, {
            thinking: true,
            activeTurnStartedAt: 8_000
        })
        expect(next?.activeTurnStartedAt).toBe(8_000)
    })
})
