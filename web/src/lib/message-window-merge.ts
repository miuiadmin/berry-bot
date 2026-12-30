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

import { AGENT_RUN_WINDOW_SIZE, mwHooks, HISTORY_WINDOW_SIZE, OLDER_LOAD_WINDOW_SIZE, PAGE_SIZE, VISIBLE_WINDOW_SIZE, coldPaint, cutPageLoadRequest, cutTailSyncRequest, getState, messageWindowTargetLocks, olderPageRows, pageLoadRequests, readPosition, readerRequests, setState, tailSyncRequests } from './message-window-types'
import type { InternalState, MessagePosition, MessageWindowState } from './message-window-types'

export function updateState(
    sessionId: string,
    updater: (previous: InternalState) => InternalState,
    immediate = false
): void {
    const previous = getState(sessionId)
    const next = updater(previous)
    if (next !== previous) {
        setState(sessionId, next, immediate)
    }
}

export function deriveSeqBounds(messages: DecryptedMessage[]): { oldestSeq: number | null; newestSeq: number | null } {
    let oldestSeq: number | null = null
    let newestSeq: number | null = null
    for (const message of messages) {
        if (typeof message.seq !== 'number') continue
        oldestSeq = oldestSeq === null ? message.seq : Math.min(oldestSeq, message.seq)
        newestSeq = newestSeq === null ? message.seq : Math.max(newestSeq, message.seq)
    }
    return { oldestSeq, newestSeq }
}

export function messagePosition(message: DecryptedMessage): MessagePosition | null {
    return typeof message.seq === 'number'
        ? {
            at: message.scheduledAt != null && message.scheduledAt > message.createdAt ? message.scheduledAt : message.createdAt,
            seq: message.seq
        }
        : null
}

export function comparePosition(left: MessagePosition, right: MessagePosition): number {
    return left.at !== right.at ? left.at - right.at : left.seq - right.seq
}

export function derivePosition(
    messages: DecryptedMessage[],
    direction: 'oldest' | 'newest'
): MessagePosition | null {
    let selected: MessagePosition | null = null
    for (const message of messages) {
        const candidate = messagePosition(message)
        if (!candidate) continue
        if (!selected) {
            selected = candidate
            continue
        }
        const comparison = comparePosition(candidate, selected)
        if ((direction === 'oldest' && comparison < 0) || (direction === 'newest' && comparison > 0)) {
            selected = candidate
        }
    }
    return selected
}

// The public wire-compatible newest cursor can run ahead of server coverage.
export function getObservedHead(state: InternalState): MessagePosition | null {
    return readPosition(state.newestPositionAt, state.newestPositionSeq)
}

export function maxPosition(left: MessagePosition | null, right: MessagePosition | null) {
    return left && right ? (comparePosition(left, right) >= 0 ? left : right) : left ?? right
}

export function buildState(
    previous: InternalState,
    updates: Partial<Pick<InternalState,
        | 'readThroughRevision'
        | 'messages'
        | 'hasMore'
        | 'epoch'
        | 'isSyncingTail'
        | 'isLoadingMore'
        | 'warning'
        | 'pageLoadError'
        | 'loadFailed'
        | 'viewMode'
        | 'readingStartId'
        | 'bufferedHistory'
        | 'pinned'
        | 'verifiedThrough'
        | 'oldestPositionAt'
        | 'oldestPositionSeq'
        | 'newestPositionAt'
        | 'newestPositionSeq'
        | 'contextNewestAt'
        | 'contextNewestSeq'
        | 'hasMoreNewer'
        | 'requiresLatestReset'
        | 'preferLatestOnActivation'
        | 'pendingGapRecovery'
        | 'syncGeneration'
        | 'olderGeneration'
        | 'historyVersion'
        | 'tailRevision'
    >>
): InternalState {
    const messages = updates.messages ?? previous.messages
    const bounds = messages === previous.messages ? previous : deriveSeqBounds(messages)
    const releaseReader = previous.pinned && (updates.pinned === null || updates.viewMode === 'tail' || updates.requiresLatestReset
        || (updates.epoch !== undefined && updates.epoch !== previous.epoch))
    const pinned = releaseReader ? null : updates.pinned === undefined ? previous.pinned : updates.pinned
    const moved = pinned !== previous.pinned || (updates.readingStartId !== undefined && updates.readingStartId !== previous.readingStartId)
        || (messages.length > OLDER_LOAD_WINDOW_SIZE && updates.viewMode === 'tail' && previous.viewMode === 'history')
    return {
        ...previous,
        ...updates,
        pinned,
        // An explicit jump to latest or a structural change retires any
        // in-flight read of the detached segment, even if its response wins.
        ...(releaseReader && previous.isLoadingMore
            ? { isLoadingMore: false, olderGeneration: previous.olderGeneration + 1 } : {}),
        messages,
        oldestSeq: bounds.oldestSeq,
        newestSeq: bounds.newestSeq,
        messagesVersion: messages === previous.messages && !moved
            ? previous.messagesVersion
            : previous.messagesVersion + 1
    }
}

export function sliceForTrim<T>(
    items: T[],
    limit: number,
    mode: 'append' | 'prepend'
): { kept: T[]; dropped: T[] } {
    if (items.length <= limit) {
        return { kept: items, dropped: [] }
    }
    if (limit <= 0) {
        return { kept: [], dropped: items }
    }
    return mode === 'prepend'
        ? { kept: items.slice(0, limit), dropped: items.slice(limit) }
        : { kept: items.slice(items.length - limit), dropped: items.slice(0, items.length - limit) }
}

export function isCodexAgentRunMessage(message: DecryptedMessage): boolean {
    const outer = message.content
    if (!outer || typeof outer !== 'object' || (outer as { role?: unknown }).role !== 'agent') {
        return false
    }
    const content = (outer as { content?: unknown }).content
    if (!content || typeof content !== 'object') return false
    const payload = content as { type?: unknown; data?: unknown }
    if (payload.type !== 'codex' || !payload.data || typeof payload.data !== 'object') {
        return false
    }
    const type = (payload.data as { type?: unknown }).type
    return type === 'agent-run-start' || type === 'agent-run-update' || type === 'agent-run-trace'
}

/** Return the stream compaction key for a reasoning or live text snapshot row,
 *  or null for anything else. Reasoning collapses by `getReasoningStreamId`;
 *  live text collapses by `getTextLiveStreamId` (settled text rows are already
 *  swept against live snapshots during `mergeMessages`). */
export function snapshotStreamKey(message: DecryptedMessage): string | null {
    const reasoningStreamId = getReasoningStreamId(message.content)
    if (reasoningStreamId !== null) return `reasoning:${reasoningStreamId}`
    const liveTextStreamId = getTextLiveStreamId(message.content)
    if (liveTextStreamId !== null) return `live-text:${liveTextStreamId}`
    return null
}

/** Collapse reasoning streams and live text streams down to the one snapshot
 *  that still says something.
 *
 *  The CLI re-sends a growing reasoning or live text buffer under a stable
 *  stream id every few hundred milliseconds, and the timeline already folds
 *  those snapshots into a single block by that id. Spending window budget on
 *  rows that render as one block is what pushes the surrounding conversation
 *  out of reach. Messages with no matching stream id are left alone. */
export function dropSupersededSnapshots(messages: DecryptedMessage[]): DecryptedMessage[] {
    const newestByStream = new Map<string, DecryptedMessage>()
    for (const message of messages) {
        const streamKey = snapshotStreamKey(message)
        if (streamKey === null) continue
        const incumbent = newestByStream.get(streamKey)
        if (!incumbent) {
            newestByStream.set(streamKey, message)
            continue
        }
        // Fall back to arrival order when either row predates seq numbering:
        // `messages` is kept in display order, so later still means newer.
        const challengerAt = messagePosition(message)
        const incumbentAt = messagePosition(incumbent)
        const newer = challengerAt && incumbentAt
            ? comparePosition(challengerAt, incumbentAt) >= 0
            : true
        if (newer) newestByStream.set(streamKey, message)
    }
    if (newestByStream.size === 0) return messages

    const survivors = new Set<string>()
    for (const message of newestByStream.values()) survivors.add(message.id)
    return messages.filter((message) =>
        snapshotStreamKey(message) === null || survivors.has(message.id))
}

/** Pick the dropped Agent/Task tool calls that spawned sidechain rows still in
 *  the window. The tracer can only attach sidechain rows to their parent card,
 *  so trimming the parent away hides every row of a long subagent run and can
 *  leave the tail showing a single message. */
export const parentLinks = new WeakMap<DecryptedMessage, { parent?: string; calls: string[] }>()
export function toolLinks(row: DecryptedMessage) {
    const known = parentLinks.get(row)
    if (known) return known
    const normalized = normalizeDecryptedMessage(row)
    const links = {
        parent: normalized?.isSidechain ? normalized.parentToolUseId ?? undefined : undefined,
        calls: normalized?.role === 'agent'
            ? normalized.content.flatMap(part => part.type === 'tool-call' ? [part.id] : []) : []
    }
    parentLinks.set(row, links)
    return links
}

export function findDroppedSubagentParents(
    kept: DecryptedMessage[],
    dropped: DecryptedMessage[]
): DecryptedMessage[] {
    if (dropped.length === 0) return []
    const parentToolUseIds = new Set<string>()
    for (const message of kept) {
        const parent = toolLinks(message).parent
        if (parent) parentToolUseIds.add(parent)
    }
    if (parentToolUseIds.size === 0) return []
    return dropped.filter(row => toolLinks(row).calls.some(id => parentToolUseIds.has(id)))
}

export function trimPreservingQueued(
    incoming: DecryptedMessage[],
    regularLimit: number,
    mode: 'append' | 'prepend'
): { kept: DecryptedMessage[]; dropped: DecryptedMessage[]; oldest: MessagePosition | null } {
    const messages = dropSupersededSnapshots(incoming)
    const queued = messages.filter(isQueuedForInvocation)
    const queuedIds = new Set(queued.map((message) => message.id))
    const nonQueued = messages.filter((message) => !queuedIds.has(message.id))
    const agentRuns = nonQueued.filter(isCodexAgentRunMessage)
    const regular = nonQueued.filter((message) => !isCodexAgentRunMessage(message))
    const regularTrim = sliceForTrim(regular, Math.max(0, regularLimit - queued.length), mode)
    const agentRunTrim = sliceForTrim(agentRuns, AGENT_RUN_WINDOW_SIZE, mode)
    const kept = mergeMessages([...regularTrim.kept, ...agentRunTrim.kept], queued)
    const parents = findDroppedSubagentParents(regularTrim.kept, regularTrim.dropped)
    const parentIds = new Set(parents.map((message) => message.id))
    return {
        kept: parents.length > 0 ? mergeMessages(kept, parents) : kept,
        dropped: [
            ...regularTrim.dropped.filter((message) => !parentIds.has(message.id)),
            ...agentRunTrim.dropped
        ],
        // Pinned parents sit outside the contiguous window; paging older must
        // resume from the window edge, not from them, or the gap is skipped.
        oldest: derivePosition(kept, 'oldest')
    }
}

export function optimisticMessage(message: DecryptedMessage): boolean {
    return Boolean(message.localId && message.id === message.localId)
}

export function shouldRetainWindowMessage(message: DecryptedMessage): boolean {
    return isQueuedForInvocation(message) || normalizeDecryptedMessage(message) !== null
}

export function countNewRenderableMessages(
    previous: InternalState,
    incoming: DecryptedMessage[]
): number {
    const representedIds = new Set(previous.messages.map((message) => message.id))
    const representedLocalIds = new Set(
        previous.messages.flatMap((message) => message.localId ? [message.localId] : [])
    )
    let count = 0
    for (const message of incoming) {
        if (!shouldRetainWindowMessage(message)) continue
        if (representedIds.has(message.id)) continue
        if (message.localId && representedLocalIds.has(message.localId)) continue
        count += 1
        representedIds.add(message.id)
        if (message.localId) representedLocalIds.add(message.localId)
    }
    return count
}

export function isReadingTimeline(state: InternalState): boolean {
    return !state.pinned && (state.viewMode === 'history' || state.bufferedHistory) && state.epoch !== null && !state.requiresLatestReset
        && state.contextNewestAt === null && !messageWindowTargetLocks.has(state.sessionId)
}

// The renderer is a view of the log. Advancing it never certifies a network
// cursor or discards the other end of the log. A search owns its own cursor.
export const readingViews = new WeakMap<InternalState, MessageWindowState>()
export const lastReadingRows = new Map<string, MessageWindowState>()
export function visibleStart(state: InternalState) {
    return state.viewMode === 'tail'
        ? state.messages[state.messages.length - OLDER_LOAD_WINDOW_SIZE]?.id ?? null
        : state.readingStartId
}
export function getTimelineView(sessionId: string): MessageWindowState {
    const state = getState(sessionId)
    const seed = coldPaint.get(sessionId)?.rows
    if (seed && !state.messages.length && state.epoch === null && !messageWindowTargetLocks.has(sessionId)) {
        const cached = readingViews.get(state)
        if (cached?.messages === seed) return cached
        const paint = { ...state, messages: seed, preferLatestOnActivation: true, readThroughRevision: undefined }
        readingViews.set(state, paint)
        return paint
    }
    const head = getObservedHead(state)
    const provisional = head && (!state.verifiedThrough || comparePosition(head, state.verifiedThrough) > 0)
    const paged = isReadingTimeline(state) && state.messages.length > OLDER_LOAD_WINDOW_SIZE
    if (!state.pinned && !paged && !provisional) return state
    const cached = readingViews.get(state)
    if (cached) return cached
    if (state.pinned) {
        const reader = state.pinned
        const extra = state.messages.filter(row => isLocallyHeldRow(row) || isQueuedForInvocation(row))
        const rows = extra.length ? mergeMessages(reader.rows, extra) : reader.rows
        const last = lastReadingRows.get(sessionId)
        const unchanged = last && sameRows(last.messages, rows)
        const view = {
            ...state,
            ...deriveSeqBounds(rows),
            messages: unchanged ? last.messages : rows,
            messagesVersion: unchanged ? last.messagesVersion : state.messagesVersion,
            readThroughRevision: undefined,
            hasMore: reader.hasMore,
            hasMoreNewer: !head || comparePosition(reader.after, head) < 0
        }
        lastReadingRows.set(sessionId, view)
        readingViews.set(state, view)
        return view
    }
    if (!paged) {
        const unverified = { ...state, readThroughRevision: undefined }
        readingViews.set(state, unverified)
        return unverified
    }
    const slice = readingSlice(state.messages, visibleStart(state), OLDER_LOAD_WINDOW_SIZE)
    // Outstanding traffic outside the reading segment must not make React
    // normalize or render 800 unchanged rows again for every token.
    const parents = slice.start ? findDroppedSubagentParents(slice.rows, state.messages.slice(0, slice.start)) : []
    const rows = parents.length ? mergeMessages(slice.rows, parents) : slice.rows
    const last = lastReadingRows.get(sessionId)
    const unchanged = last && sameRows(last.messages, rows)
    const view = {
        ...state,
        messages: unchanged ? last.messages : rows,
        messagesVersion: unchanged ? last.messagesVersion : state.messagesVersion,
        hasMore: slice.start > 0 || state.hasMore,
        hasMoreNewer: slice.end < state.messages.length,
        readThroughRevision: provisional || slice.end < state.messages.length ? undefined : state.readThroughRevision
    }
    lastReadingRows.set(sessionId, view)
    readingViews.set(state, view)
    return view
}

// Byte eviction is not a search, reset or disconnect. Keep the visible
// interval pinned; subsequent HTTP/SSE writes and persistence still target
// the independent tail. An evicted middle is reachable from either edge.
export function boundReadingTimeline(state: InternalState): InternalState {
    if (!isReadingTimeline(state) || fitsTimelineBudget(state.messages, OLDER_LOAD_WINDOW_SIZE)) return state
    const { start, end } = readingSlice(state.messages, visibleStart(state), OLDER_LOAD_WINDOW_SIZE)
    const visible = state.messages.slice(start, end).filter(row => !isQueuedForInvocation(row) && !isLocallyHeldRow(row))
    const oldest = derivePosition(visible, 'oldest')
    const newest = derivePosition(visible, 'newest')
    if (!oldest || !newest) return state
    const detach = end < state.messages.length
    const parents = start ? findDroppedSubagentParents(visible, state.messages.slice(0, start)) : []
    const pinned = detach ? {
        rows: parents.length ? mergeMessages(visible, parents) : visible,
        hasMore: state.hasMore || start > 0,
        before: start ? oldest : readPosition(state.oldestPositionAt, state.oldestPositionSeq),
        after: state.verifiedThrough && comparePosition(newest, state.verifiedThrough) > 0 ? state.verifiedThrough : newest
    } : null
    const { kept, oldest: edge } = trimPreservingQueued(state.messages, detach ? PAGE_SIZE : OLDER_LOAD_WINDOW_SIZE, 'append')
    return buildState(state, {
        messages: kept, pinned, readingStartId: null, hasMore: true,
        oldestPositionAt: edge?.at ?? null, oldestPositionSeq: edge?.seq ?? null
    })
}

// The context pager already knows how to trim the opposite edge and preserve
// an anchor. Give it only the reading segment. Its cursors must never replace
// the independently advancing live checkpoint.
export function pagingWindow(state: InternalState): InternalState {
    const reader = state.pinned
    if (!reader) return state
    return {
        ...state, pinned: null, messages: reader.rows, hasMore: reader.hasMore,
        oldestPositionAt: reader.before?.at ?? null, oldestPositionSeq: reader.before?.seq ?? null,
        contextNewestAt: reader.after.at, contextNewestSeq: reader.after.seq,
        requiresLatestReset: true, hasMoreNewer: true
    }
}

export function applyReadingPage(live: InternalState, page: InternalState): InternalState {
    if (!live.pinned) return page
    return buildState(live, {
        // A forward read may discover a newer head than the last tick. That
        // is a hint to catch up, not an acknowledgement of the intervening gap.
        newestPositionAt: page.newestPositionAt,
        newestPositionSeq: page.newestPositionSeq,
        pinned: {
            rows: page.messages,
            before: readPosition(page.oldestPositionAt, page.oldestPositionSeq),
            after: readPosition(page.contextNewestAt, page.contextNewestSeq) ?? live.pinned.after,
            hasMore: page.hasMore
        },
        isLoadingMore: false, historyVersion: page.historyVersion, pageLoadError: null,
        warning: live.loadFailed ? live.warning : null
    })
}

// Only join on an actual overlapping row inside the verified tail, never
// on consecutive seq numbers or the largest position delivered over SSE.
export function cachedForwardPage(state: InternalState, after: MessagePosition): MessagesResponse | null {
    const through = state.verifiedThrough
    const first = readPosition(state.oldestPositionAt, state.oldestPositionSeq)
    if (!state.pinned || state.epoch === null || !through || !first
        || comparePosition(after, first) < 0 || comparePosition(after, through) >= 0) return null
    const overlap = state.pinned.rows.find(row => {
        const at = messagePosition(row)
        return at && comparePosition(after, at) === 0 && !isLocallyHeldRow(row) && !isQueuedForInvocation(row)
    })
    if (!overlap || !state.messages.some(row => row.id === overlap.id)) return null
    const messages = state.messages.filter(row => {
        const at = messagePosition(row)
        return at && !isLocallyHeldRow(row) && !isQueuedForInvocation(row)
            && comparePosition(after, at) < 0 && comparePosition(at, through) <= 0
    })
    return {
        messages,
        page: {
            epoch: state.epoch, direction: 'after', reset: false, limit: PAGE_SIZE, hasMore: false,
            nextBeforeAt: null, nextBeforeSeq: null, nextAfterAt: through.at, nextAfterSeq: through.seq,
            snapshotHeadAt: through.at, snapshotHeadSeq: through.seq
        }
    }
}

export function mergeIntoWindow(
    previous: InternalState,
    incoming: DecryptedMessage[],
    options: {
        mode?: 'append' | 'prepend'
        regularLimit?: number
        advanceTailRevision?: boolean
    } = {}
): InternalState {
    const retainedIncoming = incoming.filter(shouldRetainWindowMessage)
    if (retainedIncoming.length === 0) {
        return previous
    }
    // Store retention and DOM projection are separate. Only a connected,
    // server-backed history (not a search window) can retain both directions.
    if (isReadingTimeline(previous)) {
        const messages = dropSupersededSnapshots(mergeMessages(previous.messages, retainedIncoming))
        return buildState(previous, {
            messages: sameRows(messages, previous.messages) ? previous.messages : messages,
            ...(options.advanceTailRevision ? { tailRevision: previous.tailRevision + 1 } : {})
        })
    }
    const mode = previous.pinned ? 'append' : options.mode ?? (previous.viewMode === 'history' ? 'prepend' : 'append')
    const regularLimit = previous.pinned ? PAGE_SIZE : options.regularLimit
        ?? (previous.viewMode === 'history'
            ? Math.max(HISTORY_WINDOW_SIZE, Math.min(previous.messages.length, OLDER_LOAD_WINDOW_SIZE))
            : VISIBLE_WINDOW_SIZE)
    const merged = mergeMessages(previous.messages, retainedIncoming)
    const { kept, dropped, oldest: oldestKept } = trimPreservingQueued(merged, regularLimit, mode)
    let next = buildState(previous, {
        messages: kept,
        ...(options.advanceTailRevision
            ? { tailRevision: previous.tailRevision + 1 }
            : {})
    })
    if (dropped.length === 0) {
        return next
    }
    if (mode === 'append') {
        return buildState(next, {
            hasMore: true,
            oldestPositionAt: oldestKept?.at ?? next.oldestPositionAt,
            oldestPositionSeq: oldestKept?.seq ?? next.oldestPositionSeq
        })
    }
    const forwardCursor = readPosition(previous.contextNewestAt, previous.contextNewestSeq)
    // A hit already inside the rendered window skips loadMessageContext, so it
    // has no cursor yet. Once older paging trims newer rows off such a
    // search-locked window those messages become unreachable, so seed the
    // cursor here from what is retained.
    const searchLocked = messageWindowTargetLocks.has(previous.sessionId)
    if (forwardCursor || searchLocked) {
        // A context window deliberately keeps the authoritative session head
        // in newestPosition*. Replacing it with the retained boundary (as the
        // ordinary tail case does below) would make forward reading believe it
        // had caught up with itself. Clamp the forward cursor instead, so any
        // caller that trims from the newest end — older pages and live SSE
        // alike — stays consistent.
        const contiguousNewest = derivePosition(
            kept.filter((message) => (
                !isQueuedForInvocation(message) && !optimisticMessage(message)
            )),
            'newest'
        )
        const clamped = !forwardCursor
            ? contiguousNewest
            : contiguousNewest && comparePosition(contiguousNewest, forwardCursor) < 0
                ? contiguousNewest
                : forwardCursor
        const head = readPosition(previous.newestPositionAt, previous.newestPositionSeq)
        return buildState(next, {
            requiresLatestReset: true,
            contextNewestAt: clamped?.at ?? previous.contextNewestAt,
            contextNewestSeq: clamped?.seq ?? previous.contextNewestSeq,
            hasMoreNewer: clamped !== null
                && head !== null
                && comparePosition(clamped, head) < 0
        })
    }
    const newest = derivePosition(kept, 'newest')
    next = buildState(next, {
        requiresLatestReset: true,
        newestPositionAt: newest?.at ?? null,
        newestPositionSeq: newest?.seq ?? null
    })
    return next
}

export function pagePosition(at: number | null, seq: number | null): MessagePosition | null {
    return at !== null && seq !== null ? { at, seq } : null
}

/** The same row objects in the same order. */
export function sameRows(left: DecryptedMessage[], right: DecryptedMessage[]): boolean {
    return left.length === right.length && left.every((message, index) => message === right[index])
}

export function applyLatestResponse(
    previous: InternalState,
    response: MessagesResponse,
    options: {
        replaceServerRows: boolean
        // Hitting the network catch-up cap is not a structural reset.
        tailOnly?: boolean
        requestBaseline: Map<string, DecryptedMessage>
        trimLimit?: number
    }
): InternalState {
    const dismissedIds = new Set(
        previous.messages
            .filter((message) => message.queueDismissed)
            .map((message) => message.id)
    )
    const retainedResponseMessages = response.messages
        .filter(shouldRetainWindowMessage)
        .map((message) => (
            dismissedIds.has(message.id)
            && message.invokedAt === null
            && message.deliveryState === 'indeterminate'
                ? { ...message, queueDismissed: true }
                : message
        ))
    // A before-page that landed during a reset belongs to the former epoch,
    // not to the set of concurrent live rows we keep over a latest refresh.
    const isConcurrent = (message: DecryptedMessage) => !olderPageRows.has(message)
        && options.requestBaseline.get(message.id) !== message
    const concurrentServerRows = previous.messages.filter(message => !optimisticMessage(message) && isConcurrent(message))
    const preserved = options.replaceServerRows
        ? previous.messages.filter((message) => (
            optimisticMessage(message)
            || isConcurrent(message)
        ))
        : previous.messages
    const authoritative = mergeMessages(preserved, retainedResponseMessages)
    const incoming = mergeMessages(authoritative, concurrentServerRows)
    const preserveReading = !options.replaceServerRows && isReadingTimeline(previous)
    const { kept, dropped, oldest: oldestKept } = preserveReading
        ? { kept: dropSupersededSnapshots(incoming), dropped: [], oldest: null }
        : trimPreservingQueued(incoming, options.trimLimit ?? VISIBLE_WINDOW_SIZE, 'append')
    // A page that left every row as it was — a reconcile whose rows all match
    // the window — keeps the list it had, identity included: the thread renders
    // a new list from scratch, and there is nothing new to show.
    const messages = sameRows(kept, previous.messages) ? previous.messages : kept
    const snapshotHead = pagePosition(response.page.snapshotHeadAt, response.page.snapshotHeadSeq)
        ?? derivePosition(response.messages, 'newest')
    // A row streamed while this request was in flight is visible, not proof
    // the server page included every row up to it.
    const newest = maxPosition(snapshotHead, derivePosition(kept, 'newest'))
    const responseOldest = pagePosition(response.page.nextBeforeAt, response.page.nextBeforeSeq)
    const previousOldest = readPosition(previous.oldestPositionAt, previous.oldestPositionSeq)
    const oldest = dropped.length > 0
        ? oldestKept
        : options.replaceServerRows
            ? responseOldest
            // An upsert keeps rows older than the response page, so the
            // older-paging cursor must stay on whichever side is older
            // instead of jumping to the response page's own bound.
            : (responseOldest && previousOldest
                ? (comparePosition(responseOldest, previousOldest) <= 0 ? responseOldest : previousOldest)
                : responseOldest ?? previousOldest)
    const keepReader = options.tailOnly && previous.pinned && !response.page.reset && previous.epoch === response.page.epoch
    const replaceReader = options.replaceServerRows && !keepReader
    return buildState(previous, {
        messages,
        readThroughRevision: Math.max(previous.readThroughRevision ?? 0, response.page.readThroughRevision ?? 0,
            ...messages.map(message => message.contentRevision ?? 0)),
        hasMore: response.page.hasMore || (!options.replaceServerRows && previous.hasMore) || dropped.length > 0,
        epoch: response.page.epoch,
        verifiedThrough: snapshotHead,
        oldestPositionAt: oldest?.at ?? null,
        oldestPositionSeq: oldest?.seq ?? null,
        newestPositionAt: newest?.at ?? null,
        newestPositionSeq: newest?.seq ?? null,
        tailRevision: previous.tailRevision + 1,
        requiresLatestReset: false,
        // An authoritative latest window replaces the context entirely.
        ...(replaceReader
            ? { contextNewestAt: null, contextNewestSeq: null, hasMoreNewer: false, readingStartId: null, bufferedHistory: false, pinned: null }
            : {}),
        isLoadingMore: replaceReader ? false : previous.isLoadingMore,
        olderGeneration: replaceReader
            ? previous.olderGeneration + 1
            : previous.olderGeneration,
        warning: null
    })
}

/**
 * A row the client owns rather than the server's page: not yet sent, waiting to be sent, or in a delivery state only the client can settle.
 *
 * v-chain-cache fix: a queued row the hub has acknowledged (its own id, `id !== localId`) is the server's to
 * list or not — every latest page carries the hub's uninvoked rows out-of-band — so it is not held back here.
 * Only the client's own optimistic copy (id === localId) is.
 */
export function isLocallyHeldRow(message: DecryptedMessage): boolean {
    return optimisticMessage(message)
        || message.status === 'sending'
        || message.status === 'failed'
        || message.deliveryPending === true
        || message.deliveryState === 'indeterminate'
        || message.queueDismissed === true
}

/**
 * An open found the session's epoch moved on since the window read its rows,
 * so rows may have changed in place or been removed. The newest page is in
 * hand; check the window against it row by row instead of replacing the
 * window with the first page's twenty rows:
 *
 *  - a page row the window lacks, or holds with another fingerprint, is taken
 *    from the page (the upsert below does that by id);
 *  - a window row inside the page's range that the page no longer lists is
 *    dropped, unless the client owns it or it changed while the page was in
 *    flight. The range is the page's own — at or after its oldest row — unless
 *    the page is the whole session (nothing older than it exists): then every
 *    row is in range;
 *  - rows older than a page that has older rows beyond it are left alone.
 *
 * The page comes in one of two shapes. The labelled page itself: its rows are
 * what is listed and what is taken. Or, from the transport (ApiClient.
 * getReconcilePage), the page's fingerprint list (`page.rowHashes`, every row
 * the page holds) with `messages` narrowed to the rows that differed — the
 * rows the window lacks or holds with another fingerprint are taken already,
 * the listed rows the window holds unchanged are not served, and the list is
 * what tells a row the window holds inside the range that the page no longer
 * has. Either way the page's metadata is the whole page's.
 *
 * More differing rows than a reconcile ever lists — a rewind, say — is not a
 * patch: the answer is null and the caller replaces the window with the page
 * as before. So is a page without a cursor (nothing to range by).
 */
export function reconcileWindowWithPage(
    previous: InternalState,
    response: MessagesResponse,
    requestBaseline: Map<string, DecryptedMessage>,
    trimLimit: number
): InternalState | null {
    const pageOldest = pagePosition(response.page.nextBeforeAt, response.page.nextBeforeSeq)
    if (!pageOldest) return null
    const wholeSession = response.page.hasMore !== true
    const listed = new Set<string>()
    let take = 0
    if (response.page.rowHashes !== undefined) {
        for (const { id } of response.page.rowHashes) listed.add(id)
        // Bounded by the transport (RECONCILE_MAX_IDS).
        take = response.messages.length
    } else {
        const held = new Map(previous.messages.map((message) => [message.id, message]))
        for (const message of response.messages) {
            listed.add(message.id)
            if (held.get(message.id)?.rowHash !== message.rowHash) take += 1
        }
    }
    const dropped = new Set<string>()
    for (const message of previous.messages) {
        if (listed.has(message.id) || isLocallyHeldRow(message) || requestBaseline.get(message.id) !== message) continue
        const position = messagePosition(message)
        if (position && (wholeSession || comparePosition(position, pageOldest) >= 0)) dropped.add(message.id)
    }
    if (take > RECONCILE_MAX_IDS || dropped.size > RECONCILE_MAX_IDS) return null
    const retained = dropped.size === 0 ? previous : { ...previous, messages: previous.messages.filter((message) => !dropped.has(message.id)) }
    const next = applyLatestResponse(retained, response, { replaceServerRows: false, requestBaseline, trimLimit })
    if (!wholeSession) return next
    // Nothing is older than a page that is the whole session, so the window's older paging ends with it too.
    return buildState(next, {
        hasMore: false,
        oldestPositionAt: pageOldest.at,
        oldestPositionSeq: pageOldest.seq
    })
}

/** What the reconcile step is to do with the newest page it asked for: apply it, or — when it came as a list the window has too many rows inside its range to drop — ask for the page itself. */
export type ReconcileOutcome = InternalState | 'page'

/**
 * The reconcile's newest page, applied to the window. The transport hint
 * (`markReconcilePage`) may have had the transport answer with the page's
 * fingerprint list and the rows that differ; `firstPageFoundEpochMoved` is
 * the open's first page having found the session's epoch moved on.
 *
 *  - a reset verdict is authoritative: it replaces the window;
 *  - a list read under another epoch than the window's rows were is that
 *    page's range as the hub holds it now: the window is checked against it
 *    (`reconcileWindowWithPage`); when too many of its rows inside the range
 *    are no longer listed to drop, the answer is 'page' and the caller asks
 *    for the page itself, which replaces the window as before;
 *  - a page, after a first page that found the epoch moved: checked by id;
 *    too different, and it replaces the window;
 *  - any other page is upserted, or replaces the window when its epoch is not
 *    the window's.
 */
export function applyReconcileResponse(
    previous: InternalState,
    response: MessagesResponse,
    requestBaseline: Map<string, DecryptedMessage>,
    trimLimit: number,
    firstPageFoundEpochMoved: boolean
): ReconcileOutcome {
    if (!response.page.reset && response.page.rowHashes !== undefined && response.page.epoch !== previous.epoch) {
        return reconcileWindowWithPage(previous, response, requestBaseline, trimLimit) ?? 'page'
    }
    if (!response.page.reset && firstPageFoundEpochMoved) {
        const verified = reconcileWindowWithPage(previous, response, requestBaseline, trimLimit)
        if (verified) return verified
    }
    return applyLatestResponse(previous, response, {
        replaceServerRows: response.page.reset
            || (previous.epoch !== null && response.page.epoch !== previous.epoch),
        requestBaseline,
        trimLimit
    })
}

/** One run of a tail sync: the generation its commits are made under, and the request it may cut. */
export type TailSyncRun = { generation: number; cut: AbortController }

export function beginTailSync(sessionId: string): TailSyncRun {
    const page = pageLoadRequests.get(sessionId)
    const state = getState(sessionId)
    const keepReader = page && readerRequests.has(page) && state.epoch !== null
        && !state.requiresLatestReset && !state.preferLatestOnActivation
    let generation = 0
    updateState(sessionId, (previous) => {
        generation = previous.syncGeneration + 1
        return buildState(previous, {
            syncGeneration: generation,
            olderGeneration: keepReader ? previous.olderGeneration : previous.olderGeneration + 1,
            isSyncingTail: true,
            isLoadingMore: keepReader ? previous.isLoadingMore : false,
            warning: null
        })
    })
    // Open timeline (developer mode): a sync is in flight, so the open is not settled.
    cancelSessionOpenSettle(sessionId)
    cutTailSyncRequest(sessionId)
    if (!keepReader) cutPageLoadRequest(sessionId)
    const cut = new AbortController()
    tailSyncRequests.set(sessionId, cut)
    return { generation, cut }
}

export function isCurrentTailSync(sessionId: string, generation: number): boolean {
    return getState(sessionId).syncGeneration === generation
}

export function finishTailSync(sessionId: string, generation: number, warning: string | null): void {
    let applied = false
    let warningWasNull = false
    updateState(sessionId, (previous) => {
        if (previous.syncGeneration !== generation) {
            return previous
        }
        applied = true
        warningWasNull = previous.warning === null
        return buildState(previous, { isSyncingTail: false, warning, loadFailed: warning !== null })
    })
    if (!applied) {
        return
    }
    if (warning !== null) {
        mwHooks.scheduleTailSyncRetry(sessionId)
    } else {
        mwHooks.clearTailSyncRetry(sessionId)
    }
    // Open timeline (developer mode): this sync is done. The open settles only
    // when the sync left the window tail-current.
    const settledState = getState(sessionId)
    noteSessionOpenSync(
        sessionId,
        !settledState.isSyncingTail
            && !settledState.pendingGapRecovery
            && !settledState.preferLatestOnActivation
            && settledState.warning === null,
        settledState.messages.length
    )
    // Observation only (load_incomplete, diag): a warning appearing where
    // there was none is the single funnel for every tail-sync failure — the
    // upstream message can embed a response body, so it must pass the shared
    // sanitize net. A successful settle over an EMPTY window is surfaced as
    // the empty-window signal (analysis separates genuinely-new sessions).
    try {
        if (warning) {
            if (warningWasNull) {
                telemetryClient.capture('diag', 'load_incomplete', {
                    signal: 'tail-warning',
                    warningText: sanitizeTelemetryText(warning)
                }, { sessionId, severity: 'warn' })
            }
        } else if (getState(sessionId).messages.length === 0) {
            telemetryClient.capture('diag', 'load_incomplete', {
                signal: 'empty-window'
            }, { sessionId })
        }
    } catch {
        // fail-silent: telemetry must never break the store
    }
}

export type TailSyncRetry = {
    timer: ReturnType<typeof setTimeout> | null
    /** Syncs failed in a row, this one included. */
    failures: number
}
export const tailSyncRetries = new Map<string, TailSyncRetry>()


mwHooks.boundReadingTimeline = boundReadingTimeline
mwHooks.buildState = buildState
mwHooks.comparePosition = comparePosition
mwHooks.isReadingTimeline = isReadingTimeline
mwHooks.lastReadingRows = lastReadingRows
mwHooks.shouldRetainWindowMessage = shouldRetainWindowMessage
mwHooks.updateState = updateState
