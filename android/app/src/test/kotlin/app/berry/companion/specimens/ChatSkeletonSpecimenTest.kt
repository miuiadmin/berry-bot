package app.berry.companion.specimens

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.junit4.createComposeRule
import app.berry.companion.feature.chat.ChatSkeleton
import app.berry.companion.ui.theme.BerryTheme
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P7c: the first page's placeholder (see [ChatSkeleton]) in each theme. A review
 * aid, written by `./gradlew :app:recordRoborazziDebug` like the other specimens.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class ChatSkeletonSpecimenTest {

    @get:Rule val compose = createComposeRule()

    @Test fun skeletonLight() = skeleton(SpecimenTheme.Light)
    @Test fun skeletonDark() = skeleton(SpecimenTheme.Dark)

    private fun skeleton(theme: SpecimenTheme) {
        compose.setContent {
            BerryTheme(darkTheme = theme.dark, dynamicColor = false, oled = theme.oled) {
                Surface { Box(Modifier.fillMaxSize()) { ChatSkeleton() } }
            }
        }
        compose.captureSpecimen("chat-skeleton", theme)
    }
}
