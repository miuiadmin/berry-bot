package app.berry.companion.feature.chat

import androidx.compose.ui.test.assertContentDescriptionEquals
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import app.berry.companion.ui.theme.BerryTheme
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import kotlin.math.abs
import kotlin.test.assertTrue

/**
 * The agent's working light rides the reply it is writing (web `ThinkingIndicator`): the left of
 * that message's actions row, ahead of the time it dates — never the session title, whose light
 * only answers whether the session is reachable. While the reply's first word has not landed, the
 * same light takes the left of the prompt's own footer row instead: a row that is already there,
 * so nothing moves when it appears or hands over to the reply.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en")
class MessageThinkingLightTest {
    @get:Rule val compose = createComposeRule()

    @Test
    fun `an agent row carries the light while it is being written`() {
        compose.setContent {
            BerryTheme(dynamicColor = false) {
                MessageActionsRow(thinking = true, timestamp = "12:00")
            }
        }
        compose.onNodeWithTag("chat-response-thinking").assertExists()
        // Same row, so the light sits beside the time and the actions it belongs to.
        compose.onNodeWithTag("chat-response-actions").assertExists()
        compose.onNodeWithTag("chat-message-time").assertExists()
    }

    @Test
    fun `an idle agent row has no light`() {
        compose.setContent {
            BerryTheme(dynamicColor = false) {
                MessageActionsRow(thinking = false, timestamp = "12:00")
            }
        }
        compose.onNodeWithTag("chat-response-thinking").assertDoesNotExist()
    }

    @Test
    fun `a user row never carries the agent's riding light`() {
        compose.setContent {
            BerryTheme(dynamicColor = false) {
                MessageActionsRow(alignEnd = true, thinking = true, copyText = "hi", timestamp = "12:00")
            }
        }
        compose.onNodeWithTag("chat-response-thinking").assertDoesNotExist()
    }

    @Test
    fun `an awaiting prompt's row carries the light on its left`() {
        compose.setContent {
            BerryTheme(dynamicColor = false) {
                MessageActionsRow(alignEnd = true, awaitingReply = true, copyText = "hi", timestamp = "12:00")
            }
        }
        compose.waitForIdle()
        compose.onNodeWithTag("chat-awaiting-reply").assertExists()
        // The waiting light is the reply's, not the riding one.
        compose.onNodeWithTag("chat-response-thinking").assertDoesNotExist()
        fun left(tag: String) = compose.onNodeWithTag(tag, useUnmergedTree = true).fetchSemanticsNode().boundsInRoot
        val row = left("chat-response-actions")
        val light = left("chat-awaiting-reply")
        val time = left("chat-message-time")
        // The light takes the footer's left; the row's own items keep the right they had.
        assertTrue(abs(light.left - row.left) <= 1f, "the light starts the row")
        assertTrue(light.right <= time.left, "the light sits left of the time")
    }

    @Test
    fun `the light says Thinking and nothing trails it`() {
        compose.setContent {
            BerryTheme(dynamicColor = false) { MessageThinkingLight() }
        }
        compose.onNodeWithTag("chat-message-thinking").assertExists()
        // The word is fixed — "Thinking" exactly, no vibing shuffle and no ellipsis: the
        // breathing dot is what says "still going".
        compose.onNodeWithText("Thinking", useUnmergedTree = true).assertExists()
        compose.onNodeWithTag("chat-message-thinking").assertContentDescriptionEquals("Thinking")
    }

    /**
     * The reader's order for an agent row: the blue light and its word, the time, then the
     * operations — copy, share — hugging the right edge, with the time and the copy traded
     * against the web's order.
     */
    @Test
    fun `the reply's facts lead and its operations hug the right edge`() {
        compose.setContent {
            BerryTheme(dynamicColor = false) {
                MessageActionsRow(thinking = true, timestamp = "12:00", copyText = "hi", share = {})
            }
        }
        compose.waitForIdle()
        fun left(tag: String) = compose.onNodeWithTag(tag, useUnmergedTree = true).fetchSemanticsNode().boundsInRoot
        val row = left("chat-response-actions")
        // The light's own tag is shadowed by the tag the row hands it here, so the row's
        // tag is the one its node answers to in this composition.
        val light = left("chat-response-thinking")
        val time = left("chat-message-time")
        val copy = left("chat-message-copy")
        val share = left("chat-share-turn")
        // 蓝灯英文、时间、复制、分享, in that order.
        assertTrue(light.left <= time.left, "the light leads the row")
        assertTrue(time.right <= copy.left, "the time comes before the copy (swapped against the web)")
        assertTrue(copy.right <= share.left, "the copy comes before the share")
        // The facts start at the row's left; the operations hug its right edge.
        assertTrue(abs(light.left - row.left) <= 1f, "the light starts the row")
        assertTrue(abs(share.right - row.right) <= 1f, "the share ends the row: right=${share.right} row=${row.right}")
    }
}
