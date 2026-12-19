import type { ManagerOptions, SocketOptions } from 'socket.io-client'

/** Long, but finite: an unbounded reconnect loop was a wait with no end (the pitfalls gate flags it). */
export const SOCKET_RECONNECT_ATTEMPTS = 1000

/**
 * How the CLI's sockets come back to the hub when the line drops or the hub restarts. The session
 * socket (one per session process) and the machine socket (one per runner) both take their options
 * from here, so the ladder is read and changed in one place.
 *
 * socket.io doubles the wait after every failed attempt, from `reconnectionDelay` up to
 * `reconnectionDelayMax`, and spreads each wait by ±50% (`randomizationFactor` 0.5 — the library's
 * own default, written out so that nobody has to look it up).
 */

/**
 * Past this a wait between attempts no longer grows. A hub that stays unreachable used to be
 * knocked on every 2.5–7.5 s by every socket for as long as the outage lasted — about 13 times a
 * minute each, and dozens of sockets on one line is what the proxy in front of the hub counts as
 * a burst. At half a minute it is 3 to 6 times a minute. What is not to wait that long — a session
 * the hub holds messages for — is woken at once by the hub (`session-wake`, `ApiSessionClient.wake`).
 */
export const RECONNECT_CEILING_MS = 30_000
export const RECONNECT_RANDOMIZATION_FACTOR = 0.5

/**
 * The first wait of a session socket, drawn per socket between these two. A runner can hold many
 * session sockets, and a hub restart or a gateway drop cuts them all at the same instant. With
 * one base they climb the ladder in step: every socket knocks again within the same half second to
 * second and a half, and only the jitter drifts them apart. A base of its own puts each socket on
 * a ladder of its own from the first retry on (first waits spread over 0.5–3 s, second over 1.5–9 s),
 * at the cost of about half a second more on the average first retry.
 */
export const SESSION_RECONNECT_BASE_MIN_MS = 1_000
export const SESSION_RECONNECT_BASE_MAX_MS = 2_000

/**
 * The first wait of the machine socket. One per runner, so there is nothing on the host to stagger
 * it against, and its failures are counted: after `DEFAULT_FAILOVER_AFTER` (3) in a row the runner
 * moves on to the next hub entry. On an entry that refuses at once, as one does while the hub is
 * restarting, the third failure comes after two waits of about 1 and 2 s — measured with this
 * library's own backoff, between 4 and 9 s after the hub stopped answering; on an entry that gives
 * no answer each attempt runs out its own handshake timeout (`DEFAULT_SOCKET_CONNECT_TIMEOUT_MS`)
 * first. A hub that is down for longer than those few seconds — its nightly maintenance is — thus
 * moves every runner on to its next entry; the runners come back to the primary once its `/health`
 * has answered twice (`HubEntryManager`'s probe), and `BERRY_API_FAILOVER_AFTER` says how many
 * failures it takes. (With the ceiling at 5 s and five failures it was about 12 s.)
 */
export const MACHINE_RECONNECT_BASE_MS = 1_000

export type SocketReconnectOptions = Pick<
    Partial<ManagerOptions & SocketOptions>,
    'reconnection' | 'reconnectionAttempts' | 'reconnectionDelay' | 'reconnectionDelayMax' | 'randomizationFactor'
>

function reconnectOptions(reconnectionDelay: number): SocketReconnectOptions {
    return {
        reconnection: true,
        reconnectionAttempts: SOCKET_RECONNECT_ATTEMPTS,
        reconnectionDelay,
        reconnectionDelayMax: RECONNECT_CEILING_MS,
        randomizationFactor: RECONNECT_RANDOMIZATION_FACTOR
    }
}

/** Options for a session-scoped socket; `random` is the source of its base, `Math.random` outside tests. */
export function sessionSocketReconnectOptions(random: () => number = Math.random): SocketReconnectOptions {
    const spread = SESSION_RECONNECT_BASE_MAX_MS - SESSION_RECONNECT_BASE_MIN_MS
    const drawn = Math.min(Math.max(random(), 0), 1)
    return reconnectOptions(SESSION_RECONNECT_BASE_MIN_MS + Math.round(drawn * spread))
}

/** Options for the machine-scoped socket. */
export function machineSocketReconnectOptions(): SocketReconnectOptions {
    return reconnectOptions(MACHINE_RECONNECT_BASE_MS)
}
