import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import { getFlavorLabel } from '@berry/protocol'
import type { SyncEvent } from '@berry/protocol/types'
import { Store } from '../store'
import type { StoredMessage } from '../store'
import type { EventPublisher } from './eventPublisher'
import { SessionCache } from './sessionCache'
import {
    HUB_TURN_STALL_FIRST_NOTICE_MS,
    HUB_TURN_STALL_MAX_NOTICES,
    HUB_TURN_STALL_REPEAT_MS,
    TurnNotices,
    readTurnEnd,
    turnEndNotice,
    turnStallNotice,
    type TurnEndReading
} from './turnNotices'

const MINUTE = 60_000
const DSH = getFlavorLabel('dsh')

function row(id: string, content: unknown): StoredMessage {
    return { id, sessionId: 's', content, createdAt: 0, seq: 0, localId: null, invokedAt: null } as unknown as StoredMessage
}
const prompt = { role: 'user', content: { type: 'text', text: 'continue' }, meta: { sentFrom: 'cli' } }
const thinking = (characters: number, id = 'r') => ({ role: 'agent', content: { type: 'codex', data: { type: 'reasoning', message: 't'.repeat(characters), id } } })
const text = (message: string) => ({ role: 'agent', content: { type: 'codex', data: { type: 'message', message } } })
const toolCall = (name: string, status = 'completed') => ({ role: 'agent', content: { type: 'codex', data: { type: 'tool-call', name, callId: name, input: {}, status } } })
const toolResult = (callId: string, isError = false) => ({ role: 'agent', content: { type: 'codex', data: { type: 'tool-call-result', callId, output: 'ok', is_error: isError } } })
const usage = () => ({ role: 'agent', content: { type: 'codex', data: { type: 'token_count', info: { total: {} } } } })
const ready = () => ({ role: 'agent', content: { id: 'e', type: 'event', data: { type: 'ready' } } })
const launcherNotice = (message: string) => ({ role: 'agent', content: { id: 'n', type: 'event', data: { type: 'message', message } } })
const claude = (...blocks: unknown[]) => ({ role: 'agent', content: { type: 'output', data: { type: 'assistant', message: { content: blocks } } } })

/** The turn of 2026-12-24 23:26, by shape: a plan in text, three tool calls, a thinking block of 33 739 characters, then the end. */
const incident = [
    row('p', prompt),
    row('t1', thinking(3_243, 'r1')),
    row('m1', text('Wrapping up: checking the project files first.')),
    row('c1', toolCall('list')), row('r1', toolResult('list')),
    row('c2', toolCall('grep')), row('r2', toolResult('grep')),
    row('c3', toolCall('read')), row('r3', toolResult('read')),
    row('u', usage()),
    row('t2', thinking(33_739, 'r2')),
    row('ready', ready())
]

function createCapturingPublisher(events: SyncEvent[]): EventPublisher {
    return { emit: (event: SyncEvent) => { events.push(event) } } as unknown as EventPublisher
}

function setup(flavor = 'dsh') {
    const store = new Store(':memory:')
    const cache = new SessionCache(store, createCapturingPublisher([]))
    const session = cache.getOrCreateSession(
        `turn-notices-${flavor}-${Math.random().toString(36).slice(2, 8)}`,
        { path: '/tmp/project', host: 'localhost', flavor },
        null,
        'default'
    )
    let now = 1_800_000_000_000
    const clock = spyOn(Date, 'now').mockImplementation(() => now)
    const published: SyncEvent[] = []
    const notices = new TurnNotices({
        store,
        getSession: (id) => cache.getSession(id),
        turnSilences: (at) => cache.agentTurnSilences(at),
        publish: (event) => { published.push(event) },
        now: () => now
    })
    return {
        store, cache, session, notices, published,
        advance: (ms: number) => { now += ms },
        /** A heartbeat of a process that is still there and still in its turn. */
        heartbeat: () => { cache.handleSessionAlive({ sid: session.id, time: now, thinking: true }) }
    }
}

function storedNotices(store: Store, sessionId: string): string[] {
    return store.messages.getMessages(sessionId, 200).flatMap((message) => {
        const content = message.content as { role?: string; content?: { type?: string; data?: { type?: string; message?: string } } } | null
        if (content?.role !== 'agent' || content.content?.type !== 'event' || content.content.data?.type !== 'message') return []
        return [String(content.content.data.message)]
    })
}

describe('readTurnEnd', () => {
    it('reads the 2026-12-24 turn as ended on its thinking block, whatever text came earlier in the turn', () => {
        expect(readTurnEnd(incident, 'ready')).toEqual({ kind: 'thinking', characters: 33_739 })
        expect(turnEndNotice(DSH, readTurnEnd(incident, 'ready'))).toBe(
            `${DSH} ended this turn without a text reply. Its last output was a thinking block (33,739 characters). Send a message to continue.`
        )
    })

    it('reads the newest end, and says nothing for an end that something already followed', () => {
        const rows = [...incident, row('p2', prompt), row('m2', text('next turn')), row('ready2', ready())]
        expect(readTurnEnd(rows, 'ready2')).toEqual({ kind: 'text' })
        expect(readTurnEnd(rows, 'ready')).toEqual({ kind: 'silent', reason: 'launcher-spoke' })
        // The hub's own line after an end counts the same way: one end, one line.
        const said = [...incident, row('hub', launcherNotice(`${DSH} ended this turn without a text reply.`))]
        expect(readTurnEnd(said, 'ready')).toEqual({ kind: 'silent', reason: 'launcher-spoke' })
    })

    it('says nothing for a turn that ends with a text reply', () => {
        const reading = readTurnEnd([row('p', prompt), row('t', thinking(500)), row('m', text('Done.')), row('u', usage()), row('ready', ready())], 'ready')
        expect(reading).toEqual({ kind: 'text' })
        expect(turnEndNotice(DSH, reading)).toBeNull()
    })

    it('names the tool call a turn ended on, and says when it failed', () => {
        const endedOnCall = readTurnEnd([row('p', prompt), row('c', toolCall('check_project_files')), row('ready', ready())], 'ready')
        expect(endedOnCall).toEqual({ kind: 'tool-call', name: 'check_project_files', failed: false })
        expect(turnEndNotice(DSH, endedOnCall)).toBe(
            `${DSH} ended this turn without a text reply. Its last output was the tool call check_project_files. Send a message to continue.`
        )
        const endedOnResult = readTurnEnd([row('p', prompt), row('c', toolCall('build')), row('r', toolResult('build', true)), row('ready', ready())], 'ready')
        expect(turnEndNotice(DSH, endedOnResult)).toBe(
            `${DSH} ended this turn without a text reply. Its last output was a tool result, which failed. Send a message to continue.`
        )
    })

    it.each(['AskUserQuestion', 'request_user_input', 'functions.ask_user_question', 'ExitPlanMode', 'exit_plan_mode'])(
        'says nothing when the turn ended on %s: it waits for the person', (name) => {
            const reading = readTurnEnd([row('p', prompt), row('c', toolCall(name)), row('ready', ready())], 'ready')
            expect(reading).toEqual({ kind: 'silent', reason: 'waiting' })
            expect(turnEndNotice(DSH, reading)).toBeNull()
        }
    )

    it('says nothing when the launcher said something itself in the turn', () => {
        for (const notice of ['Session aborted', 'Turn truncated: the model hit its output limit before finishing (max_tokens).',
            'DSH prompt failed: connection reset', `${DSH} has sent nothing for 8 minutes and the turn is still open.`]) {
            const reading = readTurnEnd([row('p', prompt), row('t', thinking(200)), row('n', launcherNotice(notice)), row('ready', ready())], 'ready')
            expect(reading).toEqual({ kind: 'silent', reason: 'launcher-spoke' })
        }
    })

    it('says nothing when the agent reported the error itself', () => {
        const reading = readTurnEnd([row('p', prompt), row('e', { role: 'agent', content: { type: 'codex', data: { type: 'error', message: 'boom' } } }), row('ready', ready())], 'ready')
        expect(reading).toEqual({ kind: 'silent', reason: 'launcher-spoke' })
    })

    it('says nothing for a turn with no output between its prompt and its end, or that it cannot find the end of', () => {
        expect(readTurnEnd([row('p', prompt), row('ready', ready())], 'ready')).toEqual({ kind: 'silent', reason: 'no-output' })
        expect(readTurnEnd([row('ready0', ready()), row('ready', ready())], 'ready')).toEqual({ kind: 'silent', reason: 'no-output' })
        expect(readTurnEnd([row('u', usage()), row('ready', ready())], 'ready')).toEqual({ kind: 'silent', reason: 'unreadable' })
        expect(readTurnEnd([], 'ready')).toEqual({ kind: 'silent', reason: 'unreadable' })
    })

    it('never reads a shape it does not know as "no reply"', () => {
        const unknown = { role: 'agent', content: { type: 'codex', data: { type: 'a-kind-added-later', text: 'the answer' } } }
        expect(readTurnEnd([row('p', prompt), row('x', unknown), row('ready', ready())], 'ready')).toEqual({ kind: 'silent', reason: 'no-output' })
        const stringContent = { role: 'assistant', content: 'the answer' }
        expect(readTurnEnd([row('p', prompt), row('x', stringContent), row('ready', ready())], 'ready')).toEqual({ kind: 'text' })
    })

    it('reads Claude turns: text, thinking only, a tool call only, and skips the tool results sent back as user output', () => {
        const textBlock = { type: 'text', text: 'All set.' }
        const thinkBlock = { type: 'thinking', thinking: 'considering'.repeat(10) }
        const toolBlock = (name: string) => ({ type: 'tool_use', id: 'tu1', name, input: {} })
        expect(readTurnEnd([row('a', claude(thinkBlock, textBlock)), row('ready', ready())], 'ready')).toEqual({ kind: 'text' })
        expect(readTurnEnd([row('a', claude(thinkBlock)), row('ready', ready())], 'ready')).toEqual({ kind: 'thinking', characters: 110 })
        expect(readTurnEnd([row('a', claude(thinkBlock, toolBlock('Edit'))), row('ready', ready())], 'ready')).toEqual({ kind: 'tool-call', name: 'Edit', failed: false })
        expect(readTurnEnd([row('a', claude(toolBlock('AskUserQuestion'))), row('ready', ready())], 'ready')).toEqual({ kind: 'silent', reason: 'waiting' })
        const toolResultRow = { role: 'agent', content: { type: 'output', data: { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'file contents' }] } } } }
        expect(readTurnEnd([row('a', claude(toolBlock('Edit'))), row('tr', toolResultRow), row('ready', ready())], 'ready')).toEqual({ kind: 'tool-call', name: 'Edit', failed: false })
    })
})

describe('TurnNotices.onTurnEnd', () => {
    const stores: Store[] = []
    afterEach(() => { for (const store of stores.splice(0)) store.close() })
    afterEach(() => { spyOn(Date, 'now').mockRestore() })
    const setupAndTrack = (flavor?: string) => { const made = setup(flavor); stores.push(made.store); return made }

    function storeTurn(store: Store, sessionId: string, contents: unknown[]): string {
        let lastId = ''
        for (const content of contents) lastId = store.messages.addMessageSweepingLiveSnapshots(sessionId, content).message.id
        return lastId
    }

    it('writes one line, stored the way a launcher notice is stored, and hands it to the clients', () => {
        const { store, session, notices, published } = setupAndTrack()
        const readyId = storeTurn(store, session.id, incident.map((message) => message.content))
        const before = store.messages.getMessages(session.id, 200).length
        notices.onTurnEnd(session.id, readyId)
        const rows = store.messages.getMessages(session.id, 200)
        expect(rows.length).toBe(before + 1)
        expect(storedNotices(store, session.id)).toEqual([
            `${DSH} ended this turn without a text reply. Its last output was a thinking block (33,739 characters). Send a message to continue.`
        ])
        expect(published).toHaveLength(1)
        expect(published[0]).toMatchObject({ type: 'message-received', sessionId: session.id, message: { id: rows[before]!.id, seq: rows[before]!.seq, localId: null } })
        expect((published[0] as { message: { content: unknown } }).message.content).toEqual(rows[before]!.content)
    })

    it('says nothing when the turn ended with a text reply', () => {
        const { store, session, notices, published } = setupAndTrack()
        const readyId = storeTurn(store, session.id, [prompt, text('Done.'), ready()])
        notices.onTurnEnd(session.id, readyId)
        expect(published).toEqual([])
        expect(storedNotices(store, session.id)).toEqual([])
    })

    it('says nothing for a turn the hub stopped, until that stop is ten minutes old', () => {
        const { store, session, notices, published, advance } = setupAndTrack()
        const readyId = storeTurn(store, session.id, [prompt, thinking(2_000), ready()])
        notices.noteAbort(session.id)
        notices.onTurnEnd(session.id, readyId)
        expect(published).toEqual([])
        notices.noteAbort(session.id)
        advance(10 * MINUTE + 1)
        notices.onTurnEnd(session.id, readyId)
        expect(storedNotices(store, session.id)).toHaveLength(1)
    })

    it('says nothing for a session it does not know, and nothing twice for one end', () => {
        const { store, session, notices, published } = setupAndTrack()
        expect(() => notices.onTurnEnd('no-such-session', null)).not.toThrow()
        expect(published).toEqual([])
        const readyId = storeTurn(store, session.id, [prompt, thinking(2_000), ready()])
        notices.onTurnEnd(session.id, readyId)
        notices.onTurnEnd(session.id, readyId)
        expect(storedNotices(store, session.id)).toHaveLength(1)
        expect(published).toHaveLength(1)
    })

    it('names the agent by its flavor, and "Agent" when the flavor is unknown', () => {
        expect(turnEndNotice('Agent', { kind: 'tool-call', name: 'x', failed: false })).toContain('Agent ended this turn')
        const claudeNotices = setupAndTrack('claude')
        const readyId = storeTurn(claudeNotices.store, claudeNotices.session.id, [prompt, claude({ type: 'thinking', thinking: 'hm'.repeat(50) }), ready()])
        claudeNotices.notices.onTurnEnd(claudeNotices.session.id, readyId)
        expect(storedNotices(claudeNotices.store, claudeNotices.session.id)).toEqual([
            `${getFlavorLabel('claude')} ended this turn without a text reply. Its last output was a thinking block (100 characters). Send a message to continue.`
        ])
    })
})

describe('TurnNotices.sweep', () => {
    const stores: Store[] = []
    afterEach(() => { for (const store of stores.splice(0)) store.close() })
    afterEach(() => { spyOn(Date, 'now').mockRestore() })
    const setupAndTrack = () => { const made = setup(); stores.push(made.store); return made }

    /** The agent opens its own turn and has produced nothing since `start`. */
    function openTurn(cache: SessionCache, sessionId: string, start: number): void {
        cache.handleSessionAlive({ sid: sessionId, time: start, thinking: true })
        cache.recordAgentProgress(sessionId, start)
    }

    it('says nothing for six minutes, then once, then every five minutes while the turn stays open and quiet', () => {
        const { store, cache, session, notices, published, advance, heartbeat } = setupAndTrack()
        const start = Date.now()
        openTurn(cache, session.id, start)
        advance(5 * MINUTE)
        heartbeat()
        notices.sweep()
        expect(published).toEqual([])
        advance(HUB_TURN_STALL_FIRST_NOTICE_MS - 5 * MINUTE)
        heartbeat()
        notices.sweep()
        expect(storedNotices(store, session.id)).toEqual([turnStallNotice(DSH, 6 * MINUTE)])
        expect(storedNotices(store, session.id)[0]).toBe(
            `${DSH} has sent nothing for 6 minutes and the turn is still open. It may be waiting on the model or running a long tool call. `
            + 'If this goes on for far longer than usual, stop the turn and send the message again.'
        )
        advance(HUB_TURN_STALL_REPEAT_MS - MINUTE)
        heartbeat()
        notices.sweep()
        expect(storedNotices(store, session.id)).toHaveLength(1)
        advance(MINUTE)
        heartbeat()
        notices.sweep()
        expect(storedNotices(store, session.id)).toHaveLength(2)
        expect(storedNotices(store, session.id)[1]).toContain('for 11 minutes')
    })

    it('speaks of a turn\'s silences six times at most, the sixth saying so, however much the agent then produces', () => {
        const { store, cache, session, notices, advance, heartbeat } = setupAndTrack()
        openTurn(cache, session.id, Date.now())
        // An hour, swept every five minutes with the process still answering.
        for (let i = 0; i < 12; i += 1) {
            advance(5 * MINUTE)
            heartbeat()
            notices.sweep()
        }
        const lines = storedNotices(store, session.id)
        expect(lines).toHaveLength(HUB_TURN_STALL_MAX_NOTICES)
        expect(lines[4]).not.toContain('last time')
        expect(lines[5]).toContain('This is the last time it is said until')
        // Something produced after the last line does not start the count over within the same turn.
        cache.recordAgentProgress(session.id, Date.now())
        advance(5 * MINUTE)
        heartbeat()
        notices.sweep()
        expect(storedNotices(store, session.id)).toHaveLength(6)
    })

    it('after the first line, a new silence of the same turn is five minutes in, counted from whatever came last', () => {
        const { store, cache, session, notices, advance, heartbeat } = setupAndTrack()
        openTurn(cache, session.id, Date.now())
        advance(HUB_TURN_STALL_FIRST_NOTICE_MS)
        heartbeat()
        notices.sweep()
        expect(storedNotices(store, session.id)).toHaveLength(1)
        cache.recordAgentProgress(session.id, Date.now())
        advance(HUB_TURN_STALL_REPEAT_MS - MINUTE)
        heartbeat()
        notices.sweep()
        expect(storedNotices(store, session.id)).toHaveLength(1)
        advance(MINUTE)
        heartbeat()
        notices.sweep()
        const again = storedNotices(store, session.id)
        expect(again).toHaveLength(2)
        expect(again[1]).toContain('for 5 minutes')
        expect(again[1]).not.toContain('last time')
    })

    it('is quiet again as soon as the agent produces something, and for good once the turn closes', () => {
        const { store, cache, session, notices, advance, heartbeat } = setupAndTrack()
        const start = Date.now()
        openTurn(cache, session.id, start)
        advance(6 * MINUTE)
        heartbeat()
        notices.sweep()
        expect(storedNotices(store, session.id)).toHaveLength(1)
        // A launcher's own line is a stored row: it counts as progress and starts the clock over — from here the
        // next silence of this turn is a repeat's worth, so nothing is said at four minutes.
        cache.recordAgentProgress(session.id, start + 6 * MINUTE)
        advance(HUB_TURN_STALL_REPEAT_MS - MINUTE)
        heartbeat()
        notices.sweep()
        expect(storedNotices(store, session.id)).toHaveLength(1)
        cache.handleSessionAlive({ sid: session.id, time: Date.now(), thinking: false })
        advance(HUB_TURN_STALL_FIRST_NOTICE_MS)
        cache.handleSessionAlive({ sid: session.id, time: Date.now(), thinking: false })
        notices.sweep()
        expect(storedNotices(store, session.id)).toHaveLength(1)
        openTurn(cache, session.id, Date.now())
        advance(HUB_TURN_STALL_FIRST_NOTICE_MS)
        heartbeat()
        notices.sweep()
        expect(storedNotices(store, session.id)).toHaveLength(2)
    })

    it('stays silent when the process stopped answering heartbeats: that is a session going away, not one working quietly', () => {
        const { store, cache, session, notices, advance } = setupAndTrack()
        openTurn(cache, session.id, Date.now())
        advance(20 * MINUTE)
        notices.sweep()
        expect(storedNotices(store, session.id)).toEqual([])
    })

    it('stays silent while a question or a permission is waiting for the person', () => {
        const { store, cache, session, notices, advance, heartbeat } = setupAndTrack()
        const start = Date.now()
        openTurn(cache, session.id, start)
        cache.getSession(session.id)!.agentState = { requests: { 'request-1': { tool: 'AskUserQuestion' } } as never }
        advance(6 * MINUTE)
        heartbeat()
        notices.sweep()
        expect(storedNotices(store, session.id)).toEqual([])
    })

    it('never counts a prompt the hub is holding for an idle agent as a turn at work', () => {
        const { store, cache, session, notices, advance } = setupAndTrack()
        cache.handleSessionAlive({ sid: session.id, time: Date.now(), thinking: false })
        cache.markMessageQueued(session.id, Date.now())
        expect(cache.getSession(session.id)?.thinking).toBe(true)
        advance(30 * MINUTE)
        notices.sweep()
        expect(storedNotices(store, session.id)).toEqual([])
    })

    it('speaks of a turn that had gone quiet before the hub restarted, for as long as it has really been quiet', () => {
        const { store, session, advance } = setupAndTrack()
        // A command ran for thirty minutes without a message, then the hub restarted — and every deployment restarts it.
        const startedAt = Date.now() - 30 * MINUTE
        store.turns.open(session.id, 'default', startedAt, 'agent')
        store.messages.addMessage(session.id, { role: 'agent', content: { type: 'text', text: 'running tests' } }, undefined, null, startedAt + MINUTE)
        const restarted = new SessionCache(store, createCapturingPublisher([]))
        restarted.closeTurnsLeftOpen()
        restarted.reloadAll()
        const published: SyncEvent[] = []
        const notices = new TurnNotices({
            store,
            getSession: (id) => restarted.getSession(id),
            turnSilences: (at) => restarted.agentTurnSilences(at),
            publish: (event) => { published.push(event) },
            now: () => Date.now()
        })
        const heartbeat = () => { restarted.handleSessionAlive({ sid: session.id, time: Date.now(), thinking: true }) }

        // 0.2.76 said nothing here: this process had seen no progress of a turn that began before it did.
        heartbeat()
        notices.sweep()
        expect(storedNotices(store, session.id)).toEqual([turnStallNotice(DSH, 29 * MINUTE)])

        // The silence is counted from what the agent last produced, not from the restart.
        advance(4 * MINUTE)
        heartbeat()
        notices.sweep()
        expect(storedNotices(store, session.id)).toHaveLength(1)
        advance(MINUTE)
        heartbeat()
        notices.sweep()
        const lines = storedNotices(store, session.id)
        expect(lines).toHaveLength(2)
        expect(lines[1]).toContain('for 34 minutes')

        // Something the agent produces starts the clock over, by the process that restarted as by the one before it:
        // the next silence of this turn is a repeat's worth, so nothing is said at four minutes, and something at five.
        restarted.recordAgentProgress(session.id, Date.now())
        advance(4 * MINUTE)
        heartbeat()
        notices.sweep()
        expect(storedNotices(store, session.id)).toHaveLength(2)
        advance(MINUTE)
        heartbeat()
        notices.sweep()
        expect(storedNotices(store, session.id)).toHaveLength(3)
        expect(storedNotices(store, session.id)[2]).toContain('for 5 minutes')
    })
})

describe('turnEndNotice', () => {
    it('returns null for every reading that has nothing to say', () => {
        const silent: TurnEndReading[] = [
            { kind: 'text' },
            { kind: 'silent', reason: 'no-output' },
            { kind: 'silent', reason: 'launcher-spoke' },
            { kind: 'silent', reason: 'waiting' },
            { kind: 'silent', reason: 'unreadable' }
        ]
        for (const reading of silent) expect(turnEndNotice(DSH, reading)).toBeNull()
    })
})
