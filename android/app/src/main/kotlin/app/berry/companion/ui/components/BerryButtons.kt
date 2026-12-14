package app.berry.companion.ui.components

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.LocalIndication
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import app.berry.companion.ui.theme.BerryPalette
import app.berry.companion.ui.theme.berryTokens

/** Which of the web `Button`'s looks: `default`, `secondary`, `outline`, `destructive` (`components/ui/button.tsx`). */
enum class BerryButtonVariant { Filled, Secondary, Outline, Destructive }

/** Its sizes: `default` (36px, 16px at the sides) and `sm` (32px, 12px). */
enum class BerryButtonSize { Medium, Small }

/**
 * The web client's `Button`: 6px corners around 14/20 medium text, at half
 * strength while disabled. Filled with the button color, or with the
 * secondary one; outlined with a hairline; or red with white text for what
 * destroys. [leading] is drawn 8px before the label.
 *
 * Half strength is the web's `disabled:opacity-50`: the whole button, its
 * ground included. That is one layer round everything, always there — only
 * its alpha changes with [enabled]. It was `Modifier.alpha` put on and taken
 * off inside the chain, under the ground: a disabled button kept its ground
 * at full strength, and one that had just been enabled on screen lost its
 * drawing altogether (2026-12-05: the history dialog's Import, on a device).
 */
@Composable
fun BerryButton(
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    variant: BerryButtonVariant = BerryButtonVariant.Filled,
    size: BerryButtonSize = BerryButtonSize.Medium,
    leading: (@Composable () -> Unit)? = null,
) {
    val tokens = MaterialTheme.berryTokens
    val shape = RoundedCornerShape(14.dp)
    val reducedMotion = rememberReducedMotion()
    val haptics = rememberBerryHaptics()
    val interactionSource = remember { MutableInteractionSource() }
    val pressed by interactionSource.collectIsPressedAsState()
    val pressScale = animateFloatAsState(
        targetValue = if (pressed && enabled && !reducedMotion) 0.96f else 1f,
        animationSpec = BerryMotion.expressiveSpatialFast(reducedMotion),
        label = "berry-button-press-scale",
    )
    Row(
        modifier = modifier
            .height(if (size == BerryButtonSize.Medium) 36.dp else 32.dp)
            .graphicsLayer {
                alpha = if (enabled) 1f else 0.5f
                val scale = pressScale.value
                scaleX = scale
                scaleY = scale
                this.shape = shape
                clip = true
            }
            .let {
                when (variant) {
                    BerryButtonVariant.Filled -> it.background(tokens.button)
                    BerryButtonVariant.Secondary -> it.background(tokens.secondaryBg)
                    BerryButtonVariant.Destructive -> it.background(BerryPalette.red600)
                    BerryButtonVariant.Outline -> it
                }
            }
            .let { if (variant == BerryButtonVariant.Outline) it.border(0.8.dp, tokens.border, shape) else it }
            .clickable(
                interactionSource = interactionSource,
                indication = LocalIndication.current,
                enabled = enabled,
                role = Role.Button,
                onClick = {
                    when (variant) {
                        BerryButtonVariant.Destructive -> haptics.reject()
                        BerryButtonVariant.Filled -> haptics.confirm()
                        BerryButtonVariant.Secondary, BerryButtonVariant.Outline -> haptics.tick()
                    }
                    onClick()
                },
            )
            .padding(horizontal = if (size == BerryButtonSize.Medium) 16.dp else 12.dp)
            .testTag("berry-button"),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
    ) {
        leading?.invoke()
        Text(
            text = label,
            style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium),
            color = when (variant) {
                BerryButtonVariant.Filled -> tokens.buttonText
                BerryButtonVariant.Destructive -> Color.White
                BerryButtonVariant.Secondary, BerryButtonVariant.Outline -> tokens.fg
            },
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}
