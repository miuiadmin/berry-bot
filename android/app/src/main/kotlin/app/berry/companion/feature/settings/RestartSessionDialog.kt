package app.berry.companion.feature.settings

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.MaterialTheme
import app.berry.companion.ui.components.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import app.berry.companion.R
import app.berry.companion.feature.newsession.WebCheckbox
import app.berry.companion.ui.components.BerryAlertDialog
import app.berry.companion.ui.components.BerryButton
import app.berry.companion.ui.components.BerryButtonVariant
import app.berry.companion.ui.components.BerryDialogDismissButton
import app.berry.companion.ui.theme.BerryPalette
import app.berry.companion.ui.theme.berry
import app.berry.companion.ui.theme.berryTokens
import app.berry.protocol.wire.SessionRestartRunResult

/**
 * "Restart this session": the question, then what the hub said came of it —
 * the native twin of `web/src/components/RestartSessionDialog.tsx`.
 *
 * A restart is not a request that failed when the session was left alone — the
 * hub answers `skipped` with the gate that left it (`busy`, `permission_needed`,
 * `not_dsh`, …) — so the answer is said with the same words the run's rows use
 * ([restartRowLine]), not as an error. A refusal the hub threw (403/404/409/429)
 * is said under the question that asked, in the operator's language by its code
 * and then its status ([restartRefusalWords]): the question stays open, so
 * nothing of it goes to a toast, and a `429 restart_too_soon` is a sentence
 * about waiting rather than a failure of the app.
 */
@Composable
internal fun RestartSessionDialog(
    state: SingleRestartState,
    /** The session's name for the question; the id's tail when the page has none (web `sessionName`). */
    sessionName: String,
    onConfirm: (forceFor: String?, includeBusy: Boolean) -> Unit,
    onAskForce: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    if (!state.showing) return
    val starting = state.stage == SingleRestartStage.STARTING
    val force = state.stage == SingleRestartStage.FORCE_CONFIRM
    val confirming = state.stage == SingleRestartStage.CONFIRM
    val settled = !starting && !confirming && !force
    var includeBusy by remember(state.sessionId, state.stage) { mutableStateOf(false) }
    val outcome = state.outcome
    val row = outcome?.let { answer ->
        SessionRestartRunResult(
            sessionId = state.sessionId,
            machineId = "",
            flavor = "",
            status = answer.outcome,
            code = answer.code,
            reason = answer.reason,
        )
    }
    BerryAlertDialog(
        onDismissRequest = { if (!starting) onDismiss() },
        title = {
            val title = when {
                settled -> R.string.restart_one_result
                force -> R.string.restart_one_force_title
                else -> R.string.restart_one_title
            }
            Text(stringResource(title))
        },
        text = {
            when (state.stage) {
                SingleRestartStage.UNKNOWN -> Text(stringResource(R.string.restart_one_unknown))
                SingleRestartStage.FORCE_UNSUPPORTED -> Text(stringResource(R.string.restart_one_force_unsupported))
                SingleRestartStage.SETTLED -> Text(sessionName)
                SingleRestartStage.FORCE_CONFIRM -> Text(stringResource(R.string.restart_one_force_description, sessionName))
                else -> Text(stringResource(R.string.restart_one_description, sessionName))
            }
        },
        content = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                if (confirming) {
                    Row(
                        Modifier.fillMaxWidth().toggleable(
                            value = includeBusy,
                            enabled = !state.busy,
                            role = Role.Checkbox,
                            onValueChange = { includeBusy = it },
                        ).testTag("restart-one-include-busy"),
                    ) {
                        WebCheckbox(includeBusy, Modifier.padding(top = 2.dp))
                        Text(
                            stringResource(R.string.restart_one_interrupt),
                            style = MaterialTheme.typography.bodyMedium,
                            modifier = Modifier.padding(start = 8.dp),
                        )
                    }
                }
                if (state.busy) {
                    // A run of every session is going: the hub would refuse this one, and the run itself is ending this
                    // session's process. Said where the question is, not as a failure of the click.
                    Text(
                        text = stringResource(R.string.restart_one_busy),
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.berry.hint,
                        modifier = Modifier.testTag("restart-one-busy"),
                    )
                }
                val refusal = state.error
                if (refusal != null) {
                    Text(
                        text = stringResource(restartRefusalWords(refusal)),
                        style = MaterialTheme.typography.bodyMedium,
                        color = restartErrorColor(),
                        modifier = Modifier
                            .testTag("restart-one-error")
                            .semantics { liveRegion = LiveRegionMode.Polite },
                    )
                }
                if (row != null) {
                    val tone = restartRowTone(row)
                    val line = restartRowLine(row) ?: restartStatusLabel(row.status)?.let { RestartRowLine.Words(it) }
                    if (line != null) {
                        Text(
                            text = when (line) {
                                is RestartRowLine.Words -> stringResource(line.id)
                                is RestartRowLine.HubWords -> line.text
                            },
                            style = MaterialTheme.typography.bodyMedium,
                            color = when (tone) {
                                RestartRowTone.FAILED -> restartErrorColor()
                                RestartRowTone.RESTARTED -> restartOkColor()
                                else -> MaterialTheme.berry.hint
                            },
                            modifier = Modifier
                                .testTag("restart-one-outcome")
                                .semantics { liveRegion = LiveRegionMode.Polite },
                        )
                    }
                }
            }
        },
        confirmButton = {
            if (!settled || state.canOfferForce) BerryButton(
                label = stringResource(when {
                    starting -> R.string.restart_one_confirming
                    state.canOfferForce -> R.string.restart_one_force_offer
                    force -> R.string.restart_one_force_confirm
                    else -> R.string.restart_one_confirm
                }),
                onClick = {
                    if (state.canOfferForce) onAskForce(state.sessionId)
                    else onConfirm(state.sessionId.takeIf { force }, confirming && includeBusy)
                },
                enabled = !state.busy && !starting,
                variant = BerryButtonVariant.Destructive,
                modifier = Modifier.testTag(when {
                    force -> "restart-one-force-confirm"
                    state.canOfferForce -> "restart-one-force-offer"
                    else -> "restart-one-confirm"
                }),
            )
        },
        dismissButton = {
            BerryDialogDismissButton(
                label = stringResource(R.string.dialog_close),
                enabled = !starting,
                onClick = onDismiss,
                modifier = Modifier.testTag("restart-one-close"),
            )
        },
    )
}

@Composable
private fun restartErrorColor(): Color =
    if (MaterialTheme.berryTokens.isDark) BerryPalette.red400 else BerryPalette.red600

@Composable
private fun restartOkColor(): Color =
    if (MaterialTheme.berryTokens.isDark) BerryPalette.emerald400 else BerryPalette.emerald700

/**
 * Why the menu's "Restart session" is not offered right now, or null when it
 * is — the web's `restartDisabledReason` (`SessionHeader.tsx:738-747`), plus
 * the run gate this app asks of the hub when the menu opens: asking while a run
 * is going would race that run's own end→resume of this very session.
 */
@Composable
internal fun restartMenuDisabledReason(state: SingleRestartState): String? = when {
    state.stage == SingleRestartStage.STARTING -> stringResource(R.string.restart_one_confirming)
    state.busy -> stringResource(R.string.restart_one_busy)
    else -> null
}
