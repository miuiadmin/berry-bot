import Foundation

// JSON value shapes decoded from the JSON strings the Rust core hands back
// (`snapshotJson()` / `sessionViewJson(sessionId:)` / `listSessionsJson()`).
// Field names mirror `berry-client-core::view::SessionView` and
// `berry-protocol` records (serde `rename_all = "camelCase"`).

// MARK: - Notifications

public enum BerryNotificationKind: String, Sendable {
    case stateChanges = "state_changes"
    case hubFrame = "hub_frame"
    case connected
    case disconnected
    case error
}

public struct BerryNotification: Sendable, Equatable {
    public let kind: String
    public let payloadJson: String

    public init(kind: String, payloadJson: String) {
        self.kind = kind
        self.payloadJson = payloadJson
    }

    public var knownKind: BerryNotificationKind? { BerryNotificationKind(rawValue: kind) }
}

/// `connected` payload: `{"hubVersion","protocolVersion","apiVersion"}`.
public struct BerryServerInfo: Decodable, Sendable, Equatable {
    public let hubVersion: String?
    public let protocolVersion: Int?
    public let apiVersion: Int?
}

/// `disconnected` / `error` payload: `{"message"}`.
public struct BerryNotificationMessage: Decodable, Sendable, Equatable {
    public let message: String?
}

// MARK: - Arbitrary JSON value (tool input/output, question fields)

public enum BerryJSONValue: Codable, Hashable, Sendable {
    case string(String)
    case number(Double)
    case bool(Bool)
    case object([String: BerryJSONValue])
    case array([BerryJSONValue])
    case null

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let value = try? container.decode(Bool.self) {
            self = .bool(value)
        } else if let value = try? container.decode(Double.self) {
            self = .number(value)
        } else if let value = try? container.decode(String.self) {
            self = .string(value)
        } else if let value = try? container.decode([BerryJSONValue].self) {
            self = .array(value)
        } else if let value = try? container.decode([String: BerryJSONValue].self) {
            self = .object(value)
        } else {
            throw DecodingError.dataCorruptedError(in: container, debugDescription: "unsupported JSON value")
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .string(let value): try container.encode(value)
        case .number(let value): try container.encode(value)
        case .bool(let value): try container.encode(value)
        case .object(let value): try container.encode(value)
        case .array(let value): try container.encode(value)
        case .null: try container.encodeNil()
        }
    }

    /// Human-readable text for tool cards / question prompts.
    public var displayText: String {
        switch self {
        case .string(let value):
            return value
        case .number(let value):
            return value == value.rounded() && abs(value) < 1e15 ? String(Int64(value)) : String(value)
        case .bool(let value):
            return value ? "true" : "false"
        case .null:
            return "null"
        case .array, .object:
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.sortedKeys]
            guard let data = try? encoder.encode(self), let text = String(data: data, encoding: .utf8) else {
                return "…"
            }
            return text
        }
    }
}

// MARK: - REST session DTOs (`SessionListResponse`)

public struct BerrySessionDto: Decodable, Sendable, Equatable, Identifiable {
    public let id: String
    public let namespace: String?
    public let machineId: String?
    public let tag: String?
    public let agent: String?
    public let model: String?
    public let cwd: String?
    public let status: String?
    public let title: String?
    public let epoch: Int64?
    public let lastSeq: Int64?
    public let createdAt: Int64?
    public let updatedAt: Int64?
    public let lastEventAt: Int64?
    /// Session-level permission / interaction mode (`shared/src/modes.ts` vocabulary).
    public let permissionMode: String?
    public let interactionMode: String?

    public var displayTitle: String {
        if let title, !title.isEmpty { return title }
        if let tag, !tag.isEmpty { return tag }
        return id
    }

    public var subtitle: String? {
        var bits: [String] = []
        if let agent, !agent.isEmpty { bits.append(agent) }
        if let model, !model.isEmpty { bits.append(model) }
        if let status, !status.isEmpty { bits.append(status) }
        return bits.isEmpty ? nil : bits.joined(separator: " · ")
    }
}

public struct BerrySessionListResponse: Decodable, Sendable {
    public let sessions: [BerrySessionDto]
    public let nextCursor: String?
}

/// `POST /api/v1/sessions` envelope (`{session: SessionDto}`); the core's
/// `createSessionJson` returns the bare `SessionDto`, so decoding accepts both.
public struct BerryCreateSessionResponse: Decodable, Sendable {
    public let session: BerrySessionDto
}

// MARK: - Runner machines (`GET /api/v1/machines` → `MachineListResponse`)

/// One runner machine from `listMachinesJson()` (hub `MachineDto`, camelCase).
public struct BerryMachineDto: Decodable, Sendable, Equatable, Identifiable {
    public let id: String
    public let namespace: String?
    public let name: String?
    public let runnerVersion: String?
    public let capabilities: BerryJSONValue?
    /// `"online"` | `"offline"` (hub `onlineState`).
    public let onlineState: String?
    public let lastSeenAt: Int64?
    public let createdAt: Int64?
    public let updatedAt: Int64?

    public var isOnline: Bool {
        (onlineState ?? "").lowercased() == "online"
    }

    public var displayName: String {
        if let name, !name.isEmpty { return name }
        return id
    }

    /// Label for the machine picker: name/id · state · runner version.
    public var dropdownLabel: String {
        var bits: [String] = [displayName]
        if let name, !name.isEmpty, name != id { bits.append(id) }
        let state = (onlineState?.isEmpty ?? true) ? "unknown" : (onlineState ?? "unknown")
        bits.append(state)
        if let runnerVersion, !runnerVersion.isEmpty { bits.append("v\(runnerVersion)") }
        return bits.joined(separator: " · ")
    }
}

public struct BerryMachineListResponse: Decodable, Sendable {
    public let machines: [BerryMachineDto]
}

// MARK: - ClientSnapshot / SessionView (`berry-client-core::view`)

public struct BerryConnectionState: Decodable, Sendable, Equatable {
    /// `disconnected` | `connecting` | `connected` | `reconnecting` | `error`
    public let status: String
    public let hubVersion: String?
    public let protocolVersion: Int?
    public let apiVersion: Int?
    public let lastError: String?
    public let reconnectAttempt: Int?
}

public struct BerrySnapshot: Decodable, Sendable {
    public let connection: BerryConnectionState
    public let sessions: [BerrySessionView]
}

public struct BerryTimelineMessage: Decodable, Sendable, Equatable, Identifiable {
    /// `itemId` from `*.settled` (fallback: stream id / local message id).
    public let id: String
    /// `user` | `assistant` | `system`
    public let role: String
    /// `message` | `thinking`
    public let kind: String
    public let text: String
    public let turnId: String?
    public let seq: Int64?
    public let timestamp: Int64?
    public let streamId: String?
    public let localId: String?

    public var isUser: Bool { role == "user" }
    public var isThinking: Bool { kind == "thinking" }
    public var hasText: Bool { !text.isEmpty }
}

public struct BerryStreamBuffer: Decodable, Sendable, Equatable, Identifiable {
    public let streamId: String
    /// `text` | `reasoning` (StreamKind, snake_case)
    public let kind: String
    public let text: String
    public let itemId: String?
    public let turnId: String?
    public let needsResync: Bool?

    public var id: String { streamId }
    public var isReasoning: Bool { kind == "reasoning" || kind == "thinking" }
}

public struct BerryToolCall: Decodable, Sendable, Equatable, Identifiable {
    public let callId: String
    public let nativeCallId: String?
    public let name: String?
    public let nativeName: String?
    public let title: String?
    public let kind: String
    public let status: String
    public let scope: String?
    public let input: BerryJSONValue?
    public let output: BerryJSONValue?
    public let exitCode: Int64?
    public let error: String?

    public var id: String { callId }
    public var displayTitle: String {
        if let title, !title.isEmpty { return title }
        if let name, !name.isEmpty { return name }
        return callId
    }
    public var isTerminal: Bool {
        status == "completed" || status == "failed" || status == "cancelled"
    }
}

public struct BerryPermissionOption: Decodable, Sendable, Equatable, Identifiable {
    public let optionId: String
    public let name: String
    /// `allow_once` | `allow_always` | `reject_once` | `reject_always`
    public let kind: String

    public var id: String { optionId }
    public var displayName: String { name.isEmpty ? optionId : name }
    public var isAllow: Bool { kind.hasPrefix("allow") }
}

public struct BerryPermissionRequest: Decodable, Sendable, Equatable, Identifiable {
    public let requestId: String
    public let sessionId: String?
    public let turnId: String?
    public let toolCallId: String?
    /// `approval` | `question` | `plan` | `mode` | `elicitation`
    public let kind: String?
    public let title: String?
    public let description: String?
    public let input: BerryJSONValue?
    public let options: [BerryPermissionOption]
    public let outlivesTurn: Bool?

    public var id: String { requestId }
    public var displayTitle: String {
        if let title, !title.isEmpty { return title }
        return kind ?? "需要授权"
    }
}

public struct BerryQuestion: Decodable, Sendable, Equatable, Identifiable {
    public let requestId: String
    public let sessionId: String?
    public let turnId: String?
    public let toolCallId: String?
    public let prompt: String?
    public let fields: BerryJSONValue?

    public var id: String { requestId }
    public var displayPrompt: String {
        if let prompt, !prompt.isEmpty { return prompt }
        return "agent 需要你的回答"
    }
}

public struct BerrySessionMode: Decodable, Sendable, Equatable {
    public let mode: String?
    public let permissionMode: String?
    public let interactionMode: String?

    public init(mode: String? = nil, permissionMode: String? = nil, interactionMode: String? = nil) {
        self.mode = mode
        self.permissionMode = permissionMode
        self.interactionMode = interactionMode
    }

    public var isEmpty: Bool {
        mode == nil && permissionMode == nil && interactionMode == nil
    }
}

public struct BerryGoal: Decodable, Sendable, Equatable {
    public let goalId: String
    public let objective: String
    public let status: String
    public let tokensUsed: Int64?
    public let tokenBudget: Int64?
    public let iterations: Int64?
    public let timeUsedSeconds: Int64?
    public let confidence: String?
    public let origin: String?
    public let lastReason: String?

    public var progressText: String {
        var bits: [String] = [status]
        if let tokensUsed {
            if let tokenBudget { bits.append("\(tokensUsed)/\(tokenBudget) tok") } else { bits.append("\(tokensUsed) tok") }
        } else if let tokenBudget {
            bits.append("budget \(tokenBudget) tok")
        }
        if let timeUsedSeconds { bits.append("\(timeUsedSeconds)s") }
        if let iterations { bits.append("\(iterations) iters") }
        if let confidence, !confidence.isEmpty { bits.append("confidence \(confidence)") }
        if let origin, !origin.isEmpty { bits.append("origin \(origin)") }
        return bits.joined(separator: " · ")
    }
}

public struct BerryGoalCommandInfo: Decodable, Sendable, Equatable {
    public let action: String
    public let objective: String?
    public let executedLocally: Bool?
    public let timestamp: Int64?
    public let seq: Int64?
}

public struct BerryPlanEntry: Decodable, Sendable, Equatable {
    public let id: String?
    public let content: String
    public let status: String?
    public let priority: String?
}

public struct BerryPlan: Decodable, Sendable, Equatable {
    public let planId: String
    public let kind: String?
    public let status: String?
    public let entries: [BerryPlanEntry]?
    public let markdown: String?

    /// True while the plan is an actionable proposal (mirrors hub acceptance).
    public var isPendingProposed: Bool {
        if let kind, kind != "proposed_plan" { return false }
        let value = (status ?? "").lowercased()
        return value.isEmpty || value == "pending" || value == "proposed"
    }
}

// MARK: - Workflows / background / subagents (`berry-protocol::records`)

public struct BerryWorkflowPhase: Decodable, Sendable, Equatable {
    public let index: Int
    public let title: String?
    public let detail: String?
    public let status: String?
}

public struct BerryWorkflowAgent: Decodable, Sendable, Equatable {
    public let index: Int
    public let label: String?
    public let phaseIndex: Int?
    public let state: String?
    public let agentId: String?
    public let model: String?
    public let tokens: Int64?
    public let toolCalls: Int64?
    public let durationMs: Int64?
    public let error: String?
}

public struct BerryWorkflow: Decodable, Sendable, Equatable, Identifiable {
    public let workflowId: String
    public let name: String?
    public let description: String?
    public let status: String
    public let background: Bool?
    public let jobId: String?
    public let phases: [BerryWorkflowPhase]
    public let agents: [BerryWorkflowAgent]
    public let returnValue: String?
    public let error: String?

    public var id: String { workflowId }
    public var displayName: String {
        if let name, !name.isEmpty { return name }
        return workflowId.isEmpty ? "?" : workflowId
    }
}

public struct BerryBackgroundTask: Decodable, Sendable, Equatable, Identifiable {
    public let taskId: String
    public let kind: String?
    public let label: String?
    public let description: String?
    public let command: String?
    public let status: String
    public let awaited: Bool?
    public let needsUserAction: Bool?
    public let exitCode: Int64?
    public let outputPath: String?

    public var id: String { taskId }
    public var displayLabel: String {
        if let label, !label.isEmpty { return label }
        return taskId.isEmpty ? "(task)" : taskId
    }
}

public struct BerrySubagent: Decodable, Sendable, Equatable, Identifiable {
    public let agentId: String
    public let parentAgentId: String?
    public let origin: String?
    public let title: String?
    public let agentType: String?
    public let model: String?
    public let status: String
    public let result: String?
    public let error: String?
    public let tokens: Int64?

    public var id: String { agentId }
    public var displayName: String {
        if let title, !title.isEmpty { return title }
        return agentId.isEmpty ? "(agent)" : agentId
    }
}

// MARK: - Errors / notices / compactions (`client-core::state`)

public struct BerryErrorRecord: Decodable, Sendable, Equatable {
    public let id: String?
    public let kind: String?
    public let message: String?
    public let code: String?
    public let retryable: Bool?
}

public struct BerryErrorRetry: Decodable, Sendable, Equatable {
    public let errorId: String?
    public let attempt: Int?
    public let maxAttempts: Int?
    public let retryAfterMs: Int64?
    public let message: String?
    public let timestamp: Int64?
}

public struct BerryErrorEntry: Decodable, Sendable, Equatable {
    public let error: BerryErrorRecord?
    public let resolved: Bool?
    public let retry: BerryErrorRetry?
    public let timestamp: Int64?
    public let seq: Int64?
}

public struct BerryNotice: Decodable, Sendable, Equatable, Identifiable {
    public let id: String
    public let severity: String?
    public let title: String?
    public let description: String?
    public let message: String?
    public let timestamp: Int64?
    public let turnId: String?
    public let seq: Int64?

    public var displayBody: String? {
        if let message, !message.isEmpty { return message }
        if let description, !description.isEmpty { return description }
        return nil
    }
}

public struct BerryCompaction: Decodable, Sendable, Equatable, Identifiable {
    public let id: String
    public let compactionId: String?
    public let status: String?
    public let trigger: String?
    public let summary: String?
    public let tokensBefore: Int64?
    public let tokensAfter: Int64?
    public let error: String?
    public let timestamp: Int64?
}

public struct BerryUsage: Decodable, Sendable, Equatable {
    public let inputTokens: Int64
    public let outputTokens: Int64
    public let totalTokens: Int64?
    public let model: String?
    public let contextTokens: Int64?
    public let contextWindow: Int64?

    public var summary: String {
        var bits: [String] = []
        bits.append("in \(inputTokens)")
        bits.append("out \(outputTokens)")
        if let totalTokens { bits.append("total \(totalTokens)") }
        if let contextTokens, let contextWindow { bits.append("ctx \(contextTokens)/\(contextWindow)") }
        if let model, !model.isEmpty { bits.append(model) }
        return bits.joined(separator: " · ")
    }
}

public struct BerryTurnState: Decodable, Sendable, Equatable {
    public let turnId: String
    public let status: String?
    public let outcome: String?
    public let error: String?
    public let model: String?
}

/// Mirrors `berry-client-core::view::SessionView` (camelCase JSON).
/// Serde always serialises the non-optional fields below (no `skip_serializing_if`),
/// so synthesized `Decodable` is safe; optional fields tolerate missing/null.
public struct BerrySessionView: Decodable, Sendable, Equatable {
    public let sessionId: String
    public let epoch: Int64
    public let lastSeq: Int64
    public let title: String?
    public let state: String?
    public var mode: BerrySessionMode?
    public let needsResync: Bool
    public let resyncReason: String?
    public let messages: [BerryTimelineMessage]
    public let streams: [BerryStreamBuffer]
    public let tools: [BerryToolCall]
    public let pendingPermissions: [BerryPermissionRequest]
    public let questions: [BerryQuestion]
    public var plan: BerryPlan?
    public var goal: BerryGoal?
    public let goalCommands: [BerryGoalCommandInfo]
    public let workflows: [BerryWorkflow]
    public let background: [BerryBackgroundTask]
    public let subagents: [BerrySubagent]
    public let usage: BerryUsage?
    public let errors: [BerryErrorEntry]
    public let notices: [BerryNotice]
    public let compactions: [BerryCompaction]
    public let activeTurn: BerryTurnState?

    public var isTurnActive: Bool { activeTurn != nil }
}

extension BerrySessionView {
    /// Optimistic local update after `POST .../mode` (event/snapshot refreshes it again).
    public func updating(mode: BerrySessionMode?) -> BerrySessionView {
        var copy = self
        copy.mode = mode
        return copy
    }

    /// Optimistic local update after `POST .../plan/approve` (authoritative via `plan.updated`).
    public func updating(plan: BerryPlan?) -> BerrySessionView {
        var copy = self
        copy.plan = plan
        return copy
    }

    public func updating(goal: BerryGoal?) -> BerrySessionView {
        var copy = self
        copy.goal = goal
        return copy
    }
}

// MARK: - Command responses (`POST .../mode|goal|plan/approve`)

public struct BerrySetSessionModeResponse: Decodable, Sendable {
    public let session: BerrySessionDto?
    public let mode: BerrySessionMode?
    public let dispatched: Bool?
    public let commandId: String?
}

public struct BerryGoalCommandResponse: Decodable, Sendable {
    public let commandId: String?
    public let command: String?
    public let state: String?
    public let goal: BerryGoal?
    public let eventIds: [String]?
}

public struct BerryPlanResponse: Decodable, Sendable {
    public let commandId: String?
    public let planId: String?
    public let decision: String?
    public let state: String?
    public let plan: BerryPlan?
    public let eventIds: [String]?
}

// MARK: - Auth (`POST /api/v1/auth/login`, `GET /api/v1/auth/me`)

public struct BerryUser: Decodable, Sendable, Equatable {
    public let id: String
    public let username: String
    public let namespace: String
    public let createdAt: Int64?
}

public struct BerryLoginResponse: Decodable, Sendable, Equatable {
    public let accessToken: String
    public let expiresAt: Int64?
    public let user: BerryUser
}

public struct BerryMeResponse: Decodable, Sendable, Equatable {
    public let user: BerryUser?
    public let scopes: String
    public let namespace: String?
}

// MARK: - Small helpers

extension String {
    /// Trimmed copy (`trimmingCharacters(in: .whitespacesAndNewlines)`).
    public var trimmed: String { trimmingCharacters(in: .whitespacesAndNewlines) }
}
