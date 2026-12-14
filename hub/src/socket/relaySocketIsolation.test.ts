import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ServerWebSocket } from 'bun'
import { MODEL_RELAY_RUNNER_PATH } from '@berry/protocol/modelCatalog'
import { _resetConfigurationForTests, createConfiguration } from '../configuration'
import { Store } from '../store'
import { RpcGateway, RpcTimeoutError } from '../sync/rpcGateway'
import type { ModelRelayService } from '../relay/modelRelay'
import { SSEManager } from '../sse/sseManager'
import { VisibilityTracker } from '../visibility/visibilityTracker'
import { startWebServer } from '../web/server'
import { createSocketServer } from './server'

/**
 * A runner's relay socket (calls between runners) is upgraded by the hub's own
 * HTTP server on its own path; it never is an Engine.IO session. So the two
 * things that close an idle or a wedged Socket.IO connection — Engine.IO's ping
 * interval / timeout, and the RPC stall watchdog, which force-disconnects the
 * `/cli` socket whose RPC ran out — have no hold on it: an idle relay socket
 * carries only the relay's own application-level ping every 15 seconds, and a
 * relay socket must not be closed when a session's socket next to it is.
 *
 * On the real server (`startWebServer`), with a real Engine.IO peer speaking
 * the Engine.IO protocol by hand.
 */

type RelayFrame = { open: number; message: number; pong: number; close: Array<[number, string]> }

function freePort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const server = createServer()
        server.listen(0, '127.0.0.1', () => {
            const { port } = server.address() as { port: number }
            server.close(() => resolve(port))
        })
        server.on('error', reject)
    })
}

function until(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
    return new Promise((resolve, reject) => {
        const startedAt = Date.now()
        const timer = setInterval(() => {
            if (condition()) {
                clearInterval(timer)
                resolve()
            } else if (Date.now() - startedAt > timeoutMs) {
                clearInterval(timer)
                reject(new Error('condition not met in time'))
            }
        }, 10)
    })
}

const ENV_KEYS = ['BERRY_HOME', 'BERRY_LISTEN_PORT', 'BERRY_LISTEN_HOST', 'BERRY_TEXT_SNAPSHOT_BACKFILL', 'BERRY_TELEMETRY_LEVEL'] as const

describe('a runner\'s relay socket next to the Socket.IO server, on real Bun', () => {
    const savedEnv: Record<string, string | undefined> = {}
    let home: string | null = null

    beforeEach(() => {
        _resetConfigurationForTests()
        for (const key of ENV_KEYS) savedEnv[key] = process.env[key]
    })

    afterEach(() => {
        for (const key of ENV_KEYS) {
            if (savedEnv[key] === undefined) delete process.env[key]
            else process.env[key] = savedEnv[key]
        }
        _resetConfigurationForTests()
        if (home) rmSync(home, { recursive: true, force: true })
        home = null
    })

    it('is not an Engine.IO session and stays open while the stall watchdog closes a wedged /cli socket', async () => {
        home = mkdtempSync(join(tmpdir(), 'berry-relay-socket-'))
        process.env.BERRY_HOME = home
        process.env.BERRY_LISTEN_PORT = String(await freePort())
        process.env.BERRY_LISTEN_HOST = '127.0.0.1'
        process.env.BERRY_TEXT_SNAPSHOT_BACKFILL = '0'
        process.env.BERRY_TELEMETRY_LEVEL = '0'
        const configuration = await createConfiguration()

        const store = new Store(':memory:')
        const visibilityTracker = new VisibilityTracker()
        const sseManager = new SSEManager(30_000, visibilityTracker)
        const jwtSecret = new Uint8Array(32)
        const socketServer = createSocketServer({ store, jwtSecret })
        const { io, engine, rpcRegistry } = socketServer

        // What the relay does with such a socket, as far as this test is concerned: it answers a question, and it notes every
        // event — in particular a close it did not ask for.
        const relaySeen: RelayFrame = { open: 0, message: 0, pong: 0, close: [] }
        // The server's side of the relay connection, as the relay service is handed it.
        const relay: { socket: ServerWebSocket<{ relay?: boolean }> | null } = { socket: null }
        const modelRelay = {
            setMachineOnlineLookup() {},
            setMachineNameLookup() {},
            upgrade(req: Request, server: { upgrade: (req: Request, opts?: unknown) => boolean }) {
                return server.upgrade(req, { data: { machineId: 'm-relay', relay: true } }) ? undefined : new Response('upgrade failed', { status: 500 })
            },
            onOpen(ws: ServerWebSocket<{ relay?: boolean }>) {
                relaySeen.open += 1
                relay.socket = ws
            },
            onMessage(ws: ServerWebSocket<{ relay?: boolean }>, message: string | ArrayBuffer | Uint8Array) {
                relaySeen.message += 1
                if (typeof message === 'string' && message === '{"t":"ask"}') ws.send('{"t":"answer"}')
            },
            onPong() {
                relaySeen.pong += 1
            },
            onClose(_ws: ServerWebSocket<{ relay?: boolean }>, code: number, reason: string) {
                relaySeen.close.push([code, reason])
            },
        } as unknown as ModelRelayService

        const server = await startWebServer({
            getSyncEngine: () => null,
            getSseManager: () => sseManager,
            getVisibilityTracker: () => visibilityTracker,
            jwtSecret,
            store,
            vapidPublicKey: 'unused',
            socketEngine: engine,
            modelRelay
        })
        try {
            const origin = `ws://127.0.0.1:${server.port!}`

            // The runner's relay socket.
            const relayClient = new WebSocket(`${origin}${MODEL_RELAY_RUNNER_PATH}?machineId=m-relay`)
            await new Promise<void>((resolve, reject) => {
                relayClient.addEventListener('open', () => resolve(), { once: true })
                relayClient.addEventListener('error', () => reject(new Error('relay socket did not open')), { once: true })
            })
            expect(relaySeen.open).toBe(1)
            expect((engine as unknown as { clients: Map<string, unknown> }).clients.size).toBe(0)

            // A session's process on /cli, speaking Engine.IO by hand: it connects the namespace and registers two RPC methods, and
            // from then on it answers nothing at all — the app layer is wedged while its transport is up.
            const cliClient = new WebSocket(`${origin}/socket.io/?EIO=4&transport=websocket`)
            const cliSeen: { closed: boolean; rpcRequests: string[] } = { closed: false, rpcRequests: [] }
            cliClient.addEventListener('message', (event) => {
                const frame = String(event.data)
                if (frame.startsWith('0{')) {
                    cliClient.send(`40/cli,{"token":${JSON.stringify(configuration.cliApiToken)}}`)
                } else if (frame.startsWith('40/cli,')) {
                    for (const method of ['sess-1:ping', 'sess-1:ask']) cliClient.send(`42/cli,${JSON.stringify(['rpc-register', { method }])}`)
                } else if (frame === '2') {
                    cliClient.send('3')
                } else if (frame.startsWith('42/cli,')) {
                    cliSeen.rpcRequests.push(frame)
                }
            })
            cliClient.addEventListener('close', () => { cliSeen.closed = true })
            await until(() => rpcRegistry.getSocketIdForMethod('sess-1:ask') !== null && rpcRegistry.getSocketIdForMethod('sess-1:ping') !== null)
            expect(io.of('/cli').sockets.size).toBe(1)
            // The relay socket is still not one of the engine's sessions: it is the /cli socket alone that is.
            expect((engine as unknown as { clients: Map<string, unknown> }).clients.size).toBe(1)

            // The RPC runs out; the watchdog's probe runs out too; the /cli socket is made to reconnect.
            const gateway = new RpcGateway(io, rpcRegistry, { probeTimeoutMs: 40, probeCooldownMs: 0 })
            await expect(gateway.callPiRpc('sess-1', 'ask', {}, 60)).rejects.toBeInstanceOf(RpcTimeoutError)
            await until(() => cliSeen.closed && io.of('/cli').sockets.size === 0)
            // (the ask, then the probe)
            expect(cliSeen.rpcRequests.length).toBe(2)

            // The relay socket next to it: never closed, still answering, and it never was an Engine.IO session.
            await new Promise((resolve) => setTimeout(resolve, 100))
            expect(relaySeen.close).toEqual([])
            expect(relayClient.readyState).toBe(WebSocket.OPEN)
            expect((engine as unknown as { clients: Map<string, unknown> }).clients.size).toBe(0)
            expect(relay.socket?.readyState).toBe(1)
            const answer = new Promise<string>((resolve) => {
                relayClient.addEventListener('message', (event) => resolve(String(event.data)), { once: true })
            })
            relayClient.send('{"t":"ask"}')
            expect(await answer).toBe('{"t":"answer"}')
        } finally {
            server.stop(true)
            io.close()
            sseManager.stop()
            store.close()
        }
    })
})
