import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { I18nProvider } from '@/lib/i18n-context'
import { SessionStatusPanel } from './SessionStatusPanel'

describe('SessionStatusPanel trigger visibility', () => {
    afterEach(() => {
        cleanup()
    })

    it('hides the routine running summary bar (activity, phase, tasks, context)', () => {
        const { container } = render(
            <I18nProvider>
                <SessionStatusPanel
                    status={{
                        summary: {
                            activity: 'foreground',
                            phase: 'thinking',
                            tasksCompleted: 4,
                            tasksTotal: 4,
                            contextPercent: 14,
                            line: [
                                { kind: 'activity', params: { activity: 'foreground' } },
                                { kind: 'phase', params: { phase: 'thinking' } },
                                { kind: 'tasks', count: 4, total: 4 },
                                { kind: 'context', count: 14 },
                            ],
                        },
                        plan: { entries: [] },
                    }}
                />
            </I18nProvider>,
        )
        expect(screen.queryByTestId('session-status-trigger')).toBeNull()
        expect(container.textContent).toBe('')
    })

    it('hides the strip while background tasks, subagents or workflows are alive', () => {
        const { container } = render(
            <I18nProvider>
                <SessionStatusPanel
                    status={{
                        summary: { activity: 'foreground' },
                        items: [
                            { id: 'bg-1', kind: 'background_task', title: 'Build', phase: 'active', status: 'running' },
                            { id: 'wf-1', kind: 'workflow', title: 'Workflow', phase: 'active', status: 'running' },
                        ],
                    }}
                />
            </I18nProvider>,
        )
        expect(screen.queryByTestId('session-status-trigger')).toBeNull()
        expect(container.textContent).toBe('')
    })

    it('shows the strip while a prompt wait is pending', () => {
        render(
            <I18nProvider>
                <SessionStatusPanel
                    status={{
                        summary: { activity: 'awaiting_human' },
                        waiting: { promptWait: { waiting: true, reason: 'queued' } },
                    }}
                />
            </I18nProvider>,
        )
        expect(screen.getByTestId('session-status-trigger')).toBeTruthy()
    })
})

describe('SessionStatusPanel notice ack', () => {
    afterEach(() => {
        cleanup()
        vi.restoreAllMocks()
    })

    it('dismisses an active notice and calls onAckNotice with its noticeId', async () => {
        const onAckNotice = vi.fn(async () => ({ ok: true, noticeId: 'n-quota', ackedAt: 1 }))
        render(
            <I18nProvider>
                <SessionStatusPanel
                    status={{
                        summary: { activity: 'foreground' },
                        activeNotices: [
                            {
                                noticeId: 'n-quota',
                                code: 'model.quota_exhausted',
                                severity: 'critical',
                                title: 'Quota exhausted',
                                message: 'Switch gateway to continue',
                            },
                        ],
                    }}
                    onAckNotice={onAckNotice}
                />
            </I18nProvider>,
        )

        fireEvent.click(screen.getByTestId('session-status-trigger'))
        expect(await screen.findByText('Quota exhausted')).toBeTruthy()

        fireEvent.click(screen.getByTestId('ack-notice-n-quota'))
        expect(onAckNotice).toHaveBeenCalledWith('n-quota')
        await waitFor(() => {
            expect(screen.queryByText('Quota exhausted')).toBeNull()
        })
    })
})
