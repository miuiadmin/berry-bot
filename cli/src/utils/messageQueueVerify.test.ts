import { describe, expect, it } from 'vitest'
import { MessageQueue2 } from './MessageQueue2'

/**
 * `verify-delivery` reads the queue without changing it. These pin the four answers and, above all, that asking never
 * removes, cancels or consumes anything: an ask that mutated the queue would be a verification that loses the very
 * prompt it was asked about.
 */
type Mode = { text: string }

function queue() {
    return new MessageQueue2<Mode>((mode) => JSON.stringify(mode))
}

describe('MessageQueue2.verifyLocalId', () => {
    it('says held while the prompt is queued, and leaves it queued', () => {
        const q = queue()
        q.push('hello', { text: 'hello' }, 'lid-held')
        expect(q.verifyLocalId('lid-held')).toBe('held')
        expect(q.verifyLocalId('lid-held')).toBe('held')
        // Still cancellable: the ask did not take it out of the queue.
        expect(q.cancelByLocalId('lid-held')).toBe(true)
    })

    it('says absent for an id it never saw, and unknown for an empty one', () => {
        const q = queue()
        expect(q.verifyLocalId('never-seen')).toBe('absent')
        expect(q.verifyLocalId('')).toBe('unknown')
    })

    it('reports an ambiguous batch as unknown rather than guessing either way', () => {
        const q = queue()
        q.push('hello', { text: 'hello' }, 'lid-ambiguous')
        q.markBatchDispatched({ items: [{ localId: 'lid-ambiguous' } as never] })
        q.finishBatchDispatch({ items: [{ localId: 'lid-ambiguous' } as never] }, true)
        expect(q.verifyLocalId('lid-ambiguous')).toBe('unknown')
    })

    it('never returns absent after consumedReservations evicts older entries', async () => {
        const q = queue()
        for (let i = 0; i <= 260; i += 1) {
            const lid = `lid-${i}`
            q.push(`m-${i}`, { text: `m-${i}` }, lid)
            const batch = await q.waitForDeferredBatch()
            q.markBatchDispatched(batch!)
            q.commitBatch(batch!)
        }
        expect(q.verifyLocalId('lid-0')).toBe('unknown')
        expect(q.verifyLocalId('never-seen')).toBe('unknown')
    })

    it('never returns absent after reset() dropped queued items', () => {
        const q = queue()
        q.push('stopped', { text: 'stopped' }, 'lid-stopped')
        q.reset()
        expect(q.verifyLocalId('lid-stopped')).toBe('unknown')
    })
})
