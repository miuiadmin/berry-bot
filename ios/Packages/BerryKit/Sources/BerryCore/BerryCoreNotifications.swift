import Foundation
import BerryProtocol

/// One typed view over the generated UniFFI `ClientListener` callback pairs
/// (`kind`, `payload_json`). The Rust core emits JSON strings so new events do
/// not require regenerating the binding; this decoder gives the Swift shell a
/// single place to classify them (the same `(kind, payload)` pairs as
/// `rust/crates/berry-client-uniffi/src/helpers.rs::notification_parts`).
public enum BerryCoreNotificationPayload: Sendable, Equatable {
    /// `state_changes`: a raw `StateChange[]` JSON array.
    case stateChanges(changesJson: String)
    /// `event`: a live `BerryEvent` plus the `StateChange[]` it produced.
    case event(BerryCoreLiveEvent)
    /// `sessions_changed`: list-scope rows changed.
    case sessionsChanged(sessionsJson: String)
    /// `machines_changed`: machine rows changed.
    case machinesChanged(machinesJson: String)
    /// `bots_changed`: bot rows changed.
    case botsChanged(botsJson: String)
    /// `connected`: handshake succeeded.
    case connected(hubVersion: String, protocolVersion: UInt16, apiVersion: UInt16)
    /// `disconnected`: socket ended or failed (the core keeps reconnecting).
    case disconnected(message: String)
    /// `error`: hub or transport error worth surfacing.
    case error(message: String)
    /// `scope_subscribed`: namespace list scope acknowledged.
    case scopeSubscribed(namespace: String?)
    /// `hub_frame`: raw classified hub frame (verbatim JSON).
    case hubFrame(frameJson: String)
    /// Any future/unknown kind: preserved verbatim.
    case other(kind: String, payloadJson: String)
}

/// Payload of a live `event` notification.
public struct BerryCoreLiveEvent: Sendable, Equatable {
    public let sessionId: String
    /// The `BerryEvent` JSON object.
    public let eventJson: String
    /// The `StateChange[]` JSON array produced by applying the event.
    public let changesJson: String

    public init(sessionId: String, eventJson: String, changesJson: String) {
        self.sessionId = sessionId
        self.eventJson = eventJson
        self.changesJson = changesJson
    }
}

/// Decoded notification: the original kind plus its classified payload.
public struct BerryCoreDecodedNotification: Sendable, Equatable {
    public let kind: String
    public let payload: BerryCoreNotificationPayload

    public init(kind: String, payload: BerryCoreNotificationPayload) {
        self.kind = kind
        self.payload = payload
    }

    /// The session this notification belongs to, when it is session-scoped.
    public var sessionId: String? {
        if case .event(let event) = payload { return event.sessionId }
        return nil
    }

    /// Decode one `(kind, payloadJson)` callback pair. Malformed JSON never
    /// throws: it degrades to `.other` so a newer hub/core cannot crash the
    /// listener task.
    public static func decode(kind: String, payloadJson: String) -> BerryCoreDecodedNotification {
        let value = decodeJSON(payloadJson)
        switch kind {
        case "state_changes":
            let changes = value.map(compactJSON) ?? payloadJson
            return BerryCoreDecodedNotification(kind: kind, payload: .stateChanges(changesJson: changes))
        case "event":
            guard case .object(let object) = value,
                  let sessionId = object["sessionId"]?.stringValue,
                  let event = object["event"],
                  let changes = object["changes"]
            else {
                return BerryCoreDecodedNotification(kind: kind, payload: .other(kind: kind, payloadJson: payloadJson))
            }
            return BerryCoreDecodedNotification(
                kind: kind,
                payload: .event(BerryCoreLiveEvent(
                    sessionId: sessionId,
                    eventJson: compactJSON(event),
                    changesJson: compactJSON(changes)
                ))
            )
        case "sessions_changed":
            let sessions: String
            if case .object(let object) = value, let array = object["sessions"] {
                sessions = compactJSON(array)
            } else {
                sessions = "[]"
            }
            return BerryCoreDecodedNotification(kind: kind, payload: .sessionsChanged(sessionsJson: sessions))
        case "machines_changed":
            let machines: String
            if case .object(let object) = value, let array = object["machines"] {
                machines = compactJSON(array)
            } else {
                machines = "[]"
            }
            return BerryCoreDecodedNotification(kind: kind, payload: .machinesChanged(machinesJson: machines))
        case "bots_changed":
            let bots: String
            if case .object(let object) = value, let array = object["changes"] {
                bots = compactJSON(array)
            } else {
                bots = "[]"
            }
            return BerryCoreDecodedNotification(kind: kind, payload: .botsChanged(botsJson: bots))
        case "connected":
            guard case .object(let object) = value else {
                return BerryCoreDecodedNotification(kind: kind, payload: .connected(hubVersion: "", protocolVersion: 0, apiVersion: 0))
            }
            return BerryCoreDecodedNotification(
                kind: kind,
                payload: .connected(
                    hubVersion: object["hubVersion"]?.stringValue ?? "",
                    protocolVersion: UInt16(object["protocolVersion"]?.intValue ?? 0),
                    apiVersion: UInt16(object["apiVersion"]?.intValue ?? 0)
                )
            )
        case "disconnected":
            let message: String
            if case .object(let object) = value, let text = object["message"]?.stringValue {
                message = text
            } else {
                message = ""
            }
            return BerryCoreDecodedNotification(kind: kind, payload: .disconnected(message: message))
        case "error":
            let message: String
            if case .object(let object) = value, let text = object["message"]?.stringValue {
                message = text
            } else {
                message = payloadJson
            }
            return BerryCoreDecodedNotification(kind: kind, payload: .error(message: message))
        case "scope_subscribed":
            let namespace: String?
            if case .object(let object) = value {
                namespace = object["namespace"]?.stringValue
            } else {
                namespace = nil
            }
            return BerryCoreDecodedNotification(kind: kind, payload: .scopeSubscribed(namespace: namespace))
        case "hub_frame":
            return BerryCoreDecodedNotification(kind: kind, payload: .hubFrame(frameJson: compactJSON(value ?? .null)))
        default:
            return BerryCoreDecodedNotification(kind: kind, payload: .other(kind: kind, payloadJson: payloadJson))
        }
    }
}

/// Decode the callback's JSON string, returning nil when it is not valid JSON.
public func decodeJSON(_ raw: String) -> JSONValue? {
    guard let data = raw.data(using: .utf8) else { return nil }
    return try? JSONDecoder().decode(JSONValue.self, from: data)
}

/// Compact JSON encoding for a `JSONValue` (stable key order is not required
/// by the Rust `serde_json` parsers on the other side).
public func compactJSON(_ value: JSONValue) -> String {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
    guard let data = try? encoder.encode(value), let text = String(data: data, encoding: .utf8) else {
        return "null"
    }
    return text
}

// MARK: - JSONValue accessors used by the projection

extension JSONValue {
    public var objectValue: [String: JSONValue]? {
        if case .object(let value) = self { return value }
        return nil
    }

    public var arrayValue: [JSONValue]? {
        if case .array(let value) = self { return value }
        return nil
    }

    public var stringValue: String? {
        if case .string(let value) = self { return value }
        return nil
    }

    public var boolValue: Bool? {
        if case .bool(let value) = self { return value }
        return nil
    }

    public var intValue: Int? {
        if case .number(let value) = self { return Int(value) }
        return nil
    }

    public var doubleValue: Double? {
        if case .number(let value) = self { return value }
        return nil
    }

    public subscript(key: String) -> JSONValue? {
        objectValue?[key]
    }
}
