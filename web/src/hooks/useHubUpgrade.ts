import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from '@/lib/use-translation'
import type { ApiClient } from '@/api/client'
import type { HubUpgradeStatus, UpgradeMode } from '@/types/api'
import { queryKeys } from '@/lib/query-keys'

/** Phases the page keeps polling while an upgrade is on its way. */
const LIVE_PHASES = new Set(['planning', 'downloading', 'verifying', 'waiting_idle', 'stopping', 'switching', 'starting', 'verifying_public'])

const POLL_INTERVAL_MS = 3_000

/**
 * The Core's own upgrade, as the settings page drives it (2026-12-16, "two
 * upgrade modes"): `idle` stages the swap for the first quiet window and can
 * be taken back while it only waits; `forced` stops the busy conversations
 * and swaps at once. The status is polled while a run is live — and a request
 * that fails while the Core is switching is read as "switching", because the
 * hub being down for a few seconds is the expected shape of that phase, not
 * an error to surface.
 */
export function useHubUpgrade(api: ApiClient | null, isOwner: boolean) {
    const { t } = useTranslation()
    const client = useQueryClient()
    const [message, setMessage] = useState<string | null>(null)
    const inflightRef = useRef(false)

    const status = useQuery({
        queryKey: queryKeys.hubUpgrade,
        queryFn: async ({ signal }) => await api!.hubUpgradeStatus({ signal }),
        enabled: Boolean(api) && isOwner,
        refetchInterval: (query) => {
            const phase = query.state.data?.phase
            return phase && LIVE_PHASES.has(phase) ? POLL_INTERVAL_MS : false
        },
        refetchOnWindowFocus: false,
        retry: (failureCount, error) => {
            // The GET failing while the Core restarts is the switching signal.
            if (inflightRef.current && failureCount < 20) return true
            return failureCount < 2 && !inflightRef.current
        },
    })

    // While the executor holds the hub's life, a failing status read means the
    // restart is under way: present it as switching rather than an error.
    const switching = inflightRef.current && status.isError
    const effective: HubUpgradeStatus | undefined = switching
        ? {
            phase: 'switching',
            mode: 'idle',
            currentVersion: status.data?.currentVersion ?? '',
            targetVersion: status.data?.targetVersion ?? null,
            startedAt: status.data?.startedAt ?? Date.now(),
            updatedAt: Date.now(),
            message: t('settings.machines.hubUpgrade.switching'),
        }
        : status.data ?? undefined

    const start = useMutation({
        mutationFn: async (mode: UpgradeMode) => {
            inflightRef.current = true
            return await api!.hubUpgrade({ mode })
        },
        onSuccess: () => {
            setMessage(null)
            void status.refetch()
        },
        onError: (error) => {
            inflightRef.current = false
            setMessage(error instanceof Error ? error.message : t('settings.machines.hubUpgrade.failed'))
        },
    })

    const cancel = useMutation({
        mutationFn: async () => await api!.cancelHubUpgrade(),
        onSuccess: () => {
            inflightRef.current = false
            setMessage(null)
            void status.refetch()
        },
        onError: (error) => { setMessage(error instanceof Error ? error.message : t('settings.machines.hubUpgrade.failed')) },
    })

    // A finished run clears the "the hub is coming back" flag once its status
    // is readable again, and refreshes the machine list so versions agree.
    useEffect(() => {
        if (inflightRef.current && status.data && !LIVE_PHASES.has(status.data.phase)) {
            inflightRef.current = false
            void client.invalidateQueries({ queryKey: queryKeys.machines }, { cancelRefetch: false })
        }
    }, [status.data, client])

    /** The target the signed manifest names, and the Core that would take it. */
    const check = useQuery({
        queryKey: [...queryKeys.hubUpgrade, 'check'],
        queryFn: async ({ signal }) => await api!.hubUpgrade({ check: true }, { signal }),
        enabled: Boolean(api) && isOwner,
        staleTime: 60_000,
        retry: 1,
    })

    return { status: effective, isLoading: status.isLoading, start, cancel, check, message }
}
