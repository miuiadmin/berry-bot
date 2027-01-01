import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { selectLastMessageId } from './messages/MessageActions'
import { ThinkingIndicator } from './ThinkingIndicator'

describe('ThinkingIndicator', () => {
    beforeEach(() => {
        vi.useFakeTimers()
        vi.setSystemTime(1_000_000)
        // Keep the Orbs animation static in jsdom; motion is exercised by the
        // raster/static fallback and does not affect the elapsed clock.
        vi.stubGlobal('matchMedia', (query: string) => ({
            matches: query.includes('prefers-reduced-motion'),
            media: query,
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
            addListener: vi.fn(),
            removeListener: vi.fn(),
            onchange: null,
            dispatchEvent: vi.fn(),
        }))
    })

    afterEach(() => {
        cleanup()
        vi.unstubAllGlobals()
        vi.useRealTimers()
    })

    it('renders the Berry Orbs icon, a working label and an elapsed clock', () => {
        render(<ThinkingIndicator startedAt={980_000} />)
        const indicator = screen.getByTestId('thinking-indicator')
        expect(indicator.querySelector('[data-testid="working-orbs"]')).not.toBeNull()
        expect(indicator.querySelector('[data-testid="working-orbs"]')!.querySelectorAll('circle')).toHaveLength(105)
        const label = screen.getByText('Working')
        expect(label.className).toContain('animated-gradient-text')
        expect(screen.getByTestId('working-elapsed')).toHaveTextContent('20s')
        expect(indicator.textContent).not.toContain('…')
        // The working logo is a bare inline row, never wrapped in a card.
        expect(indicator.getAttribute('data-notice-card')).toBeNull()
        expect(indicator.className).not.toMatch(/\bborder\b|\bbg-\[/)
        expect(indicator.querySelector('[data-notice-card]')).toBeNull()
    })

    it('gathers into a 20-dot letter B in the reduced-motion static fallback', () => {
        render(<ThinkingIndicator startedAt={999_000} />)
        const visible = Array.from(
            document.querySelectorAll('[data-testid="working-orbs"] circle')
        ).filter((dot) => Number(dot.getAttribute('opacity')) > 0)
        expect(visible).toHaveLength(20)
        const xs = new Set(visible.map((dot) => dot.getAttribute('cx')))
        const ys = new Set(visible.map((dot) => dot.getAttribute('cy')))
        expect(xs.size).toBe(5)
        expect(ys.size).toBe(7)
    })

    it('ticks every second from the turn start and freezes when unmounted', () => {
        const { unmount } = render(<ThinkingIndicator startedAt={939_000} />)
        expect(screen.getByTestId('working-elapsed')).toHaveTextContent('1m 1s')
        act(() => {
            vi.advanceTimersByTime(1_000)
        })
        expect(screen.getByTestId('working-elapsed')).toHaveTextContent('1m 2s')
        unmount()
        expect(vi.getTimerCount()).toBe(0)
    })

    it('shows no invented timer before the hub knows the turn start', () => {
        render(<ThinkingIndicator />)
        expect(screen.getByTestId('thinking-indicator')).toBeTruthy()
        expect(screen.queryByTestId('working-elapsed')).toBeNull()
    })

    it('never lets a calibration move the clock backward for the same run', () => {
        const { rerender } = render(<ThinkingIndicator startedAt={950_000} />)
        act(() => {
            vi.advanceTimersByTime(2_000)
        })
        expect(screen.getByTestId('working-elapsed')).toHaveTextContent('52s')
        rerender(<ThinkingIndicator startedAt={995_000} />)
        expect(screen.getByTestId('working-elapsed')).toHaveTextContent('52s')
    })
})

describe('selectLastMessageId', () => {
    it('names the newest message, and nothing when there is none', () => {
        expect(selectLastMessageId({ message: { id: 'a' }, thread: { messages: [{ id: 'a' }, { id: 'b' }] } })).toBe('b')
        expect(selectLastMessageId({ message: { id: 'a' }, thread: { messages: [] } })).toBeNull()
        expect(selectLastMessageId({ message: { id: 'a' }, thread: null })).toBeNull()
    })
})
