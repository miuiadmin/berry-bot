import { waitExpired, waitRemainingMs, waitUntil } from '@berry/protocol/wait'
import { useEffect, useState } from 'react'
import type { DecryptedMessage } from '@/types/api'
import { useTranslation } from '@/lib/use-translation'
import { promptWaitNextChangeAt, promptWaitNotice, type PromptWaitNotice } from '@/lib/promptWait'
import { useOptionalQueuedMessageActions, type QueuedRowActions } from './queuedMessageActions'

const PICKUP_WAIT_MS = 60_000

/** Every verdict the protocol defines, and the sentence for it. Exhaustive by type: a sixth verdict fails to compile. */
const VERDICT_NOTICE_KEYS: Record<NonNullable<DecryptedMessage['deliveryVerdict']>, string> = {
    invoked: 'queuedMessages.pickupConfirmed',
    held: 'queuedMessages.deliveryHeld',
    absent: 'queuedMessages.deliveryAbsent',
    lost: 'queuedMessages.deliveryLost',
    unknown: 'queuedMessages.deliveryUnknown',
}

/** What a row says of its delivery: a sentence's key, and the numbers in it. */
export type DeliveryNoticeValue = PromptWaitNotice

/** Age changes presentation only. Never infer failure, pickup or permission to retry from time. */
export function useDeliveryNotice(row?: DecryptedMessage, actions?: QueuedRowActions): DeliveryNoticeValue | null {
    const [now, setNow] = useState(Date.now)
    // What the hub says the session's queue is waiting for, shared by every row of the session. Undefined on a hub
    // that does not say: then, and only then, does the row fall back to reading its own age below.
    const promptWait = useOptionalQueuedMessageActions()?.promptWait
    const eligible = row && row.invokedAt == null && row.status !== 'failed' && !actions?.parked && !actions?.waitingForCompaction
    // The wait has a name and a deadline (`shared/src/wait.ts`): `waitExpired` says when it is over, and the timer only
    // wakes the component up — it never decides anything (2026-12-18 review: web had no wait vocabulary at all).
    const wait = eligible ? waitUntil('delivery:pickup', Math.max(row.createdAt, row.scheduledAt ?? 0) + PICKUP_WAIT_MS, 'settle') : null
    useEffect(() => {
        if (wait === null || waitExpired(wait, now)) return
        const timer = window.setTimeout(() => setNow(Date.now()), Math.min(2_147_483_647, waitRemainingMs(wait, Date.now())))
        return () => window.clearTimeout(timer)
    }, [wait, now])
    // The hub's account of the wait changes its words at moments known in advance — a silence growing past what is borne
    // quietly, a hand-over taking too long — and in its number every minute. The timer wakes the row for those; it
    // decides nothing either (`lib/promptWait.ts` does, from what the hub said).
    const waitChangeAt = eligible && promptWait ? promptWaitNextChangeAt(promptWait, now) : null
    useEffect(() => {
        if (waitChangeAt === null) return
        const timer = window.setTimeout(() => setNow(Date.now()), Math.max(1, Math.min(2_147_483_647, waitChangeAt - Date.now())))
        return () => window.clearTimeout(timer)
    }, [waitChangeAt])
    if (!eligible || wait === null) return null
    const unsupported = actions?.deliveryVerifyUnsupported === true
    // What the agent answered, if it has been asked: a settled row says what is known instead of asking again. One table,
    // typed by the protocol's own verdict union, so a new verdict cannot fall through to the old sentence
    // (docs/DELIVERY_ARCHITECTURE_RETROSPECTIVE.md, category D).
    // A session whose process cannot answer at all says so, rather than reporting the agent's silence as its opinion.
    if (row.deliveryVerdict === 'unknown' && unsupported) return { key: 'queuedMessages.deliveryUnsupported' }
    const verdictKey = row.deliveryVerdict ? VERDICT_NOTICE_KEYS[row.deliveryVerdict] : undefined
    if (verdictKey) return { key: verdictKey }
    // `lost`: the process that held it is gone — it may have run, and it is not resent unless a person resends it. Android
    // has said exactly this since 0.2.16 (`queued_delivery_lost`); this file dropped the verdict onto the old sentence.
    if (row.deliveryVerdict === 'lost') return { key: 'queuedMessages.deliveryLost' }
    // An old fault's leftover row: the delivery state itself is what could not be made out.
    // Say so immediately — not after a pickup deadline that already passed long ago.
    if (row.deliveryState === 'indeterminate' && !row.deliveryPending) {
        return { key: unsupported ? 'queuedMessages.deliveryUnsupported' : 'queuedMessages.verifyOutcome' }
    }
    // A prompt the hub holds in the session's queue: what it waits for is the hub's to say, and it says it from the
    // moment the prompt is queued. Said at once — before this (0.2.77) the row guessed from its age, and after a minute
    // every waiting prompt read "the agent has not confirmed receipt — if stuck, restart the session" (2026-12-25: one
    // read it for nineteen minutes behind a turn that was working the whole time). A steer is not a queued prompt.
    if (promptWait && !actions?.steerPending && !row.deliveryPending) return promptWaitNotice(promptWait, now)
    if (!waitExpired(wait, now)) return null
    // A row the hub holds keeps its seq even when its id is the client's own
    // (queued prompts are stored that way): only a row without one is still
    // unconfirmed here.
    const unconfirmed = row.deliveryState === 'indeterminate' || row.deliveryPending || row.seq == null || actions?.steerPending
    if (!unconfirmed) return { key: 'queuedMessages.awaitingPickup' }
    return { key: unsupported ? 'queuedMessages.deliveryUnsupported' : 'queuedMessages.verifyOutcome' }
}

export function DeliveryNotice({ notice, actions }: {
    notice: DeliveryNoticeValue
    actions?: QueuedRowActions
}) {
    const { t } = useTranslation()
    const isHeld = notice.key === 'queuedMessages.deliveryHeld'
    // Everything but "still a question" is settled: written as a complement so a new verdict cannot silently join the
    // rows that keep offering "check delivery" forever. The two actions a person can take stay on the settled verdicts.
    // What the hub says a prompt waits for is settled too, in its own words: the guidance below belongs to the two
    // sentences that still ask.
    const settled = notice.key !== 'queuedMessages.verifyOutcome' && notice.key !== 'queuedMessages.awaitingPickup'
    const isResolvable = notice.key === 'queuedMessages.deliveryAbsent'
        || notice.key === 'queuedMessages.deliveryUnknown'
        || notice.key === 'queuedMessages.deliveryUnsupported'
        // A lost row is a case a person closes: it may have run, and resending is their call (`queuedMessages.deliveryLost`).
        || notice.key === 'queuedMessages.deliveryLost'
    return (
        <div
            data-berry-share-action="true"
            className={`mt-1 min-w-0 max-w-full text-xs leading-relaxed [overflow-wrap:anywhere] ${
                isHeld ? 'text-[var(--app-hint)]' : 'text-[var(--app-warning-text)]'
            }`}
        >
            <span role="status">
                {settled ? t(notice.key, notice.params) : `${t(notice.key)} ${t('queuedMessages.pickupGuidance')}`}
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
