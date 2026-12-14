import { createHash, randomUUID } from 'node:crypto'
import { getLiveReasoningStreamId, getTextLiveStreamId } from '@berry/protocol/messages'
import { stripLargeInlineImagePreview } from '../sync/attachmentPreviews'
import type { SyncEvent } from '../sync/syncEngine'
import type { VisibilityState } from '../visibility/visibilityTracker'
import type { VisibilityTracker } from '../visibility/visibilityTracker'
import { toSummaryOnlySessionUpdatedEvent } from '../web/clientSession'

export type SSESubscription = {
    id: string
    namespace: string
    all: boolean
    summaryOnly?: boolean
    streamDelta?: boolean
    sessionId: string | null
    machineId: string | null
}

export type ActiveStreamBaselineProvider = (
    namespace: string,
    sessionId: string | null,
    all: boolean
) => Array<Extract<SyncEvent, { type: 'stream-baseline' }>>

export type SSEBroadcastOptions = {
    /** Deliver only to legacy clients that did not opt into `streamDelta=1`. */
    legacyOnly?: boolean
}

type SSEConnection = SSESubscription & {
    send: (event: SyncEvent, eventId?: string, serializedEvent?: string) => void | Promise<void>
    sendHeartbeat: () => void | Promise<void>
    close?: () => void
    inflight: number
    inflightBytes: number
    pendingBytes: number
    /**
     * Non-null while events must be queued instead of written directly:
     * either a resumed connection is still writing its replay (live
     * broadcasts land here so replayed events keep their original order), or
     * a live connection fell behind (`inflight` above the hold threshold) and
     * further events are held so same-stream snapshots can merge.
     * `drainPending` flushes and clears it.
     */
    pending: Array<{ event: SyncEvent; eventId?: string; serialized: string }> | null
    /** Opted in to compact `stream-delta` / `stream-baseline` / `stream-end` frames (`streamDelta=1`). */
    streamDelta: boolean
    /** Last visibility observed for this connection (lazily refreshed on snapshot broadcasts). */
    visible: boolean
    /** Sessions already sent a hidden-marker this hidden period. */
    invalidatedWhileHidden: Set<string>
    /**
     * Opted in to `hold`: the hub ends this connection once its page has
     * been hidden for `HOLD_CLOSE_MS` (see `noteVisibility`).
     */
    hold: boolean
    /** When its page last went hidden, 0 while the page is visible. Only read for a `hold` connection. */
    hiddenSince: number
}

export type SSEResumeResult = {
    /** 'ok': `replay` holds every missed event; client may skip its resync. */
    resume: 'ok' | 'gap'
    replay: Array<{ event: SyncEvent; eventId: string; serialized: string }>
    /** Active in-flight stream baselines for `streamDelta=1` subscribers. */
    baselines: Array<{ event: Extract<SyncEvent, { type: 'stream-baseline' }>; serialized: string }>
}

/** How many broadcast events are kept for reconnect replay. */
const EVENT_BUFFER_CAPACITY = 512
/**
 * Byte budget for the replay buffer (sum of JSON-encoded events). Bounds
 * memory when large message payloads flow; evicting early just means older
 * cursors resync via REST like they always did.
 */
const EVENT_BUFFER_MAX_BYTES = 2 * 1024 * 1024
/**
 * Gap #4 fix: message-received events carry full message content and can
 * consume the entire replay ring during streaming bursts (one chatty session
 * evicts every other session's lifecycle events). Reserve at most half the
 * byte budget for message events; once the cap is hit, subsequent
 * message-received events are recorded as lightweight messages-invalidated
 * markers instead. A reconnecting client that replays a marker does a
 * targeted message refetch — far cheaper than the full REST resync a 'gap'
 * verdict triggers.
 */
const MESSAGE_EVENT_MAX_BYTES = EVENT_BUFFER_MAX_BYTES / 2

/**
 * Once a connection's pending queue grows past this many events (or bytes),
 * superseded live-stream snapshots in it are folded away: same streamId keeps
 * only the newest snapshot. Bounds a replay- or backlog-blocked connection's
 * memory and write volume during streaming bursts.
 */
const PENDING_COMPACT_MIN_EVENTS = 64
const PENDING_COMPACT_MIN_BYTES = 256 * 1024

/**
 * How long a `hold` connection's page stays hidden before the hub ends the
 * connection (checked when a heartbeat is due, so it happens somewhere in
 * the heartbeat interval after that).
 *
 * A phone that has put its browser away keeps the page hidden for minutes
 * before it suspends and stops acknowledging what is sent to it. Whatever
 * the hub writes to it after that waits in the socket, unacknowledged, and
 * the page's first request on waking queues behind it. Ending the connection
 * while the phone still acknowledges leaves nothing waiting: the page
 * reconnects when it is visible again, as after any drop. Short enough to
 * come well before that; long enough that a page hidden for a moment is
 * never bothered.
 */
const HOLD_CLOSE_MS = 10_000
/** Single-frame write timeout while draining a connection's pending queue (OPT-24c). */
const DEFAULT_DRAIN_WRITE_TIMEOUT_MS = 15_000

type RingEntry = {
    seq: number
    event: SyncEvent
    serialized: string
    bytes: number
    snapshotKey: string | null
    legacyOnly?: boolean
}

function isStreamDeltaEvent(event: SyncEvent): boolean {
    return event.type === 'stream-delta'
        || event.type === 'stream-baseline'
        || event.type === 'stream-end'
}

/**
 * Identity of the live stream a message-received event snapshots, or null for
 * every other event. Streaming agents re-send the whole growing buffer under
 * a stable stream id every few hundred milliseconds; every snapshot but the
 * newest of a stream is dead weight on any path that can skip it (replay and
 * backlogged delivery) because a newer snapshot is a strict superset.
 */
function liveSnapshotStreamKey(event: SyncEvent): string | null {
    if (event.type !== 'message-received') {
        return null
    }
    const content = event.message?.content
    const textStreamId = getTextLiveStreamId(content)
    if (textStreamId !== null) {
        return `${event.sessionId}\u0000text\u0000${textStreamId}`
    }
    const reasoningStreamId = getLiveReasoningStreamId(content)
    if (reasoningStreamId !== null) {
        return `${event.sessionId}\u0000reasoning\u0000${reasoningStreamId}`
    }
    return null
}

/** Drop superseded live-stream snapshots from a batch, keeping the newest per stream. */
function foldSnapshotBatch<T extends { event: SyncEvent }>(items: T[]): T[] {
    if (items.length < 2) {
        return items
    }
    const newestPerStream = new Map<string, number>()
    for (let i = 0; i < items.length; i++) {
        const key = liveSnapshotStreamKey(items[i]!.event)
        if (key !== null) {
            newestPerStream.set(key, i)
        }
    }
    if (newestPerStream.size === 0) {
        return items
    }
    let dropped = false
    const kept = items.filter((item, index) => {
        const key = liveSnapshotStreamKey(item.event)
        if (key === null || newestPerStream.get(key) === index) {
            return true
        }
        dropped = true
        return false
    })
    return dropped ? kept : items
}

export class SSEManager {
    private readonly connections: Map<string, SSEConnection> = new Map()
    private heartbeatTimer: NodeJS.Timeout | null = null
    private readonly heartbeatMs: number
    private readonly visibilityTracker: VisibilityTracker
    /**
     * Replay ring buffer. Event ids are `${epoch}:${seq}:${nsTag}`: the epoch
     * is per-process so a cursor from before a hub restart can never match a
     * fresh buffer, seq grows monotonically within the process, and nsTag
     * binds the cursor to the namespace it was issued under - a client whose
     * token swap changed its namespace must NOT resume from the old cursor
     * (its verdict would skip the resync the new namespace needs), even
     * though replay filtering alone would never leak foreign events.
     */
    private readonly epoch = randomUUID().slice(0, 8)
    private nextSeq = 1
    private readonly eventBuffer: RingEntry[] = []
    private eventBufferBytes = 0
    /** Running byte total of message-received entries currently in the ring. */
    private messageEventBytes = 0
    /** Highest seq evicted from the ring due to capacity or byte-budget overflow. */
    private lastEvictedSeq = 0
    /** Latest live-snapshot ring entry per stream key for O(1) in-place folding. */
    private readonly liveSnapshotEntries = new Map<string, RingEntry>()
    private readonly namespaceTags = new Map<string, string>()
    private readonly holdCloseMs: number
    private readonly drainWriteTimeoutMs: number
    private activeStreamBaselineProvider: ActiveStreamBaselineProvider | null = null

    constructor(
        heartbeatMs = 30_000,
        visibilityTracker: VisibilityTracker,
        options: { holdCloseMs?: number; drainWriteTimeoutMs?: number } = {}
    ) {
        this.heartbeatMs = heartbeatMs
        this.visibilityTracker = visibilityTracker
        this.holdCloseMs = options.holdCloseMs ?? HOLD_CLOSE_MS
        this.drainWriteTimeoutMs = options.drainWriteTimeoutMs ?? DEFAULT_DRAIN_WRITE_TIMEOUT_MS
    }

    setActiveStreamBaselineProvider(provider: ActiveStreamBaselineProvider | null): void {
        this.activeStreamBaselineProvider = provider
    }

    subscribe(options: {
        id: string
        namespace: string
        all?: boolean
        summaryOnly?: boolean
        streamDelta?: boolean
        sessionId?: string | null
        machineId?: string | null
        visibility?: VisibilityState
        /**
         * Ask the hub to end this connection once the page has been hidden
         * for a while (`HOLD_CLOSE_MS`) instead of keeping on writing to a
         * page nobody is looking at. The page reconnects when it is visible
         * again, as after any drop. The client has to report its visibility
         * (`POST /api/events/visibility`) and must not reconnect while it is
         * hidden.
         */
        hold?: boolean
        /** Last event id the client saw; enables replay instead of resync. */
        resumeFrom?: string | null
        send: (event: SyncEvent, eventId?: string, serializedEvent?: string) => void | Promise<void>
        sendHeartbeat: () => void | Promise<void>
        close?: () => void
    }): SSESubscription & SSEResumeResult {
        const subscription: SSEConnection = {
            id: options.id,
            namespace: options.namespace,
            all: Boolean(options.all),
            summaryOnly: Boolean(options.summaryOnly),
            streamDelta: Boolean(options.streamDelta),
            sessionId: options.sessionId ?? null,
            machineId: options.machineId ?? null,
            send: options.send,
            sendHeartbeat: options.sendHeartbeat,
            close: options.close,
            inflight: 0,
            inflightBytes: 0,
            pendingBytes: 0,
            pending: null,
            visible: options.visibility === 'visible',
            invalidatedWhileHidden: new Set(),
            hold: Boolean(options.hold),
            hiddenSince: (options.visibility ?? 'hidden') === 'hidden' ? Date.now() : 0
        }

        const { resume, replay } = this.resolveResume(subscription, options.resumeFrom ?? null)
        const baselines = subscription.streamDelta && !subscription.summaryOnly && this.activeStreamBaselineProvider
            ? this.activeStreamBaselineProvider(subscription.namespace, subscription.sessionId, subscription.all)
                .filter((event) => this.shouldSend(subscription, event))
                .map((event) => ({ event, serialized: JSON.stringify(event) }))
            : []
        if (replay.length > 0 || baselines.length > 0) {
            // Live broadcasts must not overtake the replay or initial baselines
            // the caller is about to write; queue them until drainPending.
            subscription.pending = []
        }

        this.connections.set(subscription.id, subscription)
        this.visibilityTracker.registerConnection(
            subscription.id,
            subscription.namespace,
            options.visibility ?? 'hidden'
        )
        this.ensureHeartbeat()
        return {
            id: subscription.id,
            namespace: subscription.namespace,
            all: subscription.all,
            summaryOnly: subscription.summaryOnly,
            streamDelta: subscription.streamDelta,
            sessionId: subscription.sessionId,
            machineId: subscription.machineId,
            resume,
            replay,
            baselines
        }
    }

    /**
     * Flush events queued while the caller was writing a replay (or while the
     * connection was held back as a laggard), then switch the connection to
     * direct delivery. Must be awaited after the replay has been written; a
     * no-op for connections that never queued. Each batch folds superseded
     * same-stream snapshots before it goes on the wire.
     */
    async drainPending(id: string): Promise<void> {
        const connection = this.connections.get(id)
        if (!connection) {
            return
        }
        while (connection.pending) {
            if (!this.hasSubscription(connection.id)) {
                connection.pending = null
                connection.pendingBytes = 0
                return
            }
            const batch = foldSnapshotBatch(connection.pending.splice(0))
            connection.pendingBytes = 0
            if (batch.length === 0) {
                // No await between this check and the assignment, so no
                // broadcast can slip into the queue and be dropped.
                connection.pending = null
                break
            }
            for (const item of batch) {
                if (!this.hasSubscription(connection.id)) {
                    connection.pending = null
                    connection.pendingBytes = 0
                    return
                }
                try {
                    await this.awaitDrainWrite(connection.send(item.event, item.eventId, item.serialized))
                } catch {
                    connection.pending = null
                    connection.pendingBytes = 0
                    if (this.hasSubscription(connection.id)) {
                        this.unsubscribe(connection.id)
                        connection.close?.()
                    }
                    return
                }
            }
        }
    }

    private awaitDrainWrite(result: void | Promise<void>): void | Promise<void> {
        if (!result || this.drainWriteTimeoutMs <= 0) {
            return result
        }
        return new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => {
                reject(new Error(`SSE drainPending write timed out after ${this.drainWriteTimeoutMs}ms`))
            }, this.drainWriteTimeoutMs)
            timer.unref?.()
            Promise.resolve(result).then(
                () => {
                    clearTimeout(timer)
                    resolve()
                },
                (error) => {
                    clearTimeout(timer)
                    reject(error)
                }
            )
        })
    }

    private namespaceTag(namespace: string): string {
        const cached = this.namespaceTags.get(namespace)
        if (cached) {
            return cached
        }
        const tag = createHash('sha256').update(`${this.epoch}|${namespace}`).digest('hex').slice(0, 8)
        this.namespaceTags.set(namespace, tag)
        return tag
    }

    private eventIdFor(seq: number, namespace: string): string {
        return `${this.epoch}:${seq}:${this.namespaceTag(namespace)}`
    }

    private resolveResume(connection: SSEConnection, resumeFrom: string | null): Omit<SSEResumeResult, 'baselines'> {
        if (!resumeFrom) {
            return { resume: 'gap', replay: [] }
        }
        const parts = resumeFrom.split(':')
        if (parts.length !== 3 || parts[0] !== this.epoch) {
            return { resume: 'gap', replay: [] }
        }
        if (parts[2] !== this.namespaceTag(connection.namespace)) {
            // Cursor was issued under a different namespace (token swap on the
            // same hub): its position says nothing about what THIS namespace
            // has missed, so force the full resync.
            return { resume: 'gap', replay: [] }
        }
        const seq = Number(parts[1])
        if (!Number.isSafeInteger(seq) || seq < 1 || seq >= this.nextSeq) {
            return { resume: 'gap', replay: [] }
        }
        if (seq < this.lastEvictedSeq) {
            // Events between the cursor and the buffer were evicted.
            return { resume: 'gap', replay: [] }
        }
        const replay: Array<{ event: SyncEvent; eventId: string; serialized: string }> = []
        // Replay folding: a reconnecting client that missed a streaming burst
        // does not need every intermediate snapshot of a stream — the newest
        // one is a strict superset of the older ones and the client collapses
        // rows by stream id anyway. Keep the newest per stream; the cursor
        // boundary above is computed from the untouched ring, so folding can
        // never turn an 'ok' into a silent gap (evicted events still force
        // the REST resync exactly as before).
        const supersededSlots = new Set<number>()
        const newestSnapshotSlot = new Map<string, number>()
        for (const entry of this.eventBuffer) {
            if (entry.legacyOnly && connection.streamDelta) {
                continue
            }
            if (entry.seq > seq && this.shouldSend(connection, entry.event)) {
                const snapshotKey = liveSnapshotStreamKey(entry.event)
                if (snapshotKey !== null) {
                    const previousSlot = newestSnapshotSlot.get(snapshotKey)
                    if (previousSlot !== undefined) {
                        supersededSlots.add(previousSlot)
                    }
                    newestSnapshotSlot.set(snapshotKey, replay.length)
                }
                const replayEvent = connection.summaryOnly && entry.event.type === 'session-updated'
                    ? toSummaryOnlySessionUpdatedEvent(entry.event)
                    : entry.event
                const replaySerialized = replayEvent === entry.event
                    ? entry.serialized
                    : JSON.stringify(replayEvent)
                replay.push({
                    event: replayEvent,
                    eventId: this.eventIdFor(entry.seq, connection.namespace),
                    serialized: replaySerialized
                })
            }
        }
        if (supersededSlots.size > 0) {
            return {
                resume: 'ok',
                replay: replay.filter((_item, index) => !supersededSlots.has(index))
            }
        }
        return { resume: 'ok', replay }
    }

    private recordEvent(event: SyncEvent, serialized: string, snapshotKey: string | null, legacyOnly = false): number {
        const seq = this.nextSeq++
        let ringEvent = event
        let ringSerialized = serialized
        let ringSnapshotKey = snapshotKey

        // In-place ring folding (OPT-24c): if an earlier live snapshot for the
        // same stream is still in the replay ring, drop it before checking the
        // 1 MiB message budget and appending the newest snapshot at the tail.
        // Because `lastEvictedSeq` only advances on true capacity/byte eviction,
        // folding never turns a valid cursor into a false gap and keeps the
        // ring ordered by ascending seq.
        if (snapshotKey !== null) {
            const existing = this.liveSnapshotEntries.get(snapshotKey)
            if (existing) {
                const idx = this.eventBuffer.indexOf(existing)
                if (idx !== -1) {
                    this.eventBuffer.splice(idx, 1)
                    this.eventBufferBytes -= existing.bytes
                    if (existing.event.type === 'message-received') {
                        this.messageEventBytes -= existing.bytes
                    }
                }
                this.liveSnapshotEntries.delete(snapshotKey)
            }
        }

        if (event.type === 'message-received') {
            if (this.messageEventBytes + serialized.length > MESSAGE_EVENT_MAX_BYTES) {
                // Message events consumed their byte budget share (streaming
                // burst). Record a lightweight marker so other sessions'
                // lifecycle events survive in the replay ring; a reconnecting
                // client does a targeted message refetch for the marker.
                ringEvent = {
                    type: 'messages-invalidated' as const,
                    sessionId: event.sessionId,
                    namespace: event.namespace
                }
                ringSerialized = JSON.stringify(ringEvent)
                ringSnapshotKey = null
            }
        }
        const bytes = ringSerialized.length
        const entry: RingEntry = {
            seq,
            event: ringEvent,
            serialized: ringSerialized,
            bytes,
            snapshotKey: ringSnapshotKey,
            ...(legacyOnly ? { legacyOnly: true } : {})
        }
        this.eventBuffer.push(entry)
        if (ringSnapshotKey !== null) {
            this.liveSnapshotEntries.set(ringSnapshotKey, entry)
        }

        this.eventBufferBytes += bytes
        if (ringEvent.type === 'message-received') {
            this.messageEventBytes += bytes
        }
        while (
            this.eventBuffer.length > EVENT_BUFFER_CAPACITY
            || (this.eventBufferBytes > EVENT_BUFFER_MAX_BYTES && this.eventBuffer.length > 1)
        ) {
            const evicted = this.eventBuffer.shift()
            if (evicted) {
                if (evicted.seq > this.lastEvictedSeq) {
                    this.lastEvictedSeq = evicted.seq
                }
                if (evicted.snapshotKey !== null && this.liveSnapshotEntries.get(evicted.snapshotKey) === evicted) {
                    this.liveSnapshotEntries.delete(evicted.snapshotKey)
                }
                this.eventBufferBytes -= evicted.bytes
                if (evicted.event.type === 'message-received') {
                    this.messageEventBytes -= evicted.bytes
                }
            }
        }
        return seq
    }

    unsubscribe(id: string): void {
        this.connections.delete(id)
        this.visibilityTracker.removeConnection(id)
        if (this.connections.size === 0) {
            this.stopHeartbeat()
        }
    }

    hasSubscription(id: string): boolean {
        return this.connections.has(id)
    }

    /**
     * A `hold` connection's page reported its visibility. Hidden: the count
     * towards ending the connection starts (see `HOLD_CLOSE_MS`). Visible
     * again before it is ended: the count stops and nothing else happens.
     * Any other connection is left alone.
     */
    noteVisibility(id: string, state: VisibilityState): void {
        const connection = this.connections.get(id)
        if (!connection || !connection.hold) {
            return
        }
        if (state === 'hidden') {
            if (connection.hiddenSince === 0) {
                connection.hiddenSince = Date.now()
            }
            return
        }
        connection.hiddenSince = 0
    }

    async sendToast(namespace: string, event: Extract<SyncEvent, { type: 'toast' }>): Promise<number> {
        let serialized: string | undefined
        const deliveries: Array<Promise<{ id: string; ok: boolean }>> = []
        for (const connection of this.connections.values()) {
            if (connection.namespace !== namespace) {
                continue
            }
            if (!this.visibilityTracker.isVisibleConnection(connection.id)) {
                continue
            }

            serialized ??= JSON.stringify(event)
            deliveries.push(
                Promise.resolve(connection.send(event, undefined, serialized))
                    .then(() => ({ id: connection.id, ok: true }))
                    .catch(() => ({ id: connection.id, ok: false }))
            )
        }

        if (deliveries.length === 0) {
            return 0
        }

        const results = await Promise.all(deliveries)
        let successCount = 0
        for (const result of results) {
            if (result.ok) {
                successCount += 1
                continue
            }
            this.unsubscribe(result.id)
        }

        return successCount
    }

    broadcast(event: SyncEvent, options?: SSEBroadcastOptions): void {
        const legacyOnly = options?.legacyOnly === true
        const deltaStreamEvent = isStreamDeltaEvent(event)
        let broadcastEvent = event
        if (event.type === 'message-received' && event.message) {
            const strippedMessage = stripLargeInlineImagePreview(event.message)
            if (strippedMessage !== event.message) {
                broadcastEvent = { ...event, message: strippedMessage }
            }
        }
        const serialized = JSON.stringify(broadcastEvent)
        // Computed once per broadcast: the live stream this event snapshots,
        // if any. Drives ring folding, hidden-connection, and laggard policies.
        const snapshotKey = liveSnapshotStreamKey(broadcastEvent)
        // Ephemeral stream-delta / baseline / end events bypass the durable
        // replay ring so token bursts never evict lifecycle events; reconnects
        // receive a fresh stream-baseline from ActiveStreamBuffer instead.
        const seq = deltaStreamEvent
            ? null
            : this.recordEvent(broadcastEvent, serialized, snapshotKey, legacyOnly)
        const eventBytes = serialized.length * 2
        let hiddenMarker: SyncEvent | null = null
        let hiddenMarkerSerialized = ''
        let summaryOnlyEvent: SyncEvent | null = null
        let summaryOnlySerialized = ''
        let summaryOnlyBytes = 0
        for (const connection of this.connections.values()) {
            if (legacyOnly && connection.streamDelta) {
                continue
            }
            if (!this.shouldSend(connection, broadcastEvent)) {
                continue
            }

            // The id is per-connection: same epoch and seq, but tagged with
            // the receiving namespace so the cursor stays bound to it.
            // Ephemeral delta frames omit id so Last-Event-ID stays anchored
            // on the last durable ring event.
            const eventId = seq !== null ? this.eventIdFor(seq, connection.namespace) : undefined

            if (
                ((broadcastEvent.type === 'message-received' && snapshotKey !== null)
                    || broadcastEvent.type === 'stream-delta')
                && !this.refreshVisibility(connection)
            ) {
                // Hidden connections get no live snapshots or stream deltas —
                // nobody is watching. One lightweight messages-invalidated
                // marker per session per hidden period tells the client its
                // window went stale (targeted refetch); the client's own
                // visibility resync closes the gap when the tab comes back,
                // and settled lines keep flowing as regular message-received.
                if (connection.invalidatedWhileHidden.has(broadcastEvent.sessionId)) {
                    continue
                }
                connection.invalidatedWhileHidden.add(broadcastEvent.sessionId)
                if (hiddenMarker === null) {
                    hiddenMarker = {
                        type: 'messages-invalidated',
                        sessionId: broadcastEvent.sessionId,
                        namespace: broadcastEvent.namespace
                    }
                    hiddenMarkerSerialized = JSON.stringify(hiddenMarker)
                }
                this.deliverTo(
                    connection,
                    hiddenMarker,
                    eventId,
                    hiddenMarkerSerialized,
                    hiddenMarkerSerialized.length * 2
                )
                continue
            }

            // Laggard live connection: earlier writes are still unresolved, so
            // this snapshot would pile onto a backlog. Hold this and further
            // events in the pending queue (order-preserving) where same-stream
            // snapshots can merge instead of amplifying; the last in-flight
            // write's completion drains the queue.
            if (
                snapshotKey !== null
                && connection.pending === null
                && (connection.inflight >= PENDING_COMPACT_MIN_EVENTS
                    || connection.inflightBytes >= PENDING_COMPACT_MIN_BYTES)
            ) {
                connection.pending = []
            }

            if (connection.summaryOnly && broadcastEvent.type === 'session-updated') {
                if (summaryOnlyEvent === null) {
                    summaryOnlyEvent = toSummaryOnlySessionUpdatedEvent(broadcastEvent)
                    if (summaryOnlyEvent === broadcastEvent) {
                        summaryOnlySerialized = serialized
                        summaryOnlyBytes = eventBytes
                    } else {
                        summaryOnlySerialized = JSON.stringify(summaryOnlyEvent)
                        summaryOnlyBytes = summaryOnlySerialized.length * 2
                    }
                }
                this.deliverTo(connection, summaryOnlyEvent, eventId, summaryOnlySerialized, summaryOnlyBytes)
                continue
            }

            this.deliverTo(connection, broadcastEvent, eventId, serialized, eventBytes)
        }
    }

    /**
     * Route one event to a connection: onto its pending queue while one is
     * active (replay or laggard hold, with backpressure compaction), else as
     * a direct write tracked against the in-flight caps.
     */
    private deliverTo(
        connection: SSEConnection,
        event: SyncEvent,
        eventId: string | undefined,
        serialized: string,
        eventBytes: number
    ): void {
        if (connection.pending) {
            if (connection.pending.length >= 4096 || connection.pendingBytes + eventBytes > 8 * 1024 * 1024) {
                this.unsubscribe(connection.id)
                connection.close?.()
                return
            }
            connection.pending.push({ event, eventId, serialized })
            connection.pendingBytes += eventBytes
            if (
                connection.pending.length >= PENDING_COMPACT_MIN_EVENTS
                || connection.pendingBytes >= PENDING_COMPACT_MIN_BYTES
            ) {
                this.compactPending(connection)
            }
            return
        }

        if (connection.inflight >= 4096 || connection.inflightBytes + eventBytes > 8 * 1024 * 1024) {
            this.unsubscribe(connection.id)
            connection.close?.()
            return
        }
        try {
            const result = connection.send(event, eventId, serialized)
            if (result) {
                connection.inflight++
                connection.inflightBytes += eventBytes
                void Promise.resolve(result).catch(() => {
                    this.unsubscribe(connection.id)
                    connection.close?.()
                }).finally(() => {
                    connection.inflight--
                    connection.inflightBytes -= eventBytes
                    // A laggard hold opened while writes were outstanding:
                    // the queue drains once the last one settles.
                    if (connection.inflight === 0 && connection.pending && connection.pending.length > 0) {
                        void this.drainPending(connection.id)
                    }
                })
            }
        } catch {
            this.unsubscribe(connection.id)
            connection.close?.()
        }
    }

    /** Fold superseded same-stream snapshots in a backlogged connection's pending queue. */
    private compactPending(connection: SSEConnection): void {
        const pending = connection.pending
        if (!pending || pending.length < 2) {
            return
        }
        const compacted = foldSnapshotBatch(pending)
        if (compacted === pending) {
            return
        }
        let bytesAfter = 0
        for (const item of compacted) {
            bytesAfter += item.serialized.length * 2
        }
        connection.pending = compacted
        connection.pendingBytes = bytesAfter
    }

    /**
     * Lazily sync the connection's cached visibility with the tracker. A
     * transition (either direction) starts a fresh hidden-marker budget: one
     * messages-invalidated per session per hidden period.
     */
    private refreshVisibility(connection: SSEConnection): boolean {
        const visible = this.visibilityTracker.isVisibleConnection(connection.id)
        if (visible !== connection.visible) {
            connection.visible = visible
            connection.invalidatedWhileHidden.clear()
        }
        return visible
    }

    stop(): void {
        this.stopHeartbeat()
        for (const id of this.connections.keys()) {
            this.visibilityTracker.removeConnection(id)
        }
        this.connections.clear()
    }

    private ensureHeartbeat(): void {
        if (this.heartbeatTimer || this.heartbeatMs <= 0) {
            return
        }

        this.heartbeatTimer = setInterval(() => {
            for (const connection of this.connections.values()) {
                if (connection.hold && !this.visibilityTracker.isVisibleConnection(connection.id)) {
                    if (connection.hiddenSince === 0) {
                        // Hidden without the hub having been told: count from now.
                        connection.hiddenSince = Date.now()
                    }
                    if (Date.now() - connection.hiddenSince >= this.holdCloseMs) {
                        // Nobody is looking at this page, and a phone that has
                        // put its browser away soon stops reading it too.
                        this.unsubscribe(connection.id)
                        connection.close?.()
                        continue
                    }
                }
                try {
                    const result = connection.sendHeartbeat()
                    if (result) {
                        void Promise.resolve(result).catch(() => {
                            if (this.hasSubscription(connection.id)) {
                                this.unsubscribe(connection.id)
                                connection.close?.()
                            }
                        })
                    }
                } catch {
                    if (this.hasSubscription(connection.id)) {
                        this.unsubscribe(connection.id)
                        connection.close?.()
                    }
                }
            }
        }, this.heartbeatMs)
    }

    private stopHeartbeat(): void {
        if (!this.heartbeatTimer) {
            return
        }

        clearInterval(this.heartbeatTimer)
        this.heartbeatTimer = null
    }

    private shouldSend(connection: SSEConnection, event: SyncEvent): boolean {
        if (event.type !== 'connection-changed') {
            const eventNamespace = event.namespace
            if (!eventNamespace || eventNamespace !== connection.namespace) {
                return false
            }
        }

        if (isStreamDeltaEvent(event)) {
            if (!connection.streamDelta) {
                return false
            }
            if ('sessionId' in event && connection.sessionId === event.sessionId) {
                return true
            }
            return connection.all && !connection.summaryOnly
        }

        if (event.type === 'message-received') {
            if (connection.sessionId === event.sessionId) {
                return true
            }
            if (connection.all) {
                if (connection.summaryOnly) {
                    return event.message?.scheduledAt != null
                }
                return true
            }
            return false
        }

        if (event.type === 'scheduled-matured') {
            return connection.all || connection.sessionId === event.sessionId
        }

        if (event.type === 'connection-changed') {
            return true
        }

        if (connection.all) {
            return true
        }

        if ('sessionId' in event && connection.sessionId === event.sessionId) {
            return true
        }

        if ('machineId' in event && connection.machineId === event.machineId) {
            return true
        }

        return false
    }
}
