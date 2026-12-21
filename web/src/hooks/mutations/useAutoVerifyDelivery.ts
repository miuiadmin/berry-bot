import { useEffect, useRef } from 'react'
import type { ApiClient } from '@/api/client'
import { getMessageWindowState, subscribeMessageWindow } from '@/lib/message-window-store'
import { checkQueuedDelivery } from '@/hooks/mutations/useCancelQueuedMessage'

/**
 * How long to wait before asking the hub about an unconfirmed row again; the last wait repeats.
 *
 * A row lands in `indeterminate` when a send could not be proven either way (transport cut, a
 * `dispatching` row whose owner vanished). Until now the page left that to the person: a notice
 * said "Check delivery" and nothing happened until they pressed it. The question is read-only
 * (`verify-delivery` never sends anything), so the page can ask it by itself.
 */
export const AUTO_VERIFY_DELAYS_MS: readonly number[] = [2_000, 5_000, 15_000, 30_000]

/** How many times the page asks about one row before leaving it to the person. */
export const AUTO_VERIFY_MAX_ATTEMPTS = 4

/**
 * Settles the rows whose delivery is unknown without waiting for the user to press "Check delivery".
 *
 * Watches the open session's message window for rows in `indeterminate` (not a send still in flight
 * on this device — `deliveryPending` is that) and asks the hub about each of them with backoff. The
 * answer arrives as `delivery-verified` over SSE and the row settles: `invoked` becomes a delivered
 * message, `absent`/`lost`/`unknown` keep their notice, `held` returns to queued. A row that has
 * settled, left the window, or used its attempts is forgotten here; the notice's own button remains
 * for the person.
 */
export function useAutoVerifyDelivery(api: ApiClient | null, sessionId: string | null): void {
    const apiRef = useRef(api)
    apiRef.current = api
    const timersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>())
    const attemptsRef = useRef(new Map<string, number>())

    useEffect(() => {
        if (!api || !sessionId) return
        let disposed = false
        const timers = timersRef.current
        const attempts = attemptsRef.current

        const unconfirmed = (): string[] => {
            const state = getMessageWindowState(sessionId)
            return state.messages
                .filter((message) => message.localId
                    && message.deliveryState === 'indeterminate'
                    && !message.deliveryPending
                    // A settled verdict (`lost`) is the hub's final word: asking again would only flip a
                    // "may already have run" row back to unknown and invite a resend.
                    && message.deliveryVerdict !== 'lost')
                .map((message) => message.localId as string)
        }

        const ask = (localId: string) => {
            timers.delete(localId)
            if (disposed || !apiRef.current) return
            // The row is still the one we meant: it may have settled or gone while the timer ran.
            if (!unconfirmed().includes(localId)) {
                attempts.delete(localId)
                return
            }
            const attempt = attempts.get(localId) ?? 0
            if (attempt >= AUTO_VERIFY_MAX_ATTEMPTS) return
            void checkQueuedDelivery(apiRef.current, sessionId, localId)
                .catch(() => null)
                .then((result) => {
                    if (disposed) return
                    // A check that never reached the hub (offline, socket down) is not a failed answer: it costs no
                    // attempt, so opening a chat offline does not burn the budget before the network comes back.
                    const answered = result !== null && result !== undefined && result.reached !== false
                    const next = answered ? attempt + 1 : attempt
                    if (answered) attempts.set(localId, next)
                    if (next >= AUTO_VERIFY_MAX_ATTEMPTS) return
                    if (!unconfirmed().includes(localId)) return
                    const delay = AUTO_VERIFY_DELAYS_MS[Math.min(answered ? next : attempt, AUTO_VERIFY_DELAYS_MS.length - 1)]!
                    const timer = setTimeout(() => ask(localId), delay)
                    timers.set(localId, timer)
                })
        }

        const sync = () => {
            const pending = unconfirmed()
            for (const localId of pending) {
                if (timers.has(localId)) continue
                const attempt = attempts.get(localId) ?? 0
                if (attempt >= AUTO_VERIFY_MAX_ATTEMPTS) continue
                const delay = attempt === 0 ? 0 : AUTO_VERIFY_DELAYS_MS[Math.min(attempt - 1, AUTO_VERIFY_DELAYS_MS.length - 1)]!
                const timer = setTimeout(() => ask(localId), delay)
                timers.set(localId, timer)
            }
            for (const localId of [...attempts.keys()]) {
                if (!pending.includes(localId) && !timers.has(localId)) attempts.delete(localId)
            }
        }

        // Back online: the earlier attempts were spent while the hub was unreachable — start the ladder again.
        const onOnline = () => {
            attempts.clear()
            for (const timer of timers.values()) clearTimeout(timer)
            timers.clear()
            sync()
        }
        window.addEventListener('online', onOnline)
        sync()
        const unsubscribe = subscribeMessageWindow(sessionId, sync)
        return () => {
            disposed = true
            window.removeEventListener('online', onOnline)
            unsubscribe()
            for (const timer of timers.values()) clearTimeout(timer)
            timers.clear()
            attempts.clear()
        }
    }, [api, sessionId])
}
