import { dshRouteAddress,
    MODEL_RELAY_CAP_DOWN_ZSTD,
    MODEL_RELAY_CAP_REQ_ZSTD,
    MODEL_RELAY_DATA_IDLE_TIMEOUT_MS,
    MODEL_RELAY_DOWN_COALESCE_MAX_BYTES,
    MODEL_RELAY_DOWN_COALESCE_MS,
    MODEL_RELAY_DOWN_ZSTD_MIN_BYTES,
    MODEL_RELAY_MAX_BODY_BYTES,
    MODEL_RELAY_PING_MS,
    MODEL_RELAY_RUNNER_PATH,
    MODEL_RELAY_TTFB_TIMEOUT_MS,
    MODEL_RELAY_WS_ZSTD_BIT,
    type DshProtocol,
} from '@berry/protocol/modelCatalog'
import {
    MACHINE_RECONNECT_BASE_MS,
    RECONNECT_CEILING_MS,
    RECONNECT_RANDOMIZATION_FACTOR,
} from '@/api/socketReconnect'
import { getActiveHubBaseUrl } from '@/api/hubEntryManager'
import { configuration } from '@/configuration'
import { logger } from '@/ui/logger'
import { hasZstdSupport, safeZstdDecompressRelay, zstdCompressRelay } from '@/agentModelConfig/relayFrames'
import { upstreamAuth, type IncomingAuthStyle } from '@/agentModelConfig/sessionProxy'
import { MachineKeyStore, keyFor, type HeldAgent, type HeldKey } from './machineKeys'

export const RELAY_REPLACED_CLOSE_CODE = 4001
export const RELAY_REPLACED_MIN_DELAY_MS = 10_000
export const RELAY_STABLE_CONNECTION_MS = 5_000
export const RELAY_WS_HIGH_WATER_MARK_BYTES = 2 * 1024 * 1024
export const RELAY_MAX_CONCURRENT_CALLS = 64

/**
 * Calls between runners — the side that holds the keys.
 *
 * This runner answers, for sessions elsewhere, calls to the gateways its own
 * machine holds keys for:
 *   · the keys are this machine's own (see `MachineKeyStore`): in memory only,
 *     nothing is written anywhere;
 *   · one long-lived socket to the hub; over it, only calls that carry the
 *     hash of a token the hub registered for a live session, and only for
 *     gateways this machine really holds a key for (address + protocol +
 *     whether it is Claude Code's or dsh's);
 *   · each call is made to the gateway from here, with the key put where the
 *     caller's protocol keeps it — the same placement the session proxy uses —
 *     so that nothing and nobody else stands between this runner and the
 *     gateway, and a cancel reaches the gateway at once; the hub is told at
 *     once that the call was taken (`ack`), and a gateway that answers nothing
 *     for three minutes, or stops answering for five, is given up on — by this
 *     file's own waits, not by the runtime's;
 *   · a call is aborted at once when the hub says so; one audit line per call
 *     in this runner's log — never a key or a token;
 *   · the socket does not take its being open for granted: it follows the
 *     runner's own socket to the hub (opened again when that comes back or the
 *     runner is on another hub entry), and is opened again when a hub that
 *     sends its ping goes silent. A hub of an earlier build, which has no such
 *     socket, is told from `/health` where that can be had, and is not tried
 *     every few seconds; a hub restarting for a few seconds is not mistaken
 *     for one;
 *   · when the hub closes the socket because a newer connection of this same
 *     runner took its place, that is not the hub being gone: this runner
 *     stops for good if a newer runner process on this host is the one, and
 *     otherwise waits ten seconds and more before trying again — never the
 *     half second a hub that is merely restarting is tried again after.
 */

type AuthStyle = IncomingAuthStyle
/** A gateway as the hub names it in its frames. */
interface RelayGateway { id: string; agent: HeldAgent; protocol: DshProtocol; gatewayBase: string }
/** What the runner says of an error it reports, as the hub keeps it in its record of calls. */
type ErrorCode = 'runner-not-admitted' | 'runner-no-key' | 'gateway-unreachable' | 'gateway-unreachable-timeout' | 'gateway-unreachable-tls'
interface OpenFrame {
    t: 'open'
    id: number
    session: string
    tokenHash: string
    source: RelayGateway
    method: string
    path: string
    headers: Record<string, string>
    bodyBytes: number
    authStyle: AuthStyle
    bodyEncoding?: 'zstd'
    rawBodyBytes?: number
    model?: string
    acceptDownZstd?: boolean
}
/**
 * What the hub says to this runner. What the runner says back, in this protocol's own frames: `ack` for a call it took,
 * `pong` for the hub's ping, and `gone` — on a socket that has just opened — for the calls that were on a relay socket of
 * this runner's that is no more (it was opened again, or it died); the hub ends those at once.
 */
type InFrame =
    | OpenFrame
    | { t: 'register'; session: string; tokenHash: string; sources: RelayGateway[] }
    | { t: 'revoke'; session: string; tokenHash?: string }
    | { t: 'abort'; id: number; reason?: string }
    | { t: 'ping'; ts?: number }
    | { t: 'pong'; ts?: number }
/** What one token's session may ask of this machine: the gateways it holds a key for, by id. */
interface Admitted {
    sessionId: string
    gateways: Map<string, RelayGateway>
    /** Calls under way for it. */
    busy: number
}

/** One line in this runner's log: who asked, for which gateway and model, how it ended, how much, how long — never a key or a token. */
function audit(fields: Record<string, unknown>): void {
    logger.info(`[model-relay] ${JSON.stringify(fields)}`)
}

/** Response headers that described the transport in between or the gateway's own encoding, which the fetch here has undone. */
const NOT_FORWARDED_RESPONSE_HEADERS: ReadonlySet<string> = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'te', 'trailer', 'content-length', 'content-encoding'])

/**
 * Bun's `fetch` keeps an idle timer on the socket of a request: when nothing has moved on it for five minutes — counted
 * in whole minutes, so 241 to 300 s after the last byte (Bun 1.3.14, measured) — the request fails with a timeout.
 * That is another wait on a gateway that has gone quiet: it comes before this file's own, or level with it, and says
 * the gateway could not be reached. It is switched off for this one request, so that the two waits a call has are the
 * ones below: the answer's first byte, and its silences. A `fetch` that does not know the option ignores it.
 */
const withoutTheRuntimeIdleTimer: { timeout?: false } = { timeout: false }

const withStreamId = (id: number, bytes: Uint8Array): Uint8Array => {
    const out = new Uint8Array(4 + bytes.byteLength)
    new DataView(out.buffer).setUint32(0, id)
    out.set(bytes, 4)
    return out
}
/**
 * How the gateway could not be reached, from what the fetch threw: it timed out, its certificate
 * was not taken, or nothing answered. A key never reaches here: only the error.
 */
function reachFailure(error: unknown): Extract<ErrorCode, 'gateway-unreachable' | 'gateway-unreachable-timeout' | 'gateway-unreachable-tls'> {
    const text = `${String((error as { name?: unknown })?.name ?? '')} ${String((error as { message?: unknown })?.message ?? '')} ${String((error as { code?: unknown })?.code ?? '')}`
    if (/timeout|timed out|ETIMEDOUT|ECONNABORTED/i.test(text)) return 'gateway-unreachable-timeout'
    if (/certificate|\bSSL\b|\bTLS\b|ERR_TLS|self[- ]signed|CERT_|UNABLE_TO_VERIFY|EPROTO/i.test(text)) return 'gateway-unreachable-tls'
    return 'gateway-unreachable'
}

/** What the hub's `/health` says of the relay socket: `null` when it says nothing usable. */
async function hubHasRelay(healthFetch: NonNullable<RunnerRelayDeps['healthFetch']>, hubEntry: string): Promise<boolean | null> {
    try {
        const response = await healthFetch(`${hubEntry.replace(/\/+$/, '')}/health`, AbortSignal.timeout(HEALTH_TIMEOUT_MS))
        if (!response.ok) return null
        const body = await response.json() as { capabilities?: { modelRelay?: unknown } } | null
        return typeof body?.capabilities?.modelRelay === 'boolean' ? body.capabilities.modelRelay : null
    } catch {
        return null
    }
}

const concat = (parts: Uint8Array[]): Uint8Array => {
    const total = parts.reduce((sum, part) => sum + part.byteLength, 0)
    const out = new Uint8Array(total)
    let offset = 0
    for (const part of parts) {
        out.set(part, offset)
        offset += part.byteLength
    }
    return out
}
/** Two spellings of one hub entry: with or without the slash at its end. */
const sameEntry = (a: string, b: string): boolean => a.replace(/\/+$/, '') === b.replace(/\/+$/, '')
/** Three of the hub's ping intervals without any frame from it: the socket only looks open (the machine slept, the network changed). Twice the time the hub itself waits for a word from this runner. */
const SILENCE_MS = 3 * MODEL_RELAY_PING_MS
/** An upgrade the hub answered otherwise than with 101 comes to the runner as this close code. */
const NOT_AN_UPGRADE = 1002
/** Refused this many times in a row, and for this long: a hub that is restarting answers so for a few seconds — only when it goes on like this do the retries become minutes apart. */
const REFUSED_BEFORE_SLOW = 3
const REFUSED_SPAN_MS = 10_000
const SLOW_RETRY_MS = 60_000
const SLOW_RETRY_MAX_MS = 15 * 60_000
/** `/health` said the hub has no relay socket: looked at again after this, and nothing tried until then. */
const NO_RELAY_RELOOK_MS = 2 * 60_000
const HEALTH_TIMEOUT_MS = 3_000
/** The hub said something within the last two of its ping intervals: it is there, and only the runner's own socket was gone. */
const LIVE_WITHIN_MS = 2 * MODEL_RELAY_PING_MS
/** How long a reopen waits for the calls under way on a relay socket the hub still talks on, and how often it looks. */
const REOPEN_WAIT_EVERY_MS = 1_000
const REOPEN_WAIT_MAX_MS = 2 * 60_000
/** What is said of a hub that will not take the relay socket: that it is most likely restarting, once for an entry; that it may be of a build from before calls between runners, once refused for a minute and a half, and then once an hour. */
const REFUSALS_FULL_AFTER_MS = 60_000
const REFUSALS_FULL_REPEAT_MS = 60 * 60_000
/** The retries of an ordinary close: half a second, then twice that, up to five seconds. A hub that restarts is back within seconds, and is tried again within seconds. */
const RETRY_BASE_MS = 500
const RETRY_MAX_MS = 5_000
/**
 * The first waits after the hub closed the socket because a newer connection of this runner took its place. A runner that
 * has just started is in a handover, most likely: the runner it replaces goes out within seconds, and when it does the
 * machine must not be left without a relay socket for long — so the first few tries are seconds apart. Two runners that
 * stay on one machine for good (a stray one beside the one the launcher owns) are past these in seven seconds, and
 * then wait the long, jittered wait as before.
 */
const REPLACED_EARLY_WAITS_MS: readonly number[] = [1_000, 2_000, 4_000]

/** Where a runner keeps its relay socket on a hub entry: after whatever path prefix the entry has, like the runner's own socket. */
export const relaySocketUrlFor = (hubEntry: string, machineId: string): string => {
    const url = new URL(`${hubEntry.replace(/\/+$/, '')}${MODEL_RELAY_RUNNER_PATH}`)
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    url.searchParams.set('machineId', machineId)
    return url.toString()
}

export interface RunnerRelayDeps {
    machineId: string
    keys?: MachineKeyStore
    /**
     * The hub entry the runner's own socket is on just now. Absent, the entry the process-wide
     * `HubEntryManager` holds active — the manager is the one that knows which entry is in use.
     */
    hubEntry?: () => string
    /** The fetch the gateway is asked with. */
    fetch?: typeof globalThis.fetch
    /** How the socket to the hub is opened (a WebSocket client by default). */
    socketFactory?: (url: string, headers: Record<string, string>) => WebSocket
    /**
     * Asks for the hub's `/health`. Given, the hub is looked at before the first try of the socket and
     * after each refused one: one that says it has no relay socket is not tried. Absent, or of no use
     * (nothing there, no answer), the socket is tried as always.
     */
    healthFetch?: (url: string, signal: AbortSignal) => Promise<Response>
    /**
     * How long a hub that sends its ping may go without any frame before the socket is opened again.
     * (`pongTimeoutMs` says the same thing under the name it had where the runner's own word was waited
     * for; `silenceMs` wins when both are given.)
     */
    silenceMs?: number
    /** Returns true when a newer runner process on this host has superseded this one (used on close code 4001). */
    isSuperseded?: () => boolean
    /** How long a connection must remain open before the ladder of retries starts over. Default 5s: a socket that opens and drops at once proves nothing. */
    stableResetMs?: number
    /** Random source in [0, 1) for the jitter of the wait after a 4001 (injectable for deterministic tests). */
    random?: () => number
    /** How often the hub says its ping: the watch for the hub's silence looks at least twice in that time. */
    pingMs?: number
    /** How long a hub that has said its ping may go without any frame before the socket is opened again — `silenceMs`, under its other name. */
    pongTimeoutMs?: number
    /** Upstream TTFB timeout in ms (default 180s). */
    ttfbTimeoutMs?: number
    /** Upstream stream idle timeout between chunks in ms (default MODEL_RELAY_DATA_IDLE_TIMEOUT_MS). */
    dataIdleTimeoutMs?: number
    /** Maximum accepted request body size in bytes (default MODEL_RELAY_MAX_BODY_BYTES). */
    maxBodyBytes?: number
    /** Maximum concurrent in-flight + buffering relay calls on this runner (default RELAY_MAX_CONCURRENT_CALLS). */
    maxConcurrentCalls?: number
    /** Pause reading from upstream while ws.bufferedAmount exceeds this threshold (default 2 MiB). */
    wsHighWaterMarkBytes?: number
    /** Downstream short-window coalescing delay after the first chunk (default 20 ms; 0 flushes immediately). */
    downCoalesceMs?: number
    /** Downstream coalescing byte threshold before flushing early (default 4 KiB). */
    downCoalesceMaxBytes?: number
    /** Minimum coalesced downstream payload bytes before attempting level-1 zstd compression (default 1 KiB). */
    downZstdMinBytes?: number
    /** Clock in ms for what the relay times on the hub's side (injectable for watchdog tests; `Date.now` absent). */
    now?: () => number
    /**
     * Said when the calls this runner is answering drain to none — the quiet window a
     * deferred version handoff on the runner waits for. Only the transition is said
     * (some under way → none), never a steady state, and only for the part an event
     * can see: what the socket still has buffered to send is not waited for here; the
     * one who waits looks at `hasPendingCalls` for that.
     */
    onIdle?: () => void
}

export interface RunnerRelay {
    /** A planned upgrade must not abort an accepted call, including partially received bodies. */
    hasPendingCalls: () => boolean
    stop: () => Promise<void>
    connected: () => boolean
    /**
     * The runner's own socket to the hub did this just now, on `entry`. The relay socket follows it:
     * it is opened again on an entry it was not opened for, and when the runner's own socket is back
     * after having been gone while the relay socket had been open all along — that one only looks open.
     */
    hubSocket: (event: 'connected' | 'disconnected', entry: string) => void
    /**
     * The runner is on another hub entry (the hub entry manager switched): the relay socket is
     * opened again there, at once — the calls under way on the old one end with it.
     */
    reconnect: () => void
}

export function computeRelayReconnectDelay(
    attempt: number,
    options: { replaced: boolean; random?: () => number }
): number {
    const draw = Math.min(Math.max((options.random ?? Math.random)(), 0), 1)
    if (options.replaced) {
        const target = Math.min(RECONNECT_CEILING_MS, RELAY_REPLACED_MIN_DELAY_MS * 2 ** Math.min(attempt, 4))
        const minDelay = Math.max(RELAY_REPLACED_MIN_DELAY_MS, Math.round(target * (1 - RECONNECT_RANDOMIZATION_FACTOR)))
        const maxDelay = Math.min(RECONNECT_CEILING_MS, Math.round(target * (1 + RECONNECT_RANDOMIZATION_FACTOR)))
        return minDelay + Math.round(draw * (maxDelay - minDelay))
    }
    const raw = Math.min(RECONNECT_CEILING_MS, MACHINE_RECONNECT_BASE_MS * 2 ** Math.min(attempt, 16))
    const factor = 1 + (draw * 2 - 1) * RECONNECT_RANDOMIZATION_FACTOR
    return Math.min(RECONNECT_CEILING_MS, Math.max(0, Math.round(raw * factor)))
}

export function startRunnerRelay(deps: RunnerRelayDeps): RunnerRelay {
    const MACHINE = deps.machineId
    const keys = deps.keys ?? new MachineKeyStore()
    const hubEntry = deps.hubEntry ?? ((): string => getActiveHubBaseUrl())
    const fetchImpl = deps.fetch ?? globalThis.fetch
    const stableResetMs = deps.stableResetMs ?? RELAY_STABLE_CONNECTION_MS
    const random = deps.random ?? Math.random
    /** The clock, looked up each time it is asked: a test may move it (`now`) or mock `Date.now`. */
    const clock = (): number => deps.now?.() ?? Date.now()
    const pingMs = deps.pingMs ?? MODEL_RELAY_PING_MS
    const silenceMs = deps.silenceMs ?? deps.pongTimeoutMs ?? SILENCE_MS
    const ttfbTimeoutMs = deps.ttfbTimeoutMs ?? MODEL_RELAY_TTFB_TIMEOUT_MS
    const dataIdleTimeoutMs = deps.dataIdleTimeoutMs ?? MODEL_RELAY_DATA_IDLE_TIMEOUT_MS
    const maxBodyBytes = deps.maxBodyBytes ?? MODEL_RELAY_MAX_BODY_BYTES
    const maxConcurrentCalls = deps.maxConcurrentCalls ?? RELAY_MAX_CONCURRENT_CALLS
    const wsHighWaterMarkBytes = deps.wsHighWaterMarkBytes ?? RELAY_WS_HIGH_WATER_MARK_BYTES
    const downCoalesceMs = deps.downCoalesceMs !== undefined ? Math.max(0, deps.downCoalesceMs) : MODEL_RELAY_DOWN_COALESCE_MS
    const downCoalesceMaxBytes = deps.downCoalesceMaxBytes !== undefined ? Math.max(1, deps.downCoalesceMaxBytes) : MODEL_RELAY_DOWN_COALESCE_MAX_BYTES
    const downZstdMinBytes = deps.downZstdMinBytes !== undefined ? Math.max(1, deps.downZstdMinBytes) : MODEL_RELAY_DOWN_ZSTD_MIN_BYTES
    /** The watch for the hub's silence looks this often: no rarer than twice a ping interval or once in five seconds, no oftener than every fifty milliseconds. */
    const watchEveryMs = Math.min(5_000, Math.max(50, Math.floor(silenceMs / 3)), Math.max(50, Math.floor(pingMs / 2)))
    const admitted = new Map<string, Admitted>()
    const bodies = new Map<number, {
        frame: OpenFrame
        parts: Uint8Array[]
        got: number
        ready: boolean
        entry?: Admitted
        source?: RelayGateway
        key?: HeldKey
    }>()
    const pendingZeroBody = new Set<number>()
    const inFlight = new Map<number, AbortController & { why?: string }>()
    /** Tokens whose registration is under way; a call that arrives meanwhile waits for it. */
    const admitting = new Map<string, Promise<void>>()
    /** Stream ids the hub cancelled before the call was under way (while its token was still being registered, or its body was still coming). */
    const cancelledEarly = new Set<number>()
    /** Stream ids whose call waits for its token's registration: their `open` is handled, and nothing more is done with them until it is read. */
    const waiting = new Set<number>()
    /**
     * Stream ids of the calls that were on a relay socket of this runner's that is no more — it was opened again, or it died — and so
     * were cut here. The next socket that opens tells the hub they are gone (`gone`): the hub ends them at once instead of waiting for
     * the old socket's closing, which may never come, or for its drain.
     */
    let gone: number[] = []
    const cutOnSocket = (why: string): void => {
        for (const id of inFlight.keys()) gone.push(id)
        for (const id of bodies.keys()) gone.push(id)
        for (const id of waiting) gone.push(id)
        gone = [...new Set(gone)]
        for (const ac of inFlight.values()) {
            ac.why = why
            ac.abort()
        }
    }
    /** The record of a call the hub cancelled before it began: the gateway was not asked. */
    const noteCancelledEarly = (frame: OpenFrame, gatewayId: string): void => {
        audit({ event: 'call', session: frame.session, gateway: gatewayId, model: null, status: 0, end: 'cancelled', reason: 'cancelled by the session', reasonCode: 'cancelled', bytesIn: frame.bodyBytes ?? 0, bytesOut: 0, ms: 0 })
    }
    let ws: WebSocket | null = null
    let stopped = false
    /** Steps up the ladder of retries; starts over when a connection has proved itself (`stableResetMs`), when the hub's `/health` says it has the relay socket, and when the socket is opened again on purpose. */
    let attempt = 0
    let reconnect: ReturnType<typeof setTimeout> | null = null
    /** Set when a connection opens, for `stableResetMs`: fires only while that connection is still the runner's. */
    let stableTimer: ReturnType<typeof setTimeout> | null = null
    /** The hub's /health is being asked before a try: a try is as good as under way, and no second one is started beside it. */
    let looking = false
    /** Which try is this one: a look at `/health` answers only the try that asked, not one set aside for another meanwhile. */
    let tries = 0
    /** How many times, since this process started, the hub closed its socket because a newer connection of this runner took its place. Never reset: the first few are a handover's, the rest are two runners that do not give way. */
    let replacements = 0
    /** Refused upgrades in a row, since when, and how many of the slow retries were made; a socket that opens, or a hub whose /health names the relay socket, ends the streak. */
    let refused = 0
    let refusedSince: number | null = null
    let slowTries = 0
    /** Per hub entry: when each of the two lines about a hub that will not take the relay socket was last said. */
    const refusalsSaid = new Map<string, { restarting: number | null; before: number | null }>()
    /** The hub took the socket, or the runner moved to another hub: what was refused is no longer being refused. The ladder of retries is not the streak's (see `stableResetMs`). */
    const endRefusalStreak = (): void => {
        refused = 0
        refusedSince = null
        slowTries = 0
    }
    const endRefusals = (): void => {
        endRefusalStreak()
        attempt = 0 // the ladder of retries starts over
    }
    /** A reopen the runner's own socket asked for, waited for while calls are under way on a socket the hub still talks on. */
    let reopenWanted: ReturnType<typeof setTimeout> | null = null
    let reopenWantedAt = 0
    /** Whether the hub said anything on the relay socket in the last two of its ping intervals: then it is there, and only the runner's own socket was gone. */
    const hubTalksLately = (): boolean => clock() - heardFromHubAt <= LIVE_WITHIN_MS
    /** Whether anything of the hub's is under way on the relay socket: a call streaming, one whose body is still coming, or a registration being read. */
    const busy = (): boolean => inFlight.size > 0 || bodies.size > 0 || admitting.size > 0
    /**
     * The quiet-window word for the runner's deferred version handoff: whether anything
     * of the hub's is under way here at all — the same things `hasPendingCalls` counts,
     * minus what the socket still has buffered to send, which no event can see. The
     * word is said only on the change from some to none.
     */
    const pendingCallsUnderWay = (): boolean => busy() || pendingZeroBody.size > 0
    let pendingCallsSeen = false
    const maybeBecameIdle = (): void => {
        const underWay = pendingCallsUnderWay()
        if (pendingCallsSeen && !underWay) deps.onIdle?.()
        pendingCallsSeen = underWay
    }
    /** Whether `/health` is looked at before the next try. */
    let lookAtHealth = deps.healthFetch !== undefined
    /** The hub entry the current socket was opened for. */
    let openedFor = ''
    /** Counts the runner's own socket's disconnects; a relay socket opened before the last one may only look open. */
    let hubDownCount = 0
    let openedAfterDowns = 0
    let heardFromHubAt = 0
    /** This connection has heard the hub's ping: from then on it is held silent when nothing comes. A hub of an earlier build never sends it and is not held silent — on every connection anew, since the hub may have been rolled back in between. */
    let pingsSeen = false
    const heard = (): void => { heardFromHubAt = clock() }
    const send = (payload: string | Uint8Array): void => {
        if (ws && ws.readyState === 1) ws.send(payload)
    }
    const token = configuration.cliApiToken
    if (!token) throw new Error('The relay socket needs the hub\'s token (CLI_API_TOKEN)')

    /** Note which of the token's gateways this machine holds a key for. */
    async function admit(frame: Extract<InFrame, { t: 'register' }>): Promise<void> {
        const held = await keys.held()
        const gateways = new Map<string, RelayGateway>()
        const refused: string[] = []
        for (const source of frame.sources.slice(0, 64)) {
            if (keyFor(held, source.agent, source.protocol, source.gatewayBase)) gateways.set(source.id, source)
            else refused.push(source.id)
        }
        const existing = admitted.get(frame.tokenHash)
        if (existing) existing.gateways = gateways
        else admitted.set(frame.tokenHash, { sessionId: frame.session, gateways, busy: 0 })
        audit({ event: 'session-admitted', session: frame.session, gateways: [...gateways.keys()], refused })
    }

    /** Pause reading the gateway's answer while too much of it is waiting to go to the hub: the socket would else be given more than it can take. */
    async function waitForWsDrain(socket: WebSocket | null, signal: AbortSignal): Promise<void> {
        while (
            socket
            && ws === socket
            && socket.readyState === 1
            && !signal.aborted
            && typeof socket.bufferedAmount === 'number'
            && socket.bufferedAmount > wsHighWaterMarkBytes
        ) {
            await new Promise<void>((resolve) => setTimeout(resolve, 10))
        }
    }

    async function serve(frame: OpenFrame, entry: Admitted, source: RelayGateway, key: HeldKey, body: Uint8Array): Promise<void> {
        const startedAt = Date.now()
        entry.busy += 1
        // `why` says who cut the call, so that the record tells the same story as the hub's.
        const ac = new AbortController() as AbortController & { why?: string }
        inFlight.set(frame.id, ac)
        maybeBecameIdle()
        let bytesIn = body.byteLength
        let bytesOut = 0
        let status = 0
        let end: 'ok' | 'cancelled' | 'error' = 'error'
        let reason: string | null = null
        let model: string | null = null
        let ttfbTimer: ReturnType<typeof setTimeout> | null = null
        let idleTimer: ReturnType<typeof setTimeout> | null = null
        let flushTimer: ReturnType<typeof setTimeout> | null = null
        let pendingParts: Uint8Array[] = []
        let pendingBytes = 0
        const activeSocket = ws
        const clearFlushTimer = (): void => {
            if (flushTimer !== null) {
                clearTimeout(flushTimer)
                flushTimer = null
            }
        }
        const sendDownstreamPayload = (payload: Uint8Array): void => {
            if (payload.byteLength === 0 || ac.signal.aborted) return
            if (frame.acceptDownZstd === true && payload.byteLength >= downZstdMinBytes) {
                const compressed = zstdCompressRelay(payload, 1)
                if (compressed && compressed.byteLength < payload.byteLength) {
                    send(withStreamId((frame.id | MODEL_RELAY_WS_ZSTD_BIT) >>> 0, compressed))
                    return
                }
            }
            send(withStreamId(frame.id, payload))
        }
        const flushPending = (): void => {
            clearFlushTimer()
            if (pendingParts.length === 0) return
            const merged = pendingParts.length === 1 ? pendingParts[0]! : concat(pendingParts)
            pendingParts = []
            pendingBytes = 0
            sendDownstreamPayload(merged)
        }
        try {
            let requestBody: Uint8Array = body
            if (frame.bodyEncoding === 'zstd') {
                try {
                    requestBody = safeZstdDecompressRelay(body, maxBodyBytes)
                    bytesIn = requestBody.byteLength
                } catch (error) {
                    reason = String((error as Error)?.message ?? error)
                    send(JSON.stringify({ t: 'error', id: frame.id, message: `invalid or oversized compressed request body: ${reason}` }))
                    return
                }
            }
            if (typeof frame.model === 'string' && frame.model.length > 0) {
                model = frame.model
            } else {
                try {
                    const parsed = JSON.parse(new TextDecoder().decode(requestBody)) as { model?: unknown }
                    if (typeof parsed.model === 'string') model = parsed.model
                } catch { /* a body that is not JSON names no model */ }
                if (!model && source.protocol === 'google-generative-ai') model = /\/models\/([^:]+):/.exec(frame.path)?.[1] ?? null
            }
            // The key goes where the caller's protocol keeps it, in place of the token the caller sent.
            // Key was already resolved and ACK was sent on `open` receipt before reading the body.
            const auth = upstreamAuth(frame.authStyle, key.value)
            const upstreamHeaders: Record<string, string> = {}
            for (const [headerName, headerValue] of Object.entries(frame.headers)) {
                if (!headerName.toLowerCase().startsWith('x-berry-relay-')) {
                    upstreamHeaders[headerName] = headerValue
                }
            }
            upstreamHeaders[auth.authHeaderName] = auth.authHeaderValue
            ttfbTimer = setTimeout(() => {
                ac.why = `upstream ttfb timeout (${ttfbTimeoutMs} ms)`
                send(JSON.stringify({ t: 'error', id: frame.id, message: `the gateway did not respond within ${Math.round(ttfbTimeoutMs / 1000)} s`, code: 'gateway-first-byte-timeout' }))
                ac.abort()
            }, ttfbTimeoutMs)
            ttfbTimer.unref?.()
            // At the address the protocol asks for: an Anthropic-compatible gateway written `…/v1`, without that end (the frame's path brings `/v1`).
            const upstream = await fetchImpl(`${source.agent === 'dsh' ? dshRouteAddress(source.gatewayBase, source.protocol) : source.gatewayBase}${frame.path}`, {
                ...withoutTheRuntimeIdleTimer,
                method: frame.method,
                headers: upstreamHeaders,
                body: requestBody.byteLength ? new Uint8Array(requestBody.buffer as ArrayBuffer, requestBody.byteOffset, requestBody.byteLength) : undefined,
                signal: ac.signal,
                redirect: 'manual',
            })
            if (ttfbTimer) {
                clearTimeout(ttfbTimer)
                ttfbTimer = null
            }
            status = upstream.status
            const headers: Record<string, string> = {}
            upstream.headers.forEach((value, name) => {
                if (!NOT_FORWARDED_RESPONSE_HEADERS.has(name.toLowerCase())) headers[name.toLowerCase()] = value
            })
            send(JSON.stringify({ t: 'head', id: frame.id, status, headers }))
            if (upstream.body) {
                const reader = upstream.body.getReader()
                let firstChunk = true
                for (;;) {
                    idleTimer = setTimeout(() => {
                        ac.why = `upstream stream idle timeout (${dataIdleTimeoutMs} ms)`
                        clearFlushTimer()
                        pendingParts = []
                        pendingBytes = 0
                        send(JSON.stringify({ t: 'error', id: frame.id, message: `the gateway stream stalled for ${Math.round(dataIdleTimeoutMs / 1000)} s`, code: 'gateway-stream-idle-timeout' }))
                        ac.abort()
                    }, dataIdleTimeoutMs)
                    idleTimer.unref?.()
                    let readResult: Awaited<ReturnType<typeof reader.read>>
                    try {
                        readResult = await reader.read()
                    } finally {
                        if (idleTimer) {
                            clearTimeout(idleTimer)
                            idleTimer = null
                        }
                    }
                    const { done, value } = readResult
                    if (done) {
                        if (pendingParts.length > 0) {
                            await waitForWsDrain(activeSocket, ac.signal)
                            if (!ac.signal.aborted) flushPending()
                        }
                        break
                    }
                    if (!value || value.byteLength === 0) continue
                    bytesOut += value.byteLength
                    // First chunk flushes with zero delay (TTFT +0ms); subsequent chunks coalesce within
                    // the short window (default 20 ms / 4 KiB) before optional level-1 zstd compression.
                    if (firstChunk || downCoalesceMs === 0) {
                        firstChunk = false
                        await waitForWsDrain(activeSocket, ac.signal)
                        if (ac.signal.aborted) break
                        sendDownstreamPayload(value)
                        continue
                    }
                    pendingParts.push(value)
                    pendingBytes += value.byteLength
                    if (pendingBytes >= downCoalesceMaxBytes) {
                        clearFlushTimer()
                        await waitForWsDrain(activeSocket, ac.signal)
                        if (ac.signal.aborted) break
                        flushPending()
                    } else if (flushTimer === null) {
                        flushTimer = setTimeout(() => {
                            flushTimer = null
                            flushPending()
                        }, downCoalesceMs)
                        flushTimer.unref?.()
                    }
                }
            }
            if (ac.signal.aborted) {
                // Cut while the answer was coming — by the session, the hub, or one of the waits above: said as the catch below says it.
                reason = ac.why ?? 'cancelled by the session'
                end = reason === 'cancelled by the session' ? 'cancelled' : 'error'
            } else {
                end = 'ok'
                send(JSON.stringify({ t: 'end', id: frame.id }))
            }
        } catch (error) {
            if (ac.signal.aborted) {
                reason = ac.why ?? 'cancelled by the session'
                end = reason === 'cancelled by the session' ? 'cancelled' : 'error'
            } else {
                reason = String((error as Error)?.message ?? error)
                send(JSON.stringify({ t: 'error', id: frame.id, message: `the machine holding this gateway's key could not reach it: ${reason}`, code: reachFailure(error) }))
            }
        } finally {
            if (ttfbTimer) clearTimeout(ttfbTimer)
            if (idleTimer) clearTimeout(idleTimer)
            clearFlushTimer()
            pendingParts = []
            pendingBytes = 0
            inFlight.delete(frame.id)
            entry.busy -= 1
            maybeBecameIdle()
            audit({ event: 'call', session: entry.sessionId, gateway: source.id, model, status, end, reason, bytesIn, bytesOut, ms: Date.now() - startedAt })
        }
    }

    function onText(text: string): Promise<void> {
        let frame: InFrame
        try {
            frame = JSON.parse(text) as InFrame
        } catch {
            return Promise.resolve()
        }
        if (frame.t === 'ping') {
            // The hub asks whether this runner is there, in a frame it wrote (a WebSocket ping no client shows): answered in kind with the hub's own stamp — and from this connection on, the hub is held to going on talking.
            pingsSeen = true
            send(JSON.stringify({ t: 'pong', ts: typeof frame.ts === 'number' ? frame.ts : clock() }))
            return Promise.resolve()
        }
        if (frame.t === 'pong') {
            // Only a runner that asked would be answered: the hub speaks this protocol's frames all the same.
            pingsSeen = true
            return Promise.resolve()
        }
        if (frame.t === 'register') {
            // A registration that fails is written down — a code and the error's name, never what was being read —
            // or every call of that token would be refused ("not admitted") with nothing that says why.
            const pending = admit(frame)
                .catch((error: unknown) => {
                    audit({ event: 'register-failed', session: frame.session, sources: Array.isArray(frame.sources) ? frame.sources.length : 0, error: error instanceof Error ? error.name : typeof error })
                })
                .finally(() => {
                    if (admitting.get(frame.tokenHash) === pending) admitting.delete(frame.tokenHash)
                    maybeBecameIdle()
                })
            admitting.set(frame.tokenHash, pending)
            maybeBecameIdle()
            return pending
        }
        if (frame.t === 'revoke') {
            let withdrawn = 0
            for (const [hash, entry] of [...admitted]) {
                if (entry.sessionId !== frame.session || (frame.tokenHash !== undefined && hash !== frame.tokenHash)) continue
                admitted.delete(hash)
                withdrawn += 1
            }
            if (withdrawn > 0) audit({ event: 'session-revoked', session: frame.session, withdrawn })
            return Promise.resolve()
        }
        if (frame.t === 'abort') {
            pendingZeroBody.delete(frame.id)
            const target = inFlight.get(frame.id)
            if (target) {
                target.why = frame.reason ?? 'cut by the hub'
                target.abort()
            } else if (waiting.has(frame.id)) {
                // Not under way yet — its registration is still being read: remembered, so that it is not started when the registration is done, and said then.
                cancelledEarly.add(frame.id)
                bodies.delete(frame.id)
            } else {
                // Nothing waits for the call any more, so its body is not kept for it either. If its body was still coming, the call had begun for the hub: said, as cancelled.
                const pending = bodies.get(frame.id)
                bodies.delete(frame.id)
                if (pending) noteCancelledEarly(pending.frame, pending.frame.source.id)
            }
            maybeBecameIdle()
            return Promise.resolve()
        }
        if (frame.t !== 'open') return Promise.resolve()
        const gatewayId = frame.source?.id
        const refuse = (message: string, reasonCode: 'not-admitted' | 'no-key' | 'body-too-large' | 'too-many-calls'): void => {
            if (typeof frame.id === 'number') {
                cancelledEarly.delete(frame.id)
                bodies.delete(frame.id)
                pendingZeroBody.delete(frame.id)
                send(JSON.stringify({ t: 'error', id: frame.id, message, code: reasonCode === 'not-admitted' ? 'runner-not-admitted' : 'runner-no-key' }))
            }
            if (typeof gatewayId === 'string') audit({ event: 'call', session: frame.session, gateway: gatewayId, model: null, status: 0, end: 'error', reason: message, reasonCode, bytesIn: typeof frame.bodyBytes === 'number' ? frame.bodyBytes : 0, bytesOut: 0, ms: 0 })
        }
        if (typeof frame.id !== 'number' || typeof gatewayId !== 'string' || typeof frame.session !== 'string') {
            refuse('a call the hub did not say enough about', 'not-admitted')
            return Promise.resolve()
        }
        if (
            typeof frame.bodyBytes !== 'number'
            || !Number.isInteger(frame.bodyBytes)
            || frame.bodyBytes < 0
            || frame.bodyBytes > maxBodyBytes
        ) {
            refuse(`request body length (${String(frame.bodyBytes)}) exceeds runner limit (${maxBodyBytes} bytes)`, 'body-too-large')
            return Promise.resolve()
        }
        if (frame.bodyEncoding !== undefined && frame.bodyEncoding !== 'zstd') {
            refuse(`unsupported request body encoding (${String(frame.bodyEncoding)})`, 'body-too-large')
            return Promise.resolve()
        }
        if (
            frame.rawBodyBytes !== undefined
            && (typeof frame.rawBodyBytes !== 'number' || !Number.isInteger(frame.rawBodyBytes) || frame.rawBodyBytes < 0 || frame.rawBodyBytes > maxBodyBytes)
        ) {
            refuse(`declared raw request body length (${String(frame.rawBodyBytes)}) exceeds runner limit (${maxBodyBytes} bytes)`, 'body-too-large')
            return Promise.resolve()
        }
        if (inFlight.size + bodies.size + pendingZeroBody.size >= maxConcurrentCalls) {
            refuse(`this machine is already serving ${maxConcurrentCalls} concurrent relay calls`, 'too-many-calls')
            return Promise.resolve()
        }
        // The hub sends the body right behind this frame, before anything asynchronous has run: it is looked for from now.
        if (frame.bodyBytes > 0) bodies.set(frame.id, { frame, parts: [], got: 0, ready: false })
        else pendingZeroBody.add(frame.id)
        maybeBecameIdle()
        const openSocket = ws
        // A registration for this token may still be under way: wait for it rather than refuse the call.
        waiting.add(frame.id)
        return (admitting.get(frame.tokenHash) ?? Promise.resolve())
            .catch(() => undefined)
            .then(async () => {
                waiting.delete(frame.id)
                if (stopped || ws !== openSocket) {
                    bodies.delete(frame.id)
                    pendingZeroBody.delete(frame.id)
                    return
                }
                // Cancelled while it waited: the gateway is not asked, and the record says so.
                if (cancelledEarly.delete(frame.id)) {
                    bodies.delete(frame.id)
                    pendingZeroBody.delete(frame.id)
                    noteCancelledEarly(frame, gatewayId)
                    return
                }
                if (frame.bodyBytes > 0 ? !bodies.has(frame.id) : !pendingZeroBody.has(frame.id)) {
                    return
                }
                const entry = admitted.get(frame.tokenHash)
                const source = entry?.gateways.get(gatewayId)
                if (!entry || entry.sessionId !== frame.session) {
                    refuse('not a token this machine admitted for that session', 'not-admitted')
                    return
                }
                if (!source) {
                    refuse(`this machine holds no key for that gateway (${gatewayId})`, 'no-key')
                    return
                }
                const key = keyFor(await keys.held(), source.agent, source.protocol, source.gatewayBase)
                if (stopped || ws !== openSocket) {
                    bodies.delete(frame.id)
                    pendingZeroBody.delete(frame.id)
                    return
                }
                if (cancelledEarly.delete(frame.id)) {
                    bodies.delete(frame.id)
                    pendingZeroBody.delete(frame.id)
                    noteCancelledEarly(frame, gatewayId)
                    return
                }
                if (frame.bodyBytes > 0 ? !bodies.has(frame.id) : !pendingZeroBody.has(frame.id)) {
                    return
                }
                if (!key) {
                    refuse(`this machine holds no key for that gateway (${gatewayId})`, 'no-key')
                    return
                }
                // Validation passed (concurrency, admission, gateway key, body limit):
                // ACK immediately before multi-MiB body chunks finish arriving or JSON.parse runs.
                send(JSON.stringify({ t: 'ack', id: frame.id }))
                if (frame.bodyBytes === 0) {
                    pendingZeroBody.delete(frame.id)
                    await serve(frame, entry, source, key, new Uint8Array(0))
                    return
                }
                // The body may have arrived whole while admission / key lookup was under way.
                const pending = bodies.get(frame.id)
                if (!pending) return
                if (pending.got === frame.bodyBytes) {
                    bodies.delete(frame.id)
                    await serve(frame, entry, source, key, concat(pending.parts))
                } else {
                    pending.ready = true
                    pending.entry = entry
                    pending.source = source
                    pending.key = key
                }
            })
            .then(
                () => { maybeBecameIdle() },
                (error: unknown) => {
                    bodies.delete(frame.id)
                    pendingZeroBody.delete(frame.id)
                    maybeBecameIdle()
                    audit({ event: 'call', session: frame.session, gateway: gatewayId, model: null, status: 0, end: 'error', reason: `the call could not be served: ${String((error as Error)?.message ?? error)}`.slice(0, 200), reasonCode: 'error', bytesIn: frame.bodyBytes ?? 0, bytesOut: 0, ms: 0 })
                },
            )
    }
    function onBinary(data: ArrayBuffer | Uint8Array): void {
        const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : data
        if (bytes.byteLength < 4) return
        const id = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0)
        const pending = bodies.get(id)
        if (!pending) return
        const part = bytes.subarray(4)
        pending.parts.push(part)
        pending.got += part.byteLength
        if (pending.got > pending.frame.bodyBytes) {
            bodies.delete(id)
            cancelledEarly.delete(id)
            send(JSON.stringify({ t: 'error', id, message: 'request body exceeded declared length' }))
            maybeBecameIdle()
            return
        }
        if (pending.got !== pending.frame.bodyBytes) return
        // Not validated/acked yet: the open frame's own continuation serves the call.
        if (!pending.ready || !pending.entry || !pending.source || !pending.key) return
        bodies.delete(id)
        void serve(pending.frame, pending.entry, pending.source, pending.key, concat(pending.parts))
    }

    const clearStableTimer = (): void => {
        if (stableTimer) {
            clearTimeout(stableTimer)
            stableTimer = null
        }
    }

    const stopInternal = (): void => {
        stopped = true
        clearStableTimer()
        clearInterval(silenceWatch)
        if (reconnect) {
            clearTimeout(reconnect)
            reconnect = null
        }
        if (reopenWanted) {
            clearTimeout(reopenWanted)
            reopenWanted = null
        }
        try { ws?.close() } catch { /* already closed */ }
        for (const ac of inFlight.values()) {
            ac.why = 'this runner stopped'
            ac.abort()
        }
        bodies.clear()
        pendingZeroBody.clear()
        admitted.clear()
        cancelledEarly.clear()
        waiting.clear()
    }

    function connect(): void {
        // Whether a timer that waited fired or somebody asks for the try now: from here no timer is waiting.
        reconnect = null
        if (stopped) return
        const tryNo = ++tries
        looking = false
        if (deps.healthFetch && lookAtHealth) {
            lookAtHealth = false
            looking = true
            void hubHasRelay(deps.healthFetch, hubEntry()).then((hasRelay) => {
                // The try was set aside while the hub was asked (the runner moved to another entry, or the socket was opened again another way): the answer is nobody's now.
                if (tryNo !== tries) return
                looking = false
                if (stopped) return
                if (hasRelay === true) endRefusals() // whatever refusals came before were a restart, not a hub without the relay socket
                if (hasRelay === false) {
                    const entry = hubEntry()
                    logger.warn(`the hub at ${entry} does not know calls between runners (its /health names no relay socket): it is of a build from before them, or has gone back to one. No relay socket is opened until it says otherwise; looking again in ${Math.round(NO_RELAY_RELOOK_MS / 60_000)} minutes.`)
                    audit({ event: 'hub-without-relay', retryInMs: NO_RELAY_RELOOK_MS })
                    lookAtHealth = true
                    reconnect = setTimeout(connect, NO_RELAY_RELOOK_MS)
                    reconnect.unref?.()
                } else {
                    openSocket()
                }
            })
            return
        }
        openSocket()
    }

    function openSocket(): void {
        if (stopped) return
        const entry = hubEntry()
        const headers = { authorization: `Bearer ${token}` }
        const socket = deps.socketFactory ? deps.socketFactory(relaySocketUrlFor(entry, MACHINE), headers) : new WebSocket(relaySocketUrlFor(entry, MACHINE), { headers })
        socket.binaryType = 'arraybuffer'
        // Known from the moment the socket is made, not only once it opens: the runner's own socket
        // connecting meanwhile (the usual order at a start — /health is the quicker answer) must not
        // take a socket still connecting for one made for another entry.
        openedFor = entry
        openedAfterDowns = hubDownCount
        pingsSeen = false
        socket.onopen = () => {
            heard()
            // The hub took the socket: nothing is being refused any more. After refusals that is the hub back from whatever
            // kept it from taking the socket, and the ladder of retries starts over at once.
            if (refused > 0) attempt = 0
            endRefusalStreak()
            // The hub registers every token it still knows on a socket that opens. What this runner
            // remembered from before — of which a token withdrawn while the socket was gone, a word
            // that never arrived — is dropped with the socket: what is live comes again, the rest is gone.
            admitted.clear()
            cancelledEarly.clear()
            // Announce supported zero-RTT relay capabilities immediately on connect (ignored cleanly by older hubs).
            if (ws === socket && hasZstdSupport()) {
                send(JSON.stringify({ t: 'hello', caps: [MODEL_RELAY_CAP_REQ_ZSTD, MODEL_RELAY_CAP_DOWN_ZSTD] }))
            }
            // What was cut on a socket that is no more is said gone on this one, first thing: before any call can be opened on it.
            if (ws === socket && gone.length > 0) {
                send(JSON.stringify({ t: 'gone', ids: gone }))
                audit({ event: 'calls-gone', ids: gone.length })
                gone = []
            }
            audit({ event: 'connected' })
            // Otherwise the ladder starts over only once the socket has stayed open for `stableResetMs`:
            // a socket that opens and drops at once, again and again, must never fall back into a tight loop.
            clearStableTimer()
            stableTimer = setTimeout(() => {
                stableTimer = null
                if (ws === socket && !stopped) {
                    attempt = 0
                }
            }, stableResetMs)
            stableTimer.unref?.()
        }
        socket.onmessage = (event) => {
            const data = event.data
            heard()
            try {
                if (typeof data === 'string') void onText(data).catch(() => undefined)
                else if (data instanceof ArrayBuffer || data instanceof Uint8Array) onBinary(data)
            } catch {
                // A frame that cannot be read is dropped; the hub's own record says the call went unanswered.
            }
        }
        socket.onclose = (event) => {
            audit({ event: 'disconnected', code: event.code, reason: String(event.reason).slice(0, 120) })
            // A socket this runner let go of — another of its own is the runner's now — closing says nothing about the hub: nothing is cut, nothing is retried.
            if (ws !== socket) return
            clearStableTimer()
            ws = null
            // Calls that were under way end here; the hub has already told their sessions — or would have, had its side of the closing
            // reached it. The hub can no longer be reached: these calls did not go on, and nobody cancelled them.
            cutOnSocket('the connection to the hub dropped')
            bodies.clear()
            cancelledEarly.clear()
            waiting.clear()
            pendingZeroBody.clear()
            if (stopped) return
            // Closed because a newer connection of this same runner took its place — by another runner process on this host (one of this process's own never gets here): this runner stops for good when that process is the newer one.
            const replaced = event.code === RELAY_REPLACED_CLOSE_CODE
            if (replaced && deps.isSuperseded?.()) {
                audit({ event: 'superseded', code: event.code })
                stopInternal()
                return
            }
            let delay: number
            if (replaced) {
                replacements += 1
                // A runner that has just started tries again in a second or two, three times: see `REPLACED_EARLY_WAITS_MS`.
                // Then two runners on one machine id would else reopen each other's socket every second or two: ten seconds at the least, more each time until half a minute.
                delay = replacements <= REPLACED_EARLY_WAITS_MS.length
                    ? REPLACED_EARLY_WAITS_MS[replacements - 1]!
                    : computeRelayReconnectDelay(attempt++, { replaced: true, random })
            } else if (event.code === NOT_AN_UPGRADE) {
                refused += 1
                refusedSince ??= clock()
                const goneOnFor = clock() - refusedSince
                if (refused >= REFUSED_BEFORE_SLOW && goneOnFor >= REFUSED_SPAN_MS) {
                    // Ten seconds of "not an upgrade" is no restart of a few seconds. Mostly it is one that takes longer,
                    // or the hub cannot be reached for another reason; `/health` is looked at before each of these tries,
                    // and a hub that has no relay socket at all is said so there.
                    delay = Math.min(SLOW_RETRY_MAX_MS, SLOW_RETRY_MS * 2 ** slowTries)
                    slowTries += 1
                    lookAtHealth = deps.healthFetch !== undefined
                    // Said of this socket's entry once for as long as this runner runs — not again every time /health ends the streak and it begins anew.
                    const said = refusalsSaid.get(entry) ?? { restarting: null, before: null }
                    refusalsSaid.set(entry, said)
                    if (said.restarting === null) {
                        said.restarting = clock()
                        logger.warn(`the hub at ${entry} has not taken the relay socket for ${Math.round(goneOnFor / 1000)} s now (${refused} tries: it answers something else than an upgrade). Most likely it is still restarting, or cannot be reached; trying again in a minute, then less often.`)
                    }
                    // Refused for a minute and a half: named as what it may be — once an hour, while it goes on.
                    if (goneOnFor >= REFUSALS_FULL_AFTER_MS && (said.before === null || clock() - said.before >= REFUSALS_FULL_REPEAT_MS)) {
                        said.before = clock()
                        logger.warn(`the hub at ${entry} has still not taken the relay socket after ${Math.round(goneOnFor / 1000)} s (${refused} tries). It is restarting for that long, or cannot be reached — or it is a hub from before calls between runners, which has no such socket (where /health can be had it says so). Trying again every few minutes.`)
                    }
                } else {
                    delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** attempt++)
                }
            } else {
                delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** attempt++)
            }
            reconnect = setTimeout(connect, delay)
            reconnect.unref?.()
        }
        ws = socket
    }

    /** The socket is of no use as it is: closed (nothing more is taken from it) and a new one opened now — to the entry the runner is on by now. */
    function reopen(reason: string): void {
        if (stopped) return
        if (reconnect) {
            clearTimeout(reconnect)
            reconnect = null
        }
        if (reopenWanted) {
            clearTimeout(reopenWanted)
            reopenWanted = null
        }
        clearStableTimer()
        endRefusalStreak()
        const old = ws
        ws = null
        attempt = 0
        if (old) {
            old.onopen = null
            old.onmessage = null
            old.onclose = null
            old.onerror = null
            try { old.close() } catch { /* already closed */ }
            cutOnSocket('the relay socket was opened again')
            bodies.clear()
            cancelledEarly.clear()
            waiting.clear()
            audit({ event: 'reopened', reason })
        }
        pendingZeroBody.clear()
        connect()
    }

    /**
     * The runner's own socket is back and the relay socket should follow it, but calls are under way
     * on it — streaming, or with their body still coming — and the hub is still talking on it. The hub
     * ends every call on a runner's old socket when a new one opens for it, so the new one waits for the
     * calls — no longer than `REOPEN_WAIT_MAX_MS`.
     */
    function followWhenQuiet(): void {
        if (reopenWanted) return
        reopenWantedAt = clock()
        const look = (): void => {
            reopenWanted = null
            if (stopped || !ws) return
            if (!busy() || clock() - reopenWantedAt >= REOPEN_WAIT_MAX_MS || !hubTalksLately()) {
                reopen("the runner's own socket to the hub is back")
                return
            }
            reopenWanted = setTimeout(look, REOPEN_WAIT_EVERY_MS)
            reopenWanted.unref?.()
        }
        reopenWanted = setTimeout(look, 0)
        reopenWanted.unref?.()
    }

    /** The hub has shown that it sends its ping, and then says nothing for `silenceMs`: the socket only looks open. Opened again. (A hub of an earlier build never sends the ping, and is never held silent.) */
    const silenceWatch = setInterval(() => {
        const current = ws
        if (!current || current.readyState !== 1 || !pingsSeen) return
        const since = clock() - heardFromHubAt
        if (since > silenceMs) reopen(`no frame from the hub for ${since} ms`)
    }, watchEveryMs)
    silenceWatch.unref?.()

    void keys.held()
        .then((held) => audit({ event: 'keys-read', gateways: held.length }))
        .catch(() => audit({ event: 'keys-read', gateways: 0 }))
    connect()
    return {
        hasPendingCalls: () => busy() || pendingZeroBody.size > 0 || (ws?.bufferedAmount ?? 0) > 0,
        connected: () => ws !== null && ws.readyState === 1,
        hubSocket: (event, entry) => {
            if (event === 'disconnected') {
                hubDownCount += 1
                return
            }
            if (!ws) {
                // A try is under way already (the hub's /health is being asked for it): it will open the socket; a second one beside it would only be replaced.
                if (looking) return
                // Not connected, with a try waiting: the runner's own socket has just reached the hub, so that try is made now.
                if (reconnect) {
                    clearTimeout(reconnect)
                    reconnect = null
                    connect()
                }
                return
            }
            // Which entry is in use is the hub entry manager's to say (`reconnect` is told when it changes); the runner's own socket, on connecting again, says it too.
            if (!sameEntry(openedFor, hubEntry()) || !sameEntry(openedFor, entry)) {
                reopen('the runner is on another hub entry')
                return
            }
            if (openedAfterDowns === hubDownCount) return
            // The runner's own socket was gone and is back while this one stayed open. A socket the hub has
            // fallen silent on is opened again at once; one it still talks on, with calls under way, is opened
            // again as soon as they end — the hub would end them with the old socket otherwise.
            if (busy() && hubTalksLately()) {
                followWhenQuiet()
                return
            }
            reopen("the runner's own socket to the hub is back")
        },
        // The runner moved to another hub entry. Both hooks are told of it — this one by the hub entry manager, `hubSocket('connected')` by the
        // runner's own socket when it connects there — in either order: whichever comes first moves the relay socket, and the other finds nothing to do.
        reconnect: () => {
            // A try always begins with no socket (see `connect`), so a socket there is the current try's.
            if (ws && sameEntry(openedFor, hubEntry())) return
            reopen('the runner is on another hub entry')
        },
        stop: async () => {
            stopInternal()
        },
    }
}
