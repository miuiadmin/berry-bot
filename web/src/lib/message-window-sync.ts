import { fitsTimelineBudget, readingSlice } from './timelineReading'
import { readWarmSessionPage } from './warmSessionCache'
import { holdSessionWarmup } from '@/lib/sessionPageWarmup'
import { AGENT_MESSAGE_PAYLOAD_TYPE } from '@berry/protocol'
import { sanitizeTelemetryText } from '@berry/protocol/telemetry'
import { getLiveReasoningStreamId, getReasoningStreamId, getTextLiveStreamId, getTextStreamId, unwrapRoleWrappedRecordEnvelope } from '@berry/protocol/messages'
import { SupersededRequestError, type ApiClient } from '@/api/client'
import { normalizeDecryptedMessage } from '@/chat/normalize'
import { reduceChatBlocks } from '@/chat/reducer'
import { buildVisibleChatBlocks, isEligibleForToolGrouping } from '@/chat/toolGroups'
import type { NormalizedMessage } from '@/chat/types'
import type { DecryptedMessage, MessageStatus, MessagesResponse } from '@/types/api'
import { isQueuedForInvocation, mergeMessages } from '@/lib/messages'
import { onStoragePressure } from '@/lib/storagePressure'
import { telemetryClient } from '@/lib/telemetryClient'
import { RECONCILE_MAX_IDS, RECONCILE_MIN_LABELLED_ROWS, markReconcilePage } from '@/api/reconcilePage'
import { cancelSessionOpenSettle, noteSessionOpenPage, noteSessionOpenSync } from '@/lib/sessionOpenTrace'
import {
    registerMessageWindowBridge,
    type StreamBaselineEvent,
    type StreamDeltaEvent,
    type StreamDeltaOutcome,
    type StreamEndEvent
} from '@/lib/windowStoreBridge'
import {
    deleteOfflineWindow,
    estimateStructuredBytes,
    getActiveOfflineCacheScope,
    isIndexedDbAvailable,
    onOfflineScopeInvalidated,
    readOfflineWindow,
    writeOfflineWindow
} from '@/lib/offlineCache'

import { CACHED_REENTRY_PAGE_SIZE, mwHooks, GAP_ROW_REFRESH_LIMIT, INITIAL_PAGE_SIZE, MAX_CATCH_UP_PAGES, OLDER_LOAD_WINDOW_SIZE, PAGE_SIZE, TAIL_SYNC_PAGE_TIMEOUT_MESSAGE, TAIL_SYNC_PAGE_TIMEOUT_MS, TAIL_SYNC_RETRY_BASE_MS, TAIL_SYNC_RETRY_MAX_MS, VISIBLE_WINDOW_SIZE, coldPaint, cutPageLoadRequest, cutSpentRequests, cutTailSyncRequest, evictExcessInactiveWindows, getState, lastApiBySession, listeners, messageWindowTargetLocks, olderPageRows, openReconciles, pageLoadRequests, readPosition, readerRequests, scopeGeneration, setState, states, tailSyncControllers, tailSyncRequests } from './message-window-types'
import type { InternalState, MessagePosition, MessageWindowState, OlderLoadOutcome, TailSyncController } from './message-window-types'
import { applyLatestResponse, applyReadingPage, applyReconcileResponse, beginTailSync, buildState, comparePosition, countNewRenderableMessages, finishTailSync, getObservedHead, isCurrentTailSync, isReadingTimeline, maxPosition, mergeIntoWindow, messagePosition, pagePosition, pagingWindow, reconcileWindowWithPage, shouldRetainWindowMessage, tailSyncRetries, trimPreservingQueued, updateState, visibleStart } from './message-window-merge'
import type { TailSyncRetry } from './message-window-merge'

export function clearTailSyncRetry(sessionId: string): void {
    const retry = tailSyncRetries.get(sessionId)
    if (!retry) return
    if (retry.timer !== null) clearTimeout(retry.timer)
    tailSyncRetries.delete(sessionId)
}

/**
 * A tail sync failed while the session's page was open (`useMessages`
 * subscribes to the window): sync again on its own, after
 * `TAIL_SYNC_RETRY_BASE_MS` doubled for each of these retries in a row that
 * failed too. A sync that lands clears it. The tail ticker and the resync on
 * coming back to the page or regaining the network go on as before; this only
 * closes the first seconds, when the reader is looking at a conversation that
 * did not load.
 *
 * A sync something else asked for — the event stream's handshake connecting
 * while the page is open — and that fails does not push a waiting retry back:
 * each of those used to count, and three of them in a second took the next
 * attempt from two seconds out to eight (measured: the retry at 9.26 s).
 *
 * A window nobody is watching is not retried: there is no one waiting, and a
 * sync of a session the reader left would only use the line. Nor is one whose
 * page is hidden — that page's own resync when it is shown is the retry.
 */
export function scheduleTailSyncRetry(sessionId: string): void {
    const controller = tailSyncControllers.get(sessionId)
    if (!controller || messageWindowTargetLocks.has(sessionId)) return
    if ((listeners.get(sessionId)?.size ?? 0) === 0) {
        clearTailSyncRetry(sessionId)
        return
    }
    const waiting = tailSyncRetries.get(sessionId)
    if (waiting?.timer) return
    const failures = (waiting?.failures ?? 0) + 1
    clearTailSyncRetry(sessionId)
    const retry: TailSyncRetry = { timer: null, failures }
    tailSyncRetries.set(sessionId, retry)
    retry.timer = setTimeout(() => {
        // The count outlives the timer: the sync it starts may fail too, and that failure is the next in a row.
        retry.timer = null
        const state = states.get(sessionId)
        if (!state || !state.loadFailed || state.isSyncingTail) return
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
            // Tab was backgrounded when backoff fired: resume immediately when
            // the user returns instead of dropping the retry chain permanently.
            const onVisible = () => {
                if (document.visibilityState !== 'visible') return
                document.removeEventListener('visibilitychange', onVisible)
                const current = states.get(sessionId)
                if (!current || !current.loadFailed || current.isSyncingTail) return
                const activeController = tailSyncControllers.get(sessionId)
                if (activeController) {
                    void syncTailMessages(activeController.api, sessionId)
                }
            }
            document.addEventListener('visibilitychange', onVisible)
            return
        }
        void syncTailMessages(controller.api, sessionId)
    }, Math.min(TAIL_SYNC_RETRY_BASE_MS * 2 ** (failures - 1), TAIL_SYNC_RETRY_MAX_MS))
}

/**
 * One request of a tail sync, given up on when it takes longer than
 * `TAIL_SYNC_PAGE_TIMEOUT_MS`. The request is aborted and the sync fails like
 * one whose request was refused.
 *
 * It is cut as well when the sync it belongs to is superseded while it is out
 * (`supersededBy`): that abort ends the request, and the sync finds its
 * generation spent when it gets to look — it is not a failure of the load.
 * A page that was prefetched on the tap is cut the same way (`ApiClient`
 * cuts it with this signal).
 */
export async function requestTailSyncPage<T>(supersededBy: AbortSignal, start: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (supersededBy.aborted) throw supersededBy.reason
    const controller = new AbortController()
    let rejectSuperseded: ((reason?: unknown) => void) | null = null
    const superseded = new Promise<never>((_resolve, reject) => {
        rejectSuperseded = reject
    })
    const cut = () => {
        controller.abort(supersededBy.reason)
        rejectSuperseded?.(supersededBy.reason)
    }
    supersededBy.addEventListener('abort', cut, { once: true })
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
            const error = new Error(TAIL_SYNC_PAGE_TIMEOUT_MESSAGE)
            controller.abort(error)
            reject(error)
        }, TAIL_SYNC_PAGE_TIMEOUT_MS)
    })
    try {
        return await Promise.race([start(controller.signal), timeout, superseded])
    } finally {
        clearTimeout(timer)
        supersededBy.removeEventListener('abort', cut)
    }
}

/** A cached tool-call row that can still be enriched in place: its payload is
 *  a live `tool-call` whose merged status has not reached a terminal tier.
 *  Terminal rows are done; unknown or missing status reads as pending. */
export function isNonTerminalToolCallRow(message: DecryptedMessage): boolean {
    const record = unwrapRoleWrappedRecordEnvelope(message.content)
    if (record?.role !== 'agent') return false
    const content = record.content
    if (!content || typeof content !== 'object') return false
    const payload = content as { type?: unknown; data?: unknown }
    if (payload.type !== AGENT_MESSAGE_PAYLOAD_TYPE || !payload.data || typeof payload.data !== 'object') {
        return false
    }
    const data = payload.data as { type?: unknown; status?: unknown }
    if (data.type !== 'tool-call') return false
    return data.status !== 'completed' && data.status !== 'failed'
}

export function isToolOnlyPage(messages: DecryptedMessage[]): boolean {
    const normalized: NormalizedMessage[] = []
    for (const message of messages) {
        // Queued prompts render above the composer, not in the thread.
        if (!shouldRetainWindowMessage(message) || isQueuedForInvocation(message)) continue
        const next = normalizeDecryptedMessage(message)
        if (next) normalized.push(next)
    }
    const { blocks } = reduceChatBlocks(normalized, null)
    return buildVisibleChatBlocks(blocks, { hasMoreMessages: true }).every((block) => (
        block.kind === 'tool-group'
        || (block.kind === 'tool-call' && isEligibleForToolGrouping(block))
    ))
}

// A cold tail page made only of tool activity renders as one collapsed card.
// Fetch one older page before first paint so the preceding conversation is
// visible. The request is gated on the tool-only tail (so it only fires when
// the context is actually needed) and waits for the sync's deadline like every
// other page: past it the tail page shows as it is, rather than nothing at all
// for as long as the request is out. A failure or epoch change falls back to
// the tail page, same as the primary latest fetch.
export async function fetchInitialContextPage(
    api: ApiClient,
    sessionId: string,
    latest: MessagesResponse,
    supersededBy: AbortSignal
): Promise<MessagesResponse | null> {
    const before = pagePosition(latest.page.nextBeforeAt, latest.page.nextBeforeSeq)
    if (!latest.page.hasMore || !before || !isToolOnlyPage(latest.messages)) {
        return null
    }
    // The request is cut at the same deadline as every page of the sync: a
    // context page that never comes must not hold the tail page back with it.
    const context = await requestTailSyncPage(supersededBy, (signal) => api.getMessages(sessionId, {
        beforeAt: before.at,
        beforeSeq: before.seq,
        limit: PAGE_SIZE
    }, signal)).catch(() => null)
    if (context) noteSessionOpenPage(sessionId, 'context', context.messages.length)
    return context && context.page.epoch === latest.page.epoch ? context : null
}

export async function runTailSync(api: ApiClient, sessionId: string): Promise<void> {
    const { generation, cut } = beginTailSync(sessionId)
    const supersededBy = cut.signal
    const releaseWarmup = holdSessionWarmup(api)
    try {
        const initial = getState(sessionId)
        const initialCursor = initial.verifiedThrough
        const preferLatestOnActivation = initial.preferLatestOnActivation
        const pendingGapRecovery = initial.pendingGapRecovery
        const canIncrement = initialCursor !== null
            && initial.epoch !== null
            && !initial.requiresLatestReset
            // A pending gap recovery must run its cursor catch-up even when a
            // cached activation asked for a direct latest page: the activation
            // shortcut fetches only the newest rows and leaves the interval
            // between the cached tail and the page unreachable below the
            // advanced newest cursor.
            && (!preferLatestOnActivation || pendingGapRecovery)

        if (canIncrement && preferLatestOnActivation) {
            // The recovery's catch-up + latest-page reconciliation subsumes
            // the cached-activation refresh. Defer the activation shortcut for
            // this run: left set, it would force-break the catch-up loop after
            // its first chunk.
            updateState(sessionId, (previous) => {
                if (previous.syncGeneration !== generation) return previous
                return buildState(previous, { preferLatestOnActivation: false })
            })
        }

        if (!canIncrement) {
            const requestBaseline = new Map(getState(sessionId).messages.map((message) => [message.id, message]))
            // Cold windows and cached re-entry prioritize the newest usable
            // messages for first paint. Structural resets and cursor-backed
            // non-activation synchronization use the full page so their
            // authoritative replacement remains unchanged.
            const isColdWindow = !initial.requiresLatestReset
                && !preferLatestOnActivation
                && initialCursor === null
            const latestPageSize = initial.requiresLatestReset || pendingGapRecovery
                ? PAGE_SIZE
                : preferLatestOnActivation
                    ? CACHED_REENTRY_PAGE_SIZE
                    : isColdWindow
                        ? INITIAL_PAGE_SIZE
                        : PAGE_SIZE
            // The hub widens a short latest page whose rows are all tool
            // activity to the full page (see ApiClient.getMessages), so the
            // tool-only guard below usually needs no second, serial request.
            const response = await requestTailSyncPage(supersededBy, (signal) => api.getMessages(sessionId, { limit: latestPageSize }, signal))
            if (!isCurrentTailSync(sessionId, generation)) return
            noteSessionOpenPage(sessionId, 'latest', response.messages.length)
            // The tool-only guard runs for every first-paint shape: a cached
            // re-entry whose freshly fetched latest page is all tool activity
            // (busy subagent turns) would otherwise replace the visible
            // conversation with a tool-only window and paint a blank thread.
            // fetchInitialContextPage itself gates on hasMore + tool-only, so
            // ordinary pages pay no extra request.
            const context = await fetchInitialContextPage(api, sessionId, response, supersededBy)
            if (!isCurrentTailSync(sessionId, generation)) return
            // This page opens the session — a cold window, or a cached one
            // re-entered whose activation asked for the reconcile — rather than
            // answering a structural reset or a server reset verdict, which are
            // authoritative as they are. An open is not current yet: a cursor
            // cannot tell that a row the window holds changed in place. The
            // reconcile that can runs as the next sync, requested on this run's
            // way out; it used to wait for the session's event stream to
            // connect and hand over a gap.
            const intent = openReconciles.get(sessionId)?.requested === true
            openReconciles.delete(sessionId)
            const replaced = initial.requiresLatestReset || response.page.reset === true
            const armReconcile = intent && !replaced && !pendingGapRecovery
            // The page was read under another epoch than the window's rows:
            // rows may have been removed. The window is kept and the reconcile
            // checks it against the page by id (reconcileWindowWithPage).
            const epochChanged = armReconcile
                && initial.epoch !== null
                && response.page.epoch !== initial.epoch
            // The rows the window held when the open began (the cached window
            // on a re-entry), joined below by the rows its first page brought.
            const heldIds = new Set(initial.messages.map((message) => message.id))
            let holeAhead = false
            updateState(sessionId, (previous) => {
                if (previous.syncGeneration !== generation) return previous
                // Cached re-entry keeps the loaded history: swap-in of the
                // fresh tail used to shrink a rich persisted window (~a full
                // context page) to the newest 20 rows, so a single upward
                // flick hit the top of a tiny window and triggered a giant
                // older-page prepend (the perceived "jumped to the very top /
                // flung into distant history" loop). Upsert the fresh tail
                // over the cached rows instead; when the fresh page does not
                // reach back into the cached window, arm gap recovery so the
                // next sync walks the interval.
                // Gap recovery reconciles by id so already-loaded history
                // outside the latest page survives; only a structural
                // reset or a server reset verdict may replace rows.
                // When IDB finishes after the cold GET started, the seed was
                // paint-only. Reattach a *confirmed* disk history only if the
                // live page overlaps its verified interval in the same epoch.
                // A disjoint preview, warm seed or stale epoch never qualifies.
                const disk = coldPaint.get(sessionId)?.snapshot
                if (disk?.verifiedThrough && disk.epoch === response.page.epoch && !disk.requiresLatestReset
                    && !previous.messages.length && !replaced && response.page.hasMore) {
                    const edge = disk.verifiedThrough
                    const head = pagePosition(response.page.snapshotHeadAt, response.page.snapshotHeadSeq)
                    const ids = new Set(disk.messages.map(row => row.id))
                    if (head && comparePosition(edge, head) <= 0 && response.messages.some(row => {
                        const pos = messagePosition(row)
                        return pos && !isQueuedForInvocation(row) && comparePosition(pos, edge) <= 0 && ids.has(row.id)
                    })) {
                        previous = buildState(previous, {
                            messages: disk.messages, epoch: disk.epoch, verifiedThrough: edge, bufferedHistory: true,
                            oldestPositionAt: disk.oldestPositionAt, oldestPositionSeq: disk.oldestPositionSeq,
                            hasMore: disk.hasMore
                        })
                        for (const row of disk.messages) requestBaseline.set(row.id, row)
                    }
                }
                const cachedIds = heldIds
                const overlapsCached = response.messages.some((message) => cachedIds.has(message.id))
                let next = applyLatestResponse(previous, response, {
                    // An open that found the epoch moved keeps its rows and
                    // has them checked against the page by id instead; every
                    // other page under another epoch still replaces them.
                    replaceServerRows: replaced
                        || (!armReconcile && initial.epoch !== null && response.page.epoch !== initial.epoch),
                    requestBaseline
                })
                // First paint may be far ahead of the cached rows. Preserve
                // the checkpoint even if the next request fails before page 1.
                if (preferLatestOnActivation && !replaced && previous.epoch === response.page.epoch
                    && initialCursor && next.hasMore && (!overlapsCached || armReconcile)) {
                    next = buildState(next, { verifiedThrough: initialCursor })
                }
                if (epochChanged) {
                    // Stays labelled with the epoch its rows were read under
                    // until the reconcile has checked them: a sync that finds
                    // it so still asks with that epoch, and the hub's reset
                    // verdict replaces the window rather than trusting it.
                    next = buildState(next, { epoch: initial.epoch })
                }
                if (!armReconcile) {
                    if (!context) {
                        // Without the request the page's sync ends here. When
                        // the fresh tail does not reach back into the cached
                        // window, arm gap recovery so the next sync walks the
                        // interval instead of leaving a silent hole.
                        holeAhead = preferLatestOnActivation && !pendingGapRecovery && !overlapsCached && next.hasMore
                        return buildState(next, {
                            preferLatestOnActivation: false,
                            pendingGapRecovery: holeAhead
                        })
                    }
                    return buildState(mergeIntoWindow(next, context.messages, { mode: 'prepend' }), {
                        preferLatestOnActivation: false,
                        pendingGapRecovery: false,
                        hasMore: context.page.hasMore,
                        oldestPositionAt: context.page.nextBeforeAt,
                        oldestPositionSeq: context.page.nextBeforeSeq
                    })
                }
                if (!context) {
                    holeAhead = preferLatestOnActivation && !overlapsCached && next.hasMore
                    return buildState(next, { preferLatestOnActivation: false, pendingGapRecovery: true })
                }
                return buildState(mergeIntoWindow(next, context.messages, { mode: 'prepend' }), {
                    preferLatestOnActivation: false,
                    pendingGapRecovery: true,
                    hasMore: context.page.hasMore,
                    oldestPositionAt: context.page.nextBeforeAt,
                    oldestPositionSeq: context.page.nextBeforeSeq
                })
            }, true)
            if (armReconcile) {
                for (const message of response.messages) heldIds.add(message.id)
                openReconciles.set(sessionId, { requested: false, cursor: initialCursor, epochChanged, epoch: response.page.epoch, heldIds })
                const controller = tailSyncControllers.get(sessionId)
                if (controller) controller.trailingRequested = true
            }
            if (holeAhead) {
                // Observation only (load_incomplete): the fresh tail does not
                // reach the cached window — a hole will be walked on the next
                // sync.
                try {
                    telemetryClient.capture('diag', 'load_incomplete', {
                        signal: 'gap-recovery'
                    }, { sessionId, severity: 'info' })
                } catch {
                    // fail-silent
                }
            }
            finishTailSync(sessionId, generation, null)
            return
        }

        // What the open's first page left for this sync, when this sync is the
        // reconcile it armed (an activation's request still waiting for its
        // first page is not that, and does not carry over).
        const leftBehind = openReconciles.get(sessionId) ?? null
        openReconciles.delete(sessionId)
        const openReconcile = leftBehind && !leftBehind.requested ? leftBehind : null
        // Where the catch-up starts: where the window ended before its first
        // page was applied when the open recorded it, so rows the first page
        // (the newest twenty) does not reach are walked too; the window's
        // newest cursor otherwise.
        const recoveryCursor = openReconcile?.cursor ?? initialCursor
        let after = recoveryCursor
        let until: MessagePosition | null = null
        let catchUpReset = false
        // The catch-up was still behind after MAX_CATCH_UP_PAGES pages (X3-4):
        // the window is replaced by the newest page below.
        let catchUpOverflow = false
        let catchUpPages = 0
        // Nothing to catch up when the open's first page found the session's
        // head exactly where the cached window ended: the hub answers a
        // catch-up from there with an empty page, and the page below is read
        // later anyway. Nor when the epoch moved: that page carries every row
        // the window lacks. Nor on a cold window, which ended nowhere when
        // the open began: the first page is all it holds, and the page below
        // is read right after it — a catch-up from no cursor was a round
        // trip for an empty page on every cold open.
        const observedHead = getObservedHead(initial)
        const skipCatchUp = openReconcile !== null
            && (openReconcile.epochChanged
                || openReconcile.cursor === null
                || (openReconcile.cursor !== null
                    && observedHead !== null
                    && comparePosition(openReconcile.cursor, observedHead) === 0))
        while (!skipCatchUp) {
            const requestBaseline = new Map(getState(sessionId).messages.map((message) => [message.id, message]))
            const response = await requestTailSyncPage(supersededBy, (signal) => api.getMessages(sessionId, {
                afterAt: after.at,
                afterSeq: after.seq,
                untilAt: until?.at ?? null,
                untilSeq: until?.seq ?? null,
                epoch: initial.epoch,
                limit: PAGE_SIZE
            }, signal))
            noteSessionOpenPage(sessionId, 'catch-up', response.messages.length)
            if (!isCurrentTailSync(sessionId, generation)) return

            if (!response.page.reset && response.page.direction === 'after' && response.page.epoch !== initial.epoch) {
                throw new Error('Message tail epoch changed without a reset')
            }
            if (response.page.reset || response.page.direction === 'latest') {
                updateState(sessionId, (previous) => {
                    if (previous.syncGeneration !== generation) return previous
                    return applyLatestResponse(previous, response, {
                        replaceServerRows: true,
                        requestBaseline
                    })
                })
                catchUpReset = true
                break
            }

            const nextAfter = pagePosition(response.page.nextAfterAt, response.page.nextAfterSeq)
            const snapshotHead = pagePosition(response.page.snapshotHeadAt, response.page.snapshotHeadSeq)
            if (response.page.hasMore && (!nextAfter || comparePosition(nextAfter, after) <= 0)) {
                throw new Error('Message tail cursor did not advance')
            }
            if (until === null) until = snapshotHead
            if (nextAfter && (comparePosition(nextAfter, after) < 0 || (until && comparePosition(nextAfter, until) > 0))) {
                throw new Error('Message tail cursor outside snapshot')
            }

            updateState(sessionId, (previous) => {
                if (previous.syncGeneration !== generation) return previous
                const held = response.messages.length ? new Map(previous.messages.map(row => [row.id, row])) : null
                // A live update for the same row may have beaten an old page.
                const fresh = response.messages.filter(row => !held?.has(row.id) || held.get(row.id) === requestBaseline.get(row.id))
                const merged = mergeIntoWindow(previous, fresh, {
                    advanceTailRevision: true
                })
                if (merged.requiresLatestReset) {
                    return buildState(merged, {
                        epoch: response.page.epoch,
                        warning: null
                    })
                }
                const newest = maxPosition(nextAfter, getObservedHead(merged))
                return buildState(merged, {
                    verifiedThrough: nextAfter ?? after,
                    readThroughRevision: Math.max(merged.readThroughRevision ?? 0, response.page.readThroughRevision ?? 0,
                        ...merged.messages.map(message => message.contentRevision ?? 0)),
                    epoch: response.page.epoch,
                    newestPositionAt: newest?.at ?? null,
                    newestPositionSeq: newest?.seq ?? null,
                    warning: null
                })
            })

            const current = getState(sessionId)
            if (
                current.requiresLatestReset
                || current.preferLatestOnActivation
                || !response.page.hasMore
                || !nextAfter
            ) {
                break
            }
            catchUpPages += 1
            if (catchUpPages >= MAX_CATCH_UP_PAGES && !isReadingTimeline(current) && !current.isLoadingMore) {
                // Still behind, and the next page would be the fourth: the rows
                // between what was caught up and the first page would be a
                // hole nothing else walks. The newest page replaces the window.
                catchUpOverflow = true
                break
            }
            // Long history reads yield without replacing the reader's rows.
            if (catchUpPages % MAX_CATCH_UP_PAGES === 0) {
                await new Promise<void>(resolve => setTimeout(resolve, 0))
                if (!isCurrentTailSync(sessionId, generation)) return
            }
            after = nextAfter
        }

        if (catchUpOverflow) {
            // X3-4: the catch-up stopped at its page cap with the window still
            // behind. The newest page is read once more and replaces the window
            // whole, as a reset verdict would: the rows the catch-up brought are
            // dropped with the rest, so the window is exactly the page — no hole
            // between the old tail and the first page — and the reconcile the
            // open armed has nothing left to check.
            const requestBaseline = new Map(getState(sessionId).messages.map((message) => [message.id, message]))
            const response = await requestTailSyncPage(supersededBy, (signal) => api.getMessages(sessionId, { limit: PAGE_SIZE }, signal))
            if (!isCurrentTailSync(sessionId, generation)) return
            noteSessionOpenPage(sessionId, 'latest', response.messages.length)
            updateState(sessionId, (previous) => {
                if (previous.syncGeneration !== generation) return previous
                const next = applyLatestResponse(previous, response, {
                    tailOnly: true,
                    replaceServerRows: true,
                    requestBaseline
                })
                return buildState(next, {
                    pendingGapRecovery: false,
                    preferLatestOnActivation: false
                })
            })
            finishTailSync(sessionId, generation, null)
            return
        }

        if (pendingGapRecovery) {
            if (catchUpReset) {
                // A reset verdict already replaced the window authoritatively
                // under the server's epoch; there is nothing left to refresh.
                updateState(sessionId, (previous) => {
                    if (previous.syncGeneration !== generation) return previous
                    return buildState(previous, {
                        pendingGapRecovery: false,
                        preferLatestOnActivation: false
                    })
                })
            } else if (getState(sessionId).requiresLatestReset) {
                // The catch-up overflowed the window's history budget:
                // history-mode trimming dropped the newer caught-up rows and
                // marked the window for a reset. Reconciling the latest page
                // on top would strand the rows between the reset-marked
                // window and the page — unreachable from either cursor — so
                // leave the reset requirement and the recovery flags intact:
                // the next sync's authoritative replacement closes the hole
                // and consumes the flags.
            } else {
                // The cursor phase caught the window up without error. Only
                // now may the recovery advance to the latest page: reconciling
                // after a failed catch-up would strand the rows between the
                // cached tail and the page below the advanced newest cursor.
                // On a catch-up failure the catch above skips this block, the
                // original cursor and the flag survive, and the next sync
                // retries the whole recovery.
                const requestBaseline = new Map(getState(sessionId).messages.map((message) => [message.id, message]))
                // The open found the epoch moved on, and the reconcile checks
                // the window against a page the hub read on the tap (the list
                // prefetched next to the first page) or reads now. A row that
                // reached the window after the open began — over the event
                // stream, while the first page was in flight — is later than
                // that page and is not named by it: an answer settling just
                // then, shown the moment it arrived. Left out of the baseline
                // it reads as a row that changed while the request was out,
                // and is kept rather than dropped as a removal the page cannot
                // show.
                const checkedIds = openReconcile?.epochChanged === true ? openReconcile.heldIds : null
                const reconcileBaseline = checkedIds
                    ? new Map([...requestBaseline].filter(([id]) => checkedIds.has(id)))
                    : requestBaseline
                const windowEpoch = getState(sessionId).epoch ?? 0
                // Transport hint (web only): this page is the reconcile, not a
                // replacement, and here is what the window holds. A client that
                // knows nothing about it answers the plain page.
                markReconcilePage(sessionId, {
                    epoch: windowEpoch,
                    rows: new Map(getState(sessionId).messages.map((message) => [message.id, message.rowHash])),
                    // The open's first page was read under another epoch than
                    // the window's rows are labelled with (it stays labelled so
                    // until checked): the list the transport reads must be from
                    // that page's time or later.
                    ...(openReconcile && openReconcile.epoch !== windowEpoch ? { seenEpoch: openReconcile.epoch } : {})
                })
                // Applies the reconcile's page; true when the page came as the
                // list under a moved epoch and more rows inside its range would
                // have to be dropped than a patch drops: the page itself is
                // wanted then.
                const applyReconcilePage = (response: MessagesResponse): boolean => {
                    let wantsPage = false
                    updateState(sessionId, (previous) => {
                        if (previous.syncGeneration !== generation) return previous
                        const trimLimit = Math.min(OLDER_LOAD_WINDOW_SIZE, Math.max(VISIBLE_WINDOW_SIZE, previous.messages.length))
                        // The open found the epoch moved: the page is checked
                        // against the window row by row rather than replacing it.
                        // Too different, and the window is replaced as before.
                        const next = applyReconcileResponse(
                            previous,
                            response,
                            reconcileBaseline,
                            trimLimit,
                            openReconcile?.epochChanged === true
                        )
                        if (next === 'page') {
                            wantsPage = true
                            return previous
                        }
                        // The activation flag is consumed here — the upsert
                        // subsumed its refresh — but the recovery stays pending
                        // until the row sweep below succeeds, so a failed context
                        // request retries on the next sync instead of leaving the
                        // enriched cached call stale with no retry path.
                        return buildState(next, { preferLatestOnActivation: false })
                    })
                    return wantsPage
                }
                let response = await requestTailSyncPage(supersededBy, (signal) => api.getMessages(sessionId, { limit: PAGE_SIZE }, signal))
                if (!isCurrentTailSync(sessionId, generation)) return
                noteSessionOpenPage(sessionId, 'latest', response.messages.length)
                // The open found the epoch moved, so the catch-up was skipped:
                // the page it checks against carries every row the window lacks
                // — as long as the window's tail when the open began is inside
                // the page's range. When that tail is older than the page's
                // oldest row and the session has older rows beyond it, the rows
                // between are neither in the window nor in the page, and no
                // later sync walks them (the catch-up starts at the newest
                // cursor): a silent hole. The page then replaces the window, as
                // it does when too different to patch.
                const rangeStart = pagePosition(response.page.nextBeforeAt, response.page.nextBeforeSeq)
                const holeBeforePage = openReconcile?.epochChanged === true
                    && response.page.reset !== true
                    && response.page.hasMore === true
                    && rangeStart !== null
                    && recoveryCursor !== null
                    && comparePosition(recoveryCursor, rangeStart) < 0
                if (holeBeforePage) {
                    if (response.page.rowHashes !== undefined) {
                        // The list names the page's rows and carries only the
                        // ones that differ: the page itself is wanted.
                        response = await requestTailSyncPage(supersededBy, (signal) => api.getMessages(sessionId, { limit: PAGE_SIZE }, signal))
                        if (!isCurrentTailSync(sessionId, generation)) return
                        noteSessionOpenPage(sessionId, 'latest', response.messages.length)
                    }
                    updateState(sessionId, (previous) => {
                        if (previous.syncGeneration !== generation) return previous
                        const next = applyLatestResponse(previous, response, {
                            replaceServerRows: true,
                            requestBaseline
                        })
                        return buildState(next, { preferLatestOnActivation: false })
                    })
                } else if (applyReconcilePage(response)) {
                    response = await requestTailSyncPage(supersededBy, (signal) => api.getMessages(sessionId, { limit: PAGE_SIZE }, signal))
                    if (!isCurrentTailSync(sessionId, generation)) return
                    noteSessionOpenPage(sessionId, 'latest', response.messages.length)
                    applyReconcilePage(response)
                }

                // A tool-call row the client cached before the gap can be
                // enriched in place afterwards; when more than a latest page of
                // newer rows followed, neither the catch-up (newer rows only)
                // nor the page reaches it, and the cached card keeps its stale
                // input/status. Refresh those retained non-terminal rows by id
                // through the existing message-context endpoint: bounded,
                // newest first, best-effort, and skipped for rows the catch-up
                // already delivered fresh (at or after the recovery cursor).
                const pageOldest = pagePosition(response.page.nextBeforeAt, response.page.nextBeforeSeq)
                if (pageOldest) {
                    const refreshCandidates = getState(sessionId).messages
                        .filter((message) => {
                            const position = messagePosition(message)
                            if (!position || comparePosition(position, pageOldest) >= 0) return false
                            if (recoveryCursor && comparePosition(position, recoveryCursor) > 0) return false
                            return isNonTerminalToolCallRow(message)
                        })
                        .sort((left, right) => comparePosition(
                            messagePosition(right) as MessagePosition,
                            messagePosition(left) as MessagePosition
                        ))
                        .slice(0, GAP_ROW_REFRESH_LIMIT)
                    for (const candidate of refreshCandidates) {
                        // A failed refresh propagates to runTailSync's catch and
                        // surfaces the usual warning; the row stays as is and
                        // the recovery stays pending, so the next sync —
                        // ordinary or recovery — retries the whole sweep.
                        const context = await requestTailSyncPage(supersededBy, (signal) => api.getMessageContext(sessionId, candidate.id, { signal }))
                        if (!isCurrentTailSync(sessionId, generation)) return
                        const refreshed = context?.messages.find((message) => message.id === candidate.id)
                        if (!refreshed) {
                            // The row is no longer reachable through the
                            // context endpoint: leave it as is and finish the
                            // run's bookkeeping — an early return here would
                            // leave the window marked syncing.
                            finishTailSync(sessionId, generation, 'Failed to refresh a merged tool call')
                            return
                        }
                        if (context!.page.epoch !== getState(sessionId).epoch) {
                            // The refresh answered under a different epoch:
                            // server rows may have been deleted since the
                            // page was fetched. Mark the window for the
                            // authoritative replacement instead of
                            // reconciling against a stale snapshot, and
                            // finish the run's bookkeeping.
                            updateState(sessionId, (previous) => {
                                if (previous.syncGeneration !== generation) return previous
                                return buildState(previous, { requiresLatestReset: true })
                            })
                            finishTailSync(sessionId, generation, 'Failed to refresh a merged tool call')
                            return
                        }
                        updateState(sessionId, (previous) => {
                            if (previous.syncGeneration !== generation) return previous
                            return buildState(previous, { messages: mergeMessages(previous.messages, [refreshed]) })
                        })
                    }
                }

                // The catch-up, the upsert, and every row refresh succeeded:
                // only now is the recovery complete.
                updateState(sessionId, (previous) => {
                    if (previous.syncGeneration !== generation) return previous
                    return buildState(previous, { pendingGapRecovery: false })
                })
            }
        }

        finishTailSync(sessionId, generation, null)
    } catch (error) {
        if (!isCurrentTailSync(sessionId, generation)) return
        finishTailSync(
            sessionId,
            generation,
            error instanceof Error ? error.message : 'Failed to synchronize messages'
        )
    } finally {
        releaseWarmup()
        if (tailSyncRequests.get(sessionId) === cut) {
            tailSyncRequests.delete(sessionId)
        }
    }
}

export function startTailSync(sessionId: string, controller: TailSyncController): Promise<void> {
    const runningPrefersLatest = getState(sessionId).preferLatestOnActivation
    const runningPendingRecovery = getState(sessionId).pendingGapRecovery
    const running = runTailSync(controller.api, sessionId)
    controller.running = running
    controller.runningPrefersLatest = runningPrefersLatest
    controller.runningPendingRecovery = runningPendingRecovery
    const finish = () => {
        if (tailSyncControllers.get(sessionId) !== controller || controller.running !== running) {
            return
        }
        controller.running = null
        controller.runningPrefersLatest = false
        controller.runningPendingRecovery = false
        if (!controller.trailingRequested) {
            return
        }
        controller.trailingRequested = false
        startTailSync(sessionId, controller)
    }
    void running.then(finish, finish)
    return running
}

export async function waitForTailSyncDrain(
    sessionId: string,
    controller: TailSyncController,
    observed: Promise<void>
): Promise<void> {
    await observed
    if (tailSyncControllers.get(sessionId) !== controller) {
        return
    }
    const current = controller.running
    if (current && current !== observed) {
        await waitForTailSyncDrain(sessionId, controller, current)
    }
}

export function enterTailMode(previous: InternalState): InternalState {
    if (isReadingTimeline(previous) && previous.verifiedThrough) {
        // Only the projection moves to the end. Reversing direction can reuse
        // the same rows; an ordinary tail tick must not compact them away.
        return buildState(previous, { viewMode: 'tail', bufferedHistory: true, readingStartId: null })
    }
    const { kept, dropped, oldest: oldestKept } = trimPreservingQueued(previous.messages, VISIBLE_WINDOW_SIZE, 'append')
    const forceLatest = previous.requiresLatestReset
    const oldest = dropped.length > 0
        ? oldestKept
        : readPosition(previous.oldestPositionAt, previous.oldestPositionSeq)
    return buildState(previous, {
        messages: kept,
        hasMore: previous.hasMore || dropped.length > 0,
        viewMode: 'tail',
        readingStartId: null,
        epoch: forceLatest ? null : previous.epoch,
        oldestPositionAt: oldest?.at ?? null,
        oldestPositionSeq: oldest?.seq ?? null,
        bufferedHistory: false,
        verifiedThrough: forceLatest ? null : previous.verifiedThrough,
        newestPositionAt: forceLatest ? null : previous.newestPositionAt,
        newestPositionSeq: forceLatest ? null : previous.newestPositionSeq,
        // The context window is being left behind; its forward cursor must not
        // outlive it, or a later hit that is already inside the latest window
        // would page from the old historical position and splice disconnected
        // messages in ahead of the tail.
        contextNewestAt: null,
        contextNewestSeq: null,
        hasMoreNewer: false
    })
}

/**
 * What the load of a window's messages looks like to the reader. Three things
 * the thread used to draw alike — a conversation still loading, one that
 * failed to load, and one that is empty — are told apart here:
 *
 *   loading      nothing has been read into the window yet and its first page
 *                is out, or about to be asked for
 *   retrying     the last sync failed and another is running
 *   reconciling  rows are on screen and the open's reconcile, or the recovery
 *                after a gap, is reading the rest
 *   failed       the last sync failed: nothing was read, or the rows on
 *                screen are the cache's and may be behind
 *   empty        the hub answered and the conversation has no messages
 *   ready
 *
 * A sync the tail ticker asked for while the window is current is no load of
 * the reader's: it reads `ready`.
 */
export type MessageWindowLoadStatus =
    | 'loading'
    | 'retrying'
    | 'reconciling'
    | 'failed'
    | 'empty'
    | 'ready'

export function getMessageWindowLoadStatus(state: MessageWindowState): MessageWindowLoadStatus {
    if (state.loadFailed) return state.isSyncingTail ? 'retrying' : 'failed'
    if (state.isSyncingTail) {
        // Nothing to draw and nothing read: the first page is what is waited for. Nothing to draw
        // and a page read: the conversation is empty, whatever else the sync is still reading.
        if (state.messages.length === 0) return state.epoch === null ? 'loading' : 'empty'
        return state.pendingGapRecovery || state.preferLatestOnActivation ? 'reconciling' : 'ready'
    }
    // Nothing was ever read and nothing failed: the first sync has not started yet.
    if (state.epoch === null && state.messages.length === 0) return 'loading'
    if (state.epoch !== null && state.messages.length === 0) return 'empty'
    return 'ready'
}

/**
 * The reader asked for the conversation to be loaded again (the Retry of a
 * failed load). The sync starts at once — one still running is joined by a
 * sync right after it — and the retries that follow a failure of this one
 * start their count over.
 */
export function retryTailSyncMessages(api: ApiClient, sessionId: string): Promise<void> {
    clearTailSyncRetry(sessionId)
    return syncTailMessages(api, sessionId, { ensureAfterCurrent: true })
}

/**
 * Whether `activateMessageWindow` would keep the rows this window holds and
 * mark them as the preferred tail (the "cached tail first frame" condition),
 * evaluated on the state as it is now — before activation has run. Pure read:
 * does not hydrate, create or touch access order.
 */
export function willPreferLatestOnActivation(sessionId: string): boolean {
    const state = states.get(sessionId)
    if (!state || state.requiresLatestReset) {
        return false
    }
    return state.messages.length > 0
        && state.epoch !== null
        && state.verifiedThrough !== null
}

export function activateMessageWindow(
    sessionId: string,
    options: {
        /**
         * The open reconciles by itself: once the first page of this
         * activation's sync has landed, the newest page (or the fingerprint
         * list and the rows that differ) is reconciled right after it, as the
         * next sync. The session page asks for this. Without it the first
         * page's sync ends there, and a reconcile comes only from a
         * connection that reports a gap.
         */
        reconcileAfterFirstPage?: boolean
    } = {}
): void {
    if (messageWindowTargetLocks.has(sessionId)) {
        return
    }
    if (options.reconcileAfterFirstPage) {
        openReconciles.set(sessionId, { requested: true })
    }
    let requestedLatest = false
    let invalidatedRunning = false
    // Set when this activation only flips `preferLatestOnActivation` and leaves
    // the rendered rows exactly as they are (the ordinary cached re-entry).
    let rowsUnchanged = false
    const updater = (previous: InternalState): InternalState => {
        const { kept } = trimPreservingQueued(previous.messages, VISIBLE_WINDOW_SIZE, 'append')
        const forceLatest = previous.requiresLatestReset
        const hasUsableCursor = previous.verifiedThrough !== null
            && previous.epoch !== null
            && !forceLatest
        const preferLatestOnActivation = hasUsableCursor && kept.length > 0
        requestedLatest = preferLatestOnActivation && !previous.preferLatestOnActivation
        const invalidateRunningSync = requestedLatest && previous.isSyncingTail
        invalidatedRunning = invalidateRunningSync
        const activationUpdates = preferLatestOnActivation
            ? {
                preferLatestOnActivation: true,
                ...(invalidateRunningSync
                    ? {
                        syncGeneration: previous.syncGeneration + 1,
                        olderGeneration: previous.olderGeneration + 1
                    }
                    : {})
            }
            : {}
        // A persisted cursor may be many pages behind after another client
        // has added messages. Fetch the current tail first on re-entry;
        // `runTailSync` will reconcile the response through the same
        // optimistic/concurrent-row preservation path as a reset response.
        if (
            previous.viewMode === 'tail'
            && kept.length === previous.messages.length
            && !forceLatest
        ) {
            rowsUnchanged = true
            return preferLatestOnActivation
                ? buildState(previous, activationUpdates)
                : previous
        }
        const next = enterTailMode(previous)
        return preferLatestOnActivation
            ? buildState(next, activationUpdates)
            : next
    }
    const previous = getState(sessionId)
    const next = updater(previous)
    if (next !== previous) {
        // Research prototype C (perf/exp-render-firstframe): when the rows are
        // untouched, publish through the normal throttle instead of notifying
        // synchronously. This runs from a layout effect of the session page's
        // mounting commit, and a synchronous notification re-rendered the whole
        // thread a second time before the first frame although the rows did
        // not change — only `preferLatestOnActivation` did. `useMessages`
        // derives the first-frame-at-bottom signal from
        // `willPreferLatestOnActivation` instead, so the mounting commit still
        // lands at the bottom.
        // Measured caveat (README §2.2): this alone does not remove that
        // re-render. React 19 re-checks useSyncExternalStore snapshots in the
        // passive phase (this write is seen there), and the row tooltips and
        // the SessionChat mount effects schedule synchronous updates of their
        // own. It is kept because it is one trigger fewer and the publication
        // timing is no longer tied to the commit. An activation that does
        // change the window (retained history window, over-long window trimmed
        // back to the tail) keeps the immediate publication.
        setState(sessionId, next, !rowsUnchanged)
    }
    if (requestedLatest) {
        const controller = tailSyncControllers.get(sessionId)
        if (controller?.running) {
            controller.trailingRequested = true
        }
    }
    if (invalidatedRunning) {
        // The sync generation moved: cut the superseded request now so the
        // trailing re-entry sync starts at once instead of waiting behind it.
        cutSpentRequests(sessionId)
    }
}

export function syncTailMessages(
    api: ApiClient,
    sessionId: string,
    options: { ensureAfterCurrent?: boolean } = {}
): Promise<void> {
    lastApiBySession.set(sessionId, api)
    const reading = states.get(sessionId)
    if (messageWindowTargetLocks.has(sessionId) || (reading?.viewMode === 'history'
        && reading.requiresLatestReset && reading.contextNewestAt !== null)) {
        return Promise.resolve()
    }
    let controller = tailSyncControllers.get(sessionId)
    if (!controller) {
        controller = {
            api,
            running: null,
            trailingRequested: false,
            runningPrefersLatest: false,
            runningPendingRecovery: false
        }
        tailSyncControllers.set(sessionId, controller)
    }
    controller.api = api
    if (!controller.running) {
        return startTailSync(sessionId, controller)
    }
    const state = getState(sessionId)
    if (state.preferLatestOnActivation || state.pendingGapRecovery) {
        // A running sync snapshotted its mode at start; a newly requested
        // latest reconciliation (cached re-entry or gap recovery) must not
        // let that older run commit a plain cursor merge or a full
        // replacement over it.
        if (controller.runningPrefersLatest && !state.pendingGapRecovery) {
            return controller.running
        }
        if (controller.runningPendingRecovery && state.pendingGapRecovery) {
            return controller.running
        }
        controller.trailingRequested = false
        return startTailSync(sessionId, controller)
    }
    const observed = controller.running
    if (!options.ensureAfterCurrent) {
        return observed
    }
    controller.trailingRequested = true
    return waitForTailSyncDrain(sessionId, controller, observed)
}

// A connection's hint is not proof that the window has applied it. Keep the
// acknowledgement local to this subscription and this mounted window only.
export const timelineRecoveries = new WeakMap<() => boolean, {
    subscribers: Set<() => void>
    scope: number
    confirmed?: string
    controller?: TailSyncController
    latest: string
    running: boolean
}>()

export async function observeTimelineStamp(api: ApiClient, sessionId: string, stamp: unknown, current: () => boolean): Promise<void> {
    const subscribers = listeners.get(sessionId)
    if (!subscribers || !states.has(sessionId) || typeof stamp !== 'string') return
    const scope = scopeGeneration
    const active = () => current() && scope === scopeGeneration && listeners.get(sessionId) === subscribers
        && !messageWindowTargetLocks.has(sessionId) && states.has(sessionId)
    const { TimelineStampSchema } = await import('@berry/protocol/timeline')
    if (!active() || !TimelineStampSchema.safeParse(stamp).success) return
    let recovery = timelineRecoveries.get(current)
    if (!recovery || recovery.subscribers !== subscribers || recovery.scope !== scope) {
        recovery = { subscribers, scope, latest: stamp, running: false }
        timelineRecoveries.set(current, recovery)
    }
    recovery.latest = stamp
    if (recovery.running) return
    // Clearing or rewinding a mounted window retires its controller.
    if (recovery.controller !== tailSyncControllers.get(sessionId)) recovery.confirmed = undefined
    if (recovery.confirmed === stamp) return
    recovery.running = true
    try {
        while (active() && recovery.latest !== recovery.confirmed) {
            // An older read may predate the hint. Drain it rather than accepting
            // its result for this stamp or cutting a slow open short.
            const running = tailSyncControllers.get(sessionId)?.running
            if (running) {
                await running
                continue
            }
            const requested = recovery.latest
            const sync = recoverWindowAfterGapResume(api, sessionId)
            const generation = states.get(sessionId)?.syncGeneration
            await sync
            // The store resolves even on failure, cancellation or a target lock.
            const state = states.get(sessionId)
            if (!active() || !state || state.syncGeneration !== generation || state.isSyncingTail
                || state.warning !== null || state.pendingGapRecovery || state.requiresLatestReset
                || state.preferLatestOnActivation || state.epoch === null) return
            recovery.controller = tailSyncControllers.get(sessionId)
            recovery.confirmed = requested
        }
    } finally {
        recovery.running = false
    }
}

/**
 * One gap-recovery step for a session message window.
 *
 * A resumed-with-gap connection (`resume: 'gap'`) cannot prove continuity,
 * and in-place row updates (merged tool-call ticks) keep the row's original
 * cursor position, so a plain cursor sync re-delivers new rows but never the
 * merged content of rows the window already holds. Force an authoritative
 * latest page and apply it as an upsert instead of replacing the window: rows
 * present in the response are replaced by id, while already-loaded rows older
 * than the latest page and the hasMore/oldest cursor and context survive. An
 * older load can complete alongside the recovery until an epoch reset. Rows
 * older than the latest page are not re-fetched — a live tool-call tick
 * always updates a row inside the newest page, so in-place updates are
 * recovered without discarding scrolled-back history. A failed recovery
 * fetch leaves the flag set, so the next sync retries the latest page. Cold
 * or structurally invalidated windows have nothing to preserve and keep the
 * plain reset choreography.
 *
 * The latest page only covers the newest rows, so a warm window whose cached
 * tail sits below the page's oldest row would keep a permanent hole between
 * the two (the advanced newest cursor never fills it). The catch-up therefore
 * runs first: a plain cursor sync pulls every row the window missed, then the
 * upsert refreshes in-place merged rows. Cost: one extra round trip on
 * reconnect.
 */
export function recoverWindowAfterGapResume(api: ApiClient, sessionId: string): Promise<void> {
    if (messageWindowTargetLocks.has(sessionId)) {
        return Promise.resolve()
    }
    const previous = states.get(sessionId)
    if (
        !previous
        || previous.requiresLatestReset
        || previous.verifiedThrough === null
        || previous.epoch === null
    ) {
        return syncTailMessages(api, sessionId)
    }
    updateState(sessionId, (current) => buildState(current, { pendingGapRecovery: true }))
    // Observation only (load_incomplete): a resume-with-gap handshake armed
    // the authoritative catch-up + upsert reconciliation.
    try {
        telemetryClient.capture('diag', 'load_incomplete', {
            signal: 'gap-recovery'
        }, { sessionId, severity: 'info' })
    } catch {
        // fail-silent
    }
    return syncTailMessages(api, sessionId)
}

/**
 * Mark a session as being opened for a specific historical search target.
 * Background reconnect/SSE refreshes must not reclaim that window before the
 * targeted context has rendered.
 */
export function setMessageWindowTargetLock(sessionId: string, locked: boolean): void {
    if (locked) {
        messageWindowTargetLocks.add(sessionId)
        cancelTailSync(sessionId)
        return
    }
    messageWindowTargetLocks.delete(sessionId)
    evictExcessInactiveWindows()
}

/**
 * Drop an in-flight latest-page reconciliation (and any pending cached
 * re-entry flag) when a targeted history load takes ownership of the window.
 * Cuts the request on the wire as well as invalidating its generation so the
 * large page stops consuming bandwidth and cannot block the targeted load.
 */
export function cancelTailSync(sessionId: string): void {
    const controller = tailSyncControllers.get(sessionId)
    const state = states.get(sessionId)
    if (!controller?.running && !tailSyncRequests.has(sessionId) && !state?.isSyncingTail && !state?.preferLatestOnActivation) {
        return
    }
    cutTailSyncRequest(sessionId)
    tailSyncControllers.delete(sessionId)
    clearTailSyncRetry(sessionId)
    updateState(sessionId, (previous) => buildState(previous, {
        syncGeneration: previous.syncGeneration + 1,
        isSyncingTail: false,
        preferLatestOnActivation: false,
        warning: null,
        loadFailed: false
    }), true)
}

/** The rendered row's source id may be a tool call id while the window's row is `tool-call:<id>` / `tool-result:<id>`. */
export function rowMatchesAnchorId(row: DecryptedMessage, id: string): boolean {
    return row.id === id || row.localId === id || row.id.endsWith(`:${id}`)
}

/**
 * How many rows an older-page prepend keeps: all of them. The 800-row trim
 * ran from the newest end, so whenever the window already held more than the
 * window size (the reading timeline accumulates rows, and its rendered slice
 * is taken by `readingSlice`) or the incoming page pushed it over, the trim
 * dropped the rows the reader was on — the scroll restore then fell back to a
 * height guess that landed in old history ("scrolled me to long ago"). The
 * reading timeline already bounds what is rendered (`readingSlice`, 800 rows)
 * and evicts by byte budget when a window genuinely outgrows memory; a
 * prepend must keep every row it merged. `resolvePreserveMessageId` stays in
 * the options for callers, but nothing is trimmed here to protect.
 */
export function olderWindowLimit(
    existing: DecryptedMessage[],
    incoming: DecryptedMessage[]
): number {
    return mergeMessages(existing, incoming.filter(shouldRetainWindowMessage)).length
}

export async function fetchOlderMessages(
    api: ApiClient,
    sessionId: string,
    options: {
        onBeforeApply?: (historyVersion: number) => boolean
        /**
         * Resolves the row the reader is anchored to, read at apply time
         * rather than request time: the reader can scroll while a slow page
         * is out, and the row they are on now must survive the prepend's trim
         * — dropping it leaves the scroll restore without its row and the
         * viewport jumps into the older page.
         */
        resolvePreserveMessageId?: () => string | null
    } = {}
): Promise<OlderLoadOutcome> {
    const initial = getState(sessionId)
    if (isReadingTimeline(initial) && visibleStart(initial) && !initial.isLoadingMore) {
        const { start } = readingSlice(initial.messages, visibleStart(initial), OLDER_LOAD_WINDOW_SIZE)
        if (start > 0) {
            const historyVersion = initial.historyVersion + 1
            if (options.onBeforeApply && !options.onBeforeApply(historyVersion)) {
                return { kind: 'stopped', reason: 'invalidated' }
            }
            const offset = Math.max(0, start - PAGE_SIZE)
            setState(sessionId, buildState(initial, {
                viewMode: 'history',
                readingStartId: offset ? initial.messages[offset]!.id : null,
                historyVersion
            }), true)
            return { kind: 'applied', historyVersion, hasMore: offset > 0 || initial.hasMore, addedRenderableCount: start - offset }
        }
    }
    const reader = pagingWindow(initial)
    const before = readPosition(reader.oldestPositionAt, reader.oldestPositionSeq)
    const exclusiveSync = initial.isSyncingTail && (initial.epoch === null || initial.requiresLatestReset || initial.preferLatestOnActivation)
    if (exclusiveSync || initial.isLoadingMore) {
        return { kind: 'stopped', reason: 'busy' }
    }
    if (!reader.hasMore) {
        return { kind: 'stopped', reason: 'exhausted' }
    }
    if (!before) {
        return { kind: 'stopped', reason: 'unavailable' }
    }
    const generation = initial.olderGeneration + 1
    updateState(sessionId, (previous) => buildState(previous, {
        olderGeneration: generation,
        isLoadingMore: true,
        warning: null,
        pageLoadError: null
    }))
    cutPageLoadRequest(sessionId)
    const cut = new AbortController()
    readerRequests.add(cut)
    pageLoadRequests.set(sessionId, cut)
    const releaseWarmup = holdSessionWarmup(api)

    try {
        const response = await requestTailSyncPage(cut.signal, (signal) => api.getMessages(sessionId, {
            beforeAt: before.at,
            beforeSeq: before.seq,
            limit: PAGE_SIZE
        }, signal))
        if (getState(sessionId).olderGeneration !== generation) {
            return { kind: 'stopped', reason: 'invalidated' }
        }

        if (initial.epoch !== null && (response.page.reset || response.page.epoch !== initial.epoch)) {
            const current = getState(sessionId)
            if (current.olderGeneration !== generation) {
                return { kind: 'stopped', reason: 'invalidated' }
            }
            mwHooks.markMessageWindowForLatestReset(sessionId, current.messages)
            await syncTailMessages(api, sessionId, { ensureAfterCurrent: true })
            return { kind: 'stopped', reason: 'epoch-reset' }
        }

        const nextBefore = readPosition(response.page.nextBeforeAt, response.page.nextBeforeSeq)
        if (response.page.hasMore && (!nextBefore || comparePosition(nextBefore, before) >= 0)) {
            throw new Error('Older message cursor did not advance')
        }
        let historyVersion = 0
        let addedRenderableCount = 0
        let applyRejected = false
        // Prepend trimming and its prepared scroll restore must reach the UI
        // in one publication; the normal 150ms notification throttle would
        // expose rows that this state has already evicted.
        updateState(sessionId, (previous) => {
            if (previous.olderGeneration !== generation) return previous
            for (const row of response.messages) olderPageRows.add(row)
            const window = pagingWindow(previous)
            addedRenderableCount = countNewRenderableMessages(window, response.messages)
            const nextHistoryVersion = previous.historyVersion + 1
            if (options.onBeforeApply && !options.onBeforeApply(nextHistoryVersion)) {
                applyRejected = true
                return buildState(previous, {
                    olderGeneration: previous.olderGeneration + 1,
                    isLoadingMore: false,
                    warning: null
                })
            }
            // Ordinary reading keeps every row an older page brings (the
            // rendered slice bounds itself; trimming here dropped the reader's
            // row). A search/context window still evicts newer rows on purpose
            // so forward paging can resume from what was retained.
            const searchOrContextWindow = previous.contextNewestAt !== null
                || messageWindowTargetLocks.has(sessionId)
            const merged = mergeIntoWindow(window, response.messages, {
                mode: 'prepend',
                regularLimit: searchOrContextWindow
                    ? OLDER_LOAD_WINDOW_SIZE
                    : olderWindowLimit(window.messages, response.messages)
            })
            historyVersion = nextHistoryVersion
            // Cursor clamping and head preservation now happen inside
            // mergeIntoWindow, so every path that trims from the newest end
            // behaves the same.
            return applyReadingPage(previous, buildState(merged, {
                hasMore: response.page.hasMore,
                epoch: response.page.epoch,
                oldestPositionAt: response.page.nextBeforeAt,
                oldestPositionSeq: response.page.nextBeforeSeq,
                isLoadingMore: false,
                historyVersion,
                warning: null,
                pageLoadError: null
            }))
        }, true)
        if (applyRejected || historyVersion === 0) {
            return { kind: 'stopped', reason: 'invalidated' }
        }
        return {
            kind: 'applied',
            historyVersion,
            hasMore: response.page.hasMore,
            addedRenderableCount
        }
    } catch (error) {
        if (getState(sessionId).olderGeneration !== generation) {
            return { kind: 'stopped', reason: 'invalidated' }
        }
        const loadError = error instanceof Error
            ? error
            : new Error('Failed to load older messages')
        updateState(sessionId, (previous) => {
            if (previous.olderGeneration !== generation) return previous
            return buildState(previous, {
                isLoadingMore: false,
                warning: loadError.message,
                pageLoadError: { kind: 'older' }
            })
        }, true)
        return { kind: 'failed', error: loadError }
    } finally {
        releaseWarmup()
        if (pageLoadRequests.get(sessionId) === cut) {
            pageLoadRequests.delete(sessionId)
        }
    }
}


mwHooks.clearTailSyncRetry = clearTailSyncRetry
mwHooks.scheduleTailSyncRetry = scheduleTailSyncRetry
