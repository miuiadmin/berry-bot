import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Session } from '@/types/api'
import type { ApiClient } from '@/api/client'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider, useToast } from '@/lib/toast-context'
import { resolveSessionHeaderMachineLabel, SessionHeader } from './SessionHeader'

const traceMock = vi.hoisted(() => ({ developerMode: false }))
// The dialog itself has its own tests; here only whether and when the header opens it matters.
vi.mock('@/components/SessionOpenTraceDialog', () => ({
    isDeveloperModeOn: () => traceMock.developerMode,
    SessionOpenTraceDialog: (props: { isOpen: boolean }) => (props.isOpen ? <div data-testid="open-trace-dialog">timing</div> : null),
}))

afterEach(() => {
    cleanup()
    localStorage.clear()
    traceMock.developerMode = false
    delete (window as unknown as { __berryOpenTrace?: unknown }).__berryOpenTrace
})

function ToastMessages() {
    const { toasts } = useToast()
    return <>{toasts.map((toast) => <div key={toast.id}>{toast.title}: {toast.body}</div>)}</>
}

function baseSession(overrides: Partial<Session> = {}): Session {
    return {
        id: 'session-1',
        namespace: 'default',
        seq: 0,
        createdAt: 0,
        updatedAt: 0,
        active: true,
        activeAt: 0,
        metadata: { flavor: 'codex', path: '/repo', host: 'machine' },
        metadataVersion: 0,
        agentState: null,
        agentStateVersion: 0,
        thinking: false,
        thinkingAt: 0,
        model: null,
        modelReasoningEffort: null,
        effort: null,
        serviceTier: null,
        ...overrides
    }
}

function renderHeader(session: Session, extra?: { serviceTier?: string | null; titleSuggestionAvailable?: boolean }) {
    return render(
        <QueryClientProvider client={new QueryClient()}>
            <ToastProvider>
                <I18nProvider>
                    <SessionHeader
                        session={session}
                        serviceTier={extra?.serviceTier}
                        titleSuggestionAvailable={extra?.titleSuggestionAvailable}
                        onBack={vi.fn()}
                        api={null}
                    />
                </I18nProvider>
            </ToastProvider>
        </QueryClientProvider>
    )
}

function renderHeaderWithApi(session: Session, api: ApiClient) {
    return render(
        <QueryClientProvider client={new QueryClient()}>
            <ToastProvider>
                <I18nProvider>
                    <SessionHeader session={session} onBack={vi.fn()} api={api} />
                </I18nProvider>
            </ToastProvider>
        </QueryClientProvider>
    )
}

describe('resolveSessionHeaderMachineLabel', () => {
    it('prefers cached/display labels, then host, then short machine id', () => {
        expect(resolveSessionHeaderMachineLabel(
            baseSession({ metadata: { flavor: 'cursor', path: '/r', host: 'host.local', machineId: 'abc123456789' } }),
            { abc123456789: 'Workstation' }
        )).toBe('Workstation')

        expect(resolveSessionHeaderMachineLabel(
            baseSession({ metadata: { flavor: 'cursor', path: '/r', host: 'host.local', machineId: 'abc123456789' } }),
            {}
        )).toBe('host.local')

        expect(resolveSessionHeaderMachineLabel(
            baseSession({ metadata: { flavor: 'cursor', path: '/r', host: '', machineId: 'abc123456789' } }),
            {}
        )).toBe('abc12345')

        expect(resolveSessionHeaderMachineLabel(
            baseSession({ metadata: { flavor: 'cursor', path: '/r', host: '' } }),
            {}
        )).toBeNull()
    })
})

describe('SessionHeader', () => {
    it('shows the model of a dsh session, not the (route, model) pair it is stored as', () => {
        renderHeader(baseSession({
            model: '["berry-0a1b2c3d","made-up-model"]',
            metadata: { flavor: 'dsh', path: '/repo', host: 'machine' },
        }))

        expect(screen.getByText(/^model: made-up-model$/)).toBeInTheDocument()
        expect(screen.queryByText(/berry-0a1b2c3d/)).toBeNull()
    })

    it('does not offer manual Codex sync while the Berry Bot session is active', () => {
        const api = {
            getMachines: vi.fn().mockResolvedValue({ machines: [] }),
            getScratchlist: vi.fn().mockResolvedValue({ entries: [] }),
            syncCodexSession: vi.fn()
        } as unknown as ApiClient

        renderHeaderWithApi(baseSession({
            active: true,
            metadata: { flavor: 'codex', path: '/repo', host: 'machine', codexSessionId: 'codex-thread-1' }
        }), api)

        fireEvent.click(screen.getByRole('button', { name: /More/ }))
        expect(screen.queryByRole('menuitem', { name: /Sync Codex/ })).toBeNull()
    })

    it('keeps manual Codex sync available for an inactive imported thread', () => {
        const api = {
            getMachines: vi.fn().mockResolvedValue({ machines: [] }),
            getScratchlist: vi.fn().mockResolvedValue({ entries: [] }),
            syncCodexSession: vi.fn()
        } as unknown as ApiClient

        renderHeaderWithApi(baseSession({
            active: false,
            metadata: { flavor: 'codex', path: '/repo', host: 'machine', codexSessionId: 'codex-thread-1' }
        }), api)

        fireEvent.click(screen.getByRole('button', { name: /More/ }))
        expect(screen.getByRole('menuitem', { name: /Sync Codex/ })).toBeInTheDocument()
    })

    it('keeps the open timing out of the conversation: a menu item in developer mode, opening a dialog', () => {
        renderHeader(baseSession())
        fireEvent.click(screen.getByRole('button', { name: /More/ }))
        expect(screen.queryByRole('menuitem', { name: /Open timing/ })).toBeNull()
        // Measuring tools get the timeline only in developer mode too.
        expect((window as unknown as { __berryOpenTrace?: unknown }).__berryOpenTrace).toBeUndefined()

        cleanup()
        traceMock.developerMode = true
        renderHeader(baseSession())
        // Nothing of it is on screen until it is asked for.
        expect(screen.queryByTestId('open-trace-dialog')).toBeNull()
        fireEvent.click(screen.getByRole('button', { name: /More/ }))
        fireEvent.click(screen.getByRole('menuitem', { name: /Open timing/ }))
        expect(screen.getByTestId('open-trace-dialog')).toBeTruthy()
        expect(typeof (window as unknown as { __berryOpenTrace?: { get: unknown } }).__berryOpenTrace?.get).toBe('function')
    })

    it('hides title generation when the Hub does not advertise the capability', () => {
        const api = {
            getMachines: vi.fn().mockResolvedValue({ machines: [] }),
            getScratchlist: vi.fn().mockResolvedValue({ entries: [] })
        } as unknown as ApiClient

        render(
            <QueryClientProvider client={new QueryClient()}>
                <ToastProvider>
                    <I18nProvider>
                        <SessionHeader
                            session={baseSession()}
                            onBack={vi.fn()}
                            api={api}
                            titleSuggestionAvailable={false}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )

        fireEvent.click(screen.getByTitle('More actions'))
        fireEvent.click(screen.getByRole('menuitem', { name: /Rename/ }))

        expect(screen.queryByRole('button', { name: 'Generate' })).not.toBeInTheDocument()
    })

    it('manually syncs an inactive Pi session through its owning machine', async () => {
        const importPiSessions = vi.fn().mockResolvedValue({
            success: true,
            results: [{ piSessionId: 'pi-native-1', berrySessionId: 'session-1', action: 'updated', appended: 2 }]
        })
        const api = {
            getMachines: vi.fn().mockResolvedValue({ machines: [] }),
            importPiSessions
        } as unknown as import('@/api/client').ApiClient
        const queryClient = new QueryClient()
        const invalidateQueries = vi.spyOn(queryClient, 'invalidateQueries').mockResolvedValue(undefined)
        render(
            <QueryClientProvider client={queryClient}>
                <ToastProvider>
                    <I18nProvider>
                        <SessionHeader
                            session={baseSession({
                                active: false,
                                metadata: {
                                    flavor: 'pi',
                                    path: '/repo',
                                    host: 'machine',
                                    machineId: 'machine-1',
                                    piSessionId: 'pi-native-1'
                                }
                            })}
                            onBack={vi.fn()}
                            api={api}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )

        fireEvent.click(screen.getByRole('button', { name: /More/ }))
        fireEvent.click(screen.getByRole('menuitem', { name: /Sync Pi history/ }))

        await waitFor(() => expect(importPiSessions).toHaveBeenCalledWith({
            sessionIds: ['pi-native-1'],
            cwd: '/repo',
            machineId: 'machine-1'
        }))
        expect(invalidateQueries).toHaveBeenCalledTimes(3)
    })

    it('does not offer manual Pi sync while the Berry Bot session is active', () => {
        const api = {
            getMachines: vi.fn().mockResolvedValue({ machines: [] }),
            importPiSessions: vi.fn()
        } as unknown as import('@/api/client').ApiClient
        render(
            <QueryClientProvider client={new QueryClient()}>
                <ToastProvider>
                    <I18nProvider>
                        <SessionHeader
                            session={baseSession({
                                active: true,
                                metadata: { flavor: 'pi', path: '/repo', host: 'machine', machineId: 'machine-1', piSessionId: 'pi-native-1' }
                            })}
                            onBack={vi.fn()}
                            api={api}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )

        fireEvent.click(screen.getByRole('button', { name: /More/ }))
        expect(screen.queryByRole('menuitem', { name: /Sync Pi history/ })).toBeNull()
    })

    it('never makes the header an accidental vertical scroll container', () => {
        const { container } = renderHeader(baseSession())
        const root = container.firstElementChild as HTMLElement
        // overflow-x-hidden computes overflow-y to auto; a hairline overflow
        // then paints a draggable scrollbar over the header in WebViews.
        expect(root.className).toContain('overflow-x-clip')
        expect(root.className).not.toContain('overflow-x-hidden')
    })

    it('shows only Back, title, workspace toggle and the more menu in the header', () => {
        const onToggleWorkspacePanel = vi.fn()
        render(
            <QueryClientProvider client={new QueryClient()}>
                <ToastProvider>
                    <I18nProvider>
                        <SessionHeader
                            session={baseSession()}
                            onBack={vi.fn()}
                            onToggleWorkspacePanel={onToggleWorkspacePanel}
                            workspacePanelActive
                            api={null}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )

        const toggle = screen.getByTestId('session-workspace-toggle')
        expect(toggle).toHaveAttribute('aria-pressed', 'true')
        expect(toggle).toHaveAttribute('data-active', 'true')
        fireEvent.click(toggle)
        expect(onToggleWorkspacePanel).toHaveBeenCalledOnce()
        // Flat legacy Files icon is gone: the header has no other toggle beside the workspace one and ⋯.
        expect(screen.queryByTitle('Files')).toBeNull()
    })

    it('groups the more menu into view/session/actions sections with workspace shortcuts', () => {
        const onOpenFiles = vi.fn()
        const onReviewChanges = vi.fn()
        const onOpenTerminal = vi.fn()
        const onNewTab = vi.fn()
        render(
            <QueryClientProvider client={new QueryClient()}>
                <ToastProvider>
                    <I18nProvider>
                        <SessionHeader
                            session={baseSession()}
                            onBack={vi.fn()}
                            onOpenFiles={onOpenFiles}
                            onReviewChanges={onReviewChanges}
                            onOpenTerminal={onOpenTerminal}
                            onNewTab={onNewTab}
                            api={null}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )

        fireEvent.click(screen.getByTitle('More actions'))
        expect(screen.getByTestId('session-menu-group-view')).toBeInTheDocument()
        expect(screen.getByTestId('session-menu-group-session')).toBeInTheDocument()
        expect(screen.getByTestId('session-menu-group-actions')).toBeInTheDocument()

        fireEvent.click(screen.getByTestId('session-menu-open-files'))
        fireEvent.click(screen.getByTitle('More actions'))
        fireEvent.click(screen.getByTestId('session-menu-review-changes'))
        fireEvent.click(screen.getByTitle('More actions'))
        fireEvent.click(screen.getByTestId('session-menu-terminal'))
        fireEvent.click(screen.getByTitle('More actions'))
        fireEvent.click(screen.getByTestId('session-menu-new-tab'))

        expect(onOpenFiles).toHaveBeenCalledOnce()
        expect(onReviewChanges).toHaveBeenCalledOnce()
        expect(onOpenTerminal).toHaveBeenCalledOnce()
        expect(onNewTab).toHaveBeenCalledOnce()
    })

    it('offers Switch to remote only when the session is locally controlled', () => {
        const onSwitchToRemote = vi.fn()
        const { rerender } = render(
            <QueryClientProvider client={new QueryClient()}>
                <ToastProvider>
                    <I18nProvider>
                        <SessionHeader session={baseSession()} onBack={vi.fn()} api={null} />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )
        fireEvent.click(screen.getByTitle('More actions'))
        expect(screen.queryByTestId('session-menu-switch-remote')).toBeNull()
        fireEvent.click(screen.getByTitle('More actions'))

        rerender(
            <QueryClientProvider client={new QueryClient()}>
                <ToastProvider>
                    <I18nProvider>
                        <SessionHeader session={baseSession()} onBack={vi.fn()} onSwitchToRemote={onSwitchToRemote} api={null} />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )
        fireEvent.click(screen.getByTitle('More actions'))
        fireEvent.click(screen.getByTestId('session-menu-switch-remote'))
        expect(onSwitchToRemote).toHaveBeenCalledOnce()
    })

    it('shows an inherited catalog-default Fast tier', () => {
        renderHeader(baseSession(), { serviceTier: 'priority' })
        expect(screen.getByText('fast')).toBeInTheDocument()
        expect(screen.queryByText('effort default')).not.toBeInTheDocument()
    })

    it('shows Pi ordinary effort as effort metadata', () => {
        renderHeader(baseSession({
            metadata: { flavor: 'pi', path: '/repo', host: 'machine' },
            modelReasoningEffort: null,
            effort: 'max'
        }))

        expect(screen.getByTestId('session-header-reasoning')).toHaveTextContent('effort max')
    })

    it('uses model reasoning effort for Codex and ordinary effort for Claude', () => {
        const { rerender } = renderHeader(baseSession({
            modelReasoningEffort: 'xhigh',
            effort: 'max'
        }))

        expect(screen.getByTestId('session-header-reasoning')).toHaveTextContent('effort xhigh')

        rerender(
            <QueryClientProvider client={new QueryClient()}>
                <ToastProvider>
                    <I18nProvider>
                        <SessionHeader
                            session={baseSession({
                                metadata: { flavor: 'claude', path: '/repo', host: 'machine' },
                                modelReasoningEffort: null,
                                effort: 'max'
                            })}
                            onBack={vi.fn()}
                            api={null}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )

        expect(screen.getByTestId('session-header-reasoning')).toHaveTextContent('effort max')
    })

    it('hides Pi reasoning metadata when the header reasoning setting is disabled', () => {
        localStorage.setItem('berry-session-header-metadata', JSON.stringify({ reasoning: false }))
        renderHeader(baseSession({
            metadata: { flavor: 'pi', path: '/repo', host: 'machine' },
            effort: 'max'
        }))

        expect(screen.queryByTestId('session-header-reasoning')).not.toBeInTheDocument()
    })

    it('shows machine label and relative last-active age in the meta row', () => {
        const fiveMinutesAgo = Date.now() - 5 * 60_000
        renderHeader(baseSession({
            activeAt: fiveMinutesAgo,
            updatedAt: fiveMinutesAgo,
            metadata: {
                flavor: 'cursor',
                path: '/home/heavygee/coding/berry',
                host: 'oos-linux',
                machineId: 'machine-deadbeef'
            }
        }))

        expect(screen.getByTestId('session-header-machine')).toHaveTextContent(/oos-linux/)
        expect(screen.getByTestId('session-header-age')).toHaveTextContent(/5m ago|5分钟前/)
    })

    it('shows the project label from the worktree base path separately from its branch', () => {
        renderHeader(baseSession({
            metadata: {
                flavor: 'cursor',
                path: '/home/user/coding/berry-worktrees/fix-resume',
                host: 'machine',
                worktree: {
                    basePath: '/home/user/coding/berry',
                    branch: 'fix/resume',
                    name: 'fix-resume',
                    worktreePath: '/home/user/coding/berry-worktrees/fix-resume'
                }
            }
        }))

        expect(screen.getByTestId('session-header-project')).toHaveTextContent('project: coding/berry')
        expect(screen.getByText('worktree: fix/resume')).toBeInTheDocument()
    })

    it('hides the project label when its display setting is disabled', () => {
        localStorage.setItem('berry-session-header-metadata', JSON.stringify({ project: false }))
        renderHeader(baseSession({ metadata: { flavor: 'cursor', path: '/home/user/coding/berry', host: 'machine' } }))

        expect(screen.queryByTestId('session-header-project')).not.toBeInTheDocument()
    })

    it('advances relative age on the minute tick without a session prop change', () => {
        vi.useFakeTimers()
        const now = new Date('2026-07-29T16:00:00.000Z')
        vi.setSystemTime(now)

        try {
            renderHeader(baseSession({
                activeAt: now.getTime() - 30_000,
                updatedAt: now.getTime() - 30_000,
                metadata: { flavor: 'cursor', path: '/r', host: 'host.local' }
            }))

            expect(screen.getByTestId('session-header-age')).toHaveTextContent(/just now|刚刚/)

            act(() => {
                vi.advanceTimersByTime(60_000)
            })

            expect(screen.getByTestId('session-header-age')).toHaveTextContent(/1m ago|1分钟前/)
        } finally {
            vi.useRealTimers()
        }
    })

    it('anchors the action menu to the center of the More actions trigger', () => {
        renderHeader(baseSession())

        const moreButton = screen.getByTitle('More actions')
        const getBoundingClientRect = vi.spyOn(moreButton, 'getBoundingClientRect').mockReturnValue({
            bottom: 64,
            height: 32,
            left: 100,
            right: 132,
            top: 32,
            width: 32,
            x: 100,
            y: 32,
            toJSON: () => ({})
        } as DOMRect)

        try {
            fireEvent.click(moreButton)

            expect(screen.getByRole('menu').parentElement).toHaveStyle({ left: '116px' })
        } finally {
            getBoundingClientRect.mockRestore()
        }
    })

    it('toggles pin state from the header action menu', async () => {
        const setSessionPinMode = vi.fn().mockResolvedValue(undefined)
        const api = {
            getScratchlist: vi.fn().mockResolvedValue({ entries: [] }),
            setSessionPinMode
        } as unknown as ApiClient
        const session: Session = {
            id: 'session-pin',
            namespace: 'default',
            seq: 0,
            createdAt: 0,
            updatedAt: 0,
            active: false,
            activeAt: 0,
            metadata: { flavor: 'codex', path: '/repo', host: 'machine' },
            metadataVersion: 0,
            agentState: null,
            agentStateVersion: 0,
            thinking: false,
            thinkingAt: 0,
            model: null,
            modelReasoningEffort: null,
            effort: null,
            serviceTier: null,
            pinned: false,
            globalPinned: false
        }

        render(
            <QueryClientProvider client={new QueryClient()}>
                <ToastProvider>
                    <I18nProvider>
                        <SessionHeader session={session} onBack={vi.fn()} api={api} />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )

        fireEvent.click(screen.getByTitle('More actions'))
        fireEvent.click(screen.getByRole('menuitem', { name: 'Pin globally' }))

        await waitFor(() => expect(setSessionPinMode).toHaveBeenCalledWith('session-pin', 'global'))
    })

    it('shows an error toast when toggling the pin fails', async () => {
        const api = {
            getScratchlist: vi.fn().mockResolvedValue({ entries: [] }),
            setSessionPinMode: vi.fn().mockRejectedValue(new Error('Network unavailable'))
        } as unknown as ApiClient

        render(
            <QueryClientProvider client={new QueryClient()}>
                <ToastProvider>
                    <I18nProvider>
                        <SessionHeader session={baseSession({ pinned: false })} onBack={vi.fn()} api={api} />
                        <ToastMessages />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )

        fireEvent.click(screen.getByTitle('More actions'))
        fireEvent.click(screen.getByRole('menuitem', { name: 'Pin in project' }))

        expect(await screen.findByText('Could not update pin: Network unavailable')).toBeInTheDocument()
    })
})
