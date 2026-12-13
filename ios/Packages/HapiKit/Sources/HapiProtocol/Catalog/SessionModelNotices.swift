import Foundation

/// The words of the two session notices — the package's English (the app
/// maps it to `Localizable.xcstrings`), the web's `modelCatalog.fallback.*`
/// and `modelCatalog.planStale.*`.
public enum ModelNoticeText {
    public static let fallbackTitle = "Running on another model than planned"
    /// Places: what it runs on, what was planned, why.
    public static let fallbackBody = "This is running on %@; planned was %@ (%@)."
    /// Places: the model, its gateway.
    public static let modelOnGateway = "%@ on %@"
    /// What it runs on, in words, when the hub recorded no model for it.
    public static let machineDefault = "the machine's own default model"
    public static let planStaleTitle = "The model list changed; reopen to pick it up"
    /// Place: why the change could not be handed over.
    public static let planStaleBody =
        "This session still runs on what the list said before the change, because the change could not be handed to its process (%@). Reopen it once and it runs on the list as it is now."
    /// `gateway-changed`.
    public static let planStaleGatewayChanged = "its gateway moved or was removed, or the list was switched off"
    /// `push-failed`.
    public static let planStalePushFailed = "its process refused the new setup"

    /// Why a plan went stale, as the hub codes it. A code that is not here
    /// is shown as it is.
    public static func planStaleReason(_ reasonCode: String) -> String {
        switch reasonCode {
        case "gateway-changed": return planStaleGatewayChanged
        case "push-failed": return planStalePushFailed
        default: return reasonCode
        }
    }

    /// The sentences of the catalog among these words — the keys the app
    /// must have a translation for.
    public static let catalogKeys: [String] = [
        fallbackTitle, machineDefault, planStaleTitle, planStaleGatewayChanged, planStalePushFailed,
    ]
    /// The sentences with places, among these words.
    public static let catalogFormats: [String] = [fallbackBody, modelOnGateway, planStaleBody]
}

/// One notice a session's metadata carries: the session runs on another
/// model than the one it was planned on, or the hub's model list changed
/// under it and the change could not reach its process (web
/// `ModelFallbackNotice`).
public struct SessionModelNotice: Equatable, Sendable, Identifiable {
    public enum Kind: String, Sendable {
        /// The hub's model list changed under the running session.
        case planStale
        /// The session runs on another model than the one it was planned on.
        case fallback
    }

    /// A piece of the body.
    public enum Part: Equatable, Sendable {
        /// A model's or a gateway's name, shown as it is.
        case verbatim(String)
        /// A sentence of the catalog: its English, to be said in the user's language.
        case key(String)
        /// A sentence of the catalog with places (its English as a `%@`
        /// format), and the parts that fill them.
        case format(String, [Part])
    }

    public let kind: Kind
    /// This exact record. A notice closed on it stays closed until the
    /// hub writes another record.
    public let identity: String
    /// The catalog's English: the title as it is.
    public let title: String
    /// The catalog's English: the body as a `%@` format, its places filled
    /// in order by `bodyParts`.
    public let bodyFormat: String
    public let bodyParts: [Part]

    public var id: String { identity }

    /// The notice in the package's English (tests, previews). The app says
    /// the keys and the formats in the user's language instead.
    public func rendered() -> (title: String, body: String) {
        (title, String(format: bodyFormat, arguments: SessionModelNotices.arguments(bodyParts)))
    }
}

/// The notices a session's metadata carries.
public enum SessionModelNotices {
    /// Both records, the stale plan first (as the web lists them); none for
    /// a session without the records or with them cleared. A model is
    /// named, not shown as the value it is stored as, and with its
    /// gateway's name when `gatewayName` knows the gateway.
    public static func notices(
        metadata: SessionMetadata?,
        gatewayName: (String) -> String? = { _ in nil }
    ) -> [SessionModelNotice] {
        var result: [SessionModelNotice] = []
        if let stale = metadata?.modelPlanStale {
            result.append(SessionModelNotice(
                kind: .planStale,
                identity: "plan-stale|\(stale.reasonCode)|\(stale.at)",
                title: ModelNoticeText.planStaleTitle,
                bodyFormat: ModelNoticeText.planStaleBody,
                bodyParts: [.key(ModelNoticeText.planStaleReason(stale.reasonCode))]
            ))
        }
        if let fallback = metadata?.modelFallback {
            result.append(SessionModelNotice(
                kind: .fallback,
                identity: "fallback|\(fallback.from)|\(fallback.fromSourceId ?? "-")|\(fallback.to)|\(fallback.toSourceId ?? "-")|\(fallback.at)|\(fallback.reasonCode)",
                title: ModelNoticeText.fallbackTitle,
                bodyFormat: ModelNoticeText.fallbackBody,
                bodyParts: [
                    runningOn(fallback.to, sourceId: fallback.toSourceId, gatewayName: gatewayName),
                    runningOn(fallback.from, sourceId: fallback.fromSourceId, gatewayName: gatewayName),
                    .key(ModelCatalogText.unavailableReason(fallback.reasonCode)),
                ]
            ))
        }
        return result
    }

    /// The model a stored value names, without what only says where it
    /// runs (web `sessionModelName`): dsh's `[route, model]` pair, the
    /// catalog's `src_…:model`.
    public static func modelName(_ value: String) -> String {
        if let pair = AgentModelCatalog.parseDshModelValue(value) { return pair.modelId }
        if let catalog = ClaudeModelCatalog.parseCatalogValue(value) { return catalog.model }
        return value
    }

    /// A model the hub recorded, with its gateway's name when it is known.
    /// The hub records no model (`to` empty) when it started the session on
    /// the machine's own default: that is said in words, not left blank.
    static func runningOn(_ model: String, sourceId: String?, gatewayName: (String) -> String?) -> SessionModelNotice.Part {
        let name = modelName(model).trimmingCharacters(in: .whitespaces)
        guard !name.isEmpty else { return .key(ModelNoticeText.machineDefault) }
        guard let sourceId, let gateway = gatewayName(sourceId) else { return .verbatim(name) }
        return .format(ModelNoticeText.modelOnGateway, [.verbatim(name), .verbatim(gateway)])
    }

    /// A part in the package's English.
    static func text(_ part: SessionModelNotice.Part) -> String {
        switch part {
        case .verbatim(let value), .key(let value):
            return value
        case .format(let format, let parts):
            return String(format: format, arguments: arguments(parts))
        }
    }

    static func arguments(_ parts: [SessionModelNotice.Part]) -> [CVarArg] {
        parts.map { text($0) }
    }
}
