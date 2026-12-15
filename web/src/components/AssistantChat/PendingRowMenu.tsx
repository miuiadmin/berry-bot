import * as Popover from '@radix-ui/react-popover'
import { useTranslation } from '@/lib/use-translation'
import type { QueuedRowActions } from './queuedMessageActions'
import { CrossIcon, EditIcon, SteerIcon } from './queuedRowParts'

/** One thing the row offers, opened on purpose: the same words and the same gating the pending
 *  panel's rows give it, so the two surfaces never disagree about what can be done. */
const MENU_ITEM_CLASS = 'flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs text-[var(--app-fg)] transition-colors hover:bg-[var(--app-subtle-bg)] disabled:cursor-not-allowed disabled:opacity-40'

/** Cancel is the one red item, and it is last (as it is on the line and in the panel). */
const MENU_CANCEL_CLASS = 'flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs text-red-500 transition-colors hover:bg-red-500/10 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent'

/**
 * What can be done with the message the thread shows on its way to the agent, behind one quiet
 * button at the end of its footer.
 *
 * The row's own look is the settled message's: a bubble and one actions row under it, with a small
 * pending indicator where the time will be. Nothing of what the row offers is drawn in that
 * footprint — a control that came and went with the send's state moved the row as it settled — so
 * the actions live here instead, opened on purpose. They are the same ones the pending panel's rows
 * show inline (`UserSendActions`, `WaitingRow`), read from the same `QueuedRowActions`, so whatever
 * a message may be given is reachable from the thread as well:
 *
 * - stopping a send still on this device's wire (`Cancel sending` — the request is aborted here and
 *   the hub told at once, by local id), or cancelling one the hub holds;
 * - taking the text back to edit it;
 * - steering it into the running turn, or sending a row the agent left parked;
 * - resolving a delivery whose outcome could not be made out;
 * - skipping a prompt a task sent.
 */
export function PendingRowMenu(props: { actions: QueuedRowActions }) {
    const { t } = useTranslation()
    const { actions } = props
    const cancelLabel = actions.failed
        ? t('queuedMessages.dismissFailed')
        : actions.fromTask
            ? t('queuedMessages.skipTaskPrompt')
            : actions.sending ? t('queuedMessages.cancelSending') : t('queuedMessages.cancel')
    const sendLabel = actions.resumeToSend ? t('queuedMessages.resumeAndSend') : t('queuedMessages.sendParked')
    return (
        <Popover.Root>
            <Popover.Trigger asChild>
                <button
                    type="button"
                    aria-label={t('queuedMessages.rowActions')}
                    title={t('queuedMessages.rowActions')}
                    data-testid="pending-row-menu"
                    className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--app-hint)] transition-colors hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)]"
                >
                    <span aria-hidden="true" className="text-sm leading-none font-semibold">⋯</span>
                </button>
            </Popover.Trigger>
            <Popover.Portal>
                <Popover.Content
                    side="bottom"
                    align="end"
                    sideOffset={4}
                    collisionPadding={8}
                    data-testid="pending-row-menu-content"
                    className="z-50 flex min-w-[11rem] flex-col gap-0.5 rounded-md border border-[var(--app-border)] bg-[var(--app-bg)] p-1 shadow-lg"
                >
                    {actions.needsResolution && !actions.fromTask && !actions.waitingForCompaction ? (
                        <button
                            type="button"
                            aria-label={t('queuedMessages.retryOutcome')}
                            title={t('queuedMessages.retryOutcome')}
                            disabled={actions.retryPending}
                            onClick={actions.retryOutcome}
                            className={MENU_ITEM_CLASS}
                        >
                            {/* The web's ↻: the font's own glyph, as on the row's line. */}
                            <span aria-hidden="true" className="text-sm leading-none font-semibold">↻</span>
                            {t('queuedMessages.retryOutcome')}
                        </button>
                    ) : null}
                    {actions.canSteer ? (
                        <button
                            type="button"
                            aria-label={t('queuedMessages.steer')}
                            title={t('queuedMessages.steer')}
                            disabled={actions.steerPending}
                            onClick={actions.steer}
                            className={MENU_ITEM_CLASS}
                        >
                            <SteerIcon />
                            {t('queuedMessages.steer')}
                        </button>
                    ) : null}
                    {actions.canDeliverNow ? (
                        <button
                            type="button"
                            aria-label={actions.parked ? sendLabel : t('queuedMessages.deliverNow')}
                            title={actions.parked ? sendLabel : t('queuedMessages.deliverNow')}
                            data-testid={actions.parked ? 'user-send-parked-send' : undefined}
                            disabled={actions.deliverNowPending}
                            onClick={actions.deliverNow}
                            className={MENU_ITEM_CLASS}
                        >
                            {/* Not on its way: the agent is free and left it in the queue (a stop), or the
                                session is not there to take it. It is sent from its row. */}
                            {actions.parked ? null : (
                                <span aria-hidden="true" className="text-sm leading-none font-semibold">↑</span>
                            )}
                            {actions.parked ? sendLabel : t('queuedMessages.deliverNow')}
                        </button>
                    ) : null}
                    {actions.fromTask ? null : (
                        <button
                            type="button"
                            aria-label={t('queuedMessages.edit')}
                            title={t('queuedMessages.edit')}
                            disabled={!actions.canEdit}
                            onClick={actions.edit}
                            className={MENU_ITEM_CLASS}
                        >
                            <EditIcon />
                            {t('queuedMessages.edit')}
                        </button>
                    )}
                    {actions.failed && actions.fromTask ? null : (
                        <button
                            type="button"
                            aria-label={cancelLabel}
                            title={cancelLabel}
                            data-testid="user-send-cancel"
                            disabled={actions.failed ? !actions.canDismiss : !actions.canCancel}
                            onClick={actions.failed ? actions.dismiss : actions.cancel}
                            className={MENU_CANCEL_CLASS}
                        >
                            <CrossIcon />
                            {cancelLabel}
                        </button>
                    )}
                </Popover.Content>
            </Popover.Portal>
        </Popover.Root>
    )
}
