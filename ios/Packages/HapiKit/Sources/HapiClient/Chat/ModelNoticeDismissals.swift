import Foundation

/// Which model notices (``SessionModelNotice``) the user closed, per
/// session. A notice stays closed for the record it was closed on; a later
/// record — the hub writes another when the session falls back again, or
/// the list changes again — is said again. The hub clears a record itself
/// once it no longer applies. All access happens on the main actor (the
/// chat screen's isolation), so implementations may be plain synchronous
/// stores.
@MainActor
public protocol ModelNoticeDismissals: AnyObject {
    /// The identities of this session's closed notices.
    func dismissedNoticeIds(sessionId: String) -> Set<String>

    /// Closes the notice of this identity for this session.
    func dismissNotice(id: String, sessionId: String)
}

/// An in-memory store for tests and previews.
public final class InMemoryModelNoticeDismissals: ModelNoticeDismissals {
    private var storage: [String: Set<String>] = [:]

    public init() {}

    public func dismissedNoticeIds(sessionId: String) -> Set<String> {
        storage[sessionId] ?? []
    }

    public func dismissNotice(id: String, sessionId: String) {
        storage[sessionId, default: []].insert(id)
    }
}

/// `UserDefaults`-backed dismissals, keyed
/// `model-notice-dismissed:<scope>:<sessionId>` (scope = hub origin, so
/// multi-hub sessions never collide). The last few identities of a session
/// are kept; an older one names a record the hub has long replaced.
public final class UserDefaultsModelNoticeDismissals: ModelNoticeDismissals {
    private static let kept = 8

    private let defaults: UserDefaults
    private let scope: String

    public init(scope: String, defaults: UserDefaults = .standard) {
        self.scope = scope
        self.defaults = defaults
    }

    private func key(_ sessionId: String) -> String {
        "model-notice-dismissed:\(scope):\(sessionId)"
    }

    public func dismissedNoticeIds(sessionId: String) -> Set<String> {
        Set(defaults.stringArray(forKey: key(sessionId)) ?? [])
    }

    public func dismissNotice(id: String, sessionId: String) {
        var ids = defaults.stringArray(forKey: key(sessionId)) ?? []
        ids.removeAll { $0 == id }
        ids.append(id)
        defaults.set(Array(ids.suffix(Self.kept)), forKey: key(sessionId))
    }
}
