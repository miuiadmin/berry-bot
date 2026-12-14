package app.berry.data.api

import java.util.concurrent.TimeUnit
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.QueueDispatcher

class ScopedCapabilitiesTest {
    private val server = MockWebServer().apply { (dispatcher as QueueDispatcher).setFailFast(true); start() }
    private val client = OkHttpClient()
    private val api = BerryApi(server.url("/"), client, pairedClient = true)
    private fun reply(text: String, code: Int = 200) = server.enqueue(MockResponse().setResponseCode(code).setBody(text))
    private fun health(value: String = "1") = reply("""{"status":"ok","protocolVersion":1,"capabilities":{"scopedCapabilities":$value,"titleSuggestion":true}}""")
    private fun path() = checkNotNull(server.takeRequest(2, TimeUnit.SECONDS)).path
    @AfterTest fun close() {
        server.shutdown()
        client.connectionPool.evictAll()
        client.dispatcher.executorService.shutdown()
    }
    @Test fun `anonymous and future versions never probe the scoped endpoint`() = runBlocking {
        health()
        BerryApi(server.url("/"), client).health()
        for (v in listOf("true", "2", "\"1\"")) { health(v); api.health() }
        assertEquals(4, server.requestCount)
        assertFalse(api.supportsSessionCommands)
    }
    @Test fun `paired discovery grants only exact versions and revokes stale grants`() = runBlocking {
        health()
        reply("""{"contract":1,"capabilities":{"timelineRead":1,"agentDirectory":1,"sessionCommands":1,"previewBatch":"1"}}""")
        assertEquals(true, api.health().capabilities?.titleSuggestion)
        assertEquals("/health", path())
        assertEquals("/api/client-capabilities", path())
        assertTrue(api.supportsSessionCommands && api.supportsTimelineRead && api.supportsAgentDirectory)
        assertFalse(api.supportsPreviewBatch)
        for ((body, status) in listOf("{}" to 403, "{" to 200, """{"contract":"1","capabilities":{"sessionCommands":1}}""" to 200)) {
            health(); reply(body, status); api.health()
            assertFalse(api.supportsSessionCommands || api.supportsTimelineRead || api.supportsAgentDirectory)
        }
    }

    @Test fun `endpoint change discards late scoped response and withdraws previous grants`() = runBlocking {
        reply("""{"status":"ok","protocolVersion":1,"capabilities":{"sessionCommands":1,"agentDirectory":1}}""")
        api.health()
        assertEquals("/health", path())
        assertTrue(api.supportsSessionCommands && api.supportsAgentDirectory)
        health()
        server.enqueue(MockResponse().setBodyDelay(350, TimeUnit.MILLISECONDS)
            .setBody("""{"contract":1,"capabilities":{"sessionCommands":1,"agentDirectory":1}}"""))
        val old = async(Dispatchers.IO) { api.health() }
        assertEquals("/health", path())
        assertEquals("/api/client-capabilities", path())
        api.invalidateDiscovery()
        assertFalse(api.supportsSessionCommands || api.agentDirectoryGrant.value)
        reply("""{"status":"ok","protocolVersion":1,"capabilities":{"timelineRead":1}}""")
        api.health()
        old.await()
        assertTrue(api.supportsTimelineRead)
        assertFalse(api.supportsSessionCommands || api.agentDirectoryGrant.value)
    }
}
