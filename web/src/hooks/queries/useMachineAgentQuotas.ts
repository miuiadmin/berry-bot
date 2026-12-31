import { useEffect, useRef } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { AgentQuotasResponse } from '@berry/protocol/apiTypes'
import type { ApiClient } from '@/api/client'
import { queryKeys } from '@/lib/query-keys'

/** How often the machine-scoped quota snapshot is refreshed while mounted. */
export const MACHINE_AGENT_QUOTAS_REFRESH_MS = 120_000

/**
 * Shared machine-scoped quota query. Uses the same `machineAgentQuotas` cache
 * key as `AgentQuotaStatus`, so the status-bar chip and the composer
 * context/quota popover read one cache entry and never duplicate the fetch.
 *
 * A machine-scoped RPC is slow (seconds) and every mobile focus switch would
 * re-pay it while stale, so focus/reconnect refetching stays off, and a failed
 * background refetch keeps the previous snapshot (quota counts drift slowly).
 */
export function useMachineAgentQuotas(
    api: ApiClient | null | undefined,
    machineId: string | null | undefined,
    options?: { refetchInterval?: number | false }
) {
    const queryClient = useQueryClient()
    const queryKey = queryKeys.machineAgentQuotas(machineId ?? '')
    // Switching sessions/machines must never show the previous machine's
    // numbers: the query key carries the machine id (react-query treats it as
    // a different entry). A changed API client resets the current entry so a
    // re-authenticated client does not serve cached data from the old one.
    const previousApiRef = useRef(api)
    useEffect(() => {
        if (previousApiRef.current === api) return
        previousApiRef.current = api
        if (machineId) void queryClient.resetQueries({ queryKey: queryKeys.machineAgentQuotas(machineId) })
    }, [api, machineId, queryClient])

    return useQuery({
        queryKey,
        queryFn: async ({ signal }): Promise<AgentQuotasResponse> => {
            if (!api || !machineId) throw new Error('Agent quota query is unavailable')
            return await api.getMachineAgentQuotas(machineId, undefined, { signal })
        },
        enabled: Boolean(api && machineId),
        staleTime: 60_000,
        gcTime: 10 * 60_000,
        refetchInterval: options?.refetchInterval ?? MACHINE_AGENT_QUOTAS_REFRESH_MS,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
        retry: false,
    })
}
