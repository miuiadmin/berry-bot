// Run with Bun. Only opaque handles are normalized. This exercises the production response builder.
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { TimelineQueryResponseSchema, type TimelineQuery } from '@berry/protocol/timeline'
import { TimelineViews } from '../src/web/timelineViews'

const path = resolve(import.meta.dir, '../../shared/src/timeline.fixtures.json')
const views = new TimelineViews()
const principal = { namespace: 'test', userId: 1 }
const tokens = new Map<string, string>()
const traces = []
let base: string | undefined
for (const [count, epoch, expected] of [[2, 0, 'replace'], [2, 0, 'unchanged'], [3, 0, 'patch'], [1, 1, 'reset']] as const) {
    const request: TimelineQuery = {
        contract: 1, intent: { kind: 'tail', limit: 200 }, projection: 'messages.v1', ...(base ? { base } : {})
    }
    const messages = Array.from({ length: count }, (_, i) => ({
        id: `m${i + 1}`, localId: null, seq: i + 1, createdAt: 1000, invokedAt: 1000,
        rowHash: (i + 1).toString(16).padStart(12, '0'),
        content: { role: 'user', content: { type: 'text', text: `消息 ${i + 1} ` + '🍓'.repeat(48) } }
    }))
    const response = views.respond(principal, 's', request, {
        messages, page: {
            limit: 200, direction: 'latest', epoch, hasMore: false, reset: false,
            nextBeforeSeq: 1, nextBeforeAt: 1000, nextAfterSeq: null, nextAfterAt: null,
            snapshotHeadSeq: count, snapshotHeadAt: 1000, readThroughRevision: count + epoch * 3
        }
    }, true)
    TimelineQueryResponseSchema.parse(response)
    if (response.result !== expected) throw new Error(`Expected ${expected}, got ${response.result}`)
    if (!tokens.has(response.next)) tokens.set(response.next, `view-${tokens.size + 1}`)
    const prior = base ? tokens.get(base) : undefined
    traces.push({
        request: { ...request, base: prior },
        response: { ...response, base: prior, next: tokens.get(response.next) },
        expectedIds: messages.map(m => m.id)
    })
    base = response.next
}
const serialized = JSON.stringify(traces, null, 2) + '\n'
if (process.argv.includes('--check')) {
    if (readFileSync(path, 'utf8') !== serialized) throw new Error('Timeline fixture drift; regenerate with bun hub/scripts/generate-timeline-fixture.ts')
} else {
    writeFileSync(path, serialized)
}
