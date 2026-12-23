import { describe, expect, it } from 'bun:test'
import { Store } from '../store'
import { SyncEngine } from './syncEngine'
import { RpcRegistry } from '../socket/rpcRegistry'
import { DELIVERY_HELD_LIST_MAX } from './syncEngine'

/**
 * What the hub sends a process on each heartbeat. Until 2026-12-24 that was the whole text of every prompt still waiting,
 * every ten seconds, to a process that already had it and dropped it as a repeat. The process now says what it holds, and
 * the hub sends only what is missing — with every way of saying nothing meaning "send everything", as before.
 */
function hubWithSession() {
    const store = new Store(':memory:')
    const rooms = new Map<string, Set<string>>()
    const sockets = new Map<string, { id: string; connected: boolean; handshake: { auth: Record<string, unknown> } }>()
    /** Every `update` the hub sent into a room or to a socket, in order. */
    const sent: Array<{ target: string; localId: string | null | undefined }> = []
    const io = {
        of: () => ({
            adapter: { rooms },
            sockets,
            to: (target: string) => ({
                emit: (_event: string, update: { body?: { message?: { localId?: string | null } } }) => {
                    sent.push({ target, localId: update?.body?.message?.localId })
                },
                timeout: () => ({ emit: (_event: string, _update: unknown, ack?: (error: null, responses: unknown[]) => void) => ack?.(null, []) }),
            }),
        }),
    }
    const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
    const session = store.sessions.getOrCreateSession('replay-held', { path: '/tmp', flavor: 'dsh', machineId: 'm-1', host: 'h' }, null, 'default')
    const room = `session:${session.id}`
    const sitInRoom = (socketId: string) => {
        sockets.set(socketId, { id: socketId, connected: true, handshake: { auth: { sessionId: session.id } } })
        rooms.set(room, new Set([socketId]))
    }
    sitInRoom('sock-1')
    engine.getSession(session.id)
    engine.getOrCreateMachine('m-1', { host: 'h', platform: 'linux', happyCliVersion: '0.2.10', capabilities: ['delivery-verify-v1'] }, { status: 'running' }, 'default')
    engine.handleMachineAlive({ machineId: 'm-1', time: Date.now() })
    /** One heartbeat from the process in the room. */
    const heartbeat = (heldLocalIds?: string[]) => engine.handleSessionAlive({ sid: session.id, time: Date.now(), thinking: true, ...(heldLocalIds ? { heldLocalIds } : {}) })
    const waiting = (localId: string) => store.messages.lookupQueuedMessage(session.id, localId).status
    /** What the hub sent into the session's room after the `mark`th send to anyone. */
    const sentSince = (mark: number) => sent.slice(mark).filter((row) => row.target === room).map((row) => row.localId)
    return { store, engine, sessionId: session.id, heartbeat, waiting, sent, sentSince, sitInRoom, rooms, room }
}

describe('the heartbeat replay sends only what the process does not hold', () => {
    it('leaves out what the heartbeat names, and sends the rest', () => {
        const { store, sessionId, heartbeat, waiting, sent, sentSince } = hubWithSession()
        for (const localId of ['lid-a', 'lid-b', 'lid-c']) store.messages.addMessage(sessionId, { role: 'user', content: { type: 'text', text: `prompt ${localId}` } }, localId)

        // A heartbeat from a process that says nothing (an older build): everything is sent.
        let mark = sent.length
        heartbeat()
        expect(sentSince(mark)).toEqual(['lid-a', 'lid-b', 'lid-c'])

        // It holds two of the three: only the third is sent, and nothing changes for any row.
        mark = sent.length
        heartbeat(['lid-a', 'lid-b'])
        expect(sentSince(mark)).toEqual(['lid-c'])
        for (const localId of ['lid-a', 'lid-b', 'lid-c']) expect(waiting(localId), localId).toBe('queued')

        // It holds all three: nothing is sent.
        mark = sent.length
        heartbeat(['lid-a', 'lid-b', 'lid-c'])
        expect(sentSince(mark)).toEqual([])
    })

    it('sends a row again as soon as a heartbeat stops naming it — the process dropped it back to the hub', () => {
        const { store, sessionId, heartbeat, sent, sentSince } = hubWithSession()
        for (const localId of ['lid-a', 'lid-b']) store.messages.addMessage(sessionId, { role: 'user', content: { type: 'text', text: `prompt ${localId}` } }, localId)

        heartbeat(['lid-a', 'lid-b'])
        const mark = sent.length
        heartbeat(['lid-a'])
        expect(sentSince(mark)).toEqual(['lid-b'])
    })

    it('counts a list only when it can be whole: too long, or holding something that is not an id, it says nothing', () => {
        const { store, sessionId, heartbeat, sent, sentSince } = hubWithSession()
        store.messages.addMessage(sessionId, { role: 'user', content: { type: 'text', text: 'prompt' } }, 'lid-a')

        const tooLong = Array.from({ length: DELIVERY_HELD_LIST_MAX + 1 }, (_, i) => `lid-${i}`)
        let mark = sent.length
        heartbeat(tooLong)
        expect(sentSince(mark)).toEqual(['lid-a'])

        mark = sent.length
        heartbeat(['lid-a', 7 as unknown as string])
        expect(sentSince(mark)).toEqual(['lid-a'])

        mark = sent.length
        heartbeat(['lid-a', ''])
        expect(sentSince(mark)).toEqual(['lid-a'])
    })

    it('says nothing when the room has no single process to speak for it', () => {
        const { store, sessionId, heartbeat, sent, sentSince, sitInRoom, rooms, room } = hubWithSession()
        store.messages.addMessage(sessionId, { role: 'user', content: { type: 'text', text: 'prompt' } }, 'lid-a')

        // Two connections in the room for a moment (a reconnect overlapping its predecessor): the list could be one
        // process's, and the other may not have the row yet.
        sitInRoom('sock-2')
        rooms.get(room)!.add('sock-1')
        const mark = sent.length
        heartbeat(['lid-a'])
        expect(sentSince(mark)).toEqual(['lid-a'])
    })

    it('replays everything on connect and on ready, whatever any heartbeat said', () => {
        const { store, engine, sessionId, heartbeat, sent, sentSince } = hubWithSession()
        for (const localId of ['lid-a', 'lid-b']) store.messages.addMessage(sessionId, { role: 'user', content: { type: 'text', text: `prompt ${localId}` } }, localId)
        heartbeat(['lid-a', 'lid-b'])

        // The replay a connection's arrival and a turn's end make takes no list.
        const mark = sent.length
        expect((engine as unknown as { messageService: { replayImmediateQueuedMessages(sid: string): number } }).messageService.replayImmediateQueuedMessages(sessionId)).toBe(2)
        expect(sentSince(mark)).toEqual(['lid-a', 'lid-b'])
    })
})
