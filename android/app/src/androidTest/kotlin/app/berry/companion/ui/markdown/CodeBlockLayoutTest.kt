package app.berry.companion.ui.markdown

import android.content.ClipboardManager
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.width
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.height
import androidx.compose.ui.unit.width
import androidx.test.platform.app.InstrumentationRegistry
import app.berry.companion.R
import app.berry.companion.ui.theme.BerryTheme
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

class CodeBlockLayoutTest {
    @get:Rule val compose = createComposeRule()

    @Test fun shortLanguageKeepsCopyAtTrailingEdge() = checkHeader("json", 1f)

    @Test fun longLanguageAndLargeFontKeepCopyCompact() =
        checkHeader("a-very-long-language-name", 2f)

    private fun checkHeader(language: String, fontScale: Float) {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val source = "  const value = 42;\r\n\tconsole.log(value);"
        compose.setContent {
            CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, fontScale)) {
                BerryTheme {
                    Box(Modifier.width(320.dp)) {
                        CodeBlock(source, language, Modifier.testTag("code-block"))
                    }
                }
            }
        }
        val copyLabel = context.getString(R.string.chat_copy_full_content)
        val button = assertHeaderAction(copyLabel)
        button.assertWidthIsEqualTo(22.dp).assertHeightIsEqualTo(22.dp).performClick()

        // Success replaces the glyph with a check and localized text, not a fixed square.
        val copied = assertHeaderAction(context.getString(R.string.chat_content_copied))
            .getUnclippedBoundsInRoot()
        val feedback = compose.onNodeWithText(context.getString(R.string.berry_md_code_copied), useUnmergedTree = true)
            .assertIsDisplayed().getUnclippedBoundsInRoot()
        // 13dp check, 4dp gap, 6dp horizontal and 2dp vertical padding per side.
        assertEquals("Compact feedback width", feedback.width.value + 29f, copied.width.value, 1f)
        assertEquals("Feedback fits the font", maxOf(22f, feedback.height.value + 4f), copied.height.value, 1f)
        compose.runOnIdle {
            assertEquals(source, context.getSystemService(ClipboardManager::class.java)
                .primaryClip!!.getItemAt(0).text.toString())
        }
    }

    private fun assertHeaderAction(label: String): SemanticsNodeInteraction {
        val button = compose.onNodeWithContentDescription(label).assertIsDisplayed()
        val bounds = button.getUnclippedBoundsInRoot()
        val block = compose.onNodeWithTag("code-block").getUnclippedBoundsInRoot()
        assertEquals("Action stays at the trailing edge", block.right.value - 10, bounds.right.value, 1f)
        return button
    }
}
