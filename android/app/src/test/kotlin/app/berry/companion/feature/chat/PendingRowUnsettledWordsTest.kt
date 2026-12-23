package app.berry.companion.feature.chat

import androidx.compose.material3.Surface
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import app.berry.companion.R
import kotlin.test.assertEquals
import kotlin.test.assertNull
import app.berry.companion.ui.theme.BerryTheme
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The pending panel's row wordings (web `WaitingRow`): what is still
 * unsettled about a delivery is said in place of where it stands — a
 * compaction, a dispatch being confirmed, or an outcome to resolve — and a
 * prompt a task inserted is marked and offered Skip, not Cancel.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en")
class PendingRowUnsettledWordsTest {
    @get:Rule val compose = createComposeRule()

    private var checked: String? = null

    private fun mount(row: QueuedRowUi) {
        compose.setContent {
            BerryTheme(darkTheme = false, dynamicColor = false) {
                Surface {
                    WaitingRow(
                        row = row,
                        position = 1,
                        onSteer = {},
                        onDeliverNow = {},
                        onRetry = {},
                        onEdit = {},
                        onCancel = {},
                        onCheckDelivery = { checked = it },
                    )
                }
            }
        }
        compose.waitForIdle()
    }

    private fun row(
        waitingForCompaction: Boolean = false,
        deliveryPending: Boolean = false,
        indeterminate: Boolean = false,
        fromTask: Boolean = false,
    ) = QueuedRowUi(
        id = "m", localId = "l", text = "Fix the flaky test", attachmentNames = emptyList(), scheduledAt = null,
        canAct = true, canSteer = false, indeterminate = indeterminate,
        waitingForCompaction = waitingForCompaction, deliveryPending = deliveryPending, fromTask = fromTask,
    )

    @Test
    fun `only age after the scheduled time counts and never proves pickup`() {
        val task = row(fromTask = true).copy(createdAt = 1_000L, scheduledAt = 50_000L)
        assertNull(task.deliveryNoticeAt(109_999L))
        assertEquals(R.string.queued_awaiting_pickup, task.deliveryNoticeAt(110_000L))
        assertEquals(R.string.queued_delivery_uncertain, task.copy(deliveryPending = true).deliveryNoticeAt(110_000L))
        assertEquals(R.string.queued_delivery_uncertain, task.copy(id = "l").deliveryNoticeAt(110_000L))
        assertNull(task.copy(parked = true).deliveryNoticeAt(110_000L))
        assertNull(task.copy(waitingForCompaction = true).deliveryNoticeAt(110_000L))
    }

    @Test
    fun `busy task skip keeps verification visible and never offers retry`() {
        mount(row(fromTask = true, indeterminate = true).copy(cancelUnconfirmed = true))
        compose.onNodeWithText("Cancellation unconfirmed", substring = true).assertExists()
        compose.onNodeWithTag("pending-row-retry").assertDoesNotExist()
        compose.onNodeWithTag("queued-delivery-check").performClick()
        assertEquals("m", checked)
    }

    @Test
    fun `a compaction holds the row, and says so instead of where it stands`() {
        mount(row(waitingForCompaction = true))
        compose.onNodeWithText("Compacting context — waiting for message acceptance").assertExists()
        // The settled words stay away while the row is unsettled.
        compose.onNodeWithText("Delivery outcome unknown — retry or cancel explicitly").assertDoesNotExist()
        compose.onNodeWithText("Queued · waiting for the agent").assertDoesNotExist()
    }

    @Test
    fun `requesting a steer disables actions on the target row`() {
        mount(row().copy(steerPending = true, canSteer = true))
        compose.onNodeWithText("Requesting delivery…").assertExists()
        compose.onNodeWithTag("send-spinner", useUnmergedTree = true).assertExists()
        compose.onNodeWithTag("pending-row-steer").assertIsNotEnabled()
        compose.onNodeWithTag("pending-row-edit").assertIsNotEnabled()
        compose.onNodeWithTag("pending-row-cancel").assertIsNotEnabled()
    }

    @Test
    fun `a dispatch under way waits for the agent's confirmation`() {
        mount(row(deliveryPending = true).copy(steerPending = true))
        compose.onNodeWithText("Waiting for agent confirmation").assertExists()
        compose.onNodeWithText("Requesting delivery…").assertDoesNotExist()
        compose.onNodeWithText("Delivery outcome unknown — retry or cancel explicitly").assertDoesNotExist()
    }

    @Test
    fun `with none of those, the outcome is the user's to resolve`() {
        mount(row(indeterminate = true))
        // The panel row keeps its own wording (pending_row_unknown); the send
        // line beneath the bubble now says the shared uncertain-notice too.
        // The old fault's leftover row says where it stands: the system is
        // checking and will settle it itself (the shared notice), with the
        // do-not-resend guidance joined as the notice's one line.
        compose.onNodeWithText("Checking whether this message has run. The system handles it on its own. Do not resend. If stuck, restart from the session menu. If blocked by background work, review the force restart confirmation.").assertExists()
    }

    @Test
    fun `a prompt a task inserted is marked and offered Skip, not Cancel`() {
        mount(row(fromTask = true))
        compose.onNodeWithTag("pending-row-from-task").assertExists()
        compose.onNodeWithText("From task").assertExists()
        compose.onNodeWithContentDescription("Skip this message").assertExists()
        compose.onNodeWithContentDescription("Cancel message").assertDoesNotExist()
    }

    @Test
    fun `an ordinary row keeps the clock and its place in the line`() {
        mount(row())
        compose.onNodeWithText("Queued · waiting for the agent").assertExists()
        compose.onNodeWithText("Compacting context — waiting for message acceptance").assertDoesNotExist()
        compose.onNodeWithContentDescription("Cancel message").assertExists()
    }

    @Test
    fun `settled delivery verdicts never append do-not-resend or offer check-delivery`() {
        mount(row(indeterminate = true).copy(deliveryVerdict = "unknown"))
        compose.onNodeWithText("Checking whether this message has run. The system handles it on its own.").assertExists()
        compose.onNodeWithText("Do not resend", substring = true).assertDoesNotExist()
        compose.onNodeWithTag("queued-delivery-check").assertDoesNotExist()
    }
}
