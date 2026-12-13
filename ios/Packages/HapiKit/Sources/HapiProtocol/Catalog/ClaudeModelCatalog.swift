import Foundation

/// Claude's model rows once the hub's model catalog answers — ports of the
/// web's `buildClaudeCatalogPickerOptions` (session sheet) and
/// `getClaudeLaunchModelOptions` (create form) in
/// `web/src/components/AssistantChat/modelOptions.ts`.
///
/// While the catalog is not answering — no `catalogRevision` (an older hub,
/// a machine without the catalog), or a failed fetch — both pickers keep the
/// built-in rows (``ModelCatalog/claudeModelOptions(currentModel:)`` and
/// ``NewSessionCatalogs/claudeModels``) exactly as before.
public enum ClaudeModelCatalog {
    // MARK: Values

    /// `src_[a-z0-9]{8}:<model>` → the gateway's id and the model string.
    /// Anything else (an alias, a model id the CLI lists itself) is nil: it
    /// goes to the machine as it is.
    public static func parseCatalogValue(_ value: String) -> (sourceId: String, model: String)? {
        guard let separator = value.firstIndex(of: ":") else { return nil }
        let sourceId = String(value[..<separator])
        let model = String(value[value.index(after: separator)...])
        guard isCatalogSourceId(sourceId), !model.isEmpty else { return nil }
        return (sourceId, model)
    }

    /// The value the Claude picker hands back for a model of a gateway.
    public static func catalogValue(sourceId: String, model: String) -> String {
        "\(sourceId):\(model)"
    }

    /// Claude Code's `[1m]` suffix marks the 1M-context request; the
    /// gateway knows the model without it.
    public static func stripping1mSuffix(_ model: String) -> String {
        guard model.lowercased().hasSuffix("[1m]") else { return model }
        return String(model.dropLast(4))
    }

    private static let sourceIdAlphabet: Set<Character> = Set("abcdefghijklmnopqrstuvwxyz0123456789")

    private static func isCatalogSourceId(_ sourceId: String) -> Bool {
        guard sourceId.hasPrefix("src_") else { return false }
        let body = sourceId.dropFirst(4)
        return body.count == 8 && body.allSatisfy(sourceIdAlphabet.contains)
    }

    /// Whether the hub's model catalog is the one answering: rows arrived
    /// under a `catalogRevision`. An empty answer reads as not answering
    /// (the web keeps its built-in presets then too).
    public static func isAnswering(_ response: ClaudeModelsResponse) -> Bool {
        response.catalogRevision != nil && !(response.availableModels ?? []).isEmpty
    }

    // MARK: Session sheet

    /// The session sheet's rows, and which one the session is on.
    public struct SessionOptions: Equatable, Sendable {
        public let options: [CatalogOption]
        /// The row the session is on — the menu's selection; nil = Default.
        public let currentValue: String?
    }

    /// Rows for the session's model menu. Once the catalog answers, they are
    /// its rows under their gateway's name, the ones this machine cannot use
    /// disabled with the reason, and no built-in alias (a session started on
    /// a catalog model pins every alias to that one model, so the aliases
    /// would only mislead). The current model is found by the session's
    /// model string together with its `metadata.modelSourceId`; a model the
    /// catalog does not list keeps its own row, so the menu never blanks.
    public static func sessionOptions(
        response: ClaudeModelsResponse,
        currentModel: String?,
        currentSourceId: String?
    ) -> SessionOptions {
        let normalizedCurrent = ModelCatalog.normalizeClaudeModel(currentModel)
        guard isAnswering(response) else {
            return SessionOptions(
                options: ModelCatalog.claudeModelOptions(currentModel: currentModel),
                currentValue: normalizedCurrent
            )
        }

        let rows = response.availableModels ?? []
        var options = [
            CatalogOption(value: nil, label: rows.first { $0.value == "default" }?.displayName ?? "Default")
        ]
        var listed: [(row: ClaudeModelSummary, option: CatalogOption)] = []
        for row in rows where row.value != "default" {
            guard let value = ModelCatalog.normalizeClaudeModel(row.value),
                  !listed.contains(where: { $0.option.value == value }) else { continue }
            let option = catalogOption(row, value: value)
            listed.append((row, option))
            options.append(option)
        }

        guard let normalizedCurrent else {
            return SessionOptions(options: options, currentValue: nil)
        }
        if let match = currentRow(listed: listed, current: normalizedCurrent, sourceId: currentSourceId) {
            return SessionOptions(options: options, currentValue: match.option.value)
        }
        // Not listed: an alias from before the catalog, or a model switched
        // off elsewhere. It stays, right after Default.
        let parsed = parseCatalogValue(normalizedCurrent)
        let rawModel = parsed?.model ?? normalizedCurrent
        let value = parsed != nil
            ? normalizedCurrent
            : currentSourceId.map { catalogValue(sourceId: $0, model: normalizedCurrent) } ?? normalizedCurrent
        options.insert(CatalogOption(value: value, label: ClaudeModels.label(for: rawModel) ?? rawModel), at: 1)
        return SessionOptions(options: options, currentValue: value)
    }

    /// The row the session is on (web `findMatchingClaudeCatalogIndex`):
    /// the row's own value, then its gateway with its model, then the model
    /// alone — the `[1m]` aside. The machine's own gateway is listed first,
    /// so a model two gateways share resolves to it.
    private static func currentRow(
        listed: [(row: ClaudeModelSummary, option: CatalogOption)],
        current: String,
        sourceId: String?
    ) -> (row: ClaudeModelSummary, option: CatalogOption)? {
        func model(_ option: CatalogOption) -> String? {
            option.value.flatMap(parseCatalogValue)?.model
        }
        if let exact = listed.first(where: { $0.option.value == current }) { return exact }
        let strippedCurrent = stripping1mSuffix(current)
        if let sourceId {
            let qualified = catalogValue(sourceId: sourceId, model: current)
            if let byQualified = listed.first(where: { $0.option.value == qualified }) { return byQualified }
            if let bySourceModel = listed.first(where: {
                $0.row.sourceId == sourceId && model($0.option) == current
            }) { return bySourceModel }
            if let bySourceStripped = listed.first(where: {
                $0.row.sourceId == sourceId && model($0.option).map(stripping1mSuffix) == strippedCurrent
            }) { return bySourceStripped }
        }
        if let byModel = listed.first(where: { model($0.option) == current }) { return byModel }
        return listed.first { model($0.option).map(stripping1mSuffix) == strippedCurrent }
    }

    // MARK: Create form

    /// Rows for the create form (`auto` = Default). Once the catalog
    /// answers, they are its rows — the catalog's own `default` row is the
    /// form's Default — under their gateway's name, the ones this machine
    /// cannot use disabled with the reason, and no built-in alias. A
    /// selection the rows do not have (restored from a draft, ticked off
    /// elsewhere, an alias from before the catalog) stays, marked with
    /// `notListedSuffix`: the form never switches it to another model.
    public static func newSessionOptions(
        response: ClaudeModelsResponse,
        selectedModel: String,
        notListedSuffix: String
    ) -> [NewSessionOption] {
        var options: [NewSessionOption]
        if isAnswering(response) {
            options = [NewSessionOption(value: "auto", label: "Default")]
            var seen: Set<String> = []
            for row in response.availableModels ?? [] where row.value != "default" {
                guard let value = ModelCatalog.normalizeClaudeModel(row.value), seen.insert(value).inserted else {
                    continue
                }
                let access = catalogOption(row, value: value)
                options.append(NewSessionOption(
                    value: value,
                    label: row.displayName ?? row.value,
                    group: access.group,
                    disabled: access.disabled,
                    disabledReason: access.disabledReason
                ))
            }
        } else {
            options = NewSessionCatalogs.claudeModels
        }
        guard let selected = ModelCatalog.normalizeClaudeModel(selectedModel),
              !options.contains(where: { $0.value == selected }) else { return options }
        let rawModel = parseCatalogValue(selected)?.model ?? selected
        options.insert(
            NewSessionOption(
                value: selected,
                label: "\(ClaudeModels.label(for: rawModel) ?? rawModel) (\(notListedSuffix))"
            ),
            at: 1
        )
        return options
    }

    private static func catalogOption(_ row: ClaudeModelSummary, value: String) -> CatalogOption {
        let disabled = row.available == false
        return CatalogOption(
            value: value,
            label: row.displayName ?? row.value,
            group: row.sourceName,
            disabled: disabled,
            disabledReason: disabled ? ModelCatalogText.unavailableReason(row.unavailableReason) : nil
        )
    }
}
