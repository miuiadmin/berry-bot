package app.berry.companion.feature.settings

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import android.app.Application
import androidx.test.core.app.ApplicationProvider
import app.berry.companion.R
import app.berry.companion.ui.theme.BerryTheme
import app.berry.protocol.wire.HubUpgradeStatus
import app.berry.protocol.wire.Machine
import app.berry.protocol.wire.MachineMetadata
import app.berry.protocol.wire.RunnerSkew
import app.berry.protocol.wire.UpgradeModes
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import kotlin.test.assertEquals

/**
 * The Core-upgrade card (web `HubUpgradeCard`'s native twin) and the device
 * row's forced-upgrade confirm: what the card says for the check's facts,
 * the two modes' buttons and the forced one's confirm, the live phase in
 * words with the hub's sentence under it and the cancel of an idle wait, the
 * receipt of a settled upgrade, and the two answers that hide the card
 * (`403` another namespace, `404`/`503` a Core without the route).
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h900dp", application = Application::class)
class CoreUpgradeCardTest {
    @get:Rule val compose = createComposeRule()

    private val app: Application get() = ApplicationProvider.getApplicationContext()

    private fun word(id: Int, vararg args: Any): String = app.getString(id, *args)

    private fun mount(
        state: CoreUpgradeState,
        onIdle: () -> Unit = {},
        onForced: () -> Unit = {},
        onCancel: () -> Unit = {},
        onClose: () -> Unit = {},
        onCheck: () -> Unit = {},
    ) {
        compose.setContent {
            BerryTheme {
                CoreUpgradeSection(
                    state = state,
                    onCheck = onCheck,
                    onIdle = onIdle,
                    onForced = onForced,
                    onCancel = onCancel,
                    onClose = onClose,
                )
            }
        }
        compose.waitForIdle()
    }

    private fun checkedState() = CoreUpgradeState(
        checking = false,
        currentVersion = "0.2.10",
        targetVersion = "0.2.11",
        checkMessage = "A newer release 0.2.11 is available",
    )

    @Test
    fun `the card says what the core is and offers the two modes`() {
        mount(checkedState())

        compose.onNodeWithTag("core-upgrade-card").assertIsDisplayed()
        compose.onNodeWithText(word(R.string.core_upgrade_current, "0.2.10")).assertIsDisplayed()
        compose.onNodeWithText(word(R.string.core_upgrade_target, "0.2.11")).assertIsDisplayed()
        // Idle is the recommended one; forced is destructive-styled and
        // confirms before it sends.
        compose.onNodeWithTag("core-upgrade-idle").assertIsDisplayed()
        compose.onNodeWithTag("core-upgrade-forced").assertIsDisplayed()
        compose.onNodeWithTag("core-upgrade-cancel").assertIsNotDisplayed()
    }

    @Test
    fun `the forced button confirms - and the confirm is what sends`() {
        val starts = mutableListOf<String>()
        mount(checkedState(), onForced = { starts += "forced" })

        compose.onNodeWithTag("core-upgrade-forced").performClick()
        // The confirm says what the mode does: the conversations running on
        // the Core are stopped and interrupted.
        compose.onNodeWithText(word(R.string.core_upgrade_forced_confirm_title)).assertIsDisplayed()
        compose.onNodeWithText(word(R.string.core_upgrade_forced_confirm_text)).assertIsDisplayed()
        assertEquals(emptyList(), starts, "nothing is sent before the confirm")

        compose.onNodeWithTag("core-upgrade-forced-confirm").performClick()
        assertEquals(listOf("forced"), starts)
    }

    @Test
    fun `the idle button sends without a confirm - it interrupts nothing`() {
        val starts = mutableListOf<String>()
        mount(checkedState(), onIdle = { starts += "idle" })

        compose.onNodeWithTag("core-upgrade-idle").performClick()
        assertEquals(listOf("idle"), starts)
        compose.onNodeWithText(word(R.string.core_upgrade_forced_confirm_title)).assertIsNotDisplayed()
    }

    @Test
    fun `a live upgrade says its phase and the hub's own sentence`() {
        mount(
            CoreUpgradeState(
                checking = false,
                currentVersion = "0.2.10",
                targetVersion = "0.2.11",
                status = HubUpgradeStatus(
                    phase = "waiting_idle",
                    mode = UpgradeModes.IDLE,
                    currentVersion = "0.2.10",
                    targetVersion = "0.2.11",
                    startedAt = 1,
                    updatedAt = 1,
                    message = "Waiting for a quiet window (2 open turn(s))",
                ),
            ),
        )

        compose.onNodeWithText(word(R.string.core_upgrade_phase_waiting_idle)).assertIsDisplayed()
        compose.onNodeWithTag("core-upgrade-message").assertIsDisplayed()
        // An idle-mode wait is the one state a cancel may take back.
        compose.onNodeWithTag("core-upgrade-cancel").assertIsDisplayed()
        // Nothing may start while the Core is working.
        compose.onNodeWithTag("core-upgrade-idle").assertIsNotDisplayed()
        compose.onNodeWithTag("core-upgrade-forced").assertIsNotDisplayed()
    }

    @Test
    fun `the switch window says switching even though the last status was older`() {
        mount(
            CoreUpgradeState(
                checking = false,
                currentVersion = "0.2.10",
                targetVersion = "0.2.11",
                status = HubUpgradeStatus(
                    phase = "downloading",
                    mode = UpgradeModes.FORCED,
                    currentVersion = "0.2.10",
                    targetVersion = "0.2.11",
                    message = "Downloading and verifying 0.2.11",
                ),
                switching = true,
            ),
        )

        // The GET failing while the Core restarts is itself the signal: the
        // card says the Core is restarting, not the phase it last read.
        compose.onNodeWithText(word(R.string.core_upgrade_phase_switching)).assertIsDisplayed()
        compose.onNodeWithText(word(R.string.core_upgrade_phase_downloading)).assertIsNotDisplayed()
    }

    @Test
    fun `a settled receipt says the verdict, the hub's message, and offers its close`() {
        var closed = 0
        mount(
            CoreUpgradeState(
                checking = false,
                currentVersion = "0.2.11",
                targetVersion = "0.2.11",
                status = HubUpgradeStatus(
                    phase = "done",
                    mode = UpgradeModes.IDLE,
                    currentVersion = "0.2.11",
                    targetVersion = "0.2.11",
                    startedAt = 1,
                    updatedAt = 5,
                    message = "Core 0.2.11 is running and verified",
                ),
                settled = true,
            ),
            onClose = { closed += 1 },
        )

        compose.onNodeWithText(word(R.string.core_upgrade_phase_done)).assertIsDisplayed()
        compose.onNodeWithText("Core 0.2.11 is running and verified").assertIsDisplayed()
        compose.onNodeWithTag("core-upgrade-dismiss").performClick()
        assertEquals(1, closed)
    }

    @Test
    fun `an owner-only answer hides the card`() {
        mount(checkedState().copy(ownerOnly = true))
        compose.onNodeWithTag("core-upgrade-card").assertIsNotDisplayed()
    }

    @Test
    fun `a core without the route hides the card`() {
        mount(checkedState().copy(unsupported = true))
        compose.onNodeWithTag("core-upgrade-card").assertIsNotDisplayed()
    }

    @Test
    fun `a start the hub refused is said where the buttons are`() {
        mount(checkedState().copy(error = "No verified OTA manifest was reachable; nothing started"))

        compose.onNodeWithTag("core-upgrade-error").assertIsDisplayed()
        // The refusal's exit: ask again, not resend.
        compose.onNodeWithTag("core-upgrade-recheck").assertIsDisplayed()
    }

    // -------------------------------------------------- the device row's ask --

    private fun sampleMachine(): Machine = Machine(
        id = "m-1",
        namespace = "default",
        seq = 1L,
        createdAt = 1L,
        updatedAt = 1L,
        active = true,
        activeAt = 1L,
        metadata = MachineMetadata(
            host = "mac.local",
            platform = "darwin",
            happyCliVersion = "0.1.7",
            capabilities = listOf(RunnerSkew.CAPABILITY_UPGRADE_RUNNER),
        ),
        metadataVersion = 1L,
        runnerState = null,
        runnerStateVersion = 1L,
    )

    @Test
    fun `the device row's forced button confirms before it interrupts the device's conversations`() {
        val asks = mutableListOf<Pair<String, Boolean>>()
        compose.setContent {
            BerryTheme {
                MachineListContent(
                    machines = listOf(sampleMachine()),
                    onRename = { _, _ -> RenameOutcome.Saved },
                    onlineOf = { 1 },
                    onUpgradeRunner = { machineId, forced -> asks += machineId to forced },
                )
            }
        }
        compose.waitForIdle()

        // Both modes are on the row: the plain upgrade stays the idle one.
        compose.onNodeWithTag("upgrade-runner-button").assertIsDisplayed()
        compose.onNodeWithTag("upgrade-runner-forced-button").assertIsDisplayed()

        compose.onNodeWithTag("upgrade-runner-forced-button").performClick()
        compose.onNodeWithText(word(R.string.machines_upgrade_forced_title)).assertIsDisplayed()
        compose.onNodeWithText(word(R.string.machines_upgrade_forced_text)).assertIsDisplayed()
        assertEquals(emptyList(), asks, "nothing is sent before the confirm")

        compose.onNodeWithTag("upgrade-runner-forced-confirm").performClick()
        assertEquals(listOf("m-1" to true), asks)
    }

    @Test
    fun `the device row's plain upgrade button stays the idle one`() {
        val asks = mutableListOf<Pair<String, Boolean>>()
        compose.setContent {
            BerryTheme {
                MachineListContent(
                    machines = listOf(sampleMachine()),
                    onRename = { _, _ -> RenameOutcome.Saved },
                    onlineOf = { 1 },
                    onUpgradeRunner = { machineId, forced -> asks += machineId to forced },
                )
            }
        }
        compose.waitForIdle()

        compose.onNodeWithTag("upgrade-runner-button").performClick()
        assertEquals(listOf("m-1" to false), asks)
    }
}
