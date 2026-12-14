import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ClaudeModelsResponse } from '@berry/protocol/apiTypes'
import { ApiError, type ApiClient } from '@/api/client'
import { invalidateModelCatalogPickerQueries } from '@/hooks/queries/useModelCatalog'
import { I18nProvider } from '@/lib/i18n-context'
import { queryKeys } from '@/lib/query-keys'
import { BranchConversationDialog, branchRequestModel } from './BranchConversationDialog'

function mount(
    onSubmit = vi.fn().mockResolvedValue(undefined),
    boundary: { messageLocalId?: string; messageId?: string } = { messageLocalId: 'turn-two' },
    claudeModels: ClaudeModelsResponse = { success: true, availableModels: [{ value: 'claude-opus-test', displayName: 'Opus test' }] }
) {
    const getMachineClaudeModels = vi.fn().mockResolvedValue(claudeModels)
    const api = {
        getMachineClaudeModels,
        getMachineCodexModels: vi.fn().mockResolvedValue({ success: true, models: [{ id: 'codex-test', displayName: 'Codex test' }] })
    } as unknown as ApiClient
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(<QueryClientProvider client={queryClient}>
        <I18nProvider><BranchConversationDialog api={api} machineId="machine" sourceAgent="claude"
            {...boundary} onClose={vi.fn()} onSubmit={onSubmit} /></I18nProvider>
    </QueryClientProvider>)
    return { api, getMachineClaudeModels, onSubmit, queryClient }
}

/** What the hub lists for a machine once the shared model list is on: the hub's own `default` row first, then a gateway's rows. */
const CATALOG_LIST: ClaudeModelsResponse = {
    success: true,
    catalogRevision: 3,
    availableModels: [
        { value: 'default', displayName: 'default' },
        { value: 'src_home001:glm-5.4', displayName: 'GLM-5.4', sourceId: 'src_home001', sourceName: 'Home gateway', available: true },
        { value: 'src_work001:qwen4-max', displayName: 'Qwen4 Max', sourceId: 'src_work001', sourceName: 'Work gateway', available: false, unavailableReason: 'machine-offline' },
    ],
}

const instruction = () => screen.getByLabelText('First instruction in the new branch')
const modelSelect = () => screen.getByLabelText('Model') as HTMLSelectElement
afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
})
describe('BranchConversationDialog', () => {
    it('submits a terminal message id as the historical boundary', async () => {
        const onSubmit = vi.fn().mockResolvedValue(undefined)
        mount(onSubmit, { messageId: 'stored-turn' })
        fireEvent.change(screen.getByLabelText('Keep history'), { target: { value: 'after' } })
        fireEvent.change(screen.getByLabelText('First instruction in the new branch'), { target: { value: 'Continue' } })
        fireEvent.click(screen.getByRole('button', { name: 'Create branch' }))
        await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce())
        expect(onSubmit.mock.calls[0][0]).toMatchObject({ messageId: 'stored-turn', boundary: 'after' })
        expect(onSubmit.mock.calls[0][0].messageLocalId).toBeUndefined()
    })
    it('selects another harness, its discovered model, boundary and workspace', async () => {
        const { onSubmit } = mount()
        await screen.findByRole('option', { name: 'Opus test' })
        fireEvent.change(screen.getByLabelText('Harness'), { target: { value: 'codex' } })
        await screen.findByRole('option', { name: 'Codex test' })
        expect(screen.queryByRole('option', { name: 'Opus test' })).toBeNull()
        fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'codex-test' } })
        fireEvent.change(screen.getByLabelText('Keep history'), { target: { value: 'after' } })
        fireEvent.change(screen.getByLabelText('Workspace'), { target: { value: 'worktree' } })
        fireEvent.change(screen.getByLabelText('First instruction in the new branch'), { target: { value: 'Try another approach' } })
        fireEvent.click(screen.getByRole('button', { name: 'Create branch' }))
        await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce())
        expect(onSubmit.mock.calls[0][0]).toMatchObject({ agent: 'codex', model: 'codex-test', boundary: 'after',
            workspace: 'worktree', messageLocalId: 'turn-two', instruction: 'Try another approach' })
        expect(screen.getByText(/Files are not rolled back/)).toBeInTheDocument()
    })
    it('retains request identity after a lost response and requires a new instruction', async () => {
        const onSubmit = vi.fn().mockRejectedValue(new Error('Response lost'))
        mount(onSubmit)
        expect(screen.getByRole('button', { name: 'Create branch' })).toBeDisabled()
        fireEvent.change(screen.getByLabelText('First instruction in the new branch'), { target: { value: 'Continue' } })
        fireEvent.click(screen.getByRole('button', { name: 'Create branch' }))
        await screen.findByRole('alert')
        fireEvent.click(screen.getByRole('button', { name: 'Create branch' }))
        await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2))
        expect(onSubmit.mock.calls[0][0].requestId).toBe(onSubmit.mock.calls[1][0].requestId)
        fireEvent.change(screen.getByLabelText('First instruction in the new branch'), { target: { value: 'Changed instruction' } })
        await waitFor(() => expect(screen.getByRole('button', { name: 'Create branch' })).toBeEnabled())
        fireEvent.click(screen.getByRole('button', { name: 'Create branch' }))
        await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(3))
        expect(onSubmit.mock.calls[2][0].requestId).not.toBe(onSubmit.mock.calls[0][0].requestId)
    })
    it('creates a branch request when crypto.randomUUID is unavailable (plain HTTP)', async () => {
        vi.stubGlobal('crypto', {
            getRandomValues: (bytes: Uint8Array) => {
                for (let i = 0; i < bytes.length; i++) bytes[i] = i
                return bytes
            },
        })
        const { onSubmit } = mount()
        fireEvent.change(screen.getByLabelText('First instruction in the new branch'), { target: { value: 'Continue' } })
        fireEvent.click(screen.getByRole('button', { name: 'Create branch' }))
        await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce())
        expect(onSubmit.mock.calls[0][0].requestId).toMatch(
            /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
        )
    })
    it('shows a hub rejection when a branch request reaches the dialog', async () => {
        mount(vi.fn().mockRejectedValue(new Error('A Claude rewind is pending; send a message to settle it first')))
        fireEvent.change(screen.getByLabelText('First instruction in the new branch'), { target: { value: 'Continue' } })
        fireEvent.click(screen.getByRole('button', { name: 'Create branch' }))
        expect(await screen.findByRole('alert')).toHaveTextContent('A Claude rewind is pending; send a message to settle it first')
    })

    it('groups the shared list by gateway, greys out what is out of reach with the reason, and leaves out the hub\'s own "default" row', async () => {
        mount(vi.fn().mockResolvedValue(undefined), { messageLocalId: 'turn-two' }, CATALOG_LIST)

        const home = await screen.findByRole('group', { name: 'Home gateway' })
        expect(within(home).getByRole('option', { name: 'GLM-5.4' })).toBeEnabled()
        const work = screen.getByRole('group', { name: 'Work gateway' })
        const outOfReach = within(work).getByRole('option', { name: 'Qwen4 Max (That machine is offline)' })
        expect(outOfReach).toBeDisabled()
        // "Harness default" is the dialog's own first row; the hub's `default` row would say it twice.
        expect(screen.queryAllByRole('option', { name: 'default' })).toHaveLength(0)
        expect(screen.getByRole('option', { name: 'Harness default' })).toBeInTheDocument()
    })

    it('offers exactly one way to say "default", and it is the dialog\'s own row in the page\'s language', async () => {
        mount(vi.fn().mockResolvedValue(undefined), { messageLocalId: 'turn-two' }, CATALOG_LIST)
        await screen.findByRole('group', { name: 'Home gateway' })

        // The new-session form\'s list, which the rows are built with, starts with a "Default" row of its own (`auto`,
        // in hard-coded English): next to the dialog\'s first row that is a second way to say the same thing, and the
        // hub knows no model called `auto`.
        const select = modelSelect()
        const waysToSayDefault = Array.from(select.options).filter((option) => ['', 'auto', 'default'].includes(option.value))
        expect(waysToSayDefault).toHaveLength(1)
        expect(waysToSayDefault[0]).toHaveTextContent('Harness default')
        expect(screen.queryByRole('option', { name: 'Default' })).toBeNull()
    })

    it('creates the branch on the default when its own default row stays selected', async () => {
        const onSubmit = vi.fn().mockResolvedValue(undefined)
        mount(onSubmit, { messageLocalId: 'turn-two' }, CATALOG_LIST)
        await screen.findByRole('group', { name: 'Home gateway' })

        expect(modelSelect()).toHaveValue('')
        fireEvent.change(instruction(), { target: { value: 'Continue' } })
        fireEvent.click(screen.getByRole('button', { name: 'Create branch' }))

        await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce())
        expect(onSubmit.mock.calls[0][0].model).toBeUndefined()
    })

    it('carries no model for any way of saying "default", and the row\'s value for any other', () => {
        // The dialog\'s own row (empty), the launch form\'s words for it (`auto`), the hub\'s own row (`default`).
        expect(branchRequestModel('')).toBeUndefined()
        expect(branchRequestModel('auto')).toBeUndefined()
        expect(branchRequestModel('default')).toBeUndefined()
        expect(branchRequestModel('  ')).toBeUndefined()
        expect(branchRequestModel('src_home001:glm-5.4')).toBe('src_home001:glm-5.4')
    })

    it('submits the value of the gateway row it picked', async () => {
        const onSubmit = vi.fn().mockResolvedValue(undefined)
        mount(onSubmit, { messageLocalId: 'turn-two' }, CATALOG_LIST)
        await screen.findByRole('group', { name: 'Home gateway' })

        fireEvent.change(modelSelect(), { target: { value: 'src_home001:glm-5.4' } })
        fireEvent.change(instruction(), { target: { value: 'Continue' } })
        fireEvent.click(screen.getByRole('button', { name: 'Create branch' }))
        await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce())
        expect(onSubmit.mock.calls[0][0]).toMatchObject({ agent: 'claude', model: 'src_home001:glm-5.4' })
    })

    it('forgets a picked model that went out of reach while the dialog was open, and creates the branch on the default', async () => {
        const onSubmit = vi.fn().mockResolvedValue(undefined)
        const { getMachineClaudeModels, queryClient } = mount(onSubmit, { messageLocalId: 'turn-two' }, CATALOG_LIST)
        await screen.findByRole('group', { name: 'Home gateway' })
        // Every row of the other gateway can be used now.
        getMachineClaudeModels.mockResolvedValue({
            ...CATALOG_LIST,
            availableModels: (CATALOG_LIST.availableModels ?? []).map((row) => ({ ...row, available: true })),
        })
        await act(async () => { invalidateModelCatalogPickerQueries(queryClient) })
        fireEvent.change(modelSelect(), { target: { value: 'src_work001:qwen4-max' } })
        await waitFor(() => expect(modelSelect()).toHaveValue('src_work001:qwen4-max'))

        // The machine that holds that gateway's key goes away before the form is sent.
        getMachineClaudeModels.mockResolvedValue(CATALOG_LIST)
        await act(async () => { invalidateModelCatalogPickerQueries(queryClient) })
        await screen.findByRole('option', { name: 'Qwen4 Max (That machine is offline)' })
        expect(modelSelect()).toHaveValue('')

        fireEvent.change(instruction(), { target: { value: 'Continue' } })
        fireEvent.click(screen.getByRole('button', { name: 'Create branch' }))
        await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce())
        expect(onSubmit.mock.calls[0][0].model).toBeUndefined()
    })

    it('reads the machine\'s Claude list where the new-session form cached it, and again after the list changed', async () => {
        const { getMachineClaudeModels, queryClient } = mount()
        await screen.findByRole('option', { name: 'Opus test' })
        expect(getMachineClaudeModels).toHaveBeenCalledTimes(1)

        // A catalog write on the settings page asks every picker to read again.
        await act(async () => { invalidateModelCatalogPickerQueries(queryClient) })
        await waitFor(() => expect(getMachineClaudeModels).toHaveBeenCalledTimes(2))
        expect(queryClient.getQueryState(queryKeys.machineClaudeModels('machine'))?.status).toBe('success')
    })

    it('says why the hub refused to create the branch, in the page\'s words, not the HTTP status line', async () => {
        const body = JSON.stringify({ error: 'This model cannot be used on this machine (machine-offline)', code: 'model_unavailable', reasonCode: 'machine-offline' })
        mount(vi.fn().mockRejectedValue(new ApiError(`HTTP 409 Conflict: ${body}`, 409, 'model_unavailable', body)))
        fireEvent.change(instruction(), { target: { value: 'Continue' } })
        fireEvent.click(screen.getByRole('button', { name: 'Create branch' }))

        const alert = await screen.findByRole('alert')
        expect(alert).toHaveTextContent('That machine is offline')
        expect(alert).not.toHaveTextContent('HTTP')
        expect(alert).not.toHaveTextContent('model_unavailable')
    })

    it('says the hub\'s own sentence when it refused for a reason the page has no words for', async () => {
        const body = JSON.stringify({ error: 'A Claude rewind is pending; send a message to settle it first' })
        mount(vi.fn().mockRejectedValue(new ApiError(`HTTP 409 Conflict: ${body}`, 409, undefined, body)))
        fireEvent.change(instruction(), { target: { value: 'Continue' } })
        fireEvent.click(screen.getByRole('button', { name: 'Create branch' }))

        const alert = await screen.findByRole('alert')
        expect(alert).toHaveTextContent('A Claude rewind is pending; send a message to settle it first')
        expect(alert).not.toHaveTextContent('HTTP 409')
    })

    it('says the hub\'s reason when the model list could not be read', async () => {
        mount(vi.fn().mockResolvedValue(undefined), { messageLocalId: 'turn-two' }, { success: false, error: 'Claude model discovery timed out' })

        expect(await screen.findByRole('status')).toHaveTextContent('Claude model discovery timed out')
    })
})
