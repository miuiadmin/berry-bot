import { useQuery } from '@tanstack/react-query'
import type { AttendedUpgradeNotice } from '@berry/protocol/apiTypes'
import { useAppContext } from '@/lib/app-context'
import { queryKeys } from '@/lib/query-keys'

export type AttendedUpgrades = {
    /** The hub's own release: whatever a client shows must come from here, never from its own bundle. */
    targetVersion: string | null
    byMachineId: ReadonlyMap<string, AttendedUpgradeNotice>
    /** `true` when the hub could not say (an older hub, or a failed read) — never read that as "nothing outstanding". */
    isUnknown: boolean
    isLoading: boolean
}

/**
 * The devices this hub cannot upgrade over the wire (`GET /api/machines/attended-upgrade`).
 *
 * A device that is behind cannot know it, so this is the only surface that can say so. It is asked only while the
 * devices page (or the skew banner) is mounted, and only repeats while something is listed — a converged fleet costs one
 * request, not a poll.
 */
export function useAttendedUpgrades(): AttendedUpgrades {
    const { api } = useAppContext()
    const query = useQuery({
        queryKey: queryKeys.attendedUpgrades,
        queryFn: async ({ signal }) => {
            if (!api) throw new Error('API unavailable')
            return await api.getAttendedUpgrades({ signal })
        },
        enabled: Boolean(api),
        staleTime: 30_000,
        retry: false,
        refetchInterval: (current) => ((current.state.data?.machines.length ?? 0) > 0 ? 60_000 : false),
    })

    const notices = query.data?.machines ?? []
    return {
        targetVersion: query.data?.targetVersion ?? null,
        byMachineId: new Map(notices.map((notice) => [notice.machineId, notice])),
        isUnknown: query.isError,
        isLoading: query.isLoading,
    }
}
