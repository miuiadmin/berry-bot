import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { SessionSummary } from '@/types/api'
import { attachedJobClaim, attachedJobPrimaryState } from '@berry/protocol'
import { classifySessionAttention, sessionIsUnread } from './sessionAttention'
import { followSessionTail } from './sessionLastSeen'
import { sessionJobState } from './attachedJob'
import {
    hasAgentForegroundWork,
    hasInProgressJobSession,
    hasRunningAttachedJob,
    hasStaleAttachedJob,
    hasUnarchivedJob,
    isAgentForegroundThinking
} from './sessionInProgress'

// K1-1: the same cases `berry-protocol::session_attention` runs in Rust.
// Both sides run their own implementation over one fixture and must agree.
const goldenPath = [
    resolve(process.cwd(), '../rust/schema/session-attention-golden.json'),
    resolve(process.cwd(), 'rust/schema/session-attention-golden.json')
].find((candidate) => existsSync(candidate))
if (!goldenPath) throw new Error('session-attention-golden.json not found')
const golden = JSON.parse(readFileSync(goldenPath, 'utf8')) as { cases: Array<Record<string, any>> }

const asSummary = (raw: Record<string, any>): SessionSummary => raw as unknown as SessionSummary

const withTail = <T>(id: string, followed: boolean, run: () => T): T => {
    if (!followed) return run()
    const release = followSessionTail(id)
    try {
        return run()
    } finally {
        release()
    }
}

const manualOption = (c: Record<string, any>): { manualUnreadAt?: number | null } => {
    if (!('manualUnreadAt' in c)) return {}
    return { manualUnreadAt: c.manualUnreadAt as number | null }
}

describe('session attention golden (Rust ↔ TS)', () => {
    it('runs every golden case', () => {
        for (const c of golden.cases) {
            switch (c.kind) {
                case 'unread': {
                    const summary = asSummary(c.summary)
                    const got = withTail(summary.id, Boolean(c.tailFollowed), () =>
                        sessionIsUnread(summary, { lastSeenAt: c.lastSeenAt, ...manualOption(c) })
                    )
                    expect(got, c.name).toBe(c.expected)
                    break
                }
                case 'attention': {
                    const summary = asSummary(c.summary)
                    const got = withTail(summary.id, Boolean(c.tailFollowed), () => {
                        const attention = classifySessionAttention(summary, {
                            selected: false,
                            lastSeenAt: c.lastSeenAt,
                            ...manualOption(c)
                        })
                        return attention?.kind ?? null
                    })
                    expect(got, c.name).toBe(c.expected)
                    break
                }
                case 'job_claim': {
                    const got = attachedJobClaim(c.job, c.now)
                    expect(got, c.name).toBe(c.expected)
                    break
                }
                case 'job_verdict': {
                    const got = sessionJobState(asSummary(c.summary), c.now)
                    expect(got, c.name).toBe(c.expected)
                    break
                }
                case 'in_progress': {
                    const summary = asSummary(c.summary)
                    const now = c.now as number
                    const expected = c.expected as Record<string, boolean>
                    const activity = summary.active
                        && (hasAgentForegroundWork(summary) || (summary.pendingRequestsCount ?? 0) > 0)
                    const pinned = (mode: 'off' | 'jobs' | 'all') => {
                        if (mode === 'off') return false
                        if (mode === 'jobs') return hasInProgressJobSession(summary, now)
                        return hasInProgressJobSession(summary, now) || activity
                    }
                    expect(hasRunningAttachedJob(summary), `${c.name}: hasRunningJob`).toBe(expected.hasRunningJob)
                    expect(hasUnarchivedJob(summary), `${c.name}: hasUnarchivedJob`).toBe(expected.hasUnarchivedJob)
                    expect(hasInProgressJobSession(summary, now), `${c.name}: inProgressJob`).toBe(expected.inProgressJob)
                    expect(hasStaleAttachedJob(summary, now), `${c.name}: staleJob`).toBe(expected.staleJob)
                    expect(isAgentForegroundThinking(summary), `${c.name}: foregroundThinking`).toBe(expected.foregroundThinking)
                    expect(hasAgentForegroundWork(summary), `${c.name}: foregroundWork`).toBe(expected.foregroundWork)
                    if ('pinnedOff' in expected) expect(pinned('off'), `${c.name}: pinnedOff`).toBe(expected.pinnedOff)
                    if ('pinnedJobs' in expected) expect(pinned('jobs'), `${c.name}: pinnedJobs`).toBe(expected.pinnedJobs)
                    if ('pinnedAll' in expected) expect(pinned('all'), `${c.name}: pinnedAll`).toBe(expected.pinnedAll)
                    break
                }
                default:
                    throw new Error(`unknown golden kind ${String(c.kind)}`)
            }
        }
    })
})
