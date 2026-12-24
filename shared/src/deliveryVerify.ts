import { z } from 'zod'

/**
 * "Did you actually receive this prompt?" — the hub asking the agent, because nothing else can answer it.
 *
 * A steer whose transport ended ambiguously is stored as `indeterminate`: the hub refuses to claim a delivery it cannot
 * prove (correct), but until now no path out of that state existed — the row stayed uninvoked forever, the chat showed
 * "delivery unverified, do not resend", and the only offered action re-read the same row. The evidence that settles it
 * lives in exactly one place, the agent process holding the queue, so there has to be a question it can answer.
 *
 * `lost` is the hub's own verdict, not the agent's: the process that owned the row is gone, so it may or may not have
 * run, and nothing will resend it on its own. It exists so that "cannot be resolved" is still a state the system can
 * reach — a blocked loop that nobody can unblock is worse than a recorded ambiguity.
 *
 * Answers are deliberately coarse, and `unknown` is a first-class answer: the CLI must never say `absent` when it merely
 * cannot tell (a record rolled out of its bounded map, an older build, a runtime without a queue). `absent` is what
 * permits a person to resend, so a guess there would risk running a prompt twice.
 */
export const DELIVERY_VERDICTS = ['invoked', 'held', 'absent', 'lost', 'unknown'] as const
export type DeliveryVerdict = (typeof DELIVERY_VERDICTS)[number]

/** Capability a runner advertises when its CLI answers `verify-delivery` at all. */
export const DELIVERY_VERIFY_CAPABILITY = 'delivery-verify-v1'
/** Socket event the hub emits into a session room; answered with an ack. */
export const DELIVERY_VERIFY_EVENT = 'verify-delivery'
/** How long the hub waits for that answer before treating the session as unable to reply. */
export const DELIVERY_VERIFY_TIMEOUT_MS = 5_000
/**
 * Socket event the hub sends the process that answered `verify-delivery`, naming the prompts that answer settled as
 * taken. It is the last word about a row, as a `messages-consumed` receipt is: on it the process retires what it wrote
 * down about those prompts. Not acknowledged, and nothing is lost when it is — a record left behind only expires, and
 * is answered from again until then.
 */
export const DELIVERY_SETTLED_EVENT = 'delivery-settled'

export const DeliveryVerifyRequestSchema = z.object({
    sid: z.string().min(1),
    localIds: z.array(z.string().min(1)).min(1).max(200),
    /**
     * When each row was created (ms since epoch), so the agent process never
     * claims `absent` for a message that arrived before this process started —
     * an earlier worker may have already run it.
     */
    createdAtByLocalId: z.record(z.string().min(1), z.number()).optional(),
})
export type DeliveryVerifyRequest = z.infer<typeof DeliveryVerifyRequestSchema>

export const DeliveryVerdictSchema = z.object({
    localId: z.string().min(1),
    state: z.enum(DELIVERY_VERDICTS),
    /** Set with `invoked`: when the agent took it, if it can say. */
    invokedAt: z.number().optional(),
    /**
     * Set with `absent` when the proof is the agent's own record of what it took — a transcript, a rollout — and not
     * the answering process's memory of the prompt. Such a record speaks for every process that ever served the
     * session, so the hub does not hold it to the rows a single process could know about (`absentWithinRecords`).
     */
    by: z.literal('agent-record').optional(),
})
export type DeliveryVerdictEntry = z.infer<typeof DeliveryVerdictSchema>

export const DeliveryVerifyResponseSchema = z.object({
    verdicts: z.array(DeliveryVerdictSchema),
})
export type DeliveryVerifyResponse = z.infer<typeof DeliveryVerifyResponseSchema>

/** One verdict per asked id: an id the agent did not mention is `unknown`, never `absent`. */
export function normalizeVerdicts(
    asked: readonly string[],
    answered: readonly DeliveryVerdictEntry[] | null | undefined
): DeliveryVerdictEntry[] {
    const byId = new Map<string, DeliveryVerdictEntry>()
    for (const entry of answered ?? []) {
        if (asked.includes(entry.localId)) byId.set(entry.localId, entry)
    }
    return asked.map((localId) => byId.get(localId) ?? { localId, state: 'unknown' as const })
}
