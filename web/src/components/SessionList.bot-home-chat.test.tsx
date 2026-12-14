import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BotSummary } from '@berry/protocol'
import type { ApiClient } from '@/api/client'
import type { SessionSummary } from '@/types/api'
import { I18nProvider } from '@/lib/i18n-context'
import { en } from '@/lib/locales'
import { queryKeys } from '@/lib/query-keys'
import { ToastProvider, useToast, type Toast } from '@/lib/toast-context'
import { SessionList } from './SessionList'

afterEach(() => {
    cleanup()
    localStorage.clear()
    vi.restoreAllMocks()
})

function makeSession(overrides: Partial<SessionSummary> & { id: string }): SessionSummary {
    return {
        active: true, thinking: false, activeAt: 0, updatedAt: 1, metadata: { path: '/bots/app', name: `Title ${overrides.id}` },
        metadataVersion: 0, agentStateVersion: 0, todosUpdatedAt: 0, todoProgress: null,
        pendingRequestsCount: 0, pendingRequestKinds: [], pendingRequests: [], backgroundTaskCount: 0,
        futureScheduledMessageCount: 0, nextScheduledAt: null, activeTaskCount: 0, nextTaskRunAt: null, model: null, effort: null,
        attachedJob: null, attachedJobUpdatedAt: 0,
        ...overrides
    }
}

function bot(overrides: Partial<BotSummary> = {}): BotSummary {
    return {
        id: 'bot-1',
        name: 'Release manager',
        purpose: '',
        machineId: 'm1',
        homeDir: '~/.berry-bot/bots/release-manager',
        agent: 'claude',
        model: null,
        permissionMode: 'default',
        homeChatSessionId: 'home-1',
        state: 'active',
        lastError: null,
        createdAt: 1,
        updatedAt: 1,
        machineOnline: true,
        homeChatActive: false,
        counts: { needsYou: 0, working: 0, workers: 0 },
        ...overrides
    }
}

const HOME_CHAT: SessionSummary = makeSession({ id: 'home-1', metadata: { path: '/bots/app', name: 'Release manager' } })

let toasts: Toast[] = []
function ToastProbe() {
    toasts = useToast().toasts
    return null
}

function renderList(sessions: SessionSummary[], api: Hub, options: { selectedSessionId?: string | null } = {}) {
    toasts = []
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
    render(
        <QueryClientProvider client={client}>
            <ToastProvider>
                <I18nProvider>
                    <ToastProbe />
                    <SessionList sessions={sessions} selectedSessionId={options.selectedSessionId ?? null} onSelect={vi.fn()}
                        onNewSession={vi.fn()} onRefresh={vi.fn()} isLoading={false} renderHeader={false}
                        api={api as unknown as ApiClient} />
                </I18nProvider>
            </ToastProvider>
        </QueryClientProvider>
    )
    return client
}

/** A conversation's own row, apart from the bot's row in the bots block that carries the same name. */
function row(sessionId: string): HTMLElement {
    const element = document.querySelector(`[data-session-row-id="${sessionId}"]`)
    if (!element) throw new Error(`No row for ${sessionId}`)
    return element as HTMLElement
}

/** The rows guard a bot's conversation only once they know the bots; so does the test. */
async function botsKnown(client: QueryClient) {
    await waitFor(() => expect(client.getQueryData<{ bots: BotSummary[] }>(queryKeys.bots)?.bots).toBeDefined())
}

const archiveWarning = en['session.botHomeChat.archiveWarning'].replace('{bot}', 'Release manager')
const deleteWarning = en['session.botHomeChat.deleteWarning'].replace('{bot}', 'Release manager')

function hubWith(bots: BotSummary[], options: { deleteBot?: () => Promise<void>; archiveSession?: () => Promise<void> } = {}) {
    return {
        listBots: vi.fn(async () => ({ bots })),
        deleteBot: vi.fn(async (): Promise<{ ok: true }> => {
            if (options.deleteBot) await options.deleteBot()
            return { ok: true }
        }),
        archiveSession: vi.fn(options.archiveSession ?? (async () => {})),
        deleteSession: vi.fn(async () => {})
    }
}
type Hub = ReturnType<typeof hubWith>

describe('session row: a bot lives in its home chat', () => {
    it('the hover archive of a live bot’s conversation asks first and names the bot; confirming archives the conversation, then the bot', async () => {
        const api = hubWith([bot()])
        const client = renderList([HOME_CHAT], api)
        await botsKnown(client)

        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
        // Not the one-click archive: the question names the bot that lives here.
        expect(screen.getByRole('dialog', { name: 'Archive Session' })).toBeInTheDocument()
        expect(screen.getByText(`${en['dialog.archive.description'].replace('{name}', 'Release manager')} ${archiveWarning}`)).toBeInTheDocument()
        expect(api.archiveSession).not.toHaveBeenCalled()
        expect(api.deleteBot).not.toHaveBeenCalled()

        // Backing out leaves everything as it was.
        fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }))
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
        expect(api.archiveSession).not.toHaveBeenCalled()
        expect(api.deleteBot).not.toHaveBeenCalled()

        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
        fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Archive' }))
        await waitFor(() => expect(api.deleteBot).toHaveBeenCalledWith('bot-1'))
        expect(api.archiveSession).toHaveBeenCalledWith('home-1')
        // The conversation first; only once it is gone does the bot go with it.
        expect(api.archiveSession.mock.invocationCallOrder[0]).toBeLessThan(api.deleteBot.mock.invocationCallOrder[0]!)
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
        expect(toasts).toEqual([])
    })

    it('keeps the window on its progress copy, with the button held, until the bot is archived too', async () => {
        let finishBot!: () => void
        const api = hubWith([bot()], { deleteBot: () => new Promise<void>((resolve) => { finishBot = resolve }) })
        const client = renderList([HOME_CHAT], api)
        await botsKnown(client)

        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
        fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Archive' }))
        await waitFor(() => expect(api.deleteBot).toHaveBeenCalledOnce())
        // The conversation is archived and the bot request is out: nothing can be confirmed a second time.
        expect(within(screen.getByRole('dialog')).getByRole('button', { name: /Confirming|Archiving/ })).toBeDisabled()
        await act(async () => finishBot())
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    })

    it('a bot the hub would not archive is said in a toast; the archive that succeeded is not turned into a failure', async () => {
        const api = hubWith([bot()], { deleteBot: async () => { throw new Error('bot is busy') } })
        const client = renderList([HOME_CHAT], api)
        await botsKnown(client)

        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
        fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Archive' }))
        await waitFor(() => expect(toasts.map((toast) => `${toast.title} ${toast.body}`)).toEqual([`${en['bots.ledger.archiveFailed']} Release manager`]))
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
        expect(api.archiveSession).toHaveBeenCalledOnce()
        expect(screen.queryByText('bot is busy')).toBeNull()
    })

    it('deleting a live bot’s conversation from the row menu names the bot, then archives the bot with it', async () => {
        const api = hubWith([bot()])
        // A stopped conversation is the one a row offers to delete.
        const client = renderList([{ ...HOME_CHAT, active: false }], api, { selectedSessionId: 'home-1' })
        await botsKnown(client)

        fireEvent.contextMenu(within(row('home-1')).getByRole('button', { name: /Release manager/ }))
        fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }))
        const dialog = screen.getByRole('dialog')
        expect(within(dialog).getByText(`${en['dialog.delete.description'].replace('{name}', 'Release manager')} ${deleteWarning}`)).toBeInTheDocument()
        expect(api.deleteSession).not.toHaveBeenCalled()

        fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))
        await waitFor(() => expect(api.deleteBot).toHaveBeenCalledWith('bot-1'))
        expect(api.deleteSession).toHaveBeenCalledWith('home-1')
        expect(api.deleteSession.mock.invocationCallOrder[0]).toBeLessThan(api.deleteBot.mock.invocationCallOrder[0]!)
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    })

    it.each([
        ['an ordinary conversation', [bot()], makeSession({ id: 'plain', metadata: { path: '/bots/app', name: 'Plain chat' } })],
        // The bot already failed: its conversation is an ordinary session, and nothing is archived with it.
        ['what was a failed bot’s conversation', [bot({ state: 'failed', homeChatSessionId: 'home-1' })], HOME_CHAT]
    ])('%s still archives in one click, and no bot is touched', async (_label, bots, session) => {
        const api = hubWith(bots)
        const client = renderList([session], api)
        await botsKnown(client)

        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
        await waitFor(() => expect(api.archiveSession).toHaveBeenCalledWith(session.id))
        expect(screen.queryByRole('dialog')).toBeNull()
        expect(api.deleteBot).not.toHaveBeenCalled()
    })

    it('an ordinary conversation deletes as before, with no bot archived', async () => {
        const api = hubWith([bot()])
        const client = renderList([makeSession({ id: 'plain', active: false, metadata: { path: '/bots/app', name: 'Plain chat' } })], api, { selectedSessionId: 'plain' })
        await botsKnown(client)

        fireEvent.contextMenu(within(row('plain')).getByRole('button', { name: /Plain chat/ }))
        fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }))
        expect(within(screen.getByRole('dialog')).getByText(en['dialog.delete.description'].replace('{name}', 'Plain chat'))).toBeInTheDocument()
        fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }))
        await waitFor(() => expect(api.deleteSession).toHaveBeenCalledWith('plain'))
        expect(api.deleteBot).not.toHaveBeenCalled()
    })
})

describe('project group: Archive all', () => {
    const inProject = (id: string, name: string) => makeSession({ id, metadata: { path: '/bots/proj', name } })

    it('leaves a live bot’s conversation out: of the count in the window and of the requests', async () => {
        const api = hubWith([bot({ homeChatSessionId: 'home-1' })])
        const client = renderList([inProject('home-1', 'Release manager'), inProject('plain', 'Plain chat')], api)
        await botsKnown(client)

        fireEvent.contextMenu(screen.getByTitle('/bots/proj'))
        fireEvent.click(screen.getByRole('menuitem', { name: 'Archive all' }))
        expect(screen.getByText('Archive 1 sessions in "bots/proj"?')).toBeInTheDocument()
        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))

        await waitFor(() => expect(api.archiveSession).toHaveBeenCalledOnce())
        expect(api.archiveSession).toHaveBeenCalledWith('plain')
    })

    it('offers nothing when the live bot’s conversation is all the project has', async () => {
        const api = hubWith([bot()])
        const client = renderList([inProject('home-1', 'Release manager')], api)
        await botsKnown(client)

        fireEvent.contextMenu(screen.getByTitle('/bots/proj'))
        expect(screen.getByRole('menuitem', { name: 'Copy path' })).toBeInTheDocument()
        expect(screen.queryByRole('menuitem', { name: 'Archive all' })).toBeNull()
    })

    it('still archives what was a failed bot’s conversation', async () => {
        const api = hubWith([bot({ state: 'failed', homeChatSessionId: 'home-1' })])
        const client = renderList([inProject('home-1', 'Release manager'), inProject('plain', 'Plain chat')], api)
        await botsKnown(client)

        fireEvent.contextMenu(screen.getByTitle('/bots/proj'))
        fireEvent.click(screen.getByRole('menuitem', { name: 'Archive all' }))
        expect(screen.getByText('Archive 2 sessions in "bots/proj"?')).toBeInTheDocument()
        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))

        await waitFor(() => expect(api.archiveSession).toHaveBeenCalledTimes(2))
    })
})
