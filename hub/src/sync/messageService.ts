import {
    BERRY_SESSION_EXPORT_SCHEMA_VERSION,
    SESSION_EXPORT_MAX_BYTES,
    SESSION_EXPORT_MESSAGE_LIMIT,
    type BerrySessionExport,
    type BerrySessionExportResult
} from '@berry/protocol/sessionExport'
import type { AttachmentMetadata, DecryptedMessage, Metadata, Session } from '@berry/protocol/types'
import {
    isClaudeChatVisibleMessage,
    isRedundantGoalStatusEventContent,
    unwrapRoleWrappedRecordEnvelope
} from '@berry/protocol/messages'
import { AGENT_MESSAGE_PAYLOAD_TYPE, isObject, SESSION_TASK_MESSAGE_LOCAL_ID_PREFIX } from '@berry/protocol'
import type {
    MessageContextResponse,
    MessageDeliveryMode,
    MessagesResponse,
    QueuedStateResponse
} from '@berry/protocol/apiTypes'
import type { Server } from 'socket.io'
import { createHash, randomUUID } from 'node:crypto'
import type { Store, CancelQueuedMessageOptions, CancelQueuedMessageResult } from '../store'
import { EventPublisher } from './eventPublisher'
import { countConversationRows } from './conversationRows'
import { MESSAGES_PAGE_MAX } from '@berry/protocol/apiTypes'
import { extractInlineImagePreview, type InlineImagePreview } from './attachmentPreviews'
import { JOB_WAKE_MESSAGE_LOCAL_ID_PREFIX } from './sessionJobWake'
import { isNewerVersion } from './agentReleaseVersion'
import type { InputTranslationService } from './inputTranslation'

type StoredMessageForDelivery = ReturnType<Store['messages']['getMessages']>[number]
type MessagePosition = { at: number; seq: number }

/** What the CLI answered a cancel-queued-message request with (`MessageService.requestCliCancelAck`). */
export type CliCancelAckResult = 'removed' | 'in-flight' | 'indeterminate' | 'consumed' | 'not-found' | 'timeout'

/** How long a cancel waits for the CLI's answer unless the caller asks for more. */
export const CANCEL_PROBE_DEFAULT_MS = 2_000

/**
 * How far a short latest page is first widened when it holds less conversation
 * than the caller asked for (`minConversation`): far enough to reach the turn's
 * first words past a run of tool activity, short enough to stay a first-paint
 * request on a slow line. The widened page is kept only when it reaches the
 * conversation; otherwise the full page is answered as before. Never more than
 * `MESSAGES_PAGE_MAX`.
 */
export const FIRST_PAINT_WIDEN_LIMIT = Math.min(60, MESSAGES_PAGE_MAX)

/**
 * A device cancels a send while a request of it is on the wire, and may be gone by the time that
 * request lands here (the page was closed, reloaded, or put behind other apps): the cancel came
 * for a row that did not exist yet — or for one that a later attempt of the message will follow
 * once it is gone. The cancel is remembered for this long, and a message of that local id arriving
 * meanwhile is not taken in: it is one the user cancelled. In memory only: it is about requests on
 * the wire, not about history, and it is the same span for which the device remembers the cancel.
 */
export const CANCELLED_BEFORE_ARRIVAL_TTL_MS = 10 * 60_000
/** How many such cancels are kept in mind per session; the oldest give way. */
const CANCELLED_BEFORE_ARRIVAL_KEEP = 200
/** How often expired ones are swept out of every session, so that sessions which cancel no more let go of them. */
const CANCELLED_BEFORE_ARRIVAL_SWEEP_MS = CANCELLED_BEFORE_ARRIVAL_TTL_MS / 10

// Search jumps only need a compact render window around the hit. Keeping this
// bounded to 41 rows avoids transferring large historical attachments and
// tool payloads that are unrelated to the selected message; normal scrolling
// can request older pages when the user needs more context.
const MESSAGE_CONTEXT_BEFORE_LIMIT = 20
const MESSAGE_CONTEXT_AFTER_LIMIT = 20
const TOOL_CALL_TARGET_PREFIX = 'tool-call:'
/**
 * localId prefix for peer submissions (`berry-bot ping-peer` / MCP `ping_peer`).
 * Shared with the CLI sender.
 */
export const PEER_MESSAGE_LOCAL_ID_PREFIX = 'ping-peer-'

function messagePosition(message: StoredMessageForDelivery): MessagePosition {
    return {
        at: message.invokedAt ?? message.createdAt,
        seq: message.seq
    }
}

function comparePosition(a: MessagePosition, b: MessagePosition): number {
    return a.at !== b.at ? a.at - b.at : a.seq - b.seq
}

function contentContainsToolCallId(value: unknown, targetId: string, depth = 0): boolean {
    if (depth > 12) return false
    if (Array.isArray(value)) {
        return value.some((entry) => contentContainsToolCallId(entry, targetId, depth + 1))
    }
    if (!isObject(value)) return false

    if (value.type === 'tool-call' || value.type === 'tool_use') {
        const ids = [value.id, value.callId, value.toolCallId, value.toolUseId, value.tool_use_id]
        if (ids.some((id) => id === targetId)) return true
    }
    if (value.type === AGENT_MESSAGE_PAYLOAD_TYPE && isObject(value.data) && value.data.type === 'tool-call') {
        const ids = [value.data.id, value.data.callId, value.data.toolCallId]
        if (ids.some((id) => id === targetId)) return true
    }

    return Object.values(value).some((entry) => contentContainsToolCallId(entry, targetId, depth + 1))
}

function isWebVisibleStoredMessage(message: StoredMessageForDelivery): boolean {
    return !isRedundantGoalStatusEventContent(message.content)
}

function toDecryptedMessage(message: StoredMessageForDelivery): DecryptedMessage {
    return {
        id: message.id,
        seq: message.seq,
        ...(message.contentRevision ? { contentRevision: message.contentRevision } : {}),
        localId: message.localId,
        content: message.content,
        createdAt: message.createdAt,
        invokedAt: message.invokedAt,
        scheduledAt: message.scheduledAt,
        ...(message.deliveryState ? { deliveryState: message.deliveryState } : {}),
        ...(message.deliveryVerdict ? { deliveryVerdict: message.deliveryVerdict } : {}),
        ...(message.deliveryPending ? { deliveryPending: true as const } : {})
    }
}

/**
 * What a page request does with row fingerprints (the `withRowHashes`, `rowHashes`
 * and `ids` parameters of the messages query).
 */
export type MessagePageRowHashes =
    /** Label every message of the page with its fingerprint. */
    | { kind: 'label' }
    /**
     * The page's fingerprints only; no messages. `anyEpoch`: the list is
     * answered under the hub's current epoch even when `knownEpoch` is not it
     * (`page.epoch` says which). The list names every row of the newest page,
     * so a client that knows to read it this way can drop the rows it holds
     * inside the page's range that are no longer listed — the reason a stale
     * epoch is otherwise answered with the page itself.
     */
    | { kind: 'manifest'; knownEpoch: number; anyEpoch?: true }
    /** The page with only the given messages. */
    | { kind: 'ids'; knownEpoch: number; ids: string[] }

function toVisibleDecryptedMessages(
    messages: StoredMessageForDelivery[],
    withRowHash: boolean = false
): DecryptedMessage[] {
    return messages.filter(isWebVisibleStoredMessage).map((message) => (
        withRowHash && message.rowHash !== undefined
            ? { ...toDecryptedMessage(message), rowHash: message.rowHash }
            : toDecryptedMessage(message)
    ))
}

function jsonByteLength(value: unknown): number {
    const json = JSON.stringify(value)
    return json === undefined ? Number.MAX_SAFE_INTEGER : Buffer.byteLength(json, 'utf8')
}

function estimateSessionExportBytes(
    session: Session,
    exportedAt: number,
    messages: StoredMessageForDelivery[],
    scratchlist: BerrySessionExport['scratchlist']
): number {
    const prefix = JSON.stringify({
        schemaVersion: BERRY_SESSION_EXPORT_SCHEMA_VERSION,
        exportedAt,
        session
    })
    const suffix = JSON.stringify({ scratchlist })
    if (prefix === undefined || suffix === undefined) {
        return Number.MAX_SAFE_INTEGER
    }

    const messageBytes = messages.reduce(
        (total, message, index) => total + jsonByteLength(toDecryptedMessage(message)) + (index > 0 ? 1 : 0),
        0
    )
    return Buffer.byteLength(prefix.slice(0, -1), 'utf8')
        + Buffer.byteLength(',"messages":[', 'utf8')
        + messageBytes
        + Buffer.byteLength(`],${suffix.slice(1)}`, 'utf8')
}

function isQueuedUserMessage(message: StoredMessageForDelivery): boolean {
    const record = unwrapRoleWrappedRecordEnvelope(message.content)
    return record?.role === 'user' && message.invokedAt === null
}

function isExportVisibleStoredMessage(message: StoredMessageForDelivery): boolean {
    if (!isWebVisibleStoredMessage(message) || isQueuedUserMessage(message)) {
        return false
    }

    const record = unwrapRoleWrappedRecordEnvelope(message.content)
    if (record?.role !== 'agent') {
        return true
    }

    if (!isObject(record.content) || record.content.type !== 'output') {
        return true
    }

    const data = isObject(record.content.data) ? record.content.data : null
    if (!data) {
        return true
    }

    if (Boolean(data.isMeta) || Boolean(data.isCompactSummary)) {
        return false
    }

    return isClaudeChatVisibleMessage({ type: data.type, subtype: data.subtype })
}

function getNormalizedDeliveryMode(
    metadata: unknown,
    requestedDeliveryMode: MessageDeliveryMode | undefined,
    scheduledAt: number | null | undefined
): MessageDeliveryMode {
    if (requestedDeliveryMode !== 'steer' || scheduledAt != null) {
        return 'queue'
    }

    return isObject(metadata) && metadata.flavor === 'pi' ? 'steer' : 'queue'
}

/**
 * Native steer is scoped to the Pi turn active at the initial live emit. Once
 * a durable row is delivered through reconnect, backfill, a clear gate, or a
 * scheduled scan, that turn identity is no longer provable. Preserve stored
 * provenance for Web diagnostics, but make deferred CLI delivery an ordinary
 * queue item so it cannot steer a later generation.
 */
export type RetryIndeterminateMessageResult =
    | { status: 'retried'; localId: string }
    | { status: 'already-queued'; localId: string | null }
    | { status: 'retry-unavailable'; localId: string }
    | { status: 'invoked'; message: DecryptedMessage }
    | { status: 'not-found' }

/**
 * Explicit "send now" outcome for a queued row. 'delivered' means the CLI
 * force-accepted the row; invocation is stamped later through the normal
 * messages-consumed ack. Every non-invoked outcome leaves the row queued
 * and unchanged.
 */
export type DeliverQueuedMessageNowResult =
    | { status: 'delivered'; localId: string }
    | { status: 'busy'; localId: string }
    | { status: 'unavailable'; localId: string }
    | { status: 'scheduled'; localId: string }
    | { status: 'invoked'; message: DecryptedMessage }
    | { status: 'not-found' }

/**
 * What came of a prompt handed to `MessageService.sendMessage`.
 *
 * `cancelledBeforeArrival`: the message was one the user cancelled while it was on its way, and was not
 * taken in.
 *
 * `alreadyInvoked`: the message repeats a row of that local id that the agent took already. Nothing
 * was queued or delivered for it, and no turn is to be started on its account.
 */
export type MessageServiceSendResult = {
    actualSessionId: string
    createdAt: number
    cancelledBeforeArrival?: true
    alreadyInvoked?: true
}

function contentForDeferredDelivery(content: unknown): unknown {
    if (!isObject(content) || content.role !== 'user' || !isObject(content.meta)) {
        return content
    }
    // Replay paths (replayImmediateQueuedMessages, releaseDeliverableQueuedMessages)
    // also surface stragglers that never had delivery metadata, e.g. legacy rows
    // written before meta became mandatory (aliveEvents "queued-before-attach").
    if (!Object.keys(content.meta).length) return content
    if (content.meta.deliveryMode !== 'steer') return content
    return {
        ...content,
        meta: {
            ...content.meta,
            deliveryMode: 'queue' as const
        }
    }
}

export class MessageService {
    /** One scheduled-matured SSE per localId per hub process (cleared on cancel/consume paths here). */
    private readonly scheduledMatureNotifiedLocalIds = new Set<string>()
    private readonly activeIndeterminateRetries = new Set<string>()
    private readonly activeDeliverNow = new Set<string>()
    /** (session:localId) keys with a cancel probe in flight; deliver-now, replay, backfill, and re-sends defer on them. */
    private readonly activeCancels = new Set<string>()
    /** Ack budget for the forced retry emit: must cover the CLI's preparation reuse gate. */
    private static readonly FORCED_RETRY_ACK_TIMEOUT_MS = 5000
    /** In-flight deliver-now promises, keyed by (session:localId); a racing cancel awaits them. */
    private readonly inFlightDeliverNow = new Map<string, Promise<unknown>>()
    /**
     * Rows the agent proved it never received (`absent`) that the hub hands over again on its own: attempts and when the
     * next try is due. Bounded — after the budget the row is left to the person, as before.
     */
    private readonly autoRedeliveries = new Map<string, { attempts: number; nextAt: number }>()
    /** How often an `absent` row may be handed over again without a person asking. */
    private static readonly AUTO_REDELIVERY_MAX_ATTEMPTS = 3
    /** Wait before each automatic re-hand-over (the last repeats). */
    private static readonly AUTO_REDELIVERY_DELAYS_MS = [10_000, 30_000, 120_000]
    /** By session, the local ids whose cancel is remembered, with when each stops counting. */
    private readonly cancelledBeforeArrival = new Map<string, Map<string, number>>()
    /** When expired ones were last swept out of every session. */
    private cancelledBeforeArrivalSweptAt = 0
    /**
     * Per-session send chain used while input translation is on, so a slow
     * translation cannot let a later prompt overtake an earlier one.
     */
    private readonly translationSendChains = new Map<string, Promise<unknown>>()

    constructor(
        private readonly store: Store,
        private readonly io: Server,
        private readonly publisher: EventPublisher,
        private readonly onSessionActivity?: (sessionId: string, updatedAt: number) => void,
        private readonly inputTranslation?: InputTranslationService,
        /** Hub-wide `translateInputByDefault`, used when a session has no explicit choice. */
        private readonly readTranslateInputDefault?: () => Promise<boolean>,
        private readonly taskDeliveryHeld?: (sessionId: string, localId: string) => boolean,
        private readonly logCancelProbe: (event: string, detail: Record<string, unknown>) => void = console.info,
        /**
         * Which waiting rows were handed to a session's process, and on which socket: a first hand-over, a replay, or a
         * scheduled message come due. The engine keeps that record: it is what separates "still waiting" from "handed
         * over and refused" when the process answers `unknown` (2026-12-22 — see `SyncEngine.verifyDelivery`).
         */
        private readonly noteQueuedHandedOver?: (sessionId: string, localIds: string[], socketId: string | undefined) => void
    ) {
    }

    private forgetScheduledMatureNotified(localIds: Iterable<string>): void {
        for (const localId of localIds) {
            this.scheduledMatureNotifiedLocalIds.delete(localId)
        }
    }

    /** True while a deliver-now or cancel probe owns (sessionId, localId) and normal replay must defer. */
    private isDeliverySuppressed(sessionId: string, localId: string | null): boolean {
        if (typeof localId !== 'string') return false
        const key = `${sessionId}:${localId}`
        return this.activeDeliverNow.has(key) || this.activeCancels.has(key) || !!this.taskDeliveryHeld?.(sessionId, localId)
    }

    private recordConsumedAcknowledgement(
        sessionId: string,
        localId: string,
        resolvedId: string
    ): CancelQueuedMessageResult {
        // The localId can be reused after a pause/restart. A late probe must
        // never mark a replacement row consumed or report a fictitious cancel.
        const { settled, changed } = this.store.runInTransaction(() => {
            const current = this.store.messages.lookupQueuedMessage(sessionId, resolvedId)
            if (current.status === 'invoked' || current.status === 'absent'
                || current.resolvedId !== resolvedId || current.localId !== localId) return { settled: current, changed: false }
            this.store.messages.markMessagesInvoked(sessionId, [localId], Date.now())
            return { settled: this.store.messages.lookupQueuedMessage(sessionId, resolvedId), changed: true }
        })
        if (settled.status !== 'invoked') return { status: 'busy', localId }
        if (changed) this.publisher.emit({ type: 'messages-consumed', sessionId, localIds: [localId], invokedAt: settled.message.invokedAt! })
        return settled
    }

    /**
     * A cancel stood for a message of this local id. It is remembered, so that a request of that
     * local id still on its way is not taken in when it lands: the one cancelled on the wire, whose
     * row did not exist yet, or a later attempt of the message, sent before the cancel.
     */
    private rememberCancelledBeforeArrival(sessionId: string, localId: string): void {
        // Not for a prompt the hub sends in its own name (a peer ping, a job's wake, a session task's
        // prompt): one of those is sent again under the same id — a task's, once it is resumed after
        // a pause took its waiting prompt back — and no device cancels it in flight.
        if (localId.startsWith(PEER_MESSAGE_LOCAL_ID_PREFIX) || localId.startsWith(JOB_WAKE_MESSAGE_LOCAL_ID_PREFIX)
            || localId.startsWith(SESSION_TASK_MESSAGE_LOCAL_ID_PREFIX)) return
        let cancels = this.cancelledBeforeArrival.get(sessionId)
        if (!cancels) {
            cancels = new Map()
            this.cancelledBeforeArrival.set(sessionId, cancels)
        }
        const now = Date.now()
        for (const [id, until] of cancels) {
            if (until <= now) cancels.delete(id)
        }
        // One recorded again — the same cancel, put by the removal of its row and once more by its
        // caller — only makes room for itself: it is brought to the front, and no other goes for it.
        cancels.delete(localId)
        while (cancels.size >= CANCELLED_BEFORE_ARRIVAL_KEEP) {
            const oldest = cancels.keys().next().value
            if (oldest === undefined) break
            cancels.delete(oldest)
        }
        cancels.set(localId, now + CANCELLED_BEFORE_ARRIVAL_TTL_MS)
        // A session that cancels no more would keep its expired ones until the hub restarted: now and
        // then they are swept out of every session, and the maps left empty go with them.
        if (now - this.cancelledBeforeArrivalSweptAt >= CANCELLED_BEFORE_ARRIVAL_SWEEP_MS) {
            this.cancelledBeforeArrivalSweptAt = now
            for (const [id, records] of this.cancelledBeforeArrival) {
                for (const [recorded, until] of records) {
                    if (until <= now) records.delete(recorded)
                }
                if (records.size === 0) this.cancelledBeforeArrival.delete(id)
            }
        }
    }

    /** Whether a message with this local id had a cancel that stood shortly before it arrived here. Reads only. */
    /** Whether a message with this local id was cancelled shortly before it arrived here. Reads only. */
    wasCancelledBeforeArrival(sessionId: string, localId: string): boolean {
        const cancels = this.cancelledBeforeArrival.get(sessionId)
        if (!cancels) return false
        const until = cancels.get(localId)
        if (until === undefined) return false
        if (until <= Date.now()) {
            cancels.delete(localId)
            return false
        }
        return true
    }

    /**
     * Whether a cancel of a message with this local id stood shortly before a request of it arrived:
     * for the session the request is addressed to, or for the one it is stored in when that is another.
     * A clear of an OpenCode session sends its messages on to a replacement, where the row may have
     * been cancelled while a request of the message was still on its way. (An aborted clear gives the
     * messages back, and `carryCancelsBack` its cancels with them.)
     */
    private cancelledBeforeArrivalOf(sessionId: string, localId: string): boolean {
        if (this.wasCancelledBeforeArrival(sessionId, localId)) return true
        const storedIn = this.store.messageTargetSessionId(sessionId)
        return storedIn !== sessionId && this.wasCancelledBeforeArrival(storedIn, localId)
    }

    /**
     * A clear of `from` was aborted, and the messages it had taken went back to `to`: a cancel that stood
     * there stands here too, for as long as it would have there — and no shorter for one kept here already:
     * of two cancels of the same message, the one that lasts longer stands. It stays there as well — a
     * request of the message may still be addressed to either — and is not one for a prompt the hub sends
     * in its own name, none of which is ever remembered.
     */
    carryCancelsBack(from: string, to: string): void {
        // The replacement is named by the session's own metadata, which is not to be trusted for where
        // anything may come from: what was cancelled in another namespace is not this session's to know.
        if (this.store.inAnotherNamespaceThan(to, from)) return
        const records = this.cancelledBeforeArrival.get(from)
        if (!records) return
        const now = Date.now()
        let cancels = this.cancelledBeforeArrival.get(to)
        if (!cancels) this.cancelledBeforeArrival.set(to, (cancels = new Map()))
        for (const [localId, until] of records) {
            const kept = cancels.get(localId)
            // Not one that is past, nor one that shortens, nor one already kept for as long.
            if (until <= now || (kept !== undefined && until <= kept)) continue
            cancels.set(localId, until)
        }
        // At most as many as a session keeps, and in the order they run out: the one that stops counting
        // first is the first to go when the limit is reached — by one order for what came from both, not
        // by when each happened to be put here. (Two full sets would otherwise stay as four hundred, and
        // the ones carried back line up behind newer ones whatever time they have left.)
        const merged = [...cancels].sort((one, other) => one[1] - other[1])
        cancels.clear()
        for (const [localId, until] of merged.slice(Math.max(0, merged.length - CANCELLED_BEFORE_ARRIVAL_KEEP))) cancels.set(localId, until)
        if (cancels.size === 0) this.cancelledBeforeArrival.delete(to)
    }

    getMessages(sessionId: string, limit: number = 200): DecryptedMessage[] {
        const stored = this.store.messages.getMessages(sessionId, limit)
        return toVisibleDecryptedMessages(stored)
    }

    /**
     * Inline image preview of one stored attachment — what the page projection
     * (stripLargeInlineImagePreviews) left out, fetched by the web on demand.
     */
    getMessageAttachmentPreview(
        sessionId: string,
        messageId: string,
        attachmentId: string
    ): InlineImagePreview | null {
        const row = this.store.messages.getMessageById(sessionId, messageId)
        if (!row) return null
        const [message] = toVisibleDecryptedMessages([row])
        return extractInlineImagePreview(message, attachmentId)
    }

    getMessageContext(sessionId: string, messageId: string): MessageContextResponse | null {
        const toolCallTarget = messageId.startsWith(TOOL_CALL_TARGET_PREFIX)
            ? messageId.slice(TOOL_CALL_TARGET_PREFIX.length).trim()
            : null
        const directTarget = this.store.messages.getMessageById(sessionId, messageId)
        const target = directTarget ?? (toolCallTarget
            ? this.store.messages.findNewestMessage(sessionId, message => {
                const record = unwrapRoleWrappedRecordEnvelope(message.content)
                return !!record && contentContainsToolCallId(record.content, toolCallTarget)
            })
            : null)
        if (!target) {
            return null
        }
        const targetMessageId = target.id

        const targetPosition = messagePosition(target)
        const before = this.store.messages.getMessagesByPosition(
            sessionId,
            MESSAGE_CONTEXT_BEFORE_LIMIT,
            targetPosition
        )
        const snapshotHead = this.store.messages.getNewestMessagePosition(sessionId)
        const after = this.store.messages.getMessagesAfterPosition(
            sessionId,
            MESSAGE_CONTEXT_AFTER_LIMIT,
            targetPosition,
            snapshotHead ?? undefined
        )
        // Keep pending local prompts visible when a cold client opens a
        // historical result. They are intentionally out-of-band: pending
        // rows must not change the bounded context's pagination cursor.
        const queued = this.store.messages.getUninvokedLocalMessages(sessionId)
        const contextRows = [...new Map(
            [...before, target, ...after, ...queued].map((message) => [message.id, message])
        ).values()].sort((a, b) => comparePosition(messagePosition(a), messagePosition(b)))
        const oldest = before[0] ?? target
        const oldestPosition = messagePosition(oldest)

        return {
            messages: toVisibleDecryptedMessages(contextRows),
            targetMessageId,
            page: {
                epoch: this.store.messages.getMessageEpoch(sessionId),
                nextBeforeSeq: oldestPosition.seq,
                nextBeforeAt: oldestPosition.at,
                snapshotHeadSeq: snapshotHead?.seq ?? null,
                snapshotHeadAt: snapshotHead?.at ?? null,
                hasMore: this.store.messages.getMessagesByPosition(sessionId, 1, oldestPosition).length > 0
            }
        }
    }

    getQueuedState(sessionId: string, localIds: string[]): QueuedStateResponse {
        const states = this.store.messages.getLocalMessageStates(sessionId, localIds)
        // A clear of an OpenCode session sends its messages on to a replacement: a row of one asked about
        // that is there is this session's to report — taken there, it was taken.
        const storedIn = this.store.messageTargetSessionId(sessionId)
        if (storedIn !== sessionId) {
            const here = new Set(states.map((state) => state.localId))
            states.push(...this.store.messages.getLocalMessageStates(storedIn, localIds.filter((localId) => !here.has(localId))))
        }
        const dispatchingLocalIds = states.filter(state => state.invokedAt === null && state.deliveryState === 'dispatching').map(state => state.localId)
        // Of those asked about, the ones whose cancel is remembered here and that have no row — remembered
        // for this session, or for the one a clear of it sends its messages on to.
        const cancelledBeforeArrivalLocalIds = localIds.filter((localId) =>
            !states.some((state) => state.localId === localId) && this.cancelledBeforeArrivalOf(sessionId, localId))
        return {
            ...(dispatchingLocalIds.length ? { dispatchingLocalIds } : {}),
            ...(cancelledBeforeArrivalLocalIds.length ? { cancelledBeforeArrivalLocalIds } : {}),
            queuedLocalIds: states
                .filter((state) => state.invokedAt === null
                    && state.deliveryState !== 'indeterminate'
                    && state.deliveryState !== 'unverified'
                    && state.deliveryState !== 'absent'
                    && state.deliveryState !== 'lost'
                    && state.deliveryState !== 'dispatching')
                .map((state) => state.localId),
            indeterminateLocalIds: states
                .filter((state) => state.invokedAt === null && (
                    state.deliveryState === 'indeterminate'
                    || state.deliveryState === 'unverified'
                    || state.deliveryState === 'absent'
                    || state.deliveryState === 'dispatching'
                ))
                .map((state) => state.localId),
            invokedLocalMessages: states.flatMap((state) => state.invokedAt === null
                ? []
                : [{ localId: state.localId, invokedAt: state.invokedAt }])
        }
    }

    getSessionExport(
        sessionId: string,
        session: Session,
        options: { force?: boolean } = {}
    ): BerrySessionExportResult {
        const storedMessages = this.store.messages.getAllMessages(sessionId)
            .filter(isExportVisibleStoredMessage)
            .sort((a, b) => {
                const aAt = a.invokedAt ?? a.createdAt
                const bAt = b.invokedAt ?? b.createdAt
                return aAt !== bAt ? aAt - bAt : a.seq - b.seq
            })

        // Chronological ASC for archive readability (store list is DESC).
        const scratchlist = this.store.scratchlist.list(sessionId)
            .slice()
            .sort((a, b) => {
                if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt
                return a.entryId < b.entryId ? -1 : a.entryId > b.entryId ? 1 : 0
            })
            .map((row) => ({
                entryId: row.entryId,
                text: row.text,
                createdAt: row.createdAt,
                updatedAt: row.updatedAt,
                attachments: row.attachments
            }))

        const exportedAt = Date.now()
        const estimatedBytes = estimateSessionExportBytes(session, exportedAt, storedMessages, scratchlist)
        if (estimatedBytes > SESSION_EXPORT_MAX_BYTES) {
            return {
                type: 'too-large',
                count: storedMessages.length,
                estimatedBytes,
                maxBytes: SESSION_EXPORT_MAX_BYTES
            }
        }

        if (!options.force && storedMessages.length > SESSION_EXPORT_MESSAGE_LIMIT) {
            return {
                type: 'warning',
                count: storedMessages.length,
                limit: SESSION_EXPORT_MESSAGE_LIMIT,
                estimatedBytes
            }
        }

        return {
            type: 'success',
            payload: {
                schemaVersion: BERRY_SESSION_EXPORT_SCHEMA_VERSION,
                exportedAt,
                session,
                messages: storedMessages.map(toDecryptedMessage),
                scratchlist
            }
        }
    }

    getMessagesPage(
        sessionId: string,
        options: {
            limit: number
            before?: MessagePosition | null
            after?: MessagePosition | null
            until?: MessagePosition | null
            epoch?: number | null
            minConversation?: number
            rowHashes?: MessagePageRowHashes
        }
    ): MessagesResponse {
        const epoch = this.store.messages.getMessageEpoch(sessionId)
        const requested = options.rowHashes
        // Manifests and id lists describe the newest page only; a label rides
        // along on every shape. A reset verdict replaces the caller's rows
        // wholesale, so its rows are the caller's from then on and get labelled.
        const label = requested?.kind === 'label' ? requested : undefined
        if (options.after) {
            if (options.epoch !== undefined && options.epoch !== null && options.epoch !== epoch) {
                return this.getLatestOrBeforeMessagesPage(sessionId, options.limit, null, epoch, true, label)
            }
            return this.getAfterMessagesPage(
                sessionId,
                options.limit,
                options.after,
                options.until ?? null,
                epoch,
                label !== undefined
            )
        }
        const before = options.before ?? null
        const pageRowHashes = before === null ? requested : label
        const page = this.getLatestOrBeforeMessagesPage(sessionId, options.limit, before, epoch, false, pageRowHashes)
        if (
            options.minConversation !== undefined
            && before === null
            && !page.page.reset
            && page.page.hasMore
            && options.limit < MESSAGES_PAGE_MAX
            && countConversationRows(page.messages) < options.minConversation
        ) {
            // The newest rows are pure tool activity, which the web folds into
            // one collapsed card: answer with a wider page so the client does
            // not need a second, serial request for the context before first
            // paint. A request past the first-paint limit is widened to the
            // full page, as it always was.
            const fullPage = () => this.getLatestOrBeforeMessagesPage(sessionId, MESSAGES_PAGE_MAX, null, epoch, false, label)
            if (options.limit >= FIRST_PAINT_WIDEN_LIMIT) return fullPage()
            const widened = this.getLatestOrBeforeMessagesPage(sessionId, FIRST_PAINT_WIDEN_LIMIT, null, epoch, false, label)
            if (countConversationRows(widened.messages) >= options.minConversation || !widened.page.hasMore || widened.page.reset) {
                // The conversation is within reach: on a slow line 60 rows are a third of the download.
                return widened
            }
            // The turn ran on past FIRST_PAINT_WIDEN_LIMIT rows of tool activity. A page that stopped
            // here would hold no conversation, and the client would come back for the words before it,
            // one more round trip after one it cannot paint from (measured: first row 1.9 s against
            // 0.7 s). Answer with the full page instead.
            return fullPage()
        }
        return page
    }

    /** Never report a partial background scan as an authoritative range. */
    getBackgroundTail(sessionId: string, limit: number): MessagesResponse | 'deferred' {
        const epoch = this.store.messages.getMessageEpoch(sessionId)
        const queued = this.store.messages.getUninvokedLocalMessages(sessionId, { withRowHash: true, limit: limit + 1 })
        if (queued.length > limit) return 'deferred'
        return this.getLatestOrBeforeMessagesPage(sessionId, limit, null, epoch, false, { kind: 'label' }, queued)
    }

    private getLatestOrBeforeMessagesPage(
        sessionId: string, limit: number, requestedBefore: MessagePosition | null, epoch: number,
        reset: boolean, rowHashes?: MessagePageRowHashes
    ): MessagesResponse
    private getLatestOrBeforeMessagesPage(
        sessionId: string, limit: number, requestedBefore: null, epoch: number,
        reset: false, rowHashes: MessagePageRowHashes, backgroundQueue: StoredMessageForDelivery[]
    ): MessagesResponse | 'deferred'
    private getLatestOrBeforeMessagesPage(
        sessionId: string,
        limit: number,
        requestedBefore: MessagePosition | null,
        epoch: number,
        reset: boolean,
        rowHashes?: MessagePageRowHashes,
        backgroundQueue?: StoredMessageForDelivery[]
    ): MessagesResponse | 'deferred' {
        const direction = requestedBefore ? 'before' as const : 'latest' as const
        const withRowHash = rowHashes !== undefined
        const snapshotHead = this.store.messages.getNewestMessagePosition(sessionId)
        let before = requestedBefore ?? undefined
        let pageRows = this.store.messages.getMessagesByPosition(sessionId, limit, requestedBefore ?? undefined, { withRowHash })

        // Latest-page request (no cursor): also include uninvoked local user messages
        // out-of-band, so refresh / secondary clients can still see queued rows even
        // when their position key (createdAt) places them outside the latest page.
        // The cursor stays anchored to pageRows so out-of-band rows don't affect
        // pagination of older pages.
        let queuedRows = requestedBefore === null
            ? backgroundQueue ?? this.store.messages.getUninvokedLocalMessages(sessionId, { withRowHash })
            : []

        let byId = new Map<string, typeof pageRows[number]>()
        for (const row of pageRows) byId.set(row.id, row)
        for (const row of queuedRows) byId.set(row.id, row)

        let stored = [...byId.values()].sort((a, b) => {
            const at = (a.invokedAt ?? a.createdAt) - (b.invokedAt ?? b.createdAt)
            return at !== 0 ? at : a.seq - b.seq
        })

        let messages = toVisibleDecryptedMessages(stored, withRowHash)

        // The cursor is the oldest row in the actual position-ordered page (pageRows[0]).
        // Out-of-band queued rows are not part of the cursor — they are pinned to
        // every latest-page response.
        let oldest = pageRows[0] ?? null
        let oldestSeq: number | null = oldest?.seq ?? null
        let oldestPositionAt: number | null = oldest
            ? oldest.invokedAt ?? oldest.createdAt
            : null

        let hasMore = oldestSeq !== null && oldestPositionAt !== null
            && this.store.messages.getMessagesByPosition(
                sessionId,
                1,
                { at: oldestPositionAt, seq: oldestSeq }
            ).length > 0

        while (messages.length === 0 && hasMore && oldestSeq !== null && oldestPositionAt !== null) {
            if (backgroundQueue) return 'deferred' // no unbounded hidden-page walking in a batch
            before = { at: oldestPositionAt, seq: oldestSeq }
            pageRows = this.store.messages.getMessagesByPosition(sessionId, limit, before, { withRowHash })
            queuedRows = []

            byId = new Map<string, typeof pageRows[number]>()
            for (const row of pageRows) byId.set(row.id, row)
            for (const row of queuedRows) byId.set(row.id, row)

            stored = [...byId.values()].sort((a, b) => {
                const at = (a.invokedAt ?? a.createdAt) - (b.invokedAt ?? b.createdAt)
                return at !== 0 ? at : a.seq - b.seq
            })
            messages = toVisibleDecryptedMessages(stored, withRowHash)

            oldest = pageRows[0] ?? null
            oldestSeq = oldest?.seq ?? null
            oldestPositionAt = oldest
                ? oldest.invokedAt ?? oldest.createdAt
                : null
            hasMore = oldestSeq !== null && oldestPositionAt !== null
                && this.store.messages.getMessagesByPosition(
                    sessionId,
                    1,
                    { at: oldestPositionAt, seq: oldestSeq }
                ).length > 0
        }

        // Everything above — the cursor, hasMore, the snapshot head — describes
        // the whole page and stays as it is. Only what is served narrows, so a
        // client that upserts by id ends up with exactly what the whole page
        // would have left it with.
        let served = messages
        let manifest: MessagesResponse['page']['rowHashes']
        if (rowHashes) {
            // The caller's fingerprints belong to an earlier epoch: rows may
            // have been removed or reordered since, and patching its copy by
            // id would leave deleted rows standing. It gets the whole page.
            const stale = 'knownEpoch' in rowHashes && rowHashes.knownEpoch !== epoch
            if (rowHashes.kind === 'manifest' && (!stale || rowHashes.anyEpoch === true)) {
                // A manifest that asked for any epoch is answered with the list
                // under the current one even when stale: the list names every
                // row of the page, so a client that asked this way can drop
                // what the page no longer holds instead of patching by id.
                // Everything else about the page — cursor, hasMore, snapshot
                // head — is the whole page's, as for any manifest.
                served = []
                manifest = messages.map((message) => ({ id: message.id, hash: message.rowHash ?? '' }))
            } else if (rowHashes.kind === 'ids' && !stale) {
                const wanted = new Set(rowHashes.ids)
                served = messages.filter((message) => wanted.has(message.id))
            }
        }

        return {
            messages: served,
            page: {
                ...(direction === 'latest' ? { readThroughRevision: this.store.sessions.getSession(sessionId)?.contentRevision ?? 0 } : {}),
                direction,
                limit,
                epoch,
                reset,
                nextBeforeSeq: oldestSeq,
                nextBeforeAt: oldestPositionAt,
                nextAfterSeq: null,
                nextAfterAt: null,
                snapshotHeadSeq: snapshotHead?.seq ?? null,
                snapshotHeadAt: snapshotHead?.at ?? null,
                hasMore,
                ...(manifest ? { rowHashes: manifest } : {})
            }
        }
    }

    private getAfterMessagesPage(
        sessionId: string,
        limit: number,
        after: MessagePosition,
        requestedUntil: MessagePosition | null,
        epoch: number,
        withRowHash: boolean = false
    ): MessagesResponse {
        const currentHead = this.store.messages.getNewestMessagePosition(sessionId)
        const snapshotHead = currentHead && requestedUntil
            ? (comparePosition(requestedUntil, currentHead) <= 0 ? requestedUntil : currentHead)
            : requestedUntil ?? currentHead

        const atCurrentHead = !currentHead || (snapshotHead !== null && comparePosition(snapshotHead, currentHead) === 0)
        const readThroughRevision = atCurrentHead ? this.store.sessions.getSession(sessionId)?.contentRevision ?? 0 : undefined
        if (!snapshotHead || comparePosition(snapshotHead, after) <= 0) {
            return {
                messages: [],
                page: {
                    readThroughRevision,
                    direction: 'after',
                    limit,
                    epoch,
                    reset: false,
                    nextBeforeSeq: null,
                    nextBeforeAt: null,
                    nextAfterSeq: after.seq,
                    nextAfterAt: after.at,
                    snapshotHeadSeq: snapshotHead?.seq ?? null,
                    snapshotHeadAt: snapshotHead?.at ?? null,
                    hasMore: false
                }
            }
        }

        const pageRows = this.store.messages.getMessagesAfterPosition(
            sessionId,
            limit,
            after,
            snapshotHead,
            { withRowHash }
        )
        const last = pageRows[pageRows.length - 1] ?? null
        const nextAfter = last ? messagePosition(last) : snapshotHead
        const hasMore = last !== null && comparePosition(nextAfter, snapshotHead) < 0

        return {
            messages: toVisibleDecryptedMessages(pageRows, withRowHash),
            page: {
                ...(!hasMore && readThroughRevision !== undefined ? { readThroughRevision } : {}),
                direction: 'after',
                limit,
                epoch,
                reset: false,
                nextBeforeSeq: null,
                nextBeforeAt: null,
                nextAfterSeq: nextAfter.seq,
                nextAfterAt: nextAfter.at,
                snapshotHeadSeq: snapshotHead.seq,
                snapshotHeadAt: snapshotHead.at,
                hasMore
            }
        }
    }

    /** CLI reconnect backfill — excludes future-scheduled rows so the runner does
     *  not consume them ahead of their scheduled_at.  See messages.ts:getDeliverableMessagesAfter. */
    getDeliverableMessagesAfter(sessionId: string, options: { afterSeq: number; limit: number; now: number }): DecryptedMessage[] {
        const stored = this.store.messages.getDeliverableMessagesAfter(
            sessionId,
            options.afterSeq,
            options.now,
            options.limit
        ).filter((message) => !this.isDeliverySuppressed(sessionId, message.localId))
        // Rows reserved by an in-flight deliver-now or cancel probe are excluded:
        // a reconnect backfill must not hand the runner a copy that is being
        // force-delivered or cancelled.
        return stored.map((message) => ({
            id: message.id,
            seq: message.seq,
            localId: message.localId,
            content: contentForDeferredDelivery(message.content),
            createdAt: message.createdAt,
            invokedAt: message.invokedAt,
            scheduledAt: message.scheduledAt,
            ...(message.deliveryState ? { deliveryState: message.deliveryState } : {}),
            ...(message.deliveryPending ? { deliveryPending: true as const } : {})
        }))
    }

    /**
     * Cancel a queued message, by its id or by its local id.
     *
     * `automatic`: the request is the page's own and not the user's hand — its reconciler's, or one
     * sent as the page leaves. A row the hub holds as indeterminate, because the CLI could not say
     * whether it had shifted the item, is resolved by the user's own tap (#1839); a request of the
     * page's own leaves it, unless the CLI now says it removed the item or that the agent consumed
     * it. So a cancel nothing confirms is not reported as final.
     *
     * A cancel coordinates with deliver-now on the same (session, localId): the two paths race on the
     * CLI probe and the row. While a forced delivery is in flight the cancel waits for it, bounded,
     * so that it is answered against the row's final state; one still in flight past the cap makes
     * the cancel answer busy rather than race it. The row is deleted only once the CLI confirms it
     * dropped its copy (`probeTimeoutMs` says how long the hub waits for that answer), or when there
     * is no CLI socket in the room to ask — the latter result carries `unconfirmed: true`.
     */
    async cancelQueuedMessage(
        sessionId: string,
        messageId: string,
        options: CancelQueuedMessageOptions & { automatic?: true } = {}
    ): Promise<CancelQueuedMessageResult> {
        // Looked up before anything is awaited, so that a cancel for a row that is not here is
        // remembered in the same step in which the row is found missing: a request of that message
        // may be landing right behind it.
        const lookup = this.store.messages.lookupQueuedMessage(sessionId, messageId)
        if (lookup.status === 'absent') {
            // A clear of an OpenCode session sends its messages on to a replacement, and the page of the
            // old session knows a message by its id only: the row may be there. It is cancelled where it is.
            const storedIn = this.store.messageTargetSessionId(sessionId)
            if (storedIn !== sessionId && this.store.messages.lookupQueuedMessage(storedIn, messageId).status !== 'absent') {
                const there = await this.cancelQueuedMessageOfRow(storedIn, messageId, options.automatic === true, options)
                if (there.status === 'cancelled') this.rememberCancelledBeforeArrival(storedIn, there.localId ?? messageId)
                return there
            }
            this.rememberCancelledBeforeArrival(sessionId, messageId)
            return { status: 'cancelled', localId: null }
        }
        const coordinationLocalId = 'localId' in lookup ? (lookup.localId ?? null) : null
        const coordinationCancellable = ['queued', 'dispatching', 'indeterminate'].includes(lookup.status)
        let result: CancelQueuedMessageResult
        if (coordinationLocalId && coordinationCancellable) {
            const key = `${sessionId}:${coordinationLocalId}`
            const inFlight = this.inFlightDeliverNow.get(key)
            if (inFlight !== undefined) {
                // A deliver-now owns the row right now. Wait for it (bounded)
                // so this cancel resolves against the FINAL row state and the
                // caller — e.g. an Edit that cancels before resending — gets
                // the real outcome instead of a deferral it must retry.
                await Promise.race([
                    inFlight,
                    new Promise<void>(resolve => {
                        const t = setTimeout(resolve, CANCEL_PROBE_DEFAULT_MS + MessageService.FORCED_RETRY_ACK_TIMEOUT_MS + 1_500)
                        t.unref?.()
                    })
                ]).catch(() => {})
            }
            if (this.activeDeliverNow.has(key)) {
                // Still in flight past the cap: refuse rather than race it.
                return { status: 'busy', localId: coordinationLocalId }
            }
            this.activeCancels.add(key)
            try {
                result = await this.cancelQueuedMessageOfRow(sessionId, messageId, options.automatic === true, options)
            } finally {
                this.activeCancels.delete(key)
            }
        } else {
            result = await this.cancelQueuedMessageOfRow(sessionId, messageId, options.automatic === true, options)
        }
        // A cancel that stood counts for the message, whatever became of its row: a request of the
        // same local id that is still on its way is not taken in when it lands. That is the request
        // cancelled on the wire, whose row did not exist yet — and a later attempt of the message,
        // such as a retry sent before the cancel, which would otherwise be stored as a new row.
        if (result.status === 'cancelled') this.rememberCancelledBeforeArrival(sessionId, result.localId ?? messageId)
        return result
    }

    /**
     * The session a clear of an OpenCode session moved a row on to, if it is there: its uninvoked
     * messages go to the replacement when the clear completes, which can be while a cancel of one of
     * them is waiting for the CLI. Only within the old session's own namespace, as every read of the
     * replacement is. Null when the row is nowhere but here.
     */
    private whereTheRowWent(sessionId: string, messageId: string): string | null {
        const storedIn = this.store.messageTargetSessionId(sessionId)
        if (storedIn === sessionId || this.store.messages.lookupQueuedMessage(storedIn, messageId).status === 'absent') return null
        return storedIn
    }

    /**
     * The row is gone from the session the cancel found it in: a clear moved it on meanwhile, and it is
     * cancelled where it is now, as a cancel is for any row of that session — its own CLI is asked
     * whether it holds the item, and may say the agent took it there. The old session's word that it
     * removed the item is not enough: by the time it comes, the replacement may have been handed the
     * prompt. The result to answer, or null when the row was nowhere it could have gone to — the caller
     * says that as it would have.
     */
    private async cancelRowWhereItWent(sessionId: string, messageId: string, automatic: boolean): Promise<CancelQueuedMessageResult | null> {
        const storedIn = this.whereTheRowWent(sessionId, messageId)
        if (storedIn === null) return null
        return this.cancelQueuedMessageOfRow(storedIn, messageId, automatic)
    }

    /** A queued snapshot can be stale by the time the CLI replies. In particular,
     * an old wrapper can hold an ambiguous reservation that never reached Core.
     * Freeze only the exact row/state probed, never an intervening dispatch or Retry. */
    private holdAfterProbe(
        sessionId: string, resolvedId: string, localId: string, expected: 'queued' | 'dispatching'
    ): CancelQueuedMessageResult {
        const { current, changed } = this.store.runInTransaction(() => {
            const current = this.store.messages.lookupQueuedMessage(sessionId, resolvedId)
            const changed = current.status === expected && current.resolvedId === resolvedId && current.localId === localId
                && this.store.messages.setMessagesDeliveryState(sessionId, [localId], 'indeterminate') > 0
            return { current, changed }
        })
        if (current.status === 'invoked') return current
        if (current.status === 'absent') {
            const moved = this.whereTheRowWent(sessionId, resolvedId)
            if (moved) return this.holdAfterProbe(moved, resolvedId, localId, expected)
        }
        if (changed) this.publisher.emit({ type: 'messages-indeterminate', sessionId, localIds: [localId] })
        return { status: 'busy', localId }
    }

    private async cancelQueuedMessageOfRow(
        sessionId: string,
        messageId: string,
        automatic: boolean,
        options: CancelQueuedMessageOptions = {}
    ): Promise<CancelQueuedMessageResult> {
        const probeTimeoutMs = options.probeTimeoutMs ?? CANCEL_PROBE_DEFAULT_MS
        // Phase 1: look up the row WITHOUT deleting it.
        // This lets us ask the CLI first and only DELETE if the CLI confirms removal.
        const lookup = this.store.messages.lookupQueuedMessage(sessionId, messageId)

        if (lookup.status === 'absent') {
            // Row not found — already cancelled or wrong id. (A message whose request has not
            // arrived yet, the cancel is remembered by the caller, and that message is not taken in.)
            return { status: 'cancelled', localId: null }
        }

        if (lookup.status === 'invoked') {
            // DB row already has invoked_at — CLI consumed it before we arrived.
            // Return the full invoked row so the web client can restore authoritative
            // state (with correct invokedAt) instead of a stale queued snapshot.
            return lookup
        }

        // Phase 2: row is still queued. Ask the CLI whether it already shifted the item
        // (race window between collectBatch() shift and messages-consumed ack).
        const { localId, resolvedId, scheduledAt } = lookup
        // The row goes, and its cancel is remembered in the same step: between the two nothing may
        // run. A later request of this message can be landing right behind the cancel, and must
        // find the record, not a row gone.
        // Only a row that went leaves its cancel behind. One the agent took while the CLI was being
        // asked is left standing by the guarded delete: that message was sent after all, and a later
        // attempt of it is a duplicate to dedupe, not a cancelled message to turn away. Whether the
        // row went is said, for the caller to read it again when it did not.
        const removeRow = (): boolean => {
            if (!this.store.messages.deleteQueuedMessageById(sessionId, resolvedId)) return false
            if (localId) this.rememberCancelledBeforeArrival(sessionId, localId)
            return true
        }
        const shared = (this.store.sessions.getSession(sessionId)?.metadata as Metadata | null)?.capabilities?.concurrentClients === true
        const connected = (this.io.of('/cli').adapter.rooms.get(`session:${sessionId}`)?.size ?? 0) > 0
        if (shared && localId && !connected && (scheduledAt === null || scheduledAt <= Date.now())) {
            // A shared worker keeps running through hub outages. Offline does
            // not mean its native queue is empty; never claim cancellation.
            if (localId) {
                this.store.messages.setMessagesDeliveryState(sessionId, [localId], 'indeterminate')
                this.publisher.emit({ type: 'messages-indeterminate', sessionId, localIds: [localId] })
            }
            return { status: 'busy', localId }
        }
        const isDispatching = lookup.status === 'dispatching'
        const isIndeterminate = lookup.status === 'indeterminate'

        if (!localId) {
            // No localId — row exists but has no cancel path; treat as cancelled.
            removeRow()
            this.publisher.emit({ type: 'message-cancelled', sessionId, messageId })
            return { status: 'cancelled', localId: null }
        }

        // A live dispatch is not cancellable by timeout. Convert it to the
        // durable unknown state and require a second explicit resolution.
        if (isDispatching) {
            const ackResult = (await this.requestCliCancelAck(sessionId, localId, messageId, probeTimeoutMs)).result
            if (ackResult === 'consumed') {
                return this.recordConsumedAcknowledgement(sessionId, localId, resolvedId)
            }
            // The native request may have reached the agent while the cancel
            // round-trip was pending. Never delete a live dispatch; hold it as
            // unknown and let the user explicitly retry or discard afterwards.
            return this.holdAfterProbe(sessionId, resolvedId, localId, 'dispatching')
        }

        // An indeterminate steer is never converted to invoked by a cancel
        // timeout. Explicit cancel resolves it by discarding the durable row;
        // an online CLI still gets a chance to remove its held reservation.
        if (isIndeterminate) {
            const roomName = `session:${sessionId}`
            const cliCount = this.io.of('/cli').adapter.rooms.get(roomName)?.size ?? 0
            const ackResult = cliCount > 0
                ? (await this.requestCliCancelAck(sessionId, localId, messageId, probeTimeoutMs)).result
                : 'timeout' as const
            if (ackResult === 'consumed') {
                return this.recordConsumedAcknowledgement(sessionId, localId, resolvedId)
            }
            const current = this.store.messages.lookupQueuedMessage(sessionId, resolvedId)
            if (current.status === 'invoked') return current
            if (current.status === 'queued' || current.status === 'dispatching') return { status: 'busy', localId }
            if (current.status === 'absent' && this.store.messages.lookupQueuedMessage(sessionId, localId).status !== 'absent') {
                return { status: 'busy', localId }
            }
            if (automatic && ackResult !== 'removed') {
                // A request the page makes on its own resolves nothing here: asked as it was the first
                // time, the CLI has no answer that proves anything, and discarding the row is the
                // user's decision to make. Only its word that it removed the item (below), or that the
                // agent consumed the message (above), settles it.
                return { status: 'busy', localId }
            }
            const sessionVersion = (this.store.sessions.getSession(sessionId)?.metadata as Metadata | null)?.version
            const isLegacySession = typeof sessionVersion === 'string' && sessionVersion.length > 0 && isNewerVersion('0.2.13', sessionVersion)
            const allowSettledDiscard = lookup.verifiedVerdict !== undefined || isLegacySession
            if (ackResult === 'in-flight' || (shared && ackResult !== 'removed')) {
                return { status: 'busy', localId }
            }
            if (!allowSettledDiscard && (ackResult === 'indeterminate' || (ackResult === 'timeout' && cliCount > 0))) {
                return { status: 'busy', localId }
            }
            const unconfirmed = ackResult === 'timeout' && cliCount > 0
            removeRow()
            const recheck = this.store.messages.lookupQueuedMessage(sessionId, resolvedId)
            if (recheck.status === 'invoked') {
                // The steer won the race while the cancel ACK was in flight;
                // never broadcast cancellation over a delivered row.
                return recheck
            }
            if (recheck.status !== 'absent') {
                return { status: 'busy', localId }
            }
            // Gone while the CLI was asked, and it has said it removed the item: a clear moved the row
            // on, and it is cancelled where it went — by the word of the CLI there, too.
            const moved = await this.cancelRowWhereItWent(sessionId, messageId, automatic)
            if (moved) return moved
            this.publisher.emit({ type: 'message-cancelled', sessionId, messageId, localId })
            return unconfirmed ? { status: 'cancelled', localId, unconfirmed: true } : { status: 'cancelled', localId }
        }

        // Phase 2b: future-scheduled messages were never emitted to the CLI, so they
        // are not in the CLI's in-memory queue. Asking the CLI whether it can remove
        // the item would always return 'not-found', forcing an unnecessary
        // indeterminate state. Short-circuit: delete the row directly without a CLI
        // ack round-trip.
        //
        // Single event loop turn: the scheduledAt > now check and the
        // deleteQueuedMessageById call execute atomically with no await between
        // them, so the offline-CLI path's re-check pattern is unnecessary here.
        // The offline path needs the re-check because it awaits the
        // markInvoked between the lookup and the delete.
        const now = Date.now()
        if (scheduledAt !== null && scheduledAt > now) {
            removeRow()
            this.forgetScheduledMatureNotified([localId])
            this.publisher.emit({
                type: 'message-cancelled',
                sessionId,
                messageId,
                localId,
            })
            return { status: 'cancelled', localId }
        }

        // Phase 2a: if no CLI socket is currently in the session room, the CLI is
        // offline and there is nobody to ack with.  Delete the row immediately so a
        // later CLI reconnect cannot pick it up via seq-backfill and re-enqueue the
        // cancelled message. The result says the cancel was not confirmed: a
        // wrapper that is alive with its socket down still holds the prompt in
        // its own memory and may feed it to the agent when the agent is free.
        //
        // TOCTOU note: deleteQueuedMessageById already has an invoked_at IS NULL guard,
        // so if a CLI socket joins between the cliCount read and the DELETE and wins the
        // race by calling markMessagesInvoked first, the DELETE becomes a no-op.
        // We re-read the row after the delete to detect that case and handle it exactly
        // like Race-B (ack returned removed:false).
        const roomName = `session:${sessionId}`
        const cliCount = this.io.of('/cli').adapter.rooms.get(roomName)?.size ?? 0
        if (cliCount === 0) {
            removeRow()
            // Re-check: if CLI joined and invoked the message between our cliCount read
            // and the DELETE, the delete was a no-op and the row now has invoked_at set.
            const recheck = this.store.messages.lookupQueuedMessage(sessionId, resolvedId)
            if (recheck.status === 'invoked') {
                // CLI beat us — treat identically to Race-B (ack returned not-found).
                this.forgetScheduledMatureNotified([localId])
                this.publisher.emit({
                    type: 'messages-consumed',
                    sessionId,
                    localIds: [localId],
                    invokedAt: recheck.message.invokedAt!,
                })
                return recheck
            }
            // Row is gone (absent) — clean cancel, but nobody confirmed the CLI's copy.
            this.forgetScheduledMatureNotified([localId])
            this.publisher.emit({
                type: 'message-cancelled',
                sessionId,
                messageId,
                localId,
            })
            return { status: 'cancelled', localId, unconfirmed: true }
        }

        const ackResult = (await this.requestCliCancelAck(sessionId, localId, messageId, probeTimeoutMs)).result

        if (ackResult === 'consumed') {
            return this.recordConsumedAcknowledgement(sessionId, localId, resolvedId)
        }
        if (ackResult !== 'removed') {
            // Neither a live reservation nor an indeterminate answer establishes
            // consumption. An older CLI can report in-flight even before writing;
            // keep the original id for late consumption, out of automatic replay.
            return this.holdAfterProbe(sessionId, resolvedId, localId, 'queued')
        }

        // A newer dispatch or held copy supersedes this probe's queued snapshot.
        const current = this.store.messages.lookupQueuedMessage(sessionId, resolvedId)
        if (current.status === 'invoked') return current
        if (current.status === 'dispatching' || current.status === 'indeterminate') return { status: 'busy', localId }
        if (current.status === 'absent' && this.store.messages.lookupQueuedMessage(sessionId, localId).status !== 'absent') {
            return { status: 'busy', localId }
        }
        // Phase 3: CLI confirmed removal.  Now DELETE the DB row and broadcast SSE.
        if (!removeRow()) {
            // The guarded delete left the row: a reconnect overlap, in which one socket said it
            // removed the item and the consumed report of another reached the hub first. The row
            // stands as taken — said as what it is — and no cancel is broadcast over it.
            const recheck = this.store.messages.lookupQueuedMessage(sessionId, resolvedId)
            if (recheck.status === 'invoked') return recheck
            // Or the row is gone: a clear of the session moved it on to the replacement while the CLI
            // was being asked. The CLI has removed the item, so it is cancelled where it is now.
            if (recheck.status === 'absent') {
                const moved = await this.cancelRowWhereItWent(sessionId, messageId, automatic)
                if (moved) return moved
            }
        }
        this.forgetScheduledMatureNotified([localId])
        this.publisher.emit({
            type: 'message-cancelled',
            sessionId,
            messageId
        })

        return { status: 'cancelled', localId }
    }

    async retryIndeterminateMessage(
        sessionId: string,
        messageId: string
    ): Promise<RetryIndeterminateMessageResult> {
        const lookup = this.store.messages.lookupQueuedMessage(sessionId, messageId)
        if (lookup.status === 'absent') return { status: 'not-found' }
        if (lookup.status === 'invoked') {
            return {
                status: 'invoked',
                message: toDecryptedMessage(lookup.message)
            }
        }
        if (lookup.status === 'queued') {
            return { status: 'already-queued', localId: lookup.localId }
        }
        if (!lookup.localId) return { status: 'not-found' }
        const retryKey = `${sessionId}:${lookup.localId}`
        if (this.activeIndeterminateRetries.has(retryKey)) {
            return { status: 'retry-unavailable', localId: lookup.localId }
        }
        this.activeIndeterminateRetries.add(retryKey)

        try {
        const roomName = `session:${sessionId}`
        const cliCount = this.io.of('/cli').adapter.rooms.get(roomName)?.size ?? 0
        if (this.store.isOpenCodeClearDeliveryGated(sessionId) || cliCount !== 1) {
            return { status: 'retry-unavailable', localId: lookup.localId }
        }

        const cancelResult = (await this.requestCliCancelAck(sessionId, lookup.localId, messageId, CANCEL_PROBE_DEFAULT_MS)).result
        if (cancelResult === 'consumed') {
            const settled = this.recordConsumedAcknowledgement(sessionId, lookup.localId, lookup.resolvedId)
            return settled.status === 'invoked'
                ? { status: 'invoked', message: toDecryptedMessage(settled.message) }
                : { status: 'not-found' }
        }
        if (cancelResult === 'in-flight' || cancelResult === 'timeout') {
            return { status: 'retry-unavailable', localId: lookup.localId }
        }
        if ((this.store.sessions.getSession(sessionId)?.metadata as Metadata | null)?.capabilities?.concurrentClients
            && cancelResult !== 'removed') {
            return { status: 'retry-unavailable', localId: lookup.localId }
        }
        const refreshed = this.store.messages.lookupQueuedMessage(sessionId, messageId)
        if (refreshed.status === 'invoked') {
            return { status: 'invoked', message: toDecryptedMessage(refreshed.message) }
        }
        if (refreshed.status === 'absent') return { status: 'not-found' }
        if (refreshed.status === 'dispatching') {
            const changed = this.store.messages.setMessagesDeliveryState(sessionId, [lookup.localId], 'indeterminate')
            if (changed === 0) return { status: 'retry-unavailable', localId: lookup.localId }
        }

        const message = this.store.messages.claimIndeterminateMessage(sessionId, messageId)
        if (!message || !message.localId) return { status: 'not-found' }

        const update = {
            id: message.id,
            seq: message.seq,
            createdAt: message.createdAt,
            body: {
                t: 'retry-queued-message' as const,
                sid: sessionId,
                messageId: message.id,
                localId: message.localId,
                message: {
                    id: message.id,
                    seq: message.seq,
                    createdAt: message.createdAt,
                    localId: message.localId,
                    content: contentForDeferredDelivery(message.content)
                }
            }
        }
        const room = this.io.of('/cli').to(roomName)
        const accepted = await new Promise<boolean>((resolve) => {
            // Same admission budget as deliver-now: the CLI's preparation
            // reuse gate applies to this forced retry too and can outlast the
            // probe round-trip.
            room.timeout(MessageService.FORCED_RETRY_ACK_TIMEOUT_MS).emit(
                'update',
                update,
                (_err: Error | null, responses: Array<{ accepted?: boolean }>) => {
                    resolve(responses?.some((response) => response.accepted === true) ?? false)
                }
            )
        })
        if (!accepted) {
            this.store.messages.setMessagesDeliveryState(sessionId, [message.localId], 'indeterminate')
            this.publisher.emit({ type: 'messages-indeterminate', sessionId, localIds: [message.localId] })
            return { status: 'retry-unavailable', localId: message.localId }
        }
        const metadata = this.store.sessions.getSession(sessionId)?.metadata as Metadata | null
        if (metadata?.flavor === 'dsh' && metadata.capabilities?.dshDurableDelivery) {
            // The DSH wrapper owns confirmation after accepting the forced
            // retry. Reopening the DB row here could race its first ACP write.
            const settled = this.store.messages.lookupQueuedMessage(sessionId, message.id)
            if (settled.status === 'invoked') return { status: 'invoked', message: toDecryptedMessage(settled.message) }
            return { status: 'retried', localId: message.localId }
        }
        const requeued = this.store.messages.setMessagesDeliveryState(sessionId, [message.localId], 'queued')
        if (requeued === 0) {
            const settled = this.store.messages.lookupQueuedMessage(sessionId, message.id)
            if (settled.status === 'invoked') return { status: 'invoked', message: toDecryptedMessage(settled.message) }
            return { status: 'retry-unavailable', localId: message.localId }
        }
        this.publisher.emit({ type: 'messages-requeued', sessionId, localIds: [message.localId] })
        return { status: 'retried', localId: message.localId }
        } finally {
            this.activeIndeterminateRetries.delete(retryKey)
        }
    }

    /** Whether a CLI socket is in the session's room: somebody who can be asked about a queued prompt. */
    hasCliSocket(sessionId: string): boolean {
        return (this.io.of('/cli').adapter.rooms.get(`session:${sessionId}`)?.size ?? 0) > 0
    }

    /**
     * Explicit "send now" for a queued row (the queued bar's ↑ affordance).
     *
     * Recovery path for rows stranded by an abort: the hub's session-alive
     * replay of the still-queued row is dropped by the CLI's message-id dedup,
     * so the row stays parked with invoked_at NULL — a hub-side recovery gap
     * that is independent of how each flavor manages its in-memory queue
     * around aborts. This mirrors
     * retryIndeterminateMessage's CLI round-trip — a cancel-ack to release any
     * stale in-memory copy, then a force 'retry-queued-message' emit that
     * bypasses the dedup — but keeps the row in the 'queued' delivery state
     * throughout: the CLI consumes it into a fresh turn and stamps invoked_at
     * through the normal messages-consumed ack. Claude-flavor sessions keep
     * their in-memory copy across aborts; there the cancel-ack removes it and
     * the re-emit re-accepts it, so the click is still a no-op reorder at worst.
     *
     * Shared-native sessions (capabilities.concurrentClients) multiplex
     * several clients over one worker, so a cancel-ack here could disrupt a
     * turn another client is running. They are rejected up front, before any
     * probe leaves the hub.
     *
     * Every non-invoked outcome leaves the row exactly as it was; concurrent
     * clicks are serialized by the activeDeliverNow guard on top of the web
     * client's queued-operation mutex.
     */
    async deliverQueuedMessageNow(
        sessionId: string,
        messageId: string
    ): Promise<DeliverQueuedMessageNowResult> {
        const lookup = this.store.messages.lookupQueuedMessage(sessionId, messageId)
        if (lookup.status === 'absent') return { status: 'not-found' }
        if (lookup.status === 'invoked') {
            return { status: 'invoked', message: toDecryptedMessage(lookup.message) }
        }
        if (!lookup.localId) return { status: 'not-found' }
        if ((this.store.sessions.getSession(sessionId)?.metadata as Metadata | null)?.capabilities?.concurrentClients) {
            // Shared-native sessions multiplex several clients over one worker;
            // the cancel-ack probe could disrupt a turn another client is
            // running, so reject before anything leaves the hub.
            return { status: 'unavailable', localId: lookup.localId }
        }
        if (lookup.status !== 'queued') {
            // dispatching / indeterminate rows are not deliverable through this
            // path; indeterminate rows already own the retry affordance.
            return { status: 'unavailable', localId: lookup.localId }
        }
        if (lookup.scheduledAt != null && lookup.scheduledAt > Date.now()) {
            // Future-scheduled rows mature through the scheduler tick, the same
            // rule steer enforces.
            return { status: 'scheduled', localId: lookup.localId }
        }
        const deliverKey = `${sessionId}:${lookup.localId}`
        if (this.activeDeliverNow.has(deliverKey) || this.activeCancels.has(deliverKey)) {
            return { status: 'busy', localId: lookup.localId }
        }
        this.activeDeliverNow.add(deliverKey)
        // Register the in-flight promise BEFORE running: a cancel racing this
        // delivery awaits it (bounded) and then resolves against the final
        // row state instead of a deferral.
        const admit = this.deliverQueuedMessageNowAdmit(sessionId, messageId)
        this.inFlightDeliverNow.set(deliverKey, admit)
        try {
            return await admit
        } finally {
            this.activeDeliverNow.delete(deliverKey)
            this.inFlightDeliverNow.delete(deliverKey)
        }
    }

    /**
     * Hand rows the agent answered `absent` back to the sole CLI socket, on the hub's own initiative.
     *
     * `absent` is the one settled answer that proves the agent does not hold the row, so sending it again cannot
     * duplicate anything — which is why the state machine gives automation that single edge (`absent → dispatching`,
     * actor `auto`). Bounded (3 attempts, 10s/30s/120s) and only with one CLI socket in the room; a row the agent holds
     * (`held`), an unknown answer, or a `lost` one is never touched here.
     */
    async redeliverAbsentMessages(sessionId: string): Promise<number> {
        if (this.store.isOpenCodeClearDeliveryGated(sessionId)) return 0
        const roomName = `session:${sessionId}`
        const members = this.io.of('/cli').adapter.rooms.get(roomName)
        if (!members || members.size !== 1) return 0
        const socketId = members.values().next().value as string | undefined
        if (!socketId) return 0
        const now = Date.now()
        let delivered = 0
        for (const localId of this.store.messages.listAbsentLocalIds(sessionId, 5)) {
            const key = `${sessionId}:${localId}`
            if (this.isDeliverySuppressed(sessionId, localId)) continue
            const state = this.autoRedeliveries.get(key)
            if (state && (state.attempts >= MessageService.AUTO_REDELIVERY_MAX_ATTEMPTS || now < state.nextAt)) continue
            const lookup = this.store.messages.lookupQueuedMessage(sessionId, localId)
            if (lookup.status !== 'indeterminate' || lookup.verifiedVerdict !== 'absent') continue
            const message = this.store.messages.getMessageById(sessionId, lookup.resolvedId)
            if (!message || !message.localId) continue
            const attempts = (state?.attempts ?? 0) + 1
            const delay = MessageService.AUTO_REDELIVERY_DELAYS_MS[Math.min(attempts - 1, MessageService.AUTO_REDELIVERY_DELAYS_MS.length - 1)]!
            this.autoRedeliveries.set(key, { attempts, nextAt: now + delay })
            this.activeDeliverNow.add(key)
            try {
                const accepted = await new Promise<boolean>((resolve) => {
                    this.io.of('/cli').to(socketId).timeout(MessageService.FORCED_RETRY_ACK_TIMEOUT_MS).emit(
                        'update',
                        {
                            id: message.id,
                            seq: message.seq,
                            createdAt: message.createdAt,
                            body: {
                                t: 'retry-queued-message' as const,
                                sid: sessionId,
                                messageId: message.id,
                                localId: message.localId,
                                message: {
                                    id: message.id,
                                    seq: message.seq,
                                    createdAt: message.createdAt,
                                    localId: message.localId,
                                    content: contentForDeferredDelivery(message.content)
                                }
                            }
                        },
                        (_err: Error | null, responses: Array<{ accepted?: boolean }>) => {
                            resolve(responses?.some((response) => response.accepted === true) ?? false)
                        }
                    )
                })
                if (!accepted) continue
                this.store.messages.setMessagesDeliveryState(sessionId, [localId], 'dispatching')
                delivered += 1
            } finally {
                this.activeDeliverNow.delete(key)
            }
        }
        return delivered
    }

    private async deliverQueuedMessageNowAdmit(
        sessionId: string,
        messageId: string
    ): Promise<DeliverQueuedMessageNowResult> {
        // Fresh lookup: the shell only reserved the key; the row must still be
        // deliverable at admission time.
        const lookup = this.store.messages.lookupQueuedMessage(sessionId, messageId)
        if (lookup.status === 'absent') return { status: 'not-found' }
        if (lookup.status === 'invoked') {
            return { status: 'invoked', message: toDecryptedMessage(lookup.message) }
        }
        if (!lookup.localId) return { status: 'not-found' }
        if (lookup.status !== 'queued') {
            return { status: 'unavailable', localId: lookup.localId }
        }
        try {

            const roomName = `session:${sessionId}`
            const cliCount = this.io.of('/cli').adapter.rooms.get(roomName)?.size ?? 0
            if (this.store.isOpenCodeClearDeliveryGated(sessionId) || cliCount !== 1) {
                return { status: 'unavailable', localId: lookup.localId }
            }
            // Ordering guard: an OpenCode /clear or /compact is a queue
            // transition the runner's release path owns — Send-now never
            // force-delivers one, and while a clear is queued EVERY row is
            // refused (a prompt queued before it would be re-enqueued behind
            // the runner's isolated clear batch, silently crossing the
            // boundary). The matchers mirror the runner's
            // resolveOpencodeSlashCommand (case-insensitive, leading
            // whitespace, trailing arguments); future-scheduled rows leave
            // the boundary until they mature. Re-checked after the probe: a
            // clear can arrive while it is in flight.
            const openCodeBoundaryRefuses = (): boolean => {
                const flavor = (this.store.sessions.getSession(sessionId)?.metadata as Metadata | null)?.flavor
                if (flavor !== 'opencode') return false
                const isSpecialRow = (row: { content: unknown }, pattern: RegExp) => {
                    const content = row.content as { role?: unknown; content?: { type?: unknown; text?: unknown } } | null
                    return content?.role === 'user' && content.content?.type === 'text'
                        && pattern.test(String(content.content.text ?? ''))
                }
                const queuedRows = this.store.messages.getUninvokedLocalMessages(sessionId, { deliverableOnly: true })
                const targetRow = queuedRows.find((row) => row.id === lookup.resolvedId)
                if (targetRow !== undefined && (isSpecialRow(targetRow, /^\s*\/clear(?:\s|$)/i) || isSpecialRow(targetRow, /^\s*\/compact(?:\s|$)/i))) {
                    return true
                }
                // Bare /status is a runner-handled query that never occupies
                // the FIFO; it must not block FIFO recovery behind it.
                const isStatusRow = (row: { content: unknown }) => {
                    const content = row.content as { role?: unknown; content?: { type?: unknown; text?: unknown } } | null
                    return content?.role === 'user' && content.content?.type === 'text'
                        && /^\s*\/status(?:\s|$)/i.test(String(content.content.text ?? ''))
                }
                const boundaryRows = queuedRows.filter((row) => (row.scheduledAt == null || row.scheduledAt <= Date.now())
                    && !isStatusRow(row))
                if (boundaryRows.some((row) => isSpecialRow(row, /^\s*\/clear(?:\s|$)/i))) {
                    return true
                }
                // FIFO through forced admission: the target must be the first
                // mature deliverable row. Force-delivering a later prompt
                // would run it ahead of everything still queued before it.
                const targetIndex = boundaryRows.findIndex((row) => row.id === lookup.resolvedId)
                return targetIndex > 0
            }
            if (openCodeBoundaryRefuses()) {
                return { status: 'unavailable', localId: lookup.localId }
            }

            const probe = await this.requestCliCancelAck(sessionId, lookup.localId, messageId, CANCEL_PROBE_DEFAULT_MS)
            const cancelResult = probe.result
            if (cancelResult === 'consumed') {
                const settled = this.recordConsumedAcknowledgement(sessionId, lookup.localId, lookup.resolvedId)
                return settled.status === 'invoked'
                    ? { status: 'invoked', message: toDecryptedMessage(settled.message) }
                    : { status: 'not-found' }
            }
            if (cancelResult === 'in-flight' || cancelResult === 'indeterminate') {
                const held = this.holdAfterProbe(sessionId, lookup.resolvedId, lookup.localId, 'queued')
                return held.status === 'invoked'
                    ? { status: 'invoked', message: toDecryptedMessage(held.message) }
                    : { status: 'unavailable', localId: lookup.localId }
            }
            if (cancelResult === 'timeout') return { status: 'unavailable', localId: lookup.localId }
            const refreshed = this.store.messages.lookupQueuedMessage(sessionId, messageId)
            if (refreshed.status === 'invoked') {
                return { status: 'invoked', message: toDecryptedMessage(refreshed.message) }
            }
            if (refreshed.status === 'absent') return { status: 'not-found' }
            if (refreshed.status !== 'queued') {
                return { status: 'unavailable', localId: lookup.localId }
            }
            if (openCodeBoundaryRefuses()) {
                // A clear (or compact) matured or arrived while the probe was
                // in flight; the pre-probe snapshot is stale.
                return { status: 'unavailable', localId: lookup.localId }
            }
            const message = this.store.messages.getMessageById(sessionId, lookup.resolvedId)
            if (!message || !message.localId) return { status: 'not-found' }

            const update = {
                id: message.id,
                seq: message.seq,
                createdAt: message.createdAt,
                body: {
                    t: 'retry-queued-message' as const,
                    sid: sessionId,
                    messageId: message.id,
                    localId: message.localId,
                    message: {
                        id: message.id,
                        seq: message.seq,
                        createdAt: message.createdAt,
                        localId: message.localId,
                        content: contentForDeferredDelivery(message.content)
                    }
                }
            }
            // Bind the forced retry to the same server-selected socket the
            // per-socket probe cleared, and require it to STILL be the room's
            // sole member: membership can change between the two emits, and a
            // second runner joining means multi-client semantics the probe
            // never validated. Either way, nothing is emitted.
            const soleMemberIs = (socketId: string): boolean => {
                const members = this.io.of('/cli').adapter.rooms.get(roomName)
                return members?.size === 1 && members.has(socketId)
            }
            if (probe.responderId === null || !soleMemberIs(probe.responderId)) {
                return { status: 'unavailable', localId: lookup.localId }
            }
            const room = this.io.of('/cli').to(probe.responderId)
            const accepted = await new Promise<boolean>((resolve) => {
                // The CLI's reuse gate can wait out asynchronous preparation
                // (image reads, command discovery) that easily outlasts the
                // probe round-trip; timing out here while the runner still
                // dispatches afterwards would misreport the row as
                // unavailable and invite a duplicate delivery.
                room.timeout(MessageService.FORCED_RETRY_ACK_TIMEOUT_MS).emit(
                    'update',
                    update,
                    (_err: Error | null, responses: Array<{ accepted?: boolean }>) => {
                        resolve(responses?.some((response) => response.accepted === true) ?? false)
                    }
                )
            })
            if (!accepted) {
                // The row was safely queued before this call; keep it that way
                // rather than degrading it to indeterminate.
                return { status: 'unavailable', localId: lookup.localId }
            }
            if (probe.responderId === null || !soleMemberIs(probe.responderId)) {
                // The sole-member invariant broke between the emit and the
                // admission. Best-effort rollback of the copy the probe-cleared
                // socket just admitted (the cancel fan-out also reaches any
                // copy a joining runner replayed), so the row cannot execute
                // twice; the caller sees the row as still queued.
                void this.requestCliCancelAck(sessionId, lookup.localId, messageId, CANCEL_PROBE_DEFAULT_MS)
                return { status: 'unavailable', localId: lookup.localId }
            }
            // Admission stamps the row dispatching: until the CLI's
            // messages-consumed ack lands, a second Send-now, the reconnect
            // backfill, and the scheduled tick all see a non-queued row and
            // refuse — the admitted copy is the only one in flight.
            this.store.messages.setMessagesDeliveryState(sessionId, [message.localId], 'dispatching')
            return { status: 'delivered', localId: message.localId }
        
        } finally {
            // Reservation release lives in the shell.
        }
    }

    /**
     * Ask the CLI (via socket.io ack) whether it removed the in-memory queue item.
     * Returns 'removed', 'not-found', or 'timeout'.
     *
     * Re-uses the existing 'update' event channel with a cancel-queued-message body,
     * matching the ack pattern already used by rpcGateway
     * (socket.timeout(ms).emitWithAck / BroadcastOperator.timeout(ms).emit + ack cb).
     *
     * The probe is emitted per socket (not broadcast to the room) so the
     * SERVER records which socket answered — deliver-now binds its forced
     * retry to that server-selected socket. A client-reported socketId in
     * the ack is never trusted for targeting; the aggregation precedence is
     * unchanged (an explicit in-flight/consumed report from any socket
     * dominates a removed from another, so a stale duplicate socket cannot
     * orphan an executing message).
     *
     * Public for the hub's follow-up of a cancelled task prompt whose row is
     * gone already: the question is then only whether the CLI still holds a
     * copy (`SyncEngine.probeCancelledPrompt`).
     */
    async requestCliCancelAck(
        sessionId: string,
        localId: string,
        messageId: string,
        timeoutMs: number
    ): Promise<{ result: CliCancelAckResult; responderId: string | null }> {
        const roomName = `session:${sessionId}`
        const socketIds = [...(this.io.of('/cli').adapter.rooms.get(roomName) ?? [])]
        const startedAt = Date.now()
        const report = (result: CliCancelAckResult, responderId: string | null, answered: number) => {
            // The local id can contain user-provided data; log a correlation tag only.
            this.logCancelProbe('[message-cancel] probe', {
                sessionId, messageRef: createHash('sha256').update(localId).digest('hex').slice(0, 16),
                result, sockets: socketIds.length, answered, durationMs: Date.now() - startedAt
            })
            return { result, responderId }
        }
        if (socketIds.length === 0) return report('timeout', null, 0)
        type Ack = { removed?: boolean; inFlight?: boolean; indeterminate?: boolean; consumed?: boolean }
        const answered = await Promise.all(socketIds.map((socketId: string) => new Promise<{ socketId: string; ack: Ack } | null>((resolve) => {
            this.io.of('/cli').to(socketId).timeout(timeoutMs).emit(
                'update',
                {
                    id: randomUUID(),
                    seq: 0,
                    createdAt: Date.now(),
                    body: {
                        t: 'cancel-queued-message' as const,
                        sid: sessionId,
                        messageId,
                        localId
                    }
                },
                (err: Error | null, responses: Array<Ack>) => {
                    // Check responses before err: in a reconnect overlap or any room with
                    // multiple CLI sockets, Socket.IO may set err (one socket timed out)
                    // while still delivering successful responses from the sockets that did
                    // ack. An explicit in-flight report dominates: one socket may be
                    // dispatching the steer while a stale duplicate socket reports
                    // removed — deleting the row then would orphan the executing message.
                    const ack = responses?.[0]
                    if (ack === undefined) {
                        resolve(null)
                        return
                    }
                    resolve({ socketId, ack })
                }
            )
        })))
        const responses = answered.filter((entry): entry is { socketId: string; ack: Ack } => entry !== null)
        const responderId = responses.length > 0 ? responses[0]!.socketId : null
        if (responses.some((r) => r.ack.consumed === true)) {
            return report('consumed', responderId, responses.length)
        }
        if (responses.some((r) => r.ack.indeterminate === true)) {
            return report('indeterminate', responderId, responses.length)
        }
        if (responses.some((r) => r.ack.inFlight === true)) {
            return report('in-flight', responderId, responses.length)
        }
        if (responses.some((r) => r.ack.removed === true)) {
            return report('removed', responderId, responses.length)
        }
        if (responses.length < socketIds.length) {
            // At least one probed socket failed to answer within the timeout.
            return report('timeout', responderId, responses.length)
        }
        return report('not-found', responderId, responses.length)
    }

    async sendMessage(
        sessionId: string,
        payload: {
            text: string
            localId?: string | null
            attachments?: AttachmentMetadata[]
            sentFrom?: 'telegram-bot' | 'webapp' | 'berry-system'
            scheduledAt?: number | null
            deliveryMode?: MessageDeliveryMode
        },
        accept?: () => void
    ): Promise<MessageServiceSendResult> {
        // Cancelled while a request of it was on the wire, and the cancel got here first: not this
        // hub's to translate, to queue or to deliver.
        if (payload.localId && this.cancelledBeforeArrivalOf(sessionId, payload.localId)) {
            return { actualSessionId: sessionId, createdAt: Date.now(), cancelledBeforeArrival: true }
        }
        const metadata = this.store.sessions.getSession(sessionId)?.metadata
        // An explicit per-session choice wins; otherwise the hub-wide default
        // decides (read inside the chain so it cannot reorder prompts).
        const explicit = isObject(metadata) && typeof metadata.translateInput === 'boolean'
            ? metadata.translateInput
            : undefined
        const mayTranslate = explicit
            ?? (this.inputTranslation?.available === true && this.readTranslateInputDefault !== undefined)
        if (!mayTranslate && !this.translationSendChains.has(sessionId)) {
            return await this.sendMessageNow(sessionId, payload, undefined, accept)
        }

        const previous = this.translationSendChains.get(sessionId) ?? Promise.resolve()
        const run = previous.catch(() => undefined).then(async () => {
            const translateInput = explicit ?? (mayTranslate && await this.resolveTranslateInputDefault())
            const translation = translateInput && this.shouldTranslate(payload)
                ? await this.inputTranslation!.translate(payload.text, payload.localId ? `${sessionId}:${payload.localId}` : null)
                : null
            return await this.sendMessageNow(
                sessionId,
                translation?.translated ? { ...payload, text: translation.text } : payload,
                translation?.translated
                    ? { translatedFrom: translation.original }
                    : translation?.reason !== undefined ? { translationFailed: true } : undefined,
                accept
            )
        })
        this.translationSendChains.set(sessionId, run)
        try {
            return await run
        } finally {
            if (this.translationSendChains.get(sessionId) === run) {
                this.translationSendChains.delete(sessionId)
            }
        }
    }

    private async resolveTranslateInputDefault(): Promise<boolean> {
        try {
            return (await this.readTranslateInputDefault?.()) === true
        } catch {
            return false
        }
    }

    /** Only human-authored prompts are translated; peer pings and system rows pass through. */
    private shouldTranslate(payload: { text: string; localId?: string | null; sentFrom?: string }): boolean {
        if (!this.inputTranslation?.available) return false
        const sentFrom = payload.sentFrom ?? 'webapp'
        if (sentFrom !== 'webapp' && sentFrom !== 'telegram-bot') return false
        if (payload.localId?.startsWith(PEER_MESSAGE_LOCAL_ID_PREFIX)) return false
        return payload.text.trim().length > 0
    }

    private async sendMessageNow(
        sessionId: string,
        payload: {
            text: string
            localId?: string | null
            attachments?: AttachmentMetadata[]
            sentFrom?: 'telegram-bot' | 'webapp' | 'berry-system'
            scheduledAt?: number | null
            deliveryMode?: MessageDeliveryMode
        },
        translation?: { translatedFrom: string } | { translationFailed: true },
        accept?: () => void
    ): Promise<MessageServiceSendResult> {
        // Defence-in-depth invariant for non-REST callers (Telegram bot, MCP,
        // internal callers).  Attachment paths live under the CLI session's
        // upload directory which `cleanupUploadDir` purges on session end; a
        // mature scheduled emit after the CLI exits would dereference deleted
        // files via the @path attachment formatter.  REST already rejects this
        // combination at the Zod layer, but enforcing it here keeps the rule in
        // one structural place — same pattern as `addMessage`'s scheduledAt +
        // !localId throw.
        if (payload.scheduledAt != null && (payload.attachments?.length ?? 0) > 0) {
            throw new Error('sendMessage: scheduled messages with attachments are not supported')
        }

        if (payload.localId && this.cancelledBeforeArrivalOf(sessionId, payload.localId)) {
            // Asked of every request again here, where it would be stored: one can wait for its turn
            // to be translated, and be cancelled in the meantime. The device that cancelled it may be
            // gone, so it is not told; the next time it opens, its own record of the cancel is settled.
            return { actualSessionId: sessionId, createdAt: Date.now(), cancelledBeforeArrival: true }
        }

        const sentFrom = payload.sentFrom ?? 'webapp'
        const deliveryMode = getNormalizedDeliveryMode(
            this.store.sessions.getSession(sessionId)?.metadata,
            payload.deliveryMode,
            payload.scheduledAt
        )

        const content = {
            role: 'user',
            content: {
                type: 'text',
                text: payload.text,
                attachments: payload.attachments
            },
            meta: {
                sentFrom,
                deliveryMode,
                // `translatedFrom`: what the user typed; `content.text` holds the English
                // sent to the agent. `translationFailed`: the provider failed, so the
                // original text was sent as-is.
                ...translation
            }
        }

        // Every user message needs an identity: agents echo the turn back under
        // it (Shared Codex clientUserMessageId), and (session, localId) is the
        // only dedupe key. A sender that omits one gets a hub-minted id.
        const inserted = this.store.addMessageForCurrentSession(
            sessionId,
            content,
            payload.localId ?? randomUUID(),
            payload.scheduledAt ?? null,
            accept
        )
        const actualSessionId = inserted.sessionId
        const msg = inserted.message
        // A duplicate localId is an idempotent retry, not proof that the
        // original Pi turn still exists. Its stored row may retain steer
        // provenance from a POST whose response was lost, so deliver the
        // duplicate through the same turn-safe deferred view as reconnect.
        const cliContent = inserted.inserted
            ? msg.content
            : contentForDeferredDelivery(msg.content)
        // A repeat of a row the agent took already is no new turn: the CLI dropped the item when it
        // took it, and its record of the ids it was handed does not survive a restart — given the row
        // again, the agent would run the prompt a second time. A row still waiting is delivered
        // again, as the reconnect replay delivers it.
        const alreadyInvoked = msg.invokedAt !== null
        // A duplicate POST must not hand over a row that is already in play: an unresolved/settled row (indeterminate,
        // unverified, absent, dispatching, lost) is not a fresh turn, and re-emitting it is how a `lost` row — one that
        // may already have run — got executed a second time on a restarted CLI whose dedup memory was empty
        // (2026-12-21 self-healing audit). Only a row still waiting (`queued`) is delivered again.
        const needsRecovery = msg.deliveryState === 'indeterminate' || msg.deliveryState === 'unverified'
            || msg.deliveryState === 'absent' || msg.deliveryState === 'dispatching' || msg.deliveryState === 'lost'
        const shouldEmitToCli = !needsRecovery && !alreadyInvoked
        if (!alreadyInvoked) this.onSessionActivity?.(actualSessionId, msg.createdAt)

        // Only emit to CLI if the message is not scheduled for the future.
        // Mature or non-scheduled messages go through immediately; future scheduled
        // messages wait for the 5-second tick in releaseMatureScheduledMessages.
        // Re-measure Date.now() after addMessage to avoid a TOCTOU window where
        // the pre-insert `now` capture could misclassify a borderline scheduledAt
        // as future when it has already become past by the time we check.
        const isFutureScheduled = msg.scheduledAt !== null && msg.scheduledAt > Date.now()
        if (shouldEmitToCli && !isFutureScheduled && !this.store.isOpenCodeClearDeliveryGated(actualSessionId)
            && !this.isDeliverySuppressed(actualSessionId, msg.localId)) {
            // A deliver-now or cancel probe is mid-flight for this row: let it
            // settle rather than handing the runner another copy meanwhile.
            const update = {
                id: msg.id,
                seq: msg.seq,
                createdAt: msg.createdAt,
                body: {
                    t: 'new-message' as const,
                    sid: actualSessionId,
                    message: {
                        id: msg.id,
                        seq: msg.seq,
                        createdAt: msg.createdAt,
                        localId: msg.localId,
                        content: cliContent
                    }
                }
            }
            this.io.of('/cli').to(`session:${actualSessionId}`).emit('update', update)
            // A first hand-over is one too: from here the hub knows it gave this very row to this very connection.
            this.noteHandedOver(actualSessionId, [msg])
            this.emitSessionWakeIfDisconnected(actualSessionId)
        }

        // Always emit message-received to Web SSE so the floating bar renders.
        this.publisher.emit({
            type: 'message-received',
            sessionId: actualSessionId,
            message: {
                id: msg.id,
                seq: msg.seq,
                localId: msg.localId,
                content: msg.content,
                createdAt: msg.createdAt,
                invokedAt: msg.invokedAt,
                scheduledAt: msg.scheduledAt,
                ...(msg.deliveryState ? { deliveryState: msg.deliveryState } : {}),
                ...(msg.deliveryPending ? { deliveryPending: true as const } : {})
            }
        })
        // The echo goes out for a repeat too: it carries the stored row as it is, invoked time
        // included, which is what puts right the sender's own copy of the row.
        return { actualSessionId, createdAt: msg.createdAt, ...(alreadyInvoked ? { alreadyInvoked: true as const } : {}) }
    }

    /**
     * Replay durable immediate prompts whenever their CLI session attaches — and on every heartbeat. `skipLocalIds`
     * names rows the process has just said it holds (`heldLocalIds` on that heartbeat): they are left out, and the
     * whole text of a prompt already in the process's queue is not sent again every ten seconds (2026-12-24). Only a
     * heartbeat passes it; the replay on connect and on `ready` is always whole.
     */
    replayImmediateQueuedMessages(sessionId: string, skipLocalIds?: ReadonlySet<string>): number {
        const queued = this.store.messages.getImmediateQueuedLocalMessages(sessionId)
            .filter((msg) => !this.isDeliverySuppressed(sessionId, msg.localId)
                && !skipLocalIds?.has(msg.localId ?? ''))
        if (queued.length === 0 || this.store.isOpenCodeClearDeliveryGated(sessionId)) return 0
        for (const msg of queued) {
            const update = {
                id: msg.id,
                seq: msg.seq,
                createdAt: msg.createdAt,
                body: {
                    t: 'new-message' as const,
                    sid: sessionId,
                    message: {
                        id: msg.id,
                        seq: msg.seq,
                        createdAt: msg.createdAt,
                        localId: msg.localId,
                        content: contentForDeferredDelivery(msg.content)
                    }
                }
            }
            this.io.of('/cli').to(`session:${sessionId}`).emit('update', update)
        }
        this.noteHandedOver(sessionId, queued)
        return queued.length
    }

    /** Release a completed clear handoff in finalized seq order. */
    releaseDeliverableQueuedMessages(sessionId: string, now: number = Date.now()): number {
        if (this.store.isOpenCodeClearDeliveryGated(sessionId)) return 0
        const queued = this.store.messages.getUninvokedLocalMessages(sessionId, { deliverableOnly: true })
            .filter((msg) => (msg.scheduledAt === null || msg.scheduledAt <= now)
                && !this.isDeliverySuppressed(sessionId, msg.localId))
        for (const msg of queued) {
            const update = {
                id: msg.id,
                seq: msg.seq,
                createdAt: msg.createdAt,
                body: {
                    t: 'new-message' as const,
                    sid: sessionId,
                    message: {
                        id: msg.id,
                        seq: msg.seq,
                        createdAt: msg.createdAt,
                        localId: msg.localId,
                        content: contentForDeferredDelivery(msg.content)
                    }
                }
            }
            this.io.of('/cli').to(`session:${sessionId}`).emit('update', update)
        }
        this.noteHandedOver(sessionId, queued)
        return queued.length
    }

    /**
     * Report a replay to the engine, with the one socket that received it. A room nobody is in, or one a shared
     * process shares, hands nothing to anyone in particular: no socket is reported, and nothing is owed.
     */
    private noteHandedOver(sessionId: string, rows: ReadonlyArray<{ localId: string | null }>): void {
        if (!this.noteQueuedHandedOver) return
        const localIds = rows.flatMap((row) => typeof row.localId === 'string' ? [row.localId] : [])
        if (localIds.length === 0) return
        const members = this.io.of('/cli').adapter?.rooms?.get(`session:${sessionId}`)
        const socketId = members?.size === 1 ? members.values().next().value as string : undefined
        this.noteQueuedHandedOver(sessionId, localIds, socketId)
    }

    /** Called by the hub 5-second tick (syncEngine.expireInactive).
     *
     * Finds all scheduled messages whose scheduled_at <= now and emits them to
     * the CLI via socket.io.  Does NOT call markMessagesInvoked — the CLI ack
     * (messages-consumed) handles that.  This means a message is re-emitted on
     * each tick until the CLI acks it, which is the correct behaviour for hub
     * restart scenarios (pitfall #2 guard).
     *
     * Returns the ids of the sessions a message was emitted to; the engine
     * resumes the inactive ones so the message reaches an agent.
     *
     * Race window with cancel: this tick widens the cancel race to 5 s for
     * scheduled messages (vs near-zero for immediate-queued ones). If the CLI
     * has already shift()-ed the row when cancel arrives, a non-positive cancel
     * ACK leaves the row indeterminate; only an explicit consumed ACK stamps it
     * invoked. See messageService.test.ts "cancel × mature race". */
    releaseMatureScheduledMessages(now: number, skipSessionIds?: ReadonlySet<string>): string[] {
        const mature = this.store.messages.getMatureScheduledMessages(now)
        const maturedSessionIds = new Set<string>()
        const releasedSessionIds = new Set<string>()
        const deliveryGateBySession = new Map<string, boolean>()
        for (const msg of mature) {
            let deliveryGated = deliveryGateBySession.get(msg.sessionId)
            if (deliveryGated === undefined) {
                deliveryGated = this.store.isOpenCodeClearDeliveryGated(msg.sessionId)
                deliveryGateBySession.set(msg.sessionId, deliveryGated)
            }
            if (skipSessionIds?.has(msg.sessionId) || deliveryGated) {
                continue
            }
            const localId = msg.localId
            if (this.isDeliverySuppressed(msg.sessionId, localId)) {
                // Reserved by an in-flight deliver-now or cancel probe; wait
                // for it to settle rather than re-emitting meanwhile.
                continue
            }
            if (typeof localId === 'string' && !this.scheduledMatureNotifiedLocalIds.has(localId)) {
                this.scheduledMatureNotifiedLocalIds.add(localId)
                maturedSessionIds.add(msg.sessionId)
            }
            const update = {
                id: msg.id,
                seq: msg.seq,
                createdAt: msg.createdAt,
                body: {
                    t: 'new-message' as const,
                    sid: msg.sessionId,
                    message: {
                        id: msg.id,
                        seq: msg.seq,
                        createdAt: msg.createdAt,
                        localId: msg.localId,
                        content: contentForDeferredDelivery(msg.content)
                    }
                }
            }
            this.io.of('/cli').to(`session:${msg.sessionId}`).emit('update', update)
            this.noteHandedOver(msg.sessionId, [msg])
            this.emitSessionWakeIfDisconnected(msg.sessionId)
            releasedSessionIds.add(msg.sessionId)
            // NOTE: do NOT call markMessagesInvoked here (pitfall #2).
            // CLI ack (messages-consumed) will handle invoked_at stamping.
        }
        for (const sessionId of maturedSessionIds) {
            this.publisher.emit({ type: 'scheduled-matured', sessionId })
        }
        return [...releasedSessionIds]
    }

    /**
     * Sessions whose deliverable immediate prompt is waiting for a process that is gone.
     *
     * `replayImmediateQueuedMessages` only reaches a session whose CLI is already attached, so a session whose process
     * died (crash, machine offline, upgrade) had rows nobody ever replayed until a person opened the chat. The hub tick
     * wakes these sessions itself; the wake brings the process back and its `session-alive` replays the rows.
     * Skip: an open-code clear gate, rows reserved by a probe, and sessions the caller holds (archived, stopped).
     */
    sessionsWithWaitingQueuedMessages(skipSessionIds: ReadonlySet<string>): string[] {
        const ids: string[] = []
        for (const sessionId of this.store.messages.listSessionsWithDeliverableQueuedMessages()) {
            if (skipSessionIds.has(sessionId)) continue
            if (this.store.isOpenCodeClearDeliveryGated(sessionId)) continue
            const waiting = this.store.messages.getImmediateQueuedLocalMessages(sessionId)
                .filter((msg) => !this.isDeliverySuppressed(sessionId, msg.localId))
            if (waiting.length > 0) ids.push(sessionId)
        }
        return ids
    }

    /**
     * Nudge the owning runner when a message just became deliverable but no
     * session-scoped socket is around to receive it. The hub cannot tell a
     * "session process is gone" from a "session process is alive but its
     * socket is reconnecting" — both leave the session room empty — so this
     * is best-effort: the runner relays the notification to the session
     * process (SIGUSR2), which forces an immediate reconnect attempt instead
     * of waiting out the socket.io reconnection backoff. Sessions without a
     * machineId (non-runner sessions) and runners whose machine socket is
     * also down simply fall back to the pre-existing recovery path: the
     * session socket's own reconnection, whose `session-alive` handshake
     * replays immediate queued messages.
     */
    private emitSessionWakeIfDisconnected(sessionId: string): void {
        // Optional chain: tests stub io without an adapter; without one there
        // is no session room to inspect, so the wake emit is simply skipped.
        const room = this.io.of('/cli').adapter?.rooms.get(`session:${sessionId}`)
        if (room && room.size > 0) {
            return
        }
        const machineId = (this.store.sessions.getSession(sessionId)?.metadata as Metadata | null)?.machineId
        if (!machineId) {
            return
        }
        this.io.of('/cli').to(`machine:${machineId}`).emit('session-wake', { sessionId })
    }
}
