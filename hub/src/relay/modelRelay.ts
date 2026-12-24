import { readHubEnv } from '../config/environment'
import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import {
    MODEL_CALL_ADDRESS_RATE,
    MODEL_CALL_ANONYMOUS_RATE,
    MODEL_CALL_SESSION_RATE,
    MODEL_RELAY_ACCEPT_ENCODING_HEADER,
    MODEL_RELAY_ACK_TIMEOUT_MS,
    MODEL_RELAY_BODY_CHUNK_BYTES,
    MODEL_RELAY_BODY_ENCODING_HEADER,
    MODEL_RELAY_CAP_DOWN_ZSTD,
    MODEL_RELAY_CAP_REQ_ZSTD,
    MODEL_RELAY_CAPS_HEADER,
    MODEL_RELAY_DATA_IDLE_TIMEOUT_MS,
    MODEL_RELAY_FRAME,
    MODEL_RELAY_KEEP_ALIVE_MS,
    MODEL_RELAY_MAX_BODY_BYTES,
    MODEL_RELAY_MAX_CALL_MS,
    MODEL_RELAY_MODEL_HEADER,
    MODEL_RELAY_PING_MS,
    MODEL_RELAY_PONG_TIMEOUT_MS,
    MODEL_RELAY_RAW_BYTES_HEADER,
    MODEL_RELAY_RUNNER_PATH,
    MODEL_RELAY_TOKEN_IDLE_MS,
    MODEL_RELAY_TTFB_TIMEOUT_MS,
    MODEL_RELAY_WS_STREAM_ID_MASK,
    MODEL_RELAY_WS_ZSTD_BIT,
    parseZstdFrameContentSize,
    type DshProtocol,
    type ModelCallAuditRow,
    type ModelCallRateLimited,
    type ModelCallReasonCode,
    type ModelCallRefusedWithoutToken,
    type ModelCatalog,
} from '@berry/protocol/modelCatalog'
import { dshProtocolOf, keyHoldersOf } from '../config/modelCatalog'
import { parseAccessToken } from '../utils/accessToken'
import { constantTimeEquals } from '../utils/crypto'
import { getConfiguration } from '../configuration'
import { ModelCallAudit } from './modelCallAudit'

const RELAY_SWEEP_INTERVAL_MS = 10 * 60_000
const RELAY_AUDIT_PRUNE_INTERVAL_MS = 6 * 60 * 60_000

/**
 * Calls between runners.
 *
 * A gateway's key stays on the machine that holds it. A session elsewhere
 * calls the hub's entry (`/cli/model-call/<agent>/<gateway>/<the gateway's own
 * path>`) with a session-level token; the hub hands the call to the runner of
 * a machine that holds the key, over that runner's relay socket, and the
 * answer streams back framed. Nothing here ever sees a key.
 *
 *   · one token per session and set of gateways: the hub keeps its hash — on
 *     disk too, so that a restart of the hub does not cut live sessions — and
 *     the runners keep its hash; it is refused when missing, wrong, expired
 *     or revoked, and each refusal is written down;
 *   · keep-alive frames on a stream that has nothing to deliver yet (the hub's
 *     server closes anything silent for 30 s), and a ping on each runner socket
 *     — which the hub gives up on when nothing comes back: a runner that has
 *     shown it speaks this protocol's frames and then says nothing for
 *     `MODEL_RELAY_PONG_TIMEOUT_MS` is let go of, and any socket over which
 *     nothing comes at all — not even the pong Bun answers by itself — after a
 *     minute; as a runner gives up on a hub from which nothing comes;
 *   · a call is not left to wait for ever on either side of the hub: the runner
 *     must own up to it (`ack`) within `MODEL_RELAY_ACK_TIMEOUT_MS` — a runner
 *     of an earlier build, which never says ack, is only asked whether it is
 *     still there — the gateway must answer within
 *     `MODEL_RELAY_TTFB_TIMEOUT_MS`, and a stream that says nothing for
 *     `MODEL_RELAY_DATA_IDLE_TIMEOUT_MS` is cut;
 *   · a runner that connects again while its old socket still answers calls
 *     keeps that socket until they end — a minute at most: a runner being
 *     replaced, by a newer build of itself, must not lose the calls under way;
 *   · a call that finds no holder — a machine online by its heartbeat whose
 *     runner is only replacing its relay socket, and is back within a second
 *     or so — waits a short bounded while for it: only a call nothing was
 *     sent for yet (one handed to a runner is the runner's, never replayed),
 *     and off at once when the caller hangs up or the token stops being live;
 *   · one audit row per call and per refusal — never a key, a token, or content;
 *   · nothing is sent to a runner without looking at what Bun did with it: a
 *     message the server could not queue is gone (it answers 0), so the call it
 *     belonged to is ended with an error, and the socket is closed for the
 *     runner to connect again and be told everything anew.
 */

export type RelayAgent = 'claude' | 'dsh'
export type AuthStyle = 'bearer' | 'x-api-key' | 'x-goog-api-key'
const RELAY_AGENTS: readonly RelayAgent[] = ['claude', 'dsh']

/** A gateway as a session can call it through the entry: for one agent, with the protocol that agent speaks to it. */
export interface RelayGateway {
    id: string
    agent: RelayAgent
    protocol: DshProtocol
    /** Where the machine that holds the key reaches it, e.g. `https://gw.example.com/v1`. */
    gatewayBase: string
}
const gatewayKey = (sourceId: string, agent: RelayAgent): string => `${agent}:${sourceId}`

/** One token a session was given. `token` is its value, kept only in this hub's memory to give it to the session's later plans. */
interface SessionToken {
    token?: string
    hash: string
    /** When a call last used this token: the oldest-issued may be the one a long-lived process keeps, so age of
     * *use* decides what may be withdrawn when the session has more tokens than are kept (2026-12-21). */
    lastUsedAt?: number
    /** What the token is good for: gateway keys (see `gatewayKey`). */
    gateways: string[]
    issuedAt: number
}
interface SessionRecord {
    /** The machine the session runs on. */
    machine: string
    tokens: SessionToken[]
    lastUsedAt: number
}
interface Stream {
    id: number
    ws: RelaySocket
    sessionId: string
    gateway: RelayGateway
    caller: string
    model: string | null
    controller: ReadableStreamDefaultController<Uint8Array>
    bytesIn: number
    bytesOut: number
    reqEncoding?: 'zstd'
    wireBytesIn?: number
    acceptDownZstd: boolean
    downCompressed: boolean
    /** For an interface the gateway may simply not have (Claude Code's `count_tokens`): a 404 to it is no failure of anyone's. */
    optional: boolean
    startedAt: number
    done: boolean
    /** What the gateway answered, from the holder's head frame; null until it did. */
    status: number | null
    /** The runner owned up to the call (its `ack`, or a frame of the answer). */
    acked: boolean
    /** The gateway's head came: the wait for a first byte is over. */
    headReceived: boolean
    sendingInitialBody: boolean
    initialBodySendFailed: boolean
    keepAlive?: ReturnType<typeof setInterval>
    cap?: ReturnType<typeof setTimeout>
    ackTimer?: ReturnType<typeof setTimeout>
    ttfbTimer?: ReturnType<typeof setTimeout>
    dataIdleTimer?: ReturnType<typeof setTimeout>
}
interface BodyStreamQueue {
    stream: Stream
    body: Uint8Array
    offset: number
}
interface SocketSendQueue {
    /** High-priority control frames (ping, pong, ack, abort, open, register, revoke). */
    control: string[]
    /** Round-robin ring of streams with pending 64 KiB request body chunks. */
    bodyStreams: BodyStreamQueue[]
    /** Next stream index in `bodyStreams` for fair round-robin scheduling. */
    rrCursor: number
    /** Scheduled timer for the next micro-batch drain, if pending. */
    timer: ReturnType<typeof setTimeout> | null
    /** Re-entrancy guard while flushing. */
    draining: boolean
}
/** What the hub watches on one relay socket to know whether the runner behind it is there. */
interface SocketWatchdogState {
    /** When the runner last said something in this protocol's own frames — as opposed to anything at all, a pong Bun answers by itself included (that is `heardFrom` on the socket). */
    lastPongAt: number
    /** The runner has shown that it answers the hub's ping in a frame of its own; one of an earlier build never does, and is not held to it. */
    supportsProtocolV2: boolean
    /** Negotiated capabilities announced by the runner in its `hello` control frame (e.g. `req-zstd`, `down-zstd`). */
    caps: Set<string>
}
type RelaySocket = import('bun').ServerWebSocket<{ machineId: string; relayPing?: ReturnType<typeof setInterval>; heardFrom?: number }>
type End = 'ok' | 'cancelled' | 'error'
/** What a runner may say of an error it reports, as the hub keeps it in its record (`MODEL_CALL_REASON_CODES`); anything else is `runner-error`. */
const RUNNER_ERROR_CODES = new Set<string>(['runner-not-admitted', 'runner-no-key', 'gateway-unreachable', 'gateway-unreachable-timeout', 'gateway-unreachable-tls', 'gateway-first-byte-timeout', 'gateway-stream-idle-timeout'])
const runnerCode = (code: unknown): ModelCallReasonCode => (typeof code === 'string' && RUNNER_ERROR_CODES.has(code) ? code as ModelCallReasonCode : 'runner-error')

/**
 * What Claude Code asks of a gateway before each turn, to size its context. A gateway that has no such interface answers 404,
 * and Claude Code counts by itself: a call to it that ends so is written down as it happened and counted apart from failures.
 */
const OPTIONAL_INTERFACE_PATH = /\/count_tokens(?:\?.*)?$/
/** A session keeps at most this many tokens; an older one beyond that is withdrawn (a dsh process keeps the one it was started with, so it is the oldest that go last). */
const TOKENS_PER_SESSION = 8
/** Tokens refill at `perSecond` up to `burst`; each call takes one. */
class Allowance {
    private tokens: number
    private at: number
    constructor(private readonly perSecond: number, private readonly burst: number, private readonly now: () => number) {
        this.tokens = burst
        this.at = now()
    }
    take(): boolean {
        const now = this.now()
        this.tokens = Math.min(this.burst, this.tokens + (Math.max(0, now - this.at) / 1000) * this.perSecond)
        this.at = now
        if (this.tokens < 1) return false
        this.tokens -= 1
        return true
    }
}
/** Beyond this many sessions or addresses under a limit, the table starts over: a flood from countless sources must not grow it without end. */
const MAX_LIMITED_KEYS = 10_000
const HOUR_MS = 60 * 60_000
/** One line on the hub's console every so often, come what may: who else would say that nothing happened. */
const SUMMARY_EVERY_MS = 15 * 60_000
/** Alerts are looked for this often. */
const ALERT_CHECK_MS = 60_000
/** This many calls failed or refused inside ten minutes: said through the hub's notification channel. A session whose gateway is down makes a few; twenty is nobody's good day. */
const ALERT_FAILURE_COUNT = 20
const ALERT_FAILURE_WINDOW_MS = 10 * 60_000
/** A machine online by its heartbeat, with no relay socket for this long: said — it is the one state the settings page used to call "online". */
const RELAY_DOWN_ALERT_MS = 5 * 60_000
/** The same thing is not said again within half an hour while it goes on. */
const ALERT_REPEAT_MS = 30 * 60_000
const ALERTS_OFF = ['0', 'off', 'false', 'no']
/** A write that failed is said again no sooner than this: once and never more hid a disk that stayed full. */
const WARN_EVERY_MS = 10 * 60_000

/** Calls the entry counted and did not keep one by one: in all, and with when, for the last hour. */
class Counters {
    total = 0
    private times: number[] = []
    constructor(private readonly now: () => number) {}
    note(): void {
        this.total += 1
        this.times.push(this.now())
        if (this.times.length > 150_000) this.times = this.times.filter((at) => at >= this.now() - HOUR_MS)
    }
    lastHour(): number {
        const cutoff = this.now() - HOUR_MS
        let count = 0
        for (let index = this.times.length - 1; index >= 0 && this.times[index]! >= cutoff; index -= 1) count += 1
        return count
    }
}

/** Over a relay socket from which nothing has come for this long — no pong, no frame — the hub stops talking too: the runner only thinks it is connected. Two of the hub's ping intervals more than `MODEL_RELAY_PONG_TIMEOUT_MS`: the half-open socket a runner of this protocol shows first is let go of first. */
const RELAY_SILENT_MS = 60_000
/** A replaced runner socket keeps answering the calls under way on it for this long at most. */
const MODEL_RELAY_DRAIN_TIMEOUT_MS = 60_000
/**
 * How long a call that found no holder connected may wait for one to come back: the gap while a
 * runner replaces its relay socket — an agent handoff, a restart of its own — is a second at
 * most. `BERRY_MODEL_RELAY_RECONNECT_WAIT_MS` says otherwise.
 */
const MODEL_RELAY_RECONNECT_WAIT_MS = 1_500
/** At most this many calls wait for a holder at once; past it, a call that found none is refused outright. */
const MODEL_RELAY_MAX_HOLDER_WAITERS = 128
const DEFAULT_STREAM_HIGH_WATER_MARK_BYTES = 4 * 1024 * 1024
const DEFAULT_MAX_WS_BUFFERED_BYTES = 16 * 1024 * 1024
const DEFAULT_SAVE_DEBOUNCE_MS = 250
/** Number of 64 KiB body chunks written per round-robin micro-batch before yielding to control frames & timers. */
const DEFAULT_BODY_BATCH_CHUNKS = 4
const RELAY_REPLACED_CLOSE_REASON = 'replaced by a newer connection of the same runner'
const MACHINE_ID = /^[A-Za-z0-9_-]{1,128}$/
const HOP_BY_HOP = new Set(['host', 'connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'te', 'trailer', 'content-length', 'proxy-authorization'])
const TOKEN_PLACES = ['authorization', 'x-api-key', 'x-goog-api-key']
const sha = (value: string): string => createHash('sha256').update(value).digest('hex')
const utf8 = new TextEncoder()

/** Validate RFC 8878 Frame_Content_Size and run bounded zstd decompression (used only on rolling-upgrade fallback paths). */
function safeZstdDecompress(bytes: Uint8Array, maxBytes: number): Uint8Array | null {
    const info = parseZstdFrameContentSize(bytes)
    if (!info.valid) return null
    if (info.contentSize !== null && info.contentSize > maxBytes) return null
    try {
        const out = zstdDecompressSync(bytes, { maxOutputLength: maxBytes })
        if (out.byteLength > maxBytes) return null
        return new Uint8Array(out.buffer, out.byteOffset, out.byteLength)
    } catch {
        return null
    }
}

function parsePositiveMsEnv(name: string): number | undefined {
    const raw = readHubEnv(name)
    if (!raw) return undefined
    const parsed = Number(raw)
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : undefined
}

export interface ModelRelayDeps {
    /** Whether `machineId` is a machine this hub knows (a runner may only open a relay socket for itself). */
    isKnownMachine?: (machineId: string) => boolean
    /**
     * Whether a machine's runner is online by its heartbeat. The entry's answer when no holder of a
     * gateway's key is connected says which it is: the machine is not online, or it is and only its
     * relay socket is missing. Absent, the entry says only what it knows.
     */
    isMachineOnline?: (machineId: string) => boolean
    /**
     * Where an alert is sent (the hub's notification channel): when many calls fail at once, or a
     * machine is online without its relay socket. Nothing is sent without it; `BERRY_MODEL_RELAY_ALERTS`
     * = off turns it off even then.
     */
    notify?: (message: string) => void | Promise<void>
    /** How the hub names a machine, when it does: an alert says that name beside the id. */
    machineName?: (machineId: string) => string | null
    /** How often the one line on the relay is put on the hub's console. */
    summaryEveryMs?: number
    /** Where the hub keeps the hashes of session tokens and its record of calls: the hub's data directory. Nothing is kept on disk without it. */
    dataDir?: string
    maxCallMs?: number
    tokenIdleMs?: number
    /** How long a replaced runner socket goes on answering the calls under way on it. */
    drainTimeoutMs?: number
    /**
     * How long a call not yet handed to any runner may wait for the holder's relay socket to come
     * back — the gap of a runner replacing its socket (an agent handoff, a restart of its own);
     * only for a machine online by its heartbeat. Zero waits for no one.
     */
    reconnectWaitMs?: number
    /** At most this many calls wait for a holder at once. */
    maxHolderWaiters?: number
    /** How often each runner socket is pinged. */
    pingMs?: number
    /**
     * How long a runner that has shown it speaks this protocol's frames may go without a word before
     * its socket is let go of. Given, it is kept to for every socket, shown or not (which is what the
     * tests need); absent, the default waits for that show.
     */
    pongTimeoutMs?: number
    /**
     * How long the hub waits for the runner to own up to a call. Absent, a runner of an earlier build, which never
     * says ack, is only asked whether it is still there when the wait runs out; given, every runner is kept to the
     * wait (which is what the tests of the waits need) unless `ackRequired` says otherwise.
     */
    ackTimeoutMs?: number
    /** Whether a runner of an earlier build, which never says ack, is kept to `ackTimeoutMs` too: by default only when `ackTimeoutMs` is given without this. */
    ackRequired?: boolean
    /** How long the hub waits for the gateway's answer to begin. */
    ttfbTimeoutMs?: number
    /** How long the gateway's stream may say nothing once it began. */
    dataIdleTimeoutMs?: number
    /** How much of the answer may wait unread on the session's side before the hub gives the call up: the session is not taking it. */
    streamHighWaterMarkBytes?: number
    /** How much may wait on one runner socket before a call is not handed to it. */
    maxWsBufferedBytes?: number
    /** Max 64 KiB request-body chunks sent per micro-batch before yielding for control frames. */
    bodyBatchChunks?: number
    /** Writes of the token file and the record of calls wait this long for more to write with them. */
    saveDebounceMs?: number
    now?: () => number
}

/** The file is written whole, under a lock of its own: one hub writes it. */
interface TokenFile {
    version: 1
    sessions: Array<{ id: string; machine: string; lastUsedAt: number; tokens: Array<{ hash: string; gateways: string[]; issuedAt: number; lastUsedAt?: number }> }>
}

export class ModelRelayService {
    private readonly gateways = new Map<string, RelayGateway>()
    /** Token hash → when its last accepted call can no longer be running: protected from eviction until then. */
    private readonly tokensInFlight = new Map<string, number>()
    /** Gateway key → the machines that hold a key for it. */
    private readonly holders = new Map<string, string[]>()
    /** The key a call names when it names a gateway by an id it no longer has (merged into another on upgrade) → that gateway's key now. */
    private readonly formerKeys = new Map<string, string>()
    private readonly sockets = new Map<string, RelaySocket>()
    /** Per relay socket: what the hub watches to know the runner is there. */
    private readonly socketState = new Map<RelaySocket, SocketWatchdogState>()
    /** Per-socket priority control + round-robin body chunk send queues. */
    private readonly sendQueues = new Map<RelaySocket, SocketSendQueue>()
    /** A replaced runner socket that still answers calls, and when it is let go of. */
    private readonly draining = new Map<RelaySocket, ReturnType<typeof setTimeout>>()
    /** Calls waiting for a machine's runner to connect its relay socket again, by machine. */
    private readonly holderWaiters = new Map<string, Set<() => void>>()
    private readonly sessions = new Map<string, SessionRecord>()
    private readonly byHash = new Map<string, { sessionId: string; token: SessionToken }>()
    private readonly streams = new Map<number, Stream>()
    private readonly audit: ModelCallAudit
    /** Calls refused for want of a valid session token: counted, not kept (they name no session, and their senders need not be the hub's own). */
    private readonly noToken = new Counters(() => this.now())
    private readonly noTokenByReason = new Map<ModelCallReasonCode, number>()
    private readonly limited = new Counters(() => this.now())
    private readonly limitedByScope = { session: 0, address: 0 }
    private readonly sessionAllowances = new Map<string, Allowance>()
    /** Per address, for calls that carry a valid session token only. */
    private readonly addressAllowances = new Map<string, Allowance>()
    /** Per address, for calls that carry none: apart from the other, so that a flood cannot crowd out the sessions behind the same address. */
    private readonly anonymousAllowances = new Map<string, Allowance>()
    /** What went through the entry since the last line on the console. */
    private readonly window = { calls: 0, ok: 0, error: 0, refused: 0, byReason: new Map<string, number>(), opened: 0, closed: 0, dropped: 0, optionalMisses: 0 }
    /** When calls failed or were refused, with why: the last ten minutes are read off this for an alert. */
    private failures: Array<{ at: number; code: string }> = []
    /** Machines that hold a key and whose relay socket closed, with when: one online for long without it is news. */
    private readonly relayDownSince = new Map<string, number>()
    /** When each thing was last put on the console, and when it was last sent: sent only while alerts are on. */
    private readonly saidAt = new Map<string, number>()
    private readonly sentAt = new Map<string, number>()
    private tokenFileFailures = 0
    private tokenFileWarnedAt: number | null = null
    private readonly summaryEveryMs: number
    private readonly notify: ((message: string) => void | Promise<void>) | undefined
    private readonly tokenFile: string | undefined
    private readonly known: ((machineId: string) => boolean) | undefined
    private machineOnline: ((machineId: string) => boolean) | undefined
    private machineNameOf: ((machineId: string) => string | null) | undefined
    private readonly now: () => number
    private readonly maxCallMs: number
    private readonly tokenIdleMs: number
    private readonly drainTimeoutMs: number
    private readonly reconnectWaitMs: number
    private readonly maxHolderWaiters: number
    /** Calls waiting for a holder right now: kept to `maxHolderWaiters`. */
    private holderWaitCount = 0
    private readonly pingMs: number
    private readonly pongTimeoutMs: number
    private readonly enforceAppPong: boolean
    private readonly ackTimeoutMs: number
    private readonly enforceAckTimeout: boolean
    private readonly ttfbTimeoutMs: number
    private readonly dataIdleTimeoutMs: number
    private readonly streamHighWaterMarkBytes: number
    private readonly maxWsBufferedBytes: number
    private readonly bodyBatchChunks: number
    private readonly explicitBodyBatchChunks: boolean
    private readonly saveDebounceMs: number
    private nextId = 1
    private timers: Array<ReturnType<typeof setInterval>> = []
    private tokensDirty = false
    /** A session used its token since the token file was last written: the next sweep writes that down, so that a restart of the hub does not find a session idle that was not. */
    private tokensUsedSinceWrite = false
    private saveTokensTimer: ReturnType<typeof setTimeout> | null = null
    private tokenWriteChain: Promise<void> = Promise.resolve()

    constructor(private readonly deps: ModelRelayDeps = {}) {
        this.known = deps.isKnownMachine
        this.machineOnline = deps.isMachineOnline
        this.machineNameOf = deps.machineName
        this.now = deps.now ?? Date.now
        this.maxCallMs = deps.maxCallMs ?? MODEL_RELAY_MAX_CALL_MS
        this.tokenIdleMs = deps.tokenIdleMs ?? MODEL_RELAY_TOKEN_IDLE_MS
        this.summaryEveryMs = deps.summaryEveryMs ?? SUMMARY_EVERY_MS
        this.notify = deps.notify
        this.drainTimeoutMs = deps.drainTimeoutMs ?? MODEL_RELAY_DRAIN_TIMEOUT_MS
        this.reconnectWaitMs = deps.reconnectWaitMs !== undefined
            ? Math.max(0, Math.floor(deps.reconnectWaitMs))
            : parsePositiveMsEnv('BERRY_MODEL_RELAY_RECONNECT_WAIT_MS') ?? MODEL_RELAY_RECONNECT_WAIT_MS
        this.maxHolderWaiters = Math.max(0, Math.floor(deps.maxHolderWaiters ?? MODEL_RELAY_MAX_HOLDER_WAITERS))
        this.pingMs = deps.pingMs ?? MODEL_RELAY_PING_MS
        this.pongTimeoutMs = deps.pongTimeoutMs ?? MODEL_RELAY_PONG_TIMEOUT_MS
        this.enforceAppPong = deps.pongTimeoutMs !== undefined
        this.ackTimeoutMs = deps.ackTimeoutMs ?? parsePositiveMsEnv('BERRY_MODEL_RELAY_ACK_TIMEOUT_MS') ?? MODEL_RELAY_ACK_TIMEOUT_MS
        this.enforceAckTimeout = deps.ackRequired ?? deps.ackTimeoutMs !== undefined
        this.ttfbTimeoutMs = deps.ttfbTimeoutMs ?? MODEL_RELAY_TTFB_TIMEOUT_MS
        this.dataIdleTimeoutMs = deps.dataIdleTimeoutMs ?? parsePositiveMsEnv('BERRY_MODEL_RELAY_DATA_IDLE_TIMEOUT_MS') ?? MODEL_RELAY_DATA_IDLE_TIMEOUT_MS
        this.streamHighWaterMarkBytes = deps.streamHighWaterMarkBytes ?? DEFAULT_STREAM_HIGH_WATER_MARK_BYTES
        this.maxWsBufferedBytes = deps.maxWsBufferedBytes ?? DEFAULT_MAX_WS_BUFFERED_BYTES
        this.explicitBodyBatchChunks = deps.bodyBatchChunks !== undefined
        this.bodyBatchChunks = Math.max(1, Math.floor(deps.bodyBatchChunks ?? DEFAULT_BODY_BATCH_CHUNKS))
        this.saveDebounceMs = deps.saveDebounceMs ?? DEFAULT_SAVE_DEBOUNCE_MS
        const dir = deps.dataDir
        this.tokenFile = dir ? `${dir}/model-relay-tokens.json` : undefined
        this.audit = new ModelCallAudit(
            dir ? `${dir}/model-call-audit.jsonl` : undefined,
            this.now,
            { flushDebounceMs: this.saveDebounceMs }
        )
        this.loadTokens()
        this.audit.start()
    }

    private log(message: string): void {
        console.info(`[MODEL RELAY] ${message}`)
    }

    /** What runs as long as the hub does: tokens nobody has used for long enough are dropped, and the record of calls is trimmed. */
    startTimers(): void {
        this.stopTimers()
        this.timers = [
            setInterval(() => this.sweep(),RELAY_SWEEP_INTERVAL_MS),
            setInterval(() => { void this.audit.prune() },RELAY_AUDIT_PRUNE_INTERVAL_MS),
            setInterval(() => this.logSummary(), this.summaryEveryMs),
            setInterval(() => this.checkAlerts(), ALERT_CHECK_MS),
        ]
    }

    /** Flush pending debounced token-store and audit-log writes to disk. */
    async flush(): Promise<void> {
        await Promise.all([this.flushTokens(), this.audit.flush()])
    }

    /** Graceful shutdown: stop periodic timers and flush all pending disk writes. */
    async close(): Promise<void> {
        this.stopTimers()
        await this.flush()
    }

    /** One line on the hub's console about the relay, every so often — also when nothing went on. */
    logSummary(): void {
        const w = this.window
        const refused = [...w.byReason].sort((a, b) => b[1] - a[1]).map(([code, count]) => `${code} ${count}`).join(', ')
        const connected = [...this.sockets.values()].filter((ws) => ws.readyState === 1).length
        this.log(`last ${Math.round(this.summaryEveryMs / 60_000)} min: ${w.calls} call(s) through the entry (ok ${w.ok}, error ${w.error}${w.optionalMisses ? ` — ${w.optionalMisses} of them a 404 from a gateway with no count_tokens interface` : ''}, refused ${w.refused}${refused ? `: ${refused}` : ''}); ` +
            `refused without a token ${this.noToken.total} (rate-limited ${this.limited.total}) since the hub started; ` +
            `relay sockets: ${w.opened} opened, ${w.closed} closed, ${connected} connected now; frames dropped ${w.dropped}; ` +
            `audit write failures ${this.audit.failures}; token file write failures ${this.tokenFileFailures}`)
        w.calls = 0
        w.ok = 0
        w.error = 0
        w.refused = 0
        w.byReason.clear()
        w.optionalMisses = 0
        w.opened = 0
        w.closed = 0
        w.dropped = 0
    }

    /**
     * Whether anyone but the log should hear of the relay: many calls failing at once, or a machine
     * online with no relay socket. Sent through the channel the hub was given, each thing once in
     * half an hour, and not at all with `BERRY_MODEL_RELAY_ALERTS` off.
     */
    checkAlerts(): void {
        const now = this.now()
        this.failures = this.failures.filter((failure) => failure.at >= now - ALERT_FAILURE_WINDOW_MS)
        if (this.failures.length >= ALERT_FAILURE_COUNT) {
            const byCode = new Map<string, number>()
            for (const failure of this.failures) byCode.set(failure.code, (byCode.get(failure.code) ?? 0) + 1)
            const breakdown = [...byCode].sort((a, b) => b[1] - a[1]).map(([code, count]) => `${code} ${count}`).join(', ')
            this.say('failures', `${this.failures.length} call(s) through the entry failed or were refused in the last ${Math.round(ALERT_FAILURE_WINDOW_MS / 60_000)} minutes (${breakdown})`)
        }
        for (const [machineId, since] of this.relayDownSince) {
            if (now - since < RELAY_DOWN_ALERT_MS) continue
            const minutes = Math.round((now - since) / 60_000)
            // A machine that is simply offline is not news; one that is online and cannot relay is.
            if (!this.machineOnline?.(machineId)) continue
            const name = this.machineNameOf?.(machineId)
            this.say(`relay-down:${machineId}`, `machine ${name && name !== machineId ? `${name} (${machineId})` : machineId} has been online for ${minutes} minutes without its relay socket connected: calls to the gateways it holds a key for are refused`)
        }
    }

    private say(key: string, message: string): void {
        const now = this.now()
        const said = this.saidAt.get(key)
        if (said === undefined || now - said >= ALERT_REPEAT_MS) {
            this.saidAt.set(key, now)
            this.log(`alert: ${message}`)
        }
        const flag = readHubEnv('BERRY_MODEL_RELAY_ALERTS')
        if (!this.notify || (flag !== undefined && ALERTS_OFF.includes(flag.trim().toLowerCase()))) return
        // Sent on its own count: off for a while and then on again, an alert still out there is sent.
        const sent = this.sentAt.get(key)
        if (sent !== undefined && now - sent < ALERT_REPEAT_MS) return
        this.sentAt.set(key, now)
        Promise.resolve()
            .then(() => this.notify!(message))
            .catch((error: unknown) => { console.warn(`[MODEL RELAY] could not send an alert (${message}): ${error instanceof Error ? error.message : String(error)}`) })
    }

    /** Whether the machine's runner has its relay socket connected just now — which is not the same as the machine being online by its heartbeat. */
    isConnected(machineId: string): boolean {
        const ws = this.sockets.get(machineId)
        return ws !== undefined && ws.readyState === 1
    }

    /** See `ModelRelayDeps.isMachineOnline`; the web server gives the relay the engine's answer once there is an engine. */
    setMachineOnlineLookup(lookup: ((machineId: string) => boolean) | undefined): void {
        this.machineOnline = lookup
    }

    /** See `ModelRelayDeps.machineName`. */
    setMachineNameLookup(lookup: ((machineId: string) => string | null) | undefined): void {
        this.machineNameOf = lookup
    }

    stopTimers(): void {
        for (const timer of this.timers.splice(0)) clearInterval(timer)
    }

    /**
     * The hub's catalog: which gateways there are, for which agent, and which machines hold a key for each.
     * A runner's relay socket that was open before this is told every token now, as one that opens
     * after it is told in `onOpen`: which of the two came first must not matter to a session that
     * calls through a gateway from before the hub restarted.
     */
    setCatalog(catalog: ModelCatalog | null): void {
        this.gateways.clear()
        this.holders.clear()
        this.formerKeys.clear()
        for (const source of catalog?.sources ?? []) {
            // Ids this gateway had before (an upgrade merges gateways of one address and keeps the survivor's
            // earlier ids as former ones): a session given the gateway under one of them goes on naming it so.
            const formerIds = (source as { formerIds?: unknown }).formerIds
            for (const agent of RELAY_AGENTS) {
                if (!source[agent]) continue
                const key = gatewayKey(source.id, agent)
                this.gateways.set(key, { id: source.id, agent, protocol: agent === 'dsh' ? dshProtocolOf(source) : 'anthropic-messages',
                    // The gateway's address as written: its holder finds the key by it, and asks for the path from the address the protocol takes (see `dshRouteAddress`).
                    gatewayBase: source.baseUrl })
                this.holders.set(key, keyHoldersOf(catalog as ModelCatalog, source.id, agent))
                // … and the ids this gateway took over for this agent alone (the other agent's side of the gateway that had them is still its own).
                const sideIds = (source as { claudeFormerIds?: unknown; dshFormerIds?: unknown })[agent === 'claude' ? 'claudeFormerIds' : 'dshFormerIds']
                for (const formerId of [...(Array.isArray(formerIds) ? formerIds : []), ...(Array.isArray(sideIds) ? sideIds : [])]) {
                    if (typeof formerId === 'string') this.formerKeys.set(gatewayKey(formerId, agent), key)
                }
            }
        }
        // A gateway that is back under an id something was folded into it under is that gateway again, not the other one.
        for (const key of this.gateways.keys()) this.formerKeys.delete(key)
        if (this.sockets.size > 0) {
            for (const [sessionId, record] of this.sessions) for (const token of record.tokens) this.register(sessionId, record, token)
        }
        // A machine that holds a key and has no relay socket is watched from here: the hub's start, or a
        // change of the catalog, is when "online without its relay socket" begins for it — not only a
        // close seen by this hub. (After the hub's own restart no close was seen, and that is the usual case.)
        const holders = new Set([...this.holders.values()].flat())
        // A machine the catalog no longer has holding a key is no longer watched: with the catalog off nothing is
        // relayed, and there is no call of a gateway of that machine that would be refused for want of its socket.
        for (const machineId of [...this.relayDownSince.keys()]) if (!holders.has(machineId)) this.relayDownSince.delete(machineId)
        for (const machineId of holders) {
            if (!this.sockets.has(machineId) && !this.relayDownSince.has(machineId)) this.relayDownSince.set(machineId, this.now())
        }
    }

    /** Calls refused for want of a valid session token since the hub started, in all and in the last hour, by reason — counted, never kept one by one. */
    refusedWithoutToken(): ModelCallRefusedWithoutToken {
        return { total: this.noToken.total, lastHour: this.noToken.lastHour(), byReason: Object.fromEntries(this.noTokenByReason) }
    }

    /** Calls the entry answered 429, counted the same way. */
    rateLimited(): ModelCallRateLimited {
        return { total: this.limited.total, lastHour: this.limited.lastHour(), byScope: { ...this.limitedByScope } }
    }

    /** The newest rows of the record of calls, for the settings page. */
    recentCalls(limit = 200, machine?: string): ModelCallAuditRow[] {
        return this.audit.recent(limit, machine)
    }

    // ------------------------------------------------------------------ what issues and withdraws session tokens
    /**
     * The session's token for gateways that are not on its machine. The token
     * a session already has is kept as long as it covers these gateways (a dsh
     * process goes on using the one it was started with); otherwise a new one
     * is minted, and the old ones stay good until the session ends. Its hash —
     * never the token — is registered with each runner that holds one of the keys.
     */
    tokenFor(input: { sessionId: string; machine: string; gateways: Array<{ sourceId: string; agent: RelayAgent }> }): string {
        const now = this.now()
        const keys = [...new Set(input.gateways.map((gateway) => gatewayKey(gateway.sourceId, gateway.agent)))]
        const record = this.sessions.get(input.sessionId)
        const current = record?.tokens.at(-1)
        if (record && current?.token !== undefined && now - record.lastUsedAt < this.tokenIdleMs && keys.every((key) => current.gateways.includes(key))) {
            record.lastUsedAt = now
            current.lastUsedAt = now
            this.tokensUsedSinceWrite = true
            this.register(input.sessionId, record, current)
            return current.token
        }
        const token = randomBytes(24).toString('base64url')
        const minted: SessionToken = { token, hash: sha(token), gateways: keys, issuedAt: now }
        // The session is in use right now, whatever its token was doing before.
        const next: SessionRecord = record ? { ...record, machine: input.machine, lastUsedAt: now } : { machine: input.machine, tokens: [], lastUsedAt: now }
        next.tokens.push(minted)
        this.byHash.set(minted.hash, { sessionId: input.sessionId, token: minted })
        this.sessions.set(input.sessionId, next)
        // A session with more tokens than are kept loses the ones nobody is using: a dsh process keeps the token it
        // was started with (the oldest issued), so dropping by age of issue revoked the token a live session was
        // calling with — every call then answered 401 `not a token of any live session` (2026-12-21). Drop by last
        // use instead, and never the token just minted.
        if (next.tokens.length > TOKENS_PER_SESSION) {
            const excess = next.tokens.length - TOKENS_PER_SESSION
            // A token with a call in flight is never a victim: the call is already on its way and would be refused
            // mid-flight (`byHash` no longer knows it) — 2026-12-22 review.
            const idle = next.tokens.filter((candidate) => candidate !== minted && !((this.tokensInFlight.get(candidate.hash) ?? 0) > now))
            const chosen = (idle.length >= excess ? idle : next.tokens.filter((candidate) => candidate !== minted))
            // A token never used since it was issued is the least valuable: `issuedAt` is NOT a use time, so an unused
            // token minted after a used one must still go first (2026-12-22 review).
            const victims = chosen
                .sort((a, b) => ((a.lastUsedAt ?? 0) - (b.lastUsedAt ?? 0)) || (a.issuedAt - b.issuedAt))
                .slice(0, excess)
            const victimSet = new Set(victims)
            next.tokens = next.tokens.filter((candidate) => !victimSet.has(candidate))
            for (const dropped of victims) {
                this.byHash.delete(dropped.hash)
                for (const ws of this.sockets.values()) this.tell(ws, { t: 'revoke', session: input.sessionId, tokenHash: dropped.hash })
            }
        }
        // A call waiting for a holder on one of those tokens is off it now.
        this.wakeAllHolderWaiters()
        this.register(input.sessionId, next, minted)
        this.saveTokens()
        this.log(`token issued for session ${input.sessionId} on machine ${input.machine} (${keys.length} gateway(s))`)
        return token
    }

    /**
     * The gateways the session's tokens are for, as the tokens name them
     * (`agent:gateway`), newest token last. None when the hub holds no token for
     * the session. Read-only, for the hub to find a session's gateway when its
     * row has none: a token is always for the gateway the session was calling.
     */
    gatewaysOf(sessionId: string): string[] {
        return (this.sessions.get(sessionId)?.tokens ?? []).flatMap((token) => token.gateways)
    }

    /** The sessions the hub holds tokens for. */
    sessionsWithTokens(): string[] {
        return [...this.sessions.keys()]
    }

    /**
     * The session was used just now (a prompt reached it), so its token is
     * not idle. Whether the hub still has a token for the session: false when
     * it was swept for lying unused, withdrawn, or never given.
     */
    touch(sessionId: string): boolean {
        const record = this.sessions.get(sessionId)
        if (!record) return false
        record.lastUsedAt = this.now()
        this.tokensUsedSinceWrite = true
        return true
    }

    /** The session ended: every token it was given is refused from now on, here and on the runners. */
    revokeSession(sessionId: string): boolean {
        const record = this.sessions.get(sessionId)
        if (!record) return false
        this.sessions.delete(sessionId)
        for (const token of record.tokens) this.byHash.delete(token.hash)
        for (const ws of this.sockets.values()) this.tell(ws, { t: 'revoke', session: sessionId })
        // A call waiting for a holder on one of the session's tokens is off it now, not kept till its wait runs out.
        this.wakeAllHolderWaiters()
        this.saveTokens()
        return true
    }

    /** The catalog was switched off: no session reaches anything through the hub any more. */
    revokeAll(): number {
        const count = this.sessions.size
        for (const sessionId of [...this.sessions.keys()]) this.revokeSession(sessionId)
        for (const stream of this.streams.values()) {
            this.emit(stream, this.jsonFrame(MODEL_RELAY_FRAME.ERROR, { message: 'the model catalog was switched off' }))
            this.abortAt(stream, 'error', 'the catalog was switched off', 'catalog-switched-off')
            this.closeController(stream)
        }
        return count
    }

    /** Tokens of sessions nobody used for long enough are dropped. */
    sweep(): void {
        const now = this.now()
        let dropped = 0
        for (const [sessionId, record] of this.sessions) {
            if (now - record.lastUsedAt < this.tokenIdleMs) continue
            this.revokeSession(sessionId)
            dropped += 1
        }
        if (dropped > 0) this.log(`${dropped} session token(s) dropped for lying unused ${Math.round(this.tokenIdleMs / 3_600_000)} h`)
        // Nothing was dropped, but sessions were used: when they were last used is what the file must say.
        else if (this.tokensUsedSinceWrite) this.saveTokens()
    }

    // ------------------------------------------------------------------ the runner socket
    /** `MODEL_RELAY_RUNNER_PATH`: a runner opens its relay socket here. A Response refuses; `undefined` means upgraded. */
    upgrade(req: Request, server: { upgrade: (req: Request, opts?: unknown) => boolean }, url: URL): Response | undefined {
        const header = req.headers.get('authorization') ?? ''
        const parsed = header.startsWith('Bearer ') ? parseAccessToken(header.slice(7)) : null
        if (!parsed || !constantTimeEquals(parsed.baseToken, getConfiguration().cliApiToken)) return new Response('not a runner of this hub', { status: 401 })
        const machineId = url.searchParams.get('machineId') ?? ''
        if (!MACHINE_ID.test(machineId) || (this.known && !this.known(machineId))) return new Response('not a machine of this hub', { status: 403 })
        return server.upgrade(req, { data: { machineId, relay: true } }) ? undefined : new Response('upgrade failed', { status: 500 })
    }

    onOpen(ws: RelaySocket): void {
        const previous = this.sockets.get(ws.data.machineId)
        // The new socket is the runner's from now on, whatever becomes of the old one.
        this.sockets.set(ws.data.machineId, ws)
        this.socketState.set(ws, { lastPongAt: this.now(), supportsProtocolV2: false, caps: new Set() })
        this.window.opened += 1
        this.relayDownSince.delete(ws.data.machineId)
        ws.data.heardFrom = this.now()
        // A call waiting for this machine's runner to bring its relay socket back has it now.
        this.wakeHolderWaiters(ws.data.machineId)
        if (previous && previous !== ws) {
            // The old socket goes on answering the calls under way on it — no longer than `drainTimeoutMs` — and is let go of as soon as they end.
            if (this.hasActiveStreams(previous)) this.startDraining(previous)
            else this.dropConnection(previous, 4001, RELAY_REPLACED_CLOSE_REASON)
        }
        ws.data.relayPing = setInterval(() => this.pingSocket(ws), this.pingMs)
        // A runner that comes back (after a restart) knows none of the tokens: every token of every
        // session that may still be live is registered again, whether or not this machine holds a key.
        let again = 0
        for (const [sessionId, record] of this.sessions) {
            for (const token of record.tokens) this.register(sessionId, record, token, ws)
            again += 1
        }
        this.log(`runner of machine ${ws.data.machineId} connected its relay socket (${again} session(s) known)`)
    }

    /** A pong to one of the hub's WebSocket pings: the socket is alive — also on a socket that was replaced and is only finishing its calls. */
    onPong(ws: RelaySocket): void {
        ws.data.heardFrom = this.now()
    }

    /**
     * On every ping: each relay socket is asked whether it is still there — with a WebSocket ping, which
     * no client shows to the runner, and with a frame it can see, so that a runner may give up on a
     * socket from which nothing comes — and one from which nothing has come for a minute, not even a
     * pong Bun answers by itself, is closed: the machine behind it is asleep or gone, and only the
     * runner thinks otherwise. A runner that has shown it answers in a frame of its own, and then does
     * not for half a minute, is let go of that much sooner.
     */
    pingSockets(): void {
        for (const ws of this.sockets.values()) this.pingSocket(ws)
    }

    /** `pingSockets`, for one socket: also one that was replaced and is only finishing the calls on it, which goes on hearing the hub until it is let go of. */
    private pingSocket(ws: RelaySocket): void {
        if (ws.readyState !== 1) return
        const now = this.now()
        const state = this.socketState.get(ws)
        if (state && (state.supportsProtocolV2 || this.enforceAppPong) && now - state.lastPongAt >= this.pongTimeoutMs) {
            this.log(`runner of machine ${ws.data.machineId} missed relay pong for ${now - state.lastPongAt} ms; closing`)
            this.dropConnection(ws, 4008, 'relay ping timeout')
            return
        }
        if (now - (ws.data.heardFrom ?? 0) > RELAY_SILENT_MS) {
            this.log(`closed the relay socket of machine ${ws.data.machineId}: nothing came over it for ${Math.round(RELAY_SILENT_MS / 1000)} s`)
            this.dropConnection(ws, 4003, 'nothing came over this relay socket for a minute')
            return
        }
        try { ws.ping() } catch { /* closing */ }
        // A ping that cannot be queued is not worth a closed socket: a big body is on its way, that is all.
        this.send(ws, { t: 'ping', ts: now })
    }

    onMessage(ws: RelaySocket, message: string | ArrayBuffer | Uint8Array): void {
        // Anything from the runner is a sign of life — of the socket, whatever it says; and, below, of the runner's own work when it is a frame it wrote.
        ws.data.heardFrom = this.now()
        const state = this.socketState.get(ws)
        if (state) state.lastPongAt = ws.data.heardFrom
        if (typeof message === 'string') {
            // A frame that is not JSON is the runner's doing, not Bun's to catch: dropped, said, and the socket stays.
            let frame: { t: string; id?: number; ids?: unknown; caps?: unknown; ts?: number; status?: number; headers?: Record<string, string>; message?: string; code?: unknown }
            try {
                frame = JSON.parse(message)
            } catch {
                this.log(`dropped a text frame from machine ${ws.data.machineId} that is not JSON (${message.length} characters)`)
                return
            }
            if (frame.t === 'hello') {
                if (state) {
                    state.supportsProtocolV2 = true
                    state.caps.clear()
                    if (Array.isArray(frame.caps)) {
                        for (const cap of frame.caps.slice(0, 32)) {
                            if (typeof cap === 'string' && cap.length > 0 && cap.length <= 64) {
                                state.caps.add(cap)
                            }
                        }
                    }
                }
                return
            }
            // The runner's own words in this protocol: it asks whether the hub is there, answers the hub's asking, owns up to a call.
            if (frame.t === 'ping') {
                if (state) state.supportsProtocolV2 = true
                this.send(ws, { t: 'pong', ts: typeof frame.ts === 'number' ? frame.ts : this.now() })
                return
            }
            if (frame.t === 'pong') {
                if (state) state.supportsProtocolV2 = true
                return
            }
            if (frame.t === 'ack') {
                if (state) state.supportsProtocolV2 = true
                const stream = frame.id === undefined ? undefined : this.streams.get(frame.id)
                if (stream && stream.ws === ws && !stream.done) {
                    stream.acked = true
                    clearTimeout(stream.ackTimer)
                    stream.ackTimer = undefined
                }
                return
            }
            if (frame.t === 'gone') {
                // The runner let go of a relay socket of its own while these calls were on it — it opened the socket again, or the socket
                // died — so they will not be answered. Said on the new socket: the old one may be dead both ways (that is usually why it
                // was let go of), and without this the calls would wait for its closing, or for the drain, to be ended.
                if (state) state.supportsProtocolV2 = true
                for (const id of Array.isArray(frame.ids) ? frame.ids.slice(0, 512) : []) {
                    if (typeof id !== 'number') continue
                    const stream = this.streams.get(id)
                    // Only calls of this runner's own earlier socket: what is on another machine's socket, or on this one, is not the runner's to end.
                    if (!stream || stream.done || stream.ws === ws || stream.ws.data.machineId !== ws.data.machineId) continue
                    this.emit(stream, this.jsonFrame(MODEL_RELAY_FRAME.ERROR, { message: "the machine holding this gateway's key went away" }))
                    this.finish(stream, 'error', 'runner went away', 'holder-went-away')
                    this.closeController(stream)
                }
                return
            }
            const stream = frame.id === undefined ? undefined : this.streams.get(frame.id)
            if (!stream || stream.ws !== ws || stream.done) return
            if (frame.t === 'head') {
                stream.status = typeof frame.status === 'number' ? frame.status : null
                stream.acked = true
                stream.headReceived = true
                clearTimeout(stream.ackTimer)
                stream.ackTimer = undefined
                clearTimeout(stream.ttfbTimer)
                stream.ttfbTimer = undefined
                this.resetDataIdleTimer(stream)
                this.emit(stream, this.jsonFrame(MODEL_RELAY_FRAME.HEAD, { status: frame.status, headers: frame.headers }))
            }
            if (frame.t === 'end') this.closeWell(stream)
            if (frame.t === 'error') {
                this.emit(stream, this.jsonFrame(MODEL_RELAY_FRAME.ERROR, { message: frame.message }))
                this.finish(stream, 'error', frame.message, runnerCode(frame.code))
                this.closeController(stream)
            }
            return
        }
        const bytes = message instanceof ArrayBuffer ? new Uint8Array(message) : message instanceof Uint8Array ? message : new Uint8Array(message)
        if (bytes.byteLength < 4) return
        const rawId = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0)
        const isZstd = (rawId & MODEL_RELAY_WS_ZSTD_BIT) !== 0
        const streamId = rawId & MODEL_RELAY_WS_STREAM_ID_MASK
        const stream = this.streams.get(streamId)
        if (!stream || stream.ws !== ws || stream.done) return
        // The gateway's bytes are the runner's owning up to the call as much as an ack is.
        if (!stream.acked) {
            stream.acked = true
            clearTimeout(stream.ackTimer)
            stream.ackTimer = undefined
        }
        this.resetDataIdleTimer(stream)
        const payload = bytes.subarray(4)
        if (isZstd) {
            if (stream.acceptDownZstd) {
                const info = parseZstdFrameContentSize(payload)
                if (!info.valid || (info.contentSize !== null && info.contentSize > MODEL_RELAY_MAX_BODY_BYTES)) {
                    this.emit(stream, this.jsonFrame(MODEL_RELAY_FRAME.ERROR, { message: 'invalid or oversized compressed response frame' }))
                    this.abortAt(stream, 'error', 'invalid or oversized compressed response frame', 'runner-error')
                    this.closeController(stream)
                    return
                }
                stream.downCompressed = true
                stream.bytesOut += info.contentSize ?? payload.byteLength
                this.emit(stream, this.dataFrame(MODEL_RELAY_FRAME.DATA_ZSTD, payload))
            } else {
                const decompressed = safeZstdDecompress(payload, MODEL_RELAY_MAX_BODY_BYTES)
                if (!decompressed) {
                    this.emit(stream, this.jsonFrame(MODEL_RELAY_FRAME.ERROR, { message: 'invalid or oversized compressed response frame' }))
                    this.abortAt(stream, 'error', 'invalid or oversized compressed response frame', 'runner-error')
                    this.closeController(stream)
                    return
                }
                stream.bytesOut += decompressed.byteLength
                this.emit(stream, this.dataFrame(MODEL_RELAY_FRAME.DATA, decompressed))
            }
            return
        }
        stream.bytesOut += payload.byteLength
        this.emit(stream, this.dataFrame(MODEL_RELAY_FRAME.DATA, payload))
    }

    onClose(ws: RelaySocket, code: number, reason: string): void {
        clearInterval(ws.data.relayPing)
        this.socketState.delete(ws)
        this.clearSocketQueue(ws)
        const drainTimer = this.draining.get(ws)
        if (drainTimer) {
            clearTimeout(drainTimer)
            this.draining.delete(ws)
        }
        this.window.closed += 1
        // A socket the hub replaced with a newer one of the same runner was not the runner's any more: its closing says nothing about the runner being without a relay socket.
        const wasCurrent = this.sockets.get(ws.data.machineId) === ws
        if (wasCurrent) {
            this.sockets.delete(ws.data.machineId)
            if ([...this.holders.values()].some((machines) => machines.includes(ws.data.machineId))) this.relayDownSince.set(ws.data.machineId, this.now())
        }
        for (const stream of [...this.streams.values()]) {
            if (stream.ws !== ws) continue
            this.emit(stream, this.jsonFrame(MODEL_RELAY_FRAME.ERROR, { message: "the machine holding this gateway's key went away" }))
            this.finish(stream, 'error', 'runner went away', 'holder-went-away')
            this.closeController(stream)
        }
        this.log(`runner of machine ${ws.data.machineId} closed its relay socket (${code}${reason ? ` ${String(reason).slice(0, 120)}` : ''})`)
    }

    // ------------------------------------------------------------------ the entry a session calls
    /**
     * `MODEL_CALL_PREFIX<agent>/<gateway>/<rest>`: the gateway's answer, framed;
     * or an ordinary HTTP error said before anything began.
     */
    async call(req: Request, agent: RelayAgent, sourceId: string, rest: string, client: { address: string | null } = { address: null }): Promise<Response> {
        // What the call names, and what the catalog calls that gateway now (the same, unless the id was merged away).
        const asked = gatewayKey(sourceId, agent)
        const key = this.currentKey(asked)
        const authorization = req.headers.get('authorization')
        const bearer = Boolean(authorization?.startsWith('Bearer '))
        const token = bearer ? authorization!.slice(7) : req.headers.get('x-goog-api-key') ?? req.headers.get('x-api-key') ?? undefined
        const authStyle: AuthStyle = bearer ? 'bearer' : req.headers.get('x-goog-api-key') !== null ? 'x-goog-api-key' : 'x-api-key'
        const found = token === undefined ? undefined : this.byHash.get(sha(token))
        const record = found ? this.sessions.get(found.sessionId) : undefined
        /** The refusal is written down with its code; one for want of a holder names the machine that was missing. */
        const refuse = (status: number, reason: string, reasonCode: ModelCallReasonCode, provider: string | null = null, extraHeaders?: Record<string, string>): Response => {
            this.window.calls += 1
            this.window.refused += 1
            this.window.byReason.set(reasonCode, (this.window.byReason.get(reasonCode) ?? 0) + 1)
            this.failures.push({ at: this.now(), code: reasonCode })
            this.audit.add({ at: this.now(), sessionId: found?.sessionId ?? null, caller: record?.machine ?? null, provider, gateway: this.gateways.get(key)?.id ?? sourceId, model: null, end: 'refused', reason, reasonCode, status: null, bytesIn: 0, bytesOut: 0, ms: 0 })
            return Response.json({ type: 'error', error: { type: status === 401 ? 'authentication_error' : 'api_error', message: reason } }, { status, headers: extraHeaders })
        }
        // Without a valid token a call names no session: counted, not kept — the page's rows are for calls — and it has an allowance of its own.
        if (token === undefined) return this.refuseNoToken(client, 401, 'no session token', 'no-token')
        if (!found || !record) return this.refuseNoToken(client, 401, 'not a token of any live session', 'token-unknown')
        // Stamp the token as in use before anything awaits: a call waiting for the body or for a holder's socket is
        // still a call using this token, and must not be evicted by a concurrent mint (2026-12-22 review).
        found.token.lastUsedAt = this.now()
        this.tokensInFlight.set(found.token.hash, found.token.lastUsedAt + this.maxCallMs)
        this.tokensUsedSinceWrite = true
        this.saveTokens()
        // The address's allowance is spent on calls that carry a valid token only: behind the hub's reverse proxy every caller has one address (see MODEL_CALL_ADDRESS_RATE).
        if (!this.allowance(this.addressAllowances, client.address ?? '', MODEL_CALL_ADDRESS_RATE).take()) return this.tooMany('address')
        if (this.now() - record.lastUsedAt >= this.tokenIdleMs) {
            this.revokeSession(found.sessionId)
            return refuse(401, 'the session token expired', 'token-expired')
        }
        // The token was given the gateway under the id of its time — the one the call names, or another that is the same gateway now.
        if (!found.token.gateways.some((given) => given === asked || this.currentKey(given) === key)) return refuse(403, 'this session was not given this gateway', 'gateway-not-given')
        const gateway = this.gateways.get(key)
        if (!gateway) return refuse(404, 'no such gateway', 'gateway-unknown')
        if (!this.allowance(this.sessionAllowances, found.sessionId, MODEL_CALL_SESSION_RATE).take()) return this.tooMany('session')
        const noHolder = (): Response => {
            const [reason, reasonCode, provider] = this.noHolderConnected(key)
            return refuse(503, reason, reasonCode, provider)
        }
        let ws = this.holderOf(key)
        // One wait for a holder per call, not one per check: what the first wait spent of it is gone.
        let reconnectLeft = this.reconnectWaitMs
        if (!ws && this.holderReconnectExpected(key) && this.holderWaitCount < this.maxHolderWaiters) {
            // The holder's runner is replacing its relay socket — an agent handoff, a restart of its own —
            // and is back within a second or so; a call nothing has been sent for yet may wait that long
            // instead of being refused outright. A call handed to a runner never comes here.
            const waitBegan = this.now()
            const waited = await this.waitForHolder(key, found.token, reconnectLeft, req.signal)
            if (waited === 'withdrawn') return refuse(401, 'not a token of any live session', 'token-unknown')
            if (waited === undefined) return noHolder()
            // The wait ended; the token, the caller and the holder are taken as they stand now.
            if (this.byHash.get(found.token.hash)?.token !== found.token) return refuse(401, 'not a token of any live session', 'token-unknown')
            if (req.signal.aborted) return noHolder()
            ws = this.holderOf(key)
            reconnectLeft = Math.max(0, reconnectLeft - (this.now() - waitBegan))
        }
        if (!ws) return noHolder()
        // Too much is already waiting on that socket (kernel send buffer + queued
        // round-robin body chunks): refuse new calls so frames of another call are
        // not dropped behind an overloaded socket.
        const buffered = (typeof ws.getBufferedAmount === 'function' ? ws.getBufferedAmount() : 0) + this.getPendingBodyBytes(ws)
        if (buffered > this.maxWsBufferedBytes) return refuse(503, "the machine holding this gateway's key is overloaded", 'holder-frame-dropped', ws.data.machineId, this.responseCapsHeaders(ws))
        const rawEncodingHeader = req.headers.get(MODEL_RELAY_BODY_ENCODING_HEADER)?.trim().toLowerCase() ?? ''
        if (rawEncodingHeader && rawEncodingHeader !== 'zstd') {
            return refuse(400, 'unsupported relay request body encoding', 'body-too-large', null, this.responseCapsHeaders(ws))
        }
        const isZstdRequest = rawEncodingHeader === 'zstd'
        let declaredRawBytes: number | null = null
        if (isZstdRequest) {
            const rawBytesHeader = req.headers.get(MODEL_RELAY_RAW_BYTES_HEADER)?.trim() ?? ''
            if (!/^\d+$/.test(rawBytesHeader)) {
                return refuse(400, 'missing or invalid relay raw body size', 'body-too-large', null, this.responseCapsHeaders(ws))
            }
            const parsedRawBytes = Number(rawBytesHeader)
            if (!Number.isSafeInteger(parsedRawBytes) || parsedRawBytes < 0 || parsedRawBytes > MODEL_RELAY_MAX_BODY_BYTES) {
                return refuse(413, 'the request is larger than the hub takes', 'body-too-large', null, this.responseCapsHeaders(ws))
            }
            declaredRawBytes = parsedRawBytes
        }
        const declared = Number(req.headers.get('content-length') ?? '0')
        if (declared > MODEL_RELAY_MAX_BODY_BYTES) return refuse(413, 'the request is larger than the hub takes', 'body-too-large', null, this.responseCapsHeaders(ws))
        const body = new Uint8Array(await req.arrayBuffer())
        if (body.byteLength > MODEL_RELAY_MAX_BODY_BYTES) return refuse(413, 'the request is larger than the hub takes', 'body-too-large', null, this.responseCapsHeaders(ws))
        if (isZstdRequest) {
            const zstdInfo = parseZstdFrameContentSize(body)
            if (!zstdInfo.valid) {
                return refuse(400, 'invalid compressed request body', 'body-too-large', null, this.responseCapsHeaders(ws))
            }
            if (zstdInfo.contentSize !== null && zstdInfo.contentSize > MODEL_RELAY_MAX_BODY_BYTES) {
                return refuse(413, 'the request is larger than the hub takes', 'body-too-large', null, this.responseCapsHeaders(ws))
            }
            if (zstdInfo.contentSize !== null && declaredRawBytes !== null && zstdInfo.contentSize !== declaredRawBytes) {
                return refuse(400, 'relay raw body size does not match compressed frame header', 'body-too-large', null, this.responseCapsHeaders(ws))
            }
        }
        // What was so before the body was read may not be any more: the session may have ended, the runner
        // closed its socket (a restart, the hub's own restart a moment ago). Look again.
        if (this.byHash.get(found.token.hash)?.token !== found.token) return refuse(401, 'not a token of any live session', 'token-unknown')
        let holder = this.holderOf(key)
        if (!holder && reconnectLeft > 0 && this.holderReconnectExpected(key) && this.holderWaitCount < this.maxHolderWaiters) {
            // The holder went away while the body was read: the same short wait, for what is left of it.
            const waited = await this.waitForHolder(key, found.token, reconnectLeft, req.signal)
            if (waited === 'withdrawn') return refuse(401, 'not a token of any live session', 'token-unknown')
            if (waited !== undefined) {
                // The wait ended; the token, the caller and the holder are taken as they stand now.
                if (this.byHash.get(found.token.hash)?.token !== found.token) return refuse(401, 'not a token of any live session', 'token-unknown')
                if (req.signal.aborted) return noHolder()
                holder = this.holderOf(key)
            }
        }
        if (!holder) return noHolder()
        // Re-check holder socket backpressure after reading the request body in case
        // another concurrent call filled the socket queue while awaiting arrayBuffer().
        const bufferedAfterRead = (typeof holder.getBufferedAmount === 'function' ? holder.getBufferedAmount() : 0) + this.getPendingBodyBytes(holder)
        if (bufferedAfterRead > this.maxWsBufferedBytes) return refuse(503, "the machine holding this gateway's key is overloaded", 'holder-frame-dropped', holder.data.machineId, this.responseCapsHeaders(holder))
        record.lastUsedAt = this.now()
        found.token.lastUsedAt = record.lastUsedAt
        this.tokensUsedSinceWrite = true

        const holderCaps = this.socketState.get(holder)?.caps
        const holderSupportsReqZstd = holderCaps?.has(MODEL_RELAY_CAP_REQ_ZSTD) ?? false
        const holderSupportsDownZstd = holderCaps?.has(MODEL_RELAY_CAP_DOWN_ZSTD) ?? false
        const acceptDownZstd = (req.headers.get(MODEL_RELAY_ACCEPT_ENCODING_HEADER)?.toLowerCase() ?? '')
            .split(',')
            .some((tokenPart) => tokenPart.trim() === 'zstd')

        let wireBody: Uint8Array = body
        let wireBodyEncoding: 'zstd' | undefined
        let rawBodyBytes = body.byteLength
        let reqEncoding: 'zstd' | undefined
        let wireBytesIn: number | undefined
        if (isZstdRequest) {
            reqEncoding = 'zstd'
            wireBytesIn = body.byteLength
            if (holderSupportsReqZstd) {
                // Zero-decompression passthrough directly to capable Runner.
                wireBody = body
                wireBodyEncoding = 'zstd'
                rawBodyBytes = declaredRawBytes!
            } else {
                // Rolling-upgrade fallback: old Runner does not support req-zstd, so Hub safely decompresses.
                const decompressed = safeZstdDecompress(body, MODEL_RELAY_MAX_BODY_BYTES)
                if (!decompressed) {
                    return refuse(413, 'the request is larger than the hub takes', 'body-too-large', null, this.responseCapsHeaders(holder))
                }
                wireBody = decompressed
                wireBodyEncoding = undefined
                rawBodyBytes = decompressed.byteLength
            }
        }

        const headerModelRaw = req.headers.get(MODEL_RELAY_MODEL_HEADER)?.trim()
        const headerModel = headerModelRaw && headerModelRaw.length <= 256 && !/[\r\n]/.test(headerModelRaw) ? headerModelRaw : null
        let model: string | null = headerModel
        if (model === null && wireBodyEncoding !== 'zstd') {
            try {
                const parsed = JSON.parse(new TextDecoder().decode(wireBody)) as { model?: unknown }
                if (typeof parsed.model === 'string') model = parsed.model
            } catch { /* a body that is not JSON names no model */ }
        }
        if (!model && gateway.protocol === 'google-generative-ai') model = /\/models\/([^:]+):/.exec(rest)?.[1] ?? null

        const id = this.nextId
        this.nextId = this.nextId >= MODEL_RELAY_WS_STREAM_ID_MASK ? 1 : this.nextId + 1
        const caller = record.machine
        let stream!: Stream
        const answer = new ReadableStream<Uint8Array>({
            start: (controller) => {
                stream = {
                    id,
                    ws: holder,
                    sessionId: found.sessionId,
                    gateway,
                    caller,
                    model,
                    controller,
                    bytesIn: rawBodyBytes,
                    bytesOut: 0,
                    reqEncoding,
                    wireBytesIn,
                    acceptDownZstd,
                    downCompressed: false,
                    optional: OPTIONAL_INTERFACE_PATH.test(rest),
                    startedAt: this.now(),
                    done: false,
                    status: null,
                    acked: false,
                    headReceived: false,
                    sendingInitialBody: false,
                    initialBodySendFailed: false,
                }
            },
            // The session went away: tell the runner at once.
            cancel: () => this.abortAt(stream, 'cancelled'),
        }, {
            // How much of the answer may wait unread on the session's side (see `emit`).
            highWaterMark: this.streamHighWaterMarkBytes,
            size: (chunk) => chunk?.byteLength ?? 0,
        })

        const headers: Record<string, string> = {}
        req.headers.forEach((value, name) => {
            const lower = name.toLowerCase()
            if (!HOP_BY_HOP.has(lower) && !TOKEN_PLACES.includes(lower) && !lower.startsWith('x-berry-relay-')) headers[lower] = value
        })
        this.streams.set(id, stream)
        const openFrame: Record<string, unknown> = {
            t: 'open',
            id,
            session: found.sessionId,
            tokenHash: found.token.hash,
            authStyle,
            source: gateway,
            method: req.method,
            path: rest,
            headers,
            bodyBytes: wireBody.byteLength,
        }
        if (wireBodyEncoding === 'zstd') {
            openFrame.bodyEncoding = 'zstd'
            openFrame.rawBodyBytes = rawBodyBytes
        }
        if (model !== null && (headerModel !== null || holderSupportsReqZstd)) {
            openFrame.model = model
        }
        if (acceptDownZstd && holderSupportsDownZstd) {
            openFrame.acceptDownZstd = true
        }
        const openSent = this.enqueueControl(holder, JSON.stringify(openFrame))
        let handed = openSent
        if (handed && wireBody.byteLength > 0) {
            stream.sendingInitialBody = true
            handed = this.enqueueBody(holder, stream, wireBody)
            stream.sendingInitialBody = false
            if (stream.initialBodySendFailed) handed = false
        }
        const responseHeaders: Record<string, string> = {
            'content-type': 'application/vnd.berry.model-relay',
            'cache-control': 'no-cache',
            'x-accel-buffering': 'no',
            ...this.responseCapsHeaders(holder),
        }
        if (!handed) {
            // Bun dropped a frame: the runner has half a call at most. The call is ended here and now,
            // then the socket is closed — the only way to take the half call back on the runner — which
            // ends whatever else was on its way to it as a runner going away.
            this.emit(stream, this.jsonFrame(MODEL_RELAY_FRAME.ERROR, { message: "the machine holding this gateway's key could not be reached just now" }))
            this.finish(stream, 'error', 'a frame to the holder was dropped', 'holder-frame-dropped')
            this.closeController(stream)
            this.dropConnection(holder)
            // Nothing of a call that is over is armed below: the keep-alive and the waits are for a call that goes on,
            // and `finish` has run — set here, the keep-alive would never be cleared, and would hold the call for good.
            return new Response(answer, {
                status: 200,
                headers: responseHeaders,
            })
        }
        // Start ACK_TIMEOUT immediately after `open` is sent — do not wait for
        // multi-MiB request bodies to finish streaming (the v2 runner ACKs on
        // `open` receipt before reading the body).
        this.startStreamTimers(stream, holder)
        req.signal.addEventListener('abort', () => this.abortAt(stream, 'cancelled'))

        return new Response(answer, {
            status: 200,
            headers: responseHeaders,
        })
    }

    // ------------------------------------------------------------------ inside
    /**
     * A call without a valid session token: said so, and counted — never a row. Past what the
     * address may send without a token (`MODEL_CALL_ANONYMOUS_RATE`) it is answered 429 and
     * counted as that: the flood itself is limited, and apart from the sessions' allowance.
     */
    private refuseNoToken(client: { address: string | null }, status: number, reason: string, reasonCode: ModelCallReasonCode): Response {
        if (!this.allowance(this.anonymousAllowances, client.address ?? '', MODEL_CALL_ANONYMOUS_RATE).take()) return this.tooMany('address')
        this.noToken.note()
        this.noTokenByReason.set(reasonCode, (this.noTokenByReason.get(reasonCode) ?? 0) + 1)
        return Response.json({ type: 'error', error: { type: status === 401 ? 'authentication_error' : 'api_error', message: reason } }, { status })
    }

    private tooMany(scope: 'session' | 'address'): Response {
        this.limited.note()
        this.limitedByScope[scope] += 1
        return Response.json({ type: 'error', error: { type: 'rate_limit_error', message: `too many calls from this ${scope}`, reasonCode: scope === 'session' ? 'rate-limited-session' : 'rate-limited-address' } }, { status: 429 })
    }

    private allowance(table: Map<string, Allowance>, key: string, rate: { perSecond: number; burst: number }): Allowance {
        let allowance = table.get(key)
        if (allowance === undefined) {
            if (table.size >= MAX_LIMITED_KEYS) table.clear()
            allowance = new Allowance(rate.perSecond, rate.burst, () => this.now())
            table.set(key, allowance)
        }
        return allowance
    }

    /**
     * The answer when no holder of the gateway's key is connected, as the refusal takes it: what is
     * wrong, in so far as the hub can tell — the machine is not online, or it is and its runner's relay
     * socket is not connected (the hub has just restarted; or the runner's socket only looks open).
     */
    private noHolderConnected(key: string): [reason: string, reasonCode: ModelCallReasonCode, provider: string | null] {
        const holders = this.holders.get(key) ?? []
        const online = this.machineOnline ? holders.filter((machineId) => this.machineOnline!(machineId)) : undefined
        if (online === undefined) return ["no machine holding this gateway's key is connected to the hub right now", 'holder-not-connected', holders[0] ?? null]
        // The first holder in the catalog's order is the one that would have been asked.
        return online.length > 0
            ? ["the machine holding this gateway's key is online, but its relay connection to the hub is not up", 'holder-relay-disconnected', online[0]!]
            : ["the machine holding this gateway's key is not online", 'holder-offline', holders[0] ?? null]
    }

    /** The key of the gateway as the catalog has it now: a former id of a gateway leads to that gateway. */
    private currentKey(key: string): string {
        return this.formerKeys.get(key) ?? key
    }

    /** Advertisable relay capabilities of `ws` for `X-Berry-Relay-Caps` response headers. */
    private responseCapsHeaders(ws: RelaySocket | undefined): Record<string, string> {
        if (!ws) return {}
        const caps = this.socketState.get(ws)?.caps
        if (!caps || caps.size === 0) return {}
        const advertised: string[] = []
        if (caps.has(MODEL_RELAY_CAP_REQ_ZSTD)) advertised.push(MODEL_RELAY_CAP_REQ_ZSTD)
        if (caps.has(MODEL_RELAY_CAP_DOWN_ZSTD)) advertised.push(MODEL_RELAY_CAP_DOWN_ZSTD)
        return advertised.length > 0 ? { [MODEL_RELAY_CAPS_HEADER]: advertised.join(',') } : {}
    }

    /** A connected machine that holds a key for the gateway: the first one in the catalog's order. */
    private holderOf(key: string): RelaySocket | undefined {
        for (const machineId of this.holders.get(key) ?? []) {
            const ws = this.sockets.get(machineId)
            if (ws && ws.readyState === 1) return ws
        }
        return undefined
    }

    /**
     * Whether a call that found no holder connected should wait for one: only when a machine that
     * holds the key is online by its heartbeat — a runner replacing its relay socket — never when
     * the hub cannot say, nor when the machine is simply not online.
     */
    private holderReconnectExpected(key: string): boolean {
        if (this.reconnectWaitMs <= 0) return false
        const holders = this.holders.get(key) ?? []
        return this.machineOnline !== undefined && holders.some((machineId) => this.machineOnline!(machineId))
    }

    /** A machine's runner connected its relay socket: the calls waiting for it look again. */
    private wakeHolderWaiters(machineId: string): void {
        const waiting = this.holderWaiters.get(machineId)
        if (!waiting) return
        for (const check of [...waiting]) check()
        if (waiting.size === 0) this.holderWaiters.delete(machineId)
    }

    /** Every call that waits for a holder looks again: a token may have stopped being live, which ends its wait. */
    private wakeAllHolderWaiters(): void {
        for (const machineId of [...this.holderWaiters.keys()]) this.wakeHolderWaiters(machineId)
    }

    /**
     * The wait for a holder: bounded by `waitMs` of real time, woken when a machine that holds the
     * key connects its relay socket, and over at once when the caller hangs up or the token stops
     * being live — such a call is refused, never sent. Answers the socket to hand the call to,
     * `'withdrawn'` when the token is no longer live, `undefined` when no holder came back. A call
     * already handed to a runner never comes here: that one is the runner's, never replayed.
     */
    private waitForHolder(key: string, token: SessionToken, waitMs: number, signal: AbortSignal | undefined): Promise<RelaySocket | 'withdrawn' | undefined> {
        return new Promise((resolve) => {
            let settled = false
            const wakes: Array<[string, Set<() => void>]> = []
            const live = (): boolean => this.byHash.get(token.hash)?.token === token
            let check!: () => void
            const done = (answer: RelaySocket | 'withdrawn' | undefined): void => {
                if (settled) return
                settled = true
                clearTimeout(timer)
                signal?.removeEventListener('abort', onAbort)
                this.holderWaitCount -= 1
                for (const [machineId, waiting] of wakes) {
                    waiting.delete(check)
                    if (waiting.size === 0) this.holderWaiters.delete(machineId)
                }
                resolve(answer)
            }
            // The wait's own end takes one last look, so a socket that arrived with the tick is not lost to it.
            const timer = setTimeout(() => done(live() ? this.holderOf(key) : 'withdrawn'), waitMs)
            timer.unref?.()
            const onAbort = (): void => done(undefined)
            signal?.addEventListener('abort', onAbort, { once: true })
            check = (): void => {
                if (!live()) return done('withdrawn')
                if (signal?.aborted) return done(undefined)
                const ws = this.holderOf(key)
                if (ws !== undefined) done(ws)
            }
            for (const machineId of this.holders.get(key) ?? []) {
                let waiting = this.holderWaiters.get(machineId)
                if (waiting === undefined) {
                    waiting = new Set()
                    this.holderWaiters.set(machineId, waiting)
                }
                waiting.add(check)
                wakes.push([machineId, waiting])
            }
            this.holderWaitCount += 1
            check()
        })
    }

    /** Tell the runners that hold one of the gateways' keys the token's hash — one runner only when `only` is named. */
    private register(sessionId: string, record: SessionRecord, token: SessionToken, only?: RelaySocket): void {
        const byHolder = new Map<string, RelayGateway[]>()
        for (const wanted of token.gateways) {
            const key = this.currentKey(wanted)
            const gateway = this.gateways.get(key)
            if (!gateway) continue
            for (const holder of this.holders.get(key) ?? []) byHolder.set(holder, [...(byHolder.get(holder) ?? []), gateway])
        }
        for (const [holder, list] of byHolder) {
            const ws = this.sockets.get(holder)
            if (!ws || ws.readyState !== 1 || (only && ws !== only)) continue
            this.tell(ws, { t: 'register', session: sessionId, tokenHash: token.hash, sources: list })
        }
    }

    /**
     * A frame to a runner that must reach it (a registration, a withdrawal), and whether it is on its
     * way. Enqueued on the high-priority control lane so it jumps ahead of any queued request body
     * chunks. If Bun drops it, close the socket so the runner reconnects cleanly.
     */
    private tell(ws: RelaySocket, frame: Record<string, unknown>): boolean {
        const queued = this.enqueueControl(ws, JSON.stringify(frame))
        if (!queued) this.dropConnection(ws)
        return queued
    }

    private getSocketQueue(ws: RelaySocket): SocketSendQueue {
        let queue = this.sendQueues.get(ws)
        if (!queue) {
            queue = {
                control: [],
                bodyStreams: [],
                rrCursor: 0,
                timer: null,
                draining: false,
            }
            this.sendQueues.set(ws, queue)
        }
        return queue
    }

    private getPendingBodyBytes(ws: RelaySocket): number {
        const queue = this.sendQueues.get(ws)
        if (!queue || queue.bodyStreams.length === 0) return 0
        let total = 0
        for (const entry of queue.bodyStreams) {
            if (!entry.stream.done && entry.offset < entry.body.byteLength) {
                total += entry.body.byteLength - entry.offset
            }
        }
        return total
    }

    private clearSocketQueue(ws: RelaySocket): void {
        const queue = this.sendQueues.get(ws)
        if (!queue) return
        if (queue.timer) {
            clearTimeout(queue.timer)
            queue.timer = null
        }
        queue.control.length = 0
        queue.bodyStreams.length = 0
        this.sendQueues.delete(ws)
    }

    private dropStreamBody(ws: RelaySocket, streamId: number): void {
        const queue = this.sendQueues.get(ws)
        if (!queue || queue.bodyStreams.length === 0) return
        const idx = queue.bodyStreams.findIndex((entry) => entry.stream.id === streamId)
        if (idx === -1) return
        queue.bodyStreams.splice(idx, 1)
        if (queue.bodyStreams.length === 0) {
            queue.rrCursor = 0
            if (queue.timer) {
                clearTimeout(queue.timer)
                queue.timer = null
            }
        } else if (idx < queue.rrCursor) {
            queue.rrCursor -= 1
        } else {
            queue.rrCursor %= queue.bodyStreams.length
        }
    }

    /**
     * Enqueue a high-priority control frame (ping/pong/ack/abort/open/register/revoke)
     * and flush the control lane immediately so control frames always jump ahead of
     * any queued request body chunks.
     */
    private enqueueControl(ws: RelaySocket, payload: string): boolean {
        if (ws.readyState !== 1) return false
        const queue = this.getSocketQueue(ws)
        queue.control.push(payload)
        return this.flushControl(ws, queue)
    }

    private flushControl(ws: RelaySocket, queue: SocketSendQueue): boolean {
        let lastOk = true
        while (queue.control.length > 0) {
            const frame = queue.control.shift()!
            lastOk = this.sendRaw(ws, frame)
            if (!lastOk) break
        }
        return lastOk
    }

    private enqueueBody(ws: RelaySocket, stream: Stream, body: Uint8Array): boolean {
        if (body.byteLength === 0) return true
        const queue = this.getSocketQueue(ws)
        queue.bodyStreams.push({ stream, body, offset: 0 })
        // If another micro-batch drain is already scheduled on this socket, join
        // its round-robin ring instead of bursting extra synchronous chunks.
        if (queue.timer === null && !queue.draining) {
            this.drainSocketQueue(ws, queue)
        }
        return !stream.initialBodySendFailed
    }

    private drainSocketQueue(ws: RelaySocket, queue: SocketSendQueue): void {
        if (queue.draining) return
        queue.draining = true
        try {
            this.flushControl(ws, queue)
            let sentChunks = 0
            while (queue.bodyStreams.length > 0) {
                const wsBuffered = typeof ws.getBufferedAmount === 'function' ? ws.getBufferedAmount() : 0
                const shouldYield = this.explicitBodyBatchChunks
                    ? sentChunks >= this.bodyBatchChunks
                    : sentChunks >= this.bodyBatchChunks && (queue.bodyStreams.length > 1 || (wsBuffered > 0 && wsBuffered < this.maxWsBufferedBytes && !queue.bodyStreams[0]?.stream.sendingInitialBody))
                if (shouldYield) break
                // Control frames always preempt every body chunk.
                this.flushControl(ws, queue)
                if (ws.readyState !== 1) break
                const index = queue.rrCursor % queue.bodyStreams.length
                const entry = queue.bodyStreams[index]!
                if (entry.stream.done || entry.offset >= entry.body.byteLength) {
                    queue.bodyStreams.splice(index, 1)
                    queue.rrCursor = queue.bodyStreams.length === 0 ? 0 : index % queue.bodyStreams.length
                    continue
                }
                const nextOffset = Math.min(entry.offset + MODEL_RELAY_BODY_CHUNK_BYTES, entry.body.byteLength)
                const chunk = entry.body.subarray(entry.offset, nextOffset)
                if (!this.sendRaw(ws, this.withStreamId(entry.stream.id, chunk))) {
                    queue.bodyStreams.splice(index, 1)
                    queue.rrCursor = queue.bodyStreams.length === 0 ? 0 : index % queue.bodyStreams.length
                    if (entry.stream.sendingInitialBody) {
                        entry.stream.initialBodySendFailed = true
                    } else {
                        this.emit(entry.stream, this.jsonFrame(MODEL_RELAY_FRAME.ERROR, { message: "the machine holding this gateway's key could not be reached just now" }))
                        this.finish(entry.stream, 'error', 'a frame to the holder was dropped', 'holder-frame-dropped')
                        this.closeController(entry.stream)
                        this.dropConnection(ws)
                    }
                    break
                }
                entry.offset = nextOffset
                sentChunks += 1
                if (entry.offset >= entry.body.byteLength) {
                    queue.bodyStreams.splice(index, 1)
                    queue.rrCursor = queue.bodyStreams.length === 0 ? 0 : index % queue.bodyStreams.length
                } else {
                    queue.rrCursor = (index + 1) % queue.bodyStreams.length
                }
            }
            this.flushControl(ws, queue)
            if (queue.bodyStreams.length > 0 && ws.readyState === 1 && queue.timer === null) {
                queue.timer = setTimeout(() => {
                    queue.timer = null
                    this.drainSocketQueue(ws, queue)
                }, 0)
                queue.timer.unref?.()
            }
        } finally {
            queue.draining = false
        }
    }

    private startStreamTimers(stream: Stream, ws: RelaySocket): void {
        stream.keepAlive = setInterval(() => this.emit(stream, this.jsonFrame(MODEL_RELAY_FRAME.KEEP_ALIVE, {})), MODEL_RELAY_KEEP_ALIVE_MS)
        if (!stream.acked && !stream.headReceived) {
            stream.ackTimer = setTimeout(() => {
                if (stream.done || stream.acked || stream.headReceived) return
                const state = this.socketState.get(ws)
                if (ws.readyState !== 1 || state?.supportsProtocolV2 || this.enforceAckTimeout) {
                    this.emit(stream, this.jsonFrame(MODEL_RELAY_FRAME.ERROR, { message: "the machine holding this gateway's key did not acknowledge the call in time" }))
                    this.abortAt(stream, 'error', 'runner ack timeout', 'runner-ack-timeout')
                    this.closeController(stream)
                    return
                }
                // Legacy runner compatibility: probe transport liveness instead of killing slow prefills.
                try {
                    ws.ping()
                } catch {
                    this.emit(stream, this.jsonFrame(MODEL_RELAY_FRAME.ERROR, { message: "the machine holding this gateway's key went away" }))
                    this.abortAt(stream, 'error', 'runner went away', 'holder-went-away')
                    this.closeController(stream)
                }
            }, this.ackTimeoutMs)
            stream.ackTimer.unref?.()
        }
        stream.ttfbTimer = setTimeout(() => {
            if (stream.done || stream.headReceived) return
            this.emit(stream, this.jsonFrame(MODEL_RELAY_FRAME.ERROR, { message: `the gateway did not respond within ${Math.round(this.ttfbTimeoutMs / 1000)} s` }))
            this.abortAt(stream, 'error', `ttfb timeout (${this.ttfbTimeoutMs} ms)`, 'gateway-first-byte-timeout')
            this.closeController(stream)
        }, this.ttfbTimeoutMs)
        stream.ttfbTimer.unref?.()
        stream.cap = setTimeout(() => {
            if (stream.done) return
            this.emit(stream, this.jsonFrame(MODEL_RELAY_FRAME.ERROR, { message: `the call ran past the hub's limit of ${Math.round(this.maxCallMs / 1000)} s` }))
            this.abortAt(stream, 'error', `over the hub's limit of ${this.maxCallMs} ms`, 'hub-time-limit')
            this.closeController(stream)
        }, this.maxCallMs)
    }

    private clearStreamTimers(stream: Stream): void {
        clearInterval(stream.keepAlive)
        clearTimeout(stream.cap)
        clearTimeout(stream.ackTimer)
        clearTimeout(stream.ttfbTimer)
        clearTimeout(stream.dataIdleTimer)
    }

    private sendRaw(ws: RelaySocket, frame: string | Uint8Array): boolean {
        try { return ws.send(frame) !== 0 } catch { return false }
    }

    /**
     * A frame to a runner, and whether Bun took it. The caller decides what a dropped frame means.
     *
     * What Bun 1.3 answers, measured: the bytes it queued — or -1 for a frame of a megabyte or more
     * that it took all the same — and 0 for one it dropped (too much waiting on the socket), for a
     * socket that is gone, and for a message with nothing in it (which nothing here sends).
     */
    private send(ws: RelaySocket, frame: Record<string, unknown> | Uint8Array): boolean {
        if (frame instanceof Uint8Array) return this.sendRaw(ws, frame)
        return this.enqueueControl(ws, JSON.stringify(frame))
    }

    private dropConnection(ws: RelaySocket, code = 4002, reason = 'the hub could not get a frame through'): void {
        if (code === 4002) this.window.dropped += 1
        try { ws.close(code, reason) } catch { /* already closed */ }
    }

    private resetDataIdleTimer(stream: Stream): void {
        clearTimeout(stream.dataIdleTimer)
        if (stream.done) return
        stream.dataIdleTimer = setTimeout(() => {
            if (stream.done) return
            this.emit(stream, this.jsonFrame(MODEL_RELAY_FRAME.ERROR, { message: `the gateway stream stalled for ${Math.round(this.dataIdleTimeoutMs / 1000)} s` }))
            this.abortAt(stream, 'error', `stream idle timeout (${this.dataIdleTimeoutMs} ms)`, 'gateway-stream-idle-timeout')
            this.closeController(stream)
        }, this.dataIdleTimeoutMs)
        stream.dataIdleTimer.unref?.()
    }

    private loadTokens(): void {
        if (!this.tokenFile) return
        try {
            const parsed = JSON.parse(readFileSync(this.tokenFile, 'utf8')) as TokenFile
            if (parsed?.version !== 1 || !Array.isArray(parsed.sessions)) return
            for (const saved of parsed.sessions.slice(0, 5000)) {
                if (typeof saved.id !== 'string' || typeof saved.machine !== 'string' || !Array.isArray(saved.tokens)) continue
                const record: SessionRecord = { machine: saved.machine, tokens: [], lastUsedAt: typeof saved.lastUsedAt === 'number' ? saved.lastUsedAt : this.now() }
                for (const savedToken of saved.tokens.slice(0, TOKENS_PER_SESSION)) {
                    if (typeof savedToken.hash !== 'string' || !/^[0-9a-f]{64}$/.test(savedToken.hash) || !Array.isArray(savedToken.gateways)) continue
                    // The token itself was in the memory of the hub that minted it; its hash is what a call is checked against.
                    const token: SessionToken = {
                        hash: savedToken.hash,
                        gateways: savedToken.gateways.filter((key): key is string => typeof key === 'string'),
                        issuedAt: typeof savedToken.issuedAt === 'number' ? savedToken.issuedAt : this.now(),
                        // Kept across a restart: without it the eviction order fell back to issue time and could
                        // withdraw the token a long-lived dsh process was still calling with (2026-12-22 review).
                        ...(typeof savedToken.lastUsedAt === 'number' && Number.isFinite(savedToken.lastUsedAt) ? { lastUsedAt: savedToken.lastUsedAt } : {}),
                    }
                    record.tokens.push(token)
                    this.byHash.set(token.hash, { sessionId: saved.id, token })
                }
                if (record.tokens.length > 0) this.sessions.set(saved.id, record)
            }
        } catch {
            // No file yet, or one that cannot be read: the hub starts with no session token known.
        }
    }

    /** The token file is out of date: written a moment from now, with whatever else changes by then — unless a write is already waiting. */
    private saveTokens(): void {
        if (!this.tokenFile) return
        this.tokensDirty = true
        if (this.saveTokensTimer) return
        const delay = Math.max(0, this.saveDebounceMs)
        this.saveTokensTimer = setTimeout(() => {
            this.saveTokensTimer = null
            void this.flushTokens()
        }, delay)
        this.saveTokensTimer.unref?.()
    }

    private clearSaveTokensTimer(): void {
        if (!this.saveTokensTimer) return
        clearTimeout(this.saveTokensTimer)
        this.saveTokensTimer = null
    }

    private flushTokens(): Promise<void> {
        this.clearSaveTokensTimer()
        if (!this.tokenFile) return this.tokenWriteChain
        const next = this.tokenWriteChain.then(
            () => this.writeTokensIfDirty(),
            () => this.writeTokensIfDirty()
        )
        this.tokenWriteChain = next.catch(() => {})
        return next
    }

    private async writeTokensIfDirty(): Promise<void> {
        const tokenFile = this.tokenFile
        if (!tokenFile) return
        while (this.tokensDirty) {
            this.tokensDirty = false
            const file: TokenFile = {
                version: 1,
                sessions: [...this.sessions].slice(0, 5000).map(([id, record]) => ({
                    id,
                    machine: record.machine,
                    lastUsedAt: record.lastUsedAt,
                    tokens: record.tokens.map((token) => ({
                        hash: token.hash,
                        gateways: token.gateways,
                        issuedAt: token.issuedAt,
                        ...(token.lastUsedAt !== undefined ? { lastUsedAt: token.lastUsedAt } : {}),
                    })),
                })),
            }
            try {
                await mkdir(dirname(tokenFile), { recursive: true, mode: 0o700 })
                const temporary = `${tokenFile}.tmp`
                await writeFile(temporary, JSON.stringify(file), { mode: 0o600 })
                await rename(temporary, tokenFile)
                this.tokensUsedSinceWrite = false
            } catch (error) {
                this.tokenFileFailures += 1
                const now = this.now()
                if (this.tokenFileWarnedAt !== null && now - this.tokenFileWarnedAt < WARN_EVERY_MS) continue
                this.tokenFileWarnedAt = now
                console.warn(`[MODEL RELAY] could not keep the hashes of session tokens (${this.tokenFileFailures} time(s) since the hub started): ${error instanceof Error ? error.message : String(error)}`)
            }
        }
    }

    private emit(stream: Stream, bytes: Uint8Array): void {
        if (stream.done) return
        const desired = stream.controller.desiredSize
        if (desired !== null && desired <= -this.streamHighWaterMarkBytes) {
            // More than a stream's worth waits unread on the session's side: the session is not taking the answer. The hub gives
            // the call up on the session's account — not the runner's, nor the gateway's — and the runner is told the call is off.
            this.abortAt(stream, 'cancelled', 'caller too slow (backpressure limit exceeded)')
            try { stream.controller.error(new Error('caller too slow (backpressure limit exceeded)')) } catch { /* already closed */ }
            return
        }
        try { stream.controller.enqueue(bytes) } catch { /* the session is gone; its cancel() sent the abort */ }
    }

    private hasActiveStreams(ws: RelaySocket): boolean {
        for (const stream of this.streams.values()) {
            if (stream.ws === ws && !stream.done) return true
        }
        return false
    }

    private startDraining(ws: RelaySocket): void {
        if (this.draining.has(ws)) return
        const timer = setTimeout(() => {
            this.draining.delete(ws)
            try { ws.close(4001, RELAY_REPLACED_CLOSE_REASON) } catch { /* closing */ }
        }, this.drainTimeoutMs)
        timer.unref?.()
        this.draining.set(ws, timer)
        this.log(`draining replaced relay socket of machine ${ws.data.machineId}`)
    }

    private closeIfDrained(ws: RelaySocket): void {
        const timer = this.draining.get(ws)
        if (!timer || this.hasActiveStreams(ws)) return
        clearTimeout(timer)
        this.draining.delete(ws)
        try { ws.close(4001, RELAY_REPLACED_CLOSE_REASON) } catch { /* closing */ }
    }

    /** The row of a call that is over: how it ended, why (the hub's sentence and, for the settings page, a code), what the gateway answered, how much, how long. */
    private finish(stream: Stream, end: End, reason?: string, reasonCode: ModelCallReasonCode | null = null): void {
        if (stream.done) return
        stream.done = true
        this.streams.delete(stream.id)
        this.dropStreamBody(stream.ws, stream.id)
        this.clearStreamTimers(stream)
        this.audit.add({
            at: this.now(),
            sessionId: stream.sessionId,
            caller: stream.caller,
            provider: stream.ws.data.machineId,
            gateway: stream.gateway.id,
            model: stream.model,
            end,
            reason: reason ?? null,
            reasonCode: end === 'cancelled' && reasonCode === null ? 'cancelled' : reasonCode,
            status: stream.status,
            bytesIn: stream.bytesIn,
            bytesOut: stream.bytesOut,
            ms: this.now() - stream.startedAt,
            ...(stream.reqEncoding ? { reqEncoding: stream.reqEncoding } : {}),
            ...(stream.wireBytesIn !== undefined ? { wireBytesIn: stream.wireBytesIn } : {}),
            ...(stream.downCompressed ? { downCompressed: true } : {}),
        })
        this.window.calls += 1
        if (end === 'error') {
            this.window.error += 1
            const code = reasonCode ?? 'runner-error'
            this.window.byReason.set(code, (this.window.byReason.get(code) ?? 0) + 1)
            // Counted where it is seen — the row says error, 404, as it happened — but not among the failures an alert is made of:
            // Claude Code asks `count_tokens` many times a turn, a gateway that has no such interface answers 404, and Claude Code counts by itself.
            if (stream.optional && stream.status === 404) this.window.optionalMisses += 1
            else this.failures.push({ at: this.now(), code })
        } else if (end === 'ok') this.window.ok += 1
        // A replaced socket that has answered everything on it is let go of now.
        this.closeIfDrained(stream.ws)
    }

    private closeController(stream: Stream): void {
        try { stream.controller.close() } catch { /* the session is gone */ }
    }

    /** The holder says the gateway is done. A gateway that answered 4xx or 5xx did answer: the session got it as it came, and the record says it was no success. */
    private closeWell(stream: Stream): void {
        const status = stream.status
        this.emit(stream, this.jsonFrame(MODEL_RELAY_FRAME.END, {}))
        if (status !== null && status >= 400) this.finish(stream, 'error', `the gateway answered ${status}`, `gateway-${status}`)
        else this.finish(stream, 'ok')
        this.closeController(stream)
    }

    /** Stop the call, and tell the runner why so that its own record tells the same story. The reason is said to the caller before this. */
    private abortAt(stream: Stream, end: End, reason?: string, reasonCode: ModelCallReasonCode | null = null): void {
        if (stream.done) return
        if (!this.send(stream.ws, { t: 'abort', id: stream.id, reason: end === 'cancelled' ? 'cancelled by the session' : (reason ?? 'cut by the hub') })) this.dropConnection(stream.ws)
        this.finish(stream, end, reason, reasonCode)
    }

    private withStreamId(id: number, bytes: Uint8Array): Uint8Array {
        const out = new Uint8Array(4 + bytes.byteLength)
        new DataView(out.buffer).setUint32(0, id)
        out.set(bytes, 4)
        return out
    }

    private jsonFrame(type: number, value: unknown): Uint8Array {
        const payload = utf8.encode(JSON.stringify(value))
        return this.dataFrame(type, payload)
    }

    private dataFrame(type: number, payload: Uint8Array): Uint8Array {
        const out = new Uint8Array(5 + payload.byteLength)
        out[0] = type
        new DataView(out.buffer).setUint32(1, payload.byteLength)
        out.set(payload, 5)
        return out
    }
}
