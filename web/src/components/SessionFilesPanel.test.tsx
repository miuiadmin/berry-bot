import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { useSessionFilesPanelAvailable } from './SessionFilesPanel'

function Harness() {
    return <div data-testid="docked">{String(useSessionFilesPanelAvailable())}</div>
}

function mockViewport(matches: boolean) {
    Object.defineProperty(window, 'matchMedia', {
        writable: true,
        configurable: true,
        value: vi.fn().mockImplementation((query: string) => ({
            matches,
            media: query,
            onchange: null,
            addListener: vi.fn(),
            removeListener: vi.fn(),
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
            dispatchEvent: vi.fn(() => false),
        })),
    })
}

function setScreenWidth(width: number) {
    Object.defineProperty(window.screen, 'width', {
        configurable: true,
        value: width,
    })
}

describe('useSessionFilesPanelAvailable', () => {
    const originalWidth = window.screen.width
    const originalMatchMedia = window.matchMedia

    afterEach(() => {
        cleanup()
        setScreenWidth(originalWidth)
        Object.defineProperty(window, 'matchMedia', {
            writable: true,
            configurable: true,
            value: originalMatchMedia,
        })
    })

    it('refuses the docked side-by-side layout on a phone even when the page reports a desktop viewport', () => {
        mockViewport(true)
        setScreenWidth(412)
        render(<Harness />)
        expect(screen.getByTestId('docked')).toHaveTextContent('false')
    })

    it('allows the docked layout when both the viewport and the screen are wide', () => {
        mockViewport(true)
        setScreenWidth(1440)
        render(<Harness />)
        expect(screen.getByTestId('docked')).toHaveTextContent('true')
    })

    it('stays undocked below the viewport breakpoint', () => {
        mockViewport(false)
        setScreenWidth(1440)
        render(<Harness />)
        expect(screen.getByTestId('docked')).toHaveTextContent('false')
    })
})
