package app.berry.data.sse

import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow

/**
 * The hub event-stream surface the UI and stores depend on ([SseEngine] is the
 * legacy SSE-pipe implementation; `CoreHubStream` in `app.berry.data.core`
 * is the Berry 2.2 replacement fed by the Rust core's WebSocket state
 * machine). One interface so `HubGraph` can run either engine without the
 * screens or stores knowing which transport is underneath.
 */
interface HubStreamEngine {
    /** The per-key event stream. Stable across subscribe/unsubscribe cycles. */
    fun events(key: SseSubscriptionKey): SharedFlow<EngineEvent>

    fun connectionState(key: SseSubscriptionKey): StateFlow<ConnectionState>

    /** Delayed "reconnecting" banner visibility (`ConnectionState.reconnectNotice`). */
    fun reconnecting(key: SseSubscriptionKey): Flow<Boolean>

    /** The outage with its attributed reason after the visible grace. */
    fun connectionOutageNotice(key: SseSubscriptionKey): Flow<OutageNotice?>

    /** True while the pipe is connected (handshake done). */
    fun streamConnected(key: SseSubscriptionKey): Flow<Boolean>

    /** Sign-in refresh failures surfaced as a banner fact (engine-wide). */
    fun authRefreshOutageNotice(): Flow<ConnectionFailure?>

    /** Force a fresh connection attempt for [key]'s pipe. */
    fun requestReconnect(key: SseSubscriptionKey)

    /** Force a fresh connection attempt for every subscribed pipe. */
    fun reconnectAll()

    /** Network route changed (the engine decides whether to reconnect). */
    fun networkChanged(route: NetworkRoute)

    /** Start streaming events for [key]. No-op when already running. */
    fun subscribe(key: SseSubscriptionKey)

    /** Stop streaming events for [key]. */
    fun unsubscribe(key: SseSubscriptionKey)

    /** Lifecycle input: background defers retries, foreground resumes them. */
    fun setLifecycleForeground(foreground: Boolean)
}
