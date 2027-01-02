package app.berry.companion.feature.chat.blocks

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import app.berry.protocol.chat.DeliveredFileCard

/**
 * System share / preview intent builders for a delivered file card
 * (P11 / 2.2-W2-07 Phase 3). Kept free of Compose so the app layer can also
 * use them from a ViewModel or a `DownloadManager` callback.
 */
object DeliveredFileSystemShare {
    fun shareLinkIntent(url: String): Intent =
        Intent(Intent.ACTION_SEND).apply {
            type = "text/plain"
            putExtra(Intent.EXTRA_TEXT, url)
        }

    fun shareFileIntent(uri: Uri, mimeType: String): Intent =
        Intent(Intent.ACTION_SEND).apply {
            type = mimeType.ifBlank { "application/octet-stream" }
            putExtra(Intent.EXTRA_STREAM, uri)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }

    fun viewFileIntent(uri: Uri, mimeType: String): Intent =
        Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, mimeType.ifBlank { "application/octet-stream" })
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }

    fun chooser(intent: Intent): Intent = Intent.createChooser(intent, null)
}

private fun copyToClipboard(context: Context, label: String, text: String) {
    val manager = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return
    manager.setPrimaryClip(ClipData.newPlainText(label, text))
}

/**
 * Native Android FileCard for `artifact.file` / `delivered-file` blocks.
 *
 * Mirrors the Web `DeliveredFileCard` and the iOS `DeliveredFileCardView`:
 * icon badge + filename + size/expiry, download/preview/pin actions, and the
 * Phase 3 time-limited share link row (copy link, system share sheet, revoke).
 * Actions are injected so the screen owns the API calls (download-ticket,
 * file share create/revoke, PATCH pinned).
 */
@Composable
fun DeliveredFileCardView(
    card: DeliveredFileCard,
    modifier: Modifier = Modifier,
    pinned: Boolean = false,
    nowMs: Long = System.currentTimeMillis(),
    shareUrl: String? = null,
    onDownload: () -> Unit = {},
    onPreview: (() -> Unit)? = null,
    onTogglePin: (() -> Unit)? = null,
    onCreateShare: (() -> Unit)? = null,
    onRevokeShare: (() -> Unit)? = null,
) {
    val context = LocalContext.current
    val expired = card.isExpired(nowMs)
    val expiryLabel = card.expiryLabel(nowMs, pinned)
    val shape = RoundedCornerShape(16.dp)
    val colors = MaterialTheme.colorScheme

    Column(
        modifier = modifier
            .fillMaxWidth()
            .background(colors.surface, shape)
            .border(BorderStroke(1.dp, colors.outlineVariant), shape)
            .padding(horizontal = 12.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            verticalAlignment = Alignment.Top,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(40.dp)
                    .background(colors.surfaceVariant, RoundedCornerShape(10.dp))
                    .border(BorderStroke(1.dp, colors.outlineVariant), RoundedCornerShape(10.dp)),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    text = card.badgeLabel,
                    style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.Bold),
                    color = colors.onSurfaceVariant,
                    maxLines = 1,
                )
            }
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = card.displayTitle,
                    style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium),
                    color = colors.onSurface,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (card.displayTitle != card.fileName) {
                    Text(
                        text = card.fileName,
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.onSurfaceVariant,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                val meta = buildList {
                    add(card.sizeLabel)
                    expiryLabel?.let { add(it) }
                }.joinToString(" · ")
                Text(
                    text = meta,
                    style = MaterialTheme.typography.labelSmall,
                    color = colors.onSurfaceVariant,
                )
                card.caption?.takeIf { it.isNotBlank() }?.let { caption ->
                    Text(
                        text = caption,
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.onSurfaceVariant,
                        modifier = Modifier.padding(top = 2.dp),
                    )
                }
            }
        }

        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Button(onClick = onDownload, enabled = !expired) {
                Text(if (expired) "已失效" else "下载文件")
            }
            if (!expired && card.canPreview && onPreview != null) {
                TextButton(onClick = onPreview) { Text("预览") }
            }
            if (!expired && onTogglePin != null) {
                TextButton(onClick = onTogglePin) { Text(if (pinned) "已钉住" else "永久保留") }
            }
            if (!expired && onCreateShare != null) {
                TextButton(onClick = onCreateShare) { Text(if (shareUrl == null) "复制限时链接" else "重新生成链接") }
            }
        }

        if (!expired && shareUrl != null) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(
                    text = shareUrl,
                    style = MaterialTheme.typography.labelSmall,
                    color = colors.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                TextButton(onClick = { copyToClipboard(context, "Berry 分享链接", shareUrl) }) { Text("复制链接") }
                TextButton(onClick = {
                    runCatching {
                        context.startActivity(DeliveredFileSystemShare.chooser(DeliveredFileSystemShare.shareLinkIntent(shareUrl)))
                    }
                }) { Text("系统分享") }
                if (onRevokeShare != null) {
                    TextButton(onClick = onRevokeShare) { Text("撤销链接") }
                }
            }
        }
    }
}
