import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ThoughtSlider } from './ThoughtSlider'

const options = [
    { value: null, label: 'Default' },
    { value: 'low', label: 'Low' },
    { value: 'medium', label: 'Medium' },
    { value: 'high', label: 'High' },
]

describe('ThoughtSlider', () => {
    it('sends a change once for repeated same-value input events of a drag', () => {
        const onChange = vi.fn()
        render(
            <ThoughtSlider
                options={options}
                value="low"
                ariaLabel="Thinking strength"
                onChange={onChange}
            />
        )
        const slider = screen.getByRole('slider', { name: 'Thinking strength' })
        fireEvent.change(slider, { target: { value: '2' } })
        // The native range fires an input event per pointer move; repeats of
        // the same snapped level must not re-send the same level.
        fireEvent.change(slider, { target: { value: '2' } })
        fireEvent.change(slider, { target: { value: '2' } })
        expect(onChange).toHaveBeenCalledTimes(1)
        expect(onChange).toHaveBeenCalledWith('medium')
    })
})
