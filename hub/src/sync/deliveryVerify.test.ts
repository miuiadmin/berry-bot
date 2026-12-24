import { describe, expect, it } from 'bun:test'
import { Store } from '../store'
import { SyncEngine } from './syncEngine'
import { RpcRegistry } from '../socket/rpcRegistry'

/**
 * `verifyDelivery` is the only way out of `indeterminate`, and the one rule it must never break: the hub does not claim a
 * delivery it cannot prove, and it never resends on a guess. Each verdict is pinned here, as is the capability gate and
 * the absence of any automatic resend.
 */
function engineWithSession(options: { capable?: boolean; active?: boolean } = {}) {
    const store = new Store(':memory:')
    const engine = new SyncEngine(store, { of: () => ({ adapter: { rooms: new Map() }, sockets: new Map(), to: () => ({ emit() {} }) }) } as never, new RpcRegistry(), { broadcast() {} } as never)
    const session = store.sessions.getOrCreateSession('dv', { path: '/tmp', flavor: 'dsh', machineId: 'm-1', host: 'h' }, null, 'default')
    // The engine reads its own cache: a row inserted straight into the store is not visible to it until read once.
    engine.getSession(session.id)
    engine.getOrCreateMachine('m-1', {
        host: 'h', platform: 'linux', happyCliVersion: '0.2.10',
        capabilities: options.capable === false ? ['workspace-file-access'] : ['delivery-verify-v1'],
    }, { status: 'running' }, 'default')
    engine.handleMachineAlive({ machineId: 'm-1', time: Date.now() })
    if (options.active !== false) {
        // A live process: the hub only asks a session that has one (`handleSessionAlive` is what marks it active).
        engine.handleSessionAlive({ sid: session.id, time: Date.now() })
    }
    return { store, engine, sessionId: session.id }
}

function queueRow(store: Store, sessionId: string, localId: string) {
    // A row the hub could not prove: inserted, then parked exactly as `messages-indeterminate` parks it.
    store.messages.addMessage(sessionId, { role: 'user', content: { type: 'text', text: 'ping' } }, localId)
    store.messages.markMessagesIndeterminate(sessionId, [localId])
}

describe('verifyDelivery', () => {
    it('asks nobody when the runner cannot answer, and says the rows are unverified', async () => {
        const { engine, store, sessionId } = engineWithSession({ capable: false })
        queueRow(store, sessionId, 'lid-1')
        const result = await engine.verifyDelivery(sessionId, 'default', ['lid-1'])
        expect(result.unsupported).toBe(true)
        expect(result.verdicts).toEqual([{ localId: 'lid-1', state: 'unknown' }])
    })

    it('leaves a session with no process alone rather than inventing an answer', async () => {
        const { engine, store, sessionId } = engineWithSession({ active: false })
        queueRow(store, sessionId, 'lid-1')
        const result = await engine.verifyDelivery(sessionId, 'default', ['lid-1'])
        expect(result.unsupported).toBe(false)
        expect(result.verdicts[0]?.state).toBe('unknown')
        // Still indeterminate in storage: nobody was asked, so nothing was decided.
        expect(store.messages.getLocalMessageStates(sessionId, ['lid-1'])[0]?.deliveryState).toBe('indeterminate')
    })

    it('settles every verdict durably, and never makes a row deliverable on its own', async () => {
        const { engine, store, sessionId } = engineWithSession()
        for (const localId of ['lid-invoked', 'lid-held', 'lid-absent', 'lid-unknown']) queueRow(store, sessionId, localId)
        ;(engine as any).askDeliveryVerification = async (_sid: string, ids: string[]) => ids.map((localId) => ({
            localId,
            state: localId === 'lid-invoked' ? 'invoked' : localId === 'lid-held' ? 'held' : localId === 'lid-absent' ? 'absent' : 'unknown',
            ...(localId === 'lid-invoked' ? { invokedAt: 1_700_000_000_000 } : {}),
        }))

        await engine.verifyDelivery(sessionId, 'default', ['lid-invoked', 'lid-held', 'lid-absent', 'lid-unknown'])

        const states = store.messages.getLocalMessageStates(sessionId, ['lid-invoked', 'lid-held', 'lid-absent', 'lid-unknown'])
        const byId = new Map(states.map((state) => [state.localId, state]))
        // Invoked is the durable fact a `messages-consumed` writes — the row is delivered, not parked.
        expect(byId.get('lid-invoked')?.invokedAt).toBe(1_700_000_000_000)
        // Held stays with the process that owns it; absent and unknown stay non-deliverable until a person acts.
        expect(byId.get('lid-held')?.deliveryState).toBe('dispatching')
        expect(byId.get('lid-absent')?.deliveryState).toBe('absent')
        expect(byId.get('lid-unknown')?.deliveryState).toBe('unverified')
        for (const id of ['lid-held', 'lid-absent', 'lid-unknown']) {
            expect(byId.get(id)?.invokedAt ?? null).toBeNull()
        }
    })

    it('names the rows the sweep should ask about, oldest first and bounded; a settled answer is asked again on a later sweep (unverified is not a dead end)', () => {
        const { store, sessionId } = engineWithSession()
        for (const localId of ['a', 'b', 'c']) queueRow(store, sessionId, localId)
        expect(store.listUnverifiedLocalIds(sessionId, 2)).toEqual(['a', 'b'])
        expect(store.listUnverifiedLocalIds(sessionId, 10)).toEqual(['a', 'b', 'c'])
        store.applyDeliveryVerdicts(sessionId, [{ localId: 'a', state: 'unknown' }, { localId: 'b', state: 'absent' }], 'default', Date.now())
        // `a` was answered unknown (`unverified`) and `b` absent; both stay unfinalized for the person, and the sweep
        // may ask again about the unknown one instead of parking it forever. A closed row (`lost`) is never listed.
        expect(store.listUnverifiedLocalIds(sessionId, 10)).toEqual(['a', 'c'])
    })

    it('asks about a queued prompt that has waited too long, and hands it over again when the agent says it never got it', async () => {
        const { engine, store, sessionId } = engineWithSession()
        store.messages.addMessage(sessionId, { role: 'user', content: { type: 'text', text: 'stale' } }, 'lid-stale')
        // Ten minutes is the threshold; make it older than that.
        ;(store as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } }).db
            .prepare('UPDATE messages SET created_at = ? WHERE local_id = ?').run(Date.now() - 20 * 60_000, 'lid-stale')
        const asked: string[][] = []
        ;(engine as any).askDeliveryVerification = async (_sid: string, ids: string[]) => {
            asked.push(ids)
            return ids.map((localId) => ({ localId, state: 'absent' }))
        }
        const delivered: string[] = []
        // Patch the real service's method: the engine's tick keeps using this object, so replacing it whole left the
        // 5s timer calling a stub without `releaseMatureScheduledMessages` during a later test (2026-12-22).
        const service = (engine as any).messageService
        const original = service.deliverQueuedMessageNow
        service.deliverQueuedMessageNow = async (_sid: string, id: string) => { delivered.push(id); return { status: 'delivered', localId: id } }
        try {
            ;(engine as any).sweepUnverifiedDeliveries()
            await new Promise((resolve) => setTimeout(resolve, 10))
        } finally {
            service.deliverQueuedMessageNow = original
        }
        expect(asked).toEqual([['lid-stale']])
        expect(delivered).toEqual(['lid-stale'])
        // The row stays queued (a verdict never moves a queued row); the forced hand-over is what delivers it.
        expect(store.messages.lookupQueuedMessage(sessionId, 'lid-stale').status).toBe('queued')
    })

    it('emits messages-consumed for a row its answer turns into invoked, so clients stop showing it unconfirmed', async () => {
        const { engine, store, sessionId } = engineWithSession()
        queueRow(store, sessionId, 'lid-invoked')
        const events: Array<{ type: string; sessionId?: string; localIds?: string[] }> = []
        ;(engine as any).eventPublisher = { emit: (event: any) => { events.push(event) } }
        ;(engine as any).askDeliveryVerification = async (_sid: string, ids: string[]) => ids.map((localId) => ({
            localId, state: 'invoked', invokedAt: 1_700_000_000_123,
        }))
        await engine.verifyDelivery(sessionId, 'default', ['lid-invoked'])
        expect(events.some((event) => event.type === 'messages-consumed' && event.localIds?.[0] === 'lid-invoked')).toBe(true)
        const consumed = events.find((event) => event.type === 'messages-consumed') as { invokedAt?: number } | undefined
        expect(consumed?.invokedAt).toBe(1_700_000_000_123)
    })

    it('bounds the forced re-send of a proven-absent queued row: three attempts with backoff, then quiet', async () => {
        const { engine, store, sessionId } = engineWithSession()
        store.messages.addMessage(sessionId, { role: 'user', content: { type: 'text', text: 'stuck' } }, 'lid-stuck')
        ;(store as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } }).db
            .prepare('UPDATE messages SET created_at = ? WHERE local_id = ?').run(Date.now() - 20 * 60_000, 'lid-stuck')
        ;(engine as any).askDeliveryVerification = async (_sid: string, ids: string[]) => ids.map((localId) => ({ localId, state: 'absent' }))
        const attempts: string[] = []
        const service = (engine as any).messageService
        const original = service.deliverQueuedMessageNow
        service.deliverQueuedMessageNow = async (_sid: string, id: string) => { attempts.push(id); return { status: 'unavailable' } }
        const clock = { now: Date.now() }
        ;(engine as any).now = () => clock.now
        const { redeliverQueuedBounded } = engine as any
        const deliver = (sid: string, id: string) => service.deliverQueuedMessageNow(sid, id)
        redeliverQueuedBounded.call(engine, sessionId, 'lid-stuck', clock.now, deliver)
        await new Promise((resolve) => setTimeout(resolve, 5))
        expect(attempts).toHaveLength(1)
        // Inside the backoff window: no second attempt.
        redeliverQueuedBounded.call(engine, sessionId, 'lid-stuck', clock.now + 1_000, deliver)
        await new Promise((resolve) => setTimeout(resolve, 5))
        expect(attempts).toHaveLength(1)
        // Past the backoff: second, then third; a fourth stays quiet.
        clock.now += 11_000
        redeliverQueuedBounded.call(engine, sessionId, 'lid-stuck', clock.now, deliver)
        await new Promise((resolve) => setTimeout(resolve, 5))
        clock.now += 31_000
        redeliverQueuedBounded.call(engine, sessionId, 'lid-stuck', clock.now, deliver)
        await new Promise((resolve) => setTimeout(resolve, 5))
        clock.now += 121_000
        redeliverQueuedBounded.call(engine, sessionId, 'lid-stuck', clock.now, deliver)
        await new Promise((resolve) => setTimeout(resolve, 5))
        expect(attempts).toHaveLength(3)
        service.deliverQueuedMessageNow = original
    })

    it('reports unsupported without asking when the session process is older than 0.2.13 even on a 0.2.13+ runner', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(store, { of: () => ({ adapter: { rooms: new Map() }, sockets: new Map(), to: () => ({ emit() {} }) }) } as never, new RpcRegistry(), { broadcast() {} } as never)
        const session = store.sessions.getOrCreateSession('dv-old', { path: '/tmp', flavor: 'dsh', machineId: 'm-1', host: 'h', version: '0.2.10' }, null, 'default')
        engine.getSession(session.id)
        engine.getOrCreateMachine('m-1', {
            host: 'h', platform: 'linux', happyCliVersion: '0.2.13',
            capabilities: ['delivery-verify-v1'],
        }, { status: 'running' }, 'default')
        engine.handleMachineAlive({ machineId: 'm-1', time: Date.now() })
        engine.handleSessionAlive({ sid: session.id, time: Date.now() })
        queueRow(store, session.id, 'lid-old')

        let asked = false
        ;(engine as any).askDeliveryVerification = async () => { asked = true; return [] }

        const result = await engine.verifyDelivery(session.id, 'default', ['lid-old'])
        expect(asked).toBe(false)
        expect(result.unsupported).toBe(true)
        expect(result.verdicts).toEqual([{ localId: 'lid-old', state: 'unknown' }])
        // Storage keeps indeterminate rather than forging an answer from a timed-out ask.
        expect(store.messages.getLocalMessageStates(session.id, ['lid-old'])[0]?.deliveryState).toBe('indeterminate')
    })
})

describe('a settled row stays settled', () => {
    /**
     * Three holes the retrospective found in the read-back side of the verdicts (2026-12-17). Each is a way the hub could
     * *say* `lost` and still behave as if the row were waiting: the resend became a no-op, a late answer rewrote a live
     * row, and the queue listing offered nothing to do.
     */
    it('reads a lost row as unresolved, so a person’s resend actually goes through', async () => {
        const { store, sessionId } = engineWithSession()
        queueRow(store, sessionId, 'lid-lost')
        store.messages.markMessagesVerified(sessionId, 'lid-lost', 'lost', Date.now())
        const lookup = store.messages.lookupQueuedMessage(sessionId, 'lid-lost')
        // Not 'queued': that answer made `retryIndeterminateMessage` reply "already queued" and the resend did nothing.
        expect(lookup.status).toBe('indeterminate')
        expect(lookup.status === 'indeterminate' ? lookup.verifiedVerdict : undefined).toBe('lost')
    })

    it('never lets a verdict overwrite a row that moved on', async () => {
        const { store, sessionId } = engineWithSession()
        queueRow(store, sessionId, 'lid-live')
        store.messages.setMessagesDeliveryState(sessionId, ['lid-live'], 'queued')
        // A stale `unknown` arriving after the row went back to deliverable used to make it unverified — and `queued` is
        // the only state any delivery query accepts, so the prompt was silently dropped.
        expect(store.messages.markMessagesVerified(sessionId, 'lid-live', 'unknown', Date.now())).toBe(false)
        expect(store.messages.getLocalMessageStates(sessionId, ['lid-live'])[0]?.deliveryState).toBeUndefined()

        // Nor may `held` reopen a case the hub already closed.
        queueRow(store, sessionId, 'lid-closed')
        expect(store.messages.markMessagesVerified(sessionId, 'lid-closed', 'lost', Date.now())).toBe(true)
        expect(store.messages.markMessagesVerified(sessionId, 'lid-closed', 'held', Date.now())).toBe(false)
        expect(store.messages.getLocalMessageStates(sessionId, ['lid-closed'])[0]?.deliveryState).toBe('lost')
    })
})

describe('the capability is the process’s, and a timeout is not an answer', () => {
    /**
     * Two halves of the same retrospective finding (category C): the gate read a machine-level advertisement, so a dsh
     * session whose answerer was installed *after* connecting looked incapable and every other launcher looked capable —
     * and a five-second silence was written down as `unverified`, which nothing asks about again.
     */
    it('believes the latest heartbeat over the connect-time handshake', async () => {
        const { engine, store, sessionId } = engineWithSession({ capable: false })
        queueRow(store, sessionId, 'lid-1')
        const socket = { data: { deliveryVerify: true }, handshake: { auth: { deliveryVerify: false } } }
        ;(engine as any).cliSocketOf = () => socket
        ;(engine as any).askDeliveryVerification = async (_sid: string, ids: string[]) =>
            ids.map((localId) => ({ localId, state: 'invoked' as const, invokedAt: 1 }))
        const result = await engine.verifyDelivery(sessionId, 'default', ['lid-1'])
        expect(result.unsupported).toBe(false)
        expect(result.verdicts).toEqual([{ localId: 'lid-1', state: 'invoked', invokedAt: 1 }])

        // And a process that says it cannot answer is believed too: no ask, `unsupported`, rows untouched.
        ;(engine as any).cliSocketOf = () => ({ data: { deliveryVerify: false }, handshake: { auth: { deliveryVerify: true } } })
        const second = await engine.verifyDelivery(sessionId, 'default', ['lid-1'])
        expect(second.unsupported).toBe(true)
    })

    it('leaves rows alone when the ask times out, so the next sweep can ask again', async () => {
        const { engine, store, sessionId } = engineWithSession()
        queueRow(store, sessionId, 'lid-slow')
        ;(engine as any).askDeliveryVerification = async () => null
        const result = await engine.verifyDelivery(sessionId, 'default', ['lid-slow'])
        expect(result.verdicts[0]?.state).toBe('unknown')
        // Not persisted: silence is not a verdict, so the row is still the question it was.
        expect(store.messages.getLocalMessageStates(sessionId, ['lid-slow'])[0]?.deliveryState).toBe('indeterminate')
    })
})

/**
 * A session whose process is in the room, on a socket with an id of its own — so that a replay can be recorded as
 * handed to that socket, which is what tells "still waiting" from "handed over and refused".
 */
function engineWithSessionSocket() {
    const store = new Store(':memory:')
    const rooms = new Map<string, Set<string>>()
    const sockets = new Map<string, { id: string; connected: boolean; handshake: { auth: Record<string, unknown> } }>()
    const io = {
        of: () => ({
            adapter: { rooms },
            sockets,
            to: () => ({ emit() {} }),
        }),
    }
    const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
    const session = store.sessions.getOrCreateSession('dv-waiting', { path: '/tmp', flavor: 'dsh', machineId: 'm-1', host: 'h' }, null, 'default')
    const room = `session:${session.id}`
    /** Put a process's socket in the session's room, alone — the only arrangement the hub asks or hands rows over in. */
    const sitInRoom = (socketId: string) => {
        sockets.set(socketId, { id: socketId, connected: true, handshake: { auth: { sessionId: session.id } } })
        rooms.set(room, new Set([socketId]))
    }
    sitInRoom('sock-1')
    engine.getSession(session.id)
    engine.getOrCreateMachine('m-1', {
        host: 'h', platform: 'linux', happyCliVersion: '0.2.10', capabilities: ['delivery-verify-v1'],
    }, { status: 'running' }, 'default')
    engine.handleMachineAlive({ machineId: 'm-1', time: Date.now() })
    engine.handleSessionAlive({ sid: session.id, time: Date.now() })
    /** A second session, with a process's socket alone in its room. */
    const addSessionSocket = (socketId: string, sessionId: string) => {
        sockets.set(socketId, { id: socketId, connected: true, handshake: { auth: { sessionId } } })
        rooms.set(`session:${sessionId}`, new Set([socketId]))
        engine.getSession(sessionId)
    }
    const ageRow = (localId: string, ageMs: number) => {
        ;(store as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } }).db
            .prepare('UPDATE messages SET created_at = ? WHERE local_id = ?').run(Date.now() - ageMs, localId)
    }
    return { store, engine, sessionId: session.id, rooms, ageRow, reconnect: sitInRoom, addSessionSocket }
}

function waitingRow(store: Store, sessionId: string, localId: string) {
    store.messages.addMessage(sessionId, { role: 'user', content: { type: 'text', text: `prompt ${localId}` } }, localId)
}

describe('a waiting row the process was handed and will not take', () => {
    /**
     * 2026-12-22: a task prompt was queued, the line dropped, and the process came back keeping the prompt as "outcome
     * unknown". The hub replayed it on every heartbeat, the process refused it every time and answered `unknown` when
     * asked, and the hub — holding the row as plain `queued` — did nothing with that answer for 3h27m. The wait had no
     * end because nothing distinguished "still waiting" from "handed over and refused".
     */
    it('records it as unverified, so the wait ends and a person or a task\'s clock can settle it', async () => {
        const { store, engine, sessionId } = engineWithSessionSocket()
        waitingRow(store, sessionId, 'lid-682')
        // A heartbeat: the hub hands the waiting row to the process's socket.
        engine.handleSessionAlive({ sid: sessionId, time: Date.now() })
        const events: Array<{ type: string; sessionId?: string; verdicts?: unknown }> = []
        ;(engine as any).eventPublisher = { emit: (event: (typeof events)[number]) => { events.push(event) } }
        ;(engine as any).askDeliveryVerification = async (_sid: string, ids: string[]) => ids.map((localId) => ({ localId, state: 'unknown' }))

        const result = await engine.verifyDelivery(sessionId, 'default', ['lid-682'])

        expect(result.verdicts).toEqual([{ localId: 'lid-682', state: 'unknown' }])
        expect(store.messages.lookupQueuedMessage(sessionId, 'lid-682')).toMatchObject({ status: 'indeterminate', verifiedVerdict: 'unknown' })
        expect(events.filter((event) => event.type === 'delivery-verified')).toEqual([
            { type: 'delivery-verified', sessionId, verdicts: [{ localId: 'lid-682', state: 'unknown' }] },
        ])
        // Not waiting any more, so not handed over any more: nothing is replayed into a refusal.
        expect((engine as any).messageService.replayImmediateQueuedMessages(sessionId)).toBe(0)
        // And never resent on the hub's own authority: only the proof of `absent` allows that.
        expect(store.messages.listAbsentLocalIds(sessionId, 10)).toEqual([])
    })

    it('counts a first hand-over too: a row the hub gave the process as it was sent — not replayed — is refused on the same terms', async () => {
        const { store, engine, sessionId, ageRow } = engineWithSessionSocket()
        ;(engine as any).askDeliveryVerification = async (_sid: string, ids: string[]) => ids.map((localId) => ({ localId, state: 'unknown' }))

        // The line drops right after the hub hands the row over: there is no later heartbeat to record the hand-over.
        await engine.sendMessage(sessionId, { text: 'prompt at a first hand-over', localId: 'lid-first' })
        const handed = (engine as any).queuedHandedTo as Map<string, Map<string, string>>
        expect(handed.get(sessionId)?.get('lid-first')).toBe('sock-1')

        ageRow('lid-first', 61_000)
        await engine.verifyDelivery(sessionId, 'default', ['lid-first'])
        expect(store.messages.lookupQueuedMessage(sessionId, 'lid-first')).toMatchObject({ status: 'indeterminate', verifiedVerdict: 'unknown' })
    })

    it('leaves a waiting row alone when the process answering was never handed it', async () => {
        const { store, engine, sessionId, reconnect } = engineWithSessionSocket()
        waitingRow(store, sessionId, 'lid-new')
        // The process came back on a new connection: to this one nothing has been handed yet.
        reconnect('sock-2')
        const events: Array<{ type: string; verdicts?: unknown }> = []
        ;(engine as any).eventPublisher = { emit: (event: (typeof events)[number]) => { events.push(event) } }
        ;(engine as any).askDeliveryVerification = async (_sid: string, ids: string[]) => ids.map((localId) => ({ localId, state: 'unknown' }))

        const result = await engine.verifyDelivery(sessionId, 'default', ['lid-new'])

        // A process that has just started answers `unknown` about every row older than itself. That is not a refusal:
        // the row is still waiting, and taking it for refused would drop a prompt nothing ever ran.
        expect(result.verdicts[0]?.state).toBe('unknown')
        expect(store.messages.lookupQueuedMessage(sessionId, 'lid-new').status).toBe('queued')
        // Nothing is written, and nothing is announced about the row to the clients either.
        expect(events.filter((event) => event.type === 'delivery-verified')).toEqual([])

        // The next heartbeat hands it over like any other waiting row — and from then on its answer counts.
        engine.handleSessionAlive({ sid: sessionId, time: Date.now() })
        await engine.verifyDelivery(sessionId, 'default', ['lid-new'])
        expect(store.messages.lookupQueuedMessage(sessionId, 'lid-new')).toMatchObject({ status: 'indeterminate', verifiedVerdict: 'unknown' })
    })

    it('asks about a handed-over row a minute after it was queued — not ten', async () => {
        const { store, engine, sessionId, ageRow } = engineWithSessionSocket()
        waitingRow(store, sessionId, 'lid-old-enough')
        waitingRow(store, sessionId, 'lid-too-young')
        ageRow('lid-old-enough', 61_000)
        ageRow('lid-too-young', 30_000)
        // A heartbeat hands over every row waiting at that moment.
        engine.handleSessionAlive({ sid: sessionId, time: Date.now() })
        // …and one more arrives afterwards, nine minutes old by its own clock: to this connection nothing has been
        // handed of it, so for it only the ten-minute rule applies.
        waitingRow(store, sessionId, 'lid-never-handed')
        ageRow('lid-never-handed', 9 * 60_000)
        const asked: string[][] = []
        ;(engine as any).askDeliveryVerification = async (_sid: string, ids: string[]) => {
            asked.push(ids)
            return ids.map((localId) => ({ localId, state: 'held' }))
        }

        ;(engine as any).sweepUnverifiedDeliveries()
        await new Promise((resolve) => setTimeout(resolve, 10))

        // Asked at once: the one row this connection was handed that has waited a minute.
        expect(asked).toEqual([['lid-old-enough']])
        for (const localId of ['lid-old-enough', 'lid-too-young', 'lid-never-handed']) {
            expect(store.messages.lookupQueuedMessage(sessionId, localId).status, localId).toBe('queued')
        }
    })

    it('stops tracking a handed-over row once it is taken, so a reused localId starts clean', async () => {
        const { store, engine, sessionId } = engineWithSessionSocket()
        waitingRow(store, sessionId, 'lid-once')
        engine.handleSessionAlive({ sid: sessionId, time: Date.now() })
        const handed = (engine as any).queuedHandedTo as Map<string, Map<string, string>>
        expect(handed.get(sessionId)?.get('lid-once')).toBe('sock-1')

        // Taken by the process: the record of the hand-over has done its job.
        store.messages.markMessagesInvoked(sessionId, ['lid-once'], Date.now())
        ;(engine as any).askDeliveryVerification = async () => []
        ;(engine as any).sweepUnverifiedDeliveries()
        await new Promise((resolve) => setTimeout(resolve, 10))
        expect(handed.get(sessionId)?.has('lid-once') ?? false).toBe(false)
    })

    it('keeps each session’s handed-over rows to itself: one session’s pile of waiting prompts never pushes another’s out of the record', async () => {
        // 2026-12-24: the record was one list of 2048 for the whole hub, so at 300 sessions with 20 prompts each the
        // earliest sessions' rows fell out of it — and a row that then got refused had nothing left to settle it.
        const { store, engine, sessionId, addSessionSocket, ageRow } = engineWithSessionSocket()
        const other = store.sessions.getOrCreateSession('dv-pile', { path: '/tmp', flavor: 'dsh', machineId: 'm-1', host: 'h' }, null, 'default')
        const pile = other.id
        addSessionSocket('sock-pile', pile)
        waitingRow(store, sessionId, 'lid-mine')
        for (let i = 0; i < 1_050; i += 1) waitingRow(store, pile, `lid-pile-${i}`)
        engine.handleSessionAlive({ sid: pile, time: Date.now() })
        engine.handleSessionAlive({ sid: sessionId, time: Date.now() })
        const handed = (engine as any).queuedHandedTo as Map<string, Map<string, string>>
        // The pile is cut to what one session may keep (its oldest go first); the other session's row is untouched.
        expect(handed.get(pile)?.size).toBe(1_000)
        expect(handed.get(pile)?.has('lid-pile-0')).toBe(false)
        expect(handed.get(sessionId)?.get('lid-mine')).toBe('sock-1')

        // And the other session's row is still settled when its process refuses it.
        ageRow('lid-mine', 61_000)
        ;(engine as any).askDeliveryVerification = async (_sid: string, ids: string[]) => ids.map((localId) => ({ localId, state: 'unknown' }))
        await engine.verifyDelivery(sessionId, 'default', ['lid-mine'])
        expect(store.messages.lookupQueuedMessage(sessionId, 'lid-mine')).toMatchObject({ status: 'indeterminate', verifiedVerdict: 'unknown' })
    })
})

describe('verifyDelivery and the process that answered', () => {
    it('tells the process which prompts its answer settled, once they are written down — and tells it once', async () => {
        const store = new Store(':memory:')
        const rooms = new Map<string, Set<string>>()
        const sockets = new Map<string, unknown>()
        const engine = new SyncEngine(
            store,
            { of: () => ({ adapter: { rooms }, sockets, to: () => ({ emit() {} }) }) } as never,
            new RpcRegistry(),
            { broadcast() {} } as never
        )
        const session = store.sessions.getOrCreateSession('dv-settled', { path: '/tmp', flavor: 'dsh', machineId: 'm-1', host: 'h' }, null, 'default')
        engine.getSession(session.id)
        engine.getOrCreateMachine('m-1', {
            host: 'h', platform: 'linux', happyCliVersion: '0.2.70',
            capabilities: ['delivery-verify-v1'],
        }, { status: 'running' }, 'default')
        engine.handleMachineAlive({ machineId: 'm-1', time: Date.now() })
        engine.handleSessionAlive({ sid: session.id, time: Date.now() })
        for (const localId of ['lid-invoked', 'lid-held']) queueRow(store, session.id, localId)

        const said: Array<{ event: string; payload: unknown }> = []
        sockets.set('socket-1', {
            id: 'socket-1',
            connected: true,
            handshake: { auth: { sessionId: session.id } },
            emit: (event: string, payload: unknown) => { said.push({ event, payload }) },
            timeout: () => ({
                emitWithAck: async () => ({ verdicts: [
                    { localId: 'lid-invoked', state: 'invoked', invokedAt: 1_700_000_000_000 },
                    { localId: 'lid-held', state: 'held' },
                ] }),
            }),
        })
        rooms.set(`session:${session.id}`, new Set(['socket-1']))

        await engine.verifyDelivery(session.id, 'default', ['lid-invoked', 'lid-held'])
        // Written down first (`invokedAt` is the row's now), then said: a `held` row is not settled and is not named.
        expect(store.messages.getLocalMessageStates(session.id, ['lid-invoked'])[0]?.invokedAt).toBe(1_700_000_000_000)
        expect(said).toEqual([{ event: 'delivery-settled', payload: { sid: session.id, localIds: ['lid-invoked'] } }])

        // Asked about again, a row that was already settled is not named a second time.
        await engine.verifyDelivery(session.id, 'default', ['lid-invoked'])
        expect(said).toHaveLength(1)
    })
})
