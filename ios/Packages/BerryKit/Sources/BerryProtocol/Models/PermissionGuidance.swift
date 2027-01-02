import Foundation

/// iOS permission guidance helpers (`W0-11` / OS-authorization guidance):
/// local-network reachability, file handoff, and notification authorization
/// are surfaced as explicit guidance instead of silent failures.

public enum PermissionGuidance: String, CaseIterable, Equatable, Sendable {
    case notifications
    case localNetwork
    case files
}

public enum PermissionGuidanceAction: Equatable, Sendable {
    /// Open this app's page in system Settings.
    case openSystemSettings
    /// Ask the system for notification authorization.
    case requestNotifications
    /// Nothing to request; the in-app handoff is available.
    case noAction
}

public struct PermissionGuidanceItem: Equatable, Sendable {
    public let kind: PermissionGuidance
    public let detailKey: String
    public let action: PermissionGuidanceAction

    public init(kind: PermissionGuidance, detailKey: String, action: PermissionGuidanceAction) {
        self.kind = kind
        self.detailKey = detailKey
        self.action = action
    }
}

/// Host classification for local-network prompts. A hub reached over a
/// private/LAN address or `.local` hostname needs the iOS Local Network
/// permission; a public HTTPS host does not.
public enum LocalNetworkAddress {
    public static func isLocalNetworkHost(_ rawHost: String) -> Bool {
        var host = rawHost.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if host.hasPrefix("["), host.hasSuffix("]") {
            host = String(host.dropFirst().dropLast())
        }
        if let colon = host.firstIndex(of: ":"), !host.hasPrefix("[") {
            // host:port form (no bracketed IPv6).
            let head = String(host[..<colon])
            if head.contains(".") || head == "localhost" {
                host = head
            }
        }
        if host == "localhost" || host == "::1" || host == "127.0.0.1" {
            return true
        }
        if host.hasSuffix(".local") || host.hasSuffix(".lan") {
            return true
        }
        let octets = host.split(separator: ".", omittingEmptySubsequences: false)
        guard octets.count == 4, let first = Int(octets[0]), let second = Int(octets[1]),
              octets.allSatisfy({ Int($0).map { $0 >= 0 && $0 <= 255 } ?? false }) else {
            return false
        }
        if first == 10 { return true }
        if first == 192 && second == 168 { return true }
        if first == 172 && (16...31).contains(second) { return true }
        if first == 169 && second == 254 { return true }
        return false
    }

    /// Extract the host part of a hub URL string (nil when unparseable).
    public static func host(of urlString: String) -> String? {
        let trimmed = urlString.trimmingCharacters(in: .whitespacesAndNewlines)
        if let host = URLComponents(string: trimmed)?.host, !host.isEmpty {
            return host
        }
        var candidate = trimmed
        if let schemeRange = candidate.range(of: "://") {
            candidate = String(candidate[schemeRange.upperBound...])
        }
        if let slash = candidate.firstIndex(of: "/") {
            candidate = String(candidate[..<slash])
        }
        if let at = candidate.lastIndex(of: "@") {
            candidate = String(candidate[candidate.index(after: at)...])
        }
        if !candidate.hasPrefix("["), let colon = candidate.firstIndex(of: ":"),
           candidate[colon...].dropFirst().allSatisfy(\.isNumber) {
            candidate = String(candidate[..<colon])
        }
        return candidate.isEmpty ? nil : candidate
    }

    public static func needsLocalNetworkPermission(forHubUrl urlString: String) -> Bool {
        guard let host = host(of: urlString) else { return false }
        return isLocalNetworkHost(host)
    }

    public static func requiresPlainHTTP(forHubUrl urlString: String) -> Bool {
        let trimmed = urlString.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return trimmed.hasPrefix("http://")
    }
}

/// Ordered guidance rows for Settings → Permissions.
public enum PermissionGuidanceCatalog {
    public static func items(notificationsAuthorized: Bool) -> [PermissionGuidanceItem] {
        [
            .init(
                kind: .notifications,
                detailKey: notificationsAuthorized
                    ? "Machine notifications are enabled on this device."
                    : "Allow notifications to receive permission requests, questions and finished turns.",
                action: notificationsAuthorized ? .noAction : .requestNotifications
            ),
            .init(
                kind: .localNetwork,
                detailKey: "A hub on your LAN prompts for Local Network access the first time you connect. Allow it so pairing and live updates keep working away from the internet.",
                action: .openSystemSettings
            ),
            .init(
                kind: .files,
                detailKey: "Exports and delivered files use the system share sheet and Files picker. If saving fails, check Files access in system Settings.",
                action: .openSystemSettings
            ),
        ]
    }
}
