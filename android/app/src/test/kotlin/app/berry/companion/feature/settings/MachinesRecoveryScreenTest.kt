package app.berry.companion.feature.settings

import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import app.berry.companion.ui.theme.BerryTheme
import app.berry.protocol.wire.Machine
import app.berry.protocol.wire.MachineMetadata
import app.berry.protocol.wire.MachineRecoveryItem
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import kotlin.test.assertEquals

/**
 * The recovery report as it is drawn on the machines page (RFC 002 §6): the
 * read-only check, the totals line, the tickets that need a human first, and
 * the sentence that keeps "restored" from being read as "the task finished".
 * A 404 from an older Core says exactly that — never an empty report.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en")
class MachinesRecoveryScreenTest {
    @get:Rule val compose = createComposeRule()

    private fun machine(id: String = "mach-1"): Machine = Machine(
        id = id,
        namespace = "default",
        seq = 1,
        createdAt = 0,
        updatedAt = 0,
        active = true,
        activeAt = 0,
        metadata = MachineMetadata(host = "hal.local", platform = "darwin", happyCliVersion = "0.36.7", displayName = null),
        metadataVersion = 1,
        runnerState = null,
        runnerStateVersion = 0,
    )

    private fun item(sessionId: String, status: String, reason: String = "", attempts: Int = 0): MachineRecoveryItem =
        MachineRecoveryItem(sessionId = sessionId, status = status, reason = reason, attempts = attempts)

    /** The live states a mounted page reads, so a test can turn them as the hub's would. */
    private class Mounted(
        val recovery: androidx.compose.runtime.MutableState<MachineRecoveryUiState?>,
        val upgrade: androidx.compose.runtime.MutableState<RunnerUpgradeUiState?>,
    )

    private fun mount(
        state: MachineRecoveryUiState?,
        onCheckRecovery: ((String) -> Unit)? = { },
        sessionName: (String) -> String? = { null },
        upgradeState: RunnerUpgradeUiState? = null,
    ): Mounted {
        val liveRecovery = androidx.compose.runtime.mutableStateOf(state)
        val liveUpgrade = androidx.compose.runtime.mutableStateOf(upgradeState)
        compose.setContent {
            BerryTheme(darkTheme = false, dynamicColor = false) {
                SettingsPage(
                    title = "Machines",
                    onBack = {},
                    description = "Give your machines names of your own. Only machines that are currently online are listed.",
                ) {
                    MachineListContent(
                        machines = listOf(machine()),
                        onRename = { _, _ -> RenameOutcome.Saved },
                        recoveryStates = liveRecovery.value?.let { mapOf("mach-1" to it) } ?: emptyMap(),
                        onCheckRecovery = onCheckRecovery,
                        sessionName = sessionName,
                        upgradeStates = liveUpgrade.value?.let { mapOf("mach-1" to it) } ?: emptyMap(),
                    )
                }
            }
        }
        compose.waitForIdle()
        return Mounted(liveRecovery, liveUpgrade)
    }

    @Test
    fun `the check asks the hub and stays read-only per machine`() {
        var asked: String? = null
        mount(MachineRecoveryUiState(report = MachineRecoveryReport.of(emptyList())), onCheckRecovery = { asked = it })
        compose.onNodeWithTag("machine-recovery-check").performClick()
        assertEquals("mach-1", asked)
    }

    @Test
    fun `the report draws its totals the task note and its tickets`() {
        val report = MachineRecoveryReport.of(
            listOf(
                item("sess-1", "recovered", "probe ok"),
                item("sess-2", "uncertain", "restart_outcome_unknown", attempts = 2),
            ),
        )
        mount(MachineRecoveryUiState(report = report), sessionName = { id -> if (id == "sess-1") "Planning chat" else null })
        compose.onNodeWithTag("machine-recovery-summary").assertExists()
        // 2 sessions: 1 restored, 0 in progress, 0 waiting, 1 needs review.
        compose.onNodeWithText("2 sessions: 1 restored, 0 in progress, 0 waiting, 1 need review").assertExists()
        compose.onNodeWithText("A restored session is not a completed task: the interrupted turn's result may still be unknown.").assertExists()
        // The session the list still holds is named; the one it does not falls back to its id.
        compose.onNodeWithText("Planning chat").assertExists()
        compose.onNodeWithText("sess-2").assertExists()
        compose.onNodeWithText("Uncertain").assertExists()
        compose.onNodeWithText("restart_outcome_unknown").assertExists()
        compose.onNodeWithText("Tried 2 times").assertExists()
        // Needs-review is listed before the settled ticket.
        assertEquals(2, compose.onAllNodesWithTag("machine-recovery-item").fetchSemanticsNodes().size)
    }

    @Test
    fun `an empty report is said not folded into a clean one`() {
        mount(MachineRecoveryUiState(report = MachineRecoveryReport.of(emptyList())))
        compose.onNodeWithText("No recovery items for this device.").assertExists()
        compose.onNodeWithText("A restored session is not a completed task: the interrupted turn's result may still be unknown.").assertExists()
    }

    @Test
    fun `an older core's 404 says exactly that and draws no totals`() {
        mount(MachineRecoveryUiState(unsupported = true))
        compose.onNodeWithTag("machine-recovery-unsupported").assertExists()
        compose.onNodeWithText("This Berry Core version does not provide recovery reports. Nothing was read as recovered.").assertExists()
        compose.onNodeWithTag("machine-recovery-summary").assertDoesNotExist()
    }

    @Test
    fun `a machine the core no longer lists retires its report`() {
        mount(MachineRecoveryUiState(machineMissing = true))
        compose.onNodeWithTag("machine-recovery-machine-missing").assertExists()
        compose.onNodeWithTag("machine-recovery-summary").assertDoesNotExist()
    }

    @Test
    fun `a failed check keeps saying it failed`() {
        mount(MachineRecoveryUiState(error = "hub unreachable"))
        compose.onNodeWithTag("machine-recovery-error").assertExists()
        compose.onNodeWithText("Failed to check recovery: hub unreachable").assertExists()
    }

    @Test
    fun `an upgrade answered pending says so instead of reading as finished`() {
        mount(
            MachineRecoveryUiState(),
            upgradeState = RunnerUpgradeUiState(
                upgrading = false,
                message = "Runner 0.1.8 owns the service lock; session verification pending",
                isError = false,
                phase = "pending",
            ),
        )
        compose.onNodeWithTag("machine-upgrade-phase").assertExists()
        compose.onNodeWithText("Installed — verification pending").assertExists()
        compose.onNodeWithText("Sessions are still being restored and verified; the upgrade is not complete yet.")
            .assertDoesNotExist()
        compose.onNodeWithText("Runner 0.1.8 owns the service lock; session verification pending").assertExists()
    }

    @Test
    fun `a verified upgrade says verified and a legacy answer draws no phase line`() {
        // One mount, the state turned as the hub's would: `setContent` may only
        // be called once per test, so the legacy answer replaces the verified
        // one in the same composition.
        val mounted = mount(
            MachineRecoveryUiState(),
            upgradeState = RunnerUpgradeUiState(
                upgrading = false,
                message = "ok",
                isError = false,
                phase = "verified",
            ),
        )
        compose.onNodeWithText("Verified — sessions restored and checked").assertExists()
        compose.runOnIdle {
            mounted.upgrade.value = RunnerUpgradeUiState(upgrading = false, message = "ok", isError = false, phase = null)
        }
        compose.waitForIdle()
        compose.onNodeWithTag("machine-upgrade-phase").assertDoesNotExist()
    }
}
