import { useQuery } from '@tanstack/react-query'
import type { ApiClient } from '@/api/client'
import type { Machine } from '@/types/api'
import { queryKeys } from '@/lib/query-keys'

const MACHINES_REFRESH_MS = 20_000

export function useMachines(
    api: ApiClient | null,
    enabled: boolean,
    options?: { refetchInterval?: number | false }
): {
    machines: Machine[]
    isLoading: boolean
    error: string | null
    refetch: () => Promise<unknown>
} {
    const query = useQuery({
        queryKey: queryKeys.machines,
        queryFn: async ({ signal }) => {
            if (!api) {
                throw new Error('API unavailable')
            }
            return await api.getMachines({ signal })
        },
        enabled: Boolean(api && enabled),
        // Health snapshots are refreshed by each runner's heartbeat; poll at
        // the same cadence as a floor for hubs/clients without the push path.
        refetchInterval: options?.refetchInterval ?? MACHINES_REFRESH_MS,
        refetchIntervalInBackground: false,
    })

    return {
        machines: query.data?.machines ?? [],
        isLoading: query.isLoading,
        error: query.error instanceof Error ? query.error.message : query.error ? 'Failed to load machines' : null,
        refetch: query.refetch,
    }
}
