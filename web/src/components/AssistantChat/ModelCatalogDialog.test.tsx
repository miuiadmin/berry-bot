import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
    ModelCatalogMachineStatus,
    ModelCatalogModel,
    ModelCatalogSourceView,
    ModelCatalogStatusResponse,
} from '@berry/protocol/modelCatalog'
import { ApiError, type ApiClient } from '@/api/client'
import { I18nProvider } from '@/lib/i18n-context'
import { queryKeys } from '@/lib/query-keys'
import { ModelCatalogDialog } from './ModelCatalogDialog'

const getModelCatalog = vi.fn()
const setModelCatalogModelsShown = vi.fn()
const api = { getModelCatalog, setModelCatalogModelsShown } as unknown as ApiClient

// A gateway as the hub stores it: no key, not even a hint of one. Which machines hold a key is in each machine's `holds`.
const HOME: ModelCatalogSourceView = {
    id: 'src_home001',
    name: 'Home gateway',
    baseUrl: 'https://home.example.com',
    claude: { authEnvName: 'ANTHROPIC_AUTH_TOKEN', context1m: true },
    dsh: {},
    discoveredAt: 1000,
}

const WORK: ModelCatalogSourceView = {
    id: 'src_work001',
    name: 'Work gateway',
    baseUrl: 'https://work.example.com',
    dsh: {},
    discoveredAt: 1000,
}

const GLM: ModelCatalogModel = {
    id: 'm_glm54001', sourceId: 'src_home001', model: 'glm-5.4', name: 'GLM-5.4', agents: ['claude'], shownInPicker: true, origin: 'machine',
}
const GLM_FLASH: ModelCatalogModel = {
    id: 'm_glm53f001', sourceId: 'src_home001', model: 'glm-5.3-flash', agents: ['claude'], shownInPicker: false, origin: 'discovered',
}
const DEEPSEEK: ModelCatalogModel = {
    id: 'm_deep00001', sourceId: 'src_work001', model: 'deepseek-v4', agents: ['dsh'], shownInPicker: true, origin: 'machine',
}

const HOME_MAC: ModelCatalogMachineStatus = {
    machineId: 'home-mac',
    name: 'Home Mac',
    online: true,
    capable: true,
    collectedAt: 1000,
    claude: { status: 'managed' },
    dsh: { status: 'unconfigured' },
    reachability: {
        src_home001: { claude: { state: 'reachable', reasonCode: 'ok' }, dsh: { state: 'skipped', reasonCode: 'no-key' }, checkedAt: 1000 },
    },
    holds: { claude: 'src_home001', dsh: [] },
    lastReadError: null,
    relayConnected: true,
}

function status(shownInPicker: Record<string, boolean> = {}): ModelCatalogStatusResponse {
    return {
        disabled: false,
        broken: null,
        unreadable: false,
        catalog: {
            revision: 3,
            updatedAt: 1000,
            sources: [HOME, WORK],
            models: [GLM, GLM_FLASH, DEEPSEEK].map((entry) => (
                entry.id in shownInPicker ? { ...entry, shownInPicker: shownInPicker[entry.id]! } : entry
            )),
        },
        machines: [HOME_MAC],
    }
}

function renderDialog(open = true) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const onOpenChange = vi.fn()
    const view = render(
        <QueryClientProvider client={queryClient}>
            <I18nProvider>
                <ModelCatalogDialog open={open} onOpenChange={onOpenChange} api={api} agent="claude" machineId="home-mac" />
            </I18nProvider>
        </QueryClientProvider>,
    )
    return { queryClient, onOpenChange, view }
}

const checkbox = (name: string) => screen.getByRole('checkbox', { name }) as HTMLInputElement

describe('ModelCatalogDialog', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        getModelCatalog.mockResolvedValue(status())
        setModelCatalogModelsShown.mockImplementation(async (args: { ids: string[]; shown: boolean }) => status(
            Object.fromEntries(args.ids.map((id) => [id, args.shown]))
        ))
    })

    afterEach(cleanup)

    it('asks nothing while it is closed', () => {
        renderDialog(false)
        expect(getModelCatalog).not.toHaveBeenCalled()
        expect(screen.queryByRole('dialog')).toBeNull()
    })

    it('lists the models the agent can use, by gateway, with what the machine can reach', async () => {
        renderDialog()
        expect(await screen.findByRole('dialog', { name: 'More models' })).toBeInTheDocument()

        expect(await screen.findByRole('region', { name: 'Home gateway' })).toBeInTheDocument()
        // deepseek-v4 is for DSH only: the Claude Code dialog does not offer it, and so not its gateway.
        expect(screen.queryByRole('region', { name: 'Work gateway' })).toBeNull()
        expect(screen.getByRole('checkbox', { name: 'GLM-5.4' })).toBeChecked()
        expect(screen.getByRole('checkbox', { name: 'glm-5.3-flash' })).not.toBeChecked()
        expect(screen.getAllByText('Home Mac ✓')).toHaveLength(2)
        expect(screen.queryByRole('button', { name: 'Show more models…' })).toBeNull()
        // No key is anywhere in the hub, so nothing here asks for one.
        expect(screen.queryByRole('button', { name: 'Replace key' })).toBeNull()
        expect(screen.queryByText(/••••/)).toBeNull()
    })

    it('says beside the models, in plain words, that the machine holding the gateway\'s key is away', async () => {
        getModelCatalog.mockResolvedValue({
            ...status(),
            machines: [{
                ...HOME_MAC,
                reachability: {
                    src_home001: { claude: { state: 'unreachable', reasonCode: 'machine-offline' }, dsh: { state: 'skipped', reasonCode: 'no-key' }, checkedAt: 1000 },
                },
            }],
        })
        renderDialog()
        await screen.findByRole('checkbox', { name: 'GLM-5.4' })

        // Still listed (and still tickable: the tick is about the list, not this machine), only marked.
        expect(screen.getAllByText('Home Mac ✗ machine offline')).toHaveLength(2)
        expect(checkbox('GLM-5.4')).toBeEnabled()
    })

    it('ticks a model, tells the hub, and has the pickers ask again', async () => {
        const { queryClient } = renderDialog()
        await screen.findByRole('checkbox', { name: 'GLM-5.4' })
        const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
        // A picker that already loaded its list is cached; it must ask again after the tick.
        queryClient.setQueryData(queryKeys.machineClaudeModels('home-mac'), { success: true, availableModels: [] })
        queryClient.setQueryData(queryKeys.sessionDshModels('session-1'), { success: true, availableModels: [] })

        fireEvent.click(checkbox('glm-5.3-flash'))

        await waitFor(() => expect(setModelCatalogModelsShown).toHaveBeenCalledWith({ ids: ['m_glm53f001'], shown: true }))
        await waitFor(() => expect(checkbox('glm-5.3-flash')).toBeChecked())
        expect(invalidate).toHaveBeenCalledWith({ queryKey: ['machine-claude-models'] })
        expect(invalidate).toHaveBeenCalledWith({ queryKey: ['machine-dsh-models'] })
        expect(invalidate).toHaveBeenCalledWith({ queryKey: ['session-dsh-models'] })
        expect(queryClient.getQueryState(queryKeys.machineClaudeModels('home-mac'))?.isInvalidated).toBe(true)
        // The dialog stays open: the point is to tick, then pick from the list.
        expect(screen.getByRole('dialog', { name: 'More models' })).toBeInTheDocument()
    })

    it('follows the click at once, and puts the tick back when the hub refuses', async () => {
        let refuse!: (error: Error) => void
        setModelCatalogModelsShown.mockImplementation(() => new Promise((_, reject) => { refuse = reject }))
        renderDialog()
        await screen.findByRole('checkbox', { name: 'GLM-5.4' })

        fireEvent.click(checkbox('GLM-5.4'))
        await waitFor(() => expect(checkbox('GLM-5.4')).not.toBeChecked())

        await act(async () => { refuse(new Error('Hub said no')) })
        expect(await screen.findByRole('alert')).toHaveTextContent('Hub said no')
        expect(checkbox('GLM-5.4')).toBeChecked()
    })

    it('closes with its button', async () => {
        const { onOpenChange } = renderDialog()
        await screen.findByRole('dialog', { name: 'More models' })

        fireEvent.click(screen.getByRole('button', { name: 'Close' }))
        expect(onOpenChange).toHaveBeenCalledWith(false)
        // The corner button is the only way out on purpose: nothing to confirm, every tick is already saved.
        expect(screen.getAllByRole('button', { name: 'Close' })).toHaveLength(1)
    })

    it('says so when nothing has been read from the machines yet', async () => {
        getModelCatalog.mockResolvedValue({ catalog: null, machines: [] })
        renderDialog()

        expect(await screen.findByText('Nothing has been read from your machines yet.')).toBeInTheDocument()
        expect(screen.queryByRole('checkbox')).toBeNull()
    })

    it('says so when the list cannot be read', async () => {
        getModelCatalog.mockRejectedValue(new Error('down'))
        renderDialog()

        expect(await screen.findByRole('alert')).toHaveTextContent('Could not read the model list')
    })

    it('says the hub\'s sentence, and not that nothing was read, when the hub could not say what state the list is in', async () => {
        // 503 catalog-status-unavailable: the hub's list is broken and its settings cannot be read.
        const body = JSON.stringify({ error: 'The model list is broken and its settings cannot be read', code: 'catalog-status-unavailable' })
        getModelCatalog.mockRejectedValue(new ApiError(`HTTP 503 Service Unavailable: ${body}`, 503, 'catalog-status-unavailable', body))
        renderDialog()

        const alert = await screen.findByRole('alert')
        expect(alert).toHaveTextContent('The model list is broken and its settings cannot be read')
        expect(alert).not.toHaveTextContent('Could not read the model list')
        expect(alert).not.toHaveTextContent('HTTP 503')
        expect(screen.queryByText('Nothing has been read from your machines yet.')).toBeNull()
    })
})
