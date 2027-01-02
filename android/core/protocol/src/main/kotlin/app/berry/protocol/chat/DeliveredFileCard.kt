package app.berry.protocol.chat

import java.util.Locale
import kotlinx.serialization.json.JsonElement

/**
 * Native presentation contract for a delivered file card (`artifact.file` /
 * legacy `delivered-file` payload, Berry 2.2 W2-07 P11 Phase 3).
 *
 * Shared by the Android FileCard and its JVM unit tests; pure Kotlin with no
 * Android framework dependencies.
 */
data class DeliveredFileCard(
    val fileId: String,
    val fileName: String,
    val mimeType: String = "application/octet-stream",
    val size: Long = 0,
    val sha256: String? = null,
    val title: String? = null,
    val caption: String? = null,
    val expiresAt: Long? = null,
) {
    val displayTitle: String
        get() = title?.trim()?.takeIf { it.isNotEmpty() } ?: fileName

    val badgeLabel: String
        get() {
            val ext = fileName.substringAfterLast('.', "").lowercase()
            val mime = mimeType.lowercase()
            if (ext == "pdf" || mime == "application/pdf") return "PDF"
            if (ext == "xlsx" || ext == "xls" || ext == "csv" || mime.contains("spreadsheet") || mime == "text/csv") {
                return ext.uppercase().ifEmpty { "XLS" }
            }
            if (ext == "zip" || ext == "tar" || ext == "gz" || ext == "zst" || ext == "7z" || mime.contains("zip")) {
                return ext.uppercase().ifEmpty { "ZIP" }
            }
            if (mime.startsWith("image/")) return ext.uppercase().ifEmpty { "IMG" }
            if (ext == "apk" || ext == "ipa" || ext == "dmg") return ext.uppercase()
            return ext.take(4).uppercase().ifEmpty { "FILE" }
        }

    val sizeLabel: String get() = formatBytes(size)
    val canPreview: Boolean get() = isPreviewable(mimeType, fileName)

    fun isExpired(nowMs: Long): Boolean = expiresAt != null && expiresAt <= nowMs

    /** Human expiry hint (`null` when the file never expires and is not pinned). */
    fun expiryLabel(nowMs: Long, pinned: Boolean = false): String? {
        if (pinned) return "已永久保留"
        val expires = expiresAt ?: return null
        val remaining = expires - nowMs
        if (remaining <= 0) return "已过期"
        val dayMs = 24L * 60 * 60 * 1000
        val days = ((remaining + dayMs - 1) / dayMs).toInt()
        if (days >= 1) return "$days 天后自动清理"
        val hourMs = 60L * 60 * 1000
        val hours = maxOf(1, ((remaining + hourMs - 1) / hourMs).toInt())
        return "$hours 小时后自动清理"
    }

    companion object {
        /** Parse a legacy `delivered-file` payload or an `artifact.file` event payload. */
        fun fromWire(value: JsonElement?): DeliveredFileCard? {
            val record = asObject(value) ?: return null
            val fileId = nonEmpty(asString(record["fileId"] ?: record["file_id"])) ?: return null
            val fileName = nonEmpty(asString(record["filename"]))
                ?: nonEmpty(asString(record["fileName"]))
                ?: nonEmpty(asString(record["file_name"]))
                ?: fileId
            val mimeType = nonEmpty(asString(record["mimeType"]))
                ?: nonEmpty(asString(record["mime_type"]))
                ?: "application/octet-stream"
            val rawSize = asNumber(record["size"]) ?: 0.0
            val size = if (rawSize.isFinite() && rawSize > 0) rawSize.toLong() else 0L
            val rawExpires = asNumber(record["expiresAt"] ?: record["expires_at"])
            val expiresAt = rawExpires?.takeIf { it.isFinite() }?.toLong()
            return DeliveredFileCard(
                fileId = fileId,
                fileName = fileName,
                mimeType = mimeType,
                size = size,
                sha256 = nonEmpty(asString(record["sha256"])),
                title = nonEmpty(asString(record["title"])),
                caption = nonEmpty(asString(record["caption"])),
                expiresAt = expiresAt,
            )
        }

        fun formatBytes(bytes: Long): String {
            if (bytes <= 0) return "0 B"
            if (bytes < 1024) return "$bytes B"
            if (bytes < 1024L * 1024) {
                val kb = bytes / 1024.0
                return String.format(Locale.US, if (kb < 10) "%.1f KB" else "%.0f KB", kb)
            }
            if (bytes < 1024L * 1024 * 1024) {
                val mb = bytes / (1024.0 * 1024.0)
                return String.format(Locale.US, if (mb < 100) "%.1f MB" else "%.0f MB", mb)
            }
            val gb = bytes / (1024.0 * 1024.0 * 1024.0)
            return String.format(Locale.US, "%.2f GB", gb)
        }

        fun isPreviewable(mimeType: String, fileName: String): Boolean {
            val mime = mimeType.lowercase()
            val ext = fileName.substringAfterLast('.', "").lowercase()
            return mime == "application/pdf" ||
                mime.startsWith("image/") ||
                mime.startsWith("text/") ||
                mime == "application/json" ||
                ext == "pdf" || ext == "txt" || ext == "md"
        }

        /** Absolute public share URL for a token minted by `POST /api/v1/files/{id}/share`. */
        fun shareUrl(origin: String, token: String): String {
            val trimmed = origin.trimEnd('/')
            return "$trimmed/s/$token"
        }

        private fun nonEmpty(value: String?): String? =
            value?.trim()?.takeIf { it.isNotEmpty() }
    }
}
