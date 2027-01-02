import Foundation

/// Native presentation contract for a delivered file card (`artifact.file` /
/// legacy `delivered-file` payload, Berry 2.2 W2-07 P11 Phase 3).
///
/// Shared by the iOS FileCard and its unit tests; pure Foundation so it builds
/// on Linux as well as macOS.
public struct DeliveredFileCard: Equatable, Sendable {
    public var fileId: String
    public var fileName: String
    public var mimeType: String
    public var size: Int64
    public var sha256: String?
    public var title: String?
    public var caption: String?
    public var expiresAt: Int?

    public init(
        fileId: String,
        fileName: String,
        mimeType: String = "application/octet-stream",
        size: Int64 = 0,
        sha256: String? = nil,
        title: String? = nil,
        caption: String? = nil,
        expiresAt: Int? = nil
    ) {
        self.fileId = fileId
        self.fileName = fileName
        self.mimeType = mimeType
        self.size = size
        self.sha256 = sha256
        self.title = title
        self.caption = caption
        self.expiresAt = expiresAt
    }

    /// Parse from the legacy `delivered-file` message payload or the
    /// `artifact.file` event payload (camelCase or snake_case keys).
    public init?(wire: JSONValue) {
        guard let object = wire.objectValue else { return nil }
        guard let fileId = Self.nonEmptyString(object["fileId"] ?? object["file_id"]) else { return nil }
        let fileName = Self.nonEmptyString(object["filename"])
            ?? Self.nonEmptyString(object["fileName"])
            ?? Self.nonEmptyString(object["file_name"])
            ?? fileId
        let mimeType = Self.nonEmptyString(object["mimeType"])
            ?? Self.nonEmptyString(object["mime_type"])
            ?? "application/octet-stream"
        let rawSize = (object["size"]?.numberValue).flatMap { $0.isFinite ? $0 : nil } ?? 0
        let size = Int64(max(0, rawSize.rounded(.towardZero)))
        let rawExpires = object["expiresAt"]?.numberValue ?? object["expires_at"]?.numberValue
        let expiresAt = rawExpires.flatMap { $0.isFinite ? Int($0.rounded(.towardZero)) : nil }
        self.init(
            fileId: fileId,
            fileName: fileName,
            mimeType: mimeType,
            size: size,
            sha256: Self.nonEmptyString(object["sha256"]),
            title: Self.nonEmptyString(object["title"]),
            caption: Self.nonEmptyString(object["caption"]),
            expiresAt: expiresAt
        )
    }

    private static func nonEmptyString(_ value: JSONValue?) -> String? {
        guard let text = value?.stringValue else { return nil }
        return text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : text
    }

    /// Title shown on the card (falls back to the file name).
    public var displayTitle: String {
        if let title, !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return title
        }
        return fileName
    }

    public var badgeLabel: String {
        let ext = (fileName as NSString).pathExtension.lowercased()
        let mime = mimeType.lowercased()
        if ext == "pdf" || mime == "application/pdf" { return "PDF" }
        if ["xlsx", "xls", "csv"].contains(ext) || mime.contains("spreadsheet") || mime == "text/csv" {
            return ext.isEmpty ? "XLS" : ext.uppercased()
        }
        if ["zip", "tar", "gz", "zst", "7z"].contains(ext) || mime.contains("zip") {
            return ext.isEmpty ? "ZIP" : ext.uppercased()
        }
        if mime.hasPrefix("image/") { return ext.isEmpty ? "IMG" : ext.uppercased() }
        if ["apk", "ipa", "dmg"].contains(ext) { return ext.uppercased() }
        return ext.isEmpty ? "FILE" : String(ext.prefix(4)).uppercased()
    }

    public func isExpired(nowMs: Int) -> Bool {
        guard let expiresAt else { return false }
        return expiresAt <= nowMs
    }

    /// Human expiry hint (`nil` when the file never expires and is not pinned).
    public func expiryLabel(nowMs: Int, pinned: Bool = false) -> String? {
        if pinned { return "已永久保留" }
        guard let expiresAt else { return nil }
        let remaining = expiresAt - nowMs
        if remaining <= 0 { return "已过期" }
        let dayMs = 24 * 60 * 60 * 1000
        let days = Int((Double(remaining) / Double(dayMs)).rounded(.up))
        if days >= 1 { return "\(days) 天后自动清理" }
        let hours = max(1, Int((Double(remaining) / (60 * 60 * 1000.0)).rounded(.up)))
        return "\(hours) 小时后自动清理"
    }

    public static func formatBytes(_ bytes: Int64) -> String {
        if bytes <= 0 { return "0 B" }
        if bytes < 1024 { return "\(bytes) B" }
        if bytes < 1024 * 1024 {
            let kb = Double(bytes) / 1024.0
            return String(format: kb < 10 ? "%.1f KB" : "%.0f KB", kb)
        }
        if bytes < 1024 * 1024 * 1024 {
            let mb = Double(bytes) / (1024.0 * 1024.0)
            return String(format: mb < 100 ? "%.1f MB" : "%.0f MB", mb)
        }
        let gb = Double(bytes) / (1024.0 * 1024.0 * 1024.0)
        return String(format: "%.2f GB", gb)
    }

    public var sizeLabel: String { Self.formatBytes(size) }

    public static func isPreviewable(mimeType: String, fileName: String) -> Bool {
        let mime = mimeType.lowercased()
        let ext = (fileName as NSString).pathExtension.lowercased()
        return mime == "application/pdf"
            || mime.hasPrefix("image/")
            || mime.hasPrefix("text/")
            || mime == "application/json"
            || ["pdf", "txt", "md"].contains(ext)
    }

    public var canPreview: Bool { Self.isPreviewable(mimeType: mimeType, fileName: fileName) }

    /// Absolute public share URL for a token minted by `POST /api/v1/files/{id}/share`.
    public static func shareUrl(origin: String, token: String) -> String {
        let trimmed = origin.hasSuffix("/") ? String(origin.dropLast()) : origin
        return "\(trimmed)/s/\(token)"
    }
}
