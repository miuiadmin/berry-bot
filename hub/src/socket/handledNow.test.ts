import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _resetConfigurationForTests, createConfiguration } from '../configuration'
import { Store } from '../store'
import type { SyncEvent } from '../sync/syncEngine'
import { isHandledWhateverTheDatabase } from './handledNow'
import { createSocketServer } from './server'

/**
 * A socket as the hub's connection handlers meet it: what they register is kept, and `emit` hands an event to every
 * listener registered for it — the registered function, which is the gate's from the connection on.
 */
function socketAsTheHubSeesIt(id: string) {
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
    const socket = {
        id,
        data: { namespace: 'ns-now' },
        handshake: { auth: {} },
        on(event: string, ...handlers: Array<(...args: unknown[]) => void>) {
            for (const handler of handlers) (listeners.get(event) ?? listeners.set(event, []).get(event)!).push(handler)
            return socket
        },
        emit(event: string, ...args: unknown[]) {
            for (const handler of listeners.get(event) ?? []) handler.apply(socket, args)
        },
    }
    return socket
}

async function until(what: () => boolean, ms = 5_000): Promise<void> {
    const deadline = Date.now() + ms
    while (!what()) {
        if (Date.now() > deadline) throw new Error('not in time')
        await Bun.sleep(10)
    }
}

const NAMESPACE = 'ns-now'

describe('what only says what is so is handled while another process holds the database', () => {
    let home: string | null = null
    let previousHome: string | undefined

    beforeAll(async () => {
        previousHome = process.env.BERRY_HOME
        home = mkdtempSync(join(tmpdir(), 'berry-handled-now-home-'))
        process.env.BERRY_HOME = home
        _resetConfigurationForTests()
        await createConfiguration()
    })

    afterAll(() => {
        _resetConfigurationForTests()
        if (previousHome === undefined) delete process.env.BERRY_HOME
        else process.env.BERRY_HOME = previousHome
    })

    it('said of the events that only say what is so, and of no other', () => {
        for (const event of [
            'ping', 'rpc-register', 'rpc-unregister', 'disconnect', 'message-stream-delta', 'message-stream-end',
            'terminal:create', 'terminal:write', 'terminal:resize', 'terminal:close',
            'agent-terminal:subscribe', 'agent-terminal:unsubscribe', 'agent-terminal:resize', 'agent-terminal:input', 'agent-terminal:output',
        ]) {
            expect(isHandledWhateverTheDatabase(event), event).toBe(true)
        }
        // The heartbeats write, and are kept; so is all that writes on the hub's own say-so.
        for (const event of [
            'session-alive', 'machine-alive', 'session-ready', 'session-end', 'session-child-exited',
            'message', 'messages-consumed', 'messages-indeterminate', 'messages-steer-state', 'native-queue-message',
            'update-state', 'update-metadata', 'machine-update-state', 'machine-update-metadata', 'machine-agy-models-changed',
            'terminal', 'agent-terminal', '', 'terminal-error',
        ]) {
            expect(isHandledWhateverTheDatabase(event), event).toBe(false)
        }
    })

    it('through a lock: a ping is answered, a handler is registered and let go of, a socket that went away is gone, and a stream goes on typing — while a heartbeat waits', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'berry-handled-now-'))
        const path = join(dir, 'hub.db')
        const store = new Store(path)
        const other = new Database(path, { create: true, readwrite: true, strict: true })
        const session = store.sessions.getOrCreateSession('streaming', { path: '/tmp/streaming', host: 'localhost' }, null, NAMESPACE)
        const told: SyncEvent[] = []
        const heartbeats: string[] = []
        const { io, rpcRegistry } = createSocketServer({
            store,
            jwtSecret: new Uint8Array(32),
            onWebappEvent: (event) => { told.push(event) },
            onSessionAlive: (payload) => { heartbeats.push(payload.sid) },
        })
        const connect = (namespace: '/cli' | '/terminal', id: string): ReturnType<typeof socketAsTheHubSeesIt> => {
            const socket = socketAsTheHubSeesIt(id)
            const onConnection = (io.of(namespace) as unknown as { listeners(event: string): unknown[] }).listeners('connection')[0] as (socket: unknown) => void
            onConnection(socket)
            return socket
        }
        try {
            const old = connect('/cli', 'sock-old')
            const fresh = connect('/cli', 'sock-fresh')
            let pings = 0
            old.emit('ping', () => { pings += 1 })
            old.emit('rpc-register', { method: 'sess-1:prompt' })
            expect(pings).toBe(1)
            expect(rpcRegistry.getSocketIdForMethod('sess-1:prompt')).toBe('sock-old')
            const piece = (seq: number, delta: string) => ({ sid: session.id, streamId: 'st-1', kind: 'text', seq, offset: seq, delta, createdAt: Date.now() })
            old.emit('message-stream-delta', piece(1, 'a'))
            expect(told.map((event) => event.type)).toEqual(['stream-delta'])

            // Another process holds the database. (A moment is let by first: within a few milliseconds of an answer the gate does not ask again.)
            await Bun.sleep(25)
            other.exec('BEGIN IMMEDIATE')
            expect(store.writeGate.canWrite()).toBe(false)

            // A CLI that connects during the lock: its handler is there at once, and gone at once when it says so.
            fresh.emit('rpc-register', { method: 'sess-2:prompt' })
            expect(rpcRegistry.getSocketIdForMethod('sess-2:prompt')).toBe('sock-fresh')
            fresh.emit('rpc-unregister', { method: 'sess-2:prompt' })
            expect(rpcRegistry.getSocketIdForMethod('sess-2:prompt')).toBeNull()
            fresh.emit('rpc-register', { method: 'sess-2:prompt' })
            // A ping is answered, and the stream goes on typing and ends.
            old.emit('ping', () => { pings += 1 })
            old.emit('message-stream-delta', piece(2, 'b'))
            old.emit('message-stream-end', { sid: session.id, streamId: 'st-1', kind: 'text', finalText: 'ab' })
            expect(pings).toBe(2)
            expect(told.map((event) => event.type)).toEqual(['stream-delta', 'stream-delta', 'stream-end'])
            // The old CLI goes away during the lock: it is gone, not "there until the lock ends".
            old.emit('disconnect', 'transport close')
            expect(rpcRegistry.getSocketIdForMethod('sess-1:prompt')).toBeNull()
            expect(rpcRegistry.getSocketIdForMethod('sess-2:prompt')).toBe('sock-fresh')

            // The terminal namespace: an event of the terminal's own name is handled at once whoever registered it; another is kept.
            const terminal = connect('/terminal', 'sock-term')
            const seen: string[] = []
            terminal.on('terminal:write', (data: unknown) => { seen.push(`write ${String(data)}`) })
            terminal.on('agent-terminal:input', (data: unknown) => { seen.push(`input ${String(data)}`) })
            terminal.on('registered-later', (n: unknown) => { seen.push(`later ${String(n)}`) })
            terminal.emit('terminal:write', 'x')
            terminal.emit('agent-terminal:input', 'y')
            terminal.emit('registered-later', 1)
            expect(seen).toEqual(['write x', 'input y'])

            // A heartbeat writes, and waits for the database as before.
            fresh.emit('session-alive', { sid: session.id, time: Date.now() })
            expect(heartbeats).toEqual([])
            expect(store.writeGate.stats()).toMatchObject({ waiting: 2, redone: 0, dropped: 0 })

            // The database is the hub's again: what waited is handled, in the order it came.
            other.exec('COMMIT')
            await until(() => seen.length === 3 && heartbeats.length === 1)
            expect(seen).toEqual(['write x', 'input y', 'later 1'])
            expect(heartbeats).toEqual([session.id])
            expect(store.writeGate.stats()).toMatchObject({ waiting: 0, redone: 0, dropped: 0 })
            await until(() => store.writeGate.current === 'open')
        } finally {
            io.close()
            store.close()
            try { other.exec('ROLLBACK') } catch { /* not in one */ }
            other.close()
            rmSync(dir, { recursive: true, force: true })
        }
    }, 20_000)
})
