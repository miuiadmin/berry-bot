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
