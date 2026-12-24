import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import type { DecryptedMessage } from '@/types/api'
import type { PendingSchedule } from '@/components/AssistantChat/ScheduleTimePicker'
import {
    appendOptimisticMessage,
    clearMessageWindow,
    getMessageWindowState,
    ingestIncomingMessages,
    markMessagesConsumed,
    removeOptimisticMessage,
    updateMessageStatus,
} from '@/lib/message-window-store'
import { isSendAborted, listAbortedSends, markSendAborted, resetAbortedSends } from '@/lib/abortedSends'
import { listSends, resetSendOutbox } from '@/lib/sendOutbox'
import { resetSendPipelines, sendIsAwaitingCancel } from '@/hooks/mutations/useSendMessage'
import { resetWaitingPlacement } from '@/lib/pending-messages'
import { QueuedMessageActionsProvider } from './queuedMessageActions'
import { PendingUserMessages } from './PendingUserMessages'

const mocks = vi.hoisted(() => ({
    composerText: '',
    composerAttachments: [] as { id: string }[],
    composerSetText: vi.fn(),
    addToast: vi.fn(),
    cancelMessage: vi.fn(),
    attachments: vi.fn(),
}))
vi.mock('@assistant-ui/react', () => ({
    useAui: () => ({
        composer: () => ({ getState: () => ({ text: mocks.composerText, attachments: mocks.composerAttachments }), setText: mocks.composerSetText }),
    }),
    useAuiState: () => '',
}))
vi.mock('@/lib/use-translation', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@/lib/toast-context', () => ({ useToast: () => ({ addToast: mocks.addToast }) }))
vi.mock('./messages/MessageAttachments', () => ({
    MessageAttachments: (props: { attachments: { filename: string }[] }) => (
        <div data-testid="attachments">{props.attachments.map((attachment) => attachment.filename).join(',')}</div>
    ),
}))
vi.mock('@/components/LazyRainbowText', () => ({
    LazyRainbowText: ({ text }: { text: string }) => <span>{text}</span>,
}))

const sid = 'outbox-session'
const api = { cancelMessage: mocks.cancelMessage } as unknown as ApiClient

type Options = {
    agentBusy?: boolean
    pendingSchedule?: PendingSchedule | null
    onCancelSending?: (localId: string) => 'dropped' | 'dropped-again' | 'aborted' | 'aborted-again' | false
    onEdit?: (params: { text: string; pendingSchedule: PendingSchedule | null }) => void
}

function mount(options: Options = {}) {
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
    const view = (next: Options) => (
        <QueryClientProvider client={client}>
            <QueuedMessageActionsProvider api={api} sessionId={sid} pendingSchedule={next.pendingSchedule ?? null} pendingScheduleRevision={0} onEdit={next.onEdit} onCancelSending={next.onCancelSending}>
                {/* The rows sit in the thread's own list, after the thread's messages. */}
                <div className="happy-thread-messages flex flex-col gap-3">
                    <div data-berry-message-role="assistant">the answer so far</div>
                    <PendingUserMessages sessionId={sid} agentBusy={next.agentBusy ?? false} />
                </div>
            </QueuedMessageActionsProvider>
        </QueryClientProvider>
    )
    const result = render(view(options))
    return { ...result, show: (next: Options) => result.rerender(view(next)) }
}

function userRow(id: string, localId: string, text: string, overrides: Partial<DecryptedMessage> = {}): DecryptedMessage {
    return {
        id, localId, seq: 3, createdAt: Date.now() - 1000, invokedAt: null, scheduledAt: null,
        content: { role: 'user', content: { type: 'text', text } },
        ...overrides,
    } as DecryptedMessage
}
const serverRow = (text = 'take this', localId = 'local-1') => userRow('server-1', localId, text)
/** What useSendMessage does for a retry that was only waiting here: the cancel is remembered, as one of a message sent again. */
const stoppedWaitingRetry = () => vi.fn((): 'dropped-again' => {
    markSendAborted(sid, 'local-1', { again: true })
    return 'dropped-again'
})
/** Still remembered, with what the hub said of its row: it goes on being watched. */
const stillWatchedAs = (word: 'cancelled' | 'taken') => [expect.objectContaining({ localId: 'local-1', again: true, word })]
const waitingRows = () => [...document.querySelectorAll('[data-berry-pending-row]')]
const row = (text: string) => within(screen.getByText(text).closest('[data-berry-pending-row]')!)
const statusOf = (text: string) => row(text).getByTestId('user-send-status')

/** A row's actions live behind its menu (PendingRowMenu), opened on purpose: open it and read its buttons there. */
const menuOf = (text: string) => {
    fireEvent.click(row(text).getByTestId('pending-row-menu'))
    return within(screen.getByTestId('pending-row-menu-content'))
}
/** The menu of a row an action took away and the hub put back: the row is waited for, its menu opened anew. */
const menuBack = async (text: string) => {
    await waitFor(() => expect(row(text).getByTestId('pending-row-menu')).toBeTruthy())
    return menuOf(text)
}
/** One of a row's menu items, clicked through the menu that holds it. */
const rowAction = (text: string, name: string) => {
    fireEvent.click(menuOf(text).getByRole('button', { name }))
}

describe('PendingUserMessages', () => {
    beforeEach(() => {
        mocks.composerText = ''
        mocks.composerAttachments = []
        mocks.composerSetText.mockReset()
        mocks.addToast.mockReset()
        mocks.cancelMessage.mockReset()
        mocks.cancelMessage.mockResolvedValue({ status: 'cancelled', localId: 'local-1' })
        clearMessageWindow(sid)
        resetAbortedSends()
        resetWaitingPlacement()
        resetSendOutbox()
        resetSendPipelines()
    })
    afterEach(() => {
        clearMessageWindow(sid)
        resetAbortedSends()
        resetWaitingPlacement()
        resetSendOutbox()
        resetSendPipelines()
    })

    it('draws a message the agent does not have yet as the last row of the list, right-aligned like any bubble', () => {
        ingestIncomingMessages(sid, [serverRow()])
        mount()
        const rows = waitingRows()
        expect(rows).toHaveLength(1)
        const list = document.querySelector('.happy-thread-messages')!
        expect(list.lastElementChild).toBe(rows[0])
        expect(rows[0]).toHaveAttribute('data-berry-message-role', 'user')
        expect(rows[0]!.querySelector('.happy-user-bubble')).toHaveTextContent('take this')
        expect(rows[0]!.querySelector('.happy-user-bubble')!.className).toContain('ml-auto')
    })

    it('keeps the words the user typed when the hub echoes the translated prompt', () => {
        const original = '修复登录问题'
        const translated = 'Please fix the login issue'
        const view = mount()
        act(() => appendOptimisticMessage(sid, userRow('local-1', 'local-1', original, { seq: null, status: 'sending' })))
        const pending = waitingRows()[0]!
        expect(pending).toHaveTextContent(original)

        act(() => ingestIncomingMessages(sid, [userRow('server-1', 'local-1', translated, {
            status: 'queued',
            content: { role: 'user', content: { type: 'text', text: translated }, meta: { translatedFrom: original } },
        })]))
        view.show({ agentBusy: true })
        expect(waitingRows()).toEqual([pending])
        expect(within(pending as HTMLElement).getByTestId('user-send-status')).toHaveAttribute('data-phase', 'waiting')
        // The state changes, not the words: the settled bubble also defaults to the original.
        expect(pending.querySelector('.happy-user-bubble')).toHaveTextContent(original)
        expect(screen.queryByText(translated)).not.toBeInTheDocument()
    })

    it('shows an old unresolved delivery immediately instead of spinning as sending', async () => {
        const view = mount()
        act(() => {
            appendOptimisticMessage(sid, serverRow('older unresolved row', 'local-old'))
            ingestIncomingMessages(sid, [{ ...serverRow('older unresolved row', 'local-old'), deliveryState: 'indeterminate' }])
        })
        const status = statusOf('older unresolved row')
        expect(status).toHaveAttribute('data-phase', 'unsettled')
        expect(status).toHaveTextContent('queuedMessages.steerOutcomeUnknown')
        expect(status.querySelector('.animate-spin')).toBeNull()
        expect(screen.getByText('queuedMessages.steerOutcomeUnknown')).toBeTruthy()
        expect(screen.getByText(/queuedMessages\.verifyOutcome\s*queuedMessages\.pickupGuidance/)).toBeTruthy()

        await waitFor(() => expect(screen.queryByTestId('thinking-indicator')).toBeNull())
        view.unmount()
    })

    it('says it is sending until the agent takes it: the agent being busy alone does not make it queued', () => {
        ingestIncomingMessages(sid, [serverRow()])
        const view = mount()
        expect(statusOf('take this')).toHaveAttribute('data-phase', 'sending')
        expect(statusOf('take this')).toHaveTextContent('queuedMessages.sending')

        // The hub reports a session as thinking from the moment a prompt is queued on it, so the
        // agent looks busy as soon as this message reaches it. Nothing is ahead of the message.
        view.show({ agentBusy: true })
        expect(statusOf('take this')).toHaveAttribute('data-phase', 'sending')
        expect(statusOf('take this')).toHaveTextContent('queuedMessages.sending')
    })

    it('says it is queued only for a message the hub took while the agent was already working', () => {
        ingestIncomingMessages(sid, [serverRow()])
        const view = mount({ agentBusy: true })
        // Sent while the agent was working: that message is the pending panel's (see below).
        expect(waitingRows()).toHaveLength(0)
        // The agent free: on its way into the thread.
        view.show({ agentBusy: false })
        expect(statusOf('take this')).toHaveAttribute('data-phase', 'sending')
        // The agent is working again before it takes it — as it is the moment a turn ends with messages
        // waiting — and this one the hub took while an earlier turn was on: it waits for that turn.
        act(() => { updateMessageStatus(sid, 'local-1', 'queued') })
        view.show({ agentBusy: true })
        expect(waitingRows()).toHaveLength(1)
        expect(statusOf('take this')).toHaveAttribute('data-phase', 'waiting')
        expect(statusOf('take this')).toHaveTextContent('queuedMessages.waiting')
        // That turn over, the agent is free to take it: it is on its way again.
        view.show({ agentBusy: false })
        expect(statusOf('take this')).toHaveAttribute('data-phase', 'sending')
    })

    it('leaves out what is not on its way to the agent', () => {
        const later = Date.now() + 60 * 60_000
        ingestIncomingMessages(sid, [
            { ...serverRow('scheduled for later', 'local-later'), scheduledAt: later },
            { ...serverRow('dismissed', 'local-dismissed'), queueDismissed: true },
            { ...serverRow('already taken', 'local-taken'), invokedAt: 5 },
        ])
        markSendAborted(sid, 'local-cancelled')
        ingestIncomingMessages(sid, [serverRow('cancelled in flight', 'local-cancelled')])
        mount()
        expect(waitingRows()).toHaveLength(0)
        expect(screen.queryByText('scheduled for later')).toBeNull()
        expect(screen.queryByText('dismissed')).toBeNull()
        expect(screen.queryByText('already taken')).toBeNull()
        expect(screen.queryByText('cancelled in flight')).toBeNull()
    })

    it('stops drawing a message the moment the agent takes it', async () => {
        ingestIncomingMessages(sid, [serverRow()])
        mount()
        expect(waitingRows()).toHaveLength(1)
        act(() => { markMessagesConsumed(sid, ['local-1'], 9_000) })
        // The window tells its readers on its next tick.
        await waitFor(() => expect(waitingRows()).toHaveLength(0))
        expect(screen.queryByText('take this')).toBeNull()
        expect(getMessageWindowState(sid).messages.find((message) => message.localId === 'local-1')?.invokedAt).toBe(9_000)
    })

    it('draws a scheduled message once its time has come', async () => {
        ingestIncomingMessages(sid, [{ ...serverRow('due in a moment', 'local-due'), scheduledAt: Date.now() + 250 }])
        mount()
        expect(waitingRows()).toHaveLength(0)
        await waitFor(() => expect(waitingRows()).toHaveLength(1), { timeout: 3_000 })
        expect(screen.getByText('due in a moment')).toBeTruthy()
    })

    it('marks a message that arrives while nothing else is waiting: that is what the thread animates', () => {
        const view = mount()
        act(() => {
            appendOptimisticMessage(sid, userRow('local-new', 'local-new', 'just sent', { seq: null, createdAt: Date.now(), status: 'sending', originalText: 'just sent' }))
        })
        expect(waitingRows()).toHaveLength(1)
        expect(waitingRows()[0]).toHaveAttribute('data-berry-local-send', 'true')
        // The mark is the row's for as long as it is drawn, whatever makes it draw again: the thread
        // plays the entrance once per row (HappyThread).
        view.show({ agentBusy: true })
        expect(waitingRows()[0]).toHaveAttribute('data-berry-local-send', 'true')
    })

    it('does not mark, and so does not animate, what was already waiting when the conversation opened', () => {
        ingestIncomingMessages(sid, [serverRow('was already waiting')])
        mount()
        expect(waitingRows()[0]).not.toHaveAttribute('data-berry-local-send')
    })

    it('keeps the same row mounted while cancel fails', async () => {
        mocks.cancelMessage.mockRejectedValue(new Error('offline'))
        mount()
        act(() => {
            appendOptimisticMessage(sid, userRow('local-new', 'local-new', 'just sent', { seq: null, createdAt: Date.now(), status: 'sending', originalText: 'just sent' }))
        })
        expect(waitingRows()[0]).toHaveAttribute('data-berry-local-send', 'true')
        // The hub's copy takes the place of this device's, and the request settles; then the user
        // cancels, and the hub cannot.
        act(() => { ingestIncomingMessages(sid, [userRow('server-2', 'local-new', 'just sent', { seq: 5 })]) })
        act(() => { updateMessageStatus(sid, 'local-new', 'queued') })
        // The window says its readers on a later tick (the store notifies throttled): the row, and the
        // menu opened on it, are read again when it does — the cancel is the hub's to take now.
        const menu = await menuBack('just sent')
        await waitFor(() => expect(menu.getByRole('button', { name: 'queuedMessages.cancel' })).toBeEnabled())
        const original = waitingRows()[0]
        fireEvent.click(menu.getByRole('button', { name: 'queuedMessages.cancel' }))
        await waitFor(() => expect(mocks.addToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'queuedMessages.cancelFailed' })))
        expect(waitingRows()[0]).toBe(original)
    })

    it('keeps the first of several waiting messages: the ones behind it are the queue panel\'s, not the thread\'s', () => {
        ingestIncomingMessages(sid, [serverRow('first', 'local-a'), { ...serverRow('second', 'local-b'), createdAt: Date.now(), seq: 4 }])
        mount()
        expect(waitingRows()).toHaveLength(1)
        expect(waitingRows()[0]).toHaveTextContent('first')
        expect(screen.queryByText('second')).toBeNull()
    })

    it('while the agent is working, draws none of them: they are all the queue panel\'s', () => {
        ingestIncomingMessages(sid, [serverRow('first', 'local-a'), { ...serverRow('second', 'local-b'), createdAt: Date.now(), seq: 4 }])
        const view = mount({ agentBusy: true })
        expect(waitingRows()).toHaveLength(0)
        expect(screen.queryByText('first')).toBeNull()
        // The agent is free again: the first is on its way into the thread, the second still waits behind it.
        view.show({ agentBusy: false })
        expect(waitingRows()).toHaveLength(1)
        expect(waitingRows()[0]).toHaveTextContent('first')
        expect(screen.queryByText('second')).toBeNull()
    })

    it('does not draw a message sent while the agent is working, and draws it as an arrival once the agent is free', () => {
        const view = mount({ agentBusy: true })
        act(() => {
            appendOptimisticMessage(sid, userRow('local-new', 'local-new', 'typed during the turn', { seq: null, createdAt: Date.now(), status: 'sending', originalText: 'typed during the turn' }))
        })
        // It left the composer, but it is not on its way into anything until the turn ends: the pending panel has it.
        expect(waitingRows()).toHaveLength(0)
        expect(screen.queryByText('typed during the turn')).toBeNull()
        view.show({ agentBusy: false })
        expect(waitingRows()).toHaveLength(1)
        expect(waitingRows()[0]).toHaveTextContent('typed during the turn')
        expect(waitingRows()[0]).toHaveAttribute('data-berry-local-send', 'true')
    })

    it('stops the early light when sending fails', async () => {
        mount()
        act(() => appendOptimisticMessage(sid, userRow('new', 'new', 'hello', {
            seq: null, createdAt: Date.now(), status: 'sending', originalText: 'hello',
        })))
        expect(screen.getAllByTestId('thinking-indicator')).toHaveLength(1)
        act(() => updateMessageStatus(sid, 'new', 'failed'))
        await waitFor(() => expect(screen.queryByTestId('thinking-indicator')).toBeNull())
    })

    it('keeps in the thread a message it drew while the agent was free, when the agent turns busy', async () => {
        const view = mount()
        act(() => {
            appendOptimisticMessage(sid, userRow('local-new', 'local-new', 'just sent', { seq: null, createdAt: Date.now(), status: 'sending', originalText: 'just sent' }))
        })
        expect(screen.getByTestId('thinking-indicator')).toHaveTextContent('Thinking')
        // Its own send is what makes the agent look busy (the hub marks a session as thinking the moment
        // a prompt is queued); the row stays, and keeps saying it is sending: nothing is ahead of it.
        view.show({ agentBusy: true })
        expect(waitingRows()).toHaveLength(1)
        expect(statusOf('just sent')).toHaveAttribute('data-phase', 'sending')
        // The hub has it, and the agent was free when it was sent.
        act(() => { updateMessageStatus(sid, 'local-new', 'sent') })
        view.show({ agentBusy: true })
        expect(waitingRows()).toHaveLength(1)
        expect(statusOf('just sent')).toHaveAttribute('data-phase', 'sending')
        expect(statusOf('just sent')).toHaveTextContent('queuedMessages.sending')
        expect(screen.getAllByTestId('thinking-indicator')).toHaveLength(1)
        act(() => { markMessagesConsumed(sid, ['local-new'], Date.now()) })
        await waitFor(() => expect(screen.queryByTestId('thinking-indicator')).toBeNull())
    })

    it('forgets a row once the agent has taken it: the next one does not inherit its place', async () => {
        ingestIncomingMessages(sid, [serverRow('first', 'local-a'), { ...serverRow('second', 'local-b'), createdAt: Date.now(), seq: 4 }])
        const view = mount()
        expect(waitingRows()[0]).toHaveTextContent('first')
        // The agent takes the first and starts on it; the second now waits for that turn to end.
        view.show({ agentBusy: true })
        act(() => { markMessagesConsumed(sid, ['local-a'], 9_000) })
        await waitFor(() => expect(screen.queryByText('first')).toBeNull())
        expect(waitingRows()).toHaveLength(0)
        expect(screen.queryByText('second')).toBeNull()
        // That turn over, the second is on its way.
        view.show({ agentBusy: false })
        expect(waitingRows()).toHaveLength(1)
        expect(waitingRows()[0]).toHaveTextContent('second')
    })

    it('keeps the first in the thread when the hub stamps it later than the second typed behind it', () => {
        const view = mount()
        act(() => {
            appendOptimisticMessage(sid, userRow('local-a', 'local-a', 'first', { seq: null, createdAt: Date.now() - 1000, status: 'sending', originalText: 'first' }))
        })
        act(() => {
            appendOptimisticMessage(sid, userRow('local-b', 'local-b', 'second', { seq: null, createdAt: Date.now(), status: 'sending', originalText: 'second' }))
        })
        expect(waitingRows()).toHaveLength(1)
        expect(waitingRows()[0]).toHaveTextContent('first')
        expect(screen.queryByText('second')).toBeNull()

        // The hub's copy of the first takes over from this device's. Its request was on its way
        // while the second was typed, so the hub's clock says it is the newer.
        act(() => { ingestIncomingMessages(sid, [userRow('server-a', 'local-a', 'first', { seq: 7, createdAt: Date.now() + 7000 })]) })
        view.show({ agentBusy: true })
        expect(waitingRows()).toHaveLength(1)
        expect(waitingRows()[0]).toHaveTextContent('first')
        expect(screen.queryByText('second')).toBeNull()
    })

    it('hands the thread\'s place to the next one when the one before it is taken, and that is when it arrives', async () => {
        ingestIncomingMessages(sid, [serverRow('first', 'local-a'), { ...serverRow('second', 'local-b'), createdAt: Date.now(), seq: 4 }])
        mount()
        expect(waitingRows()[0]).not.toHaveAttribute('data-berry-local-send')
        act(() => { markMessagesConsumed(sid, ['local-a'], 9_000) })
        await waitFor(() => expect(screen.queryByText('first')).toBeNull())
        expect(waitingRows()).toHaveLength(1)
        expect(waitingRows()[0]).toHaveTextContent('second')
        expect(waitingRows()[0]).toHaveAttribute('data-berry-local-send', 'true')
        // Taken together, they leave together: nothing is handed on.
        act(() => { markMessagesConsumed(sid, ['local-b'], 9_500) })
        await waitFor(() => expect(waitingRows()).toHaveLength(0))
    })

    it('keeps no more than the last few dozen drawn rows in mind', async () => {
        mount()
        act(() => {
            appendOptimisticMessage(sid, userRow('local-old', 'local-old', 'drawn long ago', { seq: null, createdAt: Date.now() - 1000, status: 'sending', originalText: 'drawn long ago' }))
        })
        expect(waitingRows()[0]).toHaveAttribute('data-berry-local-send', 'true')
        // It leaves the list — a cancel the hub refuses puts such a row back — and 32 others are drawn after it.
        act(() => { markSendAborted(sid, 'local-old') })
        await waitFor(() => expect(waitingRows()).toHaveLength(0))
        for (let index = 0; index < 32; index += 1) {
            act(() => { appendOptimisticMessage(sid, userRow(`local-${index}`, `local-${index}`, `row ${index}`, { seq: null, createdAt: Date.now() + index, status: 'sending', originalText: `row ${index}` })) })
            act(() => { markMessagesConsumed(sid, [`local-${index}`], 10_000 + index) })
        }
        await waitFor(() => expect(waitingRows()).toHaveLength(0))
        // Back in the list: it is so long since it was drawn that it is not remembered any more, and it arrives.
        act(() => { resetAbortedSends() })
        await waitFor(() => expect(waitingRows()).toHaveLength(1))
        expect(waitingRows()[0]).toHaveAttribute('data-berry-local-send', 'true')
    })

    it('cancel asks the hub to drop it, and the row goes', async () => {
        ingestIncomingMessages(sid, [serverRow()])
        mount()
        rowAction('take this', 'queuedMessages.cancel')
        await waitFor(() => expect(mocks.cancelMessage).toHaveBeenCalledWith(sid, 'server-1', {}))
        expect(waitingRows()).toHaveLength(0)
        // Not a silent success: the hub's answer is said out loud.
        await waitFor(() => expect(mocks.addToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'queuedMessages.cancelled', sessionId: sid })))
    })

    it('says so, and keeps the row, when the hub could not cancel it', async () => {
        mocks.cancelMessage.mockRejectedValue(new Error('offline'))
        ingestIncomingMessages(sid, [serverRow()])
        mount()
        rowAction('take this', 'queuedMessages.cancel')
        await waitFor(() => expect(mocks.addToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'queuedMessages.cancelFailed', body: 'offline', sessionId: sid })))
        // useCancelQueuedMessage put it back, and its cancel is there for another try.
        const menu = within(screen.getByTestId('pending-row-menu-content'))
        await waitFor(() => expect(menu.getByRole('button', { name: 'queuedMessages.cancel' })).toBeEnabled())
    })

    it('says so, and puts the row back as one whose outcome is to be resolved, when the hub could not make out whether it cancelled it', async () => {
        // The hub asked the agent\'s side and was not answered in time (HTTP 200 `busy`): not a cancel that failed,
        // and not one that stood either.
        mocks.cancelMessage.mockResolvedValue({ status: 'busy', localId: 'local-1' })
        ingestIncomingMessages(sid, [serverRow()])
        mount()
        rowAction('take this', 'queuedMessages.cancel')
        await waitFor(() => expect(mocks.addToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'queuedMessages.cancelBusy', sessionId: sid })))
        await waitFor(() => expect(waitingRows()).toHaveLength(1))
        expect(statusOf('take this')).toHaveTextContent('queuedMessages.steerOutcomeUnknown')
    })

    it('says the cancel is unconfirmed, rather than that the message is cancelled, when the hub dropped its row with no agent side to ask', async () => {
        // The agent's socket was down (HTTP 200 `cancelled` with `unconfirmed: true`): the hub has no row of it any more,
        // but a wrapper that is alive may still hold the prompt and give it to the agent.
        mocks.cancelMessage.mockResolvedValue({ status: 'cancelled', localId: 'local-1', unconfirmed: true })
        ingestIncomingMessages(sid, [serverRow()])
        mount()
        rowAction('take this', 'queuedMessages.cancel')
        await waitFor(() => expect(mocks.addToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'queuedMessages.cancelledUnconfirmed', sessionId: sid })))
        expect(mocks.addToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'queuedMessages.cancelled' }))
        await waitFor(() => expect(waitingRows()).toHaveLength(0))
    })

    it('keeps a second busy cancel visible and unconfirmed', async () => {
        mocks.cancelMessage.mockResolvedValue({ status: 'busy', localId: 'local-1' })
        ingestIncomingMessages(sid, [{ ...serverRow(), deliveryState: 'indeterminate' }])
        mount()
        rowAction('take this', 'queuedMessages.cancel')
        await waitFor(() => expect(mocks.cancelMessage).toHaveBeenCalledWith(sid, 'server-1', {}))
        await act(async () => { await Promise.resolve(); await Promise.resolve() })
        expect(mocks.addToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'queuedMessages.cancelBusy' }))
        expect(waitingRows()).toHaveLength(1)
    })

    it('asks the hub when the request settled in the breath between the tap and the stop', async () => {
        // Nothing is left to abort, and the hub has not echoed the row yet: it is asked by the local id.
        const onCancelSending = vi.fn((): false => false)
        appendOptimisticMessage(sid, userRow('local-1', 'local-1', 'just landed', { seq: null, status: 'sending', originalText: 'just landed' }))
        mount({ onCancelSending })
        rowAction('just landed', 'queuedMessages.cancelSending')
        await waitFor(() => expect(mocks.cancelMessage).toHaveBeenCalledWith(sid, 'local-1', {}))
    })

    it('for a retry that was waiting for the wire, is not declared cancelled on the spot: the word is for the reconciler', () => {
        // This attempt never left the device; the request it repeats may still be on its way.
        const onCancelSending = vi.fn((): 'dropped-again' => {
            markSendAborted(sid, 'local-1')
            removeOptimisticMessage(sid, 'local-1')
            return 'dropped-again'
        })
        appendOptimisticMessage(sid, userRow('local-1', 'local-1', 'try again', { seq: null, status: 'sending', originalText: 'try again' }))
        mount({ onCancelSending })
        rowAction('try again', 'queuedMessages.cancelSending')
        expect(onCancelSending).toHaveBeenCalledWith('local-1')
        // Unlike one that never left the device, it is not declared cancelled on the spot: how it went
        // is the reconciler's to say, since the first request may be landing.
        expect(mocks.addToast).not.toHaveBeenCalled()
        expect(isSendAborted(sid, 'local-1')).toBe(true)
    })

    it('for a retry that was waiting for the wire and whose row the hub has not echoed, tells the hub at once by local id, and leaves the word to the reconciler', () => {
        // This attempt never left the device; the request it repeats may still be on its way.
        const onCancelSending = vi.fn((): 'dropped-again' => {
            markSendAborted(sid, 'local-1', { again: true })
            removeOptimisticMessage(sid, 'local-1')
            return 'dropped-again'
        })
        appendOptimisticMessage(sid, userRow('local-1', 'local-1', 'try again', { seq: null, status: 'sending', originalText: 'try again' }))
        mount({ onCancelSending })
        rowAction('try again', 'queuedMessages.cancelSending')
        expect(mocks.cancelMessage).toHaveBeenCalledWith(sid, 'local-1', { automatic: true })
        expect(mocks.addToast).not.toHaveBeenCalled()
        expect(isSendAborted(sid, 'local-1')).toBe(true)
    })

    it('for a row the hub echoed whose retry was waiting for the wire, cancels it on the hub as ever, says so, and goes on watching for the request it repeats', async () => {
        // The first request landed and its answer was lost; the retry never left this device. An earlier
        // request of it may be on its way all the same, so the hub's answer for this row is not the end.
        const onCancelSending = stoppedWaitingRetry()
        ingestIncomingMessages(sid, [{ ...serverRow('take this'), status: 'sending' }])
        mount({ onCancelSending })
        rowAction('take this', 'queuedMessages.cancelSending')
        await waitFor(() => expect(mocks.cancelMessage).toHaveBeenCalledWith(sid, 'server-1', {}))
        await waitFor(() => expect(mocks.addToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'queuedMessages.cancelled', sessionId: sid })))
        await waitFor(() => expect(listAbortedSends(sid)).toEqual(stillWatchedAs('cancelled')))
    })

    it('for a send that never left the device, says it is cancelled and asks nothing of the hub', () => {
        const onCancelSending = vi.fn((): 'dropped' => 'dropped')
        appendOptimisticMessage(sid, userRow('local-1', 'local-1', 'still queued here', { seq: null, status: 'sending', originalText: 'still queued here' }))
        mount({ onCancelSending })
        rowAction('still queued here', 'queuedMessages.cancelSending')
        expect(mocks.addToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'queuedMessages.cancelled', sessionId: sid }))
        expect(mocks.cancelMessage).not.toHaveBeenCalled()
    })

    it('says so when the agent took the message before the cancel arrived', async () => {
        mocks.cancelMessage.mockResolvedValue({
            status: 'invoked',
            message: { id: 'server-1', seq: null, localId: 'local-1', content: {}, createdAt: Date.now() - 1000, invokedAt: 9_500 },
        })
        ingestIncomingMessages(sid, [serverRow()])
        mount()
        rowAction('take this', 'queuedMessages.cancel')
        await waitFor(() => expect(mocks.addToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'queuedMessages.cancelTooLate', sessionId: sid })))
        // It was sent after all: it reads as a sent message, which the thread itself draws.
        expect(waitingRows()).toHaveLength(0)
    })

    it('stops on the device a send whose request is still on the wire, and tells the hub at once, by local id', async () => {
        const onCancelSending = vi.fn((): 'aborted' => 'aborted')
        appendOptimisticMessage(sid, userRow('local-1', 'local-1', 'stop this one', { seq: null, status: 'sending', originalText: 'stop this one' }))
        mount({ onCancelSending })
        expect(statusOf('stop this one')).toHaveTextContent('queuedMessages.sending')
        rowAction('stop this one', 'queuedMessages.cancelSending')
        expect(onCancelSending).toHaveBeenCalledWith('local-1')
        // The request may still land, or be about to: the hub hears of the cancel now, not at the
        // reconciler's first question. Its answer is not waited for; nothing is said here.
        expect(mocks.cancelMessage).toHaveBeenCalledWith(sid, 'local-1', { automatic: true })
        expect(mocks.addToast).not.toHaveBeenCalled()
    })

    it('tells the hub of a cancel on the wire even when the hub cannot answer, and says nothing of it', async () => {
        mocks.cancelMessage.mockRejectedValue(new Error('offline'))
        const onCancelSending = vi.fn((): 'aborted' => 'aborted')
        appendOptimisticMessage(sid, userRow('local-1', 'local-1', 'stop this one', { seq: null, status: 'sending', originalText: 'stop this one' }))
        mount({ onCancelSending })
        rowAction('stop this one', 'queuedMessages.cancelSending')
        await act(async () => { await Promise.resolve(); await Promise.resolve() })
        // The answer is the reconciler's to get in its own time: nothing is said here, and nothing is thrown.
        expect(mocks.cancelMessage).toHaveBeenCalledWith(sid, 'local-1', { automatic: true })
        expect(mocks.addToast).not.toHaveBeenCalled()
    })

    /** A send whose request is on the wire, with nothing typed for the next message. */
    const onTheWire = () => {
        appendOptimisticMessage(sid, userRow('local-1', 'local-1', 'said too soon', { seq: null, status: 'sending', originalText: 'said too soon' }))
        // What useSendMessage does for one on the wire: the row goes, and the abort is remembered.
        return vi.fn((): 'aborted' => {
            markSendAborted(sid, 'local-1')
            removeOptimisticMessage(sid, 'local-1')
            return 'aborted'
        })
    }

    /** The row the thread keeps for a message that was on the wire, by its text. */
    const keptRowOf = (text: string) => getMessageWindowState(sid).messages.find((message) => message.originalText === text)

    it('stops a send that is on the wire, and takes the text back once the hub has answered for the cancel', async () => {
        let answer!: (value: unknown) => void
        mocks.cancelMessage.mockReturnValue(new Promise((resolve) => { answer = resolve }))
        const onCancelSending = onTheWire()
        const onEdit = vi.fn()
        mount({ onCancelSending, onEdit })
        rowAction('said too soon', 'queuedMessages.edit')
        expect(onCancelSending).toHaveBeenCalledWith('local-1')
        // Asked of the hub at once, by local id, as the page's own request: a message the agent took
        // before this would have its text sent a second time.
        expect(mocks.cancelMessage).toHaveBeenCalledWith(sid, 'local-1', { automatic: true })
        // Not before the hub's word…
        expect(mocks.composerSetText).not.toHaveBeenCalled()
        // …and meanwhile the message is carried by the page: a reload in this window brings it back.
        expect(listSends(sid)).toHaveLength(1)
        await act(async () => { answer({ status: 'cancelled', localId: 'local-1' }) })
        // Handed back on it, and nothing left to carry.
        expect(mocks.composerSetText).toHaveBeenCalledWith('said too soon')
        expect(onEdit).toHaveBeenCalledWith({ text: 'said too soon', pendingSchedule: null })
        // The request was on the wire: the hub is told of the cancel at once, by local id.
        expect(mocks.cancelMessage).toHaveBeenCalledWith(sid, 'local-1', { automatic: true })
        expect(listSends(sid)).toEqual([])
    })

    it('and not when the hub says the agent had already taken it: the message is sent, and its row says so', async () => {
        mocks.cancelMessage.mockResolvedValue({ status: 'invoked', message: { id: 'server-1', seq: 7, localId: 'local-1', content: { role: 'user', content: { type: 'text', text: 'said too soon' } }, createdAt: Date.now() - 1000, invokedAt: 9_500 } })
        const onEdit = vi.fn()
        mount({ onCancelSending: onTheWire(), onEdit })
        rowAction('said too soon', 'queuedMessages.edit')
        await waitFor(() => expect(mocks.addToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'queuedMessages.editAlreadyInvoked', sessionId: sid })))
        // The text in the composer would send the message a second time.
        expect(mocks.composerSetText).not.toHaveBeenCalled()
        expect(onEdit).not.toHaveBeenCalled()
        // Sent after all: nothing of it is kept as not sent, and the hub's row is in the thread.
        expect(listSends(sid)).toEqual([])
        await waitFor(() => expect(getMessageWindowState(sid).messages.find((message) => message.id === 'server-1')).toMatchObject({ localId: 'local-1', invokedAt: 9_500, status: 'sent' }))
    })

    it('nor when the hub could not cancel it: the row is the user\'s to resolve, put back with its text as one whose outcome is unknown', async () => {
        mocks.cancelMessage.mockResolvedValue({ status: 'busy', localId: 'local-1' })
        const onEdit = vi.fn()
        mount({ onCancelSending: onTheWire(), onEdit })
        rowAction('said too soon', 'queuedMessages.edit')
        await waitFor(() => expect(mocks.addToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'queuedMessages.editBusyNotRestored', sessionId: sid })))
        expect(mocks.composerSetText).not.toHaveBeenCalled()
        expect(onEdit).not.toHaveBeenCalled()
        expect(keptRowOf('said too soon')).toMatchObject({ localId: 'local-1', deliveryState: 'indeterminate' })
        expect(listSends(sid)).toEqual([])
    })

    it('nor when the hub does not answer: the original request may still reach the agent, so the text stays out of the composer, and the message is kept as not sent', async () => {
        mocks.cancelMessage.mockRejectedValue(new Error('offline'))
        const onEdit = vi.fn()
        mount({ onCancelSending: onTheWire(), onEdit })
        rowAction('said too soon', 'queuedMessages.edit')
        await waitFor(() => expect(mocks.addToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'queuedMessages.editNotReachedKept', sessionId: sid })))
        expect(mocks.composerSetText).not.toHaveBeenCalled()
        expect(onEdit).not.toHaveBeenCalled()
        // In the thread as a failed row, with its text — to be edited from there.
        expect(keptRowOf('said too soon')).toMatchObject({ status: 'failed', originalText: 'said too soon' })
        // The abort is remembered: the reconciler has the send.
        expect(isSendAborted(sid, 'local-1')).toBe(true)
        // Whether the original went out is not known yet: the copy is not to be sent again meanwhile.
        expect(sendIsAwaitingCancel(sid, listSends(sid)[0]!.input.localId)).toBe(true)
    })

    it('keeps the message as not sent when a draft is typed while the hub is being asked: the draft is the user\'s, and the user is told where the message is', async () => {
        let answer!: (value: unknown) => void
        mocks.cancelMessage.mockReturnValue(new Promise((resolve) => { answer = resolve }))
        const onEdit = vi.fn()
        mount({ onCancelSending: onTheWire(), onEdit })
        rowAction('said too soon', 'queuedMessages.edit')
        mocks.composerText = 'the next message, half typed'
        await act(async () => { answer({ status: 'cancelled', localId: 'local-1' }) })
        expect(mocks.composerSetText).not.toHaveBeenCalled()
        expect(onEdit).not.toHaveBeenCalled()
        expect(keptRowOf('said too soon')).toMatchObject({ status: 'failed', originalText: 'said too soon' })
        expect(mocks.addToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'queuedMessages.editKeptAsUnsent', sessionId: sid }))
        // The hub said the cancel stands: the copy may be sent again or edited.
        expect(sendIsAwaitingCancel(sid, listSends(sid)[0]!.input.localId)).toBe(false)
        // Not said to have been left in place: it was not.
        expect(mocks.addToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'queuedMessages.editDraftKept' }))
    })

    it('keeps the message as not sent when the chat is left while the hub is being asked: the page that opens the chat again brings its row back', async () => {
        let answer!: (value: unknown) => void
        mocks.cancelMessage.mockReturnValue(new Promise((resolve) => { answer = resolve }))
        const view = mount({ onCancelSending: onTheWire(), onEdit: vi.fn() })
        rowAction('said too soon', 'queuedMessages.edit')
        view.unmount()
        await act(async () => { answer({ status: 'cancelled', localId: 'local-1' }) })
        // Nobody is there to be told; the message is kept all the same.
        expect(listSends(sid)).toEqual([expect.objectContaining({ input: expect.objectContaining({ text: 'said too soon' }), failed: expect.any(String) })])
    })

    it('keeps the message as not sent when the hub does not answer in time', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true })
        try {
            // A request that hangs.
            mocks.cancelMessage.mockReturnValue(new Promise(() => {}))
            const onEdit = vi.fn()
            mount({ onCancelSending: onTheWire(), onEdit })
            rowAction('said too soon', 'queuedMessages.edit')
            await vi.advanceTimersByTimeAsync(9_000)
            expect(mocks.composerSetText).not.toHaveBeenCalled()
            expect(keptRowOf('said too soon')).toMatchObject({ status: 'failed', originalText: 'said too soon' })
            expect(mocks.addToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'queuedMessages.editNotReachedKept', sessionId: sid }))
        } finally {
            vi.useRealTimers()
        }
    })

    it('leaves alone a composer that holds a file picked for the next message', () => {
        // Nothing is typed yet, but a file is waiting there for the follow-up.
        const onCancelSending = vi.fn((): 'aborted' => 'aborted')
        appendOptimisticMessage(sid, userRow('local-1', 'local-1', 'said too soon', { seq: null, status: 'sending', originalText: 'said too soon' }))
        mocks.composerAttachments = [{ id: 'file-1' }]
        const onEdit = vi.fn()
        mount({ onCancelSending, onEdit })
        rowAction('said too soon', 'queuedMessages.edit')
        expect(onCancelSending).not.toHaveBeenCalled()
        expect(mocks.composerSetText).not.toHaveBeenCalled()
        expect(onEdit).not.toHaveBeenCalled()
        expect(mocks.addToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'queuedMessages.editDraftKept', sessionId: sid }))
    })

    it('cancels on the hub a send whose request is still out but that the hub already has, stopping the request here first', async () => {
        const onCancelSending = vi.fn((): 'aborted' => 'aborted')
        ingestIncomingMessages(sid, [{ ...serverRow(), status: 'sending' }])
        mount({ onCancelSending })
        rowAction('take this', 'queuedMessages.cancelSending')
        await waitFor(() => expect(mocks.cancelMessage).toHaveBeenCalledWith(sid, 'server-1', {}))
        // The request still out is stopped, so that it cannot be retried behind the cancel; the
        // hub's answer settles it, and nothing is left for the reconciler to ask.
        expect(onCancelSending).toHaveBeenCalledWith('local-1')
        await waitFor(() => expect(isSendAborted(sid, 'local-1')).toBe(false))
    })

    it('takes the text back into the composer to edit it, once the hub has dropped the message', async () => {
        const onEdit = vi.fn()
        ingestIncomingMessages(sid, [serverRow('said too soon')])
        mount({ onEdit })
        rowAction('said too soon', 'queuedMessages.edit')
        await waitFor(() => expect(mocks.composerSetText).toHaveBeenCalledWith('said too soon'))
        expect(mocks.cancelMessage).toHaveBeenCalledWith(sid, 'server-1', {})
        expect(onEdit).toHaveBeenCalledWith({ text: 'said too soon', pendingSchedule: null })
        expect(waitingRows()).toHaveLength(0)
    })

    it('labels a prompt a task sent and offers only to skip it', () => {
        ingestIncomingMessages(sid, [serverRow('the task\'s prompt', 'berry-task:task-1:2')])
        mount()
        expect(screen.getByText('queuedMessages.fromTask')).toBeTruthy()
        const menu = menuOf("the task's prompt")
        expect(menu.getByRole('button', { name: 'queuedMessages.skipTaskPrompt' })).toBeTruthy()
        expect(menu.queryByRole('button', { name: 'queuedMessages.edit' })).toBeNull()
    })

    it('stops on the device a retry waiting behind another send before the hub is asked to drop its row, then hands the text back', async () => {
        // The first request failed after the hub had it, Retry was tapped while another send held the wire,
        // and the hub's echo of the first has turned up since: the row is the hub's, and a retry waits here.
        const onCancelSending = vi.fn((): 'dropped' => {
            removeOptimisticMessage(sid, 'local-1')
            return 'dropped'
        })
        const onEdit = vi.fn()
        ingestIncomingMessages(sid, [{ ...serverRow('try again'), status: 'sending' }])
        mount({ onCancelSending, onEdit })
        rowAction('try again', 'queuedMessages.edit')
        await waitFor(() => expect(mocks.composerSetText).toHaveBeenCalledWith('try again'))
        expect(onCancelSending).toHaveBeenCalledWith('local-1')
        // Stopped before the hub was asked: left until after, it would go out once the hub's row is gone.
        expect(onCancelSending.mock.invocationCallOrder[0]).toBeLessThan(mocks.cancelMessage.mock.invocationCallOrder[0])
        expect(mocks.cancelMessage).toHaveBeenCalledWith(sid, 'server-1', {})
        expect(onEdit).toHaveBeenCalledWith({ text: 'try again', pendingSchedule: null })
    })

    it('stops a request that is back on the wire too, and once the hub has answered for its row nothing is left for the reconciler to ask', async () => {
        const onCancelSending = vi.fn((): 'aborted' => {
            // What useSendMessage does for one on the wire: the row goes, and the abort is remembered.
            markSendAborted(sid, 'local-1')
            removeOptimisticMessage(sid, 'local-1')
            return 'aborted'
        })
        const onEdit = vi.fn()
        let answer!: (value: unknown) => void
        mocks.cancelMessage.mockReturnValue(new Promise((resolve) => { answer = resolve }))
        ingestIncomingMessages(sid, [{ ...serverRow('try again'), status: 'sending' }])
        mount({ onCancelSending, onEdit })
        rowAction('try again', 'queuedMessages.edit')
        await waitFor(() => expect(mocks.cancelMessage).toHaveBeenCalledWith(sid, 'server-1', {}))
        expect(onCancelSending.mock.invocationCallOrder[0]).toBeLessThan(mocks.cancelMessage.mock.invocationCallOrder[0])
        // The request is stopped, and the abort is remembered until the hub has answered for its row.
        expect(isSendAborted(sid, 'local-1')).toBe(true)
        answer({ status: 'cancelled', localId: 'local-1' })
        await waitFor(() => expect(isSendAborted(sid, 'local-1')).toBe(false))
        await waitFor(() => expect(onEdit).toHaveBeenCalledWith({ text: 'try again', pendingSchedule: null }))
    })

    it('keeps asking the hub about a request sent again that was on the wire, though the row the hub holds is cancelled', async () => {
        // A retry of the message was out when Cancel was tapped: it may still land once the hub's row is gone,
        // so what becomes of it is the reconciler's to settle, and its entry stays.
        const onCancelSending = vi.fn((): 'aborted-again' => {
            markSendAborted(sid, 'local-1')
            removeOptimisticMessage(sid, 'local-1')
            return 'aborted-again'
        })
        ingestIncomingMessages(sid, [{ ...serverRow('try again'), status: 'sending' }])
        mount({ onCancelSending })
        rowAction('try again', 'queuedMessages.cancelSending')
        await waitFor(() => expect(mocks.cancelMessage).toHaveBeenCalledWith(sid, 'server-1', {}))
        await waitFor(() => expect(mocks.addToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'queuedMessages.cancelled', sessionId: sid })))
        expect(isSendAborted(sid, 'local-1')).toBe(true)
    })

    it('on edit, hands the text back once the hub has answered for the row of a retry that was only waiting here, and goes on watching without another word', async () => {
        // The first request failed after the hub had it, Retry was tapped while another send held the wire, and
        // the hub's echo has turned up since. The retry never left this device, but what the hub said of the row
        // is kept with the remembered cancel: it goes on being watched, and is not told of again as news.
        const onEdit = vi.fn()
        ingestIncomingMessages(sid, [{ ...serverRow('try again'), status: 'sending' }])
        mount({ onCancelSending: stoppedWaitingRetry(), onEdit })
        rowAction('try again', 'queuedMessages.edit')
        await waitFor(() => expect(mocks.composerSetText).toHaveBeenCalledWith('try again'))
        expect(mocks.cancelMessage).toHaveBeenCalledWith(sid, 'server-1', {})
        await waitFor(() => expect(listAbortedSends(sid)).toEqual(stillWatchedAs('cancelled')))
        expect(onEdit).toHaveBeenCalledWith({ text: 'try again', pendingSchedule: null })
    })

    it('on edit, keeps the remembered cancel to the reconciler while the hub has not answered for the row', async () => {
        mocks.cancelMessage.mockRejectedValue(new Error('offline'))
        ingestIncomingMessages(sid, [{ ...serverRow('try again'), status: 'sending' }])
        mount({ onCancelSending: stoppedWaitingRetry() })
        rowAction('try again', 'queuedMessages.edit')
        await waitFor(() => expect(mocks.addToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'queuedMessages.cancelFailed' })))
        // Nothing is handed back, and the entry stays: asked about again, until the hub has answered.
        expect(mocks.composerSetText).not.toHaveBeenCalled()
        expect(isSendAborted(sid, 'local-1')).toBe(true)
    })

    it('keeps the settled row\'s footprint: the bubble holds only its words, and under it one actions row where the time will be, so being taken moves nothing', () => {
        ingestIncomingMessages(sid, [serverRow('这是一条很长很长的消息，发出去的时候还在路上，看它旁边的按钮会不会把它挤窄')])
        mount()
        const message = screen.getByText(/这是一条很长很长的消息/).closest<HTMLElement>('[data-berry-pending-row]')!
        const bubble = message.querySelector<HTMLElement>('.happy-user-bubble')!
        // The bubble holds its words and nothing of what is becoming of them: no state line inside
        // it, no buttons — the settled message's bubble is this same shape.
        expect(within(bubble).queryByTestId('user-send-line')).toBeNull()
        expect(within(bubble).queryByTestId('user-send-cancel')).toBeNull()
        expect(within(bubble).queryByRole('button')).toBeNull()
        // The row is the settled message's shape: the bubble, then one actions row under it — the
        // margin, height and alignment of the row the message's time and actions take once it is
        // taken (MessageActions; see UserMessage.test.tsx for the settled row's own footprint).
        expect(message.children).toHaveLength(2)
        const footer = message.querySelector<HTMLElement>('[data-berry-pending-footer]')!
        expect(message.lastElementChild).toBe(footer)
        expect(footer.className.split(/\s+/)).toEqual(['mt-1', 'flex', 'h-5', 'items-center', 'gap-1', 'justify-end'])
        // Status is left of the bubble, with no delivery sentence in the footer.
        const indicator = within(message).getByTestId('user-send-status')
        expect(bubble.previousElementSibling).toBe(indicator)
        expect(indicator.querySelector('svg')).toHaveClass('animate-spin')
        expect(within(indicator).getByRole('status')).toHaveClass('sr-only')
        expect(within(footer).queryByTestId('user-send-status')).toBeNull()
        expect(indicator.className.split(/\s+/)).toContain('text-[var(--app-hint)]')
        expect(within(footer).getByTestId('pending-row-menu')).toHaveAttribute('aria-label', 'queuedMessages.rowActions')
        expect(message.querySelectorAll('button')).toHaveLength(1)
    })

    it('keeps every action of the row behind its menu, gated as the pending panel\'s rows gate them', () => {
        ingestIncomingMessages(sid, [serverRow()])
        mount()
        const menu = menuOf('take this')
        // The hub has this row: it can be sent now, its text taken back, and it can be cancelled
        // there — the same things the panel's row for it offers, opened on purpose from the thread.
        expect(menu.getByRole('button', { name: 'queuedMessages.deliverNow' })).toBeEnabled()
        expect(menu.getByRole('button', { name: 'queuedMessages.edit' })).toBeEnabled()
        expect(menu.getByTestId('user-send-cancel')).toBeEnabled()
    })

    it('offers the optimistic cancellation from the menu while the request is still this device\'s, and only then', () => {
        const onCancelSending = vi.fn((): 'aborted' => 'aborted')
        appendOptimisticMessage(sid, userRow('local-1', 'local-1', 'still on the wire', { seq: null, status: 'sending', originalText: 'still on the wire' }))
        mount({ onCancelSending })
        // Nothing of the row says Cancel sending in its footprint; the menu does, and it is enabled:
        // the request has not reached the hub, so it is stopped here.
        const menu = menuOf('still on the wire')
        const cancel = menu.getByRole('button', { name: 'queuedMessages.cancelSending' })
        expect(cancel).toBeEnabled()
        fireEvent.click(cancel)
        expect(onCancelSending).toHaveBeenCalledWith('local-1')
    })

    it('shows the attachments of a message on its way', () => {
        ingestIncomingMessages(sid, [{
            ...serverRow('look at this'),
            content: {
                role: 'user',
                content: {
                    type: 'text', text: 'look at this',
                    attachments: [{ id: 'a1', filename: 'shot.png', mimeType: 'image/png', size: 10, path: '/tmp/shot.png' }],
                },
            },
        }])
        mount()
        expect(screen.getByTestId('attachments')).toHaveTextContent('shot.png')
    })
})
