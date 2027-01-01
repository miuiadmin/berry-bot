import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { useSessionFilesPanelAvailable } from './SessionFilesPanel'

function Harness() {
    return <div data-testid="docked">{String(useSessionFilesPanelAvailable())}</div>
}

function mockViewport(options: boolean | { wide?: boolean; finePointer?: boolean } = true) {
    const wide = typeof options === 'boolean' ? options : options.wide ?? true
    const finePointer = typeof options === 'boolean' ? true : options.finePointer ?? true
    Object.defineProperty(window, 'matchMedia', {
        writable: true,
        configurable: true,
        value: vi.fn().mockImplementation((query: string) => ({
            matches: query.includes('min-width: 1200px')
                ? wide
                : query.includes('pointer: fine')
                    ? finePointer
                    : false,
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
    const originalTouchPoints = Object.getOwnPropertyDescriptor(navigator, 'maxTouchPoints')

    afterEach(() => {
        cleanup()
        setScreenWidth(originalWidth)
        Object.defineProperty(window, 'matchMedia', {
            writable: true,
            configurable: true,
            value: originalMatchMedia,
        })
        if (originalTouchPoints) {
            Object.defineProperty(navigator, 'maxTouchPoints', originalTouchPoints)
        } else {
            Reflect.deleteProperty(navigator, 'maxTouchPoints')
        }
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

    it('never docks on a touch-primary screen, even when the viewport and screen report desktop sizes', () => {
        mockViewport({ wide: true, finePointer: false })
        setScreenWidth(1440)
        render(<Harness />)
        expect(screen.getByTestId('docked')).toHaveTextContent('false')
    })

    it('never docks when the device exposes touch points, even if media queries claim a desktop mouse', () => {
        mockViewport({ wide: true, finePointer: true })
        setScreenWidth(1440)
        Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: 5 })
        render(<Harness />)
        expect(screen.getByTestId('docked')).toHaveTextContent('false')
    })
})
