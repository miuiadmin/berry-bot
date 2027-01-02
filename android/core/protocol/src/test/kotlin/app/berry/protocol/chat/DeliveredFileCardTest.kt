package app.berry.protocol.chat

import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DeliveredFileCardTest {
    @Test
    fun parsesLegacyDeliveredFilePayload() {
        val wire = buildJsonObject {
            put("type", "delivered-file")
            put("fileId", "file_1")
            put("fileName", "report.pdf")
            put("mimeType", "application/pdf")
            put("size", 4096)
            put("sha256", "abc123")
            put("title", "季度报表")
            put("caption", "已生成")
            put("expiresAt", 1_700_086_400_000L)
        }
        val card = DeliveredFileCard.fromWire(wire)
        assertNotNull(card)
        card!!
        assertEquals("file_1", card.fileId)
        assertEquals("report.pdf", card.fileName)
        assertEquals("application/pdf", card.mimeType)
        assertEquals(4096L, card.size)
        assertEquals("abc123", card.sha256)
        assertEquals("季度报表", card.displayTitle)
        assertEquals("已生成", card.caption)
        assertEquals(1_700_086_400_000L, card.expiresAt)
    }

    @Test
    fun parsesArtifactFileSnakeCaseAndRejectsMissingFileId() {
        val wire = buildJsonObject {
            put("file_id", "file_2")
            put("filename", "logs.tar.gz")
            put("mime_type", "application/gzip")
            put("size", 12)
            put("expires_at", JsonNull)
        }
        val card = DeliveredFileCard.fromWire(wire)
        assertNotNull(card)
        card!!
        assertEquals("file_2", card.fileId)
        assertEquals("logs.tar.gz", card.fileName)
        assertEquals("application/gzip", card.mimeType)
        assertEquals(12L, card.size)
        assertNull(card.title)
        assertNull(card.expiresAt)
        assertNull(DeliveredFileCard.fromWire(buildJsonObject { put("title", "no id") }))
        assertNull(DeliveredFileCard.fromWire(null))
    }

    @Test
    fun badgesSizesAndPreviewability() {
        val pdf = DeliveredFileCard(fileId = "f", fileName = "a.pdf", mimeType = "application/pdf", size = 4096)
        assertEquals("PDF", pdf.badgeLabel)
        assertEquals("4.0 KB", pdf.sizeLabel)
        assertTrue(pdf.canPreview)

        val xlsx = DeliveredFileCard(fileId = "f", fileName = "报表.XLSX", mimeType = "application/vnd.ms-excel", size = 2_200_000)
        assertEquals("XLSX", xlsx.badgeLabel)
        assertEquals("2.1 MB", xlsx.sizeLabel)
        assertFalse(xlsx.canPreview)

        val zip = DeliveredFileCard(fileId = "f", fileName = "bundle.zip", mimeType = "application/zip", size = 5_000_000_000)
        assertEquals("ZIP", zip.badgeLabel)
        assertEquals("4.66 GB", zip.sizeLabel)

        val plain = DeliveredFileCard(fileId = "f", fileName = "Makefile", size = 0)
        assertEquals("FILE", plain.badgeLabel)
        assertEquals("0 B", plain.sizeLabel)
    }

    @Test
    fun expiryLabelsAndPinnedState() {
        val now = 1_700_000_000_000L
        val card = DeliveredFileCard(fileId = "f", fileName = "a.pdf", expiresAt = now + 3L * 24 * 60 * 60 * 1000)
        assertFalse(card.isExpired(now))
        assertEquals("3 天后自动清理", card.expiryLabel(now))
        assertEquals("已永久保留", card.expiryLabel(now, pinned = true))
        assertTrue(card.isExpired(now + 4L * 24 * 60 * 60 * 1000))
        assertEquals("已过期", card.expiryLabel(now + 4L * 24 * 60 * 60 * 1000))

        val never = DeliveredFileCard(fileId = "f", fileName = "a.pdf")
        assertNull(never.expiryLabel(now))
        assertFalse(never.isExpired(now))
    }

    @Test
    fun shareUrlJoinsOriginAndToken() {
        assertEquals("https://berry.example/s/shr_abc", DeliveredFileCard.shareUrl("https://berry.example", "shr_abc"))
        assertEquals("https://berry.example/s/shr_abc", DeliveredFileCard.shareUrl("https://berry.example/", "shr_abc"))
    }
}
