import type { ClientToServerEvents } from '@berry/protocol'
import {
    MachineAgentModelConfigReportSchema,
    type MachineAgentModelConfigReport,
} from '@berry/protocol/agentModelConfig'
import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import type { Store, StoredMachine } from '../../../store'
import type { SyncEvent } from '../../../sync/syncEngine'
import type { CliSocketWithData } from '../../socketTypes'
import type { AccessErrorReason, AccessResult } from './types'

export type MachineAlivePayload = {
    machineId: string
    time: number
    health?: unknown
    aliveSessions?: string[]
    agentModelConfig?: MachineAgentModelConfigReport
}

/** Upper bounds so a buggy runner can't flood the declaration cache. */
const MAX_ALIVE_SESSIONS = 256
const MAX_ALIVE_SESSION_ID_LENGTH = 128

function sanitizeAliveSessions(value: unknown): string[] | undefined {
    if (!Array.isArray(value)) return undefined
    const ids: string[] = []
    const seen = new Set<string>()
    for (const item of value) {
        if (typeof item !== 'string' || item.length === 0 || item.length > MAX_ALIVE_SESSION_ID_LENGTH) continue
        if (seen.has(item)) continue
        seen.add(item)
        ids.push(item)
        if (ids.length >= MAX_ALIVE_SESSIONS) break
    }
    return ids
}

function sanitizeAgentModelConfig(value: unknown): MachineAgentModelConfigReport | undefined {
    if (value === undefined || value === null) return undefined
    const parsed = MachineAgentModelConfigReportSchema.safeParse(value)
    return parsed.success ? parsed.data : undefined
}

type ResolveMachineAccess = (machineId: string) => AccessResult<StoredMachine>

type EmitAccessError = (scope: 'session' | 'machine', id: string, reason: AccessErrorReason) => void

type MachineUpdateMetadataHandler = ClientToServerEvents['machine-update-metadata']
type MachineUpdateStateHandler = ClientToServerEvents['machine-update-state']

const machineUpdateMetadataSchema = z.object({
    machineId: z.string(),
    expectedVersion: z.number().int(),
    metadata: z.unknown()
})

const machineAgyModelsChangedSchema = z.object({
    machineId: z.string().min(1)
})

const machineUpdateStateSchema = z.object({
    machineId: z.string(),
    expectedVersion: z.number().int(),
    runnerState: z.unknown().nullable()
})

// A runner reports a child that exited without the CLI's session-end
// handshake. `pid` + `processStartMarker` identify the OS generation so the
// hub can refuse a notice about a process that was replaced by a resume.
const sessionChildExitedSchema = z.object({
    machineId: z.string().min(1),
    sid: z.string().min(1),
    pid: z.number().int().positive(),
    processStartMarker: z.string().optional(),
    exitKind: z.literal('unexpected_exit').optional(),
    time: z.number()
}).refine(data => !data.exitKind || Boolean(data.processStartMarker?.trim()))

export type SessionChildExitedPayload = z.infer<typeof sessionChildExitedSchema>
type ExitReceipt = boolean | void
export type SessionChildExitedHandler = (payload: SessionChildExitedPayload & { namespace: string }) => ExitReceipt | Promise<ExitReceipt>

export type MachineHandlersDeps = {
    store: Store
    resolveMachineAccess: ResolveMachineAccess
    emitAccessError: EmitAccessError
    onMachineAlive?: (payload: MachineAlivePayload) => void
    onSessionChildExited?: SessionChildExitedHandler
    onWebappEvent?: (event: SyncEvent) => void
}

export function registerMachineHandlers(socket: CliSocketWithData, deps: MachineHandlersDeps): void {
    const { store, resolveMachineAccess, emitAccessError, onMachineAlive, onSessionChildExited, onWebappEvent } = deps

    socket.on('machine-alive', (data: MachineAlivePayload) => {
        if (!data || typeof data.machineId !== 'string' || typeof data.time !== 'number') {
            return
        }
        const machineAccess = resolveMachineAccess(data.machineId)
        if (!machineAccess.ok) {
            emitAccessError('machine', data.machineId, machineAccess.reason)
            return
        }
        const aliveSessions = sanitizeAliveSessions(data.aliveSessions)
        const agentModelConfig = sanitizeAgentModelConfig(data.agentModelConfig)
        const { aliveSessions: _rawSessions, agentModelConfig: _rawModelConfig, ...rest } = data
        const sanitized: MachineAlivePayload = {
            ...rest,
            ...(aliveSessions !== undefined ? { aliveSessions } : {}),
            ...(agentModelConfig !== undefined ? { agentModelConfig } : {}),
        }
        onMachineAlive?.(sanitized)
    })

    const handleMachineMetadataUpdate: MachineUpdateMetadataHandler = (data, cb) => {
        const parsed = machineUpdateMetadataSchema.safeParse(data)
        if (!parsed.success) {
            cb({ result: 'error' })
            return
        }

        const { machineId: id, metadata, expectedVersion } = parsed.data
        const machineAccess = resolveMachineAccess(id)
        if (!machineAccess.ok) {
            cb({ result: 'error', reason: machineAccess.reason })
            return
        }

        const result = store.machines.updateMachineMetadata(id, metadata, expectedVersion, machineAccess.value.namespace)
        if (result.result === 'success') {
            cb({ result: 'success', version: result.version, metadata: result.value })
        } else if (result.result === 'version-mismatch') {
            cb({ result: 'version-mismatch', version: result.version, metadata: result.value })
        } else {
            cb({ result: 'error' })
        }

        if (result.result === 'success') {
            const update = {
                id: randomUUID(),
                seq: Date.now(),
                createdAt: Date.now(),
                body: {
                    t: 'update-machine' as const,
                    machineId: id,
                    metadata: { version: result.version, value: metadata },
                    runnerState: null
                }
            }
            socket.to(`machine:${id}`).emit('update', update)
            onWebappEvent?.({ type: 'machine-updated', machineId: id })
        }
    }

    const handleMachineStateUpdate: MachineUpdateStateHandler = (data, cb) => {
        const parsed = machineUpdateStateSchema.safeParse(data)
        if (!parsed.success) {
            cb({ result: 'error' })
            return
        }

        const { machineId: id, runnerState, expectedVersion } = parsed.data
        const machineAccess = resolveMachineAccess(id)
        if (!machineAccess.ok) {
            cb({ result: 'error', reason: machineAccess.reason })
            return
        }

        const result = store.machines.updateMachineRunnerState(
            id,
            runnerState,
            expectedVersion,
            machineAccess.value.namespace
        )
        if (result.result === 'success') {
            cb({ result: 'success', version: result.version, runnerState: result.value })
        } else if (result.result === 'version-mismatch') {
            cb({ result: 'version-mismatch', version: result.version, runnerState: result.value })
        } else {
            cb({ result: 'error' })
        }

        if (result.result === 'success') {
            const update = {
                id: randomUUID(),
                seq: Date.now(),
                createdAt: Date.now(),
                body: {
                    t: 'update-machine' as const,
                    machineId: id,
                    metadata: null,
                    runnerState: { version: result.version, value: runnerState }
                }
            }
            socket.to(`machine:${id}`).emit('update', update)
            onWebappEvent?.({ type: 'machine-updated', machineId: id })
        }
    }

    socket.on('machine-agy-models-changed', (data: unknown) => {
        const parsed = machineAgyModelsChangedSchema.safeParse(data)
        if (!parsed.success) {
            return
        }
        const id = parsed.data.machineId
        const machineAccess = resolveMachineAccess(id)
        if (!machineAccess.ok) {
            emitAccessError('machine', id, machineAccess.reason)
            return
        }
        onWebappEvent?.({ type: 'machine-agy-models-updated', machineId: id })
    })

    socket.on('machine-update-metadata', handleMachineMetadataUpdate)
    socket.on('machine-update-state', handleMachineStateUpdate)

    socket.on('session-child-exited', async (data, ack) => {
        const parsed = sessionChildExitedSchema.safeParse(data)
        if (!parsed.success) return
        if (parsed.data.exitKind) {
            const auth = socket.handshake.auth
            if (auth?.clientType !== 'machine-scoped' || auth.machineId !== parsed.data.machineId) return
        }
        try {
            const machineAccess = resolveMachineAccess(parsed.data.machineId)
            if (!machineAccess.ok) {
                emitAccessError('machine', parsed.data.machineId, machineAccess.reason)
                return
            }
            const committed = await onSessionChildExited?.({
                ...parsed.data,
                namespace: machineAccess.value.namespace
            })
            // Missing engine, stale owner and failed writes are not receipts.
            if (committed === true && typeof ack === 'function') ack({ ok: true })
        } catch (error) {
            console.error('[session-child-exited] Core processing failed; leaving notice unacknowledged', error)
        }
    })
}
