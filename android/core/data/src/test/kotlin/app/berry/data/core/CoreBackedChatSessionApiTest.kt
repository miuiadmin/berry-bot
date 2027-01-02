package app.berry.data.core

import app.berry.data.api.BerryApi
import app.berry.data.api.MessagesApi
import app.berry.data.api.MessagesQuery
import app.berry.protocol.wire.MessagesPage
import app.berry.protocol.wire.MessagesResponse
import app.berry.protocol.wire.MessageContextResponse
import app.berry.protocol.wire.QueuedStateResponse
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient

/**
 * `CoreBackedChatSessionApi` serves the message plane through the Berry 2.2
 * core `MessagesApi` while every legacy write/composer call stays on the
 * wrapped `ChatSessionApi`.
 */
class CoreBackedChatSessionApiTest {
    private class FakeMessages : MessagesApi {
        override val supportsTimelineRead: Boolean = true
        var queried: String? = null
        var queued: String? = null

        override suspend fun getMessages(sessionId: String, query: MessagesQuery): MessagesResponse {
            queried = sessionId
            return MessagesResponse(
                messages = emptyList(),
                page = MessagesPage(
                    direction = "latest",
                    limit = 5,
                    epoch = 1,
                    reset = true,
                    hasMore = false,
                ),
            )
        }

        override suspend fun getMessageContext(sessionId: String, messageId: String): MessageContextResponse? = null

        override suspend fun getQueuedState(sessionId: String, localIds: List<String>): QueuedStateResponse {
            queued = localIds.joinToString(",")
            return QueuedStateResponse(queuedLocalIds = emptyList(), invokedLocalMessages = emptyList())
        }
    }

    @Test
    fun messagePlaneUsesCoreWhileLegacySurfaceRemainsTheDelegate() = runBlocking {
        val legacy = BerryApi("https://hub.example.test", OkHttpClient())
        val fake = FakeMessages()
        val wrapped = CoreBackedChatSessionApi(legacy, fake)

        assertTrue(wrapped.supportsTimelineRead)
        wrapped.getMessages("s1", MessagesQuery.Latest(limit = 5))
        assertEquals("s1", fake.queried)
        wrapped.getQueuedState("s1", listOf("l1", "l2"))
        assertEquals("l1,l2", fake.queued)
    }
}
