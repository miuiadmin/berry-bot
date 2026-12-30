import { ApiError } from '@/api/client'
import type { AttachmentMetadata, DecryptedMessage } from '@/types/api'
import { isSendAborted } from '@/lib/abortedSends'
import { getMessageWindowState } from '@/lib/message-window-store'
import { isQueuedOperationPending } from '@/lib/queued-edit-recovery'
import type { MessageDeliveryMode } from '@berry/protocol'
import { deadlinePassed } from '@berry/protocol/wait'
import type { DraftWrites } from '@/lib/clearDraftsAfterSend'

export type SendMessageInput = {
    sessionId: string
    text: string
    localId: string
    createdAt: number
    attachments?: AttachmentMetadata[]
    scheduledAt?: number | null
    deliveryMode: MessageDeliveryMode
    /** The session was live when the send started, so no resume step ran. */
    live: boolean
    /** What the draft stores had written when this send left the composer (clearDraftsAfterSend). */
    draftWrites: DraftWrites[]
}

/**
 * How long a POST may go without an answer before it is given up on here. Its request is stopped,
 * its row says it was not sent, with a retry, and the wire is free for what was typed behind it.
 *
 * What became of the message is not known at that point: the hub may be holding the request still.
 * So the row is not handed back to the composer, to be sent again as another message — a retry of it
 * goes out under the same id, which the hub takes as the same message — and should the hub's echo of
 * the row turn up after all, the row is set right (`rightEchoedFailedRows`).
 */
export const SEND_WATCHDOG_MS = 10_000
export const SEND_WATCHDOG_MAX_MS = 60_000
const SMALL_TEXT_PAYLOAD_BYTES = 32 * 1024
const payloadEncoder = new TextEncoder()

/**
 * Computes the send watchdog budget based on serialized message payload size.
 * Small plain-text sends stay at the base 10s budget; larger messages or sends
 * with attachment metadata relax linearly at +1s per 32 KiB up to 60s so slow
 * uplinks do not repeatedly kill legitimate uploads in a retry loop.
 */
export function computeSendWatchdogMs(text: string, attachments?: AttachmentMetadata[]): number {
    const hasAttachments = Array.isArray(attachments) && attachments.length > 0
    const payloadBytes = payloadEncoder.encode(
        hasAttachments ? JSON.stringify({ text, attachments }) : text
    ).byteLength
    if (!hasAttachments && payloadBytes <= SMALL_TEXT_PAYLOAD_BYTES) {
        return SEND_WATCHDOG_MS
    }
    const payloadKB = payloadBytes / 1024
    return Math.min(SEND_WATCHDOG_MAX_MS, SEND_WATCHDOG_MS + Math.ceil(payloadKB / 32) * 1_000)
}

export type SendMessageAcceptance = {
    attemptId: string
}

type BlockedReason = 'no-api' | 'no-session' | 'pending' | 'outbox-full'

/**
 * Information about a send that the underlying mutation rejected.
 *
 * Surfaced via the `onError` option so the consumer can keep the typed
 * text in the composer (composer must NOT clear on 4xx/5xx or network
 * failure) and render an inline affordance.
 *
 * - `sessionId` is the session the failed send was actually targeting
 *   (post-`resolveSessionId`).  Inactive-session resume can resolve a
 *   target id, kick off async navigation, and then have the POST fail
 *   before navigation completes; without this id the consumer would
 *   restore the text into the wrong composer (the old session) and the
 *   sessionId-change effect would clear it again.
 * - `text` is the original input the user typed, captured before the
 *   mutation cleared the composer.
 * - `error` is the raw thrown value (typically `Error`) so the consumer
 *   can inspect status / message.
 * - `scheduledAt` is the absolute epoch-ms the send was bound for, or
 *   null for an immediate send.  Carried through so a failed scheduled
 *   send can be restored as a scheduled send instead of silently
 *   downgrading to immediate -- `SessionChat.handleSend` clears the
 *   pendingSchedule the moment the mutation is accepted, so without
 *   this the schedule is gone by the time onError fires.
 * - `deliveryMode` is the resolved durable intent for this exact send. Retry
 *   recovery retains queue, while turn-scoped steer safely degrades to queue
 *   because the original Pi generation can no longer be proven.
 *
 * Fired for sends of an inactive session (text and attachments alike when the
 * session was live and the hub answered `session_inactive`, attachments
 * otherwise) and for a resume that failed before any POST. A failed send to a
 * live session does not come through here: its row stays in the thread as a
 * failed bubble with a retry (see `isActive`). One more pre-mutation case: a
 * send the outbox could not durably take (storage full or blocked), whose text
 * this carries back so the composer keeps it and whose request never left.
 */
/**
 * The page would not start this send because an earlier one is still its own to finish: on an inactive
 * session the resume of the first has not come back yet, so the second waits rather than racing it. The
 * message is handed back to the composer with this reason (see `SendErrorInfo`) — the composer clears on
 * submit, so a refusal that said nothing would be a message the user has to type again.
 */
export class SendStillOnItsWay extends Error {
    readonly code = 'still_on_its_way' as const
    constructor() {
        super('A previous message is still on its way')
    }
}

export type SendErrorInfo = {
    sessionId: string
    text: string
    error: unknown
    scheduledAt: number | null
    deliveryMode: MessageDeliveryMode
    /** True only after the message mutation was started. */
    mutationStarted: boolean
    /**
     * The local id of the row that went up for this send, when one did. The text is handed back
     * to the composer on the strength of this error; a composer that cannot take it (it holds a
     * draft) has the row kept as a failed one instead (`keepFailedSend`).
     */
    localId: string | null
}

export type ResolvedSession = {
    sessionId: string
    /** True after an inactive-session resume, even when the hub returns the same id. */
    resumed: boolean
}

export type SessionResolution = {
    attachments?: AttachmentMetadata[]
    /** Transfer moved hidden drafts; wait for the active composer to hydrate/re-upload. */
    deferUntilDraftHydrated?: boolean
}

export type SessionResolvedContext = {
    text: string
    attachments?: AttachmentMetadata[]
}

export type UseSendMessageOptions = {
    resolveSessionId?: (sessionId: string) => Promise<ResolvedSession>
    onSessionResolved?: (
        sessionId: string,
        context: SessionResolvedContext,
    ) => void | Promise<void | SessionResolution>
    onBlocked?: (reason: BlockedReason) => void
    /**
     * The hub took the message. `sent` says what the draft stores had written when the send left
     * the composer, so that a draft stored since (a follow-up typed while the request was out)
     * is not cleared with the message's own.
     */
    onSuccess?: (sessionId: string, sent: readonly DraftWrites[]) => void
    onError?: (info: SendErrorInfo) => void
    isSessionThinking?: boolean
    /**
     * The session is live, so a send needs no resume step and the hub is the
     * only thing between the composer and the thread. That changes three things:
     *
     * - The composer is never locked by a POST in flight (`isComposerLocked`),
     *   so the next message can be typed straight away. Every row goes up the
     *   moment it is sent — in the thread while the agent is free to take it,
     *   in the pending panel while the agent is working (placeWaitingMessages) —
     *   and one message is on its way to the agent at a time: the next one is
     *   posted once the agent has taken the one before it (see
     *   SEND_ORDERING_GRACE_MS for the one limit on that wait).
     * - A send the user cancels while its POST is in flight is stopped here
     *   (`cancelSending`).
     * - A failed send keeps its row in the thread as a failed bubble with a
     *   retry, instead of handing its text back to the composer: by then the
     *   composer may well hold the next message.
     */
    isActive?: boolean
}

/** Create an optimistic message for display. Extracted as an extension point
 *  so a future floating-UI PR can route queued messages to a separate area. */
export function createOptimisticMessage(input: SendMessageInput, status: 'queued' | 'sending' | 'failed'): DecryptedMessage {
    return {
        id: input.localId,
        seq: null,
        localId: input.localId,
        content: {
            role: 'user',
            content: {
                type: 'text',
                text: input.text,
                attachments: input.attachments
            },
            meta: {
                deliveryMode: input.deliveryMode,
            },
        },
        createdAt: input.createdAt,
        // Explicit null so the strict-null queued check matches. A pre-V8 hub
        // response that omits the field entirely (`undefined`) is treated as
        // already-invoked and drawn as a message the agent has, not one still waiting.
        invokedAt: null,
        scheduledAt: input.scheduledAt ?? null,
        status,
        originalText: input.text,
    }
}

export function findMessageByLocalId(
    sessionId: string,
    localId: string,
): DecryptedMessage | null {
    const state = getMessageWindowState(sessionId)
    for (const message of state.messages) {
        if (message.localId === localId) return message
    }
    return null
}

/** Pull attachments off a stored optimistic user message.  The schema types
 *  `content` as `unknown`, so this is a defensive narrow: we accept only the
 *  exact shape `createOptimisticMessage` produces (`role: 'user'`, text-typed
 *  content, attachments array) and return undefined otherwise.  Used by
 *  retryMessage so an attachment send retried from the failed-bubble button
 *  re-fires with its attachments instead of becoming a text-only send. */
export function getMessageAttachments(message: DecryptedMessage): AttachmentMetadata[] | undefined {
    const content = message.content as unknown
    if (
        typeof content !== 'object' ||
        content === null
    ) {
        return undefined
    }
    const outer = content as { role?: unknown; content?: unknown }
    if (outer.role !== 'user') return undefined
    const inner = outer.content as { type?: unknown; attachments?: unknown } | null
    if (!inner || inner.type !== 'text') return undefined
    if (!Array.isArray(inner.attachments) || inner.attachments.length === 0) {
        return undefined
    }
    return inner.attachments as AttachmentMetadata[]
}

/** Read the durable delivery intent from an optimistic or failed user row.
 * Old rows predate the field, and the cross-layer compatibility rule is that
 * absence means ordinary queued delivery. */
export function getMessageDeliveryMode(message: DecryptedMessage): MessageDeliveryMode {
    const content = message.content as unknown
    if (typeof content !== 'object' || content === null) return 'queue'
    const meta = (content as { meta?: unknown }).meta
    if (typeof meta !== 'object' || meta === null) return 'queue'
    return (meta as { deliveryMode?: unknown }).deliveryMode === 'steer'
        ? 'steer'
        : 'queue'
}

/**
 * How long a message typed behind another one waits for the agent to take that
 * other one before it is posted anyway.
 *
 * The CLI hands the agent every prompt waiting in its queue as one turn. Posted
 * back to back, two quick messages can both be in that queue before the turn
 * starts, and reach the agent as a single prompt. So the second waits until the
 * first is taken. It does not wait for ever: with the agent busy on an earlier
 * turn the first may not be taken for minutes, and a message that exists only
 * on this device is one closed tab from gone. After this long it is posted and
 * waits in the hub's queue instead, as it always did.
 */
export const SEND_ORDERING_GRACE_MS = 2_000

/** A send due at a time still ahead: it is not on its way to the agent now. */
export function isScheduledAhead(input: SendMessageInput): boolean {
    return input.scheduledAt != null && !deadlinePassed(input.scheduledAt, Date.now())
}

/**
 * Whether nothing more waits on the message at the front of the order: the agent
 * took it, it can never be given, or it was dropped or cancelled and the hub has
 * answered for the cancel. A cancel in flight is not settled until then, since
 * the row the device dropped may still be on its way to the hub.
 */
export function frontIsSettled(front: { sessionId: string; localId: string }): boolean {
    const row = findMessageByLocalId(front.sessionId, front.localId)
    if (row) {
        return row.invokedAt != null || row.status === 'failed'
    }
    // A row that went without a trace is settled — unless a cancel or an edit of it is still out,
    // which removes the row before the hub has answered and puts it back if the hub refuses.
    return !isSendAborted(front.sessionId, front.localId) && !isQueuedOperationPending(front.sessionId)
}

/** The hub refused the send because the session is no longer live. */
export function isSessionInactiveError(error: unknown): boolean {
    return error instanceof ApiError && error.status === 409 && error.code === 'session_inactive'
}

/**
 * The sends of one session, in order, kept outside any component.
 *
 * Every mount of the session's page works through the same one. A page unmounted with a POST still
 * outstanding keeps draining through it, and a page opened meanwhile queues behind what is already
 * there instead of starting with what looks like a free wire. Held in the hook's own refs, a second
 * mount knew nothing of the first one's queue and its first send could reach the hub ahead of a
 * message typed before it. It is plain state, not React's: it changes while no page is mounted.
 */
export type SendPipeline = {
    /** The POST on the wire, if any; `repeated` when an earlier request of the same message may have reached the hub. */
    inflight: { sessionId: string; localId: string; controller: AbortController; repeated: boolean } | null
    /**
     * Sends typed and not posted yet, in the order they were typed — and, at the head of them, the sends
     * a page mounted for the session found in the outbox and sends again, in their order: they go out
     * ahead of anything typed since (`dispatchSend`, `sentAgain`).
     */
    queued: SendMessageInput[]
    /**
     * The sends a page of this session found in the outbox and is still asking the hub about. While any
     * is, nothing else is posted: a message typed meanwhile does not go out ahead of what was sent before
     * it. Each recovery has its own, so that one left behind by a page that went does not let go of the
     * hold of the one after it.
     */
    recovery: { left: number } | null
    /** The message the queue is waiting on the agent to take before the next one is posted. */
    front: { sessionId: string; localId: string } | null
    frontCleanup: (() => void) | null
    /** Local ids handed to a mutation and not settled yet. */
    posting: Map<string, string>
    /** Sends the user cancelled in flight; their settlement has nothing left to do. */
    userAborted: Set<string>
    /** Sends handed to a mutation whose request has not started yet (it starts a few ticks later). */
    starting: Map<string, SendMessageInput>
    /** Runs a send through the mutation of the page mounted last, which goes on working after that page is gone. */
    mutate: ((input: SendMessageInput) => void) | null
    /** Moved whenever the pipeline starts or stops having a send on its hands. */
    version: number
    listeners: Set<() => void>
    /** How many pages of the session are mounted on it. */
    mounts: number
    /**
     * How the page mounted last is told of a send that failed and whose text is handed back to the
     * composer. The page that sent it may be gone by then, and another one there in its place.
     */
    reportError: ((info: SendErrorInfo) => void) | null
    /**
     * Retries whose files lost their previews, fetching them back before the send goes out, by
     * local id. Until then the retry has not started: a cancel makes it the failed row it was.
     */
    hydrating: Map<string, SendMessageInput>
    /**
     * The page went out with a send of this pipeline on the wire, and its request died with it
     * (see `settleAfterGoingAway`). Should the same page be brought back as it was, what it still
     * holds in memory for the session is let go of, and the outbox is dealt with afresh.
     */
    leftOnTheWay: boolean
}

