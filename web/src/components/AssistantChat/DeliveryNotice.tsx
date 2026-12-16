import { useEffect, useState } from 'react'
import type { DecryptedMessage } from '@/types/api'
import { useTranslation } from '@/lib/use-translation'
import type { QueuedRowActions } from './queuedMessageActions'

const PICKUP_WAIT_MS = 60_000

/** Age changes presentation only. Never infer failure, pickup or permission to retry from time. */
export function useDeliveryNotice(row?: DecryptedMessage, actions?: QueuedRowActions) {
    const [now, setNow] = useState(Date.now)
    const eligible = row && row.invokedAt == null && row.status !== 'failed' && !actions?.parked && !actions?.waitingForCompaction
    const deadline = eligible ? Math.max(row.createdAt, row.scheduledAt ?? 0) + PICKUP_WAIT_MS : null
    useEffect(() => {
        if (deadline === null || now >= deadline) return
        const timer = window.setTimeout(() => setNow(Date.now()), Math.min(2_147_483_647, Math.max(0, deadline - Date.now())))
        return () => window.clearTimeout(timer)
    }, [deadline, now])
    if (!eligible || deadline === null) return null
    // What the agent answered, if it has been asked: a settled row says what is known instead of asking again.
    if (row.deliveryVerdict === 'held') return 'queuedMessages.deliveryHeld'
    if (row.deliveryVerdict === 'absent') return 'queuedMessages.deliveryAbsent'
    if (row.deliveryVerdict === 'unknown') return 'queuedMessages.deliveryUnknown'
    // An old fault's leftover row: the delivery state itself is what could not be made out.
    // Say so immediately — not after a pickup deadline that already passed long ago.
    if (row.deliveryState === 'indeterminate' && !row.deliveryPending) return 'queuedMessages.verifyOutcome'
    if (now < deadline) return null
    return row.deliveryState === 'indeterminate' || row.deliveryPending || row.id === row.localId || actions?.steerPending
        ? 'queuedMessages.verifyOutcome' : 'queuedMessages.awaitingPickup'
}

export function DeliveryNotice({ notice, actions }: {
    notice: NonNullable<ReturnType<typeof useDeliveryNotice>>
    actions?: QueuedRowActions
}) {
    const { t } = useTranslation()
    return (
        <div data-berry-share-action="true" className="mt-1 min-w-0 max-w-full text-xs leading-relaxed text-[var(--app-warning-text)] [overflow-wrap:anywhere]">
            <span role="status">{t(notice)} {t('queuedMessages.pickupGuidance')}</span>
            {actions?.checkDelivery ? (
                // The action now really asks and settles the row (`verify-delivery`); a row the agent already answered
                // says so in its own sentence, so pressing it again is idempotent rather than a repeat of the same hope.
                <button type="button" className="ml-1 min-h-9 max-w-full whitespace-normal text-[var(--app-link)] underline"
                    onClick={actions.checkDelivery}>{t('queuedMessages.checkDelivery')}</button>
            ) : null}
        </div>
    )
}
