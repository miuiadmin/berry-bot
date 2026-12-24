import Foundation

/// How a session was launched. Shared by `SessionMetadata.startingMode` and
/// `AgentState.startingMode` (`z.enum(['local', 'remote', 'pty'])`).
public enum SessionStartingMode: String, Codable, Sendable {
    case local
    case remote
    case pty
}

/// The `metadata.summary` blob (`{text, updatedAt}`).
public struct SessionMetadataSummary: Codable, Equatable, Sendable {
    public var text: String
    public var updatedAt: Int

    public init(text: String, updatedAt: Int) {
        self.text = text
        self.updatedAt = updatedAt
    }
}

/// Worktree info for sessions spawned into a git worktree.
///
/// Mirrors `WorktreeMetadataSchema` (`shared/src/schemas.ts`).
public struct WorktreeMetadata: Codable, Equatable, Sendable {
    public var basePath: String
    public var branch: String
    public var name: String
    public var worktreePath: String?
    public var createdAt: Int?

    public init(
        basePath: String,
        branch: String,
        name: String,
        worktreePath: String? = nil,
        createdAt: Int? = nil
    ) {
        self.basePath = basePath
        self.branch = branch
        self.name = name
        self.worktreePath = worktreePath
        self.createdAt = createdAt
    }
}

/// Conversation-history feature toggles inside `SessionCapabilities`.
public struct ConversationHistoryCapabilities: Codable, Equatable, Sendable {
    public var forkCurrent: Bool?
    public var forkAtMessage: Bool?
    public var rewindToMessage: Bool?

    public init(
        forkCurrent: Bool? = nil,
        forkAtMessage: Bool? = nil,
        rewindToMessage: Bool? = nil
    ) {
        self.forkCurrent = forkCurrent
        self.forkAtMessage = forkAtMessage
        self.rewindToMessage = rewindToMessage
    }
}

/// Per-session capability flags advertised by the CLI.
public struct SessionCapabilities: Codable, Equatable, Sendable {
    public var concurrentClients: Bool?
    public var terminal: Bool?
    public var conversationHistory: ConversationHistoryCapabilities?

    public init(
        terminal: Bool? = nil,
        concurrentClients: Bool? = nil,
        conversationHistory: ConversationHistoryCapabilities? = nil
    ) {
        self.concurrentClients = concurrentClients
        self.terminal = terminal
        self.conversationHistory = conversationHistory
    }
}

/// `metadata.piSelectedModel` and the Pi `{provider, modelId}` model switch.
public struct PiModelReference: Codable, Equatable, Sendable {
    public var provider: String
    public var modelId: String

    public init(provider: String, modelId: String) {
        self.provider = provider
        self.modelId = modelId
    }
}

/// Typed subset of the session `metadata` blob (`MetadataSchema`,
/// `shared/src/schemas.ts:54-163`) covering what the app renders.
///
/// Decoding is lenient by construction: unknown wire fields (the per-flavor
/// native-session-id bookkeeping, fork/rewind maps, import state, ...) are
/// ignored by `JSONDecoder`, matching zod's default strip behavior. The CLI is
/// the only writer of metadata — natives never round-trip it to the hub, so
/// dropping fields we do not render is safe.
public struct SessionMetadata: Codable, Equatable, Sendable {
    /// Working directory of the session (required on the wire).
    public var path: String
    /// Hostname of the machine running the CLI (required on the wire).
    public var host: String
    /// User-assigned session name.
    public var name: String?
    /// Hub-generated title from the initial user prompt.
    public var promptTitle: String?
    public var os: String?
    public var summary: SessionMetadataSummary?
    public var machineId: String?
    /// Agent flavor id (`z.string().nullish()`); resolve with
    /// ``AgentFlavor/init(rawValue:)`` — unknown values map to `.other`.
    public var flavor: String?
    public var startingMode: SessionStartingMode?
    /// Free-form lifecycle marker (e.g. `running`, `archived`).
    public var lifecycleState: String?
    /// Durable link to the session that replaced this one after a
    /// clear/reopen; used to follow superseding sessions.
    public var supersededBySessionId: String?
    public var worktree: WorktreeMetadata?
    public var capabilities: SessionCapabilities?
    /// Loopback MCP URL when the session's CLI happy server is running.
    public var berryMcpUrl: String?
    public var slashCommands: [String]?
    public var tools: [String]?
    // Per-flavor agent session ids (`MetadataSchema`) — the resume handle for
    // each CLI. Needed by the `SessionSummary.agentSessionId` projection
    // (`getSummaryAgentSessionId`, `shared/src/sessionSummary.ts`, ported in
    // `SummaryPatching`). Same field list as the Android reference port.
    public var claudeSessionId: String?
    public var codexSessionId: String?
    public var geminiSessionId: String?
    public var opencodeSessionId: String?
    public var grokSessionId: String?
    public var agySessionId: String?
    public var cursorSessionId: String?
    public var kimiSessionId: String?
    public var copilotSessionId: String?
    public var piSessionId: String?
    public var dshSessionId: String?
    public var hermesSessionId: String?
    public var berrySessionId: String?
    public var zcodeSessionId: String?
    /// Pi model with its provider (`session.model` holds only the id).
    public var piSelectedModel: PiModelReference?
    /// User-message `localId`s with a native fork/rewind point.
    public var conversationHistoryPoints: [String: Bool]?
    /// Hub-owned toggle: translate the user's prompts to English before
    /// delivery (`PATCH /api/sessions/:id {translateInput}`). Absent = off.
    public var translateInput: Bool?
    /// Which gateway of the hub's model catalog the session's model was
    /// picked from. `session.model` keeps the agent's own model string,
    /// which two gateways can share, so the Claude picker tells the current
    /// row by the two together. Absent for a model of the machine's own
    /// choosing and for sessions older than the catalog.
    public var modelSourceId: String?
    /// The session was started on another model than the one it is on,
    /// because that one's gateway was out of reach from its machine when it
    /// was started. Gone (the hub writes `null`) once the owner picks a
    /// model, or a reopen starts the session on its own model again.
    public var modelFallback: SessionModelFallback?
    /// The hub's model catalog changed under this running session in a way
    /// its process could not be given. What the process runs on is from
    /// before the change until the session is reopened.
    public var modelPlanStale: SessionModelPlanStale?

    public init(
        path: String,
        host: String,
        name: String? = nil,
        promptTitle: String? = nil,
        os: String? = nil,
        summary: SessionMetadataSummary? = nil,
        machineId: String? = nil,
        flavor: String? = nil,
        startingMode: SessionStartingMode? = nil,
        lifecycleState: String? = nil,
        supersededBySessionId: String? = nil,
        worktree: WorktreeMetadata? = nil,
        capabilities: SessionCapabilities? = nil,
        berryMcpUrl: String? = nil,
        slashCommands: [String]? = nil,
        tools: [String]? = nil,
        claudeSessionId: String? = nil,
        codexSessionId: String? = nil,
        geminiSessionId: String? = nil,
        opencodeSessionId: String? = nil,
        grokSessionId: String? = nil,
        agySessionId: String? = nil,
        cursorSessionId: String? = nil,
        kimiSessionId: String? = nil,
        copilotSessionId: String? = nil,
        piSessionId: String? = nil,
        dshSessionId: String? = nil,
        hermesSessionId: String? = nil,
        berrySessionId: String? = nil,
        zcodeSessionId: String? = nil,
        piSelectedModel: PiModelReference? = nil,
        conversationHistoryPoints: [String: Bool]? = nil,
        translateInput: Bool? = nil,
        modelSourceId: String? = nil,
        modelFallback: SessionModelFallback? = nil,
        modelPlanStale: SessionModelPlanStale? = nil
    ) {
        self.path = path
        self.host = host
        self.name = name
        self.promptTitle = promptTitle
        self.os = os
        self.summary = summary
        self.machineId = machineId
        self.flavor = flavor
        self.startingMode = startingMode
        self.lifecycleState = lifecycleState
        self.supersededBySessionId = supersededBySessionId
        self.worktree = worktree
        self.capabilities = capabilities
        self.berryMcpUrl = berryMcpUrl
        self.slashCommands = slashCommands
        self.tools = tools
        self.claudeSessionId = claudeSessionId
        self.codexSessionId = codexSessionId
        self.geminiSessionId = geminiSessionId
        self.opencodeSessionId = opencodeSessionId
        self.grokSessionId = grokSessionId
        self.agySessionId = agySessionId
        self.cursorSessionId = cursorSessionId
        self.kimiSessionId = kimiSessionId
        self.copilotSessionId = copilotSessionId
        self.piSessionId = piSessionId
        self.dshSessionId = dshSessionId
        self.hermesSessionId = hermesSessionId
        self.berrySessionId = berrySessionId
        self.zcodeSessionId = zcodeSessionId
        self.piSelectedModel = piSelectedModel
        self.conversationHistoryPoints = conversationHistoryPoints
        self.translateInput = translateInput
        self.modelSourceId = modelSourceId
        self.modelFallback = modelFallback
        self.modelPlanStale = modelPlanStale
    }
}

/// `metadata.modelFallback`: what the hub records when a session was
/// started on another model than the one it is on — the session could not
/// be started on its own model's gateway — and runs on another one. The
/// hub's to write, whole whenever it is there (the hub validates the record
/// before it stores it).
public struct SessionModelFallback: Codable, Equatable, Sendable {
    /// The model the session is on, as the agent stores it.
    public var from: String
    public var fromSourceId: String?
    /// What it runs on now; empty when the hub started it on the machine's
    /// own default model (a dsh session brought back to the machine's
    /// fixed route).
    public var to: String
    public var toSourceId: String?
    /// When that began: epoch milliseconds.
    public var at: Double
    /// The catalog's code for why (`ModelCatalogText.unavailableReason`).
    public var reasonCode: String

    public init(
        from: String,
        fromSourceId: String? = nil,
        to: String,
        toSourceId: String? = nil,
        at: Double,
        reasonCode: String
    ) {
        self.from = from
        self.fromSourceId = fromSourceId
        self.to = to
        self.toSourceId = toSourceId
        self.at = at
        self.reasonCode = reasonCode
    }
}

/// `metadata.modelPlanStale`: the hub's model catalog changed under a
/// running session in a way its process could not be given —
/// `gateway-changed` (its gateway moved or went, or the catalog was
/// switched off) or `push-failed` (the new plan was refused).
public struct SessionModelPlanStale: Codable, Equatable, Sendable {
    public var reasonCode: String
    /// Epoch milliseconds.
    public var at: Double

    public init(reasonCode: String, at: Double) {
        self.reasonCode = reasonCode
        self.at = at
    }
}
