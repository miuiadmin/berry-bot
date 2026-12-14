import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BotSummary } from '@berry/protocol'
import type { Session } from '@/types/api'
import type { ApiClient } from '@/api/client'
import { SessionHeader } from './SessionHeader'
import { ToastProvider } from '@/lib/toast-context'
import { I18nProvider } from '@/lib/i18n-context'
import { en } from '@/lib/locales'
import { queryKeys } from '@/lib/query-keys'

afterEach(() => { cleanup(); localStorage.clear() })

const HOME_CHAT = 'header-home'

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
        homeChatSessionId: HOME_CHAT,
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

function session(id: string, name: string): Session {
    return { id, namespace: 'default', seq: 0, createdAt: 0, updatedAt: 0,
        active: true, activeAt: 0, metadata: { flavor: 'claude', path: '/bots/release-manager', host: 'test', name }, metadataVersion: 0,
        agentState: null, agentStateVersion: 0, thinking: false, thinkingAt: 0, model: null,
        modelReasoningEffort: null, effort: null, serviceTier: null }
}

function setup(current: Session, bots: BotSummary[]) {
    const api = {
        archiveSession: vi.fn(async () => {}),
        deleteSession: vi.fn(async () => {}),
        deleteBot: vi.fn(async () => ({ ok: true as const })),
        listBots: vi.fn(async () => ({ bots })),
        getMachines: vi.fn(async () => ({ machines: [] })),
        getScratchlist: vi.fn(async () => ({ entries: [] }))
    }
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
    render(<QueryClientProvider client={client}><ToastProvider><I18nProvider>
        <SessionHeader session={current} api={api as unknown as ApiClient} onBack={vi.fn()} />
    </I18nProvider></ToastProvider></QueryClientProvider>)
    return { api, client }
}

/** The header guards a bot's conversation only once it knows the bots; so does the test. */
async function botsKnown(client: QueryClient) {
    await waitFor(() => expect(client.getQueryData<{ bots: BotSummary[] }>(queryKeys.bots)?.bots).toBeDefined())
}

const archiveWarning = en['session.botHomeChat.archiveWarning'].replace('{bot}', 'Release manager')
const deleteWarning = en['session.botHomeChat.deleteWarning'].replace('{bot}', 'Release manager')

describe('SessionHeader: a bot lives in its home chat', () => {
    it('archiving the conversation names the bot in the confirmation, then archives the bot with it', async () => {
        const { api, client } = setup(session(HOME_CHAT, 'Release manager'), [bot()])
        await botsKnown(client)

        fireEvent.click(screen.getByTitle('More actions'))
        fireEvent.click(screen.getByRole('menuitem', { name: 'Archive' }))
        expect(within(screen.getByRole('dialog')).getByText(archiveWarning, { exact: false })).toBeInTheDocument()
        expect(api.archiveSession).not.toHaveBeenCalled()

        fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Archive' }))
        await waitFor(() => expect(api.deleteBot).toHaveBeenCalledWith('bot-1'))
        expect(api.archiveSession).toHaveBeenCalledWith(HOME_CHAT)
        expect(api.archiveSession.mock.invocationCallOrder[0]).toBeLessThan(api.deleteBot.mock.invocationCallOrder[0]!)
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    })

    it('deleting the conversation names the bot in the confirmation, then archives the bot with it', async () => {
        // A stopped conversation is the one the header offers to delete.
        const { api, client } = setup({ ...session(HOME_CHAT, 'Release manager'), active: false }, [bot()])
        await botsKnown(client)

        fireEvent.click(screen.getByTitle('More actions'))
        fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }))
        const dialog = screen.getByRole('dialog')
        expect(within(dialog).getByText(deleteWarning, { exact: false })).toBeInTheDocument()
        expect(api.deleteSession).not.toHaveBeenCalled()

        fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))
        await waitFor(() => expect(api.deleteBot).toHaveBeenCalledWith('bot-1'))
        expect(api.deleteSession).toHaveBeenCalledWith(HOME_CHAT)
        expect(api.deleteSession.mock.invocationCallOrder[0]).toBeLessThan(api.deleteBot.mock.invocationCallOrder[0]!)
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    })

    it.each([
        ['an ordinary conversation', 'some-other-session', [bot()]],
        // The bot already failed: its conversation is an ordinary session, and nothing is archived with it.
        ['what was a failed bot’s conversation', HOME_CHAT, [bot({ state: 'failed' })]]
    ])('%s is archived as before, with no bot named or archived', async (_label, sessionId, bots) => {
        const { api, client } = setup(session(sessionId, 'Release manager'), bots)
        await botsKnown(client)

        fireEvent.click(screen.getByTitle('More actions'))
        fireEvent.click(screen.getByRole('menuitem', { name: 'Archive' }))
        expect(screen.queryByText(archiveWarning, { exact: false })).toBeNull()
        fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Archive' }))
        await waitFor(() => expect(api.archiveSession).toHaveBeenCalledWith(sessionId))
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
        expect(api.deleteBot).not.toHaveBeenCalled()
    })

    it.each([
        ['an ordinary conversation', 'some-other-session', [bot()]],
        ['what was a failed bot’s conversation', HOME_CHAT, [bot({ state: 'failed' })]]
    ])('%s is deleted as before, with no bot named or archived', async (_label, sessionId, bots) => {
        const { api, client } = setup({ ...session(sessionId, 'Release manager'), active: false }, bots)
        await botsKnown(client)

        fireEvent.click(screen.getByTitle('More actions'))
        fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }))
        expect(screen.queryByText(deleteWarning, { exact: false })).toBeNull()
        fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }))
        await waitFor(() => expect(api.deleteSession).toHaveBeenCalledWith(sessionId))
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
        expect(api.deleteBot).not.toHaveBeenCalled()
    })
})
