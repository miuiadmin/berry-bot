/**
 * Core event projection + live subscription adapter (W1.5 §5.6).
 *
 * Maps the Rust hub's live BerryEvent payloads (as delivered through
 * `BerryCoreBridge.onBerryEvent`, after the wasm core has ingested them) into
 * the legacy `SyncEvent` shapes the old Web's `useSSE` data pipeline already
 * knows how to apply:
 *
 *   P0 covered here:
 *     - connection-changed / heartbeat (synthetic, subscription-level)
 *     - session-added / session-updated / session-removed (global list diff)
 *     - stream-baseline / stream-delta / stream-end (text + reasoning,
 *       UTF-16 offsets recomputed from the full core stream text)
 *     - message-received (settled assistant line + localId echo)
 *     - messages-consumed / messages-indeterminate / messages-requeued /
 *       message-cancelled / delivery-verified / prompt-wait-changed
 *     - session-updated patches for turn.*, session.state.changed,
 *       session.mode.changed, session.title.changed, tool.* (derivedToolWork),
 *       permission.* / question.* (versioned agentState), plan.updated (todos),
 *       background.* (counts/tasks)
 *     - a lost place in the live stream (`needs_resync` / `stream_desync`) is a
 *       stream gap to the old Web, which recovers from its tail; a resync never
 *       empties the window
 *
 *   W1.6 adds:
 *     - goal.* / goal.command (legacy thread-goal events), error.* folded into
 *       one error row per session (occurred → retry → resolved), context
 *       compaction.*, usage.* (codex token_count feeding latestUsage),
 *       usage.rate_limit (limit-reached/limit-warning), subagent.* (agent-run
 *       cards), workflow.*, artifact.*, notice (toast), background.attention
 *       (toast), session.settings.changed (whitelisted patch);
 *     - tool.* synthesizes legacy tool_use/tool_result timeline rows from the
 *       new ToolCallRecord (and snapshot `tools` are replayed at open/resync);
 *     - turn.ended closes any stream the settled event left open; duplicate
 *       event frames (same epoch+seq+type) and late deltas after a settled
 *       stream are ignored.
 *
 * This module only imports pure projections and types; it never loads wasm or
 * touches the old ApiClient.
 */

import { AGENT_MESSAGE_PAYLOAD_TYPE } from '@berry/protocol'
import type { SyncEvent } from '@/types/api'
import {
    isRecord,
    noticeLineId,
    projectArtifactImage,
    projectCoreMessage,
    projectSession,
    projectThreadGoal,
    projectToolCallMessage,
    projectToolImages,
    projectToolResultMessage
} from './projections'
import type {
    CoreSessionViewModel,
    LegacyTodoItem,
    NormalizedSessionDto,
    NormalizedSessionView,
    PlanEntryLike
} from './projections'
import { isTranscriptEventType, noteTranscriptEvent, transcriptSeqOf } from './transcript'
import type { BerryCoreBridge, ConnectionChangeListener, StateChange, StateChangeListener } from './index'
import { errorMessage } from '@/core/transport'

const PERMISSION_MODES = new Set([
    'default', 'acceptEdits', 'auto', 'bypassPermissions', 'plan', 'ask', 'debug',
    'autoReview', 'read-only', 'safe-yolo', 'yolo', 'request-review', 'always-proceed'
])

const OPEN_TOOL_STATUSES = new Set(['pending', 'in_progress', 'awaiting_approval'])
const ACTIVE_BACKGROUND_STATUSES = new Set(['running', 'monitoring', 'waiting', 'blocked'])

export * from './eventsFormatters'
import {
    backgroundTasksFromView, consumeTimelineChanges, epochSeconds, finiteNumber, formatErrorRecord, nonEmptyString,
    projectRateLimitEvent, streamDeltaTaken, streamKindOf, subagentEventData,
    subagentToolAgentId, subagentToolTraceRows, todoFromEntry, usageTokenCountEnvelope,
    type CoreEventHubDiagnostics, type CoreEventHubOptions, type EventListener, type GapListener, type StreamTrackerEntry,
} from './eventsFormatters'
import { handleArtifactEvent, handleNoticeEvent, handleWorkflowEvent, syncHistoricalSynthetic } from './eventsSynthetic'

export class CoreEventHub {
    readonly diagnostics: CoreEventHubDiagnostics = {
        unmappedEventTypes: new Map(),
        noopEventTypes: new Map()
    }
    private readonly bridge: BerryCoreBridge
    private readonly now: () => number
    private readonly listeners = new Set<EventListener>()
    private readonly gapListeners = new Set<GapListener>()
    private readonly streamTexts = new Map<string, Map<string, StreamTrackerEntry>>()
    private readonly openedSessions = new Set<string>()
    private readonly seenEvents = new Map<string, Set<string>>()
    private readonly settledStreams = new Map<string, Map<string, number>>()
    private readonly syntheticFingerprints = new Map<string, Map<string, string>>()
    private readonly syntheticCreatedAt = new Map<string, Map<string, number>>()
    private readonly latestError = new Map<string, { errorId: string | null; syntheticId: string }>()
    private readonly compactionSummaries = new Map<string, Map<string, string>>()
    private readonly goalIds = new Map<string, string>()
    /** Last time an opened session was told about a live stream gap (per session), for throttling. */
    private readonly streamGapEmittedAt = new Map<string, number>()
    private started = false
    private unsubscribers: Array<() => void> = []

    constructor(options: CoreEventHubOptions) {
        this.bridge = options.bridge
        this.now = options.now ?? (() => Date.now())
    }

    start(): void {
        if (this.started) return
        this.started = true
        this.unsubscribers = [
            this.bridge.onBerryEvent((sessionId, event, applied) => {
                this.handleBerryEvent(sessionId, event, applied)
            }),
            this.bridge.onStateChange((changes) => this.handleStateChanges(changes))
        ]
    }

    stop(): void {
        if (!this.started) return
        this.started = false
        for (const unsub of this.unsubscribers) {
            try { unsub() } catch { /* ignore */ }
        }
        this.unsubscribers = []
    }

    onEvent(listener: EventListener): () => void {
        this.listeners.add(listener)
        return () => { this.listeners.delete(listener) }
    }

    onStreamGap(listener: GapListener): () => void {
        this.gapListeners.add(listener)
        return () => { this.gapListeners.delete(listener) }
    }

    /** Called by a full-session subscription after the snapshot+subscribe sequence succeeded. */
    markOpen(sessionId: string): void {
        this.openedSessions.add(sessionId)
        const vm = this.viewFor(sessionId)
        this.resetStreamTrackers(sessionId, vm)
        this.syncHistoricalSynthetic(sessionId, vm)
    }

    markClosed(sessionId: string): void {
        this.openedSessions.delete(sessionId)
        try { this.bridge.dropTimelinePresenter(sessionId) } catch { /* optional */ }
        this.streamGapEmittedAt.delete(sessionId)
        this.streamTexts.delete(sessionId)
        this.seenEvents.delete(sessionId)
        this.settledStreams.delete(sessionId)
        this.syntheticFingerprints.delete(sessionId)
        this.syntheticCreatedAt.delete(sessionId)
        this.latestError.delete(sessionId)
        this.compactionSummaries.delete(sessionId)
        this.goalIds.delete(sessionId)
    }

    /** Re-seed stream trackers from a freshly loaded snapshot view. */
    private resetStreamTrackers(sessionId: string, vm: CoreSessionViewModel | null): void {
        const tracker = this.streamMap(sessionId)
        tracker.clear()
        for (const stream of vm?.raw.streams ?? []) {
            if (typeof stream.streamId === 'string' && stream.streamId.length > 0) {
                tracker.set(stream.streamId, {
                    kind: streamKindOf(stream.kind),
                    text: typeof stream.text === 'string' ? stream.text : '',
                    // Seeded from the snapshot — the old window has not seen a
                    // baseline for it yet (emit one before the first delta).
                    announced: false
                })
            }
        }
    }

    /**
     * Emit an event supplied outside the BerryEvent mapping (the facade uses it
     * for the synthetic `messages-consumed` acknowledgement of a directly
     * dispatched prompt, which the Rust hub does not append as `prompt.consumed`).
     */
    publish(event: SyncEvent): void {
        this.emit(event)
    }

    private emit(event: SyncEvent): void {
        for (const listener of [...this.listeners]) {
            try {
                listener(event)
            } catch {
                /* listener errors must not break the transport */
            }
        }
    }

    /** A row handed over as it arrives carries the journal position of the event that produced it: the old
     *  Web takes a rendered row's revision as reading, so a chat followed at its tail stays read. */
    private emitReceived(sessionId: string, projected: ReturnType<typeof projectCoreMessage>, event: Record<string, unknown>): void {
        const seq = this.eventSeq(event)
        this.emit({
            type: 'message-received',
            sessionId,
            message: seq > 0 ? { ...projected, contentRevision: seq } : projected
        } as unknown as SyncEvent)
    }

    private emitGap(sessionId: string): void {
        for (const listener of [...this.gapListeners]) {
            try {
                listener(sessionId)
            } catch {
                /* ignore */
            }
        }
    }

    /** How often one opened session's live stream gap is told to its subscribers. */
    private static readonly STREAM_GAP_INTERVAL_MS = 1_500

    private emitStreamGapThrottled(sessionId: string): void {
        const now = this.now()
        const last = this.streamGapEmittedAt.get(sessionId)
        if (last !== undefined && now - last < CoreEventHub.STREAM_GAP_INTERVAL_MS) return
        this.streamGapEmittedAt.set(sessionId, now)
        this.emitGap(sessionId)
    }

    private streamMap(sessionId: string): Map<string, StreamTrackerEntry> {
        let map = this.streamTexts.get(sessionId)
        if (!map) {
            map = new Map()
            this.streamTexts.set(sessionId, map)
        }
        return map
    }

    private viewFor(sessionId: string): CoreSessionViewModel | null {
        const vm = this.bridge.view(sessionId)
        return vm && vm.sessionId === sessionId ? vm : null
    }

    private eventSeq(event: Record<string, unknown>): number {
        const seq = finiteNumber(event.seq)
        return seq !== null && seq >= 0 ? Math.trunc(seq) : 0
    }

    private eventTimestamp(event: Record<string, unknown>): number {
        return finiteNumber(event.timestamp) ?? this.now()
    }

    private countUnmapped(type: string): void {
        this.diagnostics.unmappedEventTypes.set(type, (this.diagnostics.unmappedEventTypes.get(type) ?? 0) + 1)
    }

    private countNoop(type: string): void {
        this.diagnostics.noopEventTypes.set(type, (this.diagnostics.noopEventTypes.get(type) ?? 0) + 1)
    }

    private syntheticMap(sessionId: string): Map<string, string> {
        let map = this.syntheticFingerprints.get(sessionId)
        if (!map) {
            map = new Map()
            this.syntheticFingerprints.set(sessionId, map)
        }
        return map
    }

    private syntheticCreatedMap(sessionId: string): Map<string, number> {
        let map = this.syntheticCreatedAt.get(sessionId)
        if (!map) {
            map = new Map()
            this.syntheticCreatedAt.set(sessionId, map)
        }
        return map
    }

    private compactionMap(sessionId: string): Map<string, string> {
        let map = this.compactionSummaries.get(sessionId)
        if (!map) {
            map = new Map()
            this.compactionSummaries.set(sessionId, map)
        }
        return map
    }

    private settledSeqs(sessionId: string): Map<string, number> {
        let map = this.settledStreams.get(sessionId)
        if (!map) {
            map = new Map()
            this.settledStreams.set(sessionId, map)
        }
        return map
    }

    private clearSynthetic(sessionId: string): void {
        this.syntheticFingerprints.delete(sessionId)
        this.syntheticCreatedAt.delete(sessionId)
        this.latestError.delete(sessionId)
        // compaction summaries are kept: a resync should still know the
        // summary text for the completion event.
    }

    /**
     * Emit a synthetic legacy `message-received` row, deduped by stable id +
     * content fingerprint so replayed/duplicate events and snapshot resyncs
     * do not duplicate or churn the old message window. The first observed
     * createdAt for an id is preserved across content updates.
     */
    private emitSyntheticMessage(
        sessionId: string,
        id: string,
        createdAt: number,
        content: Record<string, unknown>,
        options: { text?: string | null } = {}
    ): boolean {
        let fingerprint: string
        try {
            fingerprint = JSON.stringify(content)
        } catch {
            fingerprint = String(id)
        }
        const fingerprints = this.syntheticMap(sessionId)
        if (fingerprints.get(id) === fingerprint) return false
        fingerprints.set(id, fingerprint)
        const createdMap = this.syntheticCreatedMap(sessionId)
        let seatedAt = createdMap.get(id)
        if (seatedAt === undefined) {
            seatedAt = createdAt
            createdMap.set(id, seatedAt)
        }
        // Rendered like any other row: it carries the transcript position it
        // was produced at, so reading it counts.
        const contentRevision = transcriptSeqOf(this.bridge, sessionId)
        this.emit({
            type: 'message-received',
            sessionId,
            message: {
                id,
                seq: null,
                localId: null,
                content,
                createdAt: seatedAt,
                invokedAt: null,
                role: 'assistant',
                text: options.text ?? null,
                ...(contentRevision !== null ? { contentRevision } : {})
            }
        } as unknown as SyncEvent)
        return true
    }

    private legacyEventEnvelope(data: Record<string, unknown>): Record<string, unknown> {
        return { role: 'agent', content: { type: 'event', data } }
    }

    // -----------------------------------------------------------------------
    // StateChange path: resync / invalidation signals only
    // -----------------------------------------------------------------------

    handleStateChanges(changes: StateChange[]): void {
        consumeTimelineChanges(this.bridge, this.openedSessions, changes)
        for (const change of changes) {
            const sessionId = typeof change.sessionId === 'string' ? change.sessionId : ''
            if (!sessionId) continue
            if (change.type === 'needs_resync' || change.type === 'stream_desync') {
                // The core lost its place in the live stream: events it did not
                // see, or a stream whose offsets do not line up. That is a
                // stream gap and nothing against the rows the window holds —
                // they come from the hub's pages — so the window is asked for
                // its tail, as after any gap. It is not emptied for it: emptied
                // and rebuilt on every notice, the page went blank and came
                // back for each delta of a stream that stayed out of step.
                // A live stream that streams out of step tells this on every
                // delta; the tail ask it causes is the same one, so a stream
                // gap is announced at most once per interval while a log gap
                // (`seq_gap`) is announced at once.
                if (!this.openedSessions.has(sessionId)) continue
                const reason = typeof change.reason === 'string' ? change.reason : ''
                const streamGap = change.type === 'stream_desync'
                    || change.type === 'needs_resync' && reason.startsWith('stream_offset_mismatch')
                if (streamGap) this.emitStreamGapThrottled(sessionId)
                else {
                    this.streamGapEmittedAt.set(sessionId, this.now())
                    this.emitGap(sessionId)
                }
                continue
            }
            if (change.type === 'snapshot_applied') {
                if (!this.openedSessions.has(sessionId)) continue
                // A fresh snapshot replaces derived state: close the old
                // window's live stream rows (or they keep spinning after the
                // core has rebuilt), settle tracker state, drop synthetic
                // fingerprints so tools/goal/errors re-project, push the new
                // turn/thinking state into the detail cache, and ask the
                // mounted window to catch its tail up.
                const vm = this.viewFor(sessionId)
                for (const [streamId, entry] of [...this.streamMap(sessionId).entries()]) {
                    this.emit({
                        type: 'stream-end',
                        sessionId,
                        streamId,
                        kind: entry.kind,
                        reason: 'resync'
                    } as unknown as SyncEvent)
                }
                this.resetStreamTrackers(sessionId, vm)
                this.settledStreams.delete(sessionId)
                this.clearSynthetic(sessionId)
                this.syncHistoricalSynthetic(sessionId, vm)
                if (vm) {
                    this.emitSessionPatch(sessionId, {
                        active: vm.session.active,
                        thinking: vm.session.thinking,
                        activeAt: vm.session.activeAt,
                        activeTurnStartedAt: vm.session.activeTurnStartedAt ?? null,
                        updatedAt: Math.max(vm.session.updatedAt, this.now()),
                        contentRevision: vm.session.contentRevision,
                        agentState: { version: this.agentVersion(vm), value: vm.agentState }
                    })
                }
                this.emitGap(sessionId)
            }
        }
    }

    // -----------------------------------------------------------------------
    // Raw BerryEvent path
    // -----------------------------------------------------------------------

    handleBerryEvent(sessionId: string, event: Record<string, unknown>, applied?: StateChange[]): void {
        if (!sessionId || !isRecord(event)) return
        const payload = isRecord(event.payload) ? event.payload : null
        if (!payload || typeof payload.type !== 'string') return
        const type = payload.type
        const epoch = finiteNumber(event.epoch)
        const seq = finiteNumber(event.seq)
        if (epoch !== null && seq !== null) {
            let seen = this.seenEvents.get(sessionId)
            if (!seen) {
                seen = new Set()
                this.seenEvents.set(sessionId, seen)
            }
            const key = `${Math.trunc(epoch)}:${Math.trunc(seq)}:${type}`
            if (seen.has(key)) return
            seen.add(key)
        }
        if (isTranscriptEventType(type) && epoch !== null && seq !== null) {
            noteTranscriptEvent(this.bridge, sessionId, epoch, seq)
        }
        try {
            switch (type) {
                case 'message.snapshot':
                case 'thinking.snapshot':
                    this.handleStreamSnapshot(sessionId, payload, event)
                    return
                case 'message.delta':
                case 'thinking.delta':
                    this.handleStreamDelta(sessionId, payload, event, applied)
                    return
                case 'message.settled':
                case 'thinking.settled':
                    this.handleStreamSettled(sessionId, payload, event, type === 'thinking.settled')
                    return
                case 'tool.started':
                case 'tool.updated':
                case 'tool.output':
                case 'tool.diff':
                case 'tool.completed':
                case 'tool.failed':
                case 'tool.cancelled':
                case 'command.started':
                case 'command.completed':
                    this.handleToolEvent(sessionId, event, payload)
                    return
                case 'permission.requested':
                case 'permission.resolved':
                case 'permission.cancelled':
                case 'question.requested':
                case 'question.resolved':
                case 'question.cancelled':
                    this.handlePermissionQuestionEvent(sessionId, event)
                    return
                case 'turn.started':
                case 'turn.updated':
                case 'turn.ended':
                case 'session.state.changed':
                case 'agent.status.changed':
                    this.handleTurnEvent(sessionId, event, type)
                    return
                case 'session.mode.changed':
                    this.handleModeChanged(sessionId, payload, event)
                    return
                case 'session.title.changed':
                    this.handleTitleChanged(sessionId, payload, event)
                    return
                case 'session.tasks.changed':
                    // The hub's scheduler moved a task on (a run sent, taken
                    // or skipped; a task paused, resumed, edited or deleted):
                    // the old web refetches the session's tasks.
                    this.emit({ type: 'session-tasks-changed', sessionId } as unknown as SyncEvent)
                    return
                case 'session.settings.changed':
                case 'session.commands.changed':
                    this.handleSessionSettingsEvent(sessionId, payload, event)
                    return
                case 'session.config.changed':
                case 'session.model.changed':
                    this.handleSessionConfigChanged(sessionId, payload, event)
                    return
                case 'prompt.consumed':
                case 'prompt.steered':
                case 'prompt.indeterminate':
                case 'prompt.cancelled':
                case 'prompt.requeued':
                case 'prompt.delivery_verified':
                case 'prompt.wait_changed':
                case 'prompt.queued':
                    this.handlePromptEvent(sessionId, payload, event)
                    return
                case 'plan.updated':
                case 'plan.removed':
                    this.handlePlanEvent(sessionId, payload, event)
                    return
                case 'goal.command':
                case 'goal.updated':
                case 'goal.cleared':
                    this.handleGoalEvent(sessionId, payload, event)
                    return
                case 'background.started':
                case 'background.updated':
                case 'background.finished':
                case 'background.snapshot':
                case 'background.lost':
                case 'background.attention':
                    this.handleBackgroundEvent(sessionId, payload, event, type)
                    return
                case 'error.occurred':
                case 'error.retry':
                case 'error.resolved':
                    this.handleErrorEvent(sessionId, payload, event)
                    return
                case 'context.compaction.started':
                case 'context.compaction.summary':
                case 'context.compaction.completed':
                case 'context.compaction.failed':
                    this.handleCompactionEvent(sessionId, payload, event)
                    return
                case 'usage.updated':
                case 'usage.round_summary':
                case 'usage.rate_limit':
                case 'usage.thinking':
                    this.handleUsageEvent(sessionId, payload, event)
                    return
                case 'subagent.started':
                case 'subagent.updated':
                case 'subagent.completed':
                case 'subagent.failed':
                case 'subagent.cancelled':
                    this.handleSubagentEvent(sessionId, payload, event)
                    return
                case 'workflow.started':
                case 'workflow.updated':
                case 'workflow.backgrounded':
                case 'workflow.completed':
                case 'workflow.failed':
                case 'workflow.cancelled':
                case 'workflow.removed':
                    this.handleWorkflowEvent(sessionId, payload, event)
                    return
                case 'artifact.image':
                case 'artifact.diff':
                case 'artifact.file':
                    this.handleArtifactEvent(sessionId, payload, event)
                    return
                case 'notice':
                    this.handleNoticeEvent(sessionId, payload, event, epoch, seq)
                    return
                default:
                    this.countUnmapped(type)
                    return
            }
        } catch {
            // A malformed payload must never break the live subscription.
            this.countUnmapped(`${type}:error`)
        }
    }

    private handleStreamSnapshot(sessionId: string, payload: Record<string, unknown>, event: Record<string, unknown>): void {
        const stream = isRecord(payload.stream) ? payload.stream : {}
        const streamId = nonEmptyString(stream.streamId)
        if (!streamId) return
        const kind = streamKindOf(stream.kind)
        const text = typeof payload.text === 'string' ? payload.text : ''
        // An explicit snapshot means this stream id is live again (a rewind or
        // retry can reuse it after a prior settlement).
        this.settledSeqs(sessionId).delete(`${kind}:${streamId}`)
        this.streamMap(sessionId).set(streamId, { kind, text, announced: true })
        this.emit({
            type: 'stream-baseline',
            sessionId,
            streamId,
            kind,
            seq: this.eventSeq(event),
            offset: 0,
            text,
            createdAt: this.eventTimestamp(event)
        } as unknown as SyncEvent)
    }

    private handleStreamDelta(
        sessionId: string,
        payload: Record<string, unknown>,
        event: Record<string, unknown>,
        applied?: StateChange[]
    ): void {
        const stream = isRecord(payload.stream) ? payload.stream : {}
        const streamId = nonEmptyString(stream.streamId)
        if (!streamId) return
        const kind = streamKindOf(stream.kind)
        const tracker = this.streamMap(sessionId)
        const previous = tracker.get(streamId)
        const settledAt = this.settledSeqs(sessionId).get(`${kind}:${streamId}`)
        if (!previous && settledAt !== undefined && this.eventSeq(event) <= settledAt) {
            // A late/duplicate delta for a stream that already settled must not
            // reopen a live bubble in the old window. A later seq for the same
            // id is a new stream (a restarted runner numbering streams again).
            return
        }
        // What the core holds of the stream now. The core answers each frame with what it took
        // of it (`stream_delta`), and then the text is what was announced plus that delta: read
        // so, a delta costs nothing of the view, which is written out and parsed whole on every
        // read (645 KB for a heavy session, and a turn asks thousands of times). A frame whose
        // answer has no delta of this stream changed nothing and says nothing. Only a caller
        // that brings no answer at all has the view read for it.
        const taken = applied === undefined ? undefined : streamDeltaTaken(applied, sessionId, streamId)
        if (applied !== undefined && taken === undefined) return
        let fullText: string | null
        if (taken === undefined) {
            const viewStream = this.viewFor(sessionId)?.raw.streams
                .find((entry) => entry.streamId === streamId) ?? null
            fullText = viewStream && typeof viewStream.text === 'string' ? viewStream.text : null
        } else {
            fullText = (previous?.text ?? '') + taken
        }

        if (fullText !== null) {
            if (!previous) {
                tracker.set(streamId, { kind, text: fullText, announced: true })
                if (fullText.length > 0) {
                    this.emit({
                        type: 'stream-baseline',
                        sessionId,
                        streamId,
                        kind,
                        seq: this.eventSeq(event),
                        offset: 0,
                        text: fullText,
                        createdAt: this.eventTimestamp(event)
                    } as unknown as SyncEvent)
                }
                return
            }
            if (!previous.announced) {
                // A stream that was already active at snapshot time: make the
                // old window aware of its prefix before applying the delta.
                tracker.set(streamId, { kind, text: previous.text, announced: true })
                if (previous.text.length > 0) {
                    this.emit({
                        type: 'stream-baseline',
                        sessionId,
                        streamId,
                        kind: previous.kind,
                        seq: this.eventSeq(event),
                        offset: 0,
                        text: previous.text,
                        createdAt: this.eventTimestamp(event)
                    } as unknown as SyncEvent)
                }
            }
            const announcedPrev = tracker.get(streamId) ?? previous
            if (announcedPrev.kind !== kind || !fullText.startsWith(announcedPrev.text)) {
                tracker.set(streamId, { kind, text: fullText, announced: true })
                this.emit({
                    type: 'stream-baseline',
                    sessionId,
                    streamId,
                    kind,
                    seq: this.eventSeq(event),
                    offset: 0,
                    text: fullText,
                    createdAt: this.eventTimestamp(event)
                } as unknown as SyncEvent)
                return
            }
            if (fullText.length === announcedPrev.text.length) return
            // Slice the authoritative full text by UTF-16 length (the old
            // message-window-store compares offsets in UTF-16 code units,
            // while the core's own offsets count Unicode scalars).
            const offset = announcedPrev.text.length
            const delta = fullText.slice(offset)
            tracker.set(streamId, { kind, text: fullText, announced: true })
            this.emit({
                type: 'stream-delta',
                sessionId,
                streamId,
                kind,
                seq: this.eventSeq(event),
                offset,
                delta
            } as unknown as SyncEvent)
            return
        }

        // Fallback when the view has no full stream text: use the payload
        // delta directly (may force a tail sync on the old store, which heals).
        const rawDelta = typeof payload.delta === 'string' ? payload.delta : ''
        const offset = previous ? previous.text.length : 0
        tracker.set(streamId, { kind, text: (previous?.text ?? '') + rawDelta, announced: true })
        if (rawDelta.length > 0) {
            this.emit({
                type: 'stream-delta',
                sessionId,
                streamId,
                kind,
                seq: this.eventSeq(event),
                offset,
                delta: rawDelta
            } as unknown as SyncEvent)
        }
    }

    private handleStreamSettled(
        sessionId: string,
        payload: Record<string, unknown>,
        event: Record<string, unknown>,
        reasoning: boolean
    ): void {
        const stream = isRecord(payload.stream) ? payload.stream : {}
        const streamId = nonEmptyString(stream.streamId)
        if (!streamId) return
        const kind: 'text' | 'reasoning' = reasoning ? 'reasoning' : 'text'
        const streamKey = `${kind}:${streamId}`
        const settled = this.settledSeqs(sessionId)
        const settledSeq = this.eventSeq(event)
        const settledBefore = settled.get(streamKey)
        if (settledBefore !== undefined && settledSeq <= settledBefore) {
            // Duplicate settled frame for an already-settled stream. A later
            // seq for the same id is a new block after a runner restart.
            this.streamMap(sessionId).delete(streamId)
            return
        }
        settled.set(streamKey, settledSeq)
        const finalText = typeof payload.finalText === 'string'
            ? payload.finalText
            : (typeof payload.text === 'string' ? payload.text : '')
        const itemId = nonEmptyString(payload.itemId)
        const timestamp = this.eventTimestamp(event)

        if (!reasoning) {
            const vm = this.viewFor(sessionId)
            const messages = vm?.raw.messages ?? []
            const found = (itemId ? messages.find((m) => m.id === itemId) : undefined)
                ?? [...messages].reverse().find((m) => m.streamId === streamId)
            if (found) {
                this.emitReceived(sessionId, projectCoreMessage(found, { now: this.now() }), event)
            } else if (finalText.length > 0 || itemId) {
                // The core timeline row may not have landed yet (or the event
                // is synthetic): still surface the settled text.
                this.emitReceived(sessionId, projectCoreMessage({
                    id: itemId ?? streamId,
                    role: 'assistant',
                    kind: 'message',
                    text: finalText,
                    streamId,
                    seq: this.eventSeq(event),
                    timestamp
                }, { now: this.now() }), event)
            }
        }

        this.streamMap(sessionId).delete(streamId)
        const supersedes = nonEmptyString(payload.supersedesStreamId)
        if (supersedes && supersedes !== streamId) {
            this.streamMap(sessionId).delete(supersedes)
            settled.set(`${kind}:${supersedes}`, settledSeq)
        }
        this.emit({
            type: 'stream-end',
            sessionId,
            streamId,
            kind,
            finalText,
            seq: settledSeq > 0 ? settledSeq : undefined,
            reason: 'completed'
        } as unknown as SyncEvent)
    }

    private handleToolEvent(sessionId: string, event: Record<string, unknown>, payload: Record<string, unknown>): void {
        const vm = this.viewFor(sessionId)
        const payloadTool = isRecord(payload.tool) ? payload.tool : null
        const callId = payloadTool ? nonEmptyString(payloadTool.callId) : null
        const viewTool = callId && vm
            ? vm.raw.tools.find((tool) => tool.callId === callId) ?? null
            : null
        if (vm) {
            const derivedToolWork = vm.raw.tools.some((tool) =>
                typeof tool.status === 'string' && OPEN_TOOL_STATUSES.has(tool.status))
            this.emitSessionPatch(sessionId, {
                derivedToolWork,
                updatedAt: Math.max(vm.session.updatedAt, this.eventTimestamp(event))
            })
        }
        // The core view is post-event authoritative; merge over the payload
        // (payload can carry fields a fake/minimal view lacks).
        const record: Record<string, unknown> | null = viewTool && payloadTool
            ? { ...payloadTool, ...(viewTool as unknown as Record<string, unknown>) }
            : ((viewTool ?? payloadTool) as unknown as Record<string, unknown> | null)
        if (!record) return
        const timestamp = this.eventTimestamp(event)
        const agentId = subagentToolAgentId(record)
        if (agentId) this.emitSubagentToolTrace(sessionId, agentId, record, timestamp)
        else this.emitToolMessages(sessionId, record, timestamp)
    }

    /** A subagent's own tool call/result, as trace rows of its agent-run card. */
    private emitSubagentToolTrace(
        sessionId: string,
        agentId: string,
        toolRecord: Record<string, unknown>,
        timestamp: number
    ): void {
        const rows = subagentToolTraceRows(agentId, toolRecord)
        if (!rows) return
        this.emitSyntheticMessage(sessionId, rows.call.id, timestamp, this.legacyEventEnvelope(rows.call.content))
        if (rows.result) {
            this.emitSyntheticMessage(sessionId, rows.result.id, timestamp, this.legacyEventEnvelope(rows.result.content))
        }
    }

    private emitToolMessages(sessionId: string, toolRecord: Record<string, unknown>, timestamp: number): void {
        const call = projectToolCallMessage(toolRecord, timestamp)
        if (call) {
            this.emitSyntheticMessage(sessionId, call.id, call.createdAt, call.content as Record<string, unknown>, { text: call.text })
        }
        const result = projectToolResultMessage(toolRecord, timestamp)
        if (result) {
            this.emitSyntheticMessage(sessionId, result.id, result.createdAt, result.content as Record<string, unknown>, { text: result.text })
        }
        // An image the tool returned follows its result row, by the file the
        // hub keeps it as.
        for (const image of projectToolImages(toolRecord, timestamp, AGENT_MESSAGE_PAYLOAD_TYPE)) {
            this.emitSyntheticMessage(sessionId, image.id, image.createdAt, image.content as Record<string, unknown>, { text: null })
        }
    }

    private handlePermissionQuestionEvent(sessionId: string, event: Record<string, unknown>): void {
        const vm = this.viewFor(sessionId)
        if (!vm) return
        const version = this.agentVersion(vm)
        this.emitSessionPatch(sessionId, {
            active: vm.session.active,
            thinking: vm.session.thinking,
            activeAt: vm.session.activeAt,
            activeTurnStartedAt: vm.session.activeTurnStartedAt ?? null,
            updatedAt: Math.max(vm.session.updatedAt, this.eventTimestamp(event)),
            contentRevision: vm.session.contentRevision,
            agentState: { version, value: vm.agentState }
        })
    }

    private handleTurnEvent(sessionId: string, event: Record<string, unknown>, type: string): void {
        const vm = this.viewFor(sessionId)
        if (!vm) return
        this.emitSessionPatch(sessionId, {
            active: vm.session.active,
            thinking: vm.session.thinking,
            activeAt: vm.session.activeAt,
            activeTurnStartedAt: vm.session.activeTurnStartedAt ?? null,
            updatedAt: Math.max(vm.session.updatedAt, this.eventTimestamp(event)),
            contentRevision: vm.session.contentRevision
        })
        if (type === 'turn.ended') this.settleOpenStreams(sessionId, event)
    }

    /**
     * A turn ended without a `*.settled` for every open stream: close them so
     * the old window does not keep a live bubble spinning forever. If the
     * final text is already in the core timeline, surface it first.
     */
    private settleOpenStreams(sessionId: string, event: Record<string, unknown>): void {
        const tracker = this.streamMap(sessionId)
        if (tracker.size === 0) return
        const vm = this.viewFor(sessionId)
        const timestamp = this.eventTimestamp(event)
        const endSeq = this.eventSeq(event)
        const settled = this.settledSeqs(sessionId)
        const open = [...tracker.entries()]
        for (const [streamId, entry] of open) {
            const streamKey = `${entry.kind}:${streamId}`
            settled.set(streamKey, endSeq)
            if (entry.kind === 'text') {
                const found = vm
                    ? [...vm.raw.messages].reverse().find((message) => message.streamId === streamId)
                    : undefined
                if (found) {
                    this.emitReceived(sessionId, projectCoreMessage(found, { now: this.now() }), event)
                } else if (entry.text.length > 0) {
                    this.emitReceived(sessionId, projectCoreMessage({
                        id: streamId,
                        role: 'assistant',
                        kind: 'message',
                        text: entry.text,
                        streamId,
                        timestamp
                    }, { now: this.now() }), event)
                }
            }
            tracker.delete(streamId)
            this.emit({
                type: 'stream-end',
                sessionId,
                streamId,
                kind: entry.kind,
                finalText: entry.text,
                seq: endSeq > 0 ? endSeq : undefined,
                reason: 'completed'
            } as unknown as SyncEvent)
        }
    }

    private handleModeChanged(sessionId: string, payload: Record<string, unknown>, event: Record<string, unknown>): void {
        const vm = this.viewFor(sessionId)
        if (!vm) return
        const payloadMode = typeof payload.permissionMode === 'string' ? payload.permissionMode : null
        if (payloadMode !== null && !PERMISSION_MODES.has(payloadMode)) return
        const rawMode = payloadMode
            ?? (typeof vm.raw.mode?.permissionMode === 'string' ? vm.raw.mode.permissionMode : null)
        if (!rawMode || !PERMISSION_MODES.has(rawMode)) return
        const patch: Record<string, unknown> = {
            permissionMode: rawMode,
            updatedAt: Math.max(vm.session.updatedAt, this.eventTimestamp(event))
        }
        const rawInteraction = typeof payload.interactionMode === 'string'
            ? payload.interactionMode
            : (typeof vm.raw.mode?.interactionMode === 'string' ? vm.raw.mode.interactionMode : null)
        if (rawInteraction && (rawInteraction === 'default' || rawInteraction === 'plan')) {
            patch.collaborationMode = rawInteraction
        }
        this.emitSessionPatch(sessionId, patch)
    }

    private handleTitleChanged(sessionId: string, payload: Record<string, unknown>, event: Record<string, unknown>): void {
        const title = typeof payload.title === 'string' ? payload.title : null
        if (title === null) return
        const dto = this.bridge.patchSessionDto(sessionId, { title, updatedAt: this.eventTimestamp(event) })
        const vm = this.viewFor(sessionId)
        if (vm) {
            this.emit({ type: 'session-updated', sessionId, data: vm.session } as unknown as SyncEvent)
            return
        }
        if (dto) {
            const projected = projectSession(dto, null, { now: this.now() })
            this.emit({ type: 'session-updated', sessionId, data: projected } as unknown as SyncEvent)
        }
    }

    private handlePromptEvent(sessionId: string, payload: Record<string, unknown>, event: Record<string, unknown>): void {
        const type = typeof payload.type === 'string' ? payload.type : ''
        const localId = nonEmptyString(payload.localId) ?? nonEmptyString(payload.clientMessageId)
        const ts = this.eventTimestamp(event)
        switch (type) {
            case 'prompt.consumed':
            case 'prompt.steered':
                if (!localId) return
                this.emit({
                    type: 'messages-consumed',
                    sessionId,
                    localIds: [localId],
                    invokedAt: ts,
                    ...(type === 'prompt.steered' ? { steered: true } : {})
                } as unknown as SyncEvent)
                return
            case 'prompt.indeterminate':
                if (!localId) return
                this.emit({ type: 'messages-indeterminate', sessionId, localIds: [localId] } as unknown as SyncEvent)
                return
            case 'prompt.cancelled':
                if (!localId) return
                this.emit({ type: 'message-cancelled', sessionId, messageId: localId, localId } as unknown as SyncEvent)
                return
            case 'prompt.requeued':
                if (!localId) return
                this.emit({ type: 'messages-requeued', sessionId, localIds: [localId] } as unknown as SyncEvent)
                return
            case 'prompt.delivery_verified': {
                if (!localId) return
                const verdict = nonEmptyString(payload.verdict) ?? 'unknown'
                const state = verdict === 'invoked' || verdict === 'held' || verdict === 'absent' || verdict === 'lost' || verdict === 'unknown'
                    ? verdict
                    : 'unknown'
                this.emit({
                    type: 'delivery-verified',
                    sessionId,
                    verdicts: [{ localId, state }]
                } as unknown as SyncEvent)
                return
            }
            case 'prompt.wait_changed': {
                const waiting = payload.waiting === true
                const since = typeof payload.since === 'number' && Number.isFinite(payload.since) ? payload.since : ts
                const wait: Record<string, unknown> = {
                    reason: nonEmptyString(payload.reason) ?? 'agent_turn',
                    since
                }
                if (typeof payload.machineBusy === 'number') wait.machineBusy = payload.machineBusy
                if (typeof payload.machineCapacity === 'number') wait.machineCapacity = payload.machineCapacity
                this.emit({
                    type: 'prompt-wait-changed',
                    sessionId,
                    wait: waiting ? wait : null
                } as unknown as SyncEvent)
                return
            }
            case 'prompt.queued':
                // The old hub has no separate event for a queued prompt (the
                // optimistic row + queued-state snapshot cover it).
                return
            default:
                this.countUnmapped(type)
        }
    }

    private handlePlanEvent(sessionId: string, payload: Record<string, unknown>, event: Record<string, unknown>): void {
        const type = typeof payload.type === 'string' ? payload.type : ''
        const vm = this.viewFor(sessionId)
        const version = Math.max(1, this.eventSeq(event), vm?.raw.lastSeq ?? 0, vm?.session.todosUpdatedAt ?? 0)
        // Plan proposals are surfaced by the old composer through the
        // versioned agentState (`codexPlanProposalId`); patch it together with
        // todos in one session-updated event.
        const patch: Record<string, unknown> = {}
        if (vm) {
            patch.agentState = { version, value: vm.agentState }
            patch.updatedAt = Math.max(vm.session.updatedAt, this.eventTimestamp(event))
        }
        if (type === 'plan.removed') {
            this.emitSessionPatch(sessionId, { ...patch, todos: { version, value: [] } })
            return
        }
        const plan = isRecord(payload.plan) ? payload.plan : (vm?.raw.plan ?? null)
        const entries = isRecord(plan) && Array.isArray(plan.entries) ? plan.entries.filter(isRecord) as unknown as PlanEntryLike[] : []
        const todos = entries.map(todoFromEntry)
        this.emitSessionPatch(sessionId, { ...patch, todos: { version, value: todos } })
    }

    private handleBackgroundEvent(
        sessionId: string,
        payload: Record<string, unknown>,
        event: Record<string, unknown>,
        type: string
    ): void {
        const vm = this.viewFor(sessionId)
        if (!vm) return
        const tasks = backgroundTasksFromView(vm.raw)
        const activeCount = vm.raw.background.filter((task) =>
            typeof task.status === 'string' && ACTIVE_BACKGROUND_STATUSES.has(task.status)).length
        this.emitSessionPatch(sessionId, {
            backgroundTaskCount: activeCount,
            backgroundTasks: tasks,
            updatedAt: Math.max(vm.session.updatedAt, this.eventTimestamp(event))
        })
        if (type === 'background.attention') {
            const task = isRecord(payload.task) ? payload.task : null
            const label = task
                ? (nonEmptyString(task.label) ?? nonEmptyString(task.description) ?? nonEmptyString(task.command) ?? nonEmptyString(task.taskId) ?? 'Background task')
                : 'Background task'
            this.emit({
                type: 'toast',
                data: {
                    title: 'Background task needs attention',
                    body: label,
                    sessionId,
                    url: ''
                }
            } as unknown as SyncEvent)
        }
    }


    // -----------------------------------------------------------------------
    // W1.6 extended events: goal / error / compaction / usage / subagent /
    // workflow / artifact / notice / settings
    // -----------------------------------------------------------------------

    private handleGoalEvent(sessionId: string, payload: Record<string, unknown>, event: Record<string, unknown>): void {
        const type = typeof payload.type === 'string' ? payload.type : ''
        const ts = this.eventTimestamp(event)
        const vm = this.viewFor(sessionId)
        const payloadGoal = isRecord(payload.goal) ? payload.goal : null
        const rawGoal = payloadGoal ?? (vm && isRecord(vm.raw.goal) ? vm.raw.goal as Record<string, unknown> : null)
        const action = typeof payload.action === 'string' ? payload.action : ''
        if (type === 'goal.cleared' || (type === 'goal.command' && action === 'clear')) {
            const goalId = nonEmptyString(payload.goalId)
                ?? (rawGoal ? nonEmptyString(rawGoal.goalId) ?? nonEmptyString(rawGoal.goal_id) : null)
                ?? this.goalIds.get(sessionId)
                ?? 'current'
            this.goalIds.delete(sessionId)
            this.emitSyntheticMessage(
                sessionId,
                `goal:${goalId}`,
                ts,
                this.legacyEventEnvelope({ type: 'thread-goal-cleared', threadId: goalId === 'current' ? sessionId : goalId })
            )
            return
        }
        let source: Record<string, unknown> | null = rawGoal
        if (!source && type === 'goal.command' && action === 'set' && nonEmptyString(payload.objective)) {
            source = {
                goalId: 'command',
                threadId: sessionId,
                objective: payload.objective,
                status: 'active',
                tokensUsed: 0,
                timeUsedSeconds: 0,
                createdAt: ts,
                updatedAt: ts
            }
        }
        const goal = projectThreadGoal(source)
        if (!goal) {
            this.countNoop(type)
            return
        }
        const goalId = source
            ? (nonEmptyString(source.goalId) ?? nonEmptyString(source.goal_id)
                ?? (typeof goal.threadId === 'string' && goal.threadId.length > 0 ? goal.threadId : 'current'))
            : 'current'
        this.goalIds.set(sessionId, goalId)
        this.emitSyntheticMessage(
            sessionId,
            `goal:${goalId}`,
            ts,
            this.legacyEventEnvelope({ type: 'thread-goal-updated', threadId: goal.threadId, goal })
        )
    }

    private handleErrorEvent(sessionId: string, payload: Record<string, unknown>, event: Record<string, unknown>): void {
        const type = typeof payload.type === 'string' ? payload.type : ''
        const ts = this.eventTimestamp(event)
        const syntheticId = 'error:current'
        if (type === 'error.occurred') {
            const err = isRecord(payload.error) ? payload.error : {}
            const errorId = nonEmptyString(err.id)
            this.latestError.set(sessionId, { errorId, syntheticId })
            this.emitSyntheticMessage(
                sessionId,
                syntheticId,
                ts,
                this.legacyEventEnvelope({ type: 'error', message: formatErrorRecord(err) })
            )
            return
        }
        if (type === 'error.retry') {
            const err = isRecord(payload.error) ? payload.error : null
            const errorId = err ? nonEmptyString(err.id) : null
            const current = this.latestError.get(sessionId)
            if (err && (!current || !current.errorId)) {
                this.latestError.set(sessionId, { errorId, syntheticId })
            }
            const attempt = finiteNumber(payload.attempt) ?? (err ? finiteNumber(err.attempt) : null) ?? 0
            const maxAttempts = finiteNumber(payload.maxAttempts) ?? (err ? finiteNumber(err.maxAttempts) : null) ?? 0
            const retryAfter = finiteNumber(payload.retryAfterMs)
            const detail = err ? formatErrorRecord(err) : ''
            const retryAttempt = Math.max(0, Math.trunc(attempt))
            const maxRetries = Math.max(0, Math.trunc(maxAttempts))
            this.emitSyntheticMessage(
                sessionId,
                syntheticId,
                ts,
                this.legacyEventEnvelope({
                    type: 'api-error',
                    retryAttempt,
                    maxRetries,
                    error: detail || (retryAttempt > 0 ? `Retrying (attempt ${retryAttempt})` : 'Retrying'),
                    ...(retryAfter !== null ? { retryAfterMs: retryAfter } : {})
                })
            )
            return
        }
        if (type === 'error.resolved') {
            const errorId = nonEmptyString(payload.errorId)
            const current = this.latestError.get(sessionId)
            if (!current) {
                this.countNoop(type)
                return
            }
            if (errorId && current.errorId && errorId !== current.errorId) {
                this.countNoop(type)
                return
            }
            this.latestError.delete(sessionId)
            this.syntheticMap(sessionId).delete(current.syntheticId)
            this.syntheticCreatedMap(sessionId).delete(current.syntheticId)
            this.emit({
                type: 'message-cancelled',
                sessionId,
                messageId: current.syntheticId
            } as unknown as SyncEvent)
        }
    }

    private handleCompactionEvent(sessionId: string, payload: Record<string, unknown>, event: Record<string, unknown>): void {
        const type = typeof payload.type === 'string' ? payload.type : ''
        const ts = this.eventTimestamp(event)
        const compactionId = nonEmptyString(payload.compactionId) ?? 'current'
        const id = `compaction:${compactionId}`
        if (type === 'context.compaction.started') {
            // A compaction running is said in the conversation — one status
            // line under the live turn, replaced by its outcome when the
            // boundary lands (the old Web showed nothing until it ended).
            this.emitSyntheticMessage(
                sessionId,
                `compaction-started:${compactionId}`,
                ts,
                this.legacyEventEnvelope({ type: 'compaction-started', compactionId })
            )
            return
        }
        if (type === 'context.compaction.summary') {
            const summary = typeof payload.summary === 'string' ? payload.summary : ''
            this.compactionMap(sessionId).set(compactionId, summary)
            this.emitSyntheticMessage(
                sessionId,
                id,
                ts,
                this.legacyEventEnvelope({ type: 'compact-summary', compactionId, summary })
            )
            return
        }
        if (type === 'context.compaction.completed') {
            this.clearCompactionStarted(sessionId, compactionId)
            const summary = this.compactionMap(sessionId).get(compactionId) ?? ''
            const data: Record<string, unknown> = { type: 'compact-summary', compactionId, summary }
            const tokensBefore = finiteNumber(payload.tokensBefore)
            const tokensAfter = finiteNumber(payload.tokensAfter)
            if (tokensBefore !== null) data.tokensBefore = Math.trunc(tokensBefore)
            if (tokensAfter !== null) data.tokensAfter = Math.trunc(tokensAfter)
            this.emitSyntheticMessage(sessionId, id, ts, this.legacyEventEnvelope(data))
            return
        }
        if (type === 'context.compaction.failed') {
            this.clearCompactionStarted(sessionId, compactionId)
            const error = nonEmptyString(payload.error) ?? 'unknown error'
            this.emitSyntheticMessage(
                sessionId,
                id,
                ts,
                this.legacyEventEnvelope({ type: 'error', message: `Context compaction failed: ${error}` })
            )
        }
    }

    /** The outcome is in: take the running line out of the conversation. */
    private clearCompactionStarted(sessionId: string, compactionId: string): void {
        const startedId = `compaction-started:${compactionId}`
        if (!this.syntheticMap(sessionId).has(startedId)) return
        this.syntheticMap(sessionId).delete(startedId)
        this.syntheticCreatedMap(sessionId).delete(startedId)
        this.emit({
            type: 'message-cancelled',
            sessionId,
            messageId: startedId
        } as unknown as SyncEvent)
    }

    private handleUsageEvent(sessionId: string, payload: Record<string, unknown>, event: Record<string, unknown>): void {
        const type = typeof payload.type === 'string' ? payload.type : ''
        const ts = this.eventTimestamp(event)
        if (type === 'usage.updated') {
            const usage = isRecord(payload.usage) ? payload.usage : null
            if (!usage) {
                this.countNoop(type)
                return
            }
            // Old Web reads context/token usage from codex `token_count`
            // events (normalizeCodexTokenUsage → latestUsage status bar), so
            // project the new UsageRecord onto that wire shape.
            const envelope = usageTokenCountEnvelope(usage, this.bridge.getSessionDto(sessionId)?.agent ?? null)
            if (!envelope) {
                this.countNoop(type)
                return
            }
            this.emitSyntheticMessage(sessionId, 'usage:current', ts, envelope)
            return
        }
        if (type === 'usage.round_summary') {
            const summary = isRecord(payload.summary) ? payload.summary : null
            if (!summary) {
                this.countNoop(type)
                return
            }
            const seq = this.eventSeq(event)
            this.emitSyntheticMessage(
                sessionId,
                `usage:round:${seq}`,
                ts,
                this.legacyEventEnvelope({ type: 'turn-summary', summary })
            )
            return
        }
        if (type === 'usage.rate_limit') {
            const projected = projectRateLimitEvent(payload.info)
            if (!projected) {
                this.countNoop(type)
                return
            }
            this.emitSyntheticMessage(sessionId, 'rate-limit:current', ts, this.legacyEventEnvelope(projected))
        }
    }

    private handleSubagentEvent(sessionId: string, payload: Record<string, unknown>, event: Record<string, unknown>): void {
        const type = typeof payload.type === 'string' ? payload.type : ''
        const sub = isRecord(payload.subagent) ? payload.subagent : null
        if (!sub) {
            this.countNoop(type)
            return
        }
        const agentId = nonEmptyString(sub.agentId) ?? nonEmptyString(sub.agent_id)
        if (!agentId) {
            this.countNoop(type)
            return
        }
        const ts = this.eventTimestamp(event)
        const data = subagentEventData(type, sub, ts)
        this.emitSyntheticMessage(sessionId, `subagent:${agentId}`, ts, this.legacyEventEnvelope(data))
        this.syncSubagentLive(sessionId, agentId, sub, ts)
    }

    /**
     * A running subagent's live answer and reasoning are the child's own
     * conversation, which the old shell renders as agent-run trace rows
     * inside its card. Each rides one stable synthetic row, replaced in
     * place on every update and taken out when the child ends.
     */
    private syncSubagentLive(
        sessionId: string,
        agentId: string,
        sub: Record<string, unknown>,
        ts: number
    ): void {
        const status = nonEmptyString(sub.status) ?? ''
        const terminal = status === 'completed' || status === 'failed'
            || status === 'cancelled' || status === 'canceled' || status === 'error'
        if (terminal) {
            this.clearSubagentLive(sessionId, agentId)
            return
        }
        this.emitSubagentLiveRow(sessionId, agentId, ts, 'live', 'message', nonEmptyString(sub.liveText) ?? nonEmptyString(sub.live_text))
        this.emitSubagentLiveRow(sessionId, agentId, ts, 'thinking', 'reasoning', nonEmptyString(sub.liveReasoning) ?? nonEmptyString(sub.live_reasoning))
    }

    private emitSubagentLiveRow(
        sessionId: string,
        agentId: string,
        ts: number,
        row: 'live' | 'thinking',
        type: 'message' | 'reasoning',
        value: string | null
    ): void {
        if (value === null) return
        const id = `subagent:${agentId}:${row}`
        this.emitSyntheticMessage(sessionId, id, ts, this.legacyEventEnvelope({
            type: 'agent-run-trace',
            agentId,
            message: { id: row, type, message: value }
        }))
    }

    private clearSubagentLive(sessionId: string, agentId: string): void {
        const fingerprints = this.syntheticMap(sessionId)
        const created = this.syntheticCreatedMap(sessionId)
        for (const row of ['live', 'thinking'] as const) {
            const id = `subagent:${agentId}:${row}`
            if (!fingerprints.has(id)) continue
            fingerprints.delete(id)
            created.delete(id)
            this.emit({
                type: 'message-cancelled',
                sessionId,
                messageId: id
            } as unknown as SyncEvent)
        }
    }

    private handleWorkflowEvent(sessionId: string, payload: Record<string, unknown>, event: Record<string, unknown>): void {
        handleWorkflowEvent(this, sessionId, payload, event)
    }

    private handleArtifactEvent(sessionId: string, payload: Record<string, unknown>, event: Record<string, unknown>): void {
        handleArtifactEvent(this, sessionId, payload, event)
    }

    private handleNoticeEvent(sessionId: string, payload: Record<string, unknown>, event: Record<string, unknown>, epoch: number | null, seq: number | null): void {
        handleNoticeEvent(this, sessionId, payload, event, epoch, seq)
    }

    private handleSessionConfigChanged(sessionId: string, payload: Record<string, unknown>, event: Record<string, unknown>): void {
        const config = isRecord(payload.config) ? payload.config : payload
        const patch: Record<string, unknown> = {}
        if ('model' in config && (config.model === null || typeof config.model === 'string')) {
            patch.model = config.model
        }
        if ('reasoningEffort' in config && (config.reasoningEffort === null || typeof config.reasoningEffort === 'string')) {
            patch.modelReasoningEffort = config.reasoningEffort
            patch.effort = config.reasoningEffort
        }
        if (typeof config.permissionMode === 'string' && PERMISSION_MODES.has(config.permissionMode)) {
            patch.permissionMode = config.permissionMode
        }
        if (config.interactionMode === 'default' || config.interactionMode === 'plan') {
            patch.collaborationMode = config.interactionMode
        }
        if (Object.keys(patch).length === 0) {
            this.countNoop('session.config.changed')
            return
        }
        const vm = this.viewFor(sessionId)
        patch.updatedAt = Math.max(vm?.session.updatedAt ?? 0, this.eventTimestamp(event))
        this.emitSessionPatch(sessionId, patch)
    }

    private handleSessionSettingsEvent(sessionId: string, payload: Record<string, unknown>, event: Record<string, unknown>): void {
        const source = isRecord(payload.settings) ? { ...payload, ...payload.settings } : payload
        const patch: Record<string, unknown> = {}
        for (const key of ['model', 'modelReasoningEffort', 'effort', 'serviceTier']) {
            if (!(key in source)) continue
            const value = source[key]
            if (value === null || typeof value === 'string') patch[key] = value
        }
        // One stored level under both of its names (see `sessionEfforts`): a
        // flavor's picker reads the name it always read.
        if (!('effort' in source) && 'modelReasoningEffort' in patch) {
            patch.effort = patch.modelReasoningEffort
        } else if (!('modelReasoningEffort' in source) && 'effort' in patch) {
            patch.modelReasoningEffort = patch.effort
        }
        if (source.collaborationMode === 'default' || source.collaborationMode === 'plan') {
            patch.collaborationMode = source.collaborationMode
        }
        if (source.copilotAgentMode === 'interactive' || source.copilotAgentMode === 'plan' || source.copilotAgentMode === 'autopilot') {
            patch.copilotAgentMode = source.copilotAgentMode
        }
        if (Object.keys(patch).length === 0) {
            this.countNoop('session.settings.changed')
            return
        }
        const vm = this.viewFor(sessionId)
        patch.updatedAt = Math.max(vm?.session.updatedAt ?? 0, this.eventTimestamp(event))
        this.emitSessionPatch(sessionId, patch)
    }

    // -----------------------------------------------------------------------
    // Snapshot-derived synthetic history (tools / goal / errors / compaction /
    // images / subagents / workflows / usage / rate limit)
    // -----------------------------------------------------------------------

    private syncHistoricalSynthetic(sessionId: string, vm: CoreSessionViewModel | null): void {
        syncHistoricalSynthetic(this, sessionId, vm)
    }


    private bridgeToolTimings(sessionId: string): Map<string, { firstSeen: number; lastSeen: number; startedSeen?: boolean }> | null {
        const bridge = this.bridge as unknown as {
            toolTimings?: (id: string) => Map<string, { firstSeen: number; lastSeen: number; startedSeen?: boolean }>
        }
        return typeof bridge.toolTimings === 'function' ? bridge.toolTimings(sessionId) : null
    }

    private agentVersion(vm: CoreSessionViewModel): number {
        // Version the patch by the seq of the view it projects: the hub DTO's
        // lastSeq may run ahead of the local core view, and using it let a
        // stale pending agentState (from a racing REST read) carry a higher
        // version than the resolved patch that followed — the old web's
        // strictly-greater gate then dropped the resolution and the question
        // card stuck. agentStateVersion is itself view-derived (see
        // projectionSession.ts agentStateVersionOf).
        return Math.max(1, vm.raw.lastSeq || 0, vm.session.agentStateVersion ?? 0)
    }

    private emitSessionPatch(sessionId: string, patch: Record<string, unknown>): void {
        if (Object.keys(patch).length === 0) return
        this.emit({ type: 'session-updated', sessionId, data: patch } as unknown as SyncEvent)
    }
}


// ---------------------------------------------------------------------------
// Pure event-shape helpers (W1.6 extended event projection)
