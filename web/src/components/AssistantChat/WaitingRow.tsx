import type { DecryptedMessage } from '@/types/api'
import type { QueuedRowActions } from '@/components/AssistantChat/queuedMessageActions'
import { useTranslation } from '@/lib/use-translation'
import { getQueuedMessagePreview } from '@/lib/queuedMessageRules'
import { DeliveryNotice, useDeliveryNotice } from './DeliveryNotice'
import { FromTaskChip } from '@/components/AssistantChat/messages/user-bubble'
import {
    CANCEL_BUTTON_CLASS,
    ClockIcon,
    CrossIcon,
    EditIcon,
    ROW_BUTTON_CLASS,
    ROW_BUTTON_GROUP_CLASS,
    ROW_WORD_BUTTON_CLASS,
    SteerIcon,
} from '@/components/AssistantChat/queuedRowParts'

/**
 * One message waiting for the agent: a row of the pending panel. It has been sent, and cannot go
 * anywhere until the agent is free; the thread shows it only once it is on its way (see
 * placeWaitingMessages). Until then it is here, saying where it stands in the line.
 *
 * Edit takes its text back to the composer, cancel drops it; both are the actions the session
 * shares with the thread's waiting row (QueuedMessageActionsProvider), and so are Steer, Send now
 * and the resolution of a delivery that could not be made out. A prompt sent by a task is the
 * exception: the task tracks that row, so it offers only Skip. Outside a session there are none,
 * and the row only shows the message.
 *
 * A row that is parked is not waiting its turn: the agent is free and has not taken it (a stop),
 * or the session is not there. It says so, and its "send now" is a button in words.
 */
export function WaitingRow(props: { msg: DecryptedMessage; position: number; actions: QueuedRowActions | undefined }) {
    const { t } = useTranslation()
    const { msg, actions } = props
    const notice = useDeliveryNotice(msg, actions)
    const { text, attachmentNames } = getQueuedMessagePreview(msg)
    const fromTask = actions?.fromTask ?? false
    const cancelLabel = fromTask
        ? t('queuedMessages.skipTaskPrompt')
        : actions?.sending ? t('queuedMessages.cancelSending') : t('queuedMessages.cancel')
    // What is still unsettled about its delivery is said in place of where it stands.
    const unsettled = msg.deliveryState === 'indeterminate'
    const parked = actions?.parked === true
    const sendLabel = actions?.resumeToSend
        ? t('queuedMessages.resumeAndSend')
        : t('queuedMessages.sendParked')
    return (
        <li
            data-testid="pending-panel-row"
            data-berry-waiting-row="true"
            className="flex items-start gap-2 min-w-0 rounded-lg bg-[var(--app-secondary-bg)] px-3 py-2 shadow-sm"
        >
            <div className="flex-1 min-w-0">
                {fromTask ? (
                    <div className="mb-1">
                        <FromTaskChip label={t('queuedMessages.fromTask')} />
                    </div>
                ) : null}
                {text ? (
                    <span className="line-clamp-3 whitespace-pre-wrap break-words text-[var(--app-fg)]">
                        {text}
                    </span>
                ) : null}
                {actions?.steerPending && !unsettled && !notice ? (
                    <div className="mt-1 flex items-center gap-1 text-xs text-[var(--app-hint)]">
                        <svg className="h-3 w-3 shrink-0 animate-spin motion-reduce:animate-none" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                            <circle cx="12" cy="12" r="10" strokeOpacity="0.25" />
                            <path d="M12 2a10 10 0 0 1 10 10" />
                        </svg>
                        {t('queuedMessages.steerRequesting')}
                    </div>
                ) : null}
                {notice ? <DeliveryNotice notice={notice} actions={actions} /> : unsettled ? (
                    <div className={`mt-1 text-xs ${actions?.waitingForCompaction ? 'text-[var(--app-hint)]' : 'text-[var(--app-warning-text)]'}`}>
                        {t(actions?.waitingForCompaction
                            ? 'queuedMessages.compactionPending'
                            : actions?.deliveryPending
                                ? 'queuedMessages.deliveryPending'
                                : 'queuedMessages.steerOutcomeUnknown')}
                    </div>
                ) : (
                    <div className="mt-1 flex items-center gap-1 text-xs text-[var(--app-hint)]">
                        <ClockIcon />
                        <span data-testid={parked ? 'pending-row-parked' : undefined}>
                            {parked
                                ? t('queuedMessages.parked')
                                : props.position === 1
                                    ? t('queuedMessages.waiting')
                                    : t('queuedMessages.queuedPosition', { position: props.position })}
                        </span>
                    </div>
                )}
                {attachmentNames.length > 0 ? (
                    <div className={text || unsettled ? 'mt-1 flex flex-wrap gap-1' : 'flex flex-wrap gap-1'}>
                        {attachmentNames.map((name, index) => (
                            <span
                                key={`${name}-${index}`}
                                className="inline-flex max-w-full items-center gap-1 rounded-md bg-[var(--app-bg)] px-2 py-0.5 text-xs text-[var(--app-hint)]"
                                title={name}
                            >
                                <span aria-hidden="true">📎</span>
                                <span className="truncate">{name}</span>
                            </span>
                        ))}
                    </div>
                ) : null}
            </div>
            <div className={ROW_BUTTON_GROUP_CLASS}>
                {actions?.needsResolution && !fromTask && !actions.waitingForCompaction ? (
                    <button
                        type="button"
                        // The same primitive, named for what it is here: a row the agent proved it never received is
                        // resent by hand, and the hub still probes the agent before it re-sends.
                        aria-label={t(actions.retryLabelKey ?? 'queuedMessages.retryOutcome')}
                        title={t(actions.retryLabelKey ?? 'queuedMessages.retryOutcome')}
                        disabled={actions.retryPending}
                        onClick={actions.retryOutcome}
                        onMouseDown={(e) => e.preventDefault()}
                        className={ROW_BUTTON_CLASS}
                    >
                        <span aria-hidden="true" className="text-sm leading-none font-semibold">↻</span>
                    </button>
                ) : null}
                {actions?.canSteer ? (
                    <button
                        type="button"
                        aria-label={t('queuedMessages.steer')}
                        title={t('queuedMessages.steer')}
                        disabled={actions.steerPending}
                        onClick={actions.steer}
                        onMouseDown={(e) => e.preventDefault()}
                        className={ROW_BUTTON_CLASS}
                    >
                        <SteerIcon />
                    </button>
                ) : null}
                {actions?.canDeliverNow && parked ? (
                    <button
                        type="button"
                        aria-label={sendLabel}
                        title={sendLabel}
                        onClick={actions.deliverNow}
                        onMouseDown={(e) => e.preventDefault()}
                        className={ROW_WORD_BUTTON_CLASS}
                        data-testid="pending-row-parked-send"
                    >
                        {sendLabel}
                    </button>
                ) : actions?.canDeliverNow ? (
                    <button
                        type="button"
                        aria-label={t('queuedMessages.deliverNow')}
                        title={t('queuedMessages.deliverNow')}
                        disabled={actions.deliverNowPending}
                        onClick={actions.deliverNow}
                        onMouseDown={(e) => e.preventDefault()}
                        className={ROW_BUTTON_CLASS}
                    >
                        <span aria-hidden="true" className="text-sm leading-none font-semibold">↑</span>
                    </button>
                ) : null}
                {fromTask ? null : (
                    <button
                        type="button"
                        aria-label={t('queuedMessages.edit')}
                        title={t('queuedMessages.edit')}
                        disabled={!actions?.canEdit}
                        onClick={() => actions?.edit()}
                        onMouseDown={(e) => e.preventDefault()}
                        className={ROW_BUTTON_CLASS}
                    >
                        <EditIcon />
                    </button>
                )}
                <button
                    type="button"
                    aria-label={cancelLabel}
                    title={cancelLabel}
                    disabled={!actions?.canCancel}
                    onClick={() => actions?.cancel()}
                    onMouseDown={(e) => e.preventDefault()}
                    className={CANCEL_BUTTON_CLASS}
                >
                    <CrossIcon />
                </button>
            </div>
        </li>
    )
}
