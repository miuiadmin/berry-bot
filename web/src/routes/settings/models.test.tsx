import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
    ModelCallAuditResponse,
    ModelCatalogMachineStatus,
    ModelCatalogModel,
    ModelCatalogSourceView,
    ModelCatalogStatusResponse,
} from '@berry/protocol/modelCatalog'
import { ApiError } from '@/api/client'
import { formatCallTime } from '@/components/settings/ModelCatalogCalls'
import { MODEL_CALLS_POLL_MS } from '@/hooks/queries/useModelCatalog'
import { I18nProvider } from '@/lib/i18n-context'
import { MODEL_CALL_REASON_CODES } from '@berry/protocol/modelCatalog'
import { en } from '@/lib/locales'
import { queryKeys } from '@/lib/query-keys'
import SettingsModelsPage from './models'

const getModelCatalog = vi.fn()
const getModelCatalogCalls = vi.fn()
const setModelCatalogModelsShown = vi.fn()
const updateModelCatalogSource = vi.fn()
const addModelCatalogModel = vi.fn()
const updateModelCatalogModel = vi.fn()
const discoverModelCatalogSource = vi.fn()
const recollectModelCatalogMachine = vi.fn()
const recollectModelCatalog = vi.fn()
const probeModelCatalogMachine = vi.fn()
const deleteModelCatalog = vi.fn()
const setModelCatalogSourceAddress = vi.fn()
const deleteModelCatalogSource = vi.fn()
const deleteModelCatalogModel = vi.fn()
const deleteModelCatalogMachine = vi.fn()
const acknowledgeModelCatalogUnreadable = vi.fn()
const navigateMock = vi.fn()

vi.mock('@/lib/app-context', () => ({
    useAppContext: () => ({
        api: {
            getModelCatalog,
            getModelCatalogCalls,
            setModelCatalogModelsShown,
            updateModelCatalogSource,
            addModelCatalogModel,
            updateModelCatalogModel,
            discoverModelCatalogSource,
            recollectModelCatalogMachine,
            recollectModelCatalog,
            probeModelCatalogMachine,
            deleteModelCatalog,
            setModelCatalogSourceAddress,
            deleteModelCatalogSource,
            deleteModelCatalogModel,
            deleteModelCatalogMachine,
            acknowledgeModelCatalogUnreadable,
        },
    }),
}))

vi.mock('@tanstack/react-router', () => ({
    useNavigate: () => navigateMock,
}))

// A gateway as the hub stores it: its address and, per agent, the settings that are not a key.
// Which machines hold a key is in each machine's `holds` below.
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
    claude: { authEnvName: 'ANTHROPIC_AUTH_TOKEN', fastModel: 'qwen4-flash', context1m: false },
    discoveredAt: 1000,
}

function model(overrides: Partial<ModelCatalogModel> & Pick<ModelCatalogModel, 'id' | 'sourceId' | 'model'>): ModelCatalogModel {
    return { agents: ['claude', 'dsh'], shownInPicker: true, origin: 'machine', ...overrides }
}

const MODELS: ModelCatalogModel[] = [
    model({ id: 'm_glm54001', sourceId: 'src_home001', model: 'glm-5.4', name: 'GLM-5.4' }),
    model({ id: 'm_glm53001', sourceId: 'src_home001', model: 'glm-5.3' }),
    // Found on the gateway: listed, but not ticked until the owner ticks it.
    model({ id: 'm_glm53f001', sourceId: 'src_home001', model: 'glm-5.3-flash', agents: ['dsh'], shownInPicker: false, origin: 'discovered' }),
    model({ id: 'm_qwen00001', sourceId: 'src_work001', model: 'qwen4-max', agents: ['claude'] }),
]

const ok = { state: 'reachable', reasonCode: 'ok' } as const
const unreachable = { state: 'unreachable', reasonCode: 'network' } as const
const unauthorized = { state: 'unauthorized', reasonCode: 'http-401' } as const
const noKey = { state: 'skipped', reasonCode: 'no-key' } as const

const HOME_MAC: ModelCatalogMachineStatus = {
    machineId: 'home-mac',
    name: 'Home Mac',
    online: true,
    capable: true,
    collectedAt: 1000,
    claude: { status: 'managed' },
    dsh: { status: 'managed' },
    reachability: {
        src_home001: { claude: ok, dsh: ok, checkedAt: 1000 },
        // The company gateway is not to be reached from home.
        src_work001: { claude: unreachable, dsh: noKey, checkedAt: 1000 },
    },
    // The home machine owns the home gateway's keys, for both agents.
    holds: { claude: 'src_home001', dsh: ['src_home001'] },
    lastReadError: null,
    relayConnected: true,
}

const WORK_MAC: ModelCatalogMachineStatus = {
    machineId: 'work-mac',
    name: 'Company Mac',
    online: true,
    capable: true,
    collectedAt: 1000,
    claude: { status: 'managed' },
    dsh: { status: 'unconfigured' },
    reachability: {
        // The home gateway refuses the company machine's key.
        src_home001: { claude: unauthorized, dsh: noKey, checkedAt: 1000 },
        src_work001: { claude: ok, dsh: noKey, checkedAt: 1000 },
    },
    holds: { claude: 'src_work001', dsh: [] },
    lastReadError: null,
    relayConnected: true,
}

/** The hub's record of the home machine: a call it asked for, one that failed, and one the hub refused to pass on. */
const HOME_CALLS: ModelCallAuditResponse = {
    retainedDays: 7,
    calls: [
        // Newest first, as the hub gives them.
        { at: Date.UTC(2026, 11, 5, 6, 33, 40), sessionId: 'session-1', caller: 'home-mac', provider: 'work-mac', gateway: 'src_work001', model: 'qwen4-max', end: 'ok', reason: null, bytesIn: 12_288, bytesOut: 1_572_864, ms: 8_200 },
        { at: Date.UTC(2026, 11, 5, 6, 32, 5), sessionId: 'session-1', caller: 'home-mac', provider: 'work-mac', gateway: 'src_work001', model: 'qwen4-max', end: 'error', reason: 'the company machine went away', bytesIn: 2_048, bytesOut: 0, ms: 1_200 },
        // Refused before it reached a gateway: no gateway of the list any more, no model, nothing sent.
        { at: Date.UTC(2026, 11, 5, 6, 30, 0), sessionId: null, caller: 'home-mac', provider: null, gateway: 'src_gone00001', model: null, end: 'refused', reason: 'not a token of any live session', bytesIn: 0, bytesOut: 0, ms: 0 },
    ],
}

const WORK_CALLS: ModelCallAuditResponse = { retainedDays: 7, calls: [] }

/** The hub's record since it kept codes and the gateway's status, newest first. */
const CODED_CALLS: ModelCallAuditResponse = {
    retainedDays: 7,
    calls: [
        // The gateway refused the key.
        { at: Date.UTC(2026, 11, 5, 6, 40, 0), sessionId: 'session-1', caller: 'home-mac', provider: 'work-mac', gateway: 'src_work001', model: 'qwen4-max', end: 'error', reason: 'the gateway answered 401', reasonCode: 'gateway-401', status: 401, bytesIn: 2_048, bytesOut: 0, ms: 900 },
        // Refused: the machine holding the key is away; the hub says which machine that is.
        { at: Date.UTC(2026, 11, 5, 6, 39, 0), sessionId: 'session-1', caller: 'home-mac', provider: 'work-mac', gateway: 'src_work001', model: 'qwen4-max', end: 'refused', reason: "the machine holding this gateway's key is not online", reasonCode: 'holder-offline', status: null, bytesIn: 0, bytesOut: 0, ms: 0 },
        // Refused: the machine is online, but its relay line to the hub is not.
        { at: Date.UTC(2026, 11, 5, 6, 38, 0), sessionId: 'session-1', caller: 'home-mac', provider: 'work-mac', gateway: 'src_work001', model: 'qwen4-max', end: 'refused', reason: "the machine holding this gateway's key is not connected to the hub for relaying", reasonCode: 'holder-relay-disconnected', status: null, bytesIn: 0, bytesOut: 0, ms: 0 },
        // Refused for a machine the hub's list no longer names: said by its id.
        { at: Date.UTC(2026, 11, 5, 6, 37, 0), sessionId: 'session-1', caller: 'home-mac', provider: 'mac-gone-01', gateway: 'src_work001', model: 'qwen4-max', end: 'refused', reason: "the machine holding this gateway's key is not online", reasonCode: 'holder-offline', status: null, bytesIn: 0, bytesOut: 0, ms: 0 },
        // A redirect is not an error.
        { at: Date.UTC(2026, 11, 5, 6, 36, 0), sessionId: 'session-1', caller: 'home-mac', provider: 'work-mac', gateway: 'src_work001', model: 'qwen4-max', end: 'ok', reason: null, reasonCode: null, status: 302, bytesIn: 2_048, bytesOut: 512, ms: 300 },
        // Kept before the hub had codes: the hub's sentence as it is.
        { at: Date.UTC(2026, 11, 5, 6, 35, 0), sessionId: 'session-1', caller: 'home-mac', provider: 'work-mac', gateway: 'src_work001', model: 'qwen4-max', end: 'error', reason: 'the company machine went away', bytesIn: 2_048, bytesOut: 0, ms: 1_200 },
        // A code the page has no words for yet: the hub's sentence as it is.
        { at: Date.UTC(2026, 11, 5, 6, 34, 0), sessionId: 'session-1', caller: 'home-mac', provider: 'work-mac', gateway: 'src_work001', model: 'qwen4-max', end: 'error', reason: 'a failure the hub words in a new way', reasonCode: 'worded-newly', status: null, bytesIn: 2_048, bytesOut: 0, ms: 700 },
        // Said to be done, but the gateway's status is an error: not drawn as done.
        { at: Date.UTC(2026, 11, 5, 6, 33, 0), sessionId: 'session-1', caller: 'home-mac', provider: 'work-mac', gateway: 'src_work001', model: 'qwen4-max', end: 'ok', reason: null, reasonCode: null, status: 503, bytesIn: 2_048, bytesOut: 0, ms: 400 },
        // The session gave it up.
        { at: Date.UTC(2026, 11, 5, 6, 32, 0), sessionId: 'session-1', caller: 'home-mac', provider: 'work-mac', gateway: 'src_work001', model: 'qwen4-max', end: 'cancelled', reason: 'cancelled', reasonCode: 'cancelled', status: null, bytesIn: 2_048, bytesOut: 0, ms: 100 },
    ],
    // What the entry did not keep a row for, only counted (for the whole hub, in every machine's answer).
    refusedWithoutToken: { total: 12, lastHour: 3, byReason: { 'no-token': 9, 'token-unknown': 3 } },
    rateLimited: { total: 4, lastHour: 0, byScope: { session: 3, address: 1 } },
}
const NOTHING_BLOCKED: ModelCallAuditResponse = { ...CODED_CALLS, refusedWithoutToken: { total: 0, lastHour: 0, byReason: {} }, rateLimited: { total: 0, lastHour: 0, byScope: { session: 0, address: 0 } } }
const chipOf = (row: HTMLElement, label: string) => within(row).getByText(label)

function status(overrides: Partial<ModelCatalogStatusResponse> = {}): ModelCatalogStatusResponse {
    return {
        disabled: false,
        broken: null,
        unreadable: false,
        catalog: { revision: 3, updatedAt: 1000, sources: [HOME, WORK], models: MODELS },
        machines: [HOME_MAC, WORK_MAC],
        ...overrides,
    }
}

/** What the hub answers a tick with: the same status with the ticked rows changed. */
function statusAfterTick(args: { ids: string[]; shown: boolean }): ModelCatalogStatusResponse {
    return status({
        catalog: {
            revision: 4,
            updatedAt: 2000,
            sources: [HOME, WORK],
            models: MODELS.map((entry) => (args.ids.includes(entry.id) ? { ...entry, shownInPicker: args.shown } : entry)),
        },
    })
}

function renderPage() {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = render(
        <QueryClientProvider client={queryClient}>
            <I18nProvider>
                <SettingsModelsPage />
            </I18nProvider>
        </QueryClientProvider>,
    )
    return { queryClient, view }
}

/** The "Machines" section: its heading names it. */
const machinesSection = () => screen.getByRole('heading', { name: 'Machines' }).closest('section') as HTMLElement
/** The row of one machine in the machines section: its name is the first thing in it. */
const machineRow = (name: string) => within(machinesSection()).getByText(name).closest('div.flex.items-start') as HTMLElement
const checkbox = (name: string) => screen.getByRole('checkbox', { name }) as HTMLInputElement
/** The whole block of one machine in the machines section: its line of name and status, its buttons, and the line said under them. */
const machineBlock = (name: string) => {
    let node: HTMLElement | null = within(machinesSection()).getByText(name, { selector: 'span' })
    // Up to the line that holds both a status word (online / offline) and the block's buttons; the block is the one around that line.
    while (node && !(within(node).queryByText(/^(online|offline)$/, { selector: 'span' }) && within(node).queryAllByRole('button').length > 0)) {
        node = node.parentElement
    }
    return (node as HTMLElement | null)?.parentElement as HTMLElement
}
const saveButtonOf = (field: HTMLElement) => within(field.closest('form') as HTMLElement).getByRole('button', { name: 'Save' })
/** The "Recent calls" block of one machine, by machine id. */
const callsBlock = (machineId: string) => screen.getByTestId(`model-calls-${machineId}`)
const callsSection = () => screen.getByRole('region', { name: 'Recent calls' })

describe('SettingsModelsPage (the tick list)', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        getModelCatalog.mockResolvedValue(status())
        getModelCatalogCalls.mockImplementation(async (machineId: string) => (machineId === 'home-mac' ? HOME_CALLS : WORK_CALLS))
        setModelCatalogModelsShown.mockImplementation(async (args: { ids: string[]; shown: boolean }) => statusAfterTick(args))
        updateModelCatalogSource.mockResolvedValue(status())
        addModelCatalogModel.mockResolvedValue(status())
        updateModelCatalogModel.mockResolvedValue(status())
        discoverModelCatalogSource.mockResolvedValue(status())
        recollectModelCatalogMachine.mockResolvedValue(status())
        recollectModelCatalog.mockResolvedValue(status())
        probeModelCatalogMachine.mockResolvedValue(status())
        deleteModelCatalog.mockResolvedValue({ disabled: true, broken: null, unreadable: false, catalog: null, machines: [HOME_MAC, WORK_MAC] })
        setModelCatalogSourceAddress.mockResolvedValue(status())
        deleteModelCatalogMachine.mockImplementation(async (machineId: string) => status({ machines: [HOME_MAC, WORK_MAC].filter((machine) => machine.machineId !== machineId) }))
        deleteModelCatalogSource.mockImplementation(async (sourceId: string) => status({ catalog: { revision: 4, updatedAt: 2000, sources: status().catalog!.sources.filter((source) => source.id !== sourceId), models: MODELS.filter((model) => model.sourceId !== sourceId) } }))
        deleteModelCatalogModel.mockImplementation(async (modelId: string) => status({ catalog: { revision: 4, updatedAt: 2000, sources: [HOME, WORK], models: MODELS.filter((model) => model.id !== modelId) } }))
    })

    afterEach(cleanup)

    it('says the list is turned off and stays off, and no longer promises that machines are read by themselves', async () => {
        getModelCatalog.mockResolvedValue({
            disabled: true,
            broken: null,
            unreadable: false,
            catalog: null,
            machines: [
                { ...HOME_MAC, collectedAt: null, claude: { status: 'not-collected' }, dsh: { status: 'not-collected' }, reachability: {} },
            ],
        })
        renderPage()

        expect(await screen.findByText('The model list is turned off')).toBeInTheDocument()
        expect(screen.getByText(/It stays off/)).toHaveTextContent('"Read again"')
        expect(screen.queryByText('Nothing has been read from your machines yet')).toBeNull()
        // Reading a machine again is the way back on.
        expect(within(machineRow('Home Mac')).getByRole('button', { name: 'Read again' })).toBeEnabled()
    })

    it('says the machines are read by themselves while nothing has come from them yet', async () => {
        getModelCatalog.mockResolvedValue({
            disabled: false,
            broken: null,
            unreadable: false,
            catalog: null,
            machines: [
                { ...HOME_MAC, collectedAt: null, claude: { status: 'not-collected' }, dsh: { status: 'not-collected' }, reachability: {} },
                { ...WORK_MAC, online: false, collectedAt: null, claude: { status: 'not-collected' }, dsh: { status: 'not-collected' }, reachability: {} },
            ],
        })
        renderPage()

        expect(await screen.findByText('Nothing has been read from your machines yet')).toBeInTheDocument()
        expect(screen.getByText(/Each machine is read by itself as soon as it connects/)).toHaveTextContent('"Read again"')
        // The machines are listed to be asked again; one that is away cannot be.
        expect(screen.getAllByText('Claude Code · Not read yet')).toHaveLength(2)
        expect(within(machineRow('Home Mac')).getByRole('button', { name: 'Read again' })).toBeEnabled()
        expect(within(machineRow('Company Mac')).getByRole('button', { name: 'Read again' })).toBeDisabled()
        expect(within(machineRow('Company Mac')).getByRole('button', { name: 'Test connection' })).toBeDisabled()
        expect(within(machineRow('Company Mac')).getByText('offline')).toBeInTheDocument()
        // Nothing is on, so there is nothing to turn off.
        expect(screen.queryByRole('button', { name: 'Turn off' })).toBeNull()
    })

    it('counts the gateways and the ticked models, and says whether the machines follow', async () => {
        renderPage()
        expect(await screen.findByText('2 gateways · 3 models ticked · machines in sync')).toBeInTheDocument()
    })

    it('names the machines that are still to be read', async () => {
        getModelCatalog.mockResolvedValue(status({
            machines: [HOME_MAC, { ...WORK_MAC, collectedAt: null }],
        }))
        renderPage()
        expect(await screen.findByText('2 gateways · 3 models ticked · waiting for Company Mac')).toBeInTheDocument()
    })

    it('says one gateway and one model in the singular', async () => {
        getModelCatalog.mockResolvedValue(status({
            catalog: { revision: 3, updatedAt: 1000, sources: [WORK], models: [MODELS[3]!] },
        }))
        renderPage()
        expect(await screen.findByText('1 gateway · 1 model ticked · machines in sync')).toBeInTheDocument()
    })

    it('shows one group per gateway, with its address, where its keys are, and the Claude Code extras', async () => {
        renderPage()
        const home = await screen.findByRole('region', { name: 'Home gateway' })

        expect(screen.getByRole('region', { name: 'Work gateway' })).toBeInTheDocument()
        expect(screen.getByText('https://home.example.com')).toBeInTheDocument()
        expect(screen.getByText('https://work.example.com')).toBeInTheDocument()
        // No key is in the hub, so the card has nothing of one: no hint, no way to enter one.
        expect(screen.queryByText(/••••/)).toBeNull()
        expect(screen.queryByRole('button', { name: 'Replace key' })).toBeNull()
        expect(screen.queryByLabelText(/key/i)).toBeNull()
        // Each agent the gateway is used by names the machines that hold its key, and whether each is online.
        expect(within(home).getByText('Claude Code key is on')).toBeInTheDocument()
        expect(within(home).getByText('DSH key is on')).toBeInTheDocument()
        // Once for Claude Code and once for DSH: both use the home gateway, whose key the home machine holds.
        expect(within(home).getAllByText('Home Mac · online')).toHaveLength(2)
        expect(within(within(home).getByTestId('key-holders-claude')).getByText('Home Mac · online')).toBeInTheDocument()
        expect(within(within(home).getByTestId('key-holders-dsh')).getByText('Home Mac · online')).toBeInTheDocument()
        // The company gateway is Claude Code's only, and the company machine holds its key.
        const work = screen.getByRole('region', { name: 'Work gateway' })
        expect(within(work).getByText('Claude Code key is on')).toBeInTheDocument()
        expect(within(work).queryByText('DSH key is on')).toBeNull()
        expect(within(work).getAllByText('Company Mac · online')).toHaveLength(1)
        // Only what Claude Code has a key for gets the fast model and the 1M switch.
        expect(screen.getAllByLabelText('Fast model')).toHaveLength(2)
        expect(screen.getAllByRole('checkbox', { name: 'Use 1M context in Claude Code' })).toHaveLength(2)
        expect(screen.getAllByRole('checkbox', { name: 'Use 1M context in Claude Code' })[0]).toBeChecked()
        // The machine list follows the gateways, each with the two ways to ask it again.
        expect(screen.getAllByRole('button', { name: 'Read again' })).toHaveLength(2)
        expect(screen.getAllByRole('button', { name: 'Test connection' })).toHaveLength(2)
    })

    it('lists the groups per machine, as many as the machine has, each saying whether it is for Claude Code or for DSH', async () => {
        // The hub says of each machine which groups it has: the home machine's gateway is Claude Code's and the one behind dsh's default
        // route; the company machine has Claude Code's gateway, the one behind its dsh default route, and two routes of its own.
        const DS_FIXED: ModelCatalogSourceView = { ...WORK, id: 'src_dsfix001', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/anthropic' }
        const GPT: ModelCatalogSourceView = { ...WORK, id: 'src_gptrt001', name: 'gateway', baseUrl: 'https://llm-gateway.example.com/v1' }
        const grouped = status({
            catalog: {
                revision: 3, updatedAt: 1000,
                sources: [HOME, WORK, DS_FIXED, GPT],
                models: [...MODELS,
                    model({ id: 'm_dsflash01', sourceId: 'src_dsfix001', model: 'deepseek-v4-flash', agents: ['dsh'] }),
                    model({ id: 'm_gptsol001', sourceId: 'src_gptrt001', model: 'gpt-6.2-sol', agents: ['dsh'] }),
                    // A gateway that is no machine's group: listed apart, so that nothing is hidden.
                    model({ id: 'm_orphan01', sourceId: 'src_orph0001', model: 'orphan-model', agents: ['claude'] }),
                ],
                machines: undefined,
            } as unknown as ModelCatalogStatusResponse['catalog'],
            machines: [
                { ...HOME_MAC, groups: [{ sourceId: HOME.id, name: HOME.name, agents: ['claude', 'dsh'], dsh: { fixed: true }, models: 3 }] },
                { ...WORK_MAC, groups: [
                    { sourceId: WORK.id, name: WORK.name, agents: ['claude'], models: 1 },
                    { sourceId: DS_FIXED.id, name: 'DeepSeek', agents: ['dsh'], dsh: { fixed: true }, models: 1 },
                    { sourceId: GPT.id, name: 'gateway', agents: ['dsh'], dsh: { routes: ['gateway'] }, models: 1 },
                    { name: 'vendor', agents: ['dsh'], dsh: { routes: ['vendor-c'] }, models: 1, routeModels: [{ id: 'vendor-m-1' }] },
                ] },
            ],
        })
        grouped.catalog!.sources.push({ ...WORK, id: 'src_orph0001', name: 'Orphan gateway', baseUrl: 'https://orphan.example.com' })
        getModelCatalog.mockResolvedValue(grouped)
        renderPage()

        // Each machine is a section of its own, with as many groups as it has — the company machine: Claude Code's, dsh's default route, and two of its own.
        const home = await screen.findByRole('region', { name: 'Home Mac' })
        const company = screen.getByRole('region', { name: 'Company Mac' })
        expect(within(home).getByRole('heading', { name: 'Home Mac' })).toBeInTheDocument()
        expect(within(home).getByText('1 group')).toBeInTheDocument()
        expect(within(company).getByText('4 groups')).toBeInTheDocument()
        expect(within(home).getAllByRole('region')).toHaveLength(1)
        expect(within(company).getAllByRole('region')).toHaveLength(4)
        // Each group says what it is for: DSH's groups are for DSH, Claude Code's for Claude Code; which route of the machine's own it is.
        const homeGateway = within(home).getByRole('region', { name: 'Home gateway' })
        expect(within(homeGateway).getByText('For Claude Code and DSH')).toBeInTheDocument()
        expect(within(homeGateway).getByText('DSH default route')).toBeInTheDocument()
        const workGateway = within(company).getByRole('region', { name: 'Work gateway' })
        expect(within(workGateway).getByText('For Claude Code only')).toBeInTheDocument()
        expect(within(company).getByRole('region', { name: 'gateway' }).textContent).toContain('DSH route gateway')
        expect(within(company).getByRole('region', { name: 'gateway' }).textContent).toContain('For DSH only')
        // A route of the machine's own that reaches no gateway the hub knows is still one of its groups: said by what the route lists.
        expect(within(company).getByRole('region', { name: 'vendor' }).textContent).toContain('vendor-m-1')
        // Every gateway once: the same gateway under two machines would be one card, saying so.
        expect(screen.getAllByRole('region', { name: 'gateway' })).toHaveLength(1)
        expect(screen.getByRole('checkbox', { name: 'GLM-5.4' })).toBeInTheDocument()
        // A gateway no machine has as a group is not hidden: apart, under a heading that says so.
        const apart = screen.getByRole('region', { name: 'Not a group of any machine' })
        expect(within(apart).getByRole('region', { name: 'Orphan gateway' })).toBeInTheDocument()
        // The machine status table follows, as before.
        expect(screen.getByRole('heading', { name: 'Machines' })).toBeInTheDocument()
    })

    it('reads every machine again when asked, and says why when that did not work', async () => {
        renderPage()
        await screen.findByRole('region', { name: 'Home gateway' })
        fireEvent.click(screen.getByRole('button', { name: 'Read all machines again' }))
        await waitFor(() => expect(recollectModelCatalog).toHaveBeenCalledTimes(1))
        await waitFor(() => expect(screen.getByRole('button', { name: 'Read all machines again' })).toBeEnabled())

        recollectModelCatalog.mockRejectedValueOnce(new Error('The hub could not reach a machine'))
        fireEvent.click(screen.getByRole('button', { name: 'Read all machines again' }))
        expect(await screen.findByRole('alert')).toHaveTextContent('The hub could not reach a machine')
    })

    it('lets a machine that is away be forgotten, until it is back', async () => {
        getModelCatalog.mockResolvedValue(status({ machines: [{ ...WORK_MAC, online: false }, HOME_MAC] }))
        renderPage()
        await screen.findByRole('heading', { name: 'Machines' })
        expect(within(machineRow('Company Mac')).getByRole('button', { name: 'Forget this machine' })).toBeInTheDocument()
        expect(within(machineRow('Home Mac')).queryByRole('button', { name: 'Forget this machine' })).toBeNull()
    })

    it('says plainly when no machine holds the key of a gateway, and when the one that does is away', async () => {
        getModelCatalog.mockResolvedValue(status({
            machines: [
                // Nobody holds a key for the home gateway any more.
                { ...HOME_MAC, holds: { claude: null, dsh: [] } },
                // The company machine holds the company gateway's key, but it is away.
                { ...WORK_MAC, online: false },
            ],
        }))
        renderPage()
        const home = await screen.findByRole('region', { name: 'Home gateway' })

        // Once for Claude Code and once for DSH, which both use the home gateway; no machine is named.
        expect(within(home).getAllByText('No machine holds this key')).toHaveLength(2)
        expect(within(within(home).getByTestId('key-holders-claude')).queryByText(/· online|· offline/)).toBeNull()
        expect(within(within(home).getByTestId('key-holders-dsh')).queryByText(/· online|· offline/)).toBeNull()
        expect(screen.getAllByText('No machine holds this key')).toHaveLength(2)
        // The company machine is still named as the holder of the company gateway's key, and said to be away.
        const work = screen.getByRole('region', { name: 'Work gateway' })
        expect(within(within(work).getByTestId('key-holders-claude')).getByText('Company Mac · offline')).toBeInTheDocument()
    })

    it('ticks a model off, tells the hub, and refreshes what the pickers will show', async () => {
        const { queryClient } = renderPage()
        await screen.findByRole('region', { name: 'Home gateway' })
        const invalidate = vi.spyOn(queryClient, 'invalidateQueries')

        expect(checkbox('GLM-5.4')).toBeChecked()
        fireEvent.click(checkbox('GLM-5.4'))

        await waitFor(() => expect(setModelCatalogModelsShown).toHaveBeenCalledWith({ ids: ['m_glm54001'], shown: false }))
        await waitFor(() => expect(checkbox('GLM-5.4')).not.toBeChecked())
        expect(invalidate).toHaveBeenCalledWith({ queryKey: ['machine-claude-models'] })
        expect(invalidate).toHaveBeenCalledWith({ queryKey: ['machine-dsh-models'] })
        expect(invalidate).toHaveBeenCalledWith({ queryKey: ['session-dsh-models'] })
        expect(queryClient.getQueryData<ModelCatalogStatusResponse>(queryKeys.modelCatalog)?.catalog?.models[0]?.shownInPicker).toBe(false)
    })

    it('follows the click at once and puts the tick back when the hub refuses', async () => {
        let refuse!: (error: Error) => void
        setModelCatalogModelsShown.mockImplementation(() => new Promise((_, reject) => { refuse = reject }))
        renderPage()
        await screen.findByRole('region', { name: 'Home gateway' })

        fireEvent.click(checkbox('GLM-5.4'))
        // Optimistic: the box is cleared before the hub has answered.
        await waitFor(() => expect(checkbox('GLM-5.4')).not.toBeChecked())
        expect(checkbox('GLM-5.4')).toBeDisabled()

        await act(async () => { refuse(new Error('The hub said no')) })
        expect(await screen.findByRole('alert')).toHaveTextContent('The hub said no')
        expect(checkbox('GLM-5.4')).toBeChecked()
        expect(checkbox('GLM-5.4')).toBeEnabled()
    })

    it('ticks a model that was only listed, so it appears in the pickers', async () => {
        renderPage()
        await screen.findByRole('region', { name: 'Home gateway' })

        expect(checkbox('glm-5.3-flash')).not.toBeChecked()
        fireEvent.click(checkbox('glm-5.3-flash'))

        await waitFor(() => expect(setModelCatalogModelsShown).toHaveBeenCalledWith({ ids: ['m_glm53f001'], shown: true }))
        await waitFor(() => expect(checkbox('glm-5.3-flash')).toBeChecked())
    })

    it('ticks and unticks a whole gateway at once', async () => {
        renderPage()
        const home = await screen.findByRole('region', { name: 'Home gateway' })

        fireEvent.click(within(home).getByRole('button', { name: 'Tick all' }))
        await waitFor(() => expect(setModelCatalogModelsShown).toHaveBeenCalledWith({ ids: ['m_glm53f001'], shown: true }))
        await waitFor(() => expect(within(home).getByRole('button', { name: 'Untick all' })).toBeInTheDocument())

        fireEvent.click(within(home).getByRole('button', { name: 'Untick all' }))
        await waitFor(() => expect(setModelCatalogModelsShown).toHaveBeenLastCalledWith({
            ids: ['m_glm54001', 'm_glm53001', 'm_glm53f001'],
            shown: false,
        }))
    })

    it('folds a gateway and unfolds it again', async () => {
        renderPage()
        await screen.findByRole('region', { name: 'Home gateway' })

        fireEvent.click(screen.getByRole('button', { name: /Home gateway/ }))
        expect(screen.getByRole('button', { name: /Home gateway/ })).toHaveAttribute('aria-expanded', 'false')
        expect(screen.queryByRole('checkbox', { name: 'GLM-5.4' })).toBeNull()
        expect(screen.queryByText('https://home.example.com')).toBeNull()

        fireEvent.click(screen.getByRole('button', { name: /Home gateway/ }))
        expect(screen.getByRole('button', { name: /Home gateway/ })).toHaveAttribute('aria-expanded', 'true')
        expect(screen.getByRole('checkbox', { name: 'GLM-5.4' })).toBeInTheDocument()
    })

    it('searches the models and leaves out the gateways with no hit', async () => {
        renderPage()
        await screen.findByRole('region', { name: 'Home gateway' })
        const search = screen.getByRole('searchbox', { name: 'Search or type a model name…' })

        fireEvent.change(search, { target: { value: 'qwen' } })

        expect(screen.queryByRole('region', { name: 'Home gateway' })).toBeNull()
        expect(screen.getByRole('region', { name: 'Work gateway' })).toBeInTheDocument()
        expect(screen.getByRole('checkbox', { name: 'qwen4-max' })).toBeInTheDocument()

        fireEvent.change(search, { target: { value: 'nothing like this' } })
        expect(screen.getByText('No model matches.')).toBeInTheDocument()

        // A search also finds the models by their id, and opens every group so a hit is never folded away.
        fireEvent.change(search, { target: { value: '5.3' } })
        expect(screen.getAllByRole('checkbox')).toHaveLength(3)
        expect(screen.getByRole('checkbox', { name: 'glm-5.3-flash' })).toBeInTheDocument()
    })

    it('says of a ticked model the gateway did not list last time, which is why it is still here', async () => {
        getModelCatalog.mockResolvedValue(status({ catalog: { revision: 3, updatedAt: 1000, sources: [HOME, WORK], models: MODELS.map((entry) => (entry.id === 'm_glm54001' ? { ...entry, missing: true } : entry)) } }))
        renderPage()
        await screen.findByRole('region', { name: 'Home gateway' })

        const glmRow = checkbox('GLM-5.4').closest('div.flex.items-start') as HTMLElement
        expect(within(glmRow).getByText('Not listed by the gateway last time')).toBeInTheDocument()
        // Still ticked, still in the pickers: the owner chose it.
        expect(checkbox('GLM-5.4')).toBeChecked()
        const otherRow = checkbox('glm-5.3').closest('div.flex.items-start') as HTMLElement
        expect(within(otherRow).queryByText('Not listed by the gateway last time')).toBeNull()
    })

    it('says next to each model which machines can use it', async () => {
        renderPage()
        await screen.findByRole('region', { name: 'Home gateway' })

        // glm-5.4 and glm-5.3: home reaches them; the home gateway refuses the company machine's key.
        expect(screen.getAllByText('Home Mac ✓')).toHaveLength(3)
        expect(screen.getAllByText('Company Mac ✗ wrong key')).toHaveLength(2)
        // qwen4-max lives on the company gateway, which home cannot connect to.
        expect(screen.getByText('Home Mac ✗ can\'t connect')).toBeInTheDocument()
        expect(screen.getByText('Company Mac ✓')).toBeInTheDocument()
        // glm-5.3-flash is for DSH only; the company machine holds no DSH key.
        expect(screen.getByText('Company Mac ✗ no key')).toBeInTheDocument()
        // An unticked model reads greyed but stays tickable.
        const unticked = checkbox('glm-5.3-flash')
        expect(unticked).toBeEnabled()
        expect(unticked.closest('div.opacity-60')).not.toBeNull()
    })

    it('says a machine that was never asked from is yet to be checked', async () => {
        getModelCatalog.mockResolvedValue(status({
            machines: [{ ...HOME_MAC, reachability: {} }, WORK_MAC],
        }))
        renderPage()
        await screen.findByRole('region', { name: 'Home gateway' })

        expect(screen.getAllByText('Home Mac · not checked yet')).toHaveLength(4)
    })

    it('lists each machine\'s recent calls: when, which gateway and model, how it ended, how much went both ways, how long', async () => {
        renderPage()
        await screen.findByRole('region', { name: 'Home gateway' })

        // One block per machine, asking the hub for that machine's calls.
        expect(getModelCatalogCalls).toHaveBeenCalledWith('home-mac', { signal: expect.any(AbortSignal) })
        expect(getModelCatalogCalls).toHaveBeenCalledWith('work-mac', { signal: expect.any(AbortSignal) })
        expect(within(callsSection()).getByText('Records are kept for 7 days.')).toBeInTheDocument()
        expect(within(callsSection()).getByText('Home Mac', { selector: 'span' })).toBeInTheDocument()
        expect(within(callsSection()).getByText('Company Mac', { selector: 'span' })).toBeInTheDocument()

        const rows = within(callsBlock('home-mac')).getAllByTestId('model-call-row')
        expect(rows).toHaveLength(3)
        // Newest first, as the hub gives them; the time is the viewer's own clock.
        expect(rows[0]).toHaveTextContent(formatCallTime(HOME_CALLS.calls[0]!.at))
        expect(rows[0]).toHaveTextContent('Work gateway · qwen4-max')
        expect(within(rows[0]!).getByText('Done')).toBeInTheDocument()
        expect(rows[0]).toHaveTextContent('Sent 12 KB')
        expect(rows[0]).toHaveTextContent('Received 1.5 MB')
        expect(rows[0]).toHaveTextContent('8.2s')
        // The one that failed says why, in the hub's words.
        expect(within(rows[1]!).getByText('Failed')).toBeInTheDocument()
        expect(rows[1]).toHaveTextContent('the company machine went away')
        expect(rows[1]).toHaveTextContent('1.2s')
        // The one the hub refused never reached a gateway: no sizes and no time, and a gateway the list no
        // longer has is named by its id.
        expect(within(rows[2]!).getByText('Refused')).toBeInTheDocument()
        expect(rows[2]).toHaveTextContent('src_gone00001')
        expect(rows[2]).toHaveTextContent('not a token of any live session')
        expect(rows[2]).not.toHaveTextContent('Sent')
        expect(rows[2]).not.toHaveTextContent('ms')
        // Nothing else of the call is shown: not the session, not which machine made it.
        expect(callsBlock('home-mac')).not.toHaveTextContent('session-1')
    })

    it('says why a call failed or was refused in the page\'s words, by the hub\'s reason code, and the gateway\'s status when it gave one', async () => {
        getModelCatalogCalls.mockImplementation(async (machineId: string) => (machineId === 'home-mac' ? CODED_CALLS : WORK_CALLS))
        renderPage()
        await screen.findByRole('region', { name: 'Home gateway' })

        const rows = within(callsBlock('home-mac')).getAllByTestId('model-call-row')
        // The gateway refused the key: said by its status, once.
        expect(rows[0]).toHaveTextContent('the gateway answered 401')
        expect(rows[0]!.textContent?.split('the gateway answered 401')).toHaveLength(2)
        // Refused because the machine holding the key is away: why, and which machine (by name when the hub's list has it, by id otherwise).
        expect(rows[1]).toHaveTextContent("the machine holding the gateway's key is not online")
        expect(rows[1]).toHaveTextContent('the machine that holds the key: Company Mac')
        expect(rows[1]).not.toHaveTextContent('work-mac')
        expect(rows[2]).toHaveTextContent("the machine holding the key is online, but its relay line to the hub is not")
        expect(rows[3]).toHaveTextContent('the machine that holds the key: mac-gone-01')
        // A redirect is not an error.
        expect(chipOf(rows[4]!, 'Done')).toHaveClass('border-emerald-500/30')
        expect(rows[4]).toHaveTextContent('the gateway answered 302')
        // A row from before the hub had codes, and a code the page has no words for: the hub's sentence as it is.
        expect(rows[5]).toHaveTextContent('the company machine went away')
        expect(rows[6]).toHaveTextContent('a failure the hub words in a new way')
        expect(rows[6]).not.toHaveTextContent('worded-newly')
        expect(rows[8]).toHaveTextContent('the session gave the call up')
    })

    it('says every code the hub keeps a row for in the page\'s own words: no raw key, no hub English', async () => {
        // Every row of the page's table of code → sentence, rendered: a key that points at nothing shows as the
        // hub's sentence or as the key, and one that points at another code's sentence shows that sentence.
        const countedOnly = ['no-token', 'rate-limited-session', 'rate-limited-address']
        const codes = MODEL_CALL_REASON_CODES.filter((code) => !countedOnly.includes(code))
        getModelCatalogCalls.mockResolvedValue({
            retainedDays: 7,
            calls: codes.map((code, index) => ({
                at: Date.UTC(2026, 11, 5, 6, 40, 0) - index * 1000, sessionId: 'session-1', caller: 'home-mac', provider: 'work-mac',
                gateway: 'src_work001', model: 'qwen4-max', end: code === 'cancelled' ? 'cancelled' : 'error',
                reason: `hub words for ${code}`, reasonCode: code, status: null, bytesIn: 2_048, bytesOut: 0, ms: 700,
            })),
        })
        renderPage()
        const rows = await within(await screen.findByTestId('model-calls-home-mac')).findAllByTestId('model-call-row')
        expect(rows).toHaveLength(codes.length)

        const english: Record<string, string> = en
        codes.forEach((code, index) => {
            const sentence = english[`modelCatalog.calls.reason.${code}`]
            expect(sentence, `en has a sentence for ${code}`).toBeTruthy()
            expect(rows[index]).toHaveTextContent(sentence!)
            expect(rows[index]).not.toHaveTextContent('modelCatalog.')
            expect(rows[index]).not.toHaveTextContent(`hub words for ${code}`)
        })
    })

    it('never draws a call the gateway answered with an error as done', async () => {
        getModelCatalogCalls.mockImplementation(async (machineId: string) => (machineId === 'home-mac' ? CODED_CALLS : WORK_CALLS))
        renderPage()
        await screen.findByRole('region', { name: 'Home gateway' })

        const rows = within(callsBlock('home-mac')).getAllByTestId('model-call-row')
        expect(chipOf(rows[0]!, 'Failed')).toHaveClass('border-red-500/30')
        // Said to be done, but the gateway's status is an error.
        expect(chipOf(rows[7]!, 'Failed')).toHaveClass('border-red-500/30')
        expect(within(rows[7]!).queryByText('Done')).toBeNull()
    })

    it('counts, apart from the rows, the calls the entry blocked: refused for want of a valid session, and rate-limited', async () => {
        getModelCatalogCalls.mockImplementation(async (machineId: string) => (machineId === 'home-mac' ? CODED_CALLS : WORK_CALLS))
        renderPage()
        await screen.findByRole('region', { name: 'Home gateway' })

        // Once for the whole hub, not under a machine; in all and in the last hour.
        const counts = within(callsSection()).getAllByText('Blocked at the entry: 12 without a valid session, 4 over the rate limit (in the last hour: 3 and 0).')
        expect(counts).toHaveLength(1)
        expect(counts[0]).toHaveClass('text-[var(--app-hint)]')
    })

    it('says so, faintly, when nothing was blocked', async () => {
        getModelCatalogCalls.mockImplementation(async (machineId: string) => (machineId === 'home-mac' ? NOTHING_BLOCKED : WORK_CALLS))
        renderPage()
        await screen.findByRole('region', { name: 'Home gateway' })

        expect(within(callsSection()).getByText('Blocked at the entry: 0 without a valid session, 0 over the rate limit (in the last hour: 0 and 0).')).toBeInTheDocument()
    })

    it('counts nothing when the hub keeps no such count', async () => {
        // A hub from before it counted these: the answer has no such fields, and the page says nothing of them.
        renderPage()
        await screen.findByRole('region', { name: 'Home gateway' })

        expect(within(callsSection()).queryByText(/Blocked at the entry/)).toBeNull()
    })

    it('says so when a machine has made no calls yet', async () => {
        getModelCatalogCalls.mockResolvedValue({ retainedDays: 7, calls: [] })
        renderPage()
        await screen.findByRole('region', { name: 'Home gateway' })

        expect(within(callsBlock('home-mac')).getByText('No calls yet')).toBeInTheDocument()
        expect(within(callsBlock('work-mac')).getByText('No calls yet')).toBeInTheDocument()
        expect(screen.queryByTestId('model-call-row')).toBeNull()
    })

    it('says so when the calls cannot be read, and offers to read them again', async () => {
        getModelCatalogCalls.mockRejectedValue(new Error('hub down'))
        renderPage()
        await screen.findByRole('region', { name: 'Home gateway' })

        expect(within(callsBlock('home-mac')).getByRole('alert')).toHaveTextContent('Could not read the calls')
        expect(within(callsBlock('work-mac')).getByRole('alert')).toHaveTextContent('Could not read the calls')
        expect(within(callsSection()).getByRole('button', { name: 'Refresh' })).toBeEnabled()
    })

    it('reads the calls again when asked, for every machine', async () => {
        renderPage()
        await screen.findByRole('region', { name: 'Home gateway' })
        await within(callsBlock('home-mac')).findAllByTestId('model-call-row')
        const before = getModelCatalogCalls.mock.calls.length

        fireEvent.click(within(callsSection()).getByRole('button', { name: 'Refresh' }))

        // Once more per machine, and only the calls: the model list itself is not asked again.
        await waitFor(() => expect(getModelCatalogCalls.mock.calls.length).toBe(before + 2))
        expect(getModelCatalog).toHaveBeenCalledTimes(1)
        await waitFor(() => expect(within(callsSection()).getByRole('button', { name: 'Refresh' })).toBeEnabled())
    })

    it('asks again for the calls by itself while the page is open, every 15 seconds', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
        try {
            renderPage()
            // Once per machine to begin with.
            await act(async () => { await vi.advanceTimersByTimeAsync(0) })
            expect(getModelCatalogCalls).toHaveBeenCalledTimes(2)

            // Not yet: 14 seconds is too soon.
            await act(async () => { await vi.advanceTimersByTimeAsync(MODEL_CALLS_POLL_MS - 1000) })
            expect(getModelCatalogCalls).toHaveBeenCalledTimes(2)
            await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
            expect(getModelCatalogCalls).toHaveBeenCalledTimes(4)
        } finally {
            vi.useRealTimers()
        }
    })

    it('saves the fast model and the 1M switch of a gateway', async () => {
        renderPage()
        await screen.findByRole('region', { name: 'Home gateway' })

        const fastModel = screen.getAllByLabelText('Fast model')[0]!
        fireEvent.change(fastModel, { target: { value: 'glm-5.3-flash' } })
        fireEvent.click(saveButtonOf(fastModel))
        await waitFor(() => expect(updateModelCatalogSource).toHaveBeenCalledWith('src_home001', { fastModel: 'glm-5.3-flash' }))

        fireEvent.click(screen.getAllByRole('checkbox', { name: 'Use 1M context in Claude Code' })[0]!)
        await waitFor(() => expect(updateModelCatalogSource).toHaveBeenCalledWith('src_home001', { context1m: false }))
    })

    it('pins a gateway relay to a machine and clears the pin', async () => {
        updateModelCatalogSource.mockResolvedValue(status())
        renderPage()
        await screen.findByRole('region', { name: 'Home gateway' })

        const relay = within(screen.getByRole('region', { name: 'Home gateway' })).getByLabelText('Relay through machine') as HTMLSelectElement
        expect(relay).toHaveValue('')
        fireEvent.change(relay, { target: { value: 'work-mac' } })
        fireEvent.click(saveButtonOf(relay))
        await waitFor(() => expect(updateModelCatalogSource).toHaveBeenCalledWith('src_home001', { relayMachineId: 'work-mac' }))

        // A gateway pinned elsewhere can be unpinned again (null, not an empty string).
        getModelCatalog.mockResolvedValue(status({
            catalog: { revision: 4, updatedAt: 2000, sources: [{ ...HOME, relayMachineId: 'work-mac' }, WORK], models: MODELS },
        }))
        cleanup()
        renderPage()
        await screen.findByRole('region', { name: 'Home gateway' })
        const pinned = within(screen.getByRole('region', { name: 'Home gateway' })).getByLabelText('Relay through machine') as HTMLSelectElement
        expect(pinned).toHaveValue('work-mac')
        fireEvent.change(pinned, { target: { value: '' } })
        fireEvent.click(saveButtonOf(pinned))
        await waitFor(() => expect(updateModelCatalogSource).toHaveBeenLastCalledWith('src_home001', { relayMachineId: null }))
    })

    it('renames a gateway', async () => {
        renderPage()
        await screen.findByRole('region', { name: 'Home gateway' })

        // The first Rename belongs to the gateway card; the others to the model rows.
        fireEvent.click(screen.getAllByRole('button', { name: 'Rename' })[0]!)
        const nameField = screen.getByLabelText('Gateway name')
        fireEvent.change(nameField, { target: { value: 'My gateway' } })
        fireEvent.click(saveButtonOf(nameField))

        await waitFor(() => expect(updateModelCatalogSource).toHaveBeenCalledWith('src_home001', { name: 'My gateway' }))
    })

    it('changes the address of a gateway', async () => {
        setModelCatalogSourceAddress.mockResolvedValue(status({ catalog: { revision: 4, updatedAt: 2000, sources: [{ ...WORK, baseUrl: 'https://work2.example.com' }], models: MODELS } }))
        renderPage()
        await screen.findByRole('region', { name: 'Work gateway' })

        fireEvent.click(within(screen.getByRole('region', { name: 'Work gateway' })).getByRole('button', { name: 'Change address' }))
        const addressField = screen.getByLabelText('Gateway address')
        expect(addressField).toHaveValue('https://work.example.com')
        fireEvent.change(addressField, { target: { value: 'https://work2.example.com' } })
        fireEvent.click(saveButtonOf(addressField))

        await waitFor(() => expect(setModelCatalogSourceAddress).toHaveBeenCalledWith('src_work001', 'https://work2.example.com'))
        expect(updateModelCatalogSource).not.toHaveBeenCalled()
        await screen.findByText('https://work2.example.com')
    })

    it('says the hub\'s reason when another gateway already has that address', async () => {
        const body = JSON.stringify({ error: 'The gateway Home gateway already has this address', code: 'gateway-exists' })
        setModelCatalogSourceAddress.mockRejectedValue(new ApiError(`HTTP 409 Conflict: ${body}`, 409, 'gateway-exists', body))
        renderPage()
        await screen.findByRole('region', { name: 'Work gateway' })

        fireEvent.click(within(screen.getByRole('region', { name: 'Work gateway' })).getByRole('button', { name: 'Change address' }))
        const addressField = screen.getByLabelText('Gateway address')
        fireEvent.change(addressField, { target: { value: 'https://home.example.com' } })
        fireEvent.click(saveButtonOf(addressField))

        const alert = await screen.findByRole('alert')
        expect(alert).toHaveTextContent('The gateway Home gateway already has this address')
        expect(alert).not.toHaveTextContent('HTTP')
    })

    it('deletes a gateway after asking, and its group is gone', async () => {
        renderPage()
        await screen.findByRole('region', { name: 'Work gateway' })

        fireEvent.click(within(screen.getByRole('region', { name: 'Work gateway' })).getByRole('button', { name: 'Delete gateway' }))
        const dialog = await screen.findByRole('dialog', { name: 'Delete this gateway?' })
        expect(dialog).toHaveTextContent('Work gateway and its models are removed from the list.')
        expect(deleteModelCatalogSource).not.toHaveBeenCalled()
        fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))

        await waitFor(() => expect(deleteModelCatalogSource).toHaveBeenCalledTimes(1))
        expect(deleteModelCatalogSource).toHaveBeenCalledWith('src_work001')
        await waitFor(() => expect(screen.queryByRole('region', { name: 'Work gateway' })).toBeNull())
        expect(screen.getByRole('region', { name: 'Home gateway' })).toBeInTheDocument()
    })

    it('keeps the list as it is when the hub refuses to delete a gateway, and says why', async () => {
        // The hub names the machines that still hold a key of the gateway.
        const body = JSON.stringify({ error: 'Home Mac and Company Mac still hold a key of this gateway', code: 'gateway-in-use' })
        deleteModelCatalogSource.mockRejectedValue(new ApiError(`HTTP 409 Conflict: ${body}`, 409, 'gateway-in-use', body))
        renderPage()
        await screen.findByRole('region', { name: 'Work gateway' })

        fireEvent.click(within(screen.getByRole('region', { name: 'Work gateway' })).getByRole('button', { name: 'Delete gateway' }))
        const dialog = await screen.findByRole('dialog', { name: 'Delete this gateway?' })
        fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))

        await waitFor(() => expect(dialog).toHaveTextContent('Home Mac and Company Mac still hold a key of this gateway'))
        expect(dialog).not.toHaveTextContent('HTTP')
        // While the dialog is open the page behind it is hidden from the accessibility tree; the list is still all there.
        expect(screen.getByRole('region', { name: 'Work gateway', hidden: true })).toBeInTheDocument()
        fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
        expect(screen.getByRole('region', { name: 'Work gateway' })).toBeInTheDocument()
    })

    it('does not show the refusal of one deletion inside the dialog of another opened after the first was closed', async () => {
        // The hub's answer to deleting the gateway takes a while, and then refuses.
        let refuseGateway!: (error: Error) => void
        deleteModelCatalogSource.mockImplementation(() => new Promise((_, reject) => { refuseGateway = reject }))
        renderPage()
        await screen.findByRole('region', { name: 'Work gateway' })

        // Ask to delete the gateway, confirm, and close the dialog while the answer is still out.
        fireEvent.click(within(screen.getByRole('region', { name: 'Work gateway' })).getByRole('button', { name: 'Delete gateway' }))
        const gatewayDialog = await screen.findByRole('dialog', { name: 'Delete this gateway?' })
        fireEvent.click(within(gatewayDialog).getByRole('button', { name: 'Delete' }))
        await waitFor(() => expect(deleteModelCatalogSource).toHaveBeenCalledTimes(1))
        fireEvent.keyDown(document, { key: 'Escape', code: 'Escape' })
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

        // Now ask to delete a model: a dialog of its own.
        const glmRow = checkbox('glm-5.3').closest('div.flex.items-start') as HTMLElement
        fireEvent.click(within(glmRow).getByRole('button', { name: 'Delete model' }))
        const modelDialog = await screen.findByRole('dialog', { name: 'Delete this model?' })

        // The gateway's refusal arrives now. It belongs under the list (its own dialog is gone), not in the model's dialog.
        const body = JSON.stringify({ error: 'Home Mac and Company Mac still hold a key of this gateway', code: 'gateway-in-use' })
        await act(async () => { refuseGateway(new ApiError(`HTTP 409 Conflict: ${body}`, 409, 'gateway-in-use', body)) })

        expect(modelDialog).toHaveTextContent('Delete this model?')
        expect(modelDialog).not.toHaveTextContent('still hold a key of this gateway')
        expect(document.body).toHaveTextContent('Home Mac and Company Mac still hold a key of this gateway')
        // Once the model's dialog is closed, the refusal is there under the list, in the page's own place for it.
        fireEvent.click(within(modelDialog).getByRole('button', { name: 'Cancel' }))
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
        expect(screen.getByRole('alert')).toHaveTextContent('Home Mac and Company Mac still hold a key of this gateway')
        expect(screen.getByRole('region', { name: 'Work gateway' })).toBeInTheDocument()
    })

    it('deletes a model after asking', async () => {
        renderPage()
        await screen.findByRole('region', { name: 'Home gateway' })

        const glmRow = checkbox('glm-5.3').closest('div.flex.items-start') as HTMLElement
        fireEvent.click(within(glmRow).getByRole('button', { name: 'Delete model' }))
        const dialog = await screen.findByRole('dialog', { name: 'Delete this model?' })
        expect(dialog).toHaveTextContent('glm-5.3 is removed from the list on every machine.')
        expect(deleteModelCatalogModel).not.toHaveBeenCalled()
        fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))

        await waitFor(() => expect(deleteModelCatalogModel).toHaveBeenCalledWith('m_glm53001'))
        await waitFor(() => expect(screen.queryByRole('checkbox', { name: 'glm-5.3' })).toBeNull())
        expect(checkbox('GLM-5.4')).toBeInTheDocument()
    })

    it('says in the page\'s words when a gateway is given a name another gateway has', async () => {
        const body = JSON.stringify({ error: 'Another gateway is already named Home gateway', code: 'name-taken' })
        updateModelCatalogSource.mockRejectedValue(new ApiError(`HTTP 409 Conflict: ${body}`, 409, 'name-taken', body))
        renderPage()
        await screen.findByRole('region', { name: 'Work gateway' })

        fireEvent.click(within(screen.getByRole('region', { name: 'Work gateway' })).getAllByRole('button', { name: 'Rename' })[0]!)
        const nameField = screen.getByLabelText('Gateway name')
        fireEvent.change(nameField, { target: { value: 'Home gateway' } })
        fireEvent.click(saveButtonOf(nameField))

        const alert = await screen.findByRole('alert')
        expect(alert).toHaveTextContent('Another gateway already has this name.')
        expect(alert).not.toHaveTextContent('Another gateway is already named')
        expect(alert).not.toHaveTextContent('HTTP')
    })

    it('gives a model a name of its own', async () => {
        renderPage()
        await screen.findByRole('region', { name: 'Home gateway' })

        const glmRow = checkbox('glm-5.3').closest('div.flex.items-start') as HTMLElement
        fireEvent.click(within(glmRow).getByRole('button', { name: 'Rename' }))
        const nameField = screen.getByLabelText('Display name')
        fireEvent.change(nameField, { target: { value: 'GLM cheap' } })
        fireEvent.click(saveButtonOf(nameField))

        await waitFor(() => expect(updateModelCatalogModel).toHaveBeenCalledWith('m_glm53001', { name: 'GLM cheap' }))
    })

    it('says the hub\'s reason when a model cannot be renamed, not the HTTP status line', async () => {
        // The model was removed elsewhere while its row was still on the page.
        const body = JSON.stringify({ error: 'Model not found' })
        updateModelCatalogModel.mockRejectedValue(new ApiError(`HTTP 409 Conflict: ${body}`, 409, 'Model not found', body))
        renderPage()
        await screen.findByRole('region', { name: 'Home gateway' })

        const glmRow = checkbox('glm-5.3').closest('div.flex.items-start') as HTMLElement
        fireEvent.click(within(glmRow).getByRole('button', { name: 'Rename' }))
        const nameField = screen.getByLabelText('Display name')
        fireEvent.change(nameField, { target: { value: 'GLM cheap' } })
        fireEvent.click(saveButtonOf(nameField))

        const alert = await screen.findByRole('alert')
        expect(alert).toHaveTextContent('Model not found')
        expect(alert).not.toHaveTextContent('HTTP')
        expect(alert).not.toHaveTextContent('{')
    })

    it('says a sentence of its own when the hub gave no reason at all', async () => {
        // What a proxy in front of the hub answers is not the hub's JSON.
        updateModelCatalogModel.mockRejectedValue(new ApiError('HTTP 502 Bad Gateway: <html>Bad Gateway</html>', 502, undefined, '<html>Bad Gateway</html>'))
        renderPage()
        await screen.findByRole('region', { name: 'Home gateway' })

        const glmRow = checkbox('glm-5.3').closest('div.flex.items-start') as HTMLElement
        fireEvent.click(within(glmRow).getByRole('button', { name: 'Rename' }))
        const nameField = screen.getByLabelText('Display name')
        fireEvent.change(nameField, { target: { value: 'GLM cheap' } })
        fireEvent.click(saveButtonOf(nameField))

        const alert = await screen.findByRole('alert')
        expect(alert).toHaveTextContent(en['modelCatalog.saveError'])
        expect(alert).not.toHaveTextContent('HTTP')
        expect(alert).not.toHaveTextContent('<html>')
    })

    it('adds a model the gateway did not list, by hand', async () => {
        renderPage()
        const home = await screen.findByRole('region', { name: 'Home gateway' })

        fireEvent.change(within(home).getByRole('textbox', { name: 'Model to add' }), { target: { value: 'glm-9-preview' } })
        fireEvent.click(within(home).getByRole('button', { name: 'Add' }))

        await waitFor(() => expect(addModelCatalogModel).toHaveBeenCalledWith({ sourceId: 'src_home001', model: 'glm-9-preview' }))
    })

    it('reads a gateway model list again', async () => {
        renderPage()
        await screen.findByRole('region', { name: 'Work gateway' })

        fireEvent.click(screen.getAllByRole('button', { name: 'Read the gateway model list' })[1]!)

        await waitFor(() => expect(discoverModelCatalogSource).toHaveBeenCalledWith('src_work001'))
    })

    it('asks a machine to be read again and to try its gateways', async () => {
        renderPage()
        await screen.findByRole('heading', { name: 'Machines' })

        expect(screen.getAllByText('Claude Code · Ready')).toHaveLength(2)
        expect(screen.getByText('DSH · Not set up on this machine')).toBeInTheDocument()

        fireEvent.click(within(machineRow('Home Mac')).getByRole('button', { name: 'Read again' }))
        await waitFor(() => expect(recollectModelCatalogMachine).toHaveBeenCalledWith('home-mac'))
        await waitFor(() => expect(within(machineRow('Home Mac')).getByRole('button', { name: 'Read again' })).toBeEnabled())

        fireEvent.click(within(machineRow('Home Mac')).getByRole('button', { name: 'Test connection' }))
        await waitFor(() => expect(probeModelCatalogMachine).toHaveBeenCalledWith('home-mac'))
    })

    it('says when asking a machine did not work', async () => {
        probeModelCatalogMachine.mockRejectedValue(new Error('Machine went away'))
        renderPage()
        await screen.findByRole('heading', { name: 'Machines' })

        fireEvent.click(screen.getAllByRole('button', { name: 'Test connection' })[0]!)

        expect(await screen.findByRole('alert')).toHaveTextContent('Machine went away')
    })

    it('says of each machine whether it can relay, apart from whether it is online', async () => {
        // Online, but its runner's relay line to the hub is not up: the list can be read from it, its sessions cannot call through the hub.
        getModelCatalog.mockResolvedValue(status({ machines: [HOME_MAC, { ...WORK_MAC, relayConnected: false }] }))
        renderPage()
        await screen.findByRole('heading', { name: 'Machines' })

        expect(within(machineRow('Home Mac')).getByText('Can relay')).toBeInTheDocument()
        expect(within(machineRow('Company Mac')).getByText('Cannot relay')).toBeInTheDocument()
        expect(within(machineRow('Company Mac')).getByText('online')).toBeInTheDocument()
    })

    it('says when a machine\'s last read failed, when, and why', async () => {
        getModelCatalog.mockResolvedValue(status({ machines: [{ ...HOME_MAC, lastReadError: { at: Date.UTC(2026, 11, 6, 1, 2, 3), code: 'timeout' } }, WORK_MAC] }))
        renderPage()
        await screen.findByRole('heading', { name: 'Machines' })

        expect(within(machineRow('Home Mac')).getByText(`The last read (${formatCallTime(Date.UTC(2026, 11, 6, 1, 2, 3))}) failed: the machine did not answer in time.`)).toBeInTheDocument()
        expect(within(machineRow('Company Mac')).queryByText(/failed/)).toBeNull()
    })

    it('says a reason it has no words for as the hub\'s code', async () => {
        getModelCatalog.mockResolvedValue(status({ machines: [{ ...HOME_MAC, lastReadError: { at: 0, code: 'something-new' } }, WORK_MAC] }))
        renderPage()
        await screen.findByRole('heading', { name: 'Machines' })

        expect(within(machineRow('Home Mac')).getByText(`The last read (${formatCallTime(0)}) failed: something-new.`)).toBeInTheDocument()
    })

    it('sets a machine the hub no longer knows apart, and forgets it when asked', async () => {
        // Re-registered under another id, or deleted: it is not waiting for anything, and it cannot be asked.
        getModelCatalog.mockResolvedValue(status({ machines: [HOME_MAC, { ...WORK_MAC, gone: true, online: false }] }))
        renderPage()
        await screen.findByRole('heading', { name: 'Machines' })

        const row = machineRow('Company Mac')
        expect(within(row).getByText('No longer known to the hub')).toBeInTheDocument()
        expect(within(row).getByRole('button', { name: 'Read again' })).toBeDisabled()
        expect(within(row).getByRole('button', { name: 'Test connection' })).toBeDisabled()
        expect(screen.getByRole('status')).not.toHaveTextContent('Company Mac')
        fireEvent.click(within(row).getByRole('button', { name: 'Forget this machine' }))

        await waitFor(() => expect(deleteModelCatalogMachine).toHaveBeenCalledWith('work-mac'))
        await waitFor(() => expect(within(machinesSection()).queryByText('Company Mac')).toBeNull())
        expect(within(machinesSection()).getByText('Home Mac')).toBeInTheDocument()
    })

    it('keeps a machine and says why when the hub refuses to forget it', async () => {
        const body = JSON.stringify({ error: 'The list cannot be read', code: 'catalog-unreadable' })
        deleteModelCatalogMachine.mockRejectedValue(new ApiError(`HTTP 409 Conflict: ${body}`, 409, 'catalog-unreadable', body))
        getModelCatalog.mockResolvedValue(status({ machines: [HOME_MAC, { ...WORK_MAC, gone: true }] }))
        renderPage()
        await screen.findByRole('heading', { name: 'Machines' })

        fireEvent.click(within(machineRow('Company Mac')).getByRole('button', { name: 'Forget this machine' }))

        expect(await screen.findByRole('alert')).toHaveTextContent('The list cannot be read')
        expect(within(machinesSection()).getByText('Company Mac')).toBeInTheDocument()
    })

    it('says the list is broken when the hub could not clear the keys an older version kept in it, not that nothing was read yet', async () => {
        getModelCatalog.mockResolvedValue({ disabled: false, broken: 'migration-failed', unreadable: false, catalog: null, machines: [HOME_MAC, WORK_MAC] })
        renderPage()

        const alert = await screen.findByRole('alert')
        expect(alert).toHaveTextContent('The model list is broken')
        expect(alert).toHaveTextContent('it is not read, not changed and not used')
        expect(screen.queryByText('Nothing has been read from your machines yet')).toBeNull()
        expect(screen.queryByRole('button', { name: 'Turn off' })).toBeNull()
        // Nothing can be done to the list from here; the machines can still be looked at.
        expect(screen.getByRole('heading', { name: 'Machines' })).toBeInTheDocument()
    })

    it('says of a list that could not be read nor set aside that nothing was changed and what to do, and asks for no confirmation', async () => {
        // The list in the settings is not the shape this version reads, and the hub could not move it aside (the disk
        // was full): it is left whole where it was, and the page must not send the owner to confirm anything.
        getModelCatalog.mockResolvedValue({ disabled: null, broken: 'unreadable-not-set-aside', unreadable: false, catalog: null, machines: [HOME_MAC, WORK_MAC] })
        renderPage()

        const alert = await screen.findByRole('alert')
        expect(alert).toHaveTextContent('The model list could not be read, and could not be set aside')
        expect(alert).toHaveTextContent('Nothing was changed')
        expect(alert).toHaveTextContent('restart the hub')
        expect(within(alert).queryByRole('button')).toBeNull()
        expect(screen.queryByRole('button', { name: 'Got it' })).toBeNull()
        // Nor is the list claimed to be off, or empty.
        expect(screen.queryByText('The model list is turned off')).toBeNull()
        expect(screen.queryByText('Nothing has been read from your machines yet')).toBeNull()
        expect(screen.queryByRole('button', { name: 'Turn off' })).toBeNull()
    })

    it('claims neither on nor off when the hub cannot say whether the list is on', async () => {
        // `disabled` is null when the hub could not read its settings: not "off", and not "nothing was read yet".
        getModelCatalog.mockResolvedValue({ disabled: null, broken: null, unreadable: false, catalog: null, machines: [HOME_MAC, WORK_MAC] })
        renderPage()

        expect(await screen.findByText('It is not known whether the model list is on right now')).toBeInTheDocument()
        expect(screen.queryByText('The model list is turned off')).toBeNull()
        expect(screen.queryByText('Nothing has been read from your machines yet')).toBeNull()
    })

    it('says the hub\'s sentence, and nothing of on or off, when the hub could not answer what state the list is in', async () => {
        // 503 catalog-status-unavailable: the hub's list is broken and its settings cannot be read.
        const body = JSON.stringify({ error: 'The model list is broken and its settings cannot be read', code: 'catalog-status-unavailable' })
        getModelCatalog.mockRejectedValue(new ApiError(`HTTP 503 Service Unavailable: ${body}`, 503, 'catalog-status-unavailable', body))
        renderPage()

        const alert = await screen.findByRole('alert')
        expect(alert).toHaveTextContent('The model list is broken and its settings cannot be read')
        expect(alert).not.toHaveTextContent('Could not read the model list')
        expect(alert).not.toHaveTextContent('HTTP 503')
        expect(screen.queryByText('Nothing has been read from your machines yet')).toBeNull()
        expect(screen.queryByText('The model list is turned off')).toBeNull()
        expect(screen.queryByRole('button', { name: 'Turn off' })).toBeNull()
        expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
    })

    it('stops saying that a machine\'s last read failed once a read of it succeeds', async () => {
        getModelCatalog.mockResolvedValue(status({ machines: [{ ...HOME_MAC, lastReadError: { at: Date.UTC(2026, 11, 6, 1, 2, 3), code: 'timeout' } }, WORK_MAC] }))
        recollectModelCatalogMachine.mockResolvedValue(status({ machines: [{ ...HOME_MAC, lastReadError: null }, WORK_MAC] }))
        renderPage()
        await screen.findByRole('heading', { name: 'Machines' })
        expect(within(machineRow('Home Mac')).getByText(/failed: the machine did not answer in time/)).toBeInTheDocument()

        fireEvent.click(within(machineRow('Home Mac')).getByRole('button', { name: 'Read again' }))

        await waitFor(() => expect(within(machineRow('Home Mac')).queryByText(/failed:/)).toBeNull())
    })

    it('shows a gateway that other addresses were merged into like any other', async () => {
        // Two spellings of one address were merged on read; the gateway keeps the ids that were merged into it.
        getModelCatalog.mockResolvedValue(status({ catalog: { revision: 3, updatedAt: 1000, sources: [{ ...HOME, formerIds: ['src_old00001'] }, WORK], models: MODELS } }))
        renderPage()

        const home = await screen.findByRole('region', { name: 'Home gateway' })
        expect(within(home).getByText('https://home.example.com')).toBeInTheDocument()
        expect(checkbox('GLM-5.4')).toBeInTheDocument()
        expect(home).not.toHaveTextContent('src_old00001')
    })

    it('says the list could not be read, and confirms it when the owner says so', async () => {
        acknowledgeModelCatalogUnreadable.mockResolvedValue(status())
        getModelCatalog.mockResolvedValue({ disabled: false, broken: null, unreadable: true, catalog: null, machines: [HOME_MAC, WORK_MAC] })
        renderPage()

        const alert = await screen.findByRole('alert')
        expect(alert).toHaveTextContent('The model list could not be read')
        expect(alert).toHaveTextContent('Nothing is written into a new list until you confirm')
        expect(screen.queryByText('Nothing has been read from your machines yet')).toBeNull()
        expect(acknowledgeModelCatalogUnreadable).not.toHaveBeenCalled()

        fireEvent.click(within(alert).getByRole('button', { name: 'Got it' }))

        await waitFor(() => expect(acknowledgeModelCatalogUnreadable).toHaveBeenCalledTimes(1))
        // The hub's answer to the confirmation is the list as it is now: shown.
        await screen.findByRole('region', { name: 'Home gateway' })
        expect(screen.queryByRole('alert')).toBeNull()
    })

    it('says why when the confirmation did not reach the hub', async () => {
        acknowledgeModelCatalogUnreadable.mockRejectedValue(new Error('Failed to fetch'))
        getModelCatalog.mockResolvedValue({ disabled: false, broken: null, unreadable: true, catalog: null, machines: [HOME_MAC, WORK_MAC] })
        renderPage()
        const alert = await screen.findByRole('alert')

        fireEvent.click(within(alert).getByRole('button', { name: 'Got it' }))

        await waitFor(() => expect(alert).toHaveTextContent('Failed to fetch'))
        expect(within(alert).getByRole('button', { name: 'Got it' })).toBeEnabled()
    })

    it('says, without failing, that a machine\'s runner is not back yet when its gateways cannot be tried from the page, and marks nothing unreachable', async () => {
        // Right after a hub restart the machine's runner may not be back: nothing was tried and nothing was recorded;
        // the hub tries again by itself as soon as the runner is. Not a failure, so not red, and no gateway goes grey.
        const body = JSON.stringify({ error: 'The gateways could not be tried from machine home-mac (handlers-not-registered)', code: 'handlers-not-registered' })
        probeModelCatalogMachine.mockRejectedValue(new ApiError(`HTTP 409 Conflict: ${body}`, 409, 'handlers-not-registered', body))
        renderPage()
        await screen.findByRole('heading', { name: 'Machines' })

        fireEvent.click(within(machineRow('Home Mac')).getByRole('button', { name: 'Test connection' }))

        const row = machineBlock('Home Mac')
        expect(await within(row).findByRole('status')).toHaveTextContent('That machine\'s runner is not connected yet; its gateways are tried again on their own as soon as it is.')
        expect(row).not.toHaveTextContent('handlers-not-registered')
        expect(row).not.toHaveTextContent('HTTP')
        expect(within(row).queryByRole('alert')).toBeNull()
        // The row keeps saying what it said; no gateway of it is marked as out of reach.
        expect(within(row).getByText('Claude Code · Ready')).toBeInTheDocument()
        // (One chip per model row of the gateway.)
        expect(within(screen.getByRole('region', { name: 'Home gateway' })).getAllByText('Home Mac ✓').length).toBeGreaterThan(0)
        expect(within(screen.getByRole('region', { name: 'Home gateway' })).queryByText(/Home Mac ✗/)).toBeNull()
        // The two ways to ask are back at once: nothing is pending.
        await waitFor(() => expect(within(row).getByRole('button', { name: 'Test connection' })).toBeEnabled())
    })

    it('takes the note that a machine\'s runner is not back yet away once the hub\'s status shows its gateways were tried since', async () => {
        // The note says "not back yet" and "tried again on their own": once the hub's status shows a later check of the
        // machine's gateways (the runner came back and the hub tried them), it is no longer true and goes by itself.
        const body = JSON.stringify({ error: 'The gateways could not be tried from machine home-mac (handlers-not-registered)', code: 'handlers-not-registered' })
        probeModelCatalogMachine.mockRejectedValue(new ApiError(`HTTP 409 Conflict: ${body}`, 409, 'handlers-not-registered', body))
        const { queryClient } = renderPage()
        await screen.findByRole('heading', { name: 'Machines' })
        fireEvent.click(within(machineRow('Home Mac')).getByRole('button', { name: 'Test connection' }))
        expect(await within(machineBlock('Home Mac')).findByRole('status')).toHaveTextContent('runner is not connected yet')

        // The page polls the status; the next answer has the machine's gateways checked later than before.
        getModelCatalog.mockResolvedValue(status({
            machines: [{ ...HOME_MAC, reachability: { src_home001: { claude: ok, dsh: ok, checkedAt: 9000 }, src_work001: { claude: unreachable, dsh: noKey, checkedAt: 9000 } } }, WORK_MAC],
        }))
        await act(async () => { await queryClient.invalidateQueries({ queryKey: queryKeys.modelCatalog }) })
        await waitFor(() => expect(getModelCatalog).toHaveBeenCalledTimes(2))

        await waitFor(() => expect(within(machineBlock('Home Mac')).queryByText(/runner is not connected yet/)).toBeNull())
    })

    it('keeps the note while the hub\'s status shows nothing was tried since, whatever else changed', async () => {
        const body = JSON.stringify({ error: 'The gateways could not be tried from machine home-mac (handlers-not-registered)', code: 'handlers-not-registered' })
        probeModelCatalogMachine.mockRejectedValue(new ApiError(`HTTP 409 Conflict: ${body}`, 409, 'handlers-not-registered', body))
        const { queryClient } = renderPage()
        await screen.findByRole('heading', { name: 'Machines' })
        fireEvent.click(within(machineRow('Home Mac')).getByRole('button', { name: 'Test connection' }))
        expect(await within(machineBlock('Home Mac')).findByRole('status')).toHaveTextContent('runner is not connected yet')

        // A new answer with the same checks (the machine merely changed something else): the note is still true.
        getModelCatalog.mockResolvedValue(status({ machines: [{ ...HOME_MAC, relayConnected: false }, WORK_MAC] }))
        await act(async () => { await queryClient.invalidateQueries({ queryKey: queryKeys.modelCatalog }) })
        await waitFor(() => expect(getModelCatalog).toHaveBeenCalledTimes(2))

        expect(within(machineBlock('Home Mac')).getByText(/runner is not connected yet/)).toBeInTheDocument()
    })

    it('keeps the note under a machine while only another machine\'s gateways were tried since', async () => {
        // The note is true against its own machine's checks: another machine being tried (its checks move) says nothing
        // about this one's runner.
        const body = JSON.stringify({ error: 'The gateways could not be tried from machine home-mac (handlers-not-registered)', code: 'handlers-not-registered' })
        probeModelCatalogMachine.mockRejectedValue(new ApiError(`HTTP 409 Conflict: ${body}`, 409, 'handlers-not-registered', body))
        const { queryClient } = renderPage()
        await screen.findByRole('heading', { name: 'Machines' })
        fireEvent.click(within(machineRow('Home Mac')).getByRole('button', { name: 'Test connection' }))
        expect(await within(machineBlock('Home Mac')).findByRole('status')).toHaveTextContent('runner is not connected yet')

        // The next answer: the company machine's gateways were tried later; the home machine's were not.
        getModelCatalog.mockResolvedValue(status({
            machines: [HOME_MAC, { ...WORK_MAC, reachability: { ...WORK_MAC.reachability, src_work001: { claude: ok, dsh: noKey, checkedAt: 9000 } } }],
        }))
        await act(async () => { await queryClient.invalidateQueries({ queryKey: queryKeys.modelCatalog }) })
        await waitFor(() => expect(queryClient.getQueryState(queryKeys.modelCatalog)?.dataUpdateCount).toBe(2))
        await act(async () => {})

        expect(within(machineBlock('Home Mac')).getByText(/runner is not connected yet/)).toBeInTheDocument()
    })

    it('keeps the note under a machine while the status cannot be read, and takes it away once it can and shows a later check', async () => {
        // The hub cannot answer the status for a while (a restart on its way): the page keeps what it had, and the note with
        // it; it goes only once the status answers again with a later check of the machine's gateways.
        const body = JSON.stringify({ error: 'The gateways could not be tried from machine home-mac (handlers-not-registered)', code: 'handlers-not-registered' })
        probeModelCatalogMachine.mockRejectedValue(new ApiError(`HTTP 409 Conflict: ${body}`, 409, 'handlers-not-registered', body))
        const { queryClient } = renderPage()
        await screen.findByRole('heading', { name: 'Machines' })
        fireEvent.click(within(machineRow('Home Mac')).getByRole('button', { name: 'Test connection' }))
        expect(await within(machineBlock('Home Mac')).findByRole('status')).toHaveTextContent('runner is not connected yet')

        getModelCatalog.mockRejectedValueOnce(new Error('hub down'))
        await act(async () => { await queryClient.invalidateQueries({ queryKey: queryKeys.modelCatalog }) })
        await waitFor(() => expect(queryClient.getQueryState(queryKeys.modelCatalog)?.status).toBe('error'))
        await act(async () => {})
        expect(within(machineBlock('Home Mac')).getByText(/runner is not connected yet/)).toBeInTheDocument()

        getModelCatalog.mockResolvedValue(status({
            machines: [{ ...HOME_MAC, reachability: { src_home001: { claude: ok, dsh: ok, checkedAt: 9000 } } }, WORK_MAC],
        }))
        await act(async () => { await queryClient.invalidateQueries({ queryKey: queryKeys.modelCatalog }) })
        await waitFor(() => expect(queryClient.getQueryState(queryKeys.modelCatalog)?.status).toBe('success'))
        await waitFor(() => expect(within(machineBlock('Home Mac')).queryByText(/runner is not connected yet/)).toBeNull())
    })

    it('keeps the word of a probe that failed when the hub\'s status moves on: that attempt did fail', async () => {
        const body = JSON.stringify({ error: 'The gateways could not be tried from machine home-mac (probe-failed)', code: 'probe-failed' })
        probeModelCatalogMachine.mockRejectedValue(new ApiError(`HTTP 409 Conflict: ${body}`, 409, 'probe-failed', body))
        const { queryClient } = renderPage()
        await screen.findByRole('heading', { name: 'Machines' })
        fireEvent.click(within(machineRow('Home Mac')).getByRole('button', { name: 'Test connection' }))
        expect(await within(machineBlock('Home Mac')).findByRole('alert')).toHaveTextContent('(probe-failed)')

        getModelCatalog.mockResolvedValue(status({
            machines: [{ ...HOME_MAC, reachability: { ...HOME_MAC.reachability, src_home001: { claude: ok, dsh: ok, checkedAt: 9000 } } }, WORK_MAC],
        }))
        await act(async () => { await queryClient.invalidateQueries({ queryKey: queryKeys.modelCatalog }) })
        await waitFor(() => expect(getModelCatalog).toHaveBeenCalledTimes(2))

        expect(within(machineBlock('Home Mac')).getByRole('alert')).toHaveTextContent('(probe-failed)')
    })

    it('says, without failing, that the machine\'s runner is not back yet when a gateway\'s list is asked for again from its card, and marks nothing unreachable', async () => {
        // The gateway card's "Read the gateway model list" goes through the same probe as the machine row's button, and
        // is answered the same way (409 handlers-not-registered) when the machine holding the key has no runner back yet.
        const body = JSON.stringify({ error: 'The models of this gateway could not be discovered from machine home-mac (handlers-not-registered)', code: 'handlers-not-registered' })
        discoverModelCatalogSource.mockRejectedValue(new ApiError(`HTTP 409 Conflict: ${body}`, 409, 'handlers-not-registered', body))
        renderPage()
        const work = await screen.findByRole('region', { name: 'Work gateway' })

        fireEvent.click(within(work).getByRole('button', { name: 'Read the gateway model list' }))

        await waitFor(() => expect(discoverModelCatalogSource).toHaveBeenCalledWith('src_work001'))
        // Not a failure: the page's own words about this gateway, in the page's language; no red alert, no code, no machine id.
        expect(await within(work).findByRole('status')).toHaveTextContent("The machine that holds this gateway's key has no runner connected yet")
        expect(work).not.toHaveTextContent('handlers-not-registered')
        expect(work).not.toHaveTextContent('home-mac')
        expect(work).not.toHaveTextContent('HTTP')
        expect(within(work).queryByRole('alert')).toBeNull()
        // The card keeps saying what it said of the gateway; the button is back.
        expect(within(work).getByText('Company Mac ✓')).toBeInTheDocument()
        expect(within(work).queryByText(/Company Mac ✗/)).toBeNull()
        await waitFor(() => expect(within(work).getByRole('button', { name: 'Read the gateway model list' })).toBeEnabled())
    })

    it('says the note under a gateway card no more once the hub\'s status shows its key-holding machine was tried since', async () => {
        // The card's note says the key-holding machine "has no runner connected yet": it goes once the status shows that
        // machine was tried again since (the runner is back and the hub read its gateways), as the one under a machine's row does.
        const body = JSON.stringify({ error: 'The models of this gateway could not be discovered from machine work-mac (handlers-not-registered)', code: 'handlers-not-registered' })
        discoverModelCatalogSource.mockRejectedValue(new ApiError(`HTTP 409 Conflict: ${body}`, 409, 'handlers-not-registered', body))
        const { queryClient } = renderPage()
        const work = await screen.findByRole('region', { name: 'Work gateway' })
        fireEvent.click(within(work).getByRole('button', { name: 'Read the gateway model list' }))
        expect(await within(work).findByRole('status')).toHaveTextContent("holds this gateway's key has no runner connected yet")

        // The page polls the status; the next answer has the holder's gateways checked later than before.
        getModelCatalog.mockResolvedValue(status({
            machines: [HOME_MAC, { ...WORK_MAC, reachability: { ...WORK_MAC.reachability, src_work001: { claude: ok, dsh: noKey, checkedAt: 9000 } } }],
        }))
        await act(async () => { await queryClient.invalidateQueries({ queryKey: queryKeys.modelCatalog }) })
        await waitFor(() => expect(queryClient.getQueryState(queryKeys.modelCatalog)?.dataUpdateCount).toBe(2))
        await act(async () => {})

        await waitFor(() => expect(within(work).queryByText(/has no runner connected yet/)).toBeNull())
    })

    it('keeps the note under a gateway card while only a machine that holds no key of it was tried since', async () => {
        const body = JSON.stringify({ error: 'The models of this gateway could not be discovered from machine work-mac (handlers-not-registered)', code: 'handlers-not-registered' })
        discoverModelCatalogSource.mockRejectedValue(new ApiError(`HTTP 409 Conflict: ${body}`, 409, 'handlers-not-registered', body))
        const { queryClient } = renderPage()
        const work = await screen.findByRole('region', { name: 'Work gateway' })
        fireEvent.click(within(work).getByRole('button', { name: 'Read the gateway model list' }))
        expect(await within(work).findByRole('status')).toHaveTextContent("holds this gateway's key has no runner connected yet")

        // The next answer: the home machine's gateways were tried later; the company machine's, which holds this gateway's key, were not.
        getModelCatalog.mockResolvedValue(status({
            machines: [{ ...HOME_MAC, reachability: { src_home001: { claude: ok, dsh: ok, checkedAt: 9000 }, src_work001: { claude: unreachable, dsh: noKey, checkedAt: 9000 } } }, WORK_MAC],
        }))
        await act(async () => { await queryClient.invalidateQueries({ queryKey: queryKeys.modelCatalog }) })
        await waitFor(() => expect(queryClient.getQueryState(queryKeys.modelCatalog)?.dataUpdateCount).toBe(2))
        await act(async () => {})

        expect(within(work).getByText(/has no runner connected yet/)).toBeInTheDocument()
    })

    it('takes the note under a gateway card away when the gateway\'s 1M switch is changed', async () => {
        const body = JSON.stringify({ error: 'The models of this gateway could not be discovered from machine work-mac (handlers-not-registered)', code: 'handlers-not-registered' })
        discoverModelCatalogSource.mockRejectedValue(new ApiError(`HTTP 409 Conflict: ${body}`, 409, 'handlers-not-registered', body))
        renderPage()
        const work = await screen.findByRole('region', { name: 'Work gateway' })
        fireEvent.click(within(work).getByRole('button', { name: 'Read the gateway model list' }))
        expect(await within(work).findByRole('status')).toHaveTextContent("holds this gateway's key has no runner connected yet")

        // Another action of the same card starts: what was said of the one before is not left under it.
        fireEvent.click(within(work).getByRole('checkbox', { name: 'Use 1M context in Claude Code' }))

        await waitFor(() => expect(within(work).queryByText(/has no runner connected yet/)).toBeNull())
    })

    it('still says a gateway list that could not be read for any other reason as a failure', async () => {
        const body = JSON.stringify({ error: 'The models of this gateway could not be discovered from machine home-mac (probe-failed)', code: 'probe-failed' })
        discoverModelCatalogSource.mockRejectedValue(new ApiError(`HTTP 409 Conflict: ${body}`, 409, 'probe-failed', body))
        renderPage()
        const work = await screen.findByRole('region', { name: 'Work gateway' })

        fireEvent.click(within(work).getByRole('button', { name: 'Read the gateway model list' }))

        expect(await within(work).findByRole('alert')).toHaveTextContent('The models of this gateway could not be discovered from machine home-mac (probe-failed)')
        expect(within(work).queryByRole('status')).toBeNull()
    })

    it('still says a probe that failed for any other reason as a failure', async () => {
        const body = JSON.stringify({ error: 'The gateways could not be tried from machine home-mac (probe-failed)', code: 'probe-failed' })
        probeModelCatalogMachine.mockRejectedValue(new ApiError(`HTTP 409 Conflict: ${body}`, 409, 'probe-failed', body))
        renderPage()
        await screen.findByRole('heading', { name: 'Machines' })

        fireEvent.click(within(machineRow('Home Mac')).getByRole('button', { name: 'Test connection' }))

        const row = machineBlock('Home Mac')
        expect(await within(row).findByRole('alert')).toHaveTextContent('The gateways could not be tried from machine home-mac (probe-failed)')
        expect(within(row).queryByRole('status')).toBeNull()
    })

    it('turns the shared list off after asking, and the page is back to the start', async () => {
        renderPage()
        await screen.findByRole('region', { name: 'Home gateway' })

        fireEvent.click(screen.getByRole('button', { name: 'Turn off' }))
        const dialog = await screen.findByRole('dialog', { name: 'Turn off the shared model list?' })
        expect(deleteModelCatalog).not.toHaveBeenCalled()

        // The confirmation says it stays off.
        expect(dialog).toHaveTextContent('It stays off')
        // And what happens to a session that is on another machine's gateway right now: cut off, failing after that, switch back or reopen.
        expect(dialog).toHaveTextContent('interrupted')
        expect(dialog).toHaveTextContent('switched back to a model of its own machine or reopened')
        expect(dialog).not.toHaveTextContent('not touched')
        fireEvent.click(within(dialog).getByRole('button', { name: 'Turn off' }))
        await waitFor(() => expect(deleteModelCatalog).toHaveBeenCalledTimes(1))
        expect(await screen.findByText('The model list is turned off')).toBeInTheDocument()
        expect(screen.queryByText('Nothing has been read from your machines yet')).toBeNull()
        expect(screen.queryByRole('region', { name: 'Home gateway' })).toBeNull()
    })

    it('offers a way back when the list cannot be read', async () => {
        getModelCatalog.mockRejectedValueOnce(new Error('hub down'))
        renderPage()

        expect(await screen.findByRole('alert')).toHaveTextContent('Could not read the model list')
        fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

        expect(await screen.findByRole('region', { name: 'Home gateway' })).toBeInTheDocument()
    })
})

// Guards for the notes under a machine's row and under a gateway's card (independent review 5): what each is true
// against, and what must not take it away. The product was right; these stand where no committed test did.
describe('SettingsModelsPage (what the notes are true against)', () => {
    const CARD_NOTE = /has no runner connected yet/
    const MACHINE_NOTE = /runner is not connected yet/
    const readButton = (card: HTMLElement) => within(card).getByRole('button', { name: 'Read the gateway model list' })
    function notRegistered(what: string) {
        const body = JSON.stringify({ error: `${what} (handlers-not-registered)`, code: 'handlers-not-registered' })
        return new ApiError(`HTTP 409 Conflict: ${body}`, 409, 'handlers-not-registered', body)
    }
    /** The page reads the status again (as it does every 5 s) and is drawn with the answer. */
    const refetched = async (queryClient: QueryClient, updateCount: number) => {
        await act(async () => { await queryClient.invalidateQueries({ queryKey: queryKeys.modelCatalog }) })
        await waitFor(() => expect(queryClient.getQueryState(queryKeys.modelCatalog)?.dataUpdateCount).toBe(updateCount))
        await act(async () => {})
    }

    beforeEach(() => {
        vi.clearAllMocks()
        getModelCatalog.mockResolvedValue(status())
        getModelCatalogCalls.mockResolvedValue(WORK_CALLS)
        updateModelCatalogSource.mockResolvedValue(status())
        discoverModelCatalogSource.mockResolvedValue(status())
        probeModelCatalogMachine.mockResolvedValue(status())
    })
    afterEach(cleanup)

    it('is true against a machine that holds a gateway\'s dsh key too, not only the one that holds its Claude Code key', async () => {
        // The company gateway's Claude Code key is on the company machine; its dsh key is on the home machine as well.
        // The hub may have asked either; a later check of either means the gateway's list was read again.
        const homeMac = { ...HOME_MAC, holds: { claude: 'src_home001', dsh: ['src_home001', 'src_work001'] } }
        const catalog = { revision: 3, updatedAt: 1000, sources: [HOME, { ...WORK, dsh: {} }], models: MODELS }
        getModelCatalog.mockResolvedValue(status({ catalog, machines: [homeMac, WORK_MAC] }))
        discoverModelCatalogSource.mockRejectedValue(notRegistered('handlers-not-registered'))
        const { queryClient } = renderPage()
        const work = await screen.findByRole('region', { name: 'Work gateway' })
        fireEvent.click(readButton(work))
        expect(await within(work).findByRole('status')).toHaveTextContent(CARD_NOTE)

        // Only the home machine was tried since (its check of the home gateway moved); the company machine's did not.
        getModelCatalog.mockResolvedValue(status({
            catalog,
            machines: [{ ...homeMac, reachability: { ...homeMac.reachability, src_home001: { claude: ok, dsh: ok, checkedAt: 9000 } } }, WORK_MAC],
        }))
        await refetched(queryClient, 2)

        await waitFor(() => expect(within(work).queryByText(CARD_NOTE)).toBeNull())
    })

    it('keeps the word of a gateway list that could not be read under its card when the hub\'s status moves on: that attempt did fail', async () => {
        // The card clears its note by the status; the red words of a read that failed are not a note and stay.
        const body = JSON.stringify({ error: 'The models of this gateway could not be discovered from machine work-mac (probe-failed)', code: 'probe-failed' })
        discoverModelCatalogSource.mockRejectedValue(new ApiError(`HTTP 409 Conflict: ${body}`, 409, 'probe-failed', body))
        const { queryClient } = renderPage()
        const work = await screen.findByRole('region', { name: 'Work gateway' })
        fireEvent.click(readButton(work))
        expect(await within(work).findByRole('alert')).toHaveTextContent('(probe-failed)')

        getModelCatalog.mockResolvedValue(status({
            machines: [HOME_MAC, { ...WORK_MAC, reachability: { ...WORK_MAC.reachability, src_work001: { claude: ok, dsh: noKey, checkedAt: 9000 } } }],
        }))
        await refetched(queryClient, 2)

        expect(within(work).getByRole('alert')).toHaveTextContent('(probe-failed)')
        expect(within(work).queryByRole('status')).toBeNull()
    })

    it('keeps the note under a gateway card while the status cannot be read, and takes it away once it can and shows a later check of the holder', async () => {
        discoverModelCatalogSource.mockRejectedValue(notRegistered('The models of this gateway could not be discovered from machine work-mac'))
        const { queryClient } = renderPage()
        const work = await screen.findByRole('region', { name: 'Work gateway' })
        fireEvent.click(readButton(work))
        expect(await within(work).findByRole('status')).toHaveTextContent(CARD_NOTE)

        getModelCatalog.mockRejectedValueOnce(new Error('hub down'))
        await act(async () => { await queryClient.invalidateQueries({ queryKey: queryKeys.modelCatalog }) })
        await waitFor(() => expect(queryClient.getQueryState(queryKeys.modelCatalog)?.status).toBe('error'))
        await act(async () => {})
        // The page keeps the status it had, and the card its note.
        expect(within(work).getByText(CARD_NOTE)).toBeInTheDocument()

        getModelCatalog.mockResolvedValue(status({
            machines: [HOME_MAC, { ...WORK_MAC, reachability: { ...WORK_MAC.reachability, src_work001: { claude: ok, dsh: noKey, checkedAt: 9000 } } }],
        }))
        await act(async () => { await queryClient.invalidateQueries({ queryKey: queryKeys.modelCatalog }) })
        await waitFor(() => expect(queryClient.getQueryState(queryKeys.modelCatalog)?.status).toBe('success'))
        await waitFor(() => expect(within(work).queryByText(CARD_NOTE)).toBeNull())
    })

    it('does not take the note under one gateway card away by another card\'s key-holding machine being tried since: each goes by its own', async () => {
        // Two cards, two notes: one card's machine being tried says nothing of the other's.
        discoverModelCatalogSource.mockRejectedValue(notRegistered('handlers-not-registered'))
        const { queryClient } = renderPage()
        const home = await screen.findByRole('region', { name: 'Home gateway' })
        const work = screen.getByRole('region', { name: 'Work gateway' })
        fireEvent.click(readButton(home))
        expect(await within(home).findByRole('status')).toHaveTextContent(CARD_NOTE)
        await waitFor(() => expect(readButton(work)).toBeEnabled())
        fireEvent.click(readButton(work))
        expect(await within(work).findByRole('status')).toHaveTextContent(CARD_NOTE)

        // The company machine (which holds the company gateway's key) was tried since; the home machine was not.
        getModelCatalog.mockResolvedValue(status({
            machines: [HOME_MAC, { ...WORK_MAC, reachability: { ...WORK_MAC.reachability, src_work001: { claude: ok, dsh: noKey, checkedAt: 9000 } } }],
        }))
        await refetched(queryClient, 2)
        await waitFor(() => expect(within(work).queryByText(CARD_NOTE)).toBeNull())
        expect(within(home).getByText(CARD_NOTE)).toBeInTheDocument()

        // Then the home machine was too.
        getModelCatalog.mockResolvedValue(status({
            machines: [{ ...HOME_MAC, reachability: { src_home001: { claude: ok, dsh: ok, checkedAt: 9000 }, src_work001: { claude: unreachable, dsh: noKey, checkedAt: 9000 } } }, { ...WORK_MAC, reachability: { ...WORK_MAC.reachability, src_work001: { claude: ok, dsh: noKey, checkedAt: 9000 } } }],
        }))
        await refetched(queryClient, 3)
        await waitFor(() => expect(within(home).queryByText(CARD_NOTE)).toBeNull())
    })

    it('keeps the note under the second machine in the list while the first machine\'s gateways were tried since, and takes it away by its own', async () => {
        // The note is under the company machine (not the first row): the first machine's checks moving must not take it away.
        probeModelCatalogMachine.mockRejectedValue(notRegistered('The gateways could not be tried from machine work-mac'))
        const { queryClient } = renderPage()
        await screen.findByRole('heading', { name: 'Machines' })
        fireEvent.click(within(machineRow('Company Mac')).getByRole('button', { name: 'Test connection' }))
        expect(await within(machineBlock('Company Mac')).findByRole('status')).toHaveTextContent(MACHINE_NOTE)

        getModelCatalog.mockResolvedValue(status({
            machines: [{ ...HOME_MAC, reachability: { src_home001: { claude: ok, dsh: ok, checkedAt: 9000 }, src_work001: { claude: unreachable, dsh: noKey, checkedAt: 9000 } } }, WORK_MAC],
        }))
        await refetched(queryClient, 2)
        expect(within(machineBlock('Company Mac')).getByText(MACHINE_NOTE)).toBeInTheDocument()

        getModelCatalog.mockResolvedValue(status({
            machines: [{ ...HOME_MAC, reachability: { src_home001: { claude: ok, dsh: ok, checkedAt: 9000 }, src_work001: { claude: unreachable, dsh: noKey, checkedAt: 9000 } } }, { ...WORK_MAC, reachability: { ...WORK_MAC.reachability, src_work001: { claude: ok, dsh: noKey, checkedAt: 9000 } } }],
        }))
        await refetched(queryClient, 3)
        await waitFor(() => expect(within(machineBlock('Company Mac')).queryByText(MACHINE_NOTE)).toBeNull())
    })
})

describe('SettingsModelsPage with a three-agent pinned source', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        getModelCatalogCalls.mockResolvedValue(WORK_CALLS)
    })

    it('renders a claude+dsh+codex model on a pinned machine without crashing', async () => {
        const source: ModelCatalogSourceView = {
            id: 'src_engine01',
            name: 'Agent Runtime 引擎（主机 B）',
            baseUrl: 'http://127.0.0.1:18790',
            relayMachineId: 'home-mac',
            claude: { authEnvName: 'ANTHROPIC_AUTH_TOKEN', context1m: false },
            dsh: { protocol: 'anthropic-messages' },
            codex: { protocol: 'openai-responses' },
            discoveredAt: 1000,
        }
        const engineModel = model({
            id: 'm_gemini001',
            sourceId: 'src_engine01',
            model: 'gemini-4-neon',
            agents: ['claude', 'dsh', 'codex'],
        })
        getModelCatalog.mockResolvedValue(status({
            catalog: { revision: 3, updatedAt: 1000, sources: [source], models: [engineModel] },
            machines: [{
                ...HOME_MAC,
                reachability: {
                    src_engine01: {
                        claude: { state: 'skipped', reasonCode: 'pinned-machine' },
                        dsh: { state: 'skipped', reasonCode: 'pinned-machine' },
                        codex: { state: 'skipped', reasonCode: 'pinned-machine' },
                        checkedAt: 1000,
                    },
                },
            }],
        }))
        renderPage()
        expect(await screen.findByText('gemini-4-neon')).toBeInTheDocument()
        expect(screen.getAllByText('Agent Runtime 引擎（主机 B）').length).toBeGreaterThan(0)
    })
})
