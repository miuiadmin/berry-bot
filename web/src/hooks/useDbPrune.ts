import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from '@/lib/use-translation'
import type { ApiClient } from '@/api/client'
import type { DbPruneDryRunResponse, DbPruneStatus } from '@/types/api'
import { queryKeys } from '@/lib/query-keys'

const POLL_INTERVAL_MS = 2_000

export function useDbPrune(api: ApiClient | null, isOwner: boolean) {
    const { t } = useTranslation()
    const client = useQueryClient()
    const [message, setMessage] = useState<string | null>(null)
    const [dryRunReport, setDryRunReport] = useState<DbPruneDryRunResponse | null>(null)
    const wasRunningRef = useRef(false)

    const status = useQuery({
        queryKey: queryKeys.dbPrune,
        queryFn: async ({ signal }) => await api!.dbPruneStatus({ signal }),
        enabled: Boolean(api) && isOwner,
        refetchInterval: (query) => (query.state.data?.running ? POLL_INTERVAL_MS : false),
        refetchOnWindowFocus: false,
        retry: false,
    })

    const preview = useMutation({
        mutationFn: async () => await api!.dbPruneDryRun(),
        onSuccess: (report) => {
            setMessage(null)
            setDryRunReport(report)
        },
        onError: (error) => {
            setMessage(error instanceof Error ? error.message : t('settings.storage.prune.failed'))
        },
    })

    const start = useMutation({
        mutationFn: async () => await api!.dbPruneStart(),
        onSuccess: () => {
            setMessage(null)
            setDryRunReport(null)
            void status.refetch()
        },
        onError: (error) => {
            setMessage(error instanceof Error ? error.message : t('settings.storage.prune.failed'))
        },
    })

    const cancel = useMutation({
        mutationFn: async () => await api!.cancelDbPrune(),
        onSuccess: () => {
            setMessage(null)
            void status.refetch()
        },
        onError: (error) => {
            setMessage(error instanceof Error ? error.message : t('settings.storage.prune.failed'))
        },
    })

    useEffect(() => {
        const running = Boolean(status.data?.running)
        if (wasRunningRef.current && !running) {
            void client.invalidateQueries({ queryKey: queryKeys.sqliteStorage }, { cancelRefetch: false })
        }
        wasRunningRef.current = running
    }, [status.data?.running, client])

    return {
        status: status.data as DbPruneStatus | undefined,
        isLoading: status.isLoading,
        isUnavailable: status.isError,
        dryRunReport,
        preview,
        start,
        cancel,
        message,
    }
}
