import { useMutation } from '@tanstack/react-query'
import type { ApiClient } from '@/api/client'
import type { DecryptedMessage } from '@/types/api'
import type { CancelMessageResponse } from '@berry/protocol/schemas'
import { markMessagesVerified,
    appendOptimisticMessage,
    getMessageWindowState,
    markMessagesConsumed,
    markMessagesDispatching,
    markMessagesIndeterminate,
    markMessagesRequeued,
    removeOptimisticMessage,
} from '@/lib/message-window-store'
import { usePlatform } from '@/hooks/usePlatform'

type CancelQueuedMessageInput = {
    sessionId: string
    messageId: string
    localId: string
    snapshot: DecryptedMessage
    /**
     * The request is the page's own and not the user's hand (useAbortedSendReconciler): an
     * already indeterminate row is then not force-dismissed, only asked of the hub, which leaves it
     * for the user to decide on when it cannot make the delivery out.
     */
    automatic?: true
}

/**
 * The hub could not make out whether a row was delivered: it is put back as one whose outcome is
 * unknown — a held copy, not a row waiting its turn — for the user to resolve. Should the hub say
 * meanwhile that the agent took it, the row says so.
 */
export async function holdRowAsIndeterminate(
    api: ApiClient | null,
    input: { sessionId: string; localId: string; snapshot: DecryptedMessage },
): Promise<void> {
    appendOptimisticMessage(input.sessionId, {
        ...input.snapshot,
        deliveryState: 'indeterminate',
    })
    if (api) await checkQueuedDelivery(api, input.sessionId, input.localId)
}

/** Read only this row. A missing entry after busy is not evidence of cancellation. */
/**
 * Ask the agent what it knows about this row and settle the row on the answer.
 *
 * `getQueuedState` alone could only report the state the row was already in — which is why the old action repeated
 * itself forever. The verdict from `verify-delivery` is what ends the question; the returned `verdict` is `undefined`
 * when the hub could not ask (an older agent), and the caller says exactly that instead of pretending to retry.
 */
export async function checkQueuedDelivery(api: ApiClient, sessionId: string, localId: string) {
    const current = () => getMessageWindowState(sessionId).messages.find(row => row.localId === localId)
    const before = current()
    let state: Awaited<ReturnType<ApiClient['getQueuedState']>> | undefined
    // `reached` is false only when neither request got an answer from the hub (offline, socket down). Callers that
    // retry on their own (auto-verify) must not count that as an attempt.
    let reached = false
    try {
        state = await api.getQueuedState(sessionId, [localId])
        reached = true
    } catch {
        // No authoritative answer. Keep a visible hold, not a successful cancel.
    }
    const row = current()
    const invokedAt = row?.invokedAt ?? state?.invokedLocalMessages?.find(item => item.localId === localId)?.invokedAt
    if (typeof invokedAt === 'number') {
        markMessagesConsumed(sessionId, [localId], invokedAt)
        return { status: 'invoked', invokedAt, reached } as const
    }
    // A newer SSE, including cancellation, wins over this nonterminal snapshot.
    if (before !== row) return { status: 'unknown', reached } as const
    let verdict: 'invoked' | 'held' | 'absent' | 'unknown' | undefined
    try {
        const verified = await api.verifyDelivery(sessionId, [localId])
        reached = true
        if (verified.unsupported) {
            markMessagesVerified(sessionId, [{ localId, state: 'unknown' }])
            return { status: 'unsupported', verdict: 'unknown' as const, reached } as const
        }
        verdict = verified.verdicts.find((entry) => entry.localId === localId)?.state
        if (verdict === 'invoked') {
            const invokedAt = verified.verdicts.find((entry) => entry.localId === localId)?.invokedAt ?? Date.now()
            markMessagesConsumed(sessionId, [localId], invokedAt)
            return { status: 'invoked', invokedAt, verdict, reached } as const
        }
        if (verdict === 'held' || verdict === 'absent' || verdict === 'unknown') {
            markMessagesVerified(sessionId, [{ localId, state: verdict }])
            return { status: verdict === 'held' ? 'queued' : 'unknown', verdict, reached } as const
        }
    } catch {
        // The answer could not be had; the row keeps its state and the caller says the check did not land.
    }
    if (state?.dispatchingLocalIds?.includes(localId)) {
        markMessagesDispatching(sessionId, [localId])
    } else if (state?.indeterminateLocalIds?.includes(localId)) {
        markMessagesIndeterminate(sessionId, [localId])
    } else if (state?.queuedLocalIds?.includes(localId)) {
        markMessagesRequeued(sessionId, [localId])
        return { status: 'queued', reached } as const
    } else if (!row?.deliveryPending) {
        markMessagesIndeterminate(sessionId, [localId])
    }
    return { status: 'unknown', reached } as const
}

/** Keep the row visible until DELETE is confirmed, so concurrent pickup events can land. */
export function useCancelQueuedMessage(api: ApiClient | null) {
    const { haptic } = usePlatform()

    const mutation = useMutation({
        mutationFn: async (input: CancelQueuedMessageInput): Promise<CancelMessageResponse> => {
            if (!api) {
                throw new Error('API unavailable')
            }
            const result = await api.cancelMessage(input.sessionId, input.messageId, input.automatic === true ? { automatic: true } : {})
            if (result.status !== 'busy') return result
            const { sessionId, localId, snapshot } = input
            // Cancelling a concurrent local retry can remove the earlier server echo before DELETE.
            if (snapshot.status === 'sending' && !getMessageWindowState(sessionId).messages.some(row => row.localId === localId)) {
                appendOptimisticMessage(sessionId, { ...snapshot, deliveryState: 'indeterminate' })
            }
            const checked = await checkQueuedDelivery(api, sessionId, localId)
            if (checked.status !== 'invoked') return result
            return {
                status: 'invoked',
                message: {
                    id: snapshot.id, seq: snapshot.seq ?? null, localId, content: snapshot.content,
                    createdAt: snapshot.createdAt, invokedAt: checked.invokedAt,
                },
            }
        },
        onSuccess: (result, input) => {
            if (result.status === 'cancelled') {
                removeOptimisticMessage(input.sessionId, input.localId)
            }
            if (result.status === 'invoked') {
                // Preserve the server echo even if the local send was stopped before DELETE.
                appendOptimisticMessage(input.sessionId, {
                    id: result.message.id,
                    seq: result.message.seq,
                    localId: result.message.localId,
                    content: result.message.content,
                    createdAt: result.message.createdAt,
                    invokedAt: result.message.invokedAt,
                    status: 'sent',
                })
            }
        },
        onError: () => {
            haptic.notification('error')
        },
    })

    return mutation
}
