import { fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { describe, expect, it } from 'vitest'
import { SettingsChoiceGroup } from './SettingsPrimitives'

/**
 * The choice groups on the display page (and every other settings page) are
 * radio groups, so they have to behave like one: a single tab stop on the
 * checked option, arrow keys to move between the options and select as they go,
 * Home/End for the ends, wrapping around.
 */
function ControlledGroup(props: { initial?: 'small' | 'medium' | 'large' }) {
    const [value, setValue] = useState<'small' | 'medium' | 'large'>(props.initial ?? 'medium')
    return (
        <SettingsChoiceGroup
            label="Font size"
            value={value}
            columns={3}
            options={[
                { value: 'small', label: 'Small' },
                { value: 'medium', label: 'Medium' },
                { value: 'large', label: 'Large' },
            ]}
            onChange={setValue}
        />
    )
}

function radios() {
    return screen.getAllByRole('radio') as HTMLButtonElement[]
}

describe('SettingsChoiceGroup as an ARIA radio group', () => {
    it('keeps one tab stop in the group, on the checked option', () => {
        render(<ControlledGroup />)
        const [small, medium, large] = radios()

        expect(screen.getByRole('radiogroup', { name: 'Font size' })).toBeTruthy()
        expect(medium.getAttribute('aria-checked')).toBe('true')
        expect(medium.tabIndex).toBe(0)
        expect(small.tabIndex).toBe(-1)
        expect(large.tabIndex).toBe(-1)
    })

    it('moves the tab stop to the first option when nothing is checked', () => {
        render(
            <SettingsChoiceGroup
                label="Font size"
                value={'huge' as 'small'}
                columns={3}
                options={[
                    { value: 'small' as const, label: 'Small' },
                    { value: 'medium' as const, label: 'Medium' },
                ]}
                onChange={() => {}}
            />
        )
        const [small, medium] = radios()
        expect(small.tabIndex).toBe(0)
        expect(medium.tabIndex).toBe(-1)
        expect(small.getAttribute('aria-checked')).toBe('false')
    })

    it('moves and selects with the arrow keys, wrapping at both ends', () => {
        render(<ControlledGroup />)
        const [small, medium, large] = radios()
        expect(document.body.contains(medium)).toBe(true)

        fireEvent.keyDown(medium, { key: 'ArrowRight' })
        expect(large.getAttribute('aria-checked')).toBe('true')
        expect(large.tabIndex).toBe(0)
        expect(medium.tabIndex).toBe(-1)
        expect(document.activeElement).toBe(large)

        // Past the end, the group wraps to the first option.
        fireEvent.keyDown(large, { key: 'ArrowDown' })
        expect(small.getAttribute('aria-checked')).toBe('true')
        expect(document.activeElement).toBe(small)

        // And before the first, back to the last.
        fireEvent.keyDown(small, { key: 'ArrowLeft' })
        expect(large.getAttribute('aria-checked')).toBe('true')
        expect(document.activeElement).toBe(large)

        fireEvent.keyDown(large, { key: 'ArrowUp' })
        expect(medium.getAttribute('aria-checked')).toBe('true')
        expect(document.activeElement).toBe(medium)
    })

    it('jumps to the ends with Home and End', () => {
        render(<ControlledGroup />)
        const [small, medium, large] = radios()

        fireEvent.keyDown(medium, { key: 'End' })
        expect(large.getAttribute('aria-checked')).toBe('true')
        expect(document.activeElement).toBe(large)

        fireEvent.keyDown(large, { key: 'Home' })
        expect(small.getAttribute('aria-checked')).toBe('true')
        expect(document.activeElement).toBe(small)
    })

    it('leaves unclaimed keys to the browser', () => {
        render(<ControlledGroup />)
        const [, medium] = radios()

        fireEvent.keyDown(medium, { key: 'a' })
        fireEvent.keyDown(medium, { key: 'Tab' })
        expect(medium.getAttribute('aria-checked')).toBe('true')
        expect(radios().filter((radio) => radio.tabIndex === 0)).toHaveLength(1)
    })

    it('still selects on click', () => {
        render(<ControlledGroup />)
        const [small] = radios()
        fireEvent.click(small)
        expect(small.getAttribute('aria-checked')).toBe('true')
        expect(small.tabIndex).toBe(0)
    })
})
