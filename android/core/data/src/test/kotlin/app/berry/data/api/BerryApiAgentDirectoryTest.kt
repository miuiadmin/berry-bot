package app.berry.data.api

import java.util.concurrent.TimeUnit
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.QueueDispatcher

class BerryApiAgentDirectoryTest {
    private val server = MockWebServer().apply { (dispatcher as QueueDispatcher).setFailFast(true); start() }
    private val client = OkHttpClient()
    private val api = BerryApi(server.url("/"), client)
    private val caps = """{"modelChange":false,"effort":false,"combinedEffort":false,"reasoningEffort":true,"steer":true,"remote":true,"active":true}"""
    private val directory = """{"contract":1,"scope":"session","id":"s","flavor":"dsh","section":"models","capabilities":$caps,"success":true,"hasItems":true,"items":[{"id":"[\"p\", \"模型\"]","label":"Demo","extra":{"available":false}}],"meta":{"catalogRevision":9}}"""
    private val legacy = """{"success":true,"availableModels":[]}"""
    private fun answer(body: String, status: Int = 200) = server.enqueue(MockResponse().setResponseCode(status).setBody(body))
    private fun path() = checkNotNull(server.takeRequest(2, TimeUnit.SECONDS)).path
    private suspend fun health(version: String = "1") {
        answer("""{"status":"ok","protocolVersion":1,"capabilities":{"agentDirectory":$version}}""")
        api.health()
        assertEquals("/health", path())
    }
    @AfterTest fun close() {
        server.shutdown()
        client.connectionPool.evictAll()
        client.dispatcher.executorService.shutdown()
    }

    @Test fun strictVersionAndNoSpeculativeProbes() = runBlocking {
        for (version in listOf("true", "\"1\"", "null", "2")) {
            health(version)
            assertFalse(api.supportsAgentDirectory)
            assertNull(api.getAgentProfile("s", "dsh"))
            answer(legacy)
            api.getSessionDshModels("s")
            assertEquals("/api/sessions/s/dsh-models", path())
        }
    }

    @Test fun liveModelAndControlHints() = runBlocking {
        health()
        answer(directory)
        val models = api.getSessionDshModels("s")
        assertEquals("/api/sessions/s/agent-directory?flavor=dsh&section=models", path())
        assertEquals(9L, models.catalogRevision)
        assertEquals("[\"p\", \"模型\"]", models.availableModels!!.single().modelId)
        assertEquals(false, models.availableModels!!.single().available)
        answer("""{"contract":1,"sessionId":"s","flavor":"dsh","capabilities":$caps}""")
        assertEquals(false, api.getAgentProfile("s", "dsh")?.capabilities?.modelChange)
        assertEquals("/api/sessions/s/agent-profile", path())
    }

    @Test fun machineCwdVariantsAndRefresh() = runBlocking {
        health()
        val base = """{"contract":1,"scope":"machine","id":"m","capabilities":$caps,"success":true,"items":[],"hasItems":false"""
        answer("""$base,"flavor":"opencode","section":"variants","meta":{"variants":{"a/b":["max"]}}}""")
        assertEquals(listOf("max"), api.getMachineOpencodeModelVariants("m", "/a ?").variants?.get("a/b"))
        assertEquals("/api/machines/m/agent-directory?flavor=opencode&section=variants&cwd=%2Fa%20%3F", path())
        answer("""$base,"flavor":"agy","section":"models","meta":{}}""")
        api.getMachineAgyModels("m", true)
        assertEquals("/api/machines/m/agent-directory?flavor=agy&section=models&refresh=true", path())
    }

    @Test fun malformedSuccessOnlyFallsBackOnceAndDenialsNeverDo() = runBlocking {
        health()
        for (bad in listOf("{", directory.replace("\"session\"", "\"machine\""), directory.replace("\"contract\":1", "\"contract\":\"1\""))) {
            answer(bad)
            answer(legacy)
            api.getSessionDshModels("s")
            assertTrue(path()!!.contains("agent-directory"))
            assertEquals("/api/sessions/s/dsh-models", path())
        }
        for (status in listOf(403, 404, 409, 502)) {
            answer("""{"error":"agent_directory_unavailable"}""", status)
            assertEquals(status, assertFailsWith<ApiError> { api.getSessionDshModels("s") }.status)
            assertTrue(path()!!.contains("agent-directory"))
            assertTrue(api.supportsAgentDirectory)
        }
        answer("""{"code":"agent_directory_unavailable"}""", 409)
        answer(legacy)
        api.getSessionDshModels("s")
        assertTrue(path()!!.contains("agent-directory"))
        assertEquals("/api/sessions/s/dsh-models", path())
        assertFalse(api.supportsAgentDirectory)
    }
}
