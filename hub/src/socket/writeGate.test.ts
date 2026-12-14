import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _resetConfigurationForTests, createConfiguration } from '../configuration'
import { Store } from '../store'
import { createSocketServer } from './server'

/**
 * A socket as the hub's connection handlers meet it: what they register is kept, and `emit` hands an event to every
 * listener registered for it — the registered function, which is the gate's from the connection on.
 */
function socketAsTheHubSeesIt(id: string) {
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
    const socket = {
        id,
        data: { namespace: 'ns-gate' },
        handshake: { auth: {} },
        on(event: string, ...handlers: Array<(...args: unknown[]) => void>) {
            for (const handler of handlers) (listeners.get(event) ?? listeners.set(event, []).get(event)!).push(handler)
            return socket
        },
        emit(event: string, ...args: unknown[]) {
            for (const handler of listeners.get(event) ?? []) handler.apply(socket, args)
        },
        listenerCount: (event: string) => listeners.get(event)?.length ?? 0,
    }
    return { socket, registered: (event: string) => listeners.get(event) ?? [], own: socket.on }
}

async function until(what: () => boolean, ms = 5_000): Promise<void> {
    const deadline = Date.now() + ms
    while (!what()) {
        if (Date.now() > deadline) throw new Error('not in time')
        await Bun.sleep(10)
    }
}

describe('socket events go through the write gate', () => {
    let home: string | null = null
    let previousHome: string | undefined

    beforeAll(async () => {
        previousHome = process.env.BERRY_HOME
        home = mkdtempSync(join(tmpdir(), 'berry-socket-gate-home-'))
        process.env.BERRY_HOME = home
        _resetConfigurationForTests()
        await createConfiguration()
    })

    afterAll(() => {
        _resetConfigurationForTests()
        if (previousHome === undefined) delete process.env.BERRY_HOME
        else process.env.BERRY_HOME = previousHome
    })

    it('on the CLI namespace and on the terminal one: what the hub registers at connection, and anything registered later, waits while another process holds the database, and is handled in order once it lets go', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'berry-socket-gate-'))
        const path = join(dir, 'hub.db')
        const store = new Store(path)
        const other = new Database(path, { create: true, readwrite: true, strict: true })
        store.machines.getOrCreateMachine('m-1', {}, {}, 'ns-gate')
        const seen: string[] = []
        const { io } = createSocketServer({
            store,
            jwtSecret: new Uint8Array(32),
            onMachineAlive: (payload) => { seen.push(`alive ${payload.machineId}`) }
        })
        try {
            const cli = socketAsTheHubSeesIt('sock-cli')
            const terminal = socketAsTheHubSeesIt('sock-term')
            for (const [namespace, socket] of [['/cli', cli], ['/terminal', terminal]] as const) {
                const onConnection = (io.of(namespace) as unknown as { listeners(event: string): unknown[] }).listeners('connection')[0]
                expect(onConnection).toBeFunction()
                ;(onConnection as (socket: unknown) => void)(socket.socket)
                // From the connection on, what the socket registers is the gate's.
                expect(socket.socket.on).not.toBe(socket.own)
                socket.socket.on('registered-later', (n: unknown) => { seen.push(`later ${socket.socket.id} ${String(n)}`) })
            }
            // The hub's own listeners are there, behind the gate: the CLI socket's machine-alive among them.
            expect(cli.socket.listenerCount('machine-alive')).toBeGreaterThan(0)

            // The database is the hub's: handled as it comes.
            cli.socket.emit('machine-alive', { machineId: 'm-1', time: Date.now() })
            expect(seen).toEqual(['alive m-1'])

            // Another process holds it: nothing is handled, whoever registered the listener. (A moment is let by first:
            // within a few milliseconds of an answer the gate does not ask again.)
            await Bun.sleep(25)
            other.exec('BEGIN IMMEDIATE')
            cli.socket.emit('machine-alive', { machineId: 'm-1', time: Date.now() })
            cli.socket.emit('registered-later', 1)
            terminal.socket.emit('registered-later', 2)
            await Bun.sleep(60)
            expect(seen).toEqual(['alive m-1'])
            expect(store.writeGate.stats()).toMatchObject({ waiting: 3, redone: 0, dropped: 0 })

            // It lets go: in the order the events came, across both sockets.
            other.exec('COMMIT')
            await until(() => seen.length === 4)
            expect(seen).toEqual(['alive m-1', 'alive m-1', 'later sock-cli 1', 'later sock-term 2'])
            expect(store.writeGate.stats()).toMatchObject({ waiting: 0 })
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
