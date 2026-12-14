import type { PreviewBatchQuery } from '@berry/protocol/timeline'
import type { SyncEngine } from '../sync/syncEngine'

type Principal = { namespace: string; userId: number }
type Item = PreviewBatchQuery['items'][number]
type Result = { status: string }

/** Per engine. Keep only bounded scheduling debt, never tokens, grants or messages. */
export class PreviewPlanner {
    private running = 0
    private readonly skipped = new Map<string, number>();

    *schedule(engine: SyncEngine, principal: Principal, items: Item[], results: Result[], isHit: (item: Item) => boolean) {
        const admitted = this.running < 2
        const candidates = []
        for (const [index, item] of items.entries()) {
            const { sessionId } = item
            if (!engine.canReadTimeline(sessionId, principal.namespace)) {
                results[index]!.status = 'unavailable'
                continue
            }
            if (!admitted) continue
            const session = engine.peekTimelineSession(sessionId, principal.namespace)
            const key = JSON.stringify([principal.namespace, principal.userId, sessionId])
            const debt = this.skipped.get(key) ?? 0
            candidates.push({
                index, key, debt,
                priority: isHit(item) ? 3 : session?.globalPinned || session?.pinned ? 2 : session?.active ? 1 : 0,
                recent: session?.lastUserMessageAt ?? session?.updatedAt ?? 0
            })
        }
        if (!admitted) return
        // After two misses, oldest debt wins even over cheap hits. Ties preserve input order.
        candidates.sort((a, b) => Math.max(1, b.debt) - Math.max(1, a.debt) ||
            b.priority - a.priority || b.recent - a.recent)

        // The iterator owns the slot across event-loop yields, including early return/throw.
        this.running++
        try {
            for (const { index, key } of candidates) {
                yield index
                const debt = this.skipped.get(key) ?? 0
                this.skipped.delete(key)
                if (results[index]!.status === 'deferred') {
                    this.skipped.set(key, debt + 1)
                    if (this.skipped.size > 1024) this.skipped.delete(this.skipped.keys().next().value!)
                }
            }
        } finally {
            this.running--
        }
    }
}
