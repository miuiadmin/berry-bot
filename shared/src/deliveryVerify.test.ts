import { describe, expect, it } from 'vitest'
import {
    DeliveryVerifyRequestSchema,
    DeliveryVerifyResponseSchema,
    normalizeVerdicts,
} from './deliveryVerify'

/**
 * The ask and its answer. The one rule that matters: an id the agent did not mention — or cannot speak to — is
 * `unknown`, never `absent`, because `absent` is what lets a person resend and a guess there risks running a prompt twice.
 */
describe('delivery verification contract', () => {
    it('bounds the ask, so one request cannot become a scan of a whole session', () => {
        expect(DeliveryVerifyRequestSchema.safeParse({ sid: 's', localIds: ['a'] }).success).toBe(true)
        expect(DeliveryVerifyRequestSchema.safeParse({ sid: 's', localIds: [] }).success).toBe(false)
        expect(DeliveryVerifyRequestSchema.safeParse({ sid: '', localIds: ['a'] }).success).toBe(false)
        expect(DeliveryVerifyRequestSchema.safeParse({ sid: 's', localIds: Array.from({ length: 201 }, (_, i) => `id-${i}`) }).success).toBe(false)
    })

    it('accepts only the four verdicts', () => {
        expect(DeliveryVerifyResponseSchema.safeParse({ verdicts: [{ localId: 'a', state: 'held' }] }).success).toBe(true)
        expect(DeliveryVerifyResponseSchema.safeParse({ verdicts: [{ localId: 'a', state: 'maybe' }] }).success).toBe(false)
    })

    it('answers every asked id, and treats silence as unknown', () => {
        const verdicts = normalizeVerdicts(['a', 'b', 'c'], [{ localId: 'b', state: 'invoked', invokedAt: 5 }])
        expect(verdicts).toEqual([
            { localId: 'a', state: 'unknown' },
            { localId: 'b', state: 'invoked', invokedAt: 5 },
            { localId: 'c', state: 'unknown' },
        ])
    })

    it('ignores an answer about something nobody asked', () => {
        expect(normalizeVerdicts(['a'], [{ localId: 'other', state: 'absent' }]))
            .toEqual([{ localId: 'a', state: 'unknown' }])
        expect(normalizeVerdicts(['a'], null)).toEqual([{ localId: 'a', state: 'unknown' }])
    })
})
