import { describe, expect, it } from 'vitest'
import { DELIVERY_VERDICTS } from '@berry/protocol'
import en from '@/lib/locales/en'

/**
 * The protocol's verdicts and the sentences the Web can say, counted against each other.
 *
 * A verdict that reaches the client with no sentence falls through to whichever branch happens to be last — that is how a
 * `lost` row kept saying "delivery unverified" while Android said "it may have run" (2026-12-17 retrospective). The
 * mapping is exhaustive by type now; this pins the copy that backs it.
 */
describe('delivery verdict copy', () => {
    const keyFor = { invoked: 'pickupConfirmed', held: 'deliveryHeld', absent: 'deliveryAbsent', lost: 'deliveryLost', unknown: 'deliveryUnknown' } as const

    it('has a sentence for every verdict the protocol defines', () => {
        for (const verdict of DELIVERY_VERDICTS) {
            const key = `queuedMessages.${keyFor[verdict as keyof typeof keyFor]}`
            expect(en[key as keyof typeof en], `${verdict} → ${key}`).toBeTruthy()
        }
        expect(Object.keys(keyFor)).toEqual([...DELIVERY_VERDICTS])
    })
})
