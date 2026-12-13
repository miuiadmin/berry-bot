import Foundation

/// One row of a `<flavor>-models` catalog for the dynamically discovered
/// agents (agy, copilot, cursor, dsh, grok, kimi, opencode, pi). The union of
/// the per-flavor `*ModelSummary` shapes in `shared/src/apiTypes.ts`; fields a
/// flavor does not send stay nil.
public struct AgentModelSummary: Codable, Equatable, Sendable {
    /// Opaque wire id, sent back verbatim (dsh ids are JSON tuples).
    public var modelId: String
    public var name: String?
    /// Kimi/Pi provider. Pi spawns as `provider/modelId` and switches with a
    /// `{provider, modelId}` reference.
    public var provider: String?
    /// Grok: efforts the model supports.
    public var reasoningEfforts: [AgentReasoningEffortOption]?
    /// Pi: `false` = the model has no thinking levels.
    public var reasoning: Bool?
    /// Pi: thinking level → provider value; `null` marks an unsupported level.
    public var thinkingLevelMap: [String: String?]?
    /// Set once the hub's model catalog answered (`catalogRevision`): the
    /// gateway the model lives on, and whether this machine can use it —
    /// `false` = listed but greyed out, `unavailableReason` (a code, see
    /// ``ModelCatalogText/unavailableReason(_:)``) saying why. Absent on
    /// rows from an older hub or the runner's own list.
    public var sourceId: String?
    public var sourceName: String?
    public var available: Bool?
    public var unavailableReason: String?
    /// The model the session is on right now.
    public var isCurrent: Bool?

    public init(
        modelId: String,
        name: String? = nil,
        provider: String? = nil,
        reasoningEfforts: [AgentReasoningEffortOption]? = nil,
        reasoning: Bool? = nil,
        thinkingLevelMap: [String: String?]? = nil,
        sourceId: String? = nil,
        sourceName: String? = nil,
        available: Bool? = nil,
        unavailableReason: String? = nil,
        isCurrent: Bool? = nil
    ) {
        self.modelId = modelId
        self.name = name
        self.provider = provider
        self.reasoningEfforts = reasoningEfforts
        self.reasoning = reasoning
        self.thinkingLevelMap = thinkingLevelMap
        self.sourceId = sourceId
        self.sourceName = sourceName
        self.available = available
        self.unavailableReason = unavailableReason
        self.isCurrent = isCurrent
    }
}

/// `GrokReasoningEffortOption` / `OpencodeReasoningEffortOption`.
public struct AgentReasoningEffortOption: Codable, Equatable, Sendable {
    public var value: String
    public var name: String?

    public init(value: String, name: String? = nil) {
        self.value = value
        self.name = name
    }
}

/// `GET /api/machines/:id/<flavor>-models` and
/// `GET /api/sessions/:id/<flavor>-models`. RPC envelope: a CLI-side failure
/// is HTTP 200 `success: false`; agy may pair `success: true` with an
/// `error` (a stale but usable catalog).
public struct AgentModelsResponse: Codable, Equatable, Sendable {
    public var success: Bool
    public var availableModels: [AgentModelSummary]?
    /// Cursor CLI SKUs (variant rows); the flat iOS picker does not use them.
    public var cliModelSkus: [AgentModelSummary]?
    /// The agent's own default (opencode/grok/copilot/kimi/dsh probes) or
    /// the running model (session routes).
    public var currentModelId: String?
    /// Grok: `false` disables the `auto` permission mode.
    public var autoPermissionModeSupported: Bool?
    /// Present when the list came from the hub's model catalog: the rows
    /// then carry their gateway and reachability (`sourceName`, `available`).
    public var catalogRevision: Int?
    public var error: String?

    public init(
        success: Bool,
        availableModels: [AgentModelSummary]? = nil,
        cliModelSkus: [AgentModelSummary]? = nil,
        currentModelId: String? = nil,
        autoPermissionModeSupported: Bool? = nil,
        error: String? = nil,
        catalogRevision: Int? = nil
    ) {
        self.success = success
        self.availableModels = availableModels
        self.cliModelSkus = cliModelSkus
        self.currentModelId = currentModelId
        self.autoPermissionModeSupported = autoPermissionModeSupported
        self.error = error
        self.catalogRevision = catalogRevision
    }
}

/// `GET /api/machines/:id/opencode-model-variants`.
public struct OpencodeModelVariantsResponse: Codable, Equatable, Sendable {
    public var success: Bool
    /// Variant names keyed by `providerId/modelId`.
    public var variants: [String: [String]]?
    public var error: String?

    public init(success: Bool, variants: [String: [String]]? = nil, error: String? = nil) {
        self.success = success
        self.variants = variants
        self.error = error
    }
}

/// One row of `GET /api/machines/:id/claude-models` (`ClaudeModelSummary`):
/// a row of the `claude` CLI's own model picker.
public struct ClaudeModelSummary: Codable, Equatable, Sendable {
    /// What `claude --model` accepts: an alias that follows the family
    /// (`opus`) or a model id. From the hub's model catalog:
    /// `src_xxxxxxxx:` followed by the model string
    /// (``ClaudeModelCatalog/parseCatalogValue(_:)``). The row `default` is
    /// the model the machine's own gateway starts on.
    public var value: String
    public var displayName: String?
    /// Set when the hub's model catalog answered (`catalogRevision`): the
    /// gateway the model lives on, and whether this machine can use it —
    /// `false` = shown but greyed out, `unavailableReason` (a code, see
    /// ``ModelCatalogText/unavailableReason(_:)``) saying why.
    public var sourceId: String?
    public var sourceName: String?
    public var available: Bool?
    public var unavailableReason: String?
    /// The model the session is on right now (session-scoped answers).
    public var isCurrent: Bool?
    /// Effort levels the model accepts: `[]` = no effort control, nil = unknown.
    public var effortLevels: [String]?

    public init(
        value: String,
        displayName: String? = nil,
        sourceId: String? = nil,
        sourceName: String? = nil,
        available: Bool? = nil,
        unavailableReason: String? = nil,
        isCurrent: Bool? = nil,
        effortLevels: [String]? = nil
    ) {
        self.value = value
        self.displayName = displayName
        self.sourceId = sourceId
        self.sourceName = sourceName
        self.available = available
        self.unavailableReason = unavailableReason
        self.isCurrent = isCurrent
        self.effortLevels = effortLevels
    }
}

/// `GET /api/machines/:id/claude-models` (`ClaudeModelsResponse`).
public struct ClaudeModelsResponse: Codable, Equatable, Sendable {
    public var success: Bool
    /// Present when the list came from the hub's model catalog; then the
    /// rows are catalog rows (`src_xxxxxxxx:<model>`, with their gateway
    /// and reachability) and replace the built-in presets. Absent for an
    /// older hub: the CLI's own list, and the pickers keep the presets.
    public var catalogRevision: Int?
    public var availableModels: [ClaudeModelSummary]?
    public var error: String?

    public init(
        success: Bool,
        catalogRevision: Int? = nil,
        availableModels: [ClaudeModelSummary]? = nil,
        error: String? = nil
    ) {
        self.success = success
        self.catalogRevision = catalogRevision
        self.availableModels = availableModels
        self.error = error
    }
}

/// `GET /api/sessions/:id/grok-reasoning-effort-options` and
/// `GET /api/sessions/:id/opencode-reasoning-effort-options`.
public struct ReasoningEffortOptionsResponse: Codable, Equatable, Sendable {
    public var success: Bool
    public var options: [AgentReasoningEffortOption]?
    public var currentValue: String?
    /// OpenCode: the model the options belong to, and the requested model.
    /// The options are stale while they differ.
    public var currentModelId: String?
    public var targetModelId: String?
    public var error: String?

    public init(
        success: Bool,
        options: [AgentReasoningEffortOption]? = nil,
        currentValue: String? = nil,
        currentModelId: String? = nil,
        targetModelId: String? = nil,
        error: String? = nil
    ) {
        self.success = success
        self.options = options
        self.currentValue = currentValue
        self.currentModelId = currentModelId
        self.targetModelId = targetModelId
        self.error = error
    }
}
