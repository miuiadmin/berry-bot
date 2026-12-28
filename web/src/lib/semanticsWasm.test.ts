import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@/types/api'
import { registerWasmSemantics, resetWasmSemantics } from './semantics'
import { buildSessionSearchScoreIndex, sessionMatchesQuery } from './sessionListSearch'
import { groupSessionsByDirectory } from '@/components/SessionList'
import { sortSessionsForList, sortSessionSummaries } from './sessionListOrder'
import { classifySessionAttention, sessionIsUnread } from './sessionAttention'
import { sessionJobState } from './attachedJob'
import { hasInProgressJobSession, isPinnedInProgressSession } from './sessionInProgress'
import {
    bucketRunningSessions,
    deduplicateSessionsByAgentId,
    filterSessionsForListStatus,
    filterWorkingSessionsOnly,
    getSessionDedupKey,
    isSidebarEmptySessionStub,
    prepareSidebarSessions,
    shouldShowSessionInSidebar
} from '@/components/SessionList'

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
    deduplicateSessionsJson: vi.fn((json: string) => {
        const rows = JSON.parse(json) as Array<{ id: string }>
        return JSON.stringify(rows.slice(0, 1).map((row) => row.id))
    }),
    prepareSidebarSessionsJson: vi.fn((json: string) => {
        const rows = JSON.parse(json) as Array<{ id: string }>
        return JSON.stringify(rows.map((row) => row.id))
    }),
    filterSessionsStatusJson: vi.fn((json: string, _status: string) => {
        const rows = JSON.parse(json) as Array<{ id: string }>
        return JSON.stringify(rows.map((row) => row.id))
    }),
    filterWorkingSessionsJson: vi.fn((json: string) => {
        const rows = JSON.parse(json) as Array<{ id: string }>
        return JSON.stringify(rows.map((row) => row.id))
    }),
    sessionDedupKeyJson: vi.fn(() => 'wasm:key'),
    sessionShouldShowJson: vi.fn(() => true),
    sessionIsStubJson: vi.fn(() => false),
    bucketRunningSessionsJson: vi.fn(() => JSON.stringify({ jobs: ['b'], working: [], pending: [] })),
    sessionSearchIndexJson: vi.fn((json: string) => {
        const rows = JSON.parse(json) as Array<{ id: string }>
        return JSON.stringify({
            matchedIds: rows.filter((row) => row.id === 'b').map((row) => row.id),
            scores: [{ id: 'b', score: 7.5 }]
        })
    }),
    sessionSearchMatchesJson: vi.fn((rowJson: string) => (JSON.parse(rowJson) as { id: string }).id === 'b'),
    groupSessionsJson: vi.fn((rowsJson: string) => {
        const rows = JSON.parse(rowsJson) as Array<{ id: string; path: string; machineId: string | null }>
        const map = new Map<string, { key: string; directory: string; machineId: string | null; sessionIds: string[] }>()
        for (const row of rows) {
            const key = `${row.machineId ?? '__unknown__'}::${row.path}`
            if (!map.has(key)) map.set(key, { key, directory: row.path, machineId: row.machineId, sessionIds: [] })
            map.get(key)!.sessionIds.push(row.id)
        }
        return JSON.stringify([...map.values()].map((group) => ({
            ...group,
            latestOrderAt: 1,
            hasActiveSession: false,
            hasPinnedSession: false,
            archivedOnly: false
        })))
    }),
    groupSessionMachinesJson: vi.fn(() => JSON.stringify([])),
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

        // Sidebar list rules (session_list): the registered wasm answers win.
        expect(getSessionDedupKey(a)).toBe('wasm:key')
        expect(deduplicateSessionsByAgentId([a, b]).map((s) => s.id)).toEqual(['a'])
        expect(prepareSidebarSessions([a, b]).map((s) => s.id)).toEqual(['a', 'b'])
        expect(filterSessionsForListStatus([a, b], 'active').map((s) => s.id)).toEqual(['a', 'b'])
        expect(filterWorkingSessionsOnly([a, b]).map((s) => s.id)).toEqual(['a', 'b'])
        expect(shouldShowSessionInSidebar(a)).toBe(true)
        expect(isSidebarEmptySessionStub(a)).toBe(false)
        expect(bucketRunningSessions([a, b], 'jobs', undefined, 1000).jobs.map((s) => s.id)).toEqual(['b'])
        expect(wasm.bucketRunningSessionsJson).toHaveBeenCalledWith(expect.any(String), 'jobs', 1000)
        expect(wasm.deduplicateSessionsJson).toHaveBeenCalled()
        expect(wasm.filterSessionsStatusJson).toHaveBeenCalled()

        // Session search (session_search): the registered wasm answers win.
        const search = buildSessionSearchScoreIndex([a, b], 'home', () => 'm')
        expect([...search.matchedIds]).toEqual(['b'])
        expect(search.scores.get('b')).toBe(7.5)
        expect(sessionMatchesQuery(a, 'home', 'm')).toBe(false)
        expect(sessionMatchesQuery(b, 'home', 'm')).toBe(true)
        expect(wasm.sessionSearchIndexJson).toHaveBeenCalledWith(expect.any(String), 'home')
        expect(wasm.sessionSearchMatchesJson).toHaveBeenCalled()

        // Directory grouping (session_list groups): the registered wasm answers win.
        const groups = groupSessionsByDirectory([a, b])
        expect(groups.map((group) => group.sessions.map((session) => session.id))).toEqual([['a', 'b']])
        expect(wasm.groupSessionsJson).toHaveBeenCalled()
    })

    it('falls back to the TS implementation without a registered wasm', () => {
        const a = summary('a', { contentRevision: 100, active: false })
        expect(sessionIsUnread(a, { lastSeenAt: 500 })).toBe(false)
        expect(sessionJobState({ attachedJobState: 'none' }, 1000)).toBe('none')
        expect(hasInProgressJobSession(a, 1000)).toBe(false)
    })
})
