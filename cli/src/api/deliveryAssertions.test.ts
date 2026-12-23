import { describe, expect, it, vi } from 'vitest'
import { DeliveryAssertionOutbox } from './deliveryAssertions'

const localIds = (entries: ReturnType<DeliveryAssertionOutbox['takeDue']>) => entries.map((entry) => entry.localId)

describe('DeliveryAssertionOutbox', () => {
    it('keeps a restore the hub did not answer for, and asks again once its backoff has passed', () => {
        const outbox = new DeliveryAssertionOutbox({ retryDelaysMs: [5_000, 15_000] })
        outbox.add(['a'], 'queued', 1_000)
        expect(localIds(outbox.takeDue(1_000, false, () => true))).toEqual(['a'])

        outbox.noteSent(['a'])
        outbox.noteOutcome(['a'], 'unknown', 1_500)
        expect(outbox.takeDue(6_400, false, () => true)).toEqual([])
        expect(localIds(outbox.takeDue(6_500, false, () => true))).toEqual(['a'])
    })

    it('asks everything again at once on a reconnect, whatever its backoff said', () => {
        const outbox = new DeliveryAssertionOutbox({ retryDelaysMs: [60_000] })
        outbox.add(['a', 'b'], 'queued', 0)
        outbox.noteSent(['a', 'b'])
        outbox.noteOutcome(['a', 'b'], 'unknown', 100)
        // A second after the hub went quiet: too soon for the heartbeat…
        expect(outbox.takeDue(1_100, false, () => true)).toEqual([])
        // …but the first flush of a new connection has not been answered by anyone.
        expect(localIds(outbox.takeDue(1_100, true, () => true))).toEqual(['a', 'b'])
    })

    it('ends a restore the hub confirmed, and one it refused', () => {
        const outbox = new DeliveryAssertionOutbox()
        outbox.add(['confirmed', 'refused', 'unanswered'], 'queued', 0)
        outbox.noteOutcome(['confirmed'], 'confirmed', 0)
        outbox.noteOutcome(['refused'], 'denied', 0)
        outbox.noteOutcome(['unanswered'], 'unknown', 0)
        expect(localIds(outbox.takeDue(0, true, () => true))).toEqual(['unanswered'])
        expect(outbox.has('confirmed')).toBe(false)
        expect(outbox.has('refused')).toBe(false)
    })

    it('gives the restore up after its last unanswered attempt, and says so', () => {
        const exhausted = vi.fn()
        const outbox = new DeliveryAssertionOutbox({ retryDelaysMs: [1_000], maxSends: 2, onExhausted: exhausted })
        outbox.add(['a'], 'queued', 0)
        outbox.noteSent(['a'])
        outbox.noteOutcome(['a'], 'unknown', 0)
        expect(localIds(outbox.takeDue(1_000, true, () => true))).toEqual(['a'])
        outbox.noteSent(['a'])
        outbox.noteOutcome(['a'], 'unknown', 1_000)
        expect(outbox.takeDue(60_000, true, () => true)).toEqual([])
        expect(outbox.size).toBe(0)
        expect(exhausted).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ localId: 'a', kind: 'queued', sends: 2 }))
    })

    it('says an unknown outcome once, then only on a reconnect while the row is still held that way', () => {
        let stillUnknown = true
        const outbox = new DeliveryAssertionOutbox()
        outbox.add(['x'], 'indeterminate', 0)
        expect(localIds(outbox.takeDue(0, false, () => stillUnknown))).toEqual(['x'])
        outbox.noteSent(['x'])
        // A heartbeat does not repeat it: the hub does not answer this event, so a repeat is owed only where the
        // last one is known to have had no chance — after a reconnect.
        expect(outbox.takeDue(10_000, false, () => stillUnknown)).toEqual([])
        expect(localIds(outbox.takeDue(10_000, true, () => stillUnknown))).toEqual(['x'])
        // A retry, a cancel or a late ACK settled the row: nothing is said about it any more.
        stillUnknown = false
        expect(outbox.takeDue(20_000, true, () => stillUnknown)).toEqual([])
        expect(outbox.has('x')).toBe(false)
    })

    it('lets the newer assertion about a row replace the older one', () => {
        const outbox = new DeliveryAssertionOutbox()
        outbox.add(['a'], 'indeterminate', 0)
        outbox.noteSent(['a'])
        outbox.add(['a'], 'queued', 0)
        const due = outbox.takeDue(0, false, () => true)
        expect(due).toHaveLength(1)
        expect(due[0]).toMatchObject({ localId: 'a', kind: 'queued', sends: 0 })
    })

    it('asks for nothing when the hub answered everything', () => {
        const outbox = new DeliveryAssertionOutbox()
        expect(outbox.size).toBe(0)
        outbox.add([], 'queued', 0)
        outbox.add([''], 'indeterminate', 0)
        expect(outbox.size).toBe(0)
    })
})
