import Foundation
import BerryProtocol

/// `POST /api/visibility` reporting (A-M3ab — the Android `VisibilityReporter`
/// twin): tracks the hub-minted subscription id of every live SSE pipe (fed
/// by ``onHandshake(key:subscriptionId:)`` from each pipe's handshake) and
/// reports foreground/background flips so the hub can suppress redundant push
/// notifications while the app is visibly connected.
///
/// Connect-time visibility already rides the SSE URL (`SSEClient` sends
/// `visibility=visible`), so only *transitions after connect* need a POST. A
/// `404` means the subscription died server-side — the entry is dropped (the
/// reconnect handshake re-registers a fresh id). Entries for closed pipes
/// self-heal the same way: the next flip 404s and prunes them.
@MainActor
public final class VisibilityReporter {
    private let setVisibility: @Sendable (String, VisibilityState) async throws -> Void
    private var subscriptionIds: [String: String] = [:]
    private var foreground = true
    private var reporting: Set<String> = []

    public init(setVisibility: @escaping @Sendable (String, VisibilityState) async throws -> Void) {
        self.setVisibility = setVisibility
    }

    /// Handshake hook: remember `subscriptionId` for the pipe identified by
    /// `key` (e.g. `"global"`, `"session:<id>"`). Nil ids (older hubs) are
    /// ignored.
    ///
    /// If the app is already in the background when the handshake lands (the
    /// connection's URL said `visibility=visible`), `hidden` is reported at
    /// once: a `hold=true` connection only starts its hidden countdown on a
    /// `hidden` report, so without this it would be kept open indefinitely.
    public func onHandshake(key: String, subscriptionId: String?) {
        guard let subscriptionId else { return }
        subscriptionIds[key] = subscriptionId
        guard !foreground else { return }
        report(key: key, id: subscriptionId)
    }

    /// Lifecycle input: one in-flight request per live subscription. An older hidden
    /// response must not overtake a later visible transition or outlive a 404.
    public func setForeground(_ isForeground: Bool) {
        guard foreground != isForeground else { return }
        foreground = isForeground
        for (key, id) in subscriptionIds { report(key: key, id: id) }
    }

    private func report(key: String, id: String) {
        guard reporting.insert(id).inserted else { return }
        Task { [weak self] in
            guard let self else { return }
            defer { self.reporting.remove(id) }
            while self.subscriptionIds[key] == id {
                let sent = self.foreground
                do {
                    try await self.setVisibility(id, sent ? .visible : .hidden)
                } catch let error as APIError where error.status == 404 {
                    // A newer handshake may already have replaced this pipe.
                    if self.subscriptionIds[key] == id { self.subscriptionIds.removeValue(forKey: key) }
                    return
                } catch {
                    // Only a newer transition warrants another attempt here.
                }
                if sent == self.foreground { return }
            }
        }
    }
}
