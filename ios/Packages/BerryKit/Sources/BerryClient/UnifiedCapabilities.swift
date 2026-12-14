import Foundation
import BerryProtocol

/// One instance per paired APIClient. No process-wide grant and no public-health inference.
actor UnifiedCapabilities {
    enum Feature: String, CaseIterable, Sendable {
        case timelineRead, timelineRange, changeCheck, previewBatch, sessionCommands, agentDirectory
    }
    private var features: Set<Feature> = []
    private var revision = 0
    func enabled(_ feature: Feature) -> Bool { features.contains(feature) }
    func withdraw(_ feature: Feature) { features.remove(feature) }
    func begin() -> Int { revision &+= 1; return revision }
    func replace(_ next: Set<Feature>, ifCurrent expected: Int? = nil) {
        if let expected, expected != revision { return }
        features = next
    }
}

extension APIClient {
    /// The same authenticated discovery used by Android in a partial rollout.
    /// Old hubs answer 404; optional negotiation never blocks cold-start reads.
    public func discoverUnifiedAPI() async {
        struct Reply: Decodable { let contract: Int; let capabilities: [String: JSONValue] }
        let revision = await unified.begin()
        var flags: Set<UnifiedCapabilities.Feature> = []
        do {
            let reply: Reply = try await request(.get, "/api/client-capabilities")
            if reply.contract == 1 {
                for feature in UnifiedCapabilities.Feature.allCases {
                    if reply.capabilities[feature.rawValue] == .number(1) { flags.insert(feature) }
                }
            }
        } catch { /* Legacy or unavailable: leave normal reads in charge. */ }
        guard !Task.isCancelled else { return }
        await unified.replace(flags, ifCurrent: revision)
    }
}
