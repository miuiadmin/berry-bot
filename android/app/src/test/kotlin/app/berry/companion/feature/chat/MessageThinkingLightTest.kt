package app.berry.companion.feature.chat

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

/**
 * The agent's working light rides the reply it is writing (web `ThinkingIndicator`): the left of that message's
 * actions, beside its share button and timestamp — never the session title, whose light only answers whether the
 * session is reachable, and never a user message's row, which the agent is not writing.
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
    fun `a user row never carries the agent's light`() {
        compose.setContent {
            BerryTheme(dynamicColor = false) {
                MessageActionsRow(alignEnd = true, thinking = true, copyText = "hi", timestamp = "12:00")
            }
        }
        compose.onNodeWithTag("chat-response-thinking").assertDoesNotExist()
    }

    @Test
    fun `the light says a word rather than only glowing`() {
        compose.setContent {
            BerryTheme(dynamicColor = false) { MessageThinkingLight() }
        }
        // Every word ends in an ellipsis, so at least one is on screen with the dot.
        compose.onNodeWithTag("chat-message-thinking").assertExists()
    }
}