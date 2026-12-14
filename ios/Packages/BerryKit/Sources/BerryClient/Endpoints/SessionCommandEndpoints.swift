import BerryProtocol
import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

private struct CommandBody<Payload: Encodable>: Encodable {
    let contract = 1
    let commandId: String
    let kind: SessionCommandKind
    let payload: Payload
}

extension APIClient {
    /// A recorded key is readable even after command writes are disabled.
    public func commandReceipt(
        sessionId: String, commandId: String, kind: SessionCommandKind? = nil
    ) async throws -> SessionCommandReceipt {
        try SessionCommandReceipt.checkId(commandId)
        try Task.checkCancellation()
        let (data, _) = try await send(
            .get, path: "/api/sessions/\(encodePathComponent(sessionId))/commands/\(commandId)",
            cachePolicy: .reloadIgnoringLocalCacheData, retryUnauthorized: false
        )
        try Task.checkCancellation()
        return try SessionCommandReceipt.read(data, sessionId: sessionId, commandId: commandId, kind: kind)
    }

    enum CommandRoute {
        case completed(SessionCommandReceipt)
        case legacy(retryUnauthorized: Bool)
    }

    /// Only negotiated-out or explicitly unavailable commands can use legacy.
    func sessionCommand<Payload: Encodable>(
        _ kind: SessionCommandKind, sessionId: String, payload: Payload,
        commandId: String?, localId: String? = nil
    ) async throws -> CommandRoute {
        try Task.checkCancellation()
        guard await unified.enabled(.sessionCommands) else {
            // An explicit replay key must not silently lose its deduplication.
            guard commandId == nil else { throw SessionCommandError.notNegotiated }
            return .legacy(retryUnauthorized: true)
        }
        let key = localId.map(Self.sendCommandId) ?? commandId ?? UUID().uuidString
        try SessionCommandReceipt.checkId(key)
        if let commandId, commandId != key { throw SessionCommandError.invalidId }
        let body = try BerryJSON.encoder.encode(CommandBody(commandId: key, kind: kind, payload: payload))
        // A transport failure during initial JWT acquisition is not a lost
        // command answer. Keep that exchange outside the recovery boundary.
        _ = try await authManager.validToken()
        try Task.checkCancellation()
        let data: Data
        do {
            (data, _) = try await send(
                .post, path: "/api/sessions/\(encodePathComponent(sessionId))/commands",
                bodyData: body, retryUnauthorized: false
            )
        } catch {
            guard !Task.isCancelled, !(error is CancellationError), (error as? URLError)?.code != .cancelled,
                  !(error is AuthError), !(error is DecodingError) else { throw error }
            if let api = error as? APIError {
                // APIError.code may be synthesized from human-readable `error`.
                guard let body = api.body,
                      let fields = try? BerryJSON.decoder.decode([String: JSONValue].self, from: Data(body.utf8)),
                      case .string(let code) = fields["code"] else { throw error }
                switch (api.status, code) {
                case (409, "commands_unavailable"):
                    await unified.withdraw(.sessionCommands)
                    try Task.checkCancellation()
                    return .legacy(retryUnauthorized: false)
                case (409, "command_pending"), (503, "command_unknown"): break
                default: throw error
                }
            }
            if let receipt = await recoverCommand(sessionId, key, kind) { return .completed(receipt) }
            throw error
        }
        try Task.checkCancellation()
        let receipt = try SessionCommandReceipt.read(data, sessionId: sessionId, commandId: key, kind: kind)
        switch receipt.state {
        case .completed: return .completed(receipt)
        case .pending, .unknown:
            if let recovered = await recoverCommand(sessionId, key, kind) { return .completed(recovered) }
        case .failed: break
        }
        throw SessionCommandError.incompleteReceipt
    }

    private func recoverCommand(_ sessionId: String, _ key: String, _ kind: SessionCommandKind) async -> SessionCommandReceipt? {
        guard let receipt = try? await commandReceipt(sessionId: sessionId, commandId: key, kind: kind),
              receipt.state == .completed, !Task.isCancelled else { return nil }
        return receipt
    }

    func queueCommand<Response: Decodable>(
        _ kind: SessionCommandKind, sessionId: String, messageId: String,
        automatic: Bool = false, commandId: String?
    ) async throws -> Response {
        var payload: [String: JSONValue] = ["messageId": .string(messageId)]
        if automatic { payload["automatic"] = .bool(true) }
        switch try await sessionCommand(kind, sessionId: sessionId, payload: payload, commandId: commandId) {
        case .completed(let receipt): return try receipt.decoded()
        case .legacy(let retry):
            let path = "/api/sessions/\(encodePathComponent(sessionId))/messages/\(encodePathComponent(messageId))"
            let (data, _) = try await send(
                kind == .cancel ? .delete : .post, path: kind == .cancel ? path : "\(path)/\(kind.rawValue)",
                query: automatic ? [URLQueryItem(name: "automatic", value: "1")] : [], retryUnauthorized: retry
            )
            return try BerryJSON.decoder.decode(Response.self, from: data)
        }
    }

    public func deliverQueuedMessageNow(
        sessionId: String, messageId: String, commandId: String? = nil
    ) async throws -> DeliverQueuedMessageNowResponse {
        try await queueCommand(.deliverNow, sessionId: sessionId, messageId: messageId, commandId: commandId)
    }
}
