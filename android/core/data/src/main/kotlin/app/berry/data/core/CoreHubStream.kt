package app.berry.data.core

import app.berry.data.sse.ConnectionFailure
import app.berry.data.sse.ConnectionState
import app.berry.data.sse.DisconnectReason
import app.berry.data.sse.EngineEvent
import app.berry.data.sse.HubStreamEngine
import app.berry.data.sse.NetworkRoute
import app.berry.data.sse.OutageNotice
import app.berry.data.sse.SseSubscriptionKey
import app.berry.data.sse.reconnectNotice
import app.berry.data.sse.reconnectOutageNotice
import app.berry.protocol.wire.DecryptedMessage
import app.berry.protocol.wire.PromptWait
import app.berry.protocol.wire.SyncEvent
import app.berry.uniffi.BerryCoreNotification
import app.berry.uniffi.CoreStreamSource
import java.util.concurrent.ConcurrentHashMap
import kotlin.coroutines.cancellation.CancellationException
import kotlin.math.min
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put

/**
 * The Berry 2.2 event stream: implements [HubStreamEngine] on top of the Rust
 * core's WebSocket state machine ([CoreStreamSource]) instead of the legacy
 * SSE pipe ([app.berry.data.sse.SseEngine]).
 *
 * The stores and screens never learn which engine feeds them: this class
 * translates core notifications into the same legacy [EngineEvent] shapes
 * (`SyncEvent` union) the router and the message window already apply, with
 * the web core-bridge (`web/src/core-bridge/eventsHub.ts`,
 * `eventsSubscribe.ts`) as the reference:
 *
 * - connection status → [ConnectionState] (Connected on the core's
 *   `connected` notification, Backoff + outage stamp otherwise) and a
 *   [EngineEvent.Handshake] per connect: `Ok` on the first, `Gap` after a
 *   disconnect (so the stores run their full resync);
 * - `event` notifications (a live `BerryEvent` + the `StateChange`s it
 *   produced) map to `stream-baseline` / `stream-delta` / `stream-end`,
 *   `message-received`, `messages-consumed` / `-indeterminate` / `-requeued`,
 *   `message-cancelled`, `delivery-verified`, `prompt-wait-changed`;
 * - `state_changes` notifications (snapshot/replay paths, no raw event) map
 *   the same families from the state changes alone;
 * - stream text is sliced by UTF-16 length (the legacy window compares
 *   offsets in UTF-16 code units) while the core counts Unicode scalars
 *   ([StateChange.StreamDelta] carries the delta; the accumulated text lives
 *   here);
 * - `needs_resync` / `stream_desync` / `snapshot_applied` on an open session
 *   become [EngineEvent.WindowGap] (tail catch-up, never a clear);
 * - the global scope maps `machines_changed` / `bots_changed` notices to
 *   `machine-updated` / `bots-changed` / `bot-items-changed`.
 *
 * [publish] hands a synthetic event to a session's pipe — the compat layer's
 * `messages-consumed` acknowledgement for a directly dispatched prompt (the
 * Rust hub only emits `prompt.consumed` for queued prompts).
 *
 * Every subscription key owns one coroutine with its own FIFO [Channel] of
 * signals (connection status + notifications), so state changes are applied
 * strictly in arrival order.
 */
class CoreHubStream(
    private val core: CoreStreamSource,
    private val scope: CoroutineScope,
    private val now: () -> Long = System::currentTimeMillis,
    private val uptimeMs: () -> Long = { System.nanoTime() / 1_000_000 },
    private val openRetryBaseMs: Long = 1_000L,
    private val openRetryMaxMs: Long = 15_000L,
    private val streamGapThrottleMs: Long = 1_500L,
) : HubStreamEngine {

    private sealed interface Signal {
        data class Status(val status: String) : Signal
        data class Notice(val notification: BerryCoreNotification) : Signal
        data object Resync : Signal
    }

    private class StreamTracker(
        var kind: String,
        var text: String,
        var charCount: Int,
        var revision: Long,
        var presented: Boolean,
        val createdAt: Long,
    )

    private class Sub(val key: SseSubscriptionKey) {
        val events = MutableSharedFlow<EngineEvent>(extraBufferCapacity = 2048)
        val state = MutableStateFlow(ConnectionState())
        val signals = Channel<Signal>(Channel.UNLIMITED)
        var job: Job? = null
        var everConnected = false
        var disconnectSeen = false
        var outageStartedAtUptimeMs: Long? = null
        var handshakeCount = 0
        val trackers = LinkedHashMap<String, StreamTracker>()
        val settledStreams = HashMap<String, Long>()
        val seenEvents = LinkedHashSet<String>()
        var lastWindowGapAt = Long.MIN_VALUE
    }

    private val subscriptions = ConcurrentHashMap<String, Sub>()
    private val authRefreshOutage = MutableStateFlow<ConnectionFailure?>(null)
    private val lifecycleForeground = MutableStateFlow(true)
    private val networkRoute = MutableStateFlow<NetworkRoute?>(null)

    // ------------------------------------------------------------------ engine --

    override fun events(key: SseSubscriptionKey): SharedFlow<EngineEvent> = subscription(key).events

    override fun connectionState(key: SseSubscriptionKey): StateFlow<ConnectionState> =
        subscription(key).state.asStateFlow()

    override fun reconnecting(key: SseSubscriptionKey): Flow<Boolean> = connectionState(key).reconnectNotice()

    override fun connectionOutageNotice(key: SseSubscriptionKey): Flow<OutageNotice?> =
        connectionState(key).reconnectOutageNotice()

    override fun streamConnected(key: SseSubscriptionKey): Flow<Boolean> =
        connectionState(key)
            .map { it.phase == ConnectionState.Phase.Connected }
            .distinctUntilChanged()

    /** The core re-exchanges opaque tokens through its own client; no refresh outage to show. */
    override fun authRefreshOutageNotice(): Flow<ConnectionFailure?> = flowOf(null)

    override fun requestReconnect(key: SseSubscriptionKey) {
        val sub = subscriptions[key.key] ?: return
        if (sub.job?.isActive != true) return
        if (core.connectionStatus.value == "connected") {
            sub.signals.trySend(Signal.Resync)
        } else {
            scope.launch { runCatching { core.connectPersistent() } }
        }
    }

    override fun reconnectAll() {
        subscriptions.values
            .filter { it.job?.isActive == true }
            .forEach { sub ->
                if (core.connectionStatus.value == "connected") {
                    sub.signals.trySend(Signal.Resync)
                }
            }
        if (core.connectionStatus.value != "connected") {
            scope.launch { runCatching { core.connectPersistent() } }
        }
    }

    override fun networkChanged(route: NetworkRoute) {
        val previous = networkRoute.value
        if (previous == route) return
        networkRoute.value = route
        if (previous == null) return
        if (route.networkId != null && core.connectionStatus.value != "connected") {
            scope.launch { runCatching { core.connectPersistent() } }
        }
    }

    override fun subscribe(key: SseSubscriptionKey) {
        val sub = subscription(key)
        synchronized(sub) {
            if (sub.job?.isActive == true) return
            sub.job = scope.launch { runSubscription(sub) }
        }
    }

    override fun unsubscribe(key: SseSubscriptionKey) {
        val sub = subscriptions[key.key] ?: return
        val job = synchronized(sub) {
            val current = sub.job
            sub.job = null
            current
        }
        job?.cancel()
        sub.state.value = ConnectionState(ConnectionState.Phase.Idle)
        sub.trackers.clear()
        sub.settledStreams.clear()
        sub.seenEvents.clear()
        sub.everConnected = false
        sub.disconnectSeen = false
        sub.outageStartedAtUptimeMs = null
        sub.lastWindowGapAt = Long.MIN_VALUE
        when (key) {
            SseSubscriptionKey.Global -> scope.launch { runCatching { core.unsubscribeNamespace() } }
            is SseSubscriptionKey.Session -> scope.launch { runCatching { core.closeSession(key.sessionId) } }
        }
    }

    override fun setLifecycleForeground(foreground: Boolean) {
        lifecycleForeground.value = foreground
        scope.launch { runCatching { core.setVisibility(foreground) } }
        if (foreground && core.connectionStatus.value != "connected") {
            scope.launch { runCatching { core.connectPersistent() } }
        }
    }

    /**
     * Publish a synthetic legacy event to the session's pipe (and only there —
     * the global pipe applies no session message events). No-op when no
     * subscription is open for [sessionId].
     */
    fun publish(sessionId: String, event: SyncEvent) {
        val sub = subscriptions[SseSubscriptionKey.Session(sessionId).key] ?: return
        if (sub.job?.isActive != true) return
        sub.events.tryEmit(EngineEvent.Sync(event))
    }

    /** Test/diagnostic: the current state of a key without creating a subscription. */
    fun peekConnectionState(key: SseSubscriptionKey): ConnectionState? = subscriptions[key.key]?.state?.value

    /** Test/diagnostic: how many collectors are attached to [key]'s event stream. */
    fun eventCollectorCount(key: SseSubscriptionKey): Int = subscription(key).events.subscriptionCount.value

    // ---------------------------------------------------------------- lifecycle --

    private fun subscription(key: SseSubscriptionKey): Sub = subscriptions.getOrPut(key.key) { Sub(key) }

    private suspend fun runSubscription(sub: Sub) {
        val statusPump = scope.launch {
            core.connectionStatus.collect { sub.signals.trySend(Signal.Status(it)) }
        }
        val noticePump = scope.launch {
            core.notifications.collect { sub.signals.trySend(Signal.Notice(it)) }
        }
        try {
            sub.state.value = ConnectionState(ConnectionState.Phase.Connecting)
            when (val key = sub.key) {
                SseSubscriptionKey.Global -> setupGlobal(sub)
                is SseSubscriptionKey.Session -> setupSession(sub, key.sessionId)
            }
            drainSignals(sub)
        } finally {
            statusPump.cancel()
            noticePump.cancel()
        }
    }

    private suspend fun setupGlobal(sub: Sub) {
        runCatching { core.subscribeNamespace(null) }
        runCatching { core.connectPersistent() }
    }

    private suspend fun setupSession(sub: Sub, sessionId: String) {
        // The global pipe normally owns the connection; a lone session pipe
        // (tests, a chat opened while the list is not mounted) still needs one.
        if (!subscriptions.containsKey(SseSubscriptionKey.Global.key) && core.connectionStatus.value != "connected") {
            runCatching { core.connectPersistent() }
        }
        var retryMs = openRetryBaseMs.coerceAtLeast(1L)
        while (currentCoroutineContext().isActive) {
            val result = runCatching {
                core.syncFromSnapshotLightJson(sessionId)
                core.openSession(sessionId)
            }
            if (result.isSuccess) break
            val error = result.exceptionOrNull()
            if (error is CancellationException) throw error
            publishOutage(sub)
            delay(retryMs)
            retryMs = min(retryMs * 2, openRetryMaxMs)
        }
    }

    private suspend fun drainSignals(sub: Sub) {
        for (signal in sub.signals) {
            when (signal) {
                is Signal.Status -> handleStatus(sub, signal.status)
                is Signal.Notice -> handleNotice(sub, signal.notification)
                Signal.Resync -> {
                    if (sub.state.value.phase == ConnectionState.Phase.Connected) {
                        emit(sub, EngineEvent.Handshake(nextSubscriptionId(sub), EngineEvent.Resume.Gap))
                        val sessionId = (sub.key as? SseSubscriptionKey.Session)?.sessionId
                        if (sessionId != null) resyncTrackersFromView(sub, sessionId, announce = true)
                    }
                }
            }
        }
    }

    private fun nextSubscriptionId(sub: Sub): String {
        sub.handshakeCount += 1
        val keyPart = when (val key = sub.key) {
            SseSubscriptionKey.Global -> "global"
            is SseSubscriptionKey.Session -> "session:${key.sessionId}"
        }
        return "core:$keyPart:${sub.handshakeCount}"
    }

    private fun emit(sub: Sub, event: EngineEvent) {
        sub.events.tryEmit(event)
    }

    private fun emitSync(sub: Sub, event: SyncEvent) {
        emit(sub, EngineEvent.Sync(event))
    }

    // ------------------------------------------------------------ connection --

    private fun publishOutage(sub: Sub) {
        val outage = sub.outageStartedAtUptimeMs ?: uptimeMs().also { sub.outageStartedAtUptimeMs = it }
        if (sub.everConnected) sub.disconnectSeen = true
        sub.state.value = ConnectionState(
            phase = ConnectionState.Phase.Backoff,
            outageStartedAtUptimeMs = outage,
            lastFailure = ConnectionFailure(DisconnectReason.TransportError),
        )
    }

    private suspend fun handleStatus(sub: Sub, status: String) {
        if (status == "connected") {
            val first = !sub.everConnected
            val reconnected = sub.everConnected && sub.disconnectSeen
            sub.everConnected = true
            sub.disconnectSeen = false
            sub.outageStartedAtUptimeMs = null
            sub.state.value = ConnectionState(ConnectionState.Phase.Connected)
            if (first) {
                emit(sub, EngineEvent.Handshake(nextSubscriptionId(sub), EngineEvent.Resume.Ok))
                // Seed the stream trackers from the session view and announce
                // any stream already in flight, so a chat opened mid-turn
                // shows its text right after the handshake.
                val sessionId = (sub.key as? SseSubscriptionKey.Session)?.sessionId
                if (sessionId != null) resyncTrackersFromView(sub, sessionId, announce = true)
            } else if (reconnected) {
                emit(sub, EngineEvent.Handshake(nextSubscriptionId(sub), EngineEvent.Resume.Gap))
                val sessionId = (sub.key as? SseSubscriptionKey.Session)?.sessionId
                if (sessionId != null) resyncTrackersFromView(sub, sessionId, announce = true)
            }
        } else {
            publishOutage(sub)
        }
    }

    // ------------------------------------------------------------- notices --

    private suspend fun handleNotice(sub: Sub, notification: BerryCoreNotification) {
        when (val key = sub.key) {
            SseSubscriptionKey.Global -> handleGlobalNotice(sub, notification)
            is SseSubscriptionKey.Session -> handleSessionNotice(sub, key.sessionId, notification)
        }
    }

    private suspend fun handleGlobalNotice(sub: Sub, notification: BerryCoreNotification) {
        when (notification.kind) {
            "machines_changed" -> {
                val payload = parseObjectOrNull(notification.payloadJson) ?: return
                val machines = payload.array("machines") ?: return
                for (element in machines) {
                    val machine = element as? JsonObject ?: continue
                    val machineId = machine.nonEmpty("machineId") ?: machine.nonEmpty("id") ?: continue
                    emitSync(sub, SyncEvent.MachineUpdated(namespace = null, machineId = machineId))
                }
            }
            "bots_changed" -> {
                val payload = parseObjectOrNull(notification.payloadJson) ?: return
                val changes = payload.array("changes") ?: return
                for (element in changes) {
                    val change = element as? JsonObject ?: continue
                    val botId = change.nonEmpty("botId") ?: continue
                    emitSync(sub, SyncEvent.BotsChanged(namespace = null, botId = botId))
                    val sessionId = change.nonEmpty("sessionId")
                    val itemIds = (change.array("itemIds") ?: JsonArray(emptyList()))
                        .mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.contentOrNull }
                    if (sessionId != null && itemIds.isNotEmpty()) {
                        emitSync(
                            sub,
                            SyncEvent.BotItemsChanged(
                                namespace = null,
                                sessionId = sessionId,
                                botId = botId,
                                itemId = itemIds.singleOrNull(),
                            ),
                        )
                    }
                }
            }
            else -> Unit
        }
    }

    private suspend fun handleSessionNotice(sub: Sub, sessionId: String, notification: BerryCoreNotification) {
        when (notification.kind) {
            "event" -> {
                val payload = parseObjectOrNull(notification.payloadJson) ?: return
                val eventSession = payload.text("sessionId")
                if (eventSession != null && eventSession != sessionId) return
                val event = payload.obj("event") ?: return
                val changes = payload.array("changes")
                handleLiveEvent(sub, sessionId, event, changes)
            }
            "state_changes" -> {
                val changes = runCatching { Json.parseToJsonElement(notification.payloadJson) as? JsonArray }
                    .getOrNull() ?: return
                handleStateChanges(sub, sessionId, changes, liveEventType = null)
            }
            else -> Unit
        }
    }

    // ------------------------------------------------------------ live events --

    private suspend fun handleLiveEvent(
        sub: Sub,
        sessionId: String,
        event: JsonObject,
        changes: JsonArray?,
    ) {
        val payload = event.obj("payload") ?: return
        val type = payload.text("type") ?: return
        val epoch = event.long("epoch")
        val seq = event.long("seq")
        if (epoch != null && seq != null && !recordSeen(sub, "$epoch:$seq:$type")) return
        val eventSeq = seq ?: 0L
        val timestamp = event.long("timestamp")?.takeIf { it > 0 }
        val nowMs = now()
        when (type) {
            "message.snapshot", "thinking.snapshot" ->
                applyStreamSnapshot(sub, sessionId, payload, eventSeq, timestamp ?: nowMs)
            "message.delta", "thinking.delta" ->
                applyLiveStreamDelta(sub, sessionId, payload, changes, eventSeq, timestamp ?: nowMs)
            "message.settled", "thinking.settled" ->
                applySettledPayload(sub, sessionId, payload, eventSeq, timestamp ?: nowMs)
            "prompt.consumed", "prompt.steered", "prompt.indeterminate", "prompt.cancelled",
            "prompt.requeued", "prompt.delivery_verified",
            -> handlePromptEvent(sub, sessionId, type, payload, timestamp ?: nowMs)
            "prompt.wait_changed" -> handlePromptWaitEvent(sub, sessionId, payload, timestamp ?: nowMs)
            "turn.ended" -> settleOpenStreams(sub, sessionId, eventSeq, timestamp ?: nowMs)
            "artifact.file", "artifact.image" -> {
                val at = timestamp ?: nowMs
                val row = app.berry.data.compat.CompatProjection.projectArtifactFile(payload, at, seq)
                if (row != null) {
                    val id = row.nonEmpty("id")
                    val content = row["content"]
                    if (id != null && content != null) {
                        emitSync(
                            sub,
                            SyncEvent.MessageReceived(
                                namespace = null,
                                sessionId = sessionId,
                                message = DecryptedMessage(
                                    id = id,
                                    seq = seq,
                                    localId = null,
                                    content = content,
                                    createdAt = at,
                                ),
                            ),
                        )
                    }
                }
            }
            else -> Unit
        }
        if (changes != null) {
            // The payload branch above already emitted the stream/message family
            // for this event; the remaining changes (UserMessage echoes, wait
            // changes, gaps) are applied here.
            handleStateChanges(
                sub,
                sessionId,
                changes,
                liveEventType = type,
                alreadyHandledFamily = type.startsWith("message.") || type.startsWith("thinking."),
                alreadyHandledWait = type == "prompt.wait_changed",
            )
        }
    }

    private fun recordSeen(sub: Sub, key: String): Boolean {
        if (!sub.seenEvents.add(key)) return false
        if (sub.seenEvents.size > SEEN_EVENT_LIMIT) {
            val iterator = sub.seenEvents.iterator()
            var excess = sub.seenEvents.size - SEEN_EVENT_LIMIT
            while (excess > 0 && iterator.hasNext()) {
                iterator.next()
                iterator.remove()
                excess -= 1
            }
        }
        return true
    }

    // ------------------------------------------------------------ state changes --

    private suspend fun handleStateChanges(
        sub: Sub,
        sessionId: String,
        changes: JsonArray,
        liveEventType: String?,
        alreadyHandledFamily: Boolean = false,
        alreadyHandledWait: Boolean = false,
    ) {
        for (element in changes) {
            val change = element as? JsonObject ?: continue
            val changeSession = change.text("sessionId")
            if (changeSession != null && changeSession != sessionId) continue
            val type = change.text("type") ?: continue
            when (type) {
                "stream_snapshot" -> if (!alreadyHandledFamily) {
                    val streamId = change.nonEmpty("streamId") ?: continue
                    val kind = normalizeStreamKind(change.text("kind"))
                    val text = change.text("text") ?: ""
                    val revision = change.long("revision") ?: 0
                    emitStreamSnapshot(sub, sessionId, streamId, kind, text, revision, seq = revision)
                }
                "stream_delta" -> if (!alreadyHandledFamily) {
                    applyStateStreamDelta(sub, sessionId, change)
                }
                "stream_removed" -> if (!alreadyHandledFamily) {
                    val streamId = change.nonEmpty("streamId") ?: continue
                    val tracker = sub.trackers.remove(streamId)
                    emitSync(
                        sub,
                        SyncEvent.StreamEnd(
                            sessionId = sessionId,
                            streamId = streamId,
                            kind = tracker?.kind ?: "text",
                            finalText = null,
                            reason = "completed",
                        ),
                    )
                }
                "stream_desync" -> emitWindowGap(sub, sessionId, throttled = true)
                "needs_resync" -> {
                    // A stream whose offsets fell out of step tells this on
                    // every delta: throttle it like stream_desync. A log gap
                    // (seq gap) is announced at once.
                    val reason = change.text("reason") ?: ""
                    emitWindowGap(sub, sessionId, throttled = reason.startsWith("stream_offset_mismatch"))
                }
                "message_settled" -> if (!alreadyHandledFamily) {
                    val streamId = change.nonEmpty("streamId") ?: continue
                    val kind = if (change.text("kind") == "thinking") "reasoning" else "text"
                    val text = change.text("text") ?: ""
                    val itemId = change.nonEmpty("itemId")
                    val supersedes = change.nonEmpty("supersedesStreamId")
                    settleStream(sub, sessionId, kind, streamId, text, itemId, supersedes, seq = 0L, timestamp = now())
                }
                "user_message" -> {
                    val itemId = change.nonEmpty("itemId") ?: continue
                    emitUserMessageEcho(sub, sessionId, itemId, change.text("text") ?: "")
                }
                "wait_changed" -> if (!alreadyHandledWait && liveEventType == null) {
                    val waiting = change.bool("waiting") == true
                    val wait = if (waiting) {
                        PromptWait(reason = change.nonEmpty("reason") ?: "agent_turn", since = now())
                    } else {
                        null
                    }
                    emitSync(sub, SyncEvent.PromptWaitChanged(namespace = null, sessionId = sessionId, wait = wait))
                }
                "snapshot_applied" -> {
                    if (liveEventType == null) {
                        // A fresh snapshot replaced derived state: close the live
                        // stream rows (they would keep spinning), re-seed the
                        // trackers unannounced (the next delta announces its
                        // prefix), and ask the window for a tail catch-up —
                        // never a clear (web `snapshot_applied`).
                        for ((streamId, tracker) in sub.trackers.toList()) {
                            emitSync(
                                sub,
                                SyncEvent.StreamEnd(
                                    sessionId = sessionId,
                                    streamId = streamId,
                                    kind = tracker.kind,
                                    finalText = null,
                                    reason = "resync",
                                ),
                            )
                        }
                        sub.trackers.clear()
                        resyncTrackersFromView(sub, sessionId, announce = false)
                        emitWindowGap(sub, sessionId, throttled = false)
                    }
                }
                "session_reset" -> {
                    emitSync(sub, SyncEvent.MessagesInvalidated(namespace = null, sessionId = sessionId))
                }
                else -> Unit
            }
        }
    }

    private fun emitWindowGap(sub: Sub, sessionId: String, throttled: Boolean) {
        if (sub.key !is SseSubscriptionKey.Session) return
        val current = uptimeMs()
        if (throttled && sub.lastWindowGapAt != Long.MIN_VALUE && current - sub.lastWindowGapAt < streamGapThrottleMs) {
            return
        }
        sub.lastWindowGapAt = current
        emit(sub, EngineEvent.WindowGap(sessionId))
    }

    // ------------------------------------------------------------- streams --

    private suspend fun applyStreamSnapshot(
        sub: Sub,
        sessionId: String,
        payload: JsonObject,
        eventSeq: Long,
        timestamp: Long,
    ) {
        val stream = payload.obj("stream") ?: return
        val streamId = stream.nonEmpty("streamId") ?: return
        val kind = normalizeStreamKind(stream.text("kind"))
        val text = payload.text("text") ?: ""
        val revision = payload.long("revision") ?: eventSeq
        sub.settledStreams.remove("$kind:$streamId")
        emitStreamSnapshot(sub, sessionId, streamId, kind, text, revision, seq = eventSeq, timestamp = timestamp)
    }

    private fun emitStreamSnapshot(
        sub: Sub,
        sessionId: String,
        streamId: String,
        kind: String,
        text: String,
        revision: Long,
        seq: Long,
        timestamp: Long = now(),
    ) {
        val existing = sub.trackers[streamId]
        val createdAt = existing?.createdAt ?: timestamp
        sub.trackers[streamId] = StreamTracker(
            kind = kind,
            text = text,
            charCount = charCount(text),
            revision = revision,
            presented = true,
            createdAt = createdAt,
        )
        emitSync(
            sub,
            SyncEvent.StreamBaseline(
                namespace = null,
                sessionId = sessionId,
                streamId = streamId,
                kind = kind,
                seq = seq,
                offset = 0,
                text = text,
                createdAt = createdAt,
            ),
        )
    }

    private suspend fun applyLiveStreamDelta(
        sub: Sub,
        sessionId: String,
        payload: JsonObject,
        changes: JsonArray?,
        eventSeq: Long,
        timestamp: Long,
    ) {
        val stream = payload.obj("stream") ?: return
        val streamId = stream.nonEmpty("streamId") ?: return
        val kind = normalizeStreamKind(stream.text("kind"))
        val settledAt = sub.settledStreams["$kind:$streamId"]
        val tracker = sub.trackers[streamId]
        if (tracker == null && settledAt != null && eventSeq > 0 && eventSeq <= settledAt) {
            // A late/duplicate delta for a settled stream must not reopen it.
            return
        }
        val appliedDelta: String? = if (changes != null) {
            changes.firstNotNullOfOrNull { element ->
                val change = element as? JsonObject ?: return@firstNotNullOfOrNull null
                if (change.text("type") != "stream_delta") return@firstNotNullOfOrNull null
                if (change.nonEmpty("streamId") != streamId) return@firstNotNullOfOrNull null
                change.text("delta")
            }
        } else {
            null
        }
        if (changes != null && appliedDelta == null) {
            // The core took nothing of this frame's delta (stale revision or
            // offset mismatch): nothing changed, say nothing.
            return
        }
        val fullText: String = when {
            tracker != null && appliedDelta != null -> tracker.text + appliedDelta
            // No tracker yet (the baseline was missed) or no inline patch: the
            // session view holds the authoritative stream text.
            else -> {
                val fromView = viewStreamText(sessionId, streamId)?.second
                when {
                    fromView != null -> fromView
                    appliedDelta != null -> appliedDelta
                    else -> {
                        val rawDelta = payload.text("delta") ?: ""
                        if (rawDelta.isEmpty()) return
                        (tracker?.text ?: "") + rawDelta
                    }
                }
            }
        }
        val effectiveKind = if (appliedDelta != null && tracker != null) tracker.kind else kind
        emitStreamUpdate(sub, sessionId, streamId, effectiveKind, fullText, eventSeq, timestamp)
    }

    private suspend fun applyStateStreamDelta(sub: Sub, sessionId: String, change: JsonObject) {
        val streamId = change.nonEmpty("streamId") ?: return
        val kind = normalizeStreamKind(change.text("kind"))
        val delta = change.text("delta") ?: ""
        val revision = change.long("revision") ?: 0L
        val tracker = sub.trackers[streamId]
        val fullText = if (tracker != null && tracker.kind == kind) {
            tracker.text + delta
        } else {
            viewStreamText(sessionId, streamId)?.second ?: return
        }
        emitStreamUpdate(sub, sessionId, streamId, kind, fullText, revision, now())
    }

    private fun emitStreamUpdate(
        sub: Sub,
        sessionId: String,
        streamId: String,
        kind: String,
        fullText: String,
        seq: Long,
        timestamp: Long,
    ) {
        val tracker = sub.trackers[streamId]
        if (tracker == null) {
            val createdAt = timestamp
            sub.trackers[streamId] = StreamTracker(kind, fullText, charCount(fullText), seq, presented = true, createdAt = createdAt)
            if (fullText.isNotEmpty()) {
                emitSync(
                    sub,
                    SyncEvent.StreamBaseline(
                        namespace = null,
                        sessionId = sessionId,
                        streamId = streamId,
                        kind = kind,
                        seq = seq,
                        offset = 0,
                        text = fullText,
                        createdAt = createdAt,
                    ),
                )
            }
            return
        }
        if (!tracker.presented) {
            tracker.presented = true
            if (tracker.text.isNotEmpty()) {
                emitSync(
                    sub,
                    SyncEvent.StreamBaseline(
                        namespace = null,
                        sessionId = sessionId,
                        streamId = streamId,
                        kind = tracker.kind,
                        seq = seq,
                        offset = 0,
                        text = tracker.text,
                        createdAt = tracker.createdAt,
                    ),
                )
            }
        }
        if (tracker.kind != kind || !fullText.startsWith(tracker.text)) {
            sub.trackers[streamId] = StreamTracker(kind, fullText, charCount(fullText), seq, presented = true, createdAt = tracker.createdAt)
            emitSync(
                sub,
                SyncEvent.StreamBaseline(
                    namespace = null,
                    sessionId = sessionId,
                    streamId = streamId,
                    kind = kind,
                    seq = seq,
                    offset = 0,
                    text = fullText,
                    createdAt = tracker.createdAt,
                ),
            )
            return
        }
        if (fullText.length == tracker.text.length) return
        // Slice by UTF-16 length: the legacy window compares offsets in UTF-16
        // code units while the core counts Unicode scalars.
        val offset = tracker.text.length
        val delta = fullText.substring(offset)
        tracker.text = fullText
        tracker.charCount = charCount(fullText)
        tracker.revision = seq
        emitSync(
            sub,
            SyncEvent.StreamDelta(
                namespace = null,
                sessionId = sessionId,
                streamId = streamId,
                kind = kind,
                seq = seq,
                offset = offset,
                delta = delta,
            ),
        )
    }

    private suspend fun applySettledPayload(
        sub: Sub,
        sessionId: String,
        payload: JsonObject,
        eventSeq: Long,
        timestamp: Long,
    ) {
        val stream = payload.obj("stream") ?: return
        val streamId = stream.nonEmpty("streamId") ?: return
        val kind = normalizeStreamKind(stream.text("kind"))
        val settledKey = "$kind:$streamId"
        val previous = sub.settledStreams[settledKey]
        if (previous != null && eventSeq > 0 && eventSeq <= previous) {
            sub.trackers.remove(streamId)
            return
        }
        if (eventSeq > 0) sub.settledStreams[settledKey] = eventSeq
        val finalText = payload.text("finalText") ?: ""
        val itemId = payload.nonEmpty("itemId")
        val supersedes = payload.nonEmpty("supersedesStreamId")
        settleStream(sub, sessionId, kind, streamId, finalText, itemId, supersedes, eventSeq, timestamp)
    }

    private suspend fun settleStream(
        sub: Sub,
        sessionId: String,
        kind: String,
        streamId: String,
        finalText: String,
        itemId: String?,
        supersedesStreamId: String?,
        seq: Long,
        timestamp: Long,
    ) {
        val settledKey = "$kind:$streamId"
        if (seq > 0) {
            sub.settledStreams[settledKey] = seq
        }
        if (kind == "text") {
            emitSettledAssistantMessage(sub, sessionId, streamId, itemId, finalText, seq, timestamp)
        }
        sub.trackers.remove(streamId)
        if (!supersedesStreamId.isNullOrEmpty() && supersedesStreamId != streamId) {
            val superseded = sub.trackers.remove(supersedesStreamId)
            sub.settledStreams["$kind:$supersedesStreamId"] = seq
            if (superseded != null) {
                emitSync(
                    sub,
                    SyncEvent.StreamEnd(
                        namespace = null,
                        sessionId = sessionId,
                        streamId = supersedesStreamId,
                        kind = superseded.kind,
                        finalText = if (superseded.kind == "reasoning") superseded.text else null,
                        reason = "completed",
                    ),
                )
            }
        }
        emitSync(
            sub,
            SyncEvent.StreamEnd(
                namespace = null,
                sessionId = sessionId,
                streamId = streamId,
                kind = kind,
                // The settled row is delivered as `message-received` (its
                // envelope carries the streamId marker, superseding the live
                // row), so the stream itself closes without a final row.
                finalText = if (kind == "reasoning") finalText else null,
                reason = "completed",
            ),
        )
    }

    private suspend fun settleOpenStreams(sub: Sub, sessionId: String, eventSeq: Long, timestamp: Long) {
        if (sub.trackers.isEmpty()) return
        for ((streamId, tracker) in sub.trackers.toList()) {
            val kind = tracker.kind
            if (kind == "text") {
                val found = viewMessage(sessionId, itemId = null, streamId = streamId)
                if (found != null) {
                    emitMessageReceived(sub, sessionId, found, eventSeq)
                } else if (tracker.text.isNotEmpty()) {
                    emitSettledAssistantMessage(sub, sessionId, streamId, null, tracker.text, eventSeq, timestamp)
                }
            }
            sub.trackers.remove(streamId)
            sub.settledStreams["$kind:$streamId"] = eventSeq
            emitSync(
                sub,
                SyncEvent.StreamEnd(
                    namespace = null,
                    sessionId = sessionId,
                    streamId = streamId,
                    kind = kind,
                    finalText = if (kind == "reasoning") tracker.text else null,
                    reason = "completed",
                ),
            )
        }
    }

    private suspend fun emitSettledAssistantMessage(
        sub: Sub,
        sessionId: String,
        streamId: String,
        itemId: String?,
        finalText: String,
        seq: Long,
        timestamp: Long,
    ) {
        val found = viewMessage(sessionId, itemId = itemId, streamId = streamId)
        if (found != null) {
            emitMessageReceived(sub, sessionId, found, seq)
            return
        }
        if (finalText.isEmpty() && itemId == null) return
        val raw = buildJsonObject {
            put("id", itemId ?: streamId)
            put("role", "assistant")
            put("kind", "message")
            put("text", finalText)
            put("streamId", streamId)
            if (seq > 0) put("seq", seq)
            put("timestamp", timestamp)
        }
        emitMessageReceived(sub, sessionId, raw, seq)
    }

    private fun emitMessageReceived(sub: Sub, sessionId: String, rawMessage: JsonObject, revision: Long) {
        val projected = CoreMessageProjection.projectCoreMessage(
            rawMessage,
            CoreProjection.ProjectionContext(now = now()),
        )
        val message: DecryptedMessage = if (revision > 0) projected.copy(contentRevision = revision) else projected
        emitSync(sub, SyncEvent.MessageReceived(namespace = null, sessionId = sessionId, message = message))
    }

    private suspend fun emitUserMessageEcho(sub: Sub, sessionId: String, itemId: String, text: String) {
        val found = viewMessage(sessionId, itemId = itemId, streamId = null)
        if (found != null) {
            emitMessageReceived(sub, sessionId, found, 0L)
            return
        }
        val raw = buildJsonObject {
            put("id", itemId)
            put("role", "user")
            put("kind", "message")
            put("text", text)
            put("localId", itemId)
            put("timestamp", now())
        }
        emitMessageReceived(sub, sessionId, raw, 0L)
    }

    /** Find a timeline message in the session view by item id or stream id. */
    private suspend fun viewMessage(sessionId: String, itemId: String?, streamId: String?): JsonObject? {
        val view = currentView(sessionId) ?: return null
        val messages = view.messages
        if (!itemId.isNullOrEmpty()) {
            messages.firstOrNull { it.nonEmpty("id") == itemId }?.let { return it }
        }
        if (!streamId.isNullOrEmpty()) {
            messages.lastOrNull { it.nonEmpty("streamId") == streamId }?.let { return it }
        }
        return null
    }

    private suspend fun viewStreamText(sessionId: String, streamId: String): Pair<String, String>? {
        val view = currentView(sessionId) ?: return null
        val stream = view.streams.firstOrNull { it.nonEmpty("streamId") == streamId } ?: return null
        return normalizeStreamKind(stream.text("kind")) to (stream.text("text") ?: "")
    }

    private suspend fun currentView(sessionId: String): CoreProjection.NormalizedSessionView? {
        val raw = runCatching { core.sessionViewJson(sessionId) }.getOrNull() ?: return null
        return parseObjectOrNull(raw)?.let { CoreProjection.normalizeSessionView(it) }
    }

    private suspend fun resyncTrackersFromView(sub: Sub, sessionId: String, announce: Boolean) {
        val view = currentView(sessionId)
        val viewStreams = view?.streams.orEmpty().filter { it.nonEmpty("streamId") != null }
        val viewIds = viewStreams.mapNotNull { it.nonEmpty("streamId") }.toSet()
        for ((streamId, tracker) in sub.trackers.toList()) {
            if (streamId in viewIds) continue
            sub.trackers.remove(streamId)
            if (announce) {
                emitSync(
                    sub,
                    SyncEvent.StreamEnd(
                        namespace = null,
                        sessionId = sessionId,
                        streamId = streamId,
                        kind = tracker.kind,
                        finalText = null,
                        reason = "resync",
                    ),
                )
            }
        }
        val nowMs = now()
        for (stream in viewStreams) {
            val streamId = stream.nonEmpty("streamId") ?: continue
            val kind = normalizeStreamKind(stream.text("kind"))
            val text = stream.text("text") ?: ""
            val revision = stream.long("revision") ?: 0L
            val existing = sub.trackers[streamId]
            val createdAt = existing?.createdAt ?: nowMs
            if (announce) {
                if (existing == null || existing.text != text || existing.kind != kind) {
                    sub.trackers[streamId] = StreamTracker(kind, text, charCount(text), revision, presented = true, createdAt = createdAt)
                    emitSync(
                        sub,
                        SyncEvent.StreamBaseline(
                            namespace = null,
                            sessionId = sessionId,
                            streamId = streamId,
                            kind = kind,
                            seq = revision,
                            offset = 0,
                            text = text,
                            createdAt = createdAt,
                        ),
                    )
                } else {
                    existing.revision = revision
                    existing.presented = true
                }
            } else {
                sub.trackers[streamId] = StreamTracker(kind, text, charCount(text), revision, presented = false, createdAt = createdAt)
            }
        }
    }

    // ---------------------------------------------------------- prompt events --

    private fun handlePromptEvent(
        sub: Sub,
        sessionId: String,
        type: String,
        payload: JsonObject,
        timestamp: Long,
    ) {
        val localId = payload.nonEmpty("localId") ?: payload.nonEmpty("clientMessageId") ?: return
        when (type) {
            "prompt.consumed", "prompt.steered" -> emitSync(
                sub,
                SyncEvent.MessagesConsumed(
                    namespace = null,
                    sessionId = sessionId,
                    localIds = listOf(localId),
                    invokedAt = timestamp,
                    steered = type == "prompt.steered",
                ),
            )
            "prompt.indeterminate" -> emitSync(
                sub,
                SyncEvent.MessagesIndeterminate(namespace = null, sessionId = sessionId, localIds = listOf(localId)),
            )
            "prompt.cancelled" -> emitSync(
                sub,
                SyncEvent.MessageCancelled(namespace = null, sessionId = sessionId, messageId = localId, localId = localId),
            )
            "prompt.requeued" -> emitSync(
                sub,
                SyncEvent.MessagesRequeued(namespace = null, sessionId = sessionId, localIds = listOf(localId)),
            )
            "prompt.delivery_verified" -> {
                val verdict = payload.nonEmpty("verdict") ?: "unknown"
                val state = when (verdict) {
                    "invoked", "held", "absent", "lost", "unknown" -> verdict
                    else -> "unknown"
                }
                emitSync(
                    sub,
                    SyncEvent.DeliveryVerified(
                        namespace = null,
                        sessionId = sessionId,
                        verdicts = listOf(SyncEvent.DeliveryVerified.Verdict(localId = localId, state = state)),
                    ),
                )
            }
        }
    }

    private fun handlePromptWaitEvent(sub: Sub, sessionId: String, payload: JsonObject, timestamp: Long) {
        val waiting = payload.bool("waiting") == true
        val wait = if (waiting) {
            val reason = payload.nonEmpty("reason") ?: "agent_turn"
            PromptWait(
                reason = reason,
                since = payload.long("since") ?: timestamp,
                turnStartedAt = payload.long("turnStartedAt"),
                lastProgressAt = payload.long("lastProgressAt"),
                attempts = payload.long("attempts")?.toInt(),
                machineBusy = payload.long("machineBusy")?.toInt(),
                machineCapacity = payload.long("machineCapacity")?.toInt(),
            )
        } else {
            null
        }
        emitSync(sub, SyncEvent.PromptWaitChanged(namespace = null, sessionId = sessionId, wait = wait))
    }
}

private const val SEEN_EVENT_LIMIT = 1024

private fun normalizeStreamKind(raw: String?): String =
    if (raw == "reasoning" || raw == "thinking") "reasoning" else "text"

private fun charCount(text: String): Int = text.codePointCount(0, text.length)

private fun parseObjectOrNull(raw: String?): JsonObject? =
    raw?.let { runCatching { Json.parseToJsonElement(it) as? JsonObject }.getOrNull() }

private fun JsonObject.text(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content

private fun JsonObject.nonEmpty(key: String): String? = text(key)?.takeIf { it.isNotEmpty() }

private fun JsonObject.long(key: String): Long? = (this[key] as? JsonPrimitive)?.longOrNull

private fun JsonObject.bool(key: String): Boolean? = (this[key] as? JsonPrimitive)?.booleanOrNull

private fun JsonObject.obj(key: String): JsonObject? = this[key] as? JsonObject

private fun JsonObject.array(key: String): JsonArray? = this[key] as? JsonArray
