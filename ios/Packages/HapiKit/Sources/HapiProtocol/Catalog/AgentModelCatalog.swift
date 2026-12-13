import Foundation

/// Model and effort option builders for the dynamically discovered agents —
/// ports of the web builders (`NewSession/grokModels.ts`,
/// `AssistantChat/modelOptions.ts`, `piThinkingLevelOptions.ts`,
/// `cursorCliSku.ts`). Claude and Codex keep their own catalogs.
///
/// New-session rows use the `'auto'` / `'default'` sentinels of
/// ``NewSessionOption``; session rows use ``CatalogOption`` with `nil` for
/// "clear to the agent default".
public enum AgentModelCatalog {
    public enum Scope: Equatable, Sendable {
        /// One catalog per machine.
        case machine
        /// Probed in the target directory: needs an existing `cwd`.
        case directory
        /// Only discoverable on an active session (ListHermesModels rides
        /// the running agent's ACP connection; no create-form probe).
        case session
    }

    /// Nil for flavors without a discovered catalog (claude, codex, gemini).
    /// Berry is nil too: its only model lever is the spawn-time
    /// BERRY_AGENT_MODEL env — no machine/directory probe and no in-session
    /// switching surface (ListBerryModels offers nothing actionable).
    public static func scope(for flavor: AgentFlavor) -> Scope? {
        switch flavor {
        case .agy, .cursor, .dsh, .pi: return .machine
        case .copilot, .grok, .kimi, .opencode: return .directory
        case .hermes, .zcode: return .session
        default: return nil
        }
    }

    // MARK: - Model rows

    /// The value a picker stores for a row. Pi spawns as `provider/modelId`.
    public static func modelValue(_ model: AgentModelSummary, flavor: AgentFlavor) -> String {
        flavor == .pi ? "\(model.provider ?? "unknown")/\(model.modelId)" : model.modelId
    }

    public static func modelLabel(_ model: AgentModelSummary, flavor: AgentFlavor) -> String {
        let name = model.name ?? model.modelId
        switch flavor {
        case .kimi, .pi:
            guard let provider = model.provider, !provider.isEmpty else { return name }
            return "\(provider) — \(name)"
        default:
            return name
        }
    }

    /// Catalog rows a picker lists: cursor keeps ACP model ids only, copilot
    /// drops its own `auto` row (the picker supplies one); duplicates collapse.
    public static func listedModels(_ response: AgentModelsResponse, flavor: AgentFlavor) -> [AgentModelSummary] {
        var seen = Set<String>()
        return (response.availableModels ?? []).filter { model in
            switch flavor {
            case .cursor:
                guard isCursorCatalogModelId(model.modelId) else { return false }
            case .copilot:
                guard model.modelId != "auto" else { return false }
            default:
                break
            }
            return seen.insert(modelValue(model, flavor: flavor)).inserted
        }
    }

    /// `parseDshModelValue`: dsh names a model by the pair `[route, model]`,
    /// encoded the way its config option is; anything else is nil.
    public static func parseDshModelValue(_ value: String) -> (route: String, modelId: String)? {
        guard let data = value.data(using: .utf8),
              let parsed = try? JSONDecoder().decode([String].self, from: data),
              parsed.count == 2,
              let route = parsed.first, let modelId = parsed.last,
              !route.isEmpty, !modelId.isEmpty else { return nil }
        return (route, modelId)
    }

    /// The row a picker value refers to (`'auto'` → none).
    public static func selectedModel(
        _ response: AgentModelsResponse?,
        flavor: AgentFlavor,
        value: String?
    ) -> AgentModelSummary? {
        guard let response, let value, value != "auto" else { return nil }
        return listedModels(response, flavor: flavor).first { modelValue($0, flavor: flavor) == value }
    }

    /// What a catalog row says about its gateway and its reachability once
    /// the hub's model catalog answered (`catalogRevision`, web
    /// `buildDshCatalogPickerOptions`): the gateway as the row's group, and
    /// `available == false` as disabled with the reason in words. Before the
    /// catalog answers the rows stay bare, whatever their fields say.
    private static func catalogAccess(
        _ model: AgentModelSummary,
        response: AgentModelsResponse
    ) -> (group: String?, disabled: Bool, disabledReason: String?) {
        guard response.catalogRevision != nil else { return (nil, false, nil) }
        let disabled = model.available == false
        return (
            model.sourceName,
            disabled,
            disabled ? ModelCatalogText.unavailableReason(model.unavailableReason) : nil
        )
    }

    // MARK: - New session

    /// Model rows for the create form: a Default (`auto`) row, labelled
    /// "Auto" for copilot and cursor, then the catalog — grouped by gateway,
    /// with the rows this machine cannot use disabled once the hub's model
    /// catalog answered. OpenCode marks the agent's own default.
    public static func newSessionModelOptions(
        flavor: AgentFlavor,
        response: AgentModelsResponse
    ) -> [NewSessionOption] {
        let auto = defaultRow(flavor: flavor)
        return [auto] + listedModels(response, flavor: flavor).map { model in
            var label = modelLabel(model, flavor: flavor)
            if flavor == .opencode, model.modelId == response.currentModelId {
                label += " (default)"
            }
            let access = catalogAccess(model, response: response)
            return NewSessionOption(
                value: modelValue(model, flavor: flavor),
                label: label,
                group: access.group,
                disabled: access.disabled,
                disabledReason: access.disabledReason
            )
        }
    }

    /// The create form's Default row (`auto`; "Auto" for the flavors that
    /// call it so).
    static func defaultRow(flavor: AgentFlavor) -> NewSessionOption {
        NewSessionOption(
            value: "auto",
            label: flavor == .copilot || flavor == .cursor ? "Auto" : "Default"
        )
    }

    /// Model rows for the create form with whatever is known of the
    /// catalog. With it: the rows above. Without it — not read yet, or not
    /// readable — Default stands in for the list, and a model the form
    /// remembers (a draft, the launch default) stays visible as a row of
    /// its own right after it, named as a model: the field must never read
    /// Default while the form would create on another model (the Claude
    /// side's `newSessionOptions` keeps a remembered model the same way).
    public static func newSessionModelOptions(
        flavor: AgentFlavor,
        catalog: AgentModelsResponse?,
        selectedModel: String
    ) -> [NewSessionOption] {
        guard let catalog else {
            let auto = defaultRow(flavor: flavor)
            guard let remembered = rememberedModelRow(selectedModel) else { return [auto] }
            return [auto, remembered]
        }
        return newSessionModelOptions(flavor: flavor, response: catalog)
    }

    /// The form's remembered model as a row; nil for Default (`auto`) or
    /// nothing. A dsh pair or a catalog value is named by its model.
    static func rememberedModelRow(_ selectedModel: String) -> NewSessionOption? {
        let trimmed = selectedModel.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed != "auto" else { return nil }
        return NewSessionOption(value: trimmed, label: SessionModelNotices.modelName(trimmed))
    }

    /// Grok launch effort (`buildGrokEffortOptions`): the efforts of the
    /// selected model (or the agent's default on `auto`); static levels
    /// while unknown.
    public static func grokEffortOptions(response: AgentModelsResponse?, model: String) -> [NewSessionOption] {
        let effective = model == "auto" ? response?.currentModelId : model
        let efforts = response?.availableModels?.first { $0.modelId == effective }?.reasoningEfforts ?? []
        guard !efforts.isEmpty else {
            return [
                NewSessionOption(value: "auto", label: "Default"),
                NewSessionOption(value: "low", label: "Low"),
                NewSessionOption(value: "medium", label: "Medium"),
                NewSessionOption(value: "high", label: "High"),
            ]
        }
        return [NewSessionOption(value: "auto", label: "Default")]
            + efforts.map { NewSessionOption(value: $0.value, label: $0.name ?? $0.value) }
    }

    /// Pi launch thinking level; nil hides it for a non-reasoning model.
    public static func piEffortOptions(response: AgentModelsResponse?, model: String) -> [NewSessionOption]? {
        let selected = selectedModel(response, flavor: .pi, value: model)
        guard selected?.reasoning != false else { return nil }
        return [NewSessionOption(value: "auto", label: "Default")]
            + piThinkingLevels(map: selected?.thinkingLevelMap).map {
                NewSessionOption(value: $0, label: piThinkingLevelLabel($0))
            }
    }

    /// OpenCode launch reasoning effort ("variant") of the selected model, or
    /// of the agent's default on `auto`. Static levels while the variants
    /// are unknown; nil hides the field when the model has none.
    public static func opencodeReasoningEffortOptions(
        variants: [String: [String]]?,
        response: AgentModelsResponse?,
        model: String
    ) -> [NewSessionOption]? {
        let effective = model == "auto" ? response?.currentModelId : model
        guard let effective, let list = variants?[effective] else {
            return [
                NewSessionOption(value: "default", label: "Default"),
                NewSessionOption(value: "low", label: "Low"),
                NewSessionOption(value: "medium", label: "Medium"),
                NewSessionOption(value: "high", label: "High"),
                NewSessionOption(value: "max", label: "Max"),
            ]
        }
        guard !list.isEmpty else { return nil }
        return [NewSessionOption(value: "default", label: "Default")]
            + list.map { NewSessionOption(value: $0, label: $0) }
    }

    // MARK: - Session settings

    /// The current model as a picker value. Pi resolves `provider/modelId`
    /// (metadata first, then the bare id); cursor collapses its auto
    /// aliases; flavors without a Default row show the running model.
    public static func sessionCurrentModel(
        flavor: AgentFlavor,
        response: AgentModelsResponse,
        sessionModel: String?,
        piSelectedModel: PiModelReference?
    ) -> String? {
        switch flavor {
        case .pi:
            if let reference = piSelectedModel {
                return "\(reference.provider)/\(reference.modelId)"
            }
            guard let id = sessionModel ?? response.currentModelId else { return nil }
            return listedModels(response, flavor: .pi)
                .first { $0.modelId == id }
                .map { modelValue($0, flavor: .pi) } ?? id
        case .cursor:
            let normalized = sessionModel?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
            return ["", "auto", "default", "default[]"].contains(normalized) ? "auto" : sessionModel
        case .opencode, .agy:
            return sessionModel ?? response.currentModelId
        case .zcode:
            // zcode's reset value is 'default' (the bridge's config-option
            // default); normalize it onto the nil Default row so the picker
            // highlights the reset row (web SessionChat does the same).
            let trimmed = sessionModel?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
            return trimmed == "default" ? nil : sessionModel
        default:
            return sessionModel
        }
    }

    /// In-session model rows (web `getModelOptionsForFlavor`). `nil` clears
    /// to the agent default where the flavor offers that; opencode, agy and
    /// pi only switch between listed models. Empty hides the picker. Once
    /// the hub's model catalog answered, each row carries its gateway as its
    /// group and the rows this machine cannot use are disabled with the
    /// reason (web `buildDshCatalogPickerOptions`).
    public static func sessionModelOptions(
        flavor: AgentFlavor,
        response: AgentModelsResponse,
        currentModel: String?
    ) -> [CatalogOption] {
        let rows = listedModels(response, flavor: flavor).map { model in
            let access = catalogAccess(model, response: response)
            return CatalogOption(
                value: modelValue(model, flavor: flavor),
                label: modelLabel(model, flavor: flavor),
                group: access.group,
                disabled: access.disabled,
                disabledReason: access.disabledReason
            )
        }
        let options: [CatalogOption]
        switch flavor {
        case .opencode, .agy, .pi:
            options = rows
        case .dsh, .hermes, .zcode:
            // dsh/hermes/zcode ride the same rail: opaque config-option values
            // with a null Default row, only once the session catalog lands
            // (web `dshModelOptions`/`hermesModelOptions`/`zcodeModelOptions`
            // build rows for a non-empty list only).
            options = rows.isEmpty ? [] : [CatalogOption(value: nil, label: "Default")] + rows
        case .copilot:
            options = [CatalogOption(value: nil, label: "Auto")] + rows
        case .cursor:
            // Cursor's Auto is an explicit wire id.
            options = rows.isEmpty ? [] : [CatalogOption(value: "auto", label: "Auto")] + rows
        case .grok, .kimi:
            options = [CatalogOption(value: nil, label: "Default")] + rows
        default:
            options = []
        }
        return withCurrentModelOption(options, current: currentModel)
    }

    /// `withCurrentModelOption`: an unlisted current model stays visible,
    /// right after the Default/Auto row.
    public static func withCurrentModelOption(_ options: [CatalogOption], current: String?) -> [CatalogOption] {
        guard !options.isEmpty, let current, !current.isEmpty, current != "auto",
              !options.contains(where: { $0.value == current }) else { return options }
        let first = options[0].value
        var next = options
        next.insert(CatalogOption(value: current, label: current), at: first == nil || first == "auto" ? 1 : 0)
        return next
    }

    /// Grok in-session efforts (`grok-reasoning-effort-options`).
    public static func grokSessionEffortOptions(_ response: ReasoningEffortOptionsResponse) -> [CatalogOption] {
        guard response.success, let options = response.options, !options.isEmpty else { return [] }
        return [CatalogOption(value: nil, label: "Default")]
            + options.map { CatalogOption(value: $0.value, label: $0.name ?? $0.value) }
    }

    /// OpenCode in-session reasoning efforts. Empty (hidden) while the
    /// options still describe another model than the session's.
    public static func opencodeSessionEffortOptions(
        _ response: ReasoningEffortOptionsResponse,
        sessionModel: String?,
        currentValue: String?
    ) -> [CatalogOption] {
        guard response.success, let options = response.options, !options.isEmpty,
              response.currentModelId == (sessionModel ?? response.targetModelId) else { return [] }
        var result = [CatalogOption(value: nil, label: "Default")]
        if let currentValue, !options.contains(where: { $0.value == currentValue }) {
            result.append(CatalogOption(value: currentValue, label: ModelCatalog.capitalizedFirst(currentValue)))
        }
        return result + options.map {
            CatalogOption(value: $0.value, label: $0.name ?? ModelCatalog.capitalizedFirst($0.value))
        }
    }

    /// Pi in-session thinking levels of the current model (no Default row);
    /// nil while the model is unresolved or has no thinking levels.
    public static func piSessionEffortOptions(
        response: AgentModelsResponse,
        currentModel: String?
    ) -> [CatalogOption]? {
        guard let model = selectedModel(response, flavor: .pi, value: currentModel),
              model.reasoning != false else { return nil }
        return piThinkingLevels(map: model.thinkingLevelMap).map {
            CatalogOption(value: $0, label: piThinkingLevelLabel($0))
        }
    }

    /// DSH in-session reasoning efforts: the agent's single session-wide
    /// `reasoning_effort` config option (category thought_level) advertises
    /// a fixed value set — off/low/high/max plus `''` meaning "Provider
    /// default", which maps onto the nil Default row (web
    /// `DSH_REASONING_EFFORT_PRESETS` + `buildDynamicReasoningEffortOptions`).
    /// An out-of-list current stays visible, injected after Default.
    public static func dshSessionEffortOptions(currentValue: String?) -> [CatalogOption] {
        let trimmed = currentValue?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        let normalized = (trimmed.isEmpty || trimmed == "default") ? nil : trimmed
        let presets = ["off", "low", "high", "max"]
        var options = [CatalogOption(value: nil, label: "Default")]
        if let normalized, !presets.contains(normalized) {
            options.append(CatalogOption(value: normalized, label: ModelCatalog.capitalizedFirst(normalized)))
        }
        return options + presets.map { CatalogOption(value: $0, label: ModelCatalog.capitalizedFirst($0)) }
    }

    /// Hermes in-session reasoning efforts: the same `reasoning_effort`
    /// config option (category thought_level) with the fuller fixed value
    /// set — none/minimal/low/medium/high/xhigh/max/ultra plus `'default'`
    /// meaning "reset to the provider default", which maps onto the nil
    /// Default row (web `HERMES_REASONING_EFFORT_PRESETS`; dsh's `off`
    /// level corresponds to hermes's `none`, so it labels as "Off" too).
    /// An out-of-list current stays visible, injected after Default.
    public static func hermesSessionEffortOptions(currentValue: String?) -> [CatalogOption] {
        let trimmed = currentValue?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        let normalized = (trimmed.isEmpty || trimmed == "default") ? nil : trimmed
        let presets = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]
        let labels = [
            "none": "Off",
            "minimal": "Minimal",
            "low": "Low",
            "medium": "Medium",
            "high": "High",
            "xhigh": "XHigh",
            "max": "Max",
            "ultra": "Ultra",
        ]
        var options = [CatalogOption(value: nil, label: "Default")]
        if let normalized, !presets.contains(normalized) {
            options.append(CatalogOption(value: normalized, label: ModelCatalog.capitalizedFirst(normalized)))
        }
        return options + presets.map { CatalogOption(value: $0, label: labels[$0] ?? ModelCatalog.capitalizedFirst($0)) }
    }

    // MARK: - Pi thinking levels (`shared/src/piThinkingLevel.ts`)

    public static let piThinkingLevelOrder = ["off", "minimal", "low", "medium", "high", "xhigh", "max"]

    /// `xhigh`/`max` need an explicit map entry; a level mapped to `null`
    /// is unsupported; anything else absent from the map is supported.
    public static func isPiThinkingLevelSupported(_ level: String, map: [String: String?]?) -> Bool {
        let entry = map?[level]
        if level == "xhigh" || level == "max" {
            guard let entry else { return false }
            return entry != nil
        }
        guard let entry else { return true }
        return entry != nil
    }

    public static func piThinkingLevels(map: [String: String?]?) -> [String] {
        piThinkingLevelOrder.filter { isPiThinkingLevelSupported($0, map: map) }
    }

    public static func piThinkingLevelLabel(_ level: String) -> String {
        level == "xhigh" ? "XHigh" : ModelCatalog.capitalizedFirst(level)
    }

    // MARK: - Cursor (`shared/src/cursorCliSku.ts`)

    private static let cursorCliSkuSuffixes = [
        "-extra-high-fast", "-extra-high", "-xhigh-fast", "-xhigh", "-high-fast", "-high",
        "-medium-fast", "-medium", "-low-fast", "-low", "-none-fast", "-none",
        "-thinking-high-fast", "-thinking-high", "-thinking", "-fast",
    ]

    /// `isCursorAcpCatalogModelId`: ACP wire ids (`base[params]`) and bare
    /// bases; rejects `auto`/`default` and CLI effort/speed SKU slugs.
    public static func isCursorCatalogModelId(_ modelId: String) -> Bool {
        let trimmed = modelId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        let lower = trimmed.lowercased()
        if lower == "auto" || lower == "default" { return false }
        if trimmed == "default[]" || trimmed.contains("[") { return true }
        return cursorCliSkuBaseId(trimmed) == trimmed
    }

    private static func cursorCliSkuBaseId(_ slug: String) -> String {
        var base = slug
        var changed = true
        while changed {
            changed = false
            for suffix in cursorCliSkuSuffixes where base.hasSuffix(suffix) {
                base.removeLast(suffix.count)
                changed = true
                break
            }
        }
        return base
    }
}
