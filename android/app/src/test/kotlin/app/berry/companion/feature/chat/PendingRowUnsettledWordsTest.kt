package app.berry.companion.feature.chat

import androidx.compose.material3.Surface
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import app.berry.companion.R
import app.berry.protocol.wire.PromptWait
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

    /**
     * What a prompt waits for is the hub's to say (0.2.79). Until then the row guessed from its age: a minute after it
     * was sent, every waiting prompt read "the server has the message, the agent has not confirmed receipt — if stuck,
     * restart". On 2026-12-25 one read that for nineteen minutes behind a turn that was working the whole time.
     */
    @Test
    fun `what a prompt waits for is the hub's to say, from the moment it is queued`() {
        val task = row().copy(createdAt = 1_000L)
        val now = 1_000L + 19 * 60_000L + 30_000L
        val behindTurn = PromptWait(reason = "agent_turn", since = 1_000L, turnStartedAt = 500L, lastProgressAt = now - 5_000L)
        // The night of 2026-12-25: by its age alone the row pointed at a restart; the hub says it waits for the turn.
        assertEquals(DeliveryWords(R.string.queued_awaiting_pickup), task.deliveryWordsAt(now, null))
        assertEquals(DeliveryWords(R.string.queued_wait_turn), task.deliveryWordsAt(now, behindTurn))
        // Five seconds in the hub's answer is already the sentence: no minute of "sending" first.
        assertEquals(DeliveryWords(R.string.queued_wait_turn), task.deliveryWordsAt(6_000L, behindTurn.copy(lastProgressAt = 5_000L)))
        // A turn gone quiet is said to be, in minutes; one the hub has no measure of is not called quiet.
        assertEquals(
            DeliveryWords(R.string.queued_wait_turn_silent, listOf(4)),
            task.deliveryWordsAt(now, behindTurn.copy(lastProgressAt = now - 4 * 60_000L)),
        )
        assertEquals(DeliveryWords(R.string.queued_wait_turn), task.deliveryWordsAt(now, behindTurn.copy(lastProgressAt = null)))
        // Nothing waits any more.
        assertNull(task.deliveryWordsAt(6_000L, null))

        // The row's own answers come first, and a steer is not a queued prompt: it asks what became of it, as before.
        assertEquals(DeliveryWords(R.string.queued_delivery_held), task.copy(deliveryVerdict = "held").deliveryWordsAt(6_000L, behindTurn))
        assertEquals(DeliveryWords(R.string.queued_delivery_uncertain), task.copy(steerPending = true).deliveryWordsAt(now, behindTurn))
        assertEquals(DeliveryWords(R.string.queued_delivery_uncertain), task.copy(deliveryPending = true).deliveryWordsAt(now, behindTurn))
        // A parked row is not on its way at all.
        assertNull(task.copy(parked = true).deliveryWordsAt(now, behindTurn))
    }

    @Test
    fun `every other reason has its own sentence, and a hand-over that takes a minute is stuck`() {
        val task = row().copy(createdAt = 1_000L)
        val now = 10_000L
        assertEquals(DeliveryWords(R.string.queued_wait_user), task.deliveryWordsAt(now, PromptWait(reason = "awaiting_user", since = 1_000L, lastProgressAt = null)))
        assertEquals(DeliveryWords(R.string.queued_wait_starting), task.deliveryWordsAt(now, PromptWait(reason = "agent_starting", since = 1_000L)))
        assertEquals(DeliveryWords(R.string.queued_wait_offline), task.deliveryWordsAt(now, PromptWait(reason = "agent_offline", since = 1_000L)))
        // No process comes back to an archived session: it waits for a person to reopen it (2026-12-25: the only three
        // prompts waiting on the production hub were all in archived sessions).
        assertEquals(DeliveryWords(R.string.queued_wait_archived), task.deliveryWordsAt(now, PromptWait(reason = "session_archived", since = 1_000L)))
        assertEquals(DeliveryWords(R.string.queued_wait_dispatch), task.deliveryWordsAt(now, PromptWait(reason = "dispatching", since = 1_000L)))
        assertEquals(DeliveryWords(R.string.queued_wait_dispatch_retry, listOf(1)), task.deliveryWordsAt(now, PromptWait(reason = "dispatching", since = 1_000L, attempts = 1)))
        assertEquals(DeliveryWords(R.string.queued_wait_stuck, listOf(1)), task.deliveryWordsAt(61_000L, PromptWait(reason = "dispatching", since = 1_000L)))
        assertEquals(DeliveryWords(R.string.queued_wait_stuck, listOf(2)), task.deliveryWordsAt(121_000L, PromptWait(reason = "dispatching", since = 1_000L, attempts = 3)))
        // Nothing says when the prompt arrived: no age is invented, and never a huge one.
        assertEquals(DeliveryWords(R.string.queued_wait_dispatch), task.deliveryWordsAt(now, PromptWait(reason = "dispatching", since = 0L)))
        // The stuck sentence carries its own guidance, so nothing is left to ask of the person.
        assertEquals(false, DeliveryWords(R.string.queued_wait_stuck, listOf(2)).asks)
        assertEquals(false, DeliveryWords(R.string.queued_wait_turn).asks)
        assertEquals(false, DeliveryWords(R.string.queued_wait_archived).asks)
        assertEquals(true, DeliveryWords(R.string.queued_awaiting_pickup).asks)
    }

    @Test
    fun `the sentence changes on its own only when the hub's account of the wait changes`() {
        val turn = PromptWait(reason = "agent_turn", since = 1_000L, lastProgressAt = 10_000L)
        // When the turn goes quiet, and then every minute for its number.
        assertEquals(10_000L + TURN_SILENCE_MS, promptWaitNextChangeAt(turn, now = 20_000L))
        assertEquals(240_000L, promptWaitNextChangeAt(turn.copy(lastProgressAt = 1_000L), now = 190_500L))
        assertNull(promptWaitNextChangeAt(turn.copy(lastProgressAt = null), now = 20_000L))
        // When a hand-over has taken a minute.
        assertEquals(61_000L, promptWaitNextChangeAt(PromptWait(reason = "dispatching", since = 1_000L), now = 20_000L))
        // Never for a wait only someone else can end.
        assertNull(promptWaitNextChangeAt(PromptWait(reason = "awaiting_user", since = 1_000L), now = 20_000L))
        assertNull(promptWaitNextChangeAt(PromptWait(reason = "agent_starting", since = 1_000L), now = 20_000L))
        assertNull(promptWaitNextChangeAt(PromptWait(reason = "agent_offline", since = 1_000L), now = 20_000L))
        assertNull(promptWaitNextChangeAt(PromptWait(reason = "session_archived", since = 1_000L), now = 20_000L))
    }

    @Test
    fun `a waiting row says what the hub says it waits for, with nothing of pickup about it`() {
        val waiting = row().copy(createdAt = System.currentTimeMillis() - 20 * 60_000L)
        compose.setContent {
            CompositionLocalProvider(
                LocalPromptWait provides PromptWait(reason = "agent_turn", since = 1L, lastProgressAt = System.currentTimeMillis() - 1_000L),
            ) {
                BerryTheme(darkTheme = false, dynamicColor = false) {
                    Surface {
                        WaitingRow(
                            row = waiting,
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
        }
        compose.waitForIdle()
        compose.onNodeWithText("Sent. Waiting for the agent's current turn to end.").assertExists()
        compose.onNodeWithText("Do not resend", substring = true).assertDoesNotExist()
        compose.onNodeWithTag("queued-delivery-check").assertDoesNotExist()
    }
}
