import { useState } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionTask } from '@berry/protocol'
import type { ApiClient } from '@/api/client'
import { ApiError } from '@/api/client'
import type { DecryptedMessage } from '@/types/api'
import { clearMessageWindow, ingestIncomingMessages } from '@/lib/message-window-store'
import { resetWaitingPlacement } from '@/lib/pending-messages'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider } from '@/lib/toast-context'
import { QueuedMessageActionsProvider } from './queuedMessageActions'
import { PendingPanelHost } from './PendingPanel'
import { THREAD_SIDE_PANEL_WITH_SCRIM_STRIP_CLASS } from './ThreadSidePanel'

const MINUTE = 60_000
const sid = 'pending-session'

const mocks = vi.hoisted(() => ({ setText: vi.fn() }))
vi.mock('@assistant-ui/react', () => ({
    useAui: () => ({ composer: () => ({ getState: () => ({ text: '' }), setText: mocks.setText }) }),
    useAuiState: () => '',
}))

function scheduled(text: string, inMs: number, localId: string): DecryptedMessage {
    return {
        id: `server-${localId}`, localId, seq: 1, createdAt: 1, invokedAt: null, scheduledAt: Date.now() + inMs, status: 'queued',
        content: { role: 'user', content: { type: 'text', text } },
    } as DecryptedMessage
}

function task(overrides: Partial<SessionTask> = {}): SessionTask {
    return {
        id: 'task-1', sessionId: sid, kind: 'repeat', state: 'active', items: [{ text: 'check progress' }],
        intervalMs: 10 * MINUTE, maxRuns: null, runCount: 0, totalRuns: null, nextRunAt: Date.now() + 10 * MINUTE, pending: false,
        startAt: 1, lastRunAt: null, lastError: null, createdAt: 1, updatedAt: 1, ...overrides,
    }
}

/**
 * The panel where the session puts it, with the two things around it that matter to it: the thread
 * it opens over, and the composer the user may go back to. Whether it is open is the session's to
 * keep, as in the chat.
 */
function Host(props: { api: ApiClient; queryClient: QueryClient; agentBusy?: boolean; initiallyOpen?: boolean; onOpenChange?: (open: boolean) => void }) {
    const [open, setOpen] = useState(props.initiallyOpen ?? false)
    const { queryClient } = props
    return (
        <QueryClientProvider client={queryClient}>
            <I18nProvider>
                <ToastProvider>
                    <QueuedMessageActionsProvider api={props.api} sessionId={sid} pendingSchedule={null} pendingScheduleRevision={0}>
                        <div className="relative flex flex-1 flex-col">
                            <div data-testid="thread">the conversation</div>
                            <PendingPanelHost
                                api={props.api}
                                sessionId={sid}
                                agentBusy={props.agentBusy ?? false}
                                open={open}
                                onOpenChange={(next) => {
                                    setOpen(next)
                                    props.onOpenChange?.(next)
                                }}
                            />
                        </div>
                        <div data-testid="composer-shell">
                            <input aria-label="Message" />
                        </div>
                    </QueuedMessageActionsProvider>
                </ToastProvider>
            </I18nProvider>
        </QueryClientProvider>
    )
}

/** A message sent while the agent was working: it waits in the panel until the agent is free. */
function waiting(text: string, localId: string, seq: number, overrides: Partial<DecryptedMessage> = {}): DecryptedMessage {
    return {
        id: `server-${localId}`, localId, seq, createdAt: Date.now() - 1_000 + seq, invokedAt: null, scheduledAt: null, status: 'queued',
        content: { role: 'user', content: { type: 'text', text } },
        ...overrides,
    } as DecryptedMessage
}

type Options = {
    waiting?: DecryptedMessage[]
    /** The agent is working: what waits for it is the panel's, not the thread's. */
    agentBusy?: boolean
    scheduled?: DecryptedMessage[]
    tasks?: SessionTask[]
    open?: boolean
    /** Rejects the task list with this error, every time. */
    listError?: ApiError
    /** What the hub answers a cancel with. */
    cancelAnswer?: 'cancelled' | 'busy'
}

async function mount(options: Options = {}) {
    const api = {
        listSessionTasks: vi.fn(async () => {
            if (options.listError) throw options.listError
            return { tasks: options.tasks ?? [] }
        }),
        cancelMessage: vi.fn(async (_sessionId: string, messageId: string) => (
            options.cancelAnswer === 'busy'
                ? { status: 'busy', localId: messageId.replace('server-', '') }
                : { status: 'cancelled', localId: messageId.replace('server-', '') }
        )),
        // The hub's answer to what it has of the messages asked about: nothing, until a test says otherwise.
        getQueuedState: vi.fn(async () => ({ queuedLocalIds: [], indeterminateLocalIds: [], invokedLocalMessages: [] })),
    } as unknown as ApiClient
    ingestIncomingMessages(sid, [...(options.waiting ?? []), ...(options.scheduled ?? [])])
    const onOpenChange = vi.fn()
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
    const view = render(<Host api={api} queryClient={queryClient} agentBusy={options.agentBusy} initiallyOpen={options.open} onOpenChange={onOpenChange} />)
    // The task list has been asked for, and answered, and the page has drawn what it says. (A 5xx is
    // retried for a few seconds first: there the test waits for what it expects.)
    await waitFor(() => expect(api.listSessionTasks).toHaveBeenCalled())
    if (!options.listError || options.listError.status === 404) {
        await waitFor(() => expect(queryClient.isFetching()).toBe(0))
        await act(async () => { await Promise.resolve() })
    }
    return { api, onOpenChange, queryClient, ...view }
}

const tab = () => screen.queryByTestId('pending-panel-tab')
const panel = () => screen.queryByRole('dialog', { name: 'Pending' })
const panelRows = () => [...document.querySelectorAll<HTMLElement>('[data-testid="pending-panel-row"]')]
async function open() {
    fireEvent.click(tab()!)
    return await screen.findByRole('dialog', { name: 'Pending' })
}

beforeEach(() => {
    mocks.setText.mockReset()
    clearMessageWindow(sid)
    // Which rows the thread has shown is remembered per session for as long as the page lives: each
    // case starts from nothing shown, or a row of the case before, with the same local id, would claim the thread.
    resetWaitingPlacement()
})
afterEach(() => {
    cleanup()
    clearMessageWindow(sid)
})

describe('the messages waiting for the agent', () => {
    const rowTexts = () => panelRows().map((row) => row.textContent ?? '')

    it('while the agent is working, they are the panel\'s: the tab counts them', async () => {
        await mount({ waiting: [waiting('typed during the turn', 'l-a', 3), waiting('typed behind it', 'l-b', 4)], agentBusy: true })
        expect(tab()).toHaveAttribute('aria-label', 'Pending: 2')
        expect(panel()).toBeNull()
    })

    it('lists them under their heading, in the order the agent takes them, each saying where it stands in the line', async () => {
        await mount({
            waiting: [waiting('typed behind it', 'l-b', 4), waiting('typed during the turn', 'l-a', 3)],
            agentBusy: true,
            open: true,
        })
        const opened = await screen.findByRole('dialog', { name: 'Pending' })
        const heading = within(opened).getByRole('heading', { name: 'In line to send' })
        expect(heading.parentElement!.textContent).toBe('In line to send· 2')
        expect(rowTexts()).toEqual([
            expect.stringContaining('typed during the turn'),
            expect.stringContaining('typed behind it'),
        ])
        expect(within(panelRows()[0]!).getByText('Queued · waiting for the agent')).toBeTruthy()
        expect(within(panelRows()[1]!).getByText('Queued · 2 in line to send')).toBeTruthy()
    })

    it('shows verification for a long wait without replacing the fresh row’s queue position', async () => {
        const view = await mount({
            waiting: [
                waiting('overdue', 'berry-task:task-1:2', 3, { createdAt: Date.now() - 210 * MINUTE }),
                waiting('recent', 'l-b', 4),
            ],
            agentBusy: true,
            open: true,
        })
        const [overdue, recent] = panelRows()
        expect(overdue).toHaveTextContent('Agent pickup is not confirmed.')
        expect(overdue).toHaveTextContent('Do not resend.')
        expect(overdue).toHaveTextContent('force restart confirmation')
        expect(within(overdue!).getByRole('button', { name: 'Check delivery' })).toBeEnabled()
        expect(recent).toHaveTextContent('Queued · 2 in line to send')
        expect(within(recent!).queryByRole('button', { name: 'Check delivery' })).toBeNull()
        expect(view.api.getQueuedState).not.toHaveBeenCalled()
    })

    it('keeps a message the hub has answered but not yet echoed ahead of the one typed behind it', async () => {
        // Both sent while the agent works. The first request is answered — its entry in the outbox goes —
        // and the hub's echo lands a moment later; meanwhile the row is still this device's own. For
        // that moment the first must not drop behind the second and come back.
        const { resetSendOutbox, rememberSend } = await import('@/lib/sendOutbox')
        resetSendOutbox()
        rememberSend({ sessionId: sid, text: 'second', localId: 'local-second', createdAt: 2_000, attachments: [], scheduledAt: null, deliveryMode: 'queue', live: true, draftWrites: [] })
        clearMessageWindow(sid)
        ingestIncomingMessages(sid, [
            { ...waiting('first, answered', 'local-first', 0, { seq: null, createdAt: 1_000, status: 'queued' }) },
            { ...waiting('second, on its way', 'local-second', 0, { seq: null, createdAt: 2_000, status: 'sending' }) },
        ])
        render(<Host api={{} as ApiClient} queryClient={new QueryClient()} agentBusy initiallyOpen />)
        await screen.findByRole('dialog', { name: 'Pending' })
        expect(rowTexts()).toEqual([
            expect.stringContaining('first, answered'),
            expect.stringContaining('second, on its way'),
        ])
        resetSendOutbox()
    })

    it('keeps what is still unsettled about a delivery ahead of its place in the line', async () => {
        await mount({
            waiting: [waiting('cannot be made out', 'l-a', 3, { deliveryState: 'indeterminate' }), waiting('behind it', 'l-b', 4)],
            agentBusy: true,
            open: true,
        })
        await screen.findByRole('dialog', { name: 'Pending' })
        expect(panelRows()[0]).toHaveTextContent('Checking whether this message has run. The system handles it on its own.')
        expect(within(panelRows()[0]!).getByRole('button', { name: 'Check delivery' })).toBeEnabled()
        expect(panelRows()[0]).not.toHaveTextContent('Queued ·')
        expect(panelRows()[1]).toHaveTextContent('Queued · 2 in line to send')
    })

    it('gives each of them the edit and cancel of the session', async () => {
        const view = await mount({ waiting: [waiting('typed during the turn', 'l-a', 3)], agentBusy: true, open: true })
        await screen.findByRole('dialog', { name: 'Pending' })
        fireEvent.click(within(panelRows()[0]!).getByRole('button', { name: 'Cancel message' }))
        await waitFor(() => expect(view.api.cancelMessage).toHaveBeenCalledWith(sid, 'server-l-a', {}))
        // Gone from the panel, and with it the panel: nothing else waits there.
        await waitFor(() => expect(panel()).toBeNull())
        expect(tab()).toBeNull()
    })

    it('stays open while the hub is asked to cancel its last row, so that a row the hub could not cancel is shown back in it', async () => {
        // The hub asked the agent's side and was not answered in time: the row is the user's to resolve, and
        // must not come back into a panel that closed the moment it left.
        const view = await mount({ waiting: [waiting('could not be cancelled', 'l-a', 3)], agentBusy: true, open: true, cancelAnswer: 'busy' })
        await screen.findByRole('dialog', { name: 'Pending' })
        fireEvent.click(within(panelRows()[0]!).getByRole('button', { name: 'Cancel message' }))
        await waitFor(() => expect(view.api.cancelMessage).toHaveBeenCalledWith(sid, 'server-l-a', {}))
        await waitFor(() => expect(panelRows()).toHaveLength(1))
        expect(panel()).not.toBeNull()
        expect(view.api.getQueuedState).toHaveBeenCalledWith(sid, ['l-a'])
        await waitFor(() => expect(panelRows()[0]).toHaveTextContent('Checking whether this message has run. The system handles it on its own.'))
        expect(panelRows()[0]).toHaveTextContent('Do not resend.')
        expect(view.onOpenChange).not.toHaveBeenCalledWith(false)
    })

    it('labels a prompt a task sent and offers only to skip it', async () => {
        await mount({ waiting: [waiting('check progress', 'berry-task:task-1:2', 3)], agentBusy: true, open: true })
        await screen.findByRole('dialog', { name: 'Pending' })
        const row = within(panelRows()[0]!)
        expect(row.getByText('From task')).toBeTruthy()
        expect(row.queryByRole('button', { name: 'Edit message' })).toBeNull()
        expect(row.getByRole('button', { name: 'Skip this message' })).toBeTruthy()
    })

    it('hands the first of them to the thread once the agent is free, and keeps the others', async () => {
        const view = await mount({ waiting: [waiting('typed during the turn', 'l-a', 3), waiting('typed behind it', 'l-b', 4)], agentBusy: true, open: true })
        await screen.findByRole('dialog', { name: 'Pending' })
        expect(panelRows()).toHaveLength(2)
        view.rerender(<Host api={view.api} queryClient={view.queryClient} agentBusy={false} initiallyOpen onOpenChange={vi.fn()} />)
        // The first is on its way into the thread now; the second still waits here.
        await waitFor(() => expect(panelRows()).toHaveLength(1))
        expect(panelRows()[0]).toHaveTextContent('typed behind it')
        expect(within(panelRows()[0]!).getByText('Queued · waiting for the agent')).toBeTruthy()
    })

    it('is gone, panel and tab, once the agent has taken them', async () => {
        const view = await mount({ waiting: [waiting('typed during the turn', 'l-a', 3)], agentBusy: true, open: true })
        await screen.findByRole('dialog', { name: 'Pending' })
        act(() => { clearMessageWindow(sid) })
        await waitFor(() => expect(panel()).toBeNull())
        expect(tab()).toBeNull()
    })
})

describe('the pending panel tab', () => {
    it('is not there while nothing is scheduled and the session has no task', async () => {
        await mount()
        expect(tab()).toBeNull()
        expect(panel()).toBeNull()
    })

    it('says how many things wait there, and when the next one goes out by itself', async () => {
        await mount({
            scheduled: [scheduled('the report', 30 * MINUTE, 'l-report')],
            tasks: [task({ nextRunAt: Date.now() + 5 * MINUTE })],
        })
        expect(tab()).not.toBeNull()
        // Two things: a scheduled send and a task. The task runs first.
        expect(within(tab()!).getByText('2')).toBeTruthy()
        expect(tab()).toHaveAttribute('aria-label', 'Pending: 2, next in 5m')
        // That moment for whoever reads the tab without opening it: the clock time while it is today, the weekday
        // once it is tomorrow — which it is in the last five minutes of a day (this case failed there, 2026-12-24
        // at 23:58 local time).
        const next = new Date(Date.now() + 5 * MINUTE)
        const tomorrow = next.toDateString() !== new Date().toDateString()
        expect(tab()!.textContent).toContain(tomorrow
            ? new Intl.DateTimeFormat('en', { weekday: 'short' }).format(next)
            : new Intl.DateTimeFormat('en', { hour: 'numeric', minute: '2-digit' }).format(next))
    })

    it('is there for a scheduled send alone, and for a task alone', async () => {
        const first = await mount({ scheduled: [scheduled('the report', 30 * MINUTE, 'l-report')] })
        expect(tab()).toHaveAttribute('aria-label', 'Pending: 1, next in 30m')
        first.unmount()
        cleanup()
        clearMessageWindow(sid)
        await mount({ tasks: [task()] })
        expect(tab()).toHaveAttribute('aria-label', 'Pending: 1, next in 10m')
    })

    it('carries a mark when a task is held up, and says so', async () => {
        await mount({ tasks: [task({ lastError: 'machine_offline', nextRunAt: Date.now() - MINUTE })] })
        expect(within(tab()!).getByText('1')).toBeTruthy()
        expect(tab()!.querySelector('.bg-amber-500')).not.toBeNull()
        expect(tab()).toHaveAttribute('aria-label', 'Pending: 1. A task needs a look')
    })

    it('carries no mark while all is well', async () => {
        await mount({ scheduled: [scheduled('the report', 30 * MINUTE, 'l-report')] })
        expect(tab()!.querySelector('.bg-amber-500')).toBeNull()
    })

    it('stays, with its mark, when the task list could not be read: the retry is in the panel', async () => {
        await mount({ listError: new ApiError('HTTP 502 Bad Gateway', 502) })
        // The query's own policy retries a 5xx twice before the panel gives up.
        await waitFor(() => expect(tab()).not.toBeNull(), { timeout: 6000 })
        expect(within(tab()!).getByText('0')).toBeTruthy()
        expect(tab()).toHaveAttribute('aria-label', 'Pending: 0. A task needs a look')
        await open()
        expect((await screen.findByRole('alert')).textContent).toContain('Tasks could not be loaded.')
        expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
    })

    it('is not offered on a hub without the task routes, and no error is shown', async () => {
        await mount({ listError: new ApiError('HTTP 404 Not Found: {"error":"Not Found"}', 404) })
        expect(tab()).toBeNull()
        expect(screen.queryByRole('alert')).toBeNull()
    })

    it('is drawn on the right edge, halfway down, over the thread', async () => {
        await mount({ scheduled: [scheduled('the report', 30 * MINUTE, 'l-report')] })
        expect(tab()!.className.split(/\s+/)).toEqual(expect.arrayContaining(['absolute', 'right-0', 'top-1/2', '-translate-y-1/2']))
        // A press opens a dialog, which is what a screen reader is told.
        expect(tab()).toHaveAttribute('aria-haspopup', 'dialog')
    })
})

describe('the pending panel', () => {
    it('opens over the thread on a press, and the tab makes way for it', async () => {
        await mount({ scheduled: [scheduled('the report', 30 * MINUTE, 'l-report')] })
        expect(panel()).toBeNull()
        const opened = await open()
        expect(opened).toBeTruthy()
        expect(tab()).toBeNull()
        // The thread is still there under it, with a scrim over it that closes the panel.
        expect(screen.getByTestId('thread')).toBeTruthy()
        // It is one of the thread's side panels, in the same shell as the conversation outline — short of a
        // phone's left edge, so that a strip of the scrim is left to press.
        expect(opened.className.split(/\s+/)).toEqual(expect.arrayContaining(THREAD_SIDE_PANEL_WITH_SCRIM_STRIP_CLASS.split(/\s+/)))
    })

    it('takes the focus when it opens, so that Escape works after a click', async () => {
        await mount({ scheduled: [scheduled('the report', 30 * MINUTE, 'l-report')] })
        tab()!.focus()
        await open()
        expect(document.activeElement).toBe(panel())
    })

    it('closes on its scrim, on its ✕ and on Escape, and the focus goes back to the tab', async () => {
        const view = await mount({ scheduled: [scheduled('the report', 30 * MINUTE, 'l-report')] })
        await open()
        // The scrim is the first thing named for closing: it covers the thread.
        const closers = screen.getAllByRole('button', { name: 'Close the pending panel' })
        expect(closers).toHaveLength(2)
        fireEvent.click(closers[0]!)
        await waitFor(() => expect(panel()).toBeNull())
        expect(view.onOpenChange).toHaveBeenLastCalledWith(false)
        expect(tab()).not.toBeNull()
        expect(document.activeElement).toBe(tab())

        await open()
        fireEvent.click(within(panel()!).getByRole('button', { name: 'Close the pending panel' }))
        await waitFor(() => expect(panel()).toBeNull())
        expect(document.activeElement).toBe(tab())

        await open()
        fireEvent.keyDown(panel()!, { key: 'Escape' })
        await waitFor(() => expect(panel()).toBeNull())
        expect(document.activeElement).toBe(tab())
    })

    it('takes the focus once, as it opens: from then on the focus is the user\'s to move inside it', async () => {
        const view = await mount({ scheduled: [scheduled('the report', 30 * MINUTE, 'l-report')], open: true })
        const opened = await screen.findByRole('dialog', { name: 'Pending' })
        expect(document.activeElement).toBe(opened)
        // The user moves on to a button of the panel, and the session around it renders again, as it does
        // all the while a conversation is streaming.
        const button = within(opened).getByRole('button', { name: 'Edit message' })
        act(() => { button.focus() })
        view.rerender(<Host api={view.api} queryClient={view.queryClient} initiallyOpen onOpenChange={vi.fn()} />)
        expect(document.activeElement).toBe(button)
    })

    it('stays open on the Escape that dismisses an IME candidate list', async () => {
        await mount({ scheduled: [scheduled('the report', 30 * MINUTE, 'l-report')], open: true })
        const opened = await screen.findByRole('dialog', { name: 'Pending' })
        fireEvent.keyDown(opened, { key: 'Escape', isComposing: true })
        expect(panel()).not.toBeNull()
    })

    it('does not take the scrim landing the focus for a leaving: the press closes it, with the focus going back to the tab', async () => {
        await mount({ scheduled: [scheduled('the report', 30 * MINUTE, 'l-report')] })
        await open()
        // What a mouse does to a button it is pressed on: the focus lands before the click.
        const scrim = document.querySelector<HTMLElement>('[data-thread-side-panel-scrim]')!
        act(() => { scrim.focus() })
        expect(panel()).not.toBeNull()
        fireEvent.click(scrim)
        await waitFor(() => expect(panel()).toBeNull())
        expect(document.activeElement).toBe(tab())
    })

    it('closes when the focus leaves it: the user went back to the composer', async () => {
        const view = await mount({ scheduled: [scheduled('the report', 30 * MINUTE, 'l-report')] })
        await open()
        const message = screen.getByRole('textbox', { name: 'Message' })
        act(() => { message.focus() })
        await waitFor(() => expect(panel()).toBeNull())
        // The focus stays where the user put it.
        expect(document.activeElement).toBe(message)
        expect(view.onOpenChange).toHaveBeenLastCalledWith(false)
    })

    it('closes by itself when the last row is gone, and the tab goes with it', async () => {
        const view = await mount({ scheduled: [scheduled('the report', 30 * MINUTE, 'l-report')], open: true })
        await screen.findByRole('dialog', { name: 'Pending' })
        expect(panelRows()).toHaveLength(1)
        // It was cancelled from another device, or its time came: it is not in the panel's list any more.
        act(() => { clearMessageWindow(sid) })
        await waitFor(() => expect(panel()).toBeNull())
        expect(view.onOpenChange).toHaveBeenLastCalledWith(false)
        expect(tab()).toBeNull()
    })

    it('lists the scheduled sends, soonest first, each with the edit and cancel of the session', async () => {
        const view = await mount({
            scheduled: [scheduled('later one', 60 * MINUTE, 'l-later'), scheduled('sooner one', 30 * MINUTE, 'l-sooner')],
            open: true,
        })
        await screen.findByRole('dialog', { name: 'Pending' })
        const heading = screen.getByRole('heading', { name: /Scheduled sends/ })
        expect(heading.textContent).toBe('Scheduled sends')
        expect(heading.parentElement!.textContent).toBe('Scheduled sends· 2')
        expect(panelRows().map((row) => row.textContent)).toEqual([
            expect.stringContaining('sooner one'),
            expect.stringContaining('later one'),
        ])
        expect(within(panelRows()[0]!).getByText(/^Scheduled for /)).toBeTruthy()
        // Edit takes the text back to the composer, once the hub has dropped the message.
        fireEvent.click(within(panelRows()[0]!).getByRole('button', { name: 'Edit message' }))
        await waitFor(() => expect(view.api.cancelMessage).toHaveBeenCalledWith(sid, 'server-l-sooner', {}))
        await waitFor(() => expect(mocks.setText).toHaveBeenCalledWith('sooner one'))
        // Gone from the panel; the other one is left.
        await waitFor(() => expect(panelRows()).toHaveLength(1))
        expect(panelRows()[0]).toHaveTextContent('later one')
    })

    it('lists the tasks under their own heading, with what a task row offers', async () => {
        await mount({ scheduled: [scheduled('the report', 30 * MINUTE, 'l-report')], tasks: [task()], open: true })
        await screen.findByRole('dialog', { name: 'Pending' })
        expect(screen.getByRole('heading', { name: /^Tasks/ }).textContent).toBe('Tasks')
        const list = screen.getByRole('list', { name: /^Tasks/ })
        expect(list.textContent).toContain('check progress')
        expect(within(list).getByRole('button', { name: 'Pause task' })).toBeTruthy()
        expect(within(list).getByRole('button', { name: 'Delete task' })).toBeTruthy()
    })

    it('starts closed, wherever the session was last left', async () => {
        await mount({ scheduled: [scheduled('the report', 30 * MINUTE, 'l-report')] })
        expect(panel()).toBeNull()
        expect(tab()).not.toBeNull()
    })
})
