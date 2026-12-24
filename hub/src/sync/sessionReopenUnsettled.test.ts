import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import { Store } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import {
    REOPEN_UNSETTLED_BACKOFF_MS,
    REOPEN_UNSETTLED_FIRST_MS,
    REOPEN_UNSETTLED_GIVE_UP_MS,
    REOPEN_UNSETTLED_HUB_START_MS,
    REOPEN_UNSETTLED_STABLE_MS,
    SyncEngine,
    type ResumeSessionResult
} from './syncEngine'

/**
 * A session's process is reported gone with prompts nobody has settled, and the hub opens the session again by itself:
 * for which sessions, asked where, how soon, how often, when it stands back — and what becomes of a message sent while
 * the session is being opened.
 *
 * What a resume does on the machine is a stub: the engine's own `resumeSession` is replaced by one that writes down
 * what it was asked and answers what the test says.
 */

const NAMESPACE = 'default'
const MACHINE = 'machine-1'
const OTHER_MACHINE = 'machine-2'
const PID = 4242
const START_MARKER = 'Mon Jan  1 00:00:00 2024'

type Wanted = { sessionId: string; namespace: string; machineId: string; dueAt: number; tries: number; inFlight: boolean }
type Streak = { tries: number; failedSince: number | null; openedAt: number | null }

type Internals = {
    reopenWanted: Map<string, Wanted>
    reopenStreak: Map<string, Streak>
    resumeTails: Map<string, Promise<ResumeSessionResult>>
    historyActionsInFlight: Set<string>
    machineCache: { getMachine(machineId: string): { active: boolean } | undefined }
    sessionCache: { refreshSession(sessionId: string): unknown }
    pumpReopens(now?: number): void
    forgetRestartStateFromTick(): void
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
const userText = (text: string) => ({ role: 'user' as const, content: { type: 'text' as const, text } })

function make(store: Store = new Store(':memory:')) {
    const io = {
        of: () => ({ to: () => ({ emit() {} }), adapter: { rooms: new Map() }, sockets: new Map() }),
        emit() {},
    }
    const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
    const internals = engine as unknown as Internals

    /** A machine of the account, its runner online or not. A host is where a runner keeps what it wrote down. */
    const machine = (machineId: string, online: boolean, host = `${machineId}.local`): void => {
        engine.getOrCreateMachine(machineId, { host, platform: 'linux', happyCliVersion: '0.2.69' }, null, NAMESPACE)
        if (online) engine.handleMachineAlive({ machineId, time: Date.now() })
        else internals.machineCache.getMachine(machineId)!.active = false
    }

    /**
     * A session running on a machine in a process that keeps records (`journaled`: said on its heartbeat, as a new CLI
     * says it), with one prompt waiting.
     */
    const session = (tag: string, options: { machineId?: string; journaled?: boolean; withPrompt?: boolean } = {}) => {
        const machineId = options.machineId ?? MACHINE
        const created = engine.getOrCreateSession(tag, {
            path: '/tmp/project',
            host: `${machineId}.local`,
            machineId,
            hostPid: PID,
            hostStartMarker: START_MARKER,
            startedBy: 'runner',
            lifecycleState: 'running',
            flavor: 'claude',
            claudeSessionId: `claude-${tag}`,
        }, null, NAMESPACE, 'sonnet')
        if (options.withPrompt !== false) store.messages.addMessage(created.id, userText(`prompt of ${tag}`), `local-${tag}`)
        const alive = (thinking = true): void => {
            engine.handleSessionAlive({ sid: created.id, time: Date.now(), thinking, mode: 'remote', deliveryJournal: options.journaled !== false })
        }
        alive()
        return { session: created, id: created.id, tag, alive }
    }

    /** The session's runner reports its process gone without a word (a crash). */
    const processDied = (id: string, machineId = MACHINE): boolean => engine.handleSessionChildExited({
        machineId, namespace: NAMESPACE, sid: id, pid: PID, processStartMarker: START_MARKER,
        exitKind: 'unexpected_exit', time: Date.now(),
    })

    type Ask = { sessionId: string; namespace: string; opts: { origin?: string } | undefined }
    /** What the engine asked for, and a way to answer each ask, in that order. */
    const asks: Ask[] = []
    const answers: Array<(result: ResumeSessionResult) => void> = []
    engine.resumeSession = (async (sessionId: string, namespace: string, opts: { origin?: string }) => {
        asks.push({ sessionId, namespace, opts })
        return await new Promise<ResumeSessionResult>((resolve) => { answers.push(resolve) })
    }) as typeof engine.resumeSession

    /** Let the asks and answers of the engine's chains run their course. */
    const settle = async (): Promise<void> => { for (let i = 0; i < 6; i++) await delay(0) }

    /** The two-second mark of everything wanted so far, by the sweep's clock. */
    const firstTriesDue = (): number => Date.now() + REOPEN_UNSETTLED_FIRST_MS

    /** What a person or the clock decided about a row ("will not be sent again"), written as the store writes it. */
    const recordedAsLost = (id: string, localId: string): void => {
        (store as unknown as { db: { prepare(sql: string): { run(...params: unknown[]): unknown } } }).db
            .prepare("UPDATE messages SET delivery_state = 'lost' WHERE session_id = ? AND local_id = ?").run(id, localId)
    }

    /** Everything wanted so far has been waiting longer than its first pause, by the real clock. */
    const waitingTooLong = (): void => {
        for (const wanted of internals.reopenWanted.values()) wanted.dueAt = Date.now() - 1
    }

    return { store, engine, internals, machine, session, processDied, asks, answers, settle, firstTriesDue, waitingTooLong, recordedAsLost }
}

describe('a process reported gone, with prompts nobody has settled', () => {
    afterEach(() => {
        spyOn(console, 'info').mockRestore()
        spyOn(console, 'warn').mockRestore()
    })

    it('is opened again by the hub, on the machine it died on', async () => {
        const { engine, machine, session, processDied, internals, asks, settle, firstTriesDue } = make()
        try {
            machine(MACHINE, true)
            const { id } = session('reopen-plain')
            expect(processDied(id)).toBe(true)
            expect(engine.getSession(id)?.active).toBe(false)

            expect(internals.reopenWanted.get(id)).toMatchObject({ namespace: NAMESPACE, machineId: MACHINE, tries: 0, inFlight: false })
            internals.pumpReopens(firstTriesDue())
            await settle()
            expect(asks).toEqual([{ sessionId: id, namespace: NAMESPACE, opts: { origin: 'automatic' } }])
        } finally { engine.stop() }
    })

    it('is not left for the next sweep: the first try comes two seconds after the notice', async () => {
        const { engine, machine, session, processDied, asks } = make()
        try {
            machine(MACHINE, true)
            const { id } = session('reopen-soon')
            processDied(id)
            // Three seconds: the sweep's tick is five.
            await delay(REOPEN_UNSETTLED_FIRST_MS + 1_000)
            expect(asks.map((ask) => ask.sessionId)).toEqual([id])
        } finally { engine.stop() }
    })

    it('is left for a person when its process kept no record of what it was given', () => {
        const { engine, machine, session, processDied, internals } = make()
        try {
            machine(MACHINE, true)
            const neverSaid = session('reopen-unjournaled', { journaled: false })
            expect(processDied(neverSaid.id)).toBe(true)
            expect(internals.reopenWanted.has(neverSaid.id)).toBe(false)
            // No record of any process of it.
            expect(internals.reopenStreak.has(neverSaid.id)).toBe(false)
        } finally { engine.stop() }
    })

    it('is left alone when every prompt of it is settled, or is a record nobody can settle', () => {
        const { store, engine, machine, session, processDied, internals, recordedAsLost } = make()
        try {
            machine(MACHINE, true)
            const nothingWaiting = session('reopen-nothing', { withPrompt: false })
            expect(processDied(nothingWaiting.id)).toBe(true)
            expect(internals.reopenWanted.has(nothingWaiting.id)).toBe(false)

            const taken = session('reopen-taken')
            store.messages.markMessagesInvoked(taken.id, [`local-${taken.tag}`], Date.now())
            expect(processDied(taken.id)).toBe(true)
            expect(internals.reopenWanted.has(taken.id)).toBe(false)

            // `lost`: "may have run, will not be sent again" — a record, not something a process could answer.
            const lost = session('reopen-lost')
            recordedAsLost(lost.id, `local-${lost.tag}`)
            expect(store.messages.hasUnsettledLocalMessages(lost.id, Date.now())).toBe(false)
            expect(processDied(lost.id)).toBe(true)
            expect(internals.reopenWanted.has(lost.id)).toBe(false)

            // A prompt for later is not waiting yet.
            const later = session('reopen-later', { withPrompt: false })
            store.messages.addMessage(later.id, userText('tomorrow'), 'local-tomorrow', Date.now() + 60_000)
            expect(processDied(later.id)).toBe(true)
            expect(internals.reopenWanted.has(later.id)).toBe(false)
        } finally { engine.stop() }
    })

    it('waits for a machine that is away, and the wait is not a try', async () => {
        const { engine, machine, session, processDied, internals, asks, settle, firstTriesDue } = make()
        try {
            machine(MACHINE, false)
            const { id } = session('reopen-away')
            expect(processDied(id)).toBe(true)

            // However long it is away.
            internals.pumpReopens(firstTriesDue())
            internals.pumpReopens(Date.now() + REOPEN_UNSETTLED_GIVE_UP_MS)
            await settle()
            expect(asks).toEqual([])
            expect(internals.reopenWanted.get(id)).toMatchObject({ tries: 0, inFlight: false })

            // Back (a laptop woken, its runner started): asked on the next pass, and still as a first try.
            engine.handleMachineAlive({ machineId: MACHINE, time: Date.now() })
            internals.pumpReopens(Date.now() + REOPEN_UNSETTLED_GIVE_UP_MS)
            await settle()
            expect(asks.map((ask) => ask.sessionId)).toEqual([id])
        } finally { engine.stop() }
    })

    it('is not opened on another host in the machine\'s place, but on a runner of the same host', () => {
        const { engine, machine, session, processDied, internals, asks, firstTriesDue } = make()
        try {
            machine(MACHINE, false)
            // Another machine of the account is online; what settles these prompts is not on it.
            machine(OTHER_MACHINE, true)
            const { id } = session('reopen-elsewhere')
            expect(processDied(id)).toBe(true)
            internals.pumpReopens(firstTriesDue())
            expect(asks).toEqual([])

            // A runner of the same host under another id (one installed again): the records are there.
            machine('machine-1-again', true, `${MACHINE}.local`)
            internals.pumpReopens(firstTriesDue())
            expect(asks.map((ask) => ask.sessionId)).toEqual([id])
            expect(internals.reopenWanted.get(id)?.machineId).toBe('machine-1-again')
        } finally { engine.stop() }
    })

    it('opens one session of a machine at a time, and the next as soon as that one is answered', async () => {
        const { engine, machine, session, processDied, internals, asks, answers, settle, waitingTooLong } = make()
        try {
            machine(MACHINE, true)
            const first = session('reopen-chain-1')
            const second = session('reopen-chain-2')
            const third = session('reopen-chain-3')
            for (const { id } of [first, second, third]) expect(processDied(id)).toBe(true)
            waitingTooLong()

            internals.pumpReopens()
            expect(asks.map((ask) => ask.sessionId)).toEqual([first.id])
            // Asked again while the first is still being opened: nothing more is asked of the machine.
            internals.pumpReopens()
            expect(asks).toHaveLength(1)

            answers[0]!({ type: 'success', sessionId: first.id })
            await settle()
            // Not on the sweep's next tick: the machine is free, the next is asked now.
            expect(asks.map((ask) => ask.sessionId)).toEqual([first.id, second.id])

            answers[1]!({ type: 'error', code: 'resume_failed', message: 'spawn failed' })
            await settle()
            expect(asks.map((ask) => ask.sessionId)).toEqual([first.id, second.id, third.id])
            expect(internals.reopenWanted.has(first.id)).toBe(false)
            expect(internals.reopenWanted.get(second.id)).toMatchObject({ tries: 1, inFlight: false })
            expect(internals.reopenWanted.get(third.id)).toMatchObject({ inFlight: true })
        } finally { engine.stop() }
    })

    it('does not hold one machine\'s sessions for another machine\'s', () => {
        const { engine, machine, session, processDied, internals, asks, firstTriesDue } = make()
        try {
            machine(MACHINE, true)
            machine(OTHER_MACHINE, true)
            const here = session('reopen-two-machines-1')
            const there = session('reopen-two-machines-2', { machineId: OTHER_MACHINE })
            expect(processDied(here.id)).toBe(true)
            expect(processDied(there.id, OTHER_MACHINE)).toBe(true)

            internals.pumpReopens(firstTriesDue())
            expect(asks.map((ask) => ask.sessionId).sort()).toEqual([here.id, there.id].sort())
        } finally { engine.stop() }
    })

    it('tries again after a try that failed, further apart each time, and keeps trying while the machine is there', async () => {
        const { engine, machine, session, processDied, internals, asks, answers, settle, firstTriesDue } = make()
        const said: string[] = []
        const warn = spyOn(console, 'warn').mockImplementation((line: unknown) => { said.push(String(line)) })
        try {
            machine(MACHINE, true)
            const { id } = session('reopen-backoff')
            expect(processDied(id)).toBe(true)

            internals.pumpReopens(firstTriesDue())
            // Every pause of the ladder, and twice past its end.
            for (let failed = 1; failed <= REOPEN_UNSETTLED_BACKOFF_MS.length + 2; failed++) {
                expect(asks).toHaveLength(failed)
                const answeredAt = Date.now()
                answers[failed - 1]!({ type: 'error', code: 'resume_failed', message: 'spawn failed' })
                await settle()
                const wanted = internals.reopenWanted.get(id)!
                expect(wanted).toMatchObject({ tries: failed, inFlight: false })
                const pause = REOPEN_UNSETTLED_BACKOFF_MS[Math.min(failed, REOPEN_UNSETTLED_BACKOFF_MS.length) - 1]!
                expect(wanted.dueAt).toBeGreaterThanOrEqual(answeredAt + pause)
                expect(wanted.dueAt).toBeLessThanOrEqual(Date.now() + pause)
                // Not before its time…
                internals.pumpReopens(wanted.dueAt - 1)
                expect(asks).toHaveLength(failed)
                // …and then.
                internals.pumpReopens(wanted.dueAt + 1)
            }
            // Past the ladder's end it is still owed, at the ladder's last pace: not left to a person.
            expect(internals.reopenWanted.has(id)).toBe(true)
            expect(said.filter((line) => line.includes('not opened again yet'))).toHaveLength(REOPEN_UNSETTLED_BACKOFF_MS.length + 2)
            expect(said.some((line) => line.includes('left for a person to open'))).toBe(false)
        } finally { warn.mockRestore(); engine.stop() }
    })

    it('counts a machine that went away between the sweep and the ask as no try', async () => {
        const { engine, machine, session, processDied, internals, asks, answers, settle, firstTriesDue } = make()
        try {
            machine(MACHINE, true)
            const { id } = session('reopen-vanished')
            expect(processDied(id)).toBe(true)
            internals.pumpReopens(firstTriesDue())
            answers[0]!({ type: 'error', code: 'no_machine_online', message: 'No machine online' })
            await settle()
            expect(internals.reopenWanted.get(id)).toMatchObject({ tries: 0, inFlight: false })
            expect(asks).toHaveLength(1)
        } finally { engine.stop() }
    })

    it('leaves a session its owner stopped alone', async () => {
        const { engine, machine, session, processDied, internals, asks, answers, settle, firstTriesDue } = make()
        const warn = spyOn(console, 'warn').mockImplementation(() => {})
        try {
            machine(MACHINE, true)
            const { id } = session('reopen-stopped')
            expect(processDied(id)).toBe(true)
            internals.pumpReopens(firstTriesDue())
            answers[0]!({ type: 'error', code: 'user_stopped', message: 'The session was stopped by its owner; it is opened again only by hand' })
            await settle()
            expect(internals.reopenWanted.has(id)).toBe(false)
            internals.pumpReopens(Date.now() + REOPEN_UNSETTLED_GIVE_UP_MS)
            expect(asks).toHaveLength(1)
        } finally { warn.mockRestore(); engine.stop() }
    })

    it('counts a process it opened that died again at once as the same incident, not a new one', async () => {
        const { engine, machine, session, processDied, internals, asks, answers, settle, firstTriesDue } = make()
        spyOn(console, 'info').mockImplementation(() => {})
        try {
            machine(MACHINE, true)
            const { id, alive } = session('reopen-dies-at-once')
            expect(processDied(id)).toBe(true)
            internals.pumpReopens(firstTriesDue())
            answers[0]!({ type: 'error', code: 'resume_failed', message: 'spawn failed' })
            await settle()
            expect(internals.reopenWanted.get(id)!.tries).toBe(1)
            internals.pumpReopens(Date.now() + REOPEN_UNSETTLED_BACKOFF_MS[0]! + REOPEN_UNSETTLED_FIRST_MS)
            answers[1]!({ type: 'success', sessionId: id })
            await settle()
            expect(internals.reopenWanted.has(id)).toBe(false)

            // The process that came died within the minute: two tries of this incident are behind it.
            alive(true)
            expect(processDied(id)).toBe(true)
            expect(internals.reopenWanted.get(id)).toMatchObject({ tries: 2, inFlight: false })
            expect(internals.reopenWanted.get(id)!.dueAt - Date.now()).toBeGreaterThanOrEqual(REOPEN_UNSETTLED_BACKOFF_MS[1]! - 50)

            // A process that lived: its later death is a new incident, with the first pause again.
            internals.pumpReopens(internals.reopenWanted.get(id)!.dueAt + 1)
            expect(asks).toHaveLength(3)
            answers[2]!({ type: 'success', sessionId: id })
            await settle()
            internals.reopenStreak.get(id)!.openedAt = Date.now() - REOPEN_UNSETTLED_STABLE_MS - 1
            alive(true)
            expect(processDied(id)).toBe(true)
            expect(internals.reopenWanted.get(id)).toMatchObject({ tries: 0 })
            expect(internals.reopenWanted.get(id)!.dueAt - Date.now()).toBeGreaterThanOrEqual(REOPEN_UNSETTLED_FIRST_MS - 50)
        } finally { engine.stop() }
    })

    it('leaves a session for a person after a day of tries that failed', async () => {
        const { engine, machine, session, processDied, internals, asks, answers, settle, firstTriesDue } = make()
        const said: string[] = []
        const warn = spyOn(console, 'warn').mockImplementation((line: unknown) => { said.push(String(line)) })
        try {
            machine(MACHINE, true)
            const byFailures = session('reopen-day-failures')
            expect(processDied(byFailures.id)).toBe(true)
            internals.reopenStreak.get(byFailures.id)!.failedSince = Date.now() - REOPEN_UNSETTLED_GIVE_UP_MS - 1
            internals.pumpReopens(firstTriesDue())
            answers[0]!({ type: 'error', code: 'resume_failed', message: 'spawn failed' })
            await settle()
            expect(internals.reopenWanted.has(byFailures.id)).toBe(false)

            // The same, when what gave the tries away was their processes dying again.
            const byDeaths = session('reopen-day-deaths')
            expect(processDied(byDeaths.id)).toBe(true)
            internals.pumpReopens(firstTriesDue())
            answers[1]!({ type: 'success', sessionId: byDeaths.id })
            await settle()
            // A day of tries behind the process that came.
            internals.reopenStreak.get(byDeaths.id)!.failedSince = Date.now() - REOPEN_UNSETTLED_GIVE_UP_MS - 1
            byDeaths.alive(true)
            expect(processDied(byDeaths.id)).toBe(true)
            expect(internals.reopenWanted.has(byDeaths.id)).toBe(false)
            expect(said.filter((line) => line.includes('left for a person to open'))).toHaveLength(2)
        } finally { warn.mockRestore(); engine.stop() }
    })

    it('lets a session go that was opened by someone else, archived, or with nothing left to settle', () => {
        const { store, engine, machine, session, processDied, internals, asks, firstTriesDue } = make()
        try {
            machine(MACHINE, true)
            const openedByHand = session('reopen-by-hand')
            expect(processDied(openedByHand.id)).toBe(true)
            openedByHand.alive(true)
            internals.pumpReopens(firstTriesDue())
            expect(internals.reopenWanted.has(openedByHand.id)).toBe(false)

            const settledMeanwhile = session('reopen-settled')
            expect(processDied(settledMeanwhile.id)).toBe(true)
            store.messages.markMessagesInvoked(settledMeanwhile.id, [`local-${settledMeanwhile.tag}`], Date.now())
            internals.pumpReopens(firstTriesDue())
            expect(internals.reopenWanted.has(settledMeanwhile.id)).toBe(false)

            const archived = session('reopen-archived')
            expect(processDied(archived.id)).toBe(true)
            const row = engine.getSession(archived.id)!
            store.sessions.updateSessionMetadata(archived.id, { ...row.metadata!, lifecycleState: 'archived' }, row.metadataVersion, NAMESPACE)
            internals.sessionCache.refreshSession(archived.id)
            internals.pumpReopens(firstTriesDue())
            expect(internals.reopenWanted.has(archived.id)).toBe(false)
            expect(asks).toEqual([])
        } finally { engine.stop() }
    })

    it('forgets what it kept of a session that is gone', async () => {
        const { engine, machine, session, processDied, internals } = make()
        try {
            machine(MACHINE, true)
            const { id } = session('reopen-gone')
            expect(processDied(id)).toBe(true)
            expect(internals.reopenStreak.has(id)).toBe(true)

            await engine.deleteSession(id)
            internals.pumpReopens(Date.now() + REOPEN_UNSETTLED_GIVE_UP_MS)
            internals.forgetRestartStateFromTick()
            expect(internals.reopenWanted.has(id)).toBe(false)
            expect(internals.reopenStreak.has(id)).toBe(false)
        } finally { engine.stop() }
    })
})

describe('a hub that starts over sessions whose processes are gone', () => {
    const said: string[] = []
    afterEach(() => { spyOn(console, 'info').mockRestore() })

    /** The world a last hub process left: sessions with prompts waiting, of several kinds, their processes dead. */
    const worldLeftBehind = (): { store: Store; owed: string[]; notOwed: string[] } => {
        const { store, engine, machine, session } = make()
        try {
            machine(MACHINE, true)
            const owed = [session('start-owed-1').id, session('start-owed-2').id]
            const settled = session('start-settled')
            store.messages.markMessagesInvoked(settled.id, [`local-${settled.tag}`], Date.now())
            const unjournaled = session('start-unjournaled', { journaled: false })
            const archived = session('start-archived')
            const row = engine.getSession(archived.id)!
            store.sessions.updateSessionMetadata(archived.id, { ...row.metadata!, lifecycleState: 'archived' }, row.metadataVersion, NAMESPACE)
            // Its machine was taken out of the hub while the session stayed.
            const machineGone = session('start-machine-gone', { machineId: 'machine-gone' })
            return { store, owed, notOwed: [settled.id, unjournaled.id, archived.id, machineGone.id] }
        } finally {
            engine.stop()
        }
    }

    it('reads off the store what the last hub process owed, and only that', () => {
        const info = spyOn(console, 'info').mockImplementation((line: unknown) => { said.push(String(line)) })
        const { store, owed, notOwed } = worldLeftBehind()
        const restarted = make(store)
        try {
            expect(owed.every((id) => restarted.internals.reopenWanted.has(id))).toBe(true)
            expect(notOwed.every((id) => !restarted.internals.reopenWanted.has(id))).toBe(true)
            expect(said.some((line) => line.includes('2 session(s) with prompts nobody has settled are looked after from hub start'))).toBe(true)
            // A process that is running says so again soon after the hub comes up: the first try waits for that.
            const dueAt = restarted.internals.reopenWanted.get(owed[0]!)!.dueAt
            expect(dueAt - Date.now()).toBeGreaterThanOrEqual(REOPEN_UNSETTLED_HUB_START_MS - 200)
        } finally { restarted.engine.stop() }
    })

    it('lets go of one whose process says it is alive, and opens one whose process said nothing', async () => {
        const { store, owed } = worldLeftBehind()
        const restarted = make(store)
        try {
            restarted.engine.handleMachineAlive({ machineId: MACHINE, time: Date.now() })
            // By the clock the sweep keeps: up to the moment they are due, and past it.
            const dueAt = Math.min(...owed.map((id) => restarted.internals.reopenWanted.get(id)!.dueAt))
            restarted.internals.pumpReopens(dueAt - 1)
            expect(restarted.asks).toEqual([])

            // One of the two is running after all, and slow to say so.
            restarted.engine.handleSessionAlive({ sid: owed[0]!, time: Date.now(), thinking: true, mode: 'remote', deliveryJournal: true })
            restarted.internals.pumpReopens(dueAt + 1)
            expect(restarted.internals.reopenWanted.has(owed[0]!)).toBe(false)
            expect(restarted.asks.map((ask) => ask.sessionId)).toEqual([owed[1]])
        } finally { restarted.engine.stop() }
    })

})

describe('a message sent while the session is being opened again', () => {
    const opening = (): { tail: Promise<ResumeSessionResult>; done: (result: ResumeSessionResult) => void } => {
        let done!: (result: ResumeSessionResult) => void
        const tail = new Promise<ResumeSessionResult>((resolve) => { done = resolve })
        return { tail, done }
    }

    it('waits for the opening instead of being refused', async () => {
        const { store, engine, session, internals } = make()
        try {
            const { id } = session('message-while-opening')
            // The process that came already reports life; the resume is not done with the transcript.
            const resume = opening()
            internals.resumeTails.set(id, resume.tail)
            internals.historyActionsInFlight.add(id)

            let taken = false
            const sending = engine.sendMessage(id, { text: 'and one more thing', localId: 'sent-while-opening' }).then(() => { taken = true })
            await delay(30)
            expect(taken).toBe(false)
            expect(store.messages.getLocalMessageStates(id, ['sent-while-opening'])).toEqual([])

            // The resume is done: the message is taken.
            internals.historyActionsInFlight.delete(id)
            internals.resumeTails.delete(id)
            resume.done({ type: 'success', sessionId: id })
            await sending
            expect(store.messages.getLocalMessageStates(id, ['sent-while-opening']).map((state) => state.localId)).toEqual(['sent-while-opening'])
        } finally { engine.stop() }
    })

    it('goes on when the opening it waited for failed', async () => {
        const { store, engine, session, internals } = make()
        try {
            const { id } = session('message-after-failed-opening')
            const resume = opening()
            internals.resumeTails.set(id, resume.tail)
            const sending = engine.sendMessage(id, { text: 'still here', localId: 'sent-after-failed-opening' })
            await delay(30)
            internals.resumeTails.delete(id)
            resume.done({ type: 'error', code: 'resume_failed', message: 'Session failed to become active' })
            await sending
            expect(store.messages.getLocalMessageStates(id, ['sent-after-failed-opening']).map((state) => state.localId)).toEqual(['sent-after-failed-opening'])
        } finally { engine.stop() }
    })

    it('is still refused while something other than an opening holds the transcript', async () => {
        const { engine, session, internals } = make()
        try {
            const { id } = session('message-while-forking')
            internals.historyActionsInFlight.add(id)
            await expect(engine.sendMessage(id, { text: 'too early', localId: 'sent-while-forking' })).rejects.toThrow('Conversation history action already in progress')
        } finally { engine.stop() }
    })
})
