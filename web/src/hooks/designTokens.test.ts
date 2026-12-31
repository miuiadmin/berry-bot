import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { buildTokenModel, normalizeColor, oklchToSrgb, PALETTE_ENTRIES, readDefaultThemes, readPalette, renderKotlin, renderTokensJson, stylesheetPath, tailwindThemePath, tokenPaths } from '../../scripts/tokens/generate'

// Self-conformance for the design tokens the native clients consume, the way
// `src/chat/fixtures.test.ts` guards shared/fixtures: the files on disk must
// equal a fresh generation from the web client's own theme sources. A failure
// means the web's theme changed — run `bun run gen:tokens` from the repo root
// and commit the diff. That is what keeps the Android theme
// (`android/.../ui/theme/BerryTokens.kt`) and `shared/tokens/berry-tokens.json`
// in step with this client.

// `--app-*` properties of index.css that are not colors. A new one fails the
// "built-in themes" case below until it is classified here on purpose.
const NON_COLOR_TOKENS = ['chat-font-size', 'chat-line-height', 'fg-subtlest', 'font-scale', 'message-action-size']

describe('design tokens generated from the web theme', () => {
    it('shared/tokens/berry-tokens.json matches a fresh generation', async () => {
        const model = await buildTokenModel()
        expect(readFileSync(tokenPaths().json, 'utf8')).toBe(renderTokensJson(model))
    })

    it('the Android BerryTokens.kt matches a fresh generation', async () => {
        const model = await buildTokenModel()
        expect(readFileSync(tokenPaths().kotlin, 'utf8')).toBe(renderKotlin(model))
    })

    it('normalizes every color the stylesheet uses to hex', () => {
        expect(normalizeColor('#fff')).toBe('#ffffff')
        expect(normalizeColor('#DBEAFE')).toBe('#dbeafe')
        // 8-bit alpha, ties rounding up the way Compose quantizes a float alpha.
        expect(normalizeColor('rgba(15, 23, 42, 0.08)')).toBe('#0f172a14')
        expect(normalizeColor('rgba(17, 24, 39, 0.06)')).toBe('#1118270f')
        expect(normalizeColor('rgb(1, 2, 3)')).toBe('#010203')
        expect(normalizeColor('transparent')).toBe('#00000000')
        expect(() => normalizeColor('oklch(50% 0.1 200)')).toThrow()
    })

    it("the built-in themes are the stylesheet's blocks, as a browser resolves them outside Telegram", () => {
        const css = readFileSync(stylesheetPath(), 'utf8')
        const { themes, nonColor } = readDefaultThemes(css)

        expect(Object.keys(themes)).toEqual(['light', 'dark', 'oled'])
        expect(nonColor).toEqual(NON_COLOR_TOKENS)
        for (const scheme of ['light', 'dark', 'oled'] as const) {
            expect(Object.keys(themes[scheme]), scheme).toEqual(Object.keys(themes.light))
        }
        // --tg-theme-* falls back to its second argument.
        expect(themes.light.bg).toBe('#ffffff')
        expect(themes.light.fg).toBe('#111827')
        expect(themes.light.hint).toBe('#6b7280')
        expect(themes.light.link).toBe('#111827')
        expect(themes.dark.bg).toBe('#1c1c1e')
        expect(themes.oled.bg).toBe('#000000')
        expect(themes.oled.link).toBe('#4ea1ff')
        // An --app-* alias resolves to the token it points at.
        expect(themes.light['chat-user-surface-bg']).toBe(themes.light['chat-user-bg'])
        expect(themes.oled['tool-group-bg']).toBe(themes.oled['tool-card-bg'])
    })

    it('the JSON holds tokens, and only tokens, below each group', async () => {
        // `$type` and `$description` describe a group; anything else in it is
        // a theme, and anything in a theme is a hex token.
        const json = JSON.parse(renderTokensJson(await buildTokenModel())) as Record<string, any>
        const themes = (group: Record<string, any>) => Object.entries(group).filter(([name]) => !name.startsWith('$'))
        const tokens = (theme: Record<string, any>, where: string) => {
            const names = Object.keys(theme)
            expect(names.length, where).toBeGreaterThan(0)
            for (const name of names) {
                expect(theme[name], `${where}.${name}`).toEqual({ $value: expect.stringMatching(/^#[0-9a-f]{6}([0-9a-f]{2})?$/) })
            }
        }
        for (const [scheme, theme] of themes(json.default)) tokens(theme, `default.${scheme}`)
        for (const [name, schemes] of themes(json.presets)) {
            expect(Object.keys(schemes), name).toEqual(['light', 'dark'])
            for (const scheme of ['light', 'dark']) tokens(schemes[scheme], `presets.${name}.${scheme}`)
        }
        for (const [name, swatches] of themes(json.previews)) tokens(swatches, `previews.${name}`)
        // The palette is a flat group: each entry in it is a color, not a theme.
        for (const [name, color] of themes(json.palette)) {
            expect(color, `palette.${name}`).toEqual({ $value: expect.stringMatching(/^#[0-9a-f]{6}([0-9a-f]{2})?$/) })
        }
        expect(Object.keys(json).filter(name => name.startsWith('$'))).toEqual(['$description'])
    })

    it('the palette is what Chrome paints for the Tailwind the web installs', () => {
        // Tailwind 4.1.18's theme, read back from Chrome 158 by filling a canvas
        // with each color (and, for amber-500, from a screenshot of the web
        // client). The palette is declared in oklch; a phone shows sRGB. A new
        // Tailwind changes these on purpose: read the new values back the same way.
        const painted = {
            'blue-500': '#2b7fff',
            'red-500': '#fb2c36',
            'amber-500': '#fe9a00',
            'red-600': '#e7000b',
            'red-400': '#ff6467',
            'amber-600': '#e17100',
            'emerald-600': '#009966',
            'emerald-500': '#00bc7d',
            'emerald-700': '#007a55',
            'emerald-400': '#00d492',
            'emerald-300': '#5ee9b5',
            'amber-400': '#ffb900',
            'amber-300': '#ffd230',
            'blue-700': '#1447e6',
            'blue-300': '#8ec5ff',
            'green-500': '#00c950',
            'sky-500': '#00a6f4',
            'sky-600': '#0084d1',
            'amber-700': '#bb4d00',
            'red-50': '#fef2f2',
            'red-900': '#82181a',
            'red-300': '#ffa2a2',
            'red-700': '#c10007',
        }
        const indexCss = readFileSync(stylesheetPath(), 'utf8')
        const themeCss = readFileSync(tailwindThemePath(), 'utf8')
        expect(readPalette(indexCss, themeCss)).toEqual(painted)
        expect(Object.keys(PALETTE_ENTRIES)).toEqual(Object.keys(painted))

        // The conversion on its own, and what it refuses.
        expect(oklchToSrgb('oklch(100% 0 0)')).toBe('#ffffff')
        expect(oklchToSrgb('oklch(0% 0 0)')).toBe('#000000')
        expect(oklchToSrgb('oklch(62.3% 0.214 259.815)')).toBe(painted['blue-500'])
        expect(() => oklchToSrgb('#2b7fff')).toThrow()
        // An override written as the web's stylesheet would write it.
        expect(readPalette('@theme { --color-green-500: #00ff00; }', themeCss)).toEqual({ ...painted, 'green-500': '#00ff00' })
        expect(() => readPalette('', '--color-red-500: red;')).toThrow(/--color-blue-500/)
    })

    it("every color theme overrides what the web's applyColorTheme sets, in both schemes", async () => {
        const model = await buildTokenModel()
        const names = Object.keys(model.presets)
        expect(names).not.toContain('default')
        expect(names.length).toBeGreaterThan(0)

        const builtIn = new Set(Object.keys(model.default.light))
        for (const name of names) {
            const light = Object.keys(model.presets[name]!.light)
            expect(Object.keys(model.presets[name]!.dark).sort(), name).toEqual([...light].sort())
            for (const token of light) expect(builtIn.has(token), `${name}: ${token}`).toBe(true)
        }

        // Two derived values replayed by hand from useColorTheme.ts.
        const notion = model.presets.notion!
        // #191919 lifted 5% toward white lands on an exact .5 tie, which rounds up.
        expect(notion.dark['dialog-bg']).toBe('#252525')
        // The directive chip is the accent at 0.15 in light and 0.24 in dark.
        expect(notion.light['chat-user-chip-bg']).toBe('#3183d826')
        expect(notion.dark['chat-user-chip-bg']).toBe('#3183d83d')
        expect(model.previews.default).toEqual({ light: '#ffffff', dark: '#1c1c1e', accent: '#111827' })
    })
})
