import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import BerryProtocol
@testable import BerryClient
#if canImport(Testing)
import Testing
#endif

private actor CommandTransport: HTTPPerforming {
    private var replies: [(Int, String)]
    private(set) var requests: [URLRequest] = []

    init(_ replies: [(Int, String)]) { self.replies = replies }

    func perform(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        requests.append(request)
        guard !replies.isEmpty else { throw URLError(.badServerResponse) }
        let (status, json) = replies.removeFirst()
        if status == 0 { throw URLError(.timedOut) }
        if status == -1 { throw URLError(.cancelled) }
        return (Data(json.utf8), HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!)
    }
}

private struct CommandCheckFailed: Error { let line: Int }
private func check(_ condition: Bool, line: Int = #line) throws {
    if !condition { throw CommandCheckFailed(line: line) }
}

struct SessionCommandTests {
    private let key = "0123456789ABCDEF"
    private let digest = "c59b2344e07c7ad68f0cf52e7f1d41111c645b219dc41c825799cdf24c2717c9"

    private func harness(_ replies: [(Int, String)]) async throws -> (APIClient, CommandTransport) {
        let transport = CommandTransport(replies)
        let url = URL(string: "https://hub.test")!
        let store = InMemoryCredentialStore()
        let jwt = "eyJhbGciOiJIUzI1NiJ9.eyJ1aWQiOjEsIm5zIjoiZGVmYXVsdCIsImV4cCI6NDEwMjQ0NDgwMH0.c2ln"
        try store.store(HubCredentials(hubUrl: url.absoluteString, accessToken: "access", jwt: jwt))
        let auth = AuthManager(baseURL: url, credentialStore: store, performer: transport)
        let api = APIClient(baseURL: url, authManager: auth, performer: transport)
        await api.unified.replace([.sessionCommands])
        return (api, transport)
    }

    private func receipt(_ kind: String, _ result: String, id: String? = nil) -> String {
        #"{"contract":1,"commandId":"\#(id ?? key)","sessionId":"s/1","kind":"\#(kind)","state":"completed","result":\#(result)}"#
    }

    #if canImport(Testing)
    @Test
    #endif
    func commandPayloads() async throws {
        try check(APIClient.sendCommandId(localId: "重发-🍓") == digest)
        try check(APIClient.sendCommandId(localId: String(repeating: "x", count: 73)) ==
                  "3fec7948ef5944aa327cc2d5982b5cb2a0feb2bb8008e8457824f809fc0075ee")
        let (api, transport) = try await harness([
            (200, receipt("send", #"{"ok":true,"cancelledBeforeArrival":true}"#, id: digest)),
            (200, receipt("cancel", #"{"status":"cancelled","localId":null}"#)),
            (200, receipt("steer", #"{"status":"failed","error":"busy","localId":null}"#)),
            (200, receipt("retry", #"{"status":"already-queued","localId":null}"#)),
            (200, receipt("deliver-now", #"{"status":"scheduled","localId":"l"}"#)),
            (200, receipt("model", #"{"ok":true}"#))
        ])
        let sent = try await api.sendMessage(sessionId: "s/1", text: "hello", localId: "重发-🍓", deliveryMode: .queue)
        try check(sent?.result?["cancelledBeforeArrival"] == .bool(true))
        let cancel = try await api.cancelMessage(sessionId: "s/1", messageId: "m", automatic: true, commandId: key)
        try check(cancel == .cancelled(localId: nil))
        let steer = try await api.steerMessage(sessionId: "s/1", messageId: "m", commandId: key)
        try check(steer == .failed(error: "busy", localId: nil))
        let retry = try await api.retryIndeterminateMessage(sessionId: "s/1", messageId: "m", commandId: key)
        try check(retry.status == "already-queued")
        let deliver = try await api.deliverQueuedMessageNow(sessionId: "s/1", messageId: "m", commandId: key)
        try check(deliver.status == .scheduled)
        try await api.setModel(sessionId: "s/1", model: nil, effort: .some(nil), commandId: key)
        let requests = await transport.requests
        try check(requests.count == 6)
        for (i, kind) in ["send", "cancel", "steer", "retry", "deliver-now", "model"].enumerated() {
            let request = requests[i]
            try check(request.httpMethod == "POST" && request.url?.absoluteString == "https://hub.test/api/sessions/s%2F1/commands")
            let body = try BerryJSON.decoder.decode([String: JSONValue].self, from: request.httpBody!)
            try check(body["commandId"] == .string(i == 0 ? digest : key) && body["contract"] == .number(1))
            try check(body["kind"] == .string(kind) && body.count == 4)
            switch kind {
            case "send": try check(body["payload"] == ["text":"hello", "localId":"重发-🍓", "deliveryMode":"queue"])
            case "cancel": try check(body["payload"] == ["messageId":"m", "automatic":true])
            case "model": try check(body["payload"] == ["model":.null, "effort":.null])
            default: try check(body["payload"] == ["messageId":"m"])
            }
        }
    }

    #if canImport(Testing)
    @Test
    #endif
    func recovery() async throws {
        let ok = receipt("model", #"{"ok":true}"#)
        for first in [(0, ""), (409, #"{"code":"command_pending"}"#), (503, #"{"code":"command_unknown"}"#)] {
            let (api, transport) = try await harness([first, (200, ok)])
            try await api.setModel(sessionId: "s/1", model: nil, commandId: key)
            let requests = await transport.requests
            try check(requests.map(\.httpMethod) == ["POST", "GET"])
            try check(requests[1].url?.absoluteString == "https://hub.test/api/sessions/s%2F1/commands/\(key)")
        }
        for bad in [ok.replacingOccurrences(of: "s/1", with: "s/2"), ok.replacingOccurrences(of: key, with: key + "1"),
                    ok.replacingOccurrences(of: "model", with: "send"), ok.replacingOccurrences(of: "true", with: "1"),
                    ok.replacingOccurrences(of: "completed", with: "pending"), "{}"] {
            let (api, transport) = try await harness([(0, ""), (200, bad)])
            do {
                try await api.setModel(sessionId: "s/1", model: nil, commandId: key)
                throw CommandCheckFailed(line: #line)
            } catch let error as URLError { try check(error.code == .timedOut) }
            try check(await transport.requests.map(\.httpMethod) == ["POST", "GET"])
        }
    }

    #if canImport(Testing)
    @Test
    #endif
    func withdrawal() async throws {
        let disabled = #"{"code":"commands_unavailable"}"#
        for response in [(401, disabled), (403, disabled), (404, disabled), (409, #"{"error":"commands_unavailable"}"#),
                         (409, #"{"code":"command_conflict"}"#), (200, "{}"), (-1, "")] {
            let (api, transport) = try await harness([response])
            let success: Void? = try? await api.setModel(sessionId: "s/1", model: nil)
            try check(success == nil)
            try check(await transport.requests.count == 1)
            try check(await api.unified.enabled(.sessionCommands))
        }
        let failed = #"{"contract":1,"sessionId":"s/1","commandId":"\#(key)","kind":"model","state":"failed","status":409,"error":{}}"#
        let (api, transport) = try await harness([(409, disabled), (200, #"{"status":"busy","localId":"l"}"#), (200, failed)])
        _ = try await api.cancelMessage(sessionId: "s/1", messageId: "m/1", automatic: true)
        try check(await !api.unified.enabled(.sessionCommands))
        let failure = try await api.commandReceipt(sessionId: "s/1", commandId: key, kind: .model)
        try check(failure.status == 409 && failure.state == .failed)
        let requests = await transport.requests
        try check(requests.map(\.httpMethod) == ["POST", "DELETE", "GET"])
        try check(requests[1].url?.absoluteString == "https://hub.test/api/sessions/s%2F1/messages/m%2F1?automatic=1")
        let command = try BerryJSON.decoder.decode([String: JSONValue].self, from: requests[0].httpBody!)
        guard case .string(let generated) = command["commandId"], UUID(uuidString: generated) != nil else {
            throw CommandCheckFailed(line: #line)
        }
        let replay: Void? = try? await api.setModel(sessionId: "s/1", model: nil, commandId: key)
        try check(replay == nil)
        await api.unified.replace([.sessionCommands])
        let invalid = try? await api.commandReceipt(sessionId: "s/1", commandId: "../" + key)
        let mismatch = try? await api.sendMessage(sessionId: "s/1", text: "a", localId: "b", commandId: key)
        try check(invalid == nil && mismatch == nil)
        try check(await transport.requests.count == 3)
    }

    #if canImport(Testing)
    @Test
    #endif
    func strictReceipts() throws {
        let valid = receipt("model", #"{"ok":true}"#)
        for bad in [valid.replacingOccurrences(of: "contract", with: "version"),
                    valid.replacingOccurrences(of: "\"contract\":1", with: "\"contract\":true"),
                    valid.replacingOccurrences(of: "completed", with: "failed"),
                    receipt("model", #"{"ok":false}"#), receipt("send", #"{"ok":true,"cancelledBeforeArrival":false}"#),
                    receipt("retry", #"{"status":"retried","localId":null}"#), receipt("retry", #"{"status":"busy"}"#),
                    receipt("cancel", #"{"status":"cancelled"}"#), receipt("steer", #"{"status":"failed","error":"x"}"#),
                    receipt("deliver-now", #"{"status":"scheduled"}"#),
                    receipt("deliver-now", #"{"status":"invoked","message":{"id":"m","createdAt":1}}"#)] {
            try check((try? BerryJSON.decoder.decode(SessionCommandReceipt.self, from: Data(bad.utf8))) == nil)
        }
    }
}

#if !canImport(Testing)
@main private enum CommandTestRunner {
    static func main() async throws {
        let suite = SessionCommandTests()
        try suite.strictReceipts()
        try await suite.commandPayloads()
        try await suite.recovery()
        try await suite.withdrawal()
        print("SessionCommandTests: 4 passed")
    }
}
#endif
