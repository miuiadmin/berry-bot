import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionHeader } from './SessionHeader'
import { HubClock } from '@/lib/hubClock'
import { AppContextProvider } from '@/lib/app-context'
import { ToastProvider } from '@/lib/toast-context'
import { I18nProvider } from '@/lib/i18n-context'
import { ApiError, type ApiClient } from '@/api/client'
import { queryKeys } from '@/lib/query-keys'
import { en } from '@/lib/locales'
import type { AttachedJob, AttachedJobPrimaryState } from '@berry/protocol'
import { isAttachedJobStale } from '@/lib/attachedJob'
import type { Session, SessionSummary } from '@/types/api'

afterEach(() => { cleanup(); localStorage.clear() })

const SESSION_ID = 'delete-attached-job-test'
const SESSION_NAME = 'Job session'

function session(): Session {
    return { id: SESSION_ID, namespace: 'default', seq: 0, createdAt: 0, updatedAt: 0,
        active: false, activeAt: 0, metadata: { flavor: 'codex', path: '/repo', host: 'test', name: SESSION_NAME }, metadataVersion: 0,
        agentState: null, agentStateVersion: 0, thinking: false, thinkingAt: 0, model: null,
        modelReasoningEffort: null, effort: null, serviceTier: null }
}

/**
 * A meter that is still reporting (heartbeat inside `ATTACHED_JOB_STALE_MS`): the only kind the copy
 * names and the only kind the hub refuses the delete for. A `running` row with an old heartbeat is a
 * zombie the delete cascades over (2026-12-11 audit, A).
 */
function runningJob(key = 'import'): AttachedJob {
    return { key, label: 'Import progress', status: 'running', heartbeatAt: Date.now(), startedAt: Date.now() - 60_000, updatedAt: 1 }
}

function zombieJob(key = 'import'): AttachedJob {
    return { ...runningJob(key), heartbeatAt: Date.now() - 16 * 60 * 1000 }
}

/** The list row the sidebar keeps in the sessions cache. */
function row(attachedJob: AttachedJob | null = null): SessionSummary {
    return {
        id: SESSION_ID,
        active: false,
        thinking: false,
        activeAt: 0,
        updatedAt: 1,
        metadata: { path: '/repo', name: SESSION_NAME },
        metadataVersion: 0,
        agentStateVersion: 0,
        todosUpdatedAt: 0,
        todoProgress: null,
        pendingRequestsCount: 0,
        pendingRequestKinds: [],
        pendingRequests: [],
        backgroundTaskCount: 0,
        futureScheduledMessageCount: 0,
        nextScheduledAt: null,
        activeTaskCount: 0,
        nextTaskRunAt: null,
        model: null,
        effort: null,
        attachedJob,
        attachedJobUpdatedAt: attachedJob?.updatedAt ?? 0,
    }
}

type SetupOptions = {
    /** Running job already present on the cached list row. */
    attachedJob?: AttachedJob
    /** What the hub's job listing returns when the delete asks to clear. */
    jobs?: AttachedJob[]
    /** `api.deleteSession` implementation (reject to exercise the fallback). */
    deleteSession?: () => Promise<void>
}

/** The hub's own word for this projection — the one the delete confirm acts on. */
function primaryStateOf(jobs: AttachedJob[]): AttachedJobPrimaryState {
    const running = jobs.find((job) => job.status === 'running')
    if (!running) return 'none'
    return isAttachedJobStale(running) ? 'stale' : 'live'
}

function setup({ attachedJob, jobs = attachedJob ? [attachedJob] : [], deleteSession = async () => {} }: SetupOptions = {}) {
    const calls: string[] = []
    const listSessionJobs = vi.fn(async () => {
        calls.push('list')
        return { jobs, primary: jobs.find((job) => job.status === 'running') ?? null, primaryState: primaryStateOf(jobs) }
    })
    const deleteSessionJob = vi.fn(async (_id: string, key: string) => { calls.push(`clear:${key}`); return { ok: true as const } })
    const deleteSpy = vi.fn(async () => { calls.push('delete'); return await deleteSession() })
    const api = { archiveSession: vi.fn(async () => {}), deleteSession: deleteSpy, listSessionJobs, deleteSessionJob,
        getMachines: vi.fn(async () => ({ machines: [] })),
        getScratchlist: vi.fn(async () => ({ entries: [] })) } as unknown as ApiClient
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
    // Slim list rows omit the job fields entirely when there is no job.
    client.setQueryData(queryKeys.sessions, {
        sessions: [attachedJob ? row(attachedJob) : { ...row(), attachedJob: undefined, attachedJobUpdatedAt: undefined }],
    })
    const onSessionDeleted = vi.fn()
    // A claim needs the hub's clock (v29.271 on iOS/Android; this client joins them here). The header reads it
    // from `AppContext`, exactly like the app shell provides it — one answer is what a real mount has by then.
    const clock = new HubClock()
    clock.observe(Date.now())
    const appApi = { ...api, hubClock: clock } as unknown as ApiClient
    const view = () => <AppContextProvider value={{ api: appApi, token: 'token', baseUrl: 'https://hub.example' }}>
        <QueryClientProvider client={client}><ToastProvider><I18nProvider>
        <SessionHeader session={session()} api={api} onBack={vi.fn()} onSessionDeleted={onSessionDeleted} />
    </I18nProvider></ToastProvider></QueryClientProvider></AppContextProvider>
    render(view())
    return { client, calls, listSessionJobs, deleteSessionJob, deleteSpy, onSessionDeleted }
}

function openDeleteDialog() {
    fireEvent.click(screen.getByTitle('More actions'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }))
    return screen.getByRole('dialog')
}

describe('SessionHeader delete with a running attached job', () => {
    it('names the live job in the copy, then deletes without touching the job', async () => {
        // 2026-12-11 audit (A): clearing the meter first went through an endpoint with no liveness guard,
        // so a live background job's meter was erased by the client. The hub asks about the live job itself.
        const job = runningJob()
        const state = setup({ attachedJob: job })
        const dialog = openDeleteDialog()

        expect(within(dialog).getByText(`${en['dialog.delete.description']!.replace('{name}', SESSION_NAME)} ${en['dialog.delete.attachedJob']}`))
            .toBeInTheDocument()
        // The delete confirm asks the hub what it holds (2026-12-12 audit, B): `live` is work in
        // progress, so no erase is put in front of the operator.
        await waitFor(() => expect(state.listSessionJobs).toHaveBeenCalledWith(SESSION_ID, { signal: expect.anything() }))
        expect(within(dialog).queryByRole('checkbox')).not.toBeInTheDocument()

        fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))

        await waitFor(() => expect(state.onSessionDeleted).toHaveBeenCalledOnce())
        expect(state.calls).toEqual(['list', 'delete'])
        expect(state.deleteSessionJob).not.toHaveBeenCalled()
        await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    })

    it('offers the leftover the hub named when the row\'s job stopped reporting', async () => {
        // The row's copy stays plain (a zombie blocks nothing), but the record is still the hub's to
        // name: `primaryState = stale` is the one word that licenses erasing it, and the confirm asks
        // for that word before it offers the box (2026-12-12 audit, B).
        const state = setup({ attachedJob: zombieJob() })
        const dialog = openDeleteDialog()

        expect(within(dialog).getByText(en['dialog.delete.description']!.replace('{name}', SESSION_NAME))).toBeInTheDocument()
        expect(within(dialog).queryByText(en['dialog.delete.attachedJob']!)).not.toBeInTheDocument()
        const box = await within(dialog).findByRole('checkbox')
        expect(box).toBeChecked()

        fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))

        await waitFor(() => expect(state.onSessionDeleted).toHaveBeenCalledOnce())
        expect(state.calls).toEqual(['list', 'clear:import', 'delete'])
        expect(state.deleteSessionJob).toHaveBeenCalledWith(SESSION_ID, 'import')
    })

    it('keeps the plain copy and a plain delete when no job is running', async () => {
        const state = setup()
        const dialog = openDeleteDialog()

        expect(within(dialog).getByText(en['dialog.delete.description']!.replace('{name}', SESSION_NAME))).toBeInTheDocument()
        expect(within(dialog).queryByText(/long-running job/)).not.toBeInTheDocument()

        fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))

        await waitFor(() => expect(state.onSessionDeleted).toHaveBeenCalledOnce())
        expect(state.deleteSpy).toHaveBeenCalledOnce()
        // Asked, answered `none`: there is nothing to erase and the box stays away.
        await waitFor(() => expect(state.listSessionJobs).toHaveBeenCalledWith(SESSION_ID, { signal: expect.anything() }))
        expect(within(dialog).queryByRole('checkbox')).not.toBeInTheDocument()
        expect(state.deleteSessionJob).not.toHaveBeenCalled()
    })

    it('updates an open dialog when the job arrives through a list patch', async () => {
        const state = setup({ jobs: [runningJob('export')] })
        const dialog = openDeleteDialog()
        expect(within(dialog).queryByText(/long-running job/)).not.toBeInTheDocument()

        act(() => {
            state.client.setQueryData<{ sessions: SessionSummary[] }>(queryKeys.sessions, (previous) => (
                previous
                    ? { sessions: previous.sessions.map((row) => ({ ...row, attachedJob: runningJob('export'), attachedJobUpdatedAt: 2 })) }
                    : previous
            ))
        })

        await waitFor(() => expect(within(dialog).getByText(/long-running job/)).toBeInTheDocument())
        fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))
        await waitFor(() => expect(state.onSessionDeleted).toHaveBeenCalledOnce())
        expect(state.calls).toEqual(['list', 'delete'])
        expect(state.deleteSessionJob).not.toHaveBeenCalled()
    })

    it('shows the readable conflict copy instead of the raw 409 when the list did not show the job', async () => {
        const body = '{"error":"Cannot delete a session while an attached job is running. Complete or clear it first."}'
        const reject = vi.fn(async () => {
            throw new ApiError(`HTTP 409 Conflict: ${body}`, 409,
                'Cannot delete a session while an attached job is running. Complete or clear it first.', body)
        })
        const state = setup({ deleteSession: reject })
        const dialog = openDeleteDialog()
        expect(within(dialog).queryByText(/long-running job/)).not.toBeInTheDocument()

        fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))

        await waitFor(() => expect(within(dialog).getByText(en['dialog.delete.attachedJobConflict']!)).toBeInTheDocument())
        expect(within(dialog).queryByText(/HTTP 409/)).not.toBeInTheDocument()
        expect(screen.getByRole('dialog')).toBe(dialog)
        // Nothing is cleared behind the operator's back (the hub answered `none` for this session, so
        // there was no entry to offer), and the list is refreshed so a retry sees the job in the copy.
        expect(state.deleteSessionJob).not.toHaveBeenCalled()
        expect(state.onSessionDeleted).not.toHaveBeenCalled()
        await waitFor(() => expect(state.client.getQueryState(queryKeys.sessions)?.isInvalidated).toBe(true))
    })
})
