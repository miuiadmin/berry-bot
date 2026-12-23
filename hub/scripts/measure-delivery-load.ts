/**
 * What the hub's delivery machinery costs per number of sessions: the replay each heartbeat makes and the verification
 * sweep. In-memory SQLite, a stand-in for the socket layer that counts what it is asked to send, no network — a local
 * cost comparison, not a production latency benchmark.
 *
 *   bun hub/scripts/measure-delivery-load.ts [--sessions 100,300,1000] [--queued 1,5,20] [--bytes 2000] [--repeats 10]
 *
 * For each combination it seats N sessions, each with K prompts waiting behind a running turn, and measures one round of
 * heartbeats two ways: as every process on an older build produces them (no list of what it holds — the hub sends every
 * waiting prompt's whole text), and as a process that names what it holds (the hub sends only what is missing).
 * `bytes` is the size of the JSON the socket layer would be handed, framing not included.
 */
import { Store } from '../src/store'
import { SyncEngine } from '../src/sync/syncEngine'
import { RpcRegistry } from '../src/socket/rpcRegistry'

function arg(name: string, fallback: string): string {
    const at = process.argv.indexOf(`--${name}`)
    return at === -1 ? fallback : process.argv[at + 1] ?? fallback
}
const list = (name: string, fallback: string) => arg(name, fallback).split(',').map((value) => Number(value.trim())).filter(Number.isFinite)
const sessionCounts = list('sessions', '100,300,1000')
const queuedCounts = list('queued', '1,5,20')
const promptBytes = Number(arg('bytes', '2000'))
const repeats = Math.max(1, Number(arg('repeats', '10')))
/** The heartbeat's interval (`SESSION_KEEP_ALIVE_INTERVAL_MS`): what one round costs, per minute. */
const HEARTBEATS_PER_MINUTE = 6

type Tally = { emits: number; bytes: number; cpuMs: number }

async function measure(sessionCount: number, queuedPerSession: number) {
    const store = new Store(':memory:')
    const rooms = new Map<string, Set<string>>()
    const sockets = new Map<string, { id: string; connected: boolean; handshake: { auth: Record<string, unknown> } }>()
    let emits = 0
    let bytes = 0
    const io = {
        of: () => ({
            adapter: { rooms },
            sockets,
            to: () => ({
                emit: (_event: string, update: unknown) => {
                    emits += 1
                    bytes += Buffer.byteLength(JSON.stringify(update ?? null))
                },
                timeout: () => ({ emit: (_event: string, _update: unknown, ack?: (error: null, responses: unknown[]) => void) => ack?.(null, []) }),
            }),
        }),
    }
    const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
    engine.stop()

    // A prompt of the size asked for: the text a real one carries, repeated.
    const sentence = '本地测试消息：请检查队列并把结果写回。 local test message: check the queue and write back. '
    const text = sentence.repeat(Math.max(1, Math.ceil(promptBytes / Buffer.byteLength(sentence))))
    const held: Array<{ sid: string; localIds: string[] }> = []
    for (let i = 0; i < sessionCount; i += 1) {
        const session = store.sessions.getOrCreateSession(`load-${i}`, { path: '/tmp', flavor: 'dsh', machineId: 'm-1', host: 'h' }, null, 'default')
        const localIds: string[] = []
        for (let k = 0; k < queuedPerSession; k += 1) {
            localIds.push(`lid-${i}-${k}`)
            store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text } }, `lid-${i}-${k}`)
        }
        const socketId = `sock-${i}`
        sockets.set(socketId, { id: socketId, connected: true, handshake: { auth: { sessionId: session.id } } })
        rooms.set(`session:${session.id}`, new Set([socketId]))
        held.push({ sid: session.id, localIds })
    }
    engine.getOrCreateMachine('m-1', { host: 'h', platform: 'linux', happyCliVersion: '0.2.10', capabilities: ['delivery-verify-v1'] }, { status: 'running' }, 'default')
    engine.handleMachineAlive({ machineId: 'm-1', time: Date.now() })

    let asked = 0
    const internals = engine as unknown as {
        askDeliveryVerification: (sid: string, ids: string[]) => Promise<Array<{ localId: string; state: string }>>
        sweepUnverifiedDeliveries: () => void
    }
    // The sweep asks the process about the rows it was handed; it answers `held` at once.
    internals.askDeliveryVerification = async (_sid, ids) => {
        asked += ids.length
        return ids.map((localId) => ({ localId, state: 'held' }))
    }

    const round = (withHeld: boolean): Tally => {
        const before = { emits, bytes }
        const cpu = process.cpuUsage()
        for (const row of held) {
            engine.handleSessionAlive({ sid: row.sid, time: Date.now(), thinking: true, ...(withHeld ? { heldLocalIds: row.localIds } : {}) })
        }
        const used = process.cpuUsage(cpu)
        return { emits: emits - before.emits, bytes: bytes - before.bytes, cpuMs: (used.user + used.system) / 1000 }
    }
    const average = (tallies: Tally[]): Tally => ({
        emits: tallies.reduce((sum, tally) => sum + tally.emits, 0) / tallies.length,
        bytes: tallies.reduce((sum, tally) => sum + tally.bytes, 0) / tallies.length,
        cpuMs: tallies.reduce((sum, tally) => sum + tally.cpuMs, 0) / tallies.length,
    })
    // One unmeasured round each, so file caches and prepared statements are warm before anything is counted.
    round(true)
    round(false)
    const unfiltered = average(Array.from({ length: repeats }, () => round(false)))
    const filtered = average(Array.from({ length: repeats }, () => round(true)))

    // The sweep: one pass over every session (it is paced to one per session a minute). The rows are a minute old by
    // then, so every one the heartbeat handed over is asked about — the most a sweep can be asked to do.
    ;(store as unknown as { db: { exec(sql: string): unknown } }).db.exec('UPDATE messages SET created_at = created_at - 61000')
    asked = 0
    const sweepCpu = process.cpuUsage()
    internals.sweepUnverifiedDeliveries()
    await new Promise((resolve) => setTimeout(resolve, 200))
    const sweepUsed = process.cpuUsage(sweepCpu)

    // A round starts things of the engine's own (a wake re-queue a quarter of a second later): let them finish, then
    // stop its timers before its database goes.
    await new Promise((resolve) => setTimeout(resolve, 400))
    engine.stop()
    store.close()
    const perMinute = (tally: Tally) => ({ emits: Math.round(tally.emits * HEARTBEATS_PER_MINUTE), bytes: Math.round(tally.bytes * HEARTBEATS_PER_MINUTE) })
    return {
        sessions: sessionCount,
        waitingPrompts: sessionCount * queuedPerSession,
        heartbeatUnfiltered: { ...round0(unfiltered), perMinute: perMinute(unfiltered) },
        heartbeatWithHeldList: { ...round0(filtered), perMinute: perMinute(filtered) },
        sweep: { asked, cpuMs: Math.round(sweepUsed.user + sweepUsed.system) / 1000 },
    }
}

const round0 = (tally: Tally) => ({ emits: Math.round(tally.emits), bytes: Math.round(tally.bytes), cpuMs: Math.round(tally.cpuMs * 10) / 10 })

const results: unknown[] = []
for (const sessions of sessionCounts) {
    for (const queued of queuedCounts) results.push(await measure(sessions, queued))
}
console.log(JSON.stringify({ promptBytes, repeats, results }, null, 1))
