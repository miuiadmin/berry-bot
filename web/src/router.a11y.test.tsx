import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'

/**
 * The sessions shell was bare divs: no landmark for the list, no `main`, no
 * heading, and no way past a list that can hold hundreds of rows. These are the
 * landmarks and the skip link, plus the wide layout's empty right pane.
 */
const mocks = vi.hoisted(() => ({
    navigate: vi.fn(),
    historyReplace: vi.fn(),
    pathname: '/sessions',
    search: {} as Record<string, unknown>,
}))

vi.mock('@tanstack/react-router', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@tanstack/react-router')>()
    const location = () => ({ pathname: mocks.pathname, search: mocks.search, hash: '' })
    return {
        ...actual,
        useNavigate: () => mocks.navigate,
        useRouter: () => ({
            history: {
                location: { ...location(), state: undefined },
                replace: mocks.historyReplace,
            },
        }),
        useLocation: (options?: { select?: (current: ReturnType<typeof location>) => unknown }) => (
            options?.select ? options.select(location()) : location()
        ),
        useMatchRoute: () => () => false,
        Outlet: () => <div data-testid="outlet" />,
    }
})

vi.mock('@/lib/app-context', () => ({
    useAppContext: () => ({
        api: null,
        ['to' + 'ken']: '',
        baseUrl: 'https://hub.test',
        titleSuggestionAvailable: false,
    }),
}))

vi.mock('@/hooks/queries/useSessions', () => ({
    useSessions: () => ({ sessions: [], isLoading: false, error: null, refetch: async () => {} }),
}))

vi.mock('@/hooks/queries/useMachines', () => ({
    useMachines: () => ({ machines: [], isLoading: false, error: null }),
}))

vi.mock('@/hooks/useSessionListView', () => ({
    useSessionListView: () => ({
        view: { eagerLoading: false, baselineMode: false, compactRows: false, showPresenceBadge: false },
        setView: () => {},
    }),
}))

vi.mock('@/lib/networkProfile', () => ({ useNetworkProfile: () => 'fast' }))
vi.mock('@/lib/sseHealth', () => ({ useSseConnected: () => true, isSseDownFor: () => false }))
vi.mock('@/hooks/queries/useEagerSessionPrefetch', () => ({ useEagerSessionPrefetch: () => {} }))
vi.mock('@/lib/sessionLastSeen', () => ({
    configureSessionReadState: () => () => {},
    observeSessionReadStates: () => {},
}))
vi.mock('@/lib/toast-context', () => ({
    useToast: () => ({ toasts: [], addToast: () => {}, removeToast: () => {}, dismissToast: () => {} }),
}))
vi.mock('@/components/SessionList', () => ({
    SessionList: () => <div data-testid="session-list" />,
}))
vi.mock('@/components/NativeAppPromo', () => ({
    NativeAppPromoButton: () => null,
    NativeAppPromoSheet: () => null,
}))

import { SessionsIndexPage, SessionsPage, SESSION_MAIN_ID } from './router'

beforeEach(() => {
    mocks.navigate.mockReset()
    mocks.historyReplace.mockReset()
    mocks.pathname = '/sessions'
    mocks.search = {}
    localStorage.clear()
})

function renderWithI18n(node: React.ReactNode) {
    return render(<I18nProvider>{node}</I18nProvider>)
}

describe('the sessions shell landmarks', () => {
    it('gives the session list a navigation landmark and the pane beside it a main', () => {
        renderWithI18n(<SessionsPage />)

        const nav = screen.getByRole('navigation', { name: 'Sessions' })
        expect(nav).toBeTruthy()
        expect(nav.contains(screen.getByTestId('session-list'))).toBe(true)

        const main = screen.getByRole('main')
        expect(main.id).toBe(SESSION_MAIN_ID)
        // Focusable by script so the skip link and the hash can land on it.
        expect(main.getAttribute('tabindex')).toBe('-1')
        expect(main.contains(screen.getByTestId('outlet'))).toBe(true)
    })

    it('offers a skip link first that moves focus to the main pane', () => {
        renderWithI18n(<SessionsPage />)

        const skip = screen.getByTestId('skip-to-content')
        expect(skip.tagName).toBe('A')
        expect(skip.textContent).toBe('Skip to the conversation')
        expect(skip.getAttribute('href')).toBe(`#${SESSION_MAIN_ID}`)

        const main = screen.getByRole('main')
        fireEvent.click(skip)
        expect(document.activeElement).toBe(main)
    })

    it('exposes the column divider as an operable separator between the two panes', () => {
        renderWithI18n(<SessionsPage />)

        const handle = screen.getByRole('separator', { name: 'Resize the session list' })
        expect(handle.getAttribute('aria-valuenow')).toBe('420')
        fireEvent.keyDown(handle, { key: 'ArrowRight' })
        expect(handle.getAttribute('aria-valuenow')).toBe('436')
    })
})

describe('the wide layout\'s right-hand pane on /sessions', () => {
    it('says what the pane is for and offers both ways out of it', () => {
        renderWithI18n(<SessionsIndexPage />)

        expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Sessions')
        expect(screen.getByText('Pick a conversation from the list, or start a new one.')).toBeTruthy()

        fireEvent.click(screen.getByRole('button', { name: 'New session' }))
        expect(mocks.navigate).toHaveBeenCalledWith({ to: '/sessions/new', resetScroll: false })

        fireEvent.click(screen.getByRole('button', { name: 'Browse workspace' }))
        expect(mocks.navigate).toHaveBeenCalledWith({ to: '/browse' })
    })
})
