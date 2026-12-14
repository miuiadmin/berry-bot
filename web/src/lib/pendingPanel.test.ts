import { describe, expect, it } from 'vitest'
import type { SessionTask } from '@berry/protocol'
import type { DecryptedMessage } from '@/types/api'
import { formatPendingTabTime, summarizePendingPanel } from './pendingPanel'

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE

function scheduled(scheduledAt: number): DecryptedMessage {
    return {
        id: `s-${scheduledAt}`, localId: `l-${scheduledAt}`, seq: 1, createdAt: 1, invokedAt: null, scheduledAt, status: 'queued',
        content: { role: 'user', content: { type: 'text', text: 'later' } },
    } as DecryptedMessage
}

function task(overrides: Partial<SessionTask> = {}): SessionTask {
    return {
        id: 'task-1', sessionId: 'session-1', kind: 'repeat', state: 'active', items: [{ text: 'check' }],
        intervalMs: 10 * MINUTE, maxRuns: null, runCount: 0, totalRuns: null, nextRunAt: null, pending: false,
        startAt: 1, lastRunAt: null, lastError: null, createdAt: 1, updatedAt: 1, ...overrides,
    }
}

function waiting(localId: string): DecryptedMessage {
    return {
        id: `server-${localId}`, localId, seq: 1, createdAt: 1, invokedAt: null, scheduledAt: null, status: 'queued',
        content: { role: 'user', content: { type: 'text', text: 'sent while the agent was working' } },
    } as DecryptedMessage
}

describe('summarizePendingPanel', () => {
    const now = 1_000_000_000_000

    it('is not there while nothing waits, nothing is scheduled and the session has no task', () => {
        expect(summarizePendingPanel([], [], [], false, now)).toEqual({ count: 0, nextAt: null, needsAttention: false, visible: false })
    })

    it('is there for the messages waiting for the agent alone, with no next time to show: they go when the agent is free', () => {
        expect(summarizePendingPanel([], [waiting('l-a'), waiting('l-b')], [], false, now)).toEqual({
            count: 2, nextAt: null, needsAttention: false, visible: true,
        })
    })

    it('counts the messages waiting, the scheduled sends and the tasks, and names the earliest moment one of them goes out by itself', () => {
        const summary = summarizePendingPanel(
            [scheduled(now + 50 * MINUTE), scheduled(now + 20 * MINUTE)],
            [waiting('l-a')],
            [task({ nextRunAt: now + 35 * MINUTE }), task({ id: 'task-2', nextRunAt: now + 5 * MINUTE })],
            false,
            now,
        )
        expect(summary.count).toBe(5)
        expect(summary.nextAt).toBe(now + 5 * MINUTE)
        expect(summary.needsAttention).toBe(false)
        expect(summary.visible).toBe(true)
    })

    it('waits for nothing from a paused task, one whose prompt is out, or one that is due already', () => {
        expect(summarizePendingPanel([], [], [task({ state: 'paused', nextRunAt: null })], false, now).nextAt).toBeNull()
        expect(summarizePendingPanel([], [], [task({ nextRunAt: null })], false, now).nextAt).toBeNull()
        // Due now: there is no next time to show for it.
        expect(summarizePendingPanel([], [], [task({ nextRunAt: now - MINUTE })], false, now).nextAt).toBeNull()
        // With a scheduled send waiting, that one is the next.
        expect(summarizePendingPanel([scheduled(now + 20 * MINUTE)], [], [task({ nextRunAt: now - MINUTE })], false, now).nextAt).toBe(now + 20 * MINUTE)
    })

    it('carries a mark when a task is held up, or the task list could not be read', () => {
        expect(summarizePendingPanel([], [], [task({ lastError: 'machine_offline' })], false, now).needsAttention).toBe(true)
        expect(summarizePendingPanel([scheduled(now + MINUTE)], [waiting('l-a')], [], false, now).needsAttention).toBe(false)
        // A failed load with nothing to show is still something to open: the retry is in there.
        const failed = summarizePendingPanel([], [], [], true, now)
        expect(failed).toEqual({ count: 0, nextAt: null, needsAttention: true, visible: true })
    })
})

describe('formatPendingTabTime', () => {
    const locale = 'en-US'
    // A Tuesday, 10:30 in the machine's own zone, wherever the test runs.
    const now = new Date(2026, 10, 3, 10, 30).getTime()

    it('is the clock time while it is today', () => {
        expect(formatPendingTabTime(new Date(2026, 10, 3, 20, 5).getTime(), now, locale)).toBe('8:05 PM')
        expect(formatPendingTabTime(new Date(2026, 10, 3, 23, 59).getTime(), now, locale)).toBe('11:59 PM')
    })

    it('is the weekday up to a week ahead, and the date beyond', () => {
        expect(formatPendingTabTime(now + DAY, now, locale)).toBe('Wed')
        // Six days ahead is still Monday; seven is the Monday after, by its date.
        expect(formatPendingTabTime(now + 6 * DAY, now, locale)).toBe('Mon')
        expect(formatPendingTabTime(now + 7 * DAY, now, locale)).toBe('11/10')
        expect(formatPendingTabTime(new Date(2027, 0, 2, 9).getTime(), now, locale)).toBe('1/2')
    })

    it('follows the calendar, not the clock: 11 pm to 1 am is tomorrow', () => {
        const lateEvening = new Date(2026, 10, 3, 23, 0).getTime()
        const afterMidnight = new Date(2026, 10, 4, 1, 0).getTime()
        expect(formatPendingTabTime(afterMidnight, lateEvening, locale)).toBe('Wed')
    })

    it("is said in the app's language", () => {
        const at = new Date(2026, 10, 4, 9, 0).getTime()
        expect(formatPendingTabTime(at, now, 'zh-CN')).toBe('周三')
        expect(formatPendingTabTime(new Date(2026, 10, 3, 20, 5).getTime(), now, 'zh-CN')).toBe('20:05')
    })
})
