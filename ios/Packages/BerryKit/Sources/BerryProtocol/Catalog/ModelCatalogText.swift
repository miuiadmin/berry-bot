import Foundation

/// Why a model of the hub's catalog cannot be used where the session runs,
/// in plain words — the package layer's English (it stays language-free;
/// the app maps these exact strings to `Localizable.xcstrings`). A port of
/// the web's `formatModelUnavailableReason` and `modelSwitchRefusalMessage`
/// (`web/src/lib/modelCatalogLabels.ts`).
public enum ModelCatalogText {
    /// `http-401` / `http-403`: the gateway refused the machine's key.
    public static let badKey = "Wrong key"
    /// `network` / `timeout`: the machine could not reach the gateway.
    public static let unreachable = "This machine can't connect"
    /// Everything else, including `no-key` and `not-mounted`.
    public static let unavailable = "This machine can't use it"
    /// `machine-offline`: the gateway's key is on another machine, and no
    /// machine holding one is connected.
    public static let machineOffline = "That machine is offline"
    /// `machine-old-runner`: a machine holding the key is connected, but its
    /// Berry Bot is of a build that cannot make the call.
    public static let machineOldRunner = "That machine's Berry Bot needs an update"
    /// `model-missing`: the model was ticked, so it is listed, but the
    /// gateway did not offer it the last time it was read.
    public static let modelMissing = "The gateway did not list this model last time"
    /// `catalog-unavailable`: a new session named a model of the catalog
    /// and the hub could not hand its runner the plan that puts the session
    /// on that model's gateway (the catalog did not answer, or answered
    /// with nothing to start with). Only ever a refusal of a new session.
    public static let catalogUnavailable =
        "The model list could not answer right now. Try again in a moment, or pick a model of this machine's own."
    /// The create form's mark on a selected model the catalog no longer
    /// offers (web `newSession.claudeModel.notListed`).
    public static let noLongerListed = "no longer listed"
    /// `session-started-before-catalog`: the session's agent process was
    /// started by a build that cannot be given a gateway whose key is on
    /// another machine.
    public static let startedBeforeCatalog =
        "This session was started before the model list existed. Reopen it once to switch to a model of another gateway."
    /// `session-started-locally`: the session was resumed from a terminal
    /// (`berry-bot resume`), which gives its process no such gateway either.
    public static let startedLocally =
        "This session was resumed from a terminal. Reopen it once to switch to a model of another gateway."

    /// The words for a refused model switch, and for a refused new session
    /// on such a model: the hub answers 409 `model_unavailable` with a
    /// `reasonCode` (web `modelSwitchRefusalMessage`).
    public static func modelSwitchRefusal(reasonCode: String?) -> String {
        switch reasonCode {
        case "session-started-before-catalog": return startedBeforeCatalog
        case "session-started-locally": return startedLocally
        default: return unavailableReason(reasonCode)
        }
    }

    /// The words for a catalog row's `unavailableReason` code. A code this
    /// build does not know falls back to the plain "cannot use it".
    public static func unavailableReason(_ reasonCode: String?) -> String {
        switch reasonCode {
        case "http-401", "http-403": return badKey
        case "network", "timeout": return unreachable
        case "machine-offline": return machineOffline
        case "machine-old-runner": return machineOldRunner
        case "model-missing": return modelMissing
        case "catalog-unavailable": return catalogUnavailable
        default: return unavailable
        }
    }
}
