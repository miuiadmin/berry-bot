import { describe, expect, it } from 'vitest'
import type { SessionSummary } from '@berry/protocol'
import {
    hasAgentForegroundWork,
    hasInProgressJobSession,
    hasRunningAttachedJob,
    hasStaleAttachedJob,
    isAgentForegroundThinking,
} from './sessionInProgress'

function makeSession(overrides: Partial<SessionSummary>): SessionSummary {
    return {
        id: 'session-1',
        active: false,
        thinking: false,
        activeAt: 0,
        thinkingAt: 0,
        updatedAt: 0,
        createdAt: 0,
        pinned: false,
        globalPinned: false,
        metadata: null,
        backgroundTaskCount: 0,
        pendingRequestsCount: 0,
        attachedJob: null,
        attachedJobUpdatedAt: 0,
        ...overrides,
    } as SessionSummary
}

const runningJob = {
    key: 'batch',
    label: 'Batch',
    status: 'running' as const,
    heartbeatAt: 1,
    startedAt: 1,
    updatedAt: 1,
}

describe('sessionInProgress', () => {
    it('detects running attached jobs for display', () => {
        expect(hasRunningAttachedJob(makeSession({ attachedJob: runningJob }))).toBe(true)
        expect(hasRunningAttachedJob(makeSession({ attachedJob: { ...runningJob, status: 'completed' } }))).toBe(false)
    })

    it('answers "in progress" only while a running job keeps reporting', () => {
        const now = 10 * 60 * 60 * 1000
        const fresh = { ...runningJob, heartbeatAt: now - 60_000 }
        const zombie = { ...runningJob, heartbeatAt: now - 16 * 60_000 }
        expect(hasInProgressJobSession(makeSession({ attachedJob: fresh }), now)).toBe(true)
        expect(hasInProgressJobSession(makeSession({ attachedJob: zombie }), now)).toBe(false)
        expect(hasInProgressJobSession(makeSession({ attachedJob: { ...fresh, status: 'completed' } }), now)).toBe(false)
        // An archived row keeps its meter but is not in progress.
        expect(hasInProgressJobSession(makeSession({
            attachedJob: fresh,
            metadata: { path: '/p', lifecycleState: 'archived' },
        }), now)).toBe(false)
    })

    it('keeps a reporting sibling in progress when the projected primary row is old', () => {
        const now = 10 * 60 * 60 * 1000
        const mixed = { ...runningJob, heartbeatAt: 1, latestRunningHeartbeatAt: now - 60_000 }
        expect(hasInProgressJobSession(makeSession({ attachedJob: mixed }), now)).toBe(true)
    })

    it('keeps real foreground thinking when a job is also attached (#1553)', () => {
        const session = makeSession({
            active: true,
            thinking: true,
            attachedJob: runningJob,
        })
        expect(isAgentForegroundThinking(session)).toBe(true)
        expect(hasAgentForegroundWork(session)).toBe(true)
    })

    it('defers to pending chrome instead of the thinking spinner', () => {
        const session = makeSession({
            active: true,
            thinking: true,
            pendingRequestsCount: 1,
            attachedJob: runningJob,
        })
        expect(isAgentForegroundThinking(session)).toBe(false)
        expect(hasAgentForegroundWork(session)).toBe(false)
    })

    it('still treats background tasks as foreground work', () => {
        expect(hasAgentForegroundWork(makeSession({
            active: true,
            backgroundTaskCount: 2,
            attachedJob: runningJob,
        }))).toBe(true)
    })

    // "Busy" and "clearable" are the hub's answers (`?jobStates=true`), aged on
    // the hub's clock. A row carrying them is not re-derived here, in any
    // direction — that split is what made three clients disagree about one
    // heartbeat (2026-12-11 audit, A).
    describe('hub verdict', () => {
        const now = 10 * 60 * 60 * 1000

        it('takes the verdict that contradicts the local reading', () => {
            // A heartbeat a minute old would be live by local arithmetic; the
            // hub knows the supervisor is gone.
            expect(hasInProgressJobSession(makeSession({
                attachedJob: { ...runningJob, heartbeatAt: now - 60_000 },
                attachedJobState: 'stale',
                attachedJobLiveUntil: null,
            }), now)).toBe(false)
            expect(hasStaleAttachedJob(makeSession({
                attachedJob: { ...runningJob, heartbeatAt: now - 60_000 },
                attachedJobState: 'stale',
                attachedJobLiveUntil: null,
            }), now)).toBe(true)
        })

        it('keeps a row the hub calls live even when its row heartbeat looks old', () => {
            const session = makeSession({
                attachedJob: { ...runningJob, heartbeatAt: 1 },
                attachedJobState: 'live',
                attachedJobLiveUntil: now + 60_000,
            })
            expect(hasInProgressJobSession(session, now)).toBe(true)
            expect(hasStaleAttachedJob(session, now)).toBe(false)
        })

        it('ages the verdict by the deadline, not by the heartbeat', () => {
            const liveUntil = now + 60_000
            const stale = makeSession({
                attachedJob: { ...runningJob, heartbeatAt: now },
                attachedJobState: 'live',
                attachedJobLiveUntil: liveUntil,
            })
            expect(hasInProgressJobSession(stale, liveUntil)).toBe(true)
            expect(hasInProgressJobSession(stale, liveUntil + 1)).toBe(false)
            expect(hasStaleAttachedJob(stale, liveUntil + 1)).toBe(true)
        })

        it('counts nothing as clearable that is not a running row', () => {
            expect(hasStaleAttachedJob(makeSession({ attachedJobState: 'none', attachedJobLiveUntil: null }), now)).toBe(false)
            expect(hasStaleAttachedJob(makeSession({ attachedJob: { ...runningJob, status: 'completed' } }), now)).toBe(false)
            // An archived row keeps its meter but is not work in progress.
            expect(hasInProgressJobSession(makeSession({
                attachedJob: { ...runningJob, heartbeatAt: now - 60_000 },
                attachedJobState: 'live',
                attachedJobLiveUntil: now + 60_000,
                metadata: { path: '/p', lifecycleState: 'archived' },
            }), now)).toBe(false)
        })
    })
})
