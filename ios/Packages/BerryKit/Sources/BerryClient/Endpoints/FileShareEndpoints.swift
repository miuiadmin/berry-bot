import Foundation
import BerryProtocol

/// File delivery / share endpoints (P11 / Berry 2.2 W2-07):
/// `POST /api/v1/files/{id}/download-ticket`, `PATCH /api/v1/files/{id}`, and
/// the Phase 3 share-link lifecycle (`POST .../share`, `GET .../shares`,
/// `DELETE .../share/{shareId}`).
public struct FileDownloadTicketResponse: Decodable, Equatable, Sendable {
    public let fileId: String
    public let ticket: String
    public let expiresAt: Int64
    public let downloadUrl: String
    public let inlineUrl: String
}

public struct FileShareLink: Decodable, Equatable, Sendable {
    public let id: String
    public let fileId: String
    public let expiresAt: Int64
    public let maxDownloads: Int?
    public let downloadCount: Int
    public let revokedAt: Int64?
    public let createdAt: Int64
    public let status: String
}

public struct CreateFileShareResponse: Decodable, Equatable, Sendable {
    public let share: FileShareLink
    public let token: String
    public let url: String
}

public struct FileShareLinkResponse: Decodable, Equatable, Sendable {
    public let share: FileShareLink
}

public struct FileShareListResponse: Decodable, Equatable, Sendable {
    public let shares: [FileShareLink]
}

public struct FileEnvelope: Decodable, Sendable {
    public let file: JSONValue
}

struct CreateFileShareBody: Encodable {
    var expiresInSeconds: Int?
    var maxDownloads: Int?
}

struct PatchFileBody: Encodable {
    var pinned: Bool?
    var title: String?
    var expiresAt: Int64?

    enum CodingKeys: String, CodingKey {
        case pinned, title, expiresAt
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        if let pinned { try container.encode(pinned, forKey: .pinned) }
        if let title { try container.encode(title, forKey: .title) }
        if let expiresAt { try container.encode(expiresAt, forKey: .expiresAt) }
    }
}

extension APIClient {
    /// `POST /api/v1/files/{id}/download-ticket` — 120-second single-file ticket.
    public func createFileDownloadTicket(fileId: String) async throws -> FileDownloadTicketResponse {
        try await request(
            .post,
            "/api/v1/files/\(encodePathComponent(fileId))/download-ticket",
            body: EmptyBody()
        )
    }

    /// `PATCH /api/v1/files/{id}` — toggle `pinned`, rename or change expiry.
    public func patchFile(
        fileId: String,
        pinned: Bool? = nil,
        title: String? = nil,
        expiresAt: Int64? = nil
    ) async throws -> FileEnvelope {
        try await request(
            .patch,
            "/api/v1/files/\(encodePathComponent(fileId))",
            body: PatchFileBody(pinned: pinned, title: title, expiresAt: expiresAt)
        )
    }

    /// `POST /api/v1/files/{id}/share` — create a time-limited public link.
    /// The plaintext `token` is returned once; `url` is hub-relative.
    public func createFileShare(
        fileId: String,
        expiresInSeconds: Int? = nil,
        maxDownloads: Int? = nil
    ) async throws -> CreateFileShareResponse {
        try await request(
            .post,
            "/api/v1/files/\(encodePathComponent(fileId))/share",
            body: CreateFileShareBody(expiresInSeconds: expiresInSeconds, maxDownloads: maxDownloads)
        )
    }

    /// `GET /api/v1/files/{id}/shares` — share-link metadata (no tokens).
    public func listFileShares(fileId: String) async throws -> FileShareListResponse {
        try await request(.get, "/api/v1/files/\(encodePathComponent(fileId))/shares")
    }

    /// `DELETE /api/v1/files/{id}/share/{shareId}` — revoke one link.
    public func revokeFileShare(fileId: String, shareId: String) async throws -> FileShareLinkResponse {
        try await request(
            .delete,
            "/api/v1/files/\(encodePathComponent(fileId))/share/\(encodePathComponent(shareId))"
        )
    }

    /// Resolve a hub-relative path (e.g. `/s/{token}`) against this client's origin.
    public func resolveHubURL(_ path: String) -> URL? {
        if let absolute = URL(string: path), absolute.scheme != nil { return absolute }
        return URL(string: path, relativeTo: baseURL)?.absoluteURL
    }
}

struct EmptyBody: Encodable {}
