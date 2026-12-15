import { ApiError, type ApiClient } from '@/api/client'
import type { SpawnResponse } from '@/types/api'

export type PendingSpawn = { machineId: string; requestId: string; shareTransferId?: string }

type ReceiptClient = Pick<ApiClient, 'getOperationScope' | 'getSpawnReceipt'>

// No shared read-modify-write index: concurrent tabs own distinct request keys.
// Only the active request pointer is ephemeral. The journal survives tab close.
export function spawnPrefix(scope: string) {
    return `berry:pending-spawn:v2:${JSON.stringify(scope)}:`
}

function pointer(scope: string, transfer?: string) {
    return `berry:spawn-tab:${JSON.stringify([scope, transfer])}`
}

function readSpawn(scope: string, requestId: string): PendingSpawn | null {
    const raw = localStorage.getItem(spawnPrefix(scope) + requestId)
    if (raw === null) return null
    const value = JSON.parse(raw)
    if (typeof value?.machineId !== 'string' || !value.machineId.trim()
        || value.requestId !== requestId || !requestId.trim()
        || (value.shareTransferId !== undefined && (typeof value.shareTransferId !== 'string' || !value.shareTransferId))) {
        throw new Error('Invalid pending session record')
    }
    return { machineId: value.machineId, requestId, shareTransferId: value.shareTransferId }
}

export function savedSpawns(scope: string): PendingSpawn[] {
    const prefix = spawnPrefix(scope)
    const records: PendingSpawn[] = []
    for (let i = 0; i < localStorage.length; i++) {
        const name = localStorage.key(i)
        if (!name?.startsWith(prefix)) continue
        const record = readSpawn(scope, name.slice(prefix.length))
        if (record) records.push(record)
    }
    return records
}

export function pendingSpawn(scope: string, transfer?: string, records?: PendingSpawn[]): PendingSpawn | null {
    const id = sessionStorage.getItem(pointer(scope, transfer))
    const current = id && readSpawn(scope, id)
    if (current && current.shareTransferId === transfer) return current
    // A share identifies the same logical batch even in a newly opened tab.
    return transfer ? (records ?? savedSpawns(scope)).find(item => item.shareTransferId === transfer) ?? null : null
}

function assertCurrent(scope: string, intent: PendingSpawn) {
    const saved = readSpawn(scope, intent.requestId)
    if (!saved || saved.machineId !== intent.machineId || saved.shareTransferId !== intent.shareTransferId) {
        throw new Error('Session creation was superseded')
    }
}

export function forgetSpawn(scope: string, intent: PendingSpawn) {
    assertCurrent(scope, intent)
    const tabKey = pointer(scope, intent.shareTransferId)
    if (sessionStorage.getItem(tabKey) === intent.requestId) sessionStorage.removeItem(tabKey)
    localStorage.removeItem(spawnPrefix(scope) + intent.requestId)
}

async function bounded<T>(request: Promise<T>, ms: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
        return await Promise.race([request, new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('Session creation result unknown')), ms)
        })])
    } finally {
        clearTimeout(timer)
    }
}

function validResult(result: SpawnResponse) {
    return result?.type === 'success' ? typeof result.sessionId === 'string' && !!result.sessionId.trim()
        : result?.type === 'error' && typeof result.message === 'string' && !!result.message.trim()
}

export async function resolveSpawn(api: ReceiptClient, scope: string, intent: PendingSpawn,
    isActive: () => boolean, post?: () => Promise<SpawnResponse>): Promise<SpawnResponse> {
    function checkIdentity() {
        if (!isActive() || api.getOperationScope() !== scope) throw new Error('Session creation identity changed')
    }
    function check() {
        checkIdentity()
        assertCurrent(scope, intent)
    }
    checkIdentity()
    let result: SpawnResponse | undefined
    if (post) {
        if (pendingSpawn(scope, intent.shareTransferId) || readSpawn(scope, intent.requestId)) throw new Error('Check the previous session creation first')
        sessionStorage.setItem(pointer(scope, intent.shareTransferId), intent.requestId)
        localStorage.setItem(spawnPrefix(scope) + intent.requestId, JSON.stringify(intent))
        check()
        try {
            // A stalled response may outlive the hub's normal 60s + 15s startup budget.
            result = await bounded(post(), 90_000)
        } catch (error) {
            check()
            if (error instanceof ApiError && (error.status === 400 || error.code === 'model_unavailable')) {
                forgetSpawn(scope, intent)
                throw error
            }
        }
        // Older hubs can report a runner timeout as an untyped HTTP 200 error.
        if (result?.type === 'error' && !result.code) result = undefined
    }
    if (!result || !validResult(result)) {
        check()
        result = await bounded(api.getSpawnReceipt(intent.machineId, intent.requestId), 15_000)
        if (!validResult(result)) throw new Error('Invalid session creation receipt')
    }
    check()
    forgetSpawn(scope, intent)
    return result
}
