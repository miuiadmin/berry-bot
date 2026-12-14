import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MACHINE_CAPABILITIES } from '@berry/protocol'
import {
    MODEL_CATALOG_READ_VERSION,
    dshModelValue,
    type CollectModelSetupV2Response,
    type CollectModelSetupV3Response,
    type ModelCatalog,
    type ProbeModelSourcesRequest,
    type ProbeModelSourcesResponse,
} from '@berry/protocol/modelCatalog'
import { __resetSettingsReadCacheForTests } from '../config/settings'
import { dshRouteAddress, keyHoldersOf, mergeCollectedSetup, readModelCatalog, type MachineReport, type OwnRouteReport } from '../config/modelCatalog'
import { RpcRegistry } from '../socket/rpcRegistry'
import { Store } from '../store'
import { ModelRelayService } from '../relay/modelRelay'
import type { Machine } from './machineCache'
import { accessTo, isActiveFor } from './modelCatalogPlans'
import { ModelCatalogService, type ModelCatalogServiceDeps } from './modelCatalogService'
import type { RpcGateway } from './rpcGateway'
import { SyncEngine } from './syncEngine'

/**
 * A machine whose dsh has routes of its own, written by another tool: the
 * shape of a real one, with every name replaced by an example. Five gateways
 * behind seven routes, four protocols; one route whose key could not be read,
 * one that points at the machine itself. Keys below are made up, and the
 * runner of this build never sends them: it says whether it read one.
 */

const HOME_URL = 'https://home.example.com'
const GW = 'https://gw-a.example.com'
const GW_B = 'https://gw-b.example.com'

const model = (id: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    id,
    name: `${id} (gateway)`,
    maxTokens: 128000,
    input: ['text', 'image'],
    contextWindow: 920000,
    reasoningEfforts: { off: null, low: 'low', medium: 'medium', high: 'high' },
    ...extra,
})

/** The machine's routes as its dsh has them on the machine. Sent nowhere: the runner's answer is reduced from them. */
const ROUTES: Record<string, Record<string, unknown>> = {
    gwA: { displayName: 'Gateway A, gpt models', apiKeyEnv: 'GW_A_DSH_KEY', api: 'openai-responses', baseURL: `${GW}/v1`, models: [model('gpt-6.1-sol'), model('gpt-6.2-astra')] },
    gwB: { displayName: 'Gateway B', apiKeyEnv: 'GW_B_API_KEY', api: 'anthropic-messages', baseURL: GW_B, models: [{ id: 'sonnet-x', name: 'Sonnet X' }] },
    'gwAGemini': { displayName: 'Gateway A, gemini protocol', apiKeyEnv: 'GW_A_DSH_KEY', api: 'google-generative-ai', baseURL: `${GW}/v1beta`, reasoning: 'high', models: [{ id: 'gemini-4-neon' }] },
    'gwAAnthropic': { displayName: 'Gateway A, anthropic protocol', apiKeyEnv: 'GW_A_DSH_KEY', api: 'anthropic-messages', baseURL: `${GW}/v1`, models: [{ id: 'claude-x' }] },
    'gwASecondKey': { displayName: 'Gateway A, second key', apiKeyEnv: 'GW_A_DSH_KEY_SECOND', api: 'openai-responses', baseURL: `${GW}/v1`, models: [{ id: 'gpt-6.3-sol' }] },
    'vendor-c': { displayName: 'Vendor C', apiKeyEnv: 'VENDOR_C_DSH_KEY', api: 'openai-completions', baseURL: 'https://api.vendor-c.example.net/v1', models: [{ id: 'vendor-m-1', compat: { thinkingFormat: 'qwen' } }] },
    'local-proxy': { displayName: 'A proxy on this machine', apiKeyEnv: 'LOCAL_PROXY_API_KEY', api: 'anthropic-messages', baseURL: 'http://127.0.0.1:18789', models: [{ id: 'local-m-1' }] },
}
/** Whether the runner of the machine could read each route's key, and whether the route names the machine itself. */
const READ: Record<string, { hasKey: boolean; machineLocal: boolean }> = {
    gwA: { hasKey: true, machineLocal: false },
    gwB: { hasKey: true, machineLocal: false },
    'gwAGemini': { hasKey: true, machineLocal: false },
    'gwAAnthropic': { hasKey: true, machineLocal: false },
    'gwASecondKey': { hasKey: true, machineLocal: false },
    'vendor-c': { hasKey: false, machineLocal: false },
    'local-proxy': { hasKey: true, machineLocal: true },
}

/** The models one of the fixture routes lists. */
const routeModels = (routeId: string): Record<string, unknown>[] => ROUTES[routeId]!.models as Record<string, unknown>[]

/** What a runner of this build says of the same routes: no key value, not the name of the variable one lives in. */
function routesOfRunner(): OwnRouteReport[] {
    return Object.entries(ROUTES).map(([routeId, raw]) => {
        const { displayName, api, baseURL, apiKeyEnv: _keyVariable, models, ...rest } = raw
        return {
            routeId,
            displayName: displayName as string,
            api: api as string,
            baseUrl: baseURL as string,
            ...(Object.keys(rest).length > 0 ? { provider: rest } : {}),
            models: structuredClone(models) as Record<string, unknown>[],
            hasKey: READ[routeId]!.hasKey,
            machineLocal: READ[routeId]!.machineLocal,
        }
    })
}

function routesReport(): CollectModelSetupV2Response {
    return {
        dsh: {
            status: 'routes',
            baseUrl: null,
            hasKey: false,
            defaultModelId: 'deepseek-v4-flash',
            models: [{ id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' }],
            routes: routesOfRunner(),
        },
    }
}

const DS_URL = 'https://api.deepseek.example.com/anthropic'

/** The same machine, telling also what its fixed route is (DeepSeek, with a key the runner read): what the hub points at a session's proxy. */
function routesReportWithFixed(): CollectModelSetupV2Response {
    return {
        dsh: {
            ...routesReport().dsh!,
            baseUrl: DS_URL,
            hasKey: true,
            ownLlmConfig: { maxTokens: 128000, models: [{ id: 'deepseek-v4-flash' }] },
        },
    }
}

/** What a runner that can write the catalog's routes beside the machine's own says of the same routes: each one whole, the name of its key's variable included — never a key. */
function routesReportWhole(): CollectModelSetupV3Response {
    return {
        dsh: {
            ...routesReportWithFixed().dsh!,
            routes: Object.entries(ROUTES).map(([routeId, config]) => ({ routeId, displayName: config.displayName as string, config: structuredClone(config), hasKey: READ[routeId]!.hasKey, machineLocal: READ[routeId]!.machineLocal })),
        },
    }
}

/** Another machine whose one dsh route leads to a gateway spoken to with another protocol: on the machine with routes, a route of the catalog beside its own. */
const GX_URL = 'https://gw-x.example.com/v1'
function gxReport(): CollectModelSetupV2Response {
    return {
        dsh: {
            status: 'routes', baseUrl: null, hasKey: false, defaultModelId: 'gpt-x', models: [{ id: 'gpt-x', name: 'GPT X' }],
            routes: [{ routeId: 'gx', displayName: 'GX', api: 'openai-responses', baseUrl: GX_URL, models: [{ id: 'gpt-x', name: 'GPT X' }], hasKey: true, machineLocal: false }],
        },
    }
}

function homeReport(): CollectModelSetupV2Response {
    return {
        claude: { status: 'managed', baseUrl: HOME_URL, authEnvName: 'ANTHROPIC_AUTH_TOKEN', hasKey: true, seats: { ANTHROPIC_MODEL: 'glm-5.4[1m]' } },
        dsh: { status: 'managed', baseUrl: HOME_URL, hasKey: true, defaultModelId: 'glm-5.3', models: [{ id: 'glm-5.3', name: 'GLM 5.3' }], ownLlmConfig: { baseURL: HOME_URL } },
    }
}

type OwnRoute = NonNullable<NonNullable<ModelCatalog['machines'][string]['dsh']>['ownRoutes']>[number]

const ownRoutesOf = (catalog: ModelCatalog, machineId = 'm-work'): OwnRoute[] => catalog.machines[machineId]?.dsh?.ownRoutes ?? []
const ownRoute = (catalog: ModelCatalog, routeId: string, machineId = 'm-work'): OwnRoute | undefined => ownRoutesOf(catalog, machineId).find((route) => route.routeId === routeId)
const sourceOfRoute = (catalog: ModelCatalog, routeId: string, machineId = 'm-work') => catalog.sources.find((source) => source.id === ownRoute(catalog, routeId, machineId)?.sourceId)
const byName = (catalog: ModelCatalog, name: string) => catalog.sources.find((source) => source.name === name)!
const rowsOf = (catalog: ModelCatalog, sourceId: string | undefined) => catalog.models.filter((row) => row.sourceId === sourceId)

const OLD_RUNNER = [MACHINE_CAPABILITIES.ModelCatalog]
const CURRENT = [MACHINE_CAPABILITIES.ModelCatalog, MACHINE_CAPABILITIES.ModelRelay]
/** A runner that tells each of its machine's own dsh routes whole, and writes them back beside the catalog's in a session it starts. */
const BESIDE = [...CURRENT, MACHINE_CAPABILITIES.ModelCatalogBesideOwnRoutes]

function machine(id: string, capabilities: readonly string[] = CURRENT, active = true): Machine {
    return { id, namespace: 'default', active, metadata: { host: `${id}.local`, displayName: id, capabilities: [...capabilities] } } as unknown as Machine
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** The tests below write the hub's settings file several times; on a loaded machine each write takes seconds. */
const SLOW = 60_000

async function until(condition: () => boolean | Promise<boolean>, label: string): Promise<void> {
    const started = Date.now()
    while (!(await condition())) {
        if (Date.now() - started > 30_000) throw new Error(`timed out waiting for ${label}`)
        await delay(5)
    }
}

const dirs: string[] = []

describe('reading a machine with dsh routes of its own', () => {
    afterEach(() => {
        __resetSettingsReadCacheForTests()
        while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
    })

    it('keeps each route as the machine\'s own, by name and models, and files as a gateway every route whose key the runner read and that names an address with a known protocol', () => {
        const catalog = mergeCollectedSetup(null, 'm-work', 'Work', routesReport(), 100)
        const dsh = catalog.machines['m-work']!.dsh!
        expect(dsh.status).toBe('routes')
        expect(dsh.ownModels).toEqual([{ id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' }])
        expect(dsh.defaultModelId).toBe('deepseek-v4-flash')
        // The fixed route is an account login here: no gateway stands behind it, and nothing of it is rewritten.
        expect(dsh.ownSourceId).toBeUndefined()
        expect(dsh.ownLlmConfig).toBeUndefined()
        expect(catalog.machines['m-work']?.readWith).toBe(MODEL_CATALOG_READ_VERSION)

        // Of every route the record keeps a name and a list of models, never a configuration. Every route the
        // machine has is its own group: two routes on one address differ by key, which is a different upstream.
        expect(ownRoutesOf(catalog).map((route) => [route.routeId, route.displayName, route.sourceId !== undefined])).toEqual([
            ['gwA', 'Gateway A, gpt models', true],
            ['gwB', 'Gateway B', true],
            ['gwAGemini', 'Gateway A, gemini protocol', true],
            ['gwAAnthropic', 'Gateway A, anthropic protocol', true],
            ['gwASecondKey', 'Gateway A, second key', true],
            ['vendor-c', 'Vendor C', false],
            ['local-proxy', 'A proxy on this machine', true],
        ])
        expect(ownRoute(catalog, 'gwA')?.models).toEqual([{ id: 'gpt-6.1-sol', name: 'gpt-6.1-sol (gateway)' }, { id: 'gpt-6.2-astra', name: 'gpt-6.2-astra (gateway)' }])
        expect(ownRoute(catalog, 'gwB')?.models).toEqual([{ id: 'sonnet-x', name: 'Sonnet X' }])
        for (const route of ownRoutesOf(catalog)) expect(Object.keys(route).every((key) => ['routeId', 'displayName', 'sourceId', 'models'].includes(key))).toBe(true)

        // Six gateways: two routes on one address are two gateways when the owner gave them different keys
        // (`gwASecondKey`, `gwAAnthropic`), while the protocols of one route are not another gateway.
        expect(catalog.sources).toHaveLength(6)
        const gpt = byName(catalog, 'Gateway A, gpt models')
        expect(gpt).toMatchObject({ baseUrl: `${GW}/v1`, discoveredAt: null, dsh: { protocol: 'openai-responses' } })
        // The first route on that address filed it; the other routes there are groups of their own.
        expect(sourceOfRoute(catalog, 'gwA')?.id).toBe(gpt.id)
        expect(gpt.dsh?.routeName).toBe('Gateway A, gpt models')
        // The second-key route on that address is its own gateway, with its own models.
        expect(sourceOfRoute(catalog, 'gwASecondKey')?.id).not.toBe(gpt.id)
        expect(rowsOf(catalog, sourceOfRoute(catalog, 'gwASecondKey')?.id).map((row) => row.model)).toEqual(['gpt-6.3-sol'])
        // Its name is the machine's own for it.
        expect(byName(catalog, 'Gateway A, second key')).toMatchObject({ dsh: { routeName: 'Gateway A, second key' } })
        // What the route said besides its address, key and models travels with the gateway; the default protocol is not written.
        expect(byName(catalog, 'Gateway A, gemini protocol')).toMatchObject({ baseUrl: `${GW}/v1beta`, dsh: { protocol: 'google-generative-ai', provider: { reasoning: 'high' } } })
        // The anthropic route on that address is its own gateway too (its own key), named as the machine names it.
        expect(byName(catalog, 'Gateway A, anthropic protocol')).toMatchObject({ baseUrl: `${GW}/v1` })
        expect(gpt).toMatchObject({ baseUrl: `${GW}/v1` })
        expect(byName(catalog, 'Gateway B')).toMatchObject({ baseUrl: GW_B, dsh: {} })
        // A route that names the machine itself is a gateway too: it is this machine's runner that would make the call for others.
        expect(byName(catalog, 'A proxy on this machine')).toMatchObject({ baseUrl: 'http://127.0.0.1:18789', dsh: {} })
        expect(new Set(['gwA', 'gwAGemini', 'gwAAnthropic', 'gwASecondKey', 'gwB', 'local-proxy'].map((routeId) => sourceOfRoute(catalog, routeId)!.id)).size).toBe(6)
        // None of these gateways has a key for Claude Code: there is none to give it.
        expect(catalog.sources.every((source) => source.claude === undefined)).toBe(true)

        // Each gateway's models, with the complete definition each route gave them.
        expect(rowsOf(catalog, gpt.id).map((row) => row.model)).toEqual(['gpt-6.1-sol', 'gpt-6.2-astra'])
        expect(rowsOf(catalog, gpt.id).every((row) => row.agents.length === 1 && row.agents[0] === 'dsh' && row.shownInPicker && row.origin === 'machine')).toBe(true)
        expect(rowsOf(catalog, gpt.id)[0]?.dshModel).toEqual(routeModels('gwA')[0])
        expect(rowsOf(catalog, sourceOfRoute(catalog, 'gwAAnthropic')?.id).map((row) => row.model)).toEqual(['claude-x'])
        expect(catalog.models.find((row) => row.model === 'sonnet-x')?.dshModel).toEqual({ id: 'sonnet-x', name: 'Sonnet X' })
        expect(rowsOf(catalog, sourceOfRoute(catalog, 'local-proxy')?.id).map((row) => row.model)).toEqual(['local-m-1'])
        // The fixed route's model is the machine's own, not one of a catalog gateway; a route whose key could not be read files none.
        expect(catalog.models.some((row) => row.model === 'deepseek-v4-flash')).toBe(false)
        expect(catalog.models.some((row) => row.model === 'vendor-m-1')).toBe(false)
        expect(catalog.models).toHaveLength(7)
        // (Seven: the four above plus sonnet-x, gemini-4-neon and local-m-1.)

        // The machine is the one that holds the key of each of these gateways; no key value, key variable name or route row is anywhere.
        for (const routeId of ['gwA', 'gwAGemini', 'gwB', 'local-proxy']) expect(keyHoldersOf(catalog, sourceOfRoute(catalog, routeId)!.id, 'dsh')).toEqual(['m-work'])
        const text = JSON.stringify(catalog)
        for (const gone of ['key-a', 'key-b', 'key-local', '_KEY', 'apiKeyEnv', 'baseURL', '"api"']) expect(text).not.toContain(gone)
        expect(text).not.toMatch(/"apiKey"/)
    })

    it('reads the machine again without moving the list when nothing changed, and follows what another tool changed', () => {
        const first = mergeCollectedSetup(null, 'm-work', 'Work', routesReport(), 100)
        const again = mergeCollectedSetup(first, 'm-work', 'Work', routesReport(), 200)
        expect(again.sources).toEqual(first.sources)
        expect(again.models).toEqual(first.models)
        expect(ownRoutesOf(again)).toEqual(ownRoutesOf(first))

        // One route lost its key, one lost the setting it carried besides, one was renamed on the machine, and one was removed.
        const routes = routesOfRunner()
        routes.find((route) => route.routeId === 'gwB')!.hasKey = false
        delete routes.find((route) => route.routeId === 'gwAGemini')!.provider!.reasoning
        routes.find((route) => route.routeId === 'gwAAnthropic')!.displayName = 'Renamed on the machine'
        const third = mergeCollectedSetup(again, 'm-work', 'Work', { dsh: { ...routesReport().dsh!, routes: routes.filter((route) => route.routeId !== 'local-proxy') } }, 300)
        // Every route the machine has is its own group, and each still resolves to its own gateway.
        expect(ownRoutesOf(third).map((route) => [route.routeId, route.sourceId !== undefined])).toEqual([
            ['gwA', true], ['gwB', false], ['gwAGemini', true], ['gwAAnthropic', true], ['gwASecondKey', true], ['vendor-c', false],
        ])
        // The machine's name for a route is what it says today: that is the group's name.
        expect(sourceOfRoute(third, 'gwAAnthropic')?.dsh?.routeName).toBe('Renamed on the machine')
        expect(sourceOfRoute(third, 'gwAAnthropic')?.id).not.toBe(byName(third, 'Gateway A, gpt models').id)
        expect(sourceOfRoute(third, 'gwAGemini')?.dsh).toMatchObject({ protocol: 'google-generative-ai' })
        // The gateway of a route that lost its key, and of one that is gone, go with their models: the list is what
        // the machine holds a key for now, not what it held before. What it still has is as it was, under the same ids.
        const kept = new Set([byName(third, 'Gateway A, gpt models'), byName(third, 'Gateway A, gemini protocol'), byName(third, 'Gateway A, anthropic protocol'), byName(third, 'Gateway A, second key')].map((source) => source.id))
        expect(kept.size).toBe(4)
        expect(third.sources.map((source) => source.id).sort()).toEqual([...kept].sort())
        const shape = (row: ModelCatalog['models'][number]) => [row.id, row.model, row.agents, row.origin]
        expect(third.models.map(shape)).toEqual(first.models.filter((row) => kept.has(row.sourceId)).map(shape))
        expect(third.models.map((row) => row.model).sort()).toEqual(['claude-x', 'gemini-4-neon', 'gpt-6.1-sol', 'gpt-6.2-astra', 'gpt-6.3-sol'])
        expect(keyHoldersOf(third, sourceOfRoute(third, 'gwA')!.id, 'dsh')).toEqual(['m-work'])
        // And read once more as it is now, nothing moves.
        const fourth = mergeCollectedSetup(third, 'm-work', 'Work', { dsh: { ...routesReport().dsh!, routes: routes.filter((route) => route.routeId !== 'local-proxy') } }, 400)
        expect(fourth.sources).toEqual(third.sources)
        expect(fourth.models).toEqual(third.models)
    })

    it('keeps the gateways an earlier version filed apart for the same route, and gives every route its own group', () => {
        const earlier: ModelCatalog = {
            revision: 1, updatedAt: 0, models: [],
            sources: [
                { id: 'src_11111111', name: 'Gateway A, gpt models', baseUrl: `${GW}/v1`, discoveredAt: null, dsh: { protocol: 'openai-responses', routeName: 'Gateway A, gpt models' }, dshRoute: 'gwA' },
                { id: 'src_22222222', name: 'Gateway A, second key', baseUrl: `${GW}/v1`, discoveredAt: null, dsh: { protocol: 'openai-responses', routeName: 'Gateway A, second key' }, dshRoute: 'gwASecondKey' },
            ],
            machines: {
                'm-work': {
                    name: 'Work', collectedAt: 1,
                    dsh: { status: 'routes', defaultModelId: null, ownRoutes: [
                        { routeId: 'gwA', displayName: 'Gateway A, gpt models', sourceId: 'src_11111111', models: [] },
                        { routeId: 'gwASecondKey', displayName: 'Gateway A, second key', sourceId: 'src_22222222', models: [] },
                    ] },
                },
            },
        }
        const catalog = mergeCollectedSetup(earlier, 'm-work', 'Work', routesReport(), 2)
        // Two routes on one address are two gateways — the owner gave them different keys — and each keeps the id it had.
        expect(sourceOfRoute(catalog, 'gwA')?.id).toBe('src_11111111')
        expect(sourceOfRoute(catalog, 'gwASecondKey')?.id).toBe('src_22222222')
        expect(rowsOf(catalog, 'src_11111111').map((row) => row.model).sort()).toEqual(['gpt-6.1-sol', 'gpt-6.2-astra'])
        expect(rowsOf(catalog, 'src_22222222').map((row) => row.model)).toEqual(['gpt-6.3-sol'])
        // The anthropic route is a third group, filed fresh.
        expect(sourceOfRoute(catalog, 'gwAAnthropic')?.id).not.toBe('src_11111111')
        expect(rowsOf(catalog, sourceOfRoute(catalog, 'gwAAnthropic')!.id).map((row) => row.model)).toEqual(['claude-x'])
    })

    it('files two routes on one address as two gateways, each under the name the machine gives it', () => {
        // The case that made the owner ask: one gateway front, two routes with different keys — two upstreams behind it.
        const catalog = mergeCollectedSetup(null, 'm-work', 'Work', routesReport(), 100)
        const first = sourceOfRoute(catalog, 'gwA')!
        const second = sourceOfRoute(catalog, 'gwASecondKey')!
        const anthropic = sourceOfRoute(catalog, 'gwAAnthropic')!
        expect(new Set([first.id, second.id, anthropic.id]).size).toBe(3)
        expect([first.baseUrl, second.baseUrl, anthropic.baseUrl]).toEqual([`${GW}/v1`, `${GW}/v1`, `${GW}/v1`])
        // Each group carries the name the machine's route shows, and only the models that route defines.
        expect([first.dsh?.routeName, second.dsh?.routeName, anthropic.dsh?.routeName]).toEqual([
            'Gateway A, gpt models',
            'Gateway A, second key',
            'Gateway A, anthropic protocol',
        ])
        expect(rowsOf(catalog, first.id).map((row) => row.model)).toEqual(['gpt-6.1-sol', 'gpt-6.2-astra'])
        expect(rowsOf(catalog, second.id).map((row) => row.model)).toEqual(['gpt-6.3-sol'])
        expect(rowsOf(catalog, anthropic.id).map((row) => row.model)).toEqual(['claude-x'])
        // The picker names the group the machine named, not the hub's own word for it.
        expect(first.name).toBe('Gateway A, gpt models')
        expect(second.name).toBe('Gateway A, second key')
    })

    it('leaves alone a machine whose routes carry a credential, or that are too large, or that the runner said too little about', () => {
        const withCredential = routesOfRunner()
        withCredential[0]!.provider = { ...withCredential[0]!.provider, apiKey: 'sk-written-into-the-route' }
        const report: MachineReport = { dsh: { ...routesReport().dsh!, routes: withCredential } }
        const catalog = mergeCollectedSetup(null, 'm-work', 'Work', report, 100)
        expect(catalog.sources).toHaveLength(0)
        expect(catalog.models).toHaveLength(0)
        expect(catalog.machines['m-work']!.dsh).toMatchObject({ status: 'legacy', defaultModelId: 'deepseek-v4-flash' })
        // The note says where (the path inside the route; the list's index is not part of it), without the value.
        expect(catalog.machines['m-work']?.dsh?.note).toBe('DSH routes of this machine carry a credential written into them (provider.apiKey); leaving DSH unmanaged')
        expect(catalog.machines['m-work']?.dsh?.ownRoutes).toBeUndefined()
        expect(catalog.machines['m-work']?.dsh?.ownModels).toBeUndefined()
        expect(JSON.stringify(catalog)).not.toContain('sk-written-into-the-route')

        // A credential inside a model definition counts the same.
        const inModel = routesOfRunner()
        inModel[1]!.models[0] = { ...inModel[1]!.models[0] as Record<string, unknown>, headers: { Authorization: 'Bearer written-into-a-model' } }
        expect(mergeCollectedSetup(null, 'm-work', 'Work', { dsh: { ...routesReport().dsh!, routes: inModel } }, 100).machines['m-work']?.dsh?.note).toContain('(models.headers.Authorization)')

        // The machine's dsh is left whole to the tool that manages it, and its gateways stay for the others: its keys
        // did not go anywhere, so what it was last read with stays what it holds.
        const before = mergeCollectedSetup(null, 'm-work', 'Work', routesReport(), 100)
        const after = mergeCollectedSetup(before, 'm-work', 'Work', report, 200)
        expect(after.machines['m-work']?.dsh).toMatchObject({ status: 'legacy' })
        expect(after.machines['m-work']?.dsh?.ownRoutes).toEqual(before.machines['m-work']?.dsh?.ownRoutes)
        expect(after.machines['m-work']?.dsh?.ownModels).toBeUndefined()
        expect(after.sources).toEqual(before.sources)
        expect(after.models).toEqual(before.models)

        // Too large to carry, and nothing said at all.
        const tooLarge = routesOfRunner()
        tooLarge[0]!.provider = { blob: 'x'.repeat(512 * 1024 + 1) }
        expect(mergeCollectedSetup(null, 'm-work', 'Work', { dsh: { ...routesReport().dsh!, routes: tooLarge } }, 100).machines['m-work']?.dsh?.note).toBe('DSH routes of this machine are too large to carry; leaving DSH unmanaged')
        const silent = mergeCollectedSetup(null, 'm-work', 'Work', { dsh: { status: 'routes', baseUrl: null, hasKey: false, defaultModelId: null, models: [] } }, 100)
        expect(silent.machines['m-work']?.dsh).toMatchObject({ status: 'legacy' })
        expect(silent.machines['m-work']?.dsh?.note).toBe('DSH routes of this machine cannot be repeated (the runner said nothing about them); leaving DSH unmanaged')
    })

    it('keeps as the machine\'s own a route whose protocol the catalog does not know, or whose address is not one', () => {
        const routes = routesOfRunner()
        routes.find((route) => route.routeId === 'gwA')!.api = 'grpc'
        routes.find((route) => route.routeId === 'gwB')!.baseUrl = 'https://user:pw@gw-b.example.com'
        delete routes.find((route) => route.routeId === 'gwAGemini')!.baseUrl
        const catalog = mergeCollectedSetup(null, 'm-work', 'Work', { dsh: { ...routesReport().dsh!, routes } }, 100)
        for (const routeId of ['gwA', 'gwB', 'gwAGemini']) expect(sourceOfRoute(catalog, routeId)).toBeUndefined()
        expect(ownRoutesOf(catalog)).toHaveLength(7)
        // The routes left on that address each file their own gateway, under the name the machine gave them.
        expect(catalog.sources.map((source) => [source.name, source.dsh?.protocol ?? 'anthropic-messages']).sort()).toEqual([
            ['A proxy on this machine', 'anthropic-messages'],
            ['Gateway A, anthropic protocol', 'anthropic-messages'],
            ['Gateway A, second key', 'openai-responses'],
        ].sort())
        for (const routeId of ['gwAAnthropic', 'gwASecondKey']) expect(sourceOfRoute(catalog, routeId)).toBeDefined()
    })

    it('keeps the gateway behind the fixed route of a machine that has routes and reaches one with a key', () => {
        const report = routesReport()
        report.dsh!.baseUrl = 'https://api.deepseek.com/anthropic'
        report.dsh!.hasKey = true
        const catalog = mergeCollectedSetup(null, 'm-work', 'Work', report, 100)
        const dsh = catalog.machines['m-work']!.dsh!
        expect(dsh.status).toBe('routes')
        const fixed = catalog.sources.find((source) => source.baseUrl === 'https://api.deepseek.com/anthropic')!
        expect(dsh.ownSourceId).toBe(fixed.id)
        expect(catalog.models.find((row) => row.model === 'deepseek-v4-flash')).toMatchObject({ sourceId: fixed.id, shownInPicker: true })
        expect(keyHoldersOf(catalog, fixed.id, 'dsh')).toEqual(['m-work'])
        // The fixed route is not rewritten on such a machine: nothing of it is repeated.
        expect(dsh.ownLlmConfig).toBeUndefined()
    })

    it('does not split a gateway Claude Code already uses, and keeps a fixed route on the same address with another protocol apart', () => {
        const withClaude = mergeCollectedSetup(null, 'm-home', 'Home', { claude: { status: 'managed', baseUrl: `${GW}/v1`, authEnvName: 'ANTHROPIC_AUTH_TOKEN', hasKey: true, seats: { ANTHROPIC_MODEL: 'gpt-6.1-sol' } } }, 100)
        expect(withClaude.sources).toHaveLength(1)
        const catalog = mergeCollectedSetup(withClaude, 'm-work', 'Work', routesReport(), 200)
        // The address Claude Code uses is one gateway, with a dsh side for the protocol its route speaks.
        const gpt = catalog.sources[0]!
        expect(gpt).toMatchObject({ baseUrl: `${GW}/v1`, claude: { authEnvName: 'ANTHROPIC_AUTH_TOKEN' } })
        // Claude Code's gateway stays its own; the dsh routes on that address are groups of their own.
        expect(sourceOfRoute(catalog, 'gwA')?.id).not.toBe(gpt.id)
        // The second-key route on that address is its own gateway, with its own models.
        expect(sourceOfRoute(catalog, 'gwASecondKey')?.id).not.toBe(gpt.id)
        expect(rowsOf(catalog, sourceOfRoute(catalog, 'gwASecondKey')?.id).map((row) => row.model)).toEqual(['gpt-6.3-sol'])
        // Its name is the machine's own for it.
        expect(byName(catalog, 'Gateway A, second key')).toMatchObject({ dsh: { routeName: 'Gateway A, second key' } })
        // Seven: Claude Code's gateway, one per dsh route on that address (each with its own key), and the rest.
        expect(catalog.sources).toHaveLength(7)
        expect(keyHoldersOf(catalog, gpt.id, 'claude')).toEqual(['m-home'])
        // The dsh side of that address belongs to the route that filed it, which is its own group.
        expect(keyHoldersOf(catalog, gpt.id, 'dsh')).toEqual([])
        expect(keyHoldersOf(catalog, sourceOfRoute(catalog, 'gwA')!.id, 'dsh')).toEqual(['m-work'])

        // A machine whose fixed route reaches the same address with the anthropic protocol: the gateway of the anthropic route there.
        const managed = mergeCollectedSetup(catalog, 'm-third', 'Third', { dsh: { status: 'managed', baseUrl: `${GW}/v1`, hasKey: true, defaultModelId: 'claude-x', models: [{ id: 'claude-x' }], ownLlmConfig: {} } }, 300)
        // A machine whose fixed route speaks anthropic to that address gets a group of its own as well.
        expect(managed.machines['m-third']?.dsh?.ownSourceId).toBeDefined()
        expect(managed.machines['m-third']?.dsh?.ownSourceId).not.toBe(sourceOfRoute(managed, 'gwA')?.id)
        expect(managed.sources).toHaveLength(7)
        // Claude Code's gateway carries the third machine's dsh side too (its fixed route speaks to that address);
        // what it never gets is a second listing per route.
        expect(keyHoldersOf(managed, gpt.id, 'dsh')).toEqual(['m-third'])
        // Every group on that address is listed once, and Claude Code's is told apart from them by its claude side.
        const onAddress = managed.sources.filter((source) => source.baseUrl === `${GW}/v1`)
        expect(onAddress.filter((source) => source.claude).map((source) => source.id)).toEqual([gpt.id])
        expect(onAddress.filter((source) => !source.claude).map((source) => source.dsh?.protocol ?? 'anthropic-messages').sort()).toEqual([
            'anthropic-messages',
            'openai-responses',
            'openai-responses',
        ])
    })

    it('keeps names apart and leaves out what the list could not hold', () => {
        const routes = routesOfRunner()
        routes.find((route) => route.routeId === 'gwB')!.displayName = 'Gateway A, gpt models'
        const copy = routes.find((route) => route.routeId === 'gwAGemini')!
        copy.models = [{ id: 'x'.repeat(300) }, { name: 'no id' }, { id: '   ' }, { id: ' ok ', name: '  ' }]
        ;(copy.models as unknown[]).push('a string')
        // A route with no name of its own goes by its id; one whose id cannot be held is not kept.
        routes.push({ ...routesOfRunner()[0]!, routeId: 'r'.repeat(129) })
        routes.push({ routeId: 'noname', displayName: '   ', api: 'anthropic-messages', baseUrl: 'https://noname.example.com', models: [], hasKey: false, machineLocal: false })
        const catalog = mergeCollectedSetup(null, 'm-work', 'Work', { dsh: { ...routesReport().dsh!, routes } }, 100)
        const names = catalog.sources.map((source) => source.name).sort()
        expect(names).toContain('Gateway A, gpt models')
        expect(names).toContain('Gateway A, gpt models (2)')
        expect(ownRoute(catalog, 'gwAGemini')?.models).toEqual([{ id: 'ok' }])
        expect(rowsOf(catalog, ownRoute(catalog, 'gwAGemini')?.sourceId).map((row) => [row.model, row.dshModel])).toEqual([['ok', { id: ' ok ', name: '  ' }]])
        expect(ownRoute(catalog, 'noname')).toEqual({ routeId: 'noname', displayName: 'noname', models: [] })
        expect(ownRoute(catalog, 'r'.repeat(129))).toBeUndefined()
        // Eight: every route the machine has is listed, each as its own group.
        expect(ownRoutesOf(catalog)).toHaveLength(8)
        expect(catalog.sources.some((source) => source.baseUrl === 'https://noname.example.com')).toBe(false)
    })
})

// ---------------------------------------------------------------------------
// The service: a machine with routes as a key holder, reading again, older runners
// ---------------------------------------------------------------------------

const F1 = 'ab'.repeat(32)
const F2 = 'cd'.repeat(32)
const F3 = 'ef'.repeat(32)

interface Harness {
    dir: string
    service: ModelCatalogService
    machines: Map<string, Machine>
    collectCalls: string[]
    collectRequests: unknown[]
    probeCalls: Array<{ machineId: string; request: ProbeModelSourcesRequest }>
    reports: Record<string, CollectModelSetupV2Response | CollectModelSetupV3Response | Error>
    relay: { catalogs: Array<ModelCatalog | null>; tokens: Array<{ sessionId: string; machine: string; gateways: Array<{ sourceId: string; agent: string }> }> }
    clock: { now: number }
    changed: number[]
    /** What the hub knows of a session: whether it is running, and what its process said it can do. */
    sessions: Record<string, { active?: boolean; metadata?: { modelSourceId?: string; capabilities?: Record<string, boolean> } | null }>
}

function setup(machines: Array<[string, Machine]>): Harness {
    const dir = mkdtempSync(join(tmpdir(), 'berry-model-catalog-routes-'))
    dirs.push(dir)
    const harness: Harness = {
        dir,
        service: null as unknown as ModelCatalogService,
        machines: new Map(machines),
        collectCalls: [],
        collectRequests: [],
        probeCalls: [],
        reports: {},
        relay: { catalogs: [], tokens: [] },
        clock: { now: 1_000 },
        changed: [],
        sessions: {},
    }
    const deps: ModelCatalogServiceDeps = {
        dataDir: () => harness.dir,
        collect: async (machineId, request) => {
            harness.collectCalls.push(machineId)
            harness.collectRequests.push(request)
            const report = harness.reports[machineId] ?? routesReport()
            if (report instanceof Error) throw report
            return structuredClone(report)
        },
        probe: async (machineId, request) => {
            harness.probeCalls.push({ machineId, request })
            const response: ProbeModelSourcesResponse = {
                results: request.sources.map((source) => ({ id: source.id, claude: { state: 'reachable', reasonCode: 'ok' }, dsh: { state: 'reachable', reasonCode: 'ok' } })),
            }
            return response
        },
        listMachines: () => [...harness.machines.values()],
        getMachine: (machineId) => harness.machines.get(machineId),
        getSession: (sessionId) => harness.sessions[sessionId],
        onCatalogChanged: () => { harness.changed.push(1) },
        now: () => harness.clock.now,
        relay: {
            setCatalog: (catalog: ModelCatalog | null) => { harness.relay.catalogs.push(catalog) },
            tokenFor: (input: { sessionId: string; machine: string; gateways: Array<{ sourceId: string; agent: string }> }) => { harness.relay.tokens.push(input); return `token-${harness.relay.tokens.length}-of-${input.sessionId}` },
            revokeAll: () => 0,
            recentCalls: () => [],
        } as unknown as ModelCatalogServiceDeps['relay'],
    }
    harness.service = new ModelCatalogService(deps)
    return harness
}

const stored = async (h: Harness) => (await readModelCatalog(h.dir))!

describe('the catalog service with a machine that has dsh routes of its own', () => {
    beforeEach(() => { __resetSettingsReadCacheForTests() })
    afterEach(() => {
        __resetSettingsReadCacheForTests()
        while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
    })

    it('takes the fingerprint a heartbeat carries as how the machine stood when read, and reads it again when that changes, at most once a minute', async () => {
        const h = setup([['m-work', machine('m-work')]])
        h.service.handleMachineAlive('m-work', true, F1)
        await h.service.collectMachine('m-work')
        expect((await stored(h)).machines['m-work']?.setupFingerprint).toBe(F1)
        const revision = (await stored(h)).revision
        expect(h.changed).toHaveLength(1)

        // The same as before: nothing happens. Nor for something that is not a fingerprint.
        h.service.handleMachineAlive('m-work', true, F1)
        h.service.handleMachineAlive('m-work', true, 'not-a-fingerprint')
        await delay(20)
        expect(h.collectCalls).toHaveLength(1)

        // The files changed (another tool rewrote them): the machine is read again.
        h.service.handleMachineAlive('m-work', true, F2)
        await until(() => h.collectCalls.length === 2, 'the second read')
        await until(async () => (await stored(h)).machines['m-work']?.setupFingerprint === F2, 'the new fingerprint stored')
        // What it runs on is as before: the list did not move, and nobody refetches.
        expect((await stored(h)).revision).toBe(revision)
        expect(h.changed).toHaveLength(1)

        // Another change right after that read waits for a minute; the heartbeat keeps asking.
        h.clock.now += 1_000
        h.service.handleMachineAlive('m-work', true, F3)
        await delay(30)
        expect(h.collectCalls).toHaveLength(2)
        h.clock.now += 60_000
        h.service.handleMachineAlive('m-work', true, F3)
        await until(() => h.collectCalls.length === 3, 'the third read')
        await until(async () => (await stored(h)).machines['m-work']?.setupFingerprint === F3, 'the third fingerprint stored')
    }, SLOW)

    it('takes the fingerprint of a machine read before any heartbeat carried one as the standing, without reading again', async () => {
        const h = setup([['m-work', machine('m-work')]])
        await h.service.collectMachine('m-work')
        expect((await stored(h)).machines['m-work']?.setupFingerprint).toBeUndefined()
        h.service.handleMachineAlive('m-work', true, F1)
        await until(async () => (await stored(h)).machines['m-work']?.setupFingerprint === F1, 'the fingerprint stored')
        expect(h.collectCalls).toHaveLength(1)
        expect(h.changed).toHaveLength(1)
    }, SLOW)

    it('gives up on a read that keeps failing for the same change after three tries, and tries again when the files change once more', async () => {
        const warn = spyOn(console, 'warn').mockImplementation(() => undefined)
        try {
            const h = setup([['m-work', machine('m-work')]])
            await h.service.collectMachine('m-work')
            h.service.handleMachineAlive('m-work', true, F1)
            await until(async () => (await stored(h)).machines['m-work']?.setupFingerprint === F1, 'the fingerprint stored')
            h.reports['m-work'] = new Error('dsh did not answer')

            for (let attempt = 1; attempt <= 3; attempt += 1) {
                // The read before is over (the probe it ends with was asked for): a heartbeat that comes while a read is
                // still under way is not an attempt, and a fixed wait let that happen on a loaded machine.
                await until(() => h.probeCalls.length >= attempt, 'the read before to be over')
                h.clock.now += 60_000
                h.service.handleMachineAlive('m-work', true, F2)
                await until(() => h.collectCalls.length === 1 + attempt, `read attempt ${attempt}`)
            }
            await until(() => h.probeCalls.length >= 4, 'the third read to be over')
            // The machine's record is as it was: nothing half-read took its place.
            expect((await stored(h)).machines['m-work']?.dsh?.status).toBe('routes')
            expect((await stored(h)).machines['m-work']?.setupFingerprint).toBe(F1)

            h.clock.now += 120_000
            h.service.handleMachineAlive('m-work', true, F2)
            await delay(30)
            expect(h.collectCalls).toHaveLength(4)

            // The files change again: read again.
            h.clock.now += 60_000
            h.service.handleMachineAlive('m-work', true, F3)
            await until(() => h.collectCalls.length === 5, 'the read after another change')
            // Nothing the hub could not say about itself reached the log.
            expect(warn.mock.calls.every((call) => typeof call[0] === 'string' && !String(call[0]).includes('key-'))).toBe(true)
        } finally {
            warn.mockRestore()
        }
    }, SLOW)

    it('does nothing of the kind while the owner has the list switched off', async () => {
        const h = setup([['m-work', machine('m-work')]])
        await h.service.collectMachine('m-work')
        h.service.handleMachineAlive('m-work', true, F1)
        await until(async () => (await stored(h)).machines['m-work']?.setupFingerprint === F1, 'the fingerprint stored')
        await h.service.disable()
        h.clock.now += 120_000
        h.service.handleMachineAlive('m-work', true, F2)
        await delay(30)
        expect(h.collectCalls).toHaveLength(1)
        expect(await readModelCatalog(h.dir)).toBeNull()
    }, SLOW)

    it('says of a machine which groups it has, as it lists them itself: the gateway behind its default route first, then each of its own routes in its order', async () => {
        const h = setup([['m-work', machine('m-work')]])
        h.reports['m-work'] = routesReportWithFixed()
        await h.service.collectMachine('m-work')
        const catalog = (await stored(h))!
        const row = (await h.service.status()).machines.find((machine) => machine.machineId === 'm-work')!
        expect(row.groups?.map((group) => [group.sourceId, group.name, group.agents, group.dsh, group.models, group.routeModels?.map((model) => model.id)])).toEqual([
            [catalog.machines['m-work']!.dsh!.ownSourceId, catalog.sources.find((source) => source.id === catalog.machines['m-work']!.dsh!.ownSourceId)!.name, ['dsh'], { fixed: true }, 1, undefined],
            [sourceOfRoute(catalog, 'gwA')!.id, 'Gateway A, gpt models', ['dsh'], { routes: ['gwA'] }, 2, undefined],
            [sourceOfRoute(catalog, 'gwB')!.id, 'Gateway B', ['dsh'], { routes: ['gwB'] }, 1, undefined],
            [sourceOfRoute(catalog, 'gwAGemini')!.id, 'Gateway A, gemini protocol', ['dsh'], { routes: ['gwAGemini'] }, 1, undefined],
            [sourceOfRoute(catalog, 'gwAAnthropic')!.id, 'Gateway A, anthropic protocol', ['dsh'], { routes: ['gwAAnthropic'] }, 1, undefined],
            [sourceOfRoute(catalog, 'gwASecondKey')!.id, 'Gateway A, second key', ['dsh'], { routes: ['gwASecondKey'] }, 1, undefined],
            // A route whose key could not be read is the machine's own still: said by what the route lists, with no gateway behind it.
            [undefined, 'Vendor C', ['dsh'], { routes: ['vendor-c'] }, 1, ['vendor-m-1']],
            [sourceOfRoute(catalog, 'local-proxy')!.id, 'A proxy on this machine', ['dsh'], { routes: ['local-proxy'] }, 1, undefined],
        ])
    })

    it('leaves a machine whose routes were read for a runner that can no longer carry them', async () => {
        const h = setup([['m-work', machine('m-work')]])
        await h.service.collectMachine('m-work')
        expect((await h.service.status()).machines.find((row) => row.machineId === 'm-work')?.dsh.status).toBe('routes')

        // The runner was swapped back for an older build: it is not read, and nothing is answered for it.
        h.machines.set('m-work', machine('m-work', OLD_RUNNER))
        expect(await h.service.planFor({ machineId: 'm-work', agent: 'dsh', model: null, sessionId: 's' })).toBeNull()
        expect((await h.service.status()).machines.find((row) => row.machineId === 'm-work')).toMatchObject({ capable: false, dsh: { status: 'old-runner' } })
        expect(await h.service.collectMachine('m-work')).toBe(false)
        expect(h.collectCalls).toHaveLength(1)
        // The record is still there for when a runner that can comes back.
        expect((await stored(h)).machines['m-work']?.dsh?.status).toBe('routes')
        h.machines.set('m-work', machine('m-work'))
        expect((await h.service.status()).machines.find((row) => row.machineId === 'm-work')?.dsh.status).toBe('routes')
    }, SLOW)

    it('makes the machine a key holder, and answers for its own dsh sessions without touching its routes: their picker lists each route as the machine has it', async () => {
        const h = setup([['m-work', machine('m-work')], ['m-home', machine('m-home')]])
        h.reports['m-home'] = homeReport()
        await h.service.collectMachine('m-work')
        await h.service.collectMachine('m-home')
        const catalog = (await stored(h))!
        const work = (await h.service.status()).machines.find((row) => row.machineId === 'm-work')!
        // It holds a dsh key for every gateway its routes were filed under, and no Claude key.
        expect(work).toMatchObject({ capable: true, dsh: { status: 'routes' }, holds: { claude: null } })
        expect([...work.holds.dsh].sort()).toEqual([...new Set(['gwA', 'gwB', 'gwAGemini', 'gwAAnthropic', 'gwASecondKey', 'local-proxy'].map((routeId) => sourceOfRoute(catalog, routeId)!.id))].sort())
        // Six: one gateway per route the machine reaches with its own key.
        expect(work.holds.dsh).toHaveLength(6)

        // It is asked about exactly those, the way dsh reaches each.
        const asked = h.probeCalls.find((call) => call.machineId === 'm-work')!.request.sources
        // Six gateways, one row each: every route the machine reaches with its own key, asked with its own protocol.
        expect(asked.map((source) => [source.baseUrl, source.protocol ?? 'anthropic-messages']).sort()).toEqual([
            ['http://127.0.0.1:18789', 'anthropic-messages'],
            [`${GW}/v1`, 'anthropic-messages'],
            [`${GW}/v1`, 'openai-responses'],
            [`${GW}/v1`, 'openai-responses'],
            [`${GW}/v1beta`, 'google-generative-ai'],
            [GW_B, 'anthropic-messages'],
        ])
        expect(asked.map((source) => source.probeModel).sort()).toEqual(['claude-x', 'gemini-4-neon', 'gpt-6.1-sol', 'gpt-6.3-sol', 'local-m-1', 'sonnet-x'])
        expect(asked).toHaveLength(6)
        expect(JSON.stringify(asked)).not.toMatch(/Key/)
        // The page never sees a key, a key variable name or a route's configuration.
        const status = JSON.stringify(await h.service.status())
        for (const gone of ['key-a', 'key-b', 'key-local', '_KEY', 'apiKeyEnv']) expect(status).not.toContain(gone)
        expect(status).not.toMatch(/"apiKey"/)
        // Its own dsh sessions are answered for too: the picker lists each of its routes with every model the route has,
        // all usable (their keys are on the machine). The hub was not told what its fixed route is, so nothing is put
        // under it, and nothing is started for a session there.
        expect(isActiveFor(catalog, 'm-work', 'dsh')).toBe(true)
        const rows = (await h.service.listDshModels('m-work'))!.availableModels!
        // Every route the machine has is a group of its own in the picker.
        expect([...new Set(rows.map((row) => JSON.parse(row.modelId)[0]))]).toEqual(Object.keys(ROUTES))
        expect(rows.map((row) => [row.name, row.sourceName, row.available])).toEqual([
            ['gpt-6.1-sol (gateway)', 'Gateway A, gpt models', true],
            ['gpt-6.2-astra (gateway)', 'Gateway A, gpt models', true],
            ['Sonnet X', 'Gateway B', true],
            ['gemini-4-neon', 'Gateway A, gemini protocol', true],
            // Each route the machine reaches with its own key is a group of its own, under the machine's name for it.
            ['claude-x', 'Gateway A, anthropic protocol', true],
            ['gpt-6.3-sol', 'Gateway A, second key', true],
            ['vendor-m-1', 'Vendor C', true],
            ['local-m-1', 'A proxy on this machine', true],
        ])
        expect(JSON.stringify(rows)).not.toContain('deepseek-official')
        expect(await h.service.planFor({ machineId: 'm-work', agent: 'dsh', model: null, sessionId: 's' })).toEqual({ sourceId: null, ownGateway: false })
        // A model of one of its routes, picked for a session there: run as it is, on the gateway the route was filed under.
        const shadowId = sourceOfRoute(catalog, 'gwB')!.id
        expect(await h.service.planFor({ machineId: 'm-work', agent: 'dsh', model: dshModelValue('gwB', 'sonnet-x'), sessionId: 's', purpose: 'switch' })).toEqual({ sourceId: shadowId, ownGateway: true })
        // No gateway to reach through the hub: no token.
        expect(h.relay.tokens).toEqual([])
    }, SLOW)

    it('points the fixed route of that machine at the session\'s proxy for its own dsh sessions, with the gateways reached through the hub under it and a token for exactly those', async () => {
        const h = setup([['m-work', machine('m-work')], ['m-home', machine('m-home')]])
        h.reports['m-work'] = routesReportWithFixed()
        h.reports['m-home'] = homeReport()
        await h.service.collectMachine('m-work')
        await h.service.collectMachine('m-home')
        const catalog = (await stored(h))!
        const homeId = catalog.machines['m-home']!.dsh!.ownSourceId!
        const dsId = catalog.machines['m-work']!.dsh!.ownSourceId!
        // The fixed route: built from the machine's own route (nothing secret in it), as the machine lists it itself —
        // the gateway behind it first (the machine's own, what its dsh starts on), then every model of the home gateway,
        // the one it reaches through the hub. No route of the catalog: the machine's own row is left alone.
        const ownFixed = { sourceId: dsId, model: { id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' } }
        const plan = (await h.service.planFor({ machineId: 'm-work', agent: 'dsh', model: null, sessionId: 's-1' }))!
        expect(plan.launch!.dsh).toEqual({
            routes: [],
            fixed: { original: { maxTokens: 128000, models: [{ id: 'deepseek-v4-flash' }] }, models: [ownFixed, { sourceId: homeId, model: { id: 'glm-5.3', name: 'GLM 5.3' } }] },
        })
        expect(plan.launch!.relay).toEqual({ token: 'token-1-of-s-1', sources: [dsId, homeId] })
        expect(h.relay.tokens).toEqual([{ sessionId: 's-1', machine: 'm-work', gateways: [{ sourceId: dsId, agent: 'dsh' }, { sourceId: homeId, agent: 'dsh' }] }])
        // No model chosen: the model the machine's own dsh starts on.
        expect(plan).toMatchObject({ model: dshModelValue('deepseek-official', 'deepseek-v4-flash'), sourceId: dsId, ownGateway: false })
        expect(JSON.stringify(plan.launch)).not.toMatch(/"apiKey"/)
        expect(dsId).not.toBe(homeId)

        // The DeepSeek gateway behind the machine's fixed route is first under the pointed route: a pick of its model is kept.
        expect(await h.service.planFor({ machineId: 'm-work', agent: 'dsh', model: dshModelValue('deepseek-official', 'deepseek-v4-flash'), sessionId: 's-1', purpose: 'switch' })).toMatchObject({ sourceId: dsId, ownGateway: false })

        // The picker: the machine's own fixed route first (the gateway behind it), then its own routes as the machine has
        // them, then the pointed route with the home gateway's ticked model.
        const rows = (await h.service.listDshModels('m-work'))!.availableModels!
        expect(rows.slice(0, 9).map((row) => [row.modelId, row.sourceId])).toEqual([
            [dshModelValue('deepseek-official', 'deepseek-v4-flash'), dsId],
            ...Object.entries(ROUTES).flatMap(([routeId, route]) => (route.models as Record<string, unknown>[]).map((definition) => [dshModelValue(routeId, definition.id as string), sourceOfRoute(catalog, routeId)?.id])),
        ])
        expect(rows.slice(9).map((row) => [row.modelId, row.sourceId, row.available, row.unavailableReason])).toEqual([[dshModelValue('deepseek-official', 'glm-5.3'), homeId, true, undefined]])

        // The home machine goes away: the model stays under the route, greyed with the reason, and a pick of it is refused.
        h.machines.set('m-home', machine('m-home', CURRENT, false))
        const away = (await h.service.listDshModels('m-work'))!.availableModels!
        // The machine's own rows (its fixed route's model and one per route model, eight), then the pointed route's model.
        expect(away).toHaveLength(10)
        expect(away.slice(0, 9).every((row) => row.available === true)).toBe(true)
        expect(away[9]).toMatchObject({ sourceId: homeId, available: false, unavailableReason: 'machine-offline' })
        expect(await h.service.planFor({ machineId: 'm-work', agent: 'dsh', model: dshModelValue('deepseek-official', 'glm-5.3'), sessionId: 's-2', purpose: 'switch' })).toMatchObject({ unavailable: { model: 'glm-5.3', reasonCode: 'machine-offline' } })
        // A session that already has the model keeps it: the route still lists it, and the machine may come back.
        const kept = await h.service.planFor({ machineId: 'm-work', agent: 'dsh', model: dshModelValue('deepseek-official', 'glm-5.3'), sessionId: 's-2' })
        expect(kept).toMatchObject({ sourceId: homeId, ownGateway: false })
        expect(kept!.model).toBeUndefined()
        expect(kept!.unavailable).toBeUndefined()
    }, SLOW)

    it('asks a runner that can write the catalog\'s routes beside the machine\'s own for each of its routes whole, and reads a machine again that was read before its runner could', async () => {
        const h = setup([['m-work', machine('m-work', BESIDE)]])
        h.reports['m-work'] = routesReportWhole()
        await h.service.collectMachine('m-work')
        expect(h.collectRequests).toEqual([{ shape: 3 }])
        // Kept with each route, as the machine has it: the name of where its key lives is in it, no key.
        const catalog = (await stored(h))!
        expect(ownRoutesOf(catalog).map((route) => [route.routeId, route.config?.apiKeyEnv])).toEqual(Object.entries(ROUTES).map(([routeId, config]) => [routeId, config.apiKeyEnv]))
        expect(JSON.stringify(catalog)).not.toMatch(/"apiKey"/)
        // The page never sees a route's configuration.
        expect(JSON.stringify(await h.service.status())).not.toContain('apiKeyEnv')

        // A runner of the build before: asked as it was, and nothing of its routes is kept whole.
        const before = setup([['m-work', machine('m-work', CURRENT)]])
        await before.service.collectMachine('m-work')
        expect(before.collectRequests).toEqual([{ shape: 2 }])
        expect(ownRoutesOf(await stored(before)).every((route) => route.config === undefined)).toBe(true)
        // Its runner is updated and registers again: the machine is read once more, whole this time — what was read stays until then.
        before.machines.set('m-work', machine('m-work', BESIDE))
        before.reports['m-work'] = routesReportWhole()
        await before.service.ensureCollected('m-work')
        expect(before.collectRequests).toEqual([{ shape: 2 }, { shape: 3 }])
        expect(ownRoutesOf(await stored(before)).every((route) => route.config !== undefined)).toBe(true)
        // And not again for the same reason.
        await before.service.ensureCollected('m-work')
        expect(before.collectRequests).toHaveLength(2)
    }, SLOW)

    it('writes the machine\'s own routes back beside the catalog\'s for its dsh sessions: every model the owner ticked is on the machine, and a session whose process is of an earlier build gets the plan of before', async () => {
        const h = setup([['m-work', machine('m-work', BESIDE)], ['m-home', machine('m-home')], ['m-gx', machine('m-gx', CURRENT)]])
        h.reports['m-work'] = routesReportWhole()
        h.reports['m-home'] = homeReport()
        h.reports['m-gx'] = gxReport()
        await h.service.collectMachine('m-work')
        await h.service.collectMachine('m-home')
        await h.service.collectMachine('m-gx')
        const catalog = (await stored(h))!
        const homeId = catalog.machines['m-home']!.dsh!.ownSourceId!
        const dsId = catalog.machines['m-work']!.dsh!.ownSourceId!
        const gxId = catalog.machines['m-gx']!.dsh!.ownRoutes![0]!.sourceId!
        // What each of the machine's routes says about itself, without its model list — its address as the route's protocol asks for it
        // (an Anthropic-compatible one written `…/v1` without that end: the SDK asks for `/v1/messages` itself).
        const definitionOf = (routeId: string): Record<string, unknown> => {
            const { models: _models, baseURL, ...definition } = ROUTES[routeId]!
            return { ...definition, baseURL: dshRouteAddress(baseURL as string, definition.api as string) }
        }
        // The one route of the fixture written that way.
        expect(definitionOf('gwAAnthropic').baseURL).toBe(GW)
        // A new session: the machine's own routes repeated, each as the machine has it with the models it defines itself; a route of the catalog for the
        // other gateway spoken to with another protocol, reached through the machine that holds its key; the fixed route as for any session.
        const plan = (await h.service.planFor({ machineId: 'm-work', agent: 'dsh', model: null, sessionId: 's-new' }))!
        const repeated = plan.launch!.dsh!.ownRoutes!
        expect(repeated.map((route) => route.route)).toEqual(Object.keys(ROUTES))
        for (const [routeId, config] of Object.entries(ROUTES)) {
            const route = repeated.find((candidate) => candidate.route === routeId)!
            expect(route.config).toEqual(definitionOf(routeId))
            expect(route.models).toEqual((config.models as Record<string, unknown>[]).map((definition) => ({ model: expect.objectContaining({ id: definition.id }), raw: definition })))
        }
        expect(plan.launch!.dsh!.routes!.map((route) => [route.route, route.sourceId, route.api])).toEqual([[`berry-${gxId.slice(4)}`, gxId, 'openai-responses']])
        expect(plan.launch!.dsh!.fixed!.models.map((entry) => [entry.sourceId, entry.model.id])).toEqual([[dsId, 'deepseek-v4-flash'], [homeId, 'glm-5.3']])
        expect(plan.launch!.relay).toEqual({ token: 'token-1-of-s-new', sources: [gxId, dsId, homeId] })
        expect(plan).toMatchObject({ model: dshModelValue('deepseek-official', 'deepseek-v4-flash'), sourceId: dsId })
        expect(JSON.stringify(plan.launch)).not.toMatch(/"apiKey"/)

        // The picker of the machine: every route of its own with its models, the other gateway's model on its route, the pointed route's — every ticked dsh model it can use.
        const rows = (await h.service.listDshModels('m-work'))!.availableModels!
        expect(rows.map((row) => [row.modelId, row.sourceId, row.available ?? true])).toEqual([
            [dshModelValue('deepseek-official', 'deepseek-v4-flash'), dsId, true],
            ...Object.entries(ROUTES).flatMap(([routeId, route]) => (route.models as Record<string, unknown>[]).map((definition) => [dshModelValue(routeId, definition.id as string), sourceOfRoute(catalog, routeId)?.id, true])),
            [dshModelValue(`berry-${gxId.slice(4)}`, 'gpt-x'), gxId, true],
            [dshModelValue('deepseek-official', 'glm-5.3'), homeId, true],
        ])
        // Every ticked dsh model the machine can use is on the list — and nothing else but a model of one of its own routes that was filed under no gateway.
        const ticked = catalog.models.filter((model) => model.agents.includes('dsh') && model.shownInPicker).map((model) => model.model).sort()
        const listed = rows.map((row) => JSON.parse(row.modelId)[1])
        expect(listed.filter((id) => id !== 'vendor-m-1').sort()).toEqual(ticked)
        // The machine that holds the other gateway's key is away: its model stays listed, greyed, with the reason.
        h.machines.set('m-gx', machine('m-gx', CURRENT, false))
        const greyed = (await h.service.listDshModels('m-work'))!.availableModels!
        expect(greyed.find((row) => row.sourceId === gxId)).toMatchObject({ available: false, unavailableReason: 'machine-offline' })
        // Its route is not mounted, and a pick of its model is refused.
        const away = (await h.service.planFor({ machineId: 'm-work', agent: 'dsh', model: null, sessionId: 's-away' }))!
        expect(away.launch!.dsh!.routes).toEqual([])
        expect(away.launch!.dsh!.ownRoutes).toHaveLength(7)
        expect(await h.service.planFor({ machineId: 'm-work', agent: 'dsh', model: dshModelValue(`berry-${gxId.slice(4)}`, 'gpt-x'), sessionId: 's-away', purpose: 'switch' })).toEqual({ sourceId: null, ownGateway: false, unavailable: { model: 'gpt-x', reasonCode: 'machine-offline' } })
        h.machines.set('m-gx', machine('m-gx', CURRENT))

        // A pick of that model for a running session whose process said it takes such a plan: kept on its route, the machine's own beside it.
        h.sessions['s-live'] = { active: true, metadata: { capabilities: { modelRelay: true, modelCatalogRoutes: true } } }
        const picked = (await h.service.planFor({ machineId: 'm-work', agent: 'dsh', model: dshModelValue(`berry-${gxId.slice(4)}`, 'gpt-x'), sessionId: 's-live', purpose: 'switch' }))!
        expect(picked).toMatchObject({ sourceId: gxId, ownGateway: false })
        expect(picked.launch!.dsh!.routes!.map((route) => route.sourceId)).toEqual([gxId])
        expect(picked.launch!.dsh!.ownRoutes).toHaveLength(7)
        // A session whose process is of an earlier build: such a plan it would refuse whole — it gets the plan of before, its row untouched.
        h.sessions['s-old'] = { active: true, metadata: { capabilities: { modelRelay: true } } }
        const old = (await h.service.planFor({ machineId: 'm-work', agent: 'dsh', model: null, sessionId: 's-old' }))!
        expect(old.launch!.dsh!.ownRoutes).toBeUndefined()
        expect(old.launch!.dsh!.routes).toEqual([])
        // A pick of the other gateway's model for it still runs — on the one route of the catalog mounted in place of the machine's own, as before this build.
        const viaAlias = (await h.service.planFor({ machineId: 'm-work', agent: 'dsh', model: dshModelValue(`berry-${gxId.slice(4)}`, 'gpt-x'), sessionId: 's-old', purpose: 'switch' }))!
        expect(viaAlias).toMatchObject({ sourceId: gxId, ownGateway: false })
        expect(viaAlias.launch!.dsh!.ownRoutes).toBeUndefined()
        expect(viaAlias.launch!.dsh!.routes!.map((route) => route.route)).toEqual([`berry-${gxId.slice(4)}`])
    }, SLOW)

    it('lets the other machines use those gateways through it, while it is connected', async () => {
        const h = setup([['m-work', machine('m-work')], ['m-home', machine('m-home')]])
        h.reports['m-home'] = homeReport()
        await h.service.collectMachine('m-work')
        await h.service.collectMachine('m-home')
        const catalog = (await stored(h))!
        const homeId = catalog.machines['m-home']!.dsh!.ownSourceId!
        const gptId = sourceOfRoute(catalog, 'gwA')!.id
        expect(accessTo(catalog, 'm-home', gptId, 'dsh', () => false)).toEqual({ available: false, reasonCode: 'machine-offline' })
        expect(accessTo(catalog, 'm-home', gptId, 'dsh', (id) => id === 'm-work')).toEqual({ available: true })
        expect(accessTo(catalog, 'm-work', gptId, 'dsh', () => false)).toEqual({ available: true })

        // A dsh session on the home machine: every group the work machine reaches with its own key is a route of the same
        // process, each with its key said to be elsewhere, and a token for exactly them. (The one on the work machine's
        // loopback address too: home reaches it through the work machine.)
        const plan = (await h.service.planFor({ machineId: 'm-home', agent: 'dsh', model: null, sessionId: 's-1' }))!
        const dsh = plan.launch!.dsh!
        expect(dsh.own).toMatchObject({ config: { baseURL: HOME_URL }, models: [{ id: 'glm-5.3', name: 'GLM 5.3' }] })
        expect(dsh.routes.map((route) => [route.displayName, route.keyHere])).toEqual([
            ['Gateway A, gpt models', false],
            ['Gateway B', false],
            ['Gateway A, gemini protocol', false],
            ['Gateway A, anthropic protocol', false],
            ['Gateway A, second key', false],
            ['A proxy on this machine', false],
        ])
        const byRoute = Object.fromEntries(dsh.routes.map((route) => [route.displayName, route]))
        expect(byRoute['Gateway A, gemini protocol']).toMatchObject({
            route: `berry-${sourceOfRoute(catalog, 'gwAGemini')!.id.slice(4)}`,
            sourceId: sourceOfRoute(catalog, 'gwAGemini')!.id,
            api: 'google-generative-ai',
            provider: { reasoning: 'high' },
            baseUrl: `${GW}/v1beta`,
            apiKeyEnv: `BERRY_DSH_KEY_${sourceOfRoute(catalog, 'gwAGemini')!.id.slice(4)}`,
            models: [{ id: 'gemini-4-neon' }],
            rawModels: { 'gemini-4-neon': { id: 'gemini-4-neon' } },
        })
        expect(byRoute['Gateway A, gpt models']).toMatchObject({
            api: 'openai-responses',
            baseUrl: `${GW}/v1`,
            // The route's models as its route defined them, by id. Each route on that address is its own group,
            // so this one carries only what this route defines.
            models: [{ id: 'gpt-6.1-sol' }, { id: 'gpt-6.2-astra' }],
            rawModels: { 'gpt-6.1-sol': routeModels('gwA')[0], 'gpt-6.2-astra': routeModels('gwA')[1] },
        })
        expect((byRoute['Gateway A, gpt models'] as { provider?: unknown }).provider).toBeUndefined()
        expect(byRoute['Gateway B']).toMatchObject({ baseUrl: GW_B, models: [{ id: 'sonnet-x' }], rawModels: { 'sonnet-x': { id: 'sonnet-x', name: 'Sonnet X' } } })
        expect((byRoute['Gateway B'] as { api?: unknown }).api).toBeUndefined()
        expect(JSON.stringify(plan.launch)).not.toMatch(/"apiKey"/)
        expect(plan.launch!.relay).toEqual({
            token: 'token-1-of-s-1',
            sources: [...new Set(['gwA', 'gwB', 'gwAGemini', 'gwAAnthropic', 'gwASecondKey', 'local-proxy'].map((routeId) => sourceOfRoute(catalog, routeId)!.id))],
        })
        expect(h.relay.tokens).toEqual([{ sessionId: 's-1', machine: 'm-home', gateways: plan.launch!.relay!.sources.map((sourceId) => ({ sourceId, agent: 'dsh' })) }])

        // dsh's picker on the home machine lists them too, after its own gateway: every model each route defined, all usable while the machine holds their key online.
        const rows = (await h.service.listDshModels('m-home'))!.availableModels!
        const others = rows.filter((row) => row.sourceId !== homeId)
        expect([...new Set(others.map((row) => row.sourceName))]).toEqual(['Gateway A, gpt models', 'Gateway B', 'Gateway A, gemini protocol', 'Gateway A, anthropic protocol', 'Gateway A, second key', 'A proxy on this machine'])
        expect(others.map((row) => row.name)).toEqual(['gpt-6.1-sol (gateway)', 'gpt-6.2-astra (gateway)', 'Sonnet X', 'gemini-4-neon', 'claude-x', 'gpt-6.3-sol', 'local-m-1'])
        expect(others.every((row) => (row.available ?? true) === true)).toBe(true)
        expect(others.every((row) => JSON.parse(row.modelId)[0] === `berry-${row.sourceId!.slice(4)}`)).toBe(true)

        // It goes offline: none of them can be used from home, and a pick of one is refused.
        h.machines.set('m-work', machine('m-work', CURRENT, false))
        const offline = await h.service.planFor({ machineId: 'm-home', agent: 'dsh', model: null, sessionId: 's-2' })
        expect(offline?.launch?.dsh?.routes).toEqual([])
        expect(offline?.launch?.relay).toBeUndefined()
        expect(h.relay.tokens).toHaveLength(1)
        const greyed = (await h.service.listDshModels('m-home'))!.availableModels!.filter((row) => row.sourceId !== homeId)
        expect(greyed).toHaveLength(7)
        expect(greyed.every((row) => row.available === false && row.unavailableReason === 'machine-offline')).toBe(true)
        expect(await h.service.planFor({ machineId: 'm-home', agent: 'dsh', model: dshModelValue(`berry-${gptId.slice(4)}`, 'gpt-6.1-sol'), sessionId: 's-2', purpose: 'switch' })).toMatchObject({ unavailable: { model: 'gpt-6.1-sol', reasonCode: 'machine-offline' } })
    }, SLOW)
})

// ---------------------------------------------------------------------------
// The hub's engine: what a session is told
// ---------------------------------------------------------------------------

describe('the hub with a machine that has dsh routes of its own', () => {
    beforeEach(() => { __resetSettingsReadCacheForTests() })
    afterEach(() => {
        __resetSettingsReadCacheForTests()
        while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
    })

    function make() {
        const dir = mkdtempSync(join(tmpdir(), 'berry-model-catalog-routes-engine-'))
        dirs.push(dir)
        const store = new Store(':memory:')
        // The socket server as far as the engine speaks to it (a session's end is told to its rooms).
        const io = {
            of: () => ({ to: () => ({ emit() {} }), adapter: { rooms: new Map() }, sockets: new Map() }),
            emit() {},
        }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        engine.stop()
        engine.setSettingsDataDirForTests(dir)
        engine.setModelRelay(new ModelRelayService({ dataDir: dir }))
        const gateway = engine as unknown as { rpcGateway: RpcGateway }
        const calls = { configured: [] as Array<{ config: unknown; extra: unknown }> }
        const reports: Record<string, CollectModelSetupV2Response | CollectModelSetupV3Response> = { 'm-home': homeReport(), 'm-work': routesReport() }
        gateway.rpcGateway.collectModelSetup = (async (machineId: string) => structuredClone(reports[machineId] ?? routesReport())) as never
        gateway.rpcGateway.probeModelSources = (async (_machineId: string, request: ProbeModelSourcesRequest) => ({
            results: request.sources.map((source) => ({ id: source.id, claude: { state: 'reachable' as const, reasonCode: 'ok' }, dsh: { state: 'reachable' as const, reasonCode: 'ok' } })),
        })) as never
        gateway.rpcGateway.listDshModelsForSession = (async () => ({ success: true, effortOptions: [] })) as never
        gateway.rpcGateway.listDshModelsForMachine = (async () => ({ success: true, availableModels: [{ modelId: dshModelValue('gwB', 'from-the-runner') }] })) as never
        gateway.rpcGateway.requestSessionConfig = (async (_sessionId: string, config: unknown, extra: unknown) => {
            calls.configured.push({ config, extra })
            return { applied: { model: (config as { model?: unknown }).model } }
        }) as never
        const addMachine = (machineId: string, capabilities: readonly string[] = CURRENT): void => {
            store.machines.getOrCreateMachine(machineId, { host: `${machineId}.local`, platform: 'darwin', happyCliVersion: '0.36.7', displayName: machineId, workspaceRoots: ['/tmp'], capabilities: [...capabilities] }, null, 'default')
            engine.handleMachineAlive({ machineId, time: Date.now() })
        }
        addMachine('m-work')
        addMachine('m-home')
        return { dir, store, engine, gateway, calls, reports, addMachine }
    }

    const session = (engine: SyncEngine, key: string, machineId: string, capabilities: Record<string, boolean>) => {
        const created = engine.getOrCreateSession(key, { path: '/tmp/project', host: `${machineId}.local`, flavor: 'dsh', machineId, capabilities }, { requests: {}, completedRequests: {} }, 'default')
        ;(engine.getSession(created.id) as { active: boolean }).active = true
        return engine.getSession(created.id)!
    }

    /** The stored catalog: the status the page gets carries no machine records. */
    const read = async (dir: string) => (await readModelCatalog(dir))!
    // The routes that file a gateway: `gwAAnthropic` shares `gwA`'s address, so it names the same gateway.
    const GATEWAYS = ['gwA', 'gwB', 'gwAGemini', 'gwAAnthropic', 'gwASecondKey', 'local-proxy']

    it('on the machine with routes answers its dsh picker with its own routes and starts nothing that touches them; its gateways are there for the other machines', async () => {
        const { dir, engine, gateway, calls } = make()
        await engine.getModelCatalog().collectMachine('m-work')
        await engine.getModelCatalog().collectMachine('m-home')
        // The hub answers for the machine now: one group per route, each with the models that route defines.
        const listed = (await engine.listDshModelsForMachine('m-work')).availableModels!
        expect(listed.map((row) => row.name)).toEqual(['gpt-6.1-sol (gateway)', 'gpt-6.2-astra (gateway)', 'Sonnet X', 'gemini-4-neon', 'claude-x', 'gpt-6.3-sol', 'vendor-m-1', 'local-m-1'])
        // A model switch on one of its own routes reaches the runner as it is, with nothing to start.
        const own = session(engine, 'routes-own', 'm-work', { modelCatalogLaunch: true, modelRelay: true })
        await engine.applySessionConfig(own.id, { model: dshModelValue('gwB', 'sonnet-x') })
        expect(calls.configured.at(-1)).toEqual({ config: { model: dshModelValue('gwB', 'sonnet-x') }, extra: undefined })
        // The gateway that route was filed under is what the session is said to run on.
        const catalog = await read(dir)
        expect(engine.getSession(own.id)?.metadata?.modelSourceId).toBe(catalog.machines['m-work']!.dsh!.ownRoutes!.find((route) => route.routeId === 'gwB')!.sourceId)
        // Nor does a new session there get anything to start: the hub was not told what its fixed route is.
        const given: Array<{ method: string; params: { agent?: string; launch?: unknown } }> = []
        ;(gateway.rpcGateway as unknown as { rpcCall: (method: string, params: unknown) => Promise<unknown> }).rpcCall = (async (method: string, params: unknown) => {
            given.push({ method, params: params as never })
            return { type: 'success', sessionId: 'spawned' }
        }) as never
        await gateway.rpcGateway.spawnSession('m-work', '/tmp/project', 'dsh', undefined)
        expect(given.find((call) => call.method === 'm-work:spawn-happy-session')!.params.launch).toBeUndefined()

        // A session on the home machine moves to a model of one of those gateways: the plan carries the route, its key said to be elsewhere, and a token.
        const homeId = catalog.machines['m-home']!.dsh!.ownSourceId!
        const shadowId = catalog.sources.find((source) => source.name === 'Gateway B')!.id
        const home = session(engine, 'routes-from-home', 'm-home', { modelCatalogLaunch: true, modelRelay: true })
        await engine.applySessionConfig(home.id, { model: dshModelValue(`berry-${shadowId.slice(4)}`, 'sonnet-x') })
        const configured = calls.configured.at(-1)!
        expect(configured.config).toEqual({ model: dshModelValue(`berry-${shadowId.slice(4)}`, 'sonnet-x') })
        const extra = configured.extra as { respawn: boolean; launch: { dsh: { own: unknown; routes: Array<{ route: string; sourceId: string; keyHere: boolean; apiKey?: string }> }; relay: { token: string; sources: string[] } } }
        expect(extra.respawn).toBe(true)
        expect(extra.launch.dsh.own).toMatchObject({ config: { baseURL: HOME_URL } })
        expect(extra.launch.dsh.routes.map((route) => [route.sourceId, route.keyHere])).toEqual(GATEWAYS.map((routeId) => [catalog.machines['m-work']!.dsh!.ownRoutes!.find((route) => route.routeId === routeId)!.sourceId!, false]))
        expect(extra.launch.dsh.routes.every((route) => route.apiKey === undefined)).toBe(true)
        expect(extra.launch.relay.sources).toEqual(extra.launch.dsh.routes.map((route) => route.sourceId))
        expect(extra.launch.relay.sources).not.toContain(homeId)
        expect(extra.launch.relay.token.length).toBeGreaterThanOrEqual(16)
        expect(engine.getSession(home.id)?.metadata?.modelSourceId).toBe(shadowId)
        expect(JSON.stringify(extra)).not.toMatch(/"apiKey"/)
    }, SLOW)

    it('on the machine with routes, when it told the hub its fixed route: starts its dsh sessions with that route pointed at the session\'s proxy and a token; a session whose process is of an earlier build keeps the machine\'s own route', async () => {
        const { dir, engine, gateway, calls, reports } = make()
        reports['m-work'] = routesReportWithFixed()
        await engine.getModelCatalog().collectMachine('m-work')
        await engine.getModelCatalog().collectMachine('m-home')
        const catalog = await read(dir)
        const homeId = catalog.machines['m-home']!.dsh!.ownSourceId!
        const given: Array<{ method: string; params: { launch?: { dsh?: { routes: unknown[]; fixed?: { original: unknown; models: unknown } }; relay?: { token: string; sources: string[] } } } }> = []
        ;(gateway.rpcGateway as unknown as { rpcCall: (method: string, params: unknown) => Promise<unknown> }).rpcCall = (async (method: string, params: unknown) => {
            given.push({ method, params: params as never })
            return { type: 'success', sessionId: 'spawned' }
        }) as never
        // A new session there: no route of the catalog (its own row is left alone), its fixed route pointed — built from the
        // machine's own route, with the home gateway's model under it — and a token for that gateway.
        await gateway.rpcGateway.spawnSession('m-work', '/tmp/project', 'dsh', undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, 'work-spawned')
        const onWork = given.find((call) => call.method === 'm-work:spawn-happy-session')!.params.launch!
        const dsId = catalog.machines['m-work']!.dsh!.ownSourceId!
        const pointed = {
            original: { maxTokens: 128000, models: [{ id: 'deepseek-v4-flash' }] },
            models: [{ sourceId: dsId, model: { id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' } }, { sourceId: homeId, model: { id: 'glm-5.3', name: 'GLM 5.3' } }],
        }
        expect(onWork.dsh).toEqual({ routes: [], fixed: pointed })
        expect(onWork.relay!.sources).toEqual([dsId, homeId])
        expect(onWork.relay!.token.length).toBeGreaterThanOrEqual(16)
        expect(JSON.stringify(onWork)).not.toMatch(/"apiKey"/)

        // The session's picker: the machine's own fixed route first (the gateway behind it), then one group per route
        // with the models that route defines, then the pointed route with the home gateway's model.
        const current = session(engine, 'routes-pointed', 'm-work', { modelCatalogLaunch: true, modelRelay: true })
        const rows = (await engine.listDshModelsForSession(current.id)).availableModels!
        expect(rows.map((row) => (JSON.parse(row.modelId) as string[]).join(' '))).toEqual([
            'deepseek-official deepseek-v4-flash',
            ...Object.keys(ROUTES).flatMap((routeId) => routeModels(routeId).map((definition) => `${routeId} ${definition.id}`)),
            'deepseek-official glm-5.3',
        ])
        // Picking that model: the session's process is given the pointed route, to restart on.
        await engine.applySessionConfig(current.id, { model: dshModelValue('deepseek-official', 'glm-5.3') })
        expect(calls.configured.at(-1)).toMatchObject({
            config: { model: dshModelValue('deepseek-official', 'glm-5.3') },
            extra: { respawn: true, launch: { dsh: { routes: [], fixed: pointed }, relay: { sources: [dsId, homeId] } } },
        })
        expect(engine.getSession(current.id)?.metadata?.modelSourceId).toBe(homeId)

        // A session there whose process was started by a build that cannot be given the pointed route: its picker is the
        // runner's own answer (that process still has the machine's own route), a model of its own routes reaches it as it is,
        // and a model of the machine's own fixed route is the machine's own — nothing of the pointed route is sent.
        const old = session(engine, 'routes-old', 'm-work', { modelCatalogLaunch: true })
        gateway.rpcGateway.listDshModelsForSession = (async () => ({ success: true, availableModels: [{ modelId: dshModelValue('gwB', 'from-the-live-process') }] })) as never
        expect((await engine.listDshModelsForSession(old.id)).availableModels).toEqual([{ modelId: dshModelValue('gwB', 'from-the-live-process') }])
        await engine.applySessionConfig(old.id, { model: dshModelValue('gwB', 'sonnet-x') })
        expect(calls.configured.at(-1)).toEqual({ config: { model: dshModelValue('gwB', 'sonnet-x') }, extra: undefined })
        await engine.applySessionConfig(old.id, { model: dshModelValue('deepseek-official', 'deepseek-v4-flash') })
        expect(calls.configured.at(-1)).toEqual({ config: { model: dshModelValue('deepseek-official', 'deepseek-v4-flash') }, extra: undefined })
        expect(engine.getSession(old.id)?.metadata?.modelSourceId).toBe(catalog.machines['m-work']!.dsh!.ownSourceId)
    }, SLOW)

    it('on the machine with routes whose runner can write its own routes back beside the catalog\'s: a new session gets both, a running session whose process said it takes such a plan too — and one of an earlier build the plan of before', async () => {
        const { dir, engine, gateway, calls, reports, addMachine } = make()
        reports['m-work'] = routesReportWhole()
        reports['m-gx'] = gxReport()
        addMachine('m-gx', CURRENT)
        // The machine's runner, of the build that can: what it says of itself on its socket.
        const machines = engine as unknown as { machineCache: { getMachine(machineId: string): Machine } }
        machines.machineCache.getMachine('m-work')!.metadata!.capabilities = [...BESIDE]
        await engine.getModelCatalog().collectMachine('m-work')
        await engine.getModelCatalog().collectMachine('m-home')
        await engine.getModelCatalog().collectMachine('m-gx')
        const catalog = await read(dir)
        const homeId = catalog.machines['m-home']!.dsh!.ownSourceId!
        const dsId = catalog.machines['m-work']!.dsh!.ownSourceId!
        const gxId = catalog.machines['m-gx']!.dsh!.ownRoutes![0]!.sourceId!
        const gxRoute = `berry-${gxId.slice(4)}`
        const given: Array<{ method: string; params: { launch?: { dsh?: { routes: unknown[]; ownRoutes?: unknown[]; fixed?: unknown }; relay?: { sources: string[] } } } }> = []
        ;(gateway.rpcGateway as unknown as { rpcCall: (method: string, params: unknown) => Promise<unknown> }).rpcCall = (async (method: string, params: unknown) => {
            given.push({ method, params: params as never })
            return { type: 'success', sessionId: 'spawned' }
        }) as never
        // A new session there: the machine's own routes written back, each as the machine has it; the other gateway's model on a route
        // of the catalog beside them; the fixed route pointed as for any session; a token for what is reached through the hub.
        await gateway.rpcGateway.spawnSession('m-work', '/tmp/project', 'dsh', undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, 'work-beside')
        const launch = given.find((call) => call.method === 'm-work:spawn-happy-session')!.params.launch!
        expect(launch.dsh!.ownRoutes!.map((route) => (route as { route: string }).route)).toEqual(Object.keys(ROUTES))
        expect(launch.dsh!.routes).toEqual([expect.objectContaining({ route: gxRoute, sourceId: gxId, api: 'openai-responses', keyHere: false })])
        expect((launch.dsh!.fixed as { models: Array<{ sourceId: string }> }).models.map((entry) => entry.sourceId)).toEqual([dsId, homeId])
        expect(launch.relay!.sources).toEqual([gxId, dsId, homeId])
        expect(JSON.stringify(launch)).not.toMatch(/"apiKey"/)

        // The session's picker: every group of the machine, then the other gateway's model on its route, then the pointed route's.
        const current = session(engine, 'routes-beside', 'm-work', { modelCatalogLaunch: true, modelRelay: true, modelCatalogRoutes: true })
        const rows = (await engine.listDshModelsForSession(current.id)).availableModels!
        expect(rows.map((row) => (JSON.parse(row.modelId) as string[]).join(' '))).toEqual([
            'deepseek-official deepseek-v4-flash',
            ...Object.keys(ROUTES).flatMap((routeId) => routeModels(routeId).map((definition) => `${routeId} ${definition.id}`)),
            `${gxRoute} gpt-x`,
            'deepseek-official glm-5.3',
        ])
        // Picking that model: the process is given the plan with the machine's own routes beside the catalog's.
        await engine.applySessionConfig(current.id, { model: dshModelValue(gxRoute, 'gpt-x') })
        const pushed = calls.configured.at(-1)!.extra as { respawn: boolean; launch: { dsh: { routes: Array<{ route: string }>; ownRoutes?: unknown[] } } }
        expect(pushed.respawn).toBe(true)
        expect(pushed.launch.dsh.routes.map((route) => route.route)).toEqual([gxRoute])
        expect(pushed.launch.dsh.ownRoutes).toHaveLength(7)
        expect(engine.getSession(current.id)?.metadata?.modelSourceId).toBe(gxId)

        // A session whose process is of an earlier build, and that the runner cannot open again here (no resume target in
        // this harness): the hub cannot put it on another process, so its list is the one its process has — a model is
        // listed only where a pick can put the session on it — and a plan its process could not be replaced for carries
        // none of the machine's own routes; the row is left alone, as before.
        const earlier = session(engine, 'routes-earlier', 'm-work', { modelCatalogLaunch: true, modelRelay: true })
        expect((await engine.listDshModelsForSession(earlier.id)).availableModels!.some((row) => row.sourceId === gxId)).toBe(false)
        await engine.applySessionConfig(earlier.id, { model: dshModelValue(gxRoute, 'gpt-x') })
        const kept = calls.configured.at(-1)!.extra as { launch: { dsh: { routes: Array<{ route: string }>; ownRoutes?: unknown[] } } }
        expect(kept.launch.dsh.ownRoutes).toBeUndefined()
        expect(kept.launch.dsh.routes.map((route) => route.route)).toEqual([gxRoute])
    }, SLOW)

    it('on the machine with routes whose runner can write its own routes back: a dsh session still running in a process of an earlier build is offered every model, and is opened again on the installed build before the message it is given or the model picked for it', async () => {
        const { dir, store, engine, gateway, calls, reports, addMachine } = make()
        reports['m-work'] = routesReportWhole()
        reports['m-gx'] = gxReport()
        addMachine('m-gx', CURRENT)
        const machines = engine as unknown as { machineCache: { getMachine(machineId: string): Machine } }
        // The machine's runner, signed with a certificate: the processes it starts are of a code identity the system already knows.
        machines.machineCache.getMachine('m-work')!.metadata!.capabilities = [...BESIDE, MACHINE_CAPABILITIES.StableProcessIdentity]
        await engine.getModelCatalog().collectMachine('m-work')
        await engine.getModelCatalog().collectMachine('m-home')
        await engine.getModelCatalog().collectMachine('m-gx')
        const catalog = await read(dir)
        const dsId = catalog.machines['m-work']!.dsh!.ownSourceId!
        const homeId = catalog.machines['m-home']!.dsh!.ownSourceId!
        const gxId = catalog.machines['m-gx']!.dsh!.ownRoutes![0]!.sourceId!
        const gxRoute = `berry-${gxId.slice(4)}`
        // The runner ending a process, and starting one: what it was asked.
        const stopped: string[] = []
        gateway.rpcGateway.stopRunnerSession = (async (_machineId: string, target: string) => { stopped.push(target); return 'stopped' as const }) as never
        const given: Array<{ method: string; params: { model?: string; resumeSessionId?: string; launch?: { dsh?: { routes: unknown[]; ownRoutes?: unknown[] } } } }> = []
        ;(gateway.rpcGateway as unknown as { rpcCall: (method: string, params: unknown) => Promise<unknown> }).rpcCall = (async (method: string, params: unknown) => {
            given.push({ method, params: params as never })
            // A session opened again is the same session; one started new is a new one.
            return { type: 'success', sessionId: (params as { sessionId?: string }).sessionId ?? 'spawned' }
        }) as never
        engine.forceStopWaits.settleMs = 5
        engine.forceStopWaits.socketLeaveMs = 50
        ;(engine as unknown as { waitForSessionActive: (sessionId: string) => Promise<boolean> }).waitForSessionActive = async () => true
        const cache = engine as unknown as { sessionCache: { refreshSession(sessionId: string): unknown } }
        /** A dsh session of the machine whose process is of the build before (it says nothing of the catalog's routes beside the machine's own), on a model under the pointed fixed route. */
        const earlier = async (key: string, capabilities: Record<string, boolean> = { modelCatalogLaunch: true, modelRelay: true }) => {
            // Started by the machine's runner, as a session the hub plans for is; on a model under the pointed fixed route.
            const created = engine.getOrCreateSession(key, { path: '/tmp/project', host: 'm-work.local', flavor: 'dsh', machineId: 'm-work', capabilities, startedBy: 'runner' }, { requests: {}, completedRequests: {} }, 'default')
            await engine.applySessionConfig(created.id, { model: dshModelValue('deepseek-official', 'glm-5.3') })
            const row = engine.getSession(created.id)!
            store.sessions.updateSessionMetadata(row.id, { ...row.metadata!, dshSessionId: `dsh-native-${key}` }, row.metadataVersion, 'default')
            cache.sessionCache.refreshSession(row.id)
            const back = engine.getSession(row.id)!
            ;(back as { active: boolean }).active = true
            return back
        }
        const spawns = (): typeof given => given.filter((call) => call.method === 'm-work:spawn-happy-session')
        const own = (id: string): string[] => {
            const row = engine.getSession(id)
            return row ? [row.model ?? 'null', row.metadata?.modelSourceId ?? 'null', row.active ? 'active' : 'inactive', row.metadata?.lifecycleState ?? '-'] : ['gone']
        }

        // Its list: what the process it is opened again on has — its own routes with their models, the other gateway's model on its route, the pointed route's.
        const idle = await earlier('routes-earlier-idle')
        expect((await engine.listDshModelsForSession(idle.id)).availableModels!.map((row) => (JSON.parse(row.modelId) as string[]).join(' '))).toEqual([
            'deepseek-official deepseek-v4-flash',
            ...Object.keys(ROUTES).flatMap((routeId) => routeModels(routeId).map((definition) => `${routeId} ${definition.id}`)),
            `${gxRoute} gpt-x`,
            'deepseek-official glm-5.3',
        ])
        expect(stopped).toEqual([])

        // A model picked for it: its process is ended and the session opened again on the installed build, on that model,
        // with the plan for the process that comes (the machine's own routes beside the catalog's). Nothing is asked of the old process.
        await engine.applySessionConfig(idle.id, { model: dshModelValue(gxRoute, 'gpt-x') })
        expect(stopped).toEqual([idle.id])
        expect(calls.configured.filter((call) => (call.extra as { respawn?: boolean } | undefined)?.respawn === true && JSON.stringify(call.config).includes('gpt-x'))).toEqual([])
        expect(spawns()).toHaveLength(1)
        expect(spawns()[0]!.params.model).toBe(dshModelValue(gxRoute, 'gpt-x'))
        expect(spawns()[0]!.params.launch?.dsh?.routes).toEqual([expect.objectContaining({ route: gxRoute })])
        expect(spawns()[0]!.params.launch?.dsh?.ownRoutes).toHaveLength(7)
        expect(own(idle.id)).toEqual([dshModelValue(gxRoute, 'gpt-x'), gxId, 'active', '-'])
        // The token it had is gone with its process; the session that came back is given its own when it starts.

        // A message for another such session: the same before the message, which then goes to the process that came.
        const writing = await earlier('routes-earlier-writing')
        await engine.sendMessage(writing.id, { text: 'hello again', localId: 'local-earlier-1' })
        expect(stopped).toEqual([idle.id, writing.id])
        expect(spawns()).toHaveLength(2)
        expect(spawns()[1]!.params.resumeSessionId).toBe('dsh-native-routes-earlier-writing')
        expect(spawns()[1]!.params.launch?.dsh?.ownRoutes).toHaveLength(7)
        expect(own(writing.id)).toEqual([dshModelValue('deepseek-official', 'glm-5.3'), homeId, 'active', '-'])
        expect(store.messages.getAllMessages(writing.id)).toHaveLength(1)
        // Nothing is done twice: a session once opened again is left to the process that came, whatever it says.
        ;(engine.getSession(writing.id) as { active: boolean }).active = true
        await engine.sendMessage(writing.id, { text: 'and still', localId: 'local-earlier-2' })
        expect(stopped).toEqual([idle.id, writing.id])

        // One whose process is of this build is asked as it is: the plan is pushed to it, nothing is ended.
        const current = await earlier('routes-current', { modelCatalogLaunch: true, modelRelay: true, modelCatalogRoutes: true })
        await engine.applySessionConfig(current.id, { model: dshModelValue(gxRoute, 'gpt-x') })
        expect(stopped).toEqual([idle.id, writing.id])
        const pushed = calls.configured.at(-1) as unknown as { config: { model: string }; extra: { launch: { dsh: { ownRoutes?: unknown[] } } } }
        expect(pushed.config).toEqual({ model: dshModelValue(gxRoute, 'gpt-x') })
        expect(pushed.extra.launch.dsh.ownRoutes).toHaveLength(7)
        expect(own(current.id)).toEqual([dshModelValue(gxRoute, 'gpt-x'), gxId, 'active', '-'])

        // A turn under way in the process of an earlier build: the message goes to it, as before — it is opened again when it is idle.
        const busy = await earlier('routes-earlier-busy')
        engine.handleSessionAlive({ sid: busy.id, time: Date.now(), thinking: true })
        expect((await engine.listDshModelsForSession(busy.id)).availableModels!.some((row) => row.sourceId === gxId)).toBe(false)
        await engine.sendMessage(busy.id, { text: 'while you are at it', localId: 'local-earlier-3' })
        expect(stopped).toEqual([idle.id, writing.id])
        // A session the runner could not bring back (no native session of dsh behind it) is left as it is.
        const unresumable = engine.getOrCreateSession('routes-earlier-unresumable', { path: '/tmp/project', host: 'm-work.local', flavor: 'dsh', machineId: 'm-work', capabilities: { modelCatalogLaunch: true, modelRelay: true }, startedBy: 'runner' }, { requests: {}, completedRequests: {} }, 'default')
        await engine.applySessionConfig(unresumable.id, { model: dshModelValue('deepseek-official', 'glm-5.3') })
        ;(engine.getSession(unresumable.id) as { active: boolean }).active = true
        await engine.applySessionConfig(unresumable.id, { model: dshModelValue(gxRoute, 'gpt-x') })
        expect(stopped).toEqual([idle.id, writing.id])
        // One started from a terminal is not the runner's to open again.
        const terminal = await earlier('routes-earlier-terminal', { modelCatalogLaunch: true, modelRelay: true })
        ;((terminal.agentState ?? {}) as { startingMode?: string }).startingMode = 'pty'
        await engine.sendMessage(terminal.id, { text: 'from a terminal', localId: 'local-earlier-4' })
        expect(stopped).toEqual([idle.id, writing.id])
        expect(own(terminal.id)[2]).toBe('active')

        // A machine whose runner is a new code identity with every build (no certificate behind it): a process it starts may
        // wait for a permission someone has to give by hand, so nothing is ended — until a process of the installed build has
        // come up anywhere on that machine, which says whatever macOS asked was answered (the permission is the code
        // identity's, for the machine, not one folder's — 2026-12-10 audit).
        machines.machineCache.getMachine('m-work')!.metadata!.capabilities = [...BESIDE]
        // No process of the installed build is up on that machine (the one that ran there is gone).
        ;(engine.getSession(current.id) as { active: boolean }).active = false
        const unsigned = await earlier('routes-earlier-unsigned')
        // ... and its folder says nothing of it: a session in another part of the home is unlocked by it all the same.
        ;(engine.getSession(unsigned.id) as { metadata: { path?: string } }).metadata.path = '/Users/owner/Desktop/project'
        // Its list stays the one its running process can be given — the other gateway's model is not on it — since that is
        // the process a pick goes to.
        expect((await engine.listDshModelsForSession(unsigned.id)).availableModels!.some((row) => row.sourceId === gxId)).toBe(false)
        await engine.applySessionConfig(unsigned.id, { model: dshModelValue(gxRoute, 'gpt-x') })
        // Dealt with as before: the plan its running process can take is pushed to that process, and nothing is ended.
        expect(stopped).toEqual([idle.id, writing.id])
        expect(own(unsigned.id)).toEqual([dshModelValue(gxRoute, 'gpt-x'), gxId, 'active', '-'])
        // One comes up there: the list is the one of the process that comes, and the next pick replaces the process.
        ;(engine.getSession(current.id) as { active: boolean }).active = true
        expect((await engine.listDshModelsForSession(unsigned.id)).availableModels!.some((row) => row.sourceId === gxId)).toBe(true)
        await engine.applySessionConfig(unsigned.id, { model: dshModelValue(gxRoute, 'gpt-x') })
        expect(stopped).toEqual([idle.id, writing.id, unsigned.id])
        expect(own(unsigned.id)[2]).toBe('active')
        expect(dsId).not.toBe(homeId)

        // A pick that comes while a recycle is on its way for the session waits for it, and is still put on the process that
        // came: it is not dropped with the plan it was made for (2026-12-10 audit: a sweep could take the run between the
        // pick's look and its end, and the pick was then lost).
        const joined = await earlier('routes-earlier-joined')
        ;(engine.getSession(joined.id) as { active: boolean }).active = true
        const internals = engine as unknown as { inFlightDshRecycles: Map<string, Promise<boolean>> }
        let release: ((came: boolean) => void) | undefined
        const onItsWay = new Promise<boolean>((resolve) => { release = resolve })
        internals.inFlightDshRecycles.set(joined.id, onItsWay)
        const pick = engine.applySessionConfig(joined.id, { model: dshModelValue(gxRoute, 'gpt-x') })
        release!(true)
        await pick
        internals.inFlightDshRecycles.delete(joined.id)
        const appliedAfter = calls.configured.at(-1) as unknown as { config: { model: string } }
        expect(appliedAfter.config.model).toBe(dshModelValue(gxRoute, 'gpt-x'))
        expect(own(joined.id)).toEqual([dshModelValue(gxRoute, 'gpt-x'), gxId, 'active', '-'])

        // The other gateway under a name it had before (2026-12-10, live: a session opened again on a pick answered "no adapter
        // registered for provider" and its process went): dsh opens a session on the name it last ran on, and the hub's record of
        // the session's model has left that name with the pick. The process that comes is started with that name mounted too.
        ;(engine.getModelCatalog() as unknown as { catalog: { sources: Array<{ id: string; dshFormerIds?: string[] }> } }).catalog.sources.find((source) => source.id === gxId)!.dshFormerIds = ['src_0ldgx001']
        const renamed = await earlier('routes-earlier-renamed')
        await engine.applySessionConfig(renamed.id, { model: dshModelValue(gxRoute, 'gpt-x') })
        expect(stopped).toEqual([idle.id, writing.id, unsigned.id, renamed.id])
        const started = given.filter((call) => call.method === 'm-work:spawn-happy-session').at(-1)!
        expect(started.params.resumeSessionId).toBe('dsh-native-routes-earlier-renamed')
        expect(started.params.launch?.dsh?.routes).toEqual([
            expect.objectContaining({ route: gxRoute, sourceId: gxId }),
            expect.objectContaining({ route: 'berry-0ldgx001', sourceId: gxId }),
        ])
        expect(own(renamed.id)).toEqual([dshModelValue(gxRoute, 'gpt-x'), gxId, 'active', '-'])
    }, SLOW)

    it('does not offer a gateway through a machine whose runner is connected but of a build that cannot make the call for it, and says that machine needs an update', async () => {
        const h = setup([['m-work', machine('m-work')], ['m-home', machine('m-home')]])
        h.reports['m-home'] = homeReport()
        await h.service.collectMachine('m-work')
        await h.service.collectMachine('m-home')
        const catalog = (await stored(h))!
        const gptId = sourceOfRoute(catalog, 'gwA')!.id
        // With a runner of this build: the home machine can use that gateway through it.
        expect(accessTo(catalog, 'm-home', gptId, 'dsh', (id) => h.machines.get(id)?.active === true)).toEqual({ available: true })

        // The runner is swapped back for a build that cannot make calls for other machines (still connected):
        // the gateway is not offered to the home machine, greyed with that reason, and a pick of it is refused.
        h.machines.set('m-work', machine('m-work', OLD_RUNNER))
        const rows = (await h.service.listDshModels('m-home'))!.availableModels!
        expect(rows.filter((row) => row.sourceId === gptId).every((row) => row.available === false && row.unavailableReason === 'machine-old-runner')).toBe(true)
        expect(await h.service.planFor({ machineId: 'm-home', agent: 'dsh', model: dshModelValue(`berry-${gptId.slice(4)}`, 'gpt-6.1-sol'), sessionId: 's-2', purpose: 'switch' })).toMatchObject({ unavailable: { model: 'gpt-6.1-sol', reasonCode: 'machine-old-runner' } })
        const started = await h.service.planFor({ machineId: 'm-home', agent: 'dsh', model: dshModelValue(`berry-${gptId.slice(4)}`, 'gpt-6.1-sol'), sessionId: 's-3' })
        expect(started).toMatchObject({ launch: { dsh: { routes: [] } } })
        expect(started?.relay).toBeUndefined()
        // Its own gateway is still the home machine's own: nothing changes for it.
        expect(await h.service.planFor({ machineId: 'm-home', agent: 'dsh', model: null, sessionId: 's-4' })).toMatchObject({ ownGateway: true })

        // The runner of this build is back: so is the gateway.
        h.machines.set('m-work', machine('m-work'))
        expect((await h.service.listDshModels('m-home'))!.availableModels!.find((row) => row.sourceId === gptId && row.modelId.includes('"gpt-6.1-sol"'))).toMatchObject({ available: true })
    }, SLOW)

    it('a pick of another machine\'s gateway that comes right after the session opened waits for its process to say what it can do, instead of refusing it', async () => {
        const { dir, engine, calls } = make()
        await engine.getModelCatalog().collectMachine('m-work')
        await engine.getModelCatalog().collectMachine('m-home')
        const catalog = await read(dir)
        const shadowId = catalog.sources.find((source) => source.name === 'Gateway B')!.id
        const pick = dshModelValue(`berry-${shadowId.slice(4)}`, 'sonnet-x')
        // The session is active; its process has not said yet what it can do (it does so a moment after).
        const created = engine.getOrCreateSession('routes-just-opened', { path: '/tmp/project', host: 'm-home.local', flavor: 'dsh', machineId: 'm-home' }, { requests: {}, completedRequests: {} }, 'default')
        const stored = engine.getSession(created.id)!
        stored.active = true
        expect(stored.metadata?.capabilities).toBeUndefined()
        setTimeout(() => {
            const current = engine.getSession(created.id) as { metadata: { capabilities?: unknown } } | undefined
            if (current) current.metadata = { ...current.metadata, capabilities: { modelCatalogLaunch: true, modelRelay: true } }
        }, 300)

        const startedAt = Date.now()
        await engine.applySessionConfig(created.id, { model: pick })
        expect(Date.now() - startedAt).toBeGreaterThanOrEqual(250)
        const configured = calls.configured.at(-1)!
        expect(configured.config).toEqual({ model: pick })
        const extra = configured.extra as { respawn: boolean; launch: { dsh: { routes: Array<{ route: string; sourceId: string }> }; relay: { token: string; sources: string[] } } }
        expect(extra.respawn).toBe(true)
        expect(extra.launch.dsh.routes.find((route) => route.sourceId === shadowId)?.route).toBe(`berry-${shadowId.slice(4)}`)
        expect(extra.launch.relay.sources).toContain(shadowId)
        expect(engine.getSession(created.id)?.metadata?.modelSourceId).toBe(shadowId)
    }, SLOW)

    it('a pick that comes for a session whose process said it cannot is refused at once, not after the wait', async () => {
        const { dir, engine, calls } = make()
        await engine.getModelCatalog().collectMachine('m-work')
        await engine.getModelCatalog().collectMachine('m-home')
        const catalog = await read(dir)
        const shadowId = catalog.sources.find((source) => source.name === 'Gateway B')!.id
        const old = session(engine, 'routes-said-no', 'm-home', { modelCatalogLaunch: true })
        const startedAt = Date.now()
        await expect(engine.applySessionConfig(old.id, { model: dshModelValue(`berry-${shadowId.slice(4)}`, 'sonnet-x') })).rejects.toThrow('session-started-before-catalog')
        expect(Date.now() - startedAt).toBeLessThan(1000)
        expect(calls.configured).toHaveLength(0)
    }, SLOW)

    it('withdraws the token of a session when the session is deleted', async () => {
        const { dir, engine, calls } = make()
        await engine.getModelCatalog().collectMachine('m-work')
        await engine.getModelCatalog().collectMachine('m-home')
        const catalog = await read(dir)
        const shadowId = catalog.sources.find((source) => source.name === 'Gateway B')!.id
        const home = session(engine, 'routes-token', 'm-home', { modelCatalogLaunch: true, modelRelay: true })
        await engine.applySessionConfig(home.id, { model: dshModelValue(`berry-${shadowId.slice(4)}`, 'sonnet-x') })
        const token = ((calls.configured.at(-1)!.extra as { launch: { relay: { token: string } } }).launch.relay.token)
        const relay = engine.getModelRelay()!
        const call = () => relay.call(new Request(`https://hub.example.com/cli/model-call/dsh/${shadowId}/v1/messages`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: '{}' }), 'dsh', shadowId, '/v1/messages')
        // Known to the relay while the session lives (nothing holds the key online here, so that is what it says).
        expect((await call()).status).toBe(503)
        // The session is over (archived, or ended and inactive): its token is withdrawn with it.
        ;(engine.getSession(home.id) as { active: boolean }).active = false
        await engine.deleteSession(home.id)
        const after = await call()
        expect(after.status).toBe(401)
        expect(await after.json()).toMatchObject({ error: { message: 'not a token of any live session' } })
    }, SLOW)

    it('starts a new session on the home machine, for a session of the hub, with those gateways as routes and a token; on the machine with routes as it always did', async () => {
        const { dir, engine, gateway } = make()
        await engine.getModelCatalog().collectMachine('m-work')
        await engine.getModelCatalog().collectMachine('m-home')
        const catalog = await read(dir)
        const given: Array<{ method: string; params: { agent?: string; launch?: { dsh?: { own?: unknown; routes: Array<{ route: string; keyHere: boolean }> }; relay?: { token: string; sources: string[] } } } }> = []
        ;(gateway.rpcGateway as unknown as { rpcCall: (method: string, params: unknown) => Promise<unknown> }).rpcCall = (async (method: string, params: unknown) => {
            given.push({ method, params: params as never })
            return { type: 'success', sessionId: 'spawned' }
        }) as never
        // Started for a session of the hub (its id is what the token belongs to).
        await gateway.rpcGateway.spawnSession('m-home', '/tmp/project', 'dsh', undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, 'routes-spawned')
        const onHome = given.find((call) => call.method === 'm-home:spawn-happy-session')!.params.launch!
        expect(onHome.dsh!.routes.map((route) => route.route)).toEqual(GATEWAYS.map((routeId) => `berry-${catalog.machines['m-work']!.dsh!.ownRoutes!.find((route) => route.routeId === routeId)!.sourceId!.slice(4)}`))
        expect(onHome.dsh!.routes.every((route) => route.keyHere === false)).toBe(true)
        expect(onHome.dsh!.own).toBeDefined()
        expect(onHome.relay!.sources).toEqual(onHome.dsh!.routes.map((route) => catalog.sources.find((source) => `berry-${source.id.slice(4)}` === route.route)!.id))
        expect(onHome.relay!.token.length).toBeGreaterThanOrEqual(16)
        // The machine with routes: nothing of the catalog, as before.
        await gateway.rpcGateway.spawnSession('m-work', '/tmp/project', 'dsh', undefined)
        expect(given.find((call) => call.method === 'm-work:spawn-happy-session')!.params.launch).toBeUndefined()
        expect(JSON.stringify(onHome)).not.toMatch(/"apiKey"/)
    }, SLOW)

    it('quietly recycles long-idle outdated dsh sessions one by one when the runner upgrades, respecting cooldown, pty/busy guards and per-build limits', async () => {
        const { store, engine, gateway } = make()
        const machines = engine as unknown as { machineCache: { getMachine(machineId: string): Machine } }
        const machine = machines.machineCache.getMachine('m-work')!
        machine.metadata!.capabilities = [...BESIDE, MACHINE_CAPABILITIES.StableProcessIdentity]
        machine.metadata!.startedCliMtimeMs = 200
        machine.metadata!.installedCliMtimeMs = 200
        await engine.getModelCatalog().collectMachine('m-work')

        const stopped: string[] = []
        gateway.rpcGateway.stopRunnerSession = (async (_machineId: string, target: string) => { stopped.push(target); return 'stopped' as const }) as never
        const spawned: Array<{ sessionId?: string; resumeSessionId?: string }> = []
        ;(gateway.rpcGateway as unknown as { rpcCall: (method: string, params: unknown) => Promise<unknown> }).rpcCall = (async (method: string, params: unknown) => {
            if (method === 'm-work:spawn-happy-session') {
                spawned.push(params as { sessionId?: string; resumeSessionId?: string })
            }
            return { type: 'success', sessionId: (params as { sessionId?: string }).sessionId ?? 'spawned' }
        }) as never
        engine.forceStopWaits.settleMs = 5
        engine.forceStopWaits.socketLeaveMs = 50
        ;(engine as unknown as { waitForSessionActive: (sessionId: string) => Promise<boolean> }).waitForSessionActive = async () => true
        const cache = engine as unknown as { sessionCache: { refreshSession(sessionId: string): unknown } }

        const makeDsh = (key: string, opts: { startedCliMtimeMs?: number; idleMsAgo: number; pty?: boolean; thinking?: boolean }) => {
            const created = engine.getOrCreateSession(key, {
                path: '/tmp/project',
                host: 'm-work.local',
                flavor: 'dsh',
                machineId: 'm-work',
                startedBy: 'runner',
                ...(opts.startedCliMtimeMs === undefined ? {} : { startedCliMtimeMs: opts.startedCliMtimeMs }),
                capabilities: { modelCatalogLaunch: true, modelRelay: true, modelCatalogRoutes: true },
            }, { requests: {}, completedRequests: {}, ...(opts.pty ? { startingMode: 'pty' } : {}) }, 'default')
            const row = engine.getSession(created.id)!
            expect(row.metadata?.startedCliMtimeMs).toBe(opts.startedCliMtimeMs)
            store.sessions.updateSessionMetadata(row.id, { ...row.metadata!, dshSessionId: `dsh-${key}`, hostPid: 4242, hostStartMarker: 'Thu Dec 10 01:00:00 2026' }, row.metadataVersion, 'default')
            cache.sessionCache.refreshSession(row.id)
            const live = engine.getSession(row.id)!
            ;(live as { active: boolean; updatedAt: number; thinking: boolean; thinkingAt: number }).active = true
            // Seen with nothing going on since then, by the sweep's own account.
            ;(engine as unknown as { dshIdleSince: Map<string, number> }).dshIdleSince.set(row.id, now - opts.idleMsAgo)
            ;(live as { updatedAt: number }).updatedAt = now - opts.idleMsAgo
            ;(live as { thinkingAt: number }).thinkingAt = now - opts.idleMsAgo
            if (opts.thinking) (live as { thinking: boolean }).thinking = true
            return live
        }

        let now = Date.now() + 1_000_000
        engine.idleDshRecycleConfig.minIdleMs = 120_000
        engine.idleDshRecycleConfig.cooldownMs = 15_000
        engine.idleDshRecycleConfig.now = () => now

        // Eligible sessions (oldest-idle first), plus excluded sessions (recently active, busy, pty, already current).
        // A session that says nothing of its build was started by a wrapper from before the field existed: of an earlier build.
        const oldestIdle = makeDsh('idle-oldest', { startedCliMtimeMs: 100, idleMsAgo: 300_000 })
        const newerIdle = makeDsh('idle-newer', { idleMsAgo: 240_000 })
        const legacyIdle = makeDsh('idle-legacy', { idleMsAgo: 180_000 })
        makeDsh('idle-too-fresh', { startedCliMtimeMs: 100, idleMsAgo: 30_000 })
        makeDsh('idle-busy', { startedCliMtimeMs: 100, idleMsAgo: 300_000, thinking: true })
        makeDsh('idle-pty', { startedCliMtimeMs: 100, idleMsAgo: 300_000, pty: true })
        makeDsh('idle-current', { startedCliMtimeMs: 200, idleMsAgo: 300_000 })

        // A machine whose runner says nothing of its build: nothing is compared, nothing is opened again.
        const runnerMtime = machine.metadata!.startedCliMtimeMs
        machine.metadata!.startedCliMtimeMs = undefined
        expect(await engine.sweepIdleDshRecycles()).toBe(false)
        // A build is installed that the runner has not taken yet: that runner still starts the build it runs.
        machine.metadata!.startedCliMtimeMs = runnerMtime
        machine.metadata!.installedCliMtimeMs = 999
        expect(await engine.sweepIdleDshRecycles()).toBe(false)
        machine.metadata!.installedCliMtimeMs = 200
        expect(stopped).toEqual([])

        // First sweep recycles ONLY the longest-idle eligible session (one per cooldown window).
        expect(await engine.sweepIdleDshRecycles()).toBe(true)
        expect(stopped).toEqual([oldestIdle.id])
        expect(spawned).toEqual([expect.objectContaining({ sessionId: oldestIdle.id, resumeSessionId: 'dsh-idle-oldest' })])

        // Simulate the resumed session coming back on the new binary mtime.
        ;(engine.getSession(oldestIdle.id) as { active: boolean; metadata: { startedCliMtimeMs?: number } }).active = true
        engine.getSession(oldestIdle.id)!.metadata!.startedCliMtimeMs = 200

        // Immediate sweep inside cooldown does nothing (prevents stampede).
        now += 5_000
        expect(await engine.sweepIdleDshRecycles()).toBe(false)
        expect(stopped).toEqual([oldestIdle.id])

        // After cooldown elapses, the next eligible session is recycled — the one that says nothing of its build too.
        now += 15_000
        expect(await engine.sweepIdleDshRecycles()).toBe(true)
        expect(stopped).toEqual([oldestIdle.id, newerIdle.id])
        ;(engine.getSession(newerIdle.id) as { active: boolean; metadata: { startedCliMtimeMs?: number } }).active = true
        engine.getSession(newerIdle.id)!.metadata!.startedCliMtimeMs = 200
        now += 15_000
        expect(await engine.sweepIdleDshRecycles()).toBe(true)
        expect(stopped).toEqual([oldestIdle.id, newerIdle.id, legacyIdle.id])
        // It came back on a wrapper that still says nothing (a runner of the build before): not opened again for this build.
        ;(engine.getSession(legacyIdle.id) as { active: boolean }).active = true
        now += 15_000
        expect(await engine.sweepIdleDshRecycles()).toBe(false)
        expect(stopped).toEqual([oldestIdle.id, newerIdle.id, legacyIdle.id])

        // When the runner upgrades AGAIN to mtime 300, previously recycled sessions become eligible once more.
        machine.metadata!.startedCliMtimeMs = 300
        machine.metadata!.installedCliMtimeMs = 300
        now += 300_000
        expect(await engine.sweepIdleDshRecycles()).toBe(true)
        expect(stopped).toHaveLength(4)

        // On an ad-hoc machine (without StableProcessIdentity), background recycle holds off until
        // a current-build session is already live in the same home area.
        machine.metadata!.capabilities = [...BESIDE]
        machine.metadata!.startedCliMtimeMs = 400
        machine.metadata!.installedCliMtimeMs = 400
        now += 300_000
        expect(await engine.sweepIdleDshRecycles()).toBe(false)
        expect(stopped).toHaveLength(4)

        machine.metadata!.capabilities = [...BESIDE, MACHINE_CAPABILITIES.StableProcessIdentity]
        machine.metadata!.startedCliMtimeMs = 500
        machine.metadata!.installedCliMtimeMs = 500
        now += 300_000
        // Every session left from above is of an earlier build again, and is opened again for this one first.
        for (let round = 0; round < 12; round++) {
            now += 15_000
            if (!(await engine.sweepIdleDshRecycles())) break
        }
        const stoppedBefore = stopped.length
        expect(await engine.sweepIdleDshRecycles()).toBe(false)

        // Not in the first minute after the hub's start: the sessions' processes are still coming back to it.
        engine.idleDshRecycleConfig.notBefore = now + 1
        const atStart = makeDsh('idle-at-start', { startedCliMtimeMs: 200, idleMsAgo: 300_000 })
        expect(await engine.sweepIdleDshRecycles()).toBe(false)
        expect(stopped).toHaveLength(stoppedBefore)
        engine.idleDshRecycleConfig.notBefore = 0
        // (It is looked at by the next sweep otherwise, being the longest idle: of the build now.)
        engine.getSession(atStart.id)!.metadata!.startedCliMtimeMs = 500

        // The runner answers "still alive" by the session's id although the process went (2026-12-10, live): asked by the
        // number of the process the hub has on record, it says that one is gone — and the session is opened again.
        const stillAlive = makeDsh('idle-still-alive', { startedCliMtimeMs: 200, idleMsAgo: 300_000 })
        const rpc = gateway.rpcGateway as unknown as { stopRunnerSession: (machineId: string, target: string, opts?: unknown) => Promise<unknown> }
        const answerBySession = rpc.stopRunnerSession
        const asked: string[] = []
        rpc.stopRunnerSession = (async (_machineId: string, target: string) => {
            asked.push(target)
            return target.startsWith('PID-') ? 'already_gone' : 'still_alive'
        }) as never
        now += 15_000
        expect(await engine.sweepIdleDshRecycles()).toBe(true)
        expect(asked).toEqual([stillAlive.id, 'PID-4242'])
        expect(spawned).toContainEqual(expect.objectContaining({ sessionId: stillAlive.id, resumeSessionId: 'dsh-idle-still-alive' }))
        rpc.stopRunnerSession = answerBySession

        // A report of life that comes in after the process was ended (the last of its connection, handled before its going
        // was) does not keep the row running with no process behind it: the session is opened again all the same.
        const lateAlive = makeDsh('idle-late-alive', { startedCliMtimeMs: 200, idleMsAgo: 300_000 })
        const sockets = engine as unknown as { messageService: { hasCliSocket(id: string): boolean } }
        const hasCliSocket = sockets.messageService.hasCliSocket
        let socketGone = false
        sockets.messageService.hasCliSocket = (id) => id === lateAlive.id && !socketGone
        rpc.stopRunnerSession = (async (_machineId: string, target: string) => {
            stopped.push(target)
            setTimeout(() => {
                engine.handleSessionAlive({ sid: lateAlive.id, time: Date.now(), thinking: false })
                socketGone = true
            }, 5)
            return 'stopped'
        }) as never
        now += 15_000
        expect(await engine.sweepIdleDshRecycles()).toBe(true)
        expect(stopped).toContain(lateAlive.id)
        sockets.messageService.hasCliSocket = hasCliSocket
        rpc.stopRunnerSession = answerBySession
        // Had the row been left running with no process, it would have been taken for one: no process is started for it then.
        expect(spawned).toContainEqual(expect.objectContaining({ sessionId: lateAlive.id, resumeSessionId: 'dsh-idle-late-alive' }))

        // A sweep is not waited on for ever: one whose work does not come back is let go of, and the next sweep goes on.
        makeDsh('idle-never-answers', { startedCliMtimeMs: 200, idleMsAgo: 400_000 })
        rpc.stopRunnerSession = (() => new Promise<never>(() => undefined)) as never
        engine.idleDshRecycleConfig.sweepTimeoutMs = 60
        now += 15_000
        const startedAt = Date.now()
        expect(await engine.sweepIdleDshRecycles()).toBe(false)
        expect(Date.now() - startedAt).toBeLessThan(5_000)
        rpc.stopRunnerSession = answerBySession
        engine.idleDshRecycleConfig.sweepTimeoutMs = 90_000
        const after = makeDsh('idle-after-the-stuck-one', { startedCliMtimeMs: 200, idleMsAgo: 300_000 })
        now += 15_000
        expect(await engine.sweepIdleDshRecycles()).toBe(true)
        expect(spawned).toContainEqual(expect.objectContaining({ sessionId: after.id, resumeSessionId: 'dsh-idle-after-the-stuck-one' }))

        // How long a session has been idle is not read off its keepalives (they come every ten seconds, idle or not): a session
        // heard of this moment is long idle all the same, and one whose turn ended just now is not — though its row says
        // nothing changed for hours.
        machine.metadata!.startedCliMtimeMs = 600
        machine.metadata!.installedCliMtimeMs = 600
        now += 15_000
        const idleSince = (engine as unknown as { dshIdleSince: Map<string, number> }).dshIdleSince
        // (The others are of this build now, so that these two are the ones in question.)
        type SeenRow = { id: string; metadata?: { flavor?: string; startedCliMtimeMs?: number } }
        const seenRows = (engine as unknown as { sessionCache: { getSessions(): SeenRow[] } }).sessionCache
        for (const other of seenRows.getSessions()) {
            if (other.metadata?.flavor === 'dsh') other.metadata!.startedCliMtimeMs = 600
        }
        const heardOfNow = makeDsh('idle-heard-of-now', { startedCliMtimeMs: 200, idleMsAgo: 300_000 })
        ;(engine.getSession(heardOfNow.id) as { thinkingAt: number }).thinkingAt = now
        const justIdle = makeDsh('idle-just-now', { startedCliMtimeMs: 200, idleMsAgo: 300_000 })
        idleSince.set(justIdle.id, now - 10_000)
        expect(await engine.sweepIdleDshRecycles()).toBe(true)
        expect(stopped.at(-1)).toBe(heardOfNow.id)
        expect(spawned).toContainEqual(expect.objectContaining({ sessionId: heardOfNow.id, resumeSessionId: 'dsh-idle-heard-of-now' }))
        now += 15_000
        expect(await engine.sweepIdleDshRecycles()).toBe(false)
        now += 130_000
        expect(await engine.sweepIdleDshRecycles()).toBe(true)
        expect(stopped.at(-1)).toBe(justIdle.id)

        // A session with a job running is never touched (the live hub's d1136dbe holds one); once that job is done, it is.
        const ofBuild = (build: number) => {
            machine.metadata!.startedCliMtimeMs = build
            machine.metadata!.installedCliMtimeMs = build
            for (const other of seenRows.getSessions()) {
                if (other.metadata?.flavor === 'dsh') other.metadata!.startedCliMtimeMs = build
            }
        }
        ofBuild(700)
        const busy = makeDsh('idle-with-a-job', { startedCliMtimeMs: 200, idleMsAgo: 300_000 })
        store.sessionJobs.upsert(busy.id, 'hub.py', { label: 'hub.py', status: 'running' })
        cache.sessionCache.refreshSession(busy.id)
        ;(engine.getSession(busy.id) as { active: boolean }).active = true
        now += 15_000
        expect(await engine.sweepIdleDshRecycles()).toBe(false)
        expect(stopped).not.toContain(busy.id)
        // The supervisor's own terminal write: it names the generation the row carries, which is
        // what lets a live meter be ended (`upsertSessionJob`'s liveness guard).
        store.sessionJobs.upsert(busy.id, 'hub.py', {
            label: 'hub.py',
            status: 'completed',
            runId: store.sessionJobs.get(busy.id, 'hub.py')!.runId,
        })
        cache.sessionCache.refreshSession(busy.id)
        ;(engine.getSession(busy.id) as { active: boolean }).active = true
        idleSince.set(busy.id, now)
        now += 130_000
        expect(await engine.sweepIdleDshRecycles()).toBe(true)
        expect(stopped).toContain(busy.id)

        // An attempt that did not come off is taken back, and tried again after a while — not on the next look, and not never.
        ofBuild(800)
        const flaky = makeDsh('idle-the-runner-would-not-end', { startedCliMtimeMs: 200, idleMsAgo: 300_000 })
        gateway.rpcGateway.stopRunnerSession = (async (_machineId: string, target: string) => { stopped.push(target); return 'still_alive' as const }) as never
        now += 15_000
        expect(await engine.sweepIdleDshRecycles()).toBe(false)
        const askedAtFirstTry = stopped.filter((target) => target === flaky.id).length
        expect(askedAtFirstTry).toBe(1)
        // Inside the wait it now owes: not asked again.
        now += 20_000
        expect(await engine.sweepIdleDshRecycles()).toBe(false)
        expect(stopped.filter((target) => target === flaky.id)).toHaveLength(askedAtFirstTry)
        // Once the wait is over and the runner can end it, it is opened again like any other.
        gateway.rpcGateway.stopRunnerSession = (async (_machineId: string, target: string) => { stopped.push(target); return 'stopped' as const }) as never
        now += 6 * 60_000
        expect(await engine.sweepIdleDshRecycles()).toBe(true)
        expect(spawned).toContainEqual(expect.objectContaining({ sessionId: flaky.id, resumeSessionId: 'dsh-idle-the-runner-would-not-end' }))

        // A session the owner is stopping is theirs: not ended and opened again under them.
        ofBuild(900)
        const stopping = makeDsh('idle-being-stopped', { startedCliMtimeMs: 200, idleMsAgo: 300_000 })
        const stops = engine as unknown as { stops: { stopping: Map<string, unknown> } }
        stops.stops.stopping.set(stopping.id, { askedAt: 0, processEnded: false, resumed: false, reportedEnd: false })
        now += 15_000
        expect(await engine.sweepIdleDshRecycles()).toBe(false)
        expect(stopped).not.toContain(stopping.id)
        stops.stops.stopping.delete(stopping.id)
        now += 15_000
        expect(await engine.sweepIdleDshRecycles()).toBe(true)
        expect(stopped).toContain(stopping.id)

        // A process reported gone while the session's own connection is still here is left as it is: a second wrapper on one
        // dsh session is worse than a session left on the old build.
        ofBuild(1000)
        const stillConnected = makeDsh('idle-still-connected', { startedCliMtimeMs: 200, idleMsAgo: 300_000 })
        sockets.messageService.hasCliSocket = (id) => id === stillConnected.id
        now += 15_000
        expect(await engine.sweepIdleDshRecycles()).toBe(false)
        expect(spawned.filter((call) => call.sessionId === stillConnected.id)).toHaveLength(0)
        sockets.messageService.hasCliSocket = hasCliSocket

        // A session put away is not opened again.
        ofBuild(1100)
        const putAway = makeDsh('idle-put-away', { startedCliMtimeMs: 200, idleMsAgo: 300_000 })
        const row = engine.getSession(putAway.id)!
        store.sessions.updateSessionMetadata(row.id, { ...row.metadata!, lifecycleState: 'archived' }, row.metadataVersion, 'default')
        cache.sessionCache.refreshSession(row.id)
        ;(engine.getSession(putAway.id) as { active: boolean }).active = true
        now += 15_000
        expect(await engine.sweepIdleDshRecycles()).toBe(false)
        expect(stopped).not.toContain(putAway.id)

        // The switch the hub's environment holds stops the sweep without a build (the tick starts it as a job of its own: give it a turn).
        // On the instance, not the class: every engine of this process shares the prototype, and another engine's tick
        // would be counted here (CI saw three calls for one tick).
        const sweep = spyOn(engine as unknown as { sweepIdleDshRecycles(): Promise<boolean> }, 'sweepIdleDshRecycles')
        const tick = () => (engine as unknown as { sweepIdleDshRecycleFromTick(): void }).sweepIdleDshRecycleFromTick()
        const turn = () => new Promise((resolve) => setTimeout(resolve, 20))
        // (The engine of this suite was stopped at the start; the tick only starts its job while it runs.)
        const stoppedFlag = engine as unknown as { stopped: boolean }
        stoppedFlag.stopped = false
        process.env.BERRY_DSH_IDLE_RECYCLE = 'off'
        const before = sweep.mock.calls.length
        tick()
        await turn()
        expect(sweep.mock.calls.length).toBe(before)
        delete process.env.BERRY_DSH_IDLE_RECYCLE
        tick()
        await turn()
        // Counted from here: another engine of this process may have ticked since the spy went on (it is the class's).
        expect(sweep.mock.calls.length).toBe(before + 1)
        stoppedFlag.stopped = true
        sweep.mockRestore()
    }, SLOW)
})
