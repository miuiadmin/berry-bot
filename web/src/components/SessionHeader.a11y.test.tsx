import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Session } from '@/types/api'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider } from '@/lib/toast-context'
import { getSessionTitle } from '@/lib/sessionTitle'
import { SessionHeader } from './SessionHeader'

/**
 * Coming from the list into a conversation on a phone: the list is gone, so
 * focus left on a row that no longer exists strands a keyboard reader at the
 * top of the document. The title is the page's h1 and takes the focus, and a
 * polite live region says which page opened.
 */
function stubNarrowViewport(narrow: boolean) {
    vi.stubGlobal('matchMedia', vi.fn((query: string) => ({
        matches: narrow && query === '(max-width: 640px)',
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
    })))
}

function session(overrides: Partial<Session> = {}): Session {
    return {
        id: 'session-1',
        namespace: 'default',
        seq: 0,
        createdAt: 0,
        updatedAt: 0,
        active: true,
        activeAt: 0,
        metadata: { flavor: 'claude', path: '/repo/project', host: 'machine' },
        metadataVersion: 0,
        agentState: null,
        agentStateVersion: 0,
        thinking: false,
        thinkingAt: 0,
        model: null,
        modelReasoningEffort: null,
        effort: null,
        serviceTier: null,
        ...overrides,
    }
}

function renderHeader(value: Session) {
    return render(
        <QueryClientProvider client={new QueryClient()}>
            <ToastProvider>
                <I18nProvider>
                    <SessionHeader session={value} onBack={vi.fn()} api={null} />
                </I18nProvider>
            </ToastProvider>
        </QueryClientProvider>
    )
}

afterEach(() => {
    cleanup()
    localStorage.clear()
    vi.unstubAllGlobals()
})

describe('the conversation page heading', () => {
    it('is the h1 of the page, carrying the session title', () => {
        stubNarrowViewport(false)
        renderHeader(session())

        const heading = screen.getByRole('heading', { level: 1 })
        expect(heading.textContent).toBe(getSessionTitle(session()))
        expect(heading.getAttribute('tabindex')).toBe('-1')
    })

    it('takes the focus and announces the page when a narrow layout enters the conversation', () => {
        stubNarrowViewport(true)
        renderHeader(session())

        const heading = screen.getByRole('heading', { level: 1 })
        expect(document.activeElement).toBe(heading)

        const announcement = screen.getByTestId('session-page-announcement')
        expect(announcement.getAttribute('aria-live')).toBe('polite')
        expect(announcement.textContent).toContain(heading.textContent ?? '')
    })

    it('leaves focus alone on a wide layout, where the list is still on screen', () => {
        stubNarrowViewport(false)
        renderHeader(session())

        expect(document.activeElement).not.toBe(screen.getByRole('heading', { level: 1 }))
        expect(screen.getByTestId('session-page-announcement').textContent).toBe('')
    })
})
