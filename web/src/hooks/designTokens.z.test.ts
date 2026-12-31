import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const css = readFileSync(resolve(__dirname, '../index.css'), 'utf8')

function block(selector: string): string {
    const start = css.indexOf(`${selector} {`)
    if (start < 0) return ''
    const end = css.indexOf('\n}', start)
    return css.slice(start, end)
}

const root = block(':root')
const dark = block('[data-theme="dark"]')
const oled = block('[data-theme="oled"]')

const REQUIRED_TOKENS = [
    '--z-bg', '--z-fg', '--z-fg-subtle', '--z-fg-subtlest', '--z-border',
    '--z-surface', '--z-card', '--z-panel', '--z-menu', '--z-menu-hover',
    '--z-popover', '--z-input', '--z-input-border', '--z-input-border-hover',
    '--z-input-border-focused', '--z-hover', '--z-selected', '--z-brand',
    '--z-fg-inverse', '--z-secondary', '--z-tooltip-tag', '--z-accent',
    '--z-icon-blue', '--z-icon-purple', '--z-success', '--z-warning',
    '--z-destructive', '--z-chart-1', '--z-chart-2', '--z-chart-3',
    '--z-chart-4', '--z-chart-5', '--z-chart-6',
    '--z-git-staged', '--z-git-unstaged', '--z-git-deleted', '--z-git-renamed', '--z-git-untracked',
    '--z-diff-added-bg', '--z-diff-added-text', '--z-diff-removed-bg', '--z-diff-removed-text',
    '--z-shadow-composer',
]

describe('Style 1.0 --z-* token layer', () => {
    it('defines every planned semantic token on :root', () => {
        for (const token of REQUIRED_TOKENS) {
            expect(root, token).toContain(`${token}:`)
        }
    })

    it('dark overrides icon/chart/shadow channels', () => {
        for (const token of ['--z-icon-blue', '--z-icon-purple', '--z-shadow-composer', '--z-chart-1', '--z-chart-4', '--z-chart-6']) {
            expect(dark, token).toContain(`${token}:`)
        }
        expect(dark).toContain('--z-shadow-composer: 0 0 #0000')
    })

    it('oled keeps the pure-black canvas and overrides the same z channels as dark', () => {
        expect(oled).toContain('--app-bg: #000000')
        for (const token of ['--z-icon-blue', '--z-icon-purple', '--z-shadow-composer', '--z-chart-1', '--z-chart-4', '--z-chart-6']) {
            expect(oled, token).toContain(`${token}:`)
        }
        expect(oled).toContain('--z-shadow-composer: 0 0 #0000')
    })
})
