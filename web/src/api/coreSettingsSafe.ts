/**
 * Native `/api/v1` adapters for settings pages that answer safe defaults or
 * read one hub route, split out of `coreSettings.ts` so the settings overlay
 * (the only part needing the protocol's zod-backed spawn defaults) can be a
 * lazy chunk and stay out of the Web entry bundle.
 */

import type { AgentModelConfigStatusResponse } from '@berry/protocol/agentModelConfig'
import type {
    AgentQuotasResponse,
    AttendedUpgradesResponse,
    MachineRecoveryResponse,
    SqliteStorageUsageResponse,
    UsageQuotasResponse
} from '@berry/protocol/apiTypes'
import {
    coreNativeError,
    coreNativeErrorStatus,
    isRecord,
    type CoreNativeTransport
} from './coreNative'

const enc = encodeURIComponent
export function nativeUsageQuotas(t: CoreNativeTransport): UsageQuotasResponse {
    return { machines: [], updatedAt: t.now() } as unknown as UsageQuotasResponse
}

export function nativeMachineAgentQuotas(t: CoreNativeTransport): AgentQuotasResponse {
    return { accounts: [], fetchedAt: t.now() } as unknown as AgentQuotasResponse
}

export function nativeSqliteStorageUsage(): SqliteStorageUsageResponse {
    return {
        path: 'mysql://berry (core mode; SQLite storage metrics are unavailable)',
        databaseBytes: 0,
        walBytes: 0,
        shmBytes: 0,
        totalBytes: 0
    }
}

export function nativeAgentModelConfig(): AgentModelConfigStatusResponse {
    return { config: null, machines: [] } as unknown as AgentModelConfigStatusResponse
}

async function hubVersion(t: CoreNativeTransport): Promise<string> {
    try {
        const raw = await t.raw('GET', '/health')
        if (raw.status === 401) throw coreNativeError(401, 'unauthorized', 'Unauthorized')
        if (isRecord(raw.json) && typeof raw.json.version === 'string' && raw.json.version.trim()) return raw.json.version.trim()
    } catch (error) {
        if (coreNativeErrorStatus(error) === 401) throw error
    }
    return 'core'
}

export async function nativeAttendedUpgrades(
    t: CoreNativeTransport,
    options?: { signal?: AbortSignal }
): Promise<AttendedUpgradesResponse> {
    void options
    return { targetVersion: await hubVersion(t), machines: [] } as unknown as AttendedUpgradesResponse
}

export async function nativeMachineRecovery(
    t: CoreNativeTransport,
    machineId: string,
    options?: { signal?: AbortSignal }
): Promise<MachineRecoveryResponse> {
    const id = decodeURIComponent(machineId)
    try {
        const res = await t.request('GET', `/api/v1/machines/${enc(id)}/recovery`, { signal: options?.signal })
        if (isRecord(res) && Array.isArray(res.items)) return { items: res.items } as unknown as MachineRecoveryResponse
    } catch (error) {
        const status = coreNativeErrorStatus(error)
        if (status === 401 || status === 0) throw error
    }
    return { items: [] } as unknown as MachineRecoveryResponse
}
