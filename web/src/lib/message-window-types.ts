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


export type MessageViewMode = 'tail' | 'history'

export type OlderLoadOutcome =
    | {
        kind: 'applied'
        historyVersion: number
        hasMore: boolean
        addedRenderableCount: number
    }
    | {
        kind: 'stopped'
        reason: 'unavailable' | 'busy' | 'invalidated' | 'epoch-reset' | 'exhausted'
    }
    | {
        kind: 'failed'
        error: Error
    }

/** Result of walking a context window forward toward the session head. */
export type NewerLoadOutcome =
    | { kind: 'loaded'; added: number }
    /** The window reached the head; tail mode is now a valid transition. */
    | { kind: 'caught-up'; added: number }
    | {
        kind: 'stopped'
        reason: 'unavailable' | 'busy' | 'invalidated' | 'epoch-reset' | 'exhausted' | 'failed'
    }

export type PageLoadError = {
    kind: 'older' | 'newer' | 'context'
    targetMessageId?: string
}

export type MessageWindowState = {
    readThroughRevision?: number
    sessionId: string
    messages: DecryptedMessage[]
    hasMore: boolean
    oldestSeq: number | null
    newestSeq: number | null
    epoch: number | null
    isSyncingTail: boolean
    /**
     * Cached re-entry in progress: the window was restored from the
     * persisted cache and the authoritative latest-page fetch is still in
     * flight. True only between activation and the first tail sync landing
     * (never during visibility tickers or reconnect resyncs), so consumers
     * can surface a "fetching latest messages" affordance over the stale
     * rows instead of silently swapping them for fresh ones.
     */
    preferLatestOnActivation: boolean
    isLoadingMore: boolean
    warning: string | null
    /**
     * Structured failure for history paging (`fetchOlderMessages`,
     * `fetchNewerMessages`, or `loadMessageContext`) so the UI can show a
     * localized notice with an explicit retry button regardless of scroll offset.
     */
    pageLoadError?: PageLoadError | null
    /**
     * The last tail sync failed: nothing has been read into the window, or
     * the rows on screen are the cache's and may be behind. It stays set while
     * the next sync runs and is cleared by one that lands. Not the warning of
     * an older-page or a search load, which is about that page alone.
     */
    loadFailed: boolean
    viewMode: MessageViewMode
    // A history window may be intentionally retained while its latest-tail
    // cursor is invalid. Consumers must treat that window as provisional
    // until the next tail reconciliation completes.
    requiresLatestReset: boolean
    // Gap-recovery pending: the next tail sync must catch up the missed
    // interval and then reconcile an authoritative latest page as an upsert.
    pendingGapRecovery: boolean
    /**
     * A search/context window stops short of the session head. True while
     * newer messages exist between the loaded window and that head, so the
     * reader can keep going forward instead of only paging backward.
     */
    hasMoreNewer: boolean
    messagesVersion: number
    historyVersion: number
    tailRevision: number
}

export const VISIBLE_WINDOW_SIZE = 400
export const HISTORY_WINDOW_SIZE = 600
export const INITIAL_PAGE_SIZE = 20
export const AGENT_RUN_WINDOW_SIZE = 800
export const OLDER_LOAD_WINDOW_SIZE = 800
export const PAGE_SIZE = 200
// X3-4 (v3 report): an open's catch-up starts where the cached window ended,
// so a window left far behind walks page after page before it is current —
// serial round trips that grow with the time the reader was away. Past this
// many pages the newest page itself replaces the window instead: one request,
// no hole, what a cold open would have shown.
export const MAX_CATCH_UP_PAGES = 3
// A re-entry asks for the same first page as a cold open, and the tap-time
// prefetch (prefetchSessionOpenPage) relies on that.
export const CACHED_REENTRY_PAGE_SIZE = INITIAL_PAGE_SIZE
// ponytail: fixed budget suggested in #2045, not field-measured; tune from load timings.
export const INITIAL_CONTEXT_WAIT_MS = 500
// Gap recovery refreshes at most this many retained non-terminal tool-call
// rows through the message-context endpoint (newest first). Live calls are a
// handful; the bound keeps a pathological window from fanning out requests.
export const GAP_ROW_REFRESH_LIMIT = 20
/**
 * How long one request of a tail sync may take before the sync gives up on
 * it. A page that never comes — a connection that stays open and says
 * nothing, a route that drops packets — kept the sync waiting for as long as
 * the browser did, which for a live connection is for ever: the first page's
 * skeleton went on pulsing with nothing else on screen (held 15 s on a
 * test line, and still pulsing at 14.96 s). Twenty seconds leaves room for a
 * slow first byte and bounds the wait.
 */
export const TAIL_SYNC_PAGE_TIMEOUT_MS = 20_000
export const TAIL_SYNC_PAGE_TIMEOUT_MESSAGE = 'Message page request timed out'
/**
 * A tail sync that failed while the session was open is tried again on its
 * own: this long after, doubling with each failure in a row, up to the
 * maximum. The cadence used to be the tail ticker's, a tick every 10 s
 * (measured: the first retry at 10.02 s), with nothing on screen to press.
 */
export const TAIL_SYNC_RETRY_BASE_MS = 2_000
export const TAIL_SYNC_RETRY_MAX_MS = 30_000

export type MessagePosition = {
    at: number
    seq: number
}

// A large history can outgrow the byte budget long before the reader is
// finished. Keep their slice and the confirmed tail as separate intervals.
// Never serialize these rows under the live window's paging cursors.
export type PinnedHistory = {
    rows: DecryptedMessage[]
    before: MessagePosition | null
    after: MessagePosition
    hasMore: boolean
}

export type InternalState = MessageWindowState & {
    pinned: PinnedHistory | null
    // Only paged HTTP responses certify the upper edge of a contiguous read.
    // newestPosition* (including filtered rows) can already be ahead from SSE.
    // readingStartId belongs to this visit, never to the persisted snapshot.
    bufferedHistory: boolean
    readingStartId: string | null
    verifiedThrough: MessagePosition | null
    oldestPositionAt: number | null
    oldestPositionSeq: number | null
    newestPositionAt: number | null
    newestPositionSeq: number | null
    // Newest row actually loaded by a context jump. newestPosition* holds the
    // session head so tail sync stays correct; this is the forward-paging
    // cursor for the gap between the two.
    contextNewestAt: number | null
    contextNewestSeq: number | null
    requiresLatestReset: boolean
    // A gap resume asked for an authoritative latest page applied as an
    // upsert: rows the window holds are replaced by id, but already-loaded
    // history outside the latest page and the oldest cursor survive the
    // reconciliation.
    pendingGapRecovery: boolean
    syncGeneration: number
    olderGeneration: number
}

export type PersistedMessageWindowState = {
    bufferedHistory?: boolean
    verifiedThrough?: MessagePosition | null
    messages: DecryptedMessage[]
    hasMore: boolean
    oldestPositionAt: number | null
    oldestPositionSeq: number | null
    newestPositionAt: number | null
    newestPositionSeq: number | null
    contextNewestAt: number | null
    contextNewestSeq: number | null
    epoch: number | null
    requiresLatestReset: boolean
}

export type TailSyncController = {
    api: ApiClient
    running: Promise<void> | null
    trailingRequested: boolean
    runningPrefersLatest: boolean
    runningPendingRecovery: boolean
}

export const states = new Map<string, InternalState>()
export const sessionAccessOrder = new Map<string, true>()
export const listeners = new Map<string, Set<() => void>>()
export const tailSyncControllers = new Map<string, TailSyncController>()
export const lastApiBySession = new Map<string, ApiClient>()

export type ActiveDeltaStream = {
    streamId: string
    kind: 'text' | 'reasoning'
    seq: number
    text: string
    createdAt: number
    /** Window row id when this stream must not overwrite an earlier settled block with the same id. */
    rowId?: string
}
export const activeStreams = new Map<string, ActiveDeltaStream>()
/** Last settled hub seq for each session/kind/streamId (a restarted runner may reuse an id). */
export const settledStreamSeqs = new Map<string, number>()
export const inFlightFullMessages = new Map<string, Promise<DecryptedMessage | null>>()

/**
 * The tail sync in flight for a session, and the paging request in flight for it (an older
 * page, a newer page, a search hit's context). Each is cut once nothing of its answer can be
 * applied any more — a newer generation spent it — instead of being left to go on reading the
 * line for as long as it likes: on a weak line a request nobody is waiting for holds the
 * connection the next request needs (Chrome lets one request for an address through at a
 * time), and it was measured going on for eight seconds next to the request that replaced it.
 *
 * What is not cut: the requests of a window nobody is watching. The reader who leaves a session
 * while its pages are out comes back to find them read and kept, which is what they would want;
 * only the reader's next tap on that session, a new open, supersedes them (`noteSessionTap`).
 */
export const tailSyncRequests = new Map<string, AbortController>()
export const pageLoadRequests = new Map<string, AbortController>()
// Unlike a context replacement, a before-page is safe next to an incremental
// tail read. Only a *confirmed* structural change fences both lanes.
export const readerRequests = new WeakSet<AbortController>()
export const olderPageRows = new WeakSet<DecryptedMessage>()

export function cutTailSyncRequest(sessionId: string): void {
    const request = tailSyncRequests.get(sessionId)
    if (!request) return
    tailSyncRequests.delete(sessionId)
    request.abort(new SupersededRequestError('The tail sync was superseded'))
}

export function cutPageLoadRequest(sessionId: string): void {
    const request = pageLoadRequests.get(sessionId)
    if (!request) return
    pageLoadRequests.delete(sessionId)
    request.abort(new SupersededRequestError('The page load was superseded'))
}

/** What an in-flight sync left behind once its generation is spent: its own request, and the paging request it invalidated. */
export function cutSpentRequests(sessionId: string): void {
    cutTailSyncRequest(sessionId)
    cutPageLoadRequest(sessionId)
}

/**
 * A tap on `sessionId`: a new open of it. The sync a visit that is over left out — the reader
 * left the session while its page was still out — is superseded here, and the open that
 * follows starts its first page over instead of waiting on it. That request may be wedged
 * (a proxy that holds without answering) and the reader's going back and tapping again is
 * the most natural way of asking for another try; and the page the new tap prefetched is
 * already on its way, complete with rows read now rather than when the old one left.
 *
 * A session whose page is open is not touched: there the tap is on what is already being read.
 */
export function noteSessionTap(sessionId: string): void {
    if ((listeners.get(sessionId)?.size ?? 0) > 0) return
    const controller = tailSyncControllers.get(sessionId)
    const state = states.get(sessionId)
    if (!controller?.running && !tailSyncRequests.has(sessionId) && !state?.isSyncingTail && !state?.isLoadingMore) return
    cutSpentRequests(sessionId)
    tailSyncControllers.delete(sessionId)
    mwHooks.clearTailSyncRetry(sessionId)
    mwHooks.updateState(sessionId, (previous) => mwHooks.buildState(previous, {
        syncGeneration: previous.syncGeneration + 1,
        olderGeneration: previous.olderGeneration + 1,
        isSyncingTail: false,
        isLoadingMore: false,
        warning: null,
        pageLoadError: null,
        loadFailed: false
    }))
}
export const messageWindowTargetLocks = new Set<string>()
export const appliedRewindLocalIds = new Map<string, Set<string>>()
/**
 * What an open leaves for the reconcile it needs (see the first-page branch
 * of `runTailSync`). An open asks for it when its window is activated
 * (`activateMessageWindow` with `reconcileAfterFirstPage`); the first page's
 * sync then arms it for the sync right after, which is that reconcile. The
 * bare sync of the shared pagination fixtures asks for none of it and reads
 * the first page alone, as it always did.
 */
export type OpenReconcile =
    /** The session page asked; the first page has not landed yet. */
    | { requested: true }
    /** The first page landed: what the reconcile needs to know. `epoch` is
     *  the one that page was read under — the newest the window has read a
     *  page under, which is not the one its other rows are labelled with once
     *  `epochChanged`. `heldIds` are the rows the window held when the open
     *  began together with the rows its first page brought: a row outside
     *  them reached the window over the event stream after the open began,
     *  later than the page the reconcile checks against was read. */
    | { requested: false; cursor: MessagePosition | null; epochChanged: boolean; epoch: number; heldIds: ReadonlySet<string> }
export const openReconciles = new Map<string, OpenReconcile>()

export const MAX_RETAINED_INACTIVE_WINDOWS = 12
export const NOTIFY_THROTTLE_MS = 150
export const PERSIST_THROTTLE_MS = 1_500
export const STORAGE_KEY_PREFIX = 'berry:message-window:v3:'
// Legacy v2 windows (pre-v3 persistence line) may still be on disk; reload
// pruning and capacity accounting must see them too.
export const LEGACY_STORAGE_KEY_PREFIX = 'berry:message-window:v2:'
// Cross-restart persistence: localStorage survives tab close and PWA relaunch
// so a cached re-entry paints the last tail instantly (0 network legs) while
// reconcile runs. sessionStorage keeps a same-tab fallback for environments
// where localStorage access throws (private mode).
export const WINDOW_STORAGE_LRU_KEY = `${STORAGE_KEY_PREFIX}__lru__`
/**
 * Legacy localStorage window budget (kept only for one-time startup pruning /
 * storage-pressure relief of unmigrated `berry:message-window:v3:*` entries).
 * Active window persistence uses IndexedDB (`offlineCache.ts`) with a 5 MiB
 * per-window / 40 MiB total LRU budget.
 */
export const WINDOW_STORAGE_BUDGET_BYTES = 4 * 1024 * 1024
export let windowStorageBudgetBytes = WINDOW_STORAGE_BUDGET_BYTES
export type WindowStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
export const windowStorage: WindowStorage | null = (() => {
    try {
        return typeof localStorage?.getItem === 'function' ? localStorage : null
    } catch {
        return null
    }
})()
export const tabStorage: WindowStorage | null = (() => {
    try {
        return typeof sessionStorage?.getItem === 'function' ? sessionStorage : null
    } catch {
        return null
    }
})()
/** Legacy localStorage LRU ids (for migration & storage-pressure relief only). */
export let lruSessionIds: string[] | null = null
export function readLru(): string[] {
    if (lruSessionIds !== null) return lruSessionIds
    if (!windowStorage) return []
    try {
        const raw = windowStorage.getItem(WINDOW_STORAGE_LRU_KEY)
        const parsed = raw ? JSON.parse(raw) as unknown : null
        lruSessionIds = Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : []
    } catch {
        lruSessionIds = []
    }
    return lruSessionIds!
}
export function writeLru(ids: string[]): void {
    lruSessionIds = ids
    if (!windowStorage) return
    try {
        if (ids.length === 0) {
            windowStorage.removeItem(WINDOW_STORAGE_LRU_KEY)
        } else {
            windowStorage.setItem(WINDOW_STORAGE_LRU_KEY, JSON.stringify(ids))
        }
    } catch {
    }
}
export function forgetLru(sessionId: string): void {
    writeLru(readLru().filter((id) => id !== sessionId))
}
export const pendingNotifySessionIds = new Set<string>()
export const pendingPersistSessionIds = new Set<string>()
export const idbPersistedBytes = new Map<string, number>()
export const preloadedIdbWindows = new Map<string, PersistedMessageWindowState>()
export const hydratingIdbSessionIds = new Set<string>()
export const hydrationPromises = new Map<string, Promise<boolean>>()
export const hydrationTokens = new Map<string, symbol>()
// A disk read racing a cold HTTP open can paint, but must never look like a
// concurrent SSE insert when the authoritative response eventually lands.
export const coldPaint = new Map<string, { rows: DecryptedMessage[]; snapshot?: InternalState }>()
export let persistenceFlushListenersInstalled = false
export let legacyMigrationStarted = false
export let notifyRafId: ReturnType<typeof requestAnimationFrame> | null = null
export let notifyTimerId: ReturnType<typeof setTimeout> | null = null
export let persistTimerId: ReturnType<typeof setTimeout> | null = null
export let lastNotifyAt = 0
export let nextGenerationFloor = 0
export let scopeGeneration = 0

// The store is loaded lazily and owns one logical scope at a time. Invalidate
// pending writes and late HTTP/IDB callbacks before admitting a new account.
onOfflineScopeInvalidated(() => {
    scopeGeneration++
    if (persistTimerId !== null) clearTimeout(persistTimerId)
    persistTimerId = null
    pendingPersistSessionIds.clear()
    pendingNotifySessionIds.clear()
    for (const [id, state] of states) {
        nextGenerationFloor = Math.max(nextGenerationFloor, state.syncGeneration + 1, state.olderGeneration + 1)
        cutSpentRequests(id)
        mwHooks.clearTailSyncRetry(id)
    }
    states.clear()
    mwHooks.lastReadingRows.clear()
    tailSyncControllers.clear()
    lastApiBySession.clear()
    sessionAccessOrder.clear()
    openReconciles.clear()
    appliedRewindLocalIds.clear()
    messageWindowTargetLocks.clear()
    activeStreams.clear()
    settledStreamSeqs.clear()
    inFlightFullMessages.clear()
    idbPersistedBytes.clear()
    preloadedIdbWindows.clear()
    hydratingIdbSessionIds.clear()
    hydrationPromises.clear()
    hydrationTokens.clear()
    coldPaint.clear()
})

export function requestNotifyFrame(): void {
    if (notifyRafId !== null) {
        return
    }
    if (typeof requestAnimationFrame === 'function') {
        notifyRafId = requestAnimationFrame(flushNotifications)
        return
    }
    notifyRafId = setTimeout(flushNotifications, 0) as unknown as ReturnType<typeof requestAnimationFrame>
}

export function scheduleNotify(sessionId: string): void {
    pendingNotifySessionIds.add(sessionId)
    if (notifyRafId !== null || notifyTimerId !== null) {
        return
    }
    const remaining = NOTIFY_THROTTLE_MS - (Date.now() - lastNotifyAt)
    if (remaining <= 0) {
        requestNotifyFrame()
        return
    }
    notifyTimerId = setTimeout(() => {
        notifyTimerId = null
        requestNotifyFrame()
    }, remaining)
}

export function flushNotifications(): void {
    notifyRafId = null
    lastNotifyAt = Date.now()
    const sessionIds = [...pendingNotifySessionIds]
    pendingNotifySessionIds.clear()
    for (const sessionId of sessionIds) {
        const subscribers = listeners.get(sessionId)
        if (!subscribers) continue
        for (const listener of subscribers) {
            listener()
        }
    }
}

export function getStorageKey(sessionId: string): string {
    return `${STORAGE_KEY_PREFIX}${sessionId}`
}

export function isSessionStorageAvailable(): boolean {
    return windowStorage !== null || tabStorage !== null
}
export function readPersistedRaw(sessionId: string): string | null {
    if (windowStorage) {
        try {
            const raw = windowStorage.getItem(getStorageKey(sessionId))
            if (raw !== null) return raw
        } catch {
        }
    }
    if (tabStorage) {
        try {
            const raw = tabStorage.getItem(getStorageKey(sessionId))
            if (raw !== null) return raw
        } catch {
        }
    }
    // Legacy v2 window (pre-v3 persistence line): readable once so prune /
    // hydration can preserve it; it re-persists under v3 on the next write.
    if (tabStorage) {
        try {
            return tabStorage.getItem(`${LEGACY_STORAGE_KEY_PREFIX}${sessionId}`)
        } catch {
        }
    }
    return null
}
/** UTF-16 bytes of each persisted window: read from storage once, then kept as windows are written and dropped. */
export let windowBytes: Map<string, number> | null = null

export function utf16Bytes(text: string): number {
    let bytes = 0
    for (let i = 0; i < text.length; i += 1) {
        bytes += text.charCodeAt(i) < 0x100 ? 1 : 2
    }
    return bytes
}

export function persistedWindowBytes(sessionId: string): number {
    if (!windowBytes) windowBytes = new Map()
    if (!windowBytes.has(sessionId)) {
        let bytes = 0
        if (windowStorage) {
            try {
                const raw = windowStorage.getItem(getStorageKey(sessionId))
                if (raw) bytes = utf16Bytes(raw)
            } catch {
                // Unreadable: it holds nothing as far as the budget is concerned.
            }
        }
        windowBytes.set(sessionId, bytes)
    }
    return windowBytes.get(sessionId) ?? 0
}

export function persistedWindowTotal(exceptSessionId?: string): number {
    let total = 0
    for (const id of readLru()) {
        if (id !== exceptSessionId) total += persistedWindowBytes(id)
    }
    return total
}

/**
 * The persisted window that was opened longest ago and may be dropped, or null when there is none. Windows of
 * conversations held in memory are left alone unless told otherwise: dropping one of those only makes the
 * store write it out again on its next change.
 */
export function oldestDroppableWindow(exceptSessionId: string | undefined, includeHeld: boolean): string | null {
    for (const id of readLru()) {
        if (id === exceptSessionId) continue
        if (!includeHeld && states.has(id)) continue
        return id
    }
    return null
}

/**
 * Drops the oldest legacy localStorage windows until they hold no more than the budget, and says how many went.
 * Runs once as the app starts for stores filled before IDB migration; never touches a conversation held in memory.
 */
export function enforcePersistedWindowBudget(): number {
    let dropped = 0
    while (persistedWindowTotal() > windowStorageBudgetBytes) {
        const oldest = oldestDroppableWindow(undefined, false)
        if (oldest === null) break
        removePersistedRaw(oldest)
        dropped += 1
    }
    return dropped
}

/** Test seams: a budget small enough to reach in a test, and the bookkeeping as on a fresh start. */
export function setWindowStorageBudgetBytesForTests(bytes: number | null): void {
    windowStorageBudgetBytes = bytes ?? WINDOW_STORAGE_BUDGET_BYTES
}
export function resetWindowStorageBookkeepingForTests(): void {
    if (persistTimerId !== null) clearTimeout(persistTimerId)
    persistTimerId = null
    pendingPersistSessionIds.clear()
    lruSessionIds = null
    windowBytes = null
    idbPersistedBytes.clear()
    preloadedIdbWindows.clear()
    hydratingIdbSessionIds.clear()
    hydrationPromises.clear()
    hydrationTokens.clear()
    coldPaint.clear()
    legacyMigrationStarted = false
}

/** One window back, the oldest that is not held in memory, or else the oldest of all. Says whether one went. */
export function giveBackOneWindow(): boolean {
    const oldest = oldestDroppableWindow(undefined, false) ?? oldestDroppableWindow(undefined, true)
    if (oldest === null) return false
    removePersistedRaw(oldest)
    return true
}

export function removePersistedRaw(sessionId: string): void {
    windowBytes?.set(sessionId, 0)
    forgetLru(sessionId)
    for (const storage of [windowStorage, tabStorage]) {
        if (!storage) continue
        try {
            storage.removeItem(getStorageKey(sessionId))
        } catch {
        }
    }
}

export function toNullableNumber(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null
}

export function readPosition(at: unknown, seq: unknown): MessagePosition | null {
    const positionAt = toNullableNumber(at)
    const positionSeq = toNullableNumber(seq)
    return positionAt !== null && positionSeq !== null
        ? { at: positionAt, seq: positionSeq }
        : null
}

export function shouldPersistState(state: InternalState): boolean {
    return state.messages.length > 0
        || state.hasMore
        || state.epoch !== null
        || state.oldestPositionAt !== null
        || state.newestPositionAt !== null
}

/** The exact persisted payload shape — shared by the persistence writer and
 * the telemetry inventory's in-memory byte estimate so both use one source
 * for the raw.length metric. */
export function buildPersistedPayload(state: InternalState): PersistedMessageWindowState {
    return {
        messages: state.messages,
        bufferedHistory: state.bufferedHistory || mwHooks.isReadingTimeline(state),
        verifiedThrough: state.verifiedThrough,
        hasMore: state.hasMore,
        oldestPositionAt: state.oldestPositionAt,
        oldestPositionSeq: state.oldestPositionSeq,
        newestPositionAt: state.newestPositionAt,
        newestPositionSeq: state.newestPositionSeq,
        contextNewestAt: state.contextNewestAt,
        contextNewestSeq: state.contextNewestSeq,
        epoch: state.epoch,
        requiresLatestReset: state.requiresLatestReset
    }
}

export function persistState(sessionId: string, state: InternalState): void {
    try {
        if (!shouldPersistState(state)) {
            idbPersistedBytes.delete(sessionId)
            preloadedIdbWindows.delete(sessionId)
            removePersistedRaw(sessionId)
            if (isIndexedDbAvailable()) {
                void deleteOfflineWindow(getActiveOfflineCacheScope(), sessionId)
            }
            return
        }
        if (!isIndexedDbAvailable()) {
            // Safe noop fallback when IndexedDB is unavailable (e.g. test envs without IDB).
            return
        }
        const payload = buildPersistedPayload(state)
        const bytes = estimateStructuredBytes(payload)
        const scope = getActiveOfflineCacheScope()
        void writeOfflineWindow(scope, sessionId, payload, bytes).then((written) => {
            if (written && scope === getActiveOfflineCacheScope() && states.get(sessionId) === state) {
                idbPersistedBytes.set(sessionId, bytes)
            }
        })
    } catch {
    }
}

export function clearPersistedState(sessionId: string): void {
    hydrationTokens.delete(sessionId)
    coldPaint.delete(sessionId)
    pendingPersistSessionIds.delete(sessionId)
    idbPersistedBytes.delete(sessionId)
    preloadedIdbWindows.delete(sessionId)
    if (pendingPersistSessionIds.size === 0 && persistTimerId !== null) {
        clearTimeout(persistTimerId)
        persistTimerId = null
    }
    if (isIndexedDbAvailable()) {
        void deleteOfflineWindow(getActiveOfflineCacheScope(), sessionId)
    }
    if (!isSessionStorageAvailable()) {
        return
    }
    removePersistedRaw(sessionId)
}

export function touchSessionAccess(sessionId: string): void {
    sessionAccessOrder.delete(sessionId)
    sessionAccessOrder.set(sessionId, true)
}

export function hasProtectedMessages(messages: ReadonlyArray<{
    status?: unknown
    deliveryPending?: unknown
    deliveryState?: unknown
}>): boolean {
    return messages.some((message) =>
        message.status === 'sending'
        || message.status === 'failed'
        || message.deliveryPending === true
        || message.deliveryState === 'indeterminate'
    )
}

export function hasProtectedPersistedWindow(key: string): boolean {
    try {
        const raw = sessionStorage.getItem(key)
        if (!raw) {
            return false
        }
        const parsed = JSON.parse(raw) as {
            messages?: unknown
            requiresLatestReset?: unknown
        }
        if (!parsed || typeof parsed !== 'object') {
            return false
        }
        if (parsed.requiresLatestReset === true) {
            return true
        }
        return Array.isArray(parsed.messages) && hasProtectedMessages(parsed.messages)
    } catch {
        return false
    }
}

export function isEvictableInactiveWindow(sessionId: string, state: InternalState): boolean {
    if ((listeners.get(sessionId)?.size ?? 0) > 0) {
        return false
    }
    if (state.isSyncingTail || state.isLoadingMore || state.requiresLatestReset || state.pendingGapRecovery) {
        return false
    }
    if (tailSyncControllers.get(sessionId)?.running) {
        return false
    }
    if (messageWindowTargetLocks.has(sessionId)) {
        return false
    }
    return !hasProtectedMessages(state.messages)
}

export function pruneExcessPersistedWindows(): void {
    if (!isSessionStorageAvailable()) {
        return
    }
    try {
        if (typeof sessionStorage.length !== 'number' || typeof sessionStorage.key !== 'function') {
            return
        }
        // Count active retention baseline from legacy localStorage LRU and
        // currently held inactive in-memory windows, then add any legacy
        // unhydrated sessionStorage windows on top.
        const lruIds = readLru()
        const countedIds = new Set<string>(lruIds)
        for (const [sessionId, state] of states) {
            if ((listeners.get(sessionId)?.size ?? 0) === 0 && shouldPersistState(state)) {
                countedIds.add(sessionId)
            }
        }
        let inactiveCount = countedIds.size
        const candidateKeys: string[] = []
        for (let i = 0; i < sessionStorage.length; i += 1) {
            const key = sessionStorage.key(i)
            if (!key) {
                continue
            }
            const isLegacy = key.startsWith(LEGACY_STORAGE_KEY_PREFIX)
            if (!isLegacy && !key.startsWith(STORAGE_KEY_PREFIX)) {
                continue
            }
            if (!isLegacy) {
                continue
            }
            const id = key.slice(LEGACY_STORAGE_KEY_PREFIX.length)
            if (countedIds.has(id)) {
                continue
            }
            if ((listeners.get(id)?.size ?? 0) > 0) {
                continue
            }
            inactiveCount += 1
            if (!states.has(id)) {
                candidateKeys.push(key)
            }
        }
        let excess = inactiveCount - MAX_RETAINED_INACTIVE_WINDOWS
        if (excess <= 0 || candidateKeys.length === 0) {
            return
        }
        for (const key of candidateKeys) {
            if (excess <= 0) {
                break
            }
            if (hasProtectedPersistedWindow(key)) {
                // Protected unhydrated windows are preserved by hydrating
                // them into the in-memory store instead of deleting them
                // (they contain unconfirmed or failed messages the operator
                // may still act on).
                const id = key.startsWith(LEGACY_STORAGE_KEY_PREFIX)
                    ? key.slice(LEGACY_STORAGE_KEY_PREFIX.length)
                    : key.slice(STORAGE_KEY_PREFIX.length)
                if (!states.has(id)) {
                    hydrateState(id)
                }
                continue
            }
            sessionStorage.removeItem(key)
            excess -= 1
        }
    } catch {
    }
}

export function evictExcessInactiveWindows(protectedSessionId?: string): void {
    let inactiveCount = 0
    for (const sessionId of states.keys()) {
        if ((listeners.get(sessionId)?.size ?? 0) === 0) {
            inactiveCount += 1
        }
    }
    if (inactiveCount <= MAX_RETAINED_INACTIVE_WINDOWS) {
        return
    }
    for (const candidateId of [...sessionAccessOrder.keys()]) {
        if (inactiveCount <= MAX_RETAINED_INACTIVE_WINDOWS) {
            break
        }
        if (candidateId === protectedSessionId) {
            continue
        }
        const state = states.get(candidateId)
        if (!state) {
            sessionAccessOrder.delete(candidateId)
            continue
        }
        if (!isEvictableInactiveWindow(candidateId, state)) {
            continue
        }
        nextGenerationFloor = Math.max(
            nextGenerationFloor,
            state.syncGeneration + 1,
            state.olderGeneration + 1
        )
        if (pendingPersistSessionIds.delete(candidateId)) persistState(candidateId, state)
        states.delete(candidateId)
        preloadedIdbWindows.delete(candidateId)
        mwHooks.lastReadingRows.delete(candidateId)
        hydrationTokens.delete(candidateId)
        coldPaint.delete(candidateId)
        cutSpentRequests(candidateId)
        tailSyncControllers.delete(candidateId)
        mwHooks.clearTailSyncRetry(candidateId)
        appliedRewindLocalIds.delete(candidateId)
        pendingNotifySessionIds.delete(candidateId)
        sessionAccessOrder.delete(candidateId)
        // Evicting from the in-memory RAM cache (12 windows) drops legacy
        // sessionStorage/localStorage entries, while leaving IndexedDB's own
        // 15-window / 40 MiB LRU cache intact for instant cold re-entry.
        removePersistedRaw(candidateId)
        inactiveCount -= 1
    }
    pruneExcessPersistedWindows()
}

export function flushPersistedStates(): void {
    if (persistTimerId !== null) {
        clearTimeout(persistTimerId)
        persistTimerId = null
    }
    const sessionIds = [...pendingPersistSessionIds]
    pendingPersistSessionIds.clear()
    for (const sessionId of sessionIds) {
        const state = states.get(sessionId)
        if (state) persistState(sessionId, state)
    }
    pruneExcessPersistedWindows()
}

export function flushPersistedMessageWindowsNow(): void {
    flushPersistedStates()
}

export function ensurePersistenceFlushListeners(): void {
    if (persistenceFlushListenersInstalled) return
    persistenceFlushListenersInstalled = true
    try {
        if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
            document.addEventListener('visibilitychange', () => {
                if (document.visibilityState === 'hidden' && pendingPersistSessionIds.size > 0) {
                    flushPersistedStates()
                }
            })
        }
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
            window.addEventListener('pagehide', () => {
                if (pendingPersistSessionIds.size > 0) {
                    flushPersistedStates()
                }
            })
        }
    } catch {
        // fail-silent
    }
}

export function schedulePersist(sessionId: string): void {
    if (!isIndexedDbAvailable()) {
        return
    }
    ensurePersistenceFlushListeners()
    pendingPersistSessionIds.add(sessionId)
    // Coalesce writes but guarantee a checkpoint during a long-running stream.
    if (persistTimerId === null) persistTimerId = setTimeout(flushPersistedStates, PERSIST_THROTTLE_MS)
}

/**
 * One-time background migration of legacy `berry:message-window:v3:*` entries
 * from `localStorage` into IndexedDB (`berry-offline-cache`), removing the old
 * localStorage keys once migrated. Safe noop when IndexedDB is unavailable.
 */
export async function migrateLegacyMessageWindowsToIdb(scope?: string): Promise<number> {
    if (!isIndexedDbAvailable() || !windowStorage) {
        return 0
    }
    const targetScope = scope ?? getActiveOfflineCacheScope()
    const generation = scopeGeneration
    let migrated = 0
    try {
        const storage = windowStorage as Storage
        if (typeof storage.length !== 'number' || typeof storage.key !== 'function') {
            return 0
        }
        const legacyKeys: string[] = []
        for (let i = 0; i < storage.length; i += 1) {
            const key = storage.key(i)
            if (key && key.startsWith(STORAGE_KEY_PREFIX)) {
                legacyKeys.push(key)
            }
        }
        for (const key of legacyKeys) {
            if (generation !== scopeGeneration) return migrated
            if (key === WINDOW_STORAGE_LRU_KEY) continue
            const sessionId = key.slice(STORAGE_KEY_PREFIX.length)
            try {
                const raw = storage.getItem(key)
                if (raw) {
                    const parsed = JSON.parse(raw) as Partial<PersistedMessageWindowState> | null
                    if (parsed && Array.isArray(parsed.messages)) {
                        const bytes = estimateStructuredBytes(parsed)
                        const written = await writeOfflineWindow(targetScope, sessionId, parsed, bytes, { seedOnly: true })
                        if (generation !== scopeGeneration) return migrated
                        if (written && targetScope === getActiveOfflineCacheScope()) {
                            idbPersistedBytes.set(sessionId, bytes)
                            preloadedIdbWindows.set(sessionId, parsed as PersistedMessageWindowState)
                            migrated += 1
                        }
                    }
                }
            } catch {
                // Corrupt legacy entry: still drop it below to reclaim localStorage quota.
            }
            try {
                storage.removeItem(key)
            } catch {
            }
        }
        if (legacyKeys.length > 0) {
            try {
                storage.removeItem(WINDOW_STORAGE_LRU_KEY)
            } catch {
            }
            lruSessionIds = []
            windowBytes = null
        }
    } catch {
        // fail-silent
    }
    return migrated
}

export function scheduleLegacyMigrationOnce(): void {
    if (legacyMigrationStarted || !isIndexedDbAvailable()) return
    legacyMigrationStarted = true
    const generation = scopeGeneration
    setTimeout(() => {
        if (generation === scopeGeneration) void migrateLegacyMessageWindowsToIdb()
    }, 0)
}

export function createState(sessionId: string): InternalState {
    return {
        sessionId,
        messages: [],
        hasMore: false,
        oldestSeq: null,
        newestSeq: null,
        epoch: null,
        isSyncingTail: false,
        isLoadingMore: false,
        warning: null,
        pageLoadError: null,
        loadFailed: false,
        viewMode: 'tail',
        readingStartId: null,
        bufferedHistory: false,
        pinned: null,
        verifiedThrough: null,
        messagesVersion: 0,
        historyVersion: 0,
        tailRevision: 0,
        oldestPositionAt: null,
        oldestPositionSeq: null,
        newestPositionAt: null,
        newestPositionSeq: null,
        contextNewestAt: null,
        contextNewestSeq: null,
        hasMoreNewer: false,
        requiresLatestReset: false,
        preferLatestOnActivation: false,
        pendingGapRecovery: false,
        syncGeneration: nextGenerationFloor,
        olderGeneration: nextGenerationFloor
    }
}

export function hydratePayloadToState(
    sessionId: string,
    parsed: Partial<PersistedMessageWindowState> | null
): InternalState | null {
    if (!parsed || !Array.isArray(parsed.messages)) {
        return null
    }
    const restoreMessage = (message: DecryptedMessage): DecryptedMessage => {
        if (message.status !== 'sending') {
            return message
        }
        return {
            ...message,
            status: message.invokedAt === null ? 'queued' : 'sent'
        }
    }
    const oldest = readPosition(parsed.oldestPositionAt, parsed.oldestPositionSeq)
    const newest = readPosition(parsed.newestPositionAt, parsed.newestPositionSeq)
    const contextNewest = readPosition(parsed.contextNewestAt, parsed.contextNewestSeq)
    const epoch = typeof parsed.epoch === 'number' && Number.isInteger(parsed.epoch) && parsed.epoch >= 0
        ? parsed.epoch
        : null
    // Older v2 entries did not persist this bit. Treat non-empty legacy
    // windows as provisional once so a historical context cannot be
    // mistaken for the current tail after a reload.
    const requiresLatestReset = typeof parsed.requiresLatestReset === 'boolean'
        ? parsed.requiresLatestReset
        : parsed.messages.length > 0 && (newest === null || epoch === null)
    return mwHooks.buildState(createState(sessionId), {
        messages: mergeMessages([], parsed.messages.map(restoreMessage)),
        bufferedHistory: parsed.bufferedHistory === true,
        verifiedThrough: parsed.verifiedThrough === undefined ? newest
            : readPosition(parsed.verifiedThrough?.at, parsed.verifiedThrough?.seq),
        hasMore: parsed.hasMore === true,
        oldestPositionAt: oldest?.at ?? null,
        oldestPositionSeq: oldest?.seq ?? null,
        newestPositionAt: newest?.at ?? null,
        newestPositionSeq: newest?.seq ?? null,
        contextNewestAt: contextNewest?.at ?? null,
        contextNewestSeq: contextNewest?.seq ?? null,
        // Reading forward resumes after a reload only while the restored
        // window still stops short of the head.
        hasMoreNewer: contextNewest !== null
            && newest !== null
            && mwHooks.comparePosition(contextNewest, newest) < 0,
        epoch,
        requiresLatestReset
    })
}

export async function hydrateMessageWindowFromIdb(sessionId: string, scope?: string): Promise<boolean> {
    if (!isIndexedDbAvailable()) {
        return false
    }
    const targetScope = scope ?? getActiveOfflineCacheScope()
    const generation = scopeGeneration
    const token = Symbol()
    hydrationTokens.set(sessionId, token)
    try {
        const payload = await readOfflineWindow<PersistedMessageWindowState>(targetScope, sessionId)
        const warm = payload ? null : await readWarmSessionPage(targetScope, sessionId)
        if (generation !== scopeGeneration || targetScope !== getActiveOfflineCacheScope()
            || hydrationTokens.get(sessionId) !== token) return false
        const current = states.get(sessionId)
        if (current && (current.messages.length || current.epoch !== null || current.requiresLatestReset)) return false
        const hydrated = hydratePayloadToState(sessionId, payload)
        if (warm || current?.isSyncingTail || payload?.verifiedThrough === undefined) {
            // No coverage record (v1), or a new server request already in
            // flight. Paint only; never give this data a tail cursor by guess.
            const messages = warm?.messages.filter(mwHooks.shouldRetainWindowMessage) ?? hydrated?.messages
            if (!messages?.length || messageWindowTargetLocks.has(sessionId)) return false
            coldPaint.set(sessionId, {
                rows: messages.slice(-VISIBLE_WINDOW_SIZE),
                snapshot: payload?.verifiedThrough && hydrated ? hydrated : undefined
            })
        } else {
            if (!payload || !hydrated) return false
            preloadedIdbWindows.set(sessionId, payload)
            idbPersistedBytes.set(sessionId, estimateStructuredBytes(payload))
            states.set(sessionId, {
                ...hydrated,
                syncGeneration: current?.syncGeneration ?? hydrated.syncGeneration,
                olderGeneration: current?.olderGeneration ?? hydrated.olderGeneration
            })
        }
        notifyImmediate(sessionId)
        return true
    } finally {
        if (hydrationTokens.get(sessionId) === token) hydrationTokens.delete(sessionId)
    }
}

/**
 * Wait for the persisted window (IndexedDB) to settle before the open's first
 * page is requested. Starting the sync first marks the row stream busy, so the
 * late IDB answer is demoted to a paint-only `coldPaint` seed and the first
 * page replaces the visible cached rows — the flash on re-entry.
 */
export function waitForMessageWindowHydration(sessionId: string): Promise<void> {
    getState(sessionId)
    const pending = hydrationPromises.get(sessionId)
    return pending ? pending.then(() => undefined, () => undefined) : Promise.resolve()
}

export function hydrateState(sessionId: string): InternalState | null {
    const preloaded = preloadedIdbWindows.get(sessionId)
    if (preloaded) {
        const hydrated = hydratePayloadToState(sessionId, preloaded)
        if (hydrated) return hydrated
        preloadedIdbWindows.delete(sessionId)
    }
    if (!isSessionStorageAvailable()) {
        return null
    }
    try {
        const raw = readPersistedRaw(sessionId)
        if (!raw) {
            return null
        }
        const parsed = JSON.parse(raw) as Partial<PersistedMessageWindowState> | null
        const hydrated = hydratePayloadToState(sessionId, parsed)
        if (!hydrated) {
            clearPersistedState(sessionId)
            return null
        }
        return hydrated
    } catch {
        clearPersistedState(sessionId)
        return null
    }
}

export function getState(sessionId: string): InternalState {
    touchSessionAccess(sessionId)
    const existing = states.get(sessionId)
    if (existing) {
        return existing
    }
    const hydrated = hydrateState(sessionId)
    const created = hydrated ?? createState(sessionId)
    states.set(sessionId, created)
    if (!hydrated && isIndexedDbAvailable() && !hydratingIdbSessionIds.has(sessionId)) {
        hydratingIdbSessionIds.add(sessionId)
        const pending = hydrateMessageWindowFromIdb(sessionId).finally(() => {
            hydratingIdbSessionIds.delete(sessionId)
            if (hydrationPromises.get(sessionId) === pending) hydrationPromises.delete(sessionId)
        })
        hydrationPromises.set(sessionId, pending)
    }
    evictExcessInactiveWindows(sessionId)
    return created
}

export function notifyImmediate(sessionId: string): void {
    const subscribers = listeners.get(sessionId)
    if (!subscribers) return
    for (const listener of subscribers) {
        listener()
    }
}

export function setState(sessionId: string, next: InternalState, immediate = false): void {
    touchSessionAccess(sessionId)
    const previous = states.get(sessionId)
    if (next.epoch !== null || next.messages.length || next.requiresLatestReset) coldPaint.delete(sessionId)
    if (previous?.messages !== next.messages) next = mwHooks.boundReadingTimeline(next)
    states.set(sessionId, next)
    if (!next.pinned && (next.messages.length <= OLDER_LOAD_WINDOW_SIZE || !mwHooks.isReadingTimeline(next))) mwHooks.lastReadingRows.delete(sessionId)
    if (previous?.isLoadingMore && !next.isLoadingMore && previous.olderGeneration !== next.olderGeneration) {
        cutPageLoadRequest(sessionId)
    }
    // A latest-reset state still contains the previous server snapshot. Do not
    // persist that stale window while the authoritative replacement is in
    // flight; a reload during the reset must not resurrect removed messages.
    if (next.requiresLatestReset) {
        pendingPersistSessionIds.delete(sessionId)
    } else if (!previous || previous.messages !== next.messages || previous.epoch !== next.epoch
        || previous.oldestPositionAt !== next.oldestPositionAt || previous.oldestPositionSeq !== next.oldestPositionSeq
        || previous.hasMore !== next.hasMore || previous.requiresLatestReset
        || (previous.verifiedThrough?.at !== next.verifiedThrough?.at)
        || (previous.verifiedThrough?.seq !== next.verifiedThrough?.seq)) {
        schedulePersist(sessionId)
    }
    if (immediate) {
        notifyImmediate(sessionId)
    } else {
        scheduleNotify(sessionId)
    }
    evictExcessInactiveWindows(sessionId)
}



export interface MessageWindowHooks {
    boundReadingTimeline: (state: InternalState) => InternalState
    buildState: (previous: InternalState, updates: Partial<InternalState>) => InternalState
    comparePosition: (a: MessagePosition, b: MessagePosition) => number
    isReadingTimeline: (state: InternalState) => boolean
    lastReadingRows: Map<string, MessageWindowState>
    shouldRetainWindowMessage: (message: DecryptedMessage) => boolean
    updateState: (sessionId: string, updater: (previous: InternalState) => InternalState, immediate?: boolean) => void
    clearTailSyncRetry: (sessionId: string) => void
    scheduleTailSyncRetry: (sessionId: string) => void
    markMessageWindowForLatestReset: (sessionId: string, messages: DecryptedMessage[]) => void
}

export const mwHooks: MessageWindowHooks = {
    boundReadingTimeline: (s) => s,
    buildState: (p, u) => ({ ...p, ...u }),
    comparePosition: () => 0,
    isReadingTimeline: () => false,
    lastReadingRows: new Map<string, MessageWindowState>(),
    shouldRetainWindowMessage: () => true,
    updateState: () => {},
    clearTailSyncRetry: () => {},
    scheduleTailSyncRetry: () => {},
    markMessageWindowForLatestReset: () => {},
}
