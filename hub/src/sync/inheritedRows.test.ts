import { describe, expect, it, spyOn } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import { DELIVERY_INHERITED_SETTLE_WAIT_MS, SESSION_EPOCH_JOURNALED_UNKNOWN } from '../store/messages'
import { SyncEngine } from './syncEngine'

/**
 * What happens to the rows a process leaves behind when another one takes over the session — an upgrade, a crash and a
 * restart, a rollback.
 *
 * Until 2026-12-24 the hub settled them all as `lost` on the spot: "may have run; resend or cancel is yours to decide".
 * For a process that keeps no record that is still the honest answer. For one that writes a record down before every
 * send, the row is now put to the process that took over first — it can read what the one before it wrote down — and
 * the clock waits a fixed ten minutes for whatever it cannot answer.
 */

const MINUTE = 60_000
const T0 = 1_700_000_000_000

type Answer = Array<{ localId: string; state: 'invoked' | 'held' | 'absent' | 'lost' | 'unknown'; invokedAt?: number; by?: 'agent-record' }>

function hub(store = new Store(':memory:')) {
    const rooms = new Map<string, Set<string>>()
    /** Every `verify-delivery` the hub put to the process, with what it sent. */
    const asks: Array<{ localIds: string[]; createdAtByLocalId?: Record<string, number> }> = []
    /** What the hub forced back to the process on its own authority (`retry-queued-message`), by localId. */
    const forced: string[] = []
    /** What the process answers the next time it is asked; `null` and it does not answer at all. */
    let answer: ((ids: string[]) => Answer) | null = null
    const socket = {
        id: 'sock',
        connected: true,
        handshake: { auth: { sessionId: '' as string } },
        timeout: () => ({
            emitWithAck: async (event: string, payload: { localIds: string[]; createdAtByLocalId?: Record<string, number> }) => {
                if (event !== 'verify-delivery') return {}
                asks.push(payload)
                if (answer === null) throw new Error('operation has timed out')
                return { verdicts: answer(payload.localIds) }
            },
        }),
    }
    const io = {
        of: () => ({
            adapter: { rooms },
            sockets: new Map([['sock', socket]]),
            to: () => ({
                emit() {},
                timeout: () => ({
                    emit: (_event: string, envelope: { body: { t: string; localId?: string } }, done: (error: null, responses: Array<{ accepted?: boolean }>) => void) => {
                        if (envelope.body.t === 'retry-queued-message' && envelope.body.localId) forced.push(envelope.body.localId)
                        done(null, [{ accepted: true }])
                    },
                }),
            }),
        }),
    }
    const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
    const events: Array<{ type: string; sessionId?: string; localIds?: string[]; verdicts?: unknown }> = []
    ;(engine as unknown as { eventPublisher: { emit: (event: (typeof events)[number]) => void } }).eventPublisher = {
        emit: (event) => { events.push(event) },
    }
    const session = engine.getOrCreateSession('inherited', {
        path: '/tmp', flavor: 'dsh', machineId: 'm-1', host: 'h', hostPid: 1, hostStartMarker: 'first',
    }, null, 'default')
    const sessionId = session.id
    socket.handshake.auth.sessionId = sessionId
    rooms.set(`session:${sessionId}`, new Set(['sock']))
    engine.getOrCreateMachine('m-1', {
        host: 'h', platform: 'linux', happyCliVersion: '0.2.10', capabilities: ['delivery-verify-v1'],
    }, { status: 'running' }, 'default')

    /** A prompt row in the given delivery state, made `ageMs` before the hub's clock. */
    const row = (localId: string, state: 'dispatching' | 'indeterminate' | 'queued' = 'dispatching', ageMs = 5 * MINUTE) => {
        store.messages.addMessage(sessionId, { text: `prompt ${localId}` }, localId)
        ;(store as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } }).db
            .prepare('UPDATE messages SET created_at = ? WHERE session_id = ? AND local_id = ?').run(Date.now() - ageMs, sessionId, localId)
        if (state !== 'queued') store.messages.setMessagesDeliveryState(sessionId, [localId], state)
    }
    const stateOf = (...localIds: string[]) => store.messages.getLocalMessageStates(sessionId, localIds)
        .map((row) => [row.localId, row.deliveryState] as const)
    /**
     * Another process is serving the session now, and its first heartbeat arrives. `journaled` is what that heartbeat
     * says about keeping records; `undefined` is a build that says nothing.
     */
    const succeed = (pid: number, marker: string, journaled: boolean | undefined) => {
        const before = store.sessions.getSession(sessionId)!
        const metadata = { ...(before.metadata as Record<string, unknown>), hostPid: pid, hostStartMarker: marker }
        const update = store.sessions.updateSessionMetadata(sessionId, metadata, before.metadataVersion, 'default')
        if (update.result !== 'success') throw new Error('metadata update failed')
        engine.handleRealtimeEvent({ type: 'session-updated', sessionId, data: { metadata: { version: update.version, value: metadata as never } } })
        engine.handleSessionAlive({ sid: sessionId, time: Date.now(), ...(journaled === undefined ? {} : { deliveryJournal: journaled }) })
    }
    const heartbeat = (journaled = true) => engine.handleSessionAlive({ sid: sessionId, time: Date.now(), deliveryJournal: journaled })
    const settle = async () => { await new Promise((resolve) => setTimeout(resolve, 15)) }
    return { store, engine, sessionId, asks, forced, events, row, stateOf, succeed, heartbeat, settle,
        answerWith: (next: ((ids: string[]) => Answer) | null) => { answer = next } }
}

describe('rows a new process inherits', () => {
    it('asks a process that keeps records before it settles anything, and sends again itself what it proves was never sent', async () => {
        const h = hub()
        const { store, engine, sessionId } = h
        try {
            // The process that had the session wrote a record down before every send.
            h.heartbeat()
            // Taken for delivery by that process; the crash came before it was written to the agent.
            h.row('never-sent')
            // Written to the agent; the crash came before any receipt.
            h.row('maybe-sent')
            h.answerWith((ids) => ids.map((localId) => ({ localId, state: localId === 'never-sent' ? 'absent' : 'unknown' })))

            h.succeed(2, 'second', true)
            await h.settle()

            // Nothing was settled on the spot. What the old process had taken is a question now, put to the new one at once.
            expect(h.stateOf('never-sent', 'maybe-sent')).toEqual([['never-sent', 'absent'], ['maybe-sent', 'unverified']])
            expect(h.asks.map((ask) => ask.localIds)).toEqual([['never-sent', 'maybe-sent']])
            expect(h.events.filter((event) => event.type === 'messages-indeterminate')).toEqual([
                { type: 'messages-indeterminate', sessionId, localIds: ['never-sent', 'maybe-sent'] },
            ])
            expect(h.events.filter((event) => event.type === 'delivery-verified'
                && event.verdicts !== undefined && (event.verdicts as Answer).some((verdict) => verdict.state === 'lost'))).toEqual([])

            // Proven never sent: the hub hands it over again on its own — nobody is asked to press Resend — and once.
            h.heartbeat()
            await h.settle()
            expect(h.forced).toEqual(['never-sent'])
            expect(h.stateOf('never-sent')).toEqual([['never-sent', 'dispatching']])
            h.heartbeat()
            await h.settle()
            expect(h.forced).toEqual(['never-sent'])
            // The other one is left alone: nothing is ever sent again on an "unknown".
            expect(h.stateOf('maybe-sent')).toEqual([['maybe-sent', 'unverified']])
            expect(store.messages.listAbsentLocalIds(sessionId, 10)).toEqual([])
        } finally {
            engine.stop()
            store.close()
        }
    })

    it('takes "held" and "invoked" for what they are: the row goes back to the process, or is closed as delivered', async () => {
        const h = hub()
        const { store, engine } = h
        try {
            h.heartbeat()
            h.row('still-queued-there')
            h.row('ran-after-all')
            // The new process was handed the first by its own connect-time replay and holds it; the agent took the second.
            h.answerWith((ids) => ids.map((localId) => ({ localId, state: localId === 'still-queued-there' ? 'held' : 'invoked', ...(localId === 'ran-after-all' ? { invokedAt: T0 } : {}) })))
            h.succeed(2, 'second', true)
            await h.settle()
            // Held: the row belongs to the process that says it holds it.
            expect(h.stateOf('still-queued-there')).toEqual([['still-queued-there', 'dispatching']])
            // Invoked is the durable fact a `messages-consumed` writes — the row is delivered, not parked.
            expect(store.messages.getLocalMessageStates(h.sessionId, ['ran-after-all'])).toEqual([
                expect.objectContaining({ localId: 'ran-after-all', invokedAt: T0 }),
            ])
            expect(h.events.some((event) => event.type === 'messages-consumed' && event.localIds?.[0] === 'ran-after-all')).toBe(true)
            expect(h.forced).toEqual([])
        } finally {
            engine.stop()
            store.close()
        }
    })

    it('keeps a row the new process said it holds for as long as that process runs it — the clock does not close it at ten minutes', async () => {
        // Until 2026-12-24 the clock settled by the prompt's age: a prompt queued before a restart and sent by the
        // process after it read "could not determine" from the next sweep on, for the rest of a long turn.
        const h = hub()
        const { engine } = h
        const clock = spyOn(Date, 'now')
        try {
            let now = T0 + 60 * MINUTE
            clock.mockImplementation(() => now)
            h.heartbeat()
            h.row('queued-before-the-restart', 'dispatching')
            h.answerWith((ids) => ids.map((localId) => ({ localId, state: 'held' })))
            h.succeed(2, 'second', true)
            await h.settle()
            expect(h.stateOf('queued-before-the-restart')).toEqual([['queued-before-the-restart', 'dispatching']])

            now += 45 * MINUTE
            engine.sweepUnverifiedDeliveries()
            await h.settle()
            // Still the second process's, still running: nothing about it says "could not determine".
            expect(h.stateOf('queued-before-the-restart')).toEqual([['queued-before-the-restart', 'dispatching']])
            expect(h.events.filter((event) => event.type === 'delivery-verified'
                && event.verdicts !== undefined && (event.verdicts as Answer).some((verdict) => verdict.state === 'lost'))).toEqual([])
        } finally {
            clock.mockRestore()
            engine.stop()
            h.store.close()
        }
    })

    it('lets the clock settle what is still unanswered when its ten minutes are up — and not before', async () => {
        const h = hub()
        const { engine } = h
        const clock = spyOn(Date, 'now')
        try {
            let now = T0 + 60 * MINUTE
            clock.mockImplementation(() => now)
            h.heartbeat()
            h.row('maybe-sent')
            h.answerWith((ids) => ids.map((localId) => ({ localId, state: 'unknown' })))
            h.succeed(2, 'second', true)
            await h.settle()
            expect(h.stateOf('maybe-sent')).toEqual([['maybe-sent', 'unverified']])

            // Asked again on every sweep while the clock waits; a process that keeps saying "unknown" changes nothing.
            now += 9 * MINUTE
            engine.sweepUnverifiedDeliveries()
            await h.settle()
            expect(h.stateOf('maybe-sent')).toEqual([['maybe-sent', 'unverified']])
            expect(h.asks).toHaveLength(2)

            // The absolute bound: a row nobody could answer does not stay "being verified" for ever.
            now += MINUTE + 1_000
            engine.sweepUnverifiedDeliveries()
            await h.settle()
            expect(h.stateOf('maybe-sent')).toEqual([['maybe-sent', 'lost']])
            expect(h.events.filter((event) => event.type === 'delivery-verified')).toContainEqual({
                type: 'delivery-verified', sessionId: h.sessionId, verdicts: [{ localId: 'maybe-sent', state: 'lost' }],
            })
        } finally {
            clock.mockRestore()
            engine.stop()
            h.store.close()
        }
    })

    it('asks again on the sweep about a row the first ask never reached the process for', async () => {
        const h = hub()
        const { engine } = h
        try {
            h.heartbeat()
            h.row('never-sent')
            // The old socket is still in the room at the new process's first heartbeat, or the line dropped: no answer.
            h.answerWith(null)
            h.succeed(2, 'second', true)
            await h.settle()
            // No answer is not an answer: the row is neither settled nor parked for good.
            expect(h.stateOf('never-sent')).toEqual([['never-sent', 'indeterminate']])
            h.answerWith((ids) => ids.map((localId) => ({ localId, state: 'absent' })))
            engine.sweepUnverifiedDeliveries()
            await h.settle()
            expect(h.stateOf('never-sent')).toEqual([['never-sent', 'absent']])
        } finally {
            engine.stop()
            h.store.close()
        }
    })

    it('settles on the spot for a process that keeps no record, and puts nothing to it', () => {
        const h = hub()
        const { engine } = h
        try {
            h.heartbeat()
            h.row('never-sent')
            h.row('maybe-sent')
            h.answerWith((ids) => ids.map((localId) => ({ localId, state: 'absent' })))
            // An older build takes the session (a rollback, a machine not yet upgraded): it cannot be asked.
            h.succeed(2, 'second', undefined)
            expect(h.stateOf('never-sent', 'maybe-sent')).toEqual([['never-sent', 'lost'], ['maybe-sent', 'lost']])
            expect(h.asks).toEqual([])
            expect(h.events.filter((event) => event.type === 'delivery-verified')).toEqual([{
                type: 'delivery-verified', sessionId: h.sessionId,
                verdicts: [{ localId: 'never-sent', state: 'lost' }, { localId: 'maybe-sent', state: 'lost' }],
            }])
        } finally {
            engine.stop()
            h.store.close()
        }
    })

    it('settles on the spot after an upgrade from a build without records: the new process has nothing to answer from', () => {
        const h = hub()
        const { engine } = h
        try {
            // The build before wrote no records down.
            h.succeed(1, 'first', undefined)
            h.row('taken-by-the-old-build')
            h.answerWith((ids) => ids.map((localId) => ({ localId, state: 'absent' })))
            h.succeed(2, 'second', true)
            expect(h.stateOf('taken-by-the-old-build')).toEqual([['taken-by-the-old-build', 'lost']])
            expect(h.asks).toEqual([])
        } finally {
            engine.stop()
            h.store.close()
        }
    })

    it('still asks first after the hub itself restarts: the deadline is written down, not remembered', async () => {
        const directory = mkdtempSync(join(tmpdir(), 'berry-inherited-'))
        const path = join(directory, 'hub.db')
        const clock = spyOn(Date, 'now')
        try {
            let now = T0 + 60 * MINUTE
            clock.mockImplementation(() => now)
            const first = hub(new Store(path))
            const sessionId = first.sessionId
            first.heartbeat()
            first.row('never-sent')
            first.answerWith(null)
            first.succeed(2, 'second', true)
            first.engine.stop()
            first.store.close()

            // The hub comes back up inside the ten minutes.
            now += 2 * MINUTE
            const restarted = hub(new Store(path))
            try {
                restarted.answerWith((ids) => ids.map((localId) => ({ localId, state: 'unknown' })))
                restarted.heartbeat()
                restarted.engine.sweepUnverifiedDeliveries()
                await restarted.settle()
                expect(restarted.stateOf('never-sent')).toEqual([['never-sent', 'unverified']])
                // Past the deadline the clock closes it, hub restart or no hub restart.
                now += DELIVERY_INHERITED_SETTLE_WAIT_MS
                restarted.engine.sweepUnverifiedDeliveries()
                await restarted.settle()
                expect(restarted.stateOf('never-sent')).toEqual([['never-sent', 'lost']])
                expect(sessionId).toBe(restarted.sessionId)
            } finally {
                restarted.engine.stop()
                restarted.store.close()
            }
        } finally {
            clock.mockRestore()
            rmSync(directory, { recursive: true, force: true })
        }
    })

    it('does not take an "absent" for a row made before the last process that kept no record', async () => {
        // Rolled back, then forward again. The old build could have handed a row to the agent while keeping nothing to
        // say so, which leaves "received, never written down" true of the records and false of the world.
        const h = hub()
        const { engine } = h
        const clock = spyOn(Date, 'now')
        try {
            let now = T0 + 60 * MINUTE
            clock.mockImplementation(() => now)
            h.heartbeat()
            h.succeed(2, 'old-build', undefined)
            const rolledBackAt = now
            now += MINUTE
            h.succeed(3, 'forward-again', true)
            const epochStart = now
            now += MINUTE
            // A prompt from before the rollback, unresolved now; and one the new process itself was handed.
            h.row('from-before-the-rollback', 'indeterminate', now - rolledBackAt + MINUTE)
            h.row('its-own', 'indeterminate', 10_000)
            h.answerWith((ids) => ids.map((localId) => ({ localId, state: 'absent' })))

            const result = await engine.verifyDelivery(h.sessionId, 'default', ['from-before-the-rollback', 'its-own'])

            // The first is not the answerer's to give; the second was made under its own eyes.
            expect(result.verdicts).toEqual([
                { localId: 'from-before-the-rollback', state: 'unknown' },
                { localId: 'its-own', state: 'absent' },
            ])
            expect(h.stateOf('from-before-the-rollback', 'its-own')).toEqual([['from-before-the-rollback', 'unverified'], ['its-own', 'absent']])
            expect(epochStart).toBeGreaterThan(rolledBackAt)
        } finally {
            clock.mockRestore()
            engine.stop()
            h.store.close()
        }
    })
})

describe('what is written down about the process serving a session', () => {
    const T = (minutes: number) => T0 + minutes * MINUTE
    /** The session is created by the row itself: `recordSessionEpoch` needs nothing but an id. */
    const open = () => new Store(':memory:')

    it('takes an "absent" read off the agent\'s own record whatever the row\'s age: the agent\'s record is of every process alike', async () => {
        // The same rollback and forward again. This time the answer is not "I do not remember it, and nothing says I
        // wrote it down" — it is the agent's own transcript, which does not hold the prompt and cannot have missed it.
        // A build that kept no record could have handed the row over; had it done so, the agent would have written that.
        const h = hub()
        const clock = spyOn(Date, 'now')
        try {
            let now = T0 + 60 * MINUTE
            clock.mockImplementation(() => now)
            h.heartbeat()
            h.succeed(2, 'old-build', undefined)
            const rolledBackAt = now
            now += MINUTE
            h.succeed(3, 'forward-again', true)
            now += MINUTE
            h.row('from-before-the-rollback', 'indeterminate', now - rolledBackAt + MINUTE)
            h.answerWith((ids) => ids.map((localId) => ({ localId, state: 'absent', by: 'agent-record' })))

            const result = await h.engine.verifyDelivery(h.sessionId, 'default', ['from-before-the-rollback'])

            expect(result.verdicts).toEqual([{ localId: 'from-before-the-rollback', state: 'absent', by: 'agent-record' }])
            expect(h.stateOf('from-before-the-rollback')).toEqual([['from-before-the-rollback', 'absent']])
            h.heartbeat()
            await h.settle()
            expect(h.forced).toEqual(['from-before-the-rollback'])
        } finally {
            clock.mockRestore()
        }
    })

    it('dates the rows a process that keeps no record could have touched, and keeps that date when a later one keeps them', () => {
        const store = open()
        try {
            const sessionId = 'epoch-watermark'
            const record = (pid: number, marker: string, journaled: boolean, now: number) =>
                store.messages.recordSessionEpoch(sessionId, 'default', { pid, startMarker: marker, startedAt: now, journaled }, now)
            // A first record is not a change: the hub is only now meeting a process that may have been running a while.
            expect(record(1, 'a', true, T(0))).toEqual({ changed: false, inheritedAnswerable: false })
            expect(store.messages.sessionEpochStart(sessionId)).toBe(0)
            expect(record(1, 'a', true, T(1))).toEqual({ changed: false, inheritedAnswerable: false })

            // A process that keeps records takes over from one that did: asked first, and the clock waits its ten minutes.
            expect(record(2, 'b', true, T(2))).toEqual({ changed: true, inheritedAnswerable: true })
            expect(store.messages.sessionEpoch(sessionId)).toEqual(expect.objectContaining({
                epoch: '2:b', journaled: 1, started_at: T(2), seen_at: T(2), inherited_settle_at: T(2) + DELIVERY_INHERITED_SETTLE_WAIT_MS, unjournaled_since: 0,
            }))
            // The same process goes on: its deadline does not move.
            expect(record(2, 'b', true, T(3))).toEqual({ changed: false, inheritedAnswerable: false })
            expect(store.messages.sessionEpoch(sessionId)?.inherited_settle_at).toBe(T(2) + DELIVERY_INHERITED_SETTLE_WAIT_MS)

            // Rolled back to a build without records: nothing is asked, the clock settles at once, and every moment it
            // serves the session is a moment a row could have left unrecorded.
            expect(record(3, 'c', false, T(13))).toEqual({ changed: true, inheritedAnswerable: false })
            expect(store.messages.sessionEpoch(sessionId)).toEqual(expect.objectContaining({ journaled: 0, inherited_settle_at: 0, unjournaled_since: T(13) }))
            record(3, 'c', false, T(14))
            expect(store.messages.sessionEpoch(sessionId)?.unjournaled_since).toBe(T(14))

            // Forward again: the old build's rows are not this process's to answer for, and the date stays where it is.
            expect(record(4, 'd', true, T(15))).toEqual({ changed: true, inheritedAnswerable: false })
            expect(store.messages.sessionEpoch(sessionId)).toEqual(expect.objectContaining({ journaled: 1, inherited_settle_at: 0, unjournaled_since: T(14) }))
            record(4, 'd', true, T(16))
            expect(store.messages.sessionEpoch(sessionId)?.unjournaled_since).toBe(T(14))
        } finally {
            store.close()
        }
    })

    it('treats a process this hub has never heard say as one that may have kept records, and trusts it only back to its own start', () => {
        const store = open()
        try {
            const sessionId = 'epoch-unknown'
            // A row written by a build that did not ask: whether that process kept records was never said.
            ;(store as unknown as { db: { prepare(sql: string): { run(...values: unknown[]): void } } }).db
                .prepare(`INSERT INTO session_epochs (session_id, namespace, epoch, pid, start_marker, started_at, seen_at)
                          VALUES (?, 'default', '7:earlier', 7, 'earlier', ?, ?)`)
                .run(sessionId, T(5), T(9))
            expect(store.messages.sessionEpoch(sessionId)?.journaled).toBe(SESSION_EPOCH_JOURNALED_UNKNOWN)

            expect(store.messages.recordSessionEpoch(sessionId, 'default', { pid: 8, startMarker: 'next', startedAt: T(20), journaled: true }, T(20)))
                .toEqual({ changed: true, inheritedAnswerable: true })
            // Asked first; and what was made before that earlier process began is beyond anyone's records.
            expect(store.messages.sessionEpoch(sessionId)).toEqual(expect.objectContaining({
                epoch: '8:next', journaled: 1, started_at: T(20), inherited_settle_at: T(20) + DELIVERY_INHERITED_SETTLE_WAIT_MS, unjournaled_since: T(5),
            }))
        } finally {
            store.close()
        }
    })

    it('closes the clock at ten minutes, and does not move the deadline when the process that waits changes again', () => {
        expect(DELIVERY_INHERITED_SETTLE_WAIT_MS).toBe(10 * MINUTE)
        const store = open()
        try {
            const sessionId = 'epoch-twice'
            const record = (pid: number, marker: string, journaled: boolean, now: number) =>
                store.messages.recordSessionEpoch(sessionId, 'default', { pid, startMarker: marker, startedAt: now, journaled }, now)
            record(1, 'a', true, T(0))
            record(2, 'b', true, T(2))
            // It crashes again inside the ten minutes: the process after it gets its own ten, from its own start.
            expect(record(3, 'c', true, T(6))).toEqual({ changed: true, inheritedAnswerable: true })
            expect(store.messages.sessionEpoch(sessionId)?.inherited_settle_at).toBe(T(16))
        } finally {
            store.close()
        }
    })

    it('never settles by the clock a row the process now serving the session took for delivery itself', () => {
        // A prompt queued before a restart is sent by the process that came after. It is that process's own from the
        // moment it takes it — a ten-minute turn on it must not read "could not determine" from minute ten on.
        const store = open()
        try {
            const sessionId = store.sessions.getOrCreateSession('epoch-owned', { path: '/tmp', flavor: 'dsh' }, null, 'default').id
            const epoch = (pid: number, marker: string, now: number) =>
                store.messages.recordSessionEpoch(sessionId, 'default', { pid, startMarker: marker, startedAt: now, journaled: false }, now)
            const add = (localId: string) => store.messages.addMessage(sessionId, { text: localId }, localId, null, T(1))
            epoch(1, 'first', T(0))
            add('taken-by-the-first')
            // The first process had one in flight, and had lost track of another.
            store.messages.setMessagesDeliveryState(sessionId, ['taken-by-the-first'], 'dispatching')
            add('handed-over-by-replay')
            add('held-on-being-asked')
            store.messages.setMessagesDeliveryState(sessionId, ['held-on-being-asked'], 'indeterminate')
            epoch(2, 'second', T(20))

            // The second process takes two of them for delivery — one by the replay, one by answering `held` when asked.
            store.messages.setMessagesDeliveryState(sessionId, ['handed-over-by-replay'], 'dispatching')
            store.messages.markMessagesVerified(sessionId, 'held-on-being-asked', 'held', T(21))

            // However long it runs them, the clock closes only what the first process left behind.
            expect(store.messages.settleAbandonedDeliveries(sessionId, T(20), 100)).toEqual(['taken-by-the-first'])
            expect(store.messages.lookupQueuedMessage(sessionId, 'taken-by-the-first').status).toBe('indeterminate')
            expect(store.messages.lookupQueuedMessage(sessionId, 'handed-over-by-replay').status).toBe('dispatching')
            expect(store.messages.lookupQueuedMessage(sessionId, 'held-on-being-asked').status).toBe('dispatching')

            // And when that process dies in turn, its rows are a dead process's like any other.
            epoch(3, 'third', T(40))
            expect(store.messages.settleAbandonedDeliveries(sessionId, T(40), 100)).toEqual(['handed-over-by-replay', 'held-on-being-asked'])
        } finally {
            store.close()
        }
    })

    it('marks as indeterminate only what the old process took, never a row the new one has taken itself', () => {
        const store = open()
        try {
            const sessionId = store.sessions.getOrCreateSession('epoch-taken', { path: '/tmp', flavor: 'cursor' }, null, 'default').id
            const add = (localId: string, createdAt: number) => {
                store.messages.addMessage(sessionId, { text: localId }, localId, null, createdAt)
                store.messages.setMessagesDeliveryState(sessionId, [localId], 'dispatching')
            }
            add('the-old-process-took-it', T(1))
            add('the-new-process-took-it', T(30))
            expect(store.messages.markDispatchingMessagesIndeterminate(sessionId, T(20))).toEqual(['the-old-process-took-it'])
            expect(store.messages.lookupQueuedMessage(sessionId, 'the-old-process-took-it').status).toBe('indeterminate')
            expect(store.messages.lookupQueuedMessage(sessionId, 'the-new-process-took-it').status).toBe('dispatching')
        } finally {
            store.close()
        }
    })
})
