import BerryProtocol
import Foundation

public enum SessionCommandKind: String, Codable, Sendable {
    case send, cancel, retry, steer, model
    case deliverNow = "deliver-now"
}

public enum SessionCommandError: Error, Sendable {
    case invalidId, notNegotiated, invalidReceipt, incompleteReceipt
}

public struct DeliverQueuedMessageNowResponse: Decodable, Equatable, Sendable {
    public enum Status: String, Decodable, Sendable {
        case delivered, invoked, busy, unavailable, scheduled
        case notFound = "not-found"
    }
    public let status: Status
    public let localId: String?
    public let message: DecryptedMessage?

    private enum Keys: CodingKey { case status, localId, message }

    public init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: Keys.self)
        status = try fields.decode(Status.self, forKey: .status)
        switch status {
        case .invoked:
            message = try fields.decode(DecryptedMessage.self, forKey: .message)
            localId = nil
        case .notFound:
            message = nil
            localId = nil
        default:
            message = nil
            localId = try fields.decode(String.self, forKey: .localId)
        }
    }
}

/// A completed command carries a business result, not a consumption ack.
/// Preserve extra fields (e.g. `unconfirmed`) for explicit reconciliation.
public struct SessionCommandReceipt: Sendable {
    public enum State: String, Decodable, Sendable { case completed, failed, pending, unknown }
    public let contract: Int
    public let sessionId: String
    public let commandId: String
    public let kind: SessionCommandKind
    public let state: State
    public let result: [String: JSONValue]?
    public let status: Int?
    public let error: [String: JSONValue]?

    private enum Keys: CodingKey { case contract, sessionId, commandId, kind, state, result, status, error }

    static func checkId(_ id: String) throws {
        guard (16...128).contains(id.utf8.count), id.utf8.allSatisfy({
            (65...90).contains($0) || (97...122).contains($0) || (48...57).contains($0) || $0 == 45 || $0 == 95
        }) else { throw SessionCommandError.invalidId }
    }

    static func read(_ data: Data, sessionId: String, commandId: String, kind: SessionCommandKind?) throws -> Self {
        let receipt = try BerryJSON.decoder.decode(Self.self, from: data)
        guard receipt.sessionId.utf8.elementsEqual(sessionId.utf8), receipt.commandId == commandId,
              kind == nil || receipt.kind == kind else { throw SessionCommandError.invalidReceipt }
        return receipt
    }

    func decoded<T: Decodable>(_ type: T.Type = T.self) throws -> T {
        guard let result else { throw SessionCommandError.incompleteReceipt }
        return try BerryJSON.decoder.decode(type, from: BerryJSON.encoder.encode(result))
    }

    private func validate(_ fields: [String: JSONValue]) throws {
        let invalid = SessionCommandError.invalidReceipt
        switch kind {
        case .send, .model:
            guard fields["ok"] == .bool(true) else { throw invalid }
            if kind == .send, let cancelled = fields["cancelledBeforeArrival"], cancelled != .bool(true) { throw invalid }
        case .cancel:
            let value = try decoded(CancelMessageResponse.self)
            if case .cancelled = value, fields["localId"] == nil { throw invalid }
        case .steer:
            let value = try decoded(SteerQueuedMessageResponse.self)
            if case .failed = value, fields["localId"] == nil { throw invalid }
        case .retry:
            let value = try decoded(RetryIndeterminateMessageResponse.self)
            switch value.status {
            case "retried", "retry-unavailable": guard value.localId != nil else { throw invalid }
            case "already-queued": guard fields["localId"] != nil else { throw invalid }
            case "invoked": guard value.message != nil else { throw invalid }
            case "not-found": break
            default: throw invalid
            }
        case .deliverNow:
            _ = try decoded(DeliverQueuedMessageNowResponse.self)
        }
        // The timeline decoder tolerates missing fields. A receipt must instead
        // prove the complete DecryptedMessageSchema, including nullable keys.
        if kind != .send, kind != .model, fields["status"] == .string("invoked") {
            guard case .object(let row) = fields["message"], row["seq"] != nil,
                  row["localId"] != nil, row["content"] != nil else { throw invalid }
            if let revision = row["contentRevision"] {
                guard case .number(let n) = revision, (0...9_007_199_254_740_991).contains(n) else { throw invalid }
            }
            if let state = row["deliveryState"], state != .string("indeterminate") { throw invalid }
            if let pending = row["deliveryPending"], pending != .bool(true) { throw invalid }
            if let steered = row["steered"] {
                guard case .bool = steered else { throw invalid }
            }
            if let hash = row["rowHash"] {
                guard case .string = hash else { throw invalid }
            }
            if let truncated = row["truncatedContent"] {
                guard case .object(let meta) = truncated, case .number(let bytes) = meta["originalBytes"],
                      bytes >= 0, bytes <= 9_007_199_254_740_991, bytes.rounded() == bytes,
                      case .array(let names) = meta["fields"], names.allSatisfy({
                          if case .string = $0 { return true }; return false
                      }) else { throw invalid }
            }
        }
    }
}

extension SessionCommandReceipt: Decodable {
    public init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: Keys.self)
        contract = try fields.decode(Int.self, forKey: .contract)
        sessionId = try fields.decode(String.self, forKey: .sessionId)
        commandId = try fields.decode(String.self, forKey: .commandId)
        kind = try fields.decode(SessionCommandKind.self, forKey: .kind)
        state = try fields.decode(State.self, forKey: .state)
        guard contract == 1, !sessionId.isEmpty else { throw SessionCommandError.invalidReceipt }
        try Self.checkId(commandId)
        switch state {
        case .completed:
            let body = try fields.decode([String: JSONValue].self, forKey: .result)
            result = body
            status = nil
            error = nil
            try validate(body)
        case .failed:
            let code = try fields.decode(Int.self, forKey: .status)
            guard (400...599).contains(code) else { throw SessionCommandError.invalidReceipt }
            status = code
            error = try fields.decode([String: JSONValue].self, forKey: .error)
            result = nil
        case .pending, .unknown:
            result = nil
            status = nil
            error = nil
        }
    }
}
