import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MACHINE_CAPABILITIES } from '@berry/protocol'
import { dshModelValue, type CollectModelSetupV2Response, type ModelLaunchPlan, type ProbeModelSourcesRequest } from '@berry/protocol/modelCatalog'
import { __resetSettingsReadCacheForTests, getSettingsFile } from '../config/settings'
import { readModelCatalog } from '../config/modelCatalog'
import { ModelRelayService } from '../relay/modelRelay'
import { RpcRegistry } from '../socket/rpcRegistry'
import { Store } from '../store'
import { ModelUnavailableError } from './modelCatalogService'
import type { RpcGateway } from './rpcGateway'
import { SyncEngine } from './syncEngine'

const HOME = 'https://home.example.com'
const WORK = 'https://work.example.com'
/** Runners of this build: they say whether they read a key, never what it is. */
const report: CollectModelSetupV2Response = {
    claude: { status: 'managed', baseUrl: HOME, authEnvName: 'ANTHROPIC_AUTH_TOKEN', hasKey: true, seats: { ANTHROPIC_MODEL: 'glm-5.4[1m]', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'glm-5.3-flash[1m]' } },
    dsh: { status: 'managed', baseUrl: HOME, hasKey: true, defaultModelId: 'glm-5.3', models: [{ id: 'glm-5.3' }] },
}
const workReport: CollectModelSetupV2Response = {
    claude: { status: 'managed', baseUrl: WORK, authEnvName: 'ANTHROPIC_AUTH_TOKEN', hasKey: true, seats: { ANTHROPIC_MODEL: 'qwen4-max' } },
    dsh: { status: 'managed', baseUrl: WORK, hasKey: true, defaultModelId: 'qwen4-max', models: [{ id: 'qwen4-max' }] },
}
const RELAY_RUNNER = [MACHINE_CAPABILITIES.ModelCatalog, MACHINE_CAPABILITIES.ModelRelay]
/** A runner of the build before: it can be asked for its machine, but its answer would hold keys, so the hub does not ask. */
const OLD_RUNNER = [MACHINE_CAPABILITIES.ModelCatalog, MACHINE_CAPABILITIES.AgentModelConfig]
const WRAPPER_OF_THIS_BUILD = { modelCatalogLaunch: true, modelRelay: true }

/**
 * The catalog as the hub's engine uses it: a runner registers, is read, its
 * pickers are answered by the hub, and a model picked from the list reaches the
 * session as a launch plan without a key in it; a gateway whose key is on
 * another machine comes with a token for the hub's entry.
 */
describe('SyncEngine with the model catalog', () => {
    const dirs: string[] = []
    beforeEach(() => { __resetSettingsReadCacheForTests() })
    afterEach(() => {
        __resetSettingsReadCacheForTests()
        while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
    })

    function make() {
        const dir = mkdtempSync(join(tmpdir(), 'berry-model-catalog-engine-'))
        dirs.push(dir)
        const store = new Store(':memory:')
        const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
        engine.stop()
        engine.setSettingsDataDirForTests(dir)
        engine.setModelRelay(new ModelRelayService({ dataDir: dir }))
        const gateway = engine as unknown as { rpcGateway: RpcGateway }
        const calls = { listed: 0, configured: [] as Array<{ config: unknown; extra: unknown }> }
        gateway.rpcGateway.collectModelSetup = async (machineId: string) => structuredClone(machineId === 'm-work' ? workReport : report) as never
        gateway.rpcGateway.probeModelSources = async (_machineId: string, request: ProbeModelSourcesRequest) => ({
            results: request.sources.map((source) => ({
                id: source.id,
                claude: { state: 'reachable', reasonCode: 'ok' },
                dsh: { state: 'reachable', reasonCode: 'ok' },
            })),
        }) as never
        gateway.rpcGateway.listClaudeModelsForMachine = (async () => {
            calls.listed += 1
            return { success: true, availableModels: [{ value: 'opus' }] }
        }) as never
        gateway.rpcGateway.listDshModelsForSession = (async () => ({
            success: true,
            effortOptions: [{ value: 'high', name: 'High' }],
            currentEffortId: 'high',
        })) as never
        gateway.rpcGateway.requestSessionConfig = (async (_sessionId: string, config: unknown, extra: unknown) => {
            calls.configured.push({ config, extra })
            return { applied: { model: (config as { model?: unknown }).model } }
        }) as never
        const addMachine = (machineId: string, capabilities: string[]): void => {
            store.machines.getOrCreateMachine(machineId, { host: `${machineId}.local`, platform: 'darwin', happyCliVersion: '0.36.7', displayName: machineId, workspaceRoots: ['/tmp'], capabilities }, null, 'default')
            engine.handleMachineAlive({ machineId, time: Date.now() })
        }
        addMachine('m-home', RELAY_RUNNER)
        const session = (key: string, machineId: string, flavor: 'claude' | 'dsh', capabilities: Record<string, boolean>) => {
            const created = engine.getOrCreateSession(key, { path: '/tmp/project', host: `${machineId}.local`, flavor, machineId, capabilities }, { requests: {}, completedRequests: {} }, 'default')
            ;(engine.getSession(created.id) as { active: boolean }).active = true
            return engine.getSession(created.id)!
        }
        const sourceAt = async (baseUrl: string): Promise<string> => (await readModelCatalog(dir))!.sources.find((source) => source.baseUrl === baseUrl)!.id
        return { dir, store, engine, gateway, calls, addMachine, session, sourceAt }
    }

    it('answers a machine\'s pickers from the catalog once it was read, without asking the runner', async () => {
        const { dir, engine, calls } = make()
        // Not read yet: the runner is asked as before.
        expect(await engine.listClaudeModelsForMachine('m-home')).toEqual({ success: true, availableModels: [{ value: 'opus' }] })
        expect(calls.listed).toBe(1)

        await engine.getModelCatalog().collectMachine('m-home')
        const stored = await readModelCatalog(dir)
        const homeId = stored?.sources[0]?.id ?? ''
        // It is on disk, under the hub's other secrets, with no key in it: the machine's record says it holds the gateway's.
        expect(stored?.sources[0]?.claude).toEqual({ authEnvName: 'ANTHROPIC_AUTH_TOKEN', context1m: true, fastModel: 'glm-5.3-flash' })
        expect(stored?.machines['m-home']?.claude?.ownSourceId).toBe(homeId)
        expect(readFileSync(getSettingsFile(dir), 'utf8')).not.toMatch(/"apiKey"/)

        const claude = await engine.listClaudeModelsForMachine('m-home')
        expect(claude.catalogRevision).toBe(stored?.revision)
        expect((claude.availableModels ?? []).map((row) => [row.value, row.available ?? true])).toEqual([
            ['default', true],
            [`${homeId}:glm-5.4[1m]`, true],
            [`${homeId}:glm-5.3-flash[1m]`, true],
        ])
        expect(calls.listed).toBe(1)
        const dsh = await engine.listDshModelsForMachine('m-home')
        expect(dsh.availableModels?.map((row) => row.modelId)).toEqual([dshModelValue('deepseek-official', 'glm-5.3')])
    })

    it('moves a session to a model of its machine\'s own gateway: the agent gets its own model string and a plan with no key in it, and the session remembers the gateway', async () => {
        const { store, engine, calls, session, sourceAt } = make()
        await engine.getModelCatalog().collectMachine('m-home')
        const homeId = await sourceAt(HOME)

        const active = session('catalog-claude', 'm-home', 'claude', WRAPPER_OF_THIS_BUILD)
        await engine.applySessionConfig(active.id, { model: `${homeId}:glm-5.4[1m]` })
        expect(calls.configured).toHaveLength(1)
        expect(calls.configured[0]?.config).toEqual({ model: 'glm-5.4[1m]' })
        const extra = calls.configured[0]?.extra as { respawn: boolean; launch: ModelLaunchPlan }
        expect(extra.respawn).toBe(true)
        expect(extra.launch.claude).toMatchObject({
            sourceId: homeId,
            baseUrl: HOME,
            keyHere: true,
            env: { ANTHROPIC_MODEL: 'glm-5.4[1m]', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'glm-5.3-flash[1m]' },
        })
        // The runner has the key and adds the address: neither is in the plan, and no token is needed for the machine's own gateway.
        expect(extra.launch.claude?.env).not.toHaveProperty('ANTHROPIC_BASE_URL')
        expect(extra.launch.claude?.env).not.toHaveProperty('ANTHROPIC_AUTH_TOKEN')
        expect(extra.launch.relay).toBeUndefined()

        const after = engine.getSession(active.id)
        expect(after?.model).toBe('glm-5.4[1m]')
        expect(after?.metadata?.modelSourceId).toBe(homeId)
        // Survives a hub restart.
        const restarted = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
        restarted.stop()
        expect(restarted.getSession(active.id)?.metadata?.modelSourceId).toBe(homeId)
    })

    it('lets a session reach another machine\'s gateway through the hub: the plan names it with its key elsewhere, and carries a token the relay knows', async () => {
        const { engine, calls, addMachine, session, sourceAt } = make()
        await engine.getModelCatalog().collectMachine('m-home')
        addMachine('m-work', RELAY_RUNNER)
        await engine.getModelCatalog().collectMachine('m-work')
        const workId = await sourceAt(WORK)

        const active = session('catalog-relayed', 'm-home', 'claude', WRAPPER_OF_THIS_BUILD)
        await engine.applySessionConfig(active.id, { model: `${workId}:qwen4-max` })
        expect(calls.configured).toHaveLength(1)
        expect(calls.configured[0]?.config).toEqual({ model: 'qwen4-max' })
        const extra = calls.configured[0]?.extra as { respawn: boolean; launch: ModelLaunchPlan }
        expect(extra.launch.claude).toMatchObject({ sourceId: workId, baseUrl: WORK, keyHere: false, env: { ANTHROPIC_MODEL: 'qwen4-max' } })
        expect(extra.launch.relay).toEqual({ token: expect.stringMatching(/^[A-Za-z0-9_-]{16,}$/), sources: [workId] })
        expect(JSON.stringify(extra)).not.toMatch(/"apiKey"/)
        expect(engine.getSession(active.id)?.metadata?.modelSourceId).toBe(workId)

        // The token is the relay's to check: with it the call is one of a live session (nothing holds the key online here, so that is what the entry says).
        const token = extra.launch.relay!.token
        const answer = await engine.getModelRelay()!.call(new Request(`https://hub.example.com/cli/model-call/claude/${workId}/v1/messages`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: '{}' }), 'claude', workId, '/v1/messages')
        expect(answer.status).toBe(503)
        const refused = await engine.getModelRelay()!.call(new Request(`https://hub.example.com/cli/model-call/claude/${workId}/v1/messages`, { method: 'POST', headers: { authorization: 'Bearer not-a-token-anyone-was-given' }, body: '{}' }), 'claude', workId, '/v1/messages')
        expect(refused.status).toBe(401)
    })

    it('refuses a model whose gateway\'s key holder is offline, and tells the runner nothing; once it is back the pick goes through', async () => {
        const { engine, calls, addMachine, session, sourceAt } = make()
        await engine.getModelCatalog().collectMachine('m-home')
        addMachine('m-work', RELAY_RUNNER)
        await engine.getModelCatalog().collectMachine('m-work')
        // The company machine went away.
        ;(engine as unknown as { machineCache: { expireInactive: (now: number) => void } }).machineCache.expireInactive(Date.now() + 61_000)
        expect((await engine.getModelCatalog().status()).machines.find((row) => row.machineId === 'm-work')?.online).toBe(false)
        const workId = await sourceAt(WORK)

        const active = session('catalog-refused', 'm-home', 'claude', WRAPPER_OF_THIS_BUILD)
        await expect(engine.applySessionConfig(active.id, { model: `${workId}:qwen4-max` })).rejects.toMatchObject({ reasonCode: 'machine-offline' })
        expect(calls.configured).toHaveLength(0)
        // The company gateway's models are greyed out on the home machine, saying why.
        const claude = await engine.listClaudeModelsForMachine('m-home')
        const greyed = claude.availableModels?.filter((row) => row.sourceId === workId)
        expect(greyed?.length).toBeGreaterThan(0)
        expect(greyed?.every((row) => row.available === false && row.unavailableReason === 'machine-offline')).toBe(true)

        // The same for dsh: a route whose key holder is offline is refused, and the runner is told nothing.
        const dshActive = session('catalog-refused-dsh', 'm-home', 'dsh', WRAPPER_OF_THIS_BUILD)
        const pick = dshModelValue(`berry-${workId.slice(4)}`, 'qwen4-max')
        await expect(engine.applySessionConfig(dshActive.id, { model: pick })).rejects.toBeInstanceOf(ModelUnavailableError)
        expect(calls.configured).toHaveLength(0)

        // The company machine is back: the same pick goes through, with a token for that gateway.
        engine.handleMachineAlive({ machineId: 'm-work', time: Date.now() })
        await engine.applySessionConfig(dshActive.id, { model: pick })
        const extra = calls.configured[0]?.extra as { launch: ModelLaunchPlan }
        expect(calls.configured[0]?.config).toEqual({ model: pick })
        expect(extra.launch.dsh?.routes.map((route) => [route.sourceId, route.keyHere])).toEqual([[workId, false]])
        expect(extra.launch.relay).toEqual({ token: expect.stringMatching(/^[A-Za-z0-9_-]{16,}$/), sources: [workId] })
    })

    it('keeps a dsh session\'s live reasoning efforts next to the catalog list', async () => {
        const { engine, calls, session, sourceAt } = make()
        await engine.getModelCatalog().collectMachine('m-home')
        const active = session('catalog-dsh', 'm-home', 'dsh', WRAPPER_OF_THIS_BUILD)
        const models = await engine.listDshModelsForSession(active.id)
        expect(models.catalogRevision).toBeDefined()
        expect(models.effortOptions).toEqual([{ value: 'high', name: 'High' }])
        expect(models.availableModels?.[0]?.modelId).toBe(dshModelValue('deepseek-official', 'glm-5.3'))
        // The session was never switched: nothing is marked as its current model.
        expect(models.availableModels?.[0]?.isCurrent).toBeUndefined()
        // The machine's own fixed route, as the machine has it: nothing to start, so nothing is sent for it.
        await engine.applySessionConfig(active.id, { model: dshModelValue('deepseek-official', 'glm-5.3') })
        expect(calls.configured[0]?.extra).toBeUndefined()
        expect(engine.getSession(active.id)?.metadata?.modelSourceId).toBe(await sourceAt(HOME))
    })

    it('leaves a runner that cannot be read exactly as it was', async () => {
        const { engine, calls, addMachine, session } = make()
        addMachine('m-old', OLD_RUNNER)
        expect(await engine.getModelCatalog().collectMachine('m-old')).toBe(false)
        expect((await engine.getModelCatalog().status()).machines.find((row) => row.machineId === 'm-old')).toMatchObject({ capable: false, claude: { status: 'old-runner' }, dsh: { status: 'old-runner' } })
        expect(await engine.listClaudeModelsForMachine('m-old')).toEqual({ success: true, availableModels: [{ value: 'opus' }] })
        const active = session('old-runner-session', 'm-old', 'claude', WRAPPER_OF_THIS_BUILD)
        await engine.applySessionConfig(active.id, { model: 'opus' })
        expect(calls.configured).toEqual([{ config: { model: 'opus' }, extra: undefined }])
    })

    it('leaves a session whose wrapper predates the relay on its machine\'s own gateway: its models switch with no plan, those of another gateway are refused', async () => {
        const { engine, gateway, calls, addMachine, session, sourceAt } = make()
        await engine.getModelCatalog().collectMachine('m-home')
        addMachine('m-work', RELAY_RUNNER)
        await engine.getModelCatalog().collectMachine('m-work')
        const homeSource = await sourceAt(HOME)
        const workSource = await sourceAt(WORK)
        gateway.rpcGateway.listDshModelsForSession = (async () => ({ success: true, availableModels: [{ modelId: dshModelValue('deepseek-official', 'glm-5.3') }], currentModelId: dshModelValue('deepseek-official', 'glm-5.3') })) as never

        // Its own gateway's model: switched as before, with no launch plan (the process would not know what to do with a token).
        const beforeRelay = session('started-before-catalog', 'm-home', 'claude', { modelCatalogLaunch: true })
        await engine.applySessionConfig(beforeRelay.id, { model: `${homeSource}:glm-5.4[1m]` })
        expect(calls.configured).toEqual([{ config: { model: 'glm-5.4[1m]' }, extra: undefined }])
        expect(engine.getSession(beforeRelay.id)?.metadata?.modelSourceId).toBe(homeSource)
        // A wrapper from before the catalog altogether: the same.
        const beforeCatalog = session('started-before-the-catalog', 'm-home', 'claude', {})
        await engine.applySessionConfig(beforeCatalog.id, { model: `${homeSource}:glm-5.3-flash[1m]` })
        expect(calls.configured.at(-1)).toEqual({ config: { model: 'glm-5.3-flash[1m]' }, extra: undefined })

        // The same machine's dsh: its list is the live one, not the catalog's.
        const dshBefore = session('started-before-catalog-dsh', 'm-home', 'dsh', {})
        const models = await engine.listDshModelsForSession(dshBefore.id)
        expect(models.catalogRevision).toBeUndefined()
        expect(models.availableModels?.map((row) => row.modelId)).toEqual([dshModelValue('deepseek-official', 'glm-5.3')])

        // Another gateway is in reach from the home machine, but a process from before cannot be given the token for it.
        const count = calls.configured.length
        await expect(engine.applySessionConfig(beforeRelay.id, { model: `${workSource}:qwen4-max` })).rejects.toMatchObject({ reasonCode: 'session-started-before-catalog' })
        await expect(engine.applySessionConfig(beforeCatalog.id, { model: `${workSource}:qwen4-max` })).rejects.toMatchObject({ reasonCode: 'session-started-before-catalog' })
        expect(calls.configured).toHaveLength(count)

        // The same session, started again by a wrapper of this build: the pick goes through, with the plan and a token.
        const metadata = engine.getSession(beforeRelay.id)!.metadata as { capabilities?: Record<string, unknown> }
        metadata.capabilities = { ...metadata.capabilities, modelRelay: true }
        await engine.applySessionConfig(beforeRelay.id, { model: `${workSource}:qwen4-max` })
        expect(calls.configured[count]?.config).toEqual({ model: 'qwen4-max' })
        const extra = calls.configured[count]?.extra as { launch: ModelLaunchPlan }
        expect(extra.launch.claude).toMatchObject({ sourceId: workSource, keyHere: false })
        expect(extra.launch.relay?.sources).toEqual([workSource])
        expect(engine.getSession(beforeRelay.id)?.metadata?.modelSourceId).toBe(workSource)
    })
})
