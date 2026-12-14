import Foundation
import BerryProtocol

public struct AgentCapabilities: Decodable, Sendable {
    public let modelChange, effort, reasoningEffort, combinedEffort, steer: Bool
    public let remote, active, activeSteer: Bool?
    public let permissionModes: [String]?
    public let label: String?
}

public struct AgentProfile: Decodable, Sendable {
    public let contract: Int
    public let sessionId, flavor: String
    public let capabilities: AgentCapabilities
}

public struct AgentDirectory: Decodable, Sendable {
    public struct Item: Decodable, Sendable {
        public let id: String
        public let label: String?
        public let extra: [String: JSONValue]
    }
    public let contract: Int
    public let id, scope, flavor, section: String
    public let success, hasItems: Bool
    public let capabilities: AgentCapabilities
    public let items: [Item]
    public let meta: [String: JSONValue]

    /// Convert the normalized wire envelope once at the edge, preserving opaque IDs,
    /// provider-specific attributes, explicit nulls, absent lists and input ordering.
    public func restored() throws -> JSONValue {
        let fields: (String, String, String)
        switch (section, flavor) {
        case ("efforts", _): fields = ("options", "value", "name")
        case ("models", "codex"): fields = ("models", "id", "displayName")
        case ("models", "claude"): fields = ("availableModels", "value", "displayName")
        case ("models", _): fields = ("availableModels", "modelId", "name")
        case ("variants", "opencode") where scope == "machine" && !hasItems: fields = ("", "", "")
        default: throw DirectoryError.invalid
        }
        let (list, value, name) = fields
        guard contract == 1, !id.isEmpty, ["machine", "session"].contains(scope),
              section != "efforts" || scope == "session", meta["success"] == nil, meta[list] == nil,
              hasItems || items.isEmpty else { throw DirectoryError.invalid }
        var result = meta
        result["success"] = .bool(success)
        if hasItems {
            result[list] = .array(try items.map { item in
                var row = item.extra
                guard !item.id.isEmpty, row[value] == nil, row[name] == nil else { throw DirectoryError.invalid }
                if let available = row["available"], case .bool = available {} else if row["available"] != nil { throw DirectoryError.invalid }
                if flavor == "pi", section == "models" {
                    guard case .string? = row["provider"] else { throw DirectoryError.invalid }
                }
                row[value] = .string(item.id)
                if let label = item.label { row[name] = .string(label) }
                return .object(row)
            })
        }
        return .object(result)
    }
}
private enum DirectoryError: Error { case invalid }

extension APIClient {
    private func directoryResponse<T: Decodable>(_ path: String, query: [URLQueryItem] = []) async throws -> T? {
        guard await unified.enabled(.agentDirectory) else { return nil }
        try Task.checkCancellation()
        do {
            let answer: T = try await request(.get, path, query: query)
            try Task.checkCancellation()
            return answer
        } catch let e as APIError where e.status == 409 && e.machineCode == "agent_directory_unavailable" {
            await unified.withdraw(.agentDirectory)
            return nil
        } catch is DecodingError { return nil }
    }

    public func agentProfile(sessionId: String, flavor: String) async throws -> AgentProfile? {
        guard let profile: AgentProfile = try await directoryResponse("/api/sessions/\(encodePathComponent(sessionId))/agent-profile"),
              profile.contract == 1, profile.sessionId.utf8.elementsEqual(sessionId.utf8), profile.flavor == flavor else { return nil }
        return profile
    }

    func catalog<T: Decodable>(id: String, machine: Bool, flavor: String, section: String = "models", cwd: String? = nil) async throws -> T {
        let scope = machine ? "machine" : "session"
        let base = "/api/\(scope)s/\(encodePathComponent(id))"
        let options = cwd.map { [URLQueryItem(name: "cwd", value: $0)] } ?? []
        let query = [URLQueryItem(name: "flavor", value: flavor), URLQueryItem(name: "section", value: section)] + options
        if let answer: AgentDirectory = try await directoryResponse("\(base)/agent-directory", query: query),
           answer.scope == scope, answer.id.utf8.elementsEqual(id.utf8), answer.flavor == flavor, answer.section == section,
           let raw = try? BerryJSON.encoder.encode(answer.restored()), let decoded = try? BerryJSON.decoder.decode(T.self, from: raw) {
            return decoded
        }
        try Task.checkCancellation()
        let suffix = section == "models" ? "models" : section == "variants" ? "model-variants" : "reasoning-effort-options"
        return try await request(.get, "\(base)/\(encodePathComponent(flavor))-\(suffix)", query: options)
    }
}
