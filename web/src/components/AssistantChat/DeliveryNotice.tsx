import { waitExpired, waitRemainingMs, waitUntil } from '@berry/protocol/wait'
import { useEffect, useState } from 'react'
import type { DecryptedMessage } from '@/types/api'
import { useTranslation } from '@/lib/use-translation'
import type { QueuedRowActions } from './queuedMessageActions'

const PICKUP_WAIT_MS = 60_000

/** Every verdict the protocol defines, and the sentence for it. Exhaustive by type: a sixth verdict fails to compile. */
const VERDICT_NOTICE_KEYS: Record<NonNullable<DecryptedMessage['deliveryVerdict']>, string> = {
    invoked: 'queuedMessages.pickupConfirmed',
    held: 'queuedMessages.deliveryHeld',
    absent: 'queuedMessages.deliveryAbsent',
    lost: 'queuedMessages.deliveryLost',
    unknown: 'queuedMessages.deliveryUnknown',
}

/** Age changes presentation only. Never infer failure, pickup or permission to retry from time. */
export function useDeliveryNotice(row?: DecryptedMessage, actions?: QueuedRowActions) {
    const [now, setNow] = useState(Date.now)
    const eligible = row && row.invokedAt == null && row.status !== 'failed' && !actions?.parked && !actions?.waitingForCompaction
    // The wait has a name and a deadline (`shared/src/wait.ts`): `waitExpired` says when it is over, and the timer only
    // wakes the component up — it never decides anything (2026-12-18 review: web had no wait vocabulary at all).
    const wait = eligible ? waitUntil('delivery:pickup', Math.max(row.createdAt, row.scheduledAt ?? 0) + PICKUP_WAIT_MS, 'settle') : null
    useEffect(() => {
        if (wait === null || waitExpired(wait, now)) return
        const timer = window.setTimeout(() => setNow(Date.now()), Math.min(2_147_483_647, waitRemainingMs(wait, Date.now())))
        return () => window.clearTimeout(timer)
    }, [wait, now])
    if (!eligible || wait === null) return null
    const unsupported = actions?.deliveryVerifyUnsupported === true
    // What the agent answered, if it has been asked: a settled row says what is known instead of asking again. One table,
    // typed by the protocol's own verdict union, so a new verdict cannot fall through to the old sentence
    // (docs/DELIVERY_ARCHITECTURE_RETROSPECTIVE.md, category D).
    // A session whose process cannot answer at all says so, rather than reporting the agent's silence as its opinion.
    if (row.deliveryVerdict === 'unknown' && unsupported) return 'queuedMessages.deliveryUnsupported'
    const verdictKey = row.deliveryVerdict ? VERDICT_NOTICE_KEYS[row.deliveryVerdict] : undefined
    if (verdictKey) return verdictKey
    // `lost`: the process that held it is gone — it may have run, and it is not resent unless a person resends it. Android
    // has said exactly this since 0.2.16 (`queued_delivery_lost`); this file dropped the verdict onto the old sentence.
    if (row.deliveryVerdict === 'lost') return 'queuedMessages.deliveryLost'
    // An old fault's leftover row: the delivery state itself is what could not be made out.
    // Say so immediately — not after a pickup deadline that already passed long ago.
    if (row.deliveryState === 'indeterminate' && !row.deliveryPending) {
        return unsupported ? 'queuedMessages.deliveryUnsupported' : 'queuedMessages.verifyOutcome'
    }
    if (!waitExpired(wait, now)) return null
    const unconfirmed = row.deliveryState === 'indeterminate' || row.deliveryPending || row.id === row.localId || actions?.steerPending
    if (!unconfirmed) return 'queuedMessages.awaitingPickup'
    return unsupported ? 'queuedMessages.deliveryUnsupported' : 'queuedMessages.verifyOutcome'
}

export function DeliveryNotice({ notice, actions }: {
    notice: NonNullable<ReturnType<typeof useDeliveryNotice>>
    actions?: QueuedRowActions
}) {
    const { t } = useTranslation()
    const isHeld = notice === 'queuedMessages.deliveryHeld'
    // Everything but "still a question" is settled: written as a complement so a new verdict cannot silently join the
    // rows that keep offering "check delivery" forever. The two actions a person can take stay on the settled verdicts.
    const settled = notice !== 'queuedMessages.verifyOutcome' && notice !== 'queuedMessages.awaitingPickup'
    const isResolvable = notice === 'queuedMessages.deliveryAbsent'
        || notice === 'queuedMessages.deliveryUnknown'
        || notice === 'queuedMessages.deliveryUnsupported'
        // A lost row is a case a person closes: it may have run, and resending is their call (`queuedMessages.deliveryLost`).
        || notice === 'queuedMessages.deliveryLost'
    return (
        <div
            data-berry-share-action="true"
            className={`mt-1 min-w-0 max-w-full text-xs leading-relaxed [overflow-wrap:anywhere] ${
                isHeld ? 'text-[var(--app-hint)]' : 'text-[var(--app-warning-text)]'
            }`}
        >
            <span role="status">
                {settled ? t(notice) : `${t(notice)} ${t('queuedMessages.pickupGuidance')}`}
            </span>
            {!settled && actions?.checkDelivery ? (
                // The action asks the live agent process (`verify-delivery`); once settled or unsupported, the row stops offering it.
                <button type="button" className="ml-1 min-h-9 max-w-full whitespace-normal text-[var(--app-link)] underline"
                    onClick={actions.checkDelivery}>{t('queuedMessages.checkDelivery')}</button>
            ) : null}
            {isResolvable && actions?.needsResolution && !actions.fromTask && !actions.waitingForCompaction ? (
                <button type="button" disabled={actions.retryPending}
                    className="ml-2 min-h-9 max-w-full whitespace-normal text-[var(--app-link)] underline disabled:opacity-40"
                    onClick={actions.retryOutcome}>{t('queuedMessages.resend')}</button>
            ) : null}
            {isResolvable && actions?.canCancel ? (
                <button type="button"
                    className="ml-2 min-h-9 max-w-full whitespace-normal text-[var(--app-link)] underline"
                    onClick={actions.cancel}>
                    {actions.fromTask ? t('queuedMessages.skipTaskPrompt') : t('queuedMessages.cancel')}
                </button>
            ) : null}
        </div>
    )
}
