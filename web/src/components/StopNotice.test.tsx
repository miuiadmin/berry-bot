import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { StopPhase } from '@/hooks/useStopSession'
import { stopNoticeFor } from './StopNotice'

const t = (key: string, params?: Record<string, string | number>) => (params ? `${key}:${JSON.stringify(params)}` : key)
const actions = { force: vi.fn(), retry: vi.fn(), send: vi.fn() }
const view = (phase: StopPhase, parkedCount = 0, pausedTasks = 0) => stopNoticeFor({ phase, parkedCount, pausedTasks }, actions, t)

describe('the notice of a stop', () => {
    beforeEach(() => {
        vi.clearAllMocks()
    })

    it.each([
        ['stopping', 'stopNotice.stopping', 'stopNotice.stoppingBody', 'stopNotice.force', 'force', null],
        ['forcing', 'stopNotice.forcing', '', undefined, undefined, null],
        ['failed', 'stopNotice.failed', '', 'stopNotice.retry', 'retry', null],
    ] as const)('while the session is %s it says so, stays up, and offers what there is to do', (phase, title, body, label, handler, durationMs) => {
        const notice = view(phase, 3)
        expect(notice.title).toBe(title)
        expect(notice.body).toBe(body)
        expect(notice.durationMs).toBe(durationMs)
        if (label === undefined) {
            expect(notice.action).toBeUndefined()
            return
        }
        expect(notice.action?.label).toBe(label)
        notice.action?.onClick()
        expect(actions[handler]).toHaveBeenCalledTimes(1)
    })

    it.each([
        ['stopped', 'stopNotice.stopped', '', 2_000],
        ['forced', 'stopNotice.forced', 'stopNotice.forcedBody', 8_000],
        ['detached', 'stopNotice.detached', 'stopNotice.detachedBody', 8_000],
    ] as const)('once the session is %s it goes by itself when there is nothing left to send', (phase, title, body, durationMs) => {
        expect(view(phase)).toEqual({ title, body, durationMs })
    })

    it.each(['stopped', 'forced', 'detached'] as const)('after a %s with messages parked in the queue it says how many, offers to send them, and stays', (phase) => {
        const notice = view(phase, 2)
        expect(notice.title).toBe(`stopNotice.${phase}`)
        expect(notice.body).toContain('stopNotice.stoppedParked:{"count":2}')
        expect(notice.action?.label).toBe('stopNotice.send')
        expect(notice.durationMs).toBeNull()
        notice.action?.onClick()
        expect(actions.send).toHaveBeenCalledTimes(1)
    })

    it('says when tasks were paused by a forced stop', () => {
        expect(view('forced', 0, 1).body).toBe('stopNotice.forcedBody stopNotice.forcedTasks:{"count":1}')
        expect(view('detached', 0, 1).body).not.toContain('forcedTasks')
    })

    it('of a stop that failed on the line says it will be tried again, and stays up with Retry as ever', () => {
        const notice = stopNoticeFor({ phase: 'failed', parkedCount: 0, pausedTasks: 0, owed: true }, actions, t)
        expect(notice).toEqual({
            title: 'stopNotice.failed',
            body: 'stopNotice.failedLineBody',
            action: { label: 'stopNotice.retry', onClick: actions.retry },
            durationMs: null,
        })
        // One the hub refused is not said that of: nothing asks for it again on its own.
        expect(view('failed').body).toBe('')
    })
})
