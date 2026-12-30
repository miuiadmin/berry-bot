import { mwHooks } from './message-window-types'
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

export * from './message-window-types'
export * from './message-window-merge'
export * from './message-window-sync'
import { HISTORY_WINDOW_SIZE, OLDER_LOAD_WINDOW_SIZE, PAGE_SIZE, activeStreams, appliedRewindLocalIds, buildPersistedPayload, clearPersistedState, createState, cutPageLoadRequest, cutSpentRequests, enforcePersistedWindowBudget, evictExcessInactiveWindows, getState, giveBackOneWindow, idbPersistedBytes, inFlightFullMessages, lastApiBySession, listeners, messageWindowTargetLocks, noteSessionTap, pageLoadRequests, readLru, readPersistedRaw, readPosition, readerRequests, scheduleLegacyMigrationOnce, scopeGeneration, setState, settledStreamSeqs, states, tailSyncControllers, touchSessionAccess } from './message-window-types'
import type { ActiveDeltaStream, MessageViewMode, MessageWindowState, NewerLoadOutcome } from './message-window-types'
import { applyReadingPage, buildState, cachedForwardPage, comparePosition, derivePosition, dropSupersededSnapshots, getObservedHead, getTimelineView, isReadingTimeline, maxPosition, mergeIntoWindow, optimisticMessage, pagePosition, pagingWindow, shouldRetainWindowMessage, trimPreservingQueued, updateState, visibleStart } from './message-window-merge'
import { activateMessageWindow, clearTailSyncRetry, enterTailMode, observeTimelineStamp, recoverWindowAfterGapResume, requestTailSyncPage, rowMatchesAnchorId, syncTailMessages, waitForTailSyncDrain } from './message-window-sync'

/**
 * Replace the server portion of the window with a bounded context around a
 * search hit. This avoids walking hundreds of older pages just to reveal one
 * message, while keeping queued/optimistic local rows visible.
 */
export async function loadMessageContext(
    api: ApiClient,
    sessionId: string,
    messageId: string
): Promise<boolean> {
    // HappyThread may call this from a child layout effect. Yield to the next
    // task so the parent useMessages layout effect can register the initial
    // tail sync before we inspect the window and start a competing context
    // request.
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    let initial = getState(sessionId)
    const activeTailSync = tailSyncControllers.get(sessionId)
    if (initial.isSyncingTail || activeTailSync?.running) {
        if (activeTailSync?.running) {
            await waitForTailSyncDrain(sessionId, activeTailSync, activeTailSync.running)
        }
        initial = getState(sessionId)
    }
    if (initial.isSyncingTail || initial.isLoadingMore) {
        return false
    }

    const requestBaseline = new Map(initial.messages.map((message) => [message.id, message]))
    const generation = initial.olderGeneration + 1
    updateState(sessionId, (previous) => buildState(previous, {
        olderGeneration: generation,
        isLoadingMore: true,
        warning: null,
        pageLoadError: null
    }), true)
    cutPageLoadRequest(sessionId)
    const cut = new AbortController()
    pageLoadRequests.set(sessionId, cut)
    const releaseWarmup = holdSessionWarmup(api)

    try {
        const response = await requestTailSyncPage(cut.signal, (signal) => (
            api.getMessageContext(sessionId, messageId, { signal })
        ))
        if (getState(sessionId).olderGeneration !== generation) {
            return false
        }

        if (!response) {
            updateState(sessionId, (previous) => {
                if (previous.olderGeneration !== generation) return previous
                return buildState(previous, {
                    // The cached window may predate appends or a rewind. Force
                    // the next tail sync to replace it instead of leaving a
                    // stale suffix rendered behind the dismissed jump.
                    requiresLatestReset: previous.messages.length > 0 || previous.requiresLatestReset,
                    isLoadingMore: false,
                    warning: null
                })
            }, true)
            return false
        }

        const retained = response.messages.filter(shouldRetainWindowMessage)
        if (!retained.some((message) => message.id === response.targetMessageId)) {
            updateState(sessionId, (previous) => {
                if (previous.olderGeneration !== generation) return previous
                return buildState(previous, {
                    requiresLatestReset: previous.messages.length > 0 || previous.requiresLatestReset,
                    isLoadingMore: false,
                    warning: 'The searched message is no longer available'
                })
            }, true)
            return false
        }

        let applied = false
        updateState(sessionId, (previous) => {
            if (previous.olderGeneration !== generation) return previous

            const preservedLocalMessages = previous.messages.filter((message) => (
                optimisticMessage(message) || isQueuedForInvocation(message)
            ))
            const concurrentMessages = previous.messages.filter((message) => (
                requestBaseline.get(message.id) !== message
            ))
            const merged = mergeMessages(
                mergeMessages(preservedLocalMessages, retained),
                concurrentMessages
            )
            const { kept } = trimPreservingQueued(merged, OLDER_LOAD_WINDOW_SIZE, 'prepend')
            applied = true
            // The window stops well short of the head. Keep newestPosition* on
            // the head for tail sync, and track the window's own newest row
            // separately so the reader can page forward across the gap.
            // Derive from the contiguous context rows only. `kept` also holds
            // rows that arrived over SSE while the request was in flight, and
            // the hub deliberately appends pending prompts to the context
            // response out-of-band ("pending rows must not change the bounded
            // context's pagination cursor", messageService.ts). Either would
            // push the cursor past the window and strand the history between.
            const contiguous = retained.filter((message) => (
                !isQueuedForInvocation(message) && !optimisticMessage(message)
            ))
            const contextNewest = derivePosition(contiguous, 'newest')
            const snapshotHead = pagePosition(
                response.page.snapshotHeadAt,
                response.page.snapshotHeadSeq
            )
            return buildState(previous, {
                messages: kept,
                hasMore: response.page.hasMore,
                epoch: response.page.epoch,
                viewMode: 'history',
                bufferedHistory: false,
                readingStartId: null,
                oldestPositionAt: response.page.nextBeforeAt,
                oldestPositionSeq: response.page.nextBeforeSeq,
                newestPositionAt: response.page.snapshotHeadAt,
                newestPositionSeq: response.page.snapshotHeadSeq,
                contextNewestAt: contextNewest?.at ?? null,
                contextNewestSeq: contextNewest?.seq ?? null,
                hasMoreNewer: contextNewest !== null
                    && snapshotHead !== null
                    && comparePosition(contextNewest, snapshotHead) < 0,
                requiresLatestReset: true,
                isLoadingMore: false,
                historyVersion: previous.historyVersion + 1,
                warning: null,
                pageLoadError: null
            })
        }, true)
        return applied
    } catch (error) {
        if (getState(sessionId).olderGeneration !== generation) {
            return false
        }
        updateState(sessionId, (previous) => {
            if (previous.olderGeneration !== generation) return previous
            return buildState(previous, {
                isLoadingMore: false,
                warning: error instanceof Error ? error.message : 'Failed to load the searched message',
                pageLoadError: { kind: 'context', targetMessageId: messageId }
            })
        }, true)
        return false
    } finally {
        releaseWarmup()
        if (pageLoadRequests.get(sessionId) === cut) {
            pageLoadRequests.delete(sessionId)
        }
    }
}

/**
 * Load one bounded page of messages after a context window's newest row.
 *
 * A search jump leaves the window stranded in the middle of the session: the
 * head is recorded for tail sync, but nothing fills the gap between the two,
 * so scrolling down used to dead-end. This walks that gap forward a page at a
 * time, and reports when the window has finally caught up with the head.
 */
export async function fetchNewerMessages(
    api: ApiClient,
    sessionId: string,
    options: {
        /**
         * Resolves the row the reader is anchored to, read at apply time
         * rather than request time. Forward paging trims from the old end, and
         * the reader can scroll during a slow page — a value captured when the
         * request started would protect the row they have already left.
         */
        resolvePreserveMessageId?: () => string | null
    } = {}
): Promise<NewerLoadOutcome> {
    const initial = getState(sessionId)
    if (isReadingTimeline(initial) && initial.viewMode === 'history' && !initial.isLoadingMore) {
        const { start, end } = readingSlice(initial.messages, visibleStart(initial), OLDER_LOAD_WINDOW_SIZE)
        if (end < initial.messages.length) {
            const anchor = options.resolvePreserveMessageId?.()
            const index = anchor ? initial.messages.findIndex((row) => rowMatchesAnchorId(row, anchor)) : -1
            const offset = Math.min(start + PAGE_SIZE, initial.messages.length - OLDER_LOAD_WINDOW_SIZE,
                index >= start ? index : Infinity)
            if (offset <= start) return { kind: 'stopped', reason: 'busy' }
            setState(sessionId, buildState(initial, {
                readingStartId: initial.messages[offset]!.id, historyVersion: initial.historyVersion + 1
            }), true)
            return { kind: offset + OLDER_LOAD_WINDOW_SIZE === initial.messages.length ? 'caught-up' : 'loaded', added: offset - start }
        }
    }
    if ((initial.isSyncingTail && !initial.pinned) || initial.isLoadingMore) {
        return { kind: 'stopped', reason: 'busy' }
    }
    if (!getTimelineView(sessionId).hasMoreNewer) {
        return { kind: 'stopped', reason: 'exhausted' }
    }
    const after = initial.pinned?.after ?? readPosition(initial.contextNewestAt, initial.contextNewestSeq)
    if (!after) {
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
    // Detached forward reads are also safe alongside a tail tick.
    if (initial.pinned) readerRequests.add(cut)
    pageLoadRequests.set(sessionId, cut)
    const releaseWarmup = holdSessionWarmup(api)

    try {
        const response = cachedForwardPage(initial, after)
            ?? await requestTailSyncPage(cut.signal, (signal) => api.getMessages(sessionId, {
                afterAt: after.at,
                afterSeq: after.seq,
                limit: PAGE_SIZE
            }, signal))
        if (getState(sessionId).olderGeneration !== generation) {
            return { kind: 'stopped', reason: 'invalidated' }
        }
        if (initial.epoch !== null && (response.page.reset || response.page.epoch !== initial.epoch)) {
            // The history changed under us; the same authoritative refresh the
            // older path uses also releases the search lock.
            const current = getState(sessionId)
            markMessageWindowForLatestReset(sessionId, current.messages)
            await syncTailMessages(api, sessionId, { ensureAfterCurrent: true })
            return { kind: 'stopped', reason: 'epoch-reset' }
        }

        const forward = readPosition(response.page.nextAfterAt, response.page.nextAfterSeq)
        if (response.page.hasMore && (!forward || comparePosition(forward, after) <= 0)) {
            throw new Error('Newer message cursor did not advance')
        }
        const retained = response.messages.filter(shouldRetainWindowMessage)
        let added = 0
        updateState(sessionId, (previous) => {
            if (previous.olderGeneration !== generation) return previous
            const reader = pagingWindow(previous)
            const merged = mergeMessages(reader.messages, retained)
            // Trim from the old end: the reader is moving forward, so the
            // newly appended rows are the ones that must survive — unless the
            // reader is anchored in the rows that would go, in which case keep
            // the window longer rather than moving them.
            const preserveMessageId = options.resolvePreserveMessageId?.() ?? null
            const anchorIndex = preserveMessageId
                ? merged.findIndex((message) => rowMatchesAnchorId(message, preserveMessageId))
                : -1
            const trimLimit = anchorIndex >= 0
                ? Math.max(HISTORY_WINDOW_SIZE, merged.length - anchorIndex)
                : HISTORY_WINDOW_SIZE
            const { kept } = trimPreservingQueued(merged, trimLimit, 'append')
            added = kept.length - reader.messages.length
            // Advance from the page's own boundary rather than the merged
            // window: an SSE row appended at the live head would otherwise
            // look like we had caught up, skipping everything in between.
            const contextNewest = forward ?? derivePosition(retained, 'newest') ?? after
            const oldest = derivePosition(kept, 'oldest')
            // The session can grow after the context was loaded, so trust the
            // head this response reports over the one recorded back then. A
            // page that says there is more is never "caught up", whatever an
            // older head would imply.
            const responseHead = pagePosition(
                response.page.snapshotHeadAt,
                response.page.snapshotHeadSeq
            )
            const recordedHead = readPosition(
                previous.newestPositionAt,
                previous.newestPositionSeq
            )
            const head = responseHead && recordedHead
                ? (comparePosition(responseHead, recordedHead) > 0 ? responseHead : recordedHead)
                : responseHead ?? recordedHead
            const caughtUp = !response.page.hasMore
            return applyReadingPage(previous, buildState(reader, {
                messages: kept,
                isLoadingMore: false,
                // Trimming the old end means older paging is live again even if
                // the context page had already reached the start.
                hasMore: reader.hasMore || kept.length < merged.length,
                oldestPositionAt: oldest?.at ?? reader.oldestPositionAt,
                oldestPositionSeq: oldest?.seq ?? reader.oldestPositionSeq,
                contextNewestAt: contextNewest?.at ?? previous.contextNewestAt,
                contextNewestSeq: contextNewest?.seq ?? previous.contextNewestSeq,
                // Keep the freshest head so later comparisons do not regress.
                ...(head ? { newestPositionAt: head.at, newestPositionSeq: head.seq } : {}),
                hasMoreNewer: !caughtUp,
                historyVersion: previous.historyVersion + 1,
                warning: null,
                pageLoadError: null
            }))
        }, true)

        const settled = getTimelineView(sessionId)
        return settled.hasMoreNewer
            ? { kind: 'loaded', added }
            : { kind: 'caught-up', added }
    } catch (error) {
        if (getState(sessionId).olderGeneration !== generation) {
            return { kind: 'stopped', reason: 'invalidated' }
        }
        updateState(sessionId, (previous) => {
            if (previous.olderGeneration !== generation) return previous
            return buildState(previous, {
                isLoadingMore: false,
                warning: error instanceof Error ? error.message : 'Failed to load newer messages',
                pageLoadError: { kind: 'newer' }
            })
        }, true)
        return { kind: 'stopped', reason: 'failed' }
    } finally {
        releaseWarmup()
        if (pageLoadRequests.get(sessionId) === cut) {
            pageLoadRequests.delete(sessionId)
        }
    }
}

export function cancelOlderMessageLoad(sessionId: string): void {
    updateState(sessionId, (previous) => {
        if (!previous.isLoadingMore) {
            return previous
        }
        return buildState(previous, {
            olderGeneration: previous.olderGeneration + 1,
            isLoadingMore: false,
            warning: null,
            pageLoadError: null
        })
    }, true)
    // The reader stopped waiting: the page's generation is spent, and its request is cut with it.
    cutPageLoadRequest(sessionId)
}

export function setMessageViewMode(sessionId: string, mode: MessageViewMode): void {
    if (mode === 'tail') {
        messageWindowTargetLocks.delete(sessionId)
    }
    updateState(sessionId, (previous) => {
        if (previous.viewMode === mode) {
            return previous
        }
        if (mode === 'history') {
            return buildState(previous, { viewMode: 'history', readingStartId: visibleStart(previous) })
        }
        return enterTailMode(previous)
    }, true)
}

/** The id of the text stream a row belongs to when that row is the stream's settled line, not one of its live snapshots. */
export function settledTextStreamId(message: DecryptedMessage): string | null {
    return getTextLiveStreamId(message.content) === null ? getTextStreamId(message.content) : null
}

/** The same for a reasoning stream. */
export function settledReasoningStreamId(message: DecryptedMessage): string | null {
    return getLiveReasoningStreamId(message.content) === null ? getReasoningStreamId(message.content) : null
}

/**
 * Whether the window already holds the settled line of a live snapshot's
 * stream. The hub sweeps a stream's live snapshots once its line lands
 * (`addMessageSweepingLiveSnapshots`), but the event stream's replay still
 * carries the snapshot it wrote just before. Applied after the line reached
 * the window — a resumed stream replays after the open's reconcile — the
 * snapshot would stand in the window as a row the hub no longer has, until a
 * reconcile under a moved-on epoch dropped it. While a stream is still
 * streaming (its snapshots held, its line not yet) nothing is held back.
 */
export function settledStreamHeld(messages: ReadonlyArray<DecryptedMessage>, snapshot: DecryptedMessage): boolean {
    const textStream = getTextLiveStreamId(snapshot.content)
    if (textStream !== null) {
        return messages.some((message) => settledTextStreamId(message) === textStream)
    }
    const reasoningStream = getLiveReasoningStreamId(snapshot.content)
    if (reasoningStream !== null) {
        return messages.some((message) => settledReasoningStreamId(message) === reasoningStream)
    }
    return false
}

export function streamMapKey(sessionId: string, streamId: string): string {
    return `${sessionId}:${streamId}`
}

export function clearSessionActiveStreams(sessionId: string): void {
    const prefix = `${sessionId}:`
    for (const key of [...activeStreams.keys()]) {
        if (key.startsWith(prefix)) {
            activeStreams.delete(key)
        }
    }
    for (const key of [...settledStreamSeqs.keys()]) {
        if (key.startsWith(prefix)) settledStreamSeqs.delete(key)
    }
}

export function settledStreamKey(sessionId: string, kind: string, streamId: string): string {
    return `${sessionId}:${kind}:${streamId}`
}

/** A new stream reusing a settled id must stay on its own row until it settles. */
export function liveRowIdForReusedStream(sessionId: string, kind: string, streamId: string, seq: number): string | undefined {
    const previous = settledStreamSeqs.get(settledStreamKey(sessionId, kind, streamId))
    if (previous !== undefined && seq > previous) {
        return `live-stream:${streamId}#live-${seq}`
    }
    return undefined
}

export function rekeySettledStreamRow(sessionId: string, streamId: string, settledSeq: number): void {
    const oldRowId = `live-stream:${streamId}`
    updateState(sessionId, (previous) => {
        const index = previous.messages.findIndex((msg) => msg.id === oldRowId)
        if (index === -1) return previous
        const old = previous.messages[index]
        if (!old) return previous
        const oldStreamId = `${streamId}#${settledSeq}`
        const messages = previous.messages.slice()
        let next: DecryptedMessage = { ...old, id: `live-stream:${oldStreamId}` }
        const content = old.content as unknown
        if (content && typeof content === 'object') {
            const outer = content as Record<string, unknown>
            const inner = outer.content
            if (inner && typeof inner === 'object') {
                const innerCopy: Record<string, unknown> = { ...(inner as Record<string, unknown>) }
                const data = innerCopy.data
                if (data && typeof data === 'object') {
                    innerCopy.data = { ...(data as Record<string, unknown>), id: oldStreamId }
                }
                next = { ...next, content: { ...outer, content: innerCopy } as DecryptedMessage['content'] }
            }
        }
        messages[index] = next
        return buildState(previous, { messages, tailRevision: previous.tailRevision + 1 })
    })
}

export function removeLiveStreamRow(sessionId: string, rowId: string): void {
    updateState(sessionId, (previous) => {
        const index = previous.messages.findIndex((msg) => msg.id === rowId)
        if (index === -1) return previous
        return buildState(previous, {
            messages: previous.messages.slice(0, index).concat(previous.messages.slice(index + 1)),
            tailRevision: previous.tailRevision + 1
        })
    })
}

export function buildLiveStreamMessage(entry: ActiveDeltaStream): DecryptedMessage {
    // A temporary row for a reused stream id carries the same distinct id in
    // its content, so snapshot dedupe (`dropSupersededSnapshots`) keeps the
    // earlier settled block alongside it.
    const contentId = entry.rowId?.startsWith('live-stream:')
        ? entry.rowId.slice('live-stream:'.length)
        : entry.streamId
    const data = entry.kind === 'text'
        ? {
            type: 'message' as const,
            id: contentId,
            message: entry.text,
            streamSnapshot: true as const,
            live: true as const
        }
        : {
            type: 'reasoning' as const,
            id: contentId,
            message: entry.text,
            live: true as const
        }

    return {
        id: entry.rowId ?? `live-stream:${entry.streamId}`,
        seq: null,
        localId: null,
        createdAt: entry.createdAt,
        content: {
            role: 'agent',
            content: {
                type: AGENT_MESSAGE_PAYLOAD_TYPE,
                data
            },
            meta: {
                sentFrom: 'cli'
            }
        }
    }
}

export function upsertLiveStreamMessageInPlace(sessionId: string, entry: ActiveDeltaStream): void {
    const liveMessage = buildLiveStreamMessage(entry)
    updateState(sessionId, (previous) => {
        if (settledStreamHeld(previous.messages, liveMessage)) {
            activeStreams.delete(streamMapKey(sessionId, entry.streamId))
            return previous
        }
        const index = previous.messages.findIndex((msg) => msg.id === liveMessage.id)
        if (index !== -1) {
            const messages = previous.messages.slice()
            messages[index] = liveMessage
            return buildState(previous, {
                messages,
                tailRevision: previous.tailRevision + 1
            })
        }
        return mergeIntoWindow(previous, [liveMessage], {
            advanceTailRevision: true
        })
    })
}

export function applyStreamBaseline(sessionId: string, event: StreamBaselineEvent): void {
    const entry: ActiveDeltaStream = {
        streamId: event.streamId,
        kind: event.kind,
        seq: event.seq,
        text: event.text,
        createdAt: event.createdAt ?? Date.now(),
        rowId: liveRowIdForReusedStream(sessionId, event.kind, event.streamId, event.seq)
    }
    activeStreams.set(streamMapKey(sessionId, event.streamId), entry)
    upsertLiveStreamMessageInPlace(sessionId, entry)
}

export function applyStreamDelta(
    sessionId: string,
    event: StreamDeltaEvent,
    api?: ApiClient | null
): StreamDeltaOutcome {
    const key = streamMapKey(sessionId, event.streamId)
    const state = getState(sessionId)
    const reusedRowId = liveRowIdForReusedStream(sessionId, event.kind, event.streamId, event.seq)
    const probeMessage = buildLiveStreamMessage({
        streamId: event.streamId,
        kind: event.kind,
        seq: event.seq,
        text: '',
        createdAt: event.createdAt ?? Date.now(),
        rowId: reusedRowId
    })
    if (settledStreamHeld(state.messages, probeMessage)) {
        activeStreams.delete(key)
        return 'ignored'
    }

    const triggerGapHeal = (): StreamDeltaOutcome => {
        activeStreams.delete(key)
        const effectiveApi = api ?? lastApiBySession.get(sessionId) ?? tailSyncControllers.get(sessionId)?.api ?? null
        if (effectiveApi) {
            void syncTailMessages(effectiveApi, sessionId)
        }
        return 'gap'
    }

    const existing = activeStreams.get(key)
    if (!existing) {
        if (event.offset !== 0) {
            return triggerGapHeal()
        }
        const created: ActiveDeltaStream = {
            streamId: event.streamId,
            kind: event.kind,
            seq: event.seq,
            text: event.delta,
            createdAt: event.createdAt ?? Date.now(),
            rowId: reusedRowId
        }
        activeStreams.set(key, created)
        upsertLiveStreamMessageInPlace(sessionId, created)
        return 'applied'
    }

    if (existing.kind !== event.kind) {
        return triggerGapHeal()
    }

    if (event.offset === existing.text.length) {
        existing.text += event.delta
        existing.seq = event.seq
        upsertLiveStreamMessageInPlace(sessionId, existing)
        return 'applied'
    }

    // Duplicate/replayed chunk already present in buffer: idempotent no-op.
    if (
        event.offset < existing.text.length
        && event.offset + event.delta.length <= existing.text.length
        && existing.text.slice(event.offset, event.offset + event.delta.length) === event.delta
    ) {
        return 'ignored'
    }

    // Non-contiguous offset jump or divergent overlap: self-heal via normal tail sync.
    return triggerGapHeal()
}

export function applyStreamEnd(
    sessionId: string,
    event: StreamEndEvent,
    api?: ApiClient | null
): void {
    const key = streamMapKey(sessionId, event.streamId)
    const existing = activeStreams.get(key)
    activeStreams.delete(key)
    const seqKey = settledStreamKey(sessionId, event.kind, event.streamId)
    const previousSettled = settledStreamSeqs.get(seqKey)
    const settledSeq = event.seq ?? existing?.seq ?? 0
    if (previousSettled !== undefined && settledSeq > previousSettled) {
        // A new block reused the id: the earlier block takes the transcript's
        // `streamId#seq` identity (and its content id) before the new bare row
        // is written, so neither overwrites the other.
        rekeySettledStreamRow(sessionId, event.streamId, previousSettled)
    }
    if (settledSeq > 0) settledStreamSeqs.set(seqKey, settledSeq)
    if (existing?.rowId) removeLiveStreamRow(sessionId, existing.rowId)
    if (event.finalText !== undefined) {
        const finalEntry: ActiveDeltaStream = {
            streamId: event.streamId,
            kind: event.kind,
            seq: existing?.seq ?? 0,
            text: event.finalText,
            createdAt: existing?.createdAt ?? Date.now()
        }
        upsertLiveStreamMessageInPlace(sessionId, finalEntry)
    }
    if (event.reason === 'overflow') {
        const effectiveApi = api ?? lastApiBySession.get(sessionId) ?? tailSyncControllers.get(sessionId)?.api ?? null
        if (effectiveApi) {
            void syncTailMessages(effectiveApi, sessionId)
        }
    }
}

export function loadFullMessage(
    api: ApiClient,
    sessionId: string,
    messageId: string
): Promise<DecryptedMessage | null> {
    if (!sessionId || !messageId) {
        return Promise.resolve(null)
    }
    const existing = getTimelineView(sessionId).messages.find((message) => message.id === messageId)
    if (existing && !existing.truncatedContent) {
        return Promise.resolve(existing)
    }

    const key = `${sessionId}:${messageId}`
    const inFlight = inFlightFullMessages.get(key)
    if (inFlight) {
        return inFlight
    }

    const generation = scopeGeneration
    const request = api.getMessage(sessionId, messageId)
        .then(({ message }) => {
            if (generation !== scopeGeneration || inFlightFullMessages.get(key) !== request) return null
            updateState(sessionId, (previous) => {
                const rows = previous.pinned?.rows ?? previous.messages
                const index = rows.findIndex((row) => row.id === messageId)
                if (index === -1) {
                    return previous
                }
                const current = rows[index]!
                if (existing && current !== existing) return previous
                const nextRow: DecryptedMessage = {
                    ...message,
                    ...(current.status && message.status === undefined ? { status: current.status } : {}),
                    ...(current.steered && !message.steered ? { steered: true } : {})
                }
                delete nextRow.truncatedContent
                const messages = rows.slice()
                messages[index] = nextRow
                return previous.pinned
                    ? buildState(previous, { pinned: { ...previous.pinned, rows: messages } })
                    : buildState(previous, { messages })
            }, true)
            return message
        })
        .finally(() => {
            if (inFlightFullMessages.get(key) === request) {
                inFlightFullMessages.delete(key)
            }
        })

    inFlightFullMessages.set(key, request)
    return request
}

export function ingestIncomingMessages(sessionId: string, incoming: DecryptedMessage[]): void {
    if (incoming.length === 0) return
    for (const message of incoming) {
        const settledText = settledTextStreamId(message)
        if (settledText !== null) {
            activeStreams.delete(streamMapKey(sessionId, settledText))
        }
        const settledReasoning = settledReasoningStreamId(message)
        if (settledReasoning !== null) {
            activeStreams.delete(streamMapKey(sessionId, settledReasoning))
        }
    }
    updateState(sessionId, (previous) => {
        const retained = incoming.filter((message) => !settledStreamHeld(previous.messages, message))
        if (retained.length === 0) return previous
        // Keep observed progress for the shared protocol. getTimelineView gates
        // display receipts; only a paged read can advance verifiedThrough.
        // An in-place edit can address the pinned interval, even when its row
        // is no longer reachable from the live tail. Do not re-insert a
        // distant row into the tail's pagination interval.
        let tail = retained
        if (previous.pinned) {
            const edits = retained.filter(row => previous.pinned!.rows.some(held => held.id === row.id))
            if (edits.length) {
                const rows = mergeMessages(previous.pinned.rows, edits)
                previous = buildState(previous, { pinned: { ...previous.pinned, rows } })
                tail = retained.filter(row => !edits.includes(row) || previous.messages.some(held => held.id === row.id))
            }
        }
        const merged = mergeIntoWindow(previous, tail, { advanceTailRevision: true })
        if (merged.epoch === null || merged.requiresLatestReset) return merged
        const observed = maxPosition(derivePosition(retained, 'newest'), getObservedHead(merged))
        return buildState(merged, {
            readThroughRevision: merged.readThroughRevision === undefined ? undefined
                : Math.max(merged.readThroughRevision, ...retained.map(message => message.contentRevision ?? 0)),
            newestPositionAt: observed?.at ?? null,
            newestPositionSeq: observed?.seq ?? null
        })
    })
}

export function getMessageWindowState(sessionId: string): MessageWindowState {
    return getState(sessionId)
}

/**
 * The epoch to ask the reconcile's fingerprint list for when this session is
 * tapped, or null when the list would not pay: the window has no cursor or
 * epoch yet (a cold open), is waiting for an authoritative replacement, or
 * holds fewer fingerprinted rows than make the list cheaper than the page.
 */
export function getReconcileManifestEpoch(sessionId: string): number | null {
    const state = getState(sessionId)
    if (state.epoch === null || state.requiresLatestReset || state.verifiedThrough === null) return null
    let labelled = 0
    for (const message of state.messages) {
        if (message.rowHash !== undefined) labelled += 1
    }
    return labelled >= RECONCILE_MIN_LABELLED_ROWS ? state.epoch : null
}

/**
 * Whether an open's own reconcile has not left the window current: nothing was
 * ever read into it, a replacement or a recovery is still pending and nothing
 * is running it, or the last sync warned. The session's event stream asks for
 * a recovery on its first connection only then; otherwise the open's first
 * sync has done it, or is doing it.
 */
export function windowNeedsReconcile(sessionId: string): boolean {
    const state = getState(sessionId)
    if (state.warning !== null || state.requiresLatestReset) return true
    if (state.isSyncingTail) {
        // A cold window's first page is still out: joining that sync is all a
        // recovery could do. A cached window's first page arms its own
        // reconcile when it lands.
        return state.epoch === null
    }
    const head = getObservedHead(state)
    return state.epoch === null || state.pendingGapRecovery
        || (head !== null && (!state.verifiedThrough || comparePosition(head, state.verifiedThrough) > 0))
}

export type MessageWindowInventoryWindow = {
    messageCount: number
    approxBytes: number
    persisted: boolean
    active: boolean
}

export type MessageWindowInventory = {
    sessionsHeld: number
    storageUsedBytes: number
    windows: MessageWindowInventoryWindow[]
}

/** Snapshot of the message-window cache for the client_window_inventory
 * telemetry event (30min + local-midnight cadence). Observation only; never
 * mutates store or storage. `approxBytes` uses the persisted raw.length
 * metric (chars); windows still in memory only are estimated from the same
 * persisted payload shape. `windows` is capped at the schema's 128 entries —
 * truncation drops the least-recently-touched entries last (Map iteration is
 * access-ordered). */
export function collectWindowInventory(): MessageWindowInventory {
    const windows: MessageWindowInventoryWindow[] = []
    const inventoryIds = new Set<string>(readLru())
    let storageUsedBytes = 0
    for (const sessionId of idbPersistedBytes.keys()) {
        inventoryIds.add(sessionId)
    }
    for (const sessionId of states.keys()) {
        inventoryIds.add(sessionId)
    }
    for (const sessionId of inventoryIds) {
        try {
            const idbBytes = idbPersistedBytes.get(sessionId)
            if (idbBytes !== undefined) {
                storageUsedBytes += idbBytes
                continue
            }
            const raw = readPersistedRaw(sessionId)
            if (raw) {
                storageUsedBytes += raw.length
            }
        } catch {
            // fail-silent: unreadable storage contributes nothing
        }
    }
    for (const [sessionId, state] of states) {
        try {
            const idbBytes = idbPersistedBytes.get(sessionId)
            const raw = idbBytes === undefined ? readPersistedRaw(sessionId) : null
            const persisted = idbBytes !== undefined || raw !== null
            let approxBytes = idbBytes ?? (raw ? raw.length : 0)
            if (!persisted) {
                try {
                    approxBytes = estimateStructuredBytes(buildPersistedPayload(state))
                } catch {
                    approxBytes = 0
                }
            }
            windows.push({
                messageCount: state.messages.length,
                approxBytes,
                persisted,
                active: (listeners.get(sessionId)?.size ?? 0) > 0
            })
        } catch {
            // fail-silent per window
        }
    }
    return {
        sessionsHeld: states.size,
        storageUsedBytes,
        windows: windows.slice(0, 128)
    }
}

export function subscribeMessageWindow(sessionId: string, listener: () => void): () => void {
    touchSessionAccess(sessionId)
    const subscribers = listeners.get(sessionId) ?? new Set()
    subscribers.add(listener)
    listeners.set(sessionId, subscribers)
    return () => {
        const current = listeners.get(sessionId)
        if (!current) return
        current.delete(listener)
        if (current.size === 0) {
            listeners.delete(sessionId)
            touchSessionAccess(sessionId)
            evictExcessInactiveWindows(sessionId)
        }
    }
}

export function clearMessageWindow(sessionId: string): void {
    messageWindowTargetLocks.delete(sessionId)
    tailSyncControllers.delete(sessionId)
    clearSessionActiveStreams(sessionId)
    clearTailSyncRetry(sessionId)
    cutSpentRequests(sessionId)
    const previous = states.get(sessionId)
    if (!previous) {
        clearPersistedState(sessionId)
        return
    }
    setState(sessionId, {
        ...createState(sessionId),
        syncGeneration: previous.syncGeneration + 1,
        olderGeneration: previous.olderGeneration + 1
    }, true)
    clearPersistedState(sessionId)
}

export function markMessageWindowForLatestReset(sessionId: string, messages: DecryptedMessage[]): void {
    const previous = states.get(sessionId)
    if (!previous) return

    // A rewind/invalidation is authoritative and must refresh even when a
    // historical search target previously paused background tail sync.
    messageWindowTargetLocks.delete(sessionId)
    tailSyncControllers.delete(sessionId)
    clearTailSyncRetry(sessionId)
    cutSpentRequests(sessionId)
    clearPersistedState(sessionId)
    setState(sessionId, buildState(previous, {
        messages,
        epoch: null,
        contextNewestAt: null,
        contextNewestSeq: null,
        hasMoreNewer: false,
        oldestPositionAt: null,
        oldestPositionSeq: null,
        newestPositionAt: null,
        newestPositionSeq: null,
        verifiedThrough: null,
        bufferedHistory: false,
        readingStartId: null,
        requiresLatestReset: true,
        preferLatestOnActivation: false,
        isSyncingTail: true,
        isLoadingMore: false,
        warning: null,
        syncGeneration: previous.syncGeneration + 1,
        olderGeneration: previous.olderGeneration + 1
    }), true)
}

/**
 * Mark the current window stale without exposing an empty transcript while a
 * latest snapshot is fetched. The next tail sync sees `requiresLatestReset`
 * and replaces server rows atomically with the authoritative response.
 */
export function invalidateMessageWindow(sessionId: string): void {
    const previous = states.get(sessionId)
    if (!previous) return

    markMessageWindowForLatestReset(sessionId, previous.messages)
}

/**
 * Apply the known local effect of a successful Rewind before the server
 * snapshot arrives. Rewind removes the boundary message and every later row;
 * retaining the earlier prefix keeps the chat usable and lets the current
 * bottom position clamp directly to the new tail.
 */
export function rewindMessageWindow(sessionId: string, messageLocalId: string): void {
    const previous = states.get(sessionId)
    if (!previous) return

    const applied = appliedRewindLocalIds.get(sessionId) ?? new Set<string>()
    if (applied.has(messageLocalId)) return
    applied.add(messageLocalId)
    appliedRewindLocalIds.set(sessionId, applied)

    const boundaryIndex = previous.messages.findIndex((message) => message.localId === messageLocalId)
    if (boundaryIndex < 0) {
        // The boundary may be outside the current latest window. Without a
        // local boundary, retaining rows could show messages removed by the
        // rewind until the authoritative tail sync completes.
        clearMessageWindow(sessionId)
        return
    }

    const messages = previous.messages.slice(0, boundaryIndex)

    markMessageWindowForLatestReset(sessionId, messages)
}

export function seedMessageWindowFromSession(fromSessionId: string, toSessionId: string): void {
    if (!fromSessionId || !toSessionId || fromSessionId === toSessionId) return
    const source = getState(fromSessionId)
    const target = getState(toSessionId)
    const seeded = buildState(createState(toSessionId), {
        messages: source.messages.map(message => ({ ...message, contentRevision: undefined })),
        hasMore: source.hasMore,
        tailRevision: source.tailRevision,
        oldestPositionAt: source.oldestPositionAt,
        oldestPositionSeq: source.oldestPositionSeq,
        requiresLatestReset: true,
        syncGeneration: target.syncGeneration + 1,
        olderGeneration: target.olderGeneration + 1
    })
    cutSpentRequests(toSessionId)
    tailSyncControllers.delete(toSessionId)
    setState(toSessionId, seeded, true)
}

export function isQueuedReconcileCandidate(message: DecryptedMessage): boolean {
    if (!message.localId || !isQueuedForInvocation(message)) return false
    if (!optimisticMessage(message)) return true
    return message.status === 'queued' || message.status === 'sent'
}

export function getQueuedReconcileCandidateLocalIds(sessionId: string): string[] {
    const localIds = new Set<string>()
    for (const message of getState(sessionId).messages) {
        if (isQueuedReconcileCandidate(message)) {
            localIds.add(message.localId!)
        }
    }
    return [...localIds]
}

export function reconcileQueuedLocalIds(
    sessionId: string,
    candidateLocalIds: string[],
    queuedLocalIds: string[]
): void {
    if (candidateLocalIds.length === 0) return
    const candidates = new Set(candidateLocalIds)
    const queued = new Set(queuedLocalIds)
    updateState(sessionId, (previous) => {
        const messages = previous.messages.filter((message) => {
            if (!message.localId || !candidates.has(message.localId)) return true
            return queued.has(message.localId) || !isQueuedReconcileCandidate(message)
        })
        return messages.length === previous.messages.length
            ? previous
            : buildState(previous, { messages })
    }, true)
}

export function appendOptimisticMessage(sessionId: string, message: DecryptedMessage): void {
    updateState(sessionId, (previous) => {
        return mergeIntoWindow(previous, [message], {
            mode: previous.viewMode === 'history' ? 'prepend' : 'append',
            advanceTailRevision: true
        })
    }, true)
}

export function updateMessageStatus(sessionId: string, localId: string, status: MessageStatus): void {
    if (!localId) return
    updateState(sessionId, (previous) => {
        let changed = false
        const messages = previous.messages.map((message) => {
            if (message.localId !== localId || message.status === status) return message
            changed = true
            return { ...message, status }
        })
        return changed ? buildState(previous, { messages }) : previous
    })
}

export function removeOptimisticMessage(sessionId: string, localId: string): void {
    if (!localId) return
    updateState(sessionId, (previous) => {
        const messages = previous.messages.filter(
            (message) => message.localId !== localId && message.id !== localId
        )
        return messages.length === previous.messages.length
            ? previous
            : buildState(previous, { messages })
    }, true)
}

export function markMessagesIndeterminate(sessionId: string, localIds: string[]): void {
    markUnconfirmedDelivery(sessionId, localIds, false)
}

export function markMessagesDispatching(sessionId: string, localIds: string[]): void {
    markUnconfirmedDelivery(sessionId, localIds, true)
}

export function markUnconfirmedDelivery(sessionId: string, localIds: string[], dispatching: boolean): void {
    if (localIds.length === 0) return
    const idSet = new Set(localIds)
    updateState(sessionId, (previous) => {
        let changed = false
        const messages = previous.messages.map((message) => {
            if (!message.localId || !idSet.has(message.localId) || typeof message.invokedAt === 'number'
                || (message.deliveryState === 'indeterminate' && Boolean(message.deliveryPending) === dispatching)) return message
            changed = true
            const { deliveryPending: _deliveryPending, ...unconfirmed } = message
            return { ...unconfirmed, deliveryState: 'indeterminate' as const, ...(dispatching ? { deliveryPending: true as const } : {}) }
        })
        return changed ? buildState(previous, { messages }) : previous
    }, true)
}

/**
 * What the agent answered about a row (`verify-delivery`). `invoked` goes through `markMessagesConsumed`; the rest become
 * a *settled* state: `held` (still in the process's queue), `absent` (proved never received — a person releases it) and
 * `unknown` (asked, cannot say). Settling is the point: an unsettled row is what shows "check delivery" forever.
 */
export function markMessagesVerified(
    sessionId: string,
    verdicts: ReadonlyArray<{ localId: string; state: 'held' | 'absent' | 'unknown' }>
): void {
    if (verdicts.length === 0) return
    const byId = new Map(verdicts.map((verdict) => [verdict.localId, verdict.state]))
    updateState(sessionId, (previous) => {
        let changed = false
        const messages = previous.messages.map((message) => {
            if (!message.localId || typeof message.invokedAt === 'number') return message
            const state = byId.get(message.localId)
            if (!state) return message
            // `lost` is terminal: a later answer must not reopen a row that may already have run
            // (the hub's own state machine refuses that edge too — 2026-12-21 self-healing audit).
            if (message.deliveryVerdict === 'lost') return message
            changed = true
            const { deliveryPending: _deliveryPending, ...rest } = message
            return state === 'held'
                // The process owns it: a normal queued state, not a fault.
                ? { ...rest, deliveryState: 'indeterminate' as const, deliveryPending: true as const, deliveryVerdict: 'held' as const }
                : { ...rest, deliveryState: 'indeterminate' as const, deliveryVerdict: state }
        })
        return changed ? buildState(previous, { messages }) : previous
    }, true)
}

export function markMessagesRequeued(sessionId: string, localIds: string[]): void {
    if (localIds.length === 0) return
    const idSet = new Set(localIds)
    updateState(sessionId, (previous) => {
        let changed = false
        const messages = previous.messages.map((message) => {
            if (
                !message.localId
                || !idSet.has(message.localId)
                || (message.deliveryState === undefined && message.queueDismissed !== true)
            ) {
                return message
            }
            changed = true
            const {
                deliveryState: _deliveryState,
                deliveryPending: _deliveryPending,
                queueDismissed: _queueDismissed,
                ...requeued
            } = message
            return requeued
        })
        return changed ? buildState(previous, { messages }) : previous
    }, true)
}

export function markMessagesConsumed(
    sessionId: string,
    localIds: string[],
    invokedAt: number,
    steered?: boolean
): void {
    if (localIds.length === 0) return
    const idSet = new Set(localIds)
    updateState(sessionId, (previous) => {
        let changed = false
        const updated = previous.messages.map((message) => {
            // A failed row is this device's own account of a request that failed, and no
            // acknowledgment is for it — unless the hub echoed it: then it is the hub's, and the
            // agent took that row whatever mark this device left on it.
            if (!message.localId || !idSet.has(message.localId) || (message.status === 'failed' && message.id === message.localId)) {
                return message
            }
            const needsStatus = message.status !== 'sent'
            const needsInvokedAt = message.invokedAt === null
            const needsSteered = steered === true && message.steered !== true
            const needsClearDismiss = message.queueDismissed === true || message.deliveryState !== undefined || message.deliveryPending === true
            if (!needsStatus && !needsInvokedAt && !needsSteered && !needsClearDismiss) return message
            changed = true
            const { deliveryState: _deliveryState,
                deliveryPending: _deliveryPending, queueDismissed: _queueDismissed, ...withoutClientHold } = message
            return {
                ...withoutClientHold,
                ...(needsStatus ? { status: 'sent' as MessageStatus } : {}),
                ...(needsInvokedAt ? { invokedAt } : {}),
                ...(needsSteered ? { steered: true } : {})
            }
        })
        if (!changed) return previous
        return buildState(previous, {
            messages: mergeMessages([], updated),
            tailRevision: previous.tailRevision + 1
        })
    })
}

// Conversation caches are what gives room when localStorage is full (see lib/storagePressure): nothing else
// the app keeps there is worth as much and worth as little.
onStoragePressure(giveBackOneWindow)
// A store filled before there was a budget is trimmed as the app starts,
// and legacy v3 localStorage windows migrate smoothly into IndexedDB.
try {
    enforcePersistedWindowBudget()
    scheduleLegacyMigrationOnce()
} catch {
    // fail-silent
}

registerMessageWindowBridge({
    activateMessageWindow,
    applyStreamBaseline,
    applyStreamDelta,
    applyStreamEnd,
    clearMessageWindow,
    collectWindowInventory,
    getMessageWindowEpoch: (sessionId) => getMessageWindowState(sessionId).epoch,
    getReconcileManifestEpoch,
    ingestIncomingMessages,
    loadFullMessage,
    markMessagesConsumed,
    markMessagesDispatching,
    markMessagesIndeterminate,
    markMessagesVerified,
    markMessagesRequeued,
    noteSessionTap,
    observeTimelineStamp,
    recoverWindowAfterGapResume,
    removeOptimisticMessage,
    rewindMessageWindow,
    syncTailMessages,
    windowNeedsReconcile,
})

mwHooks.markMessageWindowForLatestReset = markMessageWindowForLatestReset
