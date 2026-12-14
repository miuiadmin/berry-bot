import { useSyncExternalStore } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { ApiClient } from '@/api/client'

const noSubscription = () => () => {}
const unnegotiated = () => 0

/** Bootstrap can complete after the chat mounts. Never reuse a profile across grants. */
export function useAgentProfile(api: ApiClient, sessionId: string, flavor: string, active: boolean, controlledByUser: boolean) {
    const generation = useSyncExternalStore(
        api.subscribeAgentDirectory ?? noSubscription,
        api.agentDirectoryGeneration ?? unnegotiated,
        unnegotiated
    )
    const query = useQuery({
        queryKey: ['agent-profile', generation, sessionId, flavor, active, controlledByUser],
        enabled: Boolean(generation),
        queryFn: ({ signal }) => api.getAgentProfile(sessionId, flavor, { signal }),
        staleTime: 30_000,
        retry: false
    })
    const caps = generation ? query.data?.capabilities : undefined
    // A delayed profile may describe the state before an SSE takeover.
    if (caps?.active !== undefined && caps.active !== active) return undefined
    if (caps?.remote !== undefined && caps.remote === controlledByUser) return undefined
    return caps
}
