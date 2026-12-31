import { useCallback, useState } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ToolCallBlock } from '@/chat/types'
import type { ToolGroupBlock } from '@/chat/toolGroups'
import {
    HappyChatProvider,
    type OlderHistoryLoadResult
} from '@/components/AssistantChat/context'
import { getToolGroupTiming, ToolGroupCard } from '@/components/ToolCard/ToolGroupCard'
import { I18nProvider } from '@/lib/i18n-context'

function makeToolBlock(id: string, name: string, input: unknown = {}): ToolCallBlock {
    return {
        kind: 'tool-call',
        id,
        localId: null,
        createdAt: 1,
        invokedAt: null,
        tool: {
            id,
            name,
            state: 'completed',
            input,
            createdAt: 1,
            startedAt: 1,
            completedAt: 2,
            execStartedAt: null,
            execCompletedAt: null,
            description: null,
            result: { content: 'done' },
            permission: undefined,
        },
        children: [],
    }
}

function makeGroup(overrides: Partial<ToolGroupBlock> = {}): ToolGroupBlock {
    const tools = overrides.tools ?? [
        makeToolBlock('read-1', 'Read', { file_path: 'repo/src/a.ts' }),
        makeToolBlock('bash-1', 'Bash', { command: 'bun test' })
    ]
    return {
        kind: 'tool-group',
        id: 'tool-group:read-1',
        createdAt: 1,
        invokedAt: null,
        firstToolId: tools[0].id,
        lastToolId: tools[tools.length - 1].id,
        tools,
        defaultOpen: false,
        historyState: 'complete',
        needsOlderHistory: false,
        summary: {
            totalTools: tools.length,
            countsByKind: {
                read: 1,
                search: 0,
                command: 1,
                mutation: 0,
                web: 0,
                other: 0,
            },
            fileTargets: ['repo/src/a.ts'],
            commandTargets: ['bun test'],
            searchTargets: [],
            urlTargets: [],
            otherTargets: [],
            errorCount: 0,
            runningCount: 0,
            pendingCount: 0,
        },
        ...overrides,
    }
}

function renderCard(block: ToolGroupBlock, options?: {
    loadOlder?: () => Promise<OlderHistoryLoadResult>
    hasMore?: boolean
    isSyncingTail?: boolean
    isLoadingMore?: boolean
}) {
    const loadOlderMessagesPreservingScroll = options?.loadOlder
        ?? vi.fn(async () => 'terminal-stop' as const)
    return render(
        <I18nProvider>
            <HappyChatProvider value={{
                api: {} as never,
                sessionId: 'session-1',
                metadata: { path: 'repo', host: 'local' },
                terminalToolDisplayMode: 'detailed',
                showSessionSummaryInChat: false,
                disabled: false,
                onRefresh: vi.fn(),
                hasMoreMessages: options?.hasMore ?? false,
                isSyncingTail: options?.isSyncingTail ?? false,
                isLoadingMoreMessages: options?.isLoadingMore ?? false,
                loadOlderMessagesPreservingScroll,
            }}>
                <ToolGroupCard block={block} metadata={{ path: 'repo', host: 'local' }} />
            </HappyChatProvider>
        </I18nProvider>
    )
}

describe('ToolGroupCard', () => {
    afterEach(() => {
        cleanup()
    })

    it('renders a collapsed ZCode-style summary row', () => {
        renderCard(makeGroup())

        const toggle = screen.getByTestId('tool-group-card-header')
        expect(toggle).toHaveClass('zcode-work-row')
        expect(toggle).toHaveAttribute('aria-expanded', 'false')
        expect(toggle).toHaveAttribute('aria-label', 'Explored 1 item, Ran 1 command')
        expect(screen.getByText('Explored 1 item, Ran 1 command')).toBeInTheDocument()
        expect(screen.queryByText('src/a.ts')).not.toBeInTheDocument()
        expect(screen.queryByText('bun test')).not.toBeInTheDocument()
        // chevron starts hidden until hover/focus (ZCode summary row)
        expect(toggle.querySelector('svg[data-state="closed"]')).toHaveClass('opacity-0')
    })

    it('remembers an opened group and its expanded row across remounts', () => {
        const group = makeGroup()
        const first = renderCard(group)
        fireEvent.click(screen.getByTestId('tool-group-card-header'))
        const row = screen.getByTestId('tool-row-read-1')
        fireEvent.click(row)
        expect(screen.getByTestId('tool-inline-detail')).toBeInTheDocument()
        first.unmount()

        renderCard(group)
        expect(screen.getByTestId('tool-group-card-header')).toHaveAttribute('aria-expanded', 'true')
        expect(screen.getByTestId('tool-row-read-1')).toHaveAttribute('aria-expanded', 'true')
        expect(screen.getByTestId('tool-inline-detail')).toBeInTheDocument()
    })

    it('derives completed group wall-clock timing from the earliest start and latest finish', () => {
        const first = makeToolBlock('read-1', 'Read')
        first.tool.startedAt = 1_000
        first.tool.completedAt = 2_000
        const second = makeToolBlock('bash-1', 'Bash')
        second.tool.startedAt = 1_500
        second.tool.completedAt = 4_000

        expect(getToolGroupTiming([first, second], 10_000)).toEqual({
            startedAt: 1_000,
            completedAt: 4_000,
            durationMs: 3_000,
            running: false,
        })
    })

    it('sweeps the summary text and uses present-tense counts while the group runs', () => {
        const completed = makeToolBlock('read-1', 'Read')
        completed.tool.startedAt = 1_000
        completed.tool.completedAt = 1_500
        const running = makeToolBlock('bash-1', 'Bash')
        running.tool.state = 'running'
        running.tool.startedAt = 1_500
        running.tool.completedAt = null

        renderCard(makeGroup({
            tools: [completed, running],
            summary: {
                ...makeGroup().summary,
                runningCount: 1,
            },
        }))

        expect(screen.getByText('Explore 1 item, Run 1 command')).toHaveClass('animated-gradient-text')
    })

    it('uses past-tense summary after every tool finishes, without a header clock', () => {
        const startedAt = Date.now() - 4_000
        const first = makeToolBlock('read-1', 'Read')
        first.tool.startedAt = startedAt
        first.tool.completedAt = startedAt + 1_000
        const second = makeToolBlock('bash-1', 'Bash')
        second.tool.startedAt = startedAt + 1_000
        second.tool.completedAt = startedAt + 4_000

        renderCard(makeGroup({ tools: [first, second] }))

        expect(screen.getByText('Explored 1 item, Ran 1 command')).toBeInTheDocument()
        expect(screen.queryByText('4.0s')).not.toBeInTheDocument()
    })

    it('expands flat rows with a guide line and opens details inline per row', () => {
        const view = renderCard(makeGroup())
        const groupToggle = screen.getByTestId('tool-group-card-header')

        fireEvent.click(groupToggle)
        expect(groupToggle).toHaveAttribute('aria-expanded', 'true')
        expect(view.container.querySelector('svg[data-state="open"]')).toBeInTheDocument()
        expect(screen.getByText('src/a.ts')).toBeInTheDocument()
        expect(screen.getByText('bun test')).toBeInTheDocument()
        expect(view.container.querySelector('[data-testid="tool-group-collapse"]')).toHaveClass('zcode-collapse-panel')
        expect(view.container.querySelector('[data-testid="tool-group-collapse"] .zcode-work-list')).not.toBeNull()
        expect(screen.getByTestId('tool-row-read-1')).toHaveClass('zcode-work-row')

        // The opened group flows with the page: only an expanded tool row may own
        // a bounded scroll area.
        expect(view.container.querySelector('[data-berry-nested-scroll="true"]')).toBeNull()
        const row = screen.getByTestId('tool-row-read-1')
        expect(row).toHaveTextContent('Read')
        expect(row).toHaveTextContent('src/a.ts')
        expect(screen.queryByTestId('tool-inline-detail')).not.toBeInTheDocument()
        fireEvent.click(row)
        expect(row).toHaveAttribute('aria-expanded', 'true')
        const detail = screen.getByTestId('tool-inline-detail')
        const scrollArea = detail.querySelector('[data-berry-nested-scroll="true"]')
        expect(scrollArea).not.toBeNull()
        expect(scrollArea).toHaveClass('berry-inner-scroll', 'overflow-y-auto')
        expect(within(detail).getAllByText('Input').length).toBeGreaterThan(0)
        expect(within(detail).getAllByText('Result').length).toBeGreaterThan(0)
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument()

        fireEvent.click(row)
        expect(screen.queryByTestId('tool-inline-detail')).not.toBeInTheDocument()
    })

    it('shows a ZCode command preview with three-line truncation and expand command control', () => {
        const command = Array.from({ length: 8 }, (_, index) => `line-${index + 1}`).join('\n')
        const group = makeGroup({
            tools: [
                makeToolBlock('bash-1', 'Bash', { command }),
                makeToolBlock('bash-2', 'Bash', { command: 'echo ok' }),
            ],
            summary: {
                ...makeGroup().summary,
                countsByKind: { read: 0, search: 0, command: 2, mutation: 0, web: 0, other: 0 },
            },
        })
        renderCard(group)
        fireEvent.click(screen.getByTestId('tool-group-card-header'))
        const row = screen.getByTestId('tool-row-bash-1')
        const scrollHeightSpy = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(200)
        const clientHeightSpy = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(60)
        fireEvent.click(row)
        const preview = screen.getByTestId('zcode-command-preview')
        expect(preview).toHaveTextContent('$')
        expect(preview).toHaveTextContent('line-1')
        const expand = screen.getByRole('button', { name: /Show full command/i })
        fireEvent.click(expand)
        expect(preview.className).not.toContain('max-h-[3lh]')
        expect(preview.className).not.toContain('overflow-y-auto')
        scrollHeightSpy.mockRestore()
        clientHeightSpy.mockRestore()
    })

    it('shows structured Codex exploration actions by default without a generic action count', () => {
        const tools = [
            makeToolBlock('codex-read', 'CodexBash', {
                command: 'cat package.json',
                command_actions: [{
                    type: 'read',
                    command: 'cat package.json',
                    name: 'package.json',
                    path: '/repo/package.json'
                }]
            }),
            makeToolBlock('codex-search', 'CodexBash', {
                command: 'rg nativeTitle web/src',
                command_actions: [{
                    type: 'search',
                    command: 'rg nativeTitle web/src',
                    query: 'nativeTitle',
                    path: 'web/src'
                }]
            })
        ]
        renderCard(makeGroup({
            tools,
            defaultOpen: true,
            presentationMode: 'codex-exploration',
            summary: {
                totalTools: 2,
                countsByKind: { read: 0, search: 0, command: 2, mutation: 0, web: 0, other: 0 },
                fileTargets: [],
                commandTargets: ['cat package.json', 'rg nativeTitle web/src'],
                searchTargets: [],
                urlTargets: [],
                otherTargets: [],
                errorCount: 0,
                runningCount: 0,
                pendingCount: 0,
            }
        }))

        expect(within(document.body).getByRole('button', { name: /^explored\b/i })).toHaveAttribute('aria-expanded', 'true')
        expect(screen.getByText('Read')).toBeInTheDocument()
        expect(screen.getByText('package.json')).toBeInTheDocument()
        expect(screen.getByText('Search')).toBeInTheDocument()
        expect(screen.getByText('nativeTitle in web/src')).toBeInTheDocument()
        expect(screen.queryByText('2 actions')).not.toBeInTheDocument()
    })

    it('summarizes all-generic tool groups without duplicate counters', () => {
        const tools = Array.from({ length: 25 }, (_, index) => makeToolBlock(`tool-${index + 1}`, 'Tool', { name: `Tool ${index + 1}` }))
        renderCard(makeGroup({
            tools,
            summary: {
                totalTools: tools.length,
                countsByKind: {
                    read: 0,
                    search: 0,
                    command: 0,
                    mutation: 0,
                    web: 0,
                    other: tools.length,
                },
                fileTargets: [],
                commandTargets: [],
                searchTargets: [],
                urlTargets: [],
                otherTargets: tools.map((tool) => tool.tool.name),
                errorCount: 0,
                runningCount: 0,
                pendingCount: 0,
            },
        }))

        const toggle = screen.getByTestId('tool-group-card-header')
        expect(toggle).toHaveAttribute('aria-label', 'Tool 25')
        expect(screen.getByText('Tool 25')).toBeInTheDocument()
        fireEvent.click(toggle)
        expect(screen.getByTestId('tool-row-tool-1')).toHaveTextContent('Completed')
        expect(screen.getByText('Tool 1')).toBeInTheDocument()
    })

    it('auto-loads older history after expand when the group is incomplete', async () => {
        const loadOlder = vi.fn(async () => 'terminal-stop' as const)
        renderCard(makeGroup({
            id: 'tool-group:bash-1',
            historyState: 'needs-older-history',
            needsOlderHistory: true,
        }), { loadOlder, hasMore: true })
        const groupToggle = screen.getByTestId('tool-group-card-header')
        fireEvent.click(groupToggle)
        await waitFor(() => expect(loadOlder).toHaveBeenCalledTimes(1))
        await waitFor(() => expect(screen.getByText('Earlier tool activity is unavailable.')).toBeInTheDocument())
    })

    it('waits for tail synchronization after a transient stop, then retries', async () => {
        const loadOlder = vi.fn()
        let releaseTailSync: (() => void) | null = null

        function Harness() {
            const [isSyncingTail, setIsSyncingTail] = useState(false)
            releaseTailSync = () => setIsSyncingTail(false)

            const loadOlderMessagesPreservingScroll = useCallback(async () => {
                loadOlder()
                if (loadOlder.mock.calls.length === 1) {
                    setIsSyncingTail(true)
                    return 'transient-stop' as const
                }
                return 'terminal-stop' as const
            }, [])

            return (
                <I18nProvider>
                    <HappyChatProvider value={{
                        api: {} as never,
                        sessionId: 'session-1',
                        metadata: { path: 'repo', host: 'local' },
                        terminalToolDisplayMode: 'detailed',
                        showSessionSummaryInChat: false,
                        disabled: false,
                        onRefresh: vi.fn(),
                        hasMoreMessages: true,
                        isSyncingTail,
                        isLoadingMoreMessages: false,
                        loadOlderMessagesPreservingScroll,
                    }}>
                        <ToolGroupCard
                            block={makeGroup({
                                id: 'tool-group:bash-1',
                                historyState: 'needs-older-history',
                                needsOlderHistory: true,
                            })}
                            metadata={{ path: 'repo', host: 'local' }}
                        />
                    </HappyChatProvider>
                </I18nProvider>
            )
        }

        render(<Harness />)
        fireEvent.click(screen.getByTestId('tool-group-card-header'))

        await waitFor(() => {
            expect(loadOlder).toHaveBeenCalledTimes(1)
        })
        expect(screen.queryByText('Earlier tool activity is unavailable.')).not.toBeInTheDocument()

        await act(async () => {
            releaseTailSync?.()
        })

        await waitFor(() => {
            expect(loadOlder).toHaveBeenCalledTimes(2)
        })
        await waitFor(() => {
            expect(screen.getByText('Earlier tool activity is unavailable.')).toBeInTheDocument()
        })
    })

    it('continues hydrating incomplete history across multiple page loads', async () => {
        let loadCount = 0

        function Harness() {
            const [isLoadingMore, setIsLoadingMore] = useState(false)
            const [hasMore, setHasMore] = useState(true)
            const loadOlderMessagesPreservingScroll = useCallback(() => {
                const shouldContinue = loadCount === 0
                loadCount += 1
                setIsLoadingMore(true)
                return new Promise<OlderHistoryLoadResult>((resolve) => {
                    setTimeout(() => {
                        setIsLoadingMore(false)
                        if (!shouldContinue) {
                            setHasMore(false)
                        }
                        resolve(shouldContinue ? 'loaded' : 'terminal-stop')
                    }, 0)
                })
            }, [])

            return (
                <I18nProvider>
                    <HappyChatProvider value={{
                        api: {} as never,
                        sessionId: 'session-1',
                        metadata: { path: 'repo', host: 'local' },
                        terminalToolDisplayMode: 'detailed',
                        showSessionSummaryInChat: false,
                        disabled: false,
                        onRefresh: vi.fn(),
                        hasMoreMessages: hasMore,
                        isSyncingTail: false,
                        isLoadingMoreMessages: isLoadingMore,
                        loadOlderMessagesPreservingScroll,
                    }}>
                        <ToolGroupCard
                            block={makeGroup({
                                id: 'tool-group:bash-1',
                                historyState: 'needs-older-history',
                                needsOlderHistory: true,
                            })}
                            metadata={{ path: 'repo', host: 'local' }}
                        />
                    </HappyChatProvider>
                </I18nProvider>
            )
        }

        render(<Harness />)
        fireEvent.click(screen.getByTestId('tool-group-card-header'))
        await waitFor(() => expect(loadCount).toBe(2))
        await waitFor(() => expect(screen.getByText('Earlier tool activity is unavailable.')).toBeInTheDocument())
    })

    it('waits for an in-flight thread pagination to finish before retrying hydration', async () => {
        const loadOlder = vi.fn(async () => 'terminal-stop' as const)
        let releaseThreadLoad: (() => void) | null = null

        function Harness() {
            const [hasMore, setHasMore] = useState(true)
            const [isLoadingMore, setIsLoadingMore] = useState(true)

            releaseThreadLoad = () => setIsLoadingMore(false)

            const loadOlderMessagesPreservingScroll = useCallback(async () => {
                loadOlder()
                setHasMore(false)
                return 'terminal-stop' as const
            }, [])

            return (
                <I18nProvider>
                    <HappyChatProvider value={{
                        api: {} as never,
                        sessionId: 'session-1',
                        metadata: { path: 'repo', host: 'local' },
                        terminalToolDisplayMode: 'detailed',
                        showSessionSummaryInChat: false,
                        disabled: false,
                        onRefresh: vi.fn(),
                        hasMoreMessages: hasMore,
                        isSyncingTail: false,
                        isLoadingMoreMessages: isLoadingMore,
                        loadOlderMessagesPreservingScroll,
                    }}>
                        <ToolGroupCard
                            block={makeGroup({
                                id: 'tool-group:bash-1',
                                historyState: 'needs-older-history',
                                needsOlderHistory: true,
                            })}
                            metadata={{ path: 'repo', host: 'local' }}
                        />
                    </HappyChatProvider>
                </I18nProvider>
            )
        }

        render(<Harness />)
        fireEvent.click(screen.getByTestId('tool-group-card-header'))
        expect(loadOlder).not.toHaveBeenCalled()
        expect(screen.queryByText('Earlier tool activity is unavailable.')).not.toBeInTheDocument()
        await act(async () => {
            releaseThreadLoad?.()
        })
        await waitFor(() => expect(loadOlder).toHaveBeenCalledTimes(1))
        await waitFor(() => expect(screen.getByText('Earlier tool activity is unavailable.')).toBeInTheDocument())
    })
})
