import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@/types/api'
import { registerWasmSemantics, resetWasmSemantics } from './semantics'
import { sortSessionsForList, sortSessionSummaries } from './sessionListOrder'
import { classifySessionAttention, sessionIsUnread } from './sessionAttention'
import { sessionJobState } from './attachedJob'
import { hasInProgressJobSession, isPinnedInProgressSession } from './sessionInProgress'

const summary = (id: string, patch: Record<string, unknown> = {}) => ({
    id,
    active: true,
    thinking: false,
    createdAt: 10,
    lastUserMessageAt: 10,
    activeAt: 0,
    updatedAt: 0,
    contentRevision: 100,
    metadata: null,
    pendingRequestsCount: 0,
    pendingRequestKinds: [],
    backgroundTaskCount: 0,
    attachedJob: null,
    ...patch
}) as unknown as SessionSummary

const fakeWasm = () => ({
    calls: [] as string[],
    sortSessionsJson: vi.fn((json: string, mode: string, activeFirst: boolean) => {
        const rows = JSON.parse(json) as Array<{ id: string }>
        return JSON.stringify([...rows].reverse())
    }),
    sessionAttentionJson: vi.fn(() => JSON.stringify({ unread: true, attention: 'unread' })),
    sessionJobStateJson: vi.fn(() => 'live' as const),
    attachedJobClaimJson: vi.fn(() => null),
    sessionInProgressJson: vi.fn(() => JSON.stringify({
        hasRunningJob: true,
        hasUnarchivedJob: true,
        inProgressJob: true,
        staleJob: false,
        foregroundThinking: false,
        foregroundWork: false,
        pinnedOff: false,
        pinnedJobs: true,
        pinnedAll: true
    }))
})

afterEach(() => resetWasmSemantics())

describe('shell semantics call the registered wasm exports (K1-2)', () => {
    it('routes ordering, attention, job state and in-progress through wasm when registered', () => {
        const wasm = fakeWasm()
        registerWasmSemantics(wasm)

        const a = summary('a', { lastUserMessageAt: 10 })
        const b = summary('b', { lastUserMessageAt: 20 })
        expect(sortSessionSummaries([a, b]).map((s) => s.id)).toEqual(['b', 'a'])
        expect(wasm.sortSessionsJson).toHaveBeenCalledWith(expect.any(String), 'summary', false)
        expect(sortSessionsForList([a, b], { sort: 'created', activeFirst: true }).map((s) => s.id))
            .toEqual(['b', 'a'])
        expect(wasm.sortSessionsJson).toHaveBeenLastCalledWith(expect.any(String), 'created', true)

        // The TS implementation says false (contentRevision 100 <= lastSeenAt 500);
        // the registered wasm answer is what the shell takes.
        expect(sessionIsUnread(a, { lastSeenAt: 500 })).toBe(true)
        expect(classifySessionAttention(a, { selected: false, lastSeenAt: 500 }))
            .toEqual({ kind: 'unread' })
        expect(wasm.sessionAttentionJson).toHaveBeenCalled()

        expect(sessionJobState({ attachedJobState: 'none' }, 1000)).toBe('live')
        expect(wasm.sessionJobStateJson).toHaveBeenCalled()

        expect(hasInProgressJobSession(a, 1000)).toBe(true)
        expect(isPinnedInProgressSession(a, 'jobs', 1000)).toBe(true)
        expect(isPinnedInProgressSession(a, 'off', 1000)).toBe(false)
        expect(wasm.sessionInProgressJson).toHaveBeenCalled()
    })

    it('falls back to the TS implementation without a registered wasm', () => {
        const a = summary('a', { contentRevision: 100, active: false })
        expect(sessionIsUnread(a, { lastSeenAt: 500 })).toBe(false)
        expect(sessionJobState({ attachedJobState: 'none' }, 1000)).toBe('none')
        expect(hasInProgressJobSession(a, 1000)).toBe(false)
    })
})
