package app.berry.companion.feature.settings

import androidx.annotation.StringRes
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import app.berry.companion.R
import app.berry.companion.ui.components.BerryAlertDialog
import app.berry.companion.ui.components.BerryButton
import app.berry.companion.ui.components.BerryButtonSize
import app.berry.companion.ui.components.BerryButtonVariant
import app.berry.companion.ui.components.BerryDialogDismissButton
import app.berry.companion.ui.components.Text
import app.berry.companion.ui.theme.BerryPalette
import app.berry.companion.ui.theme.berry
import app.berry.companion.ui.theme.berryTokens
import app.berry.protocol.wire.HubUpgradePhase

/**
 * The Core's own upgrade card on the machines page: what the Core is running,
 * what a start would move it to, and the two modes a start can take —
 * `idle` (recommended: every conversation keeps running, the swap lands in
 * the first quiet window) and `forced` (stops the busy conversations first,
 * so its button asks for a confirm before it sends anything).
 *
 * While an upgrade is live the card asks the Core how it goes and says the
 * phase in words; a `waiting_idle` idle-mode upgrade can still be taken
 * back; the settled phases (`done`/`failed`/`rolled_back`) say the hub's own
 * message and nothing claims completion before the executor's receipt says
 * so. The GET failing while the Core restarts is read as `switching` — the
 * asking goes on, never a failure and never a resend.
 */
@Composable
internal fun CoreUpgradeSection(
    state: CoreUpgradeState,
    /** Re-asks what an upgrade would move the Core to (the card's open). */
    onCheck: () -> Unit = {},
    /** Starts the idle upgrade: every conversation keeps running. */
    onIdle: () -> Unit = {},
    /** Starts the forced upgrade: the busy conversations are stopped first. */
    onForced: () -> Unit = {},
    /** Takes back an idle upgrade that is still only waiting. */
    onCancel: () -> Unit = {},
    /** Closes a settled receipt; the card goes back to the check's facts. */
    onClose: () -> Unit = {},
) {
    // The forced mode's confirm: it stops the conversations running on the
    // Core, so the destructive action says that and asks before it sends.
    var askForced by rememberSaveable { mutableStateOf(false) }

    // `403` = this account is not the owner (the card is not theirs to see);
    // `404`/`503` = a Core without the route. Both hide the card rather than
    // dress an error up as "no upgrade".
    if (state.ownerOnly || state.unsupported) return

    SettingsSection(title = stringResource(R.string.core_upgrade_title)) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(12.dp)
                .testTag("core-upgrade-card"),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            if (state.checking) {
                Text(
                    text = stringResource(R.string.core_upgrade_checking),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.berry.hint,
                    modifier = Modifier.testTag("core-upgrade-checking"),
                )
            }
            // The check's facts: what the Core is, and what a start would
            // move it to. The status carries the running version too, so a
            // card that never got a check answer still says the first half.
            val current = state.currentVersion
            if (current != null && !state.showingReceipt) {
                Text(
                    text = stringResource(R.string.core_upgrade_current, current),
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.berryTokens.fg,
                    modifier = Modifier.testTag("core-upgrade-current"),
                )
            }
            if (!state.live && !state.showingReceipt) {
                val target = state.targetVersion
                val line = if (target != null) {
                    stringResource(R.string.core_upgrade_target, target)
                } else {
                    state.checkMessage ?: stringResource(R.string.core_upgrade_no_target)
                }
                Text(
                    text = line,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.berry.hint,
                    modifier = Modifier.testTag("core-upgrade-target"),
                )
            }
            // The live upgrade: the phase in words (the switch window says
            // itself — the GET failing while the Core restarts *is* the
            // signal), the hub's own sentence under it, and — only while an
            // idle-mode upgrade is still waiting — the way to take it back.
            if (state.live) {
                Text(
                    text = stringResource(
                        coreUpgradePhaseWords(
                            if (state.switching) HubUpgradePhase.SWITCHING else state.status?.phaseVerdict,
                        ),
                    ),
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.berryTokens.fg,
                    modifier = Modifier
                        .testTag("core-upgrade-phase")
                        // The phase is progress the operator is waiting on:
                        // it announces itself without cutting anything off.
                        .semantics { liveRegion = LiveRegionMode.Polite },
                )
                state.status?.message?.takeIf { it.isNotBlank() }?.let { message ->
                    Text(
                        text = message,
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.berry.hint,
                        modifier = Modifier.testTag("core-upgrade-message"),
                    )
                }
                if (state.waitingIdle && !state.cancelling) {
                    TextButton(
                        label = stringResource(R.string.core_upgrade_cancel),
                        onClick = onCancel,
                        modifier = Modifier.testTag("core-upgrade-cancel"),
                    )
                }
                if (state.cancelling) {
                    Text(
                        text = stringResource(R.string.core_upgrade_cancelling),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.berry.hint,
                        modifier = Modifier.testTag("core-upgrade-cancelling"),
                    )
                }
            }
            // The receipt: only the executor's answer may say what came of
            // the upgrade, and it says it in the hub's own words.
            if (state.showingReceipt) {
                val verdict = state.status?.phaseVerdict
                val failed = verdict == HubUpgradePhase.FAILED || verdict == HubUpgradePhase.ROLLED_BACK
                val red = if (MaterialTheme.berryTokens.isDark) BerryPalette.red400 else BerryPalette.red600
                Text(
                    text = stringResource(coreUpgradePhaseWords(verdict)),
                    style = MaterialTheme.typography.bodyMedium,
                    color = if (failed) red else MaterialTheme.berryTokens.fg,
                    modifier = Modifier.testTag("core-upgrade-phase"),
                )
                state.status?.message?.takeIf { it.isNotBlank() }?.let { message ->
                    Text(
                        text = message,
                        style = MaterialTheme.typography.bodySmall,
                        color = if (failed) red else MaterialTheme.berry.hint,
                        modifier = Modifier.testTag("core-upgrade-message"),
                    )
                }
                TextButton(
                    label = stringResource(R.string.core_upgrade_dismiss),
                    onClick = onClose,
                    modifier = Modifier.testTag("core-upgrade-dismiss"),
                )
            }
            // A start the hub refused (or a cancel that did not land): the
            // hub's own sentence when it sent one, transport words otherwise.
            state.error?.takeIf { it.isNotBlank() }?.let { error ->
                val red = if (MaterialTheme.berryTokens.isDark) BerryPalette.red400 else BerryPalette.red600
                Text(
                    text = error,
                    style = MaterialTheme.typography.bodySmall,
                    color = red,
                    modifier = Modifier.testTag("core-upgrade-error"),
                )
                if (!state.live && !state.showingReceipt) {
                    TextButton(
                        label = stringResource(R.string.agent_upgrade_recheck),
                        onClick = onCheck,
                        modifier = Modifier.testTag("core-upgrade-recheck"),
                    )
                }
            }
            // The two modes, offered while nothing is going: idle is the
            // recommended one (it interrupts nothing); forced is
            // destructive-styled and gated by the confirm below.
            if (!state.live && !state.showingReceipt && !state.checking) {
                Row(
                    modifier = Modifier.fillMaxWidth().padding(top = 4.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    BerryButton(
                        label = stringResource(R.string.core_upgrade_idle_button),
                        onClick = onIdle,
                        enabled = !state.starting,
                        variant = BerryButtonVariant.Outline,
                        size = BerryButtonSize.Small,
                        modifier = Modifier.weight(1f).testTag("core-upgrade-idle"),
                    )
                    BerryButton(
                        label = stringResource(R.string.core_upgrade_forced_button),
                        onClick = { askForced = true },
                        enabled = !state.starting,
                        variant = BerryButtonVariant.Destructive,
                        size = BerryButtonSize.Small,
                        modifier = Modifier.weight(1f).testTag("core-upgrade-forced"),
                    )
                }
            }
        }
    }

    if (askForced) {
        BerryAlertDialog(
            onDismissRequest = { askForced = false },
            title = { Text(stringResource(R.string.core_upgrade_forced_confirm_title)) },
            text = { Text(stringResource(R.string.core_upgrade_forced_confirm_text)) },
            confirmButton = {
                BerryButton(
                    label = stringResource(R.string.core_upgrade_forced_confirm_ok),
                    onClick = {
                        askForced = false
                        onForced()
                    },
                    variant = BerryButtonVariant.Destructive,
                    modifier = Modifier.testTag("core-upgrade-forced-confirm"),
                )
            },
            dismissButton = {
                BerryDialogDismissButton(
                    label = stringResource(R.string.settings_cancel),
                    onClick = { askForced = false },
                )
            },
        )
    }
}

/** One phase of the Core's upgrade in words; an unknown word says itself is unknown, never a verdict. */
@StringRes
internal fun coreUpgradePhaseWords(phase: HubUpgradePhase?): Int = when (phase) {
    HubUpgradePhase.IDLE -> R.string.core_upgrade_phase_idle
    HubUpgradePhase.PLANNING -> R.string.core_upgrade_phase_planning
    HubUpgradePhase.DOWNLOADING -> R.string.core_upgrade_phase_downloading
    HubUpgradePhase.VERIFYING -> R.string.core_upgrade_phase_verifying
    HubUpgradePhase.WAITING_IDLE -> R.string.core_upgrade_phase_waiting_idle
    HubUpgradePhase.STOPPING -> R.string.core_upgrade_phase_stopping
    HubUpgradePhase.SWITCHING -> R.string.core_upgrade_phase_switching
    HubUpgradePhase.STARTING -> R.string.core_upgrade_phase_starting
    HubUpgradePhase.VERIFYING_PUBLIC -> R.string.core_upgrade_phase_verifying_public
    HubUpgradePhase.DONE -> R.string.core_upgrade_phase_done
    HubUpgradePhase.FAILED -> R.string.core_upgrade_phase_failed
    HubUpgradePhase.ROLLED_BACK -> R.string.core_upgrade_phase_rolled_back
    null -> R.string.core_upgrade_phase_unknown
}

/** A compact text button, the card's own minor action (cancel / dismiss). */
@Composable
private fun TextButton(label: String, onClick: () -> Unit, modifier: Modifier = Modifier) {
    androidx.compose.material3.TextButton(onClick = onClick, modifier = modifier) {
        Text(label, style = MaterialTheme.typography.labelMedium)
    }
}
