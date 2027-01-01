import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider, useToast } from '@/lib/toast-context'

const searchState = vi.hoisted(() => ({
    files: [] as Array<{ fileName: string; filePath: string; fullPath: string; fileType: 'file' | 'folder' }>,
    isLoading: false,
    error: null as string | null,
    isPathSearch: false,
    refetch: vi.fn(),
}))

const navigateMock = vi.hoisted(() => vi.fn())
const locationState = vi.hoisted(() => ({ pathname: '/sessions/s1', searchStr: '' }))

vi.mock('@tanstack/react-router', () => ({
    useNavigate: () => navigateMock,
    useLocation: (options?: { select?: (location: { pathname: string; searchStr: string }) => unknown }) => {
        const location = { ...locationState }
        return options?.select ? options.select(location) : location
    },
}))

vi.mock('@/lib/app-context', () => ({
    useAppContext: () => ({
        api: {},
        token: 'test-token',
        baseUrl: 'http://localhost:3000',
    }),
}))

vi.mock('@/hooks/queries/useSession', () => ({
    useSession: () => ({
        session: { id: 's1', active: true, metadata: { path: '/work/project' } },
    }),
}))

vi.mock('@/hooks/queries/useSessionFileSearch', () => ({
    useSessionFileSearch: () => searchState,
}))

vi.mock('@/hooks/useTerminalSocket', () => ({
    useTerminalSocket: () => ({
        state: { status: 'connected' as const },
        connect: vi.fn(),
        write: vi.fn(),
        resize: vi.fn(),
        disconnect: vi.fn(),
        onOutput: vi.fn(),
        onExit: vi.fn(),
    }),
}))

vi.mock('@/components/Terminal/TerminalView', () => ({
    TerminalView: () => <div data-testid="terminal-view" />,
}))

import {
    __resetWorkspaceStoresForTests,
    getWorkspaceStore,
    openWorkspaceTab,
    registerSessionWorkspacePath,
} from './store'
import { SidePaneTabBar } from './SidePaneTabBar'
import { TabOverviewPopover } from './TabOverviewPopover'
import { NewTabPage } from './NewTabPage'
import { SessionWorkspaceLayout } from './SidePaneHost'
import {
    __resetTerminalRegistryForTests,
    acquireTerminalHost,
    attachTerminalHost,
    getTerminalStashForTests,
    isTerminalHostAttached,
    releaseTerminalHost,
} from './terminalRegistry'

function Toasts() {
    const { toasts } = useToast()
    return <>{toasts.map((toast) => <div key={toast.id} data-testid="toast">{toast.title}</div>)}</>
}

function wrap(ui: React.ReactNode) {
    return render(
        <I18nProvider>
            <ToastProvider>
                {ui}
                <Toasts />
            </ToastProvider>
        </I18nProvider>,
    )
}

const S = 's1'

beforeEach(() => {
    cleanup()
    __resetWorkspaceStoresForTests()
    __resetTerminalRegistryForTests()
    localStorage.clear()
    sessionStorage.clear()
    searchState.files = []
    searchState.isLoading = false
    searchState.error = null
    searchState.refetch = vi.fn()
    navigateMock.mockReset()
    locationState.pathname = '/sessions/s1'
    locationState.searchStr = ''
    registerSessionWorkspacePath(S, '/work/project')
})

describe('SidePaneTabBar', () => {
    it('renders a pill per tab, activates on click, closes with × and middle click', () => {
        const store = getWorkspaceStore(S)
        const files = store.openRequest({ kind: 'files' })
        const file = store.openRequest({ kind: 'file', path: 'src/a.ts', mode: 'file' })
        wrap(<SidePaneTabBar sessionId={S} />)

        const tabs = screen.getAllByTestId('workspace-tab')
        expect(tabs).toHaveLength(2)
        expect(tabs[1]).toHaveAttribute('aria-selected', 'true')
        expect(tabs[0]).toHaveAttribute('role', 'tab')

        fireEvent.click(tabs[0]!)
        expect(store.getState().activeTabId).toBe(files)

        // Middle click closes the tab without activating it.
        fireEvent(tabs[1]!, new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }))
        expect(store.getState().tabs.map((tab) => tab.id)).toEqual([files])
        expect(store.getState().recentClosed).toHaveLength(1)
        expect(file).toBeTruthy()
    })

    it('adds a new tab with + and collapses with the right action', () => {
        getWorkspaceStore(S).openRequest({ kind: 'files' })
        wrap(<SidePaneTabBar sessionId={S} />)
        fireEvent.click(screen.getByTestId('workspace-new-tab-button'))
        expect(getWorkspaceStore(S).getState().tabs.map((tab) => tab.kind)).toEqual(['files', 'new-tab'])
        fireEvent.click(screen.getByTestId('workspace-collapse-button'))
        expect(getWorkspaceStore(S).getState().collapsed).toBe(true)
        expect(getWorkspaceStore(S).getState().tabs).toHaveLength(2)
    })

    it('offers close current / others / all in the context menu and reorders by drag', () => {
        const store = getWorkspaceStore(S)
        const a = store.openRequest({ kind: 'files' })
        const b = store.openRequest({ kind: 'changes' })
        const c = store.openRequest({ kind: 'file', path: 'x.ts', mode: 'file' })
        wrap(<SidePaneTabBar sessionId={S} />)

        const tabs = screen.getAllByTestId('workspace-tab')
        fireEvent.contextMenu(tabs[0]!)
        expect(screen.getByRole('menu')).toBeTruthy()
        fireEvent.click(screen.getByTestId('workspace-tab-menu-close-others'))
        expect(store.getState().tabs.map((tab) => tab.id)).toEqual([a])

        // Reorder: drag the last tab before the first.
        act(() => {
            store.closeAllTabs()
            store.openRequest({ kind: 'files' })
            store.openRequest({ kind: 'changes' })
            store.openRequest({ kind: 'file', path: 'y.ts', mode: 'file' })
        })
        const tabs2 = screen.getAllByTestId('workspace-tab')
        expect(tabs2).toHaveLength(3)
        const lastId = store.getState().tabs[2]!.id
        tabs2.forEach((el, index) => {
            el.getBoundingClientRect = () => ({
                left: index * 100,
                right: index * 100 + 100,
                width: 100,
                top: 0,
                bottom: 28,
                height: 28,
                x: index * 100,
                y: 0,
                toJSON: () => ({}),
            } as DOMRect)
        })
        const pointerEvent = (type: string, init: { clientX: number; button?: number }) => {
            const event = new Event(type, { bubbles: true, cancelable: true }) as Event & { clientX: number; button: number; pointerId: number }
            event.clientX = init.clientX
            event.button = init.button ?? 0
            event.pointerId = 7
            return event
        }
        fireEvent(tabs2[2]!, pointerEvent('pointerdown', { clientX: 200, button: 0 }))
        fireEvent(tabs2[2]!, pointerEvent('pointermove', { clientX: 10 }))
        expect(store.getState().tabs[0]!.id).toBe(lastId)
        fireEvent(tabs2[2]!, pointerEvent('pointerup', { clientX: 10, button: 0 }))
        expect(store.getState().tabs.map((tab) => tab.kind)).toEqual(['file', 'files', 'changes'])
        expect([b, c].every(Boolean)).toBe(true)
    })

    it('switches tabs with arrow keys', () => {
        const store = getWorkspaceStore(S)
        const a = store.openRequest({ kind: 'files' })
        const b = store.openRequest({ kind: 'changes' })
        wrap(<SidePaneTabBar sessionId={S} />)
        const tabs = screen.getAllByTestId('workspace-tab')
        expect(store.getState().activeTabId).toBe(b)
        fireEvent.keyDown(tabs[1]!, { key: 'ArrowLeft' })
        expect(store.getState().activeTabId).toBe(a)
        fireEvent.keyDown(tabs[0]!, { key: 'ArrowRight' })
        expect(store.getState().activeTabId).toBe(b)
    })
})

describe('TabOverviewPopover', () => {
    it('shows open and recently closed groups, searches with multi-word AND, and reopens closed tabs', () => {
        const store = getWorkspaceStore(S)
        store.openRequest({ kind: 'file', path: 'src/alpha.ts', mode: 'file' })
        const beta = store.openRequest({ kind: 'file', path: 'docs/beta.md', mode: 'file' })
        store.closeTab(beta)
        const onClose = vi.fn()
        wrap(<TabOverviewPopover sessionId={S} open onClose={onClose} />)

        const rows = screen.getAllByTestId('workspace-overview-row')
        expect(rows).toHaveLength(2)
        expect(rows[0]).toHaveAttribute('data-group', 'open')
        expect(rows[1]).toHaveAttribute('data-group', 'closed')
        expect(rows[0]).toHaveAttribute('data-active-row', 'true')

        // Multi-word AND: "alpha src" matches via title + path hint.
        const input = screen.getByTestId('workspace-overview-search')
        fireEvent.change(input, { target: { value: 'alpha src' } })
        expect(screen.getAllByTestId('workspace-overview-row')).toHaveLength(1)
        fireEvent.change(input, { target: { value: 'alpha nomatch' } })
        expect(screen.queryAllByTestId('workspace-overview-row')).toHaveLength(0)
        expect(screen.getByTestId('workspace-overview-no-results')).toBeTruthy()

        // Closed row reopens and activates.
        fireEvent.change(input, { target: { value: 'beta' } })
        const closedRow = screen.getAllByTestId('workspace-overview-row')[0]!
        expect(closedRow).toHaveAttribute('data-group', 'closed')
        fireEvent.click(closedRow.querySelector('button')!)
        expect(onClose).toHaveBeenCalled()
        expect(store.getState().recentClosed).toHaveLength(0)
        expect(store.getState().tabs.some((tab) => tab.kind === 'file' && tab.path === 'docs/beta.md')).toBe(true)
    })

    it('keyboard: ArrowDown/ArrowUp move the active row and Enter selects it', () => {
        const store = getWorkspaceStore(S)
        const a = store.openRequest({ kind: 'files' })
        const b = store.openRequest({ kind: 'file', path: 'src/b.ts', mode: 'file' })
        expect(a).not.toBe(b)
        const onClose = vi.fn()
        wrap(<TabOverviewPopover sessionId={S} open onClose={onClose} />)
        const input = screen.getByTestId('workspace-overview-search')
        fireEvent.keyDown(input, { key: 'ArrowDown' })
        fireEvent.keyDown(input, { key: 'Enter' })
        expect(onClose).toHaveBeenCalled()
        expect(store.getState().activeTabId).toBe(b)
        void a
    })
})

describe('NewTabPage', () => {
    it('renders the four entries, opens terminal replacing the new-tab, and Browser shows unsupported toast', async () => {
        const store = getWorkspaceStore(S)
        store.setCollapsed(false)
        const newTabId = store.getState().activeTabId!
        wrap(<NewTabPage sessionId={S} workspacePath="/work/project" />)

        expect(screen.getByTestId('workspace-new-tab-entry-files')).toBeTruthy()
        expect(screen.getByTestId('workspace-new-tab-entry-changes')).toBeTruthy()
        expect(screen.getByTestId('workspace-new-tab-entry-browser')).toBeTruthy()
        expect(screen.getByTestId('workspace-new-tab-entry-terminal')).toBeTruthy()

        fireEvent.click(screen.getByTestId('workspace-new-tab-entry-browser'))
        expect(screen.getByTestId('toast')).toHaveTextContent('Not supported in this environment')
        expect(store.getState().tabs).toHaveLength(1)
        expect(store.getState().activeTabId).toBe(newTabId)

        fireEvent.click(screen.getByTestId('workspace-new-tab-entry-terminal'))
        const state = store.getState()
        expect(state.tabs).toHaveLength(1)
        expect(state.tabs[0]).toMatchObject({ kind: 'terminal', title: 'project' })
        expect(state.activeTabId).toBe(state.tabs[0]!.id)
    })

    it('opens an existing singleton tab by dropping the new-tab', () => {
        const store = getWorkspaceStore(S)
        const filesId = store.openRequest({ kind: 'files' })
        store.openNewTab()
        wrap(<NewTabPage sessionId={S} workspacePath="/work/project" />)
        fireEvent.click(screen.getByTestId('workspace-new-tab-entry-files'))
        expect(store.getState().tabs.map((tab) => tab.id)).toEqual([filesId])
        expect(store.getState().activeTabId).toBe(filesId)
    })

    it('search: ignores IME Enter, waits while loading, opens first hit, and refreshes once on first no-hit', async () => {
        const store = getWorkspaceStore(S)
        store.setCollapsed(false)
        searchState.isLoading = false
        searchState.files = [
            { fileName: 'app.ts', filePath: 'src', fullPath: 'src/app.ts', fileType: 'file' },
        ]
        wrap(<NewTabPage sessionId={S} workspacePath="/work/project" />)
        const input = screen.getByTestId('workspace-new-tab-search')

        fireEvent.compositionStart(input)
        fireEvent.change(input, { target: { value: 'app' } })
        fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
        fireEvent.compositionEnd(input)
        expect(store.getState().tabs[0]!.kind).toBe('new-tab')
        expect(screen.getAllByTestId('workspace-new-tab-result')).toHaveLength(1)
        fireEvent.keyDown(input, { key: 'Enter' })
        expect(store.getState().tabs[0]).toMatchObject({ kind: 'file', path: 'src/app.ts', mode: 'file' })
    })

    it('search: first empty result triggers exactly one refetch', async () => {
        const store = getWorkspaceStore(S)
        store.setCollapsed(false)
        searchState.isLoading = false
        searchState.files = []
        const refetch = vi.fn().mockResolvedValue(undefined)
        searchState.refetch = refetch
        wrap(<NewTabPage sessionId={S} workspacePath="/work/project" />)
        const input = screen.getByTestId('workspace-new-tab-search')
        fireEvent.change(input, { target: { value: 'zzz' } })
        await waitFor(() => expect(refetch).toHaveBeenCalledTimes(1))
    })
})

describe('terminalRegistry keep-alive', () => {
    it('stashes the host DOM while hidden and restores the same node on show', () => {
        const host = acquireTerminalHost('term-tab-1')
        const wrapper = document.createElement('div')
        document.body.appendChild(wrapper)
        attachTerminalHost('term-tab-1', wrapper, true)
        expect(host.parentElement).toBe(wrapper)
        expect(isTerminalHostAttached('term-tab-1')).toBe(true)

        attachTerminalHost('term-tab-1', wrapper, false)
        expect(host.parentElement).not.toBe(wrapper)
        expect(host.parentElement).toBe(getTerminalStashForTests('term-tab-1'))
        expect(wrapper.contains(host)).toBe(false)

        attachTerminalHost('term-tab-1', wrapper, true)
        expect(host.parentElement).toBe(wrapper)
        expect(acquireTerminalHost('term-tab-1')).toBe(host)

        releaseTerminalHost('term-tab-1')
        expect(isTerminalHostAttached('term-tab-1')).toBe(false)
        expect(host.parentElement).toBeNull()
        wrapper.remove()
    })
})

describe('SessionWorkspaceLayout narrow overlay', () => {
    it('renders a full-screen workspace page, marks chat inert and returns via the collapse button', async () => {
        const store = getWorkspaceStore(S)
        const terminalId = openWorkspaceTab(S, { kind: 'terminal' }, { workspacePath: '/work/project' })
        expect(terminalId).toBeTruthy()
        locationState.pathname = '/sessions/s1/terminal'
        // Force narrow viewport.
        Object.defineProperty(window, 'matchMedia', {
            writable: true,
            configurable: true,
            value: vi.fn().mockImplementation((query: string) => ({
                matches: false,
                media: query,
                onchange: null,
                addListener: vi.fn(),
                removeListener: vi.fn(),
                addEventListener: vi.fn(),
                removeEventListener: vi.fn(),
                dispatchEvent: vi.fn(() => false),
            })),
        })

        const { container } = wrap(
            <SessionWorkspaceLayout sessionId={S} workspacePath="/work/project">
                <div data-testid="chat-stub">chat</div>
            </SessionWorkspaceLayout>,
        )

        expect(screen.getByTestId('chat-stub')).toBeTruthy()
        const overlay = screen.getByTestId('workspace-narrow-overlay')
        expect(overlay).toHaveAttribute('data-workspace-pane', 'overlay')
        expect(overlay.className).toContain('flex-1')
        expect(overlay.className).toContain('w-full')
        expect(overlay.className).not.toContain('fixed')
        expect(container.contains(overlay)).toBe(true)
        const panel = screen.getByTestId('workspace-narrow-panel')
        expect(panel.className).toContain('w-full')
        expect(panel.className).toContain('min-w-0')
        expect(screen.queryByTestId('workspace-backdrop')).toBeNull()
        const chatColumn = container.querySelector('#session-workspace-chat') as HTMLElement
        expect(chatColumn.hasAttribute('inert')).toBe(true)
        expect(chatColumn.classList.contains('hidden')).toBe(true)

        fireEvent.click(screen.getByTestId('workspace-collapse-button'))
        expect(store.getState().collapsed).toBe(true)
        await waitFor(() => expect(chatColumn.hasAttribute('inert')).toBe(false))
        expect(chatColumn.classList.contains('hidden')).toBe(false)
        // Chat remains mounted; the hidden workspace stays mounted for terminal keep-alive.
        expect(screen.getByTestId('chat-stub')).toBeTruthy()
        expect(screen.getByTestId('workspace-narrow-overlay').classList.contains('hidden')).toBe(true)

        // The terminal tab body is lazy-mounted inside the overlay.
        await act(async () => { await Promise.resolve() })
        await waitFor(() => expect(screen.getByTestId('workspace-terminal-tab')).toBeTruthy())
    })

    it('falls back to the full-screen workspace when the measured container is narrower than chat + pane', async () => {
        const store = getWorkspaceStore(S)
        openWorkspaceTab(S, { kind: 'terminal' }, { workspacePath: '/work/project' })
        locationState.pathname = '/sessions/s1/terminal'

        const originalMatchMedia = window.matchMedia
        const originalScreenWidth = window.screen.width
        Object.defineProperty(window, 'matchMedia', {
            writable: true,
            configurable: true,
            value: vi.fn().mockImplementation((query: string) => ({
                matches: query.includes('min-width: 1200px') || query.includes('pointer: fine'),
                media: query,
                onchange: null,
                addListener: vi.fn(),
                removeListener: vi.fn(),
                addEventListener: vi.fn(),
                removeEventListener: vi.fn(),
                dispatchEvent: vi.fn(() => false),
            })),
        })
        Object.defineProperty(window.screen, 'width', { configurable: true, value: 1440 })
        const originalRect = HTMLElement.prototype.getBoundingClientRect
        const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
            const width = this.getAttribute('data-testid') === 'session-workspace-layout' ? 800 : 0
            return { width, height: 800, top: 0, left: 0, right: width, bottom: 800, x: 0, y: 0, toJSON: () => ({}) } as DOMRect
        })

        try {
            const { container } = wrap(
                <SessionWorkspaceLayout sessionId={S} workspacePath="/work/project">
                    <div data-testid="chat-stub">chat</div>
                </SessionWorkspaceLayout>,
            )
            await waitFor(() => expect(screen.getByTestId('workspace-narrow-overlay')).toBeTruthy())
            expect(container.querySelector('[data-workspace-pane="docked"]')).toBeNull()
            expect(store.getState().collapsed).toBe(false)
        } finally {
            rectSpy.mockRestore()
            HTMLElement.prototype.getBoundingClientRect = originalRect
            Object.defineProperty(window, 'matchMedia', { writable: true, configurable: true, value: originalMatchMedia })
            Object.defineProperty(window.screen, 'width', { configurable: true, value: originalScreenWidth })
        }
    })
})
