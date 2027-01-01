import { z } from 'zod'

/**
 * What a prompt still waiting in a session's queue is waiting for, as the hub sees it.
 *
 * A queued prompt used to reach a client with no state at all, and the client guessed from its age: after sixty seconds
 * every waiting prompt read "the agent has not confirmed receipt — if the session is stuck, restart it". On 2026-12-25 a
 * scheduled prompt waited nineteen minutes behind a turn that was working the whole time, and that sentence sent its
 * owner looking for a hang, towards the one action — restarting the session — that would have cut the running turn.
 * The hub already knew: it keeps the agent's own turn apart from a prompt it holds for an idle agent. This is that
 * knowledge, on the wire.
 *
 * It is stated, never inferred from age, and each reason names what ends the wait: the turn finishing, the person's
 * answer, the process coming back, the session being reopened, or the hub's own redelivery.
 *
 * `session_archived` is apart from `agent_offline` on purpose (0.2.80). A prompt left in an archived session has no
 * agent to come back: nothing moves until a person reopens the session. On 2026-12-25, the three prompts waiting on
 * the production hub were all in archived sessions, and 0.2.79 told their owners the agent was coming back.
 */
export const QUEUED_PROMPT_WAIT_REASONS = [
    'agent_turn',
    'awaiting_user',
    'agent_starting',
    'agent_offline',
    'session_archived',
    'dispatching',
    'machine_capacity'
] as const
export type QueuedPromptWaitReason = (typeof QUEUED_PROMPT_WAIT_REASONS)[number]

export const QueuedPromptWaitSchema = z.object({
    reason: z.enum(QUEUED_PROMPT_WAIT_REASONS),
    /** Epoch ms: when the oldest prompt of this queue arrived. The wait is at least this old. */
    since: z.number().int().nonnegative(),
    /** `agent_turn` / `awaiting_user`: when the turn that holds the queue opened. */
    turnStartedAt: z.number().int().nonnegative().optional(),
    /**
     * `agent_turn` / `awaiting_user`: when the agent last produced anything in that turn. null when nothing says so —
     * the client then tells how long the turn has been open and nothing about silence.
     */
    lastProgressAt: z.number().int().nonnegative().nullable().optional(),
    /** `dispatching`: how many times the hub has handed the prompt over again because the agent did not take it. */
    attempts: z.number().int().nonnegative().optional(),
    /** `machine_capacity`: turn slots in use on the session's machine. */
    machineBusy: z.number().int().nonnegative().optional(),
    /** `machine_capacity`: turn slots the session's machine offers. */
    machineCapacity: z.number().int().nonnegative().optional()
})
export type QueuedPromptWait = z.infer<typeof QueuedPromptWaitSchema>
