import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { ICONS, buildIconModel, iconPaths, kotlinName, readIcon, renderIconsJson, renderKotlin } from '../../scripts/icons/generate'

// Self-conformance for the icons the native clients draw with, the way
// `designTokens.test.ts` guards the theme: the files on disk must equal a
// fresh generation from the web client's own JSX. A failure means the web's
// icons changed — run `bun run gen:icons` from the repo root and commit the
// diff. That is what keeps the Android `BerryIcons.kt` and
// `shared/icons/berry-icons.json` in step with this client.

describe('icons generated from the web client', () => {
    it('shared/icons/berry-icons.json matches a fresh generation', () => {
        expect(readFileSync(iconPaths().json, 'utf8')).toBe(renderIconsJson(buildIconModel()))
    })

    it('the Android BerryIcons.kt matches a fresh generation', () => {
        expect(readFileSync(iconPaths().kotlin, 'utf8')).toBe(renderKotlin(buildIconModel()))
    })

    it('every icon resolves to written-out shapes', () => {
        const model = buildIconModel()
        expect(model.icons.map((icon) => icon.id)).toEqual(ICONS.map((icon) => icon.id))
        expect(new Set(model.icons.map((icon) => kotlinName(icon.id))).size).toBe(ICONS.length)
        for (const icon of model.icons) {
            expect(icon.shapes.length, icon.id).toBeGreaterThan(0)
            for (const shape of icon.shapes) expect(shape.d, `${icon.id} path`).toMatch(/^[-+a-zA-Z0-9.,\s]+$/)
        }
    })

    it('reads a stroke icon as the browser strokes it', () => {
        const search = readIcon({ id: 'search', file: 'components/SessionListHelpers.tsx', component: 'SearchIcon' })
        // A circle is written as two arcs; the handle stays the line it was.
        expect(search).toMatchObject({
            viewBox: [0, 0, 24, 24],
            fill: false,
            strokeWidth: 2,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
            // A shape that takes the icon's own paint says nothing about it.
            shapes: [
                { d: 'M3 11a8 8 0 1 0 16 0a8 8 0 1 0 -16 0z' },
                { d: 'm21 21-4.35-4.35' },
            ],
        })
        const send = readIcon({ id: 'send', file: 'components/AssistantChat/composer/ComposerIcons.tsx', component: 'SendIcon' })
        expect(send.strokeWidth).toBe(2.5)
        expect(send.shapes.map((shape) => shape.d)).toEqual(['M12 19L12 5', 'M5 12 L12 5 L19 12'])
    })

    it('reads a filled icon, and the shapes that opt out of the icon paint', () => {
        const stop = readIcon({ id: 'stop', file: 'components/AssistantChat/composer/ComposerIcons.tsx', component: 'StopIcon' })
        expect(stop).toMatchObject({ fill: true, strokeWidth: null })
        expect(stop.shapes[0]!.d).toContain('a2 2 0 0 1 2 2')
        // Three filled dots in an SVG that strokes: each says so itself.
        const more = readIcon({ id: 'more-horizontal', file: 'components/SessionListHelpers.tsx', component: 'MoreHorizontalIcon' })
        expect(more.strokeWidth).toBe(2)
        expect(more.shapes).toHaveLength(3)
        for (const dot of more.shapes) expect(dot).toMatchObject({ fill: true, stroke: false })
        // …and a stroked line inside a filled icon carries the width it had.
        const pin = readIcon({ id: 'pinned-section', file: 'components/SessionListHelpers.tsx', component: 'PinnedSectionIcon' })
        expect(pin.fill).toBe(true)
        expect(pin.shapes[0]).toMatchObject({ fill: false, stroke: true, strokeWidth: 2, strokeLinecap: 'round' })
        expect(pin.shapes[2]).toEqual({ d: 'M7 4V2h10v2l-2 5v4l2 2H7l2-2V9Z' }) // the icon's own paint, so it says nothing
    })

    it('follows createIcon() to its strokeWidth argument', () => {
        // icons.tsx: 2 unless the call says otherwise; ToolCard's copy strokes at 1.8.
        expect(readIcon({ id: 'close', file: 'components/icons.tsx', component: 'CloseIcon' }).strokeWidth).toBe(2)
        expect(readIcon({ id: 'share', file: 'components/icons.tsx', component: 'ShareIcon' }).strokeWidth).toBe(1.5)
        expect(readIcon({ id: 'schedule', file: 'components/icons.tsx', component: 'ScheduleIcon' }).strokeWidth).toBe(2)
        const tool = readIcon({ id: 'tool-terminal', file: 'components/ToolCard/icons.tsx', component: 'TerminalIcon' })
        expect(tool.strokeWidth).toBe(1.8)
        expect(tool.shapes[0]!.d).toBe('M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1 -2 2h-14a2 2 0 0 1 -2 -2v-12a2 2 0 0 1 2 -2z')
    })

    it('picks the nth svg of a function that draws several', () => {
        const file = 'components/AssistantChat/composer/ComposerIcons.tsx'
        const collapse = readIcon({ id: 'composer-collapse', file, component: 'ComposerExpandIcon', nth: 0 })
        const expand = readIcon({ id: 'composer-expand', file, component: 'ComposerExpandIcon', nth: 1 })
        expect(collapse.shapes[0]!.d).toBe('M8 3v5H3')
        expect(expand.shapes[0]!.d).not.toBe(collapse.shapes[0]!.d)
        // The stop ring of AbortIcon is a 16-unit box.
        expect(readIcon({ id: 'abort', file, component: 'AbortIcon', nth: 1 }).viewBox).toEqual([0, 0, 16, 16])
    })

    it('names icons for Kotlin', () => {
        expect(kotlinName('close')).toBe('Close')
        expect(kotlinName('sort-filter')).toBe('SortFilter')
        expect(kotlinName('x')).toBe('X')
        expect(kotlinName('queued-message-list')).toBe('QueuedMessageList')
    })

    it('refuses what it cannot carry', () => {
        expect(() => readIcon({ id: 'nope', file: 'components/SessionListHelpers.tsx', component: 'NoSuchIcon' })).toThrow(/not a function/)
        // A gradient-filled path is not an icon this reader knows how to draw.
        expect(() => readIcon({ id: 'window', file: 'components/SessionActionMenu.tsx', component: 'OpenWindowIcon' })).toThrow(/not none or currentColor/)
    })
})
