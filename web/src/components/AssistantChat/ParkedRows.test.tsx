import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { SESSION_TASK_MESSAGE_LOCAL_ID_PREFIX } from '@berry/protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import type { DecryptedMessage } from '@/types/api'
import { PARKED_AFTER_MS, noteStopped, resetParkedMessages } from '@/lib/parked-messages'
import { resetWaitingPlacement } from '@/lib/pending-messages'
import { noteStreamEnded, noteStreamHandshake, noteStreamOpened, resetStreamLive } from '@/lib/streamLive'
import { PendingPanelHost } from './PendingPanel'
import { PendingUserMessages } from './PendingUserMessages'
import { QueuedMessageActionsProvider, useOptionalQueuedMessageActions, type QueuedMessageActions } from './queuedMessageActions'

const mocks = vi.hoisted(() => ({
    messageWindowState: { messages: [] as unknown[] },
    /** The rows' actions, as read from inside their provider. */
    actions: null as QueuedMessageActions | null,
}))

vi.mock('@assistant-ui/react', () => ({
    useAui: () => ({
        composer: () => ({ getState: () => ({ text: '' }), setText: () => {} }),
    }),
    useAuiState: (selector: (state: unknown) => unknown) => selector({ composer: { text: '' } }),
}))
vi.mock('@/lib/message-window-store', () => ({
    getMessageWindowState: () => mocks.messageWindowState,
    subscribeMessageWindow: () => () => {},
}))
vi.mock('@/lib/use-translation', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@/lib/toast-context', () => ({ useToast: () => ({ addToast: vi.fn() }) }))
vi.mock('./messages/MessageAttachments', () => ({ MessageAttachments: () => null }))
vi.mock('@/components/LazyRainbowText', () => ({
    LazyRainbowText: ({ text }: { text: string }) => <span>{text}</span>,
}))

function row(localId: string): DecryptedMessage {
    return {
        id: `server-${localId}`,
        localId,
        createdAt: Date.now(),
        seq: 1,
        invokedAt: null,
        status: 'queued',
        content: { role: 'user', content: { type: 'text', text: `Text of ${localId}` } },
    } as unknown as DecryptedMessage
}

/** Both places a waiting row lives: the thread, for the first in line while the agent is free, and the panel for the rest. */
function Rows(props: { api: ApiClient | null; sessionOffline?: boolean; resumeSession?: (sessionId: string) => Promise<string> }) {
    const actions = useOptionalQueuedMessageActions()
    mocks.actions = actions
    return (
        <>
            <PendingPanelHost api={null} sessionId="session-1" agentBusy={false} open onOpenChange={() => {}} />
            <PendingUserMessages sessionId="session-1" agentBusy={false} />
        </>
    )
}

function setup(messages: DecryptedMessage[], options: { sessionOffline?: boolean; resumeSession?: (sessionId: string) => Promise<string> } = {}) {
    mocks.messageWindowState = { messages }
    const deliverQueuedMessageNow = vi.fn().mockResolvedValue({ status: 'delivered', localId: 'x' })
    const resumeSession = vi.fn().mockResolvedValue('session-1')
    const api = { deliverQueuedMessageNow } as unknown as ApiClient
    const view = render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { mutations: { retry: false } } })}>
            <QueuedMessageActionsProvider
                api={api}
                sessionId="session-1"
                pendingSchedule={null}
                pendingScheduleRevision={0}
                deliveryActive={false}
                sessionOffline={options.sessionOffline}
                resumeSession={options.resumeSession === undefined ? resumeSession : options.resumeSession}
            >
                <Rows api={api} sessionOffline={options.sessionOffline} resumeSession={resumeSession} />
            </QueuedMessageActionsProvider>
        </QueryClientProvider>
    )
    return { ...view, deliverQueuedMessageNow, resumeSession }
}

/** The panel (the drawer), named so the row's own open menu (also a dialog) is not it. */
const panel = () => screen.getByRole('dialog', { name: 'pendingPanel.title' })
const threadRow = () => document.querySelector('[data-berry-pending-row="true"]') as HTMLElement
/** The thread's row keeps its actions behind its menu: open it, and its buttons are read there. */
const threadMenu = () => {
    fireEvent.click(within(threadRow()).getByTestId('pending-row-menu'))
    return within(screen.getByTestId('pending-row-menu-content'))
}

describe('a parked row', () => {
    beforeEach(() => {
        resetWaitingPlacement()
        resetParkedMessages()
        resetStreamLive()
    })
    afterEach(() => {
        vi.useRealTimers()
        resetStreamLive()
    })

    it('is "sending" with the arrow while it may still be on its way', () => {
        setup([row('a')])
        const line = threadRow()
        expect(within(line).getByTestId('user-send-status')).toHaveTextContent('queuedMessages.sending')
        const menu = threadMenu()
        expect(menu.getByRole('button', { name: 'queuedMessages.deliverNow' })).toBeTruthy()
        expect(menu.queryByTestId('user-send-parked-send')).toBeNull()
    })

    it('is parked the moment a stop leaves it there: it says so, in the thread and in the panel, and Send sends it', async () => {
        noteStopped('session-1', true)
        const { deliverQueuedMessageNow } = setup([row('a'), row('b')])

        const line = threadRow()
        expect(within(line).getByTestId('user-send-status')).toHaveTextContent('queuedMessages.parked')
        const menu = threadMenu()
        const threadSend = menu.getByTestId('user-send-parked-send')
        expect(threadSend).toHaveTextContent('queuedMessages.sendParked')
        // Edit and cancel are where they were
        expect(menu.getByRole('button', { name: 'queuedMessages.edit' })).toBeTruthy()
        expect(menu.getByTestId('user-send-cancel')).toBeTruthy()
        expect(menu.queryByRole('button', { name: 'queuedMessages.deliverNow' })).toBeNull()

        const panelRow = within(panel()).getByTestId('pending-panel-row')
        expect(panelRow).toHaveTextContent('queuedMessages.parked')
        expect(panelRow).not.toHaveTextContent('queuedMessages.waiting')
        const panelSend = within(panelRow).getByTestId('pending-row-parked-send')
        expect(panelSend).toHaveTextContent('queuedMessages.sendParked')

        await act(async () => { fireEvent.click(threadSend) })
        expect(deliverQueuedMessageNow).toHaveBeenCalledTimes(1)
        expect(deliverQueuedMessageNow).toHaveBeenCalledWith('session-1', 'server-a')
    })

    it('is parked once it has waited its time with the agent free, by the clock and not by a stop', () => {
        vi.useFakeTimers()
        vi.setSystemTime(1_000_000)
        setup([row('a')])
        expect(within(threadRow()).getByTestId('user-send-status')).toHaveTextContent('queuedMessages.sending')
        act(() => { vi.setSystemTime(1_000_000 + PARKED_AFTER_MS) })
        act(() => { vi.advanceTimersByTime(PARKED_AFTER_MS) })
        expect(within(threadRow()).getByTestId('user-send-status')).toHaveTextContent('queuedMessages.parked')
        expect(threadMenu().getByTestId('user-send-parked-send')).toHaveTextContent('queuedMessages.sendParked')
    })

    it('is not parked while the page has no stream up, though the agent is said to be free: that may be a word from before', () => {
        // The line dropped: the session as the page holds it says the agent is free, and the REST tail sync brings rows
        // without the events that say what became of them. The agent may be working on this very row.
        vi.useFakeTimers()
        vi.setSystemTime(1_000_000)
        noteStreamOpened()
        const stream = {}
        noteStreamHandshake(stream)
        noteStreamEnded(stream)
        setup([row('a')])
        act(() => { vi.setSystemTime(1_000_000 + PARKED_AFTER_MS) })
        act(() => { vi.advanceTimersByTime(PARKED_AFTER_MS * 2) })
        expect(within(threadRow()).getByTestId('user-send-status')).toHaveTextContent('queuedMessages.sending')
        expect(within(threadRow()).queryByTestId('user-send-parked-send')).toBeNull()

        // A stream's handshake lands: the agent's being free is the hub's word as of now, and the row is judged.
        act(() => { noteStreamHandshake(stream) })
        act(() => { vi.advanceTimersByTime(PARKED_AFTER_MS) })
        expect(within(threadRow()).getByTestId('user-send-status')).toHaveTextContent('queuedMessages.parked')
    })

    it('of a session that is offline is parked with no stream up as ever: nothing there is taking messages', () => {
        vi.useFakeTimers()
        noteStreamOpened()
        setup([row('a')], { sessionOffline: true })
        act(() => { vi.advanceTimersByTime(PARKED_AFTER_MS) })
        expect(within(threadRow()).getByTestId('user-send-status')).toHaveTextContent('queuedMessages.parked')
        expect(threadMenu().getByTestId('user-send-parked-send')).toHaveTextContent('queuedMessages.resumeAndSend')
    })

    it('of a session that is offline is sent by resuming the session', async () => {
        noteStopped('session-1', true)
        const { deliverQueuedMessageNow, resumeSession } = setup([row('a')], { sessionOffline: true })
        const send = threadMenu().getByTestId('user-send-parked-send')
        expect(send).toHaveTextContent('queuedMessages.resumeAndSend')
        await act(async () => { fireEvent.click(send) })
        expect(resumeSession).toHaveBeenCalledWith('session-1')
        expect(deliverQueuedMessageNow).not.toHaveBeenCalled()
    })

    it('is not what a prompt a task sent becomes', () => {
        noteStopped('session-1', true)
        setup([row(`${SESSION_TASK_MESSAGE_LOCAL_ID_PREFIX}task-1:1`), row('b')])
        const line = threadRow()
        expect(within(line).getByTestId('user-send-status')).not.toHaveTextContent('queuedMessages.parked')
        const menu = threadMenu()
        expect(menu.queryByTestId('user-send-parked-send')).toBeNull()
        expect(menu.getByRole('button', { name: 'queuedMessages.skipTaskPrompt' })).toBeTruthy()
    })

    it('is sent with the rest, one after the other, by what sends the queue after a stop', async () => {
        noteStopped('session-1', true)
        const { deliverQueuedMessageNow } = setup([row('a'), row('b')])
        expect(mocks.actions).not.toBeNull()
        await act(async () => {
            await mocks.actions!.deliverRows([row('b'), row('a')])
        })
        expect(deliverQueuedMessageNow.mock.calls).toEqual([['session-1', 'server-b'], ['session-1', 'server-a']])
    })
})
