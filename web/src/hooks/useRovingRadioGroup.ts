import { useCallback, useRef, type KeyboardEvent } from 'react'

/**
 * ARIA radio group behaviour for groups built out of `<button role="radio">`.
 *
 * A plain list of buttons all carrying `role="radio"` puts every option in the
 * tab order and answers no arrow key, so the group reads as a row of separate
 * buttons that happen to be exclusive. The radio pattern is: one tab stop for
 * the whole group (the checked item, or the first when nothing is checked, on
 * a roving `tabIndex`), and Left/Up = previous, Right/Down = next, Home/End =
 * the ends, wrapping around, with selection following focus.
 *
 * The hook owns no state: it reads the current value and asks `onChange` for
 * the next one, so a controlled group keeps the value where it already lives.
 */

export type RovingRadioGroupOptions<T extends string | number | null> = {
    values: ReadonlyArray<T>
    value: T
    onChange: (value: T) => void
}

export type RovingRadioItemProps = {
    role: 'radio'
    tabIndex: number
    'aria-checked': boolean
    ref: (node: HTMLButtonElement | null) => void
}

const NEXT_KEYS = new Set(['ArrowRight', 'ArrowDown'])
const PREVIOUS_KEYS = new Set(['ArrowLeft', 'ArrowUp'])

export function useRovingRadioGroup<T extends string | number | null>(options: RovingRadioGroupOptions<T>): {
    onKeyDown: (event: KeyboardEvent<HTMLElement>) => void
    getItemProps: (value: T) => RovingRadioItemProps
} {
    const optionsRef = useRef(options)
    optionsRef.current = options
    const nodesRef = useRef(new Map<string, HTMLButtonElement>())
    const keyOf = (value: T) => String(value)

    const focusAndSelect = useCallback((index: number) => {
        const { values, onChange } = optionsRef.current
        if (values.length === 0) return
        const wrapped = ((index % values.length) + values.length) % values.length
        const next = values[wrapped]
        onChange(next)
        nodesRef.current.get(keyOf(next))?.focus()
    }, [])

    const onKeyDown = useCallback((event: KeyboardEvent<HTMLElement>) => {
        const { values, value } = optionsRef.current
        if (values.length === 0) return
        const currentIndex = values.findIndex((option) => option === value)
        const from = currentIndex >= 0 ? currentIndex : 0
        if (NEXT_KEYS.has(event.key)) {
            event.preventDefault()
            focusAndSelect(from + 1)
            return
        }
        if (PREVIOUS_KEYS.has(event.key)) {
            event.preventDefault()
            focusAndSelect(from - 1)
            return
        }
        if (event.key === 'Home') {
            event.preventDefault()
            focusAndSelect(0)
            return
        }
        if (event.key === 'End') {
            event.preventDefault()
            focusAndSelect(values.length - 1)
        }
    }, [focusAndSelect])

    const getItemProps = useCallback((value: T): RovingRadioItemProps => {
        const { values, value: selected } = optionsRef.current
        const selectedIndex = values.findIndex((option) => option === selected)
        // Nothing checked yet: the first option carries the group's tab stop so
        // the group can still be reached by keyboard.
        const tabbable = values[selectedIndex >= 0 ? selectedIndex : 0]
        return {
            role: 'radio',
            tabIndex: tabbable === value ? 0 : -1,
            'aria-checked': selected === value,
            ref: (node: HTMLButtonElement | null) => {
                if (node) nodesRef.current.set(keyOf(value), node)
                else nodesRef.current.delete(keyOf(value))
            },
        }
    }, [])

    return { onKeyDown, getItemProps }
}
