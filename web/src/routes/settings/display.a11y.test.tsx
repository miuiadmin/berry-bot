import { fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import SettingsDisplayPage from './display'

/**
 * The display page is where the choice groups are densest (appearance, font
 * size, terminal font size, pinning, status), and every one of them was a row
 * of `button[role=radio]` that all took the tab order and answered no arrow
 * key. As radio groups they carry one tab stop and arrow navigation.
 */
function renderPage() {
    return render(
        <I18nProvider>
            <SettingsDisplayPage />
        </I18nProvider>
    )
}

afterEach(() => localStorage.clear())

describe('the display page\'s radio groups', () => {
    it('gives the appearance group a single tab stop on the checked option', () => {
        renderPage()
        const group = screen.getByRole('radiogroup', { name: 'Appearance mode' })
        const radios = within(group).getAllByRole('radio') as HTMLButtonElement[]

        expect(radios.length).toBeGreaterThan(1)
        expect(radios.filter((radio) => radio.tabIndex === 0)).toHaveLength(1)
        const checked = radios.filter((radio) => radio.getAttribute('aria-checked') === 'true')
        expect(checked).toHaveLength(1)
        expect(checked[0].tabIndex).toBe(0)
    })

    it('moves the selection with an arrow key and keeps the tab stop on it', () => {
        renderPage()
        const group = screen.getByRole('radiogroup', { name: 'Appearance mode' })
        const radios = within(group).getAllByRole('radio') as HTMLButtonElement[]
        const checkedIndex = radios.findIndex((radio) => radio.getAttribute('aria-checked') === 'true')

        fireEvent.keyDown(radios[checkedIndex], { key: 'ArrowRight' })

        const next = radios[(checkedIndex + 1) % radios.length]
        expect(next.getAttribute('aria-checked')).toBe('true')
        expect(next.tabIndex).toBe(0)
        expect(radios.filter((radio) => radio.tabIndex === 0)).toEqual([next])
        expect(document.activeElement).toBe(next)
    })

    it('keeps the one-tab-stop rule in the font-size and terminal-font-size groups too', () => {
        renderPage()
        for (const name of ['Font Size', 'Terminal Font Size']) {
            const group = screen.getByRole('radiogroup', { name })
            const radios = within(group).getAllByRole('radio') as HTMLButtonElement[]
            expect(radios.filter((radio) => radio.tabIndex === 0), name).toHaveLength(1)
        }
    })
})
