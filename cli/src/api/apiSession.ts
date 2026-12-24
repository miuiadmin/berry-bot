type QueueCancelResult = boolean | 'in-flight' | 'indeterminate' | 'consumed'
import { OperationObserver } from './observe'
import { ConsumptionJournal } from './consumptionJournal'
import { DispatchJournal, dispatchDigest, type DispatchRecord } from './dispatchJournal'
import { AGENT_ABSENT_GRACE_MS, judgeByAgentRecord, type AgentRecord, type AgentRecordSource, type AgentRecordVerdict } from './deliveryEvidence'
import { DELIVERY_SETTLED_EVENT, type DeliveryVerdictEntry } from '@berry/protocol/deliveryVerify'
import { DeliveryAssertionOutbox, type DeliveryAssertionOutcome } from './deliveryAssertions'
import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { io, type Socket } from 'socket.io-client'
import axios from 'axios'
import type { ZodType } from 'zod'
import { logger } from '@/ui/logger'
import { backoff } from '@/utils/time'
import { apiValidationError } from '@/utils/errorUtils'
import type { SessionBootstrapInfo } from './api'
import { resolveSessionPeerToolsDisabled } from '@/modules/common/peerTools'
import { AsyncLock } from '@/utils/lock'
import type { RawJSONLines } from '@/claude/types'
import { configuration } from '@/configuration'
import { sessionSocketReconnectOptions } from './socketReconnect'
import { AGENT_MESSAGE_PAYLOAD_TYPE } from "@berry/protocol"
import type { SessionEndReason } from '@berry/protocol'
import type { ClientToServerEvents, ServerToClientEvents, StreamKind, TerminalOutputPayload, Update } from '@berry/protocol'
import {
    AgentTerminalInputPayloadSchema,
    AgentTerminalRefreshPayloadSchema,
    AgentTerminalResizePayloadSchema,
    BlobPushRequestPayloadSchema,
    TerminalClosePayloadSchema,
    TerminalOpenPayloadSchema,
    TerminalResizePayloadSchema,
    TerminalWritePayloadSchema
} from '@berry/protocol'
import type {
    AgentState,
    MessageContent,
    MessageMeta,
    Metadata,
    SessionCollaborationMode,
    Session,
    SessionModel,
    SessionPermissionMode,
    UserMessage
} from './types'
import { AgentStateSchema, CliMessagesResponseSchema, MetadataSchema, UserMessageSchema } from './types'
import { RpcHandlerManager } from './rpc/RpcHandlerManager'
import { registerCommonHandlers } from '../modules/common/registerCommonHandlers'
import { handleBlobPushRequest } from '../modules/common/handlers/files'
import { cleanupUploadDir, preserveUploadDirOnExit } from '../modules/common/handlers/uploads'
import { TerminalManager } from '@/terminal/TerminalManager'
import { applyVersionedAck } from './versionedUpdate'
import { buildHubRequestHeaders, buildSocketIoExtraHeaderOptions } from './hubExtraHeaders'
import {
    HubEntryManager,
    DEFAULT_SOCKET_CONNECT_TIMEOUT_MS,
    HUB_ENTRY_ENV_VAR,
    SystemWakeDetector,
    WAKE_GRACE_WINDOW_MS,
    activeHubEntryFilePath,
    buildHubEntryRotation,
    getSharedHubEntryManager,
    resolveFailoverThreshold,
    type HubEntryChangeReason,
} from './hubEntryManager'
import { extractRawUserTextContent, isExternalUserMessage } from '@/claude/utils/transcriptEntry'

// Transcript entry classification moved to @/claude/utils/transcriptEntry;
// re-exported here so existing importers of the old name keep working.
export { isExternalUserMessage } from '@/claude/utils/transcriptEntry'

// Cap for the runner-side in-memory agent-terminal screen buffer (matches the
// hub's scrollback ring). The tail always holds the latest full-screen redraw.
const AGENT_TERMINAL_LOCAL_BUFFER_BYTES = 256 * 1024
const AGENT_TERMINAL_COALESCE_MS = 20
const AGENT_TERMINAL_MAX_FRAME_BYTES = 32 * 1024
const AGENT_TERMINAL_MAX_PENDING_BYTES = 512 * 1024

/**
 * Dedup filter for messages arriving on the realtime socket and via reconnect
 * backfill.  Keyed by message id (with a bounded LRU) and falls back to the
 * legacy seq cursor for messages that lack an id.
 *
 * Why id-first: scheduled messages keep the seq assigned at insertion time, so
 * a row scheduled for T+1h (seq=10) can be released after a later immediate
 * message (seq=11) has already advanced the cursor.  A pure seq <= cursor
 * filter would silently drop the mature emit.  See the upstream review bot R3 finding #1.
 */
export class IncomingMessageFilter {
    private readonly seenIds = new Set<string>()
    /**
     * localIds of the prompts this filter accepted. Callers (a released batch, a stopped queue) know a prompt by its
     * localId, never by the hub's message id — forgetting only `seenIds` by localId deleted nothing and the hub's
     * replay stayed swallowed (2026-12-22).
     */
    private readonly seenLocalIds = new Set<string>()
    /**
     * localId → the hub's message id it was accepted under. `forget` is called with localIds (a released batch, a
     * stopped queue) while `accept` dedups by the hub's id as well; without this link the message id stayed in
     * `seenIds` and every replay was swallowed (2026-12-22 review).
     */
    private readonly localIdToMessageId = new Map<string, string>()
    private readonly capacity: number
    private lastSeenSeq: number | null = null

    constructor(capacity = 256) {
        this.capacity = capacity
    }

    cursorSeq(): number | null {
        return this.lastSeenSeq
    }

    /** Keep ID deduplication, but stop skipping sequence numbers reused after rewind. */
    rewindCursor(lastRetainedSeq: number): void {
        if (this.lastSeenSeq !== null) {
            this.lastSeenSeq = Math.min(this.lastSeenSeq, lastRetainedSeq)
        }
    }

    /**
     * Forget ids this process accepted but never got to send: a batch the agent
     * released back to the hub as un-dispatched. Without this the hub's replay
     * of the same row (`replayImmediateQueuedMessages`, same message id) is
     * dropped as a duplicate and the row stays queued until a person presses
     * "Send now" (2026-12-20).
     */
    forget(ids: Iterable<string>): void {
        for (const id of ids) {
            if (typeof id !== 'string' || id.length === 0) continue
            this.seenIds.delete(id)
            this.seenLocalIds.delete(id)
            const linked = this.localIdToMessageId.get(id)
            if (linked) {
                this.seenIds.delete(linked)
                this.localIdToMessageId.delete(id)
            }
            // Also forget by hub message id: drop whatever localId pointed at it.
            for (const [localId, messageId] of this.localIdToMessageId) {
                if (messageId === id) {
                    this.seenLocalIds.delete(localId)
                    this.localIdToMessageId.delete(localId)
                }
            }
        }
    }

    /** Advance the sequence cursor without occupying a dedupe LRU slot. */
    observeSeq(seq: number | null | undefined): void {
        if (typeof seq === 'number') {
            this.lastSeenSeq = Math.max(this.lastSeenSeq ?? 0, seq)
        }
    }

    /** Returns true if this message should be processed; false to drop as a duplicate. */
    accept(message: { id?: string | null; seq?: number | null; localId?: string | null }): boolean {
        const id = typeof message.id === 'string' && message.id.length > 0 ? message.id : null
        const localId = typeof message.localId === 'string' && message.localId.length > 0 ? message.localId : null
        if ((localId !== null && this.seenLocalIds.has(localId)) || (id !== null && this.seenIds.has(id))) {
            // Refresh recency: the hub re-emits the same id every 5 s until the
            // CLI acks (releaseMatureScheduledMessages contract).  Without a
            // delete+re-add the entry stays at its first-insert position and can
            // be evicted by a burst of unrelated ids before the ack lands —
            // the next re-emit would then be treated as new and double-deliver.
            if (id !== null) {
                this.seenIds.delete(id)
                this.seenIds.add(id)
            }
            if (localId !== null) {
                this.seenLocalIds.delete(localId)
                this.seenLocalIds.add(localId)
            }
            return false
        }

        const seq = typeof message.seq === 'number' ? message.seq : null
        if (!id && seq !== null && this.lastSeenSeq !== null && seq <= this.lastSeenSeq) {
            return false
        }

        if (id) {
            this.seenIds.add(id)
            if (this.seenIds.size > this.capacity) {
                // Set iteration is insertion-ordered; with delete+re-add on dedup hit
                // (above) this becomes a true LRU eviction.
                const oldest = this.seenIds.values().next().value
                if (oldest !== undefined) this.seenIds.delete(oldest)
            }
        }
        if (localId) {
            this.seenLocalIds.add(localId)
            if (this.seenLocalIds.size > this.capacity) {
                const oldest = this.seenLocalIds.values().next().value
                if (oldest !== undefined) {
                    this.seenLocalIds.delete(oldest)
                    this.localIdToMessageId.delete(oldest)
                }
            }
            if (id) {
                this.localIdToMessageId.delete(localId)
                this.localIdToMessageId.set(localId, id)
                while (this.localIdToMessageId.size > this.capacity) {
                    const oldest = this.localIdToMessageId.keys().next().value
                    if (oldest === undefined) break
                    this.localIdToMessageId.delete(oldest)
                }
            }
        }
        if (seq !== null) {
            this.lastSeenSeq = Math.max(this.lastSeenSeq ?? 0, seq)
        }
        return true
    }
}

export type ApiSessionClientState = 'pending' | 'materializing' | 'active' | 'closed'

export type PendingSessionSnapshot = {
    metadata: Metadata | null
    agentState: AgentState | null
}

export type ApiSessionClientOptions = {
    /** Session factory enables the normal durable location. Tests may supply an isolated directory. */
    persistConsumption?: boolean | string
    /**
     * Keep the write-ahead record of what became of each prompt on its way into the agent (`DispatchJournal`). The
     * session factory turns it on for the flavors in `WRITE_AHEAD_FLAVORS` — at construction, so that the connection's
     * very first heartbeat already says so: that is the heartbeat on which the hub decides whether to ask this process
     * about the rows it inherited before settling any of them.
     */
    dispatchJournal?: boolean
    /**
     * This launcher can read the agent's own record back (`AgentRecordSource`, `deliveryEvidence.ts`). With it, a
     * prompt an earlier process of this session wrote down as about to go out is looked up in that record before it is
     * run again, and a `written` prompt the hub asks about is answered from the record instead of `unknown`. The
     * session factory turns it on for the flavors in `AGENT_RECORD_FLAVORS`.
     */
    agentRecord?: boolean
    materialize?: (snapshot: PendingSessionSnapshot, signal: AbortSignal) => Promise<Session>
    onMaterialized?: (session: Session, snapshot: PendingSessionSnapshot) => void
    hubEntryManager?: HubEntryManager
    activeHubEntryFilePath?: string | null
    watchActiveHubEntryFile?: boolean
    /** Injectable reconnect REST sync jitter calculator (for deterministic tests). */
    reconnectJitterMs?: (inWakeGrace: boolean) => number
}

type PendingOutboundEvent = {
    emit: () => void
    retention: 'lossless' | 'droppable'
}

import { HELD_LOCAL_IDS_LIMIT, SESSION_KEEP_ALIVE_INTERVAL_MS } from './keepAlive'

export { SESSION_KEEP_ALIVE_INTERVAL_MS }
export const RECONNECT_SYNC_JITTER_MAX_MS = 2_500
export const WAKE_RECONNECT_SYNC_JITTER_MIN_MS = 500
export const WAKE_RECONNECT_SYNC_JITTER_MAX_MS = 5_000
export const REBUILD_SOCKET_WAKE_COOLDOWN_MS = 3_000
export const BACKFILL_RETRY_DELAYS_MS = [2_000, 4_000, 8_000, 16_000, 30_000, 30_000] as const
export const BACKFILL_MAX_RETRIES = 6

const MAX_PENDING_DROPPABLE_EVENTS = 256
const MAX_ACTIVE_OUTBOUND_STREAMS = 64
const MATERIALIZATION_RETRY_MIN_MS = 1_000

function parseAgentStreamPayload(body: unknown): {
    kind: StreamKind
    streamId: string
    text: string
    live: boolean
} | null {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return null
    }
    const record = body as Record<string, unknown>
    const kind: StreamKind | null = record.type === 'message'
        ? 'text'
        : record.type === 'reasoning'
            ? 'reasoning'
            : null
    if (!kind) {
        return null
    }
    const streamId = typeof record.id === 'string' && record.id.trim().length > 0
        ? record.id
        : null
    if (!streamId || typeof record.message !== 'string') {
        return null
    }
    return {
        kind,
        streamId,
        text: record.message,
        live: record.live === true
    }
}
const MATERIALIZATION_RETRY_MAX_MS = 30_000
const UPDATE_METADATA_ACK_TIMEOUT_MS = 5_000
/** How long `update-state` waits for the hub's ack; see `updateAgentState`. */
const UPDATE_AGENT_STATE_ACK_TIMEOUT_MS = 5_000

/**
 * Computes reconnect REST sync jitter: `[0, 2500ms]` normally, or `[500, 5000ms]`
 * inside the post-sleep wake grace window so all waking sessions do not thundering-herd
 * `/cli/sessions/:id` and `/messages` at the same millisecond.
 */
export function computeReconnectSyncJitterMs(
    inWakeGrace: boolean,
    random: () => number = Math.random
): number {
    const draw = Math.min(Math.max(random(), 0), 1)
    if (inWakeGrace) {
        return WAKE_RECONNECT_SYNC_JITTER_MIN_MS
            + Math.round(draw * (WAKE_RECONNECT_SYNC_JITTER_MAX_MS - WAKE_RECONNECT_SYNC_JITTER_MIN_MS))
    }
    return Math.round(draw * RECONNECT_SYNC_JITTER_MAX_MS)
}

/**
 * Parses an HTTP 429 `Retry-After` response header (seconds or HTTP-date) into ms.
 */
export function parseRetryAfterMs(error: unknown, nowMs: number = Date.now()): number | null {
    if (!error || typeof error !== 'object') return null
    const response = (error as { response?: { status?: unknown; headers?: unknown } }).response
    if (!response || response.status !== 429 || !response.headers) return null

    let rawHeader: unknown
    const headers = response.headers as Record<string, unknown> & { get?: (name: string) => unknown }
    if (typeof headers.get === 'function') {
        rawHeader = headers.get('retry-after') ?? headers.get('Retry-After')
    } else {
        rawHeader = headers['retry-after'] ?? headers['Retry-After']
        if (rawHeader === undefined) {
            for (const [key, value] of Object.entries(headers)) {
                if (key.toLowerCase() === 'retry-after') {
                    rawHeader = value
                    break
                }
            }
        }
    }

    if (Array.isArray(rawHeader)) {
        rawHeader = rawHeader[0]
    }
    if (typeof rawHeader === 'number' && Number.isFinite(rawHeader)) {
        return Math.max(0, Math.round(rawHeader * 1_000))
    }
    if (typeof rawHeader !== 'string') return null

    const trimmed = rawHeader.trim()
    if (!trimmed) return null

    const seconds = Number(trimmed)
    if (Number.isFinite(seconds)) {
        return Math.max(0, Math.round(seconds * 1_000))
    }

    const targetTime = Date.parse(trimmed)
    if (Number.isFinite(targetTime)) {
        return Math.max(0, targetTime - nowMs)
    }

    return null
}

function isTransientMaterializationError(error: unknown): boolean {
    if (!axios.isAxiosError(error)) {
        return false
    }
    if (!error.response) {
        return true
    }
    const status = error.response.status
    return status === 408 || status === 425 || status === 429 || status >= 500
}

async function waitForAbortableDelay(
    ms: number,
    signal: AbortSignal,
    interruptSignal?: AbortSignal
): Promise<boolean> {
    if (signal.aborted || interruptSignal?.aborted) {
        return false
    }

    return await new Promise<boolean>((resolve) => {
        let settled = false
        const finish = (completed: boolean) => {
            if (settled) return
            settled = true
            clearTimeout(timeout)
            signal.removeEventListener('abort', onAbort)
            interruptSignal?.removeEventListener('abort', onAbort)
            resolve(completed)
        }
        const timeout = setTimeout(() => {
            finish(true)
        }, ms)
        const onAbort = () => {
            finish(false)
        }
        signal.addEventListener('abort', onAbort, { once: true })
        interruptSignal?.addEventListener('abort', onAbort, { once: true })
    })
}

function hasSameJsonValue(left: unknown, right: unknown): boolean {
    return JSON.stringify(left) === JSON.stringify(right)
}


/** How long the agent's own record may take to read before the answer goes out without it. */
const AGENT_RECORD_READ_TIMEOUT_MS = 3_000
/**
 * How long the hub may wait to be told that the agent took a prompt, while the agent's own record does not yet hold
 * it, and how often that is looked for. A launcher says "taken" as it sends, or as the agent answers for the turn —
 * and the agent writes the prompt to its record a few milliseconds after that and before it does any work on it
 * (measured: 5–13 ms on Codex 0.175.0). A process that dies in between leaves the hub a row it has written down as
 * run, and a record that says the prompt never arrived. The wait is for that; its end is for a record this build
 * cannot read, which must not hold a prompt up.
 */
const CONSUMED_UNTIL_ON_RECORD_MS = 3_000
const CONSUMED_RECORD_POLL_MS = 5

/** The read itself, or `null` — "not read" — if it fails or is not back in time (`AGENT_RECORD_READ_TIMEOUT_MS`). */
function withinAgentRecordTimeout(read: Promise<AgentRecord | null>): Promise<AgentRecord | null> {
    return new Promise((resolve) => {
        let settled = false
        const settle = (value: AgentRecord | null): void => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            resolve(value)
        }
        const timer = setTimeout(() => settle(null), AGENT_RECORD_READ_TIMEOUT_MS)
        timer.unref?.()
        read.then((value) => settle(value), () => settle(null))
    })
}
export class ApiSessionClient extends EventEmitter {
    readonly observer = new OperationObserver()
    private reconnectHandler: ((metadataRefreshed?: boolean) => void) | null = null
    onReconnect(handler: ((metadataRefreshed?: boolean) => void) | null): void { this.reconnectHandler = handler }
    private metadataAppliedHandler: (() => void) | null = null
    /** Runs after every applied metadata snapshot: remote update, update ack, refresh, materialization. */
    onMetadataApplied(handler: (() => void) | null): void { this.metadataAppliedHandler = handler }
    /** When false, socket.io must not keep the CLI immortal after hub archive (#1910). */
    private allowReconnect = true
    /**
     * Latch for hub-archived EXIT (#1911 criterion 6). Bootstrap may apply
     * hub-archived via updateMetadata CAS before flavor runners call
     * registerKillSessionHandler; EventEmitter does not replay past emits, so
     * the handler must read this synchronously at registration.
     */
    hubArchived = false
    /**
     * Peer-tools kill switch captured from THIS session's create/fetch
     * response and resolved through the machine-level deploy override at
     * capture time (a non-empty BERRY_DISABLE_PEER_TOOLS beats the hub value in
     * both directions; undefined when an older hub does not send it, or until
     * a lazy pending session materializes). Authoritative for tool
     * registration, prompts and wrapped-agent child env derived from this
     * session; the module-wide preference only serves as fallback (#2056
     * review: keep the resolved preference scoped per session/root).
     */
    peerToolsDisabled?: boolean
    /**
     * Present only when the hub marks this session as a bot's home chat
     * (bootstrap snapshot). Gates the bot tools (`bot_item` / `bot_task`),
     * `BERRY_BOT_ID` in the wrapped agent's environment, and the hub-side
     * reply-receipt default for peers this session opens. Undefined for
     * workers and ordinary sessions, or until a lazy pending session
     * materializes.
     */
    botId?: string
    private readonly token: string
    readonly sessionId: string
    private metadata: Metadata | null
    private metadataVersion: number
    private agentState: AgentState | null
    private agentStateVersion: number
    private socket: Socket<ServerToClientEvents, ClientToServerEvents>
    private readonly hubEntryManager: HubEntryManager
    private readonly ownsHubEntryManager: boolean
    private hubEntryUnsubscribe: (() => void) | null = null
    private pendingMessages: { message: UserMessage; localId?: string }[] = []
    private pendingHubPromptEchoes: { text: string; localIds: string[] }[] = []
    private pendingMessageCallback: ((message: UserMessage, localId?: string) => void) | null = null
    private cancelQueuedMessageCallback: ((localId: string) => QueueCancelResult | Promise<QueueCancelResult>) | null = null
    private retryQueuedMessageCallback: ((localId: string) => boolean | Promise<boolean>) | null = null
    private beforeReuseLocalIdCallback: ((localId: string) => boolean | Promise<boolean>) | null = null
    /**
     * Upper bound for the preparation reuse gate during a forced retry — kept
     * just under the hub's forced-retry ack budget so the hub never times out
     * while the CLI still admits the copy afterwards (which would leave the
     * row queued and invite a duplicate delivery).
     */
    private static readonly REUSE_GATE_DEADLINE_MS = 4500
    private static readonly CONSUMED_LOCAL_ID_CAPACITY = 1024
    private static readonly MESSAGES_CONSUMED_ACK_TIMEOUT_MS = 5_000
    /** localIds whose forced-retry reuse gate is currently awaiting flavor preparation, with overlap counts. */
    private readonly inFlightForcedRetries = new Map<string, number>()
    /** localIds cancelled while their forced-retry gate was in flight; the retry must not dispatch. */
    private readonly invalidatedForcedRetries = new Set<string>()
    /** Forced DSH admissions are specific to an exact Hub connection. */
    private readonly dshForcedAdmissions = new Map<string, string>()
    /**
     * Bounded LRU of user prompt localIds this CLI already consumed and tried
     * to acknowledge. When a half-open socket drops `messages-consumed`, the
     * hub's later replay matches here: never re-enqueue, and re-emit the ACK.
     */
    private readonly consumedLocalIds = new Map<string, { clearQueuedThinkingGrace?: boolean; steered?: boolean }>()
    /** True once an entry rolled out of `consumedLocalIds`; a missing lookup after that cannot prove `absent`. */
    private consumedLocalIdsEvicted = false
    private readonly processStartedAt = Date.now()
    /**
     * What this process's launcher can say about a prompt id (`verify-delivery`): the queue knows what it still holds,
     * the native transcript knows what it took. Installed by the launcher; without it every answer is `unknown`, which
     * is the honest answer for a runtime that has no such record.
     */
    private deliveryVerifier: ((
        localIds: string[],
        createdAtByLocalId?: Record<string, number>
    ) => Record<string, 'invoked' | 'held' | 'absent' | 'unknown'>) | null = null
    /**
     * When this process began serving the session: the anchor that makes an `absent` answer provable. A row created
     * before this instant may have been handled by a predecessor this process cannot speak for.
     */
    private readonly deliveryCoverageStart = Date.now()
    /**
     * Says which waiting prompts this process holds, for the heartbeat (see `keepAlive`); installed by the launcher
     * from the queue it serves. `null` when the launcher gave none: the heartbeat then says nothing, and the hub
     * replays everything on every beat, as it did before 2026-12-24.
     */
    private heldLocalIdsSource: (() => string[] | null) | null = null
    /**
     * Says which prompts the launcher holds that are not in its queue yet — taken from `onUserMessage`, and being made
     * ready: the session itself is still starting, an attachment is being prepared, a command resolved. Read with the
     * queue's list on each heartbeat, and whenever a prompt the queue does not list is asked about. `null` when the
     * launcher gave none: what is parked in this client is all that counts then.
     */
    private handoffHeldSource: (() => readonly string[]) | null = null
    /**
     * Unacknowledged `messages-consumed` localIds awaiting hub receipt. Retained
     * on disconnect, ack timeout, or `{ ok: false }` and flushed automatically on reconnect.
     */
    private readonly consumptionJournal?: ConsumptionJournal
    /**
     * What became of each prompt on its way into the agent, written down before the fact (`DispatchJournal`). Present
     * only for a launcher that writes `written` before every byte it sends; for any other, memory is all there is and
     * a prompt older than this process is answered `unknown`, as it always was.
     */
    private readonly dispatchJournal: DispatchJournal | null = null
    /** True for a flavor whose launcher reads the agent's own record back (`agentRecord` option, `deliveryEvidence.ts`). */
    private readonly agentRecordExpected: boolean
    /** The launcher's read of the agent's own record of the prompts it took (`AgentRecordSource`); `null` until installed. */
    private agentRecordSource: AgentRecordSource | null = null
    /** The agent's own session a prompt is being written into, when the launcher knows it (`notePromptWritten`). */
    private nativeSessionSource: (() => string | null) | null = null
    /** The prompts whose agent record is being read right now, each with the answer it is waiting for: one prompt, one read, one answer. */
    private readonly settlingByRecord = new Map<string, Promise<AgentRecordVerdict>>()
    /** The prompts the agent's own record has been read holding already: there is nothing to wait for when the hub is to be told. */
    private readonly onTheAgentRecord = new Set<string>()
    /** The one re-read a replayed prompt is given once the agent has had time to put it on its record. */
    private readonly agentRecordRetries = new Map<string, ReturnType<typeof setTimeout>>()
    private readonly pendingConsumedAcks = new Map<string, { clearQueuedThinkingGrace?: boolean; steered?: boolean }>()
    private readonly incomingFilter = new IncomingMessageFilter()
    /**
     * What this process still owes the hub about prompt rows: one it took for dispatch and is not going to run, or one
     * it keeps as "outcome unknown". Kept until the hub answers and said again on every reconnect, so that a line that
     * drops at the wrong moment cannot leave the hub's ledger and this process disagreeing (2026-12-22: a task prompt
     * waited 3h27m while each end waited on the other). See `DeliveryAssertionOutbox`.
     */
    private readonly deliveryAssertions = new DeliveryAssertionOutbox({
        onExhausted: (entry) => logger.warn('[API] the hub never answered a delivery assertion; its own clock settles the row', {
            localId: entry.localId, kind: entry.kind, sends: entry.sends
        })
    })
    /** Prompts whose replay this process refused and already said so: a hub that keeps replaying does not flood the log. */
    private readonly reportedReplayRefusals = new Set<string>()
    private static readonly REPLAY_REFUSAL_CAPACITY = 256

    /**
     * Let the hub re-deliver these message ids: they were accepted here but the
     * agent could not dispatch them (e.g. DSH failed to recover), so the next
     * `session-alive` replay must not be swallowed by the duplicate filter.
     *
     * What was written down about them stays. "Taken into the queue, never written to the agent" is exactly what the
     * process after a crash needs to read for a row that was let go with the line down — the hub may still hold it as
     * taken for delivery, and only that record lets it answer `absent` and have the row sent again
     * (`DispatchJournal`). A record is retired by the hub's acknowledgement, or by its own lifetime — not by this.
     */
    forgetIncomingMessages(ids: readonly string[]): void {
        this.incomingFilter.forget(ids)
    }

    /** One line per prompt: the hub handed it over again, and this process would not take it. */
    private reportReplayRefusal(localId: string): void {
        if (this.reportedReplayRefusals.has(localId)) return
        this.reportedReplayRefusals.add(localId)
        if (this.reportedReplayRefusals.size > ApiSessionClient.REPLAY_REFUSAL_CAPACITY) {
            const oldest = this.reportedReplayRefusals.values().next().value
            if (oldest !== undefined) this.reportedReplayRefusals.delete(oldest)
        }
        logger.warn('[API] the hub replayed a prompt this process keeps as outcome unknown; not taking it again, and telling the hub', {
            localId
        })
    }
    private reconciledRewindOperationId: string | undefined
    // truncateFromLocalId of the Claude rewind intent last seen in metadata.
    private observedClaudeRewindId: string | undefined
    private incomingCursorEpoch = 0
    private pendingRewindBackfill: { operationId: string; epoch: number; afterSeq: number } | null = null
    private rewindBackfillScheduled = false
    private backfillInFlight: Promise<void> | null = null
    private backfillRetryTimer: ReturnType<typeof setTimeout> | null = null
    private backfillRetryAttempt = 0
    private reconnectSyncTimer: ReturnType<typeof setTimeout> | null = null
    private readonly computeReconnectJitterMs: (inWakeGrace: boolean) => number
    private readonly wakeDetector: SystemWakeDetector
    private needsBackfill = false
    private hasConnectedOnce = false
    private lastConnectInitiatedAt = 0
    // Replayed on (re)connect: a volatile heartbeat sent while disconnected is dropped (#2053).
    private latestKeepAlive: Omit<Parameters<ClientToServerEvents['session-alive']>[0], 'sid' | 'time'> | null = null
    readonly rpcHandlerManager: RpcHandlerManager
    private readonly terminalManager: TerminalManager
    private agentTerminalResize: ((cols: number, rows: number) => void) | null = null
    // Writes raw keystroke(s) from a web viewer into the agent PTY (interactive
    // TUI navigation). Null until the agent is spawned and after it exits.
    private agentTerminalSendKeys: ((data: string) => void) | null = null
    private lastAgentTerminalSize: { cols: number; rows: number } | null = null
    // The agent PTY emits a high-frequency byte stream (spinners ~10Hz, full
    // redraws). Only forward it to the hub while a viewer is actually subscribed
    // to the agent terminal — otherwise the hub relays it to an empty room and
    // buffers it for no one. Enabled on (re)subscribe, disabled when the last
    // viewer leaves. Default false: chat-only users never open the raw terminal,
    // so nothing is streamed for them.
    private agentTerminalActive = false
    // In-memory chunk ring copy of the recent agent-PTY screen (bounded to
    // 256 KiB), captured regardless of the network gate so a subscribing viewer
    // can be replayed the current screen without O(256 KiB) per-chunk copies.
    private agentTerminalLocalChunks: string[] = []
    private agentTerminalLocalHead = 0
    private agentTerminalLocalLength = 0
    // Coalescing & high-watermark queue for live agent-terminal:output frames.
    private agentTerminalPendingChunks: string[] = []
    private agentTerminalPendingHead = 0
    private agentTerminalPendingBytes = 0
    private agentTerminalFlushTimer: ReturnType<typeof setTimeout> | null = null
    private agentStateLock = new AsyncLock()
    private metadataLock = new AsyncLock()
    private state: ApiSessionClientState
    // Timestamp of the last accepted wake() — throttles repeated hub
    // 'session-wake' notifications for the same queued-message burst.
    private lastWakeAt: number | undefined
    private readonly materializer?: ApiSessionClientOptions['materialize']
    private readonly onMaterialized?: ApiSessionClientOptions['onMaterialized']
    private materializationTask: Promise<boolean> | null = null
    private materializationAbortController: AbortController | null = null
    private materializationRetryAbortController: AbortController | null = null
    private materializationDrainRequested = false
    private awaitingMaterializedConnection = false
    private metadataChangedDuringAttempt = false
    private agentStateChangedDuringAttempt = false
    private readonly pendingOutboundEvents: PendingOutboundEvent[] = []
    private readonly activeOutboundStreams = new Map<string, { kind: StreamKind; text: string; seq: number }>()
    private didWarnPendingQueueFull = false

    constructor(token: string, session: Session, options: ApiSessionClientOptions = {}) {
        super()
        this.token = token
        this.sessionId = session.id
        if (session.id && Number.isFinite(session.createdAt) && options.persistConsumption) {
            const home = typeof options.persistConsumption === 'string' ? options.persistConsumption : configuration.happyHomeDir
            this.consumptionJournal = new ConsumptionJournal(home, configuration.apiUrl,
                session.namespace, session.id, session.createdAt)
            for (const [id, flags] of this.consumptionJournal.restore()) {
                this.pendingConsumedAcks.set(id, flags)
                this.consumedLocalIds.set(id, flags)
            }
        }
        if (session.id && Number.isFinite(session.createdAt) && options.dispatchJournal && options.persistConsumption) {
            const home = typeof options.persistConsumption === 'string' ? options.persistConsumption : configuration.happyHomeDir
            this.dispatchJournal = new DispatchJournal(home, configuration.apiUrl, session.namespace, session.id, session.createdAt)
            // What the process before this one wrote down and never settled is read before the first prompt arrives.
            this.dispatchJournal.restore()
        }
        this.agentRecordExpected = options.agentRecord === true && this.dispatchJournal !== null
        this.metadata = session.metadata
        this.reconcileCommittedRewindCursor(this.metadata)
        this.metadataVersion = session.metadataVersion
        this.agentState = session.agentState
        this.agentStateVersion = session.agentStateVersion
        const bootstrapSnapshot = (session as SessionBootstrapInfo).peerToolsDisabled
        this.peerToolsDisabled = bootstrapSnapshot === undefined ? undefined : resolveSessionPeerToolsDisabled(bootstrapSnapshot)
        const bootstrapBotId = (session as SessionBootstrapInfo).botId
        this.botId = bootstrapBotId ? bootstrapBotId : undefined
        this.materializer = options.materialize
        this.onMaterialized = options.onMaterialized
        this.computeReconnectJitterMs = options.reconnectJitterMs ?? ((inWakeGrace) => computeReconnectSyncJitterMs(inWakeGrace))
        this.state = this.materializer ? 'pending' : 'active'

        this.rpcHandlerManager = new RpcHandlerManager({
            scopePrefix: this.sessionId,
            logger: (msg, data) => logger.debug(msg, data)
        })

        if (this.metadata?.path) {
            registerCommonHandlers(this.rpcHandlerManager, this.metadata.path, {
                getHubUrl: () => this.hubEntryManager.getActiveBaseUrl(),
                getHubHeaders: () => buildHubRequestHeaders({})
            })
        }

        if (options.hubEntryManager) {
            this.hubEntryManager = options.hubEntryManager
            this.ownsHubEntryManager = false
        } else {
            const ring = buildHubEntryRotation(configuration.apiUrl, process.env.BERRY_API_FALLBACK_URLS)
            const hasFallbacks = ring.length > 1
            const shared = getSharedHubEntryManager()
            const sharedInitial = ring.length > 0 && shared.getPrimaryBaseUrl() === ring[0]
                ? shared.getActiveBaseUrl()
                : undefined
            const initialActiveUrl = process.env[HUB_ENTRY_ENV_VAR] || sharedInitial
            const stateFilePath = options.activeHubEntryFilePath !== undefined
                ? options.activeHubEntryFilePath
                : (hasFallbacks ? activeHubEntryFilePath() : null)
            const watchStateFile = options.watchActiveHubEntryFile ?? (hasFallbacks && stateFilePath !== null)
            const enablePrimaryProbe = hasFallbacks && !watchStateFile && !process.env[HUB_ENTRY_ENV_VAR]
            this.hubEntryManager = new HubEntryManager({
                primaryUrl: configuration.apiUrl,
                fallbackUrlsEnv: process.env.BERRY_API_FALLBACK_URLS,
                initialActiveUrl,
                failoverAfter: resolveFailoverThreshold(process.env.BERRY_API_FAILOVER_AFTER),
                enablePrimaryProbe,
                stateFilePath,
                persistState: false,
                watchStateFile,
            })
            this.ownsHubEntryManager = true
        }

        this.wakeDetector = new SystemWakeDetector({
            onWake: () => {
                this.hubEntryManager.enterWakeGraceWindow(WAKE_GRACE_WINDOW_MS)
            }
        })

        this.terminalManager = new TerminalManager({
            sessionId: this.sessionId,
            getSessionPath: () => this.metadata?.path ?? null,
            isSocketConnected: () => this.socket.connected,
            onReady: (payload) => this.socket.emit('terminal:ready', payload),
            onOutput: (payload) => this.socket.emit('terminal:output', payload),
            onExit: (payload) => this.socket.emit('terminal:exit', payload),
            onError: (payload) => this.socket.emit('terminal:error', payload)
        })

        this.hubEntryUnsubscribe = this.hubEntryManager.onChange((nextEntry, reason, previousEntry) => {
            logger.debug(`[API] Session ${this.sessionId} switching hub entry ${previousEntry} -> ${nextEntry} (reason=${reason})`)
            const shared = getSharedHubEntryManager()
            if (shared !== this.hubEntryManager && shared.getPrimaryBaseUrl() === this.hubEntryManager.getPrimaryBaseUrl()) {
                shared.selectEntry(nextEntry, reason)
            }
            this.rebuildSocket(reason)
        })

        this.socket = this.createSocket()

        if (this.state === 'active') {
            this.wakeDetector.start()
            this.socket.connect()
        }
    }

    /** Returns true while inside the post-sleep wake grace window. */
    isInWakeGraceWindow(): boolean {
        return this.wakeDetector.isInGraceWindow() || this.hubEntryManager.isInWakeGraceWindow()
    }

    private clearReconnectSyncTimer(): void {
        if (this.reconnectSyncTimer) {
            clearTimeout(this.reconnectSyncTimer)
            this.reconnectSyncTimer = null
        }
    }

    private clearBackfillRetryTimer(resetAttempts = true): void {
        if (this.backfillRetryTimer) {
            clearTimeout(this.backfillRetryTimer)
            this.backfillRetryTimer = null
        }
        if (resetAttempts) {
            this.backfillRetryAttempt = 0
        }
    }

    /** The hub entry this session's socket and REST backfill currently target. */
    currentHubEntry(): string {
        return this.hubEntryManager.getActiveBaseUrl()
    }

    private createSocket(): Socket<ServerToClientEvents, ClientToServerEvents> {
        const socket: Socket<ServerToClientEvents, ClientToServerEvents> = io(`${this.hubEntryManager.getActiveBaseUrl()}/cli`, {
            auth: {
                token: this.token,
                clientType: 'session-scoped' as const,
                sessionId: this.sessionId,
                // True only when this process really can answer `verify-delivery`: a runner that advertises the
                // capability for a session whose launcher never installed an answerer made the hub ask a question that
                // could only come back `unknown` (2026-12-17 retrospective, category C).
                deliveryVerify: this.deliveryVerifier !== null,
            },
            path: '/socket.io/',
            transports: ['websocket'],
            autoConnect: false,
            timeout: DEFAULT_SOCKET_CONNECT_TIMEOUT_MS,
            ...sessionSocketReconnectOptions(),
            ...buildSocketIoExtraHeaderOptions()
        })

        // "Do you hold this prompt?" — the hub's only way out of a delivery it could not prove (see
        // `shared/src/deliveryVerify.ts`). An id this process cannot speak to is `unknown`, never `absent`.
        socket.on('verify-delivery', (data, ack) => {
            const reply = typeof ack === 'function' ? ack : () => {}
            void this.answerDeliveryVerify(socket, data, reply)
        })

        // The hub settled prompts as taken on this process's word. That word is not acknowledged the way
        // `messages-consumed` is, so the hub says when it has acted on it: what was written down about them is retired.
        socket.on(DELIVERY_SETTLED_EVENT, (data: unknown) => {
            if (this.socket !== socket) return
            const settled = data && typeof data === 'object' ? data as Record<string, unknown> : {}
            if (settled.sid !== this.sessionId || !Array.isArray(settled.localIds)) return
            this.retireSettledPrompts(settled.localIds.filter((id): id is string => typeof id === 'string' && id.length > 0))
        })

        socket.on('observation-ready', () => {
            if (this.socket === socket && this.state !== 'closed') this.observer.start('session', this.sessionId, this.token, () => this.socket)
        })
        socket.on('connect', () => {
            if (this.socket !== socket) return
            logger.debug('Socket connected successfully')
            this.hubEntryManager.recordConnect()
            this.emit('connection-start')
            this.awaitingMaterializedConnection = false
            this.rpcHandlerManager.onSocketConnect(this.socket)
            const aliveTerminalIds = this.terminalManager.onReconnect()
            if (aliveTerminalIds.length > 0) {
                this.socket.emit('terminal:reattach', {
                    sessionId: this.sessionId,
                    terminalIds: aliveTerminalIds
                })
            }
            const isReconnect = this.hasConnectedOnce
            if (isReconnect) {
                this.needsBackfill = true
            }
            this.hasConnectedOnce = true
            this.flushPendingConsumedAcks()
            // A new connection is where what the last one did not deliver is said again.
            this.flushDeliveryAssertions(true)
            this.socket.emit('session-alive', {
                sid: this.sessionId,
                time: Date.now(),
                thinking: false,
                ...this.latestKeepAlive,
                deliveryVerify: this.deliveryVerifier !== null,
                ...this.journalHeartbeat
            })

            // Hub may have archived while we were offline (KillSession miss +
            // no live update-session). On reconnect, stagger REST sync with
            // jitter ([0, 2500ms], or [500, 5000ms] inside wake grace window)
            // and complete refreshMetadata() strictly before backfillMessages()
            // so hub-archived can stop reconnect immortality (#1910).
            this.clearReconnectSyncTimer()
            const runPostConnectSync = async () => {
                if (this.state !== 'active' || this.socket !== socket || !socket.connected) {
                    return
                }
                let metadataRefreshed = false
                if (isReconnect) {
                    try {
                        metadataRefreshed = await this.refreshMetadata()
                    } catch {
                        metadataRefreshed = false
                    }
                    if (this.isClosed() || this.socket !== socket) {
                        return
                    }
                    if (this.observedClaudeRewindId !== undefined) {
                        this.armRewindBackfill(`claude:${this.observedClaudeRewindId}`)
                    }
                }
                if (this.state === 'active' && this.allowReconnect && this.socket === socket && socket.connected) {
                    void this.backfillIfNeeded()
                }
                if (isReconnect) {
                    this.reconnectHandler?.(metadataRefreshed)
                }
                if (this.state === 'active' && this.allowReconnect) this.emit('connected')
            }

            if (isReconnect) {
                const jitterMs = Math.max(0, this.computeReconnectJitterMs(this.isInWakeGraceWindow()))
                if (jitterMs > 0) {
                    this.reconnectSyncTimer = setTimeout(() => {
                        this.reconnectSyncTimer = null
                        void runPostConnectSync()
                    }, jitterMs)
                    this.reconnectSyncTimer.unref?.()
                } else {
                    void runPostConnectSync()
                }
            } else {
                void runPostConnectSync()
            }
        })

        socket.on('rpc-request', async (data: { method: string; params: string; callId?: string }, callback: (response: string) => void) => {
            if (this.socket !== socket) return
            callback(await this.rpcHandlerManager.handleRequest(data))
        })

        socket.on('rpc-cancel', (data: { callId?: string }) => {
            if (this.socket !== socket) return
            if (typeof data?.callId === 'string') {
                this.rpcHandlerManager.cancelRequest(data.callId)
            }
        })

        socket.on('disconnect', (reason) => {
            if (this.socket === socket) this.observer.disconnect()
            if (this.socket !== socket) return
            logger.debug('[API] Socket disconnected:', reason)
            this.clearReconnectSyncTimer()
            this.clearBackfillRetryTimer(true)
            this.activeOutboundStreams.clear()
            this.rpcHandlerManager.onSocketDisconnect()
            if (!this.allowReconnect) {
                this.terminalManager.closeAll()
                try {
                    this.socket.io.opts.reconnection = false
                    this.socket.disconnect()
                } catch { /* already tearing down */ }
                return
            }
            // Keep running user Shell PTYs alive across transient disconnects
            // during the grace window so reconnects can reattach without losing state.
            this.terminalManager.onDisconnect()
            if (this.hasConnectedOnce) {
                this.needsBackfill = true
            }
            this.hubEntryManager.recordDisconnect(reason)
        })

        socket.on('connect_error', (error) => {
            if (this.socket !== socket) return
            logger.debug('[API] Socket connection error:', error)
            this.rpcHandlerManager.onSocketDisconnect()
            if (this.allowReconnect && this.state === 'active') {
                this.hubEntryManager.recordConnectError(error)
            }
        })

        socket.on('error', (payload) => {
            if (this.socket !== socket) return
            logger.debug('[API] Socket error:', payload)
        })

        const handleTerminalEvent = <T extends { sessionId: string }>(
            schema: ZodType<T>,
            handler: (payload: T) => void
        ) => (data: unknown) => {
            if (this.socket !== socket) return
            const parsed = schema.safeParse(data)
            if (!parsed.success) {
                return
            }
            if (parsed.data.sessionId !== this.sessionId) {
                return
            }
            handler(parsed.data)
        }

        socket.on('terminal:open', handleTerminalEvent(TerminalOpenPayloadSchema, (payload) => {
            this.terminalManager.create(payload.terminalId, payload.cols, payload.rows)
        }))

        socket.on('terminal:write', handleTerminalEvent(TerminalWritePayloadSchema, (payload) => {
            this.terminalManager.write(payload.terminalId, payload.data)
        }))

        socket.on('terminal:resize', handleTerminalEvent(TerminalResizePayloadSchema, (payload) => {
            this.terminalManager.resize(payload.terminalId, payload.cols, payload.rows)
        }))

        socket.on('terminal:close', handleTerminalEvent(TerminalClosePayloadSchema, (payload) => {
            this.terminalManager.close(payload.terminalId)
        }))

        // Agent-terminal viewer: resize the agent PTY to the viewer's size, and
        // force a repaint when a viewer (re)subscribes so it sees the live screen
        // instead of a stale/black buffer replay.
        socket.on('agent-terminal:resize', handleTerminalEvent(AgentTerminalResizePayloadSchema, (payload) => {
            this.lastAgentTerminalSize = { cols: payload.cols, rows: payload.rows }
            this.agentTerminalResize?.(payload.cols, payload.rows)
        }))

        // Raw keystroke(s) typed by a viewer → write into the agent PTY. No-op
        // (controls null) before the agent is spawned or after it exits.
        socket.on('agent-terminal:input', handleTerminalEvent(AgentTerminalInputPayloadSchema, (payload) => {
            this.agentTerminalSendKeys?.(payload.data)
        }))

        socket.on('agent-terminal:refresh', handleTerminalEvent(AgentTerminalRefreshPayloadSchema, (payload) => {
            // A viewer is subscribed → start streaming (enable BEFORE replay so
            // the bytes flow), replay the locally-captured current screen (works
            // even for resumed sessions that don't repaint), then nudge a repaint
            // as a belt-and-suspenders for any truncated head sequence.
            this.agentTerminalActive = true
            this.emitAgentTerminalLocalReplay(payload.targetSocketId)
            this.forceAgentTerminalRepaint()
        }))

        socket.on('agent-terminal:idle', handleTerminalEvent(AgentTerminalRefreshPayloadSchema, () => {
            // Last viewer left — stop streaming the PTY to the hub.
            this.agentTerminalActive = false
            this.clearAgentTerminalPendingOutput()
        }))

        // R3-13: Lightweight control directive asking CLI to stream raw binary
        // directly to Hub `/cli/blob-transfer/:ticket` without Base64 bloat.
        socket.on('blob-push-request', (data: unknown) => {
            if (this.socket !== socket) return
            const parsed = BlobPushRequestPayloadSchema.safeParse(data)
            if (!parsed.success || parsed.data.sessionId !== this.sessionId) {
                return
            }
            void handleBlobPushRequest(parsed.data, {
                workingDirectory: this.metadata?.path,
                getHubUrl: () => this.hubEntryManager.getActiveBaseUrl(),
                getHubHeaders: () => buildHubRequestHeaders({})
            }).catch((error) => {
                logger.debug('[API] blob-push-request failed:', error)
            })
        })

        socket.on('update', async (data: Update, ack?: (response: { removed: boolean; inFlight?: boolean; indeterminate?: boolean; accepted?: boolean; consumed?: boolean }) => void) => {
            if (this.socket !== socket) return
            try {
                if (!data.body) return

                if (data.body.t === 'new-message') {
                    this.handleIncomingMessage(data.body.message)
                    return
                }

                if (data.body.t === 'retry-queued-message') {
                    const origin = this.socket.id
                    // Explicit user retry: release any held in-memory
                    // reservation and bypass the normal message-id dedup.
                    let accepted = true
                    if (data.body.localId) {
                        const cancellation = this.cancelQueuedMessage(data.body.localId)
                        const cancelled = cancellation instanceof Promise ? await cancellation : cancellation
                        accepted = cancelled !== 'in-flight' && cancelled !== 'consumed'
                        if (cancelled === 'indeterminate') {
                            accepted = await this.retryQueuedMessageCallback?.(data.body.localId) === true
                        }
                        if (cancelled === 'consumed') {
                            ack?.({ removed: false, accepted: false, consumed: true })
                            return
                        }
                        if (accepted && this.beforeReuseLocalIdCallback) {
                            const pending = this.inFlightForcedRetries.get(data.body.localId) ?? 0
                            this.inFlightForcedRetries.set(data.body.localId, pending + 1)
                            try {
                                const gate = Promise.resolve(this.beforeReuseLocalIdCallback(data.body.localId))
                                const settled = gate.then(() => true as const)
                                const deadline = new Promise<false>((resolve) => {
                                    const timer = setTimeout(() => resolve(false), ApiSessionClient.REUSE_GATE_DEADLINE_MS)
                                    timer.unref?.()
                                })
                                const withinBudget = await Promise.race([settled, deadline])
                                accepted = withinBudget
                                    && await gate === true
                                    && !this.invalidatedForcedRetries.has(data.body.localId)
                            } finally {
                                const remaining = (this.inFlightForcedRetries.get(data.body.localId) ?? 1) - 1
                                if (remaining <= 0) {
                                    this.inFlightForcedRetries.delete(data.body.localId)
                                    this.invalidatedForcedRetries.delete(data.body.localId)
                                } else {
                                    this.inFlightForcedRetries.set(data.body.localId, remaining)
                                }
                            }
                        }
                    }
                    if (accepted && this.metadata?.flavor === 'dsh') {
                        if (!origin || !ack || !this.socket.connected || this.socket.id !== origin) {
                            ack?.({ removed: false, accepted: false })
                            return
                        }
                        const localId = data.body.localId
                        if (localId) {
                            this.dshForcedAdmissions.delete(localId)
                            this.dshForcedAdmissions.set(localId, origin)
                            if (this.dshForcedAdmissions.size > ApiSessionClient.CONSUMED_LOCAL_ID_CAPACITY) {
                                const oldest = this.dshForcedAdmissions.keys().next().value
                                if (oldest !== undefined) this.dshForcedAdmissions.delete(oldest)
                            }
                        }
                    }
                    if (accepted) {
                        // Queue wakeups resume asynchronously: the admission
                        // ACK below is sent before DSH can ask for reservation.
                        this.handleIncomingMessage(data.body.message, true)
                    }
                    ack?.({ removed: false, accepted })
                    return
                }

                if (data.body.t === 'cancel-queued-message') {
                    const cancellation = data.body.localId
                        ? this.cancelQueuedMessage(data.body.localId)
                        : false
                    if (data.body.localId && this.inFlightForcedRetries.has(data.body.localId)) {
                        this.invalidatedForcedRetries.add(data.body.localId)
                    }
                    const result = cancellation instanceof Promise ? await cancellation : cancellation
                    ack?.({
                        removed: result === true,
                        inFlight: result === 'in-flight',
                        indeterminate: result === 'indeterminate',
                        consumed: result === 'consumed'
                    })
                    return
                }

                if (data.body.t === 'update-session') {
                    if (data.body.metadata && data.body.metadata.version > this.metadataVersion) {
                        this.applyRemoteMetadata(data.body.metadata.version, data.body.metadata.value)
                    }
                    if (data.body.agentState && data.body.agentState.version > this.agentStateVersion) {
                        const next = data.body.agentState.value
                        if (next == null) {
                            this.agentState = null
                        } else {
                            const parsed = AgentStateSchema.safeParse(next)
                            if (parsed.success) {
                                this.agentState = parsed.data
                            } else {
                                logger.debug('[API] Ignoring invalid agentState update', { version: data.body.agentState.version })
                            }
                        }
                        this.agentStateVersion = data.body.agentState.version
                    }
                    return
                }

                this.emit('message', data.body)
            } catch (error) {
                logger.debug('[SOCKET] [UPDATE] [ERROR] Error handling update', { error })
                if (data.body?.t === 'cancel-queued-message' || data.body?.t === 'retry-queued-message') {
                    ack?.({ removed: false, accepted: false, indeterminate: true })
                }
            }
        })

        return socket
    }

    /**
     * Smoothly rebuilds the underlying Socket.IO connection against the newly
     * active hub entry while preserving all in-memory session state
     * (`incomingFilter`, `consumedLocalIds`, `pendingConsumedAcks`,
     * `pendingMessages`, PTYs, and metadata/agentState).
     */
    private rebuildSocket(_reason: HubEntryChangeReason): void {
        if (this.state === 'closed' || !this.allowReconnect) {
            return
        }
        this.clearReconnectSyncTimer()
        this.clearBackfillRetryTimer(true)
        const previousSocket = this.socket
        const shouldConnect = this.state === 'active'
        if (shouldConnect) {
            if (this.hasConnectedOnce) {
                this.needsBackfill = true
            }
            this.rpcHandlerManager.onSocketDisconnect()
            this.terminalManager.onDisconnect()
        }
        try {
            if (previousSocket.io?.opts) {
                previousSocket.io.opts.reconnection = false
            }
        } catch { /* minimal mock or mid-teardown */ }
        try {
            previousSocket.removeAllListeners?.()
        } catch { /* minimal mock */ }
        try {
            if (typeof previousSocket.close === 'function') {
                previousSocket.close()
            } else {
                previousSocket.disconnect()
            }
        } catch { /* already closed */ }

        this.socket = this.createSocket()
        if (shouldConnect) {
            this.lastConnectInitiatedAt = Date.now()
            this.socket.connect()
        }
    }

    /**
     * Force an immediate reconnection attempt, bypassing the socket.io
     * reconnection backoff. The runner daemon invokes this (via SIGUSR2)
     * when the hub signals 'session-wake': messages are queued for this
     * session but its socket is not connected. No-op when already connected,
     * when a socket rebuild just initiated a handshake (<3s ago, eliminating
     * the SIGUSR2 × fs.watch double-connect race), or when a wake arrived very
     * recently.
     */
    wake(): void {
        if (this.state !== 'active') {
            return
        }
        // Sync runner-published active hub entry first so SIGUSR2 immediately
        // migrates even a connected session (e.g. primary recovery failback).
        if (this.hubEntryManager.syncFromStateFile()) {
            return
        }
        const now = Date.now()
        if (
            this.socket.connected
            || (this.lastConnectInitiatedAt > 0 && now - this.lastConnectInitiatedAt < REBUILD_SOCKET_WAKE_COOLDOWN_MS)
        ) {
            return
        }
        if (this.lastWakeAt !== undefined && now - this.lastWakeAt < 2_000) {
            return
        }
        this.lastWakeAt = now
        logger.debug('[API] Wake requested; forcing immediate socket reconnect')
        // disconnect() cancels any pending backoff/reconnect timer;
        // connect() then retries right away and re-arms automatic
        // reconnection if this attempt fails too.
        this.socket.disconnect()
        this.socket.connect()
    }

    getState(): ApiSessionClientState {
        return this.state
    }

    getMetadata(): Readonly<Metadata> | null {
        return this.metadata
    }

    /** The latest agent state this client holds (stored state right after a resume). */
    getAgentStateSnapshot(): AgentState | null {
        return this.agentState
    }

    isPending(): boolean {
        return this.state === 'pending' || this.state === 'materializing'
    }

    /** Whether hub reads are served live: a null read then is a transient miss, not a waiting socket. */
    isActive(): boolean {
        return this.state === 'active'
    }

    private isClosed(): boolean {
        return this.state === 'closed'
    }

    async materialize(): Promise<boolean> {
        if (this.state === 'active') {
            return true
        }
        if (this.state === 'closed' || !this.materializer || this.materializationDrainRequested) {
            return false
        }
        if (this.materializationTask) {
            return await this.materializationTask
        }

        this.state = 'materializing'
        const abortController = new AbortController()
        this.materializationAbortController = abortController
        this.materializationTask = this.runMaterializationLoop(abortController.signal)
            .finally(() => {
                this.materializationTask = null
                if (this.materializationAbortController === abortController) {
                    this.materializationAbortController = null
                }
            })
        return await this.materializationTask
    }

    private async runMaterializationLoop(signal: AbortSignal): Promise<boolean> {
        let retryDelayMs = MATERIALIZATION_RETRY_MIN_MS
        let finalDrainAttemptStarted = false

        while (!signal.aborted && !this.isClosed()) {
            this.metadataChangedDuringAttempt = false
            this.agentStateChangedDuringAttempt = false
            const snapshot: PendingSessionSnapshot = {
                metadata: this.metadata,
                agentState: this.agentState
            }

            try {
                const materialized = await this.materializer!(snapshot, signal)
                if (signal.aborted || this.isClosed()) {
                    return false
                }

                const latestMetadata = this.metadata
                const latestAgentState = this.agentState
                const shouldSyncMetadata = this.metadataChangedDuringAttempt
                    || !hasSameJsonValue(materialized.metadata, latestMetadata)
                const shouldSyncAgentState = this.agentStateChangedDuringAttempt
                    || !hasSameJsonValue(materialized.agentState, latestAgentState)

                this.metadata = materialized.metadata
                this.reconcileCommittedRewindCursor(this.metadata)
                this.metadataVersion = materialized.metadataVersion
                this.agentState = materialized.agentState
                this.agentStateVersion = materialized.agentStateVersion
                const materializedSnapshot = (materialized as SessionBootstrapInfo).peerToolsDisabled
                this.peerToolsDisabled = materializedSnapshot === undefined
                    ? this.peerToolsDisabled
                    : resolveSessionPeerToolsDisabled(materializedSnapshot)
                const materializedBotId = (materialized as SessionBootstrapInfo).botId
                if (materializedBotId) {
                    this.botId = materializedBotId
                }
                this.state = 'active'
                this.metadataAppliedHandler?.()

                if (shouldSyncMetadata && latestMetadata) {
                    this.updateMetadata(() => latestMetadata)
                }
                if (shouldSyncAgentState && latestAgentState) {
                    this.updateAgentState(() => latestAgentState)
                }

                const pendingEvents = this.pendingOutboundEvents.splice(0)
                this.awaitingMaterializedConnection = pendingEvents.length > 0
                    || this.pendingConsumedAcks.size > 0
                    || shouldSyncMetadata
                    || shouldSyncAgentState
                for (const pendingEvent of pendingEvents) {
                    pendingEvent.emit()
                }
                this.wakeDetector.start()
                this.socket.connect()
                try {
                    this.onMaterialized?.(materialized, {
                        metadata: latestMetadata,
                        agentState: latestAgentState
                    })
                } catch (error) {
                    logger.debug(`[API] Post-materialization callback failed for ${this.sessionId}`, error)
                }
                logger.debug(`[API] Materialized pending session ${this.sessionId}`)
                return true
            } catch (error) {
                if (signal.aborted || this.isClosed()) {
                    return false
                }
                if (!isTransientMaterializationError(error)) {
                    this.state = 'pending'
                    logger.warn(`[API] Failed to materialize pending session ${this.sessionId}`, error)
                    return false
                }
                if (this.materializationDrainRequested) {
                    if (finalDrainAttemptStarted) {
                        this.state = 'pending'
                        return false
                    }
                    finalDrainAttemptStarted = true
                    logger.debug(`[API] Retrying materialization once during final drain for ${this.sessionId}`)
                    continue
                }

                logger.debug(
                    `[API] Hub unavailable while materializing ${this.sessionId}; retrying in ${retryDelayMs}ms`,
                    error
                )
                const retryAbortController = new AbortController()
                this.materializationRetryAbortController = retryAbortController
                const completedDelay = await waitForAbortableDelay(
                    retryDelayMs,
                    signal,
                    retryAbortController.signal
                )
                if (this.materializationRetryAbortController === retryAbortController) {
                    this.materializationRetryAbortController = null
                }
                if (!completedDelay) {
                    if (signal.aborted || this.isClosed()) {
                        return false
                    }
                    if (this.materializationDrainRequested && !finalDrainAttemptStarted) {
                        finalDrainAttemptStarted = true
                        logger.debug(`[API] Skipping materialization backoff during final drain for ${this.sessionId}`)
                        continue
                    }
                    this.state = 'pending'
                    return false
                }
                retryDelayMs = Math.min(retryDelayMs * 2, MATERIALIZATION_RETRY_MAX_MS)
            }
        }

        return false
    }

    private emitOrQueue(
        emit: () => void,
        retention: PendingOutboundEvent['retention'] = 'lossless'
    ): void {
        if (this.state === 'active') {
            emit()
            return
        }
        if (this.state === 'closed') {
            return
        }

        if (retention === 'droppable') {
            const droppableCount = this.pendingOutboundEvents.reduce(
                (count, event) => count + (event.retention === 'droppable' ? 1 : 0),
                0
            )
            if (droppableCount >= MAX_PENDING_DROPPABLE_EVENTS) {
                const oldestDroppableIndex = this.pendingOutboundEvents.findIndex(
                    (event) => event.retention === 'droppable'
                )
                if (oldestDroppableIndex >= 0) {
                    this.pendingOutboundEvents.splice(oldestDroppableIndex, 1)
                }
                if (!this.didWarnPendingQueueFull) {
                    this.didWarnPendingQueueFull = true
                    logger.warn(`[API] Pending control event queue full for ${this.sessionId}; dropping oldest control event`)
                }
            }
        }
        this.pendingOutboundEvents.push({ emit, retention })
    }

    onUserMessage(callback: (data: UserMessage, localId?: string) => void): void {
        this.pendingMessageCallback = callback
        while (this.pendingMessages.length > 0) {
            const pending = this.pendingMessages.shift()!
            callback(pending.message, pending.localId)
        }
    }

    onCancelQueuedMessage(callback: (localId: string) => QueueCancelResult | Promise<QueueCancelResult>): void {
        this.cancelQueuedMessageCallback = callback
    }

    onRetryQueuedMessage(callback: (localId: string) => boolean | Promise<boolean>): void {
        this.retryQueuedMessageCallback = callback
    }

    /**
     * Gate invoked before a forced retry (deliver-now) re-admits a message
     * under a localId an earlier delivery may still hold. The callback must
     * resolve once every trace of the earlier asynchronous preparation for
     * that localId has settled, and return whether the reuse may proceed.
     */
    onBeforeReuseLocalId(callback: (localId: string) => boolean | Promise<boolean>): void {
        this.beforeReuseLocalIdCallback = callback
    }

    private cancelQueuedMessage(localId: string): QueueCancelResult | Promise<QueueCancelResult> {
        const remaining = this.pendingMessages.filter((pending) => pending.localId !== localId)
        if (remaining.length !== this.pendingMessages.length) {
            this.pendingMessages = remaining
            return true
        }
        return this.cancelQueuedMessageCallback?.(localId) ?? false
    }

    private enqueueUserMessage(message: UserMessage, localId?: string): void {
        if (this.pendingMessageCallback) {
            this.pendingMessageCallback(message, localId)
        } else {
            this.pendingMessages.push({ message, localId })
        }
    }

    /**
     * Record the text Claude will actually see (after attachment/skill//plan
     * formatting). Matching transcript rows then stamp isTranscriptEcho.
     * Call this at the queue boundary, not on raw hub delivery.
     */
    notePendingHubPromptEcho(text: string, localId?: string | readonly string[]): void {
        const normalized = text.trim()
        if (!normalized) return
        const localIds = (Array.isArray(localId) ? localId : localId ? [localId] : [])
            .filter((id) => id.length > 0)
        // Recoverable launch failure restores the original items; a later
        // same-mode prompt can rebatch them under new delivered text. Drop
        // the stale marker that still names those localIds so a later
        // identical local prompt is not stamped isTranscriptEcho.
        if (localIds.length > 0) {
            const replacementIds = new Set(localIds)
            this.pendingHubPromptEchoes = this.pendingHubPromptEchoes.filter(
                (entry) => !entry.localIds.some((id) => replacementIds.has(id))
            )
        } else {
            // SendMessageRequest allows omitting localId. One id-less delivery
            // is in flight at a time; replace the previous nameless marker.
            this.pendingHubPromptEchoes = this.pendingHubPromptEchoes.filter(
                (entry) => entry.localIds.length > 0
            )
        }
        if (this.pendingHubPromptEchoes.some((entry) => entry.text === normalized)) return
        this.pendingHubPromptEchoes.push({ text: normalized, localIds })
        if (this.pendingHubPromptEchoes.length > 32) {
            this.pendingHubPromptEchoes.shift()
        }
    }

    discardPendingHubPromptEcho(localId: string): void {
        const index = this.pendingHubPromptEchoes.findIndex((entry) => entry.localIds.includes(localId))
        if (index < 0) return
        this.pendingHubPromptEchoes.splice(index, 1)
    }

    discardPendingHubPromptEchoText(text: string): void {
        const normalized = text.trim()
        if (!normalized) return
        const index = this.pendingHubPromptEchoes.findIndex((entry) => entry.text === normalized)
        if (index < 0) return
        this.pendingHubPromptEchoes.splice(index, 1)
    }

    private consumePendingHubPromptEcho(text: string): boolean {
        const normalized = text.trim()
        if (!normalized) return false
        const index = this.pendingHubPromptEchoes.findIndex((entry) => entry.text === normalized)
        if (index < 0) return false
        this.pendingHubPromptEchoes.splice(index, 1)
        return true
    }

    private recordConsumedLocalIds(
        localIds: readonly string[],
        options?: { clearQueuedThinkingGrace?: boolean; steered?: boolean }
    ): void {
        const saved: { clearQueuedThinkingGrace?: boolean; steered?: boolean } = {}
        if (options?.clearQueuedThinkingGrace) saved.clearQueuedThinkingGrace = true
        if (options?.steered) saved.steered = true
        for (const id of localIds) {
            if (!id) continue
            this.consumedLocalIds.delete(id)
            this.consumedLocalIds.set(id, saved)
            while (this.consumedLocalIds.size > ApiSessionClient.CONSUMED_LOCAL_ID_CAPACITY) {
                const oldest = this.consumedLocalIds.keys().next().value
                if (oldest === undefined) break
                this.consumedLocalIds.delete(oldest)
                this.consumedLocalIdsEvicted = true
            }
        }
    }

    private handleIncomingMessage(
        message: { id?: string; seq?: number; localId?: string | null; invokedAt?: number | null; createdAt?: number | null; content: unknown },
        force = false
    ): void {
        const userResult = UserMessageSchema.safeParse(message.content)
        if (!userResult.success) {
            // Non-user rows (e.g. agent output) only advance the cursor; do not
            // let them occupy or evict user prompt IDs in the 256-entry LRU.
            this.incomingFilter.observeSeq(message.seq)
            this.emit('message', message.content)
            return
        }

        // Both live delivery and reconnect backfill may carry history. On a
        // fresh CLI the LRU is empty, but the Hub already recorded invocation.
        if (!force && message.invokedAt != null) {
            this.incomingFilter.observeSeq(message.seq)
            return
        }

        // User messages mirrored from a local agent transcript are history,
        // not new remote input. Advance the cursor without occupying an LRU slot.
        if (userResult.data.meta?.sentFrom === 'cli'
            && !(userResult.data.meta.isNativeQueuedMessage === true
                && this.metadata?.capabilities?.concurrentClients === true
                && message.localId)) {
            this.incomingFilter.observeSeq(message.seq)
            return
        }

        const localId = typeof message.localId === 'string' && message.localId.length > 0
            ? message.localId
            : null

        // If this CLI already consumed this localId (e.g. its messages-consumed
        // ACK was dropped on a half-open socket), never re-enqueue it — even if
        // its hub message id was evicted from seenIds — and re-ACK so the hub
        // settles the queued row.
        if (localId && (this.pendingConsumedAcks.has(localId) || (!force && this.consumedLocalIds.has(localId)))) {
            this.incomingFilter.observeSeq(message.seq)
            if (message.invokedAt == null) {
                const savedOptions = this.pendingConsumedAcks.get(localId) ?? this.consumedLocalIds.get(localId)
                this.emitMessagesConsumed([localId], savedOptions)
            }
            return
        }

        let accepted = this.incomingFilter.accept({ id: message.id, seq: message.seq, localId })
        if (!force && !accepted) {
            // Still in this process's hands — on the way to the launcher's queue, or being judged against the agent's own
            // record — the replay is a repeat, whatever the launcher's queue says of a prompt it was never given. Read as
            // "seen, not held, never consumed" instead, it was taken for the delivery or told to the hub as `unknown`;
            // the hub then parked the row as unverified and forgot its record, and a prompt that had never reached the
            // agent was never run (2026-12-24, a steer a dead process had left in Pi's memory).
            if (localId && this.inHand(localId)) return
            // This process saw the row once, but no longer holds it and never consumed it: the launcher released the
            // batch without an ACK (a DSH turn that failed before dispatch, a dropped queue item). The hub's replay
            // is the delivery then, not a duplicate — dropping it left the row `queued` for ever while the chat said
            // "Agent has not confirmed" (2026-12-22). Only a proven `absent` from the queue's own verifier counts:
            // a held row stays dropped, and an unknown one (memory rolled over) is left alone.
            const createdAt = typeof message.createdAt === 'number' ? message.createdAt : undefined
            let verdict: string | undefined
            try {
                verdict = localId && this.deliveryVerifier
                    ? this.deliveryVerifier([localId], createdAt !== undefined ? { [localId]: createdAt } : {})[localId]
                    : undefined
            } catch (error) {
                logger.debug('[API] delivery verifier failed', error)
            }
            // Same proofs the socket `delivery-verify` handler demands before it accepts `absent`: a consumed record
            // that rolled out of memory, or a row older than this process, cannot be re-run on a "never saw it" — unless
            // the record an earlier process wrote down proves it never left for the agent. And that record outranks
            // memory the other way too: one that says "about to go out" makes this process's "never saw it" say nothing.
            const preProcess = createdAt !== undefined && createdAt < this.processStartedAt - 30_000
            if (verdict === 'absent' && this.dispatchJournal?.get(localId ?? '')?.hop === 'written') verdict = 'unknown'
            // In hand, on its way to the launcher's queue: the queue's "never saw it" is only the hand-off not having
            // reached it yet. The replay is a repeat then, and is dropped without a word — there is nothing to settle.
            if (verdict === 'absent' && localId && this.inHand(localId)) verdict = 'held'
            if (localId && verdict === 'absent'
                && ((!this.consumedLocalIdsEvicted && !preProcess) || this.provenNeverWritten(localId))) {
                this.incomingFilter.forget([localId, ...(message.id ? [message.id] : [])])
                accepted = this.incomingFilter.accept({ id: message.id, seq: message.seq, localId })
            }
            if (!accepted) {
                // `unknown` is this process saying it keeps the row as "outcome unknown" and will not take it again on
                // its own. Dropping the replay without a word left the hub showing the prompt as merely waiting and
                // handing it over again on every heartbeat, while nothing would ever run it (2026-12-22). So it is
                // said — to the log, and to the hub, which then holds a row it can settle instead of one it keeps
                // re-sending into a refusal.
                if (localId && verdict === 'unknown') {
                    this.reportReplayRefusal(localId)
                    this.emitSteerIndeterminate([localId])
                }
                return
            }
        }

        if (force && localId) {
            this.consumedLocalIds.delete(localId)
            // The hub's explicit retry released the row: whatever this process was still saying about it is withdrawn.
            this.deliveryAssertions.remove([localId])
            this.reportedReplayRefusals.delete(localId)
        }
        this.observer?.record({kind:'message_received', outcome:'waiting'}, localId)
        // An earlier process of this session wrote this prompt down as about to go out, and nothing says whether the
        // agent took it. Queuing it would run it a second time on a guess; the agent's own record is asked first
        // (`acceptByAgentRecord`). Only a launcher that can read that record may leave a prompt unrun here — for any
        // other it is queued as it always was.
        if (localId && this.agentRecordExpected && this.dispatchJournal?.writtenByEarlierProcess(localId) === true) {
            void this.acceptByAgentRecord(userResult.data, localId)
            return
        }
        // Written down first, so that a process that starts after a crash can tell "never left this process" from "may have".
        if (localId) this.dispatchJournal?.received(localId)
        this.enqueueUserMessage(userResult.data, localId ?? undefined)
    }

    private async backfillIfNeeded(): Promise<void> {
        if (!this.needsBackfill) {
            return
        }
        this.clearBackfillRetryTimer(false)
        try {
            await this.backfillMessages()
            this.needsBackfill = this.pendingRewindBackfill !== null
            this.clearBackfillRetryTimer(true)
        } catch (error) {
            logger.debug('[API] Backfill failed', error)
            this.needsBackfill = true
            this.scheduleBackfillRetry(error)
        }
    }

    private scheduleBackfillRetry(error: unknown): void {
        if (this.state !== 'active' || !this.allowReconnect || !this.socket?.connected) {
            this.clearBackfillRetryTimer(true)
            return
        }
        if (this.backfillRetryAttempt >= BACKFILL_MAX_RETRIES) {
            logger.debug(`[API] Backfill retry limit (${BACKFILL_MAX_RETRIES}) reached; deferring until next reconnect`)
            return
        }
        if (this.backfillRetryTimer !== null) {
            return
        }
        const attemptIdx = this.backfillRetryAttempt
        this.backfillRetryAttempt += 1
        const baseDelayMs = BACKFILL_RETRY_DELAYS_MS[Math.min(attemptIdx, BACKFILL_RETRY_DELAYS_MS.length - 1)]
        const retryAfterMs = parseRetryAfterMs(error)
        const delayMs = retryAfterMs !== null ? retryAfterMs : baseDelayMs
        logger.debug(`[API] Scheduling backfill retry #${this.backfillRetryAttempt}/${BACKFILL_MAX_RETRIES} in ${delayMs}ms`)
        this.backfillRetryTimer = setTimeout(() => {
            this.backfillRetryTimer = null
            if (this.state === 'active' && this.allowReconnect && this.socket?.connected && this.needsBackfill) {
                void this.backfillIfNeeded()
            }
        }, delayMs)
        this.backfillRetryTimer.unref?.()
    }

    private reconcileCommittedRewindCursor(metadata: Metadata | null): void {
        this.reconcileClaudeRewindCursor(metadata?.claudeRewind?.truncateFromLocalId)
        const operation = metadata?.opencodeRewind
        if (operation?.phase !== 'committed') {
            this.scheduleRewindBackfill()
            return
        }
        // A same-process reconnect must see prompts queued while disconnected,
        // even if Hub truncation reused a sequence below the old cursor. Repeated
        // metadata for the committed tombstone must not rewind later deliveries.
        if (operation.operationId !== this.reconciledRewindOperationId) {
            this.reconciledRewindOperationId = operation.operationId
            this.armRewindBackfill(operation.operationId)
        }
        this.scheduleRewindBackfill()
    }

    /**
     * Claude rewind truncates the Hub tail at RPC success while the intent is
     * already in metadata, and the native restart keeps this client (and its
     * cursor). Rescan from zero once the intent is gone (native branch proven,
     * so Hub truncation is certain) and on each reconnect while it is pending.
     */
    private reconcileClaudeRewindCursor(intentId: string | undefined): void {
        const previous = this.observedClaudeRewindId
        this.observedClaudeRewindId = intentId
        if (previous !== undefined && intentId === undefined) {
            this.armRewindBackfill(`claude:${previous}`)
        }
    }

    private armRewindBackfill(operationId: string): void {
        // Invocation order can remove rows below the boundary's insertion
        // seq too. New inputs may reuse those slots, so rescan from zero.
        this.incomingFilter.rewindCursor(0)
        // A newer rewind cannot retire an earlier, still-unscanned prefix.
        const previousFloor = this.pendingRewindBackfill?.afterSeq
        const cursor = this.incomingFilter.cursorSeq()
        const afterSeq = previousFloor === undefined ? cursor : Math.min(previousFloor, cursor ?? previousFloor)
        this.incomingCursorEpoch += 1
        this.pendingRewindBackfill = afterSeq === null ? null : {
            operationId, epoch: this.incomingCursorEpoch, afterSeq
        }
    }

    private scheduleRewindBackfill(): void {
        if (!this.pendingRewindBackfill || this.state !== 'active' || this.rewindBackfillPaused()
            || this.rewindBackfillScheduled) return
        this.needsBackfill = true
        this.rewindBackfillScheduled = true
        queueMicrotask(() => {
            this.rewindBackfillScheduled = false
            if (this.pendingRewindBackfill && this.state === 'active' && !this.rewindBackfillPaused()) {
                void this.backfillIfNeeded()
            }
        })
    }

    private rewindBackfillPaused(): boolean {
        const phase = this.metadata?.opencodeRewind?.phase
        return !this.socket?.connected || phase === 'reserved' || phase === 'prepared' || phase === 'unknown'
    }

    /**
     * Apply a remote metadata snapshot (Socket.IO update-session or reconnect
     * REST reconcile). Advances metadataVersion and emits hub-archived when
     * the hub flipped lifecycle while this CLI was unreachable.
     */
    private applyRemoteMetadata(version: number, value: unknown): void {
        if (version <= this.metadataVersion) return
        const parsed = MetadataSchema.safeParse(value)
        if (!parsed.success) {
            logger.debug('[API] Ignoring invalid metadata update', { version })
            this.metadataVersion = version
            return
        }
        const wasHubArchived = this.metadata?.lifecycleState === 'archived'
            && this.metadata?.archivedBy === 'hub'
        this.metadata = parsed.data
        this.reconcileCommittedRewindCursor(this.metadata)
        this.metadataVersion = version
        // #1910: hub may archive via metadata when KillSession cannot reach
        // this CLI. Stop reconnect immortality and let runners exit instead
        // of sitting as PPID=1 orphans.
        if (!wasHubArchived
            && parsed.data.lifecycleState === 'archived'
            && parsed.data.archivedBy === 'hub') {
            this.noteHubArchived()
        }
        this.metadataAppliedHandler?.()
    }

    private noteHubArchived(): void {
        this.hubArchived = true
        this.allowReconnect = false
        this.clearReconnectSyncTimer()
        this.clearBackfillRetryTimer(true)
        try {
            this.socket.io.opts.reconnection = false
        } catch { /* socket may be mid-teardown */ }
        this.emit('hub-archived')
    }

    /** Refresh Hub-owned metadata before an explicit tool action or after reconnect. */
    async reportOpenCodeRewind(report: import('@berry/protocol/apiTypes').OpenCodeRewindReport): Promise<import('@berry/protocol/schemas').OpenCodeRewindOperation> {
        const before = await this.readRewindMetadata()
        if (!before) throw new Error('Cannot reconcile Hub rewind reservation')
        const response = await this.hubEntryManager.executeRestWithFailover((baseUrl) =>
            axios.post(`${baseUrl}/cli/sessions/${encodeURIComponent(this.sessionId)}/opencode-rewind`,
                { report, expectedVersion: before.version }, { headers: buildHubRequestHeaders({ Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' }), timeout: 15_000 })
        )
        const { OpenCodeRewindSchema } = await import('@berry/protocol/schemas')
        const operation = OpenCodeRewindSchema.parse(response.data?.operation)
        if (!await this.readRewindMetadata()) throw new Error('Cannot confirm authoritative rewind state')
        return operation
    }

    async refreshMetadata(): Promise<boolean> {
        try {
            const response = await this.hubEntryManager.executeRestWithFailover((baseUrl) =>
                axios.get(
                    `${baseUrl}/cli/sessions/${encodeURIComponent(this.sessionId)}`,
                    {
                        headers: buildHubRequestHeaders({
                            Authorization: `Bearer ${this.token}`,
                            'Content-Type': 'application/json'
                        }),
                        timeout: 15_000
                    }
                )
            )
            const session = response.data?.session
            if (!session || typeof session.metadataVersion !== 'number') return false
            if (session.metadata !== null && !MetadataSchema.safeParse(session.metadata).success) return false
            if (session.metadataVersion >= this.metadataVersion) {
                this.applyRemoteMetadata(session.metadataVersion, session.metadata)
            }
            this.scheduleRewindBackfill()
            return true
        } catch (error) {
            logger.debug('[API] Session metadata reconcile failed', error)
            return false
        }
    }

    /** Read the exact validated REST snapshot for rewind admission decisions. */
    async readRewindMetadata(): Promise<{ metadata: Metadata; version: number } | null> {
        if (this.state !== 'active') return null
        try {
            const response = await this.hubEntryManager.executeRestWithFailover((baseUrl) =>
                axios.get(`${baseUrl}/cli/sessions/${encodeURIComponent(this.sessionId)}`, {
                    headers: buildHubRequestHeaders({ Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' }),
                    timeout: 15_000
                })
            )
            const session = response.data?.session
            if (this.state !== 'active' || !session || !Number.isSafeInteger(session.metadataVersion) || session.metadataVersion < this.metadataVersion
                || session.metadata === null) return null
            const parsed = MetadataSchema.safeParse(session.metadata)
            if (!parsed.success) return null
            if (session.metadataVersion > this.metadataVersion) this.applyRemoteMetadata(session.metadataVersion, parsed.data)
            return { metadata: parsed.data, version: session.metadataVersion }
        } catch (error) {
            logger.debug('[API] Strict rewind metadata reconcile failed', error)
            return null
        }
    }

    private async backfillMessages(): Promise<void> {
        if (this.backfillInFlight) {
            await this.backfillInFlight
            return
        }

        const startSeq = this.pendingRewindBackfill?.afterSeq ?? this.incomingFilter.cursorSeq()
        if (startSeq === null) {
            logger.debug('[API] Skipping backfill because no last-seen message sequence is available')
            return
        }

        const limit = 200
        let attemptedEpoch = this.incomingCursorEpoch
        const run = async () => {
            let cursor = startSeq
            let cursorEpoch = this.incomingCursorEpoch
            while (true) {
                if (this.pendingRewindBackfill && this.rewindBackfillPaused()) return
                attemptedEpoch = cursorEpoch
                const response = await this.hubEntryManager.executeRestWithFailover((baseUrl) =>
                    axios.get(
                        `${baseUrl}/cli/sessions/${encodeURIComponent(this.sessionId)}/messages`,
                        {
                            params: { afterSeq: cursor, limit },
                            headers: buildHubRequestHeaders({
                                Authorization: `Bearer ${this.token}`,
                                'Content-Type': 'application/json'
                            }),
                            timeout: 15_000
                        }
                    )
                )

                if (this.pendingRewindBackfill && this.rewindBackfillPaused()) return
                if (cursorEpoch !== this.incomingCursorEpoch) {
                    cursor = this.pendingRewindBackfill?.afterSeq ?? this.incomingFilter.cursorSeq() ?? 0
                    cursorEpoch = this.incomingCursorEpoch
                    continue
                }

                const parsed = CliMessagesResponseSchema.safeParse(response.data)
                if (!parsed.success) {
                    throw apiValidationError('Invalid /cli/sessions/:id/messages response', response)
                }

                const messages = parsed.data.messages
                if (messages.length === 0) {
                    break
                }

                let maxSeq = cursor
                for (const message of messages) {
                    if (typeof message.seq === 'number') {
                        if (message.seq > maxSeq) {
                            maxSeq = message.seq
                        }
                    }
                    this.handleIncomingMessage(message)
                }

                if (this.pendingRewindBackfill && this.rewindBackfillPaused()) return
                if (cursorEpoch !== this.incomingCursorEpoch) {
                    cursor = this.pendingRewindBackfill?.afterSeq ?? this.incomingFilter.cursorSeq() ?? 0
                    cursorEpoch = this.incomingCursorEpoch
                    continue
                }

                // Revisited IDs stay deduplicated, but their scanned positions
                // still count as progress after a rewind reset the cursor.
                if (this.pendingRewindBackfill) this.incomingFilter.observeSeq(maxSeq)
                const observedSeq = this.incomingFilter.cursorSeq() ?? maxSeq
                // Do not let a live high-seq delivery skip unread pages in the
                // post-rewind prefix. The filter still retains that progress.
                const nextCursor = this.pendingRewindBackfill !== null
                    ? maxSeq
                    : Math.max(maxSeq, observedSeq)
                if (nextCursor <= cursor) {
                    logger.debug('[API] Backfill stopped due to non-advancing cursor', {
                        cursor,
                        maxSeq,
                        observedSeq
                    })
                    if (this.pendingRewindBackfill) throw new Error('Rewind backfill did not advance')
                    break
                }

                cursor = nextCursor
                if (messages.length < limit) {
                    break
                }
            }
            if (this.pendingRewindBackfill?.epoch === cursorEpoch && !this.rewindBackfillPaused()) {
                this.pendingRewindBackfill = null
            }
        }

        this.backfillInFlight = run().finally(() => {
            this.backfillInFlight = null
            // A failed old request must not consume the wake for a newer
            // committed epoch. Retry that new epoch once, not the failed one.
            if (this.pendingRewindBackfill && this.pendingRewindBackfill.epoch !== attemptedEpoch) {
                this.scheduleRewindBackfill()
            }
        })

        await this.backfillInFlight
    }

    sendClaudeSessionMessage(body: RawJSONLines): void {
        let content: MessageContent
        // Preserve transcript time for agent output and genuine local input.
        // Replaying a historical user row must not promote the session as if
        // the user just sent a new prompt. Hub prompt echoes are not input.
        let createdAt: number | undefined

        if (isExternalUserMessage(body)) {
            const text = extractRawUserTextContent(body.message.content) ?? ''
            const isTranscriptEcho = this.consumePendingHubPromptEcho(text)
            if (!isTranscriptEcho && body.timestamp) {
                const parsed = Date.parse(body.timestamp)
                if (Number.isFinite(parsed)) createdAt = parsed
            }
            content = {
                role: 'user',
                content: {
                    type: 'text',
                    text
                },
                meta: {
                    sentFrom: 'cli',
                    ...(isTranscriptEcho ? { isTranscriptEcho: true } : {})
                }
            }
        } else {
            content = {
                role: 'agent',
                content: {
                    type: 'output',
                    data: body
                },
                meta: {
                    sentFrom: 'cli'
                }
            }
            if (body.timestamp) {
                const parsed = Date.parse(body.timestamp)
                if (!Number.isNaN(parsed)) {
                    createdAt = parsed
                }
            }
        }

        if (!isExternalUserMessage(body) && body.type === 'assistant') {
            const raw = body as Record<string, unknown>
            if (typeof raw.streamId === 'string' && this.activeOutboundStreams.has(`text:${raw.streamId}`)) {
                this.endStreamDelta(raw.streamId, 'text')
            }
            if (typeof raw.reasoningStreamId === 'string' && this.activeOutboundStreams.has(`reasoning:${raw.reasoningStreamId}`)) {
                this.endStreamDelta(raw.reasoningStreamId, 'reasoning')
            }
        }

        this.emitOrQueue(() => {
            this.socket.emit('message', {
                sid: this.sessionId,
                message: content,
                ...(createdAt !== undefined ? { createdAt } : {})
            })
        })

        if (body.type === 'summary' && 'summary' in body && 'leafUuid' in body) {
            this.updateMetadata((metadata) => ({
                ...metadata,
                summary: {
                    text: body.summary,
                    updatedAt: Date.now()
                }
            }))
        }
    }

    sendUserMessage(text: string, meta?: MessageMeta, localId?: string): void {
        if (!text) {
            return
        }

        const content: MessageContent = {
            role: 'user',
            content: {
                type: 'text',
                text
            },
            meta: {
                sentFrom: 'cli',
                ...(meta ?? {})
            }
        }

        this.emitOrQueue(() => {
            this.socket.emit('message', {
                sid: this.sessionId,
                message: content,
                localId
            })
        })
        if (localId) this.emitMessagesConsumed([localId])
        this.notifyUserActivity()
    }

    syncNativeQueuedMessage(localId: string, text: string | null): void {
        this.emitOrQueue(() => this.socket.emit('native-queue-message', { sid: this.sessionId, localId, text }))
    }

    notifyUserActivity(): void {
        void this.materialize()
    }

    sendStreamDelta(
        streamId: string,
        kind: StreamKind,
        delta: string,
        offset: number,
        createdAt?: number
    ): void {
        const key = `${kind}:${streamId}`
        const prev = this.activeOutboundStreams.get(key)
        const nextSeq = (prev?.seq ?? 0) + 1
        if (!prev && offset === 0) {
            this.activeOutboundStreams.set(key, { kind, text: delta, seq: nextSeq })
            while (this.activeOutboundStreams.size > MAX_ACTIVE_OUTBOUND_STREAMS) {
                const oldestKey = this.activeOutboundStreams.keys().next().value
                if (oldestKey === undefined) break
                this.activeOutboundStreams.delete(oldestKey)
            }
        } else if (prev && offset === prev.text.length) {
            prev.text += delta
            prev.seq = nextSeq
        } else if (prev) {
            prev.seq = nextSeq
        }

        this.emitOrQueue(() => {
            this.socket.emit('message-stream-delta', {
                sid: this.sessionId,
                streamId,
                kind,
                seq: nextSeq,
                offset,
                delta,
                ...(createdAt !== undefined ? { createdAt } : {})
            })
        }, 'droppable')
    }

    endStreamDelta(
        streamId: string,
        kind: StreamKind,
        options?: { finalText?: string; localId?: string }
    ): void {
        this.activeOutboundStreams.delete(`${kind}:${streamId}`)
        this.emitOrQueue(() => {
            this.socket.emit('message-stream-end', {
                sid: this.sessionId,
                streamId,
                kind,
                ...(options?.finalText !== undefined ? { finalText: options.finalText } : {}),
                ...(options?.localId !== undefined ? { localId: options.localId } : {})
            })
        }, 'droppable')
    }

    sendAgentMessage(body: unknown, localId?: string): void {
        const streamPayload = !localId ? parseAgentStreamPayload(body) : null
        if (streamPayload && streamPayload.live && this.state === 'active' && this.socket.connected) {
            const key = `${streamPayload.kind}:${streamPayload.streamId}`
            const prev = this.activeOutboundStreams.get(key)
            if (!prev) {
                if (streamPayload.text.length > 0) {
                    this.sendStreamDelta(streamPayload.streamId, streamPayload.kind, streamPayload.text, 0)
                    return
                }
            } else if (streamPayload.text === prev.text) {
                return
            } else if (
                streamPayload.text.length > prev.text.length
                && streamPayload.text.startsWith(prev.text)
            ) {
                this.sendStreamDelta(
                    streamPayload.streamId,
                    streamPayload.kind,
                    streamPayload.text.slice(prev.text.length),
                    prev.text.length
                )
                return
            } else {
                // Non-prefix rewrite: close the delta buffer and fall back to
                // sending the full snapshot for 100% correctness.
                this.endStreamDelta(streamPayload.streamId, streamPayload.kind)
            }
        } else if (streamPayload && !streamPayload.live) {
            const key = `${streamPayload.kind}:${streamPayload.streamId}`
            if (this.activeOutboundStreams.has(key)) {
                this.endStreamDelta(streamPayload.streamId, streamPayload.kind, {
                    finalText: streamPayload.text,
                    ...(localId ? { localId } : {})
                })
            }
        }

        const content = {
            role: 'agent',
            content: {
                type: AGENT_MESSAGE_PAYLOAD_TYPE,
                data: body
            },
            meta: {
                sentFrom: 'cli'
            }
        }
        this.emitOrQueue(() => {
            this.socket.emit('message', {
                sid: this.sessionId,
                message: content,
                localId
            })
        })
        if (localId) this.emitMessagesConsumed([localId])
    }

    sendSessionEvent(event: {
        type: 'switch'
        mode: 'local' | 'remote'
    } | {
        type: 'message'
        message: string
    } | {
        type: 'error'
        message: string
    } | {
        type: 'permission-mode-changed'
        mode: SessionPermissionMode
    } | {
        type: 'ready'
    } | {
        // Emitted on abort so the web composer can restore the aborted prompt.
        // Carries the exact in-flight prompt text the web should restore.
        type: 'abort-restore'
        text: string
    } | {
        // Structured result of Pi's compact RPC: the web chat renders the
        // summary as a dedicated block instead of a small status line.
        type: 'compact-summary'
        summary: string
        tokensBefore?: number
        tokensAfter?: number
        estimatedTokensAfter?: number
    } | {
        type: 'modelError'
        kind: string
        transient: boolean
        rawSnippet: string
        priorAssistantClaimsDone: boolean
    } | {
        type: 'modelErrorBridged'
        kind: string
        auto: boolean
        eventId: string
    }, id?: string, options?: { localId: string }): void {
        const content = {
            role: 'agent',
            content: {
                id: id ?? randomUUID(),
                type: 'event',
                data: event
            }
        }

        this.emitOrQueue(() => {
            this.socket.emit('message', {
                sid: this.sessionId,
                message: content,
                ...(options?.localId ? { localId: options.localId } : {})
            })
        }, event.type === 'message' || event.type === 'error' || event.type === 'compact-summary' ? 'lossless' : 'droppable')
    }

    private get agentTerminalLocalBuffer(): string {
        if (this.agentTerminalLocalLength === 0) return ''
        return this.agentTerminalLocalHead === 0
            ? this.agentTerminalLocalChunks.join('')
            : this.agentTerminalLocalChunks.slice(this.agentTerminalLocalHead).join('')
    }

    private appendAgentTerminalLocalBuffer(data: string): void {
        if (!data) return
        if (data.length >= AGENT_TERMINAL_LOCAL_BUFFER_BYTES) {
            this.agentTerminalLocalChunks = [data.slice(data.length - AGENT_TERMINAL_LOCAL_BUFFER_BYTES)]
            this.agentTerminalLocalHead = 0
            this.agentTerminalLocalLength = AGENT_TERMINAL_LOCAL_BUFFER_BYTES
            return
        }
        this.agentTerminalLocalChunks.push(data)
        this.agentTerminalLocalLength += data.length
        while (
            this.agentTerminalLocalLength > AGENT_TERMINAL_LOCAL_BUFFER_BYTES
            && this.agentTerminalLocalHead < this.agentTerminalLocalChunks.length
        ) {
            const first = this.agentTerminalLocalChunks[this.agentTerminalLocalHead]!
            const excess = this.agentTerminalLocalLength - AGENT_TERMINAL_LOCAL_BUFFER_BYTES
            if (first.length <= excess) {
                this.agentTerminalLocalLength -= first.length
                this.agentTerminalLocalChunks[this.agentTerminalLocalHead] = ''
                this.agentTerminalLocalHead += 1
            } else {
                this.agentTerminalLocalChunks[this.agentTerminalLocalHead] = first.slice(excess)
                this.agentTerminalLocalLength -= excess
                break
            }
        }
        if (
            this.agentTerminalLocalHead > 64
            && this.agentTerminalLocalHead * 2 >= this.agentTerminalLocalChunks.length
        ) {
            this.agentTerminalLocalChunks = this.agentTerminalLocalChunks.slice(this.agentTerminalLocalHead)
            this.agentTerminalLocalHead = 0
        }
    }

    private clearAgentTerminalLocalBuffer(): void {
        this.agentTerminalLocalChunks.length = 0
        this.agentTerminalLocalHead = 0
        this.agentTerminalLocalLength = 0
    }

    private clearAgentTerminalPendingOutput(): void {
        if (this.agentTerminalFlushTimer) {
            clearTimeout(this.agentTerminalFlushTimer)
            this.agentTerminalFlushTimer = null
        }
        this.agentTerminalPendingChunks.length = 0
        this.agentTerminalPendingHead = 0
        this.agentTerminalPendingBytes = 0
    }

    private flushAgentTerminalOutput(): void {
        if (!this.agentTerminalActive || this.agentTerminalPendingBytes === 0) {
            this.clearAgentTerminalPendingOutput()
            return
        }
        if (!this.socket.connected) {
            return
        }
        const parts: string[] = []
        let collected = 0
        while (
            this.agentTerminalPendingHead < this.agentTerminalPendingChunks.length
            && collected < AGENT_TERMINAL_MAX_FRAME_BYTES
        ) {
            const chunk = this.agentTerminalPendingChunks[this.agentTerminalPendingHead]!
            if (!chunk) {
                this.agentTerminalPendingHead += 1
                continue
            }
            const remaining = AGENT_TERMINAL_MAX_FRAME_BYTES - collected
            if (chunk.length <= remaining) {
                parts.push(chunk)
                collected += chunk.length
                this.agentTerminalPendingBytes -= chunk.length
                this.agentTerminalPendingChunks[this.agentTerminalPendingHead] = ''
                this.agentTerminalPendingHead += 1
            } else {
                parts.push(chunk.slice(0, remaining))
                this.agentTerminalPendingChunks[this.agentTerminalPendingHead] = chunk.slice(remaining)
                collected += remaining
                this.agentTerminalPendingBytes -= remaining
                break
            }
        }
        if (this.agentTerminalPendingHead >= this.agentTerminalPendingChunks.length) {
            this.agentTerminalPendingChunks.length = 0
            this.agentTerminalPendingHead = 0
            this.agentTerminalPendingBytes = 0
        } else if (
            this.agentTerminalPendingHead > 64
            && this.agentTerminalPendingHead * 2 >= this.agentTerminalPendingChunks.length
        ) {
            this.agentTerminalPendingChunks = this.agentTerminalPendingChunks.slice(this.agentTerminalPendingHead)
            this.agentTerminalPendingHead = 0
        }
        if (parts.length > 0) {
            const payload: TerminalOutputPayload = {
                sessionId: this.sessionId,
                terminalId: 'agent',
                data: parts.length === 1 ? parts[0]! : parts.join('')
            }
            this.socket.emit('agent-terminal:output', payload)
        }
        if (this.agentTerminalPendingBytes > 0) {
            this.scheduleAgentTerminalFlush()
        }
    }

    private scheduleAgentTerminalFlush(): void {
        if (this.agentTerminalFlushTimer) return
        this.agentTerminalFlushTimer = setTimeout(() => {
            this.agentTerminalFlushTimer = null
            this.flushAgentTerminalOutput()
        }, AGENT_TERMINAL_COALESCE_MS)
        this.agentTerminalFlushTimer.unref?.()
    }

    emitAgentTerminalOutput(data: string): void {
        if (!data) return
        // Always capture the screen locally (in-memory, no network) so a late
        // subscriber can be replayed the CURRENT screen without depending on a
        // TUI repaint — resumed (`--resume`) sessions don't reliably redraw on
        // SIGWINCH, which is what caused the reopen black screen.
        this.appendAgentTerminalLocalBuffer(data)
        // Gate only the NETWORK forward: with no viewer the hub would relay this
        // high-frequency byte stream (spinners ~10Hz) to an empty room. On
        // subscribe, 'agent-terminal:refresh' flips this on and replays the local
        // buffer (see the handler), so nothing is lost.
        if (!this.agentTerminalActive) return
        this.agentTerminalPendingChunks.push(data)
        this.agentTerminalPendingBytes += data.length
        // High-watermark flow control: drop oldest queued output above 512 KiB
        // so flooding PTY output cannot starve `/cli` heartbeats or RPCs.
        while (
            this.agentTerminalPendingBytes > AGENT_TERMINAL_MAX_PENDING_BYTES
            && this.agentTerminalPendingHead < this.agentTerminalPendingChunks.length
        ) {
            const first = this.agentTerminalPendingChunks[this.agentTerminalPendingHead]!
            const excess = this.agentTerminalPendingBytes - AGENT_TERMINAL_MAX_PENDING_BYTES
            if (first.length <= excess) {
                this.agentTerminalPendingBytes -= first.length
                this.agentTerminalPendingChunks[this.agentTerminalPendingHead] = ''
                this.agentTerminalPendingHead += 1
            } else {
                this.agentTerminalPendingChunks[this.agentTerminalPendingHead] = first.slice(excess)
                this.agentTerminalPendingBytes -= excess
                break
            }
        }
        if (
            this.agentTerminalPendingHead > 64
            && this.agentTerminalPendingHead * 2 >= this.agentTerminalPendingChunks.length
        ) {
            this.agentTerminalPendingChunks = this.agentTerminalPendingChunks.slice(this.agentTerminalPendingHead)
            this.agentTerminalPendingHead = 0
        }
        this.scheduleAgentTerminalFlush()
    }

    private emitAgentTerminalLocalReplay(targetSocketId?: string): void {
        const snapshot = this.agentTerminalLocalBuffer
        if (!snapshot) return
        this.socket.emit('agent-terminal:output', {
            sessionId: this.sessionId,
            terminalId: 'agent',
            data: snapshot,
            ...(targetSocketId ? { targetSocketId } : {})
        })
    }

    /**
     * Tell the hub to drop its scrollback buffer for this session. Called when a
     * fresh agent PTY spawns (e.g. after archive→restart) so a re-subscribing
     * viewer replays only the NEW session's screen, not a stale mix of the old
     * one's output and its alt-screen-exit.
     */
    resetAgentTerminal(): void {
        // New PTY → drop the previous screen from both the hub buffer and our
        // local copy so neither replays stale output.
        this.clearAgentTerminalLocalBuffer()
        this.clearAgentTerminalPendingOutput()
        this.socket.emit('agent-terminal:reset', { sessionId: this.sessionId })
    }

    /**
     * Register (or clear) the live agent-PTY controls. The PTY launcher calls
     * this once the agent is spawned so the agent-terminal viewer can resize /
     * repaint it. Passing null (on exit) makes the controls no-ops.
     */
    setAgentTerminalControls(controls: { resize: (cols: number, rows: number) => void; sendKeys: (data: string) => void } | null): void {
        this.agentTerminalResize = controls?.resize ?? null
        this.agentTerminalSendKeys = controls?.sendKeys ?? null
    }

    // Force the agent TUI to repaint its current screen. A plain same-size resize
    // is a no-op (the kernel only sends SIGWINCH on an actual size change), so we
    // nudge one row smaller then back — a single transient frame, imperceptible —
    // which guarantees the TUI redraws the full current screen for a freshly
    // (re)subscribed viewer.
    private forceAgentTerminalRepaint(): void {
        const resize = this.agentTerminalResize
        if (!resize) return
        const initial = this.lastAgentTerminalSize ?? { cols: 80, rows: 24 }
        resize(initial.cols, Math.max(1, initial.rows - 1))
        // Restore to the LATEST known size (a concurrent viewer resize may have
        // updated it in the meantime) so the nudge never shrinks the final view.
        setTimeout(() => {
            const r = this.agentTerminalResize
            if (!r) return
            const cur = this.lastAgentTerminalSize ?? initial
            r(cur.cols, cur.rows)
        }, 30)
    }

    keepAlive(
        thinking: boolean,
        mode: 'local' | 'remote' | undefined,
        runtime?: {
            permissionMode?: SessionPermissionMode
            model?: SessionModel
            modelReasoningEffort?: string | null
            effort?: string | null
            serviceTier?: string | null
            collaborationMode?: SessionCollaborationMode
            copilotAgentMode?: import('@berry/protocol').CopilotAgentMode
        }
    ): void {
        this.latestKeepAlive = { thinking, mode, ...(runtime ?? {}) }
        if (this.state !== 'active' || !this.socket.connected) {
            return
        }
        // Which waiting prompts this process holds. Until 2026-12-24 every heartbeat made the hub send the full text
        // of every waiting prompt back to a process that already had it, to be dropped as a repeat — on a weak line
        // that is the last thing worth carrying. A list that is empty or missing says nothing: the hub sends
        // everything, as before. The connect-time heartbeat never carries it, so a connection's first replay is whole.
        const held = this.heldForHeartbeat()
        this.socket.volatile.emit('session-alive', {
            sid: this.sessionId,
            time: Date.now(),
            ...this.latestKeepAlive,
            ...(held && held.length > 0 ? { heldLocalIds: held } : {}),
            ...this.journalHeartbeat
        })
        // The heartbeat is also the beat on which an assertion the hub did not answer is asked again: one line that is
        // known to be up, and no timer of this client's own to keep in step with the connection.
        this.flushDeliveryAssertions(false)
    }

    /** Hub waits for this before mergeSessions on Cursor ACP reopen (tiann/hapi#939). */
    emitSessionReady(): void {
        this.emitOrQueue(() => {
            this.socket.emit('session-ready', {
                sid: this.sessionId,
                time: Date.now()
            })
        }, 'droppable')
    }

    private enqueuePendingConsumedAcks(
        localIds: readonly string[],
        options?: { clearQueuedThinkingGrace?: boolean; steered?: boolean }
    ): void {
        for (const id of localIds) {
            if (!id) continue
            const existing = this.pendingConsumedAcks.get(id)
            const merged: { clearQueuedThinkingGrace?: boolean; steered?: boolean } = {}
            if (existing?.clearQueuedThinkingGrace || options?.clearQueuedThinkingGrace) {
                merged.clearQueuedThinkingGrace = true
            }
            if (existing?.steered || options?.steered) {
                merged.steered = true
            }
            this.pendingConsumedAcks.delete(id)
            this.pendingConsumedAcks.set(id, merged)
            try {
                this.consumptionJournal?.record(id, merged)
            } catch {
                // The adapter already consumed the operation. Keep retrying the ACK from memory.
                logger.warn('[API] Local consumption receipt could not be saved; keep this session running until confirmed')
            }
        }
    }

    private async sendMessagesConsumedWithAck(
        localIds: string[],
        options?: { clearQueuedThinkingGrace?: boolean; steered?: boolean },
        attempt = 0
    ): Promise<void> {
        if (localIds.length === 0 || this.state !== 'active' || !this.socket.connected) {
            return
        }
        // `clearQueuedThinkingGrace` is an opt-in signal for the hub to drop
        // the 15s queued-thinking grace immediately. Only synchronous handlers
        // that will never call `onThinkingChange(true)` (slash commands handled
        // inside `onUserMessage`) should set it — normal queue drains still
        // need the grace so the spinner doesn't flicker between drain and
        // backend.prompt start.
        const payload: {
            sid: string
            localIds: string[]
            clearQueuedThinkingGrace?: boolean
            steered?: boolean
        } = {
            sid: this.sessionId,
            localIds
        }
        if (options?.clearQueuedThinkingGrace) {
            payload.clearQueuedThinkingGrace = true
        }
        if (options?.steered) {
            payload.steered = true
        }
        // Each enqueue replaces the flags object. A delayed ACK may only retire the
        // generation (and all flags) that actually went over this connection.
        const sent = new Map(localIds.map(id => [id, this.pendingConsumedAcks.get(id)] as const))
        const socket = this.socket
        const connection = socket.id
        const current = () => this.state === 'active' && socket === this.socket && socket.connected && socket.id === connection
        const receiptStarted = Date.now()
        const retryReceipt = (reason: 'rejected' | 'unconfirmed') => {
            // A healthy socket need not reconnect after one dropped packet. Retry
            // only receipts, never input. Bound traffic for legacy non-ACK hubs.
            const delay = [1_000, 4_000, 15_000][attempt]
            for (const id of localIds.slice(0, 32)) this.observer?.record({kind:'receipt_pending', outcome:'unknown',
                reason:reason === 'rejected' ? 'invalid_ack' : 'no_ack', durationMs:Date.now()-receiptStarted, attempt, count:localIds.length}, id)
            logger.debug('[API] messages-consumed pending', { reason, count: localIds.length, attempt })
            if (delay === undefined || !current()) return
            const timer = setTimeout(() => {
                if (!current()) return
                const pending = localIds.filter(id => sent.get(id) && sent.get(id) === this.pendingConsumedAcks.get(id))
                if (pending.length) void this.sendMessagesConsumedWithAck(pending, options, attempt + 1)
            }, delay)
            timer.unref?.()
        }
        try {
            const response = await socket
                .timeout(ApiSessionClient.MESSAGES_CONSUMED_ACK_TIMEOUT_MS)
                .emitWithAck('messages-consumed', payload) as { ok?: boolean } | undefined
            if (!current()) return
            if (response?.ok !== true) {
                retryReceipt('rejected')
                return
            }
            for (const id of localIds) {
                const flags = sent.get(id)
                if (!flags || this.pendingConsumedAcks.get(id) !== flags || this.state !== 'active') continue
                if ((flags.steered && !payload.steered) || (flags.clearQueuedThinkingGrace && !payload.clearQueuedThinkingGrace)) continue
                this.consumptionJournal?.confirm(id)
                // The hub has the last word about this prompt: nothing is left for a later process to prove about it.
                this.dispatchJournal?.forget([id])
                this.onTheAgentRecord.delete(id)
                this.observer?.record({kind:'receipt_acked',outcome:'ok',durationMs:Date.now()-receiptStarted,attempt,count:localIds.length}, id)
                this.pendingConsumedAcks.delete(id)
            }
        } catch {
            retryReceipt('unconfirmed')
        }
    }

    private flushPendingConsumedAcks(): void {
        if (this.pendingConsumedAcks.size === 0 || this.state !== 'active' || !this.socket.connected) {
            return
        }
        const groups = new Map<string, { localIds: string[]; options?: { clearQueuedThinkingGrace?: boolean; steered?: boolean } }>()
        for (const [localId, opts] of this.pendingConsumedAcks) {
            const key = `${opts.clearQueuedThinkingGrace ? 1 : 0}:${opts.steered ? 1 : 0}`
            let group = groups.get(key)
            if (!group) {
                const options = (opts.clearQueuedThinkingGrace || opts.steered) ? { ...opts } : undefined
                group = { localIds: [], options }
                groups.set(key, group)
            }
            group.localIds.push(localId)
        }
        for (const group of groups.values()) {
            void this.sendMessagesConsumedWithAck(group.localIds, group.options)
        }
    }

    emitMessagesConsumed(localIds: string[], options?: { clearQueuedThinkingGrace?: boolean; steered?: boolean }): void {
        const normalized = Array.from(new Set(localIds.filter((id) => Boolean(id))))
        if (normalized.length === 0) return
        this.recordConsumedLocalIds(normalized, options)
        // Consumed is the last word about a row: nothing this process still owed the hub about it is left to say.
        this.deliveryAssertions.remove(normalized)
        if (this.state === 'closed') return
        this.enqueuePendingConsumedAcks(normalized, options)
        if (this.state === 'active' && this.socket.connected) {
            void this.sendConsumedOnceTheAgentHasIt(normalized, options)
        }
    }

    /**
     * Tell the hub these prompts were taken — for a prompt this process wrote down as about to go out, and whose
     * launcher reads the agent's own record back, once that record holds it. The launcher has said the prompt was taken,
     * and it is right to: the agent answered for the turn, or the bytes went out. But the word to the hub is what ends
     * the prompt's account (`sendMessagesConsumedWithAck` forgets its record), and until the agent has written the
     * prompt down itself, a process that dies would leave the hub a row written down as run and nothing anywhere to say
     * what became of it. A few milliseconds, on the agents measured (`CONSUMED_UNTIL_ON_RECORD_MS`); and then the word
     * goes out whatever the record said, for a record this build cannot read must not hold a prompt up.
     *
     * It is waited only where there is a record to read. One that cannot be read now — the agent has not made its file
     * yet (a new session's first prompt), or this is a stand-in for an agent — will not hold the prompt a moment from
     * now either. To hold the word for it anyway left the row open for the whole wait after the agent was done with it:
     * a process dying in it turned a prompt that had run into one nobody could account for, and a session read as idle
     * with a prompt not yet settled (2026-12-24, the continuity exercise).
     */
    private async sendConsumedOnceTheAgentHasIt(localIds: string[], options?: { clearQueuedThinkingGrace?: boolean; steered?: boolean }): Promise<void> {
        const journal = this.dispatchJournal
        if (journal && this.agentRecordSource) {
            const deadline = Date.now() + CONSUMED_UNTIL_ON_RECORD_MS
            let waiting = localIds.filter((localId) => journal.get(localId)?.hop === 'written' && !this.onTheAgentRecord.has(localId))
            while (waiting.length > 0 && Date.now() < deadline && this.state !== 'closed') {
                const settled = await this.settleByAgentRecord(waiting).catch(() => new Map<string, AgentRecordVerdict>())
                // Still to wait for: not on the agent's record, and still written down as about to go out. One settled
                // another way meanwhile — told to the hub, given back — is no longer this wait's to hold.
                waiting = waiting.filter((localId) => settled.get(localId) !== 'invoked' && journal.get(localId)?.hop === 'written')
                waiting = await this.readableByTheAgentRecord(waiting)
                if (waiting.length === 0) break
                await new Promise<void>((resolve) => {
                    const timer = setTimeout(resolve, CONSUMED_RECORD_POLL_MS)
                    timer.unref?.()
                })
            }
        }
        if (this.state !== 'active' || !this.socket.connected) return
        void this.sendMessagesConsumedWithAck(localIds, options)
    }

    /** Of these prompts, those whose agent record can be read now — one read per agent session among them. */
    private async readableByTheAgentRecord(localIds: string[]): Promise<string[]> {
        const journal = this.dispatchJournal
        const source = this.agentRecordSource
        if (!journal || !source || localIds.length === 0) return []
        const readable = new Map<string | null, Promise<boolean>>()
        const canRead = (session: string | null): Promise<boolean> => {
            let running = readable.get(session)
            if (!running) {
                running = withinAgentRecordTimeout(Promise.resolve().then(() => source.read(session))).then(
                    (record) => record !== null,
                    () => false
                )
                readable.set(session, running)
            }
            return running
        }
        const kept: string[] = []
        for (const localId of localIds) {
            if (await canRead(journal.get(localId)?.session ?? null)) kept.push(localId)
        }
        return kept
    }

    /**
     * The hub has settled these prompts as taken on what this process answered (`delivery-settled`): nothing is left
     * for a later process to prove about them. A prompt whose own `messages-consumed` receipt is still owed keeps its
     * record until that receipt, as before.
     */
    private retireSettledPrompts(localIds: readonly string[]): void {
        const retired = localIds.filter((localId) => localId && !this.pendingConsumedAcks.has(localId))
        if (retired.length === 0) return
        this.dispatchJournal?.forget(retired)
        for (const localId of retired) this.onTheAgentRecord.delete(localId)
        // Settled is the last word about a row here too: a delivery of it from here on is a repeat.
        this.recordConsumedLocalIds(retired)
    }

    /** Whether records kept by this process can speak for a row created at `createdAt`. */
    private deliveryCovers(createdAt: number | undefined): boolean {
        return createdAt !== undefined && Number.isFinite(createdAt) && this.deliveryCoverageStart <= createdAt + 1
    }

    /**
     * Answer "do you hold this prompt?" (`verify-delivery`) from what this process remembers, and then — for a prompt
     * memory can only call `unknown` because an earlier process wrote it down as about to go out — from what the agent
     * itself wrote down (`deliveryEvidence.ts`).
     *
     * Reading the agent's record is the one step that takes time (a file, a request to the agent's server), so the
     * answer goes out when it is ready rather than at once. It is still well inside the time the hub waits
     * (`DELIVERY_VERIFY_TIMEOUT_MS`); a read that is not back by then is no read, and the prompt stays `unknown` for the
     * hub to ask about again.
     */
    private async answerDeliveryVerify(
        socket: Socket<ServerToClientEvents, ClientToServerEvents>,
        data: unknown,
        reply: (response: { verdicts: DeliveryVerdictEntry[] }) => void
    ): Promise<void> {
        // An answer is this process's record of the row; a socket this client has let go of speaks for nobody.
        if (this.socket !== socket) {
            reply({ verdicts: [] })
            return
        }
        const request = data && typeof data === 'object' ? data as Record<string, unknown> : {}
        const asked = Array.isArray(request.localIds) ? request.localIds.filter((id): id is string => typeof id === 'string') : []
        const created = (request.createdAtByLocalId ?? {}) as Record<string, number>
        if (request.sid !== this.sessionId || asked.length === 0) {
            reply({ verdicts: [] })
            return
        }
        const createdAtByLocalId = request.createdAtByLocalId && typeof request.createdAtByLocalId === 'object'
            ? request.createdAtByLocalId as Record<string, unknown>
            : null
        const fromQueue = (() => {
            try {
                return this.deliveryVerifier?.(asked, created) ?? {}
            } catch (error) {
                logger.debug('[API] delivery verifier failed', error)
                return {}
            }
        })()
        const verdicts = asked.map((localId) => {
            if (this.consumedLocalIds.has(localId) || this.pendingConsumedAcks.has(localId)) {
                return { localId, state: 'invoked' as const }
            }
            const state = fromQueue[localId]
            if (!state) return { localId, state: 'unknown' as const }
            if (state === 'absent') {
                // What is written down outranks what is remembered, both ways.
                const record = this.dispatchJournal?.get(localId)
                if (record?.hop === 'written') {
                    // An earlier process of this session wrote this one down as about to go out. Memory saying "never
                    // saw it" is true of this process and says nothing about that one.
                    return { localId, state: 'unknown' as const }
                }
                // Taken by this process and not yet in the launcher's queue (`setHandoffHeldSource`): held, and
                // `absent` here would have had the hub send it a second time.
                if (this.inHand(localId)) return { localId, state: 'held' as const }
                const createdAt = createdAtByLocalId?.[localId]
                const preProcess = typeof createdAt === 'number' && Number.isFinite(createdAt)
                    && createdAt < this.processStartedAt - 30_000
                if (this.consumedLocalIdsEvicted || preProcess) {
                    // Memory cannot speak for it. The record an earlier process of this session wrote down can: a
                    // prompt it received and never wrote to the agent never reached the agent (`DispatchJournal`).
                    // Nothing else may turn "I do not remember it" into `absent` — that is what lets the hub send it again.
                    return { localId, state: this.provenNeverWritten(localId) ? 'absent' as const : 'unknown' as const }
                }
            }
            return { localId, state }
        })
        // Memory has said all it can. For a prompt it calls `unknown` because the record says "written", the agent's
        // own record has the last word.
        /**
         * A prompt this process holds — not yet given to the launcher, or taken from the hub and being judged against the
         * agent's record — is `held`, never `unknown`. The launcher's queue never saw it, and its "never saw it" is not
         * this process's. `unknown` about a waiting row the hub handed to this very connection is a refusal: the hub
         * parks the row as unverified and forgets its record, and a prompt that had never reached the agent is never run
         * (2026-12-24, a steer a dead process had left in Pi's memory). What the agent's record says comes first.
         */
        const heldIfInHand = <T extends { localId: string; state: string }>(verdict: T): T | { localId: string; state: 'held' } =>
            verdict.state === 'unknown' && this.inHand(verdict.localId) ? { localId: verdict.localId, state: 'held' } : verdict
        const byRecord = verdicts
            .filter((verdict) => verdict.state === 'unknown')
            .map((verdict) => verdict.localId)
            .filter((localId) => this.dispatchJournal?.get(localId)?.hop === 'written')
        if (byRecord.length === 0) {
            reply({ verdicts: verdicts.map(heldIfInHand) })
            return
        }
        const settled = await this.settleByAgentRecord(byRecord)
        if (this.socket !== socket) {
            reply({ verdicts: [] })
            return
        }
        reply({
            verdicts: verdicts.map((verdict) => {
                const byTheAgent = settled.get(verdict.localId)
                if (byTheAgent !== 'invoked' && byTheAgent !== 'absent') return heldIfInHand(verdict)
                return { localId: verdict.localId, state: byTheAgent, ...(byTheAgent === 'absent' ? { by: 'agent-record' as const } : {}) }
            }),
        })
    }

    /**
     * Ask the agent's own record about prompts that were written down as about to go out and never accounted for
     * (`deliveryEvidence.ts`).
     *
     * The end of the record is read first — a prompt on it was taken, and a prompt in question is nearly always there —
     * and the whole of it, as far back as it is read, only for a prompt missing from the end once the agent has had the
     * time it may need to write the prompt down. Reading a long record whole is the one expensive thing here (a second,
     * on the largest sessions), and nothing else may say a prompt never arrived: the lines of these records are not in
     * time order, so where the part read begins says nothing about what was written before it.
     *
     * One read per agent session and kind, and one answer per prompt: a question about a prompt whose record is being
     * read right now — the hub's `verify-delivery` while a replayed prompt is being judged, or the other way round —
     * waits for that answer instead of being told `unknown` for a prompt that is being settled.
     * The map holds only what the record proved — `invoked` or `absent`; a prompt it does not mention is `unknown`.
     */
    private async settleByAgentRecord(localIds: readonly string[]): Promise<Map<string, AgentRecordVerdict>> {
        const settled = new Map<string, AgentRecordVerdict>()
        const journal = this.dispatchJournal
        const source = this.agentRecordSource
        if (!journal || !source) return settled
        const asked: Array<{ localId: string; verdict: Promise<AgentRecordVerdict> }> = []
        const written: Array<{ localId: string; record: DispatchRecord }> = []
        for (const localId of localIds) {
            const running = this.settlingByRecord.get(localId)
            if (running) {
                asked.push({ localId, verdict: running })
                continue
            }
            const record = journal.get(localId)
            if (record?.hop === 'written') written.push({ localId, record })
        }
        const reads = new Map<string, Promise<AgentRecord | null>>()
        const read = (key: string, session: string | null, start: () => Promise<AgentRecord | null>): Promise<AgentRecord | null> => {
            const id = `${key}\n${session ?? ''}`
            let running = reads.get(id)
            if (!running) {
                running = withinAgentRecordTimeout(Promise.resolve().then(start))
                reads.set(id, running)
            }
            return running
        }
        // A long record is read from the oldest of these prompts on; before that nothing is looked for.
        const since = written.length > 0 ? Math.min(...written.map(({ record }) => record.at)) : undefined
        for (const { localId, record } of written) {
            const session = record.session ?? null
            const verdict = (async (): Promise<AgentRecordVerdict> => {
                const fromTheEnd = judgeByAgentRecord(record, await read('end', session, () => source.read(session)))
                // Nothing more is to be learnt from the whole record: the prompt is accounted for, or the agent has not
                // yet had the time it may need to put it on its record.
                if (fromTheEnd !== 'unknown' || Date.now() - record.at < AGENT_ABSENT_GRACE_MS) return fromTheEnd
                return judgeByAgentRecord(record, await read('whole', session, () => source.read(session, since)))
            })().catch(
                // A record that cannot be read or judged says nothing.
                () => 'unknown' as AgentRecordVerdict
            )
            // Entered before anything is awaited, so that a question about this prompt arriving meanwhile waits for this answer.
            this.settlingByRecord.set(localId, verdict)
            asked.push({ localId, verdict })
        }
        await Promise.all(asked.map(async ({ localId, verdict }) => {
            try {
                const answer = await verdict
                settled.set(localId, answer)
                if (answer === 'invoked') {
                    if (this.onTheAgentRecord.size >= 5_000) this.onTheAgentRecord.clear()
                    this.onTheAgentRecord.add(localId)
                }
            } finally {
                if (this.settlingByRecord.get(localId) === verdict) this.settlingByRecord.delete(localId)
            }
        }))
        return settled
    }

    /**
     * The hub handed over a prompt that an earlier process of this session wrote down as about to go out. It is not run
     * on the strength of the hub's word alone: the agent may have taken it already, and running a prompt twice is the
     * one thing the whole record exists to prevent. The agent's own record is asked first.
     *
     * - `invoked` — the agent took it. The hub is told so, exactly as the launcher would have told it had the first
     *   receipt come back, and the prompt is not run again.
     * - `absent` — the agent's record cannot have missed it and does not have it. This delivery is the real one: the
     *   record goes back to "received", and the prompt is queued like any other.
     * - anything else — not known, not run, and not dropped either: the hub is told the outcome is unknown, which puts
     *   the row where the hub asks about it again, on every sweep, until the record can answer.
     */
    private async acceptByAgentRecord(message: UserMessage, localId: string): Promise<void> {
        const verdict = (await this.settleByAgentRecord([localId])).get(localId) ?? 'unknown'
        if (this.state === 'closed') return
        if (verdict === 'invoked') {
            this.emitMessagesConsumed([localId])
            return
        }
        if (verdict !== 'absent') {
            // Written down a moment ago, so "not on the agent's record yet" does not yet mean "never arrived". Give the
            // agent the time it may need to put the prompt on its record, then ask once more; until then nothing is run
            // and nothing is told to the hub.
            const wait = this.agentRecordGraceRemaining(localId)
            if (wait !== null && !this.agentRecordRetries.has(localId)) {
                const timer = setTimeout(() => {
                    this.agentRecordRetries.delete(localId)
                    // Settled another way meanwhile — the hub's own re-delivery, a person's resend — is left as it is.
                    if (this.state !== 'closed' && this.dispatchJournal?.writtenByEarlierProcess(localId) === true) {
                        void this.acceptByAgentRecord(message, localId)
                    }
                }, wait)
                timer.unref?.()
                this.agentRecordRetries.set(localId, timer)
                return
            }
            this.reportReplayRefusal(localId)
            this.emitSteerIndeterminate([localId])
            return
        }
        this.dispatchJournal?.received(localId)
        this.enqueueUserMessage(message, localId)
    }

    /**
     * How much longer "not on the agent's record" has to wait before it may mean "never arrived" for this prompt
     * (`AGENT_ABSENT_GRACE_MS`); `null` when it could never mean that — the record has no session to look the prompt up
     * in — or when the wait is already over.
     */
    private agentRecordGraceRemaining(localId: string): number | null {
        const record = this.dispatchJournal?.get(localId)
        if (!record || record.hop !== 'written' || record.session === undefined) return null
        if (record.digest === undefined && (record.digests?.length ?? 0) === 0) return null
        const remaining = AGENT_ABSENT_GRACE_MS - (Date.now() - record.at)
        return remaining > 0 ? remaining : null
    }

    /**
     * What the agent's own record says about prompts this process wrote down as about to go out and then lost the
     * answer to (`deliveryEvidence.ts`): `invoked` once the agent has taken any of them, `absent` when it provably took
     * none, and `unknown` when the record does not say.
     */
    async agentRecordVerdict(localIds: readonly string[]): Promise<AgentRecordVerdict> {
        const settled = await this.settleByAgentRecord(localIds)
        const verdicts = localIds.map((localId) => settled.get(localId) ?? 'unknown')
        if (verdicts.includes('invoked')) return 'invoked'
        return verdicts.length > 0 && verdicts.every((verdict) => verdict === 'absent') ? 'absent' : 'unknown'
    }

    /** Install the launcher's read of the agent's own record of the prompts it took (see `deliveryEvidence.ts`). */
    setAgentRecordSource(source: AgentRecordSource): void {
        this.agentRecordSource = source
    }

    /** Say which agent session a prompt is being written into, for the record made by `notePromptWritten`. */
    setNativeSessionSource(source: () => string | null): void {
        this.nativeSessionSource = source
    }

    /** Install the launcher's read-only answer to `verify-delivery` (see `MessageQueue2.verifyLocalId`). */
    setDeliveryVerifier(
        verifier: ((localIds: string[], createdAtByLocalId?: Record<string, number>)
            => Record<string, 'invoked' | 'held' | 'absent' | 'unknown'>) | null
    ): void {
        this.deliveryVerifier = verifier
        // The heartbeat carries it from now on: the connect-time handshake was written before a launcher could install
        // the answerer, so a later install has to be announced rather than assumed (the hub reads it off the socket).
        if (this.state === 'active' && this.socket?.connected) {
            this.socket.emit('session-alive', {
                sid: this.sessionId,
                time: Date.now(),
                thinking: false,
                ...this.latestKeepAlive,
                deliveryVerify: verifier !== null,
                ...this.journalHeartbeat,
            })
        }
    }

    /**
     * Said in every heartbeat, the first one included: on it the hub decides whether to ask this process about the rows
     * it inherited before settling any of them (`SyncEngine.observeDeliveryEpoch`). Only a session whose launcher writes
     * a record down before every send may say it (`WRITE_AHEAD_FLAVORS`).
     */
    private get journalHeartbeat(): { deliveryJournal: true } | Record<string, never> {
        return this.dispatchJournal ? { deliveryJournal: true } : {}
    }

    /**
     * Install the launcher's answer to "which waiting prompts do you hold?", read on each heartbeat
     * (see `MessageQueue2.heldLocalIds`). `null` when the launcher gave none.
     */
    setHeldLocalIdsSource(source: (() => string[] | null) | null): void {
        this.heldLocalIdsSource = source
    }

    /**
     * Install the launcher's answer to "which prompts have you taken and not put in your queue yet?"
     *
     * The queue's answer to "do you hold this prompt?" cannot see that stretch, and until 2026-12-24 nothing else did:
     * a prompt the hub sent again while the launcher was making it ready read as one the process had seen, did not
     * hold and never consumed — so the replay was taken for the delivery, and the prompt ran twice in one turn. It
     * happened to the first prompt of a session as a matter of course: the hub sends it once as it is stored and once
     * more as the session comes up, two milliseconds apart, while the session is still reading the agent's catalog.
     *
     * The launcher's own list is read rather than a guess at how long a hand-off may take: under a bad line one can
     * last as long as the line is down.
     */
    setHandoffHeldSource(source: (() => readonly string[]) | null): void {
        this.handoffHeldSource = source
    }

    /**
     * A prompt this process took from the hub that has not reached the launcher's queue, and that nothing says was
     * let go of: parked here until the launcher can take it, or in the launcher's hands on the way. It is held — it
     * is run from here — and a delivery of it is a repeat.
     */
    private inHand(localId: string): boolean {
        return this.pendingMessages.some((pending) => pending.localId === localId)
            || this.handoffHeldSource?.().includes(localId) === true
            // Taken from the hub, and neither run nor let go while the agent's own record is asked whether it began.
            || this.settlingByRecord.has(localId)
            || this.agentRecordRetries.has(localId)
    }

    /**
     * The waiting prompts this process holds, for the heartbeat: those in the launcher's queue and those still in hand
     * on the way to it. `null` when the list cannot be complete — the queue would not give one, or the two together
     * are more than the hub reads — because a list that cannot be complete says nothing, and the hub sends everything.
     */
    private heldForHeartbeat(): string[] | null {
        const queued = this.heldLocalIdsSource?.()
        if (queued === null) return null
        const inHand = [
            ...(this.handoffHeldSource?.() ?? []),
            ...this.pendingMessages.flatMap((pending) => pending.localId ? [pending.localId] : []),
        ]
        const held = [...new Set([...(queued ?? []), ...inHand])]
        return held.length > 0 && held.length <= HELD_LOCAL_IDS_LIMIT ? held : null
    }

    /**
     * Whether the durable record — not memory — proves the prompt never left this process for the agent: an earlier
     * process of the session took it into its queue, and no process wrote it down as about to go out. Only a launcher in
     * `WRITE_AHEAD_FLAVORS` writes that second record before every send, which is what makes its absence a fact.
     */
    private provenNeverWritten(localId: string): boolean {
        return this.dispatchJournal?.provesNeverWritten(localId) === true
    }

    /**
     * Write down, before the fact, that these prompts' bytes are about to go to the agent (`DispatchJournal.written`).
     * `text` is exactly what goes out — the launcher's own form of the prompt, not the hub's — so that the record can
     * be found again in the agent's own record; `asSent` the same text in the other forms it takes on the way, when the
     * agent may keep any of them; `nativeId` an id the agent writes down with it, when the launcher gave it one.
     *
     * Every launcher in `WRITE_AHEAD_FLAVORS` calls it at each point where it hands a prompt over — no exceptions,
     * because the absence of this record is what later proves a prompt never left the process.
     *
     * Returns false when the record could not be made durable, and leaves nothing false behind: the records it had for
     * these prompts are removed, so that no later process reads "received, never written down" about a prompt that
     * may yet go out. What the caller does then is its own to decide, by what it holds:
     *
     * - a prompt it can still put back (a batch not yet acknowledged, a steer not yet started) is not sent — it waits
     *   for a record it can write, and nothing is lost by the wait;
     * - a prompt the hub has already counted as delivered goes out anyway. Dropping an acknowledged prompt is the one
     *   outcome worse than sending one without a record, and with no record the answer later is `unknown`, never a
     *   false `absent`.
     *
     * `mayRewrite` says the agent may keep the prompt under another text than `text` (Pi writes a command as what it
     * expanded it into). Such a prompt is never later called `absent` for not being found by its text; once the launcher
     * has seen the text the agent kept, `notePromptForm` adds it.
     *
     * `true` at once for a session without the journal: there is nothing to write down, and nothing to prove.
     */
    notePromptWritten(localIds: readonly string[], text?: string, nativeId?: string, asSent?: readonly string[], mayRewrite?: boolean): boolean {
        const journal = this.dispatchJournal
        if (!journal) return true
        const digest = text === undefined ? undefined : dispatchDigest(text)
        // The same prompt in the other forms its text takes on the way to the agent (Codex splits one that names files).
        const digests = asSent?.filter((form): form is string => typeof form === 'string' && form !== text).map((form) => dispatchDigest(form))
        // The agent's own session, when the launcher knows it by now: it names the record to look the prompt up in later.
        const session = this.nativeSessionSource?.() ?? undefined
        for (const localId of localIds) {
            if (journal.written(localId, { digest, digests, nativeId, session, ...(mayRewrite === true ? { rewritten: true } : {}) })) continue
            journal.forget(localIds)
            for (const localId of localIds) this.onTheAgentRecord.delete(localId)
            return false
        }
        return true
    }

    /**
     * The text the agent actually kept a prompt under, seen by the launcher as the agent wrote it into its session —
     * for a prompt sent with `mayRewrite` (`DispatchJournal.noteForm`).
     */
    notePromptForm(localIds: readonly string[], text: string): void {
        const digest = dispatchDigest(text)
        for (const localId of localIds) this.dispatchJournal?.noteForm([localId], digest)
    }

    /**
     * The launcher took these prompts back into its own queue before the agent took them (`DispatchJournal.received`):
     * what it wrote down as "about to go out" is no longer so. A process that starts after a crash then reads "never
     * left the process", and the prompt is run once — not looked for in the agent's record first.
     */
    notePromptHeld(localIds: readonly string[]): void {
        for (const localId of localIds) this.dispatchJournal?.received(localId)
    }

    /**
     * Name the prompts by the id the agent will know them by (`DispatchJournal.noteNativeId`), for a launcher that
     * chooses that id as it sends: a prompt is then found in the agent's own record by the id, not only by its text.
     */
    notePromptNativeId(localIds: readonly string[], nativeId: string): void {
        this.dispatchJournal?.noteNativeId(localIds, nativeId)
    }

    /**
     * Name the agent session the prompts in flight were written into, for records made before the agent had said which
     * session it is (`DispatchJournal.noteSession`): the session a prompt creates is named only after that prompt has
     * gone out.
     */
    notePromptSession(localIds: readonly string[]): void {
        const session = this.nativeSessionSource?.()
        if (session) this.dispatchJournal?.noteSession(localIds, session)
    }

    /** Persist the durable pre-dispatch/restore state with a hub ACK. */
    async setSteerDeliveryState(localIds: string[], state: 'queued' | 'dispatching'): Promise<boolean> {
        return await this.requestSteerDeliveryState(localIds, state) === 'confirmed'
    }

    /**
     * The hub's answer about these rows, with "it never answered" kept apart from "it refused". A caller that acts on
     * the difference reads this and not the boolean above: `unknown` says nothing about the hub's rows, and a mark made
     * on the strength of it is a guess (2026-12-22: one such mark kept a task prompt from running for 3h27m).
     */
    async requestSteerDeliveryState(localIds: string[], state: 'queued' | 'dispatching'): Promise<DeliveryAssertionOutcome> {
        const socket = this.socket
        const connection = socket.id
        if (localIds.length === 0 || this.state !== 'active' || !connection || !socket.connected) return 'unknown'
        try {
            const response = await socket.timeout(5_000).emitWithAck('messages-steer-state', {
                sid: this.sessionId,
                localIds,
                state
            })
            if (this.socket !== socket || !socket.connected || socket.id !== connection) return 'unknown'
            return response?.ok === true ? 'confirmed' : response?.ok === false ? 'denied' : 'unknown'
        } catch (error) {
            logger.debug('[API] Failed to persist steer delivery state', error)
            return 'unknown'
        }
    }

    /**
     * Ask the hub to make these rows deliverable again: this process took them for dispatch and is not going to run
     * them. `unknown` — the hub did not answer — is not a failure to record. Its rows are wherever they were, and the
     * request is kept and put on the wire again when the hub answers, rather than left in a socket that is already
     * dead (see `DeliveryAssertionOutbox`).
     */
    async restoreSteerDelivery(localIds: string[]): Promise<DeliveryAssertionOutcome> {
        const ids = Array.from(new Set(localIds.filter((id) => Boolean(id))))
        if (ids.length === 0) return 'confirmed'
        if (this.state === 'closed') return 'unknown'
        const asked = this.state === 'active' && this.socket.connected
        const outcome = await this.requestSteerDeliveryState(ids, 'queued')
        if (outcome !== 'unknown') {
            this.deliveryAssertions.remove(ids)
            return outcome
        }
        this.deliveryAssertions.add(ids, 'queued', Date.now())
        // Asked and not answered: wait before asking again. Not asked at all — the line was down — it is owed from
        // the first flush of the next connection.
        if (asked) this.deliveryAssertions.noteOutcome(ids, 'unknown', Date.now())
        return outcome
    }

    /** Confirm every DSH prompt row, also on a pre-idempotent Hub. */
    async reserveDshPromptDelivery(localIds: string[]): Promise<boolean> {
        const socket = this.socket
        const connection = socket.id
        const sameConnection = () => !!connection && socket.connected && this.socket === socket && socket.id === connection
        if (!sameConnection()) return false
        const confirmed = await Promise.all([...new Set(localIds)].map(async localId => {
            const forcedOnConnection = this.dshForcedAdmissions.get(localId) === connection
            if (forcedOnConnection) this.dshForcedAdmissions.delete(localId)
            const result = await this.requestSteerDeliveryState([localId], 'dispatching')
            if (result === 'confirmed') return true
            if (result !== 'denied' || !sameConnection() || !forcedOnConnection) return false

            // Send now on older hubs may already have moved this exact row to
            // dispatching. Do not assume denial proves that. The ordered
            // socket moves the row to a non-deliverable state, then requests
            // a fresh positive ACK. Missing or invoked rows cannot confirm.
            // The launcher holds the localId fence across both packets.
            socket.emit('messages-indeterminate', { sid: this.sessionId, localIds: [localId] })
            return await this.requestSteerDeliveryState([localId], 'dispatching') === 'confirmed'
        }))
        return sameConnection() && confirmed.every(Boolean)
    }

    /**
     * Tell the hub a prompt's outcome is unknown here: it may have reached the agent. The hub does not answer this
     * event, so it goes out once now and again on every reconnect for as long as this process still keeps the row that
     * way — a line that drops right after a write leaves the hub with a row it shows as merely being dispatched, and
     * nothing else would ever correct it.
     */
    emitSteerIndeterminate(localIds: string[]): void {
        const ids = Array.from(new Set(localIds.filter((id) => Boolean(id))))
        if (ids.length === 0) return
        if (this.state === 'closed') return
        this.deliveryAssertions.add(ids, 'indeterminate', Date.now())
        this.flushDeliveryAssertions(false)
    }

    /**
     * Put what this process owes the hub on the wire. Called where the line is known to be up: on connect (where
     * `reconnect` also says again what the last connection failed to deliver), on each heartbeat (which retries what
     * the hub did not answer, after its backoff), and as an assertion is made.
     */
    private flushDeliveryAssertions(reconnect: boolean): void {
        if (this.state !== 'active' || !this.socket.connected) return
        const due = this.deliveryAssertions.takeDue(Date.now(), reconnect, (localId) => this.holdsOutcomeUnknown(localId))
        const indeterminate = due.filter((entry) => entry.kind === 'indeterminate').map((entry) => entry.localId)
        if (indeterminate.length > 0) {
            this.deliveryAssertions.noteSent(indeterminate)
            this.socket.emit('messages-indeterminate', {
                sid: this.sessionId,
                localIds: indeterminate
            })
        }
        const queued = due.filter((entry) => entry.kind === 'queued').map((entry) => entry.localId)
        if (queued.length > 0) void this.sendSteerRestore(queued)
    }

    private async sendSteerRestore(localIds: string[]): Promise<void> {
        const socket = this.socket
        const connection = socket.id
        this.deliveryAssertions.noteSent(localIds)
        const outcome = await this.requestSteerDeliveryState(localIds, 'queued')
        // A connection that changed under the request says nothing about the hub's rows: the entry stays owed.
        if (this.socket !== socket || socket.id !== connection) return
        this.deliveryAssertions.noteOutcome(localIds, outcome, Date.now())
    }

    /** Whether this process's own verifier still keeps the row as "outcome unknown". */
    private holdsOutcomeUnknown(localId: string): boolean {
        try {
            return this.deliveryVerifier?.([localId])?.[localId] === 'unknown'
        } catch {
            return false
        }
    }

    sendSessionDeath(reason?: SessionEndReason, options?: { preserveUploads?: boolean }): void {
        if (this.state === 'active') {
            if (options?.preserveUploads) preserveUploadDirOnExit(this.sessionId)
            else void cleanupUploadDir(this.sessionId)
        }
        this.emitOrQueue(() => {
            this.socket.emit('session-end', { sid: this.sessionId, time: Date.now(), reason })
        })
    }

    /**
     * Stamp metadata.waiting for externally blocked work (#2020 / #2616).
     * Prefer MCP `session_waiting` action=set from agent turns; this helper
     * is the same versioned update-metadata path for launchers/scripts.
     */
    setWaiting(reason?: string, options?: { signal?: AbortSignal }): void {
        const trimmed = reason?.trim()
        this.updateMetadata((metadata) => ({
            ...metadata,
            waiting: {
                since: Date.now(),
                ...(trimmed ? { reason: trimmed } : {}),
            },
        }), options)
    }

    /** Clear metadata.waiting when an external wait ends or is cancelled. */
    clearWaiting(options?: { signal?: AbortSignal }): void {
        this.updateMetadata((metadata) => ({ ...metadata, waiting: null }), options)
    }

    updateMetadata(handler: (metadata: Metadata) => Metadata, options?: { signal?: AbortSignal }): void {
        const signal = options?.signal
        if (signal?.aborted) return
        if (this.state !== 'active') {
            if (this.state === 'closed') return
            const current = this.metadata ?? ({} as Metadata)
            this.metadata = handler(current)
            if (this.state === 'materializing') {
                this.metadataChangedDuringAttempt = true
            }
            return
        }
        this.metadataLock.inLock(async () => {
            await backoff(async () => {
                if (signal?.aborted || this.isClosed()) return
                // #1911 M1 criterion 6: hub-archived → EXIT (same as applyRemoteMetadata).
                if (this.metadata?.lifecycleState === 'archived' && this.metadata.archivedBy === 'hub') {
                    this.noteHubArchived()
                    logger.debug('[API] Skipping metadata update; session hub-archived')
                    return
                }

                const current = this.metadata ?? ({} as Metadata)
                const updated = handler(current)
                if (!this.socket.connected) {
                    throw new Error('Socket not connected')
                }

                let answer: unknown
                try {
                    answer = await this.socket.timeout(UPDATE_METADATA_ACK_TIMEOUT_MS).emitWithAck('update-metadata', {
                        sid: this.sessionId,
                        expectedVersion: this.metadataVersion,
                        metadata: updated
                    })
                } catch (error) {
                    if (signal?.aborted || this.isClosed()) return
                    throw error
                }
                if (signal?.aborted || this.isClosed()) return

                try {
                    applyVersionedAck(answer, {
                        valueKey: 'metadata',
                        parseValue: (value) => {
                            const parsed = MetadataSchema.safeParse(value)
                            return parsed.success ? parsed.data : null
                        },
                        applyValue: (value) => {
                            // Route success+preserve (and mismatch) through the same
                            // hub-archived detector as applyRemoteMetadata so the CLI
                            // exits rather than booting against an archived row.
                            const wasHubArchived = this.metadata?.lifecycleState === 'archived'
                                && this.metadata?.archivedBy === 'hub'
                            this.metadata = value
                            this.reconcileCommittedRewindCursor(this.metadata)
                            if (
                                !wasHubArchived
                                && value?.lifecycleState === 'archived'
                                && value?.archivedBy === 'hub'
                            ) {
                                this.noteHubArchived()
                            }
                        },
                        applyVersion: (version) => {
                            this.metadataVersion = version
                        },
                        logInvalidValue: (context, version) => {
                            const suffix = context === 'success' ? 'ack' : 'version-mismatch ack'
                            logger.debug(`[API] Ignoring invalid metadata value from ${suffix}`, { version })
                        },
                        invalidResponseMessage: 'Invalid update-metadata response',
                        errorMessage: 'Metadata update failed',
                        versionMismatchMessage: 'Metadata version mismatch'
                    })
                } catch (error) {
                    // True version races still throw; if hub archived mid-flight,
                    // applied metadata is archived — exit, do not spin.
                    if (this.metadata?.lifecycleState === 'archived' && this.metadata.archivedBy === 'hub') {
                        this.noteHubArchived()
                        return
                    }
                    throw error
                }

                // Success+preserve terminates backoff without throw; ensure EXIT
                // if ack applied hub-archived (detector above already fired).
                if (this.metadata?.lifecycleState === 'archived' && this.metadata.archivedBy === 'hub') {
                    this.noteHubArchived()
                    return
                }
                this.metadataAppliedHandler?.()
            })
        })
    }

    updateAgentState(handler: (state: AgentState) => AgentState): void {
        if (this.state !== 'active') {
            if (this.state === 'closed') return
            const current = this.agentState ?? ({} as AgentState)
            this.agentState = handler(current)
            if (this.state === 'materializing') {
                this.agentStateChangedDuringAttempt = true
            }
            return
        }
        this.agentStateLock.inLock(async () => {
            await backoff(async () => {
                // A closed session sends nothing more; the wait for its ack ends with it.
                if (this.isClosed()) return
                // Hub-archived: nothing more is said to the hub of this session (the exit was seen to
                // wherever the archive was observed — applyRemoteMetadata / updateMetadata).
                if (this.metadata?.lifecycleState === 'archived' && this.metadata.archivedBy === 'hub') {
                    logger.debug('[API] Skipping agent state update; session hub-archived')
                    return
                }

                const current = this.agentState ?? ({} as AgentState)
                const updated = handler(current)
                // Nothing is sent into a socket that is down: the attempt is tried again once it is back,
                // rather than queued in the socket's send buffer behind an ack that cannot come.
                if (!this.socket.connected) {
                    throw new Error('Socket not connected')
                }

                // Timed like update-metadata: on a socket that is up and says nothing (a half-open
                // connection) an untimed ack never came, and the lock it was waited under held every
                // later update — permissions, tool state — for as long as the socket stayed that way.
                let answer: unknown
                try {
                    answer = await this.socket.timeout(UPDATE_AGENT_STATE_ACK_TIMEOUT_MS).emitWithAck('update-state', {
                        sid: this.sessionId,
                        expectedVersion: this.agentStateVersion,
                        agentState: updated
                    })
                } catch (error) {
                    if (this.isClosed()) return
                    throw error
                }
                if (this.isClosed()) return

                applyVersionedAck(answer, {
                    valueKey: 'agentState',
                    parseValue: (value) => {
                        const parsed = AgentStateSchema.safeParse(value)
                        return parsed.success ? parsed.data : null
                    },
                    applyValue: (value) => {
                        this.agentState = value
                    },
                    applyVersion: (version) => {
                        this.agentStateVersion = version
                    },
                    logInvalidValue: (context, version) => {
                        const suffix = context === 'success' ? 'ack' : 'version-mismatch ack'
                        logger.debug(`[API] Ignoring invalid agentState value from ${suffix}`, { version })
                    },
                    invalidResponseMessage: 'Invalid update-state response',
                    errorMessage: 'Agent state update failed',
                    versionMismatchMessage: 'Agent state version mismatch'
                })
            })
        })
    }

    private async drainLock(lock: AsyncLock, timeoutMs: number): Promise<boolean> {
        if (timeoutMs <= 0) {
            return false
        }

        return await new Promise<boolean>((resolve) => {
            let settled = false
            let timeout: ReturnType<typeof setTimeout> | null = null

            const finish = (value: boolean) => {
                if (settled) return
                settled = true
                if (timeout) {
                    clearTimeout(timeout)
                }
                resolve(value)
            }

            timeout = setTimeout(() => finish(false), timeoutMs)

            lock.inLock(async () => { })
                .then(() => finish(true))
                .catch(() => finish(false))
        })
    }

    private async waitForPromise(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
        if (timeoutMs <= 0) {
            return false
        }

        return await new Promise<boolean>((resolve) => {
            let settled = false
            const timeout = setTimeout(() => finish(false), timeoutMs)
            const finish = (value: boolean) => {
                if (settled) return
                settled = true
                clearTimeout(timeout)
                resolve(value)
            }

            promise.then(() => finish(true)).catch(() => finish(true))
        })
    }

    private async waitForConnected(timeoutMs: number): Promise<boolean> {
        if (this.socket.connected) {
            return true
        }
        if (timeoutMs <= 0) {
            return false
        }

        return await new Promise<boolean>((resolve) => {
            let settled = false
            const cleanup = () => {
                clearTimeout(timeout)
                this.off('connection-start', onConnect)
            }
            const finish = (value: boolean) => {
                if (settled) return
                settled = true
                cleanup()
                resolve(value)
            }
            const onConnect = () => finish(true)
            const timeout = setTimeout(() => finish(false), timeoutMs)

            this.on('connection-start', onConnect)

            if (!this.awaitingMaterializedConnection) {
                this.socket.connect()
            }

            if (this.socket.connected) {
                finish(true)
            }
        })
    }

    /**
     * tiann/hapi#913: wait until any pending `update-metadata` writes have
     * been acked by the hub (or the timeout elapses). `updateMetadata` is
     * fire-and-forget at the call site because it's invoked on the hot path
     * for every turn; this helper lets the few callers who actually need
     * durability — fresh ACP session-id pre-registration is the canonical
     * case — synchronously gate on persistence without changing every
     * caller's signature.
     *
     * Returns true when the lock drained, false when the timeout fired.
     */
    async flushMetadata(timeoutMs: number = 5_000): Promise<boolean> {
        if (this.state !== 'active') {
            return false
        }
        return await this.drainLock(this.metadataLock, timeoutMs)
    }

    async flush(options?: { timeoutMs?: number }): Promise<boolean> {
        const deadlineMs = Date.now() + (options?.timeoutMs ?? 5_000)
        const remainingMs = () => Math.max(0, deadlineMs - Date.now())

        const materializationTask = this.materializationTask
        if (materializationTask) {
            this.materializationDrainRequested = true
            this.materializationRetryAbortController?.abort()
            if (!await this.waitForPromise(materializationTask, remainingMs())) {
                return false
            }
        }

        if (this.state !== 'active') {
            return false
        }

        if (!this.socket.connected) {
            const connected = await this.waitForConnected(remainingMs())
            if (!connected) {
                return false
            }
        }

        if (!await this.drainLock(this.metadataLock, remainingMs())) {
            return false
        }
        if (!await this.drainLock(this.agentStateLock, remainingMs())) {
            return false
        }

        if (remainingMs() === 0) {
            return false
        }

        const pingTimeoutMs = remainingMs()
        if (pingTimeoutMs === 0) {
            return false
        }

        try {
            await this.socket.timeout(pingTimeoutMs).emitWithAck('ping')
            this.awaitingMaterializedConnection = false
            return true
        } catch {
            return false
        }
    }

    close(): void {
        if (this.state === 'closed') {
            return
        }
        this.observer.close()
        this.state = 'closed'
        this.wakeDetector.stop()
        this.clearReconnectSyncTimer()
        this.clearBackfillRetryTimer(true)
        this.materializationAbortController?.abort()
        this.materializationAbortController = null
        this.materializationRetryAbortController?.abort()
        this.materializationRetryAbortController = null
        this.awaitingMaterializedConnection = false
        this.pendingOutboundEvents.length = 0
        this.activeOutboundStreams.clear()
        this.pendingMessages.length = 0
        this.pendingHubPromptEchoes.length = 0
        this.pendingConsumedAcks.clear()
        this.clearAgentTerminalLocalBuffer()
        this.clearAgentTerminalPendingOutput()
        this.agentTerminalActive = false
        this.latestKeepAlive = null
        this.rpcHandlerManager.onSocketDisconnect()
        this.terminalManager.closeAll()
        this.hubEntryUnsubscribe?.()
        this.hubEntryUnsubscribe = null
        if (this.ownsHubEntryManager) {
            this.hubEntryManager.dispose()
        }
        this.socket.disconnect()
    }
}
