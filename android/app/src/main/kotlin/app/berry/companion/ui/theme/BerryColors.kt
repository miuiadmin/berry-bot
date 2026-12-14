package app.berry.companion.ui.theme

import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color

/**
 * Semantic color tokens that Material3's scheme does not cover: markdown,
 * code, and diff surfaces. The three themes are the web client's CSS custom
 * properties (`web/src/index.css`) read through [BerryTokenSet.toExtendedColors],
 * so both clients paint from the same values. New code reads
 * `MaterialTheme.berryTokens` instead, whose names match the stylesheet.
 *
 * [BerryExtendedColors.warning] extends the set with the amber caution accent
 * the web renders via Tailwind's `text-amber-500`; here it splits per theme
 * so small text keeps WCAG-AA contrast (amber-700 on light, amber-400 on
 * dark/OLED). Being outside the M3 scheme also keeps it stable under dynamic
 * color, where `tertiary` follows the wallpaper.
 */
@Immutable
data class BerryExtendedColors(
    /** True for the dark and OLED sets -- drives syntax highlight themes. */
    val isDark: Boolean,
    val codeBackground: Color,
    val codeHeaderBackground: Color,
    val codeHeaderForeground: Color,
    val inlineCodeBackground: Color,
    val inlineCodeForeground: Color,
    val blockquoteBackground: Color,
    val blockquoteBar: Color,
    val blockquoteForeground: Color,
    val tableBackground: Color,
    val tableHeaderBackground: Color,
    val divider: Color,
    /**
     * Extended-thinking card fill (web `--app-reasoning-bg`). Deliberately NOT
     * a Material3 role: it must stay distinguishable from the tool-card
     * surface (`surfaceContainerLow`) under every theme.
     */
    val reasoningBackground: Color,
    val diffAddBackground: Color,
    val diffAddText: Color,
    val diffRemoveBackground: Color,
    val diffRemoveText: Color,
    val diffHunkBackground: Color,
    val link: Color,
    val hint: Color,
    /** Amber caution accent for warning bands (context indicator, cautions). */
    val warning: Color,
    /**
     * Secondary reading text: tool subtitles, reasoning labels, status
     * captions (`--app-tool-card-subtitle`).
     */
    val textSecondary: Color,
    /** Fill for inline transcript cards: tools, approvals, groups (`--app-tool-card-bg`). */
    val cardSurface: Color,
    /** Composer card fill (`--app-secondary-bg`, the web composer's own fill). */
    val composerSurface: Color,
)

/**
 * `:root` (light). The values are the web stylesheet's own: [BerryTokensLight]
 * is generated from `web/src/index.css`.
 */
val BerryLightExtendedColors: BerryExtendedColors
    get() = BerryTokensLight.toExtendedColors()

/** `[data-theme="dark"]`, from [BerryTokensDark]. */
val BerryDarkExtendedColors: BerryExtendedColors
    get() = BerryTokensDark.toExtendedColors()

/** `[data-theme="oled"]` -- the pure-black canvas, from [BerryTokensOled]. */
val BerryOledExtendedColors: BerryExtendedColors
    get() = BerryTokensOled.toExtendedColors()

val LocalBerryExtendedColors = staticCompositionLocalOf { BerryLightExtendedColors }

/** `MaterialTheme.berry.codeBackground` etc. -- provided by [BerryTheme]. */
val MaterialTheme.berry: BerryExtendedColors
    @Composable
    @ReadOnlyComposable
    get() = LocalBerryExtendedColors.current
