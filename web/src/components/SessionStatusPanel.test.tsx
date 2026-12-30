import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { I18nProvider } from '@/lib/i18n-context'
import { SessionStatusPanel } from './SessionStatusPanel'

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
