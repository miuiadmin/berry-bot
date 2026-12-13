package app.berry.companion.feature.chat

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import app.berry.companion.ui.components.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import app.berry.companion.R
import app.berry.companion.feature.sessions.DialogRefusal
import app.berry.companion.feature.sessions.words
import app.berry.companion.ui.components.BerryAlertDialog
import app.berry.companion.ui.components.BerryButtonVariant
import app.berry.companion.ui.components.BerryDialogConfirmButton
import app.berry.companion.ui.components.BerryDialogDismissButton
import app.berry.companion.ui.components.BerryDialogError
import app.berry.companion.ui.theme.BerryTheme

/**
 * Conversation-history confirm dialogs (fork / rewind), mirroring the web
 * `ConfirmDialog` flow in `SessionChat.tsx` / `MessageActions.tsx`: fork
 * explains the current session is untouched; rewind warns the later history
 * is permanently removed. While the RPC is in flight the confirm button
 * relabels to the pending verb and dismiss is refused; if the hub refuses,
 * the dialog stays open and shows the refusal in the red block below the
 * description (web `ConfirmDialog`).
 */

@Composable
fun HistoryActionConfirmDialog(
    action: PendingHistoryAction,
    pending: Boolean,
    onConfirm: () -> Unit,
    onDismiss: () -> Unit,
    refusal: DialogRefusal? = null,
) {
    val (titleRes, descriptionRes, confirmRes) = when (action) {
        is PendingHistoryAction.ForkCurrent, is PendingHistoryAction.ForkAtMessage -> Triple(
            R.string.chat_history_fork_confirm_title,
            R.string.chat_history_fork_confirm_description,
            R.string.chat_history_fork,
        )
        is PendingHistoryAction.Rewind -> Triple(
            R.string.chat_history_rewind_confirm_title,
            R.string.chat_history_rewind_confirm_description,
            R.string.chat_history_rewind,
        )
    }
    BerryAlertDialog(
        onDismissRequest = { if (!pending) onDismiss() },
        title = { Text(stringResource(titleRes)) },
        text = {
            // The web's description sits 8px under the title and reads from the left.
            Box(Modifier.padding(top = 8.dp)) {
                Text(
                    text = stringResource(descriptionRes),
                    style = MaterialTheme.typography.bodyMedium.copy(textAlign = TextAlign.Start),
                )
            }
        },
        content = if (refusal == null) {
            null
        } else {
            { BerryDialogError(refusal.words()) }
        },
        // The web's `ForkPreviewDialog`: rewinding is red, forking is the filled button.
        confirmButton = {
            BerryDialogConfirmButton(
                stringResource(
                    if (pending) {
                        when (action) {
                            is PendingHistoryAction.Rewind -> R.string.chat_history_rewind_pending
                            else -> R.string.chat_history_fork_pending
                        }
                    } else {
                        confirmRes
                    }
                ),
                onClick = onConfirm,
                enabled = !pending,
                variant = if (action is PendingHistoryAction.Rewind) BerryButtonVariant.Destructive else BerryButtonVariant.Filled,
            )
        },
        dismissButton = {
            BerryDialogDismissButton(stringResource(R.string.chat_cancel), onClick = onDismiss, enabled = !pending)
        },
    )
}

/**
 * Rewind fallback (`ambiguous_native_boundary_fork_safe`): the hub refused
 * to rewind because the native boundary is ambiguous, but forking at this
 * point is known-safe — offer "Fork here" instead (web
 * `message.rewind.fallback*`).
 */
@Composable
fun RewindFallbackDialog(
    pending: Boolean,
    onConfirm: () -> Unit,
    onDismiss: () -> Unit,
    refusal: DialogRefusal? = null,
) {
    BerryAlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.chat_history_rewind_fallback_title)) },
        text = {
            Box(Modifier.padding(top = 8.dp)) {
                Text(
                    text = stringResource(R.string.chat_history_rewind_fallback_description),
                    style = MaterialTheme.typography.bodyMedium.copy(textAlign = TextAlign.Start),
                )
            }
        },
        content = if (refusal == null) {
            null
        } else {
            { BerryDialogError(refusal.words()) }
        },
        confirmButton = {
            BerryDialogConfirmButton(
                stringResource(
                    if (pending) {
                        R.string.chat_history_rewind_fallback_pending
                    } else {
                        R.string.chat_history_rewind_fallback_fork
                    }
                ),
                onClick = onConfirm,
                enabled = !pending,
            )
        },
        dismissButton = {
            BerryDialogDismissButton(stringResource(R.string.chat_cancel), onClick = onDismiss, enabled = !pending)
        },
    )
}

// -------------------------------------------------------------- previews --

@Preview
@Composable
private fun ForkConfirmDialogPreview() {
    BerryTheme {
        HistoryActionConfirmDialog(
            action = PendingHistoryAction.ForkCurrent,
            pending = false,
            onConfirm = {},
            onDismiss = {},
        )
    }
}

@Preview
@Composable
private fun RewindConfirmDialogPreview() {
    BerryTheme {
        HistoryActionConfirmDialog(
            action = PendingHistoryAction.Rewind(messageLocalId = "m1"),
            pending = true,
            onConfirm = {},
            onDismiss = {},
        )
    }
}

@Preview
@Composable
private fun RewindFallbackDialogPreview() {
    BerryTheme {
        RewindFallbackDialog(pending = false, onConfirm = {}, onDismiss = {})
    }
}
