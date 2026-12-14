package app.berry.companion.feature.sessions

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import app.berry.companion.R
import app.berry.companion.ui.components.BerryAlertDialog
import app.berry.companion.ui.components.BerryButtonVariant
import app.berry.companion.ui.components.BerryDialogConfirmButton
import app.berry.companion.ui.components.BerryDialogDismissButton
import app.berry.companion.ui.components.BerryDialogError
import app.berry.companion.ui.components.BerryTextField
import app.berry.companion.ui.components.Text
import app.berry.companion.ui.theme.berry
import app.berry.protocol.wire.GithubPrExternalRef
import app.berry.protocol.wire.ParseGithubPrInputResult
import app.berry.protocol.wire.buildGithubPrExternalRef
import app.berry.protocol.wire.parseGithubPrInput
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

/**
 * Link or unlink a primary GitHub PR on a session (`web/src/components/LinkPrDialog.tsx`).
 */
@Composable
fun LinkPrDialog(
    currentPrimaryLabel: String?,
    onUpsert: suspend (GithubPrExternalRef) -> Unit,
    onRemovePrimary: (suspend () -> Unit)?,
    onDismiss: () -> Unit,
) {
    var input by remember { mutableStateOf("") }
    var pending by remember { mutableStateOf(false) }
    var errorMessage by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()
    val focusManager = LocalFocusManager.current
    val keyboard = LocalSoftwareKeyboardController.current
    val invalidText = stringResource(R.string.dialog_link_pr_invalid)
    val fallbackErrorText = stringResource(R.string.dialog_link_pr_error)

    fun leaveTheField() {
        focusManager.clearFocus(force = true)
        keyboard?.hide()
    }

    fun submit() {
        if (pending) return
        val parsed = parseGithubPrInput(input)
        if (parsed !is ParseGithubPrInputResult.Ok) {
            errorMessage = invalidText
            return
        }
        leaveTheField()
        scope.launch {
            pending = true
            errorMessage = null
            try {
                onUpsert(
                    buildGithubPrExternalRef(
                        repo = parsed.repo,
                        number = parsed.number,
                        url = parsed.url,
                        role = "primary",
                        source = "user",
                        linkedAt = System.currentTimeMillis(),
                    ),
                )
                onDismiss()
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Exception) {
                errorMessage = (error.message?.takeIf { it.isNotBlank() }) ?: fallbackErrorText
            } finally {
                pending = false
            }
        }
    }

    fun unlink() {
        val remove = onRemovePrimary ?: return
        if (pending) return
        leaveTheField()
        scope.launch {
            pending = true
            errorMessage = null
            try {
                remove()
                onDismiss()
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Exception) {
                errorMessage = (error.message?.takeIf { it.isNotBlank() }) ?: fallbackErrorText
            } finally {
                pending = false
            }
        }
    }

    BerryAlertDialog(
        onDismissRequest = { if (!pending) onDismiss() },
        title = { Text(stringResource(R.string.dialog_link_pr_title)) },
        text = {
            Column(Modifier.padding(top = 10.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                if (!currentPrimaryLabel.isNullOrBlank()) {
                    Text(
                        text = stringResource(R.string.dialog_link_pr_current, currentPrimaryLabel),
                        style = MaterialTheme.typography.bodyMedium.copy(textAlign = TextAlign.Start),
                        color = MaterialTheme.berry.hint,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                BerryTextField(
                    value = input,
                    onValueChange = { input = it },
                    enabled = !pending,
                    placeholder = stringResource(R.string.dialog_link_pr_placeholder),
                    label = stringResource(R.string.dialog_link_pr_title),
                    tag = "link-pr-field",
                    onDone = { submit() },
                    onEscape = { if (!pending) onDismiss() },
                    modifier = Modifier.fillMaxWidth(),
                    autoFocus = true,
                )
                errorMessage?.let { msg ->
                    Box(Modifier.fillMaxWidth().testTag("link-pr-error")) {
                        BerryDialogError(msg)
                    }
                }
            }
        },
        footer = {
            if (!currentPrimaryLabel.isNullOrBlank() && onRemovePrimary != null) {
                BerryDialogConfirmButton(
                    label = stringResource(R.string.dialog_link_pr_unlink),
                    onClick = { unlink() },
                    enabled = !pending,
                    variant = BerryButtonVariant.Secondary,
                    modifier = Modifier.testTag("link-pr-unlink"),
                )
            }
            BerryDialogDismissButton(
                label = stringResource(R.string.sessions_cancel),
                onClick = onDismiss,
                enabled = !pending,
            )
            BerryDialogConfirmButton(
                label = stringResource(if (pending) R.string.dialog_link_pr_linking else R.string.dialog_link_pr_link),
                onClick = { submit() },
                enabled = !pending && input.isNotBlank(),
                modifier = Modifier.testTag("link-pr-submit"),
            )
        },
    )
}
