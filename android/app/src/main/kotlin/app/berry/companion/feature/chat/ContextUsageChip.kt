package app.berry.companion.feature.chat

import androidx.compose.material3.ColorScheme
import androidx.compose.material3.MaterialTheme
import app.berry.companion.ui.components.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import app.berry.companion.R
import app.berry.companion.ui.theme.BerryExtendedColors
import app.berry.companion.ui.theme.BerryTypography
import app.berry.companion.ui.theme.berry

/**
 * Context-remaining indicator in the session config sheet. With a known
 * window it shows the budget and the free share; without one, just the
 * current context size. The color escalates from neutral to amber to red as
 * the window fills — the text itself stays the same in every band.
 */
@Composable
internal fun ContextUsageChip(
    indicator: ContextUsageIndicator?,
    modifier: Modifier = Modifier,
) {
    val value = indicator ?: return
    val label = if (value.remainingPercent != null && value.budget != null) {
        stringResource(R.string.chat_context_usage, value.budget, value.remainingPercent)
    } else {
        stringResource(R.string.chat_context_usage_no_window, value.used)
    }
    val detailsLabel = stringResource(R.string.chat_context_details)
    Text(
        text = label,
        style = BerryTypography.caption.copy(fontWeight = FontWeight.Medium),
        color = contextUsageColor(value.warning, MaterialTheme.berry, MaterialTheme.colorScheme),
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
        modifier = modifier.semantics { contentDescription = detailsLabel },
    )
}

/**
 * Band color for the indicator. ELEVATED uses the semantic warning amber
 * ([BerryExtendedColors.warning]), never Material `tertiary`: the static
 * themes define tertiary as teal and dynamic color derives it from the
 * wallpaper, so the amber caution band must not ride on it.
 */
internal fun contextUsageColor(
    warning: ContextUsageWarning,
    berry: BerryExtendedColors,
    scheme: ColorScheme,
): Color = when (warning) {
    ContextUsageWarning.NORMAL -> scheme.onSurfaceVariant
    ContextUsageWarning.ELEVATED -> berry.warning
    ContextUsageWarning.CRITICAL -> scheme.error
}
