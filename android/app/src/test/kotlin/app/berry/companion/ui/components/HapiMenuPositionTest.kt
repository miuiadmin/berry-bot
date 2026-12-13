package app.berry.companion.ui.components

import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntRect
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.LayoutDirection
import app.berry.companion.ui.theme.BerryPalette
import app.berry.companion.ui.theme.BerryTokensDark
import app.berry.companion.ui.theme.BerryTokensLight
import app.berry.companion.ui.theme.BerryTokensOled
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import org.junit.Test

/**
 * Where the web client puts its menus (`useAnchoredMenu.ts`, and the `mt-1`
 * of its view menus), on a 412×915 screen at 1px per dp unless said else.
 * The numbers are the web's own: the home header's sort-and-filter button is
 * at 60,6 and 36px square, and `_style-parity/web-ref/popups/light/` has its
 * menu at 8,46.
 */
class BerryMenuPositionTest {
    private val window = IntSize(412, 915)

    /** The provider a menu really opens with ([menuPositionProvider]). */
    private fun provider(kind: BerryMenuKind, anchor: BerryMenuAnchor = BerryMenuAnchor.Here, density: Float = 1f) =
        menuPositionProvider(kind, anchor, Density(density = density))

    private fun under(kind: BerryMenuKind, anchor: IntRect, menu: IntSize, window: IntSize = this.window): IntOffset =
        provider(kind).calculatePosition(anchor, window, LayoutDirection.Ltr, menu)

    /** With one machine the menu is 109px wide: centered on the button, whose middle is at 78. */
    @Test
    fun aViewMenuOpensFourPixelsUnderItsButtonCenteredOnIt() {
        assertEquals(IntOffset(24, 46), under(BerryMenuKind.View, IntRect(60, 6, 96, 42), IntSize(109, 363)))
    }

    @Test
    fun aMenuIsNeverCloserThanEightPixelsToAnEdge() {
        // Two machines widen it to 144px: centered would start at 6.
        assertEquals(IntOffset(8, 46), under(BerryMenuKind.View, IntRect(60, 6, 96, 42), IntSize(144, 616)))
        // The same menu under a button at the other end of the header.
        assertEquals(IntOffset(260, 46), under(BerryMenuKind.View, IntRect(340, 6, 376, 42), IntSize(144, 616)))
    }

    @Test
    fun anActionMenuOpensEightPixelsUnderItsAnchor() {
        // `home-row-menu-open.png`: a 190px menu at 214,56 — centered on 309, 8px under an anchor ending at 48.
        assertEquals(IntOffset(214, 56), under(BerryMenuKind.Actions, IntRect(291, 12, 327, 48), IntSize(190, 165)))
    }

    @Test
    fun aboveTheAnchorWhenThereIsNoRoomBelow() {
        // 19px below it: a 200px menu goes above, 4px over its top.
        assertEquals(IntOffset(8, 692), under(BerryMenuKind.View, IntRect(60, 860, 96, 896), IntSize(144, 200)))
        // Room below: under it again.
        assertEquals(IntOffset(8, 640), under(BerryMenuKind.View, IntRect(60, 600, 96, 636), IntSize(144, 200)))
    }

    @Test
    fun anActionMenuOpensUnderThePointThatWasLongPressed() {
        val at = BerryMenuAnchor.Point(120, 300)
        val position = provider(BerryMenuKind.Actions, at)
            .calculatePosition(IntRect.Zero, window, LayoutDirection.Ltr, IntSize(190, 165))
        assertEquals(IntOffset(25, 308), position)
        // Near an edge it stays 8px inside it.
        val edge = provider(BerryMenuKind.Actions, BerryMenuAnchor.Point(6, 300))
            .calculatePosition(IntRect.Zero, window, LayoutDirection.Ltr, IntSize(190, 165))
        assertEquals(IntOffset(8, 308), edge)
    }

    /**
     * On a 3× screen the same, in pixels: a view menu opens 4dp (12px) under
     * its button while keeping 8dp (24px) from the edge — the margin is not
     * the gap. (A view menu's gap used to be passed off as its margin.)
     */
    @Test
    fun theMarginIsEightWhateverTheGap() {
        val window3 = IntSize(1236, 2745)
        // The button at 60,6 is 36dp square: 180,18 → 288,126 in pixels; the menu is 144dp (432px) wide.
        assertEquals(IntOffset(24, 138), provider(BerryMenuKind.View, density = 3f)
            .calculatePosition(IntRect(180, 18, 288, 126), window3, LayoutDirection.Ltr, IntSize(432, 1848)))
        // An action menu: 8dp (24px) under, the same 24px margin.
        assertEquals(IntOffset(24, 150), provider(BerryMenuKind.Actions, density = 3f)
            .calculatePosition(IntRect(180, 18, 288, 126), window3, LayoutDirection.Ltr, IntSize(432, 480)))
    }

    /**
     * A chosen row is in the link color — which is only visible where that is
     * not the foreground: the default light and dark themes share it, OLED
     * does not.
     */
    @Test
    fun theChosenRowIsInTheLinkColor() {
        assertEquals(BerryTokensOled.link, menuLabelColor(checked = true, destructive = false, tokens = BerryTokensOled))
        assertEquals(BerryTokensOled.fg, menuLabelColor(checked = false, destructive = false, tokens = BerryTokensOled))
        assertEquals(BerryTokensOled.fg, menuLabelColor(checked = null, destructive = false, tokens = BerryTokensOled))
        assertEquals(BerryPalette.red500, menuLabelColor(checked = true, destructive = true, tokens = BerryTokensOled))

        assertEquals(BerryTokensLight.link, menuLabelColor(checked = true, destructive = false, tokens = BerryTokensLight))
        assertEquals(BerryTokensDark.link, menuLabelColor(checked = true, destructive = false, tokens = BerryTokensDark))
        // Where the test would be blind.
        assertEquals(BerryTokensLight.fg, BerryTokensLight.link)
        assertEquals(BerryTokensDark.fg, BerryTokensDark.link)
        assertNotEquals(BerryTokensOled.fg, BerryTokensOled.link)
    }
}
