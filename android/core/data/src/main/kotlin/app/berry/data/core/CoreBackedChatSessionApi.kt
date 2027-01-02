package app.berry.data.core

import app.berry.data.api.ChatSessionApi
import app.berry.data.api.MessagesApi
import app.berry.protocol.wire.DeleteMessageRequest
import app.berry.protocol.wire.DeleteMessageResponse
import app.berry.protocol.wire.MessageContextResponse
import app.berry.protocol.wire.MessagesResponse
import app.berry.protocol.wire.QueuedStateResponse
import app.berry.protocol.wire.SessionContentMatchesResponse
import app.berry.protocol.wire.SingleMessageResponse
import app.berry.protocol.wire.TimelineTailQuery
import app.berry.protocol.wire.TimelineTailResponse

/**
 * The chat session seam with its message-plane calls served by the Berry 2.2
 * Rust core ([CoreMessagesApi] over UniFFI `BerryClientFfi`) while every
 * write/composer/approval call still rides the [legacy] [ChatSessionApi]
 * bridge. Kotlin class delegation keeps this wrapper to the message-plane
 * overrides alone; when the core client is absent (unauthenticated JVM
 * tests) `HubGraph` hands out the legacy api directly.
 */
class CoreBackedChatSessionApi(
    legacy: ChatSessionApi,
    private val messages: MessagesApi,
) : ChatSessionApi by legacy {
    override val supportsTimelineRead: Boolean get() = messages.supportsTimelineRead

    override suspend fun queryTail(sessionId: String, query: TimelineTailQuery): TimelineTailResponse? =
        messages.queryTail(sessionId, query)

    override suspend fun refetchLatest(
        sessionId: String,
        query: app.berry.data.api.MessagesQuery.Latest,
    ): MessagesResponse = messages.refetchLatest(sessionId, query)

    override suspend fun getMessages(
        sessionId: String,
        query: app.berry.data.api.MessagesQuery,
    ): MessagesResponse = messages.getMessages(sessionId, query)

    override suspend fun getQueuedState(sessionId: String, localIds: List<String>): QueuedStateResponse =
        messages.getQueuedState(sessionId, localIds)

    override suspend fun getMessageContext(sessionId: String, messageId: String): MessageContextResponse? =
        messages.getMessageContext(sessionId, messageId)

    override suspend fun getMessage(sessionId: String, messageId: String): SingleMessageResponse? =
        messages.getMessage(sessionId, messageId)

    override suspend fun searchSessionContentMatches(
        sessionId: String,
        query: String,
        limit: Int,
    ): SessionContentMatchesResponse = messages.searchSessionContentMatches(sessionId, query, limit)

    override suspend fun deleteMessage(
        sessionId: String,
        messageId: String,
        request: DeleteMessageRequest,
    ): DeleteMessageResponse = messages.deleteMessage(sessionId, messageId, request)
}
