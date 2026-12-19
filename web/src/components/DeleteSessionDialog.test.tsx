import { StrictMode, type ReactNode } from 'react'
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { describe, expect, it, vi } from 'vitest'
import type { AttachedJob, AttachedJobPrimaryState } from '@berry/protocol'
import { ApiError, type ApiClient } from '@/api/client'
import { useSessionActions } from '@/hooks/mutations/useSessionActions'
import { I18nProvider } from '@/lib/i18n-context'
import { en } from '@/lib/locales'
import { DeleteSessionDialog } from './DeleteSessionDialog'

function setup() {
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false }, queries: { retry: false } } })
    const wrapper = ({ children }: { children: ReactNode }) => (
        <StrictMode><QueryClientProvider client={client}><I18nProvider>{children}</I18nProvider></QueryClientProvider></StrictMode>
    )
    let resolve!: () => void
    let reject!: (error: Error) => void
    const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail })
    // The dialog asks the hub about leftover records before it opens that question (`primaryState`); these
    // cases are about the archive gate, so the hub answers "nothing running" and no erase box appears.
    const listSessionJobs = vi.fn(async () => ({ jobs: [], primary: null, primaryState: 'none' as const }))
    const deleteSessionJob = vi.fn(async () => ({ ok: true as const }))
    const api = { archiveSession: vi.fn(() => promise), listSessionJobs, deleteSessionJob } as unknown as ApiClient
    const initiator = renderHook(() => useSessionActions(api, 'session-A'), { wrapper })
    const onConfirm = vi.fn(async () => {})
    const onClose = vi.fn()
    const dialog = (sessionId = 'session-A', isPending = false) => (
        <DeleteSessionDialog isOpen sessionId={sessionId} api={api} onClose={onClose}
            description="Delete this session permanently?" onConfirm={onConfirm} isPending={isPending} />
    )
    return { client, wrapper, initiator, resolve, reject, dialog, api, onConfirm, onClose }
}

describe('DeleteSessionDialog shared archive progress', () => {
    it.each(['success', 'failure'])('waits after the initiating view unmounts and requires explicit delete (%s)', async outcome => {
        const state = setup()
        let pending!: Promise<unknown>
        act(() => { pending = state.initiator.result.current.archiveSession().catch(error => error) })
        await waitFor(() => expect(state.initiator.result.current.isPending).toBe(true))
        state.initiator.unmount()
        const view = render(state.dialog(), { wrapper: state.wrapper })
        expect(screen.getByRole('button', { name: 'Waiting for archive to finish…' })).toBeDisabled()
        fireEvent.click(screen.getByRole('button', { name: 'Waiting for archive to finish…' }))
        expect(state.onConfirm).not.toHaveBeenCalled()
        expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled()
        // A different session must remain deletable even while A is archiving.
        view.rerender(state.dialog('session-B'))
        await waitFor(() => expect(screen.getByRole('button', { name: 'Delete' })).toBeEnabled())
        view.rerender(state.dialog())
        await waitFor(() => expect(screen.getByRole('button', { name: 'Waiting for archive to finish…' })).toBeDisabled())
        await act(async () => {
            if (outcome === 'success') state.resolve()
            else state.reject(new Error('Archive failed'))
            await pending
        })
        await waitFor(() => expect(screen.getByRole('button', { name: 'Delete' })).toBeEnabled())
        expect(state.onConfirm).not.toHaveBeenCalled()
        fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
        await waitFor(() => expect(state.onConfirm).toHaveBeenCalledTimes(1))
        expect(state.onClose).toHaveBeenCalledTimes(1)
    })

    it('names the live meter the hub refuses over, and clears nothing on its way', async () => {
        // `DELETE /sessions/:id` answers `409 attached_job_running` with the job that got in the
        // way. That row is alive by the read that produced it, so the refusal is the whole answer:
        // there is no stale record to offer and nothing is swept (2026-12-11 audit, B).
        const state = setup()
        const job = { key: 'import', label: 'Batch', status: 'running', runId: 'gen', startedAt: 1,
            updatedAt: 2, heartbeatAt: Date.now() }
        const remove = vi.fn(async () => {}).mockRejectedValueOnce(new ApiError('conflict', 409,
            'attached_job_running', JSON.stringify({ job })))
        render(<DeleteSessionDialog isOpen sessionId="A" api={state.api} description="Delete session?"
            onClose={state.onClose} isPending={false} onConfirm={remove} />, { wrapper: state.wrapper })
        fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
        expect(await screen.findByText(/Batch.*still reporting/)).toBeInTheDocument()
        expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
        expect(remove).toHaveBeenCalledTimes(1)
        expect(state.onClose).not.toHaveBeenCalled()
    })

    it('ignores a `canClearStale` an older hub still sends: no prompt offers to clear work', async () => {
        // The field was structurally false on every route this build's hub answers (the row that
        // refuses a delete is live), and a pre-audit hub could say `true` for a zombie that held
        // it. This dialog no longer acts on it either way: the words are the hub's refusal.
        const state = setup()
        const job = { key: 'import', label: 'Batch', status: 'running', runId: 'gen', startedAt: 1, updatedAt: 2, heartbeatAt: 1 }
        const remove = vi.fn(async () => {}).mockRejectedValueOnce(new ApiError('conflict', 409,
            'attached_job_running', JSON.stringify({ job, canClearStale: true })))
        render(<DeleteSessionDialog isOpen sessionId="A" api={state.api} description="Delete session?"
            onClose={state.onClose} isPending={false} onConfirm={remove} />, { wrapper: state.wrapper })
        fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
        expect(await screen.findByText(/Batch.*still reporting/)).toBeInTheDocument()
        expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
    })

    it('answers a conflict body it cannot read with the readable copy instead of a parse error', async () => {
        const state = setup()
        const remove = vi.fn().mockRejectedValueOnce(new ApiError('conflict', 409, 'attached_job_running', '{not json'))
        render(<DeleteSessionDialog isOpen sessionId="A" api={state.api}
            description="Delete?" onClose={state.onClose} isPending={false} onConfirm={remove} />, { wrapper: state.wrapper })
        fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
        expect(await screen.findByText(/Not deleted/i)).toBeInTheDocument()
    })

    it('guides a codex_resume_pending conflict to archive instead of claiming a live job', async () => {
        const state = setup()
        const body = JSON.stringify({
            code: 'codex_resume_pending',
            error: 'Codex resume startup is unconfirmed; archive to confirm termination before deleting.',
        })
        const remove = vi.fn().mockRejectedValueOnce(new ApiError('conflict', 409, 'codex_resume_pending', body))
        render(<DeleteSessionDialog isOpen sessionId="A" api={state.api}
            description="Delete?" onClose={state.onClose} isPending={false} onConfirm={remove} />, { wrapper: state.wrapper })
        fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
        expect(await screen.findByText(en['dialog.delete.codexResumePending']!)).toBeInTheDocument()
        expect(screen.queryByText(/still reporting/)).not.toBeInTheDocument()
        expect(state.onClose).not.toHaveBeenCalled()
    })

    it('keeps the hub error sentence for an unknown 409 instead of a raw HTTP envelope', async () => {
        const state = setup()
        const body = JSON.stringify({
            code: 'history_action_in_flight',
            error: 'A history action is still running for this session.',
        })
        const remove = vi.fn().mockRejectedValueOnce(new ApiError('HTTP 409 Conflict: ' + body, 409, 'history_action_in_flight', body))
        render(<DeleteSessionDialog isOpen sessionId="A" api={state.api}
            description="Delete?" onClose={state.onClose} isPending={false} onConfirm={remove} />, { wrapper: state.wrapper })
        fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
        expect(await screen.findByText('A history action is still running for this session.')).toBeInTheDocument()
        expect(screen.queryByText(/HTTP 409/)).not.toBeInTheDocument()
    })

    it('updates an already-open dialog when another view starts archiving', async () => {
        const state = setup()
        render(state.dialog(), { wrapper: state.wrapper })
        expect(screen.getByRole('button', { name: 'Delete' })).toBeEnabled()
        let pending!: Promise<void>
        act(() => { pending = state.initiator.result.current.archiveSession() })
        await waitFor(() => expect(screen.getByRole('button', { name: 'Waiting for archive to finish…' })).toBeDisabled())
        await act(async () => { state.resolve(); await pending })
        await waitFor(() => expect(screen.getByRole('button', { name: 'Delete' })).toBeEnabled())
    })

    it('releases its shared subscription when dismissed and recovers progress when reopened', async () => {
        const state = setup()
        const cache = state.client.getMutationCache()
        expect(cache.hasListeners()).toBe(false)
        let pending!: Promise<void>
        act(() => { pending = state.initiator.result.current.archiveSession() })
        await waitFor(() => expect(state.initiator.result.current.isPending).toBe(true))
        const view = render(state.dialog(), { wrapper: state.wrapper })
        expect(cache.hasListeners()).toBe(true)
        view.unmount()
        expect(cache.hasListeners()).toBe(false)
        render(state.dialog(), { wrapper: state.wrapper })
        expect(screen.getByRole('button', { name: 'Waiting for archive to finish…' })).toBeDisabled()
        await act(async () => { state.resolve(); await pending })
    })

    it('keeps the deleting label and disables confirmation while delete is pending', () => {
        const state = setup()
        render(state.dialog('session-A', true), { wrapper: state.wrapper })
        expect(screen.getByRole('button', { name: 'Deleting…' })).toBeDisabled()
        expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    })

    it('does not subscribe while its wrapper is closed', () => {
        const state = setup()
        render(<DeleteSessionDialog isOpen={false} sessionId="session-A" api={state.api} onClose={state.onClose}
            description="Delete?" onConfirm={state.onConfirm} isPending={false} />, { wrapper: state.wrapper })
        expect(state.client.getMutationCache().hasListeners()).toBe(false)
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    })
})

/**
 * The erase entry, and the one word that licenses it (2026-12-12 audit, B).
 *
 * Web used to offer no leftover question at all: `listSessionJobs` had no production caller, so the
 * client never asked the hub whether a record was work or a leftover — Android has asked since its
 * delete flow existed (`SessionStore.clearStaleAttachedJobs`). These cases pin the three answers to
 * three different dialogs, and the answer that is not an answer (`live`, `none`, a hub that cannot
 * say) to no entry at all.
 */
describe('DeleteSessionDialog stale-record gate', () => {
    type Answer = { jobs: AttachedJob[]; primaryState: AttachedJobPrimaryState } | 'unanswerable'

    function gate(answer: Answer, api: boolean = true) {
        const calls: string[] = []
        const listSessionJobs = vi.fn(async () => {
            calls.push('list')
            if (answer === 'unanswerable') throw new Error('hub not connected')
            return { jobs: answer.jobs, primary: answer.jobs[0] ?? null, primaryState: answer.primaryState }
        })
        const deleteSessionJob = vi.fn(async (_sessionId: string, jobKey: string) => {
            calls.push(`clear:${jobKey}`)
            return { ok: true as const }
        })
        const onConfirm = vi.fn(async () => { calls.push('delete') })
        const onClose = vi.fn()
        const client = new QueryClient({ defaultOptions: { mutations: { retry: false }, queries: { retry: false } } })
        render(
            <QueryClientProvider client={client}>
                <I18nProvider>
                    <DeleteSessionDialog isOpen sessionId="session-A" api={api ? ({ listSessionJobs, deleteSessionJob } as unknown as ApiClient) : null}
                        description="Delete this session permanently?" onConfirm={onConfirm} onClose={onClose} isPending={false} />
                </I18nProvider>
            </QueryClientProvider>,
        )
        return { calls, listSessionJobs, deleteSessionJob, onConfirm, onClose }
    }

    /** A record the hub called a leftover: `running`, heartbeat long past `ATTACHED_JOB_STALE_MS`. */
    function leftover(key = 'import'): AttachedJob {
        return { key, label: 'Import progress', status: 'running', heartbeatAt: Date.now() - 16 * 60 * 1000,
            startedAt: Date.now() - 60 * 60 * 1000, updatedAt: 1 }
    }

    it('offers no erase entry while the hub says the job is live', async () => {
        // `live` is work in progress: erasing its meter ends a job whose supervisor is still writing to
        // it, and the session delete answers 409 with that job's name instead. So this dialog must not
        // put an erase in front of the operator — the checkbox is the entry, and it stays away.
        const live: AttachedJob = { ...leftover(), heartbeatAt: Date.now() }
        const state = gate({ jobs: [live], primaryState: 'live' })

        await waitFor(() => expect(state.listSessionJobs).toHaveBeenCalledTimes(1))
        expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
        expect(screen.queryByText(en['dialog.delete.clearStaleJob']!.replace('{job}', live.label))).not.toBeInTheDocument()

        fireEvent.click(screen.getByRole('button', { name: 'Delete' }))

        await waitFor(() => expect(state.onConfirm).toHaveBeenCalledTimes(1))
        expect(state.deleteSessionJob).not.toHaveBeenCalled()
        expect(state.calls).toEqual(['list', 'delete'])
    })

    it('offers the leftover the hub named, and erases it before the session goes', async () => {
        // `stale` is a record whose supervisor stopped reporting: the hub treats it as a leftover, names
        // it, and the operator may take it with the session. `DELETE /sessions/:id/jobs/:key` still guards
        // the erase per row, so a row that resumed reporting between the read and this click refuses.
        const record = leftover()
        const state = gate({ jobs: [record], primaryState: 'stale' })

        const box = await screen.findByRole('checkbox')
        expect(box).toBeChecked()
        expect(screen.getByText(en['dialog.delete.clearStaleJob']!.replace('{job}', record.label))).toBeInTheDocument()

        fireEvent.click(screen.getByRole('button', { name: 'Delete' }))

        await waitFor(() => expect(state.onConfirm).toHaveBeenCalledTimes(1))
        expect(state.deleteSessionJob).toHaveBeenCalledWith('session-A', 'import')
        expect(state.calls).toEqual(['list', 'clear:import', 'delete'])
    })

    it('leaves the leftover alone when the operator unticks it', async () => {
        const state = gate({ jobs: [leftover()], primaryState: 'stale' })

        fireEvent.click(await screen.findByRole('checkbox'))
        fireEvent.click(screen.getByRole('button', { name: 'Delete' }))

        await waitFor(() => expect(state.onConfirm).toHaveBeenCalledTimes(1))
        expect(state.deleteSessionJob).not.toHaveBeenCalled()
        expect(state.calls).toEqual(['list', 'delete'])
    })

    it('offers nothing to erase when the hub says nothing is running', async () => {
        const state = gate({ jobs: [], primaryState: 'none' })

        await waitFor(() => expect(state.listSessionJobs).toHaveBeenCalledTimes(1))
        expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()

        fireEvent.click(screen.getByRole('button', { name: 'Delete' }))

        await waitFor(() => expect(state.onConfirm).toHaveBeenCalledTimes(1))
        expect(state.calls).toEqual(['list', 'delete'])
    })

    it('offers nothing to erase when the hub cannot answer, and does not block the delete', async () => {
        // A hub that cannot say licenses nothing (the rule `sessionJobState` states for `null`): the
        // record stays, the session delete goes ahead, and if a meter is really still reporting the hub's
        // own 409 names it.
        const state = gate('unanswerable')

        await waitFor(() => expect(state.listSessionJobs).toHaveBeenCalledTimes(1))
        expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()

        fireEvent.click(screen.getByRole('button', { name: 'Delete' }))

        await waitFor(() => expect(state.onConfirm).toHaveBeenCalledTimes(1))
        expect(state.deleteSessionJob).not.toHaveBeenCalled()
    })

    it('asks the hub nothing at all when it was given no client', async () => {
        const state = gate({ jobs: [leftover()], primaryState: 'stale' }, false)

        expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
        fireEvent.click(screen.getByRole('button', { name: 'Delete' }))

        await waitFor(() => expect(state.onConfirm).toHaveBeenCalledTimes(1))
        expect(state.listSessionJobs).not.toHaveBeenCalled()
        expect(state.deleteSessionJob).not.toHaveBeenCalled()
    })
})
