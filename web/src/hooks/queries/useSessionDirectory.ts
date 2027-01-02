import { useQuery } from '@tanstack/react-query'
import type { ApiClient } from '@/api/client'
import type { DirectoryEntry } from '@/types/api'
import { queryKeys } from '@/lib/query-keys'
import { parsePermissionDeniedBody, type PermissionDeniedInfo } from '@/lib/permissionGuidance'

export function useSessionDirectory(
    api: ApiClient | null,
    sessionId: string | null,
    path: string,
    options?: { enabled?: boolean }
): {
    entries: DirectoryEntry[]
    error: string | null
    permission: PermissionDeniedInfo | null
    isLoading: boolean
    refetch: () => Promise<unknown>
} {
    const resolvedSessionId = sessionId ?? 'unknown'
    const enabled = Boolean(api && sessionId) && (options?.enabled ?? true)

    const query = useQuery({
        queryKey: queryKeys.sessionDirectory(resolvedSessionId, path),
        queryFn: async ({ signal }) => {
            if (!api || !sessionId) {
                throw new Error('Session unavailable')
            }

            try {
                const response = await api.listSessionDirectory(sessionId, path, { signal })
                if (!response.success) {
                    const permission = response.permission ?? null
                    return {
                        entries: [],
                        error: permission?.message ?? response.error ?? 'Failed to list directory',
                        permission,
                    }
                }
                return { entries: response.entries ?? [], error: null, permission: null }
            } catch (error) {
                const body = (error as { body?: unknown } | null)?.body
                const permission = typeof body === 'string' ? parsePermissionDeniedBody(body) : null
                const message = permission?.message
                    ?? (error instanceof Error && error.message.trim().length > 0
                        ? error.message
                        : 'Failed to list directory')
                return { entries: [], error: message, permission }
            }
        },
        enabled,
    })

    const queryError = query.error instanceof Error
        ? query.error.message
        : query.error
            ? 'Failed to list directory'
            : null

    return {
        entries: query.data?.entries ?? [],
        error: queryError ?? query.data?.error ?? null,
        permission: query.data?.permission ?? null,
        isLoading: query.isLoading,
        refetch: query.refetch
    }
}
