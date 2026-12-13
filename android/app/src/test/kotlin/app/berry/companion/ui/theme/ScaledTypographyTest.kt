package app.berry.companion.ui.theme

import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.isUnspecified
import kotlin.math.abs
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * Pure JVM tests for the P2 font-scale tier math: factor 1 is the stock
 * [BerryTypography], factors scale size + line height only (family/weight pass
 * through), sp typing survives, and unspecified units stay unspecified.
 */
class ScaledTypographyTest {

    private fun assertSp(expected: Float, actual: TextUnit, what: String) {
        assertTrue(actual.isSp, "$what must stay sp-typed (was ${actual.type})")
        assertTrue(
            abs(expected - actual.value) < 0.001f,
            "$what expected ~$expected sp, was ${actual.value}",
        )
    }

    @Test
    fun `factor 1 reproduces the stock typography exactly`() {
        val styles = BerryTypeScale.stylesFor(1f)
        assertEquals(BerryTypography.body, styles.body)
        assertEquals(BerryTypography.code, styles.code)
        assertEquals(BerryTypography.caption, styles.caption)
    }

    @Test
    fun `stock tiers are the documented sizes`() {
        // Pins the base the factors multiply: 15/28 body (the web's chat text), 14/20 code, 12/16 caption.
        assertSp(15f, BerryTypography.body.fontSize, "body size")
        assertSp(28f, BerryTypography.body.lineHeight, "body leading")
        assertSp(14f, BerryTypography.code.fontSize, "code size")
        assertSp(20f, BerryTypography.code.lineHeight, "code leading")
        assertSp(12f, BerryTypography.caption.fontSize, "caption size")
        assertSp(16f, BerryTypography.caption.lineHeight, "caption leading")
    }

    @Test
    fun `factor 1_3 scales every tier size and line height`() {
        val styles = BerryTypeScale.stylesFor(1.3f)
        assertSp(19.5f, styles.body.fontSize, "body size at 130%")
        assertSp(36.4f, styles.body.lineHeight, "body leading at 130%")
        assertSp(18.2f, styles.code.fontSize, "code size at 130%")
        assertSp(26.0f, styles.code.lineHeight, "code leading at 130%")
        assertSp(15.6f, styles.caption.fontSize, "caption size at 130%")
        assertSp(20.8f, styles.caption.lineHeight, "caption leading at 130%")
    }

    @Test
    fun `factor 0_8 downscales without collapsing the ratios`() {
        val styles = BerryTypeScale.stylesFor(0.8f)
        assertSp(12.0f, styles.body.fontSize, "body size at 80%")
        assertSp(22.4f, styles.body.lineHeight, "body leading at 80%")
        assertSp(11.2f, styles.code.fontSize, "code size at 80%")
        assertSp(16.0f, styles.code.lineHeight, "code leading at 80%")
    }

    @Test
    fun `font family and other attributes pass through untouched`() {
        val styles = BerryTypeScale.stylesFor(1.2f)
        assertEquals(BerryTypography.code.fontFamily, styles.code.fontFamily)
        assertEquals(BerryTypography.body.fontFamily, styles.body.fontFamily)
        assertEquals(BerryTypography.body.fontWeight, styles.body.fontWeight)
        assertEquals(BerryTypography.code.letterSpacing, styles.code.letterSpacing)
    }

    @Test
    fun `unspecified units stay unspecified instead of scaling to zero`() {
        val bare = TextStyle()
        val scaled = BerryTypeScale.scaled(bare, 1.5f)
        assertTrue(scaled.fontSize.isUnspecified, "absent size must stay unspecified")
        assertTrue(scaled.lineHeight.isUnspecified, "absent leading must stay unspecified")
    }

    /**
     * P6c: the app scale is applied through the composition's font scale, not
     * by pre-multiplying the tokens — the density keeps `dp` and multiplies
     * Android's own accessibility scale instead of replacing it.
     */
    @Test
    fun `the app factor multiplies the platform font scale and leaves dp alone`() {
        val platform = Density(density = 2.75f, fontScale = 1.3f)
        val scaled = BerryTypeScale.densityFor(platform, 1.2f)
        assertTrue(abs(2.75f - scaled.density) < 1e-6f, "dp must not follow the words (was ${scaled.density})")
        assertTrue(abs(1.3f * 1.2f - scaled.fontScale) < 1e-6f, "the accessibility scale compounds (was ${scaled.fontScale})")
    }

    @Test
    fun `the whole Display range rides the font scale`() {
        val platform = Density(density = 3f, fontScale = 1f)
        val factors = listOf(0.8f, 0.9f, 1.0f, 1.1f, 1.2f, 1.3f)
        factors.forEach { factor ->
            val scaled = BerryTypeScale.densityFor(platform, factor)
            assertTrue(abs(factor - scaled.fontScale) < 1e-6f, "font scale at $factor was ${scaled.fontScale}")
            assertTrue(abs(3f - scaled.density) < 1e-6f, "density moved at $factor")
        }
    }

    @Test
    fun `a stock factor or a nonsense one keeps the ambient density object`() {
        val platform = Density(density = 2f, fontScale = 1.15f)
        assertTrue(platform === BerryTypeScale.densityFor(platform, 1f), "100% must not re-provide a density")
        assertTrue(platform === BerryTypeScale.densityFor(platform, Float.NaN), "NaN renders at 100%")
        assertTrue(platform === BerryTypeScale.densityFor(platform, 0f), "0 renders at 100%")
        assertTrue(platform === BerryTypeScale.densityFor(platform, -1.2f), "a negative factor renders at 100%")
        assertTrue(platform === BerryTypeScale.densityFor(platform, Float.POSITIVE_INFINITY), "infinity renders at 100%")
    }

    @Test
    fun `every preference factor maps to whole scaled styles`() {
        // The six Display tiers all produce styles; exactness of each factor's
        // arithmetic is covered above for the extremes.
        val factors = listOf(0.8f, 0.9f, 1.0f, 1.1f, 1.2f, 1.3f)
        factors.forEach { factor ->
            val styles = BerryTypeScale.stylesFor(factor)
            assertSp(15f * factor, styles.body.fontSize, "body size at $factor")
            assertSp(14f * factor, styles.code.fontSize, "code size at $factor")
            assertSp(12f * factor, styles.caption.fontSize, "caption size at $factor")
        }
    }
}
