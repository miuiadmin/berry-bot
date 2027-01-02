import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { AssistantRuntimeProvider, ThreadPrimitive } from '@assistant-ui/react'
import type { Session } from '@/types/api'
import { I18nProvider } from '@/lib/i18n-context'
import { useHappyRuntime } from '@/lib/assistant-runtime'
import { HappyAssistantMessage } from './AssistantMessage'
import { HappyUserMessage } from './UserMessage'
import { HappySystemMessage } from './SystemMessage'
import { HappyChatProvider } from '@/components/AssistantChat/context'

afterEach(() => cleanup())

function Harness(props: { blocks: unknown[]; activeTargetMessageId?: string | null; thinking?: boolean; activeTurnStartedAt?: number | null }) {
    const session = { id: 'parts-window', active: true, thinking: props.thinking === true, activeTurnStartedAt: props.activeTurnStartedAt ?? null } as Session
    const runtime = useHappyRuntime({
        session,
        blocks: props.blocks as never,
        messagesVersion: 1,
        historyVersion: 0,
        isSending: false,
        isRunning: props.thinking === true,
        onSendMessage: vi.fn(),
        onAbort: vi.fn(async () => {}),
    })
    return (
        <I18nProvider>
            <AssistantRuntimeProvider runtime={runtime}>
                <HappyChatProvider value={{
                    api: {} as never,
                    sessionId: 'parts-window',
                    metadata: null,
                    terminalToolDisplayMode: 'compact',
                    showSessionSummaryInChat: false,
                    disabled: false,
                    activeTargetMessageId: props.activeTargetMessageId ?? null,
                    onRefresh: () => {},
                    hasMoreMessages: false,
                    isSyncingTail: false,
                    isLoadingMoreMessages: false,
                    loadOlderMessagesPreservingScroll: async () => 'terminal-stop',
                }}>
                    <ThreadPrimitive.Root>
                        <ThreadPrimitive.Messages components={{
                            AssistantMessage: HappyAssistantMessage,
                            UserMessage: HappyUserMessage,
                            SystemMessage: HappySystemMessage,
                        }} />
                    </ThreadPrimitive.Root>
                </HappyChatProvider>
            </AssistantRuntimeProvider>
        </I18nProvider>
    )
}

function textBlocks(count: number) {
    return [
        { kind: 'user-text', id: 'u1', localId: null, createdAt: 1, invokedAt: 1, text: 'go' },
        ...Array.from({ length: count }, (_, index) => ({
            kind: 'agent-text',
            id: `a${index}`,
            localId: null,
            createdAt: 2 + index,
            invokedAt: 2,
            text: `part-${index}`,
        })),
    ]
}

describe('AssistantMessageContent part window', () => {
    it('renders every part of a long joined assistant card without hiding earlier items', () => {
        const total = 40
        render(<Harness blocks={textBlocks(total)} />)

        expect(screen.getByText('part-0')).toBeTruthy()
        expect(screen.getByText(`part-${total - 1}`)).toBeTruthy()
        expect(screen.queryByText(/earlier items/)).toBeNull()
        expect(document.querySelector('[data-berry-show-earlier-parts]')).toBeNull()
    })

    it('keeps every part mounted when the message holds the active search target', () => {
        render(<Harness blocks={textBlocks(28)} activeTargetMessageId="a0" />)
        expect(screen.getByText('part-0')).toBeTruthy()
        expect(screen.getByText('part-27')).toBeTruthy()
    })

    it('keeps every part mounted for a share snapshot event', () => {
        const { container } = render(<Harness blocks={textBlocks(28)} />)
        expect(screen.getByText('part-0')).toBeTruthy()
        const root = container.querySelector('[data-berry-message-role="assistant"]')
        expect(root).toBeTruthy()
        root!.dispatchEvent(new CustomEvent('berry-expand-all-parts', { bubbles: true }))
        expect(screen.getByText('part-0')).toBeTruthy()
        expect(screen.getByText('part-27')).toBeTruthy()
    })

    it('keeps the stock content path for a short message', () => {
        render(<Harness blocks={textBlocks(3)} />)
        expect(screen.getByText('part-0')).toBeTruthy()
        expect(screen.getByText('part-2')).toBeTruthy()
        expect(screen.queryByRole('button', { name: /earlier items/ })).toBeNull()
    })

    it('remembers a user-opened work panel and a collapsed summary group across remounts', () => {
        const blocks = [
            { kind: 'user-text', id: 'u1', localId: null, createdAt: 1_000, invokedAt: 1_000, text: 'go' },
            {
                kind: 'tool-call', id: 'edit-1', localId: 'L1', createdAt: 1_100, invokedAt: 1_000,
                tool: {
                    id: 'edit-1', name: 'Edit', state: 'completed',
                    input: { file_path: 'src/a.ts', old_string: 'a', new_string: 'b' },
                    createdAt: 1_100, startedAt: 1_100, completedAt: 1_200,
                    execStartedAt: null, execCompletedAt: null, description: null, result: 'ok',
                },
                children: [],
            },
            {
                kind: 'tool-call', id: 'read-1', localId: 'L1', createdAt: 1_220, invokedAt: 1_000,
                tool: {
                    id: 'read-1', name: 'Read', state: 'completed',
                    input: { file_path: 'src/a.ts' },
                    createdAt: 1_220, startedAt: 1_220, completedAt: 1_250,
                    execStartedAt: null, execCompletedAt: null, description: null, result: 'ok',
                },
                children: [],
            },
            { kind: 'agent-text', id: 'a1', localId: 'L1', createdAt: 1_300, invokedAt: 1_000, text: 'done' },
        ]
        const first = render(<Harness blocks={blocks as never} />)
        fireEvent.click(screen.getByTestId('turn-work-header'))
        expect(screen.getByTestId('turn-work-header')).toHaveAttribute('aria-expanded', 'true')
        expect(screen.getByTestId('work-summary-toggle')).toHaveClass('zcode-work-row')
        expect(screen.getByTestId('work-summary-collapse').querySelector('.zcode-work-rows')).toHaveClass('zcode-work-list')
        fireEvent.click(screen.getByTestId('work-summary-toggle'))
        expect(screen.getByTestId('work-summary-toggle')).toHaveAttribute('aria-expanded', 'false')
        first.unmount()

        render(<Harness blocks={blocks as never} />)
        expect(screen.getByTestId('turn-work-header')).toHaveAttribute('aria-expanded', 'true')
        expect(screen.getByTestId('work-summary-toggle')).toHaveAttribute('aria-expanded', 'false')
    })

    it('shows a ZCode-style turn work header with duration and collapses work before the final answer', () => {
        render(<Harness blocks={[
            { kind: 'user-text', id: 'u1', localId: null, createdAt: 1_000, invokedAt: 1_000, text: 'go' },
            { kind: 'agent-reasoning', id: 'r1', localId: null, createdAt: 1_000, invokedAt: 1_000, text: 'hidden thinking' },
            { kind: 'agent-text', id: 'a1', localId: null, createdAt: 4_000, invokedAt: 1_000, text: 'final answer' },
        ] as never} />)
        const header = screen.getByTestId('turn-work-header')
        expect(header).toHaveClass('zcode-work-row')
        expect(header).toHaveAttribute('aria-expanded', 'false')
        expect(header).toHaveTextContent('Worked for 3s')
        expect(screen.getByText('final answer')).toBeTruthy()
        expect(screen.queryByText('hidden thinking')).toBeNull()
        fireEvent.click(header)
        expect(header).toHaveAttribute('aria-expanded', 'true')
        expect(screen.getByText('hidden thinking')).toBeTruthy()
    })

    it('keeps a single turn clock while folding continuation thinking and tool rows after a system event', () => {
        const makeBash = (id: string, createdAt: number, command: string) => ({
            kind: 'tool-call',
            id,
            localId: 'L1',
            createdAt,
            invokedAt: 1_000,
            tool: {
                id,
                name: 'Bash',
                state: 'completed',
                input: { command },
                createdAt,
                startedAt: createdAt,
                completedAt: createdAt + 50,
                execStartedAt: null,
                execCompletedAt: null,
                description: null,
                result: 'ok',
            },
            children: [],
        })
        const blocks = [
            { kind: 'user-text', id: 'u1', localId: null, createdAt: 1_000, invokedAt: 1_000, text: 'go' },
            { kind: 'agent-reasoning', id: 'r1', localId: 'L1', createdAt: 1_100, invokedAt: 1_000, text: 'first thought' },
            makeBash('b1', 1_200, 'git status'),
            { kind: 'agent-event', id: 'ev1', localId: null, createdAt: 1_300, invokedAt: 1_000, event: { type: 'error', message: 'unknown' } },
            { kind: 'agent-reasoning', id: 'r2', localId: 'L1', createdAt: 1_400, invokedAt: 1_000, text: 'after event thought' },
            makeBash('b2', 1_500, 'ls -la'),
            { kind: 'agent-reasoning', id: 'r3', localId: 'L1', createdAt: 1_600, invokedAt: 1_000, text: 'second after event thought' },
            makeBash('b3', 1_700, 'pwd'),
        ]

        // While the turn is running (no final answer yet): only ONE turn clock
        // header renders; each contiguous reasoning+tools run (one in the first
        // run, one in the continuation after the system event) folds into ONE
        // summary group whose body holds both the thinking rows and tool rows.
        const view = render(<Harness thinking activeTurnStartedAt={1_000} blocks={blocks as never} />)
        expect(screen.getAllByTestId('turn-work-header')).toHaveLength(1)
        expect(screen.getByTestId('turn-work-continuation')).toBeTruthy()
        const toggles = screen.getAllByTestId('work-summary-toggle')
        expect(toggles).toHaveLength(2)
        expect(toggles[1]).toHaveAttribute('aria-expanded', 'true')
        for (const trigger of screen.getAllByTestId('reasoning-trigger')) {
            expect(trigger.closest('[data-testid="work-summary-group"]')).toBeTruthy()
        }
        expect(screen.getByTestId('turn-work-continuation').querySelector('[data-testid="reasoning-trigger"]')
            ?.closest('[data-testid="work-summary-group"]')).toBeTruthy()
        // Reader can collapse the continuation work group at any time.
        fireEvent.click(toggles[1]!)
        expect(toggles[1]).toHaveAttribute('aria-expanded', 'false')

        // Re-render a completed turn with a final reply: continuation group
        // auto-collapses once the final answer lands (keeping the answer visible).
        view.unmount()
        render(<Harness thinking={false} activeTurnStartedAt={null} blocks={[
            ...blocks.map((b, idx) => ({ ...b, id: `${b.id}-done-${idx}` })),
            { kind: 'agent-text', id: 'final-done', localId: 'L1', createdAt: 2_000, invokedAt: 1_000, text: 'all finished' },
        ] as never} />)
        expect(screen.getAllByTestId('turn-work-header')).toHaveLength(1)
        expect(screen.getByTestId('turn-work-continuation')).toBeTruthy()
        const doneContinuationToggle = screen.getByTestId('turn-work-continuation').querySelector('[data-testid="work-summary-toggle"]')
        expect(doneContinuationToggle).toHaveAttribute('aria-expanded', 'false')
        expect(screen.getByText('all finished')).toBeTruthy()
    })

    it('groups consecutive thinking and tool items into one ZCode summary group, leaving only a lone item direct', () => {
        const makeBash = (id: string, createdAt: number, command: string) => ({
            kind: 'tool-call',
            id,
            localId: 'L1',
            createdAt,
            invokedAt: 1_000,
            tool: {
                id,
                name: 'Bash',
                state: 'completed',
                input: { command },
                createdAt,
                startedAt: createdAt,
                completedAt: createdAt + 50,
                execStartedAt: null,
                execCompletedAt: null,
                description: null,
                result: 'ok',
            },
            children: [],
        })
        const makeReasoning = (id: string, createdAt: number, text: string) => ({
            kind: 'agent-reasoning',
            id,
            localId: null,
            createdAt,
            invokedAt: 1_000,
            text,
        })
        const blocks = [
            { kind: 'user-text', id: 'u1', localId: null, createdAt: 1_000, invokedAt: 1_000, text: 'go' },
            // A single thinking item bounded by text: rendered directly, no group.
            makeReasoning('r-alone', 1_100, 'alone thought'),
            { kind: 'agent-text', id: 'mid', localId: null, createdAt: 1_150, invokedAt: 1_000, text: 'Let me check.' },
            // Everything after the text is one contiguous run of thinking and
            // tools: it becomes ONE summary group, with all thinking rows inside
            // its guide-lined body alongside the tool rows.
            makeReasoning('r-single', 1_200, 'single-tool thought'),
            makeBash('b1', 1_250, 'ls'),
            makeReasoning('r-many', 1_300, 'many-tools thought'),
            makeBash('b2', 1_350, 'pwd'),
            makeBash('b3', 1_400, 'whoami'),
            makeReasoning('r-grouped', 1_500, 'grouped-tools thought'),
        ]
        render(<Harness thinking activeTurnStartedAt={1_000} blocks={blocks as never} />)
        const triggers = screen.getAllByTestId('reasoning-trigger')
        expect(triggers).toHaveLength(4)
        // The lone thought before the text stands alone in the work list.
        expect(triggers[0]!.closest('[data-testid="work-summary-group"]')).toBeNull()
        expect(triggers[0]!.closest('.aui-reasoning-group')?.parentElement?.className).toContain('zcode-work-list')
        // The other three are children of the single group, same form as tool rows.
        const groups = screen.getAllByTestId('work-summary-group')
        expect(groups).toHaveLength(1)
        for (const trigger of triggers.slice(1)) {
            expect(trigger.closest('[data-testid="work-summary-group"]')).toBe(groups[0])
        }
        expect(screen.getByTestId('work-summary-toggle')).toHaveTextContent('Ran 3 commands')
    })

    it('renders a lone tool item directly without a redundant summary header', () => {
        const blocks = [
            { kind: 'user-text', id: 'u1', localId: null, createdAt: 1_000, invokedAt: 1_000, text: 'go' },
            {
                kind: 'tool-call', id: 'solo', localId: 'L1', createdAt: 1_100, invokedAt: 1_000,
                tool: {
                    id: 'solo', name: 'Bash', state: 'completed', input: { command: 'pwd' },
                    createdAt: 1_100, startedAt: 1_100, completedAt: 1_150,
                    execStartedAt: null, execCompletedAt: null, description: null, result: 'ok',
                },
                children: [],
            },
        ]
        render(<Harness thinking activeTurnStartedAt={1_000} blocks={blocks as never} />)
        expect(screen.queryByTestId('work-summary-group')).toBeNull()
        expect(screen.getByTestId('tool-card-header-solo')).toBeTruthy()
    })

    it('wraps standalone interleaved tool rows even when the same run also contains a ToolGroupBlock', () => {
        const makeBash = (id: string, createdAt: number, command: string) => ({
            kind: 'tool-call',
            id,
            localId: 'L1',
            createdAt,
            invokedAt: 1_000,
            tool: {
                id,
                name: 'Bash',
                state: 'completed',
                input: { command },
                createdAt,
                startedAt: createdAt,
                completedAt: createdAt + 50,
                execStartedAt: null,
                execCompletedAt: null,
                description: null,
                result: 'ok',
            },
            children: [],
        })
        const groupTool = makeBash('g1', 1_100, 'echo hi')
        const blocks = [
            { kind: 'user-text', id: 'u1', localId: null, createdAt: 1_000, invokedAt: 1_000, text: 'go' },
            {
                kind: 'tool-group',
                id: 'tg-1',
                createdAt: 1_100,
                invokedAt: 1_000,
                firstToolId: 'g1',
                lastToolId: 'g1',
                tools: [groupTool],
                defaultOpen: false,
                historyState: 'complete',
                needsOlderHistory: false,
                summary: {
                    totalTools: 1,
                    countsByKind: { read: 0, search: 0, command: 1, mutation: 0, web: 0, other: 0 },
                    fileTargets: [],
                    commandTargets: ['echo hi'],
                    searchTargets: [],
                    urlTargets: [],
                    otherTargets: [],
                    errorCount: 0,
                    runningCount: 0,
                    pendingCount: 0,
                },
            },
            { kind: 'agent-reasoning', id: 'r-mixed', localId: 'L1', createdAt: 1_200, invokedAt: 1_000, text: 'thinking between tools' },
            makeBash('b-mixed', 1_300, 'git diff'),
        ]
        render(<Harness thinking activeTurnStartedAt={1_000} blocks={blocks as never} />)
        const group = screen.getByTestId('work-summary-group')
        expect(group.querySelectorAll('[data-testid="work-summary-group"]')).toHaveLength(0)
        // The grouped tool block and the interleaved standalone tool count together,
        // and their rows render flat inside the single outer guide (no nested card).
        expect(screen.getByTestId('work-summary-toggle')).toHaveTextContent('Ran 2 commands')
        expect(group.querySelector('[data-testid="reasoning-trigger"]')).toBeTruthy()
        expect(group.querySelector('[data-testid="tool-group-embedded"]')).toBeTruthy()
        expect(group.querySelector('[data-testid="tool-group-card"]')).toBeNull()
        expect(group.querySelector('[data-testid="zcode-tool-row-g1"]')).toBeTruthy()
        expect(group.querySelector('[data-testid="tool-card-header-b-mixed"]')).toBeTruthy()
    })
    it('keeps intermediate text and the tool/reasoning work after it inside the fold', () => {
        const makeBash = (id: string, createdAt: number, command: string) => ({
            kind: 'tool-call',
            id,
            localId: 'L1',
            createdAt,
            invokedAt: 1_000,
            tool: {
                id,
                name: 'Bash',
                state: 'completed',
                input: { command },
                createdAt,
                startedAt: createdAt,
                completedAt: createdAt + 50,
                execStartedAt: null,
                execCompletedAt: null,
                description: null,
                result: 'ok',
            },
            children: [],
        })
        const blocks = [
            { kind: 'user-text', id: 'u1', localId: null, createdAt: 1_000, invokedAt: 1_000, text: 'go' },
            { kind: 'agent-reasoning', id: 'r1', localId: null, createdAt: 1_000, invokedAt: 1_000, text: 'first thinking' },
            makeBash('b1', 1_100, "sed -n '1180,1400p' user/bins/files/main.rs"),
            { kind: 'agent-text', id: 'mid', localId: null, createdAt: 1_200, invokedAt: 1_000, text: 'Next I will read the files app entry-point section.' },
            { kind: 'agent-reasoning', id: 'r2', localId: null, createdAt: 1_300, invokedAt: 1_000, text: 'after text thinking' },
            makeBash('b2', 1_400, 'grep -n "^fn \\|^struct \\|^impl " user/bins/files/main.rs'),
        ]

        const view = render(<Harness thinking activeTurnStartedAt={1_000} blocks={blocks as never} />)
        const panel = screen.getByTestId('turn-work-collapse')
        expect(panel).toHaveTextContent('Next I will read the files app entry-point section.')
        expect(panel).toHaveTextContent("sed -n '1180,1400p'")
        expect(panel).toHaveTextContent('after text thinking')
        expect(panel).toHaveTextContent('grep -n')
        expect(screen.getAllByTestId('work-summary-group')).toHaveLength(2)

        view.rerender(<Harness thinking={false} activeTurnStartedAt={null} blocks={[
            ...blocks,
            { kind: 'agent-text', id: 'final', localId: null, createdAt: 1_600, invokedAt: 1_000, text: 'all finished' },
        ] as never} />)
        expect(screen.getByTestId('turn-work-header')).toHaveAttribute('aria-expanded', 'false')
        expect(screen.getByText('all finished')).toBeTruthy()
        expect(screen.getAllByTestId('work-summary-group')).toHaveLength(2)
    })
    it('opens a work-only turn (no final reply text) by default, like ZCode', () => {
        render(<Harness blocks={[
            { kind: 'user-text', id: 'u1', localId: null, createdAt: 1_000, invokedAt: 1_000, text: 'go' },
            { kind: 'agent-reasoning', id: 'r1', localId: null, createdAt: 1_100, invokedAt: 1_000, text: 'only work' },
        ] as never} />)
        const header = screen.getByTestId('turn-work-header')
        expect(header).toHaveAttribute('aria-expanded', 'true')
        expect(screen.getByText('only work')).toBeTruthy()
    })

    it('opens the turn work header while running and ticks its working duration', async () => {
        const base = Date.now() - 5_000
        const view = render(<Harness thinking={false} blocks={[
            { kind: 'user-text', id: 'u1', localId: null, createdAt: base, invokedAt: base, text: 'go' },
            { kind: 'agent-reasoning', id: 'r1', localId: null, createdAt: base, invokedAt: base, text: 'seed' },
        ] as never} />)
        view.rerender(<Harness thinking activeTurnStartedAt={base} blocks={[
            { kind: 'user-text', id: 'u1', localId: null, createdAt: base, invokedAt: base, text: 'go' },
            { kind: 'agent-reasoning', id: 'r1', localId: null, createdAt: base, invokedAt: base, text: 'live thinking' },
        ] as never} />)
        const header = await screen.findByTestId('turn-work-header')
        await waitFor(() => expect(header).toHaveAttribute('aria-expanded', 'true'))
        expect(header).toHaveTextContent(/Working for \d+s/)
        expect(screen.getAllByText('live thinking').length).toBeGreaterThan(0)
    })

    it('keeps a completed reply collapsed when the next turn starts without new output', async () => {
        const blocks = [
            { kind: 'user-text', id: 'u1', localId: null, createdAt: 1_000, invokedAt: 1_000, text: 'go' },
            { kind: 'agent-reasoning', id: 'r1', localId: null, createdAt: 1_100, invokedAt: 1_000, text: 'old thinking' },
            { kind: 'agent-text', id: 'a1', localId: null, createdAt: 1_900, invokedAt: 1_000, text: 'final answer' },
        ]
        const view = render(<Harness thinking={false} activeTurnStartedAt={null} blocks={blocks as never} />)
        expect(screen.getByTestId('turn-work-header')).toHaveAttribute('aria-expanded', 'false')

        // A new turn starts; the cached reply must not be treated as running.
        view.rerender(<Harness thinking activeTurnStartedAt={2_000} blocks={blocks as never} />)
        expect(screen.getByTestId('turn-work-header')).toHaveAttribute('aria-expanded', 'false')
        expect(screen.queryByText('old thinking')).toBeNull()

        // The active turn's own output arrives after it started: only its
        // message opens; the old reply stays collapsed.
        view.rerender(<Harness thinking activeTurnStartedAt={2_000} blocks={[
            ...blocks,
            { kind: 'user-text', id: 'u2', localId: null, createdAt: 2_000, invokedAt: 2_000, text: 'again' },
            { kind: 'agent-reasoning', id: 'r2', localId: null, createdAt: 2_100, invokedAt: 2_000, text: 'new thinking' },
        ] as never} />)
        const headers = screen.getAllByTestId('turn-work-header')
        expect(headers).toHaveLength(2)
        expect(headers[0]).toHaveAttribute('aria-expanded', 'false')
        await waitFor(() => expect(headers[1]).toHaveAttribute('aria-expanded', 'true'))
        expect(screen.queryByText('old thinking')).toBeNull()
        expect(screen.getAllByText('new thinking').length).toBeGreaterThan(0)
    })

})

describe('turn file change summary', () => {
    function editBlocks() {
        return [
            { kind: 'user-text', id: 'u1', localId: null, createdAt: 1, invokedAt: 1, text: 'go' },
            {
                kind: 'tool-call', id: 'edit-1', localId: 'L1', createdAt: 1_100, invokedAt: 1_000,
                tool: {
                    id: 'edit-1', name: 'Edit', state: 'completed',
                    input: { file_path: 'src/a.ts', old_string: 'a', new_string: 'b' },
                    createdAt: 1_100, startedAt: 1_100, completedAt: 1_200,
                    execStartedAt: null, execCompletedAt: null, description: null, result: 'ok',
                },
                children: [],
            },
            {
                kind: 'tool-call', id: 'read-1', localId: 'L1', createdAt: 1_220, invokedAt: 1_000,
                tool: {
                    id: 'read-1', name: 'Read', state: 'completed',
                    input: { file_path: 'src/a.ts' },
                    createdAt: 1_220, startedAt: 1_220, completedAt: 1_250,
                    execStartedAt: null, execCompletedAt: null, description: null, result: 'ok',
                },
                children: [],
            },
            { kind: 'agent-text', id: 'a1', localId: 'L1', createdAt: 1_300, invokedAt: 1_000, text: 'done' },
        ]
    }

    it('wraps standalone work rows in a collapsible ZCode summary group with stats', () => {
        render(<Harness blocks={editBlocks()} />)
        fireEvent.click(screen.getByTestId('turn-work-header'))
        const toggle = screen.getByTestId('work-summary-toggle')
        expect(toggle).toHaveTextContent('Changed 1 file')
        expect(toggle).toHaveAttribute('aria-expanded', 'true')
        expect(screen.getByTestId('work-summary-collapse')).toHaveAttribute('data-open', 'true')
        fireEvent.click(toggle)
        expect(toggle).toHaveAttribute('aria-expanded', 'false')
        expect(screen.getByTestId('work-summary-collapse')).not.toHaveAttribute('data-open')
    })

    it('shows the changed-files card at the end of a completed turn and hides it while running', () => {
        const view = render(<Harness blocks={editBlocks()} />)
        const card = screen.getByTestId('message-change-summary')
        expect(card).toHaveTextContent('1 file changed')
        expect(card).toHaveTextContent('+1')
        fireEvent.click(screen.getByTestId('message-change-summary-toggle'))
        expect(screen.getByTestId('message-change-file')).toHaveTextContent('a.ts')

        view.rerender(<Harness thinking activeTurnStartedAt={1_000} blocks={[
            ...editBlocks(),
            { kind: 'agent-text', id: 'a2', localId: 'L2', createdAt: 2_000, invokedAt: 1_000, text: 'still working' },
        ] as never} />)
        expect(screen.queryByTestId('message-change-summary')).toBeNull()
    })

    it('promotes tool-emitted delivered-file media outside the collapsed work panel when closing text follows', () => {
        const blocks = [
            { kind: 'agent-reasoning', id: 'r-send', localId: null, createdAt: 1_050, invokedAt: 1_000, text: 'Sending video via berry-bot send' },
            {
                kind: 'tool-call',
                id: 't-send',
                localId: null,
                createdAt: 1_100,
                invokedAt: 1_000,
                children: [],
                tool: {
                    name: 'Bash',
                    state: 'completed',
                    input: { command: 'berry-bot send demo.mp4' },
                    createdAt: 1_100,
                    startedAt: 1_100,
                    completedAt: 1_200,
                    description: null,
                    result: { status: 'ok' },
                },
            },
            {
                kind: 'delivered-file',
                id: 'file:file_mp4_demo:0',
                localId: null,
                createdAt: 1_150,
                invokedAt: 1_000,
                fileId: 'file_mp4_demo',
                fileName: 'berryos-desktop-demo.mp4',
                mimeType: 'video/mp4',
                size: 2_663_756,
                sha256: null,
                title: 'BerryOS 60fps 录屏',
                caption: null,
                expiresAt: Date.now() + 86_400_000,
                displayMode: 'inline',
            },
            { kind: 'agent-text', id: 'a-send', localId: 'L-send', createdAt: 1_300, invokedAt: 1_000, text: '已通过 berry send 发送 demo.mp4' },
        ]
        render(<Harness blocks={blocks as never} />)
        // Work fold is collapsed because closing reply exists.
        expect(screen.getByTestId('turn-work-header')).toHaveAttribute('aria-expanded', 'false')
        // Delivered video card MUST be rendered visibly outside the collapsed work panel!
        const card = screen.getByTestId('delivered-file-card-file_mp4_demo')
        expect(card).toBeInTheDocument()
        expect(card.closest('[data-testid="turn-work-collapse"]')).toBeNull()
        expect(screen.getByText('已通过 berry send 发送 demo.mp4')).toBeInTheDocument()
    })
})
