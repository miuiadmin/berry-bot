import Foundation
import BerryProtocol
import Testing

@Suite("Delivered file card presentation (P11 / 2.2-W2-07)")
struct DeliveredFileCardTests {
    @Test func parsesLegacyDeliveredFilePayload() throws {
        let wire: JSONValue = .object([
            "type": .string("delivered-file"),
            "fileId": .string("file_1"),
            "fileName": .string("report.pdf"),
            "mimeType": .string("application/pdf"),
            "size": .number(4096),
            "sha256": .string("abc123"),
            "title": .string("季度报表"),
            "caption": .string("已生成"),
            "expiresAt": .number(1_700_086_400_000),
        ])
        let card = try #require(DeliveredFileCard(wire: wire))
        #expect(card.fileId == "file_1")
        #expect(card.fileName == "report.pdf")
        #expect(card.mimeType == "application/pdf")
        #expect(card.size == 4096)
        #expect(card.sha256 == "abc123")
        #expect(card.displayTitle == "季度报表")
        #expect(card.caption == "已生成")
        #expect(card.expiresAt == 1_700_086_400_000)
    }

    @Test func parsesArtifactFileEventSnakeCaseAndDefaults() throws {
        let wire: JSONValue = .object([
            "file_id": .string("file_2"),
            "filename": .string("logs.tar.gz"),
            "mime_type": .string("application/gzip"),
            "size": .number(12),
        ])
        let card = try #require(DeliveredFileCard(wire: wire))
        #expect(card.fileId == "file_2")
        #expect(card.fileName == "logs.tar.gz")
        #expect(card.mimeType == "application/gzip")
        #expect(card.size == 12)
        #expect(card.title == nil)
        #expect(card.expiresAt == nil)
        #expect(DeliveredFileCard(wire: .object(["title": .string("no id")])) == nil)
    }

    @Test func badgesSizesAndPreviewability() {
        let pdf = DeliveredFileCard(fileId: "f", fileName: "a.pdf", mimeType: "application/pdf", size: 4096)
        #expect(pdf.badgeLabel == "PDF")
        #expect(pdf.sizeLabel == "4.0 KB")
        #expect(pdf.canPreview)
        let xlsx = DeliveredFileCard(fileId: "f", fileName: "报表.XLSX", mimeType: "application/vnd.ms-excel", size: 2_200_000)
        #expect(xlsx.badgeLabel == "XLSX")
        #expect(xlsx.sizeLabel == "2.1 MB")
        #expect(!xlsx.canPreview)
        let zip = DeliveredFileCard(fileId: "f", fileName: "bundle.zip", mimeType: "application/zip", size: 5_000_000_000)
        #expect(zip.badgeLabel == "ZIP")
        #expect(zip.sizeLabel == "4.66 GB")
        let plain = DeliveredFileCard(fileId: "f", fileName: "Makefile", mimeType: "application/octet-stream", size: 0)
        #expect(plain.badgeLabel == "FILE")
        #expect(plain.sizeLabel == "0 B")
    }

    @Test func expiryLabelsAndPinnedState() {
        let now = 1_700_000_000_000
        let card = DeliveredFileCard(fileId: "f", fileName: "a.pdf", expiresAt: now + 3 * 24 * 60 * 60 * 1000)
        #expect(!card.isExpired(nowMs: now))
        #expect(card.expiryLabel(nowMs: now) == "3 天后自动清理")
        #expect(card.expiryLabel(nowMs: now, pinned: true) == "已永久保留")
        #expect(card.expiryLabel(nowMs: now + 4 * 24 * 60 * 60 * 1000) == "已过期")
        #expect(card.isExpired(nowMs: now + 4 * 24 * 60 * 60 * 1000))
        let never = DeliveredFileCard(fileId: "f", fileName: "a.pdf")
        #expect(never.expiryLabel(nowMs: now) == nil)
        #expect(!never.isExpired(nowMs: now))
    }

    @Test func shareUrlJoinsOriginAndToken() {
        #expect(DeliveredFileCard.shareUrl(origin: "https://berry.example", token: "shr_abc") == "https://berry.example/s/shr_abc")
        #expect(DeliveredFileCard.shareUrl(origin: "https://berry.example/", token: "shr_abc") == "https://berry.example/s/shr_abc")
    }
}
