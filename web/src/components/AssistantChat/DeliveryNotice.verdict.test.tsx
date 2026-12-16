import { describe, expect, it } from 'vitest'
import { renderHook } from '@testing-library/react'
import type { DecryptedMessage } from '@/types/api'
import { useDeliveryNotice } from './DeliveryNotice'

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
})
