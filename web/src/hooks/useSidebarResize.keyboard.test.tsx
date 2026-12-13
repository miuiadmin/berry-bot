import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { useSidebarResize, type SidebarResizeOptions } from './useSidebarResize'

/**
 * The handle is a window splitter: the pointer drag and the keyboard both have
 * to move the same stored width, and the announcement (`aria-valuenow`) has to
 * follow it. Rendered as a real element here, because the keyboard contract is
 * the element's, not the hook's.
 */
function Handle(props: { options: SidebarResizeOptions }) {
    const resize = useSidebarResize(props.options)
    return (
        <div>
            <div data-testid="panel" style={{ width: `${resize.width}px` }} />
            <div
                data-testid="handle"
                {...resize.separatorProps}
                aria-label="resize"
                onPointerDown={resize.onPointerDown}
                onKeyDown={resize.onKeyDown}
            />
        </div>
    )
}

const SIDEBAR: SidebarResizeOptions = {
    storageKey: 'sidebar-keyboard-width',
    minWidth: 280,
    maxWidth: 600,
    defaultWidth: 420,
}

const FILES_PANEL: SidebarResizeOptions = {
    storageKey: 'files-keyboard-width',
    minWidth: 320,
    maxWidth: 900,
    defaultWidth: 480,
    side: 'right',
}

afterEach(() => localStorage.clear())

describe('the sidebar resize handle as a separator', () => {
    it('is a tab stop announced with its current and permitted widths', () => {
        render(<Handle options={SIDEBAR} />)
        const handle = screen.getByRole('separator', { name: 'resize' })

        expect(handle.getAttribute('aria-orientation')).toBe('vertical')
        expect(handle.getAttribute('aria-valuenow')).toBe('420')
        expect(handle.getAttribute('aria-valuemin')).toBe('280')
        expect(handle.getAttribute('aria-valuemax')).toBe('600')
        expect(handle.tabIndex).toBe(0)
    })

    it('widens the sidebar on ArrowRight and narrows it on ArrowLeft, announcing each width', () => {
        render(<Handle options={SIDEBAR} />)
        const handle = screen.getByRole('separator', { name: 'resize' })

        fireEvent.keyDown(handle, { key: 'ArrowRight' })
        expect(handle.getAttribute('aria-valuenow')).toBe('436')
        expect(screen.getByTestId('panel').style.width).toBe('436px')

        fireEvent.keyDown(handle, { key: 'ArrowLeft' })
        fireEvent.keyDown(handle, { key: 'ArrowLeft' })
        expect(handle.getAttribute('aria-valuenow')).toBe('404')
        expect(screen.getByTestId('panel').style.width).toBe('404px')
        expect(localStorage.getItem('sidebar-keyboard-width')).toBe('404')
    })

    it('takes a coarse step with Shift and stops at the permitted ends', () => {
        render(<Handle options={SIDEBAR} />)
        const handle = screen.getByRole('separator', { name: 'resize' })

        fireEvent.keyDown(handle, { key: 'ArrowRight', shiftKey: true })
        expect(handle.getAttribute('aria-valuenow')).toBe('484')

        fireEvent.keyDown(handle, { key: 'End' })
        expect(handle.getAttribute('aria-valuenow')).toBe('600')
        // Already at the maximum: the arrow cannot leave the range.
        fireEvent.keyDown(handle, { key: 'ArrowRight' })
        expect(handle.getAttribute('aria-valuenow')).toBe('600')

        fireEvent.keyDown(handle, { key: 'Home' })
        expect(handle.getAttribute('aria-valuenow')).toBe('280')
        fireEvent.keyDown(handle, { key: 'ArrowLeft' })
        expect(handle.getAttribute('aria-valuenow')).toBe('280')
    })

    it('ignores keys that do not move a splitter', () => {
        render(<Handle options={SIDEBAR} />)
        const handle = screen.getByRole('separator', { name: 'resize' })

        fireEvent.keyDown(handle, { key: 'a' })
        fireEvent.keyDown(handle, { key: 'Enter' })
        expect(handle.getAttribute('aria-valuenow')).toBe('420')
    })

    it('grows the trailing file panel towards the left, and still honours its own range', () => {
        render(<Handle options={FILES_PANEL} />)
        const handle = screen.getByRole('separator', { name: 'resize' })

        expect(handle.getAttribute('aria-valuemin')).toBe('320')
        expect(handle.getAttribute('aria-valuemax')).toBe('900')

        fireEvent.keyDown(handle, { key: 'ArrowLeft' })
        expect(handle.getAttribute('aria-valuenow')).toBe('496')

        fireEvent.keyDown(handle, { key: 'ArrowRight', shiftKey: true })
        expect(handle.getAttribute('aria-valuenow')).toBe('432')

        fireEvent.keyDown(handle, { key: 'End' })
        expect(handle.getAttribute('aria-valuenow')).toBe('900')
    })
})
