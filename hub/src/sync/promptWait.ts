import { computePendingRequests } from '@berry/protocol'
import type { QueuedPromptWait } from '@berry/protocol'
import type { Session, SyncEvent } from '@berry/protocol/types'

/**
 * What a prompt waiting in a session's queue is waiting for.
 *
 * A queued prompt used to reach a client bare, and the client guessed from its age: after sixty seconds every waiting
 * prompt read "the agent has not confirmed receipt — if the session is stuck, restart it". On 2026-12-25 a scheduled
 * prompt waited nineteen minutes behind a turn that was working the whole time, and that sentence pointed at a hang.
 * The hub knew better the whole way: it keeps the agent's own turn apart from the spinner it holds for a queued prompt
 * (`SessionCache.queuedThinkingOnlySessionIds`), it knows whether the process is attached, and it knows whether the agent
 * is at a question or an approval. This reads those into one sentence's worth of facts, `shared/src/queuedWait.ts` carries
 * it, and the client repeats it.
 *
 * Nothing here is inferred from how long the prompt has waited. The wait is described by what will end it.
 */

/** What the hub sees of one session, as far as a prompt waiting in its queue is concerned. */
export type PromptWaitFacts = {
    /** Prompts in the queue that the agent has not taken yet. */
    queuedCount: number
    /** When the oldest of them arrived. */
    oldestQueuedAt: number | null
    /** The session's process is attached, or its runner vouches for it. */
    active: boolean
    lifecycleState: string | undefined
    /** The agent's own turn is open — not a spinner the hub holds for a queued prompt. */
    agentTurnOpen: boolean
    /** When that turn began, if anything says so. */
    turnStartedAt: number | null
    /** When the agent last produced anything in that turn, if anything says so. */
    lastProgressAt: number | null
    /** A question or an approval is waiting for the person. */
    awaitingUser: boolean
    /** Times the hub has handed a prompt over again because the agent did not take it. */
    attempts: number
}

/** The half of the facts the session cache knows. The queue itself is the store's to count. */
export type PromptWaitSessionFacts = Omit<PromptWaitFacts, 'queuedCount' | 'oldestQueuedAt'>

/**
 * The wait of a session's queue, from its facts; null when nothing waits.
 *
 * A process that is not there outranks everything else: a turn left open by a process that died is not work in progress,
 * and the prompt will not move until the process is back. An archived session is apart: no process is coming back to
 * it, and nothing moves until a person reopens it (0.2.80 — on 2026-12-25 the three prompts waiting on the production
 * hub were all in archived sessions). Then the agent's own turn — held by the person's answer if a request is pending,
 * otherwise at work. What remains is a prompt the hub has handed to a process that is there and idle: being delivered.
 */
export function readPromptWait(facts: PromptWaitFacts): QueuedPromptWait | null {
    if (facts.queuedCount === 0) return null
    const since = facts.oldestQueuedAt ?? 0
    if (!facts.active) {
        if (facts.lifecycleState === 'resuming') return { reason: 'agent_starting', since }
        if (facts.lifecycleState === 'archived') return { reason: 'session_archived', since }
        return { reason: 'agent_offline', since }
    }
    if (facts.agentTurnOpen) {
        const wait: QueuedPromptWait = { reason: facts.awaitingUser ? 'awaiting_user' : 'agent_turn', since }
        if (facts.turnStartedAt !== null) wait.turnStartedAt = facts.turnStartedAt
        wait.lastProgressAt = facts.lastProgressAt
        return wait
    }
    const wait: QueuedPromptWait = { reason: 'dispatching', since }
    if (facts.attempts > 0) wait.attempts = facts.attempts
    return wait
}

export type PromptWaitTrackerDeps = {
    /** Every session that has a prompt in its queue, from the store. */
    sessionsWithQueuedPrompts: () => string[]
    /** The queue of one session: how many prompts, and when the oldest arrived. */
    queuedPromptsOf: (sessionId: string) => { count: number; oldestCreatedAt: number | null }
    /** The session as the cache sees it; null for a session the cache does not have. */
    sessionFactsOf: (sessionId: string) => PromptWaitSessionFacts | null
    publish: (event: SyncEvent) => void
}

/**
 * Keeps, for every session with a waiting prompt, what it is waiting for — and tells the clients when that changes.
 *
 * Swept on the hub's inactivity tick, and refreshed at the moments the answer can turn (a prompt joining a queue, a turn
 * ending, a row consumed): in between, the last answer is what a session list reads, so listing sessions costs no query.
 * An event goes out only on a change; `null` once, when the last prompt of a queue is taken.
 */
export class PromptWaitTracker {
    /** The last answer for each session that has a waiting prompt. */
    private readonly current = new Map<string, QueuedPromptWait>()
    /** What each session was last told, as it went out: an event only when this would differ. */
    private readonly announced = new Map<string, string>()

    constructor(private readonly deps: PromptWaitTrackerDeps) {}

    /** Recompute one session's wait from what is true now (a query and a cache read; the list route reads `current`). */
    read(sessionId: string): QueuedPromptWait | null {
        const queued = this.deps.queuedPromptsOf(sessionId)
        const facts = this.deps.sessionFactsOf(sessionId)
        const wait = facts && queued.count > 0
            ? readPromptWait({ ...facts, queuedCount: queued.count, oldestQueuedAt: queued.oldestCreatedAt })
            : null
        if (wait) this.current.set(sessionId, wait)
        else this.current.delete(sessionId)
        return wait
    }

    /** The last answer of the sweep, for the session list: undefined when nothing waits or nothing was swept yet. */
    currentOf(sessionId: string): QueuedPromptWait | undefined {
        return this.current.get(sessionId)
    }

    /** Recompute every session that has a waiting prompt, or had one at the last sweep, and announce what changed. */
    sweep(): void {
        const candidates = new Set(this.deps.sessionsWithQueuedPrompts())
        for (const sessionId of this.announced.keys()) candidates.add(sessionId)
        for (const sessionId of candidates) this.refresh(sessionId)
    }

    /** Recompute one session and announce its wait if that differs from what was last announced. */
    refresh(sessionId: string): void {
        const wait = this.read(sessionId)
        if (wait) {
            const key = JSON.stringify(wait)
            if (this.announced.get(sessionId) === key) return
            this.announced.set(sessionId, key)
        } else if (!this.announced.delete(sessionId)) {
            // Nothing waits and nothing was said to be waiting: a session with no queue has no news.
            return
        }
        this.deps.publish({ type: 'prompt-wait-changed', sessionId, wait })
    }

    /** The session is gone (ended, merged away): nothing more will be said about it. */
    forget(sessionId: string): void {
        this.current.delete(sessionId)
        this.announced.delete(sessionId)
    }
}

/**
 * The half the cache knows: whether the process is there, whether the turn open is the agent's own, and what the agent is
 * doing in it. A pending request counts whatever its kind — a permission and a question both hold the turn for the person.
 */
export function promptWaitSessionFacts(
    session: Session,
    agentTurnOpen: boolean,
    turnStartedAt: number | null,
    lastProgressAt: number | null,
    attempts: number
): PromptWaitSessionFacts {
    return {
        active: session.active,
        lifecycleState: session.metadata?.lifecycleState,
        agentTurnOpen,
        turnStartedAt: agentTurnOpen ? turnStartedAt : null,
        lastProgressAt: agentTurnOpen ? lastProgressAt : null,
        awaitingUser: computePendingRequests(session.agentState, session.updatedAt).length > 0,
        attempts
    }
}
