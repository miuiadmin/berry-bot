@file:OptIn(ExperimentalCoroutinesApi::class)

package app.berry.data.store

import app.berry.data.sse.FakeSseTransport
import app.berry.data.sse.SseEngine
import app.berry.data.sse.SseSubscriptionKey
import app.berry.protocol.window.MessagePosition
import app.berry.protocol.window.MessageWindowState
import app.berry.protocol.window.PAGE_SIZE
import app.berry.protocol.window.asWindowMessage
import app.berry.protocol.wire.DecryptedMessage
import app.berry.protocol.wire.MessageContextResponse
import app.berry.protocol.wire.MessagesPage
import app.berry.data.api.MessagesApi
import kotlinx.coroutines.ExperimentalCoroutinesApi
import app.berry.data.api.MessagesQuery
import app.berry.protocol.wire.MessagesResponse
import app.berry.protocol.wire.OptionalField
import app.berry.protocol.wire.QueuedStateResponse
import app.berry.protocol.wire.RowHashEntry
import java.io.IOException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * The real pipe path end to end: an SSE `heartbeat` frame carrying
 * `data.timeline` on the active session subscription → [SseEngine]'s marker
 * hook → [HeartbeatTimelineRecovery] → the data-layer recovery step
 * (`recoverForTimelineStamp`, what HubGraph wires). The decisive case is the
 * **same-head edit**: the after-cursor catch-up legitimately sees nothing
 * new (same positions), and the row-hash reconcile still replaces the edited
 * row in place.
 */
class HeartbeatTimelineSseRecoveryTest {

    private val stamp1 = "a".repeat(32)
    private val stamp2 = "b".repeat(32)

    private fun heartbeatFrame(sessionId: String = "s-1", stamp: String? = null): String {
        val timeline = if (stamp == null) "" else ""","timeline":{"contract":1,"sessionId":"$sessionId","stamp":"$stamp"}"""
        return """{"type":"heartbeat","data":{"timestamp":1000$timeline}}"""
    }

    private fun row(id: String, seq: Long, at: Long, hash: String, text: String): DecryptedMessage = DecryptedMessage(
        id = id,
        seq = seq,
        createdAt = at,
        invokedAt = OptionalField.Present(at),
        rowHash = hash,
        content = buildJsonObject {
            put("role", "agent")
            put("content", buildJsonObject {
                put("type", "codex")
                put("data", buildJsonObject {
                    put("type", "message")
                    put("message", text)
                })
            })
        },
    )

    private fun page(
        direction: String,
        epoch: Long,
        messages: List<DecryptedMessage>,
        rowHashes: List<RowHashEntry>? = null,
        hasMore: Boolean = false,
    ): MessagesPage = MessagesPage(
        direction = direction,
        limit = PAGE_SIZE,
        epoch = epoch,
        reset = false,
        nextBeforeSeq = messages.firstOrNull()?.seq,
        nextBeforeAt = messages.firstOrNull()?.positionAt,
        nextAfterSeq = null,
        nextAfterAt = null,
        snapshotHeadSeq = messages.lastOrNull()?.seq,
        snapshotHeadAt = messages.lastOrNull()?.positionAt,
        hasMore = hasMore,
        rowHashes = rowHashes,
    )

    /** Scripted API: responses released one at a time; the next request can be made to fail. */
    private class ScriptedMessagesApi : MessagesApi {
        val requests = mutableListOf<MessagesQuery>()
        var failNext = false
        private val responses = Channel<MessagesResponse>(Channel.UNLIMITED)

        fun release(response: MessagesResponse) {
            check(responses.trySend(response).isSuccess)
        }

        override suspend fun getMessages(sessionId: String, query: MessagesQuery): MessagesResponse {
            requests += query
            if (failNext) {
                failNext = false
                throw IOException("hub unreachable")
            }
            return responses.receive()
        }

        override suspend fun getQueuedState(sessionId: String, localIds: List<String>) =
            QueuedStateResponse(emptyList(), emptyList())

        override suspend fun getMessageContext(sessionId: String, messageId: String): MessageContextResponse? = null
    }

    private fun initialWindow(sessionId: String = "s-1"): MessageWindowState = MessageWindowState(
        sessionId = sessionId,
        epoch = 1,
        hasMore = false,
        oldestPosition = MessagePosition(1000, 1),
        newestPosition = MessagePosition(1000, 1),
        verifiedThrough = MessagePosition(1000, 1),
        messages = listOf(row("m-1", 1, 1000, "h-1-old", "original").asWindowMessage()),
    )

    /** The hub's answer to the catch-up: nothing appended after the cursor. */
    private fun emptyAfterPage() = MessagesResponse(emptyList(), page("after", 1, emptyList()))

    /** The manifest: the same head row, edited in place (new hash, same position). */
    private fun editedManifest() = MessagesResponse(
        emptyList(),
        page("latest", 1, emptyList(), rowHashes = listOf(RowHashEntry("m-1", "h-1-new"))),
    )

    private fun editedRow() = row("m-1", 1, 1000, "h-1-new", "edited")

    private fun editedByIdsPage() = MessagesResponse(listOf(editedRow()), page("latest", 1, listOf(editedRow())))

    /** The pipe + recovery wiring, shaped exactly like HubGraph's. */
    private class Wired(
        val transport: FakeSseTransport,
        val engine: SseEngine,
        val recovery: HeartbeatTimelineRecovery,
        val api: ScriptedMessagesApi,
        val store: MessageWindowStore,
    )

    private fun TestScope.wire(
        api: ScriptedMessagesApi,
        store: MessageWindowStore,
        isForeground: () -> Boolean = { true },
    ): Wired {
        val recovery = HeartbeatTimelineRecovery(
            scope = backgroundScope,
            recover = { store.recoverForTimelineStamp(isForeground = isForeground) },
        )
        val transport = FakeSseTransport()
        return Wired(
            transport = transport,
            engine = SseEngine(
                baseUrlProvider = { "https://hub.test" },
                transport = transport,
                tokenProvider = { _ -> "cred-1" },
                scope = backgroundScope,
                nowMs = { testScheduler.currentTime },
                onHeartbeatTimeline = recovery::onTimelineMarker,
                onUnsubscribed = { key -> recovery.onUnsubscribed(key) },
            ),
            recovery = recovery,
            api = api,
            store = store,
        )
    }

    private suspend fun Wired.openSessionPipe(sessionId: String = "s-1"): FakeSseTransport.FakeConnection {
        engine.subscribe(SseSubscriptionKey.Session(sessionId))
        val connection = transport.opened.receive()
        connection.handshake()
        return connection
    }

    @Test
    fun `a heartbeat cannot acknowledge an older in-flight reconciliation`() = runTest {
        val api = ScriptedMessagesApi()
        val store = MessageWindowStore("s-1", api, backgroundScope, initialState = initialWindow())
        val wired = wire(api, store)
        val connection = wired.openSessionPipe()
        backgroundScope.launch { store.recoverAfterGapResume() }
        runCurrent()
        api.release(emptyAfterPage())
        runCurrent()
        assertEquals(2, api.requests.size)
        connection.event(id = null, data = heartbeatFrame(stamp = stamp1))
        runCurrent()
        assertEquals(2, api.requests.size)
        // Older manifest was produced before the edit. The heartbeat must start a fresh pass.
        api.release(MessagesResponse(emptyList(), page("latest", 1, emptyList(), listOf(RowHashEntry("m-1", "h-1-old")))))
        runCurrent()
        assertEquals(3, api.requests.size)
        api.release(emptyAfterPage())
        api.release(editedManifest())
        api.release(editedByIdsPage())
        runCurrent()
        assertEquals(editedRow().content, store.state.value.messages.single().wire.content)
        connection.event(id = null, data = heartbeatFrame(stamp = stamp1))
        runCurrent()
        assertEquals(5, api.requests.size)
    }

    @Test
    fun `a first stamp triggers the manifest re-entry and recovers a same-head edit`() = runTest {
        val api = ScriptedMessagesApi()
        val store = MessageWindowStore("s-1", api, backgroundScope, initialState = initialWindow())
        val wired = wire(api, store)
        val connection = wired.openSessionPipe()

        connection.event(id = null, data = heartbeatFrame(stamp = stamp1))
        runCurrent()

        // The after-cursor catch-up runs first and legitimately sees nothing:
        // the head was edited, not appended after.
        assertEquals(listOf<MessagesQuery>(MessagesQuery.After(1000, 1, null, null, 1, PAGE_SIZE)), api.requests)
        api.release(emptyAfterPage())
        runCurrent()
        // The re-entry then asks the hub for the row-hash manifest…
        assertEquals(
            listOf<MessagesQuery>(
                MessagesQuery.After(1000, 1, null, null, 1, PAGE_SIZE),
                MessagesQuery.Manifest(PAGE_SIZE, 1),
            ),
            api.requests,
        )
        // …whose only changed row is the edited head…
        api.release(editedManifest())
        runCurrent()
        assertEquals(
            listOf<MessagesQuery>(
                MessagesQuery.After(1000, 1, null, null, 1, PAGE_SIZE),
                MessagesQuery.Manifest(PAGE_SIZE, 1),
                MessagesQuery.ByIds(PAGE_SIZE, 1, listOf("m-1")),
            ),
            api.requests,
        )
        // …and the fetched replacement lands in place — same position, new content.
        api.release(editedByIdsPage())
        runCurrent()

        val state = store.state.value
        assertEquals(listOf("m-1"), state.messages.map { it.id })
        assertEquals(editedRow().content, state.messages.single().wire.content)
        assertEquals("h-1-new", state.messages.single().wire.rowHash)
        assertEquals(MessagePosition(1000, 1), state.newestPosition)
        assertEquals(1L, state.epoch)
        assertNull(state.warning)
        assertFalse(state.loadFailed)

        // The stamp is remembered: the same beat again triggers nothing.
        connection.event(id = null, data = heartbeatFrame(stamp = stamp1))
        runCurrent()
        assertEquals(3, api.requests.size)
    }

    @Test
    fun `a changed stamp re-enters the reconcile again`() = runTest {
        val api = ScriptedMessagesApi()
        val store = MessageWindowStore("s-1", api, backgroundScope, initialState = initialWindow())
        val wired = wire(api, store)
        val connection = wired.openSessionPipe()

        connection.event(id = null, data = heartbeatFrame(stamp = stamp1))
        runCurrent()
        api.release(emptyAfterPage())
        runCurrent()
        api.release(editedManifest())
        runCurrent()
        api.release(editedByIdsPage())
        runCurrent()
        assertEquals(3, api.requests.size)

        connection.event(id = null, data = heartbeatFrame(stamp = stamp2))
        runCurrent()
        assertEquals(4, api.requests.size)
        assertEquals(MessagesQuery.After(1000, 1, null, null, 1, PAGE_SIZE), api.requests[3])
        api.release(emptyAfterPage())
        runCurrent()
        api.release(editedManifest())
        runCurrent()
        api.release(editedByIdsPage())
        runCurrent()
        assertFalse(store.state.value.loadFailed)
    }

    @Test
    fun `a failed reconcile is not confirmed and the next heartbeat retries it`() = runTest {
        val api = ScriptedMessagesApi()
        val store = MessageWindowStore("s-1", api, backgroundScope, initialState = initialWindow())
        val wired = wire(api, store)
        val connection = wired.openSessionPipe()

        // First beat: the pass fails on its very first request, and the gap
        // demand it raised stays outstanding.
        connection.event(id = null, data = heartbeatFrame(stamp = stamp1))
        runCurrent()
        api.failNext = true
        api.release(emptyAfterPage())
        runCurrent()
        // The catch-up answered; the manifest fetch is the one that failed.
        assertEquals(2, api.requests.size)
        assertTrue(store.rawState.value.loadFailed)
        assertTrue(store.rawState.value.pendingGapRecovery)

        // Not confirmed: the same beat again retries the whole re-entry (the
        // first request of the retry round is the third overall).
        connection.event(id = null, data = heartbeatFrame(stamp = stamp1))
        runCurrent()
        assertEquals(3, api.requests.size)
        api.release(emptyAfterPage())
        runCurrent()
        api.release(editedManifest())
        runCurrent()
        api.release(editedByIdsPage())
        runCurrent()
        assertFalse(store.state.value.loadFailed)
        assertEquals(editedRow().content, store.state.value.messages.single().wire.content)

        // Confirmed now: the same beat is silent again.
        val settled = api.requests.size
        connection.event(id = null, data = heartbeatFrame(stamp = stamp1))
        runCurrent()
        assertEquals(settled, api.requests.size)
    }

    @Test
    fun `an empty session is a legitimate settled state and is not re-fetched every beat`() = runTest {
        val api = ScriptedMessagesApi()
        val store = MessageWindowStore("s-2", api, backgroundScope, initialState = MessageWindowState("s-2"))
        val wired = wire(api, store)
        val connection = wired.openSessionPipe("s-2")

        connection.event(id = null, data = heartbeatFrame(sessionId = "s-2", stamp = stamp1))
        runCurrent()
        // Cold empty window: one authoritative latest page, epoch lands, zero rows.
        assertEquals(1, api.requests.size)
        assertTrue(api.requests.single() is MessagesQuery.Latest)
        api.release(MessagesResponse(emptyList(), page("latest", 1, emptyList())))
        runCurrent()

        assertEquals(1L, store.rawState.value.epoch)
        assertTrue(store.state.value.messages.isEmpty())

        // An empty session holds no cursor — that is its settled shape, and
        // demanding one would re-run the fetch on every heartbeat.
        connection.event(id = null, data = heartbeatFrame(sessionId = "s-2", stamp = stamp1))
        connection.event(id = null, data = heartbeatFrame(sessionId = "s-2", stamp = stamp1))
        runCurrent()
        assertEquals(1, api.requests.size)
    }

    @Test
    fun `a pass that lands while backgrounded runs no request and confirms nothing`() = runTest {
        val api = ScriptedMessagesApi()
        val store = MessageWindowStore("s-1", api, backgroundScope, initialState = initialWindow())
        val foreground = arrayOf(true)
        val wired = wire(api, store, isForeground = { foreground[0] })
        val connection = wired.openSessionPipe()

        // The beat landed while foregrounded, but the app backgrounded before
        // the pass started: no request leaves the phone at all.
        foreground[0] = false
        connection.event(id = null, data = heartbeatFrame(stamp = stamp1))
        runCurrent()
        assertTrue(api.requests.isEmpty())

        // Back in the foreground, the next beat re-arms the pass.
        foreground[0] = true
        connection.event(id = null, data = heartbeatFrame(stamp = stamp1))
        runCurrent()
        assertEquals(1, api.requests.size)
        api.release(emptyAfterPage())
        runCurrent()
        api.release(editedManifest())
        runCurrent()
        api.release(editedByIdsPage())
        runCurrent()
        assertFalse(store.state.value.loadFailed)
        assertEquals(editedRow().content, store.state.value.messages.single().wire.content)

        // Confirmed and foregrounded: the same beat is silent.
        val settled = api.requests.size
        connection.event(id = null, data = heartbeatFrame(stamp = stamp1))
        runCurrent()
        assertEquals(settled, api.requests.size)
    }

    @Test
    fun `a window held for a searched row is left alone and its stamp stays unconfirmed`() = runTest {
        val api = ScriptedMessagesApi()
        val store = MessageWindowStore("s-1", api, backgroundScope, initialState = initialWindow())
        store.setTargetLock(locked = true, locatedMessageId = "m-1")
        val wired = wire(api, store)
        val connection = wired.openSessionPipe()

        connection.event(id = null, data = heartbeatFrame(stamp = stamp1))
        runCurrent()
        assertTrue(api.requests.isEmpty())

        // The lock released: the next beat recovers the window.
        store.setTargetLock(locked = false, locatedMessageId = "m-1")
        connection.event(id = null, data = heartbeatFrame(stamp = stamp1))
        runCurrent()
        assertEquals(1, api.requests.size)
        api.release(emptyAfterPage())
        runCurrent()
        api.release(editedManifest())
        runCurrent()
        api.release(editedByIdsPage())
        runCurrent()
        assertFalse(store.state.value.loadFailed)
    }

    @Test
    fun `unsubscribing the session pipe drops the confirmation and a rebuilt pipe starts fresh`() = runTest {
        val api = ScriptedMessagesApi()
        val store = MessageWindowStore("s-1", api, backgroundScope, initialState = initialWindow())
        val wired = wire(api, store)
        val connection = wired.openSessionPipe()

        connection.event(id = null, data = heartbeatFrame(stamp = stamp1))
        runCurrent()
        api.release(emptyAfterPage())
        runCurrent()
        api.release(editedManifest())
        runCurrent()
        api.release(editedByIdsPage())
        runCurrent()
        assertEquals(3, api.requests.size)
        assertEquals(editedRow().content, store.state.value.messages.single().wire.content)

        // The chat closed: the engine's unsubscribe hook drops the stamps.
        wired.engine.unsubscribe(SseSubscriptionKey.Session("s-1"))
        runCurrent()
        assertTrue(connection.closed)

        // A rebuilt pipe gets a fresh first-stamp recovery even though the
        // hub's stamp never changed.
        val second = wired.openSessionPipe()
        second.event(id = null, data = heartbeatFrame(stamp = stamp1))
        runCurrent()
        assertEquals(4, api.requests.size)
        api.release(emptyAfterPage())
        runCurrent()
        api.release(editedManifest())
        runCurrent()
        api.release(editedByIdsPage())
        runCurrent()
        assertFalse(store.state.value.loadFailed)
    }

    @Test
    fun `an old hub heartbeat without a marker triggers nothing`() = runTest {
        val api = ScriptedMessagesApi()
        val store = MessageWindowStore("s-1", api, backgroundScope, initialState = initialWindow())
        val wired = wire(api, store)
        val connection = wired.openSessionPipe()

        connection.event(id = null, data = heartbeatFrame(stamp = null))
        connection.heartbeat()
        runCurrent()
        assertTrue(api.requests.isEmpty())
        assertEquals(row("m-1", 1, 1000, "h-1-old", "original").content, store.state.value.messages.single().wire.content)
    }
}
