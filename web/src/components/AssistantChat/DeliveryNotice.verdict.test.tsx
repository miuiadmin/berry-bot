import { describe, expect, it, vi } from 'vitest'
import { render, renderHook, screen } from '@testing-library/react'
import type { DecryptedMessage } from '@/types/api'
import { DeliveryNotice, useDeliveryNotice } from './DeliveryNotice'
import type { QueuedRowActions } from './queuedMessageActions'

vi.mock('@/lib/use-translation', () => ({
    useTranslation: () => ({ t: (key: string) => key }),
}))

/**
 * Four answers, four sentences — and the row stops being an open question.
 *
 * Before this, every unsettled row said "delivery unverified, do not resend" and offered a check that re-read the same
 * state, so the sentence could only repeat. What the agent answered is what ends it: `held` is a normal queued prompt,
 * `absent` is a prompt the person may release, `unknown` is said plainly, and only an unasked row still offers the check.
 */
const row = (over: Partial<DecryptedMessage>) => ({
    id: 'm1',
    localId: 'lid-1',
    seq: 1,
    createdAt: Date.now() - 10 * 60_000,
    content: { type: 'text', text: 'hi' },
    deliveryState: 'indeterminate',
    ...over,
}) as unknown as DecryptedMessage

describe('delivery notice after a verification', () => {
    const noticeOf = (over: Partial<DecryptedMessage>) =>
        renderHook(() => useDeliveryNotice(row(over))).result.current

    it('names what the agent answered, and stops calling it unverified', () => {
        expect(noticeOf({ deliveryVerdict: 'held' })).toBe('queuedMessages.deliveryHeld')
        expect(noticeOf({ deliveryVerdict: 'absent' })).toBe('queuedMessages.deliveryAbsent')
        expect(noticeOf({ deliveryVerdict: 'unknown' })).toBe('queuedMessages.deliveryUnknown')
    })

    it('keeps the old sentence for a row nobody has asked about', () => {
        expect(noticeOf({})).toBe('queuedMessages.verifyOutcome')
    })

    it('says nothing about a delivered row', () => {
        expect(noticeOf({ invokedAt: Date.now(), deliveryVerdict: 'held' })).toBeNull()
    })

    it('uses the legacy-session notice when the session cannot answer verify-delivery', () => {
        const actions = { deliveryVerifyUnsupported: true } as unknown as QueuedRowActions
        expect(renderHook(() => useDeliveryNotice(row({ deliveryVerdict: 'unknown' }), actions)).result.current)
            .toBe('queuedMessages.deliveryUnsupported')
        expect(renderHook(() => useDeliveryNotice(row({}), actions)).result.current)
            .toBe('queuedMessages.deliveryUnsupported')
    })

    it('never appends pickupGuidance ("do not resend") or checkDelivery onto settled verdicts', () => {
        const actions = {
            fromTask: false,
            needsResolution: true,
            canCancel: true,
            cancel: vi.fn(),
            retryOutcome: vi.fn(),
            retryPending: false,
            checkDelivery: vi.fn(),
        } as unknown as QueuedRowActions

        const viewUnknown = render(<DeliveryNotice notice="queuedMessages.deliveryUnknown" actions={actions} />)
        expect(screen.getByRole('status').textContent).toBe('queuedMessages.deliveryUnknown')
        expect(screen.queryByRole('button', { name: 'queuedMessages.checkDelivery' })).toBeNull()
        expect(screen.getByRole('button', { name: 'queuedMessages.resend' })).toBeEnabled()
        expect(screen.getByRole('button', { name: 'queuedMessages.cancel' })).toBeEnabled()
        viewUnknown.unmount()

        const viewHeld = render(<DeliveryNotice notice="queuedMessages.deliveryHeld" actions={actions} />)
        expect(screen.getByRole('status').textContent).toBe('queuedMessages.deliveryHeld')
        expect(screen.queryByRole('button')).toBeNull()
        viewHeld.unmount()

        const taskActions = { ...actions, fromTask: true } as unknown as QueuedRowActions
        render(<DeliveryNotice notice="queuedMessages.deliveryUnsupported" actions={taskActions} />)
        expect(screen.getByRole('status').textContent).toBe('queuedMessages.deliveryUnsupported')
        expect(screen.queryByRole('button', { name: 'queuedMessages.resend' })).toBeNull()
        expect(screen.getByRole('button', { name: 'queuedMessages.skipTaskPrompt' })).toBeEnabled()
    })
})
