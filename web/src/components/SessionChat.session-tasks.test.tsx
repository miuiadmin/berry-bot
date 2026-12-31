import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ApiError } from '@/api/client'
import type { ApiClient } from '@/api/client'
import { SessionChat } from './SessionChat'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider } from '@/lib/toast-context'
import { clearMessageWindow, ingestIncomingMessages } from '@/lib/message-window-store'
import { resetWaitingPlacement } from '@/lib/pending-messages'
import type { DecryptedMessage, Session } from '@/types/api'

vi.mock('@tanstack/react-router', async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    useNavigate: () => async () => {}
}))
// The terminal itself needs a PTY; here only where it is drawn matters.
vi.mock('@/components/AgentTerminal/AgentTerminalView', () => ({
    AgentTerminalView: (props: { visible: boolean; className?: string }) => (
        <div data-testid="agent-terminal" data-visible={String(props.visible)} className={props.className} />
    )
}))

class ResizeObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
}
if (typeof globalThis.ResizeObserver === 'undefined') {
    ;(globalThis as Record<string, unknown>).ResizeObserver = ResizeObserverStub
}
if (typeof Element.prototype.scrollTo !== 'function') {
    Element.prototype.scrollTo = function scrollTo() {}
}

function makeSession(
    permissionMode: Session['permissionMode'] = 'default',
    metadata: Record<string, unknown> = {}
): Session {
    return {
        id: 'ses-1',
        active: true,
        thinking: false,
        activeTurnStartedAt: null,
        metadata: { flavor: 'claude', path: '/repo', host: 'machine', permissionMode, ...metadata },
        permissionMode
    } as unknown as Session
}

const rows: DecryptedMessage[] = [
    { id: 'u1', seq: 1, localId: 'u1-local', createdAt: 1000, invokedAt: 1000,
        content: { role: 'user', content: { type: 'text', text: 'first question' } } }
]

/** A message scheduled for an hour ahead: not sent yet, so it waits in the pending panel. */
function scheduledRow(): DecryptedMessage {
    return { id: 'u2', seq: 2, localId: 'u2-local', createdAt: 2_000, invokedAt: null, scheduledAt: Date.now() + 60 * 60_000, status: 'queued',
        content: { role: 'user', content: { type: 'text', text: 'the report' } } } as DecryptedMessage
}

/** The same conversation with an answer under a heading: enough for the conversation outline to have something to list. */
const answered: DecryptedMessage[] = [
    ...rows,
    {
        id: 'a1', seq: 2, createdAt: 2000, role: 'assistant',
        content: { role: 'assistant', content: { type: 'text', text: '## What was found\n\nthe answer' } },
    } as unknown as DecryptedMessage,
]

/** A message sent while the agent was working: it waits in the pending panel until the agent is free. */
function waitingRow(localId: string, text: string, seq: number): DecryptedMessage {
    return { id: `server-${localId}`, localId, seq, createdAt: Date.now() - 1_000 + seq, invokedAt: null, scheduledAt: null, status: 'queued',
        content: { role: 'user', content: { type: 'text', text } } } as DecryptedMessage
}

const repeatTask = {
    id: 'task-1', sessionId: 'ses-1', kind: 'repeat', state: 'active', items: [{ text: 'check progress' }],
    intervalMs: 10 * 60_000, maxRuns: null, runCount: 0, totalRuns: null, nextRunAt: Date.now() + 10 * 60_000, pending: false,
    startAt: 1, lastRunAt: null, lastError: null, createdAt: 1, updatedAt: 1
}

function shell(
    api: Record<string, unknown>,
    permissionMode: Session['permissionMode'] = 'default',
    metadata: Record<string, unknown> = {},
    extra: Record<string, unknown> = {}
) {
    api.fetchTranscriptionProviders = vi.fn(async () => [])
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    return (
        <QueryClientProvider client={queryClient}>
            <I18nProvider>
                <ToastProvider>
                    <SessionChat
                        api={api as unknown as ApiClient}
                        session={makeSession(permissionMode, metadata)}
                        messages={(extra.messages as DecryptedMessage[] | undefined) ?? rows}
                        messagesWarning={null}
                        hasMoreMessages={false}
                        isSyncingTail={false}
                        isCatchingUpFromCache={false}
                        cachedTailFirstFrame={false}
                        isLoadingMoreMessages={false}
                        isSending={false}
                        viewMode="tail"
                        messagesVersion={0}
                        historyVersion={0}
                        tailRevision={0}
                        onBack={() => {}}
                        onRefresh={() => {}}
                        onLoadMore={async () => 'terminal-stop' as never}
                        onCancelLoadMore={() => {}}
                        onSend={async () => false}
                        onViewModeChange={() => {}}
                        onJumpToTail={() => {}}
                        {...extra}
                    />
                </ToastProvider>
            </I18nProvider>
        </QueryClientProvider>
    )
}

describe('session tasks in the chat', () => {
    afterEach(() => {
        cleanup()
        vi.restoreAllMocks()
        clearMessageWindow('ses-1')
        resetWaitingPlacement()
    })

    it('keeps a message waiting for the agent out of the thread while the agent is working: it is behind the tab', async () => {
        // Sent while the agent was working: it cannot go anywhere until the turn ends, so it is not
        // drawn in the conversation — a long one standing there would cover the answer being written.
        const api = { listSessionTasks: vi.fn(async () => ({ tasks: [] })) }
        ingestIncomingMessages('ses-1', [waitingRow('w1', 'the follow-up, sent during the turn', 2)])
        render(shell(api, 'default', {}, { session: { ...makeSession(), thinking: true } as Session }))
        const tab = await screen.findByRole('button', { name: 'Pending: 1' })
        expect(document.querySelector('[data-berry-pending-row]')).toBeNull()
        expect(screen.queryByText('the follow-up, sent during the turn')).toBeNull()

        fireEvent.click(tab)
        const panel = await screen.findByRole('dialog', { name: 'Pending' })
        expect(within(panel).getByText('the follow-up, sent during the turn')).toBeTruthy()
        expect(within(panel).getByText('Queued · waiting for the agent')).toBeTruthy()
        expect(within(panel).queryByRole('button', { name: 'Check delivery' })).toBeNull()
        expect(within(panel).getByRole('button', { name: 'Cancel message' })).toBeTruthy()
    })

    it('shows the first waiting message in the thread once the agent is free, and keeps the rest behind the tab', async () => {
        const api = { listSessionTasks: vi.fn(async () => ({ tasks: [] })) }
        ingestIncomingMessages('ses-1', [waitingRow('w1', 'first in line', 2), waitingRow('w2', 'second in line', 3)])
        const view = render(shell(api, 'default', {}, { session: { ...makeSession(), thinking: true } as Session }))
        await screen.findByRole('button', { name: 'Pending: 2' })
        expect(document.querySelector('[data-berry-pending-row]')).toBeNull()
        // The agent is free: the first is on its way into the thread, the second still waits.
        view.rerender(shell(api, 'default', {}, { session: makeSession() }))
        await waitFor(() => expect(document.querySelectorAll('[data-berry-pending-row]')).toHaveLength(1))
        expect(document.querySelector('[data-berry-pending-row]')).toHaveTextContent('first in line')
        expect(screen.getByTestId('user-send-status').querySelector('svg')).toHaveClass('animate-spin')
        expect(screen.getByRole('button', { name: 'Pending: 1' })).toBeTruthy()
    })

    it('shows an overdue task in the thread with verification instead of a permanent spinner', async () => {
        const api = { listSessionTasks: vi.fn(async () => ({ tasks: [] })), getQueuedState: vi.fn() }
        ingestIncomingMessages('ses-1', [{
            ...waitingRow('berry-task:task-1:2', 'check progress', 2),
            createdAt: Date.now() - 210 * 60_000,
        }])
        render(shell(api))
        const status = await screen.findByTestId('user-send-status')
        expect(status.querySelector('.animate-spin')).toBeNull()
        const row = status.closest('[data-berry-pending-row]')!
        expect(row).toHaveTextContent('The server has the message. Agent pickup is not confirmed.')
        expect(row).toHaveTextContent('Do not resend.')
        expect(screen.getByRole('button', { name: 'Check delivery' })).toBeEnabled()
        expect(api.getQueuedState).not.toHaveBeenCalled()
    })

    it('keeps the conversation whole: what waits ahead is behind a tab on its right edge, not above the composer', async () => {
        const api = { listSessionTasks: vi.fn(async () => ({ tasks: [repeatTask] })) }
        ingestIncomingMessages('ses-1', [scheduledRow()])
        render(shell(api))
        // One scheduled send and one task, the task first to go out.
        const tab = await screen.findByRole('button', { name: /^Pending: 2, next in 10m/ })
        expect(tab.className.split(/\s+/)).toEqual(expect.arrayContaining(['absolute', 'right-0', 'top-1/2']))
        // Nothing of it takes room from the conversation.
        expect(screen.queryByText('Tasks')).toBeNull()
        expect(document.querySelector('[data-task-id]')).toBeNull()
        expect(document.querySelector('[data-testid="pending-panel-row"]')).toBeNull()
        expect(screen.queryByRole('dialog', { name: 'Pending' })).toBeNull()

        fireEvent.click(tab)
        const panel = await screen.findByRole('dialog', { name: 'Pending' })
        expect(within(panel).getByText('the report')).toBeTruthy()
        expect(within(panel).getByText('check progress')).toBeTruthy()
        // A panel open over the conversation takes the composer's place on a phone, as the outline does.
        const composerBlock = () => screen.getByTestId('composer-shell').closest('[data-floating-composer]') as HTMLElement
        expect(composerBlock().className).toContain('max-sm:hidden')

        fireEvent.keyDown(panel, { key: 'Escape' })
        await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Pending' })).toBeNull())
        expect(composerBlock().className).not.toContain('max-sm:hidden')
        expect(screen.getByRole('button', { name: /^Pending: 2/ })).toBeTruthy()
    })

    it('is never open at the same time as the outline, by its switch or by a link', async () => {
        const api = { listSessionTasks: vi.fn(async () => ({ tasks: [] })) }
        ingestIncomingMessages('ses-1', [scheduledRow()])
        const view = render(shell(api, 'default', {}, { messages: answered }))
        const tab = await screen.findByRole('button', { name: /^Pending: 1/ })
        /**
         * The outline's switch now lives in the session menu (it left the header's icon row so the title keeps its
         * room): open the menu, press the row, and read back whether it says the outline is open.
         */
        const outlineToggle = async () => {
            fireEvent.click(screen.getByRole('button', { name: 'More actions' }))
            const item = await screen.findByRole('menuitemcheckbox', { name: /^(Conversation outline|Close outline)$/ })
            const name = item.textContent ?? ''
            fireEvent.click(item)
            return name
        }

        // The outline is closed; pressing its row opens it, and opening the panel closes it again.
        expect(await outlineToggle()).toContain('Conversation outline')
        fireEvent.click(tab)
        await screen.findByRole('dialog', { name: 'Pending' })
        expect(await outlineToggle()).toContain('Conversation outline')

        // And the other way round: opening the outline drops the panel.
        expect(await outlineToggle()).toContain('Close outline')
        await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Pending' })).toBeNull())

        // Or by a link that opens the outline: the session list's, for the session that is already open.
        fireEvent.click(screen.getByTestId('pending-panel-tab'))
        await screen.findByRole('dialog', { name: 'Pending' })
        view.rerender(shell(api, 'default', {}, { messages: answered, initialOutlineOpen: true, onInitialOutlineConsumed: () => {} }))
        await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Pending' })).toBeNull())
        // The link opened it: the row now offers to close it.
        expect(await outlineToggle()).toContain('Close outline')
    })

    it('keeps the tab when the terminal replaces the thread, and opens the panel over it', async () => {
        const api = { listSessionTasks: vi.fn(async () => ({ tasks: [] })) }
        ingestIncomingMessages('ses-1', [scheduledRow()])
        render(shell(api, 'default', { startingMode: 'pty' }))
        const tab = await screen.findByRole('button', { name: /^Pending: 1/ })
        expect(screen.queryByTestId('agent-terminal')).toBeNull()

        // The overflow menu's terminal switch swaps the thread for the terminal, in place (the composer's own
        // plus menu opens the terminal page instead).
        fireEvent.click(screen.getByTitle('More actions'))
        const headerToggle = screen.getByRole('menuitemcheckbox', { name: 'Terminal' })
        fireEvent.click(headerToggle)
        await screen.findByTestId('agent-terminal')
        expect(screen.getByTestId('agent-terminal')).toHaveAttribute('data-visible', 'true')
        // The thread made way.
        const viewport = document.querySelector('[data-berry-thread-viewport]')!
        expect(viewport).toBeTruthy()
        expect(viewport.closest('.hidden')).not.toBeNull()
        // The tab was not hidden with it: it is drawn beside the terminal, as beside the thread.
        const tabStill = screen.getByTestId('pending-panel-tab')
        expect(tabStill.closest('.hidden')).toBeNull()
        expect(tabStill).toBe(tab)
        fireEvent.click(tabStill)
        expect(await screen.findByRole('dialog', { name: 'Pending' })).toBeTruthy()
    })

    it('closes the panel when a scheduled message is taken back to the composer, though a task is still in it', async () => {
        const api = {
            listSessionTasks: vi.fn(async () => ({ tasks: [repeatTask] })),
            cancelMessage: vi.fn(async () => ({ status: 'cancelled', localId: 'u2-local' })),
        }
        ingestIncomingMessages('ses-1', [scheduledRow()])
        render(shell(api))
        fireEvent.click(await screen.findByRole('button', { name: /^Pending: 2/ }))
        const panel = await screen.findByRole('dialog', { name: 'Pending' })
        fireEvent.click(within(panel).getByRole('button', { name: 'Edit message' }))
        await waitFor(() => expect(api.cancelMessage).toHaveBeenCalledWith('ses-1', 'u2', {}))
        // The text is in the composer now: the user is done with the panel, which closes on its own.
        // The task it still holds stays behind the tab.
        await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Pending' })).toBeNull())
        expect(screen.getByRole('button', { name: /^Pending: 1/ })).toBeTruthy()
    })

    it('offers Repeat and Queue in the clock panel on a hub with the task routes', async () => {
        const api = { listSessionTasks: vi.fn(async () => ({ tasks: [] })) }
        render(shell(api))
        fireEvent.click(screen.getByTestId('composer-add-button'))
        const clock = await screen.findByTestId('composer-add-schedule')
        expect(clock).toHaveTextContent('Schedule and tasks')
        await waitFor(() => expect(api.listSessionTasks).toHaveBeenCalled())

        fireEvent.click(clock)
        expect(await screen.findByRole('dialog', { name: 'Schedule send' })).toBeTruthy()
        expect(screen.getByRole('button', { name: 'Repeat' })).toBeTruthy()
        expect(screen.getByRole('button', { name: 'Queue' })).toBeTruthy()
    })

    it('offers History in the clock panel, where the runs of finished or deleted tasks live, and asks for them only once it is opened', async () => {
        // The bar is gone with the last task; what the tasks did stays reachable from the clock button alone.
        const api = {
            listSessionTasks: vi.fn(async () => ({ tasks: [] })),
            listSessionTaskRuns: vi.fn(async () => ({
                runs: [{ id: 'r1', sessionId: 'ses-1', taskId: 't1', taskKind: 'repeat', runNumber: 1, outcome: 'sent', scheduledFor: 1000, recordedAt: 1000, takenAt: 2000, detail: null, preview: 'check progress' }]
            }))
        }
        render(shell(api))
        fireEvent.click(screen.getByTestId('composer-add-button'))
        const clock = await screen.findByTestId('composer-add-schedule')
        expect(clock).toHaveTextContent('Schedule and tasks')
        await waitFor(() => expect(api.listSessionTasks).toHaveBeenCalled())
        expect(screen.queryByText('Tasks')).toBeNull()

        fireEvent.click(clock)
        const toggle = await screen.findByRole('button', { name: 'History' })
        expect(api.listSessionTaskRuns).not.toHaveBeenCalled()
        expect(screen.queryByRole('button', { name: 'History' })).toHaveAttribute('aria-pressed', 'false')

        fireEvent.click(toggle)
        const history = await screen.findByRole('list', { name: 'History' })
        expect(api.listSessionTaskRuns).toHaveBeenCalledWith('ses-1', 50, { signal: expect.any(AbortSignal) })
        expect(history.textContent).toContain('check progress')
        expect(history.textContent).toContain('Taken by the agent')
        expect(screen.queryByText('Tasks')).toBeNull()
    })

    it('keeps the clock panel to scheduled send on a hub without the task routes', async () => {
        const api = {
            listSessionTasks: vi.fn(async () => { throw new ApiError('HTTP 404 Not Found: {"error":"Not Found"}', 404) }),
            createSessionTask: vi.fn(),
        }
        render(shell(api))
        await waitFor(() => expect(api.listSessionTasks).toHaveBeenCalled())
        // Once the hub has answered, the button goes back to naming scheduled send alone.
        fireEvent.click(screen.getByTestId('composer-add-button'))
        const clock = await screen.findByTestId('composer-add-schedule')
        expect(clock).toHaveTextContent('Schedule send')

        fireEvent.click(clock)
        expect(await screen.findByRole('dialog', { name: 'Schedule send' })).toBeTruthy()
        expect(screen.getByRole('button', { name: /relative/i })).toBeTruthy()
        expect(screen.queryByRole('button', { name: 'Repeat' })).toBeNull()
        expect(screen.queryByRole('button', { name: 'Queue' })).toBeNull()
        // No task bar, and no error text leaked into the chat.
        expect(screen.queryByText('Tasks')).toBeNull()
        expect(screen.queryByRole('alert')).toBeNull()
    })

    it('says in the Repeat and Queue forms that a task runs with the session\'s stored permission mode, when that mode does not ask first', async () => {
        const api = { listSessionTasks: vi.fn(async () => ({ tasks: [] })) }
        render(shell(api, 'bypassPermissions'))
        fireEvent.click(screen.getByTestId('composer-add-button'))
        fireEvent.click(await screen.findByTestId('composer-add-schedule'))
        const hint = "Runs with this session's permission mode (Yolo), which acts without asking first."
        fireEvent.click(await screen.findByRole('button', { name: 'Repeat' }))
        expect(await screen.findByText(hint)).toBeTruthy()
        fireEvent.click(screen.getByRole('button', { name: 'Queue' }))
        expect(await screen.findByText(hint)).toBeTruthy()
    })

    it('says nothing about permissions in the task forms of a session that asks before it acts', async () => {
        const api = { listSessionTasks: vi.fn(async () => ({ tasks: [] })) }
        render(shell(api, 'acceptEdits'))
        fireEvent.click(screen.getByTestId('composer-add-button'))
        fireEvent.click(await screen.findByTestId('composer-add-schedule'))
        fireEvent.click(await screen.findByRole('button', { name: 'Repeat' }))
        expect(await screen.findByRole('dialog', { name: 'Repeat' })).toBeTruthy()
        expect(screen.queryByText(/permission mode/)).toBeNull()
    })
})
