import type { MessagesResponse } from '@/types/api'
import { estimateStructuredBytes, getActiveOfflineCacheScope, isIndexedDbAvailable } from './offlineCache'
import { WARM_BUDGET as budget } from './sessionPageWarmup'
import { hasTimelineVersion, readTimeline, warmScope, writeTimeline } from './timelineCache'

// Separate inventory: a speculative page may displace another seed, never an
// opened chat, its history, or any delivery state. This data is *not* proof
// of continuity and is never used to answer a foreground HTTP query.
type Seed = { version: string; savedAt: number; messages: MessagesResponse['messages']; epoch: number }
// A preview batch's provisional rows: truncated content, no readThroughRevision,
// never a complete read. `next` is the base token the hub handed back, which the
// next warm round presents so an unchanged tail answers `hit` with no rows.
export type PreviewSeed = Seed & { preview: true; next: string }
const usable = (scope: string) => isIndexedDbAvailable() && getActiveOfflineCacheScope() === scope

export async function saveWarmSessionPage(scope: string, sessionId: string, version: string, page: MessagesResponse): Promise<void> {
    if (!usable(scope) || page.page.direction !== 'latest' || page.page.reset) return
    const savedAt = Date.now()
    const seed: Seed = { version, savedAt, messages: page.messages, epoch: page.page.epoch }
    await writeTimeline(warmScope(scope), sessionId, seed, estimateStructuredBytes(seed, budget.perWindowBytes + 1),
        savedAt, budget, false, true)
}

/** Store one preview batch item's provisional rows and the base token that answers `hit` next round. */
export async function saveSessionPreview(
    scope: string,
    sessionId: string,
    version: string,
    page: MessagesResponse,
    next: string
): Promise<void> {
    if (!usable(scope) || page.page.direction !== 'latest' || page.page.reset) return
    const savedAt = Date.now()
    const seed: PreviewSeed = { version, savedAt, messages: page.messages, epoch: page.page.epoch, preview: true, next }
    await writeTimeline(warmScope(scope), sessionId, seed, estimateStructuredBytes(seed, budget.perWindowBytes + 1),
        savedAt, budget, false, true)
}

export async function readWarmSessionPage(scope: string, sessionId: string): Promise<Seed | null> {
    if (!usable(scope)) return null
    const result = await readTimeline<Seed>(warmScope(scope), sessionId, Date.now())
    if (!usable(scope) || result.kind !== 'hit' || !Array.isArray(result.value?.messages)) return null
    return result.value
}

export async function hasWarmSessionPage(scope: string, sessionId: string, version: string): Promise<boolean> {
    return usable(scope) && await hasTimelineVersion(warmScope(scope), sessionId, version) && usable(scope)
}

/** The base token a stored preview (preview or full seed) would present, if any. */
export async function sessionPreviewBase(scope: string, sessionId: string): Promise<string | undefined> {
    if (!usable(scope)) return undefined
    const result = await readTimeline<PreviewSeed>(warmScope(scope), sessionId, Date.now())
    if (!usable(scope) || result.kind !== 'hit') return undefined
    const seed = result.value
    return seed?.preview === true && typeof seed.next === 'string' ? seed.next : undefined
}
