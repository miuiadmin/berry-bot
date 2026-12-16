import { describe, expect, it, vi, beforeAll, afterAll } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ApiMachineClient } from './apiMachine'
import type { Machine } from '@berry/protocol/schemas'

/**
 * The upgrade RPC's two modes (2026-12-16): an omitted `mode` keeps the old
 * contract — install now, hand over in the first quiet window — while
 * `forced` asks the runner to stop its conversations and hand over at once.
 * What this pins is the plumbing: the mode reaches requestHandoff, and the
 * reply says which of the two takeovers the caller asked for.
 */
vi.mock('@/runner/upgrade', () => ({
    performRunnerUpgrade: vi.fn(async () => ({
        status: 'upgraded' as const,
        currentVersion: '0.2.10',
        targetVersion: '0.2.11',
        message: 'installed',
    })),
}))

function makeMachine(id: string): Machine {
    return {
        id,
        namespace: 'default',
        seq: 1,
        createdAt: 0,
        updatedAt: 0,
        active: true,
        activeAt: 0,
        metadata: null,
        metadataVersion: 0,
        runnerState: null,
        runnerStateVersion: 0,
    } as Machine
}

let workspaceRoot = ''
beforeAll(() => { workspaceRoot = mkdtempSync(join(tmpdir(), 'berry-bot-upgrade-modes-')) })
afterAll(() => { vi.restoreAllMocks() })

async function invokeUpgradeRunner(mode: 'idle' | 'forced' | undefined): Promise<{ message: string; handoffTriggered?: boolean }> {
    const machine = makeMachine('machine-upgrade-modes')
    const client = new ApiMachineClient('cli-token', machine, [workspaceRoot])
    const handoffs: Array<'idle' | 'forced'> = []
    try {
        client.setRPCHandlers({
            spawnSession: vi.fn(),
            stopSession: vi.fn(),
            requestShutdown: vi.fn(),
            requestHandoff: (asked?: 'idle' | 'forced') => {
                handoffs.push(asked === 'forced' ? 'forced' : 'idle')
                return Promise.resolve('started' as const)
            },
        })
        const rpc = (client as unknown as { rpcHandlerManager: { handleRequest: (req: { method: string; params: string }) => Promise<unknown> } }).rpcHandlerManager
        const raw = await rpc.handleRequest({ method: `${machine.id}:upgrade-runner`, params: JSON.stringify(mode === undefined ? {} : { mode }) })
        const reply = (typeof raw === 'string' ? JSON.parse(raw) : raw) as { message: string; handoffTriggered?: boolean }
        // The takeover is deferred a beat so the RPC answers first, exactly as
        // the hub sees it: the wait is for the handoff, not the reply.
        await vi.waitFor(() => expect(handoffs).toEqual([mode === 'forced' ? 'forced' : 'idle']), { timeout: 2_000 })
        return typeof reply === 'string' ? JSON.parse(reply) as { message: string; handoffTriggered?: boolean } : reply
    } finally {
        client.shutdown()
    }
}

describe('upgrade-runner modes', () => {
    it('hands over quietly when no mode is asked for', async () => {
        const reply = await invokeUpgradeRunner(undefined)
        expect(reply.handoffTriggered).toBe(true)
        expect(reply.message).toContain('handing over cleanly')
    })

    it('stops the conversations first when the mode is forced', async () => {
        const reply = await invokeUpgradeRunner('forced')
        expect(reply.handoffTriggered).toBe(true)
        expect(reply.message).toContain('stopping conversations and handing over now')
    })
})
