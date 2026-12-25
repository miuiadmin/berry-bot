import { useCallback, useSyncExternalStore } from 'react'
import type { DecryptedMessage } from '@/types/api'
import { getMessageWindowState, subscribeMessageWindow } from '@/lib/message-window-store'
import { getSendFailure } from '@/lib/sendFailures'
import { useTranslation } from '@/lib/use-translation'
import type { QueuedRowActions } from '@/components/AssistantChat/queuedMessageActions'
import { ClockIcon, CrossIcon, EditIcon } from '@/components/AssistantChat/queuedRowParts'
import { DeliveryNotice, useDeliveryNotice, type DeliveryNoticeValue } from '../DeliveryNotice'
import { RefreshIcon } from '@/components/icons'
import { MessageActionButton } from './MessageActionButton'
import type { ReactNode } from 'react'

const NOOP_UNSUBSCRIBE = () => {}

/**
 * The row as the window holds it now, for as long as it is on its way to the agent or failed.
 * Subscribes only meanwhile: a delivered row costs nothing.
 */
export function usePendingMessageRow(
    sessionId: string | undefined,
    localId: string | null,
    active: boolean,
): DecryptedMessage | null {
    const subscribe = useCallback((listener: () => void) => (
        active && sessionId ? subscribeMessageWindow(sessionId, listener) : NOOP_UNSUBSCRIBE
    ), [sessionId, active])
    const getSnapshot = useCallback(() => {
        if (!active || !sessionId || !localId) return null
        for (const message of getMessageWindowState(sessionId).messages) {
            if (message.localId === localId) return message
        }
        return null
    }, [sessionId, localId, active])
    return useSyncExternalStore(subscribe, getSnapshot, () => null)
}

export type UserSendPhase = 'failed' | 'sending' | 'waiting'

/**
 * What the user needs to know about a row the agent does not have yet.
 *
 * A row is `sending` while its POST is on the wire, and still `sending` once the hub has it: until
 * the agent takes it, "sending" is the honest word. It is `waiting` only while the agent is working
 * on a turn that was already under way when the hub took it: useSendMessage marks such a row
 * `queued`, and then it does wait for that turn to end.
 *
 * The agent's being busy alone does not make a row wait. The hub reports a session as thinking
 * from the moment a prompt is queued on it (`markMessageQueued`), so a message sent while the
 * agent was free makes the session look busy the instant its request arrives. Nothing is ahead of
 * that message: to call it queued there would be to say it waits when it does not.
 */
export function getUserSendPhase(row: DecryptedMessage, agentBusy: boolean): UserSendPhase {
    if (row.status === 'failed') return 'failed'
    if (row.status !== 'queued' || !agentBusy) return 'sending'
    return 'waiting'
}

/** Accessible description for the icon next to an undelivered message. */
export function getUserSendStatusKey(row: DecryptedMessage, actions: QueuedRowActions, agentBusy: boolean): string {
    if (row.status === 'failed') return 'queuedMessages.failed'
    if (row.status !== 'sending') {
        // The hub has it. What is still unsettled about its delivery comes before where it waits.
        if (actions.waitingForCompaction) return 'queuedMessages.compactionPending'
        if (actions.deliveryPending) return 'queuedMessages.deliveryPending'
        if (actions.needsResolution) return 'queuedMessages.steerOutcomeUnknown'
        if (actions.steerPending) return 'queuedMessages.steerRequesting'
    }
    // It is not on its way at all, which comes before where it would wait.
    if (actions.parked) return 'queuedMessages.parked'
    return getUserSendPhase(row, agentBusy) === 'waiting' ? 'queuedMessages.waiting' : 'queuedMessages.sending'
}

export type UserSendStateProps = {
    sessionId: string
    row: DecryptedMessage
    actions: QueuedRowActions
    /** The agent is working: a message the hub took while it already was waits for its turn. */
    agentBusy: boolean
    /** Retries the failed send from its row. */
    onRetry?: () => void
}

/** The indicator is a sibling, not part of the bubble content selected for copying. */
export function UserBubbleRow({ state, children }: { state: UserSendStateProps | null; children: ReactNode }) {
    if (!state) return <>{children}</>
    return <PendingBubble state={state}>{children}</PendingBubble>
}

function PendingBubble({ state, children }: { state: UserSendStateProps; children: ReactNode }) {
    const notice = useDeliveryNotice(state.row, state.actions)
    return (
        <>
            <div className="flex w-full min-w-0 items-center justify-end gap-1 [&>.happy-user-bubble]:ml-0">
                <UserSendStatus {...state} notice={notice} />
                {children}
            </div>
            {notice ? <DeliveryNotice notice={notice} actions={state.actions} /> : null}
        </>
    )
}

function UserSendStatus({ sessionId, row, actions, agentBusy, onRetry, notice }: UserSendStateProps & {
    notice: DeliveryNoticeValue | null
}) {
    const { t } = useTranslation()
    const phase = getUserSendPhase(row, agentBusy)
    const key = notice
        ? (actions.needsResolution ? 'queuedMessages.steerOutcomeUnknown' : notice.key)
        : getUserSendStatusKey(row, actions, agentBusy)
    const failed = phase === 'failed'
    const reason = failed
        ? (actions.awaitingCancel ? t('queuedMessages.editAwaitingCancel') : getSendFailure(sessionId, row.localId))
        : null
    // The numbers in the notice's sentence belong to its key alone.
    const sentence = t(key, key === notice?.key ? notice.params : undefined)
    const label = reason ? `${sentence} · ${reason}` : sentence
    const oldUnsettled = key === 'queuedMessages.verifyOutcome' || key === 'queuedMessages.steerOutcomeUnknown'
    const spinning = !oldUnsettled && (key === 'queuedMessages.sending' || key === 'queuedMessages.deliveryPending'
        || key === 'queuedMessages.steerRequesting')
    return (
        <div data-testid="user-send-status" data-berry-share-action="true"
            data-phase={notice ? (actions.needsResolution || row.deliveryState === 'indeterminate' ? 'unsettled' : 'waiting') : phase} title={label}
            className="flex size-7 shrink-0 items-center justify-center text-[var(--app-hint)]">
            <span role="status" className="sr-only">{label}</span>
            {failed && onRetry && !actions.awaitingCancel ? (
                <button type="button" aria-label={t('queuedMessages.retry')} title={`${t('queuedMessages.retry')} · ${label}`}
                    onClick={onRetry} disabled={actions.retryPending}
                    className="flex size-7 shrink-0 items-center justify-center rounded-full text-red-500 hover:bg-red-500/10 focus-visible:ring-2 disabled:opacity-50">
                    <RefreshIcon className="size-4" />
                </button>
            ) : failed ? (
                <svg className="block h-3.5 w-3.5 shrink-0 text-red-500" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                    <circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeWidth="1.5" />
                    <path d="M8 4.75v4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                    <circle cx="8" cy="11.25" r="0.8" fill="currentColor" />
                </svg>
            ) : spinning ? (
                <svg className="size-4 animate-spin motion-reduce:animate-none" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                    <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.5" opacity="0.3" />
                    <path d="M14 8a6 6 0 0 0-6-6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                </svg>
            ) : <ClockIcon className="size-4" />}
        </div>
    )
}

/** Both retry buttons use the original row's callback and the same pending/cancel guards. */
export function FailedSendActions({ actions, onRetry }: UserSendStateProps) {
    const { t } = useTranslation()
    return (
        <>
            {!actions.fromTask ? (
                <MessageActionButton label={t('queuedMessages.dismissFailed')} disabled={!actions.canDismiss}
                    onClick={actions.dismiss} data-testid="user-send-cancel">
                    <CrossIcon />
                </MessageActionButton>
            ) : null}
            {onRetry && !actions.awaitingCancel ? (
                <MessageActionButton label={t('queuedMessages.retry')} disabled={actions.retryPending} onClick={onRetry}
                    className="text-red-500 hover:text-red-600">
                    <RefreshIcon className="size-3.5" />
                </MessageActionButton>
            ) : null}
        </>
    )
}

export function FailedEditAction({ actions }: UserSendStateProps) {
    const { t } = useTranslation()
    return actions.fromTask ? null : (
        <MessageActionButton label={t('queuedMessages.edit')} disabled={!actions.canEdit} onClick={actions.edit}>
            <EditIcon />
        </MessageActionButton>
    )
}
