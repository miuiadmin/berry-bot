/**
 * Every edge a message's delivery state may take, in one place.
 *
 * Before this, each function carried its own `IN (...)` list — `setMessagesDeliveryState`, `markMessagesVerified`,
 * `claimIndeterminateMessage`, `settleAbandonedDeliveries`, `markMessagesInvoked` — and they disagreed. A retrospective
 * (docs/DELIVERY_ARCHITECTURE_RETROSPECTIVE.md) found three live bugs that were exactly a disagreement between two of
 * those lists: `lost` read back as `queued`, a stale verdict overwriting a live `queued` row, and `held` reopening a
 * settled one. The fix is not "add the missing string in three more places": it is one table, consulted by all of them,
 * with the terminal states named.
 *
 * The rule the table encodes: a verdict answers a question about an *unresolved* row. A person's explicit act or an
 * automatic re-send proves the row worth handing over again — the latter only from `absent` (the agent proved it
 * does not hold the row), bounded and with backoff (see the `auto` edges below). Nothing automatic ever moves a row
 * back to `queued`, and nothing automatic ever releases a `lost` row. The one edge a waiting row takes on an answer is
 * the `refusal` below, and it leaves the row unresolved — never deliverable again by itself.
 */

/** Where a row can be. `queued` is the only state any delivery query accepts (`absent` is the automatic re-send's source). */
export type DeliveryState = 'queued' | 'dispatching' | 'indeterminate' | 'unverified' | 'absent' | 'lost' | 'invoked'

/**
 * Who caused an edge. `hub` is the Core's own hand-off, `verify` is an answer to `verify-delivery`, `refusal` is the one
 * answer about a row that was still waiting (see its single edge below), `clock` is the passage of time, `person` is a
 * human act. Only `person` may reopen a settled row.
 */
export type DeliveryActor = 'hub' | 'verify' | 'refusal' | 'clock' | 'person' | 'auto'

export type DeliveryEdge = {
    from: DeliveryState
    to: DeliveryState
    actor: DeliveryActor
    /** Why this edge exists — read by the tests and by whoever adds the next one. */
    why: string
}

export const DELIVERY_EDGES: readonly DeliveryEdge[] = [
    // The hub hands a row to the agent, and reports its own transport facts.
    { from: 'queued', to: 'dispatching', actor: 'hub', why: 'reserve-dsh-prompt-delivery confirmed the row' },
    { from: 'queued', to: 'indeterminate', actor: 'hub', why: 'messages-indeterminate: the transport outcome was ambiguous' },
    { from: 'dispatching', to: 'indeterminate', actor: 'hub', why: 'the owning worker was replaced' },

    // An answer to `verify-delivery`, about an unresolved row only. A settled row is closed to answers: a late verdict must
    // not reopen it (2026-12-17 retrospective: `held` could pull a `lost` row back to `dispatching`).
    { from: 'indeterminate', to: 'dispatching', actor: 'verify', why: 'the process says it still holds it' },
    { from: 'indeterminate', to: 'unverified', actor: 'verify', why: 'the answer was unknown' },
    { from: 'indeterminate', to: 'absent', actor: 'verify', why: 'the answer was absent, provably' },
    { from: 'indeterminate', to: 'lost', actor: 'verify', why: 'the answer was lost' },
    // A later answer may replace an earlier `unknown`: parked forever after one hiccup was the old behaviour, and it
    // made `unverified` a dead end (2026-12-21 self-healing audit).
    { from: 'unverified', to: 'dispatching', actor: 'verify', why: 'the process says it still holds it' },
    { from: 'unverified', to: 'absent', actor: 'verify', why: 'the answer was absent, provably' },
    { from: 'unverified', to: 'lost', actor: 'verify', why: 'the answer was lost' },
    { from: 'unverified', to: 'unverified', actor: 'verify', why: 'the answer is still unknown' },
    // The one answer about a row that was still waiting: the hub handed it to the agent's process, the process will not
    // take it, and it cannot say whether it ran. Until this edge that answer changed nothing — the hub went on
    // replaying the row on every heartbeat, the process went on refusing it, and each waited for the other (2026-12-22:
    // a task prompt sat there for 3h27m after the line dropped).
    //
    // Its own actor, not `verify`: an ordinary answer is about an *unresolved* row and must never touch a waiting one —
    // a stale `unknown` used to take a deliverable prompt for unverified, which is the prompt silently dropped. This
    // edge rests on a fact the hub observed itself, not on the answer alone: it handed this very row to the very
    // connection that is answering (`SyncEngine.noteQueuedHandedOver`). A process that has just started answers
    // `unknown` about every row older than itself; those were handed to no one on this connection, and stay waiting.
    { from: 'queued', to: 'unverified', actor: 'refusal', why: 'the agent was handed the waiting row and cannot account for it' },

    // Consumption is the one automatic edge that ends a row. The column keeps a value (`NOT NULL`), and `invoked` is
    // what it holds: the row was delivered, `invoked_at` says when, and no delivery query will look at it again
    // (they all also require `invoked_at IS NULL`). Named here so no writer invents a state of its own.
    { from: 'queued', to: 'invoked', actor: 'hub', why: 'messages-consumed / verify-delivery answered invoked' },
    { from: 'dispatching', to: 'invoked', actor: 'hub', why: 'the agent consumed the prompt it was dispatched' },
    { from: 'indeterminate', to: 'invoked', actor: 'hub', why: 'a late ack proved the agent took it' },
    { from: 'unverified', to: 'invoked', actor: 'hub', why: 'a late ack proved the agent took it' },
    { from: 'absent', to: 'invoked', actor: 'hub', why: 'a late ack proved the agent took it' },
    { from: 'lost', to: 'invoked', actor: 'hub', why: 'a late ack proved the agent took it' },

    // The clock: a row nobody can account for is settled, and never resent on its own.
    { from: 'dispatching', to: 'lost', actor: 'clock', why: 'the epoch that owned it died' },
    { from: 'indeterminate', to: 'lost', actor: 'clock', why: 'the grace expired and no process answered' },
    { from: 'unverified', to: 'lost', actor: 'clock', why: 'the epoch that owned it died' },

    // A person's acts: the only way back to deliverable, and the only way out of a settled row.
    { from: 'dispatching', to: 'queued', actor: 'person', why: 'a cancel the agent confirmed' },
    { from: 'indeterminate', to: 'queued', actor: 'person', why: 'cancel answered removed / a retry re-sent it' },
    { from: 'unverified', to: 'queued', actor: 'person', why: 'a retry after a settled unknown' },
    { from: 'absent', to: 'queued', actor: 'person', why: 'a retry of a row proved never received' },
    { from: 'lost', to: 'dispatching', actor: 'person', why: 'a person resent a settled row after a cancel probe' },
    { from: 'absent', to: 'dispatching', actor: 'person', why: 'a person resent a row the agent proved it never received' },
    { from: 'unverified', to: 'dispatching', actor: 'person', why: 'a person resent a row whose answer was unknown' },
    { from: 'indeterminate', to: 'dispatching', actor: 'person', why: 'a person resent an unresolved row' },

    // Automation, only where the answerer PROVED it does not hold the row (`absent`): the hub may hand it over again
    // on its own, bounded and with backoff (messageService.redeliverAbsentMessages). The same proof on a row that was
    // still `queued` (stale-queued sweep) makes the hub force one re-send (syncEngine.redeliverQueuedBounded) without
    // changing its state. A row the agent still holds, or one whose answer was unknown or lost, is never moved by this
    // actor — that is the "verify first, never resend blind" rule.
    { from: 'absent', to: 'dispatching', actor: 'auto', why: 'the agent answered absent; the hub re-sent the row on its own' },
]
/** Rows that are still asking a question: only these may take a new verdict. */
export const UNRESOLVED_STATES: readonly DeliveryState[] = ['indeterminate', 'unverified', 'absent']

/**
 * Rows a `verify-delivery` ask can settle: the two states an answer may move (`unverified` is re-asked — an `unknown`
 * answer is not a dead end). Listed here, not typed into a query: the lists live in this file. A `queued` row is not
 * among them — it is waiting, and waiting is not a question; the `refusal` edge is the one way out of it that is not
 * a person's or the hub's own hand-off.
 */
export const VERIFIABLE_STATES: readonly DeliveryState[] = ['indeterminate', 'unverified']

/** The rows a worker replacement may close: only a dispatch whose owner is gone, never a merely queued prompt. */
export const DISPATCH_WITHOUT_OWNER: readonly DeliveryState[] = ['dispatching']

/**
 * Rows a person has to release. `lost` is terminal for automation *as a delivery question*: the only automatic edge out of
 * it is `hub → invoked` (a late ack proved the agent took it), never back to deliverable. `absent` is resolved
 * for the answerer but stays reachable — a later ack may prove the agent took it after all, and the clock may close it.
 * Listing `absent` as settled while the table still had `absent → lost` was a contradiction (2026-12-17 review).
 */
export const SETTLED_STATES: readonly DeliveryState[] = ['lost']

/**
 * The states `to` may be entered from. With an actor, only that actor's edges; without one, the union — the generic writer
 * (`setMessagesDeliveryState`) serves both the agent's telemetry and a person's actions, and asking it to pick an actor
 * made one of them silently update nothing (2026-12-17).
 */
export function deliveryFromStates(to: DeliveryState, actor?: DeliveryActor): DeliveryState[] {
    const states = DELIVERY_EDGES
        .filter((edge) => edge.to === to && (actor === undefined || edge.actor === actor))
        .map((edge) => edge.from)
    return [...new Set(states)]
}

/**
 * Throws when an edge is not in the table. Used by the writers' tests and by the (rare) code paths that want to fail
 * loudly rather than silently doing nothing: a silently refused UPDATE is how `lost` came to be read as `queued`.
 */
export function assertDeliveryEdge(from: DeliveryState, to: DeliveryState, actor: DeliveryActor): void {
    const allowed = deliveryFromStates(to, actor)
    if (!allowed.includes(from)) {
        throw new Error(`delivery: no ${actor} edge ${from} → ${to} (allowed from: ${allowed.join(', ') || 'none'})`)
    }
}

/** Every ordered pair, for the matrix test: it asserts what is absent as much as what is present. */
export function deliveryEdgeMatrix(): Array<{ from: DeliveryState; to: DeliveryState }> {
    // Every state of the table, `invoked` included: its six hub edges had no matrix rows before (2026-12-18 review).
    const states: DeliveryState[] = ['queued', 'dispatching', 'indeterminate', 'unverified', 'absent', 'lost', 'invoked']
    return states.flatMap((from) => states.map((to) => ({ from, to })))
}
