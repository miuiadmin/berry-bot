import BerryClient
import BerryProtocol
import SwiftUI
import UIKit

private struct DeliveredFileServiceKey: EnvironmentKey {
    static let defaultValue: DeliveredFileService? = nil
}

extension EnvironmentValues {
    /// The open chat's file API service (download tickets, pin, share links).
    var deliveredFileService: DeliveredFileService? {
        get { self[DeliveredFileServiceKey.self] }
        set { self[DeliveredFileServiceKey.self] = newValue }
    }
}

/// Native iOS FileCard for an agent-delivered file (`artifact.file` /
/// `delivered-file`, Berry 2.2 W2-07 P11).
///
/// Mirrors the Web `DeliveredFileCard`: MIME badge, filename/size/expiry,
/// download/preview via a 120-second ticket opened in the system browser
/// (streaming download), pin toggle, and the Phase 3 time-limited share link
/// (copy link, system share sheet, revoke).
struct DeliveredFileCardView: View {
    let card: DeliveredFileCard

    @Environment(\.deliveredFileService) private var service
    @Environment(\.openURL) private var openURL
    @State private var busy: Busy?
    @State private var pinned: Bool
    @State private var expired: Bool
    @State private var errorText: String?
    @State private var share: ShareLinkState?
    @State private var shareSheetURL: URL?

    private enum Busy: Equatable {
        case download, preview, pin, share, revoke
    }

    private struct ShareLinkState: Equatable {
        let id: String
        let url: URL
        let expiresAt: Int64
    }

    init(card: DeliveredFileCard) {
        self.card = card
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        _pinned = State(initialValue: card.expiresAt == nil)
        _expired = State(initialValue: card.isExpired(nowMs: Int(now)))
    }

    init(block: DeliveredFileBlock) {
        self.init(card: DeliveredFileCard(
            fileId: block.fileId,
            fileName: block.fileName,
            mimeType: block.mimeType,
            size: block.size,
            sha256: block.sha256,
            title: block.title,
            caption: block.caption,
            expiresAt: block.expiresAt
        ))
    }

    private var nowMs: Int { Int(Date().timeIntervalSince1970 * 1000) }
    private var expiryLabel: String? { card.expiryLabel(nowMs: nowMs, pinned: pinned) }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 10) {
                Text(verbatim: card.badgeLabel)
                    .font(.caption2.weight(.bold))
                    .frame(width: 40, height: 40)
                    .background(Color(uiColor: .tertiarySystemFill), in: RoundedRectangle(cornerRadius: 10))
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: card.displayTitle)
                        .font(.subheadline.weight(.medium))
                        .lineLimit(1)
                    if card.displayTitle != card.fileName {
                        Text(verbatim: card.fileName)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                    Text(verbatim: [card.sizeLabel, expiryLabel].compactMap { $0 }.joined(separator: " · "))
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                    if let caption = card.caption, !caption.isEmpty {
                        Text(verbatim: caption)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .padding(.top, 2)
                    }
                }
                Spacer(minLength: 0)
            }

            HStack(spacing: 8) {
                Button(expired ? "已失效" : (busy == .download ? "准备中…" : "下载文件")) {
                    Task { await download(inline: false) }
                }
                .buttonStyle(.borderedProminent)
                .disabled(expired || busy != nil)

                if !expired && card.canPreview {
                    Button(busy == .preview ? "打开中…" : "预览") {
                        Task { await download(inline: true) }
                    }
                    .buttonStyle(.bordered)
                    .disabled(busy != nil)
                }
                if !expired {
                    Button(busy == .pin ? "保存中…" : (pinned ? "已钉住" : "永久保留")) {
                        Task { await togglePin() }
                    }
                    .buttonStyle(.bordered)
                    .disabled(busy != nil)
                }
                if !expired {
                    Button(busy == .share ? "生成中…" : "复制限时链接") {
                        Task { await createShare() }
                    }
                    .buttonStyle(.bordered)
                    .disabled(busy != nil)
                }
            }

            if let share, !expired {
                HStack(spacing: 8) {
                    Text(verbatim: "限时链接有效至 \(Self.formatDate(share.expiresAt))")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                    Button("复制") { UIPasteboard.general.string = share.url.absoluteString }
                        .font(.caption2)
                        .buttonStyle(.bordered)
                    Button("分享") { shareSheetURL = share.url }
                        .font(.caption2)
                        .buttonStyle(.bordered)
                    Button(busy == .revoke ? "撤销中…" : "撤销") {
                        Task { await revokeShare(share) }
                    }
                    .font(.caption2)
                    .buttonStyle(.bordered)
                    .disabled(busy != nil)
                }
            }

            if let errorText {
                Text(verbatim: errorText)
                    .font(.caption2)
                    .foregroundStyle(.red)
            }
        }
        .padding(12)
        .background(Color(uiColor: .secondarySystemBackground), in: RoundedRectangle(cornerRadius: 12))
        .sheet(isPresented: Binding(
            get: { shareSheetURL != nil },
            set: { if !$0 { shareSheetURL = nil } }
        )) {
            if let url = shareSheetURL {
                DeliveredFileShareSheet(items: [url])
            }
        }
    }

    private static func formatDate(_ epochMs: Int64) -> String {
        let formatter = DateFormatter()
        formatter.dateStyle = .short
        formatter.timeStyle = .short
        return formatter.string(from: Date(timeIntervalSince1970: Double(epochMs) / 1000))
    }

    @MainActor
    private func download(inline: Bool) async {
        guard let service, busy == nil else { return }
        busy = inline ? .preview : .download
        errorText = nil
        defer { busy = nil }
        do {
            let urls = try await service.downloadURLs(fileId: card.fileId)
            openURL(inline ? urls.inline : urls.download)
        } catch let error as APIError where error.status == 404 {
            expired = true
            errorText = "文件已过期或已被清理"
        } catch {
            errorText = error.localizedDescription
        }
    }

    @MainActor
    private func togglePin() async {
        guard let service, busy == nil else { return }
        busy = .pin
        errorText = nil
        defer { busy = nil }
        let next = !pinned
        do {
            try await service.setPinned(fileId: card.fileId, pinned: next)
            pinned = next
        } catch let error as APIError where error.status == 404 {
            expired = true
            errorText = "文件已过期或已被清理"
        } catch {
            errorText = error.localizedDescription
        }
    }

    @MainActor
    private func createShare() async {
        guard let service, busy == nil else { return }
        busy = .share
        errorText = nil
        defer { busy = nil }
        do {
            let created = try await service.createShare(fileId: card.fileId)
            share = ShareLinkState(id: created.share.id, url: created.url, expiresAt: created.share.expiresAt)
            UIPasteboard.general.string = created.url.absoluteString
        } catch let error as APIError where error.status == 404 {
            expired = true
            errorText = "文件已过期或已被清理"
        } catch {
            errorText = error.localizedDescription
        }
    }

    @MainActor
    private func revokeShare(_ current: ShareLinkState) async {
        guard let service, busy == nil else { return }
        busy = .revoke
        errorText = nil
        defer { busy = nil }
        do {
            try await service.revokeShare(fileId: card.fileId, shareId: current.id)
            share = nil
        } catch {
            errorText = error.localizedDescription
        }
    }
}

/// `UIActivityViewController` wrapper for the share sheet (link or local file).
struct DeliveredFileShareSheet: UIViewControllerRepresentable {
    let items: [Any]

    func makeUIViewController(context: Context) -> UIActivityViewController {
        let controller = UIActivityViewController(activityItems: items, applicationActivities: nil)
        controller.popoverPresentationController?.sourceView = controller.view
        return controller
    }

    func updateUIViewController(_ controller: UIActivityViewController, context: Context) {}
}
