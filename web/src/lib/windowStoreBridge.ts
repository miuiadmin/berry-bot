import type { ApiClient } from '@/api/client'
import type { DecryptedMessage, SyncEvent } from '@/types/api'
import { RECONCILE_MIN_LABELLED_ROWS } from '@/api/reconcilePage'

export type StreamDeltaEvent = Extract<SyncEvent, { type: 'stream-delta' }>
export type StreamBaselineEvent = Extract<SyncEvent, { type: 'stream-baseline' }>
export type StreamEndEvent = Extract<SyncEvent, { type: 'stream-end' }>
export type StreamDeltaOutcome = 'applied' | 'ignored' | 'gap'

export const INITIAL_PAGE_SIZE = 20

const WINDOW_STORAGE_PREFIX = 'berry:message-window:v3:'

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

export type MessageWindowBridge = {
    activateMessageWindow: (sessionId: string, options?: { reconcileAfterFirstPage?: boolean }) => void
    applyStreamBaseline: (sessionId: string, event: StreamBaselineEvent) => void
    applyStreamDelta: (sessionId: string, event: StreamDeltaEvent, api?: ApiClient | null) => StreamDeltaOutcome
    applyStreamEnd: (sessionId: string, event: StreamEndEvent, api?: ApiClient | null) => void
    clearMessageWindow: (sessionId: string) => void
    collectWindowInventory: () => MessageWindowInventory
    getMessageWindowEpoch: (sessionId: string) => number | null
    getReconcileManifestEpoch: (sessionId: string) => number | null
    ingestIncomingMessages: (sessionId: string, messages: DecryptedMessage[]) => void
    loadFullMessage: (api: ApiClient, sessionId: string, messageId: string) => Promise<DecryptedMessage | null>
    markMessagesConsumed: (sessionId: string, localIds: string[], invokedAt: number, steered?: boolean) => void
    markMessagesDispatching: (sessionId: string, localIds: string[]) => void
    markMessagesIndeterminate: (sessionId: string, localIds: string[]) => void
    /** What the agent said about a row: `held` (still queued), `absent` (proved never received), `unknown` (cannot say). */
    markMessagesVerified: (
        sessionId: string,
        verdicts: ReadonlyArray<{ localId: string; state: 'held' | 'absent' | 'unknown' }>
    ) => void
    markMessagesRequeued: (sessionId: string, localIds: string[]) => void
    noteSessionTap: (sessionId: string) => void
    observeTimelineStamp: (api: ApiClient, sessionId: string, stamp: unknown, current: () => boolean) => Promise<void>
    recoverWindowAfterGapResume: (api: ApiClient, sessionId: string) => Promise<void>
    removeOptimisticMessage: (sessionId: string, messageId: string) => void
    rewindMessageWindow: (sessionId: string, truncateFromLocalId: string) => void
    syncTailMessages: (api: ApiClient, sessionId: string, options?: { ensureAfterCurrent?: boolean }) => Promise<void>
    windowNeedsReconcile: (sessionId: string) => boolean
}

let bridge: MessageWindowBridge | null = null

export function registerMessageWindowBridge(impl: MessageWindowBridge): void {
    bridge = impl
}

export function isMessageWindowBridgeReady(): boolean {
    return bridge !== null
}

function readPersistedManifestEpoch(sessionId: string): number | null {
    try {
        const raw = typeof sessionStorage !== 'undefined'
            ? sessionStorage.getItem(`${WINDOW_STORAGE_PREFIX}${sessionId}`)
            : null
        if (!raw) return null
        const parsed = JSON.parse(raw) as {
            epoch?: unknown
            requiresLatestReset?: unknown
            newestPositionAt?: unknown
            newestPositionSeq?: unknown
            messages?: Array<{ rowHash?: unknown }>
        }
        if (typeof parsed.epoch !== 'number' || parsed.requiresLatestReset === true) return null
        if (typeof parsed.newestPositionAt !== 'number' || typeof parsed.newestPositionSeq !== 'number') return null
        if (!Array.isArray(parsed.messages)) return null
        let labelled = 0
        for (const msg of parsed.messages) {
            if (msg && msg.rowHash !== undefined) labelled += 1
        }
        return labelled >= RECONCILE_MIN_LABELLED_ROWS ? parsed.epoch : null
    } catch {
        return null
    }
}

export function activateMessageWindow(sessionId: string, options?: { reconcileAfterFirstPage?: boolean }): void {
    bridge?.activateMessageWindow(sessionId, options)
}

export function applyStreamBaseline(sessionId: string, event: StreamBaselineEvent): void {
    bridge?.applyStreamBaseline(sessionId, event)
}

export function applyStreamDelta(
    sessionId: string,
    event: StreamDeltaEvent,
    api?: ApiClient | null
): StreamDeltaOutcome {
    return bridge ? bridge.applyStreamDelta(sessionId, event, api) : 'ignored'
}

export function applyStreamEnd(
    sessionId: string,
    event: StreamEndEvent,
    api?: ApiClient | null
): void {
    bridge?.applyStreamEnd(sessionId, event, api)
}

export function loadFullMessage(
    api: ApiClient,
    sessionId: string,
    messageId: string
): Promise<DecryptedMessage | null> {
    return bridge ? bridge.loadFullMessage(api, sessionId, messageId) : Promise.resolve(null)
}

export function clearMessageWindow(sessionId: string): void {
    if (bridge) {
        bridge.clearMessageWindow(sessionId)
        return
    }
    try {
        if (typeof sessionStorage !== 'undefined') {
            sessionStorage.removeItem(`${WINDOW_STORAGE_PREFIX}${sessionId}`)
        }
    } catch {
        // fail-silent
    }
}

export function collectWindowInventory(): MessageWindowInventory {
    return bridge ? bridge.collectWindowInventory() : { sessionsHeld: 0, storageUsedBytes: 0, windows: [] }
}

export function getMessageWindowEpoch(sessionId: string): number | null {
    return bridge ? bridge.getMessageWindowEpoch(sessionId) : null
}

export function getReconcileManifestEpoch(sessionId: string): number | null {
    return bridge ? bridge.getReconcileManifestEpoch(sessionId) : readPersistedManifestEpoch(sessionId)
}

export function ingestIncomingMessages(sessionId: string, messages: DecryptedMessage[]): void {
    bridge?.ingestIncomingMessages(sessionId, messages)
}

export function markMessagesConsumed(sessionId: string, localIds: string[], invokedAt: number, steered?: boolean): void {
    bridge?.markMessagesConsumed(sessionId, localIds, invokedAt, steered)
}

export function markMessagesDispatching(sessionId: string, localIds: string[]): void {
    bridge?.markMessagesDispatching(sessionId, localIds)
}

export function markMessagesIndeterminate(sessionId: string, localIds: string[]): void {
    bridge?.markMessagesIndeterminate(sessionId, localIds)
}

export function markMessagesVerified(
    sessionId: string,
    verdicts: ReadonlyArray<{ localId: string; state: 'held' | 'absent' | 'unknown' }>
): void {
    bridge?.markMessagesVerified(sessionId, verdicts)
}

export function markMessagesRequeued(sessionId: string, localIds: string[]): void {
    bridge?.markMessagesRequeued(sessionId, localIds)
}

export function noteSessionTap(sessionId: string): void {
    bridge?.noteSessionTap(sessionId)
}

export function observeTimelineStamp(api: ApiClient, sessionId: string, stamp: unknown, current: () => boolean): void {
    // Neither a lazy schema load nor a failed recovery should break the live stream.
    void bridge?.observeTimelineStamp(api, sessionId, stamp, current).catch(() => {})
}

export function recoverWindowAfterGapResume(api: ApiClient, sessionId: string): Promise<void> {
    return bridge ? bridge.recoverWindowAfterGapResume(api, sessionId) : Promise.resolve()
}

export function removeOptimisticMessage(sessionId: string, messageId: string): void {
    bridge?.removeOptimisticMessage(sessionId, messageId)
}

export function rewindMessageWindow(sessionId: string, truncateFromLocalId: string): void {
    bridge?.rewindMessageWindow(sessionId, truncateFromLocalId)
}

export function syncTailMessages(api: ApiClient, sessionId: string, options?: { ensureAfterCurrent?: boolean }): Promise<void> {
    return bridge ? bridge.syncTailMessages(api, sessionId, options) : Promise.resolve()
}

export function windowNeedsReconcile(sessionId: string): boolean {
    return bridge ? bridge.windowNeedsReconcile(sessionId) : false
}
