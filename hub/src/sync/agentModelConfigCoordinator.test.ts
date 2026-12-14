import { describe, expect, it } from 'bun:test'
import {
    MACHINE_CAPABILITIES,
    RPC_METHODS,
    type ApplyAgentModelConfigRequest,
    type ApplyAgentModelConfigResponse,
    type HubAgentModelConfig,
} from '@berry/protocol'
import type { Machine } from './machineCache'
import {
    AgentModelConfigCoordinator,
    AgentModelConfigNotConfiguredError,
} from './agentModelConfigCoordinator'

function makeMachine(
    id: string,
    opts?: {
        active?: boolean
        capable?: boolean
        namespace?: string
        displayName?: string
        host?: string
    }
): Machine {
    const capable = opts?.capable ?? true
    return {
        id,
        seq: 1,
        active: opts?.active ?? true,
        activeAt: Date.now(),
        createdAt: Date.now(),
        updatedAt: Date.now(),
        namespace: opts?.namespace ?? 'default',
        metadataVersion: 1,
        runnerStateVersion: 1,
        metadata: {
            host: opts?.host ?? `${id}.local`,
            platform: 'darwin',
            happyCliVersion: '0.36.7',
            homeDir: '/Users/test',
            happyHomeDir: '/Users/test/.berry-bot',
            happyLibDir: '/Users/test/.berry-bot/lib',
            ...(opts?.displayName ? { displayName: opts.displayName } : {}),
            capabilities: capable ? [MACHINE_CAPABILITIES.AgentModelConfig] : [],
        },
        runnerState: null,
    } as Machine
}

function makeOkResponse(revision: number, state: 'synced' | 'drifted' | 'conflict' = 'synced'): ApplyAgentModelConfigResponse {
    return {
        ok: true,
        revision,
        appliedAt: 1700000000000 + revision,
        flavors: {
            claude: {
                flavor: 'claude',
                state,
                changedKeys: ['ANTHROPIC_BASE_URL'],
                files: ['/tmp/.claude/settings.json'],
            },
        },
    }
}

function waitForCalls(predicate: () => boolean): Promise<void> {
    const startedAt = Date.now()
    return new Promise((resolve, reject) => {
        const tick = () => {
            if (predicate()) { resolve(); return }
            if (Date.now() - startedAt > 2000) { reject(new Error('coordinator never pushed')); return }
            setTimeout(tick, 5)
        }
        tick()
    })
}

describe('AgentModelConfigCoordinator', () => {
    it('leaves the machines alone while the model catalog is in charge', async () => {
        const calls: Array<{ machineId: string; request: ApplyAgentModelConfigRequest }> = []
        const machines = new Map<string, Machine>([['m1', makeMachine('m1')]])
        const coordinator = new AgentModelConfigCoordinator({
            readConfig: async () => ({
                revision: 3,
                updatedAt: 1000,
                defaults: { claude: { baseUrl: 'https://llm.example.com' } },
            }),
            listMachines: () => Array.from(machines.values()),
            getMachine: (id) => machines.get(id),
            applyToMachine: async (machineId, request) => {
                calls.push({ machineId, request })
                return makeOkResponse(request.revision)
            },
            catalogActive: () => true,
        })

        coordinator.handleRpcRegister({ machineId: 'm1', method: RPC_METHODS.ApplyAgentModelConfig, namespace: 'default' })
        coordinator.handleMachineAlive('m1', 'default')
        await new Promise((resolve) => setTimeout(resolve, 20))

        // The runner is behind (it never reported a revision) and would be pushed to; the catalog now says what sessions run on.
        expect(calls).toHaveLength(0)
    })

    it('stays inert and never calls runners when hub has no saved config', async () => {
        const calls: Array<{ machineId: string; request: ApplyAgentModelConfigRequest }> = []
        const machines = new Map<string, Machine>([['m1', makeMachine('m1')]])
        const coordinator = new AgentModelConfigCoordinator({
            readConfig: async () => null,
            listMachines: () => Array.from(machines.values()),
            getMachine: (id) => machines.get(id),
            applyToMachine: async (machineId, request) => {
                calls.push({ machineId, request })
                return makeOkResponse(request.revision)
            },
        })

        coordinator.handleRpcRegister({
            machineId: 'm1',
            method: RPC_METHODS.ApplyAgentModelConfig,
            namespace: 'default',
        })
        coordinator.handleMachineAlive('m1', 'default')
        await new Promise((resolve) => setTimeout(resolve, 10))

        expect(calls).toHaveLength(0)
        const status = await coordinator.getStatus()
        expect(status.config).toBeNull()
        expect(status.machines[0]?.state).toBe('inert')
    })

    it('fans out on save to online capable machines, marks needs-upgrade and offline without calling them', async () => {
        let storedConfig: HubAgentModelConfig | null = null
        const calls: Array<{ machineId: string; request: ApplyAgentModelConfigRequest }> = []
        const machines = new Map<string, Machine>([
            ['m-ok', makeMachine('m-ok', { displayName: 'Alpha' })],
            ['m-old', makeMachine('m-old', { displayName: 'Beta', capable: false })],
            ['m-off', makeMachine('m-off', { displayName: 'Gamma', active: false })],
        ])
        const coordinator = new AgentModelConfigCoordinator({
            readConfig: async () => storedConfig,
            listMachines: () => Array.from(machines.values()),
            getMachine: (id) => machines.get(id),
            applyToMachine: async (machineId, request) => {
                calls.push({ machineId, request })
                return makeOkResponse(request.revision)
            },
        })

        const result = await coordinator.saveAndFanOut(async () => {
            storedConfig = {
                revision: 1,
                updatedAt: 1000,
                defaults: { claude: { baseUrl: 'https://llm.example.com' } },
                machineOverrides: {
                    'm-ok': { claude: { model: 'override-model' } },
                },
            }
            return storedConfig
        })

        expect(calls).toHaveLength(1)
        expect(calls[0]?.machineId).toBe('m-ok')
        // The override replaces Claude Code whole: no default address is borrowed.
        expect(calls[0]?.request.profile).toEqual({ claude: { model: 'override-model' } })

        const byId = new Map(result.machines.map((m) => [m.machineId, m]))
        expect(byId.get('m-ok')?.state).toBe('synced')
        expect(byId.get('m-old')?.state).toBe('needs-upgrade')
        expect(byId.get('m-off')?.state).toBe('offline')
    })

    it('pushes immediately on rpc-register and reconciles behind machines on heartbeat without overwriting drift', async () => {
        let nowMs = 10_000
        const config: HubAgentModelConfig = {
            revision: 2,
            updatedAt: 9_000,
            defaults: { claude: { baseUrl: 'https://llm.example.com' } },
        }
        const calls: ApplyAgentModelConfigRequest[] = []
        const machines = new Map<string, Machine>([['m1', makeMachine('m1')]])
        const coordinator = new AgentModelConfigCoordinator({
            readConfig: async () => config,
            listMachines: () => Array.from(machines.values()),
            getMachine: (id) => machines.get(id),
            applyToMachine: async (_id, request) => {
                calls.push(request)
                return makeOkResponse(request.revision)
            },
            now: () => nowMs,
        })

        // Runner registers ApplyAgentModelConfig -> immediate push
        coordinator.handleRpcRegister({
            machineId: 'm1',
            method: RPC_METHODS.ApplyAgentModelConfig,
            namespace: 'default',
        })
        await new Promise((resolve) => setTimeout(resolve, 10))
        expect(calls).toHaveLength(1)
        expect(calls[0]?.revision).toBe(2)

        // Runner reports drift at current revision 2 -> MUST NOT auto-push
        coordinator.handleMachineAlive('m1', 'default', {
            revision: 2,
            appliedAt: 10_500,
            flavors: {
                claude: { state: 'drifted', driftedKeys: ['ANTHROPIC_BASE_URL'] },
            },
        })
        await new Promise((resolve) => setTimeout(resolve, 10))
        expect(calls).toHaveLength(1)
        expect((await coordinator.getStatus()).machines[0]?.state).toBe('drifted')

        // Explicit reapply forces push even when drifted
        const reapplied = await coordinator.reapplyMachine('m1')
        expect(calls).toHaveLength(2)
        expect(calls[1]?.force).toBe(true)
        expect(reapplied.machine.state).toBe('synced')

        // Runner reports an older revision -> heartbeat triggers reconcile
        coordinator.handleMachineAlive('m1', 'default', {
            revision: 1,
            flavors: { claude: { state: 'synced' } },
        })
        await new Promise((resolve) => setTimeout(resolve, 10))
        expect(calls).toHaveLength(3)
    })

    it('applies exponential backoff on heartbeat retries and resets backoff on rpc-register', async () => {
        let nowMs = 100_000
        let shouldFail = true
        const config: HubAgentModelConfig = {
            revision: 1,
            updatedAt: 90_000,
            defaults: { claude: { baseUrl: 'https://llm.example.com' } },
        }
        let callCount = 0
        const machines = new Map<string, Machine>([['m1', makeMachine('m1')]])
        const coordinator = new AgentModelConfigCoordinator({
            readConfig: async () => config,
            listMachines: () => Array.from(machines.values()),
            getMachine: (id) => machines.get(id),
            applyToMachine: async (_id, request) => {
                callCount += 1
                if (shouldFail) throw new Error('temporary failure')
                return makeOkResponse(request.revision)
            },
            now: () => nowMs,
        })

        // First heartbeat attempt fails -> next retry at +5000ms
        coordinator.handleMachineAlive('m1', 'default')
        await new Promise((resolve) => setTimeout(resolve, 10))
        expect(callCount).toBe(1)
        expect((await coordinator.getStatus()).machines[0]?.state).toBe('error')

        // Before 5s elapsed -> skipped
        nowMs += 4_000
        coordinator.handleMachineAlive('m1', 'default')
        await new Promise((resolve) => setTimeout(resolve, 10))
        expect(callCount).toBe(1)

        // After 5s -> second attempt fails -> next retry at +15000ms
        nowMs += 2_000
        coordinator.handleMachineAlive('m1', 'default')
        await new Promise((resolve) => setTimeout(resolve, 10))
        expect(callCount).toBe(2)

        // Before 15s -> skipped
        nowMs += 10_000
        coordinator.handleMachineAlive('m1', 'default')
        await new Promise((resolve) => setTimeout(resolve, 10))
        expect(callCount).toBe(2)

        // Runner reconnects (rpc-register) -> bypasses backoff immediately
        shouldFail = false
        coordinator.handleRpcRegister({
            machineId: 'm1',
            method: RPC_METHODS.ApplyAgentModelConfig,
            namespace: 'default',
        })
        await new Promise((resolve) => setTimeout(resolve, 10))
        expect(callCount).toBe(3)
        expect((await coordinator.getStatus()).machines[0]?.state).toBe('synced')
    })

    it('coalesces concurrent auto-pushes to a single in-flight RPC per machine', async () => {
        const config: HubAgentModelConfig = {
            revision: 1,
            updatedAt: 1000,
            defaults: { claude: { baseUrl: 'https://llm.example.com' } },
        }
        let callCount = 0
        let releaseRpc!: () => void
        const machines = new Map<string, Machine>([['m1', makeMachine('m1')]])
        const coordinator = new AgentModelConfigCoordinator({
            readConfig: async () => config,
            listMachines: () => Array.from(machines.values()),
            getMachine: (id) => machines.get(id),
            applyToMachine: async (_id, request) => {
                callCount += 1
                await new Promise<void>((resolve) => { releaseRpc = resolve })
                return makeOkResponse(request.revision)
            },
        })

        coordinator.handleRpcRegister({
            machineId: 'm1',
            method: RPC_METHODS.ApplyAgentModelConfig,
            namespace: 'default',
        })
        coordinator.handleMachineAlive('m1', 'default')
        await new Promise((resolve) => setTimeout(resolve, 10))
        expect(callCount).toBe(1)
        expect((await coordinator.getStatus()).machines[0]?.state).toBe('pending')

        releaseRpc()
        await new Promise((resolve) => setTimeout(resolve, 10))
        expect((await coordinator.getStatus()).machines[0]?.state).toBe('synced')
    })

    it('keeps saying a flavor is unsupported between heartbeats, does not retry on them, and asks again on reconnect', async () => {
        const config: HubAgentModelConfig = {
            revision: 1,
            updatedAt: 1000,
            defaults: { claude: { baseUrl: 'https://llm.example.com' }, dsh: { defaultModel: 'glm-5.4' } },
        }
        let calls = 0
        let dshSupported = false
        const machines = new Map<string, Machine>([['m1', makeMachine('m1')]])
        const coordinator = new AgentModelConfigCoordinator({
            readConfig: async () => config,
            listMachines: () => Array.from(machines.values()),
            getMachine: (id) => machines.get(id),
            applyToMachine: async (_id, request) => {
                calls += 1
                return {
                    ok: true,
                    revision: request.revision,
                    appliedAt: 5000 + calls,
                    flavors: {
                        claude: { flavor: 'claude', state: 'synced', changedKeys: ['ANTHROPIC_BASE_URL'], files: [] },
                        dsh: dshSupported
                            ? { flavor: 'dsh', state: 'synced', changedKeys: ['acp.model'], files: [] }
                            : { flavor: 'dsh', state: 'unsupported', changedKeys: [], files: [], note: 'BERRY_DSH_ACP_COMMAND names a custom DSH server' },
                    },
                }
            },
        })

        await coordinator.saveAndFanOut(async () => config)
        // The runner keeps nothing for a flavor it could not apply, so its heartbeats
        // say nothing about DSH. What the push learned must not be forgotten.
        coordinator.handleMachineAlive('m1', 'default', {
            revision: 1,
            appliedAt: 5001,
            flavors: { claude: { state: 'synced' } },
        })
        await new Promise((resolve) => setTimeout(resolve, 10))

        let machine = (await coordinator.getStatus()).machines[0]!
        expect(machine.state).toBe('unsupported')
        expect(machine.capable).toBe(true)
        expect(machine.lastError).toBeNull()
        expect(machine.flavors.dsh).toMatchObject({ state: 'unsupported', note: 'BERRY_DSH_ACP_COMMAND names a custom DSH server' })
        expect(machine.flavors.claude).toMatchObject({ state: 'synced' })
        // Nothing to retry: an unsupported flavor is not a failure.
        expect(calls).toBe(1)

        // The runner is started again with DSH launchable; on connecting it registers the handler.
        dshSupported = true
        coordinator.handleRpcRegister({ machineId: 'm1', method: RPC_METHODS.ApplyAgentModelConfig, namespace: 'default' })
        await waitForCalls(() => calls === 2)

        machine = (await coordinator.getStatus()).machines[0]!
        expect(machine.state).toBe('synced')
        expect(machine.flavors.dsh).toMatchObject({ state: 'synced' })

        // And a later connect of an ordinary, in-sync runner asks nothing.
        coordinator.handleRpcRegister({ machineId: 'm1', method: RPC_METHODS.ApplyAgentModelConfig, namespace: 'default' })
        await new Promise((resolve) => setTimeout(resolve, 10))
        expect(calls).toBe(2)
    })

    it('previews a configuration with a dry run per online runner and changes nothing', async () => {
        let storedConfig: HubAgentModelConfig | null = {
            revision: 4,
            updatedAt: 1000,
            defaults: { claude: { baseUrl: 'https://old.example.com' } },
        }
        const requests: ApplyAgentModelConfigRequest[] = []
        const machines = new Map<string, Machine>([
            ['m-ok', makeMachine('m-ok', { displayName: 'Zeta' })],
            ['m-broken', makeMachine('m-broken', { displayName: 'Alpha' })],
            ['m-old', makeMachine('m-old', { displayName: 'Beta', capable: false })],
            ['m-off', makeMachine('m-off', { displayName: 'Gamma', active: false })],
        ])
        const coordinator = new AgentModelConfigCoordinator({
            readConfig: async () => storedConfig,
            listMachines: () => Array.from(machines.values()),
            getMachine: (id) => machines.get(id),
            applyToMachine: async (machineId, request) => {
                requests.push(request)
                if (machineId === 'm-broken') throw new Error('connection reset')
                return makeOkResponse(request.revision)
            },
        })
        // A machine that is already in sync stays so after the preview.
        coordinator.handleMachineAlive('m-ok', 'default', { revision: 4, flavors: { claude: { state: 'synced' } } })
        await new Promise((resolve) => setTimeout(resolve, 10))
        requests.length = 0

        const preview = await coordinator.preview({
            defaults: { claude: { baseUrl: 'https://llm.example.com', model: 'glm-5.4[1m]' } },
            machineOverrides: { 'm-ok': { claude: { baseUrl: '  ' } } },
        })

        expect(preview.revision).toBe(5)
        expect(preview.machines.map((machine) => [machine.name, machine.outcome])).toEqual([
            ['Alpha', 'error'],
            ['Beta', 'needs-upgrade'],
            ['Gamma', 'offline'],
            ['Zeta', 'previewed'],
        ])
        const broken = preview.machines.find((machine) => machine.machineId === 'm-broken')!
        expect(broken.error).toBe('connection reset')
        const ok = preview.machines.find((machine) => machine.machineId === 'm-ok')!
        expect(ok.flavors.claude?.changedKeys).toEqual(['ANTHROPIC_BASE_URL'])
        // Only the two online, capable runners were asked, each with a dry run and their own resolved profile.
        expect(requests.map((request) => [request.revision, request.dryRun])).toEqual([[5, true], [5, true]])
        // Each with its own resolved profile: the defaults for the runner without an
        // override, and nothing at all for the one whose override names Claude Code
        // and leaves every field blank.
        const profiles = requests.map((request) => request.profile)
        expect(profiles).toContainEqual({ claude: { baseUrl: 'https://llm.example.com', model: 'glm-5.4[1m]' } })
        expect(profiles).toContainEqual({})
        expect(requests.some((request) => request.force)).toBe(false)

        const after = (await coordinator.getStatus()).machines.find((machine) => machine.machineId === 'm-ok')!
        expect(after).toMatchObject({ state: 'synced', appliedRevision: 4, targetRevision: 4 })
        expect(storedConfig?.revision).toBe(4)
    })

    it('tells the hub when a runner took a configuration, never for a dry run', async () => {
        const config: HubAgentModelConfig = {
            revision: 1,
            updatedAt: 1000,
            defaults: { claude: { baseUrl: 'https://llm.example.com' } },
        }
        const applied: Array<[string, boolean]> = []
        const machines = new Map<string, Machine>([['m1', makeMachine('m1')]])
        let changed = true
        const coordinator = new AgentModelConfigCoordinator({
            readConfig: async () => config,
            listMachines: () => Array.from(machines.values()),
            getMachine: (id) => machines.get(id),
            applyToMachine: async (_id, request) => {
                if (request.dryRun) throw new Error('a dry run must not count as applied')
                return {
                    ok: true,
                    revision: request.revision,
                    appliedAt: 5000,
                    flavors: { claude: { flavor: 'claude', state: 'synced', changedKeys: changed ? ['ANTHROPIC_BASE_URL'] : [], files: [] } },
                }
            },
            onApplied: (machineId, response) => { applied.push([machineId, response.flavors.claude!.changedKeys.length > 0]) },
        })

        await coordinator.saveAndFanOut(async () => config)
        // The same configuration pushed again by hand: taken, nothing changed.
        changed = false
        await coordinator.reapplyMachine('m1')

        // Asking what a save would do is not an apply.
        await coordinator.preview({ defaults: { claude: { baseUrl: 'https://llm.example.com' } } })

        expect(applied).toEqual([['m1', true], ['m1', false]])
    })

    it('throws AgentModelConfigNotConfiguredError on reapply when hub has no config', async () => {
        const coordinator = new AgentModelConfigCoordinator({
            readConfig: async () => null,
            listMachines: () => [],
            getMachine: () => undefined,
            applyToMachine: async () => makeOkResponse(1),
        })
        await expect(coordinator.reapplyMachine('m1')).rejects.toThrow(AgentModelConfigNotConfiguredError)
    })
})
