package app.berry.companion.ui.components

import androidx.compose.foundation.layout.widthIn
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.unit.dp
import app.berry.companion.ui.theme.BerryTheme
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35])
class SessionReopenMenuTest {
    @get:Rule val compose = createComposeRule()

    @Test
    fun `compact reopen keeps the tap target but bounds long label and hint`() {
        val label = "Открыть заново ".repeat(10)
        val hint = "The session store is still being checked. ".repeat(10)
        compose.setContent {
            BerryTheme(darkTheme = false, dynamicColor = false) {
                BerryActionMenuAt(true, {}, BerryMenuAnchor.Point(120, 120), Modifier.widthIn(max = 288.dp)) {
                    BerryActionMenuItem(
                        text = label, icon = BerryIcons.Reopen, hint = hint, compact = true,
                        modifier = Modifier.testTag("reopen"), onClick = {},
                    )
                }
            }
        }
        val menu = compose.onNodeWithTag("berry-action-menu").getUnclippedBoundsInRoot()
        val row = compose.onNodeWithTag("reopen", useUnmergedTree = true).getUnclippedBoundsInRoot()
        val text = compose.onNodeWithText(label, useUnmergedTree = true).getUnclippedBoundsInRoot()
        assertTrue(menu.right - menu.left <= 289.dp, "$menu")
        assertTrue(row.bottom - row.top in 46.dp..105.dp, "$row")
        assertTrue(text.bottom - text.top <= 26.dp, "$text")
        assertTrue(text.left - row.left >= 50.dp, "icon slot retained: $text / $row")
    }
}
