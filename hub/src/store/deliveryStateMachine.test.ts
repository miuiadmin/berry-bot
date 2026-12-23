import { describe, expect, it } from 'bun:test'
import {
    DELIVERY_EDGES,
    deliveryEdgeMatrix,
    deliveryFromStates,
    SETTLED_STATES,
} from './deliveryStateMachine'
import { Store } from './index'

/**
 * The delivery state machine, tested as a matrix rather than as a handful of scenarios.
 *
 * The retrospective (docs/DELIVERY_ARCHITECTURE_RETROSPECTIVE.md) found three live bugs that were all one thing: two
 * writers with two different ideas of which edges exist. The invariant that replaces them is asserted here for every pair,
 * so what is *absent* from the table is as pinned as what is present.
 */
describe('the delivery state machine', () => {
    /** Every actor that is not a person: what none of them may do is asserted for each of them. */
    const automaticActors = ['hub', 'verify', 'refusal', 'clock', 'auto'] as const

    it('is the only source: no writer carries its own list', () => {
        // Every edge names its actor and its reason, so the table can be read as the answer to "who may do this and why".
        for (const edge of DELIVERY_EDGES) {
            expect([...automaticActors, 'person']).toContain(edge.actor)
            expect(edge.why.length).toBeGreaterThan(10)
        }
    })

    it('never lets anything but a person make a row deliverable again', () => {
        for (const from of deliveryEdgeMatrix().map((pair) => pair.from)) {
            for (const to of ['queued'] as const) {
                for (const automatic of automaticActors) {
                    // Only a person reaches `queued`; no automatic actor does, from any state.
                    expect(deliveryFromStates(to, automatic), `${from} → ${to} by ${automatic}`).not.toContain(from)
                }
            }
        }
        expect(deliveryFromStates('queued', 'person')).toContain('dispatching')
    })

    it('names its settled states, and no automatic edge leaves one', () => {
        expect(SETTLED_STATES).toEqual(['lost'])
        for (const settled of SETTLED_STATES) {
            for (const to of ['queued', 'dispatching', 'unverified'] as const) {
                for (const actor of automaticActors) {
                    expect(deliveryFromStates(to, actor), `${settled} → ${to} by ${actor}`).not.toContain(settled)
                }
            }
        }
    })

    it('lets an ordinary answer never touch a waiting row, and the refusal take it to exactly one place', () => {
        // An answer to `verify-delivery` is about an unresolved row. Over a waiting one it drops the prompt (2026-12-17
        // retrospective), so `verify` has no edge out of `queued` — not even for `unknown`.
        for (const to of ['dispatching', 'indeterminate', 'unverified', 'absent', 'lost'] as const) {
            expect(deliveryFromStates(to, 'verify'), `${'queued'} → ${to} by verify`).not.toContain('queued')
        }
        // The refusal is the one way a waiting row leaves without a person or the hub's own hand-off: a row the hub
        // handed to the process on the connection answering, which will not take it and cannot say whether it ran. Left
        // waiting, the hub replayed it on every heartbeat and the process refused it every time (2026-12-22: 3h27m).
        const refusals = DELIVERY_EDGES.filter((edge) => edge.actor === 'refusal')
        expect(refusals.map((edge) => `${edge.from}→${edge.to}`)).toEqual(['queued→unverified'])
        // Where it lands is a state only a person or the clock closes: nothing is resent on the strength of it.
        expect(deliveryFromStates('queued', 'person')).toContain('unverified')
        expect(deliveryFromStates('lost', 'clock')).toContain('unverified')
    })

    it('reaches every state, and can leave all but none', () => {
        const states = ['queued', 'dispatching', 'indeterminate', 'unverified', 'absent', 'lost'] as const
        for (const state of states) {
            const enterable = states.some((from) => deliveryFromStates(state).includes(from))
            expect(enterable, `${state} must be reachable`).toBe(true)
        }
        // The clock may close a row from every unresolved state except `absent`: that answer proves the agent does not
        // hold the row, so automation may hand it over again after an epoch change (see `absent → dispatching`, auto).
        expect(deliveryFromStates('lost', 'clock').sort()).toEqual(['dispatching', 'indeterminate', 'unverified'])
        // And a closed row leaves only through a person.
        for (const to of ['queued', 'dispatching'] as const) {
            for (const automatic of automaticActors) {
                expect(deliveryFromStates(to, automatic)).not.toContain('lost')
            }
        }
        // Automation has exactly one edge: re-handing a row the agent proved it does not hold. Anything wider would
        // be resending blind.
        const autoEdges = DELIVERY_EDGES.filter((edge) => edge.actor === 'auto')
        expect(autoEdges.map((edge) => `${edge.from}→${edge.to}`)).toEqual(['absent→dispatching'])
    })

    it('refuses, in the store, every edge the table does not have', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('machine', { path: '/tmp', flavor: 'dsh' }, null, 'default')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'x' } }, 'lid')
        // `queued` → `lost` is not an edge: a deliverable row is not closed by a verdict.
        expect(store.messages.markMessagesVerified(session.id, 'lid', 'lost', Date.now())).toBe(false)
        // `queued` → `absent` neither.
        expect(store.messages.markMessagesVerified(session.id, 'lid', 'absent', Date.now())).toBe(false)
        // Nor `queued` → `unverified` by an ordinary answer — only by the refusal, which the store writes under its own name.
        expect(store.messages.markMessagesVerified(session.id, 'lid', 'unknown', Date.now())).toBe(false)
        expect(store.messages.markMessagesVerified(session.id, 'lid', 'unknown', Date.now(), 'refusal')).toBe(true)
        expect(store.messages.getLocalMessageStates(session.id, ['lid'])[0]?.deliveryState).toBe('unverified')
        // From there only a person makes it deliverable again: the retry's explicit `queued`.
        expect(store.messages.setMessagesDeliveryState(session.id, ['lid'], 'queued')).toBe(1)
        expect(store.messages.getLocalMessageStates(session.id, ['lid'])[0]?.deliveryState).toBeUndefined()
        // `queued` → `indeterminate` is: the agent reported an ambiguous transport.
        expect(store.messages.setMessagesDeliveryState(session.id, ['lid'], 'indeterminate')).toBe(1)
        store.close()
    })
})
