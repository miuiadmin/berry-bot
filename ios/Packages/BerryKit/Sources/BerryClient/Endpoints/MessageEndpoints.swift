import Foundation
import BerryProtocol

extension MessagesQuery {
    /// Query items in the reference client's insertion order
    /// (`web/src/api/client.ts` `getMessages`), so request URLs are
    /// byte-comparable across clients.
    var queryItems: [URLQueryItem] {
        var items: [URLQueryItem] = []
        func append(_ name: String, _ value: Int?) {
            if let value {
                items.append(URLQueryItem(name: name, value: String(value)))
            }
        }
        append("beforeAt", beforeAt)
        append("beforeSeq", beforeSeq)
        append("afterAt", afterAt)
        append("afterSeq", afterSeq)
        append("untilAt", untilAt)
        append("untilSeq", untilSeq)
        append("epoch", epoch)
        append("limit", limit)
        return items
    }
}

/// Message paging, sending, and queue operations
/// (`docs/api/client-contract/rest.md`, `pagination.md`).
extension APIClient {
    /// `GET /api/sessions/:id/messages` with a compound cursor. When the
    /// page comes back with `reset: true`, discard the local window — the
    /// requested epoch no longer exists.
    public func messages(sessionId: String, query: MessagesQuery = .latest()) async throws -> MessagesResponse {
        if let value = try await unifiedMessages(sessionId: sessionId, query: query) { return value }
        try Task.checkCancellation()
        return try await request(
            .get,
            "/api/sessions/\(encodePathComponent(sessionId))/messages",
            query: query.queryItems
        )
    }

    /// Returns the negotiated receipt (including `cancelledBeforeArrival`),
    /// or nil on legacy hubs. The message itself still arrives via SSE.
    @discardableResult
    public func sendMessage(
        sessionId: String, _ message: SendMessageRequest, commandId: String? = nil
    ) async throws -> SessionCommandReceipt? {
        switch try await sessionCommand(
            .send, sessionId: sessionId, payload: message, commandId: commandId, localId: message.localId
        ) {
        case .completed(let receipt): return receipt
        case .legacy(let retry):
            _ = try await send(
                .post, path: "/api/sessions/\(encodePathComponent(sessionId))/messages",
                bodyData: BerryJSON.encoder.encode(message), retryUnauthorized: retry
            )
            return nil
        }
    }

    /// Convenience overload of the request-based send.
    @discardableResult
    public func sendMessage(
        sessionId: String,
        text: String,
        localId: String? = nil,
        attachments: [AttachmentMetadata]? = nil,
        scheduledAt: Int? = nil,
        deliveryMode: MessageDeliveryMode? = nil,
        commandId: String? = nil
    ) async throws -> SessionCommandReceipt? {
        try await sendMessage(
            sessionId: sessionId,
            SendMessageRequest(
                text: text,
                localId: localId,
                attachments: attachments,
                scheduledAt: scheduledAt,
                deliveryMode: deliveryMode
            ), commandId: commandId
        )
    }

    /// `.invoked` means the cancel came too late.
    public func cancelMessage(
        sessionId: String, messageId: String, automatic: Bool = false, commandId: String? = nil
    ) async throws -> CancelMessageResponse {
        try await queueCommand(
            .cancel, sessionId: sessionId, messageId: messageId, automatic: automatic, commandId: commandId
        )
    }

    /// Explicitly retry an indeterminate delivery.
    public func retryIndeterminateMessage(
        sessionId: String, messageId: String, commandId: String? = nil
    ) async throws -> RetryIndeterminateMessageResponse {
        try await queueCommand(.retry, sessionId: sessionId, messageId: messageId, commandId: commandId)
    }

    /// Promote a queued message to steer delivery.
    public func steerMessage(
        sessionId: String, messageId: String, commandId: String? = nil
    ) async throws -> SteerQueuedMessageResponse {
        try await queueCommand(.steer, sessionId: sessionId, messageId: messageId, commandId: commandId)
    }

    /// `POST /api/sessions/:id/messages/queued-state` — resync optimistic
    /// sends after a reconnect (≤ 1000 localIds).
    public func queuedState(sessionId: String, localIds: [String]) async throws -> QueuedStateResponse {
        struct QueuedStateRequest: Encodable {
            let localIds: [String]
        }
        return try await request(
            .post,
            "/api/sessions/\(encodePathComponent(sessionId))/messages/queued-state",
            body: QueuedStateRequest(localIds: localIds)
        )
    }

    /// `GET /api/sessions/:id/messages/:messageId/context` — a bounded history
    /// window centered on one message, or null when it does not resolve. The
    /// gap-recovery sweep re-reads out-of-page merged rows through it (web
    /// `getMessageContext`).
    public func messageContext(sessionId: String, messageId: String) async throws -> MessageContextResponse? {
        if let value = try await unifiedContext(sessionId: sessionId, messageId: messageId) { return value }
        try Task.checkCancellation()
        return try await request(
            .get,
            "/api/sessions/\(encodePathComponent(sessionId))/messages/\(encodePathComponent(messageId))/context"
        )
    }
}
