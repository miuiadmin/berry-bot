package app.berry.data.api

import app.berry.data.send.OutboxSendInput
import app.berry.data.send.OutboxedSend
import app.berry.data.send.RecoveredCommand
import app.berry.data.send.resolveOutboxedCommand
import app.berry.protocol.wire.BerryJson
import app.berry.protocol.wire.SendMessageRequest
import app.berry.protocol.wire.sessionCommandId
import java.util.UUID
import java.util.concurrent.TimeUnit
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.QueueDispatcher
import okhttp3.mockwebserver.RecordedRequest
import okhttp3.mockwebserver.SocketPolicy

class BerryApiSessionCommandsTest {
    private val server = MockWebServer().apply {
        (dispatcher as QueueDispatcher).setFailFast(true)
        start()
    }
    private val client = OkHttpClient.Builder().build()
    private val api = BerryApi(server.url("/"), client, callTimeouts = BerryCallTimeouts(writeMs = 700))
    private val message = SendMessageRequest("hello", localId = "你好", scheduledAt = 123, deliveryMode = "queue")
    private val id = sessionCommandId(message.localId)
    private val path = "/api/sessions/s/commands"

    @AfterTest
    fun close() {
        server.shutdown()
        client.connectionPool.evictAll()
        client.dispatcher.executorService.shutdown()
    }

    private fun take() = checkNotNull(server.takeRequest(2, TimeUnit.SECONDS))
    private fun reply(text: String, status: Int = 200) = server.enqueue(MockResponse().setResponseCode(status).setBody(text))
    private fun receipt(state: String = "completed", extra: String = "", kind: String = "send", key: String = id) =
        """{"contract":1,"sessionId":"s","kind":"$kind","commandId":"$key","state":"$state"$extra}"""

    private suspend fun enable() {
        reply("""{"status":"ok","protocolVersion":1,"capabilities":{"sessionCommands":1}}""")
        api.health()
        assertEquals("/health", take().path)
        assertTrue(api.supportsSessionCommands)
    }

    @Test
    fun wrapsOldPayloadsAndUnwrapsAnswers() = runBlocking {
        enable()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                if (request.path != path) return MockResponse().setResponseCode(404)
                val body = BerryJson.parseToJsonElement(request.body.clone().readUtf8()).jsonObject
                val kind = body.getValue("kind").jsonPrimitive.content
                val key = body.getValue("commandId").jsonPrimitive.content
                val status = mapOf("cancel" to "cancelled", "retry" to "retried", "steer" to "steered", "deliver-now" to "delivered")[kind]
                val answer = when (kind) {
                    "send" -> """{"ok":true,"cancelledBeforeArrival":true}"""
                    "model" -> """{"ok":true}"""
                    else -> """{"status":"$status","localId":"m"}"""
                }
                return MockResponse().setBody(receipt(extra = ""","result":$answer""", kind = kind, key = key))
            }
        }
        val ids = mutableSetOf<String>()
        fun checkCommand(kind: String, payload: String, deterministic: Boolean = false) {
            val request = take()
            assertEquals("POST", request.method)
            assertEquals(path, request.path)
            val body = BerryJson.parseToJsonElement(request.body.readUtf8()).jsonObject
            val key = body.getValue("commandId").jsonPrimitive.content
            if (deterministic) assertEquals(id, key) else assertTrue(ids.add(UUID.fromString(key).toString()))
            assertEquals(BerryJson.parseToJsonElement("""{"contract":1,"commandId":"$key","kind":"$kind","payload":$payload}"""), body)
        }
        val queued = """{"text":"hello","localId":"你好","scheduledAt":123,"deliveryMode":"queue"}"""
        api.sendMessage("s", message)
        checkCommand("send", queued, true)
        assertFalse(api.postMessage("s", message))
        checkCommand("send", queued, true)
        api.sendMessage("s", SendMessageRequest("test"))
        checkCommand("send", """{"text":"test"}""")
        val target = """{"messageId":"m"}"""
        assertEquals("cancelled", api.cancelMessage("s", "m").status)
        checkCommand("cancel", target)
        api.cancelMessageOfThePage("s", "m")
        checkCommand("cancel", """{"messageId":"m","automatic":true}""")
        assertEquals("retried", api.retryIndeterminateMessage("s", "m").status)
        checkCommand("retry", target)
        assertEquals("steered", api.steerMessage("s", "m").status)
        checkCommand("steer", target)
        assertEquals("delivered", api.deliverQueuedMessageNow("s", "m").status)
        checkCommand("deliver-now", target)
        api.setModel("s", null)
        checkCommand("model", """{"model":null}""")
        api.setModelAndEffort("s", "a", null)
        checkCommand("model", """{"model":"a","effort":null}""")
        api.setPiModel("s", "p", "b")
        checkCommand("model", """{"model":{"provider":"p","modelId":"b"}}""")
    }

    @Test
    fun onlyExplicitUnavailableRevokesAndReplaysOnce() = runBlocking {
        enable()
        for ((status, body) in listOf(403 to """{"code":"commands_unavailable"}""", 409 to """{"error":"commands_unavailable"}""", 409 to """{"code":"conflict"}""")) {
            reply(body, status)
            val error = assertFailsWith<ApiError> { api.setModel("s", "m") }
            assertEquals(status, error.status)
            assertEquals(body, error.body)
            assertEquals(path, take().path)
            assertTrue(api.supportsSessionCommands)
        }
        reply("""{"code":"commands_unavailable"}""", 409)
        reply("""{"status":"cancelled"}""")
        api.cancelMessageOfThePage("s", "m")
        assertEquals(path, take().path)
        val fallback = take()
        assertEquals("DELETE", fallback.method)
        assertEquals("/api/sessions/s/messages/m?automatic=1", fallback.path)
        assertFalse(api.supportsSessionCommands)
        reply("{}")
        api.sendMessage("s", message)
        assertEquals("/api/sessions/s/messages", take().path)
    }

    @Test
    fun ambiguousWriteGetsOneReceiptWithoutReplay() = runBlocking {
        enable()
        for (response in listOf(
            MockResponse().setResponseCode(409).setBody("""{"code":"command_pending"}"""),
            MockResponse().setResponseCode(503).setBody("""{"code":"command_unknown"}"""),
            MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST),
            MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE),
        )) {
            server.enqueue(response)
            reply(receipt(extra = ""","result":{"ok":true,"cancelledBeforeArrival":true}"""))
            assertFalse(api.postMessage("s", message))
            assertEquals(path, take().path)
            val get = take()
            assertEquals("GET", get.method)
            assertEquals("$path/$id", get.path)
        }
        assertEquals(9, server.requestCount)
    }

    @Test
    fun failedOrUnrelatedReceiptPreservesOriginalError() = runBlocking {
        enable()
        val original = """{"code":"command_unknown","error":"original"}"""
        val failed = receipt("failed", ""","status":422,"error":{"code":"invalid"}""")
        for (text in listOf(failed, receipt("pending"), receipt("unknown"), "{}", receipt(extra = ""","result":{"status":"cancelled"}""", kind = "cancel"))) {
            reply(original, 503)
            reply(text)
            val error = assertFailsWith<ApiError> { api.sendMessage("s", message) }
            assertEquals(503, error.status)
            assertEquals(original, error.body)
            assertEquals(path, take().path)
            assertEquals("$path/$id", take().path)
        }
        reply(failed)
        val answer = api.getSessionCommandReceipt("s", id)
        assertEquals(422, answer.status)
        assertEquals("invalid", answer.error?.get("code")?.jsonPrimitive?.content)
        assertEquals("GET", take().method)
        assertFailsWith<IllegalArgumentException> { api.getSessionCommandReceipt("s", "../bad") }
        assertEquals(12, server.requestCount)
    }

    @Test
    fun cancelledWriteNeverReconciles() = runBlocking {
        enable()
        server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE))
        val job = launch(Dispatchers.IO) { api.sendMessage("s", message) }
        assertEquals(path, take().path)
        job.cancelAndJoin()
        assertEquals(2, server.requestCount)
    }

    @Test fun coldRecoveryNeverPostsForAmbiguousDeniedOrMismatchedReceipts() = runBlocking {
        val entry = OutboxedSend(OutboxSendInput("s", "hello", "你好", 1), attemptedAt = 2, commandAttempt = true)
        val ok = receipt(extra = ""","result":{"ok":true}""")
        for ((text, code) in listOf(receipt("pending") to 200, receipt("unknown") to 200,
            ok.replace("\"s\"", "\"other\"") to 200, ok.replace(id, "different-opaque-key") to 200,
            ok.replace("send", "model") to 200, "{}" to 403, "{}" to 404, "{}" to 503)) {
            reply(text, code)
            assertEquals(RecoveredCommand.Unresolved, api.resolveOutboxedCommand(entry))
            val call = take()
            assertEquals("GET", call.method)
            assertEquals("$path/$id", call.path)
        }
        reply(receipt(extra = ""","result":{"ok":true,"cancelledBeforeArrival":true}"""))
        assertEquals(RecoveredCommand.Cancelled, api.resolveOutboxedCommand(entry))
        assertEquals("GET", take().method)
        assertEquals(9, server.requestCount)
    }

    @Test fun failedDurableMarkerStopsCommandBeforeHttp() = runBlocking {
        enable()
        assertFailsWith<java.io.IOException> {
            api.postOutboxedMessage("s", message) { throw java.io.IOException("disk full") }
        }
        assertEquals(1, server.requestCount)
    }

    @Test fun withdrawalPersistsLegacyRouteBeforeFallback() = runBlocking {
        enable()
        reply("""{"code":"commands_unavailable"}""", 409)
        reply("""{"ok":true}""")
        val routes = mutableListOf<OutboxTransition>()
        assertTrue(api.postOutboxedMessage("s", message) {
            routes += it
            if (it == OutboxTransition.LegacyFallback) assertEquals(2, server.requestCount)
        })
        assertEquals(listOf(OutboxTransition.Command, OutboxTransition.LegacyFallback), routes)
        assertEquals(path, take().path)
        assertEquals("/api/sessions/s/messages", take().path)
    }

    @Test fun onlyExplicitPreDispatchErrorsReleaseTheMarker() = runBlocking {
        enable()
        for ((body, status, release) in listOf(
            Triple("""{"code":"transcript_busy"}""", 409, true),
            Triple("""{"code":"session_inactive"}""", 409, true),
            Triple("""{"code":"invalid_command"}""", 400, true),
            Triple("""{"code":"command_too_large"}""", 413, true),
            Triple("""{"error":"session_inactive"}""", 409, false),
            Triple("""{"error":"transcript_busy"}""", 409, false),
            Triple("""{"code":"command_conflict"}""", 409, false),
            Triple("""{"code":"transcript_busy"}""", 403, false),
        )) {
            val routes = mutableListOf<OutboxTransition>()
            reply(body, status)
            val error = assertFailsWith<ApiError> { api.postOutboxedMessage("s", message) { routes += it } }
            assertEquals(status, error.status)
            assertEquals(if (release) listOf(OutboxTransition.Command, OutboxTransition.NotDispatched) else listOf(OutboxTransition.Command), routes)
            assertEquals(path, take().path)
        }
    }

    @Test fun confirmedFailureIsDistinctFromMissingOrAmbiguousLedger() = runBlocking {
        val entry = OutboxedSend(OutboxSendInput("s", "hello", "你好", 1), attemptedAt = 2, commandAttempt = true)
        for (status in listOf(400, 409, 503)) {
            reply(receipt("failed", ""","status":$status,"error":{"error":"rejected"}"""))
            assertEquals(if (status == 503) RecoveredCommand.Unresolved else RecoveredCommand.Rejected,
                api.resolveOutboxedCommand(entry))
            assertEquals("GET", take().method)
        }
    }

    @Test fun staleCommandsUnavailableNeverRevokesNewerDiscoveryGeneration() = runBlocking {
        enable()
        val generationBefore = api.currentCommandGeneration()
        api.invalidateDiscovery()
        enable()
        val generationAfter = api.currentCommandGeneration()
        assertTrue(generationBefore != null && generationAfter != null && generationAfter > generationBefore)

        reply("""{"code":"commands_unavailable"}""", 409)
        // Call directly with the stale generation (simulating an in-flight command
        // started before discovery advanced to generationAfter).
        val res = api.submitCommand("s", "send", BerryJson.parseToJsonElement("{}") as kotlinx.serialization.json.JsonObject, "loc-1", BerryApi.CallTimeoutTier.DEFAULT, generationBefore)
        assertEquals(null, res)
        assertTrue(api.supportsSessionCommands)
    }
}
