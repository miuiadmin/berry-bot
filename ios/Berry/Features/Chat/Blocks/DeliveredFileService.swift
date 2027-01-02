import Foundation
import BerryClient
import BerryProtocol

/// Hub file API wrapper used by `DeliveredFileCardView` (P11 / 2.2-W2-07):
/// short-lived download tickets, pinning, and Phase 3 share links.
final class DeliveredFileService: @unchecked Sendable {
    private let api: APIClient

    init(api: APIClient) {
        self.api = api
    }

    /// Mint a 120-second download ticket and resolve its hub-relative URLs.
    func downloadURLs(fileId: String) async throws -> (download: URL, inline: URL) {
        let ticket = try await api.createFileDownloadTicket(fileId: fileId)
        let download = api.resolveHubURL(ticket.downloadUrl)
        let inline = api.resolveHubURL(ticket.inlineUrl)
        guard let downloadURL = download ?? inline else {
            throw APIError(status: 500, code: "invalid_download_url", body: nil)
        }
        return (downloadURL, inline ?? downloadURL)
    }

    /// Create a time-limited share link and resolve its public URL.
    func createShare(
        fileId: String,
        expiresInSeconds: Int? = nil,
        maxDownloads: Int? = nil
    ) async throws -> (share: FileShareLink, url: URL) {
        let created = try await api.createFileShare(
            fileId: fileId,
            expiresInSeconds: expiresInSeconds,
            maxDownloads: maxDownloads
        )
        guard let url = api.resolveHubURL(created.url) else {
            throw APIError(status: 500, code: "invalid_share_url", body: nil)
        }
        return (created.share, url)
    }

    func revokeShare(fileId: String, shareId: String) async throws {
        _ = try await api.revokeFileShare(fileId: fileId, shareId: shareId)
    }

    func setPinned(fileId: String, pinned: Bool) async throws {
        _ = try await api.patchFile(fileId: fileId, pinned: pinned)
    }
}
