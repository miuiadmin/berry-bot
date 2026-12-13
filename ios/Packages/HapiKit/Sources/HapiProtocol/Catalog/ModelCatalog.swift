import Foundation

// Static model / effort catalogs — data port of `shared/src/models.ts`
// (`CLAUDE_MODEL_LABELS`) and `shared/src/effort.ts` (`CLAUDE_EFFORT_LABELS`),
// plus the composer option-list builders from
// `web/src/components/AssistantChat/claudeModelOptions.ts` /
// `claudeEffortOptions.ts` (mirroring the Android port's
// `core/protocol/.../catalog/Models.kt`). Codex-family model lists are NOT
// static — they come from `GET /api/sessions/:id/codex-models` per session.

/// `CLAUDE_MODEL_LABELS` / `CLAUDE_MODEL_PRESETS`.
public enum ClaudeModels {
    /// Preset ids in declaration (picker) order.
    public static let presets: [String] = [
        "opus",
        "fable",
        "sonnet",
        "haiku",
    ]

    private static let labels: [String: String] = [
        "opus": "Opus",
        "fable": "Fable",
        "sonnet": "Sonnet",
        "haiku": "Haiku",
    ]

    /// `getClaudeModelLabel`: trimmed lookup; unknown/blank → nil.
    public static func label(for model: String?) -> String? {
        let trimmed = model?.trimmingCharacters(in: .whitespaces) ?? ""
        guard !trimmed.isEmpty else { return nil }
        return labels[trimmed]
    }
}

/// `CLAUDE_EFFORT_LABELS` / `CLAUDE_EFFORT_LEVELS`.
public enum ClaudeEfforts {
    /// Levels in ascending order.
    public static let levels: [String] = ["low", "medium", "high", "xhigh", "max"]

    private static let labels: [String: String] = [
        "low": "Low",
        "medium": "Medium",
        "high": "High",
        "xhigh": "XHigh",
        "max": "Max",
    ]

    public static func label(for level: String) -> String? {
        labels[level]
    }
}

/// One picker row: `value == nil` means "clear back to the agent default"
/// (wire `model: null` / `effort: null`).
public struct CatalogOption: Equatable, Hashable, Sendable {
    public let value: String?
    public let label: String
    /// The gateway (hub catalog `sourceName`) the row is listed under — the
    /// picker draws it as a section title. Nil = ungrouped.
    public let group: String?
    /// Listed but not usable where the session runs (`available == false`):
    /// the row stays visible, greyed out, and must not be selectable.
    public let disabled: Bool
    /// Why, in words (``ModelCatalogText/unavailableReason(_:)``), when `disabled`.
    public let disabledReason: String?

    public init(
        value: String?,
        label: String,
        group: String? = nil,
        disabled: Bool = false,
        disabledReason: String? = nil
    ) {
        self.value = value
        self.label = label
        self.group = group
        self.disabled = disabled
        self.disabledReason = disabledReason
    }
}

/// A picker row that can sit under a group heading (the gateway of a
/// catalog row).
public protocol GroupedOption {
    var group: String? { get }
}

extension CatalogOption: GroupedOption {}
extension NewSessionOption: GroupedOption {}

/// Picker rows under one heading; `name == nil` for the rows that belong to
/// no group (the Default row, a bare list).
public struct OptionGroup<Option: Equatable & Sendable>: Equatable, Sendable {
    public let name: String?
    public var options: [Option]

    public init(name: String?, options: [Option]) {
        self.name = name
        self.options = options
    }
}

/// Option-list builders for the session config sheet.
public enum ModelCatalog {
    /// `normalizeClaudeComposerModel`: `auto`/`default`/blank collapse to nil
    /// (the Default row).
    public static func normalizeClaudeModel(_ model: String?) -> String? {
        let trimmed = model?.trimmingCharacters(in: .whitespaces) ?? ""
        if trimmed.isEmpty || trimmed == "auto" || trimmed == "default" {
            return nil
        }
        return trimmed
    }

    /// `getClaudeComposerModelOptions`: Default first, then a synthetic row
    /// for a current model outside the preset list, then the presets.
    public static func claudeModelOptions(currentModel: String?) -> [CatalogOption] {
        let normalized = normalizeClaudeModel(currentModel)
        var options = [CatalogOption(value: nil, label: "Default")]
        if let normalized, !ClaudeModels.presets.contains(normalized) {
            options.append(CatalogOption(
                value: normalized,
                label: ClaudeModels.label(for: normalized) ?? normalized
            ))
        }
        for preset in ClaudeModels.presets {
            options.append(CatalogOption(
                value: preset,
                label: ClaudeModels.label(for: preset) ?? preset
            ))
        }
        return options
    }

    /// `normalizeClaudeComposerEffort`: lowercased; `auto`/`default`/blank → nil.
    public static func normalizeClaudeEffort(_ effort: String?) -> String? {
        let trimmed = effort?.trimmingCharacters(in: .whitespaces).lowercased() ?? ""
        if trimmed.isEmpty || trimmed == "auto" || trimmed == "default" {
            return nil
        }
        return trimmed
    }

    /// `getClaudeComposerEffortOptions`: Auto first, synthetic current, then
    /// the levels.
    public static func claudeEffortOptions(currentEffort: String?) -> [CatalogOption] {
        let normalized = normalizeClaudeEffort(currentEffort)
        var options = [CatalogOption(value: nil, label: "Auto")]
        if let normalized, !ClaudeEfforts.levels.contains(normalized) {
            options.append(CatalogOption(
                value: normalized,
                label: ClaudeEfforts.label(for: normalized) ?? capitalizedFirst(normalized)
            ))
        }
        for level in ClaudeEfforts.levels {
            options.append(CatalogOption(
                value: level,
                label: ClaudeEfforts.label(for: level) ?? capitalizedFirst(level)
            ))
        }
        return options
    }

    /// Kotlin `replaceFirstChar { uppercase }` twin, shared with the codex
    /// effort rows built from wire level ids.
    public static func capitalizedFirst(_ value: String) -> String {
        guard let first = value.first else { return value }
        return first.uppercased() + value.dropFirst()
    }

    /// Buckets picker rows by their group the way the web `ModelSelector`
    /// does: the rows without a group lead as one unnamed bucket, then each
    /// group in the order it first appears, rows keeping their order.
    public static func grouped<O: GroupedOption>(_ options: [O]) -> [OptionGroup<O>] {
        var unnamed: [O] = []
        var groups: [OptionGroup<O>] = []
        var positions: [String: Int] = [:]
        for option in options {
            guard let name = option.group else {
                unnamed.append(option)
                continue
            }
            if let position = positions[name] {
                groups[position].options.append(option)
            } else {
                positions[name] = groups.count
                groups.append(OptionGroup(name: name, options: [option]))
            }
        }
        return unnamed.isEmpty ? groups : [OptionGroup(name: nil, options: unnamed)] + groups
    }
}
