@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package app.berry.data.core

import app.berry.data.sse.ConnectionState
import app.berry.data.sse.DisconnectReason
import app.berry.data.sse.EngineEvent
import app.berry.data.sse.SseSubscriptionKey
import app.berry.protocol.wire.SyncEvent
import app.berry.protocol.wire.hasExplicitNullInvokedAt
import app.berry.uniffi.BerryCoreNotification
import app.berry.uniffi.CoreStreamSource
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import org.junit.After
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * JVM tests for [CoreHubStream] over a fake [CoreStreamSource] (no Rust core
 * required): handshake/connection state, live stream synthesis with UTF-16
 * offsets, settled messages, state-change mapping, prompt/queue events,
 * global machine/bot notices, gap signals and synthetic publishes.
 */
class CoreHubStreamTest {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    @After
    fun tearDown() {
        scope.cancel()
    }

    private fun obj(text: String): JsonObject = Json.parseToJsonElement(text).jsonObject

    private class FakeStreamSource : CoreStreamSource {
        override val notifications = MutableSharedFlow<BerryCoreNotification>(extraBufferCapacity = 128)
        override val connectionStatus = MutableStateFlow("disconnected")
        val calls = ArrayList<String>()
        val views = LinkedHashMap<String, JsonObject>()

        suspend fun awaitCollector() {
            notifications.subscriptionCount.first { it > 0 }
        }

        override suspend fun sessionViewJson(sessionId: String): String? = views[sessionId]?.toString()

        override suspend fun syncFromSnapshotLightJson(sessionId: String): String {
            calls.add("sync:$sessionId")
            return "{}"
        }

        override suspend fun openSession(sessionId: String, afterEpoch: Long?, afterSeq: Long?): String {
            calls.add("open:$sessionId")
            return "{}"
        }

        override suspend fun subscribeNamespace(namespace: String?) {
            calls.add("subscribe-ns")
        }

        override suspend fun unsubscribeNamespace() {
            calls.add("unsubscribe-ns")
        }

        override suspend fun reconnectNow() {
            calls.add("reconnect")
        }

        override suspend fun connectPersistent() {
            calls.add("connect")
        }

        override suspend fun closeSession(sessionId: String) {
            calls.add("close:$sessionId")
        }

        override suspend fun setVisibility(visible: Boolean) {
            calls.add("visibility:$visible")
        }
    }

    private class Harness(val stream: CoreHubStream, val source: FakeStreamSource, val events: Channel<EngineEvent>) {
        suspend fun next(): EngineEvent = withTimeout(5_000) { events.receive() }

        suspend fun nextSync(): SyncEvent {
            val event = next()
            assertIs<EngineEvent.Sync>(event)
            return event.event
        }

        fun drain(): List<EngineEvent> {
            val out = ArrayList<EngineEvent>()
            while (true) {
                val result = events.tryReceive()
                out.add(result.getOrNull() ?: break)
            }
            return out
        }
    }

    private var harness: Harness? = null

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    private suspend fun awaitEventCollector(stream: CoreHubStream, key: SseSubscriptionKey) {
        withTimeout(5_000) {
            var count = stream.eventCollectorCount(key)
            while (count == 0) {
                kotlinx.coroutines.yield()
                count = stream.eventCollectorCount(key)
            }
        }
    }

    private suspend fun open(key: SseSubscriptionKey, connected: Boolean = true): Harness {
        val source = FakeStreamSource()
        if (connected) source.connectionStatus.value = "connected"
        val stream = CoreHubStream(
            core = source,
            scope = scope,
            now = { 10_000L },
            uptimeMs = { 500L },
        )
        val events = Channel<EngineEvent>(Channel.UNLIMITED)
        scope.launch { stream.events(key).collect { events.send(it) } }
        awaitEventCollector(stream, key)
        stream.subscribe(key)
        source.awaitCollector()
        val h = Harness(stream, source, events)
        harness = h
        return h
    }

    private fun eventNotification(sessionId: String, event: JsonObject, changes: JsonArray): BerryCoreNotification {
        val payload = buildJsonObject {
            put("type", "event")
            put("sessionId", sessionId)
            put("event", event)
            put("changes", changes)
        }
        return BerryCoreNotification("event", payload.toString())
    }

    private fun berryEvent(
        type: String,
        seq: Long,
        payload: JsonObject,
        epoch: Long = 1,
        timestamp: Long = 2_000,
        sessionId: String = "s1",
    ): JsonObject = buildJsonObject {
        put("eventId", "ev-$seq")
        put("sessionId", sessionId)
        put("epoch", epoch)
        put("seq", seq)
        put("timestamp", timestamp)
        put("payload", buildJsonObject {
            put("type", type)
            payload.forEach { (key, value) -> put(key, value) }
        })
    }

    private fun sessionView(
        streams: String = "[]",
        messages: String = "[]",
    ): JsonObject = obj(
        """{"sessionId":"s1","epoch":1,"cursor":0,"lastSeq":9,"title":"Chat","state":"idle",""" +
            """"mode":{},"needsResync":false,"messages":$messages,"streams":$streams,"tools":[],""" +
            """"pendingPermissions":[],"questions":[],"plan":null,"goal":null,"goalCommands":[],""" +
            """"workflows":[],"background":[],"subagents":[],"usage":null,"usageRoundSummaries":[],""" +
            """"rateLimit":null,"activeTurn":null,"turns":[],"errors":[],"notices":[],"compactions":[],""" +
            """"prompts":[],"waiting":null,"images":[],"diffs":[],"status":null}""",
    )

    private suspend fun awaitState(h: Harness, key: SseSubscriptionKey, predicate: (ConnectionState) -> Boolean) {
        withTimeout(5_000) { h.stream.connectionState(key).first(predicate) }
    }

    @Test
    fun sessionSubscribeOpensCoreSessionThenEmitsHandshakeAndInFlightBaseline() = runBlocking {
        val source = FakeStreamSource()
        source.connectionStatus.value = "connected"
        source.views["s1"] = sessionView(streams = """[{"streamId":"st-1","kind":"text","text":"Hello","revision":3}]""")
        val stream = CoreHubStream(core = source, scope = scope, now = { 10_000L }, uptimeMs = { 500L })
        val events = Channel<EngineEvent>(Channel.UNLIMITED)
        val key = SseSubscriptionKey.Session("s1")
        scope.launch { stream.events(key).collect { events.send(it) } }
        awaitEventCollector(stream, key)
        stream.subscribe(key)
        source.awaitCollector()
        val h = Harness(stream, source, events)

        val handshake = assertIs<EngineEvent.Handshake>(h.next())
        assertEquals(EngineEvent.Resume.Ok, handshake.resume)
        assertTrue(handshake.subscriptionId?.startsWith("core:session:s1:") == true)
        val baseline = assertIs<SyncEvent.StreamBaseline>(h.nextSync())
        assertEquals("st-1", baseline.streamId)
        assertEquals("text", baseline.kind)
        assertEquals("Hello", baseline.text)
        assertEquals(0, baseline.offset)
        assertEquals(3L, baseline.seq)
        assertTrue(source.calls.containsAll(listOf("sync:s1", "open:s1")))
        awaitState(h, key) { it.phase == ConnectionState.Phase.Connected }
    }

    @Test
    fun globalSubscribeConnectsAndShakesHands() = runBlocking {
        val h = open(SseSubscriptionKey.Global, connected = false)
        withTimeout(5_000) { while (!h.source.calls.contains("connect")) kotlinx.coroutines.yield() }
        assertTrue(h.source.calls.contains("subscribe-ns"))
        h.source.connectionStatus.value = "connected"
        val handshake = assertIs<EngineEvent.Handshake>(h.next())
        assertEquals(EngineEvent.Resume.Ok, handshake.resume)
        assertEquals("core:global:1", handshake.subscriptionId)
        awaitState(h, SseSubscriptionKey.Global) { it.phase == ConnectionState.Phase.Connected }
    }

    @Test
    fun liveDeltaSlicesByUtf16ThenSettledMessageSupersedesStream() = runBlocking {
        val source = FakeStreamSource()
        source.connectionStatus.value = "connected"
        source.views["s1"] = sessionView(
            streams = """[{"streamId":"st-1","kind":"text","text":"Hi 😀","revision":1}]""",
            messages = """[{"id":"m1","role":"assistant","kind":"message","text":"Hi 😀 there","seq":7,"timestamp":2_000,"streamId":"st-1"}]""",
        )
        val stream = CoreHubStream(core = source, scope = scope, now = { 10_000L }, uptimeMs = { 500L })
        val key = SseSubscriptionKey.Session("s1")
        val events = Channel<EngineEvent>(Channel.UNLIMITED)
        scope.launch { stream.events(key).collect { events.send(it) } }
        awaitEventCollector(stream, key)
        stream.subscribe(key)
        source.awaitCollector()
        val h = Harness(stream, source, events)
        assertIs<EngineEvent.Handshake>(h.next())
        val baseline = assertIs<SyncEvent.StreamBaseline>(h.nextSync())
        assertEquals("Hi 😀", baseline.text)

        // "Hi 😀" is 4 Unicode scalars but 5 UTF-16 code units; the core counts scalars.
        source.views["s1"] = sessionView(
            streams = """[{"streamId":"st-1","kind":"text","text":"Hi 😀 there","revision":2}]""",
            messages = """[{"id":"m1","role":"assistant","kind":"message","text":"Hi 😀 there","seq":7,"timestamp":2_000,"streamId":"st-1"}]""",
        )
        source.notifications.tryEmit(
            eventNotification(
                "s1",
                berryEvent(
                    "message.delta",
                    seq = 8,
                    payload = obj(
                        """{"stream":{"streamId":"st-1","kind":"text"},"offset":10,"revision":2,"delta":" there"}""",
                    ),
                ),
                buildJsonArray {
                    add(
                        obj(
                            """{"type":"stream_delta","sessionId":"s1","streamId":"st-1","kind":"text","offset":10,"delta":" there","revision":2}""",
                        ),
                    )
                },
            ),
        )
        val delta = assertIs<SyncEvent.StreamDelta>(h.nextSync())
        assertEquals("st-1", delta.streamId)
        assertEquals(5, delta.offset)
        assertEquals(" there", delta.delta)
        assertEquals("text", delta.kind)

        source.notifications.tryEmit(
            eventNotification(
                "s1",
                berryEvent(
                    "message.settled",
                    seq = 9,
                    payload = obj(
                        """{"stream":{"streamId":"st-1","kind":"text"},"itemId":"m1","finalText":"Hi 😀 there"}""",
                    ),
                ),
                buildJsonArray {
                    add(obj("""{"type":"stream_removed","sessionId":"s1","streamId":"st-1"}"""))
                    add(
                        obj(
                            """{"type":"message_settled","sessionId":"s1","itemId":"m1","kind":"message","text":"Hi 😀 there","streamId":"st-1","supersedesStreamId":null}""",
                        ),
                    )
                },
            ),
        )
        val received = assertIs<SyncEvent.MessageReceived>(h.nextSync())
        assertEquals("m1", received.message.id)
        assertEquals(9L, received.message.contentRevision)
        // Output envelope carries the streamId marker the window uses to supersede the live row.
        val content = received.message.content as JsonObject
        val payload = (content["content"] as JsonObject)["data"] as JsonObject
        assertEquals("st-1", payload["streamId"].toString().trim('"'))
        val end = assertIs<SyncEvent.StreamEnd>(h.nextSync())
        assertEquals("st-1", end.streamId)
        assertEquals("text", end.kind)
        assertNull(end.finalText)
        assertEquals("completed", end.reason)
    }

    @Test
    fun stateChangesMapSnapshotDeltaWaitAndRemoved() = runBlocking {
        val h = open(SseSubscriptionKey.Session("s1"))
        assertIs<EngineEvent.Handshake>(h.next())
        val changes = buildJsonArray {
            add(obj("""{"type":"stream_snapshot","sessionId":"s1","streamId":"st-2","kind":"reasoning","text":"Think","revision":1}"""))
            add(obj("""{"type":"stream_delta","sessionId":"s1","streamId":"st-2","kind":"reasoning","offset":8,"delta":"ing","revision":2}"""))
            add(obj("""{"type":"wait_changed","sessionId":"s1","waiting":true,"reason":"agent_turn"}"""))
            add(obj("""{"type":"stream_removed","sessionId":"s1","streamId":"st-2"}"""))
        }
        h.source.notifications.tryEmit(BerryCoreNotification("state_changes", changes.toString()))
        val first = assertIs<SyncEvent.StreamBaseline>(h.nextSync())
        assertEquals("st-2", first.streamId)
        assertEquals("reasoning", first.kind)
        assertEquals("Think", first.text)
        val second = assertIs<SyncEvent.StreamDelta>(h.nextSync())
        assertEquals("st-2", second.streamId)
        assertEquals(5, second.offset)
        assertEquals("ing", second.delta)
        assertEquals("reasoning", second.kind)
        val wait = assertIs<SyncEvent.PromptWaitChanged>(h.nextSync())
        assertEquals("agent_turn", wait.wait?.reason)
        assertEquals(10_000L, wait.wait?.since)
        val end = assertIs<SyncEvent.StreamEnd>(h.nextSync())
        assertEquals("st-2", end.streamId)
        assertEquals("reasoning", end.kind)
        assertNull(end.finalText)
    }

    @Test
    fun promptEventsMapToQueueDeliveryAndWaitEvents() = runBlocking {
        val h = open(SseSubscriptionKey.Session("s1"))
        assertIs<EngineEvent.Handshake>(h.next())
        suspend fun emit(type: String, payload: String, seq: Long, timestamp: Long = 3_000) {
            h.source.notifications.tryEmit(eventNotification("s1", berryEvent(type, seq, obj(payload), timestamp = timestamp), buildJsonArray {}))
        }
        emit("prompt.consumed", """{"localId":"l1","clientMessageId":"l1"}""", seq = 1, timestamp = 3_000)
        val consumed = assertIs<SyncEvent.MessagesConsumed>(h.nextSync())
        assertEquals(listOf("l1"), consumed.localIds)
        assertEquals(3_000L, consumed.invokedAt)

        emit("prompt.steered", """{"localId":"l2"}""", seq = 2, timestamp = 3_100)
        val steered = assertIs<SyncEvent.MessagesConsumed>(h.nextSync())
        assertEquals(true, steered.steered)
        assertEquals(listOf("l2"), steered.localIds)
        assertEquals(3_100L, steered.invokedAt)

        emit("prompt.indeterminate", """{"clientMessageId":"l3"}""", seq = 3)
        val indeterminate = assertIs<SyncEvent.MessagesIndeterminate>(h.nextSync())
        assertEquals(listOf("l3"), indeterminate.localIds)

        emit("prompt.cancelled", """{"localId":"l4","reason":"user"}""", seq = 4)
        val cancelled = assertIs<SyncEvent.MessageCancelled>(h.nextSync())
        assertEquals("l4", cancelled.messageId)
        assertEquals("l4", cancelled.localId)

        emit("prompt.requeued", """{"localId":"l5"}""", seq = 5)
        val requeued = assertIs<SyncEvent.MessagesRequeued>(h.nextSync())
        assertEquals(listOf("l5"), requeued.localIds)

        emit("prompt.delivery_verified", """{"localId":"l6","verdict":"held"}""", seq = 6)
        val verified = assertIs<SyncEvent.DeliveryVerified>(h.nextSync())
        assertEquals("l6", verified.verdicts.single().localId)
        assertEquals("held", verified.verdicts.single().state)

        emit("prompt.wait_changed", """{"waiting":true,"reason":"awaiting_user","since":4200}""", seq = 7)
        val waiting = assertIs<SyncEvent.PromptWaitChanged>(h.nextSync())
        assertEquals("awaiting_user", waiting.wait?.reason)
        assertEquals(4_200L, waiting.wait?.since)

        emit("prompt.wait_changed", """{"waiting":false}""", seq = 8)
        val cleared = assertIs<SyncEvent.PromptWaitChanged>(h.nextSync())
        assertNull(cleared.wait)
    }

    @Test
    fun queuedUserEchoProjectsTheViewMessageAsQueued() = runBlocking {
        val h = open(SseSubscriptionKey.Session("s1"))
        assertIs<EngineEvent.Handshake>(h.next())
        h.source.views["s1"] = sessionView(
            messages = """[{"id":"l1","role":"user","kind":"message","text":"hi there","localId":"l1","timestamp":1_500}]""",
        )
        h.source.notifications.tryEmit(
            eventNotification(
                "s1",
                berryEvent("prompt.queued", seq = 2, payload = obj("""{"clientMessageId":"l1","localId":"l1","text":"hi there"}""")),
                buildJsonArray { add(obj("""{"type":"user_message","sessionId":"s1","itemId":"l1","text":"hi there"}""")) },
            ),
        )
        val received = assertIs<SyncEvent.MessageReceived>(h.nextSync())
        assertEquals("l1", received.message.id)
        assertEquals("l1", received.message.localId)
        assertTrue(received.message.hasExplicitNullInvokedAt)
        assertEquals("user", (received.message.content as JsonObject)["role"].toString().trim('"'))
    }

    @Test
    fun globalNoticesMapMachinesAndBots() = runBlocking {
        val h = open(SseSubscriptionKey.Global)
        assertIs<EngineEvent.Handshake>(h.next())
        h.source.notifications.tryEmit(
            BerryCoreNotification(
                "machines_changed",
                """{"type":"machines_changed","machines":[{"machineId":"m1"},{"machineId":"m2"}]}""",
            ),
        )
        val m1 = assertIs<SyncEvent.MachineUpdated>(h.nextSync())
        assertEquals("m1", m1.machineId)
        val m2 = assertIs<SyncEvent.MachineUpdated>(h.nextSync())
        assertEquals("m2", m2.machineId)
        h.source.notifications.tryEmit(
            BerryCoreNotification(
                "bots_changed",
                """{"type":"bots_changed","changes":[{"botId":"b1","sessionId":"s9","itemIds":["i1","i2"]}]}""",
            ),
        )
        val bot = assertIs<SyncEvent.BotsChanged>(h.nextSync())
        assertEquals("b1", bot.botId)
        val items = assertIs<SyncEvent.BotItemsChanged>(h.nextSync())
        assertEquals("b1", items.botId)
        assertEquals("s9", items.sessionId)
        assertNull(items.itemId)
    }

    @Test
    fun disconnectPublishesOutageAndReconnectEmitsGapHandshake() = runBlocking {
        val source = FakeStreamSource()
        source.connectionStatus.value = "connected"
        source.views["s1"] = sessionView()
        val stream = CoreHubStream(core = source, scope = scope, now = { 10_000L }, uptimeMs = { 700L })
        val key = SseSubscriptionKey.Session("s1")
        val events = Channel<EngineEvent>(Channel.UNLIMITED)
        scope.launch { stream.events(key).collect { events.send(it) } }
        awaitEventCollector(stream, key)
        stream.subscribe(key)
        source.awaitCollector()
        val h = Harness(stream, source, events)
        assertIs<EngineEvent.Handshake>(h.next())

        source.connectionStatus.value = "disconnected"
        val outageState = withTimeout(5_000) {
            stream.connectionState(key).first { it.phase == ConnectionState.Phase.Backoff }
        }
        assertEquals(700L, outageState.outageStartedAtUptimeMs)
        assertEquals(DisconnectReason.TransportError, outageState.lastFailure?.reason)

        source.views["s1"] = sessionView(streams = """[{"streamId":"st-x","kind":"text","text":"abc","revision":2}]""")
        source.connectionStatus.value = "connected"
        val gap = assertIs<EngineEvent.Handshake>(h.next())
        assertEquals(EngineEvent.Resume.Gap, gap.resume)
        val baseline = assertIs<SyncEvent.StreamBaseline>(h.nextSync())
        assertEquals("st-x", baseline.streamId)
        assertEquals("abc", baseline.text)
        val connected = withTimeout(5_000) {
            stream.connectionState(key).first { it.phase == ConnectionState.Phase.Connected && it.outageStartedAtUptimeMs == null }
        }
        assertNull(connected.lastFailure)
    }

    @Test
    fun desyncAndSnapshotAppliedAskForWindowTailCatchUp() = runBlocking {
        var uptime = 1_000L
        val source = FakeStreamSource()
        source.connectionStatus.value = "connected"
        source.views["s1"] = sessionView(streams = """[{"streamId":"st-1","kind":"text","text":"ab","revision":1}]""")
        val stream = CoreHubStream(core = source, scope = scope, now = { 10_000L }, uptimeMs = { uptime })
        val key = SseSubscriptionKey.Session("s1")
        val events = Channel<EngineEvent>(Channel.UNLIMITED)
        scope.launch { stream.events(key).collect { events.send(it) } }
        awaitEventCollector(stream, key)
        stream.subscribe(key)
        source.awaitCollector()
        val h = Harness(stream, source, events)
        assertIs<EngineEvent.Handshake>(h.next())
        assertIs<SyncEvent.StreamBaseline>(h.nextSync())

        // Offset mismatch: the core emits stream_desync + needs_resync, no stream_delta.
        source.notifications.tryEmit(
            eventNotification(
                "s1",
                berryEvent("message.delta", seq = 5, payload = obj("""{"stream":{"streamId":"st-1","kind":"text"},"offset":99,"delta":"zz"}""")),
                buildJsonArray {
                    add(obj("""{"type":"stream_desync","sessionId":"s1","streamId":"st-1"}"""))
                    add(obj("""{"type":"needs_resync","sessionId":"s1","reason":"stream_offset_mismatch:st-1:expected_2_got_99"}"""))
                },
            ),
        )
        val gap1 = assertIs<EngineEvent.WindowGap>(h.next())
        assertEquals("s1", gap1.sessionId)
        // Throttled within the interval.
        uptime = 1_100L
        source.notifications.tryEmit(
            eventNotification(
                "s1",
                berryEvent("message.delta", seq = 6, payload = obj("""{"stream":{"streamId":"st-1","kind":"text"},"offset":100,"delta":"q"}""")),
                buildJsonArray { add(obj("""{"type":"stream_desync","sessionId":"s1","streamId":"st-1"}""")) },
            ),
        )
        // A snapshot applied closes live rows, re-seeds trackers and asks at once.
        source.notifications.tryEmit(
            BerryCoreNotification(
                "state_changes",
                buildJsonArray {
                    add(obj("""{"type":"snapshot_applied","sessionId":"s1","epoch":2}"""))
                }.toString(),
            ),
        )
        val end = assertIs<SyncEvent.StreamEnd>(h.nextSync())
        assertEquals("st-1", end.streamId)
        assertEquals("resync", end.reason)
        val gap2 = assertIs<EngineEvent.WindowGap>(h.next())
        assertEquals("s1", gap2.sessionId)
    }

    @Test
    fun publishDeliversSyntheticEventOnlyToTheSessionPipe() = runBlocking {
        val source = FakeStreamSource()
        source.connectionStatus.value = "connected"
        source.views["s1"] = sessionView()
        val stream = CoreHubStream(core = source, scope = scope, now = { 10_000L }, uptimeMs = { 500L })
        val sessionKey = SseSubscriptionKey.Session("s1")
        val globalKey = SseSubscriptionKey.Global
        val sessionEvents = Channel<EngineEvent>(Channel.UNLIMITED)
        val globalEvents = Channel<EngineEvent>(Channel.UNLIMITED)
        scope.launch { stream.events(sessionKey).collect { sessionEvents.send(it) } }
        scope.launch { stream.events(globalKey).collect { globalEvents.send(it) } }
        awaitEventCollector(stream, sessionKey)
        awaitEventCollector(stream, globalKey)
        stream.subscribe(globalKey)
        stream.subscribe(sessionKey)
        source.awaitCollector()
        val sessionHarness = Harness(stream, source, sessionEvents)
        val globalHarness = Harness(stream, source, globalEvents)
        assertIs<EngineEvent.Handshake>(globalHarness.next())
        assertIs<EngineEvent.Handshake>(sessionHarness.next())

        stream.publish(
            "s1",
            SyncEvent.MessagesConsumed(sessionId = "s1", localIds = listOf("l1"), invokedAt = 10_000L),
        )
        val consumed = assertIs<SyncEvent.MessagesConsumed>(sessionHarness.nextSync())
        assertEquals(listOf("l1"), consumed.localIds)
        kotlinx.coroutines.delay(50)
        assertTrue(globalHarness.drain().isEmpty())
    }

    @Test
    fun unsubscribeClosesTheCoreSessionAndResetsState() = runBlocking {
        val h = open(SseSubscriptionKey.Session("s1"))
        assertIs<EngineEvent.Handshake>(h.next())
        val key = SseSubscriptionKey.Session("s1")
        h.stream.unsubscribe(key)
        awaitState(h, key) { it.phase == ConnectionState.Phase.Idle }
        withTimeout(5_000) { while (!h.source.calls.contains("close:s1")) kotlinx.coroutines.yield() }
        h.source.notifications.tryEmit(
            eventNotification("s1", berryEvent("prompt.consumed", seq = 1, payload = obj("""{"localId":"l9"}""")), buildJsonArray {}),
        )
        kotlinx.coroutines.delay(50)
        assertTrue(h.drain().isEmpty())
    }
}