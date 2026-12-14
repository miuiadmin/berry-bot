import SwiftUI
import BerryUI
import Testing

@Suite("BerryTheme")
struct ThemeTests {
    @Test func variantsAndDarkFlag() {
        #expect(BerryTheme.light.variant == .light)
        #expect(BerryTheme.dark.variant == .dark)
        #expect(BerryTheme.oled.variant == .oled)
        #expect(!BerryTheme.light.isDark)
        #expect(BerryTheme.dark.isDark)
        #expect(BerryTheme.oled.isDark)
    }

    @Test func oledUsesPureBlackBackground() {
        #expect(BerryTheme.oled.background == Color(.sRGB, red: 0, green: 0, blue: 0, opacity: 1))
        // Everything else inherits the dark palette.
        #expect(BerryTheme.oled.textPrimary == BerryTheme.dark.textPrimary)
        #expect(BerryTheme.oled.diffAddedBackground == BerryTheme.dark.diffAddedBackground)
    }

    @Test func palettesAreDistinct() {
        #expect(BerryTheme.light != BerryTheme.dark)
        #expect(BerryTheme.dark != BerryTheme.oled)
    }

    @Test func resolveMapsColorScheme() {
        #expect(BerryTheme.resolve(for: .light) == .light)
        #expect(BerryTheme.resolve(for: .dark) == .dark)
        #expect(BerryTheme.resolve(for: .dark, oledDark: true) == .oled)
        #expect(BerryTheme.resolve(for: .light, oledDark: true) == .light)
    }
}
