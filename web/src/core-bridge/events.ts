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
import { errorMessage } from './transport'

const PERMISSION_MODES = new Set([
    'default', 'acceptEdits', 'auto', 'bypassPermissions', 'plan', 'ask', 'debug',
    'autoReview', 'read-only', 'safe-yolo', 'yolo', 'request-review', 'always-proceed'
])

const OPEN_TOOL_STATUSES = new Set(['pending', 'in_progress', 'awaiting_approval'])
const ACTIVE_BACKGROUND_STATUSES = new Set(['running', 'monitoring', 'waiting', 'blocked'])

export interface CoreEventHubDiagnostics {
    unmappedEventTypes: Map<string, number>
    /** Known event types intentionally absorbed without a visible projection. */
    noopEventTypes: Map<string, number>
}

export interface CoreEventHubOptions {
    bridge: BerryCoreBridge
    now?: () => number
}

interface StreamTrackerEntry {
    kind: 'text' | 'reasoning'
    text: string
    /** Whether a `stream-baseline` for this stream was already emitted to old UI. */
    announced: boolean
}

type EventListener = (event: SyncEvent) => void
type GapListener = (sessionId: string) => void

function nonEmptyString(value: unknown): string | null {
    if (typeof value !== 'string') return null
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : null
}

function finiteNumber(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function streamKindOf(value: unknown): 'text' | 'reasoning' {
    return value === 'reasoning' ? 'reasoning' : 'text'
}

/** The delta the core says it took of `streamId` among the changes it answered for one frame. */
function streamDeltaTaken(applied: StateChange[], sessionId: string, streamId: string): string | undefined {
    for (const change of applied) {
        if (!isRecord(change) || change.type !== 'stream_delta' || change.streamId !== streamId) continue
        if (typeof change.sessionId === 'string' && change.sessionId !== sessionId) continue
        return typeof change.delta === 'string' ? change.delta : ''
    }
    return undefined
}

function todoFromEntry(entry: PlanEntryLike): LegacyTodoItem {
    const rawStatus = typeof entry.status === 'string' ? entry.status : ''
    const status: LegacyTodoItem['status'] = rawStatus === 'in_progress' || rawStatus === 'completed' || rawStatus === 'pending'
        ? rawStatus
        : 'pending'
    const rawPriority = typeof entry.priority === 'string' ? entry.priority : ''
    const priority: LegacyTodoItem['priority'] = rawPriority === 'high' || rawPriority === 'medium' || rawPriority === 'low'
        ? rawPriority
        : 'medium'
    const item: LegacyTodoItem = {
        id: typeof entry.id === 'string' ? entry.id : '',
        content: typeof entry.content === 'string' ? entry.content : '',
        status,
        priority
    }
    if (typeof entry.activeForm === 'string' && entry.activeForm.length > 0) item.activeForm = entry.activeForm
    return item
}

function backgroundTasksFromView(view: NormalizedSessionView | null): Array<{ id: string; type: string; description: string }> {
    if (!view) return []
    return view.background.filter(isRecord).map((task) => {
        const kind = typeof task.kind === 'string' ? task.kind : 'unknown'
        return {
            id: typeof task.taskId === 'string' ? task.taskId : '',
            type: kind,
            description: (typeof task.label === 'string' && task.label)
                || (typeof task.description === 'string' && task.description)
                || (typeof task.command === 'string' && task.command)
                || kind
        }
    })
}

/**
 * Shared per-bridge event mapper. One instance per `BerryCoreBridge` (obtained
 * through `subscribeCoreEvents`); tests may construct it directly and drive
 * `handleBerryEvent` / `handleStateChanges`.
 */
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
            this.bridge.onStateChange((changes) => {
                this.handleStateChanges(changes)
            })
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
                    this.handleSessionSettingsEvent(sessionId, payload, event)
                    return
                case 'session.config.changed':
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
                this.emit({
                    type: 'prompt-wait-changed',
                    sessionId,
                    wait: waiting ? { reason: nonEmptyString(payload.reason) ?? 'agent_turn', since: ts } : null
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
        const type = typeof payload.type === 'string' ? payload.type : ''
        const ts = this.eventTimestamp(event)
        if (type === 'workflow.removed') {
            const workflowId = nonEmptyString(payload.workflowId) ?? nonEmptyString(payload.workflow_id)
            if (!workflowId) {
                this.countNoop(type)
                return
            }
            const id = `workflow:${workflowId}`
            this.syntheticMap(sessionId).delete(id)
            this.syntheticCreatedMap(sessionId).delete(id)
            this.emit({ type: 'message-cancelled', sessionId, messageId: id } as unknown as SyncEvent)
            return
        }
        const wf = isRecord(payload.workflow) ? payload.workflow : null
        if (!wf) {
            this.countNoop(type)
            return
        }
        const workflowId = nonEmptyString(wf.workflowId) ?? nonEmptyString(wf.workflow_id)
        if (!workflowId) {
            this.countNoop(type)
            return
        }
        const message = workflowSummaryText(wf, type)
        this.emitSyntheticMessage(
            sessionId,
            `workflow:${workflowId}`,
            ts,
            this.legacyEventEnvelope({ type: 'message', message }),
            { text: message }
        )
    }

    private handleArtifactEvent(sessionId: string, payload: Record<string, unknown>, event: Record<string, unknown>): void {
        const type = typeof payload.type === 'string' ? payload.type : ''
        const ts = this.eventTimestamp(event)
        if (type === 'artifact.image') {
            const row = projectArtifactImage(payload, AGENT_MESSAGE_PAYLOAD_TYPE)
            if (!row) {
                this.countNoop(type)
                return
            }
            this.emitSyntheticMessage(sessionId, row.id, ts, row.content, { text: null })
            return
        }
        if (type === 'artifact.diff') {
            const callId = nonEmptyString(payload.callId) ?? nonEmptyString(payload.call_id)
            const path = nonEmptyString(payload.path)
            const key = callId ?? path ?? String(this.eventSeq(event) || ts)
            const message = path ? `Diff available: ${path}` : 'Diff available'
            this.emitSyntheticMessage(
                sessionId,
                `artifact:diff:${key}`,
                ts,
                this.legacyEventEnvelope({ type: 'message', message }),
                { text: message }
            )
        }
    }

    private handleNoticeEvent(
        sessionId: string,
        payload: Record<string, unknown>,
        event: Record<string, unknown>,
        epoch: number | null,
        seq: number | null
    ): void {
        const severity = nonEmptyString(payload.severity)
        const title = nonEmptyString(payload.title)
            ?? (severity ? `${severity.charAt(0).toUpperCase()}${severity.slice(1)} notice` : 'Notice')
        const body = nonEmptyString(payload.message) ?? nonEmptyString(payload.description) ?? ''
        // A line the runner keeps in the conversation (a turn still open and silent, a turn that ended
        // without a text reply) is a row of the page, as the old launchers' own lines were — not a
        // toast that is gone with the next one. The hub's timeline serves the same row by the same id.
        if (payload.inTranscript === true) {
            if (!body && !nonEmptyString(payload.title)) {
                this.countNoop('notice')
                return
            }
            this.emitSyntheticMessage(
                sessionId,
                noticeLineId(epoch, seq, event.eventId),
                this.eventTimestamp(event),
                this.legacyEventEnvelope({ type: 'message', message: body || nonEmptyString(payload.title) })
            )
            return
        }
        if (!title && !body) {
            this.countNoop('notice')
            return
        }
        this.emit({
            type: 'toast',
            data: { title: title ?? 'Notice', body, sessionId, url: '' }
        } as unknown as SyncEvent)
    }

    /** `session.config.changed` (runner-side config: model, effort, modes). */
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
        if (!vm) return
        const base = vm.session.updatedAt || this.now()
        const timings = this.bridgeToolTimings(sessionId)
        const entries: Array<{ at: number; id: string; content: Record<string, unknown>; text?: string | null }> = []

        const terminalSubagentIds = new Set<string>()
        vm.raw.subagents.forEach((rawSubagent) => {
            if (!isRecord(rawSubagent)) return
            const agentId = nonEmptyString(rawSubagent.agentId) ?? nonEmptyString(rawSubagent.agent_id)
            if (!agentId) return
            const status = nonEmptyString(rawSubagent.status) ?? 'running'
            if (status !== 'running') terminalSubagentIds.add(agentId)
        })

        vm.raw.tools.forEach((tool) => {
            const callId = typeof tool.callId === 'string' ? tool.callId : ''
            if (!callId) return
            // Only tools the snapshot's recent-events window (or a live frame)
            // really carried are replayed into the timeline: the hub's state
            // keeps up to 200 tools from the whole session, and emitting them
            // all would fill the old window with stale cards dated `base` and
            // push the real rows out.
            const timing = timings?.get(callId)
            if (!timing) return
            const callAt = timing.firstSeen
            const resultAt = Math.max(callAt, timing.lastSeen)
            // A call the window did not see begin began before `firstSeen`. Its
            // call row is already where the page put it — the moment it began,
            // read from the log — and seating it here at a later moment would
            // move it under the reader; so it is the page's to place.
            const agentId = subagentToolAgentId(tool)
            if (agentId) {
                // Terminal subagents are not re-seated at the live tail below;
                // emitting orphan trace rows for them would synthesize a fresh
                // CodexAgent card stuck in `running` state.
                if (terminalSubagentIds.has(agentId)) return
                const rows = subagentToolTraceRows(agentId, tool)
                if (!rows) return
                if (timing.startedSeen !== false) {
                    entries.push({ at: callAt, id: rows.call.id, content: this.legacyEventEnvelope(rows.call.content) })
                }
                if (rows.result) {
                    entries.push({ at: resultAt, id: rows.result.id, content: this.legacyEventEnvelope(rows.result.content) })
                }
                return
            }
            if (timing.startedSeen !== false) {
                const call = projectToolCallMessage(tool, callAt)
                if (call) entries.push({ at: callAt, id: call.id, content: call.content as Record<string, unknown>, text: call.text })
            }
            const result = projectToolResultMessage(tool, resultAt)
            if (result) entries.push({ at: resultAt, id: result.id, content: result.content as Record<string, unknown>, text: result.text })
        })

        if (vm.raw.goal && isRecord(vm.raw.goal)) {
            const rawGoal = vm.raw.goal as Record<string, unknown>
            const goal = projectThreadGoal(rawGoal)
            if (goal) {
                const goalId = nonEmptyString(rawGoal.goalId) ?? nonEmptyString(rawGoal.goal_id)
                    ?? (typeof goal.threadId === 'string' && goal.threadId.length > 0 ? goal.threadId : 'current')
                this.goalIds.set(sessionId, goalId)
                const at = finiteNumber(rawGoal.updatedAt) ?? finiteNumber(rawGoal.updated_at)
                    ?? finiteNumber(rawGoal.createdAt) ?? finiteNumber(rawGoal.created_at) ?? base
                entries.push({
                    at,
                    id: `goal:${goalId}`,
                    content: this.legacyEventEnvelope({ type: 'thread-goal-updated', threadId: goal.threadId, goal })
                })
            }
        }

        const unresolvedErrors = vm.raw.errors.filter(isRecord).filter((entry) => entry.resolved !== true)
        const latestErrorEntry = unresolvedErrors.length > 0 ? unresolvedErrors[unresolvedErrors.length - 1]! : null
        if (latestErrorEntry) {
            const err = isRecord(latestErrorEntry.error) ? latestErrorEntry.error : {}
            const errorId = nonEmptyString(err.id)
            this.latestError.set(sessionId, { errorId, syntheticId: 'error:current' })
            entries.push({
                at: finiteNumber(latestErrorEntry.timestamp) ?? base,
                id: 'error:current',
                content: this.legacyEventEnvelope({ type: 'error', message: formatErrorRecord(err) })
            })
        }

        vm.raw.compactions.forEach((item, index) => {
            if (!isRecord(item)) return
            const compId = nonEmptyString(item.compactionId) ?? nonEmptyString(item.id) ?? `c${index}`
            const status = nonEmptyString(item.status) ?? ''
            const summary = typeof item.summary === 'string' ? item.summary : null
            const error = nonEmptyString(item.error)
            const at = finiteNumber(item.timestamp) ?? finiteNumber(item.completedAt)
                ?? finiteNumber(item.startedAt) ?? base + index
            if (status === 'failed' || error) {
                entries.push({
                    at,
                    id: `compaction:${compId}`,
                    content: this.legacyEventEnvelope({ type: 'error', message: `Context compaction failed: ${error ?? 'unknown error'}` })
                })
                return
            }
            if (status === 'started') {
                entries.push({
                    at,
                    id: `compaction-started:${compId}`,
                    content: this.legacyEventEnvelope({ type: 'compaction-started', compactionId: compId })
                })
                return
            }
            if (summary !== null || status === 'completed' || status === 'summary') {
                if (summary !== null) this.compactionMap(sessionId).set(compId, summary)
                const data: Record<string, unknown> = { type: 'compact-summary', compactionId: compId, summary: summary ?? '' }
                const tokensBefore = finiteNumber(item.tokensBefore)
                const tokensAfter = finiteNumber(item.tokensAfter)
                if (tokensBefore !== null) data.tokensBefore = Math.trunc(tokensBefore)
                if (tokensAfter !== null) data.tokensAfter = Math.trunc(tokensAfter)
                entries.push({ at, id: `compaction:${compId}`, content: this.legacyEventEnvelope(data) })
            }
        })

        vm.raw.images.forEach((rawImage, index) => {
            if (!isRecord(rawImage)) return
            const row = projectArtifactImage(rawImage, AGENT_MESSAGE_PAYLOAD_TYPE)
            if (!row) return
            entries.push({
                at: finiteNumber(rawImage.timestamp) ?? base + index,
                id: row.id,
                content: row.content,
                text: null
            })
        })

        vm.raw.subagents.forEach((rawSubagent, index) => {
            if (!isRecord(rawSubagent)) return
            const agentId = nonEmptyString(rawSubagent.agentId) ?? nonEmptyString(rawSubagent.agent_id)
            if (!agentId) return
            const status = nonEmptyString(rawSubagent.status) ?? 'running'
            // Only a subagent still running belongs at the live tail. Terminal
            // subagents from earlier turns have no timestamp of their own here;
            // seating them at `base` (the newest session update) made old
            // workflow cards appear after a newer final answer. Their live
            // events already placed them at the turn where they happened.
            if (status !== 'running') return
            entries.push({
                at: base + index,
                id: `subagent:${agentId}`,
                content: this.legacyEventEnvelope(subagentEventData('subagent.updated', rawSubagent, base + index))
            })
            const liveText = nonEmptyString(rawSubagent.liveText) ?? nonEmptyString(rawSubagent.live_text)
            if (liveText) {
                entries.push({
                    at: base + index,
                    id: `subagent:${agentId}:live`,
                    content: this.legacyEventEnvelope({
                        type: 'agent-run-trace',
                        agentId,
                        message: { id: 'live', type: 'message', message: liveText }
                    })
                })
            }
            const liveReasoning = nonEmptyString(rawSubagent.liveReasoning) ?? nonEmptyString(rawSubagent.live_reasoning)
            if (liveReasoning) {
                entries.push({
                    at: base + index,
                    id: `subagent:${agentId}:thinking`,
                    content: this.legacyEventEnvelope({
                        type: 'agent-run-trace',
                        agentId,
                        message: { id: 'thinking', type: 'reasoning', message: liveReasoning }
                    })
                })
            }
        })

        vm.raw.workflows.forEach((rawWorkflow, index) => {
            if (!isRecord(rawWorkflow)) return
            const workflowId = nonEmptyString(rawWorkflow.workflowId) ?? nonEmptyString(rawWorkflow.workflow_id)
            if (!workflowId) return
            const message = workflowSummaryText(rawWorkflow, 'workflow.updated')
            const at = finiteNumber(rawWorkflow.startedAt) ?? finiteNumber(rawWorkflow.updatedAt) ?? base + index
            entries.push({
                at,
                id: `workflow:${workflowId}`,
                content: this.legacyEventEnvelope({ type: 'message', message }),
                text: message
            })
        })

        if (vm.raw.usage && isRecord(vm.raw.usage)) {
            const envelope = usageTokenCountEnvelope(vm.raw.usage as Record<string, unknown>, this.bridge.getSessionDto(sessionId)?.agent ?? null)
            if (envelope) entries.push({ at: base, id: 'usage:current', content: envelope })
        }
        if (vm.raw.rateLimit !== null && vm.raw.rateLimit !== undefined) {
            const projected = projectRateLimitEvent(vm.raw.rateLimit)
            if (projected) entries.push({
                at: base,
                id: 'rate-limit:current',
                content: this.legacyEventEnvelope(projected)
            })
        }

        const deduped = new Map<string, { at: number; id: string; content: Record<string, unknown>; text?: string | null }>()
        for (const entry of entries) deduped.set(entry.id, entry)
        const sorted = [...deduped.values()].sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        for (const entry of sorted) {
            this.emitSyntheticMessage(sessionId, entry.id, entry.at, entry.content, { text: entry.text })
        }
    }

    private bridgeToolTimings(sessionId: string): Map<string, { firstSeen: number; lastSeen: number; startedSeen?: boolean }> | null {
        const bridge = this.bridge as unknown as {
            toolTimings?: (id: string) => Map<string, { firstSeen: number; lastSeen: number; startedSeen?: boolean }>
        }
        return typeof bridge.toolTimings === 'function' ? bridge.toolTimings(sessionId) : null
    }

    private agentVersion(vm: CoreSessionViewModel): number {
        const dto = this.bridge.getSessionDto(vm.sessionId)
        return Math.max(1, vm.raw.lastSeq || 0, dto?.lastSeq ?? 0, vm.session.agentStateVersion ?? 0)
    }

    private emitSessionPatch(sessionId: string, patch: Record<string, unknown>): void {
        if (Object.keys(patch).length === 0) return
        this.emit({ type: 'session-updated', sessionId, data: patch } as unknown as SyncEvent)
    }
}


// ---------------------------------------------------------------------------
// Pure event-shape helpers (W1.6 extended event projection)
// ---------------------------------------------------------------------------

/** The subagent a ToolCallRecord belongs to, when it is a child's tool. */
function subagentToolAgentId(tool: unknown): string | null {
    if (!isRecord(tool)) return null
    return nonEmptyString(tool.agentId) ?? nonEmptyString(tool.agent_id)
}

type SubagentToolTraceRow = { id: string; content: Record<string, unknown> }

/**
 * A subagent child's tool call and its outcome as legacy agent-run-trace
 * messages: the old shell renders them as tool blocks inside the card of the
 * subagent they belong to. The call id is the protocol's (already unique
 * across parent and child); ids keep the call and its result apart.
 */
function subagentToolTraceRows(
    agentId: string,
    inputTool: unknown
): { call: SubagentToolTraceRow; result: SubagentToolTraceRow | null } | null {
    if (!isRecord(inputTool)) return null
    const tool = inputTool
    const callId = nonEmptyString(tool.callId)
    if (!callId) return null
    const name = nonEmptyString(tool.name) ?? nonEmptyString(tool.title) ?? nonEmptyString(tool.nativeName) ?? 'tool'
    const input = tool.input === undefined || tool.input === null ? {} : tool.input
    const call: SubagentToolTraceRow = {
        id: `subagent:${agentId}:tool:${callId}`,
        content: {
            type: 'agent-run-trace',
            agentId,
            message: { id: callId, type: 'tool-call', callId, name, input }
        }
    }
    const status = (nonEmptyString(tool.status) ?? '').toLowerCase()
    const hasOutput = tool.output !== undefined && tool.output !== null
    const error = nonEmptyString(tool.error)
    let resultPayload: { output: unknown; isError: boolean } | null = null
    if (status === 'failed') {
        resultPayload = { output: error ?? (hasOutput ? tool.output : 'Tool failed'), isError: true }
    } else if (status === 'completed') {
        resultPayload = { output: hasOutput ? tool.output : (error ?? ''), isError: false }
    } else if (status === 'cancelled' || status === 'canceled' || status === 'interrupted') {
        resultPayload = { output: hasOutput ? tool.output : (error ?? status), isError: false }
    }
    const result: SubagentToolTraceRow | null = resultPayload
        ? {
            id: `subagent:${agentId}:tool-result:${callId}`,
            content: {
                type: 'agent-run-trace',
                agentId,
                message: {
                    id: `${callId}:result`,
                    type: 'tool-call-result',
                    callId,
                    output: resultPayload.output,
                    is_error: resultPayload.isError
                }
            }
        }
        : null
    return { call, result }
}

function formatErrorRecord(err: Record<string, unknown>): string {
    const message = typeof err.message === 'string' && err.message.trim().length > 0 ? err.message.trim() : null
    if (message) return message
    const code = typeof err.code === 'string' && err.code.trim().length > 0 ? err.code.trim() : null
    if (code) return code
    const kind = typeof err.kind === 'string' && err.kind.trim().length > 0 ? err.kind.trim() : null
    return kind ?? 'Error'
}

/**
 * Map the new `UsageRecord` onto the old codex `token_count` wire shape so
 * `normalizeCodexTokenUsage` attaches `usage` and the old status bar's
 * `latestUsage` (context window / token counts) stays populated.
 */
function usageTokenCountEnvelope(usage: Record<string, unknown>, agent?: string | null): Record<string, unknown> | null {
    const inputTokens = finiteNumber(usage.inputTokens) ?? finiteNumber(usage.input_tokens) ?? 0
    const outputTokens = finiteNumber(usage.outputTokens) ?? finiteNumber(usage.output_tokens) ?? 0
    const cachedInputTokens = finiteNumber(usage.cacheReadTokens) ?? finiteNumber(usage.cache_read_tokens) ?? finiteNumber(usage.cacheReadInputTokens)
    const cacheCreationInputTokens = finiteNumber(usage.cacheCreationTokens) ?? finiteNumber(usage.cache_creation_tokens) ?? finiteNumber(usage.cacheCreationInputTokens)
    let contextTokens = finiteNumber(usage.contextTokens) ?? finiteNumber(usage.context_tokens)
    const contextWindow = finiteNumber(usage.contextWindow) ?? finiteNumber(usage.context_window)
    const model = typeof usage.model === 'string' && usage.model.length > 0 ? usage.model : undefined
    // A context cannot be larger than its window: a runner that fell back to a
    // long turn's summed cache reads reported tens of millions for a 1M window.
    // The old Web would fall back to inputTokens and show another turn total;
    // drop such an unusable record so the meter waits for an accurate turn.
    if (contextTokens !== null && contextWindow !== null && contextWindow > 0 && contextTokens > contextWindow * 1.1) {
        return null
    }
    // Claude's usage record carries the call's uncached input beside the cache
    // it read and wrote; an older runner left contextTokens null. Derive the
    // call's context only when the sum is plausible (a turn total for a long
    // session is not one call's context).
    if (contextTokens === null && (agent === 'claude' || (typeof model === 'string' && /claude/i.test(model)))) {
        const derived = inputTokens + (cachedInputTokens ?? 0) + (cacheCreationInputTokens ?? 0)
        const plausible = contextWindow !== null && contextWindow > 0 ? contextWindow : 2_000_000
        if (derived > 0 && derived <= plausible) contextTokens = derived
    }
    if (contextTokens === null && inputTokens > (contextWindow ?? 2_000_000)) {
        return null
    }
    const last: Record<string, unknown> = { inputTokens, outputTokens }
    if (cachedInputTokens !== null) last.cachedInputTokens = cachedInputTokens
    if (cacheCreationInputTokens !== null) last.cacheCreationInputTokens = cacheCreationInputTokens
    const info: Record<string, unknown> = { last }
    if (contextTokens !== null) info.contextTokens = contextTokens
    if (contextWindow !== null) info.modelContextWindow = contextWindow
    if (model) info.model = model
    return {
        role: 'agent',
        content: {
            type: 'codex',
            data: {
                type: 'token_count',
                info,
                ...(model ? { model } : {})
            }
        }
    }
}

function epochSeconds(value: unknown): number | null {
    const raw = finiteNumber(value)
    if (raw === null) return null
    // Accept both Unix seconds and epoch milliseconds.
    return raw > 100_000_000_000 ? Math.trunc(raw / 1000) : Math.trunc(raw)
}

/**
 * Project `usage.rate_limit.info` (Claude `rate_limit_info` / Codex
 * `account/rateLimits/updated` / ACP `rate_limit`) onto the old
 * `limit-reached` / `limit-warning` events.
 */
function projectRateLimitEvent(rawInfo: unknown): Record<string, unknown> | null {
    if (!isRecord(rawInfo)) return null
    let info = rawInfo
    if (isRecord(rawInfo.rateLimitInfo)) info = rawInfo.rateLimitInfo
    else if (isRecord(rawInfo.info)) info = rawInfo.info
    else if (isRecord(rawInfo.rateLimits)) info = rawInfo.rateLimits
    else if (isRecord(rawInfo.primary)) info = rawInfo.primary

    const statusRaw = typeof info.status === 'string' ? info.status.toLowerCase() : ''
    const endsAt = epochSeconds(
        info.resetsAt ?? info.resets_at ?? info.resetAt ?? info.reset_at
        ?? info.endsAt ?? info.ends_at ?? info.resetTime ?? info.reset_time
        ?? info.windowResetsAt ?? info.window_resets_at
    )
    const utilizationRaw = finiteNumber(
        info.utilization ?? info.utilizationRatio ?? info.usedPercent ?? info.used_percent
        ?? info.percent ?? info.usagePercent ?? info.ratio
    )
    let utilization: number | null = null
    if (utilizationRaw !== null) {
        utilization = utilizationRaw > 1 ? utilizationRaw / 100 : utilizationRaw
        utilization = Math.max(0, Math.min(1, utilization))
    }
    const limitType = typeof info.rateLimitType === 'string' ? info.rateLimitType
        : typeof info.limitType === 'string' ? info.limitType
            : typeof info.type === 'string' ? info.type
                : typeof info.window === 'string' ? info.window
                    : ''

    const reached = statusRaw === 'rejected' || statusRaw === 'exceeded'
        || (utilization !== null && utilization >= 1)
        || info.allowed === false
    if (reached) {
        return {
            type: 'limit-reached',
            endsAt: endsAt ?? 0,
            limitType
        }
    }
    if (statusRaw === 'allowed' && utilization === null && endsAt === null) return null
    if (utilization === null && endsAt === null) return null
    return {
        type: 'limit-warning',
        utilization: utilization ?? 0,
        endsAt: endsAt ?? 0,
        limitType
    }
}

function subagentEventData(type: string, sub: Record<string, unknown>, ts: number): Record<string, unknown> {
    const statusByType: Record<string, string> = {
        'subagent.started': 'running',
        'subagent.completed': 'completed',
        'subagent.failed': 'failed',
        'subagent.cancelled': 'cancelled'
    }
    const status = nonEmptyString(sub.status) ?? statusByType[type] ?? 'running'
    const title = nonEmptyString(sub.title) ?? nonEmptyString(sub.prompt)
        ?? nonEmptyString(sub.agentType) ?? nonEmptyString(sub.agent_type) ?? 'Subagent'
    const prompt = nonEmptyString(sub.prompt)
    const model = nonEmptyString(sub.model)
    const agentType = nonEmptyString(sub.agentType) ?? nonEmptyString(sub.agent_type)
    const parentAgentId = nonEmptyString(sub.parentAgentId) ?? nonEmptyString(sub.parent_agent_id)
    const input: Record<string, unknown> = { agentId: nonEmptyString(sub.agentId) ?? nonEmptyString(sub.agent_id) ?? '' }
    if (prompt) input.prompt = prompt
    if (model) input.model = model
    if (agentType) input.agentType = agentType
    if (parentAgentId) input.parentAgentId = parentAgentId
    const data: Record<string, unknown> = {
        type: type === 'subagent.started' ? 'agent-run-start' : 'agent-run-update',
        agentId: input.agentId,
        status,
        statusText: title,
        input
    }
    if (type === 'subagent.started') data.startedAt = ts
            const result = nonEmptyString(sub.result)
            if (result) data.result = result
            const error = nonEmptyString(sub.error)
            if (error) data.error = error
            else if (status === 'failed') data.error = 'Subagent failed'
            const liveText = nonEmptyString(sub.liveText) ?? nonEmptyString(sub.live_text)
            const activity = liveText ? liveText.trim().split('\n').filter((line) => line.trim().length > 0).at(-1) : null
            if (activity && status === 'running') data.activity = activity.trim().slice(0, 120)
            return data
}

function workflowSummaryText(wf: Record<string, unknown>, type: string): string {
    const name = nonEmptyString(wf.name) ?? nonEmptyString(wf.description)
        ?? nonEmptyString(wf.workflowId) ?? nonEmptyString(wf.workflow_id) ?? 'workflow'
    const status = nonEmptyString(wf.status)
        ?? (type === 'workflow.completed' ? 'completed'
            : type === 'workflow.failed' ? 'failed'
                : type === 'workflow.cancelled' ? 'cancelled'
                    : type === 'workflow.backgrounded' ? 'backgrounded'
                        : 'running')
    const phases = Array.isArray(wf.phases) ? wf.phases.filter(isRecord) : []
    const completed = phases.filter((phase) => {
        const phaseStatus = typeof phase.status === 'string' ? phase.status : ''
        return phaseStatus === 'completed' || phaseStatus === 'done'
    }).length
    const progress = phases.length > 0 ? ` (${completed}/${phases.length} phases)` : ''
    const error = nonEmptyString(wf.error)
    const detail = error ? ` — ${error}` : ''
    const nameText = type === 'workflow.removed' ? name : `Workflow "${name}"`
    return `${nameText} ${status}${progress}${detail}`
}

// ---------------------------------------------------------------------------
// Live subscription adapter used by useSSE's core branch
// ---------------------------------------------------------------------------

export interface CoreEventSubscriptionOptions {
    bridge: BerryCoreBridge
    scope: 'global' | 'full'
    sessionId?: string | null
    onEvent: (event: SyncEvent) => void
    onDisconnect?: (reason: string) => void
    onStreamGap?: (sessionId: string) => void
    /** Namespace filter for the global list diff and its notices (null/undefined = the caller's own). */
    namespace?: string | null
    /** Session-list diff cadence while the hub sends no notices of list changes; default 15s, <=0 disables. */
    pollIntervalMs?: number
    /** The same once the hub acknowledged telling of list changes; default 60s. */
    fallbackPollIntervalMs?: number
    /** How long after a notice of list changes the list is read; default 250ms. */
    noticeDelayMs?: number
    /** Synthetic heartbeat cadence; default 15s. */
    heartbeatMs?: number
    now?: () => number
}

export interface CoreEventSubscription {
    dispose(): void
}

interface SharedHub {
    hub: CoreEventHub
    refs: number
    now: () => number
}

const sharedHubs = new WeakMap<BerryCoreBridge, SharedHub>()

function acquireHub(bridge: BerryCoreBridge, now: () => number): SharedHub {
    let shared = sharedHubs.get(bridge)
    if (!shared) {
        shared = { hub: new CoreEventHub({ bridge, now }), refs: 0, now }
        shared.hub.start()
        sharedHubs.set(bridge, shared)
    }
    shared.refs += 1
    return shared
}

function releaseHub(bridge: BerryCoreBridge, shared: SharedHub): void {
    shared.refs -= 1
    if (shared.refs <= 0) {
        shared.hub.stop()
        sharedHubs.delete(bridge)
    }
}

/** What makes a session in the list worth re-announcing: its row as the old
 *  shell shows it. `availability` is in it because a runner connecting or
 *  going changes whether the session is online, and nothing else in the row.
 *  The live turn is in it for the same reason: the hub puts a turn back when
 *  its runner reconnects (after a hub restart), and nothing else in the row
 *  moves then. */
function dtoFingerprint(dto: NormalizedSessionDto): string {
    return JSON.stringify([
        dto.updatedAt, dto.lastSeq, dto.title, dto.titleLocked, dto.pinned,
        dto.status, dto.unreadCount, dto.lastReadSeq, dto.manualUnread ?? null,
        dto.readStateVersion ?? null, dto.permissionMode,
        dto.interactionMode, dto.lastEventAt, dto.lastUserMessageAt ?? null, dto.model, dto.agent,
        dto.availability?.state, dto.availability?.reason, dto.transcriptSeq ?? null,
        dto.thinking ?? null, dto.activeTurnId ?? null, dto.activeTurnStatus ?? null
    ])
}

function sessionFromDto(bridge: BerryCoreBridge, dto: NormalizedSessionDto, now: () => number): unknown {
    const vm = bridge.view(dto.id)
    if (vm && vm.sessionId === dto.id) return vm.session
    return projectSession(dto, null, { now: now() })
}


/**
 * Subscribe to core-bridge events for one old-Web SSE subscription:
 *   - `scope: 'full'` + `sessionId`: opens the session (snapshot + WS
 *     subscribe), registers its SyncEvents, synthesizes connection-changed /
 *     heartbeat, and re-syncs on reconnect.
 *   - `scope: 'global'`: keeps the bridge connected, emits synthetic
 *     connection/heartbeat, and diffs the session list — when the hub tells
 *     of a list change (`hub.sessions.changed`), and every poll interval
 *     otherwise.
 */
export function subscribeCoreEvents(options: CoreEventSubscriptionOptions): CoreEventSubscription {
    const { bridge, onEvent } = options
    const now = options.now ?? (() => Date.now())
    const shared = acquireHub(bridge, now)
    const hub = shared.hub
    const scope = options.scope
    const sessionId = options.sessionId ?? null
    const heartbeatMs = options.heartbeatMs ?? 15_000
    const pollIntervalMs = options.pollIntervalMs ?? 15_000
    const cleanups: Array<() => void> = []
    let disposed = false

    const emitNet = (event: SyncEvent): void => {
        if (disposed) return
        try {
            onEvent(event)
        } catch (error) {
            // The subscription goes on; the old Web's handling of one event
            // failing is said, not kept — a row that silently stops following
            // its session is found from here.
            console.warn('[core-bridge] the old Web could not take a core event', event.type, errorMessage(error))
        }
    }

    if (scope === 'full' && sessionId) {
        const fullSessionId = sessionId
        let opened = false
        let everConnected = false
        let disconnectedSinceConnect = false
        let disconnectNotified = false
        let resyncing = false

        const emitConnection = (resume: 'ok' | 'gap') => {
            emitNet({
                type: 'connection-changed',
                data: { status: 'connected', subscriptionId: `core:${fullSessionId}`, resume }
            } as unknown as SyncEvent)
        }

        const onHubEvent = hub.onEvent((event) => {
            if (disposed) return
            const eventSessionId = (event as { sessionId?: unknown }).sessionId
            if (event.type === 'connection-changed' || event.type === 'heartbeat' || eventSessionId === fullSessionId) {
                emitNet(event)
            }
        })
        cleanups.push(onHubEvent)

        const onGap = hub.onStreamGap((gapSessionId) => {
            if (!disposed && gapSessionId === fullSessionId) options.onStreamGap?.(gapSessionId)
        })
        cleanups.push(onGap)

        const notifyDisconnect = (): void => {
            if (disposed || disconnectNotified) return
            disconnectNotified = true
            options.onDisconnect?.('transport-error')
        }

        const onConn: ConnectionChangeListener = (info) => {
            if (disposed) return
            if (info.state === 'connected') {
                if (!opened) return
                disconnectNotified = false
                if (!everConnected) {
                    everConnected = true
                    disconnectedSinceConnect = false
                    emitConnection('ok')
                    return
                }
                if (disconnectedSinceConnect && !resyncing) {
                    disconnectedSinceConnect = false
                    resyncing = true
                    // The old Web recovers a connection that came back with a
                    // gap the way it always did — the open window is caught up
                    // from its tail and the queued state is read again — and it
                    // does so on a handshake that says the gap was not replayed.
                    void bridge.resyncSession(fullSessionId, 'reconnect')
                        .catch(() => { /* bridge records lastError; connection-changed still resumes */ })
                        .then(() => {
                            if (disposed) return
                            resyncing = false
                            emitConnection('gap')
                        })
                }
                return
            }
            if (info.state === 'connecting' || info.state === 'idle') return
            if (!opened) return
            if (!disconnectedSinceConnect) {
                disconnectedSinceConnect = true
                notifyDisconnect()
            }
        }
        cleanups.push(bridge.onConnectionChange(onConn))

        // Initial open: snapshot (fixed order) → subscribe; connection-changed
        // fires once the WS is welcomed (or immediately if already connected).
        // A snapshot that fails — the hub restarting, a request dropped — is
        // tried again, further apart each time: a conversation that was opened
        // stays dark only for as long as it cannot be read, never until the
        // page is opened again.
        let openRetry: ReturnType<typeof setTimeout> | null = null
        let openDelayMs = 1_000
        const open = (): void => {
            if (disposed) return
            bridge.openSession(fullSessionId)
                .then(() => {
                    if (disposed) {
                        bridge.closeSession(fullSessionId)
                        return
                    }
                    openDelayMs = 1_000
                    opened = true
                    hub.markOpen(fullSessionId)
                    if (bridge.connectionState === 'connected' && !everConnected) {
                        everConnected = true
                        disconnectedSinceConnect = false
                        disconnectNotified = false
                        emitConnection('ok')
                    } else if (bridge.connectionState === 'error' || bridge.connectionState === 'reconnecting') {
                        disconnectedSinceConnect = true
                        notifyDisconnect()
                    }
                })
                .catch(() => {
                    if (disposed) return
                    notifyDisconnect()
                    const delay = openDelayMs
                    openDelayMs = Math.min(openDelayMs * 2, 15_000)
                    openRetry = setTimeout(open, delay)
                })
        }
        open()

        cleanups.push(() => {
            if (openRetry !== null) clearTimeout(openRetry)
            hub.markClosed(fullSessionId)
            try { bridge.closeSession(fullSessionId) } catch { /* ignore */ }
        })
    } else {
        // Global scope: bridge connection + synthetic handshake + list diff.
        const onHubEvent = hub.onEvent((event) => {
            if (disposed) return
            if (event.type === 'session-added' || event.type === 'session-updated'
                || event.type === 'session-removed' || event.type === 'heartbeat'
                || event.type === 'connection-changed' || event.type === 'toast') {
                emitNet(event)
            }
        })
        cleanups.push(onHubEvent)

        let everConnected = false
        let disconnectNotified = false
        const onConn: ConnectionChangeListener = (info) => {
            if (disposed) return
            if (info.state === 'connected') {
                everConnected = true
                disconnectNotified = false
                // The list may have changed while the connection was down, and
                // what a page keeps of it is its own: every (re)connect asks
                // the App to refresh the list/detail caches from REST.
                emitNet({
                    type: 'connection-changed',
                    data: { status: 'connected', subscriptionId: 'core-global', resume: 'gap' }
                } as unknown as SyncEvent)
                return
            }
            if (info.state === 'reconnecting' || info.state === 'disconnected' || info.state === 'error') {
                if (!disconnectNotified && (everConnected || info.state === 'error' || info.state === 'disconnected')) {
                    disconnectNotified = true
                    options.onDisconnect?.('transport-error')
                }
            }
        }
        cleanups.push(bridge.onConnectionChange(onConn))

        // Two sources bring the list right. The hub's notices of list changes
        // (`hub.sessions.changed`, while it acknowledges the scope
        // subscription — see `bridge.onSessionsChanged`) are read within a
        // moment; a periodic read covers a notice that went missing — a
        // connection too far behind to be given one — and is the only source
        // on a hub that sends none.
        const noticeDelayMs = options.noticeDelayMs ?? 250
        const fallbackPollIntervalMs = options.fallbackPollIntervalMs ?? 60_000
        let polling = false
        let pollAgain = false
        let noticeTimer: ReturnType<typeof setTimeout> | null = null
        let fallbackTimer: ReturnType<typeof setTimeout> | null = null
        let previous: Map<string, NormalizedSessionDto> | null = new Map()
        for (const dto of bridge.cachedSessionDtos()) previous.set(dto.id, dto)
        let baselinePending = previous.size === 0

        const pageHidden = (): boolean => typeof document !== 'undefined' && document.visibilityState === 'hidden'
        const poll = async () => {
            if (disposed || pageHidden()) return
            // A notice that came while the list was read may name a change the
            // read was too early for: read once more right after.
            if (polling) {
                pollAgain = true
                return
            }
            polling = true
            try {
                // The rows the page holds may have been read after this
                // subscription was made (the App reads its list on its own):
                // taken just before this reading, they are what it is compared
                // with, so the first change after the page opened is announced
                // and not taken for the list's first sight.
                if (baselinePending) {
                    const held = new Map<string, NormalizedSessionDto>()
                    for (const dto of bridge.cachedSessionDtos()) held.set(dto.id, dto)
                    if (held.size > 0) {
                        previous = held
                        baselinePending = false
                    }
                }
                const result = await bridge.listSessions({
                    limit: 500,
                    archived: 'all',
                    namespace: options.namespace ?? undefined
                })
                if (disposed) return
                const next = new Map<string, NormalizedSessionDto>()
                for (const item of result.sessions) {
                    const dto = bridge.getSessionDto(item.id) ?? item as unknown as NormalizedSessionDto
                    next.set(dto.id, dto)
                }
                if (baselinePending || previous === null) {
                    baselinePending = false
                    previous = next
                    return
                }
                for (const [id, dto] of next) {
                    const before = previous.get(id)
                    if (!before) {
                        emitNet({
                            type: 'session-added',
                            sessionId: id,
                            data: sessionFromDto(bridge, dto, now)
                        } as unknown as SyncEvent)
                    } else if (dtoFingerprint(before) !== dtoFingerprint(dto)) {
                        emitNet({
                            type: 'session-updated',
                            sessionId: id,
                            data: sessionFromDto(bridge, dto, now)
                        } as unknown as SyncEvent)
                    }
                }
                for (const id of previous.keys()) {
                    if (!next.has(id)) {
                        emitNet({ type: 'session-removed', sessionId: id } as unknown as SyncEvent)
                    }
                }
                previous = next
            } catch (error) {
                // Transient: the next notice or tick reads again.
                console.warn('[core-bridge] the session list could not be read', errorMessage(error))
            } finally {
                polling = false
                if (pollAgain && !disposed) {
                    pollAgain = false
                    void poll()
                }
            }
        }

        // Notices come a moment after the change (the hub gathers a turn's
        // end into one) and several in a row say of one moment of work: the
        // first of them sets the time, and those until then ride along.
        const stopNotices = bridge.onSessionsChanged(() => {
            if (disposed || noticeTimer !== null || pageHidden()) return
            noticeTimer = setTimeout(() => {
                noticeTimer = null
                void poll()
            }, noticeDelayMs)
        }, options.namespace)
        cleanups.push(stopNotices)

        // The bots' lists are told the same way: one notice says which bots
        // and which items moved, in the old Web's two events.
        const stopBotNotices = bridge.onBotsChanged((changes) => {
            if (disposed) return
            for (const change of changes) {
                emitNet({ type: 'bots-changed', botId: change.botId } as unknown as SyncEvent)
                emitNet({
                    type: 'bot-items-changed',
                    botId: change.botId,
                    sessionId: change.sessionId ?? undefined,
                    itemId: change.itemIds.length === 1 ? change.itemIds[0] : undefined
                } as unknown as SyncEvent)
            }
        })
        cleanups.push(stopBotNotices)

        if (pollIntervalMs > 0) {
            const clearFallback = (): void => {
                if (fallbackTimer !== null) {
                    clearTimeout(fallbackTimer)
                    fallbackTimer = null
                }
            }
            const scheduleFallback = (): void => {
                if (disposed || pageHidden() || fallbackTimer !== null) return
                const delay = bridge.sessionsNotices ? fallbackPollIntervalMs : pollIntervalMs
                fallbackTimer = setTimeout(() => {
                    fallbackTimer = null
                    if (disposed || pageHidden()) return
                    void poll()
                    scheduleFallback()
                }, delay)
            }
            const onVisibility = (): void => {
                if (disposed) return
                if (pageHidden()) {
                    clearFallback()
                    return
                }
                // Back on screen: read the list once now and restart the cadence.
                void poll()
                scheduleFallback()
            }
            scheduleFallback()
            if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
                document.addEventListener('visibilitychange', onVisibility)
            }
            cleanups.push(() => {
                clearFallback()
                if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
                    document.removeEventListener('visibilitychange', onVisibility)
                }
            })
        }
        cleanups.push(() => {
            if (noticeTimer !== null) clearTimeout(noticeTimer)
        })

        void bridge.connect().catch(() => {
            if (!disposed) options.onDisconnect?.('transport-error')
        })
    }

    if (heartbeatMs > 0) {
        const timer = setInterval(() => {
            // The core has no hub heartbeat timestamp; do not feed the local
            // clock into HubClock.observe (that poisons server-time claims).
            emitNet({ type: 'heartbeat', data: {} } as unknown as SyncEvent)
        }, heartbeatMs)
        cleanups.push(() => clearInterval(timer))
    }

    // Seed a stream tracker from already-open sessions for tests / late hub share.
    if (scope === 'full' && sessionId) {
        // markOpen is called after openSession resolves; nothing else here.
    }

    return {
        dispose(): void {
            if (disposed) return
            disposed = true
            for (const cleanup of cleanups) {
                try { cleanup() } catch { /* ignore */ }
            }
            cleanups.length = 0
            releaseHub(bridge, shared)
        }
    }
}

/** Type guard used by the client glue/tests: a legacy SyncEvent we produced. */
export function isCoreSyncEvent(value: unknown): value is SyncEvent {
    return isRecord(value) && typeof value.type === 'string'
}

/**
 * Publish a synthetic legacy SyncEvent to the CoreEventHub currently shared by
 * `bridge`'s subscriptions (no-op when none is active). The facade uses this
 * for the `messages-consumed` acknowledgement of a directly dispatched prompt:
 * the Rust hub appends `prompt.consumed` only for queued prompts, while the old
 * Web waits for that event to move its optimistic user row into the timeline.
 */
export function publishBridgeEvent(bridge: BerryCoreBridge, event: SyncEvent): boolean {
    const shared = sharedHubs.get(bridge)
    if (!shared) return false
    shared.hub.publish(event)
    return true
}
