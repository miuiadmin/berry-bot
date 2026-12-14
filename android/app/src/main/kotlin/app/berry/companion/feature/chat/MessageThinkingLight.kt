package app.berry.companion.feature.chat

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.berry.companion.feature.chat.composer.StatusColors
import app.berry.companion.ui.components.Text
import app.berry.companion.ui.components.rememberPulseAlpha
import app.berry.companion.ui.theme.BerryTypography
import app.berry.companion.ui.theme.berryTokens

/**
 * The agent is working: a blue breathing dot and one word saying so (web `ThinkingIndicator`).
 *
 * It used to be a state of the light beside the session title — one dot that was green when the session was reachable
 * and blue while the agent was busy, so its colour changed meaning under the reader. The two facts are now split: the
 * title light answers "is this session reachable", and this one rides the reply it describes, at the left of that
 * message's actions row where its share button and timestamp already are.
 */
private val VIBING_WORDS = listOf(
    "accomplishing", "actioning", "actualizing", "baking", "booping", "brewing",
    "calculating", "cerebrating", "channelling", "churning", "clauding", "coalescing",
    "cogitating", "computing", "combobulating", "concocting", "conjuring", "considering",
    "contemplating", "cooking", "crafting", "creating", "crunching", "deciphering",
    "deliberating", "determining", "discombobulating", "divining", "doing", "effecting",
    "elucidating", "enchanting", "envisioning", "finagling", "flibbertigibbeting",
    "forging", "forming", "frolicking", "generating", "germinating", "hatching",
    "herding", "honking", "ideating", "imagining", "incubating", "inferring",
    "manifesting", "marinating", "meandering", "moseying", "mulling", "mustering",
    "musing", "noodling", "percolating", "perusing", "philosophising", "pontificating",
    "pondering", "processing", "puttering", "puzzling", "reticulating", "ruminating",
    "scheming", "schlepping", "shimmying", "simmering", "smooshing", "spelunking",
    "spinning", "stewing", "sussing", "synthesizing", "thinking", "tinkering",
    "transmuting", "unfurling", "unravelling", "vibing", "wandering", "whirring",
    "wibbling", "wizarding", "working", "wrangling",
)

/**
 * The word for this composition, picked once so a streaming revision does not reshuffle it under the reader. The word
 * alone: the breathing dot is what says "still going", so the text does not trail off.
 */
@Composable
internal fun rememberVibingLabel(): String = remember { VIBING_WORDS.random() }

/** The blue breathing light itself: a pulsing dot and the word it stands for. */
@Composable
internal fun MessageThinkingLight(modifier: Modifier = Modifier) {
    val label = rememberVibingLabel()
    val glow = rememberPulseAlpha("chat-message-thinking", from = 0.25f, to = 0.90f, periodMillis = 950)
    Row(
        modifier = modifier
            .testTag("chat-message-thinking")
            .semantics { contentDescription = label },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        androidx.compose.foundation.layout.Box(
            Modifier
                .size(12.dp)
                .drawBehind {
                    drawCircle(StatusColors.Blue.copy(alpha = 0.20f * glow), radius = (3.5f + 2f * glow).dp.toPx())
                },
        ) {
            androidx.compose.foundation.layout.Box(
                Modifier
                    .size(8.dp)
                    .padding(0.dp)
                    .background(
                        StatusColors.Blue.copy(alpha = 0.70f + 0.30f * glow),
                        CircleShape,
                    ),
            )
        }
        Text(
            text = label,
            style = BerryTypography.caption.copy(
                fontSize = 10.sp,
                lineHeight = 10.sp,
                fontWeight = FontWeight.Medium,
            ),
            color = StatusColors.Blue,
        )
    }
}