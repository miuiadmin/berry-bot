import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { isObject, isSessionTaskMessageLocalId } from '@berry/protocol'
import type { AttachmentMetadata, DecryptedMessage } from '@/types/api'
import type { QueuedRowActions } from '@/components/AssistantChat/queuedMessageActions'
import { useWaitingPlacement } from '@/hooks/useQueuedMessages'
import { waitingRowKey } from '@/lib/pending-messages'
import { normalizeDecryptedMessage } from '@/chat/normalize'
import { useTranslation } from '@/lib/use-translation'
import { useOptionalQueuedMessageActions } from '@/components/AssistantChat/queuedMessageActions'
import { getUserBubbleClassName, FromTaskChip, UserBubbleContent } from '@/components/AssistantChat/messages/user-bubble'
import { MessageAttachments } from '@/components/AssistantChat/messages/MessageAttachments'
import { getUserSendPhase, UserBubbleRow } from '@/components/AssistantChat/messages/UserSendState'
import { SuppressReplyLightContext, ThinkingIndicator } from './ThinkingIndicator'
import { useDeliveryNotice } from './DeliveryNotice'
import { PendingRowMenu } from '@/components/AssistantChat/PendingRowMenu'

/** What a row offers outside a session (a test that renders it on its own): its state, and a menu whose every
 *  item is gated off — nothing to click that does anything. */
const NO_ACTIONS: QueuedRowActions = {
    fromTask: false,
    sending: true,
    failed: false,
    awaitingCancel: false,
    canCancel: false,
    cancel: () => {},
    canDismiss: false,
    dismiss: () => {},
    canEdit: false,
    edit: () => {},
    canSteer: false,
    steer: () => {},
    steerPending: false,
    canDeliverNow: false,
    deliverNow: () => {},
    deliverNowPending: false,
    parked: false,
    resumeToSend: false,
    needsResolution: false,
    waitingForCompaction: false,
    deliveryPending: false,
    retryOutcome: () => {},
    retryPending: false,
}

/** Every message the user sends passes through this list; this only keeps the remembered ones from growing for ever. */
const DRAWN_KEEP = 32

/** The last `keep` of them, in the order they came. */
function keepLast(keys: Set<string>, keep: number): Set<string> {
    for (const key of keys) {
        if (keys.size <= keep) break
        keys.delete(key)
    }
    return keys
}

function PendingUserMessage(props: {
    row: DecryptedMessage
    sessionId: string
    agentBusy: boolean
    arrived: boolean
    awaitingReply: boolean
    actions: QueuedRowActions
    /** Set once the row is in the list: the thread follows its tail and plays the row's arrival. */
    onShown: (row: HTMLDivElement) => void
}) {
    const rowRef = useRef<HTMLDivElement>(null)
    useLayoutEffect(() => {
        if (rowRef.current) props.onShown(rowRef.current)
    }, [props.onShown])
    const { row, actions } = props
    const { t } = useTranslation()
    const { text, attachments } = readUserContent(row)
    const fromTask = isSessionTaskMessageLocalId(row.localId)
    const sendState = {
        sessionId: props.sessionId, row, actions, agentBusy: props.agentBusy,
    }
    // Whether the message arrived, decided once, as this row was first drawn: the thread animates it
    // through this attribute (see HappyThread), which stays for as long as the row does.
    const [arrived] = useState(() => props.arrived)
    return (
        <div
            ref={rowRef}
            className="happy-message flex min-w-0 w-full max-w-full overflow-x-hidden flex-col items-end scroll-mt-4"
            data-berry-message-role="user"
            data-berry-pending-row="true"
            data-berry-local-send={arrived ? 'true' : undefined}
            data-berry-send-phase={getUserSendPhase(row, props.agentBusy)}
        >
            <UserBubbleRow state={sendState}>
                <div className={getUserBubbleClassName(row.status)}>
                    {fromTask ? (
                        <div className="mb-1.5">
                            <FromTaskChip label={t('queuedMessages.fromTask')} />
                        </div>
                    ) : null}
                    <div className="min-w-0">
                        {text.length > 0 ? <UserBubbleContent text={text} /> : null}
                        {attachments.length > 0 ? (
                            // A preview the page left out is fetched by the hub's row id, which a send still on this device has not got.
                            <MessageAttachments
                                attachments={attachments}
                                messageId={row.id === row.localId ? undefined : row.id}
                            />
                        ) : null}
                    </div>
                </div>
            </UserBubbleRow>
            <div className={`mt-1 flex h-5 items-center gap-1 justify-end${props.awaitingReply ? ' w-full' : ''}`} data-berry-pending-footer="true">
                {props.awaitingReply ? <ThinkingIndicator className="mr-auto px-1" /> : null}
                <PendingRowMenu actions={actions} />
            </div>
        </div>
    )
}

/** The words and files of a user row, whatever shape the hub stores them in. */
function readUserContent(row: DecryptedMessage): { text: string; attachments: AttachmentMetadata[] } {
    const normalized = normalizeDecryptedMessage(row)
    if (normalized?.role !== 'user') return { text: '', attachments: [] }
    // The hub sends the translated text to the agent. Keep what the user typed in the bubble,
    // as in HappyUserMessage, so the echoed body does not rewrap while the message is on its way.
    const translatedFrom = isObject(normalized.meta) ? normalized.meta.translatedFrom : undefined
    const text = typeof translatedFrom === 'string' ? translatedFrom : normalized.content.text
    return { text, attachments: normalized.content.attachments ?? [] }
}

/**
 * The message on its way to the agent, drawn after the thread's own messages in the same list.
 *
 * The row is the settled message's shape from the moment it leaves the composer: the same bubble
 * body, and under it the one actions row the message's time and actions take once the agent has it
 * — the same height, the same place — so nothing of the row moves as it is processed. While it is
 * on its way the indicator sits to the left of the bubble; what can
 * be done with it — stopping the send, taking the text back, steering, sending a parked row — is
 * behind the menu at the row's end (PendingRowMenu), opened on purpose rather than drawn in the
 * row's footprint, where it came and went with the send's state.
 *
 * It is there only while the agent is free to take it: from the moment it leaves the composer it is
 * part of the conversation, the last thing said, until the agent takes it. While the agent is
 * working, a message sent now cannot go anywhere until the turn ends, so it is not drawn here: it
 * waits in the pending panel (PendingPanel), with the ones typed behind another message and the
 * ones scheduled for later, and rises into the thread if the agent turns free before taking it
 * (the rule is `placeWaitingMessages`). A message that is already here stays until the agent takes
 * it, whatever the agent does in the meantime.
 *
 * There is never more than one. A message typed while another is on its way takes this place when
 * the one before it is taken; only then does it leave for the agent (useSendMessage keeps them in
 * that order).
 *
 * It is not a thread message. The thread holds what the agent already has; a message still on its
 * way would otherwise be taken for the last thing said while the agent works, and read as the
 * start of the next answer.
 *
 * A message that was not waiting when the conversation opened, and has not been drawn here before,
 * has just arrived: it fades in where it lands (see HappyThread). What was already waiting, or was
 * drawn here before (a row the window drops for a tick and puts back), does not.
 */
export function PendingUserMessages(props: {
    children?: ReactNode
    liveTail?: boolean
    sessionId: string
    agentBusy: boolean
    /** A waiting row was just drawn in the thread. */
    onRowShown?: (row: HTMLElement) => void
}) {
    const { inThread: head } = useWaitingPlacement(props.sessionId, props.agentBusy)
    // Read here, in the component that also reads the rows, so a change to either re-reads both:
    // a row acted on and its actions must never be a render apart.
    const queuedActions = useOptionalQueuedMessageActions()

    // Which messages have been drawn here, and whether any commit has happened yet. One that is new
    // here has just arrived: typed while nothing else was on its way, or it has just left the
    // pending panel, be it that the one before it was taken or that the agent turned free. Either
    // way it rises into the thread. What was already waiting when the conversation opened, or was
    // drawn here before, does not: a row the window drops for a tick and puts back must not arrive
    // twice. Kept through an effect, not written while rendering, so a render that is run again
    // gives the same answer.
    const drawnRef = useRef<{ committed: boolean; keys: ReadonlySet<string> }>({ committed: false, keys: new Set() })
    const drawn = drawnRef.current
    const headKey = head ? waitingRowKey(head) : null
    const arrived = headKey !== null && drawn.committed && !drawn.keys.has(headKey)
    useEffect(() => {
        drawnRef.current = {
            committed: true,
            keys: headKey === null ? drawn.keys : keepLast(new Set([...drawn.keys, headKey]), DRAWN_KEEP),
        }
    }, [headKey])

    const actions = head ? queuedActions?.row(head) ?? NO_ACTIONS : NO_ACTIONS
    const notice = useDeliveryNotice(head ?? undefined, actions)
    // Only a fresh direct send from this view can anticipate a response. A
    // restored queue, a later follow-up, or a parked task never starts a light.
    const direct = useRef<string | null>(null)
    const justSent = arrived && !props.agentBusy && head?.status === 'sending'
    const ownsTail = headKey !== null && (justSent || direct.current === headKey)
    const awaitingReply = Boolean(props.liveTail !== false && head && ownsTail
        && (head.status === 'sending' || head.status === 'sent') && head.scheduledAt == null && !isSessionTaskMessageLocalId(head.localId)
        && !notice && !actions.awaitingCancel && !actions.parked && !actions.waitingForCompaction
        && !actions.needsResolution && !queuedActions?.sessionOffline && head.deliveryState !== 'indeterminate')
    useLayoutEffect(() => {
        direct.current = ownsTail ? headKey : null
    }, [ownsTail, headKey])
    return (
        <SuppressReplyLightContext.Provider value={ownsTail || props.liveTail === false}>
            {props.children}
            {head ? (
                <PendingUserMessage
                    key={headKey}
                    row={head}
                    sessionId={props.sessionId}
                    agentBusy={props.agentBusy}
                    arrived={arrived}
                    awaitingReply={awaitingReply}
                    actions={actions}
                    onShown={props.onRowShown ?? noop}
                />
            ) : null}
        </SuppressReplyLightContext.Provider>
    )
}

function noop() {}
